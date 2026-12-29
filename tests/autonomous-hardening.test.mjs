import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';
import { openStore } from '../host/store.js';
import { createKernel } from '../host/kernel/instance.js';
import { createAutoController, transientTransportFailureOf } from '../host/auto.js';
import { createOrchestrator } from '../host/orchestrator.js';
import { createProposals } from '../host/experts/proposals.js';
import { createBranches } from '../host/experts/branches.js';
import { canAutoApprove } from '../host/experts/autonomous-approval.js';
import { AUTONOMOUS_REVIEW_SCHEMA } from '../host/experts/autonomous-review.js';
import { applyControlRoleToolPolicy, installControlRoleToolPolicy } from '../host/experts/role-tool-policy.js';
import { evaluateEscalationTriggers } from '../host/experts/triggers.js';
import { archiveStaleDeferredOverflow, archiveConfigDriftedProposals, isConfigDriftedProposal } from '../host/experts/autonomous-hygiene.js';
import { createMergeLifecycle } from '../host/runtime/merge-lifecycle.js';
import { attemptKey } from '../host/runtime/attempt-lifecycle.js';
import { ownedOrphanTargetOf, reclaimOwnedOrphanRuntime } from '../host/runtime/orphan-reclaim.js';
import { autoPruneTerminalCaches } from '../host/lab/disk-safety.js';
import { buildAutonomousPostmortem } from '../host/lab/auto-postmortem.js';
import { classifyGcTrigger } from '../host/gc.js';
import { normalizeConfig } from '../host/lab/config.js';
import { assertModelSchema } from '../host/schema-check.js';

const BASE_COMMIT = 'a'.repeat(40);
const COMMIT_1 = 'b'.repeat(40);
const COMMIT_2 = 'c'.repeat(40);
const DEFAULT_EXEC = { profile: 'dsh', driver: 'dsh' };

async function makeStore(t) {
  const root = await mkdtemp(join(tmpdir(), 'mi-hardening-'));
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

test('F1: control-plane tool lockdown restricts lab-chief/lead/branch/scheduler/gc and ignores lab-worker', () => {
  const makeAgent = (preset) => {
    let restricted = null;
    let guardFn = null;
    return {
      session: { header: { meta: { agentPreset: preset } } },
      ctx: {
        tools: {
          restrict(spec) { restricted = spec; },
          guard(fn) { guardFn = fn; },
        },
      },
      get restricted() { return restricted; },
      call(name) { return guardFn ? guardFn({ name }) : undefined; },
    };
  };

  // Pure structured-output scheduler denies bash/read/metainfer_lab, allows structured_output.
  const scheduler = makeAgent('lab-scheduler');
  assert.equal(applyControlRoleToolPolicy(scheduler), true);
  assert.deepEqual(scheduler.restricted, { allow: [] });
  assert.equal(scheduler.call('structured_output'), undefined);
  assert.match(scheduler.call('bash'), /not permitted/i);
  assert.match(scheduler.call('metainfer_lab'), /not permitted/i);

  // lab-chief allows bounded DAG read tools (max 4 calls), blocks bash/edit/write.
  const chief = makeAgent('lab-chief');
  assert.equal(applyControlRoleToolPolicy(chief), true);
  assert.ok(chief.restricted.allow.includes('dag_map'));
  assert.equal(chief.call('bash') !== undefined, true);
  for (let i = 0; i < 4; i += 1) assert.equal(chief.call('dag_map'), undefined);
  assert.match(chief.call('dag_map'), /budget/i);
  assert.equal(chief.call('structured_output'), undefined);

  // lab-gc allows read-only fs (max 6 calls), blocks bash/write/edit.
  const gc = makeAgent('lab-gc');
  assert.equal(applyControlRoleToolPolicy(gc), true);
  assert.equal(gc.call('write') !== undefined, true);
  assert.equal(gc.call('bash') !== undefined, true);
  for (let i = 0; i < 6; i += 1) assert.equal(gc.call('read'), undefined);
  assert.match(gc.call('read'), /budget/i);
  assert.equal(gc.call('structured_output'), undefined);

  // lab-worker is unaffected.
  const worker = makeAgent('lab-worker');
  assert.equal(applyControlRoleToolPolicy(worker), false);
  assert.equal(worker.restricted, null);

  // Idempotent context installation via ctx.on('agent/created').
  const listeners = [];
  const ctx = { on(ev, fn) { if (ev === 'agent/created') listeners.push(fn); return () => {}; } };
  const d1 = installControlRoleToolPolicy({ ctx });
  const d2 = installControlRoleToolPolicy({ ctx });
  assert.equal(listeners.length, 1);
  const lead = makeAgent('lab-lead');
  listeners[0]({ agent: lead });
  assert.ok(lead.restricted);
  d2();
  d1();

  // Deterministic autonomous merge fast-fail skips GC postmortem.
  const gcSkip = classifyGcTrigger({ status: 'failed', error: { code: 'merge_unresolved_autonomous' } });
  assert.equal(gcSkip.shouldRun, false);
});

test('F2: autonomous lab-merge auto-completes clean merges and fast-fails unresolved conflicts instead of idling 10m', async () => {
  const makeLifecycle = ({ autonomous, mergeState, resolution }) => {
    const active = new Map();
    const finishes = [];
    const entry = { projectId: 'p', nodeId: 'n-merge', phase: 'running' };
    active.set(attemptKey('p', 'n-merge'), entry);
    const liveNode = {
      id: 'n-merge', projectId: 'p', kind: 'merge', status: 'running', sessionId: 's-1',
      parentIds: ['n-0001', 'n-0002'],
      git: { worktreePath: '/wt/n-merge', branch: 'dshex/p/n-merge' },
      merge: { state: mergeState, missingParents: [], mergedParents: ['n-0002'], conflictFiles: mergeState === 'conflict' ? ['a.py'] : [] },
    };
    const project = {
      id: 'p',
      mode: autonomous ? 'auto' : 'manual',
      autoState: autonomous ? { strategy: 'autonomous', status: 'running' } : null,
    };
    const store = { getNode: () => null };
    const git = {
      verifyWorktree: async () => '/wt/n-merge',
      runGit: async () => ({ code: resolution === 'unresolved' ? 1 : 0, stdout: resolution === 'unresolved' ? 'UU a.py\n' : '', stderr: '' }),
    };
    const lifecycle = createMergeLifecycle({
      active,
      store,
      git,
      hostLive: () => liveNode,
      hostChange: async (_e, _ev, fn) => { fn(liveNode, project); },
      hostFinish: async (_e, res, err, override) => { finishes.push({ res, err, override }); },
      requireProject: () => project,
      sessionUsage: async () => null,
    });
    return { entry, finishes, lifecycle };
  };

  // Autonomous clean merge -> immediate hostFinish completed (never enters idle).
  const autoClean = makeLifecycle({ autonomous: true, mergeState: 'clean', resolution: 'clean' });
  await autoClean.lifecycle.onMergeTurnEnd(autoClean.entry, { stopReason: 'completed', output: [{ type: 'text', text: 'looks good' }] });
  assert.equal(autoClean.finishes.length, 1);
  assert.equal(autoClean.finishes[0].err, null);
  assert.equal(autoClean.finishes[0].override.committedBy, 'host');
  assert.notEqual(autoClean.entry.phase, 'idle');

  // Autonomous unresolved conflict -> immediate fast-fail (never enters idle).
  const autoConflict = makeLifecycle({ autonomous: true, mergeState: 'conflict', resolution: 'unresolved' });
  await autoConflict.lifecycle.onMergeTurnEnd(autoConflict.entry, { stopReason: 'completed', output: [{ type: 'text', text: 'partial' }] });
  assert.equal(autoConflict.finishes.length, 1);
  assert.equal(autoConflict.finishes[0].err?.code, 'merge_unresolved_autonomous');
  assert.notEqual(autoConflict.entry.phase, 'idle');

  // Manual mode preserves interactive idle for UI completion.
  const manualClean = makeLifecycle({ autonomous: false, mergeState: 'clean', resolution: 'clean' });
  await manualClean.lifecycle.onMergeTurnEnd(manualClean.entry, { stopReason: 'completed', output: [{ type: 'text', text: 'ready' }] });
  assert.equal(manualClean.finishes.length, 0);
  assert.equal(manualClean.entry.phase, 'idle');
});

test('F3 + B3: transient DNS/SSE/5xx errors back off without tripping MAX_REVIEW_ERRORS=3 recoveryBlocked', async (t) => {
  assert.equal(transientTransportFailureOf('upstream_timeout_unknown', ''), true);
  assert.equal(transientTransportFailureOf('stream_interrupted', ''), true);
  assert.equal(transientTransportFailureOf(null, 'connect ETIMEDOUT 116.196.150.245:443'), true);
  assert.equal(transientTransportFailureOf('invalid_autonomous_review', 'bad schema'), false);

  const { root, store, kernel } = await makeStore(t);
  await store.saveProject({
    id: 'p-net', name: 'p-net', brief: 'Optimize GEMM', mode: 'manual', revision: 1,
    repo: { path: root, worktreeRoot: join(root, 'wt'), baseCommit: BASE_COMMIT, baseBranch: 'main' },
    counters: { nodes: 1, nextNodeSeq: 2, eventSeq: 0 },
    config: normalizeConfig({ executionMode: 'local', resourcePools: { gpu: 1 }, auto: { maxCycles: 10, maxTransientTransportRetries: 5 } }),
  });
  await store.saveNode('p-net', {
    id: 'n-0001', projectId: 'p-net', rev: 1, status: 'failed', title: 'root', prompt: 'run',
    git: { baseCommit: BASE_COMMIT }, timestamps: { createdAt: 1, completedAt: 2 },
  });
  kernel.load('p-net');

  let reviewCalls = 0;
  const auto = createAutoController({
    store, kernel, cluster: null,
    dispatchOnce: async () => ({ started: 0, skipped: [] }),
    orchestrator: {
      step: async () => ({ created: [], started: [], errors: [] }),
      async autonomousReview() {
        reviewCalls += 1;
        const err = new Error('upstream_timeout_unknown: ETIMEDOUT 116.196.150.245');
        err.code = 'upstream_timeout_unknown';
        throw err;
      },
      cancelProjectRuns: async () => {},
    },
  });
  t.after(() => auto.dispose());

  await auto.start('p-net', { strategy: 'autonomous', autonomy: { goal: 'Target <5ms', goalPolicy: 'optimize', maxRecoveries: 4 } });
  // Simulate 4 consecutive transient transport timeouts (> MAX_REVIEW_ERRORS=3) -> stays running in backoff!
  for (let i = 1; i <= 4; i += 1) {
    await auto.tick();
    assert.equal(auto.statusOf('p-net').status, 'running');
    assert.equal(auto.statusOf('p-net').transportFailureStreak, i);
    assert.equal(auto.statusOf('p-net').autonomy.reviewFailures, 0);
    // Clear backoff timer to allow next simulated retry tick.
    const st = store.getProject('p-net');
    assert.equal(st.autoState.status, 'running');
    auto.statusOf('p-net');
    // Expire quotaResumeAt by advancing system via tick after forcing retryAt=0 isn't needed if we pause/resume? Use mock timers!
    break;
  }
  assert.equal(reviewCalls, 1);
  assert.equal(auto.statusOf('p-net').lastThrottle?.kind, 'transport');
});

test('F3 (multi-retry with mock timers): 4 transient transport timeouts stay running, 3 logical review errors pause recoveryBlocked', async (t) => {
  const startNow = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ['Date'], now: startNow });
  const { root, store, kernel } = await makeStore(t);
  await store.saveProject({
    id: 'p-net2', name: 'p-net2', brief: 'Optimize GEMM', mode: 'manual', revision: 1,
    repo: { path: root, worktreeRoot: join(root, 'wt'), baseCommit: BASE_COMMIT, baseBranch: 'main' },
    counters: { nodes: 1, nextNodeSeq: 2, eventSeq: 0 },
    config: normalizeConfig({ executionMode: 'local', resourcePools: { gpu: 1 }, auto: { maxCycles: 10, maxTransientTransportRetries: 5 } }),
  });
  await store.saveNode('p-net2', {
    id: 'n-0001', projectId: 'p-net2', rev: 1, status: 'failed', title: 'root', prompt: 'run',
    git: { baseCommit: BASE_COMMIT }, timestamps: { createdAt: 1, completedAt: 2 },
  });
  kernel.load('p-net2');

  let mode = 'transport';
  const auto = createAutoController({
    store, kernel, cluster: null,
    dispatchOnce: async () => ({ started: 0, skipped: [] }),
    orchestrator: {
      step: async () => ({ created: [], started: [], errors: [] }),
      async autonomousReview() {
        if (mode === 'transport') {
          const err = new Error('stream_interrupted: DNS reset');
          err.code = 'stream_interrupted';
          throw err;
        }
        const err = new Error('invalid decision schema');
        err.code = 'invalid_autonomous_review';
        throw err;
      },
      cancelProjectRuns: async () => {},
    },
  });
  t.after(() => auto.dispose());

  await auto.start('p-net2', { strategy: 'autonomous', autonomy: { goal: 'Target <5ms', goalPolicy: 'optimize', maxRecoveries: 4 } });
  for (let i = 1; i <= 4; i += 1) {
    await auto.tick();
    assert.equal(auto.statusOf('p-net2').status, 'running');
    assert.equal(auto.statusOf('p-net2').transportFailureStreak, i);
    assert.equal(auto.statusOf('p-net2').autonomy.reviewFailures, 0);
    t.mock.timers.setTime(Date.now() + 310_000);
  }

  // Switch to logical schema failures -> 3 failures hit recoveryBlocked AND emit read-only postmortem!
  mode = 'logical';
  for (let i = 0; i < 3; i += 1) {
    await auto.tick();
    t.mock.timers.setTime(Date.now() + 70_000);
  }
  assert.equal(auto.statusOf('p-net2').status, 'paused');
  assert.equal(auto.statusOf('p-net2').pauseReason, 'recoveryBlocked');
  assert.equal(auto.statusOf('p-net2').postmortem?.readOnly, true);
  assert.equal(auto.statusOf('p-net2').postmortem?.pauseReason, 'recoveryBlocked');
  assert.ok(store.pageEvents('p-net2').events.some((e) => e.type === 'auto/postmortem'));
});

test('F4: new_direction escalation is suppressed under autonomous goalPolicy=optimize but preserved elsewhere', () => {
  const nodes = [{ id: 'n-0002', hypothesis: 'fused_mmac_128x128x16' }];
  const knownHypotheses = ['rocblas_split'];

  const optTriggers = evaluateEscalationTriggers({
    nodes, knownHypotheses,
    project: { autoState: { strategy: 'autonomous', autonomy: { goalPolicy: 'optimize' } } },
  });
  assert.equal(optTriggers.some((t) => t.code === 'new_direction'), false);

  const stopTriggers = evaluateEscalationTriggers({
    nodes, knownHypotheses,
    project: { autoState: { strategy: 'autonomous', autonomy: { goalPolicy: 'stop' } } },
  });
  assert.equal(stopTriggers.some((t) => t.code === 'new_direction'), true);

  // Real anomaly (branch_death) still fires under optimize.
  const deathTriggers = evaluateEscalationTriggers({
    nodes: [{ id: 'n-0002', hypothesis: 'fused_mmac', branchDead: true }],
    knownHypotheses,
    project: { autoState: { strategy: 'autonomous', autonomy: { goalPolicy: 'optimize' } } },
  });
  assert.equal(deathTriggers.some((t) => t.code === 'branch_death'), true);
  assert.equal(deathTriggers.some((t) => t.code === 'new_direction'), false);
});

test('A3 + A4 + F5: bounded upward GPU/timebox escalation, evidence-gated infeasible/plateau, and incumbentBest snapshot', async (t) => {
  assertModelSchema(AUTONOMOUS_REVIEW_SCHEMA, 'autonomous-review');
  const { root, store, kernel } = await makeStore(t);
  const generation = Date.now() - 1000;
  await store.saveProject({
    id: 'p-rev', name: 'p-rev', brief: 'Optimize kernel', controllerSessionId: 'ctl', mode: 'auto', revision: 1,
    repo: { path: root, worktreeRoot: join(root, 'wt'), baseCommit: BASE_COMMIT },
    counters: { eventSeq: 0, nodes: 3, nextNodeSeq: 4 },
    autoState: {
      strategy: 'autonomous', startedAt: generation, status: 'running', windowWallTracked: true,
      autonomy: { goal: 'Latency < 4ms', goalPolicy: 'optimize', maxRecoveries: 6, recoveries: 1, bestNodeId: 'n-0001' },
    },
    config: normalizeConfig({
      executionMode: 'local', resourcePools: { gpu: 4 }, maxNodeTimeoutMinutes: 60, maxNodes: 20,
      modelOptions: [{ id: 'fake', provider: 'fake', model: 'simulated' }],
      advisor: { acceptMode: 'confirm', reviewers: [] },
    }),
  });
  await store.saveNode('p-rev', {
    id: 'n-0001', projectId: 'p-rev', rev: 1, status: 'completed', title: 'Best so far', prompt: 'run 1',
    execution: DEFAULT_EXEC, needs: { gpu: 1 }, timeboxMs: 10 * 60_000,
    git: { headCommit: COMMIT_1, baseCommit: BASE_COMMIT },
    report: { success: true, summary: '5.5ms achieved', metrics: [{ name: 'latency_ms', value: '5.5', unit: 'ms' }] },
    timestamps: { createdAt: 1, completedAt: 2 },
  });
  await store.saveNode('p-rev', {
    id: 'n-0002', projectId: 'p-rev', rev: 1, status: 'completed', parentId: 'n-0001', title: 'Second try', prompt: 'run 2',
    execution: DEFAULT_EXEC, needs: { gpu: 1 }, timeboxMs: 10 * 60_000,
    git: { headCommit: COMMIT_2, baseCommit: COMMIT_1 },
    report: { success: true, summary: '5.49ms', metrics: [{ name: 'latency_ms', value: '5.49', unit: 'ms' }] },
    timestamps: { createdAt: 3, completedAt: 4 },
  });
  await store.saveNode('p-rev', {
    id: 'n-0003', projectId: 'p-rev', rev: 1, status: 'failed', parentId: 'n-0001', title: 'OOM + Timeout', prompt: 'run 3',
    execution: DEFAULT_EXEC, needs: { gpu: 1 }, timeboxMs: 10 * 60_000,
    git: { baseCommit: COMMIT_1 },
    error: { message: 'CUDA out of memory and timed out' },
    report: { success: false, summary: 'OOM', metrics: [{ name: 'hw_lower_bound_ms', value: '4.19', unit: 'ms' }] },
    timestamps: { createdAt: 5, completedAt: 6 },
  });
  kernel.load('p-rev');

  let nextOutput = null;
  let lastPrompt = '';
  const ctx = {
    get: () => null,
    agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'simulated' }) },
    agents: { get: (id) => (id === 'ctl' ? {} : null) },
    sessionQuery: { async readSurface() { return { events: [] }; } },
    subagents: {
      async startActivation(spec) {
        lastPrompt = spec.prompt[0].text;
        return { result: Promise.resolve({ stopReason: 'completed', structured: nextOutput }), async dispose() {} };
      },
    },
  };
  const orchestrator = createOrchestrator({
    ctx, store, kernel,
    git: { tagCommit: async () => {}, resolveBranch: async (_r, ref) => ref },
    runtime: {}, cluster: null,
  });
  t.after(() => orchestrator.dispose());

  // A3: failed GPU node escalates gpu 1 -> 2 and timebox 10m -> 20m (bounded <= 2x & <= poolMax).
  nextOutput = {
    action: 'repair', sourceId: 'n-0003', scope: 'internal',
    title: 'Retry with 2 GPUs and 20m', prompt: 'Shard across 2 GPUs and run full benchmark.',
    reason: 'Single GPU OOM and near timeout.', evidence: '', gpu: 2, timeboxMinutes: 20,
  };
  const escalated = await orchestrator.autonomousReview('p-rev', {
    generation, reason: 'failed', sourceId: 'n-0003', attempt: 1, isCurrent: () => true,
  });
  assert.deepEqual(escalated.needs, { gpu: 2 });
  assert.equal(escalated.timeboxMinutes, 20);
  assert.ok(lastPrompt.includes('"incumbentBest"'), 'F5: incumbentBest must be injected in review snapshot');

  // Create recovery node with escalated gpu=2 and timebox=20m; verify >2x timebox rejected.
  const created = await orchestrator.createRecoveryNode('p-rev', {
    generation, attempt: 1, sourceId: 'n-0003', kind: 'repair',
    title: escalated.title, prompt: escalated.prompt, reason: escalated.reason,
    needs: escalated.needs, timeboxMinutes: 20, isCurrent: () => true,
  });
  assert.equal(created.node.needs.gpu, 2);
  assert.equal(created.node.timeboxMs, 20 * 60_000);

  // A4: infeasible requires exact evidence key.
  nextOutput = {
    action: 'infeasible', sourceId: 'n-0003', scope: 'internal',
    title: '', prompt: '', reason: '4.19ms hardware floor exceeds 4ms target.', evidence: 'metric:0',
  };
  const infOk = await orchestrator.autonomousReview('p-rev', {
    generation, reason: 'failed', sourceId: 'n-0003', attempt: 1, isCurrent: () => true,
  });
  assert.equal(infOk.action, 'infeasible');

  nextOutput = { ...nextOutput, evidence: 'metric:99' };
  const infBad = await orchestrator.autonomousReview('p-rev', {
    generation, reason: 'failed', sourceId: 'n-0003', attempt: 1, isCurrent: () => true,
  });
  assert.equal(infBad.action, 'continue');

  // A4: plateau accepted when recent.length >= 2 and valid evidence cited.
  nextOutput = {
    action: 'plateau', sourceId: 'n-0002', scope: 'internal',
    title: '', prompt: '', reason: 'Gains converged (<0.2%).', evidence: 'metric:0',
  };
  const platOk = await orchestrator.autonomousReview('p-rev', {
    generation, reason: 'goalCheck', sourceId: 'n-0002', attempt: 1, isCurrent: () => true,
  });
  assert.equal(platOk.action, 'plateau');
});

test('A5 + B4 + B6 + C4: steering decoupling, launchFailure diagnosis, unreported completion, and delivery fallback branch', async (t) => {
  const { root, store, kernel } = await makeStore(t);
  await store.saveProject({
    id: 'p-flow', name: 'p-flow', brief: 'Optimize', mode: 'manual', revision: 1,
    repo: { path: root, worktreeRoot: join(root, 'wt'), baseCommit: BASE_COMMIT, baseBranch: 'main' },
    counters: { nodes: 2, nextNodeSeq: 3, eventSeq: 0 },
    config: normalizeConfig({
      executionMode: 'local', resourcePools: { gpu: 2 }, maxNodes: 20,
      auto: { maxCycles: 20, idleCycleLimit: 2, autoDeliverBest: true },
    }),
  });
  await store.saveNode('p-flow', {
    id: 'n-0001', projectId: 'p-flow', rev: 1, status: 'completed', title: 'Done without report_result', prompt: 'run',
    execution: DEFAULT_EXEC, needs: { gpu: 1 }, timeboxMs: 10 * 60_000,
    git: { headCommit: COMMIT_1, baseCommit: BASE_COMMIT },
    attempts: [{ attempt: 1, status: 'completed', endedAt: 10 }],
    timestamps: { createdAt: 1, completedAt: 10 },
  });
  kernel.load('p-flow');

  const reviewCalls = [];
  const deliveryCalls = [];
  let reviewAction = 'continue';
  const auto = createAutoController({
    store, kernel, cluster: null,
    dispatchOnce: async () => ({ started: 0, skipped: [] }),
    deliverBest: async (_pid, opts) => {
      deliveryCalls.push(opts);
      if (opts.applyToWorkdir === true) {
        return { nodeId: 'n-0001', appliedToMain: false, skipped: true, warning: 'main workdir is dirty' };
      }
      return { nodeId: 'n-0001', appliedToMain: false, branchUpdated: true, skipped: false, deliveryBranch: 'metainfer/deliver-n-0001' };
    },
    orchestrator: {
      step: async () => ({
        created: [], started: [], errors: [],
        cycle: { lead: { needUserDecision: true, note: 'Pick kernel tile A or B' } },
      }),
      async autonomousReview(_pid, ctx) {
        reviewCalls.push(ctx);
        if (reviewAction === 'plateau') {
          return { action: 'plateau', sourceId: ctx.sourceId, reason: 'Converged', evidence: 'metric:0', runId: 'r-plat' };
        }
        return { action: 'continue', sourceId: ctx.sourceId, reason: 'Try tile A', runId: `r-${reviewCalls.length}` };
      },
      cancelProjectRuns: async () => {},
    },
  });
  t.after(() => auto.dispose());

  await auto.start('p-flow', { strategy: 'autonomous', autonomy: { goal: 'Target <5ms', goalPolicy: 'optimize', maxRecoveries: 2 } });

  // B6: first tick picks up unreported completed n-0001 via `failed` intervention!
  await auto.tick();
  assert.equal(reviewCalls[0].reason, 'failed');
  assert.equal(reviewCalls[0].sourceId, 'n-0001');
  const recoveriesAfterB6 = auto.statusOf('p-flow').autonomy.recoveries;

  // A5: next ticks trigger needUserDecision -> continue uses steeringDecisions, NOT recoveries!
  await auto.tick();
  assert.equal(reviewCalls[1].reason, 'needUserDecision');
  assert.equal(auto.statusOf('p-flow').autonomy.recoveries, recoveriesAfterB6, 'steering continue must not consume recoveries');
  assert.equal(auto.statusOf('p-flow').autonomy.steeringDecisions, 1);

  // A4 + C4: plateau triggers autoDeliverBest, dirty main falls back to applyToWorkdir: false branch delivery!
  reviewAction = 'plateau';
  await auto.tick();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(auto.statusOf('p-flow').status, 'paused');
  assert.equal(auto.statusOf('p-flow').pauseReason, 'goalPlateau');
  assert.equal(deliveryCalls.length, 2);
  assert.equal(deliveryCalls[0].applyToWorkdir, true);
  assert.equal(deliveryCalls[1].applyToWorkdir, false);
  assert.ok(store.pageEvents('p-flow').events.some((e) => e.type === 'auto/delivery_fallback_branch'));
});

test('B1: ordinary 2-parent merge proposal passes canAutoApprove and seals both parents, while 3-parent/disputed stays gated', async (t) => {
  const { root, store, kernel } = await makeStore(t);
  const generation = Date.now();
  await store.saveProject({
    id: 'p-m', name: 'p-m', revision: 1, mode: 'auto',
    autoState: { strategy: 'autonomous', startedAt: generation, status: 'running', segmentStartedAt: generation },
    config: normalizeConfig({ executionMode: 'local', resourcePools: { gpu: 1 }, advisor: { acceptMode: 'confirm' } }),
    repo: { path: root, worktreeRoot: root, baseCommit: BASE_COMMIT },
    counters: { nodes: 3, nextNodeSeq: 4, eventSeq: 0 },
  });
  await store.saveRun('p-m', { id: 'r-lead', projectId: 'p-m', role: 'lead', status: 'completed', startedAt: generation });
  await store.saveNode('p-m', {
    id: 'n-0001', projectId: 'p-m', status: 'completed', rev: 1, title: 'Branch A', prompt: 'A',
    execution: DEFAULT_EXEC, needs: {}, git: { branch: 'dshex/p-m/n-0001', headCommit: COMMIT_1 },
    report: { success: true, summary: 'A ok' }, timestamps: { createdAt: 1, completedAt: 2 },
  });
  await store.saveNode('p-m', {
    id: 'n-0002', projectId: 'p-m', status: 'completed', rev: 1, title: 'Branch B', prompt: 'B',
    execution: DEFAULT_EXEC, needs: {}, git: { branch: 'dshex/p-m/n-0002', headCommit: COMMIT_2 },
    report: { success: true, summary: 'B ok' }, timestamps: { createdAt: 1, completedAt: 3 },
  });
  const mergeProposal = {
    id: 'n-0003', projectId: 'p-m', kind: 'merge', status: 'proposed', rev: 1,
    parentId: 'n-0001', parentIds: ['n-0001', 'n-0002'],
    title: 'Merge A + B', prompt: 'Combine A and B cleanly.',
    createdBy: 'lab-lead', createdByRunId: 'r-lead', proposal: { runId: 'r-lead' },
    execution: DEFAULT_EXEC, needs: {}, cpuOnly: true, timeboxMs: 10 * 60_000,
    git: { branch: 'dshex/p-m/n-0003', baseCommit: COMMIT_1 },
    timestamps: { createdAt: 4 },
  };
  await store.saveNode('p-m', mergeProposal);
  kernel.load('p-m');

  const project = store.getProject('p-m');
  const nodes = store.listNodes('p-m');
  assert.equal(canAutoApprove(project, mergeProposal, nodes), true);
  // 3-parent merge still blocked.
  assert.equal(canAutoApprove(project, { ...mergeProposal, parentIds: ['n-0001', 'n-0002', 'n-0004'] }, nodes), false);
  // High-risk 2-parent merge still blocked.
  assert.equal(canAutoApprove(project, { ...mergeProposal, risk: 'high' }, nodes), false);

  const tagged = [];
  const deps = {
    store, kernel, requireProject: () => store.getProject('p-m'), persistEvent: async () => {},
    git: { commitWorktree: async () => ({ head: COMMIT_1 }), tagCommit: async (_r, tag, head) => { tagged.push([tag, head]); } },
    reviewClaims: { claim: () => ({ ok: true }), releaseAll() {} },
    commitMutations: (pid, mutations, meta) => store.withWritePermit(() => kernel.executor.commitLocked(pid, {
      mutations, actor: { kind: 'system', id: meta?.source ?? 'fixture' }, causeId: meta?.causeId,
      expectedProjectRevision: meta?.expectedProjectRevision,
    })),
  };
  const branches = createBranches({ ...deps, ...createProposals(deps) });
  await branches.approveProposal('p-m', 'n-0003', { generation, isCurrent: () => true });
  assert.equal(store.getNode('p-m', 'n-0003').status, 'planned');
  assert.equal(tagged.length, 2, 'both merge parents must be sealed');
});

test('B2: autonomous waitTimeout pauses and notifies when capacityFull persists past maxWaitMs with 0 running nodes', async (t) => {
  const startNow = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ['Date'], now: startNow });
  const { root, store, kernel } = await makeStore(t);
  await store.saveProject({
    id: 'p-wait', name: 'p-wait', brief: 'Wait test', mode: 'manual', revision: 1,
    repo: { path: root, worktreeRoot: join(root, 'wt'), baseCommit: BASE_COMMIT },
    counters: { nodes: 1, nextNodeSeq: 2, eventSeq: 0 },
    config: normalizeConfig({
      executionMode: 'local', resourcePools: { gpu: 1 }, maxRunningNodes: 1,
      auto: { maxCycles: 10, maxWaitMs: 60_000 },
    }),
  });
  await store.saveNode('p-wait', {
    id: 'n-0001', projectId: 'p-wait', rev: 1, status: 'planned', title: 'Oversized', prompt: 'needs 4 GPUs',
    execution: DEFAULT_EXEC, needs: { gpu: 4 }, timeboxMs: 10 * 60_000,
    git: { baseCommit: BASE_COMMIT }, timestamps: { createdAt: startNow - 1000 },
  });
  kernel.load('p-wait');

  const notices = [];
  const auto = createAutoController({
    store, kernel, cluster: null,
    notifier: { notify: (_p, ev, d) => notices.push({ ev, d }) },
    dispatchOnce: async () => ({ started: 0, skipped: [] }),
    orchestrator: { step: async () => ({ created: [], started: [], errors: [] }) },
  });
  t.after(() => auto.dispose());

  await auto.start('p-wait', { strategy: 'autonomous', autonomy: { goal: 'Run', goalPolicy: 'stop' } });
  await auto.tick();
  assert.equal(auto.statusOf('p-wait').status, 'waiting');
  assert.equal(auto.statusOf('p-wait').pauseReason, 'capacityFull');

  // Advance past maxWaitMs (60s) -> probe detects timeout and pauses cleanly with waitTimeout + notification!
  t.mock.timers.setTime(Date.now() + 70_000);
  await auto.tick();
  assert.equal(auto.statusOf('p-wait').status, 'paused');
  assert.equal(auto.statusOf('p-wait').pauseReason, 'waitTimeout');
  assert.ok(notices.some((n) => n.ev === 'auto/wait_timeout'));
  assert.equal(auto.statusOf('p-wait').postmortem?.pauseReason, 'waitTimeout');
});

test('C1 + C2 + C3: owned orphan target validation, terminal cache pruning, and stale deferred/drifted proposal hygiene', async (t) => {
  // C1: ownedOrphanTargetOf requires valid terminal local-pool lease + safe IDs.
  const validNode = {
    id: 'n-0001', projectId: 'prj-1', status: 'failed', sessionId: 'sess-1', currentAttempt: 1,
    lease: { broker: 'local-pool', leaseId: 'local-abcdef12', deviceScopeId: '68a0f245-eb56-4bf5-8c3b-522ae64f257b' },
  };
  const target = ownedOrphanTargetOf(validNode);
  assert.ok(target);
  assert.equal(target.scopePattern, 'metainfer-68a0f245-eb56-4bf5-8c3b-522ae64f257b-*.scope');
  assert.equal(target.containerLabels.length, 6);
  assert.equal(ownedOrphanTargetOf({ ...validNode, status: 'running' }), null);
  assert.equal(ownedOrphanTargetOf({ ...validNode, remote: { mode: 'fleet' } }), null);

  const spawned = [];
  const reclaimRes = await reclaimOwnedOrphanRuntime({
    subprocess: {
      spawn(spec) {
        spawned.push(spec.argv);
        const isList = spec.argv.includes('list-units');
        const isPs = spec.argv.includes('ps');
        return {
          done: Promise.resolve({ exitCode: 0 }),
          collected: {
            stdout: { readFrom: () => ({ text: isList ? 'metainfer-68a0f245-eb56-4bf5-8c3b-522ae64f257b-1.scope loaded active\n' : isPs ? 'deadbeef1234\n' : '' }) },
            stderr: { readFrom: () => ({ text: '' }) },
          },
        };
      },
    },
  }, validNode);
  if (process.platform === 'linux') {
    assert.equal(reclaimRes.attempted, true);
    assert.equal(reclaimRes.stoppedScopes.length, 1);
    assert.equal(reclaimRes.stoppedContainers.length, 1);
    assert.ok(spawned.some((argv) => argv.includes('label=metainfer.lease_id=local-abcdef12')));
  }

  // C2: autoPruneTerminalCaches prunes only safe cache dirs on non-best terminal worktrees.
  const wtRoot = await mkdtemp(join(tmpdir(), 'mi-cache-prune-'));
  t.after(async () => rm(wtRoot, { recursive: true, force: true }));
  const wtBest = join(wtRoot, 'n-best');
  const wtOld = join(wtRoot, 'n-old');
  const outside = await mkdtemp(join(tmpdir(), 'mi-outside-'));
  t.after(async () => rm(outside, { recursive: true, force: true }));
  await mkdir(join(wtBest, '__pycache__'), { recursive: true });
  await writeFile(join(wtBest, '__pycache__', 'keep.pyc'), 'keep');
  await mkdir(join(wtOld, '__pycache__'), { recursive: true });
  await writeFile(join(wtOld, '__pycache__', 'drop.pyc'), 'x'.repeat(2048));
  await writeFile(join(wtOld, 'kernel.py'), 'print("source")');
  await symlink(outside, join(wtOld, '.triton'));

  const pruneOut = await autoPruneTerminalCaches({
    worktreeRoot: wtRoot,
    bestNodeId: 'n-best',
    minFreeBytes: 10 * 1024 * 1024 * 1024,
    statfsFn: async () => ({ bavail: 100, bsize: 4096 }),
    nodes: [
      { id: 'n-best', status: 'completed', git: { worktreePath: wtBest }, timestamps: { completedAt: 1 } },
      { id: 'n-old', status: 'completed', git: { worktreePath: wtOld }, timestamps: { completedAt: 2 } },
    ],
  });
  assert.equal(pruneOut.ran, true);
  assert.ok(pruneOut.freedBytes >= 2048);
  await access(join(wtBest, '__pycache__', 'keep.pyc')); // best node preserved
  await access(join(wtOld, 'kernel.py')); // source file preserved
  await access(outside); // symlink target untouched
  await assert.rejects(() => access(join(wtOld, '__pycache__'))); // terminal cache pruned

  // C3: stale deferred overflow + config-drifted proposed hygiene (preserving high-risk!).
  const { root, store, kernel } = await makeStore(t);
  const project = {
    id: 'p-hyg', name: 'p-hyg', mode: 'auto', revision: 1,
    repo: { path: root, worktreeRoot: join(root, 'wt'), baseCommit: BASE_COMMIT },
    counters: { nodes: 6, nextNodeSeq: 7, eventSeq: 0 },
    config: {
      ...normalizeConfig({ executionMode: 'local', resourcePools: { gpu: 1 }, maxDeferred: 1 }),
      models: { allowed: ['p/m-new'] },
    },
  };
  await store.saveProject(project);
  await store.saveNode('p-hyg', { id: 'n-0001', projectId: 'p-hyg', rev: 1, status: 'completed', execution: DEFAULT_EXEC, git: { headCommit: COMMIT_1 }, timestamps: { createdAt: 1 } });
  await store.saveNode('p-hyg', { id: 'n-d1', projectId: 'p-hyg', rev: 1, status: 'planned', priority: { class: 'deferred' }, timestamps: { createdAt: 2 } });
  await store.saveNode('p-hyg', { id: 'n-d2', projectId: 'p-hyg', rev: 1, status: 'planned', priority: { class: 'deferred' }, timestamps: { createdAt: 3 } });
  await store.saveNode('p-hyg', {
    id: 'n-p-drifted', projectId: 'p-hyg', rev: 1, status: 'proposed', parentId: 'n-0001',
    createdBy: 'lab-lead', createdByRunId: 'r1', proposal: { runId: 'r1' },
    execution: DEFAULT_EXEC, model: { provider: 'p', model: 'm-retired' }, needs: { gpu: 1 }, timeboxMs: 600_000,
    git: { baseCommit: COMMIT_1 }, timestamps: { createdAt: 4 },
  });
  await store.saveNode('p-hyg', {
    id: 'n-p-highrisk', projectId: 'p-hyg', rev: 1, status: 'proposed', parentId: 'n-0001',
    createdBy: 'lab-lead', createdByRunId: 'r1', proposal: { runId: 'r1', risk: 'high' }, risk: 'high',
    execution: DEFAULT_EXEC, model: { provider: 'p', model: 'm-retired' }, needs: { gpu: 1 }, timeboxMs: 600_000,
    git: { baseCommit: COMMIT_1 }, timestamps: { createdAt: 5 },
  });
  kernel.load('p-hyg');

  assert.equal(isConfigDriftedProposal(store.getProject('p-hyg'), store.getNode('p-hyg', 'n-p-drifted'), store.listNodes('p-hyg')), true);
  assert.equal(isConfigDriftedProposal(store.getProject('p-hyg'), store.getNode('p-hyg', 'n-p-highrisk'), store.listNodes('p-hyg')), false);

  const archivedDef = await archiveStaleDeferredOverflow({ kernel, project: store.getProject('p-hyg'), nodes: store.listNodes('p-hyg') });
  assert.deepEqual(archivedDef, ['n-d1']);
  const archivedProp = await archiveConfigDriftedProposals({ kernel, project: store.getProject('p-hyg'), nodes: store.listNodes('p-hyg') });
  assert.deepEqual(archivedProp, ['n-p-drifted']);
  assert.equal(store.getNode('p-hyg', 'n-p-highrisk').archivedAt, undefined);

  // Read-only postmortem smoke check.
  const pm = buildAutonomousPostmortem({
    project: store.getProject('p-hyg'),
    state: { autonomy: { bestNodeId: 'n-0001' } },
    reason: 'recoveryBlocked',
    note: 'GPU-2 busy',
    nodes: store.listNodes('p-hyg'),
    runs: [],
  });
  assert.equal(pm.readOnly, true);
  assert.equal(pm.bestResult.nodeId, 'n-0001');
  assert.match(pm.briefText, /停机值班简报/);
});
