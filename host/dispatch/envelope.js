import { reportFault } from '../observability/faults.js';
/**
 * The kernel's dispatch safety envelope (WP P3.1). Not pluggable.
 *
 * `submit(decision)` is the only way a dispatch strategy changes anything.
 * For `start` it enforces, in order:
 *   1. well-formed decision (types.js validateDecision);
 *   2. node is runnable at the current revision and not changed since `basis`;
 *   3. lease is fresh in this process (no double spend) and `broker.verify`
 *      confirms it is live and issued for exactly this node;
 *   4. policy allows the actor to start this node;
 *   5. commit point: executor commits `node.claim` (node leaves the runnable set);
 *   6. launch through the runtime; on failure the lease and the claim are
 *      released and the node is held back with exponential backoff.
 * Every rejection releases the lease (a rejected start must not leak GPUs) and
 * is recorded as a `dispatch/rejected` event, so every decision is explainable.
 */
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { startOutcomeOf, validateDecision } from './types.js';
import { hasContradictorySandboxOwnership } from './budget-broker.js';
import { holdsResources, sandboxAdmissionBlock, sandboxProfileOf } from '../sandbox-state.js';
import { basisFor, createIntent, intentId, intentMutation } from '../kernel/intent.js';

const LAUNCH_BACKOFF_BASE_MS = 30_000;
const LAUNCH_BACKOFF_MAX_MS = 30 * 60_000;
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled']);
const SETTLED_LEASE_LIMIT = 2048;
const USED_LEASE_LIMIT = 4096;
/**
 * Shared in-flight per-lease transition state keyed by broker object so two
 * envelopes (or two concurrent submits on the same envelope) sharing a broker
 * mutually exclude in-flight `verify..commit` starts and `release..finalize`
 * settlements on the same `leaseId` without blocking unrelated leases.
 */
const sharedBrokerLeaseTransitions = new WeakMap();
/** Bounded set of leaseIds already cleanly released+finalized per broker object. */
const sharedBrokerSettledLeases = new WeakMap();

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function brokerTransitionsFor(broker) {
  if (!broker || typeof broker !== 'object') return null;
  let map = sharedBrokerLeaseTransitions.get(broker);
  if (!map) {
    map = new Map();
    sharedBrokerLeaseTransitions.set(broker, map);
  }
  return map;
}

function brokerSettledSetFor(broker) {
  if (!broker || typeof broker !== 'object') return null;
  let set = sharedBrokerSettledLeases.get(broker);
  if (!set) {
    set = new Set();
    sharedBrokerSettledLeases.set(broker, set);
  }
  return set;
}

function markBrokerLeaseSettled(broker, leaseId) {
  if (!leaseId) return;
  const set = brokerSettledSetFor(broker);
  if (!set) return;
  if (set.has(leaseId)) set.delete(leaseId);
  set.add(leaseId);
  if (set.size > SETTLED_LEASE_LIMIT) set.delete(set.keys().next().value);
}

function isBrokerLeaseSettled(broker, leaseId) {
  if (!leaseId) return false;
  return brokerSettledSetFor(broker)?.has(leaseId) === true;
}

function brokerMatches(candidate, brokerId) {
  return !candidate || !brokerId || candidate === brokerId;
}

/**
 * Mirror `host-budget-writer.js` durable release blockers so no release path
 * ever drops `raw` when persistent settlement would reject with `budget_held`.
 */
function hasDurableCleanupBlocker(node, expected = null) {
  if (!node || typeof node !== 'object') return true;
  if (node.status === 'running' || node.claim || node.admission || node.sandboxGate) return true;
  if (holdsResources(node) || sandboxAdmissionBlock(node)) return true;
  if (node.resourcesHeld !== undefined) return true;
  if (node.lease && !(node.lease.state === 'released' && node.lease.verifiedClean === true)) return true;
  if (node.termination?.verifiedClean === false) return true;
  if (node.sandbox?.cancelRequested === true) return true;
  if (node.dispatchHold?.reason === 'sandbox_held') return true;
  if (hasContradictorySandboxOwnership(node, expected)) return true;
  if (node.sandbox?.bindingId && (node.sandbox.verifiedClean !== true || !['released', 'noCapacity'].includes(node.sandbox.state))) {
    return true;
  }
  return false;
}

function isUnlaunchedCurrentDecisionBinding(item, { projectId, targetNodeId, brokerId, leaseId, broker }) {
  if (!item || item.id !== targetNodeId) return false;
  if (typeof brokerId !== 'string' || !brokerId) return false;
  const snapLease = leaseId && typeof broker?.snapshot === 'function'
    ? (broker.snapshot() ?? []).find((row) => row?.leaseId === leaseId) ?? null
    : null;
  const expectedScope = {
    projectId,
    nodeId: targetNodeId,
    leaseId,
    launchGeneration: snapLease?.launchGeneration ?? item.hostBudgetReservation?.bound?.launchGeneration,
    profile: snapLease?.profile ?? item.execution?.sandboxProfile,
  };
  if (item.status !== 'planned' || hasDurableCleanupBlocker(item, expectedScope)) return false;
  const reservation = item.hostBudgetReservation;
  if (!reservation || reservation.state !== 'bound') return false;
  if (reservation.brokerId !== brokerId) return false;
  const bound = reservation.bound;
  if (!bound || bound.leaseId !== leaseId || bound.brokerId !== brokerId) return false;
  // Cluster marks external intent BEFORE acquiring from the coordinator; once
  // bound with an explicit leaseId and zero attempt/session/worker launch,
  // coordinator-confirmed release can safely settle the unstarted binding.
  // All other brokers reject effectStarted=true on planned unlaunched nodes.
  if (reservation.effectStarted === true && (brokerId !== 'cluster' || bound.brokerId !== 'cluster')) return false;
  if (bound.attempt !== undefined || bound.sessionId !== undefined) return false;
  if ((item.currentAttempt ?? 0) !== (reservation.baseAttempt ?? 0)) return false;
  if ((item.sessionId ?? null) !== (reservation.baseSessionId ?? null)) return false;
  // Require the current broker instance to prove it issued this exact reservation
  // token for `(projectId, targetNodeId)` so cold/foreign reservations fail closed.
  if (typeof broker?.tokenFor !== 'function') return false;
  const token = broker.tokenFor(leaseId);
  return Boolean(
    token
    && token.reservationId === reservation.reservationId
    && token.projectId === projectId
    && token.nodeId === targetNodeId
    && token.brokerId === brokerId
    && (reservation.effectStarted !== true || token.brokerId === 'cluster'),
  );
}

function nodeOwnsLease(item, brokerId, leaseId, { excludeDecisionId = null, projectId = null, targetNodeId = null, broker = null } = {}) {
  if (!item || typeof item !== 'object' || !leaseId) return false;
  if (
    item.claim?.leaseId === leaseId
    && brokerMatches(item.claim.broker, brokerId)
    && (!excludeDecisionId || item.claim.decisionId !== excludeDecisionId)
  ) {
    return true;
  }
  if (
    item.admission?.leaseId === leaseId
    && brokerMatches(item.admission.broker, brokerId)
  ) {
    return true;
  }
  const leaseObjId = item.lease?.leaseId ?? item.lease?.id ?? null;
  if (
    leaseObjId === leaseId
    && brokerMatches(item.lease?.broker, brokerId)
    && (!TERMINAL_STATUSES.has(item.status) || hasDurableCleanupBlocker(item))
  ) {
    return true;
  }
  if (
    item.hostBudgetReservation?.bound?.leaseId === leaseId
    && brokerMatches(item.hostBudgetReservation.bound.brokerId, brokerId)
  ) {
    if (isUnlaunchedCurrentDecisionBinding(item, { projectId, targetNodeId, brokerId, leaseId, broker })) {
      return false;
    }
    return true;
  }
  return false;
}

/**
 * @param {object} deps
 * @param {string} deps.projectId
 * @param {object} deps.executor kernel executor
 * @param {object} deps.projection kernel projection
 * @param {Map<string, object>} deps.brokers
 * @param {{ start(projectId: string, nodeId: string, opts: {lease: object, decisionId: string}): Promise<void>,
 *           preempt?(projectId: string, nodeId: string, opts: object): Promise<void> }} deps.launcher
 * @param {{ authorize(actor: object, action: string, target: object): {ok: boolean, code?: string} }} [deps.policy]
 * @param {() => number} [deps.clock]
 */
export function createDispatchEnvelope({ projectId, executor, projection, brokers, launcher, policy = null, clock = Date.now }) {
  /** `${brokerId}:${leaseId}` -> decisionId currently owning or having used the lease in this envelope. */
  const usedLeases = new Map();

  function leaseKeyOf(lease) {
    if (!lease || typeof lease.leaseId !== 'string' || !lease.leaseId) return null;
    return `${lease.broker ?? ''}:${lease.leaseId}`;
  }

  function recordUsedLease(key, decisionId) {
    if (!key) return;
    if (usedLeases.has(key)) usedLeases.delete(key);
    usedLeases.set(key, decisionId);
    if (usedLeases.size <= USED_LEASE_LIMIT) return;
    for (const candidateKey of usedLeases.keys()) {
      if (candidateKey === key) continue;
      const sep = candidateKey.indexOf(':');
      const brokerId = sep >= 0 ? candidateKey.slice(0, sep) : '';
      const leaseId = sep >= 0 ? candidateKey.slice(sep + 1) : candidateKey;
      const broker = brokerId ? brokers.get(brokerId) ?? null : null;
      if (isBrokerLeaseSettled(broker, leaseId) || !projectionOwnsLease(brokerId || null, leaseId)) {
        usedLeases.delete(candidateKey);
        if (usedLeases.size <= USED_LEASE_LIMIT) return;
      }
    }
    while (usedLeases.size > USED_LEASE_LIMIT) {
      const oldest = usedLeases.keys().next().value;
      if (oldest === undefined || oldest === key) break;
      usedLeases.delete(oldest);
    }
  }

  function readAuthoritativeNode(nodeId) {
    if (!nodeId) return undefined;
    if (typeof executor?.readDurableNode === 'function') {
      return executor.readDurableNode(projectId, nodeId);
    }
    return projection?.getNode?.(projectId, nodeId);
  }

  function collectAuthoritativeNodes(broker, leaseId, targetNodeId = null) {
    const token = leaseId && typeof broker?.tokenFor === 'function' ? broker.tokenFor(leaseId) : null;
    const snap = leaseId && typeof broker?.snapshot === 'function'
      ? (broker.snapshot() ?? []).find((row) => row?.leaseId === leaseId) ?? null
      : null;
    const extraIds = [targetNodeId, token?.nodeId, snap?.nodeId].filter(Boolean);
    if (typeof executor?.findDurableLeaseNodes === 'function') {
      return {
        candidates: executor.findDurableLeaseNodes(projectId, leaseId, { extraNodeIds: extraIds, includeArchived: true }),
        token,
        snap,
      };
    }
    const seenIds = new Set();
    const candidates = [];
    const addNode = (item) => {
      if (!item?.id || seenIds.has(item.id)) return;
      seenIds.add(item.id);
      candidates.push(item);
    };
    if (typeof executor?.listDurableNodes === 'function') {
      for (const item of executor.listDurableNodes(projectId, { includeArchived: true }) ?? []) {
        addNode(item);
      }
    }
    if (typeof projection?.listNodes === 'function') {
      for (const item of projection.listNodes(projectId) ?? []) {
        addNode(item);
      }
    }
    for (const extraNodeId of extraIds) {
      if (seenIds.has(extraNodeId)) continue;
      addNode(readAuthoritativeNode(extraNodeId));
      addNode(projection?.getNode?.(projectId, extraNodeId));
    }
    return { candidates, token, snap };
  }

  async function ensureRecoveredForRelease() {
    if (typeof executor?.ensureRecovered !== 'function') return { ok: true };
    try {
      await executor.ensureRecovered(projectId);
      return { ok: true };
    } catch (error) {
      return { ok: false, message: String(error?.message ?? error) };
    }
  }

  function projectionOwnsLease(brokerId, leaseId, excludeDecisionId = null, targetNodeId = null) {
    if (!leaseId) return false;
    const broker = brokerId ? brokers.get(brokerId) ?? null : null;
    const { candidates, token, snap } = collectAuthoritativeNodes(broker, leaseId, targetNodeId);
    if ((token?.projectId && token.projectId !== projectId) || (snap?.projectId && snap.projectId !== projectId)) {
      return true;
    }
    for (const item of candidates) {
      if (nodeOwnsLease(item, brokerId, leaseId, { excludeDecisionId, projectId, targetNodeId, broker })) return true;
    }
    return false;
  }

  function brokerTransitionOf(lease) {
    const leaseId = lease?.leaseId;
    if (typeof leaseId !== 'string' || !leaseId) return null;
    const broker = lease?.broker ? brokers.get(lease.broker) ?? null : null;
    return brokerTransitionsFor(broker)?.get(leaseId) ?? null;
  }

  function hasOtherStarter(state, decisionId) {
    if (!state?.starting || state.starting.size === 0) return false;
    for (const id of state.starting) {
      if (id !== decisionId) return true;
    }
    return false;
  }

  function acquireSharedTransition(lease, mode, decisionId) {
    const leaseId = lease?.leaseId;
    if (typeof leaseId !== 'string' || !leaseId) return { ok: true, release: () => {} };
    const broker = lease?.broker ? brokers.get(lease.broker) ?? null : null;
    const map = brokerTransitionsFor(broker);
    if (!map) return { ok: true, release: () => {} };
    const existing = map.get(leaseId);
    if (mode === 'starting') {
      if (existing?.releasing) return { ok: false, reason: 'releasing', release: () => {} };
      const state = existing ?? { starting: new Set(), releasing: false };
      state.starting.add(decisionId);
      map.set(leaseId, state);
    } else {
      if (existing?.releasing) return { ok: false, reason: 'releasing', release: () => {} };
      if (hasOtherStarter(existing, decisionId)) return { ok: false, reason: 'starting', release: () => {} };
      const state = existing ?? { starting: new Set(), releasing: false };
      state.releasing = true;
      map.set(leaseId, state);
    }
    let done = false;
    return {
      ok: true,
      release: () => {
        if (done) return;
        done = true;
        const cur = map.get(leaseId);
        if (!cur) return;
        if (mode === 'starting') cur.starting.delete(decisionId);
        if (mode === 'releasing') cur.releasing = false;
        if (cur.starting.size === 0 && !cur.releasing) map.delete(leaseId);
      },
    };
  }

  function nodeBlocksExplicitRelease(item, brokerId, leaseId, broker) {
    if (!item || typeof item !== 'object' || !leaseId) return null;
    if (item.claim?.leaseId === leaseId && brokerMatches(item.claim.broker, brokerId)) {
      return 'lease is claimed by an active start';
    }
    if (item.admission?.leaseId === leaseId && brokerMatches(item.admission.broker, brokerId)) {
      return 'lease is held by an active admission';
    }
    const snapLease = leaseId && typeof broker?.snapshot === 'function'
      ? (broker.snapshot() ?? []).find((row) => row?.leaseId === leaseId) ?? null
      : null;
    const expectedScope = {
      projectId,
      nodeId: item.id,
      leaseId,
      launchGeneration: snapLease?.launchGeneration ?? item.admission?.launchGeneration ?? item.hostBudgetReservation?.bound?.launchGeneration,
      profile: snapLease?.profile ?? item.admission?.profile ?? item.execution?.sandboxProfile,
    };
    const leaseObjId = item.lease?.leaseId ?? item.lease?.id ?? null;
    if (leaseObjId === leaseId && brokerMatches(item.lease?.broker, brokerId)) {
      if (
        !TERMINAL_STATUSES.has(item.status)
        || hasDurableCleanupBlocker(item, expectedScope)
      ) {
        return 'lease is still owned by an active or uncleaned node';
      }
    }
    if (
      item.hostBudgetReservation?.bound?.leaseId === leaseId
      && brokerMatches(item.hostBudgetReservation.bound.brokerId, brokerId)
    ) {
      if (hasDurableCleanupBlocker(item, expectedScope)) {
        return 'lease is owned by an active or uncleaned node';
      }
      if (TERMINAL_STATUSES.has(item.status)) {
        if (item.hostBudgetReservation.effectStarted === true) {
          const cleanup = item.hostBudgetCleanup;
          const localClean = cleanup?.verifiedClean === true
            && cleanup.attempt === (item.currentAttempt ?? 0)
            && cleanup.sessionId === item.sessionId;
          if (!(item.sandbox?.verifiedClean === true || item.termination?.verifiedClean === true || localClean)) {
            return 'lease external cleanup is unconfirmed';
          }
        }
        return null;
      }
      if (item.status === 'planned') {
        if (isUnlaunchedCurrentDecisionBinding(item, { projectId, targetNodeId: item.id, brokerId, leaseId, broker })) {
          return null;
        }
        return 'lease has active or unverified Host reservation binding';
      }
      return 'lease owner node is not clean or terminal';
    }
    return null;
  }

  function checkExplicitReleaseAllowed(brokerId, leaseId, broker) {
    const shared = brokerTransitionOf({ broker: brokerId, leaseId });
    if (shared?.releasing) {
      return { ok: false, code: 'release_in_progress', message: 'lease is already being released' };
    }
    if (shared?.starting && shared.starting.size > 0) {
      return { ok: false, code: 'lease_active', message: 'lease is currently being started' };
    }
    const { candidates, token, snap } = collectAuthoritativeNodes(broker, leaseId, null);
    if ((token?.projectId && token.projectId !== projectId) || (snap?.projectId && snap.projectId !== projectId)) {
      return { ok: false, code: 'lease_foreign', message: 'lease belongs to another project' };
    }
    for (const item of candidates) {
      const blockedReason = nodeBlocksExplicitRelease(item, brokerId, leaseId, broker);
      if (blockedReason) {
        return { ok: false, code: 'lease_active', message: blockedReason };
      }
    }
    return { ok: true };
  }

  function isLeaseOwnedByOther(lease, decisionId, targetNodeId = null) {
    const leaseId = lease?.leaseId;
    if (typeof leaseId !== 'string' || !leaseId) return false;
    const broker = lease?.broker ? brokers.get(lease.broker) ?? null : null;
    if (isBrokerLeaseSettled(broker, leaseId)) return true;
    const key = leaseKeyOf(lease);
    if (key && usedLeases.has(key) && usedLeases.get(key) !== decisionId) return true;
    const shared = brokerTransitionOf(lease);
    if (shared && (shared.releasing || hasOtherStarter(shared, decisionId))) return true;
    return projectionOwnsLease(lease?.broker ?? null, leaseId, decisionId, targetNodeId);
  }

  async function record(actor, type, data, nodeId = undefined) {
    await executor.commit(projectId, { actor, mutations: [{ op: 'event.record', type, nodeId, data }] });
  }

  async function finalize(broker, leaseId) {
    if (typeof broker?.finalizeRelease !== 'function') return { released: true };
    try { return await broker.finalizeRelease(leaseId); } catch (fault) { reportFault('dispatch/envelope.finalize:410', fault); return { released: false, held: true }; }
  }

  async function rejectStart(actor, decision, decisionId, code, message, { releaseLease = true } = {}) {
    if (releaseLease && Boolean(decision.lease?.leaseId)) {
      const recovered = await ensureRecoveredForRelease();
      if (!recovered.ok) {
        try {
          await record(actor, 'dispatch/held', { decisionId, code, leaseId: decision.lease.leaseId, reason: recovered.message }, decision.nodeId);
        } catch (fault) { reportFault('dispatch/envelope.rejectStart:419', fault); /* recovery already failed; never release lease */ }
        return { ok: false, code: 'host_budget_held', message: recovered.message, decisionId, startOutcome: { status: 'held', retryable: false } };
      }
      if (!isLeaseOwnedByOther(decision.lease, decisionId, decision.nodeId)) {
        const guard = acquireSharedTransition(decision.lease, 'releasing', decisionId);
        if (guard.ok) {
          try {
            const broker = brokers.get(decision.lease.broker);
            const released = await broker?.release(decision.lease.leaseId, { requireCleanOwner: true }).catch(fault => { reportFault('dispatch/envelope.released:427', fault); return null; });
            if (decision.lease.broker === 'sandbox-admission' && released?.released !== true) {
              await record(actor, 'dispatch/held', { decisionId, code, leaseId: decision.lease.leaseId, reason: 'sandbox ownership unresolved' }, decision.nodeId);
              return { ok: false, code: 'sandbox_held', decisionId, startOutcome: { status: 'held', retryable: false } };
            }
            if ((typeof broker?.finalizeRelease === 'function' || decision.lease.broker === 'cluster') && released?.released !== true) {
              await record(actor, 'dispatch/held', { decisionId, code, leaseId: decision.lease.leaseId, reason: released?.reason ?? 'Host budget remains held' }, decision.nodeId);
              return { ok: false, code: 'host_budget_held', decisionId, startOutcome: { status: 'held', retryable: false } };
            }
            if (released?.released === true && released?.alreadyFinalized !== true && (await finalize(broker, decision.lease.leaseId))?.released !== true) {
              await record(actor, 'dispatch/held', { decisionId, code, leaseId: decision.lease.leaseId, reason: 'Host budget remains held' }, decision.nodeId);
              return { ok: false, code: 'host_budget_held', decisionId, startOutcome: { status: 'held', retryable: false } };
            }
            if (released?.released !== false && released?.held !== true) {
              markBrokerLeaseSettled(broker, decision.lease.leaseId);
            }
          } finally {
            guard.release();
          }
        }
      }
    }
    await record(actor, 'dispatch/rejected', { decisionId, kind: decision.kind, code, message, leaseId: decision.lease?.leaseId ?? null }, decision.nodeId);
    return { ok: false, code, message, decisionId };
  }

  async function submitStart(actor, decision, decisionId) {
    const node = projection.getNode(projectId, decision.nodeId);
    if (!node) return rejectStart(actor, decision, decisionId, 'not_found', `node ${decision.nodeId} not found`);
    if (node.status !== 'planned' || node.claim) return rejectStart(actor, decision, decisionId, 'not_runnable', `node is ${node.status}${node.claim ? ' (claimed)' : ''}`);
    if (sandboxAdmissionBlock(node)) return rejectStart(actor, decision, decisionId, 'sandbox_held', 'sandbox ownership or operation unresolved');
    if (sandboxProfileOf(node) !== null && decision.lease.broker !== 'sandbox-admission') return rejectStart(actor, decision, decisionId, 'lease_invalid', 'sandbox requires its Host admission broker');
    if ((node.rev ?? 0) > decision.basis) return rejectStart(actor, decision, decisionId, 'stale', `node changed at revision ${node.rev} after basis ${decision.basis}`);
    const leaseKey = leaseKeyOf(decision.lease);
    if (leaseKey && usedLeases.has(leaseKey)) {
      return rejectStart(actor, decision, decisionId, 'lease_reused', 'lease already used for another start', { releaseLease: false });
    }
    const broker = brokers.get(decision.lease.broker);
    if (!broker) return rejectStart(actor, decision, decisionId, 'unknown_broker', `no broker ${decision.lease.broker}`, { releaseLease: false });
    // Acquire shared broker-level per-lease starting guard BEFORE verifying so
    // an in-flight release/finalize or concurrent start on another envelope
    // sharing this broker can never race with this start.
    const startGuard = acquireSharedTransition(decision.lease, 'starting', decisionId);
    if (!startGuard.ok) {
      const conflictCode = startGuard.reason === 'releasing' ? 'lease_invalid' : 'lease_reused';
      const conflictMsg = startGuard.reason === 'releasing'
        ? 'lease is currently being released'
        : 'lease already in use by another start';
      return rejectStart(actor, decision, decisionId, conflictCode, conflictMsg, { releaseLease: false });
    }
    // Reserve the lease key synchronously BEFORE awaiting broker.verify so a
    // concurrent duplicate submission with the same lease is deterministically
    // rejected as `lease_reused` without racing into commit or releasing it.
    if (leaseKey) recordUsedLease(leaseKey, decisionId);
    const releaseReservation = () => {
      if (leaseKey && usedLeases.get(leaseKey) === decisionId) usedLeases.delete(leaseKey);
    };
    let claimed;
    try {
      let valid = false;
      try {
        valid = await broker.verify(decision.lease, { projectId, nodeId: node.id });
      } catch (fault) {
        reportFault('dispatch/envelope.submitStart:489', fault);
        valid = false;
      }
      if (!valid) {
        releaseReservation();
        startGuard.release();
        return rejectStart(actor, decision, decisionId, 'lease_invalid', 'broker did not confirm the lease for this node');
      }
      if (policy) {
        const verdict = policy.authorize(actor, 'dispatch.start', { projectId, node });
        if (!verdict?.ok) {
          releaseReservation();
          startGuard.release();
          return rejectStart(actor, decision, decisionId, verdict?.code ?? 'forbidden', 'policy denied dispatch.start');
        }
      }
      const dispatchIntent = createIntent({
        id: intentId('dispatch', node.rev ?? 0, actor.id),
        kind: 'dispatch',
        actor,
        claim: {
          action: 'claim_node',
          decisionId,
          strategyId: actor.id,
          broker: broker.id,
          leaseId: decision.lease.leaseId,
          reason: decision.reason ?? null,
          hardEndAt: decision.lease.hardEndAt ?? null,
        },
        basis: basisFor(projection.revision(projectId), projection.listNodes(projectId).length),
        target: { nodeId: node.id },
        rationale: decision.reason ?? null,
      });
      const commitIdempotencyKey = typeof decision.idempotencyKey === 'string' && decision.idempotencyKey.length > 0
        ? `${decision.idempotencyKey}::${decision.lease.leaseId}`
        : undefined;
      try {
        claimed = await executor.commit(projectId, {
          actor,
          basis: decision.basis,
          idempotencyKey: commitIdempotencyKey,
          mutations: [{
            op: 'node.claim',
            nodeId: node.id,
            claim: { decisionId, strategyId: actor.id, broker: broker.id, leaseId: decision.lease.leaseId },
            eventData: { decisionId, strategyId: actor.id, broker: broker.id, leaseId: decision.lease.leaseId, reason: decision.reason, hardEndAt: decision.lease.hardEndAt ?? null },
          }, ...(broker.id === 'sandbox-admission' ? [{ op: 'node.update', nodeId: node.id, set: { admission: structuredClone(decision.lease) }, eventType: 'dispatch/admitted' }] : []), intentMutation(dispatchIntent)],
        });
      } catch (error) {
        releaseReservation();
        throw error;
      }
    } finally {
      startGuard.release();
    }
    if (!claimed.ok) {
      releaseReservation();
      return rejectStart(actor, decision, decisionId, claimed.code, claimed.message);
    }
    const liveAfterClaim = projection.getNode(projectId, node.id);
    const ownsLiveClaim = liveAfterClaim?.claim?.decisionId === decisionId
      && liveAfterClaim?.claim?.leaseId === decision.lease.leaseId;
    if (claimed.replayed === true || !ownsLiveClaim) {
      // Never launch on a replayed commit or when live node claim ownership does
      // not match this decision's `(decisionId, leaseId)`. Release the lease ONLY
      // if it is a fresh unused lease not held by the replayed or any active owner.
      const replayedClaim = (claimed.events ?? [])
        .flatMap((event) => event?.effects ?? [])
        .find((effect) => effect?.op === 'node.merge' && effect?.set?.claim)?.set?.claim ?? null;
      const leaseBelongsToExistingOwner = replayedClaim?.leaseId === decision.lease.leaseId
        || isLeaseOwnedByOther(decision.lease, decisionId, node.id);
      if (!leaseBelongsToExistingOwner) {
        releaseReservation();
        return rejectStart(
          actor,
          decision,
          decisionId,
          claimed.replayed === true ? 'idempotency_replayed' : 'claim_not_owned',
          'start decision did not acquire live claim ownership for this lease',
          { releaseLease: true },
        );
      }
      if (leaseKey && usedLeases.get(leaseKey) === decisionId) {
        recordUsedLease(leaseKey, replayedClaim?.decisionId ?? liveAfterClaim?.claim?.decisionId ?? decisionId);
      }
      return {
        ok: false,
        code: 'idempotency_replayed',
        replayed: true,
        decisionId,
        originalDecisionId: replayedClaim?.decisionId ?? liveAfterClaim?.claim?.decisionId ?? null,
      };
    }
    const launchContext = structuredClone(node);
    const sameAdmission = (value) => isDeepStrictEqual(value?.admission, decision.lease);
    async function held(outcome) {
      const fresh = projection.getNode(projectId, node.id);
      // A late queue result must not overwrite a terminal cancellation/new owner.
      if (fresh?.status === 'planned' && sameAdmission(fresh)
        && fresh.claim?.decisionId === decisionId && !sandboxAdmissionBlock(fresh)
        && await broker.verify(decision.lease, { projectId, nodeId: node.id }).catch(fault => { reportFault('dispatch/envelope.held:589', fault); return false; })) {
        await executor.commit(projectId, {
          actor, basis: fresh.rev ?? 0,
          mutations: [{ op: 'node.update', nodeId: node.id, set: { dispatchHold: { untilMs: null, reason: 'sandbox_held', by: actor.id } }, eventType: 'dispatch/held', eventData: { decisionId, outcome } }],
        });
      }
      return { ok: true, decisionId, startOutcome: { ...outcome, status: 'held', retryable: false } };
    }
    async function runLockedCleanup(fn) {
      const execute = async () => {
        if (typeof executor?.ensureRecoveredLocked === 'function' && typeof executor?.withProjectLock === 'function') {
          await executor.ensureRecoveredLocked(projectId);
        } else {
          const rec = await ensureRecoveredForRelease();
          if (!rec.ok) throw new Error(rec.message);
        }
        return fn();
      };
      if (typeof executor?.withProjectLock === 'function') {
        return executor.withProjectLock(projectId, execute);
      }
      return execute();
    }

    function sandboxBindingOwnershipValid(sbx, { requireAttemptSession = false, expectedAttempt = undefined, expectedSessionId = undefined } = {}) {
      if (!isPlainObject(sbx)) return false;
      if (sbx.backend !== 'opensandbox') return false;
      if (typeof sbx.bindingId !== 'string' || !sbx.bindingId) return false;
      if (sbx.profile !== decision.lease.profile) return false;
      if (requireAttemptSession) {
        if (sbx.attempt !== expectedAttempt || sbx.sessionId !== expectedSessionId) return false;
      }
      const allowedStates = requireAttemptSession ? ['released', 'noCapacity'] : ['released', 'noCapacity', 'queued'];
      if (sbx.verifiedClean !== true || !allowedStates.includes(sbx.state) || sbx.cancelRequested === true) {
        return false;
      }
      return !hasContradictorySandboxOwnership(
        { id: node.id, projectId, sandbox: sbx, currentAttempt: expectedAttempt, sessionId: expectedSessionId },
        {
          projectId,
          nodeId: node.id,
          profile: decision.lease.profile,
          leaseId: decision.lease.leaseId,
          launchGeneration: decision.lease.launchGeneration,
          attempt: expectedAttempt,
          sessionId: expectedSessionId,
        },
      );
    }

    function ownsCleanUnstartedClaim(freshNode, { forQueued = false, launchOutcome = null } = {}) {
      if (!freshNode || freshNode.status !== 'planned') return false;
      if (typeof broker?.id !== 'string' || !broker.id) return false;
      if (freshNode.claim?.decisionId !== decisionId || freshNode.claim?.leaseId !== decision.lease.leaseId) return false;
      if (freshNode.claim?.broker !== broker.id) return false;
      if (holdsResources(freshNode) || freshNode.resourcesHeld !== undefined) return false;
      if (freshNode.sandboxGate || freshNode.dispatchHold?.reason === 'sandbox_held') return false;
      if (freshNode.lease && !(freshNode.lease.state === 'released' && freshNode.lease.verifiedClean === true)) return false;
      if (freshNode.termination?.verifiedClean === false) return false;
      const res = freshNode.hostBudgetReservation;
      const token = typeof broker.tokenFor === 'function' ? broker.tokenFor(decision.lease.leaseId) : null;
      const reservationMatchesBroker = (expectedBrokerId, { allowBoundExternalPending = false } = {}) => Boolean(
        res
        && typeof expectedBrokerId === 'string' && expectedBrokerId.length > 0
        && res.projectId === projectId
        && res.nodeId === node.id
        && res.brokerId === expectedBrokerId
        && (res.state === 'bound' || (allowBoundExternalPending && res.state === 'external-pending'))
        && res.bound?.leaseId === decision.lease.leaseId
        && res.bound?.brokerId === expectedBrokerId
        && (!decision.lease.launchGeneration || res.bound?.launchGeneration === decision.lease.launchGeneration)
        && (typeof broker.tokenFor !== 'function' || (
          token
          && token.reservationId === res.reservationId
          && token.projectId === projectId
          && token.nodeId === node.id
          && token.brokerId === expectedBrokerId
        )),
      );

      if (broker.id === 'sandbox-admission') {
        if (!sameAdmission(freshNode)) return false;
        const block = sandboxAdmissionBlock(freshNode);
        if (block && block !== 'sandbox_admission_pending') return false;
        if (forQueued && launchOutcome && (freshNode.currentAttempt !== launchOutcome.attempt || freshNode.sessionId !== launchOutcome.sessionId)) {
          return false;
        }
        const expectedAttempt = launchOutcome?.attempt ?? freshNode.currentAttempt;
        const expectedSessionId = launchOutcome?.sessionId ?? freshNode.sessionId;
        if (!res) {
          if (freshNode.sandbox !== undefined) {
            return sandboxBindingOwnershipValid(freshNode.sandbox, {
              requireAttemptSession: false,
              expectedAttempt,
              expectedSessionId,
            });
          }
          return true;
        }
        // Before `beforeEffects` ran, no attempt/session/effect was recorded yet.
        if (
          reservationMatchesBroker('sandbox-admission')
          && res.effectStarted !== true
          && res.bound?.attempt === undefined
          && res.bound?.sessionId === undefined
        ) {
          if (freshNode.sandbox !== undefined) {
            return sandboxBindingOwnershipValid(freshNode.sandbox, {
              requireAttemptSession: false,
              expectedAttempt,
              expectedSessionId,
            });
          }
          return true;
        }
        // After `beforeEffects` recorded attempt/session/effectStarted (which
        // moves a bound reservation to `state: 'external-pending'` while keeping
        // `bound` populated), ONLY a confirmed-clean `NO_CAPACITY` queue
        // matching this exact attempt, session, profile, binding, and completed
        // operations may settle cleanly.
        if (!reservationMatchesBroker('sandbox-admission', { allowBoundExternalPending: true })) {
          return false;
        }
        if (
          forQueued !== true
          || launchOutcome?.status !== 'queued'
          || launchOutcome?.code !== 'NO_CAPACITY'
          || launchOutcome?.verifiedClean !== true
          || !Number.isInteger(launchOutcome.attempt) || launchOutcome.attempt < 1
          || typeof launchOutcome.sessionId !== 'string' || !launchOutcome.sessionId
        ) {
          return false;
        }
        if (res.bound?.attempt !== launchOutcome.attempt || res.bound?.sessionId !== launchOutcome.sessionId) {
          return false;
        }
        return sandboxBindingOwnershipValid(freshNode.sandbox, {
          requireAttemptSession: true,
          expectedAttempt: launchOutcome.attempt,
          expectedSessionId: launchOutcome.sessionId,
        });
      }

      if (freshNode.admission || sandboxAdmissionBlock(freshNode)) return false;
      if ((freshNode.currentAttempt ?? 0) !== (launchContext.currentAttempt ?? 0)) return false;
      if ((freshNode.sessionId ?? null) !== (launchContext.sessionId ?? null)) return false;
      if (res) {
        if (!reservationMatchesBroker(broker.id)) return false;
        if (res.bound?.attempt !== undefined || res.bound?.sessionId !== undefined) return false;
        if ((freshNode.currentAttempt ?? 0) !== (res.baseAttempt ?? 0)) return false;
        if ((freshNode.sessionId ?? null) !== (res.baseSessionId ?? null)) return false;
        if (res.effectStarted === true) {
          // Cluster marks external intent pre-acquire; allow pre-worker clean
          // failure/queued ONLY for an exact bound cluster grant with current broker token.
          if (broker.id !== 'cluster' || res.bound?.brokerId !== 'cluster' || !token || token.brokerId !== 'cluster') {
            return false;
          }
        }
      }
      return true;
    }

    let outcome;
    try {
      const result = await launcher.start(projectId, node.id, { lease: structuredClone(decision.lease), decisionId });
      outcome = startOutcomeOf(result, projection.getNode(projectId, node.id), launchContext);
    } catch (error) {
      if (broker.id === 'sandbox-admission') return held({ code: 'START_UNKNOWN', message: String(error?.message ?? error) });
      const recovered = await ensureRecoveredForRelease();
      const freshPre = recovered.ok ? readAuthoritativeNode(node.id) : null;
      if (!recovered.ok || !ownsCleanUnstartedClaim(freshPre)) {
        return {
          ok: false,
          code: 'start_unknown',
          message: String(error?.message ?? error),
          decisionId,
          startOutcome: { status: 'held', retryable: false, code: 'START_UNKNOWN' },
        };
      }
      const errReleaseGuard = acquireSharedTransition(decision.lease, 'releasing', decisionId);
      if (!errReleaseGuard.ok) {
        return {
          ok: false,
          code: 'start_unknown',
          message: String(error?.message ?? error),
          decisionId,
          startOutcome: { status: 'held', retryable: false, code: 'LEASE_TRANSITION_CONFLICT' },
        };
      }
      try {
        const released = await broker.release(decision.lease.leaseId).catch(fault => { reportFault('dispatch/envelope.released:779', fault); return null; });
        const requiresExplicitAck = typeof broker.finalizeRelease === 'function' || broker.id === 'cluster';
        const releaseOk = requiresExplicitAck
          ? released?.released === true
          : !(released?.released === false || released?.held === true);
        if (!releaseOk) {
          return {
            ok: false,
            code: 'start_unknown',
            message: String(error?.message ?? error),
            decisionId,
            startOutcome: { status: 'held', retryable: false, code: 'CLEAN_RELEASE_UNCONFIRMED' },
          };
        }
        // Serialize recovery, fresh authoritative read, ownership verification,
        // and cleanup commit under the project lock (outside external I/O) so a
        // concurrent benign node edit (e.g. priority/title update) cannot cause
        // a spurious stale CAS rejection after the lease was already released.
        let commitOutcome;
        try {
          commitOutcome = await runLockedCleanup(async () => {
            const freshBeforeCommit = readAuthoritativeNode(node.id);
            if (!ownsCleanUnstartedClaim(freshBeforeCommit)) {
              return { ok: false, code: 'LAUNCH_IDENTITY_CHANGED' };
            }
            // Back off so a node whose launch keeps failing cannot spin the dispatcher.
            const failures = (freshBeforeCommit.dispatchFailures ?? 0) + 1;
            const backoffMs = Math.min(LAUNCH_BACKOFF_MAX_MS, LAUNCH_BACKOFF_BASE_MS * 2 ** (failures - 1));
            const cleaned = await executor.commit(projectId, {
              actor,
              basis: freshBeforeCommit.rev ?? 0,
              mutations: [
                { op: 'node.releaseClaim', nodeId: node.id, decisionId, reason: 'launch_failed', eventType: 'dispatch/start_failed', eventData: { decisionId, message: String(error?.message ?? error), backoffMs } },
                // The `dispatch/start_failed` event above carries the message too, but
                // `node.releaseClaim` returns no event when the claim is already gone,
                // and in practice only this `dispatch/held` row survived — which left
                // every launch failure undiagnosable. Repeat the message here.
                { op: 'node.update', nodeId: node.id, set: { dispatchFailures: failures, dispatchHold: { untilMs: clock() + backoffMs, reason: 'launch_failed', message: String(error?.message ?? error).slice(0, 500), by: actor.id } }, eventType: 'dispatch/held', eventData: { decisionId, untilMs: clock() + backoffMs, reason: 'launch_failed', message: String(error?.message ?? error).slice(0, 500) } },
              ],
            });
            return cleaned?.ok === true ? { ok: true } : { ok: false, code: 'CLEANUP_COMMIT_REJECTED' };
          });
        } catch (fault) {
          reportFault('dispatch/envelope.submitStart:821', fault);
          commitOutcome = { ok: false, code: 'RECOVERY_UNCONFIRMED' };
        }
        if (commitOutcome.ok !== true) {
          return {
            ok: false,
            code: 'start_unknown',
            message: String(error?.message ?? error),
            decisionId,
            startOutcome: { status: 'held', retryable: false, code: commitOutcome.code },
          };
        }
        if (released?.alreadyFinalized !== true) {
          const fin = await finalize(broker, decision.lease.leaseId);
          if (fin?.released !== true) {
            return {
              ok: false,
              code: 'start_unknown',
              message: String(error?.message ?? error),
              decisionId,
              startOutcome: { status: 'held', retryable: false, code: 'HOST_BUDGET_RELEASE_UNCONFIRMED' },
            };
          }
        }
        markBrokerLeaseSettled(broker, decision.lease.leaseId);
      } finally {
        errReleaseGuard.release();
      }
      return { ok: false, code: 'start_failed', message: String(error?.message ?? error), decisionId };
    }
    if (outcome.status === 'held') return held(outcome);
    if (outcome.status === 'queued') {
      const recovered = await ensureRecoveredForRelease();
      const freshPre = recovered.ok ? readAuthoritativeNode(node.id) : null;
      if (!recovered.ok || !ownsCleanUnstartedClaim(freshPre, { forQueued: true, launchOutcome: outcome })) {
        return held({ code: recovered.ok ? 'LAUNCH_IDENTITY_CHANGED' : 'RECOVERY_UNCONFIRMED' });
      }
      const queuedReleaseGuard = acquireSharedTransition(decision.lease, 'releasing', decisionId);
      if (!queuedReleaseGuard.ok) {
        return held({ code: 'LEASE_TRANSITION_CONFLICT' });
      }
      try {
        const released = await broker.release(decision.lease.leaseId).catch(fault => { reportFault('dispatch/envelope.released:863', fault); return null; });
        const requiresExplicitAck = broker.id === 'sandbox-admission' || typeof broker.finalizeRelease === 'function' || broker.id === 'cluster';
        if (requiresExplicitAck && released?.released !== true) return held({ code: 'CLEAN_RELEASE_UNCONFIRMED' });
        let cleanupOutcome;
        try {
          cleanupOutcome = await runLockedCleanup(async () => {
            const fresh = readAuthoritativeNode(node.id);
            if (broker.id === 'sandbox-admission') {
              if (sameAdmission(fresh) && (holdsResources(fresh) || sandboxAdmissionBlock(fresh))) {
                return { ok: false, adopt: true, code: 'QUEUE_STATE_UNRESOLVED' };
              }
              if (!ownsCleanUnstartedClaim(fresh, { forQueued: true, launchOutcome: outcome })) {
                return { ok: false, adopt: false, code: 'LAUNCH_IDENTITY_CHANGED' };
              }
            } else if (!ownsCleanUnstartedClaim(fresh, { forQueued: true, launchOutcome: outcome })) {
              return { ok: false, adopt: false, code: 'LAUNCH_IDENTITY_CHANGED' };
            }
            const clean = await executor.commit(projectId, {
              actor, basis: fresh?.rev ?? 0,
              mutations: [
                { op: 'node.releaseClaim', nodeId: node.id, decisionId, reason: 'no_capacity', eventType: 'dispatch/queued', eventData: { decisionId, outcome } },
                { op: 'node.update', nodeId: node.id, unset: ['admission', 'dispatchFailures', 'dispatchHold'] },
              ],
            });
            if (!clean.ok) {
              const latest = readAuthoritativeNode(node.id);
              const shouldAdopt = Boolean(
                broker.id === 'sandbox-admission'
                && sameAdmission(latest)
                && ((latest.status === 'planned' && latest.claim?.decisionId === decisionId)
                  || holdsResources(latest) || sandboxAdmissionBlock(latest)),
              );
              return { ok: false, adopt: shouldAdopt, code: 'QUEUE_COMMIT_REJECTED' };
            }
            return { ok: true };
          });
        } catch (fault) {
          reportFault('dispatch/envelope.submitStart:899', fault);
          cleanupOutcome = { ok: false, adopt: false, code: 'RECOVERY_UNCONFIRMED' };
        }
        if (cleanupOutcome.ok !== true) {
          if (cleanupOutcome.adopt && typeof broker.adopt === 'function') {
            // A concurrent Unknown or rejected CAS still owns its exact permit;
            // await the async adopt outside the project lock and contain rejections.
            try { await broker.adopt(decision.lease); } catch (fault) { reportFault('dispatch/envelope.submitStart:906', fault); /* stale owner never replaces a permit */ }
          }
          return held({ code: cleanupOutcome.code });
        }
        if (released?.alreadyFinalized !== true && (await finalize(broker, decision.lease.leaseId))?.released !== true) {
          return held({ code: 'HOST_BUDGET_RELEASE_UNCONFIRMED' });
        }
        markBrokerLeaseSettled(broker, decision.lease.leaseId);
      } finally {
        queuedReleaseGuard.release();
      }
    }
    return { ok: true, decisionId, startOutcome: outcome };
  }

  /**
   * @param {{kind: string, id: string}} actor the strategy, as a kernel actor
   * @param {object} decision DispatchDecision
   */
  async function submit(actor, decision) {
    const decisionId = `dec-${randomUUID().slice(0, 12)}`;
    const invalid = validateDecision(decision);
    if (invalid) {
      await record(actor, 'dispatch/rejected', { decisionId, kind: decision?.kind ?? null, code: 'invalid_decision', message: invalid }, decision?.nodeId);
      return { ok: false, code: 'invalid_decision', message: invalid, decisionId };
    }
    switch (decision.kind) {
      case 'start':
        return submitStart(actor, decision, decisionId);
      case 'release': {
        if (policy) {
          const verdict = policy.authorize(actor, 'dispatch.release', { projectId, leaseId: decision.leaseId, broker: decision.broker });
          if (!verdict?.ok) {
            await record(actor, 'dispatch/rejected', { decisionId, kind: 'release', leaseId: decision.leaseId, code: verdict?.code ?? 'forbidden', message: verdict?.message ?? 'actor cannot release leases' });
            return { ok: false, code: verdict?.code ?? 'forbidden', message: verdict?.message ?? 'actor cannot release leases', decisionId };
          }
        }
        const broker = brokers.get(decision.broker);
        if (!broker) return { ok: false, code: 'unknown_broker', decisionId };
        const recovered = await ensureRecoveredForRelease();
        if (!recovered.ok) {
          try {
            await record(actor, 'dispatch/held', { decisionId, leaseId: decision.leaseId, reason: recovered.message });
          } catch (fault) { reportFault('dispatch/envelope.submit:949', fault); /* recovery failed; block release cleanly */ }
          return { ok: false, code: 'host_budget_held', message: recovered.message, decisionId, startOutcome: { status: 'held', retryable: false } };
        }
        const precheck = checkExplicitReleaseAllowed(decision.broker, decision.leaseId, broker);
        if (!precheck.ok) {
          await record(actor, 'dispatch/rejected', { decisionId, kind: 'release', leaseId: decision.leaseId, code: precheck.code, message: precheck.message });
          return { ok: false, code: precheck.code, message: precheck.message, decisionId };
        }
        const leaseRef = { broker: decision.broker, leaseId: decision.leaseId };
        const releaseGuard = acquireSharedTransition(leaseRef, 'releasing', decisionId);
        if (!releaseGuard.ok) {
          const code = releaseGuard.reason === 'releasing' ? 'release_in_progress' : 'lease_active';
          const message = releaseGuard.reason === 'releasing' ? 'lease is already being released' : 'lease is currently being started';
          await record(actor, 'dispatch/rejected', { decisionId, kind: 'release', leaseId: decision.leaseId, code, message });
          return { ok: false, code, message, decisionId };
        }
        try {
          let released;
          let releaseThrew = false;
          try {
            released = await broker.release(decision.leaseId, { requireCleanOwner: true });
          } catch (error) {
            releaseThrew = true;
            released = { released: false, held: true, reason: String(error?.message ?? error) };
          }
          if (decision.broker === 'sandbox-admission' && released?.released !== true) {
            const reason = released?.reason ?? 'sandbox ownership unresolved';
            await record(actor, 'dispatch/held', { decisionId, leaseId: decision.leaseId, reason });
            return { ok: false, code: 'sandbox_held', message: reason, decisionId, startOutcome: { status: 'held', retryable: false } };
          }
          const requiresExplicitAck = typeof broker.finalizeRelease === 'function' || decision.broker === 'cluster';
          if (requiresExplicitAck && released?.released !== true) {
            const reason = released?.reason ?? 'lease release unconfirmed';
            const code = released?.held ? 'host_budget_held' : 'release_failed';
            await record(actor, 'dispatch/held', { decisionId, leaseId: decision.leaseId, reason });
            return { ok: false, code, message: reason, decisionId, startOutcome: { status: 'held', retryable: false } };
          }
          if (!requiresExplicitAck && (releaseThrew || released?.released === false || released?.held === true)) {
            const reason = released?.reason ?? 'lease release failed';
            await record(actor, 'dispatch/held', { decisionId, leaseId: decision.leaseId, reason });
            return { ok: false, code: 'release_failed', message: reason, decisionId };
          }
          if (typeof broker.finalizeRelease === 'function' && released?.alreadyFinalized !== true) {
            const finalized = await finalize(broker, decision.leaseId);
            if (finalized?.released !== true) {
              const reason = finalized?.reason ?? 'Host budget remains held';
              await record(actor, 'dispatch/held', { decisionId, leaseId: decision.leaseId, reason });
              return { ok: false, code: 'host_budget_held', message: reason, decisionId, startOutcome: { status: 'held', retryable: false } };
            }
          }
          markBrokerLeaseSettled(broker, decision.leaseId);
        } finally {
          releaseGuard.release();
        }
        await record(actor, 'dispatch/released', { decisionId, leaseId: decision.leaseId, reason: decision.reason });
        return { ok: true, decisionId };
      }
      case 'defer': {
        if (policy) {
          const verdict = policy.authorize(actor, 'dispatch.defer', { projectId, nodeId: decision.nodeId });
          if (!verdict?.ok) {
            await record(actor, 'dispatch/rejected', { decisionId, kind: 'defer', nodeId: decision.nodeId, code: verdict?.code ?? 'forbidden', message: verdict?.message ?? 'actor cannot defer nodes' });
            return { ok: false, code: verdict?.code ?? 'forbidden', message: verdict?.message ?? 'actor cannot defer nodes', decisionId };
          }
        }
        const result = await executor.commit(projectId, {
          actor,
          basis: decision.basis,
          mutations: [{
            op: 'node.update', nodeId: decision.nodeId, set: { dispatchHold: { untilMs: decision.untilMs, reason: decision.reason, by: actor.id } },
            eventType: 'dispatch/held', eventData: { decisionId, untilMs: decision.untilMs, reason: decision.reason },
          }],
        });
        return result.ok ? { ok: true, decisionId } : { ok: false, code: result.code, message: result.message, decisionId };
      }
      case 'preempt': {
        if (!policy) return { ok: false, code: 'forbidden', message: 'preemption requires a policy', decisionId };
        const victim = projection.getNode(projectId, decision.victimNodeId);
        if (sandboxProfileOf(victim) !== null || victim?.sandbox?.backend === 'opensandbox') return { ok: false, code: 'not_supported', message: 'sandbox preemption is not supported', decisionId };
        const verdict = policy.authorize(actor, 'dispatch.preempt', { projectId, node: victim, forNodeId: decision.forNodeId });
        if (!verdict?.ok) return { ok: false, code: verdict?.code ?? 'forbidden', decisionId };
        if (!victim || victim.status !== 'running') return { ok: false, code: 'not_running', decisionId };
        if (typeof launcher.preempt !== 'function') return { ok: false, code: 'not_supported', message: 'runtime has no preemption yet (WP P3.5.9)', decisionId };
        await record(actor, 'dispatch/preempting', { decisionId, victimNodeId: victim.id, forNodeId: decision.forNodeId, reason: decision.reason }, victim.id);
        await launcher.preempt(projectId, victim.id, {
          decisionId,
          reason: decision.reason,
          forNodeId: decision.forNodeId,
          by: actor.kind === 'system' ? actor.id : actor.kind,
          causeId: `preempt:${decisionId}`,
          at: clock(),
        });
        return { ok: true, decisionId };
      }
      default:
        return { ok: false, code: 'invalid_decision', decisionId };
    }
  }

  return { submit };
}
