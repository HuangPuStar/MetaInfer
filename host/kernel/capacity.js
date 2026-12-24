import { candidates } from '../dispatch/device-policy.js';
import { holdsResources } from '../sandbox-state.js';
/**
 * Resource arithmetic shared by the auto driver and the Host status surface.
 *
 * Local capacity is `config.resourcePools` minus `resourcesHeld` of running
 * nodes, capped by `config.maxRunningNodes`; in cluster mode the coordinator's
 * free GPU count is the authority and the project GPU quota caps it further.
 * Pure: every input is passed in.
 */

/** @param {object} project @param {object[]} nodes */
export function capacityOf(project, nodes, cluster = null) {
  const running = nodes.filter((node) => node.status === 'running' && node.kind !== 'gpu_job');
  // Count a pending admission and a terminal cleanup hold once each, just as
  // the Host budget does. A display-only wait with no reservation is free.
  // GPU job child nodes do not consume an LLM worker slot (`maxRunningNodes`),
  // but their held GPUs DO count against resourcePools / free.gpu below.
  const occupied = nodes.filter(n => {
    if (n.kind === 'gpu_job') return false;
    if (holdsResources(n) || n.hostBudgetReservation || n.lease || n.resourcesHeld) return true;
    // A preflight marker without a permit is not a reservation. Keep the
    // gate itself (it still prevents dispatch), and count any actual owner.
    if (n.status === 'planned' && n.sandboxGate && !n.claim && !n.sandbox
      && n.admission?.broker === 'sandbox-admission' && !n.admission.leaseId && !n.admission.resources) return false;
    return Boolean(n.admission);
  });
  const resourceHolders = nodes.filter((n) => {
    if (n.kind === 'gpu_job') {
      return Boolean(n.status === 'running' || n.lease || n.resourcesHeld || n.termination?.verifiedClean === false);
    }
    return occupied.includes(n);
  });
  const held = {};
  for (const node of resourceHolders) {
    for (const [key, amount] of Object.entries(node.resourcesHeld ?? node.hostBudgetReservation?.resources ?? node.admission?.resources ?? node.lease?.resources ?? node.needs ?? {})) {
      if (key === 'machines') continue;
      held[key] = (held[key] ?? 0) + amount;
    }
  }
  const free = {};
  for (const [key, total] of Object.entries(project.config?.resourcePools ?? {})) {
    free[key] = Math.max(0, total - (held[key] ?? 0));
  }
  const canStart = occupied.length < (project.config?.maxRunningNodes ?? 4);
  const selected = project.config?.executionMode;
  // Old projects with only isolated workers also do not consume coordinator slots.
  const usesCluster = selected ? selected === 'cluster' : !nodes.length || nodes.some(n => !n.execution?.sandboxProfile);
  if (selected === 'cluster' && !cluster?.enabled) free.gpu = 0;
  if (usesCluster && cluster?.enabled === true) {
    const status = cluster.getStatus?.() ?? {};
    const gpuFree = Number(status.pools?.gpu?.free);
    if (Number.isFinite(gpuFree)) free.gpu = Math.min(free.gpu ?? 0, Math.max(0, gpuFree));
  }
  const allowed = candidates(project.config?.devicePolicy);
  if (allowed.length) free.gpu = Math.min(free.gpu ?? 0, Math.max(0, allowed.length - (held.gpu ?? 0)));
  // GPU saturation never blocks a CPU-only request with a free worker slot.
  return { runningCount: running.length, occupiedCount: occupied.length, held, free, canStart };
}

/** @returns {boolean} whether this node's needs fit the free pools right now. */
export function nodeFits(node, capacity) {
  if (!capacity.canStart) return false;
  return Object.entries(node.needs ?? {}).every(([key, amount]) => key === 'machines' || (capacity.free?.[key] ?? 0) >= amount);
}

/** @returns {boolean} whether any of the candidates fits. */
export function anyFits(nodes, capacity) {
  return nodes.some((node) => nodeFits(node, capacity));
}

/** Machine-readable reason a node cannot start now, or null when it fits. */
export function blockingReason(node, capacity, project) {
  if ((capacity.occupiedCount ?? capacity.runningCount ?? 0) >= (project?.config?.maxRunningNodes ?? 4)) return 'max_running';
  for (const [key, amount] of Object.entries(node.needs ?? {})) {
    if (key === 'machines') continue;
    const free = capacity.free?.[key] ?? 0;
    if (amount > free) return `pool_${key}`;
  }
  return null;
}
