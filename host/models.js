import { reportFault } from './observability/faults.js';
/**
 * Model routing (M5): per-node model + reasoning effort with project-level
 * defaults, allowlists, catalog validation and simple cost accounting.
 *
 * Resolution order: node.model > project.models.roles[role] > project.models.default
 * > ctx.agentDefaultModel.currentSelection().
 */
import { LabError } from './git-engine.js';

const CAPABILITY_TTL_MS = 60_000;
const NEGATIVE_CAPABILITY_TTL_MS = 5_000;
const MAX_CAPABILITY_CACHE = 512;
/** Per-`ctx.llm` isolated caches so distinct runtimes/tests never cross-contaminate and GC reclaims them. */
const llmCaches = new WeakMap();

function cacheForLlm(llm) {
  let bucket = llmCaches.get(llm);
  if (!bucket) {
    bucket = { capabilities: new Map(), catalog: { at: 0, value: [] } };
    llmCaches.set(llm, bucket);
  }
  return bucket;
}

function trimString(value, max = 200) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

/** Return a plain ModelRef if it carries provider/model/profileId/effort, else null. */
export function cleanModelRef(ref) {
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) return null;
  const profileId = trimString(ref.profileId, 120);
  const provider = trimString(ref.provider, 120);
  const model = trimString(ref.model, 200);
  const reasoningEffort = trimString(ref.reasoningEffort, 60);
  const source = ['user', 'advisor', 'escalation', 'project-role', 'project-default', 'default'].includes(ref.source)
    ? ref.source
    : undefined;
  const reason = typeof ref.reason === 'string' ? ref.reason.trim().slice(0, 500) : undefined;
  // An effort-only ref is valid for roles that inherit provider/model but pin
  // their own thinking strength.
  if (!profileId && !provider && !model && !reasoningEffort) return null;
  return {
    ...(profileId ? { profileId } : {}),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(source ? { source } : {}),
    ...(reason ? { reason } : {}),
  };
}

export function modelRefLabel(ref) {
  if (!ref) return 'default';
  const providerPart = ref.provider ? `${ref.provider}/` : '';
  const modelPart = ref.model || (ref.profileId ? `@${ref.profileId}` : 'inherit');
  return `${providerPart}${modelPart}${ref.reasoningEffort ? ` · ${ref.reasoningEffort}` : ''}`;
}

export function findModelOption(project, ref) {
  if (!ref) return null;
  const options = project?.config?.modelOptions ?? [];
  if (ref.profileId) {
    const byId = options.find((option) => option.id === ref.profileId);
    if (byId) return byId;
  }
  if (ref.provider && ref.model) {
    const matching = options.filter(
      (option) => option.provider === ref.provider && option.model === ref.model,
    );
    if (matching.length === 0) return null;
    if (ref.reasoningEffort) {
      const exact = matching.find((option) => option.reasoningEffort === ref.reasoningEffort);
      if (exact) return exact;
      const neutral = matching.find((option) => !option.reasoningEffort);
      if (neutral) return neutral;
    }
    return matching[0];
  }
  return null;
}

function modelProfileError(project, profileId) {
  const available = (project?.config?.modelOptions ?? [])
    .map((option) => option?.id)
    .filter((id) => typeof id === 'string' && id.length > 0);
  const suffix = available.length > 0 ? `; available profiles: ${available.join(', ')}` : '; no model profiles are registered on this project';
  return new LabError('model_profile_unknown', `unknown model profile: ${profileId}${suffix}`, 400);
}

function optionAsRef(option) {
  return {
    profileId: option.id,
    provider: option.provider,
    model: option.model,
    ...(option.reasoningEffort ? { reasoningEffort: option.reasoningEffort } : {}),
  };
}

function roleRef(project, role) {
  const models = project?.config?.models ?? {};
  return cleanModelRef(models.roles?.[role] ?? models[role]);
}

function expandRef(project, ref) {
  if (!ref) return null;
  let merged = { ...ref };
  if (ref.profileId) {
    const option = findModelOption(project, ref);
    if (!option) {
      throw modelProfileError(project, ref.profileId);
    }
    merged = { ...optionAsRef(option), ...ref, profileId: option.id };
  }
  return merged;
}

function defaultSelection(ctx) {
  const selection = ctx.agentDefaultModel?.currentSelection?.() ?? {};
  return {
    provider: selection.provider,
    model: selection.model,
    ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
    source: 'default',
  };
}

/**
 * Resolve the effective (unvalidated) model selection for a node/role.
 * @param {object} ctx Cordis context (agentDefaultModel/llm may be absent in tests).
 * @param {object} project project record.
 * @param {object|null} node node record (merge/worker role).
 * @param {string} role worker|merge|advisor|scheduler|controller|gc.
 */
export function resolveModelSelection(ctx, project, node, role) {
  const fallback = defaultSelection(ctx);
  const nodeRef = node ? cleanModelRef(node.model) : null;
  const chain = [];
  if (nodeRef) chain.push({ ref: nodeRef, source: nodeRef.source ?? 'user' });
  if (role === 'merge') {
    const mergeRef = roleRef(project, 'merge');
    const workerRef = roleRef(project, 'worker');
    if (mergeRef) chain.push({ ref: mergeRef, source: 'project-role' });
    if (workerRef) chain.push({ ref: workerRef, source: 'worker' });
  } else {
    const roleCandidate = roleRef(project, role);
    if (roleCandidate) chain.push({ ref: roleCandidate, source: 'project-role' });
  }
  const defaultRef = cleanModelRef(project?.config?.models?.default ?? project?.config?.models?.roles?.default);
  if (defaultRef) chain.push({ ref: defaultRef, source: 'project-default' });

  // Expand lazily top-down: stop as soon as provider and model are both known
  // so a stale profileId in a lower-precedence fallback (e.g. models.default)
  // never breaks a valid override on node.model or models.roles[role].
  let ref = null;
  let source = 'default';
  for (const layer of chain) {
    const expanded = expandRef(project, layer.ref);
    if (!ref) {
      ref = expanded;
      source = layer.source;
    } else {
      const effortOnly = !ref.provider && !ref.model;
      ref = {
        ...(effortOnly && expanded.profileId ? { profileId: expanded.profileId } : {}),
        ...(ref.profileId ? { profileId: ref.profileId } : {}),
        ...(ref.provider || expanded.provider ? { provider: ref.provider ?? expanded.provider } : {}),
        ...(ref.model || expanded.model ? { model: ref.model ?? expanded.model } : {}),
        ...(ref.reasoningEffort
          ? { reasoningEffort: ref.reasoningEffort }
          : (effortOnly && expanded.reasoningEffort ? { reasoningEffort: expanded.reasoningEffort } : {})),
        ...(ref.reason ? { reason: ref.reason } : {}),
      };
    }
    if (ref.provider && ref.model) break;
  }
  const selection = {
    provider: ref?.provider ?? fallback.provider,
    model: ref?.model ?? fallback.model,
  };
  // Thinking strength: an explicit ref wins, then the project default effort
  // (config.models.defaultEffort, default "max"), then the DSH default selection.
  const projectDefaultEffort = trimString(project?.config?.models?.defaultEffort, 40);
  // trimString returns '' (not undefined), so `??` would stop the chain here;
  // use || so the profile-default effort is still used when nothing is pinned.
  const effort = ref?.reasoningEffort || projectDefaultEffort || fallback.reasoningEffort;
  if (effort) selection.reasoningEffort = effort;
  if (!ref?.reasoningEffort && projectDefaultEffort) selection.effortSource = 'project-default';
  if (ref?.profileId) selection.profileId = ref.profileId;
  selection.source = source;
  if (nodeRef?.reason) selection.reason = nodeRef.reason;
  return selection;
}

/**
 * Lightweight single-turn control-plane roles that should not inherit extreme
 * project-wide `reasoningEffort: "max"` unless explicitly pinned for that role.
 */
export const CONTROL_PLANE_EFFORT_CAP_ROLES = Object.freeze(new Set([
  'scheduler', 'branch', 'lead', 'chief', 'gc', 'advisor', 'expert',
]));
export const DEFAULT_CONTROL_PLANE_MAX_EFFORT = 'medium';

/**
 * Cap inherited `reasoningEffort: "max"` on lightweight control-plane roles to
 * `"medium"` unless the operator explicitly pinned a reasoningEffort on that
 * role (directly or via its role profile) or via an explicit model override.
 * Marks `effortSource: "project-default"` so `validateModelSelection()` cleanly
 * downgrades to the nearest weaker supported gear if `"medium"` is unavailable.
 */
export function capControlRoleEffort(project, role, selection, override = null) {
  if (!selection || !CONTROL_PLANE_EFFORT_CAP_ROLES.has(role)) return selection;
  if (selection.reasoningEffort !== 'max') return selection;
  const explicitOverride = cleanModelRef(override);
  const expandedOverride = explicitOverride ? expandRef(project, explicitOverride) : null;
  if (expandedOverride?.reasoningEffort) return selection;
  const explicitRole = roleRef(project, role);
  const expandedRole = explicitRole ? expandRef(project, explicitRole) : null;
  if (expandedRole?.reasoningEffort) return selection;
  return {
    ...selection,
    reasoningEffort: DEFAULT_CONTROL_PLANE_MAX_EFFORT,
    effortSource: 'project-default',
    effortCappedFrom: selection.reasoningEffort,
  };
}

export function isModelInAllowlist(project, selection) {
  const allowed = project?.config?.models?.allowed;
  if (!Array.isArray(allowed) || allowed.length === 0) return true;
  return allowed.some((entry) => {
    if (entry === '*') return true;
    if (selection.profileId && entry === selection.profileId) return true;
    return entry === `${selection.provider}/${selection.model}` || entry === `${selection.provider}:${selection.model}`;
  });
}

async function resolveCapabilities(ctx, provider, model) {
  const llm = ctx.llm;
  if (!llm) return { available: false, reason: 'llm-unavailable' };
  const { capabilities: capabilityCache } = cacheForLlm(llm);
  const key = `${provider}\u0000${model}`;
  const cached = capabilityCache.get(key);
  if (cached) {
    const ttl = cached.value?.available === false ? NEGATIVE_CAPABILITY_TTL_MS : CAPABILITY_TTL_MS;
    if (Date.now() - cached.at < ttl) return cached.value;
    capabilityCache.delete(key);
  }
  let value;
  try {
    const providers = typeof llm.listProviders === 'function' ? llm.listProviders() : null;
    if (providers && !providers.some((entry) => entry.id === provider || entry.name === provider)) {
      value = { available: false, reason: 'provider-unregistered' };
    } else {
      // LlmRuntime exposes resolveModelInfo; adapters may override resolveModel.
      const resolver = typeof llm.resolveModelInfo === 'function'
        ? llm.resolveModelInfo.bind(llm)
        : (typeof llm.resolveModel === 'function' ? llm.resolveModel.bind(llm) : null);
      if (!resolver) {
        value = { available: true, reason: 'capability-unavailable' };
      } else {
        const info = await resolver(provider, model);
        value = {
          available: true,
          contextWindow: info?.context?.contextWindow,
          efforts: info?.reasoning?.efforts?.map((effort) => effort.id) ?? [],
          defaultEffort: info?.reasoning?.defaultEffort,
          name: info?.name,
        };
      }
    }
  } catch (error) {
    value = {
      available: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  if (capabilityCache.size >= MAX_CAPABILITY_CACHE) {
    const oldestKey = capabilityCache.keys().next().value;
    if (oldestKey !== undefined) capabilityCache.delete(oldestKey);
  }
  capabilityCache.set(key, { at: Date.now(), value });
  return value;
}

/**
 * Async validation: provider registered, model resolvable, effort supported,
 * and project allowlist respected. Throws actionable LabError on failure.
 */
export async function validateModelSelection(ctx, project, selection) {
  let effective = selection;
  if (selection?.profileId && (!selection.provider || !selection.model)) {
    const option = findModelOption(project, selection);
    if (!option) {
      throw modelProfileError(project, selection.profileId);
    }
    effective = { ...optionAsRef(option), ...selection, profileId: option.id };
  }
  if (!effective?.provider || !effective.model) {
    throw new LabError('model_unresolved', 'provider and model are required (or a known profileId)', 400);
  }
  if (!isModelInAllowlist(project, effective)) {
    throw new LabError(
      'model_not_allowed',
      `model ${effective.provider}/${effective.model} is not in this project's allowlist`,
      400,
    );
  }
  const capabilities = await resolveCapabilities(ctx, effective.provider, effective.model);
  if (!capabilities.available) {
    if (capabilities.reason === 'llm-unavailable') return { ...effective, capabilities };
    throw new LabError(
      'model_unavailable',
      `model ${effective.provider}/${effective.model} is unavailable: ${capabilities.reason}`,
      400,
    );
  }
  if (effective.reasoningEffort) {
    if (Array.isArray(capabilities.efforts) && capabilities.efforts.length > 0) {
      if (!capabilities.efforts.includes(effective.reasoningEffort)) {
        const fromProjectDefault = effective.effortSource === 'project-default';
        if (fromProjectDefault) {
          // The project default must not break models that do not offer it —
          // but falling back to the STRONGEST gear silently turned "weak
          // thinking" (low) into "max" on models whose gears skip it (the
          // wave9 report: slower, pricier, invisible). Downgrade to the nearest
          // WEAKER supported gear instead; only when nothing weaker exists does
          // the weakest supported gear apply.
          const GEAR_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'max'];
          const rank = (gear) => { const i = GEAR_ORDER.indexOf(gear); return i >= 0 ? i : GEAR_ORDER.length; };
          const requested = rank(effective.reasoningEffort);
          const supported = capabilities.efforts.filter((gear) => rank(gear) <= requested);
          const fallbackEffort = supported.length > 0
            ? supported.sort((a, b) => rank(b) - rank(a))[0]
            : [...capabilities.efforts].sort((a, b) => rank(a) - rank(b))[0];
          return {
            ...effective,
            reasoningEffort: fallbackEffort,
            effortFallbackFrom: effective.reasoningEffort,
            effortSource: 'project-default-fallback',
            capabilities,
          };
        }
        throw new LabError(
          'model_effort_unsupported',
          `reasoningEffort "${effective.reasoningEffort}" is not supported by ${effective.provider}/${effective.model}; allowed: ${capabilities.efforts.join(', ')}`,
          400,
        );
      }
    }
  }
  return { ...effective, capabilities };
}

export function effortChoices(project, modelRef) {
  const option = findModelOption(project, modelRef);
  return option?.reasoningEffort ? [option.reasoningEffort] : [];
}

/**
 * Build the GET /models payload for one project: configured options, role
 * defaults, routing flags and (when ctx.llm is available) live availability.
 */
async function providerCatalog(ctx) {
  const llm = ctx.llm;
  if (!llm || typeof llm.listProviders !== 'function') return [];
  const { catalog: providerCatalogCache } = cacheForLlm(llm);
  if (Date.now() - providerCatalogCache.at < CAPABILITY_TTL_MS) return providerCatalogCache.value;
  let value = [];
  try {
    const providers = llm.listProviders();
    value = await Promise.all(providers.map(async (provider) => {
      let models = [];
      try {
        // `llm.listModels` takes the registered provider ROUTE ID
        // (`deepseek-official`, `tencent-token-plan`, …). `listProviders()`
        // returns that id in `id` and a human display name in `name`; passing
        // the display name makes the runtime throw NO_ADAPTER, which the catch
        // below would otherwise turn into an empty catalog for every provider.
        models = typeof llm.listModels === 'function'
          ? (await llm.listModels(provider.id)).map((model) => ({ id: model.id, name: model.name ?? model.id }))
          : [];
      } catch (fault) {
        reportFault('models.providerCatalog:328', fault);
        models = [];
      }
      // Thinking-strength gears come from the adapter, not from a fixed list.
      // Resolve them per model (cached above) so the settings UI can offer the
      // exact efforts this API accepts. Bounded to keep a huge catalog cheap.
      const withEfforts = [];
      for (const model of models.slice(0, 40)) {
        let efforts = [];
        let defaultEffort = null;
        try {
          const info = await resolveCapabilities(ctx, provider.id, model.id);
          if (info?.available && Array.isArray(info.efforts) && info.efforts.length > 0) {
            efforts = info.efforts;
            defaultEffort = info.defaultEffort ?? null;
          }
        } catch (fault) { reportFault('models.providerCatalog:344', fault); /* keep the model without effort metadata */ }
        withEfforts.push(efforts.length > 0 ? { ...model, efforts, defaultEffort } : model);
      }
      return { id: provider.id, name: provider.name, models: withEfforts.concat(models.slice(40)) };
    }));
  } catch (fault) {
    reportFault('models.providerCatalog:349', fault);
    value = [];
  }
  providerCatalogCache.at = Date.now();
  providerCatalogCache.value = value;
  return value;
}

/** Registered provider route ids (the ids `llm.listModels` accepts). */
export async function registeredProviderIds(ctx) {
  const catalog = await providerCatalog(ctx);
  return catalog.map((entry) => entry.id).filter((id) => typeof id === 'string' && id !== '');
}

export async function buildModelCatalog(ctx, project) {
  const options = [];
  for (const option of project?.config?.modelOptions ?? []) {
    const selection = { provider: option.provider, model: option.model, profileId: option.id };
    if (option.reasoningEffort) selection.reasoningEffort = option.reasoningEffort;
    let availability = { available: null, reason: null };
    try {
      const checked = await validateModelSelection(ctx, project, selection);
      availability = {
        available: checked.capabilities.available,
        reason: checked.capabilities.available ? null : checked.capabilities.reason ?? null,
        efforts: checked.capabilities.efforts ?? [],
        defaultEffort: checked.capabilities.defaultEffort ?? null,
        contextWindow: checked.capabilities.contextWindow ?? null,
      };
    } catch (error) {
      availability = { available: false, reason: error instanceof Error ? error.message : String(error) };
    }
    options.push({
      id: option.id,
      provider: option.provider,
      model: option.model,
      reasoningEffort: option.reasoningEffort ?? null,
      tags: option.tags ?? [],
      pricePerMTokIn: option.pricePerMTokIn ?? 0,
      pricePerMTokOut: option.pricePerMTokOut ?? 0,
      ...availability,
    });
  }
  const roles = {};
  for (const role of ['worker', 'advisor', 'scheduler', 'controller', 'merge', 'gc', 'dashboard']) {
    const selection = resolveModelSelection(ctx, project, null, role);
    roles[role] = selection;
  }
  return {
    projectId: project.id,
    options,
    providers: await providerCatalog(ctx),
    roles,
    default: resolveModelSelection(ctx, project, null, 'worker'),
    routing: {
      advisorMaySelectModels: project.config.routing?.advisorMaySelectModels === true,
      autoUpgrade: project.config.routing?.autoUpgrade === true,
      maxAttempts: project.config.routing?.maxAttempts ?? 2,
    },
    allowlist: project.config.models?.allowed ?? [],
  };
}

/** Cost in USD for one usage record under the selected model option (0 when unpriced). */
export function costOfUsage(project, selectionOrModel, usage) {
  const usageValue = usage ?? {};
  const ref = selectionOrModel ?? {};
  const option = findModelOption(project, ref);
  const inPrice = Number.isFinite(Number(option?.pricePerMTokIn)) && Number(option.pricePerMTokIn) >= 0 ? Number(option.pricePerMTokIn) : 0;
  const outPrice = Number.isFinite(Number(option?.pricePerMTokOut)) && Number(option.pricePerMTokOut) >= 0 ? Number(option.pricePerMTokOut) : 0;
  if (!option || (inPrice === 0 && outPrice === 0)) return { usd: 0, priced: false };
  const nonNeg = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const cacheRead = nonNeg(usageValue.cacheReadTokens);
  const cachedInput = nonNeg(usageValue.inputTokens);
  const outputTokens = nonNeg(usageValue.outputTokens);
  const usd =
    ((cachedInput + cacheRead * 0.1) * inPrice) / 1_000_000 +
    (outputTokens * outPrice) / 1_000_000;
  return { usd: Math.round(usd * 1e6) / 1e6, priced: true };
}

/** Next more expensive configured model profile, for manual/automatic upgrades. */
export function nextTierSelection(project, currentNodeModel) {
  const options = (project?.config?.modelOptions ?? []).filter(
    (option) => (option.pricePerMTokIn ?? 0) + (option.pricePerMTokOut ?? 0) > 0,
  );
  if (options.length === 0) return null;
  const current = findModelOption(project, currentNodeModel ?? {});
  const priceOf = (option) => (option.pricePerMTokIn ?? 0) + (option.pricePerMTokOut ?? 0);
  const currentPrice = current ? priceOf(current) : 0;
  const sorted = [...options].sort((a, b) => priceOf(a) - priceOf(b));
  const next = sorted.find((option) => priceOf(option) > currentPrice && option.id !== current?.id);
  return next ? { ...optionAsRef(next), source: 'escalation' } : null;
}
