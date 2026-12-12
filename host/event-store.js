/**
 * Per-project event store (event-log laziness, wave16).
 *
 * The DSH per-record storage domain parses EVERY record file of every declared
 * table when the domain opens. On a long-lived install that is ~93k event files
 * and it is the dominant part of the boot stall (see the wave9/wave15 reports):
 * on Windows the open even hits EMFILE and silently drops records.
 *
 * The fix is to stop declaring `events` as a DSH table. "What a project is now"
 * (projects/nodes/runs/cycles/actor_keys) keeps living in DSH; "what happened in
 * a project" lives here: one small SQLite database PER PROJECT, opened lazily on
 * the first read/write of that project, never enumerated at boot.
 *
 * Contract:
 * - `seq` is the project event sequence (the same number as
 *   `project.counters.eventSeq`) and is the primary key; a seq is never
 *   overwritten with different content (a duplicate insert throws).
 * - The database also records `legacy_confirm_seq`: the last sequence number
 *   that belongs to the pre-migration per-record log (0 when the project never
 *   had one). Events with `seq <= legacy_confirm_seq` are NOT in this database —
 *   they are read from the legacy JSON records / archived segments (see
 *   host/legacy-events.js). The first append writes this marker BEFORE the row,
 *   so a crash can never make the boundary ambiguous.
 * - Reads are range reads by seq (page = O(page)); no method loads "all events"
 *   of a project except the explicit `readAll` escape hatch used by replay.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  seq     INTEGER PRIMARY KEY,
  at      INTEGER NOT NULL,
  type    TEXT    NOT NULL,
  node_id TEXT,
  code    TEXT,
  cause_id TEXT,
  data_cause TEXT,
  payload TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS events_type_at ON events(type, at);
CREATE INDEX IF NOT EXISTS events_node ON events(node_id, seq);
CREATE INDEX IF NOT EXISTS events_cause ON events(cause_id);
CREATE INDEX IF NOT EXISTS events_data_cause ON events(data_cause);
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

/** Project ids are also file names; the store refuses anything else. */
const PROJECT_ID_RE = /^[a-zA-Z0-9_-]+$/;

function storeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export function createEventStore({ root, maxOpen = 16, now = () => Date.now() } = {}) {
  if (typeof root !== 'string' || root.length === 0) throw new TypeError('event store root is required');
  if (!Number.isInteger(maxOpen) || maxOpen < 1) throw new TypeError('maxOpen must be a positive integer');

  /** projectId -> { db, usedAt } (LRU-bounded so a 200-project install cannot leak handles). */
  const open = new Map();
  let closed = false;

  function fileFor(projectId) {
    if (!PROJECT_ID_RE.test(projectId)) throw storeError('invalid_project_id', `invalid project id for event store: ${projectId}`);
    return path.join(root, `${projectId}.sqlite`);
  }

  function exists(projectId) {
    try {
      return fs.existsSync(fileFor(projectId));
    } catch {
      return false;
    }
  }

  function evictIfNeeded() {
    while (open.size > maxOpen) {
      let oldest = null;
      for (const [projectId, handle] of open) {
        if (oldest === null || handle.usedAt < oldest.usedAt) oldest = { projectId, usedAt: handle.usedAt };
      }
      if (!oldest) return;
      const handle = open.get(oldest.projectId);
      open.delete(oldest.projectId);
      try {
        handle.db.close();
      } catch {
        /* already closed */
      }
    }
  }

  /** Additive column migration: older wave16 databases lack the cause columns. */
  function ensureColumns(db) {
    const columns = db.prepare('PRAGMA table_info(events)').all().map((row) => row.name);
    if (columns.includes('cause_id')) return;
    db.exec('ALTER TABLE events ADD COLUMN cause_id TEXT');
    db.exec('ALTER TABLE events ADD COLUMN data_cause TEXT');
    db.exec('CREATE INDEX IF NOT EXISTS events_cause ON events(cause_id)');
    db.exec('CREATE INDEX IF NOT EXISTS events_data_cause ON events(data_cause)');
  }

  function dbFor(projectId, { create = false } = {}) {
    if (closed) throw storeError('event_store_closed', 'event store is closed');
    const existing = open.get(projectId);
    if (existing) {
      existing.usedAt = now();
      return existing.db;
    }
    const file = fileFor(projectId);
    if (!create && !fs.existsSync(file)) return null;
    fs.mkdirSync(root, { recursive: true });
    const db = new DatabaseSync(file);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec(SCHEMA);
    ensureColumns(db);
    open.set(projectId, { db, usedAt: now() });
    evictIfNeeded();
    return db;
  }

  function metaGet(db, key) {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return row ? row.value : null;
  }

  /**
   * Last sequence number stored in the legacy per-record log, or null when this
   * project has never written through this store (then the caller's
   * `project.counters.eventSeq` is the legacy watermark).
   */
  /** The seq of the last legacy (pre-wave16) event this project absorbed. */
  function legacyConfirmAt(projectId) {
    const db = dbFor(projectId);
    if (!db) return null;
    const value = metaGet(db, 'legacy_confirm_at');
    return value === null ? null : Number(value);
  }

  function legacyConfirm(projectId) {
    const db = dbFor(projectId);
    if (!db) return null;
    const value = metaGet(db, 'legacy_confirm_seq');
    return value === null ? null : Number(value);
  }

  function rowsToEvents(rows) {
    const out = [];
    for (const row of rows) {
      try {
        out.push(JSON.parse(row.payload));
      } catch (error) {
        throw storeError('event_payload_corrupt', `cannot parse stored event #${row.seq}: ${error.message}`);
      }
    }
    return out;
  }

  /**
   * Append one event. `event.seq` must be exactly `legacyConfirm + count + 1`
   * from the caller's bookkeeping; we do not renumber (the caller owns seq).
   */
  function append(projectId, event) {
    if (!Number.isInteger(event?.seq) || event.seq < 1) throw storeError('invalid_event', 'event.seq must be a positive integer');
    const db = dbFor(projectId, { create: true });
    const legacyBoundary = event.seq - 1;
    db.exec('BEGIN IMMEDIATE');
    try {
      const stored = metaGet(db, 'legacy_confirm_seq');
      if (stored === null) {
        db.prepare('INSERT INTO meta(key, value) VALUES(?, ?)').run('legacy_confirm_seq', String(legacyBoundary));
        db.prepare('INSERT INTO meta(key, value) VALUES(?, ?)').run('legacy_confirm_at', String(event.at ?? now()));
      }
      const payload = JSON.stringify(event);
      const nodeId = typeof event.nodeId === 'string' ? event.nodeId : null;
      const code = typeof event.data?.code === 'string' ? event.data.code : (typeof event.code === 'string' ? event.code : null);
      const causeId = typeof event.causeId === 'string' ? event.causeId : null;
      const dataCause = typeof event.data?.causeId === 'string' ? event.data.causeId : null;
      db.prepare('INSERT INTO events(seq, at, type, node_id, code, cause_id, data_cause, payload) VALUES(?, ?, ?, ?, ?, ?, ?, ?)')
        .run(event.seq, Number(event.at) || now(), String(event.type ?? 'event'), nodeId, code, causeId, dataCause, payload);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* no transaction left */ }
      if (String(error?.message ?? '').includes('UNIQUE')) {
        throw storeError('event_seq_conflict', `event #${event.seq} already exists in ${projectId}`);
      }
      throw error;
    }
    return event;
  }

  function deleteEvent(projectId, seq) {
    const db = dbFor(projectId);
    if (!db) return false;
    const result = db.prepare('DELETE FROM events WHERE seq = ?').run(seq);
    return (result?.changes ?? 0) > 0;
  }

  /** Events with `after < seq <= to`, ascending. `limit` bounds the page. */
  function read(projectId, { after = 0, to = Number.MAX_SAFE_INTEGER, limit = Number.MAX_SAFE_INTEGER } = {}) {
    const db = dbFor(projectId);
    if (!db) return [];
    const rows = db.prepare('SELECT payload FROM events WHERE seq > ? AND seq <= ? ORDER BY seq ASC LIMIT ?')
      .all(after, to, limit);
    return rowsToEvents(rows);
  }

  /** Newest-first tail (used by "recent N" surfaces). */
  function tail(projectId, limit = 20) {
    const db = dbFor(projectId);
    if (!db) return [];
    const rows = db.prepare('SELECT payload FROM events ORDER BY seq DESC LIMIT ?').all(limit);
    return rowsToEvents(rows).reverse();
  }

  /**
   * Indexed filter query for the hot paths that used to scan the whole log
   * (observer escalation dedupe: type + time window; expert rollback: type).
   */
  function query(projectId, { types = null, typePrefix = null, sinceAt = 0, nodeId = null, code = null, limit = Number.MAX_SAFE_INTEGER, order = 'asc' } = {}) {
    const db = dbFor(projectId);
    if (!db) return [];
    const where = [];
    const params = [];
    if (Array.isArray(types) && types.length > 0) {
      where.push(`type IN (${types.map(() => '?').join(', ')})`);
      params.push(...types);
    }
    if (typeof typePrefix === 'string' && typePrefix.length > 0) {
      // LIKE with an escaped prefix; the type index is (type, at) so this stays
      // an index range scan rather than a table scan.
      where.push("type LIKE ? ESCAPE '\\'");
      params.push(`${typePrefix.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`);
    }
    if (Number.isFinite(sinceAt) && sinceAt > 0) {
      where.push('at >= ?');
      params.push(sinceAt);
    }
    if (nodeId) {
      where.push('node_id = ?');
      params.push(nodeId);
    }
    if (code) {
      where.push('code = ?');
      params.push(code);
    }
    const sql = `SELECT payload FROM events${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY seq ${order === 'desc' ? 'DESC' : 'ASC'} LIMIT ?`;
    params.push(limit);
    return rowsToEvents(db.prepare(sql).all(...params));
  }

  /**
   * Exact cause lookup for explain_node's "outside the window" fallback: the
   * event whose `causeId` (or `data.causeId`) is `id`. Indexed; never a scan.
   */
  function findByCause(projectId, id) {
    if (typeof id !== 'string' || id.length === 0) return null;
    const db = dbFor(projectId);
    if (!db) return null;
    const row = db.prepare('SELECT payload FROM events WHERE cause_id = ? ORDER BY seq ASC LIMIT 1').get(id)
      ?? db.prepare('SELECT payload FROM events WHERE data_cause = ? ORDER BY seq ASC LIMIT 1').get(id);
    if (!row) return null;
    return rowsToEvents([row])[0];
  }

  function maxSeq(projectId) {
    const db = dbFor(projectId);
    if (!db) return 0;
    const row = db.prepare('SELECT MAX(seq) AS maxSeq FROM events').get();
    return Number(row?.maxSeq) || 0;
  }

  function count(projectId) {
    const db = dbFor(projectId);
    if (!db) return 0;
    const row = db.prepare('SELECT COUNT(*) AS count FROM events').get();
    return Number(row?.count) || 0;
  }

  function maxAt(projectId) {
    const db = dbFor(projectId);
    if (!db) return 0;
    const row = db.prepare('SELECT MAX(at) AS maxAt FROM events').get();
    return Number(row?.maxAt) || 0;
  }

  function stats(projectId) {
    return { exists: exists(projectId), count: count(projectId), maxSeq: maxSeq(projectId), legacyConfirm: legacyConfirm(projectId) };
  }

  function closeProject(projectId) {
    const handle = open.get(projectId);
    if (!handle) return;
    open.delete(projectId);
    try {
      handle.db.close();
    } catch {
      /* already closed */
    }
  }

  /** Remove a project's database (project deletion). Windows: close before unlink. */
  function deleteProject(projectId) {
    closeProject(projectId);
    const file = fileFor(projectId);
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        fs.rmSync(file + suffix, { force: true });
      } catch (error) {
        throw storeError('event_store_delete_failed', `cannot delete ${file + suffix}: ${error.message}`);
      }
    }
  }

  function close() {
    closed = true;
    for (const [, handle] of open) {
      try {
        handle.db.close();
      } catch {
        /* already closed */
      }
    }
    open.clear();
  }

  return {
    root,
    fileFor,
    exists,
    legacyConfirm,
    legacyConfirmAt,
    append,
    deleteEvent,
    read,
    tail,
    query,
    findByCause,
    maxSeq,
    maxAt,
    count,
    stats,
    deleteProject,
    close,
  };
}
