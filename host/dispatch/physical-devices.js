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
export function createDeviceLedger({ inspect = discoverPhysical, available = requireDeviceRunner, readOwners = () => [] } = {}) {
  const held = new Map();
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
  return { reserve, claim, verify, release: id => held.delete(id), inventory,
    inventoryFor(lease) { if (!verify(lease)) unavailable('Device lease changed'); return structuredClone(held.get(lease.leaseId)); } };
}
