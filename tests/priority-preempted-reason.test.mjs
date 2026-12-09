/**
 * Wave39 (08 proposal): the p0 delayed record must distinguish a slot that is
 * genuinely full from a slot that another node took in the same round. The
 * starvation signature in wave31 (p0 head waiting while p2 nodes started
 * between its two acquire attempts) was invisible because blockedBy only
 * had `queued`/`max_running_nodes`; an inversion needs its own reason.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = fs.readFileSync(path.join(ROOT, 'host/dispatch/dispatch-once.js'), 'utf8');

test('a p0 that waits while the round started others reports preempted_this_round', () => {
  assert.match(source, /preempted_this_round/, 'the blockedBy chain must name inversions explicitly');
  // The chain must check startedInstead BEFORE the plain slot-full reason,
  // otherwise `max_running_nodes` keeps masking the inversion.
  const pre = source.indexOf('preempted_this_round');
  const slot = source.indexOf("'max_running_nodes'");
  assert.ok(pre > -1 && slot > -1 && pre < slot, 'preempted_this_round must precede max_running_nodes in the chain');
  assert.match(source, /startedInstead/, 'the wait row must carry which nodes started instead');
});

test('a p0 with a full slot and no other starts keeps reporting max_running_nodes', () => {
  // startedInstead is derived from round.startedNodeIds; when the round
  // started nothing (or only the p0 itself) the filter empties and the chain
  // falls through to max_running_nodes unchanged.
  assert.match(source, /filter\(\(id\) => id !== p0Candidate\.id\)/, 'the p0 itself must never be listed as startedInstead');
});
