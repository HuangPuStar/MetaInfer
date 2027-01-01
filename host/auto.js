import { reportFault } from './observability/faults.js';
/**
 * M4 auto mode: periodically drives manual Step cycles while the project is in
 * auto mode, with budgets, idle/error breakers, and a `waiting` state for the
 * human-confirmation mode (waiting proposals never block running nodes).
 */
import { randomUUID } from 'node:crypto';
import { LabError } from './git-engine.js';
import { CAPPED_DRAIN_PAUSE_REASONS, registerAutoBootId, revokeAutoGeneration, unregisterAutoBootId } from './dispatch/project-request.js';
import { autonomyOptions, buildGoalScope, restoreAutonomy, hasUnsettledOwner, hasUncheckedGoalCandidate, checkedGoalMarkers, nodeGoalMarker, createAutonomyDriver } from './autonomy.js';
import { isDeferredNode, isNonBlockingSuccessor, runnableQueue, runnableSummary } from './kernel/runnable.js';
import { isLaunchFailureHold } from './reconcile.js';
import { createLowWaterPlanner, planningConfigOf } from './dispatch/low-water.js';
import { isDeviceWait } from './dispatch/host-admission.js';
import { isEmptyPollCycle, roleTimeoutMs } from './orchestrator.js';
import { branchEventKey } from './experts/hierarchy.js';
import { anyFits, capacityOf, nodeFits } from './kernel/capacity.js';
import { archiveStaleDeferredOverflow, archiveConfigDriftedProposals, sweepExpiredGovernanceGates } from './experts/autonomous-hygiene.js';
import { autoPruneTerminalCaches, autoPruneTerminalArtifacts } from './lab/disk-safety.js';
import { ABNORMAL_AUTONOMOUS_PAUSE_REASONS, buildAutonomousPostmortem } from './lab/auto-postmortem.js';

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
  return /(stream disconnected|disconnected before completion|os error 110|econnreset|econnrefused|etimedout|epipe|socket hang up|fetch failed|timed out|run exceeded|deadline exceeded|rate[_ ]?limit|too many requests|429|500|502|503|504|bad gateway|overloaded|temporarily unavailable|malformed|invalid json|unexpected end of json|without a valid structured result)/i.test(text);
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

/** Short-lived RPM/TPM rate limits should backoff briefly instead of freezing until midnight. */
const TRANSIENT_LEAD_FORMAT_CODES = new Set(['missing_structured_output', 'invalid_json']);

function isNonCountedPersistedCycle(cycle) {
  return Boolean(cycle && (cycle.emptyPoll === true || cycle.budgetCounted === false));
}

function rateLimitFailureOf(code, text) {
  if (quotaFailureOf(code, text)) return false;
  const c = String(code ?? '');
  if (c === 'rate_limited' || c === 'provider_rate_limited') return true;
  return /(rate[_ ]?limit|too many requests|\b429\b|requests per minute|tokens per minute)/i.test(String(text ?? ''));
}

export const MAX_TRANSIENT_TRANSPORT_RETRIES = 10;
export const DEFAULT_AUTONOMOUS_MAX_WAIT_MS = 30 * 60_000;
const AUTO_CACHE_PRUNE_INTERVAL_MS = 10 * 60_000;

/**
 * Transient upstream/network transport failures (DNS hiccups, SSE disconnects,
 * TCP ETIMEDOUT, 502/503/504) should use dedicated exponential backoff instead
 * of tripping `MAX_REVIEW_ERRORS = 3` in 45s.
 */
export function transientTransportFailureOf(code, text) {
  if (quotaFailureOf(code, text) || rateLimitFailureOf(code, text)) return false;
  const c = String(code ?? '').toLowerCase();
  if (['stream_interrupted', 'upstream_timeout_unknown', 'etimedout', 'econnreset', 'econnrefused', 'enotfound', 'eai_again', 'epipe', 'fetch_failed', 'run_timeout'].includes(c)) {
    return true;
  }
  return /(stream[_ ]?interrupted|upstream_timeout_unknown|stream disconnected|disconnected before completion|os error 110|\beconnreset\b|\beconnrefused\b|\betimedout\b|\beai_again\b|\benotfound\b|\bepipe\b|socket hang up|fetch failed|bad gateway|temporarily unavailable|\b50[234]\b)/i.test(String(text ?? ''));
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
  const list = (Array.isArray(nodes) ? nodes : []).filter((node) => node && !node.archivedAt && node.kind !== 'gpu_job');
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
      .filter((child) => child.id !== parent.id && child.status !== 'cancelled' && !child.archivedAt && isDeferredNode(child))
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
  // nodes permanently freeze the advisor's maxNodes budget. On-demand `gpu_job`
  // child nodes are execution sub-runs and do not consume experiment `maxNodes`.
  return nodes.filter((node) => !node.archivedAt && node.kind !== 'gpu_job' && !isDeferredNode(node)).length;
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
export function createAutoController({ store, kernel, orchestrator, cluster, runtime = null, notifier = null, deliverBest = null, dispatchOnce = null, intervalMs = 2000 }) {
  const states = new Map();
  const busy = new Map(); // projectId -> { token, promise }
  const planners = new Map();
  let timer = null;
  const controllerBootId = randomUUID();
  registerAutoBootId(controllerBootId);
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

  function isAutonomous(state) {
    return state?.strategy === 'autonomous' && state?.autonomy != null;
  }

  function stateOf(projectId) {
    const project = store.getProject(projectId);
    let state = states.get(projectId);
    if (!state) {
      // O6: streak counters and the last pause survive a Host restart. The
      // driver still comes back paused (a restart must not silently resume
      // work), but the audit counters are not reset to zero.
      const persisted = project?.autoState && typeof project.autoState === 'object' ? project.autoState : {};
      const restoredAutonomy = project ? restoreAutonomy(project) : null;
      const strategy = restoredAutonomy ? 'autonomous' : 'standard';
      const recoverableRestart = persisted.status === 'running'
        || (persisted.status === 'waiting' && ['capacityFull', 'awaitingGpu', 'quota_backoff'].includes(persisted.pauseReason))
        || (persisted.status === 'paused' && persisted.pauseReason === 'quota_backoff'
          && Number.isFinite(persisted.resumeAt) && persisted.resumeAt > 0);
      state = {
        status: project?.mode === 'auto' ? 'paused' : 'off',
        strategy,
        autonomy: restoredAutonomy,
        pauseReason: project?.mode === 'auto' ? (persisted.pauseReason ?? 'hostRestarted') : null,
        pauseNote: typeof persisted.pauseNote === 'string' ? persisted.pauseNote : null,
        startedAt: Number.isFinite(persisted.startedAt) ? persisted.startedAt : null,
        cycles: Number.isFinite(persisted.cycles) ? persisted.cycles : 0,
        cyclesTotal: Number.isFinite(persisted.cyclesTotal) ? persisted.cyclesTotal : (Number.isFinite(persisted.cycles) ? persisted.cycles : 0),
        firstStartedAt: Number.isFinite(persisted.firstStartedAt) ? persisted.firstStartedAt : null,
        activeWallMs: Number.isFinite(persisted.activeWallMs) ? persisted.activeWallMs : 0,
        windowActiveWallMs: Number.isFinite(persisted.windowActiveWallMs) ? persisted.windowActiveWallMs : 0,
        windowWallTracked: persisted.windowWallTracked === true
          || Number.isFinite(persisted.segmentStartedAt)
          || (Number.isFinite(persisted.windowActiveWallMs) && persisted.windowActiveWallMs > 0),
        segmentStartedAt: null,
        lastDispatchAt: Number.isFinite(persisted.lastDispatchAt) ? persisted.lastDispatchAt : 0,
        lastWaitingAt: Number.isFinite(persisted.lastWaitingAt) ? persisted.lastWaitingAt : 0,
        waitingSince: Number.isFinite(persisted.waitingSince) ? persisted.waitingSince : 0,
        deviceWaitSince: 0,
        lastCachePruneAt: 0,
        transportFailureStreak: Number.isFinite(persisted.transportFailureStreak) ? persisted.transportFailureStreak : 0,
        postmortem: persisted.postmortem && typeof persisted.postmortem === 'object' ? persisted.postmortem : null,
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
          cycle.autoGeneration === state.startedAt
          && Number.isFinite(cycle.endedAt)
          && cycle.endedAt > state.lastCycleAt
          && !isNonCountedPersistedCycle(cycle));
        const missing = Math.max(0, finished.length - (state.lastCycleAt ? 0 : state.cycles));
        state.cycles += missing;
        state.cyclesTotal += missing;
        for (const cycle of finished) state.lastCycleAt = Math.max(state.lastCycleAt, cycle.endedAt);
      }
      // Bank any pre-restart active segment up to the latest persisted timestamp
      // (never current wall clock after downtime) and leave segmentStartedAt cleared
      // because the driver restores as paused/off.
      if (persisted.status === 'running' && Number.isFinite(persisted.segmentStartedAt) && persisted.segmentStartedAt > 0) {
        const preRestartEnd = Math.max(
          Number(state.lastCycleAt) || 0,
          Number(persisted.lastDispatchAt) || 0,
          Number(persisted.lastLeadFailureAt) || 0,
          Number(persisted.lastPauseAt) || 0,
          Number(persisted.lastWaitingAt) || 0,
          Number(persisted.savedAt) || 0,
        );
        if (preRestartEnd > persisted.segmentStartedAt) {
          const delta = preRestartEnd - persisted.segmentStartedAt;
          state.activeWallMs += delta;
          state.windowActiveWallMs += delta;
        }
        state.windowWallTracked = true;
      }
      state.segmentStartedAt = null;
      state.bootId = null;
      state.cappedDrainBootId = null;
      state.restartedBeforeResume = project?.mode === 'auto';
      state.restartSourceStatus = persisted.status ?? null;
      state.restartSourcePauseReason = persisted.pauseReason ?? null;
      state.restartResumeCandidate = Boolean(
        project?.mode === 'auto' && restoredAutonomy && restoredAutonomy.resumeOnRestart === true && recoverableRestart,
      );
      // If a crash happened after recording auto/goal_reached (with goalPolicy=stop)
      // and before pause(goalReached) persisted, settle immediately as goalReached.
      if (project?.mode === 'auto' && restoredAutonomy && restoredAutonomy.goalReached === true && restoredAutonomy.goalPolicy === 'stop') {
        state.status = 'paused';
        state.pauseReason = 'goalReached';
        state.restartResumeCandidate = false;
        state.needsGoalReachedPersist = persisted.status !== 'paused' || persisted.pauseReason !== 'goalReached';
      }
      states.set(projectId, state);
    }
    return state;
  }

  function tokensUsed(projectId) {
    const project = store.getProject(projectId);
    const durable = Number(project?.counters?.tokensUsed) || 0;
    const nodes = store.listNodes(projectId);
    const runs = store.listRuns(projectId, 200);
    const sum = (items) => items.reduce((total, item) => total + (item.usage?.totalTokens ?? 0), 0);
    return Math.max(durable, sum(nodes) + sum(runs));
  }

  function costUsed(projectId) {
    const project = store.getProject(projectId);
    const durable = Number(project?.counters?.costUsd) || 0;
    const nodes = store.listNodes(projectId);
    const runs = store.listRuns(projectId, 200);
    const sum = nodes.reduce((total, node) => total + (node.costUsd ?? 0), 0)
      + runs.reduce((total, run) => total + (run.costUsd ?? 0), 0);
    return Math.round(Math.max(durable, sum) * 1e6) / 1e6;
  }

  function activeSegmentStart(state) {
    if (Number.isFinite(state?.segmentStartedAt) && state.segmentStartedAt > 0) return state.segmentStartedAt;
    if (state?.windowWallTracked !== true && Number.isFinite(state?.startedAt) && state.startedAt > 1_000_000_000_000) return state.startedAt;
    return null;
  }

  function bankActiveSegment(state, now = Date.now()) {
    const segStart = activeSegmentStart(state);
    if (state?.status === 'running' && segStart !== null) {
      const delta = Math.max(0, now - segStart);
      state.activeWallMs = (Number.isFinite(state.activeWallMs) ? state.activeWallMs : 0) + delta;
      state.windowActiveWallMs = (Number.isFinite(state.windowActiveWallMs) ? state.windowActiveWallMs : 0) + delta;
      state.windowWallTracked = true;
    }
    state.segmentStartedAt = null;
  }

  function currentActiveWallMs(state, now = Date.now()) {
    const prior = Number.isFinite(state?.activeWallMs) ? state.activeWallMs : 0;
    const segStart = activeSegmentStart(state);
    if (state?.status === 'running' && segStart !== null) {
      return prior + Math.max(0, now - segStart);
    }
    return prior;
  }

  function currentWindowWallMs(state, now = Date.now()) {
    const hasTrackedWindow = state?.windowWallTracked === true
      || Number.isFinite(state?.segmentStartedAt)
      || (Number.isFinite(state?.windowActiveWallMs) && state.windowActiveWallMs > 0);
    if (hasTrackedWindow) {
      const prior = Number.isFinite(state?.windowActiveWallMs) ? state.windowActiveWallMs : 0;
      const segStart = activeSegmentStart(state);
      if (state?.status === 'running' && segStart !== null) {
        return prior + Math.max(0, now - segStart);
      }
      return prior;
    }
    return state?.startedAt ? Math.max(0, now - state.startedAt) : 0;
  }

  function hardBudgetPauseReason(project, state) {
    const auto = project.config.auto ?? {};
    if (state.startedAt && currentWindowWallMs(state) >= (auto.maxWallClockMs ?? 72 * 60 * 60 * 1000)) return 'maxWallClock';
    if (auto.maxTotalWallClockMs > 0 && currentActiveWallMs(state) >= auto.maxTotalWallClockMs) return 'maxTotalWallClock';
    if (auto.maxTokens > 0 && tokensUsed(project.id) >= auto.maxTokens) return 'maxTokens';
    if (auto.maxCostUsd > 0 && costUsed(project.id) >= auto.maxCostUsd) return 'maxCost';
    return null;
  }

  function budgetPauseReason(project, state) {
    const auto = project.config.auto ?? {};
    if (state.cycles >= (auto.maxCycles ?? 50)) return 'maxCycles';
    return hardBudgetPauseReason(project, state);
  }

  async function advancePhaseIfAllowed(project, state, current) {
    if (!isAutonomous(state)) return 'exhausted';
    const hard = hardBudgetPauseReason(project, state);
    if (hard) {
      await pause(project.id, hard);
      return 'paused';
    }
    const autonomy = state.autonomy;
    const extraPhases = Number.isSafeInteger(autonomy.extraPhases) ? autonomy.extraPhases : 0;
    const currentPhase = Number.isSafeInteger(autonomy.phase) ? autonomy.phase : 1;
    if (currentPhase > extraPhases) return 'exhausted';
    autonomy.phase = currentPhase + 1;
    state.cycles = 0;
    state.idleStreak = 0;
    autonomy.lastAction = `自动进入第 ${autonomy.phase}/${extraPhases + 1} 规划阶段`;
    await saveEvent(store.getProject(project.id), 'auto/phase_started', {
      phase: autonomy.phase,
      totalPhases: extraPhases + 1,
      cyclesTotal: state.cyclesTotal ?? 0,
      at: Date.now(),
    });
    return current() ? 'advanced' : 'paused';
  }

  function statusOf(projectId) {
    const project = store.getProject(projectId);
    const state = stateOf(projectId);
    const auto = project?.config?.auto ?? {};
    const effectiveStatus = state.probingWaitingReason ? 'waiting' : state.status;
    const effectivePauseReason = state.probingWaitingReason ?? state.pauseReason;
    return {
      status: effectiveStatus,
      strategy: state.strategy ?? 'standard',
      autonomy: state.autonomy ? structuredClone(state.autonomy) : null,
      pauseReason: effectivePauseReason,
      pauseNote: state.pauseNote ?? null,
      startedAt: state.startedAt,
      cycles: state.cycles,
      cyclesTotal: state.cyclesTotal ?? 0,
      firstStartedAt: state.firstStartedAt ?? null,
      activeWallMs: currentActiveWallMs(state),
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
      transportFailureStreak: state.transportFailureStreak ?? 0,
      lastThrottle: state.lastThrottle ?? null,
      postmortem: state.postmortem ?? null,
      resumeAt: state.resumeAt ?? 0,
      quotaResumeAt: state.quotaResumeAt ?? 0,
      quotaRemaining: state.quotaRemaining ?? null,
      quotaLimit: state.quotaLimit ?? null,
      tokensUsed: tokensUsed(projectId),
      costUsed: costUsed(projectId),
      limits: {
        maxCycles: auto.maxCycles ?? 50,
        maxWallClockMs: auto.maxWallClockMs ?? 72 * 60 * 60 * 1000,
        maxTotalWallClockMs: auto.maxTotalWallClockMs ?? 0,
        hardWallClockStop: auto.hardWallClockStop !== false,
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
    const persistedStatus = state.probingWaitingReason ? 'waiting' : state.status;
    const persistedPauseReason = state.probingWaitingReason ?? state.pauseReason;
    const result = await kernel.executor.commit(project.id, {
      actor: { kind: 'system', id: 'auto' },
      causeId: `${type}:${project.id}`,
      mutations: [
        { op: 'event.record', type, data },
        // O6: the event is the audit trail; autoState is the restart read model.
        { op: 'project.update', set: { ...(typeof project.mode === 'string' && project.mode !== '' ? { mode: project.mode } : {}), autoState: {
          status: persistedStatus,
          strategy: state.strategy ?? 'standard',
          autonomy: state.autonomy ? structuredClone(state.autonomy) : null,
          pauseReason: persistedPauseReason,
          pauseNote: state.pauseNote ?? null,
          bootId: (persistedStatus === 'running' || persistedStatus === 'waiting') ? (state.bootId ?? controllerBootId) : null,
          startedAt: state.startedAt,
          cycles: state.cycles,
          cyclesTotal: state.cyclesTotal ?? 0,
          firstStartedAt: state.firstStartedAt ?? null,
          activeWallMs: Number.isFinite(state.activeWallMs) ? state.activeWallMs : 0,
          windowActiveWallMs: Number.isFinite(state.windowActiveWallMs) ? state.windowActiveWallMs : 0,
          windowWallTracked: state.windowWallTracked === true,
          segmentStartedAt: Number.isFinite(state.segmentStartedAt) ? state.segmentStartedAt : null,
          lastDispatchAt: Number.isFinite(state.lastDispatchAt) ? state.lastDispatchAt : 0,
          lastWaitingAt: Number.isFinite(state.lastWaitingAt) ? state.lastWaitingAt : 0,
          waitingSince: Number.isFinite(state.waitingSince) ? state.waitingSince : 0,
          savedAt: Date.now(),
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
          transportFailureStreak: state.transportFailureStreak ?? 0,
          lastThrottle: state.lastThrottle ?? null,
          postmortem: state.postmortem ?? null,
          resumeAt: state.resumeAt ?? 0,
          quotaResumeAt: state.quotaResumeAt ?? 0,
          quotaRemaining: state.quotaRemaining ?? null,
          quotaLimit: state.quotaLimit ?? null,
          cappedDrainBootId: persistedStatus === 'paused' && CAPPED_DRAIN_PAUSE_REASONS.has(persistedPauseReason) && !state.restartedBeforeResume
            ? (state.cappedDrainBootId ?? null)
            : null,
        } } },
      ],
    });
    if (result.ok !== true) throw new LabError(result.code ?? 'commit_failed', result.message ?? 'auto event commit failed', 500);
    for (const listener of autoEventListeners) {
      Promise.resolve()
        .then(() => listener({ projectId: project.id, type, data, status: statusOf(project.id) }))
        .catch((fault) => reportFault('auto.eventListener', fault));
    }
  }

  async function pause(projectId, reason, detail = null) {
    const state = stateOf(projectId);
    if (state.status === 'paused' && state.pauseReason === reason) return;
    const now = Date.now();
    bankActiveSegment(state, now);
    state.status = 'paused';
    state.pauseReason = reason;
    state.pauseNote = typeof detail?.note === 'string' && detail.note.trim() ? detail.note.trim().slice(0, 3000) : null;
    state.bootId = null;
    state.restartResumeCandidate = false;
    state.cappedDrainBootId = CAPPED_DRAIN_PAUSE_REASONS.has(reason) && !state.restartedBeforeResume
      ? controllerBootId
      : null;
    if (CAPPED_DRAIN_PAUSE_REASONS.has(reason)) state.lastCappedDrainAt = 0;
    state.pauseCounts[reason] = (state.pauseCounts[reason] ?? 0) + 1;
    state.lastPauseAt = now;
    state.needsRunningSync = false;
    state.probingWaitingReason = null;
    state.resumedFromWaitingReason = null;
    state.waitingSince = 0;
    state.deviceWaitSince = 0;
    state.blockedBy = Array.isArray(detail?.blockedBy) ? detail.blockedBy.slice(0, MAX_DEADLOCK_BLOCKERS) : [];
    if (reason === 'deadlock' && detail?.message) state.lastPlanSkip = detail.message;
    const project = store.getProject(projectId);
    let postmortem = null;
    if (project && isAutonomous(state) && ABNORMAL_AUTONOMOUS_PAUSE_REASONS.has(reason)) {
      try {
        postmortem = buildAutonomousPostmortem({
          project,
          state,
          reason,
          note: detail?.note ?? state.lastPlanSkip ?? '',
          nodes: store.listNodes(projectId),
          runs: typeof store.listRuns === 'function' ? store.listRuns(projectId) : [],
          remoteOrphans: runtime?.remoteOrphanStatus?.(projectId) ?? null,
          now,
        });
        state.postmortem = postmortem;
      } catch (fault) {
        reportFault('auto.postmortem', fault);
      }
    } else if (reason === 'goalReached' || reason === 'goalPlateau') {
      state.postmortem = null;
    }
    if (project) await saveEvent(project, 'auto/paused', {
      reason,
      ...(reason === 'needUserDecision' ? { note: detail?.note ?? '' } : {}),
      ...(['goalReached', 'goalInfeasible', 'goalPlateau', 'waitTimeout', 'recoveryExhausted', 'recoveryBlocked', 'errors'].includes(reason) && detail?.note ? { note: detail.note } : {}),
      ...(reason === 'maxNodes' && detail?.meta ? detail.meta : {}),
      ...(state.blockedBy.length > 0 ? { blockedBy: state.blockedBy } : {}),
    });
    if (project && postmortem) {
      await saveEvent(store.getProject(projectId) ?? project, 'auto/postmortem', postmortem)
        .catch((fault) => reportFault('auto.postmortem:save', fault));
    }
    if (project && (reason === 'maxWallClock' || reason === 'maxTotalWallClock')
      && project.config?.auto?.hardWallClockStop !== false && runtime) {
      const runningNodes = store.listNodes(projectId).filter((n) => n.kind !== 'gpu_job' && n.status === 'running');
      for (const node of runningNodes) {
        const stopFn = typeof runtime.terminate === 'function'
          ? () => runtime.terminate(projectId, node.id, 'timeout', {
            code: 'project_wall_clock_exceeded',
            message: `Project wall-clock budget (${reason}) reached; terminating running node cleanly.`,
          })
          : typeof runtime.cancel === 'function'
            ? () => runtime.cancel(projectId, node.id, { reason: `project wall-clock budget (${reason}) reached` })
            : null;
        if (stopFn) {
          Promise.resolve().then(stopFn).catch((fault) => reportFault('auto.hardWallClockStop', fault));
        }
      }
    }
    if (project && reason === 'goalReached' && isAutonomous(state)
      && state.autonomy?.goalPolicy === 'stop' && runtime) {
      const bestId = state.autonomy?.bestNodeId ?? null;
      const leftoverRunning = store.listNodes(projectId)
        .filter((n) => n.kind !== 'gpu_job' && n.status === 'running' && n.id !== bestId);
      for (const node of leftoverRunning) {
        const stopFn = typeof runtime.cancel === 'function'
          ? () => runtime.cancel(projectId, node.id, { reason: 'Goal reached (goalPolicy=stop); cancelling superseded parallel node.' })
          : typeof runtime.terminate === 'function'
            ? () => runtime.terminate(projectId, node.id, 'cancel', {
              code: 'goal_reached_stop',
              message: 'Goal reached (goalPolicy=stop); cancelling superseded parallel node.',
            })
            : null;
        if (stopFn) {
          Promise.resolve().then(stopFn).catch((fault) => reportFault('auto.goalReachedStop', fault));
        }
      }
    }
    if (project && project.config?.auto?.autoDeliverBest === true && typeof deliverBest === 'function'
      && ['maxWallClock', 'maxTotalWallClock', 'maxCycles', 'noProgress', 'goalReached', 'goalPlateau'].includes(reason)) {
      const expectedAutoGeneration = state.startedAt ?? 0;
      const requireVerifiedGoal = reason === 'goalReached'
        || (isAutonomous(state) && state.autonomy?.goalReached === true);
      const runDeliveryWithBranchFallback = async (baseOptions) => {
        if (states.get(projectId) !== state || state.status !== 'paused' || state.pauseReason !== reason) return;
        const shouldFallbackToBranch = (err, outcome) => {
          if (outcome && outcome.skipped === true && outcome.appliedToMain !== true) return true;
          const code = String(err?.code ?? '');
          const msg = String(err?.message ?? '');
          if (['no_deliverable_node', 'deliver_unverified_goal', 'deliver_goal_mismatch', 'deliver_commit_mismatch', 'deliver_node_ineligible', 'deliver_auto_cancelled', 'auto_stopped'].includes(code)) {
            return false;
          }
          return /(conflict|dirty|uncommitted|ignored|cannot apply|worktree|merge failed)/i.test(`${code} ${msg}`);
        };
        let primaryErr = null;
        let outcome = null;
        try {
          outcome = await deliverBest(projectId, { ...baseOptions, applyToWorkdir: true });
        } catch (err) {
          primaryErr = err;
        }
        if (!primaryErr && !(outcome?.skipped === true && outcome?.appliedToMain !== true)) {
          return outcome;
        }
        if (!shouldFallbackToBranch(primaryErr, outcome)) {
          if (primaryErr) throw primaryErr;
          return outcome;
        }
        if (states.get(projectId) !== state || state.status !== 'paused' || state.pauseReason !== reason) return;
        const fallback = await deliverBest(projectId, { ...baseOptions, applyToWorkdir: false });
        const freshProject = store.getProject(projectId);
        if (freshProject) {
          await saveEvent(freshProject, 'auto/delivery_fallback_branch', {
            reason,
            nodeId: fallback?.nodeId ?? baseOptions.nodeId ?? null,
            deliveryBranch: fallback?.deliveryBranch ?? null,
            primaryWarning: outcome?.warning ?? primaryErr?.message ?? 'main branch conflict or dirty workdir',
          }).catch((fault) => reportFault('auto.delivery_fallback_branch', fault));
        }
        return fallback;
      };
      if (requireVerifiedGoal) {
        const nodeId = state.autonomy?.bestNodeId ?? null;
        const expectedHeadCommit = state.autonomy?.bestHeadCommit ?? null;
        const expectedGoal = state.autonomy?.bestGoal ?? null;
        if (!nodeId || !expectedHeadCommit) {
          reportFault(
            'auto.autoDeliverBest',
            new LabError('deliver_unverified_goal', 'Missing verified goal node/commit binding; refusing heuristic fallback delivery.', 409),
          );
        } else {
          Promise.resolve()
            .then(() => runDeliveryWithBranchFallback({
              nodeId,
              expectedHeadCommit,
              expectedGoal,
              requireVerifiedGoal: true,
              autoDelivery: true,
              expectedAutoGeneration,
              expectedPauseReason: reason,
            }))
            .catch((fault) => {
              if (!['no_deliverable_node', 'deliver_unverified_goal', 'deliver_goal_mismatch', 'deliver_commit_mismatch', 'deliver_node_ineligible', 'deliver_auto_cancelled'].includes(fault?.code)) {
                reportFault('auto.autoDeliverBest', fault);
              }
            });
        }
      } else {
        Promise.resolve()
          .then(() => runDeliveryWithBranchFallback({
            autoDelivery: true,
            expectedAutoGeneration,
            expectedPauseReason: reason,
          }))
          .catch((fault) => {
            if (!['no_deliverable_node', 'deliver_auto_cancelled'].includes(fault?.code)) {
              reportFault('auto.autoDeliverBest', fault);
            }
          });
      }
    }
    if (project && notifier?.notify) {
      notifier.notify(project, 'auto/paused', {
        reason,
        note: postmortem?.briefText || detail?.note || state.lastPlanSkip || '',
        activeWallMs: state.activeWallMs ?? 0,
      });
    }
  }

  async function checkBudgetOrAdvancePhase(projectId, state, current) {
    const project = store.getProject(projectId);
    if (!project || !current()) return 'paused';
    const hard = hardBudgetPauseReason(project, state);
    if (hard) {
      await pause(projectId, hard);
      return 'paused';
    }
    const maxCycles = project.config?.auto?.maxCycles ?? 50;
    if (state.cycles >= maxCycles) {
      const phaseOutcome = await advancePhaseIfAllowed(project, state, current);
      if (phaseOutcome === 'paused') return 'paused';
      if (phaseOutcome === 'exhausted') {
        await pause(projectId, 'maxCycles');
        return 'paused';
      }
      if (!current()) return 'paused';
    }
    return null;
  }

  async function handleProviderBackoff(projectId, state, error, current) {
    if (!current()) return true;
    const code = typeof error?.code === 'string' ? error.code : null;
    const message = error instanceof Error ? error.message : String(error ?? '');
    const now = Date.now();
    if (quotaFailureOf(code, message)) {
      const resumeAt = nextLocalMidnight(now);
      state.resumeAt = resumeAt;
      state.quotaResumeAt = resumeAt;
      state.lastThrottle = {
        kind: 'quota',
        code: code || 'provider_quota_exhausted',
        quota: null,
        at: now,
        resumeAt,
        skipReason: `provider quota exhausted; resume after ${new Date(resumeAt).toISOString()}`,
      };
      state.lastPlanSkip = state.lastThrottle.skipReason;
      if (state.autonomy) state.autonomy.lastAction = state.lastThrottle.skipReason;
      await pause(projectId, 'quota_backoff');
      return true;
    }
    if (code === 'quota_exceeded') {
      const resumeAt = throttleResumeAt({ quota: error?.quota ?? null }, now);
      state.throttledStreak = (state.throttledStreak ?? 0) + 1;
      state.resumeAt = resumeAt;
      state.quotaResumeAt = resumeAt;
      state.lastThrottle = {
        kind: 'child_votes',
        code: 'quota_exceeded',
        quota: error?.quota ?? null,
        at: now,
        resumeAt,
        skipReason: throttleText({ code: 'quota_exceeded', quota: error?.quota ?? null }, resumeAt, now),
      };
      state.lastPlanSkip = state.lastThrottle.skipReason;
      if (state.autonomy) state.autonomy.lastAction = state.lastThrottle.skipReason;
      if (resumeAt - now > QUOTA_BACKOFF_THRESHOLD_MS) {
        await pause(projectId, 'quota_backoff');
      } else if (isAutonomous(state)) {
        await saveEvent(store.getProject(projectId), 'auto/recovery_backoff', {
          retryAt: resumeAt,
          code: 'quota_exceeded',
          kind: 'quota_exceeded',
        });
      }
      return true;
    }
    if (rateLimitFailureOf(code, message)) {
      const streak = (state.throttledStreak ?? 0) + 1;
      state.throttledStreak = streak;
      const waitMs = Math.min(300_000, 30_000 * 2 ** Math.min(streak - 1, 4));
      const resumeAt = now + waitMs;
      state.resumeAt = resumeAt;
      state.quotaResumeAt = resumeAt;
      state.lastThrottle = {
        kind: 'rate_limit',
        code: code || 'provider_rate_limited',
        quota: null,
        at: now,
        resumeAt,
        skipReason: `rate limited; backing off ${Math.round(waitMs / 1000)}s`,
      };
      state.lastPlanSkip = state.lastThrottle.skipReason;
      if (state.autonomy) state.autonomy.lastAction = state.lastThrottle.skipReason;
      if (isAutonomous(state)) {
        await saveEvent(store.getProject(projectId), 'auto/recovery_backoff', {
          retryAt: resumeAt,
          code: code || 'provider_rate_limited',
          kind: 'rate_limit',
        });
      }
      return true;
    }
    if (error?.unsettledBilling !== true && transientTransportFailureOf(code, message)) {
      const maxRetries = Number.isSafeInteger(store.getProject(projectId)?.config?.auto?.maxTransientTransportRetries)
        ? store.getProject(projectId).config.auto.maxTransientTransportRetries
        : MAX_TRANSIENT_TRANSPORT_RETRIES;
      const streak = (state.transportFailureStreak ?? 0) + 1;
      if (streak <= maxRetries) {
        state.transportFailureStreak = streak;
        const waitMs = Math.min(300_000, 30_000 * 2 ** Math.min(streak - 1, 4));
        const resumeAt = now + waitMs;
        state.resumeAt = resumeAt;
        state.quotaResumeAt = resumeAt;
        state.lastThrottle = {
          kind: 'transport',
          code: code || 'upstream_transport_error',
          quota: null,
          at: now,
          resumeAt,
          skipReason: `transient network/upstream error (${streak}/${maxRetries}); backing off ${Math.round(waitMs / 1000)}s`,
        };
        state.lastPlanSkip = state.lastThrottle.skipReason;
        if (state.autonomy) state.autonomy.lastAction = state.lastThrottle.skipReason;
        if (isAutonomous(state)) {
          await saveEvent(store.getProject(projectId), 'auto/recovery_backoff', {
            retryAt: resumeAt,
            code: code || 'upstream_transport_error',
            kind: 'transport',
            streak,
            maxRetries,
          });
        }
        return true;
      }
    }
    return false;
  }

  function reviewTimeoutMs(project, state) {
    const autoCfg = project?.config?.auto ?? {};
    const recoveryMs = roleTimeoutMs(project, 'recovery');
    const cycleCap = Number.isFinite(Number(autoCfg.cycleTimeoutMs)) && Number(autoCfg.cycleTimeoutMs) > 0
      ? Number(autoCfg.cycleTimeoutMs)
      : Math.max(10 * 60_000, recoveryMs);
    const maxWall = Number(autoCfg.maxWallClockMs ?? 72 * 60 * 60 * 1000);
    const remainingWindow = Number.isFinite(maxWall) && maxWall > 0
      ? Math.max(1_000, maxWall - currentWindowWallMs(state))
      : Infinity;
    const maxTotal = Number(autoCfg.maxTotalWallClockMs ?? 0);
    const remainingTotal = Number.isFinite(maxTotal) && maxTotal > 0
      ? Math.max(1_000, maxTotal - currentActiveWallMs(state))
      : Infinity;
    return Math.max(1_000, Math.min(cycleCap, recoveryMs, remainingWindow, remainingTotal));
  }

  async function deferNodeForRecovery(projectId, nodeId, reason) {
    if (!kernel?.executor) return;
    await kernel.executor.commit(projectId, {
      actor: { kind: 'system', id: 'autonomous-recovery' },
      causeId: `defer-launch-failed:${nodeId}`,
      mutations: [{
        op: 'node.setPriority',
        nodeId,
        priority: { class: 'deferred', score: 0, by: 'auto', reason },
      }],
    });
  }

  const autoEventListeners = new Set();

  function onEvent(listener) {
    if (typeof listener !== 'function') return () => {};
    autoEventListeners.add(listener);
    return () => { autoEventListeners.delete(listener); };
  }

  function wallBudgetStatus(projectId, now = Date.now()) {
    const project = projectOf(projectId);
    const state = stateOf(projectId);
    return wallBudgetOf(project, state, now);
  }

  async function setWatchdogGuidance(projectId, { guidance = undefined, wrapUp = undefined, by = 'watchdog' } = {}) {
    const project = projectOf(projectId);
    if (!project) throw new LabError('project_not_found', `unknown project: ${projectId}`, 404);
    const state = stateOf(projectId);
    if (!state.autonomy) {
      throw new LabError('auto_not_autonomous', 'Watchdog guidance requires autonomous mode state on this project', 409);
    }
    const prev = state.autonomy.watchdogGuidance && typeof state.autonomy.watchdogGuidance === 'object'
      ? state.autonomy.watchdogGuidance
      : null;
    const nextText = guidance !== undefined
      ? String(guidance ?? '').trim().slice(0, 1500)
      : (prev?.text ?? '');
    const nextWrapUp = typeof wrapUp === 'boolean' ? wrapUp : (prev?.wrapUp === true);
    const now = Date.now();
    const nextGuidance = (nextText || nextWrapUp)
      ? {
          text: nextText,
          wrapUp: nextWrapUp,
          updatedAt: now,
          by: typeof by === 'string' && by.trim() ? by.trim().slice(0, 80) : 'watchdog',
        }
      : null;
    state.autonomy.watchdogGuidance = nextGuidance;
    if (nextText) {
      state.autonomy.lastDecision = nextText.slice(0, 500);
      state.autonomy.lastAction = nextWrapUp ? `[收尾] ${nextText.slice(0, 200)}` : nextText.slice(0, 200);
      state.autonomy.pendingDecisionFollowUp = {
        id: `wd-guidance:${state.startedAt ?? 0}:${now}`,
        generation: state.startedAt ?? 0,
        attempt: 0,
        at: now,
      };
      state.planSkipUntil = 0;
    }
    await saveEvent(project, 'auto/watchdog_guidance', {
      wrapUp: nextWrapUp,
      guidance: nextText,
      cleared: nextGuidance === null,
      by: nextGuidance?.by ?? by,
    });
    if (state.status === 'running' && nextText) {
      tickOne(projectId).catch((fault) => reportFault('auto.setWatchdogGuidance', fault));
    }
    return { ok: true, projectId, watchdogGuidance: nextGuidance, auto: statusOf(projectId) };
  }

  function wallBudgetOf(project, state, now = Date.now()) {
    const rawMax = project?.config?.auto?.maxWallClockMs;
    const configured = Number.isFinite(Number(rawMax)) && Number(rawMax) > 0;
    if (!configured) return { configured: false };
    const maxWallClockMs = Number(rawMax);
    const elapsedWallMs = currentWindowWallMs(state, now);
    const remainingWallMs = Math.max(0, maxWallClockMs - elapsedWallMs);
    const remainingRatio = maxWallClockMs > 0 ? Math.max(0, Math.min(1, remainingWallMs / maxWallClockMs)) : 0;
    return { configured: true, maxWallClockMs, elapsedWallMs, remainingWallMs, remainingRatio };
  }

  const autonomyDriver = createAutonomyDriver({
    store,
    orchestrator,
    runtime,
    saveEvent,
    pause,
    ensureBudget: checkBudgetOrAdvancePhase,
    handleProviderBackoff,
    reviewTimeoutMs,
    wallBudgetOf,
    deferNode: deferNodeForRecovery,
  });

  function autonomousMaxWaitMs(project) {
    const raw = project?.config?.auto?.maxWaitMs;
    if (raw === 0) return 0;
    return Number.isFinite(Number(raw)) && Number(raw) > 0 ? Number(raw) : DEFAULT_AUTONOMOUS_MAX_WAIT_MS;
  }

  async function maybeEscalateWaitTimeout(projectId, project, state, current, { reason, since, note }) {
    if (!isAutonomous(state) || !Number.isFinite(since) || since <= 0) return false;
    const waitCapMs = autonomousMaxWaitMs(project);
    const waitedMs = Date.now() - since;
    if (waitCapMs <= 0 || waitedMs < waitCapMs) return false;
    await saveEvent(store.getProject(projectId) ?? project, 'auto/wait_timeout', { reason, waitedMs, note })
      .catch((fault) => reportFault('auto.wait_timeout', fault));
    if (!current()) return true;
    await pause(projectId, 'waitTimeout', { note });
    return true;
  }

  async function waiting(projectId, reason) {
    const state = stateOf(projectId);
    if (state.status === 'waiting' && state.pauseReason === reason) return;
    const now = Date.now();
    if (state.probingWaitingReason === reason) {
      state.status = 'waiting';
      state.pauseReason = reason;
      state.cappedDrainBootId = null;
      state.lastWaitingAt = now;
      if (!Number.isFinite(state.waitingSince) || state.waitingSince <= 0) state.waitingSince = now;
      state.needsRunningSync = false;
      state.probingWaitingReason = null;
      state.resumedFromWaitingReason = null;
      return;
    }
    bankActiveSegment(state, now);
    state.status = 'waiting';
    state.pauseReason = reason;
    state.cappedDrainBootId = null;
    state.lastWaitingAt = now;
    state.waitingSince = now;
    state.needsRunningSync = false;
    state.probingWaitingReason = null;
    state.resumedFromWaitingReason = null;
    const project = store.getProject(projectId);
    let waitingPostmortem = null;
    if (project && reason === 'awaitingConfirmation' && isAutonomous(state)) {
      try {
        waitingPostmortem = buildAutonomousPostmortem({
          project,
          state,
          reason,
          note: '全权限自动遇到需人工拍板的提案（如高风险/活跃争议/人工锁或禁用合并策略），已保持等待。',
          nodes: store.listNodes(projectId),
          runs: typeof store.listRuns === 'function' ? store.listRuns(projectId) : [],
          remoteOrphans: runtime?.remoteOrphanStatus?.(projectId) ?? null,
          now,
        });
        state.postmortem = waitingPostmortem;
      } catch (fault) {
        reportFault('auto.postmortem:waiting', fault);
      }
    }
    if (project) await saveEvent(project, 'auto/waiting', { reason });
    if (project && waitingPostmortem) {
      await saveEvent(store.getProject(projectId) ?? project, 'auto/postmortem', waitingPostmortem)
        .catch((fault) => reportFault('auto.postmortem:waiting-save', fault));
    }
    if (project && reason === 'awaitingConfirmation' && notifier?.notify) {
      notifier.notify(project, 'auto/waiting', {
        reason,
        note: waitingPostmortem?.briefText || '有待审批的新实验提案，等待人工确认后继续执行。',
      });
    }
  }

  // Only an explicit start/resume from off or paused buys a new window.
  // Waiting (including human approval) and automatic retries stay in the old one.
  async function openWindow(projectId, action, options = {}) {
    const project = projectOf(projectId);
    const previous = stateOf(projectId);
    if (previous.stopping) {
      await previous.stopping;
      return openWindow(projectId, action, options);
    }
    if (action === 'auto_start') {
      const requested = options?.strategy;
      if (requested !== undefined && requested !== null && !['standard', 'autonomous'].includes(requested)) {
        throw new LabError('bad_request', 'strategy must be standard or autonomous', 400);
      }
      const targetStrategy = requested ?? 'standard';
      if (previous.status !== 'off' && targetStrategy !== (previous.strategy ?? 'standard')) {
        throw new LabError('auto_strategy_conflict', 'Stop the current auto mode before switching strategies.', 409);
      }
    }
    if (previous.status === 'running' || previous.status === 'waiting') {
      if (previous.opening) await previous.opening;
      return statusOf(projectId);
    }
    const resuming = action === 'auto_resume' && previous.status !== 'off';
    if (resuming && previous.pauseReason === 'maxNodes') {
      const liveNodes = store.listNodes(projectId);
      const maxNodes = project.config.maxNodes ?? 1024;
      const activeCount = newNodeCount(liveNodes);
      const hasExecutableWork = liveNodes.some((n) => n.kind !== 'gpu_job' && (n.status === 'running' || n.status === 'proposed'))
        || runnableQueue(liveNodes, Date.now()).length > 0;
      const hasPendingGoal = previous.strategy === 'autonomous'
        && previous.autonomy
        && hasUncheckedGoalCandidate(liveNodes, previous.autonomy);
      if (activeCount >= maxNodes && !hasExecutableWork && !hasPendingGoal) {
        throw new LabError(
          'max_nodes',
          `active experiment nodes (${activeCount}) reached config.maxNodes (${maxNodes}); raise maxNodes in Settings or archive unneeded nodes before resuming`,
          409,
        );
      }
    }
    const startedAt = Math.max(Date.now(), (previous.startedAt ?? 0) + 1);
    let strategy = 'standard';
    let autonomy = null;
    const resumedFromBlocked = previous.pauseReason === 'recoveryBlocked'
      || (action === 'auto_start' && (previous.pauseCounts?.recoveryBlocked ?? 0) > 0);
    const operatorResumedAfterBlocked = resumedFromBlocked
      ? {
          resumedAt: startedAt,
          priorBlockedAt: previous.lastPauseAt ?? null,
          priorReason: String(previous.pauseNote ?? previous.autonomy?.lastAction ?? '').slice(0, 300),
        }
      : null;
    if (action === 'auto_start') {
      if (options?.strategy === 'autonomous') {
        autonomy = {
          ...autonomyOptions(options?.autonomy ?? {}, project),
          goalScope: buildGoalScope(store.listNodes(projectId), project, startedAt),
          operatorResumedAfterBlocked,
        };
        strategy = 'autonomous';
      }
    } else if (resuming && previous.strategy === 'autonomous' && previous.autonomy) {
      // Explicit operator resume preserves autonomous tier and opens a fresh
      // recovery/phase quota window while carrying forward bestNodeId.
      // When resuming after `goalReached`, switch `stop` -> `optimize` and skip
      // the already-accepted bestNodeId in goalScope so resume explores beyond
      // the goal instead of re-scoring the same winner and pausing immediately.
      // For any other resume under the same goal, carry forward `checked` and
      // `goalCursor` so an already-verified node is not redundantly re-scored.
      const resumingFromGoalReached = previous.pauseReason === 'goalReached'
        && previous.autonomy.goalReached === true;
      const liveNodes = store.listNodes(projectId);
      const bestNode = resumingFromGoalReached && previous.autonomy.bestNodeId
        ? liveNodes.find((n) => n && n.id === previous.autonomy.bestNodeId)
        : null;
      const nextAutonomyInput = resumingFromGoalReached && previous.autonomy.goalPolicy === 'stop'
        ? { ...previous.autonomy, goalPolicy: 'optimize' }
        : previous.autonomy;
      const baseAutonomy = autonomyOptions(nextAutonomyInput, project);
      const sameGoal = baseAutonomy.goal === (previous.autonomy.goal ?? '');
      const preservedChecked = resumingFromGoalReached
        ? (bestNode ? nodeGoalMarker(bestNode) : (previous.autonomy.checked ?? null))
        : (sameGoal && previous.autonomy.checked ? previous.autonomy.checked : null);
      const excludeMarkers = sameGoal || resumingFromGoalReached
        ? [...new Set([
            ...(preservedChecked ? [preservedChecked] : []),
            ...checkedGoalMarkers(liveNodes, previous.autonomy),
          ])]
        : [];
      const preserveGoalReached = resumingFromGoalReached
        || (sameGoal && previous.autonomy.goalReached === true
          && Boolean(previous.autonomy.bestNodeId) && Boolean(previous.autonomy.bestHeadCommit));
      autonomy = {
        ...baseAutonomy,
        goalReached: preserveGoalReached,
        bestNodeId: previous.autonomy.bestNodeId ?? null,
        bestHeadCommit: previous.autonomy.bestHeadCommit ?? null,
        bestGoal: previous.autonomy.bestGoal ?? '',
        ...(preserveGoalReached ? {
          bestRunId: previous.autonomy.bestRunId ?? null,
          evidence: previous.autonomy.evidence ?? '',
        } : {}),
        ...(preservedChecked ? {
          checked: preservedChecked,
          goalCursor: previous.autonomy.goalCursor ?? null,
          lateWatchIds: Array.isArray(previous.autonomy.lateWatchIds) ? [...previous.autonomy.lateWatchIds] : [],
        } : {}),
        goalScope: buildGoalScope(
          liveNodes,
          project,
          startedAt,
          excludeMarkers.length > 0 ? { excludeMarkers } : undefined,
        ),
        operatorResumedAfterBlocked,
      };
      strategy = 'autonomous';
    }
    // startedAt is also the admission/retry generation. A fast stop/start can
    // share a millisecond, but must never revalidate a ticket from the last run.
    // Carry the audit ledger forward, not the old window's breakers, cooldowns
    // or diagnostics. cyclesTotal already includes the completed cycles.
    const state = {
      status: 'running',
      strategy,
      autonomy,
      pauseReason: null,
      pauseNote: null,
      bootId: controllerBootId,
      startedAt,
      cycles: 0, idleStreak: 0, errorStreak: 0, lastCycleAt: 0, lastPlanSkip: null,
      waitingSince: 0, deviceWaitSince: 0, lastCachePruneAt: 0, transportFailureStreak: 0, postmortem: null,
      cyclesTotal: previous.cyclesTotal,
      firstStartedAt: previous.firstStartedAt ?? previous.startedAt ?? startedAt,
      activeWallMs: Number.isFinite(previous.activeWallMs) ? previous.activeWallMs : 0,
      windowActiveWallMs: 0,
      windowWallTracked: true,
      segmentStartedAt: startedAt,
      cappedDrainBootId: null,
      restartedBeforeResume: false,
      restartResumeCandidate: false,
      restartSourceStatus: null,
      restartSourcePauseReason: null,
      pauseCounts: { ...previous.pauseCounts },
      dispatchStarted: previous.dispatchStarted ?? 0,
      windowRestarts: [...previous.windowRestarts, {
        at: startedAt, reason: resuming ? 'auto_resume' : 'auto_start', cyclesBeforeReset: previous.cycles,
      }].slice(-20),
    };
    states.set(projectId, state);
    const eventPayload = strategy === 'autonomous'
      ? {
          ...(resuming ? { fromReason: previous.pauseReason } : {}),
          at: startedAt,
          strategy: 'autonomous',
          autonomy: {
            goalPolicy: autonomy.goalPolicy,
            maxRecoveries: autonomy.maxRecoveries,
            extraPhases: autonomy.extraPhases,
            resumeOnRestart: autonomy.resumeOnRestart,
          },
        }
      : (resuming ? { fromReason: previous.pauseReason, at: startedAt } : { at: startedAt });
    state.opening = saveEvent({ ...project, mode: 'auto' }, resuming ? 'auto/resumed' : 'auto/started', eventPayload);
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

  function start(projectId, options = {}) {
    return openWindow(projectId, 'auto_start', options);
  }

  function resume(projectId) {
    return openWindow(projectId, 'auto_resume');
  }

  async function stop(projectId) {
    const project = projectOf(projectId);
    const state = stateOf(projectId);
    if (state.stopping) return state.stopping;
    const wasActive = state.status === 'running' || state.status === 'waiting';
    const previousGeneration = state.startedAt ?? project?.autoState?.startedAt ?? null;
    const priorStatus = state.status;
    // Immediately revoke the active generation before awaiting persistence so
    // in-flight admissions, retries, or GPU jobs cannot validate under it even
    // if the persistence commit fails with stale_basis.
    if (previousGeneration != null) revokeAutoGeneration(projectId, previousGeneration);
    bankActiveSegment(state, Date.now());
    state.status = 'off';
    state.pauseReason = null;
    state.pauseNote = null;
    state.bootId = null;
    state.cappedDrainBootId = null;
    state.needsRunningSync = false;
    state.probingWaitingReason = null;
    state.resumedFromWaitingReason = null;
    state.waitingSince = 0;
    state.deviceWaitSince = 0;
    state.restartedBeforeResume = false;
    state.restartResumeCandidate = false;
    state.stopPending = true;
    // The cancellation is project-wide. Always run orchestrator cancellation
    // even if persisting auto/stopped fails, and surface a retryable error so
    // callers know to retry persistence without reviving the old generation.
    state.stopping = (async () => {
      let persistError = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const latestProject = store.getProject(projectId) ?? project;
        try {
          await saveEvent({ ...latestProject, mode: 'manual' }, 'auto/stopped', {});
          persistError = null;
          break;
        } catch (error) {
          persistError = error;
          if (error?.code !== 'stale_basis') break;
        }
      }
      try {
        await orchestrator?.cancelProjectRuns?.(projectId);
      } catch (fault) {
        reportFault('auto.stop:466', fault);
        // Auto stop must still proceed if a run is already gone.
      }
      if (persistError) {
        state.status = priorStatus === 'running' || priorStatus === 'waiting' ? 'paused' : priorStatus;
        state.pauseReason = 'stop_persist_failed';
        state.pauseNote = `Failed to persist auto stop (${persistError?.code ?? 'commit_failed'}); active generation revoked and runs cancelled. Retry stop.`;
        state.stopPending = true;
        const wrapped = new LabError(
          persistError?.code ?? 'auto_stop_persist_failed',
          `Auto stop revoked active runs, but failed to persist manual mode (${persistError instanceof Error ? persistError.message : String(persistError)}). Please retry stop.`,
          persistError?.status ?? 409,
        );
        wrapped.retryable = true;
        wrapped.generationRevoked = true;
        throw wrapped;
      }
      state.stopPending = false;
      if (wasActive && notifier?.notify) {
        notifier.notify(project, 'auto/stopped', { activeWallMs: state.activeWallMs ?? 0 });
      }
      return statusOf(projectId);
    })();
    try {
      return await state.stopping;
    } finally {
      delete state.stopping;
    }
  }

  function wakeFromWaiting(state, now = Date.now(), { probe = false } = {}) {
    const priorReason = state.pauseReason ?? 'waiting';
    state.resumedFromWaitingReason = priorReason;
    state.probingWaitingReason = probe ? priorReason : null;
    state.status = 'running';
    state.pauseReason = null;
    state.pauseNote = null;
    state.bootId = controllerBootId;
    state.cappedDrainBootId = null;
    if (!probe) {
      state.segmentStartedAt = now;
      state.windowWallTracked = true;
      state.waitingSince = 0;
      state.deviceWaitSince = 0;
      state.postmortem = null;
    }
    state.needsRunningSync = true;
  }

  async function tryRestoreRestarted(projectId) {
    if (disposed) return false;
    const state = stateOf(projectId);
    if (!state.restartedBeforeResume || !state.restartResumeCandidate || state.status !== 'paused') return false;
    if (state.opening || state.stopping) return false;
    const project = store.getProject(projectId);
    if (!project || project.mode !== 'auto' || !isAutonomous(state) || state.autonomy.resumeOnRestart !== true) {
      state.restartResumeCandidate = false;
      return false;
    }
    const now = Date.now();
    if (state.restartSourceStatus === 'paused' && state.restartSourcePauseReason === 'quota_backoff') {
      const resumeAt = Number(state.resumeAt) || 0;
      if (resumeAt <= 0 || now < resumeAt) return false;
    }
    if (state.autonomy.goalReached === true && state.autonomy.goalPolicy === 'stop') {
      state.pauseReason = 'goalReached';
      state.restartResumeCandidate = false;
      return false;
    }
    const hard = hardBudgetPauseReason(project, state);
    if (hard) {
      state.pauseReason = hard;
      state.restartResumeCandidate = false;
      return false;
    }
    const maxCycles = project.config?.auto?.maxCycles ?? 50;
    const extraPhases = Number.isSafeInteger(state.autonomy.extraPhases) ? state.autonomy.extraPhases : 0;
    const currentPhase = Number.isSafeInteger(state.autonomy.phase) ? state.autonomy.phase : 1;
    const needsPhaseAdvanceOnRestore = state.cycles >= maxCycles;
    if (needsPhaseAdvanceOnRestore && currentPhase > extraPhases) {
      state.pauseReason = 'maxCycles';
      state.restartResumeCandidate = false;
      return false;
    }
    // Never auto-resume while any node still has unconfirmed cleanup or unsettled ownership.
    if (store.listNodes(projectId).some((node) => hasUnsettledOwner(node))) {
      return false;
    }
    const prior = {
      status: state.status,
      pauseReason: state.pauseReason,
      pauseNote: state.pauseNote,
      startedAt: state.startedAt,
      bootId: state.bootId,
      cycles: state.cycles,
      idleStreak: state.idleStreak,
      phase: currentPhase,
      segmentStartedAt: state.segmentStartedAt,
      windowWallTracked: state.windowWallTracked,
      restartedBeforeResume: state.restartedBeforeResume,
      restartResumeCandidate: state.restartResumeCandidate,
      resumeAt: state.resumeAt,
      quotaResumeAt: state.quotaResumeAt,
      lastAction: state.autonomy.lastAction,
    };
    // Mint a new generation so stale pre-restart tickets cannot validate, while
    // preserving cycles, activeWallMs, windowActiveWallMs, recoveries, and phase.
    const startedAt = Math.max(now, (state.startedAt ?? 0) + 1);
    state.status = 'running';
    state.pauseReason = null;
    state.pauseNote = null;
    state.startedAt = startedAt;
    state.bootId = controllerBootId;
    state.segmentStartedAt = now;
    state.windowWallTracked = true;
    state.cappedDrainBootId = null;
    state.restartedBeforeResume = false;
    state.restartResumeCandidate = false;
    if (needsPhaseAdvanceOnRestore) {
      state.autonomy.phase = currentPhase + 1;
      state.cycles = 0;
      state.idleStreak = 0;
    }
    if (state.restartSourcePauseReason === 'quota_backoff') {
      state.resumeAt = 0;
      state.quotaResumeAt = 0;
    }
    state.autonomy.lastAction = needsPhaseAdvanceOnRestore
      ? `Host 重启后已自动恢复并进入第 ${state.autonomy.phase}/${extraPhases + 1} 规划阶段`
      : 'Host 重启后已自动恢复全权限自动运行';
    state.opening = saveEvent({ ...project, mode: 'auto' }, 'auto/restart_resumed', {
      fromStatus: state.restartSourceStatus,
      fromReason: state.restartSourcePauseReason,
      at: now,
      phase: state.autonomy.phase ?? 1,
      recoveries: state.autonomy.recoveries ?? 0,
      ...(needsPhaseAdvanceOnRestore ? { phaseAdvanced: true } : {}),
    });
    try {
      await state.opening;
      if (needsPhaseAdvanceOnRestore && states.get(projectId) === state && state.status === 'running') {
        await saveEvent(store.getProject(projectId), 'auto/phase_started', {
          phase: state.autonomy.phase,
          totalPhases: extraPhases + 1,
          cyclesTotal: state.cyclesTotal ?? 0,
          at: now,
          onRestart: true,
        });
      }
    } catch (error) {
      if (states.get(projectId) === state && state.status === 'running') {
        state.status = prior.status;
        state.pauseReason = prior.pauseReason;
        state.pauseNote = prior.pauseNote;
        state.startedAt = prior.startedAt;
        state.bootId = prior.bootId;
        state.cycles = prior.cycles;
        state.idleStreak = prior.idleStreak;
        state.segmentStartedAt = prior.segmentStartedAt;
        state.windowWallTracked = prior.windowWallTracked;
        state.restartedBeforeResume = prior.restartedBeforeResume;
        state.restartResumeCandidate = prior.restartResumeCandidate;
        state.resumeAt = prior.resumeAt;
        state.quotaResumeAt = prior.quotaResumeAt;
        if (state.autonomy) {
          state.autonomy.phase = prior.phase;
          state.autonomy.lastAction = prior.lastAction;
        }
      }
      reportFault('auto.restart-resume', error);
      return false;
    } finally {
      delete state.opening;
    }
    if (states.get(projectId) === state && state.status === 'running') {
      await tickOne(projectId);
      return true;
    }
    if (error?.unsettledBilling !== true && transientTransportFailureOf(code, message)) {
      const maxRetries = Number.isSafeInteger(store.getProject(projectId)?.config?.auto?.maxTransientTransportRetries)
        ? store.getProject(projectId).config.auto.maxTransientTransportRetries
        : MAX_TRANSIENT_TRANSPORT_RETRIES;
      const streak = (state.transportFailureStreak ?? 0) + 1;
      if (streak <= maxRetries) {
        state.transportFailureStreak = streak;
        const waitMs = Math.min(300_000, 30_000 * 2 ** Math.min(streak - 1, 4));
        const resumeAt = now + waitMs;
        state.resumeAt = resumeAt;
        state.quotaResumeAt = resumeAt;
        state.lastThrottle = {
          kind: 'transport',
          code: code || 'upstream_transport_error',
          quota: null,
          at: now,
          resumeAt,
          skipReason: `transient network/upstream error (${streak}/${maxRetries}); backing off ${Math.round(waitMs / 1000)}s`,
        };
        state.lastPlanSkip = state.lastThrottle.skipReason;
        if (state.autonomy) state.autonomy.lastAction = state.lastThrottle.skipReason;
        if (isAutonomous(state)) {
          await saveEvent(store.getProject(projectId), 'auto/recovery_backoff', {
            retryAt: resumeAt,
            code: code || 'upstream_transport_error',
            kind: 'transport',
            streak,
            maxRetries,
          });
        }
        return true;
      }
    }
    return false;
  }

  /** Called after user actions (approve/reject/resume) or node completion to avoid waiting a full tick. */
  function notifyChange(projectId) {
    if (disposed) return;
    const state = stateOf(projectId);
    state.planSkipUntil = 0;
    if (state.status === 'waiting') {
      wakeFromWaiting(state, Date.now());
    }
    if (state.status === 'running') tickOne(projectId).catch(fault => reportFault('auto.notifyChange:519', fault));
  }

  function actionableLeaves(project, nodes, { includeFailed = false } = {}) {
    const children = new Set();
    const replacedIds = new Set();
    for (const node of nodes) {
      if (!node || node.archivedAt) continue;
      if (node.status !== 'cancelled') {
        if (node.replacesNodeId) replacedIds.add(node.replacesNodeId);
        if (node.recovery?.sourceId) replacedIds.add(node.recovery.sourceId);
      }
      if (node.status === 'proposed' || isNonBlockingSuccessor(node)) continue;
      const ids = Array.isArray(node.parentIds) && node.parentIds.length > 0
        ? node.parentIds
        : (node.parentId ? [node.parentId] : []);
      for (const id of ids) children.add(id);
    }
    const pendingParents = new Set(nodes.filter((node) => node.status === 'proposed').map((node) => node.parentId));
    const reviewedEvents = new Set(
      (Array.isArray(project?.branchReviews) ? project.branchReviews : [])
        .map((row) => row?.eventKey)
        .filter(Boolean),
    );
    return nodes.filter((node) => {
      if (!node || node.archivedAt || node.kind === 'gpu_job') return false;
      const isCompleted = node.status === 'completed';
      const isUnreviewedFailed = includeFailed && node.status === 'failed' && !replacedIds.has(node.id);
      if (!isCompleted && !isUnreviewedFailed) return false;
      if (children.has(node.id)) return false;
      if (pendingParents.has(node.id)) return false;
      if (reviewedEvents.has(branchEventKey(node))) return false;
      if (isUnreviewedFailed) return true;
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
      wakeFromWaiting(state, Date.now(), { probe: true });
    }
    const project = store.getProject(projectId);
    if (!project) return;
    const autoGeneration = state.startedAt ?? 0;
    const token = Symbol('tick');
    let planningStarted = false;
    let planner = null;
    let startRun;
    const promise = new Promise((resolve) => { startRun = resolve; }).then(async () => {
      let tickSettledNormally = false;
      const flushRunningSync = async () => {
        if (!current() || !state.needsRunningSync) return true;
        const wakeReason = state.resumedFromWaitingReason ?? 'waiting';
        const now = Date.now();
        state.needsRunningSync = false;
        state.probingWaitingReason = null;
        state.resumedFromWaitingReason = null;
        if (!Number.isFinite(state.segmentStartedAt) || state.segmentStartedAt <= 0) {
          state.segmentStartedAt = now;
        }
        state.windowWallTracked = true;
        const freshProject = store.getProject(projectId);
        if (freshProject && freshProject.autoState?.status !== 'running') {
          try {
            await saveEvent(freshProject, 'auto/resumed', { reason: wakeReason, at: state.segmentStartedAt });
          } catch (fault) {
            if (states.get(projectId) === state && state.status === 'running') {
              state.needsRunningSync = true;
              state.resumedFromWaitingReason = wakeReason;
            }
            reportFault('auto.waiting-resume-sync', fault);
            return false;
          }
          if (!current()) return false;
        }
        return true;
      };
      const runTickBody = async () => {
      if (!current()) return;
      if (state.needsRunningSync && !state.probingWaitingReason) {
        if (!(await flushRunningSync())) return;
      }
      const auto = project.config.auto ?? {};
      const nodes = store.listNodes(projectId);
      const nowAtStart = Date.now();

      // Host-only terminal worktree cache slimming under low disk headroom (C2).
      if (isAutonomous(state) && project.repo?.worktreeRoot
        && nowAtStart - Number(state.lastCachePruneAt ?? 0) >= AUTO_CACHE_PRUNE_INTERVAL_MS) {
        state.lastCachePruneAt = nowAtStart;
        const minFreeBytes = Number.isFinite(Number(auto.minFreeDiskBytes)) && Number(auto.minFreeDiskBytes) > 0
          ? Number(auto.minFreeDiskBytes)
          : 2 * 1024 * 1024 * 1024;
        const pruned = await autoPruneTerminalCaches({
          worktreeRoot: project.repo.worktreeRoot,
          nodes,
          bestNodeId: state.autonomy?.bestNodeId ?? null,
          minFreeBytes,
        }).catch(() => ({ ran: false, freedBytes: 0, prunedDirs: [] }));
        if (pruned?.freedBytes > 0 && current()) {
          await saveEvent(store.getProject(projectId) ?? project, 'auto/cache_pruned', {
            freedBytes: pruned.freedBytes,
            prunedCount: pruned.prunedDirs.length,
            sampleDirs: pruned.prunedDirs.slice(0, 10),
            at: Date.now(),
          }).catch((fault) => reportFault('auto.cache_pruned', fault));
        }
        if (auto.pruneTerminalArtifacts?.enabled === true && current()) {
          const prunedArtifacts = await autoPruneTerminalArtifacts({
            worktreeRoot: project.repo.worktreeRoot,
            nodes,
            bestNodeId: state.autonomy?.bestNodeId ?? null,
            minFreeBytes,
            policy: auto.pruneTerminalArtifacts,
          }).catch(() => ({ ran: false, freedBytes: 0, prunedPaths: [] }));
          if (prunedArtifacts?.freedBytes > 0 && current()) {
            await saveEvent(store.getProject(projectId) ?? project, 'auto/artifacts_pruned', {
              freedBytes: prunedArtifacts.freedBytes,
              prunedCount: prunedArtifacts.prunedPaths.length,
              samplePaths: prunedArtifacts.prunedPaths.slice(0, 10),
              at: Date.now(),
            }).catch((fault) => reportFault('auto.artifacts_pruned', fault));
          }
        }
      }

      // Filling free slots never needs a model call, so it must not be gated by
      // the planning breakers or LLM quota/rate-limit backoff. Capacity pauses
      // (maxNodes/maxDeferred) only stop *creating* nodes; the runnable queue
      // still has to drain, otherwise a planned node sits idle forever behind a
      // cap or backoff that has nothing to do with it (wave28 g3).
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
            state.waitingSince = 0;
            state.deviceWaitSince = 0;
          }
          return started;
        } catch (fault) {
          reportFault('auto.drain:604', fault);
          return 0;
        }
      };

      // --- breakers ----------------------------------------------------------
      // Budget enforcement and draining already-runnable planned nodes always
      // run before the LLM quota/rate-limit planning backoff guard.
      if (isAutonomous(state) && state.autonomy.goalReached === true && state.autonomy.goalPolicy === 'stop') {
        return pause(projectId, 'goalReached', { note: state.autonomy.lastAction || '' });
      }
      if (await checkBudgetOrAdvancePhase(projectId, state, current)) return undefined;
      if (state.quotaResumeAt > 0 && state.quotaResumeAt <= nowAtStart) {
        state.quotaResumeAt = 0;
        state.resumeAt = 0;
      }

      // In optimize mode, goalCheck never pauses on achieved — drain runnable
      // planned nodes BEFORE running goalCheck so GPUs stay busy immediately
      // while goalCheck evaluates the completed result concurrently.
      const drainedBeforeGoalCheck = isAutonomous(state) && state.autonomy.goalPolicy === 'optimize'
        ? await drain()
        : 0;
      if (!current()) return undefined;

      // Autonomous mode: verify newly completed successful results against the
      // goal BEFORE approving proposals, dispatching new tasks, or planning.
      if (isAutonomous(state)) {
        if (await autonomyDriver.intervene(projectId, state, current, 'goalCheck')) return undefined;
        if (!current()) return undefined;
        // Auto-approve eligible ordinary proposals BEFORE checking maxNodes,
        // because approval transitions proposed -> planned without adding nodes.
        let approvedAny = false;
        while (current()) {
          const latestNodes = store.listNodes(projectId);
          const latestCap = capacityOf(project, latestNodes, cluster);
          const limit = maxPlannedInFlightOf(project, latestCap);
          if (!(await autonomyDriver.approve(projectId, state, latestNodes, limit, current))) break;
          approvedAny = true;
        }
        if (!current()) return undefined;
        if (approvedAny) {
          const postApproveHard = hardBudgetPauseReason(store.getProject(projectId), state);
          if (postApproveHard) return pause(projectId, postApproveHard);
        }
      }

      let nodesNow = store.listNodes(projectId);
      const maxDeferred = project.config.maxDeferred ?? 20;
      let tooManyDeferred = nodesNow.filter((node) => isDeferredNode(node) && !node.archivedAt).length > maxDeferred;
      if (tooManyDeferred && isAutonomous(state)) {
        const archivedDeferred = await archiveStaleDeferredOverflow({
          kernel,
          project: store.getProject(projectId) ?? project,
          nodes: nodesNow,
          now: Date.now(),
        }).catch((fault) => { reportFault('auto.archiveDeferred', fault); return []; });
        if (!current()) return undefined;
        if (archivedDeferred.length > 0) {
          nodesNow = store.listNodes(projectId);
          tooManyDeferred = nodesNow.filter((node) => isDeferredNode(node) && !node.archivedAt).length > maxDeferred;
        }
      }
      const capReached = tooManyDeferred || newNodeCount(nodesNow) >= (project.config.maxNodes ?? 1024);
      if (!capReached && !isAutonomous(state) && state.errorStreak >= 3) {
        return pause(projectId, 'errors');
      }

      // A node cap forbids creation, not draining previously planned work.
      // Dispatch before evaluating cluster GPU saturation so CPU-only and
      // sandbox nodes can still start. Spending limits apply to both paths.
      if (drainedBeforeGoalCheck > 0 || await drain() > 0 || !current()) return undefined;

      // Round 41: a short quota/rate-limit wait only skips LLM planning;
      // budget enforcement and draining runnable nodes already ran above.
      const nowAfterDrain = Date.now();
      if (state.quotaResumeAt > nowAfterDrain) {
        state.lastPlanSkip = state.lastThrottle?.skipReason ?? `quota backoff until ${new Date(state.quotaResumeAt).toISOString()}`;
        return undefined;
      }
      if (state.quotaResumeAt > 0 && state.quotaResumeAt <= nowAfterDrain) {
        state.quotaResumeAt = 0;
        state.resumeAt = 0;
      }

      const freshNodes = store.listNodes(projectId);
      const running = freshNodes.filter((node) => node.kind !== 'gpu_job' && node.status === 'running');
      // One definition of the executable queue (B8): deferred nodes are planned
      // but never runnable, so they must not keep `canRunPlanned` true.
      const runnable = runnableQueue(freshNodes);
      const proposed = freshNodes.filter((node) => node.status === 'proposed');
      // When a parallel worker fails while a sibling is still running in
      // autonomous mode, treat the unreviewed failed leaf as actionable right
      // away so L0+L1 can refill the idle GPU instead of leaving it stranded
      // until every surviving sibling finishes.
      const actionables = actionableLeaves(project, freshNodes, {
        includeFailed: isAutonomous(state) && running.length > 0,
      });
      // The dispatch just above can itself be the first to discover a conflict.
      // The dispatcher applies class budgets and may only inspect a prefix of
      // the queue. A cap must not strand that queue before devices become free.
      const deviceWaits = runnable.filter(node => isDeviceWait(node, autoGeneration));
      if (deviceWaits.length && (capReached || (deviceWaits.length === runnable.length && !actionables.length))) {
        const code = deviceWaits[0].resourceWait.code;
        state.lastPlanSkip = code;
        if (isAutonomous(state) && running.length === 0) {
          if (!state.deviceWaitSince) state.deviceWaitSince = Date.now();
          const minutes = Math.round(autonomousMaxWaitMs(project) / 60_000);
          await maybeEscalateWaitTimeout(projectId, project, state, current, {
            reason: code,
            since: state.deviceWaitSince,
            note: `设备持续受阻超过 ${minutes} 分钟 (${code})，等待人工或资源释放。`,
          });
        } else {
          state.deviceWaitSince = 0;
        }
        return undefined;
      }
      state.deviceWaitSince = 0;
      if (capReached) {
        // In autonomous mode, if active running/runnable work is still in flight
        // at maxNodes, let it finish so goalCheck can verify the completed result
        // without creating new nodes (hard budgets still enforced on every tick).
        if (isAutonomous(state) && !tooManyDeferred && (running.length > 0 || runnable.length > 0)) {
          state.lastPlanSkip = 'maxNodes_draining_active';
          return undefined;
        }
        if (tooManyDeferred) return pause(projectId, 'maxDeferred');
        const deferredIds = freshNodes.filter((n) => isDeferredNode(n) && !n.archivedAt).map((n) => n.id);
        return pause(projectId, 'maxNodes', {
          meta: {
            activeCount: newNodeCount(freshNodes),
            maxNodes: project.config.maxNodes ?? 1024,
            deferredCount: deferredIds.length,
            ...(deferredIds.length > 0 ? { deferredNodeIds: deferredIds.slice(0, 10) } : {}),
          },
        });
      }

      // Autonomous mode: after healthy runnable work has had first chance to
      // drain, handle repeated planning errors (only once queue is idle) and
      // failed/unsuccessful attempts when no work is in flight.
      if (isAutonomous(state) && state.errorStreak >= 3) {
        if (running.length > 0 || runnable.length > 0) {
          if (!state.planSkipUntil || state.planSkipUntil <= Date.now()) {
            state.planSkipUntil = Date.now() + Math.min(300_000, 15_000 * 2 ** Math.min(state.errorStreak - 3, 4));
          }
          state.lastPlanSkip = 'autonomous planning error backoff; draining active queue';
          return undefined;
        }
        if (await autonomyDriver.intervene(projectId, state, current, 'errors', state.lastPlanSkip ?? '')) {
          return undefined;
        }
        return pause(projectId, 'errors');
      }
      if (isAutonomous(state) && running.length === 0 && runnable.length === 0) {
        if (await autonomyDriver.intervene(projectId, state, current, 'failed')) return undefined;
        if (!current()) return undefined;
      }

      // Cluster mode: park in `awaitingGpu` ONLY when queued/GPU-bound cluster
      // nodes are blocked and no non-GPU/sandbox runnable node remains ready.
      if (cluster?.enabled === true && !['local', 'opensandbox'].includes(project.config.executionMode)) {
        const isSandboxNode = (node) => Boolean(node?.execution?.sandboxProfile || node?.sandbox?.backend === 'opensandbox');
        const clusterGpuRunnable = runnable.filter((node) => !isSandboxNode(node) && Number(node.needs?.gpu ?? 0) > 0);
        const nonClusterGpuRunnable = runnable.filter((node) => isSandboxNode(node) || Number(node.needs?.gpu ?? 0) <= 0);
        if (nonClusterGpuRunnable.length === 0) {
          const clusterBlocked = runnable.some((node) => node.resourceWait)
            || (clusterGpuRunnable.length > 0 && cluster.getStatus()?.pools?.gpu?.free === 0);
          if (clusterBlocked) {
            if (running.length === 0 && await maybeEscalateWaitTimeout(projectId, project, state, current, {
              reason: 'awaitingGpu',
              since: state.waitingSince,
              note: `集群 GPU 等待超过 ${Math.round(autonomousMaxWaitMs(project) / 60_000)} 分钟且无活跃任务，已暂停并告警。`,
            })) return undefined;
            return waiting(projectId, 'awaitingGpu');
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

      const empty = running.length === 0 && runnable.length === 0 && proposed.length === 0
        && summary.held === 0 && summary.claimed === 0;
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
      const pendingDecisionFollowUp = isAutonomous(state)
        && state.autonomy?.pendingDecisionFollowUp?.generation === autoGeneration
        ? state.autonomy.pendingDecisionFollowUp
        : null;
      const needsBlockedExplanation = blockedCandidates > 0
        && pendingCandidates === 0
        && running.length === 0
        && !/blocked/i.test(String(state.lastPlanSkip ?? ''));
      const hasCandidateDemand = (pendingCandidates > 0 || needsBlockedExplanation)
        && (capacity.canStart || running.length === 0);
      const shouldPlan = !wipFull && (actionables.length > 0 || trigger.trigger || empty || hasCandidateDemand || Boolean(pendingDecisionFollowUp));

      if (shouldPlan && state.planSkipUntil && Date.now() < state.planSkipUntil) {
        state.lastPlanSkip = 'plan cooldown after idle reset with work in flight (#34)';
        return undefined;
      }

      if (!shouldPlan) {
        if (proposed.length > 0) {
          if (isAutonomous(state)) {
            const nowGov = Date.now();
            const sweptGov = await sweepExpiredGovernanceGates({
              kernel,
              project: store.getProject(projectId) ?? project,
              now: nowGov,
            }).catch((fault) => { reportFault('auto.sweepGovernance', fault); return { expiredDisputes: [], expiredIntents: [] }; });
            if (!current()) return undefined;
            const sweptReviews = typeof orchestrator?.sweepDueHighReviews === 'function'
              ? await orchestrator.sweepDueHighReviews(projectId, nowGov).catch((fault) => { reportFault('auto.sweepHighReviews', fault); return []; })
              : [];
            if (!current()) return undefined;
            if (sweptGov.expiredDisputes.length > 0 || sweptGov.expiredIntents.length > 0 || sweptReviews.length > 0) {
              state.lastPlanSkip = `swept expired governance gates (disputes=${sweptGov.expiredDisputes.length}, intents=${sweptGov.expiredIntents.length}, reviews=${sweptReviews.length})`;
              return undefined;
            }
            const archivedDrifted = await archiveConfigDriftedProposals({
              kernel,
              project: store.getProject(projectId) ?? project,
              nodes: store.listNodes(projectId),
              now: Date.now(),
            }).catch((fault) => { reportFault('auto.archiveDrifted', fault); return []; });
            if (!current()) return undefined;
            if (archivedDrifted.length > 0) {
              const remainingProposed = store.listNodes(projectId).filter((n) => n.status === 'proposed' && !n.archivedAt);
              if (remainingProposed.length === 0) {
                state.lastPlanSkip = `archived ${archivedDrifted.length} config-drifted proposal(s)`;
                return undefined;
              }
            }
          }
          return waiting(projectId, 'awaitingConfirmation');
        }
        if (running.length === 0 && runnable.length === 0 && summary.held > 0) {
          const heldNode = freshNodes.find((node) => node.kind !== 'gpu_job'
            && node.status === 'planned'
            && !isDeferredNode(node)
            && node.dispatchHold
            && Number(node.dispatchHold.untilMs) > Date.now());
          if (heldNode) {
            const failCount = Number(heldNode.dispatchFailures ?? 0);
            const reasonMsg = typeof heldNode.dispatchHold?.message === 'string' && heldNode.dispatchHold.message.trim()
              ? heldNode.dispatchHold.message.trim()
              : (heldNode.dispatchHold?.reason || 'launch_failed');
            if (isLaunchFailureHold(heldNode)) {
              state.lastPlanSkip = `repeated launch failures (${failCount}): ${reasonMsg}`;
              if (isAutonomous(state)
                && await autonomyDriver.intervene(projectId, state, current, 'launchFailure', state.lastPlanSkip, heldNode)) {
                return undefined;
              }
              return pause(projectId, 'errors', { note: state.lastPlanSkip });
            }
            if (failCount >= 3) {
              state.lastPlanSkip = `repeated launch failures (${failCount}): ${reasonMsg}`;
              return pause(projectId, 'errors', { note: state.lastPlanSkip });
            }
            state.lastPlanSkip = `launch backoff (${Math.max(1, failCount)}/3): ${reasonMsg}`;
            return undefined;
          }
        }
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
          if (running.length === 0) {
            const unfittingDesc = state.lastCapacity.unfitting.map((u) => `${u.nodeId}(${JSON.stringify(u.needs)})`).join(', ');
            if (await maybeEscalateWaitTimeout(projectId, project, state, current, {
              reason: 'capacityFull',
              since: state.waitingSince,
              note: `待运行节点持续无法匹配当前资源池超过 ${Math.round(autonomousMaxWaitMs(project) / 60_000)} 分钟：${unfittingDesc || 'capacityFull'}`,
            })) return undefined;
          }
          return waiting(projectId, 'capacityFull');
        }
        return undefined; // queue is healthy: let dispatchOnce keep the slots full
      }
      if (state.leadBackoffUntil > Date.now()) {
        const seconds = Math.max(1, Math.ceil((state.leadBackoffUntil - Date.now()) / 1000));
        state.lastPlanSkip = `lead retry backoff; ${seconds}s remaining${state.lastLeadError ? `; last error: ${state.lastLeadError}` : ''}`;
        return undefined;
      }
      if (isAutonomous(state) && Number(state.autonomy.retryAt) > Date.now()) {
        const seconds = Math.max(1, Math.ceil((state.autonomy.retryAt - Date.now()) / 1000));
        state.lastPlanSkip = `autonomous review backoff; ${seconds}s remaining`;
        return undefined;
      }

      if (!(await flushRunningSync())) return undefined;
      planner.beginPlanning();
      planningStarted = true;
      try {
        const stepTimeoutMs = Number.isFinite(Number(auto.cycleTimeoutMs)) && Number(auto.cycleTimeoutMs) > 0
          ? Number(auto.cycleTimeoutMs)
          : Math.max(10 * 60_000, roleTimeoutMs(project, 'lead') * 3);
        const stepPromise = orchestrator.step(
          projectId,
          trigger.trigger ? 'low_water' : 'auto',
          pendingDecisionFollowUp ? { decisionFollowUp: pendingDecisionFollowUp } : undefined,
        );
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
        if (pendingDecisionFollowUp && state.autonomy?.pendingDecisionFollowUp?.id === pendingDecisionFollowUp.id) {
          state.autonomy.pendingDecisionFollowUp = null;
        }
        if (!current()) return;
        state.lastCycleAt = Date.now();
        planner.endPlanning({ created: result.created.length, started: result.started.length });
        planningStarted = false;
      const progress = result.created.length + result.started.length;
      const emptyPoll = progress === 0 && isEmptyPollCycle(result.cycle);
      const leadFailure = leadFailureInCycle(result.cycle);
      const lead = result.cycle?.lead;
      const throttle = progress === 0 ? throttleOfCycle(result.cycle) : null;
      const quotaErrorEarly = (Array.isArray(result.errors) ? result.errors : []).find((text) => quotaFailureOf(null, text));
      const rateErrorEarly = (Array.isArray(result.errors) ? result.errors : []).find((text) => rateLimitFailureOf(null, text));
      // Pre-evaluate lead failure retryability so retryable format/transport
      // failures (e.g. malformed JSON retries) and 0.01s empty polls never
      // burn the maxCycles budget.
      let leadFailureMeta = null;
      if (leadFailure) {
        const failedLeadRun = result.cycle?.leadRunId && typeof store.getRun === 'function'
          ? store.getRun(projectId, result.cycle.leadRunId)
          : null;
        const leadFailureRecord = result.cycle?.leadFailure ?? null;
        const errorText = result.errors.find((error) => /^lead\b/.test(String(error)))
          ?? (failedLeadRun?.failureSummary ? `lead: ${failedLeadRun.failureSummary}` : null)
          ?? 'lead failed';
        const rawErrorCode = leadFailureRecord?.errorCode ?? failedLeadRun?.errorCode ?? null;
        const streak = (state.leadFailureStreak ?? 0) + 1;
        const transientFormatRetryable = TRANSIENT_LEAD_FORMAT_CODES.has(String(rawErrorCode ?? '')) && streak <= 2;
        const baseRetryable = leadFailureRecord?.retryable
          ?? failedLeadRun?.retryable
          ?? leadFailureRetryable(errorText);
        const retryable = baseRetryable || transientFormatRetryable;
        leadFailureMeta = {
          errorText,
          rawErrorCode,
          streak,
          retryable,
          errorDetail: leadFailureRecord?.errorDetail ?? failedLeadRun?.errorDetail ?? null,
        };
      }
      const countsTowardBudget = !emptyPoll
        && !throttle
        && !quotaErrorEarly
        && !rateErrorEarly
        && !(leadFailureMeta && leadFailureMeta.retryable);
      if (countsTowardBudget) {
        state.cycles += 1;
        state.cyclesTotal = (state.cyclesTotal ?? 0) + 1;
      } else if (throttle) {
        state.cyclesTotal = (state.cyclesTotal ?? 0) + 1;
      }
      if (!leadFailure && lead?.needUserDecision === true) {
        // Re-read after planning/dispatch. A user decision must not stop work already in flight.
        const live = store.listNodes(projectId);
        if (!live.some(node => node.kind !== 'gpu_job' && node.status === 'running') && !runnableQueue(live, Date.now()).length) {
          const note = typeof lead.note === 'string' ? lead.note.trim().slice(0, 3000) : '';
          if (isAutonomous(state)) {
            if (await autonomyDriver.intervene(projectId, state, current, 'needUserDecision', note)) return undefined;
          }
          state.lastPlanSkip = note ? `need user decision: ${note}` : 'need user decision';
          return pause(projectId, 'needUserDecision', { note });
        }
      }
      // Round 41: a throttled or rate-limited proposal is not an idle planner.
      // Empty deterministic polls while work is in flight also back off right
      // away instead of burning 3 no-op cycles every cooldown window.
      if (throttle) {
        state.throttledStreak = (state.throttledStreak ?? 0) + 1;
      } else if (progress > 0) {
        state.idleStreak = 0;
        state.planSkipUntil = 0;
        state.quotaResumeAt = 0;
        state.resumeAt = 0;
        state.quotaRemaining = null;
        state.quotaLimit = null;
      } else if (emptyPoll) {
        const liveAfterPoll = store.listNodes(projectId);
        const workInFlight = liveAfterPoll.some((node) => node.kind !== 'gpu_job' && node.status === 'running')
          || runnableQueue(liveAfterPoll, Date.now()).length > 0;
        if (workInFlight) {
          state.idleStreak = 0;
          state.planSkipUntil = Date.now() + 60_000;
        } else if (!leadFailure && !quotaErrorEarly && !rateErrorEarly) {
          state.idleStreak += 1;
        }
      } else if (!leadFailure && !quotaErrorEarly && !rateErrorEarly) {
        state.idleStreak += 1;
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
      const quotaError = quotaErrorEarly;
      if (quotaError) {
        const resumeAt = nextLocalMidnight();
        state.resumeAt = resumeAt;
        state.quotaResumeAt = resumeAt;
        state.lastThrottle = { kind: 'quota', code: 'provider_quota_exhausted', quota: null, at: Date.now(), resumeAt, skipReason: `provider quota exhausted; resume after ${new Date(resumeAt).toISOString()}` };
        state.lastPlanSkip = state.lastThrottle.skipReason;
        return pause(projectId, 'quota_backoff');
      }
      const rateError = rateErrorEarly;
      if (rateError) {
        const streak = (state.throttledStreak ?? 0) + 1;
        state.throttledStreak = streak;
        const waitMs = Math.min(300_000, 30_000 * 2 ** Math.min(streak - 1, 4));
        const resumeAt = Date.now() + waitMs;
        state.resumeAt = resumeAt;
        state.quotaResumeAt = resumeAt;
        state.lastThrottle = { kind: 'rate_limit', code: 'rate_limited', quota: null, at: Date.now(), resumeAt, skipReason: `rate limited; backing off ${Math.round(waitMs / 1000)}s` };
        state.lastPlanSkip = state.lastThrottle.skipReason;
        return undefined;
      }
      if (leadFailureMeta) {
        const { errorText, rawErrorCode, streak, retryable, errorDetail } = leadFailureMeta;
        state.leadFailureStreak = streak;
        state.lastLeadFailureAt = Date.now();
        state.lastLeadError = errorText;
        state.lastLeadErrorCode = rawErrorCode;
        state.lastLeadErrorDetail = errorDetail;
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
        if (rateLimitFailureOf(state.lastLeadErrorCode, errorText)) {
          const rlStreak = (state.throttledStreak ?? 0) + 1;
          state.throttledStreak = rlStreak;
          const waitMs = Math.min(300_000, 30_000 * 2 ** Math.min(rlStreak - 1, 4));
          const resumeAt = Date.now() + waitMs;
          state.resumeAt = resumeAt;
          state.quotaResumeAt = resumeAt;
          state.lastThrottle = { kind: 'rate_limit', code: 'provider_rate_limited', quota: null, at: Date.now(), resumeAt, skipReason: `rate limited; backing off ${Math.round(waitMs / 1000)}s` };
          state.lastPlanSkip = state.lastThrottle.skipReason;
          return undefined;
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
      // Reached only on a genuinely non-throttled, non-rate-limited cycle.
      state.throttledStreak = 0;
      state.transportFailureStreak = 0;
      state.waitingSince = 0;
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
      if (await checkBudgetOrAdvancePhase(projectId, state, current)) return undefined;
      if (state.idleStreak >= (auto.idleCycleLimit ?? 3)) {
        const atPause = store.listNodes(projectId);
        // A running node is progress *in flight*: the planner has nothing to add
        // only because the queue is already busy. Counting those cycles as idleness
        // stopped the driver in the middle of a 10-minute experiment (the page then
        // reported "auto paused" while work was still running), so reset the streak
        // instead of pausing.
        const runningNow = atPause.some((node) => node.kind !== 'gpu_job' && node.status === 'running');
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
          const msg = blockers.length > shown.length
            ? `${shown[0].message}; +${blockers.length - shown.length} more blocked parent(s)`
            : shown[0].message;
          if (isAutonomous(state) && await autonomyDriver.intervene(projectId, state, current, 'deadlock', msg)) {
            return undefined;
          }
          return pause(projectId, 'deadlock', {
            blockedBy: shown,
            message: msg,
          });
        }
        if (isAutonomous(state) && await autonomyDriver.intervene(projectId, state, current, 'noProgress', state.lastPlanSkip ?? '')) {
          return undefined;
        }
        return pause(projectId, 'noProgress');
      }
      if (state.errorStreak >= 3) {
        if (isAutonomous(state)) {
          const liveNow = store.listNodes(projectId);
          const hasQueue = liveNow.some((node) => node.kind !== 'gpu_job' && node.status === 'running') || runnableQueue(liveNow, Date.now()).length > 0;
          if (hasQueue) {
            state.planSkipUntil = Date.now() + Math.min(300_000, 15_000 * 2 ** Math.min(state.errorStreak - 3, 4));
            state.lastPlanSkip = 'autonomous planning error backoff; draining active queue';
            return undefined;
          }
          if (await autonomyDriver.intervene(projectId, state, current, 'errors', state.lastPlanSkip ?? '')) {
            return undefined;
          }
        }
        return pause(projectId, 'errors');
      }
      return undefined;
      } catch (error) {
        if (planningStarted) { planner?.endPlanning({}); planningStarted = false; }
        if (!current() || (error instanceof LabError && error.code === 'cycle_busy')) return undefined;
        if (error instanceof LabError && (error.code === 'auto_stopped' || error.code === 'auto_budget_exhausted')) {
          const latestProject = store.getProject(projectId);
          const hard = latestProject && hardBudgetPauseReason(latestProject, state);
          if (hard) await pause(projectId, hard);
          return undefined;
        }
        if (isAutonomous(state) && (error?.unsettledBilling === true || error?.code === 'autonomous_review_unsettled')) {
          const why = String(error?.message || '角色停止或用量核账未确认，已暂停避免超支。').slice(0, 350);
          if (state.autonomy) state.autonomy.lastAction = why;
          state.lastPlanSkip = why;
          await pause(projectId, 'recoveryBlocked', { note: why });
          return undefined;
        }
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
        if (await handleProviderBackoff(projectId, state, error, current)) return undefined;
        state.errorStreak += 1;
        if (state.errorStreak >= 3) {
          if (isAutonomous(state)) {
            const liveNow = store.listNodes(projectId);
            const hasQueue = liveNow.some((node) => node.kind !== 'gpu_job' && node.status === 'running') || runnableQueue(liveNow, Date.now()).length > 0;
            if (hasQueue) {
              state.planSkipUntil = Date.now() + Math.min(300_000, 15_000 * 2 ** Math.min(state.errorStreak - 3, 4));
              state.lastPlanSkip = 'autonomous planning error backoff; draining active queue';
              return undefined;
            }
            if (await autonomyDriver.intervene(projectId, state, current, 'errors', state.lastPlanSkip ?? '')) {
              return undefined;
            }
          }
          await pause(projectId, 'errors');
        }
        return undefined;
      }
      };
      try {
        await runTickBody();
        if (current() && state.needsRunningSync) await flushRunningSync();
        tickSettledNormally = true;
      } finally {
      if (!tickSettledNormally && state.probingWaitingReason && states.get(projectId) === state && state.status === 'running') {
        state.status = 'waiting';
        state.pauseReason = state.probingWaitingReason;
        state.lastWaitingAt = Date.now();
        state.probingWaitingReason = null;
        state.needsRunningSync = false;
        state.resumedFromWaitingReason = null;
      }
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
    if (state.restartedBeforeResume || state.cappedDrainBootId !== controllerBootId || !CAPPED_DRAIN_PAUSE_REASONS.has(state.pauseReason)) return;
    if (isAutonomous(state) && state.autonomy.goalReached === true && state.autonomy.goalPolicy === 'stop') return;
    const project = store.getProject(projectId);
    if (!project || project.mode !== 'auto' || budgetPauseReason(project, state)) return;
    const autoGeneration = state.startedAt ?? 0;
    const current = () => !disposed && states.get(projectId) === state
      && state.status === 'paused'
      && !state.restartedBeforeResume
      && state.cappedDrainBootId === controllerBootId
      && CAPPED_DRAIN_PAUSE_REASONS.has(state.pauseReason);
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
      if (state.stopPending || state.stopping) return;
      if (state.needsGoalReachedPersist && state.status === 'paused' && state.pauseReason === 'goalReached') {
        state.needsGoalReachedPersist = false;
        await saveEvent(project, 'auto/paused', {
          reason: 'goalReached',
          ...(state.autonomy?.lastAction ? { note: state.autonomy.lastAction } : {}),
        }).catch((fault) => {
          state.needsGoalReachedPersist = true;
          reportFault('auto.goalReached-persist', fault);
        });
        return;
      }
      if (state.restartedBeforeResume && state.restartResumeCandidate) {
        await tryRestoreRestarted(project.id);
        return;
      }
      if (state.status === 'paused' && state.pauseReason === 'quota_backoff') {
        if (isAutonomous(state) && state.restartedBeforeResume && state.autonomy.resumeOnRestart !== true) {
          return;
        }
        const resumeAt = Number(state.resumeAt) || 0;
        const now = Date.now();
        if (resumeAt > 0 && now >= resumeAt) {
          if (hardBudgetPauseReason(project, state)) return;
          const maxCycles = project.config?.auto?.maxCycles ?? 50;
          if (state.cycles >= maxCycles) {
            const extraPhases = isAutonomous(state) && Number.isSafeInteger(state.autonomy.extraPhases) ? state.autonomy.extraPhases : 0;
            const currentPhase = isAutonomous(state) && Number.isSafeInteger(state.autonomy.phase) ? state.autonomy.phase : 1;
            if (!isAutonomous(state) || currentPhase > extraPhases) return;
          }
          if (isAutonomous(state) && store.listNodes(project.id).some((node) => hasUnsettledOwner(node))) return;
          const prior = {
            status: state.status,
            pauseReason: state.pauseReason,
            bootId: state.bootId,
            segmentStartedAt: state.segmentStartedAt,
            windowWallTracked: state.windowWallTracked,
            resumeAt: state.resumeAt,
            quotaResumeAt: state.quotaResumeAt,
            lastPlanSkip: state.lastPlanSkip,
          };
          state.status = 'running';
          state.pauseReason = null;
          state.bootId = controllerBootId;
          state.cappedDrainBootId = null;
          state.restartedBeforeResume = false;
          // Start a fresh active wall-clock segment while preserving the
          // window's original startedAt (required by window-restart contract):
          // the overnight pause is excluded from maxWallClockMs and the
          // pre-pause interval (already banked into activeWallMs/windowActiveWallMs)
          // is never double-counted.
          state.segmentStartedAt = now;
          state.windowWallTracked = true;
          state.resumeAt = 0;
          state.quotaResumeAt = 0;
          state.lastPlanSkip = 'quota backoff elapsed; retrying automatically';
          state.opening = saveEvent(project, 'auto/resumed', { reason: 'quota_backoff', at: now });
          try {
            await state.opening;
          } catch (error) {
            if (states.get(project.id) === state && state.status === 'running') {
              Object.assign(state, prior);
            }
            throw error;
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
      const cappedPause = !state.restartedBeforeResume
        && state.status === 'paused'
        && state.cappedDrainBootId === controllerBootId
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
    unregisterAutoBootId(controllerBootId);
    if (timer) clearInterval(timer);
    timer = null;
    autoEventListeners.clear();
    busy.clear();
    planners.clear();
  }

  return {
    start,
    stop,
    resume,
    notifyChange,
    statusOf,
    wallBudgetStatus,
    setWatchdogGuidance,
    onEvent,
    forget,
    tick,
    startTimer,
    dispose,
  };
}
