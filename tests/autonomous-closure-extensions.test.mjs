import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';
import { openStore } from '../host/store.js';
import { createKernel } from '../host/kernel/instance.js';
import { normalizeConfig } from '../host/lab/config.js';
import { createAutoController } from '../host/auto.js';
import { createOrchestrator } from '../host/orchestrator.js';
import { createProposals } from '../host/experts/proposals.js';
import { createBranches } from '../host/experts/branches.js';
import { canAutoApprove } from '../host/experts/autonomous-approval.js';
import { archiveConfigDriftedProposals, isConfigDriftedProposal, sweepExpiredGovernanceGates } from '../host/experts/autonomous-hygiene.js';
import { createHostRecovery } from '../host/runtime/host-recovery.js';
import { localRecoveryCandidate } from '../host/runtime/local-device-recovery.js';
import { createRemoteOrphanTracker, isTransientRemoteError } from '../host/runtime/remote-orphan-tracker.js';
import { createMergeLifecycle } from '../host/runtime/merge-lifecycle.js';
import { attemptKey } from '../host/runtime/attempt-lifecycle.js';
import { createLivelockDetector } from '../host/runtime/activity.js';
import { autoPruneTerminalArtifacts } from '../host/lab/disk-safety.js';
import { buildAutonomousPostmortem } from '../host/lab/auto-postmortem.js';
import { extractGitLockPath, isGitInfraError, reclaimStaleGitLock } from '../host/git-lock-recovery.js';

const BASE_COMMIT = 'a'.repeat(40);
const COMMIT_1 = 'b'.repeat(40);
const COMMIT_2 = 'c'.repeat(40);
const COMMIT_3 = 'd'.repeat(40);
const DEFAULT_EXEC = { profile: 'dsh', driver: 'dsh' };

async function makeStore(t) {
  const root = await mkdtemp(join(tmpdir(), 'mi-ext-'));
  const store = await openStore(storeContext(memoryDomain(), {
    kernel: {
      walFile: join(root, 'wal.sqlite'),
      eventStoreRoot: join(root, 'events'),
      eventArchiveRoot: join(root, 'archive'),
      legacyEventsDir: join(root, 'legacy'),
    },
  }));
  const kernel = createKernel({ store });
  t.after(async () => {
    kernel.dispose();
    await store.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, store, kernel };
}

test('S1: arbitrary N-parent (6-parent) DSH merge auto-approves & seals all parents, expired disputes sweep cleanly, active redlines stay gated with triage brief', async (t) => {
  const { root, store, kernel } = await makeStore(t);
  const now = Date.now();
  const generation = now - 1000;
  await store.saveProject({
    id: 'p-s1', name: 'p-s1', revision: 1, mode: 'auto',
    autoState: { strategy: 'autonomous', startedAt: generation, status: 'running', segmentStartedAt: generation },
    config: normalizeConfig({ executionMode: 'local', resourcePools: { gpu: 1 }, advisor: { acceptMode: 'confirm' } }),
    repo: { path: root, worktreeRoot: root, baseCommit: BASE_COMMIT },
    counters: { nodes: 7, nextNodeSeq: 8, eventSeq: 0 },
    disputes: [
      { id: 'd-expired', status: 'pending', deadlineAt: now - 5_000, target: { nodeId: 'n-0007' } },
      { id: 'd-active', status: 'pending', deadlineAt: now + 60_000, target: { nodeId: 'n-0099' } },
    ],
    intents: [
      { id: 'i-expired', kind: 'appeal', status: 'pending', expiresAt: now - 5_000, target: { nodeId: 'n-0007' } },
    ],
  });
  await store.saveRun('p-s1', { id: 'r-lead', projectId: 'p-s1', role: 'lead', status: 'completed', startedAt: generation });
  const parentEntries = [
    ['n-0001', COMMIT_1],
    ['n-0002', COMMIT_2],
    ['n-0003', COMMIT_3],
    ['n-0004', 'e'.repeat(40)],
    ['n-0005', 'f'.repeat(40)],
    ['n-0006', '1'.repeat(40)],
  ];
  for (const [id, commit] of parentEntries) {
    await store.saveNode('p-s1', {
      id, projectId: 'p-s1', status: 'completed', rev: 1, title: `Branch ${id}`, prompt: `run ${id}`,
      execution: DEFAULT_EXEC, needs: {}, git: { branch: `dshex/p-s1/${id}`, headCommit: commit },
      report: { success: true, summary: `${id} ok` }, timestamps: { createdAt: 1, completedAt: 2 },
    });
  }
  const allParentIds = parentEntries.map(([id]) => id);
  const merge6 = {
    id: 'n-0007', projectId: 'p-s1', kind: 'merge', status: 'proposed', rev: 1,
    parentId: 'n-0001', parentIds: allParentIds,
    title: 'Merge 6 branches', prompt: 'Combine all 6 branches cleanly.',
    createdBy: 'lab-lead', createdByRunId: 'r-lead', proposal: { runId: 'r-lead' },
    execution: DEFAULT_EXEC, needs: {}, cpuOnly: true, timeboxMs: 10 * 60_000,
    git: { branch: 'dshex/p-s1/n-0007', baseCommit: COMMIT_1 }, timestamps: { createdAt: 4 },
  };
  await store.saveNode('p-s1', merge6);
  kernel.load('p-s1');

  // Expired dispute/appeal do not block canAutoApprove; 6-parent non-sandbox DSH merge passes;
  // missing parent, mismatched parentId, duplicate parentId, or high risk still fails.
  const project = store.getProject('p-s1');
  const nodes = store.listNodes('p-s1');
  assert.equal(canAutoApprove(project, merge6, nodes), true);
  assert.equal(canAutoApprove(project, { ...merge6, parentIds: [...allParentIds, 'n-missing'] }, nodes), false);
  assert.equal(canAutoApprove(project, { ...merge6, parentIds: ['n-0001', 'n-0001'] }, nodes), false);
  assert.equal(canAutoApprove(project, { ...merge6, parentId: 'n-0001', parentIds: ['n-0002', 'n-0003'] }, nodes), false);
  assert.equal(canAutoApprove(project, { ...merge6, risk: 'high' }, nodes), false);

  // sweepExpiredGovernanceGates settles expired dispute + intent while preserving active dispute.
  const swept = await sweepExpiredGovernanceGates({ kernel, project, now });
  assert.deepEqual(swept.expiredDisputes, ['d-expired']);
  assert.deepEqual(swept.expiredIntents, ['i-expired']);
  const refreshed = store.getProject('p-s1');
  const expiredDispute = refreshed.disputes.find((d) => d.id === 'd-expired');
  assert.equal(expiredDispute.status, 'resolved');
  assert.equal(expiredDispute.defaultApplied, true);
  assert.equal(refreshed.disputes.find((d) => d.id === 'd-active').status, 'pending');
  assert.equal(refreshed.intents.find((i) => i.id === 'i-expired').status, 'expired');

  // approveProposal seals all 6 parents cleanly, and createMergeNode also allows >= 5 parents.
  const tagged = [];
  const deps = {
    store, kernel, requireProject: () => store.getProject('p-s1'), persistEvent: async () => {},
    git: { commitWorktree: async () => ({ head: COMMIT_1 }), tagCommit: async (_r, tag, head) => { tagged.push([tag, head]); } },
    reviewClaims: { claim: () => ({ ok: true }), releaseAll() {} },
    commitMutations: (pid, mutations, meta) => store.withWritePermit(() => kernel.executor.commitLocked(pid, {
      mutations, actor: { kind: 'system', id: meta?.source ?? 'fixture' }, causeId: meta?.causeId,
      expectedProjectRevision: meta?.expectedProjectRevision,
    })),
  };
  const branches = createBranches({ ...deps, ...createProposals(deps) });
  await branches.approveProposal('p-s1', 'n-0007', { generation, isCurrent: () => true });
  assert.equal(store.getNode('p-s1', 'n-0007').status, 'planned');
  assert.equal(tagged.length, 6, 'all 6 merge parents must be sealed');
  const created5 = await branches.createMergeNode('p-s1', { parentIds: allParentIds.slice(0, 5), title: 'Join 5 branches', cpuOnly: true });
  assert.equal(created5.node.parentIds.length, 5);

  // Policy-forbidden merge proposal (mergePolicy.allowed=false) is recognized as drifted & archived cleanly.
  const forbiddenMerge = { ...merge6, id: 'n-0009', status: 'proposed', rev: 1 };
  await store.saveNode('p-s1', forbiddenMerge);
  const pForbid = { ...store.getProject('p-s1'), config: { ...store.getProject('p-s1').config, mergePolicy: { allowed: false } } };
  await store.saveProject(pForbid);
  kernel.load('p-s1');
  assert.equal(isConfigDriftedProposal(store.getProject('p-s1'), store.getNode('p-s1', 'n-0009'), store.listNodes('p-s1')), true);
  const archived = await archiveConfigDriftedProposals({ kernel, project: store.getProject('p-s1'), nodes: store.listNodes('p-s1') });
  assert.deepEqual(archived, ['n-0009']);

  // Active high-risk proposal still triggers awaitingConfirmation with read-only triage brief naming the gate,
  // and notifyChange clears the stale waiting postmortem on wake.
  for (const [id] of parentEntries) {
    const row = store.getNode('p-s1', id);
    await store.saveNode('p-s1', { ...row, review: { reviewedHeadCommit: row.git.headCommit } });
  }
  await store.saveNode('p-s1', {
    ...store.getNode('p-s1', 'n-0007'),
    status: 'completed',
    git: { headCommit: COMMIT_3 },
    review: { reviewedHeadCommit: COMMIT_3 },
    report: { success: true },
  });
  await store.saveNode('p-s1', {
    ...store.getNode('p-s1', created5.node.id),
    status: 'completed',
    git: { headCommit: COMMIT_2 },
    review: { reviewedHeadCommit: COMMIT_2 },
    report: { success: true },
  });
  await store.saveNode('p-s1', {
    id: 'n-0010', projectId: 'p-s1', status: 'proposed', rev: 1, parentId: 'n-0007',
    title: 'High risk edit', prompt: 'Dangerous change', risk: 'high',
    createdBy: 'lab-lead', createdByRunId: 'r-lead', proposal: { runId: 'r-lead', risk: 'high' },
    execution: DEFAULT_EXEC, needs: {}, cpuOnly: true, timeboxMs: 600_000, git: { baseCommit: COMMIT_3 },
  });
  const pWait = { ...store.getProject('p-s1'), mode: 'manual', config: { ...store.getProject('p-s1').config, maxRunningNodes: 1, maxPlannedInFlight: 1 } };
  await store.saveProject(pWait);
  kernel.load('p-s1');
  const notices = [];
  const auto = createAutoController({
    store, kernel, cluster: null,
    notifier: { notify: (_p, ev, d) => notices.push({ ev, d }) },
    dispatchOnce: async () => ({ started: 0, skipped: [] }),
    orchestrator: {
      step: async () => ({ created: [], started: [], errors: [] }),
      autonomousReview: async () => ({ action: 'continue', sourceId: 'n-0007', reason: 'keep going', runId: 'r1' }),
    },
  });
  t.after(() => auto.dispose());
  await auto.start('p-s1', { strategy: 'autonomous', autonomy: { goal: 'Target < 4ms', goalPolicy: 'optimize' } });
  await auto.tick();
  assert.equal(auto.statusOf('p-s1').status, 'waiting');
  assert.equal(auto.statusOf('p-s1').pauseReason, 'awaitingConfirmation');
  assert.match(auto.statusOf('p-s1').postmortem?.briefText ?? '', /n-0010\[high-risk\]/);
  assert.ok(notices.some((n) => n.ev === 'auto/waiting' && /n-0010\[high-risk\]/.test(n.d?.note ?? '')));
  auto.notifyChange('p-s1');
  assert.equal(auto.statusOf('p-s1').postmortem, null, 'non-probe wake clears stale waiting postmortem');
});

test('S2: container cold recovery reclaims labeled orphan containers and verifies clean, plus remote orphan partition tracker', async (t) => {
  // Remote orphan tracker classifies transient network partition vs permanent denial & surfaces in postmortem.
  assert.equal(isTransientRemoteError(new Error('connect ECONNREFUSED 10.0.0.5:8080')), true);
  assert.equal(isTransientRemoteError(new Error('HTTP 503 Service Unavailable')), true);
  assert.equal(isTransientRemoteError(new Error('403 Forbidden: owner mismatch')), false);
  const tracker = createRemoteOrphanTracker({ baseMs: 1000, maxMs: 8000 });
  const now = 1_800_000_000_000;
  assert.equal(tracker.shouldAttempt('p1', 'n1', now), true);
  const f1 = tracker.recordFailure('p1', 'n1', new Error('ETIMEDOUT cluster broker'), now);
  assert.equal(f1.transient, true);
  assert.equal(tracker.shouldAttempt('p1', 'n1', now + 500), false);
  assert.equal(tracker.shouldAttempt('p1', 'n1', now + 1000), true);
  const summary = tracker.summary('p1');
  assert.equal(summary.count, 1);
  assert.equal(summary.transientCount, 1);
  const pm = buildAutonomousPostmortem({ project: { id: 'p1' }, state: {}, reason: 'waitTimeout', nodes: [], remoteOrphans: summary });
  assert.match(pm.briefText, /远端孤儿租约：1 个/);
  tracker.resetProject('p1');
  assert.equal(tracker.summary('p1').count, 0);

  // Container cold recovery E2E through host-recovery.js on Linux.
  if (process.platform === 'linux') {
    const { root, store, kernel } = await makeStore(t);
    const wt = join(root, 'wt-ctr');
    await mkdir(wt, { recursive: true });
    const oldTs = Date.now() - 10 * 60_000;
    const containerExec = { driver: 'dsh', profile: 'dsh', runner: 'container', containerImage: 'rocm/test:1', containerRuntime: 'docker', containerNetwork: 'none', containerShmSize: '8g' };
    const nodeFixture = {
      id: 'n-0001', projectId: 'p-ctr', rev: 1, status: 'failed', sessionId: 'sess-ctr', currentAttempt: 1,
      execution: containerExec, needs: { gpu: 1 }, git: { worktreePath: wt, baseCommit: BASE_COMMIT },
      claim: { broker: 'local-pool', leaseId: 'local-deadbeef', decisionId: 'dec-ctr' },
      lease: {
        broker: 'local-pool', leaseId: 'local-deadbeef', devicePolicy: { mode: 'pinned' },
        physicalDevices: [0],
        physicalInventory: [{ index: 0, kind: 'dcu', file: '/dev/dri/renderD128', rdev: 57984 }],
      },
      attempts: [{ attempt: 1, index: 1, sessionId: 'sess-ctr', status: 'failed', endedAt: oldTs }],
      termination: { reconciledAfterRestart: true, verifiedClean: false },
      timestamps: { createdAt: oldTs - 1000, startedAt: oldTs - 500, lastActivityAt: oldTs, completedAt: oldTs, updatedAt: oldTs },
    };
    assert.equal(localRecoveryCandidate(nodeFixture), true);
    assert.equal(localRecoveryCandidate({ ...nodeFixture, execution: { ...containerExec, containerImage: '' } }), false);

    await store.saveProject({
      id: 'p-ctr', name: 'p-ctr', mode: 'manual', revision: 1,
      repo: { path: root, worktreeRoot: root, baseCommit: BASE_COMMIT },
      counters: { nodes: 1, nextNodeSeq: 2, eventSeq: 0 },
      config: normalizeConfig({ executionMode: 'local', resourcePools: { gpu: 1 } }),
    });
    await store.saveNode('p-ctr', nodeFixture);
    kernel.load('p-ctr');

    let containerAlive = true;
    const rmCalls = [];
    const ctx = {
      get: () => null,
      subprocess: {
        spawn(spec) {
          const argv = spec.argv;
          if (argv[0] === '/usr/bin/docker' && argv[1] === 'ps') {
            return {
              done: Promise.resolve({ exitCode: 0 }),
              collected: {
                stdout: { readFrom: () => ({ text: containerAlive ? 'abcdef123456\n' : '' }) },
                stderr: { readFrom: () => ({ text: '' }) },
              },
            };
          }
          if (argv[0] === '/usr/bin/docker' && argv[1] === 'rm') {
            rmCalls.push(argv);
            containerAlive = false;
            return { done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) } } };
          }
          if (argv[0] === '/usr/bin/python3') {
            assert.equal(argv[6], '', 'container recovery probe must skip systemd scope pattern');
            return {
              done: Promise.resolve({ exitCode: containerAlive ? 7 : 0 }),
              collected: {
                stdout: { readFrom: () => ({ text: containerAlive ? '' : 'local-deadbeef\n' }) },
                stderr: { readFrom: () => ({ text: '' }) },
              },
            };
          }
          return { done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) } } };
        },
      },
    };
    const recovery = createHostRecovery({
      ctx, store, kernel,
      git: { verifyWorktree: async () => wt },
      hostAdmission: { coldDeviceGuard: async () => () => true, finalize: async () => ({ released: true }) },
      active: new Map(), hostEnd: async () => {}, hostChange: async () => {}, hostAutoUpgrade: async () => {}, onTerminated: () => {},
    });

    // Manual mode -> stays read-only, never runs docker rm, lease remains held.
    await recovery.sweepGhostAttempts(Date.now());
    assert.equal(rmCalls.length, 0);
    assert.equal(store.getNode('p-ctr', 'n-0001').lease?.leaseId, 'local-deadbeef');

    // Autonomous mode -> removes labeled container -> re-probes docker ps + DCU idle -> clears lease!
    const p = store.getProject('p-ctr');
    await store.saveProject({ ...p, mode: 'auto', autoState: { strategy: 'autonomous', status: 'running', startedAt: Date.now() } });
    kernel.load('p-ctr');
    await recovery.sweepGhostAttempts(Date.now());
    assert.equal(rmCalls.length, 1);
    assert.equal(containerAlive, false);
    const settled = store.getNode('p-ctr', 'n-0001');
    assert.equal(settled.lease, undefined);
    assert.equal(settled.cleanup?.verifiedClean, true);
    assert.equal(settled.cleanup?.deviceRecovery?.scope, 'container-labels');
  }
});

test('S3: merge conflict decomposition anchors to bestNodeId, opt-in artifact pruning protects source/best/recent, stale git lock reclaims safely', async (t) => {
  // 3a) Merge conflict summary persisted + autonomousReview receives mergeConflict + createRecoveryNode anchors to bestNodeId (n-0002, not n-0001).
  const active = new Map();
  const entry = { projectId: 'p-mc', nodeId: 'n-merge', phase: 'running' };
  active.set(attemptKey('p-mc', 'n-merge'), entry);
  const liveMerge = {
    id: 'n-merge', projectId: 'p-mc', kind: 'merge', status: 'running', sessionId: 's-m',
    parentIds: ['n-0001', 'n-0002'],
    git: { worktreePath: '/wt/m', branch: 'dshex/p-mc/n-merge' },
    merge: { state: 'conflict', conflictFiles: ['gemm.hip'], conflictedParent: 'n-0002', mergedParents: [], missingParents: [] },
  };
  const projStub = { id: 'p-mc', mode: 'auto', autoState: { strategy: 'autonomous', status: 'running' } };
  const finishes = [];
  const ml = createMergeLifecycle({
    active, store: { getNode: () => null },
    git: {
      verifyWorktree: async () => '/wt/m',
      runGit: async () => ({ code: 0, stdout: `100644 ${'1'.repeat(40)} 1\tgemm.hip\0`, stderr: '' }),
    },
    hostLive: () => liveMerge,
    hostChange: async (_e, _ev, fn) => { fn(liveMerge, projStub); },
    hostFinish: async (_e, res, err) => { finishes.push({ res, err }); },
    requireProject: () => projStub,
    sessionUsage: async () => null,
  });
  await ml.onMergeTurnEnd(entry, { stopReason: 'completed', output: [{ type: 'text', text: 'stuck' }] });
  assert.equal(finishes[0].err?.code, 'merge_unresolved_autonomous');
  assert.deepEqual(liveMerge.merge.conflictSummary?.conflictFiles, ['gemm.hip']);

  const { root, store, kernel } = await makeStore(t);
  const generation = Date.now() - 1000;
  await store.saveProject({
    id: 'p-mc', name: 'p-mc', brief: 'GEMM', controllerSessionId: 'ctl', mode: 'auto', revision: 1,
    repo: { path: root, worktreeRoot: join(root, 'wt'), baseCommit: BASE_COMMIT },
    counters: { nodes: 3, nextNodeSeq: 4, eventSeq: 0 },
    autoState: {
      strategy: 'autonomous', startedAt: generation, status: 'running', windowWallTracked: true,
      autonomy: { goal: '< 5ms', goalPolicy: 'optimize', maxRecoveries: 6, recoveries: 1, bestNodeId: 'n-0002' },
    },
    config: normalizeConfig({
      executionMode: 'local', resourcePools: { gpu: 1 },
      modelOptions: [{ id: 'fake', provider: 'fake', model: 'sim' }],
    }),
  });
  await store.saveNode('p-mc', {
    id: 'n-0001', projectId: 'p-mc', rev: 1, status: 'completed', title: 'Slower branch', prompt: 'run 1',
    execution: DEFAULT_EXEC, needs: { gpu: 1 }, timeboxMs: 600_000, git: { headCommit: COMMIT_1, baseCommit: BASE_COMMIT },
    report: { success: true, summary: '5.78ms', metrics: [{ name: 'ms', value: '5.78' }] }, timestamps: { createdAt: 1, completedAt: 2 },
  });
  await store.saveNode('p-mc', {
    id: 'n-0002', projectId: 'p-mc', rev: 1, status: 'completed', title: 'Faster best branch', prompt: 'run 2',
    execution: DEFAULT_EXEC, needs: { gpu: 1 }, timeboxMs: 600_000, git: { headCommit: COMMIT_2, baseCommit: BASE_COMMIT },
    report: { success: true, summary: '5.62ms', metrics: [{ name: 'ms', value: '5.62' }] }, timestamps: { createdAt: 1, completedAt: 3 },
  });
  await store.saveNode('p-mc', {
    id: 'n-0003', projectId: 'p-mc', rev: 1, kind: 'merge', status: 'failed',
    parentId: 'n-0001', parentIds: ['n-0001', 'n-0002'],
    title: 'Merge 1+2', prompt: 'merge', execution: DEFAULT_EXEC, needs: { gpu: 1 }, timeboxMs: 600_000,
    git: { baseCommit: COMMIT_1 }, error: { code: 'merge_unresolved_autonomous', message: 'conflict in gemm.hip' },
    merge: { conflictSummary: { parentIds: ['n-0001', 'n-0002'], conflictFiles: ['gemm.hip'], conflictedParent: 'n-0002' } },
    timestamps: { createdAt: 4, completedAt: 5 },
  });
  kernel.load('p-mc');

  let reviewPromptText = '';
  const orchestrator = createOrchestrator({
    ctx: {
      get: () => null,
      agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'sim' }) },
      agents: { get: (id) => (id === 'ctl' ? {} : null) },
      sessionQuery: { async readSurface() { return { events: [] }; } },
      subagents: {
        async startActivation(spec) {
          reviewPromptText = spec.prompt[0].text;
          return {
            result: Promise.resolve({
              stopReason: 'completed',
              structured: {
                action: 'alternative', sourceId: 'n-0003', scope: 'internal',
                title: 'Port epilogue onto best branch', prompt: 'Port n-0001 epilogue onto n-0002 cleanly without git conflict.',
                reason: 'Decompose conflicted merge by porting isolated gain onto bestNodeId.', evidence: '',
              },
            }),
            async dispose() {},
          };
        },
      },
    },
    store, kernel, git: { tagCommit: async () => {}, resolveBranch: async (_r, ref) => ref }, runtime: {}, cluster: null,
  });
  t.after(() => orchestrator.dispose());

  const decision = await orchestrator.autonomousReview('p-mc', { generation, reason: 'failed', sourceId: 'n-0003', attempt: 1, isCurrent: () => true });
  assert.ok(reviewPromptText.includes('"mergeConflict"'));
  assert.ok(reviewPromptText.includes('gemm.hip'));
  const rec = await orchestrator.createRecoveryNode('p-mc', {
    generation, attempt: 1, sourceId: 'n-0003', kind: decision.action,
    title: decision.title, prompt: decision.prompt, reason: decision.reason, isCurrent: () => true,
  });
  assert.equal(rec.node.parentId, 'n-0002', 'failed merge recovery must anchor to preferred bestNodeId rather than slower parentIds[0]');

  // 3b) Opt-in non-cache terminal artifact pruning protects source, bestNodeId, keepRecentNodes, and symlinks.
  const wtRoot = await mkdtemp(join(tmpdir(), 'mi-art-'));
  t.after(async () => rm(wtRoot, { recursive: true, force: true }));
  const wtBest = join(wtRoot, 'n-best');
  const wtRecent = join(wtRoot, 'n-recent');
  const wtOld = join(wtRoot, 'n-old');
  await mkdir(wtBest, { recursive: true });
  await mkdir(wtRecent, { recursive: true });
  await mkdir(join(wtOld, 'build'), { recursive: true });
  await writeFile(join(wtBest, 'model.ckpt'), 'b'.repeat(4096));
  await writeFile(join(wtRecent, 'model.ckpt'), 'r'.repeat(4096));
  await writeFile(join(wtOld, 'model.ckpt'), 'o'.repeat(4096));
  await writeFile(join(wtOld, 'kernel.cu'), 'c'.repeat(4096));
  await writeFile(join(wtOld, 'build', 'a.o'), 'x'.repeat(4096));
  const artNodes = [
    { id: 'n-best', status: 'completed', git: { worktreePath: wtBest }, timestamps: { completedAt: 1 } },
    { id: 'n-old', status: 'completed', git: { worktreePath: wtOld }, timestamps: { completedAt: 2 } },
    { id: 'n-recent', status: 'completed', git: { worktreePath: wtRecent }, timestamps: { completedAt: 3 } },
  ];
  // Default OFF -> never runs.
  const offRes = await autoPruneTerminalArtifacts({ worktreeRoot: wtRoot, nodes: artNodes, bestNodeId: 'n-best', policy: { enabled: false } });
  assert.equal(offRes.ran, false);
  // Enabled -> prunes only wtOld/model.ckpt & wtOld/build, protects kernel.cu, n-best, and keepRecentNodes=1 (n-recent).
  const onRes = await autoPruneTerminalArtifacts({
    worktreeRoot: wtRoot, nodes: artNodes, bestNodeId: 'n-best',
    minFreeBytes: 100 * 1024 * 1024,
    statfsFn: async () => ({ bavail: 10, bsize: 4096 }),
    policy: { enabled: true, minFileBytes: 1024, keepRecentNodes: 1 },
  });
  assert.equal(onRes.ran, true);
  assert.ok(onRes.freedBytes >= 8192);
  await access(join(wtBest, 'model.ckpt'));
  await access(join(wtRecent, 'model.ckpt'));
  await access(join(wtOld, 'kernel.cu'));
  await assert.rejects(() => access(join(wtOld, 'model.ckpt')));
  await assert.rejects(() => access(join(wtOld, 'build')));

  // 3c) Stale .git/index.lock recovery & Git infrastructure error classification.
  assert.equal(extractGitLockPath("fatal: Unable to create '/tmp/r/.git/index.lock': File exists."), '/tmp/r/.git/index.lock');
  assert.equal(isGitInfraError('fatal: cannot lock ref: Read-only file system'), true);
  assert.equal(isGitInfraError('error: object file .git/objects/aa/bb is empty'), true);
  assert.equal(isGitInfraError('CONFLICT (content): Merge conflict in foo.py'), false);

  const repoDir = await mkdtemp(join(tmpdir(), 'mi-gitlock-'));
  t.after(async () => rm(repoDir, { recursive: true, force: true }));
  await mkdir(join(repoDir, '.git'), { recursive: true });
  const lockFile = join(repoDir, '.git', 'index.lock');
  await writeFile(lockFile, '');
  const nowMs = Date.now();
  // Fresh lock -> refused.
  assert.equal((await reclaimStaleGitLock({ lockPath: lockFile, repoOrWorktreePath: repoDir, staleMs: 120_000, now: nowMs, hasLiveGitProcess: async () => false })).reason, 'lock_not_stale');
  // Make lock stale (5 min old).
  const oldDate = new Date(nowMs - 300_000);
  await utimes(lockFile, oldDate, oldDate);
  // Live git process -> refused.
  assert.equal((await reclaimStaleGitLock({ lockPath: lockFile, repoOrWorktreePath: repoDir, staleMs: 120_000, now: nowMs, hasLiveGitProcess: async () => true })).reason, 'live_git_process');
  // Outside .git -> refused.
  const outsideLock = join(repoDir, 'index.lock');
  await writeFile(outsideLock, '');
  await utimes(outsideLock, oldDate, oldDate);
  assert.equal((await reclaimStaleGitLock({ lockPath: outsideLock, repoOrWorktreePath: repoDir, staleMs: 120_000, now: nowMs, hasLiveGitProcess: async () => false })).reason, 'outside_git_dir');
  // Symlink lock -> refused.
  const symLock = join(repoDir, '.git', 'HEAD.lock');
  await symlink(outsideLock, symLock);
  assert.equal((await reclaimStaleGitLock({ lockPath: symLock, repoOrWorktreePath: repoDir, staleMs: 120_000, now: nowMs, hasLiveGitProcess: async () => false })).reason, 'not_regular_file');
  // Genuine stale regular .git/index.lock with no live git process -> reclaimed (both absolute & relative lockPath)!
  const okReclaim = await reclaimStaleGitLock({ lockPath: lockFile, repoOrWorktreePath: repoDir, staleMs: 120_000, now: nowMs, hasLiveGitProcess: async () => false });
  assert.equal(okReclaim.reclaimed, true);
  await assert.rejects(() => access(lockFile));
  await writeFile(lockFile, '');
  await utimes(lockFile, oldDate, oldDate);
  const okRel = await reclaimStaleGitLock({ lockPath: '.git/index.lock', repoOrWorktreePath: repoDir, staleMs: 120_000, now: nowMs, hasLiveGitProcess: async () => false });
  assert.equal(okRel.reclaimed, true);
  await assert.rejects(() => access(lockFile));
});

test('S4: livelock detector catches repetitive fake-alive loops, resets on WIP commit progress, and avoids false positives on diverse work', () => {
  const start = 1_800_000_000_000;
  const detector = createLivelockDetector({ windowMs: 10 * 60_000, minEvents: 12 });

  // Spinning progress bar / identical failing retry across 11 minutes -> livelocked!
  for (let i = 0; i < 14; i += 1) {
    detector.observe({ type: 'tool/result', data: { name: 'bash', output: `Epoch 1 step ${100 + i} loss=nan retrying...` } }, start + i * 50_000);
  }
  const hit = detector.check(start + 13 * 50_000);
  assert.equal(hit.livelocked, true);
  assert.equal(hit.unique, 1);
  assert.equal(hit.ratio, 1);

  // Real WIP commit resets detector cleanly.
  detector.markProgress(start + 14 * 50_000);
  assert.equal(detector.check(start + 14 * 50_000).livelocked, false);

  // Diverse legitimate engineering steps over 12 minutes -> NOT livelocked!
  const diverse = [
    { type: 'tool/call', data: { name: 'read', command: 'read kernel.cu' } },
    { type: 'tool/call', data: { name: 'edit', command: 'edit tile_m in kernel.cu' } },
    { type: 'tool/call', data: { name: 'bash', command: 'hipcc -O3 kernel.cu -o bench' } },
    { type: 'tool/result', data: { name: 'bash', output: 'compile ok 0 warnings' } },
    { type: 'tool/call', data: { name: 'bash', command: './bench --verify' } },
    { type: 'tool/result', data: { name: 'bash', output: 'verify max_err=1e-5 PASS' } },
    { type: 'tool/call', data: { name: 'bash', command: 'rocprof --stats ./bench' } },
    { type: 'tool/result', data: { name: 'bash', output: 'LDS bank conflict 12%, VGPR 96' } },
    { type: 'tool/call', data: { name: 'edit', command: 'pad shared memory stride' } },
    { type: 'tool/call', data: { name: 'bash', command: 'hipcc -O3 -ffast-math kernel.cu' } },
    { type: 'tool/call', data: { name: 'bash', command: './bench --shapes all' } },
    { type: 'tool/result', data: { name: 'bash', output: 'all shapes latency improved to 4.8ms' } },
    { type: 'assistant/message', data: { text: 'Benchmark improved, drafting report.' } },
  ];
  const t0 = start + 20 * 60_000;
  for (let i = 0; i < diverse.length; i += 1) {
    detector.observe(diverse[i], t0 + i * 60_000);
  }
  assert.equal(detector.check(t0 + diverse.length * 60_000).livelocked, false);

  // Framing events (step/start, step/end, reasoning/message) & multi-file read/edit args without `command`
  // must NEVER cause false-positive livelock kills.
  const framingDetector = createLivelockDetector({ windowMs: 10 * 60_000, minEvents: 12 });
  const tFrame = start + 40 * 60_000;
  for (let i = 0; i < 20; i += 1) {
    framingDetector.observe({ type: 'step/start', data: {} }, tFrame + i * 40_000);
    framingDetector.observe({ type: 'tool/call', data: { name: 'read', args: { path: `src/file_${String.fromCharCode(97 + (i % 10))}.py` } } }, tFrame + i * 40_000 + 1000);
    framingDetector.observe({ type: 'step/end', data: {} }, tFrame + i * 40_000 + 2000);
  }
  assert.equal(framingDetector.check(tFrame + 20 * 40_000).livelocked, false);

  // windowMs: 0 disables detection completely.
  const disabled = createLivelockDetector({ windowMs: 0 });
  for (let i = 0; i < 20; i += 1) disabled.observe({ type: 'tool/result', data: { output: 'same' } }, start + i * 60_000);
  assert.equal(disabled.check(start + 20 * 60_000).livelocked, false);
});
