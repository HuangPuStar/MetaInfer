/** One admission request for manual, retry and deterministic dispatch. */
import { LabError } from '../git-engine.js';
import { validateExecutionDemand } from '../execution.js';
import { clusterDeviceMap } from './device-policy.js';
import { defaultRequestFor } from './deterministic-strategy.js';

export const CAPPED_DRAIN_PAUSE_REASONS = new Set(['maxNodes', 'maxDeferred', 'noProgress']);

const liveAutoBootIds = new Set();
const revokedAutoGenerations = new Set();

export function registerAutoBootId(bootId) {
  if (typeof bootId === 'string' && bootId) liveAutoBootIds.add(bootId);
}

export function unregisterAutoBootId(bootId) {
  if (typeof bootId === 'string' && bootId) liveAutoBootIds.delete(bootId);
}

export function revokeAutoGeneration(projectId, generation) {
  if (!projectId || generation == null) return;
  revokedAutoGenerations.add(`${projectId}:${generation}`);
  if (revokedAutoGenerations.size > 4096) {
    const oldest = revokedAutoGenerations.values().next().value;
    if (oldest !== undefined) revokedAutoGenerations.delete(oldest);
  }
}

export function isAutoGenerationRevoked(projectId, generation) {
  if (!projectId || generation == null) return false;
  return revokedAutoGenerations.has(`${projectId}:${generation}`);
}

function isUsableLegacyStartedAt(startedAt, now) {
  if (!Number.isFinite(startedAt) || startedAt <= 0) return false;
  if (startedAt > 1_000_000_000_000) return true;
  return Number.isFinite(now) && now <= 1_000_000_000_000 && startedAt <= now;
}

export function activeAutoSegmentStart(state, now = Date.now()) {
  if (Number.isFinite(state?.segmentStartedAt) && state.segmentStartedAt > 0) return state.segmentStartedAt;
  if (state?.windowWallTracked !== true && isUsableLegacyStartedAt(Number(state?.startedAt), now)) {
    return Number(state.startedAt);
  }
  return null;
}

export function currentAutoActiveWallMs(state, now = Date.now()) {
  const prior = Number.isFinite(Number(state?.activeWallMs)) ? Number(state.activeWallMs) : 0;
  const segStart = activeAutoSegmentStart(state, now);
  if (state?.status === 'running' && segStart !== null) {
    return prior + Math.max(0, now - segStart);
  }
  return prior;
}

export function currentAutoWindowWallMs(state, now = Date.now()) {
  const hasTrackedWindow = state?.windowWallTracked === true
    || (Number.isFinite(state?.segmentStartedAt) && state.segmentStartedAt > 0)
    || (Number.isFinite(Number(state?.windowActiveWallMs)) && Number(state.windowActiveWallMs) > 0);
  if (hasTrackedWindow) {
    const prior = Number.isFinite(Number(state?.windowActiveWallMs)) ? Number(state.windowActiveWallMs) : 0;
    const segStart = activeAutoSegmentStart(state, now);
    if (state?.status === 'running' && segStart !== null) {
      return prior + Math.max(0, now - segStart);
    }
    return prior;
  }
  const startedAt = Number(state?.startedAt);
  return isUsableLegacyStartedAt(startedAt, now) ? Math.max(0, now - startedAt) : 0;
}

/**
 * Single source of truth for effective remaining wall-clock budget across both
 * the per-window cap (`maxWallClockMs`) and the cumulative cross-resume cap
 * (`maxTotalWallClockMs`). Always picks the tighter remaining budget
 * `min(windowRemaining, totalRemaining)` so `auto_resume` can never reset
 * planning, `<2m` dead-tail recovery guards, late-phase convergence, or
 * wrap-up countdowns back to a fresh window.
 */
export function effectiveWallBudgetOf(project, state = project?.autoState, now = Date.now(), { requireStarted = false } = {}) {
  const autoCfg = project?.config?.auto ?? {};
  const rawWindowMax = Number(autoCfg.maxWallClockMs ?? 0);
  const rawTotalMax = Number(autoCfg.maxTotalWallClockMs ?? 0);
  const hasWindowCap = Number.isFinite(rawWindowMax) && rawWindowMax > 0;
  const hasTotalCap = Number.isFinite(rawTotalMax) && rawTotalMax > 0;
  if (!hasWindowCap && !hasTotalCap) return null;
  const s = state && typeof state === 'object' ? state : null;
  if (requireStarted) {
    if (!s) return null;
    const started = s.windowWallTracked === true
      || (Number.isFinite(Number(s.segmentStartedAt)) && Number(s.segmentStartedAt) > 0)
      || (Number.isFinite(Number(s.windowActiveWallMs)) && Number(s.windowActiveWallMs) > 0)
      || (Number.isFinite(Number(s.activeWallMs)) && Number(s.activeWallMs) > 0)
      || (Number.isFinite(Number(s.startedAt)) && Number(s.startedAt) > 0);
    if (!started) return null;
  }
  let windowBudget = null;
  if (hasWindowCap) {
    const elapsedMs = s ? currentAutoWindowWallMs(s, now) : 0;
    const remainingMs = Math.max(0, rawWindowMax - elapsedMs);
    const ratio = Math.max(0, Math.min(1, remainingMs / rawWindowMax));
    windowBudget = { kind: 'window', maxMs: rawWindowMax, elapsedMs, remainingMs, ratio };
  }
  let totalBudget = null;
  if (hasTotalCap) {
    const elapsedMs = s ? currentAutoActiveWallMs(s, now) : 0;
    const remainingMs = Math.max(0, rawTotalMax - elapsedMs);
    const ratio = Math.max(0, Math.min(1, remainingMs / rawTotalMax));
    totalBudget = { kind: 'total', maxMs: rawTotalMax, elapsedMs, remainingMs, ratio };
  }
  let chosen = windowBudget ?? totalBudget;
  if (windowBudget && totalBudget) {
    if (totalBudget.remainingMs < windowBudget.remainingMs
      || (totalBudget.remainingMs === windowBudget.remainingMs && totalBudget.ratio <= windowBudget.ratio)) {
      chosen = totalBudget;
    } else {
      chosen = windowBudget;
    }
  }
  return {
    configured: true,
    limitingBudget: chosen.kind,
    maxWallClockMs: chosen.maxMs,
    elapsedWallMs: chosen.elapsedMs,
    remainingWallMs: chosen.remainingMs,
    remainingRatio: chosen.ratio,
    remainingMinutes: Math.max(0, Math.round(chosen.remainingMs / 60_000)),
    ...(windowBudget ? {
      windowMaxWallClockMs: windowBudget.maxMs,
      windowElapsedWallMs: windowBudget.elapsedMs,
      windowRemainingWallMs: windowBudget.remainingMs,
      windowRemainingRatio: windowBudget.ratio,
    } : {}),
    ...(totalBudget ? {
      totalMaxWallClockMs: totalBudget.maxMs,
      totalElapsedWallMs: totalBudget.elapsedMs,
      totalRemainingWallMs: totalBudget.remainingMs,
      totalRemainingRatio: totalBudget.ratio,
    } : {}),
  };
}

export const MIN_NEW_NODE_WALL_MS = 2 * 60_000;
export const MIN_NEW_NODE_BUDGET_FLOOR_MS = 10 * 60_000;

/**
 * Independently evaluate per-window and cumulative total wall-clock caps
 * against the `<2m` dead-tail threshold so a short per-window cap (< 10m floor)
 * can never shadow a near-exhausted cumulative total budget (>= 10m floor).
 * Returns `'maxTotalWallClock' | 'maxWallClock' | null`.
 */
export function insufficientWallReasonForNewNode(wallBudget) {
  if (!wallBudget || wallBudget.configured !== true) return null;
  const hasWindow = Number.isFinite(Number(wallBudget.windowMaxWallClockMs)) && Number(wallBudget.windowMaxWallClockMs) > 0;
  const hasTotal = Number.isFinite(Number(wallBudget.totalMaxWallClockMs)) && Number(wallBudget.totalMaxWallClockMs) > 0;
  const totalImminent = hasTotal
    && Number(wallBudget.totalMaxWallClockMs) >= MIN_NEW_NODE_BUDGET_FLOOR_MS
    && Number(wallBudget.totalRemainingWallMs ?? Infinity) < MIN_NEW_NODE_WALL_MS;
  const windowImminent = hasWindow
    && Number(wallBudget.windowMaxWallClockMs) >= MIN_NEW_NODE_BUDGET_FLOOR_MS
    && Number(wallBudget.windowRemainingWallMs ?? Infinity) < MIN_NEW_NODE_WALL_MS;
  if (totalImminent) return 'maxTotalWallClock';
  if (windowImminent) return 'maxWallClock';
  if (!hasWindow && !hasTotal) {
    const maxMs = Number(wallBudget.maxWallClockMs ?? 0);
    const remMs = Number(wallBudget.remainingWallMs ?? Infinity);
    if (maxMs >= MIN_NEW_NODE_BUDGET_FLOOR_MS && remMs < MIN_NEW_NODE_WALL_MS) {
      return wallBudget.limitingBudget === 'total' ? 'maxTotalWallClock' : 'maxWallClock';
    }
  }
  return null;
}

export function minWallRemainingRatio(wallBudget) {
  if (!wallBudget || wallBudget.configured !== true) return null;
  const candidates = [Number(wallBudget.remainingRatio)];
  if (Number.isFinite(Number(wallBudget.windowMaxWallClockMs)) && Number(wallBudget.windowMaxWallClockMs) > 0) {
    candidates.push(Number(wallBudget.windowRemainingRatio));
  }
  if (Number.isFinite(Number(wallBudget.totalMaxWallClockMs)) && Number(wallBudget.totalMaxWallClockMs) > 0) {
    candidates.push(Number(wallBudget.totalRemainingRatio));
  }
  const finite = candidates.filter((v) => Number.isFinite(v));
  return finite.length > 0 ? Math.min(...finite) : null;
}

/**
 * Shared final wrap-up predicate used by both L1 Lead planning and autonomous
 * recovery so both layers enter final wrap-up consistently (no new speculative
 * optimization nudges or `alternative` branches once wrap-up is active).
 */
export function isFinalWrapUpActive(project, wallBudget, policyOverride = null) {
  const policy = policyOverride ?? project?.autoState?.autonomy ?? null;
  const optimizeMode = policy?.goalPolicy === 'optimize';
  if (!optimizeMode) return false;
  const guidanceWrapUp = policy?.watchdogGuidance?.wrapUp === true
    || project?.autoState?.autonomy?.watchdogGuidance?.wrapUp === true;
  if (guidanceWrapUp) return true;
  const ratio = minWallRemainingRatio(wallBudget);
  return ratio !== null && ratio <= 0.10;
}

export function isAutoSpendBudgetExhausted(project) {
  const autoCfg = project?.config?.auto ?? {};
  const maxTokens = Number(autoCfg.maxTokens);
  if (Number.isFinite(maxTokens) && maxTokens > 0 && (Number(project?.counters?.tokensUsed) || 0) >= maxTokens) return true;
  const maxCost = Number(autoCfg.maxCostUsd);
  if (Number.isFinite(maxCost) && maxCost > 0 && (Number(project?.counters?.costUsd) || 0) >= maxCost) return true;
  return false;
}

export function isCappedDrainPaused(project, now = Date.now()) {
  if (project?.mode !== 'auto') return false;
  const autoState = project.autoState;
  if (!autoState || autoState.status !== 'paused') return false;
  if (!CAPPED_DRAIN_PAUSE_REASONS.has(autoState.pauseReason)) return false;
  if (!autoState.cappedDrainBootId || !liveAutoBootIds.has(autoState.cappedDrainBootId)) return false;
  const autoCfg = project.config?.auto ?? {};
  const maxCycles = Number(autoCfg.maxCycles);
  if (Number.isFinite(maxCycles) && maxCycles > 0 && (Number(autoState.cycles) || 0) >= maxCycles) return false;
  const maxWindow = Number(autoCfg.maxWallClockMs);
  if (Number.isFinite(maxWindow) && maxWindow > 0 && currentAutoWindowWallMs(autoState, now) >= maxWindow) return false;
  const maxTotal = Number(autoCfg.maxTotalWallClockMs);
  if (Number.isFinite(maxTotal) && maxTotal > 0 && currentAutoActiveWallMs(autoState, now) >= maxTotal) return false;
  if (isAutoSpendBudgetExhausted(project)) return false;
  return true;
}

export function isAutoGenerationCurrent(project, generation, now = Date.now()) {
  if (generation == null) return true;
  if (project?.id && isAutoGenerationRevoked(project.id, generation)) return false;
  if (project?.mode !== 'auto') return false;
  const autoState = project.autoState;
  if (!autoState || autoState.status === 'off') return false;
  if ((autoState.startedAt ?? 0) !== generation) return false;
  // A persisted running/waiting bootId from a previous process must not grant
  // leases (e.g. via boot-time leasePump) until this process explicitly restores
  // or resumes the project.
  if (autoState.bootId && !liveAutoBootIds.has(autoState.bootId)) return false;
  if (autoState.strategy === 'autonomous'
    && autoState.autonomy?.goalReached === true
    && autoState.autonomy?.goalPolicy === 'stop') {
    return false;
  }
  if (autoState.status === 'paused') return isCappedDrainPaused(project, now);
  if (isAutoSpendBudgetExhausted(project)) return false;
  return true;
}

/**
 * Already-running worker nodes may still execute on-demand `gpu_job_run` calls
 * while auto planning is `paused` (e.g. `pauseReason: 'maxCycles'`, `maxNodes`,
 * `idle_limit`), provided the auto generation was not explicitly stopped/revoked,
 * still belongs to this live process, and has not exceeded its spend or wall-clock
 * budget. New planned nodes still use the stricter `isAutoGenerationCurrent`.
 */
export function isAutoGenerationAliveForRunningNode(project, generation, now = Date.now()) {
  if (generation == null) return true;
  if (project?.id && isAutoGenerationRevoked(project.id, generation)) return false;
  if (project?.mode !== 'auto') return false;
  const autoState = project.autoState;
  if (!autoState || autoState.status === 'off') return false;
  if ((autoState.startedAt ?? 0) !== generation) return false;
  if (autoState.bootId && !liveAutoBootIds.has(autoState.bootId)) return false;
  if (autoState.strategy === 'autonomous'
    && autoState.autonomy?.goalReached === true
    && autoState.autonomy?.goalPolicy === 'stop') {
    return false;
  }
  if (isAutoSpendBudgetExhausted(project)) return false;
  const autoCfg = project.config?.auto ?? {};
  const maxWindow = Number(autoCfg.maxWallClockMs);
  if (Number.isFinite(maxWindow) && maxWindow > 0 && currentAutoWindowWallMs(autoState, now) >= maxWindow) return false;
  const maxTotal = Number(autoCfg.maxTotalWallClockMs);
  if (Number.isFinite(maxTotal) && maxTotal > 0 && currentAutoActiveWallMs(autoState, now) >= maxTotal) return false;
  return true;
}

/** An autonomous decision must belong to a live, funded planning window.
 * Unlike a queued worker, it may never start in waiting or capped-drain mode. */
export function isAutonomousRunCurrent(project, generation, now = Date.now()) {
  const state = project?.autoState;
  if (generation == null || state?.strategy !== 'autonomous' || state.status !== 'running'
      || !isAutoGenerationCurrent(project, generation, now)) return false;
  const limits = project.config?.auto ?? {};
  return (state.cycles ?? 0) < (limits.maxCycles ?? 50)
    && currentAutoWindowWallMs(state, now) < (limits.maxWallClockMs ?? 72 * 60 * 60 * 1000)
    && !(limits.maxTotalWallClockMs > 0 && currentAutoActiveWallMs(state, now) >= limits.maxTotalWallClockMs);
}

export function requestForProject(project, node, cluster, { autoGeneration } = {}) {
  if (!project || !node || node.projectId !== project.id) throw new LabError('node_not_found', 'Unknown project/node scope.', 404);
  if (!isAutoGenerationCurrent(project, autoGeneration)) throw new LabError('auto_stopped', 'This auto run is no longer active.', 409);
  const config = project.config ?? {};
  validateExecutionDemand(config, node, { checkPools: true });
  const req = defaultRequestFor(project.id, node);
  const mode = config.executionMode ?? (req.sandboxProfile ? 'opensandbox' : cluster?.enabled || req.machines > 1 ? 'cluster' : 'local');
  req.walltimeMs ??= (config.nodeTimeoutMinutes ?? 60) * 60000;
  if (autoGeneration != null) req.autoGeneration = autoGeneration;
  req.executionMode = mode;
  if (config.devicePolicy) req.devicePolicy = structuredClone(config.devicePolicy);
  // The coordinator grants GPUs, not CPU tickets. CPU requests still go
  // through this project's shared Host budget; no zero-GPU cluster calls.
  req.brokerId = mode === 'opensandbox' ? 'sandbox-admission'
    : mode === 'cluster' && req.amount > 0 ? 'cluster' : 'local-pool';
  if (req.brokerId !== 'cluster') {
    req.placement = 'local';
    return req;
  }
  if (!cluster?.enabled) throw new LabError('cluster_unavailable', 'Cluster is not enabled. Local GPU fallback is disabled.', 409);
  const status = cluster.getStatus?.() ?? {};
  const placement = cluster.placementMode ?? status.fleet?.placementMode ?? 'local';
  const fleet = req.machines > 1 || node.placement === 'fleet' || placement === 'fleet'
    || (placement === 'auto' && !status.devices?.length);
  if (fleet && !(cluster.fleetEnabled ?? status.fleet?.enabled)) throw new LabError('fleet_unavailable', 'This request requires an enabled remote GPU fleet.', 409);
  if (fleet && node.execution?.driver && node.execution.driver !== 'dsh') throw new LabError('unsupported', 'Fleet nodes require the DSH driver.', 409);
  if (!fleet && config.executionMode === 'cluster' && Array.isArray(status.devices) && !status.devices.length) {
    throw new LabError('cluster_inventory_empty', 'No local GPUs registered with Cluster. Register devices or configure Fleet before starting.', 409);
  }
  if (req.devicePolicy) {
    if (fleet) throw new LabError('device_policy_unsupported', 'Pinned devices require local Cluster placement.', 409);
    if (!status.deviceSelection) throw new LabError('device_policy_unsupported', 'This coordinator has not advertised physical device selection.', 409);
    req.deviceMap = clusterDeviceMap(status, req.devicePolicy);
    if (req.deviceMap.length < req.amount) throw new LabError('device_unavailable', 'Requested physical cards are not registered on this machine.',409);
    req.allowedDeviceIds = req.deviceMap.map(row=>row.id);
  }
  req.placement = fleet ? 'fleet' : 'local';
  if (fleet) {
    const fleetMachines = typeof cluster.getFleetMachines === 'function'
      ? cluster.getFleetMachines()
      : (Array.isArray(status?.fleet?.machines) ? status.fleet.machines : null);
    const baseConstraints = config.placementPolicy?.spec ?? req.constraints;
    if (Array.isArray(fleetMachines)) {
      const configuredIds = [...new Set(
        fleetMachines.map((machine) => machine?.machineId).filter((id) => typeof id === 'string' && id.trim() !== ''),
      )];
      if (configuredIds.length === 0) {
        throw new LabError('fleet_unavailable', 'No configured remote fleet machines are available on this Host.', 409);
      }
      const nextConstraints = baseConstraints && typeof baseConstraints === 'object'
        ? structuredClone(baseConstraints)
        : {};
      const nextRequire = nextConstraints.require && typeof nextConstraints.require === 'object' && !Array.isArray(nextConstraints.require)
        ? { ...nextConstraints.require }
        : {};
      const configuredSet = new Set(configuredIds);
      const explicitIds = Array.isArray(nextRequire.machineIds)
        ? nextRequire.machineIds.filter((id) => typeof id === 'string' && id.trim() !== '')
        : [];
      const allowedIds = explicitIds.length > 0
        ? [...new Set(explicitIds.filter((id) => configuredSet.has(id)))]
        : configuredIds;
      const excludedSet = new Set(
        Array.isArray(nextRequire.excludeMachineIds) ? nextRequire.excludeMachineIds : [],
      );
      const eligibleIds = allowedIds.filter((id) => !excludedSet.has(id));
      if (allowedIds.length === 0 || eligibleIds.length === 0) {
        throw new LabError('fleet_machine_unavailable', 'No configured Fleet machine matches the placement machine constraints.', 409);
      }
      if (req.machines > eligibleIds.length) {
        throw new LabError(
          'fleet_machine_unavailable',
          `Requested ${req.machines} Fleet machines, but only ${eligibleIds.length} configured Fleet machine(s) match the placement constraints.`,
          409,
        );
      }
      nextRequire.machineIds = allowedIds;
      nextConstraints.require = nextRequire;
      req.constraints = nextConstraints;
    } else {
      req.constraints = baseConstraints ? structuredClone(baseConstraints) : null;
    }
  } else {
    req.constraints = null;
  }
  req.coordinatorPriority = config.clusterPriority ?? 0;
  return req;
}
