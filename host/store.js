/**
 * M1 ProjectStore on DSH storageDomain.
 *
 * Domain name must match /^[a-z][a-z0-9_]*$/ — hence `metainfer_research_lab_v2`.
 * Table value schemas stay permissive (`z.any()`): records are authored by this
 * plugin and validated by host/lab-service.js. New tables can be declared at any
 * time without another version bump; only a change to an existing field's shape
 * needs `scripts/migrate-domain.mjs` again.
 *
 * Storage conventions:
 * - projects keyed by projectId
 * - nodes keyed by `${projectId}__${nodeId}`
 * - runs / cycles keyed by `${projectId}__${id}`
 * - events keyed by `${projectId}__e${padded seq}` (per-record keys must match
 *   /^[a-zA-Z0-9_-]+$/, so "/" is not allowed)
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { createEventArchive } from './kernel/eventlog.js';
import { createEventStore } from './event-store.js';
import { createLegacyEvents } from './legacy-events.js';
import { WAL_KINDS, createWal, describeNodeChange } from './wal.js';
import { configureActorKeyStore, flushActorKeyStore, migrateProjectActorKeys } from './kernel/actors.js';

/**
 * v2 is a clean break, not an upgrade: the plugin never reads a v1 record and
 * carries no compatibility branch for one. Migrating is a separate offline
 * tool (`scripts/migrate-domain.mjs`), run once, which also normalises legacy
 * events (actor/commit/revision) so the runtime has a single shape to reason
 * about. Rollback is the v1 directory, which the tool never touches.
 */
export const DOMAIN_NAME = 'metainfer_research_lab_v2';
/** The pre-refactor domain: read only by `scripts/migrate-domain.mjs`, never by this module. */
export const LEGACY_DOMAIN_NAME = 'metainfer_research_lab';
export const DOMAIN_VERSION = 2;
/**
 * Events are never deleted: the event log is the system's audit trail and the
 * source for replaying any revision (see docs/07-async-refactor-plan.md, G2).
 * Cold-segment archiving replaces deletion in a later phase (WP P1.2).
 */

/** Passthrough schema for M1: records are authored and checked by this plugin. */
const PERMISSIVE = z.any();

// One source of truth for the storage schema. DSH table names must match
// /^[a-z][a-z0-9_]*$/; declaring `actorKeys` here made the plugin impossible to
// open (the backend rejects the uppercase K before a single record is read).
// Keep this list lower_snake_case and derive both the domain descriptor and the
// runtime table handles from it. Tests assert every entry against this regex so
// a future table cannot repeat the restart-only failure.
export const DOMAIN_TABLE_NAMES = Object.freeze([
  'projects',
  'nodes',
  'runs',
  'cycles',
  'events',
  'favorites',
  'collections',
  'collection_members',
  'attributes',
  'namespaces',
  'questions',
  'slices',
  'actor_keys',
]);
export const STORAGE_NAME_RE = /^[a-z][a-z0-9_]*$/;

function assertStorageTableNames() {
  for (const table of DOMAIN_TABLE_NAMES) {
    if (!STORAGE_NAME_RE.test(table)) {
      throw new Error(`storage table '${table}' must match ${STORAGE_NAME_RE}`);
    }
  }
}
assertStorageTableNames();

const DOMAIN_SPEC = {
  name: DOMAIN_NAME,
  version: DOMAIN_VERSION,
  layout: 'per-record',
  // Forward addition: an existing v2 unit created before a table was declared
  // has no directory for it. The per-record backend loads a declared-but-missing
  // table as an empty table, and the first put materialises it; the open path
  // must therefore never require a freshly-created unit.
  tables: Object.fromEntries(DOMAIN_TABLE_NAMES.map((table) => [table, { valueSchema: PERMISSIVE }])),
};

/** The DSH home directory (`$DSH_HOME`, else `~/.dsh`). */
export function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

/** Absolute worktree root for one project (M2 creates the actual worktrees). */
export function worktreeRootFor(projectId) {
  return path.join(dshHome(), 'metainfer-research-lab', 'worktrees', projectId);
}

export function nodeStorageKey(projectId, nodeId) {
  return `${projectId}__${nodeId}`;
}

/** @returns {string} a fresh project id. */
export function newProjectId() {
  return `prj-${randomUUID().slice(0, 8)}`;
}

/** @returns {string} a fresh session id (controller/anchor sessions in later phases). */
export function newSessionId() {
  return `session-${randomUUID()}`;
}

/**
 * Refuse to boot on an empty v2 domain while an unmigrated v1 domain sits next
 * to it. Without this the first start after the rename silently shows an empty
 * lab, which the operator reads as "my project vanished". Call this from the
 * plugin activation path, never from `openStore` itself: test doubles open
 * in-memory domains and have no v1 to migrate.
 * @returns {string|null} the legacy directory that needs migrating, if any
 */
export function unmigratedLegacyDomain() {
  const legacy = path.join(dshHome(), 'storages', LEGACY_DOMAIN_NAME);
  return fs.existsSync(legacy) ? legacy : null;
}

/**
 * Open the domain once per Host process and return the storage facade.
 * @param ctx Cordis context with `storageDomain` injected.
 */
/**
 * Single-writer guard (G1, `kernel.strictWrites`).
 *
 * Records may only be mutated by the kernel executor. That invariant used to be
 * documentation; this is the runtime check. `warn` counts unpermitted writes and
 * logs once per operation, `throw` rejects them (tests use this to prove the
 * executor's permit covers every write it performs), `off` disables the check.
 *
 * The permit travels in AsyncLocalStorage because a commit writes across awaits.
 */
const writePermit = new AsyncLocalStorage();
const projectLockScope = new AsyncLocalStorage();

export function withWritePermit(fn) {
  return writePermit.run({ kernel: true }, fn);
}

function readCtxConfig(ctx) {
  try {
    return ctx.config ?? {};
  } catch {
    return {};
  }
}

export async function openStore(ctx, config = {}) {
  const cfg = config && Object.keys(config).length ? config : readCtxConfig(ctx);
  // Per-store state: a test process may open several stores, and one store's
  // throw mode must never reject another store's setup writes.
  const writeGuard = { mode: 'off', unpermitted: 0, byOp: {}, warnings: 0 };

  function guardWrite(op) {
    if (writeGuard.mode === 'off') return;
    if (writePermit.getStore()?.kernel === true) return;
    writeGuard.unpermitted += 1;
    writeGuard.byOp[op] = (writeGuard.byOp[op] ?? 0) + 1;
    if (writeGuard.mode === 'throw') {
      const error = new Error(`unpermitted store write: ${op} (kernel.strictWrites=${writeGuard.mode})`);
      error.code = 'unpermitted_write';
      throw error;
    }
    if (writeGuard.warnings < 5) {
      writeGuard.warnings += 1;
      console.warn(`[metainfer-lab] unpermitted store write: ${op} (kernel.strictWrites=warn)`);
    }
  }

  // A failed activation can leave the storage-domain facility holding this domain
  // open (the close effect was never registered). Reuse that handle on reload so
  // a plugin reload can recover without restarting the whole Host.
  const existing = typeof ctx.storageDomain?.get === 'function'
    ? ctx.storageDomain.get(DOMAIN_NAME)
    : undefined;
  const domain = existing ?? await ctx.storageDomain.open(DOMAIN_SPEC);
  const tables = Object.fromEntries(DOMAIN_TABLE_NAMES.map((table) => [table, domain.table(table)]));
  // B27 restart continuity: the Host actor-key registry lives in the v2 store,
  // not in a process-local Map. Records are key, session id, issuedAt and the
  // project the key was first issued for (null for operator-scoped sessions).
  const actorKeyWrites = new Set();
  configureActorKeyStore({
    list: () => [...tables.actor_keys.entries()].map(([, value]) => value),
    save: (record) => {
      const write = tables.actor_keys.put(record.key, record);
      if (write && typeof write.then === 'function') {
        actorKeyWrites.add(write);
        write.catch(() => {}).finally(() => actorKeyWrites.delete(write));
      }
      return write;
    },
  });
  // DAG write-ahead log: durable, monotonic, queryable by cursor/range. Kept next
  // to the event archive so the operator finds all audit trails in one place.
  const wal = createWal({
    file: cfg?.kernel?.walFile ?? path.join(dshHome(), 'metainfer-research-lab', 'wal.sqlite'),
  });
  /**
   * Seed the log the first time a project that predates it is asked about.
   * Idempotent: `ensureBackfill` records a per-project marker in `wal_meta`.
   */
  function ensureWalSeed(projectId) {
    try {
      if (wal.latestSeq(projectId) > 0) return;
      // indexFor() builds the projection on demand; without it a freshly opened
      // store would skip seeding because no read had touched the project yet.
      const entry = indexFor(projectId);
      wal.ensureBackfill(projectId, [...entry.nodes.values()]);
    } catch (error) {
      console.warn('[metainfer-lab] wal seed failed:', error?.message ?? error);
    }
  }
  const archive = createEventArchive({
    root: cfg?.kernel?.eventArchiveRoot ?? path.join(dshHome(), 'metainfer-research-lab', 'eventlog'),
    // The wave9 startup report: a long-lived install keeps ~95k event records in
    // the per-record hot table, and storageDomain.open() parses ALL of them at
    // activation (the ~2 min boot stall). The archive already pages cold events
    // without loading them; keeping the hot table small is what makes activation
    // fast. hotEvents is PER PROJECT, so the table tops out near projects×hotEvents;
    // 1000 keeps a multi-project install's open parse well under a second.
    hotEvents: cfg?.kernel?.hotEvents ?? 1_000,
    segmentSize: cfg?.kernel?.eventArchiveSegment ?? 10_000,
  });
  /**
   * Pre-wave16 event records (the no-longer-declared DSH `events` table). DSH
   * must not load them at boot, so we read them ourselves, on demand, by seq
   * range only. See host/legacy-events.js for the failure policy.
   */
  const legacyEvents = createLegacyEvents({
    dir: cfg?.kernel?.legacyEventsDir ?? path.join(dshHome(), 'storages', DOMAIN_NAME, 'events'),
  });
  /**
   * New events: one lazily-opened SQLite database per project. Opening a project
   * does not touch any other project's file, and startup touches none of them
   * (`openStore` only stores the root path).
   */
  // The factory seam exists for crash tests: they need an append to fail between
  // the two events of one commit, which no longer goes through the domain.
  const makeEventStore = typeof cfg?.kernel?.eventStoreFactory === 'function' ? cfg.kernel.eventStoreFactory : createEventStore;
  const eventStore = makeEventStore({
    root: cfg?.kernel?.eventStoreRoot ?? path.join(dshHome(), 'metainfer-research-lab', 'eventstore'),
  });
  const legacyGapWarned = new Set();

  /**
   * In-memory projection of the per-project read path.
   *
   * The storage tables only expose `entries()`, so every legacy read scanned
   * every record of every project and then sorted the result (S1/S2/S3 in
   * docs/refactor/DESIGN-CHECKLIST.md §9). One scan per process builds these
   * maps; after that `listNodes`, event pages and run pages are O(page) with a
   * binary search for the cursor, and a single node is O(1).
   *
   * The index is a cache, never the source of truth: it can always be rebuilt
   * from the tables, so a stale index can only cost a rescan, never data.
   */
  const indexes = new Map();
  const nodeListeners = new Set();
  let indexesBuilt = false;

  function emptyIndex() {
    return {
      nodes: new Map(),
      nodeOrder: [],
      events: [],
      runs: [],
      cycles: [],
      children: new Map(),
      changes: [],
      changeOverflowAt: null,
    };
  }

  function parentIdsOf(node) {
    if (Array.isArray(node?.parentIds) && node.parentIds.length > 0) return node.parentIds;
    return node?.parentId ? [node.parentId] : [];
  }

  function linkParents(entry, node) {
    for (const parent of parentIdsOf(node)) {
      if (!entry.children.has(parent)) entry.children.set(parent, new Set());
      entry.children.get(parent).add(node.id);
    }
  }

  function unlinkParents(entry, node) {
    for (const parent of parentIdsOf(node)) {
      const set = entry.children.get(parent);
      if (!set) continue;
      set.delete(node.id);
      if (set.size === 0) entry.children.delete(parent);
    }
  }

  function nodeCompare(a, b) {
    const at = a?.timestamps?.createdAt ?? 0;
    const bt = b?.timestamps?.createdAt ?? 0;
    if (at !== bt) return at - bt;
    return String(a.id).localeCompare(String(b.id));
  }

  function insertSorted(list, value, compare) {
    let low = 0;
    let high = list.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (compare(list[mid], value) <= 0) low = mid + 1;
      else high = mid;
    }
    list.splice(low, 0, value);
  }

  /**
   * Build the per-project indexes. Nodes/runs/cycles are needed for projection
   * load and task recovery, so they are built eagerly. Events are NOT part of
   * this projection any more (wave16): they live in the per-project event store
   * and are read by seq range on demand, so activation never parses history —
   * not even lazily-per-project (the old `ensureEvents` loaded the whole project
   * log the first time its history was shown; a page now reads a page).
   */
  function buildIndexes() {
    if (indexesBuilt) return;
    indexesBuilt = true;
    for (const [key, value] of tables.nodes.entries()) {
      const projectId = key.split('__')[0];
      if (!indexes.has(projectId)) indexes.set(projectId, emptyIndex());
      const entry = indexes.get(projectId);
      const node = value?.id ? value : { ...value, id: key.split('__').slice(1).join('__') };
      entry.nodes.set(node.id, node);
    }
    for (const entry of indexes.values()) {
      entry.nodeOrder = [...entry.nodes.values()].sort(nodeCompare);
      entry.children = new Map();
      for (const node of entry.nodes.values()) {
        for (const parent of parentIdsOf(node)) {
          if (!entry.children.has(parent)) entry.children.set(parent, new Set());
          entry.children.get(parent).add(node.id);
        }
      }
    }
    for (const [key, value] of tables.runs.entries()) {
      const projectId = key.split('__')[0];
      if (!indexes.has(projectId)) indexes.set(projectId, emptyIndex());
      const run = { ...value, id: value?.id ?? key.split('__').slice(1).join('__') };
      indexes.get(projectId).runs.push(run);
    }
    for (const entry of indexes.values()) entry.runs.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
    for (const [key, value] of tables.cycles.entries()) {
      const projectId = key.split('__')[0];
      if (!indexes.has(projectId)) indexes.set(projectId, emptyIndex());
      const cycle = { ...value, id: value?.id ?? key.split('__').slice(1).join('__') };
      indexes.get(projectId).cycles.push(cycle);
    }
    for (const entry of indexes.values()) entry.cycles.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
  }

  function indexFor(projectId) {
    if (!indexesBuilt) buildIndexes();
    let entry = indexes.get(projectId);
    if (!entry) {
      entry = emptyIndex();
      indexes.set(projectId, entry);
    }
    return entry;
  }

  /**
   * Journal one node write for `changesSince`. Entries carry the project
   * revision observed *before* the caller bumps it, and queries include
   * `revision >= since`, so a client never misses a write because it raced the
   * bump (duplicates are idempotent to apply).
   */
  function recordChange(projectId, nodeId, kind, status, rev) {
    const entry = indexFor(projectId);
    if (entry.changes.length >= 5_000) {
      const dropped = entry.changes.shift();
      entry.changeOverflowAt = Math.max(entry.changeOverflowAt ?? 0, dropped?.revision ?? 0);
    }
    entry.changes.push({
      nodeId,
      kind,
      status: status ?? null,
      rev: rev ?? 0,
      revision: getProject(projectId)?.revision ?? 0,
      at: Date.now(),
    });
  }

  /** Per-project async mutex so concurrent HTTP requests cannot interleave. */
  const locks = new Map();
  function withProjectLock(projectId, task) {
    const previous = locks.get(projectId) ?? Promise.resolve();
    const inherited = projectLockScope.getStore();
    const held = inherited ? new Set(inherited) : new Set();
    held.add(projectId);
    const run = previous.then(() => projectLockScope.run(held, task));
    const tail = run.then(() => undefined, () => undefined);
    locks.set(projectId, tail);
    return run.finally(() => {
      if (locks.get(projectId) === tail) locks.delete(projectId);
    });
  }

  /** True when the current async call chain already holds this project's lock. */
  function isProjectLocked(projectId) {
    return projectLockScope.getStore()?.has(projectId) === true;
  }

  function getProject(projectId) {
    // Read-time migration of pre-key intent/resolution actors. The derived key
    // is deterministic from the exact legacy actor id, so reopening a project
    // yields the same identities and old resolutions remain resolvable.
    const project = tables.projects.get(projectId);
    return project ? migrateProjectActorKeys(project) : undefined;
  }

  function listProjects() {
    const out = [];
    for (const [key, value] of tables.projects.entries()) {
      const project = migrateProjectActorKeys(value);
      out.push({ ...project, id: project?.id ?? key });
    }
    out.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    return out;
  }

  function saveProject(project) {
    guardWrite('saveProject');
    return tables.projects.put(project.id, migrateProjectActorKeys(project));
  }

  function getNode(projectId, nodeId) {
    return tables.nodes.get(nodeStorageKey(projectId, nodeId));
  }

  /** O(page) list of one project's nodes, oldest first (stable order S1). */
  function listNodes(projectId, { limit = Infinity, cursor = null, includeArchived = false } = {}) {
    const entry = indexFor(projectId);
    let rows = includeArchived ? entry.nodeOrder : entry.nodeOrder.filter((node) => !node.archivedAt);
    let start = 0;
    if (cursor) {
      const index = rows.findIndex((node) => node.id === cursor);
      start = index >= 0 ? index + 1 : 0;
    }
    rows = Number.isFinite(limit) ? rows.slice(start, start + limit) : rows.slice(start);
    return rows.map((node) => ({ ...node }));
  }

  function countNodes(projectId) {
    return [...indexFor(projectId).nodes.values()].filter((node) => !node.archivedAt).length;
  }

  function countArchived(projectId) {
    return [...indexFor(projectId).nodes.values()].filter((node) => node.archivedAt).length;
  }

  /** True when another node names `nodeId` as parent; O(1) via the child index. */
  function hasChildren(projectId, nodeId) {
    return (indexFor(projectId).children.get(nodeId)?.size ?? 0) > 0;
  }

  /** Direct children, O(number of children), without scanning the project. */
  function childrenOf(projectId, nodeId) {
    const entry = indexFor(projectId);
    const ids = entry.children.get(nodeId);
    if (!ids || ids.size === 0) return [];
    return [...ids].map((id) => entry.nodes.get(id)).filter(Boolean);
  }

  /** Subscribe to every node write, including legacy writers outside the kernel. */
  function subscribeNodes(listener) {
    if (typeof listener !== 'function') throw new TypeError('subscribeNodes: listener must be a function');
    nodeListeners.add(listener);
    return () => nodeListeners.delete(listener);
  }

  function notifyNode(projectId, node, kind) {
    for (const listener of nodeListeners) {
      try { listener(projectId, node, kind); } catch { /* a projection must never fail a write */ }
    }
  }

  function saveNode(projectId, node) {
    guardWrite('saveNode');
    const entry = indexFor(projectId);
    const key = nodeStorageKey(projectId, node.id);
    const previous = entry.nodes.get(node.id);
    if (previous) unlinkParents(entry, previous);
    entry.nodes.set(node.id, node);
    linkParents(entry, node);
    if (previous) {
      const at = entry.nodeOrder.findIndex((candidate) => candidate.id === node.id);
      if (at >= 0) entry.nodeOrder.splice(at, 1);
    }
    insertSorted(entry.nodeOrder, node, nodeCompare);
    recordChange(projectId, node.id, previous ? 'node.updated' : 'node.created', node.status, node.rev);
    try {
      const change = describeNodeChange(previous, node);
      wal.append({
        projectId,
        nodeId: node.id,
        kind: change.kind,
        revision: getProject(projectId)?.revision ?? null,
        payload: change.payload,
      });
    } catch (error) {
      // The log must never block the write path; a failure is reported, not thrown.
      console.warn('[metainfer-lab] wal append failed:', error?.message ?? error);
    }
    notifyNode(projectId, node, previous ? 'node.updated' : 'node.created');
    return tables.nodes.put(key, node);
  }

  function deleteNode(projectId, nodeId) {
    guardWrite('deleteNode');
    const entry = indexFor(projectId);
    const previous = entry.nodes.get(nodeId);
    if (previous) unlinkParents(entry, previous);
    entry.nodes.delete(nodeId);
    const at = entry.nodeOrder.findIndex((candidate) => candidate.id === nodeId);
    if (at >= 0) entry.nodeOrder.splice(at, 1);
    recordChange(projectId, nodeId, 'node.removed', null, null);
    try {
      wal.append({
        projectId,
        nodeId,
        kind: 'node.removed',
        revision: getProject(projectId)?.revision ?? null,
        payload: previous ? { status: previous.status ?? null, title: previous.title ?? '' } : null,
      });
    } catch (error) {
      console.warn('[metainfer-lab] wal append failed:', error?.message ?? error);
    }
    notifyNode(projectId, { id: nodeId }, 'node.removed');
    return tables.nodes.delete(nodeStorageKey(projectId, nodeId));
  }

  /** Remove every record owned by one project (nodes/runs/cycles + events + project). */
  async function deleteProject(projectId) {
    guardWrite('deleteProject');
    indexes.delete(projectId);
    await archive.removeProject(projectId);
    const prefix = `${projectId}__`;
    for (const table of ['nodes', 'runs', 'cycles']) {
      const keys = [];
      for (const key of tables[table].keys()) {
        if (key.startsWith(prefix)) keys.push(key);
      }
      for (const key of keys) await tables[table].delete(key);
    }
    // Events: close the SQLite handle first (Windows cannot unlink an open
    // database), then drop the file; the legacy per-record files go too.
    eventStore.deleteProject(projectId);
    legacyEvents.deleteProject(projectId);
    await tables.projects.delete(projectId);
  }

  /**
   * Append one LabEvent; mutates `project.counters.eventSeq` (caller saves project).
   * @returns {Promise<object>} the stored event.
   */
  async function appendEvent(project, type, payload = {}) {
    guardWrite('appendEvent');
    project.counters = project.counters ?? {};
    const buildEvent = (seq) => {
      const event = {
        seq,
        projectId: project.id,
        at: Date.now(),
        type,
        ...payload,
      };
      // Every durable event needs a cause, including writes that do not come
      // from the runtime activation path (planned cancel, merge prep, GC,
      // reconcile, dashboard edits). A type+seq fallback keeps `explain_node`
      // and the cause chain non-empty without inventing a cross-node link.
      if (event.causeId === undefined || event.causeId === null) {
        event.causeId = `${type}:${project.id}:${seq}`;
      }
      return event;
    };
    project.counters.eventSeq = (project.counters.eventSeq ?? 0) + 1;
    let event = buildEvent(project.counters.eventSeq);
    // Wave16: events live in the project's own SQLite store, not in the DSH
    // table DSH would re-parse at every boot. The store records the legacy
    // boundary in the same transaction as the first row, so a crash between the
    // two can never make an old record look new (or the reverse). No archiving
    // happens on the write path any more: the store is already indexed by seq.
    try {
      eventStore.append(project.id, event);
    } catch (error) {
      // Wave38 (join live verification): the seq counter lives in the project
      // record, but some writers append without holding the project lock, and
      // a project save can land after the event row. A stale counter then
      // proposes a seq the store already owns (UNIQUE) and every later write
      // fails with event_seq_conflict. The store is authoritative for the
      // post-migration range: re-derive the counter from its maxSeq and retry
      // once instead of failing the commit.
      if (error?.code !== 'event_seq_conflict') throw error;
      const storeMax = eventStore.maxSeq(project.id);
      if (!(Number.isInteger(storeMax) && storeMax >= project.counters.eventSeq)) throw error;
      project.counters.eventSeq = storeMax + 1;
      event = buildEvent(project.counters.eventSeq);
      eventStore.append(project.id, event);
    }
    return event;
  }

  /**
   * Crash recovery only (kernel/executor.js `recover`): remove an event written
   * by a commit that was never acknowledged. Acknowledged events are never deleted.
   */
  async function deleteEventRecord(projectId, seq) {
    guardWrite('deleteEventRecord');
    const acknowledged = getProject(projectId)?.counters?.eventSeq ?? 0;
    if (seq <= acknowledged) throw new Error(`refusing to delete acknowledged event ${projectId}#${seq}`);
    // Recovery can hit a tail that was written by the legacy log (an upgrade in
    // the middle of a crash). Remove the record from whichever source owns it.
    if (eventStore.deleteEvent(projectId, seq)) return;
    const { segTo } = segmentEnd(projectId);
    if (seq > segTo) legacyEvents.deleteOne(projectId, seq);
  }

  /**
   * Per-project event source boundaries (wave16).
   *
   * [1 .. segTo]      archived segments (written before wave16)
   * (segTo .. legacyTo] legacy per-record JSON files still on disk
   * (legacyTo .. total] this project's SQLite event store
   *
   * `legacyTo` is the sequence number the pre-wave16 log ended at. It is
   * persisted in the store's meta table before the first new row, so a crash can
   * never move the boundary. For a project that has no store file yet, nothing
   * has been written since the migration, so the whole confirmed range is legacy.
   */
  function eventBounds(projectId) {
    const project = getProject(projectId);
    const total = Number.isInteger(project?.counters?.eventSeq) ? project.counters.eventSeq : 0;
    const stored = eventStore.legacyConfirm(projectId);
    let legacyTo;
    if (stored === null) {
      const storedMax = eventStore.maxSeq(projectId);
      legacyTo = storedMax > 0 ? Math.max(0, storedMax - 1) : total;
    } else {
      legacyTo = Math.min(stored, total);
    }
    return { total, legacyTo };
  }

  function segmentEnd(projectId) {
    const descriptors = archive.listSegmentsSync(projectId);
    return { descriptors, segTo: descriptors.length ? descriptors[descriptors.length - 1].to : 0 };
  }

  function warnLegacyGap(projectId, missing) {
    if (missing.length === 0) return;
    const key = `${projectId}:${missing[0]}`;
    if (legacyGapWarned.has(key)) return;
    legacyGapWarned.add(key);
    ctx.logger?.warn?.(`[metainfer-lab] legacy event gap in ${projectId}: missing seq ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ` (+${missing.length - 5})` : ''}`);
  }

  /**
   * Read one inclusive seq range across all three sources. This is the single
   * implementation behind recentEvents/readEvents/pageEvents; it never reads a
   * source the requested range does not intersect.
   */
  function readEventRange(projectId, fromSeq, toSeq) {
    const out = [];
    if (toSeq < fromSeq) return out;
    const { descriptors, segTo } = segmentEnd(projectId);
    if (fromSeq <= segTo) {
      for (const descriptor of descriptors) {
        if (descriptor.to < fromSeq) continue;
        if (descriptor.from > toSeq) break;
        const events = archive.readSegmentSync(descriptor);
        for (const event of events) {
          if (event.seq >= fromSeq && event.seq <= toSeq) out.push(event);
        }
      }
    }
    const { legacyTo } = eventBounds(projectId);
    const legacyFrom = Math.max(fromSeq, segTo + 1);
    if (legacyFrom <= Math.min(legacyTo, toSeq)) {
      if (legacyEvents.enabled()) {
        const { events, missing } = legacyEvents.readRange(projectId, legacyFrom, Math.min(legacyTo, toSeq));
        warnLegacyGap(projectId, missing);
        for (const event of events) if (event.seq >= fromSeq && event.seq <= toSeq) out.push(event);
      } else {
        warnLegacyGap(projectId, [legacyFrom]);
      }
    }
    const storeFrom = Math.max(fromSeq, legacyTo + 1);
    if (storeFrom <= toSeq) {
      for (const event of eventStore.read(projectId, { after: storeFrom - 1, to: toSeq })) out.push(event);
    }
    out.sort((a, b) => (a?.seq ?? 0) - (b?.seq ?? 0));
    return out;
  }

  /** Last `limit` events, ascending. Bounded: reads at most `limit` records. */
  function recentEvents(projectId, limit = 40) {
    const { total } = eventBounds(projectId);
    const size = Math.max(1, Math.min(5_000, Number.isFinite(limit) ? Math.trunc(limit) : 40));
    if (total <= 0) return [];
    return readEventRange(projectId, Math.max(1, total - size + 1), total);
  }

  /**
   * One event page: O(log n + page), and — unlike wave9 — it does not load a
   * project's whole history to answer it.
   * @returns {{events: object[], nextSeq: number|null, total: number, hasMore: boolean}}
   */
  function pageEvents(projectId, { after = 0, limit = 100 } = {}) {
    const size = Math.max(1, Math.min(1_000, Number.isFinite(limit) ? limit : 100));
    const { total, legacyTo } = eventBounds(projectId);
    const start = Math.max(0, Number.isFinite(after) ? Math.trunc(after) : 0);
    if (start >= total) return { events: [], nextSeq: null, total, hasMore: false };
    const { descriptors, segTo } = segmentEnd(projectId);
    const page = [];
    let cursor = start;

    // 1. Archived segments ([1 .. segTo]).
    if (cursor < segTo) {
      for (const descriptor of descriptors) {
        if (page.length >= size) break;
        if (descriptor.to <= cursor) continue;
        for (const event of archive.readSegmentSync(descriptor)) {
          if (event.seq <= cursor) continue;
          page.push({ ...event });
          cursor = event.seq;
          if (page.length >= size) break;
        }
      }
    }

    // 2. Legacy per-record JSON ((segTo .. legacyTo]). Only the page's range is
    //    read; a missing record is reported, never silently dropped as "empty".
    if (page.length < size && cursor < legacyTo) {
      const from = Math.max(cursor, segTo) + 1;
      const to = Math.min(legacyTo, from + (size - page.length) - 1);
      if (from <= to) {
        if (legacyEvents.enabled()) {
          const { events, missing } = legacyEvents.readRange(projectId, from, to);
          warnLegacyGap(projectId, missing);
          for (const event of events) {
            if (event.seq <= cursor) continue;
            page.push({ ...event });
            cursor = event.seq;
            if (page.length >= size) break;
          }
        } else {
          // The counter says those events exist but their files are not where we
          // look: that is a broken install, not an empty history.
          warnLegacyGap(projectId, [from]);
        }
      }
    }

    // 3. The project's event store ((legacyTo .. total]).
    if (page.length < size && cursor < total) {
      const events = eventStore.read(projectId, {
        after: Math.max(cursor, legacyTo),
        to: total,
        limit: size - page.length,
      });
      for (const event of events) {
        if (event.seq <= cursor) continue;
        page.push({ ...event });
        cursor = event.seq;
      }
    }

    const hasMore = cursor < total;
    return { events: page, nextSeq: hasMore ? cursor : null, total, hasMore };
  }

  /** @returns {Array<object>} events with seq > after, ascending (all of them). */
  function listEvents(projectId, after = 0) {
    const { total } = eventBounds(projectId);
    const start = Math.max(0, Number.isFinite(after) ? Math.trunc(after) : 0);
    if (start >= total) return [];
    return readEventRange(projectId, start + 1, total);
  }

  /**
   * Cancel the crash-recovery path's "unconfirmed tail" read: events the log
   * holds beyond `acknowledged`, re-read from the same sources recovery always
   * used (wave16 keeps that semantic; only the file format moved).
   */
  function readEventsAfter(projectId, acknowledged) {
    // Crash recovery reads the PHYSICAL tail, which may extend past the
    // acknowledged watermark (`counters.eventSeq`): those are exactly the events
    // an interrupted commit left behind. Capping at the watermark would hide the
    // very rows recovery must discard (the wave16 kernel regression).
    const { total, legacyTo } = eventBounds(projectId);
    const { segTo } = segmentEnd(projectId);
    const physical = Math.max(total, legacyTo, segTo, eventStore.maxSeq(projectId));
    if (acknowledged >= physical) return [];
    return readEventRange(projectId, acknowledged + 1, physical);
  }

  /**
   * Indexed event query for paths that used to filter the whole log:
   * type/time-window lookups (observer escalation dedupe) and type lookups
   * (expert rollback, retrospectives). New events are answered by SQLite; the
   * legacy range is scanned only when the caller opts in (`includeLegacy`), so
   * the hot observer tick never walks 90k files.
   */
  function queryEvents(projectId, options = {}) {
    const { types = null, typePrefix = null, sinceAt = 0, nodeId = null, code = null, limit = 500, order = 'asc', includeLegacy = false } = options;
    const size = Math.max(1, Math.min(5_000, Number.isFinite(limit) ? Math.trunc(limit) : 500));
    let rows = eventStore.query(projectId, { types, typePrefix, sinceAt, nodeId, code, limit: size, order });
    const matches = (event) => {
      if (Array.isArray(types) && types.length > 0 && !types.includes(event.type)) return false;
      if (typeof typePrefix === 'string' && typePrefix.length > 0 && !String(event.type ?? '').startsWith(typePrefix)) return false;
      if (sinceAt > 0 && Number(event.at) < sinceAt) return false;
      if (nodeId && event.nodeId !== nodeId) return false;
      if (code && (event.data?.code ?? event.code) !== code) return false;
      return true;
    };
    // Skip the file-by-file legacy scan when the caller's window starts after
    // the migration point: no legacy record can match (wave16 perf guard).
    const legacyAt = eventStore.legacyConfirmAt(projectId);
    const legacyReachable = includeLegacy && (sinceAt <= 0 || legacyAt === null || Number(legacyAt) >= Number(sinceAt));
    if (legacyReachable) {
      const { legacyTo } = eventBounds(projectId);
      if (legacyTo > 0) {
        // readEventRange serves the archived part from segments and only walks
        // the un-compacted tail as files (a full-window filter query, so rare).
        const legacyMatches = readEventRange(projectId, 1, legacyTo).filter(matches);
        rows = [...legacyMatches, ...rows].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
        if (order === 'desc') rows.reverse();
        rows = rows.slice(0, size);
      }
    }
    return rows;
  }

  /**
   * Exact cause lookup for explain_node's out-of-window fallback. Indexed in the
   * project store; the legacy fallback walks history once (only when the cause
   * is genuinely older than the migration point).
   */
  function findEventByCause(projectId, causeId) {
    const hit = eventStore.findByCause(projectId, causeId);
    if (hit) return hit;
    if (!legacyEvents.enabled()) return null;
    const { legacyTo } = eventBounds(projectId);
    if (legacyTo <= 0) return null;
    for (const event of readEventRange(projectId, 1, legacyTo)) {
      if (event?.causeId === causeId) return event;
      if (event?.data?.causeId === causeId) return event;
    }
    return null;
  }

  /**
   * Confirmed events with `seq > afterSeq` (bounded by `counters.eventSeq`).
   * Long-poll and ledger readers use this so an unconfirmed commit tail is never
   * exposed to a client.
   */
  function readConfirmedEvents(projectId, afterSeq = 0) {
    const { total } = eventBounds(projectId);
    if (!Number.isFinite(afterSeq) || afterSeq >= total) return [];
    return readEventRange(projectId, Math.max(1, Math.trunc(afterSeq) + 1), total);
  }

  /**
   * Optional maintenance: compact the legacy per-record log of one project into
   * the same zstd segments the archive already uses. Kept OFF the boot path
   * (wave16 removed the startup drain): until it runs, history is read on demand
   * from the JSON files. Once compacted, the same read path serves it from far
   * fewer files.
   */
  async function archiveEvents(projectId, { maxSegments = Infinity } = {}) {
    if (!legacyEvents.enabled()) return { archived: 0, segments: (await archive.listSegments(projectId)).length };
    const { legacyTo } = eventBounds(projectId);
    const { segTo } = segmentEnd(projectId);
    let from = segTo + 1;
    let archived = 0;
    let segments = 0;
    while (from <= legacyTo && segments < maxSegments) {
      const to = Math.min(legacyTo, from + archive.segmentSize - 1);
      const { events, missing } = legacyEvents.readRange(projectId, from, to);
      if (missing.length > 0) {
        // A gap would break segment contiguity; leave the originals in place and
        // report instead of writing a segment that pretends the range is whole.
        throw Object.assign(new Error(`legacy event gap in ${projectId}: ${missing.slice(0, 5).join(', ')}`), { code: 'legacy_event_gap' });
      }
      const descriptor = await archive.writeSegment(projectId, events);
      // Verify by reading the segment back before deleting anything: a verified
      // archive is the only thing that may remove the original records.
      const readBack = archive.readSegmentSync(descriptor);
      if (readBack.length !== events.length || readBack[0]?.seq !== from || readBack[readBack.length - 1]?.seq !== to) {
        throw Object.assign(new Error(`segment verification failed for ${projectId} ${from}-${to}`), { code: 'archive_verify_failed' });
      }
      for (const event of events) legacyEvents.deleteOne(projectId, event.seq);
      archived += events.length;
      segments += 1;
      from = to + 1;
    }
    return { archived, segments: (await archive.listSegments(projectId)).length };
  }

  /** Compact every project's legacy log (explicit maintenance CLI only). */
  async function drainEvents(projectId) {
    const result = await archiveEvents(projectId);
    return result.archived ?? 0;
  }

  /** Bounded run page, newest first (S3). */
  function pageRuns(projectId, { limit = 50, cursor = null } = {}) {
    const entry = indexFor(projectId);
    const size = Math.max(1, Math.min(500, Number.isFinite(limit) ? limit : 50));
    let start = 0;
    if (cursor) {
      const index = entry.runs.findIndex((run) => run.id === cursor);
      start = index >= 0 ? index + 1 : 0;
    }
    const runs = entry.runs.slice(start, start + size).map((run) => ({ ...run }));
    return { runs, nextCursor: runs.length > 0 && start + size < entry.runs.length ? runs[runs.length - 1].id : null, total: entry.runs.length };
  }

  /** Changes since a project revision (S10). `full` means the journal cannot answer. */
  // ---------------------------------------------------------------------------
  // Slices: saved queries/views (selection, status filter, pins). Opaque query JSON;
  // the UI decides how to evaluate it.
  // ---------------------------------------------------------------------------
  const sliceKeyOf = (projectId, id) => `${projectId}__${id}`;

  function listSlices(projectId) {
    const prefix = projectId + '__';
    const out = [];
    for (const [key, value] of tables.slices.entries()) {
      if (key.startsWith(prefix)) out.push(value);
    }
    return out.sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
  }

  function getSlice(projectId, id) {
    return tables.slices.get(sliceKeyOf(projectId, id));
  }

  async function saveSlice(projectId, slice) {
    guardWrite('saveSlice');
    await tables.slices.put(sliceKeyOf(projectId, slice.id), slice);
    try {
      wal.append({ projectId, kind: slice.__created === true ? 'slice.created' : 'slice.updated', payload: { id: slice.id, name: slice.name } });
    } catch { /* ignore */ }
    return slice;
  }

  async function deleteSlice(projectId, id) {
    guardWrite('deleteSlice');
    await tables.slices.delete(sliceKeyOf(projectId, id));
    try { wal.append({ projectId, kind: 'slice.deleted', payload: { id } }); } catch { /* ignore */ }
    return { deleted: true };
  }

  // ---------------------------------------------------------------------------
  // Questions: anchored, asynchronously answered. A question references nodes and
  // other questions (its own DAG) and records the baseline it was asked against.
  // ---------------------------------------------------------------------------
  const questionKeyOf = (projectId, id) => `${projectId}__${id}`;

  function listQuestions(projectId, filter = {}) {
    const prefix = projectId + '__';
    const out = [];
    for (const [key, value] of tables.questions.entries()) {
      if (!key.startsWith(prefix)) continue;
      if (filter.status !== undefined && filter.status !== null && value.status !== filter.status) continue;
      out.push(value);
    }
    return out.sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));
  }

  function getQuestion(projectId, id) {
    return tables.questions.get(questionKeyOf(projectId, id));
  }

  async function saveQuestion(projectId, question) {
    guardWrite('saveQuestion');
    await tables.questions.put(questionKeyOf(projectId, question.id), question);
    try {
      wal.append({
        projectId,
        kind: question.__created === true ? 'question.created' : 'question.updated',
        payload: { id: question.id, status: question.status },
      });
    } catch { /* ignore */ }
    return question;
  }

  async function answerQuestion(projectId, id, answer = {}) {
    guardWrite('answerQuestion');
    const current = tables.questions.get(questionKeyOf(projectId, id));
    if (current === undefined) return null;
    const next = {
      ...current,
      status: 'answered',
      answer: {
        text: String(answer.text ?? ''),
        evidence: Array.isArray(answer.evidence) ? answer.evidence : [],
        by: answer.by ?? null,
        at: Date.now(),
      },
      answeredAt: Date.now(),
    };
    delete next.__created;
    await tables.questions.put(questionKeyOf(projectId, id), next);
    try {
      wal.append({ projectId, kind: 'question.answered', payload: { id, by: answer.by ?? null } });
    } catch { /* ignore */ }
    return next;
  }

  async function deleteQuestion(projectId, id) {
    guardWrite('deleteQuestion');
    await tables.questions.delete(questionKeyOf(projectId, id));
    try { wal.append({ projectId, kind: 'question.deleted', payload: { id } }); } catch { /* ignore */ }
    return { deleted: true };
  }

  // ---------------------------------------------------------------------------
  // Attributes (tags): namespaced, multi-valued annotations on any subject. The
  // namespace registry decides cardinality/visibility; the store only persists.
  // ---------------------------------------------------------------------------
  const attributeKeyOf = (projectId, subjectType, subjectId, key) => `${projectId}__${subjectType}__${subjectId}__${key}`;

  function listNamespaces(projectId) {
    const prefix = projectId + '__';
    const out = [];
    for (const [key, value] of tables.namespaces.entries()) {
      if (key.startsWith(prefix)) out.push(value);
    }
    return out.sort((a, b) => String(a.prefix).localeCompare(String(b.prefix)));
  }

  function getNamespace(projectId, prefix) {
    return tables.namespaces.get(`${projectId}__${prefix}`);
  }

  async function saveNamespace(projectId, record) {
    guardWrite('saveNamespace');
    await tables.namespaces.put(`${projectId}__${record.prefix}`, record);
    try { wal.append({ projectId, kind: 'namespace.registered', payload: { prefix: record.prefix } }); } catch { /* ignore */ }
    return record;
  }

  function listAttributes(projectId, subjectType = null, subjectId = null) {
    const prefix = projectId + '__';
    const scoped = subjectType !== null && subjectId !== null ? `${prefix}${subjectType}__${subjectId}__` : prefix;
    const out = [];
    for (const [key, value] of tables.attributes.entries()) {
      if (key.startsWith(scoped)) out.push(value);
    }
    return out;
  }

  async function setAttribute(projectId, entry = {}) {
    guardWrite('setAttribute');
    const subjectType = String(entry.subjectType ?? '');
    const subjectId = String(entry.subjectId ?? '');
    const key = String(entry.key ?? '');
    if (subjectType === '' || subjectId === '' || key === '') throw new Error('attribute needs subjectType, subjectId and key');
    const recordKey = attributeKeyOf(projectId, subjectType, subjectId, key);
    const previous = tables.attributes.get(recordKey);
    const incoming = Array.isArray(entry.values) ? entry.values : [entry.value];
    const values = entry.append === true
      ? [...new Set([...(previous?.values ?? []), ...incoming.filter((value) => value !== null && value !== undefined && value !== '')])]
      : incoming.filter((value) => value !== null && value !== undefined && value !== '');
    const record = {
      projectId,
      subjectType,
      subjectId,
      key,
      values,
      by: entry.by ?? null,
      at: Date.now(),
    };
    await tables.attributes.put(recordKey, record);
    try {
      wal.append({
        projectId,
        nodeId: subjectType === 'node' ? subjectId : null,
        kind: 'attribute.set',
        payload: { subjectType, subjectId, key, values },
      });
    } catch { /* ignore */ }
    return record;
  }

  async function removeAttribute(projectId, subjectType, subjectId, key, value) {
    guardWrite('removeAttribute');
    const recordKey = attributeKeyOf(projectId, subjectType, subjectId, key);
    const previous = tables.attributes.get(recordKey);
    let removed = false;
    if (previous !== undefined) {
      if (value === undefined || value === null || value === '') {
        await tables.attributes.delete(recordKey);
        removed = true;
      } else {
        const values = (previous.values ?? []).filter((entry) => entry !== value);
        if (values.length === 0) await tables.attributes.delete(recordKey);
        else await tables.attributes.put(recordKey, { ...previous, values, at: Date.now() });
        removed = values.length !== (previous.values ?? []).length;
      }
    }
    try {
      wal.append({
        projectId,
        nodeId: subjectType === 'node' ? String(subjectId) : null,
        kind: 'attribute.removed',
        payload: { subjectType, subjectId, key, value: value ?? null },
      });
    } catch { /* ignore */ }
    return { removed };
  }

  // ---------------------------------------------------------------------------
  // Collections (clusters): a named set with membership. Static collections store
  // membership rows; dynamic ones carry a query and evaluate it on read, so they
  // never drift. Collections can contain collections (multi-level index).
  // ---------------------------------------------------------------------------
  const collectionKeyOf = (projectId, id) => `${projectId}__${id}`;
  const memberKeyOf = (projectId, collectionId, type, id) => `${projectId}__${collectionId}__${type}__${id}`;

  function listCollections(projectId) {
    const prefix = projectId + '__';
    const out = [];
    for (const [key, value] of tables.collections.entries()) {
      if (key.startsWith(prefix)) out.push(value);
    }
    return out.sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
  }

  function getCollection(projectId, id) {
    return tables.collections.get(collectionKeyOf(projectId, id));
  }

  function listCollectionMembers(projectId, collectionId) {
    const prefix = `${projectId}__${collectionId}__`;
    const out = [];
    for (const [key, value] of tables.collection_members.entries()) {
      if (key.startsWith(prefix)) out.push(value);
    }
    return out.sort((a, b) => (Number(a.addedAt) || 0) - (Number(b.addedAt) || 0));
  }

  function collectionsOfMember(projectId, memberType, memberId) {
    const suffix = `__${memberType}__${memberId}`;
    const prefix = projectId + '__';
    const out = [];
    for (const [key, value] of tables.collection_members.entries()) {
      if (key.startsWith(prefix) && key.endsWith(suffix)) out.push(value);
    }
    return out;
  }

  /** Depth of a collection in the nesting DAG (roots are 1). */
  function collectionDepth(projectId, id, seen = new Set()) {
    if (seen.has(id)) return 0;
    seen.add(id);
    let depth = 1;
    for (const [key, value] of tables.collection_members.entries()) {
      if (!key.startsWith(projectId + '__')) continue;
      if (value.memberType !== 'collection' || value.memberId !== id) continue;
      depth = Math.max(depth, 1 + collectionDepth(projectId, value.collectionId, seen));
    }
    return depth;
  }

  function collectionHasDynamic(projectId, id) {
    const row = getCollection(projectId, id);
    return row !== undefined && row.kind === 'dynamic';
  }

  /** True when `candidateId` is `ancestorId` or nested below it (cycle guard). */
  function collectionReaches(projectId, candidateId, ancestorId) {
    if (candidateId === ancestorId) return true;
    const seen = new Set();
    const queue = [candidateId];
    while (queue.length > 0) {
      const current = queue.shift();
      if (seen.has(current)) continue;
      seen.add(current);
      for (const member of listCollectionMembers(projectId, current)) {
        if (member.memberType !== 'collection') continue;
        if (member.memberId === ancestorId) return true;
        queue.push(member.memberId);
      }
    }
    return false;
  }

  async function saveCollection(projectId, collection) {
    guardWrite('saveCollection');
    await tables.collections.put(collectionKeyOf(projectId, collection.id), collection);
    try {
      wal.append({ projectId, kind: collection.__created === true ? 'collection.created' : 'collection.updated', payload: { id: collection.id, name: collection.name } });
    } catch { /* ignore */ }
    return collection;
  }

  async function deleteCollection(projectId, id) {
    guardWrite('deleteCollection');
    await tables.collections.delete(collectionKeyOf(projectId, id));
    // Remove the collection's own members AND the rows where it is a member of a
    // parent; leaving the latter behind made a deleted child appear in its parent.
    const ownPrefix = `${projectId}__${id}__`;
    for (const key of [...tables.collection_members.keys()]) {
      if (key.startsWith(ownPrefix)) await tables.collection_members.delete(key);
    }
    for (const [key, value] of [...tables.collection_members.entries()]) {
      if (!key.startsWith(projectId + '__')) continue;
      if (value.memberType === 'collection' && String(value.memberId) === String(id)) {
        await tables.collection_members.delete(key);
      }
    }
    try {
      wal.append({ projectId, kind: 'collection.dissolved', payload: { id } });
    } catch { /* ignore */ }
    return { deleted: true };
  }

  async function addCollectionMember(projectId, collectionId, memberType, memberId, addedBy = null) {
    guardWrite('addCollectionMember');
    if (!getCollection(projectId, collectionId)) throw new Error(`collection not found: ${collectionId}`);
    if (memberType === 'collection') {
      // Adding `memberId` under `collectionId` is a cycle when memberId already
      // (transitively) contains collectionId.
      if (collectionReaches(projectId, memberId, collectionId)) {
        throw new Error('collection cycle: a collection cannot contain itself');
      }
      if (!getCollection(projectId, memberId)) throw new Error(`collection not found: ${memberId}`);
      // Dynamic collections have no membership rows, so they cannot take part in a
      // nesting tree; depth is capped so a view can always render the hierarchy.
      if (collectionHasDynamic(projectId, collectionId) || collectionHasDynamic(projectId, memberId)) {
        throw new Error('dynamic collections cannot be nested');
      }
      const depth = collectionDepth(projectId, collectionId) + collectionDepth(projectId, memberId);
      if (depth > 8) throw new Error(`collection nesting too deep (${depth} > 8)`);
    }
    const record = {
      projectId,
      collectionId,
      memberType: String(memberType),
      memberId: String(memberId),
      addedBy,
      addedAt: Date.now(),
    };
    await tables.collection_members.put(memberKeyOf(projectId, collectionId, memberType, memberId), record);
    try {
      wal.append({ projectId, nodeId: memberType === 'node' ? String(memberId) : null, kind: 'collection.member.added', payload: { collectionId, memberType, memberId } });
    } catch { /* ignore */ }
    return record;
  }

  async function removeCollectionMember(projectId, collectionId, memberType, memberId) {
    guardWrite('removeCollectionMember');
    await tables.collection_members.delete(memberKeyOf(projectId, collectionId, memberType, memberId));
    try {
      wal.append({ projectId, nodeId: memberType === 'node' ? String(memberId) : null, kind: 'collection.member.removed', payload: { collectionId, memberType, memberId } });
    } catch { /* ignore */ }
    return { removed: true };
  }

  // ---------------------------------------------------------------------------
  // Favorites: project-scoped bookmarks (node | cluster | question | commit).
  // ---------------------------------------------------------------------------
  const favoriteKeyOf = (projectId, type, id) => `${projectId}__${String(type)}__${String(id)}`;

  function listFavorites(projectId) {
    const prefix = projectId + '__';
    const out = [];
    for (const [key, value] of tables.favorites.entries()) {
      if (!key.startsWith(prefix)) continue;
      out.push(value);
    }
    return out.sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));
  }

  async function addFavorite(projectId, entry = {}) {
    guardWrite('addFavorite');
    const record = {
      projectId,
      type: String(entry.type ?? 'node'),
      id: String(entry.id ?? ''),
      note: typeof entry.note === 'string' ? entry.note : '',
      by: entry.by ?? null,
      at: Date.now(),
    };
    if (record.id === '') throw new Error('favorite requires an id');
    await tables.favorites.put(favoriteKeyOf(projectId, record.type, record.id), record);
    try {
      wal.append({ projectId, nodeId: record.type === 'node' ? record.id : null, kind: 'favorite.added', payload: { type: record.type, id: record.id } });
    } catch { /* the bookmark itself is already stored */ }
    return record;
  }

  async function removeFavorite(projectId, type, id) {
    guardWrite('removeFavorite');
    const key = favoriteKeyOf(projectId, type, id);
    const existed = tables.favorites.get(key) !== undefined;
    await tables.favorites.delete(key);
    try {
      wal.append({ projectId, nodeId: type === 'node' ? String(id) : null, kind: 'favorite.removed', payload: { type, id } });
    } catch { /* ignore */ }
    return { removed: existed };
  }

  function changesSince(projectId, sinceRevision) {
    const project = getProject(projectId);
    const revision = project?.revision ?? 0;
    const since = Number.isFinite(Number(sinceRevision)) ? Number(sinceRevision) : 0;
    if (since >= revision) return { unchanged: true, revision };
    const entry = indexFor(projectId);
    if (entry.changes.length === 0 || (entry.changeOverflowAt !== null && since < entry.changeOverflowAt)) {
      return { full: true, revision, reason: entry.changes.length === 0 ? 'journal_empty' : 'journal_overflow' };
    }
    const latest = new Map();
    for (const change of entry.changes) {
      if (change.revision < since) continue;
      latest.set(change.nodeId, change);
    }
    const changed = [];
    const removed = [];
    for (const change of latest.values()) {
      if (change.kind === 'node.removed') { removed.push(change.nodeId); continue; }
      const node = entry.nodes.get(change.nodeId);
      if (!node) { removed.push(change.nodeId); continue; }
      changed.push({
        id: node.id,
        status: node.status,
        rev: node.rev ?? 0,
        title: node.title ?? '',
        priority: node.priority?.class ?? null,
        updatedAt: node.timestamps?.updatedAt ?? null,
      });
    }
    return { unchanged: false, revision, changed, removed, fromRevision: since };
  }

  function saveRun(projectId, run) {
    guardWrite('saveRun');
    const entry = indexFor(projectId);
    const at = entry.runs.findIndex((candidate) => candidate.id === run.id);
    if (at >= 0) entry.runs.splice(at, 1);
    insertSorted(entry.runs, run, (a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
    return tables.runs.put(`${projectId}__${run.id}`, run);
  }

  function getRun(projectId, runId) {
    return tables.runs.get(`${projectId}__${runId}`);
  }

  function listRuns(projectId, limit = 50) {
    return indexFor(projectId).runs.slice(0, Math.max(1, limit)).map((run) => ({ ...run }));
  }

  function saveCycle(projectId, cycle) {
    guardWrite('saveCycle');
    const entry = indexFor(projectId);
    const at = entry.cycles.findIndex((candidate) => candidate.id === cycle.id);
    if (at >= 0) entry.cycles.splice(at, 1);
    insertSorted(entry.cycles, cycle, (a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
    return tables.cycles.put(`${projectId}__${cycle.id}`, cycle);
  }

  function listCycles(projectId, limit = 50) {
    return indexFor(projectId).cycles.slice(0, Math.max(1, limit)).map((cycle) => ({ ...cycle }));
  }

  /** Current maximum event seq for a project (0 when none). */
  function maxEventSeq(projectId) {
    const project = getProject(projectId);
    return project?.counters?.eventSeq ?? 0;
  }

  /** @param {'off'|'warn'|'throw'} mode */
  function setStrictWrites(mode) {
    if (!['off', 'warn', 'throw'].includes(mode)) throw new Error(`unknown strictWrites mode: ${mode}`);
    writeGuard.mode = mode;
  }

  function writeStats() {
    return { mode: writeGuard.mode, unpermitted: writeGuard.unpermitted, byOp: { ...writeGuard.byOp } };
  }

  return {
    domainName: DOMAIN_NAME,
    withWritePermit,
    setStrictWrites,
    writeStats,
    worktreeRootFor,
    withProjectLock,
    isProjectLocked,
    getProject,
    listProjects,
    saveProject,
    getNode,
    listNodes,
    countNodes,
    countArchived,
    hasChildren,
    childrenOf,
    saveNode,
    subscribeNodes,
    deleteNode,
    deleteProject,
    appendEvent,
    archiveEvents,
    drainEvents,
    listEventSegments: (projectId) => archive.listSegments(projectId),
    deleteEventRecord,
    listEvents,
    pageEvents,
    recentEvents,
    readEventsAfter,
    queryEvents,
    findEventByCause,
    readConfirmedEvents,
    eventBounds,
    legacyEventsEnabled: () => legacyEvents.enabled(),
    changesSince,
    listFavorites,
    addFavorite,
    removeFavorite,
    listSlices,
    getSlice,
    saveSlice,
    deleteSlice,
    listQuestions,
    getQuestion,
    saveQuestion,
    answerQuestion,
    deleteQuestion,
    listAttributes,
    setAttribute,
    removeAttribute,
    listNamespaces,
    getNamespace,
    saveNamespace,
    listCollections,
    getCollection,
    listCollectionMembers,
    collectionsOfMember,
    saveCollection,
    deleteCollection,
    addCollectionMember,
    removeCollectionMember,
    /**
     * Read the DAG write-ahead log.
     * `fromSeq` is exclusive (cursor semantics); `toSeq` is inclusive.
     */
    walQuery: (input = {}) => {
      ensureWalSeed(input.projectId);
      return wal.query(input);
    },
    walLatestSeq: (projectId) => {
      ensureWalSeed(projectId);
      return {
        projectId,
        seq: wal.latestSeq(projectId),
        globalSeq: wal.latestGlobalSeq(projectId),
        count: wal.count(projectId),
      };
    },
    walKinds: () => [...WAL_KINDS],
    pageRuns,
    maxEventSeq,
    saveRun,
    getRun,
    listRuns,
    saveCycle,
    listCycles,
    flushActorKeys: async () => {
      await flushActorKeyStore();
      if (actorKeyWrites.size > 0) await Promise.allSettled([...actorKeyWrites]);
    },
    listActorKeys: () => [...tables.actor_keys.entries()].map(([, value]) => ({ ...value })),
    close: async () => {
      try { eventStore.close(); } catch { /* already closed */ }
      try { wal.close(); } catch { /* already closed */ }
      await flushActorKeyStore();
      if (actorKeyWrites.size > 0) await Promise.allSettled([...actorKeyWrites]);
      return domain.close();
    },
  };
}
