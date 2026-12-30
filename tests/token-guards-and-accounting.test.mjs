import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openStore } from '../host/store.js';
import { createKernel } from '../host/kernel/instance.js';
import { createLabService } from '../host/lab-service.js';
import { createOrchestrator } from '../host/orchestrator.js';
import { shouldSkipScheduledDashboardRefresh } from '../host/lab/dashboards.js';
import { normalizeConfig } from '../host/lab/config.js';
import { isAutoSpendBudgetExhausted } from '../host/dispatch/project-request.js';
import {
  DEFAULT_MAX_WORKER_STEPS,
  DEFAULT_NON_AUTONOMOUS_LIVELOCK_WINDOW_MS,
  createWorkerLivelockDetector,
  createWorkerStepGuard,
  resolveLivelockOptions,
  resolveWorkerStepLimits,
} from '../host/runtime/worker-guards.js';
import { DEFAULT_LIVELOCK_WINDOW_MS } from '../host/runtime/activity.js';
import { createSessionUsageRecorder } from '../host/session-usage.js';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';

function makeInMemorySession(id, initialEvents = []) {
  const events = [...initialEvents];
  return {
    id,
    header: { id, meta: {} },
    get seq() { return events.length; },
    eventAt(index) { return events[index]; },
    push(event) { events.push(event); },
  };
}

function makeUsageEvent(inputTokens, outputTokens, cacheReadTokens = 0) {
  return {
    type: 'assistant/message',
    data: {
      message: { content: [{ type: 'text', text: 'ok' }] },
      usage: {
        inputTokens,
        outputTokens,
        cacheReadTokens,
        totalTokens: inputTokens + outputTokens,
      },
    },
  };
}

// ============================================================================
// 1. tickDashboards() three gates
// ============================================================================

test('tickDashboards gates: skips on budget exhaustion, unchanged revision, and inactive project', async () => {
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mir-dash-gates-'));
  const counterFile = path.join(repoRoot, 'runs.log');
  const script = `echo hit >> '${counterFile}'; echo '{"data":{"value":"ok"}}'`;

  const old = Date.now() - 10 * 60_000;
  const projectId = 'prj-dash-gates';
  await store.saveProject({
    id: projectId,
    name: 'Dash Gates',
    revision: 2,
    mode: 'manual',
    counters: { eventSeq: 0, tokensUsed: 0, costUsd: 0 },
    config: { resourcePools: { gpu: 1 }, auto: { maxTokens: 1000, maxCostUsd: 1 } },
    repo: { path: repoRoot },
    dashboard: {
      spec: { title: 'D', prompt: '', intervalMinutes: 1, enabled: true },
      widgets: [{ id: 'w1', title: 'W', type: 'text', config: { collector: 'script', script }, data: {}, updatedAt: old }],
      lastRun: null,
      nextRunAt: old,
    },
    createdAt: old,
    updatedAt: old,
  });
  kernel.load(projectId);

  let fakeAutoStatus = { status: 'off' };
  const service = createLabService({
    ctx: { effect: () => {}, get: () => null, logger: { info() {}, warn() {} } },
    store,
    kernel,
    git: null,
    runtime: null,
    transcript: null,
    orchestrator: null,
    auto: { statusOf: () => fakeAutoStatus },
    cluster: null,
    clusterAdmin: null,
  });

  const hits = () => (fs.existsSync(counterFile) ? fs.readFileSync(counterFile, 'utf8').trim().split('\n').filter(Boolean).length : 0);

  // Gate 3: project inactive (0 running nodes, auto off) -> skip
  assert.equal(
    shouldSkipScheduledDashboardRefresh({
      project: store.getProject(projectId),
      dash: store.getProject(projectId).dashboard,
      nodes: store.listNodes(projectId),
      autoStatus: fakeAutoStatus,
    }).reason,
    'project_inactive',
  );
  await service.tickDashboards();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(hits(), 0, 'inactive project must not trigger scheduled refresh');

  // Make project active via auto=running -> first refresh runs!
  fakeAutoStatus = { status: 'running' };
  await service.tickDashboards();
  // Wait for async script widget refresh to finish committing lastRun.status === 'ok'
  for (let i = 0; i < 60 && store.getProject(projectId).dashboard.lastRun?.status !== 'ok'; i += 1) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(hits(), 1, 'active project with due nextRunAt must refresh once');

  // Force nextRunAt into the past without advancing project.revision -> Gate 2 must skip!
  const afterOk = store.getProject(projectId);
  afterOk.dashboard.nextRunAt = old;
  assert.equal(
    shouldSkipScheduledDashboardRefresh({
      project: afterOk,
      dash: afterOk.dashboard,
      nodes: store.listNodes(projectId),
      autoStatus: fakeAutoStatus,
    }).reason,
    'unchanged_revision',
  );
  await service.tickDashboards();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(hits(), 1, 'unchanged project.revision must skip scheduled refresh');

  // Advance project.revision via a real node mutation, but exhaust token budget -> Gate 1 must skip!
  await kernel.executor.commit(projectId, {
    actor: { kind: 'human', id: 'test' },
    mutations: [{
      op: 'run.put',
      run: { id: 'r-budget', projectId, role: 'advisor', status: 'completed', usage: { totalTokens: 1500 }, costUsd: 0.2 },
    }],
  });
  store.getProject(projectId).dashboard.nextRunAt = old;
  assert.equal(
    shouldSkipScheduledDashboardRefresh({
      project: store.getProject(projectId),
      dash: store.getProject(projectId).dashboard,
      nodes: store.listNodes(projectId),
      autoStatus: fakeAutoStatus,
    }).reason,
    'budget_exhausted',
  );
  await service.tickDashboards();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(hits(), 1, 'exhausted budget must skip scheduled refresh');

  // Manual force refresh must still work on demand.
  await service.refreshDashboard(projectId, { force: true });
  assert.equal(hits(), 2, 'explicit manual refreshDashboard({ force: true }) must remain allowed');

  fs.rmSync(repoRoot, { recursive: true, force: true });
});

// ============================================================================
// 2. Non-autonomous lightweight livelock + worker soft/hard step limits
// ============================================================================

test('worker-guards: non-autonomous projects enable lightweight livelock by default while honoring explicit 0 opt-out', () => {
  const manualProject = { mode: 'manual', config: {} };
  const standardAuto = { mode: 'auto', autoState: { strategy: 'standard' }, config: {} };
  const autonomous = { mode: 'auto', autoState: { strategy: 'autonomous' }, config: {} };
  const optedOut = { mode: 'manual', config: { auto: { livelockWindowMs: 0 } } };

  assert.equal(resolveLivelockOptions(manualProject).windowMs, DEFAULT_NON_AUTONOMOUS_LIVELOCK_WINDOW_MS);
  assert.equal(resolveLivelockOptions(standardAuto).windowMs, DEFAULT_NON_AUTONOMOUS_LIVELOCK_WINDOW_MS);
  assert.equal(resolveLivelockOptions(autonomous).windowMs, DEFAULT_LIVELOCK_WINDOW_MS);
  assert.equal(resolveLivelockOptions(optedOut).windowMs, 0);
  assert.equal(createWorkerLivelockDetector(optedOut), null);

  const detector = createWorkerLivelockDetector(manualProject);
  assert.ok(detector, 'manual project should create a lightweight livelock detector');
  const t0 = 1_700_000_000_000;
  for (let i = 0; i < 16; i += 1) {
    detector.observe({ type: 'tool/call', data: { name: 'bash', args: { command: 'pytest failing_test.py' } } }, t0 + i * 70_000);
  }
  assert.equal(detector.check(t0 + 16 * 70_000).livelocked, true);
});

test('worker-guards: soft warning fires once at 80% and hard stop triggers past maxWorkerSteps', () => {
  assert.equal(resolveWorkerStepLimits({ config: {} }).hardSteps, DEFAULT_MAX_WORKER_STEPS);
  assert.equal(resolveWorkerStepLimits({ config: { maxWorkerSteps: 0 } }).enabled, false);
  assert.equal(createWorkerStepGuard({ config: { maxWorkerSteps: 0 } }), null);

  const cfg = normalizeConfig({ maxWorkerSteps: 20 });
  assert.equal(cfg.maxWorkerSteps, 20);
  assert.equal(normalizeConfig({ maxWorkerSteps: 0 }).maxWorkerSteps, 0);
  assert.throws(() => normalizeConfig({ maxWorkerSteps: 5 }), /config\.maxWorkerSteps/);

  const guard = createWorkerStepGuard({ config: { maxWorkerSteps: 10 } });
  const verdicts = [];
  for (let i = 1; i <= 11; i += 1) {
    // Emit both step/start and assistant/message to confirm zero double-counting.
    verdicts.push(guard.observe({ type: 'step/start', data: {} }));
    verdicts.push(guard.observe({ type: 'assistant/message', data: {} }));
  }
  const softWarns = verdicts.filter((v) => v.action === 'soft_warn');
  const hardStops = verdicts.filter((v) => v.action === 'hard_stop');
  assert.equal(softWarns.length, 1, 'soft warning must fire exactly once');
  assert.equal(softWarns[0].steps, 8, 'soft warning fires at 80% of 10 = step 8');
  assert.equal(hardStops.length, 1, 'hard stop must fire once');
  assert.equal(hardStops[0].steps, 11, 'hard stop fires when exceeding 10 steps');
  assert.equal(hardStops[0].code, 'worker_step_limit');

  // Fallback counting when a driver emits only assistant/message (no step/start).
  const fallbackGuard = createWorkerStepGuard({ config: { maxWorkerSteps: 10 } });
  let sawSoft = 0;
  let sawHard = 0;
  for (let i = 1; i <= 11; i += 1) {
    const v = fallbackGuard.observe({ type: 'assistant/message', data: {} });
    if (v.action === 'soft_warn') sawSoft += 1;
    if (v.action === 'hard_stop') sawHard += 1;
  }
  assert.equal(sawSoft, 1);
  assert.equal(sawHard, 1);
});

// ============================================================================
// 3. Monotonic run.put delta + all 6 untracked roles usage accounting
// ============================================================================

test('kernel run.put + session-usage: monotonic multi-turn delta accounting never double-counts and feeds budget fuse', async () => {
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  const projectId = 'prj-usage-delta';
  await store.saveProject({
    id: projectId,
    name: 'Usage Delta',
    revision: 1,
    mode: 'auto',
    counters: { eventSeq: 0, tokensUsed: 0, costUsd: 0 },
    config: {
      auto: { maxTokens: 3000, maxCostUsd: 0 },
      modelOptions: [{ id: 'test-m', provider: 'test', model: 'm', pricePerMTokIn: 10, pricePerMTokOut: 20 }],
    },
    watchdog: { sessionId: 'sess-wd-1', enabled: true, resolvedModel: { provider: 'test', model: 'm' }, createdAt: 1 },
    copilotSessions: [{ id: 'sess-cop-1', title: 'C1', private: true, model: { provider: 'test', model: 'm' }, createdAt: 1 }],
    createdAt: 1,
    updatedAt: 1,
  });
  kernel.load(projectId);

  const surfaces = new Map();
  const ctx = {
    sessionQuery: {
      async readSurface(sessionId) {
        return { events: surfaces.get(sessionId) ?? [] };
      },
    },
  };
  const commitMutations = async (pid, mutations, opts = {}) => kernel.executor.commit(pid, {
    actor: { kind: 'system', id: 'test' },
    causeId: opts.causeId ?? 'test',
    mutations,
  });
  const recorder = createSessionUsageRecorder({ ctx, store, commitMutations });

  // Watchdog turn 1: 1000 tokens
  surfaces.set('sess-wd-1', [makeUsageEvent(600, 400)]);
  await recorder.recordSessionEvent({ id: 'sess-wd-1' }, { type: 'turn/end' });
  assert.equal(store.getProject(projectId).counters.tokensUsed, 1000);

  // Duplicate flush on same tokens -> 0 delta, no double counting!
  await recorder.recordSessionEvent({ id: 'sess-wd-1' }, { type: 'turn/end' });
  assert.equal(store.getProject(projectId).counters.tokensUsed, 1000);

  // Watchdog turn 2: cumulative 2200 tokens -> adds +1200 delta only!
  surfaces.get('sess-wd-1').push(makeUsageEvent(700, 500));
  await recorder.recordSessionEvent({ id: 'sess-wd-1' }, { type: 'turn/end' });
  assert.equal(store.getProject(projectId).counters.tokensUsed, 2200);
  assert.equal(isAutoSpendBudgetExhausted(store.getProject(projectId)), false);

  // Embedded private Copilot turn 1: 900 tokens -> total 3100 >= maxTokens(3000) -> budget fuse trips!
  surfaces.set('sess-cop-1', [makeUsageEvent(500, 400)]);
  await recorder.recordSessionEvent({ id: 'sess-cop-1' }, { type: 'turn/end' });
  assert.equal(store.getProject(projectId).counters.tokensUsed, 3100);
  assert.ok(store.getProject(projectId).counters.costUsd > 0, 'costUsd must also be booked');
  assert.equal(isAutoSpendBudgetExhausted(store.getProject(projectId)), true, 'Watchdog + Copilot usage must trip maxTokens budget');
});

test('all 6 roles (question, formal, library, watchdog, legacy copilot, intake) book usage into project.counters', async () => {
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mir-6roles-'));
  const libFile = path.join(repoRoot, 'library.json');

  const projectId = 'prj-6roles';
  await store.saveProject({
    id: projectId,
    name: 'Six Roles',
    brief: 'Test usage accounting',
    revision: 1,
    mode: 'manual',
    controllerSessionId: 'ctrl-1',
    repo: { path: repoRoot, baseBranch: 'main', baseCommit: 'a'.repeat(40), worktreeRoot: repoRoot },
    counters: { eventSeq: 0, tokensUsed: 0, costUsd: 0 },
    config: { resourcePools: {}, auto: { maxTokens: 100_000, maxCostUsd: 0 } },
    watchdog: { sessionId: 'wd-sess', enabled: true, resolvedModel: { provider: 'p', model: 'm' }, createdAt: 1 },
    createdAt: 1,
    updatedAt: 1,
  });
  kernel.load(projectId);

  const liveAgents = new Map();
  const surfaceMap = new Map();
  const makeFakeAgent = (sid, inTok, outTok) => {
    const session = makeInMemorySession(sid);
    const agent = {
      status: 'idle',
      session,
      async whenIdle() {},
      followup() {
        session.push(makeUsageEvent(inTok, outTok));
        session.push({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
      },
    };
    liveAgents.set(sid, agent);
    return agent;
  };
  makeFakeAgent('ctrl-1', 0, 0);
  const wdAgent = makeFakeAgent('wd-sess', 0, 0);
  wdAgent.session.push(makeUsageEvent(200, 100)); // 300 tokens on watchdog

  let nextSpawnTokens = [400, 100]; // 500 tokens
  const ctx = {
    effect: () => {},
    get: () => null,
    logger: { info() {}, warn() {} },
    agentPresets: { mount: async () => {} },
    sessions: { flush: async () => {} },
    sessionQuery: {
      async readSurface(sid) {
        if (surfaceMap.has(sid)) return { events: surfaceMap.get(sid) };
        const a = liveAgents.get(sid);
        if (a) {
          const evs = [];
          for (let i = 0; i < a.session.seq; i += 1) evs.push(a.session.eventAt(i));
          return { events: evs };
        }
        return { events: [] };
      },
    },
    agents: {
      get: (sid) => liveAgents.get(sid),
      async create({ sessionId, setup }) {
        const agent = makeFakeAgent(sessionId, nextSpawnTokens[0], nextSpawnTokens[1]);
        const fakeAgentCtx = { tools: { register() {} } };
        if (typeof setup === 'function') await setup(fakeAgentCtx, agent);
        return { agent, async dispose() {} };
      },
      async resume({ resumeSessionId }) {
        const agent = liveAgents.get(resumeSessionId);
        if (!agent) throw new Error('not found');
        return { agent, async dispose() {} };
      },
    },
    subagents: {
      async startActivation(req) {
        const cid = req.childId || `child-${Math.random().toString(36).slice(2, 8)}`;
        surfaceMap.set(cid, [makeUsageEvent(nextSpawnTokens[0], nextSpawnTokens[1])]);
        return {
          childId: cid,
          result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'reply' }] }),
          async dispose() {},
        };
      },
    },
  };

  // Seed question + formal target for orchestrator
  await store.withWritePermit(() => store.saveQuestion(projectId, {
    id: 'q-1', projectId, text: 'why?', status: 'open', anchors: { nodes: [] }, messages: [{ role: 'human', text: 'why?', at: 1 }], createdAt: 1, updatedAt: 1,
  }));
  await store.withWritePermit(() => store.saveFormal(projectId, {
    id: 'f-1', projectId, nodeId: 'n-1', title: 'kernel', status: 'draft', requirement: 'safe', createdAt: 1, updatedAt: 1,
  }));

  const { createVerificationLibrary } = await import('../host/verification-library.js');
  const library = createVerificationLibrary({ file: libFile });
  const orchestrator = createOrchestrator({ ctx, store, git: null, runtime: null, cluster: null, kernel, library });
  const service = createLabService({
    ctx,
    store,
    kernel,
    git: {
      async validateRepo(p) { return { repoRoot: p, gitDir: path.join(p, '.git'), defaultBranch: 'main' }; },
      async prepareRepo(input) { return { repoRoot: input.repoPath, gitDir: path.join(input.repoPath, '.git'), defaultBranch: 'main', prepared: 'existing' }; },
      async resolveBranch() { return 'b'.repeat(40); },
    },
    runtime: null,
    transcript: null,
    orchestrator,
    auto: { statusOf: () => ({ status: 'running', startedAt: 1 }), onEvent: () => () => {} },
    cluster: null,
    clusterAdmin: null,
  });

  // 1. Question (+500)
  nextSpawnTokens = [300, 200];
  await orchestrator.answerQuestionNow(projectId, 'q-1');
  assert.equal(store.getProject(projectId).counters.tokensUsed, 500, 'question usage booked');

  // 2. Formal (+600 -> 1100)
  nextSpawnTokens = [400, 200];
  await orchestrator.formalDraft(projectId, 'f-1');
  assert.equal(store.getProject(projectId).counters.tokensUsed, 1100, 'formal usage booked');

  // 3. Library (+700 -> 1800)
  nextSpawnTokens = [500, 200];
  await orchestrator.libraryChat(projectId, { text: 'mine points' });
  assert.equal(store.getProject(projectId).counters.tokensUsed, 1800, 'library usage booked');

  // 4. Watchdog (+300 -> 2100) via watchdogWait flush
  await service.watchdogWait(projectId, { timeoutSeconds: 0 });
  assert.equal(store.getProject(projectId).counters.tokensUsed, 2100, 'watchdog usage booked');

  // 5. Legacy Copilot projectChat (+800 -> 2900)
  nextSpawnTokens = [550, 250];
  await service.projectChat(projectId, 'summarize status');
  assert.equal(store.getProject(projectId).counters.tokensUsed, 2900, 'legacy copilot usage booked');

  // 6. Intake: accumulate across 2 turns (350 + 450 = 800) and book on confirmIntake into new project!
  const draft = service.startIntake({
    schema: {
      fields: [
        { id: 'name', path: 'name', type: 'text', label: 'Name', required: true },
        { id: 'brief', path: 'brief', type: 'textarea', label: 'Brief', required: true },
        { id: 'repoPath', path: 'repoPath', type: 'text', label: 'Repo', required: true },
        { id: 'initialPrompt', path: 'initialPrompt', type: 'textarea', label: 'Prompt', required: true },
      ],
    },
  });
  service.patchIntake(draft.intakeId, {
    name: 'From Intake',
    brief: 'Intake project brief',
    repoPath: repoRoot,
    initialPrompt: 'Run baseline benchmark script thoroughly',
  });
  nextSpawnTokens = [250, 100]; // 350
  service.messageIntake(draft.intakeId, 'hello 1');
  while (service.readIntake(draft.intakeId).pending) await new Promise((r) => setTimeout(r, 15));
  nextSpawnTokens = [300, 150]; // 450
  service.messageIntake(draft.intakeId, 'hello 2');
  while (service.readIntake(draft.intakeId).pending) await new Promise((r) => setTimeout(r, 15));

  const confirmed = await service.confirmIntake(draft.intakeId, {});
  const createdProject = store.getProject(confirmed.project.id);
  assert.equal(createdProject.counters.tokensUsed, 800, 'intake multi-turn usage booked onto newly created project');

  fs.rmSync(repoRoot, { recursive: true, force: true });
});

test('runtime integration: worker step soft warning sends followup nudge and hard limit stops the node cleanly', async () => {
  const { createRuntime } = await import('../host/runtime.js');
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mir-step-rt-'));
  const wtPath = path.join(repoRoot, 'wt-n1');
  fs.mkdirSync(wtPath, { recursive: true });

  const projectId = 'prj-step-rt';
  const nodeId = 'n-0001';
  await store.saveProject({
    id: projectId,
    name: 'Step RT',
    brief: 'Test worker step guard',
    revision: 1,
    mode: 'manual',
    repo: { path: repoRoot, baseBranch: 'main', baseCommit: 'a'.repeat(40), worktreeRoot: repoRoot },
    counters: { eventSeq: 0, nodes: 1, nextNodeSeq: 2, tokensUsed: 0, costUsd: 0 },
    config: { resourcePools: {}, maxRunningNodes: 2, nodeTimeoutMinutes: 60, maxWorkerSteps: 10, models: { worker: { provider: 'p', model: 'm' } } },
    createdAt: 1,
    updatedAt: 1,
  });
  const lease = { projectId, nodeId, leaseId: 'l-step-1', broker: 'local-pool', forAttempt: 1 };
  await store.saveNode(projectId, {
    id: nodeId,
    projectId,
    title: 'Looping worker',
    prompt: 'Try optimizing kernel',
    status: 'planned',
    kind: 'experiment',
    needs: {},
    timeboxMs: 60 * 60_000,
    claim: { decisionId: 'dec-step-1', leaseId: lease.leaseId, at: 1 },
    admission: lease,
    git: { branch: `dshex/${projectId}/${nodeId}`, worktreePath: wtPath, baseCommit: 'a'.repeat(40), headCommit: null },
    timestamps: { createdAt: 1 },
  });
  kernel.load(projectId);

  const followups = [];
  let resolveRun;
  let capturedSessionId = null;
  const ctx = {
    effect: () => {},
    get: () => null,
    on: () => () => {},
    logger: { info() {}, warn() {} },
    agentPresets: { mount: async () => {} },
    sessionQuery: { async readSurface() { return { events: [] }; } },
    agents: {
      get: (sid) => (sid === capturedSessionId ? {
        session: { id: sid, append() {} },
        followup(msg) { followups.push(msg); },
      } : undefined),
      async create({ sessionId }) {
        return { agent: { session: { id: sessionId, append() {} } }, async dispose() {} };
      },
      async resume() { throw new Error('missing'); },
    },
    subagents: {
      async startActivation(req) {
        capturedSessionId = req.childId;
        const result = new Promise((resolve) => { resolveRun = resolve; });
        return {
          childId: req.childId,
          result,
          async dispose() { resolveRun?.({ stopReason: 'cancelled', output: [] }); },
        };
      },
    },
  };
  const git = {
    async ensureWorktree() { return { worktreePath: wtPath, reused: true }; },
    async branchOf() { return `dshex/${projectId}/${nodeId}`; },
    async commitWorktree() { return { committed: false, head: null }; },
    async untrackedFiles() { return []; },
  };
  const admission = {
    request: () => ({ status: 'granted', lease }),
    verify: () => true,
    beforeEffects: () => ({ ok: true }),
    release: () => ({ released: true }),
    finalize: () => ({ released: true }),
  };
  const runtime = createRuntime({ ctx, store, git, cluster: null, kernel, hostAdmission: admission });
  const started = await runtime.start(projectId, nodeId, { lease, decisionId: 'dec-step-1' });
  assert.equal(started.node.status, 'running');
  const sid = started.node.sessionId;

  // Steps 1..7 -> no warning yet
  for (let s = 1; s <= 7; s += 1) {
    await runtime.onSessionEvent({ id: sid }, { type: 'step/start', data: { step: s } });
  }
  assert.equal(followups.length, 0, 'no soft warning before 80% threshold');

  // Step 8 (80% of 10) -> one-shot soft warning nudge + node.stepWarning persisted
  await runtime.onSessionEvent({ id: sid }, { type: 'step/start', data: { step: 8 } });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(followups.length, 1, 'soft warning must send a followup nudge');
  assert.match(followups[0].content[0].text, /8\/10/);
  assert.equal(store.getNode(projectId, nodeId).stepWarning?.steps, 8);

  // Steps 9..10 -> still allowed to finish cleanly, no duplicate nudge
  await runtime.onSessionEvent({ id: sid }, { type: 'step/start', data: { step: 9 } });
  await runtime.onSessionEvent({ id: sid }, { type: 'step/start', data: { step: 10 } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(followups.length, 1, 'soft warning must fire only once');
  assert.equal(store.getNode(projectId, nodeId).status, 'running');

  // Step 11 (> 10) -> hard stop with worker_step_limit!
  await runtime.onSessionEvent({ id: sid }, { type: 'step/start', data: { step: 11 } });
  for (let i = 0; i < 40 && store.getNode(projectId, nodeId).status === 'running'; i += 1) {
    await new Promise((r) => setTimeout(r, 25));
  }
  const ended = store.getNode(projectId, nodeId);
  assert.equal(ended.status, 'failed');
  assert.equal(ended.error?.code, 'worker_step_limit');

  await runtime.dispose();
  fs.rmSync(repoRoot, { recursive: true, force: true });
});
