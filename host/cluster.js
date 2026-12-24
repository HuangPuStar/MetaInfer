import { reportFault } from './observability/faults.js';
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
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { LabError } from './git-engine.js';
import { detectDevices, fleetWarnings, isConfirmedCoordinatorRelease, loadClusterConfig, normalizeClusterConfig, normalizeFleetConfig } from './cluster/devices.js';
import { CLUSTER_NO_EXTERNAL_EFFECT, markClusterNoExternalEffect } from './cluster/coordinator.js';
export { CLUSTER_NO_EXTERNAL_EFFECT, markClusterNoExternalEffect, createCoordinator } from './cluster/coordinator.js';
import { createClusterManager } from './cluster/manager.js';
export { createClusterManager } from './cluster/manager.js';

export {
  detectDevices,
  fleetWarnings,
  loadClusterConfig,
  normalizeClusterConfig,
  normalizeFleetConfig,
};


// ---------------------------------------------------------------------------
// GUI configuration helpers + live reconfiguration
// ---------------------------------------------------------------------------

const TOKEN_MASK = '••••••••';

export async function readClusterConfigRaw(filePath) {
  try {
    const textValue = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(textValue);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (fault) {
    reportFault('cluster.readClusterConfigRaw:40', fault);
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

  const LEASE_OWNERS_RELEASED_CAP = 1024;
  const RELEASED_TOMBSTONE_MANAGERS_CAP = 64;

  function pruneReleasedLeaseOwners(limit = LEASE_OWNERS_RELEASED_CAP) {
    if (leaseOwners.size <= limit) return;
    for (const [leaseId, byManager] of leaseOwners.entries()) {
      for (const [mgrId, owner] of byManager.entries()) {
        if (owner?.releasedByOrigin === true) byManager.delete(mgrId);
      }
      if (byManager.size === 0) leaseOwners.delete(leaseId);
      if (leaseOwners.size <= limit) break;
    }
  }

  function markReleasedTombstone(managerId, leaseId) {
    if (typeof managerId !== 'string' || !managerId || typeof leaseId !== 'string' || !leaseId) return;
    let set = releasedLeaseIdsByManager.get(managerId);
    if (!set) {
      set = new Set();
      releasedLeaseIdsByManager.set(managerId, set);
      if (releasedLeaseIdsByManager.size > RELEASED_TOMBSTONE_MANAGERS_CAP) {
        for (const oldMgrId of releasedLeaseIdsByManager.keys()) {
          if (oldMgrId !== managerId && oldMgrId !== manager?.managerId) {
            releasedLeaseIdsByManager.delete(oldMgrId);
            if (releasedLeaseIdsByManager.size <= RELEASED_TOMBSTONE_MANAGERS_CAP) break;
          }
        }
      }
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
    if (alreadyReleased) pruneReleasedLeaseOwners();
  }

  function markLeaseReleasedByOrigin(leaseId, managerId) {
    if (typeof leaseId !== 'string' || !leaseId || typeof managerId !== 'string' || !managerId) return;
    markReleasedTombstone(managerId, leaseId);
    const owner = leaseOwners.get(leaseId)?.get(managerId);
    if (owner) {
      owner.releasedByOrigin = true;
      pruneReleasedLeaseOwners();
    }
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
    } catch (fault) {
      reportFault('cluster.activeBoundClusterWorkloads:249', fault);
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
    } catch (fault) {
      reportFault('cluster.durableClusterOwnershipCount:266', fault);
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
    } catch (fault) {
      reportFault('cluster.activeLeaseCount:306', fault);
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
          await manager.releaseAllMine().catch(fault => { reportFault('cluster.boot:375', fault); return {}; });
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
        const sweep = await old.releaseAllMine().catch(fault => { reportFault('cluster.sweep:464', fault); return { released: 0, releasedLeaseIds: [], failedLeaseIds: [], ok: false }; });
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
          } catch (fault) {
            reportFault('cluster.applyConfig:482', fault);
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
        await old.stop().catch(fault => reportFault('cluster.applyConfig:526', fault));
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
    if (manager) await manager.stop().catch(fault => reportFault('cluster.stop:551', fault));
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
      if (reconfiguring || sweepingAll > 0) {
        return markClusterNoExternalEffect({
          status: 'queued',
          reason: reconfiguring ? 'cluster-reconfiguring' : 'cluster-releasing',
        });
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
        if (target.enabled && res && typeof res === 'object' && res.status === 'queued' && res[CLUSTER_NO_EXTERNAL_EFFECT] !== true) {
          return { ...res, origin: res.origin ?? originOfManager(target) };
        }
        return res;
      } finally {
        inFlightAcquires -= 1;
        const left = (inFlightByManager.get(targetManagerId) ?? 1) - 1;
        if (left <= 0) inFlightByManager.delete(targetManagerId);
        else inFlightByManager.set(targetManagerId, left);
      }
    },
    cancelQueued: async ({ requestId, projectId, nodeId, queueTicket, origin }) => {
      const target = manager;
      if (!target?.enabled || reconfiguring || sweepingAll > 0 || !origin?.managerId
        || ['managerId', 'instanceId', 'clusterId', 'coordinatorUrl'].some(key => origin[key] !== target[key])) {
        return { status: 'unknown' };
      }
      const reply = await target.cancelQueued({ requestId, projectId, nodeId, queueTicket });
      return target === manager && !reconfiguring && !target.isStopped() ? reply : { status: 'unknown' };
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
