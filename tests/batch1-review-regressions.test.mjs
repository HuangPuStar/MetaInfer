/**
 * Batch 1 reviewer-verified regression tests:
 *  1. Terminal sweep concurrent owner switch (attempt 1 -> attempt 2) must not wipe attempt 2.
 *  2. Merge WIP skip + probeMergeCommit conflict-marker/parent evidence + unstaged worker edit resolution + Markdown `=======`.
 *  3. host-budget-writer forceTerminalRelease uses node.releaseClaim (no protected_field) and preserves unrelated dispatchHold.
 *  4. shrinkNeeds coordinated with real local-pool/budget/admission (GPU 2->1 lets next node acquire), cluster refusal, and mirror failure recovery.
 *  5. sandbox-runtime sweepOrphanBindings two-stage re-entry, restart with only hostBudgetReservation, and missing physical proof hold.
 *  6. policy.js independent field reading & fail-closed conflicts; webots-bridge operatorIds, missing room_id, timeout+stop merge, and stop->start generation isolation.
 *  7. auto.js cross-project non-blocking tick and await auto.tick() cycle settlement observability.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { openStore } from '../host/store.js';
import { createKernel } from '../host/kernel/instance.js';
import { createRuntime } from '../host/runtime.js';
import { createGitEngine } from '../host/git-engine.js';
import { createHostBudget } from '../host/dispatch/host-budget.js';
import { createHostBudgetWriter } from '../host/dispatch/host-budget-writer.js';
import { createBudgetBroker } from '../host/dispatch/budget-broker.js';
import { createLocalPoolBroker, createClusterBroker, createSandboxAdmissionBroker } from '../host/dispatch/brokers.js';
import { createHostAdmission } from '../host/dispatch/host-admission.js';
import { createSandboxRuntime } from '../host/sandbox-runtime.js';
import { createAutoController } from '../host/auto.js';
import { actorFromToolExecution, allowedActions } from '../host/kernel/policy.js';
import { createWebotsBridge, readTokenTable, webotsCall } from '../host/webots-bridge.js';
import { hasConflictMarkers, mergeResolutionOf, probeMergeCommit } from '../host/runtime/merge.js';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((r, j) => { resolve = r; reject = j; });
  return { promise, resolve, reject };
};

function fakeGitSubprocess() {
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
      return {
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

function runGitSync(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

async function buildRealAdmissionFixture({
  maxRunningNodes = 2,
  resourcePools = { gpu: 2 },
  nodes = [],
  includeCluster = false,
  git = null,
  subagentResultFactory = null,
  repoPath = process.cwd(),
} = {}) {
  const store = await openStore(storeContext(memoryDomain(), { kernel: { hotEvents: 10_000 } }));
  const kernel = createKernel({ store });
  const bootstrap = await kernel.executor.bootstrapProject('p', {
    id: 'p',
    name: 'batch1-fixture',
    revision: 0,
    mode: 'manual',
    repo: { path: repoPath },
    config: { maxRunningNodes, resourcePools, nodeTimeoutMinutes: 10 },
    counters: { eventSeq: 0, nextNodeSeq: nodes.length + 1, nodes: 0, cycles: 0 },
    createdAt: 1,
    updatedAt: 1,
  }, {
    actor: { kind: 'system', id: 'fixture' },
    mutations: nodes.map((node) => ({ op: 'node.create', node })),
  });
  assert.equal(bootstrap.ok, true, JSON.stringify(bootstrap));
  kernel.load('p');
  store.setStrictWrites('throw');

  const readNode = (pid, nid) => {
    const row = store.getNode(pid, nid);
    return row ? structuredClone(row) : null;
  };
  const writer = createHostBudgetWriter({ store, kernel });
  const budget = createHostBudget({
    readProject: (pid) => store.getProject(pid),
    readNodes: (pid) => store.listNodes(pid),
    readNode,
    commitReservation: writer,
  });
  const limits = () => ({
    maxRunningNodes: store.getProject('p')?.config?.maxRunningNodes ?? maxRunningNodes,
    resourcePools: store.getProject('p')?.config?.resourcePools ?? resourcePools,
  });
  const localRaw = createLocalPoolBroker({ limits });
  const sandboxRaw = createSandboxAdmissionBroker({ limits, readNode });
  const brokers = new Map([
    [localRaw.id, createBudgetBroker({ raw: localRaw, budget, readNode })],
    [sandboxRaw.id, createBudgetBroker({ raw: sandboxRaw, budget, readNode })],
  ]);
  let clusterStub = null;
  if (includeCluster) {
    let seq = 0;
    clusterStub = {
      enabled: true,
      async acquire(req) {
        return {
          status: 'granted',
          lease: {
            leaseId: `cluster-lease-${++seq}`,
            requestId: req.requestId,
            projectId: req.projectId,
            nodeId: req.nodeId,
            machineId: 'm1',
            deviceIds: [0, 1].slice(0, req.amount),
            resources: { gpu: req.amount },
            grantedAt: Date.now(),
            expiresAt: Date.now() + 300_000,
          },
        };
      },
      async release() { return { status: 'released' }; },
      async renew(id) { return { status: 'renewed', lease: { leaseId: id, expiresAt: Date.now() + 300_000 } }; },
    };
    const clusterRaw = createClusterBroker({ cluster: clusterStub });
    brokers.set(clusterRaw.id, createBudgetBroker({ raw: clusterRaw, budget, readNode }));
  }

  let runtimeRef = null;
  const hostAdmission = createHostAdmission({
    store,
    kernel,
    budget,
    ...(clusterStub ? { cluster: clusterStub } : {}),
    brokersFor: async () => brokers,
    start: (pid, nid, opts) => runtimeRef.start(pid, nid, opts),
  });

  const activations = new Map();
  const ctx = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'test-model' }) },
    llm: {},
    get: () => null,
    agents: {
      get: () => undefined,
      async create() { return { agent: {}, async dispose() {} }; },
      async resume() { return { agent: {}, async dispose() {} }; },
    },
    subagents: {
      async startActivation(spec) {
        const d = deferred();
        const act = {
          result: subagentResultFactory ? subagentResultFactory(spec, d) : d.promise,
          async dispose() {},
        };
        activations.set(spec.childId, { spec, deferred: d, activation: act });
        return act;
      },
      async sendMessage() {},
    },
    sessionQuery: { async readSurface() { return { events: [] }; } },
  };

  const defaultGit = {
    async ensureWorktree() {},
    async branchOf() { return 'exp/test'; },
    async commitWorktree() { return { head: 'head-1', committed: true }; },
    async mergeBranchIntoWorktree() { return { code: 0, stdout: '', stderr: '', conflicts: [] }; },
    async finishMergeInWorktree() { return { head: 'merged-1', conflicts: [], committed: true }; },
    async runGit() { return { code: 0, stdout: '', stderr: '' }; },
  };
  runtimeRef = createRuntime({
    ctx,
    store,
    git: git ?? defaultGit,
    kernel,
    hostAdmission,
    ...(clusterStub ? { cluster: clusterStub } : {}),
    onTerminated: () => {},
  });

  return { store, kernel, readNode, budget, brokers, localRaw, hostAdmission, runtime: runtimeRef, activations };
}

// ---------------------------------------------------------------------------
// 1. Terminal sweep concurrent owner switch (attempt 1 -> attempt 2)
// ---------------------------------------------------------------------------
test('1. terminal sweep pins original owner and never wipes a concurrent attempt 2', async () => {
  const base = Date.now() - 10 * 60_000;
  const f = await buildRealAdmissionFixture({
    nodes: [{
      id: 'n1',
      projectId: 'p',
      status: 'failed',
      kind: 'experiment',
      currentAttempt: 1,
      sessionId: 'sess-attempt-1',
      anchorSessionId: 'anc-1',
      title: 'n1',
      prompt: 'test',
      execution: { profile: 'dsh', driver: 'dsh' },
      git: { worktreePath: '/tmp/wt-n1', branch: 'exp/n1', baseCommit: 'base' },
      needs: { gpu: 1 },
      timeboxMs: 60_000,
      claim: { decisionId: 'dec-1', broker: 'local-pool', leaseId: 'lease-1' },
      admission: { leaseId: 'lease-1', broker: 'local-pool', projectId: 'p', nodeId: 'n1', resources: { gpu: 1 } },
      hostBudgetReservation: {
        reservationId: 'rsv-1', projectId: 'p', nodeId: 'n1', requestId: 'req-1', brokerId: 'local-pool',
        resources: { gpu: 1 }, target: { profile: 'dsh', driver: 'dsh' }, executionFingerprint: 'fp',
        forAttempt: 1, baseAttempt: 0, baseSessionId: null, launchGeneration: 'gen-1', createdAt: base,
        state: 'external-pending', effectStarted: true, bound: { brokerId: 'local-pool', leaseId: 'lease-1' },
      },
      timestamps: { createdAt: base, lastActivityAt: base },
    }],
  });
  try {
    const releaseCalls = [];
    const origRelease = f.hostAdmission.release;
    const origOrphan = f.hostAdmission.releaseOrphanTerminal;
    let orphanCalls = 0;

    // Build a runtime with wrapped hostAdmission so we can simulate attempt 2 replacing attempt 1 during await release.
    const wrappedAdmission = {
      ...f.hostAdmission,
      async release(pid, nid, lease, expectedOwner) {
        releaseCalls.push({ pid, nid, lease, expectedOwner });
        // Simulate concurrent retry/start launching attempt 2 while sweep awaits raw release.
        const cur = f.readNode('p', 'n1');
        const attempt2 = {
          ...cur,
          status: 'running',
          currentAttempt: 2,
          sessionId: 'sess-attempt-2',
          claim: { decisionId: 'dec-2', broker: 'local-pool', leaseId: 'lease-2' },
          hostBudgetReservation: { ...cur.hostBudgetReservation, reservationId: 'rsv-2', forAttempt: 2 },
        };
        const res = await f.kernel.executor.commit('p', {
          actor: { kind: 'system', id: 'test-concurrent-start' },
          mutations: [{ op: 'node.put', nodeId: 'n1', node: attempt2 }],
        });
        assert.equal(res.ok, true);
        return origRelease(pid, nid, lease, expectedOwner);
      },
      async releaseOrphanTerminal(pid, nid, expectedOwner) {
        orphanCalls += 1;
        return origOrphan(pid, nid, expectedOwner);
      },
    };
    const rt = createRuntime({
      ctx: { get: () => null },
      store: f.store,
      git: null,
      kernel: f.kernel,
      hostAdmission: wrappedAdmission,
    });
    const outcomes = await rt.sweepGhostAttempts(Date.now());
    assert.deepEqual(outcomes, [], 'owner switched to attempt 2; sweep must not report terminal_released');
    assert.equal(releaseCalls.length, 1);
    assert.equal(releaseCalls[0].lease?.leaseId, 'lease-1', 'first raw release must pass original lease');
    assert.deepEqual(releaseCalls[0].expectedOwner, {
      expectedAttempt: 1,
      expectedSessionId: 'sess-attempt-1',
      expectedReservationId: 'rsv-1',
    });
    assert.equal(orphanCalls, 0, 'lock-held owner/status recheck must block releaseOrphanTerminal after attempt 2 takes over');

    const after = f.readNode('p', 'n1');
    assert.equal(after.status, 'running');
    assert.equal(after.currentAttempt, 2);
    assert.equal(after.sessionId, 'sess-attempt-2');
    assert.equal(after.claim?.decisionId, 'dec-2', 'attempt 2 claim must remain intact');
    assert.equal(after.hostBudgetReservation?.reservationId, 'rsv-2', 'attempt 2 reservation must remain intact');
    await rt.dispose();
  } finally {
    await f.runtime.dispose();
    await f.store.close();
  }
});

// ---------------------------------------------------------------------------
// 2. Real Git merge conflict: WIP skipped, probeMergeCommit strict, unstaged edit resolved, Markdown ======= allowed
// ---------------------------------------------------------------------------
test('2. real Git merge conflict: timeout skips WIP, conflict markers fail probe, unstaged edit resolves, Markdown ======= allowed', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'mirl-batch1-merge-'));
  try {
    const repo = path.join(tmp, 'repo');
    const wt = path.join(tmp, 'wt-m1');
    await mkdir(repo, { recursive: true });
    runGitSync(['init', '-q', '-b', 'main'], repo);
    runGitSync(['config', 'user.email', 'test@example.com'], repo);
    runGitSync(['config', 'user.name', 'Test'], repo);
    await writeFile(path.join(repo, 'conflict.txt'), 'base\n');
    await writeFile(path.join(repo, 'README.md'), 'Project Title\n=============\n\nBody\n');
    runGitSync(['add', '-A'], repo);
    runGitSync(['commit', '-q', '-m', 'base'], repo);
    const baseSha = runGitSync(['rev-parse', 'HEAD'], repo);

    runGitSync(['checkout', '-q', '-b', 'exp/p1'], repo);
    await writeFile(path.join(repo, 'conflict.txt'), 'from-parent-1\n');
    runGitSync(['add', '-A'], repo);
    runGitSync(['commit', '-q', '-m', 'parent 1'], repo);
    const p1Sha = runGitSync(['rev-parse', 'HEAD'], repo);

    runGitSync(['checkout', '-q', '-b', 'exp/p2', 'main'], repo);
    await writeFile(path.join(repo, 'conflict.txt'), 'from-parent-2\n');
    await writeFile(path.join(repo, 'NOTES.md'), 'Section Heading\n=======\n\nNotes from p2\n');
    runGitSync(['add', '-A'], repo);
    runGitSync(['commit', '-q', '-m', 'parent 2'], repo);
    const p2Sha = runGitSync(['rev-parse', 'HEAD'], repo);

    // Create a real linked worktree for merge branch exp/m1 starting at exp/p1.
    runGitSync(['checkout', '-q', 'main'], repo);
    runGitSync(['worktree', 'add', '-q', '-b', 'exp/m1', '--', wt, 'exp/p1'], repo);

    const git = createGitEngine({ subprocess: fakeGitSubprocess() });
    const fakeStoreNodes = new Map([
      ['p1', { id: 'p1', projectId: 'p', git: { branch: 'exp/p1', headCommit: p1Sha } }],
      ['p2', { id: 'p2', projectId: 'p', git: { branch: 'exp/p2', headCommit: p2Sha } }],
    ]);
    const storeView = { getNode: (_pid, id) => fakeStoreNodes.get(id) ?? null };

    // Verify Markdown Setext `=======` alone is NOT treated as conflict markers.
    assert.equal(hasConflictMarkers('Heading\n=======\nBody\n'), false);
    assert.equal(hasConflictMarkers('<<<<<<< HEAD\na\n=======\nb\n>>>>>>> exp/p2\n'), true);

    // Trigger real Git conflict merging exp/p2 into exp/m1.
    const mergeStep = await git.mergeBranchIntoWorktree(wt, 'exp/p2');
    assert.ok(mergeStep.conflicts.includes('conflict.txt'), `expected conflict.txt, got ${JSON.stringify(mergeStep)}`);

    const mergeNode = {
      id: 'm1',
      projectId: 'p',
      kind: 'merge',
      parentIds: ['p1', 'p2'],
      git: { worktreePath: wt, branch: 'exp/m1', baseCommit: baseSha },
      merge: { state: 'conflict', conflictFiles: ['conflict.txt'], missingParents: [] },
    };

    // Unresolved conflict must NOT pass probeMergeCommit or mergeResolutionOf.
    assert.equal((await probeMergeCommit(git, storeView, mergeNode)).valid, false);
    const unresolved = await mergeResolutionOf(git, mergeNode);
    assert.equal(unresolved?.resolved, false);
    assert.deepEqual(unresolved?.conflicts, ['conflict.txt']);

    // Simulate runtime timeout on this conflicted merge node: must NOT run WIP commitWorktree or upgrade to completed.
    let commitWorktreeCalls = 0;
    const trackedGit = {
      ...git,
      async commitWorktree(...args) {
        commitWorktreeCalls += 1;
        return git.commitWorktree(...args);
      },
    };
    const f = await buildRealAdmissionFixture({
      repoPath: repo,
      git: trackedGit,
      nodes: [
        { id: 'p1', projectId: 'p', status: 'completed', kind: 'experiment', title: 'p1', prompt: 'p1', execution: { profile: 'dsh', driver: 'dsh' }, git: { branch: 'exp/p1', headCommit: p1Sha }, needs: {}, timeboxMs: 60_000, timestamps: { createdAt: 1 } },
        { id: 'p2', projectId: 'p', status: 'completed', kind: 'experiment', title: 'p2', prompt: 'p2', execution: { profile: 'dsh', driver: 'dsh' }, git: { branch: 'exp/p2', headCommit: p2Sha }, needs: {}, timeboxMs: 60_000, timestamps: { createdAt: 1 } },
        { id: 'm1', projectId: 'p', status: 'planned', kind: 'merge', parentIds: ['p1', 'p2'], title: 'merge', prompt: 'merge', execution: { profile: 'dsh', driver: 'dsh' }, git: { worktreePath: wt, branch: 'exp/m1', baseCommit: baseSha }, needs: {}, timeboxMs: 60_000, timestamps: { createdAt: 1 } },
      ],
    });
    try {
      // Abort prior merge so runtime.start's prepareMerge creates the conflict cleanly.
      runGitSync(['merge', '--abort'], wt);
      const started = await f.runtime.start('p', 'm1');
      assert.equal(started.startOutcome.status, 'started');
      assert.equal(f.readNode('p', 'm1').merge?.state, 'conflict');

      // Force timeout termination while conflict is still open.
      await f.runtime.terminate('p', 'm1', 'timeout', { message: 'merge timed out' });
      assert.equal(commitWorktreeCalls, 0, 'merge timeout must never call generic commitWorktree (git add -A)');
      assert.equal(f.readNode('p', 'm1').status, 'failed', 'conflicted merge timeout must stay failed, never completed');
    } finally {
      await f.runtime.dispose();
      await f.store.close();
    }

    // Worker edits conflict.txt to resolve markers WITHOUT running git add (unstaged resolution).
    await writeFile(path.join(wt, 'conflict.txt'), 'resolved-both-parents\n');
    const resolvedUnstaged = await mergeResolutionOf(git, mergeNode);
    assert.deepEqual(resolvedUnstaged, { resolved: true, needsCommit: true });
    // Before committing, probeMergeCommit must still reject (MERGE_HEAD open / dirty tree).
    assert.equal((await probeMergeCommit(git, storeView, mergeNode)).valid, false);

    // Host commits via finishMergeInWorktree -> now probeMergeCommit succeeds even with Markdown `=======` in NOTES.md.
    const committed = await git.finishMergeInWorktree(wt, 'wip-like subject: merge p1 + p2');
    assert.ok(committed.head);
    const validProbe = await probeMergeCommit(git, storeView, mergeNode);
    assert.equal(validProbe.valid, true, JSON.stringify(validProbe));

    // Missing frozen parent headCommit must fail closed.
    const missingParentStore = { getNode: (_pid, id) => (id === 'p1' ? { id: 'p1', git: {} } : fakeStoreNodes.get(id)) };
    assert.equal((await probeMergeCommit(git, missingParentStore, mergeNode)).valid, false);

    // Even if someone forcibly committed conflict markers on HEAD, probeMergeCommit rejects it.
    await writeFile(path.join(wt, 'conflict.txt'), '<<<<<<< HEAD\nbad\n=======\nworse\n>>>>>>> exp/p2\n');
    runGitSync(['add', 'conflict.txt'], wt);
    runGitSync(['commit', '-q', '-m', 'accidental markers'], wt);
    const badMarkers = await probeMergeCommit(git, storeView, mergeNode);
    assert.equal(badMarkers.valid, false);
    assert.match(badMarkers.reason, /conflict markers/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. host-budget-writer forceTerminalRelease: no protected_field, preserves unrelated dispatchHold
// ---------------------------------------------------------------------------
test('3. host-budget-writer forceTerminalRelease clears claim via node.releaseClaim and preserves unrelated dispatchHold', async () => {
  const f = await buildRealAdmissionFixture({
    maxRunningNodes: 1,
    resourcePools: { gpu: 1 },
    nodes: [{
      id: 'a', projectId: 'p', status: 'planned', kind: 'experiment', currentAttempt: 0, sessionId: 's-a',
      title: 'a', prompt: 'a', execution: { profile: 'dsh', driver: 'dsh' },
      git: { worktreePath: '/tmp/wt-a', branch: 'exp/a', baseCommit: 'base' },
      needs: { gpu: 1 }, timeboxMs: 60_000, timestamps: { createdAt: 1 },
    }],
  });
  try {
    const startRes = await f.hostAdmission.request('p', 'a');
    assert.equal(startRes.startOutcome.status, 'started');
    const cur = f.readNode('p', 'a');
    assert.ok(cur.hostBudgetReservation);
    // Simulate terminal failed node keeping claim + reservation + an unrelated operator dispatchHold.
    const mutated = {
      ...cur,
      status: 'failed',
      claim: { decisionId: 'd-keep-test', broker: 'local-pool', leaseId: cur.lease?.leaseId ?? 'l1' },
      dispatchHold: { untilMs: null, reason: 'operator_hold', by: 'human' },
    };
    const commitRes = await f.kernel.executor.commit('p', {
      actor: { kind: 'system', id: 'fixture' },
      mutations: [{ op: 'node.put', nodeId: 'a', node: mutated }],
    });
    assert.equal(commitRes.ok, true);

    const released = await f.hostAdmission.releaseOrphanTerminal('p', 'a');
    assert.equal(released.released, true, JSON.stringify(released));
    const after = f.readNode('p', 'a');
    assert.equal(after.hostBudgetReservation, undefined);
    assert.equal(after.claim, undefined, 'claim must be cleared via node.releaseClaim');
    assert.deepEqual(after.dispatchHold, { untilMs: null, reason: 'operator_hold', by: 'human' }, 'unrelated dispatchHold must be preserved');
    assert.equal(f.budget.snapshot('p').slotsUsed, 0);
  } finally {
    await f.runtime.dispose();
    await f.store.close();
  }
});

// ---------------------------------------------------------------------------
// 4. shrinkNeeds coordinated with real local-pool/budget/admission + cluster refusal + mirror recovery
// ---------------------------------------------------------------------------
test('4. shrinkNeeds GPU 2->1 frees real local-pool & budget quota for next node; cluster refuses; mirror failure recovers', async () => {
  const f = await buildRealAdmissionFixture({
    maxRunningNodes: 2,
    resourcePools: { gpu: 2 },
    nodes: [
      { id: 'a', projectId: 'p', status: 'planned', kind: 'experiment', title: 'a', prompt: 'a', execution: { profile: 'dsh', driver: 'dsh' }, git: { worktreePath: '/tmp/wt-a', branch: 'exp/a', baseCommit: 'base' }, needs: { gpu: 2 }, timeboxMs: 60_000, timestamps: { createdAt: 1 } },
      { id: 'b', projectId: 'p', status: 'planned', kind: 'experiment', title: 'b', prompt: 'b', execution: { profile: 'dsh', driver: 'dsh' }, git: { worktreePath: '/tmp/wt-b', branch: 'exp/b', baseCommit: 'base' }, needs: { gpu: 1 }, timeboxMs: 60_000, timestamps: { createdAt: 2 } },
    ],
  });
  try {
    const startA = await f.runtime.start('p', 'a');
    assert.equal(startA.startOutcome.status, 'started');
    assert.equal(f.budget.snapshot('p').quotaUsed.gpu, 2);

    // Before shrink, node B cannot acquire 1 GPU.
    const blockedB = await f.runtime.start('p', 'b');
    assert.equal(blockedB.startOutcome.status, 'held');
    assert.equal(blockedB.startOutcome.code, 'HOST_QUOTA');

    // Inject one-shot mirror failure on localRaw.shrink to verify disk-vs-memory divergence does NOT falsely return ok and recovers cleanly on retry.
    const origRawShrink = f.localRaw.shrink;
    let failOnce = true;
    f.localRaw.shrink = async (...args) => {
      if (failOnce) {
        failOnce = false;
        return { ok: false, code: 'injected_mirror_failure' };
      }
      return origRawShrink(...args);
    };
    await assert.rejects(
      () => f.runtime.shrinkNeeds('p', 'a', { gpu: 1 }),
      (error) => error?.code === 'injected_mirror_failure',
    );

    // Retry shrinkNeeds with the same target vector: idempotently reconciles mirrors and succeeds.
    const shrunk = await f.runtime.shrinkNeeds('p', 'a', { gpu: 1 });
    assert.equal(shrunk.ok, true);
    const snap = f.budget.snapshot('p');
    assert.deepEqual(snap.conflicts, [], `snapshot must have zero conflicts: ${JSON.stringify(snap)}`);
    assert.equal(snap.quotaUsed.gpu, 1, 'snapshot must count 1 GPU after shrink');
    assert.deepEqual(shrunk.node.lease?.resources, { gpu: 1 });
    if (shrunk.node.admission) assert.deepEqual(shrunk.node.admission.resources, { gpu: 1 });
    assert.deepEqual(shrunk.node.hostBudgetReservation?.resources, { gpu: 1 });

    // Node B can now immediately acquire the freed GPU!
    const startB = await f.runtime.start('p', 'b');
    assert.equal(startB.startOutcome.status, 'started', JSON.stringify(startB));
    assert.equal(f.budget.snapshot('p').quotaUsed.gpu, 2);

    // Node A can still cancel and release cleanly with the shrunk lease/token.
    await f.runtime.cancel('p', 'a');
    assert.equal(f.readNode('p', 'a').status, 'cancelled');
    assert.equal(f.budget.snapshot('p').quotaUsed.gpu, 1);
  } finally {
    await f.runtime.dispose();
    await f.store.close();
  }

  // Cluster physical lease refuses in-place shrink cleanly.
  const fc = await buildRealAdmissionFixture({
    maxRunningNodes: 2,
    resourcePools: { gpu: 2 },
    includeCluster: true,
    nodes: [
      { id: 'c', projectId: 'p', status: 'planned', kind: 'experiment', title: 'c', prompt: 'c', execution: { profile: 'dsh', driver: 'dsh' }, git: { worktreePath: '/tmp/wt-c', branch: 'exp/c', baseCommit: 'base' }, needs: { gpu: 2 }, timeboxMs: 60_000, timestamps: { createdAt: 1 } },
    ],
  });
  try {
    const started = await fc.runtime.start('p', 'c');
    assert.equal(started.startOutcome.status, 'started');
    await assert.rejects(
      () => fc.runtime.shrinkNeeds('p', 'c', { gpu: 1 }),
      (error) => error.code === 'shrink_requires_readmission',
    );
    assert.deepEqual(fc.readNode('p', 'c').needs, { gpu: 2 });
    assert.equal(fc.budget.snapshot('p').quotaUsed.gpu, 2);
  } finally {
    await fc.runtime.dispose();
    await fc.store.close();
  }
});

// ---------------------------------------------------------------------------
// 5. sandbox-runtime sweepOrphanBindings two-stage re-entry & cold-restart recovery
// ---------------------------------------------------------------------------
test('5. sandbox sweepOrphanBindings retries Stage 2 after held, recovers cold restart with only reservation, holds without physical proof', async () => {
  const store = await openStore(storeContext(memoryDomain(), { kernel: { hotEvents: 10_000 } }));
  let now = 1_000_000;
  const clock = () => now;
  const kernel = createKernel({ store, clock });
  const remoteExec = { profile: 'pclab19', driver: 'dsh', sandboxProfile: 'pclab19' };

  const bootstrap = await kernel.executor.bootstrapProject('p', {
    id: 'p', name: 'sbx-orphan', revision: 0, mode: 'manual',
    repo: { path: process.cwd() },
    config: { maxRunningNodes: 2, resourcePools: { gpu: 2 }, nodeTimeoutMinutes: 10 },
    counters: { eventSeq: 0, nextNodeSeq: 4, nodes: 0, cycles: 0 },
    createdAt: 1, updatedAt: 1,
  }, {
    actor: { kind: 'system', id: 'fixture' },
    mutations: [
      { op: 'node.create', node: { id: 's1', projectId: 'p', status: 'planned', kind: 'experiment', currentAttempt: 0, sessionId: 's0', title: 's1', prompt: 's1', execution: remoteExec, needs: { gpu: 1 }, timeboxMs: 60_000, timestamps: { createdAt: 1 } } },
      { op: 'node.create', node: { id: 's2', projectId: 'p', status: 'planned', kind: 'experiment', currentAttempt: 0, sessionId: 's0', title: 's2', prompt: 's2', execution: remoteExec, needs: { gpu: 1 }, timeboxMs: 60_000, timestamps: { createdAt: 2 } } },
    ],
  });
  assert.equal(bootstrap.ok, true);
  kernel.load('p');
  store.setStrictWrites('throw');

  const readNode = (pid, nid) => {
    const row = store.getNode(pid, nid);
    return row ? structuredClone(row) : null;
  };
  const writer = createHostBudgetWriter({ store, kernel });
  const budget = createHostBudget({
    readProject: (pid) => store.getProject(pid),
    readNodes: (pid) => store.listNodes(pid),
    readNode,
    commitReservation: writer,
    clock,
  });
  const limits = () => ({ maxRunningNodes: 2, resourcePools: { gpu: 2 } });
  const sbxBroker = createBudgetBroker({ raw: createSandboxAdmissionBroker({ limits, readNode, clock }), budget, readNode, clock });
  const brokers = new Map([['sandbox-admission', sbxBroker]]);
  const hostAdmission = createHostAdmission({
    store, kernel, budget, brokersFor: async () => brokers, clock,
    start: async (_p, nid) => ({ node: readNode('p', nid), startOutcome: { status: 'held', code: 'TEST' } }),
  });

  // Acquire real admission + reservation for s1, then put it into failed + unclean binding state.
  await hostAdmission.request('p', 's1');
  const s1Before = readNode('p', 's1');
  await kernel.executor.commit('p', {
    actor: { kind: 'system', id: 'fixture' },
    mutations: [{
      op: 'node.put',
      nodeId: 's1',
      node: {
        ...s1Before,
        status: 'failed',
        currentAttempt: 1,
        sessionId: 'sess-s1',
        sandbox: { backend: 'opensandbox', profile: 'pclab19', bindingId: 'b-1', attempt: 1, sessionId: 'sess-s1', state: 'ready', verifiedClean: false, operations: {} },
        timestamps: { createdAt: 1, completedAt: now - 120_000 },
      },
    }],
  });

  // Simulate physical release succeeding, while admission.release fails ONCE then succeeds.
  let admissionReleaseCalls = 0;
  const sbxRt = createSandboxRuntime({
    ctx: {},
    store,
    kernel,
    git: {},
    clock,
    backend: {
      isSandbox: (n) => Boolean(n?.execution?.sandboxProfile),
      async release(_proj, node) {
        return { verifiedClean: true, binding: { ...node.sandbox, state: 'released', verifiedClean: true, cancelRequested: false } };
      },
    },
    admission: {
      release: async (pid, lease) => {
        admissionReleaseCalls += 1;
        if (admissionReleaseCalls === 1) return { released: false, held: true, reason: 'TRANSIENT_HELD' };
        return hostAdmission.release(pid, lease.nodeId, lease);
      },
      finalize: (pid, nid) => hostAdmission.finalize(pid, nid),
    },
    worker: {},
  });

  try {
    // Advance past the 60s orphan grace window after the terminal commit.
    now += 65_000;
    // Round 1: Stage 1 marks sandbox physically clean, Stage 2a admission.release returns held -> backoff recorded, claim/admission remain.
    await sbxRt.sweepOrphanBindings(now);
    assert.equal(admissionReleaseCalls, 1);
    const mid = readNode('p', 's1');
    assert.equal(mid.sandbox?.state, 'released');
    assert.equal(mid.sandbox?.verifiedClean, true);
    assert.ok(mid.admission && mid.claim, 'claim and admission must stay when admission.release returned held');
    assert.equal(sbxRt.orphanBindings().length, 1, 'must record backoff for Stage 2 retry');

    // Round 2 after backoff elapses: re-enters Stage 2 despite physical state already released+verifiedClean, finishes release+finalize!
    now += 120_000;
    await sbxRt.sweepOrphanBindings(now);
    assert.equal(admissionReleaseCalls, 2);
    const done1 = readNode('p', 's1');
    assert.equal(done1.admission, undefined);
    assert.equal(done1.claim, undefined);
    assert.equal(done1.hostBudgetReservation, undefined);
    assert.equal(sbxRt.orphanBindings().length, 0);

    // Cold-restart case on s2: admission & claim ALREADY cleared before restart, ONLY hostBudgetReservation remains.
    await hostAdmission.request('p', 's2');
    const s2Cur = readNode('p', 's2');
    await kernel.executor.commit('p', {
      actor: { kind: 'system', id: 'fixture' },
      mutations: [
        { op: 'node.releaseClaim', nodeId: 's2', decisionId: s2Cur.claim.decisionId, reason: 'pre-restart' },
        {
          op: 'node.put',
          nodeId: 's2',
          node: {
            ...s2Cur,
            claim: undefined,
            admission: undefined,
            status: 'completed',
            currentAttempt: 1,
            sessionId: 'sess-s2',
            sandbox: { backend: 'opensandbox', profile: 'pclab19', bindingId: 'b-2', attempt: 1, sessionId: 'sess-s2', state: 'released', verifiedClean: true, cancelRequested: false, operations: {} },
            timestamps: { createdAt: 2, completedAt: now - 120_000 },
          },
        },
      ],
    });
    // Fresh cold instances (empty in-memory broker links & pending map).
    const coldBudget = createHostBudget({
      readProject: (pid) => store.getProject(pid),
      readNodes: (pid) => store.listNodes(pid),
      readNode,
      commitReservation: writer,
      clock,
    });
    const coldBrokers = new Map([['sandbox-admission', createBudgetBroker({ raw: createSandboxAdmissionBroker({ limits, readNode, clock }), budget: coldBudget, readNode, clock })]]);
    const coldAdmission = createHostAdmission({ store, kernel, budget: coldBudget, brokersFor: async () => coldBrokers, clock, start: async () => ({}) });
    const coldSbxRt = createSandboxRuntime({
      ctx: {}, store, kernel, git: {}, clock,
      backend: { isSandbox: (n) => Boolean(n?.execution?.sandboxProfile), release: async () => ({ verifiedClean: false }) },
      admission: { release: (pid, l) => coldAdmission.release(pid, l.nodeId, l), finalize: (pid, nid) => coldAdmission.finalize(pid, nid) },
      worker: {},
    });
    // Advance past the 60s orphan grace window for s2's completed commit before cold sweep.
    now += 65_000;
    assert.equal(coldBudget.snapshot('p').slotsUsed, 1);
    await coldSbxRt.sweepOrphanBindings(now);
    assert.equal(readNode('p', 's2').hostBudgetReservation, undefined, 'cold restart must finalize remaining hostBudgetReservation when physical proof is verified');
    assert.equal(coldBudget.snapshot('p').slotsUsed, 0);

    // Missing physical proof case: if sandbox binding lacks verifiedClean, reservation MUST stay held.
    await kernel.executor.commit('p', {
      actor: { kind: 'system', id: 'fixture' },
      mutations: [{
        op: 'node.put',
        nodeId: 's2',
        node: {
          ...readNode('p', 's2'),
          sandbox: undefined,
          hostBudgetReservation: s2Cur.hostBudgetReservation,
        },
      }],
    });
    await coldSbxRt.sweepOrphanBindings(now + 120_000);
    assert.ok(readNode('p', 's2').hostBudgetReservation, 'missing physical proof must keep reservation held');
    await coldSbxRt.dispose();
  } finally {
    await sbxRt.dispose();
    await store.close();
  }
});

// ---------------------------------------------------------------------------
// 6a. policy.js independent trusted-field reading & conflict fail-closed
// ---------------------------------------------------------------------------
test('6a. actorFromToolExecution reads fields independently and fails closed on conflicts or empty header.meta', () => {
  // Empty header.meta must not mask session.meta.
  const masked = actorFromToolExecution({
    agent: { session: { id: 's1', header: { meta: {} }, meta: { agentPreset: 'lab-worker', origin: 'subagent' } } },
  });
  assert.equal(masked.preset, 'lab-worker');
  assert.notEqual(masked.kind, 'human');
  assert.equal(allowedActions(masked).includes('update_project'), false);

  // 'standard' on header must never override restricted preset in session.meta.
  const standardOverride = actorFromToolExecution({
    agent: { session: { id: 's2', header: { agentPreset: 'standard' }, meta: { agentPreset: 'lab-worker' } } },
  });
  assert.equal(standardOverride.preset, 'lab-worker');
  assert.notEqual(standardOverride.kind, 'human');
  assert.equal(allowedActions(standardOverride).includes('update_project'), false);

  // Two conflicting restricted presets fail closed to lab-unknown-subagent (0 actions).
  const conflict = actorFromToolExecution({
    agent: { session: { id: 's3', header: { agentPreset: 'lab-worker' }, meta: { agentPreset: 'lab-lead' } } },
  });
  assert.equal(conflict.preset, 'lab-unknown-subagent');
  assert.deepEqual(allowedActions(conflict), []);

  // Subagent marked via parentSessionId or delegationDepth even with 'standard' fails closed.
  const subagentStandard = actorFromToolExecution({
    agent: { session: { id: 's4', header: { agentPreset: 'standard', delegationDepth: 1 } } },
  });
  assert.equal(subagentStandard.preset, 'lab-unknown-subagent');
  assert.deepEqual(allowedActions(subagentStandard), []);

  // Legitimate top-level interactive standard session remains HUMAN.
  const human = actorFromToolExecution({
    agent: { session: { id: 's5', header: { agentPreset: 'standard', delegationDepth: 0 } } },
  });
  assert.equal(human.kind, 'human');
  assert.equal(human.preset, null);
});

// ---------------------------------------------------------------------------
// 6b. webots-bridge: operatorIds, missing room_id, timeout+stop merge, stop->start generation isolation
// ---------------------------------------------------------------------------
test('6b. webots-bridge enforces operatorIds & missing room_id, merges timeout+stop, isolates late replies across stop->start', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'mirl-batch1-wb-'));
  const tablePath = path.join(tmp, 'tokens.json');
  const rpcLog = [];
  let pendingItems = [];
  let slowToken = null;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const token = url.searchParams.get('token');
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      const name = body.params?.name;
      const args = body.params?.arguments ?? {};
      rpcLog.push({ token, name, args });
      if (token === slowToken && name === 'network_inbox_list') {
        // Intentionally hang without responding to test timeout/stop abort.
        return;
      }
      let out = {};
      if (name === 'network_inbox_list') out = { items: pendingItems };
      else if (name === 'network_delivery_claim') out = { claim_id: 'c1', attempt: 1, message_id: 'm1' };
      else if (name === 'network_message_read') out = { chunk: 'hello world', eof: true };
      else if (name === 'network_delivery_complete' || name === 'network_delivery_fail') out = { ok: true };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify(out) }] } }));
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const endpoint = `http://127.0.0.1:${port}/mcp`;

  try {
    // 1. readTokenTable preserves operatorIds and rejects invalid empty operatorIds.
    await writeFile(tablePath, JSON.stringify({
      bindings: [{ projectId: 'prj-1', token: 'tok-1', roomId: 'rm_bound', operatorIds: ['usr_allowed'] }],
    }));
    const parsed = await readTokenTable(tablePath, { optional: false });
    assert.deepEqual(parsed[0].operatorIds, ['usr_allowed']);

    const badPath = path.join(tmp, 'bad.json');
    await writeFile(badPath, JSON.stringify({ bindings: [{ projectId: 'prj-1', token: 'tok-1', operatorIds: [] }] }));
    await assert.rejects(() => readTokenTable(badPath, { optional: false }), /invalid operatorIds/);

    // 2. Missing room_id AND unauthorized sender are rejected.
    let chatCalls = 0;
    const bridge = createWebotsBridge({
      tablePath,
      endpoint,
      pollMs: 60_000,
      service: { projectChat: async () => { chatCalls += 1; return { messages: [{ role: 'assistant', text: 'ok' }] }; } },
    });
    pendingItems = [
      { delivery_id: 'd-missing-room', state: 'pending', message: { sender_kind: 'human', sender_id: 'usr_allowed' } },
      { delivery_id: 'd-bad-sender', state: 'pending', room_id: 'rm_bound', message: { sender_kind: 'human', sender_id: 'usr_evil' } },
    ];
    await bridge.tick();
    assert.equal(chatCalls, 0, 'both missing room_id and unauthorized sender must be rejected before projectChat');
    const fails = rpcLog.filter((r) => r.name === 'network_delivery_fail');
    assert.equal(fails.length, 2);
    assert.match(fails[0].args.error, /does not match bound project room/);
    assert.match(fails[1].args.error, /unauthorized sender/);

    // 3. webotsCall merges options.signal with timeoutMs so a hanging server still times out even when stop signal is provided.
    slowToken = 'tok-hang';
    const keepOpen = new AbortController();
    await assert.rejects(
      () => webotsCall('tok-hang', 'network_inbox_list', {}, { endpoint, signal: keepOpen.signal, timeoutMs: 80 }),
      /timeout|abort/i,
    );
    slowToken = null;

    // 4. stop() followed immediately by start() isolates Generation 1's late reply.
    rpcLog.length = 0;
    const gen1ChatGate = deferred();
    const gen1Entered = deferred();
    let genCall = 0;
    const bridge2 = createWebotsBridge({
      tablePath,
      endpoint,
      pollMs: 60_000,
      service: {
        projectChat: async () => {
          genCall += 1;
          if (genCall === 1) {
            gen1Entered.resolve();
            await gen1ChatGate.promise;
            return { messages: [{ role: 'assistant', text: 'stale-gen1-reply' }] };
          }
          return { messages: [{ role: 'assistant', text: 'fresh-gen2-reply' }] };
        },
      },
    });
    pendingItems = [{ delivery_id: 'd-gen1', state: 'pending', room_id: 'rm_bound', message: { sender_kind: 'human', sender_id: 'usr_allowed' } }];
    bridge2.start();
    await gen1Entered.promise;
    // Stop and immediately restart before gen1's projectChat resolves.
    pendingItems = [];
    bridge2.stop();
    bridge2.start();
    gen1ChatGate.resolve();
    await new Promise((r) => setTimeout(r, 50));
    bridge2.stop();
    const completes = rpcLog.filter((r) => r.name === 'network_delivery_complete');
    assert.equal(completes.length, 0, `late gen1 reply must not call network_delivery_complete after stop->start: ${JSON.stringify(completes)}`);
  } finally {
    server.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. auto.js cross-project non-blocking tick & await auto.tick() observability
// ---------------------------------------------------------------------------
test('7. auto.tick runs projects concurrently so one slow project never blocks another', async () => {
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  for (const id of ['p-slow', 'p-fast']) {
    await store.saveProject({
      id, name: id, mode: 'auto', repo: {}, revision: 0,
      counters: { eventSeq: 0 },
      config: { maxRunningNodes: 1, maxNodes: 20, resourcePools: {}, auto: { idleCycleLimit: 99, maxCycles: 99 } },
      createdAt: 0, updatedAt: 0,
    });
  }
  const slowEntered = deferred();
  const slowRelease = deferred();
  let fastCycles = 0;
  const auto = createAutoController({
    store,
    kernel,
    cluster: null,
    dispatchOnce: async () => ({ started: 0, skipped: [] }),
    orchestrator: {
      async step(projectId) {
        if (projectId === 'p-slow') {
          slowEntered.resolve();
          await slowRelease.promise;
          return { created: [{ id: 'n-s' }], started: [], errors: [], cycle: {} };
        }
        fastCycles += 1;
        return { created: [{ id: 'n-f' }], started: [], errors: [], cycle: {} };
      },
    },
    intervalMs: 60_000,
  });

  try {
    await auto.start('p-slow');
    await slowEntered.promise;
    // p-slow is now hung inside step(); starting/ticking p-fast must complete immediately without waiting for p-slow.
    await auto.start('p-fast');
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(fastCycles >= 1, 'p-fast must complete a cycle even while p-slow is still in flight');
    assert.ok(auto.statusOf('p-fast').cyclesTotal >= 1);

    slowRelease.resolve();
    await auto.tick();
    assert.ok(auto.statusOf('p-slow').cyclesTotal >= 1, 'await auto.tick() must observe p-slow settling');
  } finally {
    slowRelease.resolve();
    auto.dispose();
    await store.close();
  }
});

// ---------------------------------------------------------------------------
// 8. Catch #1a: shrinkNeeds interleaved with worker finish preserves report, completed state, and frees quota
// ---------------------------------------------------------------------------
test('8. shrinkNeeds waiting on broker mirror coordinates cleanly with concurrent worker finish', async () => {
  const f = await buildRealAdmissionFixture({
    maxRunningNodes: 2,
    resourcePools: { gpu: 2 },
    nodes: [{
      id: 'a', projectId: 'p', status: 'planned', kind: 'experiment', title: 'a', prompt: 'a',
      execution: { profile: 'dsh', driver: 'dsh' },
      git: { worktreePath: '/tmp/wt-a', branch: 'exp/test', baseCommit: 'base' },
      needs: { gpu: 2 }, timeboxMs: 60_000, timestamps: { createdAt: 1 },
    }],
  });
  try {
    const started = await f.runtime.start('p', 'a');
    assert.equal(started.startOutcome.status, 'started');
    const act = f.activations.get(started.node.sessionId);
    assert.ok(act, 'worker activation must exist');

    const shrinkEntered = deferred();
    const shrinkRelease = deferred();
    const origShrink = f.localRaw.shrink;
    f.localRaw.shrink = async (...args) => {
      shrinkEntered.resolve();
      await shrinkRelease.promise;
      return origShrink(...args);
    };

    const shrinkP = f.runtime.shrinkNeeds('p', 'a', { gpu: 1 });
    await shrinkEntered.promise;

    // While raw.shrink is suspended after the durable commit, the worker completes normally.
    act.deferred.resolve({
      stopReason: 'completed',
      structured: { summary: 'finished during shrink', changes: [], metrics: [], reproduce: [], success: true, blockers: [], next: [], risks: [] },
      output: [{ type: 'text', text: 'finished during shrink' }],
    });
    await new Promise((r) => setTimeout(r, 30));

    // Now release raw.shrink and wait for both shrink and hostFinish to settle.
    shrinkRelease.resolve();
    const shrinkRes = await shrinkP;
    assert.equal(shrinkRes.ok, true);

    for (let i = 0; i < 100 && f.readNode('p', 'a').status === 'running'; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const finalNode = f.readNode('p', 'a');
    assert.equal(finalNode.status, 'completed', `node must finish completed, got ${finalNode.status}`);
    assert.equal(finalNode.report?.summary, 'finished during shrink');
    assert.equal(f.budget.snapshot('p').slotsUsed, 0, 'slot must be freed after completion');
    assert.equal(f.budget.snapshot('p').quotaUsed.gpu ?? 0, 0, 'GPU quota must return to 0');
  } finally {
    await f.runtime.dispose();
    await f.store.close();
  }
});

// ---------------------------------------------------------------------------
// 9. Catch #1b: pausing right after canShrink + cancel & retry to attempt 2 never deadlocks or shrinks attempt 2
// ---------------------------------------------------------------------------
test('9. stale shrinkNeeds paused at canShrink never deadlocks cancel+retry and never shrinks attempt 2', async () => {
  const f = await buildRealAdmissionFixture({
    maxRunningNodes: 2,
    resourcePools: { gpu: 2 },
    nodes: [{
      id: 'a', projectId: 'p', status: 'planned', kind: 'experiment', title: 'a', prompt: 'a',
      execution: { profile: 'dsh', driver: 'dsh' },
      git: { worktreePath: '/tmp/wt-a', branch: 'exp/test', baseCommit: 'base' },
      needs: { gpu: 2 }, timeboxMs: 60_000, timestamps: { createdAt: 1 },
    }],
  });
  try {
    const started1 = await f.runtime.start('p', 'a');
    assert.equal(started1.startOutcome.status, 'started');
    assert.equal(started1.node.currentAttempt, 1);

    const canShrinkEntered = deferred();
    const canShrinkRelease = deferred();
    const origCanShrink = f.hostAdmission.canShrink;
    f.hostAdmission.canShrink = async (...args) => {
      const res = await origCanShrink(...args);
      canShrinkEntered.resolve();
      await canShrinkRelease.promise;
      return res;
    };

    const staleShrinkP = f.runtime.shrinkNeeds('p', 'a', { gpu: 1 });
    await canShrinkEntered.promise;

    // Cancel attempt 1 and retry into attempt 2 while attempt 1's canShrink is paused (must NOT deadlock).
    await f.runtime.cancel('p', 'a');
    assert.equal(f.readNode('p', 'a').status, 'cancelled');
    const started2 = await f.runtime.retry('p', 'a', {});
    assert.equal(started2.startOutcome.status, 'started');
    assert.equal(started2.node.currentAttempt, 2);
    assert.deepEqual(started2.node.needs, { gpu: 2 });

    // Release attempt 1's paused shrink: it must reject as owner changed and leave attempt 2 untouched.
    canShrinkRelease.resolve();
    await assert.rejects(
      () => staleShrinkP,
      (error) => error?.code === 'host_budget_held',
    );
    const after = f.readNode('p', 'a');
    assert.equal(after.status, 'running');
    assert.equal(after.currentAttempt, 2);
    assert.deepEqual(after.needs, { gpu: 2 }, 'attempt 2 GPU needs must remain 2');
    assert.equal(f.budget.snapshot('p').quotaUsed.gpu, 2);
  } finally {
    await f.runtime.dispose();
    await f.store.close();
  }
});

// ---------------------------------------------------------------------------
// 10. Catch #2 + Batch 1c #3: sandbox sweepOrphanBindings clears self-created hold, preserves unknown ops and foreign operator holds in both initial states
// ---------------------------------------------------------------------------
test('10. sandbox sweepOrphanBindings clears real cleanup sandbox_held hold before releasing admission, while preserving unknown ops and foreign operator holds (pre- and post-physical-clean)', async () => {
  const store = await openStore(storeContext(memoryDomain(), { kernel: { hotEvents: 10_000 } }));
  let now = 2_000_000;
  const clock = () => now;
  const kernel = createKernel({ store, clock });
  const remoteExec = { profile: 'pclab19', driver: 'dsh', sandboxProfile: 'pclab19' };

  await kernel.executor.bootstrapProject('p', {
    id: 'p', name: 'sbx-deadlock', revision: 0, mode: 'manual',
    repo: { path: process.cwd() },
    config: { maxRunningNodes: 4, resourcePools: { gpu: 4 }, nodeTimeoutMinutes: 10 },
    counters: { eventSeq: 0, nextNodeSeq: 6, nodes: 0, cycles: 0 },
    createdAt: 1, updatedAt: 1,
  }, {
    actor: { kind: 'system', id: 'fixture' },
    mutations: [
      { op: 'node.create', node: { id: 's1', projectId: 'p', status: 'planned', kind: 'experiment', currentAttempt: 0, sessionId: 's0', title: 's1', prompt: 's1', execution: remoteExec, needs: { gpu: 1 }, timeboxMs: 60_000, timestamps: { createdAt: 1 } } },
      { op: 'node.create', node: { id: 's2', projectId: 'p', status: 'planned', kind: 'experiment', currentAttempt: 0, sessionId: 's0', title: 's2', prompt: 's2', execution: remoteExec, needs: { gpu: 1 }, timeboxMs: 60_000, timestamps: { createdAt: 2 } } },
      { op: 'node.create', node: { id: 's3', projectId: 'p', status: 'planned', kind: 'experiment', currentAttempt: 0, sessionId: 's0', title: 's3', prompt: 's3', execution: remoteExec, needs: { gpu: 1 }, timeboxMs: 60_000, timestamps: { createdAt: 3 } } },
      { op: 'node.create', node: { id: 's4', projectId: 'p', status: 'planned', kind: 'experiment', currentAttempt: 0, sessionId: 's0', title: 's4', prompt: 's4', execution: remoteExec, needs: { gpu: 1 }, timeboxMs: 60_000, timestamps: { createdAt: 4 } } },
    ],
  });
  kernel.load('p');
  store.setStrictWrites('throw');

  const readNode = (pid, nid) => {
    const row = store.getNode(pid, nid);
    return row ? structuredClone(row) : null;
  };
  const writer = createHostBudgetWriter({ store, kernel });
  const budget = createHostBudget({
    readProject: (pid) => store.getProject(pid),
    readNodes: (pid) => store.listNodes(pid),
    readNode,
    commitReservation: writer,
    clock,
  });
  const limits = () => ({ maxRunningNodes: 4, resourcePools: { gpu: 4 } });
  const sbxBroker = createBudgetBroker({ raw: createSandboxAdmissionBroker({ limits, readNode, clock }), budget, readNode, clock });
  const brokers = new Map([['sandbox-admission', sbxBroker]]);
  const hostAdmission = createHostAdmission({
    store, kernel, budget, brokersFor: async () => brokers, clock,
    start: async (_p, nid) => ({ node: readNode('p', nid), startOutcome: { status: 'held', code: 'TEST' } }),
  });
  const sbxRt = createSandboxRuntime({
    ctx: {}, store, kernel, git: {}, clock,
    backend: {
      isSandbox: (n) => Boolean(n?.execution?.sandboxProfile),
      release: async (_proj, node) => ({
        verifiedClean: true,
        binding: { ...node.sandbox, state: 'released', verifiedClean: true, cancelRequested: false },
      }),
    },
    admission: {
      release: (pid, lease) => hostAdmission.release(pid, lease.nodeId, lease),
      finalize: (pid, nid) => hostAdmission.finalize(pid, nid),
    },
    worker: {},
  });

  try {
    // 10a. Reproduce the exact persisted checkpoint from cleanup():124 when admission.release previously returned held.
    await hostAdmission.request('p', 's1');
    const s1 = readNode('p', 's1');
    await kernel.executor.commit('p', {
      actor: { kind: 'system', id: 'fixture' },
      mutations: [{
        op: 'node.put',
        nodeId: 's1',
        node: {
          ...s1,
          status: 'failed',
          currentAttempt: 1,
          sessionId: 'sess-s1',
          dispatchHold: { untilMs: null, reason: 'sandbox_held', by: 'sandbox-runtime', code: 'ADMISSION_RELEASE_UNCONFIRMED' },
          sandbox: { backend: 'opensandbox', profile: 'pclab19', bindingId: 'b-deadlock-1', attempt: 1, sessionId: 'sess-s1', state: 'released', verifiedClean: true, cancelRequested: false, operations: {} },
          timestamps: { createdAt: 1, completedAt: now },
        },
      }],
    });
    assert.equal(budget.snapshot('p').quotaUsed.gpu, 1);

    // Advance past grace window and run ONE sweep: must clear the self-created hold, release admission, and finalize budget!
    now += 65_000;
    await sbxRt.sweepOrphanBindings(now);
    const s1After = readNode('p', 's1');
    assert.equal(s1After.dispatchHold, undefined);
    assert.equal(s1After.admission, undefined);
    assert.equal(s1After.claim, undefined);
    assert.equal(s1After.hostBudgetReservation, undefined);
    assert.equal(budget.snapshot('p').quotaUsed.gpu ?? 0, 0, 'GPU quota must return to 0');
    assert.equal(sbxRt.orphanBindings().length, 0, 'backoff table must be empty');

    // 10b. Unknown operation keeps everything held (never clears hold or releases admission).
    await hostAdmission.request('p', 's2');
    const s2 = readNode('p', 's2');
    await kernel.executor.commit('p', {
      actor: { kind: 'system', id: 'fixture' },
      mutations: [{
        op: 'node.put',
        nodeId: 's2',
        node: {
          ...s2,
          status: 'failed',
          currentAttempt: 1,
          sessionId: 'sess-s2',
          dispatchHold: { untilMs: null, reason: 'sandbox_held', by: 'sandbox-runtime', code: 'ADMISSION_RELEASE_UNCONFIRMED' },
          sandbox: {
            backend: 'opensandbox', profile: 'pclab19', bindingId: 'b-unknown-2', attempt: 1, sessionId: 'sess-s2',
            state: 'released', verifiedClean: true, cancelRequested: false,
            operations: { op1: { state: 'unknown' } },
          },
          timestamps: { createdAt: 2, completedAt: now },
        },
      }],
    });
    now += 65_000;
    await sbxRt.sweepOrphanBindings(now);
    const s2After = readNode('p', 's2');
    assert.ok(s2After.admission && s2After.hostBudgetReservation, 'unknown op must keep admission and budget held');
    assert.equal(budget.snapshot('p').quotaUsed.gpu, 1);

    // 10c. Foreign operator hold BEFORE physical cleanup (ready, verifiedClean: false):
    // Stage 1 releases the container physically, MUST preserve operator hold and keep admission/claim/reservation held!
    await hostAdmission.request('p', 's3');
    const s3 = readNode('p', 's3');
    const operatorHoldPre = { untilMs: null, reason: 'sandbox_held', by: 'operator', code: 'OPERATOR_HOLD' };
    await kernel.executor.commit('p', {
      actor: { kind: 'system', id: 'fixture' },
      mutations: [{
        op: 'node.put',
        nodeId: 's3',
        node: {
          ...s3,
          status: 'failed',
          currentAttempt: 1,
          sessionId: 'sess-s3',
          dispatchHold: operatorHoldPre,
          sandbox: { backend: 'opensandbox', profile: 'pclab19', bindingId: 'b-op-pre', attempt: 1, sessionId: 'sess-s3', state: 'ready', verifiedClean: false, operations: {} },
          timestamps: { createdAt: 3, completedAt: now },
        },
      }],
    });
    now += 65_000;
    await sbxRt.sweepOrphanBindings(now);
    const s3After = readNode('p', 's3');
    assert.equal(s3After.sandbox?.state, 'released', 'physical container must still be released in Stage 1');
    assert.equal(s3After.sandbox?.verifiedClean, true);
    assert.deepEqual(s3After.dispatchHold, operatorHoldPre, 'Stage 1 must NEVER clear a foreign operator hold');
    assert.ok(s3After.admission, 'operator hold must keep logical admission held');
    assert.ok(s3After.claim, 'operator hold must keep claim held');
    assert.ok(s3After.hostBudgetReservation, 'operator hold must keep budget reservation held');

    // 10d. Foreign operator hold AFTER physical cleanup (released, verifiedClean: true),
    // even when code matches ADMISSION_RELEASE_UNCONFIRMED (by !== 'sandbox-runtime'):
    // Stage 2a MUST preserve operator hold and keep admission/claim/reservation held!
    await hostAdmission.request('p', 's4');
    const s4 = readNode('p', 's4');
    const operatorHoldPost = { untilMs: null, reason: 'sandbox_held', by: 'operator', code: 'ADMISSION_RELEASE_UNCONFIRMED' };
    await kernel.executor.commit('p', {
      actor: { kind: 'system', id: 'fixture' },
      mutations: [{
        op: 'node.put',
        nodeId: 's4',
        node: {
          ...s4,
          status: 'failed',
          currentAttempt: 1,
          sessionId: 'sess-s4',
          dispatchHold: operatorHoldPost,
          sandbox: { backend: 'opensandbox', profile: 'pclab19', bindingId: 'b-op-post', attempt: 1, sessionId: 'sess-s4', state: 'released', verifiedClean: true, cancelRequested: false, operations: {} },
          timestamps: { createdAt: 4, completedAt: now },
        },
      }],
    });
    now += 65_000;
    await sbxRt.sweepOrphanBindings(now);
    const s4After = readNode('p', 's4');
    assert.deepEqual(s4After.dispatchHold, operatorHoldPost, 'Stage 2 must NEVER clear a foreign operator hold even with matching code');
    assert.ok(s4After.admission, 'operator hold post-clean must keep logical admission held');
    assert.ok(s4After.claim, 'operator hold post-clean must keep claim held');
    assert.ok(s4After.hostBudgetReservation, 'operator hold post-clean must keep budget reservation held');
    assert.equal(budget.snapshot('p').quotaUsed.gpu, 3, 's2 (unknown op) + s3 (operator pre) + s4 (operator post) must all stay accounted');
  } finally {
    await sbxRt.dispose();
    await store.close();
  }
});

// ---------------------------------------------------------------------------
// 11. Catch #3: unified Git merge conflict contract (binary, modify/delete, Markdown =======, unresolvable base SHA)
// ---------------------------------------------------------------------------
test('11. unified merge conflict contract rejects binary & modify/delete conflicts, commits valid Markdown =======, and fails closed on bad base SHA', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'mirl-batch1b-git-'));
  try {
    const git = createGitEngine({ subprocess: fakeGitSubprocess() });

    // --- 11a: Binary conflict through runtime.start -> empty worker turn -> must NOT auto-commit or finishMerge ---
    const binRepo = path.join(tmp, 'bin-repo');
    await mkdir(binRepo, { recursive: true });
    runGitSync(['init', '-q', '-b', 'main'], binRepo);
    runGitSync(['config', 'user.email', 'test@example.com'], binRepo);
    runGitSync(['config', 'user.name', 'Test'], binRepo);
    await writeFile(path.join(binRepo, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    runGitSync(['add', '-A'], binRepo);
    runGitSync(['commit', '-q', '-m', 'base'], binRepo);
    const binBase = runGitSync(['rev-parse', 'HEAD'], binRepo);

    runGitSync(['checkout', '-q', '-b', 'exp/b1'], binRepo);
    await writeFile(path.join(binRepo, 'blob.bin'), Buffer.from([0x00, 0x11, 0x22, 0x33]));
    runGitSync(['add', '-A'], binRepo);
    runGitSync(['commit', '-q', '-m', 'b1'], binRepo);
    const b1Sha = runGitSync(['rev-parse', 'HEAD'], binRepo);

    runGitSync(['checkout', '-q', '-b', 'exp/b2', 'main'], binRepo);
    await writeFile(path.join(binRepo, 'blob.bin'), Buffer.from([0x00, 0x99, 0x88, 0x77]));
    runGitSync(['add', '-A'], binRepo);
    runGitSync(['commit', '-q', '-m', 'b2'], binRepo);
    const b2Sha = runGitSync(['rev-parse', 'HEAD'], binRepo);

    const binWt = path.join(tmp, 'bin-wt');
    runGitSync(['checkout', '-q', 'main'], binRepo);
    runGitSync(['worktree', 'add', '-q', '-b', 'exp/bm', '--', binWt, 'exp/b1'], binRepo);
    const fBin = await buildRealAdmissionFixture({
      repoPath: binRepo,
      git,
      nodes: [
        { id: 'b1', projectId: 'p', status: 'completed', kind: 'experiment', title: 'b1', prompt: 'b1', execution: { profile: 'dsh', driver: 'dsh' }, git: { branch: 'exp/b1', headCommit: b1Sha }, needs: {}, timeboxMs: 60_000, timestamps: { createdAt: 1 } },
        { id: 'b2', projectId: 'p', status: 'completed', kind: 'experiment', title: 'b2', prompt: 'b2', execution: { profile: 'dsh', driver: 'dsh' }, git: { branch: 'exp/b2', headCommit: b2Sha }, needs: {}, timeboxMs: 60_000, timestamps: { createdAt: 1 } },
        { id: 'bm', projectId: 'p', status: 'planned', kind: 'merge', parentIds: ['b1', 'b2'], title: 'bm', prompt: 'bm', execution: { profile: 'dsh', driver: 'dsh' }, git: { worktreePath: binWt, branch: 'exp/bm', baseCommit: binBase }, needs: {}, timeboxMs: 60_000, timestamps: { createdAt: 1 } },
      ],
    });
    try {
      const started = await fBin.runtime.start('p', 'bm');
      assert.equal(started.startOutcome.status, 'started');
      assert.equal(fBin.readNode('p', 'bm').merge?.state, 'conflict');

      // Worker ends turn with empty output and NEVER edited blob.bin.
      const act = fBin.activations.get(started.node.sessionId);
      act.deferred.resolve({ stopReason: 'completed', output: [] });
      await new Promise((r) => setTimeout(r, 80));

      const afterTurn = fBin.readNode('p', 'bm');
      assert.equal(afterTurn.status, 'running', 'unresolved binary conflict must NOT auto-complete after empty worker turn');
      assert.equal(afterTurn.merge?.state, 'conflict');

      // Direct finishMergeInWorktree must also refuse the unresolved binary conflict.
      await assert.rejects(() => git.finishMergeInWorktree(binWt, 'should fail'), (err) => err?.code === 'merge_conflicts');
    } finally {
      await fBin.runtime.dispose();
      await fBin.store.close();
    }

    // --- 11b: Modify/delete conflict stays unresolved in both mergeResolutionOf and finishMergeInWorktree ---
    const mdRepo = path.join(tmp, 'md-repo');
    await mkdir(mdRepo, { recursive: true });
    runGitSync(['init', '-q', '-b', 'main'], mdRepo);
    runGitSync(['config', 'user.email', 'test@example.com'], mdRepo);
    runGitSync(['config', 'user.name', 'Test'], mdRepo);
    await writeFile(path.join(mdRepo, 'gone.txt'), 'original\n');
    runGitSync(['add', '-A'], mdRepo);
    runGitSync(['commit', '-q', '-m', 'base'], mdRepo);

    runGitSync(['checkout', '-q', '-b', 'exp/d1'], mdRepo);
    await writeFile(path.join(mdRepo, 'gone.txt'), 'modified on d1\n');
    runGitSync(['add', '-A'], mdRepo);
    runGitSync(['commit', '-q', '-m', 'modify'], mdRepo);

    runGitSync(['checkout', '-q', '-b', 'exp/d2', 'main'], mdRepo);
    runGitSync(['rm', '-q', 'gone.txt'], mdRepo);
    runGitSync(['commit', '-q', '-m', 'delete'], mdRepo);

    runGitSync(['checkout', '-q', '-b', 'exp/dm', 'exp/d1'], mdRepo);
    const mdMerge = await git.mergeBranchIntoWorktree(mdRepo, 'exp/d2');
    assert.ok(mdMerge.conflicts.includes('gone.txt'));
    const mdRes = await mergeResolutionOf(git, { kind: 'merge', merge: { state: 'conflict' }, git: { worktreePath: mdRepo } });
    assert.equal(mdRes?.resolved, false, 'modify/delete conflict must remain unresolved without explicit git staging');
    await assert.rejects(() => git.finishMergeInWorktree(mdRepo, 'should fail'), (err) => err?.code === 'merge_conflicts');

    // --- 11c: Markdown Setext `=======` resolved by unstaged edit passes BOTH mergeResolutionOf and finishMergeInWorktree ---
    const docRepo = path.join(tmp, 'doc-repo');
    await mkdir(docRepo, { recursive: true });
    runGitSync(['init', '-q', '-b', 'main'], docRepo);
    runGitSync(['config', 'user.email', 'test@example.com'], docRepo);
    runGitSync(['config', 'user.name', 'Test'], docRepo);
    await writeFile(path.join(docRepo, 'DOC.md'), 'Old Heading\n===========\n\nbase\n');
    runGitSync(['add', '-A'], docRepo);
    runGitSync(['commit', '-q', '-m', 'base'], docRepo);
    const docBase = runGitSync(['rev-parse', 'HEAD'], docRepo);

    runGitSync(['checkout', '-q', '-b', 'exp/m1'], docRepo);
    await writeFile(path.join(docRepo, 'DOC.md'), 'Heading One\n=======\n\nbody one\n');
    runGitSync(['add', '-A'], docRepo);
    runGitSync(['commit', '-q', '-m', 'doc1'], docRepo);
    const doc1Sha = runGitSync(['rev-parse', 'HEAD'], docRepo);

    runGitSync(['checkout', '-q', '-b', 'exp/m2', 'main'], docRepo);
    await writeFile(path.join(docRepo, 'DOC.md'), 'Heading Two\n=======\n\nbody two\n');
    runGitSync(['add', '-A'], docRepo);
    runGitSync(['commit', '-q', '-m', 'doc2'], docRepo);
    const doc2Sha = runGitSync(['rev-parse', 'HEAD'], docRepo);

    runGitSync(['checkout', '-q', '-b', 'exp/mm', 'exp/m1'], docRepo);
    const docMerge = await git.mergeBranchIntoWorktree(docRepo, 'exp/m2');
    assert.ok(docMerge.conflicts.includes('DOC.md'));

    // Worker edits DOC.md with a valid Markdown Setext heading (`=======`), leaving it unstaged.
    await writeFile(path.join(docRepo, 'DOC.md'), 'Combined Heading\n=======\n\nbody one + body two\n');
    const docNode = { id: 'mm', projectId: 'p', kind: 'merge', parentIds: ['m1', 'm2'], merge: { state: 'conflict', missingParents: [] }, git: { worktreePath: docRepo, branch: 'exp/mm', baseCommit: docBase } };
    const docStore = { getNode: (_pid, id) => ({ m1: { id: 'm1', git: { headCommit: doc1Sha } }, m2: { id: 'm2', git: { headCommit: doc2Sha } } }[id]) };

    assert.deepEqual(await mergeResolutionOf(git, docNode), { resolved: true, needsCommit: true });
    const finishedDoc = await git.finishMergeInWorktree(docRepo, 'merge DOC.md with Markdown heading');
    assert.equal(finishedDoc.committed, true);
    assert.equal((await probeMergeCommit(git, docStore, docNode)).valid, true);

    // --- 11d: Unresolvable baseCommit SHA with lingering conflict markers on HEAD must fail closed ---
    await writeFile(path.join(docRepo, 'DOC.md'), '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> exp/m2\n');
    runGitSync(['add', 'DOC.md'], docRepo);
    runGitSync(['commit', '-q', '-m', 'markers committed'], docRepo);
    const badBaseNode = { ...docNode, git: { ...docNode.git, baseCommit: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' } };
    const badProbe = await probeMergeCommit(git, docStore, badBaseNode);
    assert.equal(badProbe.valid, false, 'unresolvable base SHA must fail closed instead of returning valid:true');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 12. Catch #4: auto does not stall forever in busy after early return inside short quota wait window
// ---------------------------------------------------------------------------
test('12. auto resumes cleanly after a short quotaResumeAt early return without permanently caching busy', async () => {
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  await store.saveProject({
    id: 'p-quota-short', name: 'quota-short', mode: 'auto', repo: {}, revision: 0,
    counters: { eventSeq: 0 },
    config: { maxRunningNodes: 1, maxNodes: 20, resourcePools: {}, auto: { idleCycleLimit: 99, maxCycles: 99 } },
    createdAt: 0, updatedAt: 0,
  });
  let stepCalls = 0;
  const auto = createAutoController({
    store,
    kernel,
    cluster: null,
    dispatchOnce: async () => ({ started: 0, skipped: [] }),
    orchestrator: {
      async step() {
        stepCalls += 1;
        if (stepCalls === 1) {
          return {
            created: [], started: [], errors: [],
            cycle: { throttle: { kind: 'child_votes', code: 'quota_exceeded', quota: { used: 1, limit: 1, resetsAt: Date.now() + 80 } } },
          };
        }
        return { created: [{ id: `n-${stepCalls}` }], started: [], errors: [], cycle: {} };
      },
    },
    intervalMs: 60_000,
  });

  try {
    await auto.start('p-quota-short');
    await auto.tick();
    assert.equal(stepCalls, 1);
    const duringWait = auto.statusOf('p-quota-short');
    assert.equal(duringWait.status, 'running');
    assert.ok(duringWait.quotaResumeAt > Date.now(), 'short quota wait should set quotaResumeAt without pausing');

    // Tick while INSIDE the quota wait window (triggers early return before any await).
    await auto.tick();
    assert.equal(stepCalls, 1);

    // Wait past resetsAt and tick again: must NOT be wedged in busy!
    await new Promise((r) => setTimeout(r, 110));
    await auto.tick();
    assert.ok(stepCalls >= 2, `expected step to resume after quotaResumeAt elapsed, got stepCalls=${stepCalls}`);
    const afterWait = auto.statusOf('p-quota-short');
    assert.equal(afterWait.quotaResumeAt, 0, 'quotaResumeAt must be cleared after window elapses');
    assert.ok(afterWait.cyclesTotal >= 2, `cyclesTotal must advance, got ${afterWait.cyclesTotal}`);
  } finally {
    auto.dispose();
    await store.close();
  }
});

// ---------------------------------------------------------------------------
// 13. Batch 1c #1: shrinkNeeds registers wait gate BEFORE first visible saveNode write & unblocks on commit failure
// ---------------------------------------------------------------------------
test('13. shrinkNeeds coordinates with worker finish during saveNode->saveProject persistence window and unblocks on rejected commit', async () => {
  // 13a: delay saveNode return AFTER node write is visible in store, complete worker inside that window.
  const f1 = await buildRealAdmissionFixture({
    maxRunningNodes: 2,
    resourcePools: { gpu: 2 },
    nodes: [{
      id: 'a', projectId: 'p', status: 'planned', kind: 'experiment', title: 'a', prompt: 'a',
      execution: { profile: 'dsh', driver: 'dsh' },
      git: { worktreePath: '/tmp/wt-a', branch: 'exp/test', baseCommit: 'base' },
      needs: { gpu: 2 }, timeboxMs: 60_000, timestamps: { createdAt: 1 },
    }],
  });
  try {
    const started = await f1.runtime.start('p', 'a');
    assert.equal(started.startOutcome.status, 'started');
    const act = f1.activations.get(started.node.sessionId);
    assert.ok(act);

    const saveNodeEntered = deferred();
    const saveNodeRelease = deferred();
    const origSaveNode = f1.store.saveNode.bind(f1.store);
    let intercepted = false;
    f1.store.saveNode = async (pid, node) => {
      const res = await origSaveNode(pid, node);
      if (!intercepted && pid === 'p' && node?.id === 'a' && Number(node?.needs?.gpu) === 1) {
        intercepted = true;
        saveNodeEntered.resolve();
        await saveNodeRelease.promise;
      }
      return res;
    };

    const shrinkP = f1.runtime.shrinkNeeds('p', 'a', { gpu: 1 });
    await saveNodeEntered.promise;
    // The shrunk node is ALREADY visible in the store while commitLocked has not returned yet!
    assert.deepEqual(f1.readNode('p', 'a').needs, { gpu: 1 });

    // Worker completes inside the exact saveNode -> saveProject persistence window.
    act.deferred.resolve({
      stopReason: 'completed',
      structured: { summary: 'finished during saveNode window', changes: [], metrics: [], reproduce: [], success: true, blockers: [], next: [], risks: [] },
      output: [{ type: 'text', text: 'finished during saveNode window' }],
    });
    await new Promise((r) => setTimeout(r, 30));

    saveNodeRelease.resolve();
    const shrinkRes = await shrinkP;
    assert.equal(shrinkRes.ok, true);

    for (let i = 0; i < 100 && f1.readNode('p', 'a').status === 'running'; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const finalNode = f1.readNode('p', 'a');
    assert.equal(finalNode.status, 'completed', `node must finish completed, got ${finalNode.status}`);
    assert.equal(finalNode.report?.summary, 'finished during saveNode window');
    assert.equal(f1.budget.snapshot('p').slotsUsed, 0);
    assert.equal(f1.budget.snapshot('p').quotaUsed.gpu ?? 0, 0);
  } finally {
    await f1.runtime.dispose();
    await f1.store.close();
  }

  // 13b: rejected commitLocked during shrink must clear entry.shrinking so waiting hostFinish never deadlocks.
  const f2 = await buildRealAdmissionFixture({
    maxRunningNodes: 2,
    resourcePools: { gpu: 2 },
    nodes: [{
      id: 'b', projectId: 'p', status: 'planned', kind: 'experiment', title: 'b', prompt: 'b',
      execution: { profile: 'dsh', driver: 'dsh' },
      git: { worktreePath: '/tmp/wt-b', branch: 'exp/test', baseCommit: 'base' },
      needs: { gpu: 2 }, timeboxMs: 60_000, timestamps: { createdAt: 1 },
    }],
  });
  try {
    const started = await f2.runtime.start('p', 'b');
    assert.equal(started.startOutcome.status, 'started');
    const act = f2.activations.get(started.node.sessionId);

    const rejectEntered = deferred();
    const rejectRelease = deferred();
    const origCommitLocked = f2.kernel.executor.commitLocked;
    f2.kernel.executor.commitLocked = async (pid, spec) => {
      if (spec?.mutations?.some((m) => m.eventType === 'node/needs_shrunk')) {
        rejectEntered.resolve();
        await rejectRelease.promise;
        return { ok: false, code: 'injected_commit_rejected', message: 'simulated stale commit rejection' };
      }
      return origCommitLocked(pid, spec);
    };

    const shrinkP = f2.runtime.shrinkNeeds('p', 'b', { gpu: 1 });
    await rejectEntered.promise;

    act.deferred.resolve({
      stopReason: 'completed',
      structured: { summary: 'finished after rejected shrink', changes: [], metrics: [], reproduce: [], success: true, blockers: [], next: [], risks: [] },
      output: [{ type: 'text', text: 'finished after rejected shrink' }],
    });
    await new Promise((r) => setTimeout(r, 30));

    rejectRelease.resolve();
    await assert.rejects(() => shrinkP, (err) => err?.code === 'injected_commit_rejected');

    for (let i = 0; i < 100 && f2.readNode('p', 'b').status === 'running'; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const finalNode = f2.readNode('p', 'b');
    assert.equal(finalNode.status, 'completed', 'hostFinish must wake and complete after rejected shrink');
    assert.equal(finalNode.report?.summary, 'finished after rejected shrink');
    assert.equal(f2.budget.snapshot('p').slotsUsed, 0);
    assert.equal(f2.budget.snapshot('p').quotaUsed.gpu ?? 0, 0);
  } finally {
    await f2.runtime.dispose();
    await f2.store.close();
  }

  // 13c: saveNode ALREADY persisted shrunk needs (GPU=1), then saveProject transiently rejects once
  // while worker completes concurrently -> shrinkNeeds rejects (honest), worker finishes completed
  // with report preserved and GPU quota returns to 0!
  const f3 = await buildRealAdmissionFixture({
    maxRunningNodes: 2,
    resourcePools: { gpu: 2 },
    nodes: [{
      id: 'c', projectId: 'p', status: 'planned', kind: 'experiment', title: 'c', prompt: 'c',
      execution: { profile: 'dsh', driver: 'dsh' },
      git: { worktreePath: '/tmp/wt-c', branch: 'exp/test', baseCommit: 'base' },
      needs: { gpu: 2 }, timeboxMs: 60_000, timestamps: { createdAt: 1 },
    }],
  });
  try {
    const started = await f3.runtime.start('p', 'c');
    assert.equal(started.startOutcome.status, 'started');
    const act = f3.activations.get(started.node.sessionId);
    assert.ok(act);

    const saveProjectEntered = deferred();
    const saveProjectRelease = deferred();
    const origSaveNode = f3.store.saveNode.bind(f3.store);
    const origSaveProject = f3.store.saveProject.bind(f3.store);
    let sawShrunkNodeSave = false;
    let injectedSaveProjectFail = false;

    f3.store.saveNode = async (pid, node) => {
      const res = await origSaveNode(pid, node);
      if (pid === 'p' && node?.id === 'c' && Number(node?.needs?.gpu) === 1) {
        sawShrunkNodeSave = true;
      }
      return res;
    };
    f3.store.saveProject = async (proj) => {
      if (sawShrunkNodeSave && !injectedSaveProjectFail && proj?.id === 'p') {
        injectedSaveProjectFail = true;
        saveProjectEntered.resolve();
        await saveProjectRelease.promise;
        throw new Error('injected_save_project_failure');
      }
      return origSaveProject(proj);
    };

    const shrinkP = f3.runtime.shrinkNeeds('p', 'c', { gpu: 1 });
    await saveProjectEntered.promise;
    // Shrunk node is ALREADY readable from the store while saveProject is about to reject!
    assert.deepEqual(f3.readNode('p', 'c').needs, { gpu: 1 });

    // Worker completes normally while shrinkNeeds is inside saveProject.
    act.deferred.resolve({
      stopReason: 'completed',
      structured: { summary: 'finished during saveProject transient failure', changes: [], metrics: [], reproduce: [], success: true, blockers: [], next: [], risks: [] },
      output: [{ type: 'text', text: 'finished during saveProject transient failure' }],
    });
    await new Promise((r) => setTimeout(r, 30));

    saveProjectRelease.resolve();
    // Caller MUST receive failure (never falsely report ok:true on unconfirmed saveProject).
    await assert.rejects(() => shrinkP, /injected_save_project_failure/);

    for (let i = 0; i < 100 && f3.readNode('p', 'c').status === 'running'; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const finalNode = f3.readNode('p', 'c');
    assert.equal(finalNode.status, 'completed', `worker must complete after transient saveProject failure, got ${finalNode.status}`);
    assert.equal(finalNode.currentAttempt, 1);
    assert.equal(finalNode.report?.summary, 'finished during saveProject transient failure');
    assert.equal(f3.budget.snapshot('p').slotsUsed, 0);
    assert.equal(f3.budget.snapshot('p').quotaUsed.gpu ?? 0, 0);
    assert.deepEqual(f3.budget.snapshot('p').conflicts, []);
  } finally {
    await f3.runtime.dispose();
    await f3.store.close();
  }

  // 13d: saveNode persisted + saveProject transiently failed while worker stays running ->
  // IMMEDIATE direct retry shrinkNeeds (ZERO message or other write in between!) acknowledges
  // the exact pending commit via kernel recovery (no duplicate node/needs_shrunk event,
  // project.revision == node.rev, counters.eventSeq advanced, projection synced, quota == 1).
  const f4 = await buildRealAdmissionFixture({
    maxRunningNodes: 2,
    resourcePools: { gpu: 2 },
    nodes: [{
      id: 'd', projectId: 'p', status: 'planned', kind: 'experiment', title: 'd', prompt: 'd',
      execution: { profile: 'dsh', driver: 'dsh' },
      git: { worktreePath: '/tmp/wt-d', branch: 'exp/test', baseCommit: 'base' },
      needs: { gpu: 2 }, timeboxMs: 60_000, timestamps: { createdAt: 1 },
    }],
  });
  try {
    const started = await f4.runtime.start('p', 'd');
    assert.equal(started.startOutcome.status, 'started');
    const revBefore = f4.store.getProject('p').revision;
    const seqBefore = f4.store.getProject('p').counters.eventSeq;
    assert.equal(f4.readNode('p', 'd').rev, revBefore);

    const origSaveNode = f4.store.saveNode.bind(f4.store);
    const origSaveProject = f4.store.saveProject.bind(f4.store);
    let sawShrunk = false;
    let remainingSaveProjectFailures = 2;
    f4.store.saveNode = async (pid, node) => {
      const res = await origSaveNode(pid, node);
      if (pid === 'p' && node?.id === 'd' && Number(node?.needs?.gpu) === 1) sawShrunk = true;
      return res;
    };
    f4.store.saveProject = async (proj) => {
      if (sawShrunk && remainingSaveProjectFailures > 0 && proj?.id === 'p') {
        remainingSaveProjectFailures -= 1;
        throw new Error(`transient_save_project_${remainingSaveProjectFailures}`);
      }
      return origSaveProject(proj);
    };

    // Call 1: saveNode persists GPU=1 (node.rev = revBefore+1), saveProject rejects #1.
    await assert.rejects(() => f4.runtime.shrinkNeeds('p', 'd', { gpu: 1 }), /transient_save_project_1/);
    assert.equal(f4.readNode('p', 'd').rev, revBefore + 1);
    assert.equal(f4.store.getProject('p').revision, revBefore, 'project revision must remain unacknowledged after failed saveProject');
    assert.equal(f4.store.getProject('p').counters.eventSeq, seqBefore);
    assert.equal(f4.store.pageEvents('p').events.filter((e) => e.type === 'node/needs_shrunk').length, 0);

    // Call 2 (direct retry while saveProject STILL fails #2): must NOT falsely return ok:true!
    await assert.rejects(() => f4.runtime.shrinkNeeds('p', 'd', { gpu: 1 }), /transient_save_project_0/);
    assert.equal(f4.store.getProject('p').revision, revBefore);

    // Call 3 (IMMEDIATE direct retry with ZERO intermediate message/writes once saveProject heals):
    // must acknowledge the exact pending commit, advance project.revision & eventSeq, keep exactly
    // ONE node/needs_shrunk event, sync projection, and preserve GPU=1 with zero conflicts.
    const retryRes = await f4.runtime.shrinkNeeds('p', 'd', { gpu: 1 });
    assert.equal(retryRes.ok, true);
    assert.equal(retryRes.revision, revBefore + 1);
    assert.equal(f4.store.getProject('p').revision, revBefore + 1);
    assert.equal(f4.readNode('p', 'd').rev, revBefore + 1);
    assert.equal(f4.store.getProject('p').counters.eventSeq, seqBefore + 1);
    assert.equal(f4.kernel.projection.revision('p'), revBefore + 1);
    const shrinkEvents = f4.store.pageEvents('p', { after: 0, limit: 100 }).events.filter((e) => e.type === 'node/needs_shrunk');
    assert.equal(shrinkEvents.length, 1, `expected exactly 1 confirmed node/needs_shrunk event, got ${shrinkEvents.length}`);
    assert.equal(f4.budget.snapshot('p').quotaUsed.gpu, 1);
    assert.deepEqual(f4.budget.snapshot('p').conflicts, []);

    // Live attempt remains fully usable after direct retry acknowledgment.
    const msgRes = await f4.runtime.message('p', 'd', 'continue running');
    assert.equal(msgRes.startOutcome.status, 'started');
    await f4.runtime.cancel('p', 'd');
    assert.equal(f4.readNode('p', 'd').status, 'cancelled');
    assert.equal(f4.budget.snapshot('p').quotaUsed.gpu ?? 0, 0);
  } finally {
    await f4.runtime.dispose();
    await f4.store.close();
  }
});

// ---------------------------------------------------------------------------
// 14. Batch 1c #2: real Git conflict-marker-size (12, 3, invalid), merge=binary text, and git merge --abort parent ancestry check
// ---------------------------------------------------------------------------
test('14. real Git conflict attributes (marker-size 12 & 3, invalid size, merge=binary text) and merge --abort enforce frozen parent ancestry', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'mirl-batch1c-git-'));
  const git = createGitEngine({ subprocess: fakeGitSubprocess() });

  async function initTwoParentRepo(name, { gitattributes = '', fileName = 'data.txt', baseText = 'base\n', p1Text = 'ours\n', p2Text = 'theirs\n' } = {}) {
    const repo = path.join(tmp, name);
    await mkdir(repo, { recursive: true });
    runGitSync(['init', '-q', '-b', 'main'], repo);
    runGitSync(['config', 'user.email', 'test@example.com'], repo);
    runGitSync(['config', 'user.name', 'Test'], repo);
    if (gitattributes) await writeFile(path.join(repo, '.gitattributes'), gitattributes);
    await writeFile(path.join(repo, fileName), baseText);
    runGitSync(['add', '-A'], repo);
    runGitSync(['commit', '-q', '-m', 'base'], repo);
    const baseSha = runGitSync(['rev-parse', 'HEAD'], repo);

    runGitSync(['checkout', '-q', '-b', 'exp/p1'], repo);
    await writeFile(path.join(repo, fileName), p1Text);
    runGitSync(['add', '-A'], repo);
    runGitSync(['commit', '-q', '-m', 'p1'], repo);
    const p1Sha = runGitSync(['rev-parse', 'HEAD'], repo);

    runGitSync(['checkout', '-q', '-b', 'exp/p2', 'main'], repo);
    await writeFile(path.join(repo, fileName), p2Text);
    runGitSync(['add', '-A'], repo);
    runGitSync(['commit', '-q', '-m', 'p2'], repo);
    const p2Sha = runGitSync(['rev-parse', 'HEAD'], repo);

    const wt = path.join(tmp, `${name}-wt`);
    runGitSync(['checkout', '-q', 'main'], repo);
    runGitSync(['worktree', 'add', '-q', '-b', 'exp/m', '--', wt, 'exp/p1'], repo);
    return { repo, wt, baseSha, p1Sha, p2Sha };
  }

  async function buildMergeFixture({ repo, wt, baseSha, p1Sha, p2Sha }) {
    return buildRealAdmissionFixture({
      repoPath: repo,
      git,
      nodes: [
        { id: 'p1', projectId: 'p', status: 'completed', kind: 'experiment', title: 'p1', prompt: 'p1', execution: { profile: 'dsh', driver: 'dsh' }, git: { branch: 'exp/p1', headCommit: p1Sha }, needs: {}, timeboxMs: 60_000, timestamps: { createdAt: 1 } },
        { id: 'p2', projectId: 'p', status: 'completed', kind: 'experiment', title: 'p2', prompt: 'p2', execution: { profile: 'dsh', driver: 'dsh' }, git: { branch: 'exp/p2', headCommit: p2Sha }, needs: {}, timeboxMs: 60_000, timestamps: { createdAt: 1 } },
        { id: 'm', projectId: 'p', status: 'planned', kind: 'merge', parentIds: ['p1', 'p2'], title: 'm', prompt: 'm', execution: { profile: 'dsh', driver: 'dsh' }, git: { worktreePath: wt, branch: 'exp/m', baseCommit: baseSha }, needs: {}, timeboxMs: 60_000, timestamps: { createdAt: 1 } },
      ],
    });
  }

  try {
    // --- 14a: conflict-marker-size=12 stays conflict on empty worker turn, commits cleanly after real edit ---
    const r12 = await initTwoParentRepo('size12', { gitattributes: 'data.txt conflict-marker-size=12\n' });
    const f12 = await buildMergeFixture(r12);
    try {
      const started = await f12.runtime.start('p', 'm');
      assert.equal(started.startOutcome.status, 'started');
      assert.equal(f12.readNode('p', 'm').merge?.state, 'conflict');

      const act = f12.activations.get(started.node.sessionId);
      act.deferred.resolve({ stopReason: 'completed', output: [] });
      await new Promise((r) => setTimeout(r, 80));

      assert.equal(f12.readNode('p', 'm').status, 'running', 'conflict-marker-size=12 must NOT auto-complete while 12-char markers remain');
      assert.equal(f12.readNode('p', 'm').merge?.state, 'conflict');
      await assert.rejects(() => git.finishMergeInWorktree(r12.wt, 'should fail'), (e) => e?.code === 'merge_conflicts');

      // Positive case: worker edits away the 12-char markers (unstaged) -> finishMerge commits cleanly with both parents!
      await writeFile(path.join(r12.wt, 'data.txt'), 'ours + theirs (size12 resolved)\n');
      assert.deepEqual(await mergeResolutionOf(git, f12.readNode('p', 'm'), f12.store), { resolved: true, needsCommit: true });
      const finished = await f12.runtime.finishMerge('p', 'm', { summary: 'resolved size 12' });
      assert.equal(finished.node.status, 'completed');
      assert.equal(finished.node.merge?.state, 'committed');
      assert.equal((await probeMergeCommit(git, f12.store, finished.node)).valid, true);

      // Even if 12-char conflict markers are committed directly onto HEAD, probeMergeCommit catches them.
      await writeFile(path.join(r12.wt, 'data.txt'), '<<<<<<<<<<<< HEAD\nours\n============\ntheirs\n>>>>>>>>>>>> exp/p2\n');
      runGitSync(['add', 'data.txt'], r12.wt);
      runGitSync(['commit', '-q', '-m', 'committed 12-char markers'], r12.wt);
      assert.equal((await probeMergeCommit(git, f12.store, finished.node)).valid, false);
    } finally {
      await f12.runtime.dispose();
      await f12.store.close();
    }

    // --- 14b: conflict-marker-size=3 (`<<< HEAD`) stays conflict on empty worker turn, auto-commits via onMergeTurnEnd after real edit ---
    const r3 = await initTwoParentRepo('size3', { gitattributes: 'data.txt conflict-marker-size=3\n' });
    const f3 = await buildMergeFixture(r3);
    try {
      const started = await f3.runtime.start('p', 'm');
      assert.equal(started.startOutcome.status, 'started');
      assert.equal(f3.readNode('p', 'm').merge?.state, 'conflict');

      const act = f3.activations.get(started.node.sessionId);
      act.deferred.resolve({ stopReason: 'completed', output: [] });
      await new Promise((r) => setTimeout(r, 80));

      assert.equal(f3.readNode('p', 'm').status, 'running', 'conflict-marker-size=3 (`<<< HEAD`) must NOT auto-complete while 3-char markers remain');
      assert.equal(f3.readNode('p', 'm').merge?.state, 'conflict');
      await assert.rejects(() => git.finishMergeInWorktree(r3.wt, 'should fail'), (e) => e?.code === 'merge_conflicts');

      // Positive case: worker edits away the 3-char markers -> finishMerge commits cleanly!
      await writeFile(path.join(r3.wt, 'data.txt'), 'ours + theirs (size3 resolved)\n');
      assert.deepEqual(await mergeResolutionOf(git, f3.readNode('p', 'm'), f3.store), { resolved: true, needsCommit: true });
      const finished = await f3.runtime.finishMerge('p', 'm', { summary: 'resolved size 3' });
      assert.equal(finished.node.status, 'completed');
      assert.equal(finished.node.merge?.state, 'committed');
      assert.equal((await probeMergeCommit(git, f3.store, finished.node)).valid, true);

      // Even if 3-char conflict markers are committed directly onto HEAD, probeMergeCommit catches them.
      await writeFile(path.join(r3.wt, 'data.txt'), '<<< HEAD\nours\n===\ntheirs\n>>> exp/p2\n');
      runGitSync(['add', 'data.txt'], r3.wt);
      runGitSync(['commit', '-q', '-m', 'committed 3-char markers'], r3.wt);
      assert.equal((await probeMergeCommit(git, f3.store, finished.node)).valid, false);
    } finally {
      await f3.runtime.dispose();
      await f3.store.close();
    }

    // --- 14b2: positive automatic host commit via onMergeTurnEnd after worker edits conflict-marker-size=3 ---
    const r3Auto = await initTwoParentRepo('size3-auto', { gitattributes: 'data.txt conflict-marker-size=3\n' });
    const f3Auto = await buildMergeFixture(r3Auto);
    try {
      const started = await f3Auto.runtime.start('p', 'm');
      assert.equal(started.startOutcome.status, 'started');
      assert.equal(f3Auto.readNode('p', 'm').merge?.state, 'conflict');
      // Worker actually edits the file to remove the 3-char conflict markers before ending its turn.
      await writeFile(path.join(r3Auto.wt, 'data.txt'), 'ours + theirs (auto committed)\n');
      const act = f3Auto.activations.get(started.node.sessionId);
      act.deferred.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'resolved markers' }] });
      for (let i = 0; i < 100 && f3Auto.readNode('p', 'm').status === 'running'; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
      }
      const doneAuto = f3Auto.readNode('p', 'm');
      assert.equal(doneAuto.status, 'completed', 'worker-resolved conflict-marker-size=3 must auto-commit and complete');
      assert.equal(doneAuto.merge?.state, 'committed');
      assert.equal(doneAuto.merge?.committedBy, 'host');
      assert.equal((await probeMergeCommit(git, f3Auto.store, doneAuto)).valid, true);
    } finally {
      await f3Auto.runtime.dispose();
      await f3Auto.store.close();
    }

    // --- 14c: unrecognized conflict-marker-size=abc fails closed (keeps conflict) ---
    const rBad = await initTwoParentRepo('size-invalid', { gitattributes: 'data.txt conflict-marker-size=abc\n' });
    const fBad = await buildMergeFixture(rBad);
    try {
      const started = await fBad.runtime.start('p', 'm');
      assert.equal(started.startOutcome.status, 'started');
      // Even if file content has no markers, unrecognized conflict-marker-size cannot prove unstaged resolution.
      await writeFile(path.join(rBad.wt, 'data.txt'), 'edited\n');
      const act = fBad.activations.get(started.node.sessionId);
      act.deferred.resolve({ stopReason: 'completed', output: [] });
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(fBad.readNode('p', 'm').status, 'running', 'unrecognized conflict-marker-size must remain unresolved');
      assert.equal(fBad.readNode('p', 'm').merge?.state, 'conflict');
    } finally {
      await fBad.runtime.dispose();
      await fBad.store.close();
    }

    // --- 14d: merge=binary on plain NUL-free ASCII text stays unresolved on empty worker turn ---
    const rBinText = await initTwoParentRepo('merge-binary-text', { gitattributes: 'data.txt merge=binary\n' });
    const fBinText = await buildMergeFixture(rBinText);
    try {
      const started = await fBinText.runtime.start('p', 'm');
      assert.equal(started.startOutcome.status, 'started');
      assert.equal(fBinText.readNode('p', 'm').merge?.state, 'conflict');

      const act = fBinText.activations.get(started.node.sessionId);
      act.deferred.resolve({ stopReason: 'completed', output: [] });
      await new Promise((r) => setTimeout(r, 80));

      assert.equal(fBinText.readNode('p', 'm').status, 'running', 'merge=binary on NUL-free text must NOT auto-commit ours and drop theirs');
      assert.equal(fBinText.readNode('p', 'm').merge?.state, 'conflict');
      await assert.rejects(() => git.finishMergeInWorktree(rBinText.wt, 'should fail'), (e) => e?.code === 'merge_conflicts');
    } finally {
      await fBinText.runtime.dispose();
      await fBinText.store.close();
    }

    // --- 14e: git merge --abort must NOT mark completed on empty worker turn OR on finishMerge ---
    const rAbort = await initTwoParentRepo('merge-abort');
    const fAbort = await buildMergeFixture(rAbort);
    try {
      const started = await fAbort.runtime.start('p', 'm');
      assert.equal(started.startOutcome.status, 'started');
      assert.equal(fAbort.readNode('p', 'm').merge?.state, 'conflict');

      // Abort the open merge cleanly (clears MERGE_HEAD and unmerged index, leaving HEAD at p1 without p2!).
      runGitSync(['merge', '--abort'], rAbort.wt);

      const resAfterAbort = await mergeResolutionOf(git, fAbort.readNode('p', 'm'), fAbort.store);
      assert.equal(resAfterAbort?.resolved, false, 'mergeResolutionOf must reject missing parent after git merge --abort');

      const act = fAbort.activations.get(started.node.sessionId);
      act.deferred.resolve({ stopReason: 'completed', output: [] });
      await new Promise((r) => setTimeout(r, 80));

      assert.equal(fAbort.readNode('p', 'm').status, 'running', 'git merge --abort must NOT auto-complete merge node');
      assert.equal(fAbort.readNode('p', 'm').merge?.state, 'conflict');

      // Even explicit finishMerge must refuse to mark completed when frozen parent p2 is not an ancestor of HEAD!
      await fAbort.runtime.finishMerge('p', 'm', { summary: 'attempt finish after abort' });
      const afterFinish = fAbort.readNode('p', 'm');
      assert.equal(afterFinish.status, 'failed', 'finishMerge after git merge --abort must fail instead of marking completed');
      assert.match(String(afterFinish.error?.message ?? ''), /frozen parents|not an ancestor/i);
    } finally {
      await fAbort.runtime.dispose();
      await fAbort.store.close();
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 15. Batch 1d #2: committed-tree verification inspects target commit tree & blobs directly
//     (allows valid symlinks & 9 MiB binaries; catches sparse-checkout-hidden conflict markers;
//      old-Git fallback isolates attributes via temporary index for target SHA)
// ---------------------------------------------------------------------------
test('15. committed merge verification inspects commit tree/blobs directly (symlinks, 9MiB binary, sparse-checkout, old-Git fallback)', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'mirl-batch1d-tree-'));
  const git = createGitEngine({ subprocess: fakeGitSubprocess() });

  async function initCleanTwoParentRepo(name, addParent2Files) {
    const repo = path.join(tmp, name);
    await mkdir(repo, { recursive: true });
    runGitSync(['init', '-q', '-b', 'main'], repo);
    runGitSync(['config', 'user.email', 'test@example.com'], repo);
    runGitSync(['config', 'user.name', 'Test'], repo);
    await writeFile(path.join(repo, 'README.md'), 'Project README\n');
    runGitSync(['add', '-A'], repo);
    runGitSync(['commit', '-q', '-m', 'base'], repo);
    const baseSha = runGitSync(['rev-parse', 'HEAD'], repo);

    runGitSync(['checkout', '-q', '-b', 'exp/p1'], repo);
    await writeFile(path.join(repo, 'p1.txt'), 'parent 1 work\n');
    runGitSync(['add', '-A'], repo);
    runGitSync(['commit', '-q', '-m', 'p1'], repo);
    const p1Sha = runGitSync(['rev-parse', 'HEAD'], repo);

    runGitSync(['checkout', '-q', '-b', 'exp/p2', 'main'], repo);
    await addParent2Files(repo);
    runGitSync(['add', '-A'], repo);
    runGitSync(['commit', '-q', '-m', 'p2'], repo);
    const p2Sha = runGitSync(['rev-parse', 'HEAD'], repo);

    const wt = path.join(tmp, `${name}-wt`);
    runGitSync(['checkout', '-q', 'main'], repo);
    runGitSync(['worktree', 'add', '-q', '-b', 'exp/m', '--', wt, 'exp/p1'], repo);
    return { repo, wt, baseSha, p1Sha, p2Sha };
  }

  async function buildMergeFixture({ repo, wt, baseSha, p1Sha, p2Sha }, customGit = git) {
    return buildRealAdmissionFixture({
      repoPath: repo,
      git: customGit,
      nodes: [
        { id: 'p1', projectId: 'p', status: 'completed', kind: 'experiment', title: 'p1', prompt: 'p1', execution: { profile: 'dsh', driver: 'dsh' }, git: { branch: 'exp/p1', headCommit: p1Sha }, needs: {}, timeboxMs: 60_000, timestamps: { createdAt: 1 } },
        { id: 'p2', projectId: 'p', status: 'completed', kind: 'experiment', title: 'p2', prompt: 'p2', execution: { profile: 'dsh', driver: 'dsh' }, git: { branch: 'exp/p2', headCommit: p2Sha }, needs: {}, timeboxMs: 60_000, timestamps: { createdAt: 1 } },
        { id: 'm', projectId: 'p', status: 'planned', kind: 'merge', parentIds: ['p1', 'p2'], title: 'm', prompt: 'm', execution: { profile: 'dsh', driver: 'dsh' }, git: { worktreePath: wt, branch: 'exp/m', baseCommit: baseSha }, needs: {}, timeboxMs: 60_000, timestamps: { createdAt: 1 } },
      ],
    });
  }

  try {
    // --- 15a: Clean merge adding a valid symlink (`120000` -> README.md) completes cleanly ---
    const rLink = await initCleanTwoParentRepo('valid-symlink', async (repo) => {
      await symlink('README.md', path.join(repo, 'docs-link.md'));
    });
    const fLink = await buildMergeFixture(rLink);
    try {
      const started = await fLink.runtime.start('p', 'm');
      assert.equal(started.startOutcome.status, 'started');
      assert.equal(fLink.readNode('p', 'm').merge?.state, 'clean');
      const finished = await fLink.runtime.finishMerge('p', 'm', { summary: 'merge with valid symlink' });
      assert.equal(finished.node.status, 'completed', `valid symlink merge must complete, got ${JSON.stringify(finished.node.error)}`);
      assert.equal(finished.node.merge?.state, 'committed');
      assert.equal((await probeMergeCommit(git, fLink.store, finished.node)).valid, true);
    } finally {
      await fLink.runtime.dispose();
      await fLink.store.close();
    }

    // --- 15b: Clean merge adding a 9 MiB binary file (> 8 MiB text cap) completes cleanly ---
    const rBigBin = await initCleanTwoParentRepo('big-binary', async (repo) => {
      const payload = Buffer.alloc(9 * 1024 * 1024, 0x42);
      payload[64] = 0x00; // NUL in header -> Git binary blob
      await writeFile(path.join(repo, 'weights-9mb.bin'), payload);
    });
    const fBigBin = await buildMergeFixture(rBigBin);
    try {
      const started = await fBigBin.runtime.start('p', 'm');
      assert.equal(started.startOutcome.status, 'started');
      assert.equal(fBigBin.readNode('p', 'm').merge?.state, 'clean');
      const finished = await fBigBin.runtime.finishMerge('p', 'm', { summary: 'merge with 9MiB binary' });
      assert.equal(finished.node.status, 'completed', `9MiB binary merge must complete, got ${JSON.stringify(finished.node.error)}`);
      assert.equal(finished.node.merge?.state, 'committed');
      assert.equal((await probeMergeCommit(git, fBigBin.store, finished.node)).valid, true);
    } finally {
      await fBigBin.runtime.dispose();
      await fBigBin.store.close();
    }

    // --- 15c: Committed conflict markers hidden by real Git sparse-checkout STILL fail probeMergeCommit ---
    const rSparse = await initCleanTwoParentRepo('sparse-hidden-markers', async (repo) => {
      await mkdir(path.join(repo, 'hidden'), { recursive: true });
      await writeFile(path.join(repo, 'hidden', 'conflicted.txt'), '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> exp/p2\n');
    });
    // Create a clean-working-tree two-parent merge commit containing hidden/conflicted.txt.
    runGitSync(['merge', '--no-ff', '-m', 'merge with committed markers', 'exp/p2'], rSparse.wt);
    const sparseHead = runGitSync(['rev-parse', 'HEAD'], rSparse.wt);
    const sparseStore = {
      getNode: (_pid, id) => ({
        p1: { id: 'p1', git: { branch: 'exp/p1', headCommit: rSparse.p1Sha } },
        p2: { id: 'p2', git: { branch: 'exp/p2', headCommit: rSparse.p2Sha } },
      }[id] ?? null),
    };
    const sparseNode = {
      id: 'm', projectId: 'p', kind: 'merge', parentIds: ['p1', 'p2'],
      merge: { missingParents: [] },
      git: { worktreePath: rSparse.wt, branch: 'exp/m', baseCommit: rSparse.baseSha, headCommit: sparseHead },
    };

    // Full checkout detects the committed conflict markers.
    const fullProbe = await probeMergeCommit(git, sparseStore, sparseNode);
    assert.equal(fullProbe.valid, false);
    assert.match(fullProbe.reason, /conflict markers/);

    // Now enable sparse-checkout hiding `hidden/conflicted.txt` so the file is absent on disk and working tree is clean.
    runGitSync(['sparse-checkout', 'set', '--no-cone', '/README.md', '/p1.txt'], rSparse.wt);
    assert.equal(existsSync(path.join(rSparse.wt, 'hidden', 'conflicted.txt')), false, 'sparse-checkout must hide conflicted path on disk');
    assert.equal(runGitSync(['status', '--porcelain'], rSparse.wt), '', 'working tree must be clean');
    assert.equal(runGitSync(['rev-parse', 'HEAD'], rSparse.wt), sparseHead, 'HEAD commit must be unchanged');

    const sparseProbe = await probeMergeCommit(git, sparseStore, sparseNode);
    assert.equal(sparseProbe.valid, false, 'sparse-checkout hiding conflicted path must NOT flip probeMergeCommit to valid:true');
    assert.match(sparseProbe.reason, /conflict markers/);

    // --- 15d: Old-Git fallback (rejecting `--source=` / `--attr-source=`) isolates target SHA via temp index ---
    // Stage a conflicting `.gitattributes` marking `hidden/conflicted.txt binary` in the LIVE index + working tree;
    // the fallback MUST read attributes from `HEAD`'s tree via temporary GIT_INDEX_FILE, NOT the live staged index!
    await writeFile(path.join(rSparse.wt, '.gitattributes'), 'hidden/conflicted.txt binary\n');
    runGitSync(['add', '--sparse', '.gitattributes'], rSparse.wt);
    const oldGit = {
      ...git,
      async runGit(args, opts) {
        if (args.some((a) => String(a).startsWith('--source=') || String(a).startsWith('--attr-source='))) {
          return { code: 129, stdout: '', stderr: "error: unknown option `source'", timedOut: false, truncated: false };
        }
        return git.runGit(args, opts);
      },
    };
    const { verifyCommittedFilesNoConflictMarkers } = await import('../host/runtime/merge.js');
    const oldGitCheck = await verifyCommittedFilesNoConflictMarkers(oldGit, rSparse.wt, rSparse.baseSha, sparseHead);
    assert.equal(oldGitCheck.ok, false, 'old-Git fallback must read target SHA tree via temp index and ignore staged .gitattributes');
    assert.match(oldGitCheck.reason, /conflict markers/);

    // --- 15e: Truncated/lossy Git diff --raw and incomplete check-attr outputs MUST fail closed ---
    // Build a real Git repo with multiple added non-deleted files PLUS a conflicted `z-conflicted.txt`
    // and run through a real createGitEngine whose subprocess collector caps stdout & sets `lossy: true`
    // (exact contract of host/git-engine.js when output exceeds 2 MiB).
    const rTrunc = await initCleanTwoParentRepo('truncated-manifest', async (repo) => {
      for (let i = 0; i < 40; i += 1) {
        await writeFile(path.join(repo, `added-${String(i).padStart(3, '0')}.txt`), `clean file ${i}\n`);
      }
      await writeFile(path.join(repo, 'z-conflicted.txt'), '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> exp/p2\n');
    });
    runGitSync(['merge', '--no-ff', '-m', 'merge many added + conflicted', 'exp/p2'], rTrunc.wt);
    const truncHead = runGitSync(['rev-parse', 'HEAD'], rTrunc.wt);

    // Full unbounded output detects conflict markers in z-conflicted.txt.
    const fullTruncCheck = await verifyCommittedFilesNoConflictMarkers(git, rTrunc.wt, rTrunc.baseSha, truncHead);
    assert.equal(fullTruncCheck.ok, false);
    assert.match(fullTruncCheck.reason, /conflict markers/);

    // Real createGitEngine with bounded stdout collector (truncates diff --raw before z-conflicted.txt and sets lossy:true).
    const boundedSubprocess = (maxStdoutBytes) => ({
      spawn(spec) {
        const child = spawn(spec.argv[0], spec.argv.slice(1), { cwd: spec.cwd, env: { ...process.env, ...spec.env } });
        const chunks = [];
        let total = 0;
        let lossy = false;
        let stderr = '';
        child.stdout.on('data', (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (total + buf.length > maxStdoutBytes) {
            const keep = Math.max(0, maxStdoutBytes - total);
            if (keep > 0) chunks.push(buf.subarray(0, keep));
            total = maxStdoutBytes;
            lossy = true;
          } else {
            chunks.push(buf);
            total += buf.length;
          }
        });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        const done = new Promise((resolve, reject) => {
          child.on('close', (exitCode, signal) => resolve({ exitCode, signal }));
          child.on('error', reject);
        });
        return {
          collected: {
            stdout: { readFrom: () => ({ text: Buffer.concat(chunks).toString('utf8'), nextOffset: total, lossy }) },
            stderr: { readFrom: () => ({ text: stderr, nextOffset: stderr.length, lossy: false }) },
          },
          done,
          terminate() { child.kill('SIGTERM'); },
          waitForExit: async () => true,
        };
      },
    });
    const lossyGit = createGitEngine({ subprocess: boundedSubprocess(256) });
    const lossyCheck = await verifyCommittedFilesNoConflictMarkers(lossyGit, rTrunc.wt, rTrunc.baseSha, truncHead);
    assert.equal(lossyCheck.ok, false, 'lossy/truncated diff --raw output MUST fail closed and never return ok:true');
    assert.match(lossyCheck.reason, /truncated/i);

    // Even if `truncated` flag were false, a mid-record cut without trailing NUL must fail closed.
    const partialDiffGit = {
      ...git,
      async runGit(args, opts) {
        const res = await git.runGit(args, opts);
        if (args.includes('--raw')) {
          return { ...res, stdout: res.stdout.slice(0, 150), truncated: false };
        }
        return res;
      },
    };
    const partialDiffCheck = await verifyCommittedFilesNoConflictMarkers(partialDiffGit, rTrunc.wt, rTrunc.baseSha, truncHead);
    assert.equal(partialDiffCheck.ok, false, 'incomplete diff --raw record must fail closed');

    // Truncated or missing-path check-attr response must fail closed (never default missing path to `{}`).
    const missingAttrGit = {
      ...git,
      async runGit(args, opts) {
        const res = await git.runGit(args, opts);
        if (args.includes('check-attr')) {
          // Drop the last 3 NUL-terminated triplets (omitting one requested path's attributes).
          const toks = res.stdout.slice(0, -1).split('\0');
          return { ...res, stdout: `${toks.slice(0, Math.max(0, toks.length - 9)).join('\0')}\0`, truncated: false };
        }
        return res;
      },
    };
    const missingAttrCheck = await verifyCommittedFilesNoConflictMarkers(missingAttrGit, rTrunc.wt, rTrunc.baseSha, truncHead);
    assert.equal(missingAttrCheck.ok, false, 'check-attr missing any requested path must fail closed');

    // --- 15f: Git 2.40 mixed capability (`check-attr --source` works, global `--attr-source` rejected) ---
    const git240 = {
      ...git,
      async runGit(args, opts) {
        if (args.some((a) => String(a).startsWith('--attr-source='))) {
          return { code: 129, stdout: '', stderr: 'unknown option: --attr-source=HEAD\nusage: git ...', timedOut: false, truncated: false };
        }
        return git.runGit(args, opts);
      },
    };
    // Positive case (clean committed file): Git 2.40 mixed mode must succeed via target-SHA temp index!
    const r240Clean = await initCleanTwoParentRepo('git240-clean', async (repo) => {
      await writeFile(path.join(repo, 'clean.txt'), 'clean merged text\n');
    });
    runGitSync(['merge', '--no-ff', '-m', 'clean merge for git 2.40', 'exp/p2'], r240Clean.wt);
    const head240Clean = runGitSync(['rev-parse', 'HEAD'], r240Clean.wt);
    const check240Clean = await verifyCommittedFilesNoConflictMarkers(git240, r240Clean.wt, r240Clean.baseSha, head240Clean);
    assert.equal(check240Clean.ok, true, `Git 2.40 mixed mode must pass clean committed file, got ${JSON.stringify(check240Clean)}`);

    // Negative case (conflicted file hidden by sparse-checkout + staged conflicting .gitattributes):
    // Git 2.40 mixed mode must fall back to target-SHA temp index and still catch conflict markers!
    const check240Bad = await verifyCommittedFilesNoConflictMarkers(git240, rSparse.wt, rSparse.baseSha, sparseHead);
    assert.equal(check240Bad.ok, false, 'Git 2.40 mixed mode must still catch committed conflict markers');
    assert.match(check240Bad.reason, /conflict markers/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
