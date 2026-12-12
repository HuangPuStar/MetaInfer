/**
 * wave16 event laziness regressions (replaces the wave9 hot-table version).
 *
 * What must hold after events moved out of the DSH domain:
 * - pageEvents still returns the WHOLE history, including the newest tail that
 *   used to live in the lazily-loaded in-memory index;
 * - boot does not read, list or create anything event-shaped for a project:
 *   the per-project store is opened on the first event read/write, not at open;
 * - compaction (drainEvents) is a maintenance no-op when the project has no
 *   legacy per-record files left.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openStore } from '../host/store.js';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';
import { createKernel } from '../host/kernel/instance.js';

async function fixture(domain, archiveRoot) {
  const root = path.dirname(archiveRoot);
  const kernelConfig = {
    eventArchiveRoot: archiveRoot,
    eventStoreRoot: path.join(root, 'store'),
    legacyEventsDir: path.join(root, 'legacy-events'),
  };
  const store = await openStore(storeContext(domain, { kernel: kernelConfig }));
  const kernel = createKernel({ store });
  const projectSpec = { id: 'p', name: 't', revision: 0, mode: 'manual', config: { maxRunningNodes: 1, resourcePools: { gpu: 1 } }, counters: { eventSeq: 0, nextNodeSeq: 2, nodes: 0, cycles: 0 }, createdAt: 1, updatedAt: 1 };
  const nodeSpec = { id: 'n-1', projectId: 'p', rev: 1, status: 'planned', kind: 'experiment', currentAttempt: 0, sessionId: 's', execution: { profile: 'dsh', driver: 'dsh' }, needs: {}, attempts: [], timeboxMs: 60000, timestamps: { createdAt: 1 } };
  await kernel.executor.bootstrapProject('p', projectSpec, { actor: { kind: 'system', id: 't' }, mutations: [{ op: 'node.create', node: nodeSpec }] });
  kernel.load('p');
  const push = async (n) => { for (let i = 0; i < n; i += 1) await kernel.executor.commit('p', { actor: { kind: 'system', id: 't' }, mutations: [{ op: 'event.record', type: 'node/updated', nodeId: 'n-1', data: { i } }] }); };
  return { store, kernel, push, kernelConfig };
}

test('pageEvents returns the whole history including the newest tail', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ead-'));
  const f = await fixture(memoryDomain(), path.join(root, 'archive'));
  await f.push(1500);
  const page = f.store.pageEvents('p', { after: 0, limit: 2000 });
  assert.equal(page.total, 1501, `expected all events known, got ${page.total}`);
  assert.equal(page.events.length, 1000, 'a page is bounded at 1000');
  assert.equal(page.hasMore, true);
  const second = f.store.pageEvents('p', { after: 1000, limit: 1000 });
  assert.equal(second.events.at(-1).seq, 1501);
  assert.equal(second.hasMore, false);
  // the LAST event must be reachable, not silently dropped by a cap
  const last = f.store.pageEvents('p', { after: 1500, limit: 10 });
  assert.equal(last.events.at(-1).seq, 1501);
  const recent = f.store.recentEvents('p', 5);
  assert.deepEqual(recent.map((event) => event.seq), [1497, 1498, 1499, 1500, 1501]);
  fs.rmSync(root, { recursive: true, force: true });
});

test('opening a store does not create or read an event store', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ead-'));
  const kernelConfig = { eventArchiveRoot: path.join(root, 'archive'), eventStoreRoot: path.join(root, 'store'), legacyEventsDir: path.join(root, 'legacy-events') };
  const store = await openStore(storeContext(memoryDomain(), { kernel: kernelConfig }));
  await store.saveProject({ id: 'p', name: 't', revision: 0, counters: { eventSeq: 0 }, config: {}, createdAt: 1, updatedAt: 1 });
  assert.equal(store.getProject('p').id, 'p');
  assert.equal(fs.existsSync(path.join(root, 'store', 'p.sqlite')), false, 'boot must not create the per-project event store');
  assert.deepEqual(await store.listEventSegments('p'), [], 'boot must not list archive segments');
  fs.rmSync(root, { recursive: true, force: true });
});

test('drainEvents is a no-op when the project has no legacy records', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ead-'));
  const f = await fixture(memoryDomain(), path.join(root, 'archive'));
  await f.push(20);
  const moved = await f.store.drainEvents('p');
  assert.equal(moved, 0);
  assert.equal(f.store.listEvents('p').length, 21);
  fs.rmSync(root, { recursive: true, force: true });
});
