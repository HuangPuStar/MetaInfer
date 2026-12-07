import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatchRound } from '../host/dispatch/round.js';

function fixture(statuses) {
  let index = 0;
  const acquire = async (request) => {
    const status = statuses[Math.min(index, statuses.length - 1)];
    index += 1;
    if (status === 'granted') return { status: 'granted', lease: { leaseId: `l-${request.nodeId}` }, basis: 0 };
    return { status, reason: status === 'queued' ? 'gpu=2 requires 2 free, 1 available' : 'nope' };
  };
  return { acquire };
}

const nodes = [
  { id: 'n-1', priority: { class: 'p0' } },
  { id: 'n-2', priority: { class: 'p2' } },
];
const base = (acquire) => ({
  projectId: 'prj',
  candidates: nodes,
  requestFor: (projectId, node) => ({ requestId: `${node.id}`, projectId, nodeId: node.id, resources: {} }),
  brokerFor: () => ({ acquire }),
  submit: async () => ({ ok: true }),
  maxStarts: 2,
});

test('a shape-refused head gets a second chance after a smaller node fills the gap', async () => {
  // p0 needs 2 GPUs and is queued; the p2 node fits into the single free slot;
  // the head is retried once at the end of the round.
  const { acquire } = fixture(['queued', 'granted', 'granted']);
  const result = await dispatchRound(base(acquire));
  assert.deepEqual(result.startedNodeIds, ['n-2', 'n-1']);
  assert.equal(result.started, 2);
});

test('a reached running-slot cap ends the round instead of letting a lower class jump in', async () => {
  const seen = [];
  const acquire = async (request) => {
    seen.push(request.nodeId);
    return { status: 'queued', reason: 'maxRunningNodes=1 reached' };
  };
  const result = await dispatchRound(base(acquire));
  assert.deepEqual(seen, ['n-1'], 'only the head may be attempted once the slot cap is reached');
  assert.equal(result.started, 0);
  assert.equal(result.skipped.length, 1);
});

test('no retry when nothing started', async () => {
  const { acquire } = fixture(['queued', 'queued', 'queued']);
  const result = await dispatchRound(base(acquire));
  assert.equal(result.started, 0);
  assert.equal(result.startedNodeIds.length, 0);
});
