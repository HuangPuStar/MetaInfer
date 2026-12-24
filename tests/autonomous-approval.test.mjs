import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBranches } from '../host/experts/branches.js';
import { createProposals } from '../host/experts/proposals.js';
import { canAutoApprove } from '../host/experts/autonomous-approval.js';
import { createKernel } from '../host/kernel/instance.js';
import { normalizeConfig } from '../host/lab/config.js';
import { openStore } from '../host/store.js';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';

async function fixture(t, { acceptMode = 'confirm', strategy = 'autonomous', hasRun = true, git = {}, config = {}, proposal = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mi-approval-'));
  const store = await openStore(storeContext(memoryDomain(), { kernel: {
    walFile: join(root, 'wal.sqlite'), eventStoreRoot: join(root, 'store'),
    legacyEventsDir: join(root, 'legacy'), eventArchiveRoot: join(root, 'archive'),
  } }));
  const kernel = createKernel({ store });
  t.after(async () => { kernel.dispose(); await store.close(); await rm(root, { recursive: true, force: true }); });
  const generation = Date.now();
  const options = { generation, isCurrent: () => true };
  await store.saveProject({
    id: 'p', name: 'test', revision: 1, mode: 'auto',
    autoState: { strategy, startedAt: generation, status: 'running', segmentStartedAt: generation },
    config: normalizeConfig({ executionMode: 'local', resourcePools: { gpu: 1 }, advisor: { acceptMode }, ...config }),
    repo: { path: root, worktreeRoot: root, baseCommit: 'a'.repeat(40) },
    counters: { nodes: 1, nextNodeSeq: 2, eventSeq: 0 },
  });
  await store.saveNode('p', {
    id: 'n-0001', projectId: 'p', status: 'completed', rev: 1,
    title: 'Baseline', prompt: 'Measure the baseline', needs: {},
    git: { headCommit: 'a'.repeat(40), worktreePath: join(root, 'n-0001') },
    timestamps: { createdAt: 1, completedAt: 2 },
  });
  if (hasRun) await store.saveRun('p', { id: 'r', projectId: 'p', role: 'advisor', status: 'completed', startedAt: generation });
  kernel.load('p');
  const project = () => store.getProject('p');
  const node = () => store.getNode('p', 'n-0002');
  const parent = () => store.getNode('p', 'n-0001');
  const deps = {
    store, kernel, requireProject: project, persistEvent: async () => {},
    git: { commitWorktree: async () => ({ head: 'a'.repeat(40) }), tagCommit: async () => {}, ...git },
    reviewClaims: { claim: () => ({ ok: true }), releaseAll() {} },
    commitMutations: (pid, mutations, meta) => store.withWritePermit(() => kernel.executor.commitLocked(pid, {
      mutations, actor: { kind: 'system', id: meta?.source ?? 'fixture' }, causeId: meta?.causeId,
      expectedProjectRevision: meta?.expectedProjectRevision,
    })),
  };
  const proposals = createProposals(deps);
  const branches = createBranches({ ...deps, ...proposals });
  const applied = await proposals.applyAdvisorOutput('p', { id: 'c', advisorRunId: 'r' }, {
    proposals: [{ title: 'Test a second version', prompt: 'Compare a different kernel with the baseline.', parentId: 'n-0001', needs: {}, cpuOnly: true, ...proposal }],
  }, []);
  assert.deepEqual(applied.rejected, []);
  return {
    store, kernel, project, node, parent, options, proposals, branches,
    approve: () => branches.approveProposal('p', 'n-0002', options),
    manual: () => branches.approveProposal('p', 'n-0002'),
  };
}

test('autonomous approval changes an advisor proposal to planned and seals the parent atomically', async (t) => {
  const f = await fixture(t);
  assert.equal(canAutoApprove(f.project(), f.node(), f.store.listNodes('p')), true);
  const revision = f.project().revision;
  await f.approve();
  assert.equal(f.project().revision, revision + 1);
  assert.equal(f.node().status, 'planned');
  assert.equal(f.node().cpuOnly, true);
  assert.equal(f.node().proposal, undefined);
  assert.ok(f.parent().timestamps.sealedAt);
  assert.equal(f.node().approvedBy.sourceRunId, 'r');
  assert.equal(f.node().approvedBy.autoGeneration, f.options.generation);
  const approvals = f.store.pageEvents('p').events.filter((e) => e.type === 'node/approved');
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].data.strategy, 'autonomous');
  await assert.rejects(f.approve, { code: 'node_not_proposed' });
});

test('ordinary confirm still requires a person, ordinary auto still materializes directly', async (t) => {
  const f = await fixture(t, { strategy: 'standard', hasRun: false });
  assert.equal(f.node().status, 'proposed');
  await assert.rejects(f.approve, { code: 'auto_stopped' });
  await f.manual();
  assert.equal(f.node().status, 'planned');
  assert.equal(f.node().approvedBy, undefined);
  const g = await fixture(t, { acceptMode: 'auto', strategy: 'standard' });
  assert.equal(g.node().status, 'planned');
});

test('only trusted ordinary proposals within budget and current execution policy pass preflight', async (t) => {
  const f = await fixture(t);
  const allowed = (patch = {}, parentPatch = {}, projectPatch = {}) => {
    const child = { ...f.node(), ...patch };
    return canAutoApprove({ ...f.project(), ...projectPatch }, child, [{ ...f.parent(), ...parentPatch }, child]);
  };
  assert.equal(allowed(), true);
  for (const patch of [
    { createdBy: 'user' }, { createdByRunId: null }, { pendingHighReview: {} },
    { highReview: { status: 'unreviewed' } }, { requiresHumanApproval: true }, { risk: 'high' },
    { kind: 'merge' }, { claim: {} }, { lease: {} }, { projectId: 'other' }, { dispatchHold: {} },
    { priority: { class: 'deferred' } }, { needs: { gpu: 1 } }, { requestedGpu: 1 },
    { cpuOnly: false, needs: { gpu: 2 } }, { cpuOnly: false, needs: {} },
    { execution: { ...f.node().execution, sandboxProfile: 'pclab19' } },
  ]) assert.equal(allowed(patch), false, JSON.stringify(patch));
  for (const patch of [
    { projectId: 'other' }, { status: 'failed' }, { archivedAt: 10 }, { pendingHighReview: {} },
    { hostBudgetCleanup: { verifiedClean: false } }, { git: { headCommit: 'b'.repeat(40) } },
  ]) assert.equal(allowed({}, patch), false, JSON.stringify(patch));
  for (const patch of [
    { disputes: [{ status: 'pending', target: { nodeId: f.node().id } }] },
    { intents: [{ status: 'pending', kind: 'appeal', target: { nodeId: f.parent().id } }] },
    { config: { ...f.project().config, maxNodes: 1 } },
    { config: { ...f.project().config, auto: { maxTokens: 19 } }, counters: { tokensUsed: 19 } },
    { autoState: { ...f.project().autoState, status: 'paused' } },
  ]) assert.equal(allowed({}, {}, patch), false, JSON.stringify(patch));
});

test('missing durable advisor run prevents autonomous approval', async (t) => {
  const f = await fixture(t, { hasRun: false });
  await assert.rejects(f.approve, { code: 'approval_required' });
  assert.equal(f.node().status, 'proposed');
  assert.equal(f.parent().timestamps.sealedAt, undefined);
});

for (const method of ['commitWorktree', 'tagCommit']) {
  test('stop during ' + method + ' leaves the proposal pending and parent mutable', async (t) => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const f = await fixture(t, { git: { [method]: async () => {
      entered.resolve();
      await release.promise;
      return { head: 'a'.repeat(40) };
    } } });
    const before = f.project().revision;
    const task = f.approve();
    try {
      await Promise.race([entered.promise, task.then(() => assert.fail('unexpected approval'))]);
      f.options.isCurrent = () => false;
    } finally { release.resolve(); }
    await assert.rejects(task, { code: 'auto_stopped' });
    assert.equal(f.project().revision, before);
    assert.equal(f.node().status, 'proposed');
    assert.equal(f.parent().timestamps.sealedAt, undefined);
  });
}

test('on-demand GPU declaration survives approval, stale generations cannot approve it', async (t) => {
  const f = await fixture(t, { config: { gpuMode: 'on_demand' }, proposal: { needs: { gpu: 1 }, cpuOnly: false } });
  f.options.generation--;
  await assert.rejects(f.approve, { code: 'auto_stopped' });
  f.options.generation++;
  await f.approve();
  assert.equal(f.node().requestedGpu, 1);
  assert.equal(f.node().needs.gpu, 0);
});

test('a disputed sibling does not prevent an ordinary lead proposal from advancing', async (t) => {
  const f = await fixture(t);
  await f.store.saveRun('p', { id: 'lead-run', projectId: 'p', status: 'completed', role: 'lead' });
  const out = await f.proposals.applyAdvisorOutput('p', { id: 'c2', leadRunId: 'lead-run' }, {
    proposals: [{ parentId: 'n-0001', title: 'Measure control overhead', prompt: 'Run the scheduler benchmark with a fixed allocation.', needs: { gpu: 1 } }],
  }, [], { createdBy: 'lab-lead' });
  assert.deepEqual(out.rejected, []);
  assert.deepEqual(out.createdNodeIds, ['n-0003']);
  await f.store.saveProject({ ...f.project(), disputes: [{ status: 'pending', target: { nodeId: 'n-0002' } }] });
  await assert.rejects(f.approve, { code: 'approval_required' });
  const result = await f.branches.approveProposal('p', 'n-0003', f.options);
  assert.equal(result.node.status, 'planned');
  assert.equal(result.node.approvedBy.sourceRunId, 'lead-run');
  assert.equal(f.node().status, 'proposed');
});

test('lock recovery checks the latest budget before any Git operation', async (t) => {
  let madeCommit = false;
  const f = await fixture(t, { config: { auto: { maxTokens: 20 } }, git: {
    commitWorktree: async () => { madeCommit = true; return { head: 'a'.repeat(40) }; },
  } });
  const original = f.kernel.executor.ensureRecoveredLocked;
  f.kernel.executor.ensureRecoveredLocked = async (pid) => {
    assert.equal(f.store.isProjectLocked(pid), true);
    const p = f.project();
    await f.store.saveProject({ ...p, counters: { ...p.counters, tokensUsed: 20 } });
  };
  try { await assert.rejects(f.approve, { code: 'auto_stopped' }); }
  finally { f.kernel.executor.ensureRecoveredLocked = original; }
  assert.equal(madeCommit, false);
  assert.equal(f.node().status, 'proposed');
});

test('concurrent autonomous approval is committed once', async (t) => {
  const f = await fixture(t);
  const settled = await Promise.allSettled([f.approve(), f.approve()]);
  assert.equal(settled.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(settled.find((result) => result.status === 'rejected').reason.code, 'node_not_proposed');
  assert.equal(f.store.pageEvents('p').events.filter((e) => e.type === 'node/approved').length, 1);
});
