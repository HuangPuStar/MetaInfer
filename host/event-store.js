import { reportFault } from './observability/faults.js';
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

const BASE_SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  seq        INTEGER PRIMARY KEY,
  at         INTEGER NOT NULL,
  type       TEXT    NOT NULL,
  node_id    TEXT,
  code       TEXT,
  cause_id   TEXT,
  data_cause TEXT,
  payload    TEXT    NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS idempotency_keys (
  key       TEXT    PRIMARY KEY,
  commit_id TEXT    NOT NULL,
  revision  INTEGER NOT NULL,
  first_seq INTEGER NOT NULL,
  size      INTEGER NOT NULL,
  node_ids  TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idempotency_keys_first_seq ON idempotency_keys(first_seq);
`;

const REQUIRED_INDEXES = Object.freeze([
  { name: 'events_type_at', columns: ['type', 'at'], sql: 'CREATE INDEX IF NOT EXISTS events_type_at ON events(type, at)' },
  { name: 'events_node', columns: ['node_id', 'seq'], sql: 'CREATE INDEX IF NOT EXISTS events_node ON events(node_id, seq)' },
  { name: 'events_cause', columns: ['cause_id'], sql: 'CREATE INDEX IF NOT EXISTS events_cause ON events(cause_id)' },
  { name: 'events_data_cause', columns: ['data_cause'], sql: 'CREATE INDEX IF NOT EXISTS events_data_cause ON events(data_cause)' },
]);

/** Project ids are also file names; the store refuses anything else. */
const PROJECT_ID_RE = /^[a-zA-Z0-9_-]+$/;

function storeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch (fault) {
    reportFault('event-store.sleepSync:76', fault);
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

function normalizeLimit(limit, fallback = Number.MAX_SAFE_INTEGER) {
  if (limit === undefined || limit === null) return fallback;
  const n = Number(limit);
  if (Number.isNaN(n)) return fallback;
  if (n <= 0) return 0;
  if (!Number.isFinite(n)) return Number.MAX_SAFE_INTEGER;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(n));
}

/**
 * Tight exclusive upper bound for a case-sensitive literal prefix range scan
 * (`type >= prefix AND type < upper`) under SQLite's default BINARY (UTF-8
 * byte-order) collation. Matches JS `String.prototype.startsWith` exactly for
 * ASCII case, `%`, `_`, `\`, and full Unicode code points.
 */
function prefixUpperBound(prefix) {
  const cps = Array.from(prefix, (ch) => ch.codePointAt(0));
  for (let i = cps.length - 1; i >= 0; i -= 1) {
    let next = cps[i] + 1;
    if (next === 0xD800) next = 0xE000; // skip UTF-16 surrogate gap
    if (next <= 0x10FFFF) {
      return String.fromCodePoint(...cps.slice(0, i), next);
    }
  }
  return null;
}

export function createEventStore({ root, maxOpen = 16, now = () => Date.now() } = {}) {
  if (typeof root !== 'string' || root.length === 0) throw new TypeError('event store root is required');
  if (!Number.isInteger(maxOpen) || maxOpen < 1) throw new TypeError('maxOpen must be a positive integer');

  /**
   * projectId -> { db } in insertion/recency order (LRU-bounded so a
   * 200-project install cannot leak handles). Most recently accessed is last.
   */
  const open = new Map();
  let closed = false;

  function fileFor(projectId) {
    if (typeof projectId !== 'string' || !PROJECT_ID_RE.test(projectId)) {
      throw storeError('invalid_project_id', `invalid project id for event store: ${projectId}`);
    }
    return path.join(root, `${projectId}.sqlite`);
  }

  function exists(projectId) {
    try {
      return fs.existsSync(fileFor(projectId));
    } catch (fault) {
      reportFault('event-store.exists:145', fault);
      return false;
    }
  }

  function evictIfNeeded(keepProjectId = null) {
    while (open.size > maxOpen) {
      let victim = null;
      for (const projectId of open.keys()) {
        if (projectId !== keepProjectId) {
          victim = projectId;
          break;
        }
      }
      if (victim === null) return;
      const handle = open.get(victim);
      open.delete(victim);
      try {
        handle.db.close();
      } catch (fault) {
        reportFault('event-store.evictIfNeeded:164', fault);
        /* already closed */
      }
    }
  }

  function metaGet(db, key) {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return row ? row.value : null;
  }

  function indexMatchesSpec(db, spec) {
    const entry = db.prepare('PRAGMA index_list(events)').all().find((row) => row.name === spec.name);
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

  /**
   * Idempotent transactional schema migration:
   * - adds missing `cause_id` / `data_cause` columns individually;
   * - repairs any missing or wrong-column same-named index;
   * - backfills `cause_id` / `data_cause` from JSON `payload` using the exact
   *   `typeof === 'string'` semantics of `append()` without modifying `payload`;
   * - for non-empty pre-existing DBs missing `legacy_confirm_seq` /
   *   `legacy_confirm_at`, infers and idempotently persists `MIN(seq) - 1` and
   *   the first row's `at`.
   */
  function ensureSchema(db) {
    const inspect = () => {
      const columns = db.prepare('PRAGMA table_info(events)').all().map((row) => row.name);
      const missingCause = !columns.includes('cause_id');
      const missingDataCause = !columns.includes('data_cause');
      const indexStatus = REQUIRED_INDEXES.map((spec) => ({
        spec,
        ok: indexMatchesSpec(db, spec),
      }));
      const needsIndexes = indexStatus.some((row) => !row.ok);
      const needsBackfill = missingCause || missingDataCause || metaGet(db, 'cause_backfill_v1') !== '1';
      const firstRow = db.prepare('SELECT seq, at FROM events ORDER BY seq ASC LIMIT 1').get();
      const missingLegacySeq = Boolean(firstRow) && metaGet(db, 'legacy_confirm_seq') === null;
      const missingLegacyAt = Boolean(firstRow) && metaGet(db, 'legacy_confirm_at') === null;
      return {
        missingCause,
        missingDataCause,
        indexStatus,
        needsIndexes,
        needsBackfill,
        firstRow,
        missingLegacySeq,
        missingLegacyAt,
        needsWork: missingCause || missingDataCause || needsIndexes || needsBackfill || missingLegacySeq || missingLegacyAt,
      };
    };

    if (!inspect().needsWork) return;

    db.exec('BEGIN IMMEDIATE');
    try {
      const state = inspect();
      if (state.missingCause) db.exec('ALTER TABLE events ADD COLUMN cause_id TEXT');
      if (state.missingDataCause) db.exec('ALTER TABLE events ADD COLUMN data_cause TEXT');

      for (const spec of REQUIRED_INDEXES) {
        if (!indexMatchesSpec(db, spec)) {
          if (indexExists(db, spec.name)) db.exec(`DROP INDEX IF EXISTS ${spec.name}`);
          db.exec(spec.sql);
        }
      }

      if (state.missingCause || state.missingDataCause || metaGet(db, 'cause_backfill_v1') !== '1') {
        const rows = db.prepare('SELECT seq, cause_id, data_cause, payload FROM events WHERE cause_id IS NULL OR data_cause IS NULL').all();
        if (rows.length > 0) {
          const updateStmt = db.prepare('UPDATE events SET cause_id = ?, data_cause = ? WHERE seq = ?');
          for (const row of rows) {
            let parsed;
            try {
              parsed = JSON.parse(row.payload);
            } catch (fault) {
              reportFault('event-store.ensureSchema:254', fault);
              continue;
            }
            const nextCause = typeof parsed?.causeId === 'string' ? parsed.causeId : null;
            const nextDataCause = typeof parsed?.data?.causeId === 'string' ? parsed.data.causeId : null;
            if ((row.cause_id ?? null) !== nextCause || (row.data_cause ?? null) !== nextDataCause) {
              updateStmt.run(nextCause, nextDataCause, row.seq);
            }
          }
        }
        db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
          .run('cause_backfill_v1', '1');
      }

      if (state.firstRow) {
        if (metaGet(db, 'legacy_confirm_seq') === null) {
          const inferred = Math.max(0, Number(state.firstRow.seq) - 1);
          db.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES(?, ?)').run('legacy_confirm_seq', String(inferred));
        }
        if (metaGet(db, 'legacy_confirm_at') === null) {
          const inferredAt = Number(state.firstRow.at) || now();
          db.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES(?, ?)').run('legacy_confirm_at', String(inferredAt));
        }
      }
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch (fault) { reportFault('event-store.ensureSchema:280', fault); /* no transaction left */ }
      throw error;
    }
  }

  function dbFor(projectId, { create = false } = {}) {
    if (closed) throw storeError('event_store_closed', 'event store is closed');
    const existing = open.get(projectId);
    if (existing) {
      // Refresh LRU position: move to tail of Map.
      open.delete(projectId);
      open.set(projectId, existing);
      return existing.db;
    }
    const file = fileFor(projectId);
    if (!create && !fs.existsSync(file)) return null;
    fs.mkdirSync(root, { recursive: true });
    const db = new DatabaseSync(file);
    try {
      // Set busy_timeout BEFORE journal_mode=WAL and schema migration so
      // concurrent openers serialize cleanly instead of failing with SQLITE_BUSY.
      db.exec('PRAGMA busy_timeout = 5000');
      enableWalMode(db, 5000);
      db.exec('PRAGMA synchronous = NORMAL');
      db.exec(BASE_SCHEMA);
      ensureSchema(db);
    } catch (error) {
      try { db.close(); } catch (fault) { reportFault('event-store.dbFor:307', fault); /* already closed */ }
      throw error;
    }
    open.set(projectId, { db });
    evictIfNeeded(projectId);
    return db;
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
    if (value === null) return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  }

  function legacyConfirm(projectId) {
    const db = dbFor(projectId);
    if (!db) return null;
    const value = metaGet(db, 'legacy_confirm_seq');
    if (value === null) return null;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }

  function rowsToEvents(rows) {
    const out = [];
    for (const row of rows) {
      let parsed;
      try {
        parsed = JSON.parse(row.payload);
      } catch (error) {
        throw storeError('event_payload_corrupt', `cannot parse stored event #${row.seq}: ${error.message}`);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw storeError('event_payload_corrupt', `stored event #${row.seq} payload must be a JSON object`);
      }
      const rowSeq = Number(row.seq);
      if (!Number.isSafeInteger(rowSeq) || rowSeq < 1 || parsed.seq !== rowSeq) {
        throw storeError(
          'event_payload_corrupt',
          `stored event physical seq #${row.seq} does not match payload seq ${String(parsed.seq)}`,
        );
      }
      out.push(parsed);
    }
    return out;
  }

  /**
   * Append one event. `event.seq` must be a positive safe integer owned by the
   * caller. On an empty database, the first append records `event.seq - 1` as
   * `legacy_confirm_seq`; on a non-empty database with missing meta markers,
   * missing markers are inferred from `MIN(seq) - 1` and persisted idempotently.
   * When `options.idempotency` is supplied (first event of a commit carrying an
   * idempotencyKey), the lookup record is written atomically in the same SQLite
   * transaction without embedding the raw key into the public event payload.
   */
  function append(projectId, event, options = null) {
    if (!Number.isSafeInteger(event?.seq) || event.seq < 1) {
      throw storeError('invalid_event', 'event.seq must be a positive integer');
    }
    const idemp = options?.idempotency ?? null;
    if (idemp !== null) {
      if (
        typeof idemp.key !== 'string' || idemp.key.length === 0
        || typeof idemp.commitId !== 'string' || idemp.commitId.length === 0
        || !Number.isSafeInteger(idemp.revision) || idemp.revision < 0
        || !Number.isSafeInteger(idemp.size) || idemp.size < 1
        || !Array.isArray(idemp.nodeIds)
      ) {
        throw storeError('invalid_idempotency', 'idempotency record requires key, commitId, revision, size, and nodeIds');
      }
    }
    const payload = JSON.stringify(event);
    const db = dbFor(projectId, { create: true });
    const eventAt = Number(event.at) || now();
    const nodeId = typeof event.nodeId === 'string' ? event.nodeId : null;
    const code = typeof event.data?.code === 'string' ? event.data.code : (typeof event.code === 'string' ? event.code : null);
    const causeId = typeof event.causeId === 'string' ? event.causeId : null;
    const dataCause = typeof event.data?.causeId === 'string' ? event.data.causeId : null;
    db.exec('BEGIN IMMEDIATE');
    try {
      const storedSeq = metaGet(db, 'legacy_confirm_seq');
      const storedAt = metaGet(db, 'legacy_confirm_at');
      if (storedSeq === null || storedAt === null) {
        const firstRow = db.prepare('SELECT seq, at FROM events ORDER BY seq ASC LIMIT 1').get();
        if (storedSeq === null) {
          const minPresent = firstRow ? Math.min(Number(firstRow.seq), event.seq) : event.seq;
          const boundary = Math.max(0, minPresent - 1);
          db.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES(?, ?)').run('legacy_confirm_seq', String(boundary));
        }
        if (storedAt === null) {
          const boundaryAt = firstRow ? (Number(firstRow.at) || now()) : eventAt;
          db.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES(?, ?)').run('legacy_confirm_at', String(boundaryAt));
        }
      }
      db.prepare('INSERT INTO events(seq, at, type, node_id, code, cause_id, data_cause, payload) VALUES(?, ?, ?, ?, ?, ?, ?, ?)')
        .run(event.seq, eventAt, String(event.type ?? 'event'), nodeId, code, causeId, dataCause, payload);
      if (idemp !== null) {
        db.prepare('INSERT INTO idempotency_keys(key, commit_id, revision, first_seq, size, node_ids) VALUES(?, ?, ?, ?, ?, ?)')
          .run(idemp.key, idemp.commitId, idemp.revision, event.seq, idemp.size, JSON.stringify(idemp.nodeIds));
      }
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch (fault) { reportFault('event-store.append:419', fault); /* no transaction left */ }
      if (String(error?.message ?? '').includes('UNIQUE')) {
        let seqExists = false;
        try {
          seqExists = db.prepare('SELECT 1 FROM events WHERE seq = ?').get(event.seq) !== undefined;
        } catch (fault) {
          reportFault('event-store.append:424', fault);
          seqExists = false;
        }
        if (seqExists) {
          throw storeError('event_seq_conflict', `event #${event.seq} already exists in ${projectId}`);
        }
      }
      throw error;
    }
    return event;
  }

  function deleteEvent(projectId, seq) {
    if (!Number.isSafeInteger(seq) || seq < 1) return false;
    const db = dbFor(projectId);
    if (!db) return false;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM idempotency_keys WHERE first_seq <= ? AND (first_seq + size - 1) >= ?').run(seq, seq);
      const result = db.prepare('DELETE FROM events WHERE seq = ?').run(seq);
      db.exec('COMMIT');
      return (result?.changes ?? 0) > 0;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch (fault) { reportFault('event-store.deleteEvent:447', fault); /* no transaction left */ }
      throw error;
    }
  }

  /**
   * Direct O(1) lookup for a confirmed commit recorded with `idempotencyKey`.
   * Opens existing DBs only (never creates a DB or touches legacy files) and
   * returns a reconstructed commit result ONLY when the full contiguous block
   * lies within `maxSeq` (the project's confirmed watermark).
   */
  function findIdempotency(projectId, key, { maxSeq = null } = {}) {
    if (typeof key !== 'string' || key.length === 0) return null;
    const db = dbFor(projectId);
    if (!db) return null;
    const row = db.prepare('SELECT key, commit_id, revision, first_seq, size, node_ids FROM idempotency_keys WHERE key = ?').get(key);
    if (!row) return null;
    const firstSeq = Number(row.first_seq);
    const size = Number(row.size);
    const revision = Number(row.revision);
    if (!Number.isSafeInteger(firstSeq) || firstSeq < 1 || !Number.isSafeInteger(size) || size < 1 || !Number.isSafeInteger(revision) || revision < 0) {
      return null;
    }
    const lastSeq = firstSeq + size - 1;
    if (Number.isFinite(maxSeq) && lastSeq > Math.trunc(maxSeq)) return null;
    const eventRows = db.prepare('SELECT seq, payload FROM events WHERE seq >= ? AND seq <= ? ORDER BY seq ASC').all(firstSeq, lastSeq);
    if (eventRows.length !== size) return null;
    const events = rowsToEvents(eventRows);
    for (let index = 0; index < size; index += 1) {
      const ev = events[index];
      if (
        ev?.seq !== firstSeq + index
        || ev?.commit?.id !== row.commit_id
        || ev?.commit?.size !== size
        || ev?.commit?.index !== index
        || ev?.revision !== revision
      ) {
        return null;
      }
    }
    let nodeIds = [];
    try {
      const parsed = JSON.parse(row.node_ids);
      if (Array.isArray(parsed)) nodeIds = parsed.filter((id) => typeof id === 'string' && id.length > 0);
    } catch (fault) {
      reportFault('event-store.findIdempotency:491', fault);
      nodeIds = [];
    }
    return {
      ok: true,
      commitId: row.commit_id,
      revision,
      events,
      nodeIds,
    };
  }

  /** Events with `after < seq <= to`, ascending. `limit` bounds the page. */
  function read(projectId, { after = 0, to = Number.MAX_SAFE_INTEGER, limit = Number.MAX_SAFE_INTEGER } = {}) {
    const maxRows = normalizeLimit(limit);
    if (maxRows === 0) return [];
    const upper = Number.isFinite(to) ? Math.trunc(to) : Number.MAX_SAFE_INTEGER;
    const lower = Number.isFinite(after) ? Math.trunc(after) : 0;
    if (upper <= lower) return [];
    const db = dbFor(projectId);
    if (!db) return [];
    const rows = db.prepare('SELECT seq, payload FROM events WHERE seq > ? AND seq <= ? ORDER BY seq ASC LIMIT ?')
      .all(lower, upper, maxRows);
    return rowsToEvents(rows);
  }

  /** Newest-first tail (used by "recent N" surfaces). */
  function tail(projectId, limit = 20) {
    const maxRows = normalizeLimit(limit, 20);
    if (maxRows === 0) return [];
    const db = dbFor(projectId);
    if (!db) return [];
    const rows = db.prepare('SELECT seq, payload FROM events ORDER BY seq DESC LIMIT ?').all(maxRows);
    return rowsToEvents(rows).reverse();
  }

  /**
   * Indexed filter query for the hot paths that used to scan the whole log
   * (observer escalation dedupe: type + time window; expert rollback: type).
   * `typePrefix` uses case-sensitive literal range bounds (`>= prefix AND < next`)
   * so SQLite uses `events_type_at` and matches JS `String.startsWith` semantics
   * (including case, `%`, `_`, `\`). `toSeq` enforces the confirmed watermark.
   */
  function query(projectId, { types = null, typePrefix = null, sinceAt = 0, nodeId = null, code = null, toSeq = null, limit = Number.MAX_SAFE_INTEGER, order = 'asc' } = {}) {
    const maxRows = normalizeLimit(limit);
    if (maxRows === 0) return [];
    const db = dbFor(projectId);
    if (!db) return [];
    const where = [];
    const params = [];
    if (Number.isFinite(toSeq)) {
      where.push('seq <= ?');
      params.push(Math.trunc(toSeq));
    }
    if (Array.isArray(types) && types.length > 0) {
      where.push(`type IN (${types.map(() => '?').join(', ')})`);
      params.push(...types);
    }
    if (typeof typePrefix === 'string' && typePrefix.length > 0) {
      const upper = prefixUpperBound(typePrefix);
      if (upper !== null) {
        where.push('type >= ? AND type < ?');
        params.push(typePrefix, upper);
      } else {
        where.push('type >= ?');
        params.push(typePrefix);
      }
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
    const sql = `SELECT seq, payload FROM events${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY seq ${order === 'desc' ? 'DESC' : 'ASC'} LIMIT ?`;
    params.push(maxRows);
    return rowsToEvents(db.prepare(sql).all(...params));
  }

  /**
   * Exact cause lookup for explain_node's "outside the window" fallback: the
   * event whose `causeId` (or `data.causeId`) is `id`. Indexed; never a scan.
   * Optional `maxSeq` prevents exposing unconfirmed crash-tail events.
   */
  function findByCause(projectId, id, { maxSeq = null } = {}) {
    if (typeof id !== 'string' || id.length === 0) return null;
    const db = dbFor(projectId);
    if (!db) return null;
    const hasBound = Number.isFinite(maxSeq);
    const bound = hasBound ? Math.trunc(maxSeq) : null;
    const row = hasBound
      ? (db.prepare('SELECT seq, payload FROM events WHERE cause_id = ? AND seq <= ? ORDER BY seq ASC LIMIT 1').get(id, bound)
        ?? db.prepare('SELECT seq, payload FROM events WHERE data_cause = ? AND seq <= ? ORDER BY seq ASC LIMIT 1').get(id, bound))
      : (db.prepare('SELECT seq, payload FROM events WHERE cause_id = ? ORDER BY seq ASC LIMIT 1').get(id)
        ?? db.prepare('SELECT seq, payload FROM events WHERE data_cause = ? ORDER BY seq ASC LIMIT 1').get(id));
    if (!row) return null;
    return rowsToEvents([row])[0];
  }

  function minSeq(projectId) {
    const db = dbFor(projectId);
    if (!db) return 0;
    const row = db.prepare('SELECT MIN(seq) AS minSeq FROM events').get();
    return Number(row?.minSeq) || 0;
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
    } catch (fault) {
      reportFault('event-store.closeProject:634', fault);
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
      } catch (fault) {
        reportFault('event-store.close:657', fault);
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
    findIdempotency,
    read,
    tail,
    query,
    findByCause,
    minSeq,
    maxSeq,
    maxAt,
    count,
    stats,
    deleteProject,
    close,
  };
}
