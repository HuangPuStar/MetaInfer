/**
 * Compact DAG snapshots for the advisor (review board) and scheduler.
 * Host recomputes validation from the same views; agents only propose.
 */
import { createHash } from 'node:crypto';
import { runnableQueue } from './kernel/runnable.js';
import { buildContextPayload, enforceByteBudget, CONTEXT_BUDGET_BYTES } from './context/payload.js';

export function promptHash(prompt) {
  return createHash('sha1').update(String(prompt ?? '').replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 12);
}

function truncate(value, limit) {
  const text = typeof value === 'string' ? value : '';
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function finiteTime(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return null;
}

function localDeviceKey(machineId, rawId) {
  const text = String(rawId ?? '').trim();
  if (!text) return '';
  const prefix = `${machineId}:`;
  return text.startsWith(prefix) ? text.slice(prefix.length) : text;
}

function resolveLeasedDeviceOwner(rawId, fallbackMachineId, knownMachineIds) {
  const text = String(rawId ?? '').trim();
  if (!text) return null;
  let matchedMachine = null;
  for (const mid of knownMachineIds) {
    if (text.startsWith(`${mid}:`) && (matchedMachine === null || mid.length > matchedMachine.length)) {
      matchedMachine = mid;
    }
  }
  if (matchedMachine !== null) {
    return { machineId: matchedMachine, localId: text.slice(matchedMachine.length + 1) };
  }
  if (typeof fallbackMachineId === 'string' && fallbackMachineId.length > 0) {
    return { machineId: fallbackMachineId, localId: localDeviceKey(fallbackMachineId, text) };
  }
  return null;
}

function leasedDevicesByMachine(leases, knownMachineIds) {
  const byMachine = new Map();
  const mark = (machineId, rawId) => {
    const localId = localDeviceKey(machineId, rawId);
    if (!machineId || !localId) return;
    let set = byMachine.get(machineId);
    if (!set) { set = new Set(); byMachine.set(machineId, set); }
    set.add(localId);
  };
  for (const lease of leases ?? []) {
    if (!lease || typeof lease !== 'object') continue;
    const groups = Array.isArray(lease.machines)
      ? lease.machines.filter((group) => group && typeof group.machineId === 'string' && group.machineId.length > 0)
      : [];
    for (const group of groups) {
      for (const devId of group.deviceIds ?? []) mark(group.machineId, devId);
    }
    const singleGroupMachine = groups.length === 1 ? groups[0].machineId : null;
    for (const devId of lease.deviceIds ?? []) {
      if (groups.length > 1) {
        // When `lease.machines` already maps multiple machines, only attribute
        // top-level entries that explicitly carry a `<machineId>:` prefix so an
        // unprefixed local id from machine B is never misattributed to machine A.
        const owner = resolveLeasedDeviceOwner(devId, null, knownMachineIds);
        if (owner) mark(owner.machineId, owner.localId);
      } else {
        const owner = resolveLeasedDeviceOwner(devId, singleGroupMachine ?? lease.machineId, knownMachineIds);
        if (owner) mark(owner.machineId, owner.localId);
      }
    }
  }
  return byMachine;
}

function clusterSummary(cluster, project, running, now = Date.now()) {
  const projectMode = project?.config?.executionMode;
  if (projectMode === 'local' || projectMode === 'opensandbox') {
    return { enabled: false, mode: projectMode, authority: projectMode === 'opensandbox'
      ? 'OpenSandbox site and project quota' : 'local project resource pools only' };
  }
  const enabled = Boolean(cluster?.enabled);
  if (!enabled) {
    return {
      enabled: false,
      mode: cluster?.mode ?? 'local',
      authority: 'local project resource pools only',
    };
  }
  const status = cluster.getStatus?.() ?? {};
  const heldGpu = running.reduce(
    (sum, node) => sum + Math.max(0, Number(node.resourcesHeld?.gpu ?? 0)),
    0,
  );
  const machinesList = Array.isArray(status.machines) ? status.machines : [];
  const knownMachineIds = machinesList
    .map((machine) => (typeof machine?.machineId === 'string' ? machine.machineId : ''))
    .filter(Boolean);
  const leasedByMachine = leasedDevicesByMachine(status.leases, knownMachineIds);
  const fleetMachines = machinesList
    .filter((machine) => (machine.devices ?? []).length > 0)
    .map((machine) => {
      const machineLeased = leasedByMachine.get(machine.machineId);
      const free = (machine.devices ?? []).filter((device) => {
        const key = localDeviceKey(machine.machineId, device.id ?? device.localId);
        const alt = device.localId !== undefined ? localDeviceKey(machine.machineId, device.localId) : '';
        return !(machineLeased?.has(key) || (alt && machineLeased?.has(alt)));
      });
      return {
        machineId: machine.machineId,
        labels: machine.labels ?? {},
        online: machine.online === true,
        gpuModels: [...new Set((machine.devices ?? []).map((device) => device.model))],
        freeGpus: free.length,
        totalGpus: (machine.devices ?? []).length,
      };
    });
  const placementPolicy = project.config.placementPolicy?.spec
    ? {
        text: project.config.placementPolicy.text,
        summary: project.config.placementPolicy.summary ?? null,
        spec: project.config.placementPolicy.spec,
      }
    : null;
  const queue = (status.queue ?? [])
    .filter((item) => item.projectId === project.id)
    .slice(0, 10)
    .map((item) => ({
      position: item.position,
      nodeId: item.nodeId ?? null,
      amount: item.amount ?? 1,
      waitedMs: item.waitedMs ?? null,
    }));
  return {
    enabled: true,
    mode: status.mode ?? 'cluster',
    connected: status.connected === true,
    blocked: status.blocked === true,
    error: status.error ?? null,
    clusterId: status.clusterId ?? null,
    coordinatorId: status.coordinatorId ?? null,
    coordinatorUrl: status.coordinatorUrl ?? null,
    machineId: status.machineId ?? null,
    pools: status.pools ?? {},
    leases: (status.leases ?? [])
      .filter((lease) => lease.projectId === project.id)
      .map((lease) => ({
        leaseId: lease.leaseId,
        nodeId: lease.nodeId,
        machineId: lease.machineId,
        deviceIds: lease.deviceIds,
        expiresInMs: finiteTime(lease.expiresAt) !== null ? Math.max(0, lease.expiresAt - now) : null,
      })),
    project: {
      gpuHeld: heldGpu,
      gpuQuota: Number(project.config.resourcePools?.gpu ?? 0) || null,
    },
    fleet: status.fleet ?? { enabled: false },
    fleetMachines,
    placementPolicy,
    queueForThisProject: queue,
    authority:
      'the cluster coordinator is the final authority for whole-GPU admission; the scheduler only proposes which planned nodes should start, not which machine or whether a lease exists',
  };
}

/**
 * Advisor context (QA Q6): a bounded payload plus the few reviewer-specific
 * extras. The whole object is what the prompt embeds, so it is held to the same
 * byte budget as the payload itself — a 500-node DAG cannot grow the prompt.
 *
 * @param {object} store ProjectStore.
 * @param {object} project project record.
 * @param {object} [cluster]
 * @param {{ledgerReader?: object, now?: number, limits?: object}} [options]
 */
export function buildAdvisorSnapshot(store, project, cluster, options = {}) {
  const now = finiteTime(options.now) ?? Date.now();
  const nodes = store.listNodes(project.id);
  const ledger = options.ledgerReader?.view(project.id);
  const payload = buildContextPayload({
    project,
    nodes,
    ledger,
    now,
    limits: options.limits,
  });
  const pendingProposals = nodes
    .filter((node) => node.status === 'proposed')
    .slice(0, 5)
    .map((node) => {
      const createdAt = finiteTime(node.timestamps?.createdAt);
      return {
        nodeId: node.id,
        parentId: node.parentId,
        title: truncate(node.title, 160),
        promptHash: promptHash(node.prompt),
        ageMs: createdAt !== null ? Math.max(0, now - createdAt) : 0,
      };
    });
  const recentProposals = nodes
    .filter((node) => node.createdBy === 'advisor')
    .slice(-6)
    .map((node) => ({ parentId: node.parentId, title: truncate(node.title, 120), promptHash: promptHash(node.prompt) }));
  const summary = clusterSummary(cluster, project, nodes.filter((node) => node.status === 'running'), now);
  const snapshot = {
    ...payload,
    policy: {
      maxProposalsPerPass: project.config.advisor?.maxProposalsPerPass ?? 3,
      maxProposalsPerReviewer: project.config.advisor?.maxProposalsPerReviewer ?? 2,
      acceptMode: project.config.advisor?.acceptMode ?? 'auto',
    },
    pendingProposals,
    recentProposals,
    cluster: {
      enabled: summary.enabled === true,
      mode: summary.mode,
      blocked: summary.blocked === true,
      error: summary.error,
      machineId: summary.machineId,
      pools: summary.pools,
      project: summary.project,
      fleet: summary.fleet,
      queueForThisProject: (summary.queueForThisProject ?? []).slice(0, 5),
      fleetMachines: (summary.fleetMachines ?? []).slice(0, 6),
    },
  };
  return enforceByteBudget(snapshot, CONTEXT_BUDGET_BYTES);
}

/**
 * @param {object} store ProjectStore.
 * @param {object} project project record.
 */
const MAX_SCHEDULER_RUNNING = 20;
const MAX_SCHEDULER_PLANNED = 30;
const SCHEDULER_SNAPSHOT_MAX_BYTES = 24 * 1024;

export function buildSchedulerSnapshot(store, project, cluster, options = {}) {
  const now = finiteTime(options.now) ?? Date.now();
  const maxRunning = Math.max(1, Math.min(100, Number.isFinite(options.maxRunning) ? Math.floor(options.maxRunning) : MAX_SCHEDULER_RUNNING));
  const maxPlanned = Math.max(1, Math.min(100, Number.isFinite(options.maxPlanned) ? Math.floor(options.maxPlanned) : MAX_SCHEDULER_PLANNED));
  const maxBytes = Math.max(2048, Number.isFinite(options.maxBytes) ? Math.floor(options.maxBytes) : SCHEDULER_SNAPSHOT_MAX_BYTES);
  const nodes = store.listNodes(project.id);
  const runningAll = nodes.filter((node) => node.status === 'running');
  const running = runningAll.filter((node) => node.kind !== 'gpu_job');
  const planned = runnableQueue(nodes);
  const held = {};
  for (const node of runningAll) {
    for (const [key, amount] of Object.entries(node.resourcesHeld ?? {})) {
      held[key] = (held[key] ?? 0) + amount;
    }
  }
  const pools = project.config.resourcePools ?? {};
  const runningRows = running.slice(0, maxRunning).map((node) => {
    const startedAt = finiteTime(node.timestamps?.startedAt, node.startedAt);
    const lastActivityAt = finiteTime(node.timestamps?.lastActivityAt, node.timestamps?.lastEventAt, node.lastEventAt, startedAt);
    return {
      id: node.id,
      title: truncate(node.title, 160),
      needs: node.needs ?? {},
      startedAt,
      elapsedMs: startedAt !== null ? Math.max(0, now - startedAt) : null,
      lastActivityAt,
      lastActivityMs: lastActivityAt !== null ? Math.max(0, now - lastActivityAt) : null,
    };
  });
  const plannedRows = planned.slice(0, maxPlanned).map((node) => ({
    id: node.id,
    title: truncate(node.title, 160),
    promptExcerpt: truncate(node.prompt, 300),
    needs: node.needs ?? {},
    class: node.priority?.class ?? 'p2',
    parentTitle: node.parentId ? truncate(store.getNode(project.id, node.parentId)?.title ?? '', 120) || null : null,
    timeboxMinutes: Math.round((node.timeboxMs ?? 600_000) / 60_000),
    createdAt: node.timestamps?.createdAt ?? null,
  }));
  const snapshot = {
    project: { name: project.name, brief: truncate(project.brief, 1200) },
    resources: {
      // Legacy/local project pools. In cluster mode they act as optional per-project quota.
      pools,
      held,
      free: Object.fromEntries(Object.entries(pools).map(([key, total]) => [key, Math.max(0, total - (held[key] ?? 0))])),
      maxRunningNodes: project.config.maxRunningNodes,
      runningCount: running.length,
      note: 'GPU admission in cluster mode is decided by the cluster coordinator; this project snapshot is advisory for the scheduler.',
    },
    cluster: clusterSummary(cluster, project, running, now),
    running: runningRows,
    planned: plannedRows,
    _truncated: {
      running: running.length > runningRows.length ? { shown: runningRows.length, total: running.length } : null,
      planned: planned.length > plannedRows.length ? { shown: plannedRows.length, total: planned.length } : null,
    },
  };
  while (snapshot.planned.length > 0 && Buffer.byteLength(JSON.stringify(snapshot), 'utf8') > maxBytes) {
    snapshot.planned.pop();
    snapshot._truncated.planned = { shown: snapshot.planned.length, total: planned.length };
  }
  while (snapshot.running.length > 0 && Buffer.byteLength(JSON.stringify(snapshot), 'utf8') > maxBytes) {
    snapshot.running.pop();
    snapshot._truncated.running = { shown: snapshot.running.length, total: running.length };
  }
  return snapshot;
}
