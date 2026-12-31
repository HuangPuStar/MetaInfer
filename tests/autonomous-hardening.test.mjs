import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';
import { openStore } from '../host/store.js';
import { createKernel } from '../host/kernel/instance.js';
import { createAutoController, transientTransportFailureOf } from '../host/auto.js';
import { createOrchestrator, isEmptyPollCycle } from '../host/orchestrator.js';
import { createProposals } from '../host/experts/proposals.js';
import { createBranches } from '../host/experts/branches.js';
import { canAutoApprove } from '../host/experts/autonomous-approval.js';
import { AUTONOMOUS_REVIEW_SCHEMA } from '../host/experts/autonomous-review.js';
import { applyControlRoleToolPolicy, installControlRoleToolPolicy, WORKER_DENIED_TOOLS } from '../host/experts/role-tool-policy.js';
import { evaluateEscalationTriggers, isAutonomousOptimizeProject } from '../host/experts/triggers.js';
import { createReviewPass } from '../host/experts/review-pass.js';
import {
  buildChildEnv,
  DEFAULT_GPU_JOB_KILL_WAIT_MS,
  DEFAULT_GPU_JOB_SETTLE_WAIT_MS,
  ensureProcessGroupDead,
  processGroupAlive,
  resolveKillWaitMs,
  settleWaitMsFor,
} from '../host/runtime/gpu-job-exec.js';
import { createGpuJobRunner } from '../host/runtime/gpu-job.js';
import { createHostLaunch } from '../host/runtime/launch-lifecycle.js';
import { createHostTerminal } from '../host/runtime/host-terminal.js';
import { REPORT_LIMITS, normalizeNodeReport } from '../host/runtime.js';
import { capControlRoleEffort, resolveModelSelection, validateModelSelection } from '../host/models.js';
import { killSessionJobs } from '../host/runtime/reaper.js';
import { archiveStaleDeferredOverflow, archiveConfigDriftedProposals, isConfigDriftedProposal } from '../host/experts/autonomous-hygiene.js';
import { createMergeLifecycle } from '../host/runtime/merge-lifecycle.js';
import { attemptKey } from '../host/runtime/attempt-lifecycle.js';
import { ownedOrphanTargetOf, reclaimOwnedOrphanRuntime } from '../host/runtime/orphan-reclaim.js';
import { createHostRecovery } from '../host/runtime/host-recovery.js';
import { containerCommand, containerOwnershipLabels } from '../host/dispatch/local-container.js';
import { deviceCommand } from '../host/dispatch/device-worker.js';
import { formatNotificationMessage } from '../host/notifier.js';
import { autoPruneTerminalCaches } from '../host/lab/disk-safety.js';
import { buildAutonomousPostmortem } from '../host/lab/auto-postmortem.js';
import { classifyGcTrigger, createGcRunner } from '../host/gc.js';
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

test('F1: control-plane tool lockdown enforces strict output_only, gc read budget, worker subagent deny, and pre-step maxSteps cap', async () => {
  const DEFAULT_GLOBAL_TOOLS = new Set([
    'bash', 'read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'web_fetch', 'metainfer_lab',
    'subagent', 'list_subagent_models', 'list_agents', 'wait_agent', 'send_message', 'interrupt_agent',
    'team_task_create', 'team_task_list', 'ask_user_question',
  ]);
  const makeAgent = (preset, { globalTools = DEFAULT_GLOBAL_TOOLS, flatHeader = false } = {}) => {
    let restricted = null;
    let guardFn = null;
    let preStepFn = null;
    const agent = {
      session: { header: flatHeader ? { agentPreset: preset } : { meta: { agentPreset: preset } } },
      ctx: {
        on(ev, fn) {
          if (ev === 'agent/pre-step') preStepFn = fn;
          return () => {};
        },
        tools: {
          get(name) { return globalTools.has(name) ? { name } : undefined; },
          // Mirrors real DSH @deepseek-ai/dsh-tools ToolsService.restrict(): throws on any unknown global tool!
          restrict(spec) {
            const unknown = [...(spec?.allow ?? []), ...(spec?.deny ?? [])].filter((name) => !globalTools.has(name));
            if (unknown.length > 0) {
              throw new Error(`tools.restrict() names unknown global tools ${unknown.join(', ')}`);
            }
            restricted = spec;
          },
          guard(fn) { guardFn = fn; },
        },
      },
      get restricted() { return restricted; },
      call(name, args = undefined) { return guardFn ? guardFn({ name, args }) : undefined; },
      async preStep(step) {
        if (!preStepFn) return { kind: 'enter', messages: [] };
        return preStepFn({ agent, step }, async () => ({ kind: 'enter', messages: [] }));
      },
    };
    return agent;
  };

  // All planning/arbiter control roles strip ALL 25 global tools (including metainfer_lab),
  // expose only structured_output, and hard-cap steps at maxSteps=4 via agent/pre-step.
  for (const preset of ['lab-scheduler', 'lab-branch', 'lab-lead', 'lab-chief', 'lab-advisor', 'lab-expert']) {
    const roleAgent = makeAgent(preset, { flatHeader: preset === 'lab-branch' });
    assert.equal(applyControlRoleToolPolicy(roleAgent), true, `${preset} must match policy`);
    assert.deepEqual(roleAgent.restricted, { allow: [] }, `${preset} must strip all inherited global tools`);
    assert.equal(roleAgent.call('structured_output'), undefined);
    assert.match(roleAgent.call('bash'), /not permitted/i);
    assert.match(roleAgent.call('read'), /not permitted/i);
    assert.match(roleAgent.call('metainfer_lab', { action: 'dag_map' }), /not permitted/i);
    assert.match(roleAgent.call('metainfer_lab', { action: 'start_node' }), /not permitted/i);
    assert.equal((await roleAgent.preStep(1)).kind, 'enter');
    assert.equal((await roleAgent.preStep(4)).kind, 'enter');
    assert.equal((await roleAgent.preStep(5)).kind, 'reject', `${preset} must reject steps past maxSteps=4`);
  }

  // lab-gc uses allow:[] to strip ALL inherited global tools without throwing, while scoped preset fs tools
  // (read/read_image/glob/grep) stay visible in DSH, capped at 4 read-only calls and maxSteps=6.
  const gc = makeAgent('lab-gc');
  assert.equal(applyControlRoleToolPolicy(gc), true);
  assert.deepEqual(gc.restricted, { allow: [] });
  assert.equal(gc.call('write') !== undefined, true);
  assert.equal(gc.call('bash') !== undefined, true);
  assert.equal(gc.call('metainfer_lab', { action: 'dag_map' }) !== undefined, true);
  assert.equal(gc.call('read_image'), undefined);
  for (let i = 0; i < 3; i += 1) assert.equal(gc.call('read'), undefined);
  assert.match(gc.call('read'), /budget/i);
  assert.equal(gc.call('structured_output'), undefined);
  assert.equal((await gc.preStep(6)).kind, 'enter');
  assert.equal((await gc.preStep(7)).kind, 'reject', 'lab-gc must reject steps past maxSteps=6');

  // lab-worker and lab-merge strip and guard subagent/team/ask_user_question tools
  // while keeping normal coding, shell, metainfer_lab, and structured_output tools open.
  for (const preset of ['lab-worker', 'lab-merge']) {
    const worker = makeAgent(preset);
    assert.equal(applyControlRoleToolPolicy(worker), true, `${preset} must apply worker_deny policy`);
    assert.ok(Array.isArray(worker.restricted?.deny) && worker.restricted.deny.includes('subagent'));
    assert.ok(worker.restricted.deny.includes('ask_user_question'));
    assert.ok(worker.restricted.deny.includes('team_task_create'));
    assert.equal(worker.restricted.allow, undefined, `${preset} must only use deny, never strip bash/read/write`);
    for (const denied of WORKER_DENIED_TOOLS) {
      assert.match(worker.call(denied), /disabled/i, `${preset} must guard against ${denied}`);
    }
    assert.equal(worker.call('bash'), undefined);
    assert.equal(worker.call('read'), undefined);
    assert.equal(worker.call('write'), undefined);
    assert.equal(worker.call('edit'), undefined);
    assert.equal(worker.call('metainfer_lab', { action: 'gpu_job_run' }), undefined);
    assert.equal(worker.call('structured_output'), undefined);
    assert.equal((await worker.preStep(50)).kind, 'enter', `${preset} must not impose control-role maxSteps cap`);
  }

  // lab-device-worker is managed by device-worker.js and untouched here.
  const deviceWorker = makeAgent('lab-device-worker');
  assert.equal(applyControlRoleToolPolicy(deviceWorker), false);
  assert.equal(deviceWorker.restricted, null);

  // Ref-counted context installation via ctx.on('agent/created'): disposing one
  // consumer keeps the policy active until the last consumer disposes.
  const activeListeners = new Set();
  const ctx = {
    on(ev, fn) {
      if (ev === 'agent/created') activeListeners.add(fn);
      return () => { activeListeners.delete(fn); };
    },
  };
  const d1 = installControlRoleToolPolicy({ ctx });
  const d2 = installControlRoleToolPolicy({ ctx });
  assert.equal(activeListeners.size, 1);
  const lead = makeAgent('lab-lead');
  for (const fn of activeListeners) fn({ agent: lead });
  assert.deepEqual(lead.restricted, { allow: [] });
  d1();
  d1(); // idempotent second call must not decrement refcount again
  assert.equal(activeListeners.size, 1, 'listener must stay active while d2 is still live');
  const branch = makeAgent('lab-branch');
  for (const fn of activeListeners) fn({ agent: branch });
  assert.deepEqual(branch.restricted, { allow: [] });
  d2();
  assert.equal(activeListeners.size, 0, 'listener removed once all consumers dispose');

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

  // Autonomous clean merge whose deferred missingParent conflicts persists node.merge conflict state & fast-fails.
  const activeDef = new Map();
  const defFinishes = [];
  const defEntry = { projectId: 'p', nodeId: 'n-merge-3', phase: 'running' };
  activeDef.set(attemptKey('p', 'n-merge-3'), defEntry);
  const defLiveNode = {
    id: 'n-merge-3', projectId: 'p', kind: 'merge', status: 'running', sessionId: 's-3',
    parentIds: ['n-0001', 'n-0002', 'n-0003'],
    git: { worktreePath: '/wt/n-merge-3', branch: 'dshex/p/n-merge-3' },
    merge: { state: 'clean', missingParents: ['n-0003'], mergedParents: ['n-0002'], conflictFiles: [] },
  };
  const defProject = { id: 'p', mode: 'auto', autoState: { strategy: 'autonomous', status: 'running' } };
  const defLifecycle = createMergeLifecycle({
    active: activeDef,
    store: { getNode: (_pid, nid) => (nid === 'n-0003' ? { id: 'n-0003', git: { branch: 'dshex/p/n-0003' } } : null) },
    git: {
      verifyWorktree: async () => '/wt/n-merge-3',
      runGit: async () => ({ code: 0, stdout: '', stderr: '' }),
      mergeBranchIntoWorktree: async () => ({ code: 1, conflicts: ['kernel.cu'] }),
    },
    hostLive: () => defLiveNode,
    hostChange: async (_e, _ev, fn) => { fn(defLiveNode, defProject); },
    hostFinish: async (_e, res, err, override) => { defFinishes.push({ res, err, override }); },
    requireProject: () => defProject,
    sessionUsage: async () => null,
  });
  await defLifecycle.onMergeTurnEnd(defEntry, { stopReason: 'completed', output: [{ type: 'text', text: 'done' }] });
  assert.equal(defFinishes.length, 1);
  assert.equal(defFinishes[0].err?.code, 'merge_unresolved_autonomous');
  assert.equal(defLiveNode.merge.state, 'conflict');
  assert.equal(defLiveNode.merge.conflictedParent, 'n-0003');
  assert.deepEqual(defLiveNode.merge.conflictFiles, ['kernel.cu']);
});

test('F3 + B3: transient transport classification + 4 transport timeouts stay running while 3 logical errors pause recoveryBlocked', async (t) => {
  assert.equal(transientTransportFailureOf('upstream_timeout_unknown', ''), true);
  assert.equal(transientTransportFailureOf('stream_interrupted', ''), true);
  assert.equal(transientTransportFailureOf(null, 'connect ETIMEDOUT 116.196.150.245:443'), true);
  assert.equal(transientTransportFailureOf('invalid_autonomous_review', 'bad schema'), false);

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
    assert.equal(auto.statusOf('p-net2').lastThrottle?.kind, 'transport');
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

  // A3 negative bounds: >2x timebox and >poolMax gpu are dropped by autonomousReview and rejected by createRecoveryNode.
  nextOutput = {
    action: 'repair', sourceId: 'n-0003', scope: 'internal',
    title: 'Over-budget ask', prompt: 'Attempt requesting too many GPUs and >2x timebox.',
    reason: 'Testing hard bounds.', evidence: '', gpu: 8, timeboxMinutes: 25,
  };
  const clamped = await orchestrator.autonomousReview('p-rev', {
    generation, reason: 'failed', sourceId: 'n-0003', attempt: 1, isCurrent: () => true,
  });
  assert.equal(clamped.needs, undefined, 'gpu > resourcePools.gpu must be ignored');
  assert.equal(clamped.timeboxMinutes, undefined, 'timeboxMinutes > 2x source must be ignored');

  // Create recovery node with escalated gpu=2 and timebox=20m; verify >2x timebox and >poolMax gpu rejected.
  const pRev = store.getProject('p-rev');
  await store.saveProject({ ...pRev, autoState: { ...pRev.autoState, autonomy: { ...pRev.autoState.autonomy, recoveries: 2 } } });
  kernel.load('p-rev');
  await assert.rejects(
    () => orchestrator.createRecoveryNode('p-rev', {
      generation, attempt: 2, sourceId: 'n-0003', kind: 'repair',
      title: 'Too long', prompt: 'Request 25m on 10m source.', reason: 'test',
      timeboxMinutes: 25, isCurrent: () => true,
    }),
    (err) => err?.code === 'bad_request',
  );
  await assert.rejects(
    () => orchestrator.createRecoveryNode('p-rev', {
      generation, attempt: 2, sourceId: 'n-0003', kind: 'repair',
      title: 'Too many GPUs', prompt: 'Request 8 GPUs on 4 GPU pool.', reason: 'test',
      needs: { gpu: 8 }, isCurrent: () => true,
    }),
    (err) => err?.code === 'invalid_needs',
  );
  const created = await orchestrator.createRecoveryNode('p-rev', {
    generation, attempt: 2, sourceId: 'n-0003', kind: 'repair',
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

  // A4: optimize-mode plateau rejected when fewer than 5 completed nodes exist,
  // and accepted once >= 5 completed nodes with goalReached and no in-flight work exist.
  nextOutput = {
    action: 'plateau', sourceId: 'n-0002', scope: 'internal',
    title: '', prompt: '', reason: 'Gains converged (<0.2%).', evidence: 'metric:0',
  };
  const platTooEarly = await orchestrator.autonomousReview('p-rev', {
    generation, reason: 'goalCheck', sourceId: 'n-0002', attempt: 1, isCurrent: () => true,
  });
  assert.equal(platTooEarly.action, 'continue', 'optimize plateau with only 2 completed nodes must be rejected');

  for (const id of ['n-0005', 'n-0006', 'n-0007']) {
    await store.saveNode('p-rev', {
      id, projectId: 'p-rev', rev: 1, status: 'completed', title: `Iter ${id}`, prompt: 'p',
      execution: DEFAULT_EXEC, needs: { gpu: 1 }, timeboxMs: 600_000,
      git: { headCommit: COMMIT_2, baseCommit: BASE_COMMIT },
      report: { summary: '4.19ms', metrics: [{ name: 'latency', value: '4.19', unit: 'ms' }], success: true },
      timestamps: { createdAt: 10, completedAt: 20 },
    });
  }
  const pRevUpdated = store.getProject('p-rev');
  pRevUpdated.autoState.autonomy.goalReached = true;
  await store.saveProject(pRevUpdated);
  // While recovery node created.node.id is still planned/runnable, plateau must be rejected.
  const platWhilePlanned = await orchestrator.autonomousReview('p-rev', {
    generation, reason: 'goalCheck', sourceId: 'n-0002', attempt: 1, isCurrent: () => true,
  });
  assert.equal(platWhilePlanned.action, 'continue', 'plateau must be rejected while runnable recovery node exists');
  // Once no runnable/running nodes remain and >= 5 completed nodes exist, plateau is accepted.
  const plannedRec = store.getNode('p-rev', created.node.id);
  plannedRec.status = 'completed';
  plannedRec.report = { summary: '4.19ms', metrics: [{ name: 'latency', value: '4.19', unit: 'ms' }], success: true };
  await store.saveNode('p-rev', plannedRec);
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
  // Merge disabled by project policy or sandboxed parent still blocked.
  assert.equal(canAutoApprove({ ...project, config: { ...project.config, mergePolicy: { allowed: false } } }, mergeProposal, nodes), false);
  assert.equal(canAutoApprove(project, mergeProposal, nodes.map((n) => (n.id === 'n-0002' ? { ...n, sandbox: { state: 'released', verifiedClean: true } } : n))), false);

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

test('B4 E2E: repeated launch_failed dispatchHold triggers autonomous diagnose + recovery node + defers broken node, while operator hold stays blocked', async (t) => {
  const { root, store, kernel } = await makeStore(t);
  await store.saveProject({
    id: 'p-b4', name: 'p-b4', brief: 'Launch failure recovery', controllerSessionId: 'ctl', mode: 'manual', revision: 1,
    repo: { path: root, worktreeRoot: join(root, 'wt'), baseCommit: BASE_COMMIT, baseBranch: 'main' },
    counters: { nodes: 2, nextNodeSeq: 3, eventSeq: 0 },
    config: normalizeConfig({
      executionMode: 'local', resourcePools: { gpu: 2 }, maxNodeTimeoutMinutes: 60, maxNodes: 20,
      modelOptions: [{ id: 'fake', provider: 'fake', model: 'simulated' }],
      auto: { maxCycles: 10 },
    }),
  });
  await store.saveNode('p-b4', {
    id: 'n-0001', projectId: 'p-b4', rev: 1, status: 'completed', title: 'Parent ok', prompt: 'baseline run',
    execution: DEFAULT_EXEC, needs: { gpu: 1 }, timeboxMs: 10 * 60_000,
    git: { headCommit: COMMIT_1, baseCommit: BASE_COMMIT },
    report: { success: true, summary: 'ok', metrics: [{ name: 'lat', value: '5.5', unit: 'ms' }] },
    timestamps: { createdAt: 1, completedAt: 2 },
  });
  await store.saveNode('p-b4', {
    id: 'n-0002', projectId: 'p-b4', rev: 1, status: 'planned', parentId: 'n-0001',
    title: 'Broken launch', prompt: 'launch with broken env',
    execution: DEFAULT_EXEC, needs: { gpu: 1 }, timeboxMs: 10 * 60_000,
    git: { baseCommit: COMMIT_1 },
    dispatchFailures: 3,
    dispatchHold: { untilMs: Date.now() + 60_000, reason: 'launch_failed', message: 'hipInit failed on card' },
    timestamps: { createdAt: 3 },
  });
  kernel.load('p-b4');

  const reviewSnapshots = [];
  const ctx = {
    get: () => null,
    agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'simulated' }) },
    agents: { get: (id) => (id === 'ctl' ? {} : null) },
    sessionQuery: { async readSurface() { return { events: [] }; } },
    subagents: {
      async startActivation(spec) {
        reviewSnapshots.push(spec.prompt[0].text);
        return {
          result: Promise.resolve({
            stopReason: 'completed',
            structured: {
              action: 'diagnose',
              sourceId: 'n-0002',
              scope: 'internal',
              title: 'Diagnose launch failure on CPU',
              prompt: 'Check HIP runtime and rebuild extension cleanly without broken flags.',
              reason: 'n-0002 failed launch 3 times with hipInit error.',
              evidence: '',
              gpu: 0,
            },
          }),
          async dispose() {},
        };
      },
    },
  };
  const orchestrator = createOrchestrator({
    ctx, store, kernel,
    git: { tagCommit: async () => {}, resolveBranch: async (_r, ref) => ref },
    runtime: {}, cluster: null,
  });
  t.after(() => orchestrator.dispose());

  const auto = createAutoController({
    store, kernel, cluster: null,
    dispatchOnce: async () => ({ started: 0, skipped: [] }),
    orchestrator,
  });
  t.after(() => auto.dispose());

  await auto.start('p-b4', { strategy: 'autonomous', autonomy: { goal: 'Target < 4ms', goalPolicy: 'optimize', maxRecoveries: 4 } });
  // Mark baseline n-0001 already checked via goalCheck or run tick twice: tick 1 does goalCheck on n-0001?
  // Note: buildGoalScope sets initialCandidate=n-0001 so let's handle first tick cleanly by checking nodes after ticks.
  const projectBefore = store.getProject('p-b4');
  // Seed checked cursor on n-0001 by running tick (first tick checks n-0001 -> returns diagnose/continue? Wait: startActivation returns sourceId n-0002!)
  // So let's mark n-0001 checked via starting with exclude or let mock respond to snapshot reason!
  await auto.stop('p-b4');
  // Use a clean project where n-0001 already finished and n-0002 is launch_failed, and mock responds by reason.
  let seenLaunchFailure = false;
  ctx.subagents.startActivation = async (spec) => {
    const promptText = spec.prompt[0].text;
    const isGoalCheck = promptText.includes('"reason":"goalCheck"');
    if (promptText.includes('"reason":"launchFailure"')) {
      seenLaunchFailure = true;
      assert.ok(promptText.includes('hipInit failed on card'), 'dispatchHold.message must be forwarded to reviewer');
    }
    return {
      result: Promise.resolve({
        stopReason: 'completed',
        structured: isGoalCheck
          ? { action: 'continue', sourceId: 'n-0001', scope: 'internal', title: '', prompt: '', reason: 'Baseline not at target yet.', evidence: '' }
          : {
              action: 'diagnose', sourceId: 'n-0002', scope: 'internal',
              title: 'Diagnose launch failure', prompt: 'Verify HIP runtime and launch cleanly on CPU.',
              reason: 'n-0002 hit 3 launch failures.', evidence: '', gpu: 0,
            },
      }),
      async dispose() {},
    };
  };
  await auto.start('p-b4', { strategy: 'autonomous', autonomy: { goal: 'Target < 4ms', goalPolicy: 'optimize', maxRecoveries: 4 } });
  await auto.tick();
  assert.equal(seenLaunchFailure, true, 'launchFailure intervention must fire on held planned node');
  const broken = store.getNode('p-b4', 'n-0002');
  assert.equal(broken.priority?.class, 'deferred', 'broken launch_failed node must be deferred after recovery node creation');
  const recovery = store.listNodes('p-b4').find((n) => n.recovery?.sourceId === 'n-0002');
  assert.ok(recovery, 'recovery node must be materialized');
  assert.equal(recovery.parentId, 'n-0001', 'recovery node must branch from closest settled ancestor');
  assert.equal(recovery.cpuOnly, true);

  // Operator dispatchHold must STILL be strictly blocked by createRecoveryNode.
  const gen = auto.statusOf('p-b4').startedAt;
  await store.saveNode('p-b4', {
    id: 'n-0099', projectId: 'p-b4', rev: 1, status: 'planned', parentId: 'n-0001',
    title: 'Operator held', prompt: 'do not bypass', execution: DEFAULT_EXEC, needs: { gpu: 1 }, timeboxMs: 600_000,
    git: { baseCommit: COMMIT_1 }, dispatchFailures: 4,
    dispatchHold: { untilMs: Date.now() + 60_000, reason: 'operator', message: 'human pause' },
    timestamps: { createdAt: 10 },
  });
  const liveP = store.getProject('p-b4');
  await store.saveProject({ ...liveP, autoState: { ...liveP.autoState, autonomy: { ...liveP.autoState.autonomy, recoveries: 2 } } });
  kernel.load('p-b4');
  await assert.rejects(
    () => orchestrator.createRecoveryNode('p-b4', {
      generation: gen, attempt: 2, sourceId: 'n-0099', kind: 'diagnose',
      title: 'Bypass attempt', prompt: 'Attempt to recover operator-held node.', reason: 'test',
      isCurrent: () => true,
    }),
    (err) => err?.code === 'recovery_blocked',
  );
});

test('B2: autonomous waitTimeout pauses without duplicate webhook, resets waitingSince on progress, and formats wait_timeout notifications', async (t) => {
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
  let dispatchStarted = 0;
  const auto = createAutoController({
    store, kernel, cluster: null,
    notifier: { notify: (_p, ev, d) => notices.push({ ev, d }) },
    dispatchOnce: async () => ({ started: dispatchStarted, skipped: [] }),
    orchestrator: { step: async () => ({ created: [], started: [], errors: [] }) },
  });
  t.after(() => auto.dispose());

  await auto.start('p-wait', { strategy: 'autonomous', autonomy: { goal: 'Run', goalPolicy: 'stop' } });
  await auto.tick();
  assert.equal(auto.statusOf('p-wait').status, 'waiting');
  assert.equal(auto.statusOf('p-wait').pauseReason, 'capacityFull');

  // Negative check: waiting 40s, then waking on external change (resetting waitingSince),
  // then waiting another 40s (< 60s cap) must NOT falsely trigger waitTimeout!
  t.mock.timers.setTime(Date.now() + 40_000);
  auto.notifyChange('p-wait');
  dispatchStarted = 1;
  await auto.tick();
  dispatchStarted = 0;
  await auto.tick(); // re-enters waiting with fresh waitingSince
  t.mock.timers.setTime(Date.now() + 40_000);
  await auto.tick();
  assert.equal(auto.statusOf('p-wait').status, 'waiting', 'cumulative non-consecutive waits must not false-trigger waitTimeout');

  // Advance past maxWaitMs (another 30s -> total 70s consecutive wait) -> pauses with waitTimeout, single webhook + event!
  t.mock.timers.setTime(Date.now() + 30_000);
  await auto.tick();
  assert.equal(auto.statusOf('p-wait').status, 'paused');
  assert.equal(auto.statusOf('p-wait').pauseReason, 'waitTimeout');
  assert.ok(store.pageEvents('p-wait').events.some((e) => e.type === 'auto/wait_timeout'));
  assert.equal(notices.filter((n) => n.ev === 'auto/paused' && n.d?.reason === 'waitTimeout').length, 1);
  assert.equal(notices.filter((n) => n.ev === 'auto/wait_timeout').length, 0, 'no duplicate webhook alongside auto/paused');
  assert.equal(auto.statusOf('p-wait').postmortem?.pauseReason, 'waitTimeout');

  // Direct notifier formatting for auto/wait_timeout is human-readable (not raw event name).
  const formatted = formatNotificationMessage({ id: 'p-wait', name: 'WaitProj' }, 'auto/wait_timeout', { reason: 'capacityFull', note: 'blocked' });
  assert.ok(!formatted.title.includes('auto/wait_timeout'));
  assert.match(formatted.title, /超时告警/);
});

test('C1 + C2 + C3: owned orphan target validation, terminal cache pruning, and stale deferred/drifted proposal hygiene', async (t) => {
  // C1: containerCommand emits exact 6 ownership labels matching ownedOrphanTargetOf when owner is supplied.
  const validNode = {
    id: 'n-0001', projectId: 'prj-1', status: 'failed', sessionId: 'sess-1', currentAttempt: 1,
    lease: { broker: 'local-pool', leaseId: 'local-abcdef12', deviceScopeId: '68a0f245-eb56-4bf5-8c3b-522ae64f257b' },
  };
  const target = ownedOrphanTargetOf(validNode);
  assert.ok(target);
  assert.equal(target.scopePattern, 'metainfer-68a0f245-eb56-4bf5-8c3b-522ae64f257b-*.scope');
  assert.equal(target.containerLabels.length, 6);
  const containerExec = { runner: 'container', containerImage: 'rocm/test:1', containerRuntime: 'docker', containerNetwork: 'none', containerShmSize: '8g' };
  const owner = { projectId: 'prj-1', nodeId: 'n-0001', attempt: 1, sessionId: 'sess-1', leaseId: 'local-abcdef12' };
  const unlabeledArgv = containerCommand('/tmp/wt', [{ index: 0, kind: 'dcu', file: '/dev/dri/renderD128' }], 'echo hi', containerExec, { name: 'metainfer-test' });
  assert.equal(unlabeledArgv.includes('--label'), false);
  const labeledArgv = deviceCommand('/tmp/wt', [{ index: 0, kind: 'dcu', file: '/dev/dri/renderD128' }], 'echo hi', { execution: containerExec, name: 'metainfer-test', owner });
  for (const label of containerOwnershipLabels(owner)) {
    const idx = labeledArgv.indexOf(label);
    assert.ok(idx > 0 && labeledArgv[idx - 1] === '--label', `container argv must include --label ${label}`);
  }
  assert.deepEqual(target.containerLabels, containerOwnershipLabels(owner));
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

  // C1 integration via host-recovery.js: manual mode stays read-only while autonomous mode reclaims owned scope then re-probes.
  if (process.platform === 'linux') {
    const { root: hrRoot, store: hrStore, kernel: hrKernel } = await makeStore(t);
    const hrWt = join(hrRoot, 'wt-n1');
    await mkdir(hrWt, { recursive: true });
    const scopeUuid = '68a0f245-eb56-4bf5-8c3b-522ae64f257b';
    const oldTs = Date.now() - 10 * 60_000;
    await hrStore.saveProject({
      id: 'p-hr', name: 'p-hr', mode: 'manual', revision: 1,
      repo: { path: hrRoot, worktreeRoot: hrRoot, baseCommit: BASE_COMMIT },
      counters: { nodes: 1, nextNodeSeq: 2, eventSeq: 0 },
      config: normalizeConfig({ executionMode: 'local', resourcePools: { gpu: 1 } }),
    });
    await hrStore.saveNode('p-hr', {
      id: 'n-0001', projectId: 'p-hr', rev: 1, status: 'failed', sessionId: 'sess-hr', currentAttempt: 1,
      execution: DEFAULT_EXEC, needs: { gpu: 1 }, git: { worktreePath: hrWt, baseCommit: BASE_COMMIT },
      claim: { broker: 'local-pool', leaseId: 'local-abcdef12', decisionId: 'dec-1' },
      lease: {
        broker: 'local-pool',
        leaseId: 'local-abcdef12',
        devicePolicy: { mode: 'pinned' },
        deviceScopeId: scopeUuid,
        physicalDevices: [0],
        physicalInventory: [{ index: 0, kind: 'dcu', file: '/dev/dri/renderD128', rdev: 57984 }],
      },
      attempts: [{ attempt: 1, index: 1, sessionId: 'sess-hr', status: 'failed', endedAt: oldTs }],
      termination: { reconciledAfterRestart: true, verifiedClean: false },
      timestamps: { createdAt: oldTs - 1000, startedAt: oldTs - 500, lastActivityAt: oldTs, completedAt: oldTs, updatedAt: oldTs },
    });
    hrKernel.load('p-hr');
    let scopeStillRunning = true;
    const stopCalls = [];
    const hrCtx = {
      get: () => null,
      subprocess: {
        spawn(spec) {
          const argv = spec.argv;
          if (argv[0] === '/usr/bin/python3') {
            return {
              done: Promise.resolve({ exitCode: scopeStillRunning ? 4 : 0 }),
              collected: {
                stdout: { readFrom: () => ({ text: scopeStillRunning ? '' : 'local-abcdef12\n' }) },
                stderr: { readFrom: () => ({ text: '' }) },
              },
            };
          }
          if (argv.includes('stop')) {
            stopCalls.push(argv);
            scopeStillRunning = false;
            return { done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) } } };
          }
          if (argv.includes('list-units')) {
            const text = scopeStillRunning ? `metainfer-${scopeUuid}-1.scope loaded active\n` : '';
            return { done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text }) }, stderr: { readFrom: () => ({ text: '' }) } } };
          }
          return { done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) } } };
        },
      },
    };
    const recovery = createHostRecovery({
      ctx: hrCtx, store: hrStore, kernel: hrKernel,
      git: { verifyWorktree: async () => hrWt },
      hostAdmission: {
        coldDeviceGuard: async () => () => true,
        finalize: async () => ({ released: true }),
      },
      active: new Map(),
      hostEnd: async () => {},
      hostChange: async () => {},
      hostAutoUpgrade: async () => {},
      onTerminated: () => {},
    });
    // Manual mode -> strictly read-only, never stops scope, lease stays held.
    await recovery.sweepGhostAttempts(Date.now());
    assert.equal(stopCalls.length, 0, 'manual mode must never stop orphan scopes');
    assert.equal(hrStore.getNode('p-hr', 'n-0001').lease?.leaseId, 'local-abcdef12', 'manual mode must keep lease while scope is active');

    // Autonomous mode -> stops exact owned scope -> re-probes clean -> kernel clears lease & marks verifiedClean!
    const pHr = hrStore.getProject('p-hr');
    await hrStore.saveProject({ ...pHr, mode: 'auto', autoState: { strategy: 'autonomous', status: 'running', startedAt: Date.now() } });
    hrKernel.load('p-hr');
    await recovery.sweepGhostAttempts(Date.now());
    assert.equal(stopCalls.length, 1, 'autonomous mode must stop exact owned orphan scope');
    assert.equal(scopeStillRunning, false);
    const settled = hrStore.getNode('p-hr', 'n-0001');
    assert.equal(settled.lease, undefined, 'lease cleared via kernel only after re-probe confirms clean');
    assert.equal(settled.cleanup?.verifiedClean, true);
    assert.equal(settled.termination?.verifiedClean, true);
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
  await store.saveNode('p-hyg', { id: 'n-scheduled', projectId: 'p-hyg', rev: 1, status: 'planned', priority: { class: 'p2' }, deferUntil: Date.now() + 300_000, timestamps: { createdAt: 1 } });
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
  assert.deepEqual(archivedDef, ['n-d1', 'n-d2'], 'archives only deferred-class nodes to bring total back to maxDeferred, preserving future-scheduled deferUntil node');
  assert.equal(store.getNode('p-hyg', 'n-scheduled').archivedAt, undefined);
  assert.equal(store.getNode('p-hyg', 'n-d1').archivedBy, 'autonomous-hygiene');
  assert.ok(store.pageEvents('p-hyg').events.some((e) => e.type === 'node/archived' && e.nodeId === 'n-d1'));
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

test('Kill timeout hardening: 10s default killWaitMs, 15s settle budget, KFD teardown survival, and fail-closed scope object check', async (t) => {
  assert.equal(DEFAULT_GPU_JOB_KILL_WAIT_MS, 10_000);
  assert.equal(DEFAULT_GPU_JOB_SETTLE_WAIT_MS, 15_000);
  assert.equal(resolveKillWaitMs(null, {}), 10_000);
  assert.equal(resolveKillWaitMs(null, { METAINFER_KILL_WAIT_MS: '18000' }), 18_000);
  assert.equal(resolveKillWaitMs(null, { METAINFER_GPU_JOB_KILL_WAIT_MS: '25000', METAINFER_KILL_WAIT_MS: '12000' }), 25_000);
  assert.equal(resolveKillWaitMs(100, {}), 500);
  assert.equal(resolveKillWaitMs(999_999, {}), 120_000);
  assert.equal(settleWaitMsFor(10_000), 15_000);
  assert.equal(settleWaitMsFor(25_000), 30_000);

  // Simulated Hygon BW1000 KFD teardown: process stays alive after SIGKILL for ~2.5s
  // (using mocked timer) and exits well within the 10s default killWaitMs.
  const signals = [];
  let checks = 0;
  const deadAfterSlowKfd = await ensureProcessGroupDead(424242, {
    graceMs: 10,
    killWaitMs: 300,
    pollMs: 10,
    isAliveFn: () => {
      checks += 1;
      return checks < 8;
    },
    signalFn: (pid, sig) => signals.push([pid, sig]),
  });
  assert.equal(deadAfterSlowKfd, true, 'slow KFD teardown finishing within killWaitMs must NOT report sigkill_survived');
  assert.ok(signals.some(([pid, sig]) => pid === 424242 && sig === 'SIGKILL'));

  // Genuinely unkillable process past killWaitMs still fails closed.
  const stuck = await ensureProcessGroupDead(424243, {
    graceMs: 0,
    killWaitMs: 30,
    pollMs: 10,
    isAliveFn: () => true,
    signalFn: () => {},
  });
  assert.equal(stuck, false);

  // createGpuJobRunner exposes 10s killWaitMs / 15s settleWaitMs defaults and handles
  // object-shaped `{ closed: false }` from closeSystemdScope fail-closed.
  const { root, store, kernel } = await makeStore(t);
  const wtRoot = join(root, 'wt');
  const wtDir = join(wtRoot, 'n-0001');
  await mkdir(wtDir, { recursive: true });
  const projectId = 'p-kill-10s';
  await store.saveProject({
    id: projectId,
    name: projectId,
    mode: 'auto',
    revision: 1,
    repo: { path: root, worktreeRoot: wtRoot, baseCommit: BASE_COMMIT },
    counters: { nodes: 1, nextNodeSeq: 2, eventSeq: 0 },
    config: normalizeConfig({
      executionMode: 'local',
      gpuMode: 'on_demand',
      resourcePools: { gpu: 1 },
      devicePolicy: { physicalDevices: [2] },
    }),
  });
  await store.saveNode(projectId, {
    id: 'n-0001',
    projectId,
    kind: 'experiment',
    status: 'running',
    currentAttempt: 1,
    sessionId: 'sess-kill',
    needs: { gpu: 0 },
    requestedGpu: 1,
    execution: DEFAULT_EXEC,
    git: { worktreePath: wtDir, branch: 'dshex/p/n-0001', baseCommit: BASE_COMMIT },
    timestamps: { createdAt: Date.now(), startedAt: Date.now() },
  });
  kernel.load(projectId);

  const held = new Set();
  const deviceLedger = {
    reserve: (_req, leaseId, devs) => {
      for (const d of devs) held.add(d);
      return { ok: true, fields: { physicalInventory: devs.map((idx) => ({ index: idx, kind: 'dcu', file: `/dev/dri/renderD${128 + idx}`, rdev: 100 + idx, hygon: true })) } };
    },
    release: () => { held.clear(); },
    heldDeviceIndices: () => [...held],
  };

  let receivedScopeTimeoutMs = 0;
  const runner = createGpuJobRunner({
    store,
    kernel,
    deviceLedger,
    requireExplicitOnDemand: true,
    launchSubprocessFn: () => ({
      done: Promise.resolve({
        childPid: null,
        exitCode: 0,
        stdout: 'ok',
        stderr: '',
        timedOut: false,
        aborted: false,
        leaseLost: false,
        killTriggeredAt: 0,
      }),
    }),
    closeScopeFn: async (_scope, opts) => {
      receivedScopeTimeoutMs = opts?.timeoutMs ?? 0;
      return { closed: false, error: 'scope still active' };
    },
  });
  assert.equal(runner.killWaitMs, 10_000);
  assert.equal(runner.settleWaitMs, 15_000);

  const failClosed = await runner.runGpuJob(
    projectId,
    'n-0001',
    { command: 'echo test', gpu: 1 },
    { agent: { session: { id: 'sess-kill' } } },
  );
  assert.equal(receivedScopeTimeoutMs, 15_000);
  assert.equal(failClosed.ok, false);
  assert.equal(failClosed.status, 'kill_failed', 'object { closed: false } must fail closed instead of evaluating truthy');
  assert.equal(failClosed.killSurvived, true);
  assert.ok(runner.quarantinedDevices()['2']);

  // host-terminal physical() passes >= 15s wait budget to waitNodeJobsSettled.
  let observedWaitMs = 0;
  const term = createHostTerminal({
    ctx: {},
    store,
    kernel,
    lifetime: new AbortController(),
    git: null,
    hostAdmission: { release: async () => ({ released: true }), finalize: async () => ({ released: true }) },
    onTerminated: () => {},
    hostNode: () => store.getNode(projectId, 'n-0001'),
    hostLive: () => store.getNode(projectId, 'n-0001'),
    hostChange: async () => {},
    hostResult: (e, status, code) => ({ startOutcome: { status, code } }),
    hostDisposeHandles: async () => ({ confirmed: true }),
    hostCleanupEntry: async () => {},
    hostAutoUpgrade: async () => {},
    requireNode: (pid, nid) => store.getNode(pid, nid),
    requireProject: (pid) => store.getProject(pid),
    normalizeNodeReport: (r) => r,
    sessionUsage: async () => null,
    verifyManagedMergeWorktree: async () => wtDir,
    getGpuJobRunner: () => ({
      settleWaitMs: 18_000,
      abortNodeJobs: () => 1,
      waitNodeJobsSettled: async (_pid, _nid, timeoutMs) => {
        observedWaitMs = timeoutMs;
        return { settled: false };
      },
    }),
  });
  await term.hostEnd(
    { projectId, nodeId: 'n-0001', owner: { currentAttempt: 1, sessionId: 'sess-kill' }, phase: 'running', controller: new AbortController(), rawAdmissionLease: { leaseId: 'l1', broker: 'local-pool', resources: {} } },
    'timeout',
  );
  assert.equal(observedWaitMs, 18_000, 'host-terminal must honor runner settleWaitMs >= 15s instead of truncating at 3.5s');

  // killSessionJobs honors custom killWaitMs and exits cleanly once stopping job finishes.
  let polls = 0;
  const jobs = {
    list: () => {
      polls += 1;
      return [{ id: 'j1', owner: 'sess-kill', status: polls < 4 ? 'stopping' : 'cancelled' }];
    },
    kill: () => 'requested',
  };
  assert.deepEqual(await killSessionJobs({ get: () => jobs }, 'sess-kill', { killWaitMs: 500, pollMs: 10 }), ['j1']);
});

test('F4 review-pass: branch-emitted new_direction alone does not wake lab-chief under autonomous optimize mode', async (t) => {
  assert.equal(isAutonomousOptimizeProject({ autoState: { strategy: 'autonomous', autonomy: { goalPolicy: 'optimize' } } }), true);
  assert.equal(isAutonomousOptimizeProject({ config: { auto: { strategy: 'autonomous', autonomy: { goalPolicy: 'optimize' } } } }), true);
  assert.equal(isAutonomousOptimizeProject({ autoState: { strategy: 'autonomous', autonomy: { goalPolicy: 'stop' } } }), false);

  const { root, store, kernel } = await makeStore(t);
  const projectId = 'p-opt-no-chief';
  await store.saveProject({
    id: projectId,
    name: projectId,
    mode: 'auto',
    revision: 1,
    repo: { path: root, worktreeRoot: join(root, 'wt'), baseCommit: BASE_COMMIT },
    counters: { nodes: 1, nextNodeSeq: 2, eventSeq: 0 },
    knownHypotheses: ['rocblas_split'],
    autoState: { strategy: 'autonomous', status: 'running', autonomy: { goalPolicy: 'optimize', goal: 'minimize latency' } },
    config: normalizeConfig({ executionMode: 'local', resourcePools: { gpu: 1 } }),
  });
  await store.saveNode(projectId, {
    id: 'n-0001',
    projectId,
    kind: 'experiment',
    status: 'completed',
    title: 'New fused kernel',
    prompt: 'Try fused kernel',
    hypothesis: 'single_kernel_mfma',
    report: { summary: '5.1ms', metrics: { latency_ms: 5.1 }, success: true, hypothesis: 'single_kernel_mfma' },
    git: { headCommit: COMMIT_1, baseCommit: BASE_COMMIT, branch: 'dshex/p/n-0001' },
    timestamps: { createdAt: 1, completedAt: 2 },
  });
  kernel.load(projectId);

  const rolesCalled = [];
  const reviewPass = createReviewPass({
    requireProject: (pid) => store.getProject(pid),
    withProjectLockIfNeeded: (_pid, fn) => fn(),
    commitMutations: async () => ({ ok: true }),
    saveRun: async () => {},
    runRole: async (_project, role) => {
      rolesCalled.push(role);
      if (role === 'branch') {
        return {
          record: {
            id: 'run-br-1',
            role: 'branch',
            status: 'completed',
            output: {
              branchId: 'n-0001',
              health: 'healthy',
              verified: [],
              ruledOut: [],
              candidates: [],
              escalate: true,
              reasonCodes: ['new_direction'],
              evidence: [{ nodeId: 'n-0001', field: 'report.summary', quote: '5.1ms' }],
            },
          },
          failure: null,
        };
      }
      if (role === 'lead') {
        return {
          record: { id: 'run-lead-1', role: 'lead', status: 'completed', output: { analysis: 'ok', proposals: [] } },
          failure: null,
        };
      }
      throw new Error(`unexpected role call: ${role}`);
    },
    applyAdvisorOutput: async () => ({ createdNodeIds: [], rejected: [], proposalResults: [] }),
    ctx: {},
    store,
    cluster: null,
    kernel,
  });

  const cycle = { id: 'cyc-1', autonomous: true, errors: [], skipped: [] };
  await reviewPass.runHierarchyPass(projectId, cycle);
  assert.ok(rolesCalled.includes('branch'));
  assert.equal(rolesCalled.includes('chief'), false, 'lab-chief must NOT be woken for branch-emitted new_direction in autonomous optimize mode');
  assert.deepEqual(cycle.hierarchy.escalations['n-0001'], []);
});

test('processGroupAlive filters Linux Z/X zombies while failing closed on live threads, D-state, and EPERM', async (t) => {
  const procRoot = await mkdtemp(join(tmpdir(), 'mi-fake-proc-'));
  t.after(() => rm(procRoot, { recursive: true, force: true }));

  const writeStat = async (pid, comm, state, pgrp, tasks = null) => {
    const dir = join(procRoot, String(pid));
    await mkdir(join(dir, 'task'), { recursive: true });
    // Standard Linux /proc/<pid>/stat layout after "(comm) ": state ppid pgrp ... (20th field = starttime)
    const fields = [state, '1', String(pgrp), '1', '0', '-1', '0', '0', '0', '0', '0', '0', '0', '0', '0', '20', '0', '1', '0', '123456'];
    const line = `${pid} (${comm}) ${fields.join(' ')}\n`;
    await writeFile(join(dir, 'stat'), line, 'utf8');
    const taskRows = tasks ?? [{ tid: pid, state }];
    for (const row of taskRows) {
      const tDir = join(dir, 'task', String(row.tid));
      await mkdir(tDir, { recursive: true });
      const tFields = [row.state, '1', String(pgrp), '1', '0', '-1', '0', '0', '0', '0', '0', '0', '0', '0', '0', '20', '0', '1', '0', '123456'];
      await writeFile(join(tDir, 'stat'), `${row.tid} (${comm}) ${tFields.join(' ')}\n`, 'utf8');
    }
  };

  const okKill = () => {};
  const esrchKill = () => { const err = new Error('ESRCH'); err.code = 'ESRCH'; throw err; };
  const epermKill = () => { const err = new Error('EPERM'); err.code = 'EPERM'; throw err; };

  // 1. Pure Z-state zombie (including parentheses/spaces in comm) -> treated as dead (false)
  await writeStat(5001, 'python3 (gpu)', 'Z', 5001);
  await writeStat(5002, 'hip_worker', 'X', 5001);
  assert.equal(processGroupAlive(5001, { platform: 'linux', procRoot, killFn: okKill }), false);

  // 2. Z-state main thread with a sibling D-state thread still tearing down KFD -> alive (true)
  await writeStat(5010, 'python3', 'Z', 5010, [
    { tid: 5010, state: 'Z' },
    { tid: 5011, state: 'D' },
  ]);
  assert.equal(processGroupAlive(5010, { platform: 'linux', procRoot, killFn: okKill }), true);

  // 3. Mix of Z zombie and live D-state child in same pgrp -> alive (true)
  await writeStat(5020, 'bash', 'Z', 5020);
  await writeStat(5021, 'python3', 'D', 5020);
  assert.equal(processGroupAlive(5020, { platform: 'linux', procRoot, killFn: okKill }), true);

  // 4. ESRCH -> dead immediately; EPERM -> fail closed (true); unreadable procRoot -> fail closed (true)
  assert.equal(processGroupAlive(5020, { platform: 'linux', procRoot, killFn: esrchKill }), false);
  assert.equal(processGroupAlive(5020, { platform: 'linux', procRoot, killFn: epermKill }), true);
  assert.equal(processGroupAlive(5001, { platform: 'linux', procRoot: join(procRoot, 'missing'), killFn: okKill }), true);
});

test('auto.js & orchestrator.js exclude empty 0.01s polls and malformed-JSON retries from maxCycles=50 budget', async (t) => {
  const { root, store, kernel } = await makeStore(t);
  const projectId = 'p-empty-poll-cycles';
  await store.saveProject({
    id: projectId,
    name: projectId,
    mode: 'auto',
    revision: 1,
    repo: { path: root, worktreeRoot: join(root, 'wt'), baseCommit: BASE_COMMIT },
    counters: { nodes: 2, nextNodeSeq: 3, eventSeq: 0, cycles: 0 },
    branchReviews: [{ eventKey: 'n-0001:completed:2' }],
    config: {
      ...normalizeConfig({ executionMode: 'local', resourcePools: { gpu: 1 }, maxRunningNodes: 2 }),
      auto: { maxCycles: 3, idleCycleLimit: 3, maxWallClockMs: 4 * 60 * 60_000 },
      planning: { minRemainingMs: 600_000, planLatencyMs: 600_000, safetyFactor: 1, debounceMs: 0, minGapMs: 0 },
    },
  });
  await store.saveNode(projectId, {
    id: 'n-0001',
    projectId,
    kind: 'experiment',
    status: 'completed',
    title: 'reviewed leaf without review.reviewedHeadCommit',
    prompt: 'baseline',
    git: { headCommit: COMMIT_1, baseCommit: BASE_COMMIT, branch: 'dshex/p/n-0001' },
    timestamps: { createdAt: 1, completedAt: 2 },
  });
  await store.saveNode(projectId, {
    id: 'n-0002',
    projectId,
    kind: 'experiment',
    status: 'running',
    parentId: 'n-0001',
    title: 'long running kernel job',
    prompt: 'optimize kernel',
    needs: { gpu: 0 },
    timeboxMs: 30 * 60_000,
    timestamps: { createdAt: 3, startedAt: Date.now() },
  });
  kernel.load(projectId);

  // 1. Real orchestrator.step() with no fresh branch events / pending candidates marks cycle.emptyPoll=true
  // and does not increment project.counters.cycles.
  const orch = createOrchestrator({
    ctx: {
      agents: { get: () => ({ id: 'ctrl' }), create: async () => ({ agent: { id: 'ctrl' }, dispose: async () => {} }) },
      agentPresets: { mount: async () => {} },
      subagents: { startActivation: async () => { throw new Error('must not invoke LLM on empty poll'); } },
      sessionQuery: { readSurface: async () => ({ events: [] }) },
    },
    store,
    kernel,
    git: { commitWorktree: async () => ({ head: COMMIT_1 }), tagCommit: async () => {} },
    runtime: { start: async () => {} },
  });
  t.after(() => orch.dispose());

  const noopRes = await orch.step(projectId, 'low_water');
  assert.equal(isEmptyPollCycle(noopRes.cycle), true);
  assert.equal(noopRes.cycle.emptyPoll, true);
  assert.equal(noopRes.cycle.budgetCounted, false);
  assert.equal(store.getProject(projectId).counters.cycles ?? 0, 0, 'empty poll must not increment persisted counters.cycles');

  // 2. Repeated empty polls + malformed invalid_json retries through auto.js must NEVER consume maxCycles=3!
  let stepMode = 'empty';
  let stepCalls = 0;
  const mockOrch = {
    pendingCandidateCount: () => (stepMode === 'json_retry' || stepMode === 'real' ? 1 : 0),
    blockedCandidateCount: () => (stepMode === 'empty' ? 2 : 0),
    cancelProjectRuns: async () => {},
    step: async () => {
      stepCalls += 1;
      if (stepMode === 'empty') {
        return {
          created: [],
          started: [],
          skipped: [{ stage: 'advisor', reason: 'no new branch events' }],
          errors: [],
          cycle: {
            id: `cyc-noop-${stepCalls}`,
            startedAt: Date.now(),
            endedAt: Date.now(),
            createdNodeIds: [],
            startedNodeIds: [],
            skipped: [{ stage: 'advisor', reason: 'no new branch events' }],
            errors: [],
            hierarchy: { planTrigger: 'noop', branchRuns: [] },
            emptyPoll: true,
            budgetCounted: false,
          },
        };
      }
      if (stepMode === 'json_retry') {
        return {
          created: [],
          started: [],
          skipped: [{ stage: 'advisor', reason: 'lead_failed' }],
          errors: ['lead: invalid JSON [code=invalid_json; retryable=false]'],
          cycle: {
            id: `cyc-json-${stepCalls}`,
            leadRunId: `run-lead-${stepCalls}`,
            leadFailure: { errorCode: 'invalid_json', retryable: false, errorDetail: { parseError: 'Unexpected end of JSON input' } },
            createdNodeIds: [],
            startedNodeIds: [],
            skipped: [{ stage: 'advisor', reason: 'lead_failed' }],
            errors: ['lead: invalid JSON [code=invalid_json; retryable=false]'],
          },
        };
      }
      return {
        created: ['n-0003'],
        started: [],
        skipped: [],
        errors: [],
        cycle: {
          id: `cyc-real-${stepCalls}`,
          leadRunId: `run-lead-real-${stepCalls}`,
          createdNodeIds: ['n-0003'],
          startedNodeIds: [],
          skipped: [],
          errors: [],
        },
      };
    },
  };

  const auto = createAutoController({
    store,
    kernel,
    orchestrator: mockOrch,
    dispatchOnce: async () => ({ started: 0, skipped: [] }),
    intervalMs: 60_000,
  });
  t.after(() => auto.dispose());

  await auto.start(projectId);
  // Running node + branchReviews already covering n-0001 + blockedCandidates -> must NOT spin or burn cycles!
  for (let i = 0; i < 6; i += 1) {
    await auto.tick();
  }
  assert.equal(auto.statusOf(projectId).cycles, 0, 'waiting-period empty polls must not count toward maxCycles');
  assert.equal(auto.statusOf(projectId).status, 'running');

  // Switch to malformed JSON retry mode: invalid_json backs off cleanly without counting toward maxCycles or errorStreak
  stepMode = 'json_retry';
  auto.notifyChange(projectId); // clears planSkipUntil cooldown immediately
  await auto.tick();
  const afterJson = auto.statusOf(projectId);
  assert.equal(afterJson.cycles, 0, 'retryable invalid_json failure must not consume maxCycles');
  assert.equal(afterJson.errorStreak, 0, 'first invalid_json failure must back off instead of tripping errorStreak');
  assert.equal(afterJson.lastLeadRetryable, true);
  assert.ok(afterJson.leadBackoffUntil > Date.now(), 'invalid_json must set leadBackoffUntil');
  assert.equal(afterJson.status, 'running');

  // Switch to real productive cycle: clear backoff via stop/start and confirm real cycle DOES count!
  stepMode = 'real';
  await auto.stop(projectId);
  await auto.start(projectId);
  await auto.tick();
  assert.equal(auto.statusOf(projectId).cycles, 1, 'real productive cycle must increment cycles');

  // 3. Reload recovery skips persisted emptyPoll cycles and only counts real cycles.
  const reloadProjectId = 'p-reload-empty-poll';
  await store.saveProject({
    id: reloadProjectId,
    name: reloadProjectId,
    mode: 'auto',
    revision: 1,
    repo: { path: root, worktreeRoot: join(root, 'wt2'), baseCommit: BASE_COMMIT },
    counters: { nodes: 1, nextNodeSeq: 2, eventSeq: 0 },
    autoState: { status: 'running', startedAt: 100, cycles: 0, lastCycleAt: 100, cyclesTotal: 0 },
    config: normalizeConfig({ executionMode: 'local', resourcePools: { gpu: 1 } }),
  });
  await store.saveCycle(reloadProjectId, { id: 'c-empty-1', projectId: reloadProjectId, autoGeneration: 100, endedAt: 110, emptyPoll: true, budgetCounted: false });
  await store.saveCycle(reloadProjectId, { id: 'c-empty-2', projectId: reloadProjectId, autoGeneration: 100, endedAt: 120, emptyPoll: true, budgetCounted: false });
  await store.saveCycle(reloadProjectId, { id: 'c-real-1', projectId: reloadProjectId, autoGeneration: 100, endedAt: 130, leadRunId: 'r1' });
  const reloadedAuto = createAutoController({ store, kernel, orchestrator: mockOrch, intervalMs: 60_000 });
  t.after(() => reloadedAuto.dispose());
  assert.equal(reloadedAuto.statusOf(reloadProjectId).cycles, 1, 'reload must skip emptyPoll cycles and count only real cycles');
});

test('W1-1: optimize mode resists 4s goalReached flash-stop while substantial wall-clock budget remains', async (t) => {
  const { root, store, kernel } = await makeStore(t);
  const projectId = 'p-opt-no-flash-stop';
  await store.saveProject({
    id: projectId,
    name: projectId,
    brief: 'Maximize GEMM throughput on DCU',
    mode: 'manual',
    revision: 1,
    repo: { path: root, worktreeRoot: join(root, 'wt'), baseCommit: BASE_COMMIT, baseBranch: 'main' },
    counters: { nodes: 1, nextNodeSeq: 2, eventSeq: 0 },
    config: normalizeConfig({
      executionMode: 'local',
      resourcePools: { gpu: 2 },
      maxNodes: 30,
      auto: { maxCycles: 50, idleCycleLimit: 2, maxWallClockMs: 4 * 60 * 60_000 },
    }),
  });
  await store.saveNode(projectId, {
    id: 'n-0001',
    projectId,
    rev: 1,
    status: 'completed',
    title: 'Baseline kernel passes tests',
    prompt: 'build baseline',
    execution: DEFAULT_EXEC,
    needs: { gpu: 1 },
    timeboxMs: 600_000,
    git: { headCommit: COMMIT_1, baseCommit: BASE_COMMIT },
    report: { summary: '1.2x baseline passes', metrics: [{ name: 'speedup', value: '1.20', unit: 'x' }], success: true },
    timestamps: { createdAt: 1, completedAt: 10 },
  });
  kernel.load(projectId);

  const reviewCalls = [];
  const auto = createAutoController({
    store,
    kernel,
    cluster: null,
    dispatchOnce: async () => ({ started: 0, skipped: [] }),
    orchestrator: {
      step: async () => ({ created: [], started: [], errors: [], cycle: { id: 'c1', leadRunId: 'r1' } }),
      async autonomousReview(_pid, ctx) {
        reviewCalls.push(ctx);
        return { action: 'achieved', sourceId: ctx.sourceId, reason: 'Baseline passed.', evidence: 'metric:0', runId: `rev-${reviewCalls.length}` };
      },
      cancelProjectRuns: async () => {},
    },
  });
  t.after(() => auto.dispose());

  await auto.start(projectId, { strategy: 'autonomous', autonomy: { goal: 'Pass tests and maximize speedup', goalPolicy: 'optimize', maxRecoveries: 4 } });

  // First tick: goalCheck marks goalReached=true and records bestNodeId=n-0001.
  await auto.tick();
  assert.equal(auto.statusOf(projectId).status, 'running');
  assert.equal(auto.statusOf(projectId).autonomy.goalReached, true);

  // Next ticks trigger idleStreak >= idleCycleLimit -> noProgress.
  // Because >75% of the 4h wall-clock budget remains, optimize mode MUST nudge exploration
  // instead of flash-stopping as goalReached!
  await auto.tick();
  await auto.tick();
  const afterFirstNoProgress = auto.statusOf(projectId);
  assert.equal(afterFirstNoProgress.status, 'running', 'optimize mode with 4h budget remaining must not flash-stop on first noProgress');
  assert.equal(afterFirstNoProgress.autonomy.optimizeNudges, 1);
  assert.match(afterFirstNoProgress.autonomy.lastDecision ?? '', /仍剩余大量墙钟预算.*提出新实验分支/);
  assert.ok(store.getProject(projectId).autoState.autonomy.pendingDecisionFollowUp?.id);
  assert.ok(reviewCalls.some((c) => c.reason === 'noProgress' && c.wallBudget?.configured === true && c.wallBudget?.remainingRatio > 0.9));

  // Exhaust the remaining optimizeNudges (cap = maxRecoveries = 4); once nudges are
  // exhausted without planner progress, the next noProgress settles cleanly as goalReached.
  for (let round = 0; round < 12 && auto.statusOf(projectId).status === 'running'; round += 1) {
    await auto.tick();
  }
  assert.equal(auto.statusOf(projectId).autonomy.optimizeNudges, 4);
  assert.equal(auto.statusOf(projectId).status, 'paused');
  assert.equal(auto.statusOf(projectId).pauseReason, 'goalReached');
});

test('W1-2: goalPlateau enforces wall-budget, sub-baseline speedup, and in-flight sibling deferral', async (t) => {
  const { root, store, kernel } = await makeStore(t);
  const projectId = 'p-plateau-guards';
  await store.saveProject({
    id: projectId,
    name: projectId,
    brief: 'Beat PyTorch baseline on K100',
    mode: 'auto',
    revision: 1,
    repo: { path: root, worktreeRoot: join(root, 'wt'), baseCommit: BASE_COMMIT },
    counters: { nodes: 6, nextNodeSeq: 7, eventSeq: 0 },
    autoState: {
      status: 'running',
      strategy: 'autonomous',
      startedAt: 1000,
      autonomy: { goal: 'Beat 1.0x PyTorch', goalPolicy: 'optimize', goalReached: false, maxRecoveries: 6 },
    },
    config: normalizeConfig({
      executionMode: 'local',
      resourcePools: { gpu: 2 },
      auto: { maxCycles: 50, maxWallClockMs: 4 * 60 * 60_000 },
    }),
  });
  for (let i = 1; i <= 5; i += 1) {
    await store.saveNode(projectId, {
      id: `n-000${i}`,
      projectId,
      rev: 1,
      status: 'completed',
      title: `Attempt ${i}`,
      prompt: 'opt',
      execution: DEFAULT_EXEC,
      needs: { gpu: 1 },
      timeboxMs: 600_000,
      git: { headCommit: COMMIT_1, baseCommit: BASE_COMMIT },
      report: {
        summary: '0.919x slower than baseline',
        metrics: [{ name: 'speedup_vs_pytorch', value: '0.919x', unit: 'x' }],
        success: true,
      },
      timestamps: { createdAt: i, completedAt: i + 10 },
    });
  }
  await store.saveNode(projectId, {
    id: 'n-0006',
    projectId,
    rev: 1,
    status: 'running',
    title: 'In-flight sibling branch',
    prompt: 'try mmac',
    execution: DEFAULT_EXEC,
    needs: { gpu: 1 },
    timeboxMs: 600_000,
    git: { headCommit: BASE_COMMIT, baseCommit: BASE_COMMIT },
    timestamps: { createdAt: 20 },
  });
  kernel.load(projectId);

  const orchestrator = createOrchestrator({
    ctx: {
      get: () => null,
      agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'simulated' }) },
      agents: { get: () => ({ agent: { id: 'ctrl' } }), create: async () => ({ agent: { id: 'ctrl' } }), resume: async () => ({ agent: { id: 'ctrl' } }) },
      agentPresets: { mount: async () => {} },
      sessionQuery: { async readSurface() { return { events: [] }; } },
      subagents: {
        async startActivation() {
          return {
            result: Promise.resolve({
              stopReason: 'completed',
              structured: {
                action: 'plateau',
                sourceId: 'n-0005',
                scope: 'internal',
                title: '',
                prompt: '',
                reason: 'Plateaued.',
                evidence: 'metric:0',
              },
            }),
            async dispose() {},
          };
        },
      },
      on: () => () => {},
    },
    store,
    kernel,
    runtime: { start: async () => ({}), cancel: async () => ({}) },
  });
  t.after(() => orchestrator.dispose());

  // 1. In-flight sibling running -> plateau rejected.
  const withInFlight = await orchestrator.autonomousReview(projectId, {
    generation: 1000,
    reason: 'goalCheck',
    sourceId: 'n-0005',
    attempt: 1,
    wallBudget: { configured: true, maxWallClockMs: 4 * 3600_000, elapsedWallMs: 3 * 3600_000, remainingWallMs: 3600_000, remainingRatio: 0.25 },
    isCurrent: () => true,
  });
  assert.equal(withInFlight.action, 'continue');
  assert.match(withInFlight.reason, /并行分支/);

  // 2. Finish n-0006 -> still rejected while remainingWallRatio > 0.35 && completedCount < 10.
  const n6 = store.getNode(projectId, 'n-0006');
  n6.status = 'completed';
  n6.report = { summary: '0.92x', metrics: [{ name: 'speedup_vs_pytorch', value: '0.92', unit: 'x' }], success: true };
  await store.saveNode(projectId, n6);

  const highBudget = await orchestrator.autonomousReview(projectId, {
    generation: 1000,
    reason: 'goalCheck',
    sourceId: 'n-0005',
    attempt: 1,
    wallBudget: { configured: true, maxWallClockMs: 4 * 3600_000, elapsedWallMs: 60 * 60_000, remainingWallMs: 180 * 60_000, remainingRatio: 0.75 },
    isCurrent: () => true,
  });
  assert.equal(highBudget.action, 'continue');
  assert.match(highBudget.reason, /剩余墙钟预算/);

  // 3. Even with low wall budget (0.20), sub-baseline speedup 0.919x with 6 completed (< 8) is rejected!
  const subBaseline = await orchestrator.autonomousReview(projectId, {
    generation: 1000,
    reason: 'goalCheck',
    sourceId: 'n-0005',
    attempt: 1,
    wallBudget: { configured: true, maxWallClockMs: 4 * 3600_000, elapsedWallMs: 3.2 * 3600_000, remainingWallMs: 0.8 * 3600_000, remainingRatio: 0.20 },
    isCurrent: () => true,
  });
  assert.equal(subBaseline.action, 'continue');
  assert.match(subBaseline.reason, /超过基线/);

  // 4. Driver-level safety net: even if a mocked orchestrator returns action='plateau',
  // autonomy.js defers pausing while any sibling node is running or runnable!
  const runningNode = store.getNode(projectId, 'n-0006');
  runningNode.status = 'running';
  await store.saveNode(projectId, runningNode);
  const pReset = store.getProject(projectId);
  pReset.mode = 'manual';
  pReset.autoState = { status: 'stopped' };
  await store.saveProject(pReset);
  const auto = createAutoController({
    store,
    kernel,
    cluster: null,
    dispatchOnce: async () => ({ started: 0, skipped: [] }),
    orchestrator: {
      step: async () => ({ created: [], started: [], errors: [], cycle: { id: 'c-plat', leadRunId: 'r-plat' } }),
      autonomousReview: async () => ({ action: 'plateau', sourceId: 'n-0005', reason: 'mock plateau', evidence: 'metric:0', runId: 'r-mock' }),
      cancelProjectRuns: async () => {},
    },
  });
  t.after(() => auto.dispose());
  await auto.start(projectId, { strategy: 'autonomous', autonomy: { goal: 'Beat 1.0x', goalPolicy: 'optimize', maxRecoveries: 4 } });
  await auto.tick();
  assert.equal(auto.statusOf(projectId).status, 'running', 'driver must defer goalPlateau while sibling node n-0006 is running');
});

test('W1-3: REPORT_LIMITS.summary=1200 and worker prompts carry 4-level rich ancestor context with anti-dogma guard', async (t) => {
  assert.equal(REPORT_LIMITS.summary, 1200);
  const normalized = normalizeNodeReport({ summary: 'x'.repeat(1350), success: true });
  assert.equal(normalized.summary.length, 1200);

  const { root, store, kernel } = await makeStore(t);
  const projectId = 'p-rich-ancestors';
  const wtDir = join(root, 'wt-n5');
  await mkdir(wtDir, { recursive: true });
  await store.saveProject({
    id: projectId,
    name: projectId,
    brief: 'Optimize BW1000 GEMM',
    mode: 'manual',
    revision: 1,
    repo: { path: root, worktreeRoot: join(root, 'wt'), baseCommit: BASE_COMMIT },
    counters: { nodes: 6, nextNodeSeq: 7, eventSeq: 0 },
    config: normalizeConfig({ executionMode: 'local', resourcePools: { gpu: 1 } }),
  });
  for (let i = 1; i <= 4; i += 1) {
    await store.saveNode(projectId, {
      id: `n-000${i}`,
      projectId,
      parentId: i === 1 ? null : `n-000${i - 1}`,
      rev: 1,
      status: 'completed',
      title: `Gen ${i}`,
      prompt: `step ${i}`,
      execution: DEFAULT_EXEC,
      needs: { gpu: 1 },
      timeboxMs: 600_000,
      git: { headCommit: COMMIT_1, baseCommit: BASE_COMMIT },
      report: {
        summary: `Summary gen ${i}: observed ISA behavior ${i}`,
        metrics: [{ name: `ms_g${i}`, value: `${5 - i * 0.5}`, unit: 'ms' }],
        changes: [`changed_tile_${i}`],
        next: [`try_v_mmac_${i}`],
        risks: [`unverified_claim_${i}`],
        success: true,
      },
      timestamps: { createdAt: i, completedAt: i + 1 },
    });
  }
  await store.saveNode(projectId, {
    id: 'n-0009',
    projectId,
    parentId: null,
    rev: 1,
    status: 'completed',
    title: 'Secondary merge parent',
    prompt: 'side branch',
    execution: DEFAULT_EXEC,
    needs: { gpu: 1 },
    timeboxMs: 600_000,
    git: { headCommit: COMMIT_2, baseCommit: BASE_COMMIT },
    report: { summary: 'Fast epilogue path', metrics: [{ name: 'epilogue_ms', value: '0.89', unit: 'ms' }], success: true },
    timestamps: { createdAt: 2, completedAt: 3 },
  });
  await store.saveNode(projectId, {
    id: 'n-0005',
    projectId,
    parentId: 'n-0004',
    parentIds: ['n-0004', 'n-0009'],
    rev: 1,
    status: 'planned',
    title: 'Gen 5 deep kernel',
    prompt: 'combine best kernel and verify v_mmac',
    execution: DEFAULT_EXEC,
    needs: { gpu: 1 },
    timeboxMs: 600_000,
    currentAttempt: 1,
    attempts: [{
      index: 1, attempt: 1, status: 'failed', stopReason: 'timeout', startedAt: 1, endedAt: 601_000,
      error: 'previous attempt timed out at 600s',
      model: { provider: 'deepseek', model: 'deepseek-v4.1-flash' },
      recovery: {
        status: 'failed', stopReason: 'timeout', errorCode: 'run_timeout',
        error: 'previous attempt timed out at 600s',
        report: {
          summary: 'previous partial result', success: false,
          metrics: [{ name: 'old_ms', value: '12', unit: 'ms' }],
          risks: ['previous risk'],
        },
        git: { headCommit: COMMIT_2, baseCommit: BASE_COMMIT },
      },
    }],
    claim: { leaseId: 'l-rich', projectId, nodeId: 'n-0005', broker: 'local-pool', resources: { gpu: 1 } },
    git: { baseCommit: COMMIT_1, worktreePath: wtDir },
    timestamps: { createdAt: 10 },
  });
  kernel.load(projectId);

  let capturedPrompt = '';
  const launch = createHostLaunch({
    ctx: {
      subagents: {
        async startActivation(opts) {
          capturedPrompt = opts?.prompt?.[0]?.text ?? opts?.request?.prompt?.[0]?.text ?? '';
          return { result: new Promise(() => {}), async dispose() {} };
        },
      },
    },
    store,
    kernel,
    git: {
      ensureWorktree: async () => ({ worktreePath: wtDir, branch: 'dshex/p/n-0005' }),
    },
    active: new Map(),
    hostAdmission: {
      request: async () => ({ granted: true, lease: { leaseId: 'l-rich', broker: 'local-pool', resources: { gpu: 1 } } }),
      verify: async () => true,
      beforeEffects: async () => ({ ok: true }),
      release: async () => ({ released: true }),
      finalize: async () => ({ released: true }),
    },
    cluster: null,
    lifetime: new AbortController(),
    deadlines: new Map(),
    onTerminated: () => {},
    hostChange: async (_entry, _ev, fn) => {
      const p = store.getProject(projectId);
      const n = store.getNode(projectId, 'n-0005');
      fn(n, p);
      await store.saveNode(projectId, n);
      return n;
    },
    hostLive: () => store.getNode(projectId, 'n-0005'),
    hostNode: () => store.getNode(projectId, 'n-0005'),
    hostResult: (_e, status) => ({ startOutcome: { status } }),
    requireProject: (pid) => store.getProject(pid),
    requireNode: (pid, nid) => store.getNode(pid, nid),
    hostCleanupEntry: async () => {},
    hostDisposeHandles: async () => ({ confirmed: true }),
    recordActivity: async () => {},
    prepareMerge: async () => {},
    mergePrompt: () => '',
    onMergeTurnEnd: async () => {},
    hostFinish: async () => {},
    hostEnd: async () => ({ startOutcome: { status: 'held' } }),
    ensureAnchor: async () => ({ id: 'anchor-1' }),
    NODE_REPORT_SCHEMA: { type: 'object', properties: {} },
    resolveNodeSelection: async () => ({ provider: 'deepseek', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' }),
    selectionToAgentOptions: (s) => s,
  });

  await launch.hostStart(projectId, 'n-0005', {
    source: 'manual',
    decisionId: 'dec-rich',
    lease: { leaseId: 'l-rich', projectId, nodeId: 'n-0005', broker: 'local-pool', resources: { gpu: 1 } },
  });
  for (const needle of [
    'Summary gen 1', 'Summary gen 4', 'ms_g1=4.5 ms', 'changed_tile_4', 'try_v_mmac_4', 'unverified_claim_1',
    'Fast epilogue path', 'epilogue_ms=0.89 ms', 'merge-parent', 'Treat ancestor reports as working notes',
    'at most 1200 characters', 'Previous attempts on this node', 'Attempt 1', 'stopReason=timeout',
    'errorCode=run_timeout', 'previous attempt timed out at 600s', 'old_ms=12 ms', 'previous risk',
    'does NOT by itself prove the research hypothesis is false',
  ]) {
    assert.ok(capturedPrompt.includes(needle), `worker prompt missing expected context: ${needle}`);
  }
});

test('W1-4: lightweight control roles cap inherited max reasoningEffort to medium while honoring explicit role pins and worker max', async (t) => {
  const project = {
    id: 'p-effort',
    name: 'p-effort',
    revision: 1,
    repo: { path: '/tmp/p-effort' },
    config: normalizeConfig({
      executionMode: 'local',
      models: {
        default: { provider: 'deepseek', model: 'deepseek-v4.1-flash' },
        defaultEffort: 'max',
        roles: {
          scheduler: { reasoningEffort: 'max' },
        },
      },
    }),
  };
  const ctx = {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      resolveModelInfo: async (_p, m) => ({
        id: m,
        reasoning: { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'max' }], defaultEffort: 'low' },
      }),
    },
  };

  // Worker keeps full max.
  const workerSel = capControlRoleEffort(project, 'worker', resolveModelSelection(ctx, project, null, 'worker'));
  assert.equal(workerSel.reasoningEffort, 'max');

  // Unpinned control roles (branch/lead/chief/advisor/gc) inherit max -> capped to medium
  // with project-default effortSource, which validateModelSelection safely steps down to low
  // when medium is unsupported.
  for (const role of ['branch', 'lead', 'chief', 'advisor', 'gc']) {
    const raw = resolveModelSelection(ctx, project, null, role);
    assert.equal(raw.reasoningEffort, 'max');
    const capped = capControlRoleEffort(project, role, raw);
    assert.equal(capped.reasoningEffort, 'medium', `${role} must cap inherited max -> medium`);
    assert.equal(capped.effortSource, 'project-default');
    const validated = await validateModelSelection(ctx, project, capped);
    assert.equal(validated.reasoningEffort, 'low', `${role} capped medium must downgrade cleanly to low on off/low/max models`);
  }

  // Explicit role pin (scheduler: max) is preserved.
  const schedSel = capControlRoleEffort(project, 'scheduler', resolveModelSelection(ctx, project, null, 'scheduler'));
  assert.equal(schedSel.reasoningEffort, 'max', 'explicit role reasoningEffort pin must be preserved');

  // End-to-end GC runner passes capped effort to activation.
  const { root, store, kernel } = await makeStore(t);
  await store.saveProject({ ...project, repo: { path: root, worktreeRoot: join(root, 'wt'), baseCommit: BASE_COMMIT }, counters: { nodes: 1, nextNodeSeq: 2, eventSeq: 0 } });
  await store.saveNode('p-effort', {
    id: 'n-0001', projectId: 'p-effort', rev: 1, status: 'failed', title: 'fail', prompt: 'run',
    execution: DEFAULT_EXEC, needs: { gpu: 1 }, timeboxMs: 600_000, currentAttempt: 1,
    git: { worktreePath: root, baseCommit: BASE_COMMIT },
    error: { code: 'timeout', message: 'timed out' },
    timestamps: { createdAt: 1, completedAt: 2 },
  });
  kernel.load('p-effort');
  let gcAgentOptions = null;
  const gc = createGcRunner({
    ctx: { on: () => () => {} },
    store,
    kernel,
    orchestrator: { ensureController: async () => ({ agent: { id: 'ctrl' } }) },
    start: async (_ctx, opts) => {
      gcAgentOptions = opts.request.agentOptions;
      return {
        result: Promise.resolve({
          structuredOutput: { cause: 'timeout', leftovers: [], cleanupRequested: false, recommendation: 'retry', summary: 'ok' },
        }),
      };
    },
  });
  t.after(() => gc.dispose());
  await gc.run('p-effort', 'n-0001', { kind: 'timeout', reason: 'exceeded' });
  assert.equal(gcAgentOptions?.reasoningEffort, 'medium', 'GC runner must cap inherited max reasoningEffort to medium');
});

test('W1-5: gpu-job-exec buildChildEnv and deviceCommand preserve C++/HIP build toolchain env vars while scrubbing visibility & secrets', () => {
  const hostEnv = {
    PATH: '/opt/dtk/bin:/usr/bin',
    CXX: 'hipcc',
    CC: 'gcc',
    CXXFLAGS: '-O3',
    CFLAGS: '-O2',
    PYTORCH_ROCM_ARCH: 'gfx928',
    AMDGPU_TARGETS: 'gfx928',
    CMAKE_BUILD_TYPE: 'Release',
    MAX_JOBS: '8',
    ROCR_VISIBLE_DEVICES: '0,1',
    HYGON_VISIBLE_DEVICES: '0,1',
    HIP_VISIBLE_DEVICES: '0',
    GIT_DIR: '/leak/.git',
    OPENAI_API_KEY: 'sk-secret',
    DEEPSEEK_API_KEY: 'sk-ds-secret',
  };
  const childEnv = buildChildEnv('3', 'job-1', 'n-0001', 'gpu-0001', hostEnv);
  assert.equal(childEnv.CXX, 'hipcc');
  assert.equal(childEnv.CC, 'gcc');
  assert.equal(childEnv.CXXFLAGS, '-O3');
  assert.equal(childEnv.CFLAGS, '-O2');
  assert.equal(childEnv.PYTORCH_ROCM_ARCH, 'gfx928');
  assert.equal(childEnv.AMDGPU_TARGETS, 'gfx928');
  assert.equal(childEnv.CMAKE_BUILD_TYPE, 'Release');
  assert.equal(childEnv.MAX_JOBS, '8');
  assert.equal(childEnv.HIP_VISIBLE_DEVICES, '3');
  assert.equal(childEnv.CUDA_VISIBLE_DEVICES, '3');
  assert.equal(childEnv.ROCR_VISIBLE_DEVICES, undefined);
  assert.equal(childEnv.HYGON_VISIBLE_DEVICES, undefined);
  assert.equal(childEnv.GIT_DIR, undefined);
  assert.equal(childEnv.OPENAI_API_KEY, undefined);
  assert.equal(childEnv.DEEPSEEK_API_KEY, undefined);

  const argv = deviceCommand('/tmp/wt', [{ index: 3, kind: 'dcu', file: '/dev/dri/renderD131', hygon: true }], 'python3 bench.py', { env: hostEnv });
  assert.ok(argv.includes('CXX=hipcc'));
  assert.ok(argv.includes('CC=gcc'));
  assert.ok(argv.includes('PYTORCH_ROCM_ARCH=gfx928'));
  assert.ok(argv.includes('MAX_JOBS=8'));
  assert.ok(!argv.some((entry) => entry.includes('sk-secret') || entry.includes('sk-ds-secret') || entry.includes('ROCR_VISIBLE_DEVICES')));
});
