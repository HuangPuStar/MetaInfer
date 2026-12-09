/**
 * The merge stall watchdog: a running merge attempt that has been silent for six
 * minutes has a dead provider stream. It must be ended early instead of holding
 * the slot until the node deadline and failing with an opaque reason (two E6
 * merges were observed failing exactly that way after 20 silent minutes).
 *
 * Run: node scripts/host-stall-selftest.mjs
 */
import assert from 'node:assert/strict';
import { MERGE_STALL_MS, mergeAttemptStalled } from '../host/runtime.js';

let checks = 0;
function ok(label) { checks += 1; console.log(`ok   ${label}`); }

const now = 1_000_000_000_000;

assert.equal(MERGE_STALL_MS, 6 * 60_000, 'the default silence threshold is six minutes');
ok('the default stall threshold is six minutes');

assert.equal(
  mergeAttemptStalled({ kind: 'merge', phase: 'running', lastActivityAt: now - MERGE_STALL_MS - 1, now }),
  true,
  'a merge silent past the threshold is stalled',
);
ok('a running merge silent past the threshold is stalled');

assert.equal(
  mergeAttemptStalled({ kind: 'merge', phase: 'running', lastActivityAt: now - MERGE_STALL_MS + 1, now }),
  false,
  'a merge still inside the threshold is not stalled',
);
ok('a merge inside the threshold is left running');

assert.equal(
  mergeAttemptStalled({ kind: 'worker', phase: 'running', lastActivityAt: now - 60 * 60_000, now }),
  false,
  'workers may legitimately run a long tool call, so they are never stall-killed',
);
ok('workers are never stall-killed');

assert.equal(
  mergeAttemptStalled({ kind: 'merge', phase: 'idle', lastActivityAt: now - 60 * 60_000, now }),
  false,
  'an idle merge waiting for the human finish_merge click is not stalled',
);
ok('an idle merge waiting for the human click is left alone');

assert.equal(
  mergeAttemptStalled({ kind: 'merge', phase: 'running', lastActivityAt: 0, now }),
  false,
  'a missing activity stamp is not proof of a stall',
);
ok('a missing activity stamp is not a stall');

assert.equal(
  mergeAttemptStalled({ kind: 'merge', phase: 'running', lastActivityAt: now - 10_000, now, stallMs: 5_000 }),
  true,
  'the threshold is configurable for tests',
);
ok('the threshold is injectable');

console.log(`\n${checks} stall watchdog checks passed`);
