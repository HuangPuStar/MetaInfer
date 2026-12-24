/**
 * Shared resource-needs normalization, GPU demand mapping, timebox clamping,
 * and gpuMode transition planning for all Host project/node creation, edit,
 * proposal, approval, merge, recovery, and retry paths.
 */
import { LabError } from './git-engine.js';
import { supportsOnDemandGpu, validateExecutionDemand } from './execution.js';
export { supportsOnDemandGpu };
import { holdsResources, sandboxAdmissionBlock } from './sandbox-state.js';

export const RESOURCE_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/;
export const FORBIDDEN_RESOURCE_KEYS = Object.freeze(new Set([
  '__proto__',
  'prototype',
  'constructor',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
]));
export const MAX_GPU_PER_NODE = 64;
export const MAX_MACHINES_PER_NODE = 8;

export function isValidResourceKey(key) {
  return typeof key === 'string'
    && RESOURCE_KEY_RE.test(key)
    && !FORBIDDEN_RESOURCE_KEYS.has(key)
    && !(key in Object.prototype);
}

function isStrictInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

/**
 * Normalize resource needs from any supported wire representation:
 * - `undefined` / `null` -> `{}`
 * - plain object `{ gpu: 2, machines: 1 }`
 * - array of `{ key, amount }` or string shorthand `["gpu"]` (treated as amount=1)
 *
 * Strictly rejects booleans, floats, NaN/Infinity, inherited prototype keys
 * (`constructor`, `toString`, `__proto__`), duplicate keys in arrays,
 * `machines: 0`, unknown pool keys, and amounts exceeding `config.resourcePools`.
 */
export function normalizeResourceNeeds(raw, project, { keepZeroGpu = false } = {}) {
  if (raw === undefined || raw === null) return { needs: {}, error: null, code: null };
  const pools = project?.config?.resourcePools && typeof project.config.resourcePools === 'object'
    ? project.config.resourcePools
    : {};
  const available = Object.keys(pools);
  const availHint = available.length > 0 ? available.join(', ') : 'none';
  const needs = {};
  const seen = new Set();

  const entries = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') {
        const key = item.trim();
        if (!key) {
          return { needs: {}, code: 'invalid_needs', error: 'needs entry resource key must be a non-empty string' };
        }
        entries.push([key, 1]);
      } else if (item && typeof item === 'object' && !Array.isArray(item)) {
        if (typeof item.key !== 'string' || !item.key.trim()) {
          return { needs: {}, code: 'invalid_needs', error: 'needs entry must be {key, amount} with a non-empty string key' };
        }
        entries.push([item.key.trim(), item.amount]);
      } else {
        return { needs: {}, code: 'invalid_needs', error: 'needs array entries must be {key, amount} or a resource key string' };
      }
    }
  } else if (typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw)) {
      entries.push([String(key).trim(), value]);
    }
  } else {
    return { needs: {}, code: 'invalid_needs', error: 'needs must be an object like {"gpu": 1} or an array of {key, amount}' };
  }

  for (const [name, value] of entries) {
    if (!isValidResourceKey(name)) {
      return { needs: {}, code: 'invalid_needs', error: `invalid resource name: ${name}` };
    }
    if (seen.has(name)) {
      return { needs: {}, code: 'invalid_needs', error: `duplicate resource key in needs: ${name}` };
    }
    seen.add(name);
    if (!isStrictInt(value)) {
      return { needs: {}, code: 'invalid_needs', error: `resource ${name} must be an integer (got ${JSON.stringify(value)})` };
    }
    if (name === 'machines') {
      if (value < 1 || value > MAX_MACHINES_PER_NODE) {
        return { needs: {}, code: 'invalid_needs', error: `needs[machines] must be 1..${MAX_MACHINES_PER_NODE}` };
      }
      needs.machines = value;
      continue;
    }
    if (value < 0) {
      return { needs: {}, code: 'invalid_needs', error: `resource ${name} must be a non-negative integer` };
    }
    if (name === 'gpu' && value > MAX_GPU_PER_NODE) {
      return { needs: {}, code: 'invalid_needs', error: `resource gpu must be an integer 0..${MAX_GPU_PER_NODE}` };
    }
    if (value === 0) {
      if (name === 'gpu' && (Object.hasOwn(pools, 'gpu') || available.length === 0)) {
        if (keepZeroGpu) needs.gpu = 0;
        continue;
      }
      if (!Object.hasOwn(pools, name)) {
        return {
          needs: {},
          code: 'resource_not_available',
          error: `unknown resource: ${name} (available: ${availHint}; add it to config.resourcePools or omit needs to use the default pool)`,
        };
      }
      continue;
    }
    if (!Object.hasOwn(pools, name)) {
      return {
        needs: {},
        code: 'resource_not_available',
        error: `unknown resource: ${name} (available: ${availHint}; add it to config.resourcePools or omit needs to use the default pool)`,
      };
    }
    const total = Number(pools[name] ?? 0);
    if (!Number.isFinite(total) || value > total) {
      return {
        needs: {},
        code: 'resource_not_available',
        error: `needs ${name}=${value} exceeds pool ${name}=${total}`,
      };
    }
    needs[name] = value;
  }

  return { needs, error: null, code: null };
}

/**
 * Default `gpuMode` for a brand-new project when caller did not specify one.
 * Compatible local/local-cluster single-machine DSH projects default to
 * `on_demand` so planning/thinking models do not hold GPUs. Existing projects
 * are never silently migrated here.
 */
export function defaultGpuModeForNewProject({ config, rootExecution = null, rootSpecs = [], cluster = null } = {}) {
  if (!config || typeof config !== 'object') return 'node_lifetime';
  if (config.executionMode === 'opensandbox') return 'node_lifetime';
  if (config.workerSandboxMode === 'read-only') return 'node_lifetime';
  if (config.devicePolicy !== null && config.devicePolicy !== undefined) return 'node_lifetime';
  const executions = Array.isArray(rootSpecs) && rootSpecs.length > 0
    ? rootSpecs.map((spec) => spec?.execution ?? rootExecution).filter(Boolean)
    : (rootExecution ? [rootExecution] : []);
  if (executions.some((ex) => ex?.sandboxProfile !== undefined && ex?.sandboxProfile !== null)) {
    return 'node_lifetime';
  }
  if (executions.length > 0 && !executions.some((ex) => (ex?.driver ?? 'dsh') === 'dsh')) {
    return 'node_lifetime';
  }
  if (Array.isArray(rootSpecs) && rootSpecs.some((spec) => Number(spec?.needs?.machines ?? 1) > 1)) {
    return 'node_lifetime';
  }
  if (config.executionMode === 'cluster') {
    const status = cluster?.getStatus?.() ?? {};
    const placementMode = cluster?.placementMode ?? status?.fleet?.placementMode ?? 'local';
    const localDevices = Array.isArray(status?.devices) ? status.devices.length : 0;
    if (cluster?.enabled !== true || placementMode === 'fleet' || localDevices === 0) {
      return 'node_lifetime';
    }
  }
  return 'on_demand';
}

/**
 * Resolve final `{ needs, requestedGpu, cpuOnly }` for a node before persistence.
 * Enforces `cpuOnly` vs GPU conflict, rejects `on_demand` + `machines > 1`
 * upfront, strips spurious `machines: 1` on single-machine `on_demand` nodes,
 * and validates GPU demand against `config.resourcePools`.
 */
export function resolveNodeGpuDemand(projectOrConfig, {
  needs = {},
  requestedGpu = 0,
  cpuOnly = undefined,
  execution = null,
  kind = 'experiment',
} = {}) {
  const config = projectOrConfig?.config ?? projectOrConfig ?? {};
  const hasPoolsObject = Boolean(config?.resourcePools && typeof config.resourcePools === 'object');
  const pools = hasPoolsObject ? config.resourcePools : {};
  const nextNeeds = { ...(needs && typeof needs === 'object' ? needs : {}) };
  const rawGpu = nextNeeds.gpu === undefined ? 0 : Number(nextNeeds.gpu);
  const rawRequested = requestedGpu === undefined || requestedGpu === null ? 0 : Number(requestedGpu);
  if (!Number.isSafeInteger(rawGpu) || rawGpu < 0) {
    throw new LabError('bad_request', 'needs.gpu must be a non-negative integer', 400);
  }
  if (!Number.isSafeInteger(rawRequested) || rawRequested < 0) {
    throw new LabError('bad_request', 'requestedGpu must be a non-negative integer', 400);
  }
  if (cpuOnly !== undefined && typeof cpuOnly !== 'boolean') {
    throw new LabError('bad_request', 'cpuOnly must be a boolean', 400);
  }
  const effectiveGpu = rawGpu > 0 ? rawGpu : rawRequested;
  if (cpuOnly === true && effectiveGpu > 0) {
    throw new LabError('bad_request', 'CPU-only nodes cannot request GPU resources.', 400);
  }
  const machines = nextNeeds.machines === undefined ? 1 : Number(nextNeeds.machines);
  if (!Number.isSafeInteger(machines) || machines < 1 || machines > MAX_MACHINES_PER_NODE) {
    throw new LabError('bad_request', `needs.machines must be an integer 1..${MAX_MACHINES_PER_NODE}`, 400);
  }
  const onDemand = supportsOnDemandGpu(config, execution, kind);
  if (config?.gpuMode === 'on_demand' && config?.workerSandboxMode === 'read-only'
    && effectiveGpu > 0 && (execution?.driver ?? 'dsh') === 'dsh'
    && kind !== 'merge' && kind !== 'gpu_job') {
    throw new LabError(
      'bad_request',
      'on_demand GPU jobs are disabled when workerSandboxMode is read-only; switch workerSandboxMode, use node_lifetime, or create a CPU-only node.',
      400,
    );
  }
  if (onDemand && machines > 1) {
    throw new LabError(
      'bad_request',
      'on_demand GPU mode supports single-machine nodes only; use node_lifetime for multi-machine/Fleet jobs.',
      400,
    );
  }
  if (onDemand && nextNeeds.machines === 1) {
    delete nextNeeds.machines;
  }
  if (effectiveGpu > 0) {
    if (hasPoolsObject) {
      if (!Object.hasOwn(pools, 'gpu')) {
        throw new LabError(
          'resource_not_available',
          `unknown resource: gpu (available: ${Object.keys(pools).join(', ') || 'none'}; add gpu to config.resourcePools or omit gpu needs)`,
          400,
        );
      }
      const poolGpu = Number(pools.gpu ?? 0);
      if (effectiveGpu > poolGpu) {
        throw new LabError('resource_not_available', `needs gpu=${effectiveGpu} exceeds pool gpu=${poolGpu}`, 400);
      }
    }
    if (effectiveGpu > MAX_GPU_PER_NODE) {
      throw new LabError('bad_request', `resource gpu must be an integer 0..${MAX_GPU_PER_NODE}`, 400);
    }
  }
  if (cpuOnly === true) {
    delete nextNeeds.gpu;
    return { needs: nextNeeds, requestedGpu: 0, cpuOnly: true };
  }
  if (onDemand && effectiveGpu > 0) {
    nextNeeds.gpu = 0;
    return { needs: nextNeeds, requestedGpu: effectiveGpu, cpuOnly: false };
  }
  if (!onDemand) {
    if (effectiveGpu > 0) {
      nextNeeds.gpu = effectiveGpu;
    } else if (nextNeeds.gpu === 0) {
      delete nextNeeds.gpu;
    }
    return { needs: nextNeeds, requestedGpu: 0, cpuOnly: false };
  }
  if (nextNeeds.gpu === 0) delete nextNeeds.gpu;
  return { needs: nextNeeds, requestedGpu: 0, cpuOnly: false };
}

/**
 * Validate and resolve an explicit or default node timebox in minutes,
 * strictly enforcing `1 .. config.maxNodeTimeoutMinutes`.
 */
export function resolveNodeTimeboxMinutes(config, rawMinutes, field = 'timeboxMinutes') {
  const maxMinutes = Math.max(1, Number(config?.maxNodeTimeoutMinutes ?? 240));
  const fallback = Math.min(maxMinutes, Math.max(1, Number(config?.nodeTimeoutMinutes ?? 60)));
  if (rawMinutes === undefined) return fallback;
  if (!isStrictInt(rawMinutes) || rawMinutes < 1 || rawMinutes > maxMinutes) {
    throw new LabError(
      'bad_request',
      `${field} must be an integer between 1 and ${maxMinutes} (got ${JSON.stringify(rawMinutes)})`,
      400,
    );
  }
  return rawMinutes;
}

/**
 * Validate and plan atomic node migrations when an existing project switches
 * `config.gpuMode` (`node_lifetime` <-> `on_demand`). Refuses unsafe switches
 * while any node or GPU job is active, queued, claimed, or unconfirmed.
 */
export function planGpuModeTransition(project, nextConfig, allNodes) {
  const prevMode = project?.config?.gpuMode ?? 'node_lifetime';
  const nextMode = nextConfig?.gpuMode ?? 'node_lifetime';
  if (prevMode === nextMode) return { mutations: [] };

  const nodes = Array.isArray(allNodes) ? allNodes : [];
  for (const node of nodes) {
    if (!node) continue;
    const unsettled = node.cleanup?.verifiedClean === false
      || node.hostBudgetCleanup?.verifiedClean === false
      || node.termination?.verifiedClean === false;
    if (holdsResources(node) || node.claim || node.admission || node.lease
      || node.hostBudgetReservation || node.hostBudgetGate || node.resourceWait
      || sandboxAdmissionBlock(node) || unsettled) {
      throw new LabError(
        'execution_in_use',
        'Stop and reconcile all running, queued, or unsettled nodes and GPU jobs before changing gpuMode.',
        409,
      );
    }
  }

  const mutations = [];
  const now = Date.now();
  for (const rawNode of nodes) {
    if (!rawNode || rawNode.archivedAt || rawNode.kind === 'gpu_job') continue;
    if (rawNode.status !== 'planned' && rawNode.status !== 'proposed') continue;
    const demand = resolveNodeGpuDemand(nextConfig, {
      needs: rawNode.needs,
      requestedGpu: rawNode.requestedGpu,
      cpuOnly: rawNode.cpuOnly,
      execution: rawNode.execution,
      kind: rawNode.kind ?? 'experiment',
    });
    const migrated = structuredClone(rawNode);
    migrated.needs = demand.needs;
    if (demand.requestedGpu > 0) migrated.requestedGpu = demand.requestedGpu;
    else delete migrated.requestedGpu;
    if (demand.cpuOnly) migrated.cpuOnly = true;
    else delete migrated.cpuOnly;
    validateExecutionDemand(nextConfig, migrated);
    const sameNeeds = JSON.stringify(migrated.needs ?? {}) === JSON.stringify(rawNode.needs ?? {});
    const sameReq = Number(migrated.requestedGpu ?? 0) === Number(rawNode.requestedGpu ?? 0);
    const sameCpu = Boolean(migrated.cpuOnly) === Boolean(rawNode.cpuOnly);
    if (!sameNeeds || !sameReq || !sameCpu) {
      migrated.timestamps = { ...(migrated.timestamps ?? {}), lastActivityAt: now };
      mutations.push({
        op: 'node.put',
        node: migrated,
        eventType: 'node/edited',
        eventData: { reason: 'gpu_mode_changed', from: prevMode, to: nextMode },
      });
    }
  }

  return { mutations };
}
