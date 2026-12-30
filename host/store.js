import { reportFault } from './observability/faults.js';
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
import { isDeepStrictEqual } from 'node:util';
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
import { createStoragePaths } from './lab/storage-paths.js';
import { createRecordMigration } from './lab/record-migration.js';
import { createEventPagination } from './lab/event-pagination.js';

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
  'favorites',
  'collections',
  'collection_members',
  'attributes',
  'namespaces',
  'questions',
  'formal',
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
  // Git for Windows aborts `git worktree add` with `fatal: '$GIT_DIR' too big`
  // when the worktree path is too long; Mothership's DSH_HOME is deep enough
  // to hit that limit, so Windows uses a short per-user root instead.
  if (process.platform === 'win32') {
    return path.join(os.homedir(), '.metainfer-worktrees', projectId);
  }
  return path.join(dshHome(), 'metainfer-research-lab', 'worktrees', projectId);
}

const V2_KEY_RE = /^k2_([0-9a-f]+)_([0-9a-f]+)$/;

/**
 * True iff `${projectId}__${recordId}` has a UNIQUE `__` split position
 * (including overlapping matches, so neither trailing `_` on `projectId` nor
 * leading `_` on `recordId` nor internal `__` is allowed).
 */
export function isUnambiguousLegacyKeyPair(projectId, recordId) {
  return typeof projectId === 'string' && projectId.length > 0
    && typeof recordId === 'string' && recordId.length > 0
    && !projectId.includes('__')
    && !recordId.includes('__')
    && !projectId.endsWith('_')
    && !recordId.startsWith('_');
}

/**
 * Collision-free, bijective physical storage key over `/^[a-zA-Z0-9_-]+$/`:
 * - Plain unambiguous pairs keep legacy `${projectId}__${recordId}`.
 * - All other pairs (e.g. `(p_, n)`, `(p, _n)`, `(p, child__n)`, `(p__child, n)`,
 *   `(__k2, 1_p__child__n)`) use `k2_<hex(projectId)>_<hex(recordId)>`, which
 *   contains ZERO `__` substrings and is therefore disjoint from every legacy key.
 */
export function recordStorageKey(projectId, recordId) {
  if (isUnambiguousLegacyKeyPair(projectId, recordId)) {
    return `${projectId}__${recordId}`;
  }
  const pHex = Buffer.from(String(projectId), 'utf8').toString('hex');
  const rHex = Buffer.from(String(recordId), 'utf8').toString('hex');
  return `k2_${pHex}_${rHex}`;
}

export function nodeStorageKey(projectId, nodeId) {
  return recordStorageKey(projectId, nodeId);
}

function decodeStorageKey(key) {
  if (typeof key !== 'string' || key.length === 0) return { format: 'unknown' };
  if (!key.includes('__')) {
    const match = V2_KEY_RE.exec(key);
    if (match && match[1].length % 2 === 0 && match[2].length % 2 === 0) {
      const projectId = Buffer.from(match[1], 'hex').toString('utf8');
      const recordId = Buffer.from(match[2], 'hex').toString('utf8');
      if (projectId.length > 0 && recordId.length > 0) {
        return { format: 'v2', projectId, recordId };
      }
    }
    return { format: 'unknown' };
  }
  // Find every `__` split position including overlapping matches (e.g. `p___n`).
  const splits = [];
  for (let i = 0; i <= key.length - 2; i += 1) {
    if (key[i] === '_' && key[i + 1] === '_' && i > 0 && i + 2 < key.length) {
      splits.push({ projectId: key.slice(0, i), recordId: key.slice(i + 2) });
    }
  }
  if (splits.length === 1) {
    return { format: 'legacy_unique', projectId: splits[0].projectId, recordId: splits[0].recordId };
  }
  return { format: 'legacy_ambiguous', splits };
}

function storeClosedError(op) {
  const error = new Error(`store is closing or closed: cannot execute ${op}`);
  error.code = 'store_closed';
  return error;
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

export function withWritePermit(fn) {
  return writePermit.run({ kernel: true }, fn);
}

function readCtxConfig(ctx) {
  try {
    return ctx.config ?? {};
  } catch (fault) {
    reportFault('store.readCtxConfig:211', fault);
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
        write.catch(fault => reportFault('store.openStore:256', fault)).finally(() => actorKeyWrites.delete(write));
      }
      return write;
    },
  });
  // DAG write-ahead log: durable, monotonic, queryable by cursor/range. Kept next
  // to the event archive so the operator finds all audit trails in one place.
  const wal = createWal({
    file: cfg?.kernel?.walFile ?? path.join(dshHome(), 'metainfer-research-lab', 'wal.sqlite'),
  });
  const projectLockScope = new AsyncLocalStorage();
  const PERSIST_SKIPPED = Symbol('persist_skipped');
  let storeClosing = false;
  let storeClosed = false;
  const storageConflicts = [];
  const pendingLegacyCleanup = new Map();
  const projectEpochs = new Map();
  const walSeeded = new Set();
  const keyWriteChains = new Map();
  const projectInFlight = new Map();
  const projectBarriers = new Map();
  /** Active post-delete filesystem cleanup guards: byteKey -> { label, segs, count, worktreeCount, rootCount } */
  const activeCleanupPaths = new Map();
  /** Active in-flight kernel write/recovery path claims: byteKey -> Set<{ kind, projectId, segs, label }> */
  const activeClaimPaths = new Map();
  /** Count of in-flight writes whose candidate path could not be unambiguously resolved. */
  let activeAmbiguousClaims = 0;
  const nodeWriteVersionsByProject = new Map();
  const nodeCommittedVersionsByProject = new Map();
  const pendingNodeVersionsByProject = new Map();
  const lastCommittedNodesByProject = new Map();
  const runWriteVersionsByProject = new Map();
  const runCommittedVersionsByProject = new Map();
  const pendingRunVersionsByProject = new Map();
  const lastCommittedRunsByProject = new Map();
  const cycleWriteVersionsByProject = new Map();
  const cycleCommittedVersionsByProject = new Map();
  const pendingCycleVersionsByProject = new Map();
  const lastCommittedCyclesByProject = new Map();

  function recordStorageConflict(table, key, reason) {
    const entry = { table, key, reason, at: Date.now() };
    storageConflicts.push(entry);
    if (storageConflicts.length > 200) storageConflicts.shift();
    ctx.logger?.warn?.(`[metainfer-lab] storage ownership conflict (${table}:${key}): ${reason}`);
    console.warn(`[metainfer-lab] storage ownership conflict (${table}:${key}): ${reason}`);
  }

  function projectMap(rootMap, projectId) {
    let map = rootMap.get(projectId);
    if (!map) {
      map = new Map();
      rootMap.set(projectId, map);
    }
    return map;
  }

  function trackPendingStart(rootMap, projectId, recordId, version) {
    const map = projectMap(rootMap, projectId);
    let set = map.get(recordId);
    if (!set) {
      set = new Set();
      map.set(recordId, set);
    }
    set.add(version);
  }

  function trackPendingEnd(rootMap, projectId, recordId, version) {
    const map = projectMap(rootMap, projectId);
    const set = map?.get(recordId);
    if (!set) return;
    set.delete(version);
    if (set.size === 0) map.delete(recordId);
    if (map.size === 0) rootMap.delete(projectId);
  }

  function hasNewerPending(rootMap, projectId, recordId, version) {
    const set = rootMap.get(projectId)?.get(recordId);
    if (!set) return false;
    for (const v of set) {
      if (v > version) return true;
    }
    return false;
  }

  function projectEpochOf(projectId) {
    return projectEpochs.get(projectId) ?? 0;
  }

  const { hasActivePathClaim, tryAcquireCleanupPath, acquireCleanupPath, findActiveCleanupPath, acquirePathClaim } = createStoragePaths({ activeCleanupPaths, activeClaimPaths, activeAmbiguousClaims });

  function trackInFlight(projectId, epoch, triggerPromise, drainPromise = triggerPromise) {
    let set = projectInFlight.get(projectId);
    if (!set) {
      set = new Set();
      projectInFlight.set(projectId, set);
    }
    const entry = { epoch, promise: drainPromise };
    set.add(entry);
    const cleanup = () => {
      set.delete(entry);
      if (set.size === 0) projectInFlight.delete(projectId);
    };
    triggerPromise.then(cleanup, cleanup);
  }

  /**
   * Prepare a serialized persistence write for `queueKey` while respecting
   * active `deleteProject` barriers and generation epochs BEFORE touching the
   * underlying table.
   *
   * Returns `{ raw, attach(fullPromise) }` so callers register the FULL promise
   * (including `publishCommitted` WAL/change publication!) in `keyWriteChains`
   * and `projectInFlight`. That guarantees `close()` drains both disk writes AND
   * WAL publication of every previously accepted write before closing backends.
   */
  function startSerializedPersist(projectId, queueKey, epoch, opFn) {
    const barrier = projectBarriers.get(projectId);
    const prevKey = keyWriteChains.get(queueKey);

    const attach = (fullPromise) => {
      if (fullPromise && typeof fullPromise.then === 'function') {
        let tail;
        const onSettled = () => {
          if (keyWriteChains.get(queueKey) === tail) keyWriteChains.delete(queueKey);
          return undefined;
        };
        // Register cleanup DIRECTLY on `fullPromise` BEFORE returning it to the
        // caller so FIFO microtask ordering clears `keyWriteChains` and
        // `projectInFlight` strictly before the caller's `await` resumes.
        tail = fullPromise.then(onSettled, onSettled);
        keyWriteChains.set(queueKey, tail);
        trackInFlight(projectId, epoch, fullPromise, tail);
      }
      return fullPromise;
    };

    if (!barrier && !prevKey) {
      if (storeClosed || projectEpochOf(projectId) !== epoch) {
        return { raw: PERSIST_SKIPPED, attach };
      }
      return { raw: opFn(), attach };
    }

    const waitList = [];
    if (barrier) waitList.push(barrier);
    if (prevKey) waitList.push(prevKey);
    const waitAll = waitList.length === 1 ? waitList[0] : Promise.allSettled(waitList);
    const raw = waitAll.then(() => {
      if (storeClosed || projectEpochOf(projectId) !== epoch) {
        return PERSIST_SKIPPED;
      }
      return opFn();
    });
    return { raw, attach };
  }

  const {
  clearPendingLegacyCleanup, resolveRecordOwnership, assertIncomingRecordOwnership,
  assertCanonicalKeyUnconflicted, readTableRecord, putRecordWithMigration,
  deleteNodeWithMigration, flushPendingLegacyCleanup,
  } = createRecordMigration({
  isUnambiguousLegacyKeyPair, recordStorageKey, decodeStorageKey, existing, tables,
  pendingLegacyCleanup, recordStorageConflict, ctx,
  });

  /**
   * Seed the DAG WAL for a project that predates it.
   *
   * ALWAYS reads the baseline exclusively from committed records
   * (`lastCommittedNodesByProject`), never from uncommitted optimistic writes.
   */
  function ensureWalSeed(projectId, { strict = false, snapshotOverride = null } = {}) {
    if (!projectId || storeClosed) return false;
    if (walSeeded.has(projectId)) return true;
    try {
      if ((typeof wal.isBackfilled === 'function' && wal.isBackfilled(projectId)) || wal.latestSeq(projectId) > 0) {
        walSeeded.add(projectId);
        return true;
      }
      indexFor(projectId);
      const committedMap = lastCommittedNodesByProject.get(projectId);
      const snapshot = snapshotOverride ?? (committedMap ? [...committedMap.values()] : []);
      wal.ensureBackfill(projectId, snapshot);
      walSeeded.add(projectId);
      return true;
    } catch (error) {
      console.warn('[metainfer-lab] wal seed failed:', error?.message ?? error);
      if (strict) {
        const wrapped = new Error(`wal seed failed for ${projectId}: ${error?.message ?? error}`);
        wrapped.code = 'wal_seed_failed';
        wrapped.cause = error;
        throw wrapped;
      }
      return false;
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

  function emptyIndex(projectId = null) {
    const initialRev = projectId ? (getProject(projectId)?.revision ?? 0) : 0;
    return {
      nodes: new Map(),
      nodeOrder: [],
      events: [],
      runs: [],
      cycles: [],
      children: new Map(),
      changes: [],
      changeJournalStart: initialRev,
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
    for (const [key, value] of tables.projects.entries()) {
      const projectId = value?.id ?? key;
      if (!indexes.has(projectId)) indexes.set(projectId, emptyIndex(projectId));
    }
    const indexNodes = new Map();
    for (const [key, value] of tables.nodes.entries()) {
      const resolved = resolveRecordOwnership(key, value);
      if (resolved.status !== 'resolved') {
        recordStorageConflict('nodes', key, resolved.reason);
        continue;
      }
      const { projectId, recordId, format } = resolved;
      if (!indexes.has(projectId)) indexes.set(projectId, emptyIndex(projectId));
      const entry = indexes.get(projectId);
      const node = value?.id ? value : { ...value, id: recordId };
      const existingFormat = indexNodes.get(`${projectId}\0${node.id}`);
      // Prefer canonical v2 key if both v2 and uncleaned legacy key exist.
      if (existingFormat === 'v2' && format !== 'v2') continue;
      indexNodes.set(`${projectId}\0${node.id}`, format);
      entry.nodes.set(node.id, node);
      projectMap(lastCommittedNodesByProject, projectId).set(node.id, node);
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
    const indexRuns = new Map();
    for (const [key, value] of tables.runs.entries()) {
      const resolved = resolveRecordOwnership(key, value);
      if (resolved.status !== 'resolved') {
        recordStorageConflict('runs', key, resolved.reason);
        continue;
      }
      const { projectId, recordId, format } = resolved;
      if (!indexes.has(projectId)) indexes.set(projectId, emptyIndex(projectId));
      const run = { ...value, id: recordId };
      const seenKey = `${projectId}\0${run.id}`;
      if (indexRuns.get(seenKey) === 'v2' && format !== 'v2') continue;
      indexRuns.set(seenKey, format);
      projectMap(lastCommittedRunsByProject, projectId).set(run.id, run);
    }
    for (const [projectId, runMap] of lastCommittedRunsByProject.entries()) {
      const entry = indexes.get(projectId);
      if (entry) entry.runs = [...runMap.values()].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
    }
    const indexCycles = new Map();
    for (const [key, value] of tables.cycles.entries()) {
      const resolved = resolveRecordOwnership(key, value);
      if (resolved.status !== 'resolved') {
        recordStorageConflict('cycles', key, resolved.reason);
        continue;
      }
      const { projectId, recordId, format } = resolved;
      if (!indexes.has(projectId)) indexes.set(projectId, emptyIndex(projectId));
      const cycle = { ...value, id: recordId };
      const seenKey = `${projectId}\0${cycle.id}`;
      if (indexCycles.get(seenKey) === 'v2' && format !== 'v2') continue;
      indexCycles.set(seenKey, format);
      projectMap(lastCommittedCyclesByProject, projectId).set(cycle.id, cycle);
    }
    for (const [projectId, cycleMap] of lastCommittedCyclesByProject.entries()) {
      const entry = indexes.get(projectId);
      if (entry) entry.cycles = [...cycleMap.values()].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
    }
  }

  /**
   * Rebuild one project's committed maps strictly from actual persistent
   * `tables.*` state after a partial `deleteProject` failure, while preserving
   * any newer-epoch in-flight optimistic entries until they settle right after
   * the project barrier releases.
   */
  function rebuildProjectIndex(projectId, previousNodeIds = new Set()) {
    const priorLiveIndex = indexes.get(projectId);
    const pendingNodes = pendingNodeVersionsByProject.get(projectId);
    const pendingRuns = pendingRunVersionsByProject.get(projectId);
    const pendingCycles = pendingCycleVersionsByProject.get(projectId);
    const hasPendingNode = (id) => (pendingNodes?.get(id)?.size ?? 0) > 0;
    const hasPendingRun = (id) => (pendingRuns?.get(id)?.size ?? 0) > 0;
    const hasPendingCycle = (id) => (pendingCycles?.get(id)?.size ?? 0) > 0;

    const entry = emptyIndex(projectId);
    const committedNodes = new Map();
    const committedRuns = new Map();
    const committedCycles = new Map();
    const nodeFormats = new Map();
    const runFormats = new Map();
    const cycleFormats = new Map();

    for (const [key, value] of tables.nodes.entries()) {
      const resolved = resolveRecordOwnership(key, value);
      if (resolved.status !== 'resolved' || resolved.projectId !== projectId) continue;
      const node = value?.id ? value : { ...value, id: resolved.recordId };
      if (nodeFormats.get(node.id) === 'v2' && resolved.format !== 'v2') continue;
      nodeFormats.set(node.id, resolved.format);
      entry.nodes.set(node.id, node);
      committedNodes.set(node.id, node);
    }
    // Preserve newer-epoch optimistic writes queued behind the failed deleteProject
    // barrier; their own publishCommitted/rollbackFailed will finalize them cleanly.
    if (pendingNodes) {
      for (const [nodeId, versions] of pendingNodes.entries()) {
        if (!versions || versions.size === 0) continue;
        const optimistic = priorLiveIndex?.nodes?.get(nodeId);
        if (optimistic) entry.nodes.set(nodeId, optimistic);
        else entry.nodes.delete(nodeId);
      }
    }
    entry.nodeOrder = [...entry.nodes.values()].sort(nodeCompare);
    for (const node of entry.nodes.values()) linkParents(entry, node);

    for (const [key, value] of tables.runs.entries()) {
      const resolved = resolveRecordOwnership(key, value);
      if (resolved.status !== 'resolved' || resolved.projectId !== projectId) continue;
      const run = { ...value, id: resolved.recordId };
      if (runFormats.get(run.id) === 'v2' && resolved.format !== 'v2') continue;
      runFormats.set(run.id, resolved.format);
      committedRuns.set(run.id, run);
    }
    const mergedRuns = new Map(committedRuns);
    if (pendingRuns && priorLiveIndex) {
      const priorById = new Map(priorLiveIndex.runs.map((r) => [r.id, r]));
      for (const [runId, versions] of pendingRuns.entries()) {
        if (!versions || versions.size === 0) continue;
        const optimistic = priorById.get(runId);
        if (optimistic) mergedRuns.set(runId, optimistic);
      }
    }
    entry.runs = [...mergedRuns.values()].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));

    for (const [key, value] of tables.cycles.entries()) {
      const resolved = resolveRecordOwnership(key, value);
      if (resolved.status !== 'resolved' || resolved.projectId !== projectId) continue;
      const cycle = { ...value, id: resolved.recordId };
      if (cycleFormats.get(cycle.id) === 'v2' && resolved.format !== 'v2') continue;
      cycleFormats.set(cycle.id, resolved.format);
      committedCycles.set(cycle.id, cycle);
    }
    const mergedCycles = new Map(committedCycles);
    if (pendingCycles && priorLiveIndex) {
      const priorById = new Map(priorLiveIndex.cycles.map((c) => [c.id, c]));
      for (const [cycleId, versions] of pendingCycles.entries()) {
        if (!versions || versions.size === 0) continue;
        const optimistic = priorById.get(cycleId);
        if (optimistic) mergedCycles.set(cycleId, optimistic);
      }
    }
    entry.cycles = [...mergedCycles.values()].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));

    const projectStillExists = tables.projects.get(projectId) !== undefined
      || committedNodes.size > 0
      || committedRuns.size > 0
      || committedCycles.size > 0
      || entry.nodes.size > 0
      || entry.runs.length > 0
      || entry.cycles.length > 0;
    if (projectStillExists) {
      indexes.set(projectId, entry);
      if (committedNodes.size > 0) lastCommittedNodesByProject.set(projectId, committedNodes);
      else lastCommittedNodesByProject.delete(projectId);
      if (committedRuns.size > 0) lastCommittedRunsByProject.set(projectId, committedRuns);
      else lastCommittedRunsByProject.delete(projectId);
      if (committedCycles.size > 0) lastCommittedCyclesByProject.set(projectId, committedCycles);
      else lastCommittedCyclesByProject.delete(projectId);
    } else {
      indexes.delete(projectId);
      lastCommittedNodesByProject.delete(projectId);
      lastCommittedRunsByProject.delete(projectId);
      lastCommittedCyclesByProject.delete(projectId);
    }

    for (const oldId of previousNodeIds) {
      if (!entry.nodes.has(oldId) && !hasPendingNode(oldId)) {
        notifyNode(projectId, { id: oldId }, 'node.removed');
      }
    }
    for (const surviving of entry.nodes.values()) {
      if (!hasPendingNode(surviving.id)) {
        notifyNode(projectId, surviving, 'node.updated');
      }
    }
    // Keep unused helpers referenced for symmetry with node pending tracking.
    void hasPendingRun;
    void hasPendingCycle;
  }

  function indexFor(projectId) {
    if (!indexesBuilt) buildIndexes();
    let entry = indexes.get(projectId);
    if (!entry) {
      entry = emptyIndex(projectId);
      indexes.set(projectId, entry);
    }
    return entry;
  }

  /**
   * Journal one node write for `changesSince`. Entries carry the target commit
   * revision (using `node.rev` when it already reflects the post-commit
   * revision, or `revAtWrite + 1` for deletions), and queries filter strictly
   * `change.revision > since` so `/changes?revision=N` never re-emits rev-N
   * nodes when rev N+1 is a project-level mutation.
   */
  function projectNonMetaSnapshot(project) {
    if (!project || typeof project !== 'object') return null;
    const { revision: _rev, updatedAt: _upd, counters, ...rest } = project;
    const { eventSeq: _eventSeq, ...otherCounters } = (counters && typeof counters === 'object') ? counters : {};
    return { ...rest, counters: otherCounters };
  }

  function isSummaryOnlyNodeChange(prev, next) {
    if (!prev || !next || typeof prev !== 'object' || typeof next !== 'object') return false;
    if ((prev.status ?? null) !== (next.status ?? null)) return false;
    const stripSummary = (node) => {
      const {
        title: _title,
        rev: _rev,
        timestamps,
        lastCauseId: _lastCauseId,
        ...rest
      } = node;
      const ts = timestamps && typeof timestamps === 'object' ? { ...timestamps } : {};
      delete ts.updatedAt;
      delete ts.lastActivityAt;
      return { ...rest, timestamps: ts };
    };
    return isDeepStrictEqual(stripSummary(prev), stripSummary(next));
  }

  function recordChange(projectId, nodeId, kind, status, rev, revision = null, summaryOnly = false) {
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
      revision: Number.isInteger(revision) ? revision : (getProject(projectId)?.revision ?? 0),
      summaryOnly: summaryOnly === true,
      at: Date.now(),
    });
  }

  /**
   * Per-project async mutex with revocable ALS lock leases.
   * - Active same-project reentrancy runs directly without self-deadlocking
   *   and without revoking the outer lease on exit.
   * - Once a lock holder exits (or throws), its lease token is immediately
   *   revoked (`lease.active = false`) so any detached async work spawned
   *   inside the lock observes `isProjectLocked(projectId) === false`.
   */
  const locks = new Map();
  function withProjectLock(projectId, task) {
    const inherited = projectLockScope.getStore();
    if (inherited?.get(projectId)?.active === true) {
      return Promise.resolve().then(task);
    }
    const previous = locks.get(projectId) ?? Promise.resolve();
    const run = previous.then(() => {
      const lease = { active: true };
      const held = new Map();
      if (inherited) {
        for (const [pid, token] of inherited.entries()) {
          if (token?.active === true) held.set(pid, token);
        }
      }
      held.set(projectId, lease);
      return projectLockScope.run(held, async () => {
        try {
          return await task();
        } finally {
          lease.active = false;
        }
      });
    });
    const tail = run.then(() => undefined, () => undefined);
    locks.set(projectId, tail);
    return run.finally(() => {
      if (locks.get(projectId) === tail) locks.delete(projectId);
    });
  }

  /** True ONLY while the current async call chain holds an active lease for this project. */
  function isProjectLocked(projectId) {
    return projectLockScope.getStore()?.get(projectId)?.active === true;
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
    if (storeClosing || storeClosed) return Promise.reject(storeClosedError('saveProject'));
    const normalized = migrateProjectActorKeys(project);
    const previousProject = getProject(project.id);
    const projectContentChanged = previousProject !== undefined
      && !isDeepStrictEqual(projectNonMetaSnapshot(previousProject), projectNonMetaSnapshot(normalized));
    const epoch = projectEpochOf(project.id);
    const markProjectMutation = (result) => {
      if (result === PERSIST_SKIPPED || storeClosed || projectEpochOf(project.id) !== epoch) return;
      if (projectContentChanged) {
        const entry = indexFor(project.id);
        entry.lastProjectMutationRev = Math.max(entry.lastProjectMutationRev ?? 0, Number(normalized.revision) || 0);
      }
    };
    const { raw, attach } = startSerializedPersist(project.id, `projects:${project.id}`, epoch, () => tables.projects.put(project.id, normalized));
    if (raw === PERSIST_SKIPPED) return Promise.resolve(undefined);
    if (raw && typeof raw.then === 'function') {
      return attach(raw.then((result) => {
        markProjectMutation(result);
        return result === PERSIST_SKIPPED ? undefined : result;
      }));
    }
    markProjectMutation(raw);
    return raw;
  }

  function getNode(projectId, nodeId) {
    return readTableRecord('nodes', projectId, nodeId);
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
      try { listener(projectId, node, kind); } catch (fault) { reportFault('store.notifyNode:912', fault); /* a projection must never fail a write */ }
    }
  }

  function syncNodeInIndex(entry, nodeId, nextNode) {
    const current = entry.nodes.get(nodeId);
    if (current) unlinkParents(entry, current);
    const at = entry.nodeOrder.findIndex((candidate) => candidate.id === nodeId);
    if (at >= 0) entry.nodeOrder.splice(at, 1);
    if (nextNode) {
      entry.nodes.set(nodeId, nextNode);
      linkParents(entry, nextNode);
      insertSorted(entry.nodeOrder, nextNode, nodeCompare);
    } else {
      entry.nodes.delete(nodeId);
    }
  }

  function syncListRecord(list, recordId, nextRecord, compare) {
    const at = list.findIndex((candidate) => candidate.id === recordId);
    if (at >= 0) list.splice(at, 1);
    if (nextRecord) insertSorted(list, nextRecord, compare);
  }

  function saveNode(projectId, node, options = null) {
    guardWrite('saveNode');
    if (storeClosing || storeClosed) return Promise.reject(storeClosedError('saveNode'));
    const entry = indexFor(projectId);
    const key = nodeStorageKey(projectId, node.id);
    try {
      assertIncomingRecordOwnership('nodes', key, projectId, node.id, node);
      assertCanonicalKeyUnconflicted('nodes', key, projectId, node.id);
    } catch (error) {
      return Promise.reject(error);
    }
    const epoch = projectEpochOf(projectId);
    const revAtWrite = getProject(projectId)?.revision ?? 0;
    const explicitRev = Number.isInteger(options?.revision) ? options.revision : null;

    // For an unseeded pre-existing project with committed nodes, establish the
    // WAL pre-mutation baseline BEFORE mutating tables/index so a baseline
    // failure never loses sibling snapshots or corrupts history on restart.
    const existingCommitted = lastCommittedNodesByProject.get(projectId);
    if (!walSeeded.has(projectId) && !projectBarriers.has(projectId) && existingCommitted && existingCommitted.size > 0) {
      try {
        ensureWalSeed(projectId, { strict: true, snapshotOverride: [...existingCommitted.values()] });
      } catch (error) {
        return Promise.reject(error);
      }
    }

    const previousVisible = entry.nodes.get(node.id);
    // Queue/persist FIRST so synchronous storage refusals mutate nothing and
    // per-key writes strictly serialize at the persistence boundary.
    const { raw: write, attach } = startSerializedPersist(
      projectId,
      `nodes:${key}`,
      epoch,
      () => putRecordWithMigration('nodes', projectId, node.id, key, node),
    );
    if (write === PERSIST_SKIPPED) return Promise.resolve(undefined);

    const writeVersions = projectMap(nodeWriteVersionsByProject, projectId);
    const version = (writeVersions.get(node.id) ?? 0) + 1;
    writeVersions.set(node.id, version);
    trackPendingStart(pendingNodeVersionsByProject, projectId, node.id, version);

    // Keep synchronous read visibility for existing callers (e.g. scale-selftest),
    // rolling back cleanly to authoritative committed state if the async put rejects.
    syncNodeInIndex(entry, node.id, node);
    notifyNode(projectId, node, previousVisible ? 'node.updated' : 'node.created');

    const publishCommitted = (result, isAsync = false) => {
      trackPendingEnd(pendingNodeVersionsByProject, projectId, node.id, version);
      if (result === PERSIST_SKIPPED || storeClosed || projectEpochOf(projectId) !== epoch) return;
      // Always fetch live index/committed maps fresh: a concurrent failed or
      // succeeded deleteProject may have replaced the maps while this write waited.
      const curEntry = indexFor(projectId);
      const curCommittedVersions = projectMap(nodeCommittedVersionsByProject, projectId);
      const curLastCommitted = projectMap(lastCommittedNodesByProject, projectId);
      if (version < (curCommittedVersions.get(node.id) ?? 0)) return;
      const preMutationCommitted = walSeeded.has(projectId) ? null : [...curLastCommitted.values()];
      const prevCommitted = curLastCommitted.get(node.id);
      curCommittedVersions.set(node.id, version);
      curLastCommitted.set(node.id, node);
      if (!hasNewerPending(pendingNodeVersionsByProject, projectId, node.id, version)) {
        const needsSync = isAsync || curEntry.nodes.get(node.id) !== node;
        if (needsSync) {
          syncNodeInIndex(curEntry, node.id, node);
          notifyNode(projectId, node, prevCommitted ? 'node.updated' : 'node.created');
        }
      }
      const changeRev = explicitRev ?? (Number.isInteger(node.rev) && node.rev > revAtWrite ? node.rev : revAtWrite);
      const summaryOnly = isSummaryOnlyNodeChange(prevCommitted, node);
      recordChange(projectId, node.id, prevCommitted ? 'node.updated' : 'node.created', node.status, node.rev, changeRev, summaryOnly);
      try {
        if (!walSeeded.has(projectId) && !ensureWalSeed(projectId, { snapshotOverride: preMutationCommitted ?? [] })) return;
        const change = describeNodeChange(prevCommitted, node);
        wal.append({
          projectId,
          nodeId: node.id,
          kind: change.kind,
          revision: changeRev,
          payload: change.payload,
        });
      } catch (error) {
        // Once baseline is seeded, WAL append failures are reported, not thrown.
        console.warn('[metainfer-lab] wal append failed:', error?.message ?? error);
      }
    };

    const rollbackFailed = (error) => {
      trackPendingEnd(pendingNodeVersionsByProject, projectId, node.id, version);
      const curCommittedVersions = projectMap(nodeCommittedVersionsByProject, projectId);
      if (!storeClosed
        && projectEpochOf(projectId) === epoch
        && !hasNewerPending(pendingNodeVersionsByProject, projectId, node.id, version)
        && version > (curCommittedVersions.get(node.id) ?? 0)) {
        const curEntry = indexFor(projectId);
        const curLastCommitted = projectMap(lastCommittedNodesByProject, projectId);
        const target = curLastCommitted.get(node.id) ?? undefined;
        syncNodeInIndex(curEntry, node.id, target);
        notifyNode(projectId, target ?? { id: node.id }, target ? 'node.updated' : 'node.removed');
      }
      throw error;
    };

    if (write && typeof write.then === 'function') {
      return attach(write.then((result) => {
        publishCommitted(result, true);
        return result === PERSIST_SKIPPED ? undefined : result;
      }, rollbackFailed));
    }
    publishCommitted(write, false);
    return write;
  }

  function deleteNode(projectId, nodeId, options = null) {
    guardWrite('deleteNode');
    if (storeClosing || storeClosed) return Promise.reject(storeClosedError('deleteNode'));
    const entry = indexFor(projectId);
    const key = nodeStorageKey(projectId, nodeId);
    try {
      assertCanonicalKeyUnconflicted('nodes', key, projectId, nodeId);
    } catch (error) {
      return Promise.reject(error);
    }
    const epoch = projectEpochOf(projectId);
    const revAtWrite = getProject(projectId)?.revision ?? 0;
    const explicitRev = Number.isInteger(options?.revision) ? options.revision : null;

    // Establish pre-mutation WAL baseline BEFORE deleting from tables/index so
    // a seed failure preserves the original pre-delete graph for retry/reopen.
    const existingCommitted = lastCommittedNodesByProject.get(projectId);
    if (!walSeeded.has(projectId) && !projectBarriers.has(projectId) && existingCommitted && existingCommitted.size > 0) {
      try {
        ensureWalSeed(projectId, { strict: true, snapshotOverride: [...existingCommitted.values()] });
      } catch (error) {
        return Promise.reject(error);
      }
    }

    const { raw: write, attach } = startSerializedPersist(
      projectId,
      `nodes:${key}`,
      epoch,
      () => deleteNodeWithMigration(projectId, nodeId, key),
    );
    if (write === PERSIST_SKIPPED) return Promise.resolve(undefined);

    const writeVersions = projectMap(nodeWriteVersionsByProject, projectId);
    const version = (writeVersions.get(nodeId) ?? 0) + 1;
    writeVersions.set(nodeId, version);
    trackPendingStart(pendingNodeVersionsByProject, projectId, nodeId, version);

    syncNodeInIndex(entry, nodeId, undefined);
    notifyNode(projectId, { id: nodeId }, 'node.removed');

    const publishCommitted = (result, isAsync = false) => {
      trackPendingEnd(pendingNodeVersionsByProject, projectId, nodeId, version);
      if (result === PERSIST_SKIPPED || storeClosed || projectEpochOf(projectId) !== epoch) return;
      const curEntry = indexFor(projectId);
      const curCommittedVersions = projectMap(nodeCommittedVersionsByProject, projectId);
      const curLastCommitted = projectMap(lastCommittedNodesByProject, projectId);
      if (version < (curCommittedVersions.get(nodeId) ?? 0)) return;
      const preMutationCommitted = walSeeded.has(projectId) ? null : [...curLastCommitted.values()];
      const prevCommitted = curLastCommitted.get(nodeId);
      curCommittedVersions.set(nodeId, version);
      curLastCommitted.delete(nodeId);
      if (!hasNewerPending(pendingNodeVersionsByProject, projectId, nodeId, version)) {
        if (isAsync || curEntry.nodes.has(nodeId)) {
          syncNodeInIndex(curEntry, nodeId, undefined);
          notifyNode(projectId, { id: nodeId }, 'node.removed');
        }
      }
      recordChange(projectId, nodeId, 'node.removed', null, null, explicitRev ?? (revAtWrite + 1));
      try {
        if (!walSeeded.has(projectId) && !ensureWalSeed(projectId, { snapshotOverride: preMutationCommitted ?? [] })) return;
        wal.append({
          projectId,
          nodeId,
          kind: 'node.removed',
          revision: explicitRev ?? revAtWrite,
          payload: prevCommitted ? { status: prevCommitted.status ?? null, title: prevCommitted.title ?? '' } : null,
        });
      } catch (error) {
        console.warn('[metainfer-lab] wal append failed:', error?.message ?? error);
      }
    };

    const rollbackFailed = (error) => {
      trackPendingEnd(pendingNodeVersionsByProject, projectId, nodeId, version);
      const curCommittedVersions = projectMap(nodeCommittedVersionsByProject, projectId);
      if (!storeClosed
        && projectEpochOf(projectId) === epoch
        && !hasNewerPending(pendingNodeVersionsByProject, projectId, nodeId, version)
        && version > (curCommittedVersions.get(nodeId) ?? 0)) {
        const curEntry = indexFor(projectId);
        const curLastCommitted = projectMap(lastCommittedNodesByProject, projectId);
        const target = curLastCommitted.get(nodeId) ?? undefined;
        syncNodeInIndex(curEntry, nodeId, target);
        if (target) notifyNode(projectId, target, 'node.updated');
      }
      throw error;
    };

    if (write && typeof write.then === 'function') {
      return attach(write.then((result) => {
        publishCommitted(result, true);
        return result === PERSIST_SKIPPED ? undefined : result;
      }, rollbackFailed));
    }
    publishCommitted(write, false);
    return write;
  }

  /** Remove every record owned by one project (nodes/runs/cycles + events + WAL + project). */
  async function deleteProject(projectId) {
    guardWrite('deleteProject');
    if (storeClosing || storeClosed) throw storeClosedError('deleteProject');
    if (!indexesBuilt) buildIndexes();
    const priorNodeIds = new Set(indexes.get(projectId)?.nodes?.keys() ?? []);
    const newEpoch = projectEpochOf(projectId) + 1;
    projectEpochs.set(projectId, newEpoch);
    walSeeded.delete(projectId);
    indexes.delete(projectId);
    lastCommittedNodesByProject.delete(projectId);
    nodeWriteVersionsByProject.delete(projectId);
    nodeCommittedVersionsByProject.delete(projectId);
    pendingNodeVersionsByProject.delete(projectId);
    lastCommittedRunsByProject.delete(projectId);
    runWriteVersionsByProject.delete(projectId);
    runCommittedVersionsByProject.delete(projectId);
    pendingRunVersionsByProject.delete(projectId);
    lastCommittedCyclesByProject.delete(projectId);
    cycleWriteVersionsByProject.delete(projectId);
    cycleCommittedVersionsByProject.delete(projectId);
    pendingCycleVersionsByProject.delete(projectId);

    const prevBarrier = projectBarriers.get(projectId);
    let releaseBarrier;
    const barrier = new Promise((resolve) => {
      releaseBarrier = resolve;
    });
    projectBarriers.set(projectId, barrier);

    try {
      if (prevBarrier) await prevBarrier.catch(fault => reportFault('store.deleteProject:1175', fault));
      // Drain all already-started persistence ops from older generations of this
      // project BEFORE deleting from disk so an old in-flight put can never land
      // after deletion or overwrite a recreated project of the same id.
      while (true) {
        const set = projectInFlight.get(projectId);
        const older = set ? [...set].filter((item) => item.epoch < newEpoch).map((item) => item.promise) : [];
        if (older.length === 0) break;
        await Promise.allSettled(older);
      }

      await archive.removeProject(projectId);
      for (const table of ['nodes', 'runs', 'cycles']) {
        const legacyKeys = [];
        const v2Keys = [];
        for (const [key, value] of tables[table].entries()) {
          const resolved = resolveRecordOwnership(key, value);
          if (resolved.status === 'resolved' && resolved.projectId === projectId) {
            if (resolved.format === 'v2') v2Keys.push(key);
            else legacyKeys.push(key);
          } else if (resolved.status === 'ambiguous' || resolved.status === 'conflict') {
            recordStorageConflict(table, key, resolved.reason);
          }
        }
        // Delete superseded legacy keys BEFORE canonical v2 keys so a mid-delete
        // failure can never resurrect an older legacy copy.
        for (const key of legacyKeys) {
          await tables[table].delete(key);
          clearPendingLegacyCleanup(table, key);
        }
        for (const key of v2Keys) await tables[table].delete(key);
      }
      // Events & WAL: close the SQLite handle first (Windows cannot unlink an open
      // database), drop the per-project event store, legacy JSON files, and WAL rows/meta.
      eventStore.deleteProject(projectId);
      legacyEvents.deleteProject(projectId);
      wal.deleteProject(projectId);
      await tables.projects.delete(projectId);
      const pendingNodes = pendingNodeVersionsByProject.get(projectId);
      const recreatedNodes = indexes.get(projectId)?.nodes;
      for (const oldId of priorNodeIds) {
        const hasPendingNew = (pendingNodes?.get(oldId)?.size ?? 0) > 0;
        if (!hasPendingNew && !recreatedNodes?.has(oldId)) {
          notifyNode(projectId, { id: oldId }, 'node.removed');
        }
      }
    } catch (error) {
      // Partial failure: rebuild in-memory committed maps from surviving disk
      // records while preserving any newer-epoch queued optimistic writes.
      rebuildProjectIndex(projectId, priorNodeIds);
      throw error;
    } finally {
      if (projectBarriers.get(projectId) === barrier) projectBarriers.delete(projectId);
      releaseBarrier();
    }
  }

  function validateEventEffectsOwnership(projectId, effects) {
    if (!Array.isArray(effects) || !projectId) return;
    for (const effect of effects) {
      if (!effect || typeof effect !== 'object') continue;
      if (effect.op === 'node.put' && effect.node) {
        const nodeId = effect.nodeId ?? effect.node.id;
        if (typeof nodeId === 'string' && nodeId.length > 0) {
          const key = nodeStorageKey(projectId, nodeId);
          assertIncomingRecordOwnership('nodes', key, projectId, nodeId, effect.node);
          assertCanonicalKeyUnconflicted('nodes', key, projectId, nodeId);
        }
      } else if (effect.op === 'node.merge' && typeof effect.nodeId === 'string' && effect.nodeId.length > 0) {
        const key = nodeStorageKey(projectId, effect.nodeId);
        if (effect.set && typeof effect.set === 'object') {
          assertIncomingRecordOwnership('nodes', key, projectId, effect.nodeId, effect.set);
        }
        assertCanonicalKeyUnconflicted('nodes', key, projectId, effect.nodeId);
      } else if (effect.op === 'node.delete' && typeof effect.nodeId === 'string' && effect.nodeId.length > 0) {
        const key = nodeStorageKey(projectId, effect.nodeId);
        assertCanonicalKeyUnconflicted('nodes', key, projectId, effect.nodeId);
      } else if (effect.op === 'run.put' && effect.run) {
        const runId = effect.run.id;
        if (typeof runId === 'string' && runId.length > 0) {
          const key = recordStorageKey(projectId, runId);
          assertIncomingRecordOwnership('runs', key, projectId, runId, effect.run);
          assertCanonicalKeyUnconflicted('runs', key, projectId, runId);
        }
      } else if (effect.op === 'cycle.put' && effect.cycle) {
        const cycleId = effect.cycle.id;
        if (typeof cycleId === 'string' && cycleId.length > 0) {
          const key = recordStorageKey(projectId, cycleId);
          assertIncomingRecordOwnership('cycles', key, projectId, cycleId, effect.cycle);
          assertCanonicalKeyUnconflicted('cycles', key, projectId, cycleId);
        }
      }
    }
  }

  /**
   * Append one LabEvent; updates `project.counters.eventSeq` ONLY after the
   * store append succeeds (caller saves project).
   * @returns {Promise<object>} the stored event.
   */
  async function appendEvent(project, type, payload = {}, options = null) {
    guardWrite('appendEvent');
    if (storeClosing || storeClosed) throw storeClosedError('appendEvent');
    // Validate effect ownership BEFORE writing any redo event so a cross-project
    // or conflicting commit never leaves an unrecoverable redo tail.
    validateEventEffectsOwnership(project?.id, payload?.effects);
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
    const appendOptions = options?.idempotency ? { idempotency: options.idempotency } : undefined;
    const candidateSeq = (project.counters.eventSeq ?? 0) + 1;
    let event = buildEvent(candidateSeq);
    // Wave16: events live in the project's own SQLite store, not in the DSH
    // table DSH would re-parse at every boot. The store records the legacy
    // boundary in the same transaction as the first row, so a crash between the
    // two can never make an old record look new (or the reverse). No archiving
    // happens on the write path any more: the store is already indexed by seq.
    try {
      if (appendOptions) eventStore.append(project.id, event, appendOptions);
      else eventStore.append(project.id, event);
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
      if (!(Number.isInteger(storeMax) && storeMax >= candidateSeq)) throw error;
      event = buildEvent(storeMax + 1);
      if (appendOptions) eventStore.append(project.id, event, appendOptions);
      else eventStore.append(project.id, event);
    }
    project.counters.eventSeq = event.seq;
    return event;
  }

  /**
   * Direct O(1) lookup for a confirmed commit recorded with `idempotencyKey`.
   * Strictly bounded by the project's confirmed watermark (`counters.eventSeq`);
   * never opens or scans legacy JSON files or cold archives.
   */
  function findIdempotency(projectId, key) {
    if (typeof key !== 'string' || key.length === 0) return null;
    if (typeof eventStore.findIdempotency !== 'function') return null;
    const { total } = eventBounds(projectId);
    if (total <= 0) return null;
    return eventStore.findIdempotency(projectId, key, { maxSeq: total });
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

  const {
  eventBounds, segmentEnd, recentEvents, pageEvents, listEvents, readEventsAfter,
  queryEvents, findEventByCause, readConfirmedEvents, archiveEvents, drainEvents,
  } = createEventPagination({ archive, legacyEvents, eventStore, legacyGapWarned, getProject, ctx });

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
  // Formal review workbench: one record per human-selected target. It holds the
  // snapshot the reviewer saw (source/disassembly), the AI/human drafts of the
  // formal model and specification, the conversation and the human verdict.
  // ---------------------------------------------------------------------------
  const formalKeyOf = (projectId, id) => `${projectId}__${id}`;

  function listFormal(projectId, filter = {}) {
    const prefix = projectId + '__';
    const out = [];
    for (const [key, value] of tables.formal.entries()) {
      if (!key.startsWith(prefix)) continue;
      if (filter.nodeId !== undefined && filter.nodeId !== null && value.nodeId !== filter.nodeId) continue;
      if (filter.status !== undefined && filter.status !== null && value.status !== filter.status) continue;
      out.push(value);
    }
    return out.sort((a, b) => (Number(b.updatedAt ?? b.createdAt) || 0) - (Number(a.updatedAt ?? a.createdAt) || 0));
  }

  function getFormal(projectId, id) {
    return tables.formal.get(formalKeyOf(projectId, id));
  }

  async function saveFormal(projectId, target) {
    guardWrite('saveFormal');
    const created = target.__created === true;
    const record = { ...target };
    delete record.__created;
    await tables.formal.put(formalKeyOf(projectId, record.id), record);
    try {
      wal.append({
        projectId,
        kind: created ? 'formal.created' : 'formal.updated',
        payload: { id: record.id, nodeId: record.nodeId ?? null, status: record.status ?? null },
      });
    } catch { /* ignore */ }
    return record;
  }

  async function deleteFormal(projectId, id) {
    guardWrite('deleteFormal');
    await tables.formal.delete(formalKeyOf(projectId, id));
    try { wal.append({ projectId, kind: 'formal.deleted', payload: { id } }); } catch { /* ignore */ }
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
    if (since < (entry.changeJournalStart ?? 0)) {
      return { full: true, revision, reason: 'journal_restarted' };
    }
    if (entry.changes.length === 0) {
      return { full: true, revision, reason: 'journal_empty' };
    }
    if (entry.changeOverflowAt !== null && since <= entry.changeOverflowAt) {
      return { full: true, revision, reason: 'journal_overflow' };
    }
    const latest = new Map();
    let hasNonSummaryNodeChange = false;
    const coveredRevs = new Set();
    for (const change of entry.changes) {
      if (change.revision <= since) continue;
      if (change.summaryOnly !== true) hasNonSummaryNodeChange = true;
      coveredRevs.add(change.revision);
      latest.set(change.nodeId, change);
    }
    const changed = [];
    const removed = [];
    const committedNodes = lastCommittedNodesByProject.get(projectId);
    for (const change of latest.values()) {
      if (change.kind === 'node.removed') { removed.push(change.nodeId); continue; }
      const node = committedNodes?.get(change.nodeId);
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
    let hasUncoveredRevision = false;
    if (revision > since) {
      if (revision - since > 5_000) {
        hasUncoveredRevision = true;
      } else {
        for (let r = since + 1; r <= revision; r += 1) {
          if (!coveredRevs.has(r)) {
            hasUncoveredRevision = true;
            break;
          }
        }
      }
    }
    const projectMutated = (entry.lastProjectMutationRev ?? 0) > since;
    const partial = projectMutated || hasNonSummaryNodeChange || hasUncoveredRevision || removed.length > 0;
    return { unchanged: false, revision, changed, removed, fromRevision: since, partial };
  }

  const byStartedDesc = (a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0);

  function saveRun(projectId, run) {
    guardWrite('saveRun');
    if (storeClosing || storeClosed) return Promise.reject(storeClosedError('saveRun'));
    const entry = indexFor(projectId);
    const key = recordStorageKey(projectId, run.id);
    try {
      assertIncomingRecordOwnership('runs', key, projectId, run.id, run);
      assertCanonicalKeyUnconflicted('runs', key, projectId, run.id);
    } catch (error) {
      return Promise.reject(error);
    }
    const epoch = projectEpochOf(projectId);
    const { raw: write, attach } = startSerializedPersist(
      projectId,
      `runs:${key}`,
      epoch,
      () => putRecordWithMigration('runs', projectId, run.id, key, run),
    );
    if (write === PERSIST_SKIPPED) return Promise.resolve(undefined);

    const writeVersions = projectMap(runWriteVersionsByProject, projectId);
    const version = (writeVersions.get(run.id) ?? 0) + 1;
    writeVersions.set(run.id, version);
    trackPendingStart(pendingRunVersionsByProject, projectId, run.id, version);
    syncListRecord(entry.runs, run.id, run, byStartedDesc);

    const publishCommitted = (result) => {
      trackPendingEnd(pendingRunVersionsByProject, projectId, run.id, version);
      if (result === PERSIST_SKIPPED || storeClosed || projectEpochOf(projectId) !== epoch) return;
      const curEntry = indexFor(projectId);
      const curCommittedVersions = projectMap(runCommittedVersionsByProject, projectId);
      const curLastCommitted = projectMap(lastCommittedRunsByProject, projectId);
      if (version < (curCommittedVersions.get(run.id) ?? 0)) return;
      curCommittedVersions.set(run.id, version);
      curLastCommitted.set(run.id, run);
      if (!hasNewerPending(pendingRunVersionsByProject, projectId, run.id, version)) {
        syncListRecord(curEntry.runs, run.id, run, byStartedDesc);
      }
    };

    const rollbackFailed = (error) => {
      trackPendingEnd(pendingRunVersionsByProject, projectId, run.id, version);
      const curCommittedVersions = projectMap(runCommittedVersionsByProject, projectId);
      if (!storeClosed
        && projectEpochOf(projectId) === epoch
        && !hasNewerPending(pendingRunVersionsByProject, projectId, run.id, version)
        && version > (curCommittedVersions.get(run.id) ?? 0)) {
        const curEntry = indexFor(projectId);
        const curLastCommitted = projectMap(lastCommittedRunsByProject, projectId);
        syncListRecord(curEntry.runs, run.id, curLastCommitted.get(run.id) ?? null, byStartedDesc);
      }
      throw error;
    };

    if (write && typeof write.then === 'function') {
      return attach(write.then((result) => {
        publishCommitted(result);
        return result === PERSIST_SKIPPED ? undefined : result;
      }, rollbackFailed));
    }
    publishCommitted(write);
    return write;
  }

  function getRun(projectId, runId) {
    return readTableRecord('runs', projectId, runId);
  }

  function listRuns(projectId, limit = 50) {
    return indexFor(projectId).runs.slice(0, Math.max(1, limit)).map((run) => ({ ...run }));
  }

  function saveCycle(projectId, cycle) {
    guardWrite('saveCycle');
    if (storeClosing || storeClosed) return Promise.reject(storeClosedError('saveCycle'));
    const entry = indexFor(projectId);
    const key = recordStorageKey(projectId, cycle.id);
    try {
      assertIncomingRecordOwnership('cycles', key, projectId, cycle.id, cycle);
      assertCanonicalKeyUnconflicted('cycles', key, projectId, cycle.id);
    } catch (error) {
      return Promise.reject(error);
    }
    const epoch = projectEpochOf(projectId);
    const { raw: write, attach } = startSerializedPersist(
      projectId,
      `cycles:${key}`,
      epoch,
      () => putRecordWithMigration('cycles', projectId, cycle.id, key, cycle),
    );
    if (write === PERSIST_SKIPPED) return Promise.resolve(undefined);

    const writeVersions = projectMap(cycleWriteVersionsByProject, projectId);
    const version = (writeVersions.get(cycle.id) ?? 0) + 1;
    writeVersions.set(cycle.id, version);
    trackPendingStart(pendingCycleVersionsByProject, projectId, cycle.id, version);
    syncListRecord(entry.cycles, cycle.id, cycle, byStartedDesc);

    const publishCommitted = (result) => {
      trackPendingEnd(pendingCycleVersionsByProject, projectId, cycle.id, version);
      if (result === PERSIST_SKIPPED || storeClosed || projectEpochOf(projectId) !== epoch) return;
      const curEntry = indexFor(projectId);
      const curCommittedVersions = projectMap(cycleCommittedVersionsByProject, projectId);
      const curLastCommitted = projectMap(lastCommittedCyclesByProject, projectId);
      if (version < (curCommittedVersions.get(cycle.id) ?? 0)) return;
      curCommittedVersions.set(cycle.id, version);
      curLastCommitted.set(cycle.id, cycle);
      if (!hasNewerPending(pendingCycleVersionsByProject, projectId, cycle.id, version)) {
        syncListRecord(curEntry.cycles, cycle.id, cycle, byStartedDesc);
      }
    };

    const rollbackFailed = (error) => {
      trackPendingEnd(pendingCycleVersionsByProject, projectId, cycle.id, version);
      const curCommittedVersions = projectMap(cycleCommittedVersionsByProject, projectId);
      if (!storeClosed
        && projectEpochOf(projectId) === epoch
        && !hasNewerPending(pendingCycleVersionsByProject, projectId, cycle.id, version)
        && version > (curCommittedVersions.get(cycle.id) ?? 0)) {
        const curEntry = indexFor(projectId);
        const curLastCommitted = projectMap(lastCommittedCyclesByProject, projectId);
        syncListRecord(curEntry.cycles, cycle.id, curLastCommitted.get(cycle.id) ?? null, byStartedDesc);
      }
      throw error;
    };

    if (write && typeof write.then === 'function') {
      return attach(write.then((result) => {
        publishCommitted(result);
        return result === PERSIST_SKIPPED ? undefined : result;
      }, rollbackFailed));
    }
    publishCommitted(write);
    return write;
  }

  function getCycle(projectId, cycleId) {
    return readTableRecord('cycles', projectId, cycleId);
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
    const deferredLegacy = [];
    for (const tableMap of pendingLegacyCleanup.values()) {
      for (const entry of tableMap.values()) deferredLegacy.push({ ...entry });
    }
    return {
      mode: writeGuard.mode,
      unpermitted: writeGuard.unpermitted,
      byOp: { ...writeGuard.byOp },
      storageConflicts: [...storageConflicts],
      pendingLegacyCleanup: deferredLegacy,
    };
  }

  return {
    domainName: DOMAIN_NAME,
    withWritePermit,
    setStrictWrites,
    writeStats,
    worktreeRootFor,
    withProjectLock,
    isProjectLocked,
    projectEpochOf,
    tryAcquireCleanupPath,
    acquireCleanupPath,
    findActiveCleanupPath,
    acquirePathClaim,
    hasActivePathClaim,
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
    validateEventEffects: validateEventEffectsOwnership,
    appendEvent,
    findIdempotency,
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
    eventStore: Object.freeze({
      exists: (projectId) => eventStore.exists(projectId),
      maxSeq: (projectId) => eventStore.maxSeq(projectId),
    }),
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
    listFormal,
    getFormal,
    saveFormal,
    deleteFormal,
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
    getCycle,
    listCycles,
    flushActorKeys: async () => {
      await flushActorKeyStore();
      if (actorKeyWrites.size > 0) await Promise.allSettled([...actorKeyWrites]);
    },
    listActorKeys: () => [...tables.actor_keys.entries()].map(([, value]) => ({ ...value })),
    close: async () => {
      // Stop accepting new writes immediately, but keep `storeClosed = false`
      // until EVERY previously accepted write (including its WAL/changes
      // publication) and active project deletion barrier has fully settled.
      storeClosing = true;
      while (true) {
        const pending = [...projectBarriers.values()];
        for (const set of projectInFlight.values()) {
          for (const item of set) pending.push(item.promise);
        }
        if (pending.length === 0) break;
        await Promise.allSettled(pending);
      }
      await flushPendingLegacyCleanup();
      storeClosed = true;
      try { eventStore.close(); } catch (fault) { reportFault('store.openStore:1677', fault); /* already closed */ }
      try { wal.close(); } catch (fault) { reportFault('store.openStore:1678', fault); /* already closed */ }
      await flushActorKeyStore();
      if (actorKeyWrites.size > 0) await Promise.allSettled([...actorKeyWrites]);
      return domain.close();
    },
  };
}
