import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSynthesizedMerge } from '../host/orchestrator.js';

const parents = [
  { id: 'n-0002', title: 'a', git: { headCommit: 'aaa111' } },
  { id: 'n-0004', title: 'b', git: { headCommit: 'bbb222' } },
];

test('a synthesized join is terminal and never needs a worker session', () => {
  const node = buildSynthesizedMerge({
    projectId: 'prj-x', nodeId: 'n-0009', title: 'Merge: a + b [abcdef]', prompt: 'merge them please',
    parents, ids: ['n-0002', 'n-0004'], taskType: 'experiment', timeboxMinutes: 10,
    worktreeRoot: '/repos/x/.worktrees', now: 1700000000000,
  });
  assert.equal(node.status, 'completed');
  assert.equal(node.kind, 'merge');
  assert.deepEqual(node.attempts, [], 'no attempt is recorded: nothing ran');
  assert.equal(node.merge.state, 'synthesized');
  assert.equal(node.merge.synthesizedAt, 1700000000000);
  assert.equal(node.timestamps.finishedAt, 1700000000000);
  assert.equal(node.git.headCommit, 'aaa111');
  assert.match(node.reportText, /n-0002 at aaa111/);
  assert.match(node.reportText, /n-0004 at bbb222/);
});

test('a parent without a commit still produces a complete record', () => {
  const node = buildSynthesizedMerge({
    projectId: 'prj-y', nodeId: 'n-0003', title: 'Merge', prompt: 'merge them please',
    parents: [{ id: 'n-0001', title: 'a', git: {} }, parents[1]], ids: ['n-0001', 'n-0004'],
    taskType: 'experiment', timeboxMinutes: 10, worktreeRoot: '/w',
  });
  assert.equal(node.merge.prepared[0].headCommit, null);
  assert.match(node.reportText, /n-0001 at unknown/);
});
