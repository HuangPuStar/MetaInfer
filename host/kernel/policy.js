/**
 * Kernel policy: the single source of truth for "who may do what".
 *
 * Two surfaces share this module so they cannot drift:
 *   1. the agent tool (`metainfer_lab`): a per-preset action allowlist. This is
 *      the fix for docs/issues/0001-agent-tool-scope-drift.md — a worker or an
 *      advisor that calls `start_node` / `delete_project` / `auto_stop` gets
 *      `forbidden_action`, not the full 49-action surface.
 *   2. dispatch: experts may propose, never dispatch (G4); only the dispatcher,
 *      the system and a human may take the commit point.
 *
 * The actor is derived from the DSH session (`exec.agent.session.header.meta.
 * agentPreset`), never from model-supplied arguments: a model cannot promote
 * itself by writing `preset: "standard"` into the tool call.
 *
 * Pure functions only; no I/O.
 */
import { issueActorKeyForRegistration } from './actors.js';


/** Coarse capability of every action. Used by policy tables and by the UI. */
export const ACTION_CATALOG = Object.freeze({
  // read
  projects: 'read',
  status: 'read',
  state: 'read',
  get_node: 'read',
  dashboard_get: 'read',
  models: 'read',
  cluster: 'read',
  cluster_config: 'read',
  validate_model: 'read',
  node_files: 'read',
  transcript: 'read',
  runs: 'read',
  run: 'read',
  replay: 'read',
  auto_status: 'read',
  health: 'read',
  dag_map: 'read',
  dag_query: 'read',
  dag_walk: 'read',
  dag_get: 'read',
  dag_diff: 'read',
  ledger_read: 'read',
  status_facts: 'read',
  metrics: 'read',
  resource_status: 'read',
  explain_node: 'read',
  trace_explain: 'read',
  changes_since: 'read',
  wal_query: 'read',
  wal_latest: 'read',
  collection_list: 'read',
  collection_get: 'read',
  collection_create: 'write',
  collection_add: 'write',
  collection_remove: 'write',
  attribute_list: 'read',
  attribute_set: 'write',
  attribute_remove: 'write',
  namespace_list: 'read',
  namespace_register: 'write',
  question_list: 'read',
  question_get: 'read',
  question_ask: 'write',
  question_answer: 'write',
  question_message: 'write',
  question_resolve: 'write',
  node_query: 'read',
  slice_list: 'read',
  slice_create: 'write',
  slice_update: 'write',
  slice_delete: 'write',
  nodes_page: 'read',
  disk_report: 'read',
  disk_prune: 'write',
  events_page: 'read',
  runs_page: 'read',
  review_claims: 'read',
  observe: 'read',
  watchdog_wait: 'read',
  watchdog_guidance: 'control',
  disputes: 'read',
  retention_plan: 'read',
  dispute_open: 'write',
  arbitrate: 'control',
  // project / node writes
  create_project: 'write',
  update_project: 'write',
  update_node: 'write',
  successor: 'write',
  create_merge: 'write',
  finish_merge: 'write',
  approve_node: 'write',
  reject_node: 'write',
  push_project: 'write',
  gpu_job_run: 'write',
  compile_placement: 'write',
  chat: 'write',
  clear_chat: 'write',
  copilot: 'write',
  copilot_retune: 'write',
  ledger_update: 'write',
  intent_submit: 'write',
  intent_list: 'read',
  intent_withdraw: 'write',
  curator_reset: 'control',
  expert_list: 'read',
  expert_recall: 'read',
  curator_nominate: 'write',
  curator_outcome: 'control',
  set_priority: 'write',
  resolve_high_review: 'write',
  resident_open: 'write',
  resident_call: 'write',
  resident_close: 'write',
  claim_review: 'write',
  release_review: 'write',
  // control (runtime / driver)
  start_node: 'control',
  cancel_node: 'control',
  retry_node: 'control',
  escalate_node: 'control',
  message_node: 'control',
  // `step` was the legacy manual Step cycle. It has no handler and no caller
  // (neither host nor client references it) — leaving it here made the policy
  // catalog advertise an action the tool enum cannot reach.
  dispatch_once: 'control',
  auto_start: 'control',
  auto_stop: 'control',
  auto_resume: 'control',
  advance_migration: 'control',
  deliver_to_main: 'control',
  notify_test: 'control',
  dashboard_update: 'control',
  dashboard_refresh: 'control',
  dashboard_chat: 'control',
  dashboard_layout: 'control',
  expert_create: 'control',
  expert_delete: 'control',
  expert_hire: 'control',
  expert_invite: 'control',
  expert_update: 'control',
  expert_rollback: 'control',
  expert_drain: 'control',
  expert_fire: 'control',
  // destructive / cross-project
  delete_project: 'danger',
  cluster_config_update: 'danger',
  // intake
  intake_read: 'read',
  intake_patch: 'write',
  intake_ready: 'write',
  intake_start: 'write',
  intake_message: 'write',
  intake_confirm: 'write',
  intake_discard: 'write',
});

/** All action ids, sorted for stable schemas and error messages. */
export const ALL_ACTIONS = Object.freeze(Object.keys(ACTION_CATALOG).sort());

const READ = ALL_ACTIONS.filter((action) => ACTION_CATALOG[action] === 'read');
const DAG = Object.freeze(['dag_map', 'dag_query', 'dag_walk', 'dag_get', 'dag_diff', 'ledger_read', 'resource_status']);
const EXPERT_PROPOSE = Object.freeze(['claim_review', 'release_review', 'review_claims', 'ledger_update', 'intent_submit', 'intent_withdraw', 'observe', 'disputes', 'dispute_open']);

/**
 * Smallest safe surface for a preset that is not listed below (default-deny).
 *
 * An unlisted preset used to inherit the full 77-action surface, which is how a
 * `lab-chat` session could call `delete_project`. The fallback is now explicit
 * read-only navigation: project/state summaries, DAG reads and the review claim
 * board. Anything else is forbidden until the preset gets a named policy.
 */
export const DEFAULT_PRESET_ACTIONS = Object.freeze([
  'projects',
  'status',
  'state',
  'get_node',
  'dashboard_get',
  'dag_map',
  'dag_query',
  'dag_walk',
  'dag_get',
  'dag_diff',
  'ledger_read',
  'status_facts',
  'metrics',
  'health',
  'review_claims',
  'resource_status',
]);

/**
 * Preset -> allowlist. A preset missing from this table is **denied by default**
 * (`DEFAULT_PRESET_ACTIONS`), never the global list. The only actor that keeps
 * the full surface is one with no preset at all: the operator UI/human session,
 * which is trusted because it is not model output. Every role that can run
 * arbitrary model output must appear here.
 */
export const PRESET_POLICIES = Object.freeze({
  'lab-worker': Object.freeze({
    kind: 'worker',
    allowed: Object.freeze([...READ, ...DAG, 'gpu_job_run']),
    note: 'workers read state, navigate the DAG, and run on-demand short GPU jobs without holding GPUs while thinking',
  }),
  'lab-device-worker': Object.freeze({
    kind: 'worker',
    allowed: Object.freeze(['gpu_job_run']),
    note: 'native device worker uses metainfer_device_exec (and gpu_job_run only when on_demand mode is enabled)',
  }),
  'lab-sandbox-worker-v2': Object.freeze({
    kind: 'worker',
    allowed: Object.freeze(['gpu_job_run']),
    note: 'remote sandbox worker uses metainfer_sandbox (and gpu_job_run only when on_demand mode is enabled)',
  }),
  'lab-unknown-subagent': Object.freeze({
    kind: 'worker',
    allowed: Object.freeze([]),
    note: 'fail-closed sentinel for subagents whose trusted preset is missing or conflicting',
  }),
  'lab-advisor': Object.freeze({
    kind: 'expert',
    allowed: Object.freeze([...READ, ...DAG, ...EXPERT_PROPOSE, 'ledger_update', 'resident_open', 'resident_call', 'resident_close']),
    note: 'experts propose through intents and the ledger; they never start, cancel or delete',
  }),
  'lab-reviewer': Object.freeze({
    kind: 'expert',
    allowed: Object.freeze([...READ, ...DAG, ...EXPERT_PROPOSE, 'ledger_update']),
    note: 'reviewers propose through intents and the ledger',
  }),
  // The generic hired expert (custom proposer/reviewer descriptors resolve to
  // this preset, see host/role-presets.js ROLE_PRESETS.expert). It was declared
  // in presets.patch.yml without a policy row, so it silently fell back to
  // DEFAULT_PRESET_ACTIONS and could not use the propose/intent surface its own
  // descriptors advertise. Same surface as a reviewer, plus a resident session.
  'lab-expert': Object.freeze({
    kind: 'expert',
    allowed: Object.freeze([...READ, ...DAG, ...EXPERT_PROPOSE, 'ledger_update', 'resident_open', 'resident_call', 'resident_close']),
    note: 'hired experts propose through intents and the ledger; they never start, cancel or delete',
  }),
  'lab-branch': Object.freeze({
    kind: 'expert',
    allowed: Object.freeze([...READ, ...DAG, 'resident_open', 'resident_call', 'resident_close']),
    note: 'branch reviewers compress one subtree through a resident read session; they never write the DAG',
  }),
  'lab-lead': Object.freeze({
    kind: 'expert',
    allowed: Object.freeze([...READ, ...DAG, ...EXPERT_PROPOSE, 'ledger_update', 'resident_open', 'resident_call', 'resident_close']),
    note: 'leads materialize proposals through intents and use a resident session for multi-step work',
  }),
  'lab-curator': Object.freeze({
    kind: 'expert',
    allowed: Object.freeze([...READ, ...DAG, ...EXPERT_PROPOSE, 'curator_nominate']),
    note: 'the curator may only nominate; Host applies any close',
  }),
  'lab-chief': Object.freeze({
    kind: 'expert',
    allowed: Object.freeze([...READ, ...DAG, ...EXPERT_PROPOSE, 'ledger_update', 'approve_node', 'reject_node', 'resolve_high_review', 'resident_open', 'resident_call', 'resident_close']),
    note: 'the chief arbitrates proposals; it cannot start or cancel runs',
  }),
  // Stage 5.3.14: an arbiter can observe and resolve one dispute. It has no
  // runtime or DAG-write action, so arbitration cannot become execution.
  'lab-arbiter': Object.freeze({
    kind: 'expert',
    allowed: Object.freeze([...READ, ...DAG, 'observe', 'disputes', 'arbitrate']),
    note: 'the arbiter observes and resolves disputes; it cannot start, cancel or delete',
  }),
  'lab-scheduler': Object.freeze({
    kind: 'system',
    allowed: Object.freeze([...READ, ...DAG]),
    note: 'ordering is deterministic code; the scheduler prompt is a planning aid',
  }),
  'lab-gc': Object.freeze({
    kind: 'system',
    allowed: Object.freeze([...READ, 'node_files', 'transcript']),
    note: 'post-mortem reads only',
  }),
  'lab-intake': Object.freeze({
    kind: 'worker',
    allowed: Object.freeze(['projects', 'intake_read', 'intake_patch', 'intake_ready', 'dag_map', 'dag_query']),
    note: 'the intake session may only edit its own draft and never create or start a project',
  }),
  'lab-controller': Object.freeze({
    kind: 'system',
    allowed: Object.freeze([...READ, ...DAG]),
    note: 'the controller root belongs to the UI; it hosts sessions instead of acting',
  }),
  'lab-chat': Object.freeze({
    kind: 'expert',
    allowed: Object.freeze([
      ...READ,
      ...DAG,
      'update_node',
      'successor',
      'approve_node',
      'reject_node',
      'ledger_update',
      'set_priority',
      'intent_submit',
    ]),
    note: 'the copilot may discuss and edit planned work, but never starts, cancels or deletes',
  }),
  'lab-merge': Object.freeze({
    kind: 'worker',
    allowed: Object.freeze([...READ, ...DAG]),
    note: 'the merge agent edits files in its worktree; the Host commits, so it needs no lab writes',
  }),
  'lab-question': Object.freeze({
    kind: 'expert',
    allowed: Object.freeze([...READ, ...DAG]),
    note: 'question agents only read the DAG, clusters and conversations through lab_explore',
  }),
  'lab-formal': Object.freeze({
    kind: 'expert',
    allowed: Object.freeze([...READ, ...DAG]),
    note: 'formal review assistants read target context and propose drafts; only the human approves',
  }),
  'lab-library': Object.freeze({
    kind: 'expert',
    allowed: Object.freeze([...READ, ...DAG]),
    note: 'library assistants read project context and propose global verification points; only the human publishes or attaches them',
  }),
  'lab-dashboard': Object.freeze({
    kind: 'worker',
    allowed: Object.freeze([...READ, ...DAG, 'metrics', 'status_facts']),
    note: 'the dashboard collector is strictly read-only',
  }),
  'lab-watchdog': Object.freeze({
    kind: 'human',
    allowed: Object.freeze([
      ...READ.filter((action) => action !== 'projects' && !action.startsWith('intake_')),
      ...DAG,
      'approve_node',
      'reject_node',
      'resolve_high_review',
      'arbitrate',
      'dispute_open',
      'update_node',
      'set_priority',
      'successor',
      'create_merge',
      'finish_merge',
      'start_node',
      'retry_node',
      'escalate_node',
      'cancel_node',
      'message_node',
      'disk_prune',
      'ledger_update',
      'intent_submit',
      'intent_withdraw',
      'update_project',
      'auto_start',
      'auto_stop',
      'auto_resume',
      'deliver_to_main',
      'watchdog_wait',
      'watchdog_guidance',
    ]),
    note: 'external autonomous watchdog acts as a human delegate within its single bound project while blocking destructive, cross-project, remote-push, and safety/budget-bypass actions',
  }),
});

/** Actor kinds used by the kernel. Mirrors executor's ACTOR_KINDS. */
export const ACTOR_KIND = Object.freeze({
  HUMAN: 'human',
  EXPERT: 'expert',
  DISPATCHER: 'dispatcher',
  MCP: 'mcp',
  SYSTEM: 'system',
  CHIEF: 'chief',
  LEGACY: 'legacy',
});

/**
 * A session/human/system registration. `actorKey` is the opaque identity and is
 * always minted by the Host registry; `id` is display data only. Any
 * caller-supplied key (input, session, or header/meta) throws a typed
 * ActorKeyError instead of being ignored or treated as a credential.
 */
export function actorForSession(input = {}) {
  const preset = typeof input.agentPreset === 'string' && input.agentPreset ? input.agentPreset : null;
  const policy = preset ? PRESET_POLICIES[preset] : null;
  // Only trusted in-process Host callers (passing `input.kind`) may be SYSTEM;
  // model-driven presets (workers/schedulers/GC/intake/unlisted) never receive
  // SYSTEM kernel privileges.
  const fallbackKind = preset ? ACTOR_KIND.LEGACY : ACTOR_KIND.HUMAN;
  const kind = input.kind ?? (
    policy?.kind === 'expert' ? ACTOR_KIND.EXPERT
      : policy?.kind === 'human' ? ACTOR_KIND.HUMAN
        : fallbackKind
  );
  const rawId = typeof input.sessionId === 'string' && input.sessionId ? input.sessionId : (preset ?? 'human');
  const session = input.session && typeof input.session === 'object' ? input.session : null;
  const actorKey = issueActorKeyForRegistration({
    ...input,
    ...(session ? { session } : {}),
    sessionId: rawId,
  });
  return Object.freeze({
    kind,
    id: rawId,
    actorKey,
    preset,
  });
}

/**
 * Extract the actor from a DSH tool execution. The session header is the only
 * trusted source of the preset; `exec` may be absent in offline tests.
 * @param {object} exec ToolRunContext
 */
export function actorFromToolExecution(exec) {
  const session = exec?.agent?.session;
  const header = session?.header && typeof session.header === 'object' ? session.header : null;
  const headerMeta = header?.meta && typeof header.meta === 'object' ? header.meta : null;
  const sessionMeta = session?.meta && typeof session.meta === 'object' ? session.meta : null;
  const meta = headerMeta || sessionMeta ? { ...(sessionMeta ?? {}), ...(headerMeta ?? {}) } : null;
  const explicitKind = typeof exec?.kind === 'string' && exec.kind ? exec.kind : null;
  // Internal Host callers may pass a bare `{ kind, id }` execution descriptor
  // instead of a DSH agent session. Honor that identity: treating it as a
  // sessionless human is how an automatic high-review policy was attributed to
  // a human operator in the audit trail.
  if (!session && explicitKind) {
    const sessionId = typeof exec.id === 'string' && exec.id
      ? exec.id
      : (typeof exec.sessionId === 'string' && exec.sessionId ? exec.sessionId : explicitKind);
    return actorForSession({
      kind: explicitKind,
      agentPreset: typeof exec.preset === 'string' ? exec.preset : undefined,
      sessionId,
      session,
      actorKey: exec.actorKey,
      meta: exec.meta,
    });
  }
  // Read each trusted session field independently across `header`, `header.meta`,
  // `session.meta`, and `session` so an empty `header.meta = {}` never masks
  // `session.meta`. If any trusted source marks the session as a subagent or
  // names a restricted preset, fail closed: a `'standard'` marker must never
  // override a restricted preset or escalate a subagent to HUMAN.
  const trustedSources = [header, headerMeta, sessionMeta, session].filter((src) => src && typeof src === 'object');
  const distinctPresets = [...new Set(
    trustedSources
      .map((src) => (typeof src.agentPreset === 'string' ? src.agentPreset.trim() : ''))
      .filter(Boolean),
  )];
  const isSubagent = trustedSources.some((src) => (
    src.origin === 'subagent'
    || (typeof src.parentSessionId === 'string' && src.parentSessionId.trim().length > 0)
    || (Number.isFinite(Number(src.delegationDepth)) && Number(src.delegationDepth) > 0)
  ));
  const restrictedPresets = distinctPresets.filter((preset) => preset !== 'standard');
  let agentPreset;
  if (restrictedPresets.length > 1) {
    // Conflicting restricted presets across trusted headers: fail closed.
    agentPreset = 'lab-unknown-subagent';
  } else if (restrictedPresets.length === 1) {
    // A restricted preset always wins even if another layer says 'standard'.
    agentPreset = restrictedPresets[0];
  } else if (distinctPresets.includes('standard')) {
    agentPreset = isSubagent ? 'lab-unknown-subagent' : undefined;
  } else {
    agentPreset = session && isSubagent ? 'lab-unknown-subagent' : undefined;
  }
  const actorKey = trustedSources
    .map((src) => (typeof src.actorKey === 'string' ? src.actorKey.trim() : ''))
    .find(Boolean);
  return actorForSession({
    ...(explicitKind ? { kind: explicitKind } : {}),
    agentPreset,
    sessionId: typeof session?.id === 'string' ? session.id : undefined,
    session,
    actorKey,
    meta,
  });
}

/** @returns {boolean} whether the action names a known action. */
export function isKnownAction(action) {
  return Object.prototype.hasOwnProperty.call(ACTION_CATALOG, action);
}

/** @returns {string[]} the actions this actor may call, sorted. */
export function allowedActions(actor) {
  const preset = actor?.preset;
  if (!preset) return ALL_ACTIONS; // trusted operator/UI session
  const policy = PRESET_POLICIES[preset];
  // READ and DAG overlap; dedupe so `forbidden_action.allowed` is clean.
  return [...new Set(policy ? policy.allowed : DEFAULT_PRESET_ACTIONS)].sort();
}

/**
 * Authorize one agent-tool action.
 * @param {{kind: string, id: string, preset?: string|null}} actor
 * @param {string} action
 * @returns {{ok: true} | {ok: false, code: string, message: string, allowed: string[]}}
 */
export function authorizeAction(actor, action) {
  const allowed = allowedActions(actor);
  if (!isKnownAction(action)) {
    return { ok: false, code: 'unknown_action', message: `unknown action "${String(action)}"`, allowed };
  }
  if (!allowed.includes(action)) {
    return {
      ok: false,
      code: 'forbidden_action',
      message: `action "${action}" is not available to ${actor?.preset ? `preset ${actor.preset}` : 'this actor'}; allowed actions: ${allowed.join(', ')}`,
      allowed,
    };
  }
  return { ok: true };
}

/** Actions allowed for `lab-watchdog` without requiring a projectId (global read-only diagnostics). */
const WATCHDOG_GLOBAL_READ_ACTIONS = new Set(['health', 'cluster', 'cluster_config']);

/** Project config fields that `lab-watchdog` must never modify (hardware isolation & hard budgets). */
const WATCHDOG_FORBIDDEN_CONFIG_KEYS = Object.freeze([
  'devicePolicy',
  'executionMode',
  'resourcePools',
  'sandbox',
  'sandboxProfile',
  'execution',
]);
const WATCHDOG_FORBIDDEN_AUTO_KEYS = Object.freeze([
  'maxWallClockMs',
  'maxTotalWallClockMs',
  'maxCostUsd',
  'maxTokens',
  'hardWallClockStop',
]);

/**
 * Extract the trusted bound projectId for a `lab-watchdog` DSH session.
 *
 * Real DSH `SessionStore.prepare()` keeps only standard `SessionHeader` fields
 * (`version`, `id`, `createdAt`, `cwd`, `parentSession`, `isSeeded`, `origin`,
 * `delegationDepth`, `agentPreset`) and drops custom `meta` keys, so the
 * authoritative binding lives in the Host store (`project.watchdog.sessionId ===
 * exec.agent.session.id`), supplied via `resolveBoundProjectId`. Never read the
 * bound projectId from model-supplied tool arguments; if both a trusted header
 * tag and the Host store binding are present and disagree, fail closed (`null`).
 */
export function watchdogBoundProjectId(exec, resolveBoundProjectId = null) {
  const session = exec?.agent?.session;
  const header = session?.header && typeof session.header === 'object' ? session.header : null;
  const sources = [header?.meta, session?.meta, header, session, exec?.meta]
    .filter((src) => src && typeof src === 'object');
  let headerBound = null;
  for (const src of sources) {
    if (typeof src.watchdogProjectId === 'string' && src.watchdogProjectId.trim()) {
      headerBound = src.watchdogProjectId.trim();
      break;
    }
  }
  const rawSessionId = typeof session?.id === 'string' && session.id.trim()
    ? session.id.trim()
    : (typeof header?.id === 'string' && header.id.trim()
      ? header.id.trim()
      : (typeof exec?.agent?.id === 'string' && exec.agent.id.trim() ? exec.agent.id.trim() : ''));
  let storeBound = null;
  if (rawSessionId && typeof resolveBoundProjectId === 'function') {
    const resolved = resolveBoundProjectId(rawSessionId);
    if (typeof resolved === 'string' && resolved.trim()) {
      storeBound = resolved.trim();
    }
  }
  if (headerBound && storeBound && headerBound !== storeBound) return null;
  return storeBound ?? headerBound;
}

/**
 * Validate `update_project` patches issued by `lab-watchdog` so it can never
 * bypass user-configured hardware isolation or hard wall-clock/cost/token caps.
 */
export function assertWatchdogProjectPatchAllowed(args) {
  if (!args || typeof args !== 'object') return { ok: true };
  const config = args.config && typeof args.config === 'object' && !Array.isArray(args.config) ? args.config : null;
  if (!config) return { ok: true };
  for (const key of WATCHDOG_FORBIDDEN_CONFIG_KEYS) {
    if (Object.prototype.hasOwnProperty.call(config, key)) {
      return {
        ok: false,
        code: 'forbidden_watchdog_patch',
        message: `lab-watchdog may not modify safety boundary config.${key}`,
      };
    }
  }
  const autoCfg = config.auto && typeof config.auto === 'object' && !Array.isArray(config.auto) ? config.auto : null;
  if (autoCfg) {
    for (const key of WATCHDOG_FORBIDDEN_AUTO_KEYS) {
      if (Object.prototype.hasOwnProperty.call(autoCfg, key)) {
        return {
          ok: false,
          code: 'forbidden_watchdog_patch',
          message: `lab-watchdog may not modify hard budget config.auto.${key}`,
        };
      }
    }
  }
  return { ok: true };
}

/**
 * Enforce `lab-watchdog` project-scope binding and safety-boundary patch rules.
 */
export function authorizeWatchdogRequest(actor, args, exec, options = {}) {
  if (actor?.preset !== 'lab-watchdog') return { ok: true };
  const action = args?.action;
  const resolveBoundProjectId = typeof options?.resolveBoundProjectId === 'function'
    ? options.resolveBoundProjectId
    : null;
  const boundProjectId = watchdogBoundProjectId(exec, resolveBoundProjectId);
  const requestedProjectId = typeof args?.projectId === 'string' && args.projectId.trim()
    ? args.projectId.trim()
    : (typeof args?.project_id === 'string' && args.project_id.trim() ? args.project_id.trim() : '');
  if (!WATCHDOG_GLOBAL_READ_ACTIONS.has(action)) {
    if (!boundProjectId) {
      return {
        ok: false,
        code: 'forbidden_project',
        message: 'lab-watchdog session has no trusted bound projectId',
      };
    }
    if (!requestedProjectId || requestedProjectId !== boundProjectId) {
      return {
        ok: false,
        code: 'forbidden_project',
        message: `lab-watchdog is strictly bound to project "${boundProjectId}" and may not access "${requestedProjectId || '(none)'}"`,
      };
    }
  } else if (boundProjectId && requestedProjectId && requestedProjectId !== boundProjectId) {
    return {
      ok: false,
      code: 'forbidden_project',
      message: `lab-watchdog is strictly bound to project "${boundProjectId}" and may not access "${requestedProjectId}"`,
    };
  }
  if (action === 'update_project') {
    return assertWatchdogProjectPatchAllowed(args);
  }
  return { ok: true };
}

/**
 * Dispatch authorization (G4: experts only propose). The envelope calls this
 * before taking the commit point.
 * @param {object} actor
 * @param {string} action `dispatch.start` | `dispatch.preempt` | `dispatch.release` | `dispatch.defer`
 * @param {object} [target]
 */
export function authorizeDispatch(actor, action, target = {}) {
  const kind = actor?.kind;
  if (kind === ACTOR_KIND.EXPERT) {
    return { ok: false, code: 'forbidden_dispatch', message: 'experts may propose but never dispatch (G4)' };
  }
  if (action === 'dispatch.start') {
    if (kind !== ACTOR_KIND.DISPATCHER && kind !== ACTOR_KIND.SYSTEM && kind !== ACTOR_KIND.HUMAN) {
      return { ok: false, code: 'forbidden_dispatch', message: `actor kind ${kind} may not start nodes` };
    }
    const node = target?.node;
    if (node && node.status !== 'planned') {
      return { ok: false, code: 'not_runnable', message: `node is ${node.status}` };
    }
    return { ok: true };
  }
  if (action === 'dispatch.preempt') {
    return kind === ACTOR_KIND.HUMAN || kind === ACTOR_KIND.SYSTEM
      ? { ok: true }
      : { ok: false, code: 'forbidden_dispatch', message: 'preemption requires a human or system actor' };
  }
  if (action === 'dispatch.release' || action === 'dispatch.defer') {
    return kind === ACTOR_KIND.DISPATCHER || kind === ACTOR_KIND.SYSTEM
      ? { ok: true }
      : { ok: false, code: 'forbidden_dispatch', message: 'only the dispatcher manages holds and leases' };
  }
  return { ok: false, code: 'forbidden_dispatch', message: `unknown dispatch action ${String(action)}` };
}

/** The object the dispatch envelope expects. */
export const DISPATCH_POLICY = Object.freeze({ authorize: authorizeDispatch });
