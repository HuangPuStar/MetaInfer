import { reportFault } from './observability/faults.js';
/**
 * M1 lab service: project creation, state projection, edits.
 *
 * The service is transport-free: host/http.js calls the same methods the UI
 * uses, and later phases expose the same operations to agent tools.
 */
import manifest from '../package.json' with { type: 'json' };
import path from 'node:path';
import { buildQuestionTurnPrompt, QUESTION_SYSTEM_PROMPT } from './answer-prompt.js';
import { getFormalPattern, searchFormalPatterns } from './formal-patterns.js';
import { getVerificationLibrary } from './verification-library.js';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { mkdir, readFile, readdir, realpath, rename, stat } from 'node:fs/promises';
import { LabError } from './git-engine.js';
import { startActivation } from './subagent-compat.js';
import { buildModelCatalog, cleanModelRef, resolveModelSelection, validateModelSelection } from './models.js';
import { DEFAULT_ADVISOR_PROMPT, DEFAULT_GC_PROMPT, DEFAULT_MERGE_PROMPT, DEFAULT_SCHEDULER_PROMPT, DEFAULT_WORKER_PREFIX, PROMPT_PLACEHOLDERS } from './prompts.js';
import { executionCapabilities } from './execution.js';
import { faultSnapshot } from './observability/faults.js';
import { newSessionId } from './store.js';
import { createMetricsCollector } from './observability/metrics.js';
import { createExplainer } from './observability/explain.js';
import { createDiffCache, dagGet } from './context/dag.js';
import { createLedgerReader } from './context/ledger.js';
import { projectArgumentDiagnostics, rejection, toActionable } from './kernel/errors.js';
import { actorFromToolExecution, authorizeAction, authorizeWatchdogRequest } from './kernel/policy.js';
import { DISK_PRUNE_EXEC } from './lab/disk-safety.js';
import { leanStateNode, slimStateNode } from './lab/state-projection.js';
export { normalizeNeeds } from './lab/config.js';
import { createProjects } from './lab/projects.js';
import { createDashboards } from './lab/dashboards.js';
import { createEventsAndObservers } from './lab/events-and-observers.js';
import { createProjectSettings } from './lab/project-settings.js';
import { createCopilot } from './lab/copilot.js';
import { createWatchdogManager } from './lab/watchdog.js';
import { createIntake } from './lab/intake.js';
import { createSessionUsageRecorder } from './session-usage.js';
import { createProjectDeletion } from './lab/project-deletion.js';
import { createNodeActions } from './lab/node-actions.js';
import { createQueryAndDispatch } from './lab/query-and-dispatch.js';
import { createExperts } from './lab/experts.js';
import { createGovernance } from './lab/governance.js';
import { createReview } from './lab/review.js';
import { createGpuJobRunner } from './runtime/gpu-job.js';
import { validateWebhookUrl } from './notifier.js';
import { compilePlacementPolicy } from './placement.js';
import { intentId } from './kernel/intent.js';
import { EXPERT_TEMPLATE_CATALOG, EXPERT_TRIGGER_CATALOG, EXPERT_TOOL_NAMES as REGISTRY_TOOL_NAMES } from './experts/registry.js';
import { publicView } from './kernel/actors.js';

export { leanStateNode, slimStateNode };
export const LAB_VERSION = manifest.version;


/**
 * @param {{store: object, git: object, version?: string}} deps
 */
  export function createLabService({ ctx, store, git, runtime, transcript, orchestrator, auto, cluster, clusterAdmin, kernel = null, dispatchOnce = null, operatorAuthority = null, notifier = null, forgetProject = null, deviceLedger = null, sandboxBackend = null, library = null, version = LAB_VERSION }) {
  /**
   * Verify the Host-issued browser credential. HTTP is deliberately not the
   * source of an actor: a verified operator token is mapped to the human actor
   * here, while a missing or forged token stays an absent caller.
   * @param {unknown} token
   */
  function verifyOperatorToken(token) {
    if (!operatorAuthority || typeof operatorAuthority.verify !== 'function') {
      return { ok: false, code: 'operator_required', message: 'this Host has no operator authority' };
    }
    return operatorAuthority.verify(token);
  }

  const verificationLibrary = library ?? getVerificationLibrary();
  const metricsCollector = createMetricsCollector();
  const explainer = createExplainer({ store });
  const ledgerReader = createLedgerReader({ store });
  const diffCache = createDiffCache({ maxProjects: 32 });
  // Short-lived per-project deferred slot reservations so a running requeue+defer
  // does not hold store project locks across runtime I/O yet cannot lose the
  // last maxDeferred slot to a concurrent setNodePriority(deferred).
  const deferredSlotMap = new Map();
  const deferredReservations = {
    count(projectId, excludeToken = null) {
      const set = deferredSlotMap.get(projectId);
      if (!set) return 0;
      return excludeToken && set.has(excludeToken) ? set.size - 1 : set.size;
    },
    add(projectId, token) {
      let set = deferredSlotMap.get(projectId);
      if (!set) { set = new Set(); deferredSlotMap.set(projectId, set); }
      set.add(token);
    },
    release(projectId, token) {
      const set = deferredSlotMap.get(projectId);
      if (!set) return;
      set.delete(token);
      if (set.size === 0) deferredSlotMap.delete(projectId);
    },
    clear(projectId) {
      deferredSlotMap.delete(projectId);
    },
  };
  const gpuJobRunner = createGpuJobRunner({
    store,
    kernel,
    git,
    cluster,
    runtime,
    deviceLedger,
    sandboxBackend,
    subprocess: ctx?.subprocess ?? null,
    requireVerifiedWorktree: true,
    requireExplicitOnDemand: true,
  });
  runtime?.attachGpuJobRunner?.(gpuJobRunner);
  // Exploration budgets are per DSH session, not per call: a model that keeps
  // navigating the DAG must run out of budget inside one pass.
  const budgets = new Map();
  const MAX_BUDGET_SESSIONS = 128;
  function requireProject(projectId) {
    const project = typeof projectId === 'string' && projectId.trim() !== ''
      ? store.getProject(projectId)
      : undefined;
    if (project) return project;
    let candidates = [];
    try { candidates = store.listProjects() ?? []; } catch (fault) { reportFault('lab-service.requireProject:72', fault); /* diagnostics stay best effort */ }
    const diagnostic = projectArgumentDiagnostics(projectId, candidates);
    throw new LabError(diagnostic.code, diagnostic.message, diagnostic.status);
  }

  /**
   * WP P1.7: every service mutation goes through the kernel. Callers that already
   * hold the project lock (dashboard refresh/chat, copilot bookkeeping) use
   * `commitLocked` + the write permit; everyone else uses `commit`.
   */
  async function commitMutations(projectId, mutations, options = {}) {
    if (!kernel?.executor) throw new LabError('unavailable', 'lab service requires kernel.executor', 503);
    const spec = {
      actor: options.actor ?? { kind: 'human', id: 'operator' },
      causeId: options.causeId ?? `service:${projectId}`,
      mutations,
    };
    const result = store.isProjectLocked?.(projectId) === true
      ? await store.withWritePermit(() => kernel.executor.commitLocked(projectId, spec))
      : await kernel.executor.commit(projectId, spec);
    if (result.ok !== true) {
      throw new LabError(result.code ?? 'commit_failed', result.message ?? 'commit failed', 500);
    }
    return result;
  }

  /** Replace arbitrary project fields through the executor (dashboard/chat/copilot). */
  async function commitProjectFields(projectId, set, options = {}) {
    return commitMutations(projectId, [{
      op: 'project.update',
      set,
      ...(options.eventType ? { eventType: options.eventType } : {}),
      ...(options.eventData ? { eventData: options.eventData } : {}),
    }], options);
  }

  /** Validate and, when needed, initialise or clone a repository. */
  /** Git availability and installer facts for the wizard. */
  /** Install Git through the platform installer after explicit consent. */
  /**
   * `state` is an index, not an archive (S4/D16): prompts and report bodies are
   * capped here and the full records are fetched per node on selection
   * (`getNode`). Without this, 5,000 nodes serialize to ~80 MB.
   */
  /** Bounded node list for MCP/host surfaces that must not dump the DAG. */
  /** Full record for one node (inspector/agent deep read); O(1) via the store index. */
  /** Coerce to a trimmed string; null/undefined become ''. */
  /** Ids from an array or a comma-separated string, empty entries dropped. */
  /**
   * Browsing-layer writes (favorites, collections, tags, questions, slices) are still
   * single-writer writes: they go through the kernel permit so `strictWrites=throw`
   * keeps holding for every mutation, not only for DAG commits.
   */
  // ---------------------------------------------------------------------------
  // Slices: named views of the project (a selection, a status filter, future pins).
  // ---------------------------------------------------------------------------
  // ---------------------------------------------------------------------------
  // Query-based node selection: the operator's "select everything that matches".
  // Status/kind are typed fields; text scans title/id/prompt/report; tag matches an
  // attribute key (optionally key=value).
  // ---------------------------------------------------------------------------
  // ---------------------------------------------------------------------------
  // Questions: anchored to nodes/other questions, asked asynchronously and answered
  // by any agent (the expert loop or an operator's assistant) through the tool API.
  // ---------------------------------------------------------------------------
  /** Kick the out-of-band answer pass; failures stay on the question for the UI. */
  /**
   * Attach child conversations under an existing parent question.
   *
   * Hierarchy direction: a child references its parent via anchors.refs, so this appends
   * the parent id to every child's refs. Cycles are rejected.
   */
  /** The exact prompt that would be sent for a draft message (editable preview). */
  // ---------------------------------------------------------------------------
  // Formal review workbench. A target is a human-selected node checkout plus the
  // snapshots and drafts the reviewer is looking at. AI drafts and explanations
  // run in the background on the target's own continuable agent session; only
  // the human approves or rejects.
  // ---------------------------------------------------------------------------
  const FORMAL_SOURCE_EXT = new Set([
    '.cu', '.cuh', '.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.py', '.pyi',
    '.triton', '.ptx', '.sass', '.ll', '.mlir', '.lean', '.rs', '.go', '.js', '.ts',
    '.md', '.txt', '.json', '.yaml', '.yml', '.toml', '.spec', '.sh',
  ]);
  const FORMAL_SKIP_DIRS = new Set(['.git', 'node_modules', '.lake', 'target', '__pycache__', '.venv', 'venv']);

  let legacyCheckpointMigration = null;

  /** Carry legacy target-local checkpoints into the global library once. */
  // ---------------------------------------------------------------------------
  // Attributes (tags) with a namespace registry.
  //
  // A key is `prefix:name`. The prefix decides cardinality/visibility and whether
  // an unknown prefix is accepted (observe), flagged (warn) or rejected (reject).
  // Core fields (status, priority, ...) stay typed fields; they may be projected
  // into `sys:` read-only attributes by the caller, never written here.
  // ---------------------------------------------------------------------------
  const BUILTIN_NAMESPACES = [
    { prefix: 'sys', cardinality: 'single', type: 'any', visibility: 'hidden', mode: 'reject', writableBy: ['host'] },
    { prefix: 'user', cardinality: 'multi', type: 'any', visibility: 'visible', mode: 'reject', writableBy: ['human'] },
    { prefix: 'agent', cardinality: 'multi', type: 'any', visibility: 'visible', mode: 'reject', writableBy: ['agent'] },
  ];

  // ---------------------------------------------------------------------------
  // Collections (clusters): named, nestable sets of records. Dynamic collections
  // carry a query; the UI evaluates them instead of materialising membership.
  // ---------------------------------------------------------------------------
  // ---------------------------------------------------------------------------
  // Global search over the project's records.
  //
  // Scans node identity, prompt, success criteria, report text and commit hashes.
  // One row per node (best field wins) so a palette never shows the same node twice.
  // ---------------------------------------------------------------------------
  // ---------------------------------------------------------------------------
  // Favorites (project-scoped bookmarks for the human UI).
  // ---------------------------------------------------------------------------
  /** Delta read (S10): node ids changed since a revision, or `full` when unknowable. */
  /**
   * Read the DAG write-ahead log.
   *
   * A consumer keeps the `seq` of the last entry it applied and calls this with
   * `fromSeq` = that seq: the reply is exactly the changes since its position, in
   * order, page by page (`cursor`/`nextCursor`) or bounded (`fromSeq`..`toSeq`).
   */
  /** Cursor helper: the newest seq (and total entries) for a project. */
  const dashboardRuns = new Map();
  const dashboardChatRuns = new Map();

  /** Host-computed facts only; no widget body, chat text or agent prose. */
  const OBSERVER_STALL_MS = 15 * 60_000;
  const queueOverloadSince = new Map();
  const OBSERVER_STARVE_MS = 10 * 60_000;
  // The cheap observer long-polls for a full minute; a shorter cap would make
  // the external model poll more often than the checklist (5.3.13) allows.
  const OBSERVER_MAX_WAIT_MS = 60_000;

  /**
   * 5.3.13 observe surface: what is running, what is idle, what the event cursor
   * is and which nodes are stalled, starving, or held by a paused driver.
   * Read-only; escalation writes happen in escalateStalled().
   */
  /** Build the single escalation envelope when any 5.3.13 condition is met. */
  /**
   * Long-poll: hold the request until the event cursor advances, a stall /
   * starvation / driver pause is observable, or the 60s bound expires.
   * No model and no write here.
   */
  /** Deterministic escalation write: one observer event per idle/starve/pause window. */
  /** 5.3.14 bounded observe surface; no handles, no secrets, no writes. */
  /**
   * Arbitration is a limited write: only a dispute resolution, never a runtime
   * action. Human-authority disputes cannot be overridden by a model arbiter.
   */
  /** C14: read the staged switches and the S14 parity gate as one object. */
  /** C14: move one phase at a time; phase > 1 requires a passing S14 parity run. */
  const residentSessions = new Map();
  const RESIDENT_SESSION_TTL_MS = 15 * 60_000;
  const MAX_RESIDENT_SESSIONS = 8;

  /** B16: open a resident Host session; its budget is enforced by the module. */
  /** B16: every tool call, including submit, goes through the same resident session. */
  // ---------------------------------------------------------------------------
  // Project copilot chat: one project-scoped, read-oriented discussion agent per
  // turn. The Host supplies a complete state snapshot and the agent may call the
  // global metainfer_lab tool for live inspection. Persisted in project.chatLog.
  // ---------------------------------------------------------------------------
  // ---------------------------------------------------------------------------
  // Persistent project Copilot session: a root lab-chat agent with a scoped,
  // read-only project-context tool. The Client embeds the native DSH
  // Conversation for this session in a large drawer, so history/trajectory/live
  // thinking are native while the agent still has full project visibility.
  // ---------------------------------------------------------------------------
  const copilotLocks = new Map(); // projectId -> Promise

  /** Append the durable child descriptor if an older Copilot session lacks it. */
  /** Normalized Copilot session list, including one legacy visible session. */
  /**
   * Re-apply the current controller-role model to every private Copilot session
   * of the project. The native composer cold-resumes each private child from its
   * own descriptor, so the next turn of every listed session picks the new
   * provider/model/effort; history is preserved.
   */
  // ---------------------------------------------------------------------------
  // Natural-language new-project intake. The manual form schema is supplied by
  // the Client (the form stays the source of truth); every user turn runs one
  // private child agent that reads/patches the Host-side draft through the
  // global metainfer_lab tool. The human confirms creation in the UI.
  // ---------------------------------------------------------------------------
  const intakeDrafts = new Map();
  let intakeAnchorHandle = null;
  let intakeAnchorSessionId = '';

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      intakeDrafts.clear();
      try {
        intakeAnchorHandle?.dispose?.();
      } catch {
        // best-effort
      }
      intakeAnchorHandle = null;
      intakeAnchorSessionId = '';
    }, 'metainfer-research-lab: intake sessions');
  }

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

  /**
   * Internal/system preemption entrypoint (5.3.2/Q3). The dispatcher owns the
   * decision; this wrapper exists for the process probe and recoverable
   * operator tooling, not as a human bypass of the p0 policy.
   */
  /**
   * Resolve a previewed absolute path to a regular file inside a managed node
   * worktree. Symlinks that escape the worktree are rejected.
   */
  /** Read the durable event trace of one node's external execution. */
  /**
   * Ensure a node's worktree exists for browsing. A worktree deleted to reclaim
   * disk is recreated from the node branch; a planned node gets its branch at
   * the recorded base commit. No experiment is started.
   */
  /**
   * Trace files produced inside one node's worktree (issue #94 follow-up: DAG →
   * trace hop). Read-only: it enumerates, it never opens or writes.
   */
  const traceIndexCache = new Map();
  const TRACE_INDEX_TTL_MS = 120_000;
  /**
   * Which nodes actually produced `*.json.gz` traces.
   *
   * The Profiler picker must not list 900 nodes that have nothing to open, so the
   * Host does one bounded, cached pass over the worktrees instead of letting the
   * client probe node by node. Nodes without a worktree directory are skipped
   * without a filesystem walk, and each existing worktree stops at the first hit.
   */
  /** Resolve a node-relative trace path, refusing anything outside the worktree. */  /** Resolve a node-relative trace path, refusing anything outside the worktree. */
  /**
   * Issue #94: a profiling span may materialise a root DAG node.
   *
   * A trace action ("kernel fusing research", "targeted optimisation") must
   * become an executable task without pretending it descends from a completed
   * node. Root nodes are exactly what `createProject` mints, so this mirrors
   * that shape: status `planned`, `createdBy: 'user'`, its own branch/worktree
   * from the project base commit, and the same counters/event mutation.
   */
  /**
   * One dispatcher for the `metainfer_lab` agent tool (same operations as the UI).
   * @param {object} input tool arguments.
   * @returns {Promise<object>} compact result object for the tool.
   */
  const observerSweepAt = new Map();

  /**
   * Resource-side facts for one node (or the project): queue position, held and
   * free pools, the broker's blocked reason and any reserved start. This is the
   * read-only tool experts use before proposing a smaller shape; it never
   * mutates or reserves anything.
   */
  // ---------------------------------------------------------------------------
  // Disk audit (2026-11-26): worktrees accumulate untracked raw captures. Report
  // what is there and, on explicit human confirmation, move duplicates to trash.
  // ---------------------------------------------------------------------------
  const DISK_AUDIT_MIN_HASH_BYTES = 20 * 1024 * 1024;
  const DISK_AUDIT_MAX_HASH_FILES = 120;

  /** An empty roster means the catalog is available; a non-empty roster is the source of truth. */
  // ---- project-level expert overrides ---------------------------------------
  // The catalog stays immutable. A project edits these seven fields; mayExecute
  // is deliberately absent because only the Host may commit mutations.
  const EXPERT_EDITABLE_FIELDS = Object.freeze(['persona', 'model', 'tools', 'budget', 'triggers', 'mayVeto', 'level']);
  const EXPERT_LEVELS = Object.freeze(['branch', 'lead', 'chief']);
  const EXPERT_TOOL_NAMES = new Set(REGISTRY_TOOL_NAMES);
  const EXPERT_TRIGGER_NAMES = new Set(EXPERT_TRIGGER_CATALOG.map((trigger) => trigger.name));
  const EXPERT_BUDGET_KEYS = Object.freeze(['queriesPerRun', 'tokensPerHour', 'wallClockMs', 'childVotesPerHour']);
  const EXPERT_TEMPLATE_BY_ID = new Map(EXPERT_TEMPLATE_CATALOG.map((template) => [template.id, template]));
  const EXPERT_ID_PATTERN = /^custom:[a-z0-9-]{2,32}$/;
  const CUSTOM_EXPERT_LIMIT = 32;

  /** Merge a project override into a catalog/custom descriptor without mutating it. */
  /** B23: same expert + same branch beyond N days is a deterministic rotation. */
  /** Explicit operator rotation (the production path also rotates automatically). */
  /**
   * C1: archive deferred nodes past their TTL. The sweep is called by the same
   * dispatch tick that rotates experts, so it cannot depend on a human click.
   * A bounded batch keeps one tick from writing hundreds of events.
   */
  /**
   * 5.3.7: a true join primitive. When all direct children of a completed node
   * have committed branches, create the merge node deterministically instead of
   * waiting for a human to run `finish_merge`. The merge still runs as a normal
   * node; `finish_merge` remains the conflict-safe fallback.
   *
   * Only one join per tick is created, and an existing merge with the exact
   * parent set suppresses a duplicate.
   */
  /**
   * 5.4.2: one read model for session/transcript/event retention. It classifies
   * Copilot sessions into hot/cold/prune and reports the event segments already
   * cold-archived by the store. It is deliberately a plan: the Host never
   * deletes a session behind the operator's back.
   */
  /** Called by the dispatch tick, so rotation does not depend on a human click. */
  /** C13 performance: disputes raised/won, not proposal acceptance rate. */
  /** Expert descriptors plus Host-computed performance metrics (Stage 4.1). */
  /** Deterministic expert recall for a task (Stage 4.2 production call site). */
  /**
   * Edit one expert's project-level override. The catalog descriptor remains
   * immutable; this writes a full editable snapshot plus before/after trace so
   * a later rollback is a pure data operation.
   */
  /** Roll one expert override back to the before state recorded by a trace event. */
  /** Create one project-scoped custom expert from a role template. */
  /** Delete a custom expert definition once it is no longer on duty. */
  /** Hire one catalog expert into the project roster. */

  /** Reject expert models whose provider route is not registered on this install. */
  /** Start draining: never cancels a running node, and never pretends it is a fire. */
  /**
   * 5.3.5: temporary invited experts. They use the same roster/lifecycle as a
   * hired expert but carry `temporary` + `expiresAt`; recruitability and
   * rotation exclude an expired invite without deleting its history.
   */
  /**
   * Retire a drained expert. Running nodes must finish first (drain is not a
   * kill), and every unfinished node is handed back to the human owner.
   */
  /** Curator nominations: code recalls, curator only judges and proposes. */
  /** Human feedback that drives the false-close circuit breaker. */
  /**
   * The Host-side appeal window starts when the appeal record was opened. It
   * is intentionally not read from the request: a caller can neither shorten
   * nor extend a cooling-off period, and a withdrawal does not erase the fact
   * that the target was appealed during this window.
   */
  /**
   * The one scope shape an irreversible action accepts. A project-wide action
   * is authorized by the project id, never by a node; a node action is
   * authorized by the node id, never by the project id.
   */
  /**
   * Re-run the complete claim/appeal/human gate at the destructive handler.
   * `submitIntent` is a record of a decision, not the execution path; a
   * transport that deletes or cancels must not be able to skip this.
   */
  /** Append one judgement to the project intent log (Stage 3). */
  /** Bounded, newest-last view of the intent log. */
  /** Replace arbitrary project fields through the executor (dashboard/chat/copilot). */
  async function commitProjectFields(projectId, set, options = {}) {
    return commitMutations(projectId, [{
      op: 'project.update',
      set,
      ...(options.eventType ? { eventType: options.eventType } : {}),
      ...(options.eventData ? { eventData: options.eventData } : {}),
    }], options);
  }

  function requireNode(projectId, nodeId) {
    const node = typeof nodeId === 'string' ? store.getNode(projectId, nodeId) : undefined;
    if (!node) throw new LabError('node_not_found', `unknown node: ${nodeId}`, 404);
    return node;
  }

  const {
  listProjects, validateRepo, prepareRepo, gitStatus, installGit, createProject, getState,
  listNodesPage, getNode, changesSince, walQuery, walLatest, deliverToMain,
  } = createProjects({
  requireProject, store, git, runtime, auto, cluster, kernel, notifier,
  });

  const sessionUsageRecorder = createSessionUsageRecorder({ ctx, store, commitMutations });

  const dashboards = createDashboards({
  requireProject, commitMutations, commitProjectFields, ctx, store, orchestrator, kernel, auto,
  });
  const { refreshDashboard, chatDashboard, updateDashboardLayout, getDashboard, updateDashboard, tickDashboards, startDashboardScheduler } = dashboards;

  const eventsAndObservers = createEventsAndObservers({
  requireProject, commitMutations, getState, autoStatus: (...args) => autoStatus(...args),
  resolveDispute: (...args) => resolveDispute(...args), store, auto, ledgerReader,
  readTools: {
    dagGet: (...args) => dagGetAction(...args),
    dagQuery: (...args) => dagQuery(...args),
    dagMap: (...args) => dagMapAction(...args),
    ledgerRead: (...args) => ledgerRead(...args),
  },
  });
  const {
  getEvents, observerSnapshot, waitForEvents, escalateStalled, observe, arbitrate,
  getReplay, migrationStatus, advanceMigration, openResidentSession, callResidentTool,
  closeResidentSession,
  } = eventsAndObservers;

  const {
  updateProject, updateNode, startNode, getCluster, getClusterConfig, updateClusterConfig,
  compilePlacementPolicyForProject,
  } = createProjectSettings({
  requireProject, commitMutations, commitProjectFields, requireNode,
  setNodePriority: (...args) => setNodePriority(...args),
  authorizeIrreversibleTool: (...args) => authorizeIrreversibleTool(...args),
  ctx, store, kernel, runtime, cluster, clusterAdmin, deferredReservations,
  });

  const {
  CHAT_LIMIT, CHAT_TIMEOUT_MS, chatLocks, chatTextOf, chatMessagesOf, chatPrompt,
  saveChatMessage, clearProjectChat, copilotEntriesOf, createPrivateCopilotSession,
  retuneCopilotSessions, getCopilot, openCopilot,
  } = createCopilot({
  requireProject, commitProjectFields, getState, getEvents, getCluster,
  listRuns: (...args) => listRuns(...args), getRun: (...args) => getRun(...args), ctx,
  store, orchestrator, auto,
  });

  const watchdogManager = createWatchdogManager({
    ctx,
    store,
    kernel,
    auto,
    requireProject,
    commitProjectFields,
    observerSnapshot,
    waitForEvents,
    recordSessionUsage: sessionUsageRecorder.recordUsage,
  });
  const {
    projectIdForSession: watchdogProjectIdForSession,
    startWatchdog,
    beginWatchdogStop,
    finishWatchdogStop,
    stopWatchdog,
    updateWatchdogModel,
    getWatchdog,
    watchdogWait,
    setWatchdogGuidance,
    startSupervisor: startWatchdogSupervisor,
    dispose: disposeWatchdogSupervisor,
  } = watchdogManager;

  const {
  startIntake, readIntake, patchIntake, readyIntake, messageIntake, confirmIntake,
  discardIntake,
  } = createIntake({ createProject, startNode, chatTextOf, ctx, recordSessionUsage: sessionUsageRecorder.recordUsage });

  async function getChat(projectId) {
    const project = requireProject(projectId);
    return {
      projectId,
      messages: chatMessagesOf(project),
      running: chatLocks.has(projectId),
    };
  }

  async function projectChat(projectId, rawText) {
    const trimmed = typeof rawText === 'string' ? rawText.trim() : '';
    if (!trimmed) throw new LabError('bad_request', 'chat text is required', 400);
    if (trimmed.length > CHAT_LIMIT) throw new LabError('bad_request', 'chat text is too long', 400);
    if (chatLocks.has(projectId)) throw new LabError('chat_busy', 'a project copilot turn is already running', 409);
    const project = requireProject(projectId);
    const model = resolveModelSelection(ctx, project, null, 'controller');
    await saveChatMessage(projectId, { role: 'user', text: trimmed, at: Date.now() });
    const current = requireProject(projectId);
    const promptText = chatPrompt(current, trimmed);
    const task = (async () => {
      const startedAt = Date.now();
      let activation;
      let chatSessionId = null;
      let reply = '';
      let failure = null;
      try {
        const controller = await orchestrator.ensureController(current);
        chatSessionId = newSessionId();
        activation = await startActivation(ctx, {
          provider: 'spawn',
          label: `mirl-chat/${projectId}`,
          delivery: 'caller',
          signal: new AbortController().signal,
          childId: chatSessionId,
          request: {
            parent: controller,
            cwd: current.repo.path,
            prompt: [{ type: 'text', text: promptText }],
            agentPreset: 'lab-chat',
            agentOptions: model,
          },
        });
        const result = await Promise.race([
          activation.result,
          new Promise((_, reject) => {
            const timer = setTimeout(
              () => reject(new LabError('chat_timeout', `project chat exceeded ${CHAT_TIMEOUT_MS / 1000}s`, 504)),
              CHAT_TIMEOUT_MS,
            );
            timer.unref?.();
          }),
        ]);
        if (result?.stopReason !== 'completed') failure = `chat stopped: ${result?.stopReason ?? 'unknown'}`;
        reply = chatTextOf(result?.output);
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      } finally {
        if (activation) {
          try {
            await activation.dispose();
          } catch (fault) {
            reportFault('lab-service.task:216', fault);
            // Best-effort cleanup.
          }
        }
        const usageSessionId = activation?.childId ?? chatSessionId;
        if (usageSessionId) {
          await sessionUsageRecorder.recordUsage({
            projectId,
            role: 'copilot',
            sessionId: usageSessionId,
            model,
            startedAt,
            status: failure ? 'failed' : 'completed',
          });
        }
      }
      if (failure) {
        const messages = await saveChatMessage(projectId, { role: 'error', text: `Copilot failed: ${failure}`, at: Date.now() });
        return { messages, running: false, error: failure };
      }
      const messages = await saveChatMessage(projectId, {
        role: 'assistant',
        text: reply || '(copilot returned no text)',
        at: Date.now(),
        model,
      });
      return { messages, running: false };
    })();
    chatLocks.set(projectId, task);
    try {
      return await task;
    } finally {
      chatLocks.delete(projectId);
    }
  }

  async function getModels(projectId) {
    const project = projectId ? requireProject(projectId) : { id: '_new', config: { models: {}, modelOptions: [] } };
    const catalog = await buildModelCatalog(ctx, project);
    return {
      ...catalog,
      promptDefaults: {
        workerPrefix: DEFAULT_WORKER_PREFIX,
        advisor: DEFAULT_ADVISOR_PROMPT,
        scheduler: DEFAULT_SCHEDULER_PROMPT,
        merge: DEFAULT_MERGE_PROMPT,
        gc: DEFAULT_GC_PROMPT,
      },
      promptPlaceholders: PROMPT_PLACEHOLDERS,
    };
  }

  async function escalateNode(projectId, nodeId, input = {}) {
    if (!runtime) throw new LabError('unavailable', 'runtime is not wired', 503);
    const model = input?.model !== undefined ? cleanModelRef(input.model) : undefined;
    if (input?.model !== undefined && !model) {
      throw new LabError('bad_request', 'model must be {profileId} or {provider, model, reasoningEffort?}', 400);
    }
    const timeboxMs = input?.timeboxMs !== undefined
      ? input.timeboxMs
      : (input?.timeboxMinutes !== undefined ? Number(input.timeboxMinutes) * 60_000 : undefined);
    return runtime.escalate(projectId, nodeId, {
      ...(model ? { model } : {}),
      ...(typeof input?.reason === 'string' ? { reason: input.reason } : {}),
      ...(input?.text !== undefined ? { text: input.text } : {}),
      ...(timeboxMs !== undefined ? { timeboxMs } : {}),
    });
  }

  async function retryNode(projectId, nodeId, input = {}) {
    if (!runtime) throw new LabError('unavailable', 'runtime is not wired', 503);
    const model = input?.model !== undefined ? cleanModelRef(input.model) : undefined;
    if (input?.model !== undefined && !model) {
      throw new LabError('bad_request', 'model must be {profileId} or {provider, model, reasoningEffort?}', 400);
    }
    const timeboxMs = input?.timeboxMs !== undefined
      ? input.timeboxMs
      : (input?.timeboxMinutes !== undefined ? Number(input.timeboxMinutes) * 60_000 : undefined);
    try {
      return await runtime.retry(projectId, nodeId, {
        model,
        upgrade: input?.upgrade === true,
        reason: typeof input?.reason === 'string' ? input.reason : undefined,
        ...(input?.text !== undefined ? { text: input.text } : {}),
        ...(timeboxMs !== undefined ? { timeboxMs } : {}),
      });
    } catch (error) {
      // A structural block (for example a replacement chain that already
      // reached a live node) is the real reason the retry is pointless; expose
      // it instead of only the budget envelope.
      if (error && error.code === 'host_budget_held') {
        const project = store.getProject(projectId);
        const blocks = project?.candidateBlocks && typeof project.candidateBlocks === 'object' ? project.candidateBlocks : {};
        const relevant = Object.values(blocks).find((row) => row && row.sourceNodeId === nodeId);
        if (relevant) {
          const detail = `${error.message} (blocked: ${relevant.code} - ${relevant.reason})`;
          throw new LabError(error.code, detail.slice(0, 2000), error.status ?? 409);
        }
      }
      throw error;
    }
  }

  const forgetProjectState = (projectId) => {
    diffCache.reset(projectId);
    deferredReservations.clear(projectId);
    metricsCollector?.reset?.(projectId);
    ledgerReader?.invalidate?.(projectId);
    auto?.forget?.(projectId);
    forgetTraceIndex?.(projectId);
    forgetObserverState?.(projectId);
    dashboards?.forgetProject?.(projectId);
    eventsAndObservers?.forgetProject?.(projectId);
    forgetProject?.(projectId);
  };

  const { deleteProject } = createProjectDeletion({
  diffCache, requireProject,
  authorizeIrreversibleTool: (...args) => authorizeIrreversibleTool(...args), store, git,
  auto, kernel, forgetProject: forgetProjectState,
  });

  const {
  cancelNode, preemptNode, appealPreemption, messageNode, resolveWorktreeFile,
  getExecutionEvents, nodeTraceCandidates, nodeTraceIndex, resolveNodeTrace,
  ensureNodeWorktree, getSessionTranscript, getTranscript, createSuccessor,
  createTraceTask, createMergeNode, pushProject, finishMerge, listRuns, listRunsPage,
  getRun, approveProposal, rejectProposal, autoStart: rawAutoStart, autoStop: rawAutoStop, autoResume: rawAutoResume, autoStatus,
  forgetTraceIndex,
  } = createNodeActions({
  requireProject, commitMutations, requireNode,
  authorizeIrreversibleTool: (...args) => authorizeIrreversibleTool(...args), ctx, store,
  git, runtime, transcript, orchestrator, auto,
  });

  // Serialize per-project autoStart / autoResume / autoStop across the full
  // Watchdog drain + rawAutoStop + Watchdog shutdown window so a concurrent
  // resume/start cannot advance Gen-1 -> Gen-2 mid-drain and be killed by an
  // in-flight stop.
  const autoLifecycleLocks = new Map(); // projectId -> Promise
  const inFlightAutoStops = new Map(); // projectId -> { promise, cancelRunning }

  async function withAutoLifecycleLock(projectId, fn) {
    const prior = autoLifecycleLocks.get(projectId) ?? Promise.resolve();
    const task = prior.catch(() => {}).then(fn);
    autoLifecycleLocks.set(projectId, task);
    try {
      return await task;
    } finally {
      if (autoLifecycleLocks.get(projectId) === task) autoLifecycleLocks.delete(projectId);
    }
  }

  async function autoStart(projectId, options = {}) {
    return withAutoLifecycleLock(projectId, async () => {
      const status = await rawAutoStart(projectId, options);
      if (options?.strategy === 'autonomous') {
        const wdOpt = options?.watchdog;
        if (wdOpt === true || (wdOpt && typeof wdOpt === 'object' && wdOpt.enabled === true)) {
          const started = await startWatchdog(projectId, wdOpt === true ? { enabled: true } : wdOpt);
          return { ...status, watchdog: started.watchdog };
        }
        if (wdOpt !== undefined) {
          await stopWatchdog(projectId, { reason: 'disabled_on_start' }).catch((fault) => reportFault('lab-service.autoStart:stopWatchdog', fault));
        }
      }
      return status;
    });
  }

  async function autoResume(projectId) {
    return withAutoLifecycleLock(projectId, async () => rawAutoResume(projectId));
  }

  async function autoStop(projectId, options = {}) {
    const existingStop = inFlightAutoStops.get(projectId);
    if (existingStop && (options?.cancelRunning === false || existingStop.cancelRunning !== false)) {
      return existingStop.promise;
    }
    const cancelRunning = options?.cancelRunning !== false;
    const stopPromise = withAutoLifecycleLock(projectId, async () => {
      const preAuto = auto?.statusOf?.(projectId) ?? store.getProject(projectId)?.autoState ?? null;
      const expectedGeneration = Number.isFinite(Number(preAuto?.startedAt)) ? Number(preAuto.startedAt) : null;
      const callerSessionId = typeof options?.callerSessionId === 'string' && options.callerSessionId.trim()
        ? options.callerSessionId.trim()
        : null;
      const wdSid = store.getProject(projectId)?.watchdog?.sessionId ?? null;
      const isSelfWatchdog = Boolean(callerSessionId && wdSid && callerSessionId === wdSid);
      // Phase 1: Synchronously install the per-project stopping fence + cancel
      // live Watchdog agent + bounded idle drain WITHOUT blocking on usage flush
      // (`readSurface()`), so rawAutoStop is ALWAYS reachable even if accounting hangs.
      const stopHandle = await beginWatchdogStop(projectId, {
        reason: 'auto_stopped',
        cancelAgent: true,
        callerSessionId,
        waitIdleMs: isSelfWatchdog ? 0 : 1500,
      });
      let skipWatchdogCommit = false;
      try {
        // Phase 2: Re-verify target generation before invoking rawAutoStop so
        // an out-of-band Gen-1 -> Gen-2 resume during drain is never killed.
        if (expectedGeneration !== null) {
          const curAuto = auto?.statusOf?.(projectId) ?? store.getProject(projectId)?.autoState ?? null;
          const curGeneration = Number.isFinite(Number(curAuto?.startedAt)) ? Number(curAuto.startedAt) : null;
          if (curGeneration !== null && curGeneration !== expectedGeneration) {
            skipWatchdogCommit = true;
            return { ...curAuto, cancelled: [], failed: [], staleStopSkipped: true };
          }
        }
        return await rawAutoStop(projectId, options);
      } finally {
        // Phase 3: Commit `watchdog.enabled = false`, run bounded best-effort
        // usage flush, and always release the stopping fence.
        await finishWatchdogStop(stopHandle, {
          skipCommit: skipWatchdogCommit,
          ...(options?.flushTimeoutMs !== undefined ? { flushTimeoutMs: options.flushTimeoutMs } : {}),
        }).catch((fault) => reportFault('lab-service.autoStop:finishWatchdogStop', fault));
      }
    });
    const entry = { promise: stopPromise, cancelRunning };
    inFlightAutoStops.set(projectId, entry);
    try {
      return await stopPromise;
    } finally {
      if (inFlightAutoStops.get(projectId) === entry) inFlightAutoStops.delete(projectId);
    }
  }

  const {
  dispatchOnceAction, resourceStatus, statusFacts, metricsFor, explainNode, traceExplain,
  dagQuery, dagGetAction, dagMapAction, dagWalkAction, dagDiffAction, diskReport,
  diskPrune, nodesPageAction, eventsPageAction, reviewClaimAction, reviewReleaseAction,
  reviewClaimsAction, ledgerRead, ledgerUpdate, curator, forgetObserverState,
  } = createQueryAndDispatch({
  metricsCollector, explainer, ledgerReader, diffCache, budgets, MAX_BUDGET_SESSIONS,
  requireProject, commitMutations, commitProjectFields, requireNode, escalateStalled,
  autoStatus, archiveDeferred: (...args) => archiveDeferred(...args),
  autoJoinCompleted: (...args) => autoJoinCompleted(...args),
  rotateDueExperts: (...args) => rotateDueExperts(...args),
  sweepDisputes: (...args) => sweepDisputes(...args), store, git, orchestrator, auto,
  cluster, dispatchOnce,
  });

  const {
  rotationStatus, rotateExpert, archiveDeferred, autoJoinCompleted, retentionPlan,
  rotateDueExperts, listExperts, recallExpertFor, updateExpert, rollbackExpert,
  createExpert, deleteExpert, hireExpert, inviteExpert, drainExpert, fireExpert,
  nominateDuplicates, recordCuratorOutcome,
  } = createExperts({
  requireProject, commitMutations, commitProjectFields, copilotEntriesOf, curator, ctx,
  store, git, orchestrator, kernel,
  });

  const {
  appealActionOf, expectedScopeKind, authorizeIrreversibleTool, submitIntent, listIntents,
  listDisputes, disputeClasses, openDispute, resolveDispute, reopenDispute, sweepDisputes,
  classBudgetReport,
  } = createGovernance({ requireProject, commitMutations, store, kernel, notifier });

  const {
  generateRetrospective, listRetrospectives, resolveAppeal, withdrawIntent, resetCurator,
  resolveHighReview, sweepHighReviews, setNodePriority,
  } = createReview({
  requireProject, commitMutations, requireNode, statusFacts, curator, appealActionOf,
  expectedScopeKind, listDisputes, classBudgetReport, store, kernel, runtime, deferredReservations,
  });

  async function agentTool(input, exec = null) {
    // Aliases: models routinely pass project_id/node_id/run_id (snake_case from
    // prose) or a display label in projectId. Accept the snake_case aliases
    // explicitly (never silently drop them), then let requireProject() produce a
    // diagnostic error for labels/typos instead of "unknown project: undefined".
    if (input && typeof input === 'object') {
      const aliased = { ...input };
      for (const [alias, canonical] of [['project_id', 'projectId'], ['node_id', 'nodeId'], ['run_id', 'runId'], ['session_id', 'sessionId'], ['intent_id', 'intentId']]) {
        if (aliased[canonical] == null && aliased[alias] != null) { aliased[canonical] = aliased[alias]; delete aliased[alias]; }
      }
      input = aliased;
    }
    const action = input?.action;
    let actor;
    try {
      actor = actorFromToolExecution(exec);
    } catch (error) {
      return rejection(error?.code ?? 'caller_supplied_actor_key', error?.message ?? String(error));
    }
    // Defense in depth: enforce preset action policy directly inside service.agentTool
    // as well as host/agent-tool.js so direct callers cannot bypass preset restrictions.
    if (actor?.preset) {
      if (action === 'disk_prune' && authorizeAction(actor, 'disk_report').ok === true) {
        // disk_prune enforces its own server-side human operator gate via assertDiskPruneAuthorized
        // while permitting read-only dryRun previews for presets that can inspect disk_report.
      } else {
        const verdict = authorizeAction(actor, action);
        if (!verdict.ok && verdict.code === 'forbidden_action') {
          throw new LabError(verdict.code, verdict.message, 403);
        }
      }
      const watchdogVerdict = authorizeWatchdogRequest(actor, input, exec, {
        resolveBoundProjectId: watchdogProjectIdForSession,
      });
      if (!watchdogVerdict.ok) {
        throw new LabError(watchdogVerdict.code, watchdogVerdict.message, 403);
      }
    }
    if (action === 'projects') return { projects: await listProjects() };
    if (action === 'status') {
      if (!input?.projectId) return { projects: await listProjects() };
      const state = await getState(input.projectId);
      return {
        project: state.project,
        nodes: state.nodes.map((node) => ({
          id: node.id,
          title: node.title,
          status: node.status,
          parentId: node.parentId,
          needs: node.needs,
          lease: node.lease ?? null,
          resourceWait: node.resourceWait ?? null,
          timeboxMs: node.timeboxMs,
          deadlineAt: node.deadlineAt ?? null,
          headCommit: node.git?.headCommit ?? null,
          model: node.model ?? null,
          modelResolved: node.modelResolved ?? null,
          attempts: (node.attempts ?? []).map((attempt) => ({
            index: attempt.index,
            model: attempt.model ?? null,
            startedAt: attempt.startedAt,
            endedAt: attempt.endedAt ?? null,
            status: attempt.status ?? null,
            stopReason: attempt.stopReason ?? null,
            error: attempt.error ?? null,
            costUsd: attempt.costUsd ?? null,
            usage: attempt.usage ?? null,
          })),
          usage: node.usage ?? null,
          costUsd: node.costUsd ?? null,
          report: node.report ? { summary: node.report.summary, success: node.report.success } : null,
          reportText: node.reportText ? String(node.reportText).slice(0, 500) : null,
          error: node.error ?? null,
          termination: node.termination ?? null,
          followUps: node.followUps?.length ?? 0,
        })),
        edges: state.edges,
        resources: state.resources,
        cluster: state.cluster,
        revision: state.revision,
      };
    }
    if (action === 'create_project') {
      const result = await createProject(input);
      return {
        project: result.project,
        rootNode: result.rootNode,
        rootNodes: result.rootNodes,
        revision: result.revision,
      };
    }
    if (action === 'state') return getState(input?.projectId, input?.sinceRevision, { full: input?.full === true, modelSafe: true });
    if (action === 'changes_since') return changesSince(input?.projectId, input?.sinceRevision);
    if (action === 'wal_query') return walQuery(input);
    if (action === 'wal_latest') return walLatest(input?.projectId);
    if (action === 'slice_list') return sliceList(input?.projectId);
    if (action === 'slice_create') return sliceCreate(input?.projectId, input ?? {});
    if (action === 'slice_update') return sliceUpdate(input?.projectId, input?.sliceId, input ?? {});
    if (action === 'slice_delete') return sliceDelete(input?.projectId, input?.sliceId);
    if (action === 'node_query') return queryNodes(input?.projectId, input ?? {});
    if (action === 'question_list') return questionList(input?.projectId, input ?? {});
    if (action === 'question_get') return questionGet(input?.projectId, input?.questionId);
    if (action === 'question_ask') return questionAsk(input?.projectId, input ?? {});
    if (action === 'question_answer') return questionAnswer(input?.projectId, input?.questionId, input ?? {});
    if (action === 'question_message') return questionMessage(input?.projectId, input?.questionId, input ?? {});
    if (action === 'question_answer_now') return questionAnswerNow(input?.projectId, input?.questionId);
    if (action === 'question_preview') return questionPreview(input?.projectId, input ?? {});
    if (action === 'question_attach') return questionAttach(input?.projectId, input?.parentId ?? input?.questionId, input ?? {});
    if (action === 'question_resolve') return questionResolve(input?.projectId, input?.questionId, input ?? {});
    if (action === 'namespace_list') return namespaceList(input?.projectId);
    if (action === 'namespace_register') return namespaceRegister(input?.projectId, input ?? {});
    if (action === 'attribute_list') return attributesOf(input?.projectId, firstString(input?.subjectType) || 'node', firstString(input?.subjectId));
    if (action === 'attribute_set') return attributeSet(input?.projectId, input ?? {});
    if (action === 'attribute_remove') return attributeRemove(input?.projectId, input ?? {});
    if (action === 'collection_list') return listCollections(input?.projectId);
    if (action === 'collection_get') return getCollection(input?.projectId, input?.collectionId);
    if (action === 'collection_create') return createCollection(input?.projectId, input ?? {});
    if (action === 'collection_add') return addCollectionMembers(input?.projectId, input?.collectionId, input ?? {});
    if (action === 'collection_remove') return removeCollectionMembers(input?.projectId, input?.collectionId, input ?? {});
    if (action === 'get_node') return getNode(input?.projectId, input?.nodeId);
    if (action === 'update_project') {
      if (input?.config && Object.hasOwn(input.config,'devicePolicy')) {
        throw new LabError('operator_required', 'Change a project device allowlist in the operator settings.', 403);
      }
      return updateProject(input?.projectId, input ?? {});
    }
    if (action === 'update_node') return updateNode(input?.projectId, input?.nodeId, input ?? {}, actor, exec);
    if (action === 'cluster') return getCluster(input?.projectId);
    if (action === 'cluster_config') return getClusterConfig();
    if (action === 'compile_placement') return compilePlacementPolicyForProject(input?.projectId, input?.text);
    if (action === 'cluster_config_update') return updateClusterConfig(input);
    if (action === 'models') return getModels(input?.projectId);
    if (action === 'validate_model') {
      const project = requireProject(input?.projectId);
      const llm = ctx?.llm;
      let providers = null;
      try {
        providers = typeof llm?.listProviders === 'function' ? llm.listProviders().slice(0, 4) : null;
      } catch (error) {
        providers = { error: error instanceof Error ? error.message : String(error) };
      }
      return {
        hasCtx: Boolean(ctx),
        hasLlm: Boolean(llm),
        llmKeys: llm ? Object.keys(Object.getPrototypeOf(llm) ?? {}).slice(0, 20) : null,
        hasResolveModel: typeof llm?.resolveModel === 'function',
        hasListProviders: typeof llm?.listProviders === 'function',
        providers,
        validated: await validateModelSelection(ctx, project, cleanModelRef(input?.model) ?? input?.model),
      };
    }
    if (action === 'start_node') return startNode(input?.projectId, input?.nodeId);
    if (action === 'retry_node') return retryNode(input?.projectId, input?.nodeId, input);
    if (action === 'escalate_node') return escalateNode(input?.projectId, input?.nodeId, input);
    if (action === 'delete_project') return deleteProject(input?.projectId, {
      removeWorktrees: input?.removeWorktrees === true,
      removeGitRefs: input?.removeGitRefs === true,
      nodeId: input?.nodeId, exec,
    });
    if (action === 'cancel_node') return cancelNode(input?.projectId, input?.nodeId, {
      exec,
      claim: input?.claim,
      chiefConfirmed: input?.chiefConfirmed,
      ...(actor?.preset === 'lab-watchdog' ? { humanConfirmed: true } : {}),
    });
    if (action === 'message_node') return runtime.message(input?.projectId, input?.nodeId, input?.text);
    if (action === 'node_files') return ensureNodeWorktree(input?.projectId, input?.nodeId);
    if (action === 'replay') return getReplay(input?.projectId, { limit: input?.limit, afterSeq: input?.afterSeq, nodeLimit: input?.nodeLimit });
    if (action === 'dashboard_get') return getDashboard(input?.projectId);
    if (action === 'dashboard_update') return updateDashboard(input?.projectId, { spec: input?.dashboardSpec ?? input?.spec });
    if (action === 'dashboard_refresh') return refreshDashboard(input?.projectId, { force: true });
    if (action === 'dashboard_chat') return chatDashboard(input?.projectId, input?.text);
    if (action === 'dashboard_layout') return updateDashboardLayout(input?.projectId, input?.layouts);
    if (action === 'transcript') return getTranscript(input?.projectId, input?.nodeId, input?.afterSeq, input?.limit);
    if (action === 'successor') return createSuccessor(input?.projectId, input?.nodeId, input);
    if (action === 'create_merge') return createMergeNode(input?.projectId, input);
    if (action === 'finish_merge') return finishMerge(input?.projectId, input?.nodeId, input);
    if (action === 'push_project') return pushProject(input?.projectId, input);
    if (action === 'approve_node') return approveProposal(input?.projectId, input?.nodeId);
    if (action === 'reject_node') return rejectProposal(input?.projectId, input?.nodeId);
    if (action === 'auto_start') return autoStart(input?.projectId);
    if (action === 'auto_stop') {
      const callerSessionId = exec?.agent?.session?.id ?? exec?.agent?.id ?? null;
      return autoStop(input?.projectId, callerSessionId ? { callerSessionId } : {});
    }
    if (action === 'auto_resume') return autoResume(input?.projectId);
    if (action === 'auto_status') return autoStatus(input?.projectId);
    if (action === 'advance_migration') return advanceMigration(input?.projectId, input ?? {}, exec);
    if (action === 'runs') return listRuns(input?.projectId, input?.limit);
    if (action === 'runs_page') { requireProject(input?.projectId); return store.pageRuns(input?.projectId, { limit: input?.limit, cursor: input?.cursor }); }
    if (action === 'run') return getRun(input?.projectId, input?.runId);
    if (action === 'chat') return projectChat(input?.projectId, input?.text);
    if (action === 'clear_chat') return clearProjectChat(input?.projectId);
    if (action === 'copilot') return openCopilot(input?.projectId, { create: input?.create === true, title: input?.title, sessionId: input?.sessionId });
    if (action === 'copilot_retune') return retuneCopilotSessions(input?.projectId);
    if (action === 'intake_read') return readIntake(input?.intakeId);
    if (action === 'intake_patch') return patchIntake(input?.intakeId, input?.values);
    if (action === 'intake_ready') return readyIntake(input?.intakeId);
    if (action === 'intake_start') return startIntake(input);
    if (action === 'intake_message') return messageIntake(input?.intakeId, input?.text);
    if (action === 'intake_confirm') return confirmIntake(input?.intakeId, {
      start: input?.start === true,
      config: input?.config,
      needs: input?.needs,
      ...(input?.cpuOnly !== undefined ? { cpuOnly: input.cpuOnly } : {}),
      ...(input?.timeboxMinutes !== undefined ? { timeboxMinutes: input.timeboxMinutes } : {}),
      ...(input?.createIfMissing === true ? { createIfMissing: true } : {}),
      ...(input?.allowNestedRepo === true ? { allowNestedRepo: true } : {}),
    });
    if (action === 'intake_discard') return discardIntake(input?.intakeId);
    if (action === 'status_facts') return statusFacts(input?.projectId);
    if (action === 'resource_status') return resourceStatus(input?.projectId, input?.nodeId ?? null);
    if (action === 'dispatch_once') return dispatchOnceAction(input?.projectId, { maxStarts: input?.limit });
    if (action === 'metrics') return metricsFor(input?.projectId);
    if (action === 'explain_node') return explainNode(input?.projectId, input?.nodeId, { window: input?.window });
    if (action === 'trace_explain') return traceExplain(input?.projectId, input?.nodeId, { window: input?.window });
    if (action === 'dag_query') return dagQuery(input?.projectId, input, exec);
    if (action === 'dag_get') return dagGetAction(input?.projectId, input, exec);
    if (action === 'dag_map') return dagMapAction(input?.projectId, input);
    if (action === 'dag_walk') return dagWalkAction(input?.projectId, input);
    if (action === 'dag_diff') return dagDiffAction(input?.projectId, input);
    if (action === 'nodes_page') return nodesPageAction(input?.projectId, input);
    if (action === 'disk_report') return diskReport(input?.projectId);
    if (action === 'disk_prune') {
      const payload = input && typeof input === 'object' ? { ...input, [DISK_PRUNE_EXEC]: exec } : { [DISK_PRUNE_EXEC]: exec };
      return diskPrune(input?.projectId, payload);
    }
    if (action === 'events_page') return eventsPageAction(input?.projectId, input);
    if (action === 'claim_review') return reviewClaimAction(input?.projectId, input, exec);
    if (action === 'release_review') return reviewReleaseAction(input?.projectId, input, exec);
    if (action === 'review_claims') return reviewClaimsAction(input?.projectId);
    if (action === 'observe') return observe(input?.projectId);
    if (action === 'watchdog_wait') return watchdogWait(input?.projectId, input, exec);
    if (action === 'watchdog_guidance') return setWatchdogGuidance(input?.projectId, input, exec);
    if (action === 'disputes') return listDisputes(input?.projectId, { limit: input?.limit, status: input?.status ?? null });
    if (action === 'dispute_open') return openDispute(input?.projectId, input, exec);
    if (action === 'arbitrate') return arbitrate(input?.projectId, input, exec);
    if (action === 'health') return health();
    if (action === 'ledger_read') return ledgerRead(input?.projectId, input?.limits);
    if (action === 'ledger_update') return ledgerUpdate(input?.projectId, input, exec);
    if (action === 'set_priority') return setNodePriority(input?.projectId, input?.nodeId, input, actor);
    if (action === 'resolve_high_review') return resolveHighReview(input?.projectId, input?.nodeId, { ...input, action: input?.decision }, exec);
    if (action === 'resident_open') return openResidentSession(input?.projectId, input, exec);
    if (action === 'resident_call') return callResidentTool(input?.projectId, input, exec);
    if (action === 'resident_close') return closeResidentSession(input?.projectId, input?.sessionId, exec);
    if (action === 'intent_submit') return submitIntent(input?.projectId, input, exec);
    if (action === 'intent_list') return listIntents(input?.projectId, { limit: input?.limit, kind: input?.kind ?? null });
    if (action === 'expert_list') return listExperts(input?.projectId, { actor: exec ? actorFromToolExecution(exec) : null });
    if (action === 'expert_recall') return recallExpertFor(input?.projectId, input?.task ?? input?.text ?? '', { limit: input?.limit, actor: exec ? actorFromToolExecution(exec) : null });
    if (action === 'expert_hire') return hireExpert(input?.projectId, input, exec);
    if (action === 'expert_invite') return inviteExpert(input?.projectId, input, exec);
    if (action === 'expert_update') return updateExpert(input?.projectId, input, exec);
    if (action === 'expert_rollback') return rollbackExpert(input?.projectId, input, exec);
    if (action === 'expert_drain') return drainExpert(input?.projectId, input, exec);
    if (action === 'expert_fire') return fireExpert(input?.projectId, input, exec);
    if (action === 'expert_create') return createExpert(input?.projectId, input, exec);
    if (action === 'expert_delete') return deleteExpert(input?.projectId, input, exec);
    if (action === 'curator_nominate') return nominateDuplicates(input?.projectId, input, exec);
    if (action === 'curator_outcome') return recordCuratorOutcome(input);
    if (action === 'curator_reset') return resetCurator();
    if (action === 'intent_withdraw') return withdrawIntent(input?.projectId, input?.intentId, input, exec);
    if (action === 'gpu_job_run') return gpuJobRunner.runGpuJob(input?.projectId, input?.nodeId, input, exec);
    if (action === 'deliver_to_main') return deliverToMain(input?.projectId, input);
    if (action === 'notify_test') return testNotification(input?.projectId, input);
    if (action === 'retention_plan') return retentionPlan(input?.projectId, input);
    throw new LabError('unknown_command', `unknown metainfer_lab action: ${String(action)}`, 400);
  }

  async function testNotification(projectId, input = {}) {
    const project = projectId ? requireProject(projectId) : { id: '_global', name: 'MetaInfer Global', config: {} };
    let validatedNotifications = null;
    if (input?.notifications !== undefined) {
      const rawN = input.notifications;
      if (!rawN || typeof rawN !== 'object' || Array.isArray(rawN)) {
        throw new LabError('bad_request', 'notifications must be an object', 400);
      }
      const allowPrivateNetwork = Boolean(
        rawN.allowPrivateNetwork === true
        || project?.config?.notifications?.allowPrivateNetwork === true
        || process.env.METAINFER_ALLOW_PRIVATE_WEBHOOKS === '1',
      );
      const webhooks = Array.isArray(rawN.webhooks) ? rawN.webhooks.slice(0, 8).map((row, idx) => {
        const url = typeof row?.url === 'string' ? row.url.trim() : '';
        const checked = validateWebhookUrl(url, { allowPrivateNetwork });
        if (!checked.ok) {
          throw new LabError('bad_request', `notifications.webhooks[${idx}].url rejected: ${checked.reason}`, 400);
        }
        const kind = typeof row?.kind === 'string' && ['auto', 'generic', 'feishu', 'dingtalk', 'wecom', 'slack'].includes(row.kind) ? row.kind : 'auto';
        const secret = typeof row?.secret === 'string' && row.secret.trim() ? row.secret.trim().slice(0, 500) : undefined;
        return { url, kind, ...(secret ? { secret } : {}) };
      }) : [];
      validatedNotifications = {
        enabled: rawN.enabled !== false,
        webhooks,
        ...(allowPrivateNetwork ? { allowPrivateNetwork: true } : {}),
      };
    }
    const targetProject = validatedNotifications
      ? { ...project, config: { ...(project.config ?? {}), notifications: validatedNotifications } }
      : project;
    if (!notifier?.sendTest) {
      return { sent: 0, skipped: 'notifier_unavailable', results: [] };
    }
    return notifier.sendTest(targetProject, { note: input?.note ?? '' });
  }

  async function health() {
    // Status is the cached coordinator snapshot. Never probe devices or perform
    // network I/O just to populate a project wizard.
    const state = cluster?.getStatus?.();
    const total = state?.pools?.gpu?.total;
    const localMachineId = typeof state?.machineId === 'string' && state.machineId.trim() ? state.machineId.trim() : null;
    const localDevicesCount = Array.isArray(state?.devices)
      ? state.devices.filter((d) => d && (!localMachineId || !d.machineId || d.machineId === localMachineId)).length
      : null;
    return {
      name: 'metainfer-research-lab',
      version,
      domain: store.domainName,
      storage: 'ready',
      diagnostics: faultSnapshot(),
      executionModes: { ...executionCapabilities(), clusterPlacementMode: cluster?.placementMode ?? 'local', clusterEnabled: cluster?.enabled === true,
        clusterGpuTotal: Number.isSafeInteger(total) ? total : null,
        clusterLocalGpuCount: Number.isSafeInteger(localDevicesCount) ? localDevicesCount : null },
      projects: store.listProjects().length,
      writes: typeof store.writeStats === 'function' ? store.writeStats() : null,
      // Metadata only: lets an open page tell whether its injected token came
      // from this Host process without sending or exposing the token itself.
      operatorIssuedAt: Number.isFinite(operatorAuthority?.issuedAt) ? operatorAuthority.issuedAt : null,
    };
  }

  function favoritesOf(projectId) {
    const project = requireProject(projectId);
    const rows = store.listFavorites(project.id);
    return publicView({ projectId: project.id, favorites: rows });
  }


  async function addFavorite(projectId, input = {}) {
    const project = requireProject(projectId);
    const type = firstString(input.type) || 'node';
    const id = firstString(input.id);
    if (id === '') throw new LabError('bad_request', 'favorite id is required', 400);
    if (!['node', 'cluster', 'question', 'commit'].includes(type)) {
      throw new LabError('bad_request', `unknown favorite type: ${type}`, 400);
    }
    if (type === 'node' && store.getNode(project.id, id) === undefined) {
      throw new LabError('node_not_found', `node not found: ${id}`, 404);
    }
    const record = await permitted(() => store.addFavorite(project.id, { type, id, note: input.note, by: input.by }));
    return publicView({ favorite: record });
  }


  async function removeFavorite(projectId, input = {}) {
    const project = requireProject(projectId);
    const type = firstString(input.type) || 'node';
    const id = firstString(input.id);
    if (id === '') throw new LabError('bad_request', 'favorite id is required', 400);
    const result = await permitted(() => store.removeFavorite(project.id, type, id));
    return publicView(result);
  }


  function searchProject(projectId, input = {}) {
    const project = requireProject(projectId);
    const query = typeof input.q === 'string' ? input.q.trim() : '';
    const limit = Number.isFinite(Number(input.limit)) ? Math.min(100, Math.max(1, Math.trunc(Number(input.limit)))) : 20;
    if (query === '') return publicView({ projectId: project.id, query: '', total: 0, results: [] });
    const needle = query.toLowerCase();
    const snippet = (text, at) => {
      const from = Math.max(0, at - 32);
      const to = Math.min(text.length, at + needle.length + 48);
      return (from > 0 ? '…' : '') + text.slice(from, to).replace(/\s+/g, ' ') + (to < text.length ? '…' : '');
    };
    const results = [];
    for (const node of store.listNodes(project.id)) {
      const fields = [
        ['id', 4, String(node.id ?? '')],
        ['title', 4, String(node.title ?? '')],
        ['commit', 3, String(node.git?.headCommit ?? '')],
        ['criteria', 2, String(node.successCriteria ?? '')],
        ['prompt', 2, String(node.prompt ?? '')],
        ['report', 1, String(node.reportText ?? '') || JSON.stringify(node.report ?? '')],
      ];
      for (const [field, score, text] of fields) {
        const at = text.toLowerCase().indexOf(needle);
        if (at < 0) continue;
        results.push({
          kind: 'node',
          id: String(node.id ?? ''),
          title: String(node.title ?? ''),
          status: node.status ?? null,
          field,
          score,
          snippet: snippet(text, at),
        });
        break;
      }
    }
    results.sort((left, right) => (right.score - left.score) || String(left.id).localeCompare(String(right.id)));
    return publicView({ projectId: project.id, query, total: results.length, results: results.slice(0, limit) });
  }


  function sliceList(projectId) {
    const project = requireProject(projectId);
    return publicView({ projectId: project.id, slices: store.listSlices(project.id) });
  }


  async function sliceCreate(projectId, input = {}) {
    const project = requireProject(projectId);
    const name = firstString(input.name).trim();
    if (name === '') throw new LabError('bad_request', 'slice name is required', 400);
    const query = input.query !== null && typeof input.query === 'object' ? input.query : {};
    const slice = {
      id: 'sl-' + randomUUID().slice(0, 8),
      projectId: project.id,
      name,
      query,
      presentation: ['canvas', 'list', 'board', 'table'].includes(input.presentation) ? input.presentation : 'canvas',
      pins: input.pins !== null && typeof input.pins === 'object' ? input.pins : {},
      createdBy: input.by ?? null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      __created: true,
    };
    await permitted(() => store.saveSlice(project.id, slice));
    return publicView(slice);
  }


  async function sliceUpdate(projectId, sliceId, input = {}) {
    const project = requireProject(projectId);
    const current = store.getSlice(project.id, sliceId);
    if (current === undefined) throw new LabError('slice_not_found', `slice not found: ${sliceId}`, 404);
    const next = {
      ...current,
      name: firstString(input.name).trim() || current.name,
      query: input.query !== null && typeof input.query === 'object' ? input.query : current.query,
      pins: input.pins !== null && typeof input.pins === 'object' ? input.pins : current.pins,
      updatedAt: Date.now(),
    };
    delete next.__created;
    await permitted(() => store.saveSlice(project.id, next));
    return publicView(next);
  }


  async function sliceDelete(projectId, sliceId) {
    const project = requireProject(projectId);
    if (store.getSlice(project.id, sliceId) === undefined) {
      throw new LabError('slice_not_found', `slice not found: ${sliceId}`, 404);
    }
    return publicView(await permitted(() => store.deleteSlice(project.id, sliceId)));
  }


  function queryNodes(projectId, input = {}) {
    const project = requireProject(projectId);
    const status = firstString(input.status).trim();
    const kind = firstString(input.kind).trim();
    const text = firstString(input.text).trim().toLowerCase();
    const tag = firstString(input.tag).trim();
    const eq = tag.indexOf('=');
    const tagKey = tag === '' ? '' : (eq >= 0 ? tag.slice(0, eq).trim() : tag);
    const tagValue = eq >= 0 ? tag.slice(eq + 1).trim() : null;
    const attributes = new Map();
    for (const attribute of store.listAttributes(project.id)) {
      if (attribute.subjectType !== 'node') continue;
      const list = attributes.get(attribute.subjectId) ?? [];
      list.push(attribute);
      attributes.set(attribute.subjectId, list);
    }
    const ids = [];
    for (const node of store.listNodes(project.id)) {
      if (status !== '' && status !== 'any' && firstString(node.status) !== status) continue;
      if (kind !== '' && firstString(node.kind) !== kind) continue;
      if (text !== '') {
        const haystack = [node.id, node.title, node.prompt, node.successCriteria, node.reportText]
          .filter((value) => typeof value === 'string')
          .join('\n')
          .toLowerCase();
        if (!haystack.includes(text)) continue;
      }
      if (tagKey !== '') {
        const list = attributes.get(String(node.id)) ?? [];
        const hit = list.some((attribute) => attribute.key === tagKey
          && (tagValue === null || tagValue === '' || (Array.isArray(attribute.values) ? attribute.values : []).includes(tagValue)));
        if (!hit) continue;
      }
      ids.push(String(node.id));
    }
    ids.sort();
    return publicView({ projectId: project.id, count: ids.length, ids });
  }


  function questionList(projectId, input = {}) {
    const project = requireProject(projectId);
    const status = firstString(input.status);
    const kind = firstString(input.kind);
    let rows = store.listQuestions(project.id, status === '' ? {} : { status });
    if (kind !== '') rows = rows.filter((row) => (row.kind ?? 'question') === kind);
    return publicView({ projectId: project.id, questions: rows });
  }


  function questionGet(projectId, questionId) {
    const project = requireProject(projectId);
    const question = store.getQuestion(project.id, questionId);
    if (question === undefined) throw new LabError('question_not_found', `question not found: ${questionId}`, 404);
    return publicView(question);
  }


  async function questionAsk(projectId, input = {}) {
    const project = requireProject(projectId);
    const text = firstString(input.text).trim();
    if (text === '') throw new LabError('bad_request', 'question text is required', 400);
    const kind = ['question', 'idea', 'directive'].includes(input.kind) ? input.kind : 'question';
    if (kind !== 'question' && input.anchorsRequired === true) {
      throw new LabError('bad_request', 'only questions can require anchors', 400);
    }
    const nodeIds = asStringArray(input.nodeIds ?? input.anchors);
    for (const nodeId of nodeIds) {
      if (store.getNode(project.id, nodeId) === undefined) {
        throw new LabError('node_not_found', `node not found: ${nodeId}`, 404);
      }
    }
    const refs = asStringArray(input.refs);
    for (const ref of refs) {
      if (store.getQuestion(project.id, ref) === undefined) {
        throw new LabError('question_not_found', `referenced question not found: ${ref}`, 404);
      }
    }
    // A question may be anchored to whole clusters, not only nodes.
    const clusterIds = asStringArray(input.clusterIds ?? (input.anchors !== null && typeof input.anchors === 'object' ? input.anchors.clusters : undefined));
    for (const clusterId of clusterIds) {
      if (store.getCollection(project.id, clusterId) === undefined) {
        throw new LabError('collection_not_found', `anchored cluster not found: ${clusterId}`, 404);
      }
    }
    const promptOverride = typeof input.promptOverride === 'string' && input.promptOverride.trim() !== ''
      ? input.promptOverride.slice(0, 200_000) : null;
    const priorityValue = Number.isFinite(Number(input.priority)) ? Math.trunc(Number(input.priority)) : 0;
    const question = {
      id: 'q-' + randomUUID().slice(0, 8),
      projectId: project.id,
      kind,
      text,
      anchors: { nodes: nodeIds, refs, clusters: clusterIds },
      ...(promptOverride === null ? {} : { promptOverride }),
      priority: priorityValue,
      status: 'open',
      baseline: { revision: project.revision ?? 0, at: Date.now() },
      messages: [{ role: 'human', text, at: Date.now(), by: input.by ?? null }],
      agentId: 'qagent-' + randomUUID().slice(0, 8),
      askedBy: input.by ?? null,
      at: Date.now(),
      __created: true,
    };
    await permitted(() => store.saveQuestion(project.id, question));
    void answerInBackground(project.id, question.id);
    return publicView(question);
  }


  async function questionPreview(projectId, input = {}) {
    const project = requireProject(projectId);
    const text = firstString(input.text).trim();
    const questionId = firstString(input.questionId);
    const existing = questionId === '' ? undefined : store.getQuestion(project.id, questionId);
    const base = existing ?? {
      id: 'preview',
      projectId: project.id,
      anchors: {
        nodes: asStringArray(input.nodeIds ?? input.anchors),
        refs: asStringArray(input.refs),
        clusters: asStringArray(input.clusterIds),
      },
      messages: [],
    };
    // The session keeps the history; this turn only carries ids plus the operator
    // text, and the model explores the DAG through the lab_explore tool.
    const prompt = buildQuestionTurnPrompt(project.id, base, text);
    return publicView({ prompt, system: QUESTION_SYSTEM_PROMPT, questionId: questionId === '' ? null : questionId });
  }


  async function questionAttach(projectId, parentId, input = {}) {
    const project = requireProject(projectId);
    const parent = store.getQuestion(project.id, parentId);
    if (parent === undefined) throw new LabError('question_not_found', `question not found: ${parentId}`, 404);
    const childIds = asStringArray(input.childIds ?? input.children);
    const updated = [];
    const rows = new Map(store.listQuestions(project.id).map((row) => [String(row.id), row]));
    for (const childId of childIds) {
      if (childId === parentId) continue;
      const child = rows.get(childId);
      if (child === undefined) throw new LabError('question_not_found', `question not found: ${childId}`, 404);
      // If the parent already references this child (directly or transitively), adding
      // the parent to the child would close a cycle.
      const seen = new Set();
      let cursor = parent;
      let cycle = false;
      while (cursor !== undefined && !cycle) {
        const refs = Array.isArray(cursor.anchors?.refs) ? cursor.anchors.refs : [];
        if (refs.map(String).includes(childId)) { cycle = true; break; }
        const nextRef = refs[0];
        cursor = nextRef === undefined ? undefined : rows.get(String(nextRef));
        if (cursor !== undefined && seen.has(String(cursor.id))) break;
        if (cursor !== undefined) seen.add(String(cursor.id));
      }
      if (cycle) throw new LabError('bad_request', `attaching ${childId} under ${parentId} would create a cycle`, 400);
      const refs = Array.isArray(child.anchors?.refs) ? child.anchors.refs.map(String) : [];
      if (refs.includes(parentId)) { updated.push(child); continue; }
      const next = {
        ...child,
        anchors: { ...(child.anchors ?? {}), refs: [...refs, parentId] },
        updatedAt: Date.now(),
      };
      delete next.__created;
      await permitted(() => store.saveQuestion(project.id, next));
      updated.push(next);
    }
    return publicView({ parentId, children: updated });
  }


  async function questionAnswer(projectId, questionId, input = {}) {
    const project = requireProject(projectId);
    if (store.getQuestion(project.id, questionId) === undefined) {
      throw new LabError('question_not_found', `question not found: ${questionId}`, 404);
    }
    const text = firstString(input.text).trim();
    if (text === '') throw new LabError('bad_request', 'answer text is required', 400);
    const evidence = Array.isArray(input.evidence) ? input.evidence : [];
    const current = store.getQuestion(project.id, questionId);
    const answered = await permitted(() => store.answerQuestion(project.id, questionId, { text, evidence, by: input.by ?? null }));
    const messages = [...(Array.isArray(current?.messages) ? current.messages : []), { role: 'agent', text, at: Date.now(), by: input.by ?? null, evidence }];
    const next = { ...answered, messages };
    await permitted(() => store.saveQuestion(project.id, next));
    return publicView(next);
  }


  async function questionMessage(projectId, questionId, input = {}) {
    const project = requireProject(projectId);
    const current = store.getQuestion(project.id, questionId);
    if (current === undefined) throw new LabError('question_not_found', `question not found: ${questionId}`, 404);
    const text = firstString(input.text).trim();
    if (text === '') throw new LabError('bad_request', 'message text is required', 400);
    const messages = [...(Array.isArray(current.messages) ? current.messages : []), { role: 'human', text, at: Date.now(), by: input.by ?? null }];
    const override = typeof input.promptOverride === 'string' && input.promptOverride.trim() !== ''
      ? input.promptOverride.slice(0, 200_000) : null;
    const next = { ...current, messages, status: 'open', updatedAt: Date.now(), ...(override === null ? {} : { promptOverride: override }) };
    delete next.__created;
    await permitted(() => store.saveQuestion(project.id, next));
    void answerInBackground(project.id, questionId);
    return publicView(next);
  }


  async function questionResolve(projectId, questionId, input = {}) {
    const project = requireProject(projectId);
    const current = store.getQuestion(project.id, questionId);
    if (current === undefined) throw new LabError('question_not_found', `question not found: ${questionId}`, 404);
    const next = { ...current, status: 'resolved', resolvedBy: input.by ?? null, resolvedAt: Date.now() };
    delete next.__created;
    await permitted(() => store.saveQuestion(project.id, next));
    return publicView(next);
  }


  async function questionAnswerNow(projectId, questionId) {
    const project = requireProject(projectId);
    const question = store.getQuestion(project.id, questionId);
    if (question === undefined) throw new LabError('question_not_found', `question not found: ${questionId}`, 404);
    if (orchestrator === null || typeof orchestrator.answerQuestionNow !== 'function') {
      throw new LabError('unavailable', 'answer runtime is unavailable', 503);
    }
    const answered = await orchestrator.answerQuestionNow(project.id, questionId);
    return publicView(answered ?? store.getQuestion(project.id, questionId));
  }


  function formalList(projectId, input = {}) {
    const project = requireProject(projectId);
    const filter = {};
    if (typeof input.nodeId === 'string' && input.nodeId !== '') filter.nodeId = input.nodeId;
    if (typeof input.status === 'string' && input.status !== '') filter.status = input.status;
    return publicView({ projectId: project.id, targets: store.listFormal(project.id, filter).map(formalSummary) });
  }


  async function formalGet(projectId, targetId) {
    const project = requireProject(projectId);
    await ensureLegacyCheckpointsMigrated();
    let target = formalTargetOf(project.id, targetId);
    // A Host restart can strand a pending AI turn. Do not let it lock the target.
    if (target.pending && Date.now() - (Number(target.pending.at) || 0) > 30 * 60_000) {
      target = { ...target, pending: null, error: 'AI run was interrupted (host restarted)', updatedAt: Date.now() };
      void permitted(() => store.saveFormal(project.id, target));
    }
    return publicView(await hydrateTargetLinks(target));
  }


  async function formalFiles(projectId, nodeId) {
    const project = requireProject(projectId);
    const node = requireNode(project.id, nodeId);
    const root = formalWorktreeOf(node);
    if (root === null) return publicView({ available: false, files: [], commit: node.git?.headCommit ?? null, reason: 'node has no worktree' });
    try {
      const info = await stat(root);
      if (!info.isDirectory()) return publicView({ available: false, files: [], commit: node.git?.headCommit ?? null, reason: 'worktree is missing' });
    } catch {
      return publicView({ available: false, files: [], commit: node.git?.headCommit ?? null, reason: 'worktree is missing' });
    }
    const files = [];
    const walk = async (dir, prefix, depth) => {
      if (files.length >= 200 || depth > 4) return;
      let entries;
      try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (files.length >= 200) return;
        if (entry.name.startsWith('.') && entry.name !== '.gitignore') continue;
        if (FORMAL_SKIP_DIRS.has(entry.name)) continue;
        const absolute = path.join(dir, entry.name);
        const relative = prefix === '' ? entry.name : prefix + '/' + entry.name;
        if (entry.isDirectory()) { await walk(absolute, relative, depth + 1); continue; }
        if (!entry.isFile()) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (!FORMAL_SOURCE_EXT.has(ext)) continue;
        let size = 0;
        try { size = (await stat(absolute)).size; } catch { size = 0; }
        files.push({ path: relative, size, ext });
      }
    };
    await walk(root, '', 0);
    return publicView({ available: true, files, commit: node.git?.headCommit ?? null, worktreePath: root });
  }


  async function formalCreate(projectId, input = {}) {
    const project = requireProject(projectId);
    const node = requireNode(project.id, input.nodeId);
    const now = Date.now();
    const id = `ft-${randomUUID().replace(/-/g, '').slice(0, 8)}`;
    const sourcePath = firstString(input.sourcePath).trim();
    let sourceText = typeof input.sourceText === 'string' ? input.sourceText : '';
    if (sourceText === '' && sourcePath !== '') sourceText = await readFormalFile(node, sourcePath, 400_000);
    const disasmPath = firstString(input.disasmPath).trim();
    let disasmText = typeof input.disasmText === 'string' ? input.disasmText : '';
    if (disasmText === '' && disasmPath !== '') disasmText = await readFormalFile(node, disasmPath, 600_000);
    const title = firstString(input.title).trim() || firstString(node.title).trim() || `Formal review ${node.id}`;
    const requirement = firstString(input.requirement).slice(0, 8000);
    const target = {
      id,
      projectId: project.id,
      nodeId: String(node.id),
      nodeTitle: firstString(node.title),
      commit: firstString(node.git?.headCommit),
      title: title.slice(0, 300),
      requirement,
      status: 'draft',
      revision: 1,
      source: { path: sourcePath, text: sourceText, origin: sourcePath !== '' ? 'worktree' : (sourceText !== '' ? 'paste' : 'none'), at: now },
      disasm: { path: disasmPath, text: disasmText, origin: disasmPath !== '' ? 'worktree' : (disasmText !== '' ? 'paste' : 'none'), at: now },
      spec: { text: '', author: null, at: null, revision: 0, rationale: '' },
      model: { text: '', author: null, at: null, revision: 0, rationale: '' },
      checkpoints: [],
      direction: '',
      messages: [],
      miningMessages: [],
      reviews: [],
      pending: null,
      error: null,
      agentSessionId: '',
      createdAt: now,
      updatedAt: now,
      __created: true,
    };
    const saved = await permitted(() => store.saveFormal(project.id, target));
    return publicView({ target: saved });
  }


  async function formalUpdate(projectId, targetId, input = {}) {
    const project = requireProject(projectId);
    const current = formalTargetOf(project.id, targetId);
    if (current.pending) throw new LabError('formal_busy', 'AI is currently working on this target', 409);
    const now = Date.now();
    const next = { ...current };
    let draftsChanged = false;
    let sourceChanged = false;
    if (typeof input.title === 'string' && input.title.trim() !== '') next.title = input.title.trim().slice(0, 300);
    if (typeof input.requirement === 'string') next.requirement = input.requirement.slice(0, 8000);
    if (typeof input.sourceText === 'string' && input.sourceText !== String(current.source?.text ?? '')) {
      next.source = { ...(current.source ?? {}), text: input.sourceText.slice(0, 600_000), origin: 'edited', at: now };
      sourceChanged = true;
    }
    if (typeof input.disasmText === 'string' && input.disasmText !== String(current.disasm?.text ?? '')) {
      next.disasm = { ...(current.disasm ?? {}), text: input.disasmText.slice(0, 800_000), origin: 'edited', at: now };
    }
    if (typeof input.specText === 'string' && input.specText !== String(current.spec?.text ?? '')) {
      next.spec = { ...(current.spec ?? {}), text: input.specText.slice(0, 300_000), author: 'human', at: now, revision: (Number(current.spec?.revision) || 0) + 1 };
      draftsChanged = true;
    }
    if (typeof input.modelText === 'string' && input.modelText !== String(current.model?.text ?? '')) {
      next.model = { ...(current.model ?? {}), text: input.modelText.slice(0, 300_000), author: 'human', at: now, revision: (Number(current.model?.revision) || 0) + 1 };
      draftsChanged = true;
    }
    if (draftsChanged || sourceChanged) next.revision = (Number(current.revision) || 0) + 1;
    if (draftsChanged) {
      next.status = 'reviewing';
      // A previous approval applied to an older draft and must not silently carry over.
      if (Array.isArray(next.reviews) && next.reviews.length > 0) {
        const last = next.reviews[next.reviews.length - 1];
        if (last && last.decision === 'approved' && last.revision !== next.revision) next.reviewStale = true;
      }
    }
    next.updatedAt = now;
    delete next.__created;
    const saved = await permitted(() => store.saveFormal(project.id, next));
    return publicView({ target: saved });
  }


  async function formalReview(projectId, targetId, input = {}) {
    const project = requireProject(projectId);
    const current = formalTargetOf(project.id, targetId);
    if (current.pending) throw new LabError('formal_busy', 'AI is currently working on this target', 409);
    const raw = firstString(input.decision);
    const decision = raw === 'approve' ? 'approved' : raw === 'requestChanges' ? 'changes' : raw === 'reject' ? 'rejected' : raw;
    if (!['approved', 'changes', 'rejected'].includes(decision)) {
      throw new LabError('bad_request', 'decision must be approved, changes or rejected', 400);
    }
    const note = firstString(input.note).slice(0, 8000);
    if (decision === 'approved') {
      if (String(current.spec?.text ?? '').trim() === '' || String(current.model?.text ?? '').trim() === '') {
        throw new LabError('formal_incomplete', 'spec and model drafts are required before approval', 422);
      }
    }
    const now = Date.now();
    const review = {
      decision,
      note,
      at: now,
      by: 'operator',
      revision: current.revision ?? 0,
      specRevision: current.spec?.revision ?? 0,
      modelRevision: current.model?.revision ?? 0,
    };
    const next = {
      ...current,
      status: decision === 'approved' ? 'approved' : (decision === 'changes' ? 'changes' : 'rejected'),
      reviews: [...(Array.isArray(current.reviews) ? current.reviews : []), review].slice(-100),
      error: null,
      reviewStale: false,
      updatedAt: now,
    };
    delete next.__created;
    const saved = await permitted(() => store.saveFormal(project.id, next));
    return publicView({ target: saved });
  }


  async function formalDraft(projectId, targetId) {
    const project = requireProject(projectId);
    const target = formalTargetOf(project.id, targetId);
    return formalJob(project, target, 'draft',
      { kind: 'draft', text: '请 AI 起草形式化模型与功能规范', pane: null, selection: null },
      () => orchestrator.formalDraft(project.id, target.id));
  }


  async function formalExplain(projectId, targetId, input = {}) {
    const project = requireProject(projectId);
    const target = formalTargetOf(project.id, targetId);
    const question = firstString(input.question).trim().slice(0, 8000);
    const selection = firstString(input.selection).slice(0, 8000);
    const pane = ['source', 'disasm', 'spec', 'model'].includes(input.pane) ? input.pane : null;
    let mode = ['explain', 'decision', 'ask', 'directions'].includes(input.mode) ? input.mode : 'ask';
    if (mode === 'explain' && selection === '') mode = question === '' ? 'decision' : 'ask';
    if (mode === 'ask' && question === '') throw new LabError('bad_request', 'question text is required', 400);
    const text = question || (mode === 'decision' ? '请生成审阅决策建议' : '请解释选中的内容');
    return formalJob(project, target, 'explain',
      { kind: mode, text, pane, selection: selection === '' ? null : selection },
      () => orchestrator.formalExplain(project.id, target.id, { mode, pane, selection, question }));
  }


  async function formalAsk(projectId, targetId, text) {
    return formalExplain(projectId, targetId, { mode: 'ask', question: text });
  }


  function formalPatterns(projectId, input = {}) {
    const project = requireProject(projectId);
    const query = firstString(input.query).slice(0, 1000);
    const limit = Number.isFinite(Number(input.limit)) ? Number(input.limit) : 20;
    return publicView({ projectId: project.id, query, patterns: searchFormalPatterns(query, limit) });
  }


  async function formalLinkPoint(projectId, targetId, input = {}) {
    const project = requireProject(projectId);
    await ensureLegacyCheckpointsMigrated();
    const current = formalTargetOf(project.id, targetId);
    if (current.pending) throw new LabError('formal_busy', 'AI is currently working on this target', 409);
    const pointId = firstString(input.pointId);
    if (pointId === '') throw new LabError('bad_request', 'pointId is required', 400);
    const point = await verificationLibrary.getPoint(pointId);
    if (point === undefined) throw new LabError('library_point_not_found', `verification point not found: ${pointId}`, 404);
    const checkpoints = Array.isArray(current.checkpoints) ? current.checkpoints : [];
    const index = checkpoints.findIndex((row) => row.pointId === pointId);
    let nextCheckpoints;
    if (index >= 0) {
      if (input.refresh !== true) throw new LabError('duplicate_checkpoint', 'this verification point is already linked to the target', 409);
      const existing = checkpoints[index];
      nextCheckpoints = [
        ...checkpoints.slice(0, index),
        linkFromLibraryPoint(point, { id: existing.id, status: existing.status ?? 'proposed', by: existing.by ?? 'human', note: existing.note ?? '' }),
        ...checkpoints.slice(index + 1),
      ];
    } else {
      nextCheckpoints = [...checkpoints, linkFromLibraryPoint(point, { by: 'human' })].slice(-100);
    }
    const next = { ...current, checkpoints: nextCheckpoints, updatedAt: Date.now() };
    delete next.__created;
    const saved = await permitted(() => store.saveFormal(project.id, next));
    return publicView({ target: await hydrateTargetLinks(saved) });
  }


  async function formalCheckpointReview(projectId, targetId, input = {}) {
    const project = requireProject(projectId);
    await ensureLegacyCheckpointsMigrated();
    const current = formalTargetOf(project.id, targetId);
    if (current.pending) throw new LabError('formal_busy', 'AI is currently working on this target', 409);
    const raw = firstString(input.status);
    const status = raw === 'accept' ? 'accepted' : (raw === 'dismiss' ? 'dismissed' : raw);
    if (!['proposed', 'accepted', 'dismissed'].includes(status)) {
      throw new LabError('bad_request', 'checkpoint status must be proposed, accepted or dismissed', 400);
    }
    const checkpointId = firstString(input.checkpointId);
    const checkpoints = Array.isArray(current.checkpoints) ? current.checkpoints : [];
    const index = checkpoints.findIndex((row) => String(row.id) === checkpointId);
    if (index < 0) throw new LabError('checkpoint_not_found', `checkpoint not found: ${checkpointId}`, 404);
    const note = firstString(input.note).slice(0, 4000);
    const updated = {
      ...checkpoints[index],
      status,
      note,
      reviewedAt: Date.now(),
      reviewedBy: 'operator',
    };
    const nextCheckpoints = [...checkpoints.slice(0, index), updated, ...checkpoints.slice(index + 1)];
    const next = { ...current, checkpoints: nextCheckpoints, updatedAt: Date.now() };
    delete next.__created;
    const saved = await permitted(() => store.saveFormal(project.id, next));
    return publicView({ target: await hydrateTargetLinks(saved) });
  }


  async function libraryListPoints(projectId, input = {}) {
    requireProject(projectId);
    await ensureLegacyCheckpointsMigrated();
    const query = firstString(input.query).slice(0, 1000);
    const status = ['draft', 'published', 'deprecated'].includes(input.status) ? input.status : '';
    const kind = ['risk', 'property', 'assumption', 'coverage', 'fidelity'].includes(input.kind) ? input.kind : '';
    const limit = Number.isFinite(Number(input.limit)) ? Number(input.limit) : 50;
    const points = await verificationLibrary.searchPoints(query, { limit, status, kind });
    const usage = await collectLibraryUsage();
    return publicView({
      points: points.map((point) => ({
        ...point,
        usage: usage.get(point.id) ?? [],
        usageCount: (usage.get(point.id) ?? []).length,
      })),
    });
  }


  async function libraryGetPoint(projectId, pointId) {
    requireProject(projectId);
    const point = await verificationLibrary.getPoint(firstString(pointId));
    if (point === undefined) throw new LabError('library_point_not_found', `verification point not found: ${pointId}`, 404);
    return publicView(point);
  }


  async function libraryReviewPoint(projectId, pointId, input = {}) {
    requireProject(projectId);
    const decision = firstString(input.decision);
    if (!['draft', 'published', 'deprecated'].includes(decision)) {
      throw new LabError('bad_request', 'decision must be draft, published or deprecated', 400);
    }
    const point = await verificationLibrary.reviewPoint(firstString(pointId), decision, { by: 'operator', note: firstString(input.note).slice(0, 2000) });
    return publicView({ point });
  }


  async function libraryChatGet(projectId) {
    const project = requireProject(projectId);
    let chat = await verificationLibrary.getChat(project.id);
    if (chat.pending && Date.now() - (Number(chat.pending.at) || 0) > 30 * 60_000) {
      chat = { ...chat, pending: null, error: 'AI run was interrupted (host restarted)' };
      await verificationLibrary.saveChat(project.id, chat);
    }
    return publicView({ chat });
  }


  async function libraryChatSend(projectId, input = {}) {
    const project = requireProject(projectId);
    await ensureLegacyCheckpointsMigrated();
    const text = firstString(input.text).trim().slice(0, 16000);
    if (text === '') throw new LabError('bad_request', 'message text is required', 400);
    const chat = await verificationLibrary.getChat(project.id);
    const sourceSupplied = Object.prototype.hasOwnProperty.call(input, 'sourceTargetId');
    const requestedSource = firstString(input.sourceTargetId);
    const sourceTargetId = sourceSupplied ? requestedSource : (chat.sourceTargetId ?? '');
    if (sourceTargetId !== '') {
      const source = store.getFormal(project.id, sourceTargetId);
      if (source === undefined) throw new LabError('formal_not_found', `source target not found: ${sourceTargetId}`, 404);
    }
    if (chat.pending) throw new LabError('library_chat_busy', 'AI is already working on this library conversation', 409);
    if (orchestrator === null || typeof orchestrator.libraryChat !== 'function') {
      throw new LabError('unavailable', 'library agent runtime is unavailable', 503);
    }
    const now = Date.now();
    const next = {
      ...chat,
      sourceTargetId: sourceTargetId === '' ? null : sourceTargetId,
      messages: [...(Array.isArray(chat.messages) ? chat.messages : []), {
        id: randomMessageId(), role: 'human', kind: 'chat', text, at: now,
        sourceTargetId: sourceTargetId === '' ? null : sourceTargetId,
      }].slice(-120),
      pending: { kind: 'chat', at: now, sourceTargetId: sourceTargetId === '' ? null : sourceTargetId },
      error: null,
    };
    await verificationLibrary.saveChat(project.id, next);
    void Promise.resolve()
      .then(() => orchestrator.libraryChat(project.id, { text, sourceTargetId }))
      .then(async (result) => {
        const current = await verificationLibrary.getChat(project.id);
        const reply = firstString(result?.reply).trim();
        const messages = [...(Array.isArray(current.messages) ? current.messages : [])];
        if (reply !== '') messages.push({ id: randomMessageId(), role: 'agent', kind: 'chat', text: reply.slice(0, 120_000), at: Date.now() });
        await verificationLibrary.saveChat(project.id, { ...current, messages: messages.slice(-120), pending: null, error: null });
      })
      .catch(async (error) => {
        const current = await verificationLibrary.getChat(project.id);
        const message = error instanceof Error ? error.message : String(error);
        const messages = [...(Array.isArray(current.messages) ? current.messages : []), {
          id: randomMessageId(), role: 'agent', kind: 'error', text: `AI 请求失败：${message}`.slice(0, 4000), at: Date.now(),
        }];
        await verificationLibrary.saveChat(project.id, { ...current, messages: messages.slice(-120), pending: null, error: message.slice(0, 2000) });
        try { ctx?.logger?.warn?.(`library chat failed: ${message}`); } catch { /* ignore */ }
      });
    return publicView({ chat: next });
  }


  function namespaceList(projectId) {
    const project = requireProject(projectId);
    const rows = ensureNamespaces(project.id);
    // Builtins are declared in code; persist them lazily so registry edits are visible.
    for (const row of rows) {
      if (store.getNamespace(project.id, row.prefix) === undefined) void permitted(() => store.saveNamespace(project.id, row));
    }
    return publicView({ projectId: project.id, namespaces: rows });
  }


  async function namespaceRegister(projectId, input = {}) {
    const project = requireProject(projectId);
    const prefix = firstString(input.prefix).replace(/:$/, '');
    if (!/^[a-z][a-z0-9_-]*$/.test(prefix)) throw new LabError('bad_request', 'prefix must match [a-z][a-z0-9_-]*', 400);
    if (prefix === 'sys') throw new LabError('bad_request', 'sys is reserved', 400);
    const record = {
      projectId: project.id,
      prefix,
      cardinality: input.cardinality === 'single' ? 'single' : 'multi',
      type: ['number', 'ref', 'text', 'any'].includes(input.type) ? input.type : 'any',
      visibility: input.visibility === 'hidden' ? 'hidden' : 'visible',
      mode: ['observe', 'warn', 'reject'].includes(input.mode) ? input.mode : 'warn',
      writableBy: Array.isArray(input.writableBy) ? input.writableBy.map((entry) => firstString(entry)).filter(Boolean) : ['human', 'agent'],
      createdAt: Date.now(),
      builtin: false,
    };
    return publicView(await permitted(() => store.saveNamespace(project.id, record)));
  }


  function attributesOf(projectId, subjectType, subjectId) {
    const project = requireProject(projectId);
    return publicView({
      projectId: project.id,
      subjectType,
      subjectId,
      attributes: store.listAttributes(project.id, subjectType, subjectId),
    });
  }


  async function attributeSet(projectId, input = {}) {
    const project = requireProject(projectId);
    const subjectType = firstString(input.subjectType) || 'node';
    const subjectId = firstString(input.subjectId);
    const key = firstString(input.key);
    if (subjectId === '' || key === '') throw new LabError('bad_request', 'subjectId and key are required', 400);
    const match = /^([a-z][a-z0-9_-]*):(.+)$/.exec(key);
    if (match === null) throw new LabError('bad_request', 'key must look like prefix:name', 400);
    const prefix = match[1];
    const namespaces = ensureNamespaces(project.id);
    const namespace = namespaces.find((entry) => entry.prefix === prefix) ?? store.getNamespace(project.id, prefix);
    if (namespace === undefined) {
      // An unregistered prefix must be registered first (that is the only hard rule
      // that keeps the vocabulary from exploding). A project may relax it explicitly.
      const policy = firstString(asObject(asObject(project.config).attributes).unknownPrefixMode) || 'reject';
      if (policy !== 'observe' && policy !== 'warn') {
        throw new LabError('bad_request', `unknown attribute prefix: ${prefix} (register it first)`, 400);
      }
    } else if (namespace.mode === 'reject' && namespace.projection === true) {
      throw new LabError('bad_request', `${prefix} is a read-only projection`, 400);
    }
    if (namespace !== undefined && namespace.cardinality === 'single' && Array.isArray(input.values) && input.values.length > 1) {
      throw new LabError('bad_request', `${prefix} is single-valued`, 400);
    }
    if (subjectType === 'node' && store.getNode(project.id, subjectId) === undefined) {
      throw new LabError('node_not_found', `node not found: ${subjectId}`, 404);
    }
    const record = await permitted(() => store.setAttribute(project.id, {
      subjectType,
      subjectId,
      key,
      values: input.values,
      value: input.value,
      append: input.append === true || (namespace !== undefined && namespace.cardinality === 'multi'),
      by: input.by ?? null,
    }));
    return publicView(record);
  }


  async function attributeRemove(projectId, input = {}) {
    const project = requireProject(projectId);
    const subjectType = firstString(input.subjectType) || 'node';
    const subjectId = firstString(input.subjectId);
    const key = firstString(input.key);
    if (subjectId === '' || key === '') throw new LabError('bad_request', 'subjectId and key are required', 400);
    return publicView(await permitted(() => store.removeAttribute(project.id, subjectType, subjectId, key, input.value)));
  }


  function listCollections(projectId) {
    const project = requireProject(projectId);
    const view = collectionView(project);
    return publicView({ projectId: project.id, collections: store.listCollections(project.id).map(view) });
  }


  function getCollection(projectId, collectionId) {
    const project = requireProject(projectId);
    const collection = store.getCollection(project.id, collectionId);
    if (collection === undefined) throw new LabError('collection_not_found', `collection not found: ${collectionId}`, 404);
    return publicView(collectionView(project)(collection));
  }


  async function createCollection(projectId, input = {}) {
    const project = requireProject(projectId);
    const name = firstString(input.name);
    if (name === '') throw new LabError('bad_request', 'collection name is required', 400);
    const kind = input.kind === 'dynamic' ? 'dynamic' : 'static';
    const collection = {
      id: 'col-' + randomUUID().slice(0, 8),
      projectId: project.id,
      name,
      kind,
      query: kind === 'dynamic' && input.query !== null && typeof input.query === 'object' ? input.query : null,
      createdBy: input.by ?? null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      __created: true,
    };
    await permitted(() => store.saveCollection(project.id, collection));
    const nodeIds = asStringArray(input.nodeIds ?? input.memberIds ?? input.nodes);
    for (const nodeId of nodeIds) {
      if (store.getNode(project.id, nodeId) === undefined) continue;
      await permitted(() => store.addCollectionMember(project.id, collection.id, 'node', nodeId, input.by ?? null));
    }
    const childIds = asStringArray(input.collectionIds ?? input.collections);
    for (const childId of childIds) {
      if (store.getCollection(project.id, childId) === undefined) continue;
      await permitted(() => store.addCollectionMember(project.id, collection.id, 'collection', childId, input.by ?? null));
    }
    return publicView(collectionView(project)(store.getCollection(project.id, collection.id)));
  }


  async function renameCollection(projectId, collectionId, input = {}) {
    const project = requireProject(projectId);
    const current = store.getCollection(project.id, collectionId);
    if (current === undefined) throw new LabError('collection_not_found', `collection not found: ${collectionId}`, 404);
    const name = firstString(input.name);
    if (name === '') throw new LabError('bad_request', 'collection name is required', 400);
    const next = { ...current, name, updatedAt: Date.now() };
    delete next.__created;
    await permitted(() => store.saveCollection(project.id, next));
    return publicView(collectionView(project)(next));
  }


  async function addCollectionMembers(projectId, collectionId, input = {}) {
    const project = requireProject(projectId);
    if (store.getCollection(project.id, collectionId) === undefined) {
      throw new LabError('collection_not_found', `collection not found: ${collectionId}`, 404);
    }
    const entries = [];
    for (const nodeId of asStringArray(input.nodeIds ?? input.nodes)) entries.push(['node', nodeId]);
    for (const childId of asStringArray(input.collectionIds ?? input.collections)) entries.push(['collection', childId]);
    for (const [type, id] of entries) {
      if (type === 'node' && store.getNode(project.id, id) === undefined) continue;
      try {
        await permitted(() => store.addCollectionMember(project.id, collectionId, type, id, input.by ?? null));
      } catch (error) {
        // Cycle or missing child: surface it instead of silently dropping the member.
        throw new LabError('bad_request', error?.message ?? 'cannot add member', 400);
      }
    }
    return publicView(collectionView(project)(store.getCollection(project.id, collectionId)));
  }


  async function removeCollectionMembers(projectId, collectionId, input = {}) {
    const project = requireProject(projectId);
    if (store.getCollection(project.id, collectionId) === undefined) {
      throw new LabError('collection_not_found', `collection not found: ${collectionId}`, 404);
    }
    for (const nodeId of asStringArray(input.nodeIds ?? input.nodes)) {
      await permitted(() => store.removeCollectionMember(project.id, collectionId, 'node', nodeId));
    }
    for (const childId of asStringArray(input.collectionIds ?? input.collections)) {
      await permitted(() => store.removeCollectionMember(project.id, collectionId, 'collection', childId));
    }
    return publicView(collectionView(project)(store.getCollection(project.id, collectionId)));
  }


  async function deleteCollection(projectId, collectionId) {
    const project = requireProject(projectId);
    if (store.getCollection(project.id, collectionId) === undefined) {
      throw new LabError('collection_not_found', `collection not found: ${collectionId}`, 404);
    }
    return publicView(await permitted(() => store.deleteCollection(project.id, collectionId)));
  }




  async function ensureLegacyCheckpointsMigrated() {
    if (legacyCheckpointMigration !== null) return legacyCheckpointMigration;
    legacyCheckpointMigration = (async () => {
      let projects = [];
      try { projects = store.listProjects() ?? []; } catch { projects = []; }
      for (const project of projects) {
        let targets = [];
        try { targets = store.listFormal(project.id) ?? []; } catch { targets = []; }
        for (const target of targets) {
          const checkpoints = Array.isArray(target.checkpoints) ? target.checkpoints : [];
          if (!checkpoints.some((row) => !row.pointId)) continue;
          const next = [];
          let changed = false;
          for (const checkpoint of checkpoints) {
            if (checkpoint.pointId) { next.push(checkpoint); continue; }
            const title = firstString(checkpoint.title).trim() || 'legacy checkpoint';
            let point = await verificationLibrary.findPointByTitle(title);
            if (point === undefined) {
              const source = {
                projectId: project.id, targetId: target.id, nodeId: target.nodeId ?? null,
                commit: target.commit ?? null, path: target.source?.path ?? null,
                at: Number.isFinite(Number(checkpoint.at)) ? Number(checkpoint.at) : Date.now(),
              };
              try {
                point = await verificationLibrary.createPoint({
                  title, category: checkpoint.category, kind: checkpoint.kind,
                  description: checkpoint.description, evidence: checkpoint.evidence,
                  obligation: checkpoint.suggestedObligation ?? checkpoint.obligation,
                  severity: checkpoint.severity, confidence: checkpoint.confidence,
                  patternId: checkpoint.patternId, patternTitle: checkpoint.patternTitle,
                  references: checkpoint.references,
                }, { by: checkpoint.by === 'human' ? 'human' : 'agent', source });
              } catch (error) {
                if (error?.code === 'point_duplicate' && typeof error.pointId === 'string') {
                  point = await verificationLibrary.getPoint(error.pointId);
                } else if (error?.code !== 'point_duplicate') {
                  throw error;
                }
              }
            }
            if (point === undefined) { next.push(checkpoint); continue; }
            next.push({
              ...checkpoint,
              id: firstString(checkpoint.id) || `tvl-${randomUUID().replace(/-/g, '').slice(0, 8)}`,
              pointId: point.id,
              pointRevision: point.revision,
              pointStatus: point.status,
              stale: false,
            });
            changed = true;
          }
          if (changed) await permitted(() => store.saveFormal(project.id, { ...target, checkpoints: next, updatedAt: Date.now() }));
        }
      }
    })();
    try { await legacyCheckpointMigration; } catch (error) { legacyCheckpointMigration = null; throw error; }
    return true;
  }


  async function hydrateTargetLinks(target) {
    const checkpoints = Array.isArray(target?.checkpoints) ? target.checkpoints : [];
    if (checkpoints.length === 0) return target;
    const hydrated = [];
    for (const checkpoint of checkpoints) {
      if (!checkpoint.pointId) { hydrated.push(checkpoint); continue; }
      const point = await verificationLibrary.getPoint(checkpoint.pointId);
      if (point === undefined) { hydrated.push({ ...checkpoint, pointMissing: true, stale: true }); continue; }
      hydrated.push({
        ...checkpoint,
        pointStatus: point.status,
        pointRevisionCurrent: point.revision,
        stale: Number(point.revision) !== Number(checkpoint.pointRevision),
        pointMissing: false,
      });
    }
    return { ...target, checkpoints: hydrated };
  }


  function linkFromLibraryPoint(point, options = {}) {
    const now = Date.now();
    return {
      id: options.id ?? `tvl-${randomUUID().replace(/-/g, '').slice(0, 8)}`,
      pointId: point.id,
      pointRevision: point.revision,
      pointStatus: point.status,
      stale: false,
      title: point.title,
      category: point.category,
      kind: point.kind,
      description: point.description,
      evidence: point.evidence,
      suggestedObligation: point.obligation,
      appliesWhen: point.appliesWhen,
      notAppliesWhen: point.notAppliesWhen,
      severity: point.severity,
      confidence: point.confidence,
      patternId: point.patternId ?? null,
      patternTitle: point.patternTitle ?? '',
      references: Array.isArray(point.references) ? point.references : [],
      status: options.status ?? 'proposed',
      by: options.by ?? 'human',
      at: now,
      note: options.note ?? '',
    };
  }


  async function collectLibraryUsage() {
    const usage = new Map();
    let projects = [];
    try { projects = store.listProjects() ?? []; } catch { projects = []; }
    for (const project of projects) {
      let targets = [];
      try { targets = store.listFormal(project.id) ?? []; } catch { targets = []; }
      for (const target of targets) {
        for (const link of Array.isArray(target.checkpoints) ? target.checkpoints : []) {
          if (typeof link.pointId !== 'string' || link.pointId === '') continue;
          const list = usage.get(link.pointId) ?? [];
          list.push({ projectId: project.id, targetId: target.id, targetTitle: target.title ?? target.nodeTitle ?? '', status: link.status ?? 'proposed' });
          usage.set(link.pointId, list);
        }
      }
    }
    return usage;
  }


  function formalWorktreeOf(node) {
    const root = typeof node?.git?.worktreePath === 'string' ? node.git.worktreePath : '';
    return root === '' ? null : path.resolve(root);
  }


  async function readFormalFile(node, relative, maxBytes = 400_000) {
    const root = formalWorktreeOf(node);
    if (root === null) throw new LabError('worktree_missing', 'node has no recorded worktree', 409);
    const clean = String(relative ?? '').replace(/^[/\\]+/, '');
    const absolute = path.resolve(root, clean);
    if (absolute !== root && !absolute.startsWith(root + path.sep)) {
      throw new LabError('bad_request', 'file path escapes the node worktree', 400);
    }
    const info = await stat(absolute);
    if (!info.isFile()) throw new LabError('bad_request', 'not a regular file', 400);
    if (info.size > 4_000_000) throw new LabError('bad_request', 'file is too large to snapshot', 413);
    const text = await readFile(absolute, 'utf8');
    return text.length > maxBytes ? text.slice(0, maxBytes) + `\n…[truncated ${text.length - maxBytes} chars]` : text;
  }


  async function formalJob(project, target, jobKind, humanMessage, run, channel = 'messages') {
    if (target.pending) throw new LabError('formal_busy', 'AI is currently working on this target', 409);
    const method = jobKind === 'draft' ? 'formalDraft' : 'formalExplain';
    if (orchestrator === null || typeof orchestrator[method] !== 'function') {
      throw new LabError('unavailable', 'formal agent runtime is unavailable', 503);
    }
    const now = Date.now();
    const pending = { kind: jobKind, at: now, channel };
    const next = {
      ...target,
      pending,
      [channel]: [...(Array.isArray(target[channel]) ? target[channel] : []), { ...humanMessage, role: 'human', at: now }].slice(-120),
      updatedAt: now,
      error: null,
    };
    delete next.__created;
    await permitted(() => store.saveFormal(project.id, next));
    void Promise.resolve()
      .then(() => run())
      .then(async (result) => {
        const current = store.getFormal(project.id, target.id);
        if (current === undefined) return;
        const reply = firstString(result?.reply).trim() || (jobKind === 'draft' ? 'AI 已提交形式化草稿，请审阅。' : '');
        const messages = [...(Array.isArray(current[channel]) ? current[channel] : [])];
        if (reply !== '') messages.push({ role: 'agent', kind: jobKind, text: reply.slice(0, 120_000), at: Date.now() });
        const done = {
          ...current,
          [channel]: messages.slice(-120),
          pending: null,
          error: null,
          updatedAt: Date.now(),
          status: jobKind === 'chat' ? current.status : (current.status === 'draft' ? 'reviewing' : current.status),
        };
        delete done.__created;
        await permitted(() => store.saveFormal(project.id, done));
      })
      .catch(async (error) => {
        const current = store.getFormal(project.id, target.id);
        if (current === undefined) return;
        const text = error instanceof Error ? error.message : String(error);
        const messages = [...(Array.isArray(current[channel]) ? current[channel] : []), {
          role: 'agent', kind: 'error', text: `AI 请求失败：${text}`.slice(0, 4000), at: Date.now(),
        }];
        const failed = { ...current, [channel]: messages.slice(-120), pending: null, error: text.slice(0, 2000), updatedAt: Date.now() };
        delete failed.__created;
        await permitted(() => store.saveFormal(project.id, failed));
        try { ctx?.logger?.warn?.(`formal AI job failed: ${text}`); } catch { /* ignore */ }
      });
    return publicView({ target: next });
  }


  function randomMessageId() {
    return randomUUID();
  }


  function ensureNamespaces(projectId) {
    const existing = store.listNamespaces(projectId);
    if (existing.length > 0) return existing;
    return BUILTIN_NAMESPACES.map((entry) => ({
      projectId,
      ...entry,
      createdAt: Date.now(),
      builtin: true,
    }));
  }


  function collectionView(project) {
    return (collection) => {
      const members = collection.kind === 'dynamic' ? [] : store.listCollectionMembers(project.id, collection.id);
      return {
        ...collection,
        memberCount: members.length,
        nodeCount: members.filter((member) => member.memberType === 'node').length,
        collectionCount: members.filter((member) => member.memberType === 'collection').length,
        members: members.map((member) => ({ type: member.memberType, id: member.memberId, addedAt: member.addedAt })),
      };
    };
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


  function firstString(value) {
    if (typeof value === 'string') return value;
    if (value === null || value === undefined) return '';
    return String(value);
  }


  function asStringArray(value) {
    if (Array.isArray(value)) return value.map((entry) => firstString(entry)).filter((entry) => entry !== '');
    if (typeof value === 'string') return value.split(',').map((entry) => entry.trim()).filter((entry) => entry !== '');
    return [];
  }


  function permitted(fn) {
    const run = store.withWritePermit;
    return typeof run === 'function' ? run.call(store, fn) : fn();
  }


  function stateNode(node, options = {}) {
    return slimStateNode(node, options);
  }


  function answerInBackground(projectId, questionId) {
    if (orchestrator === null || typeof orchestrator.answerQuestionNow !== 'function') return;
    void Promise.resolve()
      .then(() => orchestrator.answerQuestionNow(projectId, questionId))
      .catch((error) => {
        try { ctx?.logger?.warn?.(`question answer failed: ${error?.message ?? error}`); } catch { /* ignore */ }
      });
  }


  function formalTargetOf(projectId, targetId) {
    const target = store.getFormal(projectId, targetId);
    if (target === undefined) throw new LabError('formal_not_found', `formal target not found: ${targetId}`, 404);
    return target;
  }


  function formalSummary(target) {
    return {
      id: target.id,
      nodeId: target.nodeId,
      nodeTitle: target.nodeTitle ?? '',
      title: target.title ?? '',
      commit: target.commit ?? '',
      status: target.status ?? 'draft',
      pending: target.pending ?? null,
      hasSpec: String(target.spec?.text ?? '').trim() !== '',
      hasModel: String(target.model?.text ?? '').trim() !== '',
      checkpointCount: Array.isArray(target.checkpoints) ? target.checkpoints.length : 0,
      checkpointAccepted: Array.isArray(target.checkpoints) ? target.checkpoints.filter((row) => row.status === 'accepted').length : 0,
      createdAt: target.createdAt ?? null,
      updatedAt: target.updatedAt ?? null,
    };
  }


  return {
    name: 'metainfer-research-lab',
    version,
    domainName: store.domainName,
    health,
    verifyOperatorToken,
    listProjects,
    validateRepo,
    prepareRepo,
    gitStatus,
    installGit,
    createProject,
    deliverToMain,
    testNotification,
    getState,
    getNode,
    listNodesPage,
    submitIntent,
    listIntents,
    listDisputes,
    disputeClasses,
    openDispute,
    resolveDispute,
    reopenDispute,
    sweepDisputes,
    classBudgetReport,
    generateRetrospective,
    listRetrospectives,
    reviewClaimsAction,
    withdrawIntent,
    resolveAppeal,
    resetCurator,
    listExperts,
    recallExpertFor,
    createExpert,
    deleteExpert,
    hireExpert,
    inviteExpert,
    updateExpert,
    rollbackExpert,
    drainExpert,
    fireExpert,
    runGpuJob: (projectId, nodeId, input, exec = null) => gpuJobRunner.runGpuJob(projectId, nodeId, input, exec),
    abortNodeGpuJobs: (projectId, nodeId) => gpuJobRunner.abortNodeJobs(projectId, nodeId),
    abortAllGpuJobs: () => gpuJobRunner.abortAll(),
    gpuJobBusyDevices: () => gpuJobRunner.busyDevices(),
    rotationStatus,
    rotateExpert,
    rotateDueExperts,
    archiveDeferred,
    autoJoinCompleted,
    retentionPlan,
    nominateDuplicates,
    recordCuratorOutcome,
    changesSince,
    getEvents,
    getReplay,
    observerSnapshot,
    waitForEvents,
    escalateStalled,
    observe,
    arbitrate,
    updateProject,
    migrationStatus,
    advanceMigration,
    openResidentSession,
    callResidentTool,
    closeResidentSession,
    updateNode,
    startNode,
    retryNode,
    escalateNode,
    getModels,
    getChat,
    clearProjectChat,
    projectChat,
    createTraceTask,
    getCopilot,
    openCopilot,
    retuneCopilotSessions,
    createPrivateCopilotSession,
    getWatchdog,
    watchdogProjectIdForSession,
    startWatchdog,
    stopWatchdog,
    updateWatchdogModel,
    watchdogWait,
    setWatchdogGuidance,
    startWatchdogSupervisor,
    disposeWatchdogSupervisor,
    startIntake,
    readIntake,
    patchIntake,
    readyIntake,
    messageIntake,
    confirmIntake,
    discardIntake,
    getCluster,
    getClusterConfig,
    updateClusterConfig,
    compilePlacementPolicyForProject,
    deleteProject,
    cancelNode,
    preemptNode,
    appealPreemption,
    messageNode,
    getTranscript,
    getSessionTranscript,
    ensureNodeWorktree,
    getDashboard,
    updateDashboard,
    refreshDashboard,
    chatDashboard,
    updateDashboardLayout,
    tickDashboards,
    startDashboardScheduler,
    recordSessionEventUsage: sessionUsageRecorder.recordSessionEvent,
    resolveWorktreeFile,
    getExecutionEvents,
    walQuery,
    walLatest,
    favoritesOf,
    addFavorite,
    removeFavorite,
    searchProject,
    sliceList,
    sliceCreate,
    sliceUpdate,
    sliceDelete,
    queryNodes,
    questionList,
    questionGet,
    questionAsk,
    questionPreview,
    questionAttach,
    questionAnswer,
    questionMessage,
    questionResolve,
    questionAnswerNow,
    formalList,
    formalGet,
    formalFiles,
    formalCreate,
    formalUpdate,
    formalReview,
    formalDraft,
    formalExplain,
    formalAsk,
    formalPatterns,
    formalLinkPoint,
    formalCheckpointReview,
    libraryListPoints,
    libraryGetPoint,
    libraryReviewPoint,
    libraryChatGet,
    libraryChatSend,
    namespaceList,
    namespaceRegister,
    attributesOf,
    attributeSet,
    attributeRemove,
    listCollections,
    getCollection,
    createCollection,
    renameCollection,
    addCollectionMembers,
    removeCollectionMembers,
    deleteCollection,
    nodeTraceIndex,
    nodeTraceCandidates,
    resolveNodeTrace,
    createSuccessor,
    createMergeNode,
    finishMerge,
    pushProject,
    approveProposal,
    rejectProposal,
    autoStart,
    autoStop,
    autoResume,
    autoStatus,
    listRuns,
    listRunsPage,
    getRun,
    agentTool,
    statusFacts,
    metricsFor,
    dispatchOnce: dispatchOnceAction,
    explainNode,
    traceExplain,
    dagQuery,
    dagGet: dagGetAction,
    ledgerRead,
    ledgerUpdate,
    setNodePriority,
    resolveHighReview,
    sweepHighReviews,
    metricsCollector,
    toActionable,
  };
}
