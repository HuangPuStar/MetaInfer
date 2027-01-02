/**
 * Full Auto is a policy of the existing automatic run. It never grants a tool,
 * changes execution policy, or owns a worker. All writes go through the kernel.
 */
import { LabError } from './git-engine.js';
import { isAutonomousRunCurrent } from './dispatch/project-request.js';
import { canAutoApprove } from './experts/autonomous-approval.js';
import { autonomyGoal } from './experts/autonomous-review.js';
import { isDeferredNode, runnableQueue } from './kernel/runnable.js';
import { hasActiveLogicHold, isLaunchFailureHold } from './reconcile.js';
import { hasPendingAutoRetryForStore, hostUnresolved } from './runtime/retry-lifecycle.js';
import { sandboxAdmissionBlock } from './sandbox-state.js';

const ACTIONS = new Set(['diagnose', 'repair', 'alternative', 'verify']);
const MAX_REVIEW_ERRORS = 3;
const MAX_HISTORICAL_MARKERS = 128;
const MAX_LATE_WATCH_IDS = 128;
const MAX_GOAL_CHECKS_PER_TICK = 4;
const OPTIMIZE_MIN_WALL_RATIO_TO_CONTINUE = 0.08;
const MIN_NEW_NODE_WALL_MS = 2 * 60_000;
const MIN_NEW_NODE_BUDGET_FLOOR_MS = 10 * 60_000;

/**
 * Independently evaluate window and cumulative total wall-clock caps against
 * the `<2m` dead-tail threshold so a short per-window cap (< 10m floor) can
 * never shadow a near-exhausted cumulative total budget (>= 10m floor).
 * Returns `'maxTotalWallClock' | 'maxWallClock' | null`.
 */
function insufficientWallReasonForNewNode(wallBudget) {
  if (!wallBudget || wallBudget.configured !== true) return null;
  const hasWindow = Number.isFinite(Number(wallBudget.windowMaxWallClockMs)) && Number(wallBudget.windowMaxWallClockMs) > 0;
  const hasTotal = Number.isFinite(Number(wallBudget.totalMaxWallClockMs)) && Number(wallBudget.totalMaxWallClockMs) > 0;
  const totalImminent = hasTotal
    && Number(wallBudget.totalMaxWallClockMs) >= MIN_NEW_NODE_BUDGET_FLOOR_MS
    && Number(wallBudget.totalRemainingWallMs ?? Infinity) < MIN_NEW_NODE_WALL_MS;
  const windowImminent = hasWindow
    && Number(wallBudget.windowMaxWallClockMs) >= MIN_NEW_NODE_BUDGET_FLOOR_MS
    && Number(wallBudget.windowRemainingWallMs ?? Infinity) < MIN_NEW_NODE_WALL_MS;
  if (totalImminent) return 'maxTotalWallClock';
  if (windowImminent) return 'maxWallClock';
  if (!hasWindow && !hasTotal) {
    const maxMs = Number(wallBudget.maxWallClockMs ?? 0);
    const remMs = Number(wallBudget.remainingWallMs ?? Infinity);
    if (maxMs >= MIN_NEW_NODE_BUDGET_FLOOR_MS && remMs < MIN_NEW_NODE_WALL_MS) {
      return wallBudget.limitingBudget === 'total' ? 'maxTotalWallClock' : 'maxWallClock';
    }
  }
  return null;
}

function minWallRemainingRatio(wallBudget) {
  if (!wallBudget || wallBudget.configured !== true) return 0;
  const candidates = [Number(wallBudget.remainingRatio)];
  if (Number.isFinite(Number(wallBudget.windowRemainingRatio))) {
    candidates.push(Number(wallBudget.windowRemainingRatio));
  }
  if (Number.isFinite(Number(wallBudget.totalRemainingRatio))) {
    candidates.push(Number(wallBudget.totalRemainingRatio));
  }
  const finite = candidates.filter((v) => Number.isFinite(v));
  return finite.length > 0 ? Math.min(...finite) : 0;
}
const invalid = (message) => { throw new LabError('bad_request', message, 400); };
export const nodeGoalMarker = (n) => JSON.stringify([n.id, n.currentAttempt ?? 0, n.status, n.git?.headCommit ?? null]);
const marker = nodeGoalMarker;
const finishTime = (n) => n.timestamps?.completedAt ?? n.attempts?.at(-1)?.endedAt ?? n.timestamps?.createdAt ?? 0;

function clampNote(value, max = 1200) {
  const trimmed = String(value ?? '').trim();
  if (trimmed.length <= max) return trimmed;
  const head = trimmed.slice(0, max - 1);
  const cut = Math.max(
    head.lastIndexOf('。'),
    head.lastIndexOf('；'),
    head.lastIndexOf('\n'),
    head.lastIndexOf('. '),
    head.lastIndexOf('; '),
  );
  const clean = cut >= Math.floor(max * 0.65) ? head.slice(0, cut + 1).trimEnd() : head.trimEnd();
  return clean.endsWith('。') || clean.endsWith('.') ? clean : `${clean}…`;
}

function nodeSeqOf(id) {
  const match = /^n-(\d+)$/.exec(String(id ?? ''));
  return match ? Number(match[1]) : -1;
}

function compareOrder(aTime, aId, bTime, bId) {
  if (aTime !== bTime) return aTime - bTime;
  return String(aId ?? '').localeCompare(String(bId ?? ''));
}

export function autonomyOptions(input = {}, project) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid('autonomy must be an object');
  const defaultMaxRecoveries = input.goalPolicy === 'optimize' ? 12 : 6;
  const { goal = '', maxRecoveries = defaultMaxRecoveries, goalPolicy = 'stop', resumeOnRestart = true, extraPhases = 0 } = input;
  if (typeof goal !== 'string' || goal.length > 2000) invalid('goal must be text of at most 2000 characters');
  if (!['stop', 'optimize'].includes(goalPolicy)) invalid('goalPolicy must be stop or optimize');
  if (!Number.isSafeInteger(maxRecoveries) || maxRecoveries < 1 || maxRecoveries > 30) invalid('maxRecoveries must be 1..30');
  if (!Number.isSafeInteger(extraPhases) || extraPhases < 0 || extraPhases > 3) invalid('extraPhases must be 0..3');
  if (typeof resumeOnRestart !== 'boolean') invalid('resumeOnRestart must be boolean');
  const target = goal.trim() || String(project.brief ?? '').trim().slice(0, 2000);
  if (!target) invalid('Set an autonomous goal or a project brief before starting.');
  return {
    goal: target,
    goalPolicy,
    maxRecoveries,
    resumeOnRestart,
    extraPhases,
    phase: 1,
    recoveries: 0,
    steeringDecisions: 0,
    optimizeNudges: 0,
    reviewFailures: 0,
    retryAt: 0,
    goalReached: false,
    bestNodeId: null,
    bestHeadCommit: null,
    bestGoal: '',
    checked: null,
    goalCursor: null,
    lateWatchIds: [],
    goalScope: null,
    lastDecision: '',
    pendingDecisionFollowUp: null,
    watchdogGuidance: null,
    lastAction: '',
  };
}

// Never infer consent from a legacy autoState, corrupt data, or a paused run.
export function restoreAutonomy(project) {
  const snapshot = project.autoState;
  if (snapshot?.strategy !== 'autonomous' || !snapshot.autonomy) return null;
  const prior = snapshot.autonomy;
  try {
    const options = autonomyOptions(prior, project);
    if (!Number.isSafeInteger(prior.recoveries) || prior.recoveries < 0 || prior.recoveries > options.maxRecoveries
      || !Number.isSafeInteger(prior.phase) || prior.phase < 1 || prior.phase > options.extraPhases + 1) return null;
    const restored = { ...options, ...structuredClone(prior), resumeOnRestart: prior.resumeOnRestart === true };
    if (!Number.isSafeInteger(restored.steeringDecisions) || restored.steeringDecisions < 0) {
      restored.steeringDecisions = 0;
    }
    if (!Number.isSafeInteger(restored.optimizeNudges) || restored.optimizeNudges < 0) {
      restored.optimizeNudges = 0;
    }
    if (!Array.isArray(restored.lateWatchIds)) {
      restored.lateWatchIds = [];
    } else {
      restored.lateWatchIds = [...new Set(restored.lateWatchIds.filter((id) => typeof id === 'string' && id))].slice(-MAX_LATE_WATCH_IDS);
    }
    if (restored.goalCursor && (typeof restored.goalCursor !== 'object' || !Number.isFinite(restored.goalCursor.time) || typeof restored.goalCursor.id !== 'string')) {
      restored.goalCursor = null;
    }
    if (restored.watchdogGuidance && typeof restored.watchdogGuidance === 'object' && !Array.isArray(restored.watchdogGuidance)) {
      const text = typeof restored.watchdogGuidance.text === 'string' ? restored.watchdogGuidance.text.trim().slice(0, 1500) : '';
      const wrapUp = restored.watchdogGuidance.wrapUp === true;
      restored.watchdogGuidance = (text || wrapUp)
        ? {
            text,
            wrapUp,
            updatedAt: Number.isFinite(Number(restored.watchdogGuidance.updatedAt)) ? Number(restored.watchdogGuidance.updatedAt) : 0,
            by: typeof restored.watchdogGuidance.by === 'string' ? restored.watchdogGuidance.by.slice(0, 80) : 'watchdog',
          }
        : null;
    } else {
      restored.watchdogGuidance = null;
    }
    return restored;
  } catch { return null; }
}

export function hasUnsettledOwner(node) {
  if (node.archivedAt) return false;
  if (node.hostBudgetGate || node.hostBudgetCleanup?.verifiedClean === false || node.cleanup?.verifiedClean === false
    || node.termination?.verifiedClean === false || sandboxAdmissionBlock(node)) return true;
  return ['cancelled', 'failed', 'completed'].includes(node.status) && hostUnresolved(node);
}

function eligible(node, { allowLaunchFailureHold = false } = {}) {
  const held = hasActiveLogicHold(node) && !(allowLaunchFailureHold && isLaunchFailureHold(node));
  return node.kind !== 'gpu_job' && !node.archivedAt && !node.pendingHighReview && !held && !hasUnsettledOwner(node);
}

function latest(nodes, predicate) {
  let found;
  for (const node of nodes) {
    if (predicate(node) && eligible(node) && (!found || finishTime(node) >= finishTime(found))) found = node;
  }
  return found;
}

const success = node => node.status === 'completed' && node.report?.success === true && Boolean(node.git?.headCommit);
const failed = node => node.status === 'failed' || (node.status === 'completed' && node.report?.success === false);
const unreportedCompleted = node => node.status === 'completed'
  && node.report?.success !== true
  && node.report?.success !== false
  && ((Array.isArray(node.attempts) && node.attempts.length > 0) || Boolean(node.report));

/**
 * Snapshot historical completed nodes at window start so Full Auto verifies
 * every in-generation completion fairly without backfilling an unbounded old DAG.
 */
export function buildGoalScope(nodes, project, startAt = Date.now(), { excludeMarkers = [] } = {}) {
  const excluded = new Set(Array.isArray(excludeMarkers) ? excludeMarkers.filter((m) => typeof m === 'string' && m) : []);
  const list = Array.isArray(nodes) ? nodes.filter((n) => n && !n.archivedAt && n.kind !== 'gpu_job') : [];
  const preCompleted = list
    .filter((n) => success(n) && eligible(n))
    .sort((a, b) => compareOrder(finishTime(b), b.id, finishTime(a), a.id));
  const firstUnexcluded = preCompleted.find((n) => !excluded.has(marker(n))) ?? null;
  const initialCandidate = firstUnexcluded ? marker(firstUnexcluded) : null;
  const older = preCompleted.filter((n) => n !== firstUnexcluded);
  if (older.length <= MAX_HISTORICAL_MARKERS) {
    return {
      initialCandidate,
      historicalSkipped: older.map(marker),
      historicalOverflow: false,
      startAt,
      nextNodeSeq: Number(project?.counters?.nextNodeSeq) || 1,
      activeIdsAtStart: [],
    };
  }
  const activeIdsAtStart = list
    .filter((n) => n.status !== 'completed')
    .slice(0, MAX_HISTORICAL_MARKERS)
    .map((n) => n.id);
  return {
    initialCandidate,
    historicalSkipped: [],
    historicalOverflow: true,
    startAt,
    nextNodeSeq: Number(project?.counters?.nextNodeSeq) || 1,
    activeIdsAtStart,
  };
}

/**
 * Record currently non-completed nodes in `policy.lateWatchIds` so that if a
 * parallel node finishes later with an earlier finishTime than `goalCursor`
 * (e.g., clock skew or synthetic timestamps), it is still checked exactly once.
 */
function trackInFlightForLateCompletions(nodes, policy) {
  const existing = Array.isArray(policy.lateWatchIds) ? policy.lateWatchIds : [];
  const set = new Set(existing);
  for (const node of nodes) {
    if (!node || node.archivedAt || node.kind === 'gpu_job') continue;
    if (node.status === 'running' || node.status === 'planned' || node.status === 'proposed') {
      set.add(node.id);
    }
  }
  if (set.size > MAX_LATE_WATCH_IDS) {
    const trimmed = [...set].slice(-MAX_LATE_WATCH_IDS);
    policy.lateWatchIds = trimmed;
  } else {
    policy.lateWatchIds = [...set];
  }
}

function isBehindCursor(policy, node) {
  const cursor = policy.goalCursor;
  if (!cursor || !Number.isFinite(cursor.time) || typeof cursor.id !== 'string') return false;
  return compareOrder(finishTime(node), node.id, cursor.time, cursor.id) <= 0;
}

function isChecked(policy, node) {
  const m = marker(node);
  if (policy.checked === m) return true;
  if (isBehindCursor(policy, node)) {
    const watch = Array.isArray(policy.lateWatchIds) ? policy.lateWatchIds : [];
    return !watch.includes(node.id);
  }
  return false;
}

function markChecked(policy, node) {
  const m = marker(node);
  policy.checked = m;
  const nodeTime = finishTime(node);
  const cursor = policy.goalCursor;
  if (!cursor || compareOrder(nodeTime, node.id, cursor.time, cursor.id) > 0) {
    policy.goalCursor = { time: nodeTime, id: String(node.id) };
  }
  if (Array.isArray(policy.lateWatchIds) && policy.lateWatchIds.includes(node.id)) {
    policy.lateWatchIds = policy.lateWatchIds.filter((id) => id !== node.id);
  }
}

function inGoalScope(node, policy) {
  const scope = policy.goalScope;
  if (!scope || typeof scope !== 'object') return true;
  const m = marker(node);
  if (scope.initialCandidate && m === scope.initialCandidate) return true;
  if (!scope.historicalOverflow) {
    const skipped = Array.isArray(scope.historicalSkipped) ? scope.historicalSkipped : [];
    return !skipped.includes(m);
  }
  if (Array.isArray(scope.activeIdsAtStart) && scope.activeIdsAtStart.includes(node.id)) return true;
  const seq = nodeSeqOf(node.id);
  if (seq > 0 && Number.isFinite(scope.nextNodeSeq) && seq >= scope.nextNodeSeq) return true;
  if (Number.isFinite(scope.startAt) && (finishTime(node) >= scope.startAt || (node.timestamps?.createdAt ?? 0) >= scope.startAt)) {
    return true;
  }
  return false;
}

function uncheckedGoalCandidates(nodes, policy) {
  trackInFlightForLateCompletions(nodes, policy);
  if (!policy.goalScope) {
    const one = latest(nodes, success);
    return one && !isChecked(policy, one) ? [one] : [];
  }
  return nodes
    .filter((node) => success(node) && eligible(node) && !isChecked(policy, node) && inGoalScope(node, policy))
    .sort((a, b) => compareOrder(finishTime(a), a.id, finishTime(b), b.id));
}

/** Read-only check used before auto.resume to see whether a new successful node still needs goalCheck. */
export function hasUncheckedGoalCandidate(nodes, policy) {
  if (!policy || !Array.isArray(nodes)) return false;
  if (!policy.goalScope) {
    const one = latest(nodes, success);
    return Boolean(one && !isChecked(policy, one));
  }
  return nodes.some((node) => success(node) && eligible(node) && !isChecked(policy, node) && inGoalScope(node, policy));
}

/** Return goal markers for every completed successful node already verified under `policy`. */
export function checkedGoalMarkers(nodes, policy) {
  if (!policy || !Array.isArray(nodes)) return [];
  const out = new Set();
  if (typeof policy.checked === 'string' && policy.checked) out.add(policy.checked);
  for (const node of nodes) {
    if (node && !node.archivedAt && node.kind !== 'gpu_job' && success(node) && eligible(node) && isChecked(policy, node)) {
      out.add(marker(node));
    }
  }
  return [...out];
}

function isAlreadyRecordedBest(policy, node) {
  return Boolean(
    policy?.goalReached === true
    && node?.id
    && policy.bestNodeId === node.id
    && (policy.bestHeadCommit ?? null) === (node.git?.headCommit ?? null),
  );
}

function capacityFull(project, nodes) {
  return nodes.filter(n => n.kind !== 'gpu_job' && !n.archivedAt && !isDeferredNode(n)).length >= (project.config.maxNodes ?? 1024);
}

/**
 * True when an `optimize`-mode run still has substantial explicitly configured
 * wall-clock budget and exploration headroom remaining, so a transient
 * `noProgress` dip after an early baseline `goalReached` must push for a fresh
 * optimization path instead of flash-stopping with >75% of the run unused.
 */
function hasSubstantialOptimizeBudget(project, policy, nodes, wallBudget) {
  if (!policy || policy.goalPolicy !== 'optimize') return false;
  if (!wallBudget || wallBudget.configured !== true) return false;
  if (insufficientWallReasonForNewNode(wallBudget)) return false;
  if (!(minWallRemainingRatio(wallBudget) > OPTIMIZE_MIN_WALL_RATIO_TO_CONTINUE)) return false;
  if (capacityFull(project, nodes)) return false;
  if ((policy.recoveries ?? 0) >= (policy.maxRecoveries ?? 0)) return false;
  const maxNudges = Math.max(2, Math.min(8, Number(policy.maxRecoveries ?? 6)));
  return (policy.optimizeNudges ?? 0) < maxNudges;
}

/** One controller owns a project tick. An intervention either handles this
 * tick (true), or explicitly hands control back to the ordinary planner. */
export function createAutonomyDriver({
  store,
  orchestrator,
  runtime = null,
  saveEvent,
  pause,
  ensureBudget,
  handleProviderBackoff,
  reviewTimeoutMs = null,
  wallBudgetOf = null,
  deferNode = null,
}) {
  async function approve(projectId, state, nodes, limit, current) {
    const project = store.getProject(projectId);
    if (!project || !current() || typeof orchestrator.approveProposal !== 'function') return false;
    if (nodes.filter(n => n.status === 'planned' && !isDeferredNode(n)).length >= limit) return false;
    // A hold on one proposal cannot block the next unrelated one.
    for (const node of nodes) {
      if (node.status !== 'proposed' || !canAutoApprove(project, node, nodes)) continue;
      try {
        await orchestrator.approveProposal(projectId, node.id, { generation: state.startedAt, isCurrent: current });
      } catch (error) {
        if (['approval_required', 'node_not_proposed', 'parent_not_ready', 'node_not_found'].includes(error.code)) continue;
        throw error;
      }
      if (!current()) return true;
      state.autonomy.lastAction = '已自动批准实验提案 ' + node.id;
      state.idleStreak = 0;
      await saveEvent(store.getProject(projectId), 'auto/approval', { nodeId: node.id });
      return true;
    }
    return false;
  }

  async function interveneOne(projectId, state, current, reason, note, forcedSource = null) {
    const policy = state.autonomy;
    if (!policy || !current()) return { handled: true, continueBatch: false };
    if (typeof orchestrator?.autonomousReview !== 'function') return { handled: false, continueBatch: false };
    const generation = state.startedAt;
    if (await ensureBudget(projectId, state, current)) return { handled: true, continueBatch: false };
    const project = store.getProject(projectId);
    if (!isAutonomousRunCurrent(project, generation)) return { handled: true, continueBatch: false };
    const nodes = store.listNodes(projectId);
    const goalCheck = reason === 'goalCheck';
    const hasWork = nodes.some(n => n.kind !== 'gpu_job' && n.status === 'running') || runnableQueue(nodes).length > 0;
    if (!goalCheck && hasWork) return { handled: false, continueBatch: false };
    const bad = latest(nodes, failed) ?? latest(nodes, unreportedCompleted);
    const launchFailure = reason === 'launchFailure';
    const source = forcedSource
      ?? (goalCheck ? uncheckedGoalCandidates(nodes, policy)[0]
        : reason === 'failed' ? bad : latest(nodes, n => n.status === 'completed' || n.status === 'failed'));
    if (goalCheck && (!source || isChecked(policy, source))) return { handled: false, continueBatch: false };
    if (reason === 'failed') {
      if (!bad || policy.handled === marker(bad)) return { handled: false, continueBatch: false };
      // Defer to an actual pending/in-flight automatic retry for this exact
      // generation + attempt instead of guessing with a fixed wall-clock delay.
      const hasLiveAutoRetry = runtime?.hasPendingAutoRetry?.(projectId, bad, generation) === true
        || hasPendingAutoRetryForStore(store, projectId, bad, generation);
      if (hasLiveAutoRetry) return { handled: true, continueBatch: false };
      const newer = nodes.some(n => n.replacesNodeId === bad.id || n.recovery?.sourceId === bad.id
        || (success(n) && finishTime(n) > finishTime(bad)));
      if (newer) return { handled: false, continueBatch: false };
    }
    if (launchFailure) {
      if (!source || !isLaunchFailureHold(source) || !eligible(source, { allowLaunchFailureHold: true })) {
        return { handled: false, continueBatch: false };
      }
      if (policy.handled === marker(source)) {
        return { handled: false, continueBatch: false };
      }
    }
    // Provider rate-limit backoff: skip paid model calls while letting already-
    // planned runnable work drain (goalCheck returns handled:false so drain runs
    // before tickOne's quotaResumeAt guard exits without planning).
    if (Number(state.quotaResumeAt) > Date.now()) {
      return { handled: !goalCheck, continueBatch: false };
    }
    // While autonomous review is in error backoff, hold off calling the ordinary
    // planner model instead of spinning tokens on fallback planning.
    if (policy.retryAt > Date.now()) return { handled: true, continueBatch: false };
    const wallBudget = typeof wallBudgetOf === 'function' ? wallBudgetOf(project, state) : null;
    const optimizeCanKeepExploring = hasSubstantialOptimizeBudget(project, policy, nodes, wallBudget);
    const stop = async (code, message) => {
      if (current()) {
        policy.lastAction = message;
        state.lastPlanSkip = message;
        await pause(projectId, code, { note: message });
      }
      return { handled: true, continueBatch: false };
    };
    if (reason === 'noProgress' && source && isAlreadyRecordedBest(policy, source)
      && uncheckedGoalCandidates(nodes, policy).length === 0
      && !optimizeCanKeepExploring) {
      return stop('goalReached', policy.lastAction || '目标已达成，当前无更多可探索的优化方案。');
    }
    const insufficientWallCode = !goalCheck ? insufficientWallReasonForNewNode(wallBudget) : null;
    if (insufficientWallCode) {
      const code = policy.goalReached ? 'goalReached' : insufficientWallCode;
      return stop(code, '剩余墙钟时间不足 2 分钟，不再新开恢复节点，保留当前最优成果收尾。');
    }
    if (!goalCheck && policy.recoveries >= policy.maxRecoveries) {
      return stop('recoveryExhausted', '本轮自主恢复次数已用完，已保留实验记录。');
    }
    if (!source) {
      if (reason === 'failed' || goalCheck) return { handled: false, continueBatch: false };
      return stop('recoveryBlocked', '没有可安全复用的实验结果，请检查节点状态和资源归属。');
    }
    const attempt = policy.recoveries + 1;
    const resumedInfo = policy.operatorResumedAfterBlocked;
    const resumedAfterBlocked = Boolean(
      !goalCheck
      && resumedInfo
      && Number.isFinite(Number(resumedInfo.resumedAt))
      && finishTime(source) < Number(resumedInfo.resumedAt),
    );
    const detail = { reason, sourceId: source.id, attempt, generation };
    const write = async (type, data) => {
      if (current()) await saveEvent(store.getProject(projectId), type, { ...detail, ...data });
    };
    const timeoutMs = typeof reviewTimeoutMs === 'function' ? reviewTimeoutMs(project, state) : undefined;
    const context = {
      ...detail,
      note,
      isCurrent: current,
      ...(timeoutMs ? { timeoutMs } : {}),
      ...(wallBudget ? { wallBudget } : {}),
      ...(resumedAfterBlocked ? { operatorResumedAfterBlocked: true, operatorResumedAt: Number(resumedInfo.resumedAt) } : {}),
    };
    const backoff = async (error) => {
      if (!current()) return { handled: true, continueBatch: false };
      if (error?.code === 'cycle_busy' || error?.code === 'stale_basis') return { handled: true, continueBatch: false };
      if (await ensureBudget(projectId, state, current)) return { handled: true, continueBatch: false };
      if (error?.code === 'auto_stopped' || error?.code === 'auto_budget_exhausted') return { handled: true, continueBatch: false };
      if (error?.code === 'max_nodes') return stop('maxNodes', String(error.message || '项目已达到节点容量上限。').slice(0, 350));
      if (error?.code === 'recovery_exhausted') return stop('recoveryExhausted', String(error.message || '本轮自主恢复次数已用完。').slice(0, 350));
      // Never authorize further paid model actions while a timed-out review has
      // unconfirmed disposal or unsettled usage accounting.
      if (error?.unsettledBilling === true || error?.code === 'autonomous_review_unsettled') {
        const why = String(error?.message || '自主评审超时且停止或费用未确认，已暂停。').slice(0, 350);
        return stop('recoveryBlocked', why);
      }
      if (typeof handleProviderBackoff === 'function' && await handleProviderBackoff(projectId, state, error, current)) {
        const stillRunningRateBackoff = goalCheck && state.status === 'running' && Number(state.quotaResumeAt) > Date.now();
        return { handled: !stillRunningRateBackoff, continueBatch: false };
      }
      policy.reviewFailures += 1;
      const why = String(error?.message || '无法生成新的恢复方案').slice(0, 350);
      if (policy.reviewFailures >= MAX_REVIEW_ERRORS || error?.code === 'recovery_blocked') {
        return stop('recoveryBlocked', why);
      }
      policy.retryAt = Date.now() + 15_000 * (2 ** (policy.reviewFailures - 1));
      policy.lastAction = '暂时无法完成自主评审，将自动重试。' + why;
      await write('auto/recovery_backoff', { retryAt: policy.retryAt, code: error?.code ?? 'review_error' });
      return { handled: true, continueBatch: false };
    };
    let decision;
    let watchdogTimer = null;
    try {
      const reviewPromise = Promise.resolve().then(() => orchestrator.autonomousReview(projectId, context));
      reviewPromise.catch(() => {});
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        // Outer watchdog safety net above runRole's own timeout + settle budget.
        const outerMs = timeoutMs + 15_000;
        decision = await Promise.race([
          reviewPromise,
          new Promise((_, reject) => {
            watchdogTimer = setTimeout(() => {
              if (current()) Promise.resolve(orchestrator?.cancelProjectRuns?.(projectId)).catch(() => {});
              const err = new LabError('autonomous_review_unsettled', `autonomous review exceeded ${Math.round(outerMs / 1000)}s watchdog`, 504);
              err.unsettledBilling = true;
              reject(err);
            }, outerMs);
            watchdogTimer.unref?.();
          }),
        ]);
      } else {
        decision = await reviewPromise;
      }
    } catch (error) { return backoff(error); } finally {
      if (watchdogTimer) clearTimeout(watchdogTimer);
    }
    if (!current()) return { handled: true, continueBatch: false };
    state.throttledStreak = 0;
    state.transportFailureStreak = 0;
    if (await ensureBudget(projectId, state, current)) return { handled: true, continueBatch: false };
    const fresh = store.getProject(projectId);
    if (!isAutonomousRunCurrent(fresh, generation)) return { handled: true, continueBatch: false };
    const live = store.getNode(projectId, source.id);
    if (!live || !eligible(live, { allowLaunchFailureHold: launchFailure }) || marker(live) !== marker(source)) return { handled: true, continueBatch: false };
    const explanation = clampNote(decision?.reason ?? '', 1200);
    const record = { decision: decision?.action, runId: decision?.runId, note: explanation };
    if (decision?.action === 'achieved' && decision.sourceId === live.id && success(live) && decision.evidence) {
      const alreadyBest = isAlreadyRecordedBest(policy, live);
      markChecked(policy, live);
      policy.goalReached = true;
      policy.bestNodeId = live.id;
      policy.bestHeadCommit = live.git?.headCommit ?? null;
      policy.bestGoal = autonomyGoal(fresh);
      policy.bestRunId = decision.runId ?? null;
      policy.lastAction = explanation;
      policy.evidence = decision.evidence;
      policy.reviewFailures = 0;
      if (!alreadyBest) {
        await write('auto/goal_reached', { ...record, evidence: decision.evidence, headCommit: policy.bestHeadCommit });
      }
      const liveNodesAfterAchieved = store.listNodes(projectId);
      const freshWallBudget = typeof wallBudgetOf === 'function' ? wallBudgetOf(fresh, state) : wallBudget;
      if (!goalCheck && reason === 'noProgress'
        && hasSubstantialOptimizeBudget(fresh, policy, liveNodesAfterAchieved, freshWallBudget)) {
        const nextNudge = (policy.optimizeNudges ?? 0) + 1;
        policy.optimizeNudges = nextNudge;
        policy.handled = marker(live);
        const nudgeGuidance = `当前已有基线结果 ${live.id}，但 optimize 模式仍剩余大量墙钟预算（约 ${Math.round((freshWallBudget.remainingWallMs ?? 0) / 60_000)} 分钟）；请勿冻结停机，立即围绕更高性能算法/底层融合路径提出新实验分支。`;
        policy.lastDecision = nudgeGuidance;
        policy.lastAction = nudgeGuidance;
        policy.pendingDecisionFollowUp = {
          id: decision.runId ? `${decision.runId}:opt-nudge:${nextNudge}` : `${generation}:opt-nudge:${nextNudge}`,
          generation,
          attempt,
          at: Date.now(),
        };
        state.idleStreak = state.errorStreak = 0;
        state.planSkipUntil = 0;
        await write('auto/decision', { ...record, decision: 'continue', optimizeNudge: nextNudge, note: nudgeGuidance });
        return { handled: true, continueBatch: false };
      }
      if (policy.goalPolicy === 'stop' || !goalCheck) {
        return stop('goalReached', explanation);
      }
      return { handled: false, continueBatch: true };
    }
    if ((decision?.action === 'infeasible' || decision?.action === 'plateau') && decision.sourceId === live.id && decision.evidence) {
      if (goalCheck) markChecked(policy, live);
      policy.reviewFailures = 0;
      if (decision.action === 'plateau') {
        const liveNodesNow = store.listNodes(projectId);
        const liveWorkInFlight = liveNodesNow.some((n) => n.kind !== 'gpu_job' && !n.archivedAt && n.status === 'running')
          || runnableQueue(liveNodesNow).length > 0;
        if (liveWorkInFlight) {
          const deferredNote = `并行分支仍在运行/排队，暂缓判定收益平台期，等待在跑分支收尾评审：${explanation}`;
          policy.lastAction = deferredNote;
          await write('auto/goal_check', { ...record, decision: 'continue', plateauDeferredForInFlight: true, note: deferredNote });
          return { handled: false, continueBatch: true };
        }
      }
      const eventType = decision.action === 'infeasible' ? 'auto/goal_infeasible' : 'auto/goal_plateau';
      const pauseCode = decision.action === 'infeasible' ? 'goalInfeasible' : 'goalPlateau';
      await write(eventType, { ...record, evidence: decision.evidence });
      return stop(pauseCode, explanation);
    }
    if (decision?.action === 'blocked') {
      if (goalCheck && hasWork) {
        markChecked(policy, live);
        policy.lastAction = explanation;
        await write('auto/goal_check', record);
        return { handled: false, continueBatch: true };
      }
      return stop('recoveryBlocked', explanation || '此操作需要额外授权。');
    }
    if (decision?.action === 'continue') {
      policy.lastAction = explanation;
      if (goalCheck) {
        markChecked(policy, live);
        policy.reviewFailures = 0;
        await write('auto/goal_check', record);
        return { handled: false, continueBatch: true };
      }
      // Steering decisions (needUserDecision / noProgress) use their own bounded
      // budget so non-node course corrections do not prematurely exhaust maxRecoveries,
      // while failed-node recoveries still count against recoveries.
      if (reason === 'needUserDecision' || reason === 'noProgress') {
        const nextSteering = (policy.steeringDecisions ?? 0) + 1;
        const maxSteering = Math.max(12, policy.maxRecoveries * 3);
        if (nextSteering > maxSteering) {
          return stop('recoveryExhausted', '本轮自主决策引导次数已用完，已保留实验记录。');
        }
        policy.steeringDecisions = nextSteering;
      } else {
        policy.recoveries = attempt;
      }
      policy.handled = marker(live);
      policy.operatorResumedAfterBlocked = null;
      policy.lastDecision = explanation;
      policy.pendingDecisionFollowUp = {
        id: decision.runId ?? `${generation}:${attempt}`,
        generation,
        attempt,
        at: Date.now(),
      };
      state.idleStreak = state.errorStreak = 0;
      state.planSkipUntil = 0;
      await write('auto/decision', record);
      return { handled: true, continueBatch: false };
    }
    if (!ACTIONS.has(decision?.action) || decision.sourceId !== live.id) {
      return backoff(new Error('自主评审返回的实验来源或方案无效。'));
    }
    const latestNodes = store.listNodes(projectId);
    const latestHasWork = latestNodes.some(n => n.kind !== 'gpu_job' && n.status === 'running') || runnableQueue(latestNodes).length > 0;
    // In optimize mode, normal next-step exploration belongs to L1 Lead, not
    // auto-recovery's bounded failure-recovery quota. When goalCheck returns an
    // `alternative` suggestion in optimize mode, record it as steering guidance
    // and let Lead plan without consuming a recovery slot.
    if (goalCheck && policy.goalPolicy === 'optimize' && decision.action === 'alternative') {
      markChecked(policy, live);
      policy.reviewFailures = 0;
      policy.lastDecision = explanation;
      policy.lastAction = explanation;
      await write('auto/goal_check', { ...record, decision: 'continue', delegatedToLead: true });
      return { handled: false, continueBatch: true };
    }
    if (goalCheck && (latestHasWork || capacityFull(fresh, latestNodes) || attempt > policy.maxRecoveries)) {
      markChecked(policy, live);
      policy.lastAction = explanation;
      await write('auto/goal_check', record);
      return { handled: false, continueBatch: true };
    }
    if (capacityFull(fresh, latestNodes)) return stop('maxNodes', '项目已达到节点容量上限。');
    const postReviewWall = typeof wallBudgetOf === 'function' ? wallBudgetOf(fresh, state) : wallBudget;
    const postReviewInsufficientCode = insufficientWallReasonForNewNode(postReviewWall);
    if (postReviewInsufficientCode) {
      if (goalCheck) {
        markChecked(policy, live);
        policy.lastAction = explanation;
        await write('auto/goal_check', { ...record, skippedRecoveryNearDeadline: true });
        return { handled: false, continueBatch: true };
      }
      const code = policy.goalReached ? 'goalReached' : postReviewInsufficientCode;
      return stop(code, '剩余墙钟时间不足 2 分钟，跳过新开恢复节点，保留当前最优成果。');
    }
    // Reserve before the kernel write. Generation + attempt is the idempotency
    // key, so a crash cannot mint a second node or refund a spent recovery.
    policy.recoveries = attempt;
    policy.lastAction = explanation;
    await write('auto/recovery_started', record);
    if (!current()) return { handled: true, continueBatch: false };
    try {
      const result = await orchestrator.createRecoveryNode(projectId, {
        ...context,
        sourceRevision: live.rev,
        runId: decision.runId ?? null,
        reason: explanation || context.reason,
        kind: decision.action,
        title: decision.title,
        prompt: decision.prompt,
        needs: decision.needs,
        ...(decision.timeboxMinutes != null ? { timeboxMinutes: decision.timeboxMinutes } : {}),
      });
      if (!current()) return { handled: true, continueBatch: false };
      if (launchFailure && live.status === 'planned' && typeof deferNode === 'function') {
        await deferNode(projectId, live.id, `superseded by recovery node ${result.node.id} after repeated launch failures`).catch(() => {});
      }
      policy.handled = marker(live);
      policy.operatorResumedAfterBlocked = null;
      policy.optimizeNudges = 0;
      if (goalCheck) markChecked(policy, live);
      policy.reviewFailures = 0;
      policy.retryAt = 0;
      policy.lastAction = result.node.id + ' · ' + explanation;
      state.idleStreak = state.errorStreak = state.leadFailureStreak = 0;
      state.planSkipUntil = state.leadBackoffUntil = 0;
      await write('auto/recovery_created', { ...record, nodeId: result.node.id });
      return { handled: true, continueBatch: false };
    } catch (error) { return backoff(error); }
  }

  async function intervene(projectId, state, current, reason, note = '', forcedSource = null) {
    if (reason !== 'goalCheck') {
      const outcome = await interveneOne(projectId, state, current, reason, note, forcedSource);
      return outcome.handled;
    }
    const policy = state.autonomy;
    if (!policy || !current()) return true;
    let checkedThisTick = 0;
    while (current() && checkedThisTick < MAX_GOAL_CHECKS_PER_TICK) {
      const candidates = uncheckedGoalCandidates(store.listNodes(projectId), policy);
      if (candidates.length === 0) return false;
      const outcome = await interveneOne(projectId, state, current, 'goalCheck', note, candidates[0]);
      if (outcome.handled) return true;
      if (!outcome.continueBatch) return false;
      checkedThisTick += 1;
    }
    if (!current()) return true;
    // If more unchecked in-generation results remain beyond this tick's bound,
    // pause dispatch/planning until the next tick finishes verifying them.
    return uncheckedGoalCandidates(store.listNodes(projectId), policy).length > 0;
  }

  return { approve, intervene };
}
