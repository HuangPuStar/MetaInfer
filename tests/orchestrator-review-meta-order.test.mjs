import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// Bug 48 (fixed upstream in 328b8c5 as metaWithWarning): the #47
// prose-citation warning block read `reviewMeta` inside its temporal dead
// zone, so every lead proposal that passed checkProposal crashed with
// "Cannot access 'reviewMeta' before initialization" and created zero
// nodes. This lint-style regression test pins the ordering so the crash
// class cannot silently return via refactors of the proposal-
// materialization block, independent of the local variable's name.
test('orchestrator proposal path: warning meta is computed after reviewMeta exists', () => {
  const src = readFileSync(join(root, 'host/experts/proposals.js'), 'utf8');
  const decl = src.indexOf('const reviewMeta = {');
  const warningMatch = src.match(/const (?:reviewMetaWithWarning|metaWithWarning) =/);
  assert.ok(decl !== -1, 'reviewMeta declaration not found');
  assert.ok(warningMatch, 'warning-meta computation not found');
  assert.ok(
    decl < warningMatch.index,
    `reviewMeta (offset ${decl}) must be declared before ${warningMatch[0].trim()} (offset ${warningMatch.index}); ` +
      'a referenceWarning proposal would hit a temporal-dead-zone ReferenceError otherwise',
  );
  // and the creation calls must consume the warning-carrying meta, not bare reviewMeta
  assert.ok(/createChild\(project, check\.parent, check\.spec, (?:reviewMetaWithWarning|metaWithWarning)\)/.test(src));
  assert.ok(!/createChild\(project, check\.parent, check\.spec, reviewMeta\)/.test(src));
});
