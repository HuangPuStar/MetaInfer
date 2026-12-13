import { LabError } from '../git-engine.js';
import { describePlacementSpec, sanitizePlacementSpec } from '../placement.js';
import { configureProjectMode, validateExecutionDemand, DEFAULT_EXECUTION_PROFILES, normalizeExecutionProfile, resolveExecutionProfile } from '../execution.js';
import { normalizeDevicePolicy } from '../dispatch/device-policy.js';
import { DEFAULT_ROTATION_DAYS } from '../experts/rotation.js';
import { actorForSession, actorFromToolExecution } from '../kernel/policy.js';

const MAX_TIMEOUT_MINUTES = 1440;
// A state index row never carries a full prompt; the inspector loads the node.
const STATE_PROMPT_CHARS = 400;
// Above this DAG size the HTTP index switches to the lean projection unless
// the caller explicitly asks for the old slim shape (`lean=false`).
const STATE_LEAN_NODE_THRESHOLD = 2_000;
// Upper bound on independent root nodes created together with a project.
const MAX_ROOT_NODES = 8;

function text(value, field, { required = false, max = 8000 } = {}) {
  if (value === undefined || value === null) {
    if (required) throw new LabError('bad_request', `${field} is required`);
    return undefined;
  }
  if (typeof value !== 'string') throw new LabError('bad_request', `${field} must be a string`);
  const trimmed = value.trim();
  if (required && !trimmed) throw new LabError('bad_request', `${field} is required`);
  if (trimmed.length > max) throw new LabError('bad_request', `${field} must be at most ${max} characters`);
  return trimmed;
}

function integer(value, field, fallback, min, max) {
  if (value === undefined || value === null) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new LabError('bad_request', `${field} must be a finite number`);
  const rounded = Math.trunc(n);
  if (rounded < min || rounded > max) {
    throw new LabError('bad_request', `${field} must be between ${min} and ${max}`);
  }
  return rounded;
}

function normalizeResourcePools(raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new LabError('bad_request', 'config.resourcePools must be an object');
  }
  const pools = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/.test(key)) {
      throw new LabError('bad_request', `invalid resource key: ${key}`);
    }
    const amount = Number(value);
    if (!Number.isInteger(amount) || amount < 0) {
      throw new LabError('bad_request', `resource "${key}" must be a non-negative integer`);
    }
    pools[key] = amount;
  }
  return pools;
}

function normalizeModelRef(raw, field) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new LabError('bad_request', `${field} must be an object`);
  const provider = text(raw.provider, `${field}.provider`, { required: false, max: 120 });
  const model = text(raw.model, `${field}.model`, { required: false, max: 200 });
  const reasoningEffort = raw.reasoningEffort === undefined
    ? undefined
    : text(raw.reasoningEffort, `${field}.reasoningEffort`, { max: 40 });
  // A role may override ONLY the thinking effort while inheriting the profile's
  // provider/model; provider and model must still come as a pair.
  if ((provider && !model) || (!provider && model)) {
    throw new LabError('bad_request', `${field}: provider and model must be provided together`);
  }
  if (!provider && !model && !reasoningEffort) return undefined;
  return { ...(provider ? { provider } : {}), ...(model ? { model } : {}), ...(reasoningEffort ? { reasoningEffort } : {}) };
}

export function normalizeNeeds(raw, project) {
  if (raw === undefined || raw === null) return { needs: {}, error: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { needs: {}, error: 'needs must be an object like {"gpu": 1}' };
  }
  const pools = project?.config?.resourcePools ?? {};
  const available = Object.keys(pools);
  const needs = {};
  for (const [key, value] of Object.entries(raw)) {
    const name = String(key).trim();
    const amount = Number(value);
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(name)) {
      return { needs: {}, error: `invalid resource name: ${name}` };
    }
    if (!Number.isInteger(amount) || amount < 0 || amount > 64) {
      return { needs: {}, error: `resource ${name} must be an integer 0..64` };
    }
    if (amount === 0) continue;
    if (name === 'machines') {
      if (amount < 1 || amount > 8) return { needs: {}, error: 'needs[machines] must be 1..8' };
      needs.machines = amount;
      continue;
    }
    // Validate against the project pools here too: the scheduling/capacity layer
    // only knows pool keys, so an unknown key used to be accepted and then never
    // gated anything (it looked like the platform silently dropped it).
    if (!(name in pools)) {
      return {
        needs: {},
        error: `unknown resource: ${name} (available: ${available.length > 0 ? available.join(', ') : 'none'}; add it to config.resourcePools or omit needs)`,
      };
    }
    const total = Number(pools[name] ?? 0);
    if (amount > total) {
      return { needs: {}, error: `needs ${name}=${amount} exceeds pool ${name}=${total}` };
    }
    needs[name] = amount;
  }
  return { needs, error: null };
}

function normalizeConfig(raw, base = undefined, { allowMigration = false } = {}) {
  const input = raw === undefined || raw === null ? {} : raw;
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new LabError('bad_request', 'config must be an object');
  }
  const previous = base ?? {};
  if (input.migration !== undefined && !allowMigration
    && JSON.stringify(input.migration) !== JSON.stringify(previous.migration)) {
    throw new LabError('migration_gate_required', 'config.migration may only be changed through advanceMigration');
  }
  const maxNodeTimeoutMinutes = integer(
    input.maxNodeTimeoutMinutes,
    'config.maxNodeTimeoutMinutes',
    previous.maxNodeTimeoutMinutes ?? 240,
    1,
    MAX_TIMEOUT_MINUTES,
  );
  const nodeTimeoutMinutes = integer(
    input.nodeTimeoutMinutes,
    'config.nodeTimeoutMinutes',
    previous.nodeTimeoutMinutes ?? 60,
    1,
    Math.min(MAX_TIMEOUT_MINUTES, maxNodeTimeoutMinutes),
  );
  // Node sessions (worker/merge) run arbitrary experiments. The workspace-write
  // sandbox is enough for CPU work, but GPU runtimes open /dev/kfd (and vendor
  // device nodes) read-write; the file sandbox denies that, so the node looks
  // healthy while torch reports zero devices. `auto` (the default) keeps CPU
  // nodes confined and lifts only nodes that requested GPU/machine resources;
  // a project may also pin any explicit mode.
  const SANDBOX_MODES = ['auto', 'read-only', 'workspace-write', 'danger-full-access'];
  let workerSandboxMode = previous.workerSandboxMode ?? 'auto';
  if (input.workerSandboxMode !== undefined) {
    if (typeof input.workerSandboxMode !== 'string' || !SANDBOX_MODES.includes(input.workerSandboxMode)) {
      throw new LabError(
        'bad_request',
        `config.workerSandboxMode must be one of ${SANDBOX_MODES.join(', ')}`,
      );
    }
    workerSandboxMode = input.workerSandboxMode;
  }
  const config = {
    ...previous,
    resourcePools: input.resourcePools === undefined
      ? (previous.resourcePools ?? {})
      : normalizeResourcePools(input.resourcePools),
    maxRunningNodes: integer(input.maxRunningNodes, 'config.maxRunningNodes', previous.maxRunningNodes ?? 4, 1, 64),
    maxNodes: integer(input.maxNodes, 'config.maxNodes', previous.maxNodes ?? 1024, 1, 20_000),
    // Q5: deferred/pruned nodes are held for restoration but do not consume a
    // hot maxNodes slot; this separate quota bounds the cold set.
    maxDeferred: integer(input.maxDeferred, 'config.maxDeferred', previous.maxDeferred ?? 20, 0, 20_000),
    // Cluster queue priority (higher starts sooner when several projects contend for one GPU).
    clusterPriority: integer(input.clusterPriority, 'config.clusterPriority', previous.clusterPriority ?? 0, 0, 100),
    nodeTimeoutMinutes,
    maxNodeTimeoutMinutes,
    // L2-3: a reservation that shows no activity for this long gets a warning,
    // and twice this long without activity releases it. 0 disables the sweep.
    leaseTtlMinutes: integer(input.leaseTtlMinutes, 'config.leaseTtlMinutes', previous.leaseTtlMinutes ?? 30, 0, 1440),
    // No-effect reservation sweep TTL (bound/reserved with effectStarted=false).
    // Must be registered here: normalizeConfig builds the config key-by-key,
    // so an unlisted key was silently dropped on every project.update (the
    // j20r1n18 retest found TTL writes echoing None while the sweep stayed at
    // the 5-minute default).
    reservationNoEffectTtlMinutes: integer(input.reservationNoEffectTtlMinutes, 'config.reservationNoEffectTtlMinutes', previous.reservationNoEffectTtlMinutes ?? 5, 1, 1440),
    // wave14: grace period before a terminal node's leaked reservation is swept.
    terminalReservationTtlMinutes: integer(input.terminalReservationTtlMinutes, 'config.terminalReservationTtlMinutes', previous.terminalReservationTtlMinutes ?? 2, 0, 1440),
    // Multi-parent Join can silently merge only the first parent on some Git
    // versions; a project may forbid it entirely and use single-parent
    // successors with document-level synthesis instead.
    mergePolicy: {
      allowed: input.mergePolicy?.allowed === undefined
        ? (previous.mergePolicy?.allowed !== false)
        : input.mergePolicy.allowed === true,
    },
    diskPolicy: {
      maxUntrackedMb: integer(input.diskPolicy?.maxUntrackedMb, 'config.diskPolicy.maxUntrackedMb', previous.diskPolicy?.maxUntrackedMb ?? 200, 0, 1_000_000),
      maxFileMb: integer(input.diskPolicy?.maxFileMb, 'config.diskPolicy.maxFileMb', previous.diskPolicy?.maxFileMb ?? 100, 1, 100_000),
    },
    workerSandboxMode,
    execution: {
      ...(previous.execution?.defaultProfile ? { defaultProfile: previous.execution.defaultProfile } : {}),
      profiles: previous.execution?.profiles ?? { ...DEFAULT_EXECUTION_PROFILES },
      taskTypes: previous.execution?.taskTypes ?? {},
    },
  };

  if (input.models !== undefined) {
    if (typeof input.models !== 'object' || Array.isArray(input.models)) {
      throw new LabError('bad_request', 'config.models must be an object');
    }
    const models = { ...(previous.models ?? {}) };
    const roleInputs = {
      ...(input.models.roles && typeof input.models.roles === 'object' && !Array.isArray(input.models.roles)
        ? input.models.roles
        : {}),
    };
    for (const role of ['worker', 'advisor', 'scheduler', 'controller', 'merge', 'gc', 'dashboard']) {
      if (input.models[role] !== undefined) roleInputs[role] = input.models[role];
    }
    for (const [role, raw] of Object.entries(roleInputs)) {
      if (!['worker', 'advisor', 'scheduler', 'controller', 'merge', 'gc', 'dashboard'].includes(role)) continue;
      // An explicit null means "fall back to inheritance": delete the role
      // instead of keeping the previous value (which the merge below would
      // otherwise resurrect from `models.roles`).
      if (raw === null) {
        delete models[role];
        continue;
      }
      const normalized = normalizeModelRef(raw, `config.models.${role}`);
      if (normalized) {
        models[role] = normalized; // flat form used by existing settings UI
      }
    }
    // The settings page and the agent tool both address roles through
    // `models.roles[role]`. Merge it with the same null-deletes-inherit rule so
    // a save actually reaches the role (writing only the legacy flat key was
    // silently dropped and the settings looked like they reverted).
    if (input.models.roles !== undefined) {
      if (typeof input.models.roles !== 'object' || input.models.roles === null || Array.isArray(input.models.roles)) {
        throw new LabError('bad_request', 'config.models.roles must be an object', 400);
      }
      for (const [role, raw] of Object.entries(input.models.roles)) {
        if (!['worker', 'advisor', 'scheduler', 'controller', 'merge', 'gc', 'dashboard'].includes(role)) {
          throw new LabError('bad_request', `unknown model role: ${role}`, 400);
        }
        if (raw === null) {
          delete models[role];
          continue;
        }
        const normalized = normalizeModelRef(raw, `config.models.roles.${role}`);
        if (normalized) models[role] = normalized;
      }
    }
    if (input.models.default !== undefined) {
      const normalized = normalizeModelRef(input.models.default, 'config.models.default');
      if (normalized) models.default = normalized;
    }
    models.roles = Object.fromEntries(
      Object.entries(models).filter(([key]) => ['worker', 'advisor', 'scheduler', 'controller', 'merge', 'gc', 'dashboard'].includes(key)),
    );
    // Thinking strength default: every role inherits this unless it pins its own.
    if (input.models.defaultEffort !== undefined) {
      models.defaultEffort = text(input.models.defaultEffort, 'config.models.defaultEffort', { max: 40 }) ?? 'max';
    } else if (typeof models.defaultEffort !== 'string' || models.defaultEffort.trim() === '') {
      models.defaultEffort = previous.models?.defaultEffort ?? 'max';
    }
    config.models = models;
  }

  if (input.modelOptions !== undefined) {
    if (!Array.isArray(input.modelOptions)) {
      throw new LabError('bad_request', 'config.modelOptions must be an array');
    }
    if (input.modelOptions.length > 50) {
      throw new LabError('bad_request', 'config.modelOptions supports at most 50 entries');
    }
    config.modelOptions = input.modelOptions.map((raw, index) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new LabError('bad_request', `config.modelOptions[${index}] must be an object`);
      }
      const provider = text(raw.provider, `config.modelOptions[${index}].provider`, { required: true, max: 120 });
      const model = text(raw.model, `config.modelOptions[${index}].model`, { required: true, max: 200 });
      const id = text(raw.id, `config.modelOptions[${index}].id`, { max: 120 })
        || `${provider}:${model}${raw.reasoningEffort ? `:${raw.reasoningEffort}` : ''}`;
      const reasoningEffort = raw.reasoningEffort === undefined
        ? undefined
        : text(raw.reasoningEffort, `config.modelOptions[${index}].reasoningEffort`, { max: 60 });
      const tags = Array.isArray(raw.tags)
        ? raw.tags.filter((tag) => typeof tag === 'string').map((tag) => tag.trim()).filter(Boolean).slice(0, 8)
        : [];
      const priceIn = raw.pricePerMTokIn === undefined
        ? 0
        : Number(raw.pricePerMTokIn);
      const priceOut = raw.pricePerMTokOut === undefined
        ? 0
        : Number(raw.pricePerMTokOut);
      if (!Number.isFinite(priceIn) || priceIn < 0 || !Number.isFinite(priceOut) || priceOut < 0) {
        throw new LabError('bad_request', `config.modelOptions[${index}] prices must be non-negative numbers`);
      }
      return {
        id,
        provider,
        model,
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(tags.length > 0 ? { tags } : {}),
        pricePerMTokIn: priceIn,
        pricePerMTokOut: priceOut,
      };
    });
    const seen = new Set();
    for (const option of config.modelOptions) {
      if (seen.has(option.id)) throw new LabError('bad_request', `duplicate modelOptions id: ${option.id}`);
      seen.add(option.id);
    }
  }

  if (input.placementPolicy !== undefined) {
    if (input.placementPolicy !== null && typeof input.placementPolicy !== 'object') {
      throw new LabError('bad_request', 'config.placementPolicy must be an object');
    }
    if (input.placementPolicy === null) {
      config.placementPolicy = { text: '', spec: null, compiledAt: null, explanation: [], warnings: [], compiler: null };
    } else {
      const previousPolicy = previous.placementPolicy ?? {};
      const policyText = input.placementPolicy.text === undefined
        ? (previousPolicy.text ?? '')
        : text(input.placementPolicy.text, 'config.placementPolicy.text', { max: 4000 }) ?? '';
      let spec = previousPolicy.spec ?? null;
      if (input.placementPolicy.spec !== undefined) {
        try {
          spec = sanitizePlacementSpec(input.placementPolicy.spec);
        } catch (error) {
          throw new LabError('bad_request', `config.placementPolicy.spec: ${error.message}`);
        }
      }
      config.placementPolicy = {
        text: policyText,
        spec,
        compiledAt: Number.isFinite(Number(input.placementPolicy.compiledAt))
          ? Number(input.placementPolicy.compiledAt)
          : (previousPolicy.compiledAt ?? null),
        explanation: Array.isArray(input.placementPolicy.explanation)
          ? input.placementPolicy.explanation.filter((item) => typeof item === 'string').slice(0, 40)
          : (previousPolicy.explanation ?? []),
        warnings: Array.isArray(input.placementPolicy.warnings)
          ? input.placementPolicy.warnings.filter((item) => typeof item === 'string').slice(0, 40)
          : (previousPolicy.warnings ?? []),
        compiler: typeof input.placementPolicy.compiler === 'string'
          ? input.placementPolicy.compiler
          : (previousPolicy.compiler ?? null),
        summary: typeof input.placementPolicy.summary === 'string'
          ? input.placementPolicy.summary.slice(0, 2000)
          : (previousPolicy.summary ?? describePlacementSpec(spec)),
      };
    }
  }

  if (input.routing !== undefined) {
    if (typeof input.routing !== 'object' || Array.isArray(input.routing)) {
      throw new LabError('bad_request', 'config.routing must be an object');
    }
    const routing = {
      advisorMaySelectModels: previous.routing?.advisorMaySelectModels ?? false,
      autoUpgrade: previous.routing?.autoUpgrade ?? false,
      // Transient provider failures retry with the SAME model by default; a
      // project may opt out with routing.autoRetry=false.
      autoRetry: previous.routing?.autoRetry ?? true,
      maxAttempts: previous.routing?.maxAttempts ?? 2,
      // wave15 (j20r1n18): opt-in retry for a timeout that committed nothing.
      retryTimeoutWithoutCheckpoint: previous.routing?.retryTimeoutWithoutCheckpoint ?? false,
      // wave23 (j20r1n18): a live worker can go silent for tens of minutes
      // (no activity, no tokens, no error) while it still holds the only GPU
      // slot. 0 disables the watchdog.
      silentWorkerMinutes: previous.routing?.silentWorkerMinutes ?? 0,
      // wave24/wave33 (j20r1n18): the ghost TTL and the rate-limit backoff are
      // read by the reaper; without these entries the routing whitelist dropped
      // the caller's value (0 = disabled / default base).
      orphanRunningMinutes: previous.routing?.orphanRunningMinutes ?? 0,
      rateRetryBaseMs: previous.routing?.rateRetryBaseMs ?? 0,
    };
    if (input.routing.advisorMaySelectModels !== undefined) {
      routing.advisorMaySelectModels = input.routing.advisorMaySelectModels === true;
    }
    if (input.routing.autoUpgrade !== undefined) {
      routing.autoUpgrade = input.routing.autoUpgrade === true;
    }
    if (input.routing.autoRetry !== undefined) {
      routing.autoRetry = input.routing.autoRetry === true;
    }
    if (input.routing.retryTimeoutWithoutCheckpoint !== undefined) {
      routing.retryTimeoutWithoutCheckpoint = input.routing.retryTimeoutWithoutCheckpoint === true;
    }
    if (input.routing.silentWorkerMinutes !== undefined) {
      routing.silentWorkerMinutes = integer(input.routing.silentWorkerMinutes, 'config.routing.silentWorkerMinutes', routing.silentWorkerMinutes, 0, 240);
    }
    if (input.routing.orphanRunningMinutes !== undefined) {
      routing.orphanRunningMinutes = integer(input.routing.orphanRunningMinutes, 'config.routing.orphanRunningMinutes', routing.orphanRunningMinutes, 0, 1440);
    }
    if (input.routing.rateRetryBaseMs !== undefined) {
      routing.rateRetryBaseMs = integer(input.routing.rateRetryBaseMs, 'config.routing.rateRetryBaseMs', routing.rateRetryBaseMs, 0, 600_000);
    }
    if (input.routing.maxAttempts !== undefined) {
      // wave21 (j20r1n18): 3 attempts is too few to keep a short-timebox arm alive --
      // a 20-minute root that has no completed siblings gets attemptCap = max+2,
      // so the schema cap must leave headroom for the "keep experimenting" mode.
      routing.maxAttempts = integer(input.routing.maxAttempts, 'config.routing.maxAttempts', routing.maxAttempts, 1, 10);
    }
    config.routing = routing;
  }

  if (input.execution !== undefined) {
    if (!input.execution || typeof input.execution !== 'object' || Array.isArray(input.execution)
      || ['backend', 'profile', 'driver', 'sandboxProfile'].some((key) => Object.hasOwn(input.execution, key))) {
      throw new LabError('bad_request', 'config.execution must use named profiles; legacy execution.backend/profile is not supported');
    }
    const execution = {
      ...(previous.execution?.defaultProfile ? { defaultProfile: previous.execution.defaultProfile } : {}),
      profiles: { ...(previous.execution?.profiles ?? DEFAULT_EXECUTION_PROFILES) },
      taskTypes: { ...(previous.execution?.taskTypes ?? {}) },
    };
    if (input.execution.profiles !== undefined) {
      if (typeof input.execution.profiles !== 'object' || Array.isArray(input.execution.profiles)) {
        throw new LabError('bad_request', 'config.execution.profiles must be an object');
      }
      for (const [key, value] of Object.entries(input.execution.profiles)) {
        if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(key)) {
          throw new LabError('bad_request', `invalid execution profile name: ${key}`);
        }
        execution.profiles[key] = normalizeExecutionProfile(value);
      }
    }
    if (input.execution.defaultProfile !== undefined) {
      const name = typeof input.execution.defaultProfile === 'string' ? input.execution.defaultProfile.trim() : '';
      if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(name)) {
        throw new LabError('bad_request', 'config.execution.defaultProfile must be a profile name');
      }
      if (!execution.profiles[name]) {
        throw new LabError('bad_request', `default profile ${name} is not defined in config.execution.profiles`);
      }
      execution.defaultProfile = name;
    }
    if (input.execution.taskTypes !== undefined) {
      if (typeof input.execution.taskTypes !== 'object' || Array.isArray(input.execution.taskTypes)) {
        throw new LabError('bad_request', 'config.execution.taskTypes must be an object');
      }
      for (const [taskType, rawProfile] of Object.entries(input.execution.taskTypes)) {
        const key = taskType.trim();
        const profile = typeof rawProfile === 'string' ? rawProfile.trim() : '';
        if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(key)) {
          throw new LabError('bad_request', `invalid task type: ${taskType}`);
        }
        if (!execution.profiles[profile]) {
          throw new LabError('bad_request', `task type ${key} uses unknown execution profile ${profile}`);
        }
        execution.taskTypes[key] = profile;
      }
    }
    config.execution = execution;
  }

  configureProjectMode(config, input.executionMode, base);
  if (input.devicePolicy !== undefined) {
    config.devicePolicy = normalizeDevicePolicy(input.devicePolicy);
    if (config.devicePolicy) {
      const execution = resolveExecutionProfile({config});
      validateExecutionDemand(config, {execution, needs: {gpu:config.devicePolicy.physicalDevices?.length ?? 1}});
    }
  }

  if (input.prompts !== undefined) {
    if (typeof input.prompts !== 'object' || Array.isArray(input.prompts)) {
      throw new LabError('bad_request', 'config.prompts must be an object');
    }
    const prompts = { ...(previous.prompts ?? {}) };
    for (const key of ['workerPrefix', 'advisor', 'scheduler', 'merge', 'gc']) {
      if (input.prompts[key] === undefined) continue;
      const value = text(input.prompts[key], `config.prompts.${key}`, { max: 8000 });
      if (value) prompts[key] = value;
      else delete prompts[key];
    }
    config.prompts = prompts;
  }

  if (input.advisor !== undefined) {
    if (typeof input.advisor !== 'object' || Array.isArray(input.advisor)) {
      throw new LabError('bad_request', 'config.advisor must be an object');
    }
    const advisor = {
      maxProposalsPerPass: previous.advisor?.maxProposalsPerPass ?? 3,
      maxProposalsPerReviewer: previous.advisor?.maxProposalsPerReviewer ?? 2,
      ancestorDepth: previous.advisor?.ancestorDepth ?? 2,
      acceptMode: previous.advisor?.acceptMode ?? 'auto',
      maxPendingProposals: previous.advisor?.maxPendingProposals ?? 20,
      timeoutSeconds: previous.advisor?.timeoutSeconds ?? 180,
      reviewers: previous.advisor?.reviewers ?? [],
      ...(previous.advisor?.roleTimeouts && typeof previous.advisor.roleTimeouts === 'object'
        ? { roleTimeouts: previous.advisor.roleTimeouts }
        : {}),
    };
    if (input.advisor.maxProposalsPerPass !== undefined) {
      advisor.maxProposalsPerPass = integer(input.advisor.maxProposalsPerPass, 'config.advisor.maxProposalsPerPass', advisor.maxProposalsPerPass, 1, 10);
    }
    if (input.advisor.maxProposalsPerReviewer !== undefined) {
      advisor.maxProposalsPerReviewer = integer(input.advisor.maxProposalsPerReviewer, 'config.advisor.maxProposalsPerReviewer', advisor.maxProposalsPerReviewer, 1, 10);
    }
    if (input.advisor.ancestorDepth !== undefined) {
      advisor.ancestorDepth = integer(input.advisor.ancestorDepth, 'config.advisor.ancestorDepth', advisor.ancestorDepth, 1, 5);
    }
    if (input.advisor.acceptMode !== undefined) {
      const mode = input.advisor.acceptMode;
      if (mode !== 'auto' && mode !== 'confirm') {
        throw new LabError('bad_request', 'config.advisor.acceptMode must be "auto" or "confirm"');
      }
      advisor.acceptMode = mode;
    }
    if (input.advisor.maxPendingProposals !== undefined) {
      advisor.maxPendingProposals = integer(input.advisor.maxPendingProposals, 'config.advisor.maxPendingProposals', advisor.maxPendingProposals, 1, 200);
    }
    if (input.advisor.timeoutSeconds !== undefined) {
      advisor.timeoutSeconds = integer(input.advisor.timeoutSeconds, 'config.advisor.timeoutSeconds', advisor.timeoutSeconds, 30, 1800);
    }
    if (input.advisor.roleTimeouts !== undefined) {
      const table = input.advisor.roleTimeouts;
      if (!table || typeof table !== 'object' || Array.isArray(table)) {
        throw new LabError('bad_request', 'config.advisor.roleTimeouts must be an object');
      }
      const roles = {};
      for (const [role, raw] of Object.entries(table)) {
        if (!['branch', 'lead', 'advisor', 'expert', 'chief'].includes(role)) {
          throw new LabError('bad_request', `config.advisor.roleTimeouts.${role} is not a known role`);
        }
        roles[role] = integer(raw, `config.advisor.roleTimeouts.${role}`, null, 30, 1800);
      }
      advisor.roleTimeouts = roles;
    }
    if (input.advisor.reviewers !== undefined) {
      if (!Array.isArray(input.advisor.reviewers)) {
        throw new LabError('bad_request', 'config.advisor.reviewers must be an array');
      }
      advisor.reviewers = input.advisor.reviewers.slice(0, 4).map((raw, index) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw new LabError('bad_request', `config.advisor.reviewers[${index}] must be an object`);
        }
        const lens = text(raw.lens, `config.advisor.reviewers[${index}].lens`, { max: 120 })
          || `reviewer-${index + 1}`;
        const provider = text(raw.provider, `config.advisor.reviewers[${index}].provider`, { required: true, max: 120 });
        const model = text(raw.model, `config.advisor.reviewers[${index}].model`, { required: true, max: 200 });
        const reasoningEffort = raw.reasoningEffort === undefined
          ? undefined
          : text(raw.reasoningEffort, `config.advisor.reviewers[${index}].reasoningEffort`, { max: 40 });
        return { lens, provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) };
      });
    }
    config.advisor = advisor;
  }

  if (input.auto !== undefined) {
    if (typeof input.auto !== 'object' || Array.isArray(input.auto)) {
      throw new LabError('bad_request', 'config.auto must be an object');
    }
    const auto = {
      maxCycles: previous.auto?.maxCycles ?? 50,
      maxWallClockMs: previous.auto?.maxWallClockMs ?? 6 * 60 * 60 * 1000,
      idleCycleLimit: previous.auto?.idleCycleLimit ?? 3,
      debounceMs: previous.auto?.debounceMs ?? 1500,
      cooldownMs: previous.auto?.cooldownMs ?? 5000,
      cycleTimeoutMs: previous.auto?.cycleTimeoutMs ?? 0,
      maxTokens: previous.auto?.maxTokens ?? 0,
      maxCostUsd: previous.auto?.maxCostUsd ?? 0,
    };
    if (input.auto.maxCycles !== undefined) auto.maxCycles = integer(input.auto.maxCycles, 'config.auto.maxCycles', auto.maxCycles, 1, 1000);
    if (input.auto.cycleTimeoutMs !== undefined) auto.cycleTimeoutMs = integer(input.auto.cycleTimeoutMs, 'config.auto.cycleTimeoutMs', auto.cycleTimeoutMs, 60_000, 3_600_000);
    if (input.auto.maxWallClockMs !== undefined) auto.maxWallClockMs = integer(input.auto.maxWallClockMs, 'config.auto.maxWallClockMs', auto.maxWallClockMs, 60_000, 7 * 24 * 60 * 60 * 1000);
    if (input.auto.idleCycleLimit !== undefined) auto.idleCycleLimit = integer(input.auto.idleCycleLimit, 'config.auto.idleCycleLimit', auto.idleCycleLimit, 1, 20);
    if (input.auto.debounceMs !== undefined) auto.debounceMs = integer(input.auto.debounceMs, 'config.auto.debounceMs', auto.debounceMs, 0, 60_000);
    if (input.auto.cooldownMs !== undefined) auto.cooldownMs = integer(input.auto.cooldownMs, 'config.auto.cooldownMs', auto.cooldownMs, 0, 600_000);
    if (input.auto.maxTokens !== undefined) auto.maxTokens = integer(input.auto.maxTokens, 'config.auto.maxTokens', auto.maxTokens, 0, 2_000_000_000);
    if (input.auto.maxCostUsd !== undefined) {
      const value = Number(input.auto.maxCostUsd);
      if (!Number.isFinite(value) || value < 0 || value > 1_000_000) {
        throw new LabError('bad_request', 'config.auto.maxCostUsd must be a non-negative number');
      }
      auto.maxCostUsd = value;
    }
    config.auto = auto;
  }

  if (input.git !== undefined) {
    if (typeof input.git !== 'object' || Array.isArray(input.git)) {
      throw new LabError('bad_request', 'config.git must be an object');
    }
    const git = { ...(previous.git ?? {}) };
    if (input.git.authorName !== undefined) git.authorName = text(input.git.authorName, 'config.git.authorName', { max: 120 });
    if (input.git.authorEmail !== undefined) git.authorEmail = text(input.git.authorEmail, 'config.git.authorEmail', { max: 200 });
    if (input.git.remote !== undefined) git.remote = text(input.git.remote, 'config.git.remote', { max: 500 });
    config.git = git;
  }

  // 5.3.12: rotation threshold policy. N=14 days is the v2 default: long
  // enough for a branch to make progress, short enough to bound single-expert
  // ownership. Projects may pin N (1..365) for an explicit experiment.
  const scheduling = { ...(previous.scheduling ?? {}) };
  if (input.scheduling !== undefined) {
    if (typeof input.scheduling !== 'object' || Array.isArray(input.scheduling)) {
      throw new LabError('bad_request', 'config.scheduling must be an object');
    }
    Object.assign(scheduling, input.scheduling);
  }
  scheduling.rotationDays = integer(
    input.scheduling?.rotationDays,
    'config.scheduling.rotationDays',
    previous.scheduling?.rotationDays ?? DEFAULT_ROTATION_DAYS,
    1,
    365,
  );
  // C1: deferred nodes older than this leave the hot index. They remain in the
  // DAG with archivedAt so a human can still audit or restore them.
  scheduling.deferredTtlDays = integer(
    input.scheduling?.deferredTtlDays,
    'config.scheduling.deferredTtlDays',
    previous.scheduling?.deferredTtlDays ?? 7,
    1,
    365,
  );
  // wave32: a multi-parent join may either be handed to a worker session
  // ('worker', the historical behaviour) or be written by the Host itself
  // ('synthesize'), which removes the 20-minute wall clock and the extra slot
  // from the join path entirely. 08 measured 1.7% join completion over 225
  // attempts, almost all of it join sessions timing out.
  if (input.scheduling?.joinMode !== undefined) {
    const mode = String(input.scheduling.joinMode);
    if (mode !== 'worker' && mode !== 'synthesize') {
      throw new LabError('bad_request', "config.scheduling.joinMode must be 'worker' or 'synthesize'");
    }
    scheduling.joinMode = mode;
  }
  config.scheduling = scheduling;

  // 5.4.2: retention is an explicit policy, not an implicit log rotation. The
  // plan is read-only; deleting/archiving sessions remains an operator action.
  const retention = { ...(previous.retention ?? {}) };
  retention.sessionDays = integer(input.retention?.sessionDays, 'config.retention.sessionDays', retention.sessionDays ?? 90, 1, 3650);
  retention.coldAfterDays = integer(input.retention?.coldAfterDays, 'config.retention.coldAfterDays', retention.coldAfterDays ?? 7, 1, 3650);
  retention.transcriptDays = integer(input.retention?.transcriptDays, 'config.retention.transcriptDays', retention.transcriptDays ?? 180, 1, 3650);
  config.retention = retention;

  // Ensure every project has the full default shape even when created before M4.
  config.advisor = config.advisor ?? { maxProposalsPerPass: 3, maxProposalsPerReviewer: 2, ancestorDepth: 2, acceptMode: 'auto', maxPendingProposals: 20, timeoutSeconds: 180, reviewers: [] };
  config.auto = config.auto ?? { maxCycles: 50, maxWallClockMs: 6 * 60 * 60 * 1000, idleCycleLimit: 3, debounceMs: 1500, cooldownMs: 5000, maxTokens: 0, maxCostUsd: 0 };
  config.modelOptions = config.modelOptions ?? [];
  config.routing = config.routing ?? { advisorMaySelectModels: false, autoUpgrade: false, maxAttempts: 2 };
  config.models = config.models ?? {};
  config.placementPolicy = config.placementPolicy ?? { text: '', spec: null, compiledAt: null, explanation: [], warnings: [], compiler: null };

  // The legacy advisor cycle is gone: every project runs the async expert +
  // deterministic-dispatch runtime. `hierarchy` / `resident` only choose which
  // expert topology supervises the branches; there is no fallback mode.
  const migration = { ...(previous.migration ?? {}), ...(input.migration ?? {}) };
  // The accepted range must include the value the project already stores. It was
  // [2, 3] while the fallback is `previous.migration.phase`, so a project still
  // at phase 1 rejected EVERY config write ("phase must be between 2 and 3") —
  // and passing a phase explicitly is refused by the advanceMigration-only guard,
  // which makes the rejection unavoidable. The effect was that maxNodes,
  // maxCycles and the dashboard settings could not be changed at all on any
  // project created before the refactor.
  //
  // Phase 1 is accepted as a *stored* value only; moving the phase forward stays
  // exclusively advance_migration's job (it enforces the S14 parity gate).
  const phase = integer(migration.phase, 'config.migration.phase', previous.migration?.phase ?? 2, 1, 3);
  // Projects created before the refactor still carry the removed values; coerce
  // them forward instead of failing every later config write.
  const rawExpertMode = input.expertsMode ?? previous.expertsMode ?? migration.expertMode ?? 'hierarchy';
  const expertMode = rawExpertMode === 'legacy-cycle' ? 'hierarchy' : rawExpertMode;
  if (!['hierarchy', 'resident'].includes(expertMode)) {
    throw new LabError('bad_request', 'config.expertsMode must be hierarchy or resident');
  }
  const dispatch = { ...(previous.dispatch ?? {}), ...(input.dispatch ?? {}) };
  // `legacy-llm` / `shadow-deterministic` were removed with the legacy cycle:
  // the deterministic dispatcher is the only strategy now.
  const dispatchStrategy = 'deterministic';
  const contest = { ...(previous.contest ?? {}), ...(input.contest ?? {}) };
  const contestMode = contest.mode ?? previous.contest?.mode ?? 'off';
  if (!['off', 'shadow', 'consensus'].includes(contestMode)) {
    throw new LabError('bad_request', 'config.contest.mode must be off, shadow or consensus');
  }
  config.migration = {
    phase,
    expertMode,
    dispatchStrategy,
    contestMode,
    switchedAt: migration.switchedAt ?? previous.migration?.switchedAt ?? null,
    switchedBy: migration.switchedBy ?? previous.migration?.switchedBy ?? null,
    // S14: the parity gate must be re-run against the same fixture before a
    // phase switch; a missing result means the switch is not yet allowed.
    parity: migration.parity ?? previous.migration?.parity ?? null,
  };
  config.expertsMode = expertMode;
  config.dispatch = { ...dispatch, strategy: dispatchStrategy };
  config.contest = { ...contest, mode: contestMode };
  return config;
}

/**
 * Resolve a tool execution to an actor, but never synthesize the operator from
 * an absent execution. HTTP has no actor context; `exec=null` must fail closed
 * instead of inheriting the human operator's authority.
 */
function actorFromDisputeExecution(exec) {
  if (!exec || typeof exec !== 'object') return null;
  const session = exec.agent?.session;
  if (session && typeof session === 'object' && typeof session.id === 'string' && session.id.length > 0) {
    return actorFromToolExecution(exec);
  }
  // In-process callers may pass an already-resolved actor ({kind,id,preset}).
  // HTTP never does: it always passes null, so this cannot revive the omitted
  // operator fallback on the network path.
  if (typeof exec.kind === 'string' && typeof exec.id === 'string' && exec.id.length > 0) {
    return actorForSession({
      sessionId: exec.id,
      kind: exec.kind,
      ...(typeof exec.preset === 'string' && exec.preset ? { agentPreset: exec.preset } : {}),
    });
  }
  return null;
}

export { STATE_LEAN_NODE_THRESHOLD, MAX_ROOT_NODES, text, integer, normalizeConfig, actorFromDisputeExecution };
