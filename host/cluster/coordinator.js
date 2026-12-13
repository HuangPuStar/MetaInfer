import { reportFault } from '../observability/faults.js';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { link as fsLink, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { activeProcessStateLocks, canonicalLockKey, isLockHolderAlive, isPlainObject, leaseDeviceIdsOf, nextFreeDevices, validAllowedDeviceIds, pidAliveSync, readBootIdSync, readProcStartTicksSync, validateCoordinatorStateShape } from './state-validation.js';
import { cleanText } from './devices.js';
import { renderDashboardHtml } from './dashboard-html.js';

const ONLINE_MS = 30_000;
const MAX_BODY = 1_000_000;
/**
 * Non-JSON module symbol marking a cluster acquire rejection that occurred
 * strictly locally before any external coordinator HTTP request was sent.
 * External HTTP responses can never carry or forge a Symbol key.
 */
export const CLUSTER_NO_EXTERNAL_EFFECT = Symbol('metainfer.cluster.noExternalEffect');

/**
 * Stamp a local pre-HTTP cluster rejection with the non-enumerable,
 * non-JSON-serializable `CLUSTER_NO_EXTERNAL_EFFECT` symbol. Must ONLY be
 * called on local short-circuits that provably sent zero HTTP requests.
 */
export function markClusterNoExternalEffect(payload) {
  if (payload && typeof payload === 'object') {
    Object.defineProperty(payload, CLUSTER_NO_EXTERNAL_EFFECT, {
      value: true,
      enumerable: false,
      configurable: true,
    });
  }
  return payload;
}

/** Single-writer coordinator: JSON state + HTTP lease API. */
export function createCoordinator({ config, stateFile }) {
  const coordinatorId = config.coordinatorId ?? `coordinator-${randomUUID().slice(0, 8)}`;
  /** Per-instance unconfigurable lock token so two instances sharing `coordinatorId` never collide. */
  const lockOwnerId = randomUUID();
  const state = {
    version: 1,
    clusterId: config.clusterId,
    coordinatorId,
    machines: {},
    leases: {},
    queue: [],
    usage: {},
    updatedAt: Date.now(),
  };
  let ready = false;
  let stateAttemptedLoad = false;
  let stateLoadedCleanly = true;
  let stateLoadError = null;
  let stateClusterMismatch = false;
  let stateLockConflict = false;
  let serving = false;
  let closing = false;
  let closed = false;
  let draining = false;
  let saveChain = Promise.resolve();
  let lifecycleQueue = Promise.resolve();
  let lockHeld = false;
  let lockSocket = null;
  const lockFile = stateFile ? `${stateFile}.lock` : null;
  const lockKey = lockFile ? canonicalLockKey(lockFile) : null;
  const abstractLockName = lockKey && process.platform === 'linux'
    ? `\0metainfer-state-lock:${createHash('sha256').update(lockKey).digest('hex')}`
    : null;

  function runLifecycle(fn) {
    const next = lifecycleQueue.then(fn, fn);
    lifecycleQueue = next.catch(fault => reportFault('cluster/coordinator.runLifecycle:73', fault));
    return next;
  }

  function diskLockMatchesSelf() {
    if (!lockFile) return true;
    try {
      const raw = JSON.parse(readFileSync(lockFile, 'utf8'));
      return isPlainObject(raw) && raw.pid === process.pid && raw.lockOwnerId === lockOwnerId;
    } catch (fault) {
      reportFault('cluster/coordinator.diskLockMatchesSelf:82', fault);
      return false;
    }
  }

  function hasWriteAuthority() {
    if (!serving || closed || !stateLoadedCleanly || stateClusterMismatch) return false;
    if (!lockFile) return true;
    if (!lockHeld || activeProcessStateLocks.get(lockKey)?.lockOwnerId !== lockOwnerId) return false;
    if (lockSocket && !lockSocket.listening) return false;
    return diskLockMatchesSelf();
  }

  function pidAlive(pid) {
    return pidAliveSync(pid);
  }

  function acquireAbstractSocket(socketName) {
    if (!socketName) return Promise.resolve({ ok: true, supported: false, server: null });
    return new Promise((resolve) => {
      const srv = createNetServer();
      const onError = (error) => {
        if (error?.code === 'EADDRINUSE') {
          resolve({ ok: false, busy: true, supported: true, server: null, error });
        } else if (['EINVAL', 'ENOTSUP', 'ENOSYS', 'EACCES', 'EPERM'].includes(error?.code)) {
          resolve({ ok: true, supported: false, server: null });
        } else {
          resolve({ ok: false, busy: false, supported: true, server: null, error });
        }
      };
      srv.once('error', onError);
      srv.listen(socketName, () => {
        srv.off('error', onError);
        srv.unref();
        resolve({ ok: true, supported: true, server: srv });
      });
    });
  }

  async function closeLockSocket() {
    const sock = lockSocket;
    lockSocket = null;
    if (!sock) return;
    await new Promise((resolve) => {
      try {
        sock.close(() => resolve());
      } catch (fault) {
        reportFault('cluster/coordinator.closeLockSocket:128', fault);
        resolve();
      }
    });
  }

  async function tryCreateFileAtomically(targetPath, payload) {
    const tmpPath = `${targetPath}.${process.pid}.${lockOwnerId}.tmp`;
    await writeFile(tmpPath, payload, 'utf8');
    try {
      await fsLink(tmpPath, targetPath);
      return { ok: true };
    } catch (error) {
      if (error?.code === 'EEXIST') return { ok: false, exists: true };
      if (['EPERM', 'EXDEV', 'ENOTSUP', 'ENOSYS'].includes(error?.code)) {
        try {
          await writeFile(targetPath, payload, { encoding: 'utf8', flag: 'wx' });
          return { ok: true };
        } catch (wxErr) {
          if (wxErr?.code === 'EEXIST') return { ok: false, exists: true };
          throw wxErr;
        }
      }
      throw error;
    } finally {
      await unlink(tmpPath).catch(fault => reportFault('cluster/coordinator.tryCreateFileAtomically:153', fault));
    }
  }

  async function atomicReplaceFile(targetPath, payload) {
    const tmpPath = `${targetPath}.${process.pid}.${lockOwnerId}.tmp`;
    await writeFile(tmpPath, payload, 'utf8');
    try {
      await rename(tmpPath, targetPath);
    } catch (error) {
      await unlink(tmpPath).catch(fault => reportFault('cluster/coordinator.atomicReplaceFile:163', fault));
      throw error;
    }
  }

  async function acquireStateLock(url) {
    if (!lockFile) return { ok: true };
    if (lockHeld && activeProcessStateLocks.get(lockKey)?.lockOwnerId === lockOwnerId && diskLockMatchesSelf()) {
      return { ok: true };
    }
    // Synchronously claim the in-process slot BEFORE the first `await` so
    // concurrent `start()` calls in this process cannot race into disk lock creation.
    const existingInProc = activeProcessStateLocks.get(lockKey);
    if (existingInProc && existingInProc.lockOwnerId !== lockOwnerId) {
      return { ok: false, error: `coordinator-already-running (pid ${process.pid}, url ${existingInProc.url ?? 'unknown'})` };
    }
    activeProcessStateLocks.set(lockKey, { lockOwnerId, coordinatorId, url });
    const rollbackAll = async () => {
      lockHeld = false;
      await closeLockSocket();
      if (activeProcessStateLocks.get(lockKey)?.lockOwnerId === lockOwnerId) {
        activeProcessStateLocks.delete(lockKey);
      }
    };
    const bootId = readBootIdSync();
    const procStartTicks = readProcStartTicksSync(process.pid);
    const lockPayload = JSON.stringify({
      pid: process.pid,
      lockOwnerId,
      coordinatorId,
      url,
      at: Date.now(),
      ...(bootId ? { bootId } : {}),
      ...(procStartTicks ? { procStartTicks } : {}),
    });
    const reclaimFile = `${lockFile}.reclaim`;
    try {
      // On Linux, acquire a kernel-enforced abstract Unix domain socket mutex
      // BEFORE touching `lockFile` or `.reclaim`. The kernel guarantees strict
      // cross-process mutual exclusion and auto-releases on crash/SIGKILL,
      // eliminating all path-based stale-lock unlink TOCTOU races.
      const sockRes = await acquireAbstractSocket(abstractLockName);
      if (!sockRes.ok) {
        let meta = null;
        try { meta = JSON.parse(await readFile(lockFile, 'utf8')); } catch (fault) { reportFault('cluster/coordinator.acquireStateLock:197', fault); /* best-effort */ }
        const liveMeta = isPlainObject(meta) && Number.isInteger(meta.pid) && meta.pid > 0 && pidAlive(meta.pid) ? meta : null;
        await rollbackAll();
        if (sockRes.busy) {
          return {
            ok: false,
            error: liveMeta
              ? `coordinator-already-running (pid ${liveMeta.pid}, url ${liveMeta.url ?? 'unknown'})`
              : 'coordinator-already-running (active state lock holder)',
          };
        }
        return { ok: false, error: `state-lock-failed: ${sockRes.error instanceof Error ? sockRes.error.message : String(sockRes.error)}` };
      }
      lockSocket = sockRes.server;

      await mkdir(path.dirname(lockFile), { recursive: true });
      if (lockSocket) {
        // Kernel mutex held: no other process can concurrently inspect or replace lockFile.
        let rawText = null;
        try {
          rawText = await readFile(lockFile, 'utf8');
        } catch (readErr) {
          if (readErr?.code !== 'ENOENT') {
            await rollbackAll();
            return { ok: false, error: `state-lock-failed: ${readErr instanceof Error ? readErr.message : String(readErr)}` };
          }
        }
        if (rawText === null) {
          const created = await tryCreateFileAtomically(lockFile, lockPayload);
          if (!created.ok) {
            await rollbackAll();
            return { ok: false, error: 'coordinator-already-running (lock contention)' };
          }
        } else {
          let raw;
          try {
            raw = JSON.parse(rawText);
          } catch (fault) {
            reportFault('cluster/coordinator.acquireStateLock:234', fault);
            await rollbackAll();
            return { ok: false, error: 'coordinator-already-running (unreadable lock file)' };
          }
          if (!isPlainObject(raw)) {
            await rollbackAll();
            return { ok: false, error: 'coordinator-already-running (invalid lock file)' };
          }
          const staleLock = Number.isInteger(raw.pid) && raw.pid > 0 && !isLockHolderAlive(raw);
          if (!staleLock) {
            await rollbackAll();
            return { ok: false, error: `coordinator-already-running (pid ${raw.pid ?? 'unknown'}, url ${raw.url ?? 'unknown'})` };
          }
          // Safe to replace stale/dead-PID lock atomically via rename (zero unlink window on lockFile);
          // also clean any leftover stale legacy `.reclaim` file while holding the kernel mutex.
          try {
            const oldReclaim = JSON.parse(await readFile(reclaimFile, 'utf8'));
            if (isPlainObject(oldReclaim) && Number.isInteger(oldReclaim.pid) && oldReclaim.pid > 0
              && !isLockHolderAlive(oldReclaim)) {
              await unlink(reclaimFile).catch(fault => reportFault('cluster/coordinator.acquireStateLock:253', fault));
            }
          } catch (fault) {
            reportFault('cluster/coordinator.acquireStateLock:255', fault);
            // ignore missing/unrelated reclaim file
          }
          await atomicReplaceFile(lockFile, lockPayload);
        }
        if (!diskLockMatchesSelf()) {
          await rollbackAll();
          return { ok: false, error: 'coordinator-already-running (lock verification failed)' };
        }
        lockHeld = true;
        return { ok: true };
      }

      // Non-Linux fallback (no abstract Unix domain socket): atomic file lock + reclaim mutex + post-verify.
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const created = await tryCreateFileAtomically(lockFile, lockPayload);
        if (created.ok) {
          if (!diskLockMatchesSelf()) {
            await rollbackAll();
            return { ok: false, error: 'coordinator-already-running (lock verification failed)' };
          }
          lockHeld = true;
          return { ok: true };
        }
        let rawText;
        try {
          rawText = await readFile(lockFile, 'utf8');
        } catch (readErr) {
          if (readErr?.code === 'ENOENT') continue;
          await rollbackAll();
          return { ok: false, error: `state-lock-failed: ${readErr instanceof Error ? readErr.message : String(readErr)}` };
        }
        let raw;
        try {
          raw = JSON.parse(rawText);
        } catch (fault) {
          reportFault('cluster/coordinator.acquireStateLock:290', fault);
          await rollbackAll();
          return { ok: false, error: 'coordinator-already-running (unreadable lock file)' };
        }
        if (!isPlainObject(raw)) {
          await rollbackAll();
          return { ok: false, error: 'coordinator-already-running (invalid lock file)' };
        }
        const staleLock = Number.isInteger(raw.pid) && raw.pid > 0 && !isLockHolderAlive(raw);
        if (!staleLock) {
          await rollbackAll();
          return { ok: false, error: `coordinator-already-running (pid ${raw.pid ?? 'unknown'}, url ${raw.url ?? 'unknown'})` };
        }
        const reclaimPayload = JSON.stringify({
          pid: process.pid,
          lockOwnerId,
          at: Date.now(),
          ...(bootId ? { bootId } : {}),
          ...(procStartTicks ? { procStartTicks } : {}),
        });
        const reclaim = await tryCreateFileAtomically(reclaimFile, reclaimPayload);
        if (!reclaim.ok) {
          await new Promise((r) => setTimeout(r, 20));
          continue;
        }
        try {
          const checkText = await readFile(lockFile, 'utf8').catch((e) => (e?.code === 'ENOENT' ? null : undefined));
          if (checkText === null) continue;
          if (checkText === rawText) {
            await unlink(lockFile).catch(fault => reportFault('cluster/coordinator.acquireStateLock:313', fault));
          }
        } finally {
          await unlink(reclaimFile).catch(fault => reportFault('cluster/coordinator.acquireStateLock:316', fault));
        }
      }
      await rollbackAll();
      return { ok: false, error: 'coordinator-already-running (lock contention)' };
    } catch (error) {
      await rollbackAll();
      return { ok: false, error: `state-lock-failed: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  async function releaseStateLock() {
    if (!lockFile) return;
    const wasHeld = lockHeld;
    lockHeld = false;
    if (wasHeld) {
      try {
        const raw = JSON.parse(await readFile(lockFile, 'utf8'));
        if (raw?.pid === process.pid && raw?.lockOwnerId === lockOwnerId) await unlink(lockFile);
      } catch (fault) {
        reportFault('cluster/coordinator.releaseStateLock:335', fault);
        // ignore
      }
    }
    await closeLockSocket();
    if (activeProcessStateLocks.get(lockKey)?.lockOwnerId === lockOwnerId) {
      activeProcessStateLocks.delete(lockKey);
    }
  }

  function clusterMismatch(payload) {
    return Boolean(payload?.clusterId && payload.clusterId !== config.clusterId);
  }

  async function load() {
    stateAttemptedLoad = true;
    if (!stateFile) return;
    try {
      const raw = JSON.parse(await readFile(stateFile, 'utf8'));
      const shape = validateCoordinatorStateShape(raw);
      if (!shape.valid) {
        stateLoadedCleanly = false;
        stateLoadError = shape.reason;
        return;
      }
      if (raw.clusterId && raw.clusterId !== config.clusterId) {
        stateClusterMismatch = true;
      }
      state.machines = raw.machines ?? {};
      state.leases = raw.leases ?? {};
      state.queue = Array.isArray(raw.queue) ? raw.queue : [];
      state.usage = raw.usage ?? {};
      if (raw.clusterId) state.clusterId = raw.clusterId;
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        stateLoadedCleanly = false;
        stateLoadError = error instanceof Error ? error.message : String(error);
      }
      // start empty on ENOENT
    }
  }

  function persist() {
    state.updatedAt = Date.now();
    if (!hasWriteAuthority()) return Promise.resolve(false);
    if (!stateFile) return Promise.resolve(true);
    const payload = JSON.stringify(state, null, 2);
    saveChain = saveChain
      .then(async () => {
        if (!hasWriteAuthority()) return false;
        await mkdir(path.dirname(stateFile), { recursive: true });
        const tmp = `${stateFile}.${process.pid}.${lockOwnerId}.tmp`;
        await writeFile(tmp, payload, 'utf8');
        if (!hasWriteAuthority()) {
          await unlink(tmp).catch(fault => reportFault('cluster/coordinator.persist:389', fault));
          return false;
        }
        await rename(tmp, stateFile);
        return hasWriteAuthority();
      })
      .catch(fault => { reportFault('cluster/coordinator.persist:395', fault); return false; });
    return saveChain;
  }

  function online(machine) {
    return Date.now() - (machine.lastHeartbeatAt ?? 0) <= ONLINE_MS;
  }

  /** Instances that registered/heartbeat within the online window. */
  function activeInstances(machine, now = Date.now()) {
    const seen = machine?.instanceSeenAt;
    if (!seen || typeof seen !== 'object' || Array.isArray(seen)) return [];
    return Object.entries(seen)
      .filter(([, at]) => Number.isFinite(Number(at)) && now - Number(at) <= ONLINE_MS)
      .map(([id]) => id);
  }

  function queueOrder() {
    return [...state.queue].sort(
      (a, b) => (b.priority ?? 0) - (a.priority ?? 0) || (a.enqueuedAt ?? 0) - (b.enqueuedAt ?? 0),
    );
  }

  function queuePosition(requestId) {
    const ordered = queueOrder();
    const index = ordered.findIndex((entry) => entry.requestId === requestId);
    return index < 0 ? null : index + 1;
  }

  function lowercaseList(raw, max = 16) {
    if (!Array.isArray(raw)) return [];
    return raw
      .map((value) => cleanText(value, 160).toLowerCase())
      .filter(Boolean)
      .slice(0, max);
  }

  function sanitizeLabelMap(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const map = {};
    for (const [key, value] of Object.entries(raw).slice(0, 16)) {
      const name = cleanText(key, 80).toLowerCase();
      const values = lowercaseList(Array.isArray(value) ? value : [value], 8);
      if (name && values.length > 0) map[name] = values;
    }
    return map;
  }

  function sanitizePreferRule(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const machineLabels = sanitizeLabelMap(raw.machineLabels);
    const gpuModels = lowercaseList(raw.gpuModels, 8);
    const machineIds = Array.isArray(raw.machineIds)
      ? raw.machineIds.filter((id) => typeof id === 'string').slice(0, 64)
      : [];
    if (Object.keys(machineLabels).length === 0 && gpuModels.length === 0 && machineIds.length === 0) return null;
    return { machineLabels, gpuModels, machineIds };
  }

  function sanitizeConstraints(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const requireRaw = raw.require && typeof raw.require === 'object' && !Array.isArray(raw.require)
      ? raw.require
      : {};
    const constraints = {
      require: {
        machineLabels: sanitizeLabelMap(requireRaw.machineLabels),
        gpuModels: lowercaseList(requireRaw.gpuModels, 8),
        machineIds: Array.isArray(requireRaw.machineIds)
          ? requireRaw.machineIds.filter((id) => typeof id === 'string').slice(0, 64)
          : [],
        excludeMachineIds: Array.isArray(requireRaw.excludeMachineIds)
          ? requireRaw.excludeMachineIds.filter((id) => typeof id === 'string').slice(0, 64)
          : [],
        excludeMachineLabels: sanitizeLabelMap(requireRaw.excludeMachineLabels),
        excludeGpuModels: lowercaseList(requireRaw.excludeGpuModels, 8),
        colocate: typeof requireRaw.colocate === 'string' && requireRaw.colocate.trim()
          ? requireRaw.colocate.trim().toLowerCase().slice(0, 80)
          : null,
      },
      preferColocate: typeof raw.preferColocate === 'string' && raw.preferColocate.trim()
        ? raw.preferColocate.trim().toLowerCase().slice(0, 80)
        : null,
      prefer: Array.isArray(raw.prefer)
        ? raw.prefer.slice(0, 5).map(sanitizePreferRule).filter(Boolean)
        : [],
    };
    const hasRequire = Object.keys(constraints.require.machineLabels).length > 0
      || constraints.require.gpuModels.length > 0
      || constraints.require.machineIds.length > 0
      || constraints.require.excludeMachineIds.length > 0
      || Object.keys(constraints.require.excludeMachineLabels).length > 0
      || constraints.require.excludeGpuModels.length > 0
      || Boolean(constraints.require.colocate);
    if (!hasRequire && constraints.prefer.length === 0 && !constraints.preferColocate) return null;
    return constraints;
  }

  function normalizedLocalId(device) {
    if (device?.localId === undefined || device?.localId === null) return null;
    const trimmed = String(device.localId).trim();
    return trimmed ? trimmed : null;
  }

  function validateMachineDeviceInventory(machineId, devices) {
    const seenIds = new Set();
    const seenLocalIds = new Set();
    for (const device of devices) {
      const id = typeof device?.id === 'string' ? device.id.trim() : '';
      if (!id) {
        throw Object.assign(new Error(`Invalid device inventory on machine ${machineId}: device.id must be a non-empty string`), { code: 'invalid_device_inventory', status: 400 });
      }
      if (seenIds.has(id)) {
        throw Object.assign(new Error(`Duplicate device id "${id}" on machine ${machineId}`), { code: 'duplicate_device_id', status: 400 });
      }
      seenIds.add(id);
      const localId = normalizedLocalId(device);
      if (localId !== null) {
        if (seenLocalIds.has(localId)) {
          throw Object.assign(new Error(`Duplicate device localId "${localId}" on machine ${machineId}`), { code: 'duplicate_device_local_id', status: 400 });
        }
        seenLocalIds.add(localId);
      }
    }
  }

  function freeDevicesFor(machine, stateSnapshot, gpuModels = []) {
    const leased = new Set();
    for (const lease of Object.values(stateSnapshot.leases)) {
      for (const deviceId of leaseDeviceIdsOf(lease)) leased.add(deviceId);
    }
    const leasedLocalIds = new Set();
    for (const device of machine.devices ?? []) {
      if (!leased.has(device?.id)) continue;
      const localId = normalizedLocalId(device);
      if (localId !== null) leasedLocalIds.add(localId);
    }
    const seenIds = new Set();
    const seenLocalIds = new Set();
    const out = [];
    for (const device of machine.devices ?? []) {
      const id = typeof device?.id === 'string' ? device.id : '';
      if (!id || leased.has(id) || seenIds.has(id)) continue;
      const localId = normalizedLocalId(device);
      if (localId !== null && (leasedLocalIds.has(localId) || seenLocalIds.has(localId))) continue;
      if (gpuModels.length > 0) {
        const model = String(device.model ?? '').toLowerCase();
        if (!gpuModels.some((pattern) => model.includes(pattern))) continue;
      }
      seenIds.add(id);
      if (localId !== null) seenLocalIds.add(localId);
      out.push(device);
    }
    return out;
  }

  function labelsMatch(machineLabels, required) {
    if (!required || Object.keys(required).length === 0) return true;
    const labels = machineLabels ?? {};
    return Object.entries(required).every(([key, values]) =>
      values.includes(String(labels[key] ?? '').toLowerCase()),
    );
  }

  function anyLabelMatches(machineLabels, excluded) {
    if (!excluded || Object.keys(excluded).length === 0) return false;
    const labels = machineLabels ?? {};
    return Object.entries(excluded).some(([key, values]) =>
      values.includes(String(labels[key] ?? '').toLowerCase()),
    );
  }

  function preferenceMatches(machine, rule) {
    if (!labelsMatch(machine.labels, rule.machineLabels)) return false;
    if ((rule.machineIds?.length ?? 0) > 0 && !rule.machineIds.includes(machine.machineId)) return false;
    const gpuModels = rule.gpuModels ?? [];
    if (gpuModels.length === 0) return true;
    return (machine.devices ?? []).some((device) =>
      gpuModels.some((pattern) => String(device.model ?? '').toLowerCase().includes(pattern)),
    );
  }

  function machineCandidateList(constraints) {
    const require = constraints?.require;
    const candidates = [];
    for (const machine of Object.values(state.machines)) {
      if (!online(machine)) continue;
      const machineId = machine.machineId;
      if (require?.machineIds?.length > 0 && !require.machineIds.includes(machineId)) continue;
      if (require?.excludeMachineIds?.includes(machineId)) continue;
      if (!labelsMatch(machine.labels, require?.machineLabels)) continue;
      if (anyLabelMatches(machine.labels, require?.excludeMachineLabels)) {
        continue;
      }
      if (require?.excludeGpuModels?.length > 0 && (machine.devices ?? []).some((device) =>
        require.excludeGpuModels.some((pattern) => String(device.model ?? '').toLowerCase().includes(pattern)))) {
        continue;
      }
      const devices = freeDevicesFor(machine, state, require?.gpuModels ?? []);
      if (devices.length === 0) continue;
      let preferScore = constraints?.prefer?.length ?? 0;
      for (let index = 0; index < (constraints?.prefer?.length ?? 0); index += 1) {
        if (preferenceMatches(machine, constraints.prefer[index])) {
          preferScore = index;
          break;
        }
      }
      candidates.push({ machine, devices, preferScore, free: devices.length });
    }
    candidates.sort(
      (a, b) => a.preferScore - b.preferScore
        || b.free - a.free
        || a.machine.machineId.localeCompare(b.machine.machineId),
    );
    return candidates;
  }

  function allocateFromCandidates(candidates, total, count, gpuModels) {
    if (candidates.length < count) return null;
    const base = Math.floor(total / count);
    const rem = total % count;
    if (base < 1) return null;
    const extrasNeeded = rem;
    const normalNeeded = count - rem;
    const extras = [];
    const normals = [];
    for (const candidate of candidates) {
      if (extras.length < extrasNeeded && candidate.free >= base + 1) {
        extras.push({ ...candidate, size: base + 1 });
      } else if (normals.length < normalNeeded && candidate.free >= base) {
        normals.push({ ...candidate, size: base });
      }
      if (extras.length === extrasNeeded && normals.length === normalNeeded) break;
    }
    if (extras.length + normals.length !== count) return null;
    const allocation = [];
    for (const entry of [...extras, ...normals]) {
      const deviceIds = freeDevicesFor(entry.machine, state, gpuModels)
        .slice(0, entry.size)
        .map((device) => device.id);
      if (deviceIds.length < entry.size) return null;
      allocation.push({
        machineId: entry.machine.machineId,
        deviceIds,
        labels: entry.machine.labels ?? {},
      });
    }
    return allocation.sort((a, b) => a.machineId.localeCompare(b.machineId));
  }

  /** Balanced whole-GPU allocation across `machines` distinct online machines. */
  function planFleetAllocation(amount, machines, constraints = null) {
    const total = Math.max(1, Math.floor(amount));
    const count = Math.max(1, Math.floor(machines));
    if (count > total) return { allocation: null, reason: 'machines-exceed-gpus' };
    const candidates = machineCandidateList(constraints);
    if (candidates.length === 0) return { allocation: null, reason: 'no-matching-machines' };
    const gpuModels = constraints?.require?.gpuModels ?? [];
    if (constraints?.require?.colocate) {
      const groups = new Map();
      for (const candidate of candidates) {
        const value = candidate.machine.labels?.[constraints.require.colocate];
        if (!value) continue;
        const key = String(value).toLowerCase();
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(candidate);
      }
      const orderedGroups = [...groups.values()].sort(
        (a, b) => (a[0]?.preferScore ?? 99) - (b[0]?.preferScore ?? 99)
          || b.reduce((sum, item) => sum + item.free, 0) - a.reduce((sum, item) => sum + item.free, 0),
      );
      for (const group of orderedGroups) {
        const allocation = allocateFromCandidates(group, total, count, gpuModels);
        if (allocation) return { allocation, reason: null };
      }
      return { allocation: null, reason: 'colocate-constraint-unsatisfiable' };
    }
    if (constraints?.preferColocate) {
      const groups = new Map();
      for (const candidate of candidates) {
        const value = candidate.machine.labels?.[constraints.preferColocate];
        if (!value) continue;
        const key = String(value).toLowerCase();
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(candidate);
      }
      const orderedGroups = [...groups.values()].sort(
        (a, b) => (a[0]?.preferScore ?? 99) - (b[0]?.preferScore ?? 99)
          || b.reduce((sum, item) => sum + item.free, 0) - a.reduce((sum, item) => sum + item.free, 0),
      );
      for (const group of orderedGroups) {
        const grouped = allocateFromCandidates(group, total, count, gpuModels);
        if (grouped) return { allocation: grouped, reason: null };
      }
    }
    const allocation = allocateFromCandidates(candidates, total, count, gpuModels);
    return allocation
      ? { allocation, reason: null }
      : { allocation: null, reason: 'insufficient-matching-capacity' };
  }

  function grant(entry, allocation) {
    const groups = allocation.map((group) => ({
      machineId: group.machineId,
      deviceIds: group.deviceIds,
      labels: group.labels ?? {},
    }));
    const deviceIds = groups.flatMap((group) => group.deviceIds);
    const machineId = groups[0]?.machineId ?? entry.machineId;
    const lease = {
      leaseId: `lease-${randomUUID().slice(0, 8)}`,
      requestId: entry.requestId,
      ...(entry.queueTicket ? { queueTicket: entry.queueTicket } : {}),
      machineId,
      deviceIds,
      machines: groups,
      placement: groups.length > 1 ? 'fleet' : (entry.placement ?? 'local'),
      pool: 'gpu',
      holderId: entry.holderId,
      userId: entry.userId ?? 'default',
      projectId: entry.projectId ?? null,
      nodeId: entry.nodeId ?? null,
      grantedAt: Date.now(),
      renewedAt: Date.now(),
      expiresAt: Date.now() + (entry.ttlMs ?? config.leaseTtlMs),
      priority: entry.priority ?? 0,
    };
    state.leases[lease.leaseId] = lease;
    return lease;
  }

  function dispatchQueue() {
    const ordered = queueOrder();
    const remaining = [];
    const granted = [];
    for (const entry of ordered) {
      if (entry.placement === 'fleet' || (entry.machines ?? 1) > 1) {
        const planned = planFleetAllocation(entry.amount ?? 1, entry.machines ?? 1, entry.constraints ?? null);
        if (!planned.allocation) {
          entry.reason = planned.reason ?? 'waiting-for-fleet-capacity';
          remaining.push(entry);
          continue;
        }
        const lease = grant(entry, planned.allocation);
        granted.push({ entry, lease });
        continue;
      }
      const machine = state.machines[entry.machineId];
      if (!machine || !online(machine)) {
        remaining.push(entry);
        continue;
      }
      const devices = nextFreeDevices(state, entry.machineId, entry.amount ?? 1, entry.allowedDeviceIds);
      if (!devices) {
        remaining.push(entry);
        continue;
      }
      const lease = grant(entry, [{ machineId: entry.machineId, deviceIds: devices }]);
      granted.push({ entry, lease });
    }
    state.queue = remaining;
    return granted;
  }

  function register({ instanceId, machineId, userId, devices, labels }) {
    if (!stateLoadedCleanly || stateClusterMismatch) {
      throw new Error('coordinator-state-corrupt');
    }
    if (!hasWriteAuthority()) {
      throw new Error('coordinator-lost-authority');
    }
    if (!machineId) throw new Error('machineId is required');
    const machine = state.machines[machineId] ?? {
      machineId,
      devices: [],
      instances: [],
      registeredAt: Date.now(),
    };
    if (Array.isArray(devices)) {
      validateMachineDeviceInventory(machineId, devices);
      const now = Date.now();
      const leasedIdsOnMachine = new Set();
      for (const lease of Object.values(state.leases)) {
        if (!lease || typeof lease !== 'object') continue;
        // Ignore already-expired leases locally without triggering a global
        // reap/dispatch pass during registration of another machine.
        if (Number.isFinite(lease.expiresAt) && lease.expiresAt <= now) continue;
        if (Array.isArray(lease.machines) && lease.machines.length > 0) {
          for (const group of lease.machines) {
            if (group?.machineId === machineId) {
              for (const id of group.deviceIds ?? []) leasedIdsOnMachine.add(id);
            }
          }
        } else if (lease.machineId === machineId) {
          for (const id of lease.deviceIds ?? []) leasedIdsOnMachine.add(id);
        }
      }
      if (leasedIdsOnMachine.size > 0) {
        const prevById = new Map((machine.devices ?? []).map((device) => [device?.id, device]));
        const nextById = new Map(devices.map((device) => [device.id, device]));
        const nextLocalToId = new Map();
        for (const device of devices) {
          const lid = normalizedLocalId(device);
          if (lid !== null) nextLocalToId.set(lid, device.id);
        }
        for (const leasedId of leasedIdsOnMachine) {
          const nextDevice = nextById.get(leasedId);
          if (!nextDevice) {
            throw Object.assign(
              new Error(`Cannot remove or rename actively leased device "${leasedId}" in machine ${machineId} inventory`),
              { code: 'leased_device_inventory_conflict', status: 409 },
            );
          }
          const prevLocalId = normalizedLocalId(prevById.get(leasedId));
          const nextLocalId = normalizedLocalId(nextDevice);
          if (prevLocalId !== null) {
            if (nextLocalId !== prevLocalId) {
              throw Object.assign(
                new Error(`Cannot change localId mapping of actively leased device "${leasedId}" on machine ${machineId} from "${prevLocalId}" to "${nextLocalId ?? ''}"`),
                { code: 'leased_device_mapping_conflict', status: 409 },
              );
            }
            const claimedBy = nextLocalToId.get(prevLocalId);
            if (claimedBy && claimedBy !== leasedId) {
              throw Object.assign(
                new Error(`Cannot remap actively leased localId "${prevLocalId}" on machine ${machineId} to device "${claimedBy}"`),
                { code: 'leased_device_mapping_conflict', status: 409 },
              );
            }
          }
        }
      }
      machine.devices = devices;
    }
    const now = Date.now();
    const seen = machine.instanceSeenAt && typeof machine.instanceSeenAt === 'object' && !Array.isArray(machine.instanceSeenAt)
      ? { ...machine.instanceSeenAt }
      : {};
    if (instanceId) seen[instanceId] = now;
    for (const [id, at] of Object.entries(seen)) {
      if (!Number.isFinite(Number(at)) || now - Number(at) > ONLINE_MS) delete seen[id];
    }
    machine.instanceSeenAt = seen;
    machine.instances = Object.keys(seen);
    machine.userId = userId ?? machine.userId ?? null;
    if (labels && typeof labels === 'object' && !Array.isArray(labels)) {
      machine.labels = Object.fromEntries(
        Object.entries(labels).slice(0, 32).map(([key, value]) => [cleanText(key, 80).toLowerCase(), cleanText(value, 160).toLowerCase()]),
      );
    } else if (!machine.labels) {
      machine.labels = {};
    }
    machine.lastHeartbeatAt = now;
    state.machines[machineId] = machine;
    const granted = dispatchQueue();
    void persist();
    return { machine, granted };
  }

  // An attempt may be admitted again under the same requestId after an
  // operator stop. A delayed cancellation must not touch the replacement.
  const cancelledTickets = new Map();
  function enqueue(entry, reason) {
    const queueTicket = randomUUID();
    state.queue.push({ ...entry, queueTicket, enqueuedAt: Date.now(), ...(reason ? { reason } : {}) });
    void persist();
    return { status: 'queued', queueTicket, position: queuePosition(entry.requestId),
      queueDepth: state.queue.length, ...(reason ? { reason } : {}) };
  }

  async function cancelQueued(request) {
    const { holderId, requestId, projectId, nodeId, queueTicket, clusterId } = request;
    const scope = { holderId, requestId, projectId, nodeId, queueTicket };
    const matches = row => Object.entries(scope).every(([key, value]) => row?.[key] === value);
    const unknown = { status: 'unknown' };
    if (clusterId !== config.clusterId || !Object.values(scope).every(v => typeof v === 'string' && v.trim())
      || !hasWriteAuthority() || draining || closing || !stateLoadedCleanly || stateClusterMismatch) return unknown;
    // Do not remove a granted lease here. A promotion racing this call must
    // first be reconciled by the Host and released via the regular lease API.
    const conflicts = row => row.requestId === requestId || row.queueTicket === queueTicket
      || (row.projectId === projectId && row.nodeId === nodeId);
    if (Object.values(state.leases).some(conflicts)) return unknown;
    const rows = state.queue.filter(conflicts);
    if (rows.length === 1 && matches(rows[0])) {
      state.queue.splice(state.queue.indexOf(rows[0]), 1);
      cancelledTickets.set(queueTicket, scope);
      if (cancelledTickets.size > 1024) cancelledTickets.delete(cancelledTickets.keys().next().value);
    } else if (rows.length || !matches(cancelledTickets.get(queueTicket))) {
      return unknown; // Absence is not an acknowledgement, even after a restart.
    }
    if (!await persist() || !hasWriteAuthority() || closing || draining
      || state.queue.some(conflicts) || Object.values(state.leases).some(conflicts)) return unknown;
    return { status: 'cancelled', clusterId, ...scope };
  }

  function acquire(request) {
    if (!stateLoadedCleanly || stateClusterMismatch) {
      return { status: 'error', error: 'coordinator-state-corrupt' };
    }
    if (!hasWriteAuthority()) {
      return { status: 'error', error: 'coordinator-lost-authority' };
    }
    if (request.allowedDeviceIds !== undefined && !validAllowedDeviceIds(request.allowedDeviceIds, request)) {
      return {status:'error', error:'invalid-device-allowlist'};
    }
    const existing = Object.values(state.leases).find((lease) => lease.requestId === request.requestId);
    const queued = state.queue.find((entry) => entry.requestId === request.requestId);
    const prior = existing ?? queued;
    if (prior && (prior.holderId !== request.holderId || (prior.projectId ?? null) !== (request.projectId ?? null)
      || (prior.nodeId ?? null) !== (request.nodeId ?? null))) return { status: 'error', error: 'request-owner-mismatch' };
    if (queued && JSON.stringify(queued.allowedDeviceIds) !== JSON.stringify(request.allowedDeviceIds)) {
      return {status:'error', error:'request-policy-changed'};
    }
    if (existing && request.allowedDeviceIds && !existing.deviceIds.every(id => request.allowedDeviceIds.includes(id))) {
      return {status:'error', error:'lease-policy-changed'};
    }
    if (existing) {
      if (Number.isFinite(existing.expiresAt) && existing.expiresAt <= Date.now()) {
        reapExpired();
      } else {
        return { status: 'granted', lease: existing };
      }
    }
    if (queued) {
      queued.queueTicket ??= randomUUID();
      const grantedNow = dispatchQueue();
      const hit = grantedNow.find((item) => item.entry.requestId === request.requestId);
      if (hit) {
        void persist();
        return { status: 'granted', lease: hit.lease };
      }
      queued.position = queuePosition(request.requestId);
      void persist();
      return { status: 'queued', queueTicket: queued.queueTicket, position: queued.position, queueDepth: state.queue.length };
    }
    const amount = Math.max(1, Number(request.amount) || 1);
    const machines = Math.max(1, Number(request.machines) || 1);
    const entryBase = {
      ...(request.allowedDeviceIds ? {allowedDeviceIds:[...request.allowedDeviceIds]} : {}),
      requestId: request.requestId,
      holderId: request.holderId,
      userId: request.userId,
      projectId: request.projectId,
      nodeId: request.nodeId,
      amount,
      machines,
      placement: request.placement === 'fleet' || machines > 1 ? 'fleet' : 'local',
      ttlMs: request.ttlMs ?? config.leaseTtlMs,
      priority: request.priority ?? config.priority ?? 0,
    };
    if (entryBase.placement === 'fleet') {
      if (machines > amount) throw new Error('machines cannot exceed amount (whole GPUs)');
      const constraints = sanitizeConstraints(request.constraints);
      if (constraints) entryBase.constraints = constraints;
      let planned = planFleetAllocation(amount, machines, constraints);
      if (!planned.allocation && Object.values(state.leases).some((l) => l && Number.isFinite(l.expiresAt) && l.expiresAt <= Date.now())) {
        reapExpired();
        planned = planFleetAllocation(amount, machines, constraints);
      }
      if (planned.allocation) {
        const lease = grant(entryBase, planned.allocation);
        void persist();
        return { status: 'granted', lease };
      }
      return enqueue(entryBase, planned.reason ?? 'waiting-for-fleet-capacity');
    }
    const machineId = request.machineId;
    if (!machineId) throw new Error('machineId is required for local placement');
    const localMachine = state.machines[machineId];
    if (!localMachine) {
      return enqueue({ ...entryBase, machineId }, 'machine-not-registered');
    }
    if (!online(localMachine)) {
      return enqueue({ ...entryBase, machineId }, 'machine-offline');
    }
    let devices = nextFreeDevices(state, machineId, amount, entryBase.allowedDeviceIds);
    if (!devices && Object.values(state.leases).some((l) => l && l.machineId === machineId && Number.isFinite(l.expiresAt) && l.expiresAt <= Date.now())) {
      reapExpired();
      devices = nextFreeDevices(state, machineId, amount, entryBase.allowedDeviceIds);
    }
    if (devices) {
      const lease = grant({ ...entryBase, machineId }, [{ machineId, deviceIds: devices }]);
      void persist();
      return { status: 'granted', lease };
    }
    return enqueue({ ...entryBase, machineId });
  }

  function renew(request) {
    if (!stateLoadedCleanly || stateClusterMismatch) {
      return { status: 'error', error: 'coordinator-state-corrupt' };
    }
    if (!hasWriteAuthority()) {
      return { status: 'error', error: 'coordinator-lost-authority' };
    }
    const lease = state.leases[request.leaseId];
    if (!lease || lease.holderId !== request.holderId) return { status: 'lost', reason: 'lease-not-found' };
    if (Number.isFinite(lease.expiresAt) && lease.expiresAt <= Date.now()) {
      reapExpired();
      return { status: 'lost', reason: 'lease-expired' };
    }
    lease.renewedAt = Date.now();
    lease.expiresAt = Date.now() + (request.ttlMs ?? config.leaseTtlMs);
    void persist();
    return { status: 'renewed', lease };
  }

  function accountUsage(lease) {
    const key = `${lease.userId ?? 'default'}|${lease.projectId ?? 'none'}`;
    const entry = state.usage[key] ?? {
      userId: lease.userId ?? 'default',
      projectId: lease.projectId ?? null,
      gpuSeconds: 0,
      leases: 0,
    };
    entry.gpuSeconds += Math.max(0, (Date.now() - lease.grantedAt) / 1000) * (lease.deviceIds?.length ?? 1);
    entry.leases += 1;
    state.usage[key] = entry;
  }

  function release(request) {
    if (!stateLoadedCleanly || stateClusterMismatch) {
      return { status: 'error', error: 'coordinator-state-corrupt' };
    }
    if (!hasWriteAuthority()) {
      return { status: 'error', error: 'coordinator-lost-authority' };
    }
    const lease = state.leases[request.leaseId];
    if (!lease) return { status: 'released', already: true };
    if (request.holderId && lease.holderId !== request.holderId) {
      return { status: 'error', error: 'lease-holder-mismatch' };
    }
    accountUsage(lease);
    delete state.leases[request.leaseId];
    const granted = dispatchQueue();
    void persist();
    return { status: 'released', granted: granted.length };
  }

  function reapExpired() {
    if (!hasWriteAuthority() || closing) return { expired: false, granted: 0 };
    const now = Date.now();
    let changed = false;
    for (const [leaseId, lease] of Object.entries(state.leases)) {
      if (!lease || typeof lease !== 'object') continue;
      if (lease.expiresAt > now) continue;
      accountUsage(lease);
      delete state.leases[leaseId];
      changed = true;
    }
    const granted = dispatchQueue();
    if (changed || granted.length > 0) void persist();
    return { expired: changed, granted: granted.length };
  }

  /** Drop offline machines that no active lease still references. */
  function pruneOfflineMachines() {
    if (!hasWriteAuthority() || closing) return;
    const heldMachines = new Set();
    for (const lease of Object.values(state.leases)) {
      if (!lease || typeof lease !== 'object') continue;
      if (lease.machineId) heldMachines.add(lease.machineId);
      for (const group of lease.machines ?? []) {
        if (group?.machineId) heldMachines.add(group.machineId);
      }
    }
    let changed = false;
    for (const [machineId, machine] of Object.entries(state.machines)) {
      if (!machine || typeof machine !== 'object') continue;
      if (online(machine) || heldMachines.has(machineId)) continue;
      delete state.machines[machineId];
      changed = true;
    }
    if (changed) void persist();
  }

  function status() {
    if (hasWriteAuthority() && !closing) pruneOfflineMachines();
    const leasedDevices = new Set();
    for (const lease of Object.values(state.leases)) {
      for (const deviceId of leaseDeviceIdsOf(lease)) leasedDevices.add(deviceId);
    }
    const machines = Object.values(state.machines).map((machine) => ({
      machineId: machine.machineId,
      devices: Array.isArray(machine.devices) ? machine.devices : [],
      labels: machine.labels ?? {},
      instances: activeInstances(machine),
      online: online(machine),
      lastHeartbeatAt: machine.lastHeartbeatAt,
    }));
    const total = machines.reduce((sum, machine) => sum + machine.devices.length, 0);
    const used = leasedDevices.size;
    const byMachine = {};
    for (const machine of machines) {
      const machineUsed = machine.devices.filter((device) => leasedDevices.has(device.id)).length;
      byMachine[machine.machineId] = {
        total: machine.devices.length,
        used: machineUsed,
        free: machine.devices.length - machineUsed,
        online: machine.online,
      };
    }
    const queue = queueOrder().map((entry, index) => ({
      ...entry,
      position: index + 1,
      waitedMs: Date.now() - (entry.enqueuedAt ?? Date.now()),
    }));
    return {
      coordinator: true,
      deviceSelection: true,
      draining: Boolean(draining),
      clusterId: config.clusterId,
      coordinatorId,
      url: `http://${config.listen.host}:${config.listen.port}`,
      machines,
      pools: { gpu: { total, used, free: total - used, byMachine } },
      leases: Object.values(state.leases),
      queue,
      usage: Object.values(state.usage),
      updatedAt: Date.now(),
    };
  }

  function startServer() {
    const server = createServer(async (request, response) => {
      const send = (statusCode, payload) => {
        response.writeHead(statusCode, { 'content-type': 'application/json' });
        response.end(JSON.stringify(payload));
      };
      try {
        const url = new URL(request.url ?? '/', 'http://localhost');
        if (url.pathname === '/health') {
          return send(200, {
            ok: true,
            coordinator: true,
            clusterId: config.clusterId,
            coordinatorId,
            url: `http://${config.listen.host}:${config.listen.port}`,
          });
        }
        if (config.dashboard && (url.pathname === '/' || url.pathname === '/dashboard')) {
          response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          response.end(renderDashboardHtml({ clusterId: config.clusterId, coordinatorId, url: `http://${config.listen.host}:${config.listen.port}` }));
          return undefined;
        }
        const auth = request.headers.authorization ?? '';
        if (!config.token || auth !== `Bearer ${config.token}`) {
          return send(401, { ok: false, error: { code: 'unauthorized' } });
        }
        if (!stateLoadedCleanly || stateClusterMismatch) {
          return send(503, { ok: false, error: { code: 'coordinator-state-corrupt', message: stateLoadError ?? 'cluster state failed validation' } });
        }
        if (request.method === 'GET' && url.pathname === '/v1/status') {
          return send(200, { ok: true, data: status() });
        }
        if (request.method === 'POST') {
          if (closing || closed) {
            return send(503, { ok: false, error: { code: 'coordinator-draining', message: 'coordinator is shutting down' } });
          }
          if (!hasWriteAuthority()) {
            return send(503, { ok: false, error: { code: 'coordinator-lost-authority', message: 'coordinator lost write authority' } });
          }
          if (url.pathname === '/v1/acquire' && draining) {
            return send(503, { ok: false, error: { code: 'coordinator-draining', message: 'coordinator is reconfiguring' } });
          }
          const chunks = [];
          let size = 0;
          for await (const chunk of request) {
            size += chunk.length;
            if (size > MAX_BODY) return send(413, { ok: false, error: { code: 'body-too-large' } });
            chunks.push(chunk);
          }
          let body = {};
          if (chunks.length > 0) {
            try {
              body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch (fault) {
              reportFault('cluster/coordinator.server:1041', fault);
              return send(400, { ok: false, error: { code: 'invalid-json' } });
            }
          }
          if (clusterMismatch(body)) {
            return send(409, {
              ok: false,
              error: { code: 'cluster-mismatch', expected: config.clusterId, got: body.clusterId },
            });
          }
          if (closing || closed) {
            return send(503, { ok: false, error: { code: 'coordinator-draining', message: 'coordinator is shutting down' } });
          }
          if (!hasWriteAuthority()) {
            return send(503, { ok: false, error: { code: 'coordinator-lost-authority', message: 'coordinator lost write authority' } });
          }
          if (url.pathname === '/v1/register') {
            return send(200, {
              ok: true,
              data: { ...register(body), clusterId: config.clusterId, coordinatorId },
            });
          }
          if (url.pathname === '/v1/acquire') {
            if (draining) {
              return send(503, { ok: false, error: { code: 'coordinator-draining', message: 'coordinator is reconfiguring' } });
            }
            return send(200, { ok: true, data: acquire(body) });
          }
          if (url.pathname === '/v1/cancel-queued') {
            return send(200, { ok: true, data: await cancelQueued(body) });
          }
          if (url.pathname === '/v1/renew') {
            return send(200, { ok: true, data: renew(body) });
          }
          if (url.pathname === '/v1/release') {
            return send(200, { ok: true, data: release(body) });
          }
        }
        return send(404, { ok: false, error: { code: 'not-found' } });
      } catch (error) {
        const statusCode = Number.isInteger(error?.status) ? error.status : 500;
        const code = typeof error?.code === 'string' && error.code ? error.code : 'coordinator-error';
        return send(statusCode, { ok: false, error: { code, message: error instanceof Error ? error.message : String(error) } });
      }
    });
    return new Promise((resolve) => {
      server.once('error', (error) => resolve({ ok: false, error }));
      server.listen(config.listen.port, config.listen.host, () => resolve({ ok: true, server }));
    });
  }

  let reaperTimer = null;
  let httpServer = null;
  return {
    config,
    coordinatorId,
    lockOwnerId,
    async start() {
      return runLifecycle(async () => {
        if (closed || closing) {
          return { ok: false, error: 'coordinator-closed' };
        }
        const url = `http://${config.listen.host}:${config.listen.port}`;
        if (serving && httpServer) {
          if (hasWriteAuthority()) {
            return { ok: true, url, alreadyRunning: true };
          }
          return { ok: false, error: 'coordinator-lost-authority' };
        }
        // Always reset load flags & in-memory state before loading under the
        // new lock so a retry after an earlier failed start never reuses a
        // stale snapshot.
        state.machines = {};
        state.leases = {};
        state.queue = [];
        state.usage = {};
        state.clusterId = config.clusterId;
        state.coordinatorId = coordinatorId;
        stateAttemptedLoad = false;
        stateLoadedCleanly = true;
        stateLoadError = null;
        stateClusterMismatch = false;
        stateLockConflict = false;
        ready = false;

        const lock = await acquireStateLock(url);
        if (!lock.ok) {
          stateLockConflict = true;
          return { ok: false, error: lock.error };
        }
        await load();
        if (!stateLoadedCleanly) {
          await releaseStateLock();
          return { ok: false, error: `corrupt-cluster-state (${stateLoadError ?? 'invalid state file'})` };
        }
        if (stateClusterMismatch || (state.clusterId && state.clusterId !== config.clusterId)) {
          await releaseStateLock();
          return { ok: false, error: `state-cluster-mismatch (state=${state.clusterId}, config=${config.clusterId})` };
        }
        state.clusterId = config.clusterId;
        state.coordinatorId = coordinatorId;

        const result = await startServer();
        if (!result.ok) {
          await releaseStateLock();
          return { ok: false, error: result.error?.message ?? 'listen failed' };
        }
        httpServer = result.server;
        ready = true;
        serving = true;
        reaperTimer = setInterval(() => reapExpired(), 2000);
        reaperTimer.unref?.();
        return { ok: true, url };
      });
    },
    status,
    persist,
    /** Pure read-only occupancy snapshot: never reaps, dispatches, or writes disk. */
    externalOccupancy(selfHolderId = null) {
      const now = Date.now();
      const allLeases = Object.values(state.leases).filter(
        (lease) => !(Number.isFinite(lease?.expiresAt) && lease.expiresAt <= now),
      );
      const externalLeases = selfHolderId
        ? allLeases.filter((lease) => lease.holderId !== selfHolderId)
        : allLeases;
      const allQueue = [...state.queue];
      const externalQueue = selfHolderId
        ? allQueue.filter((item) => item.holderId !== selfHolderId)
        : allQueue;
      return {
        allLeases,
        externalLeases,
        allQueue,
        externalQueue,
        totalLeases: allLeases.length,
        totalQueue: allQueue.length,
      };
    },
    beginShutdownDrain() {
      draining = true;
    },
    cancelShutdownDrain() {
      draining = false;
    },
    get hasWriteAuthority() {
      return hasWriteAuthority();
    },
    get stateAttemptedLoad() {
      return stateAttemptedLoad;
    },
    get stateLoadedCleanly() {
      return stateLoadedCleanly;
    },
    get stateClusterMismatch() {
      return stateClusterMismatch;
    },
    get stateLockConflict() {
      return stateLockConflict;
    },
    async close() {
      return runLifecycle(async () => {
        draining = true;
        closing = true;
        if (reaperTimer) clearInterval(reaperTimer);
        reaperTimer = null;
        if (httpServer) {
          const srv = httpServer;
          httpServer = null;
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, 250);
            timer.unref?.();
            try {
              srv.close(() => { clearTimeout(timer); resolve(); });
              srv.closeIdleConnections?.();
            } catch (fault) {
              reportFault('cluster/coordinator.createCoordinator:1214', fault);
              clearTimeout(timer);
              resolve();
            }
          });
        }
        if (hasWriteAuthority()) {
          await saveChain.catch(fault => reportFault('cluster/coordinator.createCoordinator:1221', fault));
        }
        closed = true;
        serving = false;
        ready = false;
        await releaseStateLock();
      });
    },
  };
}
