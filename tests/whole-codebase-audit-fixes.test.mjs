import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { openStore } from '../host/store.js';
import { createKernel } from '../host/kernel/instance.js';
import { createAutoController } from '../host/auto.js';
import { createGitEngine } from '../host/git-engine.js';
import { createLabService } from '../host/lab-service.js';
import { createIntake } from '../host/lab/intake.js';
import { normalizeConfig } from '../host/lab/config.js';
import { createGpuJobRunner } from '../host/runtime/gpu-job.js';
import { createHostRecovery } from '../host/runtime/host-recovery.js';
import { createSandboxRuntime } from '../host/sandbox-runtime.js';
import { unusedSandboxPermit } from '../host/sandbox-state.js';
import { findModelOption, costOfUsage, nextTierSelection, resolveModelSelection } from '../host/models.js';
import { verifyClaims, gateClaimAction } from '../host/kernel/claims.js';
import { createDiffCache, queryDag } from '../host/context/dag.js';
import { buildContextPayload } from '../host/context/payload.js';
import { buildTraceIndex, queryTimeline } from '../host/profiler/trace.js';
import { listNodeTraces } from '../host/profiler/node-traces.js';
import { validateWebhookUrl } from '../host/notifier.js';
import { buildSynthesizedMerge } from '../host/experts/planning.js';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';

test('P0-1: sandbox-runtime exposes onSessionEvent / recordSessionActivity and checks intent/inProgress ops', async () => {
  const src = await readFile(new URL('../host/sandbox-runtime.js', import.meta.url), 'utf8');
  const rtSrc = await readFile(new URL('../host/runtime.js', import.meta.url), 'utf8');
  assert.match(src, /op\.state === 'intent' \|\| op\.state === 'inProgress'/);
  assert.doesNotMatch(src, /op\.state === 'running'/);
  assert.match(rtSrc, /sandboxRuntime\?\.onSessionEvent/);
  const sbx = createSandboxRuntime({
    ctx: {},
    store: {
      listProjects: () => [],
      listNodes: () => [],
      getProject: () => null,
      getNode: () => null,
      withProjectLock: async (_id, fn) => fn(),
      withWritePermit: async (_id, fn) => fn(),
    },
    kernel: { executor: { commit: async () => ({ ok: true }) } },
    git: {},
    backend: {},
    admission: { request: async () => ({}), verify: async () => true, beforeEffects: async () => ({}), release: async () => ({}), finalize: async () => ({}) },
    worker: { run: async () => ({}) },
    onTerminated: () => {},
  });
  assert.equal(typeof sbx.onSessionEvent, 'function');
  assert.equal(typeof sbx.recordSessionActivity, 'function');
  assert.equal(typeof sbx.releaseQueued, 'function');
  sbx.dispose();
});

test('P0-2: run.put counts usage once across updates and cycle.put preserves concurrent counters', async (t) => {
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  t.after(async () => { kernel.dispose(); await store.close(); });
  await store.saveProject({
    id: 'p-usage', name: 'Usage', mode: 'auto', repo: {}, revision: 1,
    counters: { eventSeq: 0, nextNodeSeq: 5, nodes: 4, cycles: 1, tokensUsed: 1000, costUsd: 0.1 },
    config: { resourcePools: {} }, createdAt: 0, updatedAt: 0,
  });
  kernel.load('p-usage');

  const record = {
    id: 'run-lead-1', role: 'lead', status: 'completed',
    usage: { inputTokens: 1500, outputTokens: 500, totalTokens: 2000 },
    costUsd: 0.25,
  };
  const r1 = await kernel.executor.commit('p-usage', {
    actor: { kind: 'system', id: 'orch' },
    mutations: [{ op: 'run.put', run: record, eventType: 'lead/finished' }],
  });
  assert.equal(r1.ok, true);
  assert.equal(store.getProject('p-usage').counters.tokensUsed, 3000);
  assert.equal(store.getProject('p-usage').counters.costUsd, 0.35);

  record.createdNodeIds = ['n-0005'];
  const r2 = await kernel.executor.commit('p-usage', {
    actor: { kind: 'system', id: 'orch' },
    mutations: [{ op: 'run.put', run: record, eventType: 'run/updated' }],
  });
  assert.equal(r2.ok, true);
  assert.equal(store.getProject('p-usage').counters.tokensUsed, 3000);
  assert.equal(store.getProject('p-usage').counters.costUsd, 0.35);

  const r3 = await kernel.executor.commit('p-usage', {
    actor: { kind: 'system', id: 'orch' },
    mutations: [{
      op: 'cycle.put',
      cycle: { id: 'cyc-2', startedAt: 10, finishedAt: 20 },
      counters: { cycles: 2, nextNodeSeq: 2, tokensUsed: 0, costUsd: 0 },
    }],
  });
  assert.equal(r3.ok, true);
  const after = store.getProject('p-usage').counters;
  assert.equal(after.cycles, 2);
  assert.equal(after.tokensUsed, 3000);
  assert.equal(after.costUsd, 0.35);
  assert.equal(after.nextNodeSeq, 5);
});

test('P0-3 & P0-4: gpu_job_run forwards origin on cancelQueued, pins cluster lease, and kills SIGTERM-ignoring grandchildren before releasing GPU', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mi-gpujob-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = await openStore(storeContext(memoryDomain()));
  t.after(() => store.close());
  await store.saveProject({
    id: 'p-gpu', name: 'GPU', mode: 'manual', repo: { path: dir }, revision: 1,
    counters: { eventSeq: 0 },
    config: { executionMode: 'cluster', resourcePools: { gpu: 1 } },
    createdAt: 0, updatedAt: 0,
  });
  await store.saveNode('p-gpu', {
    id: 'n-0001', projectId: 'p-gpu', status: 'running',
    git: { worktreePath: dir }, needs: {}, deadlineAt: Date.now() + 1200,
    timestamps: { createdAt: 1, startedAt: 1 },
  });

  let cancelArgs = null;
  const queuedCluster = {
    enabled: true,
    getStatus: () => ({ enabled: true, machineId: 'm1', devices: [{ id: 'm1:0', ordinal: 0 }] }),
    acquire: async () => ({ status: 'queued', queueTicket: 'qt-1', origin: { managerId: 'mgr-1', instanceId: 'inst-1', clusterId: 'cls-1', coordinatorUrl: 'http://127.0.0.1:1' } }),
    cancelQueued: async (args) => { cancelArgs = args; return { status: 'cancelled' }; },
  };
  const runnerQueued = createGpuJobRunner({ store, cluster: queuedCluster, runtime: null });
  await assert.rejects(
    () => runnerQueued.runGpuJob('p-gpu', 'n-0001', { command: 'echo hi', gpu: 1 }, { kind: 'agent' }),
    (err) => err.code === 'gpu_busy',
  );
  assert.equal(cancelArgs?.origin?.managerId, 'mgr-1');
  assert.equal(cancelArgs?.queueTicket, 'qt-1');

  const pidFile = path.join(dir, 'grandchild.pid');
  let holdCalled = false;
  let unholdCalled = false;
  let grandchildAliveAtRelease = null;
  const grantedCluster = {
    enabled: true,
    getStatus: () => ({ enabled: true, machineId: 'm1', devices: [{ id: 'm1:0', ordinal: 0 }] }),
    acquire: async () => ({ status: 'granted', lease: { leaseId: 'lease-1', deviceIds: ['0'] } }),
    holdLease: () => { holdCalled = true; return { ok: true, release: () => { unholdCalled = true; } }; },
    renew: async () => ({ status: 'renewed' }),
    release: async () => {
      try {
        const gpid = Number((await readFile(pidFile, 'utf8')).trim());
        process.kill(gpid, 0);
        grandchildAliveAtRelease = true;
      } catch {
        grandchildAliveAtRelease = false;
      }
      return { status: 'released' };
    },
  };
  // Refresh deadline so the job times out in ~1s
  await store.saveNode('p-gpu', {
    id: 'n-0001', projectId: 'p-gpu', status: 'running',
    git: { worktreePath: dir }, needs: {}, deadlineAt: Date.now() + 1000,
    timestamps: { createdAt: 1, startedAt: 1 },
  });
  const scriptPath = path.join(dir, 'stubborn.cjs');
  await writeFile(scriptPath, `process.on("SIGTERM", () => {}); require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 10000);
`, 'utf8');
  const runnerKill = createGpuJobRunner({ store, cluster: grantedCluster, runtime: null });
  const res = await runnerKill.runGpuJob('p-gpu', 'n-0001', {
    command: `${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} & wait`,
    gpu: 1,
    timeoutMinutes: 1,
  }, { kind: 'human' });
  assert.equal(res.timedOut, true);
  assert.equal(holdCalled, true);
  assert.equal(unholdCalled, true);
  assert.equal(grandchildAliveAtRelease, false, 'SIGTERM-ignoring grandchild must be SIGKILLed before releasing GPU');
});

test('P0-5: sweepLeaseTtl protects active gpu_job_run and external Codex activity past 30m', async (t) => {
  const store = await openStore(storeContext(memoryDomain()));
  t.after(() => store.close());
  const now = 1_700_000_000_000;
  const startedAt = now - 45 * 60_000;
  await store.saveProject({
    id: 'p-rec', name: 'Rec', mode: 'auto', repo: {}, revision: 1,
    counters: { eventSeq: 0 }, config: { leaseTtlMinutes: 30, routing: { silentWorkerMinutes: 20 } },
    createdAt: startedAt, updatedAt: startedAt,
  });
  await store.saveNode('p-rec', {
    id: 'n-gpu', projectId: 'p-rec', status: 'running',
    claim: { owner: 'own-1' },
    timestamps: { createdAt: startedAt, startedAt, lastActivityAt: startedAt },
  });
  await store.saveNode('p-rec', {
    id: 'n-ext', projectId: 'p-rec', status: 'running',
    claim: { owner: 'own-2' },
    timestamps: { createdAt: startedAt, startedAt, lastActivityAt: startedAt },
  });
  const active = new Map([
    ['p-rec:n-gpu', {
      projectId: 'p-rec', nodeId: 'n-gpu', phase: 'running', owner: 'own-1',
      activeGpuJobs: new Map([['job-1', { jobId: 'job-1', deadlineAt: now + 600_000 }]]),
      lastGpuJobActivityAt: now - 5_000,
    }],
    ['p-rec:n-ext', {
      projectId: 'p-rec', nodeId: 'n-ext', phase: 'running', owner: 'own-2',
      lastExternalActivityAt: now - 5_000,
    }],
  ]);
  const ended = [];
  const recovery = createHostRecovery({
    store, active,
    hostAdmission: { release: async () => {}, finalize: async () => {}, cancelQueued: async () => {} },
    kernel: null,
    sameOwner: (n, o) => n?.claim?.owner === o,
    hostChange: async () => {},
    hostEnd: async (entry) => { ended.push(entry.nodeId); return { startOutcome: { status: 'released' } }; },
    lifecycleFault: () => {},
  });
  await recovery.sweepLeaseTtl(now);
  await recovery.sweepGhostAttempts(now);
  assert.deepEqual(ended, []);
});

test('P0-6: deliverBranchToMain refuses to follow symlink METAINFER_DELIVERY.md onto arbitrary host file', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mi-symlink-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repoDir = path.join(dir, 'repo');
  const victimPath = path.join(dir, 'host-secret.txt');
  await mkdir(repoDir, { recursive: true });
  await writeFile(victimPath, 'DO_NOT_OVERWRITE', 'utf8');

  const run = (args, cwd = repoDir) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return r.stdout.trim();
  };
  run(['init', '-b', 'main']);
  run(['-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '--allow-empty', '-m', 'init']);
  run(['checkout', '-b', 'exp-evil']);
  await symlink(victimPath, path.join(repoDir, 'METAINFER_DELIVERY.md'));
  run(['add', 'METAINFER_DELIVERY.md']);
  run(['-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-m', 'evil symlink']);
  const evilCommit = run(['rev-parse', 'HEAD']);
  run(['checkout', 'main']);

  const subprocess = {
    spawn({ argv, cwd, env }) {
      const child = spawnSync(argv[0], argv.slice(1), { cwd, env: env ?? process.env, encoding: 'utf8' });
      if (child.error) throw child.error;
      const stream = (text) => ({ readFrom: () => ({ text: text ?? '', lossy: false }) });
      return { collected: { stdout: stream(child.stdout), stderr: stream(child.stderr) }, done: Promise.resolve({ exitCode: child.status }) };
    },
  };
  const git = createGitEngine({ subprocess });
  const realRepo = await realpath(repoDir);
  const project = {
    id: 'p-sym',
    repo: { path: realRepo, baseBranch: 'main' },
    config: { git: { authorName: 'MetaInfer', authorEmail: 'metainfer@localhost' } },
  };
  await git.deliverBranchToMain(realRepo, {
    sourceCommit: evilCommit,
    targetBranch: 'main',
    summaryMarkdown: '# Safe Delivery Summary\n',
    project,
  });
  assert.equal(await readFile(victimPath, 'utf8'), 'DO_NOT_OVERWRITE');
  assert.match(await readFile(path.join(repoDir, 'METAINFER_DELIVERY.md'), 'utf8'), /Safe Delivery Summary/);
});

test('P0-9: intake blocks prototype pollution paths', () => {
  const intake = createIntake({
    createProject: async () => ({}),
    startNode: async () => ({}),
    chatTextOf: () => '',
    ctx: {},
  });
  const draft = intake.startIntake({
    schema: {
      fields: [
        { id: 'bad1', path: 'a.__proto__.miPolluted', type: 'text' },
        { id: 'bad2', path: 'constructor.prototype.miPolluted2', type: 'text' },
        { id: 'ok', path: 'name', type: 'text' },
      ],
    },
    values: { bad1: 'YES', bad2: 'YES', ok: 'SafeProj' },
  });
  assert.equal(({}).miPolluted, undefined);
  assert.equal(({}).miPolluted2, undefined);
  assert.equal(draft.schema.fields.some((f) => f.id === 'bad1' || f.id === 'bad2'), false);
  assert.equal(draft.schema.fields.some((f) => f.id === 'ok'), true);
});

test('P0-10: buildSynthesizedMerge keeps valid headCommit with worktreePath=null so DAG does not dead-end', () => {
  const merged = buildSynthesizedMerge({
    projectId: 'p-syn',
    nodeId: 'n-0005',
    title: 'Synth Join',
    prompt: 'Join parents',
    successCriteria: '',
    parents: [
      { id: 'n-0002', git: { branch: 'mi/n-0002', headCommit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }, report: { summary: 'A' } },
      { id: 'n-0003', git: { branch: 'mi/n-0003', headCommit: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }, report: { summary: 'B' } },
    ],
    ids: ['n-0002', 'n-0003'],
    taskType: 'general',
    timeboxMinutes: 30,
    worktreeRoot: '/tmp/nonexistent-wt',
    now: 1000,
  });
  assert.equal(merged.status, 'completed');
  assert.equal(merged.git.worktreePath, null);
  assert.equal(merged.git.synthesized, true);
  assert.equal(merged.git.headCommit, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
});

test('P0-11, P0-12 & P1: createTraceTask keeps sandbox fields, lab-chat cannot kill running node via updateNode, running shrinkNeeds succeeds, resolveHighReview protects completed/running nodes, and humanDirect is not locked out by foreign appeals', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mi-svc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  t.after(async () => { kernel.dispose(); await store.close(); });

  const cancelled = [];
  const shrunk = [];
  const requeued = [];
  const runtime = {
    start: async () => ({}),
    cancel: async (pid, nid) => {
      cancelled.push(nid);
      await kernel.executor.commit(pid, {
        actor: { kind: 'system', id: 'runtime' },
        mutations: [{ op: 'node.transition', nodeId: nid, to: 'cancelled' }],
      });
      return { node: store.getNode(pid, nid) };
    },
    shrinkNeeds: async (pid, nid, needs) => {
      shrunk.push({ nid, needs });
      const cur = structuredClone(store.getNode(pid, nid));
      cur.needs = needs;
      await store.saveNode(pid, cur);
      return { ok: true };
    },
    requeueWithNeeds: async (pid, nid, needs) => { requeued.push({ nid, needs }); return { ok: true }; },
    isRunning: () => false,
    runningCount: () => 0,
  };
  const service = createLabService({
    ctx: {}, store, git: {}, runtime, orchestrator: {}, auto: { statusOf: () => ({ status: 'idle' }), forgetProject: () => {} },
    kernel, cluster: null,
  });

  const projectConfig = normalizeConfig({
    executionMode: 'opensandbox',
    resourcePools: { gpu: 4 },
    disputes: { enabled: true },
    disputeEscalationQuota: 5,
    maxEscalationsPerEpoch: 3,
    budgets: { maxCostUsd: 12 },
    reviewEpoch: 'epoch-1',
    experts: { votesPerHour: 8 },
    execution: {
      defaultProfile: 'sbx',
      profiles: {
        sbx: { driver: 'dsh', sandboxProfile: 'pclab27' },
      },
    },
  });
  assert.equal(projectConfig.disputeEscalationQuota, 5);
  assert.equal(projectConfig.maxEscalationsPerEpoch, 3);
  assert.deepEqual(projectConfig.budgets, { maxCostUsd: 12 });
  assert.equal(projectConfig.reviewEpoch, 'epoch-1');
  assert.equal(projectConfig.experts.votesPerHour, 8);

  await store.saveProject({
    id: 'p-gov', name: 'Gov', mode: 'manual', repo: { path: dir, worktreeRoot: path.join(dir, 'wt') },
    revision: 1, counters: { eventSeq: 1, nextNodeSeq: 10, nodes: 3 },
    config: projectConfig, createdAt: 1, updatedAt: 1,
  });
  kernel.load('p-gov');

  const traceRes = await service.createTraceTask('p-gov', {
    title: 'Optimize kernel', prompt: 'Optimize slow GEMM kernel', traceId: 'tr-1', kernelIndex: 0,
  });
  assert.equal(traceRes.node.execution.sandboxProfile, 'pclab27');

  // Switch project to local mode to test non-sandbox running node updateNode / shrinkNeeds / resolveHighReview
  const localProj = structuredClone(store.getProject('p-gov'));
  localProj.config.executionMode = 'local';
  await store.saveProject(localProj);

  await store.saveNode('p-gov', {
    id: 'n-run', projectId: 'p-gov', title: 'Run', prompt: 'Run', status: 'running',
    needs: { gpu: 2 }, execution: { profile: 'dsh', driver: 'dsh' },
    claim: { owner: 'o1' }, pendingHighReview: { deadlineAt: Date.now() + 60_000 },
    timestamps: { createdAt: 1, startedAt: 2 },
  });
  await store.saveNode('p-gov', {
    id: 'n-done', projectId: 'p-gov', title: 'Done', prompt: 'Done', status: 'completed',
    needs: {}, pendingHighReview: { deadlineAt: Date.now() + 60_000 },
    timestamps: { createdAt: 1, completedAt: 3 },
  });

  await assert.rejects(
    () => service.updateNode('p-gov', 'n-run', { needs: { gpu: 4 } }, { preset: 'lab-chat', kind: 'agent', agent: 'lab-chat' }),
    (err) => err.code === 'forbidden_action' || err.status === 403,
  );
  assert.equal(requeued.length, 0);

  const shrunkRes = await service.updateNode('p-gov', 'n-run', { needs: { gpu: 1 } }, { kind: 'human', id: 'op' });
  assert.equal(shrunk.length, 1);
  assert.equal(shrunkRes.node.needs.gpu, 1);

  const doneWithdraw = await service.resolveHighReview('p-gov', 'n-done', {
    action: 'withdraw', reasonCode: 'low_confidence', rationale: 'Attempted withdrawal of an already completed experiment node should be rejected cleanly', whyNotDefer: 'Cannot defer a node that already finished and produced terminal results',
  }, { kind: 'human', id: 'op' });
  assert.equal(doneWithdraw.ok, false);
  assert.equal(doneWithdraw.error.code, 'node_already_terminal');

  const runWithdraw = await service.resolveHighReview('p-gov', 'n-run', {
    action: 'withdraw', reasonCode: 'low_confidence', rationale: 'Live worker must be stopped via runtime cancel before recording high-review withdrawal', whyNotDefer: 'Deferring does not stop a running worker occupying physical GPU resources',
  }, { kind: 'human', id: 'op' });
  assert.equal(runWithdraw.ok, true);
  assert.deepEqual(cancelled, ['n-run']);
  assert.equal(store.getNode('p-gov', 'n-run').status, 'cancelled');

  const gate = gateClaimAction('delete_project', { verified: 0, falsified: 0, total: 0 }, {
    submitted: 0,
    humanConfirmed: true,
    humanDirect: true,
    appealTargetMismatch: true,
    actor: { kind: 'human', id: 'op' },
  });
  assert.equal(gate.ok, true);
});

test('P1: claims block prototype lookups and deduplicate identical predicates', () => {
  const nodes = [{ id: 'n-1', status: 'completed', title: 'ok' }];
  const protoRes = verifyClaims([
    { predicate: 'textContains', nodeId: 'n-1', field: 'constructor.name', text: 'Object' },
  ], nodes);
  assert.equal(protoRes.ok, false);
  assert.equal(protoRes.failed, 1);

  const dupRes = verifyClaims(Array.from({ length: 10 }, () => ({ predicate: 'nodeExists', nodeId: 'n-1' })), nodes);
  assert.equal(dupRes.ok, true);
  assert.equal(dupRes.total, 1, 'identical duplicate predicates must count at most once');
});

test('P1: auto rate-limit backoff keeps draining runnable nodes and grows throttledStreak', async (t) => {
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  t.after(async () => { kernel.dispose(); await store.close(); });
  await store.saveProject({
    id: 'p-auto', name: 'Auto', mode: 'auto', repo: {}, revision: 1,
    counters: { eventSeq: 0 },
    config: { maxRunningNodes: 1, maxNodes: 20, resourcePools: {}, auto: { maxWallClockMs: 60_000, maxCycles: 50, idleCycleLimit: 50 } },
    createdAt: 0, updatedAt: 0,
  });
  kernel.load('p-auto');
  let drainCount = 0;
  const auto = createAutoController({
    store, kernel, cluster: null,
    dispatchOnce: async () => { drainCount += 1; return { started: 0, skipped: [] }; },
    orchestrator: {
      step: async () => ({ created: [], started: [], errors: ['lead: HTTP 429 rate limit exceeded'], skipped: [], cycle: {} }),
    },
  });
  t.after(() => auto.dispose());

  await auto.start('p-auto');
  await auto.tick();
  const s1 = auto.statusOf('p-auto');
  assert.ok(s1.throttledStreak >= 1);
  const drainsBefore = drainCount;
  await auto.tick();
  assert.ok(drainCount > drainsBefore, 'drain() must still run during rate-limit planning backoff');
});

test('P1: models findModelOption falls back across effort and nextTierSelection upgrades instead of downgrading', () => {
  const project = {
    config: {
      models: { default: { provider: 'openai', model: 'gpt-5' } },
      modelOptions: [
        { id: 'cheap', provider: 'openai', model: 'gpt-5-mini', pricePerMTokIn: 0.2, pricePerMTokOut: 0.6 },
        { id: 'mid', provider: 'openai', model: 'gpt-5', pricePerMTokIn: 2, pricePerMTokOut: 8 },
        { id: 'high', provider: 'openai', model: 'gpt-5-pro', pricePerMTokIn: 10, pricePerMTokOut: 30 },
      ],
    },
  };
  const opt = findModelOption(project, { provider: 'openai', model: 'gpt-5', reasoningEffort: 'max' });
  assert.equal(opt?.id, 'mid');
  const priced = costOfUsage(project, { provider: 'openai', model: 'gpt-5', reasoningEffort: 'max' }, { inputTokens: 1_000_000, outputTokens: 0 });
  assert.equal(priced.priced, true);
  assert.equal(priced.usd, 2);

  const upgraded = nextTierSelection(project, { provider: 'openai', model: 'gpt-5', reasoningEffort: 'high' });
  assert.equal(upgraded?.model, 'gpt-5-pro', 'nextTierSelection must upgrade to tier 3, not downgrade to tier 1');

  const resolved = resolveModelSelection({}, project, { model: { reasoningEffort: 'high' } }, 'worker');
  assert.equal(resolved.provider, 'openai');
  assert.equal(resolved.model, 'gpt-5');
  assert.equal(resolved.reasoningEffort, 'high');
});

test('P1/P2: profiler finite(), node-traces maxFiles/stopAfter, sandbox-state clean retry, dag cache/query, payload elapsedMs, and webhook SSRF', async (t) => {
  const index = buildTraceIndex({
    traceId: 'tr-1',
    name: 'test.json',
    events: [
      { ph: 'X', name: 'kernel_a', cat: 'kernel', pid: 1, tid: 1, ts: 1000, dur: 200 },
      { ph: 'X', name: 'kernel_b', cat: 'kernel', pid: 1, tid: 1, ts: 1500, dur: 300 },
    ],
  });
  const tl = queryTimeline(index, { from: null, to: '' });
  assert.equal(tl.spans.length, 2);

  const dir = await mkdtemp(path.join(tmpdir(), 'mi-traces-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (let i = 0; i < 6; i += 1) await writeFile(path.join(dir, `img_${i}.png`), 'x');
  await writeFile(path.join(dir, 'trace_1.json.gz'), 'x');
  const scan = await listNodeTraces(dir, { maxFiles: 3 });
  assert.equal(scan.truncated, true);

  const basePermitNode = {
    id: 'n-sbx', projectId: 'p-sbx', status: 'planned', currentAttempt: 1, sessionId: 's-1',
    execution: { driver: 'dsh', sandboxProfile: 'pclab27' },
    admission: { broker: 'sandbox-admission', projectId: 'p-sbx', nodeId: 'n-sbx', profile: 'pclab27', forAttempt: 2, leaseId: 'l-2', launchGeneration: 'g-2' },
    claim: { broker: 'sandbox-admission', leaseId: 'l-2', decisionId: 'd-2' },
    hostBudgetReservation: {
      state: 'bound', effectStarted: false, brokerId: 'sandbox-admission',
      forAttempt: 2, baseAttempt: 1, baseSessionId: 's-1',
      bound: { brokerId: 'sandbox-admission', leaseId: 'l-2', launchGeneration: 'g-2' },
    },
  };
  assert.equal(unusedSandboxPermit({
    ...basePermitNode,
    sandbox: { backend: 'opensandbox', profile: 'pclab27', state: 'released', attempt: 1, verifiedClean: true, operations: { op1: { state: 'completed' } } },
  }), true);
  assert.equal(unusedSandboxPermit({
    ...basePermitNode,
    sandbox: { backend: 'opensandbox', profile: 'pclab27', state: 'cleanup_unresolved', attempt: 1, verifiedClean: false, operations: {} },
  }), false);

  const cache = createDiffCache({ maxProjects: 4, maxCachedNodes: 5 });
  cache.diff('p1', [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }], 1);
  const nextDiff = cache.diff('p1', [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }], 2, 1);
  assert.notEqual(nextDiff.code, 'diff_unavailable');
  const q = queryDag({
    nodes: [{ id: 'n1', status: 'failed', title: 'T', error: { code: 'oom', message: 'CUDA out of memory' } }],
    filter: { text: 'out of memory' },
  });
  assert.equal(q.nodes.length, 1);

  const payload = buildContextPayload({
    project: { id: 'p1', name: 'P', config: { auto: { maxWallClockMs: 3_600_000 } }, autoState: { status: 'running', startedAt: 1000, activeWallMs: 5000 } },
    nodes: [],
    now: 11_000,
  });
  assert.ok(payload.budget.elapsedMs >= 5000);

  assert.equal(validateWebhookUrl('http://169.254.169.254/latest/meta-data/', { allowPrivateNetwork: true }).ok, false);
  assert.equal(validateWebhookUrl('http://[::ffff:169.254.169.254]/', { allowPrivateNetwork: true }).ok, false);
  assert.equal(validateWebhookUrl('http://metadata.google.internal/computeMetadata/v1/', { allowPrivateNetwork: true }).ok, false);
  assert.equal(validateWebhookUrl('http://127.0.0.1:8080/hook').ok, false);
  assert.equal(validateWebhookUrl('http://127.0.0.1:8080/hook', { allowPrivateNetwork: true }).ok, true);
  assert.equal(validateWebhookUrl('https://open.feishu.cn/open-apis/bot/v2/hook/abc').ok, true);
});

test('Live-HW: DTK-26.04 hy-smi --showpids blank 0-VRAM KFD + GPUID lines and pre-effect HOST_EFFECTS_UNCONFIRMED cold recovery', async () => {
  const { execFileSync } = await import('node:child_process');
  const { HYGON_SHOWPIDS_PARSER } = await import('../host/fleet-cleanup.js');
  const { isPreEffectRestartGate, localRecoveryCandidate, LOCAL_DCU_CHECK } = await import('../host/runtime/local-device-recovery.js');

  const dtk26Output = [
    '================================= System Management Interface ==================================',
    'PIDs for KFD processes:',
    'PID: 3744726',
    '\tPASID: 32770',
    '\tHCU Node(Include CPU sort): [\x278\x27] ',
    '\tHCU Index: [\x270\x27] ',
    '\tGPUID: [\x2722078\x27] ',
    '\tPCI BUS: [\x270000:09:00.0\x27] ',
    '\tVRAM USED(MiB): 2078',
    'PID: 4177857',
    '\tPASID: 32769',
    '\tHCU Node(Include CPU sort): ',
    '\tHCU Index: ',
    '\tGPUID: ',
    '\tPCI BUS: ',
    '\tVRAM USED(MiB): 0',
    '\tVRAM USED(%): inf',
    '======================================== End of SMI Log ========================================',
  ].join('\n');
  const pyParse = HYGON_SHOWPIDS_PARSER + '\nimport sys, json\nprint(json.dumps(sorted(_hygon_parse(sys.stdin.read()))))\n';
  const busy = JSON.parse(execFileSync('python3', ['-c', pyParse], { input: dtk26Output, encoding: 'utf8' }).trim());
  assert.deepEqual(busy, [0], 'GPUID 22078 must not pollute HCU indices and 0-VRAM blank KFD block must parse cleanly');

  const pyIdle = LOCAL_DCU_CHECK + '\nimport sys\npci=lambda i: "0000:09:00.0" if i == 0 else "0000:b5:00.0"\nprint(idle(sys.stdin.read(), {5}, {3744726}, pci))\n';
  const isIdle = execFileSync('python3', ['-c', pyIdle], { input: dtk26Output, encoding: 'utf8' }).trim();
  assert.equal(isIdle, 'True', 'unrelated 0-VRAM KFD block must not fail open_pids check for other PIDs');

  const preEffectNode = {
    id: 'n-0013', projectId: 'prj-1', status: 'failed', currentAttempt: 1, sessionId: 'sess-1',
    execution: { driver: 'dsh' },
    attempts: [{ index: 1, attempt: 1, sessionId: 'sess-1', status: 'failed', endedAt: 200 }],
    claim: { broker: 'local-pool', leaseId: 'local-832a035c', decisionId: 'dec-1' },
    lease: { leaseId: 'local-832a035c', broker: 'local-pool', physicalDevices: [5], physicalInventory: [{ index: 5 }] },
    hostBudgetReservation: { brokerId: 'local-pool', state: 'bound', effectStarted: false, forAttempt: 1, bound: { brokerId: 'local-pool', leaseId: 'local-832a035c' } },
    hostBudgetGate: { attempt: 1, sessionId: 'sess-1', code: 'HOST_EFFECTS_UNCONFIRMED', at: 150 },
    termination: { kind: 'restart', verifiedClean: false, reconciledAfterRestart: true },
  };
  assert.equal(isPreEffectRestartGate(preEffectNode), true);
  assert.equal(localRecoveryCandidate(preEffectNode), true);
  // Active/post-effect gate must still stay blocked!
  assert.equal(isPreEffectRestartGate({ ...preEffectNode, hostBudgetReservation: { ...preEffectNode.hostBudgetReservation, effectStarted: true } }), false);
});

// ===========================================================================
// Pass 2 Whole-Codebase Audit Regression Tests (P0 / P1 / Core P2)
// ===========================================================================

test('Pass2-P0-1: sandbox-runtime onSessionEvent avoids kernel node/activity writes; reconciliation allows status/read/write unknown ops', async () => {
  let commits = 0;
  const sbx = createSandboxRuntime({
    ctx: {},
    store: {
      listProjects: () => [],
      listNodes: () => [],
      getProject: () => null,
      getNode: () => null,
      withProjectLock: async (_id, fn) => fn(),
      withWritePermit: async (_id, fn) => fn(),
    },
    kernel: { executor: { commit: async () => { commits += 1; return { ok: true }; } } },
    backend: {},
  });
  sbx.onSessionEvent('p1', 'n1', { type: 'tool/call' });
  assert.equal(commits, 0, 'in-flight sandbox activity must stay in memory and never bump node.rev');

  const rec = await import('../host/sandbox-reconciliation.js');
  const src = await readFile(new URL('../host/sandbox-reconciliation.js', import.meta.url), 'utf8');
  for (const kind of ['status', 'read', 'write', 'exec', 'collect']) {
    assert.ok(src.includes(`'${kind}'`), `sandbox-reconciliation must recognize ${kind} as reviewable unknown op`);
  }
  assert.ok(rec);
});

test('Pass2-P0-2: host-budget node-level CAS ignores sibling project.revision bumps; coldDeviceGuard handles null record & CPU-only restart gate (n-0006)', async () => {
  const { createHostBudget } = await import('../host/dispatch/host-budget.js');
  const { createHostBudgetWriter } = await import('../host/dispatch/host-budget-writer.js');
  const { createHostAdmission } = await import('../host/dispatch/host-admission.js');
  const { createDeviceLedger } = await import('../host/dispatch/physical-devices.js');
  const { isPreEffectRestartGate, localRecoveryCandidate } = await import('../host/runtime/local-device-recovery.js');

  const store = await openStore(storeContext(memoryDomain(), { kernel: { hotEvents: 1000 } }));
  const kernel = createKernel({ store });
  try {
    await kernel.executor.bootstrapProject('p', {
      id: 'p', name: 'cas-test', revision: 0, mode: 'manual',
      config: { maxRunningNodes: 2, resourcePools: { gpu: 2 }, nodeTimeoutMinutes: 10 },
      counters: { eventSeq: 0, nextNodeSeq: 3, nodes: 0, cycles: 0 },
      createdAt: 1, updatedAt: 1,
    }, {
      actor: { kind: 'system', id: 'test' },
      mutations: [
        { op: 'node.create', node: { id: 'n1', projectId: 'p', status: 'planned', title: 'n1', prompt: 'n1', needs: { gpu: 1 }, timestamps: { createdAt: 1 } } },
        { op: 'node.create', node: { id: 'n2', projectId: 'p', status: 'planned', title: 'n2', prompt: 'n2', needs: {}, timestamps: { createdAt: 2 } } },
      ],
    });
    kernel.load('p');
    const budget = createHostBudget({
      readProject: (id) => store.getProject(id),
      readNodes: (id) => store.listNodes(id),
      readNode: (pid, nid) => store.getNode(pid, nid),
      commitReservation: createHostBudgetWriter({ store, kernel }),
    });
    const res = await budget.reserve({ projectId: 'p', nodeId: 'n1', brokerId: 'local-pool', requestId: 'req-p2-1', resources: { gpu: 1 }, amount: 1, forAttempt: 1 });
    assert.equal(res.status, 'granted');
    // Sibling node n2 commits a mutation, advancing project.revision
    const siblingMut = await kernel.executor.commit('p', {
      actor: { kind: 'system', id: 'test' },
      causeId: 'sibling',
      mutations: [{ op: 'node.update', nodeId: 'n2', set: { title: 'n2-edited' } }],
    });
    assert.equal(siblingMut.ok, true);
    // n1's bind and markExternal must NOT fail stale from sibling's project.revision bump!
    const bound = await budget.bind(res.token, { brokerId: 'local-pool', leaseId: 'L-n1' });
    assert.equal(bound.ok, true, JSON.stringify(bound));
    const ext = await budget.markExternal(res.token);
    assert.equal(ext.ok, true, JSON.stringify(ext));

    // coldDeviceGuard must not throw when node has no hostBudgetReservation
    const admission = createHostAdmission({
      store, kernel, budget,
      brokersFor: async () => new Map(),
      start: async () => ({ startOutcome: { status: 'started' } }),
    });
    const guardNull = await admission.coldDeviceGuard({ id: 'n2', projectId: 'p', status: 'failed' });
    assert.equal(guardNull, false);

    // Exact replica of live server 27 prj-26e66296 / n-0006 (CPU-only merge node)
    const cpuOnlyNode = {
      id: 'n-0006', projectId: 'p', status: 'failed', currentAttempt: 1, sessionId: 'sess-cpu',
      needs: {},
      execution: { driver: 'dsh' },
      attempts: [{ index: 1, attempt: 1, sessionId: 'sess-cpu', status: 'failed', endedAt: 200 }],
      claim: { broker: 'local-pool', leaseId: 'local-a1b2c3d4', decisionId: 'dec-cpu' },
      lease: { leaseId: 'local-a1b2c3d4', broker: 'local-pool', projectId: 'p', nodeId: 'n-0006', resources: {}, devicePolicy: { allowedPhysicalDevices: [5], physicalDevices: [5] }, physicalDevices: [], physicalInventory: [] },
      hostBudgetReservation: {
        reservationId: 'res-cpu-1', brokerId: 'local-pool', state: 'bound', effectStarted: false,
        forAttempt: 1, resources: {},
        bound: { brokerId: 'local-pool', leaseId: 'local-a1b2c3d4', attempt: 1, sessionId: 'sess-cpu' },
      },
      hostBudgetGate: { attempt: 1, sessionId: 'sess-cpu', code: 'HOST_EFFECTS_UNCONFIRMED', at: 150 },
      termination: { kind: 'restart', verifiedClean: false, reconciledAfterRestart: true },
    };
    assert.equal(isPreEffectRestartGate(cpuOnlyNode), true, 'CPU-only bound pre-effect restart gate must be recognized');
    assert.equal(localRecoveryCandidate(cpuOnlyNode), true, 'CPU-only node must qualify for local recovery');
    const cpuLedger = createDeviceLedger({ readOwners: () => [{ projectId: 'p', nodeId: 'n-0006', leaseId: 'local-a1b2c3d4', physicalDevices: [] }] });
    assert.equal(cpuLedger.exclusiveColdOwner(cpuOnlyNode.lease), true, 'exclusiveColdOwner must accept CPU-only lease');
  } finally {
    kernel.dispose();
    await store.close();
  }
});

test('Pass2-P0-3: gpu-job enforces sandbox/cpuOnly/node_lifetime/session ownership, scrubs secrets, and kills on lost cluster lease', async () => {
  const { createDeviceLedger } = await import('../host/dispatch/physical-devices.js');
  const tmp = await mkdtemp(path.join(tmpdir(), 'mirl-gpujob-p2-'));
  try {
    const project = {
      id: 'p-gpu',
      repo: { path: tmp },
      config: { gpuMode: 'on_demand', workerSandboxMode: 'workspace-write', resourcePools: { gpu: 1 } },
    };
    const node = {
      id: 'n1', projectId: 'p-gpu', status: 'running', sessionId: 'sess-owner',
      git: { worktreePath: tmp },
      gpuJobs: [],
    };
    const nodesMap = new Map([[node.id, node]]);
    const store = {
      getProject: () => project,
      getNode: (_pid, nid) => nodesMap.get(nid) ?? null,
      listProjects: () => [project],
      listNodes: () => [...nodesMap.values()],
      withProjectLock: async (_id, fn) => fn(),
      withWritePermit: async (fn) => fn(),
    };
    const kernel = {
      executor: {
        commitLocked: async (_pid, spec) => {
          for (const m of spec?.mutations ?? []) {
            if (m.op === 'node.create' && m.node) {
              nodesMap.set(m.node.id, structuredClone(m.node));
              if (m.counters) project.counters = { ...(project.counters ?? {}), ...m.counters };
            } else if (m.op === 'node.put' && m.node) {
              nodesMap.set(m.nodeId ?? m.node.id, structuredClone(m.node));
            }
          }
          return { ok: true };
        },
      },
    };
    const ledger = createDeviceLedger({ readOwners: () => [] });
    const runner = createGpuJobRunner({ store, kernel, deviceLedger: ledger });

    // 1. read-only sandbox rejected
    project.config.workerSandboxMode = 'read-only';
    await assert.rejects(
      () => runner.runGpuJob('p-gpu', 'n1', { command: 'echo hi' }, { agent: { session: { id: 'sess-owner' } } }),
      (e) => e.code === 'forbidden',
    );
    project.config.workerSandboxMode = 'workspace-write';

    // 2. cpuOnly node rejected
    node.cpuOnly = true;
    await assert.rejects(
      () => runner.runGpuJob('p-gpu', 'n1', { command: 'echo hi' }, { agent: { session: { id: 'sess-owner' } } }),
      (e) => e.code === 'invalid_state' || e.code === 'forbidden',
    );
    node.cpuOnly = false;

    // 3. node_lifetime mode rejected
    project.config.gpuMode = 'node_lifetime';
    await assert.rejects(
      () => runner.runGpuJob('p-gpu', 'n1', { command: 'echo hi' }, { agent: { session: { id: 'sess-owner' } } }),
      (e) => e.code === 'invalid_state' || e.code === 'forbidden',
    );
    project.config.gpuMode = 'on_demand';

    // 4. Fail-closed session ownership for agent caller missing or mismatched sessionId
    await assert.rejects(
      () => runner.runGpuJob('p-gpu', 'n1', { command: 'echo hi' }, { agent: { session: { id: 'sess-other' } } }),
      (e) => e.code === 'forbidden',
    );
    await assert.rejects(
      () => runner.runGpuJob('p-gpu', 'n1', { command: 'echo hi' }, { agent: {} }),
      (e) => e.code === 'forbidden',
    );

    // 5. Secret env scrubbing
    process.env.OPENAI_API_KEY = 'sk-secret-must-not-leak';
    process.env.DEEPSEEK_API_KEY = 'ds-secret-must-not-leak';
    process.env.DSH_TEST_SECRET = 'dsh-secret-must-not-leak';
    try {
      const res = await runner.runGpuJob(
        'p-gpu',
        'n1',
        { command: 'printf "%s|%s|%s" "${OPENAI_API_KEY:-}" "${DEEPSEEK_API_KEY:-}" "${DSH_TEST_SECRET:-}"' },
        { agent: { session: { id: 'sess-owner' } } },
      );
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.stdoutTail, '||', 'Host API secrets must be scrubbed from gpu_job_run env');
    } finally {
      delete process.env.OPENAI_API_KEY;
      delete process.env.DEEPSEEK_API_KEY;
      delete process.env.DSH_TEST_SECRET;
    }

    // 6. Cluster renew returning lost terminates job immediately
    let releasedLease = null;
    const lostCluster = {
      enabled: true,
      acquire: async () => ({ status: 'granted', lease: { leaseId: 'cl-lost-1', deviceIds: ['gpu:0'] } }),
      renew: async () => ({ status: 'lost', reason: 'expired' }),
      release: async (id) => { releasedLease = id; return { status: 'released' }; },
      getStatus: () => ({ devices: [{ id: 'gpu:0' }] }),
    };
    project.config.executionMode = 'cluster';
    const clusterRunner = createGpuJobRunner({ store, kernel, cluster: lostCluster, deviceLedger: ledger, renewIntervalMs: 50 });
    const lostRes = await clusterRunner.runGpuJob(
      'p-gpu',
      'n1',
      { command: 'sleep 10', timeoutSeconds: 10 },
      { agent: { session: { id: 'sess-owner' } } },
    );
    assert.equal(lostRes.ok, false);
    assert.equal(releasedLease, 'cl-lost-1');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Pass2-P0-4: agent-tool schema parity, arbitrate string enum, built-in non-proposer experts & expired invites', async () => {
  const { AGENT_TOOL_PARAMETERS } = await import('../host/agent-tool.js');
  const ACTION_ENUM = AGENT_TOOL_PARAMETERS.properties.action.enum;
  const { ACTION_CATALOG } = await import('../host/kernel/policy.js');
  const { EXPERT_DESCRIPTORS } = await import('../host/experts/registry.js');
  const { resolveRoster, expertProposes, expertSchemaFor } = await import('../host/experts/activation.js');

  assert.equal(AGENT_TOOL_PARAMETERS.properties.resolution.type, 'string');
  assert.ok(AGENT_TOOL_PARAMETERS.properties.resolution.enum.includes('keep_current'));
  assert.ok(AGENT_TOOL_PARAMETERS.properties.notifications);
  assert.ok(AGENT_TOOL_PARAMETERS.properties.deliveryBranchName);
  assert.ok(AGENT_TOOL_PARAMETERS.properties.writeManifest);
  assert.ok(ACTION_ENUM.includes('retention_plan'));
  assert.equal(ACTION_CATALOG.retention_plan, 'read');

  for (const [id, desc] of Object.entries(EXPERT_DESCRIPTORS)) {
    assert.ok(typeof desc.template === 'string' && desc.template.length > 0, `EXPERT_DESCRIPTORS[${id}] missing template`);
    if (desc.mayCreate === false) {
      assert.equal(expertProposes(desc), false, `non-creating expert ${id} must never propose nodes`);
      assert.notEqual(expertSchemaFor(desc).title, 'ProposalPass');
    }
  }

  const now = 1_000_000;
  const roster = resolveRoster({
    id: 'p',
    config: {
      experts: [
        { id: 'lab-reviewer', status: 'active', lens: 'numerical-stability' },
        { id: 'lab-curator', status: 'active', temporary: true, expiresAt: now - 1 },
      ],
    },
  }, { now });
  const reviewer = roster.find((e) => e.id === 'lab-reviewer');
  assert.ok(reviewer);
  assert.equal(reviewer.lens, 'numerical-stability');
  assert.equal(roster.find((e) => e.id === 'lab-curator'), undefined, 'expired temporary invite must be skipped');
});

test('Pass2-P1-1: notifier blocks IPv6 NAT64, IPv4-compat, IPv4-translated, AWS IMDSv2, 6to4, Teredo, zone-ID, and 198.18/192.0.0 SSRF', async () => {
  const blocked = [
    'http://[64:ff9b::169.254.169.254]/latest/meta-data/',
    'http://[::169.254.169.254]/',
    'http://[::ffff:0:169.254.169.254]/',
    'http://[fd00:ec2::254]/latest/meta-data/',
    'http://[2002:a9fe:a9fe::1]/',
    'http://[2001:0000:4136:e378:8000:63bf:3fff:fdd2]/',
    'http://[fe80::1%25eth0]/',
    'http://192.0.0.1/',
    'http://198.18.0.1/',
  ];
  for (const url of blocked) {
    const check = await validateWebhookUrl(url);
    assert.equal(check.ok, false, `SSRF must block ${url}`);
  }
});

test('Pass2-P1-2: config cycleTimeoutMs:0 + profileId + default:null, lazy model selection, and store changesSince exclusive', async () => {
  const cfg = normalizeConfig({
    auto: { cycleTimeoutMs: 0 },
    models: { default: { profileId: 'prof-1', provider: 'openai', model: 'gpt-5', effort: 'high' } },
  });
  assert.equal(cfg.auto.cycleTimeoutMs, 0);
  assert.equal(cfg.models.default.profileId, 'prof-1');

  const cleared = normalizeConfig({ models: { default: null } }, cfg);
  assert.equal(cleared.models.default, undefined);

  // Lazy resolveModelSelection: stale profileId in default must not break valid node override
  const ctx = {
    config: { providers: [{ id: 'p1', models: [{ id: 'm1', efforts: ['low', 'high'] }] }] },
  };
  const proj = {
    config: {
      models: {
        default: { profileId: 'nonexistent-profile' },
        roles: { worker: { provider: 'p1', model: 'm1', reasoningEffort: 'high' }, merge: { reasoningEffort: 'low' } },
      },
    },
  };
  const nodeSel = resolveModelSelection(ctx, proj, { model: { provider: 'p1', model: 'm1' } }, 'worker');
  assert.equal(nodeSel.provider, 'p1');
  assert.equal(nodeSel.model, 'm1');
  const mergeSel = resolveModelSelection(ctx, proj, null, 'merge');
  assert.equal(mergeSel.provider, 'p1');
  assert.equal(mergeSel.model, 'm1');
  assert.equal(mergeSel.reasoningEffort, 'low');

  // store.changesSince(projectId, N) must not re-emit rev-N nodes when rev N+1 is project-level
  const store = await openStore(storeContext(memoryDomain(), { kernel: { hotEvents: 1000 } }));
  try {
    await store.saveProject({ id: 'p', revision: 0, counters: { eventSeq: 0 }, config: {}, createdAt: 1, updatedAt: 1 });
    await store.saveNode('p', { id: 'n1', projectId: 'p', status: 'planned', title: 'n1', rev: 1, timestamps: { createdAt: 1 } });
    await store.saveProject({ id: 'p', revision: 1, counters: { eventSeq: 1 }, config: {}, createdAt: 1, updatedAt: 2 });
    await store.saveProject({ id: 'p', revision: 2, counters: { eventSeq: 2 }, config: { mode: 'paused' }, createdAt: 1, updatedAt: 3 });
    const delta = store.changesSince('p', 1);
    assert.equal(delta.revision, 2);
    assert.equal(delta.changed.length, 0, 'rev-1 node must not be re-emitted for since=1');
  } finally {
    await store.close();
  }
});

test('Pass2-P1-3: claims humanDirect & C7 textContains cap, status.js string deferUntil, metrics read-only snapshot, profiler non-trace rejection, and git delivery guards', async () => {
  const { buildStatusFacts } = await import('../host/observability/status.js');
  const { createMetricsCollector, computeProjectMetrics } = await import('../host/observability/metrics.js');
  const { parseTraceDocument } = await import('../host/profiler/trace.js');

  const nodes = [{ id: 'n1', title: 'alpha beta gamma delta', status: 'completed', summary: 'a b c d e f g h i j k l m n o p q r s t u v w x y z' }];
  const forged = gateClaimAction('delete_project', { total: 0, failed: 0 }, {
    humanDirect: true,
    humanConfirmed: true,
    actor: { kind: 'agent', id: 'worker-1' },
  });
  assert.equal(forged.ok, false, 'agent actor must not bypass claims via humanDirect');

  const manySubstrings = Array.from({ length: 22 }, (_, i) => ({
    predicate: 'textContains',
    nodeId: 'n1',
    field: 'summary',
    text: String.fromCharCode(97 + i),
  }));
  const ver = verifyClaims(manySubstrings, nodes);
  assert.equal(ver.ok, true);
  assert.equal(ver.total, 1, '22 substrings on same (nodeId, field) must only credit 1 independent citation');

  const facts = buildStatusFacts({
    project: { id: 'p', revision: 1, mode: 'manual', config: {} },
    nodes: [{ id: 'n1', status: 'planned', deferUntil: String(Date.now() + 60_000), timestamps: { createdAt: 1 } }],
    now: Date.now(),
  });
  assert.ok(facts);

  const mc = createMetricsCollector();
  const emptySnap = mc.snapshot('does-not-exist');
  assert.equal(emptySnap.snapshotBytes.count, 0);
  mc.recordSnapshot('p1', 4321);
  assert.equal(mc.snapshot('p1').snapshotBytes.last, 4321);
  const pm = computeProjectMetrics({
    project: { id: 'p1', revision: 1, config: {} },
    nodes: [],
    runs: [{ id: 'r1', role: 'advisor', inputBytes: 4321, tokens: 120, startedAt: 1 }],
    cycles: [],
    collector: mc,
  });
  assert.equal(pm.advisorInput?.lastBytes, 4321);

  assert.throws(
    () => parseTraceDocument(JSON.stringify([{ hello: 'world' }])),
    (e) => e.code === 'trace_invalid_json',
  );

  const tmp = await mkdtemp(path.join(tmpdir(), 'mirl-git-p2-'));
  try {
    spawnSync('git', ['init', '-b', 'main'], { cwd: tmp });
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmp });
    spawnSync('git', ['config', 'user.name', 'Test'], { cwd: tmp });
    await writeFile(path.join(tmp, 'a.txt'), 'v1\n');
    spawnSync('git', ['add', '.'], { cwd: tmp });
    spawnSync('git', ['commit', '-m', 'init'], { cwd: tmp });
    const git = createGitEngine({ ctx: {} });
    await assert.rejects(
      () => git.deliverBranchToMain(tmp, 'exp/n1', { targetBranch: 'main', deliveryBranchName: 'refs-hijack' }),
      (e) => e.code === 'bad_request' || /metainfer\//.test(e.message),
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Pass2-P1-4: state-projection leanStateNode timestamps & pendingHighReview, dag-scene applyChangeDelta rev fallback, and locale zh.json', async () => {
  const { leanStateNode } = await import('../host/lab/state-projection.js');
  const vm = await import('node:vm');
  const dagSceneSrc = await readFile(new URL('../client-src/dag-scene.js', import.meta.url), 'utf8');
  const sandbox = {};
  vm.runInNewContext(dagSceneSrc + '\nthis.applyChangeDelta = applyChangeDelta;', sandbox);
  const { applyChangeDelta } = sandbox;

  const lean = leanStateNode({
    id: 'n1', status: 'planned', title: 't',
    timestamps: { createdAt: null, updatedAt: '' },
    pendingHighReview: { deadlineAt: 999999 },
  });
  assert.equal(lean.timestamps.createdAt, null);
  assert.equal(lean.timestamps.updatedAt, null);
  assert.deepEqual(lean.pendingHighReview, { deadlineAt: 999999 });

  const base = {
    nodes: [{ id: 'a', status: 'planned', title: 'alpha', rev: 1, priority: { class: 'normal' } }],
    edges: [],
  };
  const nonSummaryEdit = applyChangeDelta(base, {
    changed: [{ id: 'a', status: 'planned', title: 'alpha', rev: 2, priority: 'normal' }],
  });
  assert.equal(nonSummaryEdit, null);
  const titleEdit = applyChangeDelta(base, {
    changed: [{ id: 'a', status: 'planned', title: 'alpha-2', rev: 2, priority: 'normal' }],
  });
  assert.equal(titleEdit?.nodes?.[0]?.title, 'alpha-2');

  const zh = JSON.parse(await readFile(new URL('../locale/zh.json', import.meta.url), 'utf8'));
  assert.equal(zh.keys['dashboard.widgets'], '仪表盘组件');
});

// ===========================================================================
// Independent Reviewer Cross-Check Behavioral Regression Tests (#1 - #10)
// ===========================================================================

test('Review-1-2: gpu-job refuses disabled cluster, enforces grant validation & bidirectional ledger exclusion, and cancels/rechecks during acquire', async () => {
  const { createDeviceLedger } = await import('../host/dispatch/physical-devices.js');
  const { setTimeout: delay } = await import('node:timers/promises');
  const dir = await mkdtemp(path.join(tmpdir(), 'mirl-rev-gpu-'));
  try {
    const project = {
      id: 'p-rev-gpu',
      repo: { path: dir },
      config: normalizeConfig({ executionMode: 'cluster', gpuMode: 'on_demand', resourcePools: { gpu: 2 } }),
    };
    let node = {
      id: 'n1', projectId: 'p-rev-gpu', status: 'running', sessionId: 's1', currentAttempt: 1,
      needs: { gpu: 0 }, execution: { driver: 'dsh' }, git: { worktreePath: dir },
    };
    const store = {
      getProject: () => project,
      getNode: () => structuredClone(node),
      listProjects: () => [project],
      listNodes: () => [node],
    };
    const ledger = createDeviceLedger({ available: () => true, inspect: (i) => ({ index: i, kind: 'nvidia', rdev: 31 + i }) });
    let pins = 0, unpins = 0, released = [];
    const cluster = {
      enabled: false,
      getStatus: () => ({ enabled: true, machineId: 'box', devices: [{ id: 'box:5', physicalIndex: 5 }, { id: 'box:gpu2', physicalIndex: 2 }] }),
      acquire: async (req) => ({ status: 'granted', lease: { leaseId: 'c1', machineId: 'box', deviceIds: ['box:5'] } }),
      holdLease: () => { pins += 1; return { ok: true, release: () => { unpins += 1; } }; },
      release: async (id) => { released.push(id); return { status: 'released' }; },
    };
    const runner = createGpuJobRunner({ store, cluster, deviceLedger: ledger });
    const exec = { agent: { session: { id: 's1', agentPreset: 'lab-worker' } } };

    // 1. Disabled cluster must refuse with cluster_unavailable (never fall back to local!)
    await assert.rejects(() => runner.runGpuJob('p-rev-gpu', 'n1', { command: 'echo bad', gpu: 1 }, exec), (e) => e.code === 'cluster_unavailable');

    // 2. Enabled cluster blocked when local ledger already holds physical card 5
    cluster.enabled = true;
    assert.equal(ledger.reserve({ devicePolicy: { allowedPhysicalDevices: [5] }, amount: 1 }, 'loc-5').ok, true);
    await assert.rejects(() => runner.runGpuJob('p-rev-gpu', 'n1', { command: 'echo bad', gpu: 1 }, exec), (e) => e.code === 'gpu_busy');
    assert.equal(pins, unpins);
    assert.deepEqual(released, ['c1']);
    assert.deepEqual(ledger.heldDeviceIndices(), [5]);
    ledger.release('loc-5');

    // 3. Invalid grants (empty, duplicate, wrong host, unregistered, too few) rejected & released cleanly
    for (const [count, badIds] of [[1, []], [2, ['box:5', 'box:5']], [1, ['other:5']], [1, ['box:31']], [2, ['box:5']]]) {
      cluster.acquire = async () => ({ status: 'granted', lease: { leaseId: 'c-bad', machineId: 'box', deviceIds: badIds } });
      await assert.rejects(() => runner.runGpuJob('p-rev-gpu', 'n1', { command: 'echo bad', gpu: count }, exec), (e) => e.code === 'cluster_lease_invalid');
      assert.equal(pins, unpins);
      assert.deepEqual(runner.busyDeviceIndices(), []);
    }

    // 4. Running cluster job blocks local ledger.reserve(5) and clears on exit
    let onHold;
    const heldPromise = new Promise((r) => { onHold = r; });
    cluster.acquire = async () => ({ status: 'granted', lease: { leaseId: 'c-live', machineId: 'box', deviceIds: ['box:5'] } });
    cluster.holdLease = () => { pins += 1; onHold(); return { ok: true, release: () => { unpins += 1; } }; };
    const runP = runner.runGpuJob('p-rev-gpu', 'n1', { command: 'sleep 0.15; printf %s "$HIP_VISIBLE_DEVICES"', gpu: 1 }, exec);
    await Promise.race([heldPromise, runP]);
    assert.deepEqual(runner.busyDeviceIndices(), [5]);
    assert.equal(ledger.reserve({ devicePolicy: { allowedPhysicalDevices: [5] }, amount: 1 }, 'loc-while-cluster').ok, false);
    const okRes = await runP;
    assert.equal(okRes.ok, true);
    assert.equal(okRes.stdoutTail, '5');
    assert.deepEqual(runner.busyDeviceIndices(), []);
    assert.equal(ledger.reserve({ devicePolicy: { allowedPhysicalDevices: [5] }, amount: 1 }, 'loc-after').ok, true);
    ledger.release('loc-after');

    // 5. Deadline elapsed during acquire refuses without spawning
    cluster.holdLease = () => { pins += 1; return { ok: true, release: () => { unpins += 1; } }; };
    node.deadlineAt = Date.now() + 80;
    cluster.acquire = async () => { await delay(130); return { status: 'granted', lease: { leaseId: 'c-dl', machineId: 'box', deviceIds: ['box:5'] } }; };
    await assert.rejects(() => runner.runGpuJob('p-rev-gpu', 'n1', { command: 'echo late', gpu: 1 }, exec), (e) => e.code === 'node_deadline_elapsed');
    assert.equal(pins, unpins);
    delete node.deadlineAt;

    // 6. abortNodeJobs & attempt/session change during acquire returns count 1 and refuses without spawning
    let abortCount = 0;
    cluster.acquire = async () => {
      abortCount = runner.abortNodeJobs('p-rev-gpu', 'n1');
      node = { ...node, currentAttempt: 2, sessionId: 's2' };
      return { status: 'granted', lease: { leaseId: 'c-ab', machineId: 'box', deviceIds: ['box:5'] } };
    };
    await assert.rejects(() => runner.runGpuJob('p-rev-gpu', 'n1', { command: 'echo stale', gpu: 1 }, exec), (e) => e.code === 'gpu_job_aborted');
    assert.equal(abortCount, 1);
    assert.equal(pins, unpins);
    assert.deepEqual(runner.busyDeviceIndices(), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Review-3-4: settings-model omits untouched notifications/prompts, blocks concurrent webhook conflict, drops secret on URL change, and sends "" on prompt reset', async () => {
  const vm = await import('node:vm');
  const clientSrc = await readFile(new URL('../client.js', import.meta.url), 'utf8');
  // Verify client.js also carries notificationsBaseline & promptsBaseline
  assert.match(clientSrc, /notificationsBaseline/);
  assert.match(clientSrc, /promptsBaseline/);
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const { JSDOM } = req('jsdom');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  const prevWin = globalThis.window, prevDoc = globalThis.document;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  dom.window.__METAINFER_TEST__ = true;
  let factory;
  dom.window.__ModuleLoader__ = { load(args) { factory = args.factory; } };
  try {
    vm.runInThisContext(clientSrc, { filename: 'client.js' });
    const { settingsDraftOf, settingsConfigFromDraft } = factory(req).__testing;
    const defaults = { workerPrefix: 'def-w', advisor: 'def-a', scheduler: 'def-s' };
    const baseProject = () => ({
      id: 'p',
      config: normalizeConfig({
        executionMode: 'local',
        resourcePools: { gpu: 1 },
        prompts: { workerPrefix: 'cw', advisor: 'ca', scheduler: 'cs', merge: 'cm' },
        notifications: {
          enabled: false,
          webhooks: [
            { url: 'https://example.org/a', kind: 'generic', secret: 'sec-a' },
            { url: 'https://example.org/b', kind: 'generic', secret: 'sec-b' },
          ],
        },
      }),
    });

    // Unrelated edit omits notifications & prompts
    {
      const p = baseProject();
      const d = settingsDraftOf(p, defaults);
      d.maxNodes = '42';
      const patch = settingsConfigFromDraft(d, p, defaults, (k) => k);
      assert.equal(patch.notifications, undefined);
      assert.equal(patch.prompts, undefined);
      const next = normalizeConfig(patch, p.config);
      assert.equal(next.notifications.enabled, false);
    }

    // Same URL + kind change preserves secret, enabled:false, and second hook
    {
      const p = baseProject();
      const d = settingsDraftOf(p, defaults);
      d.webhookKind = 'feishu';
      const next = normalizeConfig(settingsConfigFromDraft(d, p, defaults, (k) => k), p.config);
      assert.equal(next.notifications.enabled, false);
      assert.equal(next.notifications.webhooks[0].secret, 'sec-a');
      assert.equal(next.notifications.webhooks[0].kind, 'feishu');
      assert.equal(next.notifications.webhooks[1].secret, 'sec-b');
    }

    // New URL does NOT inherit old secret
    {
      const p = baseProject();
      const d = settingsDraftOf(p, defaults);
      d.webhookUrl = 'https://example.net/new';
      const next = normalizeConfig(settingsConfigFromDraft(d, p, defaults, (k) => k), p.config);
      assert.equal(next.notifications.webhooks[0].secret, undefined);
      assert.equal(next.notifications.webhooks[1].secret, 'sec-b');
      assert.equal(next.notifications.enabled, false);
    }

    // Concurrent webhook change blocks active overwrite
    {
      const p = baseProject();
      const d = settingsDraftOf(p, defaults);
      d.webhookKind = 'feishu';
      p.config.notifications.webhooks[0].url = 'https://example.net/concurrent';
      assert.throws(() => settingsConfigFromDraft(d, p, defaults, (k) => k));
    }

    // Prompt restore sends "" only for restored keys and preserves untouched / concurrent prompts
    {
      const p = baseProject();
      const d = settingsDraftOf(p, defaults);
      d.workerPrefix = defaults.workerPrefix;
      p.config.prompts.advisor = 'concurrent-advisor';
      const patch = settingsConfigFromDraft(d, p, defaults, (k) => k);
      assert.deepEqual(patch.prompts, { workerPrefix: '' });
      const next = normalizeConfig(patch, p.config);
      assert.equal(next.prompts.workerPrefix, undefined);
      assert.equal(next.prompts.advisor, 'concurrent-advisor');
      assert.equal(next.prompts.merge, 'cm');
    }
  } finally {
    dom.window.close();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }
});

test('Review-5-6-7: updateProject/updateNode recover before read, atomic priority+field commit, concurrent maxDeferred lock, pre-requeue quota check, and score-only intent class preservation', async () => {
  const domain = memoryDomain();
  const ctx = storeContext(domain);
  const store = await openStore(ctx);
  const kernel = createKernel({ store });
  const runtimeCalls = [];
  const runtime = {
    isRunning: () => false,
    runningCount: () => 0,
    canExtendTimebox: () => true,
    shrinkNeeds: async () => { runtimeCalls.push('shrink'); return { ok: true }; },
    requeueWithNeeds: async () => { runtimeCalls.push('requeue'); return { ok: true }; },
  };
  const svc = createLabService({ ctx, store, kernel, git: {}, runtime, orchestrator: {}, auto: { statusOf: () => ({ status: 'idle' }) } });
  try {
    const pid = 'p-rev-567';
    await store.saveProject({
      id: pid, name: 'old', brief: 'old-brief', revision: 1, mode: 'manual',
      counters: { eventSeq: 0, nodes: 2 }, repo: {},
      config: normalizeConfig({ executionMode: 'local', resourcePools: { gpu: 4 }, maxDeferred: 1 }),
    });
    await store.saveNode(pid, {
      id: 'n1', projectId: pid, rev: 1, title: 'orig', priority: { class: 'p2' }, status: 'planned',
      prompt: 'A sufficiently long prompt', needs: { gpu: 2 }, execution: { driver: 'dsh', profile: 'dsh' },
      timeboxMs: 30 * 60_000, timestamps: { createdAt: 1 },
    });
    await store.saveNode(pid, {
      id: 'n2', projectId: pid, rev: 1, title: 'orig2', priority: { class: 'p2' }, status: 'planned',
      prompt: 'Another sufficiently long prompt', needs: { gpu: 2 }, execution: { driver: 'dsh', profile: 'dsh' },
      timeboxMs: 30 * 60_000, timestamps: { createdAt: 2 },
    });
    kernel.load(pid);

    // #5a: updateProject recovers redo tail before reading
    domain.failAfterPuts = domain.puts;
    await assert.rejects(() => svc.updateProject(pid, { name: 'new' }), /simulated crash/);
    domain.failAfterPuts = Infinity;
    const updP = await svc.updateProject(pid, { brief: 'new-brief' });
    assert.equal(updP.project.name, 'new');
    assert.equal(updP.project.brief, 'new-brief');

    // #6: rejected combined edit must not promote priority or advance revision
    const revBefore = store.getProject(pid).revision;
    await assert.rejects(() => svc.updateNode(pid, 'n1', { priority: { class: 'p0' }, prompt: 'x' }), (e) => e.code === 'bad_request');
    assert.equal(store.getNode(pid, 'n1').priority.class, 'p2');
    assert.equal(store.getProject(pid).revision, revBefore);

    // #7 + #5-7 edge: score-only edit preserves class in audit intent
    await svc.updateNode(pid, 'n1', { priority: { class: 'p0', score: 10 } }, { kind: 'human', id: 'op' });
    await svc.setNodePriority(pid, 'n1', { score: 5 }, { kind: 'human', id: 'op' });
    assert.equal(store.getProject(pid).intents.at(-1).claim.to.class, 'p0');

    // #7: concurrent deferred calls respect maxDeferred=1
    const [r1, r2] = await Promise.all([
      svc.setNodePriority(pid, 'n1', { class: 'deferred' }, { kind: 'human', id: 'op' }),
      svc.setNodePriority(pid, 'n2', { class: 'deferred' }, { kind: 'human', id: 'op' }),
    ]);
    assert.equal([r1, r2].filter((r) => r.ok).length, 1);
    assert.equal([r1, r2].find((r) => !r.ok)?.error?.code, 'max_deferred_reached');

    // #5b + pre-requeue deferred quota check on running node
    const runningNode = { ...store.getNode(pid, 'n2'), status: 'running', sessionId: 's-run', currentAttempt: 1, lease: { broker: 'local-pool' } };
    await store.saveNode(pid, runningNode);
    await assert.rejects(
      () => svc.updateNode(pid, 'n2', { needs: { gpu: 3 }, priority: { class: 'deferred' }, humanConfirmed: true }, { kind: 'human', id: 'op' }),
      (e) => e.code === 'max_deferred_reached',
    );
    assert.deepEqual(runtimeCalls, [], 'requeue must not run when deferred quota is already full');

    // #6/#7 combined race: in-flight running requeue+defer reserves the last deferred slot
    // so concurrent standalone setNodePriority(deferred) cannot steal it mid-requeue
    await store.saveNode(pid, { ...store.getNode(pid, 'n2'), status: 'planned', priority: { class: 'p2' }, lease: undefined });
    await svc.setNodePriority(pid, 'n1', { class: 'p2' }, { kind: 'human', id: 'op' });
    const runA = { ...store.getNode(pid, 'n1'), status: 'running', sessionId: 's-race', currentAttempt: 1, needs: { gpu: 2 }, lease: { broker: 'local-pool' } };
    await store.saveNode(pid, runA);
    let enteredRequeue, releaseRequeue;
    const enteredP = new Promise((r) => { enteredRequeue = r; });
    const barrierP = new Promise((r) => { releaseRequeue = r; });
    runtime.requeueWithNeeds = async (pId, nId, needs) => {
      enteredRequeue();
      await barrierP;
      const cur = structuredClone(store.getNode(pId, nId));
      cur.status = 'planned';
      delete cur.lease;
      cur.needs = needs;
      await kernel.executor.commit(pId, { actor: { kind: 'system', id: 'runtime' }, mutations: [{ op: 'node.put', node: cur }] });
      return { ok: true };
    };
    const pA = svc.updateNode(pid, 'n1', { needs: { gpu: 3 }, priority: { class: 'deferred' }, humanConfirmed: true }, { kind: 'human', id: 'op' }).then(() => 'ok', (e) => e.code);
    await enteredP;
    const pB = svc.setNodePriority(pid, 'n2', { class: 'deferred' }, { kind: 'human', id: 'op' }).then((r) => (r.ok ? 'ok' : r.error.code));
    assert.equal(await pB, 'max_deferred_reached');
    releaseRequeue();
    assert.equal(await pA, 'ok');
    assert.equal(store.listNodes(pid).filter((n) => n.priority?.class === 'deferred').length, 1);
    assert.equal(store.getNode(pid, 'n1').priority?.class, 'deferred');
  } finally {
    kernel.dispose();
    await store.close();
  }
});

test('Review-8-9-10: quota wake-up wall-clock deadline, live vs restored capped drain, and dag_walk total & both 24KB byte budget', async () => {
  const { openAttempt } = await import('../host/runtime/attempt-lifecycle.js');
  const { requestForProject } = await import('../host/dispatch/project-request.js');
  const { createQueryAndDispatch } = await import('../host/lab/query-and-dispatch.js');
  const m = 60_000;

  // #8 + #9: quota wake-up excludes overnight wait & live maxNodes drain works while restored pause stays blocked
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  let admit = false;
  const results = [];
  const auto = createAutoController({
    store,
    kernel,
    cluster: null,
    orchestrator: { step: async () => ({ created: [], started: [], errors: [] }) },
    dispatchOnce: async (pid, opts) => {
      if (!admit) return { started: 0 };
      const project = store.getProject(pid);
      const node = structuredClone(store.getNode(pid, 'n1'));
      requestForProject(project, node, null, opts);
      const now = Date.now();
      node.claim = { leaseId: 'l1' };
      const end = openAttempt(node, {
        project, lease: { leaseId: 'l1', nodeId: 'n1', projectId: pid }, now,
        sessionId: 's', anchorSessionId: 'a', selection: { provider: 'p', model: 'm' }, autoGeneration: opts.autoGeneration,
      });
      results.push({ pid, ms: end - now });
      return { started: 1 };
    },
  });
  try {
    const t0 = Date.now();
    await store.saveProject({
      id: 'p-q', name: 'q', mode: 'auto', repo: {}, revision: 0, counters: { eventSeq: 0 }, createdAt: 0, updatedAt: 0,
      config: { executionMode: 'local', maxRunningNodes: 1, maxNodes: 10, nodeTimeoutMinutes: 60, resourcePools: {}, auto: { maxCycles: 99, hardWallClockStop: true, maxWallClockMs: 60 * m } },
      autoState: { status: 'paused', pauseReason: 'quota_backoff', startedAt: t0 - 120 * m, activeWallMs: 20 * m, windowActiveWallMs: 10 * m, windowWallTracked: true, segmentStartedAt: null, resumeAt: t0 - 10, quotaResumeAt: t0 - 10 },
    });
    await store.saveNode('p-q', { id: 'n1', projectId: 'p-q', kind: 'experiment', status: 'planned', title: 'w', priority: { class: 'p2', score: 0 }, needs: {}, timestamps: { createdAt: 1 } });
    admit = true;
    await auto.tick();
    assert.ok(Math.abs(results[0].ms - 50 * m) < 3000, `expected ~50m remaining after quota wake, got ${results[0]?.ms}`);

    // #8b: awaitingConfirmation -> notifyChange wakeup syncs running segment and clamps attempt to remaining window (<=5m, not 60m)
    await store.saveProject({
      id: 'p-wait', name: 'wait', mode: 'auto', repo: {}, revision: 0, counters: { eventSeq: 0 }, createdAt: 0, updatedAt: 0,
      config: { executionMode: 'local', maxRunningNodes: 1, maxNodes: 10, nodeTimeoutMinutes: 60, resourcePools: {}, auto: { maxCycles: 99, hardWallClockStop: true, maxWallClockMs: 5 * m, maxTotalWallClockMs: 10 * m } },
    });
    await store.saveNode('p-wait', { id: 'n1', projectId: 'p-wait', kind: 'experiment', status: 'proposed', title: 'w', priority: { class: 'p2', score: 0 }, needs: {}, timestamps: { createdAt: 1 } });
    admit = false;
    await auto.start('p-wait');
    await auto.tick();
    assert.equal(auto.statusOf('p-wait').pauseReason, 'awaitingConfirmation');
    const origWaitGen = auto.statusOf('p-wait').startedAt;
    await store.saveNode('p-wait', { id: 'n1', projectId: 'p-wait', kind: 'experiment', status: 'planned', title: 'w', priority: { class: 'p2', score: 0 }, needs: {}, timestamps: { createdAt: 1 } });
    admit = true;
    auto.notifyChange('p-wait');
    await auto.tick();
    const waitEntry = results.find((r) => r.pid === 'p-wait');
    assert.equal(auto.statusOf('p-wait').startedAt, origWaitGen);
    assert.equal(store.getProject('p-wait').autoState.status, 'running');
    assert.ok(waitEntry && waitEntry.ms <= 5 * m && waitEntry.ms > 5 * m - 3000, `expected <=5m after approval wakeup, got ${waitEntry?.ms}`);

    // #9: live maxNodes drain dispatches backlog, stop blocks old generation, restored pause does not drain
    await store.saveProject({
      id: 'p-cap', name: 'cap', mode: 'auto', repo: {}, revision: 0, counters: { eventSeq: 0 }, createdAt: 0, updatedAt: 0,
      config: { executionMode: 'local', maxRunningNodes: 1, maxNodes: 1, nodeTimeoutMinutes: 60, resourcePools: {}, auto: { maxCycles: 99, hardWallClockStop: true, maxWallClockMs: 60 * m } },
    });
    await store.saveNode('p-cap', { id: 'n1', projectId: 'p-cap', kind: 'experiment', status: 'planned', title: 'w', priority: { class: 'p2', score: 0 }, needs: {}, timestamps: { createdAt: 1 } });
    admit = false;
    await auto.start('p-cap');
    await auto.tick();
    assert.equal(auto.statusOf('p-cap').pauseReason, 'maxNodes');
    const gen = auto.statusOf('p-cap').startedAt;
    admit = true;
    results.length = 0;
    await auto.tick();
    assert.equal(results.filter((r) => r.pid === 'p-cap').length, 1);
    await auto.stop('p-cap');
    assert.throws(() => requestForProject(store.getProject('p-cap'), store.getNode('p-cap', 'n1'), null, { autoGeneration: gen }), { code: 'auto_stopped' });
  } finally {
    auto.dispose();
    kernel.dispose();
    await store.close();
  }

  // #10: dag_walk down and both agree on total=reachable & stay <= 24576 with exact stabilized bytes.used
  const proj = { id: 'p-dag', revision: 1 };
  const nodes = Array.from({ length: 401 }, (_, i) => ({
    id: i ? `n-${i}` : 'root', status: 'planned', title: 'x'.repeat(102),
    ...(i ? { parentId: 'root', parentIds: ['root'] } : { parentId: 'parent', parentIds: ['parent'] }),
    timestamps: { createdAt: i },
  }));
  nodes.push({ id: 'parent', status: 'completed', title: 'y'.repeat(102), timestamps: { createdAt: 0 } });
  const { dagWalkAction } = createQueryAndDispatch({ requireProject: () => proj, store: { getProject: () => proj, listNodes: () => nodes } });
  const down = dagWalkAction('p-dag', { from: 'root', depth: 2, direction: 'down' });
  const both = dagWalkAction('p-dag', { from: 'root', depth: 2, direction: 'both' });
  assert.equal(down.truncated.total, 400);
  assert.equal(down.truncated.discovered, 401);
  const bothBytes = Buffer.byteLength(JSON.stringify(both), 'utf8');
  assert.ok(bothBytes <= 24576, `bothBytes ${bothBytes} exceeded 24576`);
  assert.equal(both.truncated.bytes.used, bothBytes);
});

test('Review-11: unconfirmed stop retains cluster lease/slot until confirmed stop or natural settlement (including during-start and settled-throw)', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { createClusterAdmin } = await import('../host/cluster.js');
  const { createRuntime } = await import('../host/runtime.js');
  const { createHostBudget } = await import('../host/dispatch/host-budget.js');
  const { createHostBudgetWriter } = await import('../host/dispatch/host-budget-writer.js');
  const { createBudgetBroker } = await import('../host/dispatch/budget-broker.js');
  const { createClusterBroker } = await import('../host/dispatch/brokers.js');
  const { createHostAdmission } = await import('../host/dispatch/host-admission.js');
  const { createJsonFileDomain } = await import('../scripts/lib/json-file-domain.mjs');

  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-r11-'));
  const origFetch = globalThis.fetch;
  try {
    for (const way of ['retry', 'natural', 'settled', 'during-start', 'during-dispose']) {
      const dir = path.join(root, way);
      fs.mkdirSync(dir, { recursive: true });
      const configPath = path.join(dir, 'cluster.json');
      fs.writeFileSync(configPath, JSON.stringify({
        enabled: true, role: 'client', instanceId: `r11-${way}`, machineId: 'm1',
        devices: [{ id: 'gpu0' }], url: 'http://r11.invalid', claimDir: dir, heartbeatMs: 60_000,
      }));
      const activeLeases = new Map();
      let releases = 0;
      let seq = 0;
      globalThis.fetch = async (url, opts) => {
        const parsed = new URL(url);
        let data = {};
        if (parsed.pathname === '/v1/acquire') {
          const lease = { leaseId: `r11-l-${++seq}`, holderId: `r11-${way}`, machineId: 'm1', deviceIds: ['gpu0'] };
          activeLeases.set(lease.leaseId, lease);
          data = { status: 'granted', lease };
        } else if (parsed.pathname === '/v1/status') {
          data = { leases: [...activeLeases.values()] };
        } else if (parsed.pathname === '/v1/release') {
          const body = opts?.body ? JSON.parse(opts.body) : {};
          releases += 1;
          const had = activeLeases.delete(body.leaseId);
          data = { status: 'released', already: !had };
        }
        return Response.json({ ok: true, data });
      };
      const store = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'domain.json')), {
        kernel: {
          eventArchiveRoot: path.join(dir, 'archive'),
          eventStoreRoot: path.join(dir, 'store'),
          legacyEventsDir: path.join(dir, 'events'),
          walFile: path.join(dir, 'dag-wal.sqlite'),
          hotEvents: 10_000,
        },
      }));
      const kernel = createKernel({ store });
      await kernel.executor.bootstrapProject('p', {
        id: 'p', name: 'r11', revision: 0, mode: 'manual',
        config: { executionMode: 'cluster', maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30, routing: { autoRetry: false, autoUpgrade: false } },
        counters: { eventSeq: 0, nextNodeSeq: 1, nodes: 0, cycles: 0 }, createdAt: 1, updatedAt: 1,
      }, {
        actor: { kind: 'system', id: 'test' },
        mutations: [{
          op: 'node.create',
          node: {
            id: 'n1', projectId: 'p', title: 'n1', prompt: 'n1', status: 'planned', kind: 'experiment',
            execution: { profile: 'dsh', driver: 'dsh' },
            git: { worktreePath: path.join(dir, 'wt-n1'), branch: 'exp/n1', baseCommit: 'base' },
            timeboxMs: 60_000, needs: { gpu: 1 }, currentAttempt: 0, sessionId: 's0',
          },
        }],
      });
      kernel.load('p');
      const readNode = (p, n) => store.getNode(p, n);
      const budget = createHostBudget({
        readNode, readProject: (p) => store.getProject(p), readNodes: (p) => store.listNodes(p),
        commitReservation: createHostBudgetWriter({ store, kernel }),
      });
      const admin = createClusterAdmin({ ctx: {}, store, configPath });
      await admin.boot();
      const broker = createBudgetBroker({ raw: createClusterBroker({ cluster: admin.facade }), budget, readNode });
      const brokers = new Map([['cluster', broker]]);
      let disposeRejects = true;
      const invoked = Promise.withResolvers();
      const ready = Promise.withResolvers();
      const activations = [];
      const ctx = {
        agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'test-model' }) },
        llm: {}, get: () => null,
        agents: { get: () => undefined, async create() { return { agent: {}, async dispose() {} }; }, async resume() { return { agent: {}, async dispose() {} }; } },
        subagents: {
          async startActivation() {
            const d = Promise.withResolvers();
            const act = {
              result: d.promise,
              async dispose() {
                if (disposeRejects && way === 'during-dispose') {
                  d.resolve({ stopReason: 'cancelled', text: '' });
                  await new Promise((r) => setImmediate(r));
                }
                if (disposeRejects) throw new Error('simulated dispose failure');
                d.resolve({ stopReason: 'cancelled', text: '' });
              },
            };
            activations.push(d);
            if (way === 'during-start') { invoked.resolve(); await ready.promise; }
            return act;
          },
          async sendMessage() {},
        },
        sessionQuery: { async readSurface() { return { events: [] }; } },
      };
      const gitStub = { async ensureWorktree() {}, async branchOf() { return 'exp/n1'; }, async commitWorktree() { return { head: 'h1', committed: true }; } };
      let runtimeRef;
      const hostAdmission = createHostAdmission({
        cluster: admin.facade, store, kernel, budget, brokersFor: async () => brokers,
        start: (pid, nid, opts) => runtimeRef.start(pid, nid, opts),
      });
      runtimeRef = createRuntime({ ctx, store, git: gitStub, kernel, hostAdmission, cluster: admin.facade, onTerminated: () => {} });
      try {
        const launching = runtimeRef.start('p', 'n1');
        if (way === 'during-start') {
          await invoked.promise;
          const cancelling = runtimeRef.cancel('p', 'n1');
          await new Promise((r) => setTimeout(r, 40));
          assert.equal(activeLeases.size, 1);
          assert.equal(releases, 0);
          assert.equal(budget.snapshot('p').slotsUsed, 1);
          ready.resolve();
          await Promise.all([launching, cancelling]);
          assert.equal(releases, 0);
          assert.equal(store.getNode('p', 'n1').status, 'running');
          disposeRejects = false;
          await runtimeRef.cancel('p', 'n1');
          assert.equal(releases, 1);
          assert.equal(budget.snapshot('p').slotsUsed, 0);
          assert.equal(store.getNode('p', 'n1').status, 'cancelled');
          continue;
        }
        const st = await launching;
        assert.equal(st.startOutcome.status, 'started');
        if (way === 'during-dispose') {
          await runtimeRef.cancel('p', 'n1');
          for (let i = 0; i < 60 && budget.snapshot('p').slotsUsed; i += 1) await new Promise((r) => setTimeout(r, 15));
          assert.equal(releases, 1);
          assert.equal(budget.snapshot('p').slotsUsed, 0);
          continue;
        }
        if (way !== 'settled') {
          const cancel = await runtimeRef.cancel('p', 'n1');
          assert.equal(cancel.startOutcome?.status, 'held');
          assert.equal(store.getNode('p', 'n1').status, 'running');
          assert.equal(activeLeases.size, 1);
          assert.equal(budget.snapshot('p').slotsUsed, 1);
          assert.equal(releases, 0);
          await assert.rejects(() => admin.applyConfig({ enabled: false }, { force: true }), { code: 'cluster_busy' });
        }
        if (way === 'retry') {
          disposeRejects = false;
          await runtimeRef.cancel('p', 'n1');
        } else {
          activations[0].resolve({ stopReason: 'completed', structured: { summary: 'ok', success: true }, output: [{ type: 'text', text: 'ok' }] });
        }
        for (let i = 0; i < 80 && budget.snapshot('p').slotsUsed; i += 1) await new Promise((r) => setTimeout(r, 15));
        assert.equal(activeLeases.size, 0);
        assert.equal(budget.snapshot('p').slotsUsed, 0);
        assert.equal(releases, 1);
        assert.equal(store.getNode('p', 'n1').status, way === 'retry' ? 'cancelled' : 'completed');
      } finally {
        ready.resolve();
        disposeRejects = false;
        await runtimeRef.dispose();
        await admin.stop();
        kernel.dispose();
        await store.close();
      }
    }
  } finally {
    globalThis.fetch = origFetch;
    await rm(root, { recursive: true, force: true });
  }
});

test('Review-12: planned no-effect TTL uses reservation timestamp and concurrent launch during brokersFor is fenced', async () => {
  const { createHostAdmission } = await import('../host/dispatch/host-admission.js');
  const { createHostBudget } = await import('../host/dispatch/host-budget.js');
  const { createHostBudgetWriter } = await import('../host/dispatch/host-budget-writer.js');
  const { createBudgetBroker } = await import('../host/dispatch/budget-broker.js');
  const { createLocalPoolBroker } = await import('../host/dispatch/brokers.js');
  const { defaultRequestFor } = await import('../host/dispatch/deterministic-strategy.js');
  const { createHostRecovery } = await import('../host/runtime/host-recovery.js');
  const { attemptKey } = await import('../host/runtime/attempt-lifecycle.js');

  const actor = { kind: 'system', id: 'r12-test' };
  async function mkFix() {
    const store = await openStore(storeContext(memoryDomain(), { kernel: { hotEvents: 10_000 } }));
    const kernel = createKernel({ store });
    await kernel.executor.bootstrapProject('p', {
      id: 'p', name: 'r12', revision: 0, mode: 'manual',
      config: { maxRunningNodes: 1, resourcePools: { gpu: 4 } },
      counters: { eventSeq: 0, nextNodeSeq: 2, nodes: 0, cycles: 0 }, createdAt: 1, updatedAt: 1,
    }, {
      actor,
      mutations: [{
        op: 'node.create',
        node: { id: 'a', projectId: 'p', rev: 1, status: 'planned', kind: 'experiment', currentAttempt: 0, sessionId: 's-a', attempts: [], execution: { profile: 'dsh', driver: 'dsh' }, needs: { gpu: 1 }, timeboxMs: 60_000, timestamps: { createdAt: 1 } },
      }],
    });
    kernel.load('p');
    const readNode = (p, n) => { const v = store.getNode(p, n); return v ? structuredClone(v) : null; };
    const writer = createHostBudgetWriter({ store, kernel });
    const budget = createHostBudget({ readProject: (p) => store.getProject(p), readNodes: (p) => store.listNodes(p), readNode, commitReservation: writer });
    const rawLocal = createLocalPoolBroker({ limits: () => ({ maxRunningNodes: 1, resourcePools: { gpu: 4 } }) });
    const localBroker = createBudgetBroker({ raw: rawLocal, budget, readNode });
    const patch = async (id, set) => {
      const n = readNode('p', id);
      const r = await kernel.executor.commit('p', { actor, basis: n.rev, nodeId: id, expectedProjectRevision: store.getProject('p').revision, mutations: [{ op: 'node.put', nodeId: id, node: { ...n, ...structuredClone(set) } }] });
      assert.equal(r.ok, true);
    };
    return { store, kernel, readNode, budget, rawLocal, localBroker, patch };
  }

  // Part A: old lastActivityAt does not trigger immediate reap on fresh reservation; stale (>5m) still reaps.
  {
    const f = await mkFix();
    try {
      const now = Date.now();
      await f.patch('a', { timestamps: { createdAt: now - 30 * 60_000, lastActivityAt: now - 20 * 60_000 } });
      const got = await f.localBroker.acquire(defaultRequestFor('p', f.readNode('p', 'a')));
      assert.equal(got.status, 'granted');
      const r = f.readNode('p', 'a').hostBudgetReservation;
      const hostAdmission = createHostAdmission({ store: f.store, kernel: f.kernel, budget: f.budget, brokersFor: async () => new Map([['local-pool', f.localBroker]]) });
      const recovery = createHostRecovery({ store: f.store, kernel: f.kernel, hostAdmission, active: new Map() });
      assert.deepEqual(await recovery.sweepGhostAttempts(r.createdAt + 1000), []);
      assert.equal(f.rawLocal.size, 1);
      assert.equal(f.budget.snapshot('p').slotsUsed, 1);
      const stale = await recovery.sweepGhostAttempts(r.createdAt + 6 * 60_000);
      assert.equal(stale[0]?.action, 'no_effect_released');
      assert.equal(f.rawLocal.size, 0);
      assert.equal(f.budget.snapshot('p').slotsUsed, 0);
    } finally {
      f.kernel.dispose();
      await f.store.close();
    }
  }

  // Part B: concurrent launch while sweep awaits brokersFor must not release the live raw lease.
  {
    const f = await mkFix();
    try {
      const got = await f.localBroker.acquire({ ...defaultRequestFor('p', f.readNode('p', 'a')), walltimeMs: 3_600_000 });
      assert.equal(got.status, 'granted');
      const { lease } = got;
      const r = f.readNode('p', 'a').hostBudgetReservation;
      const pending = Promise.withResolvers();
      const go = Promise.withResolvers();
      let once = true;
      const hostAdmission = createHostAdmission({
        store: f.store, kernel: f.kernel, budget: f.budget,
        brokersFor: async () => {
          if (once) { once = false; pending.resolve(); await go.promise; }
          return new Map([['local-pool', f.localBroker]]);
        },
      });
      const active = new Map();
      const recovery = createHostRecovery({ store: f.store, kernel: f.kernel, hostAdmission, active });
      const sweep = recovery.sweepGhostAttempts(r.createdAt + 360_000);
      await pending.promise;
      await f.patch('a', { status: 'running', currentAttempt: 1, sessionId: 's-new', lease, resourcesHeld: lease.resources, claim: { leaseId: lease.leaseId, decisionId: 'd', broker: 'local-pool' } });
      active.set(attemptKey('p', 'a'), { phase: 'running' });
      const started = await hostAdmission.beforeEffects('p', 'a', lease);
      assert.equal(started.ok, true);
      go.resolve();
      const outcomes = await sweep;
      assert.deepEqual(outcomes, []);
      assert.equal(f.rawLocal.size, 1);
      assert.equal((await hostAdmission.renew('p', 'a', lease, 60_000)).status, 'renewed');
    } finally {
      f.kernel.dispose();
      await f.store.close();
    }
  }
});

test('Review-13: auto retry/upgrade and requestForProject enforce project maxCostUsd/maxTokens while preserving manual retry and openAttempt host_deadline', async () => {
  const { createRetryLifecycle } = await import('../host/runtime/retry-lifecycle.js');
  const { openAttempt, scopeOf } = await import('../host/runtime/attempt-lifecycle.js');
  const { requestForProject } = await import('../host/dispatch/project-request.js');
  const opts = [
    { id: 'low', provider: 'fake', model: 'inert', pricePerMTokIn: 1 },
    { id: 'high', provider: 'fake', model: 'strong', pricePerMTokIn: 3 },
  ];

  async function mkFix({ costUsd = 0.5, tokensUsed = 3, transient = false } = {}) {
    const store = await openStore(storeContext(memoryDomain()));
    const kernel = createKernel({ store });
    const gen = Date.now();
    const lifetime = new AbortController();
    const config = normalizeConfig({ executionMode: 'local', resourcePools: { gpu: 1 }, modelOptions: opts, routing: { autoUpgrade: true, autoRetry: true, maxAttempts: 2 }, auto: { maxCostUsd: 1, maxTokens: 100 } });
    const p = { id: 'p', name: 'r13', revision: 1, mode: 'auto', repo: {}, config, autoState: { status: 'running', startedAt: gen }, counters: { eventSeq: 0, costUsd, tokensUsed } };
    const n = { id: 'n', projectId: 'p', rev: 1, status: 'failed', title: 'n', prompt: 'prompt text long enough', kind: 'experiment', currentAttempt: 1, sessionId: 'sess', attempts: [{ index: 1, sessionId: 'sess', status: 'failed', autoGeneration: gen }], needs: {}, execution: { driver: 'dsh' }, costUsd: 0.1, modelResolved: { provider: 'fake', model: 'inert' }, error: { stage: 'run', code: transient ? 'stream_disconnected' : 'permanent', message: 'err' } };
    await store.saveProject(p);
    await store.saveNode('p', n);
    kernel.load('p');
    const requests = [];
    const retry = createRetryLifecycle({
      store, kernel, lifetime,
      requireProject: (id) => store.getProject(id),
      requireNode: (id, nid) => store.getNode(id, nid),
      needsSandbox: () => false,
      start: async (id, nid, options) => {
        const req = requestForProject(store.getProject(id), store.getNode(id, nid), null, options);
        requests.push({ broker: req.brokerId, options, model: store.getNode(id, nid).model });
        return { routed: true };
      },
    });
    return {
      store, kernel, lifetime, gen, requests, retry,
      run: () => retry.hostAutoUpgrade({ projectId: 'p', nodeId: 'n', owner: scopeOf(n), autoGeneration: gen }, 'run'),
      close: async () => { lifetime.abort(); kernel.dispose(); await store.close(); },
    };
  }

  // Exhausted cost/tokens block both auto-retry and auto-upgrade
  for (const transient of [false, true]) {
    for (const spend of [{ costUsd: 1 }, { tokensUsed: 100 }]) {
      const f = await mkFix({ ...spend, transient });
      try {
        await f.run();
        assert.equal(f.requests.length, 0);
        assert.equal(f.store.getNode('p', 'n').status, 'failed');
        assert.throws(() => requestForProject(f.store.getProject('p'), { ...f.store.getNode('p', 'n'), status: 'planned' }, null, { autoGeneration: f.gen }), { code: 'auto_stopped' });
      } finally {
        await f.close();
      }
    }
  }

  // Manual retry stays allowed when automatic spend budget is exhausted
  {
    const f = await mkFix({ tokensUsed: 100 });
    try {
      await f.retry.retry('p', 'n', {});
      assert.equal(f.requests.length, 1);
      assert.equal(f.requests[0].options.autoGeneration, undefined);
    } finally {
      await f.close();
    }
  }

  // Lock-contended budget exhaustion re-reads updated counters inside project lock
  {
    const f = await mkFix({ transient: true });
    try {
      const gate = Promise.withResolvers();
      const entered = Promise.withResolvers();
      const hold = f.store.withProjectLock('p', async () => {
        entered.resolve();
        await gate.promise;
        const p = f.store.getProject('p');
        await f.store.saveProject({ ...p, counters: { ...p.counters, tokensUsed: 100 } });
      });
      await entered.promise;
      const pending = f.run();
      await new Promise((r) => setImmediate(r));
      gate.resolve();
      await hold;
      await pending;
      assert.equal(f.store.getNode('p', 'n').status, 'failed');
      assert.equal(f.requests.length, 0);
    } finally {
      await f.close();
    }
  }

  // Wall-clock exhaustion on running auto generation preserves openAttempt host_deadline (not auto_stopped)
  {
    const now = Date.now();
    const expiredProj = {
      id: 'p-wall', mode: 'auto',
      config: normalizeConfig({ executionMode: 'local', resourcePools: { gpu: 1 }, auto: { maxWallClockMs: 60_000, hardWallClockStop: true } }),
      autoState: { status: 'running', startedAt: now - 120_000, windowWallTracked: true, windowActiveWallMs: 70_000, segmentStartedAt: now - 10_000 },
      counters: { costUsd: 0, tokensUsed: 0 },
    };
    const planned = { id: 'n1', projectId: 'p-wall', status: 'planned', kind: 'experiment', currentAttempt: 0, needs: {}, execution: { driver: 'dsh' }, timeboxMs: 30_000, claim: { broker: 'local-pool', leaseId: 'l1' }, timestamps: { createdAt: now } };
    assert.equal(requestForProject(expiredProj, planned, null, { autoGeneration: expiredProj.autoState.startedAt }).brokerId, 'local-pool');
    assert.throws(() => openAttempt(structuredClone(planned), {
      project: expiredProj,
      lease: { broker: 'local-pool', leaseId: 'l1', projectId: 'p-wall', nodeId: 'n1', hardEndAt: now + 60_000, resources: {} },
      sessionId: 's-wall',
      anchorSessionId: 'a-wall',
      selection: { provider: 'fake', model: 'inert' },
      now,
      autoGeneration: expiredProj.autoState.startedAt,
    }), { code: 'host_deadline' });
  }
});

test('Review-14: cluster bind rollback settles Host budget on immediate/delayed/host-race/no-session without repeating raw release or clearing foreign/unacked reservations', async () => {
  const { createHostAdmission } = await import('../host/dispatch/host-admission.js');
  const { createHostBudget } = await import('../host/dispatch/host-budget.js');
  const { createHostBudgetWriter } = await import('../host/dispatch/host-budget-writer.js');
  const { createBudgetBroker } = await import('../host/dispatch/budget-broker.js');
  const { createClusterBroker, createSandboxAdmissionBroker } = await import('../host/dispatch/brokers.js');
  const { defaultRequestFor } = await import('../host/dispatch/deterministic-strategy.js');

  const actor = { kind: 'system', id: 'r14-test' };
  for (const scenario of ['immediate', 'delayed', 'host-race', 'missing-ack', 'new-owner', 'no-session']) {
    const delayed = ['delayed', 'new-owner', 'missing-ack'].includes(scenario);
    let attempts = 0;
    let retryRelease = 0;
    const store = await openStore(storeContext(memoryDomain(), { kernel: { hotEvents: 10_000 } }));
    const kernel = createKernel({ store });
    const nodes = [
      { id: 'a', projectId: 'p', rev: 1, status: 'planned', kind: 'experiment', currentAttempt: 0, ...(scenario === 'no-session' ? {} : { sessionId: 's-a' }), attempts: [], execution: { profile: 'dsh', driver: 'dsh' }, needs: { gpu: 1 }, timeboxMs: 60_000, timestamps: { createdAt: 1 } },
      { id: 'b', projectId: 'p', rev: 1, status: 'planned', kind: 'experiment', currentAttempt: 0, sessionId: 's-b', attempts: [], execution: { profile: 'remote', driver: 'dsh', sandboxProfile: 'pclab19' }, needs: { gpu: 1 }, timeboxMs: 60_000, timestamps: { createdAt: 1 } },
    ];
    await kernel.executor.bootstrapProject('p', {
      id: 'p', name: 'r14', revision: 0, mode: 'manual',
      config: { maxRunningNodes: 1, resourcePools: { gpu: 4 } },
      counters: { eventSeq: 0, nextNodeSeq: 3, nodes: 0, cycles: 0 }, createdAt: 1, updatedAt: 1,
    }, { actor, mutations: nodes.map((node) => ({ op: 'node.create', node })) });
    kernel.load('p');
    const readNode = (p, n) => { const v = store.getNode(p, n); return v ? structuredClone(v) : null; };
    const writer = createHostBudgetWriter({ store, kernel });
    const budget = createHostBudget({
      readProject: (p) => store.getProject(p),
      readNodes: (p) => store.listNodes(p),
      readNode,
      commitReservation: async (cmd) => {
        if (cmd.event === 'node/host_budget_bound' && attempts < 2) {
          await kernel.executor.commit('p', { actor, mutations: [{ op: 'node.setPriority', nodeId: 'a', priority: { class: 'p1', score: ++attempts } }] });
        }
        if (cmd.event === 'node/host_budget_released' && scenario === 'host-race' && !retryRelease++) {
          await kernel.executor.commit('p', { actor, mutations: [{ op: 'node.setPriority', nodeId: 'a', priority: { class: 'p2', score: 10 } }] });
        }
        return writer(cmd);
      },
    });
    let releaseCalls = 0;
    const cluster = {
      enabled: true,
      getStatus: () => ({ enabled: true, machineId: 'm', instanceId: 'inst', managerId: 'mgr', clusterId: 'c' }),
      acquire: async (req) => ({ status: 'granted', lease: { leaseId: 'l', machineId: 'm', projectId: req.projectId, nodeId: req.nodeId, requestId: req.requestId, deviceIds: ['m:0'], holderId: 'inst', grantedAt: Date.now(), expiresAt: Date.now() + 60_000 } }),
      release: async (id) => {
        assert.equal(id, 'l');
        releaseCalls += 1;
        return { status: scenario === 'missing-ack' || (delayed && releaseCalls === 1) ? 'pending' : 'released' };
      },
    };
    const broker = createBudgetBroker({ raw: createClusterBroker({ cluster }), budget, readNode });
    const remoteBroker = createBudgetBroker({ raw: createSandboxAdmissionBroker({ limits: () => ({ maxRunningNodes: 1, resourcePools: { gpu: 4 } }), readNode }), budget, readNode });
    const hostAdmission = createHostAdmission({ store, kernel, budget, cluster, brokersFor: async () => new Map([['cluster', broker]]) });
    try {
      await broker.acquire({ ...defaultRequestFor('p', readNode('p', 'a')), amount: 1, placement: 'local', machines: 1 });
      assert.equal(attempts, 2);
      assert.equal(releaseCalls, 1);
      if (delayed) assert.equal(budget.snapshot('p').slotsUsed, 1);
      if (scenario === 'new-owner') {
        const cur = readNode('p', 'a');
        await kernel.executor.commit('p', {
          actor, basis: cur.rev, nodeId: 'a', expectedProjectRevision: store.getProject('p').revision,
          mutations: [{ op: 'node.put', nodeId: 'a', node: { ...cur, hostBudgetReservation: { ...cur.hostBudgetReservation, reservationId: 'another-owner' } } }],
        });
      }
      for (let i = 0; i < 3; i += 1) await hostAdmission.pumpLeases();
      if (scenario === 'new-owner') {
        assert.equal(readNode('p', 'a').hostBudgetReservation?.reservationId, 'another-owner');
        continue;
      }
      if (scenario === 'missing-ack') {
        assert.equal(budget.snapshot('p').slotsUsed, 1);
        assert.ok(readNode('p', 'a').hostBudgetReservation);
        continue;
      }
      if (scenario === 'host-race') assert.ok(retryRelease > 0);
      assert.equal(releaseCalls, delayed ? 2 : 1);
      assert.equal(budget.snapshot('p').slotsUsed, 0);
      assert.equal(readNode('p', 'a').hostBudgetReservation, undefined);
      assert.equal((await remoteBroker.acquire(defaultRequestFor('p', readNode('p', 'b')))).status, 'granted');
    } finally {
      kernel.dispose();
      await store.close();
    }
  }
});

test('Review-15: host-recovery fails closed on unverified/inaccessible worktrees and cold devices while allowing no-worktree logical reservations', async () => {
  const os = await import('node:os');
  const path = await import('node:path');
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { createHostRecovery } = await import('../host/runtime/host-recovery.js');

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'mirl-r15-'));
  try {
    const existingDir = path.join(tmpRoot, 'checkout');
    const regularFile = path.join(tmpRoot, 'not-a-dir');
    await import('node:fs/promises').then((m) => m.mkdir(existingDir, { recursive: true }));
    await writeFile(regularFile, 'file');
    const inaccessibleWt = path.join(regularFile, 'child-wt'); // lstat throws ENOTDIR even as root
    const absentWt = path.join(tmpRoot, 'confirmed-absent');

    // 1. Real existing worktreePath: ONLY verified git.verifyWorktree may proceed; mismatch/missing-git/missing-method strictly held with zero side effects.
    for (const mode of ['verified', 'mismatch', 'missing-git', 'missing-method']) {
      const store = await openStore(storeContext(memoryDomain()));
      const kernel = createKernel({ store });
      try {
        const at = Date.now() - 600_000;
        await store.saveProject({ id: 'p', name: 'p', revision: 1, config: { maxRunningNodes: 2, resourcePools: {} }, mode: 'manual', repo: {}, createdAt: at, counters: { eventSeq: 0 } });
        await store.saveNode('p', {
          id: 'n', projectId: 'p', status: 'failed', kind: 'experiment', rev: 1, sessionId: 's', currentAttempt: 1,
          needs: {}, resourcesHeld: { cpu: 1 }, git: { worktreePath: existingDir, branch: 'exp/n' },
          claim: { decisionId: 'd1', broker: 'local-pool', leaseId: 'l1' }, timestamps: { createdAt: at, lastActivityAt: at },
        });
        kernel.load('p');
        const effects = [];
        const ctx = { get: (k) => (k === 'jobs' ? { list() { effects.push('checked-jobs'); return []; } } : null) };
        const git = mode === 'missing-git' ? null : mode === 'missing-method' ? {} : { verifyWorktree: async () => (mode === 'verified' ? existingDir : existingDir + '/different') };
        const recovery = createHostRecovery({
          ctx, store, kernel, git, active: new Map(),
          hostAdmission: { release: async () => { effects.push('release'); return { released: true }; } },
          hostAutoUpgrade: async () => {},
        });
        const res = await recovery.sweepGhostAttempts(Date.now());
        const shouldClean = mode === 'verified';
        assert.equal(res.length, shouldClean ? 1 : 0, `mode=${mode}`);
        assert.equal(Boolean(store.getNode('p', 'n').claim), !shouldClean, `mode=${mode} claim`);
        if (!shouldClean) assert.deepEqual(effects, [], `mode=${mode} must not touch jobs or release`);
      } finally {
        kernel.dispose();
        await store.close();
      }
    }

    // 2. Pure logical terminal reservation (no worktreePath or confirmed-absent ENOENT path) + git=null sweeps cleanly without TypeError.
    for (const wtSpec of [undefined, { worktreePath: absentWt, branch: 'exp/n' }]) {
      const store = await openStore(storeContext(memoryDomain()));
      const kernel = createKernel({ store });
      try {
        const at = Date.now() - 600_000;
        await store.saveProject({ id: 'p', name: 'p', revision: 1, config: { maxRunningNodes: 2, resourcePools: {} }, mode: 'manual', repo: {}, createdAt: at, counters: { eventSeq: 0 } });
        await store.saveNode('p', {
          id: 'n', projectId: 'p', status: 'failed', kind: 'experiment', rev: 1, sessionId: 's', currentAttempt: 1,
          needs: {}, resourcesHeld: { cpu: 1 }, ...(wtSpec ? { git: wtSpec } : {}),
          claim: { decisionId: 'd1', broker: 'local-pool', leaseId: 'l1' }, timestamps: { createdAt: at, lastActivityAt: at },
        });
        kernel.load('p');
        const recovery = createHostRecovery({
          ctx: { get: () => null }, store, kernel, git: null, active: new Map(),
          hostAdmission: { release: async () => ({ released: true }) },
          hostAutoUpgrade: async () => {},
        });
        const res = await recovery.sweepGhostAttempts(Date.now());
        assert.equal(res.length, 1);
        assert.equal(res[0].action, 'terminal_released');
        assert.equal(store.getNode('p', 'n').claim, undefined);
      } finally {
        kernel.dispose();
        await store.close();
      }
    }

    // 2b. Cluster/fleet node with unverified, absent, or omitted checkout stays strictly held with zero side effects.
    for (const [mode, wtPath] of [['fleet', existingDir], ['fleet', absentWt], ['fleet', null], ['cluster', null]]) {
      const store = await openStore(storeContext(memoryDomain()));
      const kernel = createKernel({ store });
      try {
        const at = Date.now() - 600_000;
        await store.saveProject({ id: 'p', name: 'p', revision: 1, config: { maxRunningNodes: 2, resourcePools: { gpu: 1 } }, mode: 'manual', repo: {}, createdAt: at, counters: { eventSeq: 0 } });
        await store.saveNode('p', {
          id: 'n', projectId: 'p', status: 'failed', kind: 'experiment', rev: 1, sessionId: 's', currentAttempt: 1,
          execution: { driver: 'dsh', profile: 'dsh' }, needs: { gpu: 1 }, resourcesHeld: { gpu: 1 },
          ...(wtPath ? { git: { worktreePath: wtPath, branch: 'exp/n' } } : {}),
          lease: { leaseId: 'local-1234abcd', projectId: 'p', nodeId: 'n', broker: 'cluster', ...(mode === 'fleet' ? { placement: 'fleet' } : {}), resources: { gpu: 1 } },
          ...(mode === 'fleet' ? { remote: { mode: 'fleet', leaseId: 'local-1234abcd' } } : {}),
          hostBudgetCleanup: { attempt: 1, sessionId: 's', phase: 'cleanup-pending', verifiedClean: false },
          claim: { decisionId: 'd1', broker: 'cluster', leaseId: 'local-1234abcd' },
          timestamps: { createdAt: at, lastActivityAt: at },
        });
        kernel.load('p');
        const effects = [];
        const ctx = { get: (k) => (k === 'jobs' ? { list() { effects.push('jobs'); return []; } } : null) };
        const recovery = createHostRecovery({
          ctx, store, kernel, git: null, active: new Map(),
          hostAdmission: { confirmRemoteCleanup: async () => { effects.push('remote'); return { verifiedClean: false }; }, release: async () => { effects.push('release'); return { released: true }; } },
          hostAutoUpgrade: async () => {},
        });
        const res = await recovery.sweepGhostAttempts(Date.now());
        assert.deepEqual(res, []);
        assert.deepEqual(effects, []);
        assert.ok(store.getNode('p', 'n').lease);
      } finally {
        kernel.dispose();
        await store.close();
      }
    }

    // 3. Pre-effect restart gate: inaccessible ENOTDIR path is NOT treated as absent (strictly held); confirmed ENOENT path releases cleanly.
    for (const [label, wtPath, expectClean] of [['inaccessible-enotdir', inaccessibleWt, false], ['confirmed-enoent', absentWt, true]]) {
      const store = await openStore(storeContext(memoryDomain()));
      const kernel = createKernel({ store });
      try {
        const at = Date.now() - 600_000;
        await store.saveProject({ id: 'p', name: 'p', revision: 1, config: { maxRunningNodes: 2, resourcePools: {} }, mode: 'manual', repo: {}, createdAt: at, counters: { eventSeq: 0 } });
        await store.saveNode('p', {
          id: 'n', projectId: 'p', status: 'failed', kind: 'experiment', rev: 1, sessionId: 's', currentAttempt: 1,
          needs: {}, resourcesHeld: { cpu: 1 }, git: { worktreePath: wtPath, branch: 'exp/n' },
          lease: { leaseId: 'local-12345678', broker: 'local-pool', projectId: 'p', nodeId: 'n', resources: {} },
          claim: { decisionId: 'd1', broker: 'local-pool', leaseId: 'local-12345678' },
          hostBudgetReservation: {
            reservationId: 'rsv-pre', projectId: 'p', nodeId: 'n', requestId: 'req-1', brokerId: 'local-pool',
            state: 'bound', effectStarted: false, forAttempt: 1, baseAttempt: 0, baseSessionId: null,
            bound: { brokerId: 'local-pool', leaseId: 'local-12345678', attempt: 1, sessionId: 's' },
          },
          hostBudgetGate: { code: 'HOST_EFFECTS_UNCONFIRMED', attempt: 1, sessionId: 's' },
          termination: { reconciledAfterRestart: true, verifiedClean: false },
          timestamps: { createdAt: at, lastActivityAt: at },
        });
        kernel.load('p');
        const effects = [];
        const ctx = { get: (k) => (k === 'jobs' ? { list() { effects.push('checked-jobs'); return []; } } : null) };
        const recovery = createHostRecovery({
          ctx, store, kernel, git: null, active: new Map(),
          hostAdmission: { release: async () => { effects.push('release'); return { released: true }; }, finalize: async () => ({ released: true }) },
          hostAutoUpgrade: async () => {},
        });
        const res = await recovery.sweepGhostAttempts(Date.now());
        assert.equal(res.length, expectClean ? 1 : 0, label);
        assert.equal(Boolean(store.getNode('p', 'n').claim), !expectClean, label);
        if (!expectClean) assert.deepEqual(effects, [], `${label} must not run cleanup or release`);
      } finally {
        kernel.dispose();
        await store.close();
      }
    }

    // 4. Cold local device recovery with missing git / verifyWorktree strictly fails closed (held).
    for (const git of [null, {}]) {
      const store = await openStore(storeContext(memoryDomain()));
      const kernel = createKernel({ store });
      try {
        const at = Date.now() - 600_000;
        await store.saveProject({ id: 'p', name: 'p', revision: 1, config: { maxRunningNodes: 2, resourcePools: { gpu: 1 } }, mode: 'manual', repo: {}, createdAt: at, counters: { eventSeq: 0 } });
        await store.saveNode('p', {
          id: 'n', projectId: 'p', status: 'failed', kind: 'experiment', rev: 1, sessionId: 's', currentAttempt: 1,
          execution: { driver: 'dsh' }, needs: { gpu: 1 }, resourcesHeld: { gpu: 1 },
          git: { worktreePath: existingDir, branch: 'exp/n' },
          lease: { leaseId: 'local-abcdef12', broker: 'local-pool', projectId: 'p', nodeId: 'n', devicePolicy: { mode: 'pinned' }, physicalDevices: [0], physicalInventory: [{ index: 0 }], resources: { gpu: 1 } },
          claim: { decisionId: 'd1', broker: 'local-pool', leaseId: 'local-abcdef12' },
          attempts: [{ index: 1, attempt: 1, sessionId: 's', status: 'failed', endedAt: at }],
          termination: { reconciledAfterRestart: true, verifiedClean: false },
          timestamps: { createdAt: at, lastActivityAt: at },
        });
        kernel.load('p');
        const recovery = createHostRecovery({
          ctx: { get: () => null }, store, kernel, git, active: new Map(),
          hostAdmission: { coldDeviceGuard: async () => () => true, release: async () => { throw new Error('must not release'); } },
          hostAutoUpgrade: async () => {},
        });
        const res = await recovery.sweepGhostAttempts(Date.now());
        assert.deepEqual(res, []);
        assert.ok(store.getNode('p', 'n').claim);
        assert.ok(store.getNode('p', 'n').lease);
      } finally {
        kernel.dispose();
        await store.close();
      }
    }
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('Review-16-17: proposals preserve cpuOnly & top-level proposalWarnings across auto/confirm and block cpuOnly+GPU combinations', async () => {
  const os = await import('node:os');
  const path = await import('node:path');
  const { mkdtemp, rm, mkdir } = await import('node:fs/promises');
  const { createProposals } = await import('../host/experts/proposals.js');
  const { createBranches } = await import('../host/experts/branches.js');
  const { createGpuJobRunner } = await import('../host/runtime/gpu-job.js');

  for (const acceptMode of ['auto', 'confirm']) {
    const dir = await mkdtemp(path.join(os.tmpdir(), `mirl-r16-${acceptMode}-`));
    const store = await openStore(storeContext(memoryDomain()));
    const kernel = createKernel({ store });
    try {
      const config = normalizeConfig({ executionMode: 'cluster', gpuMode: 'on_demand', resourcePools: { gpu: 1 }, advisor: { acceptMode } });
      await store.saveProject({ id: 'p', name: 'prop', revision: 1, mode: 'manual', repo: { path: dir, worktreeRoot: dir, baseCommit: 'a'.repeat(40) }, counters: { nextNodeSeq: 3, nodes: 2, eventSeq: 0 }, config });
      for (const id of ['n-0001', 'n-0002']) {
        await store.saveNode('p', { id, projectId: 'p', rev: 1, title: `baseline ${id}`, prompt: `Measure baseline ${id}`, status: 'completed', needs: {}, git: { headCommit: 'a'.repeat(40) }, timestamps: { createdAt: 1, completedAt: 2 } });
      }
      kernel.load('p');
      const deps = {
        store, git: { tagCommit: async () => {} }, requireProject: () => store.getProject('p'), persistEvent: async () => {},
        reviewClaims: { claim: () => ({ ok: true }), releaseAll: () => {} },
        commitMutations: async (pid, mutations, opt = {}) => store.withWritePermit(() => kernel.executor.commitLocked(pid, { actor: { kind: 'system', id: 'r16-test' }, mutations, causeId: opt.causeId })),
      };
      const proposals = createProposals(deps);
      const branches = createBranches({ ...deps, ...proposals });

      // 1) cpuOnly:true with positive GPU needs must be rejected by checkProposal
      const badOut = await proposals.applyAdvisorOutput('p', { id: 'c0', advisorRunId: 'r0' }, {
        proposals: [{ parentId: 'n-0001', title: 'invalid cpuOnly with gpu', prompt: 'Try to ask for both cpuOnly and a GPU.', needs: { gpu: 1 }, cpuOnly: true }],
      }, [], { createdBy: 'advisor', runId: 'r0' });
      assert.equal(badOut.createdNodeIds.length, 0);
      assert.equal(badOut.rejected.length, 1);
      assert.equal(store.getNode('p', 'n-0003'), undefined);

      // 2) cpuOnly:true + sibling reference n-0002 retains BOTH cpuOnly and top-level proposalWarnings before and after approval
      const out1 = await proposals.applyAdvisorOutput('p', { id: 'c1', advisorRunId: 'r1' }, {
        proposals: [{ parentId: 'n-0001', title: 'compare sibling', prompt: 'Compare n-0002 against baseline and summarize findings.', needs: {}, cpuOnly: true }],
      }, [], { createdBy: 'advisor', runId: 'r1' });
      assert.deepEqual(out1.rejected, []);
      const n3Before = store.getNode('p', 'n-0003');
      assert.equal(n3Before.status, acceptMode === 'auto' ? 'planned' : 'proposed');
      assert.equal(n3Before.cpuOnly, true);
      assert.match(n3Before.proposalWarnings?.[0] ?? '', /n-0002/);
      if (acceptMode === 'confirm') await branches.approveProposal('p', 'n-0003');
      const n3 = store.getNode('p', 'n-0003');
      assert.equal(n3.status, 'planned');
      assert.equal(n3.cpuOnly, true);
      assert.deepEqual(n3.proposalWarnings, n3Before.proposalWarnings);

      // Planned edit trying to add GPU to a cpuOnly node is rejected without mutating node; gpu:0 edit stays allowed; direct conflicting requestForProject is blocked
      const { createLabService } = await import('../host/lab-service.js');
      const { requestForProject } = await import('../host/dispatch/project-request.js');
      const runtimeEffects = [];
      const svc = createLabService({
        ctx: {}, store, kernel, git: {},
        runtime: {
          isRunning: () => false, runningCount: () => 0,
          requeueWithNeeds: async () => { runtimeEffects.push('requeue'); return { ok: true }; },
          shrinkNeeds: async () => { runtimeEffects.push('shrink'); return { ok: true }; },
        },
        orchestrator: {}, auto: { statusOf: () => ({ status: 'off' }) },
      });
      const revBefore = store.getProject('p').revision;
      await assert.rejects(() => svc.updateNode('p', 'n-0003', { needs: { gpu: 1 } }), { code: 'bad_request' });
      assert.equal(store.getProject('p').revision, revBefore);
      assert.equal(store.getNode('p', 'n-0003').cpuOnly, true);
      assert.deepEqual(store.getNode('p', 'n-0003').needs, n3.needs);
      await svc.updateNode('p', 'n-0003', { needs: { gpu: 0 } });
      assert.equal(store.getNode('p', 'n-0003').cpuOnly, true);
      const fakeCluster = { enabled: true, getStatus: () => ({ devices: [{ id: 'm:0', physicalIndex: 0 }], machineId: 'm' }) };
      assert.equal(requestForProject(store.getProject('p'), store.getNode('p', 'n-0003'), fakeCluster).brokerId, 'local-pool');
      assert.throws(() => requestForProject(store.getProject('p'), { ...store.getNode('p', 'n-0003'), needs: { gpu: 1 } }, fakeCluster), { code: 'bad_request' });
      assert.throws(() => requestForProject(store.getProject('p'), { ...store.getNode('p', 'n-0003'), requestedGpu: 1 }, fakeCluster), { code: 'bad_request' });

      // cpuOnly node refuses gpu_job_run before contacting cluster broker
      await mkdir(n3.git.worktreePath, { recursive: true });
      await store.saveNode('p', { ...store.getNode('p', 'n-0003'), status: 'running', currentAttempt: 1 });
      // Running edit trying to add GPU to a cpuOnly node is rejected BEFORE any requeue/shrink runtime side effects
      await assert.rejects(() => svc.updateNode('p', 'n-0003', { needs: { gpu: 1 }, humanConfirmed: true }), { code: 'bad_request' });
      assert.deepEqual(runtimeEffects, []);
      assert.equal(store.getNode('p', 'n-0003').status, 'running');
      let brokerCalls = 0;
      const runner = createGpuJobRunner({ store, cluster: { enabled: true, acquire: async () => { brokerCalls += 1; return { status: 'denied' }; } } });
      await assert.rejects(() => runner.runGpuJob('p', 'n-0003', { command: 'echo x', gpu: 1 }, { agent: { session: { id: n3.sessionId, agentPreset: 'lab-worker' } } }), { code: 'invalid_state' });
      assert.equal(brokerCalls, 0);

      // 3) Ordinary on-demand node (cpuOnly:false) still contacts broker and has no warning when referencing parent
      const out2 = await proposals.applyAdvisorOutput('p', { id: 'c2', advisorRunId: 'r2' }, {
        proposals: [{ parentId: 'n-0001', title: 'run on-demand kernel', prompt: 'Tune kernel on n-0001 with larger tile size.', needs: {}, cpuOnly: false }],
      }, [], { createdBy: 'advisor', runId: 'r2' });
      assert.deepEqual(out2.rejected, []);
      if (acceptMode === 'confirm') await branches.approveProposal('p', 'n-0004');
      const n4 = store.getNode('p', 'n-0004');
      assert.equal(n4.cpuOnly, undefined);
      assert.equal(n4.proposalWarnings, undefined);
      await mkdir(n4.git.worktreePath, { recursive: true });
      await store.saveNode('p', { ...n4, status: 'running', currentAttempt: 1 });
      await runner.runGpuJob('p', 'n-0004', { command: 'echo x', gpu: 1 }, { agent: { session: { id: n4.sessionId, agentPreset: 'lab-worker' } } }).catch(() => {});
      assert.equal(brokerCalls, 1);
    } finally {
      kernel.dispose();
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  }
});

// =============================================================================
// Round 4 Review Regressions (Review-18 .. Review-30)
// =============================================================================

test('Review-18: settings auto draft preserves untouched sub-minute budgets, allows explicit 0 clear, and tracks per-field dirtiness', async () => {
  const vm = await import('node:vm');
  const { createRequire } = await import('node:module');
  const clientSrc = await readFile(new URL('../client.js', import.meta.url), 'utf8');
  const req = createRequire(import.meta.url);
  const { JSDOM } = req('jsdom');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  const prevWin = globalThis.window, prevDoc = globalThis.document;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  dom.window.__METAINFER_TEST__ = true;
  let factory;
  dom.window.__ModuleLoader__ = { load(args) { factory = args.factory; } };
  try {
    vm.runInThisContext(clientSrc, { filename: 'client.js' });
    const { settingsDraftOf, settingsConfigFromDraft } = factory(req).__testing;
    const defaults = { workerPrefix: 'def-w', advisor: 'def-a', scheduler: 'def-s' };
    const project = {
      id: 'p18',
      config: normalizeConfig({
        executionMode: 'local',
        resourcePools: { gpu: 1 },
        auto: { maxWallClockMs: 90_000, maxTotalWallClockMs: 150_000, maxTokens: 5000, maxCostUsd: 1.5 },
      }),
    };

    const d1 = settingsDraftOf(project, defaults);
    d1.maxNodes = '35';
    const patch1 = settingsConfigFromDraft(d1, project, defaults, (k) => k);
    assert.equal(patch1.auto, undefined);
    const merged1 = normalizeConfig(patch1, project.config);
    assert.equal(merged1.auto.maxWallClockMs, 90_000);
    assert.equal(merged1.auto.maxTotalWallClockMs, 150_000);
    assert.equal(merged1.auto.maxTokens, 5000);

    const d2 = settingsDraftOf(project, defaults);
    d2.autoMaxTokens = '0';
    const patch2 = settingsConfigFromDraft(d2, project, defaults, (k) => k);
    assert.deepEqual(patch2.auto, { maxTokens: 0 });
    const merged2 = normalizeConfig(patch2, project.config);
    assert.equal(merged2.auto.maxTokens, 0);
    assert.equal(merged2.auto.maxWallClockMs, 90_000);
    assert.equal(merged2.auto.maxCostUsd, 1.5);
  } finally {
    dom.window.close();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }
});

async function startInMemoryCoordinator(t, catalog, clusterId = 'c-r4') {
  const { syncBuiltinESMExports } = await import('node:module');
  const http = (await import('node:http')).default;
  const { createCoordinator } = await import('../host/cluster/coordinator.js');
  let handle;
  const original = http.createServer;
  http.createServer = (fn) => {
    handle = fn;
    return { once() {}, listen(_p, _h, cb) { cb(); }, close(cb) { cb(); } };
  };
  syncBuiltinESMExports();
  const coord = createCoordinator({
    config: { listen: { port: 0, host: '127.0.0.1' }, clusterId, leaseTtlMs: 60_000, token: 'tok' },
    stateFile: null,
  });
  t.after(async () => coord.close());
  try {
    assert.equal((await coord.start()).ok, true);
  } finally {
    http.createServer = original;
    syncBuiltinESMExports();
  }
  const call = async (action, body) => {
    let res;
    const req = {
      method: 'POST', url: '/v1/' + action, headers: { authorization: 'Bearer tok' },
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ clusterId, ...body })); },
    };
    await handle(req, { writeHead() {}, end(text) { res = JSON.parse(text); } });
    return res;
  };
  for (const m of catalog) {
    const r = await call('register', { instanceId: 'src-' + m.machineId, ...m });
    assert.equal(r.ok, true, JSON.stringify(r));
  }
  return { coord, call };
}

test('Review-19: placement avoids generic capacity/memory OR broadening, enforces token boundaries, OR-excludes labels, and warns on negative colocation', async (t) => {
  const { compilePlacementPolicy, sanitizePlacementSpec } = await import('../host/placement.js');
  const { planSchedule } = await import('../host/coordinator/gang-planner.js');
  const { requestForProject } = await import('../host/dispatch/project-request.js');
  const row = (machineId, labels, models) => ({
    machineId, labels,
    devices: models.map((model, i) => ({ model, id: machineId + ':' + i, localId: String(i) })),
  });
  const catalog = [
    row('m1', { rack: 'rack-a', zone: 'east' }, ['NVIDIA H800 80GB HBM3']),
    row('m2', { rack: 'rack-ab', zone: 'west' }, ['NVIDIA H100 80GB HBM3']),
  ];
  const policy = (text) => sanitizePlacementSpec(compilePlacementPolicy(text, { machines: catalog }).spec);

  const { call } = await startInMemoryCoordinator(t, catalog, 'c19');
  const take = async (text, id) => {
    const project = { id: 'p', config: { executionMode: 'cluster', placementPolicy: { spec: policy(text) } } };
    const req = requestForProject(project, { projectId: 'p', id, needs: { gpu: 1 }, placement: 'fleet' }, { enabled: true, fleetEnabled: true, getFleetMachines: () => catalog });
    const res = await call('acquire', { holderId: 'owner', projectId: 'p', nodeId: id, requestId: id, amount: req.amount, placement: req.placement, constraints: req.constraints });
    assert.equal(res.ok, true);
    return res.data;
  };

  // Specific H100 80GB HBM3 requirement must not pick H800 80GB HBM3 via '80gb'/'hbm3'
  const rH100 = await take('必须使用 NVIDIA H100 80GB HBM3', 'n1');
  assert.equal(rH100.status, 'granted');
  assert.equal(rH100.lease.machineId, 'm2');

  // Exclude H100 80GB HBM3 must still allow H800 80GB HBM3
  const rExcl = await take('排除 NVIDIA H100 80GB HBM3', 'n2');
  assert.equal(rExcl.status, 'granted');
  assert.equal(rExcl.lease.machineId, 'm1');

  // Explicit key=value boundary: rack=rack-ab must not match rack-a
  assert.deepEqual(policy('必须 rack=rack-ab').require.machineLabels.rack, ['rack-ab']);

  // Independent label exclusions use OR semantics in both coordinator and gang planner
  const excludes = '排除 zone=east，排除 rack=rack-ab';
  const rOr = await take(excludes, 'n3');
  assert.equal(rOr.status, 'queued');
  const planned = planSchedule({ now: 1, machines: catalog, leases: [], queue: [{ requestId: 'g1', amount: 1, machines: 1, constraints: policy(excludes) }] });
  assert.equal(planned.grants.length, 0);

  // Negative colocation never becomes preferColocate and emits warning
  const anti = compilePlacementPolicy('不能同一机架', { machines: catalog });
  assert.ok(!anti.spec.preferColocate && !anti.spec.require?.colocate);
  assert.ok(anti.warnings.length > 0);
});

test('Review-20: WAL public query uses projectSeq pagination with globalSeq preserved, and kernel commits log post-commit revision', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'metainfer-r20-'));
  const ctx = storeContext(memoryDomain(), { kernel: { walFile: path.join(dir, 'wal.sqlite') } });
  const store = await openStore(ctx);
  const kernel = createKernel({ store });
  try {
    for (const id of ['pa', 'pb']) {
      await store.saveProject({ id, name: id, brief: id, revision: 1, mode: 'manual', counters: { eventSeq: 0, nodes: 0 }, repo: {}, config: {} });
      kernel.load(id);
    }
    const svc = createLabService({ ctx, store, kernel, git: null, runtime: null, orchestrator: null, auto: { statusOf: () => ({ status: 'off' }) } });
    const createNode = (pid, nid) => kernel.executor.commit(pid, {
      actor: { kind: 'system', id: 'r20' },
      mutations: [{ op: 'node.create', node: { id: nid, projectId: pid, title: nid, status: 'planned' } }],
    });

    assert.equal((await createNode('pa', 'n1')).ok, true);
    const rb1 = await createNode('pb', 'n1');
    assert.equal(rb1.ok, true);
    const page1 = svc.walQuery({ projectId: 'pb' });
    assert.equal(page1.entries.length, 1);
    assert.equal(page1.entries[0].seq, 1);
    assert.equal(page1.entries[0].projectSeq, 1);
    assert.equal(page1.entries[0].globalSeq, 2);
    assert.equal(page1.entries[0].revision, rb1.revision);
    assert.equal(page1.entries[0].payload?.rev, rb1.revision);

    const rb2 = await createNode('pb', 'n2');
    assert.equal(rb2.ok, true);
    const page2 = svc.walQuery({ projectId: 'pb', fromSeq: page1.entries[0].seq });
    assert.deepEqual(page2.entries.map((e) => e.nodeId), ['n2']);
    assert.equal(page2.entries[0].revision, rb2.revision);
    assert.equal(page2.entries[0].payload?.rev, rb2.revision);

    const del = await kernel.executor.commit('pb', {
      actor: { kind: 'system', id: 'r20' },
      mutations: [{ op: 'node.delete', nodeId: 'n2' }],
    });
    assert.equal(del.ok, true);
    const tail = svc.walQuery({ projectId: 'pb', fromSeq: 2 });
    assert.equal(tail.entries[0].revision, del.revision);
  } finally {
    kernel.dispose();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Review-21: retentionPlan returns finite numeric counts without NaN/null across empty, SQLite, archived, and mixed projects', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'metainfer-r21-'));
  const legacyDir = path.join(dir, 'legacy');
  await mkdir(legacyDir, { recursive: true });
  const ctx = storeContext(memoryDomain(), {
    kernel: { legacyEventsDir: legacyDir, eventArchiveSegment: 3, walFile: path.join(dir, 'wal.sqlite') },
  });
  const store = await openStore(ctx);
  const kernel = createKernel({ store });
  try {
    await store.saveProject({ id: 'p21', name: 'Ret', brief: 'b', revision: 1, mode: 'manual', counters: { eventSeq: 0, nodes: 0 }, repo: {}, config: {} });
    kernel.load('p21');
    const svc = createLabService({ ctx, store, kernel, git: null, runtime: null, orchestrator: null, auto: { statusOf: () => ({ status: 'off' }) } });

    assert.deepEqual((await svc.retentionPlan('p21')).events, { segments: 0, total: 0, legacy: 0, store: 0 });

    for (let seq = 1; seq <= 8; seq += 1) {
      await writeFile(path.join(legacyDir, 'p21__e' + String(seq).padStart(8, '0') + '.json'), JSON.stringify({ version: 1, record: { seq, at: 100 + seq, type: 'legacy', projectId: 'p21' } }));
    }
    await store.saveProject({ ...store.getProject('p21'), counters: { eventSeq: 8 } });
    for (const nid of ['n1', 'n2']) {
      const r = await kernel.executor.commit('p21', {
        actor: { kind: 'system', id: 'r21' },
        mutations: [{ op: 'node.create', node: { id: nid, projectId: 'p21', title: nid, status: 'planned' } }],
      });
      assert.equal(r.ok, true);
    }
    const archived = await store.archiveEvents('p21', { maxSegments: 2 });
    assert.equal(archived.archived, 6);
    const plan = await svc.retentionPlan('p21');
    assert.deepEqual(plan.events, { segments: 2, total: 10, legacy: 2, store: 2 });
  } finally {
    kernel.dispose();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Review-22: coordinator blocks duplicate per-machine id/localId and active-lease renames while allowing release-then-rename', async (t) => {
  const catalog = [
    { machineId: 'm1', labels: {}, devices: [{ id: 'm1:0', localId: '0', model: 'H100' }, { id: 'm1:1', localId: '1', model: 'H100' }] },
    { machineId: 'm2', labels: {}, devices: [{ id: 'm2:0', localId: '0', model: 'H100' }] },
  ];
  const { coord, call } = await startInMemoryCoordinator(t, catalog, 'c22');

  // Reject duplicate localId on same machine
  const dup = await call('register', {
    instanceId: 'src-m3', machineId: 'm3',
    devices: [{ id: 'm3:a', localId: '0', model: 'H100' }, { id: 'm3:b', localId: '0', model: 'H100' }],
  });
  assert.equal(dup.ok, false);

  // Acquire m1:0
  const a1 = await call('acquire', { holderId: 'h1', projectId: 'p', nodeId: 'n1', requestId: 'r1', machineId: 'm1', amount: 1 });
  assert.equal(a1.ok, true);
  assert.equal(a1.data.status, 'granted');
  assert.deepEqual(a1.data.lease.deviceIds, ['m1:0']);

  // Updating idle m1:1 while keeping active m1:0 intact stays allowed
  const idleUpd = await call('register', {
    instanceId: 'src-m1', machineId: 'm1',
    devices: [{ id: 'm1:0', localId: '0', model: 'H100' }, { id: 'm1:1-idle', localId: '1', model: 'H100' }],
  });
  assert.equal(idleUpd.ok, true);

  // Renaming actively leased m1:0 -> m1:renamed MUST be rejected
  const rename = await call('register', {
    instanceId: 'src-m1', machineId: 'm1',
    devices: [{ id: 'm1:renamed', localId: '0', model: 'H100' }, { id: 'm1:1-idle', localId: '1', model: 'H100' }],
  });
  assert.equal(rename.ok, false);
  assert.equal(coord.status().leases.length, 1);

  // After release, renaming m1:0 -> m1:renamed succeeds and grants m1:renamed
  const rel = await call('release', { leaseId: a1.data.lease.leaseId, holderId: 'h1' });
  assert.equal(rel.ok, true);
  const renameAfter = await call('register', {
    instanceId: 'src-m1', machineId: 'm1',
    devices: [{ id: 'm1:renamed', localId: '0', model: 'H100' }],
  });
  assert.equal(renameAfter.ok, true);
  const a2 = await call('acquire', { holderId: 'h2', projectId: 'p', nodeId: 'n2', requestId: 'r2', machineId: 'm1', amount: 1 });
  assert.equal(a2.data.status, 'granted');
  assert.deepEqual(a2.data.lease.deviceIds, ['m1:renamed']);
});

test('Review-23: Fleet requestForProject intersects require.machineIds with getFleetMachines() and rejects empty intersection', async () => {
  const { requestForProject } = await import('../host/dispatch/project-request.js');
  const project = {
    id: 'p23', mode: 'manual',
    config: { executionMode: 'cluster', resourcePools: { gpu: 2 } },
  };
  const cluster = {
    enabled: true, fleetEnabled: true,
    getStatus: () => ({ machineId: 'local-host', devices: [{ id: 'local-host:0', physicalIndex: 0 }] }),
    getFleetMachines: () => [{ machineId: 'remote-a' }, { machineId: 'remote-b' }],
  };

  // Unconstrained fleet request restricts to configured fleet machines (never local-host) without mutating placementPolicy
  const spec = { require: { gpuModels: ['h100'] } };
  const projWithSpec = { ...project, config: { ...project.config, placementPolicy: { spec } } };
  const req1 = requestForProject(projWithSpec, { projectId: 'p23', id: 'n1', needs: { gpu: 1, machines: 1 }, placement: 'fleet' }, cluster);
  assert.deepEqual(req1.constraints.require.machineIds, ['remote-a', 'remote-b']);
  assert.deepEqual(req1.constraints.require.gpuModels, ['h100']);
  assert.equal(spec.require.machineIds, undefined);

  // Explicit require.machineIds intersects with configured fleet machines
  const projInter = { ...project, config: { ...project.config, placementPolicy: { spec: { require: { machineIds: ['local-host', 'remote-b'] } } } } };
  const req2 = requestForProject(projInter, { projectId: 'p23', id: 'n2', needs: { gpu: 1, machines: 1 }, placement: 'fleet' }, cluster);
  assert.deepEqual(req2.constraints.require.machineIds, ['remote-b']);

  // Empty intersection rejects explicitly
  const projEmpty = { ...project, config: { ...project.config, placementPolicy: { spec: { require: { machineIds: ['local-host'] } } } } };
  assert.throws(() => requestForProject(projEmpty, { projectId: 'p23', id: 'n3', needs: { gpu: 1, machines: 1 }, placement: 'fleet' }, cluster), { code: 'fleet_machine_unavailable' });

  // Gang request needing 2 machines when intersection leaves 1 rejects explicitly
  const projGang = { ...project, config: { ...project.config, placementPolicy: { spec: { require: { machineIds: ['remote-a'] } } } } };
  assert.throws(() => requestForProject(projGang, { projectId: 'p23', id: 'n4', needs: { gpu: 2, machines: 2 }, placement: 'fleet' }, cluster), { code: 'fleet_machine_unavailable' });
});

test('Review-24: incremental changesSince signals partial on non-summary/project mutations and nodeActionsOf matches backend priority rules', async () => {
  const vm = await import('node:vm');
  const { createRequire } = await import('node:module');
  const dir = await mkdtemp(path.join(tmpdir(), 'metainfer-r24-'));
  const ctx = storeContext(memoryDomain(), { kernel: { walFile: path.join(dir, 'wal.sqlite') } });
  const store = await openStore(ctx);
  const kernel = createKernel({ store });
  const clientSrc = await readFile(new URL('../client.js', import.meta.url), 'utf8');
  const dagSrc = await readFile(new URL('../client-src/dag-scene.js', import.meta.url), 'utf8');
  const applyChangeDelta = new Function(dagSrc + '\nreturn applyChangeDelta;')();
  const req = createRequire(import.meta.url);
  const { JSDOM } = req('jsdom');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  const prevWin = globalThis.window, prevDoc = globalThis.document;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  dom.window.__METAINFER_TEST__ = true;
  let factory;
  dom.window.__ModuleLoader__ = { load(args) { factory = args.factory; } };
  try {
    vm.runInThisContext(clientSrc, { filename: 'client.js' });
    const { __dag: dag } = factory(req);
    await store.saveProject({
      id: 'p24', name: 'P24', brief: 'b', revision: 1, mode: 'auto',
      counters: { eventSeq: 0, nodes: 1 }, repo: {}, config: normalizeConfig({ executionMode: 'local', resourcePools: { gpu: 1 } }),
    });
    await store.saveNode('p24', {
      id: 'n-0001', projectId: 'p24', status: 'planned', title: 'Old', prompt: 'old-prompt',
      priority: { class: 'p2' }, needs: { gpu: 0 }, rev: 1, timestamps: { createdAt: 1, updatedAt: 1 },
    });
    kernel.load('p24');
    const svc = createLabService({ ctx, store, kernel, git: {}, runtime: { decorateNodes: (_p, ns) => ns, isRunning: () => false, runningCount: () => 0 }, orchestrator: {}, auto: { statusOf: () => ({ status: 'running' }) } });

    const prev = await svc.getState('p24', null, { http: true });
    await svc.updateNode('p24', 'n-0001', { title: 'New', prompt: 'new-prompt', needs: { gpu: 1 } }, { kind: 'human', id: 'u' });
    const delta = await svc.changesSince('p24', prev.revision);
    assert.equal(delta.partial, true);
    assert.equal(applyChangeDelta(prev, delta), null);
    assert.equal((await svc.changesSince('p24', delta.revision)).unchanged, true);

    assert.equal(dag.nodeActionsOf({ status: 'planned', childCount: 0 }).includes('priority'), true);
    assert.equal(dag.nodeActionsOf({ status: 'proposed', childCount: 0 }).includes('priority'), true);
    assert.equal(dag.nodeActionsOf({ status: 'running', childCount: 0 }).includes('priority'), false);
  } finally {
    dom.window.close();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    kernel.dispose();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Review-25: Host late usage reconciles across transient stale_basis before auto-retry, and OpenSandbox bills failed/cancelled runs', async () => {
  const { createRuntime } = await import('../host/runtime.js');
  const { createBindingWriter } = await import('../host/sandbox-binding.js');
  const { applyMutation, createWorkingSet, DEFAULT_TRANSITIONS } = await import('../host/kernel/mutations.js');
  const { AsyncLocalStorage } = await import('node:async_hooks');

  // Part A: Host runtime slow usage (>150ms) + transient stale_basis on reconcileLateUsage blocks over-budget retry
  {
    const dir = await mkdtemp(path.join(tmpdir(), 'metainfer-r25-host-'));
    const ctxStore = storeContext(memoryDomain(), { kernel: { walFile: path.join(dir, 'wal.sqlite') } });
    const store = await openStore(ctxStore);
    const kernel = createKernel({ store });
    try {
      await store.saveProject({
        id: 'p25', name: 'P25', brief: 'b', revision: 1, mode: 'auto',
        autoState: { status: 'running', startedAt: Date.now() - 1000 },
        counters: { eventSeq: 0, nodes: 1, tokensUsed: 0, costUsd: 0 },
        repo: { path: dir, worktreeRoot: dir, baseBranch: 'main', baseCommit: 'abc' },
        config: normalizeConfig({
          executionMode: 'local', resourcePools: { gpu: 0 },
          routing: { autoRetry: true, maxAutoRetries: 1, retryDelaySeconds: 0 },
          auto: { maxTokens: 100 },
          modelOptions: [{ id: 'm1', provider: 'fake', model: 'test', pricePerMTokIn: 10, pricePerMTokOut: 10 }],
        }),
      });
      await store.saveNode('p25', {
        id: 'n-0001', projectId: 'p25', status: 'planned', title: 't', prompt: 'run',
        needs: { gpu: 0 }, timeboxMs: 60_000, git: { branch: 'b1', worktreePath: dir, baseCommit: 'abc' },
        claim: { leaseId: 'l1', decisionId: 'd1', broker: 'local-pool' },
        hostBudgetReservation: { reservationId: 'r1', brokerId: 'local-pool', bound: { leaseId: 'l1' } },
      });
      kernel.load('p25');
      let activations = 0;
      let injectedStale = false;
      const origCommitLocked = kernel.executor.commitLocked.bind(kernel.executor);
      kernel.executor.commitLocked = async (pid, spec) => {
        if (!injectedStale && spec.mutations?.some((m) => m.eventType === 'node/usage_reconciled')) {
          injectedStale = true;
          return { ok: false, code: 'stale_basis', message: 'injected transient stale_basis' };
        }
        return origCommitLocked(pid, spec);
      };
      const hostCtx = {
        agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'test' }) },
        llm: {},
        agents: { get: () => null, create: async () => ({ agent: {}, dispose() {} }) },
        sessionQuery: {
          async readSurface() {
            await new Promise((r) => setTimeout(r, 220));
            return { events: [{ type: 'assistant/message', data: { usage: { inputTokens: 70, outputTokens: 30, totalTokens: 100 } } }] };
          },
        },
        subagents: {
          async startActivation() {
            activations += 1;
            return { result: Promise.reject(new Error('stream disconnected')), dispose: async () => {} };
          },
        },
      };
      const admission = {
        request: () => ({ status: 'granted', lease: { projectId: 'p25', nodeId: 'n-0001', leaseId: 'l1', broker: 'local-pool', forAttempt: 1 } }),
        verify: () => true, beforeEffects: () => ({ ok: true }),
        release: () => ({ released: true }), finalize: () => ({ released: true }),
      };
      const rt = createRuntime({
        ctx: hostCtx, store, kernel,
        git: { async ensureWorktree() {}, async commitWorktree() { return { headCommit: 'abc', changedFiles: 0 }; } },
        hostAdmission: admission,
      });
      try {
        await rt.start('p25', 'n-0001', {
          decisionId: 'd1', autoGeneration: store.getProject('p25').autoState.startedAt,
          lease: { projectId: 'p25', nodeId: 'n-0001', leaseId: 'l1', broker: 'local-pool', forAttempt: 1 },
        });
        await new Promise((r) => setTimeout(r, 450));
        assert.equal(injectedStale, true);
        assert.equal(activations, 1);
        assert.equal(store.getProject('p25').counters.tokensUsed, 100);
      } finally {
        await rt.dispose();
      }
    } finally {
      kernel.dispose();
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  }

  // Part B: OpenSandbox runtime bills worker.usage on failed and cancelled runs, skipping preflight/unstarted
  for (const kind of ['failed', 'cancelled']) {
    let time = 100_000;
    let n = { id: 'n', projectId: 'p', rev: 1, status: 'planned', currentAttempt: 0, execution: { driver: 'dsh', sandboxProfile: 'prof1' }, needs: { gpu: 1 }, git: { branch: 'b', worktreePath: '/inert/n' }, timeboxMs: 60_000 };
    const p = { id: 'p', revision: 1, config: {}, counters: {} };
    const als = new AsyncLocalStorage();
    let tail = Promise.resolve();
    let permit = false;
    let gen = 0;
    const store = {
      getProject: () => p, getNode: () => n, listProjects: () => [p], listNodes: () => [n],
      isProjectLocked: (id) => als.getStore() === id,
      async withProjectLock(id, fn) { const old = tail; let rel; tail = new Promise((r) => { rel = r; }); await old; try { return await als.run(id, fn); } finally { rel(); } },
      async withWritePermit(fn) { permit = true; try { return await fn(); } finally { permit = false; } },
      saveNode() { throw new Error('direct write'); },
    };
    const kernel = {
      executor: {
        async commitLocked(_id, spec) {
          assert.equal(permit, true);
          const ws = createWorkingSet(p, (id) => (id === n.id ? n : undefined));
          for (const m of spec.mutations) applyMutation(ws, m, { actor: { kind: 'system', id: 'r25' }, now: time, transitions: DEFAULT_TRANSITIONS, causeId: null });
          n = structuredClone(ws.peekNode(n.id));
          p.counters = structuredClone(ws.project.counters ?? {});
          n.rev = ++p.revision;
          return { ok: true, revision: p.revision };
        },
      },
    };
    const writer = createBindingWriter({ store, kernel });
    const bind = (patch, replace = false) => writer({
      expected: { projectId: 'p', nodeId: 'n', attempt: n.currentAttempt, sessionId: n.sessionId, profile: 'prof1', bindingId: n.sandbox?.bindingId ?? null, nodeRev: n.rev },
      binding: { ...(replace ? {} : structuredClone(n.sandbox ?? {})), backend: 'opensandbox', profile: 'prof1', bindingId: replace ? 'b' + n.currentAttempt : n.sandbox.bindingId, attempt: n.currentAttempt, sessionId: n.sessionId, state: 'ready', verifiedClean: false, operations: {}, ...patch },
    });
    let sbx;
    let usageReads = 0;
    let resolveAct;
    const actPromise = new Promise((r) => { resolveAct = r; });
    const admission = {
      async request(pid, nid, options) {
        const lease = { leaseId: 'l' + (++gen), broker: 'sandbox-admission', projectId: pid, nodeId: nid, profile: 'prof1', launchGeneration: 'g' + gen, forAttempt: (n.currentAttempt ?? 0) + 1 };
        const decisionId = 'd' + gen;
        await store.withProjectLock(pid, () => store.withWritePermit(() => kernel.executor.commitLocked(pid, { expectedProjectRevision: p.revision, mutations: [{ op: 'node.claim', nodeId: nid, claim: { leaseId: lease.leaseId, decisionId } }, { op: 'node.update', nodeId: nid, set: { admission: structuredClone(lease) } }] })));
        return sbx.start(pid, nid, { ...options, lease, decisionId });
      },
      async verify() { return true; },
      async release() { return { released: true }; },
    };
    const backend = {
      isSandbox: () => true,
      async preflight() { return { ready: true, blockers: [] }; },
      async prepare() { await bind({ state: 'preparing' }, true); return { status: 'ready', binding: await bind({ state: 'ready' }), prompt: 'remote' }; },
      async collect() { return { files: [], totalBytes: 0, truncated: false }; },
      async release() { return { verifiedClean: true, binding: await bind({ state: 'released', verifiedClean: true, cancelRequested: false, operations: {} }) }; },
      async heartbeat() { return { live: true }; },
    };
    const worker = {
      async select() { return { provider: 'fake', model: 'inert' }; },
      options: (s) => s, schema: { type: 'object' }, normalize: (r) => (r?.summary ? r : null),
      async anchor() { return {}; }, async releaseAnchor() {},
      async usage() { usageReads += 1; return { totalTokens: 101, inputTokens: 100, outputTokens: 1 }; },
    };
    const git = { async ensureWorktree() { return { worktreePath: '/inert/n' }; }, async branchOf() { return 'b'; }, async commitWorktree() { return { head: 'h', committed: true }; } };
    const ctxSbx = { subagents: { async startActivation() { return { result: actPromise, async dispose() {} }; } } };
    sbx = createSandboxRuntime({ ctx: ctxSbx, store, kernel, git, backend, admission, worker, clock: () => time });
    try {
      const started = await sbx.start('p', 'n');
      assert.equal(started.startOutcome.status, 'started');
      if (kind === 'cancelled') {
        await sbx.terminate('p', 'n', 'cancel');
      } else {
        resolveAct({ stopReason: 'failed', structured: { summary: 'err', success: false } });
        for (let i = 0; i < 20; i += 1) await new Promise(setImmediate);
      }
      assert.equal(usageReads, 1);
      assert.equal(n.status, kind);
      assert.equal(n.attempts[0].usage?.totalTokens, 101);
      assert.equal(p.counters.tokensUsed, 101);
    } finally {
      await sbx.dispose();
    }
  }
});

test('Review-26: roleMetrics selects chronologically newest valid sample regardless of sort order and metricsFor prefers persisted snapshotBytes', async () => {
  const { roleMetrics } = await import('../host/observability/metrics.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'metainfer-r26-'));
  const ctx = storeContext(memoryDomain(), { kernel: { walFile: path.join(dir, 'wal.sqlite') } });
  const store = await openStore(ctx);
  const kernel = createKernel({ store });
  try {
    await store.saveProject({ id: 'p26', name: 'P26', brief: 'b', revision: 1, mode: 'manual', counters: { eventSeq: 0 }, config: {} });
    kernel.load('p26');
    for (const n of [1, 3, 2]) {
      await store.saveRun('p26', {
        id: 'r' + n, projectId: 'p26', role: 'advisor', status: 'completed',
        startedAt: n * 100, endedAt: n * 100 + 30, inputBytes: n * 7000, snapshotBytes: n * 500, usage: { totalTokens: n * 100 },
      });
    }
    const svc = createLabService({ ctx, store, kernel, git: null, runtime: null, orchestrator: null, auto: { statusOf: () => ({ status: 'off' }) } });
    const m = await svc.metricsFor('p26');
    assert.equal(m.byRole.advisor.inputBytes.last, 21_000);
    assert.equal(m.byRole.advisor.tokens.last, 300);
    assert.equal(m.advisor.lastBytes, 1500);
    assert.equal(m.advisor.p50Bytes, 1000);

    const unsorted = [
      { role: 'worker', startedAt: 20, inputBytes: 10, usage: { totalTokens: 8 } },
      { role: 'worker', startedAt: 30, inputBytes: 5 },
      { role: 'worker', startedAt: 10, inputBytes: 8, usage: { totalTokens: 3 } },
    ];
    assert.equal(roleMetrics(unsorted).worker.inputBytes.last, 5);
    assert.equal(roleMetrics(unsorted).worker.tokens.last, 8);
  } finally {
    kernel.dispose();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Review-27 & Review-28: delivery preserves ignored manifest/files and dirty skip does not overwrite lastDelivery or emit delivered', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'metainfer-r27-'));
  const repoDir = path.join(dir, 'repo');
  const wtRoot = path.join(dir, 'wts');
  await mkdir(repoDir, { recursive: true });
  await mkdir(wtRoot, { recursive: true });
  const gitExec = (...args) => {
    const out = spawnSync('git', args, { cwd: repoDir, encoding: 'utf8' });
    if (out.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + out.stderr);
    return out.stdout.trim();
  };
  try {
    gitExec('init', '-b', 'main');
    gitExec('config', 'user.email', 'test@example.com');
    gitExec('config', 'user.name', 'Test');
    await writeFile(path.join(repoDir, '.gitignore'), 'METAINFER_DELIVERY.md\nignored.txt\n');
    await writeFile(path.join(repoDir, 'app.js'), 'export const v = 1;\n');
    gitExec('add', '.gitignore', 'app.js');
    gitExec('commit', '-m', 'init');
    const baseCommit = gitExec('rev-parse', 'HEAD');

    gitExec('checkout', '-b', 'exp/winner');
    await writeFile(path.join(repoDir, 'app.js'), 'export const v = 2;\n');
    await writeFile(path.join(repoDir, 'ignored.txt'), 'from-winner\n');
    gitExec('add', '-f', 'app.js', 'ignored.txt');
    gitExec('commit', '-m', 'winner');
    const winnerCommit = gitExec('rev-parse', 'HEAD');
    gitExec('checkout', 'main');

    const subprocess = {
      spawn({ argv, cwd, env }) {
        const child = spawnSync(argv[0], argv.slice(1), { cwd, env: env ?? process.env, encoding: 'utf8' });
        if (child.error) throw child.error;
        const stream = (text) => ({ readFrom: () => ({ text: text ?? '', lossy: false }) });
        return { collected: { stdout: stream(child.stdout), stderr: stream(child.stderr) }, done: Promise.resolve({ exitCode: child.status }) };
      },
    };
    const git = createGitEngine({ subprocess });
    const realRepo = await realpath(repoDir);
    // 1) Existing ignored METAINFER_DELIVERY.md directory must NEVER be deleted
    await mkdir(path.join(realRepo, 'METAINFER_DELIVERY.md'), { recursive: true });
    await writeFile(path.join(realRepo, 'METAINFER_DELIVERY.md', 'keep.txt'), 'precious');
    const projectStub = {
      id: 'p27', name: 'P27',
      repo: { path: realRepo, baseBranch: 'main', baseCommit, worktreeRoot: wtRoot },
      config: { git: { authorName: 'MetaInfer', authorEmail: 'metainfer@localhost' } },
    };
    const winnerNode = { id: 'n-0001', title: 'win', status: 'completed', git: { branch: 'exp/winner', headCommit: winnerCommit } };
    await assert.rejects(() => git.deliverBranchToMain(realRepo, {
      sourceCommit: winnerCommit, targetBranch: 'main', deliveryBranchName: 'metainfer/deliver-1',
      summaryMarkdown: '# Summary\n', project: projectStub,
    }), { code: 'deliver_manifest_collision' });
    assert.equal(await readFile(path.join(realRepo, 'METAINFER_DELIVERY.md', 'keep.txt'), 'utf8'), 'precious');
    await rm(path.join(realRepo, 'METAINFER_DELIVERY.md'), { recursive: true, force: true });

    // 2) Existing ignored untracked ignored.txt must survive merge when winner tracks ignored.txt
    await writeFile(path.join(realRepo, 'ignored.txt'), 'user-local-secret\n');
    await assert.rejects(() => git.deliverBranchToMain(realRepo, {
      sourceCommit: winnerCommit, targetBranch: 'main', deliveryBranchName: 'metainfer/deliver-2',
      summaryMarkdown: null, project: projectStub,
    }), { code: 'deliver_ignored_collision' });
    assert.equal(await readFile(path.join(realRepo, 'ignored.txt'), 'utf8'), 'user-local-secret\n');
    await rm(path.join(realRepo, 'ignored.txt'), { force: true });

    // 3) Dirty worktree skip via LabService preserves previous lastDelivery and emits zero delivered events/notifications
    const ctxStore = storeContext(memoryDomain(), { kernel: { walFile: path.join(dir, 'wal.sqlite') } });
    const store = await openStore(ctxStore);
    const kernel = createKernel({ store });
    try {
      const prevDelivery = { nodeId: 'n-0000', deliveryBranch: 'deliver/prev', appliedToMain: true, deliveredAt: 100 };
      await store.saveProject({
        id: 'p27', name: 'P27', brief: 'b', revision: 1, mode: 'manual',
        counters: { eventSeq: 0, nodes: 1 },
        repo: { path: realRepo, baseBranch: 'main', baseCommit, worktreeRoot: wtRoot },
        lastDelivery: prevDelivery, config: projectStub.config,
      });
      await store.saveNode('p27', { ...winnerNode, projectId: 'p27' });
      kernel.load('p27');
      const notified = [];
      const svc = createLabService({
        ctx: {}, store, kernel, git,
        runtime: { isRunning: () => false, runningCount: () => 0 },
        orchestrator: {}, auto: { statusOf: () => ({ status: 'off' }) },
        notifier: { notify: async (_p, type) => { notified.push(type); } },
      });
      await writeFile(path.join(repoDir, 'app.js'), 'export const v = 999; // dirty\n');
      const res = await svc.deliverToMain('p27', { nodeId: 'n-0001', applyToWorkdir: true });
      assert.equal(res.skipped, true);
      assert.equal(res.branchUpdated, false);
      assert.equal(res.appliedToMain, false);
      assert.deepEqual(store.getProject('p27').lastDelivery, prevDelivery);
      assert.equal(notified.length, 0);
      assert.equal(store.pageEvents('p27').events.some((e) => e.type === 'project/delivered'), false);
    } finally {
      kernel.dispose();
      await store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Review-29: auto.stop() during saveRun lock wait and spend budget exhaustion halt remaining auto roles with zero ghost running runs', async () => {
  const { createOrchestrator } = await import('../host/orchestrator.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'metainfer-r29-'));
  const ctxStore = storeContext(memoryDomain(), { kernel: { walFile: path.join(dir, 'wal.sqlite') } });
  const store = await openStore(ctxStore);
  const kernel = createKernel({ store });
  try {
    const gen = Date.now() - 5000;
    await store.saveProject({
      id: 'p29', name: 'P29', brief: 'b', revision: 0, controllerSessionId: 'ctrl', mode: 'auto',
      autoState: { status: 'running', startedAt: gen },
      counters: { eventSeq: 0, nextNodeSeq: 3, nodes: 2 },
      config: {
        maxRunningNodes: 2, resourcePools: {}, maxNodes: 10, expertsMode: 'hierarchy',
        advisor: { maxProposalsPerPass: 1, maxProposalsPerReviewer: 1, ancestorDepth: 1, acceptMode: 'confirm', maxPendingProposals: 5, timeoutSeconds: 60, reviewers: [] },
        auto: { maxTokens: 100 },
        modelOptions: [{ id: 'f', provider: 'fake', model: 'test', pricePerMTokIn: 10, pricePerMTokOut: 10 }],
      },
      repo: { path: dir, worktreeRoot: dir, baseBranch: 'main', baseCommit: 'base' },
      createdAt: 0, updatedAt: 0,
    });
    await store.saveNode('p29', { id: 'n-0001', projectId: 'p29', title: 'p', prompt: 'p', status: 'completed', git: { headCommit: 'abc' }, report: { summary: 'ok', confidence: 0.9 }, createdBy: 'seed', timestamps: { createdAt: 1, completedAt: 2 } });
    await store.saveNode('p29', { id: 'n-0002', projectId: 'p29', title: 'o', prompt: 'o', status: 'planned', priority: { class: 'p2' }, createdBy: 'seed', timestamps: { createdAt: 3 } });
    kernel.load('p29');

    const calls = [];
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const orchCtx = {
      get: () => null,
      agents: { get: (id) => (id === 'ctrl' ? {} : null) },
      agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'test' }) },
      sessionQuery: { async readSurface() { return { events: [{ type: 'assistant/message', data: { usage: { totalTokens: 100, inputTokens: 100 } } }] }; } },
      subagents: {
        async startActivation(spec) {
          const role = spec.agentPreset.replace('lab-', '');
          calls.push(role);
          const structured = role === 'branch'
            ? { branchId: 'n-0001', health: 'healthy', verified: [], ruledOut: [], candidates: [], escalate: false, reasonCodes: [], evidence: [] }
            : { analysis: 'ok', proposals: [], starts: [], needUserDecision: false };
          return { result: Promise.resolve({ stopReason: 'completed', structured }), dispose: async () => {} };
        },
      },
    };
    const orchestrator = createOrchestrator({ ctx: orchCtx, store, kernel, git: {}, runtime: { start: async () => {} }, cluster: null });
    const auto = createAutoController({ store, kernel, orchestrator });
    try {
      const origCommit = kernel.executor.commit.bind(kernel.executor);
      let held = false;
      kernel.executor.commit = async (pid, spec) => {
        if (!held && spec.mutations?.some((m) => m.op === 'run.put' && m.run?.status === 'running')) {
          held = true;
          entered.resolve();
          await release.promise;
        }
        return origCommit(pid, spec);
      };
      const step = orchestrator.step('p29', 'auto');
      await entered.promise;
      await auto.stop('p29');
      release.resolve();
      try { await step; } catch (e) { if (!['auto_stopped', 'auto_budget_exhausted'].includes(e.code)) throw e; }
      assert.deepEqual(calls, [], 'auto.stop() while waiting on saveRun prevents activation');
      assert.equal(store.listRuns('p29', 20).filter((r) => r.status === 'running').length, 0);
      assert.equal(store.getProject('p29').counters.tokensUsed ?? 0, 0);

      await orchestrator.step('p29', 'manual');
      assert.ok(calls.includes('branch') && calls.includes('scheduler'));
    } finally {
      auto.dispose();
      orchestrator.dispose();
    }
  } finally {
    kernel.dispose();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Review-30: profiler preserves distinct long kernel names across aggregation/compareTraces and clamps maxRows to COMPARE_MAX_ROWS', async () => {
  const { parseTraceDocument, queryKernels, kernelDetail, TRACE_LIMITS } = await import('../host/profiler/trace.js');
  const { compareTraces, COMPARE_MAX_ROWS } = await import('../host/profiler/compare.js');
  const mkTrace = (events, traceId) => parseTraceDocument(JSON.stringify({ traceEvents: events }), { name: traceId + '.json', traceId });
  const mkKernel = (name, dur, ts) => ({ ph: 'X', pid: 0, tid: 7, cat: 'kernel', ts, dur, name, args: {} });
  const prefix = 'void at::native::elementwise_kernel<' + 'TensorIterator<Elementwise<cuda::float16_t, 256>, 128>,'.repeat(9);
  const longA = prefix + 'FunctorAdd>';
  const longB = prefix + 'FunctorSub>';

  const idxA = mkTrace([mkKernel(longA, 11, 10), mkKernel(longB, 3, 30)], 'ta');
  const idxB = mkTrace([mkKernel(longB, 12, 10), mkKernel(longA, 11, 30)], 'tb');
  const qA = queryKernels(idxA);
  assert.equal(qA.total, 2);
  assert.notEqual(qA.rows[0].name, qA.rows[1].name);
  for (const row of qA.rows) assert.ok(row.name.length <= TRACE_LIMITS.maxNameChars);
  assert.equal(kernelDetail(idxA, 1).aggregate.sumUs, 3);

  const cmp = compareTraces([{ index: idxA }, { index: idxB }]);
  assert.equal(cmp.rowCount, 2);
  assert.deepEqual(cmp.rows.map((r) => r.deltaPct[1]).sort((x, y) => x - y), [0, 300]);

  const many = Array.from({ length: COMPARE_MAX_ROWS + 5 }, (_, i) => mkKernel('short_k_' + i, 1, i));
  const capped = compareTraces([{ index: mkTrace(many, 'c1') }, { index: mkTrace(many, 'c2') }], { maxRows: 1000 });
  assert.equal(capped.rowCount, many.length);
  assert.equal(capped.rows.length, COMPARE_MAX_ROWS);
  assert.equal(capped.truncated, true);
});
