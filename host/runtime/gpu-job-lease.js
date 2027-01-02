/**
 * Exclusive local and cluster GPU lease manager for on-demand `gpu_job` runs.
 *
 * Responsibilities:
 * - Strict integer GPU count and project pool-cap enforcement (both local & cluster).
 * - Cross-project local occupancy accounting (physical devices + unpinned local GPU leases).
 * - Bidirectional mutual exclusion with `deviceLedger`, `busyDevices`, and `quarantinedDevices`.
 * - Cluster queued-ticket cancellation verification & promoted-lease reclaim by `requestId`.
 * - Confirmed `cluster.release` ACK checks with durable hold retention + bounded background retries.
 */
import { LabError } from '../git-engine.js';
import { reportFault } from '../observability/faults.js';
import { discoverPhysical, physicalOwners, requireDeviceRunner, resolveLocalLeasePhysicalDevices } from '../dispatch/physical-devices.js';
import { candidates as policyDeviceCandidates, clusterDeviceMap, selectionMatches } from '../dispatch/device-policy.js';
import { holdsResources, sandboxProfileOf } from '../sandbox-state.js';
import {
  buildLocalClusterInventory,
  findVerifiedPromotedLease,
  isClusterLeaseValidNow as checkClusterLeaseValidNow,
  isClusterReleaseConfirmed,
  readClusterOrigin,
  resolveClusterGrantedOrdinals,
  resolveGpuOrdinal,
  verifyGrantedClusterLease,
} from './gpu-job-lease-verify.js';

export { isClusterReleaseConfirmed, resolveClusterGrantedOrdinals, resolveGpuOrdinal };

function isSandboxOwnedNode(node) {
  if (!node || typeof node !== 'object') return false;
  return Boolean(
    sandboxProfileOf(node)
    || node.sandbox?.backend === 'opensandbox'
    || node.sandboxGate
    || node.admission?.broker === 'sandbox-admission',
  );
}

export function createGpuJobLeaseManager({
  store,
  cluster = null,
  deviceLedger = null,
  onUnconfirmedReleaseSettled = null,
  releaseRetryBaseMs = 1000,
} = {}) {
  const busyDevices = new Map(); // deviceId (string) -> { jobId, projectId, nodeId, startedAt, ... }
  const quarantinedDevices = new Map(); // deviceId (string) -> { jobId, childPid, quarantinedAt, reason }
  const pendingClusterSlots = new Map(); // jobId -> { projectId, gpuCount }
  const unconfirmedReleases = new Map(); // leaseId -> { leaseId, jobId, projectId, nodeId, gpuNodeId, gpuCount, allocated, hold, timer, attempts }
  const waiters = [];
  let waiterSeq = 0;
  let waiterRecheckTimer = null;
  const localRrCursors = new Map(); // projectId -> next candidate start index

  function activeJobIds() {
    const ids = new Set();
    for (const entry of busyDevices.values()) {
      if (entry?.jobId) ids.add(entry.jobId);
    }
    for (const entry of quarantinedDevices.values()) {
      if (entry?.jobId) ids.add(entry.jobId);
    }
    return ids;
  }

  function availableDeviceIdsFor(project) {
    const policyDevs = policyDeviceCandidates(project?.config?.devicePolicy);
    if (Array.isArray(policyDevs) && policyDevs.length > 0) {
      return policyDevs.map((d) => String(d));
    }
    const poolCount = Math.max(0, Number(project?.config?.resourcePools?.gpu ?? 0));
    return Array.from({ length: poolCount }, (_, i) => String(i));
  }

  /**
   * Project-scoped GPU pool cap (applies equally to local and cluster modes).
   * Counts GPUs currently held by active `gpu_job`s and non-`gpu_job` nodes in
   * this project so aggregate concurrent usage never exceeds `resourcePools.gpu`.
   */
  function projectGpuPoolCapacity(project, { excludePendingJobId = null, excludeJobId = null } = {}) {
    const policyDevs = policyDeviceCandidates(project?.config?.devicePolicy);
    const pools = project?.config?.resourcePools && typeof project.config.resourcePools === 'object'
      ? project.config.resourcePools
      : null;
    let poolCap = null;
    if (pools && Object.hasOwn(pools, 'gpu')) {
      poolCap = Math.max(0, Number(pools.gpu ?? 0));
    } else if (pools && !policyDevs.length) {
      // Explicit resourcePools object without 'gpu' means 0 GPUs allowed
      poolCap = 0;
    }
    if (policyDevs.length > 0) {
      poolCap = poolCap === null ? policyDevs.length : Math.min(poolCap, policyDevs.length);
    }
    if (poolCap === null) return { poolCap: Infinity, inUse: 0 };

    const trackedJobIds = activeJobIds();
    if (excludeJobId) trackedJobIds.add(excludeJobId);
    let inUse = 0;
    const countedBusyKeys = new Set();
    for (const [devId, entry] of busyDevices.entries()) {
      if (excludeJobId && entry?.jobId === excludeJobId) continue;
      if (entry?.projectId === project.id) {
        countedBusyKeys.add(devId);
        inUse += 1;
      }
    }
    for (const [devId, entry] of quarantinedDevices.entries()) {
      if (excludeJobId && entry?.jobId === excludeJobId) continue;
      if (entry?.projectId === project.id && !countedBusyKeys.has(devId)) {
        countedBusyKeys.add(devId);
        inUse += 1;
      }
    }
    for (const [pJobId, pending] of pendingClusterSlots.entries()) {
      if (pJobId === excludePendingJobId || pJobId === excludeJobId) continue;
      if (pending?.projectId === project.id) {
        inUse += Math.max(0, Number(pending.gpuCount ?? 0));
      }
    }
    for (const unconf of unconfirmedReleases.values()) {
      if (unconf?.projectId !== project.id) continue;
      if (excludeJobId && unconf.jobId === excludeJobId) continue;
      if (unconf.jobId) trackedJobIds.add(unconf.jobId);
      const alreadyCounted = (unconf.allocated ?? []).filter((devId) => countedBusyKeys.has(devId)).length;
      const remaining = Math.max(0, Number(unconf.gpuCount ?? (unconf.allocated?.length || 1)) - alreadyCounted);
      inUse += remaining;
    }
    if (store && typeof store.listNodes === 'function' && project?.id) {
      for (const n of store.listNodes(project.id)) {
        if (!n || n.archivedAt) continue;
        if (n.kind === 'gpu_job') {
          if (n.gpuJob?.jobId && trackedJobIds.has(n.gpuJob.jobId)) continue;
          if (n.status === 'running' || n.lease || n.resourcesHeld || n.termination?.verifiedClean === false) {
            inUse += Math.max(0, Number(n.resourcesHeld?.gpu ?? n.lease?.resources?.gpu ?? n.needs?.gpu ?? 0));
          }
          continue;
        }
        if (n.status === 'running' || holdsResources(n) || n.lease || n.resourcesHeld) {
          inUse += Math.max(0, Number(n.resourcesHeld?.gpu ?? n.lease?.resources?.gpu ?? n.needs?.gpu ?? 0));
        }
      }
    }
    return { poolCap, inUse };
  }

  /**
   * Per-node `requestedGpu` budget cap. When a parent node explicitly declares
   * a positive integer `requestedGpu`, single calls and concurrent `gpu_job_run`
   * calls on that parent cannot exceed `requestedGpu`. Undeclared (`null`/0)
   * falls back to the project pool rules.
   */
  function parentGpuBudgetCapacity(projectId, parentNode, { excludePendingJobId = null, excludeJobId = null } = {}) {
    const reqCap = Number.isSafeInteger(parentNode?.requestedGpu) && parentNode.requestedGpu > 0
      ? parentNode.requestedGpu
      : null;
    if (reqCap === null || !projectId || !parentNode?.id) return { nodeCap: Infinity, inUse: 0 };

    const parentId = parentNode.id;
    const trackedJobIds = activeJobIds();
    if (excludeJobId) trackedJobIds.add(excludeJobId);
    let inUse = 0;
    const countedBusyKeys = new Set();
    for (const [devId, entry] of busyDevices.entries()) {
      if (excludeJobId && entry?.jobId === excludeJobId) continue;
      if (entry?.projectId === projectId && entry?.nodeId === parentId) {
        countedBusyKeys.add(devId);
        inUse += 1;
      }
    }
    for (const [devId, entry] of quarantinedDevices.entries()) {
      if (excludeJobId && entry?.jobId === excludeJobId) continue;
      if (entry?.projectId === projectId && entry?.nodeId === parentId && !countedBusyKeys.has(devId)) {
        countedBusyKeys.add(devId);
        inUse += 1;
      }
    }
    for (const [pJobId, pending] of pendingClusterSlots.entries()) {
      if (pJobId === excludePendingJobId || pJobId === excludeJobId) continue;
      if (pending?.projectId === projectId && pending?.nodeId === parentId) {
        inUse += Math.max(0, Number(pending.gpuCount ?? 0));
      }
    }
    for (const unconf of unconfirmedReleases.values()) {
      if (unconf?.projectId !== projectId || unconf?.nodeId !== parentId) continue;
      if (excludeJobId && unconf.jobId === excludeJobId) continue;
      if (unconf.jobId) trackedJobIds.add(unconf.jobId);
      const alreadyCounted = (unconf.allocated ?? []).filter((devId) => countedBusyKeys.has(devId)).length;
      const remaining = Math.max(0, Number(unconf.gpuCount ?? (unconf.allocated?.length || 1)) - alreadyCounted);
      inUse += remaining;
    }
    const childList = typeof store?.childrenOf === 'function'
      ? (store.childrenOf(projectId, parentId) ?? [])
      : (typeof store?.listNodes === 'function' ? (store.listNodes(projectId, { includeArchived: true }) ?? []) : []);
    for (const n of childList) {
      if (!n || n.kind !== 'gpu_job') continue;
      const ownerParent = n.parentId ?? n.gpuJob?.parentNodeId ?? null;
      if (ownerParent !== parentId) continue;
      if (n.gpuJob?.jobId && trackedJobIds.has(n.gpuJob.jobId)) continue;
      if (n.status === 'running' || n.lease || n.resourcesHeld || n.termination?.verifiedClean === false) {
        inUse += Math.max(0, Number(n.resourcesHeld?.gpu ?? n.lease?.resources?.gpu ?? n.needs?.gpu ?? 0));
      }
    }
    return { nodeCap: reqCap, inUse };
  }

  function assertNodeGpuBudgetAllows(projectId, parentNode, gpuCount, options = {}) {
    const { nodeCap, inUse } = parentGpuBudgetCapacity(projectId, parentNode, options);
    if (gpuCount > nodeCap) {
      throw new LabError(
        'gpu_pool_insufficient',
        `requested ${gpuCount} GPU(s) exceeds node ${parentNode?.id ?? ''} requestedGpu budget (${nodeCap})`,
        409,
      );
    }
    if (inUse + gpuCount > nodeCap) {
      return { ok: false, nodeCap, inUse };
    }
    return { ok: true, nodeCap, inUse };
  }

  function assertDevicePolicyCountAllows(project, gpuCount) {
    const policy = project?.config?.devicePolicy;
    if (!policy) return;
    const allowed = policyDeviceCandidates(policy);
    if (Array.isArray(policy.physicalDevices) && policy.physicalDevices.length > 0 && gpuCount !== policy.physicalDevices.length) {
      throw new LabError(
        'device_policy_invalid',
        `devicePolicy pins ${policy.physicalDevices.length} physical GPU(s) [${policy.physicalDevices.join(', ')}]; gpu_job_run must request gpu=${policy.physicalDevices.length}`,
        400,
      );
    }
    if (gpuCount > allowed.length) {
      throw new LabError(
        'gpu_pool_insufficient',
        `requested ${gpuCount} GPU(s) exceeds devicePolicy allowlist (${allowed.length} card(s))`,
        409,
      );
    }
  }

  /**
   * Verify and reserve exact host-side physical device inventory for a
   * `devicePolicy` GPU job before launching its kernel cgroup scope.
   */
  function claimDevicePolicyInventory(project, allocatedStrings, jobMeta) {
    const policy = project?.config?.devicePolicy;
    if (!policy) return { physicalInventory: null, ledgerLeaseId: null };
    const allocatedNums = (allocatedStrings ?? []).map((id) => Number(id));
    if (allocatedNums.length === 0
      || allocatedNums.some((n) => !Number.isSafeInteger(n) || n < 0 || n > 1023)
      || !selectionMatches(policy, allocatedNums, allocatedNums.length)) {
      throw new LabError(
        'device_policy_invalid',
        `allocated GPU(s) [${(allocatedStrings ?? []).join(',')}] do not satisfy project devicePolicy`,
        409,
      );
    }
    if (deviceLedger && typeof deviceLedger.reserve === 'function') {
      const reserved = deviceLedger.reserve(
        {
          devicePolicy: policy,
          amount: allocatedNums.length,
          projectId: project.id,
          nodeId: jobMeta?.nodeId ?? null,
        },
        jobMeta.jobId,
        allocatedNums,
      );
      if (!reserved?.ok || !Array.isArray(reserved.fields?.physicalInventory)) {
        const queued = reserved?.status === 'queued';
        throw new LabError(
          queued ? 'gpu_busy' : 'device_unavailable',
          `Physical device verification failed (${reserved?.reason ?? 'unavailable'})`,
          queued ? 503 : 409,
        );
      }
      return { physicalInventory: reserved.fields.physicalInventory, ledgerLeaseId: jobMeta.jobId };
    }
    try {
      requireDeviceRunner();
      const physicalInventory = allocatedNums.map((idx) => discoverPhysical(idx)).filter(Boolean);
      if (physicalInventory.length !== allocatedNums.length
        || new Set(physicalInventory.map((d) => d.kind)).size !== 1
        || new Set(physicalInventory.map((d) => d.rdev)).size !== physicalInventory.length) {
        throw new Error('Not enough distinct verified physical devices.');
      }
      return { physicalInventory, ledgerLeaseId: null };
    } catch (error) {
      throw new LabError(
        'device_unavailable',
        error instanceof Error ? error.message : String(error),
        409,
      );
    }
  }

  function releaseDevicePolicyLedger(ledgerLeaseId) {
    if (!ledgerLeaseId || !deviceLedger || typeof deviceLedger.release !== 'function') return;
    try { deviceLedger.release(ledgerLeaseId); } catch (fault) { reportFault('gpu-job.ledger-release', fault, { ledgerLeaseId }); }
  }

  function reserveAsyncSlot(project, parentNode, gpuCount, jobId) {
    assertDevicePolicyCountAllows(project, gpuCount);
    const poolCheck = assertProjectPoolAllows(project, gpuCount);
    if (!poolCheck.ok) {
      throw new LabError(
        'gpu_busy',
        `Project GPU pool limit reached (${poolCheck.inUse}/${poolCheck.poolCap} held); cannot acquire ${gpuCount} more GPU(s)`,
        503,
      );
    }
    const nodeCheck = assertNodeGpuBudgetAllows(project.id, parentNode, gpuCount);
    if (!nodeCheck.ok) {
      throw new LabError(
        'gpu_busy',
        `Node ${parentNode?.id ?? ''} requestedGpu budget reached (${nodeCheck.inUse}/${nodeCheck.nodeCap} held); cannot acquire ${gpuCount} more GPU(s)`,
        503,
      );
    }
    pendingClusterSlots.set(jobId, { projectId: project.id, nodeId: parentNode?.id ?? null, gpuCount });
  }

  function releaseAsyncSlot(jobId) {
    if (jobId && pendingClusterSlots.delete(jobId)) {
      drainWaiters();
    }
  }

  function assertProjectPoolAllows(project, gpuCount, options = {}) {
    const { poolCap, inUse } = projectGpuPoolCapacity(project, options);
    if (gpuCount > poolCap) {
      throw new LabError(
        'gpu_pool_insufficient',
        `requested ${gpuCount} GPU(s) but project pool only has ${poolCap}`,
        409,
      );
    }
    if (inUse + gpuCount > poolCap) {
      return { ok: false, poolCap, inUse };
    }
    return { ok: true, poolCap, inUse };
  }

  /**
   * Collect physical devices and unpinned local GPU counts currently held across
   * ALL projects on this Host so on-demand jobs never collide with another
   * project's running or unsettled local GPU nodes (including non-devicePolicy
   * local cluster leases that only carry `lease.deviceIds`).
   */
  function externalOccupied(project, clusterStatus = null) {
    const occupiedIds = new Set();
    let unpinnedRunningGpus = 0;
    let unmappedLocalDevices = 0;
    const trackedJobIds = activeJobIds();
    const effectiveClusterStatus = clusterStatus ?? (typeof cluster?.getStatus === 'function' ? (cluster.getStatus() ?? null) : null);

    if (typeof deviceLedger?.heldDeviceIndices === 'function') {
      try {
        for (const id of deviceLedger.heldDeviceIndices()) {
          if (Number.isInteger(id) && id >= 0) occupiedIds.add(String(id));
        }
      } catch (fault) {
        reportFault('gpu-job.device-ledger-held', fault);
      }
    }
    const inspectNodeOccupancy = (n) => {
      if (!n || n.archivedAt) return;
      if (n.kind === 'gpu_job' && n.gpuJob?.jobId && trackedJobIds.has(n.gpuJob.jobId)) return;
      // OpenSandbox nodes (including legacy projects without `config.executionMode`)
      // never hold unpinned local host GPUs; any live or unverified OpenSandbox
      // container's exact physical renders are already recorded in `occupiedIds`
      // via `physicalOwners(store, effectiveClusterStatus)`.
      if (isSandboxOwnedNode(n)) return;
      const hasActiveLease = Boolean(n.lease && !(n.lease.state === 'released' && n.lease.verifiedClean === true));
      const hasHeldResources = Number(n.resourcesHeld?.gpu ?? 0) > 0;
      const activeOrHeld = n.status === 'running' || hasHeldResources || hasActiveLease;
      if (hasActiveLease) {
        const resolved = resolveLocalLeasePhysicalDevices(n.lease, effectiveClusterStatus);
        if (resolved.remote) return;
        if (resolved.indices.length > 0 || resolved.unmapped > 0) {
          for (const idx of resolved.indices) occupiedIds.add(String(idx));
          if (resolved.unmapped > 0) {
            unmappedLocalDevices += resolved.unmapped;
            unpinnedRunningGpus += resolved.unmapped;
          }
          return;
        }
      }
      if (!activeOrHeld) return;
      if (n.lease?.broker === 'cluster' && n.lease?.placement === 'fleet') return;
      // Only running nodes fall back to `needs.gpu`; non-running nodes without
      // `resourcesHeld` or an active `lease` (e.g. failed before acquire or
      // planned with an older unverified restart gate) hold 0 host GPUs.
      const heldGpu = n.status === 'running'
        ? Number(n.resourcesHeld?.gpu ?? n.lease?.resources?.gpu ?? n.needs?.gpu ?? 0)
        : Number(n.resourcesHeld?.gpu ?? n.lease?.resources?.gpu ?? 0);
      if (heldGpu > 0) unpinnedRunningGpus += heldGpu;
    };

    if (store && typeof store.listProjects === 'function') {
      try {
        for (const row of physicalOwners(store, effectiveClusterStatus)) {
          if (row.nodeId && row.kind === 'gpu_job' && row.jobId && trackedJobIds.has(row.jobId)) continue;
          for (const id of row.physicalDevices ?? []) {
            if (Number.isInteger(id) && id >= 0) occupiedIds.add(String(id));
          }
        }
      } catch (fault) {
        reportFault('gpu-job.physical-owners', fault);
      }
      try {
        const projects = store.listProjects() ?? [];
        const seenProjectIds = new Set();
        for (const proj of projects) {
          if (!proj?.id || seenProjectIds.has(proj.id)) continue;
          seenProjectIds.add(proj.id);
          if (proj.config?.executionMode === 'opensandbox') continue;
          const nodes = typeof store.listNodes === 'function' ? (store.listNodes(proj.id) ?? []) : [];
          for (const n of nodes) inspectNodeOccupancy(n);
        }
        // Also cover minimal mock stores where listProjects() might omit `project`.
        if (project?.id && !seenProjectIds.has(project.id) && typeof store.listNodes === 'function') {
          for (const n of store.listNodes(project.id) ?? []) inspectNodeOccupancy(n);
        }
      } catch (fault) {
        reportFault('gpu-job.external-occupied', fault);
      }
    } else if (store && typeof store.listNodes === 'function' && project?.id) {
      for (const n of store.listNodes(project.id) ?? []) inspectNodeOccupancy(n);
    }
    return { occupiedIds, unpinnedRunningGpus, unmappedLocalDevices };
  }

  function attemptLocalAcquire(project, count, jobMeta, { excludedDevices = null } = {}) {
    assertDevicePolicyCountAllows(project, count);
    const candidates = availableDeviceIdsFor(project);
    if (candidates.length < count) {
      throw new LabError('gpu_pool_insufficient', `requested ${count} GPU(s) but project pool only has ${candidates.length}`, 409);
    }
    const healthyCandidates = candidates.filter((id) => !quarantinedDevices.has(id));
    if (healthyCandidates.length < count) {
      throw new LabError(
        'gpu_pool_insufficient',
        `requested ${count} GPU(s) but only ${healthyCandidates.length}/${candidates.length} non-quarantined device(s) remain available`,
        409,
      );
    }
    const poolCheck = assertProjectPoolAllows(project, count);
    if (!poolCheck.ok) return { allocated: null, blockedReason: 'shared_capacity' };
    const { occupiedIds, unpinnedRunningGpus, unmappedLocalDevices } = externalOccupied(project);
    if (unmappedLocalDevices > 0) return { allocated: null, blockedReason: 'shared_capacity' };
    const free = healthyCandidates.filter((id) => (
      !busyDevices.has(id)
      && !occupiedIds.has(id)
      && !(excludedDevices && excludedDevices.has(id))
    ));
    // Pinned/allowlisted physical cards enforce mutual exclusion by exact
    // physical device identity (`occupiedIds`, `busyDevices`, `quarantinedDevices`,
    // `deviceLedger`), matching `createLocalPoolBroker`, so unrelated unpinned
    // local counts do not starve an explicitly pinned card.
    const effectiveUnpinned = project?.config?.devicePolicy ? 0 : unpinnedRunningGpus;
    const usableCount = Math.max(0, free.length - effectiveUnpinned);
    if (usableCount < count) return { allocated: null, blockedReason: 'shared_capacity' };
    // Check per-node requestedGpu cap AFTER shared project/host capacity so we
    // distinguish self-inflicted per-node waits (`node_budget`) from shared GPU
    // contention (`shared_capacity`).
    const freshParent = jobMeta?.nodeId ? (store?.getNode?.(project.id, jobMeta.nodeId) ?? null) : null;
    const nodeCheck = assertNodeGpuBudgetAllows(project.id, freshParent, count);
    if (!nodeCheck.ok) return { allocated: null, blockedReason: 'node_budget' };
    let allocated;
    const rrKey = project?.id || 'default';
    const currentCursor = localRrCursors.get(rrKey) ?? 0;
    if (effectiveUnpinned > 0) {
      allocated = free.slice(free.length - count);
    } else if (free.length > count && candidates.length > 1) {
      // Round-robin starting offset across allowed candidates so sequential
      // single-GPU jobs balance across all available cards instead of always
      // saturating card 0.
      const start = currentCursor % candidates.length;
      const rotated = [...candidates.slice(start), ...candidates.slice(0, start)];
      const freeSet = new Set(free);
      allocated = rotated.filter((id) => freeSet.has(id)).slice(0, count);
      const lastPicked = allocated[allocated.length - 1];
      const lastIdx = candidates.indexOf(lastPicked);
      localRrCursors.set(rrKey, lastIdx >= 0 ? (lastIdx + 1) % candidates.length : (currentCursor + count) % candidates.length);
    } else {
      allocated = free.slice(0, count);
      if (candidates.length > 1 && allocated.length > 0) {
        const lastIdx = candidates.indexOf(allocated[allocated.length - 1]);
        if (lastIdx >= 0) localRrCursors.set(rrKey, (lastIdx + 1) % candidates.length);
      }
    }
    for (const id of allocated) busyDevices.set(id, jobMeta);
    return { allocated, blockedReason: null };
  }

  function collectAheadReservations({ beforeSeq = Infinity } = {}) {
    const reservedProjects = new Set();
    const reservedDevices = new Set();
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const w = waiters[i];
      if (!w || w.settled || !(w.count > 1) || w.reservesCapacity === false) continue;
      if (Number.isFinite(beforeSeq) && (w.seq ?? Infinity) >= beforeSeq) continue;
      if (w.projectId) reservedProjects.add(w.projectId);
      if (w.candidateSet) {
        for (const id of w.candidateSet) reservedDevices.add(id);
      }
    }
    return { reservedProjects, reservedDevices };
  }

  function hasBlockingAheadWaiter(project, _count, { beforeSeq = Infinity } = {}) {
    if (waiters.length === 0) return false;
    const { reservedProjects, reservedDevices } = collectAheadReservations({ beforeSeq });
    const projectId = project?.id ?? null;
    if (projectId && reservedProjects.has(projectId)) return true;
    const candidates = availableDeviceIdsFor(project);
    return candidates.some((id) => reservedDevices.has(id));
  }

  function syncWaiterRecheckTimer() {
    if (waiters.length === 0) {
      if (waiterRecheckTimer) {
        clearInterval(waiterRecheckTimer);
        waiterRecheckTimer = null;
      }
      return;
    }
    if (!waiterRecheckTimer) {
      waiterRecheckTimer = setInterval(() => {
        try {
          if (waiters.length === 0) {
            syncWaiterRecheckTimer();
            return;
          }
          drainWaiters();
        } catch (fault) {
          reportFault('gpu-job.waiter-recheck', fault);
          syncWaiterRecheckTimer();
        }
      }, 250);
      waiterRecheckTimer.unref?.();
    }
  }

  function drainWaiters() {
    const reservedProjects = new Set();
    const reservedDevices = new Set();
    try {
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i];
        if (!w || w.settled) {
          waiters.splice(i, 1);
          continue;
        }
        let freshProject;
        let wProjectId;
        let wCandidates;
        try {
          freshProject = store?.getProject?.(w.jobMeta.projectId) ?? w.project;
          wProjectId = freshProject?.id ?? w.projectId ?? null;
          wCandidates = availableDeviceIdsFor(freshProject);
          w.projectId = wProjectId;
          w.candidateSet = new Set(wCandidates);
        } catch (fault) {
          reportFault('gpu-job.drain-waiter-read', fault, {
            projectId: w.jobMeta?.projectId ?? w.projectId ?? null,
            jobId: w.jobMeta?.jobId ?? null,
          });
          continue;
        }
        if (wProjectId && reservedProjects.has(wProjectId)) {
          const healthyCount = wCandidates.filter((id) => !quarantinedDevices.has(id)).length;
          if (healthyCount < w.count) {
            w.settled = true;
            waiters.splice(i, 1);
            w.reject(new LabError(
              'gpu_pool_insufficient',
              `requested ${w.count} GPU(s) but only ${healthyCount}/${wCandidates.length} non-quarantined device(s) remain available`,
              409,
            ));
            continue;
          }
          if (w.count > 1 && w.reservesCapacity !== false) {
            for (const id of wCandidates) reservedDevices.add(id);
          }
          continue;
        }
        try {
          const attempt = attemptLocalAcquire(freshProject, w.count, w.jobMeta, {
            excludedDevices: reservedDevices.size > 0 ? reservedDevices : null,
          });
          if (attempt.allocated) {
            w.settled = true;
            waiters.splice(i, 1);
            w.resolve(attempt.allocated);
            continue;
          }
          // Hold overlapping capacity for this multi-GPU waiter ONLY when it is
          // waiting on shared project/host capacity (not solely its own node cap)
          // so younger single-GPU waiters cannot cut ahead and starve it.
          w.reservesCapacity = w.count > 1 && attempt.blockedReason !== 'node_budget';
          if (w.reservesCapacity) {
            if (wProjectId) reservedProjects.add(wProjectId);
            for (const id of wCandidates) reservedDevices.add(id);
          }
        } catch (err) {
          if (err instanceof LabError) {
            w.settled = true;
            waiters.splice(i, 1);
            w.reject(err);
          } else {
            reportFault('gpu-job.drain-waiter-acquire', err, {
              projectId: wProjectId,
              jobId: w.jobMeta?.jobId ?? null,
            });
          }
        }
      }
    } finally {
      syncWaiterRecheckTimer();
    }
  }

  function releaseBusyDevices(allocated, ownerJobId = null, { notify = true } = {}) {
    for (const id of allocated || []) {
      if (quarantinedDevices.has(id)) continue;
      if (ownerJobId !== null && busyDevices.get(id)?.jobId !== ownerJobId) continue;
      busyDevices.delete(id);
    }
    if (notify) drainWaiters();
  }

  function quarantineDevices(allocated, meta) {
    for (const id of allocated || []) {
      const q = { ...meta, quarantined: true, quarantinedAt: Date.now() };
      quarantinedDevices.set(id, q);
      busyDevices.set(id, q);
    }
    // Re-evaluate queued waiters immediately so any multi-GPU request made
    // permanently unsatisfiable by quarantine fails fast instead of blocking
    // remaining healthy devices.
    if (waiters.length > 0) drainWaiters();
  }

  function busyDeviceIndices(excludeJobId = null) {
    const ids = new Set();
    for (const [key, meta] of busyDevices.entries()) {
      if (excludeJobId && !meta?.quarantined && (meta?.jobId === excludeJobId || meta?.leaseId === excludeJobId)) continue;
      const n = Number(key);
      if (Number.isInteger(n) && n >= 0) ids.add(n);
    }
    for (const key of quarantinedDevices.keys()) {
      const n = Number(key);
      if (Number.isInteger(n) && n >= 0) ids.add(n);
    }
    return [...ids];
  }

  function abortWaiters(projectId, nodeId, abortedIds) {
    let unkeyed = 0;
    let removedAny = false;
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const w = waiters[i];
      if (w.jobMeta.projectId === projectId && w.jobMeta.nodeId === nodeId) {
        w.settled = true;
        waiters.splice(i, 1);
        removedAny = true;
        if (w.jobMeta.jobId) abortedIds.add(w.jobMeta.jobId);
        else unkeyed += 1;
        try { w.reject(new LabError('gpu_job_aborted', `node ${nodeId} terminated while waiting for GPU`, 409)); } catch { /* ignore */ }
      }
    }
    if (removedAny) drainWaiters();
    return unkeyed;
  }

  function abortAllWaiters(abortedIds) {
    let unkeyed = 0;
    if (waiterRecheckTimer) {
      clearInterval(waiterRecheckTimer);
      waiterRecheckTimer = null;
    }
    while (waiters.length > 0) {
      const w = waiters.pop();
      w.settled = true;
      if (w.jobMeta?.jobId) abortedIds.add(w.jobMeta.jobId);
      else unkeyed += 1;
      try { w.reject(new LabError('gpu_job_aborted', 'MetaInfer GPU job runner is shutting down', 409)); } catch { /* ignore */ }
    }
    for (const entry of unconfirmedReleases.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    unconfirmedReleases.clear();
    return unkeyed;
  }

  function describeLocalBusyReason(project, count, jobMeta, { beforeSeq = Infinity, excludeEntry = null } = {}) {
    const reasons = [];
    try {
      const poolCheck = assertProjectPoolAllows(project, count);
      if (!poolCheck.ok) {
        reasons.push(`project GPU pool busy (${poolCheck.inUse}/${poolCheck.poolCap} held)`);
      }
    } catch (err) {
      reasons.push(err instanceof Error ? err.message : String(err));
    }
    try {
      const freshParent = jobMeta?.nodeId ? (store?.getNode?.(project?.id, jobMeta.nodeId) ?? null) : null;
      const nodeCheck = assertNodeGpuBudgetAllows(project?.id, freshParent, count);
      if (!nodeCheck.ok) {
        reasons.push(`node requestedGpu limit reached (${nodeCheck.inUse}/${nodeCheck.nodeCap} held)`);
      }
    } catch (err) {
      reasons.push(err instanceof Error ? err.message : String(err));
    }
    try {
      const candidates = availableDeviceIdsFor(project);
      const { occupiedIds, unpinnedRunningGpus, unmappedLocalDevices } = externalOccupied(project);
      if (unmappedLocalDevices > 0) {
        reasons.push(`${unmappedLocalDevices} unmapped host GPU lease(s) active`);
      }
      const busyMatched = candidates.filter((id) => busyDevices.has(id) && !quarantinedDevices.has(id));
      const quarantinedMatched = candidates.filter((id) => quarantinedDevices.has(id));
      const externalMatched = candidates.filter((id) => occupiedIds.has(id) && !busyDevices.has(id) && !quarantinedDevices.has(id));
      if (busyMatched.length > 0) {
        reasons.push(`device(s) [${busyMatched.join(',')}] busy with active gpu_job(s)`);
      }
      if (quarantinedMatched.length > 0) {
        reasons.push(`device(s) [${quarantinedMatched.join(',')}] quarantined pending cleanup`);
      }
      if (externalMatched.length > 0) {
        reasons.push(`device(s) [${externalMatched.join(',')}] held by another active node/lease`);
      }
      const effectiveUnpinned = project?.config?.devicePolicy ? 0 : unpinnedRunningGpus;
      if (effectiveUnpinned > 0) {
        reasons.push(`${effectiveUnpinned} unpinned GPU(s) held on host`);
      }
      if (hasBlockingAheadWaiter(project, count, { beforeSeq })) {
        reasons.push('older multi-GPU waiter(s) queued ahead');
      }
      const otherWaiters = waiters.filter((w) => w && !w.settled && w !== excludeEntry).length;
      if (otherWaiters > 0) {
        reasons.push(`${otherWaiters} queued waiter(s)`);
      }
    } catch (err) {
      reasons.push(err instanceof Error ? err.message : String(err));
    }
    return reasons.length > 0 ? reasons.join('; ') : 'all allowed devices are currently busy';
  }

  function abortWaiterByJobId(jobId) {
    if (!jobId) return false;
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const w = waiters[i];
      if (w.jobMeta?.jobId === jobId) {
        w.settled = true;
        waiters.splice(i, 1);
        try { w.reject(new LabError('gpu_job_aborted', `gpu job ${jobId} aborted while waiting for GPU`, 409)); } catch { /* ignore */ }
        drainWaiters();
        return true;
      }
    }
    return false;
  }

  async function acquireLocal(project, count, jobMeta, maxWaitMs = 600_000) {
    assertDevicePolicyCountAllows(project, count);
    const candidates = availableDeviceIdsFor(project);
    if (candidates.length < count) {
      throw new LabError('gpu_pool_insufficient', `requested ${count} GPU(s) but project pool only has ${candidates.length}`, 409);
    }
    const healthyCandidates = candidates.filter((id) => !quarantinedDevices.has(id));
    if (healthyCandidates.length < count) {
      throw new LabError(
        'gpu_pool_insufficient',
        `requested ${count} GPU(s) but only ${healthyCandidates.length}/${candidates.length} non-quarantined device(s) remain available`,
        409,
      );
    }
    assertProjectPoolAllows(project, count);
    const freshParent = jobMeta?.nodeId ? (store?.getNode?.(project.id, jobMeta.nodeId) ?? null) : null;
    assertNodeGpuBudgetAllows(project.id, freshParent, count);

    // Promote any already-satisfiable head-of-line waiter (e.g. after an
    // external store node finished) before checking newcomer eligibility.
    if (waiters.length > 0) drainWaiters();

    const { reservedProjects, reservedDevices } = collectAheadReservations();
    let initialBlockedReason = 'shared_capacity';
    const projectReserved = Boolean(project?.id && reservedProjects.has(project.id));
    if (!projectReserved) {
      const attempt = attemptLocalAcquire(project, count, jobMeta, {
        excludedDevices: reservedDevices.size > 0 ? reservedDevices : null,
      });
      if (attempt.allocated) return attempt.allocated;
      initialBlockedReason = attempt.blockedReason ?? 'shared_capacity';
    }
    if (maxWaitMs <= 0) {
      const detail = describeLocalBusyReason(project, count, jobMeta);
      throw new LabError('gpu_busy', `No free GPU(s) immediately available for ${count} GPU(s) (${detail})`, 503);
    }
    return await new Promise((resolve, reject) => {
      waiterSeq += 1;
      const entry = {
        seq: waiterSeq,
        project,
        projectId: project?.id ?? null,
        candidateSet: new Set(candidates),
        count,
        reservesCapacity: count > 1 && initialBlockedReason !== 'node_budget',
        jobMeta,
        enqueuedAt: Date.now(),
        settled: false,
        resolve: null,
        reject: null,
      };
      const timer = setTimeout(() => {
        if (entry.settled) return;
        entry.settled = true;
        let detail = 'all allowed devices are currently busy';
        try {
          const freshProject = store?.getProject?.(project?.id) ?? project;
          detail = describeLocalBusyReason(freshProject, count, jobMeta, { beforeSeq: entry.seq, excludeEntry: entry });
        } catch (fault) {
          reportFault('gpu-job.waiter-timeout-detail', fault, { projectId: project?.id ?? null, jobId: jobMeta?.jobId ?? null });
        }
        try {
          const idx = waiters.indexOf(entry);
          if (idx >= 0) waiters.splice(idx, 1);
        } finally {
          // Removing an expired head-of-line multi-GPU waiter may unblock smaller
          // waiters queued behind it; ALWAYS drain and reject even if diagnostics fail.
          try {
            drainWaiters();
          } catch (fault) {
            reportFault('gpu-job.waiter-timeout-drain', fault, { projectId: project?.id ?? null, jobId: jobMeta?.jobId ?? null });
          }
          entry.reject(new LabError('gpu_busy', `Timed out after ${Math.round(maxWaitMs / 1000)}s waiting for ${count} free GPU(s) (${detail})`, 503));
        }
      }, maxWaitMs);
      timer.unref?.();
      let promiseDone = false;
      entry.resolve = (devs) => {
        clearTimeout(timer);
        if (promiseDone) {
          releaseBusyDevices(devs, jobMeta?.jobId ?? null);
          return;
        }
        promiseDone = true;
        resolve(devs);
      };
      entry.reject = (err) => {
        clearTimeout(timer);
        if (promiseDone) return;
        promiseDone = true;
        reject(err);
      };
      waiters.unshift(entry);
      syncWaiterRecheckTimer();
    });
  }

  /**
   * When `cluster.cancelQueued` returns `unknown` (or throws), the queued ticket
   * may have already been promoted into a live lease. Strictly verify cluster
   * origin, holderId, requestId, projectId, scoped nodeId, and queueTicket
   * before releasing so we NEVER release another owner's lease on ambiguity.
   */
  async function reclaimPromotedClusterLease({ requestId, projectId, nodeId, jobId, queueTicket = null, originBefore = null, gpuCount = 1 }) {
    if (!cluster || typeof cluster.release !== 'function') return;
    const scopedNodeId = `${nodeId}:${jobId}`;
    let statusSnap = null;
    try {
      if (typeof cluster.refreshStatus === 'function') {
        statusSnap = await cluster.refreshStatus();
      } else if (typeof cluster.getStatus === 'function') {
        statusSnap = cluster.getStatus();
      }
    } catch (fault) {
      reportFault('gpu-job.reclaim-status', fault, { projectId, nodeId, jobId, requestId });
      return;
    }
    const originAfter = readClusterOrigin(cluster);
    const match = findVerifiedPromotedLease({
      statusSnap,
      originBefore,
      originAfter,
      requestId,
      projectId,
      scopedNodeId,
      queueTicket,
    });
    if (match.faultTag) {
      reportFault(match.faultTag, new Error(match.faultMessage), {
        projectId, nodeId: scopedNodeId, jobId, requestId, ...(match.faultContext ?? {}),
      });
    }
    if (!match.lease) return;
    await releaseClusterLease({
      clusterLease: match.lease,
      clusterLeaseHold: null,
      claimedBusyIds: [],
      gpuCount,
      jobMeta: { jobId, projectId, nodeId },
      gpuNodeId: null,
      scheduleRetry: true,
      notify: true,
    });
  }

  function isClusterLeaseValidNow(clusterLease, originBefore = null, now = Date.now()) {
    return checkClusterLeaseValidNow(clusterLease, cluster, originBefore, now);
  }

  async function acquireCluster(project, nodeId, gpuCount, timeoutMs, jobMeta, isAborted) {
    if (cluster?.enabled !== true || typeof cluster?.acquire !== 'function') {
      throw new LabError('cluster_unavailable', 'Cluster is not enabled. Local GPU fallback is disabled.', 409);
    }
    assertDevicePolicyCountAllows(project, gpuCount);
    const poolCheck = assertProjectPoolAllows(project, gpuCount);
    if (!poolCheck.ok) {
      throw new LabError(
        'gpu_busy',
        `Project GPU pool limit reached (${poolCheck.inUse}/${poolCheck.poolCap} held); cannot acquire ${gpuCount} more GPU(s)`,
        503,
      );
    }
    const freshParentBefore = store?.getNode?.(project.id, nodeId) ?? null;
    const nodeCheckBefore = assertNodeGpuBudgetAllows(project.id, freshParentBefore, gpuCount);
    if (!nodeCheckBefore.ok) {
      throw new LabError(
        'gpu_busy',
        `Node ${nodeId} requestedGpu budget reached (${nodeCheckBefore.inUse}/${nodeCheckBefore.nodeCap} held); cannot acquire ${gpuCount} more GPU(s)`,
        503,
      );
    }
    const originBefore = readClusterOrigin(cluster);
    const requestId = `gpujob:${project.id}:${nodeId}:${jobMeta.jobId}`;
    const scopedNodeId = `${nodeId}:${jobMeta.jobId}`;
    const clusterStatus = typeof cluster.getStatus === 'function' ? (cluster.getStatus() ?? {}) : {};
    const policyNums = project.config?.devicePolicy ? policyDeviceCandidates(project.config.devicePolicy) : null;
    let deviceMap = null;
    let allowedDeviceIds;
    if (project.config?.devicePolicy) {
      if (Array.isArray(clusterStatus.devices) && clusterStatus.devices.length > 0 && clusterStatus.machineId) {
        deviceMap = clusterDeviceMap(clusterStatus, project.config.devicePolicy);
        if (deviceMap.length < gpuCount) {
          throw new LabError('gpu_pool_insufficient', `requested ${gpuCount} GPU(s) but only ${deviceMap.length} allowed physical device(s) are registered on this cluster machine`, 409);
        }
        allowedDeviceIds = deviceMap.map((row) => row.id);
      } else if (Array.isArray(policyNums) && policyNums.length > 0) {
        allowedDeviceIds = policyNums.map((d) => (clusterStatus.machineId ? `${clusterStatus.machineId}:${d}` : String(d)));
      }
    }

    // Reserve project pool and per-node requestedGpu capacity synchronously
    // BEFORE the first await so concurrent `gpu_job_run` calls cannot oversubscribe.
    pendingClusterSlots.set(jobMeta.jobId, { projectId: project.id, nodeId, gpuCount });
    let pendingCleared = false;
    const clearPendingSlot = ({ notify = false } = {}) => {
      if (!pendingCleared) {
        pendingCleared = true;
        if (pendingClusterSlots.delete(jobMeta.jobId) && notify) {
          drainWaiters();
        }
      }
    };

    try {
      const leaseRes = await cluster.acquire({
        requestId,
        projectId: project.id,
        nodeId: scopedNodeId,
        amount: gpuCount,
        machines: 1,
        placement: 'local',
        ...(Array.isArray(allowedDeviceIds) && allowedDeviceIds.length > 0 ? { allowedDeviceIds } : {}),
        ttlMs: timeoutMs + 60_000,
      });
      if (leaseRes?.status !== 'granted' || !leaseRes.lease) {
        if (leaseRes?.status === 'queued' && typeof cluster.cancelQueued === 'function') {
          let needsReclaimCheck = false;
          try {
            const origin = leaseRes.origin ?? (clusterStatus?.managerId ? {
              managerId: clusterStatus.managerId,
              instanceId: clusterStatus.instanceId ?? cluster.instanceId ?? null,
              clusterId: clusterStatus.clusterId ?? null,
              coordinatorUrl: clusterStatus.coordinatorUrl ?? null,
            } : undefined);
            const cancelRes = await cluster.cancelQueued({
              requestId,
              projectId: project.id,
              nodeId: scopedNodeId,
              queueTicket: leaseRes.queueTicket,
              ...(origin ? { origin } : {}),
            });
            if (!cancelRes || cancelRes.status === 'unknown' || cancelRes.status === 'not_found' || cancelRes.status === 'error') {
              needsReclaimCheck = true;
            }
          } catch (fault) {
            reportFault('gpu-job.cancel-queued', fault);
            needsReclaimCheck = true;
          }
          if (needsReclaimCheck) {
            await reclaimPromotedClusterLease({
              requestId,
              projectId: project.id,
              nodeId,
              jobId: jobMeta.jobId,
              queueTicket: leaseRes.queueTicket ?? null,
              originBefore,
              gpuCount,
            });
          }
        }
        if (isAborted()) {
          throw new LabError('gpu_job_aborted', `node ${nodeId} was aborted while acquiring cluster GPU`, 409);
        }
        throw new LabError('gpu_busy', `Cluster GPU lease unavailable (${leaseRes?.status ?? 'denied'})`, 503);
      }

      const clusterLease = leaseRes.lease;
      let clusterLeaseHold = null;
      let foreignLease = false;
      try {
        const verified = verifyGrantedClusterLease({
          clusterLease,
          cluster,
          originBefore,
          clusterStatus,
          requestId,
          projectId: project.id,
          scopedNodeId,
        });
        if (!verified.ok) {
          foreignLease = verified.foreignLease;
          throw new LabError(verified.code, verified.reason, 409);
        }
        if (typeof cluster.holdLease === 'function') {
          const hold = cluster.holdLease(clusterLease.leaseId);
          if (hold?.ok !== true) {
            throw new LabError('gpu_busy', `Cluster GPU lease could not be pinned (${hold?.reason ?? 'unavailable'})`, 503);
          }
          clusterLeaseHold = hold;
        }
        const rawDevs = Array.isArray(clusterLease.deviceIds) && clusterLease.deviceIds.length > 0
          ? clusterLease.deviceIds
          : (Array.isArray(clusterLease.devices) && clusterLease.devices.length > 0 ? clusterLease.devices : []);
        const resolved = resolveClusterGrantedOrdinals(rawDevs, gpuCount, clusterStatus, deviceMap, policyNums);
        // Re-check project pool cap and per-node requestedGpu cap after async acquire
        const freshProjectForOcc = store?.getProject?.(project.id) ?? project;
        const postPoolCheck = assertProjectPoolAllows(freshProjectForOcc, gpuCount, { excludePendingJobId: jobMeta.jobId });
        if (!postPoolCheck.ok) {
          throw new LabError('gpu_busy', `Project GPU pool limit reached during acquire (${postPoolCheck.inUse}/${postPoolCheck.poolCap})`, 503);
        }
        const freshParentForOcc = store?.getNode?.(freshProjectForOcc.id, nodeId) ?? null;
        const postNodeCheck = assertNodeGpuBudgetAllows(freshProjectForOcc.id, freshParentForOcc, gpuCount, { excludePendingJobId: jobMeta.jobId });
        if (!postNodeCheck.ok) {
          throw new LabError('gpu_busy', `Node ${nodeId} requestedGpu budget reached during acquire (${postNodeCheck.inUse}/${postNodeCheck.nodeCap})`, 503);
        }
        const { occupiedIds, unpinnedRunningGpus, unmappedLocalDevices } = externalOccupied(freshProjectForOcc, clusterStatus);
        const conflicts = resolved.filter((id) => occupiedIds.has(id) || busyDevices.has(id) || quarantinedDevices.has(id));
        if (conflicts.length > 0) {
          throw new LabError(
            'gpu_busy',
            `Cluster granted local GPU(s) [${conflicts.join(',')}] already occupied or quarantined on this host`,
            409,
          );
        }
        if (unmappedLocalDevices > 0 || unpinnedRunningGpus > 0) {
          const localInvSet = buildLocalClusterInventory(
            clusterStatus,
            deviceMap,
            availableDeviceIdsFor(freshProjectForOcc),
            [...resolved, ...occupiedIds],
          );
          const freeLocal = [...localInvSet].filter((id) => !occupiedIds.has(id) && !busyDevices.has(id) && !quarantinedDevices.has(id));
          if (unmappedLocalDevices > 0 || freeLocal.length - unpinnedRunningGpus < resolved.length) {
            throw new LabError(
              'gpu_busy',
              `Host local GPUs are occupied by unpinned node_lifetime workload(s) (${unpinnedRunningGpus} held across ${freeLocal.length} free local device(s))`,
              503,
            );
          }
        }
        const claimedBusyIds = [];
        for (const id of resolved) {
          busyDevices.set(id, { ...jobMeta, broker: 'cluster', leaseId: clusterLease.leaseId });
          claimedBusyIds.push(id);
        }
        clearPendingSlot();
        return { allocated: resolved, claimedBusyIds, clusterLease, clusterLeaseHold, clusterOrigin: originBefore };
      } catch (error) {
        if (foreignLease) {
          // NEVER release a lease belonging to another project/node/holder!
          if (clusterLeaseHold) {
            try { clusterLeaseHold.release?.(); } catch (fault) { reportFault('gpu-job.unpin-foreign', fault); }
          }
        } else {
          // Rollback our own lease with full unconfirmed-release tracking & retry,
          // without overwriting any real holder already in `busyDevices`.
          const rel = await releaseClusterLease({
            clusterLease,
            clusterLeaseHold,
            claimedBusyIds: [],
            gpuCount,
            jobMeta,
            gpuNodeId: null,
            scheduleRetry: true,
            notify: true,
          });
          if (!rel.confirmed) {
            reportFault('gpu-job.acquire-rollback-release', new Error(rel.error || 'release unconfirmed'), {
              leaseId: clusterLease.leaseId,
            });
          }
        }
        throw error;
      }
    } finally {
      clearPendingSlot({ notify: true });
    }
  }

  function scheduleReleaseRetry(entry) {
    if (unconfirmedReleases.get(entry.leaseId) !== entry) return;
    if (entry.timer || entry.inFlight) return;
    const attemptCount = entry.clusterAcked ? (entry.persistAttempts ?? 0) : (entry.attempts ?? 0);
    if (attemptCount >= 6) return;
    const baseMs = Number.isFinite(Number(releaseRetryBaseMs)) && Number(releaseRetryBaseMs) > 0
      ? Number(releaseRetryBaseMs)
      : 1000;
    const delayMs = Math.min(30_000, baseMs * (2 ** attemptCount));
    if (entry.clusterAcked) entry.persistAttempts = attemptCount + 1;
    else entry.attempts = attemptCount + 1;
    entry.timer = setTimeout(async () => {
      entry.timer = null;
      if (unconfirmedReleases.get(entry.leaseId) !== entry) return;
      entry.inFlight = true;
      let shouldRetry = false;
      try {
        if (!entry.clusterAcked) {
          let confirmed = false;
          try {
            const res = await cluster.release(entry.leaseId);
            confirmed = isClusterReleaseConfirmed(res, cluster);
          } catch (fault) {
            reportFault('gpu-job.release-retry', fault, { leaseId: entry.leaseId, attempt: entry.attempts });
          }
          if (unconfirmedReleases.get(entry.leaseId) !== entry) {
            if (confirmed) {
              try { entry.hold?.release?.(); } catch (fault) { reportFault('gpu-job.unpin-cluster', fault); }
              entry.hold = null;
              releaseDevicePolicyLedger(entry.jobId);
              releaseBusyDevices(entry.allocated, entry.jobId, { notify: false });
            }
            return;
          }
          if (!confirmed) {
            shouldRetry = true;
            return;
          }
          entry.clusterAcked = true;
          entry.persistAttempts = 0;
          try { entry.hold?.release?.(); } catch (fault) { reportFault('gpu-job.unpin-cluster', fault); }
          entry.hold = null;
        }
        if (entry.gpuNodeId && typeof onUnconfirmedReleaseSettled === 'function') {
          let persistOk = false;
          try {
            const settledRes = await onUnconfirmedReleaseSettled({
              projectId: entry.projectId,
              gpuNodeId: entry.gpuNodeId,
              leaseId: entry.leaseId,
            });
            persistOk = settledRes === undefined || settledRes?.ok === true;
            if (!persistOk) {
              reportFault(
                'gpu-job.release-retry-persist',
                settledRes?.error ?? new Error(`clearGpuJobReleaseHold returned ok=false for ${entry.gpuNodeId}`),
                { leaseId: entry.leaseId, gpuNodeId: entry.gpuNodeId, attempt: entry.persistAttempts },
              );
            }
          } catch (fault) {
            reportFault('gpu-job.release-retry-persist', fault, {
              leaseId: entry.leaseId,
              gpuNodeId: entry.gpuNodeId,
              attempt: entry.persistAttempts,
            });
          }
          if (unconfirmedReleases.get(entry.leaseId) !== entry) return;
          if (!persistOk) {
            // Retain the entry in `unconfirmedReleases` (with `clusterAcked=true`)
            // and keep local busy/ledger state held so durable cleanup is retried
            // independently without repeating `cluster.release` and without
            // prematurely exposing unpersisted slots.
            shouldRetry = true;
            return;
          }
        }
        if (unconfirmedReleases.get(entry.leaseId) !== entry) return;
        releaseDevicePolicyLedger(entry.jobId);
        releaseBusyDevices(entry.allocated, entry.jobId, { notify: false });
        unconfirmedReleases.delete(entry.leaseId);
        // Wake queued waiters ONLY AFTER durable gpu_job hold has been cleared!
        drainWaiters();
      } finally {
        entry.inFlight = false;
        if (shouldRetry && unconfirmedReleases.get(entry.leaseId) === entry) {
          scheduleReleaseRetry(entry);
        }
      }
    }, delayMs);
    entry.timer.unref?.();
  }

  /**
   * Release a cluster lease and require explicit ACK before clearing local
   * busy devices or unpinning `clusterLeaseHold`. If unconfirmed, retains busy
   * state & pin and schedules bounded background retries.
   */
  async function releaseClusterLease({
    clusterLease,
    clusterLeaseHold,
    claimedBusyIds,
    gpuCount = null,
    jobMeta,
    gpuNodeId = null,
    scheduleRetry = true,
    notify = true,
  }) {
    if (!clusterLease || typeof cluster?.release !== 'function') {
      if (clusterLeaseHold) {
        try { clusterLeaseHold.release?.(); } catch (fault) { reportFault('gpu-job.unpin-cluster', fault); }
      }
      if (claimedBusyIds?.length > 0) releaseBusyDevices(claimedBusyIds, jobMeta?.jobId ?? null, { notify });
      else if (notify) drainWaiters();
      return { confirmed: true, error: null };
    }
    let confirmed = false;
    let errorMessage = null;
    try {
      const res = await cluster.release(clusterLease.leaseId);
      confirmed = isClusterReleaseConfirmed(res, cluster);
      if (!confirmed) {
        errorMessage = res && typeof res === 'object'
          ? `cluster.release unconfirmed (${res.status ?? res.error ?? JSON.stringify(res)})`
          : `cluster.release returned unconfirmed ACK (${String(res)})`;
      }
    } catch (fault) {
      reportFault('gpu-job.release-cluster', fault);
      errorMessage = fault instanceof Error ? fault.message : String(fault);
    }

    if (confirmed) {
      if (clusterLeaseHold) {
        try { clusterLeaseHold.release?.(); } catch (fault) { reportFault('gpu-job.unpin-cluster', fault); }
      }
      if (claimedBusyIds?.length > 0) releaseBusyDevices(claimedBusyIds, jobMeta?.jobId ?? null, { notify });
      else if (notify) drainWaiters();
      return { confirmed: true, error: null };
    }

    // Release was NOT confirmed: retain owned busy devices AND pin so neither
    // local ledger nor cluster manager treats the GPUs as free, without
    // clobbering another active holder's busy entry.
    const ownedBusyIds = [];
    for (const id of claimedBusyIds || []) {
      const existing = busyDevices.get(id);
      if (existing && jobMeta?.jobId && existing.jobId && existing.jobId !== jobMeta.jobId) continue;
      busyDevices.set(id, {
        ...jobMeta,
        broker: 'cluster',
        leaseId: clusterLease.leaseId,
        releaseUnconfirmed: true,
        unconfirmedAt: Date.now(),
      });
      ownedBusyIds.push(id);
    }
    if (scheduleRetry) {
      const prior = unconfirmedReleases.get(clusterLease.leaseId);
      if (prior?.timer) clearTimeout(prior.timer);
      const entry = {
        leaseId: clusterLease.leaseId,
        jobId: jobMeta?.jobId ?? null,
        projectId: jobMeta?.projectId ?? null,
        nodeId: jobMeta?.nodeId ?? null,
        gpuNodeId,
        gpuCount: Number.isSafeInteger(gpuCount) && gpuCount > 0 ? gpuCount : Math.max(1, ownedBusyIds.length),
        allocated: ownedBusyIds,
        hold: clusterLeaseHold,
        timer: null,
        inFlight: false,
        attempts: 0,
      };
      unconfirmedReleases.set(clusterLease.leaseId, entry);
      scheduleReleaseRetry(entry);
    }
    return { confirmed: false, error: errorMessage || 'cluster release unconfirmed' };
  }

  if (deviceLedger) {
    deviceLedger.addBusyDeviceProvider?.((excludeLeaseId) => busyDeviceIndices(excludeLeaseId));
    deviceLedger.onRelease?.(() => drainWaiters());
  }

  return {
    assertDevicePolicyCountAllows,
    assertProjectPoolAllows,
    assertNodeGpuBudgetAllows,
    claimDevicePolicyInventory,
    releaseDevicePolicyLedger,
    reserveAsyncSlot,
    releaseAsyncSlot,
    isClusterLeaseValidNow,
    acquireLocal,
    acquireCluster,
    releaseBusyDevices,
    releaseClusterLease,
    quarantineDevices,
    notifyDeviceAvailable: drainWaiters,
    abortWaiters,
    abortWaiterByJobId,
    abortAllWaiters,
    busyDevices: () => Object.fromEntries([...busyDevices.entries()]),
    busyDeviceIndices,
    quarantinedDevices: () => Object.fromEntries([...quarantinedDevices.entries()]),
    unconfirmedReleaseCount: () => unconfirmedReleases.size,
  };
}
