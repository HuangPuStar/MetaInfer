/**
 * Wave16 unit coverage for the two new event modules.
 *
 * The per-project SQLite store and the on-demand legacy JSON reader are the
 * pieces that replaced "read 93k files at boot". They are exercised end-to-end
 * by tests/event-lazy-boot.test.mjs; this file pins their contracts directly so
 * a refactor cannot silently drop an index, a boundary or an error code.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEventStore } from '../host/event-store.js';
import { createLegacyEvents, legacyEventKey } from '../host/legacy-events.js';

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'evm-'));
}

function event(seq, extra = {}) {
  return {
    seq,
    projectId: 'p1',
    at: 1_000_000 + seq,
    type: 'test/event',
    causeId: `test:${seq}`,
    nodeId: 'n-1',
    data: { index: seq },
    ...extra,
  };
}

function codeOf(fn) {
  try {
    fn();
  } catch (error) {
    return error.code;
  }
  return null;
}

test('event store: appends by caller-owned seq and rejects a duplicate', () => {
  const root = tmpRoot();
  const store = createEventStore({ root });
  store.append('p1', event(1));
  store.append('p1', event(2));
  assert.deepEqual(store.read('p1').map((e) => e.seq), [1, 2]);
  assert.equal(store.count('p1'), 2);
  assert.equal(store.maxSeq('p1'), 2);
  assert.equal(store.maxAt('p1'), 1_000_002);
  assert.equal(codeOf(() => store.append('p1', event(2))), 'event_seq_conflict');
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('event store: read honours after/to/limit and tail is newest-first', () => {
  const root = tmpRoot();
  const store = createEventStore({ root });
  for (let seq = 1; seq <= 20; seq += 1) store.append('p1', event(seq));
  assert.deepEqual(store.read('p1', { after: 5, to: 9 }).map((e) => e.seq), [6, 7, 8, 9]);
  assert.deepEqual(store.read('p1', { after: 0, limit: 3 }).map((e) => e.seq), [1, 2, 3]);
  assert.deepEqual(store.tail('p1', 3).map((e) => e.seq), [18, 19, 20]);
  assert.deepEqual(store.tail('p1', 100).map((e) => e.seq), Array.from({ length: 20 }, (_, i) => i + 1));
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('event store: query filters by type, prefix, time, node and code', () => {
  const root = tmpRoot();
  const store = createEventStore({ root });
  store.append('p1', event(1, { type: 'review/escalated', nodeId: 'n-1', data: { code: 'slow' } }));
  store.append('p1', event(2, { type: 'review/approved', nodeId: 'n-2' }));
  store.append('p1', event(3, { type: 'node/started', nodeId: 'n-1' }));
  store.append('p1', event(4, { type: 'review/escalated', nodeId: 'n-1', data: { code: 'slow' } }));
  assert.deepEqual(store.query('p1', { types: ['review/escalated'] }).map((e) => e.seq), [1, 4]);
  assert.deepEqual(store.query('p1', { typePrefix: 'review/' }).map((e) => e.seq), [1, 2, 4]);
  assert.deepEqual(store.query('p1', { sinceAt: 1_000_004 }).map((e) => e.seq), [4]);
  assert.deepEqual(store.query('p1', { nodeId: 'n-1' }).map((e) => e.seq), [1, 3, 4]);
  assert.deepEqual(store.query('p1', { code: 'slow' }).map((e) => e.seq), [1, 4]);
  assert.deepEqual(store.query('p1', { types: ['review/escalated'], order: 'desc' }).map((e) => e.seq), [4, 1]);
  // A '%' in the prefix must be treated literally, not as a wildcard.
  assert.deepEqual(store.query('p1', { typePrefix: 'rev%' }), []);
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('event store: findByCause hits causeId and data.causeId only', () => {
  const root = tmpRoot();
  const store = createEventStore({ root });
  store.append('p1', event(1, { causeId: 'cause-a' }));
  store.append('p1', event(2, { causeId: 'cause-b', data: { causeId: 'cause-nested' } }));
  assert.equal(store.findByCause('p1', 'cause-a').seq, 1);
  assert.equal(store.findByCause('p1', 'cause-nested').seq, 2);
  assert.equal(store.findByCause('p1', 'missing'), null);
  assert.equal(store.findByCause('p1', ''), null);
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('event store: the first append pins the legacy boundary', () => {
  const root = tmpRoot();
  const store = createEventStore({ root });
  assert.equal(store.legacyConfirm('p1'), null);
  assert.equal(store.legacyConfirmAt('p1'), null);
  store.append('p1', event(11, { at: 42 }));
  assert.equal(store.legacyConfirm('p1'), 10);
  assert.equal(store.legacyConfirmAt('p1'), 42);
  store.append('p1', event(12, { at: 99 }));
  assert.equal(store.legacyConfirm('p1'), 10, 'later appends keep the original boundary');
  assert.equal(store.legacyConfirmAt('p1'), 42);
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('event store: deleteEvent/stats/deleteProject and closing', () => {
  const root = tmpRoot();
  const store = createEventStore({ root });
  store.append('p1', event(1));
  store.append('p1', event(2));
  assert.equal(store.deleteEvent('p1', 1), true);
  assert.equal(store.deleteEvent('p1', 9), false);
  assert.deepEqual(store.stats('p1'), { exists: true, count: 1, maxSeq: 2, legacyConfirm: 0 });
  assert.equal(store.exists('p1'), true);
  store.deleteProject('p1');
  assert.equal(store.exists('p1'), false);
  assert.equal(store.count('p1'), 0);
  // Reopening after a delete creates a fresh store with no boundary.
  assert.equal(store.legacyConfirm('p1'), null);
  store.close();
  assert.equal(codeOf(() => store.append('p1', event(1))), 'event_store_closed');
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('event store: invalid project ids are rejected before touching disk', () => {
  const root = tmpRoot();
  const store = createEventStore({ root });
  assert.equal(codeOf(() => store.fileFor('../../etc/passwd')), 'invalid_project_id');
  assert.equal(codeOf(() => store.read('bad id')), 'invalid_project_id');
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('event store: LRU bound keeps at most maxOpen databases', () => {
  const root = tmpRoot();
  const store = createEventStore({ root, maxOpen: 2 });
  for (const id of ['a', 'b', 'c']) {
    store.append(id, { ...event(1), projectId: id });
  }
  assert.deepEqual(store.read('a').map((e) => e.seq), [1]);
  assert.deepEqual(store.read('b').map((e) => e.seq), [1]);
  assert.deepEqual(store.read('c').map((e) => e.seq), [1]);
  assert.deepEqual(store.stats('a'), { exists: true, count: 1, maxSeq: 1, legacyConfirm: 0 });
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('legacy events: disabled without a directory, reads report missing seqs', () => {
  const root = tmpRoot();
  const missingDir = path.join(root, 'absent');
  const off = createLegacyEvents({ dir: missingDir });
  assert.equal(off.enabled(), false);
  assert.deepEqual(off.readRange('p1', 1, 3), { events: [], missing: [] });
  assert.deepEqual(off.listSeqs('p1'), []);
  assert.equal(off.readOne('p1', 1), null);
  assert.equal(off.deleteProject('p1'), 0);

  const dir = path.join(root, 'events');
  fs.mkdirSync(dir, { recursive: true });
  const legacy = createLegacyEvents({ dir });
  assert.equal(legacy.enabled(), true);
  fs.writeFileSync(path.join(dir, `${legacyEventKey('p1', 1)}.json`), JSON.stringify({ version: 1, record: event(1) }));
  fs.writeFileSync(path.join(dir, `${legacyEventKey('p1', 3)}.json`), JSON.stringify({ version: 1, record: event(3) }));
  const range = legacy.readRange('p1', 1, 3);
  assert.deepEqual(range.events.map((e) => e.seq), [1, 3]);
  assert.deepEqual(range.missing, [2]);
  assert.deepEqual(legacy.listSeqs('p1'), [1, 3]);
  assert.equal(legacy.has('p1', 2), false);
  assert.equal(legacy.deleteOne('p1', 1), true);
  assert.equal(legacy.deleteOne('p1', 1), false);
  assert.equal(legacy.deleteProject('p1'), 1);
  assert.deepEqual(legacy.listSeqs('p1'), []);
  fs.rmSync(root, { recursive: true, force: true });
});

test('legacy events: corrupt records fail loudly instead of reading as empty', () => {
  const root = tmpRoot();
  const dir = path.join(root, 'events');
  fs.mkdirSync(dir, { recursive: true });
  const legacy = createLegacyEvents({ dir });
  fs.writeFileSync(path.join(dir, `${legacyEventKey('p1', 1)}.json`), '{not json');
  assert.equal(codeOf(() => legacy.readOne('p1', 1)), 'legacy_event_corrupt');
  fs.writeFileSync(path.join(dir, `${legacyEventKey('p1', 2)}.json`), JSON.stringify({ version: 1, record: event(7) }));
  assert.equal(codeOf(() => legacy.readOne('p1', 2)), 'legacy_event_corrupt');
  fs.rmSync(root, { recursive: true, force: true });
});

test('legacy events: a transient EMFILE is retried, not treated as missing', () => {
  const root = tmpRoot();
  const dir = path.join(root, 'events');
  fs.mkdirSync(dir, { recursive: true });
  const legacy = createLegacyEvents({ dir });
  const file = path.join(dir, `${legacyEventKey('p1', 1)}.json`);
  fs.writeFileSync(file, JSON.stringify({ version: 1, record: event(1) }));

  const original = fs.readFileSync;
  let attempts = 0;
  fs.readFileSync = (target, ...rest) => {
    if (String(target) === file && attempts < 2) {
      attempts += 1;
      const error = new Error('simulated EMFILE');
      error.code = 'EMFILE';
      throw error;
    }
    return original.call(fs, target, ...rest);
  };
  try {
    assert.equal(legacy.readOne('p1', 1).seq, 1);
    assert.equal(attempts, 2, 'the reader retried the transient failure');
  } finally {
    fs.readFileSync = original;
  }
  fs.rmSync(root, { recursive: true, force: true });
});
