/** Live, generation-checked Host quota changes. Physical leases cannot be resized. */
import { isDeepStrictEqual } from 'node:util';
import { LabError } from '../git-engine.js';
import { attemptKey as keyOf, lifecycleFault } from './attempt-lifecycle.js';
const hostCopy = structuredClone;

export function createReservationLifecycle({ active, deadlines, store, kernel, hostAdmission, hostEnd, requireProject, requireNode }) {
  /**
   * Extend a running node's timebox in place while keeping the Host admission
   * scope (`entry.owner.timeboxMs`) and deadline watchdog synchronized.
   */
  function canExtendTimebox(projectId, node) {
    const entry = active.get(keyOf(projectId, node.id));
    return entry?.phase === 'running' && !entry.done && !entry.terminating && entry.owner?.sessionId === node.sessionId
      && entry.owner.currentAttempt === node.currentAttempt && entry.owner.timeboxMs === node.timeboxMs
      && Date.now() < node.deadlineAt && entry.rawAdmissionLease?.broker === 'local-pool';
  }
  function extendTimebox(projectId, nodeId, timeboxMs, deadlineAt, sessionId) {
    const key = keyOf(projectId, nodeId);
    const entry = active.get(key);
    if (sessionId !== undefined && entry?.owner?.sessionId !== sessionId) return;
    if (entry?.owner && Number.isFinite(timeboxMs) && timeboxMs > 0) {
      entry.owner.timeboxMs = timeboxMs;
    }
    if (entry?.node && Number.isFinite(timeboxMs) && timeboxMs > 0) {
      entry.node.timeboxMs = timeboxMs;
      if (Number.isFinite(deadlineAt)) entry.node.deadlineAt = deadlineAt;
    }
    if (Number.isFinite(deadlineAt) && deadlines.has(key)) {
      deadlines.set(key, deadlineAt);
    }
  }

  /**
   * L2-2: shrink a running node's reservation in place. Only decreases are
   * accepted (an increase needs a new admission, see requeueWithNeeds); brokers
   * with fixed physical leases (`cluster`, `sandbox-admission`) cannot shrink
   * in place and reject with `shrink_requires_readmission` so physical occupancy
   * stays truthful. Re-calling with the already-committed vector reconciles any
   * in-memory mirror after a partial failure.
   */
  async function shrinkNeeds(projectId, nodeId, needs, reason = 'needs_shrunk') {
    const current = requireNode(projectId, nodeId);
    if (current.status !== 'running') throw new LabError('node_not_running', `node ${nodeId} is ${current.status}`, 409);
    const before = { ...(current.needs ?? {}) };
    const increases = Object.keys(needs ?? {}).some((key) => Number(needs[key] ?? 0) > Number(before[key] ?? 0));
    if (increases) {
      throw new LabError('needs_increase_requires_readmission',
        'needs may only shrink while the node is running; an increase needs a new admission', 409);
    }
    // Pin the exact owner BEFORE any await so a cancel+retry onto attempt N+1
    // during capability precheck or lock wait can never be shrunk by this call.
    const expectedOwner = {
      expectedAttempt: current.currentAttempt ?? 0,
      expectedSessionId: current.sessionId ?? null,
      expectedReservationId: current.hostBudgetReservation?.reservationId ?? null,
      expectedLeaseId: current.lease?.leaseId ?? current.admission?.leaseId ?? current.hostBudgetReservation?.bound?.leaseId ?? null,
    };
    const rawBrokerId = current.admission?.broker ?? current.lease?.broker ?? current.hostBudgetReservation?.bound?.brokerId ?? current.hostBudgetReservation?.brokerId ?? null;
    if (rawBrokerId === 'cluster' || rawBrokerId === 'sandbox-admission' || current.lease?.devicePolicy) {
      throw new LabError(
        'shrink_requires_readmission',
        `broker ${rawBrokerId} holds a physical lease that cannot shrink in place; requeue to re-admit`,
        409,
      );
    }
    if (typeof hostAdmission?.canShrink === 'function') {
      const cap = await hostAdmission.canShrink(projectId, nodeId);
      if (cap?.ok !== true) {
        throw new LabError(
          cap?.code ?? 'shrink_requires_readmission',
          cap?.reason ?? 'current lease cannot shrink in place; requeue to re-admit',
          409,
        );
      }
    }
    const shrunkResources = {};
    for (const [key, value] of Object.entries(needs ?? {})) {
      const amount = Number(value ?? 0);
      if (key === 'machines' || !Number.isFinite(amount) || amount <= 0) continue;
      shrunkResources[key] = amount;
    }
    let committedNode = null;
    let liveEntry = null;
    let shrinkGate = null;
    let settleShrink = null;
    let persistedOnNodeDespiteError = null;
    let needsProjectAck = false;
    const ownerMatches = (node) => {
      if (!node || node.status !== 'running') return false;
      const curLeaseId = node.lease?.leaseId ?? node.admission?.leaseId ?? node.hostBudgetReservation?.bound?.leaseId ?? null;
      return (node.currentAttempt ?? 0) === expectedOwner.expectedAttempt
        && (node.sessionId ?? null) === expectedOwner.expectedSessionId
        && (node.hostBudgetReservation?.reservationId ?? null) === expectedOwner.expectedReservationId
        && curLeaseId === expectedOwner.expectedLeaseId;
    };
    const hasUnackedShrinkCommit = (proj, node) => {
      if (Number.isInteger(node?.rev) && node.rev > (proj?.revision ?? 0)) return true;
      if (typeof store.readEventsAfter === 'function') {
        const tail = store.readEventsAfter(projectId, proj?.counters?.eventSeq ?? 0);
        if (tail.some((ev) => ev?.type === 'node/needs_shrunk' && ev?.nodeId === nodeId && ev?.commit)) return true;
      }
      return false;
    };
    const syncLiveEntryToNode = (entry, node) => {
      if (!entry || !node) return;
      entry.owner.needs = hostCopy(node.needs);
      if (node.admission !== undefined) entry.owner.admission = hostCopy(node.admission);
      if (node.lease !== undefined) entry.owner.lease = hostCopy(node.lease);
      if (entry.rawAdmissionLease && entry.rawAdmissionLease.resources !== undefined) {
        entry.rawAdmissionLease.resources = { ...shrunkResources };
      }
      if (entry.node) {
        entry.node.needs = hostCopy(node.needs);
        if (node.admission !== undefined) entry.node.admission = hostCopy(node.admission);
        if (node.lease !== undefined) entry.node.lease = hostCopy(node.lease);
      }
      if (typeof hostAdmission?.shrink === 'function') {
        entry.mirrorPending = { resources: { ...shrunkResources }, expectedOwner };
      }
    };
    try {
      await store.withProjectLock(projectId, async () => {
        const freshProject = requireProject(projectId);
        const fresh = requireNode(projectId, nodeId);
        if (fresh.status !== 'running') throw new LabError('node_not_running', `node ${nodeId} is ${fresh.status}`, 409);
        if (!ownerMatches(fresh)) {
          throw new LabError('host_budget_held', 'node admission owner changed before shrink commit', 409);
        }
        const candidateEntry = active.get(keyOf(projectId, nodeId));
        if (candidateEntry && (candidateEntry.owner?.currentAttempt ?? 0) === expectedOwner.expectedAttempt
          && (candidateEntry.owner?.sessionId ?? null) === expectedOwner.expectedSessionId) {
          if (candidateEntry.done || candidateEntry.terminating || !['preparing', 'running', 'idle'].includes(candidateEntry.phase)) {
            throw new LabError('node_not_running', `node ${nodeId} is already ${candidateEntry.phase}`, 409);
          }
          if (candidateEntry.shrinking) {
            throw new LabError('shrink_in_progress', `node ${nodeId} already has a shrink in progress`, 409);
          }
          liveEntry = candidateEntry;
        }
        const freshBefore = { ...(fresh.needs ?? {}) };
        if (Object.keys(needs ?? {}).some((key) => Number(needs[key] ?? 0) > Number(freshBefore[key] ?? 0))) {
          throw new LabError('needs_increase_requires_readmission',
            'needs may only shrink while the node is running; an increase needs a new admission', 409);
        }
        const next = structuredClone(fresh);
        next.needs = { ...needs };
        // V4-13: keep every durable footprint (hostBudgetReservation, admission,
        // lease, resourcesHeld) aligned with the shrunk vector so snapshot() sees
        // zero conflicts and subsequent dispatches can use the freed quota.
        if (next.hostBudgetReservation && typeof next.hostBudgetReservation === 'object') {
          const resources = { ...shrunkResources };
          next.hostBudgetReservation = { ...next.hostBudgetReservation, resources };
        }
        if (next.admission && typeof next.admission === 'object' && next.admission.resources !== undefined) {
          next.admission = { ...next.admission, resources: { ...shrunkResources } };
        }
        if (next.lease && typeof next.lease === 'object' && next.lease.resources !== undefined) {
          next.lease = { ...next.lease, resources: { ...shrunkResources } };
        }
        if (next.resourcesHeld !== undefined) {
          const held = { ...next.resourcesHeld };
          for (const key of Object.keys(held)) {
            const released = Math.max(0, Number(freshBefore[key] ?? 0) - Number(needs?.[key] ?? 0));
            // Keep the key at 0 instead of deleting it: release/cleanup paths treat
            // a missing resourcesHeld as "no reservation" and would skip the
            // hand-back of the raw lease.
            held[key] = Math.max(0, Number(held[key] ?? 0) - released);
          }
          next.resourcesHeld = held;
        }
        const changed = !isDeepStrictEqual(fresh.needs, next.needs)
          || !isDeepStrictEqual(fresh.resourcesHeld, next.resourcesHeld)
          || !isDeepStrictEqual(fresh.hostBudgetReservation, next.hostBudgetReservation)
          || !isDeepStrictEqual(fresh.admission, next.admission)
          || !isDeepStrictEqual(fresh.lease, next.lease);
        needsProjectAck = !changed && hasUnackedShrinkCommit(freshProject, fresh);

        // Register the shrink gate on liveEntry BEFORE the first visible write
        // (`commitLocked` writes the node before `saveProject` resolves). Any
        // concurrent hostFinish/hostEnd/hostChange now waits across the entire
        // commit + recovery + mirror window, while an earlier `canShrink` pause
        // still never deadlocks `cancel + retry`.
        if (liveEntry && (changed || needsProjectAck || typeof hostAdmission?.shrink === 'function')) {
          shrinkGate = new Promise((resolve) => { settleShrink = resolve; });
          liveEntry.shrinking = shrinkGate;
        }

        if (changed) {
          let result;
          try {
            result = await store.withWritePermit(() => kernel.executor.commitLocked(projectId, {
              actor: { kind: 'system', id: 'lease' },
              causeId: `shrink:${nodeId}`,
              expectedProjectRevision: freshProject.revision,
              ...(Number.isInteger(fresh.rev) ? { basis: fresh.rev } : {}),
              mutations: [{ op: 'node.put', nodeId, node: next, eventType: 'node/needs_shrunk',
                eventData: { reason, before: freshBefore, after: next.needs, released: Object.keys(freshBefore).filter((key) => Number(freshBefore[key] ?? 0) > Number(needs?.[key] ?? 0)) } }],
            }));
          } catch (commitError) {
            // If `saveNode` already persisted our shrunk vector for this exact
            // owner before a subsequent `saveProject` transiently threw, sync
            // `liveEntry` and reconcile broker/budget mirrors BEFORE releasing
            // `entry.shrinking` so concurrent worker settlement preserves its
            // report, terminal status, and quota — while STILL rethrowing so an
            // unconfirmed `saveProject` write is never reported as `ok: true`.
            const afterFail = store.getNode(projectId, nodeId);
            if (ownerMatches(afterFail)
              && isDeepStrictEqual(afterFail.needs, next.needs)
              && isDeepStrictEqual(afterFail.resourcesHeld, next.resourcesHeld)
              && isDeepStrictEqual(afterFail.hostBudgetReservation, next.hostBudgetReservation)
              && isDeepStrictEqual(afterFail.admission, next.admission)
              && isDeepStrictEqual(afterFail.lease, next.lease)) {
              syncLiveEntryToNode(liveEntry, hostCopy(afterFail));
              persistedOnNodeDespiteError = commitError;
              return;
            }
            throw commitError;
          }
          if (result.ok !== true) throw new LabError(result.code ?? 'needs_shrink_failed', result.message ?? 'shrink failed', 409);
        }
        committedNode = hostCopy(requireNode(projectId, nodeId));
        syncLiveEntryToNode(liveEntry, committedNode);
      });
      if (needsProjectAck) {
        // A prior shrink persisted `saveNode` + redo event, then failed in
        // `saveProject`. Re-run kernel recovery to acknowledge that exact commit
        // on the project record without emitting a duplicate `node/needs_shrunk`.
        if (typeof kernel?.executor?.recover !== 'function') {
          throw new LabError('shrink_ack_unconfirmed', 'shrink node write is not yet acknowledged on the project record; retry shrinkNeeds', 409);
        }
        await kernel.executor.recover(projectId);
        if (kernel?.isLoaded?.(projectId) && typeof kernel.reload === 'function') {
          kernel.reload(projectId);
        }
        const ackProject = requireProject(projectId);
        const ackNode = requireNode(projectId, nodeId);
        if (!ownerMatches(ackNode)) {
          throw new LabError('host_budget_held', 'node admission owner changed during shrink acknowledgment', 409);
        }
        if (hasUnackedShrinkCommit(ackProject, ackNode)) {
          throw new LabError('shrink_ack_unconfirmed', 'shrink commit remains unacknowledged on the project record; retry shrinkNeeds', 409);
        }
        syncLiveEntryToNode(liveEntry, hostCopy(ackNode));
      }
      if (typeof hostAdmission?.shrink === 'function') {
        try {
          const mirror = await hostAdmission.shrink(projectId, nodeId, shrunkResources, expectedOwner);
          if (mirror?.ok === true) {
            if (liveEntry) liveEntry.mirrorPending = null;
          } else if (!persistedOnNodeDespiteError) {
            throw new LabError(
              mirror?.code ?? 'shrink_mirror_failed',
              mirror?.reason ?? 'durable shrink committed but broker/budget mirror failed to update; retry shrinkNeeds to reconcile',
              409,
            );
          }
        } catch (mirrorError) {
          if (!persistedOnNodeDespiteError) throw mirrorError;
          lifecycleFault('shrink-mirror', mirrorError, liveEntry);
        }
      }
      if (persistedOnNodeDespiteError) {
        throw persistedOnNodeDespiteError;
      }
      return { ok: true, node: hostCopy(requireNode(projectId, nodeId)), revision: requireProject(projectId).revision };
    } finally {
      if (liveEntry && shrinkGate && liveEntry.shrinking === shrinkGate) liveEntry.shrinking = null;
      settleShrink?.();
    }
  }
  /**
   * Apply new resource needs to a running node by re-admitting it: the current
   * attempt is terminated (audited), the node goes back to planned with the new
   * needs, and the scheduler/admission will acquire the right resources.
   */
  async function requeueWithNeeds(projectId, nodeId, needs, reason = 'needs_changed') {
    const node = requireNode(projectId, nodeId);
    if (node.status !== 'running') throw new LabError('node_not_running', `node ${nodeId} is ${node.status}`, 409);
    const entry = active.get(keyOf(projectId, nodeId));
    if (!entry) throw new LabError('node_not_running', `node ${nodeId} has no live Host attempt to requeue`, 409);
    const ended = await hostEnd(entry, 'requeue', { message: `needs changed to ${JSON.stringify(needs)}; the attempt is requeued`, reason });
    if (ended?.status === 'held' || ended?.startOutcome?.status === 'held') {
      return {
        ok: false,
        code: ended.code ?? ended.startOutcome?.code ?? 'HOST_CLEANUP_UNCONFIRMED',
        message: 'previous attempt cleanup is unconfirmed; the node stays as it is',
      };
    }
    const current = requireNode(projectId, nodeId);
    if (current.status !== 'cancelled' || current.termination?.kind !== 'requeue'
      || current.sessionId !== node.sessionId || current.currentAttempt !== node.currentAttempt || current.hostBudgetReservation || current.lease) {
      throw new LabError('requeue_conflict', `node ${nodeId} changed to ${current.status} while requeueing`, 409);
    }
    const next = structuredClone(current);
    next.status = 'planned';
    next.needs = needs;
    next.deadlineAt = null;
    next.requeued = { at: Date.now(), previousAttempt: current.currentAttempt ?? 0, reason };
    delete next.error;
    delete next.termination;
    delete next.cleanup;
    next.timestamps = { ...(next.timestamps ?? {}), runnableAt: Date.now(), startedAt: null, completedAt: null, lastActivityAt: Date.now() };
    const result = await kernel.executor.commit(projectId, {
      actor: { kind: 'system', id: 'requeue' },
      causeId: `requeue:${nodeId}`,
      ...(Number.isInteger(next.rev) ? { basis: next.rev } : {}),
      mutations: [{ op: 'node.put', nodeId, node: next, eventType: 'node/requeued', eventData: { reason, needs, previousAttempt: next.requeued.previousAttempt } }],
    });
    if (result.ok !== true) throw new LabError(result.code ?? 'requeue_failed', result.message ?? 'requeue failed', 409);
    return { ok: true, node: hostCopy(requireNode(projectId, nodeId)), revision: requireProject(projectId).revision };
  }
  return { canExtendTimebox, extendTimebox, shrinkNeeds, requeueWithNeeds };
}
