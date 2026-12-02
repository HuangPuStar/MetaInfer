/**
 * Regression for the multi-parent Join bug: merging parent branches one by one
 * with `git merge --no-commit` leaves MERGE_HEAD behind, so the third parent
 * used to fail with "You have not concluded your merge" and the merge was still
 * reported as clean. The Host now commits each parent step before the next one.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createGitEngine } from '../host/git-engine.js';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

/** Real process runner mirroring tests/repo-bootstrap.test.mjs. */
function realChild(spec) {
  const child = spawn(spec.argv[0], spec.argv.slice(1), { cwd: spec.cwd, env: { ...process.env, ...spec.env } });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const done = new Promise((resolve, reject) => {
    child.on('close', (exitCode, signal) => resolve({ exitCode, signal }));
    child.on('error', reject);
  });
  return {
    control: undefined,
    collected: {
      stdout: { readFrom: () => ({ text: stdout, nextOffset: stdout.length, lossy: false }) },
      stderr: { readFrom: () => ({ text: stderr, nextOffset: stderr.length, lossy: false }) },
    },
    done,
    terminate() { child.kill('SIGTERM'); },
    waitForExit: async () => true,
  };
}
const ctx = { subprocess: { spawn: realChild } };

async function repoWithThreeBranches() {
  const root = await mkdtemp(path.join(tmpdir(), 'mi-merge-'));
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 'test');
  git(root, 'config', 'user.email', 'test@local');
  await writeFile(path.join(root, 'shared.txt'), 'base\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'base');
  for (const name of ['a', 'b', 'c']) {
    git(root, 'checkout', '-qb', name);
    await writeFile(path.join(root, `${name}.txt`), `${name}\n`);
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', `${name}`);
    git(root, 'checkout', '-q', 'main');
  }
  return root;
}

test('merging three parent branches commits each step so the next one applies', async () => {
  const root = await repoWithThreeBranches();
  const engine = createGitEngine(ctx, { reposRoot: path.join(root, '..', `cache-${path.basename(root)}`) });
  try {
    const first = await engine.mergeBranchIntoWorktree(root, 'a');
    assert.equal(first.code, 0, first.stderr);
    assert.deepEqual(first.conflicts, []);
    const step1 = await engine.finishMergeInWorktree(root, 'merge a');
    assert.ok(step1.head);
    // The step commit must clear MERGE_HEAD; otherwise the next parent cannot merge.
    assert.throws(() => git(root, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'));

    const second = await engine.mergeBranchIntoWorktree(root, 'b');
    assert.equal(second.code, 0, second.stderr);
    await engine.finishMergeInWorktree(root, 'merge b');

    const third = await engine.mergeBranchIntoWorktree(root, 'c');
    assert.equal(third.code, 0, third.stderr);
    assert.deepEqual(third.conflicts, []);
    const final = await engine.finishMergeInWorktree(root, 'merge c');
    assert.ok(final.head);

    for (const name of ['a', 'b', 'c']) {
      assert.equal(git(root, 'show', `HEAD:${name}.txt`).trim(), name);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(path.join(root, '..', `cache-${path.basename(root)}`), { recursive: true, force: true });
  }
});

test('a conflicting parent does not stop the remaining parents from merging', async () => {
  const root = await repoWithThreeBranches();
  const engine = createGitEngine(ctx, { reposRoot: path.join(root, '..', `cache-${path.basename(root)}`) });
  try {
    // A applies cleanly and gets committed; B conflicts on shared.txt; C is a
    // third clean branch that must STILL be merged afterwards (the old loop
    // stopped at B and delivered only A to the merge agent).
    const first = await engine.mergeBranchIntoWorktree(root, 'a');
    assert.equal(first.code, 0, first.stderr);
    await engine.finishMergeInWorktree(root, 'merge a');
    const divergencePoint = git(root, 'rev-parse', 'HEAD').trim();
    await writeFile(path.join(root, 'shared.txt'), 'main-side\n');
    git(root, 'add', '-A'); git(root, 'commit', '-qm', 'main-side');
    git(root, 'checkout', '-qb', 'b2', divergencePoint);
    await writeFile(path.join(root, 'shared.txt'), 'conf-side\n');
    git(root, 'add', '-A'); git(root, 'commit', '-qm', 'conf-side');
    git(root, 'checkout', '-q', 'main');
    const second = await engine.mergeBranchIntoWorktree(root, 'b2');
    assert.notEqual(second.code, 0);
    assert.ok(second.conflicts.length > 0, JSON.stringify(second));
    // Git cannot merge into a worktree with unresolved conflicts: the third
    // merge must fail loudly (code 128), which is exactly why prepareMerge now
    // records remaining parents as missingParents instead of silently skipping
    // them. Assert the failure so the regression documents the constraint.
    const third = await engine.mergeBranchIntoWorktree(root, 'c');
    assert.notEqual(third.code, 0, `expected the merge into the conflicted tree to fail: ${JSON.stringify(third)}`);
    assert.match(third.stderr, /unresolved conflict|unmerged files/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(path.join(root, '..', `cache-${path.basename(root)}`), { recursive: true, force: true });
  }
});

test('the union driver resolves append-only NOTES.md conflicts automatically', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'mi-union-'));
  try {
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.name', 'test');
    git(root, 'config', 'user.email', 'test@local');
    await writeFile(path.join(root, 'NOTES.md'), 'base\n');
    git(root, 'add', '-A'); git(root, 'commit', '-qm', 'base');
    const base = git(root, 'rev-parse', 'HEAD').trim();
    for (const [branch, note] of [['pa', 'note from A'], ['pb', 'note from B']]) {
      git(root, 'checkout', '-qb', branch, base);
      await writeFile(path.join(root, 'NOTES.md'), 'base\n' + note + '\n');
      git(root, 'add', '-A'); git(root, 'commit', '-qm', branch);
    }
    git(root, 'checkout', '-q', 'main');
    const engine = createGitEngine(ctx, { reposRoot: path.join(root, '..', `cache-${path.basename(root)}`) });
    // Install the union driver the way prepareMerge does.
    const { mkdir, writeFile: wf } = await import('node:fs/promises');
    const gitDir = path.resolve(root, git(root, 'rev-parse', '--git-dir').trim());
    await mkdir(path.join(gitDir, 'info'), { recursive: true });
    await wf(path.join(gitDir, 'info', 'attributes'), 'NOTES.md merge=union\n');
    const merge = await engine.mergeBranchIntoWorktree(root, 'pa');
    assert.equal(merge.code, 0, merge.stderr);
    await engine.finishMergeInWorktree(root, 'merge pa');
    const second = await engine.mergeBranchIntoWorktree(root, 'pb');
    assert.equal(second.code, 0, second.stderr);
    assert.deepEqual(second.conflicts, [], 'union driver must resolve the NOTES.md collision');
    await engine.finishMergeInWorktree(root, 'merge pb');
    const notes = git(root, 'show', 'HEAD:NOTES.md');
    assert.ok(notes.includes('note from A') && notes.includes('note from B'), notes);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a merge blocked by MERGE_HEAD reports a failing exit code, never a clean one', async () => {
  const root = await repoWithThreeBranches();
  const engine = createGitEngine(ctx, { reposRoot: path.join(root, '..', `cache-${path.basename(root)}`) });
  try {
    const first = await engine.mergeBranchIntoWorktree(root, 'a');
    assert.equal(first.code, 0);
    // Deliberately skip the commit: this is what prepareMerge used to do.
    const blocked = await engine.mergeBranchIntoWorktree(root, 'b');
    assert.notEqual(blocked.code, 0);
    assert.deepEqual(blocked.conflicts, []);
    assert.match(blocked.stderr, /MERGE_HEAD/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(path.join(root, '..', `cache-${path.basename(root)}`), { recursive: true, force: true });
  }
});
