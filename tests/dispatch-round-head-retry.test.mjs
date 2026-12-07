import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dispatchRound } from '../host/dispatch/round.js';

function fixture(statuses) {
  let index = 0;
  const submitted = [];
  const acquire = async (request) => {
    const status = statuses[Math.min(index, statuses.length - 1)];
    index += 1;
    if (status === 'granted') return { status: 'granted', lease: { leaseId: `l-${request.nodeId}` }, basis: 0 };
    return { status, reason: status === 'queued' ? 'maxRunningNodes=1 reached' : 'nope' };
  };
  return { acquire, submitted };
}

test('a queued head gets the slot that a lower-ranked node would otherwise take', async () => {
  const nodes = [
    { id: 'n-1', priority: { class: 'p0' } },
    { id: 'n-2', priority: { class: 'p2' } },
  ];
  // first attempt (head) queued, second (p2) granted, head retry granted
  const { acquire } = fixture(['queued', 'granted', 'granted']);
  const result = await dispatchRound({
    projectId: 'prj',
    candidates: nodes,
    requestFor: (projectId, node) => ({ requestId: `${node.id}`, projectId, nodeId: node.id, resources: {} }),
    brokerFor: () => ({ acquire }),
    submit: async (decision) => ({ ok: true }),
    maxStarts: 2,
  });
  assert.deepEqual(result.startedNodeIds, ['n-2', 'n-1'], 'the held-back head must get a second chance in the same round');
  assert.equal(result.started, 2);
});

test('no retry when nothing started', async () => {
  const nodes = [{ id: 'n-1', priority: { class: 'p0' } }, { id: 'n-2', priority: { class: 'p2' } }];
  const { acquire } = fixture(['queued', 'queued', 'queued']);
  const result = await dispatchRound({
    projectId: 'prj',
    candidates: nodes,
    requestFor: (projectId, node) => ({ requestId: `${node.id}`, projectId, nodeId: node.id, resources: {} }),
    brokerFor: () => ({ acquire }),
    submit: async () => ({ ok: true }),
    maxStarts: 2,
  });
  assert.equal(result.started, 0);
  assert.equal(result.startedNodeIds.length, 0);
});
