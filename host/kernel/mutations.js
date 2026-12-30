/**
 * Kernel mutation reducers.
 *
 * Every state change in the Lab is expressed as a list of mutations that the
 * Executor applies atomically (see executor.js). A reducer takes the working
 * set of one commit and one mutation, validates it, changes the working set and
 * returns the events it produces. Each event carries the `effects` needed to
 * redo it during crash recovery, so the event log alone can rebuild the
 * records (design rule G2: events are the audit trail and the redo log).
 *
 * Reducers are pure with respect to I/O: they never touch the store.
 */
import { isDispatchableClass, isPriorityClass, normalizePriority } from './priority.js';
import { withActorKey } from './actors.js';

export const NODE_STATUSES = Object.freeze(['proposed', 'planned', 'running', 'completed', 'failed', 'cancelled']);

/**
 * Allowed status transitions. Derived from the status writes in runtime.js,
 * orchestrator.js, lab-service.js and reconcile.js at baseline 867d277:
 * - proposed -> planned (approveProposal, maybeAutoUpgrade), cancelled (reject)
 * - planned  -> running (start), failed (failStart), cancelled (cancel)
 * - running  -> completed | failed | cancelled
 * - completed -> running (follow-up message on a leaf), planned (prepareNewAttempt)
 * - failed / cancelled -> planned (retry / prepareNewAttempt)
 * WP P1.7 must re-verify this table against every migrated writer and tighten it.
 */
export const DEFAULT_TRANSITIONS = Object.freeze({
  proposed: ['planned', 'cancelled'],
  planned: ['running', 'failed', 'cancelled'],
  running: ['completed', 'failed', 'cancelled'],
  completed: ['running', 'planned'],
  failed: ['planned', 'running'],
  cancelled: ['planned'],
});

/** Default event type per target status (legacy event names are preserved). */
const TRANSITION_EVENT = Object.freeze({
  planned: 'node/planned',
  running: 'node/started',
  completed: 'node/completed',
  failed: 'node/failed',
  cancelled: 'node/cancelled',
});

/** Fields that only dedicated mutations may change. */
const NODE_PROTECTED_FIELDS = new Set(['id', 'status', 'rev', 'priority', 'claim']);
const PROJECT_PROTECTED_FIELDS = new Set(['id', 'counters', 'revision']);

export class MutationError extends Error {
  /**
   * @param {string} code stable machine-readable code
   * @param {string} message human-readable detail
   * @param {object} [detail]
   */
  constructor(code, message, detail = undefined) {
    super(message);
    this.name = 'MutationError';
    this.code = code;
    this.detail = detail;
  }
}

function requireString(value, field) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new MutationError('invalid_mutation', `${field} must be a non-empty string`);
  }
  return value;
}

function requirePlainObject(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new MutationError('invalid_mutation', `${field} must be an object`);
  }
  return value;
}

/** Parent ids of a node, accepting both the multi-parent and legacy single-parent form. */
export function parentIdsOf(node) {
  if (Array.isArray(node?.parentIds) && node.parentIds.length > 0) return node.parentIds;
  return node?.parentId ? [node.parentId] : [];
}

/**
 * Working set for one commit. Nodes are loaded lazily through `loadNode` and
 * deep-copied so a rejected commit never leaks partial changes into records the
 * store (or the projection) still references.
 */
export function createWorkingSet(project, loadNode, loadRun = null) {
  const nodes = new Map();
  const runs = new Map();
  const deleted = new Set();
  const touched = new Set();
  return {
    project: structuredClone(project),
    projectTouched: false,
    runs,
    getNode(nodeId) {
      if (deleted.has(nodeId)) return undefined;
      if (!nodes.has(nodeId)) {
        const stored = loadNode(nodeId);
        nodes.set(nodeId, stored ? structuredClone(stored) : undefined);
      }
      return nodes.get(nodeId);
    },
    putNode(node) {
      deleted.delete(node.id);
      nodes.set(node.id, node);
      touched.add(node.id);
    },
    deleteNode(nodeId) {
      nodes.delete(nodeId);
      deleted.add(nodeId);
      touched.add(nodeId);
    },
    getRun(runId) {
      if (!runs.has(runId)) {
        const stored = typeof loadRun === 'function' ? loadRun(runId) : undefined;
        runs.set(runId, stored ? structuredClone(stored) : undefined);
      }
      return runs.get(runId);
    },
    putRun(run) {
      if (run && typeof run.id === 'string') {
        runs.set(run.id, structuredClone(run));
      }
    },
    touchedNodeIds: () => [...touched],
    isDeleted: (nodeId) => deleted.has(nodeId),
    peekNode: (nodeId) => nodes.get(nodeId),
  };
}

function nodeEvent(type, node, data, effect) {
  return { type, nodeId: node.id, data, effects: [effect] };
}

/**
 * Safely merge incoming caller counters into authoritative working-set counters
 * so stale pre-lock snapshots never clobber tokensUsed, costUsd, cycles, or eventSeq.
 */
function mergeProjectCounters(currentRaw, incomingRaw, { allowNodeDecrement = false } = {}) {
  const current = currentRaw && typeof currentRaw === 'object' ? currentRaw : {};
  const incoming = structuredClone(incomingRaw);
  const nextCounters = {
    ...incoming,
    ...current,
  };
  if (Number.isFinite(Number(incoming.cycles))) {
    nextCounters.cycles = Math.max(Number(current.cycles) || 0, Number(incoming.cycles));
  }
  if (incoming.lastCycleAt !== undefined) {
    nextCounters.lastCycleAt = Number.isFinite(Number(incoming.lastCycleAt)) && Number.isFinite(Number(current.lastCycleAt))
      ? Math.max(Number(current.lastCycleAt), Number(incoming.lastCycleAt))
      : incoming.lastCycleAt;
  }
  if (Number.isFinite(Number(incoming.nextNodeSeq))) {
    nextCounters.nextNodeSeq = Math.max(Number(current.nextNodeSeq) || 0, Number(incoming.nextNodeSeq));
  }
  if (Number.isFinite(Number(incoming.nextGpuJobSeq))) {
    nextCounters.nextGpuJobSeq = Math.max(Number(current.nextGpuJobSeq) || 0, Number(incoming.nextGpuJobSeq));
  }
  if (Number.isFinite(Number(incoming.nodes))) {
    nextCounters.nodes = allowNodeDecrement
      ? Math.max(0, Number(incoming.nodes))
      : Math.max(Number(current.nodes) || 0, Number(incoming.nodes));
  }
  if (Number.isFinite(Number(incoming.eventSeq))) {
    nextCounters.eventSeq = Math.max(Number(current.eventSeq) || 0, Number(incoming.eventSeq));
  }
  if (current.tokensUsed !== undefined) nextCounters.tokensUsed = current.tokensUsed;
  if (current.costUsd !== undefined) nextCounters.costUsd = current.costUsd;
  return nextCounters;
}

const reducers = {
  'node.create'(ws, m, ctx) {
    const input = requirePlainObject(m.node, 'node');
    const id = requireString(input.id, 'node.id');
    if (ws.getNode(id)) throw new MutationError('conflict', `node ${id} already exists`);
    const status = input.status ?? 'planned';
    if (!NODE_STATUSES.includes(status)) throw new MutationError('invalid_mutation', `unknown status ${status}`);
    for (const parentId of parentIdsOf(input)) {
      if (!ws.getNode(parentId)) throw new MutationError('not_found', `parent ${parentId} does not exist`);
    }
    const node = structuredClone(input);
    node.status = status;
    if (ctx.causeId && !node.causeId) node.causeId = ctx.causeId;
    node.priority = normalizePriority(input.priority, { by: ctx.actor.id, at: ctx.now });
    const createdAt = input.timestamps?.createdAt ?? ctx.now;
    node.timestamps = {
      ...(input.timestamps ?? {}),
      createdAt,
      ...(status === 'planned' ? { plannedAt: input.timestamps?.plannedAt ?? createdAt, runnableAt: input.timestamps?.runnableAt ?? input.timestamps?.plannedAt ?? createdAt } : {}),
      updatedAt: ctx.now,
    };
    ws.putNode(node);
    const event = nodeEvent(m.eventType ?? 'node/created', node, m.eventData ?? { status }, { op: 'node.put', nodeId: id, node });
    if (m.counters && typeof m.counters === 'object') {
      const nextCounters = mergeProjectCounters(ws.project.counters, m.counters);
      ws.project.counters = nextCounters;
      ws.projectTouched = true;
      event.effects.push({ op: 'project.merge', set: { counters: structuredClone(nextCounters) } });
    }
    const events = [event];
    // B20: a new child is a vote that its parent is alive. Any pending curator
    // nomination to defer/close the parent is withdrawn in the same commit.
    // On-demand `gpu_job` child nodes are execution sub-runs, not DAG successors,
    // so they must never withdraw curator nominations on their parent.
    const parentIds = parentIdsOf(input);
    if (input.kind !== 'gpu_job' && parentIds.length > 0 && Array.isArray(ws.project.intents)) {
      let changed = false;
      for (const intent of ws.project.intents) {
        if (intent.status !== 'pending' || intent.kind !== 'curate') continue;
        if (!(intent.claim?.nominations ?? []).some((row) => parentIds.includes(row.nodeId))) continue;
        intent.status = 'withdrawn';
        intent.withdrawnAt = ctx.now;
        intent.withdrawnBy = { kind: 'system', id: 'node.create' };
        intent.withdrawReason = `child ${id} created under ${parentIds.join(',')}`;
        changed = true;
        events.push({
          type: 'nomination/withdrawn',
          nodeId: intent.target?.nodeId,
          data: { intentId: intent.id, nominationId: intent.id, reason: 'child_created', childId: id },
          effects: [{ op: 'project.merge', set: { intents: structuredClone(ws.project.intents) } }],
        });
      }
      if (changed) ws.projectTouched = true;
    }
    return events;
  },

  /**
   * Generic full-node replacement for migrated legacy writers (WP P1.7).
   * Prefer a targeted mutation (`node.transition`, `node.update`) for new code;
   * this op exists so runtime/GC/reconcile can move onto the single writer
   * without rewriting their state machines in the same commit.
   */
  'node.put'(ws, m, ctx) {
    const input = requirePlainObject(m.node, 'node');
    const id = requireString(input.id, 'node.id');
    const existing = ws.getNode(id);
    if (!existing) throw new MutationError('not_found', `node ${id} does not exist`);
    if (input.status !== undefined && !NODE_STATUSES.includes(input.status)) {
      throw new MutationError('invalid_mutation', `unknown status ${input.status}`);
    }
    const node = structuredClone(input);
    node.id = id;
    node.rev = existing.rev ?? 0;
    node.timestamps = { ...(node.timestamps ?? {}), updatedAt: ctx.now };
    // O8: the event cause is not enough — explain starts from the node pointer.
    if (ctx.causeId) {
      node.lastCauseId = ctx.causeId;
      if (!node.causeId) node.causeId = ctx.causeId;
    }
    const nodeTokens = (row) => {
      if (!row || typeof row !== 'object') return 0;
      const attemptSum = Array.isArray(row.attempts)
        ? row.attempts.reduce((s, a) => s + (Number(a?.usage?.totalTokens) || 0), 0)
        : 0;
      return Math.max(attemptSum, Number(row.usage?.totalTokens) || 0);
    };
    const deltaTokens = Math.max(0, nodeTokens(node) - nodeTokens(existing));
    const deltaCost = Math.max(0, (Number(node.costUsd) || 0) - (Number(existing.costUsd) || 0));
    ws.putNode(node);
    const ev = nodeEvent(m.eventType ?? 'node/edited', node, m.eventData ?? {}, { op: 'node.put', nodeId: id, node });
    if (deltaTokens > 0 || deltaCost > 0) {
      const nextCounters = {
        ...(ws.project.counters ?? {}),
        tokensUsed: (Number(ws.project.counters?.tokensUsed) || 0) + deltaTokens,
        costUsd: Math.round(((Number(ws.project.counters?.costUsd) || 0) + deltaCost) * 1e6) / 1e6,
      };
      ws.project.counters = nextCounters;
      ws.projectTouched = true;
      ev.effects.push({ op: 'project.merge', set: { counters: structuredClone(nextCounters) } });
    }
    return [ev];
  },

  'node.update'(ws, m, ctx) {
    const nodeId = requireString(m.nodeId, 'nodeId');
    const node = ws.getNode(nodeId);
    if (!node) throw new MutationError('not_found', `node ${nodeId} does not exist`);
    const set = m.set === undefined ? {} : requirePlainObject(m.set, 'set');
    const unset = Array.isArray(m.unset) ? m.unset : [];
    for (const key of [...Object.keys(set), ...unset]) {
      if (NODE_PROTECTED_FIELDS.has(key)) {
        throw new MutationError('protected_field', `${key} cannot be changed by node.update`);
      }
    }
    const nextSet = structuredClone(set);
    const nextTimestamps = { ...(node.timestamps ?? {}), ...(nextSet.timestamps ?? {}) };
    delete nextSet.timestamps;
    Object.assign(node, nextSet);
    for (const key of unset) delete node[key];
    node.timestamps = { ...nextTimestamps, updatedAt: ctx.now };
    ws.putNode(node);
    return [nodeEvent(m.eventType ?? 'node/edited', node, m.eventData ?? { fields: [...Object.keys(set), ...unset] }, {
      op: 'node.merge', nodeId, set: structuredClone(set), unset, updatedAt: ctx.now,
    })];
  },

  'node.transition'(ws, m, ctx) {
    const nodeId = requireString(m.nodeId, 'nodeId');
    const node = ws.getNode(nodeId);
    if (!node) throw new MutationError('not_found', `node ${nodeId} does not exist`);
    const to = requireString(m.to, 'to');
    if (!NODE_STATUSES.includes(to)) throw new MutationError('invalid_mutation', `unknown status ${to}`);
    if (m.from !== undefined && node.status !== m.from) {
      throw new MutationError('precondition_failed', `node ${nodeId} is ${node.status}, expected ${m.from}`);
    }
    const allowed = ctx.transitions[node.status] ?? [];
    if (!allowed.includes(to)) {
      throw new MutationError('illegal_transition', `node ${nodeId}: ${node.status} -> ${to} is not allowed`);
    }
    const set = m.set === undefined ? {} : requirePlainObject(m.set, 'set');
    for (const key of Object.keys(set)) {
      if (NODE_PROTECTED_FIELDS.has(key)) throw new MutationError('protected_field', `${key} cannot be set here`);
    }
    const from = node.status;
    const nextSet = structuredClone(set);
    const nextTimestamps = { ...(node.timestamps ?? {}), ...(nextSet.timestamps ?? {}) };
    delete nextSet.timestamps;
    Object.assign(node, nextSet);
    node.status = to;
    // A node that leaves `planned` no longer holds a dispatch claim (commit point consumed).
    const hadClaim = Boolean(node.claim);
    delete node.claim;
    if (ctx.causeId) node.lastCauseId = ctx.causeId;
    node.timestamps = {
      ...nextTimestamps,
      ...(to === 'planned' ? { plannedAt: ctx.now, runnableAt: ctx.now } : {}),
      updatedAt: ctx.now,
    };
    ws.putNode(node);
    const effectSet = {
      ...structuredClone(set),
      status: to,
      ...(ctx.causeId ? { lastCauseId: ctx.causeId } : {}),
      ...(to === 'planned' ? {
        timestamps: {
          ...(set.timestamps && typeof set.timestamps === 'object' ? structuredClone(set.timestamps) : {}),
          plannedAt: ctx.now,
          runnableAt: ctx.now,
        },
      } : {}),
    };
    return [nodeEvent(m.eventType ?? TRANSITION_EVENT[to], node, m.eventData ?? { from, to }, {
      op: 'node.merge', nodeId, set: effectSet, unset: hadClaim ? ['claim'] : [], updatedAt: ctx.now,
    })];
  },

  'node.setPriority'(ws, m, ctx) {
    const nodeId = requireString(m.nodeId, 'nodeId');
    const node = ws.getNode(nodeId);
    if (!node) throw new MutationError('not_found', `node ${nodeId} does not exist`);
    // Defense in depth: priority is a pre-run hint. The service checks first,
    // but the kernel must reject the write even if another writer changed the
    // status between that check and this commit (B7, single writer).
    if (node.status !== 'planned' && node.status !== 'proposed') {
      throw new MutationError('priority_frozen', `node ${nodeId} is ${node.status}; priority can only change while planned or proposed`);
    }
    const raw = requirePlainObject(m.priority, 'priority');
    if (raw.class !== undefined && !isPriorityClass(raw.class)) {
      throw new MutationError('invalid_mutation', `unknown priority class ${raw.class}`);
    }
    const before = normalizePriority(node.priority);
    const priority = normalizePriority({ ...before, ...raw, by: ctx.actor.id, at: ctx.now });
    node.priority = priority;
    const timestamps = { ...(node.timestamps ?? {}), updatedAt: ctx.now };
    // O3: promotion changes the runnable-set membership. A deferred node was
    // not runnable before; it becomes runnable now, so this is a new queue
    // entry and must not inherit the old createdAt/plannedAt wait.
    if (node.status === 'planned' && !isDispatchableClass(before) && isDispatchableClass(priority)) {
      timestamps.plannedAt = ctx.now;
      timestamps.runnableAt = ctx.now;
    }
    node.timestamps = timestamps;
    ws.putNode(node);
    return [nodeEvent(m.eventType ?? 'node/priority_changed', node, m.eventData ?? { before, after: priority }, {
      op: 'node.merge', nodeId, set: { priority, timestamps: structuredClone(timestamps) }, unset: [], updatedAt: ctx.now,
    })];
  },

  'node.archive'(ws, m, ctx) {
    const nodeId = requireString(m.nodeId, 'nodeId');
    const node = ws.getNode(nodeId);
    if (!node) throw new MutationError('not_found', `node ${nodeId} does not exist`);
    // C1: only a planned deferred leaf may leave the hot index. Archiving is
    // reversible (the node stays in the DAG), so restore is `node.update` on
    // archivedAt; nothing is deleted.
    if (node.status !== 'planned') throw new MutationError('not_archivable', `node ${nodeId} is ${node.status}; only planned nodes can be archived`);
    if (normalizePriority(node.priority).class !== 'deferred') throw new MutationError('not_archivable', `node ${nodeId} is not deferred`);
    if (node.archivedAt) return [];
    const archivedAt = ctx.now;
    const set = {
      archivedAt,
      archivedBy: ctx.actor?.id ?? 'system',
      archiveReason: requireString(m.reason ?? 'deferred_ttl', 'reason'),
    };
    Object.assign(node, set);
    node.timestamps = { ...(node.timestamps ?? {}), updatedAt: ctx.now };
    ws.putNode(node);
    return [nodeEvent('node/archived', node, { archivedAt, ...set }, {
      op: 'node.merge', nodeId, set, unset: [], updatedAt: ctx.now,
    })];
  },

  'node.claim'(ws, m, ctx) {
    const nodeId = requireString(m.nodeId, 'nodeId');
    const node = ws.getNode(nodeId);
    if (!node) throw new MutationError('not_found', `node ${nodeId} does not exist`);
    if (node.status !== 'planned') throw new MutationError('not_runnable', `node ${nodeId} is ${node.status}`);
    if (node.claim) throw new MutationError('already_claimed', `node ${nodeId} is claimed by ${node.claim.decisionId}`);
    if (normalizePriority(node.priority).class === 'deferred') {
      throw new MutationError('not_runnable', `node ${nodeId} is deferred`);
    }
    const claim = {
      decisionId: requireString(m.claim?.decisionId, 'claim.decisionId'),
      strategyId: m.claim?.strategyId ?? null,
      broker: m.claim?.broker ?? null,
      leaseId: m.claim?.leaseId ?? null,
      at: ctx.now,
      by: ctx.actor.id,
    };
    node.claim = claim;
    ws.putNode(node);
    return [nodeEvent(m.eventType ?? 'dispatch/claimed', node, m.eventData ?? claim, {
      op: 'node.merge', nodeId, set: { claim }, unset: [], updatedAt: node.timestamps?.updatedAt ?? ctx.now,
    })];
  },

  'node.releaseClaim'(ws, m, ctx) {
    const nodeId = requireString(m.nodeId, 'nodeId');
    const node = ws.getNode(nodeId);
    if (!node) throw new MutationError('not_found', `node ${nodeId} does not exist`);
    if (!node.claim) return [];
    if (m.decisionId && node.claim.decisionId !== m.decisionId) {
      throw new MutationError('precondition_failed', `claim on ${nodeId} belongs to ${node.claim.decisionId}`);
    }
    const released = node.claim;
    delete node.claim;
    ws.putNode(node);
    return [nodeEvent(m.eventType ?? 'dispatch/claim_released', node, m.eventData ?? { decisionId: released.decisionId, reason: m.reason ?? null }, {
      op: 'node.merge', nodeId, set: {}, unset: ['claim'], updatedAt: node.timestamps?.updatedAt ?? ctx.now,
    })];
  },

  'node.delete'(ws, m, ctx) {
    const nodeId = requireString(m.nodeId, 'nodeId');
    const node = ws.getNode(nodeId);
    if (!node) throw new MutationError('not_found', `node ${nodeId} does not exist`);
    if (node.status !== 'proposed' && ctx.actor.kind !== 'system') {
      throw new MutationError('forbidden', 'only proposed nodes can be deleted outside system maintenance');
    }
    ws.deleteNode(nodeId);
    const effects = [{ op: 'node.delete', nodeId }];
    if (m.counters && typeof m.counters === 'object') {
      const nextCounters = mergeProjectCounters(ws.project.counters, m.counters, { allowNodeDecrement: true });
      ws.project.counters = nextCounters;
      ws.projectTouched = true;
      effects.push({ op: 'project.merge', set: { counters: structuredClone(nextCounters) } });
    }
    return [{ type: m.eventType ?? 'node/deleted', nodeId, data: m.eventData ?? { status: node.status }, effects }];
  },

  'project.update'(ws, m, ctx) {
    const set = requirePlainObject(m.set, 'set');
    for (const key of Object.keys(set)) {
      if (PROJECT_PROTECTED_FIELDS.has(key)) throw new MutationError('protected_field', `${key} cannot be changed`);
    }
    // C14: migration config is not a normal editable field. Only the dedicated
    // reducer below may advance it, so a raw project.update cannot set phase=3
    // with parity=null (or skip a phase) and bypass advanceMigration.
    const nextMigration = set.config?.migration;
    const currentMigration = ws.project.config?.migration;
    // A config write that *recomputes* the stored migration defaults (phase 2,
    // deterministic, hierarchy, null parity) from a project that simply never
    // recorded them must not be treated as a phase change. Only a genuinely
    // different explicit value is gated behind advanceMigration.
    if (nextMigration !== undefined && JSON.stringify(nextMigration) !== JSON.stringify(currentMigration)) {
      const legacyDefault = currentMigration === undefined
        && nextMigration.phase === 2
        && nextMigration.parity == null;
      if (!legacyDefault) {
        throw new MutationError('migration_gate_required', 'config.migration may only be changed through advanceMigration');
      }
    }
    Object.assign(ws.project, structuredClone(set));
    ws.project.updatedAt = ctx.now;
    ws.projectTouched = true;
    return [{ type: m.eventType ?? 'project/edited', data: m.eventData ?? { fields: Object.keys(set) }, effects: [{ op: 'project.merge', set: structuredClone(set), updatedAt: ctx.now }] }];
  },

  /** Atomic claimStats increment under the executor's project lock (eliminates lost updates). */
  'claim.recordStats'(ws, m, ctx) {
    const actorId = requireString(m.actorId, 'actorId');
    const deltaTotal = Number.isInteger(m.deltaTotal) && m.deltaTotal >= 0 ? m.deltaTotal : 0;
    const deltaFailed = Number.isInteger(m.deltaFailed) && m.deltaFailed >= 0 ? m.deltaFailed : 0;
    const current = ws.project.claimStats && typeof ws.project.claimStats === 'object'
      ? ws.project.claimStats
      : {};
    const prev = current[actorId] && typeof current[actorId] === 'object' ? current[actorId] : {};
    const nextRow = {
      total: (Number.isInteger(prev.total) ? prev.total : 0) + deltaTotal,
      failed: (Number.isInteger(prev.failed) ? prev.failed : 0) + deltaFailed,
      updatedAt: ctx.now,
    };
    const nextClaimStats = { ...structuredClone(current), [actorId]: nextRow };
    ws.project.claimStats = nextClaimStats;
    ws.project.updatedAt = ctx.now;
    ws.projectTouched = true;
    return [{
      type: m.eventType ?? 'claim/verified',
      data: {
        ...(m.eventData && typeof m.eventData === 'object' ? structuredClone(m.eventData) : {}),
        actorId,
        total: nextRow.total,
        failed: nextRow.failed,
      },
      effects: [{ op: 'project.merge', set: { claimStats: structuredClone(nextClaimStats) }, updatedAt: ctx.now }],
    }];
  },

  'project.migration'(ws, m, ctx) {
    const config = requirePlainObject(m.config, 'config');
    const migration = requirePlainObject(config.migration, 'config.migration');
    const current = ws.project.config?.migration ?? { phase: 1, parity: null };
    const currentPhase = Number(current.phase ?? 1);
    const target = Number(migration.phase);
    if (![1, 2, 3].includes(target)) throw new MutationError('bad_request', 'migration phase must be 1, 2 or 3');
    if (target !== currentPhase && target !== currentPhase + 1) {
      throw new MutationError('invalid_migration_step', `migration must advance one phase at a time (current ${currentPhase})`);
    }
    if (target > 1 && migration.parity?.ok !== true) {
      throw new MutationError('parity_required', 'S14 parity must pass before phase 2 or 3');
    }
    ws.project.config = structuredClone(config);
    ws.project.updatedAt = ctx.now;
    ws.projectTouched = true;
    return [{
      type: 'project/migration_advanced',
      data: { from: currentPhase, to: target, switches: { experts: config.expertsMode, dispatch: config.dispatch?.strategy, contest: config.contest?.mode } },
      effects: [{ op: 'project.merge', set: { config: structuredClone(config) }, updatedAt: ctx.now }],
    }];
  },

  /** Append one judgement record to the project intent log (Stage 3). */
  'intent.put'(ws, m, ctx) {
    // Action authorization is read from a project snapshot. The write must be
    // conditional on the same revision: otherwise an appeal or withdrawal that
    // lands between the gate and this commit is silently ignored.
    if (Number.isInteger(m.expectedRevision) && (ws.project.revision ?? 0) !== m.expectedRevision) {
      throw new MutationError('stale_basis', `project revision changed since authorization (expected ${m.expectedRevision}, actual ${ws.project.revision ?? 0})`);
    }
    const intent = requirePlainObject(m.intent, 'intent');
    const id = requireString(intent.id, 'intent.id');
    const current = Array.isArray(ws.project.intents) ? ws.project.intents : [];
    const expired = [];
    for (const candidate of current) {
      if (candidate.status !== 'pending' || !Number.isFinite(candidate.expiresAt) || candidate.expiresAt > ctx.now) continue;
      candidate.status = 'expired';
      candidate.expiredAt = ctx.now;
      expired.push({
        type: 'intent/expired',
        ...(candidate.target?.nodeId ? { nodeId: candidate.target.nodeId } : {}),
        data: { intentId: candidate.id, expiresAt: candidate.expiresAt },
        effects: [{ op: 'project.merge', set: { intents: structuredClone(current) } }],
      });
    }
    if (expired.length > 0) ws.projectTouched = true;
    const stored = { ...structuredClone(intent), id };
    if (stored.actor) stored.actor = withActorKey(stored.actor);
    const next = [...current, stored].slice(-500);
    ws.project.intents = next;
    ws.projectTouched = true;
    const effects = [{ op: 'project.merge', set: { intents: structuredClone(next) } }];
    // Point the target node at this judgement so /explain can resolve it.
    if (intent.target?.nodeId && ctx.causeId) {
      const node = ws.getNode(intent.target.nodeId);
      if (node) {
        node.lastCauseId = ctx.causeId;
        if (!node.causeId) node.causeId = ctx.causeId;
        ws.putNode(node);
        effects.push({ op: 'node.merge', nodeId: node.id, set: { lastCauseId: node.lastCauseId, ...(node.causeId ? { causeId: node.causeId } : {}) }, unset: [], updatedAt: node.timestamps?.updatedAt ?? ctx.now });
      }
    }
    return [...expired, {
      type: 'intent/submitted',
      ...(intent.target?.nodeId ? { nodeId: intent.target.nodeId } : {}),
      data: {
        intentId: id,
        kind: intent.kind,
        claim: intent.claim,
        basis: intent.basis,
        target: intent.target ?? null,
      },
      effects,
    }];
  },

  /** Withdraw a pending judgement (curator nomination or stale proposal). */
  'intent.withdraw'(ws, m, ctx) {
    const intentId = requireString(m.intentId, 'intentId');
    const current = Array.isArray(ws.project.intents) ? ws.project.intents : [];
    const index = current.findIndex((intent) => intent.id === intentId);
    if (index < 0) throw new MutationError('intent_not_found', `unknown intent ${intentId}`);
    // CAS: the caller's status and revision are part of the mutation. A stale
    // read must not transition an intent that another writer already changed.
    // Status is checked before revision so a concurrent resolver receives the
    // semantic `intent_not_pending`, not a generic stale error.
    if (typeof m.expectedStatus === 'string' && current[index].status !== m.expectedStatus) {
      throw new MutationError('intent_not_pending', `intent ${intentId} is now ${current[index].status}, expected ${m.expectedStatus}`);
    }
    if (Number.isInteger(m.expectedRevision) && (ws.project.revision ?? 0) !== m.expectedRevision) {
      throw new MutationError('stale_basis', `intent ${intentId} was read at revision ${m.expectedRevision}, now ${ws.project.revision ?? 0}`);
    }
    // A resolved intent is terminal. Even a caller that omitted expectedStatus
    // cannot overwrite one resolution with another; this is the backstop that
    // makes "exactly one appeal/resolved event per appeal" true independently
    // of the service checks.
    if (current[index].status === 'resolved') {
      throw new MutationError('intent_not_pending', `intent ${intentId} is already resolved`);
    }
    if (current[index].status === 'expired') throw new MutationError('intent_expired', `intent ${intentId} has expired`);
    const resolving = m.resolve === true;
    // Withdrawal is terminal for a plain withdrawal, but a withdrawn appeal
    // still needs an explicit hearing: a different actor may resolve it. Any
    // other write stays idempotent.
    if (current[index].status === 'withdrawn' && !resolving) return [];
    current[index] = {
      ...current[index],
      status: resolving ? 'resolved' : 'withdrawn',
      ...(resolving
        ? {
            resolvedAt: ctx.now,
            resolvedBy: m.actor ? withActorKey(m.actor) : null,
            resolution: typeof m.resolution === 'string' ? m.resolution.slice(0, 80) : 'resolved',
            resolutionReason: typeof m.reason === 'string' ? m.reason.slice(0, 500) : 'resolved',
          }
        : {
            withdrawnAt: ctx.now,
            withdrawnBy: m.actor ? withActorKey(m.actor) : null,
            withdrawReason: typeof m.reason === 'string' ? m.reason.slice(0, 500) : 'withdrawn',
          }),
    };
    ws.projectTouched = true;
    const nomination = current[index].kind === 'curate';
    return [{
      type: resolving ? 'appeal/resolved' : nomination ? 'nomination/withdrawn' : 'intent/withdrawn',
      ...(current[index].target?.nodeId ? { nodeId: current[index].target.nodeId } : {}),
      data: { intentId, ...(nomination ? { nominationId: intentId } : {}), reason: resolving ? current[index].resolutionReason : current[index].withdrawReason },
      effects: [{ op: 'project.merge', set: { intents: structuredClone(ws.project.intents) } }],
    }];
  },

  /** Append a first-class Stage-5 dispute record (B22). */
  'dispute.open'(ws, m, ctx) {
    if (Number.isInteger(m.expectedRevision) && (ws.project.revision ?? 0) !== m.expectedRevision) {
      throw new MutationError('stale_basis', `project revision changed since dispute read (expected ${m.expectedRevision}, actual ${ws.project.revision ?? 0})`);
    }
    const input = requirePlainObject(m.dispute, 'dispute');
    const id = requireString(input.id, 'dispute.id');
    const current = Array.isArray(ws.project.disputes) ? ws.project.disputes : [];
    if (current.some((row) => row.id === id)) throw new MutationError('dispute_exists', `dispute ${id} already exists`);
    if (current.length >= 500) throw new MutationError('dispute_capacity', 'the project already holds 500 disputes; resolve or export before opening more');
    const record = { ...structuredClone(input), id };
    const next = [...current, record];
    ws.project.disputes = next;
    ws.projectTouched = true;
    return [{
      type: 'dispute/opened',
      data: {
        disputeId: id,
        type: record.type,
        authority: record.authority,
        deadlineAt: record.deadlineAt,
        defaultAction: record.defaultAction,
      },
      effects: [{ op: 'project.merge', set: { disputes: structuredClone(next) } }],
    }];
  },

  /** Resolve (or timeout) a dispute atomically; resolved is terminal. */
  'dispute.resolve'(ws, m, ctx) {
    if (Number.isInteger(m.expectedRevision) && (ws.project.revision ?? 0) !== m.expectedRevision) {
      throw new MutationError('stale_basis', `project revision changed since dispute read (expected ${m.expectedRevision}, actual ${ws.project.revision ?? 0})`);
    }
    const input = requirePlainObject(m.dispute, 'dispute');
    const id = requireString(input.id, 'dispute.id');
    const current = Array.isArray(ws.project.disputes) ? ws.project.disputes : [];
    const index = current.findIndex((row) => row.id === id);
    if (index < 0) throw new MutationError('dispute_not_found', `unknown dispute ${id}`);
    if (current[index].status === 'resolved') throw new MutationError('dispute_not_pending', `dispute ${id} is already resolved`);
    if (current[index].status === 'withdrawn') throw new MutationError('dispute_not_pending', `dispute ${id} is withdrawn`);
    const next = current.map((row, rowIndex) => (rowIndex === index ? { ...structuredClone(input), id } : row));
    ws.project.disputes = next;
    ws.projectTouched = true;
    return [{
      type: input.defaultApplied === true ? 'dispute/timed_out' : 'dispute/resolved',
      data: {
        disputeId: id,
        resolution: input.resolution,
        resolutionReason: input.resolutionReason,
        resolvedBy: input.resolvedBy,
        defaultApplied: input.defaultApplied === true,
      },
      effects: [{ op: 'project.merge', set: { disputes: structuredClone(next) } }],
    }];
  },

  /** Re-open only with fresh evidence; the old resolution stays auditable. */
  'dispute.reopen'(ws, m, ctx) {
    if (Number.isInteger(m.expectedRevision) && (ws.project.revision ?? 0) !== m.expectedRevision) {
      throw new MutationError('stale_basis', `project revision changed since dispute read (expected ${m.expectedRevision}, actual ${ws.project.revision ?? 0})`);
    }
    const input = requirePlainObject(m.dispute, 'dispute');
    const id = requireString(input.id, 'dispute.id');
    const current = Array.isArray(ws.project.disputes) ? ws.project.disputes : [];
    const index = current.findIndex((row) => row.id === id);
    if (index < 0) throw new MutationError('dispute_not_found', `unknown dispute ${id}`);
    if (current[index].status !== 'resolved') throw new MutationError('dispute_not_resolved', `dispute ${id} is ${current[index].status}`);
    const next = current.map((row, rowIndex) => (rowIndex === index ? { ...structuredClone(input), id } : row));
    ws.project.disputes = next;
    ws.projectTouched = true;
    return [{
      type: 'dispute/reopened',
      data: { disputeId: id, reason: input.reopenReason ?? null },
      effects: [{ op: 'project.merge', set: { disputes: structuredClone(next) } }],
    }];
  },

  /** Full cycle-record write for migrated legacy orchestrator paths. */
  'cycle.put'(ws, m) {
    const cycle = requirePlainObject(m.cycle, 'cycle');
    const id = requireString(cycle.id, 'cycle.id');
    const event = {
      type: m.eventType ?? 'cycle/saved',
      data: m.eventData ?? { trigger: cycle.trigger ?? null },
      effects: [{ op: 'cycle.put', cycle: { ...structuredClone(cycle), id } }],
    };
    if (m.counters && typeof m.counters === 'object') {
      const nextCounters = mergeProjectCounters(ws.project.counters, m.counters);
      ws.project.counters = nextCounters;
      ws.projectTouched = true;
      event.effects.push({ op: 'project.merge', set: { counters: structuredClone(nextCounters) } });
    }
    return [event];
  },

  /** Full run-record write for migrated legacy runners (GC/reconcile/experts) and cumulative session usage. */
  'run.put'(ws, m, ctx) {
    const run = requirePlainObject(m.run, 'run');
    const id = requireString(run.id, 'run.id');
    const existing = typeof ws.getRun === 'function' ? ws.getRun(id) : ws.runs?.get?.(id);
    const existingCounted = existing?._usageCounted === true;
    const preMarkedCounted = run._usageCounted === true && !existingCounted;
    const storedRun = { ...structuredClone(run), id };
    if (existingCounted || preMarkedCounted) {
      storedRun._usageCounted = true;
    }
    const effects = [{ op: 'run.put', run: storedRun }];
    const prevTokens = existingCounted ? Math.max(0, Number(existing.usage?.totalTokens) || 0) : 0;
    const prevCost = existingCounted ? Math.max(0, Number(existing.costUsd) || 0) : 0;
    const nextTokens = Math.max(0, Number(run.usage?.totalTokens) || 0);
    const nextCost = Math.max(0, Number(run.costUsd) || 0);
    const deltaTokens = run.status !== 'running' && !preMarkedCounted
      ? Math.max(0, nextTokens - prevTokens)
      : 0;
    const deltaCost = run.status !== 'running' && !preMarkedCounted
      ? Math.max(0, nextCost - prevCost)
      : 0;
    if (deltaTokens > 0 || deltaCost > 0) {
      storedRun._usageCounted = true;
      const nextCounters = {
        ...(ws.project.counters ?? {}),
        tokensUsed: (Number(ws.project.counters?.tokensUsed) || 0) + deltaTokens,
        costUsd: Math.round(((Number(ws.project.counters?.costUsd) || 0) + deltaCost) * 1e6) / 1e6,
      };
      ws.project.counters = nextCounters;
      ws.projectTouched = true;
      effects.push({ op: 'project.merge', set: { counters: structuredClone(nextCounters) } });
    }
    ws.putRun?.(storedRun);
    return [{
      type: m.eventType ?? 'run/saved',
      data: m.eventData ?? { role: run.role ?? null, status: run.status ?? null },
      effects,
    }];
  },

  /** Decision record with no state change (dispatch/decided, trigger/fired, intent/rejected ...). */
  'event.record'(ws, m) {
    const type = requireString(m.type, 'type');
    if (!/^[a-z][a-z0-9_-]*\/[a-z0-9_]+$/.test(type)) throw new MutationError('invalid_mutation', `bad event type ${type}`);
    return [{ type, nodeId: m.nodeId ?? undefined, data: m.data ?? {}, effects: [] }];
  },
};

export const MUTATION_OPS = Object.freeze(Object.keys(reducers));

/**
 * Apply one mutation to the working set.
 * @returns {Array<{type: string, nodeId?: string, data: object, effects: object[]}>}
 */
export function applyMutation(ws, mutation, ctx) {
  const reducer = reducers[mutation?.op];
  if (!reducer) throw new MutationError('unknown_op', `unknown mutation op ${mutation?.op}`);
  return reducer(ws, mutation, ctx);
}

/**
 * Redo one stored effect against plain records (crash recovery and replay).
 * @param {{ getNode(id): object|undefined, putNode(node), deleteNode(id), project: object }} target
 * @param {object} effect one entry of an event's `effects`
 * @param {number} revision the revision of the commit that produced the effect
 */
export function redoEffect(target, effect, revision) {
  switch (effect.op) {
    case 'node.put':
      target.putNode({ ...structuredClone(effect.node), rev: revision });
      return;
    case 'node.merge': {
      const node = target.getNode(effect.nodeId);
      if (!node) return;
      const set = structuredClone(effect.set ?? {});
      const timestamps = { ...(node.timestamps ?? {}), ...(set.timestamps ?? {}), updatedAt: effect.updatedAt ?? node.timestamps?.updatedAt };
      delete set.timestamps;
      Object.assign(node, set);
      for (const key of effect.unset ?? []) delete node[key];
      node.timestamps = timestamps;
      node.rev = revision;
      target.putNode(node);
      return;
    }
    case 'node.delete':
      target.deleteNode(effect.nodeId);
      return;
    case 'run.put':
      target.putRun?.(structuredClone(effect.run));
      return;
    case 'cycle.put':
      target.putCycle?.(structuredClone(effect.cycle));
      return;
    case 'project.merge':
      Object.assign(target.project, structuredClone(effect.set ?? {}));
      target.project.updatedAt = effect.updatedAt ?? target.project.updatedAt;
      return;
    default:
      throw new Error(`unknown effect ${effect.op}`);
  }
}
