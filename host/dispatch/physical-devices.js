/** Host-side physical identities and locks shared across project-local brokers.
 * Discovery is scoped to explicit ordinals. No smi command and no device opens. */
import { lstatSync, realpathSync, readFileSync, accessSync, constants } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { candidates, selectionMatches } from './device-policy.js';
import { reportFault } from '../observability/faults.js';
function unavailable(message) { throw Object.assign(new Error(message), { code: 'device_unavailable' }); }
function trustedRunner(file) {
  if (process.platform !== 'linux') unavailable('Physical device selection requires a Linux worker.');
  const bin = lstatSync(file);
  if (!bin.isFile() || bin.uid !== 0 || (bin.mode & 0o022)) unavailable('Untrusted device runner.');
  accessSync(file, constants.X_OK);
  return file;
}
export function requireDeviceRunner() {
  trustedRunner('/usr/bin/systemctl');
  return trustedRunner('/usr/bin/systemd-run');
}
function character(file) {
  try {
    const st = lstatSync(file);
    if (!st.isCharacterDevice()) unavailable('Unexpected device type.');
    return { file, rdev: st.rdev };
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
export function discoverPhysical(index) {
  if (!Number.isInteger(index) || index < 0 || index > 1023) unavailable('Invalid device ordinal.');
  const minor = index + 128;
  const render = character(`/dev/dri/renderD${minor}`);
  const nvidia = character(`/dev/nvidia${index}`);
  if (render && nvidia) unavailable('Mixed accelerator types: card ordinal is ambiguous.');
  if (render) {
    const drm = `/sys/class/drm/renderD${minor}`;
    const bdf = path.basename(realpathSync(`${drm}/device`));
    if (!/^\w{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$/i.test(bdf) || !character('/dev/kfd')
      || readFileSync(`${drm}/dev`, 'utf8').trim() !== `226:${minor}`
      || render.rdev !== (226 * 256 + minor % 256 + Math.floor(minor / 256) * 1048576)) unavailable('Unverified DCU render node.');
    const hygon = readFileSync(`${drm}/device/vendor`, 'utf8').trim() === '0x1d94';
    return { index, kind:'dcu', bdf, ...render, ...(hygon ? { hygon } : {}) };
  }
  if (nvidia) {
    if (nvidia.rdev !== (195 * 256 + index % 256 + Math.floor(index / 256) * 1048576)
        || !character('/dev/nvidiactl') || !character('/dev/nvidia-uvm')) unavailable('Unverified NVIDIA device.');
    return { index, kind:'nvidia', ...nvidia };
  }
  return null;
}
function parseLocalDeviceOrdinal(rawId, clusterStatus = null, localMachineId = null) {
  if (Number.isInteger(rawId) && rawId >= 0) return rawId;
  const text = String(rawId ?? '').trim();
  if (!text) return null;
  if (/^(0|[1-9]\d*)$/.test(text)) return Number(text);
  const statusDevices = Array.isArray(clusterStatus?.devices) ? clusterStatus.devices : [];
  for (const dev of statusDevices) {
    if (!dev || typeof dev !== 'object') continue;
    if (localMachineId && dev.machineId && dev.machineId !== localMachineId) continue;
    if (dev.id === text) {
      if (Number.isInteger(dev.physicalIndex) && dev.physicalIndex >= 0) return dev.physicalIndex;
      if (Number.isInteger(dev.ordinal) && dev.ordinal >= 0) return dev.ordinal;
    }
  }
  const colonIdx = text.lastIndexOf(':');
  if (colonIdx > 0) {
    const prefix = text.slice(0, colonIdx);
    const suffix = text.slice(colonIdx + 1);
    if (localMachineId && prefix !== localMachineId) return null;
    const m = /^(?:gpu)?(0|[1-9]\d*)$/i.exec(suffix);
    if (m) return Number(m[1]);
    return null;
  }
  const m = /^(?:gpu)?(0|[1-9]\d*)$/i.exec(text);
  return m ? Number(m[1]) : null;
}

/**
 * Resolve the host-local physical GPU indices occupied by a lease (supporting
 * both pinned `lease.physicalDevices` and non-devicePolicy local cluster
 * `lease.deviceIds` / `lease.machines`). Remote Fleet machines stay strictly
 * separated from local host physical devices.
 */
export function resolveLocalLeasePhysicalDevices(lease, clusterStatus = null) {
  if (!lease || typeof lease !== 'object') return { indices: [], unmapped: 0, remote: false };
  const localMachineId = typeof clusterStatus?.machineId === 'string' && clusterStatus.machineId.trim()
    ? clusterStatus.machineId.trim()
    : null;
  const isFleet = lease.placement === 'fleet';

  if (Array.isArray(lease.physicalDevices) && lease.physicalDevices.length > 0) {
    if (isFleet && localMachineId && lease.machineId && lease.machineId !== localMachineId) {
      return { indices: [], unmapped: 0, remote: true };
    }
    const indices = [...new Set(lease.physicalDevices.filter((n) => Number.isInteger(n) && n >= 0))];
    return { indices, unmapped: 0, remote: false };
  }

  let localRawIds = [];
  if (isFleet) {
    if (!localMachineId || !Array.isArray(lease.machines)) {
      return { indices: [], unmapped: 0, remote: true };
    }
    for (const group of lease.machines) {
      if (group && group.machineId === localMachineId && Array.isArray(group.deviceIds)) {
        localRawIds.push(...group.deviceIds);
      }
    }
    if (localRawIds.length === 0) return { indices: [], unmapped: 0, remote: true };
  } else {
    if (localMachineId && lease.machineId && lease.machineId !== localMachineId) {
      return { indices: [], unmapped: 0, remote: true };
    }
    if (Array.isArray(lease.deviceIds) && lease.deviceIds.length > 0) {
      localRawIds = lease.deviceIds;
    } else if (Array.isArray(lease.devices) && lease.devices.length > 0) {
      localRawIds = lease.devices;
    } else if (Array.isArray(lease.machines)) {
      for (const group of lease.machines) {
        if (!group || !Array.isArray(group.deviceIds)) continue;
        if (localMachineId && group.machineId && group.machineId !== localMachineId) continue;
        localRawIds.push(...group.deviceIds);
      }
    }
  }

  if (localRawIds.length === 0) return { indices: [], unmapped: 0, remote: false };
  const indices = new Set();
  let unmapped = 0;
  for (const rawId of localRawIds) {
    const idx = parseLocalDeviceOrdinal(rawId, clusterStatus, localMachineId);
    if (idx !== null) indices.add(idx);
    else unmapped += 1;
  }
  return { indices: [...indices], unmapped, remote: false };
}

// These are the same durable claims used by reserve(), including archived
// nodes and unresolved sandbox render mappings. Never read event bodies here.
export function physicalOwners(store, clusterStatus = null) {
  const rows = [];
  for (const project of store.listProjects()) {
    for (const node of store.listNodes(project.id, {includeArchived:true})) {
      const owner = {
        projectId: project.id,
        projectName: project.name,
        nodeId: node.id,
        status: node.status,
        ...(node.kind ? { kind: node.kind } : {}),
        ...(node.gpuJob?.jobId ? { jobId: node.gpuJob.jobId } : {}),
      };
      if (node.lease?.physicalDevices) {
        rows.push({...owner, leaseId:node.lease.leaseId, physicalDevices:node.lease.physicalDevices});
      } else if (node.lease && !(node.lease.state === 'released' && node.lease.verifiedClean === true)) {
        const resolved = resolveLocalLeasePhysicalDevices(node.lease, clusterStatus);
        if (!resolved.remote && resolved.indices.length > 0) {
          rows.push({...owner, leaseId:node.lease.leaseId, physicalDevices:resolved.indices});
        }
      }
      if (node.sandbox && node.sandbox.verifiedClean !== true) {
        const physicalDevices = (node.sandbox.renders ?? []).map(name => Number(name.match(/renderD(\d+)$/)?.[1]) - 128);
        rows.push({...owner, physicalDevices});
      }
    }
  }
  return rows;
}

export function physicalBlockers(store, project, node, owners = () => physicalOwners(store)) {
  const ids = candidates(project.config?.devicePolicy), count = node.needs?.gpu ?? 0;
  if (!count || !ids.length || !store.listProjects) return [];
  const busy = new Set(), blockers = [];
  for (const row of owners()) {
    const physicalDevices = row.physicalDevices.filter(id => ids.includes(id));
    if (!physicalDevices.length) continue;
    for (const id of physicalDevices) busy.add(id);
    const {projectId, projectName, nodeId, status} = row;
    blockers.push({projectId, projectName, nodeId, status, physicalDevices});
  }
  return ids.length - busy.size < count ? blockers : [];
}

function parseBusyDeviceIds(raw) {
  const out = [];
  if (!raw) return out;
  const items = Array.isArray(raw) || raw instanceof Set
    ? [...raw]
    : (typeof raw === 'object' ? Object.keys(raw) : []);
  for (const item of items) {
    if (Number.isInteger(item) && item >= 0) {
      out.push(item);
      continue;
    }
    const m = /^(?:gpu:)?(0|[1-9]\d*)$/i.exec(String(item ?? '').trim());
    if (m) out.push(Number(m[1]));
  }
  return out;
}

export function createDeviceLedger({ inspect = discoverPhysical, available = requireDeviceRunner, readOwners = () => [], externalBusyDevices = null, onRelease = null } = {}) {
  const held = new Map();
  const busyProviders = new Set();
  const releaseListeners = new Set();
  if (typeof externalBusyDevices === 'function') busyProviders.add(externalBusyDevices);
  if (typeof onRelease === 'function') releaseListeners.add(onRelease);

  function externalBusySet(excludeLeaseId = null) {
    const out = new Set();
    for (const provider of busyProviders) {
      try {
        for (const id of parseBusyDeviceIds(provider(excludeLeaseId))) out.add(id);
      } catch (fault) {
        reportFault('devices.external-busy', fault);
      }
    }
    return out;
  }

  function notifyReleased(leaseId) {
    for (const listener of [...releaseListeners]) {
      try { listener(leaseId); } catch (fault) { reportFault('devices.release-listener', fault); }
    }
  }
  function inventory(policy, count) {
    available();
    if (!count) return [];
    const devices = candidates(policy).map(inspect).filter(Boolean);
    if (new Set(devices.map(d => d.kind)).size !== 1 || new Set(devices.map(d => d.rdev)).size !== devices.length
      || devices.length < count) unavailable('Not enough distinct verified devices in the allowlist.');
    return devices;
  }
  function reserve(req, leaseId, selected = null) {
    if (!req.devicePolicy) return { ok:true, fields:{} };
    try {
      const count = req.amount ?? 0;
      const possible = inventory(req.devicePolicy, count);
      const occupied = new Set(readOwners().filter(row => row.leaseId !== leaseId).flatMap(row => row.physicalDevices ?? []));
      for (const [id, devices] of held) if (id !== leaseId) for (const d of devices) occupied.add(d.index);
      for (const idx of externalBusySet(leaseId)) occupied.add(idx);
      const picked = possible.filter(d => (!selected || selected.includes(d.index)) && !occupied.has(d.index)).slice(0, count);
      if (picked.length < count) return { ok:false, status:'queued', reason:'physical_devices_busy' };
      const ids = picked.map(d => d.index);
      if (!selectionMatches(req.devicePolicy, ids, count)) unavailable('Physical allocation outside policy.');
      held.set(leaseId, picked);
      return {ok:true, fields:{ devicePolicy:structuredClone(req.devicePolicy), physicalDevices:ids, physicalInventory:picked }};
    } catch (error) {
      reportFault('devices.reserve', error, req);
      return {ok:false, status:'denied', reason:'physical_devices_unavailable'};
    }
  }
  function verify(lease) {
    if (!lease?.devicePolicy) return true;
    const rows = held.get(lease.leaseId);
    if (!rows || (lease.physicalInventory && !isDeepStrictEqual(rows, lease.physicalInventory)) || !isDeepStrictEqual(rows.map(d => d.index), lease.physicalDevices)) return false;
    try { return rows.every(row => isDeepStrictEqual(row, inspect(row.index))); }
    catch (error) { reportFault('devices.identity',error,lease); return false; }
  }
  function claim(lease) {
    if (!lease?.devicePolicy || lease.broker === 'sandbox-admission') return true;
    if (!held.has(lease.leaseId) && lease.broker === 'cluster') {
      const ids = lease.physicalDevices;
      if (!ids?.length || !reserve({ ...lease, amount:ids.length }, lease.leaseId, ids).ok) return false;
    }
    return verify(lease);
  }
  // A cold claim has no process-local authority. Match the complete persisted
  // inventory again and reject *any* live reservation or duplicate owner, even
  // one with a colliding lease ID. No device is acquired or released here.
  function exclusiveColdOwner(lease) {
    const ids = lease?.physicalDevices;
    if (!Array.isArray(ids) || !selectionMatches(lease.devicePolicy, ids, lease.resources?.gpu ?? 0)
      || held.has(lease.leaseId) || (lease.physicalInventory?.length ?? 0) !== ids.length) return false;
    if (ids.length > 0) {
      for (const devices of held.values()) if (devices.some(d => ids.includes(d.index))) return false;
      const extBusy = externalBusySet();
      if (ids.some(id => extBusy.has(id))) return false;
    }
    const matches = readOwners().filter(row => row.leaseId === lease.leaseId || (ids.length > 0 && row.physicalDevices?.some(id => ids.includes(id))));
    const [owner] = matches;
    if (matches.length !== 1 || owner.leaseId !== lease.leaseId || owner.projectId !== lease.projectId
      || owner.nodeId !== lease.nodeId || !isDeepStrictEqual(owner.physicalDevices, ids)) return false;
    available();
    if (ids.length === 0) return true;
    const devices = ids.map(inspect);
    return devices.every((d,i) => d && d.index === ids[i] && Number.isSafeInteger(d.rdev))
      && new Set(devices.map(d => d.rdev)).size === ids.length && isDeepStrictEqual(devices, lease.physicalInventory);
  }
  function release(id) {
    const existed = held.delete(id);
    if (existed) notifyReleased(id);
    return existed;
  }
  function addBusyDeviceProvider(fn) {
    if (typeof fn !== 'function') return () => {};
    busyProviders.add(fn);
    return () => { busyProviders.delete(fn); };
  }
  function onReleaseListener(fn) {
    if (typeof fn !== 'function') return () => {};
    releaseListeners.add(fn);
    return () => { releaseListeners.delete(fn); };
  }
  function heldDeviceIndices() {
    const ids = new Set();
    for (const devices of held.values()) for (const d of devices) ids.add(d.index);
    return [...ids];
  }
  function localOccupiedIndices({ excludeLeaseId = null, excludeProjectId = null, excludeNodeId = null } = {}) {
    const occupied = new Set();
    for (const row of readOwners()) {
      if (excludeLeaseId && row.leaseId === excludeLeaseId) continue;
      if (excludeProjectId && excludeNodeId && row.projectId === excludeProjectId && row.nodeId === excludeNodeId) continue;
      for (const idx of row.physicalDevices ?? []) {
        if (Number.isInteger(idx) && idx >= 0) occupied.add(idx);
      }
    }
    for (const [id, devices] of held) {
      if (excludeLeaseId && id === excludeLeaseId) continue;
      for (const d of devices) {
        if (Number.isInteger(d?.index) && d.index >= 0) occupied.add(d.index);
      }
    }
    for (const idx of externalBusySet(excludeLeaseId)) {
      if (Number.isInteger(idx) && idx >= 0) occupied.add(idx);
    }
    return occupied;
  }
  function localConflictsFor(lease, clusterStatus = null) {
    const resolved = resolveLocalLeasePhysicalDevices(lease, clusterStatus);
    if (resolved.remote || resolved.indices.length === 0) return [];
    const occupied = localOccupiedIndices({
      excludeLeaseId: lease?.leaseId ?? null,
      excludeProjectId: lease?.projectId ?? null,
      excludeNodeId: lease?.nodeId ?? null,
    });
    return resolved.indices.filter((idx) => occupied.has(idx));
  }
  function hasLocalConflict(lease, clusterStatus = null) {
    return localConflictsFor(lease, clusterStatus).length > 0;
  }
  return {
    reserve, claim, verify, exclusiveColdOwner, release, inventory,
    addBusyDeviceProvider, onRelease: onReleaseListener, notifyReleased,
    heldDeviceIndices, externalBusyIndices: () => [...externalBusySet()],
    localOccupiedIndices, localConflictsFor, hasLocalConflict,
    inventoryFor(lease) { if (!verify(lease)) unavailable('Device lease changed'); return structuredClone(held.get(lease.leaseId)); },
  };
}
