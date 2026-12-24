import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';
import { openStore } from '../host/store.js';
import { createKernel } from '../host/kernel/instance.js';
import { createProposals } from '../host/experts/proposals.js';
import { normalizeConfig } from '../host/lab/config.js';
import { requestForProject } from '../host/dispatch/project-request.js';

const base = 'a'.repeat(40);
const good = 'b'.repeat(40);
const failedHead = 'c'.repeat(40);
const generation = 5000;
const execution = { profile: 'dsh', driver: 'dsh' };
const failed = {
  status: 'failed', needs: { gpu: 2 }, git: { headCommit: failedHead, baseCommit: base },
  error: { code: 'build_error' }, sessionId: 'old', attempts: [{ status: 'failed', sessionId: 'old' }],
};
const completed = { status: 'completed', report: { success: true }, git: { headCommit: good } };

async function setup(t, { rows = [failed], config = {}, state = {}, git = {}, repo = {}, counters = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mi-recovery-'));
  const store = await openStore(storeContext(memoryDomain(), { kernel: {
    walFile: join(root, 'wal.sqlite'), eventStoreRoot: join(root, 'events'), eventArchiveRoot: join(root, 'archive'), legacyEventsDir: join(root, 'legacy'),
  } }));
  const kernel = createKernel({ store });
  t.after(async () => { kernel.dispose(); await store.close(); await rm(root, { recursive: true, force: true }); });
  const project = () => store.getProject('p');
  const tags = [];
  await store.saveProject({
    id: 'p', revision: 1, mode: 'auto', repo: { path: root, worktreeRoot: root, baseCommit: base, ...repo },
    counters: { nodes: rows.length, nextNodeSeq: rows.length + 1, eventSeq: 0, ...counters },
    config: normalizeConfig({ executionMode: 'local', resourcePools: { gpu: 2 }, ...config }),
    autoState: {
      strategy: 'autonomous', status: 'running', startedAt: generation, windowWallTracked: true,
      autonomy: { recoveries: 1, maxRecoveries: 6 }, ...state,
    },
  });
  const ids = [];
  for (const row of rows) {
    const id = 'n-' + String(ids.length + 1).padStart(4, '0');
    await store.saveNode('p', { id, projectId: 'p', rev: 1, title: 'source', prompt: 'original experiment',
      timestamps: { createdAt: 1 }, execution, needs: {}, ...row });
    ids.push(id);
  }
  kernel.load('p');
  const { createRecoveryNode } = createProposals({
    store, kernel, requireProject: project,
    git: {
      commitWorktree: () => assert.fail('must not read or commit a dirty worktree'),
      tagCommit: async (...args) => { tags.push(args); },
      ...git,
    },
    commitMutations: async (pid, mutations, options) => {
      assert.ok(store.isProjectLocked(pid));
      const result = await kernel.executor.commitLocked(pid, { actor: { kind: 'system', id: 'autonomous' }, mutations, ...options });
      assert.equal(result.ok, true, JSON.stringify(result));
      return result;
    },
  });
  const sourceId = ids.at(-1);
  const recover = options => createRecoveryNode('p', {
    sourceId, generation, attempt: 1, kind: 'repair', title: 'Repair build',
    prompt: 'Diagnose and correct the compile failure, then run the original tests.',
    reason: 'Compiler returned 1', isCurrent: () => true, ...options,
  });
  return { store, kernel, project, recover, tags, sourceId };
}

test('autonomous repair of a failed root uses the immutable base and creates a fresh planned node exactly once', async t => {
  const { store, recover, tags, project } = await setup(t);
  const before = structuredClone(store.getNode('p', 'n-0001'));
  const [one, two] = await Promise.all([recover(), recover()]);
  assert.equal(one.created, true);
  assert.equal(two.created, false);
  const n = one.node;
  assert.equal(two.node.id, n.id);
  assert.equal(n.id, 'n-0002');
  assert.equal(n.status, 'planned');
  assert.equal(n.parentId, null);
  assert.equal(n.git.baseCommit, base);
  assert.equal(n.git.headCommit, null);
  assert.equal(n.git.branch, 'dshex/p/n-0002');
  assert.equal(n.git.worktreePath, join(project().repo.worktreeRoot, n.id));
  assert.equal(n.recovery.sourceId, before.id);
  assert.equal(n.recovery.attempt, 1);
  assert.notEqual(n.sessionId, before.sessionId);
  assert.equal(n.lease, undefined);
  assert.equal(n.claim, undefined);
  assert.deepEqual(tags, []);
  assert.deepEqual(store.getNode('p', before.id), before);
  assert.equal(project().counters.nodes, 2);
  assert.equal(project().counters.nextNodeSeq, 3);
  assert.equal(project().revision, 2);
  assert.equal(store.pageEvents('p').events.filter(e => e.type === 'node/created').length, 1);
});

test('recovery skips unsuccessful results and uses the closest successful ancestor, sealing it in the same revision', async t => {
  const { recover, tags, store, project } = await setup(t, { rows: [
    completed,
    { ...completed, parentId: 'n-0001', report: { success: false }, git: { headCommit: failedHead } },
    { ...failed, parentId: 'n-0002' },
  ] });
  const { node } = await recover({ kind: 'alternative' });
  assert.equal(node.parentId, 'n-0001');
  assert.equal(node.git.baseCommit, good);
  assert.equal(node.recovery.sourceId, 'n-0003');
  assert.equal(node.recovery.kind, 'alternative');
  assert.deepEqual(tags, [[project().repo.path, 'dshex-sealed/p/n-0001', good]]);
  assert.ok(store.getNode('p', 'n-0001').timestamps.sealedAt);
  assert.equal(project().revision, 2);
});

test('verification starts from the selected result and cannot verify a failed source', async t => {
  const { recover } = await setup(t, { rows: [completed, { ...failed, parentId: 'n-0001' }] });
  await assert.rejects(recover({ kind: 'verify' }), { code: 'recovery_blocked' });
  const { node } = await recover({ kind: 'verify', sourceId: 'n-0001' });
  assert.equal(node.git.baseCommit, good);
  assert.equal(node.recovery.kind, 'verify');
  assert.equal(node.parentId, 'n-0001');
});

test('failed source base is accepted only after explicit commit resolution if project base is missing', async t => {
  let resolved = failedHead;
  const { recover } = await setup(t, { repo: { baseCommit: null }, git: { resolveBranch: async () => resolved } });
  await assert.rejects(recover(), { code: 'recovery_blocked' });
  resolved = base;
  assert.equal((await recover()).node.git.baseCommit, base);
});

test('autonomous materialization fences stale requests, hard budgets and capacity', async t => {
  const configs = [
    [{ state: { status: 'paused' } }, 'auto_stopped'],
    [{ state: { strategy: 'standard' } }, 'auto_stopped'],
    [{ config: { auto: { maxTokens: 100 } }, counters: { tokensUsed: 100 } }, 'auto_stopped'],
    [{ config: { auto: { maxCostUsd: 1 } }, counters: { costUsd: 1 } }, 'auto_stopped'],
    [{ config: { auto: { maxWallClockMs: 60000 } }, state: { windowActiveWallMs: 60000 } }, 'auto_stopped'],
    [{ config: { maxNodes: 1 } }, 'max_nodes'],
    [{ state: { autonomy: { recoveries: 2, maxRecoveries: 3 } } }, 'recovery_exhausted'],
  ];
  for (const [options, code] of configs) {
    await t.test(JSON.stringify(options), async sub => {
      const { recover, project } = await setup(sub, options);
      await assert.rejects(recover(), { code });
      assert.equal(project().revision, 1);
    });
  }
});

test('unknown cleanup, admission, active leases and pending reviews cannot be bypassed', async t => {
  for (const hold of [{ claim: {} }, { lease: {} }, { cleanup: { verifiedClean: false } },
    { hostBudgetReservation: { state: 'bound' } }, { dispatchHold: { reason: 'operator' } },
    { pendingHighReview: {} }, { priority: { class: 'deferred' } }, { sandbox: { verifiedClean: false } }]) {
    await t.test(Object.keys(hold)[0], async sub => {
      const { recover, project } = await setup(sub, { rows: [{ ...failed, ...hold }] });
      await assert.rejects(recover(), { code: 'recovery_blocked' });
      assert.equal(project().revision, 1);
    });
  }
});

test('stop during tag preparation leaves both the proposed recovery and parent seal uncommitted', async t => {
  let current = true;
  const { recover, project, store } = await setup(t, {
    rows: [completed], git: { tagCommit: async () => { current = false; } },
  });
  await assert.rejects(recover({ isCurrent: () => current }), { code: 'auto_stopped' });
  assert.equal(store.getNode('p', 'n-0001').timestamps.sealedAt, undefined);
  assert.equal(project().revision, 1);
});

test('the commit rechecks generation and reviewed revision after waiting for the project lock', async t => {
  const { recover, store, project } = await setup(t);
  await assert.rejects(recover({ generation: generation + 1 }), { code: 'auto_stopped' });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const held = store.withProjectLock('p', async () => {
    entered.resolve();
    await release.promise;
    await store.saveNode('p', { ...store.getNode('p', 'n-0001'), rev: 2 });
  });
  await entered.promise;
  const queued = recover({ sourceRevision: 1 });
  release.resolve();
  await held;
  await assert.rejects(queued, { code: 'stale_basis' });
  assert.equal(project().counters.nodes, 1);
});

test('an OpenSandbox recovery cannot silently move to the host, or discard the original GPU shape', async t => {
  const profile = { driver: 'dsh', sandboxProfile: 'pclab19' };
  const { recover, project } = await setup(t, {
    rows: [{ ...failed, execution: { ...profile, profile: 'isolated' } }],
    config: { executionMode: 'opensandbox', execution: { defaultProfile: 'isolated', profiles: { isolated: profile } } },
  });
  await assert.rejects(recover({ needs: { gpu: 1 } }), { code: 'invalid_needs' });
  const { node } = await recover();
  assert.equal(node.execution.sandboxProfile, profile.sandboxProfile);
  assert.equal(requestForProject(project(), node).brokerId, 'sandbox-admission');
});

test('preserve CPU-only, on-demand, physical pins, named pools and the original execution profile', async t => {
  const cpu = await setup(t, { rows: [{ ...failed, needs: {}, cpuOnly: true }], config: { gpuMode: 'on_demand' } });
  await assert.rejects(cpu.recover({ needs: { gpu: 1 } }), { code: 'invalid_needs' });
  assert.equal((await cpu.recover()).node.cpuOnly, true);
  const pinned = await setup(t, { config: { devicePolicy: { physicalDevices: [0, 1] } } });
  await assert.rejects(pinned.recover({ needs: { gpu: 1 } }), { code: 'invalid_needs' });
  const soft = await setup(t, {
    rows: [{ ...failed, needs: { gpu: 0, slots: 1 }, requestedGpu: 2,
      execution: { profile: 'dsh-custom', driver: 'dsh', model: 'm-custom' } }],
    config: { gpuMode: 'on_demand', resourcePools: { gpu: 2, slots: 1 } },
  });
  const { node } = await soft.recover({ needs: { gpu: 1 } });
  assert.deepEqual(node.needs, { gpu: 0, slots: 1 });
  assert.equal(node.requestedGpu, 1);
  assert.equal(node.execution.profile, 'dsh-custom');
  assert.equal(requestForProject(soft.project(), node).amount, 0);

  // Non-DSH drivers (such as codex) have no gpu_job_run tool, so recovery
  // preserves driver/sandboxMode while keeping GPU demand in needs.gpu.
  const codexSoft = await setup(t, {
    rows: [{ ...failed, needs: { gpu: 0, slots: 1 }, requestedGpu: 2,
      execution: { profile: 'isolated', driver: 'codex', sandboxMode: 'read-only' } }],
    config: { gpuMode: 'on_demand', resourcePools: { gpu: 2, slots: 1 } },
  });
  const { node: codexNode } = await codexSoft.recover({ needs: { gpu: 1 } });
  assert.deepEqual(codexNode.needs, { gpu: 1, slots: 1 });
  assert.equal(codexNode.requestedGpu, undefined);
  assert.equal(codexNode.execution.sandboxMode, 'read-only');
  assert.equal(requestForProject(codexSoft.project(), codexNode).amount, 1);
});
