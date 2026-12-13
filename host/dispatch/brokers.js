import { reportFault } from '../observability/faults.js';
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
import { isConfirmedCoordinatorRelease } from '../cluster/devices.js';
import { resolveLocalLeasePhysicalDevices } from './physical-devices.js';

/**
 * @param {object} deps
 * @param {() => {maxRunningNodes?: number, resourcePools?: Record<string, number>}} deps.limits read live project config
 * @param {() => number} [deps.clock]
 */
export function createLocalPoolBroker({ limits, deviceLedger, externalBusyDevices = null, onRelease = null, clock = Date.now }) {
  const leases = new Map();

  function held() {
    const total = {};
    for (const lease of leases.values()) {
      for (const [resource, amount] of Object.entries(lease.resources ?? {})) total[resource] = (total[resource] ?? 0) + amount;
    }
    return total;
  }

  function externalBusyGpuCount() {
    if (typeof externalBusyDevices === 'function') {
      try {
        const raw = externalBusyDevices();
        if (Array.isArray(raw)) return raw.length;
        if (raw instanceof Set) return raw.size;
        if (raw && typeof raw === 'object') return Object.keys(raw).length;
      } catch (fault) {
        reportFault('dispatch/brokers.local-external-busy', fault);
      }
    }
    return typeof deviceLedger?.externalBusyIndices === 'function' ? deviceLedger.externalBusyIndices().length : 0;
  }

  function evaluate(req) {
    const { maxRunningNodes = Infinity, resourcePools = {} } = limits() ?? {};
    if (leases.size >= maxRunningNodes) return { status: 'queued', reason: `maxRunningNodes=${maxRunningNodes} reached` };
    const current = held();
    const extGpus = !req.devicePolicy ? externalBusyGpuCount() : 0;
    for (const [resource, amount] of Object.entries(req.resources ?? {})) {
      if (resource === 'machines' || amount <= 0) continue;
      const total = resourcePools[resource] ?? 0;
      const inUse = (current[resource] ?? 0) + (resource === 'gpu' ? extGpus : 0);
      if (amount > total) return { status: 'denied', reason: `needs ${amount} ${resource}, pool has ${total}` };
      if (inUse + amount > total) return { status: 'queued', reason: `${resource} ${inUse}/${total} held` };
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
      if (req.devicePolicy) {
        const assigned = deviceLedger?.reserve(req,lease.leaseId);
        if (!assigned?.ok) return { status:assigned?.status ?? 'denied', reason:assigned?.reason ?? 'device_runner_missing' };
        Object.assign(lease,assigned.fields);
        // Persisted with the lease before launch; identify this attempt's
        // transient scopes across process restarts, not just the last command.
        lease.deviceScopeId = randomUUID();
      }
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
      const hadLease = leases.delete(leaseId);
      const releasedLedger = deviceLedger?.release(leaseId);
      if (hadLease && !releasedLedger) deviceLedger?.notifyReleased?.(leaseId);
      if (typeof onRelease === 'function') {
        try { onRelease(leaseId); } catch (fault) { reportFault('dispatch/brokers.local-on-release', fault); }
      }
    },
    async shrink(leaseId, nextResources) {
      const lease = leases.get(leaseId);
      if (!lease) return { ok: false, code: 'unknown_lease' };
      if (lease.devicePolicy) return {ok:false, code:'shrink_requires_readmission'};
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
        if (live.has(lease.nodeId) || lease.devicePolicy) continue;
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

// Multiple project brokers share one facade/holder. Two tickets can be
// promoted in one dispatch; each must recognize the other as a tracked
// request without ever acquiring the other broker's release authority.
const queueTicketsByFacade = new WeakMap();

/**
 * @param {object} deps
 * @param {object} deps.cluster facade from createClusterAdmin().facade
 * @param {() => number} [deps.clock]
 * @param {number} [deps.livenessTtlMs] renewal TTL; the walltime bound is `hardEndAt`
 */
export function createClusterBroker({ cluster, deviceLedger, clock = Date.now, livenessTtlMs = 120_000 }) {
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
        coordinatorId: typeof status.coordinatorId === 'string' ? status.coordinatorId : null,
        clusterId: typeof status.clusterId === 'string' ? status.clusterId : null,
        instanceId: typeof status.instanceId === 'string' ? status.instanceId : null,
        machineId: typeof status.machineId === 'string' ? status.machineId : null,
      };
    } catch (fault) {
      reportFault('dispatch/brokers.readClusterOrigin:156', fault);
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

  const tickets = queueTicketsByFacade.get(cluster) ?? new Map();
  if (cluster && typeof cluster === 'object') queueTicketsByFacade.set(cluster, tickets);
  function knownTicket(item, origin) {
    const prior = tickets.get(item.queueTicket);
    return Boolean(prior && originsEqual(prior.origin, origin) && prior.requestId === item.requestId
      && prior.projectId === item.projectId && prior.nodeId === item.nodeId && item.holderId === origin.instanceId);
  }
  function validQueueGrant(lease, req, origin) {
    const shape = req?.shapes?.[0];
    const machines = shape?.machines ?? req?.machines ?? 1;
    const amount = shape?.machines ? machines * shape.gpusPerMachine : req?.amount ?? req?.resources?.gpu;
    const placement = machines > 1 ? 'fleet' : (req?.placement ?? 'local');
    const ids = lease.deviceIds;
    const groups = lease.machines ?? [{ machineId: lease.machineId, deviceIds: ids }];
    if (!Number.isFinite(lease.grantedAt) || !Number.isFinite(lease.expiresAt) || lease.expiresAt <= lease.grantedAt
      || (lease.hardEndAt != null && (!Number.isFinite(lease.hardEndAt) || lease.hardEndAt <= lease.grantedAt))
      || (lease.placement ?? 'local') !== placement || (lease.pool !== undefined && lease.pool !== 'gpu')
      || (placement === 'local' && origin.machineId && lease.machineId !== origin.machineId)
      || !Array.isArray(ids) || ids.length !== amount || new Set(ids).size !== amount
      || !ids.every(id => typeof id === 'string' && id.trim())
      || !Array.isArray(groups) || groups.length !== machines || !groups.length || groups[0]?.machineId !== lease.machineId
      || !groups.every(group => typeof group?.machineId === 'string' && group.machineId.trim()
        && Array.isArray(group.deviceIds) && group.deviceIds.length)
      || new Set(groups.map(group => group.machineId)).size !== machines) return false;
    const flat = groups.flatMap(group => group.deviceIds);
    return flat.length === amount && new Set(flat).size === amount && flat.every(id => ids.includes(id));
  }
  function normalize(lease, req, priorLease = null) {
    const { autoGeneration: ignored, devicePolicy: _policy, physicalDevices: _devices, physicalInventory: _inventory, deviceScopeId: _scopeId, ...fields } = lease;
    if (req?.devicePolicy) {
      const selected = (lease.deviceIds ?? []).map(id => req.deviceMap?.find(row => row.id === id)?.index);
      if (!validQueueGrant(lease,req,readClusterOrigin() ?? {}) || selected.some(id => !Number.isInteger(id))
          || lease.holderId !== readClusterOrigin()?.instanceId || lease.requestId !== req.requestId
          || lease.projectId !== req.projectId || lease.nodeId !== req.nodeId) {
        throw Object.assign(new Error('Cluster grant did not match the pinned device request.'), { code:'device_grant_mismatch' });
      }
      fields.devicePolicy = structuredClone(req.devicePolicy);
      fields.physicalDevices = selected.sort((a,b)=>a-b);
      fields.deviceScopeId = priorLease?.deviceScopeId ?? randomUUID();
    } else if (priorLease?.deviceScopeId) {
      fields.deviceScopeId = priorLease.deviceScopeId;
    }
    return {
      ...fields,
      ...(req?.autoGeneration != null ? { autoGeneration: req.autoGeneration } : {}),
      broker: 'cluster',
      requestId: lease.requestId ?? req?.requestId,
      projectId: lease.projectId ?? req?.projectId,
      nodeId: lease.nodeId ?? req?.nodeId,
      machines: lease.machines ?? [{ machineId: lease.machineId, deviceIds: lease.deviceIds ?? [] }],
      hardEndAt: lease.hardEndAt ?? priorLease?.hardEndAt ?? (Number.isFinite(req?.walltimeMs) ? (lease.grantedAt ?? clock()) + req.walltimeMs : null),
    };
  }

  return {
    id: 'cluster',
    currentOrigin: () => readClusterOrigin(),
    restoreTicket({ticket,origin,req}) {
      if (!originsEqual(origin,readClusterOrigin()) || !origin.coordinatorId || !ticket) return false;
      const scoped = {requestId:req.requestId, projectId:req.projectId, nodeId:req.nodeId, origin};
      if (tickets.has(ticket) && !isDeepStrictEqual(tickets.get(ticket),scoped)) return false;
      tickets.set(ticket,scoped);
      return true;
    },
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
    async reconcilePendingRequest({ requestId, projectId, nodeId, origin, req = null, queued = false, queueTicket = null }) {
      if (queued && (!origin?.managerId || !req || req.requestId !== requestId || req.projectId !== projectId
        || req.nodeId !== nodeId)) return { status: 'unknown', reason: 'missing-queue-scope' };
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
      } catch (fault) {
        reportFault('dispatch/brokers.createClusterBroker:268', fault);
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
        || (queued && origin.coordinatorId && snap.coordinatorId !== origin.coordinatorId)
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
          const tracked = (queued && knownTicket(item, origin))
            || (originsEqual(origin, cluster.leaseOriginOf?.(item.leaseId, origin.managerId))
              && cluster.isLeaseLiveSync?.(item.leaseId, { managerId: origin.managerId }) === true);
          if (!tracked) return { status: 'unknown', reason: 'untracked-holder-lease' };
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
      if (queued) {
        if (new Set(snap.leases.map(row => row.leaseId)).size !== snap.leases.length) {
          return { status: 'unknown', reason: 'duplicate-lease-id' };
        }
        const row = matchedLease ?? matchedQueue;
        if (row && (row.queueTicket ?? null) !== queueTicket) return { status: 'unknown', reason: 'queue-ticket-mismatch' };
        if (queueTicket && [...snap.queue, ...snap.leases].some(item => item !== row && item.queueTicket === queueTicket)) {
          return { status: 'unknown', reason: 'duplicate-queue-ticket' };
        }
        if (matchedLease && !validQueueGrant(matchedLease, req, origin)) {
          return { status: 'unknown', reason: 'invalid-queue-grant' };
        }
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
        const storedReq = req ? structuredClone(req) : (existingGranted?.req ?? null);
        const lease = normalize(matchedLease, storedReq ?? { projectId, nodeId, requestId }, existingGranted?.lease ?? null);
        const adoptedOrigin = typeof cluster.adoptLeaseOrigin === 'function' && origin.managerId
          ? cluster.adoptLeaseOrigin(lease.leaseId, origin.managerId)
          : null;
        const pinnedOrigin = adoptedOrigin
          ?? (typeof cluster.leaseOriginOf === 'function'
            ? cluster.leaseOriginOf(lease.leaseId, origin.managerId ?? null)
            : null);
        if (queued && ((typeof cluster.adoptLeaseOrigin === 'function' && !adoptedOrigin)
          || (pinnedOrigin && !originsEqual(origin, pinnedOrigin)))) {
          return { status: 'unknown', reason: 'queue-origin-not-adopted' };
        }
        const resolvedOrigin = pinnedOrigin ?? origin;
        const pinnedByFacade = Boolean(pinnedOrigin?.managerId && typeof cluster.releaseForOrigin === 'function');
        granted.set(lease.leaseId, { lease, req: storedReq, origin: resolvedOrigin, pinnedByFacade });
        return { status: 'granted', lease };
      }
      if (matchedQueue) {
        return { status: 'queued', position: matchedQueue.position ?? null, queueDepth: snap.queue.length };
      }
      return { status: 'absent' };
    },
    async cancelQueued({ requestId, projectId, nodeId, origin, queueTicket }) {
      const current = () => origin?.managerId && originsEqual(origin, readClusterOrigin())
        && cluster.enabled === true && !cluster.isBlocked?.() && !cluster.isReconfiguring?.();
      const owner = { requestId, projectId, nodeId, queueTicket, holderId: origin?.instanceId, clusterId: origin?.clusterId };
      if (!current() || !knownTicket(owner, origin) || typeof cluster.cancelQueued !== 'function') return { released: false };
      const ack = await cluster.cancelQueued({ ...owner, origin });
      if (!current() || !knownTicket(owner, origin) || !isDeepStrictEqual(ack, { status: 'cancelled', ...owner })) {
        return { released: false };
      }
      tickets.delete(queueTicket);
      return { released: true };
    },
    async acquire(req) {
      const shape = Array.isArray(req.shapes) && req.shapes[0]?.machines
        ? { amount: req.shapes[0].machines * req.shapes[0].gpusPerMachine, machines: req.shapes[0].machines }
        : { amount: req.amount ?? req.resources?.gpu ?? 1, machines: req.machines ?? 1 };
      const placement = shape.machines > 1 ? 'fleet' : (req.placement ?? 'local');
      const originBefore = readClusterOrigin();
      let effectiveAllowedDeviceIds = req.allowedDeviceIds;
      if (placement === 'local' && !effectiveAllowedDeviceIds && deviceLedger?.localOccupiedIndices) {
        const localBusy = deviceLedger.localOccupiedIndices({
          excludeProjectId: req.projectId,
          excludeNodeId: req.nodeId,
        });
        if (localBusy.size > 0) {
          const clusterStatus = typeof cluster.getStatus === 'function' ? (cluster.getStatus() ?? null) : null;
          const localMachineId = typeof clusterStatus?.machineId === 'string' && clusterStatus.machineId.trim()
            ? clusterStatus.machineId.trim()
            : null;
          const invDevices = Array.isArray(clusterStatus?.devices)
            ? clusterStatus.devices.filter((d) => d && typeof d === 'object' && (!localMachineId || !d.machineId || d.machineId === localMachineId))
            : [];
          if (invDevices.length > 0) {
            const freeIds = [];
            for (const dev of invDevices) {
              const resolved = resolveLocalLeasePhysicalDevices({ placement: 'local', machineId: localMachineId, deviceIds: [dev.id] }, clusterStatus);
              if (resolved.indices.length === 1 && !localBusy.has(resolved.indices[0])) {
                freeIds.push(dev.id);
              }
            }
            if (freeIds.length < shape.amount) {
              return markClusterNoExternalEffect({
                status: 'queued',
                code: 'physical_devices_busy',
                reason: `local physical GPU(s) [${[...localBusy].join(',')}] already occupied on this host`,
              });
            }
            effectiveAllowedDeviceIds = freeIds;
          }
        }
      }
      let result;
      try {
        result = await cluster.acquire({
          requestId: req.requestId,
          projectId: req.projectId,
          nodeId: req.nodeId,
          amount: shape.amount,
          ...(effectiveAllowedDeviceIds ? { allowedDeviceIds: effectiveAllowedDeviceIds } : {}),
          machines: shape.machines,
          placement,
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
        if (deviceLedger && typeof deviceLedger.localConflictsFor === 'function') {
          const clusterStatus = typeof cluster.getStatus === 'function' ? (cluster.getStatus() ?? null) : null;
          const conflicts = deviceLedger.localConflictsFor(lease, clusterStatus);
          if (conflicts.length > 0) {
            let releaseRes = null;
            try {
              releaseRes = pinnedByFacade && origin?.managerId
                ? await cluster.releaseForOrigin(lease.leaseId, origin.managerId)
                : await cluster.release(lease.leaseId);
            } catch (fault) {
              reportFault('dispatch/brokers.local-conflict-release', fault, { leaseId: lease.leaseId, conflicts });
            }
            const releaseOk = isConfirmedCoordinatorRelease(releaseRes);
            if (releaseOk) {
              return markClusterNoExternalEffect({
                status: 'queued',
                code: 'physical_devices_busy',
                reason: `local physical GPU(s) [${conflicts.join(',')}] already occupied on this host`,
              });
            }
            return {
              status: 'denied',
              reason: `local physical GPU(s) [${conflicts.join(',')}] conflicted and cluster release was unconfirmed`,
            };
          }
        }
        granted.set(lease.leaseId, { lease, req: structuredClone(req), origin, pinnedByFacade });
        return { status: 'granted', lease };
      }
      if (result?.status === 'queued' && (result.ok === false || result.error != null || result.lease != null
        || (result.queueTicket !== undefined && (typeof result.queueTicket !== 'string' || !result.queueTicket.trim())))) {
        return { status: 'denied', reason: 'malformed-cluster-ticket' };
      }
      if (result?.status === 'queued' && typeof result.queueTicket === 'string' && result.queueTicket.trim()
        && originBefore?.managerId && originsEqual(originBefore, readClusterOrigin())) {
        const { requestId, projectId, nodeId } = req;
        tickets.set(result.queueTicket, { requestId, projectId, nodeId, origin: originBefore });
        if (tickets.size > 4096) tickets.delete(tickets.keys().next().value);
      }
      if (result?.status === 'reserved' || result?.status === 'contested' || result?.status === 'queued') return result;
      return { status: 'denied', reason: result?.reason ?? 'coordinator-refused' };
    },
    async renew(leaseId, ttlMs) {
      const entry = granted.get(leaseId);
      const remainingWalltime = Number.isFinite(entry?.lease?.hardEndAt)
        ? Math.max(0, entry.lease.hardEndAt - clock())
        : 0;
      const effectiveTtlMs = Number.isFinite(ttlMs) && ttlMs > 0
        ? ttlMs
        : (remainingWalltime > 0 ? remainingWalltime + livenessTtlMs : livenessTtlMs);
      const result = await cluster.renew(leaseId, effectiveTtlMs);
      if (result?.status !== 'renewed') {
        // Keep the entry in `granted` so subsequent release() can still confirm
        // coordinator release and call deviceLedger.release(leaseId), while marking
        // it lost so verify() rejects it immediately.
        if (entry) entry.lost = true;
        return { status: 'lost', reason: result?.reason ?? 'lost' };
      }
      let renewedLease;
      if (entry) {
        const hasFullGrant = Boolean(
          result.lease
          && Array.isArray(result.lease.deviceIds)
          && Number.isFinite(result.lease.grantedAt),
        );
        const canNormalize = Boolean(
          hasFullGrant
          && entry.req
          && (!entry.req.devicePolicy || Array.isArray(entry.req.deviceMap)),
        );
        if (canNormalize) {
          renewedLease = normalize(result.lease, entry.req, entry.lease);
        } else {
          renewedLease = {
            ...entry.lease,
            ...(Number.isFinite(result.lease?.expiresAt) ? { expiresAt: result.lease.expiresAt } : {}),
            ...(Number.isFinite(result.lease?.hardEndAt) ? { hardEndAt: result.lease.hardEndAt } : {}),
            ...(Number.isFinite(result.lease?.renewedAt) ? { renewedAt: result.lease.renewedAt } : {}),
          };
        }
        entry.lease = renewedLease;
        entry.lost = false;
      } else {
        renewedLease = result.lease && !result.lease.devicePolicy
          ? normalize(result.lease, result.lease, null)
          : (result.lease ?? null);
      }
      return { status: 'renewed', lease: renewedLease };
    },
    async release(leaseId, options = null) {
      const queuedOwner = options?.queuedOwner;
      const entry = typeof leaseId === 'string' && leaseId ? granted.get(leaseId) : null;
      if (!entry) return { released: false, held: true, reason: 'unknown-cluster-lease' };
      if (queuedOwner && (!originsEqual(queuedOwner.origin, entry.origin)
        || !isDeepStrictEqual(queuedOwner.lease, entry.lease))) {
        return { released: false, held: true, reason: 'cluster-ticket-owner-changed' };
      }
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
      if (!isConfirmedCoordinatorRelease(result)) {
        return { released: false, held: true, reason: 'coordinator-release-unconfirmed' };
      }
      if (granted.get(leaseId) !== entry) return { released: false, held: true, reason: 'cluster-lease-owner-changed' };
      granted.delete(leaseId);
      deviceLedger?.release(leaseId);
      if (entry.lease.queueTicket && knownTicket(entry.lease, entry.origin)) tickets.delete(entry.lease.queueTicket);
      return { released: true };
    },
    async verify(lease, { projectId, nodeId }) {
      const entry = granted.get(lease?.leaseId);
      const known = entry?.lease;
      if (!known || entry.lost === true || known.projectId !== projectId || known.nodeId !== nodeId) return false;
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
  function identity(lease, node, releaseUnused = false) {
    if (!node || node.id !== lease.nodeId || node.projectId !== lease.projectId) return false;
    try {
      if (sandboxProfileOf(node) !== lease.profile || executionFingerprint(node.execution) !== lease.executionFingerprint) return false;
    } catch (fault) { reportFault('dispatch/brokers.identity:562', fault); return false; }
    const attempt = node.currentAttempt ?? 0;
    const persisted = isDeepStrictEqual(node.admission, lease);
    // beginAttempt advances currentAttempt; it does not invalidate the same permit.
    return (attempt === lease.forAttempt - 1 && (node.status === 'planned' || releaseUnused)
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
    const proof = node?.hostBudgetCleanup;
    // A failed model selection can end before beginAttempt increments the
    // attempt number. This proof is valid for release only, never for launch.
    const unused = proof?.phase === 'before-acquire' && proof.verifiedClean === true
      && proof.leaseId === lease.leaseId && proof.attempt === (node.currentAttempt ?? 0)
      && proof.sessionId === node.sessionId && ['failed', 'cancelled'].includes(node.status)
      && node.hostBudgetReservation?.effectStarted === false && node.hostBudgetReservation.bound?.leaseId === lease.leaseId
      && node.claim?.leaseId === lease.leaseId && isDeepStrictEqual(node.admission, lease);
    return identity(lease, node, unused) && !holdsResources(node) && !sandboxAdmissionBlock(node) ? node : null;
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
    catch (fault) { reportFault('dispatch/brokers.repeatedReleaseSafe:607', fault); return false; }
  }
  return {
    id: 'sandbox-admission',
    async acquire(req) {
      const node = read(req.projectId, req.nodeId);
      if (!node || sandboxAdmissionBlock(node) || node.status !== 'planned') return { status: 'denied', reason: 'sandbox node is not safely runnable' };
      let snapshot;
      try { snapshot = executionSnapshot(node.execution); } catch (fault) { reportFault('dispatch/brokers.createSandboxAdmissionBroker:615', fault); return { status: 'denied', reason: 'invalid sandbox execution' }; }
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
        ...(req.devicePolicy ? {devicePolicy:structuredClone(req.devicePolicy)} : {}),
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
