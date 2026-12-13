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

  function splitOsPath(rawPath, isWin = process.platform === 'win32') {
    if (isWin) {
      const parsed = path.win32.parse(rawPath);
      const root = parsed.root;
      const rest = root ? rawPath.slice(root.length) : rawPath;
      const hadTrailingSep = /[\\/]+$/.test(rest);
      const segments = rest.split(/[\\/]+/).filter(Boolean);
      return { root, segments, hadTrailingSep };
    }
    const isAbs = rawPath.startsWith('/');
    const root = isAbs ? '/' : '';
    const rest = isAbs ? rawPath.slice(1) : rawPath;
    const hadTrailingSep = rest.endsWith('/');
    // POSIX: ONLY '/' separates components; '\\' is a literal filename character.
    const segments = rest.split('/').filter(Boolean);
    return { root, segments, hadTrailingSep };
  }

  function appendOsSegment(base, seg, isWin = process.platform === 'win32') {
    if (isWin) return path.win32.join(base, seg);
    return base === '/' ? `/${seg}` : `${base}/${seg}`;
  }

  function isLosslessUtf8String(str) {
    return typeof str === 'string' && Buffer.from(str, 'utf8').toString('utf8') === str;
  }

  function decodeLosslessUtf8Path(rawBuf) {
    if (!Buffer.isBuffer(rawBuf) || rawBuf.includes(0)) return null;
    const text = rawBuf.toString('utf8');
    return Buffer.from(text, 'utf8').equals(rawBuf) ? text : null;
  }

  function splitPosixBytes(buf) {
    const isAbs = buf.length > 0 && buf[0] === 0x2f;
    const hadTrailingSep = buf.length > 0 && buf[buf.length - 1] === 0x2f;
    const segs = [];
    let start = 0;
    for (let i = 0; i <= buf.length; i += 1) {
      if (i === buf.length || buf[i] === 0x2f) {
        if (i > start) segs.push(buf.subarray(start, i));
        start = i + 1;
      }
    }
    return { isAbs, segs, hadTrailingSep };
  }

  function joinPosixBytes(segs) {
    if (segs.length === 0) return Buffer.from([0x2f]);
    let total = segs.length;
    for (const seg of segs) total += seg.length;
    const out = Buffer.allocUnsafe(total);
    let offset = 0;
    for (const seg of segs) {
      out[offset] = 0x2f;
      offset += 1;
      seg.copy(out, offset);
      offset += seg.length;
    }
    return out;
  }

  function segsEqual(a, b, isWin = process.platform === 'win32') {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (isWin ? a[i] !== b[i] : !a[i].equals(b[i])) return false;
    }
    return true;
  }

  function isSegsStrictlyInside(parentSegs, childSegs, isWin = process.platform === 'win32') {
    if (!Array.isArray(parentSegs) || !Array.isArray(childSegs)) return false;
    if (childSegs.length <= parentSegs.length) return false;
    for (let i = 0; i < parentSegs.length; i += 1) {
      if (isWin ? parentSegs[i] !== childSegs[i] : !parentSegs[i].equals(childSegs[i])) return false;
    }
    return true;
  }

  /**
   * Synchronous OS component-by-component path resolution returning explicit
   * status (`'empty' | 'ok' | 'ambiguous'`) plus canonical byte-segments and
   * every traversed directory/symlink visited along the way.
   * On POSIX, walks raw OS `Buffer` bytes (`0x2f`-only splitting, native
   * `lstatSync(buf)` / `readlinkSync(buf, 'buffer')`) so non-UTF-8 intermediate
   * hops resolve identically to Linux kernel lookup without conflating raw
   * bytes with `U+FFFD`.
   */
  function resolveCleanupPathWithTraceSync(rawPath) {
    if (rawPath === undefined || rawPath === null || (typeof rawPath === 'string' && !rawPath.trim())) {
      return { status: 'empty' };
    }
    if (typeof rawPath !== 'string' || rawPath.includes('\0') || !isLosslessUtf8String(rawPath)) {
      return { status: 'ambiguous' };
    }
    const isWin = process.platform === 'win32';
    if (!isWin) {
      const DOT = Buffer.from('.');
      const DOTDOT = Buffer.from('..');
      const { isAbs, segs, hadTrailingSep } = splitPosixBytes(Buffer.from(rawPath, 'utf8'));
      let currentSegs;
      if (isAbs) {
        currentSegs = [];
      } else {
        try {
          currentSegs = splitPosixBytes(fs.realpathSync(process.cwd(), 'buffer')).segs;
        } catch {
          return { status: 'ambiguous' };
        }
      }
      const traversedMap = new Map();
      const recordHop = (hopSegs) => {
        const buf = joinPosixBytes(hopSegs);
        const key = buf.toString('hex');
        if (!traversedMap.has(key)) {
          traversedMap.set(key, { key, segs: [...hopSegs], label: decodeLosslessUtf8Path(buf) ?? rawPath });
        }
        return { key, buf };
      };
      if (!isAbs) recordHop(currentSegs);
      const stack = [...segs].reverse();
      let hops = 0;
      let mustBeDir = hadTrailingSep;
      while (stack.length > 0) {
        const seg = stack.pop();
        if (!seg || seg.length === 0 || seg.equals(DOT)) continue;
        if (seg.equals(DOTDOT)) {
          if (currentSegs.length > 0) currentSegs.pop();
          continue;
        }
        const nextSegs = [...currentSegs, seg];
        const nextBuf = joinPosixBytes(nextSegs);
        let info;
        try {
          info = fs.lstatSync(nextBuf);
        } catch (error) {
          if (error?.code !== 'ENOENT') return { status: 'ambiguous' };
          recordHop(nextSegs);
          const tailSegs = [...nextSegs];
          while (stack.length > 0) {
            const rem = stack.pop();
            if (!rem || rem.length === 0) continue;
            if (rem.equals(DOT) || rem.equals(DOTDOT)) return { status: 'ambiguous' };
            tailSegs.push(rem);
            recordHop(tailSegs);
          }
          const resolvedBuf = joinPosixBytes(tailSegs);
          return {
            status: 'ok',
            key: resolvedBuf.toString('hex'),
            segs: tailSegs,
            label: decodeLosslessUtf8Path(resolvedBuf) ?? rawPath,
            resolvedText: decodeLosslessUtf8Path(resolvedBuf),
            traversed: [...traversedMap.values()],
          };
        }
        if (info.isSymbolicLink()) {
          recordHop(nextSegs);
          hops += 1;
          if (hops > 40) return { status: 'ambiguous' };
          let linkBuf;
          try {
            linkBuf = fs.readlinkSync(nextBuf, 'buffer');
          } catch {
            return { status: 'ambiguous' };
          }
          if (!Buffer.isBuffer(linkBuf) || linkBuf.includes(0)) return { status: 'ambiguous' };
          const parsedLink = splitPosixBytes(linkBuf);
          if (parsedLink.isAbs) currentSegs = [];
          if (parsedLink.hadTrailingSep && stack.length === 0) mustBeDir = true;
          for (let i = parsedLink.segs.length - 1; i >= 0; i -= 1) {
            stack.push(parsedLink.segs[i]);
          }
          continue;
        }
        if (!info.isDirectory() && stack.length > 0) return { status: 'ambiguous' };
        recordHop(nextSegs);
        currentSegs = nextSegs;
      }
      const resolvedBuf = joinPosixBytes(currentSegs);
      if (mustBeDir) {
        try {
          if (!fs.lstatSync(resolvedBuf).isDirectory()) return { status: 'ambiguous' };
        } catch {
          return { status: 'ambiguous' };
        }
      }
      recordHop(currentSegs);
      return {
        status: 'ok',
        key: resolvedBuf.toString('hex'),
        segs: [...currentSegs],
        label: decodeLosslessUtf8Path(resolvedBuf) ?? rawPath,
        resolvedText: decodeLosslessUtf8Path(resolvedBuf),
        traversed: [...traversedMap.values()],
      };
    }

    // Windows branch
    const norm = (value) => value.toLowerCase();
    const { root, segments, hadTrailingSep } = splitOsPath(rawPath, true);
    let current;
    try {
      current = root || fs.realpathSync(process.cwd());
    } catch {
      return { status: 'ambiguous' };
    }
    const traversedMap = new Map();
    const recordWinHop = (hopPath) => {
      const key = norm(hopPath);
      if (!traversedMap.has(key)) {
        const parsed = splitOsPath(key, true);
        traversedMap.set(key, { key, segs: [parsed.root, ...parsed.segments], label: key });
      }
    };
    if (!root) recordWinHop(current);
    const stack = [...segments].reverse();
    let hops = 0;
    let mustBeDir = hadTrailingSep;
    while (stack.length > 0) {
      const seg = stack.pop();
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        current = path.win32.dirname(current);
        continue;
      }
      const next = appendOsSegment(current, seg, true);
      let info;
      try {
        info = fs.lstatSync(next);
      } catch (error) {
        if (error?.code !== 'ENOENT') return { status: 'ambiguous' };
        recordWinHop(next);
        let tail = next;
        while (stack.length > 0) {
          const rem = stack.pop();
          if (!rem) continue;
          if (rem === '.' || rem === '..') return { status: 'ambiguous' };
          tail = appendOsSegment(tail, rem, true);
          recordWinHop(tail);
        }
        const key = norm(tail);
        const parsed = splitOsPath(key, true);
        return {
          status: 'ok',
          key,
          segs: [parsed.root, ...parsed.segments],
          label: key,
          resolvedText: key,
          traversed: [...traversedMap.values()],
        };
      }
      if (info.isSymbolicLink()) {
        recordWinHop(next);
        hops += 1;
        if (hops > 40) return { status: 'ambiguous' };
        let target;
        try { target = fs.readlinkSync(next); } catch { return { status: 'ambiguous' }; }
        if (!isLosslessUtf8String(target)) return { status: 'ambiguous' };
        const parsedLink = splitOsPath(target, true);
        if (parsedLink.root) current = parsedLink.root;
        if (parsedLink.hadTrailingSep && stack.length === 0) mustBeDir = true;
        for (let i = parsedLink.segments.length - 1; i >= 0; i -= 1) {
          stack.push(parsedLink.segments[i]);
        }
        continue;
      }
      if (!info.isDirectory() && stack.length > 0) return { status: 'ambiguous' };
      recordWinHop(next);
      current = next;
    }
    if (mustBeDir) {
      try {
        if (!fs.lstatSync(current).isDirectory()) return { status: 'ambiguous' };
      } catch {
        return { status: 'ambiguous' };
      }
    }
    const key = norm(current);
    recordWinHop(key);
    const parsed = splitOsPath(key, true);
    return {
      status: 'ok',
      key,
      segs: [parsed.root, ...parsed.segments],
      label: key,
      resolvedText: key,
      traversed: [...traversedMap.values()],
    };
  }

  function claimSegsCollideWithCleanup(claimSegs, claimKind, cleanupSegs, cleanupEntry) {
    const isWin = process.platform === 'win32';
    if (segsEqual(claimSegs, cleanupSegs, isWin)) return true;
    if (claimKind === 'traverse') {
      // A traversed intermediate directory/symlink depends on `cleanupSegs`
      // only when that traversed component is `cleanupSegs` itself or strictly
      // inside `cleanupSegs` (never when it is merely a shared ancestor).
      return isSegsStrictlyInside(cleanupSegs, claimSegs, isWin);
    }
    if (claimKind === 'repo') {
      // Only collide when the claimed repo itself sits inside the directory
      // being removed; never block sibling projects sharing an upper repo.
      return isSegsStrictlyInside(cleanupSegs, claimSegs, isWin);
    }
    if (claimKind === 'gitDir') {
      // Collide whenever a live/in-flight repo.gitDir sits inside the directory
      // being removed OR encloses it (never remove inside another repo's gitDir),
      // while allowing sibling projects sharing an external gitDir outside it.
      return isSegsStrictlyInside(cleanupSegs, claimSegs, isWin) || isSegsStrictlyInside(claimSegs, cleanupSegs, isWin);
    }
    if (claimKind === 'root') {
      if (cleanupEntry.rootCount > 0 && (isSegsStrictlyInside(cleanupSegs, claimSegs, isWin) || isSegsStrictlyInside(claimSegs, cleanupSegs, isWin))) {
        return true;
      }
      return isSegsStrictlyInside(cleanupSegs, claimSegs, isWin);
    }
    return isSegsStrictlyInside(cleanupSegs, claimSegs, isWin) || isSegsStrictlyInside(claimSegs, cleanupSegs, isWin);
  }

  function findConflictingActiveClaim(cleanupSegs, cleanupKind) {
    if (activeAmbiguousClaims > 0) return '<ambiguous_claim>';
    if (activeClaimPaths.size === 0 || !cleanupSegs) return null;
    const cleanupEntry = cleanupKind === 'root'
      ? { worktreeCount: 0, rootCount: 1 }
      : { worktreeCount: 1, rootCount: 0 };
    for (const tokens of activeClaimPaths.values()) {
      for (const token of tokens) {
        if (claimSegsCollideWithCleanup(token.segs, token.kind, cleanupSegs, cleanupEntry)) {
          return token.label;
        }
      }
    }
    return null;
  }

  function hasActivePathClaim(rawPath, { kind = 'worktree' } = {}) {
    if (activeAmbiguousClaims > 0) return true;
    if (activeClaimPaths.size === 0) return false;
    const trace = resolveCleanupPathWithTraceSync(rawPath);
    if (trace.status !== 'ok') return trace.status === 'ambiguous';
    return findConflictingActiveClaim(trace.segs, kind) !== null;
  }

  function addCleanupEntry(trace, kind) {
    let entry = activeCleanupPaths.get(trace.key);
    if (!entry) {
      entry = { label: trace.label, segs: trace.segs, count: 0, worktreeCount: 0, rootCount: 0 };
      activeCleanupPaths.set(trace.key, entry);
    }
    entry.count += 1;
    if (kind === 'root') entry.rootCount += 1;
    else entry.worktreeCount += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const cur = activeCleanupPaths.get(trace.key);
      if (!cur) return;
      cur.count = Math.max(0, cur.count - 1);
      if (kind === 'root') cur.rootCount = Math.max(0, cur.rootCount - 1);
      else cur.worktreeCount = Math.max(0, cur.worktreeCount - 1);
      if (cur.count === 0) activeCleanupPaths.delete(trace.key);
    };
  }

  /**
   * Synchronously try to register an active post-delete cleanup guard on
   * `rawPath`. Fails closed (without registering a guard) if an in-flight
   * kernel write/recovery currently holds a conflicting or ambiguous claim.
   */
  function tryAcquireCleanupPath(rawPath, { kind = 'worktree' } = {}) {
    const trace = resolveCleanupPathWithTraceSync(rawPath);
    if (trace.status !== 'ok' || trace.resolvedText === null) {
      return { ok: false, reason: 'invalid_path', conflictPath: null, release: () => {} };
    }
    const conflictPath = findConflictingActiveClaim(trace.segs, kind);
    if (conflictPath) {
      return { ok: false, reason: 'claim_in_progress', conflictPath, release: () => {} };
    }
    return { ok: true, reason: null, conflictPath: null, release: addCleanupEntry(trace, kind) };
  }

  /**
   * Register an active post-delete cleanup guard on `rawPath` for the duration
   * of `git.removeWorktree` or `rmdir(worktreeRoot)`. Returns an idempotent
   * release callback.
   */
  function acquireCleanupPath(rawPath, { kind = 'worktree' } = {}) {
    const trace = resolveCleanupPathWithTraceSync(rawPath);
    if (trace.status !== 'ok' || trace.resolvedText === null) return () => {};
    return addCleanupEntry(trace, kind);
  }

  /**
   * Return the conflicting active cleanup path if any candidate path (or any
   * intermediate directory/symlink traversed by it) collides with an in-flight
   * post-delete cleanup — or if the candidate path is ambiguous while a cleanup
   * is active; returns `null` in O(1) when idle.
   */
  function findActiveCleanupPath(candidates = []) {
    if (activeCleanupPaths.size === 0 || !Array.isArray(candidates) || candidates.length === 0) return null;
    for (const item of candidates) {
      const rawPath = typeof item === 'string' ? item : item?.path;
      const candidateKind = typeof item === 'string' ? 'worktree' : (item?.kind ?? 'worktree');
      const trace = resolveCleanupPathWithTraceSync(rawPath);
      if (trace.status === 'empty') continue;
      if (trace.status !== 'ok') {
        return activeCleanupPaths.values().next().value?.label ?? '<active_cleanup>';
      }
      for (const entry of activeCleanupPaths.values()) {
        if (claimSegsCollideWithCleanup(trace.segs, candidateKind, entry.segs, entry)) {
          return entry.label;
        }
        for (const hop of trace.traversed) {
          if (claimSegsCollideWithCleanup(hop.segs, 'traverse', entry.segs, entry)) {
            return entry.label;
          }
        }
      }
    }
    return null;
  }

  /**
   * Synchronously claim candidate paths (and all traversed intermediate
   * directories/symlinks) BEFORE a kernel write/bootstrap/recovery emits any
   * durable skeleton or redo event. Rejects immediately if a conflicting
   * post-delete cleanup is already in flight (unless `allowDuringCleanup` is
   * set for replaying an already-persisted redo tail).
   */
  function acquirePathClaim(candidates = [], { projectId = null, allowDuringCleanup = false } = {}) {
    if (!Array.isArray(candidates) || candidates.length === 0) {
      return { ok: true, conflictPath: null, release: () => {} };
    }
    const resolvedItems = [];
    let hasAmbiguous = false;
    for (const item of candidates) {
      const rawPath = typeof item === 'string' ? item : item?.path;
      const kind = typeof item === 'string' ? 'worktree' : (item?.kind ?? 'worktree');
      const trace = resolveCleanupPathWithTraceSync(rawPath);
      if (trace.status === 'empty') continue;
      if (trace.status !== 'ok') {
        if (!allowDuringCleanup && activeCleanupPaths.size > 0) {
          const conflictPath = activeCleanupPaths.values().next().value?.label ?? '<active_cleanup>';
          return { ok: false, conflictPath, release: () => {} };
        }
        hasAmbiguous = true;
        continue;
      }
      if (!allowDuringCleanup && activeCleanupPaths.size > 0) {
        for (const entry of activeCleanupPaths.values()) {
          if (claimSegsCollideWithCleanup(trace.segs, kind, entry.segs, entry)) {
            return { ok: false, conflictPath: entry.label, release: () => {} };
          }
          for (const hop of trace.traversed) {
            if (claimSegsCollideWithCleanup(hop.segs, 'traverse', entry.segs, entry)) {
              return { ok: false, conflictPath: entry.label, release: () => {} };
            }
          }
        }
      }
      resolvedItems.push({ key: trace.key, segs: trace.segs, label: trace.label, kind });
      for (const hop of trace.traversed) {
        resolvedItems.push({ key: hop.key, segs: hop.segs, label: hop.label, kind: 'traverse' });
      }
    }
    if (resolvedItems.length === 0 && !hasAmbiguous) {
      return { ok: true, conflictPath: null, release: () => {} };
    }
    const registrations = [];
    for (const { key, segs, label, kind } of resolvedItems) {
      let set = activeClaimPaths.get(key);
      if (!set) {
        set = new Set();
        activeClaimPaths.set(key, set);
      }
      const token = { kind, projectId, segs, label };
      set.add(token);
      registrations.push([key, token]);
    }
    if (hasAmbiguous) activeAmbiguousClaims += 1;
    let released = false;
    return {
      ok: true,
      conflictPath: null,
      release: () => {
        if (released) return;
        released = true;
        if (hasAmbiguous) activeAmbiguousClaims = Math.max(0, activeAmbiguousClaims - 1);
        for (const [key, token] of registrations) {
          const set = activeClaimPaths.get(key);
          if (!set) continue;
          set.delete(token);
          if (set.size === 0) activeClaimPaths.delete(key);
        }
      },
    };
  }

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

  /**
   * Resolve exact `(projectId, recordId)` ownership for a stored record key
   * strictly from the key structure and intrinsic record metadata.
   * - `v2` (`k2_<hexP>_<hexR>`) and `legacy_unique` keys decode unambiguously in O(1).
   * - `legacy_ambiguous` keys (multiple or overlapping `__`, e.g. `p___orphan`)
   *   require decisive intrinsic evidence from `value.projectId` and/or `value.id`;
   *   we NEVER guess ownership from currently-existing sibling projects (deleting
   *   one candidate project must never assign an unproven record to another).
   */
  function storageConflictError(tableName, key, reason) {
    const error = new Error(`storage ownership conflict (${tableName}:${key}): ${reason}`);
    error.code = 'storage_ownership_conflict';
    return error;
  }

  function trackPendingLegacyCleanup(tableName, legacyKey, projectId, recordId, error) {
    let tableMap = pendingLegacyCleanup.get(tableName);
    if (!tableMap) {
      tableMap = new Map();
      pendingLegacyCleanup.set(tableName, tableMap);
    }
    tableMap.set(legacyKey, {
      table: tableName,
      key: legacyKey,
      projectId,
      recordId,
      at: Date.now(),
      error: error?.message ?? String(error),
    });
    ctx.logger?.warn?.(`[metainfer-lab] deferred legacy key cleanup (${tableName}:${legacyKey}): ${error?.message ?? error}`);
  }

  function clearPendingLegacyCleanup(tableName, legacyKey) {
    const tableMap = pendingLegacyCleanup.get(tableName);
    if (!tableMap) return;
    tableMap.delete(legacyKey);
    if (tableMap.size === 0) pendingLegacyCleanup.delete(tableName);
  }

  function resolveRecordOwnership(key, value) {
    const decoded = decodeStorageKey(key);
    if (decoded.format === 'v2' || decoded.format === 'legacy_unique') {
      if (typeof value?.projectId === 'string' && value.projectId.length > 0 && value.projectId !== decoded.projectId) {
        return { status: 'conflict', reason: `record projectId=${value.projectId} contradicts key owner=${decoded.projectId}` };
      }
      if (typeof value?.id === 'string' && value.id.length > 0 && value.id !== decoded.recordId) {
        return { status: 'conflict', reason: `record id=${value.id} contradicts key recordId=${decoded.recordId}` };
      }
      return { status: 'resolved', format: decoded.format, projectId: decoded.projectId, recordId: decoded.recordId };
    }
    if (decoded.format !== 'legacy_ambiguous') {
      return { status: 'conflict', reason: `malformed storage key: ${key}` };
    }

    let candidates = decoded.splits;
    if (typeof value?.projectId === 'string' && value.projectId.length > 0) {
      candidates = candidates.filter((c) => c.projectId === value.projectId);
      if (candidates.length === 0) {
        return { status: 'conflict', reason: `legacy key ${key} has no split matching value.projectId=${value.projectId}` };
      }
    }
    if (typeof value?.id === 'string' && value.id.length > 0) {
      candidates = candidates.filter((c) => c.recordId === value.id);
      if (candidates.length === 0) {
        return { status: 'conflict', reason: `legacy key ${key} has no split matching value.id=${value.id}` };
      }
    }
    if (candidates.length === 1) {
      return { status: 'resolved', format: 'legacy_ambiguous', projectId: candidates[0].projectId, recordId: candidates[0].recordId };
    }
    return { status: 'ambiguous', reason: `legacy key ${key} has multiple plausible splits without decisive ownership metadata`, splits: candidates };
  }

  function assertIncomingRecordOwnership(tableName, canonicalKey, projectId, recordId, record) {
    if (record?.projectId !== undefined && record?.projectId !== null && record?.projectId !== '' && record.projectId !== projectId) {
      const reason = `incoming record projectId=${record.projectId} contradicts target projectId=${projectId}`;
      recordStorageConflict(tableName, canonicalKey, reason);
      throw storageConflictError(tableName, canonicalKey, reason);
    }
    if (record?.id !== undefined && record?.id !== null && record?.id !== '' && record.id !== recordId) {
      const reason = `incoming record id=${record.id} contradicts target recordId=${recordId}`;
      recordStorageConflict(tableName, canonicalKey, reason);
      throw storageConflictError(tableName, canonicalKey, reason);
    }
  }

  function assertCanonicalKeyUnconflicted(tableName, canonicalKey, projectId, recordId) {
    const existing = tables[tableName].get(canonicalKey);
    if (existing === undefined) return;
    // `canonicalKey` was produced by `recordStorageKey(projectId, recordId)`
    // and is already bijectively bound to `(projectId, recordId)`, so checking
    // intrinsic metadata directly avoids O(key.length) re-decoding on hot paths.
    if (typeof existing?.projectId === 'string' && existing.projectId.length > 0 && existing.projectId !== projectId) {
      const reason = `record projectId=${existing.projectId} contradicts key owner=${projectId}`;
      recordStorageConflict(tableName, canonicalKey, reason);
      throw storageConflictError(tableName, canonicalKey, reason);
    }
    if (typeof existing?.id === 'string' && existing.id.length > 0 && existing.id !== recordId) {
      const reason = `record id=${existing.id} contradicts key recordId=${recordId}`;
      recordStorageConflict(tableName, canonicalKey, reason);
      throw storageConflictError(tableName, canonicalKey, reason);
    }
  }

  function readTableRecord(tableName, projectId, recordId) {
    const tbl = tables[tableName];
    const isPlainLegacy = isUnambiguousLegacyKeyPair(projectId, recordId);
    const canonical = isPlainLegacy ? `${projectId}__${recordId}` : recordStorageKey(projectId, recordId);
    const direct = tbl.get(canonical);
    if (direct !== undefined) {
      if (typeof direct?.projectId === 'string' && direct.projectId.length > 0 && direct.projectId !== projectId) {
        recordStorageConflict(tableName, canonical, `record projectId=${direct.projectId} contradicts key owner=${projectId}`);
        return undefined;
      }
      if (typeof direct?.id === 'string' && direct.id.length > 0 && direct.id !== recordId) {
        recordStorageConflict(tableName, canonical, `record id=${direct.id} contradicts key recordId=${recordId}`);
        return undefined;
      }
      return direct;
    }
    if (isPlainLegacy) return undefined;
    const legacy = `${projectId}__${recordId}`;
    const legacyVal = tbl.get(legacy);
    if (legacyVal === undefined) return undefined;
    const check = resolveRecordOwnership(legacy, legacyVal);
    if (check.status === 'resolved' && check.projectId === projectId && check.recordId === recordId) {
      return legacyVal;
    }
    if (check.status === 'ambiguous' || check.status === 'conflict') {
      recordStorageConflict(tableName, legacy, check.reason);
    }
    return undefined;
  }

  function resolvedLegacyKeyIfOwned(tableName, projectId, recordId) {
    if (isUnambiguousLegacyKeyPair(projectId, recordId)) return null;
    const legacy = `${projectId}__${recordId}`;
    const legacyVal = tables[tableName].get(legacy);
    if (legacyVal === undefined) return null;
    const check = resolveRecordOwnership(legacy, legacyVal);
    if (check.status === 'resolved' && check.projectId === projectId && check.recordId === recordId) {
      return legacy;
    }
    if (check.status === 'ambiguous' || check.status === 'conflict') {
      recordStorageConflict(tableName, legacy, check.reason);
    }
    return null;
  }

  /**
   * Single authoritative commit point for migrated writes (`nodes`, `runs`, `cycles`):
   * 1. Refuse to overwrite any conflicting bytes stored at `key`.
   * 2. Commit `tables[tableName].put(key, record)` — because readers & indexers
   *    strictly prefer `v2` (`k2_*`) over superseded legacy keys, once `put`
   *    succeeds the write IS durably committed on disk.
   * 3. Remove any superseded owned `legacyKey` best-effort; if legacy deletion
   *    fails transiently, record it for retryable cleanup WITHOUT rolling back
   *    the already-committed `put` (eliminating disk/index/projection/WAL drift).
   */
  function putRecordWithMigration(tableName, projectId, recordId, key, record) {
    assertIncomingRecordOwnership(tableName, key, projectId, recordId, record);
    assertCanonicalKeyUnconflicted(tableName, key, projectId, recordId);
    const legacyKey = resolvedLegacyKeyIfOwned(tableName, projectId, recordId);
    const putRes = tables[tableName].put(key, record);
    if (!legacyKey) return putRes;
    const cleanupLegacy = () => {
      try {
        const delRes = tables[tableName].delete(legacyKey);
        if (delRes && typeof delRes.then === 'function') {
          return delRes.then(
            () => { clearPendingLegacyCleanup(tableName, legacyKey); },
            (err) => { trackPendingLegacyCleanup(tableName, legacyKey, projectId, recordId, err); },
          );
        }
        clearPendingLegacyCleanup(tableName, legacyKey);
      } catch (err) {
        trackPendingLegacyCleanup(tableName, legacyKey, projectId, recordId, err);
      }
      return undefined;
    };
    if (putRes && typeof putRes.then === 'function') {
      return putRes.then(async (res) => {
        await cleanupLegacy();
        return res;
      });
    }
    const maybeAsyncCleanup = cleanupLegacy();
    if (maybeAsyncCleanup && typeof maybeAsyncCleanup.then === 'function') {
      return maybeAsyncCleanup.then(() => putRes);
    }
    return putRes;
  }

  /**
   * Dual-key safe delete for `nodes`:
   * 1. Refuse to delete any conflicting bytes stored at `key`.
   * 2. Always delete any superseded owned `legacyKey` BEFORE deleting `key` (`v2`)
   *    so a partial failure can NEVER resurrect an older legacy copy on disk.
   */
  function deleteNodeWithMigration(projectId, nodeId, key) {
    assertCanonicalKeyUnconflicted('nodes', key, projectId, nodeId);
    const legacyKey = resolvedLegacyKeyIfOwned('nodes', projectId, nodeId);
    if (!legacyKey) {
      return tables.nodes.delete(key);
    }
    const hasCanonical = tables.nodes.get(key) !== undefined;
    const legacyDel = tables.nodes.delete(legacyKey);
    if (!hasCanonical) {
      // Single-legacy-key record: deleting the proven legacy key IS the commit
      // point; never issue a spurious delete on a non-existent v2 key that could
      // reject after the real record is already gone.
      if (legacyDel && typeof legacyDel.then === 'function') {
        return legacyDel.then((lRes) => {
          clearPendingLegacyCleanup('nodes', legacyKey);
          return lRes;
        });
      }
      clearPendingLegacyCleanup('nodes', legacyKey);
      return legacyDel;
    }
    // Dual-key record: delete superseded legacyKey BEFORE canonical v2 key so
    // a partial delete failure can never resurrect an older legacy copy.
    if (legacyDel && typeof legacyDel.then === 'function') {
      return legacyDel.then(async (lRes) => {
        clearPendingLegacyCleanup('nodes', legacyKey);
        const kRes = await tables.nodes.delete(key);
        return kRes || lRes;
      });
    }
    clearPendingLegacyCleanup('nodes', legacyKey);
    const kRes = tables.nodes.delete(key);
    if (kRes && typeof kRes.then === 'function') {
      return kRes.then((res) => res || legacyDel);
    }
    return kRes || legacyDel;
  }

  async function flushPendingLegacyCleanup(tableName = null) {
    const targets = tableName ? [tableName] : [...pendingLegacyCleanup.keys()];
    for (const tblName of targets) {
      const tableMap = pendingLegacyCleanup.get(tblName);
      if (!tableMap) continue;
      for (const [legacyKey, info] of [...tableMap.entries()]) {
        const canonical = recordStorageKey(info.projectId, info.recordId);
        if (canonical === legacyKey) {
          clearPendingLegacyCleanup(tblName, legacyKey);
          continue;
        }
        if (tables[tblName].get(canonical) === undefined) continue;
        const ownedLegacy = resolvedLegacyKeyIfOwned(tblName, info.projectId, info.recordId);
        if (ownedLegacy !== legacyKey) {
          clearPendingLegacyCleanup(tblName, legacyKey);
          continue;
        }
        try {
          await tables[tblName].delete(legacyKey);
          clearPendingLegacyCleanup(tblName, legacyKey);
        } catch (err) {
          trackPendingLegacyCleanup(tblName, legacyKey, info.projectId, info.recordId, err);
        }
      }
    }
  }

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
   * Journal one node write for `changesSince`. Entries carry the project
   * revision observed *before* the caller bumps it, and queries include
   * `revision >= since`, so a client never misses a write because it raced the
   * bump (duplicates are idempotent to apply).
   */
  function recordChange(projectId, nodeId, kind, status, rev, revision = null) {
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
    const epoch = projectEpochOf(project.id);
    const { raw, attach } = startSerializedPersist(project.id, `projects:${project.id}`, epoch, () => tables.projects.put(project.id, normalized));
    if (raw === PERSIST_SKIPPED) return Promise.resolve(undefined);
    if (raw && typeof raw.then === 'function') {
      return attach(raw.then((result) => (result === PERSIST_SKIPPED ? undefined : result)));
    }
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
      try { listener(projectId, node, kind); } catch { /* a projection must never fail a write */ }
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

  function saveNode(projectId, node) {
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
      recordChange(projectId, node.id, prevCommitted ? 'node.updated' : 'node.created', node.status, node.rev, revAtWrite);
      try {
        if (!walSeeded.has(projectId) && !ensureWalSeed(projectId, { snapshotOverride: preMutationCommitted ?? [] })) return;
        const change = describeNodeChange(prevCommitted, node);
        wal.append({
          projectId,
          nodeId: node.id,
          kind: change.kind,
          revision: revAtWrite,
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

  function deleteNode(projectId, nodeId) {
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
      recordChange(projectId, nodeId, 'node.removed', null, null, revAtWrite);
      try {
        if (!walSeeded.has(projectId) && !ensureWalSeed(projectId, { snapshotOverride: preMutationCommitted ?? [] })) return;
        wal.append({
          projectId,
          nodeId,
          kind: 'node.removed',
          revision: revAtWrite,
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
      if (prevBarrier) await prevBarrier.catch(() => {});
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
      const storedMin = typeof eventStore.minSeq === 'function'
        ? eventStore.minSeq(projectId)
        : eventStore.maxSeq(projectId);
      legacyTo = storedMin > 0 ? Math.min(total, Math.max(0, storedMin - 1)) : total;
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
   * Read one inclusive seq range across all three sources. External reads are
   * always clamped to `Math.min(toSeq, total)` (the confirmed watermark); only
   * crash recovery (`readEventsAfter`) passes `allowUnconfirmed: true`.
   */
  function readEventRange(projectId, fromSeq, toSeq, { allowUnconfirmed = false } = {}) {
    const out = [];
    const { total, legacyTo } = eventBounds(projectId);
    const effectiveTo = allowUnconfirmed ? toSeq : Math.min(toSeq, total);
    if (effectiveTo < fromSeq) return out;
    const { descriptors, segTo } = segmentEnd(projectId);
    if (fromSeq <= segTo) {
      for (const descriptor of descriptors) {
        if (descriptor.to < fromSeq) continue;
        if (descriptor.from > effectiveTo) break;
        const events = archive.readSegmentSync(descriptor);
        for (const event of events) {
          if (event.seq >= fromSeq && event.seq <= effectiveTo) out.push(event);
        }
      }
    }
    let legacyBoundary = legacyTo;
    if (allowUnconfirmed) {
      const storedLegacy = eventStore.legacyConfirm(projectId);
      if (storedLegacy !== null) {
        legacyBoundary = storedLegacy;
      } else {
        const storedMin = typeof eventStore.minSeq === 'function'
          ? eventStore.minSeq(projectId)
          : eventStore.maxSeq(projectId);
        legacyBoundary = storedMin > 0 ? Math.max(0, storedMin - 1) : effectiveTo;
      }
    }
    const legacyFrom = Math.max(fromSeq, segTo + 1);
    const legacyUpper = Math.min(legacyBoundary, effectiveTo);
    if (legacyFrom <= legacyUpper) {
      if (legacyEvents.enabled()) {
        const { events, missing } = legacyEvents.readRange(projectId, legacyFrom, legacyUpper);
        warnLegacyGap(projectId, missing);
        for (const event of events) if (event.seq >= fromSeq && event.seq <= effectiveTo) out.push(event);
      } else {
        warnLegacyGap(projectId, [legacyFrom]);
      }
    }
    const storeFrom = Math.max(fromSeq, legacyBoundary + 1);
    if (storeFrom <= effectiveTo) {
      for (const event of eventStore.read(projectId, { after: storeFrom - 1, to: effectiveTo })) out.push(event);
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
   *
   * Source-boundary invariants:
   * - Never enters SQLite while unscanned legacy seqs remain (`cursor < legacyTo`);
   *   a legacy gap returns an underfilled page with a strictly advancing cursor.
   * - Probes SQLite with `remaining + 1` rows so a tail hole in SQLite terminates
   *   cleanly with `hasMore: false, nextSeq: null`.
   * @returns {{events: object[], nextSeq: number|null, total: number, hasMore: boolean}}
   */
  function pageEvents(projectId, { after = 0, limit = 100 } = {}) {
    const size = Math.max(1, Math.min(1_000, Number.isFinite(limit) ? Math.trunc(limit) : 100));
    const { total, legacyTo } = eventBounds(projectId);
    const start = Math.max(0, Number.isFinite(after) ? Math.trunc(after) : 0);
    if (start >= total) return { events: [], nextSeq: null, total, hasMore: false };
    const { descriptors, segTo } = segmentEnd(projectId);
    const segCap = Math.min(segTo, total);
    const page = [];
    let cursor = start;
    let exhaustedSqlite = false;

    // 1. Archived segments ([1 .. min(segTo, total)]).
    if (cursor < segCap) {
      for (const descriptor of descriptors) {
        if (page.length >= size) break;
        if (descriptor.to <= cursor) continue;
        if (descriptor.from > total) break;
        for (const event of archive.readSegmentSync(descriptor)) {
          if (event.seq <= cursor || event.seq > total) continue;
          page.push({ ...event });
          cursor = event.seq;
          if (page.length >= size) break;
        }
      }
      if (page.length < size && cursor < segCap) cursor = segCap;
    }

    // 2. Legacy per-record JSON ((segCap .. legacyTo]). Only the page's bounded
    //    slot window is read; a missing file warns and advances cursor so we
    //    neither loop infinitely nor jump prematurely into SQLite.
    if (page.length < size && cursor < legacyTo) {
      const from = Math.max(cursor, segCap) + 1;
      if (legacyEvents.enabled()) {
        const to = Math.min(legacyTo, from + (size - page.length) - 1);
        if (from <= to) {
          const { events, missing } = legacyEvents.readRange(projectId, from, to);
          warnLegacyGap(projectId, missing);
          for (const event of events) {
            if (event.seq <= cursor || event.seq > total) continue;
            page.push({ ...event });
            cursor = event.seq;
            if (page.length >= size) break;
          }
          if (cursor < to) cursor = to;
        }
      } else {
        // The counter says those events exist but their directory is absent:
        // warn once and advance past legacyTo so SQLite events remain reachable.
        warnLegacyGap(projectId, [from]);
        cursor = legacyTo;
      }
    }

    // 3. The project's event store ((legacyTo .. total]). Only entered once the
    //    entire legacy range has been scanned (`cursor >= legacyTo`).
    if (page.length < size && cursor >= legacyTo && cursor < total) {
      const remaining = size - page.length;
      const events = eventStore.read(projectId, {
        after: Math.max(cursor, legacyTo),
        to: total,
        limit: remaining + 1,
      });
      const moreInSqlite = events.length > remaining;
      const slice = moreInSqlite ? events.slice(0, remaining) : events;
      for (const event of slice) {
        if (event.seq <= cursor || event.seq > total) continue;
        page.push({ ...event });
        cursor = event.seq;
      }
      if (!moreInSqlite) {
        exhaustedSqlite = true;
        cursor = total;
      }
    }

    const hasMore = !exhaustedSqlite && cursor < total;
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
   * Crash-recovery-only "unconfirmed tail" read: events the physical log holds
   * beyond `acknowledged`, re-read from the same sources recovery always used.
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
    return readEventRange(projectId, acknowledged + 1, physical, { allowUnconfirmed: true });
  }

  /**
   * Indexed event query for paths that used to filter the whole log:
   * type/time-window lookups (observer escalation dedupe) and type lookups
   * (expert rollback, retrospectives). Bounded strictly by the confirmed
   * watermark (`toSeq: total`); legacy range is scanned only when `includeLegacy`
   * is requested.
   */
  function queryEvents(projectId, options = {}) {
    const { types = null, typePrefix = null, sinceAt = 0, nodeId = null, code = null, toSeq = null, limit = 500, order = 'asc', includeLegacy = false } = options;
    const { total, legacyTo } = eventBounds(projectId);
    const effectiveTo = Number.isFinite(toSeq) ? Math.min(total, Math.trunc(toSeq)) : total;
    if (effectiveTo <= 0) return [];
    const size = Math.max(1, Math.min(5_000, Number.isFinite(limit) ? Math.trunc(limit) : 500));
    let rows = eventStore.query(projectId, { types, typePrefix, sinceAt, nodeId, code, toSeq: effectiveTo, limit: size, order });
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
      const legacyCap = Math.min(legacyTo, effectiveTo);
      if (legacyCap > 0) {
        const legacyMatches = readEventRange(projectId, 1, legacyCap).filter(matches);
        rows = [...legacyMatches, ...rows].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
        if (order === 'desc') rows.reverse();
        rows = rows.slice(0, size);
      }
    }
    return rows;
  }

  /**
   * Exact cause lookup for explain_node's out-of-window fallback. Indexed in the
   * project store and bounded by `min(maxSeq, confirmedWatermark)`; also scans
   * archived cold segments even when the raw legacy directory is absent.
   */
  function findEventByCause(projectId, causeId, { maxSeq = null } = {}) {
    const { total, legacyTo } = eventBounds(projectId);
    const effectiveMax = Number.isFinite(maxSeq) ? Math.min(total, Math.trunc(maxSeq)) : total;
    if (effectiveMax <= 0) return null;
    const hit = eventStore.findByCause(projectId, causeId, { maxSeq: effectiveMax });
    if (hit) return hit;
    const { segTo } = segmentEnd(projectId);
    const scanCap = legacyEvents.enabled()
      ? Math.min(legacyTo, effectiveMax)
      : Math.min(segTo, legacyTo, effectiveMax);
    if (scanCap <= 0) return null;
    for (const event of readEventRange(projectId, 1, scanCap)) {
      if (event?.seq > effectiveMax) continue;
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
    for (const change of entry.changes) {
      if (change.revision < since) continue;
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
    return { unchanged: false, revision, changed, removed, fromRevision: since };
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
    legacyEventsEnabled: () => legacyEvents.enabled(),
    changesSince,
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
      try { eventStore.close(); } catch { /* already closed */ }
      try { wal.close(); } catch { /* already closed */ }
      await flushActorKeyStore();
      if (actorKeyWrites.size > 0) await Promise.allSettled([...actorKeyWrites]);
      return domain.close();
    },
  };
}
