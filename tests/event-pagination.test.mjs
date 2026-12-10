/**
 * Wave16 event pagination: one page may span the three durable sources
 * (archived segments, pre-migration per-record JSON, the project event store)
 * and the service cursor must never present a truncated page as complete.
 *
 * These tests exist because the wave16 refactor moved the read path; the old
 * gate only covered the single-source case, so a regression that dropped the
 * legacy or segment end of a page would have shipped silently.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { openStore } from '../host/store.js';
import { createKernel } from '../host/kernel/instance.js';
import { createLabService } from '../host/lab-service.js';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';

const actor = { kind: 'system', id: 'event-pagination-test' };
const seqs = (page) => page.events.map((event) => event.seq);

async function tempRoot() {
  return mkdtemp(path.join(os.tmpdir(), 'mi-event-page-'));
}

function projectRecord(counters) {
  return {
    id: 'p',
    name: 'pagination',
    brief: 'event pagination fixture',
    revision: 0,
    counters: { eventSeq: 0, nextNodeSeq: 100, nodes: 0, cycles: 0, ...counters },
    repo: { path: 'repo', worktreeRoot: 'worktrees', baseBranch: 'main', baseCommit: 'base' },
    config: { maxRunningNodes: 4, resourcePools: { gpu: 4 }, maxNodes: 100 },
    controllerSessionId: 'controller',
    mode: 'manual',
    createdAt: 1,
    updatedAt: 1,
  };
}

async function openFixture(root, { segmentSize = 10_000 } = {}) {
  const archiveRoot = path.join(root, 'archive');
  const legacyDir = path.join(root, 'legacy');
  const storeRoot = path.join(root, 'eventstore');
  await mkdir(legacyDir, { recursive: true });
  const warnings = [];
  const ctx = storeContext(memoryDomain(), {
    kernel: { eventArchiveRoot: archiveRoot, eventArchiveSegment: segmentSize, eventStoreRoot: storeRoot, legacyEventsDir: legacyDir, hotEvents: 100_000 },
  });
  ctx.logger = { warn: (message) => warnings.push(message), info() {} };
  const store = await openStore(ctx);
  const kernel = createKernel({ store, clock: () => 1000 });
  return { store, kernel, legacyDir, warnings };
}

/**
 * Seed the persisted project directly: production reaches the same shape when a
 * pre-wave16 log of N events is opened by wave16 (counters say N, the store file
 * does not exist yet), and the first new append freezes legacyTo at N.
 */
async function bootstrap(store, kernel, counters) {
  const record = projectRecord(counters);
  await store.saveProject(record);
  kernel.load('p');
}

async function writeLegacy(legacyDir, from, to, tag = 'legacy') {
  for (let seq = from; seq <= to; seq += 1) {
    const record = { seq, projectId: 'p', at: 1_000 + seq, type: `${tag}/event`, data: { seq } };
    await writeFile(path.join(legacyDir, `p__e${String(seq).padStart(8, '0')}.json`), JSON.stringify({ version: 1, record }));
  }
}

test('one page crosses segment, legacy and store sources in seq order', async () => {
  const root = await tempRoot();
  const { store, kernel, legacyDir } = await openFixture(root, { segmentSize: 3 });
  try {
    await bootstrap(store, kernel, { eventSeq: 10 });
    await writeLegacy(legacyDir, 1, 10);
    // The first store append freezes legacyTo at the current total (10); the two
    // rows after it live only in this project's SQLite store.
    await store.appendEvent(store.getProject('p'), 'store/event', { data: { seq: 11 } });
    await store.appendEvent(store.getProject('p'), 'store/event', { data: { seq: 12 } });
    const archived = await store.archiveEvents('p', { maxSegments: 1 });
    assert.equal(archived.archived, 3, 'segment covers exactly the first three legacy records');
    assert.equal(store.eventBounds('p').total, 12);
    assert.equal(store.eventBounds('p').legacyTo, 10);

    const first = store.pageEvents('p', { after: 0, limit: 4 });
    assert.deepEqual(seqs(first), [1, 2, 3, 4], 'segment then legacy in one page');
    assert.equal(first.nextSeq, 4);
    assert.equal(first.hasMore, true);
    assert.equal(first.total, 12);

    const second = store.pageEvents('p', { after: 4, limit: 4 });
    assert.deepEqual(seqs(second), [5, 6, 7, 8]);
    assert.equal(second.nextSeq, 8);
    assert.equal(second.hasMore, true);

    const third = store.pageEvents('p', { after: 8, limit: 4 });
    assert.deepEqual(seqs(third), [9, 10, 11, 12], 'legacy then store in one page');
    assert.equal(third.nextSeq, null);
    assert.equal(third.hasMore, false, 'the last page is not truncated');

    assert.deepEqual(seqs(store.pageEvents('p', { after: 12, limit: 4 })), []);
    assert.deepEqual(store.listEvents('p', 1).map((event) => event.seq), [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    assert.deepEqual(store.recentEvents('p', 5).map((event) => event.seq), [8, 9, 10, 11, 12]);
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('a missing legacy record is reported, never silently rendered as empty history', async () => {
  const root = await tempRoot();
  const { store, kernel, legacyDir, warnings } = await openFixture(root, { segmentSize: 3 });
  try {
    await bootstrap(store, kernel, { eventSeq: 10 });
    await writeLegacy(legacyDir, 1, 10);
    await store.archiveEvents('p', { maxSegments: 1 });
    await rm(path.join(legacyDir, 'p__e00000006.json'));
    const page = store.pageEvents('p', { after: 4, limit: 5 });
    assert.deepEqual(seqs(page), [5, 7, 8, 9], 'the page still advances past the gap');
    assert.equal(page.total, 10);
    assert.ok(warnings.some((line) => line.includes('legacy event gap') && line.includes('6')), JSON.stringify(warnings));
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('service getEvents: next is the project head, page.nextSeq is the cursor', async () => {
  const root = await tempRoot();
  const { store, kernel } = await openFixture(root);
  try {
    await bootstrap(store, kernel, { eventSeq: 0 });
    for (let index = 1; index <= 12; index += 1) {
      await store.appendEvent(store.getProject('p'), 'store/event', { data: { index } });
    }
    const service = createLabService({
      ctx: { effect() {}, get() { return null; }, logger: { info() {}, warn() {} } },
      store, kernel, git: null, runtime: null, transcript: null, orchestrator: null, auto: null, cluster: null, clusterAdmin: null,
    });
    const first = await service.getEvents('p', 0, { limit: 5 });
    assert.deepEqual(seqs(first), [1, 2, 3, 4, 5]);
    assert.equal(first.next, 12, 'next points at the project head');
    assert.equal(first.page.nextSeq, 5, 'page.nextSeq points at this page');
    assert.equal(first.page.hasMore, true);
    assert.equal(first.page.tail, undefined, 'tail is only reported by the unbounded entry point');

    const second = await service.getEvents('p', first.page.nextSeq, { limit: 5 });
    assert.deepEqual(seqs(second), [6, 7, 8, 9, 10]);
    assert.equal(second.page.nextSeq, 10);

    const tail = await service.getEvents('p', 0);
    assert.deepEqual(seqs(tail), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    assert.equal(tail.next, 12);
    assert.equal(tail.page.tail, true);
    assert.equal(tail.page.hasMore, false);
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('service getEvents without a cursor shows the recent tail of a long history', async () => {
  const root = await tempRoot();
  const { store, kernel, legacyDir } = await openFixture(root);
  try {
    await bootstrap(store, kernel, { eventSeq: 1200 });
    await writeLegacy(legacyDir, 1, 1200, 'recent');
    const service = createLabService({
      ctx: { effect() {}, get() { return null; }, logger: { info() {}, warn() {} } },
      store, kernel, git: null, runtime: null, transcript: null, orchestrator: null, auto: null, cluster: null, clusterAdmin: null,
    });
    const tail = await service.getEvents('p', 0);
    assert.equal(tail.events.length, 1000, 'after=0 means the last 1000 events, not the first ever page');
    assert.deepEqual(seqs(tail).slice(0, 3), [201, 202, 203]);
    assert.deepEqual(seqs(tail).slice(-1), [1200]);
    assert.equal(tail.next, 1200);
    assert.equal(tail.page.tail, true);

    const middle = await service.getEvents('p', 900, { limit: 50 });
    assert.deepEqual(seqs(middle), Array.from({ length: 50 }, (_, index) => 901 + index));
    assert.equal(middle.page.nextSeq, 950);
    assert.equal(middle.page.hasMore, true);
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});
