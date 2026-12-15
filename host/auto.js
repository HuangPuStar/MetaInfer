import { reportFault } from './observability/faults.js';
/**
 * M4 auto mode: periodically drives manual Step cycles while the project is in
 * auto mode, with budgets, idle/error breakers, and a `waiting` state for the
 * human-confirmation mode (waiting proposals never block running nodes).
 */
import { LabError } from './git-engine.js';
import { isDeferredNode, isNonBlockingSuccessor, runnableQueue, runnableSummary } from './kernel/runnable.js';
import { createLowWaterPlanner, planningConfigOf } from './dispatch/low-water.js';
import { isDeviceWait } from './dispatch/host-admission.js';
import { roleTimeoutMs } from './orchestrator.js';
import { anyFits, capacityOf, nodeFits } from './kernel/capacity.js';

export const LEAD_RETRY_BACKOFF_BASE_MS = 60_000;
export const LEAD_RETRY_BACKOFF_MAX_MS = 300_000;

/** Round 35: exponential lead-failure backoff, capped at five minutes. */
export function leadRetryBackoffMs(streak) {
  const count = Math.max(1, Math.min(10, Number(streak) || 1));
  return Math.min(LEAD_RETRY_BACKOFF_MAX_MS, LEAD_RETRY_BACKOFF_BASE_MS * 2 ** (count - 1));
}

function leadFailureInCycle(cycle) {
  return (Array.isArray(cycle?.errors) ? cycle.errors : []).some((error) => /^lead\b/.test(String(error)))
    || cycle?.leadFailure != null;
}

/** Round 38: fallback for persisted/legacy cycles that predate the structured run record. */
function leadFailureRetryable(errorText) {
  const text = String(errorText ?? '');
  if (/retryable=false/.test(text)) return false;
  if (/retryable=true/.test(text)) return true;
  return /(stream disconnected|disconnected before completion|os error 110|econnreset|econnrefused|etimedout|socket hang up|timed out|run exceeded|deadline exceeded|rate limit|429|503|504)/i.test(text);
}

export const QUOTA_BACKOFF_THRESHOLD_MS = 10 * 60_000;

/** Local midnight after `now`: providers that answer "resets next day 0:00". */
function nextLocalMidnight(now = Date.now()) {
  const next = new Date(now);
  next.setHours(24, 0, 5, 0);
  return next.getTime();
}

/** Quota exhaustion is a pause-until-reset signal, not a generic error. */
function quotaFailureOf(code, text) {
  if (String(code ?? '') === 'provider_quota_exhausted') return true;
  return /(insufficient_quota|quota[_ ]?exhausted|quota exceeded|额度已用尽|余额不足|\b402\s+payment\s+required\b|(?:https?(?:\/\d(?:\.\d)?)?\s+|status(?:\s*code)?[\s:=]+|code[\s:=]+|error[\s:(\[]+|\blead:\s*|\()402\b|^\s*402\s*$)/i.test(String(text ?? ''));
}

const THROTTLE_RETRY_FALLBACK_MS = 60_000;
const MAX_DEADLOCK_BLOCKERS = 20;

function parentsOfNode(node) {
  if (!node) return [];
  if (Array.isArray(node.parentIds) && node.parentIds.length > 0) return node.parentIds;
  return node.parentId ? [node.parentId] : [];
}

function deferredAtOf(node) {
  return Number(node?.highReview?.resolvedAt)
    || Number(node?.priority?.at)
    || Number(node?.timestamps?.createdAt)
    || 0;
}

function durationText(ms) {
  const minutes = Math.max(0, Math.floor(Number(ms) / 60_000));
  if (minutes < 1) return 'less than 1m';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest > 0 ? `${hours}h ${rest}m` : `${hours}h`;
}

/**
 * Find completed parents whose only remaining successor is a deferred child.
 * Such a branch can neither advance (the guard used to count the deferred child)
 * nor run the deferred child (dispatch correctly skips it). This is the data
 * behind `pauseReason=deadlock`; it is also intentionally useful after the
 * guard fix, because it tells an operator which branch needs a new proposal.
 *
 * @param {object[]} nodes
 * @param {number} [now]
 */
export function deferredDeadlockBlockers(nodes, now = Date.now()) {
  const list = (Array.isArray(nodes) ? nodes : []).filter((node) => node && !node.archivedAt);
  const childrenByParent = new Map();
  for (const node of list) {
    for (const parentId of parentsOfNode(node)) {
      if (!childrenByParent.has(parentId)) childrenByParent.set(parentId, []);
      childrenByParent.get(parentId).push(node);
    }
  }
  const rows = [];
  for (const parent of list) {
    if (parent.status !== 'completed') continue;
    const children = childrenByParent.get(parent.id) ?? [];
    if (children.length === 0) continue;
    // A live/planned/reviewable sibling means the branch is not structurally
    // deadlocked; only deferred and cancelled children are ignored here.
    if (children.some((child) => child.id !== parent.id && !isNonBlockingSuccessor(child))) continue;
    const deferred = children
      .filter((child) => child.id !== parent.id && child.status !== 'cancelled' && !child.archivedAt && isNonBlockingSuccessor(child))
      .sort((a, b) => deferredAtOf(a) - deferredAtOf(b) || String(a.id).localeCompare(String(b.id)));
    if (deferred.length === 0) continue;
    const oldest = deferred[0];
    const at = deferredAtOf(oldest);
    const ageMs = at > 0 ? Math.max(0, now - at) : null;
    const deferredChildIds = deferred.map((child) => child.id);
    const message = `parent ${parent.id} blocked by deferred child ${deferredChildIds.join(', ')} (deferred ${ageMs === null ? 'unknown time' : `${durationText(ageMs)} ago`}; no other successor)`;
    rows.push({
      parentId: parent.id,
      childId: oldest.id,
      deferredChildId: oldest.id,
      deferredChildIds,
      deferredAt: at || null,
      deferredBy: oldest.highReview?.resolvedByRef ?? oldest.priority?.by ?? null,
      reasonCode: oldest.highReview?.reasonCode ?? (oldest.priority?.class === 'deferred' ? 'deferred_priority' : 'high_review_defer'),
      ageMs,
      message,
    });
  }
  return rows;
}

function quotaResetText(quota, now = Date.now()) {
  if (!Number.isFinite(Number(quota?.resetsAt))) return '';
  const minutes = Math.max(1, Math.ceil((Number(quota.resetsAt) - now) / 60_000));
  return `; resets in ${minutes}m`;
}

/**
 * Round 41: a quota/rate-limit rejection is temporary backpressure, not an
 * empty planning pass. Read the structured cycle marker first, then fall back
 * to the lead's rejection trace for older/fake cycles.
 */
function throttleOfCycle(cycle) {
  if (cycle?.throttle && typeof cycle.throttle === 'object' && cycle.throttle.code) return cycle.throttle;
  const rows = [
    ...(Array.isArray(cycle?.lead?.rejected) ? cycle.lead.rejected : []),
    ...(Array.isArray(cycle?.lead?.proposalResults) ? cycle.lead.proposalResults : []),
  ];
  const row = rows.find((item) => item && (item.code === 'quota_exceeded' || item.code === 'provider_rate_limited'));
  if (row) {
    return {
      kind: row.code === 'quota_exceeded' ? 'child_votes' : 'provider',
      code: row.code,
      quota: row.quota ?? null,
      at: Number(row.at) || Date.now(),
    };
  }
  // A rate-limited advisor (not the lead, which has its own retry backoff) is
  // also temporary backpressure, not an idle planner.
  const errors = Array.isArray(cycle?.errors) ? cycle.errors.join(' ') : '';
  if (!cycle?.leadFailure && /provider_rate_limited|rate limit/i.test(errors)) {
    return { kind: 'provider', code: 'provider_rate_limited', quota: null, at: Date.now() };
  }
  return null;
}

function throttleResumeAt(throttle, now = Date.now()) {
  const reset = Number(throttle?.quota?.resetsAt ?? throttle?.resumeAt);
  if (Number.isFinite(reset) && reset > now) return reset;
  return now + THROTTLE_RETRY_FALLBACK_MS;
}

function throttleText(throttle, resumeAt, now = Date.now()) {
  const quota = throttle?.quota;
  const detail = quota
    ? ` (childVotes: ${quota.used}/${quota.limit} used in last ${quota.windowMinutes ?? 60}m${quotaResetText(quota, now)})`
    : '';
  return `lead proposal throttled: ${throttle?.code ?? 'quota_exceeded'}${detail}; auto retry at ${new Date(resumeAt).toISOString()}`;
}

function newNodeCount(nodes) {
  // Q5: a deferred (pruned) node is still in the DAG for restoration, but it
  // must not consume a hot-node slot. Counting `nodes.length` let 40 pruned
  // nodes permanently freeze the advisor's maxNodes budget.
  return nodes.filter((node) => !isDeferredNode(node)).length;
}

/**
 * Queue cap (QA Q3 mechanism B): `max(2 * freeSlots, 4)` by default. A deep
 * queue must not make the advisor plan even deeper; it only spends a model pass
 * on more work that cannot start. The cap is configurable per project for
 * experiments, but the default is derived from present capacity, not a magic
 * global number.
 *
 * @param {object} project
 * @param {{ runningCount: number }} capacity
 */
export function maxPlannedInFlightOf(project, capacity) {
  const configured = Number(project?.config?.maxPlannedInFlight);
  if (Number.isFinite(configured) && configured >= 1) return Math.floor(configured);
  const maxRunning = Number(project?.config?.maxRunningNodes ?? 4);
  const freeSlots = Math.max(0, (Number.isFinite(maxRunning) ? maxRunning : 4) - (capacity?.runningCount ?? 0));
  return Math.max(2 * freeSlots, 4);
}

/**
 * @param {{ctx: object, store: object, orchestrator: object, intervalMs?: number}} deps
 */
export function createAutoController({ store, kernel, orchestrator, cluster, dispatchOnce = null, intervalMs = 2000 }) {
  const states = new Map();
  const busy = new Map(); // projectId -> { token, promise }
  const planners = new Map();
  let timer = null;
  let disposed = false;

  /**
   * Planner trigger per project (QA Q7): plan when the remaining runnable work
   * drops below the measured planner latency, not when the queue is already
   * empty. The planner is rebuilt when its config changes.
   */
  function plannerOf(project) {
    const config = planningConfigOf(project);
    const key = JSON.stringify(config);
    const cached = planners.get(project.id);
    if (cached && cached.key === key) return cached.planner;
    const planner = createLowWaterPlanner({
      getRemainingMs: () => runnableSummary(store.listNodes(project.id), { now: Date.now() }).remainingMs,
      getQueueDepth: () => runnableSummary(store.listNodes(project.id), { now: Date.now() }).runnable,
      ...config,
    });
    planners.set(project.id, { key, planner });
    return planner;
  }

  function projectOf(projectId) {
    const project = store.getProject(projectId);
    if (!project) throw new LabError('project_not_found', `unknown project: ${projectId}`, 404);
    return project;
  }

  function stateOf(projectId) {
    const project = store.getProject(projectId);
    let state = states.get(projectId);
    if (!state) {
      // O6: streak counters and the last pause survive a Host restart. The
      // driver still comes back paused (a restart must not silently resume
      // work), but the audit counters are not reset to zero.
      const persisted = project?.autoState && typeof project.autoState === 'object' ? project.autoState : {};
      state = {
        status: project?.mode === 'auto' ? 'paused' : 'off',
        pauseReason: project?.mode === 'auto' ? (persisted.pauseReason ?? 'hostRestarted') : null,
        startedAt: Number.isFinite(persisted.startedAt) ? persisted.startedAt : null,
        cycles: Number.isFinite(persisted.cycles) ? persisted.cycles : 0,
        cyclesTotal: Number.isFinite(persisted.cyclesTotal) ? persisted.cyclesTotal : (Number.isFinite(persisted.cycles) ? persisted.cycles : 0),
        firstStartedAt: Number.isFinite(persisted.firstStartedAt) ? persisted.firstStartedAt : null,
        windowRestarts: Array.isArray(persisted.windowRestarts) ? persisted.windowRestarts : [],
        idleStreak: Number.isFinite(persisted.idleStreak) ? persisted.idleStreak : 0,
        errorStreak: Number.isFinite(persisted.errorStreak) ? persisted.errorStreak : 0,
        lastCycleAt: Number.isFinite(persisted.lastCycleAt) ? persisted.lastCycleAt : 0,
        lastPlanSkip: persisted.lastPlanSkip ?? null,
        lastCommitError: persisted.lastCommitError && typeof persisted.lastCommitError === 'object'
          ? persisted.lastCommitError
          : null,
        lastPauseAt: Number.isFinite(persisted.lastPauseAt) ? persisted.lastPauseAt : null,
        pauseCounts: persisted.pauseCounts && typeof persisted.pauseCounts === 'object' ? { ...persisted.pauseCounts } : {},
        blockedBy: Array.isArray(persisted.blockedBy) ? persisted.blockedBy : [],
        leadFailureStreak: Number.isFinite(persisted.leadFailureStreak) ? persisted.leadFailureStreak : 0,
        leadBackoffUntil: Number.isFinite(persisted.leadBackoffUntil) ? persisted.leadBackoffUntil : 0,
        lastLeadFailureAt: Number.isFinite(persisted.lastLeadFailureAt) ? persisted.lastLeadFailureAt : null,
        lastLeadError: typeof persisted.lastLeadError === 'string' ? persisted.lastLeadError : null,
        lastLeadErrorCode: typeof persisted.lastLeadErrorCode === 'string' ? persisted.lastLeadErrorCode : null,
        lastLeadErrorDetail: persisted.lastLeadErrorDetail && typeof persisted.lastLeadErrorDetail === 'object'
          ? persisted.lastLeadErrorDetail
          : null,
        lastLeadRetryable: typeof persisted.lastLeadRetryable === 'boolean' ? persisted.lastLeadRetryable : null,
        throttledStreak: Number.isFinite(persisted.throttledStreak) ? persisted.throttledStreak : 0,
        lastThrottle: persisted.lastThrottle && typeof persisted.lastThrottle === 'object' ? persisted.lastThrottle : null,
        resumeAt: Number.isFinite(persisted.resumeAt) ? persisted.resumeAt : 0,
        quotaResumeAt: Number.isFinite(persisted.quotaResumeAt) ? persisted.quotaResumeAt : 0,
        quotaRemaining: Number.isFinite(persisted.quotaRemaining) ? persisted.quotaRemaining : null,
        quotaLimit: Number.isFinite(persisted.quotaLimit) ? persisted.quotaLimit : null,
      };
      // Normal cycles already write cycle/finished, not an auto event. Recover
      // only the missing delta for this generation, never manual or partial runs.
      if (project?.mode === 'auto' && ['running', 'waiting'].includes(persisted.status) && state.startedAt != null) {
        // Legacy maxCycles resumes reused startedAt, but retained lastCycleAt.
        // Without that checkpoint, subtract the count already in the snapshot.
        const finished = (store.listCycles?.(projectId, Infinity) ?? []).filter((cycle) =>
          cycle.autoGeneration === state.startedAt && Number.isFinite(cycle.endedAt) && cycle.endedAt > state.lastCycleAt);
        const missing = Math.max(0, finished.length - (state.lastCycleAt ? 0 : state.cycles));
        state.cycles += missing;
        state.cyclesTotal += missing;
        for (const cycle of finished) state.lastCycleAt = Math.max(state.lastCycleAt, cycle.endedAt);
      }
      states.set(projectId, state);
    }
    return state;
  }

  function tokensUsed(projectId) {
    const nodes = store.listNodes(projectId);
    const runs = store.listRuns(projectId, 200);
    const sum = (items) => items.reduce((total, item) => total + (item.usage?.totalTokens ?? 0), 0);
    return sum(nodes) + sum(runs);
  }

  function costUsed(projectId) {
    const nodes = store.listNodes(projectId);
    const sum = nodes.reduce((total, node) => total + (node.costUsd ?? 0), 0);
    return Math.round(sum * 1e6) / 1e6;
  }

  function budgetPauseReason(project, state) {
    const auto = project.config.auto ?? {};
    if (state.cycles >= (auto.maxCycles ?? 50)) return 'maxCycles';
    if (state.startedAt && Date.now() - state.startedAt >= (auto.maxWallClockMs ?? 6 * 60 * 60 * 1000)) return 'maxWallClock';
    if (auto.maxTokens > 0 && tokensUsed(project.id) >= auto.maxTokens) return 'maxTokens';
    if (auto.maxCostUsd > 0 && costUsed(project.id) >= auto.maxCostUsd) return 'maxCost';
    return null;
  }

  function statusOf(projectId) {
    const project = store.getProject(projectId);
    const state = stateOf(projectId);
    const auto = project?.config?.auto ?? {};
    return {
      status: state.status,
      pauseReason: state.pauseReason,
      startedAt: state.startedAt,
      cycles: state.cycles,
      cyclesTotal: state.cyclesTotal ?? 0,
      firstStartedAt: state.firstStartedAt ?? null,
      windowRestarts: Array.isArray(state.windowRestarts) ? state.windowRestarts : [],
      idleStreak: state.idleStreak,
      errorStreak: state.errorStreak,
      lastCycleAt: state.lastCycleAt,
      lastPlanSkip: state.lastPlanSkip,
      lastCommitError: state.lastCommitError ?? null,
      lastPauseAt: state.lastPauseAt ?? null,
      pauseCounts: { ...state.pauseCounts },
      blockedBy: Array.isArray(state.blockedBy) ? state.blockedBy : [],
      lastDispatch: state.lastDispatch ?? null,
      lastCapacity: state.lastCapacity ?? null,
      dispatchStarted: state.dispatchStarted ?? 0,
      leadFailureStreak: state.leadFailureStreak ?? 0,
      leadBackoffUntil: state.leadBackoffUntil ?? 0,
      lastLeadFailureAt: state.lastLeadFailureAt ?? null,
      lastLeadError: state.lastLeadError ?? null,
      lastLeadErrorCode: state.lastLeadErrorCode ?? null,
      lastLeadErrorDetail: state.lastLeadErrorDetail ?? null,
      lastLeadRetryable: state.lastLeadRetryable ?? null,
      throttledStreak: state.throttledStreak ?? 0,
      lastThrottle: state.lastThrottle ?? null,
      resumeAt: state.resumeAt ?? 0,
      quotaResumeAt: state.quotaResumeAt ?? 0,
      quotaRemaining: state.quotaRemaining ?? null,
      quotaLimit: state.quotaLimit ?? null,
      tokensUsed: tokensUsed(projectId),
      costUsed: costUsed(projectId),
      limits: {
        maxCycles: auto.maxCycles ?? 50,
        maxWallClockMs: auto.maxWallClockMs ?? 6 * 60 * 60 * 1000,
        idleCycleLimit: auto.idleCycleLimit ?? 3,
        maxNodes: project?.config?.maxNodes ?? 1024,
        maxTokens: auto.maxTokens ?? 0,
        maxCostUsd: auto.maxCostUsd ?? 0,
      },
    };
  }

  async function saveEvent(project, type, data) {
    if (disposed) return;
    if (!kernel?.executor) throw new LabError('unavailable', 'auto controller requires kernel.executor', 503);
    const state = stateOf(project.id);
    const result = await kernel.executor.commit(project.id, {
      actor: { kind: 'system', id: 'auto' },
      causeId: `${type}:${project.id}`,
      mutations: [
        { op: 'event.record', type, data },
        // O6: the event is the audit trail; autoState is the restart read model.
        { op: 'project.update', set: { ...(typeof project.mode === 'string' && project.mode !== '' ? { mode: project.mode } : {}), autoState: {
          status: state.status,
          pauseReason: state.pauseReason,
          startedAt: state.startedAt,
          cycles: state.cycles,
          cyclesTotal: state.cyclesTotal ?? 0,
          firstStartedAt: state.firstStartedAt ?? null,
          windowRestarts: Array.isArray(state.windowRestarts) ? state.windowRestarts.slice(-20) : [],
          idleStreak: state.idleStreak,
          errorStreak: state.errorStreak,
          lastCycleAt: state.lastCycleAt,
          lastPlanSkip: state.lastPlanSkip,
          lastCommitError: state.lastCommitError ?? null,
          lastPauseAt: state.lastPauseAt ?? null,
          pauseCounts: { ...state.pauseCounts },
          blockedBy: Array.isArray(state.blockedBy) ? state.blockedBy : [],
          leadFailureStreak: state.leadFailureStreak ?? 0,
          leadBackoffUntil: state.leadBackoffUntil ?? 0,
          lastLeadFailureAt: state.lastLeadFailureAt ?? null,
          lastLeadError: state.lastLeadError ?? null,
          lastLeadErrorCode: state.lastLeadErrorCode ?? null,
          lastLeadErrorDetail: state.lastLeadErrorDetail ?? null,
          lastLeadRetryable: state.lastLeadRetryable ?? null,
          throttledStreak: state.throttledStreak ?? 0,
          lastThrottle: state.lastThrottle ?? null,
          resumeAt: state.resumeAt ?? 0,
          quotaResumeAt: state.quotaResumeAt ?? 0,
          quotaRemaining: state.quotaRemaining ?? null,
          quotaLimit: state.quotaLimit ?? null,
        } } },
      ],
    });
    if (result.ok !== true) throw new LabError(result.code ?? 'commit_failed', result.message ?? 'auto event commit failed', 500);
  }

  async function pause(projectId, reason, detail = null) {
    const state = stateOf(projectId);
    if (state.status === 'paused' && state.pauseReason === reason) return;
    state.status = 'paused';
    state.pauseReason = reason;
    state.pauseCounts[reason] = (state.pauseCounts[reason] ?? 0) + 1;
    state.lastPauseAt = Date.now();
    state.blockedBy = Array.isArray(detail?.blockedBy) ? detail.blockedBy.slice(0, MAX_DEADLOCK_BLOCKERS) : [];
    if (reason === 'deadlock' && detail?.message) state.lastPlanSkip = detail.message;
    const project = store.getProject(projectId);
    if (project) await saveEvent(project, 'auto/paused', {
      reason,
      ...(reason === 'needUserDecision' ? { note: detail?.note ?? '' } : {}),
      ...(state.blockedBy.length > 0 ? { blockedBy: state.blockedBy } : {}),
    });
  }

  async function waiting(projectId, reason) {
    const state = stateOf(projectId);
    if (state.status === 'waiting') return;
    state.status = 'waiting';
    state.pauseReason = reason;
    state.lastWaitingAt = Date.now();
    const project = store.getProject(projectId);
    if (project) await saveEvent(project, 'auto/waiting', { reason });
  }

  // Only an explicit start/resume from off or paused buys a new window.
  // Waiting (including human approval) and automatic retries stay in the old one.
  async function openWindow(projectId, action) {
    const project = projectOf(projectId);
    const previous = stateOf(projectId);
    if (previous.stopping) {
      await previous.stopping;
      return openWindow(projectId, action);
    }
    if (previous.status === 'running' || previous.status === 'waiting') {
      if (previous.opening) await previous.opening;
      return statusOf(projectId);
    }
    const resuming = action === 'auto_resume' && previous.status !== 'off';
    // startedAt is also the admission/retry generation. A fast stop/start can
    // share a millisecond, but must never revalidate a ticket from the last run.
    const startedAt = Math.max(Date.now(), (previous.startedAt ?? 0) + 1);
    // Carry the audit ledger forward, not the old window's breakers, cooldowns
    // or diagnostics. cyclesTotal already includes the completed cycles.
    const state = {
      status: 'running', pauseReason: null, startedAt,
      cycles: 0, idleStreak: 0, errorStreak: 0, lastCycleAt: 0, lastPlanSkip: null,
      cyclesTotal: previous.cyclesTotal,
      firstStartedAt: previous.firstStartedAt ?? previous.startedAt ?? startedAt,
      pauseCounts: { ...previous.pauseCounts },
      dispatchStarted: previous.dispatchStarted ?? 0,
      windowRestarts: [...previous.windowRestarts, {
        at: startedAt, reason: resuming ? 'auto_resume' : 'auto_start', cyclesBeforeReset: previous.cycles,
      }].slice(-20),
    };
    states.set(projectId, state);
    state.opening = saveEvent({ ...project, mode: 'auto' }, resuming ? 'auto/resumed' : 'auto/started',
      resuming ? { fromReason: previous.pauseReason, at: startedAt } : { at: startedAt });
    try {
      await state.opening;
    } catch (error) {
      if (states.get(projectId) === state && state.status === 'running') states.set(projectId, previous);
      throw error;
    } finally {
      delete state.opening;
    }
    if (states.get(projectId) === state && state.status === 'running') {
      planners.delete(projectId);
      // A stopped generation may still be settling. Its token cannot clear a
      // later busy slot, and admission independently checks the new startedAt.
      busy.delete(projectId);
      tickOne(projectId).catch(fault => reportFault('auto.openWindow', fault));
    }
    return statusOf(projectId);
  }

  function start(projectId) {
    return openWindow(projectId, 'auto_start');
  }

  function resume(projectId) {
    return openWindow(projectId, 'auto_resume');
  }

  async function stop(projectId) {
    const project = projectOf(projectId);
    const state = stateOf(projectId);
    if (state.stopping) return state.stopping;
    state.status = 'off';
    state.pauseReason = null;
    // The cancellation is project-wide. Finish it before accepting a restart.
    state.stopping = saveEvent({ ...project, mode: 'manual' }, 'auto/stopped', {}).then(async () => {
      try {
        await orchestrator?.cancelProjectRuns?.(projectId);
      } catch (fault) {
        reportFault('auto.stop:466', fault);
        // Auto stop must still succeed if a run is already gone.
      }
      return statusOf(projectId);
    });
    try {
      return await state.stopping;
    } finally {
      delete state.stopping;
    }
  }

  /** Called after user actions (approve/reject/resume) to avoid waiting a full tick. */
  function notifyChange(projectId) {
    if (disposed) return;
    const state = stateOf(projectId);
    if (state.status === 'waiting') {
      state.status = 'running';
      state.pauseReason = null;
    }
    if (state.status === 'running') tickOne(projectId).catch(fault => reportFault('auto.notifyChange:519', fault));
  }

  function actionableLeaves(project, nodes) {
    const children = new Set();
    for (const node of nodes) {
      if (node.status === 'proposed' || isNonBlockingSuccessor(node)) continue;
      const ids = Array.isArray(node.parentIds) && node.parentIds.length > 0
        ? node.parentIds
        : (node.parentId ? [node.parentId] : []);
      for (const id of ids) children.add(id);
    }
    const pendingParents = new Set(nodes.filter((node) => node.status === 'proposed').map((node) => node.parentId));
    return nodes.filter((node) => {
      if (node.status !== 'completed') return false;
      if (children.has(node.id)) return false;
      if (pendingParents.has(node.id)) return false;
      return (node.review?.reviewedHeadCommit ?? null) !== (node.git?.headCommit ?? null);
    });
  }

  async function tickOne(projectId) {
    if (disposed) return;
    const state = stateOf(projectId);
    const current = () => !disposed && states.get(projectId) === state && state.status === 'running';
    if (state.opening) {
      await state.opening;
      if (!current()) return;
    }
    const existing = busy.get(projectId);
    if (existing) return existing.promise;
    if (state.status !== 'running') {
      // `waiting` is a throttle, not a terminal state — but nothing ever cleared
      // it. `notifyChange` (the documented way back to `running`) is wired only
      // to approve/reject, so a capacity wait was never re-evaluated when a node
      // completed and freed its slot: the driver sat in `waiting` forever while
      // runnable nodes queued behind it, and only a manual auto_stop/auto_start
      // revived the lab. Re-check throttling reasons on a slow cadence so the
      // driver returns to work by itself; the 30 s guard keeps `auto/waiting`
      // events from repeating on every tick.
      const throttled = state.status === 'waiting'
        && (state.pauseReason === 'capacityFull' || state.pauseReason === 'awaitingGpu');
      if (!throttled) return;
      if (Date.now() - Number(state.lastWaitingAt ?? 0) < 30_000) return;
      state.status = 'running';
      state.pauseReason = null;
    }
    const project = store.getProject(projectId);
    if (!project) return;
    const autoGeneration = state.startedAt ?? 0;
    const token = Symbol('tick');
    let planningStarted = false;
    let planner = null;
    let startRun;
    const promise = new Promise((resolve) => { startRun = resolve; }).then(async () => {
      try {
      if (!current()) return;
      const auto = project.config.auto ?? {};
      const nodes = store.listNodes(projectId);
      const nowAtStart = Date.now();

      // Round 41: a short quota wait is scheduled here without stopping auto.
      // The timer keeps ticking; when the window releases, this guard falls
      // through and the normal cycle retries the proposal automatically.
      if (state.quotaResumeAt > nowAtStart) {
        state.lastPlanSkip = state.lastThrottle?.skipReason ?? `quota backoff until ${new Date(state.quotaResumeAt).toISOString()}`;
        return undefined;
      }
      if (state.quotaResumeAt > 0 && state.quotaResumeAt <= nowAtStart) {
        state.quotaResumeAt = 0;
        state.resumeAt = 0;
      }

      // Filling free slots never needs a model call, so it must not be gated by
      // the planning breakers. Capacity pauses (maxNodes/maxDeferred) only stop
      // *creating* nodes; the runnable queue still has to drain, otherwise a
      // planned node sits idle forever behind a cap that has nothing to do with
      // it (wave28 g3: maxNodes=3, one runnable planned node, zero running).
      const drain = async () => {
        if (typeof dispatchOnce !== 'function') return 0;
        try {
          const round = await dispatchOnce(projectId, { maxStarts: 4, autoGeneration });
          if (!current()) return 0;
          const started = Number(round?.started ?? 0);
          if (round) state.lastDispatch = { started, skipped: round.skipped?.length ?? 0, durationMs: round.durationMs ?? null, at: Date.now() };
          if (started > 0) {
            if (['physical_devices_busy','physical_devices_unavailable'].includes(state.lastPlanSkip)) state.lastPlanSkip = null;
            state.dispatchStarted = (state.dispatchStarted ?? 0) + started;
            state.lastDispatchAt = Date.now();
            state.lastCycleAt = Date.now();
            state.idleStreak = 0;
          }
          return started;
        } catch (fault) {
          reportFault('auto.drain:604', fault);
          return 0;
        }
      };

      // --- breakers ----------------------------------------------------------
      const budget = budgetPauseReason(project, state);
      if (budget) return pause(projectId, budget);
      const maxDeferred = project.config.maxDeferred ?? 20;
      const tooManyDeferred = nodes.filter((node) => isDeferredNode(node) && !node.archivedAt).length > maxDeferred;
      const capReached = tooManyDeferred || newNodeCount(nodes) >= (project.config.maxNodes ?? 1024);
      if (!capReached && state.errorStreak >= 3) return pause(projectId, 'errors');

      // A node cap forbids creation, not draining previously planned work.
      // Dispatch before evaluating cluster GPU saturation so CPU-only and
      // sandbox nodes can still start. Spending limits apply to both paths.
      if (await drain() > 0 || !current()) return undefined;

      const freshNodes = store.listNodes(projectId);
      const running = freshNodes.filter((node) => node.status === 'running');
      // One definition of the executable queue (B8): deferred nodes are planned
      // but never runnable, so they must not keep `canRunPlanned` true.
      const runnable = runnableQueue(freshNodes);
      const proposed = freshNodes.filter((node) => node.status === 'proposed');
      const actionables = actionableLeaves(project, freshNodes);
      // The dispatch just above can itself be the first to discover a conflict.
      // The dispatcher applies class budgets and may only inspect a prefix of
      // the queue. A cap must not strand that queue before devices become free.
      const deviceWaits = runnable.filter(node => isDeviceWait(node, autoGeneration));
      if (deviceWaits.length && (capReached || (deviceWaits.length === runnable.length && !actionables.length))) {
        state.lastPlanSkip = deviceWaits[0].resourceWait.code;
        return undefined;
      }
      if (capReached) return pause(projectId, tooManyDeferred ? 'maxDeferred' : 'maxNodes');

      // Cluster mode: park in `awaitingGpu` ONLY when queued/GPU-bound cluster
      // nodes are blocked and no non-GPU/sandbox runnable node remains ready.
      if (cluster?.enabled === true && !['local', 'opensandbox'].includes(project.config.executionMode)) {
        const isSandboxNode = (node) => Boolean(node?.execution?.sandboxProfile || node?.sandbox?.backend === 'opensandbox');
        const clusterGpuRunnable = runnable.filter((node) => !isSandboxNode(node) && Number(node.needs?.gpu ?? 0) > 0);
        const nonClusterGpuRunnable = runnable.filter((node) => isSandboxNode(node) || Number(node.needs?.gpu ?? 0) <= 0);
        if (nonClusterGpuRunnable.length === 0) {
          if (runnable.some((node) => node.resourceWait)) {
            return waiting(projectId, 'awaitingGpu');
          }
          if (clusterGpuRunnable.length > 0) {
            const clusterStatus = cluster.getStatus();
            const freeGpu = clusterStatus?.pools?.gpu?.free;
            if (freeGpu === 0) return waiting(projectId, 'awaitingGpu');
          }
        }
      }

      const capacity = capacityOf(project, freshNodes, cluster);
      const summary = runnableSummary(freshNodes, { now: Date.now() });
      const plannedLimit = maxPlannedInFlightOf(project, capacity);
      const plannedInFlight = summary.runnable + summary.claimed + summary.held;
      const wipFull = plannedInFlight >= plannedLimit;
      state.lastPlanSkip = wipFull ? 'maxPlannedInFlight' : null;
      planner = plannerOf(project);
      const trigger = planner.evaluate({ remainingMs: summary.remainingMs, queueDepth: summary.runnable });

      const empty = running.length === 0 && runnable.length === 0 && proposed.length === 0;
      let pendingCandidates = 0;
      let blockedCandidates = 0;
      try {
        pendingCandidates = Number(orchestrator.pendingCandidateCount?.(project.id) ?? 0);
        blockedCandidates = Number(orchestrator.blockedCandidateCount?.(project.id) ?? 0);
      } catch (fault) {
        reportFault('auto.promise:675', fault);
        pendingCandidates = 0;
        blockedCandidates = 0;
      }
      const shouldPlan = !wipFull && (actionables.length > 0 || trigger.trigger || empty || pendingCandidates > 0 || blockedCandidates > 0);

      if (shouldPlan && state.planSkipUntil && Date.now() < state.planSkipUntil) {
        state.lastPlanSkip = 'plan cooldown after idle reset with work in flight (#34)';
        return undefined;
      }

      if (!shouldPlan) {
        if (proposed.length > 0) return waiting(projectId, 'awaitingConfirmation');
        if (runnable.length > 0 && !anyFits(runnable, capacity)) {
          state.lastCapacity = {
            at: Date.now(),
            runnable: runnable.length,
            running: running.length,
            occupied: capacity.occupiedCount ?? null,
            maxRunningNodes: project.config?.maxRunningNodes ?? null,
            free: { ...(capacity.free ?? {}) },
            canStart: capacity.canStart ?? null,
            unfitting: runnable
              .filter((node) => !nodeFits(node, capacity))
              .slice(0, 5)
              .map((node) => ({ nodeId: node.id, kind: node.kind ?? null, needs: { ...(node.needs ?? {}) } })),
          };
          return waiting(projectId, 'capacityFull');
        }
        return undefined; // queue is healthy: let dispatchOnce keep the slots full
      }
      if (state.leadBackoffUntil > Date.now()) {
        const seconds = Math.max(1, Math.ceil((state.leadBackoffUntil - Date.now()) / 1000));
        state.lastPlanSkip = `lead retry backoff; ${seconds}s remaining${state.lastLeadError ? `; last error: ${state.lastLeadError}` : ''}`;
        return undefined;
      }

      planner.beginPlanning();
      planningStarted = true;
      try {
        const stepTimeoutMs = Number.isFinite(Number(auto.cycleTimeoutMs)) && Number(auto.cycleTimeoutMs) > 0
          ? Number(auto.cycleTimeoutMs)
          : Math.max(10 * 60_000, roleTimeoutMs(project, 'lead') * 3);
        const stepPromise = orchestrator.step(projectId, trigger.trigger ? 'low_water' : 'auto');
        const result = await Promise.race([
          stepPromise,
          new Promise((_, reject) => {
            const watchdogTimer = setTimeout(() => {
              if (current()) Promise.resolve(orchestrator?.cancelProjectRuns?.(projectId)).catch(fault => reportFault('auto.watchdogTimer:723', fault));
              reject(new LabError('cycle_timeout', `auto cycle exceeded ${Math.round(stepTimeoutMs / 60000)} min and never settled; the tick was force-cleared`, 408));
            }, stepTimeoutMs);
            watchdogTimer.unref?.();
            stepPromise.then(() => clearTimeout(watchdogTimer), () => clearTimeout(watchdogTimer));
          }),
        ]);
        if (!current()) return;
        state.cycles += 1;
        state.cyclesTotal = (state.cyclesTotal ?? 0) + 1;
        state.lastCycleAt = Date.now();
        planner.endPlanning({ created: result.created.length, started: result.started.length });
        planningStarted = false;
      const progress = result.created.length + result.started.length;
      const leadFailure = leadFailureInCycle(result.cycle);
      const lead = result.cycle?.lead;
      if (!leadFailure && lead?.needUserDecision === true) {
        // Re-read after planning/dispatch. A user decision must not stop work already in flight.
        const live = store.listNodes(projectId);
        if (!live.some(node => node.status === 'running') && !runnableQueue(live, Date.now()).length) {
          const note = typeof lead.note === 'string' ? lead.note.trim().slice(0, 3000) : '';
          state.lastPlanSkip = note ? `need user decision: ${note}` : 'need user decision';
          return pause(projectId, 'needUserDecision', { note });
        }
      }
      const throttle = progress === 0 ? throttleOfCycle(result.cycle) : null;
      // Round 41: a throttled proposal is not an idle planner. Keep the idle
      // streak untouched and track the temporary backpressure separately.
      if (throttle) {
        state.throttledStreak = (state.throttledStreak ?? 0) + 1;
      } else {
        state.throttledStreak = 0;
        if (progress > 0) {
          state.idleStreak = 0;
          state.planSkipUntil = 0;
          state.quotaResumeAt = 0;
          state.resumeAt = 0;
          state.quotaRemaining = null;
          state.quotaLimit = null;
        } else if (!leadFailure) {
          state.idleStreak += 1;
        }
      }
      if (throttle) {
        const resumeAt = throttleResumeAt(throttle, Date.now());
        const quota = throttle.quota ?? null;
        const skipReason = throttleText(throttle, resumeAt, Date.now());
        state.lastThrottle = {
          kind: throttle.kind ?? 'child_votes',
          code: throttle.code ?? 'quota_exceeded',
          quota,
          at: Number(throttle.at) || Date.now(),
          resumeAt,
          skipReason,
        };
        state.resumeAt = resumeAt;
        state.quotaResumeAt = resumeAt;
        state.quotaRemaining = Number.isFinite(Number(quota?.remaining)) ? Number(quota.remaining) : null;
        state.quotaLimit = Number.isFinite(Number(quota?.limit)) ? Number(quota.limit) : null;
        state.lastPlanSkip = skipReason;
        if (resumeAt - Date.now() > QUOTA_BACKOFF_THRESHOLD_MS) {
          return pause(projectId, 'quota_backoff');
        }
        return undefined;
      }
      if (progress === 0) {
        const skipped = Array.isArray(result.skipped) ? result.skipped : [];
        state.lastPlanSkip = result.cycle?.candidates?.skipReason
          ?? result.cycle?.candidateStats?.skipReason
          ?? skipped.find((row) => row?.stage === 'advisor')?.reason
          ?? skipped.find((row) => typeof row?.reason === 'string')?.reason
          ?? 'noProposal';
      } else {
        state.lastPlanSkip = null;
      }
      // Any quota error (lead or worker) pauses until the provider reset instead
      // of tripping the generic error breaker.
      const quotaError = (Array.isArray(result.errors) ? result.errors : []).find((text) => quotaFailureOf(null, text));
      if (quotaError) {
        const resumeAt = nextLocalMidnight();
        state.resumeAt = resumeAt;
        state.quotaResumeAt = resumeAt;
        state.lastThrottle = { kind: 'quota', code: 'provider_quota_exhausted', quota: null, at: Date.now(), resumeAt, skipReason: `provider quota exhausted; resume after ${new Date(resumeAt).toISOString()}` };
        state.lastPlanSkip = state.lastThrottle.skipReason;
        return pause(projectId, 'quota_backoff');
      }
      if (leadFailure) {
        const failedLeadRun = result.cycle?.leadRunId && typeof store.getRun === 'function'
          ? store.getRun(projectId, result.cycle.leadRunId)
          : null;
        const leadFailureRecord = result.cycle?.leadFailure ?? null;
        const errorText = result.errors.find((error) => /^lead\b/.test(String(error)))
          ?? (failedLeadRun?.failureSummary ? `lead: ${failedLeadRun.failureSummary}` : null)
          ?? 'lead failed';
        const retryable = leadFailureRecord?.retryable
          ?? failedLeadRun?.retryable
          ?? leadFailureRetryable(errorText);
        const streak = (state.leadFailureStreak ?? 0) + 1;
        state.leadFailureStreak = streak;
        state.lastLeadFailureAt = Date.now();
        state.lastLeadError = errorText;
        state.lastLeadErrorCode = leadFailureRecord?.errorCode ?? failedLeadRun?.errorCode ?? null;
        state.lastLeadErrorDetail = leadFailureRecord?.errorDetail ?? failedLeadRun?.errorDetail ?? null;
        state.lastLeadRetryable = retryable;
        if (quotaFailureOf(state.lastLeadErrorCode, errorText)) {
          const resumeAt = nextLocalMidnight();
          state.resumeAt = resumeAt;
          state.quotaResumeAt = resumeAt;
          state.lastThrottle = {
            kind: 'quota', code: 'provider_quota_exhausted', quota: null,
            at: Date.now(), resumeAt,
            skipReason: `provider quota exhausted; resume after ${new Date(resumeAt).toISOString()}`,
          };
          state.lastPlanSkip = state.lastThrottle.skipReason;
          return pause(projectId, 'quota_backoff');
        }
        if (retryable) {
          state.leadBackoffUntil = state.lastLeadFailureAt + leadRetryBackoffMs(streak);
          state.lastPlanSkip = `lead retry backoff; ${Math.round(leadRetryBackoffMs(streak) / 1000)}s after: ${state.lastLeadError}`;
        } else {
          state.leadBackoffUntil = 0;
          state.lastPlanSkip = `lead failure is not retryable (${state.lastLeadErrorCode ?? 'unknown'}); ${state.lastLeadError}`;
        }
      } else {
        state.leadFailureStreak = 0;
        state.leadBackoffUntil = 0;
        state.lastLeadError = null;
        state.lastLeadErrorCode = null;
        state.lastLeadErrorDetail = null;
        state.lastLeadRetryable = null;
      }
      // #24 (08): a retryable lead failure already has its own backoff
      // (leadBackoffUntil). Counting it in the generic breaker as well paused the
      // whole driver at paused:errors after three timeouts, so nothing was
      // dispatched until someone ran dispatch_once by hand.
      const retryableLeadFailure = Boolean(leadFailure) && state.lastLeadRetryable === true;
      // wave24: an advisory expert that times out is not a planning failure. Counting
      // `expert <id>: ...` in the generic breaker parked a healthy arm at paused:errors
      // after three expert timeouts even though every lead cycle had succeeded. Only
      // the roles that actually gate planning keep the breaker alive.
      const blockingErrors = (Array.isArray(result.errors) ? result.errors : [])
        .filter((text) => /^(lead|advisor|branch|chief)\b/.test(String(text)));
      state.errorStreak = (blockingErrors.length > 0 && !retryableLeadFailure) ? state.errorStreak + 1 : 0;
      const fresh = store.getProject(projectId);
      if (!fresh) return undefined;
      if (state.cycles >= (auto.maxCycles ?? 50)) return pause(projectId, 'maxCycles');
      if (Date.now() - (state.startedAt ?? Date.now()) >= (auto.maxWallClockMs ?? 6 * 60 * 60 * 1000)) {
        return pause(projectId, 'maxWallClock');
      }
      if (state.idleStreak >= (auto.idleCycleLimit ?? 3)) {
        const atPause = store.listNodes(projectId);
        // A running node is progress *in flight*: the planner has nothing to add
        // only because the queue is already busy. Counting those cycles as idleness
        // stopped the driver in the middle of a 10-minute experiment (the page then
        // reported "auto paused" while work was still running), so reset the streak
        // instead of pausing.
        const runningNow = atPause.some((node) => node.status === 'running');
        const runnableNow = runnableQueue(atPause, Date.now()).length > 0;
        if (runningNow || runnableNow) {
          state.idleStreak = 0;
          // bound the re-plan rate while work is in flight (bug #34)
          state.planSkipUntil = Date.now() + 60_000;
          return undefined;
        }
        const activeWork = atPause.some((node) => node.status === 'proposed');
        const blockers = activeWork ? [] : deferredDeadlockBlockers(atPause, Date.now());
        if (blockers.length > 0) {
          // Deadlock fallback: if EVERY successor of a blocked parent is
          // deferred, the branch can never run again and `resume` is a no-op
          // (the wave5 report's #2). Restore the oldest deferred child to p2 so
          // the next tick has a runnable node, and only pause when the restore
          // itself is impossible.
          const restored = [];
          for (const blocker of blockers) {
            const target = atPause.find((node) => node?.id === blocker.deferredChildId);
            if (target?.status === 'planned' && kernel?.executor) {
              try {
                const result = await kernel.executor.commit(projectId, {
                  actor: { kind: 'system', id: 'auto-deadlock' },
                  causeId: `deadlock-restore:${target.id}`,
                  mutations: [{ op: 'node.setPriority', nodeId: target.id,
                    priority: { class: 'p2', score: 0, by: 'auto', reason: `deadlock fallback: only deferred successor of ${blocker.parentId}` } }],
                });
                if (result.ok === true) restored.push(target.id);
              } catch (fault) { reportFault('auto.promise:896', fault); /* try the next blocker */ }
              if (!current()) return;
            }
          }
          if (restored.length > 0) {
            state.idleStreak = 0;
            state.lastPlanSkip = `deadlock fallback restored ${restored.join(', ')} to p2`;
            await saveEvent(store.getProject(projectId), 'auto/deadlock_restored', { restored, blockers: blockers.length }).catch(fault => reportFault('auto.promise:902', fault));
            return undefined;
          }
          const shown = blockers.slice(0, MAX_DEADLOCK_BLOCKERS);
          return pause(projectId, 'deadlock', {
            blockedBy: shown,
            message: blockers.length > shown.length
              ? `${shown[0].message}; +${blockers.length - shown.length} more blocked parent(s)`
              : shown[0].message,
          });
        }
        return pause(projectId, 'noProgress');
      }
      if (state.errorStreak >= 3) return pause(projectId, 'errors');
      return undefined;
      } catch (error) {
        if (planningStarted) { planner?.endPlanning({}); planningStarted = false; }
        if (!current() || (error instanceof LabError && error.code === 'cycle_busy')) return undefined;
        const message = error instanceof Error ? error.message : String(error);
        const code = typeof error?.code === 'string' ? error.code : null;
        state.lastCommitError = {
          code,
          message,
          at: Date.now(),
          cycle: state.cycles + 1,
          trigger: trigger.trigger ? 'low_water' : 'auto',
          retryable: error?.retryable === true,
        };
        state.lastPlanSkip = `cycle failed before completion: ${code ? `${code}: ` : ''}${message}`;
        // ① Visible trace: a fake-running driver must leave a durable event.
        await saveEvent(project, 'auto/tick_error', {
          message, code, at: Date.now(), streak: (state.errorStreak ?? 0) + 1,
          lastCycleAt: state.lastCycleAt ?? 0, cycles: state.cycles ?? 0,
        }).catch(fault => reportFault('auto.promise:935', fault));
        if (!current()) return;
        if (quotaFailureOf(code, message)) {
          const resumeAt = nextLocalMidnight();
          state.resumeAt = resumeAt;
          state.quotaResumeAt = resumeAt;
          state.lastThrottle = { kind: 'quota', code: 'provider_quota_exhausted', quota: null, at: Date.now(), resumeAt, skipReason: `provider quota exhausted; resume after ${new Date(resumeAt).toISOString()}` };
          return pause(projectId, 'quota_backoff');
        }
        state.errorStreak += 1;
        if (state.errorStreak >= 3) await pause(projectId, 'errors');
        return undefined;
      }
    } finally {
      if (planningStarted) planner?.endPlanning({});
      if (busy.get(projectId)?.token === token) busy.delete(projectId);
    }
    });
    busy.set(projectId, { token, promise });
    startRun();
    return promise;
  }

  // A capacity pause stops *creating* nodes; it must not stop the runnable
  // queue from draining.
  async function drainWhileCapped(projectId) {
    if (disposed) return;
    const existing = busy.get(projectId);
    if (existing) return existing.promise;
    if (typeof dispatchOnce !== 'function') return;
    const state = stateOf(projectId);
    const now = Date.now();
    if (now - Number(state.lastCappedDrainAt ?? 0) < 30_000) return;
    const project = store.getProject(projectId);
    if (!project || budgetPauseReason(project, state)) return;
    const autoGeneration = state.startedAt ?? 0;
    const current = () => !disposed && states.get(projectId) === state && state.status === 'paused';
    const token = Symbol('drain');
    state.lastCappedDrainAt = now;
    let startDrain;
    const promise = new Promise((resolve) => { startDrain = resolve; }).then(async () => {
      try {
        if (!current()) return;
        const round = await dispatchOnce(projectId, { maxStarts: 4, autoGeneration });
        if (!current()) return;
        const started = Number(round?.started ?? 0);
        if (round) state.lastDispatch = { started, skipped: round.skipped?.length ?? 0, durationMs: round.durationMs ?? null, at: now };
        if (started > 0) {
          state.dispatchStarted = (state.dispatchStarted ?? 0) + started;
          state.lastDispatchAt = now;
          state.idleStreak = 0;
          await saveEvent(project, 'auto/drained', { started, reason: state.pauseReason ?? null, at: now });
        }
      } catch (fault) { reportFault('auto.promise:983', fault); /* a failed drain must not turn a pause into an error */ } finally {
        if (busy.get(projectId)?.token === token) busy.delete(projectId);
      }
    });
    busy.set(projectId, { token, promise });
    startDrain();
    return promise;
  }

  async function tick() {
    if (disposed) return;
    const projects = store.listProjects().filter((project) => project.mode === 'auto' || states.get(project.id)?.opening);
    // Run projects concurrently so one slow planning cycle cannot starve other
    // projects on the timer, while per-project `busy` serializes same-project
    // ticks and lets `await auto.tick()` observe an in-flight cycle settling.
    await Promise.allSettled(projects.map(async (project) => {
      const state = stateOf(project.id);
      if (state.status === 'paused' && state.pauseReason === 'quota_backoff') {
        const resumeAt = Number(state.resumeAt) || 0;
        if (resumeAt > 0 && Date.now() >= resumeAt) {
          state.status = 'running';
          state.pauseReason = null;
          state.resumeAt = 0;
          state.quotaResumeAt = 0;
          state.lastPlanSkip = 'quota backoff elapsed; retrying automatically';
          state.opening = saveEvent(project, 'auto/resumed', { reason: 'quota_backoff', at: Date.now() });
          try {
            await state.opening;
          } finally {
            delete state.opening;
          }
          if (states.get(project.id) === state && state.status === 'running') await tickOne(project.id);
        }
        return;
      }
      const throttledWait = state.status === 'waiting'
        && (state.pauseReason === 'capacityFull' || state.pauseReason === 'awaitingGpu');
      const runnablePlanned = runnableQueue(store.listNodes?.(project.id) ?? [], Date.now()).length > 0;
      const cappedPause = state.status === 'paused'
        && (state.pauseReason === 'maxNodes' || state.pauseReason === 'maxDeferred'
          || (state.pauseReason === 'noProgress' && runnablePlanned));
      if (state.status === 'running' || throttledWait) await tickOne(project.id);
      else if (cappedPause) await drainWhileCapped(project.id);
    }));
  }

  function startTimer() {
    if (timer) return;
    timer = setInterval(() => {
      tick().catch(fault => reportFault('auto.startTimer:1026', fault));
    }, intervalMs);
    timer.unref?.();
  }

  function forget(projectId) {
    states.delete(projectId);
    busy.delete(projectId);
    planners.delete(projectId);
  }

  function dispose() {
    disposed = true;
    if (timer) clearInterval(timer);
    timer = null;
    busy.clear();
    planners.clear();
  }

  return {
    start,
    stop,
    resume,
    notifyChange,
    statusOf,
    forget,
    tick,
    startTimer,
    dispose,
  };
}
