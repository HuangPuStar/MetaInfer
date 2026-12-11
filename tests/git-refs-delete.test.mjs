/**
 * Deleting a MetaInfer project may also remove the refs the Host created for
 * it: node branches under refs/heads/dshex/<projectId>/ and seal tags under
 * refs/tags/dshex-sealed/<projectId>/. These tests cover the engine helper that
 * does the removal (real Git, temp repository) and the service wiring that
 * decides whether it runs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createGitEngine } from '../host/git-engine.js';
import { openStore } from '../host/store.js';
import { createKernel } from '../host/kernel/instance.js';
import { createLabService } from '../host/lab-service.js';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';

/** Real subprocess runner with the shape host/git-engine.js expects. */
function realSubprocess() {
  return {
    spawn(spec) {
      const child = spawn(spec.argv[0], spec.argv.slice(1), { cwd: spec.cwd, env: { ...process.env, ...spec.env } });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      const done = new Promise((resolve, reject) => {
        child.on('close', (exitCode, signal) => resolve({ exitCode, signal }));
        child.on('error', reject);
      });
      spec.signal?.addEventListener('abort', () => child.kill('SIGKILL'), { once: true });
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
    },
  };
}

async function engineHarness() {
  const root = await mkdtemp(path.join(tmpdir(), 'metainfer-refs-'));
  const engine = createGitEngine({ subprocess: realSubprocess() }, {
    platform: process.platform,
    reposRoot: path.join(root, 'repos'),
    gitExecutable: 'git',
  });
  return { engine, root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test('deleteManagedRefs removes only the project branches and seal tags', async () => {
  const { engine, root, cleanup } = await engineHarness();
  try {
    const dir = path.join(root, 'repo');
    await (await import('node:fs/promises')).mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'notes.md'), '# experiment\n');
    await engine.prepareRepo(dir);
    await engine.runGit(['-C', dir, 'branch', 'dshex/p-test/n-0001'], { cwd: dir });
    await engine.runGit(['-C', dir, 'branch', 'feature-keep'], { cwd: dir });
    await engine.runGit(['-C', dir, 'tag', 'dshex-sealed/p-test/n-0001'], { cwd: dir });

    const branches = await engine.listRefs(dir, 'refs/heads/dshex/p-test/');
    const tags = await engine.listRefs(dir, 'refs/tags/dshex-sealed/p-test/');
    assert.deepEqual(branches, ['refs/heads/dshex/p-test/n-0001']);
    assert.deepEqual(tags, ['refs/tags/dshex-sealed/p-test/n-0001']);

    const outcome = await engine.deleteManagedRefs(dir, [...branches, ...tags], { projectId: 'p-test' });
    assert.equal(outcome.removed, 2, JSON.stringify(outcome));
    assert.deepEqual(outcome.failed, []);
    assert.deepEqual(await engine.listRefs(dir, 'refs/heads/dshex/p-test/'), []);
    assert.deepEqual(await engine.listRefs(dir, 'refs/tags/dshex-sealed/p-test/'), []);
    // Unrelated refs and the default branch survive.
    assert.deepEqual(await engine.listRefs(dir, 'refs/heads/feature-keep'), ['refs/heads/feature-keep']);
  } finally {
    await cleanup();
  }
});

test('deleteManagedRefs refuses anything outside the dshex namespaces', async () => {
  const { engine, root, cleanup } = await engineHarness();
  try {
    const dir = path.join(root, 'repo');
    await (await import('node:fs/promises')).mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'notes.md'), '# experiment\n');
    const info = await engine.prepareRepo(dir);
    const outcome = await engine.deleteManagedRefs(dir, [
      `refs/heads/${info.defaultBranch}`,
      'refs/heads/dshex/other-project/n-0001',
      'refs/tags/v1.0.0',
    ], { projectId: 'p-test' });
    assert.equal(outcome.removed, 0);
    assert.equal(outcome.failed.length, 3);
    assert.deepEqual(await engine.listRefs(dir, `refs/heads/${info.defaultBranch}`), [`refs/heads/${info.defaultBranch}`]);
  } finally {
    await cleanup();
  }
});

async function serviceFixture(git) {
  const store = await openStore(storeContext(memoryDomain()));
  const projectId = 'refs-p';
  await store.saveProject({
    id: projectId, revision: 0, counters: { eventSeq: 0 },
    config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, maxNodes: 10 },
    repo: { path: '/nonexistent/repo', worktreeRoot: '/nonexistent/worktrees' },
    createdAt: 0, updatedAt: 0,
  });
  const kernel = createKernel({ store });
  kernel.load(projectId);
  await store.saveNode(projectId, {
    id: 'n-0001', projectId, title: 'refs probe', prompt: 'refs probe prompt', status: 'completed',
    needs: { gpu: 1 }, git: { worktreePath: '/nonexistent/repo/wt/n-0001', branch: 'dshex/refs-p/n-0001', baseCommit: 'x' },
    timestamps: { createdAt: 1, completedAt: 2 },
  });
  const service = createLabService({
    ctx: { effect: () => {}, get: () => null, logger: { info() {}, warn() {} } },
    store, kernel, git, runtime: null, transcript: null, orchestrator: null, auto: null,
    cluster: null, clusterAdmin: null,
  });
  return { store, service, projectId };
}

test('project deletion removes managed refs only when removeGitRefs is set', async () => {
  const calls = [];
  const git = {
    async listRefs(_root, prefix) {
      return prefix.includes('dshex-sealed')
        ? ['refs/tags/dshex-sealed/refs-p/n-0001']
        : ['refs/heads/dshex/refs-p/n-0001'];
    },
    async deleteManagedRefs(root, refs) {
      calls.push({ root, refs: [...refs].sort() });
      return { removed: refs.length, refs: [...refs], failed: [] };
    },
    async removeWorktree() { return true; },
  };
  const { store, service, projectId } = await serviceFixture(git);
  try {
    const result = await service.deleteProject(projectId, { removeGitRefs: true, humanConfirmed: true, exec: { kind: 'human', id: 'op' } });
    assert.equal(result.deleted, true, JSON.stringify(result));
    assert.equal(result.refsRemoved, 2, JSON.stringify(result));
    assert.equal(result.removeGitRefs, true);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].refs, [
      'refs/heads/dshex/refs-p/n-0001',
      'refs/tags/dshex-sealed/refs-p/n-0001',
    ]);
    assert.equal(store.getProject(projectId), undefined);
  } finally {
    await store.close();
  }
});

test('project deletion keeps the refs by default', async () => {
  const calls = [];
  const git = {
    async listRefs() { return ['refs/heads/dshex/refs-p/n-0001']; },
    async deleteManagedRefs(_root, refs) { calls.push(refs); return { removed: refs.length, refs, failed: [] }; },
    async removeWorktree() { return true; },
  };
  const { store, service, projectId } = await serviceFixture(git);
  try {
    const result = await service.deleteProject(projectId, { humanConfirmed: true, exec: { kind: 'human', id: 'op' } });
    assert.equal(result.deleted, true, JSON.stringify(result));
    assert.equal(result.refsRemoved, 0);
    assert.equal(calls.length, 0);
  } finally {
    await store.close();
  }
});
