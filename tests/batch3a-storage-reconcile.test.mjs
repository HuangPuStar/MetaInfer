import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createEventStore } from '../host/event-store.js';
import { createWal, decodeCursor, encodeCursor } from '../host/wal.js';
import { createLegacyEvents, legacyEventKey } from '../host/legacy-events.js';
import { openStore } from '../host/store.js';
import { reconcileRunningNodes, reconcileRunningRuns, sweepOverdueNodes } from '../host/reconcile.js';
import { createKernel } from '../host/kernel/instance.js';
import { createHostBudget } from '../host/dispatch/host-budget.js';
import { createHostBudgetWriter } from '../host/dispatch/host-budget-writer.js';
import { createHostAdmission } from '../host/dispatch/host-admission.js';
import { createLocalPoolBroker, createClusterBroker, createSandboxAdmissionBroker } from '../host/dispatch/brokers.js';
import { createBudgetBroker } from '../host/dispatch/budget-broker.js';
import { createRuntime } from '../host/runtime.js';
import { executionSnapshot, executionFingerprint } from '../host/execution.js';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';
import { createJsonFileDomain } from '../scripts/lib/json-file-domain.mjs';

function makeTmp(prefix = 'batch3a-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function storeConfig(root, extra = {}) {
  return {
    kernel: {
      eventArchiveRoot: path.join(root, 'archive'),
      eventStoreRoot: path.join(root, 'eventstore'),
      legacyEventsDir: path.join(root, 'legacy-events'),
      walFile: path.join(root, 'wal.sqlite'),
      ...extra,
    },
  };
}

function makeProject(id, extra = {}) {
  return {
    id,
    name: `Project ${id}`,
    revision: 0,
    counters: { eventSeq: 0 },
    config: { maxRunningNodes: 2 },
    createdAt: 1_000,
    updatedAt: 1_000,
    ...extra,
  };
}

function makeNode(id, extra = {}) {
  return {
    id,
    title: `Node ${id}`,
    status: 'planned',
    rev: 1,
    priority: { class: 'normal' },
    timestamps: { createdAt: 1_000, updatedAt: 1_000 },
    ...extra,
  };
}

function writeLegacyRecord(dir, projectId, record) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${legacyEventKey(projectId, record.seq)}.json`);
  fs.writeFileSync(file, JSON.stringify({ version: 1, record }));
  return file;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function indexColumnList(db, name) {
  return db.prepare(`PRAGMA index_info(${name})`).all()
    .sort((a, b) => a.seqno - b.seqno)
    .map((row) => row.name);
}

// ============================================================================
// 1. EventStore: busy_timeout, schema repair, backfill, typePrefix index, LRU
// ============================================================================

test('1a. EventStore repairs single missing column, wrong-column same-named indexes, backfills string causes preserving payload, and stays idempotent across two connections', (t) => {
  const root = makeTmp('b3a-es-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Build 3 legacy DB variants: missing cause_id only, missing data_cause only, and both missing + wrong indexes.
  const variants = [
    {
      pid: 'miss_cause',
      ddl: `CREATE TABLE events (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, type TEXT NOT NULL, node_id TEXT, code TEXT, data_cause TEXT, payload TEXT NOT NULL);
            CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE INDEX events_type_at ON events(at);`,
    },
    {
      pid: 'miss_data_cause',
      ddl: `CREATE TABLE events (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, type TEXT NOT NULL, node_id TEXT, code TEXT, cause_id TEXT, payload TEXT NOT NULL);
            CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE INDEX events_cause ON events(node_id);`,
    },
    {
      pid: 'miss_both',
      ddl: `CREATE TABLE events (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, type TEXT NOT NULL, node_id TEXT, code TEXT, payload TEXT NOT NULL);
            CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE INDEX events_type_at ON events(type, at) WHERE code IS NOT NULL;
            CREATE INDEX events_data_cause ON events(seq);`,
    },
  ];

  const rawPayload1 = JSON.stringify({ seq: 1, at: 1001, type: 'node/created', causeId: 'cause-top', data: { causeId: 'cause-nested', extra: 1 } });
  const rawPayload2 = JSON.stringify({ seq: 2, at: 1002, type: 'node/updated', causeId: 42, data: { causeId: { obj: true } } });

  for (const variant of variants) {
    const db = new DatabaseSync(path.join(root, `${variant.pid}.sqlite`));
    db.exec(variant.ddl);
    db.prepare('INSERT INTO events(seq, at, type, node_id, code, payload) VALUES(?, ?, ?, ?, ?, ?)').run(1, 1001, 'node/created', 'n1', null, rawPayload1);
    db.prepare('INSERT INTO events(seq, at, type, node_id, code, payload) VALUES(?, ?, ?, ?, ?, ?)').run(2, 1002, 'node/updated', 'n1', null, rawPayload2);
    db.close();
  }

  const es1 = createEventStore({ root });
  const es2 = createEventStore({ root });
  t.after(() => {
    es1.close();
    es2.close();
  });

  for (const { pid } of variants) {
    // Open via store 1, then immediately open via independent connection store 2 (idempotent).
    assert.equal(es1.findByCause(pid, 'cause-top')?.seq, 1);
    assert.equal(es1.findByCause(pid, 'cause-nested')?.seq, 1);
    assert.equal(es1.findByCause(pid, '42'), null, 'non-string causeId must not be coerced to string');
    assert.equal(es2.findByCause(pid, 'cause-top')?.seq, 1);
    assert.equal(es2.findByCause(pid, 'cause-nested')?.seq, 1);

    const inspect = new DatabaseSync(path.join(root, `${pid}.sqlite`));
    try {
      const cols = inspect.prepare('PRAGMA table_info(events)').all().map((r) => r.name);
      assert.ok(cols.includes('cause_id'));
      assert.ok(cols.includes('data_cause'));
      assert.deepEqual(indexColumnList(inspect, 'events_type_at'), ['type', 'at']);
      const typeAtMeta = inspect.prepare('PRAGMA index_list(events)').all().find((r) => r.name === 'events_type_at');
      assert.equal(typeAtMeta.partial, 0, 'partial events_type_at must be rebuilt as full index');
      assert.equal(typeAtMeta.unique, 0);
      assert.deepEqual(indexColumnList(inspect, 'events_node'), ['node_id', 'seq']);
      assert.deepEqual(indexColumnList(inspect, 'events_cause'), ['cause_id']);
      assert.deepEqual(indexColumnList(inspect, 'events_data_cause'), ['data_cause']);
      assert.equal(inspect.prepare('SELECT value FROM meta WHERE key = ?').get('cause_backfill_v1')?.value, '1');

      // Raw payload must be untouched byte-for-byte.
      const rows = inspect.prepare('SELECT seq, cause_id, data_cause, payload FROM events ORDER BY seq ASC').all();
      assert.equal(rows[0].cause_id, 'cause-top');
      assert.equal(rows[0].data_cause, 'cause-nested');
      assert.equal(rows[0].payload, rawPayload1);
      assert.equal(rows[1].cause_id, null);
      assert.equal(rows[1].data_cause, null);
      assert.equal(rows[1].payload, rawPayload2);
    } finally {
      inspect.close();
    }
  }
});

test('1b. EventStore and WAL set busy_timeout before WAL/migration (real lock contention succeeds) and close handle on open failure', async (t) => {
  const root = makeTmp('b3a-es-busy-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  async function holdWriteLockBriefly(dbPath, holdMs = 200) {
    const script = `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      db.exec('BEGIN IMMEDIATE');
      process.stdout.write('LOCKED\\n');
      setTimeout(() => {
        db.exec('COMMIT');
        db.close();
      }, Number(process.argv[2]));
    `;
    const child = spawn(process.execPath, ['-e', script, dbPath, String(holdMs)], { stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise((resolve, reject) => {
      let buf = '';
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString();
        if (buf.includes('LOCKED')) resolve();
      });
      child.once('error', reject);
      child.once('exit', (code) => {
        if (!buf.includes('LOCKED')) reject(new Error(`lock holder exited early with ${code}`));
      });
    });
    const done = new Promise((resolve, reject) => {
      child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`lock holder exited ${code}`))));
    });
    return { done };
  }

  // Prepare rollback-journal (non-WAL) EventStore & WAL files so PRAGMA journal_mode=WAL + migration
  // MUST wait on busy_timeout while the child process holds BEGIN IMMEDIATE.
  const esPath = path.join(root, 'contend.sqlite');
  const seedEs = new DatabaseSync(esPath);
  seedEs.exec(`
    CREATE TABLE events (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, type TEXT NOT NULL, node_id TEXT, code TEXT, payload TEXT NOT NULL);
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  seedEs.close();

  const esHolder = await holdWriteLockBriefly(esPath, 180);
  const es = createEventStore({ root });
  t.after(() => es.close());
  // Opening & migrating while another process ALREADY holds BEGIN IMMEDIATE succeeds ONLY because busy_timeout is set first!
  es.append('contend', { seq: 1, at: 100, type: 'node/created' });
  await esHolder.done;
  assert.equal(es.maxSeq('contend'), 1);

  const walPath = path.join(root, 'contend-wal.sqlite');
  const seedWal = new DatabaseSync(walPath);
  seedWal.exec(`
    CREATE TABLE wal (seq INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, node_id TEXT, kind TEXT NOT NULL, at INTEGER NOT NULL, actor TEXT, revision INTEGER, payload TEXT);
    CREATE TABLE wal_meta (key TEXT PRIMARY KEY, value TEXT);
  `);
  seedWal.close();

  const walHolder = await holdWriteLockBriefly(walPath, 180);
  const wal = createWal({ file: walPath });
  t.after(() => wal.close());
  await walHolder.done;
  assert.equal(wal.append({ projectId: 'p1', nodeId: 'n1', kind: 'node.created' }).projectSeq, 1);

  // Verify WAL mode is active and a second independent connection can open & read/write cleanly.
  const es2 = createEventStore({ root });
  t.after(() => es2.close());
  assert.equal(es2.maxSeq('contend'), 1);
  es2.append('contend', { seq: 2, at: 200, type: 'node/updated' });
  assert.equal(es.maxSeq('contend'), 2);

  const inspect = new DatabaseSync(esPath);
  try {
    assert.equal(inspect.prepare('PRAGMA journal_mode').get().journal_mode.toLowerCase(), 'wal');
  } finally {
    inspect.close();
  }

  // Corrupt DB file: open must throw cleanly and leave the store usable for other projects.
  fs.writeFileSync(path.join(root, 'corrupt.sqlite'), 'not a sqlite file at all');
  assert.throws(() => es.maxSeq('corrupt'));
  assert.equal(es.maxSeq('contend'), 2);
});

test('1c. EventStore typePrefix uses indexed range scan on events_type_at and matches JS startsWith semantics across case, wildcards, backslash, and Unicode', async (t) => {
  const root = makeTmp('b3a-es-prefix-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const cfg = storeConfig(root);
  // Seed legacy events (seq 1..4) and SQLite events (seq 5..12) with tricky prefixes.
  const legacyTypes = [
    'node/created',
    'Node/created',
    'a%b_c\\d/match',
    'aXbYc\\d/nope',
  ];
  legacyTypes.forEach((type, idx) => {
    writeLegacyRecord(cfg.kernel.legacyEventsDir, 'p1', {
      seq: idx + 1,
      projectId: 'p1',
      at: 100 + idx,
      type,
      causeId: `leg-${idx + 1}`,
    });
  });

  const domain = memoryDomain();
  const store = await openStore(storeContext(domain, cfg));
  t.after(() => store.close());
  const project = makeProject('p1', { counters: { eventSeq: 4 } });
  await store.saveProject(project);

  const sqliteTypes = [
    'node/started',
    'Node/started',
    'a%b_c\\d/sqlite',
    'aXbYc\\d/sqlite',
    '前缀/α',
    '前缀/β',
    '前缀_other/γ',
    '🚀/launch',
  ];
  for (const type of sqliteTypes) {
    await store.appendEvent(project, type, { data: { type } });
  }
  await store.saveProject(project);

  // Verify SQLite query planner uses events_type_at index for the literal range scan.
  const db = new DatabaseSync(path.join(cfg.kernel.eventStoreRoot, 'p1.sqlite'));
  try {
    const plan = db.prepare('EXPLAIN QUERY PLAN SELECT payload FROM events WHERE seq <= ? AND type >= ? AND type < ? ORDER BY seq ASC LIMIT ?')
      .all(12, 'node/', 'node0', 50);
    const details = plan.map((row) => String(row.detail)).join(' | ');
    assert.match(details, /USING INDEX events_type_at/i, `expected events_type_at index scan, got: ${details}`);
  } finally {
    db.close();
  }

  // Compare store.queryEvents(includeLegacy: true) against JS String.startsWith on every tricky prefix.
  const all = store.listEvents('p1', 0);
  for (const prefix of ['node/', 'Node/', 'a%b_c\\d/', '前缀/', '🚀/']) {
    const expected = all.filter((e) => e.type.startsWith(prefix)).map((e) => e.seq);
    const actual = store.queryEvents('p1', { typePrefix: prefix, includeLegacy: true }).map((e) => e.seq);
    assert.deepEqual(actual, expected, `mismatch for prefix ${JSON.stringify(prefix)}`);
    assert.ok(actual.length > 0, `expected non-empty matches for ${prefix}`);
  }
});

test('1d. EventStore LRU eviction uses real recency order and limit <= 0 returns empty', (t) => {
  const root = makeTmp('b3a-es-lru-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const es = createEventStore({ root, maxOpen: 2 });
  t.after(() => es.close());

  es.append('pa', { seq: 1, at: 10, type: 't/a' });
  es.append('pb', { seq: 1, at: 20, type: 't/b' });
  // Touch pa so pb becomes least-recently-used.
  assert.equal(es.maxSeq('pa'), 1);
  es.append('pc', { seq: 1, at: 30, type: 't/c' });

  // All projects remain readable cleanly after eviction and reopening.
  assert.equal(es.maxSeq('pa'), 1);
  assert.equal(es.maxSeq('pc'), 1);
  assert.equal(es.maxSeq('pb'), 1);

  assert.deepEqual(es.read('pa', { limit: 0 }), []);
  assert.deepEqual(es.read('pa', { limit: -5 }), []);
  assert.deepEqual(es.tail('pa', 0), []);
  assert.deepEqual(es.query('pa', { limit: 0 }), []);
});

// ============================================================================
// 2. Migration boundary read + write & confirmed watermark enforcement
// ============================================================================

test('2a. Non-empty EventStore with missing legacy markers infers MIN(seq)-1 (not newSeq-1) and never throws bogus conflict when legacy_confirm_at remains', (t) => {
  const root = makeTmp('b3a-boundary-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Case 1: non-empty DB with seq 3, 4 and BOTH legacy meta markers deleted.
  const db1 = new DatabaseSync(path.join(root, 'both_missing.sqlite'));
  db1.exec(`
    CREATE TABLE events (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, type TEXT NOT NULL, node_id TEXT, code TEXT, cause_id TEXT, data_cause TEXT, payload TEXT NOT NULL);
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  db1.prepare('INSERT INTO events(seq, at, type, payload) VALUES(?, ?, ?, ?)').run(3, 3000, 'e/3', JSON.stringify({ seq: 3, at: 3000, type: 'e/3' }));
  db1.prepare('INSERT INTO events(seq, at, type, payload) VALUES(?, ?, ?, ?)').run(4, 4000, 'e/4', JSON.stringify({ seq: 4, at: 4000, type: 'e/4' }));
  db1.close();

  const es = createEventStore({ root });
  t.after(() => es.close());

  es.append('both_missing', { seq: 5, at: 5000, type: 'e/5' });
  assert.equal(es.legacyConfirm('both_missing'), 2, 'must infer MIN(seq)-1 = 2, NOT 4');
  assert.equal(es.legacyConfirmAt('both_missing'), 3000);

  // Case 2: already-open non-empty DB has ONLY legacy_confirm_seq removed while legacy_confirm_at stays.
  es.append('one_missing', { seq: 3, at: 3100, type: 'e/3' });
  es.append('one_missing', { seq: 4, at: 4100, type: 'e/4' });
  const ext = new DatabaseSync(es.fileFor('one_missing'));
  try {
    ext.prepare('DELETE FROM meta WHERE key = ?').run('legacy_confirm_seq');
  } finally {
    ext.close();
  }
  assert.equal(es.legacyConfirm('one_missing'), null);
  assert.equal(es.legacyConfirmAt('one_missing'), 3100);
  // Appending seq 5 must NOT throw event_seq_conflict on legacy_confirm_at!
  es.append('one_missing', { seq: 5, at: 5100, type: 'e/5' });
  assert.equal(es.legacyConfirm('one_missing'), 2);
  assert.equal(es.legacyConfirmAt('one_missing'), 3100);

  // Case 3: empty DB first append sets seq - 1, and duplicate seq DOES throw event_seq_conflict.
  es.append('fresh', { seq: 11, at: 1100, type: 'e/11' });
  assert.equal(es.legacyConfirm('fresh'), 10);
  assert.throws(
    () => es.append('fresh', { seq: 11, at: 1101, type: 'e/11-dup' }),
    (err) => err?.code === 'event_seq_conflict',
  );
});

test('2b. All external event reads enforce confirmed watermark while readEventsAfter still exposes physical crash tail; findEventByCause searches archived segments even without raw legacy dir', async (t) => {
  const root = makeTmp('b3a-watermark-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const cfg = storeConfig(root, { eventArchiveSegment: 2 });
  // Write legacy seq 1..2 and archive them into a segment, then delete legacy dir completely.
  writeLegacyRecord(cfg.kernel.legacyEventsDir, 'p1', { seq: 1, projectId: 'p1', at: 101, type: 'seg/one', causeId: 'cause-seg-1' });
  writeLegacyRecord(cfg.kernel.legacyEventsDir, 'p1', { seq: 2, projectId: 'p1', at: 102, type: 'seg/two', causeId: 'cause-seg-2' });

  const domain = memoryDomain();
  const store = await openStore(storeContext(domain, cfg));
  t.after(() => store.close());

  const project = makeProject('p1', { counters: { eventSeq: 2 } });
  await store.saveProject(project);
  const arch = await store.archiveEvents('p1');
  assert.equal(arch.archived, 2);
  // Remove raw legacy directory completely so legacyEvents.enabled() === false.
  fs.rmSync(cfg.kernel.legacyEventsDir, { recursive: true, force: true });
  assert.equal(store.legacyEventsEnabled(), false);

  // Append seq 3, 4 (confirmed) and seq 5, 6 (unconfirmed crash tail: not saved to project.counters.eventSeq).
  await store.appendEvent(project, 'sql/three', { causeId: 'cause-3' });
  await store.appendEvent(project, 'sql/four', { causeId: 'cause-4' });
  await store.saveProject(structuredClone(project)); // confirmed total = 4
  await store.appendEvent(project, 'sql/unconfirmed-5', { causeId: 'cause-unconfirmed-5' });
  await store.appendEvent(project, 'sql/unconfirmed-6', { causeId: 'cause-unconfirmed-6' });
  // Do NOT saveProject: stored counters.eventSeq stays 4!
  assert.equal(store.getProject('p1').counters.eventSeq, 4);

  assert.deepEqual(store.listEvents('p1', 0).map((e) => e.seq), [1, 2, 3, 4]);
  assert.deepEqual(store.recentEvents('p1', 10).map((e) => e.seq), [1, 2, 3, 4]);
  assert.deepEqual(store.readConfirmedEvents('p1', 0).map((e) => e.seq), [1, 2, 3, 4]);
  assert.deepEqual(store.pageEvents('p1', { after: 0, limit: 10 }).events.map((e) => e.seq), [1, 2, 3, 4]);
  assert.deepEqual(store.queryEvents('p1', { typePrefix: 'sql/', includeLegacy: true }).map((e) => e.seq), [3, 4]);
  assert.equal(store.findEventByCause('p1', 'cause-unconfirmed-5'), null);
  assert.equal(store.findEventByCause('p1', 'cause-4')?.seq, 4);

  // Archived segment cause must STILL be found even though raw legacy directory is gone!
  assert.equal(store.findEventByCause('p1', 'cause-seg-1')?.seq, 1);

  // Crash recovery readEventsAfter MUST still see the unconfirmed physical tail [5, 6].
  assert.deepEqual(store.readEventsAfter('p1', 4).map((e) => e.seq), [5, 6]);
});

// ============================================================================
// 3. pageEvents legacy gaps / SQLite tail holes & legacy-events validation
// ============================================================================

test('3a. pageEvents handles legacy gaps without jumping into SQLite and terminates cleanly on SQLite tail holes', async (t) => {
  const root = makeTmp('b3a-page-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const cfg = storeConfig(root);
  // Legacy has [1, _, 3, 4, 5] (seq 2 is missing); SQLite has [6].
  for (const seq of [1, 3, 4, 5]) {
    writeLegacyRecord(cfg.kernel.legacyEventsDir, 'gap', { seq, projectId: 'gap', at: 100 + seq, type: 'leg/ev' });
  }
  const domain = memoryDomain();
  const store = await openStore(storeContext(domain, cfg));
  t.after(() => store.close());

  const pGap = makeProject('gap', { counters: { eventSeq: 5 } });
  await store.saveProject(pGap);
  await store.appendEvent(pGap, 'sql/ev'); // seq 6
  await store.saveProject(pGap);

  const p1 = store.pageEvents('gap', { after: 0, limit: 2 });
  assert.deepEqual(p1.events.map((e) => e.seq), [1]);
  assert.equal(p1.nextSeq, 2);
  assert.equal(p1.hasMore, true);

  const p2 = store.pageEvents('gap', { after: p1.nextSeq, limit: 2 });
  assert.deepEqual(p2.events.map((e) => e.seq), [3, 4]);
  assert.equal(p2.nextSeq, 4);
  assert.equal(p2.hasMore, true);

  const p3 = store.pageEvents('gap', { after: p2.nextSeq, limit: 2 });
  assert.deepEqual(p3.events.map((e) => e.seq), [5, 6]);
  assert.equal(p3.nextSeq, null);
  assert.equal(p3.hasMore, false);

  const allWalked = [...p1.events, ...p2.events, ...p3.events].map((e) => e.seq);
  assert.deepEqual(allWalked, [1, 3, 4, 5, 6]);

  // SQLite tail hole: project claims total = 10, SQLite only has [1, 2, 3].
  const pHole = makeProject('hole', { counters: { eventSeq: 0 } });
  await store.saveProject(pHole);
  await store.appendEvent(pHole, 'sql/1');
  await store.appendEvent(pHole, 'sql/2');
  await store.appendEvent(pHole, 'sql/3');
  pHole.counters.eventSeq = 10;
  await store.saveProject(pHole);

  const h1 = store.pageEvents('hole', { after: 0, limit: 2 });
  assert.deepEqual(h1.events.map((e) => e.seq), [1, 2]);
  assert.equal(h1.hasMore, true);
  assert.equal(h1.nextSeq, 2);

  const h2 = store.pageEvents('hole', { after: h1.nextSeq, limit: 2 });
  assert.deepEqual(h2.events.map((e) => e.seq), [3]);
  assert.equal(h2.hasMore, false);
  assert.equal(h2.nextSeq, null);
});

test('3b. legacy-events distinguishes ENOENT vs corrupt JSON vs hard I/O error and rejects invalid projectId/seq BEFORE any fs syscall', (t) => {
  const root = makeTmp('b3a-leg-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const leg = createLegacyEvents({ dir: root });
  writeLegacyRecord(root, 'ok_proj', { seq: 1, projectId: 'ok_proj', at: 100, type: 't/1' });
  // seq 2 missing (ENOENT)
  // seq 3 corrupt JSON
  fs.writeFileSync(path.join(root, `${legacyEventKey('ok_proj', 3)}.json`), '{bad-json');
  // seq 4 hard I/O error (directory where file expected -> EISDIR)
  fs.mkdirSync(path.join(root, `${legacyEventKey('ok_proj', 4)}.json`));

  const r12 = leg.readRange('ok_proj', 1, 2);
  assert.deepEqual(r12.events.map((e) => e.seq), [1]);
  assert.deepEqual(r12.missing, [2]);
  assert.equal(leg.readOne('ok_proj', 2), null);

  assert.throws(() => leg.readOne('ok_proj', 3), (err) => err?.code === 'legacy_event_corrupt');
  assert.throws(() => leg.readOne('ok_proj', 4), (err) => err?.code === 'legacy_event_unreadable');

  // Verify validation rejects invalid inputs BEFORE touching fs at all.
  let fsCalls = 0;
  const origStat = fs.statSync;
  const origRead = fs.readFileSync;
  const origExists = fs.existsSync;
  const origUnlink = fs.unlinkSync;
  const origReaddir = fs.readdirSync;
  fs.statSync = (...a) => { fsCalls += 1; return origStat.apply(fs, a); };
  fs.readFileSync = (...a) => { fsCalls += 1; return origRead.apply(fs, a); };
  fs.existsSync = (...a) => { fsCalls += 1; return origExists.apply(fs, a); };
  fs.unlinkSync = (...a) => { fsCalls += 1; return origUnlink.apply(fs, a); };
  fs.readdirSync = (...a) => { fsCalls += 1; return origReaddir.apply(fs, a); };
  try {
    for (const badPid of ['../escape', 'a/b', 'bad id', '', null]) {
      assert.throws(() => legacyEventKey(badPid, 1), (e) => e?.code === 'invalid_project_id');
      assert.throws(() => leg.fileFor(badPid, 1), (e) => e?.code === 'invalid_project_id');
      assert.throws(() => leg.readOne(badPid, 1), (e) => e?.code === 'invalid_project_id');
      assert.throws(() => leg.readRange(badPid, 1, 2), (e) => e?.code === 'invalid_project_id');
      assert.throws(() => leg.has(badPid, 1), (e) => e?.code === 'invalid_project_id');
      assert.throws(() => leg.deleteOne(badPid, 1), (e) => e?.code === 'invalid_project_id');
      assert.throws(() => leg.listSeqs(badPid), (e) => e?.code === 'invalid_project_id');
      assert.throws(() => leg.deleteProject(badPid), (e) => e?.code === 'invalid_project_id');
    }
    for (const badSeq of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => leg.readOne('ok_proj', badSeq), (e) => e?.code === 'invalid_seq');
      assert.throws(() => leg.has('ok_proj', badSeq), (e) => e?.code === 'invalid_seq');
      assert.throws(() => leg.deleteOne('ok_proj', badSeq), (e) => e?.code === 'invalid_seq');
    }
    assert.throws(() => leg.readRange('ok_proj', 1.5, 2), (e) => e?.code === 'invalid_seq_range');
    assert.throws(() => leg.readRange('ok_proj', 0, 2), (e) => e?.code === 'invalid_seq');
    assert.equal(fsCalls, 0, 'invalid projectId/seq must fail BEFORE any fs syscall');
  } finally {
    fs.statSync = origStat;
    fs.readFileSync = origRead;
    fs.existsSync = origExists;
    fs.unlinkSync = origUnlink;
    fs.readdirSync = origReaddir;
  }
});

// ============================================================================
// 4. WAL: pure-legacy & mixed migration, atomicity, pre-mutation seed, deleteProject
// ============================================================================

test('4a. WAL upgrades pure-legacy and mixed DBs without renumbering published project_seq or rolling back pseq, preserving global seq and complete asc/desc pagination', (t) => {
  const root = makeTmp('b3a-wal-mig-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 1) Pure legacy WAL (no project_seq column + wrong-column index).
  const legacyFile = path.join(root, 'legacy.sqlite');
  const dbLeg = new DatabaseSync(legacyFile);
  dbLeg.exec(`
    CREATE TABLE wal (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL,
      node_id TEXT,
      kind TEXT NOT NULL,
      at INTEGER NOT NULL,
      actor TEXT,
      revision INTEGER,
      payload TEXT
    );
    CREATE TABLE wal_meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE INDEX wal_project_node ON wal(node_id);
  `);
  dbLeg.prepare('INSERT INTO wal(project_id, node_id, kind, at) VALUES(?, ?, ?, ?)').run('pa', 'n1', 'node.created', 100);
  dbLeg.prepare('INSERT INTO wal(project_id, node_id, kind, at) VALUES(?, ?, ?, ?)').run('pb', 'm1', 'node.created', 101);
  dbLeg.prepare('INSERT INTO wal(project_id, node_id, kind, at) VALUES(?, ?, ?, ?)').run('pa', 'n2', 'node.created', 102);
  dbLeg.close();

  const wLeg = createWal({ file: legacyFile });
  const wLeg2 = createWal({ file: legacyFile });
  t.after(() => { wLeg.close(); wLeg2.close(); });

  assert.deepEqual(wLeg.query({ projectId: 'pa' }).entries.map((e) => [e.seq, e.projectSeq]), [[1, 1], [3, 2]]);
  assert.deepEqual(wLeg2.query({ projectId: 'pb' }).entries.map((e) => [e.seq, e.projectSeq]), [[2, 1]]);
  assert.equal(wLeg.append({ projectId: 'pa', nodeId: 'n3', kind: 'node.created' }).projectSeq, 3);

  const inspectLeg = new DatabaseSync(legacyFile);
  try {
    assert.deepEqual(indexColumnList(inspectLeg, 'wal_project_seq'), ['project_id', 'project_seq']);
    assert.deepEqual(indexColumnList(inspectLeg, 'wal_project_global'), ['project_id', 'seq']);
    assert.deepEqual(indexColumnList(inspectLeg, 'wal_project_node'), ['project_id', 'node_id', 'seq']);
  } finally {
    inspectLeg.close();
  }

  // 2) Mixed WAL: [1, 0, 2] with persisted pseq = 12 (plus sibling project p2).
  const mixedFile = path.join(root, 'mixed.sqlite');
  const dbMix = new DatabaseSync(mixedFile);
  dbMix.exec(`
    CREATE TABLE wal (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      project_seq INTEGER NOT NULL DEFAULT 0,
      project_id TEXT NOT NULL,
      node_id TEXT,
      kind TEXT NOT NULL,
      at INTEGER NOT NULL,
      actor TEXT,
      revision INTEGER,
      payload TEXT
    );
    CREATE TABLE wal_meta (key TEXT PRIMARY KEY, value TEXT);
  `);
  dbMix.prepare('INSERT INTO wal(seq, project_seq, project_id, node_id, kind, at) VALUES(?, ?, ?, ?, ?, ?)').run(10, 1, 'p1', 'n1', 'node.created', 100);
  dbMix.prepare('INSERT INTO wal(seq, project_seq, project_id, node_id, kind, at) VALUES(?, ?, ?, ?, ?, ?)').run(11, 0, 'p1', 'n2', 'node.created', 101);
  dbMix.prepare('INSERT INTO wal(seq, project_seq, project_id, node_id, kind, at) VALUES(?, ?, ?, ?, ?, ?)').run(12, 2, 'p1', 'n3', 'node.created', 102);
  dbMix.prepare('INSERT INTO wal(seq, project_seq, project_id, node_id, kind, at) VALUES(?, ?, ?, ?, ?, ?)').run(13, 1, 'p2', 'x1', 'node.created', 103);
  dbMix.prepare('INSERT INTO wal_meta(key, value) VALUES(?, ?)').run('pseq:p1', '12');
  dbMix.prepare('INSERT INTO wal_meta(key, value) VALUES(?, ?)').run('pseq:p2', '1');
  dbMix.close();

  const wMix = createWal({ file: mixedFile });
  t.after(() => wMix.close());

  // Verify global seq history on disk is 100% preserved, published [1, 2] untouched, unnumbered assigned 13.
  const inspectMix = new DatabaseSync(mixedFile);
  try {
    const rawP1 = inspectMix.prepare('SELECT seq, project_seq, node_id FROM wal WHERE project_id = ? ORDER BY seq ASC').all('p1');
    assert.deepEqual(rawP1.map((r) => [r.seq, r.project_seq, r.node_id]), [
      [10, 1, 'n1'],
      [11, 13, 'n2'],
      [12, 2, 'n3'],
    ]);
    assert.equal(inspectMix.prepare('SELECT value FROM wal_meta WHERE key = ?').get('pseq:p1')?.value, '13');
  } finally {
    inspectMix.close();
  }

  // Next append continues monotonically at 14 (global seq 14).
  const appended = wMix.append({ projectId: 'p1', nodeId: 'n4', kind: 'node.created' });
  assert.equal(appended.projectSeq, 14);
  assert.equal(appended.seq, 14);

  // Ascending pagination (limit 2) visits ALL 4 rows without skips/duplicates.
  const asc1 = wMix.query({ projectId: 'p1', order: 'asc', limit: 2 });
  assert.deepEqual(asc1.entries.map((e) => [e.seq, e.projectSeq]), [[10, 1], [12, 2]]);
  assert.equal(asc1.hasMore, true);
  const asc2 = wMix.query({ projectId: 'p1', order: 'asc', limit: 2, cursor: asc1.nextCursor });
  assert.deepEqual(asc2.entries.map((e) => [e.seq, e.projectSeq]), [[11, 13], [14, 14]]);
  assert.equal(asc2.hasMore, false);

  // Descending pagination (limit 2) visits ALL 4 rows in exact reverse project_seq order.
  const desc1 = wMix.query({ projectId: 'p1', order: 'desc', limit: 2 });
  assert.deepEqual(desc1.entries.map((e) => [e.seq, e.projectSeq]), [[14, 14], [11, 13]]);
  assert.equal(desc1.hasMore, true);
  const desc2 = wMix.query({ projectId: 'p1', order: 'desc', limit: 2, cursor: desc1.nextCursor });
  assert.deepEqual(desc2.entries.map((e) => [e.seq, e.projectSeq]), [[12, 2], [10, 1]]);
  assert.equal(desc2.hasMore, false);
});

test('4b. WAL append, appendMany, ensureBackfill atomicity and pre-mutation store seeding + targeted deleteProject', async (t) => {
  const root = makeTmp('b3a-wal-tx-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const walFile = path.join(root, 'tx.sqlite');
  const wal = createWal({ file: walFile });
  t.after(() => wal.close());

  const circular = {};
  circular.self = circular;

  // Circular payload fails BEFORE touching pseq.
  assert.throws(() => wal.append({ projectId: 'p1', nodeId: 'n1', kind: 'node.created', payload: circular }));
  assert.equal(wal.count('p1'), 0);
  assert.equal(wal.append({ projectId: 'p1', nodeId: 'n1', kind: 'node.created', payload: { ok: true } }).projectSeq, 1);

  // appendMany rolls back entire batch & counter on mid-batch error.
  assert.throws(() => wal.appendMany([
    { projectId: 'p1', nodeId: 'n2', kind: 'node.created', payload: { ok: true } },
    { projectId: 'p1', nodeId: 'n3', kind: 'node.created', payload: circular },
  ]));
  assert.equal(wal.count('p1'), 1);
  assert.equal(wal.append({ projectId: 'p1', nodeId: 'n2', kind: 'node.created', payload: { ok: true } }).projectSeq, 2);

  // ensureBackfill is single-tx atomic: throwing getter rolls back earlier snapshot rows & backfill marker.
  const badNode = { id: 'bad', get title() { throw new Error('boom'); } };
  assert.throws(() => wal.ensureBackfill('pbf', [{ id: 'ok1', status: 'planned' }, badNode]));
  assert.equal(wal.count('pbf'), 0);
  const seeded = wal.ensureBackfill('pbf', [{ id: 'ok1', status: 'planned' }, { id: 'ok2', status: 'completed' }]);
  assert.equal(seeded.seeded, 2);
  assert.equal(wal.count('pbf'), 2);
  assert.equal(wal.ensureBackfill('pbf', [{ id: 'ok3', status: 'planned' }]).seeded, 0);

  // Pre-mutation seeding in openStore: pre-existing projects receive saveNode / deleteNode BEFORE any walQuery.
  const cfg = storeConfig(root, { walFile: path.join(root, 'store-wal.sqlite') });
  const domain = memoryDomain();
  await domain.table('projects').put('p1', makeProject('p1'));
  await domain.table('projects').put('p10', makeProject('p10'));
  await domain.table('projects').put('pDelFirst', makeProject('pDelFirst'));
  await domain.table('nodes').put('p1__n1', makeNode('n1', { status: 'completed' }));
  await domain.table('nodes').put('p1__n2', makeNode('n2', { status: 'planned' }));
  await domain.table('nodes').put('p10__x1', makeNode('x1', { status: 'planned' }));
  await domain.table('nodes').put('pDelFirst__d1', makeNode('d1', { status: 'completed' }));
  await domain.table('nodes').put('pDelFirst__d2', makeNode('d2', { status: 'planned' }));

  const store = await openStore(storeContext(domain, cfg));
  t.after(() => store.close());

  // First operation on p1 is saveNode, and first operation on pDelFirst is deleteNode (WITHOUT any prior walQuery!).
  await store.saveNode('p1', makeNode('n3', { status: 'planned' }));
  await store.saveNode('p10', makeNode('x2', { status: 'planned' }));
  await store.deleteNode('pDelFirst', 'd1');

  const q1 = store.walQuery({ projectId: 'p1' });
  assert.deepEqual(q1.entries.map((e) => `${e.kind}:${e.nodeId}`), [
    'node.snapshot:n1',
    'node.snapshot:n2',
    'node.created:n3',
  ]);
  const qDelFirst = store.walQuery({ projectId: 'pDelFirst' });
  assert.deepEqual(qDelFirst.entries.map((e) => `${e.kind}:${e.nodeId}`), [
    'node.snapshot:d1',
    'node.snapshot:d2',
    'node.removed:d1',
  ]);

  // deleteProject('p1') cleans ONLY p1 (NOT p10!) and allows clean recreation at projectSeq 1.
  await store.deleteProject('p1');
  assert.equal(store.walLatestSeq('p1').count, 0);
  assert.deepEqual(store.walQuery({ projectId: 'p10' }).entries.map((e) => `${e.kind}:${e.nodeId}`), [
    'node.snapshot:x1',
    'node.created:x2',
  ]);

  await store.saveProject(makeProject('p1'));
  await store.saveNode('p1', makeNode('fresh1'));
  const qRe = store.walQuery({ projectId: 'p1' });
  assert.deepEqual(qRe.entries.map((e) => [e.projectSeq, `${e.kind}:${e.nodeId}`]), [
    [1, 'node.created:fresh1'],
  ]);
});

// ============================================================================
// 5. Store: guardWrite sync throw, write interleaving/rollback, changesSince, ALS lock
// ============================================================================

test('5a. Store preserves sync guardWrite & read visibility, publishes WAL/changes post-persist, handles controlled Promise interleavings & async rejection rollbacks', async (t) => {
  const root = makeTmp('b3a-store-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const cfg = storeConfig(root);
  const rawDomain = memoryDomain();

  // Wrap tables so tests can hold or reject specific async puts/deletes deterministically.
  const hooks = {
    nodePut: null,
    nodeDelete: null,
    runPut: null,
    cyclePut: null,
  };
  const wrappedDomain = {
    ...rawDomain,
    table(name) {
      const tbl = rawDomain.table(name);
      if (name === 'nodes') {
        return {
          ...tbl,
          put(key, value) {
            if (hooks.nodePut) return hooks.nodePut(key, value, () => tbl.put(key, value));
            return tbl.put(key, value);
          },
          delete(key) {
            if (hooks.nodeDelete) return hooks.nodeDelete(key, () => tbl.delete(key));
            return tbl.delete(key);
          },
        };
      }
      if (name === 'runs') {
        return {
          ...tbl,
          put(key, value) {
            if (hooks.runPut) return hooks.runPut(key, value, () => tbl.put(key, value));
            return tbl.put(key, value);
          },
        };
      }
      if (name === 'cycles') {
        return {
          ...tbl,
          put(key, value) {
            if (hooks.cyclePut) return hooks.cyclePut(key, value, () => tbl.put(key, value));
            return tbl.put(key, value);
          },
        };
      }
      return tbl;
    },
  };

  const store = await openStore(storeContext(wrappedDomain, cfg));
  t.after(() => store.close());
  await store.saveProject(makeProject('p1'));

  // 1) strictWrites='throw' throws SYNCHRONOUSLY before mutating index or WAL.
  store.setStrictWrites('throw');
  assert.throws(() => store.saveNode('p1', makeNode('blocked')), (e) => e?.code === 'unpermitted_write');
  assert.equal(store.listNodes('p1').length, 0);
  assert.equal(store.walLatestSeq('p1').count, 0);
  store.setStrictWrites('off');

  // 2) Sync visibility + WAL/changes deferred until persistence resolves.
  const d0 = deferred();
  hooks.nodePut = (key, value, next) => d0.promise.then(() => next());
  const p0 = store.saveNode('p1', makeNode('n1', { title: 'v0', rev: 1 }));
  assert.equal(store.listNodes('p1').find((n) => n.id === 'n1')?.title, 'v0', 'sync read visibility preserved');
  assert.equal(store.walLatestSeq('p1').count, 0, 'WAL must not publish before persistence resolves');
  d0.resolve();
  await p0;
  assert.equal(store.walLatestSeq('p1').count, 1);

  // 3) Same-key persistence serialization: B chains behind A BEFORE calling tables.nodes.put
  //    so A can NEVER land on disk after B; both index and backing table finish at B.
  const dA = deferred();
  const dB = deferred();
  const putOrder = [];
  hooks.nodePut = (key, value, next) => {
    putOrder.push(value.title);
    const gate = value.title === 'A' ? dA : dB;
    return gate.promise.then(() => next());
  };
  const pA = store.saveNode('p1', makeNode('n1', { title: 'A', status: 'running', rev: 2 }));
  const pB = store.saveNode('p1', makeNode('n1', { title: 'B', status: 'completed', rev: 3 }));
  assert.equal(store.listNodes('p1').find((n) => n.id === 'n1')?.title, 'B', 'sync visibility sees B immediately');
  assert.deepEqual(putOrder, ['A'], 'B must wait behind A at the persistence boundary');
  dB.resolve();
  await Promise.resolve();
  assert.deepEqual(putOrder, ['A'], 'B still waits until A finishes persisting');
  dA.resolve();
  await Promise.all([pA, pB]);
  assert.deepEqual(putOrder, ['A', 'B']);
  assert.equal(store.getNode('p1', 'n1')?.title, 'B');
  assert.equal(store.listNodes('p1').find((n) => n.id === 'n1')?.title, 'B');

  // 4) Serialized reject/resolve: C persists then D rejects -> rolls back index to C, backing table stays C!
  const dC = deferred();
  const dD = deferred();
  hooks.nodePut = (key, value, next) => {
    const gate = value.title === 'C' ? dC : dD;
    return gate.promise.then(() => next());
  };
  const pC = store.saveNode('p1', makeNode('n1', { title: 'C', status: 'running', rev: 4 }));
  const pD = store.saveNode('p1', makeNode('n1', { title: 'D-fail', status: 'failed', rev: 5 }));
  dC.resolve();
  await pC;
  dD.reject(new Error('disk_full_D'));
  await assert.rejects(pD, /disk_full_D/);
  assert.equal(store.getNode('p1', 'n1')?.title, 'C');
  assert.equal(store.listNodes('p1').find((n) => n.id === 'n1')?.title, 'C', 'rolled back to committed C');

  // 5) Rejection rollbacks for saveNode, wrapped deleteNode, saveRun, saveCycle.
  hooks.nodePut = () => Promise.reject(new Error('node_put_fail'));
  const walBeforeReject = store.walLatestSeq('p1').count;
  await assert.rejects(store.saveNode('p1', makeNode('n1', { title: 'bad-node', rev: 6 })), /node_put_fail/);
  assert.equal(store.listNodes('p1').find((n) => n.id === 'n1')?.title, 'C');
  assert.equal(store.walLatestSeq('p1').count, walBeforeReject);
  hooks.nodePut = null;

  hooks.nodeDelete = () => Promise.reject(new Error('node_del_fail'));
  await assert.rejects(store.deleteNode('p1', 'n1'), /node_del_fail/);
  assert.equal(store.listNodes('p1').find((n) => n.id === 'n1')?.title, 'C');
  assert.equal(store.walLatestSeq('p1').count, walBeforeReject);
  hooks.nodeDelete = null;

  // Delete then recreate succeeds cleanly.
  await store.deleteNode('p1', 'n1');
  assert.equal(store.listNodes('p1').find((n) => n.id === 'n1'), undefined);
  await store.saveNode('p1', makeNode('n1', { title: 'reborn', rev: 7 }));
  assert.equal(store.listNodes('p1').find((n) => n.id === 'n1')?.title, 'reborn');

  await store.saveRun('p1', { id: 'r1', status: 'running', startedAt: 100 });
  hooks.runPut = () => Promise.reject(new Error('run_put_fail'));
  await assert.rejects(store.saveRun('p1', { id: 'r1', status: 'failed', startedAt: 100 }), /run_put_fail/);
  assert.equal(store.listRuns('p1', 10).find((r) => r.id === 'r1')?.status, 'running');
  hooks.runPut = null;

  await store.saveCycle('p1', { id: 'c1', status: 'running', startedAt: 100 });
  hooks.cyclePut = () => Promise.reject(new Error('cycle_put_fail'));
  await assert.rejects(store.saveCycle('p1', { id: 'c1', status: 'completed', startedAt: 100 }), /cycle_put_fail/);
  assert.equal(store.listCycles('p1', 10).find((c) => c.id === 'c1')?.status, 'running');
  hooks.cyclePut = null;

  // 6) deleteProject drains in-flight older writes and fences queued older writes before wiping disk.
  const dAfterDel = deferred();
  const ghostPuts = [];
  hooks.nodePut = (key, value, next) => {
    ghostPuts.push(value.id);
    return dAfterDel.promise.then(() => next());
  };
  const pGhost1 = store.saveNode('p1', makeNode('ghost'));
  const pGhost2 = store.saveNode('p1', makeNode('ghost', { title: 'queued-stale' }));
  const pDel = store.deleteProject('p1');
  dAfterDel.resolve();
  await Promise.all([pGhost1, pGhost2, pDel]);
  assert.deepEqual(ghostPuts, ['ghost'], 'queued old-epoch write must skip tables.nodes.put');
  assert.equal(store.getNode('p1', 'ghost'), undefined);
  assert.equal(store.walLatestSeq('p1').count, 0);
  hooks.nodePut = null;

  // 7) store.close() rejects new writes immediately while draining previously accepted writes
  //    (including both persistence and WAL publication) BEFORE closing backend.
  await store.saveProject(makeProject('p2'));
  const dAfterClose = deferred();
  const latePuts = [];
  hooks.nodePut = (key, value, next) => {
    latePuts.push(value.title);
    return dAfterClose.promise.then(() => next());
  };
  const pClosing1 = store.saveNode('p2', makeNode('late', { title: 'in-flight' }));
  const pClosing2 = store.saveNode('p2', makeNode('late', { title: 'accepted-before-close' }));
  const pClose = store.close();
  await assert.rejects(
    store.saveNode('p2', makeNode('late', { title: 'rejected-after-close' })),
    (e) => e?.code === 'store_closed',
  );
  dAfterClose.resolve();
  await Promise.all([pClosing1, pClosing2, pClose]);
  assert.deepEqual(latePuts, ['in-flight', 'accepted-before-close'], 'previously accepted writes finish cleanly before close completes');
});

test('5b. changesSince reports journal_restarted for pre-restart revisions even after post-restart writes; ALS lock lease supports active reentrancy and revokes on exit for detached tasks', async (t) => {
  const root = makeTmp('b3a-chg-lock-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const cfg = storeConfig(root);
  const domain = memoryDomain();
  const s1 = await openStore(storeContext(domain, cfg));
  await s1.saveProject(makeProject('p1', { revision: 5 }));
  await s1.saveNode('p1', makeNode('n1', { rev: 5 }));
  await s1.close();

  const s2 = await openStore(storeContext(domain, cfg));
  t.after(() => s2.close());

  // Before any post-restart write, since=2 sees journal_restarted.
  assert.deepEqual(s2.changesSince('p1', 2), { full: true, revision: 5, reason: 'journal_restarted' });

  // Perform a post-restart write (rev 5 -> 6) so entry.changes is now NON-EMPTY.
  await s2.saveNode('p1', makeNode('n2', { rev: 6 }));
  await s2.saveProject(makeProject('p1', { revision: 6 }));

  // Old client still holding since=2 MUST STILL get journal_restarted (never a partial delta!).
  assert.deepEqual(s2.changesSince('p1', 2), { full: true, revision: 6, reason: 'journal_restarted' });
  // Client synced at restart boundary (since=5) gets exact incremental delta.
  const delta = s2.changesSince('p1', 5);
  assert.equal(delta.full, undefined);
  assert.equal(delta.unchanged, false);
  assert.deepEqual(delta.changed.map((c) => c.id), ['n2']);

  // Revocable ALS lock lease: active reentrancy works, detached task sees false after exit.
  let detachedLocked = null;
  let detachedDone = null;
  await s2.withProjectLock('p1', async () => {
    assert.equal(s2.isProjectLocked('p1'), true);
    await s2.withProjectLock('p1', async () => {
      assert.equal(s2.isProjectLocked('p1'), true);
    });
    assert.equal(s2.isProjectLocked('p1'), true, 'outer lease remains active after inner reentrant call');
    detachedDone = new Promise((resolve) => {
      setTimeout(() => {
        detachedLocked = s2.isProjectLocked('p1');
        resolve();
      }, 25);
    });
  });
  assert.equal(s2.isProjectLocked('p1'), false);
  await detachedDone;
  assert.equal(detachedLocked, false, 'detached async task spawned inside lock must see false after lock exits');
});

// ============================================================================
// 6. Reconcile: sweepOverdueNodes isolation & recheck, startup remote/stale, >500 runs
// ============================================================================

test('6a. sweepOverdueNodes skips OpenSandbox, cluster/fleet, unconfirmed side effects, and lock-recheck owner/deadline changes', async (t) => {
  const root = makeTmp('b3a-sweep-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const cfg = storeConfig(root);
  const domain = memoryDomain();
  const store = await openStore(storeContext(domain, cfg));
  t.after(() => store.close());
  const kernel = createKernel({ store });

  const now = 500_000;
  const expiredDeadline = now - 120_000;

  await store.saveProject(makeProject('p1', { revision: 1 }));
  const nodes = [
    makeNode('local_overdue', {
      status: 'running',
      currentAttempt: 1,
      sessionId: 'sess-1',
      deadlineAt: expiredDeadline,
      lease: { leaseId: 'L1' },
      hostBudgetReservation: { reservationId: 'R1' },
      admission: { id: 'A1' },
      attempts: [{ attempt: 1, startedAt: 1000 }],
    }),
    makeNode('sb_null_profile', {
      status: 'running',
      deadlineAt: expiredDeadline,
      execution: { sandboxProfile: null },
    }),
    makeNode('sb_opensandbox', {
      status: 'running',
      deadlineAt: expiredDeadline,
      sandbox: { backend: 'opensandbox', state: 'running' },
    }),
    makeNode('sb_admission', {
      status: 'running',
      deadlineAt: expiredDeadline,
      admission: { broker: 'sandbox-admission' },
    }),
    makeNode('fleet_remote', {
      status: 'running',
      deadlineAt: expiredDeadline,
      remote: { mode: 'ssh', machineId: 'm2' },
    }),
    makeNode('fleet_lease', {
      status: 'running',
      deadlineAt: expiredDeadline,
      lease: { placement: 'fleet', brokerId: 'cluster', machines: ['m2'] },
    }),
    makeNode('cluster_adm', {
      status: 'running',
      deadlineAt: expiredDeadline,
      admission: { broker: 'cluster' },
    }),
    makeNode('unconfirmed_op', {
      status: 'running',
      deadlineAt: expiredDeadline,
      sandbox: { operations: { op1: { state: 'inProgress' } } },
    }),
    makeNode('owner_changed', {
      status: 'running',
      currentAttempt: 1,
      sessionId: 'sess-old',
      deadlineAt: expiredDeadline,
      lease: { leaseId: 'L-old' },
      hostBudgetReservation: { reservationId: 'R-old' },
      admission: { id: 'A-old' },
    }),
    makeNode('deadline_extended', {
      status: 'running',
      currentAttempt: 1,
      deadlineAt: expiredDeadline,
    }),
    makeNode('completed_race', {
      status: 'running',
      currentAttempt: 1,
      deadlineAt: expiredDeadline,
    }),
  ];
  for (const n of nodes) await store.saveNode('p1', n);
  kernel.load('p1');

  // Intercept getNode inside lock for the 3 racing nodes to simulate concurrent mutations before lock acquisition.
  let mutatedRace = false;
  const racingStore = {
    ...store,
    withProjectLock: (pid, fn) => store.withProjectLock(pid, async () => {
      if (!mutatedRace) {
        mutatedRace = true;
        await store.saveNode('p1', { ...store.getNode('p1', 'owner_changed'), currentAttempt: 2, sessionId: 'sess-new', lease: { leaseId: 'L-new' } });
        await store.saveNode('p1', { ...store.getNode('p1', 'deadline_extended'), deadlineAt: now + 60_000 });
        await store.saveNode('p1', { ...store.getNode('p1', 'completed_race'), status: 'completed' });
      }
      return fn();
    }),
  };

  const swept = await sweepOverdueNodes({ store: racingStore, kernel, now });
  assert.deepEqual(swept, ['p1/local_overdue']);

  const afterSwept = store.getNode('p1', 'local_overdue');
  assert.equal(afterSwept.status, 'failed');
  assert.equal(afterSwept.errorStage, 'timeout');
  assert.equal(afterSwept.lease, undefined);
  assert.equal(afterSwept.admission, undefined);
  assert.equal(afterSwept.hostBudgetReservation, undefined);

  // Every skipped node remains untouched in running (or completed for completed_race).
  for (const id of ['sb_null_profile', 'sb_opensandbox', 'sb_admission', 'fleet_remote', 'fleet_lease', 'cluster_adm', 'unconfirmed_op', 'owner_changed', 'deadline_extended']) {
    assert.equal(store.getNode('p1', id).status, 'running', `${id} must not be swept`);
  }
  assert.equal(store.getNode('p1', 'completed_race').status, 'completed');
});

test('6b. Startup reconcile preserves completed remote result/attempt & op identities, stays idempotent on 2nd restart, skips stale conflict without blocking other projects, and reconciles >500 runs with exact count', async (t) => {
  const root = makeTmp('b3a-reconcile-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const cfg = storeConfig(root);
  const domain = memoryDomain();
  const store = await openStore(storeContext(domain, cfg));
  t.after(() => store.close());
  const kernel = createKernel({ store });

  await store.saveProject(makeProject('p1', { revision: 2 }));
  await store.saveProject(makeProject('p2', { revision: 1 }));

  // Completed remote node with an inProgress op & leftover admission/reservation.
  await store.saveNode('p1', makeNode('rem_done', {
    status: 'completed',
    rev: 2,
    report: { summary: 'precious result', score: 0.99 },
    attempts: [{ attempt: 1, startedAt: 100, endedAt: 200, status: 'completed', stopReason: 'done' }],
    admission: { broker: 'sandbox-admission', id: 'adm-1' },
    hostBudgetReservation: { reservationId: 'res-1' },
    sandbox: {
      backend: 'opensandbox',
      profile: 'pclab27',
      state: 'running',
      verifiedClean: false,
      operations: {
        'op-exec-7': { id: 'op-exec-7', kind: 'exec', state: 'inProgress', startedAt: 150 },
      },
    },
  }));

  // Previously sandbox_restart_held node that still has a new inProgress op.
  await store.saveNode('p1', makeNode('rem_held_active', {
    status: 'failed',
    rev: 2,
    sandboxGate: { code: 'sandbox_restart_held', at: 100 },
    sandbox: {
      backend: 'opensandbox',
      profile: 'pclab27',
      state: 'running',
      verifiedClean: false,
      operations: {
        'op-rel-9': { id: 'op-rel-9', kind: 'release', state: 'inProgress', startedAt: 180 },
      },
    },
  }));

  // Node in p1 that will trigger a real CAS stale conflict during commit.
  await store.saveNode('p1', makeNode('stale_node', {
    status: 'running',
    rev: 2,
    currentAttempt: 1,
    claim: { id: 'c1' },
    attempts: [{ attempt: 1, startedAt: 100 }],
  }));

  // Running local node in subsequent project p2 (must NOT be blocked by p1's stale conflict).
  await store.saveNode('p2', makeNode('p2_run', {
    status: 'running',
    rev: 1,
    currentAttempt: 1,
    claim: { id: 'c2' },
    attempts: [{ attempt: 1, startedAt: 100 }],
  }));

  kernel.load('p1');
  kernel.load('p2');

  // Force a real stale CAS conflict ONLY for stale_node by bumping its rev right before commitLocked runs.
  const origCommitLocked = kernel.executor.commitLocked;
  let bumpedStale = false;
  const wrappedKernel = {
    ...kernel,
    executor: {
      ...kernel.executor,
      commitLocked: async (pid, spec) => {
        if (!bumpedStale && pid === 'p1' && spec.mutations?.[0]?.nodeId === 'stale_node') {
          bumpedStale = true;
          const cur = store.getNode('p1', 'stale_node');
          await store.saveNode('p1', { ...cur, rev: (cur.rev ?? 0) + 5 });
        }
        return origCommitLocked(pid, spec);
      },
    },
  };

  const first = await reconcileRunningNodes({ store, kernel: wrappedKernel });
  assert.ok(first.includes('p1/rem_done'));
  assert.ok(first.includes('p1/rem_held_active'));
  assert.ok(!first.includes('p1/stale_node'), 'stale conflict must be skipped cleanly');
  assert.ok(first.includes('p2/p2_run'), 'subsequent project p2 must NOT be blocked by p1 stale conflict');

  // Verify completed remote node preserved status, report, ended attempt, op identity, and did NOT mark clean or stamp error.
  const remDone = store.getNode('p1', 'rem_done');
  assert.equal(remDone.status, 'completed');
  assert.deepEqual(remDone.report, { summary: 'precious result', score: 0.99 });
  assert.equal(remDone.error, undefined);
  assert.equal(remDone.attempts[0].status, 'completed');
  assert.equal(remDone.attempts[0].endedAt, 200);
  assert.equal(remDone.sandbox.operations['op-exec-7'].id, 'op-exec-7');
  assert.equal(remDone.sandbox.operations['op-exec-7'].state, 'unknown');
  assert.equal(remDone.termination.verifiedClean, false);
  assert.equal(remDone.termination.gpuFreed, false);
  assert.ok(remDone.admission, 'unclean remote admission must remain held');
  assert.ok(remDone.hostBudgetReservation, 'unclean remote reservation must remain held');

  const remHeld = store.getNode('p1', 'rem_held_active');
  assert.equal(remHeld.sandbox.operations['op-rel-9'].state, 'unknown');

  // Second restart on rem_done & rem_held_active & p2_run emits ZERO duplicate events.
  // First mark stale_node completed so only already-reconciled nodes remain.
  await store.saveNode('p1', { ...store.getNode('p1', 'stale_node'), status: 'completed', claim: undefined });
  const evBefore2nd = store.getProject('p1').counters.eventSeq;
  const evP2Before2nd = store.getProject('p2').counters.eventSeq;
  const second = await reconcileRunningNodes({ store, kernel });
  assert.deepEqual(second, []);
  assert.equal(store.getProject('p1').counters.eventSeq, evBefore2nd);
  assert.equal(store.getProject('p2').counters.eventSeq, evP2Before2nd);

  // >500 runs: 500 newer completed runs + 5 older running runs -> all 5 running runs reconciled, exact count === 5.
  await store.saveProject(makeProject('pRuns'));
  for (let i = 0; i < 500; i += 1) {
    await store.saveRun('pRuns', { id: `done-${i}`, status: 'completed', startedAt: 10_000 + i });
  }
  for (let i = 0; i < 5; i += 1) {
    await store.saveRun('pRuns', { id: `run-${i}`, status: 'running', startedAt: 100 + i });
  }
  kernel.load('pRuns');
  const recRuns = await reconcileRunningRuns({ store, kernel });
  assert.equal(recRuns.length, 5);
  for (let i = 0; i < 5; i += 1) {
    const r = store.getRun('pRuns', `run-${i}`);
    assert.equal(r.status, 'failed');
    assert.equal(r.stopReason, 'restart');
  }
  const summaryEvents = store.queryEvents('pRuns', { types: ['expert/runs_reconciled'] });
  assert.equal(summaryEvents.length, 1);
  assert.equal(summaryEvents[0].data.count, 5, 'expert/runs_reconciled.data.count must equal exact running count');
});

// ============================================================================
// 7. End-to-end crash -> restart -> automatic recover -> reconcile -> 2nd restart
// ============================================================================

test('7. Crash-restart-reconcile cycle automatically recovers kernel redo tail before reconcile, preserves DAG WAL separately, isolates idle sibling project, and is idempotent on second restart', async (t) => {
  const root = makeTmp('b3a-e2e-crash-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const cfg = storeConfig(root);
  // Seed legacy events for idle sibling project pIdle.
  for (let seq = 1; seq <= 10; seq += 1) {
    writeLegacyRecord(cfg.kernel.legacyEventsDir, 'pIdle', {
      seq,
      projectId: 'pIdle',
      at: 500 + seq,
      type: 'idle/history',
    });
  }

  const domain = memoryDomain();

  // --- Boot #1: create pCrash + pIdle, then crash mid-commit after node put & before project save ---
  const store1 = await openStore(storeContext(domain, cfg));
  const kernel1 = createKernel({ store: store1 });
  await store1.saveProject(makeProject('pCrash'));
  await store1.saveProject(makeProject('pIdle', { counters: { eventSeq: 10 } }));
  kernel1.load('pCrash');
  kernel1.load('pIdle');

  const created = await kernel1.executor.commit('pCrash', {
    actor: { kind: 'system', id: 'boot1' },
    mutations: [
      { op: 'node.create', node: makeNode('n1') },
      { op: 'node.create', node: makeNode('n2') },
    ],
  });
  assert.equal(created.ok, true);
  const revBeforeCrash = store1.getProject('pCrash').revision;
  const seqBeforeCrash = store1.getProject('pCrash').counters.eventSeq;
  assert.equal(revBeforeCrash, 1);
  assert.equal(seqBeforeCrash, 2);

  await store1.flushActorKeys();
  // Inject persistence failure after 1 table put (node put succeeds -> n1 is running on disk;
  // project put fails -> project.revision & counters.eventSeq stay at pre-crash values,
  // while eventStore already has the unconfirmed redo event seq 3!).
  domain.failAfterPuts = domain.puts + 1;
  await assert.rejects(
    kernel1.executor.commit('pCrash', {
      actor: { kind: 'system', id: 'boot1' },
      mutations: [{
        op: 'node.put',
        nodeId: 'n1',
        node: {
          ...store1.getNode('pCrash', 'n1'),
          status: 'running',
          currentAttempt: 1,
          lease: { leaseId: 'lease-crash' },
          claim: { id: 'claim-crash' },
          attempts: [{ attempt: 1, startedAt: 2_000 }],
        },
        eventType: 'node/started',
        eventData: { attempt: 1 },
      }],
    }),
    /simulated crash/,
  );
  // Clear fault injection for subsequent boots.
  domain.failAfterPuts = Infinity;

  // Confirm crash state: node n1 is running on disk, project watermark lags behind physical event tail.
  assert.equal(store1.getNode('pCrash', 'n1').status, 'running');
  assert.equal(store1.getProject('pCrash').counters.eventSeq, seqBeforeCrash);
  assert.equal(store1.readEventsAfter('pCrash', seqBeforeCrash).length, 1);
  await store1.close();

  // --- Boot #2: reopen same domain/WAL/eventStore; reconcileRunningNodes auto-recovers pCrash & leaves pIdle untouched ---
  const store2 = await openStore(storeContext(domain, cfg));
  const kernel2 = createKernel({ store: store2 });

  const idleReads = [];
  const origReadFile = fs.readFileSync;
  fs.readFileSync = (file, ...rest) => {
    const str = String(file);
    if (str.startsWith(cfg.kernel.legacyEventsDir)) idleReads.push(path.basename(str));
    return origReadFile.call(fs, file, ...rest);
  };
  let reconciledBoot2;
  try {
    reconciledBoot2 = await reconcileRunningNodes({ store: store2, kernel: kernel2 });
  } finally {
    fs.readFileSync = origReadFile;
  }

  // Idle sibling project isolation at boot:
  assert.deepEqual(idleReads, [], 'idle sibling project must read 0 legacy event files at boot');
  assert.equal(fs.existsSync(path.join(cfg.kernel.eventStoreRoot, 'pIdle.sqlite')), false, 'idle sibling project must not open/create SQLite at boot');

  // Kernel event-redo recovery + reconcile verification (SEPARATE from DAG WAL):
  assert.deepEqual(reconciledBoot2, ['pCrash/n1']);
  const projAfterBoot2 = store2.getProject('pCrash');
  // seq 1,2 (create) -> seq 3 (recovered node/started) -> seq 4 (reconcile node/requeued).
  assert.equal(projAfterBoot2.counters.eventSeq, 4);
  assert.equal(projAfterBoot2.revision, 3);
  assert.deepEqual(store2.readEventsAfter('pCrash', projAfterBoot2.counters.eventSeq), [], 'no unconfirmed event tail left');
  assert.deepEqual(
    store2.listEvents('pCrash', 0).map((e) => [e.seq, e.type]),
    [
      [1, 'node/created'],
      [2, 'node/created'],
      [3, 'node/started'],
      [4, 'node/requeued'],
    ],
  );
  const n1AfterBoot2 = store2.getNode('pCrash', 'n1');
  assert.equal(n1AfterBoot2.status, 'planned');
  assert.equal(n1AfterBoot2.claim, undefined);
  assert.equal(n1AfterBoot2.lease, undefined);

  // DAG WAL continuity + changesSince restart verification (SEPARATE from kernel event-redo):
  const walAfterBoot2 = store2.walQuery({ projectId: 'pCrash' });
  const walKinds = walAfterBoot2.entries.map((e) => `${e.kind}:${e.nodeId}`);
  assert.equal(walKinds[0], 'node.created:n1');
  assert.equal(walKinds[1], 'node.created:n2');
  assert.ok(walKinds.includes('node.status:n1'), 'WAL must record status transitions across crash/reconcile');
  assert.deepEqual(store2.changesSince('pCrash', 0), { full: true, revision: 3, reason: 'journal_restarted' });
  await store2.close();

  // --- Boot #3: second restart is 100% idempotent (0 events, 0 WAL rows, 0 idle touches) ---
  const store3 = await openStore(storeContext(domain, cfg));
  t.after(() => store3.close());
  const kernel3 = createKernel({ store: store3 });
  const walCountBeforeBoot3 = store3.walLatestSeq('pCrash').count;
  const evSeqBeforeBoot3 = store3.getProject('pCrash').counters.eventSeq;

  const reconciledBoot3 = await reconcileRunningNodes({ store: store3, kernel: kernel3 });
  assert.deepEqual(reconciledBoot3, []);
  assert.equal(store3.getProject('pCrash').counters.eventSeq, evSeqBeforeBoot3);
  assert.equal(store3.walLatestSeq('pCrash').count, walCountBeforeBoot3);
  assert.equal(fs.existsSync(path.join(cfg.kernel.eventStoreRoot, 'pIdle.sqlite')), false);
});

// ============================================================================
// 8. Batch 3a-r1: file-backed domain persistence order & p vs p__child,
//    reconcile/sweep budget/fleet/operator-hold protection, single-boot dual
//    reconcile, WAL trigger failure & [1,2,2] composite cursor, per-store ALS,
//    event upper bounds / column-add backfill / legacy statSync diagnostics
// ============================================================================

test('8a. createJsonFileDomain enforces per-key write order, delete+recreate generation isolation, close drain without post-close writes, and p vs p__child project isolation across reopen', async (t) => {
  const root = makeTmp('b3a-r1-filedom-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const domainFile = path.join(root, 'domain.json');
  const cfg = storeConfig(root);

  function wrapFileDomain(raw, hooks) {
    let backendClosed = false;
    return {
      ...raw,
      table(name) {
        const tbl = raw.table(name);
        return {
          ...tbl,
          put(key, value) {
            if (backendClosed) throw new Error(`post-close put on ${name}:${key}`);
            const hook = hooks[name]?.put;
            return hook ? hook(key, value, () => tbl.put(key, value)) : tbl.put(key, value);
          },
          delete(key) {
            if (backendClosed) throw new Error(`post-close delete on ${name}:${key}`);
            const hook = hooks[name]?.delete;
            return hook ? hook(key, () => tbl.delete(key)) : tbl.delete(key);
          },
        };
      },
      close: async () => {
        backendClosed = true;
        return raw.close();
      },
    };
  }

  // 1) Same-node A (delayed) then B on real createJsonFileDomain -> disk/getNode/listNodes/projection/WAL all match B after reopen.
  const hooks = { nodes: {}, runs: {}, cycles: {}, projects: {} };
  const dom1 = wrapFileDomain(createJsonFileDomain(domainFile), hooks);
  const s1 = await openStore(storeContext(dom1, cfg));
  const k1 = createKernel({ store: s1 });
  await s1.saveProject(makeProject('p'));
  await s1.saveNode('p', makeNode('n1', { title: 'init', rev: 1 }));
  k1.load('p');

  const dA = deferred();
  const nodePutLog = [];
  hooks.nodes.put = (key, value, next) => {
    nodePutLog.push(value.title);
    if (value.title === 'A') return dA.promise.then(() => next());
    return next();
  };
  const pA = s1.saveNode('p', makeNode('n1', { title: 'A', status: 'running', rev: 2 }));
  const pB = s1.saveNode('p', makeNode('n1', { title: 'B', status: 'completed', rev: 3 }));
  assert.deepEqual(nodePutLog, ['A'], 'B put must not start before A finishes');
  dA.resolve();
  await Promise.all([pA, pB]);
  assert.deepEqual(nodePutLog, ['A', 'B']);
  k1.projection.load('p');
  assert.equal(s1.getNode('p', 'n1').title, 'B');
  assert.equal(s1.listNodes('p').find((n) => n.id === 'n1').title, 'B');
  assert.equal(k1.projection.getNode('p', 'n1').title, 'B');
  const walB = s1.walQuery({ projectId: 'p' });
  assert.equal(walB.entries[walB.entries.length - 1].payload.after.title, 'B');
  hooks.nodes.put = null;

  // Same serialization check for run & cycle.
  const dRun1 = deferred();
  hooks.runs.put = (key, value, next) => (value.status === 'running' ? dRun1.promise.then(() => next()) : next());
  const pr1 = s1.saveRun('p', { id: 'r1', status: 'running', startedAt: 100 });
  const pr2 = s1.saveRun('p', { id: 'r1', status: 'completed', startedAt: 100 });
  dRun1.resolve();
  await Promise.all([pr1, pr2]);
  assert.equal(s1.getRun('p', 'r1').status, 'completed');
  hooks.runs.put = null;

  const dCyc1 = deferred();
  hooks.cycles.put = (key, value, next) => (value.status === 'running' ? dCyc1.promise.then(() => next()) : next());
  const pc1 = s1.saveCycle('p', { id: 'c1', status: 'running', startedAt: 100 });
  const pc2 = s1.saveCycle('p', { id: 'c1', status: 'completed', startedAt: 100 });
  dCyc1.resolve();
  await Promise.all([pc1, pc2]);
  assert.equal(s1.listCycles('p', 10).find((c) => c.id === 'c1').status, 'completed');
  hooks.cycles.put = null;

  // 2) Delete + recreate same project id while old-gen put is in flight -> new gen wins on disk AND after reopen.
  const dOldGen = deferred();
  hooks.nodes.put = (key, value, next) => (value.title === 'old-gen' ? dOldGen.promise.then(() => next()) : next());
  const pOldGen = s1.saveNode('p', makeNode('n1', { title: 'old-gen', rev: 4 }));
  const pDelGen = s1.deleteProject('p');
  // Recreate concurrently (or right after barrier) — must chain AFTER deleteProject drains pOldGen & wipes disk!
  const pNewProj = s1.saveProject(makeProject('p', { name: 'reborn' }));
  const pNewNode = s1.saveNode('p', makeNode('n1', { title: 'new-gen', status: 'planned', rev: 1 }));
  dOldGen.resolve();
  await Promise.all([pOldGen, pDelGen, pNewProj, pNewNode]);
  assert.equal(s1.getNode('p', 'n1').title, 'new-gen');
  assert.equal(s1.listNodes('p').find((n) => n.id === 'n1').title, 'new-gen');
  assert.equal(s1.walQuery({ projectId: 'p' }).entries.at(-1).payload.title, 'new-gen');
  hooks.nodes.put = null;

  // 3) Create sibling project p__child (legal projectId sharing prefix 'p__'), verify reopen & deleting p preserves p__child completely!
  await s1.saveProject(makeProject('p__child', { name: 'Child Project' }));
  await s1.saveNode('p__child', makeNode('cn1', { title: 'child-node-1' }));
  await s1.saveRun('p__child', { id: 'cr1', status: 'completed', startedAt: 200 });
  await s1.saveCycle('p__child', { id: 'cc1', status: 'completed', startedAt: 200 });

  // Also test close() drains previously accepted writes (and rejects new ones) without ever invoking backend after close().
  const dBeforeClose = deferred();
  hooks.nodes.put = (key, value, next) => (value.title === 'drain-me' ? dBeforeClose.promise.then(() => next()) : next());
  const pDrain = s1.saveNode('p__child', makeNode('cn2', { title: 'drain-me' }));
  const pQueuedClose = s1.saveNode('p__child', makeNode('cn2', { title: 'accepted-before-close' }));
  const pClosing = s1.close();
  await assert.rejects(
    s1.saveNode('p__child', makeNode('cn2', { title: 'rejected-after-close' })),
    (e) => e?.code === 'store_closed',
  );
  dBeforeClose.resolve();
  await Promise.all([pDrain, pQueuedClose, pClosing]);

  // Reopen fresh createJsonFileDomain from disk!
  const s2 = await openStore(storeContext(createJsonFileDomain(domainFile), cfg));
  t.after(() => s2.close());
  assert.equal(s2.getNode('p', 'n1').title, 'new-gen', 'reopened JSON file preserves new-gen');
  assert.equal(s2.getRun('p', 'r1'), undefined, 'old p runs wiped by deleteProject');
  assert.deepEqual(s2.listNodes('p__child').map((n) => `${n.id}:${n.title}`), ['cn1:child-node-1', 'cn2:accepted-before-close']);
  assert.deepEqual(s2.listRuns('p__child', 10).map((r) => r.id), ['cr1']);
  assert.deepEqual(s2.listCycles('p__child', 10).map((c) => c.id), ['cc1']);

  // Now delete 'p' and verify 'p__child' survives intact BOTH in memory and after another reopen!
  await s2.deleteProject('p');
  assert.equal(s2.getProject('p'), undefined);
  assert.equal(s2.getProject('p__child')?.name, 'Child Project');
  assert.equal(s2.listNodes('p__child').length, 2);
  assert.equal(s2.listRuns('p__child', 10).length, 1);
  assert.equal(s2.listCycles('p__child', 10).length, 1);
  assert.ok(s2.walLatestSeq('p__child').count >= 1);
  await s2.close();

  const s3 = await openStore(storeContext(createJsonFileDomain(domainFile), cfg));
  t.after(() => s3.close());
  assert.equal(s3.getProject('p'), undefined);
  assert.equal(s3.getNode('p', 'n1'), undefined);
  assert.deepEqual(s3.listNodes('p__child').map((n) => n.id), ['cn1', 'cn2']);
  assert.deepEqual(s3.listRuns('p__child', 10).map((r) => r.id), ['cr1']);
  assert.deepEqual(s3.listCycles('p__child', 10).map((c) => c.id), ['cc1']);
  assert.ok(s3.walLatestSeq('p__child').count >= 1);
});

test('8b. Reconcile & sweep protect HOST_EFFECTS_UNCONFIRMED/external-pending/effectStarted, fleet/cluster leases, operator sandbox_held quota, and misaligned cleanup proofs (with HostBudget assertions)', async (t) => {
  const root = makeTmp('b3a-r1-rec-budget-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const cfg = storeConfig(root);
  const domain = memoryDomain();
  const store = await openStore(storeContext(domain, cfg));
  t.after(() => store.close());
  const kernel = createKernel({ store });

  const now = 900_000;
  const expiredDeadline = now - 180_000;

  await store.saveProject(makeProject('p1', {
    revision: 2,
    config: { maxRunningNodes: 4, resourcePools: { gpu: 4 } },
  }));

  const makeReservation = ({
    reservationId,
    nodeId,
    brokerId,
    forAttempt,
    sessionId,
    leaseId,
    state,
    effectStarted,
    execution = { profile: 'dsh', driver: 'dsh' },
  }) => {
    const target = executionSnapshot(execution);
    return {
      reservationId,
      projectId: 'p1',
      nodeId,
      requestId: `req-${reservationId}`,
      brokerId,
      resources: { gpu: 1 },
      target,
      executionFingerprint: executionFingerprint(target),
      forAttempt,
      baseAttempt: forAttempt - 1,
      baseSessionId: null,
      launchGeneration: `gen-${reservationId}`,
      createdAt: 400_000,
      state,
      effectStarted,
      bound: leaseId ? { brokerId, leaseId, attempt: forAttempt, sessionId } : null,
    };
  };

  // 1) Overdue local node with real HOST_EFFECTS_UNCONFIRMED + external-pending + effectStarted=true.
  await store.saveNode('p1', makeNode('local_unconfirmed', {
    projectId: 'p1',
    status: 'running',
    rev: 2,
    currentAttempt: 1,
    sessionId: 'sess-u1',
    deadlineAt: expiredDeadline,
    needs: { gpu: 1 },
    execution: { profile: 'dsh', driver: 'dsh' },
    claim: { decisionId: 'dec-u1' },
    lease: { leaseId: 'lease-u1', resources: { gpu: 1 } },
    hostBudgetGate: { attempt: 1, sessionId: 'sess-u1', code: 'HOST_EFFECTS_UNCONFIRMED', at: 500_000 },
    hostBudgetReservation: makeReservation({
      reservationId: 'res-u1',
      nodeId: 'local_unconfirmed',
      brokerId: 'local-pool',
      forAttempt: 1,
      sessionId: 'sess-u1',
      leaseId: 'lease-u1',
      state: 'external-pending',
      effectStarted: true,
    }),
    resourcesHeld: { gpu: 1 },
    attempts: [{ attempt: 1, sessionId: 'sess-u1', startedAt: 400_000 }],
  }));

  // 2) Running fleet/cluster node at startup.
  await store.saveNode('p1', makeNode('fleet_running', {
    projectId: 'p1',
    status: 'running',
    rev: 2,
    currentAttempt: 1,
    sessionId: 'sess-f1',
    needs: { gpu: 1 },
    execution: { profile: 'dsh', driver: 'dsh' },
    remote: { mode: 'fleet', machineId: 'worker-2' },
    claim: { decisionId: 'dec-f1' },
    lease: { leaseId: 'lease-f1', placement: 'fleet', brokerId: 'cluster', machines: ['worker-2'], resources: { gpu: 1 } },
    admission: { broker: 'cluster', leaseId: 'lease-f1', resources: { gpu: 1 } },
    hostBudgetReservation: makeReservation({
      reservationId: 'res-f1',
      nodeId: 'fleet_running',
      brokerId: 'cluster',
      forAttempt: 1,
      sessionId: 'sess-f1',
      leaseId: 'lease-f1',
      state: 'bound',
      effectStarted: true,
    }),
    resourcesHeld: { gpu: 1 },
    attempts: [{ attempt: 1, sessionId: 'sess-f1', startedAt: 400_000 }],
  }));

  // 3) Completed, physically released sandbox node WITH active operator sandbox_held hold.
  await store.saveNode('p1', makeNode('sb_op_held', {
    projectId: 'p1',
    status: 'completed',
    rev: 2,
    currentAttempt: 1,
    sessionId: 'sess-op1',
    needs: { gpu: 1 },
    execution: { profile: 'dsh', driver: 'dsh', sandboxProfile: 'pclab19' },
    report: { summary: 'completed run preserved', metrics: { loss: 0.12 } },
    attempts: [{ attempt: 1, sessionId: 'sess-op1', startedAt: 400_000, endedAt: 450_000, status: 'completed', stopReason: 'done' }],
    dispatchHold: { untilMs: null, reason: 'sandbox_held', by: 'operator', code: 'OPERATOR_FREEZE' },
    claim: { decisionId: 'dec-op1' },
    admission: { broker: 'sandbox-admission', leaseId: 'adm-op1', profile: 'pclab19', resources: { gpu: 1 } },
    hostBudgetReservation: makeReservation({
      reservationId: 'res-op1',
      nodeId: 'sb_op_held',
      brokerId: 'sandbox-admission',
      forAttempt: 1,
      sessionId: 'sess-op1',
      leaseId: 'adm-op1',
      state: 'bound',
      effectStarted: true,
      execution: { profile: 'dsh', driver: 'dsh', sandboxProfile: 'pclab19' },
    }),
    sandbox: {
      backend: 'opensandbox',
      profile: 'pclab19',
      bindingId: 'bind-op1',
      attempt: 1,
      sessionId: 'sess-op1',
      state: 'released',
      verifiedClean: true,
      operations: { op1: { state: 'completed' } },
    },
  }));

  // 4) Completed sandbox node with MISALIGNED cleanup proof (sandbox cleaned attempt 1, node is on attempt 2!).
  await store.saveNode('p1', makeNode('sb_misaligned', {
    projectId: 'p1',
    status: 'completed',
    rev: 2,
    currentAttempt: 2,
    sessionId: 'sess-a2',
    needs: { gpu: 1 },
    execution: { profile: 'dsh', driver: 'dsh', sandboxProfile: 'pclab19' },
    report: { summary: 'attempt 2 report' },
    attempts: [
      { attempt: 1, sessionId: 'sess-a1', startedAt: 300_000, endedAt: 350_000, status: 'failed' },
      { attempt: 2, sessionId: 'sess-a2', startedAt: 400_000, endedAt: 450_000, status: 'completed' },
    ],
    claim: { decisionId: 'dec-a2' },
    admission: { broker: 'sandbox-admission', leaseId: 'adm-a2', profile: 'pclab19', resources: { gpu: 1 } },
    hostBudgetReservation: makeReservation({
      reservationId: 'res-a2',
      nodeId: 'sb_misaligned',
      brokerId: 'sandbox-admission',
      forAttempt: 2,
      sessionId: 'sess-a2',
      leaseId: 'adm-a2',
      state: 'bound',
      effectStarted: true,
      execution: { profile: 'dsh', driver: 'dsh', sandboxProfile: 'pclab19' },
    }),
    sandbox: {
      backend: 'opensandbox',
      profile: 'pclab19',
      bindingId: 'bind-a1',
      attempt: 1,
      sessionId: 'sess-a1',
      state: 'released',
      verifiedClean: true,
      operations: {},
    },
  }));

  // 5) Control: ordinary local overdue node (must still be swept!).
  await store.saveNode('p1', makeNode('local_normal', {
    projectId: 'p1',
    status: 'running',
    rev: 2,
    currentAttempt: 1,
    sessionId: 'sess-norm',
    deadlineAt: expiredDeadline,
    lease: { leaseId: 'lease-norm', resources: { gpu: 1 } },
    resourcesHeld: { gpu: 1 },
    attempts: [{ attempt: 1, sessionId: 'sess-norm', startedAt: 400_000 }],
  }));

  kernel.load('p1');
  const budget = createHostBudget({
    readNode: (pid, nid) => {
      const n = store.getNode(pid, nid);
      return n ? structuredClone(n) : null;
    },
    readProject: (pid) => structuredClone(store.getProject(pid)),
    readNodes: (pid) => structuredClone(store.listNodes(pid)),
    commitReservation: async () => ({ ok: true }),
  });

  // Periodic sweep: ONLY local_normal is swept; local_unconfirmed keeps running & budget untouched!
  const swept = await sweepOverdueNodes({ store, kernel, now });
  assert.deepEqual(swept, ['p1/local_normal']);
  const afterSweepUnconf = store.getNode('p1', 'local_unconfirmed');
  assert.equal(afterSweepUnconf.status, 'running');
  assert.equal(afterSweepUnconf.hostBudgetGate.code, 'HOST_EFFECTS_UNCONFIRMED');
  assert.equal(afterSweepUnconf.hostBudgetReservation.state, 'external-pending');
  assert.ok(afterSweepUnconf.claim && afterSweepUnconf.lease);
  const snapAfterSweep = budget.snapshot('p1');
  assert.deepEqual(snapAfterSweep.conflicts, []);
  assert.equal(snapAfterSweep.quotaUsed.gpu, 4, 'all 4 held reservations remain occupied in HostBudget');
  assert.equal(snapAfterSweep.slotsUsed, 4);

  // Startup reconcile:
  const rec = await reconcileRunningNodes({ store, kernel });
  assert.ok(rec.includes('p1/fleet_running'));
  assert.ok(rec.includes('p1/local_unconfirmed'));
  assert.ok(rec.includes('p1/sb_misaligned'));
  assert.ok(!rec.includes('p1/sb_op_held'), 'physically clean operator-held completed node stays untouched');

  // Fleet node: failed (NOT planned!), verifiedClean=false, gpuFreed=false, external leases & reservation preserved!
  const fleetAfter = store.getNode('p1', 'fleet_running');
  assert.equal(fleetAfter.status, 'failed');
  assert.equal(fleetAfter.termination.verifiedClean, false);
  assert.equal(fleetAfter.termination.gpuFreed, false);
  assert.equal(fleetAfter.lease.leaseId, 'lease-f1');
  assert.equal(fleetAfter.admission.broker, 'cluster');
  assert.equal(fleetAfter.hostBudgetReservation.reservationId, 'res-f1');

  // Local unconfirmed budget node: failed (NOT requeued/cleared!), reservation & gate preserved!
  const unconfAfter = store.getNode('p1', 'local_unconfirmed');
  assert.equal(unconfAfter.status, 'failed');
  assert.equal(unconfAfter.termination.verifiedClean, false);
  assert.equal(unconfAfter.hostBudgetGate.code, 'HOST_EFFECTS_UNCONFIRMED');
  assert.equal(unconfAfter.hostBudgetReservation.reservationId, 'res-u1');
  assert.ok(unconfAfter.claim && unconfAfter.lease);

  // Operator-held completed sandbox node: report, status, operator hold, claim, admission, AND reservation ALL preserved!
  const opHeldAfter = store.getNode('p1', 'sb_op_held');
  assert.equal(opHeldAfter.status, 'completed');
  assert.deepEqual(opHeldAfter.report, { summary: 'completed run preserved', metrics: { loss: 0.12 } });
  assert.equal(opHeldAfter.dispatchHold.by, 'operator');
  assert.equal(opHeldAfter.claim.decisionId, 'dec-op1');
  assert.equal(opHeldAfter.admission.leaseId, 'adm-op1');
  assert.equal(opHeldAfter.hostBudgetReservation.reservationId, 'res-op1');

  // Misaligned cleanup proof node: attempt-1 clean proof MUST NOT clear attempt-2 reservation/admission!
  const misAfter = store.getNode('p1', 'sb_misaligned');
  assert.equal(misAfter.status, 'completed');
  assert.deepEqual(misAfter.report, { summary: 'attempt 2 report' });
  assert.equal(misAfter.termination.verifiedClean, false);
  assert.ok(misAfter.sandboxGate);
  assert.equal(misAfter.hostBudgetReservation.reservationId, 'res-a2');
  assert.equal(misAfter.admission.leaseId, 'adm-a2');

  // Real HostBudget snapshot still accounts for ALL 4 preserved GPU reservations with zero conflicts!
  const snapAfterRec = budget.snapshot('p1');
  assert.deepEqual(snapAfterRec.conflicts, []);
  assert.equal(snapAfterRec.quotaUsed.gpu, 4);
  assert.equal(snapAfterRec.slotsUsed, 4);

  // Second restart is 100% idempotent (0 duplicate commits).
  assert.deepEqual(await reconcileRunningNodes({ store, kernel }), []);
});

test('8c. Single boot following exact index.js:136-137 order recovers redo node/started via running run, reconciles BOTH node and run in one pass, and keeps idle sibling lazy', async (t) => {
  const root = makeTmp('b3a-r1-boot-order-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const domainFile = path.join(root, 'domain.json');
  const cfg = storeConfig(root);
  for (let seq = 1; seq <= 5; seq += 1) {
    writeLegacyRecord(cfg.kernel.legacyEventsDir, 'pIdle', { seq, projectId: 'pIdle', at: 100 + seq, type: 'idle/ev' });
  }

  // Boot #1: pActive has planned n1 + running expert run1; inject failure BEFORE node.put after node/started redo is written.
  const rawDom1 = createJsonFileDomain(domainFile);
  let failNextNodePut = false;
  const faultDom1 = {
    ...rawDom1,
    table(name) {
      const tbl = rawDom1.table(name);
      if (name !== 'nodes') return tbl;
      return {
        ...tbl,
        put: async (key, value) => {
          if (failNextNodePut) {
            failNextNodePut = false;
            throw new Error('simulated crash before node.put');
          }
          return tbl.put(key, value);
        },
      };
    },
  };
  const s1 = await openStore(storeContext(faultDom1, cfg));
  const k1 = createKernel({ store: s1 });
  await s1.saveProject(makeProject('pActive'));
  await s1.saveProject(makeProject('pIdle', { counters: { eventSeq: 5 } }));
  k1.load('pActive');
  k1.load('pIdle');

  const init = await k1.executor.commit('pActive', {
    actor: { kind: 'system', id: 'boot1' },
    mutations: [
      { op: 'node.create', node: makeNode('n1') },
      { op: 'run.put', run: { id: 'run1', status: 'running', startedAt: 1_000 } },
    ],
  });
  assert.equal(init.ok, true);
  await s1.flushActorKeys();

  // Fail BEFORE node.put so redo event node/started is in SQLite, while disk still has n1='planned' & run1='running'!
  failNextNodePut = true;
  await assert.rejects(
    k1.executor.commit('pActive', {
      actor: { kind: 'system', id: 'boot1' },
      mutations: [{
        op: 'node.put',
        nodeId: 'n1',
        node: {
          ...s1.getNode('pActive', 'n1'),
          status: 'running',
          currentAttempt: 1,
          claim: { decisionId: 'c-crash' },
          attempts: [{ attempt: 1, startedAt: 2_000 }],
        },
        eventType: 'node/started',
        eventData: { attempt: 1 },
      }],
    }),
    /simulated crash before node\.put/,
  );
  assert.equal(s1.getNode('pActive', 'n1').status, 'planned', 'n1 is still planned on disk');
  assert.equal(s1.getRun('pActive', 'run1').status, 'running', 'run1 is running on disk');
  await s1.close();

  // Boot #2: reopen real JSON file from disk and run EXACT index.js:136-137 sequence!
  const s2 = await openStore(storeContext(createJsonFileDomain(domainFile), cfg));
  t.after(() => s2.close());
  const k2 = createKernel({ store: s2 });
  for (const project of s2.listProjects()) k2.load(project.id);

  const idleReads = [];
  const origReadFile = fs.readFileSync;
  fs.readFileSync = (file, ...rest) => {
    if (String(file).startsWith(cfg.kernel.legacyEventsDir)) idleReads.push(path.basename(String(file)));
    return origReadFile.call(fs, file, ...rest);
  };
  let recNodes;
  let recRuns;
  try {
    recNodes = await reconcileRunningNodes({ store: s2, kernel: k2 });
    recRuns = await reconcileRunningRuns({ store: s2, kernel: k2 });
  } finally {
    fs.readFileSync = origReadFile;
  }

  // BOTH node AND run reconciled in THIS SINGLE BOOT (zero orphan running node left behind!).
  assert.deepEqual(recNodes, ['pActive/n1']);
  assert.deepEqual(recRuns, ['pActive/run1']);
  assert.equal(s2.getNode('pActive', 'n1').status, 'planned');
  assert.equal(s2.getNode('pActive', 'n1').requeued?.reason, 'host-restart');
  assert.equal(s2.getNode('pActive', 'n1').claim, undefined);
  assert.equal(s2.getRun('pActive', 'run1').status, 'failed');
  assert.equal(s2.getRun('pActive', 'run1').stopReason, 'restart');
  assert.deepEqual(s2.readEventsAfter('pActive', s2.getProject('pActive').counters.eventSeq), []);

  // Truly idle sibling project untouched!
  assert.deepEqual(idleReads, []);
  assert.equal(fs.existsSync(path.join(cfg.kernel.eventStoreRoot, 'pIdle.sqlite')), false);
});

test('8d. WAL trigger rejecting node.snapshot preserves pre-mutation [A,B] baseline across edit & delete + reopen retry; duplicate positive project_seq [1,2,2] pages losslessly both directions with composite cursor + legacy cursor compat', async (t) => {
  const root = makeTmp('b3a-r1-wal-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const domainFile = path.join(root, 'domain.json');
  const walFile = path.join(root, 'wal.sqlite');
  const cfg = storeConfig(root, { walFile });

  // Seed pre-WAL domain on disk with two projects pEdit and pDel, each having nodes A and B.
  const seedDom = createJsonFileDomain(domainFile);
  await seedDom.table('projects').put('pEdit', makeProject('pEdit'));
  await seedDom.table('projects').put('pDel', makeProject('pDel'));
  await seedDom.table('nodes').put('pEdit__A', makeNode('A', { title: 'A-orig' }));
  await seedDom.table('nodes').put('pEdit__B', makeNode('B', { title: 'B-orig' }));
  await seedDom.table('nodes').put('pDel__A', makeNode('A', { title: 'A-orig' }));
  await seedDom.table('nodes').put('pDel__B', makeNode('B', { title: 'B-orig' }));
  await seedDom.close();

  // Initialize WAL table and install a temporary SQLite trigger rejecting ONLY node.snapshot.
  const initWal = createWal({ file: walFile });
  initWal.close();
  const trigDb = new DatabaseSync(walFile);
  trigDb.exec(`
    CREATE TRIGGER block_snapshots BEFORE INSERT ON wal
    WHEN NEW.kind = 'node.snapshot'
    BEGIN
      SELECT RAISE(ABORT, 'snapshot_blocked');
    END;
  `);
  trigDb.close();

  // Boot #1 with trigger active: both edit-A and delete-A fail cleanly BEFORE mutating tables or writing raw diffs!
  const s1 = await openStore(storeContext(createJsonFileDomain(domainFile), cfg));
  await assert.rejects(
    s1.saveNode('pEdit', makeNode('A', { title: 'A-edited' })),
    (e) => e?.code === 'wal_seed_failed',
  );
  await assert.rejects(
    s1.deleteNode('pDel', 'A'),
    (e) => e?.code === 'wal_seed_failed',
  );
  assert.equal(s1.getNode('pEdit', 'A').title, 'A-orig');
  assert.equal(s1.getNode('pDel', 'A').title, 'A-orig');
  assert.equal(s1.walLatestSeq('pEdit').count, 0);
  assert.equal(s1.walLatestSeq('pDel').count, 0);
  await s1.close();

  // Remove trigger, reopen from disk, and retry BOTH edit-A and delete-A!
  const dropDb = new DatabaseSync(walFile);
  dropDb.exec('DROP TRIGGER block_snapshots');
  dropDb.close();

  const s2 = await openStore(storeContext(createJsonFileDomain(domainFile), cfg));
  t.after(() => s2.close());
  await s2.saveNode('pEdit', makeNode('A', { title: 'A-edited' }));
  await s2.deleteNode('pDel', 'A');

  const editWal = s2.walQuery({ projectId: 'pEdit' }).entries.map((e) => `${e.kind}:${e.nodeId}`);
  assert.deepEqual(editWal, ['node.snapshot:A', 'node.snapshot:B', 'node.title:A']);

  const delWal = s2.walQuery({ projectId: 'pDel' }).entries.map((e) => `${e.kind}:${e.nodeId}`);
  assert.deepEqual(delWal, ['node.snapshot:A', 'node.snapshot:B', 'node.removed:A']);

  // Replay pDel WAL to prove full reconstruction: [A, B] -> delete A -> [B]!
  const replayed = new Set();
  for (const row of s2.walQuery({ projectId: 'pDel' }).entries) {
    if (row.kind === 'node.snapshot' || row.kind === 'node.created') replayed.add(row.nodeId);
    if (row.kind === 'node.removed') replayed.delete(row.nodeId);
  }
  assert.deepEqual([...replayed], ['B']);

  // Duplicate positive project_seq DB ([1, 2, 2], as left by baseline 7c5bf32):
  const dupFile = path.join(root, 'dup7c5bf32.sqlite');
  const dupDb = new DatabaseSync(dupFile);
  dupDb.exec(`
    CREATE TABLE wal (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      project_seq INTEGER NOT NULL DEFAULT 0,
      project_id TEXT NOT NULL,
      node_id TEXT,
      kind TEXT NOT NULL,
      at INTEGER NOT NULL,
      actor TEXT,
      revision INTEGER,
      payload TEXT
    );
    CREATE TABLE wal_meta (key TEXT PRIMARY KEY, value TEXT);
  `);
  dupDb.prepare('INSERT INTO wal(seq, project_seq, project_id, node_id, kind, at) VALUES(?, ?, ?, ?, ?, ?)').run(10, 1, 'pdup', 'a', 'node.created', 100);
  dupDb.prepare('INSERT INTO wal(seq, project_seq, project_id, node_id, kind, at) VALUES(?, ?, ?, ?, ?, ?)').run(11, 2, 'pdup', 'b', 'node.created', 101);
  dupDb.prepare('INSERT INTO wal(seq, project_seq, project_id, node_id, kind, at) VALUES(?, ?, ?, ?, ?, ?)').run(12, 2, 'pdup', 'c', 'node.created', 102);
  dupDb.prepare('INSERT INTO wal_meta(key, value) VALUES(?, ?)').run('pseq:pdup', '2');
  dupDb.close();

  const wDup = createWal({ file: dupFile });
  t.after(() => wDup.close());

  // Walk ALL 3 rows ascending with limit=1 using composite nextCursor.
  const ascWalk = [];
  let cursor = null;
  for (let guard = 0; guard < 10; guard += 1) {
    const page = wDup.query({ projectId: 'pdup', order: 'asc', limit: 1, cursor });
    ascWalk.push(...page.entries.map((e) => `${e.nodeId}@${e.projectSeq}:${e.seq}`));
    if (!page.hasMore) break;
    cursor = page.nextCursor;
  }
  assert.deepEqual(ascWalk, ['a@1:10', 'b@2:11', 'c@2:12']);

  // Walk ALL 3 rows descending with limit=1 using composite nextCursor.
  const descWalk = [];
  cursor = null;
  for (let guard = 0; guard < 10; guard += 1) {
    const page = wDup.query({ projectId: 'pdup', order: 'desc', limit: 1, cursor });
    descWalk.push(...page.entries.map((e) => `${e.nodeId}@${e.projectSeq}:${e.seq}`));
    if (!page.hasMore) break;
    cursor = page.nextCursor;
  }
  assert.deepEqual(descWalk, ['c@2:12', 'b@2:11', 'a@1:10']);

  // Legacy cursor format ('w1', 'w2') preserves legacy project_seq semantics.
  assert.equal(decodeCursor(encodeCursor(2)), 2);
  assert.equal(decodeCursor(encodeCursor(2, 11)), 2);
  assert.deepEqual(wDup.query({ projectId: 'pdup', order: 'asc', cursor: 'w1' }).entries.map((e) => e.nodeId), ['b', 'c']);
  assert.deepEqual(wDup.query({ projectId: 'pdup', order: 'desc', cursor: 'w2' }).entries.map((e) => e.nodeId), ['a']);
});

test('8e. Project lock ALS lease is scoped per openStore instance (independent store A cannot bypass store B mutex)', async (t) => {
  const rootA = makeTmp('b3a-r1-lockA-');
  const rootB = makeTmp('b3a-r1-lockB-');
  t.after(() => {
    fs.rmSync(rootA, { recursive: true, force: true });
    fs.rmSync(rootB, { recursive: true, force: true });
  });

  const storeA = await openStore(storeContext(memoryDomain(), storeConfig(rootA)));
  const storeB = await openStore(storeContext(memoryDomain(), storeConfig(rootB)));
  t.after(async () => {
    await storeA.close();
    await storeB.close();
  });

  const holdB = deferred();
  const bEntered = deferred();
  const events = [];

  const bLockHolder = storeB.withProjectLock('p', async () => {
    events.push('B1-enter');
    bEntered.resolve();
    await holdB.promise;
    events.push('B1-exit');
  });
  await bEntered.promise;

  let bSecondEnteredWhileAHeld = false;
  let bLockFromInsideA;
  await storeA.withProjectLock('p', async () => {
    assert.equal(storeA.isProjectLocked('p'), true);
    assert.equal(storeB.isProjectLocked('p'), false, 'storeA lock must NOT make storeB appear locked');
    // Same-store reentrancy on A still succeeds without deadlock.
    await storeA.withProjectLock('p', async () => {
      assert.equal(storeA.isProjectLocked('p'), true);
    });
    // Acquiring storeB's lock inside storeA's lock MUST wait for bLockHolder instead of overlapping!
    bLockFromInsideA = storeB.withProjectLock('p', async () => {
      bSecondEnteredWhileAHeld = true;
      events.push('B2-enter');
      assert.equal(storeB.isProjectLocked('p'), true);
      events.push('B2-exit');
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(bSecondEnteredWhileAHeld, false, 'storeB.withProjectLock must wait for storeB current holder');
  });

  holdB.resolve();
  await Promise.all([bLockHolder, bLockFromInsideA]);
  assert.deepEqual(events, ['B1-enter', 'B1-exit', 'B2-enter', 'B2-exit']);
});

test('8f. Event queries honor min(callerBound, confirmedWatermark), adding missing data_cause triggers backfill even when cause_backfill_v1=1, and legacy-events surfaces EIO / regular-file / ENOTDIR as legacy_event_unreadable', async (t) => {
  const root = makeTmp('b3a-r1-ev-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // (a) queryEvents({ toSeq }) & findEventByCause(..., { maxSeq }) enforce min(callerBound, confirmedWatermark) across SQLite & legacy.
  const cfg = storeConfig(root);
  writeLegacyRecord(cfg.kernel.legacyEventsDir, 'pb', { seq: 1, projectId: 'pb', at: 101, type: 't/1', causeId: 'c-1' });
  const store = await openStore(storeContext(memoryDomain(), cfg));
  t.after(() => store.close());

  const proj = makeProject('pb', { counters: { eventSeq: 1 } });
  await store.saveProject(proj);
  await store.appendEvent(proj, 't/2', { causeId: 'c-2' }); // seq 2 (confirmed)
  await store.saveProject(structuredClone(proj));           // confirmed watermark = 2
  await store.appendEvent(proj, 't/3', { causeId: 'c-3' }); // seq 3 (unconfirmed physical tail)

  assert.deepEqual(store.queryEvents('pb', { toSeq: 1, includeLegacy: true }).map((e) => e.seq), [1]);
  assert.deepEqual(store.queryEvents('pb', { toSeq: 1, includeLegacy: false }).map((e) => e.seq), []);
  assert.deepEqual(store.queryEvents('pb', { toSeq: 99, includeLegacy: true }).map((e) => e.seq), [1, 2]);
  assert.equal(store.findEventByCause('pb', 'c-2', { maxSeq: 1 }), null);
  assert.equal(store.findEventByCause('pb', 'c-2', { maxSeq: 2 })?.seq, 2);
  assert.equal(store.findEventByCause('pb', 'c-1', { maxSeq: 1 })?.seq, 1);
  assert.equal(store.findEventByCause('pb', 'c-1', { maxSeq: 0 }), null);
  assert.equal(store.findEventByCause('pb', 'c-3', { maxSeq: 99 }), null, 'cannot bypass confirmed watermark');
  assert.deepEqual(store.readEventsAfter('pb', 2).map((e) => e.seq), [3], 'recovery still sees physical tail');

  // (b) Existing DB has cause_backfill_v1='1' AND cause_id, but is missing data_cause -> opening MUST add column AND backfill!
  const esRoot = path.join(root, 'es-col');
  fs.mkdirSync(esRoot, { recursive: true });
  const colDb = new DatabaseSync(path.join(esRoot, 'colproj.sqlite'));
  colDb.exec(`
    CREATE TABLE events (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, type TEXT NOT NULL, node_id TEXT, code TEXT, cause_id TEXT, payload TEXT NOT NULL);
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  colDb.prepare('INSERT INTO meta(key, value) VALUES(?, ?)').run('cause_backfill_v1', '1');
  colDb.prepare('INSERT INTO events(seq, at, type, node_id, code, cause_id, payload) VALUES(?, ?, ?, ?, ?, ?, ?)')
    .run(1, 1000, 'e/nested', 'n1', null, 'top-c', JSON.stringify({ seq: 1, at: 1000, type: 'e/nested', causeId: 'top-c', data: { causeId: 'nested-hit' } }));
  colDb.close();

  const es = createEventStore({ root: esRoot });
  t.after(() => es.close());
  assert.equal(es.findByCause('colproj', 'nested-hit')?.seq, 1, 'newly added data_cause column must trigger backfill even when marker=1');

  // (c) legacy-events: EIO on statSync, regular file at dir, and ENOTDIR parent must throw legacy_event_unreadable!
  const realDir = path.join(root, 'real-leg');
  writeLegacyRecord(realDir, 'p1', { seq: 1, projectId: 'p1', at: 100, type: 'e/1' });
  const leg = createLegacyEvents({ dir: realDir });
  assert.equal(leg.readOne('p1', 1)?.seq, 1);

  const origStatSync = fs.statSync;
  fs.statSync = (target, ...rest) => {
    if (String(target) === realDir) {
      const err = new Error('simulated EIO');
      err.code = 'EIO';
      throw err;
    }
    return origStatSync.call(fs, target, ...rest);
  };
  try {
    assert.throws(() => leg.enabled(), (e) => e?.code === 'legacy_event_unreadable');
    assert.throws(() => leg.readOne('p1', 1), (e) => e?.code === 'legacy_event_unreadable');
    assert.throws(() => leg.readRange('p1', 1, 1), (e) => e?.code === 'legacy_event_unreadable');
    assert.throws(() => leg.has('p1', 1), (e) => e?.code === 'legacy_event_unreadable');
  } finally {
    fs.statSync = origStatSync;
  }

  // Regular file configured as legacy dir -> legacy_event_unreadable!
  const regularFile = path.join(root, 'not-a-dir');
  fs.writeFileSync(regularFile, 'plain file');
  const legFile = createLegacyEvents({ dir: regularFile });
  assert.throws(() => legFile.enabled(), (e) => e?.code === 'legacy_event_unreadable');
  assert.throws(() => legFile.readOne('p1', 1), (e) => e?.code === 'legacy_event_unreadable');

  // Parent component is a regular file (ENOTDIR) -> legacy_event_unreadable!
  const legEnotdir = createLegacyEvents({ dir: path.join(regularFile, 'events') });
  assert.throws(() => legEnotdir.enabled(), (e) => e?.code === 'legacy_event_unreadable');
  assert.throws(() => legEnotdir.readOne('p1', 1), (e) => e?.code === 'legacy_event_unreadable');

  // Unconfigured or genuinely absent (ENOENT) -> disabled cleanly.
  assert.equal(createLegacyEvents({ dir: null }).enabled(), false);
  assert.equal(createLegacyEvents({ dir: path.join(root, 'genuinely-absent') }).enabled(), false);
});

// ============================================================================
// 9. Batch 3a-r2: collision-free bijective physical keys & partial deleteProject
//    recovery, close() drain+WAL consistency & optimistic leak elimination,
//    strict sandbox cleanup proof & START_BLOCKED restart idempotency,
//    and real runtime.sweepGhostAttempts fleet/protected lease preservation
// ============================================================================

test('9a. Bijective physical keys isolate (p,child__n)/(p__child,n), (p_,n)/(p,_n), and (__k2,1_p__child__n) across nodes/runs/cycles + legacy conflict preservation + deleteProject partial-failure recovery', async (t) => {
  const root = makeTmp('b3a-r2-keys-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const domainFile = path.join(root, 'domain.json');
  const cfg = storeConfig(root);

  // Pre-seed two legacy disk records BEFORE openStore:
  // 1) Provably owned legacy record at '__k2__1_p__child__n' (belongs to project '__k2', id '1_p__child__n').
  // 2) Provably owned legacy record at 'p__child__legacyN' (belongs to project 'p__child', id 'legacyN').
  // 3) Genuinely AMBIGUOUS legacy record at 'p___orphan' (no id, no projectId, both 'p' and 'p_' exist!).
  const seed = createJsonFileDomain(domainFile);
  await seed.table('projects').put('p', makeProject('p'));
  await seed.table('projects').put('p__child', makeProject('p__child'));
  await seed.table('projects').put('p_', makeProject('p_'));
  await seed.table('projects').put('__k2', makeProject('__k2'));
  await seed.table('nodes').put('__k2__1_p__child__n', makeNode('1_p__child__n', { projectId: '__k2', title: 'legacy-k2' }));
  await seed.table('nodes').put('p__child__legacyN', makeNode('legacyN', { projectId: 'p__child', title: 'legacy-child' }));
  await seed.table('nodes').put('p___orphan', { title: 'ambiguous-no-metadata', status: 'planned' });
  await seed.close();

  // Boot #1: verify coexistence of all 3 counterexample pairs across nodes, runs, and cycles!
  const s1 = await openStore(storeContext(createJsonFileDomain(domainFile), cfg));

  // Verify pre-existing legacy records: provable ones resolve strictly to their owner, never to the colliding pair!
  assert.equal(s1.getNode('__k2', '1_p__child__n')?.title, 'legacy-k2');
  assert.equal(s1.getNode('p__child', 'legacyN')?.title, 'legacy-child');
  assert.equal(s1.getNode('p', 'child__legacyN'), undefined, 'must NOT cross-read legacy p__child node as (p, child__legacyN)');
  // Ambiguous record without ownership evidence is NOT returned to either project AND is recorded as a conflict.
  assert.equal(s1.getNode('p', '_orphan'), undefined);
  assert.equal(s1.getNode('p_', 'orphan'), undefined);
  assert.ok(s1.writeStats().storageConflicts.some((c) => c.key === 'p___orphan'), 'ambiguous legacy record conflict must be reported');

  // Write colliding pairs across nodes, runs, and cycles:
  await s1.saveNode('p__child', makeNode('n', { title: 'node-p__child-n' }));
  assert.equal(s1.getNode('p', 'child__n'), undefined, 'writing (p__child, n) must NOT appear under (p, child__n)');
  await s1.saveNode('p', makeNode('child__n', { title: 'node-p-child__n' }));
  await s1.saveNode('p_', makeNode('n', { title: 'node-p_-n' }));
  await s1.saveNode('p', makeNode('_n', { title: 'node-p-_n' }));

  await s1.saveRun('p__child', { id: 'r', status: 'completed', startedAt: 10 });
  await s1.saveRun('p', { id: 'child__r', status: 'failed', startedAt: 20 });
  await s1.saveRun('p_', { id: 'r', status: 'running', startedAt: 30 });
  await s1.saveRun('p', { id: '_r', status: 'completed', startedAt: 40 });

  await s1.saveCycle('p__child', { id: 'c', status: 'completed', startedAt: 10 });
  await s1.saveCycle('p', { id: 'child__c', status: 'failed', startedAt: 20 });
  await s1.saveCycle('p_', { id: 'c', status: 'running', startedAt: 30 });
  await s1.saveCycle('p', { id: '_c', status: 'completed', startedAt: 40 });

  // Delete (p, child__n) and (p, _n): must NOT delete (p__child, n), (p_, n), or legacy records!
  await s1.deleteNode('p', 'child__n');
  await s1.deleteNode('p', '_n');
  await s1.deleteNode('p', 'child__legacyN'); // must NOT touch legacy p__child__legacyN!
  assert.equal(s1.getNode('p', 'child__n'), undefined);
  assert.equal(s1.getNode('p', '_n'), undefined);
  assert.equal(s1.getNode('p__child', 'n')?.title, 'node-p__child-n');
  assert.equal(s1.getNode('p__child', 'legacyN')?.title, 'legacy-child');
  assert.equal(s1.getNode('p_', 'n')?.title, 'node-p_-n');
  assert.equal(s1.getNode('__k2', '1_p__child__n')?.title, 'legacy-k2');
  await s1.close();

  // Boot #2: reopen real JSON file from disk and cross-check every single node/run/cycle & preserved ambiguous record!
  const rawDom2 = createJsonFileDomain(domainFile);
  assert.equal(rawDom2.table('nodes').get('p___orphan')?.title, 'ambiguous-no-metadata', 'ambiguous legacy record preserved untouched on disk');
  const s2 = await openStore(storeContext(rawDom2, cfg));
  assert.equal(s2.getNode('p', 'child__n'), undefined);
  assert.equal(s2.getNode('p', '_n'), undefined);
  assert.equal(s2.getNode('p__child', 'n')?.title, 'node-p__child-n');
  assert.equal(s2.getNode('p__child', 'legacyN')?.title, 'legacy-child');
  assert.equal(s2.getNode('p_', 'n')?.title, 'node-p_-n');
  assert.equal(s2.getNode('__k2', '1_p__child__n')?.title, 'legacy-k2');
  assert.deepEqual(s2.listNodes('p__child').map((n) => n.id).sort(), ['legacyN', 'n']);
  assert.deepEqual(s2.listNodes('p_').map((n) => n.id), ['n']);
  assert.equal(s2.getRun('p__child', 'r')?.status, 'completed');
  assert.equal(s2.getRun('p', 'child__r')?.status, 'failed');
  assert.equal(s2.getRun('p_', 'r')?.status, 'running');
  assert.equal(s2.getRun('p', '_r')?.status, 'completed');
  assert.deepEqual(s2.listCycles('p__child', 10).map((c) => `${c.id}:${c.status}`), ['c:completed']);
  assert.deepEqual(s2.listCycles('p_', 10).map((c) => `${c.id}:${c.status}`), ['c:running']);
  assert.deepEqual(s2.listCycles('p', 10).map((c) => `${c.id}:${c.status}`).sort(), ['_c:completed', 'child__c:failed']);
  await s2.close();

  // Part 2: deleteProject partial failure (node a deleted, node b table.delete throws once) ->
  // index/projection match disk ([b]) AND retry converges cleanly!
  const partialFile = path.join(root, 'partial.json');
  const rawPartial = createJsonFileDomain(partialFile);
  let failOnceOnB = true;
  const faultPartial = {
    ...rawPartial,
    table(name) {
      const tbl = rawPartial.table(name);
      if (name !== 'nodes') return tbl;
      return {
        ...tbl,
        delete: async (key) => {
          if (failOnceOnB && key.endsWith('__b')) {
            failOnceOnB = false;
            throw new Error('simulated delete failure on b');
          }
          return tbl.delete(key);
        },
      };
    },
  };
  const sp = await openStore(storeContext(faultPartial, storeConfig(path.join(root, 'partial-cfg'))));
  const kp = createKernel({ store: sp });
  await sp.saveProject(makeProject('pfail'));
  await sp.saveNode('pfail', makeNode('a', { title: 'A' }));
  await sp.saveNode('pfail', makeNode('b', { title: 'B' }));
  kp.load('pfail');

  await assert.rejects(sp.deleteProject('pfail'), /simulated delete failure on b/);
  // Immediately after partial failure: project exists, a is gone, b survives in getNode, listNodes, AND projection!
  assert.ok(sp.getProject('pfail'));
  assert.equal(sp.getNode('pfail', 'a'), undefined);
  assert.equal(sp.getNode('pfail', 'b')?.title, 'B');
  assert.deepEqual(sp.listNodes('pfail').map((n) => n.id), ['b']);
  kp.projection.load('pfail');
  assert.deepEqual(kp.projection.listNodes('pfail').map((n) => n.id), ['b']);

  // Retry deleteProject converges cleanly and reopen confirms empty!
  await sp.deleteProject('pfail');
  assert.equal(sp.getProject('pfail'), undefined);
  assert.equal(sp.getNode('pfail', 'b'), undefined);
  assert.deepEqual(sp.listNodes('pfail'), []);
  await sp.close();

  const spReopen = await openStore(storeContext(createJsonFileDomain(partialFile), storeConfig(path.join(root, 'partial-cfg'))));
  t.after(() => spReopen.close());
  assert.equal(spReopen.getProject('pfail'), undefined);
  assert.deepEqual(spReopen.listNodes('pfail'), []);
});

test('9b. close() drains previously accepted writes with full disk+WAL consistency and rejects post-close writes; walQuery and changesSince never leak uncommitted optimistic writes', async (t) => {
  const root = makeTmp('b3a-r2-close-opt-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const domainFile = path.join(root, 'domain.json');
  const cfg = storeConfig(root);

  // 1) base -> A (paused) -> B -> close() -> release A: A, B, close all fulfill; disk & WAL BOTH end at B!
  const rawDom = createJsonFileDomain(domainFile);
  let putHook = null;
  const wrapped = {
    ...rawDom,
    table(name) {
      const tbl = rawDom.table(name);
      if (name !== 'nodes') return tbl;
      return {
        ...tbl,
        put: (key, value) => (putHook ? putHook(key, value, () => tbl.put(key, value)) : tbl.put(key, value)),
      };
    },
  };
  const s1 = await openStore(storeContext(wrapped, cfg));
  await s1.saveProject(makeProject('p1', { revision: 1 }));
  await s1.saveNode('p1', makeNode('n1', { title: 'base', rev: 1 }));

  const dA = deferred();
  putHook = (key, value, next) => (value.title === 'A' ? dA.promise.then(() => next()) : next());
  const pA = s1.saveNode('p1', makeNode('n1', { title: 'A', rev: 2 }));
  const pB = s1.saveNode('p1', makeNode('n1', { title: 'B', rev: 3 }));
  const pClose = s1.close();
  // Any NEW write after close() started MUST reject cleanly!
  await assert.rejects(
    s1.saveNode('p1', makeNode('n1', { title: 'C-after-close', rev: 4 })),
    (e) => e?.code === 'store_closed',
  );
  dA.resolve();
  await Promise.all([pA, pB, pClose]);

  const s2 = await openStore(storeContext(createJsonFileDomain(domainFile), cfg));
  t.after(() => s2.close());
  assert.equal(s2.getNode('p1', 'n1')?.title, 'B', 'reopened disk must match fulfilled B');
  const walTitles = s2.walQuery({ projectId: 'p1' }).entries.map((e) => e.payload?.after?.title ?? e.payload?.title);
  assert.deepEqual(walTitles, ['base', 'A', 'B'], 'WAL must contain base, A, AND B consistently with disk');

  // 2) Optimistic leak #1: empty project -> uncommitted first saveNode -> walQuery -> put rejects -> reopen has 0 nodes AND 0 WAL snapshots!
  const optCfg = storeConfig(path.join(root, 'opt'));
  const optFile = path.join(root, 'opt.json');
  const rawOpt = createJsonFileDomain(optFile);
  let optPutHook = null;
  const optDom = {
    ...rawOpt,
    table(name) {
      const tbl = rawOpt.table(name);
      if (name !== 'nodes') return tbl;
      return {
        ...tbl,
        put: (key, value) => (optPutHook ? optPutHook(key, value, () => tbl.put(key, value)) : tbl.put(key, value)),
      };
    },
  };
  const so1 = await openStore(storeContext(optDom, optCfg));
  await so1.saveProject(makeProject('pEmpty'));
  const dFailFirst = deferred();
  optPutHook = () => dFailFirst.promise;
  const pFirst = so1.saveNode('pEmpty', makeNode('phantom', { title: 'uncommitted' }));
  // Immediate UI visibility still sees optimistic node, while walQuery MUST NOT backfill it!
  assert.equal(so1.listNodes('pEmpty').length, 1);
  assert.deepEqual(so1.walQuery({ projectId: 'pEmpty' }).entries, []);
  dFailFirst.reject(new Error('put_refused'));
  await assert.rejects(pFirst, /put_refused/);
  assert.deepEqual(so1.listNodes('pEmpty'), []);
  optPutHook = null;

  // 3) Optimistic leak #2: committed A at revision=1 -> uncommitted B in flight -> changesSince(0) returns committed A, NOT B!
  await so1.saveProject(makeProject('pChg', { revision: 0 }));
  await so1.saveNode('pChg', makeNode('n1', { title: 'A', rev: 1 }));
  await so1.saveProject(makeProject('pChg', { revision: 1 }));

  const dFailB = deferred();
  optPutHook = () => dFailB.promise;
  const pUnconfB = so1.saveNode('pChg', makeNode('n1', { title: 'B-uncommitted', rev: 2 }));
  assert.equal(so1.listNodes('pChg').find((n) => n.id === 'n1')?.title, 'B-uncommitted', 'UI optimistic visibility preserved');
  const delta0 = so1.changesSince('pChg', 0);
  assert.equal(delta0.revision, 1);
  assert.deepEqual(delta0.changed.map((c) => c.title), ['A'], 'changesSince must return committed A, never uncommitted B');
  dFailB.reject(new Error('b_refused'));
  await assert.rejects(pUnconfB, /b_refused/);
  assert.deepEqual(so1.changesSince('pChg', 1), { unchanged: true, revision: 1 });
  assert.equal(so1.listNodes('pChg').find((n) => n.id === 'n1')?.title, 'A');
  await so1.close();

  const so2 = await openStore(storeContext(createJsonFileDomain(optFile), optCfg));
  t.after(() => so2.close());
  assert.deepEqual(so2.listNodes('pEmpty'), []);
  assert.deepEqual(so2.walQuery({ projectId: 'pEmpty' }).entries, [], 'reopened WAL must have zero ghost node.snapshot');
  assert.equal(so2.getNode('pChg', 'n1')?.title, 'A');
});

test('9c. Sandbox cleanup proof rejects missing attempt/session and contradictory forAttempt vs bound.attempt; completed node with persistent START_BLOCKED gate is idempotent across restarts', async (t) => {
  const root = makeTmp('b3a-r2-sb-proof-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const domainFile = path.join(root, 'domain.json');
  const cfg = storeConfig(root);

  const s1 = await openStore(storeContext(createJsonFileDomain(domainFile), cfg));
  const k1 = createKernel({ store: s1 });
  await s1.saveProject(makeProject('p1', { revision: 1 }));

  // 1) attempt=2, session=s2, released/verifiedClean binding MISSING attempt & sessionId -> MUST NOT clear ownership!
  await s1.saveNode('p1', makeNode('missing_proof', {
    projectId: 'p1',
    status: 'completed',
    rev: 1,
    currentAttempt: 2,
    sessionId: 's2',
    execution: { driver: 'dsh', sandboxProfile: 'pclab19' },
    claim: { decisionId: 'c-mp' },
    admission: { broker: 'sandbox-admission', leaseId: 'adm-mp', profile: 'pclab19' },
    hostBudgetReservation: { reservationId: 'res-mp', forAttempt: 2 },
    attempts: [{ attempt: 2, sessionId: 's2', startedAt: 100, endedAt: 200, status: 'completed' }],
    sandbox: {
      backend: 'opensandbox',
      profile: 'pclab19',
      bindingId: 'b-mp',
      state: 'released',
      verifiedClean: true,
      operations: {},
    },
  }));

  // 2) Contradictory reservation: forAttempt=2 vs bound.attempt=1 -> MUST NOT be masked by `??`!
  await s1.saveNode('p1', makeNode('contradict_res', {
    projectId: 'p1',
    status: 'completed',
    rev: 1,
    currentAttempt: 2,
    sessionId: 's2',
    execution: { driver: 'dsh', sandboxProfile: 'pclab19' },
    claim: { decisionId: 'c-cr' },
    admission: { broker: 'sandbox-admission', leaseId: 'adm-cr', profile: 'pclab19' },
    hostBudgetReservation: {
      reservationId: 'res-cr',
      forAttempt: 2,
      bound: { attempt: 1, sessionId: 's2', leaseId: 'adm-cr' },
    },
    attempts: [{ attempt: 2, sessionId: 's2', startedAt: 100, endedAt: 200, status: 'completed' }],
    sandbox: {
      backend: 'opensandbox',
      profile: 'pclab19',
      bindingId: 'b-cr',
      attempt: 2,
      sessionId: 's2',
      state: 'released',
      verifiedClean: true,
      operations: {},
    },
  }));

  // 3) Completed node with persistent START_BLOCKED gate, no active ops, ended attempt -> 2 consecutive restarts emit 0 new events/WAL!
  await s1.saveNode('p1', makeNode('start_blocked_done', {
    projectId: 'p1',
    status: 'completed',
    rev: 1,
    currentAttempt: 1,
    sessionId: 's1',
    execution: { driver: 'dsh', sandboxProfile: 'pclab19' },
    report: { summary: 'done before gate' },
    attempts: [{ attempt: 1, sessionId: 's1', startedAt: 100, endedAt: 200, status: 'completed' }],
    sandboxGate: {
      profile: 'pclab19',
      code: 'START_BLOCKED',
      blockers: ['persistent gate'],
      at: 210,
      retryable: false,
    },
    sandbox: {
      backend: 'opensandbox',
      profile: 'pclab19',
      bindingId: 'b-sb',
      attempt: 1,
      sessionId: 's1',
      state: 'ready',
      verifiedClean: false,
      operations: {},
    },
  }));

  k1.load('p1');
  const rec1 = await reconcileRunningNodes({ store: s1, kernel: k1 });
  assert.ok(rec1.includes('p1/missing_proof'));
  assert.ok(rec1.includes('p1/contradict_res'));
  assert.ok(!rec1.includes('p1/start_blocked_done'), 'persistent START_BLOCKED completed node with no active ops must not rewrite gate');

  for (const id of ['missing_proof', 'contradict_res']) {
    const n = s1.getNode('p1', id);
    assert.equal(n.termination.verifiedClean, false, `${id} must NOT be verifiedClean`);
    assert.ok(n.claim && n.admission && n.hostBudgetReservation, `${id} must preserve logical ownership`);
    assert.ok(n.sandboxGate);
  }
  assert.equal(s1.getNode('p1', 'start_blocked_done').sandboxGate.code, 'START_BLOCKED');

  const eventsAfterBoot1 = s1.getProject('p1').counters.eventSeq;
  const walAfterBoot1 = s1.walLatestSeq('p1').count;
  await s1.close();

  // Second restart on real file-backed domain: ZERO new state, ZERO new events, ZERO new WAL!
  const s2 = await openStore(storeContext(createJsonFileDomain(domainFile), cfg));
  t.after(() => s2.close());
  const k2 = createKernel({ store: s2 });
  k2.load('p1');
  const rec2 = await reconcileRunningNodes({ store: s2, kernel: k2 });
  assert.deepEqual(rec2, []);
  assert.equal(s2.getNode('p1', 'start_blocked_done').sandboxGate.code, 'START_BLOCKED');
  assert.equal(s2.getProject('p1').counters.eventSeq, eventsAfterBoot1);
  assert.equal(s2.walLatestSeq('p1').count, walAfterBoot1);
});

test('9d. Real runtime.sweepGhostAttempts preserves fleet lease/reservation/HostBudget when cluster.release returns held, releases once confirmed for same owner, and preserves pure-local TTL sweep', async (t) => {
  const root = makeTmp('b3a-r2-sweep-ghost-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const cfg = storeConfig(root);
  const store = await openStore(storeContext(memoryDomain(), cfg));
  t.after(() => store.close());
  const kernel = createKernel({ store });

  const baseNow = 1_000_000;
  await store.saveProject(makeProject('p1', {
    revision: 1,
    config: { maxRunningNodes: 4, resourcePools: { gpu: 4 }, terminalReservationTtlMinutes: 2 },
  }));

  const makeRealRes = ({ reservationId, nodeId, brokerId, leaseId, sessionId, state = 'bound' }) => {
    const target = executionSnapshot({ profile: 'dsh', driver: 'dsh' });
    return {
      reservationId,
      projectId: 'p1',
      nodeId,
      requestId: `req-${reservationId}`,
      brokerId,
      resources: { gpu: 1 },
      target,
      executionFingerprint: executionFingerprint(target),
      forAttempt: 1,
      baseAttempt: 0,
      baseSessionId: null,
      launchGeneration: `gen-${reservationId}`,
      createdAt: baseNow,
      state,
      effectStarted: true,
      bound: { brokerId, leaseId, attempt: 1, sessionId },
    };
  };

  // 1) Fleet node that starts running -> reconciled at boot -> failed + verifiedClean:false + lease L + reservation R.
  await store.saveNode('p1', makeNode('fleet_n', {
    projectId: 'p1',
    status: 'running',
    rev: 1,
    currentAttempt: 1,
    sessionId: 'sess-fleet',
    needs: { gpu: 1 },
    execution: { profile: 'dsh', driver: 'dsh' },
    remote: { mode: 'fleet', machineId: 'm2' },
    claim: { decisionId: 'dec-fleet' },
    lease: { leaseId: 'L-fleet', placement: 'fleet', brokerId: 'cluster', machines: ['m2'], resources: { gpu: 1 } },
    admission: { broker: 'cluster', leaseId: 'L-fleet', resources: { gpu: 1 } },
    hostBudgetReservation: makeRealRes({
      reservationId: 'R-fleet',
      nodeId: 'fleet_n',
      brokerId: 'cluster',
      leaseId: 'L-fleet',
      sessionId: 'sess-fleet',
    }),
    resourcesHeld: { gpu: 1 },
    attempts: [{ attempt: 1, sessionId: 'sess-fleet', startedAt: baseNow }],
    timestamps: { createdAt: baseNow, updatedAt: baseNow, lastActivityAt: baseNow },
  }));

  // 2) Pure local terminal node past TTL (control: wave14 pure-local TTL cleanup MUST still release it!).
  await store.saveNode('p1', makeNode('local_term', {
    projectId: 'p1',
    status: 'failed',
    rev: 1,
    currentAttempt: 1,
    sessionId: 'sess-loc',
    needs: { gpu: 1 },
    execution: { profile: 'dsh', driver: 'dsh' },
    error: { stage: 'run', message: 'worker crashed' },
    claim: { decisionId: 'dec-loc' },
    admission: { broker: 'local-pool', leaseId: 'L-loc', resources: { gpu: 1 } },
    hostBudgetReservation: makeRealRes({
      reservationId: 'R-loc',
      nodeId: 'local_term',
      brokerId: 'local-pool',
      leaseId: 'L-loc',
      sessionId: 'sess-loc',
      state: 'external-pending',
    }),
    resourcesHeld: { gpu: 1 },
    attempts: [{ attempt: 1, sessionId: 'sess-loc', startedAt: baseNow, endedAt: baseNow + 1_000, status: 'failed' }],
    timestamps: { createdAt: baseNow, updatedAt: baseNow, lastActivityAt: baseNow },
  }));

  kernel.load('p1');

  // Step 1: startup reconcile on fleet_n.
  const rec = await reconcileRunningNodes({ store, kernel });
  assert.deepEqual(rec, ['p1/fleet_n']);
  const afterBootFleet = store.getNode('p1', 'fleet_n');
  assert.equal(afterBootFleet.status, 'failed');
  assert.equal(afterBootFleet.termination.verifiedClean, false);
  assert.equal(afterBootFleet.lease.leaseId, 'L-fleet');
  assert.equal(afterBootFleet.hostBudgetReservation.reservationId, 'R-fleet');

  // Wire real HostBudget + HostAdmission + Cluster broker adapter + Runtime!
  let clusterReleaseReply = { released: false, status: 'held' };
  const releaseCalls = [];
  const fakeCluster = {
    enabled: true,
    allocate: async () => ({ ok: false }),
    release: async (leaseId) => {
      releaseCalls.push(leaseId);
      return clusterReleaseReply;
    },
    getStatus: () => ({ enabled: true }),
  };

  const readNode = (pid, nid) => {
    const n = store.getNode(pid, nid);
    return n ? structuredClone(n) : null;
  };
  const budget = createHostBudget({
    readProject: (pid) => structuredClone(store.getProject(pid)),
    readNodes: (pid) => structuredClone(store.listNodes(pid)),
    readNode,
    commitReservation: createHostBudgetWriter({ store, kernel }),
  });
  const limits = () => ({ maxRunningNodes: 4, resourcePools: { gpu: 4 } });
  const brokers = new Map([
    ['local-pool', createBudgetBroker({ raw: createLocalPoolBroker({ limits }), budget, readNode })],
    ['cluster', createBudgetBroker({ raw: createClusterBroker({ cluster: fakeCluster }), budget, readNode })],
  ]);
  const hostAdmission = createHostAdmission({
    store,
    kernel,
    budget,
    brokersFor: async () => brokers,
    start: async () => ({ status: 'started' }),
  });
  const runtime = createRuntime({
    ctx: { logger: { info() {}, warn() {}, error() {} } },
    store,
    git: null,
    onTerminated: null,
    cluster: fakeCluster,
    kernel,
    hostAdmission,
  });
  t.after(() => runtime.dispose());

  // Confirm initial HostBudget counts BOTH fleet_n and local_term (2 GPUs).
  assert.equal(budget.snapshot('p1').quotaUsed.gpu, 2);

  // Step 2: advance clock by 181s after boot reconcile and run production runtime.sweepGhostAttempts!
  const sweepTime1 = (afterBootFleet.timestamps?.lastActivityAt ?? Date.now()) + 181_000;
  const outcomes1 = await runtime.sweepGhostAttempts(sweepTime1);

  // Pure-local terminal node WAS swept; fleet_n was PROTECTED because cluster.release returned held!
  assert.deepEqual(outcomes1.map((o) => `${o.nodeId}:${o.action}`), ['local_term:terminal_released']);
  assert.ok(releaseCalls.includes('L-fleet'), 'cluster.release must be attempted for L-fleet');

  const fleetStillHeld = store.getNode('p1', 'fleet_n');
  assert.equal(fleetStillHeld.lease.leaseId, 'L-fleet', 'fleet lease must survive when cluster.release returns held');
  assert.equal(fleetStillHeld.hostBudgetReservation.reservationId, 'R-fleet', 'fleet reservation must survive');
  assert.equal(fleetStillHeld.termination.verifiedClean, false);
  assert.equal(store.getNode('p1', 'local_term').hostBudgetReservation, undefined, 'pure-local TTL node cleared');
  assert.equal(budget.snapshot('p1').quotaUsed.gpu, 1, 'fleet GPU remains accounted in HostBudget');

  // Step 2b: real host/cluster.js coordinator denial `{ status: 'error', error: 'lease-holder-mismatch' }` MUST also preserve lease & budget!
  clusterReleaseReply = { status: 'error', error: 'lease-holder-mismatch' };
  const outcomes1b = await runtime.sweepGhostAttempts(sweepTime1 + 500);
  assert.deepEqual(outcomes1b, []);
  assert.equal(store.getNode('p1', 'fleet_n').lease.leaseId, 'L-fleet');
  assert.equal(budget.snapshot('p1').quotaUsed.gpu, 1, 'fleet GPU still accounted after coordinator error reply');

  // Step 3: once cluster.release explicitly confirms via real coordinator contract `{ status: 'released', granted: 0 }` for the same pinned owner, sweep releases cleanly!
  clusterReleaseReply = { status: 'released', granted: 0 };
  const outcomes2 = await runtime.sweepGhostAttempts(sweepTime1 + 1_000);
  assert.deepEqual(outcomes2.map((o) => `${o.nodeId}:${o.action}`), ['fleet_n:terminal_released']);
  const fleetCleared = store.getNode('p1', 'fleet_n');
  assert.equal(fleetCleared.lease, undefined);
  assert.equal(fleetCleared.hostBudgetReservation, undefined);
  assert.equal(budget.snapshot('p1').quotaUsed.gpu ?? 0, 0, 'budget returns to 0 only after confirmed external release');
});

// ============================================================================
// 10. Batch 3a-r3 regressions (P1 #1 - #5)
// ============================================================================

test('10a. Terminal sweep rechecks status, operator hold, owner, and full lease tuple INSIDE project lock BEFORE releaseOrphanTerminal', async (t) => {
  const root = makeTmp('b3a-r3-10a-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const cfg = storeConfig(root);
  const store = await openStore(storeContext(memoryDomain(), cfg));
  t.after(() => store.close());
  const kernel = createKernel({ store });

  const baseNow = 2_000_000;
  await store.saveProject(makeProject('p1', {
    revision: 1,
    config: { maxRunningNodes: 4, resourcePools: { gpu: 4 }, terminalReservationTtlMinutes: 2 },
  }));

  const makeFleetRes = ({ reservationId, nodeId, leaseId, sessionId }) => {
    const target = executionSnapshot({ profile: 'dsh', driver: 'dsh' });
    return {
      reservationId,
      projectId: 'p1',
      nodeId,
      requestId: `req-${reservationId}`,
      brokerId: 'cluster',
      resources: { gpu: 1 },
      target,
      executionFingerprint: executionFingerprint(target),
      forAttempt: 1,
      baseAttempt: 0,
      baseSessionId: null,
      launchGeneration: `gen-${reservationId}`,
      createdAt: baseNow,
      state: 'bound',
      effectStarted: true,
      bound: { brokerId: 'cluster', leaseId, attempt: 1, sessionId },
    };
  };

  // Case A: operator dispatchHold added while cluster.release('L-hold') is awaiting.
  await store.saveNode('p1', makeNode('fleet_hold', {
    projectId: 'p1',
    status: 'failed',
    rev: 1,
    currentAttempt: 1,
    sessionId: 's-hold',
    needs: { gpu: 1 },
    execution: { profile: 'dsh', driver: 'dsh' },
    remote: { mode: 'fleet', machineId: 'm2' },
    claim: { decisionId: 'dec-hold', leaseId: 'L-hold' },
    lease: { leaseId: 'L-hold', placement: 'fleet', brokerId: 'cluster', machines: ['m2'], resources: { gpu: 1 } },
    admission: { broker: 'cluster', leaseId: 'L-hold', resources: { gpu: 1 } },
    hostBudgetReservation: makeFleetRes({ reservationId: 'R-hold', nodeId: 'fleet_hold', leaseId: 'L-hold', sessionId: 's-hold' }),
    resourcesHeld: { gpu: 1 },
    termination: { verifiedClean: false, reconciledAfterRestart: true },
    timestamps: { createdAt: baseNow, updatedAt: baseNow, lastActivityAt: baseNow },
  }));

  // Case B: lease/admission/res.bound.leaseId consistently replaced with L-NEW while cluster.release('L-swap') awaits
  // (attempt, sessionId, reservationId stay identical!).
  await store.saveNode('p1', makeNode('fleet_swap', {
    projectId: 'p1',
    status: 'failed',
    rev: 1,
    currentAttempt: 1,
    sessionId: 's-swap',
    needs: { gpu: 1 },
    execution: { profile: 'dsh', driver: 'dsh' },
    remote: { mode: 'fleet', machineId: 'm2' },
    claim: { decisionId: 'dec-swap', leaseId: 'L-swap' },
    lease: { leaseId: 'L-swap', placement: 'fleet', brokerId: 'cluster', machines: ['m2'], resources: { gpu: 1 } },
    admission: { broker: 'cluster', leaseId: 'L-swap', resources: { gpu: 1 } },
    hostBudgetReservation: makeFleetRes({ reservationId: 'R-swap', nodeId: 'fleet_swap', leaseId: 'L-swap', sessionId: 's-swap' }),
    resourcesHeld: { gpu: 1 },
    termination: { verifiedClean: false, reconciledAfterRestart: true },
    timestamps: { createdAt: baseNow, updatedAt: baseNow, lastActivityAt: baseNow },
  }));

  // Control: pure-local terminal node past TTL.
  const localTarget = executionSnapshot({ profile: 'dsh', driver: 'dsh' });
  await store.saveNode('p1', makeNode('local_ctrl', {
    projectId: 'p1',
    status: 'failed',
    rev: 1,
    currentAttempt: 1,
    sessionId: 's-loc',
    needs: { gpu: 1 },
    execution: { profile: 'dsh', driver: 'dsh' },
    claim: { decisionId: 'dec-loc' },
    admission: { broker: 'local-pool', leaseId: 'L-loc', resources: { gpu: 1 } },
    hostBudgetReservation: {
      reservationId: 'R-loc',
      projectId: 'p1',
      nodeId: 'local_ctrl',
      requestId: 'req-loc',
      brokerId: 'local-pool',
      resources: { gpu: 1 },
      target: localTarget,
      executionFingerprint: executionFingerprint(localTarget),
      forAttempt: 1,
      baseAttempt: 0,
      baseSessionId: null,
      launchGeneration: 'gen-loc',
      createdAt: baseNow,
      state: 'external-pending',
      effectStarted: true,
      bound: { brokerId: 'local-pool', leaseId: 'L-loc', attempt: 1, sessionId: 's-loc' },
    },
    resourcesHeld: { gpu: 1 },
    timestamps: { createdAt: baseNow, updatedAt: baseNow, lastActivityAt: baseNow },
  }));

  kernel.load('p1');

  const readNode = (pid, nid) => {
    const n = store.getNode(pid, nid);
    return n ? structuredClone(n) : null;
  };
  const budget = createHostBudget({
    readProject: (pid) => structuredClone(store.getProject(pid)),
    readNodes: (pid) => structuredClone(store.listNodes(pid)),
    readNode,
    commitReservation: createHostBudgetWriter({ store, kernel }),
  });

  const orphanCalls = [];
  let injectConcurrentChanges = true;
  const fakeCluster = {
    enabled: true,
    allocate: async () => ({ ok: false }),
    release: async (leaseId) => {
      if (injectConcurrentChanges && leaseId === 'L-hold') {
        // Real kernel commit adds operator hold BEFORE old ACK returns.
        const cur = store.getNode('p1', 'fleet_hold');
        const res = await kernel.executor.commit('p1', {
          actor: { kind: 'human', id: 'operator' },
          mutations: [{
            op: 'node.update',
            nodeId: 'fleet_hold',
            basis: cur.rev,
            set: { dispatchHold: { by: 'operator', reason: 'sandbox_held', untilMs: null } },
          }],
        });
        assert.equal(res.ok, true);
      } else if (injectConcurrentChanges && leaseId === 'L-swap') {
        // Real kernel commit swaps lease/admission/res.bound.leaseId consistently to L-NEW
        // while keeping attempt, sessionId, reservationId identical.
        const cur = store.getNode('p1', 'fleet_swap');
        const res = await kernel.executor.commit('p1', {
          actor: { kind: 'system', id: 'lease-rebind' },
          mutations: [{
            op: 'node.update',
            nodeId: 'fleet_swap',
            basis: cur.rev,
            set: {
              lease: { ...cur.lease, leaseId: 'L-NEW' },
              admission: { ...cur.admission, leaseId: 'L-NEW' },
              hostBudgetReservation: {
                ...cur.hostBudgetReservation,
                bound: { ...cur.hostBudgetReservation.bound, leaseId: 'L-NEW' },
              },
            },
          }],
        });
        assert.equal(res.ok, true);
      }
      return { status: 'released', granted: 0 };
    },
    getStatus: () => ({ enabled: true }),
  };

  const limits = () => ({ maxRunningNodes: 4, resourcePools: { gpu: 4 } });
  const brokers = new Map([
    ['local-pool', createBudgetBroker({ raw: createLocalPoolBroker({ limits }), budget, readNode })],
    ['cluster', createBudgetBroker({ raw: createClusterBroker({ cluster: fakeCluster }), budget, readNode })],
  ]);
  const rawAdmission = createHostAdmission({
    store,
    kernel,
    budget,
    brokersFor: async () => brokers,
    start: async () => ({ status: 'started' }),
  });
  const hostAdmission = {
    ...rawAdmission,
    async releaseOrphanTerminal(pid, nid, expectedOwner) {
      orphanCalls.push({ pid, nid, expectedOwner, locked: store.isProjectLocked(pid) });
      return rawAdmission.releaseOrphanTerminal(pid, nid, expectedOwner);
    },
  };
  const runtime = createRuntime({
    ctx: { logger: { info() {}, warn() {}, error() {} } },
    store,
    git: null,
    onTerminated: null,
    cluster: fakeCluster,
    kernel,
    hostAdmission,
  });
  t.after(() => runtime.dispose());

  assert.equal(budget.snapshot('p1').quotaUsed.gpu, 3);

  const sweepNow = baseNow + 181_000;
  const outcomes = await runtime.sweepGhostAttempts(sweepNow);
  assert.deepEqual(outcomes.map((o) => `${o.nodeId}:${o.action}`), ['local_ctrl:terminal_released']);
  assert.deepEqual(orphanCalls.map((c) => c.nid), ['local_ctrl'], 'releaseOrphanTerminal must NOT run on held or lease-swapped fleet nodes');
  assert.equal(orphanCalls[0].locked, true, 'releaseOrphanTerminal must run INSIDE the project lock');

  // fleet_hold preserved operator hold, lease, reservation, and GPU quota.
  const holdNode = store.getNode('p1', 'fleet_hold');
  assert.equal(holdNode.dispatchHold?.by, 'operator');
  assert.equal(holdNode.dispatchHold?.reason, 'sandbox_held');
  assert.equal(holdNode.lease?.leaseId, 'L-hold');
  assert.equal(holdNode.hostBudgetReservation?.reservationId, 'R-hold');

  // fleet_swap preserved L-NEW lease, admission, reservation, and GPU quota.
  const swapNode = store.getNode('p1', 'fleet_swap');
  assert.equal(swapNode.lease?.leaseId, 'L-NEW');
  assert.equal(swapNode.admission?.leaseId, 'L-NEW');
  assert.equal(swapNode.hostBudgetReservation?.bound?.leaseId, 'L-NEW');
  assert.equal(swapNode.hostBudgetReservation?.reservationId, 'R-swap');

  assert.equal(budget.snapshot('p1').quotaUsed.gpu, 2, 'both fleet_hold and fleet_swap GPUs remain accounted');

  // While claim.leaseId on fleet_swap still disagrees with L-NEW (contradictory lease identity!),
  // another sweep MUST STILL hold fleet_swap without releasing or clearing it!
  injectConcurrentChanges = false;
  const outcomesConflict = await runtime.sweepGhostAttempts(sweepNow + 500);
  assert.deepEqual(outcomesConflict, [], 'contradictory claim.leaseId vs lease/admission/bound must stay held');
  assert.equal(store.getNode('p1', 'fleet_swap').lease?.leaseId, 'L-NEW');
  assert.equal(budget.snapshot('p1').quotaUsed.gpu, 2);

  // Positive control: legitimately align claim.leaseId to L-NEW via kernel commit,
  // then releasing L-NEW settles fleet_swap under lock cleanly.
  const preAlign = store.getNode('p1', 'fleet_swap');
  const alignRes = await kernel.executor.commit('p1', {
    actor: { kind: 'system', id: 'lease-rebind' },
    mutations: [{
      op: 'node.put',
      nodeId: 'fleet_swap',
      node: { ...preAlign, claim: { ...preAlign.claim, leaseId: 'L-NEW' } },
    }],
  });
  assert.equal(alignRes.ok, true);

  const outcomes2 = await runtime.sweepGhostAttempts(sweepNow + 1_000);
  assert.deepEqual(outcomes2.map((o) => `${o.nodeId}:${o.action}`), ['fleet_swap:terminal_released']);
  const swapCall = orphanCalls.find((c) => c.nid === 'fleet_swap');
  assert.ok(swapCall && swapCall.locked === true && swapCall.expectedOwner.expectedLeaseId === 'L-NEW');
  assert.equal(store.getNode('p1', 'fleet_swap').lease, undefined);
  assert.equal(store.getNode('p1', 'fleet_swap').hostBudgetReservation, undefined);
  assert.equal(budget.snapshot('p1').quotaUsed.gpu, 1, 'only operator-held fleet_hold GPU remains');
});

test('10b. Sweep rejects non-coordinator ACKs ({ok:true,status:pending}), protects planned hostBudgetGate on cold start, and clears planned fleet lease+resourcesHeld completely once confirmed', async (t) => {
  const root = makeTmp('b3a-r3-10b-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const cfg = storeConfig(root);
  const store = await openStore(storeContext(memoryDomain(), cfg));
  t.after(() => store.close());
  const kernel = createKernel({ store });

  const baseNow = 3_000_000;
  await store.saveProject(makeProject('p1', {
    revision: 1,
    config: {
      maxRunningNodes: 4,
      resourcePools: { gpu: 4 },
      reservationNoEffectTtlMinutes: 5,
      terminalReservationTtlMinutes: 2,
    },
  }));

  const target = executionSnapshot({ profile: 'dsh', driver: 'dsh' });
  const fp = executionFingerprint(target);
  const makeRes = ({ id, nodeId, brokerId, leaseId, effectStarted }) => ({
    reservationId: id,
    projectId: 'p1',
    nodeId,
    requestId: `req-${id}`,
    brokerId,
    resources: { gpu: 1 },
    target,
    executionFingerprint: fp,
    forAttempt: 1,
    baseAttempt: 0,
    baseSessionId: null,
    launchGeneration: `gen-${id}`,
    createdAt: baseNow,
    state: 'bound',
    effectStarted,
    bound: { brokerId, leaseId, attempt: 1, sessionId: `sess-${id}` },
  });

  // 1) Terminal fleet node to test `{ ok: true, status: 'pending' }` rejection.
  await store.saveNode('p1', makeNode('term_fleet', {
    projectId: 'p1',
    status: 'failed',
    rev: 1,
    currentAttempt: 1,
    sessionId: 'sess-R-tf',
    needs: { gpu: 1 },
    execution: { profile: 'dsh', driver: 'dsh' },
    remote: { mode: 'fleet', machineId: 'm2' },
    claim: { decisionId: 'dec-tf', leaseId: 'L-tf' },
    lease: { leaseId: 'L-tf', placement: 'fleet', brokerId: 'cluster', machines: ['m2'], resources: { gpu: 1 } },
    admission: { broker: 'cluster', leaseId: 'L-tf', resources: { gpu: 1 } },
    hostBudgetReservation: makeRes({ id: 'R-tf', nodeId: 'term_fleet', brokerId: 'cluster', leaseId: 'L-tf', effectStarted: true }),
    resourcesHeld: { gpu: 1 },
    termination: { verifiedClean: false, reconciledAfterRestart: true },
    timestamps: { createdAt: baseNow, updatedAt: baseNow, lastActivityAt: baseNow },
  }));

  // 2) Planned fleet node (bound, effectStarted=false) with lease + resourcesHeld.
  await store.saveNode('p1', makeNode('plan_fleet', {
    projectId: 'p1',
    status: 'planned',
    rev: 1,
    currentAttempt: 0,
    sessionId: null,
    needs: { gpu: 1 },
    execution: { profile: 'dsh', driver: 'dsh' },
    remote: { mode: 'fleet', machineId: 'm2' },
    claim: { decisionId: 'dec-pf', leaseId: 'L-pf' },
    lease: { leaseId: 'L-pf', placement: 'fleet', brokerId: 'cluster', machines: ['m2'], resources: { gpu: 1 } },
    admission: { broker: 'cluster', leaseId: 'L-pf', resources: { gpu: 1 } },
    hostBudgetReservation: {
      ...makeRes({ id: 'R-pf', nodeId: 'plan_fleet', brokerId: 'cluster', leaseId: 'L-pf', effectStarted: false }),
      bound: { brokerId: 'cluster', leaseId: 'L-pf' },
    },
    resourcesHeld: { gpu: 1 },
    timestamps: { createdAt: baseNow, updatedAt: baseNow, lastActivityAt: baseNow },
  }));

  // 3) Planned local node with hostBudgetGate=HOST_EFFECTS_UNCONFIRMED on cold start.
  await store.saveNode('p1', makeNode('plan_gated', {
    projectId: 'p1',
    status: 'planned',
    rev: 1,
    currentAttempt: 0,
    sessionId: null,
    needs: { gpu: 1 },
    execution: { profile: 'dsh', driver: 'dsh' },
    claim: { decisionId: 'dec-pg', leaseId: 'L-pg' },
    admission: { broker: 'local-pool', leaseId: 'L-pg', resources: { gpu: 1 } },
    hostBudgetReservation: {
      ...makeRes({ id: 'R-pg', nodeId: 'plan_gated', brokerId: 'local-pool', leaseId: 'L-pg', effectStarted: false }),
      bound: { brokerId: 'local-pool', leaseId: 'L-pg' },
    },
    hostBudgetGate: { code: 'HOST_EFFECTS_UNCONFIRMED', at: baseNow },
    timestamps: { createdAt: baseNow, updatedAt: baseNow, lastActivityAt: baseNow },
  }));

  // 4) Pure-local planned no-effect control (no gate, no cluster/fleet).
  await store.saveNode('p1', makeNode('plan_local_ctrl', {
    projectId: 'p1',
    status: 'planned',
    rev: 1,
    currentAttempt: 0,
    sessionId: null,
    needs: { gpu: 1 },
    execution: { profile: 'dsh', driver: 'dsh' },
    claim: { decisionId: 'dec-pl', leaseId: 'L-pl' },
    admission: { broker: 'local-pool', leaseId: 'L-pl', resources: { gpu: 1 } },
    hostBudgetReservation: {
      ...makeRes({ id: 'R-pl', nodeId: 'plan_local_ctrl', brokerId: 'local-pool', leaseId: 'L-pl', effectStarted: false }),
      bound: { brokerId: 'local-pool', leaseId: 'L-pl' },
    },
    timestamps: { createdAt: baseNow, updatedAt: baseNow, lastActivityAt: baseNow },
  }));

  kernel.load('p1');

  let clusterReply = { ok: true, status: 'pending' };
  const fakeCluster = {
    enabled: true,
    allocate: async () => ({ ok: false }),
    release: async () => clusterReply,
    getStatus: () => ({ enabled: true }),
  };

  const readNode = (pid, nid) => {
    const n = store.getNode(pid, nid);
    return n ? structuredClone(n) : null;
  };
  const budget = createHostBudget({
    readProject: (pid) => structuredClone(store.getProject(pid)),
    readNodes: (pid) => structuredClone(store.listNodes(pid)),
    readNode,
    commitReservation: createHostBudgetWriter({ store, kernel }),
  });
  const limits = () => ({ maxRunningNodes: 4, resourcePools: { gpu: 4 } });
  const brokers = new Map([
    ['local-pool', createBudgetBroker({ raw: createLocalPoolBroker({ limits }), budget, readNode })],
    ['cluster', createBudgetBroker({ raw: createClusterBroker({ cluster: fakeCluster }), budget, readNode })],
  ]);
  const hostAdmission = createHostAdmission({
    store,
    kernel,
    budget,
    brokersFor: async () => brokers,
    start: async () => ({ status: 'started' }),
  });
  const runtime = createRuntime({
    ctx: { logger: { info() {}, warn() {}, error() {} } },
    store,
    git: null,
    onTerminated: null,
    cluster: fakeCluster,
    kernel,
    hostAdmission,
  });
  t.after(() => runtime.dispose());

  assert.equal(budget.snapshot('p1').quotaUsed.gpu, 4);

  // Round 1: cluster returns `{ ok: true, status: 'pending' }` (NOT valid coordinator confirmation!).
  // Only pure-local ungated control `plan_local_ctrl` is swept; term_fleet, plan_fleet, AND plan_gated MUST ALL survive!
  const sweepNow = baseNow + 310_000;
  const r1 = await runtime.sweepGhostAttempts(sweepNow);
  assert.deepEqual(r1.map((o) => `${o.nodeId}:${o.action}`), ['plan_local_ctrl:no_effect_released']);
  assert.equal(store.getNode('p1', 'plan_local_ctrl').hostBudgetReservation, undefined);
  assert.equal(store.getNode('p1', 'term_fleet').lease?.leaseId, 'L-tf');
  assert.equal(store.getNode('p1', 'term_fleet').hostBudgetReservation?.reservationId, 'R-tf');
  assert.equal(store.getNode('p1', 'plan_fleet').lease?.leaseId, 'L-pf');
  assert.equal(store.getNode('p1', 'plan_fleet').hostBudgetReservation?.reservationId, 'R-pf');
  assert.deepEqual(store.getNode('p1', 'plan_fleet').resourcesHeld, { gpu: 1 });
  assert.equal(store.getNode('p1', 'plan_gated').hostBudgetReservation?.reservationId, 'R-pg');
  assert.equal(store.getNode('p1', 'plan_gated').hostBudgetGate?.code, 'HOST_EFFECTS_UNCONFIRMED');
  assert.equal(budget.snapshot('p1').quotaUsed.gpu, 3);

  // Round 2: cluster returns strict coordinator confirmation `{ status: 'released', granted: 0 }`.
  // Both plan_fleet AND term_fleet clear ALL ownership (including lease + resourcesHeld!), while plan_gated STILL stays held!
  clusterReply = { status: 'released', granted: 0 };
  const r2 = await runtime.sweepGhostAttempts(sweepNow + 1_000);
  assert.deepEqual(
    r2.map((o) => `${o.nodeId}:${o.action}`).sort(),
    ['plan_fleet:no_effect_released', 'term_fleet:terminal_released'],
  );
  const afterPlanFleet = store.getNode('p1', 'plan_fleet');
  assert.equal(afterPlanFleet.hostBudgetReservation, undefined);
  assert.equal(afterPlanFleet.lease, undefined, 'planned fleet lease MUST be cleared after confirmed release');
  assert.equal(afterPlanFleet.resourcesHeld, undefined, 'planned fleet resourcesHeld MUST be cleared after confirmed release');
  assert.equal(afterPlanFleet.claim, undefined);
  assert.equal(afterPlanFleet.admission, undefined);

  assert.equal(store.getNode('p1', 'term_fleet').lease, undefined);
  assert.equal(store.getNode('p1', 'term_fleet').hostBudgetReservation, undefined);
  assert.equal(store.getNode('p1', 'plan_gated').hostBudgetReservation?.reservationId, 'R-pg', 'cold gated local planned node stays protected');
  assert.equal(budget.snapshot('p1').quotaUsed.gpu, 1, 'only plan_gated GPU remains; both fleet nodes returned to 0');
});

test('10c. Startup reconcile rejects admission.forAttempt mismatch, sandbox.cancelRequested, missing reservation sessionId, and claim.leaseId conflict while clearing fully aligned control cleanly', async (t) => {
  const root = makeTmp('b3a-r3-10c-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const domainFile = path.join(root, 'domain.json');
  const cfg = storeConfig(root);

  const s1 = await openStore(storeContext(createJsonFileDomain(domainFile), cfg));
  const k1 = createKernel({ store: s1 });
  await s1.saveProject(makeProject('p1', { revision: 1 }));

  const baseClean = (id, overrides = {}) => makeNode(id, {
    projectId: 'p1',
    status: 'completed',
    rev: 1,
    currentAttempt: 2,
    sessionId: 's2',
    execution: { driver: 'dsh', sandboxProfile: 'pclab19' },
    claim: { decisionId: `dec-${id}`, leaseId: `adm-${id}` },
    admission: { broker: 'sandbox-admission', leaseId: `adm-${id}`, profile: 'pclab19', forAttempt: 2 },
    hostBudgetReservation: {
      reservationId: `res-${id}`,
      forAttempt: 2,
      bound: { attempt: 2, sessionId: 's2', leaseId: `adm-${id}` },
    },
    resourcesHeld: { gpu: 1 },
    attempts: [{ attempt: 2, sessionId: 's2', startedAt: 100, endedAt: 200, status: 'completed' }],
    sandbox: {
      backend: 'opensandbox',
      profile: 'pclab19',
      bindingId: `b-${id}`,
      attempt: 2,
      sessionId: 's2',
      state: 'released',
      verifiedClean: true,
      operations: {},
    },
    ...overrides,
  });

  // 1) Real sandbox broker writes `admission.forAttempt = 1` (stale vs attempt 2).
  await s1.saveNode('p1', baseClean('bad_for_attempt', {
    admission: { broker: 'sandbox-admission', leaseId: 'adm-bad_for_attempt', profile: 'pclab19', forAttempt: 1 },
  }));

  // 2) sandbox.cancelRequested === true (blocked by sandbox-state.js:32).
  await s1.saveNode('p1', baseClean('cancel_requested', {
    sandbox: {
      backend: 'opensandbox',
      profile: 'pclab19',
      bindingId: 'b-cancel_requested',
      attempt: 2,
      sessionId: 's2',
      state: 'released',
      verifiedClean: true,
      cancelRequested: true,
      operations: {},
    },
  }));

  // 3) Reservation present, but node/bound/sandbox ALL lack sessionId.
  const noSession = baseClean('no_session');
  delete noSession.sessionId;
  delete noSession.hostBudgetReservation.bound.sessionId;
  delete noSession.sandbox.sessionId;
  delete noSession.attempts[0].sessionId;
  await s1.saveNode('p1', noSession);

  // 4) claim.leaseId disagrees with admission.leaseId.
  await s1.saveNode('p1', baseClean('claim_lease_mismatch', {
    claim: { decisionId: 'dec-clm', leaseId: 'adm-OLD-OTHER' },
  }));

  // 5) Positive control: every single field aligned -> MUST clear logical ownership cleanly!
  await s1.saveNode('p1', baseClean('aligned_clean'));

  k1.load('p1');
  const rec1 = await reconcileRunningNodes({ store: s1, kernel: k1 });
  assert.deepEqual(
    rec1.sort(),
    ['p1/aligned_clean', 'p1/bad_for_attempt', 'p1/cancel_requested', 'p1/claim_lease_mismatch', 'p1/no_session'],
  );

  for (const id of ['bad_for_attempt', 'cancel_requested', 'no_session', 'claim_lease_mismatch']) {
    const n = s1.getNode('p1', id);
    assert.equal(n.status, 'completed');
    assert.equal(n.termination?.verifiedClean, false, `${id} must NOT be verifiedClean`);
    assert.ok(n.claim && n.admission && n.hostBudgetReservation, `${id} must retain claim/admission/reservation`);
    assert.ok(n.sandboxGate, `${id} must stamp sandboxGate`);
  }

  const good = s1.getNode('p1', 'aligned_clean');
  assert.equal(good.status, 'completed');
  assert.equal(good.claim, undefined);
  assert.equal(good.admission, undefined);
  assert.equal(good.hostBudgetReservation, undefined);
  assert.equal(good.resourcesHeld, undefined);
  assert.equal(good.sandboxGate, undefined);

  const ev1 = s1.getProject('p1').counters.eventSeq;
  const wal1 = s1.walLatestSeq('p1').count;
  await s1.close();

  // Second restart on real disk file: 100% idempotent, ZERO new events/WAL!
  const s2 = await openStore(storeContext(createJsonFileDomain(domainFile), cfg));
  t.after(() => s2.close());
  const k2 = createKernel({ store: s2 });
  k2.load('p1');
  assert.deepEqual(await reconcileRunningNodes({ store: s2, kernel: k2 }), []);
  assert.equal(s2.getProject('p1').counters.eventSeq, ev1);
  assert.equal(s2.walLatestSeq('p1').count, wal1);
});

test('10d. Migration partial failure keeps single commit point + retryable cleanup across nodes/runs/cycles, dual-key delete never resurrects old, ambiguous p___orphan stays unowned across project deletion, and conflict bytes are protected on read/write/delete', async (t) => {
  const root = makeTmp('b3a-r3-10d-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Part 1: Migration partial failure on nodes, runs, cycles + dual-key delete non-resurrection.
  const migFile = path.join(root, 'mig.json');
  const migCfg = storeConfig(path.join(root, 'mig-cfg'));
  const seed = createJsonFileDomain(migFile);
  await seed.table('projects').put('p__child', makeProject('p__child', { revision: 1 }));
  await seed.table('nodes').put('p__child__n', makeNode('n', { projectId: 'p__child', title: 'old', rev: 1 }));
  await seed.table('runs').put('p__child__r1', { projectId: 'p__child', id: 'r1', status: 'running', startedAt: 10 });
  await seed.table('cycles').put('p__child__c1', { projectId: 'p__child', id: 'c1', status: 'running', startedAt: 10 });
  await seed.close();

  const rawMig = createJsonFileDomain(migFile);
  let deleteHook = null;
  const wrapDom = (raw) => ({
    ...raw,
    table(name) {
      const tbl = raw.table(name);
      if (!['nodes', 'runs', 'cycles'].includes(name)) return tbl;
      return {
        ...tbl,
        delete: (key) => (deleteHook ? deleteHook(name, key, () => tbl.delete(key)) : tbl.delete(key)),
      };
    },
  });

  const s1 = await openStore(storeContext(wrapDom(rawMig), migCfg));
  const k1 = createKernel({ store: s1 });
  k1.load('p__child');

  // Reject legacy key deletes during saveNode/saveRun/saveCycle (put k2 succeeds!).
  deleteHook = (tbl, key, next) => {
    if (key.startsWith('p__child__')) return Promise.reject(new Error(`legacy delete refused on ${tbl}:${key}`));
    return next();
  };
  await s1.saveNode('p__child', makeNode('n', { projectId: 'p__child', title: 'new', rev: 2 }));
  await s1.saveRun('p__child', { projectId: 'p__child', id: 'r1', status: 'completed', startedAt: 10 });
  await s1.saveCycle('p__child', { projectId: 'p__child', id: 'c1', status: 'completed', startedAt: 10 });

  // Immediately consistent across get, list, projection (NO projection.load!), and WAL!
  assert.equal(s1.getNode('p__child', 'n')?.title, 'new');
  assert.deepEqual(s1.listNodes('p__child').map((n) => n.title), ['new']);
  assert.equal(k1.projection.getNode('p__child', 'n')?.title, 'new');
  assert.equal(s1.getRun('p__child', 'r1')?.status, 'completed');
  assert.deepEqual(s1.listRuns('p__child', 10).map((r) => r.status), ['completed']);
  assert.deepEqual(s1.listCycles('p__child', 10).map((c) => c.status), ['completed']);
  const walTitles1 = s1.walQuery({ projectId: 'p__child' }).entries.map((e) => e.payload?.after?.title ?? e.payload?.title);
  assert.deepEqual(walTitles1, ['old', 'new'], 'WAL must contain snapshot:old AND update:new');
  assert.equal(s1.writeStats().pendingLegacyCleanup.length, 3);

  // Dual-key deleteNode partial failure #1: legacy delete rejects -> k2 ('new') stays intact, NO resurrection of 'old'!
  await assert.rejects(s1.deleteNode('p__child', 'n'), /legacy delete refused/);
  assert.equal(s1.getNode('p__child', 'n')?.title, 'new');
  assert.deepEqual(s1.listNodes('p__child').map((n) => n.title), ['new']);
  assert.equal(k1.projection.getNode('p__child', 'n')?.title, 'new');

  // Dual-key deleteNode partial failure #2: legacy delete succeeds, k2 delete rejects -> still 'new', NO resurrection of 'old'!
  deleteHook = (tbl, key, next) => {
    if (tbl === 'nodes' && key.startsWith('k2_')) return Promise.reject(new Error('k2 delete refused'));
    return next();
  };
  await assert.rejects(s1.deleteNode('p__child', 'n'), /k2 delete refused/);
  assert.equal(rawMig.table('nodes').get('p__child__n'), undefined, 'legacy key was removed first');
  assert.equal(s1.getNode('p__child', 'n')?.title, 'new', 'v2 key still intact; old never resurrected');
  assert.deepEqual(s1.listNodes('p__child').map((n) => n.title), ['new']);
  assert.equal(k1.projection.getNode('p__child', 'n')?.title, 'new');

  // Close with hook cleared flushes remaining pending legacy run/cycle cleanups; reopen sees 'new' and zero legacy keys!
  deleteHook = null;
  await s1.close();

  const rawMig2 = createJsonFileDomain(migFile);
  assert.equal(rawMig2.table('nodes').get('p__child__n'), undefined);
  assert.equal(rawMig2.table('runs').get('p__child__r1'), undefined, 'retryable legacy run cleanup succeeded on close');
  assert.equal(rawMig2.table('cycles').get('p__child__c1'), undefined, 'retryable legacy cycle cleanup succeeded on close');
  const s2 = await openStore(storeContext(rawMig2, migCfg));
  t.after(() => s2.close());
  assert.equal(s2.getNode('p__child', 'n')?.title, 'new');
  assert.equal(s2.getRun('p__child', 'r1')?.status, 'completed');
  assert.deepEqual(s2.listCycles('p__child', 10).map((c) => c.status), ['completed']);
  assert.deepEqual(
    s2.walQuery({ projectId: 'p__child' }).entries.map((e) => e.payload?.after?.title ?? e.payload?.title),
    ['old', 'new'],
  );
  // Final deleteNode succeeds cleanly when unblocked.
  await s2.deleteNode('p__child', 'n');
  assert.equal(s2.getNode('p__child', 'n'), undefined);

  // Part 2: Ambiguous `p___orphan` without metadata MUST stay unowned after deleting `p` AND deleting `p_`.
  const ambFile = path.join(root, 'amb.json');
  const ambCfg = storeConfig(path.join(root, 'amb-cfg'));
  const ambSeed = createJsonFileDomain(ambFile);
  await ambSeed.table('projects').put('p', makeProject('p'));
  await ambSeed.table('projects').put('p_', makeProject('p_'));
  await ambSeed.table('nodes').put('p___orphan', { title: 'unproven-orphan', status: 'planned' });
  // Part 3: Conflicting canonical records (projectId:'other') on p__n, p__r, p__c.
  await ambSeed.table('nodes').put('p__n', { id: 'n', projectId: 'other', title: 'foreign-node' });
  await ambSeed.table('runs').put('p__r', { id: 'r', projectId: 'other', status: 'completed', startedAt: 5 });
  await ambSeed.table('cycles').put('p__c', { id: 'c', projectId: 'other', status: 'completed', startedAt: 5 });
  await ambSeed.close();

  const sa1 = await openStore(storeContext(createJsonFileDomain(ambFile), ambCfg));
  assert.equal(sa1.getNode('p', '_orphan'), undefined);
  assert.equal(sa1.getNode('p_', 'orphan'), undefined);
  assert.equal(sa1.getNode('p', 'n'), undefined);

  // Protect conflict bytes across save AND delete on nodes, runs, cycles!
  await assert.rejects(
    sa1.saveNode('p', makeNode('n', { projectId: 'p', title: 'overwrite-attempt' })),
    (e) => e?.code === 'storage_ownership_conflict',
  );
  await assert.rejects(
    sa1.deleteNode('p', 'n'),
    (e) => e?.code === 'storage_ownership_conflict',
  );
  await assert.rejects(
    sa1.saveRun('p', { id: 'r', projectId: 'p', status: 'running', startedAt: 99 }),
    (e) => e?.code === 'storage_ownership_conflict',
  );
  await assert.rejects(
    sa1.saveCycle('p', { id: 'c', projectId: 'p', status: 'running', startedAt: 99 }),
    (e) => e?.code === 'storage_ownership_conflict',
  );

  // Deleting `p` MUST NOT hand `p___orphan` to `p_` AND MUST preserve conflicting `p__n`/`p__r`/`p__c`!
  await sa1.deleteProject('p');
  assert.equal(sa1.getNode('p_', 'orphan'), undefined, 'deleting p must NOT assign p___orphan to p_');
  await sa1.close();

  const sa2 = await openStore(storeContext(createJsonFileDomain(ambFile), ambCfg));
  assert.equal(sa2.getNode('p_', 'orphan'), undefined, 'reopen must NOT assign p___orphan to p_');
  assert.deepEqual(sa2.listNodes('p_'), [], 'reopened p_ list must NOT include p___orphan');
  await sa2.deleteProject('p_');
  await sa2.close();

  const verifyRaw = createJsonFileDomain(ambFile);
  t.after(() => verifyRaw.close());
  assert.equal(verifyRaw.table('nodes').get('p___orphan')?.title, 'unproven-orphan', 'ambiguous record survives both project deletes');
  assert.equal(verifyRaw.table('nodes').get('p__n')?.title, 'foreign-node', 'conflicting node bytes untouched on disk');
  assert.equal(verifyRaw.table('runs').get('p__r')?.projectId, 'other', 'conflicting run bytes untouched on disk');
  assert.equal(verifyRaw.table('cycles').get('p__c')?.projectId, 'other', 'conflicting cycle bytes untouched on disk');
});

test('10e. Concurrent deleteProject + saveProject + saveNode keeps index, projection, committed snapshot, and WAL consistent with disk WITHOUT manual projection.load across both delete success and delete failure', async (t) => {
  const root = makeTmp('b3a-r3-10e-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  async function runScenario(label, shouldFailDelete) {
    const file = path.join(root, `${label}.json`);
    const cfg = storeConfig(path.join(root, `${label}-cfg`));
    const seed = createJsonFileDomain(file);
    await seed.table('projects').put('p', makeProject('p', { revision: 1 }));
    await seed.table('nodes').put('p__n', makeNode('n', { projectId: 'p', title: 'old', rev: 1 }));
    await seed.close();

    const raw = createJsonFileDomain(file);
    const gate = deferred();
    const deleteEntered = deferred();
    let intercepted = false;
    const dom = {
      ...raw,
      table(name) {
        const tbl = raw.table(name);
        if (name !== 'nodes') return tbl;
        return {
          ...tbl,
          delete: async (key) => {
            if (!intercepted && key === 'p__n') {
              intercepted = true;
              deleteEntered.resolve();
              await gate.promise;
              if (shouldFailDelete) throw new Error('simulated old delete failure');
            }
            return tbl.delete(key);
          },
        };
      },
    };

    const s1 = await openStore(storeContext(dom, cfg));
    const k1 = createKernel({ store: s1 });
    k1.load('p');
    assert.equal(k1.projection.getNode('p', 'n')?.title, 'old');

    // Start deleteProject('p'), wait until old nodes.delete is paused, then fire saveProject + saveNode('fresh') concurrently!
    const pDel = s1.deleteProject('p');
    await deleteEntered.promise;
    const pSaveProj = s1.saveProject(makeProject('p', { revision: 2 }));
    const pSaveNode = s1.saveNode('p', makeNode('n', { projectId: 'p', title: 'fresh', rev: 2 }));

    gate.resolve();
    if (shouldFailDelete) {
      await assert.rejects(pDel, /simulated old delete failure/);
      await Promise.all([pSaveProj, pSaveNode]);
    } else {
      await Promise.all([pDel, pSaveProj, pSaveNode]);
    }

    // Assert WITHOUT calling k1.projection.load('p')!
    assert.equal(s1.getNode('p', 'n')?.title, 'fresh', `${label}: getNode must be fresh`);
    assert.deepEqual(s1.listNodes('p').map((n) => n.title), ['fresh'], `${label}: listNodes must be fresh`);
    assert.equal(k1.projection.getNode('p', 'n')?.title, 'fresh', `${label}: live projection.getNode must be fresh without manual load`);
    assert.deepEqual(k1.projection.listNodes('p').map((n) => n.title), ['fresh'], `${label}: live projection.listNodes must be fresh`);

    const walEntries1 = s1.walQuery({ projectId: 'p' }).entries;
    assert.ok(walEntries1.length >= 1, `${label}: WAL must record recreated fresh state`);
    const lastWalTitle1 = walEntries1[walEntries1.length - 1].payload?.after?.title
      ?? walEntries1[walEntries1.length - 1].payload?.title;
    assert.equal(lastWalTitle1, 'fresh', `${label}: WAL tail must end at fresh`);
    if (shouldFailDelete) {
      // Failed delete never reached wal.deleteProject, so WAL must preserve old -> fresh continuity.
      const titles = walEntries1.map((e) => e.payload?.after?.title ?? e.payload?.title);
      assert.deepEqual(titles, ['old', 'fresh'], `${label}: failed-delete WAL preserves old->fresh`);
    } else {
      // Succeeded delete wiped old WAL, so recreated project starts cleanly at fresh.
      assert.deepEqual(walEntries1.map((e) => e.kind), ['node.created'], `${label}: succeeded-delete WAL starts cleanly at created(fresh)`);
    }

    await s1.close();

    // Reopen from real JSON file & SQLite WAL: must match live state 100%!
    const s2 = await openStore(storeContext(createJsonFileDomain(file), cfg));
    t.after(() => s2.close());
    assert.equal(s2.getNode('p', 'n')?.title, 'fresh');
    assert.deepEqual(s2.listNodes('p').map((n) => n.title), ['fresh']);
    assert.deepEqual(
      s2.walQuery({ projectId: 'p' }).entries.map((e) => ({ kind: e.kind, title: e.payload?.after?.title ?? e.payload?.title })),
      walEntries1.map((e) => ({ kind: e.kind, title: e.payload?.after?.title ?? e.payload?.title })),
    );
  }

  await runScenario('delete-succeeds', false);
  await runScenario('delete-fails', true);
});

// ============================================================================
// 11. Batch 3a-r4 regressions (P1 #1 - #4)
// ============================================================================

test('11a. Incoming cross-project record ownership is rejected BEFORE redo event append on kernel commit and on direct saveNode/saveRun/saveCycle, while missing projectId stays compatible', async (t) => {
  const root = makeTmp('b3a-r4-11a-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const file = path.join(root, 'cross.json');
  const cfg = storeConfig(root);
  const s1 = await openStore(storeContext(createJsonFileDomain(file), cfg));
  const k1 = createKernel({ store: s1 });

  await s1.saveProject(makeProject('auto-capped-p', { revision: 0 }));
  await s1.saveNode('auto-capped-p', makeNode('n', { projectId: 'auto-capped-p', title: 'original', rev: 1 }));
  k1.load('auto-capped-p');

  // 1) kernel.executor.commit with node.put carrying foreign projectId MUST reject BEFORE writing ANY redo event!
  const orig = s1.getNode('auto-capped-p', 'n');
  await assert.rejects(
    k1.executor.commit('auto-capped-p', {
      actor: { kind: 'system', id: 'test' },
      mutations: [{ op: 'node.put', nodeId: 'n', node: { ...orig, projectId: 'auto-cap-p', title: 'cross' } }],
    }),
    (e) => e?.code === 'storage_ownership_conflict',
  );
  assert.equal(s1.getProject('auto-capped-p').counters.eventSeq, 0, 'eventSeq must NOT advance on rejected commit');
  assert.deepEqual(s1.readEventsAfter('auto-capped-p', 0), [], 'ZERO redo events written to SQLite');
  assert.deepEqual(await k1.executor.recover('auto-capped-p'), { redone: 0, discarded: 0 });
  assert.equal(s1.getNode('auto-capped-p', 'n')?.title, 'original');
  assert.deepEqual(s1.listNodes('auto-capped-p').map((n) => n.title), ['original']);
  assert.equal(k1.projection.getNode('auto-capped-p', 'n')?.title, 'original');

  // 2) kernel.executor.commit with node.update setting foreign projectId ALSO rejects BEFORE redo!
  await assert.rejects(
    k1.executor.commit('auto-capped-p', {
      actor: { kind: 'system', id: 'test' },
      mutations: [{ op: 'node.update', nodeId: 'n', set: { projectId: 'auto-cap-p' } }],
    }),
    (e) => e?.code === 'storage_ownership_conflict',
  );
  assert.deepEqual(s1.readEventsAfter('auto-capped-p', 0), []);

  // 3) kernel.executor.commit with run.put / cycle.put carrying foreign projectId ALSO rejects BEFORE redo!
  await assert.rejects(
    k1.executor.commit('auto-capped-p', {
      actor: { kind: 'system', id: 'test' },
      mutations: [{ op: 'run.put', run: { id: 'r-bad', projectId: 'auto-cap-p', status: 'running', startedAt: 10 } }],
    }),
    (e) => e?.code === 'storage_ownership_conflict',
  );
  await assert.rejects(
    k1.executor.commit('auto-capped-p', {
      actor: { kind: 'system', id: 'test' },
      mutations: [{ op: 'cycle.put', cycle: { id: 'c-bad', projectId: 'auto-cap-p', status: 'running', startedAt: 10 } }],
    }),
    (e) => e?.code === 'storage_ownership_conflict',
  );
  assert.deepEqual(s1.readEventsAfter('auto-capped-p', 0), []);

  // 4) Direct store.saveNode / saveRun / saveCycle with foreign projectId reject without polluting disk/index/WAL!
  await assert.rejects(
    s1.saveNode('auto-capped-p', makeNode('n-direct', { projectId: 'auto-cap-p', title: 'bad' })),
    (e) => e?.code === 'storage_ownership_conflict',
  );
  await assert.rejects(
    s1.saveRun('auto-capped-p', { id: 'r-direct', projectId: 'auto-cap-p', status: 'running', startedAt: 10 }),
    (e) => e?.code === 'storage_ownership_conflict',
  );
  await assert.rejects(
    s1.saveCycle('auto-capped-p', { id: 'c-direct', projectId: 'auto-cap-p', status: 'running', startedAt: 10 }),
    (e) => e?.code === 'storage_ownership_conflict',
  );
  assert.equal(s1.getNode('auto-capped-p', 'n-direct'), undefined);
  assert.equal(s1.getRun('auto-capped-p', 'r-direct'), undefined);
  assert.deepEqual(s1.listCycles('auto-capped-p', 10), []);

  // 5) Subsequent legitimate kernel commit AND missing-projectId records both succeed cleanly and survive reopen!
  const goodRes = await k1.executor.commit('auto-capped-p', {
    actor: { kind: 'system', id: 'test' },
    mutations: [{ op: 'node.put', nodeId: 'n', node: { ...orig, projectId: 'auto-capped-p', title: 'legit-update' } }],
  });
  assert.equal(goodRes.ok, true);
  assert.equal(s1.getNode('auto-capped-p', 'n')?.title, 'legit-update');
  await s1.saveNode('auto-capped-p', makeNode('no-pid', { title: 'omitted-projectId-ok' }));
  await s1.saveRun('auto-capped-p', { id: 'r-ok', status: 'completed', startedAt: 20 });
  await s1.saveCycle('auto-capped-p', { id: 'c-ok', status: 'completed', startedAt: 20 });
  await s1.close();

  const s2 = await openStore(storeContext(createJsonFileDomain(file), cfg));
  t.after(() => s2.close());
  assert.equal(s2.getNode('auto-capped-p', 'n')?.title, 'legit-update');
  assert.equal(s2.getNode('auto-capped-p', 'no-pid')?.title, 'omitted-projectId-ok');
  assert.equal(s2.getRun('auto-capped-p', 'r-ok')?.status, 'completed');
  assert.deepEqual(s2.listCycles('auto-capped-p', 10).map((c) => c.id), ['c-ok']);
});

test('11b. Single legacy key delete (no k2 on disk) commits on real legacy delete without issuing spurious k2 delete, across both success and failure + cold reopen + WAL', async (t) => {
  const root = makeTmp('b3a-r4-11b-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Case 1: Only legacy key `p__child__n = LEGACY` exists on disk; k2_* delete is wired to throw -> deleteNode MUST succeed!
  const file1 = path.join(root, 'single-ok.json');
  const cfg1 = storeConfig(path.join(root, 'cfg1'));
  const seed1 = createJsonFileDomain(file1);
  await seed1.table('projects').put('p__child', makeProject('p__child', { revision: 1 }));
  await seed1.table('nodes').put('p__child__n', makeNode('n', { projectId: 'p__child', title: 'LEGACY', rev: 1 }));
  await seed1.close();

  const raw1 = createJsonFileDomain(file1);
  let k2DeleteCalls = 0;
  const dom1 = {
    ...raw1,
    table(name) {
      const tbl = raw1.table(name);
      if (name !== 'nodes') return tbl;
      return {
        ...tbl,
        delete: (key) => {
          if (key.startsWith('k2_')) {
            k2DeleteCalls += 1;
            return Promise.reject(new Error('non-existent k2 delete must NOT be called'));
          }
          return tbl.delete(key);
        },
      };
    },
  };

  const s1 = await openStore(storeContext(dom1, cfg1));
  const k1 = createKernel({ store: s1 });
  k1.load('p__child');
  assert.equal(k1.projection.getNode('p__child', 'n')?.title, 'LEGACY');

  await s1.deleteNode('p__child', 'n');
  assert.equal(k2DeleteCalls, 0, 'must NOT issue spurious delete on non-existent k2 key');
  assert.equal(s1.getNode('p__child', 'n'), undefined);
  assert.deepEqual(s1.listNodes('p__child'), []);
  assert.equal(k1.projection.getNode('p__child', 'n'), undefined);
  assert.deepEqual(
    s1.walQuery({ projectId: 'p__child' }).entries.map((e) => e.kind),
    ['node.snapshot', 'node.removed'],
    'WAL must record both pre-delete snapshot and node.removed',
  );
  await s1.close();

  const s1Reopen = await openStore(storeContext(createJsonFileDomain(file1), cfg1));
  t.after(() => s1Reopen.close());
  assert.equal(s1Reopen.getNode('p__child', 'n'), undefined);
  assert.deepEqual(s1Reopen.listNodes('p__child'), []);
  assert.deepEqual(
    s1Reopen.walQuery({ projectId: 'p__child' }).entries.map((e) => e.kind),
    ['node.snapshot', 'node.removed'],
  );

  // Case 2: Single legacy key delete rejects -> LEGACY stays intact in disk/list/projection/reopen, retry deletes cleanly!
  const file2 = path.join(root, 'single-fail.json');
  const cfg2 = storeConfig(path.join(root, 'cfg2'));
  const seed2 = createJsonFileDomain(file2);
  await seed2.table('projects').put('p__child', makeProject('p__child', { revision: 1 }));
  await seed2.table('nodes').put('p__child__n', makeNode('n', { projectId: 'p__child', title: 'LEGACY', rev: 1 }));
  await seed2.close();

  const raw2 = createJsonFileDomain(file2);
  let failLegacyOnce = true;
  const dom2 = {
    ...raw2,
    table(name) {
      const tbl = raw2.table(name);
      if (name !== 'nodes') return tbl;
      return {
        ...tbl,
        delete: (key) => {
          if (key === 'p__child__n' && failLegacyOnce) {
            failLegacyOnce = false;
            return Promise.reject(new Error('legacy delete failed transiently'));
          }
          if (key.startsWith('k2_')) return Promise.reject(new Error('non-existent k2 delete forbidden'));
          return tbl.delete(key);
        },
      };
    },
  };
  const s2 = await openStore(storeContext(dom2, cfg2));
  const k2 = createKernel({ store: s2 });
  k2.load('p__child');
  await assert.rejects(s2.deleteNode('p__child', 'n'), /legacy delete failed transiently/);
  assert.equal(s2.getNode('p__child', 'n')?.title, 'LEGACY');
  assert.deepEqual(s2.listNodes('p__child').map((n) => n.title), ['LEGACY']);
  assert.equal(k2.projection.getNode('p__child', 'n')?.title, 'LEGACY');
  await s2.close();

  // Reopen confirms LEGACY still exists, then retry deletes cleanly with WAL removed!
  const s2Retry = await openStore(storeContext(createJsonFileDomain(file2), cfg2));
  t.after(() => s2Retry.close());
  assert.equal(s2Retry.getNode('p__child', 'n')?.title, 'LEGACY');
  await s2Retry.deleteNode('p__child', 'n');
  assert.equal(s2Retry.getNode('p__child', 'n'), undefined);
  assert.deepEqual(
    s2Retry.walQuery({ projectId: 'p__child' }).entries.map((e) => e.kind),
    ['node.snapshot', 'node.removed'],
  );
});

test('11c. Sweep blocks contradictory lease identities (lease/claim=L-old vs admission/bound=L-NEW) across two consecutive rounds for both planned and failed nodes, releasing only once consistently aligned and confirmed', async (t) => {
  const root = makeTmp('b3a-r4-11c-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const cfg = storeConfig(root);
  const store = await openStore(storeContext(memoryDomain(), cfg));
  t.after(() => store.close());
  const kernel = createKernel({ store });

  const baseNow = 4_000_000;
  await store.saveProject(makeProject('p1', {
    revision: 1,
    config: {
      maxRunningNodes: 4,
      resourcePools: { gpu: 4 },
      reservationNoEffectTtlMinutes: 5,
      terminalReservationTtlMinutes: 2,
    },
  }));

  const target = executionSnapshot({ profile: 'dsh', driver: 'dsh' });
  const fp = executionFingerprint(target);
  const makeRes = ({ id, nodeId, brokerId, leaseId, effectStarted, attempt = 1, sessionId = null }) => ({
    reservationId: id,
    projectId: 'p1',
    nodeId,
    requestId: `req-${id}`,
    brokerId,
    resources: { gpu: 1 },
    target,
    executionFingerprint: fp,
    forAttempt: attempt,
    baseAttempt: attempt - 1,
    baseSessionId: null,
    launchGeneration: `gen-${id}`,
    createdAt: baseNow,
    state: 'bound',
    effectStarted,
    bound: { brokerId, leaseId, ...(sessionId ? { attempt, sessionId } : {}) },
  });

  await store.saveNode('p1', makeNode('plan_fleet', {
    projectId: 'p1',
    status: 'planned',
    rev: 1,
    currentAttempt: 0,
    sessionId: null,
    needs: { gpu: 1 },
    execution: { profile: 'dsh', driver: 'dsh' },
    remote: { mode: 'fleet', machineId: 'm2' },
    claim: { decisionId: 'dec-pf', leaseId: 'L-old' },
    lease: { leaseId: 'L-old', placement: 'fleet', brokerId: 'cluster', machines: ['m2'], resources: { gpu: 1 } },
    admission: { broker: 'cluster', leaseId: 'L-old', resources: { gpu: 1 } },
    hostBudgetReservation: makeRes({ id: 'R-pf', nodeId: 'plan_fleet', brokerId: 'cluster', leaseId: 'L-old', effectStarted: false }),
    resourcesHeld: { gpu: 1 },
    timestamps: { createdAt: baseNow, updatedAt: baseNow, lastActivityAt: baseNow },
  }));

  await store.saveNode('p1', makeNode('term_fleet', {
    projectId: 'p1',
    status: 'failed',
    rev: 1,
    currentAttempt: 1,
    sessionId: 'sess-tf',
    needs: { gpu: 1 },
    execution: { profile: 'dsh', driver: 'dsh' },
    remote: { mode: 'fleet', machineId: 'm2' },
    claim: { decisionId: 'dec-tf', leaseId: 'L-old' },
    lease: { leaseId: 'L-old', placement: 'fleet', brokerId: 'cluster', machines: ['m2'], resources: { gpu: 1 } },
    admission: { broker: 'cluster', leaseId: 'L-old', resources: { gpu: 1 } },
    hostBudgetReservation: makeRes({ id: 'R-tf', nodeId: 'term_fleet', brokerId: 'cluster', leaseId: 'L-old', effectStarted: true, sessionId: 'sess-tf' }),
    resourcesHeld: { gpu: 1 },
    termination: { verifiedClean: false, reconciledAfterRestart: true },
    timestamps: { createdAt: baseNow, updatedAt: baseNow, lastActivityAt: baseNow },
  }));

  // Control: local gated planned node (1 GPU always preserved).
  await store.saveNode('p1', makeNode('plan_gated', {
    projectId: 'p1',
    status: 'planned',
    rev: 1,
    currentAttempt: 0,
    sessionId: null,
    needs: { gpu: 1 },
    execution: { profile: 'dsh', driver: 'dsh' },
    claim: { decisionId: 'dec-pg', leaseId: 'L-pg' },
    admission: { broker: 'local-pool', leaseId: 'L-pg', resources: { gpu: 1 } },
    hostBudgetReservation: makeRes({ id: 'R-pg', nodeId: 'plan_gated', brokerId: 'local-pool', leaseId: 'L-pg', effectStarted: false }),
    hostBudgetGate: { code: 'HOST_EFFECTS_UNCONFIRMED', at: baseNow },
    timestamps: { createdAt: baseNow, updatedAt: baseNow, lastActivityAt: baseNow },
  }));

  kernel.load('p1');

  const releaseCalls = [];
  let round = 1;
  let splitInjected = false;
  let allowNewLeaseRelease = false;
  const fakeCluster = {
    enabled: true,
    allocate: async () => ({ ok: false }),
    release: async (leaseId) => {
      releaseCalls.push({ round, leaseId });
      if (round === 1 && !splitInjected && leaseId === 'L-old') {
        splitInjected = true;
        // Mid-await: mutate ONLY admission.leaseId and res.bound.leaseId to L-NEW on BOTH nodes,
        // leaving lease.leaseId and claim.leaseId at L-old (contradictory lease identity!).
        for (const nid of ['plan_fleet', 'term_fleet']) {
          const cur = store.getNode('p1', nid);
          const res = await kernel.executor.commit('p1', {
            actor: { kind: 'system', id: 'partial-rebind' },
            mutations: [{
              op: 'node.update',
              nodeId: nid,
              basis: cur.rev,
              set: {
                admission: { ...cur.admission, leaseId: 'L-NEW' },
                hostBudgetReservation: {
                  ...cur.hostBudgetReservation,
                  bound: { ...cur.hostBudgetReservation.bound, leaseId: 'L-NEW' },
                },
              },
            }],
          });
          assert.equal(res.ok, true);
        }
        return { status: 'released', granted: 0 };
      }
      if (leaseId === 'L-old') return { status: 'released', already: true };
      if (leaseId === 'L-NEW') {
        return allowNewLeaseRelease
          ? { status: 'released', granted: 0 }
          : { status: 'error', error: 'lease-holder-mismatch' };
      }
      return { status: 'error', error: 'unknown' };
    },
    getStatus: () => ({ enabled: true }),
  };

  const readNode = (pid, nid) => {
    const n = store.getNode(pid, nid);
    return n ? structuredClone(n) : null;
  };
  const budget = createHostBudget({
    readProject: (pid) => structuredClone(store.getProject(pid)),
    readNodes: (pid) => structuredClone(store.listNodes(pid)),
    readNode,
    commitReservation: createHostBudgetWriter({ store, kernel }),
  });
  const limits = () => ({ maxRunningNodes: 4, resourcePools: { gpu: 4 } });
  const brokers = new Map([
    ['local-pool', createBudgetBroker({ raw: createLocalPoolBroker({ limits }), budget, readNode })],
    ['cluster', createBudgetBroker({ raw: createClusterBroker({ cluster: fakeCluster }), budget, readNode })],
  ]);
  const hostAdmission = createHostAdmission({
    store,
    kernel,
    budget,
    brokersFor: async () => brokers,
    start: async () => ({ status: 'started' }),
  });
  const runtime = createRuntime({
    ctx: { logger: { info() {}, warn() {}, error() {} } },
    store,
    git: null,
    onTerminated: null,
    cluster: fakeCluster,
    kernel,
    hostAdmission,
  });
  t.after(() => runtime.dispose());

  assert.equal(budget.snapshot('p1').quotaUsed.gpu, 3);
  const sweepNow = baseNow + 310_000;

  // Round 1: split injected mid-await -> both planned and failed nodes skip cleanly, gpu stays 3!
  const r1 = await runtime.sweepGhostAttempts(sweepNow);
  assert.deepEqual(r1, []);
  assert.equal(budget.snapshot('p1').quotaUsed.gpu, 3);

  // Round 2: consecutive sweep with L-old={status:'released',already:true} and L-NEW=denied ->
  // MUST NOT call cluster.release for conflicted nodes, MUST keep both bindings + gpu === 3!
  round = 2;
  const r2 = await runtime.sweepGhostAttempts(sweepNow + 1_000);
  assert.deepEqual(r2, []);
  assert.deepEqual(releaseCalls.filter((c) => c.round === 2), [], 'conflicted lease identity must NOT invoke cluster.release');
  for (const nid of ['plan_fleet', 'term_fleet']) {
    const n = store.getNode('p1', nid);
    assert.equal(n.admission?.leaseId, 'L-NEW');
    assert.equal(n.hostBudgetReservation?.bound?.leaseId, 'L-NEW');
    assert.equal(n.lease?.leaseId, 'L-old');
    assert.equal(n.claim?.leaseId, 'L-old');
  }
  assert.equal(budget.snapshot('p1').quotaUsed.gpu, 3);

  // Round 3 (positive control): legitimately align lease + claim to L-NEW, confirm L-NEW -> both clear to gpu === 1!
  round = 3;
  allowNewLeaseRelease = true;
  for (const nid of ['plan_fleet', 'term_fleet']) {
    const cur = store.getNode('p1', nid);
    const res = await kernel.executor.commit('p1', {
      actor: { kind: 'system', id: 'complete-rebind' },
      mutations: [{
        op: 'node.put',
        nodeId: nid,
        node: {
          ...cur,
          lease: { ...cur.lease, leaseId: 'L-NEW' },
          claim: { ...cur.claim, leaseId: 'L-NEW' },
        },
      }],
    });
    assert.equal(res.ok, true);
  }
  const r3 = await runtime.sweepGhostAttempts(sweepNow + 2_000);
  assert.deepEqual(
    r3.map((o) => `${o.nodeId}:${o.action}`).sort(),
    ['plan_fleet:no_effect_released', 'term_fleet:terminal_released'],
  );
  assert.deepEqual(releaseCalls.filter((c) => c.round === 3).map((c) => c.leaseId), ['L-NEW', 'L-NEW']);
  assert.equal(budget.snapshot('p1').quotaUsed.gpu, 1, 'only plan_gated GPU remains');
});

test('11d. Startup reconcile accepts real createSandboxAdmissionBroker + createBudgetBroker distinct token vs bound launchGenerations, preserves effectStarted without bogus sandbox_restart_held, and rejects true bound vs admission mismatch', async (t) => {
  const root = makeTmp('b3a-r4-11d-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  async function runRealBrokerScenario(label, { markExternal = false, tamperBoundGen = false } = {}) {
    const file = path.join(root, `${label}.json`);
    const cfg = storeConfig(path.join(root, `${label}-cfg`));
    const s1 = await openStore(storeContext(createJsonFileDomain(file), cfg));
    const k1 = createKernel({ store: s1 });

    await s1.saveProject(makeProject('p1', {
      revision: 1,
      config: {
        maxRunningNodes: 2,
        resourcePools: { gpu: 2 },
        execution: { profiles: { remote: { driver: 'dsh', sandboxProfile: 'pclab19' } } },
      },
    }));
    await s1.saveNode('p1', makeNode('n1', {
      projectId: 'p1',
      status: 'planned',
      rev: 1,
      currentAttempt: 0,
      sessionId: null,
      needs: { gpu: 1 },
      execution: { profile: 'remote', driver: 'dsh', sandboxProfile: 'pclab19' },
      attempts: [],
    }));
    k1.load('p1');

    const readNode = (pid, nid) => {
      const n = s1.getNode(pid, nid);
      return n ? structuredClone(n) : null;
    };
    const budget = createHostBudget({
      readProject: (pid) => structuredClone(s1.getProject(pid)),
      readNodes: (pid) => structuredClone(s1.listNodes(pid)),
      readNode,
      commitReservation: createHostBudgetWriter({ store: s1, kernel: k1 }),
    });
    const rawSandboxBroker = createSandboxAdmissionBroker({
      limits: () => ({ maxRunningNodes: 2, resourcePools: { gpu: 2 } }),
      readNode,
    });
    const budgetBroker = createBudgetBroker({ raw: rawSandboxBroker, budget, readNode });

    // Acquire a REAL sandbox admission + budget reservation through the real brokers!
    const snapshot = executionSnapshot({ profile: 'remote', driver: 'dsh', sandboxProfile: 'pclab19' });
    const acq = await budgetBroker.acquire({
      requestId: `req-${label}`,
      projectId: 'p1',
      nodeId: 'n1',
      sandboxProfile: 'pclab19',
      forAttempt: 1,
      execution: snapshot,
      resources: { gpu: 1 },
      machines: 1,
    });
    assert.equal(acq.status, 'granted', `${label}: real broker acquire must succeed`);
    const lease = acq.lease;

    // Persist admission + claim + running attempt 1, then bind attempt/sessionId through real budget.bind()!
    const afterAcq = s1.getNode('p1', 'n1');
    const token = afterAcq.hostBudgetReservation;
    assert.notEqual(token.launchGeneration, lease.launchGeneration, 'real budget token and raw lease MUST mint distinct launchGeneration UUIDs');
    assert.equal(token.bound.launchGeneration, lease.launchGeneration, 'budgetBroker binds raw lease launchGeneration into res.bound');

    const startRes = await k1.executor.commit('p1', {
      actor: { kind: 'system', id: 'start' },
      mutations: [{
        op: 'node.put',
        nodeId: 'n1',
        node: {
          ...afterAcq,
          status: 'running',
          currentAttempt: 1,
          sessionId: 'sess-real-1',
          claim: { decisionId: `dec-${label}`, broker: 'sandbox-admission', leaseId: lease.leaseId },
          admission: lease,
          resourcesHeld: { gpu: 1 },
          attempts: [{ attempt: 1, sessionId: 'sess-real-1', startedAt: 100 }],
        },
      }],
    });
    assert.equal(startRes.ok, true);

    const boundRes = await budget.bind(token, {
      brokerId: 'sandbox-admission',
      leaseId: lease.leaseId,
      launchGeneration: lease.launchGeneration,
      attempt: 1,
      sessionId: 'sess-real-1',
    });
    assert.equal(boundRes.ok, true);
    assert.equal((await budget.verify(token)).ok, true);
    assert.equal(await budgetBroker.verify(lease, { projectId: 'p1', nodeId: 'n1' }), true);

    if (markExternal) {
      const extRes = await budget.markExternal(token);
      assert.equal(extRes.ok, true);
    }

    // Complete node with physically clean released sandbox binding (matching attempt=1, sessionId=sess-real-1).
    const beforeDone = s1.getNode('p1', 'n1');
    const doneRes = structuredClone(beforeDone.hostBudgetReservation);
    if (tamperBoundGen) {
      doneRes.bound.launchGeneration = 'tampered-other-generation';
    }
    const finishCommit = await k1.executor.commit('p1', {
      actor: { kind: 'system', id: 'finish' },
      mutations: [{
        op: 'node.put',
        nodeId: 'n1',
        node: {
          ...beforeDone,
          status: 'completed',
          hostBudgetReservation: doneRes,
          attempts: [{ attempt: 1, sessionId: 'sess-real-1', startedAt: 100, endedAt: 200, status: 'completed' }],
          sandbox: {
            backend: 'opensandbox',
            profile: 'pclab19',
            bindingId: `sb-${label}`,
            attempt: 1,
            sessionId: 'sess-real-1',
            state: 'released',
            verifiedClean: true,
            operations: {},
          },
        },
      }],
    });
    assert.equal(finishCommit.ok, true);
    await s1.close();

    // Cold reopen from real disk file & run startup reconcileRunningNodes!
    const s2 = await openStore(storeContext(createJsonFileDomain(file), cfg));
    t.after(() => s2.close());
    const k2 = createKernel({ store: s2 });
    k2.load('p1');
    const budget2 = createHostBudget({
      readProject: (pid) => structuredClone(s2.getProject(pid)),
      readNodes: (pid) => structuredClone(s2.listNodes(pid)),
      readNode: (pid, nid) => {
        const n = s2.getNode(pid, nid);
        return n ? structuredClone(n) : null;
      },
      commitReservation: createHostBudgetWriter({ store: s2, kernel: k2 }),
    });

    const rec = await reconcileRunningNodes({ store: s2, kernel: k2 });
    const afterNode = s2.getNode('p1', 'n1');
    const quotaAfter = budget2.snapshot('p1').quotaUsed.gpu ?? 0;

    if (!markExternal && !tamperBoundGen) {
      // Positive control: distinct token vs raw launchGenerations is VALID -> clears ownership & GPU = 0!
      assert.deepEqual(rec, ['p1/n1']);
      assert.equal(afterNode.status, 'completed');
      assert.equal(afterNode.sandboxGate, undefined);
      assert.equal(afterNode.claim, undefined);
      assert.equal(afterNode.admission, undefined);
      assert.equal(afterNode.hostBudgetReservation, undefined);
      assert.equal(afterNode.resourcesHeld, undefined);
      assert.equal(quotaAfter, 0);
    } else if (markExternal && !tamperBoundGen) {
      // With markExternal (effectStarted=true): preserve effectStarted protection WITHOUT adding bogus sandbox_restart_held gate!
      assert.deepEqual(rec, [], 'physically clean node with effectStarted=true must skip without stamping bogus restart gate');
      assert.equal(afterNode.sandboxGate, undefined, 'must NOT add bogus sandbox_restart_held gate');
      assert.ok(afterNode.hostBudgetReservation?.effectStarted === true);
      assert.equal(quotaAfter, 1, 'effectStarted protection keeps GPU accounted');
    } else {
      // True mismatch (res.bound.launchGeneration !== admission.launchGeneration): hold ownership & stamp gate!
      assert.deepEqual(rec, ['p1/n1']);
      assert.equal(afterNode.termination?.verifiedClean, false);
      assert.equal(afterNode.sandboxGate?.code, 'sandbox_restart_held');
      assert.ok(afterNode.claim && afterNode.admission && afterNode.hostBudgetReservation);
      assert.equal(quotaAfter, 1);
      // Second restart stays idempotent (0 new events).
      const evBefore = s2.getProject('p1').counters.eventSeq;
      assert.deepEqual(await reconcileRunningNodes({ store: s2, kernel: k2 }), []);
      assert.equal(s2.getProject('p1').counters.eventSeq, evBefore);
    }
  }

  await runRealBrokerScenario('real-broker-clean', { markExternal: false, tamperBoundGen: false });
  await runRealBrokerScenario('real-broker-mark-external', { markExternal: true, tamperBoundGen: false });
  await runRealBrokerScenario('real-broker-bound-mismatch', { markExternal: false, tamperBoundGen: true });
});

// ============================================================================
// 12. Batch 3a-r5 regressions (multi-mutation pre-check, dual-field lease id, executor node.put target)
// ============================================================================

test('12a. Multi-mutation commit pre-validates ALL effects before first appendEvent so rejected 2nd mutation leaves zero physical/confirmed events even without manual recover()', async (t) => {
  const root = makeTmp('b3a-r5-12a-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const file = path.join(root, 'multi-commit.json');
  const cfg = storeConfig(root);

  // Pre-seed project `target`, node `n`, and a pre-existing conflicting canonical run key `target__conflict_run`.
  const seed = createJsonFileDomain(file);
  await seed.table('projects').put('target', makeProject('target', { revision: 1, counters: { eventSeq: 0 } }));
  await seed.table('nodes').put('target__n', makeNode('n', { projectId: 'target', title: 'orig', rev: 1 }));
  await seed.table('runs').put('target__conflict_run', { id: 'conflict_run', projectId: 'other', status: 'completed', startedAt: 1 });
  await seed.close();

  const s1 = await openStore(storeContext(createJsonFileDomain(file), cfg));
  const k1 = createKernel({ store: s1 });
  k1.load('target');
  const orig = s1.getNode('target', 'n');

  const badSecondMutations = [
    ['foreign-run', { op: 'run.put', run: { id: 'r', projectId: 'foreign', status: 'running', startedAt: 10 } }],
    ['foreign-node-put', { op: 'node.put', nodeId: 'n', node: { ...orig, projectId: 'foreign', title: 'bad-put' } }],
    ['foreign-node-update', { op: 'node.update', nodeId: 'n', set: { projectId: 'foreign' } }],
    ['foreign-cycle', { op: 'cycle.put', cycle: { id: 'c', projectId: 'foreign', status: 'running', startedAt: 10 } }],
    ['existing-conflict-run', { op: 'run.put', run: { id: 'conflict_run', projectId: 'target', status: 'running', startedAt: 20 } }],
  ];

  for (const [label, secondMutation] of badSecondMutations) {
    await assert.rejects(
      k1.executor.commit('target', {
        actor: { kind: 'system', id: 'test' },
        causeId: `rejected-commit-${label}`,
        mutations: [
          { op: 'node.update', nodeId: 'n', set: { title: 'should-never-appear' } },
          secondMutation,
        ],
      }),
      (e) => e?.code === 'storage_ownership_conflict',
      `${label}: multi-mutation commit must reject with storage_ownership_conflict`,
    );
    assert.equal(s1.getProject('target').counters.eventSeq, 0, `${label}: eventSeq must stay 0`);
    assert.deepEqual(s1.readEventsAfter('target', 0), [], `${label}: ZERO physical events written`);
    assert.equal(s1.getNode('target', 'n')?.title, 'orig', `${label}: node unchanged`);
  }

  // WITHOUT calling recover(), immediately execute a legitimate update on n!
  const legit = await k1.executor.commit('target', {
    actor: { kind: 'system', id: 'test' },
    causeId: 'legit-commit',
    mutations: [{ op: 'node.update', nodeId: 'n', set: { title: 'legit-title' } }],
  });
  assert.equal(legit.ok, true);
  assert.equal(s1.getProject('target').counters.eventSeq, 1, 'legitimate event must take contiguous seq=1');
  assert.deepEqual(
    s1.listEvents('target').map((e) => ({ seq: e.seq, causeId: e.causeId })),
    [{ seq: 1, causeId: 'legit-commit' }],
  );
  assert.deepEqual(
    s1.readConfirmedEvents('target').map((e) => ({ seq: e.seq, causeId: e.causeId })),
    [{ seq: 1, causeId: 'legit-commit' }],
  );
  for (const [label] of badSecondMutations) {
    assert.equal(s1.findEventByCause('target', `rejected-commit-${label}`), null);
  }
  assert.equal(s1.getNode('target', 'n')?.title, 'legit-title');
  assert.equal(k1.projection.getNode('target', 'n')?.title, 'legit-title');
  assert.deepEqual(
    s1.walQuery({ projectId: 'target' }).entries.map((e) => e.payload?.after?.title ?? e.payload?.title),
    ['orig', 'legit-title'],
  );
  await s1.close();

  // Cold reopen + recover(): zero redo/discard, physical & confirmed history contain ONLY seq=1!
  const s2 = await openStore(storeContext(createJsonFileDomain(file), cfg));
  t.after(() => s2.close());
  const k2 = createKernel({ store: s2 });
  assert.deepEqual(await k2.executor.recover('target'), { redone: 0, discarded: 0 });
  assert.deepEqual(
    s2.listEvents('target').map((e) => ({ seq: e.seq, causeId: e.causeId })),
    [{ seq: 1, causeId: 'legit-commit' }],
  );
  assert.deepEqual(
    s2.readEventsAfter('target', 0).map((e) => ({ seq: e.seq, causeId: e.causeId })),
    [{ seq: 1, causeId: 'legit-commit' }],
  );
  assert.equal(s2.getNode('target', 'n')?.title, 'legit-title');
});

test('12b. Sweep rejects same-object dual-field lease conflicts (lease.leaseId vs lease.id and admission.leaseId vs admission.id) both upfront and mid-await across two rounds, while accepting matching dual fields and pure-local TTL', async (t) => {
  const root = makeTmp('b3a-r5-12b-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const cfg = storeConfig(root);
  const store = await openStore(storeContext(memoryDomain(), cfg));
  t.after(() => store.close());
  const kernel = createKernel({ store });

  const baseNow = 5_000_000;
  await store.saveProject(makeProject('p1', {
    revision: 1,
    config: {
      maxRunningNodes: 8,
      resourcePools: { gpu: 8 },
      reservationNoEffectTtlMinutes: 5,
      terminalReservationTtlMinutes: 2,
    },
  }));

  const target = executionSnapshot({ profile: 'dsh', driver: 'dsh' });
  const fp = executionFingerprint(target);
  const makeRes = ({ id, nodeId, brokerId, leaseId, effectStarted, sessionId = null }) => ({
    reservationId: id,
    projectId: 'p1',
    nodeId,
    requestId: `req-${id}`,
    brokerId,
    resources: { gpu: 1 },
    target,
    executionFingerprint: fp,
    forAttempt: 1,
    baseAttempt: 0,
    baseSessionId: null,
    launchGeneration: `gen-${id}`,
    createdAt: baseNow,
    state: 'bound',
    effectStarted,
    bound: { brokerId, leaseId, ...(sessionId ? { attempt: 1, sessionId } : {}) },
  });

  // 1) Upfront conflict on planned: lease.leaseId='L-old' vs lease.id='L-NEW'.
  await store.saveNode('p1', makeNode('plan_dual_conflict', {
    projectId: 'p1',
    status: 'planned',
    rev: 1,
    currentAttempt: 0,
    sessionId: null,
    needs: { gpu: 1 },
    execution: { profile: 'dsh', driver: 'dsh' },
    remote: { mode: 'fleet', machineId: 'm2' },
    claim: { decisionId: 'dec-pdc', leaseId: 'L-old' },
    lease: { leaseId: 'L-old', id: 'L-NEW', placement: 'fleet', brokerId: 'cluster', machines: ['m2'], resources: { gpu: 1 } },
    admission: { broker: 'cluster', leaseId: 'L-old', resources: { gpu: 1 } },
    hostBudgetReservation: makeRes({ id: 'R-pdc', nodeId: 'plan_dual_conflict', brokerId: 'cluster', leaseId: 'L-old', effectStarted: false }),
    resourcesHeld: { gpu: 1 },
    timestamps: { createdAt: baseNow, updatedAt: baseNow, lastActivityAt: baseNow },
  }));

  // 2) Upfront conflict on failed: admission.leaseId='L-old' vs admission.id='L-NEW'.
  await store.saveNode('p1', makeNode('term_dual_conflict', {
    projectId: 'p1',
    status: 'failed',
    rev: 1,
    currentAttempt: 1,
    sessionId: 's-tdc',
    needs: { gpu: 1 },
    execution: { profile: 'dsh', driver: 'dsh' },
    remote: { mode: 'fleet', machineId: 'm2' },
    claim: { decisionId: 'dec-tdc', leaseId: 'L-old' },
    lease: { leaseId: 'L-old', placement: 'fleet', brokerId: 'cluster', machines: ['m2'], resources: { gpu: 1 } },
    admission: { broker: 'cluster', leaseId: 'L-old', id: 'L-NEW', resources: { gpu: 1 } },
    hostBudgetReservation: makeRes({ id: 'R-tdc', nodeId: 'term_dual_conflict', brokerId: 'cluster', leaseId: 'L-old', effectStarted: true, sessionId: 's-tdc' }),
    resourcesHeld: { gpu: 1 },
    termination: { verifiedClean: false, reconciledAfterRestart: true },
    timestamps: { createdAt: baseNow, updatedAt: baseNow, lastActivityAt: baseNow },
  }));

  // 3) Mid-await dual-field conflict added while awaiting cluster.release('L-mid-p' / 'L-mid-t').
  await store.saveNode('p1', makeNode('plan_mid_dual', {
    projectId: 'p1',
    status: 'planned',
    rev: 1,
    currentAttempt: 0,
    sessionId: null,
    needs: { gpu: 1 },
    execution: { profile: 'dsh', driver: 'dsh' },
    remote: { mode: 'fleet', machineId: 'm2' },
    claim: { decisionId: 'dec-pmd', leaseId: 'L-mid-p' },
    lease: { leaseId: 'L-mid-p', placement: 'fleet', brokerId: 'cluster', machines: ['m2'], resources: { gpu: 1 } },
    admission: { broker: 'cluster', leaseId: 'L-mid-p', resources: { gpu: 1 } },
    hostBudgetReservation: makeRes({ id: 'R-pmd', nodeId: 'plan_mid_dual', brokerId: 'cluster', leaseId: 'L-mid-p', effectStarted: false }),
    resourcesHeld: { gpu: 1 },
    timestamps: { createdAt: baseNow, updatedAt: baseNow, lastActivityAt: baseNow },
  }));
  await store.saveNode('p1', makeNode('term_mid_dual', {
    projectId: 'p1',
    status: 'failed',
    rev: 1,
    currentAttempt: 1,
    sessionId: 's-tmd',
    needs: { gpu: 1 },
    execution: { profile: 'dsh', driver: 'dsh' },
    remote: { mode: 'fleet', machineId: 'm2' },
    claim: { decisionId: 'dec-tmd', leaseId: 'L-mid-t' },
    lease: { leaseId: 'L-mid-t', placement: 'fleet', brokerId: 'cluster', machines: ['m2'], resources: { gpu: 1 } },
    admission: { broker: 'cluster', leaseId: 'L-mid-t', resources: { gpu: 1 } },
    hostBudgetReservation: makeRes({ id: 'R-tmd', nodeId: 'term_mid_dual', brokerId: 'cluster', leaseId: 'L-mid-t', effectStarted: true, sessionId: 's-tmd' }),
    resourcesHeld: { gpu: 1 },
    termination: { verifiedClean: false, reconciledAfterRestart: true },
    timestamps: { createdAt: baseNow, updatedAt: baseNow, lastActivityAt: baseNow },
  }));

  // 4) Matching dual-field positive control (both leaseId & id === 'L-match').
  await store.saveNode('p1', makeNode('plan_dual_match', {
    projectId: 'p1',
    status: 'planned',
    rev: 1,
    currentAttempt: 0,
    sessionId: null,
    needs: { gpu: 1 },
    execution: { profile: 'dsh', driver: 'dsh' },
    remote: { mode: 'fleet', machineId: 'm2' },
    claim: { decisionId: 'dec-pdm', leaseId: 'L-match' },
    lease: { leaseId: 'L-match', id: 'L-match', placement: 'fleet', brokerId: 'cluster', machines: ['m2'], resources: { gpu: 1 } },
    admission: { broker: 'cluster', leaseId: 'L-match', id: 'L-match', resources: { gpu: 1 } },
    hostBudgetReservation: makeRes({ id: 'R-pdm', nodeId: 'plan_dual_match', brokerId: 'cluster', leaseId: 'L-match', effectStarted: false }),
    resourcesHeld: { gpu: 1 },
    timestamps: { createdAt: baseNow, updatedAt: baseNow, lastActivityAt: baseNow },
  }));

  // 5) Pure-local ungated terminal control (still swept by wave14 TTL).
  await store.saveNode('p1', makeNode('local_ctrl', {
    projectId: 'p1',
    status: 'failed',
    rev: 1,
    currentAttempt: 1,
    sessionId: 's-lc',
    needs: { gpu: 1 },
    execution: { profile: 'dsh', driver: 'dsh' },
    claim: { decisionId: 'dec-lc', leaseId: 'L-lc' },
    admission: { broker: 'local-pool', leaseId: 'L-lc', resources: { gpu: 1 } },
    hostBudgetReservation: {
      ...makeRes({ id: 'R-lc', nodeId: 'local_ctrl', brokerId: 'local-pool', leaseId: 'L-lc', effectStarted: true, sessionId: 's-lc' }),
      state: 'external-pending',
    },
    resourcesHeld: { gpu: 1 },
    timestamps: { createdAt: baseNow, updatedAt: baseNow, lastActivityAt: baseNow },
  }));

  // 6) Local gated control (always stays held, 1 GPU).
  await store.saveNode('p1', makeNode('plan_gated', {
    projectId: 'p1',
    status: 'planned',
    rev: 1,
    currentAttempt: 0,
    sessionId: null,
    needs: { gpu: 1 },
    execution: { profile: 'dsh', driver: 'dsh' },
    claim: { decisionId: 'dec-pg', leaseId: 'L-pg' },
    admission: { broker: 'local-pool', leaseId: 'L-pg', resources: { gpu: 1 } },
    hostBudgetReservation: makeRes({ id: 'R-pg', nodeId: 'plan_gated', brokerId: 'local-pool', leaseId: 'L-pg', effectStarted: false }),
    hostBudgetGate: { code: 'HOST_EFFECTS_UNCONFIRMED', at: baseNow },
    timestamps: { createdAt: baseNow, updatedAt: baseNow, lastActivityAt: baseNow },
  }));

  kernel.load('p1');

  const releaseCalls = [];
  let round = 1;
  const fakeCluster = {
    enabled: true,
    allocate: async () => ({ ok: false }),
    release: async (leaseId) => {
      releaseCalls.push({ round, leaseId });
      if (round === 1 && leaseId === 'L-mid-p') {
        const cur = store.getNode('p1', 'plan_mid_dual');
        const res = await kernel.executor.commit('p1', {
          actor: { kind: 'system', id: 'mid-conflict' },
          mutations: [{ op: 'node.update', nodeId: 'plan_mid_dual', basis: cur.rev, set: { lease: { ...cur.lease, id: 'L-NEW' } } }],
        });
        assert.equal(res.ok, true);
      } else if (round === 1 && leaseId === 'L-mid-t') {
        const cur = store.getNode('p1', 'term_mid_dual');
        const res = await kernel.executor.commit('p1', {
          actor: { kind: 'system', id: 'mid-conflict' },
          mutations: [{ op: 'node.update', nodeId: 'term_mid_dual', basis: cur.rev, set: { admission: { ...cur.admission, id: 'L-NEW' } } }],
        });
        assert.equal(res.ok, true);
      }
      if (leaseId === 'L-NEW') return { status: 'error', error: 'lease-holder-mismatch' };
      return { status: 'released', granted: 0 };
    },
    getStatus: () => ({ enabled: true }),
  };

  const readNode = (pid, nid) => {
    const n = store.getNode(pid, nid);
    return n ? structuredClone(n) : null;
  };
  const budget = createHostBudget({
    readProject: (pid) => structuredClone(store.getProject(pid)),
    readNodes: (pid) => structuredClone(store.listNodes(pid)),
    readNode,
    commitReservation: createHostBudgetWriter({ store, kernel }),
  });
  const limits = () => ({ maxRunningNodes: 8, resourcePools: { gpu: 8 } });
  const brokers = new Map([
    ['local-pool', createBudgetBroker({ raw: createLocalPoolBroker({ limits }), budget, readNode })],
    ['cluster', createBudgetBroker({ raw: createClusterBroker({ cluster: fakeCluster }), budget, readNode })],
  ]);
  const hostAdmission = createHostAdmission({
    store,
    kernel,
    budget,
    brokersFor: async () => brokers,
    start: async () => ({ status: 'started' }),
  });
  const runtime = createRuntime({
    ctx: { logger: { info() {}, warn() {}, error() {} } },
    store,
    git: null,
    onTerminated: null,
    cluster: fakeCluster,
    kernel,
    hostAdmission,
  });
  t.after(() => runtime.dispose());

  assert.equal(budget.snapshot('p1').quotaUsed.gpu, 7);
  const sweepNow = baseNow + 310_000;

  // Round 1: matching dual-field positive control + pure-local TTL clear; ALL 4 conflicted nodes + local gate survive!
  const r1 = await runtime.sweepGhostAttempts(sweepNow);
  assert.deepEqual(
    r1.map((o) => `${o.nodeId}:${o.action}`).sort(),
    ['local_ctrl:terminal_released', 'plan_dual_match:no_effect_released'],
  );
  assert.ok(!releaseCalls.some((c) => c.leaseId === 'L-old'), 'upfront dual-field conflicts must NOT call cluster.release');
  for (const nid of ['plan_dual_conflict', 'term_dual_conflict', 'plan_mid_dual', 'term_mid_dual', 'plan_gated']) {
    assert.ok(store.getNode('p1', nid).hostBudgetReservation, `${nid} must remain held`);
  }
  assert.equal(budget.snapshot('p1').quotaUsed.gpu, 5);

  // Round 2: consecutive sweep must NOT call cluster.release for ANY of the 4 conflicted nodes; GPU stays 5!
  round = 2;
  const r2 = await runtime.sweepGhostAttempts(sweepNow + 1_000);
  assert.deepEqual(r2, []);
  assert.deepEqual(releaseCalls.filter((c) => c.round === 2), [], 'no conflicted lease may trigger external release on round 2');
  assert.equal(budget.snapshot('p1').quotaUsed.gpu, 5);
});

test('12c. Executor rejects explicit mutation.nodeId contradicting node.id on node.put and checks basis against actual target when outer nodeId is omitted', async (t) => {
  const root = makeTmp('b3a-r5-12c-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const store = await openStore(storeContext(memoryDomain(), storeConfig(root)));
  t.after(() => store.close());
  const kernel = createKernel({ store });

  await store.saveProject(makeProject('p1', { revision: 10, counters: { eventSeq: 0 } }));
  await store.saveNode('p1', makeNode('A', { projectId: 'p1', title: 'orig-A', rev: 1 }));
  await store.saveNode('p1', makeNode('B', { projectId: 'p1', title: 'orig-B', rev: 10 }));
  kernel.load('p1');

  const nodeB = store.getNode('p1', 'B');

  // 1) Explicit matching nodeId=B, node.id=B with basis=1 -> stale.
  const staleExact = await kernel.executor.commit('p1', {
    actor: { kind: 'system', id: 'test' },
    basis: 1,
    mutations: [{ op: 'node.put', nodeId: 'B', node: { ...nodeB, title: 'stale-B' } }],
  });
  assert.equal(staleExact.ok, false);
  assert.equal(staleExact.code, 'stale');

  // 2) Contradictory outer nodeId=A with inner node.id=B -> MUST reject, NOT bypass basis check to overwrite B!
  const smuggled = await kernel.executor.commit('p1', {
    actor: { kind: 'system', id: 'test' },
    basis: 1,
    mutations: [{ op: 'node.put', nodeId: 'A', node: { ...nodeB, title: 'smuggled-B' } }],
  });
  assert.equal(smuggled.ok, false);
  assert.equal(smuggled.code, 'invalid_mutation');
  assert.equal(store.getNode('p1', 'A')?.title, 'orig-A');
  assert.equal(store.getNode('p1', 'B')?.title, 'orig-B');
  assert.deepEqual(store.readEventsAfter('p1', 0), [], 'rejected commit must write zero events');

  // 3) Omitted outer nodeId with stale basis=1 -> MUST check actual target B (rev=10) and reject as stale!
  const omittedStale = await kernel.executor.commit('p1', {
    actor: { kind: 'system', id: 'test' },
    basis: 1,
    mutations: [{ op: 'node.put', node: { ...nodeB, title: 'omitted-stale' } }],
  });
  assert.equal(omittedStale.ok, false);
  assert.equal(omittedStale.code, 'stale');
  assert.equal(store.getNode('p1', 'B')?.title, 'orig-B');
  assert.deepEqual(store.readEventsAfter('p1', 0), []);

  // 4) Legitimately omitted outer nodeId with current basis=10 -> MUST stay compatible and succeed!
  const omittedFresh = await kernel.executor.commit('p1', {
    actor: { kind: 'system', id: 'test' },
    basis: 10,
    mutations: [{ op: 'node.put', node: { ...nodeB, title: 'omitted-fresh-ok' } }],
  });
  assert.equal(omittedFresh.ok, true);
  assert.equal(store.getNode('p1', 'B')?.title, 'omitted-fresh-ok');
  assert.equal(store.getNode('p1', 'A')?.title, 'orig-A');
});
