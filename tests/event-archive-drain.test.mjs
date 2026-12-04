/**
 * wave9 startup fix regression: after archiving, pageEvents must return BOTH the
 * archived (cold) events AND the still-hot tail (it reads indexFor().events,
 * which is lazily loaded — a missing ensureEvents there silently dropped the hot
 * tail). Also covers drainEvents migrating a pre-existing oversized hot table.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { openStore } from '../host/store.js';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';
import { createKernel } from '../host/kernel/instance.js';

async function fixture(domain, hotEvents, archiveRoot) {
  const ctx = storeContext(domain, { kernel: { hotEvents, eventArchiveRoot: archiveRoot } });
  const store = await openStore(ctx);
  const kernel = createKernel({ store });
  await kernel.executor.bootstrapProject('p', { id: 'p', name: 't', revision: 0, mode: 'manual', config: { maxRunningNodes: 1, resourcePools: { gpu: 1 } }, counters: { eventSeq: 0, nextNodeSeq: 2, nodes: 0, cycles: 0 }, createdAt: 1, updatedAt: 1 }, { actor: { kind: 'system', id: 't' }, mutations: [{ op: 'node.create', node: { id: 'n-1', projectId: 'p', rev: 1, status: 'planned', kind: 'experiment', currentAttempt: 0, sessionId: 's', execution: { profile: 'dsh', driver: 'dsh' }, needs: {}, attempts: [], timeboxMs: 60000, timestamps: { createdAt: 1 } } }] });
  kernel.load('p');
  const push = async (n) => { for (let i = 0; i < n; i += 1) await kernel.executor.commit('p', { actor: { kind: 'system', id: 't' }, mutations: [{ op: 'event.record', type: 'node/updated', nodeId: 'n-1', data: { i } }] }); };
  return { store, kernel, push };
}

test('pageEvents returns hot tail alongside archived events', async () => {
  const root = '/tmp/ead-a'; rmSync(root, { recursive: true, force: true });
  const f = await fixture(memoryDomain(), 1000, root);
  await f.push(1500); // 1000 archived into a segment, 500 stay hot
  const segs = await f.store.listEventSegments('p');
  assert.ok(segs.length >= 1, 'expected at least one archive segment');
  const page = f.store.pageEvents('p', { after: 0, limit: 2000 });
  assert.equal(page.total, 1501, `expected all events paged, got ${page.total}`);
  // the LAST event (hot tail) must be reachable, not silently dropped
  const last = f.store.pageEvents('p', { after: 1500, limit: 10 });
  assert.ok(last.events.length >= 1, 'hot tail must be pageable');
});

test('drainEvents archives on a COLD START too (no listEvents warm-up first)', async () => {
  const root = '/tmp/ead-c'; rmSync(root, { recursive: true, force: true });
  const domain = memoryDomain();
  const old = await fixture(domain, 100000, root); // old default: nothing archives
  await old.push(1200);
  assert.equal((await old.store.listEventSegments('p')).length, 0);
  // Reopen with the small hotEvents and drain WITHOUT touching listEvents first —
  // the lazy index must be populated by drainEvents itself, not by a prior read.
  const ctx = storeContext(domain, { kernel: { hotEvents: 1000, eventArchiveRoot: root } });
  const store = await openStore(ctx);
  const moved = await store.drainEvents('p');
  assert.ok(moved > 0, `cold-start drain must archive, moved ${moved}`);
  assert.ok(moved >= 200, `expected most of the 1200 records archived, moved ${moved}`);
});

test('drainEvents migrates a pre-existing oversized hot table and keeps history', async () => {
  const root = '/tmp/ead-b'; rmSync(root, { recursive: true, force: true });
  const domain = memoryDomain();
  const old = await fixture(domain, 100000, root); // old default: nothing archives
  await old.push(5000);
  assert.equal((await old.store.listEventSegments('p')).length, 0, 'old data must not be archived yet');
  // reopen with the new small hotEvents on the SAME data
  const ctx = storeContext(domain, { kernel: { hotEvents: 1000, eventArchiveRoot: root } });
  const store = await openStore(ctx);
  const before = store.listEvents('p', 0).length;
  const moved = await store.drainEvents('p');
  assert.ok(moved >= 4000, `expected to drain the oversized table, moved ${moved}`);
  assert.equal(store.listEvents('p', 0).length, before, 'history must remain fully readable after drain');
});
