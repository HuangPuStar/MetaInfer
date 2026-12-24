import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { rename as fsRename } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createGitEngine } from '../host/git-engine.js';
import { apply as applyPlugin } from '../index.js';
import { ensureUnionMergeAttributes, resolveConfigWriteTarget } from '../host/runtime/merge.js';
import { createRuntime } from '../host/runtime.js';
import { classifyGcTrigger, createGcRunner, isSandboxNode } from '../host/gc.js';
import { createOrchestrator } from '../host/orchestrator.js';
import { createKernel } from '../host/kernel/instance.js';
import { openStore } from '../host/store.js';
import { createHostBudget } from '../host/dispatch/host-budget.js';
import { createHostBudgetWriter } from '../host/dispatch/host-budget-writer.js';
import { createBudgetBroker } from '../host/dispatch/budget-broker.js';
import { createLocalPoolBroker } from '../host/dispatch/brokers.js';
import { createHostAdmission } from '../host/dispatch/host-admission.js';
import {
  branchIdOf as hierarchyBranchIdOf,
  buildBranchReport,
  buildHierarchyReview,
  childVoteQuota,
  validateEvidencePointers,
} from '../host/experts/hierarchy.js';
import { buildExpertPrompt, firedTriggers, resolveRoster } from '../host/experts/activation.js';
import { buildBranchCandidateQueue } from '../host/experts/candidates.js';
import { branchIdOf, DAY_MS, rotationPlan } from '../host/experts/rotation.js';
import { createCurator } from '../host/experts/curator.js';
import { evaluateEscalationTriggers, evaluateThresholdTriggers } from '../host/experts/triggers.js';
import { computeExpertMetrics } from '../host/experts/registry.js';
import {
  DEFAULT_EXECUTION_PROFILE,
  normalizeExecutionProfile,
  resolveExecutionProfile,
} from '../host/execution.js';
import { runCodexExecution } from '../host/execution-codex.js';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';

function gitSync(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
}

function realGitSubprocess() {
  return {
    spawn(spec) {
      const child = spawn(spec.argv[0], spec.argv.slice(1), {
        cwd: spec.cwd,
        env: { ...process.env, ...(spec.env ?? {}) },
      });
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

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function createOrchestratorFixture({
  projectId = 'batch2-p',
  config = {},
  nodes = [],
  runs = [],
  startActivationImpl = null,
  gitCommitImpl = null,
} = {}) {
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  const defaultConfig = {
    maxRunningNodes: 4,
    resourcePools: {},
    maxNodes: 500,
    nodeTimeoutMinutes: 20,
    maxNodeTimeoutMinutes: 120,
    expertsMode: 'hierarchy',
    migration: { phase: 2 },
    advisor: {
      maxProposalsPerPass: 4,
      maxProposalsPerReviewer: 4,
      ancestorDepth: 1,
      acceptMode: 'confirm',
      maxPendingProposals: 20,
      timeoutSeconds: 60,
      reviewers: [],
    },
    ...config,
  };
  await store.saveProject({
    id: projectId,
    name: 'batch2-test',
    brief: 'batch2 orchestrator regressions',
    revision: 0,
    counters: { eventSeq: 0, nextNodeSeq: nodes.length + 1, nodes: nodes.length, cycles: 0 },
    config: defaultConfig,
    controllerSessionId: 'controller-session',
    repo: { path: process.cwd(), worktreeRoot: '/tmp/batch2-wt', baseBranch: 'main', baseCommit: 'base-sha' },
    createdAt: 1,
    updatedAt: 1,
  });
  kernel.load(projectId);
  if (nodes.length > 0) {
    const res = await kernel.executor.commit(projectId, {
      actor: { kind: 'human', id: 'test' },
      mutations: nodes.map((node) => ({ op: 'node.create', node: structuredClone(node) })),
    });
    assert.equal(res.ok, true, JSON.stringify(res));
  }
  for (const run of runs) {
    await store.saveRun(projectId, structuredClone(run));
  }
  const activations = [];
  const ctx = {
    effect() {},
    get() { return null; },
    logger: { info() {}, warn() {} },
    agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'mock-model' }) },
    agents: {
      get: (id) => (id === 'controller-session' ? { id: 'controller-session' } : null),
      create: async ({ sessionId }) => ({ agent: { id: sessionId } }),
      resume: async () => { throw new Error('none'); },
    },
    agentPresets: {
      mount: async () => {},
      resolve: async (id) => ({ id }),
      list: async () => [],
    },
    subagents: {
      async startActivation(spec) {
        activations.push(spec);
        if (startActivationImpl) return startActivationImpl(spec, activations);
        return {
          result: Promise.resolve({ stopReason: 'completed', structured: { analysis: 'ok', proposals: [] } }),
          dispose: async () => {},
        };
      },
    },
  };
  const git = {
    commitWorktree: gitCommitImpl ?? (async (_project, node) => ({ head: node.git?.headCommit ?? `head-${node.id}`, committed: false })),
    tagCommit: async () => {},
  };
  const runtime = { start: async () => ({ startOutcome: { status: 'started', attempt: 1, sessionId: 's' } }) };
  const orchestrator = createOrchestrator({ ctx, store, git, runtime, cluster: null, kernel });
  return { store, kernel, ctx, git, runtime, orchestrator, activations, projectId };
}

// ============================================================================
// 1. Linked worktree union merge attributes + scope isolation
// ============================================================================

test('1a. linked worktree ensureUnionMergeAttributes activates union merge in target worktree while preserving main, sibling worktree, and pre-existing attributesfile', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'metainfer-b2-wt-'));
  try {
    const repo = path.join(tmp, 'repo');
    const wt1 = path.join(tmp, 'wt1');
    const wt2 = path.join(tmp, 'wt2');
    const customAttrFile = path.join(tmp, 'shared.gitattributes');
    writeFileSync(customAttrFile, 'keep.bin binary\n', 'utf8');

    execFileSync('git', ['init', '-b', 'main', repo]);
    gitSync(repo, ['config', 'user.email', 'test@example.com']);
    gitSync(repo, ['config', 'user.name', 'Test User']);
    gitSync(repo, ['config', 'core.attributesfile', customAttrFile]);

    mkdirSync(path.join(repo, 'results'), { recursive: true });
    writeFileSync(path.join(repo, 'NOTES.md'), 'base-note\n', 'utf8');
    writeFileSync(path.join(repo, 'results', 'r1.json'), '{"base":1}\n', 'utf8');
    writeFileSync(path.join(repo, 'keep.bin'), 'bin-base\n', 'utf8');
    gitSync(repo, ['add', '.']);
    gitSync(repo, ['commit', '-m', 'init']);

    // Diverging branch `other` editing NOTES.md and results/r1.json.
    gitSync(repo, ['checkout', '-b', 'other']);
    writeFileSync(path.join(repo, 'NOTES.md'), 'base-note\nfrom-other\n', 'utf8');
    writeFileSync(path.join(repo, 'results', 'r1.json'), '{"base":1}\n{"other":2}\n', 'utf8');
    gitSync(repo, ['commit', '-am', 'other changes']);
    gitSync(repo, ['checkout', 'main']);

    // Add two linked worktrees (wt1 and wt2) each with conflicting edits on the same lines.
    gitSync(repo, ['worktree', 'add', '-b', 'b1', wt1, 'main']);
    gitSync(repo, ['worktree', 'add', '-b', 'b2', wt2, 'main']);
    writeFileSync(path.join(wt1, 'NOTES.md'), 'base-note\nfrom-b1\n', 'utf8');
    writeFileSync(path.join(wt1, 'results', 'r1.json'), '{"base":1}\n{"b1":3}\n', 'utf8');
    gitSync(wt1, ['commit', '-am', 'b1 changes']);
    writeFileSync(path.join(wt2, 'NOTES.md'), 'base-note\nfrom-b2\n', 'utf8');
    writeFileSync(path.join(wt2, 'results', 'r1.json'), '{"base":1}\n{"b2":4}\n', 'utf8');
    gitSync(wt2, ['commit', '-am', 'b2 changes']);

    const git = createGitEngine({ subprocess: realGitSubprocess() });
    // Call twice to verify idempotency.
    await ensureUnionMergeAttributes(git, wt1);
    await ensureUnionMergeAttributes(git, wt1);

    // Target linked worktree gets merge=union AND preserves pre-existing `keep.bin binary`.
    const wt1Notes = gitSync(wt1, ['check-attr', 'merge', '--', 'NOTES.md']).trim();
    const wt1Results = gitSync(wt1, ['check-attr', 'merge', '--', 'results/r1.json']).trim();
    const wt1Bin = gitSync(wt1, ['check-attr', 'binary', '--', 'keep.bin']).trim();
    assert.match(wt1Notes, /NOTES\.md: merge: union$/);
    assert.match(wt1Results, /results\/r1\.json: merge: union$/);
    assert.match(wt1Bin, /keep\.bin: binary: set$/);
    assert.equal(gitSync(wt1, ['status', '--porcelain']).trim(), '');

    // Main repo and sibling linked worktree MUST keep their original config!
    const mainNotes = gitSync(repo, ['check-attr', 'merge', '--', 'NOTES.md']).trim();
    const mainResults = gitSync(repo, ['check-attr', 'merge', '--', 'results/r1.json']).trim();
    const wt2Notes = gitSync(wt2, ['check-attr', 'merge', '--', 'NOTES.md']).trim();
    const wt2Results = gitSync(wt2, ['check-attr', 'merge', '--', 'results/r1.json']).trim();
    assert.match(mainNotes, /NOTES\.md: merge: unspecified$/);
    assert.match(mainResults, /results\/r1\.json: merge: unspecified$/);
    assert.match(wt2Notes, /NOTES\.md: merge: unspecified$/);
    assert.match(wt2Results, /results\/r1\.json: merge: unspecified$/);
    assert.equal(path.resolve(repo, gitSync(repo, ['config', '--path', '--get', 'core.attributesfile']).trim()), customAttrFile);
    assert.equal(path.resolve(wt2, gitSync(wt2, ['config', '--path', '--get', 'core.attributesfile']).trim()), customAttrFile);

    // Real merge in wt1 auto-resolves both NOTES.md and results/r1.json via union driver.
    const mergeWt1 = await git.mergeBranchIntoWorktree(wt1, 'other');
    assert.equal(mergeWt1.code, 0, JSON.stringify(mergeWt1));
    assert.deepEqual(mergeWt1.conflicts, []);
    const mergedNotes = readFileSync(path.join(wt1, 'NOTES.md'), 'utf8');
    const mergedResults = readFileSync(path.join(wt1, 'results', 'r1.json'), 'utf8');
    assert.ok(mergedNotes.includes('from-b1') && mergedNotes.includes('from-other'), mergedNotes);
    assert.ok(mergedResults.includes('"b1":3') && mergedResults.includes('"other":2'), mergedResults);

    // Sibling worktree wt2 still sees genuine conflicts on the same merge (isolation proof).
    const mergeWt2 = await git.mergeBranchIntoWorktree(wt2, 'other');
    assert.notEqual(mergeWt2.code, 0);
    assert.deepEqual([...mergeWt2.conflicts].sort(), ['NOTES.md', 'results/r1.json']);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('1b. main checkout ensureUnionMergeAttributes uses native info/attributes without mutating .git/config', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'metainfer-b2-main-'));
  try {
    const repo = path.join(tmp, 'repo');
    execFileSync('git', ['init', '-b', 'main', repo]);
    const configBefore = readFileSync(path.join(repo, '.git', 'config'), 'utf8');
    const git = createGitEngine({ subprocess: realGitSubprocess() });
    await ensureUnionMergeAttributes(git, repo);
    const configAfter = readFileSync(path.join(repo, '.git', 'config'), 'utf8');
    assert.equal(configAfter, configBefore);
    assert.match(gitSync(repo, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: union$/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. GC classification, real hostFinish failure, per-attempt isolation, sandbox boundary
// ============================================================================

test('2a. classifyGcTrigger and hostFinish worker stopReason:error (termination=null) trigger GC while completed/cancelled/sandbox do not', async () => {
  // Classification matrix checks.
  assert.equal(classifyGcTrigger({ status: 'completed' }, null).shouldRun, false);
  assert.equal(classifyGcTrigger({ status: 'completed' }, { kind: 'timeout' }).shouldRun, false);
  assert.equal(classifyGcTrigger({ status: 'cancelled' }, null).shouldRun, false);
  for (const kind of ['cancel', 'cancelled', 'dispose', 'preempted', 'requeue']) {
    assert.equal(classifyGcTrigger({ status: 'failed' }, { kind }).shouldRun, false, kind);
  }
  for (const sandboxNode of [
    { status: 'failed', execution: { profile: 's', driver: 'dsh', sandboxProfile: 'pclab19' } },
    { status: 'failed', sandbox: { backend: 'opensandbox', profile: 'pclab19' } },
    { status: 'failed', admission: { profile: 'pclab19' } },
    { status: 'failed', sandboxGate: { profile: 'pclab19', code: 'STOP' } },
  ]) {
    assert.equal(isSandboxNode(sandboxNode), true);
    assert.equal(classifyGcTrigger(sandboxNode, { kind: 'timeout' }).shouldRun, false);
    assert.equal(classifyGcTrigger(sandboxNode, null).shouldRun, false);
  }

  // Real hostFinish worker stopReason:error path through createRuntime + hostAdmission + gcRunner.
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  const projectId = 'gc-hostfinish-p';
  const worktreeDir = mkdtempSync(path.join(os.tmpdir(), 'metainfer-b2-gc-'));
  try {
    await store.saveProject({
      id: projectId, name: 'gc-hostfinish', brief: 'test', revision: 0,
      counters: { eventSeq: 0, nextNodeSeq: 2, nodes: 1, cycles: 0 },
      config: { maxRunningNodes: 2, resourcePools: { gpu: 1 }, maxNodes: 20, models: { default: { provider: 'mock', model: 'mock-m' } } },
      controllerSessionId: 'ctrl-1',
      repo: { path: worktreeDir, worktreeRoot: worktreeDir, baseBranch: 'main', baseCommit: 'base-sha' },
      createdAt: 1, updatedAt: 1,
    });
    kernel.load(projectId);
    await kernel.executor.commit(projectId, {
      actor: { kind: 'human', id: 'test' },
      mutations: [{
        op: 'node.create',
        node: {
          id: 'n-0001', projectId, title: 'worker-fail', prompt: 'fail cleanly', status: 'planned',
          execution: { profile: 'dsh', driver: 'dsh' }, needs: { gpu: 1 }, timeboxMs: 60_000,
          anchorSessionId: 'anchor-1', sessionId: 'sess-0', currentAttempt: 0,
          git: { branch: 'dshex/p/n-0001', worktreePath: worktreeDir, baseCommit: 'base-sha', headCommit: null },
          timestamps: { createdAt: 1 },
        },
      }],
    });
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
    const limits = () => ({ maxRunningNodes: 2, resourcePools: { gpu: 1 } });
    const rawPool = createLocalPoolBroker({ limits });
    const brokers = new Map([[rawPool.id, createBudgetBroker({ raw: rawPool, budget, readNode })]]);
    let runtimeRef = null;
    const hostAdmission = createHostAdmission({
      store,
      kernel,
      budget,
      brokersFor: async () => brokers,
      start: (pid, nid, opts) => runtimeRef.start(pid, nid, opts),
    });
    const workerGate = deferred();
    const gcCalls = [];
    const gcRunner = createGcRunner({
      ctx: {},
      store,
      orchestrator: { ensureController: async () => ({ id: 'ctrl-1' }) },
      kernel,
      start: async (_ctx, spec) => {
        gcCalls.push(spec);
        return {
          result: Promise.resolve({
            stopReason: 'completed',
            structured: { cause: 'worker error', leftovers: [], cleanupRequested: false, recommendation: 'retry', summary: 'worker stopped with error' },
          }),
          dispose: async () => {},
        };
      },
    });
    const terminatedEvents = [];
    const gcPromises = [];
    const terminatedReady = deferred();
    const runtime = createRuntime({
      ctx: {
        logger: { info() {}, warn() {} },
        agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'mock-m' }) },
        agents: {
          get: () => null,
          create: async ({ sessionId }) => ({ agent: { id: sessionId } }),
          resume: async () => { throw new Error('none'); },
        },
        agentPresets: { mount: async () => {} },
        subagents: {
          async startActivation() {
            return { result: workerGate.promise, dispose: async () => {} };
          },
        },
      },
      store,
      git: {
        ensureWorktree: async () => ({ branch: 'dshex/p/n-0001', worktreePath: worktreeDir, headCommit: 'base-sha' }),
        branchOf: async () => 'dshex/p/n-0001',
        headOf: async () => 'base-sha',
        commitWorktree: async () => ({ head: 'base-sha', committed: false }),
      },
      onTerminated: (pid, nid, termination) => {
        const current = store.getNode(pid, nid);
        terminatedEvents.push({ pid, nid, termination, status: current?.status });
        const decision = classifyGcTrigger(current, termination);
        if (decision.shouldRun) {
          gcPromises.push(gcRunner.run(pid, nid, decision.termination));
        }
        terminatedReady.resolve();
      },
      cluster: null,
      kernel,
      hostAdmission,
    });
    runtimeRef = runtime;
    const started = await hostAdmission.request(projectId, 'n-0001');
    assert.equal(started.startOutcome.status, 'started');

    // End worker with stopReason: 'error' — hostFinish produces status='failed' and calls onTerminated(..., null).
    workerGate.resolve({ stopReason: 'error', output: [] });
    await terminatedReady.promise;
    await Promise.all(gcPromises);

    assert.equal(terminatedEvents.length, 1);
    assert.equal(terminatedEvents[0].status, 'failed');
    assert.equal(terminatedEvents[0].termination, null, 'hostFinish stopReason:error emits null termination payload');
    assert.equal(gcCalls.length, 1, 'normal hostFinish failed must still launch GC');
    const after = store.getNode(projectId, 'n-0001');
    assert.equal(after.termination?.kind, 'failed');
    assert.equal(after.termination?.gcAttempt, 1);
    assert.equal(after.termination?.gcPostmortem?.recommendation, 'retry');
    assert.equal(after.attempts?.[0]?.gcRunId, after.termination?.gcRunId);
    assert.equal(after.attempts?.[0]?.gcPostmortem?.recommendation, 'retry');
  } finally {
    rmSync(worktreeDir, { recursive: true, force: true });
  }
});

test('2b. gcRunner tracks per-attempt inFlight/records across retry and refuses sandbox nodes directly', async () => {
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  const projectId = 'gc-attempt-p';
  await store.saveProject({
    id: projectId, name: 'gc-attempts', brief: 'test', revision: 0,
    counters: { eventSeq: 0, nextNodeSeq: 3, nodes: 2, cycles: 0 },
    config: { maxRunningNodes: 2, resourcePools: {}, maxNodes: 20, models: { default: { provider: 'mock', model: 'mock-m' } } },
    repo: { path: process.cwd(), worktreeRoot: '/tmp', baseBranch: 'main', baseCommit: 'base' },
    createdAt: 1, updatedAt: 1,
  });
  kernel.load(projectId);
  await kernel.executor.commit(projectId, {
    actor: { kind: 'human', id: 'test' },
    mutations: [
      {
        op: 'node.create',
        node: {
          id: 'n-retry', projectId, title: 'retryable', status: 'failed', currentAttempt: 1, sessionId: 'sess-a1',
          attempts: [{ index: 1, sessionId: 'sess-a1', status: 'failed', stopReason: 'error' }],
          error: { code: 'worker_error', message: 'a1 failed' },
          timestamps: { createdAt: 1 },
        },
      },
      {
        op: 'node.create',
        node: {
          id: 'n-sandbox', projectId, title: 'sandboxed', status: 'failed', currentAttempt: 1, sessionId: 'sess-sb',
          execution: { profile: 'sandbox-pclab19', driver: 'dsh', sandboxProfile: 'pclab19' },
          sandbox: { backend: 'opensandbox', profile: 'pclab19', state: 'released', verifiedClean: true },
          timestamps: { createdAt: 1 },
        },
      },
    ],
  });

  const gateA1 = deferred();
  const gateA2 = deferred();
  const attempt1Started = deferred();
  const attempt2Started = deferred();
  const startedAttempts = [];
  const gcRunner = createGcRunner({
    ctx: {},
    store,
    orchestrator: { ensureController: async () => ({ id: 'ctrl' }) },
    kernel,
    start: async (_ctx, spec) => {
      const prompt = spec.request.prompt[0].text;
      const isA2 = prompt.includes('a2 failed');
      startedAttempts.push(isA2 ? 2 : 1);
      (isA2 ? attempt2Started : attempt1Started).resolve();
      return {
        result: (isA2 ? gateA2 : gateA1).promise,
        dispose: async () => {},
      };
    },
  });

  // Defense-in-depth: direct gcRunner.run on sandbox node must be ignored.
  const sandboxResult = await gcRunner.run(projectId, 'n-sandbox', { kind: 'timeout' });
  assert.equal(sandboxResult, null);
  assert.deepEqual(startedAttempts, []);

  // Start attempt 1 GC and keep it paused.
  const gc1Promise = gcRunner.run(projectId, 'n-retry', { kind: 'failed', reason: 'a1 failed' });
  await attempt1Started.promise;
  assert.deepEqual(startedAttempts, [1]);

  // Retry node to attempt 2 and fail attempt 2 while attempt 1 GC is still running.
  const retryNode = structuredClone(store.getNode(projectId, 'n-retry'));
  retryNode.currentAttempt = 2;
  retryNode.sessionId = 'sess-a2';
  retryNode.status = 'failed';
  retryNode.error = { code: 'worker_error', message: 'a2 failed' };
  retryNode.attempts = [
    { index: 1, sessionId: 'sess-a1', status: 'failed', stopReason: 'error' },
    { index: 2, sessionId: 'sess-a2', status: 'failed', stopReason: 'timeout' },
  ];
  const retryCommit = await kernel.executor.commit(projectId, {
    actor: { kind: 'human', id: 'test' },
    mutations: [{ op: 'node.put', nodeId: 'n-retry', node: retryNode }],
  });
  assert.equal(retryCommit.ok, true, JSON.stringify(retryCommit));

  // Attempt 2 GC must NOT be blocked by attempt 1's in-flight key.
  const gc2Promise = gcRunner.run(projectId, 'n-retry', { kind: 'timeout', reason: 'a2 failed' });
  await attempt2Started.promise;
  assert.deepEqual(startedAttempts, [1, 2]);

  // Finish attempt 2 first, then let slow attempt 1 settle.
  gateA2.resolve({
    stopReason: 'completed',
    structured: { cause: 'a2 cause', leftovers: [], cleanupRequested: false, recommendation: 'extend_timebox', summary: 'a2 summary' },
  });
  const rec2 = await gc2Promise;
  gateA1.resolve({
    stopReason: 'completed',
    structured: { cause: 'a1 cause', leftovers: [], cleanupRequested: false, recommendation: 'retry', summary: 'a1 summary' },
  });
  const rec1 = await gc1Promise;

  assert.equal(rec1?.status, 'completed');
  assert.equal(rec1?.attempt, 1);
  assert.equal(rec1?.targetSessionId, 'sess-a1');
  assert.equal(rec2?.status, 'completed');
  assert.equal(rec2?.attempt, 2);
  assert.equal(rec2?.targetSessionId, 'sess-a2');

  const finalNode = store.getNode(projectId, 'n-retry');
  assert.equal(finalNode.termination.gcRunId, rec2.id, 'late attempt 1 GC must not overwrite attempt 2 termination');
  assert.equal(finalNode.termination.gcAttempt, 2);
  assert.equal(finalNode.termination.gcPostmortem.recommendation, 'extend_timebox');
  assert.equal(finalNode.attempts[1].gcRunId, rec2.id);
  const runs = store.listRuns(projectId).filter((run) => run.role === 'gc');
  assert.equal(runs.length, 2);
});

test('2c. real index.js apply() onTerminated triggers lab-gc on hostFinish stopReason:error and skips completed/cancel', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'metainfer-b2-index-gc-'));
  const oldHome = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(tmp, 'dsh-home');
  mkdirSync(process.env.DSH_HOME, { recursive: true });
  const repo = path.join(tmp, 'repo');
  const wtRoot = path.join(tmp, 'worktrees');
  execFileSync('git', ['init', '-b', 'main', repo]);
  gitSync(repo, ['config', 'user.email', 'test@example.com']);
  gitSync(repo, ['config', 'user.name', 'Test User']);
  writeFileSync(path.join(repo, 'README.md'), 'hello\n', 'utf8');
  gitSync(repo, ['add', '.']);
  gitSync(repo, ['commit', '-m', 'init']);
  const baseSha = gitSync(repo, ['rev-parse', 'HEAD']).trim();

  const disposers = [];
  const domain = memoryDomain();
  let service = null;
  const gcPresets = [];
  const workerGates = new Map();
  const gcDone = deferred();

  await domain.table('projects').put('p-idx', {
    id: 'p-idx', name: 'idx-gc', brief: 'test', revision: 1, mode: 'manual',
    counters: { eventSeq: 0, nextNodeSeq: 4, nodes: 3, cycles: 0 },
    config: { maxRunningNodes: 4, resourcePools: {}, maxNodes: 20, models: { default: { provider: 'mock', model: 'mock-m' } } },
    controllerSessionId: 'ctrl-idx',
    repo: { path: repo, worktreeRoot: wtRoot, baseBranch: 'main', baseCommit: baseSha },
    createdAt: 1, updatedAt: 1,
  });
  for (const nid of ['n-err', 'n-ok', 'n-can']) {
    await domain.table('nodes').put(`p-idx__${nid}`, {
      id: nid, projectId: 'p-idx', rev: 1, title: nid, prompt: `work ${nid}`, status: 'planned', kind: 'experiment',
      currentAttempt: 0, attempts: [], anchorSessionId: `anchor-${nid}`, sessionId: `sess-${nid}-0`,
      execution: { profile: 'dsh', driver: 'dsh' }, needs: {}, timeboxMs: 60_000,
      git: { branch: `dshex/p-idx/${nid}`, worktreePath: path.join(wtRoot, nid), baseCommit: baseSha, headCommit: null },
      timestamps: { createdAt: 1 },
    });
  }

  const ctx = {
    config: {},
    logger: { info() {}, warn() {}, error() {} },
    storageDomain: { get: () => undefined, open: async () => domain },
    subprocess: realGitSubprocess(),
    agents: {
      get: () => null,
      create: async ({ sessionId }) => ({ agent: { id: sessionId } }),
      resume: async () => { throw new Error('none'); },
    },
    agentPresets: { resolve: async (id) => ({ id }), list: async () => [], mount: async () => {} },
    agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'mock-m' }) },
    llm: {},
    sessionQuery: { readSurface: async () => ({ events: [] }) },
    sessions: {},
    tools: { register: () => () => {}, get: () => undefined },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }), fetch: { register: () => () => {} } },
    on: () => () => {},
    get: () => null,
    provide(key, value) { if (key === 'metainferLab') service = value; },
    effect(fn) { const r = fn(); if (typeof r === 'function') disposers.push(r); return r; },
    subagents: {
      async startActivation(spec) {
        if (spec.request.agentPreset === 'lab-gc') {
          gcPresets.push(spec.label);
          return {
            result: Promise.resolve({
              stopReason: 'completed',
              structured: { cause: 'worker stopped with error', leftovers: [], cleanupRequested: false, recommendation: 'retry', summary: 'postmortem ok' },
            }).finally(() => { gcDone.resolve(); }),
            dispose: async () => {},
          };
        }
        const m = /\/(n-[a-z]+)$/.exec(spec.label ?? '');
        const nid = m?.[1] ?? 'unknown';
        const g = deferred();
        workerGates.set(nid, g);
        return { result: g.promise, dispose: async () => {} };
      },
    },
  };
  try {
    await applyPlugin(ctx, { kernel: { strictWrites: 'throw' }, webotsBridge: { enabled: false } });
    // 1. Start n-ok and complete normally -> MUST NOT spawn lab-gc.
    await service.startNode('p-idx', 'n-ok');
    workerGates.get('n-ok').resolve({ stopReason: 'completed', structured: { summary: 'all good', success: true } });
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(gcPresets, []);

    // 2. Start n-can and cancel -> MUST NOT spawn lab-gc.
    await service.startNode('p-idx', 'n-can');
    await service.cancelNode('p-idx', 'n-can', { humanConfirmed: true, exec: { kind: 'human', id: 'operator' } });
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(gcPresets, []);

    // 3. Start n-err and fail with stopReason: 'error' (hostFinish emits termination=null) -> MUST spawn lab-gc!
    await service.startNode('p-idx', 'n-err');
    workerGates.get('n-err').resolve({ stopReason: 'error', output: [] });
    await Promise.race([gcDone.promise, new Promise((_, rej) => setTimeout(() => rej(new Error('lab-gc was not launched for hostFinish error')), 5000))]);
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(gcPresets, ['mirl-gc/p-idx/n-err']);
    const errNode = domain.table('nodes').get('p-idx__n-err');
    assert.equal(errNode.status, 'failed');
    assert.equal(errNode.termination?.gcAttempt, 1);
    assert.equal(errNode.attempts?.[0]?.gcRunId, errNode.termination?.gcRunId);
  } finally {
    for (const fn of disposers.reverse()) await fn();
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. Orchestrator Stage A regressions
// ============================================================================

test('3a. createMergeNode works in worker mode and synthesized mode, keeps eventSeq monotonic, and detects parent advances for both primary & secondary parents', async () => {
  // Worker (default) merge mode.
  const f1 = await createOrchestratorFixture({
    projectId: 'merge-worker-p',
    nodes: [
      { id: 'n-0001', title: 'arm-a', prompt: 'p1', status: 'completed', execution: { profile: 'dsh', driver: 'dsh' }, git: { branch: 'b1', headCommit: 'sha-a1', worktreePath: '/tmp/a' }, timestamps: { createdAt: 1, completedAt: 2 } },
      { id: 'n-0002', title: 'arm-b', prompt: 'p2', status: 'completed', execution: { profile: 'dsh', driver: 'dsh' }, git: { branch: 'b2', headCommit: 'sha-b1', worktreePath: '/tmp/b' }, timestamps: { createdAt: 1, completedAt: 2 } },
    ],
  });
  const created = await f1.orchestrator.createMergeNode('merge-worker-p', { parentIds: ['n-0001', 'n-0002'] });
  assert.equal(created.node.status, 'planned');
  assert.equal(created.node.kind, 'merge');
  assert.equal(created.node.merge.state, 'pending');
  assert.equal(created.node.git.baseCommit, 'sha-a1');
  assert.equal(typeof created.node.prompt, 'string');
  assert.ok(created.node.prompt.length >= 10);
  assert.equal(f1.store.getProject('merge-worker-p').counters.eventSeq, f1.store.maxEventSeq('merge-worker-p'),
    'worker merge must not rewind counters.eventSeq after freeze commits');

  // Mark worker merge completed with realistic `prepareMerge` shape (prepared only lists secondary parent; baseCommit holds primary).
  const completedMerge = structuredClone(f1.store.getNode('merge-worker-p', created.node.id));
  completedMerge.status = 'completed';
  completedMerge.merge = { ...completedMerge.merge, state: 'committed', prepared: [{ parentId: 'n-0002', headCommit: 'sha-b1', clean: true }] };
  const markDone = await f1.kernel.executor.commit('merge-worker-p', {
    actor: { kind: 'human', id: 'test' },
    mutations: [{ op: 'node.put', nodeId: created.node.id, node: completedMerge }],
  });
  assert.equal(markDone.ok, true, JSON.stringify(markDone));
  // Identical parent heads -> merge_duplicate.
  await assert.rejects(
    () => f1.orchestrator.createMergeNode('merge-worker-p', { parentIds: ['n-0001', 'n-0002'] }),
    (error) => error.code === 'merge_duplicate',
  );
  // Advance PRIMARY parent headCommit -> must allow re-merge!
  const advP1 = structuredClone(f1.store.getNode('merge-worker-p', 'n-0001'));
  advP1.git = { ...advP1.git, headCommit: 'sha-a2' };
  const advCommit = await f1.kernel.executor.commit('merge-worker-p', {
    actor: { kind: 'human', id: 'test' },
    mutations: [{ op: 'node.put', nodeId: 'n-0001', node: advP1 }],
  });
  assert.equal(advCommit.ok, true, JSON.stringify(advCommit));
  // Even with site sandbox default active, merging two local dsh parents inherits local dsh!
  const prevSiteEnv = process.env.METAINFER_DEFAULT_SANDBOX;
  process.env.METAINFER_DEFAULT_SANDBOX = 'pclab27';
  let remergePrimary;
  try {
    remergePrimary = await f1.orchestrator.createMergeNode('merge-worker-p', { parentIds: ['n-0001', 'n-0002'] });
  } finally {
    if (prevSiteEnv === undefined) delete process.env.METAINFER_DEFAULT_SANDBOX;
    else process.env.METAINFER_DEFAULT_SANDBOX = prevSiteEnv;
  }
  assert.equal(remergePrimary.node.kind, 'merge');
  assert.equal(remergePrimary.node.execution.profile, 'dsh');
  assert.equal(remergePrimary.node.execution.sandboxProfile, undefined);
  assert.equal(remergePrimary.node.git.baseCommit, 'sha-a2');

  // Synthesized merge mode: eventSeq monotonic + duplicate check reads nodeId/parentId rows.
  const f2 = await createOrchestratorFixture({
    projectId: 'merge-synth-p',
    config: { scheduling: { joinMode: 'synthesize' } },
    nodes: [
      { id: 'n-0001', title: 'arm-a', prompt: 'p1', status: 'completed', execution: { profile: 'dsh', driver: 'dsh' }, git: { branch: 'b1', headCommit: 'sha-a1', worktreePath: '/tmp/a' }, timestamps: { createdAt: 1, completedAt: 2 } },
      { id: 'n-0002', title: 'arm-b', prompt: 'p2', status: 'completed', execution: { profile: 'dsh', driver: 'dsh' }, git: { branch: 'b2', headCommit: 'sha-b1', worktreePath: '/tmp/b' }, timestamps: { createdAt: 1, completedAt: 2 } },
    ],
  });
  const synth = await f2.orchestrator.createMergeNode('merge-synth-p', { parentIds: ['n-0001', 'n-0002'] });
  assert.equal(synth.synthesized, true);
  assert.equal(synth.node.merge.state, 'synthesized');
  assert.equal(f2.store.getProject('merge-synth-p').counters.eventSeq, f2.store.maxEventSeq('merge-synth-p'),
    'synthesized merge must not rewind counters.eventSeq after freeze commits');
  // Duplicate blocked when heads unchanged.
  await assert.rejects(
    () => f2.orchestrator.createMergeNode('merge-synth-p', { parentIds: ['n-0001', 'n-0002'] }),
    (error) => error.code === 'merge_duplicate',
  );
  // Advancing secondary parent allows re-merge (even for legacy prepared rows that only have nodeId).
  const advP2 = structuredClone(f2.store.getNode('merge-synth-p', 'n-0002'));
  advP2.git = { ...advP2.git, headCommit: 'sha-b2' };
  const adv2Commit = await f2.kernel.executor.commit('merge-synth-p', {
    actor: { kind: 'human', id: 'test' },
    mutations: [{ op: 'node.put', nodeId: 'n-0002', node: advP2 }],
  });
  assert.equal(adv2Commit.ok, true, JSON.stringify(adv2Commit));
  const synth2 = await f2.orchestrator.createMergeNode('merge-synth-p', { parentIds: ['n-0001', 'n-0002'] });
  assert.equal(synth2.synthesized, true);
  assert.notEqual(synth2.node.id, synth.node.id);

  // Local codex parents can still be merged into a local dsh merge node even when site sandbox default is set,
  // while explicitly requesting executionProfile='codex' is still rejected.
  const f3 = await createOrchestratorFixture({
    projectId: 'merge-codex-parents-p',
    nodes: [
      { id: 'c1', title: 'codex-a', prompt: 'p1', status: 'completed', execution: { profile: 'codex', driver: 'codex' }, git: { branch: 'c1', headCommit: 'sha-c1', worktreePath: '/tmp/c1' }, timestamps: { createdAt: 1, completedAt: 2 } },
      { id: 'c2', title: 'codex-b', prompt: 'p2', status: 'completed', execution: { profile: 'codex', driver: 'codex' }, git: { branch: 'c2', headCommit: 'sha-c2', worktreePath: '/tmp/c2' }, timestamps: { createdAt: 1, completedAt: 2 } },
    ],
  });
  await assert.rejects(
    () => f3.orchestrator.createMergeNode('merge-codex-parents-p', { parentIds: ['c1', 'c2'], executionProfile: 'codex' }),
    (error) => error.code === 'bad_request',
  );
  const prevSiteEnv2 = process.env.METAINFER_DEFAULT_SANDBOX;
  process.env.METAINFER_DEFAULT_SANDBOX = 'pclab27';
  let codexParentMerge;
  try {
    codexParentMerge = await f3.orchestrator.createMergeNode('merge-codex-parents-p', { parentIds: ['c1', 'c2'] });
  } finally {
    if (prevSiteEnv2 === undefined) delete process.env.METAINFER_DEFAULT_SANDBOX;
    else process.env.METAINFER_DEFAULT_SANDBOX = prevSiteEnv2;
  }
  assert.equal(codexParentMerge.node.execution.profile, 'dsh');
  assert.equal(codexParentMerge.node.execution.sandboxProfile, undefined);
});

test('3b. runRole stores parsed JSON object when structured is a JSON string and rejects non-object JSON', async () => {
  let mode = 'object-string';
  const f = await createOrchestratorFixture({
    projectId: 'runrole-str-p',
    nodes: [
      { id: 'n-0001', title: 'root', prompt: 'do work', status: 'completed', git: { headCommit: 'h1' }, report: { summary: 'done' }, timestamps: { createdAt: 1, completedAt: 2 } },
    ],
    startActivationImpl: async (spec) => {
      const preset = spec.request.agentPreset;
      if (preset === 'lab-branch') {
        const structured = mode === 'object-string'
          ? JSON.stringify({ branchId: 'n-0001', health: 'healthy', verified: [], ruledOut: [], candidates: [], escalate: false, reasonCodes: [], evidence: [{ nodeId: 'n-0001', field: 'report.summary', quote: 'done' }] })
          : JSON.stringify(['not', 'an', 'object']);
        return { result: Promise.resolve({ stopReason: 'completed', structured }), dispose: async () => {} };
      }
      return { result: Promise.resolve({ stopReason: 'completed', structured: { analysis: 'ok', needUserDecision: false, proposals: [] } }), dispose: async () => {} };
    },
  });
  await f.orchestrator.step('runrole-str-p', 'str-test-1');
  const branchRun = f.store.listRuns('runrole-str-p').find((run) => run.role === 'branch');
  assert.equal(branchRun.status, 'completed');
  assert.equal(typeof branchRun.output, 'object');
  assert.equal(branchRun.output.branchId, 'n-0001');

  // Now test non-object JSON string on a new completed node.
  mode = 'array-string';
  await f.kernel.executor.commit('runrole-str-p', {
    actor: { kind: 'human', id: 'test' },
    mutations: [{
      op: 'node.create',
      node: { id: 'n-0002', title: 'root2', prompt: 'do work 2', status: 'completed', git: { headCommit: 'h2' }, report: { summary: 'done 2' }, timestamps: { createdAt: 3, completedAt: 4 } },
    }],
  });
  await f.orchestrator.step('runrole-str-p', 'str-test-2');
  const failedRun = f.store.listRuns('runrole-str-p').find((run) => run.role === 'branch' && run.lens === 'n-0002');
  assert.equal(failedRun.status, 'failed');
});

test('3c. rejectProposal reopens parent when sole proposal is rejected and preserves review when another child (including merge parentIds) exists', async () => {
  const f = await createOrchestratorFixture({
    projectId: 'reject-p',
    nodes: [
      { id: 'p1', title: 'p1', prompt: 'p1', status: 'completed', review: { decision: 'proposed', reviewedAt: 10 }, git: { headCommit: 'h1' }, timestamps: { createdAt: 1, completedAt: 2 } },
      { id: 'prop-1', title: 'prop-1', prompt: 'prop-1', status: 'proposed', parentId: 'p1', timestamps: { createdAt: 3 } },
      { id: 'p2', title: 'p2', prompt: 'p2', status: 'completed', review: { decision: 'proposed', reviewedAt: 10 }, git: { headCommit: 'h2' }, timestamps: { createdAt: 1, completedAt: 2 } },
      { id: 'prop-2', title: 'prop-2', prompt: 'prop-2', status: 'proposed', parentId: 'p2', timestamps: { createdAt: 3 } },
      { id: 'm-child', title: 'merge child', prompt: 'm', kind: 'merge', status: 'planned', parentId: 'p1', parentIds: ['p1', 'p2'], timestamps: { createdAt: 4 } },
    ],
  });
  // Delete m-child from p1? Actually m-child references BOTH p1 and p2 via parentIds.
  // Reject prop-2 first -> p2 still has m-child in parentIds -> p2.review must stay!
  await f.orchestrator.rejectProposal('reject-p', 'prop-2');
  assert.equal(f.store.getNode('reject-p', 'prop-2'), undefined);
  assert.ok(f.store.getNode('reject-p', 'p2').review, 'p2 still has merge child via parentIds');
  assert.equal(f.store.listEvents('reject-p', 0).some((e) => e.type === 'node/reopened' && e.nodeId === 'p2'), false);

  // Now create a standalone parent p3 with a single proposed child prop-3.
  await f.kernel.executor.commit('reject-p', {
    actor: { kind: 'human', id: 'test' },
    mutations: [
      { op: 'node.create', node: { id: 'p3', title: 'p3', prompt: 'p3', status: 'completed', review: { decision: 'proposed', reviewedAt: 10 }, git: { headCommit: 'h3' }, timestamps: { createdAt: 1, completedAt: 2 } } },
      { op: 'node.create', node: { id: 'prop-3', title: 'prop-3', prompt: 'prop-3', status: 'proposed', parentId: 'p3', timestamps: { createdAt: 3 } } },
    ],
  });
  await f.orchestrator.rejectProposal('reject-p', 'prop-3');
  assert.equal(f.store.getNode('reject-p', 'prop-3'), undefined);
  assert.equal(f.store.getNode('reject-p', 'p3').review, undefined, 'sole rejected proposal must reopen parent');
  assert.equal(f.store.listEvents('reject-p', 0).some((e) => e.type === 'node/reopened' && e.nodeId === 'p3'), true);
});

test('3d. applyChiefActivation re-reads under lock and refuses overwriting an already-resolved high review; createSuccessor returns fresh revision', async () => {
  const chiefEntered = deferred();
  const chiefGate = deferred();
  const f = await createOrchestratorFixture({
    projectId: 'chief-race-p',
    nodes: [
      { id: 'parent', title: 'parent', prompt: 'parent work', status: 'completed', confidence: 0.4, git: { headCommit: 'h1' }, report: { summary: 'parent done', confidence: 0.4 }, timestamps: { createdAt: 1, completedAt: 2 } },
    ],
    startActivationImpl: async (spec) => {
      const preset = spec.request.agentPreset;
      if (preset === 'lab-branch') {
        return {
          result: Promise.resolve({
            stopReason: 'completed',
            structured: { branchId: 'parent', health: 'watch', verified: [], ruledOut: [], candidates: [{ nodeId: 'parent', kind: 'optimization', title: 'opt' }], escalate: true, reasonCodes: ['low_confidence'], evidence: [{ nodeId: 'parent', field: 'report.summary', quote: 'parent done' }] },
          }),
          dispose: async () => {},
        };
      }
      if (preset === 'lab-lead') {
        return {
          result: Promise.resolve({
            stopReason: 'completed',
            structured: { analysis: 'lead', needUserDecision: false, proposals: [{ parentId: 'parent', title: 'child-opt', prompt: 'run optimization work cleanly', rationale: 'r', timeboxMinutes: 10 }] },
          }),
          dispose: async () => {},
        };
      }
      if (preset === 'lab-chief') {
        chiefEntered.resolve();
        await chiefGate.promise;
        const created = f.store.listNodes('chief-race-p').find((n) => n.createdBy === 'lab-lead');
        return {
          result: Promise.resolve({
            stopReason: 'completed',
            structured: { decision: 'keep', reasonCode: 'low_confidence', verifiedEvidence: [{ nodeId: created.id, field: 'title', quote: created.title }], evidenceChain: [{ nodeId: created.id, field: 'title', quote: created.title }] },
          }),
          dispose: async () => {},
        };
      }
      return { result: Promise.resolve({ stopReason: 'completed', structured: { analysis: 'ok', proposals: [] } }), dispose: async () => {} };
    },
  });

  const stepPromise = f.orchestrator.step('chief-race-p', 'chief-race');
  await chiefEntered.promise;
  // While chief is thinking, operator resolves the pending high review as deferred.
  const created = f.store.listNodes('chief-race-p').find((n) => n.createdBy === 'lab-lead');
  assert.ok(created?.pendingHighReview);
  const resolvedByOp = structuredClone(created);
  resolvedByOp.pendingHighReview = null;
  resolvedByOp.highReview = { status: 'deferred', decision: 'defer', resolvedBy: { kind: 'human', id: 'operator' } };
  resolvedByOp.priority = { class: 'deferred', by: 'human' };
  const opCommit = await f.kernel.executor.commit('chief-race-p', {
    actor: { kind: 'human', id: 'operator' },
    mutations: [{ op: 'node.put', nodeId: created.id, node: resolvedByOp }],
  });
  assert.equal(opCommit.ok, true, JSON.stringify(opCommit));
  chiefGate.resolve();
  await stepPromise;
  const after = f.store.getNode('chief-race-p', created.id);
  assert.equal(after.highReview.status, 'deferred', 'stale chief activation must not overwrite operator resolution');
  assert.equal(after.ratifiedBy, null);

  // Verify sweepDueHighReviews expires a due pending window with CAS basis while leaving non-due/already-resolved untouched.
  const nowTs = Date.now();
  const seedSweep = await f.kernel.executor.commit('chief-race-p', {
    actor: { kind: 'human', id: 'test' },
    mutations: [
      {
        op: 'node.create',
        node: {
          id: 'due-hr', title: 'due-hr', prompt: 'due high review', status: 'planned',
          pendingHighReview: { reasonCodes: ['low_confidence'], openedAt: nowTs - 700_000, deadlineAt: nowTs - 10_000, by: 'lab-lead', evidenceChain: [] },
          timestamps: { createdAt: 1 },
        },
      },
      {
        op: 'node.create',
        node: {
          id: 'future-hr', title: 'future-hr', prompt: 'future high review', status: 'planned',
          pendingHighReview: { reasonCodes: ['low_confidence'], openedAt: nowTs, deadlineAt: nowTs + 600_000, by: 'lab-lead', evidenceChain: [] },
          timestamps: { createdAt: 1 },
        },
      },
    ],
  });
  assert.equal(seedSweep.ok, true, JSON.stringify(seedSweep));
  await f.orchestrator.step('chief-race-p', 'sweep-check');
  assert.equal(f.store.getNode('chief-race-p', 'due-hr').pendingHighReview, null);
  assert.equal(f.store.getNode('chief-race-p', 'due-hr').highReview?.status, 'unreviewed');
  assert.ok(f.store.getNode('chief-race-p', 'future-hr').pendingHighReview, 'future high review must remain open');

  // Verify createSuccessor returns fresh post-commit revision.
  const revBefore = f.store.getProject('chief-race-p').revision;
  const succ = await f.orchestrator.createSuccessor('chief-race-p', 'parent', {
    title: 'manual successor',
    prompt: 'manual successor experiment prompt',
  });
  const revAfter = f.store.getProject('chief-race-p').revision;
  assert.ok(revAfter > revBefore);
  assert.equal(succ.revision, revAfter);
});

test('3e. runHierarchyPass >200 completed nodes does not evict branchReviews into an infinite L0 loop', async () => {
  const nodes = [];
  for (let i = 1; i <= 215; i += 1) {
    nodes.push({
      id: `b-${String(i).padStart(4, '0')}`,
      title: `branch ${i}`,
      prompt: `prompt ${i}`,
      status: 'completed',
      git: { headCommit: `head-${i}` },
      report: { summary: `done ${i}`, confidence: 0.8 },
      timestamps: { createdAt: i, completedAt: i + 1000 },
    });
  }
  let branchCalls = 0;
  const f = await createOrchestratorFixture({
    projectId: 'many-branches-p',
    config: { maxNodes: 400 },
    nodes,
    startActivationImpl: async (spec) => {
      if (spec.request.agentPreset === 'lab-branch') {
        branchCalls += 1;
        const m = /^mirl-branch-(.+?)\//.exec(spec.request.label ?? '');
        const branchId = m?.[1] ?? 'b-0001';
        return {
          result: Promise.resolve({
            stopReason: 'completed',
            structured: { branchId, health: 'healthy', verified: [], ruledOut: [], candidates: [], escalate: false, reasonCodes: [], evidence: [{ nodeId: branchId, field: 'report.summary', quote: 'done' }] },
          }),
          dispose: async () => {},
        };
      }
      return { result: Promise.resolve({ stopReason: 'completed', structured: { analysis: 'none', needUserDecision: false, proposals: [] } }), dispose: async () => {} };
    },
  });
  await f.orchestrator.step('many-branches-p', 'pass-1');
  assert.equal(branchCalls, 215);
  assert.equal(f.store.getProject('many-branches-p').branchReviews.length, 215);
  branchCalls = 0;
  await f.orchestrator.step('many-branches-p', 'pass-2');
  assert.equal(branchCalls, 0, 'already-reviewed branches beyond 200 must not be evicted and re-reviewed');
});

test('3f. escalation epoch stays stable within a cycle so maxEscalationsPerEpoch enforces across multiple proposals in one pass', async () => {
  const f = await createOrchestratorFixture({
    projectId: 'epoch-quota-p',
    config: { maxEscalationsPerEpoch: 1 },
    nodes: [
      { id: 'b1', title: 'b1', prompt: 'p1', status: 'completed', confidence: 0.4, git: { headCommit: 'h1' }, report: { summary: 'done b1', confidence: 0.4 }, timestamps: { createdAt: 1, completedAt: 2 } },
      { id: 'b2', title: 'b2', prompt: 'p2', status: 'completed', confidence: 0.4, git: { headCommit: 'h2' }, report: { summary: 'done b2', confidence: 0.4 }, timestamps: { createdAt: 1, completedAt: 2 } },
    ],
    startActivationImpl: async (spec) => {
      const preset = spec.request.agentPreset;
      if (preset === 'lab-branch') {
        const branchId = /^mirl-branch-(.+?)\//.exec(spec.request.label ?? '')?.[1] ?? 'b1';
        return {
          result: Promise.resolve({
            stopReason: 'completed',
            structured: { branchId, health: 'watch', verified: [], ruledOut: [], candidates: [], escalate: true, reasonCodes: ['low_confidence'], evidence: [{ nodeId: branchId, field: 'report.summary', quote: `done ${branchId}` }] },
          }),
          dispose: async () => {},
        };
      }
      if (preset === 'lab-lead') {
        return {
          result: Promise.resolve({
            stopReason: 'completed',
            structured: {
              analysis: 'two proposals',
              needUserDecision: false,
              proposals: [
                { parentId: 'b1', title: 'child-1', prompt: 'first escalated proposal work', rationale: 'r1', timeboxMinutes: 10 },
                { parentId: 'b2', title: 'child-2', prompt: 'second escalated proposal work', rationale: 'r2', timeboxMinutes: 10 },
              ],
            },
          }),
          dispose: async () => {},
        };
      }
      if (preset === 'lab-chief') {
        const created = f.store.listNodes('epoch-quota-p').find((n) => n.pendingHighReview);
        return {
          result: Promise.resolve({
            stopReason: 'completed',
            structured: { decision: 'keep', reasonCode: 'low_confidence', verifiedEvidence: [{ nodeId: created.id, field: 'title', quote: created.title }], evidenceChain: [{ nodeId: created.id, field: 'title', quote: created.title }] },
          }),
          dispose: async () => {},
        };
      }
      return { result: Promise.resolve({ stopReason: 'completed', structured: { analysis: 'ok', proposals: [] } }), dispose: async () => {} };
    },
  });
  await f.orchestrator.step('epoch-quota-p', 'epoch-quota-test');
  const project = f.store.getProject('epoch-quota-p');
  const created = f.store.listNodes('epoch-quota-p').filter((n) => n.createdBy === 'lab-lead');
  assert.equal(created.length, 2);
  assert.equal(project.reviewEscalations.length, 1, 'maxEscalationsPerEpoch=1 must allow only one escalation in this cycle');
  const denied = created.filter((n) => n.escalationDenied);
  assert.equal(denied.length, 1, 'second escalated proposal in same cycle must record escalationDenied');
});

test('3g. runExpertPass attributes created nodes to hired expert id & runId without sweeping unrelated leaves', async () => {
  const f = await createOrchestratorFixture({
    projectId: 'expert-pass-p',
    config: {
      experts: [{ expertId: 'lab-advisor', status: 'active' }],
      advisor: { acceptMode: 'auto', maxProposalsPerPass: 3, maxProposalsPerReviewer: 2, ancestorDepth: 1, maxPendingProposals: 5, timeoutSeconds: 60, reviewers: [] },
    },
    nodes: [
      { id: 'leaf-1', title: 'leaf-1', prompt: 'p1', status: 'completed', git: { headCommit: 'h1' }, report: { summary: 'done 1' }, timestamps: { createdAt: 1, completedAt: 10 } },
      { id: 'leaf-2', title: 'leaf-2', prompt: 'p2', status: 'completed', git: { headCommit: 'h2' }, report: { summary: 'done 2' }, timestamps: { createdAt: 2, completedAt: 20 } },
    ],
    startActivationImpl: async (spec) => {
      if (spec.request.agentPreset === 'lab-branch') {
        const branchId = /^mirl-branch-(.+?)\//.exec(spec.request.label ?? '')?.[1] ?? 'leaf-1';
        return {
          result: Promise.resolve({
            stopReason: 'completed',
            structured: { branchId, health: 'healthy', verified: [], ruledOut: [], candidates: [], escalate: false, reasonCodes: [], evidence: [{ nodeId: branchId, field: 'report.summary', quote: 'done' }] },
          }),
          dispose: async () => {},
        };
      }
      if (spec.request.agentPreset === 'lab-lead') {
        return { result: Promise.resolve({ stopReason: 'completed', structured: { analysis: 'skip', needUserDecision: false, proposals: [] } }), dispose: async () => {} };
      }
      if (spec.request.agentPreset === 'lab-expert') {
        return {
          result: Promise.resolve({
            stopReason: 'completed',
            structured: {
              analysis: 'expert proposal',
              proposals: [{ parentId: 'leaf-1', title: 'expert-child', prompt: 'hired expert exploration prompt', rationale: 'expert rationale', timeboxMinutes: 15 }],
            },
          }),
          dispose: async () => {},
        };
      }
      return { result: Promise.resolve({ stopReason: 'completed', structured: { analysis: 'ok', proposals: [] } }), dispose: async () => {} };
    },
  });
  // Mark branch reviews already seen so only expert pass proposes.
  await f.kernel.executor.commit('expert-pass-p', {
    actor: { kind: 'human', id: 'test' },
    mutations: [{
      op: 'project.update',
      set: { branchReviews: [{ eventKey: 'leaf-1:completed:10' }, { eventKey: 'leaf-2:completed:20' }] },
    }],
  });
  await f.orchestrator.step('expert-pass-p', 'expert-pass-test');
  const expertRun = f.store.listRuns('expert-pass-p').find((run) => run.role === 'expert' && run.expertId === 'lab-advisor');
  assert.ok(expertRun);
  const child = f.store.listNodes('expert-pass-p').find((node) => node.title === 'expert-child');
  assert.ok(child);
  assert.equal(child.createdBy, 'lab-advisor');
  assert.equal(child.createdByRunId, expertRun.id);
  const metrics = computeExpertMetrics({ expertId: 'lab-advisor', nodes: f.store.listNodes('expert-pass-p'), runs: f.store.listRuns('expert-pass-p') });
  assert.equal(metrics.proposals, 1);
  // Unrelated leaf-2 was NOT swept as decision: 'none' by the hired expert pass.
  assert.equal(f.store.getNode('expert-pass-p', 'leaf-2').review, undefined);
});

// ============================================================================
// 4. Experts Stage A regressions
// ============================================================================

test('4. experts fixes: config.expertOverrides budget/model, newest 6 leaves, candidate failedReports clear, rotation parentIds/dedup/2nd-round, curator reset, archived triggers', () => {
  const now = 1_700_000_000_000;

  // 4a. childVoteQuota reads project.config.expertOverrides[expertId].budget.
  const quotaProject = {
    config: { expertOverrides: { 'lab-lead': { budget: { childVotesPerHour: 35 } } } },
    childVotes: Array.from({ length: 25 }, (_, i) => ({ expertId: 'lab-lead', at: now - 1000 + i })),
  };
  const quota = childVoteQuota({ project: quotaProject, expertId: 'lab-lead', now });
  assert.equal(quota.limit, 35);
  assert.equal(quota.remaining, 10);

  // 4b. resolveRoster merges override.model.
  const roster = resolveRoster({
    config: {
      experts: [{ expertId: 'lab-advisor', status: 'active' }],
      expertOverrides: {
        'lab-advisor': {
          model: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' },
          budget: { wallClockMs: 180_000 },
        },
      },
    },
  });
  assert.equal(roster.length, 1);
  assert.deepEqual(roster[0].model, { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' });
  assert.equal(roster[0].budget.wallClockMs, 180_000);

  // 4c. buildExpertPrompt selects the NEWEST 6 leaves from firedTriggers (newest-first) and unsorted arrays.
  const tenLeaves = Array.from({ length: 10 }, (_, idx) => ({
    id: `n-${idx + 1}`,
    title: `node ${idx + 1}`,
    status: 'completed',
    timestamps: { createdAt: idx + 1, completedAt: (idx + 1) * 1000 },
    report: { summary: `summary ${idx + 1}` },
  }));
  const { leaves } = firedTriggers({ project: {}, nodes: tenLeaves, cycle: {} });
  const prompt = buildExpertPrompt({
    project: { name: 'p', brief: 'b', config: {} },
    expert: { id: 'lab-advisor', name: 'Advisor', template: 'proposer', persona: 'p' },
    leaves,
    fired: new Set(['node.completed']),
    maxProposals: 2,
  });
  for (let i = 5; i <= 10; i += 1) assert.ok(prompt.includes(`"id": "n-${i}"`), `missing newest leaf n-${i}`);
  for (let i = 1; i <= 4; i += 1) assert.ok(!prompt.includes(`"id": "n-${i}"`), `older leaf n-${i} should be excluded`);

  // 4d. buildBranchCandidateQueue clears stale failedReports after a later completed run succeeds.
  const candQueue = buildBranchCandidateQueue({
    project: {},
    runs: [
      { id: 'r-fail', role: 'branch', lens: 'b1', status: 'failed', startedAt: 100, endedAt: 101, error: 'transient timeout' },
      { id: 'r-ok', role: 'branch', lens: 'b1', status: 'completed', startedAt: 200, endedAt: 201, output: { branchId: 'b1', health: 'healthy', candidates: [] } },
    ],
  });
  assert.equal(candQueue.failedReports.length, 0);
  assert.equal(candQueue.reports.length, 1);

  // 4e. rotationPlan: branchIdOf handles parentIds, deduplicates due per branchId, and advances on rotation #2.
  const rotNodes = [
    { id: 'root', createdBy: 'exp-a', timestamps: { createdAt: now - 20 * DAY_MS } },
    { id: 'child-b', parentId: 'root', createdBy: 'exp-b', timestamps: { createdAt: now - 18 * DAY_MS } },
    { id: 'merge-1', parentIds: ['root', 'other'], createdBy: 'exp-a', timestamps: { createdAt: now - 16 * DAY_MS } },
  ];
  assert.equal(branchIdOf(rotNodes[2], rotNodes), 'root');
  const plan1 = rotationPlan({ nodes: rotNodes, experts: ['exp-a', 'exp-b'], now, maxDays: 14 });
  assert.equal(plan1.due.length, 1, 'must emit at most one due rotation per branchId');
  assert.equal(plan1.due[0].branchId, 'root');
  assert.equal(plan1.due[0].expertId, 'exp-a');
  assert.equal(plan1.due[0].nextExpertId, 'exp-b');

  // After rotation #1 (`exp-a` -> `exp-b` at t1), 15 days later rotation #2 must move `exp-b` -> `exp-a`.
  const t1 = now - 15 * DAY_MS;
  const plan2 = rotationPlan({
    nodes: [
      { id: 'root', createdBy: 'exp-b', expertAssignedAt: t1, timestamps: { createdAt: now - 35 * DAY_MS } },
    ],
    experts: ['exp-a', 'exp-b'],
    rotations: { root: { branchId: 'root', expertId: 'exp-a', nextExpertId: 'exp-b', rotatedAt: t1 } },
    now,
    maxDays: 14,
  });
  assert.equal(plan2.due.length, 1);
  assert.equal(plan2.due[0].expertId, 'exp-b');
  assert.equal(plan2.due[0].nextExpertId, 'exp-a');

  // 4f. curator.reset() clears decided/falseCloses window so a subsequent true close does not re-trip breaker.
  const curator = createCurator({ falseCloseThreshold: 0.2 });
  curator.recordOutcome({ falseClose: true });
  assert.equal(curator.status().circuitOpen, true);
  const afterReset = curator.reset();
  assert.equal(afterReset.circuitOpen, false);
  assert.equal(afterReset.decided, 0);
  assert.equal(afterReset.falseCloses, 0);
  const nextTrueClose = curator.recordOutcome({ falseClose: false });
  assert.equal(nextTrueClose.circuitOpen, false);
  assert.equal(nextTrueClose.falseCloseRate, 0);

  // 4g. evaluateThresholdTriggers skips archived failed nodes for direction_converged.
  const triggers = evaluateThresholdTriggers({
    nodes: [
      { id: 'f1', status: 'failed', hypothesis: 'dead', archivedAt: now - 1000 },
      { id: 'f2', status: 'failed', hypothesis: 'dead' },
      { id: 'f3', status: 'failed', hypothesis: 'dead' },
    ],
    now,
  });
  assert.equal(triggers.some((t) => t.code === 'direction_converged'), false);
});

// ============================================================================
// 5. Execution profile precedence & Codex driver regressions
// ============================================================================

test('5a. resolveExecutionProfile enforces distinct precedence for explicit, sandbox/non-sandbox inheritance, taskType, project default, site default, and custom fallback', () => {
  const siteEnv = { METAINFER_DEFAULT_SANDBOX: 'pclab27', DSH_HOME: '' };
  const cleanEnv = { DSH_HOME: '' };
  const baseProject = {
    config: {
      execution: {
        profiles: {
          dsh: { driver: 'dsh' },
          codex: { driver: 'codex', sandboxMode: 'workspace-write' },
          'sandbox-pclab19': { driver: 'dsh', sandboxProfile: 'pclab19' },
        },
        taskTypes: { review: 'codex' },
      },
    },
  };
  const withProjectDefault = {
    config: {
      execution: {
        ...baseProject.config.execution,
        defaultProfile: 'codex',
      },
    },
  };
  const sandboxParent = { profile: 'sandbox-pclab19', driver: 'dsh', sandboxProfile: 'pclab19' };
  const codexParent = { profile: 'codex', driver: 'codex', sandboxMode: 'workspace-write' };
  const localParent = { profile: 'dsh', driver: 'dsh' };

  // 1. Explicit profile overrides taskType, non-sandbox inheritance, project default, and site default.
  const explicitLocal = resolveExecutionProfile(withProjectDefault, {
    executionProfile: 'dsh', taskType: 'review', inheritExecution: codexParent, env: siteEnv,
  });
  assert.equal(explicitLocal.profile, 'dsh');
  assert.equal(explicitLocal.sandboxProfile, undefined);

  // 2. Isolated sandbox inheritance beats taskType, project default, and a different site default.
  const sandboxInherited = resolveExecutionProfile(withProjectDefault, {
    taskType: 'review', inheritExecution: sandboxParent, env: siteEnv,
  });
  assert.equal(sandboxInherited.profile, 'sandbox-pclab19');
  assert.equal(sandboxInherited.sandboxProfile, 'pclab19');
  assert.throws(
    () => resolveExecutionProfile(withProjectDefault, { executionProfile: 'dsh', inheritExecution: sandboxParent, env: siteEnv }),
    /sandbox inheritance/,
  );

  // 3. Mapped taskType beats non-sandbox inheritance, project default, and site default.
  const taskMapped = resolveExecutionProfile(baseProject, {
    taskType: 'review', inheritExecution: localParent, env: siteEnv,
  });
  assert.equal(taskMapped.profile, 'codex');
  assert.equal(taskMapped.sandboxMode, 'workspace-write');

  // 4. Non-sandbox inheritance beats project default and site default (no silent jump into site sandbox or back to dsh).
  const inheritedCodex = resolveExecutionProfile(baseProject, { inheritExecution: codexParent, env: siteEnv });
  assert.equal(inheritedCodex.profile, 'codex');
  const inheritedLocal = resolveExecutionProfile(withProjectDefault, { inheritExecution: localParent, env: siteEnv });
  assert.equal(inheritedLocal.profile, 'dsh');
  assert.equal(inheritedLocal.sandboxProfile, undefined);

  // 5. Project defaultProfile beats site default when no explicit/inherit/mapped taskType.
  const projectDef = resolveExecutionProfile(withProjectDefault, { env: siteEnv });
  assert.equal(projectDef.profile, 'codex');

  // 6. Site default (env var and site.json file) applies when nothing else is specified.
  const siteDef = resolveExecutionProfile(baseProject, { env: siteEnv });
  assert.equal(siteDef.profile, 'pclab27');
  assert.equal(siteDef.sandboxProfile, 'pclab27');
  const tmpDsh = mkdtempSync(path.join(os.tmpdir(), 'metainfer-b2-site-'));
  try {
    mkdirSync(path.join(tmpDsh, 'metainfer-research-lab'), { recursive: true });
    writeFileSync(path.join(tmpDsh, 'metainfer-research-lab', 'site.json'), JSON.stringify({ defaultSandbox: 'pclab19' }), 'utf8');
    const fromSiteFile = resolveExecutionProfile(baseProject, { env: { DSH_HOME: tmpDsh } });
    assert.equal(fromSiteFile.profile, 'pclab19');
    assert.equal(fromSiteFile.sandboxProfile, 'pclab19');
  } finally {
    rmSync(tmpDsh, { recursive: true, force: true });
  }

  // 7. Built-in default when clean env and no overrides.
  const builtIn = resolveExecutionProfile(baseProject, { env: cleanEnv });
  assert.equal(builtIn.profile, DEFAULT_EXECUTION_PROFILE);

  // 8. fallbackToDefault respects custom defaultProfile even when 'dsh' is absent from profiles, and keeps site default when applicable.
  const customOnly = {
    config: {
      execution: {
        defaultProfile: 'custom-codex',
        profiles: { 'custom-codex': { driver: 'codex', sandboxMode: 'read-only' } },
      },
    },
  };
  const customFallback = resolveExecutionProfile(customOnly, { executionProfile: 'auto', fallbackToDefault: true, env: cleanEnv });
  assert.equal(customFallback.profile, 'custom-codex');
  assert.equal(customFallback.profileFallback, true);
  assert.equal(customFallback.sandboxMode, 'read-only');

  const siteFallback = resolveExecutionProfile(baseProject, { executionProfile: 'auto', fallbackToDefault: true, env: siteEnv });
  assert.equal(siteFallback.profile, 'pclab27');
  assert.equal(siteFallback.sandboxProfile, 'pclab27');
  assert.equal(siteFallback.profileFallback, true);

  // normalizeExecutionProfile rejects invalid sandboxMode or sandboxMode on dsh.
  assert.throws(() => normalizeExecutionProfile({ driver: 'dsh', sandboxMode: 'read-only' }), /sandboxMode/);
  assert.throws(() => normalizeExecutionProfile({ driver: 'codex', sandboxMode: 'invalid' }), /sandboxMode/);
});

test('5b. runCodexExecution throws on missing turn.completed or aborted signal, forwards sandboxMode, and parses completed turn report', async () => {
  const seenThreadOptions = [];
  const makeClient = (eventsFactory) => ({
    startThread(options) {
      seenThreadOptions.push(options);
      return {
        id: 'thread-1',
        async runStreamed() {
          return { events: eventsFactory() };
        },
      };
    },
  });

  // 1. Stream ends without turn.completed -> MUST throw.
  await assert.rejects(
    () => runCodexExecution({
      cwd: '/tmp',
      prompt: 'test',
      sandboxMode: 'workspace-write',
      codexClient: makeClient(async function* () {
        yield { type: 'item.completed', item: { type: 'agent_message', text: 'partial output without completion' } };
      }),
    }),
    /without turn\.completed/,
  );
  assert.equal(seenThreadOptions[0].sandboxMode, 'workspace-write');

  // 2. Pre-aborted signal -> throws AbortError before starting thread.
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    () => runCodexExecution({
      cwd: '/tmp',
      prompt: 'test',
      signal: preAborted.signal,
      codexClient: makeClient(async function* () { yield { type: 'turn.completed' }; }),
    }),
    (error) => error.name === 'AbortError' || error.code === 'ABORT_ERR',
  );

  // 3. Mid-stream abort -> throws AbortError even if generator finishes cleanly.
  const midAbort = new AbortController();
  await assert.rejects(
    () => runCodexExecution({
      cwd: '/tmp',
      prompt: 'test',
      signal: midAbort.signal,
      codexClient: makeClient(async function* () {
        yield { type: 'item.completed', item: { type: 'agent_message', text: 'working' } };
        midAbort.abort();
        yield { type: 'turn.completed', usage: { input_tokens: 10 } };
      }),
    }),
    (error) => error.name === 'AbortError' || error.code === 'ABORT_ERR',
  );

  // 4. Normal turn.completed succeeds with default sandboxMode and parsed report.
  const ok = await runCodexExecution({
    cwd: '/tmp',
    prompt: 'test',
    codexClient: makeClient(async function* () {
      yield { type: 'item.completed', item: { type: 'agent_message', text: 'Done:\n```json\n{"summary":"ok","success":true}\n```' } };
      yield { type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 3 } };
    }),
  });
  assert.equal(ok.threadId, 'thread-1');
  assert.deepEqual(ok.report, { summary: 'ok', success: true });
  assert.deepEqual(ok.usage, { input_tokens: 5, output_tokens: 3 });
  assert.equal(seenThreadOptions.at(-1).sandboxMode, 'danger-full-access');
});

// ============================================================================
// 6. Batch 2b review regressions (real kernel stale, expired chief, multi-merge
//    dedup + final revision, atomic linked-worktree migration & attr ordering,
//    Stage A experts completeness, valid-tier execution fallback)
// ============================================================================

test('6a. GC handles real kernel stale conflicts (attempt takeover + same-attempt retry) and blocks sandboxProfile:null / admission.broker=sandbox-admission', async () => {
  // Unified sandbox boundary checks.
  for (const sandboxNode of [
    { id: 'sb-null', status: 'failed', execution: { profile: 'bad', driver: 'dsh', sandboxProfile: null } },
    { id: 'sb-broker', status: 'failed', execution: { profile: 'dsh', driver: 'dsh' }, admission: { broker: 'sandbox-admission', leaseId: 'lease-1' } },
  ]) {
    assert.equal(isSandboxNode(sandboxNode), true, sandboxNode.id);
    assert.equal(classifyGcTrigger(sandboxNode, null).shouldRun, false, sandboxNode.id);
    assert.equal(classifyGcTrigger(sandboxNode, { kind: 'timeout' }).shouldRun, false, sandboxNode.id);
  }

  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  const projectId = 'gc-stale-p';
  await store.saveProject({
    id: projectId, name: 'gc-stale', brief: 'test', revision: 0,
    counters: { eventSeq: 0, nextNodeSeq: 5, nodes: 4, cycles: 0 },
    config: { maxRunningNodes: 2, resourcePools: {}, maxNodes: 20, models: { default: { provider: 'mock', model: 'mock-m' } } },
    repo: { path: process.cwd(), worktreeRoot: '/tmp', baseBranch: 'main', baseCommit: 'base' },
    createdAt: 1, updatedAt: 1,
  });
  kernel.load(projectId);
  const seed = await kernel.executor.commit(projectId, {
    actor: { kind: 'human', id: 'test' },
    mutations: [
      {
        op: 'node.create',
        node: {
          id: 'n-takeover', projectId, title: 'takeover', status: 'failed', currentAttempt: 1, sessionId: 'sess-1',
          attempts: [{ index: 1, sessionId: 'sess-1', status: 'failed', stopReason: 'error' }],
          error: { code: 'err', message: 'a1 failed' }, timestamps: { createdAt: 1 },
        },
      },
      {
        op: 'node.create',
        node: {
          id: 'n-same', projectId, title: 'same-before', status: 'failed', currentAttempt: 1, sessionId: 'sess-same-1',
          attempts: [{ index: 1, sessionId: 'sess-same-1', status: 'failed', stopReason: 'error' }],
          error: { code: 'err', message: 'same a1 failed' }, timestamps: { createdAt: 1 },
        },
      },
      {
        op: 'node.create',
        node: {
          id: 'n-sb-null', projectId, title: 'sb-null', status: 'failed', currentAttempt: 1, sessionId: 'sess-sb-1',
          execution: { profile: 'legacy', driver: 'dsh', sandboxProfile: null }, timestamps: { createdAt: 1 },
        },
      },
      {
        op: 'node.create',
        node: {
          id: 'n-sb-broker', projectId, title: 'sb-broker', status: 'failed', currentAttempt: 1, sessionId: 'sess-sb-2',
          execution: { profile: 'dsh', driver: 'dsh' }, admission: { broker: 'sandbox-admission', leaseId: 'lease-9' }, timestamps: { createdAt: 1 },
        },
      },
    ],
  });
  assert.equal(seed.ok, true, JSON.stringify(seed));

  // Inject real kernel `stale` between GC's read and its commit!
  let injectedTakeover = false;
  let injectedHarmless = false;
  const observedStaleCodes = [];
  const wrappedKernel = {
    ...kernel,
    executor: {
      ...kernel.executor,
      async commit(pid, spec) {
        const isGcNodeFinish = spec.mutations?.some((m) => m.op === 'node.put' && m.eventType === 'gc/finished');
        if (isGcNodeFinish && spec.mutations.some((m) => m.nodeId === 'n-takeover') && !injectedTakeover) {
          injectedTakeover = true;
          const next = structuredClone(store.getNode(pid, 'n-takeover'));
          next.currentAttempt = 2;
          next.sessionId = 'sess-2';
          next.status = 'running';
          next.attempts = [...next.attempts, { index: 2, sessionId: 'sess-2', status: 'running' }];
          const takeoverRes = await kernel.executor.commit(pid, {
            actor: { kind: 'human', id: 'retry' },
            mutations: [{ op: 'node.put', nodeId: 'n-takeover', node: next }],
          });
          assert.equal(takeoverRes.ok, true, JSON.stringify(takeoverRes));
          const staleRes = await kernel.executor.commit(pid, spec);
          observedStaleCodes.push(staleRes.code);
          return staleRes;
        }
        if (isGcNodeFinish && spec.mutations.some((m) => m.nodeId === 'n-same') && !injectedHarmless) {
          injectedHarmless = true;
          const editRes = await kernel.executor.commit(pid, {
            actor: { kind: 'human', id: 'edit' },
            mutations: [{ op: 'node.update', nodeId: 'n-same', set: { title: 'same-concurrent-edit' } }],
          });
          assert.equal(editRes.ok, true, JSON.stringify(editRes));
          const staleRes = await kernel.executor.commit(pid, spec);
          observedStaleCodes.push(staleRes.code);
          return staleRes;
        }
        return kernel.executor.commit(pid, spec);
      },
    },
  };

  let startCalls = 0;
  const gcRunner = createGcRunner({
    ctx: {},
    store,
    orchestrator: { ensureController: async () => ({ id: 'ctrl' }) },
    kernel: wrappedKernel,
    start: async () => {
      startCalls += 1;
      return {
        result: Promise.resolve({
          stopReason: 'completed',
          structured: { cause: 'oom', leftovers: [], cleanupRequested: false, recommendation: 'retry', summary: 'done' },
        }),
        dispose: async () => {},
      };
    },
  });

  // Historical/incomplete sandbox records must NEVER spawn Host GC.
  assert.equal(await gcRunner.run(projectId, 'n-sb-null', { kind: 'timeout' }), null);
  assert.equal(await gcRunner.run(projectId, 'n-sb-broker', { kind: 'timeout' }), null);
  assert.equal(startCalls, 0);

  // Case 1: attempt 2 takes over between GC read and commit -> real kernel returns `stale`.
  const takeoverRecord = await gcRunner.run(projectId, 'n-takeover', { kind: 'failed' });
  assert.equal(takeoverRecord?.status, 'completed', 'GC run must settle cleanly instead of returning null / staying running');
  const storedTakeoverRun = store.listRuns(projectId).find((r) => r.id === takeoverRecord.id);
  assert.equal(storedTakeoverRun?.status, 'completed');
  assert.equal(store.listEvents(projectId, 0).some((e) => e.type === 'gc/finished' && e.data?.runId === takeoverRecord.id || (e.type === 'gc/finished' && e.causeId === `n-takeover-gc-${takeoverRecord.id}`)), true);
  const takeoverNode = store.getNode(projectId, 'n-takeover');
  assert.equal(takeoverNode.currentAttempt, 2);
  assert.equal(takeoverNode.sessionId, 'sess-2');
  assert.equal(takeoverNode.status, 'running');
  assert.equal(takeoverNode.termination, undefined, 'attempt 1 GC must not pollute attempt 2');

  // Case 2: harmless same-attempt rev bump -> real kernel returns `stale`, GC retries and attaches postmortem.
  const sameRecord = await gcRunner.run(projectId, 'n-same', { kind: 'failed' });
  assert.equal(sameRecord?.status, 'completed');
  const sameNode = store.getNode(projectId, 'n-same');
  assert.equal(sameNode.title, 'same-concurrent-edit', 'concurrent edit must be preserved');
  assert.equal(sameNode.termination?.gcRunId, sameRecord.id);
  assert.equal(sameNode.attempts[0]?.gcRunId, sameRecord.id);
  assert.deepEqual(observedStaleCodes, ['stale', 'stale']);
});

test('6b. expired chief decision past deadlineAt settles as unreviewed, and superseded openedAt is rejected', async () => {
  // Case 1: real orchestrator.step pauses chief, clock advances past deadlineAt + 10s, chief returns keep -> must settle as unreviewed!
  const chiefEntered = deferred();
  const chiefGate = deferred();
  const realNow = Date.now;
  let fakeNow = realNow();
  Date.now = () => fakeNow;
  try {
    const f = await createOrchestratorFixture({
      projectId: 'chief-expired-p',
      nodes: [
        { id: 'parent', title: 'parent', prompt: 'parent work', status: 'completed', confidence: 0.4, git: { headCommit: 'h1' }, report: { summary: 'parent done', confidence: 0.4 }, timestamps: { createdAt: 1, completedAt: 2 } },
      ],
      startActivationImpl: async (spec) => {
        const preset = spec.request.agentPreset;
        if (preset === 'lab-branch') {
          return {
            result: Promise.resolve({
              stopReason: 'completed',
              structured: { branchId: 'parent', health: 'watch', verified: [], ruledOut: [], candidates: [{ nodeId: 'parent', kind: 'optimization', title: 'opt' }], escalate: true, reasonCodes: ['low_confidence'], evidence: [{ nodeId: 'parent', field: 'report.summary', quote: 'parent done' }] },
            }),
            dispose: async () => {},
          };
        }
        if (preset === 'lab-lead') {
          return {
            result: Promise.resolve({
              stopReason: 'completed',
              structured: { analysis: 'lead', needUserDecision: false, proposals: [{ parentId: 'parent', title: 'child-opt', prompt: 'run optimization work cleanly', rationale: 'r', timeboxMinutes: 10 }] },
            }),
            dispose: async () => {},
          };
        }
        if (preset === 'lab-chief') {
          chiefEntered.resolve();
          await chiefGate.promise;
          const created = f.store.listNodes('chief-expired-p').find((n) => n.createdBy === 'lab-lead');
          return {
            result: Promise.resolve({
              stopReason: 'completed',
              structured: { decision: 'keep', reasonCode: 'low_confidence', verifiedEvidence: [{ nodeId: created.id, field: 'title', quote: created.title }], evidenceChain: [{ nodeId: created.id, field: 'title', quote: created.title }] },
            }),
            dispose: async () => {},
          };
        }
        return { result: Promise.resolve({ stopReason: 'completed', structured: { analysis: 'ok', proposals: [] } }), dispose: async () => {} };
      },
    });
    const stepPromise = f.orchestrator.step('chief-expired-p', 'expired-chief');
    await chiefEntered.promise;
    const created = f.store.listNodes('chief-expired-p').find((n) => n.createdBy === 'lab-lead');
    assert.ok(created?.pendingHighReview?.deadlineAt > 0);
    // Advance clock 10s past deadlineAt with NO operator intervention.
    fakeNow = created.pendingHighReview.deadlineAt + 10_000;
    chiefGate.resolve();
    await stepPromise;

    const after = f.store.getNode('chief-expired-p', created.id);
    assert.equal(after.pendingHighReview, null);
    assert.equal(after.highReview?.status, 'unreviewed', 'expired chief decision must settle as unreviewed');
    assert.equal(after.highReview?.reasonCode, 'window_timeout');
    assert.equal(after.ratifiedBy, null, 'expired chief decision must not ratify node');
    assert.equal(f.store.listEvents('chief-expired-p', 0).some((e) => e.type === 'node/high_review_unreviewed' && e.nodeId === created.id), true);
    assert.equal(f.store.listEvents('chief-expired-p', 0).some((e) => e.type === 'node/high_review_resolved' && e.nodeId === created.id), false);

    // Case 2: superseded pendingHighReview (openedAt changed while chief paused) -> chief must NOT overwrite new window!
    const chief2Entered = deferred();
    const chief2Gate = deferred();
    const f2 = await createOrchestratorFixture({
      projectId: 'chief-superseded-p',
      nodes: [
        { id: 'parent', title: 'parent', prompt: 'parent work', status: 'completed', confidence: 0.4, git: { headCommit: 'h1' }, report: { summary: 'parent done', confidence: 0.4 }, timestamps: { createdAt: 1, completedAt: 2 } },
      ],
      startActivationImpl: async (spec) => {
        const preset = spec.request.agentPreset;
        if (preset === 'lab-branch') {
          return { result: Promise.resolve({ stopReason: 'completed', structured: { branchId: 'parent', health: 'watch', verified: [], ruledOut: [], candidates: [{ nodeId: 'parent', kind: 'optimization', title: 'opt' }], escalate: true, reasonCodes: ['low_confidence'], evidence: [{ nodeId: 'parent', field: 'report.summary', quote: 'parent done' }] } }), dispose: async () => {} };
        }
        if (preset === 'lab-lead') {
          return { result: Promise.resolve({ stopReason: 'completed', structured: { analysis: 'lead', needUserDecision: false, proposals: [{ parentId: 'parent', title: 'child-sup', prompt: 'run optimization work cleanly', rationale: 'r', timeboxMinutes: 10 }] } }), dispose: async () => {} };
        }
        if (preset === 'lab-chief') {
          chief2Entered.resolve();
          await chief2Gate.promise;
          const node = f2.store.listNodes('chief-superseded-p').find((n) => n.createdBy === 'lab-lead');
          return { result: Promise.resolve({ stopReason: 'completed', structured: { decision: 'keep', reasonCode: 'low_confidence', verifiedEvidence: [{ nodeId: node.id, field: 'title', quote: node.title }], evidenceChain: [{ nodeId: node.id, field: 'title', quote: node.title }] } }), dispose: async () => {} };
        }
        return { result: Promise.resolve({ stopReason: 'completed', structured: { analysis: 'ok', proposals: [] } }), dispose: async () => {} };
      },
    });
    const step2 = f2.orchestrator.step('chief-superseded-p', 'superseded-chief');
    await chief2Entered.promise;
    const node2 = structuredClone(f2.store.listNodes('chief-superseded-p').find((n) => n.createdBy === 'lab-lead'));
    const newOpenedAt = node2.pendingHighReview.openedAt + 5000;
    node2.pendingHighReview = { ...node2.pendingHighReview, openedAt: newOpenedAt, deadlineAt: newOpenedAt + 600_000 };
    const supRes = await f2.kernel.executor.commit('chief-superseded-p', {
      actor: { kind: 'human', id: 'operator' },
      mutations: [{ op: 'node.put', nodeId: node2.id, node: node2 }],
    });
    assert.equal(supRes.ok, true);
    chief2Gate.resolve();
    await step2;
    const after2 = f2.store.getNode('chief-superseded-p', node2.id);
    assert.equal(after2.pendingHighReview?.openedAt, newOpenedAt, 'superseded window must remain intact');
    assert.equal(after2.ratifiedBy, null);
  } finally {
    Date.now = realNow;
  }
});

test('6c. createMergeNode checks ALL same-parent merges (old completed + second completed or live planned) and returns post-sealParent revision', async () => {
  // Worker merge: check post-seal revision AND multi-history duplicate blocking.
  const f = await createOrchestratorFixture({
    projectId: 'merge-multi-p',
    nodes: [
      { id: 'n-0001', title: 'arm-a', prompt: 'p1', status: 'completed', execution: { profile: 'dsh', driver: 'dsh' }, git: { branch: 'b1', headCommit: 'a1', worktreePath: '/tmp/a' }, timestamps: { createdAt: 1, completedAt: 2 } },
      { id: 'n-0002', title: 'arm-b', prompt: 'p2', status: 'completed', execution: { profile: 'dsh', driver: 'dsh' }, git: { branch: 'b2', headCommit: 'b1', worktreePath: '/tmp/b' }, timestamps: { createdAt: 1, completedAt: 2 } },
    ],
  });
  const m1 = await f.orchestrator.createMergeNode('merge-multi-p', { parentIds: ['n-0001', 'n-0002'] });
  assert.equal(m1.revision, f.store.getProject('merge-multi-p').revision, 'worker merge must return post-sealParent revision');

  // Mark m1 completed on a1/b1.
  const m1Done = structuredClone(f.store.getNode('merge-multi-p', m1.node.id));
  m1Done.status = 'completed';
  m1Done.merge = { ...m1Done.merge, state: 'committed', prepared: [{ parentId: 'n-0002', headCommit: 'b1', clean: true }] };
  assert.equal((await f.kernel.executor.commit('merge-multi-p', { actor: { kind: 'human', id: 'test' }, mutations: [{ op: 'node.put', nodeId: m1.node.id, node: m1Done }] })).ok, true);

  // Advance arm-a to a2 and create m2 (stays live planned).
  const p1A2 = structuredClone(f.store.getNode('merge-multi-p', 'n-0001'));
  p1A2.git = { ...p1A2.git, headCommit: 'a2' };
  assert.equal((await f.kernel.executor.commit('merge-multi-p', { actor: { kind: 'human', id: 'test' }, mutations: [{ op: 'node.put', nodeId: 'n-0001', node: p1A2 }] })).ok, true);
  const m2 = await f.orchestrator.createMergeNode('merge-multi-p', { parentIds: ['n-0001', 'n-0002'] });
  assert.equal(m2.revision, f.store.getProject('merge-multi-p').revision);

  // Old completed m1 + LIVE planned m2 -> attempting another merge MUST throw merge_duplicate citing m2!
  await assert.rejects(
    () => f.orchestrator.createMergeNode('merge-multi-p', { parentIds: ['n-0001', 'n-0002'] }),
    (error) => error.code === 'merge_duplicate' && error.message.includes(m2.node.id),
  );

  // Now mark m2 completed on a2/b1 -> retrying with SAME a2/b1 MUST STILL throw merge_duplicate citing m2!
  const m2Done = structuredClone(f.store.getNode('merge-multi-p', m2.node.id));
  m2Done.status = 'completed';
  m2Done.merge = { ...m2Done.merge, state: 'committed', prepared: [{ parentId: 'n-0002', headCommit: 'b1', clean: true }] };
  assert.equal((await f.kernel.executor.commit('merge-multi-p', { actor: { kind: 'human', id: 'test' }, mutations: [{ op: 'node.put', nodeId: m2.node.id, node: m2Done }] })).ok, true);
  await assert.rejects(
    () => f.orchestrator.createMergeNode('merge-multi-p', { parentIds: ['n-0001', 'n-0002'] }),
    (error) => error.code === 'merge_duplicate' && error.message.includes(m2.node.id),
  );

  // Synthesized merge: verify post-sealParent revision AND repeated same-head blocking after advance.
  const fs = await createOrchestratorFixture({
    projectId: 'merge-synth-rev-p',
    config: { scheduling: { joinMode: 'synthesize' } },
    nodes: [
      { id: 'n-0001', title: 'arm-a', prompt: 'p1', status: 'completed', execution: { profile: 'dsh', driver: 'dsh' }, git: { branch: 'b1', headCommit: 'a1', worktreePath: '/tmp/a' }, timestamps: { createdAt: 1, completedAt: 2 } },
      { id: 'n-0002', title: 'arm-b', prompt: 'p2', status: 'completed', execution: { profile: 'dsh', driver: 'dsh' }, git: { branch: 'b2', headCommit: 'b1', worktreePath: '/tmp/b' }, timestamps: { createdAt: 1, completedAt: 2 } },
    ],
  });
  const s1 = await fs.orchestrator.createMergeNode('merge-synth-rev-p', { parentIds: ['n-0001', 'n-0002'] });
  assert.equal(s1.revision, fs.store.getProject('merge-synth-rev-p').revision, 'synthesized merge must return post-sealParent revision');
  const sp1A2 = structuredClone(fs.store.getNode('merge-synth-rev-p', 'n-0001'));
  sp1A2.git = { ...sp1A2.git, headCommit: 'a2' };
  assert.equal((await fs.kernel.executor.commit('merge-synth-rev-p', { actor: { kind: 'human', id: 'test' }, mutations: [{ op: 'node.put', nodeId: 'n-0001', node: sp1A2 }] })).ok, true);
  const s2 = await fs.orchestrator.createMergeNode('merge-synth-rev-p', { parentIds: ['n-0001', 'n-0002'] });
  assert.equal(s2.revision, fs.store.getProject('merge-synth-rev-p').revision);
  await assert.rejects(
    () => fs.orchestrator.createMergeNode('merge-synth-rev-p', { parentIds: ['n-0001', 'n-0002'] }),
    (error) => error.code === 'merge_duplicate' && error.message.includes(s2.node.id),
  );
});

test('6d. linked worktree migration preserves main config on enable/partial-unset failure, protects concurrent sibling worktree, recovers on retry, and preserves verbatim attribute rule ordering', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'metainfer-b2b-wt-'));
  try {
    const baseGit = createGitEngine({ subprocess: realGitSubprocess() });

    // --- Subcase 1: core.worktree = actual-main + transient failure enabling extensions.worktreeConfig ---
    const repo1 = path.join(tmp, 'repo1');
    const actualMain1 = path.join(tmp, 'actual-main-1');
    const wt1 = path.join(tmp, 'wt1');
    const wt1Sibling = path.join(tmp, 'wt1-sibling');
    mkdirSync(actualMain1, { recursive: true });
    execFileSync('git', ['init', '-b', 'main', repo1]);
    gitSync(repo1, ['config', 'user.email', 'test@example.com']);
    gitSync(repo1, ['config', 'user.name', 'Test User']);
    writeFileSync(path.join(repo1, 'NOTES.md'), 'base\n', 'utf8');
    gitSync(repo1, ['add', '.']);
    gitSync(repo1, ['commit', '-m', 'init']);
    gitSync(repo1, ['config', 'core.worktree', actualMain1]);
    gitSync(repo1, ['worktree', 'add', '-b', 'b1', wt1]);
    gitSync(repo1, ['worktree', 'add', '-b', 'b2', wt1Sibling]);

    const mainTopBefore = execFileSync('git', ['--git-dir', path.join(repo1, '.git'), 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
    assert.equal(mainTopBefore, actualMain1);

    let failEnableOnce = true;
    const faultEnableGit = {
      ...baseGit,
      async runGit(args, opts) {
        if (failEnableOnce && args.includes('extensions.worktreeConfig') && args.includes('true')) {
          failEnableOnce = false;
          return { code: 1, stdout: '', stderr: 'simulated config lock failure', timedOut: false, truncated: false };
        }
        return baseGit.runGit(args, opts);
      },
    };
    await ensureUnionMergeAttributes(faultEnableGit, wt1);
    const mainTopAfterFail = execFileSync('git', ['--git-dir', path.join(repo1, '.git'), 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
    assert.equal(mainTopAfterFail, actualMain1, 'failed enable must leave main core.worktree intact');
    assert.equal(execFileSync('git', ['config', '--file', path.join(repo1, '.git', 'config'), '--get', 'core.worktree'], { encoding: 'utf8' }).trim(), actualMain1);

    // Retry succeeds cleanly.
    await ensureUnionMergeAttributes(baseGit, wt1);
    assert.equal(execFileSync('git', ['--git-dir', path.join(repo1, '.git'), 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim(), actualMain1);
    assert.match(gitSync(wt1, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: union$/);
    assert.match(gitSync(wt1Sibling, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: unspecified$/);

    // --- Subcase 2: 2 keys to migrate (core.worktree + core.bare=true); 1st unset succeeds, 2nd unset fails -> full rollback restoring 1st key, then retry succeeds ---
    const repo2 = path.join(tmp, 'repo2');
    const actualMain2 = path.join(tmp, 'actual-main-2');
    const wt2 = path.join(tmp, 'wt2');
    mkdirSync(actualMain2, { recursive: true });
    execFileSync('git', ['init', '-b', 'main', repo2]);
    gitSync(repo2, ['config', 'user.email', 'test@example.com']);
    gitSync(repo2, ['config', 'user.name', 'Test User']);
    writeFileSync(path.join(repo2, 'NOTES.md'), 'base\n', 'utf8');
    gitSync(repo2, ['add', '.']);
    gitSync(repo2, ['commit', '-m', 'init']);
    gitSync(repo2, ['worktree', 'add', '-b', 'b1', wt2]);
    const commonCfg2 = path.join(repo2, '.git', 'config');
    execFileSync('git', ['config', '--file', commonCfg2, 'core.worktree', actualMain2]);
    execFileSync('git', ['config', '--file', commonCfg2, 'core.bare', 'true']);

    let unsetFirstSucceeded = false;
    let failSecondUnsetOnce = true;
    const faultSecondUnsetGit = {
      ...baseGit,
      async runGit(args, opts) {
        if (args.includes('--unset-all') && args.includes('core.worktree')) {
          const r = await baseGit.runGit(args, opts);
          if (r.code === 0) unsetFirstSucceeded = true;
          return r;
        }
        if (failSecondUnsetOnce && args.includes('--unset-all') && args.includes('core.bare')) {
          failSecondUnsetOnce = false;
          return { code: 1, stdout: '', stderr: 'simulated second unset failure', timedOut: false, truncated: false };
        }
        return baseGit.runGit(args, opts);
      },
    };
    await ensureUnionMergeAttributes(faultSecondUnsetGit, wt2);
    assert.equal(unsetFirstSucceeded, true, 'first common key removal must have succeeded before second failed');
    // Rollback MUST have restored core.worktree, preserved core.bare=true, and disabled extensions.worktreeConfig!
    assert.equal(execFileSync('git', ['config', '--file', commonCfg2, '--get', 'core.worktree'], { encoding: 'utf8' }).trim(), actualMain2);
    assert.equal(execFileSync('git', ['config', '--file', commonCfg2, '--bool', '--get', 'core.bare'], { encoding: 'utf8' }).trim(), 'true');
    const extAfterRollback = await baseGit.runGit(['config', '--file', commonCfg2, '--bool', '--get', 'extensions.worktreeConfig'], { cwd: wt2 });
    assert.notEqual(extAfterRollback.code, 0, 'extensions.worktreeConfig must be rolled back when no sibling relies on it');

    // Retry without fault injection succeeds completely.
    await ensureUnionMergeAttributes(baseGit, wt2);
    assert.equal(execFileSync('git', ['config', '--file', commonCfg2, '--bool', '--get', 'extensions.worktreeConfig'], { encoding: 'utf8' }).trim(), 'true');
    assert.equal(execFileSync('git', ['config', '--file', path.join(repo2, '.git', 'config.worktree'), '--get', 'core.worktree'], { encoding: 'utf8' }).trim(), actualMain2);
    assert.match(gitSync(wt2, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: union$/);

    // --- Subcase 3: verbatim attribute order ("last match wins") preserved across repeated calls ---
    const repo4 = path.join(tmp, 'repo4');
    const wt4a = path.join(tmp, 'wt4a');
    const wt4b = path.join(tmp, 'wt4b');
    const orderedAttrs = path.join(tmp, 'ordered.gitattributes');
    writeFileSync(orderedAttrs, '*.dat text\n*.dat -text\n*.dat text\n', 'utf8');
    execFileSync('git', ['init', '-b', 'main', repo4]);
    gitSync(repo4, ['config', 'user.email', 'test@example.com']);
    gitSync(repo4, ['config', 'user.name', 'Test User']);
    gitSync(repo4, ['config', 'core.attributesfile', orderedAttrs]);
    writeFileSync(path.join(repo4, 'NOTES.md'), 'base\n', 'utf8');
    writeFileSync(path.join(repo4, 'sample.dat'), 'data\n', 'utf8');
    gitSync(repo4, ['add', '.']);
    gitSync(repo4, ['commit', '-m', 'init']);
    gitSync(repo4, ['worktree', 'add', '-b', 'b1', wt4a]);
    gitSync(repo4, ['worktree', 'add', '-b', 'b2', wt4b]);

    await ensureUnionMergeAttributes(baseGit, wt4a);
    await ensureUnionMergeAttributes(baseGit, wt4a);
    assert.match(gitSync(wt4a, ['check-attr', 'text', '--', 'sample.dat']).trim(), /sample\.dat: text: set$/,
      'inheriting ordered rules must preserve last-match-wins (set, not unset)');
    assert.match(gitSync(wt4a, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: union$/);
    assert.match(gitSync(repo4, ['check-attr', 'text', '--', 'sample.dat']).trim(), /sample\.dat: text: set$/);
    assert.match(gitSync(repo4, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: unspecified$/);
    assert.match(gitSync(wt4b, ['check-attr', 'text', '--', 'sample.dat']).trim(), /sample\.dat: text: set$/);
    assert.match(gitSync(wt4b, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: unspecified$/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('6e. Stage A experts completeness: 20-node branch keeps newest n19, blank quote rejected, deferred children do not mask low_water/review.requested, null confidence ignored, canonical cycle root, unconsumed candidate priority', () => {
  const now = 1_700_000_000_000;

  // 1. 20-node branch keeps newest n19 instead of dropping n15..n19.
  const branch20 = Array.from({ length: 20 }, (_, i) => ({
    id: `n${i}`,
    parentId: i === 0 ? null : `n${i - 1}`,
    title: `node ${i}`,
    status: 'completed',
    report: { summary: `summary for n${i}`, confidence: 0.8 },
    timestamps: { createdAt: i + 1, completedAt: (i + 1) * 100 },
  }));
  const rep20 = buildBranchReport({ branchId: 'n0', nodes: branch20, now });
  assert.equal(rep20.nodeCount, 15);
  assert.equal(rep20.totalNodes, 20);
  const verifiedIds = rep20.verified.map((v) => v.nodeId);
  assert.equal(verifiedIds.includes('n19'), true, 'newest node n19 must be included');
  assert.equal(verifiedIds.includes('n0'), false, 'oldest node n0 must be dropped first');

  // 2. requireQuote:true rejects whitespace-only quotes.
  const quoteNode = [{ id: 'q1', title: 'real title', report: { summary: 'real summary' } }];
  assert.ok(validateEvidencePointers([{ nodeId: 'q1', field: 'report.summary', quote: '   ' }], quoteNode, { requireQuote: true }).length > 0);
  assert.ok(validateEvidencePointers([{ nodeId: 'q1', field: 'report.summary', quote: '\n\t ' }], quoteNode, { requireQuote: true }).length > 0);
  assert.equal(validateEvidencePointers([{ nodeId: 'q1', field: 'report.summary', quote: 'real summary' }], quoteNode, { requireQuote: true }).length, 0);

  // 3. Two deferred planned children do not mask low_water or parent's review.requested; real running nodes still suppress low_water.
  const deferredNodes = [
    { id: 'p1', title: 'parent', status: 'completed', git: { headCommit: 'sha-1' }, timestamps: { createdAt: 1, completedAt: 10 } },
    { id: 'd1', parentId: 'p1', title: 'def1', status: 'planned', priority: { class: 'deferred' }, timestamps: { createdAt: 2 } },
    { id: 'd2', parentId: 'p1', title: 'def2', status: 'planned', priority: { class: 'deferred' }, timestamps: { createdAt: 3 } },
  ];
  const trigDeferred = firedTriggers({ project: {}, nodes: deferredNodes, cycle: {}, now });
  assert.equal(trigDeferred.fired.has('low_water'), true, 'deferred planned nodes must not mask low_water');
  assert.equal(trigDeferred.fired.has('review.requested'), true, 'deferred children must not hide parent leaf from review.requested');
  const trigRunning = firedTriggers({
    project: {},
    nodes: [
      ...deferredNodes,
      { id: 'r1', title: 'run1', status: 'running', timestamps: { createdAt: 4 } },
      { id: 'r2', title: 'run2', status: 'running', timestamps: { createdAt: 5 } },
    ],
    cycle: {},
    now,
  });
  assert.equal(trigRunning.fired.has('low_water'), false, 'real running nodes must still count toward inFlight');

  // 4. Null / blank confidence must NOT trigger low_confidence in triggers or candidates.
  const nullConfTriggers = evaluateEscalationTriggers({
    nodes: [
      { id: 'c-null', status: 'planned', proposal: { confidence: null } },
      { id: 'c-empty', status: 'planned', confidence: '' },
    ],
    now,
  });
  assert.equal(nullConfTriggers.some((t) => t.code === 'low_confidence'), false);
  const nullConfQueue = buildBranchCandidateQueue({
    project: {},
    runs: [{ id: 'r1', role: 'branch', lens: 'b1', status: 'completed', startedAt: 1, output: { branchId: 'b1', candidates: [{ nodeId: 'c-null', title: 't', confidence: null }] } }],
  });
  assert.equal(nullConfQueue.candidates[0].lowConfidence, false);

  // 5. Two-node parent cycle produces identical canonical root across hierarchy.branchIdOf, buildHierarchyReview rootOf, and rotation.branchIdOf.
  const cycleNodes = [
    { id: 'b', parentId: 'a', title: 'node b', status: 'completed', createdBy: 'exp-a', report: { summary: 'b' }, timestamps: { createdAt: now - 20 * DAY_MS, completedAt: 1 } },
    { id: 'a', parentId: 'b', title: 'node a', status: 'completed', createdBy: 'exp-a', report: { summary: 'a' }, timestamps: { createdAt: now - 20 * DAY_MS, completedAt: 2 } },
    { id: 'z', parentId: 'b', title: 'tail z', status: 'completed', createdBy: 'exp-a', report: { summary: 'z' }, timestamps: { createdAt: now - 19 * DAY_MS, completedAt: 3 } },
  ];
  const cycleById = new Map(cycleNodes.map((n) => [n.id, n]));
  assert.equal(hierarchyBranchIdOf('a', cycleById), 'a');
  assert.equal(hierarchyBranchIdOf('b', cycleById), 'a');
  assert.equal(hierarchyBranchIdOf('z', cycleById), 'a');
  assert.equal(branchIdOf(cycleNodes[0], cycleNodes), 'a');
  assert.equal(branchIdOf(cycleNodes[1], cycleNodes), 'a');
  assert.equal(branchIdOf(cycleNodes[2], cycleNodes), 'a');
  const hierCycle = buildHierarchyReview({ project: { config: { migration: { phase: 2 } } }, nodes: cycleNodes, now });
  assert.equal(hierCycle.branchCount, 1);
  assert.equal(hierCycle.reports[0].branchId, 'a');

  // 6. Unconsumed candidates take priority over 500 historical consumed candidates at MAX_CANDIDATES.
  const oldCandidates = Array.from({ length: 500 }, (_, i) => ({ nodeId: `old-${i}`, kind: 'optimization', title: `old ${i}` }));
  const probeQueue = buildBranchCandidateQueue({
    project: {},
    runs: [{ id: 'r-old', role: 'branch', lens: 'b1', status: 'completed', startedAt: 1, output: { branchId: 'b1', candidates: oldCandidates } }],
  });
  const consumptions = probeQueue.candidates.map((c) => ({ candidateId: c.candidateId, nodeId: 'done' }));
  const freshCandidates = Array.from({ length: 5 }, (_, i) => ({ nodeId: `fresh-${i}`, kind: 'optimization', title: `fresh ${i}` }));
  const prioritizedQueue = buildBranchCandidateQueue({
    project: { candidateConsumptions: consumptions },
    runs: [
      { id: 'r-old', role: 'branch', lens: 'b1', status: 'completed', startedAt: 1, output: { branchId: 'b1', candidates: oldCandidates } },
      { id: 'r-new', role: 'branch', lens: 'b1', status: 'completed', startedAt: 2, output: { branchId: 'b1', candidates: freshCandidates } },
    ],
  });
  assert.equal(prioritizedQueue.candidates.length, 500);
  assert.equal(prioritizedQueue.pendingCount, 5, 'fresh unconsumed candidates must evict historical consumed entries rather than be dropped');
  assert.deepEqual(prioritizedQueue.pending.map((c) => c.sourceNodeId).sort(), ['fresh-0', 'fresh-1', 'fresh-2', 'fresh-3', 'fresh-4']);
});

test('6f. resolveExecutionProfile falls back across valid configured tiers (deleted non-isolated inheritedProfile or defaultProfile reaches siteDefault pclab27)', () => {
  const siteEnv = { METAINFER_DEFAULT_SANDBOX: 'pclab27', DSH_HOME: '' };
  const dshOnlyProject = {
    config: {
      execution: {
        profiles: { dsh: { driver: 'dsh' } },
      },
    },
  };
  const deletedInherited = { profile: 'deleted-codex', driver: 'codex' };

  // Deleted non-isolated inherited profile + unknown suggestion + fallbackToDefault -> must reach siteDefault pclab27, NOT local dsh!
  const fbFromSuggestion = resolveExecutionProfile(dshOnlyProject, {
    executionProfile: 'auto',
    inheritExecution: deletedInherited,
    fallbackToDefault: true,
    env: siteEnv,
  });
  assert.equal(fbFromSuggestion.profile, 'pclab27');
  assert.equal(fbFromSuggestion.sandboxProfile, 'pclab27');
  assert.equal(fbFromSuggestion.profileFallback, true);

  // Deleted non-isolated inherited profile + omitted executionProfile + fallbackToDefault -> also reaches siteDefault pclab27!
  const fbFromDeletedInherit = resolveExecutionProfile(dshOnlyProject, {
    inheritExecution: deletedInherited,
    fallbackToDefault: true,
    env: siteEnv,
  });
  assert.equal(fbFromDeletedInherit.profile, 'pclab27');
  assert.equal(fbFromDeletedInherit.sandboxProfile, 'pclab27');
  assert.equal(fbFromDeletedInherit.profileFallback, true);

  // Strict mode (fallbackToDefault omitted/false) still fails loudly on deleted inherited profile.
  assert.throws(
    () => resolveExecutionProfile(dshOnlyProject, { inheritExecution: deletedInherited, env: siteEnv }),
    /unknown execution profile: deleted-codex/,
  );

  // Deleted project defaultProfile + fallbackToDefault -> reaches siteDefault pclab27!
  const deletedDefaultProject = {
    config: {
      execution: {
        defaultProfile: 'removed-default',
        profiles: { dsh: { driver: 'dsh' } },
      },
    },
  };
  const fbFromDeletedDefault = resolveExecutionProfile(deletedDefaultProject, {
    executionProfile: 'auto',
    fallbackToDefault: true,
    env: siteEnv,
  });
  assert.equal(fbFromDeletedDefault.profile, 'pclab27');
  assert.equal(fbFromDeletedDefault.sandboxProfile, 'pclab27');
  assert.equal(fbFromDeletedDefault.profileFallback, true);

  // Deleted inherited profile + VALID project defaultProfile -> uses valid project defaultProfile over siteDefault.
  const validDefaultProject = {
    config: {
      execution: {
        defaultProfile: 'codex',
        profiles: { dsh: { driver: 'dsh' }, codex: { driver: 'codex' } },
      },
    },
  };
  const fbToValidProjectDefault = resolveExecutionProfile(validDefaultProject, {
    executionProfile: 'auto',
    inheritExecution: deletedInherited,
    fallbackToDefault: true,
    env: siteEnv,
  });
  assert.equal(fbToValidProjectDefault.profile, 'codex');
  assert.equal(fbToValidProjectDefault.profileFallback, true);

  // Explicit dsh still wins cleanly; isolated sandbox parent still cannot escape.
  const explicitLocal = resolveExecutionProfile(dshOnlyProject, {
    executionProfile: 'dsh',
    inheritExecution: deletedInherited,
    env: siteEnv,
  });
  assert.equal(explicitLocal.profile, 'dsh');
  assert.equal(explicitLocal.sandboxProfile, undefined);
  assert.throws(
    () => resolveExecutionProfile(dshOnlyProject, {
      executionProfile: 'auto',
      inheritExecution: { profile: 'sandbox-pclab19', driver: 'dsh', sandboxProfile: 'pclab19' },
      fallbackToDefault: true,
      env: siteEnv,
    }),
    /unknown execution profile|sandbox/,
  );
});

// ============================================================================
// 7. Batch 2c review regressions (chief lock-queue expiry + atomic config.lock
//    linked-worktree migration across sibling & pre-enabled/pre-disabled states)
// ============================================================================

test('7a. chief decision returned before deadlineAt that waits past deadlineAt on project lock settles once as unreviewed with lock-time resolvedAt', async () => {
  const chiefEntered = deferred();
  const chiefGate = deferred();
  const lockAcquired = deferred();
  const releaseLock = deferred();
  const chiefQueuedOnLock = deferred();
  const realNow = Date.now;
  let fakeNow = realNow();
  Date.now = () => fakeNow;
  try {
    const f = await createOrchestratorFixture({
      projectId: 'chief-lock-expire-p',
      nodes: [
        { id: 'parent', title: 'parent', prompt: 'parent work', status: 'completed', confidence: 0.4, git: { headCommit: 'h1' }, report: { summary: 'parent done', confidence: 0.4 }, timestamps: { createdAt: 1, completedAt: 2 } },
      ],
      startActivationImpl: async (spec) => {
        const preset = spec.request.agentPreset;
        if (preset === 'lab-branch') {
          return {
            result: Promise.resolve({
              stopReason: 'completed',
              structured: { branchId: 'parent', health: 'watch', verified: [], ruledOut: [], candidates: [{ nodeId: 'parent', kind: 'optimization', title: 'opt' }], escalate: true, reasonCodes: ['low_confidence'], evidence: [{ nodeId: 'parent', field: 'report.summary', quote: 'parent done' }] },
            }),
            dispose: async () => {},
          };
        }
        if (preset === 'lab-lead') {
          return {
            result: Promise.resolve({
              stopReason: 'completed',
              structured: { analysis: 'lead', needUserDecision: false, proposals: [{ parentId: 'parent', title: 'child-queued', prompt: 'run queued optimization cleanly', rationale: 'r', timeboxMinutes: 10 }] },
            }),
            dispose: async () => {},
          };
        }
        if (preset === 'lab-chief') {
          chiefEntered.resolve();
          await chiefGate.promise;
          const created = f.store.listNodes('chief-lock-expire-p').find((n) => n.createdBy === 'lab-lead');
          return {
            result: Promise.resolve({
              stopReason: 'completed',
              structured: { decision: 'keep', reasonCode: 'low_confidence', verifiedEvidence: [{ nodeId: created.id, field: 'title', quote: created.title }], evidenceChain: [{ nodeId: created.id, field: 'title', quote: created.title }] },
            }),
            dispose: async () => {},
          };
        }
        return { result: Promise.resolve({ stopReason: 'completed', structured: { analysis: 'ok', proposals: [] } }), dispose: async () => {} };
      },
    });

    // Spy on store.withProjectLock so runRole's saveRun('chief/finished')
    // completes at fakeNow = deadlineAt - 1, then immediately queues an
    // external lock holder before applyChiefActivation invokes withProjectLock.
    // This guarantees applyChiefActivation is already called and queued on the
    // project lock strictly BEFORE deadlineAt (deterministic, no setTimeout).
    let armedForChief = false;
    let sawChiefRunFinishedLock = false;
    let lockHolder = null;
    let expectedPreDeadlineNow = null;
    const origWithProjectLock = f.store.withProjectLock.bind(f.store);
    f.store.withProjectLock = (pid, fn) => {
      if (armedForChief && pid === 'chief-lock-expire-p') {
        if (!sawChiefRunFinishedLock) {
          sawChiefRunFinishedLock = true;
          const runFinishPromise = origWithProjectLock(pid, fn);
          lockHolder = origWithProjectLock(pid, async () => {
            lockAcquired.resolve();
            await releaseLock.promise;
          });
          return runFinishPromise;
        }
        armedForChief = false;
        assert.equal(Date.now(), expectedPreDeadlineNow, 'applyChiefActivation must enter lock queue strictly before deadlineAt');
        const chiefRunPersisted = f.store.listRuns('chief-lock-expire-p').find((r) => r.role === 'chief');
        assert.equal(chiefRunPersisted?.status, 'completed', 'chief/finished run must be persisted before applyChiefActivation queues');
        const queuedPromise = origWithProjectLock(pid, fn);
        chiefQueuedOnLock.resolve();
        return queuedPromise;
      }
      return origWithProjectLock(pid, fn);
    };

    const stepPromise = f.orchestrator.step('chief-lock-expire-p', 'lock-queue-expire');
    await chiefEntered.promise;
    const created = f.store.listNodes('chief-lock-expire-p').find((n) => n.createdBy === 'lab-lead');
    const deadlineAt = created.pendingHighReview.deadlineAt;
    assert.ok(deadlineAt > 0);

    // Chief returns `keep` strictly BEFORE deadlineAt (deadlineAt - 1 ms);
    // saveRun('chief/finished') commits, external lockHolder acquires the lock,
    // and applyChiefActivation enters the project lock queue at deadlineAt - 1.
    expectedPreDeadlineNow = deadlineAt - 1;
    fakeNow = expectedPreDeadlineNow;
    armedForChief = true;
    chiefGate.resolve();
    await lockAcquired.promise;
    await chiefQueuedOnLock.promise;

    // Advance clock past deadlineAt (+10s) ONLY AFTER applyChiefActivation is
    // deterministically queued on the project lock, then release the lock.
    const lockGrantTime = deadlineAt + 10_000;
    fakeNow = lockGrantTime;
    releaseLock.resolve();
    await lockHolder;
    await stepPromise;

    const after = f.store.getNode('chief-lock-expire-p', created.id);
    assert.equal(after.pendingHighReview, null);
    assert.equal(after.highReview?.status, 'unreviewed', 'queued chief keep past deadlineAt must settle as unreviewed');
    assert.equal(after.highReview?.reasonCode, 'window_timeout');
    assert.equal(after.highReview?.resolvedAt, lockGrantTime, 'resolvedAt must use the post-lock arbitration timestamp, not pre-lock call time');
    assert.equal(after.ratifiedBy, null);

    const events = f.store.listEvents('chief-lock-expire-p', 0).filter((e) => e.nodeId === created.id);
    const timeoutEvents = events.filter((e) => e.type === 'node/high_review_unreviewed');
    const resolvedEvents = events.filter((e) => e.type === 'node/high_review_resolved');
    assert.equal(timeoutEvents.length, 1, 'must emit exactly one timeout/unreviewed event');
    assert.equal(timeoutEvents[0].data?.resolvedAt, lockGrantTime);
    assert.equal(resolvedEvents.length, 0, 'must emit zero chief high_review_resolved events');
  } finally {
    Date.now = realNow;
  }
});

test('7b. linked worktree atomic config.lock migration keeps main, target, and sibling valid on mid-migration failure and retry across disabled/enabled baselines and foreign locks', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'metainfer-b2c-wt-'));
  const baseGit = createGitEngine({ subprocess: realGitSubprocess() });
  const verifyWorktreeHealthy = (dir, expectedTop) => {
    assert.equal(gitSync(dir, ['rev-parse', '--show-toplevel']).trim(), expectedTop, `toplevel mismatch for ${dir}`);
    assert.equal(gitSync(dir, ['rev-parse', '--is-bare-repository']).trim(), 'false', `must not be bare for ${dir}`);
    assert.equal(gitSync(dir, ['status', '--porcelain']).trim(), '', `git status must succeed cleanly for ${dir}`);
  };
  const assertNoTransientLockOrStage = (commonDir) => {
    assert.equal(existsSync(path.join(commonDir, 'config.lock')), false, 'must not leak config.lock');
    assert.equal(existsSync(path.join(commonDir, 'config.worktree.lock')), false, 'must not leak config.worktree.lock');
    const leftovers = readdirSync(commonDir).filter(
      (name) => name.startsWith('config.metainfer-stage-') || name.startsWith('config.worktree.metainfer-stage-'),
    );
    assert.deepEqual(leftovers, [], 'must not leak staging files');
  };

  try {
    // --- Case 1: extensions initially OFF; sibling wt2 has config.worktree; common has core.worktree=actualMain; unset core.worktree fails once ---
    {
      const repo = path.join(tmp, 'r1');
      const actualMain = path.join(tmp, 'r1-actual-main');
      const wt1 = path.join(tmp, 'r1-wt1');
      const wt2 = path.join(tmp, 'r1-wt2');
      const sibAttrs = path.join(tmp, 'r1-sib.attrs');
      mkdirSync(actualMain, { recursive: true });
      writeFileSync(sibAttrs, 'sib.tag custom=sib1\n', 'utf8');
      execFileSync('git', ['init', '-b', 'main', repo]);
      gitSync(repo, ['config', 'user.email', 'test@example.com']);
      gitSync(repo, ['config', 'user.name', 'Test User']);
      writeFileSync(path.join(repo, 'NOTES.md'), 'base\n', 'utf8');
      gitSync(repo, ['add', '.']);
      gitSync(repo, ['commit', '-m', 'init']);
      gitSync(repo, ['worktree', 'add', '-b', 'b1', wt1]);
      gitSync(repo, ['worktree', 'add', '-b', 'b2', wt2]);
      const commonDir = path.join(repo, '.git');
      execFileSync('git', ['config', '--file', path.join(commonDir, 'config'), 'core.worktree', actualMain]);
      const wt2GitDir = path.resolve(wt2, gitSync(wt2, ['rev-parse', '--git-dir']).trim());
      execFileSync('git', ['config', '--file', path.join(wt2GitDir, 'config.worktree'), 'user.name', 'SiblingOne']);
      execFileSync('git', ['config', '--file', path.join(wt2GitDir, 'config.worktree'), 'core.attributesfile', sibAttrs]);

      let failUnsetOnce = true;
      const faultGit = {
        ...baseGit,
        async runGit(args, opts) {
          if (failUnsetOnce && args.includes('--unset-all') && args.includes('core.worktree')) {
            failUnsetOnce = false;
            return { code: 1, stdout: '', stderr: 'injected unset failure', timedOut: false, truncated: false };
          }
          return baseGit.runGit(args, opts);
        },
      };
      await ensureUnionMergeAttributes(faultGit, wt1);

      // Immediately after failure: main, wt1, wt2 ALL remain healthy with exact baseline state!
      assertNoTransientLockOrStage(commonDir);
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim(), actualMain);
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'rev-parse', '--is-bare-repository'], { encoding: 'utf8' }).trim(), 'false');
      verifyWorktreeHealthy(wt1, wt1);
      verifyWorktreeHealthy(wt2, wt2);

      // Retry without fault succeeds; sibling config.worktree now takes effect cleanly!
      await ensureUnionMergeAttributes(baseGit, wt1);
      assertNoTransientLockOrStage(commonDir);
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim(), actualMain);
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'rev-parse', '--is-bare-repository'], { encoding: 'utf8' }).trim(), 'false');
      verifyWorktreeHealthy(wt1, wt1);
      verifyWorktreeHealthy(wt2, wt2);
      assert.match(gitSync(wt1, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: union$/);
      assert.match(gitSync(wt2, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: unspecified$/);
      assert.equal(gitSync(wt2, ['config', '--get', 'user.name']).trim(), 'SiblingOne');
      assert.match(gitSync(wt2, ['check-attr', 'custom', '--', 'sib.tag']).trim(), /sib\.tag: custom: sib1$/);
    }

    // --- Case 2: extensions initially OFF; sibling wt2 has config.worktree; common has BOTH core.worktree + core.bare=true; 2nd key unset fails once ---
    {
      const repo = path.join(tmp, 'r2');
      const actualMain = path.join(tmp, 'r2-actual-main');
      const wt1 = path.join(tmp, 'r2-wt1');
      const wt2 = path.join(tmp, 'r2-wt2');
      mkdirSync(actualMain, { recursive: true });
      execFileSync('git', ['init', '-b', 'main', repo]);
      gitSync(repo, ['config', 'user.email', 'test@example.com']);
      gitSync(repo, ['config', 'user.name', 'Test User']);
      writeFileSync(path.join(repo, 'NOTES.md'), 'base\n', 'utf8');
      gitSync(repo, ['add', '.']);
      gitSync(repo, ['commit', '-m', 'init']);
      gitSync(repo, ['worktree', 'add', '-b', 'b1', wt1]);
      gitSync(repo, ['worktree', 'add', '-b', 'b2', wt2]);
      const commonDir = path.join(repo, '.git');
      execFileSync('git', ['config', '--file', path.join(commonDir, 'config'), 'core.worktree', actualMain]);
      execFileSync('git', ['config', '--file', path.join(commonDir, 'config'), 'core.bare', 'true']);
      const wt2GitDir = path.resolve(wt2, gitSync(wt2, ['rev-parse', '--git-dir']).trim());
      execFileSync('git', ['config', '--file', path.join(wt2GitDir, 'config.worktree'), 'user.name', 'SiblingTwo']);

      let unsetFirstOk = false;
      let failSecondOnce = true;
      const faultGit = {
        ...baseGit,
        async runGit(args, opts) {
          if (args.includes('--unset-all') && args.includes('core.worktree')) {
            const res = await baseGit.runGit(args, opts);
            if (res.code === 0) unsetFirstOk = true;
            return res;
          }
          if (failSecondOnce && args.includes('--unset-all') && args.includes('core.bare')) {
            failSecondOnce = false;
            return { code: 1, stdout: '', stderr: 'injected second unset failure', timedOut: false, truncated: false };
          }
          return baseGit.runGit(args, opts);
        },
      };
      await ensureUnionMergeAttributes(faultGit, wt1);
      assert.equal(unsetFirstOk, true);
      assertNoTransientLockOrStage(commonDir);

      // Immediately after failure: wt1 and wt2 MUST NOT become bare / exit 128!
      verifyWorktreeHealthy(wt1, wt1);
      verifyWorktreeHealthy(wt2, wt2);

      // Retry succeeds atomically; both worktrees remain non-bare, wt1 gets union, wt2 keeps SiblingTwo & unspecified!
      await ensureUnionMergeAttributes(baseGit, wt1);
      assertNoTransientLockOrStage(commonDir);
      verifyWorktreeHealthy(wt1, wt1);
      verifyWorktreeHealthy(wt2, wt2);
      assert.match(gitSync(wt1, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: union$/);
      assert.match(gitSync(wt2, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: unspecified$/);
      assert.equal(gitSync(wt2, ['config', '--get', 'user.name']).trim(), 'SiblingTwo');
      assert.equal(execFileSync('git', ['config', '--file', path.join(commonDir, 'config.worktree'), '--get', 'core.worktree'], { encoding: 'utf8' }).trim(), actualMain);
      assert.equal(execFileSync('git', ['config', '--file', path.join(commonDir, 'config.worktree'), '--bool', '--get', 'core.bare'], { encoding: 'utf8' }).trim(), 'true');
    }

    // --- Case 3: extensions ALREADY enabled BEFORE call (sibling wt2 active) + residual core.worktree left in common config -> fails once, then retry repairs it ---
    {
      const repo = path.join(tmp, 'r3');
      const actualMain = path.join(tmp, 'r3-actual-main');
      const wt1 = path.join(tmp, 'r3-wt1');
      const wt2 = path.join(tmp, 'r3-wt2');
      const sibAttrs = path.join(tmp, 'r3-sib.attrs');
      mkdirSync(actualMain, { recursive: true });
      writeFileSync(sibAttrs, 'sib.tag custom=sib3\n', 'utf8');
      execFileSync('git', ['init', '-b', 'main', repo]);
      gitSync(repo, ['config', 'user.email', 'test@example.com']);
      gitSync(repo, ['config', 'user.name', 'Test User']);
      writeFileSync(path.join(repo, 'NOTES.md'), 'base\n', 'utf8');
      gitSync(repo, ['add', '.']);
      gitSync(repo, ['commit', '-m', 'init']);
      gitSync(repo, ['worktree', 'add', '-b', 'b1', wt1]);
      gitSync(repo, ['worktree', 'add', '-b', 'b2', wt2]);
      const commonDir = path.join(repo, '.git');
      execFileSync('git', ['config', '--file', path.join(commonDir, 'config'), 'extensions.worktreeConfig', 'true']);
      const wt2GitDir = path.resolve(wt2, gitSync(wt2, ['rev-parse', '--git-dir']).trim());
      execFileSync('git', ['config', '--file', path.join(wt2GitDir, 'config.worktree'), 'user.name', 'SiblingActive']);
      execFileSync('git', ['config', '--file', path.join(wt2GitDir, 'config.worktree'), 'core.attributesfile', sibAttrs]);
      // Simulate residual main-only key still present in common config despite worktreeConfig=true.
      execFileSync('git', ['config', '--file', path.join(commonDir, 'config'), 'core.worktree', actualMain]);

      let failOnce = true;
      const faultGit = {
        ...baseGit,
        async runGit(args, opts) {
          if (failOnce && args.includes('--unset-all') && args.includes('core.worktree')) {
            failOnce = false;
            return { code: 1, stdout: '', stderr: 'injected residual unset failure', timedOut: false, truncated: false };
          }
          return baseGit.runGit(args, opts);
        },
      };
      await ensureUnionMergeAttributes(faultGit, wt1);
      assertNoTransientLockOrStage(commonDir);
      // Sibling's already-active config MUST remain intact even during failure!
      assert.equal(execFileSync('git', ['config', '--file', path.join(commonDir, 'config'), '--bool', '--get', 'extensions.worktreeConfig'], { encoding: 'utf8' }).trim(), 'true');
      assert.equal(gitSync(wt2, ['config', '--get', 'user.name']).trim(), 'SiblingActive');
      assert.match(gitSync(wt2, ['check-attr', 'custom', '--', 'sib.tag']).trim(), /sib\.tag: custom: sib3$/);

      // Retry MUST NOT skip migration — repairs residual core.worktree and activates wt1 union!
      await ensureUnionMergeAttributes(baseGit, wt1);
      assertNoTransientLockOrStage(commonDir);
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim(), actualMain);
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'rev-parse', '--is-bare-repository'], { encoding: 'utf8' }).trim(), 'false');
      verifyWorktreeHealthy(wt1, wt1);
      verifyWorktreeHealthy(wt2, wt2);
      assert.match(gitSync(wt1, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: union$/);
      assert.match(gitSync(wt2, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: unspecified$/);
      assert.equal(gitSync(wt2, ['config', '--get', 'user.name']).trim(), 'SiblingActive');
      assert.match(gitSync(wt2, ['check-attr', 'custom', '--', 'sib.tag']).trim(), /sib\.tag: custom: sib3$/);
    }

    // --- Case 4: foreign config.lock is never unlinked; concurrent external common config write before lock acquisition is preserved ---
    {
      const repo = path.join(tmp, 'r4');
      const wt1 = path.join(tmp, 'r4-wt1');
      execFileSync('git', ['init', '-b', 'main', repo]);
      gitSync(repo, ['config', 'user.email', 'test@example.com']);
      gitSync(repo, ['config', 'user.name', 'Test User']);
      writeFileSync(path.join(repo, 'NOTES.md'), 'base\n', 'utf8');
      gitSync(repo, ['add', '.']);
      gitSync(repo, ['commit', '-m', 'init']);
      gitSync(repo, ['worktree', 'add', '-b', 'b1', wt1]);
      const commonDir = path.join(repo, '.git');
      const lockPath = path.join(commonDir, 'config.lock');
      writeFileSync(lockPath, 'foreign-lock', 'utf8');

      await ensureUnionMergeAttributes(baseGit, wt1);
      assert.equal(existsSync(lockPath), true, 'must never delete a foreign config.lock');
      assert.equal(readFileSync(lockPath, 'utf8'), 'foreign-lock');

      // Release foreign lock and add an external config setting concurrently before retry.
      unlinkSync(lockPath);
      execFileSync('git', ['config', '--file', path.join(commonDir, 'config'), 'custom.external', 'preserve-me']);
      await ensureUnionMergeAttributes(baseGit, wt1);
      assertNoTransientLockOrStage(commonDir);
      assert.equal(execFileSync('git', ['config', '--file', path.join(commonDir, 'config'), '--get', 'custom.external'], { encoding: 'utf8' }).trim(), 'preserve-me');
      assert.match(gitSync(wt1, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: union$/);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('7c. Batch 2d linked-worktree migration: inactive main baseline alignment, dual-lock protection, inter-rename interrupt recovery, and deferred/recomputed attributes', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'metainfer-b2d-wt-'));
  const baseGit = createGitEngine({ subprocess: realGitSubprocess() });
  const verifyWorktreeHealthy = (dir, expectedTop) => {
    assert.equal(gitSync(dir, ['rev-parse', '--show-toplevel']).trim(), expectedTop, `toplevel mismatch for ${dir}`);
    assert.equal(gitSync(dir, ['rev-parse', '--is-bare-repository']).trim(), 'false', `must not be bare for ${dir}`);
    assert.equal(gitSync(dir, ['status', '--porcelain']).trim(), '', `git status must succeed cleanly for ${dir}`);
  };
  const assertNoTransientLockOrStage = (commonDir) => {
    assert.equal(existsSync(path.join(commonDir, 'config.lock')), false, 'must not leak config.lock');
    assert.equal(existsSync(path.join(commonDir, 'config.worktree.lock')), false, 'must not leak config.worktree.lock');
    const leftovers = readdirSync(commonDir).filter(
      (name) => name.startsWith('config.metainfer-stage-') || name.startsWith('config.worktree.metainfer-stage-'),
    );
    assert.deepEqual(leftovers, [], 'must not leak staging files');
  };
  const initRepoWithTwoWorktrees = (name) => {
    const repo = path.join(tmp, name);
    const wt1 = path.join(tmp, `${name}-wt1`);
    const wt2 = path.join(tmp, `${name}-wt2`);
    execFileSync('git', ['init', '-b', 'main', repo]);
    gitSync(repo, ['config', 'user.email', 'test@example.com']);
    gitSync(repo, ['config', 'user.name', 'Test User']);
    writeFileSync(path.join(repo, 'NOTES.md'), 'base\n', 'utf8');
    writeFileSync(path.join(repo, 'sample.dat'), 'data\n', 'utf8');
    writeFileSync(path.join(repo, 'foo.tag'), 'tag\n', 'utf8');
    gitSync(repo, ['add', '.']);
    gitSync(repo, ['commit', '-m', 'init']);
    gitSync(repo, ['worktree', 'add', '-b', 'b1', wt1]);
    gitSync(repo, ['worktree', 'add', '-b', 'b2', wt2]);
    const commonDir = path.join(repo, '.git');
    const wt1GitDir = path.resolve(wt1, gitSync(wt1, ['rev-parse', '--git-dir']).trim());
    const wt2GitDir = path.resolve(wt2, gitSync(wt2, ['rev-parse', '--git-dir']).trim());
    return { repo, wt1, wt2, commonDir, wt1GitDir, wt2GitDir };
  };

  try {
    // --- Case 1a: extensions OFF; common core.worktree=activeMain; main config.worktree has stale conflicting old-main + core.bare=true + unrelated custom.keep=yes ---
    {
      const { wt1, wt2, commonDir, wt2GitDir } = initRepoWithTwoWorktrees('c1a');
      const activeMain = path.join(tmp, 'c1a-active-main');
      const oldMain = path.join(tmp, 'c1a-old-main');
      mkdirSync(activeMain, { recursive: true });
      mkdirSync(oldMain, { recursive: true });
      execFileSync('git', ['config', '--file', path.join(commonDir, 'config'), 'core.worktree', activeMain]);
      execFileSync('git', ['config', '--file', path.join(commonDir, 'config.worktree'), 'core.worktree', oldMain]);
      execFileSync('git', ['config', '--file', path.join(commonDir, 'config.worktree'), 'core.bare', 'true']);
      execFileSync('git', ['config', '--file', path.join(commonDir, 'config.worktree'), 'custom.keep', 'yes']);
      execFileSync('git', ['config', '--file', path.join(wt2GitDir, 'config.worktree'), 'user.name', 'SiblingC1A']);

      // Baseline before call: main points to activeMain and is non-bare.
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim(), activeMain);
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'rev-parse', '--is-bare-repository'], { encoding: 'utf8' }).trim(), 'false');

      await ensureUnionMergeAttributes(baseGit, wt1);
      assertNoTransientLockOrStage(commonDir);

      // Main MUST stay at activeMain (NOT switched to stale old-main or bare), keep custom.keep=yes!
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim(), activeMain);
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'rev-parse', '--is-bare-repository'], { encoding: 'utf8' }).trim(), 'false');
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'config', '--get', 'custom.keep'], { encoding: 'utf8' }).trim(), 'yes');
      verifyWorktreeHealthy(wt1, wt1);
      verifyWorktreeHealthy(wt2, wt2);
      assert.match(gitSync(wt1, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: union$/);
      assert.match(gitSync(wt2, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: unspecified$/);
      assert.equal(gitSync(wt2, ['config', '--get', 'user.name']).trim(), 'SiblingC1A');
    }

    // --- Case 1b: extensions OFF; common has NO core.worktree; main config.worktree has stale inactive core.worktree=oldMain + custom.keep=yes ---
    {
      const { repo, wt1, wt2, commonDir } = initRepoWithTwoWorktrees('c1b');
      const oldMain = path.join(tmp, 'c1b-old-main');
      mkdirSync(oldMain, { recursive: true });
      execFileSync('git', ['config', '--file', path.join(commonDir, 'config.worktree'), 'core.worktree', oldMain]);
      execFileSync('git', ['config', '--file', path.join(commonDir, 'config.worktree'), 'custom.keep', 'yes']);

      await ensureUnionMergeAttributes(baseGit, wt1);
      assertNoTransientLockOrStage(commonDir);
      verifyWorktreeHealthy(repo, repo);
      assert.equal(gitSync(repo, ['config', '--get', 'custom.keep']).trim(), 'yes');
      verifyWorktreeHealthy(wt1, wt1);
      verifyWorktreeHealthy(wt2, wt2);
      assert.match(gitSync(wt1, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: union$/);
      assert.match(gitSync(wt2, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: unspecified$/);
    }

    // --- Case 1c: extensions ALREADY ON; main config.worktree has active core.worktree=activeMain; common has stale residual core.worktree=staleCommon ---
    {
      const { wt1, wt2, commonDir } = initRepoWithTwoWorktrees('c1c');
      const activeMain = path.join(tmp, 'c1c-active-main');
      const staleCommon = path.join(tmp, 'c1c-stale-common');
      mkdirSync(activeMain, { recursive: true });
      mkdirSync(staleCommon, { recursive: true });
      execFileSync('git', ['config', '--file', path.join(commonDir, 'config'), 'extensions.worktreeConfig', 'true']);
      execFileSync('git', ['config', '--file', path.join(commonDir, 'config.worktree'), 'core.worktree', activeMain]);
      execFileSync('git', ['config', '--file', path.join(commonDir, 'config.worktree'), 'custom.keep', 'active-main-val']);
      execFileSync('git', ['config', '--file', path.join(commonDir, 'config'), 'core.worktree', staleCommon]);

      await ensureUnionMergeAttributes(baseGit, wt1);
      assertNoTransientLockOrStage(commonDir);
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim(), activeMain);
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'config', '--get', 'custom.keep'], { encoding: 'utf8' }).trim(), 'active-main-val');
      verifyWorktreeHealthy(wt1, wt1);
      verifyWorktreeHealthy(wt2, wt2);
      assert.match(gitSync(wt1, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: union$/);
    }

    // --- Case 2: Dual-lock (`config.worktree.lock`) blocks concurrent external git config writes while staging; staged common failure modifies 0 bytes of real files; foreign `config.worktree.lock` is never unlinked ---
    {
      const { wt1, wt2, commonDir, wt1GitDir } = initRepoWithTwoWorktrees('c2');
      const activeMain = path.join(tmp, 'c2-active-main');
      mkdirSync(activeMain, { recursive: true });
      const commonCfg = path.join(commonDir, 'config');
      const mainWtCfg = path.join(commonDir, 'config.worktree');
      execFileSync('git', ['config', '--file', commonCfg, 'core.worktree', activeMain]);
      execFileSync('git', ['config', '--file', mainWtCfg, 'custom.operator', 'ext-value']);

      const commonBefore = readFileSync(commonCfg, 'utf8');
      const mainBefore = readFileSync(mainWtCfg, 'utf8');
      let concurrentWriteBlocked = false;
      let failCommonStageOnce = true;

      const faultGit = {
        ...baseGit,
        async runGit(args, opts) {
          if (failCommonStageOnce && args.includes('--unset-all') && args.includes('core.worktree')
            && args.some((arg) => String(arg).includes('config.metainfer-stage-'))) {
            // While staging common config, BOTH config.lock and config.worktree.lock MUST be held!
            assert.equal(existsSync(path.join(commonDir, 'config.lock')), true, 'config.lock must be held during staging');
            assert.equal(existsSync(path.join(commonDir, 'config.worktree.lock')), true, 'config.worktree.lock must be held during staging');
            try {
              execFileSync('git', ['config', '--file', mainWtCfg, 'custom.race', 'should-fail'], { stdio: 'pipe' });
            } catch {
              concurrentWriteBlocked = true;
            }
            failCommonStageOnce = false;
            return { code: 1, stdout: '', stderr: 'injected staged common failure', timedOut: false, truncated: false };
          }
          return baseGit.runGit(args, opts);
        },
      };

      await ensureUnionMergeAttributes(faultGit, wt1);
      assert.equal(concurrentWriteBlocked, true, 'external git config on main config.worktree must fail while config.worktree.lock is held');
      assertNoTransientLockOrStage(commonDir);
      // ZERO bytes changed on either real file, and operator's value is 100% preserved!
      assert.equal(readFileSync(commonCfg, 'utf8'), commonBefore);
      assert.equal(readFileSync(mainWtCfg, 'utf8'), mainBefore);
      assert.equal(existsSync(path.join(wt1GitDir, 'info', 'attributes')), false, 'must not create info/attributes before migration succeeds');

      // Foreign config.worktree.lock must NEVER be deleted, and our config.lock must be released cleanly.
      const foreignMainLock = path.join(commonDir, 'config.worktree.lock');
      writeFileSync(foreignMainLock, 'foreign-main-lock', 'utf8');
      await ensureUnionMergeAttributes(baseGit, wt1);
      assert.equal(existsSync(foreignMainLock), true, 'must never delete foreign config.worktree.lock');
      assert.equal(readFileSync(foreignMainLock, 'utf8'), 'foreign-main-lock');
      assert.equal(existsSync(path.join(commonDir, 'config.lock')), false, 'must release our config.lock when main lock times out');
      assert.equal(readFileSync(commonCfg, 'utf8'), commonBefore);
      assert.equal(readFileSync(mainWtCfg, 'utf8'), mainBefore);

      // Remove foreign lock -> retry succeeds cleanly preserving custom.operator!
      unlinkSync(foreignMainLock);
      await ensureUnionMergeAttributes(baseGit, wt1);
      assertNoTransientLockOrStage(commonDir);
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim(), activeMain);
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'config', '--get', 'custom.operator'], { encoding: 'utf8' }).trim(), 'ext-value');
      verifyWorktreeHealthy(wt1, wt1);
      verifyWorktreeHealthy(wt2, wt2);
      assert.match(gitSync(wt1, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: union$/);
    }

    // --- Case 3a: Inter-rename interrupt window (extensions OFF): Rename 1 (config.worktree) succeeds, Rename 2 (config) fails -> verify all 3 trees, external edits after fail, and retry ---
    {
      const { wt1, wt2, commonDir, wt1GitDir, wt2GitDir } = initRepoWithTwoWorktrees('c3a');
      const activeMain = path.join(tmp, 'c3a-active-main');
      const oldMain = path.join(tmp, 'c3a-old-main');
      mkdirSync(activeMain, { recursive: true });
      mkdirSync(oldMain, { recursive: true });
      const commonCfg = path.join(commonDir, 'config');
      const mainWtCfg = path.join(commonDir, 'config.worktree');
      execFileSync('git', ['config', '--file', commonCfg, 'core.worktree', activeMain]);
      execFileSync('git', ['--git-dir', commonDir, 'checkout', '--', '.']);
      execFileSync('git', ['config', '--file', mainWtCfg, 'core.worktree', oldMain]);
      execFileSync('git', ['config', '--file', mainWtCfg, 'custom.before', 'keep-before']);
      execFileSync('git', ['config', '--file', path.join(wt2GitDir, 'config.worktree'), 'user.name', 'SiblingSplit']);

      let mainRenamed = false;
      let commonRenameFailed = false;
      await ensureUnionMergeAttributes(baseGit, wt1, undefined, {
        async renameFile(src, dst) {
          if (dst === mainWtCfg) {
            await fsRename(src, dst);
            mainRenamed = true;
            return;
          }
          if (dst === commonCfg) {
            commonRenameFailed = true;
            const err = new Error('injected EIO on second rename');
            err.code = 'EIO';
            throw err;
          }
          return fsRename(src, dst);
        },
      });
      assert.equal(mainRenamed, true, 'first rename (config.worktree) must have succeeded');
      assert.equal(commonRenameFailed, true, 'second rename (config) must have been interrupted');
      assertNoTransientLockOrStage(commonDir);
      assert.equal(existsSync(path.join(wt1GitDir, 'info', 'attributes')), false, 'info/attributes must remain untouched when second rename fails');

      // Immediately after split-rename interrupt: all 3 worktrees stay healthy with pre-op active semantics!
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim(), activeMain);
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'rev-parse', '--is-bare-repository'], { encoding: 'utf8' }).trim(), 'false');
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'status', '--porcelain'], { encoding: 'utf8' }).trim(), '');
      verifyWorktreeHealthy(wt1, wt1);
      verifyWorktreeHealthy(wt2, wt2);
      assert.match(gitSync(wt1, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: unspecified$/);
      assert.equal(gitSync(wt2, ['config', '--get', 'user.name']).trim(), 'Test User', 'extensions.worktreeConfig still OFF -> wt2 keeps pre-op active user.name');
      assert.equal(execFileSync('git', ['config', '--file', mainWtCfg, '--get', 'custom.before'], { encoding: 'utf8' }).trim(), 'keep-before');
      assert.equal(execFileSync('git', ['config', '--file', mainWtCfg, '--get', 'core.worktree'], { encoding: 'utf8' }).trim(), activeMain);

      // External operator writes to BOTH config.worktree and common config before retry.
      execFileSync('git', ['config', '--file', mainWtCfg, 'custom.afterFail', 'keep-after-fail']);
      execFileSync('git', ['config', '--file', commonCfg, 'custom.commonAfterFail', 'keep-common-after-fail']);

      // Retry completes migration without clobbering any persisted external edits!
      await ensureUnionMergeAttributes(baseGit, wt1);
      assertNoTransientLockOrStage(commonDir);
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim(), activeMain);
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'rev-parse', '--is-bare-repository'], { encoding: 'utf8' }).trim(), 'false');
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'status', '--porcelain'], { encoding: 'utf8' }).trim(), '');
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'config', '--get', 'custom.before'], { encoding: 'utf8' }).trim(), 'keep-before');
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'config', '--get', 'custom.afterFail'], { encoding: 'utf8' }).trim(), 'keep-after-fail');
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'config', '--get', 'custom.commonAfterFail'], { encoding: 'utf8' }).trim(), 'keep-common-after-fail');
      verifyWorktreeHealthy(wt1, wt1);
      verifyWorktreeHealthy(wt2, wt2);
      assert.match(gitSync(wt1, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: union$/);
      assert.match(gitSync(wt2, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: unspecified$/);
      assert.equal(gitSync(wt2, ['config', '--get', 'user.name']).trim(), 'SiblingSplit');
    }

    // --- Case 3b: Inter-rename interrupt window (extensions ALREADY ON + residual core.worktree): Rename 1 succeeds, Rename 2 fails, external updates main core.worktree + custom key before retry ---
    {
      const { wt1, wt2, commonDir, wt2GitDir } = initRepoWithTwoWorktrees('c3b');
      const activeMain = path.join(tmp, 'c3b-active-main');
      const movedMain = path.join(tmp, 'c3b-moved-main');
      mkdirSync(activeMain, { recursive: true });
      mkdirSync(movedMain, { recursive: true });
      const commonCfg = path.join(commonDir, 'config');
      const mainWtCfg = path.join(commonDir, 'config.worktree');
      execFileSync('git', ['config', '--file', commonCfg, 'extensions.worktreeConfig', 'true']);
      execFileSync('git', ['config', '--file', commonCfg, 'core.worktree', activeMain]);
      execFileSync('git', ['config', '--file', mainWtCfg, 'custom.before', 'pre-existing']);
      execFileSync('git', ['config', '--file', path.join(wt2GitDir, 'config.worktree'), 'user.name', 'SiblingEnabled']);

      let mainRenamed = false;
      await ensureUnionMergeAttributes(baseGit, wt1, undefined, {
        async renameFile(src, dst) {
          if (dst === mainWtCfg) {
            await fsRename(src, dst);
            mainRenamed = true;
            return;
          }
          if (dst === commonCfg) {
            const err = new Error('injected EIO on common rename');
            err.code = 'EIO';
            throw err;
          }
          return fsRename(src, dst);
        },
      });
      assert.equal(mainRenamed, true);
      assertNoTransientLockOrStage(commonDir);
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim(), activeMain);
      assert.equal(gitSync(wt2, ['config', '--get', 'user.name']).trim(), 'SiblingEnabled');

      // Before retry, operator moves main's active core.worktree to movedMain and adds custom.afterFail.
      execFileSync('git', ['config', '--file', mainWtCfg, 'core.worktree', movedMain]);
      execFileSync('git', ['config', '--file', mainWtCfg, 'custom.afterFail', 'keep-moved']);

      // Retry removes residual common core.worktree while preserving operator's movedMain + custom keys!
      await ensureUnionMergeAttributes(baseGit, wt1);
      assertNoTransientLockOrStage(commonDir);
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim(), movedMain);
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'config', '--get', 'custom.before'], { encoding: 'utf8' }).trim(), 'pre-existing');
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'config', '--get', 'custom.afterFail'], { encoding: 'utf8' }).trim(), 'keep-moved');
      verifyWorktreeHealthy(wt1, wt1);
      verifyWorktreeHealthy(wt2, wt2);
      assert.match(gitSync(wt1, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: union$/);
      assert.match(gitSync(wt2, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: unspecified$/);
      assert.equal(gitSync(wt2, ['config', '--get', 'user.name']).trim(), 'SiblingEnabled');
    }

    // --- Case 4a: Foreign config.lock blocks Run 1 -> info/attributes not pre-written; editing attributesfile before retry yields updated rules across all 3 trees ---
    {
      const { repo, wt1, wt2, commonDir, wt1GitDir } = initRepoWithTwoWorktrees('c4a');
      const attrsV1 = path.join(tmp, 'c4a-attrs.v1');
      writeFileSync(attrsV1, '*.dat text\n', 'utf8');
      gitSync(repo, ['config', 'core.attributesfile', attrsV1]);
      const lockPath = path.join(commonDir, 'config.lock');
      writeFileSync(lockPath, 'foreign', 'utf8');

      await ensureUnionMergeAttributes(baseGit, wt1);
      assert.equal(existsSync(lockPath), true, 'must preserve foreign config.lock');
      assert.equal(existsSync(path.join(wt1GitDir, 'info', 'attributes')), false, 'must not materialize info/attributes while migration fails');

      // Release foreign lock and edit attributesfile (order-sensitive last-match-wins -> unset).
      unlinkSync(lockPath);
      writeFileSync(attrsV1, '*.dat text\n*.dat -text\n', 'utf8');
      assert.match(gitSync(repo, ['check-attr', 'text', '--', 'sample.dat']).trim(), /sample\.dat: text: unset$/);
      assert.match(gitSync(wt1, ['check-attr', 'text', '--', 'sample.dat']).trim(), /sample\.dat: text: unset$/);
      assert.match(gitSync(wt2, ['check-attr', 'text', '--', 'sample.dat']).trim(), /sample\.dat: text: unset$/);

      await ensureUnionMergeAttributes(baseGit, wt1);
      assertNoTransientLockOrStage(commonDir);
      assert.match(gitSync(repo, ['check-attr', 'text', '--', 'sample.dat']).trim(), /sample\.dat: text: unset$/);
      assert.match(gitSync(wt1, ['check-attr', 'text', '--', 'sample.dat']).trim(), /sample\.dat: text: unset$/);
      assert.match(gitSync(wt2, ['check-attr', 'text', '--', 'sample.dat']).trim(), /sample\.dat: text: unset$/);
      assert.match(gitSync(wt1, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: union$/);
      assert.match(gitSync(repo, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: unspecified$/);
      assert.match(gitSync(wt2, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: unspecified$/);
    }

    // --- Case 4b: Partial bind failure (info/attributes written, `--worktree core.attributesfile` fails once); before retry, core.attributesfile is repointed to attrsV2 with ordered rules -> retry rebuilds fresh from attrsV2 ---
    {
      const { repo, wt1, wt2, commonDir, wt1GitDir } = initRepoWithTwoWorktrees('c4b');
      const attrsV1 = path.join(tmp, 'c4b-attrs.v1');
      const attrsV2 = path.join(tmp, 'c4b-attrs.v2');
      writeFileSync(attrsV1, '*.dat text\n*.tag custom=v1\n', 'utf8');
      writeFileSync(attrsV2, '*.dat -text\n*.dat text\n*.dat -text\n*.tag custom=v2\n', 'utf8');
      gitSync(repo, ['config', 'core.attributesfile', attrsV1]);

      let failBindOnce = true;
      const faultBindGit = {
        ...baseGit,
        async runGit(args, opts) {
          if (failBindOnce && args.includes('--worktree') && args.includes('core.attributesfile') && !args.includes('--get')) {
            failBindOnce = false;
            return { code: 1, stdout: '', stderr: 'injected worktree bind failure', timedOut: false, truncated: false };
          }
          return baseGit.runGit(args, opts);
        },
      };
      await ensureUnionMergeAttributes(faultBindGit, wt1);
      assert.equal(failBindOnce, false);
      assert.equal(existsSync(path.join(wt1GitDir, 'info', 'attributes')), true, 'info/attributes was written before bind failed');

      // Repoint repo core.attributesfile to attrsV2 before retry.
      gitSync(repo, ['config', 'core.attributesfile', attrsV2]);
      await ensureUnionMergeAttributes(baseGit, wt1);
      // Idempotency check on second call after binding succeeded.
      await ensureUnionMergeAttributes(baseGit, wt1);
      assertNoTransientLockOrStage(commonDir);

      // All 3 trees MUST reflect attrsV2's exact order (sample.dat text: unset, foo.tag custom: v2),
      // while ONLY wt1 gets merge: union!
      for (const dir of [repo, wt1, wt2]) {
        assert.match(gitSync(dir, ['check-attr', 'text', '--', 'sample.dat']).trim(), /sample\.dat: text: unset$/);
        assert.match(gitSync(dir, ['check-attr', 'custom', '--', 'foo.tag']).trim(), /foo\.tag: custom: v2$/);
      }
      assert.match(gitSync(wt1, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: union$/);
      assert.match(gitSync(repo, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: unspecified$/);
      assert.match(gitSync(wt2, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: unspecified$/);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('7d. Batch 2e linked-worktree migration: preserves config symlinks + real-target locks, and handles valueless bare / explicit false / invalid bool', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'metainfer-b2e-wt-'));
  const baseGit = createGitEngine({ subprocess: realGitSubprocess() });
  const verifyWorktreeHealthy = (dir, expectedTop) => {
    assert.equal(gitSync(dir, ['rev-parse', '--show-toplevel']).trim(), expectedTop, `toplevel mismatch for ${dir}`);
    assert.equal(gitSync(dir, ['rev-parse', '--is-bare-repository']).trim(), 'false', `must not be bare for ${dir}`);
    assert.equal(gitSync(dir, ['status', '--porcelain']).trim(), '', `git status must succeed cleanly for ${dir}`);
  };
  const initRepo = (name) => {
    const repo = path.join(tmp, name);
    const wt1 = path.join(tmp, `${name}-wt1`);
    const wt2 = path.join(tmp, `${name}-wt2`);
    execFileSync('git', ['init', '-b', 'main', repo]);
    gitSync(repo, ['config', 'user.email', 'test@example.com']);
    gitSync(repo, ['config', 'user.name', 'Test User']);
    writeFileSync(path.join(repo, 'NOTES.md'), 'base\n', 'utf8');
    gitSync(repo, ['add', '.']);
    gitSync(repo, ['commit', '-m', 'init']);
    gitSync(repo, ['worktree', 'add', '-b', 'b1', wt1]);
    gitSync(repo, ['worktree', 'add', '-b', 'b2', wt2]);
    const commonDir = path.join(repo, '.git');
    const wt1GitDir = path.resolve(wt1, gitSync(wt1, ['rev-parse', '--git-dir']).trim());
    return { repo, wt1, wt2, commonDir, wt1GitDir };
  };

  try {
    // --- Case 1a: Relative symlink `.git/config -> ../../shared/rel.config` stays symlink and reflects live updates ---
    {
      const { repo, wt1, wt2, commonDir } = initRepo('sym-rel');
      const sharedDir = path.join(tmp, 'shared-rel');
      mkdirSync(sharedDir, { recursive: true });
      const realCfg = path.join(sharedDir, 'rel.config');
      const commonCfg = path.join(commonDir, 'config');
      writeFileSync(realCfg, readFileSync(commonCfg));
      unlinkSync(commonCfg);
      const relTarget = path.relative(commonDir, realCfg);
      symlinkSync(relTarget, commonCfg);
      assert.equal(lstatSync(commonCfg).isSymbolicLink(), true);

      await ensureUnionMergeAttributes(baseGit, wt1);

      // Symlink MUST remain intact (relative target preserved), NOT replaced by a regular file!
      assert.equal(lstatSync(commonCfg).isSymbolicLink(), true, 'relative .git/config symlink must be preserved');
      assert.equal(readlinkSync(commonCfg), relTarget);
      assert.equal(existsSync(`${realCfg}.lock`), false);
      assert.equal(readdirSync(sharedDir).filter((n) => n.includes('.metainfer-stage-')).length, 0);

      // External updates to the symlink target MUST remain immediately visible to repo, wt1, and wt2!
      execFileSync('git', ['config', '--file', realCfg, 'custom.liveRel', 'visible-after-migration']);
      assert.equal(gitSync(repo, ['config', '--get', 'custom.liveRel']).trim(), 'visible-after-migration');
      assert.equal(gitSync(wt1, ['config', '--get', 'custom.liveRel']).trim(), 'visible-after-migration');
      assert.equal(gitSync(wt2, ['config', '--get', 'custom.liveRel']).trim(), 'visible-after-migration');
      verifyWorktreeHealthy(repo, repo);
      verifyWorktreeHealthy(wt1, wt1);
      verifyWorktreeHealthy(wt2, wt2);
      assert.match(gitSync(wt1, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: union$/);
      assert.match(gitSync(repo, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: unspecified$/);
      assert.match(gitSync(wt2, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: unspecified$/);
    }

    // --- Case 1b: Absolute symlinks for BOTH `.git/config` and `.git/config.worktree` + real-target external Git lock ---
    {
      const { wt1, wt2, commonDir, wt1GitDir } = initRepo('sym-abs');
      const activeMain = path.join(tmp, 'sym-abs-active-main');
      const oldMain = path.join(tmp, 'sym-abs-old-main');
      const extDir = path.join(tmp, 'shared-abs');
      mkdirSync(activeMain, { recursive: true });
      mkdirSync(oldMain, { recursive: true });
      mkdirSync(extDir, { recursive: true });

      const commonCfg = path.join(commonDir, 'config');
      const mainWtCfg = path.join(commonDir, 'config.worktree');
      const realCommon = path.join(extDir, 'abs.config');
      const realMainWt = path.join(extDir, 'abs.config.worktree');
      execFileSync('git', ['config', '--file', commonCfg, 'core.worktree', activeMain]);
      execFileSync('git', ['--git-dir', commonDir, 'checkout', '--', '.']);
      writeFileSync(realCommon, readFileSync(commonCfg));
      unlinkSync(commonCfg);
      symlinkSync(realCommon, commonCfg);

      execFileSync('git', ['config', '--file', realMainWt, 'core.worktree', oldMain]);
      execFileSync('git', ['config', '--file', realMainWt, 'custom.keepMain', 'main-keep']);
      symlinkSync(realMainWt, mainWtCfg);

      // Foreign Git lock placed on the REAL target `<realCommon>.lock` MUST block migration and never be deleted!
      const foreignRealLock = `${realCommon}.lock`;
      writeFileSync(foreignRealLock, 'foreign-real-target-lock', 'utf8');
      await ensureUnionMergeAttributes(baseGit, wt1);
      assert.equal(existsSync(foreignRealLock), true, 'must never delete foreign lock on real symlink target');
      assert.equal(readFileSync(foreignRealLock, 'utf8'), 'foreign-real-target-lock');
      assert.equal(existsSync(path.join(wt1GitDir, 'info', 'attributes')), false);
      assert.equal(lstatSync(commonCfg).isSymbolicLink(), true);
      assert.equal(lstatSync(mainWtCfg).isSymbolicLink(), true);

      // Remove foreign lock; verify native `git config --local` is blocked while our real-target lock is held during staging.
      unlinkSync(foreignRealLock);
      let nativeLocalBlocked = false;
      const observeLockGit = {
        ...baseGit,
        async runGit(args, opts) {
          if (!nativeLocalBlocked && args.includes('--unset-all') && args.includes('core.worktree')
            && args.some((a) => String(a).includes('.metainfer-stage-'))) {
            assert.equal(existsSync(`${realCommon}.lock`), true, 'real common target lock must be held');
            assert.equal(existsSync(`${realMainWt}.lock`), true, 'real main config.worktree target lock must be held');
            try {
              execFileSync('git', ['--git-dir', commonDir, 'config', '--local', 'custom.race', 'blocked'], { stdio: 'pipe' });
            } catch {
              nativeLocalBlocked = true;
            }
          }
          return baseGit.runGit(args, opts);
        },
      };

      await ensureUnionMergeAttributes(observeLockGit, wt1);
      assert.equal(nativeLocalBlocked, true, 'native git config --local must serialize against our real-target lock');
      assert.equal(lstatSync(commonCfg).isSymbolicLink(), true, 'absolute .git/config symlink must be preserved');
      assert.equal(lstatSync(mainWtCfg).isSymbolicLink(), true, 'absolute .git/config.worktree symlink must be preserved');
      assert.equal(readlinkSync(commonCfg), realCommon);
      assert.equal(readlinkSync(mainWtCfg), realMainWt);
      assert.equal(existsSync(`${realCommon}.lock`), false);
      assert.equal(existsSync(`${realMainWt}.lock`), false);
      assert.equal(readdirSync(extDir).filter((n) => n.includes('.metainfer-stage-')).length, 0);

      // External edits to BOTH real target files remain immediately visible!
      execFileSync('git', ['config', '--file', realCommon, 'custom.liveCommon', 'common-v2']);
      execFileSync('git', ['config', '--file', realMainWt, 'custom.liveMain', 'main-v2']);
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim(), activeMain);
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'rev-parse', '--is-bare-repository'], { encoding: 'utf8' }).trim(), 'false');
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'config', '--get', 'custom.keepMain'], { encoding: 'utf8' }).trim(), 'main-keep');
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'config', '--get', 'custom.liveCommon'], { encoding: 'utf8' }).trim(), 'common-v2');
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'config', '--get', 'custom.liveMain'], { encoding: 'utf8' }).trim(), 'main-v2');
      assert.equal(gitSync(wt1, ['config', '--get', 'custom.liveCommon']).trim(), 'common-v2');
      verifyWorktreeHealthy(wt1, wt1);
      verifyWorktreeHealthy(wt2, wt2);
      assert.match(gitSync(wt1, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: union$/);
      assert.match(gitSync(wt2, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: unspecified$/);
    }

    // --- Case 2a: Valueless boolean shorthand `[core]\n\tbare\n` in common config (extensions initially OFF) ---
    {
      const { wt1, wt2, commonDir } = initRepo('bare-shorthand-common');
      const commonCfg = path.join(commonDir, 'config');
      execFileSync('git', ['config', '--file', commonCfg, '--unset-all', 'core.bare']);
      writeFileSync(commonCfg, `${readFileSync(commonCfg, 'utf8')}\n[core]\n\tbare\n`, 'utf8');
      assert.equal(execFileSync('git', ['config', '--file', commonCfg, '--bool', '--get', 'core.bare'], { encoding: 'utf8' }).trim(), 'true');

      await ensureUnionMergeAttributes(baseGit, wt1);

      assert.equal(execFileSync('git', ['config', '--file', commonCfg, '--bool', '--get', 'extensions.worktreeConfig'], { encoding: 'utf8' }).trim(), 'true');
      const commonBareAfter = await baseGit.runGit(['config', '--file', commonCfg, '--bool', '--get', 'core.bare'], { cwd: wt1 });
      assert.equal(commonBareAfter.code, 1, 'migrated valueless bare must be removed from common config');
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'rev-parse', '--is-bare-repository'], { encoding: 'utf8' }).trim(), 'true', 'main preserves effective bare=true');
      assert.equal(execFileSync('git', ['config', '--file', path.join(commonDir, 'config.worktree'), '--bool', '--get', 'core.bare'], { encoding: 'utf8' }).trim(), 'true');
      verifyWorktreeHealthy(wt1, wt1);
      verifyWorktreeHealthy(wt2, wt2);
      assert.match(gitSync(wt1, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: union$/);
      assert.match(gitSync(wt2, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: unspecified$/);
    }

    // --- Case 2b: Common has `bare = false`, extensions OFF, inactive main config.worktree has valueless `[core]\n\tbare\n` + unrelated key ---
    {
      const { repo, wt1, wt2, commonDir } = initRepo('bare-shorthand-inactive-main');
      const mainWtCfg = path.join(commonDir, 'config.worktree');
      writeFileSync(mainWtCfg, '[core]\n\tbare\n[custom]\n\tkeep = yes\n', 'utf8');

      await ensureUnionMergeAttributes(baseGit, wt1);

      verifyWorktreeHealthy(repo, repo);
      assert.equal(gitSync(repo, ['config', '--get', 'custom.keep']).trim(), 'yes');
      verifyWorktreeHealthy(wt1, wt1);
      verifyWorktreeHealthy(wt2, wt2);
      assert.match(gitSync(wt1, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: union$/);
      assert.match(gitSync(repo, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: unspecified$/);
      assert.match(gitSync(wt2, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: unspecified$/);
    }

    // --- Case 2c: Extensions ALREADY ON, common has residual valueless `[core]\n\tbare\n`, main config.worktree has explicit `bare = false` ---
    {
      const { repo, wt1, wt2, commonDir } = initRepo('bare-shorthand-enabled-explicit-false');
      const commonCfg = path.join(commonDir, 'config');
      const mainWtCfg = path.join(commonDir, 'config.worktree');
      execFileSync('git', ['config', '--file', commonCfg, 'extensions.worktreeConfig', 'true']);
      execFileSync('git', ['config', '--file', mainWtCfg, 'core.bare', 'false']);
      execFileSync('git', ['config', '--file', commonCfg, '--unset-all', 'core.bare']);
      writeFileSync(commonCfg, `${readFileSync(commonCfg, 'utf8')}\n[core]\n\tbare\n`, 'utf8');

      await ensureUnionMergeAttributes(baseGit, wt1);

      verifyWorktreeHealthy(repo, repo);
      assert.equal(execFileSync('git', ['config', '--file', mainWtCfg, '--bool', '--get', 'core.bare'], { encoding: 'utf8' }).trim(), 'false', 'main explicit bare=false must be preserved');
      const commonBareAfter = await baseGit.runGit(['config', '--file', commonCfg, '--bool', '--get', 'core.bare'], { cwd: wt1 });
      assert.equal(commonBareAfter.code, 1, 'residual valueless bare must be removed from common');
      verifyWorktreeHealthy(wt1, wt1);
      verifyWorktreeHealthy(wt2, wt2);
      assert.match(gitSync(wt1, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: union$/);
      assert.match(gitSync(wt2, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: unspecified$/);
    }

    // --- Case 2d: Invalid boolean `core.bare = notabool` in common OR main config.worktree fails closed (0 bytes modified) ---
    {
      const { wt1, commonDir, wt1GitDir } = initRepo('bare-invalid-common');
      const commonCfg = path.join(commonDir, 'config');
      execFileSync('git', ['config', '--file', commonCfg, 'core.bare', 'notabool']);
      const before = readFileSync(commonCfg, 'utf8');

      await ensureUnionMergeAttributes(baseGit, wt1);

      assert.equal(readFileSync(commonCfg, 'utf8'), before);
      assert.equal(existsSync(path.join(wt1GitDir, 'info', 'attributes')), false);
      assert.equal(existsSync(path.join(commonDir, 'config.lock')), false);
    }
    {
      const { wt1, commonDir, wt1GitDir } = initRepo('bare-invalid-main');
      const commonCfg = path.join(commonDir, 'config');
      const mainWtCfg = path.join(commonDir, 'config.worktree');
      execFileSync('git', ['config', '--file', mainWtCfg, 'core.bare', 'notabool']);
      const commonBefore = readFileSync(commonCfg, 'utf8');
      const mainBefore = readFileSync(mainWtCfg, 'utf8');

      await ensureUnionMergeAttributes(baseGit, wt1);

      assert.equal(readFileSync(commonCfg, 'utf8'), commonBefore);
      assert.equal(readFileSync(mainWtCfg, 'utf8'), mainBefore);
      assert.equal(existsSync(path.join(wt1GitDir, 'info', 'attributes')), false);
      assert.equal(existsSync(path.join(commonDir, 'config.lock')), false);
      assert.equal(existsSync(path.join(commonDir, 'config.worktree.lock')), false);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('7e. Batch 2f directory-symlink + relative `..` resolution: updates true realpath target, leaves decoy untouched, handles creatable dangling config.worktree, and fails closed on missing intermediate dirs', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'metainfer-b2f-sym-'));
  const baseGit = createGitEngine({ subprocess: realGitSubprocess() });
  const verifyWorktreeHealthy = (dir, expectedTop) => {
    assert.equal(gitSync(dir, ['rev-parse', '--show-toplevel']).trim(), expectedTop, `toplevel mismatch for ${dir}`);
    assert.equal(gitSync(dir, ['rev-parse', '--is-bare-repository']).trim(), 'false', `must not be bare for ${dir}`);
    assert.equal(gitSync(dir, ['status', '--porcelain']).trim(), '', `git status must succeed cleanly for ${dir}`);
  };
  const initRepo = (name) => {
    const repo = path.join(tmp, name);
    const wt1 = path.join(tmp, `${name}-wt1`);
    const wt2 = path.join(tmp, `${name}-wt2`);
    execFileSync('git', ['init', '-b', 'main', repo]);
    gitSync(repo, ['config', 'user.email', 'test@example.com']);
    gitSync(repo, ['config', 'user.name', 'Test User']);
    writeFileSync(path.join(repo, 'NOTES.md'), 'base\n', 'utf8');
    gitSync(repo, ['add', '.']);
    gitSync(repo, ['commit', '-m', 'init']);
    gitSync(repo, ['worktree', 'add', '-b', 'b1', wt1]);
    gitSync(repo, ['worktree', 'add', '-b', 'b2', wt2]);
    const commonDir = path.join(repo, '.git');
    const wt1GitDir = path.resolve(wt1, gitSync(wt1, ['rev-parse', '--git-dir']).trim());
    return { repo, wt1, wt2, commonDir, wt1GitDir };
  };

  try {
    // --- Case 1: `.git/config -> view/dir-link/inner.link`, where `view/dir-link -> settings/real-sub` and `inner.link -> ../common.cfg`, with a valid decoy `view/common.cfg` ---
    {
      const { repo, wt1, wt2, commonDir, wt1GitDir } = initRepo('dir-sym-dotdot-existing');
      const settingsDir = path.join(tmp, 'c1-settings');
      const realSubDir = path.join(settingsDir, 'real-sub');
      const viewDir = path.join(tmp, 'c1-view');
      mkdirSync(realSubDir, { recursive: true });
      mkdirSync(viewDir, { recursive: true });

      const commonCfg = path.join(commonDir, 'config');
      const trueCommon = path.join(settingsDir, 'common.cfg');
      const decoyCommon = path.join(viewDir, 'common.cfg');
      const innerLink = path.join(realSubDir, 'inner.link');
      const dirLink = path.join(viewDir, 'dir-link');

      writeFileSync(trueCommon, readFileSync(commonCfg));
      writeFileSync(decoyCommon, '[core]\n\trepositoryformatversion = 0\n[custom]\n\tdecoy = untouched\n', 'utf8');
      const decoyBefore = readFileSync(decoyCommon, 'utf8');

      symlinkSync('../common.cfg', innerLink);
      symlinkSync(realSubDir, dirLink);
      unlinkSync(commonCfg);
      symlinkSync(path.join(dirLink, 'inner.link'), commonCfg);

      // OS realpath points to settings/common.cfg, NOT view/common.cfg.
      assert.equal(realpathSync(commonCfg), realpathSync(trueCommon));

      // Foreign lock on the TRUE target (`settings/common.cfg.lock`) MUST block migration and never be deleted!
      const foreignTrueLock = `${trueCommon}.lock`;
      writeFileSync(foreignTrueLock, 'foreign-true-lock', 'utf8');
      await ensureUnionMergeAttributes(baseGit, wt1);
      assert.equal(existsSync(foreignTrueLock), true, 'must never delete foreign lock on real resolved target');
      assert.equal(readFileSync(foreignTrueLock, 'utf8'), 'foreign-true-lock');
      assert.equal(readFileSync(decoyCommon, 'utf8'), decoyBefore, 'decoy config must remain 0 bytes changed');
      assert.equal(existsSync(path.join(wt1GitDir, 'info', 'attributes')), false);

      // Remove foreign lock; verify during staging that the TRUE target lock blocks native `git config --local` and decoy is never locked!
      unlinkSync(foreignTrueLock);
      let nativeLocalBlocked = false;
      const observeTrueLockGit = {
        ...baseGit,
        async runGit(args, opts) {
          if (!nativeLocalBlocked && args.includes('extensions.worktreeConfig') && args.includes('true')
            && args.some((a) => String(a).includes('.metainfer-stage-'))) {
            assert.equal(existsSync(`${trueCommon}.lock`), true, 'true target lock must be held');
            assert.equal(existsSync(`${decoyCommon}.lock`), false, 'decoy must never be locked');
            try {
              execFileSync('git', ['--git-dir', commonDir, 'config', '--local', 'custom.race', 'blocked'], { stdio: 'pipe' });
            } catch {
              nativeLocalBlocked = true;
            }
          }
          return baseGit.runGit(args, opts);
        },
      };

      await ensureUnionMergeAttributes(observeTrueLockGit, wt1);
      assert.equal(nativeLocalBlocked, true, 'native git config --local must serialize against true target lock');

      // Symlink chain intact, TRUE file migrated, DECOY file byte-for-byte unchanged!
      assert.equal(lstatSync(commonCfg).isSymbolicLink(), true);
      assert.equal(lstatSync(dirLink).isSymbolicLink(), true);
      assert.equal(lstatSync(innerLink).isSymbolicLink(), true);
      assert.equal(realpathSync(commonCfg), realpathSync(trueCommon));
      assert.equal(readFileSync(decoyCommon, 'utf8'), decoyBefore, 'decoy view/common.cfg must be completely untouched');
      assert.equal(execFileSync('git', ['config', '--file', trueCommon, '--bool', '--get', 'extensions.worktreeConfig'], { encoding: 'utf8' }).trim(), 'true');
      assert.equal(existsSync(`${trueCommon}.lock`), false);
      assert.equal(readdirSync(settingsDir).filter((n) => n.includes('.metainfer-stage-')).length, 0);

      // External update to settings/common.cfg is immediately visible; union applies ONLY in wt1!
      execFileSync('git', ['config', '--file', trueCommon, 'custom.liveTrue', 'visible-via-dir-symlink']);
      assert.equal(gitSync(repo, ['config', '--get', 'custom.liveTrue']).trim(), 'visible-via-dir-symlink');
      assert.equal(gitSync(wt1, ['config', '--get', 'custom.liveTrue']).trim(), 'visible-via-dir-symlink');
      assert.equal(gitSync(wt2, ['config', '--get', 'custom.liveTrue']).trim(), 'visible-via-dir-symlink');
      verifyWorktreeHealthy(repo, repo);
      verifyWorktreeHealthy(wt1, wt1);
      verifyWorktreeHealthy(wt2, wt2);
      assert.match(gitSync(wt1, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: union$/);
      assert.match(gitSync(repo, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: unspecified$/);
      assert.match(gitSync(wt2, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: unspecified$/);
    }

    // --- Case 2: Creatable dangling `.git/config.worktree -> view/dir-link/wt.link` -> `../main.wtcfg` (creates settings/main.wtcfg, never touches decoy view/main.wtcfg) ---
    {
      const { wt1, wt2, commonDir } = initRepo('dir-sym-dotdot-dangling-wtcfg');
      const activeMain = path.join(tmp, 'c2-active-main');
      const settingsDir = path.join(tmp, 'c2-settings');
      const realSubDir = path.join(settingsDir, 'real-sub');
      const viewDir = path.join(tmp, 'c2-view');
      mkdirSync(activeMain, { recursive: true });
      mkdirSync(realSubDir, { recursive: true });
      mkdirSync(viewDir, { recursive: true });

      const commonCfg = path.join(commonDir, 'config');
      const mainWtCfg = path.join(commonDir, 'config.worktree');
      const trueMainWt = path.join(settingsDir, 'main.wtcfg'); // does NOT exist yet!
      const decoyMainWt = path.join(viewDir, 'main.wtcfg');
      const wtLink = path.join(realSubDir, 'wt.link');
      const dirLink = path.join(viewDir, 'dir-link');

      writeFileSync(decoyMainWt, '[custom]\n\tdecoy = do-not-touch\n', 'utf8');
      const decoyBefore = readFileSync(decoyMainWt, 'utf8');
      execFileSync('git', ['config', '--file', commonCfg, 'core.worktree', activeMain]);
      execFileSync('git', ['--git-dir', commonDir, 'checkout', '--', '.']);

      symlinkSync('../main.wtcfg', wtLink);
      symlinkSync(realSubDir, dirLink);
      symlinkSync(path.join(dirLink, 'wt.link'), mainWtCfg);
      assert.equal(existsSync(trueMainWt), false);

      await ensureUnionMergeAttributes(baseGit, wt1);

      assert.equal(existsSync(trueMainWt), true, 'creatable dangling target settings/main.wtcfg must be created');
      assert.equal(readFileSync(decoyMainWt, 'utf8'), decoyBefore, 'decoy view/main.wtcfg must remain untouched');
      assert.equal(lstatSync(mainWtCfg).isSymbolicLink(), true);
      assert.equal(realpathSync(mainWtCfg), realpathSync(trueMainWt));
      assert.equal(existsSync(`${trueMainWt}.lock`), false);
      assert.equal(readdirSync(settingsDir).filter((n) => n.includes('.metainfer-stage-')).length, 0);

      // External update to created settings/main.wtcfg is immediately visible to main!
      execFileSync('git', ['config', '--file', trueMainWt, 'custom.liveMain', 'created-at-true-target']);
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim(), activeMain);
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'rev-parse', '--is-bare-repository'], { encoding: 'utf8' }).trim(), 'false');
      assert.equal(execFileSync('git', ['--git-dir', commonDir, 'config', '--get', 'custom.liveMain'], { encoding: 'utf8' }).trim(), 'created-at-true-target');
      verifyWorktreeHealthy(wt1, wt1);
      verifyWorktreeHealthy(wt2, wt2);
      assert.match(gitSync(wt1, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: union$/);
      assert.match(gitSync(wt2, ['check-attr', 'merge', '--', 'NOTES.md']).trim(), /NOTES\.md: merge: unspecified$/);
    }

    // --- Case 3: Missing intermediate directory in dangling symlink (`missing-dir/new.wtcfg` AND `missing-dir/../existing.wtcfg`) fails closed ---
    {
      const { wt1, commonDir, wt1GitDir } = initRepo('dir-sym-missing-intermediate-a');
      const commonCfg = path.join(commonDir, 'config');
      const mainWtCfg = path.join(commonDir, 'config.worktree');
      const commonBefore = readFileSync(commonCfg, 'utf8');
      symlinkSync(path.join(tmp, 'nonexistent-mid-a', 'new.wtcfg'), mainWtCfg);

      await ensureUnionMergeAttributes(baseGit, wt1);

      assert.equal(readFileSync(commonCfg, 'utf8'), commonBefore);
      assert.equal(existsSync(path.join(wt1GitDir, 'info', 'attributes')), false);
      assert.equal(existsSync(path.join(commonDir, 'config.lock')), false);
    }
    {
      const { wt1, commonDir, wt1GitDir } = initRepo('dir-sym-missing-intermediate-b');
      const settingsDir = path.join(tmp, 'c3b-settings');
      mkdirSync(settingsDir, { recursive: true });
      const existingFile = path.join(settingsDir, 'existing.wtcfg');
      writeFileSync(existingFile, '[custom]\n\tkeep = intact\n', 'utf8');
      const existingBefore = readFileSync(existingFile, 'utf8');
      const commonCfg = path.join(commonDir, 'config');
      const mainWtCfg = path.join(commonDir, 'config.worktree');
      const commonBefore = readFileSync(commonCfg, 'utf8');
      // `settings/missing-mid/../existing.wtcfg` MUST fail closed (POSIX rejects `missing-mid/..`), never collapse lexically!
      symlinkSync(`${settingsDir}/missing-mid/../existing.wtcfg`, mainWtCfg);

      await ensureUnionMergeAttributes(baseGit, wt1);

      assert.equal(readFileSync(commonCfg, 'utf8'), commonBefore);
      assert.equal(readFileSync(existingFile, 'utf8'), existingBefore);
      assert.equal(existsSync(path.join(wt1GitDir, 'info', 'attributes')), false);
      assert.equal(existsSync(path.join(commonDir, 'config.lock')), false);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('7f. Batch 2g cross-platform resolveConfigWriteTarget (path.win32 + mock FS): preserves Windows drive/UNC/extended roots, resolves dir symlinks before `..`, and fails closed', async () => {
  // Note: this test exercises path & lock-path resolution using Node's native
  // `path.win32` + an in-memory mock filesystem on Linux (native Windows Git
  // is not invoked here; real-Git symlink behavior is covered by 7d/7e on Linux).
  const enoent = (p) => Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
  const makeStat = (kind) => ({
    isFile: () => kind === 'file',
    isDirectory: () => kind === 'dir',
    isSymbolicLink: () => kind === 'symlink',
  });
  const createWinMockFs = (entries) => {
    const table = new Map(Object.entries(entries));
    return {
      async realpath(p) {
        const entry = table.get(p);
        if (!entry) throw enoent(p);
        if (entry.kind === 'symlink') {
          if (entry.realpath) return entry.realpath;
          throw enoent(p);
        }
        return p;
      },
      async lstat(p) {
        const entry = table.get(p);
        if (!entry) throw enoent(p);
        return makeStat(entry.kind);
      },
      async readlink(p) {
        const entry = table.get(p);
        if (!entry || entry.kind !== 'symlink') throw enoent(p);
        return entry.target;
      },
    };
  };

  const mockFs = createWinMockFs({
    'C:\\project': { kind: 'dir' },
    'C:\\project\\.git': { kind: 'dir' },
    'C:\\project\\sub': { kind: 'dir' },
    'C:\\settings': { kind: 'dir' },
    'C:\\settings\\real-sub': { kind: 'dir' },
    'C:\\settings\\existing.wtcfg': { kind: 'file' },
    'C:\\settings\\real-sub\\wt.link': { kind: 'symlink', target: '..\\main.wtcfg' },
    'C:\\view': { kind: 'dir' },
    'C:\\view\\main.wtcfg': { kind: 'file' }, // decoy!
    'C:\\view\\dir-link': { kind: 'symlink', target: 'C:\\settings\\real-sub' },
    'C:\\repo': { kind: 'dir' },
    'C:\\repo\\.git': { kind: 'dir' },
    'C:\\repo\\.git\\config.worktree': { kind: 'symlink', target: 'C:\\view\\dir-link\\wt.link' },
    'C:\\loop': { kind: 'dir' },
    'C:\\loop\\a': { kind: 'symlink', target: 'C:\\loop\\b' },
    'C:\\loop\\b': { kind: 'symlink', target: 'C:\\loop\\a' },
    '\\\\server\\share\\repo': { kind: 'dir' },
    '\\\\server\\share\\repo\\.git': { kind: 'dir' },
    '\\\\?\\C:\\project': { kind: 'dir' },
    '\\\\?\\C:\\project\\.git': { kind: 'dir' },
    '\\\\?\\UNC\\server\\share\\repo': { kind: 'dir' },
    '\\\\?\\UNC\\server\\share\\repo\\.git': { kind: 'dir' },
  });
  const winOpts = { pathImpl: path.win32, fsOps: mockFs, cwd: () => 'C:\\project\\sub' };

  // 1. Standard missing leaf on Windows drive root (both backslash and forward-slash inputs).
  for (const input of ['C:\\project\\.git\\config.worktree', 'C:/project/.git/config.worktree']) {
    const res = await resolveConfigWriteTarget(input, winOpts);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.targetPath, 'C:\\project\\.git\\config.worktree');
    assert.equal(path.win32.resolve(res.targetPath), res.targetPath, 'resolved path must be idempotent under path.win32.resolve');
    assert.equal(`${res.targetPath}.lock`, 'C:\\project\\.git\\config.worktree.lock');
  }

  // 2. Missing leaf on UNC share root (both `\\server\share\...` and `//server/share/...`).
  for (const input of ['\\\\server\\share\\repo\\.git\\config.worktree', '//server/share/repo/.git/config.worktree']) {
    const res = await resolveConfigWriteTarget(input, winOpts);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.targetPath, '\\\\server\\share\\repo\\.git\\config.worktree');
    assert.equal(path.win32.resolve(res.targetPath), res.targetPath);
    assert.equal(`${res.targetPath}.lock`, '\\\\server\\share\\repo\\.git\\config.worktree.lock');
  }

  // 3. Extended-length drive (`\\?\C:\...`) and extended-length UNC (`\\?\UNC\server\share\...`),
  // including `..` clamped cleanly at the share root.
  const extDrive = await resolveConfigWriteTarget('\\\\?\\C:\\project\\.git\\config.worktree', winOpts);
  assert.equal(extDrive.ok, true, JSON.stringify(extDrive));
  assert.equal(extDrive.targetPath, '\\\\?\\C:\\project\\.git\\config.worktree');
  const extUnc = await resolveConfigWriteTarget('\\\\?\\UNC\\server\\share\\repo\\..\\..\\repo\\.git\\config.worktree', winOpts);
  assert.equal(extUnc.ok, true, JSON.stringify(extUnc));
  assert.equal(extUnc.targetPath, '\\\\?\\UNC\\server\\share\\repo\\.git\\config.worktree');
  assert.equal(`${extUnc.targetPath}.lock`, '\\\\?\\UNC\\server\\share\\repo\\.git\\config.worktree.lock');

  // 4. Win32 directory symlink + relative `..\main.wtcfg` resolves to `C:\settings\main.wtcfg`, NEVER decoy `C:\view\main.wtcfg`!
  const dirSym = await resolveConfigWriteTarget('C:\\repo\\.git\\config.worktree', winOpts);
  assert.equal(dirSym.ok, true, JSON.stringify(dirSym));
  assert.equal(dirSym.targetPath, 'C:\\settings\\main.wtcfg');
  assert.equal(`${dirSym.targetPath}.lock`, 'C:\\settings\\main.wtcfg.lock');

  // 5. Relative & volume-relative paths anchor to real CWD / current drive root cleanly.
  const relRes = await resolveConfigWriteTarget('..\\.git\\config.worktree', winOpts);
  assert.equal(relRes.ok, true, JSON.stringify(relRes));
  assert.equal(relRes.targetPath, 'C:\\project\\.git\\config.worktree');
  const volRel = await resolveConfigWriteTarget('\\settings\\new.wtcfg', winOpts);
  assert.equal(volRel.ok, true, JSON.stringify(volRel));
  assert.equal(volRel.targetPath, 'C:\\settings\\new.wtcfg');

  // 6. Fail-closed boundaries: missing intermediate dirs (including `missing\..`),
  // trailing separator, ambiguous drive-relative `C:rel\cfg`, incomplete UNC, directory target, and symlink loop.
  for (const badInput of [
    'C:\\settings\\missing\\new.wtcfg',
    'C:\\settings\\missing\\..\\existing.wtcfg',
    'C:\\project\\.git\\config.worktree\\',
    'C:\\project\\.git\\config.worktree/',
    'C:\\project\\.git',
    'C:\\project\\.git\\.',
    'C:rel\\config.worktree',
    '\\\\server',
    '\\\\server\\share',
    '\\\\?\\bad',
    'C:\\loop\\a',
  ]) {
    const res = await resolveConfigWriteTarget(badInput, winOpts);
    assert.equal(res.ok, false, `expected fail-closed for ${badInput}, got ${JSON.stringify(res)}`);
  }
});
