/**
 * Stateless device-ordinal mapping, cluster origin comparison, lease identity
 * verification, promoted-lease matching, and confirmed release ACK helpers for
 * on-demand `gpu_job` runs.
 */
import { LabError } from '../git-engine.js';
import { reportFault } from '../observability/faults.js';
import { isConfirmedCoordinatorRelease } from '../cluster/devices.js';

export function readClusterOrigin(cluster) {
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
    reportFault('gpu-job.read-cluster-origin', fault);
    return null;
  }
}

export function originsEqual(a, b) {
  if (!a || !b) return true;
  if (b.enabled === false) return false;
  return a.managerId === b.managerId
    && a.coordinatorUrl === b.coordinatorUrl
    && a.clusterId === b.clusterId
    && a.instanceId === b.instanceId
    && a.machineId === b.machineId;
}

/**
 * Convert a coordinator device identifier (e.g. `"pclab27:gpu2"`, `"worker:5"`,
 * or `2`) into the numeric physical GPU ordinal expected by HIP/CUDA/ROCR.
 */
export function resolveGpuOrdinal(rawId, status = null, deviceMap = null) {
  if (Number.isInteger(rawId) && rawId >= 0) return String(rawId);
  const text = String(rawId ?? '').trim();
  if (/^\d+$/.test(text)) return text;
  if (Array.isArray(deviceMap)) {
    const mapped = deviceMap.find((row) => row.id === text);
    if (mapped && Number.isInteger(mapped.index)) return String(mapped.index);
  }
  if (Array.isArray(status?.devices)) {
    const found = status.devices.find((d) => d?.id === text);
    if (found && Number.isInteger(found.physicalIndex)) return String(found.physicalIndex);
  }
  const m = /(?:^|:)(?:gpu)?(0|[1-9]\d*)$/i.exec(text);
  if (m) return m[1];
  return text;
}

export function resolveClusterGrantedOrdinals(rawDevs, gpuCount, clusterStatus, deviceMap, policyNums) {
  if (!Array.isArray(rawDevs) || rawDevs.length !== gpuCount) {
    throw new LabError(
      'cluster_lease_invalid',
      `Cluster lease returned ${Array.isArray(rawDevs) ? rawDevs.length : 0} device(s), expected ${gpuCount}`,
      409,
    );
  }
  const hasDeviceMap = Array.isArray(deviceMap) && deviceMap.length > 0;
  const statusDevices = Array.isArray(clusterStatus?.devices) ? clusterStatus.devices : [];
  const hasStatusDevices = statusDevices.length > 0;
  const resolved = [];
  const seen = new Set();
  for (const rawId of rawDevs) {
    const text = typeof rawId === 'number' && Number.isInteger(rawId) && rawId >= 0
      ? String(rawId)
      : String(rawId ?? '').trim();
    if (!text) {
      throw new LabError('cluster_lease_invalid', 'Cluster lease returned an empty device identifier', 409);
    }
    let ordinal = null;
    if (hasDeviceMap) {
      const mapped = deviceMap.find((row) => row.id === text || String(row.index) === text);
      if (!mapped || !Number.isInteger(mapped.index) || mapped.index < 0) {
        throw new LabError('cluster_lease_invalid', `Cluster lease granted unallowed device "${text}" outside devicePolicy`, 409);
      }
      ordinal = String(mapped.index);
    } else if (hasStatusDevices) {
      const found = statusDevices.find((d) => {
        if (!d || typeof d !== 'object') return false;
        if (d.id === text) return true;
        if (/^(0|[1-9]\d*)$/.test(text)) {
          const n = Number(text);
          if (Number.isInteger(d.physicalIndex) && d.physicalIndex === n) return true;
          if (Number.isInteger(d.ordinal) && d.ordinal === n) return true;
        }
        return false;
      });
      if (!found) {
        throw new LabError('cluster_lease_invalid', `Cluster lease granted unknown device "${text}" not in local cluster inventory`, 409);
      }
      if (Number.isInteger(found.physicalIndex) && found.physicalIndex >= 0) {
        ordinal = String(found.physicalIndex);
      } else if (Number.isInteger(found.ordinal) && found.ordinal >= 0) {
        ordinal = String(found.ordinal);
      } else {
        const m = /(?:^|:)(?:gpu)?(0|[1-9]\d*)$/i.exec(String(found.id ?? text));
        if (m) ordinal = m[1];
      }
    } else {
      const m = /^(?:[^:]+:)?(?:gpu)?(0|[1-9]\d*)$/i.exec(text);
      if (m) ordinal = m[1];
    }
    if (!ordinal || !/^(0|[1-9]\d*)$/.test(ordinal)) {
      throw new LabError('cluster_lease_invalid', `Cluster lease device "${text}" could not be mapped to a physical GPU ordinal`, 409);
    }
    if (Array.isArray(policyNums) && policyNums.length > 0 && !policyNums.includes(Number(ordinal))) {
      throw new LabError('cluster_lease_invalid', `Cluster lease GPU ${ordinal} is outside project devicePolicy`, 409);
    }
    if (seen.has(ordinal)) {
      throw new LabError('cluster_lease_invalid', `Cluster lease returned duplicate physical GPU ordinal ${ordinal}`, 409);
    }
    seen.add(ordinal);
    resolved.push(ordinal);
  }
  return resolved;
}

/**
 * Strictly validate whether a `cluster.release()` response confirms coordinator
 * release, sharing the exact authoritative ACK contract in `host/cluster/devices.js`.
 */
export function isClusterReleaseConfirmed(res) {
  return isConfirmedCoordinatorRelease(res);
}

/**
 * Verify that an already-granted cluster lease has not expired, changed
 * coordinator origin, or dropped out of the local cluster manager's live set.
 */
export function isClusterLeaseValidNow(clusterLease, cluster = null, originBefore = null, now = Date.now()) {
  if (!clusterLease || typeof clusterLease !== 'object') return { ok: true };
  if (clusterLease.expiresAt !== undefined && clusterLease.expiresAt !== null) {
    const exp = Number(clusterLease.expiresAt);
    if (!Number.isFinite(exp) || exp <= now) {
      return { ok: false, code: 'cluster_lease_expired', reason: 'Cluster GPU lease expired before spawning' };
    }
  }
  if (clusterLease.hardEndAt !== undefined && clusterLease.hardEndAt !== null) {
    const hardEnd = Number(clusterLease.hardEndAt);
    if (!Number.isFinite(hardEnd) || hardEnd <= now) {
      return { ok: false, code: 'cluster_lease_expired', reason: 'Cluster GPU lease hardEndAt elapsed before spawning' };
    }
  }
  if (originBefore) {
    const originNow = readClusterOrigin(cluster);
    if (originNow && !originsEqual(originBefore, originNow)) {
      return { ok: false, code: 'cluster_lease_invalid', reason: 'Cluster coordinator origin changed before spawning' };
    }
  }
  if (typeof cluster?.isLeaseLiveSync === 'function' && clusterLease.leaseId) {
    if (cluster.isLeaseLiveSync(clusterLease.leaseId) === false) {
      return { ok: false, code: 'cluster_lease_expired', reason: 'Cluster GPU lease is no longer live before spawning' };
    }
  }
  return { ok: true };
}

/**
 * Verify identity, origin, placement, machine locality, and live validity of
 * a newly granted cluster lease. Marks `foreignLease: true` whenever releasing
 * the lease could affect a different project/node/holder.
 */
export function verifyGrantedClusterLease({
  clusterLease,
  cluster,
  originBefore = null,
  clusterStatus = null,
  requestId,
  projectId,
  scopedNodeId,
}) {
  if (!clusterLease || typeof clusterLease !== 'object' || typeof clusterLease.leaseId !== 'string' || !clusterLease.leaseId.trim()) {
    return { ok: false, foreignLease: true, code: 'cluster_lease_invalid', reason: 'Cluster lease is missing a valid leaseId' };
  }
  const originAfter = readClusterOrigin(cluster);
  if (originBefore && originAfter && !originsEqual(originBefore, originAfter)) {
    return { ok: false, foreignLease: true, code: 'cluster_lease_invalid', reason: 'Cluster coordinator origin changed during acquire' };
  }
  if (clusterLease.requestId !== undefined && clusterLease.requestId !== requestId) {
    return { ok: false, foreignLease: true, code: 'cluster_lease_invalid', reason: `Cluster lease requestId mismatch (${clusterLease.requestId})` };
  }
  if (clusterLease.projectId !== undefined && clusterLease.projectId !== projectId) {
    return { ok: false, foreignLease: true, code: 'cluster_lease_invalid', reason: `Cluster lease projectId mismatch (${clusterLease.projectId})` };
  }
  if (clusterLease.nodeId !== undefined && clusterLease.nodeId !== scopedNodeId) {
    return { ok: false, foreignLease: true, code: 'cluster_lease_invalid', reason: `Cluster lease nodeId mismatch (${clusterLease.nodeId})` };
  }
  if (originBefore?.instanceId && clusterLease.holderId !== undefined && clusterLease.holderId !== originBefore.instanceId) {
    return { ok: false, foreignLease: true, code: 'cluster_lease_invalid', reason: `Cluster lease holderId mismatch (${clusterLease.holderId})` };
  }
  if (clusterLease.placement !== undefined && clusterLease.placement !== 'local') {
    return { ok: false, foreignLease: false, code: 'cluster_lease_invalid', reason: `Cluster lease placement "${clusterLease.placement}" is not local` };
  }
  if (clusterStatus?.machineId && clusterLease.machineId && clusterLease.machineId !== clusterStatus.machineId) {
    return {
      ok: false,
      foreignLease: false,
      code: 'cluster_lease_invalid',
      reason: `Cluster lease machineId "${clusterLease.machineId}" does not match local machine "${clusterStatus.machineId}"`,
    };
  }
  const validity = isClusterLeaseValidNow(clusterLease, cluster, originBefore);
  if (!validity.ok) {
    return { ok: false, foreignLease: false, code: validity.code, reason: validity.reason };
  }
  return { ok: true, foreignLease: false, code: null, reason: null };
}

/**
 * Strictly locate a single promoted lease in a cluster status snapshot after
 * an uncertain `cancelQueued` call. Refuses to match on ANY origin, holder,
 * scope, queueTicket, or cardinality ambiguity.
 */
export function findVerifiedPromotedLease({
  statusSnap,
  originBefore = null,
  originAfter = null,
  requestId,
  projectId,
  scopedNodeId,
  queueTicket = null,
}) {
  if (originBefore && originAfter && !originsEqual(originBefore, originAfter)) {
    return { lease: null, faultTag: 'gpu-job.reclaim-origin-changed', faultMessage: 'Cluster origin changed before reclaim' };
  }
  if (!statusSnap || typeof statusSnap !== 'object' || Array.isArray(statusSnap)) return { lease: null };
  if (originBefore?.clusterId && statusSnap.clusterId && statusSnap.clusterId !== originBefore.clusterId) return { lease: null };
  if (originBefore?.coordinatorId && statusSnap.coordinatorId && statusSnap.coordinatorId !== originBefore.coordinatorId) return { lease: null };
  const leases = Array.isArray(statusSnap.leases) ? statusSnap.leases : [];
  const reqMatches = leases.filter((l) => l && typeof l === 'object' && l.requestId === requestId);
  if (reqMatches.length !== 1) {
    if (reqMatches.length > 1) {
      return {
        lease: null,
        faultTag: 'gpu-job.reclaim-ambiguous',
        faultMessage: `Ambiguous promoted lease matches (${reqMatches.length}) for ${requestId}`,
      };
    }
    return { lease: null };
  }
  const promoted = reqMatches[0];
  if (typeof promoted.leaseId !== 'string' || !promoted.leaseId.trim()) return { lease: null };
  if (promoted.projectId !== projectId || promoted.nodeId !== scopedNodeId) {
    return {
      lease: null,
      faultTag: 'gpu-job.reclaim-identity-mismatch',
      faultMessage: `Promoted lease scope mismatch for ${promoted.leaseId}`,
      faultContext: { gotProjectId: promoted.projectId, gotNodeId: promoted.nodeId },
    };
  }
  const expectedHolderId = originBefore?.instanceId ?? originAfter?.instanceId ?? null;
  if (expectedHolderId && promoted.holderId !== undefined && promoted.holderId !== expectedHolderId) {
    return {
      lease: null,
      faultTag: 'gpu-job.reclaim-holder-mismatch',
      faultMessage: `Promoted lease holder mismatch for ${promoted.leaseId}`,
      faultContext: { expectedHolderId, gotHolderId: promoted.holderId },
    };
  }
  if (queueTicket) {
    if (promoted.queueTicket !== queueTicket) {
      return {
        lease: null,
        faultTag: 'gpu-job.reclaim-ticket-mismatch',
        faultMessage: `Promoted lease queueTicket mismatch for ${promoted.leaseId}`,
        faultContext: { expectedQueueTicket: queueTicket, gotQueueTicket: promoted.queueTicket },
      };
    }
    const sameTicketCount = leases.filter((l) => l && l.queueTicket === queueTicket).length;
    if (sameTicketCount !== 1) return { lease: null };
  }
  if (originBefore?.machineId && promoted.machineId && promoted.machineId !== originBefore.machineId) {
    return { lease: null };
  }
  return { lease: promoted };
}

/**
 * Compute the set of physical GPU ordinals belonging to this local host from
 * cluster status inventory, falling back to project/occupied ordinals when
 * status inventory is absent.
 */
export function buildLocalClusterInventory(clusterStatus, deviceMap, fallbackIds = [], extraIds = []) {
  const localMachineId = typeof clusterStatus?.machineId === 'string' && clusterStatus.machineId.trim()
    ? clusterStatus.machineId.trim()
    : null;
  const localInvSet = new Set();
  if (Array.isArray(clusterStatus?.devices) && clusterStatus.devices.length > 0) {
    for (const dev of clusterStatus.devices) {
      if (!dev || typeof dev !== 'object') continue;
      if (localMachineId && dev.machineId && dev.machineId !== localMachineId) continue;
      const ord = resolveGpuOrdinal(dev.id, clusterStatus, deviceMap);
      if (/^(0|[1-9]\d*)$/.test(ord)) localInvSet.add(ord);
    }
  }
  if (localInvSet.size === 0) {
    for (const id of fallbackIds) localInvSet.add(id);
    for (const id of extraIds) localInvSet.add(id);
  }
  return localInvSet;
}
