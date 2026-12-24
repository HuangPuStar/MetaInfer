import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { openStore } from '../host/store.js';
import { createKernel } from '../host/kernel/instance.js';
import { createAutoController } from '../host/auto.js';
import { createOrchestrator } from '../host/orchestrator.js';
import { createEventsAndObservers } from '../host/lab/events-and-observers.js';
import { buildBranchCandidateQueue } from '../host/experts/candidates.js';
import { chiefPrompt, leadPromptParts } from '../host/experts/planning.js';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const GOOD_COMMIT = 'a'.repeat(40);
const BASE_COMMIT = 'b'.repeat(40);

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

test('1. auto does not trigger planning storm on leftover candidates while all worker slots are occupied', async (t) => {
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  t.after(async () => { kernel.dispose(); await store.close(); });

  await store.saveProject({
    id: 'p-full-slot', name: 'p-full-slot', mode: 'manual', repo: {}, revision: 0,
    counters: { eventSeq: 0, nextNodeSeq: 3, nodes: 2 },
    config: {
      maxRunningNodes: 1, maxNodes: 10, resourcePools: { gpu: 1 }, gpuMode: 'on_demand',
      executionMode: 'local', expertsMode: 'hierarchy',
      planning: { minRemainingMs: 1_000, planLatencyMs: 1_000, safetyFactor: 0.1, debounceMs: 0, minGapMs: 0 },
    },
  });
  await store.saveNode('p-full-slot', {
    id: 'n-0001', projectId: 'p-full-slot', title: 'root', status: 'completed',
    git: { headCommit: GOOD_COMMIT }, review: { reviewedHeadCommit: GOOD_COMMIT },
    timestamps: { createdAt: 1, completedAt: 2 },
  });
  await store.saveNode('p-full-slot', {
    id: 'n-0002', projectId: 'p-full-slot', parentId: 'n-0001', title: 'running exp', status: 'running',
    needs: { gpu: 0 }, requestedGpu: 1, resourcesHeld: { gpu: 0 },
    timestamps: { createdAt: 3, startedAt: 4 },
  });

  let steps = 0;
  const auto = createAutoController({
    store, kernel, cluster: null,
    dispatchOnce: async () => ({ started: 0, skipped: [] }),
    orchestrator: {
      pendingCandidateCount: () => 2,
      blockedCandidateCount: () => 1,
      step: async () => { steps += 1; return { created: [], started: [], errors: [] }; },
    },
    intervalMs: 60_000,
  });
  t.after(() => auto.dispose());

  await auto.start('p-full-slot');
  await auto.tick();
  await auto.tick();
  assert.equal(steps, 0, 'must not call orchestrator.step() when maxRunningNodes=1 is occupied');

  // Raising maxRunningNodes to 4 frees 3 worker slots -> pendingCandidates must immediately plan!
  const proj = store.getProject('p-full-slot');
  await store.saveProject({ ...proj, config: { ...proj.config, maxRunningNodes: 4 } });
  await auto.tick();
  assert.equal(steps, 1, 'must plan immediately when free worker slots exist');
});

test('2. explicit lead candidate declines stop re-planning on unchanged DAG and expire when DAG changes', async (t) => {
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  t.after(async () => { kernel.dispose(); await store.close(); });

  const projectId = 'p-declines';
  await store.saveProject({
    id: projectId, name: projectId, brief: 'optimize kernel', mode: 'manual',
    repo: { path: process.cwd(), worktreeRoot: '/tmp/wt-declines', baseBranch: 'main', baseCommit: BASE_COMMIT },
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
          git: { headCommit: GOOD_COMMIT, baseCommit: BASE_COMMIT },
          report: { summary: 'baseline done', confidence: 0.8 },
          createdBy: 'seed', timestamps: { createdAt: 1, completedAt: 2 },
        },
      },
      {
        op: 'node.create',
        node: {
          id: 'n-0002', parentId: 'n-0001', title: 'in flight', prompt: 'running work', status: 'planned',
          priority: { class: 'p2', score: 0 },
          needs: { gpu: 0 }, requestedGpu: 1, resourcesHeld: { gpu: 0 },
          createdBy: 'lab-lead', timestamps: { createdAt: 3 },
        },
      },
    ],
  });
  await store.saveRun(projectId, {
    id: 'run-branch-1', projectId, role: 'branch', lens: 'n-0001', status: 'completed',
    startedAt: 10, endedAt: 11,
    output: {
      branchId: 'n-0001', health: 'healthy', verified: [], ruledOut: [],
      candidates: [
        { kind: 'optimization', title: 'dup of running n-0002', priority: 'p2' },
        { kind: 'escalation', title: 'relax target threshold', priority: 'p2' },
      ],
      escalate: false, reasonCodes: [],
      evidence: [{ nodeId: 'n-0001', field: 'report.summary', quote: 'baseline done' }],
    },
  });

  let leadCalls = 0;
  const ctx = mockCtx((spec) => {
    const preset = spec.request.agentPreset;
    if (preset === 'lab-lead') {
      leadCalls += 1;
      const q = buildBranchCandidateQueue({
        project: store.getProject(projectId),
        nodes: store.listNodes(projectId),
        runs: store.listRuns(projectId, 500),
      });
      const dupCand = q.pending.find((c) => c.kind === 'optimization');
      const escCand = q.pending.find((c) => c.kind === 'escalation');
      return {
        result: Promise.resolve({
          stopReason: 'completed',
          structured: {
            analysis: 'Both candidates declined for now.',
            needUserDecision: false,
            proposals: [],
            candidateDecisions: [
              { candidateId: dupCand.candidateId, decision: 'duplicate_of_consumed', reason: 'already merged into n-0002' },
              { candidateId: escCand.candidateId, decision: 'needs_human_scope_decision', reason: 'wait until n-0002 finishes' },
            ],
          },
        }),
        dispose: async () => {},
      };
    }
    return { result: Promise.resolve({ stopReason: 'completed', structured: { analysis: '', starts: [] } }), dispose: async () => {} };
  });

  const orch = createOrchestrator({
    ctx, store, cluster: null, kernel,
    git: { commitWorktree: async () => ({ head: GOOD_COMMIT }), tagCommit: async () => {} },
    runtime: { start: async () => {} },
  });
  t.after(() => orch.dispose());

  assert.equal(orch.pendingCandidateCount(projectId), 2);
  const first = await orch.step(projectId, 'manual');
  assert.deepEqual(first.errors, []);
  assert.equal(leadCalls, 1);
  assert.equal(orch.pendingCandidateCount(projectId), 0, 'declined candidates must leave pending queue');
  assert.equal(orch.blockedCandidateCount(projectId), 0, 'declined candidates must not appear as structural blocks');

  // Starting n-0002 (planned -> running) produces no new evidence yet and MUST NOT prematurely expire declines!
  const n2Planned = store.getNode(projectId, 'n-0002');
  await store.saveNode(projectId, {
    ...n2Planned, status: 'running', timestamps: { ...(n2Planned.timestamps ?? {}), startedAt: 20 },
  });
  assert.equal(orch.pendingCandidateCount(projectId), 0, 'planned -> running transition must not expire lead declines');

  // Second step on unchanged DAG must NOT invoke lead again!
  const second = await orch.step(projectId, 'manual');
  assert.deepEqual(second.errors, []);
  assert.equal(leadCalls, 1, 'must not re-run lead when all remaining candidates were explicitly declined on same DAG');
  assert.match(second.cycle.candidates.skipReason, /declined by lead/);

  // Once n-0002 completes, the DAG changes -> needs_human_scope_decision expires, duplicate_of_consumed stays dismissed!
  const n2 = store.getNode(projectId, 'n-0002');
  await store.saveNode(projectId, {
    ...n2, status: 'completed', git: { ...(n2.git ?? {}), headCommit: 'c'.repeat(40) },
    timestamps: { ...(n2.timestamps ?? {}), completedAt: 50 },
  });
  const afterQueue = buildBranchCandidateQueue({
    project: store.getProject(projectId),
    nodes: store.listNodes(projectId),
    runs: store.listRuns(projectId, 500),
  });
  assert.equal(afterQueue.pendingCount, 1, 'non-duplicate decline must expire when DAG changes');
  assert.equal(afterQueue.declinedCount, 1, 'duplicate_of_consumed must remain dismissed');
  assert.equal(afterQueue.pending[0].title, 'relax target threshold');
});

test('3. orchestrator skips LLM scheduler call when maxRunningNodes is full', async (t) => {
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  t.after(async () => { kernel.dispose(); await store.close(); });

  const projectId = 'p-sched-skip';
  await store.saveProject({
    id: projectId, name: projectId, brief: 'skip scheduler when full', mode: 'manual',
    repo: { path: process.cwd(), worktreeRoot: '/tmp/wt-sched', baseBranch: 'main', baseCommit: BASE_COMMIT },
    revision: 0, counters: { eventSeq: 0, nextNodeSeq: 3, nodes: 2 },
    branchReviews: [],
    config: { maxRunningNodes: 1, maxNodes: 10, resourcePools: { gpu: 1 }, gpuMode: 'on_demand', executionMode: 'local', expertsMode: 'hierarchy' },
  });
  kernel.load(projectId);
  await kernel.executor.commit(projectId, {
    actor: { kind: 'human', id: 'test' },
    mutations: [
      { op: 'node.create', node: { id: 'n-0001', title: 'running', status: 'running', needs: { gpu: 0 }, resourcesHeld: { gpu: 0 }, timestamps: { createdAt: 1, startedAt: 2 } } },
      { op: 'node.create', node: { id: 'n-0002', title: 'queued', status: 'planned', priority: { class: 'p2', score: 0 }, needs: { gpu: 0 }, timestamps: { createdAt: 3 } } },
    ],
  });

  let schedulerCalls = 0;
  const ctx = mockCtx((spec) => {
    if (spec.request.agentPreset === 'lab-scheduler') schedulerCalls += 1;
    return { result: Promise.resolve({ stopReason: 'completed', structured: { analysis: '', starts: [] } }), dispose: async () => {} };
  });
  const orch = createOrchestrator({
    ctx, store, cluster: null, kernel,
    git: { commitWorktree: async () => ({ head: GOOD_COMMIT }), tagCommit: async () => {} },
    runtime: { start: async () => {} },
  });
  t.after(() => orch.dispose());

  const res = await orch.step(projectId, 'manual');
  assert.deepEqual(res.errors, []);
  assert.equal(schedulerCalls, 0, 'must not spend tokens calling LLM scheduler with 0 free worker slots');
  assert.ok(res.skipped.some((row) => row.stage === 'scheduler' && /no free worker slots/i.test(row.reason)), JSON.stringify(res.skipped));
});

test('4. auto.resume refuses no-op maxNodes resume and skips redundant goalCheck after raising maxNodes', async (t) => {
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  t.after(async () => { kernel.dispose(); await store.close(); });

  const projectId = 'p-maxnodes-resume';
  await store.saveProject({
    id: projectId, name: projectId, brief: 'Reach 90%', mode: 'manual',
    repo: { path: process.cwd(), baseBranch: 'main', baseCommit: BASE_COMMIT },
    revision: 0, counters: { eventSeq: 0, nextNodeSeq: 4, nodes: 3 },
    config: { maxRunningNodes: 1, maxNodes: 2, resourcePools: {}, auto: { maxCycles: 10, idleCycleLimit: 5 } },
  });
  kernel.load(projectId);
  await store.saveNode(projectId, {
    id: 'n-0000', projectId, title: 'older root', status: 'completed', currentAttempt: 1,
    git: { headCommit: 'd'.repeat(40), baseCommit: BASE_COMMIT },
    report: { success: true, summary: 'root 81.9% < 90%', metrics: [{ name: 'avg', value: '81.9', unit: '%' }] },
    timestamps: { createdAt: 1, completedAt: 1 },
  });
  await store.saveNode(projectId, {
    id: 'n-0001', projectId, parentId: 'n-0000', title: 'calib', status: 'completed', currentAttempt: 1,
    git: { headCommit: GOOD_COMMIT, baseCommit: 'd'.repeat(40) },
    report: { success: true, summary: 'calib done, 86.35% < 90%', metrics: [{ name: 'avg', value: '86.35', unit: '%' }] },
    timestamps: { createdAt: 2, completedAt: 5 },
  });
  await store.saveNode(projectId, {
    id: 'n-0002', projectId, parentId: 'n-0001', title: 'deferred branch', status: 'planned',
    priority: { class: 'deferred', score: 0, by: 'lab-chief', reason: 'defer' },
    timestamps: { createdAt: 6 },
  });

  let reviews = 0;
  let steps = 0;
  const auto = createAutoController({
    store, kernel, cluster: null,
    dispatchOnce: async () => ({ started: 0, skipped: [] }),
    orchestrator: {
      autonomousReview: async (_pid, input) => {
        reviews += 1;
        return { action: 'continue', sourceId: input.sourceId, reason: '86.35% < 90%, continue optimizing', runId: `rev-${reviews}` };
      },
      step: async () => { steps += 1; return { created: [], started: [], errors: [] }; },
      cancelProjectRuns: async () => {},
    },
    intervalMs: 60_000,
  });
  t.after(() => auto.dispose());

  await auto.start(projectId, { strategy: 'autonomous', autonomy: { goal: 'Reach 90%', goalPolicy: 'stop' } });
  await auto.tick();
  assert.equal(reviews, 1, 'initial goalCheck evaluates n-0001 once');
  assert.equal(auto.statusOf(projectId).status, 'paused');
  assert.equal(auto.statusOf(projectId).pauseReason, 'maxNodes');
  assert.equal(auto.statusOf(projectId).pauseCounts.maxNodes, 1);

  const pauseEvent = store.listEvents(projectId, 0).find((e) => e.type === 'auto/paused' && e.data?.reason === 'maxNodes');
  assert.equal(pauseEvent?.data?.activeCount, 2);
  assert.equal(pauseEvent?.data?.maxNodes, 2);
  assert.equal(pauseEvent?.data?.deferredCount, 1);
  assert.deepEqual(pauseEvent?.data?.deferredNodeIds, ['n-0002']);

  // Resuming without raising maxNodes must fail fast with 409 max_nodes and burn 0 tokens!
  await assert.rejects(
    auto.resume(projectId),
    (err) => err?.code === 'max_nodes' && err?.status === 409,
  );
  assert.equal(reviews, 1, 'refused maxNodes resume must not run autonomousReview');
  assert.equal(auto.statusOf(projectId).pauseCounts.maxNodes, 1, 'pauseCounts.maxNodes must not bounce to 2');

  // After raising maxNodes to 4, resume succeeds and skips BOTH n-0001 AND older n-0000!
  const proj = store.getProject(projectId);
  await store.saveProject({ ...proj, config: { ...proj.config, maxNodes: 4 } });
  const resumed = await auto.resume(projectId);
  assert.equal(resumed.status, 'running');
  assert.equal(resumed.autonomy.goalScope.initialCandidate, null, 'already-checked older nodes must not re-enter initialCandidate');
  await auto.tick();
  assert.equal(reviews, 1, 'resuming under same goal must not re-check already-checked n-0001 or n-0000');
  assert.equal(steps, 1, 'must proceed directly to planning step');
});

test('5. observerSnapshot does not emit false starving_node in on_demand mode when maxRunningNodes is full', async (t) => {
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  t.after(async () => { kernel.dispose(); await store.close(); });

  const projectId = 'p-ondemand-starve';
  const now = Date.now();
  await store.saveProject({
    id: projectId, name: projectId, mode: 'auto', repo: {}, revision: 0, counters: { eventSeq: 0 },
    config: { executionMode: 'local', gpuMode: 'on_demand', resourcePools: { gpu: 1 }, maxRunningNodes: 1 },
  });
  kernel.load(projectId);
  await kernel.executor.commit(projectId, {
    actor: { kind: 'human', id: 'test' },
    mutations: [
      {
        op: 'node.create',
        node: {
          id: 'n-0003', title: 'running worker', status: 'running', needs: { gpu: 0 }, requestedGpu: 1,
          resourcesHeld: { gpu: 0 }, timestamps: { createdAt: now - 20 * 60_000, startedAt: now - 15 * 60_000, lastActivityAt: now - 5_000 },
        },
      },
      {
        op: 'node.create',
        node: {
          id: 'n-0005', title: 'queued worker', status: 'planned', priority: { class: 'p2', score: 0 },
          needs: { gpu: 0 }, requestedGpu: 1, timestamps: { createdAt: now - 14 * 60_000 },
        },
      },
    ],
  });

  const obs = createEventsAndObservers({
    requireProject: (id) => store.getProject(id),
    commitMutations: (pid, mutations, opts) => kernel.executor.commit(pid, { actor: opts?.actor ?? { kind: 'system', id: 'observer' }, causeId: opts?.causeId ?? 'obs', mutations }),
    store,
    auto: null,
  });

  const snapFull = obs.observerSnapshot(projectId, { now });
  assert.equal(snapFull.starving.length, 0, 'queued node behind single occupied on_demand slot is not starving');
  const esc = await obs.escalateStalled(projectId, { now });
  assert.equal(esc.starving.length, 0);

  // When maxRunningNodes=4 and only 1 exp node + 1 gpu_job are running, n-0005 genuinely fits and IS starving.
  const proj = store.getProject(projectId);
  await store.saveProject({ ...proj, config: { ...proj.config, maxRunningNodes: 4 } });
  await store.saveNode(projectId, {
    id: 'gpu-0001', projectId, kind: 'gpu_job', parentId: 'n-0003', title: 'gpu job',
    status: 'running', needs: { gpu: 1 }, resourcesHeld: { gpu: 1 },
    timestamps: { createdAt: now - 20_000, startedAt: now - 20_000, lastActivityAt: now - 1_000 },
  });
  const snapFree = obs.observerSnapshot(projectId, { now });
  assert.deepEqual(snapFree.starving.map((row) => row.nodeId), ['n-0005']);
});

test('6. lead/chief prompts and AutonomousBar maxNodesHint carry clear localized guidance', () => {
  const project = {
    id: 'p-prompts',
    config: { executionMode: 'local', gpuMode: 'on_demand', maxRunningNodes: 1, maxNodes: 4, resourcePools: { gpu: 1 } },
  };
  const lead = leadPromptParts(
    project,
    { branchCount: 1, activeBranchCount: 1, groupedTeams: 0, escalations: {} },
    [],
    [],
    { resources: { pools: { gpu: 1 }, free: { gpu: 1 }, held: {}, maxRunningNodes: 1, runningCount: 1 } },
  );
  assert.match(lead.text, /future output or commit of a currently running, planned, or deferred node/i);

  const chief = chiefPrompt(
    project,
    {
      id: 'n-0004', parentId: 'n-0002', title: 'test', priority: { class: 'p2' },
      proposalWarnings: ['prompt references n-0003 (unfinished: n-0003 [running])'],
      pendingHighReview: { reasonCodes: ['low_confidence'], openedAt: 1, deadlineAt: 2 },
    },
    { branchCount: 1, escalations: {}, reports: [] },
    { resources: { runningCount: 1, maxRunningNodes: 1 } },
  );
  assert.match(chief, /Do NOT `defer` a valid queued node merely because another node is currently running/);
  assert.match(chief, /# Project concurrency & capacity/);
  assert.match(chief, /unfinished: n-0003 \[running\]/);

  const zh = JSON.parse(fs.readFileSync(path.join(ROOT, 'locale/zh.json'), 'utf8'));
  const en = JSON.parse(fs.readFileSync(path.join(ROOT, 'locale/en.json'), 'utf8'));
  const zhMap = zh.keys ?? zh;
  const enMap = en.keys ?? en;
  assert.ok(zhMap['ws.auto.pause.maxNodesHint'] && zhMap['ws.auto.pause.maxNodesHint'].includes('{{max}}'));
  assert.ok(enMap['ws.auto.pause.maxNodesHint'] && enMap['ws.auto.pause.maxNodesHint'].includes('{{max}}'));

  // Compile-verify AutonomousBar in built client.js uses ws.auto.pause.maxNodesHint.
  const built = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
  assert.ok(built.includes('ws.auto.pause.maxNodesHint'), 'rebuilt client.js must include ws.auto.pause.maxNodesHint');
  const script = new vm.Script(built, { filename: 'client.js' });
  assert.ok(script);
});

test('7. planned node in dispatchHold launch backoff does not spin noProgress cycles and surfaces real error after 3 failures', async (t) => {
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  t.after(async () => { kernel.dispose(); await store.close(); });

  const projectId = 'p-launch-hold';
  await store.saveProject({
    id: projectId, name: projectId, brief: 'Launch hold test', mode: 'manual',
    repo: { path: process.cwd(), baseBranch: 'main', baseCommit: BASE_COMMIT },
    revision: 0, counters: { eventSeq: 0, nextNodeSeq: 2, nodes: 1 },
    config: { maxRunningNodes: 1, maxNodes: 10, resourcePools: {}, auto: { maxCycles: 10, idleCycleLimit: 2 } },
  });
  kernel.load(projectId);
  await store.saveNode(projectId, {
    id: 'n-0001', projectId, title: 'root', status: 'planned',
    priority: { class: 'p2', score: 0 },
    dispatchFailures: 1,
    dispatchHold: { untilMs: Date.now() + 30_000, reason: 'launch_failed', message: 'unsupported reasoningEffort "medium"' },
    timestamps: { createdAt: 1 },
  });

  let steps = 0;
  const auto = createAutoController({
    store, kernel, cluster: null,
    dispatchOnce: async () => ({ started: 0, skipped: [] }),
    orchestrator: { step: async () => { steps += 1; return { created: [], started: [], errors: [] }; } },
    intervalMs: 60_000,
  });
  t.after(() => auto.dispose());

  await auto.start(projectId, { strategy: 'autonomous', autonomy: { goal: 'Test', goalPolicy: 'stop' } });
  await auto.tick();
  await auto.tick();
  await auto.tick();
  assert.equal(steps, 0, 'held planned node must not trigger empty planning cycles');
  assert.equal(auto.statusOf(projectId).status, 'running', 'transient launch backoff must stay running until retry window');
  assert.match(auto.statusOf(projectId).lastPlanSkip, /launch backoff \(1\/3\): unsupported reasoningEffort/);

  // After 3 launch failures, pause cleanly with errors and preserve the real failure reason!
  const n1 = store.getNode(projectId, 'n-0001');
  await store.saveNode(projectId, { ...n1, dispatchFailures: 3 });
  await auto.tick();
  assert.equal(auto.statusOf(projectId).status, 'paused');
  assert.equal(auto.statusOf(projectId).pauseReason, 'errors');
  assert.match(auto.statusOf(projectId).pauseNote, /unsupported reasoningEffort/);
});
