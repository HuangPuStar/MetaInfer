import { reportFault } from './observability/faults.js';
/**
 * DAG write-ahead log.
 *
 * Every mutation of a DAG node appends one immutable row here, in the order the
 * store applied it. The numeric `seq` is strictly increasing and never reused, so
 * a consumer can hold `seq` as a cursor and later ask "what changed after my
 * position?" without diffing the whole graph.
 *
 * Why SQLite (`node:sqlite`, available in this runtime, no dependency):
 * - append-only by contract, but *queryable*: range scans, per-node history and
 *   pagination are indexed instead of linear;
 * - `journal_mode = WAL` is a real write-ahead log: a crash never tears a commit,
 *   and readers never block the writer;
 * - it survives restarts, unlike the previous in-memory 5,000-entry ring buffer
 *   that `changes_since` used (and that only returned a final snapshot per node).
 *
 * The log is the audit trail, not the state: replaying it is enough to know *what
 * changed*, but the authoritative node record remains the store table.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Kinds are stable strings; consumers may filter by them. */
export const WAL_KINDS = Object.freeze([
  'node.created',
  'node.updated',
  'node.status',
  'node.priority',
  'node.title',
  'node.removed',
  'node.snapshot',
  // Browsing layer: clusters, questions, tags, views and favorites are part of the
  // process history too, so replay can reconstruct how the operator explored.
  'collection.created',
  'collection.updated',
  'collection.deleted',
  'collection.dissolved',
  'collection.member.added',
  'collection.member.removed',
  'question.created',
  'question.updated',
  'question.answered',
  'question.deleted',
  'formal.created',
  'formal.updated',
  'formal.deleted',
  'attribute.set',
  'attribute.removed',
  'namespace.registered',
  'slice.created',
  'slice.updated',
  'slice.deleted',
  'favorite.added',
  'favorite.removed',
]);

const BASE_SCHEMA = `
CREATE TABLE IF NOT EXISTS wal (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  project_seq INTEGER NOT NULL DEFAULT 0,
  project_id  TEXT    NOT NULL,
  node_id     TEXT,
  kind        TEXT    NOT NULL,
  at          INTEGER NOT NULL,
  actor       TEXT,
  revision    INTEGER,
  payload     TEXT
);
CREATE TABLE IF NOT EXISTS wal_meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);
`;

const REQUIRED_WAL_INDEXES = Object.freeze([
  { name: 'wal_project_seq', columns: ['project_id', 'project_seq'], sql: 'CREATE INDEX IF NOT EXISTS wal_project_seq ON wal(project_id, project_seq)' },
  { name: 'wal_project_global', columns: ['project_id', 'seq'], sql: 'CREATE INDEX IF NOT EXISTS wal_project_global ON wal(project_id, seq)' },
  { name: 'wal_project_node', columns: ['project_id', 'node_id', 'seq'], sql: 'CREATE INDEX IF NOT EXISTS wal_project_node ON wal(project_id, node_id, seq)' },
]);

function indexMatchesSpec(db, spec) {
  const entry = db.prepare('PRAGMA index_list(wal)').all().find((row) => row.name === spec.name);
  if (!entry || entry.unique !== 0 || entry.partial !== 0) return false;
  const cols = db.prepare(`PRAGMA index_xinfo(${spec.name})`).all()
    .filter((row) => row.key === 1)
    .sort((a, b) => a.seqno - b.seqno);
  if (cols.length !== spec.columns.length) return false;
  for (let i = 0; i < cols.length; i += 1) {
    if (cols[i].name !== spec.columns[i] || cols[i].desc !== 0 || cols[i].coll !== 'BINARY') {
      return false;
    }
  }
  return true;
}

function indexExists(db, name) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(name) !== undefined;
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch (fault) {
    reportFault('wal.sleepSync:81', fault);
    /* SharedArrayBuffer unavailable */
  }
}

function enableWalMode(db, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let delay = 10;
  for (;;) {
    try {
      db.exec('PRAGMA journal_mode = WAL');
      return;
    } catch (error) {
      const busy = error?.errcode === 5 || String(error?.message ?? '').includes('database is locked');
      if (!busy || Date.now() >= deadline) throw error;
      sleepSync(delay);
      delay = Math.min(100, delay * 2);
    }
  }
}

/**
 * Open (or create) the log.
 * @param {{file?: string, now?: () => number, fresh?: boolean}} [options]
 */
export function createWal(options = {}) {
  const file = options.file ?? path.join(process.cwd(), 'wal.sqlite');
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  if (file !== ':memory:') {
    // DatabaseSync creates the file but not the directory.
    const dir = path.dirname(file);
    if (dir && dir !== '.') fs.mkdirSync(dir, { recursive: true });
  }
  const db = new DatabaseSync(file);
  let inTx = false;

  function withTx(fn) {
    if (inTx) return fn();
    db.exec('BEGIN IMMEDIATE');
    inTx = true;
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch (fault) { reportFault('wal.withTx:126', fault); /* no transaction left */ }
      throw error;
    } finally {
      inTx = false;
    }
  }

  function ensureWalSchema() {
    const readMetaInt = (key) => {
      const row = db.prepare('SELECT value FROM wal_meta WHERE key = ?').get(key);
      if (row === undefined || row.value === null) return 0;
      const n = Number(row.value);
      return Number.isSafeInteger(n) && n > 0 ? n : 0;
    };

    const inspect = () => {
      const columns = db.prepare('PRAGMA table_info(wal)').all().map((row) => row.name);
      const missingProjectSeq = !columns.includes('project_seq');
      const needsIndexes = REQUIRED_WAL_INDEXES.some((spec) => !indexMatchesSpec(db, spec));
      let hasUnnumbered = false;
      let needsMetaSync = false;
      if (!missingProjectSeq) {
        hasUnnumbered = db.prepare('SELECT 1 FROM wal WHERE project_seq IS NULL OR project_seq <= 0 LIMIT 1').get() !== undefined;
        if (!hasUnnumbered) {
          for (const row of db.prepare('SELECT project_id, MAX(project_seq) AS maxSeq FROM wal GROUP BY project_id').all()) {
            const maxSeq = Number(row.maxSeq) || 0;
            if (maxSeq > readMetaInt('pseq:' + row.project_id)) {
              needsMetaSync = true;
              break;
            }
          }
        }
      }
      return {
        missingProjectSeq,
        needsIndexes,
        hasUnnumbered,
        needsMetaSync,
        needsWork: missingProjectSeq || needsIndexes || hasUnnumbered || needsMetaSync,
      };
    };

    if (!inspect().needsWork) return;

    withTx(() => {
      const columns = db.prepare('PRAGMA table_info(wal)').all().map((row) => row.name);
      if (!columns.includes('project_seq')) {
        db.exec('ALTER TABLE wal ADD COLUMN project_seq INTEGER NOT NULL DEFAULT 0');
      }
      for (const spec of REQUIRED_WAL_INDEXES) {
        if (!indexMatchesSpec(db, spec)) {
          if (indexExists(db, spec.name)) db.exec(`DROP INDEX IF EXISTS ${spec.name}`);
          db.exec(spec.sql);
        }
      }

      const metaUpsert = db.prepare(
        'INSERT INTO wal_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      );
      const updateRowSeq = db.prepare('UPDATE wal SET project_seq = ? WHERE seq = ?');

      // Assign unique, strictly monotonic project_seq to any unnumbered rows:
      // - Pure legacy project (no published project_seq > 0 and no persisted pseq):
      //   number 1..N in global seq ASC order.
      // - Mixed DB (already has published project_seq > 0 or persisted pseq > 0):
      //   NEVER rewrite published project_seq values or global seq; assign each
      //   unnumbered row strictly above max(persisted pseq, max published) in
      //   global seq ASC order so cursors stay unique and monotonic.
      const unnumberedProjects = db.prepare(
        'SELECT DISTINCT project_id FROM wal WHERE project_seq IS NULL OR project_seq <= 0',
      ).all();
      for (const { project_id: pid } of unnumberedProjects) {
        const persisted = readMetaInt('pseq:' + pid);
        const pub = db.prepare(
          'SELECT COALESCE(MAX(project_seq), 0) AS maxPub, COUNT(*) AS pubCount FROM wal WHERE project_id = ? AND project_seq > 0',
        ).get(pid);
        const maxPub = Number(pub?.maxPub) || 0;
        const pubCount = Number(pub?.pubCount) || 0;
        let nextSeq = (pubCount === 0 && persisted === 0) ? 1 : (Math.max(persisted, maxPub) + 1);
        const rows = db.prepare(
          'SELECT seq FROM wal WHERE project_id = ? AND (project_seq IS NULL OR project_seq <= 0) ORDER BY seq ASC',
        ).all(pid);
        let lastAssigned = Math.max(persisted, maxPub);
        for (const row of rows) {
          updateRowSeq.run(nextSeq, row.seq);
          lastAssigned = nextSeq;
          nextSeq += 1;
        }
        metaUpsert.run('pseq:' + pid, String(lastAssigned));
      }

      // Ensure wal_meta high-water marks never lag behind MAX(project_seq) and
      // never roll backwards below an already-persisted higher counter.
      for (const row of db.prepare('SELECT project_id, MAX(project_seq) AS maxSeq FROM wal GROUP BY project_id').all()) {
        const persisted = readMetaInt('pseq:' + row.project_id);
        const target = Math.max(persisted, Number(row.maxSeq) || 0);
        if (target > persisted) {
          metaUpsert.run('pseq:' + row.project_id, String(target));
        }
      }
    });
  }

  try {
    // Set busy_timeout BEFORE journal_mode=WAL and schema migration so
    // concurrent openers serialize cleanly instead of failing with SQLITE_BUSY.
    db.exec('PRAGMA busy_timeout = 5000');
    enableWalMode(db, 5000);
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec(BASE_SCHEMA);
    ensureWalSchema();
  } catch (error) {
    try { db.close(); } catch (fault) { reportFault('wal.createWal:238', fault); /* already closed */ }
    throw error;
  }

  const insertStmt = db.prepare(
    'INSERT INTO wal (project_seq, project_id, node_id, kind, at, actor, revision, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  // Per-project counter: one row in wal_meta, bumped inside the same write
  // transaction as the wal row so failed inserts never burn a sequence number.
  const nextProjectSeqStmt = db.prepare(
    `INSERT INTO wal_meta (key, value) VALUES (?, '1')
     ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)
     RETURNING CAST(value AS INTEGER) AS seq`,
  );
  const metaGet = db.prepare('SELECT value FROM wal_meta WHERE key = ?');
  const metaSet = db.prepare('INSERT INTO wal_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  const latestStmt = db.prepare('SELECT COALESCE(MAX(project_seq), 0) AS seq, COALESCE(MAX(seq), 0) AS globalSeq FROM wal WHERE project_id = ?');
  const countStmt = db.prepare('SELECT COUNT(*) AS n FROM wal WHERE project_id = ?');
  const deleteRowsStmt = db.prepare('DELETE FROM wal WHERE project_id = ?');
  const deleteMetaStmt = db.prepare('DELETE FROM wal_meta WHERE key IN (?, ?)');

  function meta(key) {
    const row = metaGet.get(key);
    return row === undefined ? null : row.value;
  }

  /**
   * Append one entry atomically. Returns `{ seq, projectSeq, at }`.
   * `payload` is serialized BEFORE modifying `wal_meta` so serialization errors
   * never burn a sequence number.
   */
  function append({ projectId, nodeId = null, kind, actor = null, revision = null, payload = null }) {
    if (typeof projectId !== 'string' || projectId === '') throw new Error('wal.append: projectId is required');
    if (typeof kind !== 'string' || kind === '') throw new Error('wal.append: kind is required');
    const serializedPayload = payload === null ? null : JSON.stringify(payload);
    const normalizedNodeId = nodeId === null ? null : String(nodeId);
    const normalizedActor = actor === null ? null : String(actor);
    const normalizedRevision = revision === null ? null : Number(revision);
    return withTx(() => {
      const at = now();
      const projectSeq = Number(nextProjectSeqStmt.get('pseq:' + projectId)?.seq ?? 0);
      const result = insertStmt.run(
        projectSeq,
        projectId,
        normalizedNodeId,
        kind,
        at,
        normalizedActor,
        normalizedRevision,
        serializedPayload,
      );
      return { seq: Number(result.lastInsertRowid), projectSeq, at };
    });
  }

  /** Append many entries atomically; failure mid-batch rolls back every row & counter. */
  function appendMany(entries) {
    return withTx(() => {
      const out = [];
      for (const entry of entries) out.push(append(entry));
      return out;
    });
  }

  function decode(row) {
    let payload = null;
    if (row.payload !== null && row.payload !== undefined) {
      try { payload = JSON.parse(row.payload); } catch (fault) { reportFault('wal.decode:305', fault); payload = { raw: String(row.payload) }; }
    }
    return {
      seq: Number(row.seq),
      projectSeq: Number(row.project_seq ?? 0),
      projectId: row.project_id,
      nodeId: row.node_id,
      kind: row.kind,
      at: Number(row.at),
      actor: row.actor,
      revision: row.revision === null ? null : Number(row.revision),
      payload,
    };
  }

  /**
   * Query a range.
   *
   * @param {object} input
   * @param {string} input.projectId
   * @param {number} [input.fromSeq] exclusive lower bound: only entries with seq > fromSeq
   *                                  (cursor semantics: pass the last seq you handled)
   * @param {number|null} [input.toSeq] inclusive upper bound (default: latest)
   * @param {string|null} [input.nodeId] only this node
   * @param {string[]|null} [input.kinds] only these kinds
   * @param {number} [input.limit] page size (1..1000)
   * @param {string|null} [input.cursor] opaque cursor from a previous page
   * @param {'asc'|'desc'} [input.order]
   */
  function query(input = {}) {
    const projectId = input.projectId;
    if (typeof projectId !== 'string' || projectId === '') throw new Error('wal.query: projectId is required');
    const limit = Math.min(1000, Math.max(1, Number.isFinite(input.limit) ? Math.trunc(input.limit) : 100));
    const order = input.order === 'desc' ? 'desc' : 'asc';
    const fromSeq = Number.isFinite(input.fromSeq) ? Math.max(0, Math.trunc(input.fromSeq)) : 0;
    const toSeq = Number.isFinite(input.toSeq) ? Math.trunc(input.toSeq) : null;
    const nodeId = typeof input.nodeId === 'string' && input.nodeId !== '' ? input.nodeId : null;
    const kinds = Array.isArray(input.kinds) && input.kinds.length > 0 ? input.kinds.filter((kind) => typeof kind === 'string') : null;
    const parsedCursor = parseCursor(input.cursor);

    const where = ['project_id = ?'];
    const params = [projectId];
    if (fromSeq > 0) {
      where.push('project_seq > ?');
      params.push(fromSeq);
    }
    if (toSeq !== null) {
      where.push('project_seq <= ?');
      params.push(toSeq);
    }
    if (parsedCursor !== null) {
      if (order === 'asc') {
        if (parsedCursor.seq !== null) {
          where.push('(project_seq > ? OR (project_seq = ? AND seq > ?))');
          params.push(parsedCursor.projectSeq, parsedCursor.projectSeq, parsedCursor.seq);
        } else {
          where.push('project_seq > ?');
          params.push(parsedCursor.projectSeq);
        }
      } else if (parsedCursor.seq !== null) {
        // Descending pages walk backwards by (project_seq, seq) tuple so legacy
        // duplicate positive project_seq rows are never skipped.
        where.push('(project_seq < ? OR (project_seq = ? AND seq < ?))');
        params.push(parsedCursor.projectSeq, parsedCursor.projectSeq, parsedCursor.seq);
      } else {
        where.push('project_seq < ?');
        params.push(parsedCursor.projectSeq);
      }
    }
    if (nodeId !== null) { where.push('node_id = ?'); params.push(nodeId); }
    if (kinds !== null) {
      where.push('kind IN (' + kinds.map(() => '?').join(', ') + ')');
      params.push(...kinds);
    }
    const dir = order.toUpperCase();
    const sql = `SELECT * FROM wal WHERE ${where.join(' AND ')} ORDER BY project_seq ${dir}, seq ${dir} LIMIT ${limit + 1}`;
    const rows = db.prepare(sql).all(...params).map(decode);
    const hasMore = rows.length > limit;
    const entries = hasMore ? rows.slice(0, limit) : rows;
    const lastEntry = entries.length > 0 ? entries[entries.length - 1] : null;
    return {
      projectId,
      order,
      entries,
      count: entries.length,
      hasMore,
      nextCursor: hasMore && lastEntry !== null ? encodeCursor(lastEntry.projectSeq, lastEntry.seq) : null,
      latestSeq: latestSeq(projectId),
      latestGlobalSeq: latestGlobalSeq(projectId),
      fromSeq,
      toSeq,
    };
  }

  /** Newest per-project sequence (the cursor a project-scoped consumer holds). */
  function latestSeq(projectId) {
    const row = latestStmt.get(projectId);
    return row === undefined ? 0 : Number(row.seq);
  }

  /** Newest global sequence (the row id in this database). */
  function latestGlobalSeq(projectId) {
    const row = latestStmt.get(projectId);
    return row === undefined ? 0 : Number(row.globalSeq);
  }

  function count(projectId) {
    const row = countStmt.get(projectId);
    return row === undefined ? 0 : Number(row.n);
  }

  /**
   * Seed the log for a project that predates it, atomically and exactly once.
   *
   * Checking `backfill:<projectId>`, appending all `node.snapshot` rows, and
   * setting the marker run in a single transaction so a crash can never leave
   * partial snapshots or duplicate them on restart.
   */
  function ensureBackfill(projectId, nodes, { actor = 'host:backfill' } = {}) {
    if (typeof projectId !== 'string' || projectId === '') throw new Error('wal.ensureBackfill: projectId is required');
    const key = 'backfill:' + projectId;
    const list = Array.isArray(nodes) ? nodes : [];
    return withTx(() => {
      if (meta(key) !== null) return { seeded: 0, done: true };
      for (const node of list) {
        append({
          projectId,
          nodeId: node?.id ?? null,
          kind: 'node.snapshot',
          actor,
          revision: node?.rev ?? null,
          payload: {
            status: node?.status ?? null,
            title: node?.title ?? '',
            priority: node?.priority?.class ?? null,
            parentId: node?.parentId ?? null,
            rev: node?.rev ?? 0,
          },
        });
      }
      metaSet.run(key, String(now()));
      return { seeded: list.length, done: true };
    });
  }

  /** Remove all WAL rows and exact meta keys for one deleted project. */
  function deleteProject(projectId) {
    if (typeof projectId !== 'string' || projectId === '') return { deletedRows: 0 };
    return withTx(() => {
      const res = deleteRowsStmt.run(projectId);
      deleteMetaStmt.run('pseq:' + projectId, 'backfill:' + projectId);
      return { deletedRows: Number(res?.changes ?? 0) };
    });
  }

  function isBackfilled(projectId) {
    if (typeof projectId !== 'string' || projectId === '') return false;
    return meta('backfill:' + projectId) !== null;
  }

  function close() {
    try { db.close(); } catch (fault) { reportFault('wal.close:466', fault); /* already closed */ }
  }

  return { file, append, appendMany, query, latestSeq, latestGlobalSeq, count, isBackfilled, ensureBackfill, deleteProject, close };
}

/**
 * Opaque WAL cursor. Composite format `w<projectSeq>:<seq>` disambiguates legacy
 * duplicate positive `project_seq` rows; legacy `w<projectSeq>` remains accepted.
 */
export function encodeCursor(seq, globalSeq = null) {
  if (Number.isSafeInteger(globalSeq) && globalSeq >= 0) {
    return `w${seq}:${globalSeq}`;
  }
  return 'w' + String(seq);
}

function parseCursor(cursor) {
  if (typeof cursor !== 'string') return null;
  const trimmed = cursor.trim();
  const composite = /^w(\d+):(\d+)$/.exec(trimmed);
  if (composite !== null) {
    const projectSeq = Number(composite[1]);
    const seq = Number(composite[2]);
    if (Number.isSafeInteger(projectSeq) && projectSeq >= 0 && Number.isSafeInteger(seq) && seq >= 0) {
      return { projectSeq, seq };
    }
    return null;
  }
  const legacy = /^w(\d+)$/.exec(trimmed);
  if (legacy !== null) {
    const projectSeq = Number(legacy[1]);
    if (Number.isSafeInteger(projectSeq) && projectSeq >= 0) {
      return { projectSeq, seq: null };
    }
  }
  return null;
}

export function decodeCursor(cursor) {
  const parsed = parseCursor(cursor);
  return parsed ? parsed.projectSeq : null;
}

/**
 * Semantic kind for a node write, plus a small diff payload.
 *
 * Keeping this next to the log (instead of in the store) means every writer gets
 * the same classification, and a consumer filtering `node.status` sees exactly the
 * writes that changed a status.
 */
export function describeNodeChange(previous, next) {
  if (!previous) {
    return {
      kind: 'node.created',
      payload: {
        status: next?.status ?? null,
        title: next?.title ?? '',
        priority: next?.priority?.class ?? null,
        parentId: next?.parentId ?? null,
        rev: next?.rev ?? 0,
      },
    };
  }
  const changed = [];
  for (const field of ['status', 'title', 'parentId']) {
    if ((previous[field] ?? null) !== (next[field] ?? null)) changed.push(field);
  }
  const prevPriority = previous.priority?.class ?? null;
  const nextPriority = next.priority?.class ?? null;
  if (prevPriority !== nextPriority) changed.push('priority');
  if ((previous.rev ?? 0) !== (next.rev ?? 0)) changed.push('rev');
  let kind = 'node.updated';
  if (changed.includes('status')) kind = 'node.status';
  else if (changed.includes('priority')) kind = 'node.priority';
  else if (changed.includes('title')) kind = 'node.title';
  return {
    kind,
    payload: {
      changed,
      before: { status: previous.status ?? null, title: previous.title ?? '', priority: prevPriority, rev: previous.rev ?? 0 },
      after: { status: next?.status ?? null, title: next?.title ?? '', priority: nextPriority, rev: next?.rev ?? 0 },
    },
  };
}
