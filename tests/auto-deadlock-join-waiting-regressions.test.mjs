import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../host/store.js';
import { createKernel } from '../host/kernel/instance.js';
import { createAutoController, deferredDeadlockBlockers } from '../host/auto.js';
import { createLabService } from '../host/lab-service.js';
import { createOrchestrator } from '../host/orchestrator.js';
import { buildBranchCandidateQueue, leadDeclineStructureKey } from '../host/experts/candidates.js';
import { isPlaceholderProposal, leadPromptParts, schedulerPrompt } from '../host/experts/planning.js';
import { recoveryNodeCreator } from '../host/experts/recovery-node.js';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';

const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);
const COMMIT_C = 'c'.repeat(40);
const BASE_COMMIT = '0'.repeat(40);

function mockCtx(handler) {
  return {
    agents: {
      get: () => ({ id: 'ctrl' }),
      create: async () => ({ agent: { id: 'ctrl' }, dispose: async () => {} }),
      resume: async () => ({ agent: { id: 'ctrl' }, dispose: async () => {} }),
    },
    agentPresets: { mount: async () => {} },
    subagents: {
      startActivation: async (spec) => handler(spec),
    },
    sessionQuery: {
      readSurface: async () => ({ events: [] }),
    },
    llm: null,
  };
}

test('1. deferredDeadlockBlockers ignores completed/failed gpu_job children and only flags genuine deferred experiment nodes', () => {
  const now = 1_800_000_000_000;
  const nodesWithOnlyGpuChildren = [
    { id: 'n-0007', status: 'completed', timestamps: { createdAt: now - 900_000, completedAt: now - 600_000 } },
    { id: 'gpu-0059', kind: 'gpu_job', parentId: 'n-0007', status: 'completed', timestamps: { createdAt: now - 800_000, completedAt: now - 700_000 } },
    { id: 'gpu-0060', kind: 'gpu_job', parentId: 'n-0007', status: 'failed', timestamps: { createdAt: now - 650_000, completedAt: now - 620_000 } },
    { id: 'n-0012', status: 'completed', timestamps: { createdAt: now - 500_000, completedAt: now - 300_000 } },
    { id: 'gpu-0064', kind: 'gpu_job', parentId: 'n-0012', status: 'completed', timestamps: { createdAt: now - 400_000, completedAt: now - 350_000 } },
  ];
  assert.deepEqual(
    deferredDeadlockBlockers(nodesWithOnlyGpuChildren, now),
    [],
    'completed/failed gpu_job children must never be reported as deferred deadlock blockers',
  );

  const nodesWithRealDeferred = [
    ...nodesWithOnlyGpuChildren,
    {
      id: 'n-0013',
      parentId: 'n-0012',
      status: 'planned',
      priority: { class: 'deferred', at: now - 120_000, by: 'chief' },
      timestamps: { createdAt: now - 120_000 },
    },
  ];
  const blockers = deferredDeadlockBlockers(nodesWithRealDeferred, now);
  assert.equal(blockers.length, 1);
  assert.equal(blockers[0].parentId, 'n-0012');
  assert.deepEqual(blockers[0].deferredChildIds, ['n-0013']);
});

test('2. autoJoinCompleted skips failed, superseded/repaired, zero-commit, identical-commit, and gpu_job siblings while still joining valid divergent successes', async (t) => {
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  t.after(async () => { kernel.dispose(); await store.close(); });

  const projectId = 'p-autojoin';
  await store.saveProject({
    id: projectId, name: projectId, mode: 'manual', repo: {}, revision: 0,
    counters: { eventSeq: 0, nextNodeSeq: 10, nodes: 0 },
    config: { scheduling: { autoJoin: true } },
  });
  kernel.load(projectId);

  const joins = [];
  const service = createLabService({
    ctx: { effect: () => {}, get: () => null, logger: { info() {}, warn() {} } },
    store, kernel, git: {}, runtime: null, transcript: null,
    orchestrator: {
      createMergeNode: async (pid, input) => {
        joins.push({ pid, parentIds: input.parentIds });
        const id = `merge-${joins.length}`;
        await kernel.executor.commit(pid, {
          actor: { kind: 'system', id: 'test' },
          mutations: [{
            op: 'node.create',
            node: { id, title: input.title, kind: 'merge', status: 'planned', parentIds: input.parentIds, parentId: input.parentIds[0], timestamps: { createdAt: Date.now() } },
          }],
        });
        return { ok: true, node: { id } };
      },
    },
    auto: { statusOf: () => ({ status: 'off', pauseReason: null }) },
    cluster: null, clusterAdmin: null,
  });

  // Case A: failed-outcome sibling (report.success=false) + succeeding sibling -> must NOT join
  // Case B: failed/completed node + its own recovery/repair sibling -> must NOT join
  // Case C: zero-commit sibling (headCommit === baseCommit) + committed sibling -> must NOT join
  // Case D: two siblings with identical headCommit -> must NOT join
  // Case E: gpu_job children -> must NOT join
  await kernel.executor.commit(projectId, {
    actor: { kind: 'system', id: 'test' },
    mutations: [
      { op: 'node.create', node: { id: 'p-fail', title: 'parent fail', status: 'completed', git: { headCommit: BASE_COMMIT }, timestamps: { createdAt: 1, completedAt: 2 } } },
      { op: 'node.create', node: { id: 'c-fail', parentId: 'p-fail', title: 'failed outcome', status: 'completed', git: { baseCommit: BASE_COMMIT, headCommit: COMMIT_A }, report: { success: false }, timestamps: { createdAt: 3, completedAt: 4 } } },
      { op: 'node.create', node: { id: 'c-ok', parentId: 'p-fail', title: 'good sibling', status: 'completed', git: { baseCommit: BASE_COMMIT, headCommit: COMMIT_B }, report: { success: true }, timestamps: { createdAt: 5, completedAt: 6 } } },

      { op: 'node.create', node: { id: 'p-rep', title: 'parent repair', status: 'completed', git: { headCommit: BASE_COMMIT }, timestamps: { createdAt: 10, completedAt: 11 } } },
      { op: 'node.create', node: { id: 'c-orig', parentId: 'p-rep', title: 'orig', status: 'completed', git: { baseCommit: BASE_COMMIT, headCommit: COMMIT_A }, report: { success: true }, timestamps: { createdAt: 12, completedAt: 13 } } },
      { op: 'node.create', node: { id: 'c-fix', parentId: 'p-rep', title: 'repair of orig', status: 'completed', recovery: { sourceId: 'c-orig', kind: 'repair' }, git: { baseCommit: BASE_COMMIT, headCommit: COMMIT_B }, report: { success: true }, timestamps: { createdAt: 14, completedAt: 15 } } },

      { op: 'node.create', node: { id: 'p-noop', title: 'parent noop', status: 'completed', git: { headCommit: BASE_COMMIT }, timestamps: { createdAt: 20, completedAt: 21 } } },
      { op: 'node.create', node: { id: 'c-nocommit', parentId: 'p-noop', title: 'read-only verify', status: 'completed', git: { baseCommit: BASE_COMMIT, headCommit: BASE_COMMIT }, report: { success: true }, timestamps: { createdAt: 22, completedAt: 23 } } },
      { op: 'node.create', node: { id: 'c-changed', parentId: 'p-noop', title: 'changed', status: 'completed', git: { baseCommit: BASE_COMMIT, headCommit: COMMIT_A }, report: { success: true }, timestamps: { createdAt: 24, completedAt: 25 } } },

      { op: 'node.create', node: { id: 'p-same', title: 'parent same commit', status: 'completed', git: { headCommit: BASE_COMMIT }, timestamps: { createdAt: 30, completedAt: 31 } } },
      { op: 'node.create', node: { id: 'c-same-1', parentId: 'p-same', title: 'same 1', status: 'completed', git: { baseCommit: BASE_COMMIT, headCommit: COMMIT_A }, report: { success: true }, timestamps: { createdAt: 32, completedAt: 33 } } },
      { op: 'node.create', node: { id: 'c-same-2', parentId: 'p-same', title: 'same 2', status: 'completed', git: { baseCommit: BASE_COMMIT, headCommit: COMMIT_A }, report: { success: true }, timestamps: { createdAt: 34, completedAt: 35 } } },
      { op: 'node.create', node: { id: 'gpu-1', kind: 'gpu_job', parentId: 'p-same', title: 'gpu 1', status: 'completed', git: { baseCommit: BASE_COMMIT, headCommit: COMMIT_B }, timestamps: { createdAt: 36, completedAt: 37 } } },
      { op: 'node.create', node: { id: 'gpu-2', kind: 'gpu_job', parentId: 'p-same', title: 'gpu 2', status: 'completed', git: { baseCommit: BASE_COMMIT, headCommit: COMMIT_C }, timestamps: { createdAt: 38, completedAt: 39 } } },
    ],
  });

  const first = await service.autoJoinCompleted(projectId);
  assert.deepEqual(first.created, [], 'none of the invalid sibling pairs should trigger autoJoin');
  assert.equal(joins.length, 0);

  // Case F: two genuinely succeeding siblings with distinct commits -> MUST join!
  await kernel.executor.commit(projectId, {
    actor: { kind: 'system', id: 'test' },
    mutations: [
      { op: 'node.create', node: { id: 'p-good', title: 'parent good', status: 'completed', git: { headCommit: BASE_COMMIT }, timestamps: { createdAt: 40, completedAt: 41 } } },
      { op: 'node.create', node: { id: 'c-good-1', parentId: 'p-good', title: 'branch 1', status: 'completed', git: { baseCommit: BASE_COMMIT, headCommit: COMMIT_A }, report: { success: true }, timestamps: { createdAt: 42, completedAt: 43 } } },
      { op: 'node.create', node: { id: 'c-good-2', parentId: 'p-good', title: 'branch 2', status: 'completed', git: { baseCommit: BASE_COMMIT, headCommit: COMMIT_B }, report: { success: true }, timestamps: { createdAt: 44, completedAt: 45 } } },
    ],
  });

  const second = await service.autoJoinCompleted(projectId);
  assert.equal(second.created.length, 1);
  assert.deepEqual(joins[0].parentIds, ['c-good-1', 'c-good-2']);
});

test('3. waiting(capacityFull) periodic probes do not spam auto/resumed + auto/waiting events while slot remains full, then resume cleanly when slot frees', async (t) => {
  const startNow = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ['Date'], now: startNow });
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  t.after(async () => { kernel.dispose(); await store.close(); });

  const projectId = 'p-cap-probe';
  await store.saveProject({
    id: projectId, name: projectId, mode: 'manual', repo: {}, revision: 0,
    counters: { eventSeq: 0, nextNodeSeq: 4, nodes: 3 },
    config: {
      maxRunningNodes: 1, maxNodes: 10, resourcePools: { gpu: 1 }, gpuMode: 'on_demand',
      executionMode: 'local', expertsMode: 'hierarchy',
      planning: { minRemainingMs: 1_000, planLatencyMs: 1_000, safetyFactor: 0.1, debounceMs: 0, minGapMs: 0 },
    },
  });
  await store.saveNode(projectId, {
    id: 'n-0001', projectId, title: 'root', status: 'completed',
    git: { headCommit: COMMIT_A }, review: { reviewedHeadCommit: COMMIT_A },
    timestamps: { createdAt: startNow - 10_000, completedAt: startNow - 5_000 },
  });
  await store.saveNode(projectId, {
    id: 'n-0002', projectId, parentId: 'n-0001', title: 'running', status: 'running',
    needs: { gpu: 0 }, requestedGpu: 1, resourcesHeld: { gpu: 0 },
    timestamps: { createdAt: startNow - 4_000, startedAt: startNow - 3_000 },
  });
  await store.saveNode(projectId, {
    id: 'n-0003', projectId, parentId: 'n-0001', title: 'queued', status: 'planned',
    needs: { gpu: 0 }, requestedGpu: 1,
    timestamps: { createdAt: startNow - 2_000 },
  });

  let slotFree = false;
  let startedCount = 0;
  const auto = createAutoController({
    store, kernel, cluster: null,
    dispatchOnce: async () => {
      if (!slotFree) return { started: 0, skipped: [] };
      startedCount += 1;
      const queued = store.getNode(projectId, 'n-0003');
      await store.saveNode(projectId, { ...queued, status: 'running', timestamps: { ...queued.timestamps, startedAt: Date.now() } });
      return { started: 1, skipped: [] };
    },
    orchestrator: {
      pendingCandidateCount: () => 0,
      blockedCandidateCount: () => 0,
      step: async () => ({ created: [], started: [], errors: [] }),
    },
    intervalMs: 60_000,
  });
  t.after(() => auto.dispose());

  await auto.start(projectId);
  await auto.tick();
  assert.equal(auto.statusOf(projectId).status, 'waiting');
  assert.equal(auto.statusOf(projectId).pauseReason, 'capacityFull');

  const eventsAfterWait = () => store.pageEvents(projectId, { limit: 500 }).events.filter((e) => e.type === 'auto/waiting' || e.type === 'auto/resumed');
  assert.deepEqual(eventsAfterWait().map((e) => e.type), ['auto/waiting']);

  // Advance 3 x 35 seconds while slot is still full -> ZERO extra auto/resumed or auto/waiting events!
  for (let i = 0; i < 3; i += 1) {
    t.mock.timers.setTime(Date.now() + 35_000);
    await auto.tick();
    assert.equal(auto.statusOf(projectId).status, 'waiting');
    assert.equal(auto.statusOf(projectId).pauseReason, 'capacityFull');
    assert.equal(store.getProject(projectId).autoState?.status, 'waiting');
  }
  assert.deepEqual(
    eventsAfterWait().map((e) => e.type),
    ['auto/waiting'],
    'periodic capacityFull probes must not write auto/resumed + auto/waiting spam while slot stays occupied',
  );

  // Free slot and complete n-0002 -> next probe starts n-0003 and writes exactly ONE auto/resumed!
  const running = store.getNode(projectId, 'n-0002');
  await store.saveNode(projectId, { ...running, status: 'completed', git: { headCommit: COMMIT_B }, timestamps: { ...running.timestamps, completedAt: Date.now() } });
  slotFree = true;
  t.mock.timers.setTime(Date.now() + 35_000);
  await auto.tick();

  assert.equal(startedCount, 1);
  assert.equal(auto.statusOf(projectId).status, 'running');
  assert.equal(store.getProject(projectId).autoState?.status, 'running');
  assert.deepEqual(eventsAfterWait().map((e) => e.type), ['auto/waiting', 'auto/resumed']);
});

test('4. goalPolicy=optimize with goalReached settles cleanly as goalReached (no duplicate auto/goal_reached or false noProgress) when planner exhausts ideas', async (t) => {
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  t.after(async () => { kernel.dispose(); await store.close(); });

  const projectId = 'p-opt-settle';
  await store.saveProject({
    id: projectId, name: projectId, mode: 'manual', repo: {}, revision: 0,
    counters: { eventSeq: 0, nextNodeSeq: 3, nodes: 1 },
    config: {
      maxRunningNodes: 1, maxNodes: 10, resourcePools: { gpu: 1 }, gpuMode: 'on_demand',
      executionMode: 'local', expertsMode: 'hierarchy',
      auto: { idleCycleLimit: 2, maxCycles: 20 },
    },
  });
  await store.saveNode(projectId, {
    id: 'n-0001', projectId, title: 'verified best', status: 'completed',
    git: { baseCommit: BASE_COMMIT, headCommit: COMMIT_A },
    review: { reviewedHeadCommit: COMMIT_A },
    report: { success: true, summary: 'achieved 95%', metrics: [{ name: 'avg_pct', value: 95 }] },
    timestamps: { createdAt: 1, completedAt: 2 },
  });
  // Also attach a completed gpu_job child to verify Fix 1 + Fix 4 work cleanly together!
  await store.saveNode(projectId, {
    id: 'gpu-0001', projectId, kind: 'gpu_job', parentId: 'n-0001', title: 'bench', status: 'completed',
    timestamps: { createdAt: 1, completedAt: 2 },
  });

  let reviewCalls = 0;
  let stepCalls = 0;
  const auto = createAutoController({
    store, kernel, cluster: null,
    dispatchOnce: async () => ({ started: 0, skipped: [] }),
    orchestrator: {
      pendingCandidateCount: () => 0,
      blockedCandidateCount: () => 0,
      step: async () => {
        stepCalls += 1;
        return { created: [], started: [], errors: [], cycle: { lead: { proposals: [] } } };
      },
      autonomousReview: async (_pid, ctx) => {
        reviewCalls += 1;
        return {
          action: 'achieved',
          sourceId: ctx.sourceId,
          evidence: 'metric:0',
          reason: 'avg_pct=95% >= 90%',
          runId: `rev-${reviewCalls}`,
        };
      },
      cancelProjectRuns: async () => {},
    },
    intervalMs: 60_000,
  });
  t.after(() => auto.dispose());

  await auto.start(projectId, {
    strategy: 'autonomous',
    autonomy: { goal: 'avg_pct >= 90%', goalPolicy: 'optimize', maxRecoveries: 1 },
  });
  // Tick 1: goalCheck marks n-0001 achieved (keeps running because optimize), step 1 yields empty (idleStreak=1).
  await auto.tick();
  assert.equal(auto.statusOf(projectId).status, 'running');
  assert.equal(auto.statusOf(projectId).autonomy.goalReached, true);
  assert.equal(reviewCalls, 1);

  // Tick 2: step 2 yields empty (idleStreak=2 === idleCycleLimit) -> settles cleanly as goalReached without a 2nd review!
  await auto.tick();
  const finalStatus = auto.statusOf(projectId);
  assert.equal(stepCalls, 2);
  assert.equal(reviewCalls, 1, 'must not pay for a second autonomousReview on the already-verified best node');
  assert.equal(finalStatus.status, 'paused');
  assert.equal(finalStatus.pauseReason, 'goalReached');
  const goalReachedEvents = store.pageEvents(projectId, { limit: 500 }).events.filter((e) => e.type === 'auto/goal_reached');
  assert.equal(goalReachedEvents.length, 1, 'must emit auto/goal_reached exactly once for the same best commit');
});

test('5. leadPrompt clarifies proposals vs candidateDecisions and Host rejects declined placeholder titles while persisting decline', async (t) => {
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  t.after(async () => { kernel.dispose(); await store.close(); });

  const projectId = 'p-placeholder';
  await store.saveProject({
    id: projectId, name: projectId, brief: 'optimize gemm', mode: 'manual',
    repo: { path: process.cwd(), worktreeRoot: '/tmp/wt-placeholder', baseBranch: 'main', baseCommit: BASE_COMMIT },
    revision: 0, counters: { eventSeq: 0, nextNodeSeq: 2, nodes: 1 },
    branchReviews: [{ eventKey: 'n-0001:completed:2' }],
    config: {
      maxRunningNodes: 2, maxNodes: 10, resourcePools: { gpu: 1 }, gpuMode: 'on_demand',
      executionMode: 'local', expertsMode: 'hierarchy', migration: { phase: 2 },
      advisor: { maxProposalsPerPass: 3, maxProposalsPerReviewer: 3, acceptMode: 'auto', timeoutSeconds: 60, reviewers: [] },
    },
  });
  kernel.load(projectId);
  await kernel.executor.commit(projectId, {
    actor: { kind: 'human', id: 'test' },
    mutations: [{
      op: 'node.create',
      node: {
        id: 'n-0001', title: 'baseline', prompt: 'baseline work', status: 'completed',
        git: { headCommit: COMMIT_A, baseCommit: BASE_COMMIT },
        report: { summary: 'baseline done', confidence: 0.8 },
        createdBy: 'seed', timestamps: { createdAt: 1, completedAt: 2 },
      },
    }],
  });

  const promptText = leadPromptParts(
    store.getProject(projectId),
    { branchCount: 1, activeBranchCount: 1, groupedTeams: [], escalations: {} },
    [],
    [],
  ).text;
  assert.match(promptText, /NEVER include declined, skipped, or placeholder items/);
  assert.match(promptText, /Use duplicate_of_consumed \(not implemented\)/);

  // Seed a branch candidate and simulate a lead mistakenly returning a "（不选）..." placeholder proposal.
  await store.saveRun(projectId, {
    id: 'run-branch-ph', projectId, role: 'branch', lens: 'n-0001', status: 'completed',
    startedAt: 10, endedAt: 11,
    output: {
      branchId: 'n-0001', health: 'healthy', verified: [], ruledOut: [],
      candidates: [{ title: 'S2 optional tuning', detail: 'try extra S2 tiles', kind: 'idea', priority: 'p2' }],
      escalate: false, reasonCodes: [],
      evidence: [{ nodeId: 'n-0001', field: 'report.summary', quote: 'baseline done' }],
    },
  });

  let leadCalls = 0;
  const orch = createOrchestrator({
    ctx: mockCtx((spec) => {
      if (spec.request.agentPreset !== 'lab-lead') {
        return {
          result: Promise.resolve({ stopReason: 'completed', structured: { analysis: '', starts: [] } }),
          dispose: async () => {},
        };
      }
      leadCalls += 1;
      const q = buildBranchCandidateQueue({
        project: store.getProject(projectId),
        nodes: store.listNodes(projectId),
        runs: store.listRuns(projectId, 500),
      });
      const candidateId = q.pending[0]?.candidateId ?? null;
      return {
        result: Promise.resolve({
          stopReason: 'completed',
          structured: {
            analysis: 'declining S2 candidate',
            proposals: [{
              parentId: 'n-0001',
              candidateId,
              title: '（不选）S2 optional tuning',
              prompt: 'Do not run this optional S2 tuning candidate because average already met target.',
              rationale: 'not selected',
            }],
            candidateDecisions: [],
            needUserDecision: false,
            note: 'declined S2',
          },
        }),
        dispose: async () => {},
      };
    }),
    store, cluster: null, kernel,
    git: { commitWorktree: async () => ({ head: COMMIT_A }), tagCommit: async () => {} },
    runtime: { start: async () => {} },
  });
  t.after(() => orch.dispose());

  assert.equal(orch.pendingCandidateCount(projectId), 1, 'precondition: seeded candidate must be pending before step');
  const res = await orch.step(projectId, 'manual');
  assert.equal(leadCalls, 1, 'lead must have been invoked');
  assert.equal(res.created.length, 0, 'declined placeholder proposal must NEVER materialize a DAG node');
  assert.equal(store.listNodes(projectId).length, 1);
  assert.equal(orch.pendingCandidateCount(projectId), 0, 'rejected declined placeholder must persist decline so pending count drops to 0');
  const updatedProject = store.getProject(projectId);
  const declineEntries = Object.values(updatedProject.candidateDeclines ?? {});
  assert.equal(declineEntries.length, 1);
  assert.equal(declineEntries[0].code, 'not_selected_by_lead');

  // Exact live production repro (l2p002-r3 n-0007): Lead returns 1 valid proposal
  // padded with `{ title: 'placeholder', prompt: 'placeholder', rationale: 'placeholder' }`
  // and other dummy variants -> Host MUST materialize ONLY the real proposal and reject all placeholders!
  await store.saveRun(projectId, {
    id: 'run-branch-ph2', projectId, role: 'branch', lens: 'n-0001', status: 'completed',
    startedAt: 20, endedAt: 21,
    output: {
      branchId: 'n-0001', health: 'healthy', verified: [], ruledOut: [],
      candidates: [{ title: 'LDS input-tile reuse', detail: 'stage inputs in LDS', kind: 'idea', priority: 'p1' }],
      escalate: false, reasonCodes: [],
      evidence: [{ nodeId: 'n-0001', field: 'report.summary', quote: 'baseline done' }],
    },
  });
  let secondPass = false;
  const orch2 = createOrchestrator({
    ctx: mockCtx((spec) => {
      if (spec.request.agentPreset !== 'lab-lead') {
        return {
          result: Promise.resolve({ stopReason: 'completed', structured: { analysis: '', starts: [] } }),
          dispose: async () => {},
        };
      }
      secondPass = true;
      return {
        result: Promise.resolve({
          stopReason: 'completed',
          structured: {
            analysis: 'returning 1 real deep optimization track',
            proposals: [
              {
                parentId: 'n-0001',
                candidateId: '',
                title: 'Track A: LDS input-tile reuse and pipelined MMAC loop',
                prompt: 'Implement shared-memory LDS input staging with double-buffered loads and verify official correctness and latency.',
                rationale: 'Eliminates redundant global loads measured in baseline profiling.',
                needs: [{ key: 'gpu', amount: 1 }],
              },
              {
                parentId: 'n-0001',
                candidateId: '',
                title: 'placeholder',
                prompt: 'placeholder',
                rationale: 'placeholder',
              },
              {
                parentId: 'n-0001',
                candidateId: '',
                title: 'Dummy proposal 2',
                prompt: 'no-op',
                rationale: 'none',
              },
              {
                parentId: 'n-0001',
                candidateId: '',
                title: '占位符',
                prompt: '占位符',
                rationale: '无',
              },
            ],
            candidateDecisions: [],
            needUserDecision: false,
          },
        }),
        dispose: async () => {},
      };
    }),
    store, cluster: null, kernel,
    git: { commitWorktree: async () => ({ head: COMMIT_A }), tagCommit: async () => {} },
    runtime: { start: async () => {} },
  });
  t.after(() => orch2.dispose());

  const res2 = await orch2.step(projectId, 'manual');
  assert.equal(secondPass, true);
  assert.equal(res2.created.length, 1, 'must materialize ONLY the 1 valid proposal and reject all bare placeholder/dummy items');
  const createdNodes = store.listNodes(projectId).filter((n) => n.id !== 'n-0001');
  assert.equal(createdNodes.length, 1);
  assert.match(createdNodes[0].title, /LDS input-tile reuse/);
});

test('6. autonomousReview accepts verified achieved with non-blocking caveats in blockers, excludes gpu_job from recent, and explains Host rejections', async (t) => {
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  t.after(async () => { kernel.dispose(); await store.close(); });

  const projectId = 'p-review-blockers';
  const generation = Date.now() - 1000;
  await store.saveProject({
    id: projectId, name: projectId, brief: 'optimize MoE GEMM', mode: 'auto',
    controllerSessionId: 'ctrl',
    repo: { path: process.cwd(), worktreeRoot: '/tmp/wt-rev', baseBranch: 'main', baseCommit: BASE_COMMIT },
    revision: 0, counters: { eventSeq: 0, nextNodeSeq: 5, nodes: 3 },
    autoState: {
      strategy: 'autonomous', startedAt: generation, status: 'running',
      autonomy: { goal: 'avg >= 90%, attach PMC caveat for any single case < 85%', goalPolicy: 'stop', maxRecoveries: 4 },
    },
    config: {
      maxRunningNodes: 4, maxNodes: 20, resourcePools: { gpu: 1 }, gpuMode: 'on_demand',
      executionMode: 'local', expertsMode: 'hierarchy',
      auto: { maxTokens: 1_000_000 },
      advisor: { acceptMode: 'auto', reviewers: [] },
    },
  });
  kernel.load(projectId);
  await kernel.executor.commit(projectId, {
    actor: { kind: 'human', id: 'test' },
    mutations: [
      {
        op: 'node.create',
        node: {
          id: 'n-0001', title: 'baseline', status: 'completed',
          git: { baseCommit: BASE_COMMIT, headCommit: COMMIT_A },
          report: { success: false, summary: 'avg 68%' },
          timestamps: { createdAt: 1, completedAt: 10 },
        },
      },
      {
        op: 'node.create',
        node: {
          id: 'n-0002', parentId: 'n-0001', title: 'S2 opt achieved', status: 'completed',
          git: { baseCommit: COMMIT_A, headCommit: COMMIT_B },
          report: {
            success: true,
            summary: 'avg 96.22% >= 90%',
            metrics: [{ name: 'avg_pct', value: '96.22', unit: '%' }],
            blockers: ['S3 single-case 60.84% < 85% explained with PMC bandwidth bound'],
          },
          timestamps: { createdAt: 20, completedAt: 30 },
        },
      },
      {
        op: 'node.create',
        node: {
          id: 'gpu-0001', kind: 'gpu_job', parentId: 'n-0001', title: 'HIP sanity probe', status: 'failed',
          error: { code: 'gpu_job_failed', message: 'HIP error: invalid device function' },
          timestamps: { createdAt: 25, completedAt: 29 },
        },
      },
    ],
  });

  let reviewOutput = {
    action: 'achieved', sourceId: 'n-0002', scope: 'internal',
    reason: 'avg 96.22% >= 90% and S3 caveat is documented with PMC',
    title: '', prompt: '', evidence: 'metric:0',
  };
  const orch = createOrchestrator({
    ctx: mockCtx(() => ({
      result: Promise.resolve({ stopReason: 'completed', structured: reviewOutput }),
      dispose: async () => {},
    })),
    store, cluster: null, kernel,
    git: { commitWorktree: async () => ({ head: COMMIT_B }), tagCommit: async () => {} },
    runtime: { start: async () => {} },
  });
  t.after(() => orch.dispose());

  const accepted = await orch.autonomousReview(projectId, { reason: 'goalCheck', sourceId: 'n-0002', attempt: 1, generation });
  assert.equal(accepted.action, 'achieved', 'verified achieved with non-blocking caveats in blockers must be accepted');
  assert.equal(accepted.evidence, 'metric:0');

  const run = store.getRun(projectId, accepted.runId);
  assert.deepEqual(
    run.inputSnapshot.recent.map((r) => r.id),
    ['n-0001'],
    'inputSnapshot.recent must exclude transient gpu_job child nodes',
  );

  // When Host DOES reject achieved (e.g. invalid evidence key), reason must explain the specific guard failure.
  reviewOutput = { ...reviewOutput, evidence: 'metric:99' };
  const rejected = await orch.autonomousReview(projectId, { reason: 'goalCheck', sourceId: 'n-0002', attempt: 1, generation });
  assert.equal(rejected.action, 'continue');
  assert.match(rejected.reason, /引用的证据键在节点证据列表中不存在/);
});

test('7. leadDeclineStructureKey ignores running wip_checkpoint commits and zero-proposal deferred_by_pass_limit persists until DAG changes', async (t) => {
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  t.after(async () => { kernel.dispose(); await store.close(); });

  // Unit check: wip_checkpoint updating headCommit on a running node must NOT change leadDeclineStructureKey!
  const cand = { candidateId: 'cand:n-0001:branch:idea:abc:0', branchId: 'n-0001', sourceNodeId: null };
  const beforeWip = [
    { id: 'n-0001', status: 'completed', git: { headCommit: COMMIT_A } },
    { id: 'n-0002', status: 'running', git: { headCommit: COMMIT_A } },
  ];
  const afterWip = [
    { id: 'n-0001', status: 'completed', git: { headCommit: COMMIT_A } },
    { id: 'n-0002', status: 'running', git: { headCommit: COMMIT_B } },
  ];
  const afterComplete = [
    { id: 'n-0001', status: 'completed', git: { headCommit: COMMIT_A } },
    { id: 'n-0002', status: 'completed', git: { headCommit: COMMIT_B } },
  ];
  assert.equal(
    leadDeclineStructureKey(cand, beforeWip),
    leadDeclineStructureKey(cand, afterWip),
    'wip_checkpoint on a running node must not prematurely expire lead candidate declines',
  );
  assert.notEqual(
    leadDeclineStructureKey(cand, beforeWip),
    leadDeclineStructureKey(cand, afterComplete),
    'completing the running node must expire the lead decline so lead can reconsider',
  );

  // Integration check: lead returning proposals:[] + deferred_by_pass_limit persists decline and prevents back-to-back spin!
  const projectId = 'p-defer-spin';
  await store.saveProject({
    id: projectId, name: projectId, brief: 'optimize kernel', mode: 'manual',
    repo: { path: process.cwd(), worktreeRoot: '/tmp/wt-defer', baseBranch: 'main', baseCommit: BASE_COMMIT },
    revision: 0, counters: { eventSeq: 0, nextNodeSeq: 3, nodes: 2 },
    branchReviews: [{ eventKey: 'n-0001:completed:2' }],
    config: {
      maxRunningNodes: 4, maxNodes: 20, resourcePools: { gpu: 1 }, gpuMode: 'on_demand',
      executionMode: 'local', expertsMode: 'hierarchy', migration: { phase: 2 },
      advisor: { maxProposalsPerPass: 3, maxProposalsPerReviewer: 3, acceptMode: 'auto', timeoutSeconds: 60, reviewers: [] },
    },
  });
  kernel.load(projectId);
  await kernel.executor.commit(projectId, {
    actor: { kind: 'human', id: 'test' },
    mutations: [
      {
        op: 'node.create',
        node: {
          id: 'n-0001', title: 'baseline', prompt: 'baseline work', status: 'completed',
          git: { headCommit: COMMIT_A, baseCommit: BASE_COMMIT },
          report: { summary: 'baseline done', confidence: 0.8 },
          createdBy: 'seed', timestamps: { createdAt: 1, completedAt: 2 },
        },
      },
      {
        op: 'node.create',
        node: {
          id: 'n-0002', parentId: 'n-0001', title: 'in flight', prompt: 'running work', status: 'running',
          git: { headCommit: COMMIT_A, baseCommit: COMMIT_A },
          needs: { gpu: 0 }, requestedGpu: 1, createdBy: 'lab-lead', timestamps: { createdAt: 3, startedAt: 4 },
        },
      },
    ],
  });
  await store.saveRun(projectId, {
    id: 'run-branch-defer', projectId, role: 'branch', lens: 'n-0001', status: 'completed',
    startedAt: 10, endedAt: 11,
    output: {
      branchId: 'n-0001', health: 'healthy', verified: [], ruledOut: [],
      candidates: [{ title: 'wait for n-0002 then consolidate', detail: 'final check', kind: 'idea', priority: 'p2' }],
      escalate: false, reasonCodes: [],
      evidence: [{ nodeId: 'n-0001', field: 'report.summary', quote: 'baseline done' }],
    },
  });

  let leadCalls = 0;
  const orch = createOrchestrator({
    ctx: mockCtx((spec) => {
      if (spec.request.agentPreset !== 'lab-lead') {
        return { result: Promise.resolve({ stopReason: 'completed', structured: { analysis: '', starts: [] } }), dispose: async () => {} };
      }
      leadCalls += 1;
      const q = buildBranchCandidateQueue({
        project: store.getProject(projectId),
        nodes: store.listNodes(projectId),
        runs: store.listRuns(projectId, 500),
      });
      return {
        result: Promise.resolve({
          stopReason: 'completed',
          structured: {
            analysis: 'Waiting for running n-0002 before consolidation.',
            proposals: [],
            candidateDecisions: q.pending.map((c) => ({
              candidateId: c.candidateId,
              decision: 'deferred_by_pass_limit',
              reason: 'depends on running n-0002',
            })),
            needUserDecision: false,
            note: 'waiting on n-0002',
          },
        }),
        dispose: async () => {},
      };
    }),
    store, cluster: null, kernel,
    git: { commitWorktree: async () => ({ head: COMMIT_A }), tagCommit: async () => {} },
    runtime: { start: async () => {} },
  });
  t.after(() => orch.dispose());

  assert.equal(orch.pendingCandidateCount(projectId), 1);
  await orch.step(projectId, 'manual');
  assert.equal(leadCalls, 1);
  assert.equal(orch.pendingCandidateCount(projectId), 0, 'zero-proposal deferred_by_pass_limit must settle pending queue until DAG changes');

  // Simulate wip_checkpoint updating n-0002.git.headCommit while still running -> must STILL stay declined!
  const runningN2 = store.getNode(projectId, 'n-0002');
  await store.saveNode(projectId, { ...runningN2, git: { ...runningN2.git, headCommit: COMMIT_B } });
  assert.equal(orch.pendingCandidateCount(projectId), 0, 'wip_checkpoint commit update must not re-wake lead');

  // Completing n-0002 -> expires decline so lead wakes with fresh evidence!
  await store.saveNode(projectId, { ...runningN2, status: 'completed', git: { ...runningN2.git, headCommit: COMMIT_C }, timestamps: { ...runningN2.timestamps, completedAt: 50 } });
  assert.equal(orch.pendingCandidateCount(projectId), 1, 'completing running node must re-open deferred candidate');
});

test('8. schedulerPrompt clarifies per-node git worktree isolation so parallel siblings are not held back', () => {
  const project = {
    id: 'p-sched-iso',
    config: { gpuMode: 'on_demand', executionMode: 'local', maxRunningNodes: 4, resourcePools: { gpu: 1 } },
  };
  const prompt = schedulerPrompt(project, { planned: [], running: [], resources: { pools: { gpu: 1 }, held: { gpu: 0 } } });
  assert.match(prompt, /Worktree isolation: every experiment node executes in its own isolated git worktree/);
  assert.match(prompt, /do NOT hold back parallel siblings/);
});

test('9. goalPolicy=stop cancels leftover running sibling nodes when goalReached pauses, while optimize keeps them running', async (t) => {
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  t.after(async () => { kernel.dispose(); await store.close(); });

  const projectId = 'p-goal-cancel-siblings';
  await store.saveProject({
    id: projectId, name: projectId, mode: 'manual', repo: {}, revision: 0,
    counters: { eventSeq: 0, nextNodeSeq: 5, nodes: 3 },
    config: {
      maxRunningNodes: 4, maxNodes: 20, resourcePools: { gpu: 1 }, gpuMode: 'on_demand',
      executionMode: 'local', expertsMode: 'hierarchy',
    },
  });
  await store.saveNode(projectId, {
    id: 'n-0001', projectId, title: 'winner', status: 'completed',
    git: { baseCommit: BASE_COMMIT, headCommit: COMMIT_A },
    report: { success: true, summary: 'goal met 96%', metrics: [{ name: 'avg', value: '96' }] },
    timestamps: { createdAt: 1, completedAt: 10 },
  });
  await store.saveNode(projectId, {
    id: 'n-0002', projectId, parentId: 'n-0001', title: 'parallel branch A', status: 'running',
    timestamps: { createdAt: 2, startedAt: 3 },
  });
  await store.saveNode(projectId, {
    id: 'gpu-0002', projectId, kind: 'gpu_job', parentId: 'n-0002', title: 'child gpu job', status: 'running',
    timestamps: { createdAt: 4, startedAt: 4 },
  });

  const cancelled = [];
  const auto = createAutoController({
    store, kernel, cluster: null,
    runtime: {
      cancel: async (pid, nid, opts) => { cancelled.push({ pid, nid, reason: opts?.reason }); },
    },
    dispatchOnce: async () => ({ started: 0, skipped: [] }),
    orchestrator: {
      pendingCandidateCount: () => 0,
      blockedCandidateCount: () => 0,
      step: async () => ({ created: [], started: [], errors: [] }),
      autonomousReview: async (_pid, ctx) => ({
        action: 'achieved', sourceId: ctx.sourceId, evidence: 'metric:0', reason: 'avg 96% >= 90%', runId: 'rev-1',
      }),
      cancelProjectRuns: async () => {},
    },
    intervalMs: 60_000,
  });
  t.after(() => auto.dispose());

  await auto.start(projectId, {
    strategy: 'autonomous',
    autonomy: { goal: 'avg >= 90%', goalPolicy: 'stop', maxRecoveries: 2 },
  });
  await auto.tick();
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(auto.statusOf(projectId).status, 'paused');
  assert.equal(auto.statusOf(projectId).pauseReason, 'goalReached');
  assert.deepEqual(
    cancelled.map((c) => c.nid),
    ['n-0002'],
    'goalPolicy=stop must cancel leftover running experiment siblings (and never directly cancel bestNodeId or gpu_job)',
  );
});

test('10. Audit P0-03, P1-06, P1-07, P2-05: context-aware placeholder filter accepts real short proposals, blocks dummy variants across recovery, preserves unrelated pending candidates, and never burns maxProposalsPerPass', async (t) => {
  // --- P0-03: Legitimate short proposals MUST NOT be falsely flagged as placeholders ---
  assert.equal(
    isPlaceholderProposal('No-op', 'Eliminate redundant no-op epilogue instructions in HIP kernel and verify with kb-eval', 'Cuts register pressure'),
    false,
    'ambiguous short title "No-op" with executable HIP prompt must be ACCEPTED',
  );
  assert.equal(
    isPlaceholderProposal('Skip', 'Skip redundant host sync in HIP forward kernel and benchmark', 'Reduces launch latency'),
    false,
    'ambiguous short title "Skip" with executable HIP prompt must be ACCEPTED',
  );
  assert.equal(
    isPlaceholderProposal('Skip', 'Skip redundant HIP sync', ''),
    false,
    'H6: short (< 40 chars) actionable prompt with ambiguous title "Skip" and empty rationale must be ACCEPTED',
  );
  assert.equal(
    isPlaceholderProposal('No-op', 'Drop no-op barrier', ''),
    false,
    'H6: short (< 40 chars) actionable prompt with ambiguous title "No-op" and empty rationale must be ACCEPTED',
  );
  assert.equal(
    isPlaceholderProposal('Fuse bias and GELU', 'Fuse bias and GELU', 'Fuse bias and GELU'),
    false,
    'legitimate 3-field equal optimization proposal must be ACCEPTED',
  );

  // --- P1-07 & H7: Explicit dummy / numbered / compound placeholder variants MUST be rejected ---
  assert.equal(isPlaceholderProposal('dummy entry', 'not applicable', 'n/a'), true);
  assert.equal(isPlaceholderProposal('placeholder (2)', 'placeholder (2)', 'placeholder'), true);
  assert.equal(isPlaceholderProposal('placeholder', 'placeholder', 'placeholder'), true);
  assert.equal(isPlaceholderProposal('No-op', 'no-op', 'none'), true);
  assert.equal(isPlaceholderProposal('dummy placeholder', 'dummy placeholder', ''), true, 'H7: compound "dummy placeholder" must be REJECTED');
  assert.equal(isPlaceholderProposal('placeholder - do not run', 'placeholder - do not run', ''), true, 'H7: compound "placeholder - do not run" must be REJECTED');
  assert.equal(isPlaceholderProposal('Optimize GEMM', 'placeholder - do not run', 'unused slot'), true, 'H7: compound placeholder prompt must be REJECTED regardless of title');
  assert.equal(isPlaceholderProposal('占位符 - 不执行', '占位符 - 请勿执行', ''), true, 'H7: Chinese compound placeholder must be REJECTED');

  // recovery-node.js shares the exact same validator and rejects dummy variants!
  const mockRecProj = {
    id: 'p-rec-ph',
    revision: 1,
    mode: 'auto',
    repo: { path: '/tmp/repo', baseCommit: BASE_COMMIT },
    config: { resourcePools: { gpu: 1 }, maxNodes: 20 },
    autoState: { strategy: 'autonomous', status: 'running', startedAt: 10, autonomy: { recoveries: 1, maxRecoveries: 6 } },
  };
  const createRec = recoveryNodeCreator({
    store: {
      withProjectLock: async (_id, fn) => fn(),
      listNodes: () => [{ id: 'n-0001', status: 'completed', git: { headCommit: COMMIT_A, baseCommit: BASE_COMMIT } }],
    },
    kernel: { executor: { ensureRecoveredLocked: async () => {} } },
    git: {},
    requireProject: () => mockRecProj,
    normalizeNeeds: (needs) => ({ needs: needs ?? {} }),
    createChild: async () => { throw new Error('placeholder recovery must never create child node'); },
  });
  for (const bad of [
    { title: 'dummy entry', prompt: 'not applicable', reason: 'n/a' },
    { title: 'placeholder (2)', prompt: 'placeholder (2)', reason: 'placeholder' },
  ]) {
    await assert.rejects(
      () => createRec('p-rec-ph', { generation: 10, attempt: 1, sourceId: 'n-0001', kind: 'alternative', ...bad, isCurrent: () => true }),
      (err) => err?.code === 'bad_request' && /placeholder/i.test(err.message),
      `recoveryNodeCreator must reject placeholder variant ${JSON.stringify(bad)}`,
    );
  }

  // --- Integration tests via real orchestrator.step for P0-03, P1-06, P2-05 ---
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  t.after(async () => { kernel.dispose(); await store.close(); });

  const projectId = 'p-ph-audit';
  await store.saveProject({
    id: projectId, name: projectId, brief: 'optimize HIP kernel', mode: 'manual',
    repo: { path: process.cwd(), worktreeRoot: '/tmp/wt-ph-audit', baseBranch: 'main', baseCommit: BASE_COMMIT },
    revision: 0, counters: { eventSeq: 0, nextNodeSeq: 2, nodes: 1 },
    branchReviews: [{ eventKey: 'n-0001:completed:2' }],
    config: {
      maxRunningNodes: 4, maxNodes: 20, resourcePools: { gpu: 2 }, gpuMode: 'on_demand',
      executionMode: 'local', expertsMode: 'hierarchy', migration: { phase: 2 },
      advisor: { maxProposalsPerPass: 3, maxProposalsPerReviewer: 3, acceptMode: 'auto', timeoutSeconds: 60, reviewers: [] },
    },
  });
  kernel.load(projectId);
  await kernel.executor.commit(projectId, {
    actor: { kind: 'human', id: 'test' },
    mutations: [{
      op: 'node.create',
      node: {
        id: 'n-0001', title: 'baseline', prompt: 'baseline', status: 'completed',
        git: { headCommit: COMMIT_A, baseCommit: BASE_COMMIT },
        report: { summary: 'baseline ok', confidence: 0.8 },
        createdBy: 'seed', timestamps: { createdAt: 1, completedAt: 2 },
      },
    }],
  });
  await store.saveRun(projectId, {
    id: 'run-branch-p106', projectId, role: 'branch', lens: 'n-0001', status: 'completed',
    startedAt: 10, endedAt: 11,
    output: {
      branchId: 'n-0001', health: 'healthy', verified: [], ruledOut: [],
      candidates: [{ title: 'Shared-memory WMMA tiling', detail: 'stage tiles in LDS', kind: 'idea', priority: 'p1' }],
      escalate: false, reasonCodes: [],
      evidence: [{ nodeId: 'n-0001', field: 'report.summary', quote: 'baseline ok' }],
    },
  });

  // P1-06: Placeholder WITHOUT candidateId MUST NOT inherit or decline pending candidate via lineage!
  let leadPayload = {
    analysis: 'bad placeholder only',
    proposals: [{
      parentId: 'n-0001',
      candidateId: '',
      title: 'placeholder (2)',
      prompt: 'not applicable',
      rationale: 'n/a',
    }],
    candidateDecisions: [],
    needUserDecision: false,
  };
  const orch = createOrchestrator({
    ctx: mockCtx((spec) => {
      if (spec.request.agentPreset !== 'lab-lead') {
        return { result: Promise.resolve({ stopReason: 'completed', structured: { analysis: '', starts: [] } }), dispose: async () => {} };
      }
      return { result: Promise.resolve({ stopReason: 'completed', structured: leadPayload }), dispose: async () => {} };
    }),
    store, cluster: null, kernel,
    git: { commitWorktree: async () => ({ head: COMMIT_A }), tagCommit: async () => {} },
    runtime: { start: async () => {} },
  });
  t.after(() => orch.dispose());

  assert.equal(orch.pendingCandidateCount(projectId), 1);
  const p106Res = await orch.step(projectId, 'manual');
  assert.equal(p106Res.created.length, 0);
  assert.equal(orch.pendingCandidateCount(projectId), 1, 'P1-06: unattributed placeholder must NOT decline unrelated pending candidate');
  assert.equal(Object.keys(store.getProject(projectId).candidateDeclines ?? {}).length, 0);

  // P2-05 + P0-03: With maxProposalsPerPass=1, [placeholder, validShort] MUST materialize the valid proposal (not exhaust quota on placeholder)!
  const curProj = store.getProject(projectId);
  await store.saveProject({
    ...curProj,
    config: { ...curProj.config, advisor: { ...curProj.config.advisor, maxProposalsPerPass: 1 } },
  });
  leadPayload = {
    analysis: 'quota test with placeholder first',
    proposals: [
      { parentId: 'n-0001', candidateId: '', title: 'dummy entry', prompt: 'not applicable', rationale: 'n/a' },
      { parentId: 'n-0001', candidateId: '', title: 'Fuse bias and GELU', prompt: 'Fuse bias and GELU', rationale: 'Fuse bias and GELU', needs: [{ key: 'gpu', amount: 1 }] },
    ],
    candidateDecisions: [],
    needUserDecision: false,
  };
  const p205Res = await orch.step(projectId, 'manual');
  assert.equal(p205Res.created.length, 1, 'P2-05: placeholder before valid proposal must NOT burn maxProposalsPerPass=1 quota');
  assert.equal(store.getNode(projectId, p205Res.created[0]).title, 'Fuse bias and GELU');

  // P0-03 end-to-end: Lead returns "No-op" and "Skip" with executable HIP prompts -> BOTH materialize cleanly!
  await store.saveRun(projectId, {
    id: 'run-branch-p003', projectId, role: 'branch', lens: 'n-0001', status: 'completed',
    startedAt: 20, endedAt: 21,
    output: {
      branchId: 'n-0001', health: 'healthy', verified: [], ruledOut: [],
      candidates: [
        { title: 'Remove epilogue no-op ops', detail: 'trim register spill', kind: 'idea', priority: 'p1' },
        { title: 'Skip redundant host sync', detail: 'reduce launch overhead', kind: 'idea', priority: 'p1' },
      ],
      escalate: false, reasonCodes: [],
      evidence: [{ nodeId: 'n-0001', field: 'report.summary', quote: 'baseline ok' }],
    },
  });
  const curProj2 = store.getProject(projectId);
  await store.saveProject({
    ...curProj2,
    config: { ...curProj2.config, advisor: { ...curProj2.config.advisor, maxProposalsPerPass: 3 } },
  });
  leadPayload = {
    analysis: 'two short-titled real HIP proposals',
    proposals: [
      { parentId: 'n-0001', candidateId: '', title: 'No-op', prompt: 'Eliminate redundant no-op epilogue instructions in HIP kernel and benchmark with kb-eval', rationale: 'Cuts register pressure', needs: [{ key: 'gpu', amount: 1 }] },
      { parentId: 'n-0001', candidateId: '', title: 'Skip', prompt: 'Skip redundant host sync in HIP forward kernel and benchmark', rationale: 'Reduces launch overhead', needs: [{ key: 'gpu', amount: 1 }] },
    ],
    candidateDecisions: [],
    needUserDecision: false,
  };
  const p003Res = await orch.step(projectId, 'manual');
  assert.equal(p003Res.created.length, 2, 'P0-03: short-titled real HIP proposals "No-op" and "Skip" must both materialize');
});
