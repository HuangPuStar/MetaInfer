/**
 * Wave16 store-level regressions: the boundary between the new per-project
 * SQLite event store and the legacy per-record JSON log.
 *
 * These cover the cases kernel-selftest cannot reach cheaply:
 *  - recovery must see rows written past the acknowledged watermark (a crash
 *    left them behind; capping at the watermark hides exactly what must be
 *    discarded);
 *  - a stale `counters.eventSeq` must re-derive from the store instead of
 *    failing every later append (wave38 join-live regression);
 *  - archiving compacts only confirmed legacy records and never the live tail;
 *  - deleting a project removes both storage shapes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openStore } from '../host/store.js';
import { createEventStore } from '../host/event-store.js';
import { legacyEventKey } from '../host/legacy-events.js';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';

function configFor(root, extra = {}) {
  return {
    kernel: {
      eventArchiveRoot: path.join(root, 'archive'),
      eventStoreRoot: path.join(root, 'store'),
      legacyEventsDir: path.join(root, 'events'),
      ...extra,
    },
  };
}

function project(id, eventSeq, extra = {}) {
  return { id, name: 't', revision: 0, counters: { eventSeq }, config: {}, createdAt: 1, updatedAt: 1, ...extra };
}

function writeLegacy(dir, projectId, seq) {
  const record = {
    seq,
    projectId,
    at: 1_000_000 + seq,
    type: 'test/filler',
    causeId: `test/filler:${projectId}:${seq}`,
    nodeId: 'n-1',
    data: { index: seq },
  };
  fs.writeFileSync(path.join(dir, `${legacyEventKey(projectId, seq)}.json`), JSON.stringify({ version: 1, record }));
}

function seedStore(root, projectId, seqs) {
  const store = createEventStore({ root });
  for (const seq of seqs) {
    store.append(projectId, {
      seq,
      projectId,
      at: 1_000_000 + seq,
      type: 'crash/left_behind',
      causeId: `crash:${seq}`,
      data: {},
    });
  }
  store.close();
}

test('recovery reads the physical tail past the acknowledged watermark', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'elr-'));
  const config = configFor(root);
  // Two rows made it to disk, but the project record still says 0: the classic
  // interrupted commit.
  seedStore(config.kernel.eventStoreRoot, 'cr', [1, 2]);

  const store = await openStore(storeContext(memoryDomain(), config));
  await store.saveProject(project('cr', 0));
  assert.deepEqual(store.readEventsAfter('cr', 0).map((e) => e.seq), [1, 2]);
  assert.deepEqual(store.readEventsAfter('cr', 1).map((e) => e.seq), [2]);
  assert.deepEqual(store.readEventsAfter('cr', 2), []);
  await store.close?.();
  fs.rmSync(root, { recursive: true, force: true });
});

test('a stale project counter re-derives the next seq from the store', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'elr-'));
  const config = configFor(root);
  seedStore(config.kernel.eventStoreRoot, 'st', [1, 2, 3]);

  const store = await openStore(storeContext(memoryDomain(), config));
  await store.saveProject(project('st', 1));
  const saved = store.getProject('st');
  const written = await store.appendEvent(saved, 'node/updated', { nodeId: 'n-1', data: { ok: true } });
  assert.equal(written.seq, 4, 'seq continues from the store, not from the stale counter');
  assert.deepEqual(store.pageEvents('st', { after: 0, limit: 10 }).events.map((e) => e.seq), [1, 2, 3, 4]);
  await store.close?.();
  fs.rmSync(root, { recursive: true, force: true });
});

test('archiving compacts confirmed legacy records and never the live tail', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'elr-'));
  const config = configFor(root, { eventArchiveSegment: 10 });
  fs.mkdirSync(config.kernel.legacyEventsDir, { recursive: true });
  for (let seq = 1; seq <= 30; seq += 1) writeLegacy(config.kernel.legacyEventsDir, 'ar', seq);
  // Rows 31, 32 arrived through the new store; the legacy watermark is 30.
  seedStore(config.kernel.eventStoreRoot, 'ar', [31, 32]);

  const store = await openStore(storeContext(memoryDomain(), config));
  await store.saveProject(project('ar', 30));
  // Normal pages stop at the confirmed watermark: rows 31/32 are a crash tail.
  assert.deepEqual(store.pageEvents('ar', { after: 0, limit: 100 }).events.map((e) => e.seq), Array.from({ length: 30 }, (_, i) => i + 1));
  assert.deepEqual(store.readEventsAfter('ar', 30).map((e) => e.seq), [31, 32]);

  const result = await store.archiveEvents('ar');
  assert.equal(result.archived, 30, 'only confirmed legacy records are archived');
  const segments = fs.readdirSync(path.join(config.kernel.eventArchiveRoot, 'ar')).filter((n) => n.endsWith('.jsonl.zst'));
  assert.equal(segments.length, 3);
  assert.deepEqual(fs.readdirSync(config.kernel.legacyEventsDir).filter((n) => n.startsWith('ar__')), [], 'archived records are moved out');

  const after = store.pageEvents('ar', { after: 0, limit: 100 });
  assert.deepEqual(after.events.map((e) => e.seq), Array.from({ length: 30 }, (_, i) => i + 1), 'no gap across segment boundary');
  assert.equal(after.nextSeq, null, 'nothing follows: nextSeq is only the next-page cursor');
  assert.equal(after.hasMore, false);
  // The unconfirmed tail is still there for recovery, and still unconfirmed.
  assert.deepEqual(store.readEventsAfter('ar', 30).map((e) => e.seq), [31, 32], 'the live tail stayed in the store');
  assert.deepEqual(store.recentEvents('ar', 2).map((e) => e.seq), [29, 30], 'recent pages stay inside the watermark');
  await store.close?.();
  fs.rmSync(root, { recursive: true, force: true });
});

test('recentEvents returns a bounded newest window', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'elr-'));
  const config = configFor(root);
  seedStore(config.kernel.eventStoreRoot, 'rc', Array.from({ length: 60 }, (_, i) => i + 1));

  const store = await openStore(storeContext(memoryDomain(), config));
  await store.saveProject(project('rc', 60));
  assert.deepEqual(store.recentEvents('rc', 10).map((e) => e.seq), Array.from({ length: 10 }, (_, i) => 51 + i));
  assert.deepEqual(store.recentEvents('rc', 10_000).length, 60, 'an oversized page is clamped, not refused');
  assert.deepEqual(store.recentEvents('nope', 10), []);
  await store.close?.();
  fs.rmSync(root, { recursive: true, force: true });
});

test('deleting a project removes both event storage shapes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'elr-'));
  const config = configFor(root);
  fs.mkdirSync(config.kernel.legacyEventsDir, { recursive: true });
  writeLegacy(config.kernel.legacyEventsDir, 'dp', 1);
  writeLegacy(config.kernel.legacyEventsDir, 'dp', 2);
  seedStore(config.kernel.eventStoreRoot, 'dp', [3]);

  const store = await openStore(storeContext(memoryDomain(), config));
  await store.saveProject(project('dp', 3));
  const sqlite = path.join(config.kernel.eventStoreRoot, 'dp.sqlite');
  assert.equal(fs.existsSync(sqlite), true);

  await store.deleteProject('dp');
  assert.equal(fs.existsSync(sqlite), false, 'the project store file is removed');
  assert.deepEqual(fs.readdirSync(config.kernel.legacyEventsDir).filter((n) => n.startsWith('dp__')), []);
  await store.close?.();
  fs.rmSync(root, { recursive: true, force: true });
});
