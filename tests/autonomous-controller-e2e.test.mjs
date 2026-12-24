import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';
import { openStore } from '../host/store.js';
import { createKernel } from '../host/kernel/instance.js';
import { createAutoController } from '../host/auto.js';
import { createOrchestrator } from '../host/orchestrator.js';
import { createGcRunner } from '../host/gc.js';
import { createProjects } from '../host/lab/projects.js';
import { createNodeActions } from '../host/lab/node-actions.js';
import { createRetryLifecycle } from '../host/runtime/retry-lifecycle.js';
import { normalizeConfig } from '../host/lab/config.js';
import { LabError } from '../host/git-engine.js';
import { isAutoGenerationCurrent, isAutonomousRunCurrent } from '../host/dispatch/project-request.js';
import { assertModelSchemas, MODEL_SCHEMAS } from '../host/model-schemas.js';
import { AUTONOMOUS_REVIEW_SCHEMA } from '../host/experts/autonomous-review.js';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const BASE_COMMIT = 'a'.repeat(40);
const GOOD_COMMIT = 'b'.repeat(40);
const GOOD_COMMIT_2 = 'd'.repeat(40);
const FAIL_COMMIT = 'c'.repeat(40);
const DEFAULT_EXECUTION = { profile: 'dsh', driver: 'dsh' };

async function createEnv(t, {
  projectId = 'p-e2e',
  mode = 'manual',
  brief = 'Reduce GEMM latency below 100us with relative error < 1%',
  autoState = undefined,
  config = {},
  counters = {},
  nodes = [],
  runs = [],
  disputes = [],
  onActivation = null,
  readSurface = null,
  dispatchOnce = null,
  deliverBest = null,
  runtime = null,
  stepOverride = null,
  customOrchestrator = null,
} = {}) {
  const normalizedConfig = normalizeConfig({
    executionMode: 'local',
    maxRunningNodes: 2,
    maxNodes: 20,
    resourcePools: { gpu: 2 },
    routing: { autoRetry: false, maxAttempts: 1 },
    advisor: { acceptMode: 'confirm', reviewers: [] },
    modelOptions: [{ id: 'fake', provider: 'fake', model: 'simulated', pricePerMTokIn: 10 }],
    ...config,
    auto: {
      idleCycleLimit: 2,
      maxCycles: 10,
      maxWallClockMs: 60 * 60_000,
      ...(config.auto ?? {}),
    },
  });
  const root = await mkdtemp(join(tmpdir(), 'mi-auto-e2e-'));
  let store = null;
  let kernel = null;
  let realOrchestrator = null;
  let auto = null;
  t.after(async () => {
    auto?.dispose();
    realOrchestrator?.dispose();
    kernel?.dispose();
    if (store) await store.close();
    await rm(root, { recursive: true, force: true });
  });
  store = await openStore(storeContext(memoryDomain(), {
    kernel: {
      walFile: join(root, 'wal.sqlite'),
      eventStoreRoot: join(root, 'events'),
      eventArchiveRoot: join(root, 'archive'),
      legacyEventsDir: join(root, 'legacy'),
    },
  }));
  kernel = createKernel({ store });
  await store.saveProject({
    id: projectId,
    name: projectId,
    brief,
    mode,
    revision: 1,
    controllerSessionId: 'ctl-e2e',
    repo: { path: root, worktreeRoot: join(root, 'wt'), baseCommit: BASE_COMMIT, baseBranch: 'main' },
    counters: {
      nodes: nodes.length,
      nextNodeSeq: nodes.length + 1,
      eventSeq: 0,
      tokensUsed: 0,
      costUsd: 0,
      ...counters,
    },
    config: normalizedConfig,
    ...(autoState ? { autoState } : {}),
    ...(disputes.length ? { disputes } : {}),
  });
  for (const run of runs) {
    await store.saveRun(projectId, { projectId, ...run });
  }
  for (const [index, node] of nodes.entries()) {
    const id = node.id ?? `n-${String(index + 1).padStart(4, '0')}`;
    await store.saveNode(projectId, {
      id,
      projectId,
      rev: 1,
      title: `Node ${id}`,
      prompt: `Run experiment for ${id} and verify results.`,
      status: 'planned',
      execution: DEFAULT_EXECUTION,
      needs: { gpu: 1 },
      timeboxMs: 10 * 60_000,
      timestamps: { createdAt: Date.now() - 60_000 },
      git: { branch: `dshex/${projectId}/${id}`, worktreePath: join(root, 'wt', id), baseCommit: BASE_COMMIT, headCommit: null },
      ...node,
    });
  }
  kernel.load(projectId);

  const activations = [];
  const ctx = {
    get: () => null,
    agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'simulated' }) },
    agents: { get: (id) => (id === 'ctl-e2e' ? {} : null) },
    sessionQuery: {
      async readSurface(sessionId) {
        if (readSurface) return readSurface(sessionId);
        return { events: [{ type: 'assistant/message', data: { usage: { inputTokens: 15, outputTokens: 5, totalTokens: 20 } } }] };
      },
    },
    subagents: {
      async startActivation(spec) {
        activations.push(spec);
        if (onActivation) return onActivation(spec, activations.length);
        return {
          result: Promise.resolve({ stopReason: 'completed', structured: {} }),
          async dispose() {},
        };
      },
    },
  };

  const git = {
    commitWorktree: async () => ({ head: GOOD_COMMIT }),
    tagCommit: async () => {},
    resolveBranch: async (_repo, ref) => ref,
  };
  realOrchestrator = createOrchestrator({ ctx, store, kernel, git, runtime: {}, cluster: null });
  const orchestrator = customOrchestrator ?? (stepOverride
    ? { ...realOrchestrator, step: stepOverride }
    : realOrchestrator);

  const dispatches = [];
  const effectiveDispatch = dispatchOnce ?? (async (pid, opts) => {
    dispatches.push({ pid, opts });
    return { started: 0, skipped: [] };
  });

  auto = createAutoController({
    store,
    kernel,
    orchestrator,
    runtime,
    deliverBest,
    dispatchOnce: effectiveDispatch,
  });

  const eventsOf = () => store.pageEvents(projectId, { limit: 500 }).events;
  return {
    root,
    projectId,
    store,
    kernel,
    ctx,
    git,
    orchestrator,
    realOrchestrator,
    auto,
    activations,
    dispatches,
    eventsOf,
    status: () => auto.statusOf(projectId),
    project: () => store.getProject(projectId),
  };
}

test('standard auto and manual tiers remain isolated and cross-strategy switch requires stop even when paused', async (t) => {
  let reviewCalls = 0;
  let stepCalls = 0;
  const env = await createEnv(t, {
    config: { auto: { maxCycles: 1, idleCycleLimit: 5 } },
    nodes: [
      {
        id: 'n-0001', status: 'completed', git: { headCommit: GOOD_COMMIT, baseCommit: BASE_COMMIT },
        report: { success: true, summary: 'baseline ok', metrics: [{ name: 'latency', value: '95', unit: 'us' }] },
        timestamps: { createdAt: 1, completedAt: 2 },
      },
    ],
    customOrchestrator: {
      async step() {
        stepCalls += 1;
        return {
          created: [], started: [], errors: [],
          cycle: { lead: { needUserDecision: true, note: 'Choose architecture A or B' } },
        };
      },
      async autonomousReview() { reviewCalls += 1; return { action: 'continue', reason: 'unexpected' }; },
      async approveProposal() { assert.fail('standard auto must never auto-approve proposals'); },
      async createRecoveryNode() { assert.fail('standard auto must never create recovery nodes'); },
      async cancelProjectRuns() {},
    },
  });

  // Manual project stays manual.
  assert.equal(env.status().status, 'off');
  assert.equal(env.status().strategy, 'standard');
  await env.auto.tick();
  assert.equal(stepCalls, 0);

  // Start standard auto: strategy stays standard, direct switch to autonomous is rejected 409.
  const started = await env.auto.start(env.projectId);
  assert.equal(started.strategy, 'standard');
  assert.equal(started.autonomy, null);
  await assert.rejects(
    env.auto.start(env.projectId, { strategy: 'autonomous', autonomy: { goal: 'Target 90us' } }),
    { code: 'auto_strategy_conflict', status: 409 },
  );

  // Tick hits needUserDecision -> standard pauses immediately without autonomousReview.
  await env.auto.tick();
  assert.equal(env.status().status, 'paused');
  assert.equal(env.status().pauseReason, 'needUserDecision');
  assert.equal(reviewCalls, 0);

  // While paused in standard mode, direct switch to autonomous MUST STILL require stop (409).
  await assert.rejects(
    env.auto.start(env.projectId, { strategy: 'autonomous', autonomy: { goal: 'Target 90us' } }),
    { code: 'auto_strategy_conflict', status: 409 },
  );
  // Same-strategy restart from paused standard still works cleanly.
  await env.auto.start(env.projectId);
  assert.equal(env.status().status, 'running');
  assert.equal(env.status().strategy, 'standard');

  // Stop, then start autonomous -> succeeds; direct switch back to standard fails 409 while running AND while paused.
  await env.auto.stop(env.projectId);
  const autoStart = await env.auto.start(env.projectId, {
    strategy: 'autonomous',
    autonomy: { goal: 'Target 90us', goalPolicy: 'optimize', maxRecoveries: 4, extraPhases: 0, resumeOnRestart: false },
  });
  assert.equal(autoStart.strategy, 'autonomous');
  assert.equal(autoStart.autonomy.goal, 'Target 90us');
  assert.equal(autoStart.autonomy.phase, 1);

  const projectOps = createProjects({ store: env.store, requireProject: (id) => env.store.getProject(id) });
  assert.equal((await projectOps.listProjects())[0].autoStrategy, 'autonomous');

  await assert.rejects(
    env.auto.start(env.projectId, { strategy: 'standard' }),
    { code: 'auto_strategy_conflict', status: 409 },
  );

  // Let autonomous pause at maxCycles (1) -> direct switch to standard while paused MUST STILL fail 409!
  await env.auto.tick();
  assert.equal(env.status().status, 'paused');
  assert.equal(env.status().pauseReason, 'maxCycles');
  await assert.rejects(
    env.auto.start(env.projectId, { strategy: 'standard' }),
    { code: 'auto_strategy_conflict', status: 409 },
  );
  await assert.rejects(
    env.auto.start(env.projectId),
    { code: 'auto_strategy_conflict', status: 409 },
  );

  // Explicit resume from paused autonomous works and keeps autonomous tier.
  const resumed = await env.auto.resume(env.projectId);
  assert.equal(resumed.status, 'running');
  assert.equal(resumed.strategy, 'autonomous');

  // Stopping preserves autonomous config for UI prefill, while mode returns to manual.
  const stopped = await env.auto.stop(env.projectId);
  assert.equal(stopped.status, 'off');
  assert.equal(stopped.autonomy.goal, 'Target 90us');
  assert.equal(env.project().mode, 'manual');
  assert.equal((await projectOps.listProjects())[0].autoStrategy, 'standard');
});

test('autonomous mode auto-approves eligible proposals even at maxNodes while isolating risky proposals', async (t) => {
  const startedIds = [];
  const env = await createEnv(t, {
    config: { maxNodes: 3, maxRunningNodes: 2 },
    runs: [{ id: 'run-adv-1', role: 'advisor', status: 'completed' }],
    nodes: [
      {
        id: 'n-0001', status: 'completed',
        git: { headCommit: GOOD_COMMIT, baseCommit: BASE_COMMIT },
        report: { success: true, summary: 'baseline complete', metrics: [{ name: 'latency', value: '120', unit: 'us' }] },
        timestamps: { createdAt: 1, completedAt: 2 },
      },
      {
        id: 'n-0002', status: 'proposed', parentId: 'n-0001',
        createdBy: 'lab-advisor', createdByRunId: 'run-adv-1',
        proposal: { runId: 'run-adv-1', risk: 'high' },
        risk: 'high',
        git: { baseCommit: GOOD_COMMIT, headCommit: null },
      },
      {
        id: 'n-0003', status: 'proposed', parentId: 'n-0001',
        createdBy: 'lab-advisor', createdByRunId: 'run-adv-1',
        proposal: { runId: 'run-adv-1' },
        git: { baseCommit: GOOD_COMMIT, headCommit: null },
      },
    ],
    onActivation: async () => ({
      result: Promise.resolve({
        stopReason: 'completed',
        structured: {
          action: 'continue', sourceId: 'n-0001', scope: 'internal',
          reason: 'Baseline is 120us, goal not met yet.', title: '', prompt: '', evidence: '',
        },
      }),
      async dispose() {},
    }),
    stepOverride: async () => ({ created: [], started: [], errors: [] }),
    dispatchOnce: async (pid, { autoGeneration }) => {
      assert.equal(isAutoGenerationCurrent(env.store.getProject(pid), autoGeneration), true);
      const ready = env.store.listNodes(pid).filter((n) => n.status === 'planned');
      for (const n of ready) {
        startedIds.push(n.id);
        await env.store.saveNode(pid, { ...n, status: 'running' });
      }
      return { started: ready.length, skipped: [] };
    },
  });

  await env.auto.start(env.projectId, {
    strategy: 'autonomous',
    autonomy: { goal: 'Latency < 100us', goalPolicy: 'stop' },
  });
  await env.auto.tick();

  assert.equal(env.store.getNode(env.projectId, 'n-0002').status, 'proposed');
  assert.equal(env.store.getNode(env.projectId, 'n-0003').status, 'running');
  assert.equal(env.store.getNode(env.projectId, 'n-0003').approvedBy?.id, 'autonomous');
  assert.deepEqual(startedIds, ['n-0003']);
  assert.ok(env.eventsOf().some((e) => e.type === 'auto/approval' && e.data?.nodeId === 'n-0003'));
});

test('failed root generates planned recovery node via real orchestrator+kernel and dispatches on next tick, preferring healthy queue first', async (t) => {
  const dispatched = [];
  const env = await createEnv(t, {
    nodes: [
      {
        id: 'n-0001', status: 'failed', parentId: null,
        git: { baseCommit: BASE_COMMIT, headCommit: FAIL_COMMIT },
        error: { code: 'compile_failed', message: 'CUDA kernel register spill' },
        attempts: [{ index: 1, status: 'failed', endedAt: Date.now() - 20_000 }],
        timestamps: { createdAt: Date.now() - 30_000, completedAt: Date.now() - 20_000 },
      },
      {
        id: 'n-0002', status: 'planned', parentId: null,
        title: 'Healthy sibling experiment',
        git: { baseCommit: BASE_COMMIT, headCommit: null },
      },
    ],
    onActivation: async (spec) => {
      assert.equal(spec.agentPreset, 'lab-scheduler');
      assert.equal(spec.outputSchema, AUTONOMOUS_REVIEW_SCHEMA);
      return {
        result: Promise.resolve({
          stopReason: 'completed',
          structured: {
            action: 'repair', sourceId: 'n-0001', scope: 'internal',
            reason: 'Reduce tile size to fix register spill on root compile failure.',
            title: 'Repair register spill via smaller tile',
            prompt: 'Lower BLOCK_M from 128 to 64 in kernel.cu, rebuild, and run accuracy + benchmark.',
            evidence: '',
          },
        }),
        async dispose() {},
      };
    },
    stepOverride: async () => ({ created: [], started: [], errors: [] }),
    dispatchOnce: async (pid, { autoGeneration }) => {
      assert.equal(isAutoGenerationCurrent(env.store.getProject(pid), autoGeneration), true);
      const ready = env.store.listNodes(pid).filter((n) => n.status === 'planned');
      for (const n of ready) {
        dispatched.push(n.id);
        await env.store.saveNode(pid, { ...n, status: 'completed', report: { success: false, summary: 'still failing' } });
      }
      return { started: ready.length, skipped: [] };
    },
  });

  await env.auto.start(env.projectId, {
    strategy: 'autonomous',
    autonomy: { goal: 'Compile and pass GEMM benchmark', goalPolicy: 'stop', maxRecoveries: 3 },
  });
  await env.auto.tick();
  assert.deepEqual(dispatched, ['n-0002']);
  assert.equal(env.activations.length, 0);

  await env.store.saveNode(env.projectId, { ...env.store.getNode(env.projectId, 'n-0002'), archivedAt: Date.now() });
  await env.auto.tick();

  assert.equal(env.activations.length, 1);
  const repairNode = env.store.getNode(env.projectId, 'n-0003');
  assert.ok(repairNode);
  assert.equal(repairNode.status, 'planned');
  assert.equal(repairNode.parentId, null);
  assert.equal(repairNode.git.baseCommit, BASE_COMMIT);
  assert.equal(repairNode.recovery.sourceId, 'n-0001');
  assert.equal(repairNode.recovery.kind, 'repair');
  assert.equal(repairNode.recovery.attempt, 1);
  assert.equal(repairNode.recovery.generation, env.status().startedAt);
  assert.ok(repairNode.createdByRunId);
  assert.equal(env.status().autonomy.recoveries, 1);

  await env.auto.tick();
  assert.deepEqual(dispatched, ['n-0002', 'n-0003']);
  assert.equal(env.activations.length, 1);
});

test('provider rate-limit and quota errors back off cleanly in autonomous interventions, preserve queue drain, and resume on expiry', async (t) => {
  // 1) provider_rate_limited: sets quotaResumeAt, does NOT re-call paid model every tick, drains ready queue, recovers after expiry.
  await t.test('provider_rate_limited short backoff + queue drain + expiry recovery', async (sub) => {
    const startNow = 1_790_000_000_000;
    sub.mock.timers.enable({ apis: ['Date'], now: startNow });
    let reviewCalls = 0;
    let shouldLimit = true;
    const dispatched = [];
    const env = await createEnv(sub, {
      nodes: [
        {
          id: 'n-0001', status: 'completed',
          git: { baseCommit: BASE_COMMIT, headCommit: GOOD_COMMIT },
          report: { success: true, summary: 'done', metrics: [{ name: 'latency', value: '90', unit: 'us' }] },
          timestamps: { createdAt: startNow - 10_000, completedAt: startNow - 5_000 },
        },
        {
          id: 'n-0002', status: 'planned', parentId: 'n-0001',
          git: { baseCommit: GOOD_COMMIT, headCommit: null },
        },
      ],
      customOrchestrator: {
        async step() { assert.fail('step must not spin during rate-limit backoff'); },
        async autonomousReview() {
          reviewCalls += 1;
          if (shouldLimit) throw new LabError('provider_rate_limited', 'HTTP 429 rate limit', 429);
          return { action: 'achieved', sourceId: 'n-0001', evidence: 'metric:0', reason: 'verified after backoff', runId: 'r-ok' };
        },
        async cancelProjectRuns() {},
      },
      dispatchOnce: async (pid) => {
        const ready = env.store.listNodes(pid).filter((n) => n.status === 'planned');
        for (const n of ready) {
          dispatched.push(n.id);
          await env.store.saveNode(pid, { ...n, status: 'running' });
        }
        return { started: ready.length, skipped: [] };
      },
    });

    await env.auto.start(env.projectId, { strategy: 'autonomous', autonomy: { goal: 'Latency < 100us', goalPolicy: 'stop' } });
    // Tick 1 hits rate limit -> backs off 30s and STILL drains n-0002; ticks 2 and 3 make 0 extra review calls.
    await env.auto.tick();
    await env.auto.tick();
    await env.auto.tick();
    assert.equal(reviewCalls, 1);
    assert.equal(env.status().status, 'running');
    assert.ok(env.status().quotaResumeAt > Date.now());
    assert.deepEqual(dispatched, ['n-0002']);
    assert.ok(env.eventsOf().some((e) => e.type === 'auto/recovery_backoff' && e.data?.code === 'provider_rate_limited'));

    // Advance past backoff expiry -> review retries automatically and verifies goal.
    shouldLimit = false;
    sub.mock.timers.setTime(env.status().quotaResumeAt + 1000);
    await env.auto.tick();
    assert.equal(reviewCalls, 2);
    assert.equal(env.status().status, 'paused');
    assert.equal(env.status().pauseReason, 'goalReached');
  });

  // 2) provider_quota_exhausted: pauses immediately with quota_backoff, 0 extra calls until reset, auto-resumes when due.
  await t.test('provider_quota_exhausted pauses quota_backoff and auto-resumes when reset arrives', async (sub) => {
    const startNow = 1_790_000_000_000;
    sub.mock.timers.enable({ apis: ['Date'], now: startNow });
    let reviewCalls = 0;
    let exhausted = true;
    const env = await createEnv(sub, {
      nodes: [
        {
          id: 'n-0001', status: 'completed',
          git: { baseCommit: BASE_COMMIT, headCommit: GOOD_COMMIT },
          report: { success: true, summary: 'done', metrics: [{ name: 'latency', value: '90', unit: 'us' }] },
          timestamps: { createdAt: startNow - 10_000, completedAt: startNow - 5_000 },
        },
      ],
      customOrchestrator: {
        async step() { return { created: [], started: [], errors: [] }; },
        async autonomousReview() {
          reviewCalls += 1;
          if (exhausted) throw new LabError('provider_quota_exhausted', 'Daily quota exhausted', 402);
          return { action: 'achieved', sourceId: 'n-0001', evidence: 'metric:0', reason: 'verified after reset', runId: 'r-ok' };
        },
        async cancelProjectRuns() {},
      },
    });

    await env.auto.start(env.projectId, { strategy: 'autonomous', autonomy: { goal: 'Latency < 100us', goalPolicy: 'stop' } });
    await env.auto.tick();
    await env.auto.tick();
    await env.auto.tick();
    assert.equal(reviewCalls, 1);
    assert.equal(env.status().status, 'paused');
    assert.equal(env.status().pauseReason, 'quota_backoff');
    assert.ok(env.status().resumeAt > Date.now());

    exhausted = false;
    sub.mock.timers.setTime(env.status().resumeAt + 1000);
    await env.auto.tick();
    assert.equal(reviewCalls, 2);
    assert.equal(env.status().status, 'paused');
    assert.equal(env.status().pauseReason, 'goalReached');
  });
});

test('extraPhases advances before needUserDecision intervention and across Host restart without resetting spend/recoveries', async (t) => {
  const reviewReasons = [];
  const env = await createEnv(t, {
    config: { auto: { maxCycles: 1, idleCycleLimit: 5, maxTokens: 500 } },
    nodes: [
      {
        id: 'n-0001', status: 'completed',
        git: { baseCommit: BASE_COMMIT, headCommit: GOOD_COMMIT },
        report: { success: true, summary: 'initial', metrics: [{ name: 'latency', value: '130', unit: 'us' }] },
        timestamps: { createdAt: 1, completedAt: 2 },
      },
    ],
    customOrchestrator: {
      async step() {
        return {
          created: [], started: [], skipped: [], errors: [],
          cycle: { lead: { needUserDecision: true, note: 'choose another algorithm' } },
        };
      },
      async autonomousReview(_pid, ctx) {
        reviewReasons.push(ctx.reason);
        return { action: 'continue', reason: `handled ${ctx.reason}`, runId: `r-${reviewReasons.length}` };
      },
      async cancelProjectRuns() {},
    },
  });

  await env.auto.start(env.projectId, {
    strategy: 'autonomous',
    autonomy: { goal: 'Latency < 100us', goalPolicy: 'stop', maxRecoveries: 4, extraPhases: 2 },
  });
  await env.auto.tick();

  // Phase advanced 1 -> 2 BEFORE needUserDecision intervention ran; NOT paused at maxCycles!
  assert.equal(env.status().status, 'running');
  assert.equal(env.status().autonomy.phase, 2);
  assert.equal(env.status().cycles, 0);
  assert.equal(env.status().cyclesTotal, 1);
  assert.deepEqual(reviewReasons, ['goalCheck', 'needUserDecision']);
  assert.ok(env.eventsOf().some((e) => e.type === 'auto/phase_started' && e.data?.phase === 2));

  // Restart with persisted cycles == maxCycles (1) while phase 2 <= extraPhases (2) -> restores into phase 3 without resetting recoveries!
  const env2 = await createEnv(t, {
    projectId: 'p-restart-phase',
    mode: 'auto',
    config: { auto: { maxCycles: 1, maxTokens: 500 } },
    counters: { tokensUsed: 120 },
    autoState: {
      status: 'running',
      strategy: 'autonomous',
      bootId: 'old-boot',
      startedAt: 1_700_000_000_000,
      cycles: 1,
      cyclesTotal: 2,
      activeWallMs: 30_000,
      windowActiveWallMs: 30_000,
      windowWallTracked: true,
      autonomy: {
        goal: 'Latency < 100us', goalPolicy: 'stop', maxRecoveries: 5, extraPhases: 2,
        resumeOnRestart: true, phase: 2, recoveries: 2, goalReached: false, bestNodeId: null, lastAction: '',
      },
    },
    customOrchestrator: {
      async step() { return { created: ['x'], started: [], errors: [] }; },
      async autonomousReview() { return { action: 'continue', reason: 'ok' }; },
      async cancelProjectRuns() {},
    },
  });
  await env2.auto.tick();
  assert.equal(env2.status().autonomy.phase, 3);
  assert.equal(env2.status().autonomy.recoveries, 2, 'recoveries must NOT reset on restart phase advance');
  assert.equal(env2.project().counters.tokensUsed, 120, 'spend must NOT reset on restart phase advance');
  assert.ok(env2.eventsOf().some((e) => e.type === 'auto/restart_resumed' && e.data?.phaseAdvanced === true));
  assert.ok(env2.eventsOf().some((e) => e.type === 'auto/phase_started' && e.data?.phase === 3 && e.data?.onRestart === true));
});

test('parallel goal checks never miss earlier completion, handle 100+ same-timestamp completions without loop, and avoid historical backfill', async (t) => {
  // 1) Parallel a and b both running at start; both complete between ticks with a 1ms earlier & achieved, b partial.
  await t.test('parallel a & b completions between ticks detect earlier achieving node a', async (sub) => {
    const checked = [];
    let stepCalls = 0;
    const env = await createEnv(sub, {
      nodes: [
        { id: 'a', status: 'running', git: { baseCommit: BASE_COMMIT, headCommit: null } },
        { id: 'b', status: 'running', git: { baseCommit: BASE_COMMIT, headCommit: null } },
      ],
      customOrchestrator: {
        async step() { stepCalls += 1; return { created: [], started: [], errors: [] }; },
        async autonomousReview(_pid, ctx) {
          checked.push(ctx.sourceId);
          if (ctx.sourceId === 'a') {
            return { action: 'achieved', sourceId: 'a', evidence: 'metric:0', reason: 'a achieved target', runId: 'r-a' };
          }
          return { action: 'continue', sourceId: 'b', reason: 'b partial', runId: 'r-b' };
        },
        async cancelProjectRuns() {},
      },
    });
    await env.auto.start(env.projectId, { strategy: 'autonomous', autonomy: { goal: 'Target met', goalPolicy: 'stop' } });
    // Complete both a (t=1000) and b (t=1001) between ticks.
    await env.store.saveNode(env.projectId, {
      ...env.store.getNode(env.projectId, 'a'),
      status: 'completed', git: { baseCommit: BASE_COMMIT, headCommit: GOOD_COMMIT },
      report: { success: true, summary: 'a hit target', metrics: [{ name: 'latency', value: '80', unit: 'us' }] },
      timestamps: { createdAt: 1, completedAt: 1000 },
    });
    await env.store.saveNode(env.projectId, {
      ...env.store.getNode(env.projectId, 'b'),
      status: 'completed', git: { baseCommit: BASE_COMMIT, headCommit: GOOD_COMMIT_2 },
      report: { success: true, summary: 'b partial', metrics: [{ name: 'latency', value: '140', unit: 'us' }] },
      timestamps: { createdAt: 1, completedAt: 1001 },
    });
    for (let i = 0; i < 4; i += 1) await env.auto.tick();
    assert.equal(env.status().status, 'paused');
    assert.equal(env.status().pauseReason, 'goalReached');
    assert.equal(env.status().autonomy.bestNodeId, 'a');
    assert.ok(checked.includes('a'));
    assert.equal(stepCalls, 0);
  });

  // 2) Late out-of-order completion: b finishes first (t=1001) while a is still running, then a finishes with earlier t=1000.
  await t.test('late parallel completion with earlier timestamp is still verified exactly once', async (sub) => {
    const checked = [];
    const env = await createEnv(sub, {
      nodes: [
        { id: 'a', status: 'running', git: { baseCommit: BASE_COMMIT, headCommit: null } },
        { id: 'b', status: 'running', git: { baseCommit: BASE_COMMIT, headCommit: null } },
      ],
      customOrchestrator: {
        async step() { return { created: [], started: [], errors: [] }; },
        async autonomousReview(_pid, ctx) {
          checked.push(ctx.sourceId);
          if (ctx.sourceId === 'a') {
            return { action: 'achieved', sourceId: 'a', evidence: 'metric:0', reason: 'a achieved', runId: 'r-a' };
          }
          return { action: 'continue', sourceId: 'b', reason: 'b partial', runId: 'r-b' };
        },
        async cancelProjectRuns() {},
      },
    });
    await env.auto.start(env.projectId, { strategy: 'autonomous', autonomy: { goal: 'Target met', goalPolicy: 'stop' } });
    // Tick 1: b completes while a is still running.
    await env.store.saveNode(env.projectId, {
      ...env.store.getNode(env.projectId, 'b'),
      status: 'completed', git: { baseCommit: BASE_COMMIT, headCommit: GOOD_COMMIT_2 },
      report: { success: true, summary: 'b partial', metrics: [{ name: 'latency', value: '140', unit: 'us' }] },
      timestamps: { createdAt: 1, completedAt: 1001 },
    });
    await env.auto.tick();
    assert.deepEqual(checked, ['b']);
    assert.equal(env.status().status, 'running');

    // Tick 2: a finishes with earlier synthetic timestamp 1000 -> still checked via lateWatchIds!
    await env.store.saveNode(env.projectId, {
      ...env.store.getNode(env.projectId, 'a'),
      status: 'completed', git: { baseCommit: BASE_COMMIT, headCommit: GOOD_COMMIT },
      report: { success: true, summary: 'a achieved', metrics: [{ name: 'latency', value: '75', unit: 'us' }] },
      timestamps: { createdAt: 1, completedAt: 1000 },
    });
    await env.auto.tick();
    assert.deepEqual(checked, ['b', 'a']);
    assert.equal(env.status().status, 'paused');
    assert.equal(env.status().pauseReason, 'goalReached');
    assert.equal(env.status().autonomy.bestNodeId, 'a');
  });

  // 3) 100 completed success nodes with identical timestamps terminate cleanly in exactly 100 checks (no 64-entry eviction loop!).
  await t.test('100 same-timestamp in-generation completions terminate cleanly with 0 re-checks across restart', async (sub) => {
    const seen = [];
    const env = await createEnv(sub, {
      config: { maxNodes: 200, auto: { maxCycles: 200, idleCycleLimit: 20 } },
      customOrchestrator: {
        async step() { return { created: [], started: [], errors: [] }; },
        async autonomousReview(_pid, ctx) {
          seen.push(ctx.sourceId);
          return { action: 'continue', sourceId: ctx.sourceId, reason: 'keep going', runId: `r-${seen.length}` };
        },
        async cancelProjectRuns() {},
      },
    });
    await env.auto.start(env.projectId, { strategy: 'autonomous', autonomy: { goal: 'Scale test', goalPolicy: 'stop' } });
    // Settle the initial tick triggered by auto.start() on the empty DAG before seeding 100 nodes.
    await env.auto.tick();
    for (let i = 1; i <= 100; i += 1) {
      const id = `n-${String(i).padStart(4, '0')}`;
      await env.store.saveNode(env.projectId, {
        id, projectId: env.projectId, rev: 1, title: id, prompt: 'test', status: 'completed',
        execution: DEFAULT_EXECUTION, needs: { gpu: 1 }, timeboxMs: 60_000,
        git: { baseCommit: BASE_COMMIT, headCommit: GOOD_COMMIT },
        report: { success: true, summary: 'ok', metrics: [{ name: 'latency', value: '150', unit: 'us' }] },
        timestamps: { createdAt: 1000, completedAt: 5000 }, // identical timestamp!
      });
    }
    // Check first 52 (13 ticks * 4), then simulate Host restart and finish remaining 48 + extra idle ticks.
    for (let tIdx = 0; tIdx < 13; tIdx += 1) await env.auto.tick();
    assert.equal(seen.length, 52);

    env.auto.dispose();
    const restarted = createAutoController({
      store: env.store,
      kernel: env.kernel,
      orchestrator: {
        async step() { return { created: [], started: [], errors: [] }; },
        async autonomousReview(_pid, ctx) {
          seen.push(ctx.sourceId);
          return { action: 'continue', sourceId: ctx.sourceId, reason: 'keep going', runId: `r-${seen.length}` };
        },
        async cancelProjectRuns() {},
      },
      dispatchOnce: async () => ({ started: 0, skipped: [] }),
    });
    sub.after(() => restarted.dispose());
    for (let tIdx = 0; tIdx < 20; tIdx += 1) await restarted.tick();
    assert.equal(seen.length, 100, 'each of 100 nodes must be goal-checked exactly once, never looping');
    assert.equal(new Set(seen).size, 100);
  });

  // 4) 150 pre-existing historical completed nodes at start: at most 1 (latest) is checked, zero unbounded historical backfill!
  await t.test('150 pre-existing historical completed nodes do not trigger unbounded startup backfill', async (sub) => {
    const historicalNodes = [];
    for (let i = 1; i <= 150; i += 1) {
      historicalNodes.push({
        id: `n-${String(i).padStart(4, '0')}`, status: 'completed',
        git: { baseCommit: BASE_COMMIT, headCommit: GOOD_COMMIT },
        report: { success: true, summary: 'historical', metrics: [{ name: 'latency', value: '200', unit: 'us' }] },
        timestamps: { createdAt: i, completedAt: i * 10 },
      });
    }
    const checked = [];
    const env = await createEnv(sub, {
      config: { maxNodes: 300, auto: { maxCycles: 10, idleCycleLimit: 10 } },
      nodes: historicalNodes,
      customOrchestrator: {
        async step() { return { created: [], started: [], errors: [] }; },
        async autonomousReview(_pid, ctx) {
          checked.push(ctx.sourceId);
          return { action: 'continue', sourceId: ctx.sourceId, reason: 'not met', runId: `r-${checked.length}` };
        },
        async cancelProjectRuns() {},
      },
    });
    await env.auto.start(env.projectId, { strategy: 'autonomous', autonomy: { goal: 'Latency < 100us', goalPolicy: 'stop' } });
    await env.auto.tick();
    await env.auto.tick();
    assert.deepEqual(checked, ['n-0150']);
  });
});

test('autoDeliverBest binds verified goal nodeId+headCommit+goal under lock and never falls back to heuristic leaf', async (t) => {
  const deliveredCommits = [];
  let projectsOps;
  const fakeGit = {
    async deliverBranchToMain(_repoPath, opts) {
      deliveredCommits.push({ sourceCommit: opts.sourceCommit, deliveryBranchName: opts.deliveryBranchName });
      return {
        sourceCommit: opts.sourceCommit,
        finalCommit: opts.sourceCommit,
        deliveryBranch: opts.deliveryBranchName,
        targetBranch: opts.targetBranch,
        appliedToMain: true,
        branchUpdated: true,
        skipped: false,
      };
    },
  };
  const env = await createEnv(t, {
    config: { auto: { autoDeliverBest: true } },
    nodes: [
      {
        id: 'n-a', status: 'completed',
        git: { baseCommit: BASE_COMMIT, headCommit: GOOD_COMMIT },
        report: { success: true, summary: 'older leaf', metrics: [{ name: 'latency', value: '140', unit: 'us' }] },
        timestamps: { createdAt: 1, completedAt: 100 },
      },
      {
        id: 'n-b', status: 'completed',
        git: { baseCommit: BASE_COMMIT, headCommit: GOOD_COMMIT_2 },
        report: { success: true, summary: 'accepted non-leaf', metrics: [{ name: 'latency', value: '82', unit: 'us' }] },
        timestamps: { createdAt: 2, completedAt: 200 },
      },
      {
        id: 'n-c', status: 'failed', parentId: 'n-b',
        git: { baseCommit: GOOD_COMMIT_2, headCommit: FAIL_COMMIT },
        error: { code: 'failed', message: 'failed child makes n-b a non-leaf' },
        timestamps: { createdAt: 3, completedAt: 250 },
      },
    ],
    deliverBest: (pid, opts) => projectsOps.deliverToMain(pid, opts),
    customOrchestrator: {
      async step() { return { created: [], started: [], errors: [] }; },
      async autonomousReview(_pid, ctx) {
        assert.equal(ctx.sourceId, 'n-b');
        return { action: 'achieved', sourceId: 'n-b', evidence: 'metric:0', reason: 'n-b meets 100us target', runId: 'r-b' };
      },
      async cancelProjectRuns() {},
    },
  });
  projectsOps = createProjects({
    requireProject: (id) => env.store.getProject(id),
    store: env.store,
    git: fakeGit,
    kernel: env.kernel,
  });

  await env.auto.start(env.projectId, { strategy: 'autonomous', autonomy: { goal: 'Latency < 100us', goalPolicy: 'stop' } });
  await env.auto.tick();
  await new Promise((r) => setImmediate(r));

  assert.equal(env.status().status, 'paused');
  assert.equal(env.status().pauseReason, 'goalReached');
  assert.equal(env.status().autonomy.bestNodeId, 'n-b');
  assert.equal(env.status().autonomy.bestHeadCommit, GOOD_COMMIT_2);
  assert.equal(deliveredCommits.length, 1);
  assert.equal(deliveredCommits[0].sourceCommit, GOOD_COMMIT_2, 'must deliver accepted n-b, NOT heuristic leaf n-a');
  assert.equal(env.project().lastDelivery.nodeId, 'n-b');

  // Lock-time re-verification rejects mismatched commit, changed goal, or ineligible node without heuristic fallback!
  await assert.rejects(
    projectsOps.deliverToMain(env.projectId, {
      requireVerifiedGoal: true,
      nodeId: 'n-b',
      expectedHeadCommit: GOOD_COMMIT, // wrong commit
      expectedGoal: 'Latency < 100us',
    }),
    { code: 'deliver_commit_mismatch' },
  );
  await assert.rejects(
    projectsOps.deliverToMain(env.projectId, {
      requireVerifiedGoal: true,
      nodeId: 'n-b',
      expectedHeadCommit: GOOD_COMMIT_2,
      expectedGoal: 'Different goal',
    }),
    { code: 'deliver_goal_mismatch' },
  );
  await assert.rejects(
    projectsOps.deliverToMain(env.projectId, { requireVerifiedGoal: true }),
    { code: 'deliver_unverified_goal' },
  );
  await env.store.saveNode(env.projectId, { ...env.store.getNode(env.projectId, 'n-b'), pendingHighReview: { dueAt: 1 } });
  await assert.rejects(
    projectsOps.deliverToMain(env.projectId, {
      requireVerifiedGoal: true,
      nodeId: 'n-b',
      expectedHeadCommit: GOOD_COMMIT_2,
      expectedGoal: 'Latency < 100us',
    }),
    { code: 'deliver_node_ineligible' },
  );
  assert.equal(deliveredCommits.length, 1, 'rejected deliveries must never fall back to delivering another node');
});

test('pending runtime delayed rate-limit retry prevents duplicate failed recovery until expired or restarted', async (t) => {
  const startNow = 1_790_000_000_000;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: startNow });
  let reviewCalls = 0;
  const startedRetries = [];
  const lifetime = new AbortController();
  let retryLifecycle;
  const env = await createEnv(t, {
    config: { routing: { autoRetry: true, maxAttempts: 2, rateRetryBaseMs: 30_000 } },
    nodes: [
      {
        id: 'n-0001', status: 'failed', parentId: null, currentAttempt: 1, sessionId: 'sess-1',
        git: { baseCommit: BASE_COMMIT, headCommit: FAIL_COMMIT },
        error: { code: 'provider_rate_limited', message: 'HTTP 429 too many requests' },
        attempts: [{ index: 1, status: 'failed', errorCode: 'provider_rate_limited', sessionId: 'sess-1', endedAt: startNow }],
        timestamps: { createdAt: startNow - 10_000, completedAt: startNow },
      },
    ],
    customOrchestrator: {
      async step() { return { created: [], started: [], errors: [] }; },
      async autonomousReview() {
        reviewCalls += 1;
        return {
          action: 'repair', sourceId: 'n-0001', reason: 'repair', title: 'Repair n-0001',
          prompt: 'Repair failed node cleanly with verification.', runId: 'r-1',
        };
      },
      async createRecoveryNode() { assert.fail('must not create duplicate repair while delayed retry is pending'); },
      async cancelProjectRuns() {},
    },
  });

  retryLifecycle = createRetryLifecycle({
    store: env.store,
    kernel: env.kernel,
    requireProject: (pid) => env.store.getProject(pid),
    requireNode: (pid, nid) => env.store.getNode(pid, nid),
    start: async (pid, nid, opts) => {
      startedRetries.push({ pid, nid, opts });
      await env.store.saveNode(pid, { ...env.store.getNode(pid, nid), status: 'running' });
      return { node: env.store.getNode(pid, nid) };
    },
    needsSandbox: () => false,
    lifetime,
  });

  await env.auto.start(env.projectId, { strategy: 'autonomous', autonomy: { goal: 'Finish root', goalPolicy: 'stop' } });
  const gen = env.status().startedAt;
  // Pin attempt autoGeneration to current autonomous generation and trigger hostAutoUpgrade (schedules 48-72s timer).
  const n1 = env.store.getNode(env.projectId, 'n-0001');
  await env.store.saveNode(env.projectId, {
    ...n1,
    attempts: [{ ...n1.attempts[0], autoGeneration: gen }],
  });
  await retryLifecycle.hostAutoUpgrade({
    projectId: env.projectId,
    nodeId: 'n-0001',
    autoGeneration: gen,
    owner: { currentAttempt: 1, sessionId: 'sess-1' },
  }, 'run');

  // At +6s (past the old broken 5s heuristic!), tick MUST defer to pending delayed retry — 0 recovery calls, 0 new nodes!
  t.mock.timers.tick(6_000);
  await env.auto.tick();
  assert.equal(reviewCalls, 0, 'must not trigger duplicate recovery while 48-72s delayed retry is pending');
  assert.equal(env.store.listNodes(env.projectId).length, 1);

  // Advance +90s -> delayed retry fires and restarts original n-0001 cleanly!
  t.mock.timers.tick(90_000);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(startedRetries.length, 1);
  assert.equal(startedRetries[0].nid, 'n-0001');
  assert.equal(env.store.getNode(env.projectId, 'n-0001').status, 'running');
  assert.equal(env.store.listNodes(env.projectId).length, 1);

  // If runtime lifetime is aborted (simulating Host restart dropping timers), recovery is no longer blocked.
  lifetime.abort();
  assert.equal(retryLifecycle.hasPendingAutoRetry(env.projectId, env.store.getNode(env.projectId, 'n-0001'), gen), false);
});

test('autonomous error breaker drains active runnable queue instead of pausing errors while slots open', async (t) => {
  for (const mode of ['error_array', 'thrown_error']) {
    await t.test(mode, async (sub) => {
      let slotsOpen = false;
      let startedCount = 0;
      let stepCalls = 0;
      const env = await createEnv(sub, {
        projectId: `p-err-${mode}`,
        nodes: [{ id: 'n-0001', status: 'planned', git: { baseCommit: BASE_COMMIT, headCommit: null } }],
        customOrchestrator: {
          async step() {
            stepCalls += 1;
            if (mode === 'thrown_error') throw new Error('temporary planner error');
            return { created: [], started: [], errors: ['advisor: temporary problem'] };
          },
          async autonomousReview() { return { action: 'continue', reason: 'ok' }; },
          async cancelProjectRuns() {},
        },
        dispatchOnce: async (pid) => {
          if (!slotsOpen) return { started: 0, skipped: [] };
          const ready = env.store.listNodes(pid).filter((n) => n.status === 'planned');
          for (const n of ready) {
            startedCount += 1;
            await env.store.saveNode(pid, { ...n, status: 'running' });
          }
          return { started: ready.length, skipped: [] };
        },
      });
      await env.auto.start(env.projectId, { strategy: 'autonomous', autonomy: { goal: 'Drain queue', goalPolicy: 'stop' } });
      await env.auto.tick();
      await env.auto.tick();
      await env.auto.tick();
      assert.equal(env.status().status, 'running', 'autonomous mode must NOT pause/errors while runnable queue exists');
      assert.equal(startedCount, 0);

      // Slots open -> next tick drains n-0001 without spinning failing planner!
      slotsOpen = true;
      const stepsBeforeDrain = stepCalls;
      await env.auto.tick();
      assert.equal(startedCount, 1);
      assert.equal(env.store.getNode(env.projectId, 'n-0001').status, 'running');
      assert.equal(stepCalls, stepsBeforeDrain);
    });
  }
});

test('maxNodes=1 keeps autonomous running while final node is active so completion triggers goalCheck', async (t) => {
  let stepCalls = 0;
  let reviewCalls = 0;
  let started = false;
  const env = await createEnv(t, {
    config: { maxNodes: 1, maxRunningNodes: 1 },
    nodes: [{ id: 'n-0001', status: 'planned', git: { baseCommit: BASE_COMMIT, headCommit: null } }],
    customOrchestrator: {
      async step() { stepCalls += 1; return { created: [], started: [], errors: [] }; },
      async autonomousReview(_pid, ctx) {
        reviewCalls += 1;
        return { action: 'achieved', sourceId: ctx.sourceId, evidence: 'metric:0', reason: 'single node achieved goal', runId: 'r-1' };
      },
      async cancelProjectRuns() {},
    },
    dispatchOnce: async (pid) => {
      if (started) return { started: 0, skipped: [] };
      started = true;
      await env.store.saveNode(pid, { ...env.store.getNode(pid, 'n-0001'), status: 'running' });
      return { started: 1, skipped: [] };
    },
  });

  await env.auto.start(env.projectId, { strategy: 'autonomous', autonomy: { goal: 'Single-node goal', goalPolicy: 'stop' } });
  // Tick 1 dispatches n-0001; Tick 2 while n-0001 is still running MUST NOT prematurely pause maxNodes!
  await env.auto.tick();
  await env.auto.tick();
  assert.equal(env.status().status, 'running');
  assert.equal(stepCalls, 0, 'no planning or node creation at maxNodes');

  // Complete n-0001 -> notifyChange / tick runs goalCheck and pauses goalReached!
  await env.store.saveNode(env.projectId, {
    ...env.store.getNode(env.projectId, 'n-0001'),
    status: 'completed',
    git: { baseCommit: BASE_COMMIT, headCommit: GOOD_COMMIT },
    report: { success: true, summary: 'done', metrics: [{ name: 'latency', value: '88', unit: 'us' }] },
    timestamps: { createdAt: 1, completedAt: Date.now() },
  });
  await env.auto.tick();
  assert.equal(reviewCalls, 1);
  assert.equal(env.status().status, 'paused');
  assert.equal(env.status().pauseReason, 'goalReached');
  assert.equal(env.status().autonomy.bestNodeId, 'n-0001');
});

test('autoStop reports unconfirmed running node cancellation in failed[] instead of cancelled[]', async (t) => {
  const env = await createEnv(t, {
    nodes: [{ id: 'n-0001', status: 'running', git: { baseCommit: BASE_COMMIT, headCommit: null } }],
    customOrchestrator: {
      async step() { return { created: [], started: [], errors: [] }; },
      async autonomousReview() { return { action: 'continue', reason: 'ok' }; },
      async cancelProjectRuns() {},
    },
  });
  await env.auto.start(env.projectId, { strategy: 'autonomous', autonomy: { goal: 'Stop boundary', goalPolicy: 'stop' } });
  const actions = createNodeActions({
    requireProject: (pid) => env.store.getProject(pid),
    requireNode: (pid, nid) => env.store.getNode(pid, nid),
    store: env.store,
    auto: env.auto,
    runtime: {
      async cancel(pid, nid) {
        return {
          node: { ...env.store.getNode(pid, nid), status: 'running' },
          startOutcome: { status: 'held', code: 'HOST_STOP_UNCONFIRMED' },
        };
      },
    },
    commitMutations: async () => ({ ok: true }),
  });

  const res = await actions.autoStop(env.projectId);
  assert.equal(res.status, 'off');
  assert.deepEqual(res.cancelled, []);
  assert.equal(res.failed.length, 1);
  assert.equal(res.failed[0].nodeId, 'n-0001');
  assert.equal(res.failed[0].code, 'HOST_STOP_UNCONFIRMED');
  assert.equal(env.store.getNode(env.projectId, 'n-0001').status, 'running');
});

test('autonomous review watchdog bounds startActivation/dispose/readSurface hangs, allows manual stop, and never leaks manual unhandledRejection', async (t) => {
  const scenarios = ['hang_start', 'hang_dispose', 'hang_readSurface', 'hang_result_control'];
  for (const kind of scenarios) {
    await t.test(`watchdog: ${kind}`, async (sub) => {
      const startNow = 1_790_000_000_000;
      sub.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: startNow });
      let lateResolveStart = null;
      let lateDisposed = 0;
      const env = await createEnv(sub, {
        projectId: `p-wd-${kind}`,
        config: { auto: { maxWallClockMs: 60_000, cycleTimeoutMs: 60_000 } },
        nodes: [
          {
            id: 'n-0001', status: 'completed',
            git: { baseCommit: BASE_COMMIT, headCommit: GOOD_COMMIT },
            report: { success: true, summary: 'done', metrics: [{ name: 'latency', value: '95', unit: 'us' }] },
            timestamps: { createdAt: startNow - 10_000, completedAt: startNow - 5_000 },
          },
        ],
        readSurface: kind === 'hang_readSurface'
          ? () => new Promise(() => {})
          : undefined,
        onActivation: async () => {
          if (kind === 'hang_start') {
            return new Promise((resolve) => {
              lateResolveStart = () => resolve({
                result: Promise.resolve({
                  stopReason: 'completed',
                  structured: {
                    action: 'repair', sourceId: 'n-0001', scope: 'internal',
                    reason: 'late', title: 'Late node', prompt: 'Must never materialize late.', evidence: '',
                  },
                }),
                async dispose() { lateDisposed += 1; },
              });
            });
          }
          if (kind === 'hang_dispose') {
            return {
              result: Promise.resolve({
                stopReason: 'completed',
                structured: { action: 'continue', sourceId: 'n-0001', scope: 'internal', reason: 'ok', title: '', prompt: '', evidence: '' },
              }),
              dispose: () => new Promise(() => {}),
            };
          }
          if (kind === 'hang_result_control') {
            return {
              result: new Promise(() => {}),
              async dispose() {},
            };
          }
          return {
            result: Promise.resolve({
              stopReason: 'completed',
              structured: { action: 'continue', sourceId: 'n-0001', scope: 'internal', reason: 'ok', title: '', prompt: '', evidence: '' },
            }),
            async dispose() {},
          };
        },
        stepOverride: async () => ({ created: [], started: [], errors: [] }),
      });

      const started = await env.auto.start(env.projectId, {
        strategy: 'autonomous',
        autonomy: { goal: 'Watchdog test', goalPolicy: 'stop' },
      });
      assert.equal(started.status, 'running');
      const tick1 = env.auto.tick();
      // Advance fake timers incrementally across 12 minutes so every chained timeout settles cleanly.
      for (let step = 0; step < 24; step += 1) {
        sub.mock.timers.tick(30_000);
        await new Promise((r) => setImmediate(r));
      }
      await tick1;
      await env.auto.tick();

      assert.equal(env.status().status, 'paused', `${kind} must pause and never remain stuck running`);
      if (kind === 'hang_result_control') {
        assert.equal(env.status().pauseReason, 'maxWallClock');
      } else {
        assert.ok(['recoveryBlocked', 'maxWallClock'].includes(env.status().pauseReason), `unexpected pauseReason=${env.status().pauseReason}`);
      }
      // Manual stop must return promptly even when dispose/start/readSurface hung!
      const stopPromise = env.auto.stop(env.projectId);
      sub.mock.timers.tick(10_000);
      await new Promise((r) => setImmediate(r));
      const stopped = await stopPromise;
      assert.equal(stopped.status, 'off');

      // Late-resolving startActivation handle is disposed immediately and creates ZERO new nodes!
      if (lateResolveStart) {
        lateResolveStart();
        await new Promise((r) => setImmediate(r));
        await new Promise((r) => setImmediate(r));
        assert.equal(lateDisposed, 1);
      }
      assert.equal(env.store.listNodes(env.projectId).length, 1);
    });
  }

  // Standard/manual regression: hanging startActivation in manual step() must NEVER cause unhandledRejection!
  await t.test('manual step hanging startActivation produces zero unhandledRejection', async (sub) => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    sub.after(() => process.off('unhandledRejection', onUnhandled));
    sub.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_790_000_000_000 });
    const env = await createEnv(sub, {
      projectId: 'p-manual-hang',
      config: { advisor: { acceptMode: 'auto', timeoutSeconds: 30, reviewers: [] } },
      nodes: [
        {
          id: 'n-0001', status: 'completed',
          git: { baseCommit: BASE_COMMIT, headCommit: GOOD_COMMIT },
          report: { success: true, summary: 'done', metrics: [] },
          timestamps: { createdAt: 1, completedAt: 2 },
        },
      ],
      onActivation: () => new Promise(() => {}),
    });
    const pendingStep = env.realOrchestrator.step(env.projectId, 'manual');
    pendingStep.catch(() => {});
    sub.mock.timers.tick(40_000);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(unhandled.length, 0, `unexpected unhandledRejection: ${unhandled.map(String).join('; ')}`);
  });
});

test('selective restart auto-recovery fences boot-time leases and restores only eligible autonomous states', async (t) => {
  const env = await createEnv(t, {
    mode: 'auto',
    config: { auto: { maxCycles: 5, maxTokens: 1000, maxWallClockMs: 60 * 60_000 } },
    autoState: {
      status: 'running',
      strategy: 'autonomous',
      bootId: 'previous-process-boot-id',
      startedAt: 1_700_000_000_000,
      cycles: 2,
      cyclesTotal: 7,
      activeWallMs: 45_000,
      windowActiveWallMs: 45_000,
      windowWallTracked: true,
      segmentStartedAt: 1_700_000_000_000,
      savedAt: 1_700_000_005_000,
      autonomy: {
        goal: 'Finish optimization',
        goalPolicy: 'stop',
        maxRecoveries: 6,
        extraPhases: 2,
        resumeOnRestart: true,
        phase: 2,
        recoveries: 3,
        goalReached: false,
        bestNodeId: null,
        lastAction: 'previous action',
      },
    },
    nodes: [{ id: 'n-0001', status: 'failed', cleanup: { verifiedClean: false } }],
    customOrchestrator: {
      async step() { return { created: [], started: [], errors: [] }; },
      async autonomousReview() { return { action: 'continue', reason: 'ok' }; },
      async cancelProjectRuns() {},
    },
  });

  // Boot-time fence rejects old bootId before restore.
  assert.equal(isAutoGenerationCurrent(env.project(), 1_700_000_000_000), false);
  await env.auto.tick();
  assert.equal(env.status().status, 'paused');

  // Once cleanup confirmed, tick auto-resumes with new generation and intact quotas.
  await env.store.saveNode(env.projectId, {
    ...env.store.getNode(env.projectId, 'n-0001'),
    cleanup: { verifiedClean: true },
  });
  await env.auto.tick();
  assert.equal(env.status().status, 'running');
  assert.ok(env.status().startedAt > 1_700_000_000_000);
  // Case A (unhandled failed node after cleanup): restore tick runs bounded recovery first (3 -> 4), preserving cycles=2, phase=2, activeWallMs>=50s.
  assert.equal(env.status().cycles, 2);
  assert.equal(env.status().autonomy.recoveries, 4);
  assert.equal(env.status().autonomy.phase, 2);
  assert.ok(env.status().activeWallMs >= 50_000);
  assert.ok(env.eventsOf().some((e) => e.type === 'auto/restart_resumed'));
  // Next tick runs ordinary planning cycle (cycles 2 -> 3).
  await env.auto.tick();
  assert.equal(env.status().cycles, 3);

  // Case B (already-handled node at restart): restore tick immediately advances ordinary planning cycle (2 -> 3) with recoveries unchanged (3).
  const handledEnv = await createEnv(t, {
    projectId: 'p-restart-handled',
    mode: 'auto',
    config: { auto: { maxCycles: 5, maxTokens: 1000, maxWallClockMs: 60 * 60_000 } },
    autoState: {
      status: 'running', strategy: 'autonomous', bootId: 'prev-boot-2', startedAt: 1_700_000_000_000,
      cycles: 2, cyclesTotal: 5, activeWallMs: 25_000, windowActiveWallMs: 25_000, windowWallTracked: true,
      autonomy: {
        goal: 'Finish optimization', goalPolicy: 'stop', maxRecoveries: 6, extraPhases: 2,
        resumeOnRestart: true, phase: 2, recoveries: 3, goalReached: false, bestNodeId: null,
        handled: JSON.stringify(['n-0001', 0, 'failed', null]), lastAction: 'prior handled',
      },
    },
    nodes: [{ id: 'n-0001', status: 'failed', cleanup: { verifiedClean: true } }],
    customOrchestrator: {
      async step() { return { created: [], started: [], errors: [] }; },
      async autonomousReview() { assert.fail('already-handled failed node must not re-run recovery'); },
      async cancelProjectRuns() {},
    },
  });
  await handledEnv.auto.tick();
  assert.equal(handledEnv.status().status, 'running');
  assert.equal(handledEnv.status().cycles, 3);
  assert.equal(handledEnv.status().autonomy.recoveries, 3);
  assert.equal(handledEnv.status().autonomy.phase, 2);

  // Crash between auto/goal_reached (goalPolicy=stop) and pause(goalReached) settles paused/goalReached with 0 spend.
  const crashEnv = await createEnv(t, {
    projectId: 'p-crash-goal',
    mode: 'auto',
    autoState: {
      status: 'running', strategy: 'autonomous', bootId: 'dead-boot', startedAt: 555,
      autonomy: {
        goal: 'Done', goalPolicy: 'stop', maxRecoveries: 4, extraPhases: 0,
        resumeOnRestart: true, phase: 1, recoveries: 0, goalReached: true, bestNodeId: 'n-0001', lastAction: 'done',
      },
    },
    customOrchestrator: {
      async step() { assert.fail('must not step after crash with goalReached'); },
      async autonomousReview() { assert.fail('must not review after crash with goalReached'); },
      async cancelProjectRuns() {},
    },
  });
  assert.equal(isAutoGenerationCurrent(crashEnv.project(), 555), false);
  assert.equal(crashEnv.status().status, 'paused');
  assert.equal(crashEnv.status().pauseReason, 'goalReached');
  await crashEnv.auto.tick();
  assert.equal(crashEnv.project().autoState.status, 'paused');
  assert.equal(crashEnv.project().autoState.pauseReason, 'goalReached');
});

test('GC stop races under autonomous mode leave zero activations and zero ghost running runs, leaving manual GC intact', async (t) => {
  const env = await createEnv(t, {
    nodes: [
      {
        id: 'n-0001', status: 'failed', parentId: null,
        git: { baseCommit: BASE_COMMIT, headCommit: FAIL_COMMIT },
        error: { code: 'oom', message: 'OOM' },
        attempts: [{ index: 1, status: 'failed', endedAt: Date.now() - 20_000 }],
        timestamps: { createdAt: Date.now() - 30_000, completedAt: Date.now() - 20_000 },
      },
    ],
    customOrchestrator: {
      async step() { return { created: [], started: [], errors: [] }; },
      async autonomousReview() { return { action: 'continue', reason: 'ok' }; },
      async cancelProjectRuns() {},
    },
  });

  // GC race 1: auto.stop() while ensureController hangs.
  await env.auto.start(env.projectId, { strategy: 'autonomous', autonomy: { goal: 'GC fence', goalPolicy: 'stop' } });
  let gcActivations = 0;
  let continueEnsure;
  let ensureHit;
  const ensureHitPromise = new Promise((r) => { ensureHit = r; });
  const gc1 = createGcRunner({
    ctx: env.ctx, store: env.store, kernel: env.kernel,
    orchestrator: {
      ensureController: async () => { ensureHit(); await new Promise((r) => { continueEnsure = r; }); return 'ctl-e2e'; },
    },
    start: async () => { gcActivations += 1; return { result: Promise.resolve({ stopReason: 'completed', structured: {} }), async dispose() {} }; },
  });
  const p1 = gc1.run(env.projectId, 'n-0001', { kind: 'timeout', reason: 'timed out' });
  await ensureHitPromise;
  await env.auto.stop(env.projectId);
  continueEnsure();
  assert.equal(await p1, null);
  assert.equal(gcActivations, 0);

  // GC race 2: auto.stop() while commit(gc/started) is in flight -> cancels unactivated run.
  await env.auto.start(env.projectId, { strategy: 'autonomous', autonomy: { goal: 'GC commit fence', goalPolicy: 'stop' } });
  const origCommit = env.kernel.executor.commit.bind(env.kernel.executor);
  let intercepted = false;
  const wrappedKernel = {
    ...env.kernel,
    executor: {
      ...env.kernel.executor,
      commit: async (pid, req) => {
        const res = await origCommit(pid, req);
        if (!intercepted && req?.mutations?.some((m) => m.eventType === 'gc/started')) {
          intercepted = true;
          await env.auto.stop(env.projectId);
        }
        return res;
      },
    },
  };
  const gc2 = createGcRunner({
    ctx: env.ctx, store: env.store, kernel: wrappedKernel,
    orchestrator: { ensureController: async () => 'ctl-e2e' },
    start: async () => { gcActivations += 1; return { result: Promise.resolve({ stopReason: 'completed', structured: {} }), async dispose() {} }; },
  });
  assert.equal(await gc2.run(env.projectId, 'n-0001', { kind: 'timeout', reason: 'timed out' }), null);
  assert.equal(gcActivations, 0);
  const gcRuns = env.store.listRuns(env.projectId, 20).filter((r) => r.role === 'gc');
  assert.equal(gcRuns.length, 1);
  assert.equal(gcRuns[0].status, 'cancelled');

  // Ordinary manual GC unaffected.
  assert.equal(env.project().mode, 'manual');
  const gc3 = createGcRunner({
    ctx: env.ctx, store: env.store, kernel: env.kernel,
    orchestrator: { ensureController: async () => 'ctl-e2e' },
    start: async () => {
      gcActivations += 1;
      return {
        result: Promise.resolve({
          stopReason: 'completed',
          structured: { cause: 'oom', leftovers: [], cleanupRequested: false, recommendation: 'retry', summary: 'manual ok' },
        }),
        async dispose() {},
      };
    },
  });
  assert.ok(await gc3.run(env.projectId, 'n-0001', { kind: 'failed', reason: 'oom' }));
  assert.equal(gcActivations, 1);
});

test('autonomous review schema and DSH lab-scheduler preset stay strictly valid and read-only', async () => {
  assert.doesNotThrow(() => assertModelSchemas());
  const entry = MODEL_SCHEMAS.find((row) => row.role === 'autonomous-review');
  assert.ok(entry);
  assert.equal(entry.schema, AUTONOMOUS_REVIEW_SCHEMA);

  const presets = await readFile(join(REPO_ROOT, 'presets.patch.yml'), 'utf8');
  const schedIdx = presets.indexOf('id: lab-scheduler');
  assert.ok(schedIdx > 0);
  const nextPresetIdx = presets.indexOf('\n    - id:', schedIdx + 1);
  const section = presets.slice(schedIdx, nextPresetIdx > 0 ? nextPresetIdx : undefined);
  assert.match(section, /read-only/i);
  assert.match(section, /recovery/i);
  assert.match(section, /goal-acceptance/i);
  assert.doesNotMatch(section, /dsh-bash|dsh-write|dsh-edit|bash_exec|file_write/i);
});

test('real orchestrator distinguishes direct startActivation 429/quota rejection from hangs, blocks on spend-capped readSurface errors, and passes lastDecision guidance', async (t) => {
  // 1) Direct async rejection from startActivation with 429 / insufficient_quota backs off instead of recoveryBlocked!
  for (const [label, err, expectedStatus, expectedReason] of [
    ['rate limit 429', Object.assign(new Error('429 Too many requests'), { code: 'provider_rate_limited' }), 'running', null],
    ['quota exhausted', Object.assign(new Error('insufficient_quota'), { code: 'provider_quota_exhausted' }), 'paused', 'quota_backoff'],
  ]) {
    await t.test(`startActivation direct rejection: ${label}`, async (sub) => {
      const startNow = 1_790_000_000_000;
      sub.mock.timers.enable({ apis: ['Date'], now: startNow });
      const env = await createEnv(sub, {
        projectId: `p-direct-${label.replace(/\W+/g, '-')}`,
        nodes: [
          {
            id: 'n-0001', status: 'completed',
            git: { baseCommit: BASE_COMMIT, headCommit: GOOD_COMMIT },
            report: { success: true, summary: 'done', metrics: [{ name: 'latency', value: '90', unit: 'us' }] },
            timestamps: { createdAt: startNow - 5000, completedAt: startNow - 1000 },
          },
        ],
        onActivation: async () => { throw err; },
        stepOverride: async () => ({ created: [], started: [], errors: [] }),
      });
      await env.auto.start(env.projectId, { strategy: 'autonomous', autonomy: { goal: 'Target <100us', goalPolicy: 'stop' } });
      await env.auto.tick();
      await env.auto.tick();
      assert.equal(env.activations.length, 1);
      assert.equal(env.status().status, expectedStatus);
      assert.equal(env.status().pauseReason, expectedReason);
      assert.ok(env.status().quotaResumeAt > Date.now());
    });
  }

  // 2) With maxTokens=10, throwing readSurface on a real successful role blocks further paid steps (does NOT treat as verified 0 usage).
  await t.test('spend-capped readSurface failure blocks further paid autonomous steps', async (sub) => {
    const env = await createEnv(sub, {
      projectId: 'p-readsurface-err',
      config: { auto: { maxTokens: 10, maxCycles: 5, idleCycleLimit: 5 }, advisor: { acceptMode: 'auto', reviewers: [] } },
      nodes: [
        {
          id: 'n-0001', status: 'completed',
          git: { baseCommit: BASE_COMMIT, headCommit: GOOD_COMMIT },
          report: { success: true, summary: 'done', metrics: [{ name: 'latency', value: '140', unit: 'us' }] },
          timestamps: { createdAt: 1, completedAt: 2 },
        },
      ],
      readSurface: async () => { throw new Error('session store read failed'); },
      onActivation: async () => ({
        result: Promise.resolve({
          stopReason: 'completed',
          structured: {
            action: 'continue', sourceId: 'n-0001', scope: 'internal',
            reason: 'continue exploring', title: '', prompt: '', evidence: '',
          },
        }),
        async dispose() {},
      }),
    });
    await env.auto.start(env.projectId, { strategy: 'autonomous', autonomy: { goal: 'Target <100us', goalPolicy: 'stop' } });
    await env.auto.tick();
    await env.auto.tick();
    assert.equal(env.activations.length, 1, 'must NOT allow a second paid activation after readSurface accounting failure');
    assert.equal(env.status().status, 'paused');
    assert.equal(env.status().pauseReason, 'recoveryBlocked');
  });

  // 3) needUserDecision resolved via continue injects bounded lastDecision guidance into next planning prompt.
  await t.test('needUserDecision continue guidance is injected as bounded reference into next planning prompt', async (sub) => {
    const seenPrompts = [];
    let stage = 0;
    const env = await createEnv(sub, {
      projectId: 'p-guidance',
      config: { auto: { maxCycles: 5, idleCycleLimit: 5 }, advisor: { acceptMode: 'auto', reviewers: [] } },
      nodes: [
        {
          id: 'n-0001', status: 'completed',
          git: { baseCommit: BASE_COMMIT, headCommit: GOOD_COMMIT },
          report: { success: true, summary: 'done', metrics: [{ name: 'latency', value: '140', unit: 'us' }] },
          timestamps: { createdAt: 1, completedAt: 2 },
        },
      ],
      onActivation: async (spec) => {
        stage += 1;
        const promptText = spec.prompt?.[0]?.text ?? '';
        seenPrompts.push({ preset: spec.agentPreset, text: promptText });
        if (spec.agentPreset === 'lab-scheduler' && stage === 1) {
          return {
            result: Promise.resolve({
              stopReason: 'completed',
              structured: { action: 'continue', sourceId: 'n-0001', scope: 'internal', reason: 'not yet met', title: '', prompt: '', evidence: '' },
            }),
            async dispose() {},
          };
        }
        if (spec.agentPreset === 'lab-scheduler') {
          return {
            result: Promise.resolve({
              stopReason: 'completed',
              structured: {
                action: 'continue', sourceId: 'n-0001', scope: 'internal',
                reason: 'Choose warp-specialized WGMMA tile 128x64 instead of persistent kernel', title: '', prompt: '', evidence: '',
              },
            }),
            async dispose() {},
          };
        }
        // First lead/advisor pass returns needUserDecision=true; second checks prompt carries guidance!
        return {
          result: Promise.resolve({
            stopReason: 'completed',
            structured: { analysis: 'checking', proposals: [], needUserDecision: stage <= 3, note: 'Pick WGMMA or persistent?' },
          }),
          async dispose() {},
        };
      },
    });
    await env.auto.start(env.projectId, { strategy: 'autonomous', autonomy: { goal: 'Target <100us', goalPolicy: 'stop' } });
    await env.auto.tick();
    assert.match(env.status().autonomy.lastDecision ?? '', /warp-specialized WGMMA/);
    // Even with ZERO new nodes / ZERO new branch events, the next tick runs ONE bounded follow-up Lead pass carrying the resolved guidance!
    const promptsBefore = seenPrompts.length;
    await env.auto.tick();
    const followUpPrompts = seenPrompts.slice(promptsBefore);
    const planningPromptAfterDecision = followUpPrompts.find((p) => p.preset !== 'lab-scheduler' && p.text.includes('warp-specialized WGMMA'));
    assert.ok(planningPromptAfterDecision, 'subsequent planning prompt must include bounded lastDecision guidance even without new branch events');
    // And a third tick without any new events must NOT re-trigger the consumed follow-up!
    const promptsAfterFollowUp = seenPrompts.length;
    await env.auto.tick();
    assert.equal(seenPrompts.length, promptsAfterFollowUp, 'consumed decision follow-up must not re-trigger on subsequent cycles');
  });

  // 4) No stored BranchReport path (branchReviews already marked node reviewed, listRuns=[]): decisionFollowUp synthesizes context cleanly without ReferenceError.
  await t.test('decisionFollowUp without stored BranchReport runs Lead cleanly with resolved branchId', async (sub) => {
    const { branchEventKey } = await import('../host/experts/hierarchy.js');
    const seenPrompts = [];
    const env = await createEnv(sub, {
      projectId: 'p-guidance-noreport',
      config: { auto: { maxCycles: 5, idleCycleLimit: 5 }, advisor: { acceptMode: 'auto', reviewers: [] } },
      nodes: [
        {
          id: 'n-0001', status: 'completed',
          git: { baseCommit: BASE_COMMIT, headCommit: GOOD_COMMIT },
          report: { success: true, summary: 'done', metrics: [{ name: 'latency', value: '140', unit: 'us' }] },
          timestamps: { createdAt: 1, completedAt: 2 },
        },
      ],
      onActivation: async (spec) => {
        seenPrompts.push({ preset: spec.agentPreset, text: spec.prompt?.[0]?.text ?? '' });
        return {
          result: Promise.resolve({
            stopReason: 'completed',
            structured: { analysis: 'used guidance', proposals: [], needUserDecision: false, note: '' },
          }),
          async dispose() {},
        };
      },
    });
    const node = env.store.getNode(env.projectId, 'n-0001');
    const gen = Date.now();
    await env.store.saveProject({
      ...env.project(),
      mode: 'auto',
      branchReviews: [{ branchId: 'n-0001', eventKey: branchEventKey(node), nodeId: 'n-0001', at: gen }],
      autoState: {
        status: 'running',
        strategy: 'autonomous',
        startedAt: gen,
        cycles: 0,
        windowWallTracked: true,
        autonomy: {
          goal: 'Target <100us', goalPolicy: 'stop', maxRecoveries: 4, extraPhases: 0,
          resumeOnRestart: true, phase: 1, recoveries: 1, goalReached: false,
          lastDecision: 'Switch to split-K GEMM with 4 stages',
        },
      },
    });
    const res = await env.realOrchestrator.step(env.projectId, 'auto', {
      decisionFollowUp: { id: 'r-dec', generation: gen, attempt: 1, at: gen },
    });
    assert.equal(res.cycle.hierarchy.planTrigger, 'autonomous_decision');
    assert.ok(seenPrompts.some((p) => p.text.includes('Switch to split-K GEMM with 4 stages')));
  });
});

test('resuming after goalReached upgrades stop -> optimize and skips re-scoring already-accepted bestNodeId', async (t) => {
  let reviews = 0;
  let steps = 0;
  const env = await createEnv(t, {
    nodes: [
      {
        id: 'n-0001',
        title: 'Winner node',
        status: 'completed',
        currentAttempt: 1,
        git: { baseCommit: BASE_COMMIT, headCommit: GOOD_COMMIT },
        report: { success: true, summary: 'target met', metrics: [{ name: 'latency', value: '82', unit: 'us' }] },
        timestamps: { createdAt: 1, completedAt: 2 },
      },
    ],
    customOrchestrator: {
      async autonomousReview(_pid, input) {
        reviews += 1;
        return { action: 'achieved', sourceId: input.sourceId, evidence: 'metric:0', reason: 'Target achieved', runId: `r-${reviews}` };
      },
      async step() {
        steps += 1;
        return { created: 0, started: 0, errors: [] };
      },
      async cancelProjectRuns() {},
    },
  });

  await env.auto.start(env.projectId, { strategy: 'autonomous', autonomy: { goal: 'Latency < 100us', goalPolicy: 'stop' } });
  await env.auto.tick();
  assert.equal(env.status().status, 'paused');
  assert.equal(env.status().pauseReason, 'goalReached');
  assert.equal(env.status().autonomy.bestNodeId, 'n-0001');
  assert.equal(reviews, 1);

  const resumed = await env.auto.resume(env.projectId);
  assert.equal(resumed.status, 'running');
  assert.equal(resumed.autonomy.goalPolicy, 'optimize');
  assert.equal(resumed.autonomy.goalReached, true);
  assert.equal(resumed.autonomy.bestNodeId, 'n-0001');
  await env.auto.tick();
  // Must NOT re-review n-0001 or immediately re-pause with goalReached; must invoke planner step!
  assert.equal(reviews, 1, 'must not burn tokens re-reviewing already-accepted bestNodeId');
  assert.ok(steps >= 1, 'resuming from goalReached must advance to planner optimization step');
  assert.notEqual(env.status().pauseReason, 'goalReached');
});
