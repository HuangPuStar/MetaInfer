/** Shared lifecycle invariants for Local, Cluster and OpenSandbox.
 * The kernel owns all node writes. The physical backend is the only authority
 * for cleanup. Neither an elapsed TTL nor a missing process proves release.
 */
import { isDeepStrictEqual } from 'node:util';
import { LabError } from '../git-engine.js';
import { costOfUsage } from '../models.js';
import { isAutoGenerationCurrent, isCappedDrainPaused, currentAutoWindowWallMs, currentAutoActiveWallMs } from '../dispatch/project-request.js';
import { reportFault } from '../observability/faults.js';
import { captureAttemptRecovery } from './retry-context.js';

export const attemptKey = (projectId, nodeId) => JSON.stringify([projectId, nodeId]);
export const isTerminal = status => ['completed', 'failed', 'cancelled'].includes(status);
export const stopStatus = kind => ['cancel', 'cancelled', 'preempted', 'requeue', 'dispose'].includes(kind) ? 'cancelled' : 'failed';
export const deadlinePassed = (node, hardEnd, now) => now >= Math.min(
  Number.isFinite(hardEnd) ? hardEnd : Infinity,
  Number.isFinite(node?.deadlineAt) ? node.deadlineAt : Infinity,
);
export function lifecycleFault(scope, error, entry) {
  reportFault(`runtime.${scope}`, error, {
    projectId: entry?.projectId, nodeId: entry?.nodeId ?? entry?.id,
    attempt: entry?.attempt ?? entry?.owner?.currentAttempt ?? entry?.currentAttempt,
  });
}

/** Derive in-memory identity only from the committed request, never from an
 * untrusted result or a later re-read after the project lock was released. */
export function scopeOf(node) {
  return structuredClone({
    currentAttempt: node.currentAttempt ?? 0, sessionId: node.sessionId, anchorSessionId: node.anchorSessionId,
    execution: node.execution, needs: node.needs, timeboxMs: node.timeboxMs,
    worktreePath: node.git?.worktreePath, branch: node.git?.branch,
    lease: node.lease, claim: node.claim, admission: node.admission,
    reservationId: node.hostBudgetReservation?.reservationId ?? node.hostBudgetReservation?.id,
  });
}

export function sameOwner(node, expected, released = false) {
  if (!node || !expected) return false;
  const actual = scopeOf(node);
  if (!released) return isDeepStrictEqual(actual, expected);
  if (node.claim !== undefined || node.admission !== undefined || node.lease !== undefined || node.resourcesHeld !== undefined) return false;
  return isDeepStrictEqual(actual, { ...expected, claim: undefined, admission: undefined, lease: undefined });
}

/** Called inside node/started's project lock, before the first external effect. */
export function openAttempt(node, { project, lease, sessionId, anchorSessionId, selection, now, autoGeneration }) {
  if (!isAutoGenerationCurrent(project, autoGeneration, now)) throw new LabError('auto_stopped', 'Automatic run stopped before launch.', 409);
  if (node.status !== 'planned' || !lease || node.claim?.leaseId !== lease.leaseId
      || lease.projectId !== project.id || lease.nodeId !== node.id) {
    throw new LabError('host_budget_permit', 'No matching admission claim for this launch.', 409);
  }
  const timebox = node.timeboxMs ?? project.config.nodeTimeoutMinutes * 60000;
  let projectWallEndAt = Infinity;
  const autoCfg = project.config?.auto;
  const autoState = project.autoState;
  const enforceAutoWall = project.mode === 'auto'
    && autoCfg?.hardWallClockStop !== false
    && (autoState?.status === 'running' || autoState?.status === 'waiting' || isCappedDrainPaused(project, now));
  if (enforceAutoWall) {
    const maxWindow = Number(autoCfg?.maxWallClockMs);
    const hasWindowStart = autoState?.windowWallTracked === true
      || (Number.isFinite(autoState?.segmentStartedAt) && autoState.segmentStartedAt > 0)
      || (Number.isFinite(Number(autoState?.windowActiveWallMs)) && Number(autoState.windowActiveWallMs) > 0)
      || (Number.isFinite(Number(autoState?.startedAt)) && Number(autoState.startedAt) > 1_000_000_000_000);
    if (hasWindowStart && Number.isFinite(maxWindow) && maxWindow > 0) {
      const usedWindow = currentAutoWindowWallMs(autoState, now);
      const remainingWindow = maxWindow - usedWindow;
      projectWallEndAt = Math.min(projectWallEndAt, now + Math.max(0, remainingWindow));
    }
    const maxTotal = Number(autoCfg?.maxTotalWallClockMs);
    if (Number.isFinite(maxTotal) && maxTotal > 0) {
      const usedTotal = currentAutoActiveWallMs(autoState, now);
      const remainingTotal = maxTotal - usedTotal;
      projectWallEndAt = Math.min(projectWallEndAt, now + Math.max(0, remainingTotal));
    }
  }
  const deadlineAt = Math.floor(Math.min(
    now + timebox,
    Number.isFinite(lease.hardEndAt) ? lease.hardEndAt : Infinity,
    projectWallEndAt,
  ));
  if (!Number.isSafeInteger(timebox) || timebox <= 0 || !Number.isSafeInteger(deadlineAt) || deadlineAt <= now) {
    throw new LabError('host_deadline', 'Admission or project wall-clock deadline elapsed.', 409);
  }
  const attempt = (node.currentAttempt ?? 0) + 1;
  if (lease.forAttempt !== undefined && lease.forAttempt !== attempt) throw new LabError('host_budget_permit', 'Stale admission generation.', 409);
  node.currentAttempt = attempt;
  if (Object.hasOwn(node, 'attempt')) node.attempt = attempt;
  node.sessionId = sessionId;
  node.anchorSessionId = anchorSessionId;
  node.status = 'running';
  node.modelResolved = structuredClone(selection);
  node.resourcesHeld = Object.fromEntries(Object.entries(node.needs ?? {}).filter(([key]) => key !== 'machines'));
  node.deadlineAt = deadlineAt;
  node.timestamps = { ...node.timestamps, startedAt: now, lastActivityAt: now, completedAt: null };
  const model = { provider: selection.provider, model: selection.model, source: selection.source ?? 'user' };
  for (const key of ['reasoningEffort', 'profileId', 'effortFallbackFrom']) if (selection[key]) model[key] = selection[key];
  // Preserve any still-present terminal diagnostics on the previous attempt
  // before clearing the node fields below (retry() normally captured them first).
  if (Array.isArray(node.attempts) && node.attempts.length > 0) captureAttemptRecovery(node);
  node.attempts = [...(node.attempts ?? []), { index: attempt, attempt, sessionId, anchorSessionId, startedAt: now,
    status: 'running', model, ...(autoGeneration != null ? { autoGeneration } : {}) }];
  for (const field of ['error', 'termination', 'resourceWait', 'hostBudgetCleanup', 'leaseTtlWarning', 'executionThreadId',
    'cleanup', 'executionRun', 'report', 'reportText', 'remote', 'dispatchHold']) delete node[field];
  return deadlineAt;
}

export function closeAttempt(node, status, stopReason, now, error = undefined) {
  const row = node.attempts?.at(-1);
  if (row && (row.index ?? row.attempt) === node.currentAttempt && row.sessionId === node.sessionId && row.endedAt == null) {
    Object.assign(row, { status, stopReason, endedAt: now }, error === undefined ? {} : { error });
  }
  node.timestamps = { ...node.timestamps, completedAt: now, lastActivityAt: now };
}

export function applyUsage(project, node, usage) {
  node.usage = structuredClone(usage);
  const attempt = node.attempts?.at(-1);
  const cost = costOfUsage(project, node.modelResolved ?? node.model, usage);
  if (attempt && attempt.sessionId === node.sessionId) {
    attempt.usage = node.usage;
    attempt.costUsd = cost.usd;
    attempt.priced = cost.priced;
  }
  const total = (node.attempts ?? []).reduce((sum, row) => sum + (row.costUsd ?? 0), 0);
  node.costUsd = total > 0 ? total : cost.usd;
  node.costPriced = cost.priced || total > 0;
}

export function releaseConfirmed(value) {
  return value?.released === true && value.held !== true && value.ok !== false
    && (value.status === undefined || value.status === 'released');
}

/** The same release transaction for a normal exit, a stop and a recovery.
 * Each step is fenced across awaits. The physical adapter can only authorize
 * release with a positive proof. The terminal writer records a hold even when
 * release fails. A failed finalizer leaves the durable reservation for retry.
 * hold() is optional: a Host writer records its pending phase in commit().
 */
export async function settleAttempt(entry, { own, physical, release, commit, finalize, hold }) {
  let proof;
  own(false);
  try {
    proof = await physical();
  } catch (error) {
    lifecycleFault('physical-cleanup', error, entry);
    proof = { verifiedClean: false, code: 'CLEANUP_UNKNOWN', leftover: ['Physical cleanup could not be confirmed'] };
  }
  own(false);
  let raw = null;
  if (proof?.verifiedClean === true) {
    try { raw = await release(proof); }
    catch (error) { lifecycleFault('release', error, entry); }
    own(false);
  }
  const clean = proof?.verifiedClean === true && releaseConfirmed(raw);
  const reason = proof?.verifiedClean !== true ? proof?.code ?? 'CLEANUP_UNRESOLVED' : 'ADMISSION_RELEASE_UNCONFIRMED';
  if (commit) await commit({ proof, clean, reason });
  if (!clean) {
    lifecycleFault('cleanup-pending', Object.assign(new Error(reason), { code: reason }), entry);
    if (hold) await hold(reason);
    return { released: false, held: true, reason };
  }
  own(true);
  if (finalize) {
    let final;
    try { final = await finalize(); }
    catch (error) { lifecycleFault('finalize', error, entry); }
    if (!releaseConfirmed(final)) {
      lifecycleFault('finalize-pending', new Error(final?.reason ?? 'Host budget still reserved'), entry);
      return { released: false, held: true, reason: 'HOST_BUDGET_RELEASE_UNCONFIRMED' };
    }
  }
  return { released: true };
}

/** The backfill callback never governs cleanup. Only signal for the same
 * finished generation; a stale completion must not wake a replacement. */
export function notifyTerminal(store, entry, callback) {
  const row = store.getNode(entry.projectId, entry.nodeId);
  if (typeof callback !== 'function' || !isTerminal(row?.status) || entry.notified
    || (row.currentAttempt ?? 0) !== (entry.owner?.currentAttempt ?? entry.attempt ?? 0)
    || row.sessionId !== (entry.owner?.sessionId ?? entry.sessionId)) return;
  entry.notified = true;
  try {
    const result = callback(entry.projectId, entry.nodeId, structuredClone(row.termination ?? null));
    if (result?.then) Promise.resolve(result).catch(error => lifecycleFault('on-terminated', error, entry));
  } catch (error) { lifecycleFault('on-terminated', error, entry); }
}
