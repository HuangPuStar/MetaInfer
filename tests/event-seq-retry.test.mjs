/**
 * wave38 event_seq_conflict (join live verification, v3 prj-a3bfd805):
 *
 * The seq counter lives in the project record; the event row lives in the
 * per-project SQLite store. A writer that appends without holding the project
 * lock (or a project save that lands after the event row) leaves the counter
 * behind the store: every later append proposes a seq the store already owns
 * and the SQLite UNIQUE constraint turns one race into a permanent
 * event_seq_conflict for ALL writers ("event #2781 already exists" while the
 * arm sat with joins frozen but never created).
 *
 * What must hold: appendEvent re-derives the counter from the store's maxSeq
 * on conflict and retries once, instead of failing the commit.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openStore } from '../host/store.js';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';
import { createKernel } from '../host/kernel/instance.js';

async function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eseq-'));
  const store = await openStore(storeContext(memoryDomain(), { kernel: {
    eventStoreRoot: path.join(root, 'store'),
    legacyEventsDir: path.join(root, 'legacy-events'),
    eventArchiveRoot: path.join(root, 'archive'),
  } }));
  const kernel = createKernel({ store });
  const projectSpec = { id: 'p', name: 't', revision: 0, mode: 'manual', config: { maxRunningNodes: 1, resourcePools: { gpu: 1 } }, counters: { eventSeq: 0, nextNodeSeq: 2, nodes: 0, cycles: 0 }, createdAt: 1, updatedAt: 1 };
  await kernel.executor.bootstrapProject('p', projectSpec, { actor: { kind: 'system', id: 't' }, mutations: [] });
  kernel.load('p');
  return { store, kernel };
}

test('appendEvent re-derives a stale seq counter from the store maxSeq instead of failing', async () => {
  const { store } = await fixture();
  try {
    const project = store.getProject('p');
    await store.appendEvent(project, 'node/updated', { nodeId: 'n-1' });
    await store.appendEvent(project, 'node/updated', { nodeId: 'n-1' });
    await store.appendEvent(project, 'node/updated', { nodeId: 'n-1' });
    assert.equal(store.pageEvents('p', {}).events.length, 3);

    // A racing writer appended + the project save never landed: the counter
    // is now behind the store's maxSeq.
    project.counters.eventSeq = 1;

    const event = await store.appendEvent(project, 'node/updated', { nodeId: 'n-1' });
    assert.equal(event.seq, 4, 'the retried append must take maxSeq+1, not collide with the existing row');
    assert.ok(String(event.causeId).endsWith(':4'), 'the fallback cause must embed the retried seq');
    assert.equal(project.counters.eventSeq, 4, 'the counter must be resynced to the store');
    const after = store.pageEvents('p', {}).events;
    assert.equal(after.length, 4);
    assert.equal(after[3].seq, 4);
  } finally {
    await store.close();
  }
});

test('a counter ahead of the store keeps its numbering (no backwards renumber)', async () => {
  const { store } = await fixture();
  try {
    const project = store.getProject('p');
    await store.appendEvent(project, 'node/updated', {});
    // A counter AHEAD of the store is legal (a fresh project with a rolled
    // forward counter): the guard must never renumber backwards to fill the
    // gap -- the next event takes counter+1 as-is.
    project.counters.eventSeq = 5;
    const event = await store.appendEvent(project, 'node/updated', {});
    assert.equal(event.seq, 6, 'an ahead counter keeps its forward numbering');
    assert.equal(project.counters.eventSeq, 6);
    const rows = store.pageEvents('p', {}).events.map((e) => e.seq).sort((a, b) => a - b);
    assert.deepEqual(rows, [1, 6], 'the store keeps the gap, renumbering is forbidden');
  } finally {
    await store.close();
  }
});
