import test from 'node:test';
import assert from 'node:assert/strict';
import { createHostBudget } from '../host/dispatch/host-budget.js';

// wave27 f3: a start died between the in-memory owner insert and the kernel
// write. The node record kept no reservation, yet the process-pending entry
// counted as a live slot forever, so every other planned node starved on
// HOST_SLOTS (four nodes, one completed, 725 waits, two hours).
function fixture() {
  let now = 1_000_000;
  const project = { id: 'p', name: 'pending-ttl', revision: 1, config: { maxRunningNodes: 1, resourcePools: { gpu: 1 } } };
  const make = (id) => ({ id, projectId: 'p', rev: 1, status: 'planned', kind: 'experiment', currentAttempt: 0,
    sessionId: 's-' + id, execution: { driver: 'dsh', profile: 'dsh' }, needs: { gpu: 1 }, attempts: [],
    timeboxMs: 60000, timestamps: { createdAt: 1 } });
  const nodes = new Map([['a', make('a')], ['b', make('b')]]);
  const budget = createHostBudget({
    readProject: () => structuredClone(project),
    readNodes: () => [...nodes.values()].map((n) => structuredClone(n)),
    readNode: (_p, n) => (nodes.has(n) ? structuredClone(nodes.get(n)) : undefined),
    // The kernel accepts the reservation but the node record never receives it,
    // which is what a dead start leaves behind.
    commitReservation: async () => ({ ok: true }),
    clock: () => now,
  });
  return { budget, advance: (ms) => { now += ms; } };
}

const request = (nodeId) => ({ projectId: 'p', nodeId, requestId: 'r-' + nodeId, brokerId: 'local-pool', resources: { gpu: 1 } });

test('a pending owner whose node lost the reservation stops counting after the TTL', async () => {
  const f = fixture();
  await f.budget.reserve(request('a'));
  assert.equal(f.budget.snapshot('p').slotsUsed, 1, 'the in-flight owner occupies the only slot');
  const blocked = await f.budget.reserve(request('b'));
  assert.equal(blocked.status, 'queued');
  assert.equal(blocked.code, 'HOST_SLOTS');

  f.advance(61_000); // past PENDING_OWNER_TTL_MS
  assert.equal(f.budget.snapshot('p').slotsUsed, 0, 'a dead process owner must not hold the slot forever');
  const after = await f.budget.reserve(request('b'));
  assert.notEqual(after.code, 'HOST_SLOTS');
});

test('a fresh pending owner still counts before the TTL', async () => {
  const f = fixture();
  await f.budget.reserve(request('a'));
  f.advance(30_000);
  assert.equal(f.budget.snapshot('p').slotsUsed, 1);
});

