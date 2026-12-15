/** Recover durable owners, never reconstruct a worker, a remote lease or a
 * successful cleanup from the absence of an in-memory activation. */
import { isDeepStrictEqual } from 'node:util';
import { LabError } from '../git-engine.js';
import { isClusterOrFleetNode, hasActiveLogicHold } from '../reconcile.js';
import { isSandboxNode } from '../gc.js';
import { attemptKey, closeAttempt, scopeOf, sameOwner, settleAttempt, lifecycleFault,
  releaseConfirmed, isTerminal, notifyTerminal } from './attempt-lifecycle.js';
import { verifyHostCleanup } from './host-cleanup.js';
import { inspectLocalDevice, localRecoveryCandidate } from './local-device-recovery.js';

const minute = 60000;
const minutes = (n, fallback) => (Number.isFinite(n) && n > 0 ? n : fallback) * minute;
const hasFootprint = n => Boolean(n.claim || n.hostBudgetReservation || n.lease || n.admission || n.resourcesHeld !== undefined || n.hostBudgetGate || n.hostBudgetCleanup?.verifiedClean === false);
const leaseIds = n => [...new Set([n.lease?.leaseId, n.lease?.id, n.admission?.leaseId, n.admission?.id,
  n.claim?.leaseId, n.hostBudgetReservation?.bound?.leaseId].filter(id => id != null && id !== ''))];

export function createHostRecovery({ ctx, store, kernel, git, hostAdmission, active, hostEnd, hostChange, hostAutoUpgrade, onTerminated }) {
  const pending = new Map();
  async function reconcile(stored, now, action, idleMs = 0, expectedRevision) {
    const { projectId, id: nodeId } = stored;
    const key = attemptKey(projectId, nodeId);
    const task = pending.get(key);
    if (task) {
      if (action === 'cancel') throw new LabError('cleanup_in_progress', 'A cleanup check is already running.', 409);
      return false;
    }
    const initial = structuredClone(stored), owner = scopeOf(initial);
    const record = initial.hostBudgetReservation;
    const entry = { projectId, nodeId, owner, autoGeneration: initial.attempts?.at(-1)?.autoGeneration };
    const ghost = initial.status === 'running', planned = initial.status === 'planned';
    const external = isClusterOrFleetNode(initial);
    const protectedDevice = Boolean(initial.lease?.devicePolicy || initial.admission?.devicePolicy);
    const raw = initial.lease ?? initial.admission;
    const ids = leaseIds(initial);
    const receipt = initial.hostBudgetCleanup;
    const scope = { expectedAttempt: owner.currentAttempt, expectedSessionId: owner.sessionId ?? null,
      expectedReservationId: record?.reservationId ?? null, ...(ids.length === 1 ? { expectedLeaseId: ids[0] } : {}) };
    const held = reason => { throw new LabError('cleanup_unconfirmed', reason, 409); };
    // Never settle a remote lease through the local reaper. Only a positively
    // identified live broker can acknowledge it, including after a restart.
    if (isSandboxNode(initial) || initial.sandbox || hasActiveLogicHold(initial, now) || initial.hostBudgetGate
      || active.has(key) || (external && ghost) || (external && !raw && !receipt?.verifiedClean)
      || ((external || protectedDevice) && ids.length !== 1 && !receipt?.verifiedClean)
      || ((external || protectedDevice) && ids.length > 1)) return false;
    if (planned && (!record || record.effectStarted !== false || !['reserved', 'bound'].includes(record.state))) return false;
    if (receipt && (receipt.sessionId !== initial.sessionId || (receipt.attempt ?? 0) !== (initial.currentAttempt ?? 0))) return false;
    const coldCandidate = !external && protectedDevice && isTerminal(initial.status) && raw?.broker === 'local-pool';
    const restartHeld = initial.termination?.reconciledAfterRestart && initial.termination.verifiedClean !== true;
    if (restartHeld && (external || (protectedDevice && !coldCandidate))) return false;
    let coldGuard;
    if (external && !planned && !['cleanup-pending', 'release-pending'].includes(receipt?.phase) && receipt?.verifiedClean !== true) return false;
    const own = released => {
      const n = store.getNode(projectId, nodeId);
      if (!sameOwner(n, owner, released) || hasActiveLogicHold(n, now) || isSandboxNode(n) || n.hostBudgetGate
        || active.has(key) || (!released && (n.status !== initial.status || !isDeepStrictEqual(n.hostBudgetReservation, record)
          || !isDeepStrictEqual(n.hostBudgetCleanup, receipt)))) held('Attempt changed while checking cleanup.');
      return n;
    };
    const physical = async () => {
      own(false);
      if (planned || (receipt?.verifiedClean === true && !raw && !initial.claim && initial.resourcesHeld === undefined)) {
        return { verifiedClean: true, at: now, leftover: [] };
      }
      if (coldCandidate && hostAdmission.coldDeviceGuard) {
        coldGuard = await hostAdmission.coldDeviceGuard(initial);
        own(false);
        if (coldGuard !== null) {
          if (!coldGuard || !localRecoveryCandidate(initial) || !coldGuard()
            || !initial.git?.worktreePath || await git.verifyWorktree(store.getProject(projectId), initial) !== initial.git.worktreePath) {
            held('Local device owner or worktree could not be verified.');
          }
          own(false);
          return inspectLocalDevice(ctx, initial);
        }
      }
      if (restartHeld && protectedDevice) held('Restarted device owner requires an independent physical check.');
      if (initial.cleanup?.verifiedClean && receipt?.phase === 'release-pending'
          && (!initial.remote || initial.cleanup.remoteLeaseId === raw?.leaseId)) return structuredClone(initial.cleanup);
      // A path stored in a journal is not by itself authorization to reap.
      // Match the registered checkout again before any process side effects.
      const project = store.getProject(projectId);
      if (typeof git.verifyWorktree === 'function') {
        const actual = await git.verifyWorktree(project, initial);
        if (actual !== initial.git?.worktreePath) held('Worktree changed before reaping.');
      }
      own(false);
      return verifyHostCleanup({ ctx, hostAdmission, node: initial, lease: raw, owner: () => own(false), previous: initial.cleanup });
    };
    const release = async proof => {
      if (coldGuard) {
        // No raw local token survived this boot. The durable lease remains
        // exclusive until the node CAS; never re-register it for execution.
        return {released:proof.deviceRecovery?.leaseId === raw.leaseId && coldGuard()};
      }
      if (!raw && !initial.claim && receipt?.verifiedClean) return { released: true };
      const result = await hostAdmission.release(projectId, nodeId, structuredClone(raw), scope);
      if (releaseConfirmed(result)) return result;
      // Local non-device pool leases live only in this Host. A cold restart
      // can have no raw owner for a *proven clean* purely logical slot.
      if (!external && !protectedDevice && result?.reason === 'unknown Host raw owner'
        && (!record || record.brokerId === 'local-pool')) return { released: true };
      return result;
    };
    const commit = async ({ clean, proof }) => {
      if (!clean) return; // do not erase identity or replace an existing hold
      await store.withProjectLock(projectId, async () => {
        await kernel.executor.ensureRecoveredLocked?.(projectId);
        const project = store.getProject(projectId), node = structuredClone(own(false));
        if (coldGuard && (!localRecoveryCandidate(node) || node.rev !== initial.rev || !coldGuard())) {
          held('Local device ownership changed while confirming cleanup.');
        }
        if (Number.isInteger(expectedRevision) && project.revision !== expectedRevision) throw new LabError('stale_basis', 'Cancellation revision changed.', 409);
        if (ghost) {
          const cancel = action === 'cancel';
          node.status = cancel ? 'cancelled' : node.kind === 'merge' ? 'planned' : 'failed';
          closeAttempt(node, cancel ? 'cancelled' : 'failed', cancel ? 'cancelled' : 'ghost', now);
          if (node.status === 'failed') node.error = { code: 'ghost_attempt', stage: 'run', at: now, message: 'Host worker missing; local resources reconciled.' };
          else delete node.error;
          if (node.status !== 'planned') node.termination = { ...proof, kind: cancel ? 'cancel' : 'ghost', requestedAt: now, killedAt: now };
        }
        for (const field of ['lease', 'claim', 'admission', 'resourceWait', 'resourcesHeld', 'leaseTtlWarning']) delete node[field];
        node.deadlineAt = null;
        node.cleanup = proof;
        node.hostBudgetCleanup = { attempt: owner.currentAttempt, sessionId: owner.sessionId, verifiedClean: true, at: now };
        if (node.termination) node.termination = { ...node.termination, ...proof, verifiedClean: true };
        if (coldGuard && node.termination) {
          if (node.termination.code === initial.cleanup?.code) delete node.termination.code;
          node.termination.proofScope = 'local-device-recovered';
        }
        const result = await store.withWritePermit(() => kernel.executor.commitLocked(projectId, {
          actor: { kind: 'system', id: 'reaper' }, expectedProjectRevision: project.revision, basis: node.rev ?? 0,
          mutations: [{ op: 'node.put', nodeId, node, eventType: action === 'cancel' ? 'node/cancelled'
            : ghost && node.status === 'failed' ? 'node/failed' : 'node/ownership_cleared', eventData: { action, idleMs } }],
        }));
        if (!result.ok) held(result.message ?? 'Kernel rejected cleanup.');
      });
    };
    pending.set(key, entry);
    try {
      const clean = await settleAttempt(entry, { own, physical, release, commit,
        finalize: () => record ? hostAdmission.finalize(projectId, nodeId) : { released: true } });
      if (!clean.released) return false;
      const node = store.getNode(projectId, nodeId);
      if (isTerminal(node?.status) && !node.cleanup?.deviceRecovery) {
        notifyTerminal(store, entry, onTerminated);
        if (node.status === 'failed' && !ghost && !node.hostBudgetReservation) await hostAutoUpgrade(entry, node.error?.stage ?? 'run');
      }
      return true;
    } finally { pending.delete(key); }
  }

  async function sweepGhostAttempts(now = Date.now()) {
    const outcomes = [];
    for (const project of store.listProjects()) {
      const cfg = project.config ?? {}, routing = cfg.routing ?? {};
      const ghostTtl = Math.min(Math.max(5 * minute, minutes(cfg.leaseTtlMinutes, 30)), minutes(routing.orphanRunningMinutes, Infinity));
      const terminalTtl = minutes(cfg.terminalReservationTtlMinutes, 2);
      for (const node of store.listNodes(project.id)) {
        if (isSandboxNode(node) || node.sandbox || hasActiveLogicHold(node, now)) continue;
        const entry = active.get(attemptKey(project.id, node.id));
        const last = node.timestamps?.lastActivityAt ?? node.timestamps?.startedAt ?? node.hostBudgetReservation?.createdAt
          ?? node.hostBudgetReservation?.bound?.grantedAt ?? node.timestamps?.updatedAt ?? now;
        const idleMs = Math.max(0, now - last);
        let action;
        try {
          if (entry) {
            if (entry.phase !== 'running' || node.status !== 'running' || idleMs < minutes(routing.silentWorkerMinutes, Infinity)) continue;
            await hostEnd(entry, 'timeout', { message: `worker produced no activity for ${Math.round(idleMs / minute)} minutes` });
            action = 'silent_worker_ended';
          } else {
            if (node.status === 'running' && idleMs >= ghostTtl) action = node.kind === 'merge' ? 'merge_requeued' : 'freed';
            else if (node.status === 'planned' && idleMs >= minutes(cfg.reservationNoEffectTtlMinutes, 5) && node.hostBudgetReservation?.effectStarted === false) action = 'no_effect_released';
            else if (isTerminal(node.status) && hasFootprint(node) && idleMs >= terminalTtl) action = 'terminal_released';
            else continue;
            if (!await reconcile(node, now, action, idleMs)) continue;
          }
          outcomes.push({ projectId: project.id, nodeId: node.id, action, idleMs });
        } catch (error) { lifecycleFault('reconcile', error, node); }
      }
    }
    return outcomes;
  }

  async function sweepLeaseTtl(now = Date.now()) {
    const outcomes = [];
    for (const entry of [...active.values()]) {
      if (entry.phase !== 'running') continue;
      const { projectId, nodeId } = entry;
      const project = store.getProject(projectId), n = store.getNode(projectId, nodeId);
      if (!project || !sameOwner(n, entry.owner) || n.status !== 'running') continue;
      const ttlMs = Number(project.config?.leaseTtlMinutes ?? 30) * minute;
      if (!Number.isFinite(ttlMs) || ttlMs <= 0) continue;
      const idleMs = Math.max(0, now - (n.timestamps?.lastActivityAt ?? n.timestamps?.startedAt ?? now));
      if (idleMs < Math.round(ttlMs * 2 / 3)) continue;
      try {
        if (!n.leaseTtlWarning) {
          await hostChange(entry, 'node/lease_idle_warning', next => { next.leaseTtlWarning = { at: now, idleMs, ttlMs }; });
          outcomes.push({ projectId, nodeId, action: 'warned', idleMs });
        }
        if (idleMs >= ttlMs) {
          const result = await hostEnd(entry, 'failure', { message: `lease TTL expired: no activity for ${Math.round(idleMs / minute)} minutes` });
          outcomes.push({ projectId, nodeId, action: result?.startOutcome?.status === 'held' ? 'held' : 'released', idleMs });
        }
      } catch (error) { lifecycleFault('lease-ttl', error, entry); }
    }
    return outcomes;
  }
  return { sweepLeaseTtl, sweepGhostAttempts, cancelGhost: (node, expectedRevision) => reconcile(node, Date.now(), 'cancel', 0, expectedRevision) };
}
