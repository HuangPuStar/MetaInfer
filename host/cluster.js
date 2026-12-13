/**
 * Lightweight multi-instance GPU cluster coordinator (V3).
 *
 * One DSH instance can act as the coordinator (`role:'coordinator'` or `'both'`)
 * and owns the authoritative whole-GPU lease ledger. Every other instance
 * (`role:'client'`) registers its machine inventory and asks the coordinator for
 * whole-GPU leases before starting a GPU-needing node. No k8s/slurm: plain HTTP +
 * JSON state. GPUs are machine-affine (a lease is granted from the requesting
 * instance's machine), which keeps execution local and the design lightweight.
 */
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { link as fsLink, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LabError } from './git-engine.js';
import {
  activeProcessStateLocks,
  canonicalLockKey,
  inspectStateFileForIdleProof,
  isPlainObject,
  leaseDeviceIdsOf,
  nextFreeDevices,
  pidAliveSync,
  validateCoordinatorStateShape,
} from './cluster/state-validation.js';
import {
  cleanText,
  detectDevices,
  fleetWarnings,
  hySmiDevices,
  isConfirmedCoordinatorRelease,
  isEquivalentLocalCoordinatorUrl,
  loadClusterConfig,
  normalizeClusterConfig,
  normalizeFleetConfig,
} from './cluster/devices.js';
import { renderDashboardHtml } from './cluster/dashboard-html.js';

export {
  detectDevices,
  fleetWarnings,
  loadClusterConfig,
  normalizeClusterConfig,
  normalizeFleetConfig,
};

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
    lifecycleQueue = next.catch(() => {});
    return next;
  }

  function diskLockMatchesSelf() {
    if (!lockFile) return true;
    try {
      const raw = JSON.parse(readFileSync(lockFile, 'utf8'));
      return isPlainObject(raw) && raw.pid === process.pid && raw.lockOwnerId === lockOwnerId;
    } catch {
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
      } catch {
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
      await unlink(tmpPath).catch(() => {});
    }
  }

  async function atomicReplaceFile(targetPath, payload) {
    const tmpPath = `${targetPath}.${process.pid}.${lockOwnerId}.tmp`;
    await writeFile(tmpPath, payload, 'utf8');
    try {
      await rename(tmpPath, targetPath);
    } catch (error) {
      await unlink(tmpPath).catch(() => {});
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
    const lockPayload = JSON.stringify({ pid: process.pid, lockOwnerId, coordinatorId, url, at: Date.now() });
    const reclaimFile = `${lockFile}.reclaim`;
    try {
      // On Linux, acquire a kernel-enforced abstract Unix domain socket mutex
      // BEFORE touching `lockFile` or `.reclaim`. The kernel guarantees strict
      // cross-process mutual exclusion and auto-releases on crash/SIGKILL,
      // eliminating all path-based stale-lock unlink TOCTOU races.
      const sockRes = await acquireAbstractSocket(abstractLockName);
      if (!sockRes.ok) {
        let meta = null;
        try { meta = JSON.parse(await readFile(lockFile, 'utf8')); } catch { /* best-effort */ }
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
          } catch {
            await rollbackAll();
            return { ok: false, error: 'coordinator-already-running (unreadable lock file)' };
          }
          if (!isPlainObject(raw)) {
            await rollbackAll();
            return { ok: false, error: 'coordinator-already-running (invalid lock file)' };
          }
          const deadForeignPid = Number.isInteger(raw.pid) && raw.pid > 0 && raw.pid !== process.pid && !pidAlive(raw.pid);
          if (!deadForeignPid) {
            await rollbackAll();
            return { ok: false, error: `coordinator-already-running (pid ${raw.pid ?? 'unknown'}, url ${raw.url ?? 'unknown'})` };
          }
          // Safe to replace dead-PID lock atomically via rename (zero unlink window on lockFile);
          // also clean any leftover dead-PID legacy `.reclaim` file while holding the kernel mutex.
          try {
            const oldReclaim = JSON.parse(await readFile(reclaimFile, 'utf8'));
            if (isPlainObject(oldReclaim) && Number.isInteger(oldReclaim.pid) && oldReclaim.pid > 0
              && oldReclaim.pid !== process.pid && !pidAlive(oldReclaim.pid)) {
              await unlink(reclaimFile).catch(() => {});
            }
          } catch {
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
        } catch {
          await rollbackAll();
          return { ok: false, error: 'coordinator-already-running (unreadable lock file)' };
        }
        if (!isPlainObject(raw)) {
          await rollbackAll();
          return { ok: false, error: 'coordinator-already-running (invalid lock file)' };
        }
        const deadForeignPid = Number.isInteger(raw.pid) && raw.pid > 0 && raw.pid !== process.pid && !pidAlive(raw.pid);
        if (!deadForeignPid) {
          await rollbackAll();
          return { ok: false, error: `coordinator-already-running (pid ${raw.pid ?? 'unknown'}, url ${raw.url ?? 'unknown'})` };
        }
        const reclaimPayload = JSON.stringify({ pid: process.pid, lockOwnerId, at: Date.now() });
        const reclaim = await tryCreateFileAtomically(reclaimFile, reclaimPayload);
        if (!reclaim.ok) {
          await new Promise((r) => setTimeout(r, 20));
          continue;
        }
        try {
          const checkText = await readFile(lockFile, 'utf8').catch((e) => (e?.code === 'ENOENT' ? null : undefined));
          if (checkText === null) continue;
          if (checkText === rawText) {
            await unlink(lockFile).catch(() => {});
          }
        } finally {
          await unlink(reclaimFile).catch(() => {});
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
      } catch {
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
    if (!stateFile || !hasWriteAuthority()) return saveChain;
    const payload = JSON.stringify(state, null, 2);
    saveChain = saveChain
      .then(async () => {
        if (!hasWriteAuthority()) return;
        await mkdir(path.dirname(stateFile), { recursive: true });
        const tmp = `${stateFile}.${process.pid}.${lockOwnerId}.tmp`;
        await writeFile(tmp, payload, 'utf8');
        if (!hasWriteAuthority()) {
          await unlink(tmp).catch(() => {});
          return;
        }
        await rename(tmp, stateFile);
      })
      .catch(() => {});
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

  function freeDevicesFor(machine, stateSnapshot, gpuModels = []) {
    const leased = new Set();
    for (const lease of Object.values(stateSnapshot.leases)) {
      for (const deviceId of leaseDeviceIdsOf(lease)) leased.add(deviceId);
    }
    return (machine.devices ?? []).filter((device) => {
      if (leased.has(device.id)) return false;
      if (gpuModels.length === 0) return true;
      const model = String(device.model ?? '').toLowerCase();
      return gpuModels.some((pattern) => model.includes(pattern));
    });
  }

  function labelsMatch(machineLabels, required) {
    if (!required || Object.keys(required).length === 0) return true;
    const labels = machineLabels ?? {};
    return Object.entries(required).every(([key, values]) =>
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
      if (Object.keys(require?.excludeMachineLabels ?? {}).length > 0 && labelsMatch(machine.labels, require.excludeMachineLabels)) {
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
      const devices = nextFreeDevices(state, entry.machineId, entry.amount ?? 1);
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
    if (Array.isArray(devices)) machine.devices = devices;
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

  function acquire(request) {
    if (!stateLoadedCleanly || stateClusterMismatch) {
      return { status: 'error', error: 'coordinator-state-corrupt' };
    }
    if (!hasWriteAuthority()) {
      return { status: 'error', error: 'coordinator-lost-authority' };
    }
    const existing = Object.values(state.leases).find((lease) => lease.requestId === request.requestId);
    if (existing) return { status: 'granted', lease: existing };
    const queued = state.queue.find((entry) => entry.requestId === request.requestId);
    if (queued) {
      const grantedNow = dispatchQueue();
      const hit = grantedNow.find((item) => item.entry.requestId === request.requestId);
      if (hit) {
        void persist();
        return { status: 'granted', lease: hit.lease };
      }
      queued.position = queuePosition(request.requestId);
      void persist();
      return { status: 'queued', position: queued.position, queueDepth: state.queue.length };
    }
    const amount = Math.max(1, Number(request.amount) || 1);
    const machines = Math.max(1, Number(request.machines) || 1);
    const entryBase = {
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
      const planned = planFleetAllocation(amount, machines, constraints);
      if (planned.allocation) {
        const lease = grant(entryBase, planned.allocation);
        void persist();
        return { status: 'granted', lease };
      }
      state.queue.push({ ...entryBase, enqueuedAt: Date.now(), reason: planned.reason ?? 'waiting-for-fleet-capacity' });
      void persist();
      return {
        status: 'queued',
        position: queuePosition(request.requestId),
        queueDepth: state.queue.length,
        reason: planned.reason ?? 'waiting-for-fleet-capacity',
      };
    }
    const machineId = request.machineId;
    if (!machineId) throw new Error('machineId is required for local placement');
    if (!state.machines[machineId]) {
      return { status: 'queued', position: null, reason: 'machine-not-registered' };
    }
    const devices = nextFreeDevices(state, machineId, amount);
    if (devices) {
      const lease = grant({ ...entryBase, machineId }, [{ machineId, deviceIds: devices }]);
      void persist();
      return { status: 'granted', lease };
    }
    state.queue.push({ ...entryBase, machineId, enqueuedAt: Date.now() });
    void persist();
    return { status: 'queued', position: queuePosition(request.requestId), queueDepth: state.queue.length };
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
            } catch {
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
          if (url.pathname === '/v1/renew') {
            return send(200, { ok: true, data: renew(body) });
          }
          if (url.pathname === '/v1/release') {
            return send(200, { ok: true, data: release(body) });
          }
        }
        return send(404, { ok: false, error: { code: 'not-found' } });
      } catch (error) {
        return send(500, { ok: false, error: { code: 'coordinator-error', message: error instanceof Error ? error.message : String(error) } });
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
            } catch {
              clearTimeout(timer);
              resolve();
            }
          });
        }
        if (hasWriteAuthority()) {
          await saveChain.catch(() => {});
        }
        closed = true;
        serving = false;
        ready = false;
        await releaseStateLock();
      });
    },
  };
}

/** HTTP client + self-inventory manager used by the lab runtime. */
export function createClusterManager({ ctx, config, logger }) {
  const managerId = randomUUID();
  const enabled = config.enabled === true;
  const mode = !enabled
    ? 'local'
    : (config.role === 'coordinator' ? 'coordinator' : config.role === 'client' ? 'client' : 'both');
  const machineId = config.machineId ?? `machine-${process.pid}`;
  const instanceId = config.instanceId ?? `dsh-${process.pid}-${randomUUID().slice(0, 6)}`;
  let stopped = false;
  let everAttemptedAcquire = false;
  const selfHosts = new Set([os.hostname().toLowerCase()]);
  try {
    for (const addresses of Object.values(os.networkInterfaces())) {
      for (const address of addresses ?? []) selfHosts.add(String(address.address ?? '').toLowerCase());
    }
  } catch {
    // Best-effort identity detection; a missing interface list must not stop the cluster.
  }
  const isSelfHost = (host) => selfHosts.has(String(host ?? '').trim().toLowerCase());
  const listenUrl = `http://${config.listen.host}:${config.listen.port}`;
  const coordinatorUrl = config.url ?? listenUrl;
  let coordinator = null;
  let server = null;
  let heartbeatTimer = null;
  let devices = [];
  let heartbeatAt = 0;
  let connected = false;
  let lastError = config.configError ?? null;
  let statusCache = null;
  let blocked = false;
  const fleetConfig = config.fleet ?? normalizeFleetConfig(null);
  const fleetInventory = new Map(); // machineId -> [{id, localId, model, memoryMiB}]
  const fleetErrors = new Map(); // machineId -> string
  let claimConflict = null;
  let claimWrittenBySelf = false;
  const claimDir = config.claimDir ?? path.join(
    process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'),
    'metainfer-research-lab',
  );
  const claimFile = path.join(claimDir, `machine-claim-${machineId}.json`);

  function pidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  async function readClaim() {
    try {
      return JSON.parse(await readFile(claimFile, 'utf8'));
    } catch {
      return null;
    }
  }

  async function detectClaimConflict() {
    const claim = await readClaim();
    if (!claim) return null;
    if (claim.coordinatorUrl === coordinatorUrl) return null;
    if (claim.pid === process.pid) return null;
    if (Date.now() - (claim.at ?? 0) > 120_000) return null;
    if (!pidAlive(claim.pid)) return null;
    return claim;
  }

  async function writeClaim() {
    if (stopped || blocked || embeddedCoordinatorUnavailable()) return;
    const tmpClaim = `${claimFile}.${process.pid}.${managerId}.tmp`;
    try {
      await mkdir(claimDir, { recursive: true });
      await writeFile(
        tmpClaim,
        JSON.stringify({
          machineId,
          instanceId,
          managerId,
          pid: process.pid,
          coordinatorUrl,
          clusterId: config.clusterId,
          at: Date.now(),
        }),
        'utf8',
      );
      if (stopped || blocked || embeddedCoordinatorUnavailable()) {
        await unlink(tmpClaim).catch(() => {});
        return;
      }
      await rename(tmpClaim, claimFile);
      claimWrittenBySelf = true;
    } catch {
      await unlink(tmpClaim).catch(() => {});
      // claim file is advisory; do not block the cluster on it
    }
  }

  async function removeOwnClaim() {
    if (!claimWrittenBySelf) return;
    const claim = await readClaim();
    if (claim?.pid === process.pid && claim?.instanceId === instanceId && claim?.managerId === managerId) {
      try {
        await unlink(claimFile);
      } catch {
        // ignore
      }
    }
    claimWrittenBySelf = false;
  }

  async function http(pathname, payload, { method = 'POST' } = {}) {
    const response = await fetch(`${coordinatorUrl}${pathname}`, {
      method,
      headers: {
        authorization: `Bearer ${config.token}`,
        'content-type': 'application/json',
      },
      ...(method === 'POST' ? { body: JSON.stringify(payload ?? {}) } : {}),
      signal: AbortSignal.timeout(config.requestTimeoutMs),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || !body?.ok) {
      const code = body?.error?.code ?? `http-${response.status}`;
      const err = new Error(code);
      err.code = code;
      err.httpStatus = response.status;
      throw err;
    }
    return body.data;
  }

  function sshArgs(machine, remoteCommand) {
    const args = [];
    const ssh = machine.ssh ?? {};
    if (ssh.port) args.push('-p', String(ssh.port));
    if (ssh.keyPath) args.push('-i', ssh.keyPath);
    for (const option of ssh.options ?? []) args.push(option);
    args.push(`${ssh.user || 'root'}@${ssh.host}`, remoteCommand);
    return args;
  }

  function sshExec(machine, remoteCommand) {
    return new Promise((resolve, reject) => {
      const command = machine.ssh?.command || 'ssh';
      // Run through a login shell: GPU vendor tools such as hy-smi often
      // live in /opt/hyhal/bin, which is only on the login PATH.
      const loginCommand = `bash -lc ${shQuote(remoteCommand)}`;
      execFile(
        command,
        sshArgs(machine, loginCommand),
        { timeout: 20_000, maxBuffer: 4 * 1024 * 1024 },
        (error, stdout, stderr) => {
          if (error) {
            reject(new Error(`${machine.machineId}: ${stderr?.trim() || error.message}`));
            return;
          }
          resolve(String(stdout ?? ''));
        },
      );
    });
  }

  function shQuote(value) {
    return `'${String(value).replace(/'/g, `'\\''`)}'`;
  }

  /** Build a hy-smi command that runs on the fleet host or inside its container. */
  function fleetHySmiCommand(machine, args) {
    const container = machine.container ?? {};
    const command = ['hy-smi', ...args].join(' ');
    if (container.runtime === 'docker' || container.runtime === 'podman') {
      if (!container.name) throw new Error(`${machine.machineId}: container.name is required`);
      return `${container.runtime} exec ${shQuote(container.name)} ${command}`;
    }
    if (container.runtime === 'apptainer') {
      if (!container.name) throw new Error(`${machine.machineId}: container.name is required`);
      return `apptainer exec ${shQuote(container.name)} ${command}`;
    }
    return command;
  }

  async function discoverFleetDevices(machine) {
    if (Array.isArray(machine.devices) && machine.devices.length > 0) {
      return machine.devices.map((device, index) => ({
        id: `${machine.machineId}:${device.id ?? index}`,
        localId: device.localId ?? device.id ?? String(index),
        model: device.model ?? 'GPU',
        memoryMiB: device.memoryMiB ?? 0,
      }));
    }
    let nvidia = '';
    try {
      nvidia = await sshExec(
        machine,
        'nvidia-smi --query-gpu=index,uuid,name,memory.total --format=csv,noheader,nounits',
      );
    } catch {
      // No NVIDIA driver; try Hygon hy-smi below.
    }
    const nvidiaDevices = String(nvidia)
      .split('\n')
      .map((line) => line.split(',').map((part) => part.trim()))
      .filter((parts) => parts.length >= 4)
      .map(([index, uuid, name, memory]) => ({
        id: `${machine.machineId}:${uuid || index}`,
        localId: index,
        model: name || 'GPU',
        memoryMiB: Number(memory) || 0,
      }));
    if (nvidiaDevices.length > 0) return nvidiaDevices;

    const [product, memory, ids] = await Promise.all([
      sshExec(machine, fleetHySmiCommand(machine, ['--showproductname'])).catch(() => ''),
      sshExec(machine, fleetHySmiCommand(machine, ['--showmemavailable'])).catch(() => ''),
      sshExec(machine, fleetHySmiCommand(machine, ['--showid'])).catch(() => ''),
    ]);
    const hygonDevices = hySmiDevices(product, memory, ids);
    if (hygonDevices.length === 0) {
      throw new Error(`${machine.machineId}: no GPU detected through nvidia-smi or hy-smi`);
    }
    return hygonDevices.map((device) => ({
      id: `${machine.machineId}:${device.index}`,
      localId: String(device.index),
      model: device.model,
      memoryMiB: device.memoryMiB,
    }));
  }

  async function registerFleetMachines() {
    if (fleetConfig.enabled !== true || fleetConfig.machines.length === 0) return;
    for (const machine of fleetConfig.machines) {
      if (isSelfHost(machine.ssh.host) && devices.length > 0) {
        fleetErrors.set(machine.machineId, 'self host: local devices are already registered; remove it from fleet or use local placement');
        fleetInventory.delete(machine.machineId);
        continue;
      }
      try {
        let devices = fleetInventory.get(machine.machineId);
        if (!devices || devices.length === 0) {
          devices = await discoverFleetDevices(machine);
          fleetInventory.set(machine.machineId, devices);
        }
        await http('/v1/register', {
          instanceId: `${instanceId}:fleet`,
          machineId: machine.machineId,
          userId: config.userId,
          clusterId: config.clusterId,
          labels: machine.labels ?? {},
          devices,
        });
        fleetErrors.delete(machine.machineId);
      } catch (error) {
        fleetErrors.set(machine.machineId, error instanceof Error ? error.message : String(error));
        fleetInventory.delete(machine.machineId);
      }
    }
    heartbeatAt = Date.now();
  }

  function fleetSummary() {
    return {
      enabled: fleetConfig.enabled,
      placementMode: fleetConfig.placementMode,
      machines: fleetConfig.machines.map((machine) => ({
        machineId: machine.machineId,
        sshHost: machine.ssh.host,
        sshUser: machine.ssh.user,
        labels: machine.labels ?? {},
        container: machine.container,
        devices: (fleetInventory.get(machine.machineId) ?? []).map((device) => ({
          id: device.id,
          model: device.model,
          localId: device.localId,
        })),
        error: fleetErrors.get(machine.machineId) ?? null,
      })),
    };
  }

  function getFleetMachines() {
    return fleetConfig.machines;
  }

  async function registerSelf() {
    const result = await http('/v1/register', {
      instanceId,
      machineId,
      userId: config.userId,
      clusterId: config.clusterId,
      devices,
    });
    await writeClaim();
    heartbeatAt = Date.now();
    connected = true;
    lastError = null;
    return result;
  }

  const isEmbeddedMode = mode === 'coordinator' || mode === 'both';

  function embeddedCoordinatorUnavailable() {
    return enabled && isEmbeddedMode && (blocked || stopped || server?.ok !== true || coordinator?.hasWriteAuthority !== true);
  }

  function isBlocked() {
    return Boolean(blocked || embeddedCoordinatorUnavailable());
  }

  function blockReason() {
    if (!isBlocked()) return null;
    return lastError ?? (stopped ? 'coordinator-stopped' : 'coordinator-unavailable');
  }

  async function refreshStatus() {
    if (!enabled) return getStatus();
    if (blocked || embeddedCoordinatorUnavailable()) {
      throw new Error(blockReason() ?? 'coordinator-unavailable');
    }
    statusCache = await http('/v1/status', null, { method: 'GET' });
    heartbeatAt = Date.now();
    connected = true;
    lastError = null;
    return statusCache;
  }

  async function beat() {
    try {
      await registerSelf();
      await registerFleetMachines();
      await refreshStatus();
    } catch (error) {
      connected = false;
      lastError = error instanceof Error ? error.message : String(error);
    }
  }

  async function start() {
    if (!enabled) return { enabled: false, mode: 'local' };
    devices = await detectDevices(config, machineId);
    claimConflict = await detectClaimConflict();
    if (claimConflict && config.allowMultipleCoordinators !== true) {
      blocked = true;
      lastError = `machine-claimed-by-other-coordinator (${claimConflict.coordinatorUrl}, pid ${claimConflict.pid})`;
      logger?.warn?.(`metainfer-cluster: ${lastError}`);
      return { enabled: true, mode, machineId, instanceId, blocked: true, error: lastError };
    }
    if (isEmbeddedMode) {
      coordinator = createCoordinator({ config, stateFile: config.stateFile });
      const started = await coordinator.start();
      if (!started.ok) {
        const stateOrLockFailed = coordinator.stateLoadedCleanly !== true
          || coordinator.stateClusterMismatch === true
          || coordinator.stateLockConflict === true;
        lastError = stateOrLockFailed ? started.error : `coordinator listen failed: ${started.error}`;
        logger?.warn?.(`metainfer-cluster: ${lastError}`);
        blocked = true;
        connected = false;
        server = null;
        return { enabled: true, mode, machineId, instanceId, blocked: true, error: lastError };
      } else {
        server = started;
        logger?.info?.(`metainfer-cluster: coordinator listening on ${started.url}`);
      }
    }
    if (mode === 'client' || mode === 'both' || (mode === 'coordinator' && fleetConfig.enabled)) {
      await beat();
      heartbeatTimer = setInterval(() => beat(), config.heartbeatMs);
      heartbeatTimer.unref?.();
    }
    return { enabled: true, mode, machineId, instanceId };
  }

  async function acquire({ requestId, projectId, nodeId, amount, machines, placement, constraints, ttlMs, priority }) {
    if (!enabled) return markClusterNoExternalEffect({ status: 'granted', lease: null });
    if (blocked || embeddedCoordinatorUnavailable()) {
      const err = new Error(blockReason() ?? 'machine-claimed-by-other-coordinator');
      err.code = 'cluster-blocked';
      markClusterNoExternalEffect(err);
      throw err;
    }
    everAttemptedAcquire = true;
    try {
      const result = await http('/v1/acquire', {
        requestId,
        holderId: instanceId,
        userId: config.userId,
        clusterId: config.clusterId,
        machineId,
        projectId,
        nodeId,
        amount,
        machines: machines ?? 1,
        placement: placement ?? 'local',
        constraints: constraints ?? null,
        ttlMs: ttlMs ?? config.leaseTtlMs,
        priority: priority ?? config.priority,
      });
      if (result.status === 'granted') void refreshStatus().catch(() => {});
      return result;
    } catch (error) {
      connected = false;
      lastError = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  async function renew(leaseId, ttlMs) {
    if (!enabled) return { status: 'renewed', lease: null };
    if (stopped && isEmbeddedMode) return { status: 'lost', reason: 'coordinator-stopped' };
    if (blocked || embeddedCoordinatorUnavailable()) {
      return { status: 'lost', reason: blockReason() ?? 'coordinator-unavailable' };
    }
    return http('/v1/renew', { leaseId, holderId: instanceId, clusterId: config.clusterId, ttlMs: ttlMs ?? config.leaseTtlMs });
  }

  async function release(leaseId) {
    if (!leaseId) return { status: 'released', already: true };
    if (!enabled) return { status: 'disabled', reason: 'cluster-disabled' };
    if (stopped && isEmbeddedMode) return { status: 'error', error: 'coordinator-stopped' };
    if (blocked || embeddedCoordinatorUnavailable()) {
      return { status: 'error', error: blockReason() ?? 'coordinator-unavailable' };
    }
    return http('/v1/release', { leaseId, holderId: instanceId, clusterId: config.clusterId });
  }

  async function releaseAllMine() {
    if (!enabled) return { released: 0, releasedLeaseIds: [], failedLeaseIds: [], ok: true };
    if (blocked || embeddedCoordinatorUnavailable()) {
      return {
        released: 0,
        releasedLeaseIds: [],
        failedLeaseIds: [],
        ok: false,
        blocked: true,
        error: blockReason() ?? 'coordinator-unavailable',
      };
    }
    const releasedLeaseIds = [];
    const failedLeaseIds = [];
    try {
      const data = await http('/v1/status', null, { method: 'GET' });
      const mine = (data.leases ?? []).filter((lease) => lease.holderId === instanceId);
      for (const lease of mine) {
        try {
          const res = await release(lease.leaseId);
          if (isConfirmedCoordinatorRelease(res)) {
            releasedLeaseIds.push(lease.leaseId);
          } else {
            failedLeaseIds.push(lease.leaseId);
          }
        } catch {
          failedLeaseIds.push(lease.leaseId);
        }
      }
      return {
        released: releasedLeaseIds.length,
        releasedLeaseIds,
        failedLeaseIds,
        ok: failedLeaseIds.length === 0,
        ...(failedLeaseIds.length > 0 ? { error: lastError ?? 'release-unconfirmed' } : {}),
      };
    } catch {
      return { released: 0, releasedLeaseIds, failedLeaseIds, ok: false, error: lastError ?? 'status-failed' };
    }
  }

  function getStatus() {
    return {
      enabled,
      mode,
      managerId,
      instanceId,
      machineId,
      userId: config.userId,
      clusterId: config.clusterId,
      coordinatorId: config.coordinatorId ?? null,
      coordinatorUrl,
      connected,
      blocked,
      claimConflict,
      heartbeatAt,
      error: lastError,
      devices,
      fleet: fleetSummary(),
      ...(statusCache ?? {}),
    };
  }

  async function stop() {
    stopped = true;
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = null;
    if (coordinator) await Promise.resolve(coordinator.close()).catch(() => {});
    coordinator = null;
    server = null;
    await removeOwnClaim();
  }

  /**
   * Authoritative local idle proof for an embedded coordinator (`coordinator` or
   * `both`). A serving, lock-holding coordinator reads its own pure read-only
   * occupancy; any failed/non-serving/unlocked instance NEVER trusts stale
   * memory and instead checks live locks + fresh on-disk state.
   */
  function getEmbeddedIdleProof() {
    if (!enabled || (mode !== 'coordinator' && mode !== 'both')) {
      return { idle: false, reason: 'not-embedded-coordinator' };
    }
    if (everAttemptedAcquire && config.url && !isEquivalentLocalCoordinatorUrl(config.url, config.listen)) {
      return { idle: false, reason: 'external-coordinator-url' };
    }
    if (server?.ok === true && coordinator?.hasWriteAuthority === true) {
      if (!coordinator.stateAttemptedLoad || coordinator.stateLoadedCleanly !== true || coordinator.stateClusterMismatch === true) {
        return { idle: false, reason: 'embedded-state-unclean' };
      }
      try {
        const occ = coordinator.externalOccupancy(instanceId);
        if (occ.totalLeases === 0 && occ.totalQueue === 0) {
          return { idle: true, reason: 'embedded-local-empty' };
        }
        return { idle: false, reason: 'embedded-leases-or-queue-present' };
      } catch {
        return { idle: false, reason: 'embedded-status-error' };
      }
    }
    // Non-serving or non-lock-holding instance: never rely on stale memory;
    // require zero attempted acquires, no live lock holder, and fresh empty disk state.
    if (everAttemptedAcquire) {
      return { idle: false, reason: 'embedded-acquire-attempted' };
    }
    if (coordinator?.stateLockConflict === true) {
      return { idle: false, reason: 'embedded-state-locked' };
    }
    return inspectStateFileForIdleProof(config.stateFile, config.clusterId, coordinator?.lockOwnerId ?? null);
  }

  /**
   * Read-only occupancy of a live, serving embedded coordinator regardless of
   * what URL alias (`localhost` vs `127.0.0.1`, etc.) `config.url` uses.
   * Non-serving / lock-free instances return `null` so read queries never touch
   * stale memory or mutate another coordinator's state file.
   */
  function getEmbeddedOccupancy() {
    if (!enabled || (mode !== 'coordinator' && mode !== 'both')) return null;
    if (server?.ok !== true || coordinator?.hasWriteAuthority !== true) return null;
    if (!coordinator.stateAttemptedLoad || coordinator.stateLoadedCleanly !== true || coordinator.stateClusterMismatch === true) {
      return null;
    }
    try {
      const occ = coordinator.externalOccupancy(instanceId);
      return {
        ...occ,
        hasExternalOccupancy: occ.externalLeases.length > 0 || occ.externalQueue.length > 0,
      };
    } catch {
      return null;
    }
  }

  /**
   * Synchronous final shutdown safety check for an embedded coordinator.
   * Whenever this instance started an embedded server, ALWAYS verify that live
   * local coordinator has zero leases and zero queue regardless of `config.url`.
   */
  function verifyEmbeddedShutdownSafe() {
    if (!enabled || (mode !== 'coordinator' && mode !== 'both')) {
      return { safe: true, reason: null };
    }
    if (server?.ok === true && coordinator) {
      if (coordinator.hasWriteAuthority !== true || !coordinator.stateAttemptedLoad || coordinator.stateLoadedCleanly !== true || coordinator.stateClusterMismatch === true) {
        return { safe: false, reason: 'embedded-state-unclean' };
      }
      try {
        const occ = coordinator.externalOccupancy(instanceId);
        if (occ.totalLeases > 0 || occ.totalQueue > 0) {
          return { safe: false, reason: 'embedded-leases-or-queue-present' };
        }
        return { safe: true, reason: null };
      } catch {
        return { safe: false, reason: 'embedded-status-error' };
      }
    }
    const proof = getEmbeddedIdleProof();
    return { safe: proof.idle === true, reason: proof.reason };
  }

  function beginEmbeddedShutdownDrain() {
    coordinator?.beginShutdownDrain?.();
  }

  function cancelEmbeddedShutdownDrain() {
    coordinator?.cancelShutdownDrain?.();
  }

  return {
    managerId,
    enabled,
    mode,
    machineId,
    instanceId,
    coordinatorUrl,
    clusterId: config.clusterId,
    userId: config.userId,
    heartbeatMs: config.heartbeatMs,
    isStopped: () => stopped,
    isBlocked,
    blockReason,
    getEmbeddedIdleProof,
    getEmbeddedOccupancy,
    verifyEmbeddedShutdownSafe,
    beginEmbeddedShutdownDrain,
    cancelEmbeddedShutdownDrain,
    start,
    acquire,
    renew,
    release,
    releaseAllMine,
    getStatus,
    refreshStatus,
    getFleetMachines,
    get placementMode() {
      return fleetConfig.placementMode;
    },
    get fleetEnabled() {
      return fleetConfig.enabled === true;
    },
    get fleetMasterPort() {
      return fleetConfig.masterPort;
    },
    get fleetPathMap() {
      return fleetConfig.pathMap;
    },
    stop,
  };
}


// ---------------------------------------------------------------------------
// GUI configuration helpers + live reconfiguration
// ---------------------------------------------------------------------------

const TOKEN_MASK = '••••••••';

export async function readClusterConfigRaw(filePath) {
  try {
    const textValue = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(textValue);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function writeClusterConfigRaw(filePath, raw) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(raw, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  await rename(tmp, filePath);
}

/** Return the config with the token masked; UI submits a new token only when it changes. */
export function maskClusterConfig(raw) {
  const token = typeof raw.token === 'string' ? raw.token : '';
  return {
    enabled: raw.enabled === true,
    role: raw.role ?? 'both',
    clusterId: raw.clusterId ?? 'default',
    instanceId: raw.instanceId ?? null,
    machineId: raw.machineId ?? null,
    coordinatorId: raw.coordinatorId ?? null,
    userId: raw.userId ?? 'default',
    url: raw.url ?? null,
    listen: { host: raw.listen?.host ?? '127.0.0.1', port: raw.listen?.port ?? 8791 },
    tokenSet: token.length > 0,
    tokenMasked: token.length > 0 ? TOKEN_MASK : '',
    heartbeatMs: raw.heartbeatMs ?? 10000,
    leaseTtlMs: raw.leaseTtlMs ?? 900000,
    devices: Array.isArray(raw.devices) ? raw.devices : null,
    priority: raw.priority ?? 0,
    dashboard: raw.dashboard !== false,
    allowMultipleCoordinators: raw.allowMultipleCoordinators === true,
    claimDir: raw.claimDir ?? null,
    stateFile: raw.stateFile ?? null,
    fleet: normalizeFleetConfig(raw.fleet),
  };
}

function mergeClusterConfigRaw(current, patch) {
  const next = { ...current };
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (key === 'token') {
      if (value === TOKEN_MASK || value === undefined) continue;
      next.token = typeof value === 'string' ? value : '';
      continue;
    }
    if (key === 'listen') {
      next.listen = { ...(current.listen ?? {}), ...(value ?? {}) };
      continue;
    }
    next[key] = value;
  }
  return next;
}

/**
 * Owns the live cluster manager and exposes both the runtime facade and the GUI
 * configuration API. Reconfiguration stops the old manager, persists the merged
 * config, then starts a fresh manager — no plugin reload/command line needed.
 */
export function createClusterAdmin({ ctx, store, configPath, logger }) {
  let rawConfig = {};
  let manager = null;
  let bootError = null;
  let inFlightAcquires = 0;
  let reconfiguring = false;
  let sweepingAll = 0;
  /** managerId -> count of in-flight acquire calls on that manager. */
  const inFlightByManager = new Map();
  /** managerId -> bounded Set<leaseId> of leases confirmed released on that manager (covers late in-flight acquire replies). */
  const releasedLeaseIdsByManager = new Map();
  /** leaseId -> Set<symbol> of live preparing/running runtime holds pinning this lease against reconfig/bulk release. */
  const activeUses = new Map();
  /** leaseId -> Map<managerId, { manager, origin, releasedByOrigin }> pinning every granted lease to its issuing coordinator manager. */
  const leaseOwners = new Map();

  function originOfManager(target) {
    if (!target) return null;
    return {
      managerId: target.managerId ?? null,
      coordinatorUrl: target.coordinatorUrl ?? target.getStatus?.()?.coordinatorUrl ?? null,
      clusterId: target.clusterId ?? target.getStatus?.()?.clusterId ?? null,
      instanceId: target.instanceId ?? null,
      mode: target.mode ?? 'local',
      enabled: Boolean(target.enabled),
    };
  }

  function inFlightCountFor(managerId) {
    if (!managerId) return 0;
    return inFlightByManager.get(managerId) ?? 0;
  }

  function markReleasedTombstone(managerId, leaseId) {
    if (typeof managerId !== 'string' || !managerId || typeof leaseId !== 'string' || !leaseId) return;
    let set = releasedLeaseIdsByManager.get(managerId);
    if (!set) {
      set = new Set();
      releasedLeaseIdsByManager.set(managerId, set);
    }
    if (set.has(leaseId)) set.delete(leaseId);
    set.add(leaseId);
    if (set.size > 2048) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
  }

  function hasReleasedTombstone(managerId, leaseId) {
    return Boolean(managerId && leaseId && releasedLeaseIdsByManager.get(managerId)?.has(leaseId));
  }

  function clearReleasedTombstone(managerId, leaseId) {
    const set = releasedLeaseIdsByManager.get(managerId);
    if (!set) return;
    set.delete(leaseId);
    if (set.size === 0) releasedLeaseIdsByManager.delete(managerId);
  }

  function recordLeaseOwner(leaseId, target) {
    if (typeof leaseId !== 'string' || !leaseId || !target?.managerId) return;
    let byManager = leaseOwners.get(leaseId);
    if (!byManager) {
      byManager = new Map();
      leaseOwners.set(leaseId, byManager);
    }
    const existing = byManager.get(target.managerId);
    const alreadyReleased = existing?.releasedByOrigin === true || hasReleasedTombstone(target.managerId, leaseId);
    byManager.set(target.managerId, {
      manager: target,
      origin: originOfManager(target),
      releasedByOrigin: alreadyReleased,
    });
  }

  function markLeaseReleasedByOrigin(leaseId, managerId) {
    if (typeof leaseId !== 'string' || !leaseId || typeof managerId !== 'string' || !managerId) return;
    markReleasedTombstone(managerId, leaseId);
    const owner = leaseOwners.get(leaseId)?.get(managerId);
    if (owner) owner.releasedByOrigin = true;
  }

  function clearLeaseOwner(leaseId, managerId) {
    clearReleasedTombstone(managerId, leaseId);
    const byManager = leaseOwners.get(leaseId);
    if (!byManager) return;
    byManager.delete(managerId);
    if (byManager.size === 0) leaseOwners.delete(leaseId);
  }

  function activeOwnersForManager(targetManagerId) {
    const ids = [];
    if (!targetManagerId) return ids;
    for (const [leaseId, byManager] of leaseOwners.entries()) {
      const owner = byManager.get(targetManagerId);
      if (owner && owner.releasedByOrigin !== true) ids.push(leaseId);
    }
    return ids;
  }

  function nodeReferencesCluster(node) {
    if (!node || typeof node !== 'object') return false;
    const res = node.hostBudgetReservation;
    const hasClusterRes = res?.brokerId === 'cluster' || res?.bound?.brokerId === 'cluster';
    const hasClusterClaim = node.claim?.broker === 'cluster';
    const hasClusterAdmission = node.admission?.broker === 'cluster';
    const hasClusterLease = Boolean(
      node.lease?.leaseId
      && !(node.lease.state === 'released' && node.lease.verifiedClean === true)
      && (!node.lease.broker || node.lease.broker === 'cluster'),
    );
    return Boolean(hasClusterRes || hasClusterClaim || hasClusterAdmission || hasClusterLease);
  }

  function isActiveBoundClusterNode(node) {
    if (!nodeReferencesCluster(node)) return false;
    if (node.status === 'running') return true;
    if (node.resourcesHeld !== undefined) return true;
    if (
      node.status === 'planned'
      && (node.hostBudgetReservation?.bound?.attempt !== undefined || node.hostBudgetReservation?.bound?.sessionId !== undefined)
    ) {
      return true;
    }
    return false;
  }

  function activeBoundClusterWorkloads({ failClosedOnError = true } = {}) {
    const busy = new Set();
    for (const [leaseId, tokens] of activeUses.entries()) {
      if (tokens.size > 0) busy.add(leaseId);
    }
    if (!store || typeof store.listProjects !== 'function' || typeof store.listNodes !== 'function') {
      if (failClosedOnError) busy.add('store-unavailable');
      return [...busy];
    }
    try {
      for (const project of store.listProjects()) {
        for (const node of store.listNodes(project.id, { includeArchived: true })) {
          if (!isActiveBoundClusterNode(node)) continue;
          const id = node.lease?.leaseId
            ?? node.hostBudgetReservation?.bound?.leaseId
            ?? node.claim?.leaseId
            ?? node.admission?.leaseId
            ?? `${project.id}:${node.id}`;
          busy.add(id);
        }
      }
    } catch {
      if (failClosedOnError) busy.add('store-unavailable');
    }
    return [...busy];
  }

  function durableClusterOwnershipCount({ failClosedOnError = false } = {}) {
    if (!store || typeof store.listProjects !== 'function' || typeof store.listNodes !== 'function') {
      return failClosedOnError ? Infinity : 0;
    }
    let count = 0;
    try {
      for (const project of store.listProjects()) {
        for (const node of store.listNodes(project.id, { includeArchived: true })) {
          if (nodeReferencesCluster(node)) count += 1;
        }
      }
    } catch {
      return failClosedOnError ? Infinity : count;
    }
    return count;
  }

  function isLeaseLiveSync(leaseId, { managerId: expectedManagerId = null } = {}) {
    if (typeof leaseId !== 'string' || !leaseId) return false;
    if (reconfiguring || sweepingAll > 0 || !manager?.enabled || manager.isStopped?.()) return false;
    const byManager = leaseOwners.get(leaseId);
    if (!byManager || byManager.size === 0) return false;
    const activeId = manager.managerId;
    if (expectedManagerId && expectedManagerId !== activeId) return false;
    const owner = byManager.get(activeId);
    return Boolean(owner && owner.releasedByOrigin !== true && !owner.manager.isStopped?.());
  }

  function normalized(raw) {
    return normalizeClusterConfig(raw, {
      stateFile: raw.stateFile ?? path.join(path.dirname(configPath), 'cluster-state.json'),
    });
  }

  function activeLeaseCount() {
    let count = inFlightAcquires;
    const accountedLeaseIds = new Set();
    try {
      for (const project of store.listProjects()) {
        const nodes = typeof store.listNodes === 'function'
          ? store.listNodes(project.id, { includeArchived: true })
          : [];
        for (const node of nodes) {
          if (!nodeReferencesCluster(node)) continue;
          count += 1;
          if (node.lease?.leaseId) accountedLeaseIds.add(node.lease.leaseId);
          if (node.hostBudgetReservation?.bound?.leaseId) accountedLeaseIds.add(node.hostBudgetReservation.bound.leaseId);
          if (node.claim?.leaseId) accountedLeaseIds.add(node.claim.leaseId);
          if (node.admission?.leaseId) accountedLeaseIds.add(node.admission.leaseId);
        }
      }
    } catch {
      // store might be unavailable during early boot
    }
    for (const [leaseId, byManager] of leaseOwners.entries()) {
      let liveCount = 0;
      for (const owner of byManager.values()) {
        if (owner.releasedByOrigin !== true) liveCount += 1;
      }
      if (liveCount === 0) continue;
      if (!accountedLeaseIds.has(leaseId)) {
        count += liveCount;
        accountedLeaseIds.add(leaseId);
      } else if (liveCount > 1) {
        count += liveCount - 1;
      }
    }
    // Include active leases and queued requests from OTHER clients hosted by
    // this instance's embedded coordinator so `activeLeases` and config guards
    // reflect real multi-client occupancy.
    const embOcc = manager?.enabled && (manager.mode === 'coordinator' || manager.mode === 'both')
      ? manager.getEmbeddedOccupancy?.()
      : null;
    if (embOcc) {
      for (const lease of embOcc.allLeases ?? []) {
        if (lease?.leaseId && accountedLeaseIds.has(lease.leaseId)) continue;
        count += 1;
        if (lease?.leaseId) accountedLeaseIds.add(lease.leaseId);
      }
      count += embOcc.totalQueue ?? 0;
    }
    return count;
  }

  function getConfigPayload() {
    const normalizedConfig = normalized(rawConfig);
    const status = manager ? manager.getStatus() : {
      enabled: normalizedConfig.enabled,
      mode: 'local',
      error: bootError,
    };
    const warnings = [...fleetWarnings(rawConfig.fleet)];
    if (normalizedConfig.enabled && !normalizedConfig.token) {
      warnings.push('token is empty: every cluster client will be rejected (401)');
    }
    if (normalizedConfig.enabled && !normalizedConfig.machineId) {
      warnings.push('machineId is empty: it will fall back to a process-based id');
    }
    if (normalizedConfig.enabled && ['client'].includes(normalizedConfig.role) && !normalizedConfig.url) {
      warnings.push('client role needs a coordinator URL');
    }
    return {
      path: configPath,
      config: maskClusterConfig(rawConfig),
      status,
      activeLeases: activeLeaseCount(),
      canApply: true,
      warnings,
    };
  }

  async function boot() {
    rawConfig = await readClusterConfigRaw(configPath);
    manager = createClusterManager({ ctx, config: normalized(rawConfig), logger });
    if (manager.enabled) {
      try {
        const info = await manager.start();
        if (info?.blocked || info?.error) {
          bootError = info.error ?? 'cluster blocked';
        } else {
          await manager.releaseAllMine().catch(() => ({}));
        }
      } catch (error) {
        bootError = error instanceof Error ? error.message : String(error);
        logger?.warn?.(`metainfer-cluster: boot failed: ${bootError}`);
      }
    }
    return manager;
  }

  async function applyConfig(patch, { force = false } = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new LabError('bad_request', 'cluster config must be an object', 400);
    }
    const merged = mergeClusterConfigRaw(rawConfig, patch);
    const normalizedConfig = normalized(merged);
    const fleet = normalizeFleetConfig(merged.fleet);
    if (normalizedConfig.enabled && fleet.enabled && fleet.machines.length === 0) {
      throw new LabError('bad_request', 'fleet.enabled requires at least one fleet machine', 400);
    }
    const seenFleet = new Set();
    for (const machine of fleet.machines) {
      if (seenFleet.has(machine.machineId)) {
        throw new LabError('bad_request', `duplicate fleet machineId: ${machine.machineId}`, 400);
      }
      seenFleet.add(machine.machineId);
      if (!machine.ssh.host) throw new LabError('bad_request', `fleet machine ${machine.machineId}: ssh.host is required`, 400);
      if (machine.container.runtime !== 'none' && !machine.container.workdir) {
        throw new LabError('bad_request', `fleet machine ${machine.machineId}: container.workdir is required`, 400);
      }
      if (machine.container.runtime !== 'none' && !machine.container.name) {
        throw new LabError('bad_request', `fleet machine ${machine.machineId}: container.name is required`, 400);
      }
    }
    if (normalizedConfig.enabled && !['coordinator', 'client', 'both'].includes(normalizedConfig.role)) {
      throw new LabError('bad_request', 'cluster.role must be coordinator/client/both', 400);
    }
    if (reconfiguring || sweepingAll > 0) {
      throw new LabError(
        'cluster_busy',
        'cluster reconfiguration or lease sweep is already in progress',
        409,
      );
    }
    // Never yank leases out from under a preparing or running cluster workload,
    // even when `force: true` is passed — wait for it to finish or cancel first.
    if (activeBoundClusterWorkloads({ failClosedOnError: true }).length > 0) {
      throw new LabError(
        'cluster_busy',
        'a cluster workload is preparing or running; cancel or wait for it to finish and clean up before changing cluster settings',
        409,
      );
    }
    const currentEmbedded = Boolean(manager?.enabled && (manager.mode === 'coordinator' || manager.mode === 'both'));
    if (currentEmbedded && inFlightCountFor(manager.managerId) > 0) {
      throw new LabError(
        'cluster_busy',
        'embedded coordinator has in-flight acquire requests; wait for them to settle before stopping or switching coordinator',
        409,
      );
    }
    // Never stop or reconfigure an embedded coordinator while other clients hold
    // leases or queued requests on it — and never release other clients' leases.
    if (currentEmbedded && manager.getEmbeddedOccupancy?.()?.hasExternalOccupancy === true) {
      throw new LabError(
        'cluster_busy',
        'embedded coordinator still serves active leases or queued requests from other clients; wait for them to release before changing cluster settings',
        409,
      );
    }
    if (!force && activeLeaseCount() > 0) {
      throw new LabError(
        'cluster_busy',
        'a node currently holds or is acquiring a GPU lease; wait for it to finish or stop it before changing cluster settings',
        409,
      );
    }
    reconfiguring = true;
    const old = manager;
    const isEmbeddedCoordinator = Boolean(old?.enabled && (old.mode === 'coordinator' || old.mode === 'both'));
    let oldStopped = false;
    try {
      if (old) {
        if (isEmbeddedCoordinator) {
          // Stop accepting new `/v1/acquire` grants while we sweep own unstarted
          // leases and verify final embedded occupancy before closing the server.
          old.beginEmbeddedShutdownDrain?.();
        }
        const trackedBefore = activeOwnersForManager(old.managerId);
        const sweep = await old.releaseAllMine().catch(() => ({ released: 0, releasedLeaseIds: [], failedLeaseIds: [], ok: false }));
        for (const releasedId of sweep.releasedLeaseIds ?? []) {
          markLeaseReleasedByOrigin(releasedId, old.managerId);
        }
        // Also explicitly verify/release any tracked lease owned by `old` that
        // was neither confirmed nor already failed in `sweep`.
        const sweepFailed = new Set(sweep.failedLeaseIds ?? []);
        const unreleased = [];
        for (const leaseId of trackedBefore) {
          const owner = leaseOwners.get(leaseId)?.get(old.managerId);
          if (!owner || owner.releasedByOrigin === true) continue;
          if (sweepFailed.has(leaseId)) {
            unreleased.push(leaseId);
            continue;
          }
          let res = null;
          try {
            res = await old.release(leaseId);
          } catch {
            res = null;
          }
          if (isConfirmedCoordinatorRelease(res)) {
            markLeaseReleasedByOrigin(leaseId, old.managerId);
          } else {
            unreleased.push(leaseId);
          }
        }
        // An embedded local coordinator (`both`/`coordinator`) IS the only
        // authority able to release leases it granted. Never shut it down while
        // any owned lease failed release confirmation — unless local embedded
        // coordinator state, in-flight acquires, tracked owners, and durable
        // store ownership ALL prove zero occupancy (preserving config repair on
        // an idle misconfigured embedded cluster, e.g. empty token / bad bind).
        if (isEmbeddedCoordinator && (sweep.ok !== true || unreleased.length > 0)) {
          const provablyIdleEmbedded = unreleased.length === 0
            && trackedBefore.length === 0
            && inFlightCountFor(old.managerId) === 0
            && durableClusterOwnershipCount({ failClosedOnError: true }) === 0
            && old.getEmbeddedIdleProof?.()?.idle === true;
          if (!provablyIdleEmbedded) {
            throw new LabError(
              'cluster_busy',
              'embedded coordinator has leases whose release could not be confirmed; retry release before stopping or switching coordinator',
              409,
            );
          }
        }
        // Even when `releaseAllMine` succeeded for THIS host, synchronously
        // verify right before `old.stop()` (while draining blocks new grants)
        // that no other client leases, queued requests, or corrupt/unverified
        // state remain on the embedded coordinator.
        if (isEmbeddedCoordinator) {
          const shutdownCheck = old.verifyEmbeddedShutdownSafe?.();
          if (shutdownCheck?.safe !== true) {
            throw new LabError(
              'cluster_busy',
              `embedded coordinator cannot stop safely (${shutdownCheck?.reason ?? 'active occupancy'}); wait for all leases and queued requests to clear`,
              409,
            );
          }
        }
        oldStopped = true;
        await old.stop().catch(() => {});
      }
      rawConfig = merged;
      await writeClusterConfigRaw(configPath, rawConfig);
      manager = createClusterManager({ ctx, config: normalized(rawConfig), logger });
      bootError = null;
      if (manager.enabled) {
        try {
          const info = await manager.start();
          if (info?.blocked || info?.error) bootError = info.error ?? 'cluster blocked';
        } catch (error) {
          bootError = error instanceof Error ? error.message : String(error);
          logger?.warn?.(`metainfer-cluster: apply failed: ${bootError}`);
        }
      }
      return getConfigPayload();
    } finally {
      if (!oldStopped && isEmbeddedCoordinator) {
        old?.cancelEmbeddedShutdownDrain?.();
      }
      reconfiguring = false;
    }
  }

  async function stop() {
    if (manager) await manager.stop().catch(() => {});
  }

  const facade = {
    get enabled() {
      return Boolean(manager?.enabled);
    },
    get mode() {
      return manager?.mode ?? 'local';
    },
    get machineId() {
      return manager?.machineId ?? null;
    },
    get instanceId() {
      return manager?.instanceId ?? null;
    },
    get userId() {
      return manager?.userId ?? 'default';
    },
    get heartbeatMs() {
      return manager?.heartbeatMs ?? 10000;
    },
    get fleetEnabled() {
      return manager?.fleetEnabled === true;
    },
    get placementMode() {
      return manager?.placementMode ?? 'local';
    },
    get fleetMasterPort() {
      return manager?.fleetMasterPort ?? 29500;
    },
    getFleetMachines: () => manager?.getFleetMachines?.() ?? [],
    get fleetPathMap() {
      return manager?.fleetPathMap ?? [];
    },
    getFleetConfig: () => normalized(rawConfig).fleet ?? normalizeFleetConfig(null),
    isReconfiguring: () => reconfiguring,
    isBlocked: () => Boolean(manager?.isBlocked?.()),
    blockReason: () => (manager?.blockReason?.() ?? null),
    isLeaseLiveSync,
    holdLease: (leaseId, opts = {}) => {
      if (!isLeaseLiveSync(leaseId, opts)) {
        return { ok: false, reason: reconfiguring ? 'cluster-reconfiguring' : sweepingAll > 0 ? 'cluster-releasing' : 'lease-not-live' };
      }
      let tokens = activeUses.get(leaseId);
      if (!tokens) {
        tokens = new Set();
        activeUses.set(leaseId, tokens);
      }
      const token = Symbol('cluster-lease-use');
      tokens.add(token);
      let released = false;
      return {
        ok: true,
        release() {
          if (released) return;
          released = true;
          const set = activeUses.get(leaseId);
          if (!set) return;
          set.delete(token);
          if (set.size === 0) activeUses.delete(leaseId);
        },
      };
    },
    acquire: async (...args) => {
      if (reconfiguring) {
        return markClusterNoExternalEffect({ status: 'queued', reason: 'cluster-reconfiguring' });
      }
      const target = manager;
      if (!target) {
        return markClusterNoExternalEffect({ status: 'denied', reason: 'cluster-unavailable' });
      }
      if (!target.enabled) {
        return markClusterNoExternalEffect({ status: 'denied', reason: 'cluster-disabled' });
      }
      const targetManagerId = target.managerId;
      inFlightAcquires += 1;
      inFlightByManager.set(targetManagerId, (inFlightByManager.get(targetManagerId) ?? 0) + 1);
      try {
        const res = await target.acquire(...args);
        if (target.enabled && res?.status === 'granted' && typeof res.lease?.leaseId === 'string' && res.lease.leaseId) {
          recordLeaseOwner(res.lease.leaseId, target);
        }
        return res;
      } finally {
        inFlightAcquires -= 1;
        const left = (inFlightByManager.get(targetManagerId) ?? 1) - 1;
        if (left <= 0) inFlightByManager.delete(targetManagerId);
        else inFlightByManager.set(targetManagerId, left);
      }
    },
    verify: async (leaseId, { managerId: expectedManagerId = null } = {}) => isLeaseLiveSync(leaseId, { managerId: expectedManagerId }),
    renew: async (leaseId, ...rest) => {
      const byManager = typeof leaseId === 'string' && leaseId ? leaseOwners.get(leaseId) : null;
      if (byManager && byManager.size > 0) {
        const owner = manager?.managerId ? byManager.get(manager.managerId) : null;
        if (!owner || owner.releasedByOrigin === true) {
          return { status: 'lost', reason: owner ? 'lease-already-released' : 'cluster-reconfigured' };
        }
        return owner.manager.renew(leaseId, ...rest);
      }
      return manager.renew(leaseId, ...rest);
    },
    release: async (leaseId) => {
      if (typeof leaseId !== 'string' || !leaseId) return { status: 'released', already: true };
      const byManager = leaseOwners.get(leaseId);
      if (byManager && byManager.size > 0) {
        if (byManager.size > 1) return { status: 'error', error: 'ambiguous-lease-origin' };
        const [ownerManagerId, owner] = [...byManager.entries()][0];
        if (owner.releasedByOrigin === true) {
          clearLeaseOwner(leaseId, ownerManagerId);
          return { status: 'released', already: true };
        }
        const res = await owner.manager.release(leaseId);
        if (isConfirmedCoordinatorRelease(res)) {
          clearLeaseOwner(leaseId, ownerManagerId);
        }
        return res;
      }
      if (!manager?.enabled) return { status: 'disabled', reason: 'cluster-disabled' };
      return manager.release(leaseId);
    },
    releaseForOrigin: async (leaseId, expectedManagerId) => {
      if (typeof leaseId !== 'string' || !leaseId) return { status: 'released', already: true };
      const byManager = leaseOwners.get(leaseId);
      const owner = typeof expectedManagerId === 'string' && expectedManagerId
        ? byManager?.get(expectedManagerId) ?? null
        : null;
      if (!owner) {
        if (hasReleasedTombstone(expectedManagerId, leaseId)) {
          clearReleasedTombstone(expectedManagerId, leaseId);
          return { status: 'released', already: true };
        }
        // Only allow an untracked idempotent release on the exact same enabled
        // manager (e.g. cold recovery or repeat retry after an earlier clear).
        if (manager?.enabled && manager.managerId === expectedManagerId) {
          return manager.release(leaseId);
        }
        return { status: 'error', error: 'coordinator-origin-mismatch' };
      }
      if (owner.releasedByOrigin === true) {
        clearLeaseOwner(leaseId, expectedManagerId);
        return { status: 'released', already: true };
      }
      const res = await owner.manager.release(leaseId);
      if (isConfirmedCoordinatorRelease(res)) {
        clearLeaseOwner(leaseId, expectedManagerId);
      }
      return res;
    },
    leaseOriginOf: (leaseId, preferredManagerId = null) => {
      if (typeof leaseId !== 'string' || !leaseId) return null;
      const byManager = leaseOwners.get(leaseId);
      if (!byManager || byManager.size === 0) return null;
      if (preferredManagerId && byManager.has(preferredManagerId)) {
        return { ...byManager.get(preferredManagerId).origin };
      }
      const entries = [...byManager.values()];
      return { ...entries[entries.length - 1].origin };
    },
    adoptLeaseOrigin: (leaseId, expectedManagerId) => {
      if (typeof leaseId !== 'string' || !leaseId) return null;
      if (!manager?.enabled || !expectedManagerId || manager.managerId !== expectedManagerId) return null;
      recordLeaseOwner(leaseId, manager);
      return originOfManager(manager);
    },
    releaseAllMine: async (...args) => {
      if (reconfiguring || sweepingAll > 0) {
        return {
          released: 0,
          releasedLeaseIds: [],
          failedLeaseIds: [],
          ok: false,
          code: 'cluster_busy',
          error: 'cluster reconfiguration or lease sweep is already in progress',
        };
      }
      const busyBound = activeBoundClusterWorkloads({ failClosedOnError: true });
      if (busyBound.length > 0) {
        return {
          released: 0,
          releasedLeaseIds: [],
          failedLeaseIds: busyBound,
          ok: false,
          code: 'cluster_busy',
          error: 'cannot bulk-release leases while cluster workloads are preparing or running',
        };
      }
      const target = manager;
      if (!target) return { released: 0, releasedLeaseIds: [], failedLeaseIds: [], ok: true };
      if (inFlightCountFor(target.managerId) > 0) {
        return {
          released: 0,
          releasedLeaseIds: [],
          failedLeaseIds: [],
          ok: false,
          code: 'cluster_busy',
          error: 'cannot bulk-release leases while cluster acquire requests are in flight',
        };
      }
      sweepingAll += 1;
      try {
        const sweep = await target.releaseAllMine(...args);
        for (const releasedId of sweep?.releasedLeaseIds ?? []) {
          markLeaseReleasedByOrigin(releasedId, target.managerId);
        }
        return sweep;
      } finally {
        sweepingAll -= 1;
      }
    },
    getStatus: () => (manager ? manager.getStatus() : { enabled: false, mode: 'local' }),
    refreshStatus: (...args) => manager.refreshStatus(...args),
  };

  return {
    facade,
    boot,
    getConfigPayload,
    applyConfig,
    stop,
  };
}
