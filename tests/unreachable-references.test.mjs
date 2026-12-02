/**
 * #5B (08 report, n-0106): a proposal whose prompt references a node that is
 * not reachable through the proposed parents' chains is a structural deadlock
 * (the deferred child hangs off the wrong parent, e.g. needs n-0105's
 * conclusion but the edge goes to n-0104). The scanner must flag it so the
 * proposal is rejected at materialization.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { unreachableNodeReferences } from '../host/orchestrator.js';

const nodes = [
  { id: 'n-0001', parentId: null },
  { id: 'n-0104', parentId: 'n-0001' },
  { id: 'n-0105', parentId: 'n-0001' },
  { id: 'n-0103', parentId: 'n-0105' },
];

test('a reference reachable through the parent chain passes', () => {
  const bad = unreachableNodeReferences(
    { title: 'child', prompt: 'use n-0104 results' },
    nodes,
    ['n-0104'],
  );
  assert.deepEqual(bad, []);
});

test('the n-0106 case: referencing n-0105 with the edge on n-0104 is flagged', () => {
  const bad = unreachableNodeReferences(
    { title: 'child', prompt: 'needs the conclusion of n-0105 before proceeding' },
    nodes,
    ['n-0104'],
  );
  assert.deepEqual(bad, ['n-0105']);
});

test('a reference reachable through a grandparent chain passes', () => {
  const bad = unreachableNodeReferences(
    { title: 'child', prompt: 'build on n-0103 and n-0105' },
    nodes,
    ['n-0103'],
  );
  assert.deepEqual(bad, []);
});

test('unknown node ids are ignored (the lead may cite a typo; only real, unreachable ones block)', () => {
  const bad = unreachableNodeReferences(
    { title: 'child', prompt: 'see n-9999 for details' },
    nodes,
    ['n-0104'],
  );
  assert.deepEqual(bad, []);
});

test('multiple unreachable references are all reported', () => {
  const bad = unreachableNodeReferences(
    { title: 'child', prompt: 'compare n-0105 against n-0103' },
    nodes,
    ['n-0104'],
  );
  assert.deepEqual(bad.sort(), ['n-0103', 'n-0105']);
});
