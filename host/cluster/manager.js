import { reportFault } from '../observability/faults.js';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inspectStateFileForIdleProof } from './state-validation.js';
import { detectDevices, hySmiDevices, isConfirmedCoordinatorRelease, isEquivalentLocalCoordinatorUrl, normalizeFleetConfig } from './devices.js';
import { markClusterNoExternalEffect, createCoordinator } from './coordinator.js';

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
  } catch (fault) {
    reportFault('cluster/manager.createClusterManager:26', fault);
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
    } catch (fault) {
      if (fault?.code === 'EPERM') return true;
      if (fault?.code !== 'ESRCH') reportFault('cluster/manager.pidAlive:57', fault);
      return false;
    }
  }

  async function readClaim() {
    try {
      return JSON.parse(await readFile(claimFile, 'utf8'));
    } catch (fault) {
      reportFault('cluster/manager.readClaim:65', fault);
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
        await unlink(tmpClaim).catch(fault => reportFault('cluster/manager.writeClaim:99', fault));
        return;
      }
      await rename(tmpClaim, claimFile);
      claimWrittenBySelf = true;
    } catch (fault) {
      reportFault('cluster/manager.writeClaim:104', fault);
      await unlink(tmpClaim).catch(fault => reportFault('cluster/manager.writeClaim:105', fault));
      // claim file is advisory; do not block the cluster on it
    }
  }

  async function removeOwnClaim() {
    if (!claimWrittenBySelf) return;
    const claim = await readClaim();
    if (claim?.pid === process.pid && claim?.instanceId === instanceId && claim?.managerId === managerId) {
      try {
        await unlink(claimFile);
      } catch (fault) {
        reportFault('cluster/manager.removeOwnClaim:116', fault);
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
    const body = await response.json().catch(fault => { reportFault('cluster/manager.body:133', fault); return null; });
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
    // Non-interactive SSH sessions also lack the vendor bins on PATH.
    return `PATH="$PATH:/opt/hyhal/bin:/opt/rocm/bin"; if command -v hy-smi >/dev/null; then ${command}; else rocm-smi ${args.join(' ')}; fi`;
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
    } catch (fault) {
      reportFault('cluster/manager.discoverFleetDevices:209', fault);
      // No NVIDIA driver; try Hygon hy-smi below.
    }
    const nvidiaDevices = String(nvidia)
      .split('\n')
      .map((line) => line.split(',').map((part) => part.trim()))
      .filter((parts) => parts.length >= 4 && /^\d+$/.test(parts[0]))
      .map(([index, uuid, name, memory]) => ({
        id: `${machine.machineId}:${uuid || index}`,
        localId: index,
        model: name || 'GPU',
        memoryMiB: Number(memory) || 0,
      }));
    if (nvidiaDevices.length > 0) return nvidiaDevices;

    const [product, memory, ids] = await Promise.all([
      sshExec(machine, fleetHySmiCommand(machine, ['--showproductname'])).catch(fault => { reportFault('cluster/manager.discoverFleetDevices:225', fault); return ''; }),
      sshExec(machine, fleetHySmiCommand(machine, ['--showmemavailable'])).catch(fault => { reportFault('cluster/manager.discoverFleetDevices:226', fault); return ''; }),
      sshExec(machine, fleetHySmiCommand(machine, ['--showid'])).catch(fault => { reportFault('cluster/manager.discoverFleetDevices:227', fault); return ''; }),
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
    if (stopped || fleetConfig.enabled !== true || fleetConfig.machines.length === 0) return;
    for (const machine of fleetConfig.machines) {
      if (stopped) return;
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
    // Keep detected PCI/ordinal mappings process-local; launch and cleanup
    // must see the same inventory as the coordinator, not an empty settings row.
    return fleetConfig.machines.map(machine => {
      const devices = fleetInventory.get(machine.machineId);
      return machine.devices?.length || !devices ? machine : { ...machine, devices: structuredClone(devices) };
    });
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

  let beating = null;
  async function beat() {
    if (stopped || blocked || embeddedCoordinatorUnavailable()) return;
    if (beating) return beating;
    beating = (async () => {
      try {
        if (stopped || blocked || embeddedCoordinatorUnavailable()) return;
        await registerSelf();
        if (stopped || blocked || embeddedCoordinatorUnavailable()) return;
        await registerFleetMachines();
        if (stopped || blocked || embeddedCoordinatorUnavailable()) return;
        await refreshStatus();
      } catch (error) {
        if (!stopped) {
          connected = false;
          lastError = error instanceof Error ? error.message : String(error);
        }
      } finally {
        beating = null;
      }
    })();
    return beating;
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
      heartbeatTimer = setInterval(() => { if (!stopped) void beat(); }, config.heartbeatMs);
      heartbeatTimer.unref?.();
    }
    return { enabled: true, mode, machineId, instanceId };
  }

  async function acquire({ requestId, projectId, nodeId, amount, machines, placement, constraints, ttlMs, priority, allowedDeviceIds }) {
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
        ...(allowedDeviceIds ? {allowedDeviceIds} : {}),
        constraints: constraints ?? null,
        ttlMs: ttlMs ?? config.leaseTtlMs,
        priority: priority ?? config.priority,
      });
      if (result.status === 'granted') void refreshStatus().catch(fault => reportFault('cluster/manager.acquire:411', fault));
      return result;
    } catch (error) {
      connected = false;
      lastError = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  async function cancelQueued({ requestId, projectId, nodeId, queueTicket }) {
    if (!enabled || stopped || isBlocked()) return { status: 'unknown' };
    return http('/v1/cancel-queued', { requestId, projectId, nodeId, queueTicket,
      holderId: instanceId, clusterId: config.clusterId });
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
        } catch (fault) {
          reportFault('cluster/manager.releaseAllMine:470', fault);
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
    } catch (fault) {
      reportFault('cluster/manager.releaseAllMine:481', fault);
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
    if (coordinator) await Promise.resolve(coordinator.close()).catch(fault => reportFault('cluster/manager.stop:512', fault));
    coordinator = null;
    server = null;
    if (beating) {
      await Promise.race([
        beating.catch(() => {}),
        new Promise((resolve) => { const t = setTimeout(resolve, 1000); t.unref?.(); }),
      ]);
    }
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
      } catch (fault) {
        reportFault('cluster/manager.getEmbeddedIdleProof:541', fault);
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
    } catch (fault) {
      reportFault('cluster/manager.getEmbeddedOccupancy:574', fault);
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
      } catch (fault) {
        reportFault('cluster/manager.verifyEmbeddedShutdownSafe:598', fault);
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
    cancelQueued,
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
