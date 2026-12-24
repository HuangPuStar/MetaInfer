/**
 * Cluster coordinator state validation, lease device extraction, and live
 * state-lock inspection shared between the coordinator, cluster manager, and
 * idle-proof safety checks.
 */
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

/**
 * Same-process live state-lock registry keyed by canonical lockFile path so
 * multiple coordinators in one Node process (even concurrently or sharing a
 * configurable `coordinatorId`) are mutually excluded by unique `lockOwnerId`.
 */
export const activeProcessStateLocks = new Map();

export function pidAliveSync(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

let cachedBootId;
export function readBootIdSync() {
  if (cachedBootId !== undefined) return cachedBootId;
  if (process.platform !== 'linux') {
    cachedBootId = null;
    return null;
  }
  try {
    const id = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    cachedBootId = id || null;
  } catch {
    cachedBootId = null;
  }
  return cachedBootId;
}

export function readProcStartTicksSync(pid) {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParen = text.lastIndexOf(')');
    if (closeParen < 0) return null;
    const fields = text.slice(closeParen + 2).trim().split(/\s+/);
    const ticks = fields[19];
    return ticks && /^\d+$/.test(ticks) ? ticks : null;
  } catch {
    return null;
  }
}

export function isLockHolderAlive(raw) {
  if (!isPlainObject(raw)) return true;
  if (!Number.isInteger(raw.pid) || raw.pid <= 0) return false;
  if (!pidAliveSync(raw.pid)) return false;
  const currentBootId = readBootIdSync();
  if (typeof raw.bootId === 'string' && raw.bootId && currentBootId && raw.bootId !== currentBootId) {
    return false;
  }
  if (typeof raw.procStartTicks === 'string' && raw.procStartTicks) {
    const liveTicks = readProcStartTicksSync(raw.pid);
    if (liveTicks && liveTicks !== raw.procStartTicks) return false;
  }
  // Container PID-1 / same-PID crash recovery for legacy lock files without procStartTicks:
  // a lock written strictly before this OS process even started cannot belong to a live instance here.
  if (raw.pid === process.pid && Number.isFinite(raw.at)) {
    const procStartedAt = Date.now() - Math.floor(process.uptime() * 1000);
    if (raw.at < procStartedAt - 2_000) return false;
  }
  return true;
}

export function canonicalLockKey(lockPath) {
  const resolved = path.resolve(lockPath);
  const realpathNative = realpathSync.native ?? realpathSync;
  try {
    return path.join(realpathNative(path.dirname(resolved)), path.basename(resolved));
  } catch {
    return resolved;
  }
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

export function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

export function isStringArrayOfIds(value, { allowEmpty = false } = {}) {
  if (!Array.isArray(value)) return false;
  if (!allowEmpty && value.length === 0) return false;
  return value.every((item) => isNonEmptyString(item));
}

export function hasLiveStateLock(statePath, selfLockOwnerId = null) {
  if (!statePath) return false;
  const lockPath = `${statePath}.lock`;
  const lockKey = canonicalLockKey(lockPath);
  const inProc = activeProcessStateLocks.get(lockKey);
  if (inProc && inProc.lockOwnerId !== selfLockOwnerId) return true;
  try {
    const raw = JSON.parse(readFileSync(lockPath, 'utf8'));
    if (!isPlainObject(raw)) return true;
    if (selfLockOwnerId && raw.pid === process.pid && raw.lockOwnerId === selfLockOwnerId) return false;
    return isLockHolderAlive(raw);
  } catch (error) {
    return error?.code !== 'ENOENT';
  }
}

function isValidLabelFilterMap(value) {
  if (!isPlainObject(value)) return false;
  for (const [k, v] of Object.entries(value)) {
    if (!isNonEmptyString(k) || !isStringArray(v)) return false;
  }
  return true;
}

export function validateQueueConstraints(constraints) {
  if (constraints === undefined || constraints === null) return { valid: true, reason: null };
  if (!isPlainObject(constraints)) return { valid: false, reason: 'state-invalid-queue-constraints' };
  if (constraints.require !== undefined && constraints.require !== null) {
    const req = constraints.require;
    if (!isPlainObject(req)) return { valid: false, reason: 'state-invalid-queue-require' };
    if (req.machineLabels !== undefined && req.machineLabels !== null && !isValidLabelFilterMap(req.machineLabels)) {
      return { valid: false, reason: 'state-invalid-queue-require-labels' };
    }
    if (req.excludeMachineLabels !== undefined && req.excludeMachineLabels !== null && !isValidLabelFilterMap(req.excludeMachineLabels)) {
      return { valid: false, reason: 'state-invalid-queue-exclude-labels' };
    }
    if (req.gpuModels !== undefined && req.gpuModels !== null && !isStringArray(req.gpuModels)) {
      return { valid: false, reason: 'state-invalid-queue-gpuModels' };
    }
    if (req.excludeGpuModels !== undefined && req.excludeGpuModels !== null && !isStringArray(req.excludeGpuModels)) {
      return { valid: false, reason: 'state-invalid-queue-excludeGpuModels' };
    }
    if (req.machineIds !== undefined && req.machineIds !== null && !isStringArray(req.machineIds)) {
      return { valid: false, reason: 'state-invalid-queue-machineIds' };
    }
    if (req.excludeMachineIds !== undefined && req.excludeMachineIds !== null && !isStringArray(req.excludeMachineIds)) {
      return { valid: false, reason: 'state-invalid-queue-excludeMachineIds' };
    }
    if (req.colocate !== undefined && req.colocate !== null && typeof req.colocate !== 'string') {
      return { valid: false, reason: 'state-invalid-queue-colocate' };
    }
  }
  if (constraints.preferColocate !== undefined && constraints.preferColocate !== null && typeof constraints.preferColocate !== 'string') {
    return { valid: false, reason: 'state-invalid-queue-preferColocate' };
  }
  if (constraints.prefer !== undefined && constraints.prefer !== null) {
    if (!Array.isArray(constraints.prefer)) return { valid: false, reason: 'state-invalid-queue-prefer' };
    for (const rule of constraints.prefer) {
      if (!isPlainObject(rule)) return { valid: false, reason: 'state-invalid-queue-prefer-rule' };
      if (rule.machineLabels !== undefined && rule.machineLabels !== null && !isValidLabelFilterMap(rule.machineLabels)) {
        return { valid: false, reason: 'state-invalid-queue-prefer-labels' };
      }
      if (rule.machineIds !== undefined && rule.machineIds !== null && !isStringArray(rule.machineIds)) {
        return { valid: false, reason: 'state-invalid-queue-prefer-machineIds' };
      }
      if (rule.gpuModels !== undefined && rule.gpuModels !== null && !isStringArray(rule.gpuModels)) {
        return { valid: false, reason: 'state-invalid-queue-prefer-gpuModels' };
      }
    }
  }
  return { valid: true, reason: null };
}

export function leaseDeviceIdsOf(lease) {
  const ids = new Set();
  if (Array.isArray(lease?.deviceIds)) {
    for (const id of lease.deviceIds) {
      if (isNonEmptyString(id)) ids.add(id);
    }
  }
  if (Array.isArray(lease?.machines)) {
    for (const group of lease.machines) {
      if (!Array.isArray(group?.deviceIds)) continue;
      for (const id of group.deviceIds) {
        if (isNonEmptyString(id)) ids.add(id);
      }
    }
  }
  return [...ids];
}

export function validateCoordinatorStateShape(raw) {
  if (!isPlainObject(raw)) return { valid: false, reason: 'state-not-object' };
  if (raw.machines !== undefined && !isPlainObject(raw.machines)) return { valid: false, reason: 'state-invalid-machines' };
  if (raw.leases !== undefined && !isPlainObject(raw.leases)) return { valid: false, reason: 'state-invalid-leases' };
  if (raw.queue !== undefined && !Array.isArray(raw.queue)) return { valid: false, reason: 'state-invalid-queue' };
  if (raw.usage !== undefined && !isPlainObject(raw.usage)) return { valid: false, reason: 'state-invalid-usage' };
  if (raw.clusterId !== undefined && typeof raw.clusterId !== 'string') return { valid: false, reason: 'state-invalid-clusterId' };

  if (raw.machines) {
    for (const [key, machine] of Object.entries(raw.machines)) {
      if (!isNonEmptyString(key) || !isPlainObject(machine)) {
        return { valid: false, reason: 'state-invalid-machine-entry' };
      }
      if (!isNonEmptyString(machine.machineId) || machine.machineId !== key) {
        return { valid: false, reason: 'state-invalid-machine-id' };
      }
      if (!Array.isArray(machine.devices)) {
        return { valid: false, reason: 'state-invalid-machine-devices' };
      }
      for (const dev of machine.devices) {
        if (!isPlainObject(dev) || !isNonEmptyString(dev.id)) {
          return { valid: false, reason: 'state-invalid-device-entry' };
        }
      }
      if (machine.labels !== undefined && !isPlainObject(machine.labels)) {
        return { valid: false, reason: 'state-invalid-machine-labels' };
      }
      if (machine.lastHeartbeatAt !== undefined && !Number.isFinite(machine.lastHeartbeatAt)) {
        return { valid: false, reason: 'state-invalid-machine-heartbeat' };
      }
      if (machine.instanceSeenAt !== undefined && !isPlainObject(machine.instanceSeenAt)) {
        return { valid: false, reason: 'state-invalid-machine-instances' };
      }
    }
  }

  if (raw.leases) {
    for (const [key, lease] of Object.entries(raw.leases)) {
      if (!isNonEmptyString(key) || !isPlainObject(lease)) {
        return { valid: false, reason: 'state-invalid-lease-entry' };
      }
      if (lease.leaseId !== undefined && (!isNonEmptyString(lease.leaseId) || lease.leaseId !== key)) {
        return { valid: false, reason: 'state-invalid-lease-id' };
      }
      if (lease.requestId !== undefined && !isNonEmptyString(lease.requestId)) {
        return { valid: false, reason: 'state-invalid-lease-requestId' };
      }
      if (lease.machineId !== undefined && !isNonEmptyString(lease.machineId)) {
        return { valid: false, reason: 'state-invalid-lease-machineId' };
      }
      if (lease.grantedAt !== undefined && !Number.isFinite(lease.grantedAt)) {
        return { valid: false, reason: 'state-invalid-lease-grantedAt' };
      }
      if (!Number.isFinite(lease.expiresAt)) {
        return { valid: false, reason: 'state-invalid-lease-expiry' };
      }
      if (lease.holderId !== undefined && !isNonEmptyString(lease.holderId)) {
        return { valid: false, reason: 'state-invalid-lease-holder' };
      }
      if (!isStringArrayOfIds(lease.deviceIds, { allowEmpty: false })) {
        return { valid: false, reason: 'state-invalid-lease-deviceIds' };
      }
      const topSet = new Set(lease.deviceIds);
      if (topSet.size !== lease.deviceIds.length) {
        return { valid: false, reason: 'state-duplicate-lease-deviceIds' };
      }
      if (lease.machines !== undefined) {
        if (!Array.isArray(lease.machines) || lease.machines.length === 0) {
          return { valid: false, reason: 'state-invalid-lease-machines' };
        }
        const fromGroups = new Set();
        let groupDeviceCount = 0;
        for (const group of lease.machines) {
          if (!isPlainObject(group) || !isNonEmptyString(group.machineId) || !isStringArrayOfIds(group.deviceIds, { allowEmpty: false })) {
            return { valid: false, reason: 'state-invalid-lease-machine-group' };
          }
          for (const id of group.deviceIds) {
            fromGroups.add(id);
            groupDeviceCount += 1;
          }
        }
        if (groupDeviceCount !== fromGroups.size || fromGroups.size !== topSet.size || [...fromGroups].some((id) => !topSet.has(id))) {
          return { valid: false, reason: 'state-inconsistent-lease-deviceIds' };
        }
      }
    }
  }

  if (raw.queue) {
    for (const item of raw.queue) {
      if (!isPlainObject(item) || !isNonEmptyString(item.requestId)) {
        return { valid: false, reason: 'state-invalid-queue-entry' };
      }
      if (item.holderId !== undefined && !isNonEmptyString(item.holderId)) {
        return { valid: false, reason: 'state-invalid-queue-holder' };
      }
      if (item.machineId !== undefined && item.machineId !== null && !isNonEmptyString(item.machineId)) {
        return { valid: false, reason: 'state-invalid-queue-machineId' };
      }
      if (item.placement !== undefined && !['local', 'fleet'].includes(item.placement)) {
        return { valid: false, reason: 'state-invalid-queue-placement' };
      }
      if (item.amount !== undefined && (typeof item.amount !== 'number' || !Number.isFinite(item.amount) || item.amount < 1)) {
        return { valid: false, reason: 'state-invalid-queue-amount' };
      }
      if (item.machines !== undefined && (typeof item.machines !== 'number' || !Number.isFinite(item.machines) || item.machines < 1)) {
        return { valid: false, reason: 'state-invalid-queue-machines' };
      }
      if (item.priority !== undefined && (typeof item.priority !== 'number' || !Number.isFinite(item.priority))) {
        return { valid: false, reason: 'state-invalid-queue-priority' };
      }
      if (item.enqueuedAt !== undefined && (typeof item.enqueuedAt !== 'number' || !Number.isFinite(item.enqueuedAt))) {
        return { valid: false, reason: 'state-invalid-queue-enqueuedAt' };
      }
      if (item.ttlMs !== undefined && (typeof item.ttlMs !== 'number' || !Number.isFinite(item.ttlMs) || item.ttlMs <= 0)) {
        return { valid: false, reason: 'state-invalid-queue-ttlMs' };
      }
      if (item.allowedDeviceIds !== undefined && !validAllowedDeviceIds(item.allowedDeviceIds, item)) {
        return { valid:false, reason:'state-invalid-device-allowlist' };
      }
      const constraintsCheck = validateQueueConstraints(item.constraints);
      if (!constraintsCheck.valid) return constraintsCheck;
    }
  }

  if (raw.usage) {
    for (const entry of Object.values(raw.usage)) {
      if (!isPlainObject(entry)) return { valid: false, reason: 'state-invalid-usage-entry' };
    }
  }

  return { valid: true, reason: null };
}

export function inspectStateFileForIdleProof(statePath, expectedClusterId, selfLockOwnerId = null) {
  if (!statePath) return { idle: true, reason: 'embedded-never-started-memory' };
  if (hasLiveStateLock(statePath, selfLockOwnerId)) {
    return { idle: false, reason: 'embedded-state-locked' };
  }
  let text;
  try {
    text = readFileSync(statePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { idle: true, reason: 'embedded-never-started-absent-state' };
    return { idle: false, reason: 'embedded-state-unreadable' };
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return { idle: false, reason: 'embedded-state-corrupt-json' };
  }
  const shape = validateCoordinatorStateShape(raw);
  if (!shape.valid) return { idle: false, reason: shape.reason };
  if (raw.clusterId && expectedClusterId && raw.clusterId !== expectedClusterId) {
    return { idle: false, reason: 'state-cluster-mismatch' };
  }
  const leaseCount = raw.leases ? Object.keys(raw.leases).length : 0;
  const queueCount = raw.queue ? raw.queue.length : 0;
  if (leaseCount > 0 || queueCount > 0) {
    return { idle: false, reason: 'embedded-leases-or-queue-present' };
  }
  return { idle: true, reason: 'embedded-never-started-empty' };
}

export function validAllowedDeviceIds(list, request) {
  return Array.isArray(list) && list.length > 0 && list.length <= 64 && new Set(list).size === list.length
    && Number.isSafeInteger(request.amount) && request.amount > 0 && list.length >= request.amount
    && request.placement !== 'fleet' && (request.machines ?? 1) === 1 && isNonEmptyString(request.machineId)
    && list.every(id => isNonEmptyString(id) && id.startsWith(`${request.machineId}:`) && id.length < 512);
}
export function nextFreeDevices(state, machineId, amount, allowedDeviceIds) {
  const leased = new Set();
  for (const lease of Object.values(state.leases)) {
    for (const deviceId of leaseDeviceIdsOf(lease)) leased.add(deviceId);
  }
  const machine = state.machines[machineId];
  if (!machine) return null;
  const localIdOf = (device) => {
    if (device?.localId === undefined || device?.localId === null) return null;
    const trimmed = String(device.localId).trim();
    return trimmed ? trimmed : null;
  };
  const leasedLocalIds = new Set();
  for (const device of machine.devices ?? []) {
    if (!leased.has(device?.id)) continue;
    const lid = localIdOf(device);
    if (lid !== null) leasedLocalIds.add(lid);
  }
  const allowed = allowedDeviceIds === undefined ? null : new Set(allowedDeviceIds);
  const seenIds = new Set();
  const seenLocalIds = new Set();
  const free = [];
  for (const device of machine.devices ?? []) {
    if (!device?.id || leased.has(device.id)) continue;
    const lid = localIdOf(device);
    if (lid !== null && leasedLocalIds.has(lid)) continue;
    if (allowed && !allowed.has(device.id)) continue;
    if (seenIds.has(device.id)) return null;
    if (lid !== null && seenLocalIds.has(lid)) continue;
    seenIds.add(device.id);
    if (lid !== null) seenLocalIds.add(lid);
    free.push(device);
  }
  if (free.length < amount) return null;
  return free.slice(0, amount).map((device) => device.id);
}
