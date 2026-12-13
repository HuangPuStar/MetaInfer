/**
 * First ResourceBroker implementations (WP P3.2, P3.3).
 *
 * - LocalPoolBroker: the project's ledger pools (`config.resourcePools`) and
 *   `config.maxRunningNodes`, i.e. the arithmetic in runtime.ensureCapacity,
 *   expressed as leases so the envelope treats local and cluster GPUs alike.
 * - ClusterBroker: adapter over the existing coordinator facade from
 *   cluster.js (`acquire/renew/release`). Until the coordinator gains
 *   `/v1/verify` and push (WP P3.7), `verify` checks the lease against what
 *   this process was granted, and `watch` is not provided (the strategy polls).
 */
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { executionFingerprint, executionSnapshot } from '../execution.js';
import { holdsResources, sandboxAdmissionBlock, sandboxProfileOf } from '../sandbox-state.js';
import { CLUSTER_NO_EXTERNAL_EFFECT, markClusterNoExternalEffect } from '../cluster.js';

/**
 * @param {object} deps
 * @param {() => {maxRunningNodes?: number, resourcePools?: Record<string, number>}} deps.limits read live project config
 * @param {() => number} [deps.clock]
 */
export function createLocalPoolBroker({ limits, clock = Date.now }) {
  const leases = new Map();

  function held() {
    const total = {};
    for (const lease of leases.values()) {
      for (const [resource, amount] of Object.entries(lease.resources ?? {})) total[resource] = (total[resource] ?? 0) + amount;
    }
    return total;
  }

  function evaluate(req) {
    const { maxRunningNodes = Infinity, resourcePools = {} } = limits() ?? {};
    if (leases.size >= maxRunningNodes) return { status: 'queued', reason: `maxRunningNodes=${maxRunningNodes} reached` };
    const current = held();
    for (const [resource, amount] of Object.entries(req.resources ?? {})) {
      if (resource === 'machines') continue;
      const total = resourcePools[resource] ?? 0;
      if (amount > total) return { status: 'denied', reason: `needs ${amount} ${resource}, pool has ${total}` };
      if ((current[resource] ?? 0) + amount > total) return { status: 'queued', reason: `${resource} ${current[resource] ?? 0}/${total} held` };
    }
    return null;
  }

  return {
    id: 'local-pool',
    async acquire(req) {
      for (const lease of leases.values()) {
        if (lease.requestId === req.requestId) return { status: 'granted', lease };
      }
      const blocked = evaluate(req);
      if (blocked) return blocked;
      const now = clock();
      const lease = {
        leaseId: `local-${randomUUID().slice(0, 8)}`,
        broker: 'local-pool',
        requestId: req.requestId,
        projectId: req.projectId,
        nodeId: req.nodeId,
        resources: { ...(req.resources ?? {}) },
        grantedAt: now,
        hardEndAt: Number.isFinite(req.walltimeMs) ? now + req.walltimeMs : null,
      };
      leases.set(lease.leaseId, lease);
      return { status: 'granted', lease };
    },
    async preview(req) {
      return evaluate(req) ?? { status: 'granted', lease: { leaseId: 'preview', broker: 'local-pool', requestId: req.requestId } };
    },
    async renew(leaseId) {
      const lease = leases.get(leaseId);
      return lease ? { status: 'renewed', lease } : { status: 'lost', reason: 'unknown-lease' };
    },
    async release(leaseId) {
      leases.delete(leaseId);
    },
    async shrink(leaseId, nextResources) {
      const lease = leases.get(leaseId);
      if (!lease) return { ok: false, code: 'unknown_lease' };
      const before = lease.resources ?? {};
      const normalized = {};
      for (const [key, value] of Object.entries(nextResources ?? {})) {
        if (key === 'machines') continue;
        const amount = Number(value ?? 0);
        if (!Number.isSafeInteger(amount) || amount < 0) return { ok: false, code: 'invalid_resources' };
        if (amount > Number(before[key] ?? 0)) return { ok: false, code: 'needs_increase_requires_readmission' };
        if (amount > 0) normalized[key] = amount;
      }
      lease.resources = normalized;
      return { ok: true, lease: structuredClone(lease) };
    },
    async verify(lease, { projectId, nodeId }) {
      const known = leases.get(lease?.leaseId);
      return Boolean(known && known.projectId === projectId && known.nodeId === nodeId);
    },
    /**
     * Release leases whose node is no longer running. The runtime does not know
     * about the broker, so the dispatcher sweeps orphans on every round instead
     * of leaking a slot when a node completes/cancels between two rounds.
     */
    releaseOrphans(nodes) {
      const live = new Set(nodes.filter((node) => holdsResources(node) || sandboxAdmissionBlock(node)).map((node) => node.id));
      const released = [];
      for (const [leaseId, lease] of leases) {
        if (live.has(lease.nodeId)) continue;
        leases.delete(leaseId);
        released.push(leaseId);
      }
      return released;
    },
    /** Boot reconciliation: re-register the leases of nodes that are still running. */
    adopt(lease) {
      leases.set(lease.leaseId, { ...lease, broker: 'local-pool' });
    },
    get size() { return leases.size; },
  };
}

/**
 * @param {object} deps
 * @param {object} deps.cluster facade from createClusterAdmin().facade
 * @param {() => number} [deps.clock]
 * @param {number} [deps.livenessTtlMs] renewal TTL; the walltime bound is `hardEndAt`
 */
export function createClusterBroker({ cluster, clock = Date.now, livenessTtlMs = 120_000 }) {
  /** leaseId -> { lease, origin, pinnedByFacade } */
  const granted = new Map();

  function readClusterOrigin() {
    if (typeof cluster?.getStatus !== 'function') return null;
    try {
      const status = cluster.getStatus();
      if (!status || typeof status !== 'object' || Array.isArray(status)) return null;
      return {
        enabled: status.enabled === undefined ? null : Boolean(status.enabled),
        managerId: typeof status.managerId === 'string' ? status.managerId : null,
        coordinatorUrl: typeof status.coordinatorUrl === 'string' ? status.coordinatorUrl : null,
        clusterId: typeof status.clusterId === 'string' ? status.clusterId : null,
        instanceId: typeof status.instanceId === 'string' ? status.instanceId : null,
      };
    } catch {
      return null;
    }
  }

  function originsEqual(a, b) {
    if (!a || !b) return false;
    if (b.enabled === false) return false;
    return a.managerId === b.managerId
      && a.coordinatorUrl === b.coordinatorUrl
      && a.clusterId === b.clusterId
      && a.instanceId === b.instanceId;
  }

  function normalize(lease, req) {
    return {
      ...lease,
      broker: 'cluster',
      requestId: lease.requestId ?? req?.requestId,
      projectId: lease.projectId ?? req?.projectId,
      nodeId: lease.nodeId ?? req?.nodeId,
      machines: lease.machines ?? [{ machineId: lease.machineId, deviceIds: lease.deviceIds ?? [] }],
      hardEndAt: lease.hardEndAt ?? (Number.isFinite(req?.walltimeMs) ? (lease.grantedAt ?? clock()) + req.walltimeMs : null),
    };
  }

  return {
    id: 'cluster',
    currentOrigin: () => readClusterOrigin(),
    preflightAcquire() {
      if (typeof cluster?.isReconfiguring === 'function' && cluster.isReconfiguring() === true) {
        return { blocked: true, status: 'queued', reason: 'cluster-reconfiguring' };
      }
      if (cluster?.enabled === false) {
        return { blocked: true, status: 'denied', reason: 'cluster-disabled' };
      }
      if (typeof cluster?.isBlocked === 'function' && cluster.isBlocked() === true) {
        return { blocked: true, status: 'denied', reason: cluster.blockReason?.() ?? 'cluster-blocked' };
      }
      return null;
    },
    /**
     * Authoritative reconciliation for an unbound `external-pending` cluster
     * request after a structured `503 coordinator-draining` rejection. Never
     * trusts the prior 503 alone: requires a fresh authenticated `/v1/status`
     * from the exact pinned `(managerId, coordinatorUrl, clusterId, instanceId)`
     * with `coordinator === true` and `draining === false`, and fails closed
     * (`unknown`) on any ambiguity, untracked lease for this holder, or error.
     */
    async reconcilePendingRequest({ requestId, projectId, nodeId, origin, req = null }) {
      if (typeof requestId !== 'string' || !requestId || !projectId || !nodeId) {
        return { status: 'unknown', reason: 'invalid-scope' };
      }
      if (!origin || !origin.enabled || !origin.clusterId || !origin.coordinatorUrl || !origin.instanceId) {
        return { status: 'unknown', reason: 'missing-origin' };
      }
      if (
        cluster?.enabled !== true
        || cluster.isReconfiguring?.() === true
        || cluster.isBlocked?.() === true
        || typeof cluster.refreshStatus !== 'function'
      ) {
        return { status: 'unknown', reason: 'cluster-unavailable' };
      }
      const beforeOrigin = readClusterOrigin();
      if (!beforeOrigin || !originsEqual(origin, beforeOrigin)) {
        return { status: 'unknown', reason: 'origin-changed' };
      }
      let snap;
      try {
        snap = await cluster.refreshStatus();
      } catch {
        return { status: 'unknown', reason: 'status-unavailable' };
      }
      const afterOrigin = readClusterOrigin();
      if (!afterOrigin || !originsEqual(origin, afterOrigin)) {
        return { status: 'unknown', reason: 'origin-changed-during-status' };
      }
      if (
        !snap || typeof snap !== 'object' || Array.isArray(snap)
        || snap.coordinator !== true
        || snap.draining !== false
        || snap.clusterId !== origin.clusterId
        || !Array.isArray(snap.leases)
        || !Array.isArray(snap.queue)
      ) {
        return { status: 'unknown', reason: 'status-unverified-or-draining' };
      }
      const isPlainObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
      const isNonEmptyStr = (v) => typeof v === 'string' && v.trim().length > 0;
      const expectedHolderId = origin.instanceId;
      // Validate EVERY entry in BOTH `snap.leases` and `snap.queue` completely
      // BEFORE any decision or side effect (`adoptLeaseOrigin` / `granted.set`).
      let matchedLease = null;
      for (const item of snap.leases) {
        if (!isPlainObj(item)) return { status: 'unknown', reason: 'malformed-lease-entry' };
        if (!isNonEmptyStr(item.leaseId) || !isNonEmptyStr(item.holderId) || !isNonEmptyStr(item.requestId)) {
          return { status: 'unknown', reason: 'incomplete-lease-entry' };
        }
        if (item.holderId === expectedHolderId && (!isNonEmptyStr(item.projectId) || !isNonEmptyStr(item.nodeId))) {
          return { status: 'unknown', reason: 'incomplete-holder-lease-entry' };
        }
        if (item.requestId === requestId) {
          if (
            matchedLease
            || item.holderId !== expectedHolderId
            || item.projectId !== projectId
            || item.nodeId !== nodeId
          ) {
            return { status: 'unknown', reason: 'ambiguous-lease-match' };
          }
          matchedLease = item;
          continue;
        }
        if (item.projectId === projectId && item.nodeId === nodeId) {
          return { status: 'unknown', reason: 'node-already-leased' };
        }
        if (item.holderId === expectedHolderId && !granted.has(item.leaseId)) {
          return { status: 'unknown', reason: 'untracked-holder-lease' };
        }
      }
      let matchedQueue = null;
      for (const item of snap.queue) {
        if (!isPlainObj(item)) return { status: 'unknown', reason: 'malformed-queue-entry' };
        if (!isNonEmptyStr(item.requestId) || !isNonEmptyStr(item.holderId)) {
          return { status: 'unknown', reason: 'incomplete-queue-entry' };
        }
        if (item.holderId === expectedHolderId && (!isNonEmptyStr(item.projectId) || !isNonEmptyStr(item.nodeId))) {
          return { status: 'unknown', reason: 'incomplete-holder-queue-entry' };
        }
        if (item.requestId === requestId) {
          if (
            matchedQueue
            || item.holderId !== expectedHolderId
            || item.projectId !== projectId
            || item.nodeId !== nodeId
          ) {
            return { status: 'unknown', reason: 'ambiguous-queue-match' };
          }
          matchedQueue = item;
          continue;
        }
        if (item.projectId === projectId && item.nodeId === nodeId) {
          return { status: 'unknown', reason: 'node-already-queued' };
        }
      }
      if (matchedLease && matchedQueue) {
        return { status: 'unknown', reason: 'lease-and-queue-conflict' };
      }
      if (matchedLease) {
        const existingGranted = granted.get(matchedLease.leaseId);
        if (
          existingGranted
          && (
            existingGranted.lease.requestId !== requestId
            || existingGranted.lease.projectId !== projectId
            || existingGranted.lease.nodeId !== nodeId
          )
        ) {
          return { status: 'unknown', reason: 'lease-id-conflict' };
        }
        const lease = normalize(matchedLease, req ?? { projectId, nodeId, requestId });
        const adoptedOrigin = typeof cluster.adoptLeaseOrigin === 'function' && origin.managerId
          ? cluster.adoptLeaseOrigin(lease.leaseId, origin.managerId)
          : null;
        const pinnedOrigin = adoptedOrigin
          ?? (typeof cluster.leaseOriginOf === 'function'
            ? cluster.leaseOriginOf(lease.leaseId, origin.managerId ?? null)
            : null);
        const resolvedOrigin = pinnedOrigin ?? origin;
        const pinnedByFacade = Boolean(pinnedOrigin?.managerId && typeof cluster.releaseForOrigin === 'function');
        granted.set(lease.leaseId, { lease, origin: resolvedOrigin, pinnedByFacade });
        return { status: 'granted', lease };
      }
      if (matchedQueue) {
        return { status: 'queued', position: matchedQueue.position ?? null, queueDepth: snap.queue.length };
      }
      return { status: 'absent' };
    },
    async acquire(req) {
      const shape = Array.isArray(req.shapes) && req.shapes[0]?.machines
        ? { amount: req.shapes[0].machines * req.shapes[0].gpusPerMachine, machines: req.shapes[0].machines }
        : { amount: req.amount ?? req.resources?.gpu ?? 1, machines: req.machines ?? 1 };
      const originBefore = readClusterOrigin();
      let result;
      try {
        result = await cluster.acquire({
          requestId: req.requestId,
          projectId: req.projectId,
          nodeId: req.nodeId,
          amount: shape.amount,
          machines: shape.machines,
          placement: shape.machines > 1 ? 'fleet' : (req.placement ?? 'local'),
          constraints: req.constraints ?? null,
          // Today's coordinator only knows a TTL; pass walltime + liveness slack.
          ttlMs: (req.walltimeMs ?? 0) + livenessTtlMs,
          priority: req.coordinatorPriority ?? 0,
          walltimeMs: req.walltimeMs,
          shapes: req.shapes,
        });
      } catch (error) {
        // Only unwind as local no-effect when the local cluster manager proved
        // via the unforgeable non-JSON Symbol `CLUSTER_NO_EXTERNAL_EFFECT` that
        // zero external HTTP request was sent. Never infer from remote errors.
        if (error?.[CLUSTER_NO_EXTERNAL_EFFECT] === true) {
          return markClusterNoExternalEffect({
            status: 'denied',
            reason: error.message || 'cluster-blocked',
          });
        }
        throw error;
      }
      if (result?.[CLUSTER_NO_EXTERNAL_EFFECT] === true) {
        const status = result.status === 'queued' ? 'queued' : 'denied';
        const reason = result.reason
          ?? (result.status === 'granted' && result.lease === null ? 'cluster-disabled' : 'cluster-reconfiguring');
        return markClusterNoExternalEffect({ status, reason });
      }
      if (result?.status === 'granted') {
        // NEVER mint CLUSTER_NO_EXTERNAL_EFFECT from a plain HTTP JSON payload
        // (including `{ status: 'granted', lease: null }`): an external HTTP
        // request was already sent, so any malformed grant must hold Host budget.
        if (!result.lease || typeof result.lease !== 'object' || Array.isArray(result.lease)) {
          return { status: 'denied', reason: 'malformed-cluster-lease' };
        }
        const lease = normalize(result.lease, req);
        const pinnedOrigin = typeof cluster.leaseOriginOf === 'function'
          ? cluster.leaseOriginOf(lease.leaseId, originBefore?.managerId ?? null)
          : null;
        const origin = pinnedOrigin ?? originBefore ?? readClusterOrigin();
        const pinnedByFacade = Boolean(pinnedOrigin?.managerId && typeof cluster.releaseForOrigin === 'function');
        granted.set(lease.leaseId, { lease, origin, pinnedByFacade });
        return { status: 'granted', lease };
      }
      if (result?.status === 'reserved' || result?.status === 'contested' || result?.status === 'queued') return result;
      return { status: 'denied', reason: result?.reason ?? 'coordinator-refused' };
    },
    async renew(leaseId) {
      const entry = granted.get(leaseId);
      const result = await cluster.renew(leaseId, livenessTtlMs);
      if (result?.status !== 'renewed') {
        granted.delete(leaseId);
        return { status: 'lost', reason: result?.reason ?? 'lost' };
      }
      return { status: 'renewed', lease: normalize(result.lease, entry?.lease) };
    },
    async release(leaseId) {
      const entry = typeof leaseId === 'string' && leaseId ? granted.get(leaseId) : null;
      if (!entry) return { released: false, held: true, reason: 'unknown-cluster-lease' };
      let result;
      if (entry.pinnedByFacade) {
        if (!entry.origin?.managerId) {
          return { released: false, held: true, reason: 'coordinator-origin-mismatch' };
        }
        result = await cluster.releaseForOrigin(leaseId, entry.origin.managerId);
      } else {
        if (entry.origin) {
          const beforeReleaseOrigin = readClusterOrigin();
          if (!beforeReleaseOrigin || !originsEqual(entry.origin, beforeReleaseOrigin)) {
            return { released: false, held: true, reason: 'coordinator-origin-mismatch' };
          }
        }
        result = await cluster.release(leaseId);
        if (entry.origin) {
          const afterReleaseOrigin = readClusterOrigin();
          if (!afterReleaseOrigin || !originsEqual(entry.origin, afterReleaseOrigin)) {
            return { released: false, held: true, reason: 'coordinator-origin-mismatch' };
          }
        }
      }
      if (!result || typeof result !== 'object' || Array.isArray(result)
        || !Object.hasOwn(result, 'status') || result.status !== 'released'
        || Object.keys(result).some(key => !['status', 'already', 'granted'].includes(key))
        || (Object.hasOwn(result, 'already') && typeof result.already !== 'boolean')
        || (Object.hasOwn(result, 'granted') && (!Number.isInteger(result.granted) || result.granted < 0))) {
        return { released: false, held: true, reason: 'coordinator-release-unconfirmed' };
      }
      if (granted.get(leaseId) !== entry) return { released: false, held: true, reason: 'cluster-lease-owner-changed' };
      granted.delete(leaseId);
      return { released: true };
    },
    async verify(lease, { projectId, nodeId }) {
      const entry = granted.get(lease?.leaseId);
      const known = entry?.lease;
      if (!known || known.projectId !== projectId || known.nodeId !== nodeId) return false;
      if (Number.isFinite(known.expiresAt) && known.expiresAt < clock()) return false;
      if (typeof cluster.verify === 'function') {
        return Boolean(await cluster.verify(lease.leaseId, {
          projectId,
          nodeId,
          managerId: entry.origin?.managerId ?? null,
        }));
      }
      if (entry.origin) {
        const currentOrigin = readClusterOrigin();
        if (!currentOrigin || !originsEqual(entry.origin, currentOrigin)) return false;
      }
      return true;
    },
  };
}

/** Host-local admission only. Remote binding/command journals remain authoritative. */
export function createSandboxAdmissionBroker({ limits, readNode, clock = Date.now }) {
  if (typeof readNode !== 'function') throw new TypeError('sandbox admission requires readNode');
  const leases = new Map();
  const releasedLeases = new Map(); // bounded process-local clean proofs, not a remote replay cache
  const read = (projectId, nodeId) => {
    const node = readNode(projectId, nodeId);
    return node ? structuredClone(node) : null;
  };
  function identity(lease, node) {
    if (!node || node.id !== lease.nodeId || node.projectId !== lease.projectId) return false;
    try {
      if (sandboxProfileOf(node) !== lease.profile || executionFingerprint(node.execution) !== lease.executionFingerprint) return false;
    } catch { return false; }
    const attempt = node.currentAttempt ?? 0;
    const persisted = isDeepStrictEqual(node.admission, lease);
    // beginAttempt advances currentAttempt; it does not invalidate the same permit.
    return (attempt === lease.forAttempt - 1 && node.status === 'planned'
      && (!node.admission || persisted) && (!node.claim || node.claim.leaseId === lease.leaseId))
      || (attempt === lease.forAttempt && persisted);
  }
  function evaluate(req) {
    const { maxRunningNodes = Infinity, resourcePools = {} } = limits() ?? {};
    if (leases.size >= maxRunningNodes) return { status: 'queued', reason: 'sandbox admission slots held' };
    for (const [key, amount] of Object.entries(req.resources ?? {})) {
      if (key === 'machines') continue;
      const total = resourcePools[key] ?? 0;
      if (!Number.isInteger(amount) || amount < 0 || amount > total) return { status: 'denied', reason: 'invalid sandbox resource request' };
      const held = [...leases.values()].reduce((sum, lease) => sum + (lease.resources[key] ?? 0), 0);
      if (held + amount > total) return { status: 'queued', reason: key + ' admission quota held' };
    }
    return null;
  }
  function releasableNode(lease) {
    const node = read(lease.projectId, lease.nodeId);
    return identity(lease, node) && !holdsResources(node) && !sandboxAdmissionBlock(node) ? node : null;
  }
  function rememberRelease(lease, node) {
    releasedLeases.set(lease.leaseId, { lease: structuredClone(lease), attempt: node.currentAttempt ?? 0, sessionId: node.sessionId ?? null });
    if (releasedLeases.size > 1024) releasedLeases.delete(releasedLeases.keys().next().value);
  }
  function repeatedReleaseSafe(proof) {
    if (!proof) return false;
    const { lease } = proof, node = read(lease.projectId, lease.nodeId);
    if (!node || node.projectId !== lease.projectId || node.id !== lease.nodeId
      || (node.currentAttempt ?? 0) !== proof.attempt || (node.sessionId ?? null) !== proof.sessionId
      || (node.admission && !isDeepStrictEqual(node.admission, lease))
      || (node.claim && node.claim.leaseId !== lease.leaseId) || holdsResources(node) || sandboxAdmissionBlock(node)) return false;
    for (const current of leases.values()) if (current.projectId === lease.projectId && current.nodeId === lease.nodeId) return false;
    try { return sandboxProfileOf(node) === lease.profile && executionFingerprint(node.execution) === lease.executionFingerprint; }
    catch { return false; }
  }
  return {
    id: 'sandbox-admission',
    async acquire(req) {
      const node = read(req.projectId, req.nodeId);
      if (!node || sandboxAdmissionBlock(node) || node.status !== 'planned') return { status: 'denied', reason: 'sandbox node is not safely runnable' };
      let snapshot;
      try { snapshot = executionSnapshot(node.execution); } catch { return { status: 'denied', reason: 'invalid sandbox execution' }; }
      const forAttempt = (node.currentAttempt ?? 0) + 1;
      const resources = Object.fromEntries(Object.entries(node.needs ?? {}).filter(([key]) => key !== 'machines'));
      if (!snapshot.sandboxProfile || req.sandboxProfile !== snapshot.sandboxProfile
        || req.forAttempt !== forAttempt || !isDeepStrictEqual(req.execution, snapshot)
        || !isDeepStrictEqual(req.resources, resources) || (req.machines ?? 1) !== 1) return { status: 'denied', reason: 'sandbox request identity mismatch' };
      for (const known of leases.values()) {
        if (known.projectId === req.projectId && known.nodeId === req.nodeId) {
          return known.requestId === req.requestId && known.forAttempt === forAttempt && identity(known, node)
            ? { status: 'granted', lease: structuredClone(known) }
            : { status: 'contested', reason: 'older sandbox admission retained' };
        }
      }
      const blocked = evaluate(req);
      if (blocked) return blocked;
      const now = clock();
      const lease = {
        leaseId: 'sandbox-' + randomUUID(), broker: 'sandbox-admission',
        requestId: req.requestId, projectId: req.projectId, nodeId: req.nodeId,
        profile: snapshot.sandboxProfile, executionFingerprint: executionFingerprint(snapshot),
        forAttempt, launchGeneration: randomUUID(), resources, grantedAt: now,
        hardEndAt: Number.isFinite(req.walltimeMs) ? now + req.walltimeMs : null,
      };
      leases.set(lease.leaseId, structuredClone(lease));
      return { status: 'granted', lease: structuredClone(lease) };
    },
    async verify(lease, { projectId, nodeId }) {
      const known = leases.get(lease?.leaseId);
      return Boolean(known && known.projectId === projectId && known.nodeId === nodeId
        && isDeepStrictEqual(known, lease) && identity(known, read(projectId, nodeId)));
    },
    async release(leaseId) {
      const known = leases.get(leaseId);
      if (!known) return repeatedReleaseSafe(releasedLeases.get(leaseId))
        ? { released: true, alreadyReleased: true }
        : { released: false, held: true, reason: 'unknown or superseded admission lease' };
      const node = releasableNode(known);
      if (!node) return { released: false, held: true, reason: 'sandbox ownership or operation unresolved' };
      rememberRelease(known, node); leases.delete(leaseId);
      return { released: true };
    },
    releaseOrphans() {
      const released = [];
      for (const [id, lease] of leases) {
        const node = releasableNode(lease);
        if (!node) continue;
        rememberRelease(lease, node); leases.delete(id); released.push(id);
      }
      return released;
    },
    adopt(lease) {
      const node = lease && read(lease.projectId, lease.nodeId);
      if (lease?.broker !== 'sandbox-admission' || !isDeepStrictEqual(node?.admission, lease)
        || !identity(lease, node) || (leases.has(lease.leaseId) && !isDeepStrictEqual(leases.get(lease.leaseId), lease))) {
        throw new Error('persisted sandbox admission lease identity mismatch');
      }
      releasedLeases.delete(lease.leaseId);
      leases.set(lease.leaseId, structuredClone(lease));
    },
    // Active Host grants only; never expose the mutable map or clean-proof cache.
    snapshot() { return [...leases.values()].map(lease => structuredClone(lease)); },
    get size() { return leases.size; },
  };
}
