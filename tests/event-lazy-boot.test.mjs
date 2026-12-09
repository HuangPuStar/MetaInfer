/**
 * wave16 acceptance regressions (event laziness).
 *
 * The plan's first three failing cases, written as tests:
 * 1. an idle boot reads ZERO legacy event records (the whole point: 93k files
 *    must not be touched unless somebody asks for that project's history);
 * 2. reading project A's first page does not read project B's records;
 * 3. one page that crosses segment -> legacy JSON -> per-project SQLite keeps
 *    every seq exactly once, in order, with an honest `nextSeq`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openStore } from '../host/store.js';
import { legacyEventKey } from '../host/legacy-events.js';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';
import { createKernel } from '../host/kernel/instance.js';

function writeLegacy(dir, projectId, seq, type = 'test/filler') {
  const record = {
    seq,
    projectId,
    at: 1_000_000 + seq,
    type,
    causeId: `test/filler:${projectId}:${seq}`,
    nodeId: 'n-1',
    data: { index: seq },
  };
  fs.writeFileSync(path.join(dir, `${legacyEventKey(projectId, seq)}.json`), JSON.stringify({ version: 1, record }));
}

/** Count legacy record reads (and only those) while `fn` runs. */
async function withLegacyReadCounter(legacyDir, fn) {
  const original = fs.readFileSync;
  const reads = [];
  fs.readFileSync = (file, ...rest) => {
    const asText = String(file);
    if (asText.startsWith(legacyDir)) reads.push(path.basename(asText));
    return original.call(fs, file, ...rest);
  };
  try {
    return { result: await fn(), reads };
  } finally {
    fs.readFileSync = original;
  }
}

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

test('an idle boot reads zero legacy event records', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'elb-'));
  const config = configFor(root);
  fs.mkdirSync(config.kernel.legacyEventsDir, { recursive: true });
  for (let seq = 1; seq <= 120; seq += 1) writeLegacy(config.kernel.legacyEventsDir, 'idle', seq);

  const { result: store, reads } = await withLegacyReadCounter(config.kernel.legacyEventsDir, async () => {
    const opened = await openStore(storeContext(memoryDomain(), config));
    // Boot-shaped reads: project/node metadata only.
    await opened.saveProject({ id: 'idle', name: 't', revision: 0, counters: { eventSeq: 0 }, config: {}, createdAt: 1, updatedAt: 1 });
    opened.getProject('idle');
    opened.listProjects();
    opened.listNodes('idle');
    assert.equal(fs.existsSync(path.join(config.kernel.eventStoreRoot, 'idle.sqlite')), false, 'boot must not open the project store');
    return opened;
  });
  assert.deepEqual(reads, [], `boot must not read event records, read ${reads.length}`);
  await store.close?.();
  fs.rmSync(root, { recursive: true, force: true });
});

test("reading project A's page does not read project B's records", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'elb-'));
  const config = configFor(root);
  fs.mkdirSync(config.kernel.legacyEventsDir, { recursive: true });
  for (let seq = 1; seq <= 30; seq += 1) writeLegacy(config.kernel.legacyEventsDir, 'pa', seq);
  for (let seq = 1; seq <= 30; seq += 1) writeLegacy(config.kernel.legacyEventsDir, 'pb', seq);

  const store = await openStore(storeContext(memoryDomain(), config));
  for (const id of ['pa', 'pb']) {
    await store.saveProject({ id, name: 't', revision: 0, counters: { eventSeq: 30 }, config: {}, createdAt: 1, updatedAt: 1 });
  }
  const { result: page, reads } = await withLegacyReadCounter(config.kernel.legacyEventsDir, async () => store.pageEvents('pa', { after: 0, limit: 10 }));
  assert.deepEqual(page.events.map((event) => event.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.ok(reads.length > 0, 'the requested page does read A');
  assert.deepEqual(reads.filter((name) => name.startsWith('pb__')), [], 'B must stay untouched');
  await store.close?.();
  fs.rmSync(root, { recursive: true, force: true });
});

test('one page spanning segment, legacy JSON and the project store is exact', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'elb-'));
  const config = configFor(root, { eventArchiveSegment: 40 });
  fs.mkdirSync(config.kernel.legacyEventsDir, { recursive: true });
  for (let seq = 1; seq <= 250; seq += 1) writeLegacy(config.kernel.legacyEventsDir, 'pc', seq);

  const store = await openStore(storeContext(memoryDomain(), config));
  await store.saveProject({ id: 'pc', name: 't', revision: 0, counters: { eventSeq: 250 }, config: { maxRunningNodes: 1 }, createdAt: 1, updatedAt: 1 });
  // Compact the first five pages of 40 and leave 201..250 as legacy files.
  await store.archiveEvents('pc', { maxSegments: 5 });
  const segments = fs.readdirSync(path.join(config.kernel.eventArchiveRoot, 'pc')).filter((name) => name.endsWith('.jsonl.zst'));
  assert.equal(segments.length, 5);

  // New events go to the project store only.
  const kernel = createKernel({ store });
  kernel.load('pc');
  for (let i = 0; i < 30; i += 1) {
    await kernel.executor.commit('pc', { actor: { kind: 'system', id: 't' }, mutations: [{ op: 'event.record', type: 'node/updated', nodeId: 'n-1', data: { i } }] });
  }

  const acrossSegmentAndLegacy = store.pageEvents('pc', { after: 195, limit: 20 });
  assert.deepEqual(acrossSegmentAndLegacy.events.map((event) => event.seq), Array.from({ length: 20 }, (_, i) => 196 + i));
  assert.equal(acrossSegmentAndLegacy.nextSeq, 215);
  assert.equal(acrossSegmentAndLegacy.total, 280);
  assert.equal(acrossSegmentAndLegacy.hasMore, true);

  const acrossLegacyAndStore = store.pageEvents('pc', { after: 245, limit: 10 });
  assert.deepEqual(acrossLegacyAndStore.events.map((event) => event.seq), [246, 247, 248, 249, 250, 251, 252, 253, 254, 255]);
  assert.equal(acrossLegacyAndStore.nextSeq, 255);

  const tail = store.pageEvents('pc', { after: 275, limit: 100 });
  assert.deepEqual(tail.events.map((event) => event.seq), [276, 277, 278, 279, 280]);
  assert.equal(tail.hasMore, false);

  // The same range through the incremental reader the bus uses.
  assert.deepEqual(store.listEvents('pc', 249).map((event) => event.seq), Array.from({ length: 31 }, (_, i) => 250 + i));
  await store.close?.();
  fs.rmSync(root, { recursive: true, force: true });
});
