/**
 * Comprehensive verification suite for MetaInfer v6 production reliability,
 * semantic deduplication, decoupled on-demand GPU jobs, zero-CLI git bootstrap,
 * deliver-to-main, proactive webhook notifications, and wizard model catalog.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { openStore } from '../host/store.js';
import { createKernel } from '../host/kernel/instance.js';
import { createAutoController } from '../host/auto.js';
import { createGitEngine } from '../host/git-engine.js';
import { createProjects } from '../host/lab/projects.js';
import { createLabService } from '../host/lab-service.js';
import { experimentAttemptStalled, mergeAttemptStalled } from '../host/runtime/activity.js';
import { openAttempt } from '../host/runtime/attempt-lifecycle.js';
import { findSemanticDuplicate, buildActiveDedupRegistry } from '../host/experts/dedup.js';
import { createGpuJobRunner, detectHardcodedGpuVisibility } from '../host/runtime/gpu-job.js';
import { createNotifier, detectWebhookKind, buildWebhookRequest } from '../host/notifier.js';
import { WORKER_RULES } from '../host/prompts.js';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';

test('1. experimentAttemptStalled detects hung regular workers while preserving mergeAttemptStalled contract', () => {
  const now = 1_700_000_000_000;
  assert.equal(experimentAttemptStalled({ kind: 'experiment', phase: 'running', lastActivityAt: now - 16 * 60_000, now }), true);
  assert.equal(experimentAttemptStalled({ kind: 'experiment', phase: 'running', lastActivityAt: now - 5 * 60_000, now }), false);
  assert.equal(experimentAttemptStalled({ kind: 'experiment', phase: 'running', lastActivityAt: now - 90 * 60_000, now, stallMs: 0 }), false);
  assert.equal(experimentAttemptStalled({ kind: 'merge', phase: 'running', lastActivityAt: now - 90 * 60_000, now }), false);
  assert.equal(mergeAttemptStalled({ kind: 'worker', phase: 'running', lastActivityAt: now - 90 * 60_000, now }), false);
});

test('2. openAttempt clamps node deadline to project auto wall-clock budget and hardWallClockStop terminates running nodes', async (t) => {
  const now = Date.now();
  const project = {
    id: 'wall-p',
    mode: 'auto',
    autoState: { status: 'running', startedAt: now - 50 * 60_000, activeWallMs: 0 },
    config: { nodeTimeoutMinutes: 60, auto: { maxWallClockMs: 60 * 60_000, hardWallClockStop: true } },
  };
  const node = {
    id: 'n-0001', status: 'planned', timeboxMs: 60 * 60_000, needs: { gpu: 1 },
    claim: { leaseId: 'lease-1' },
  };
  const lease = { leaseId: 'lease-1', projectId: 'wall-p', nodeId: 'n-0001' };
  const deadline = openAttempt(node, {
    project, lease, sessionId: 's1', anchorSessionId: 'a1',
    selection: { provider: 'p', model: 'm' }, now, autoGeneration: project.autoState.startedAt,
  });
  // Must be clamped to ~10 min remaining instead of 60 min!
  assert.ok(deadline <= now + 10 * 60_000 + 500, `deadline should be clamped to remaining wall clock, got ${(deadline - now) / 60_000}m`);

  // Verify hardWallClockStop kills running nodes and fires notifier
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  t.after(async () => { kernel.dispose(); await store.close(); });
  await store.saveProject({
    id: 'wall-hard', name: 'WallHard', mode: 'auto', repo: {}, revision: 1, counters: { eventSeq: 0 },
    autoState: { status: 'running', startedAt: now - 120_000, activeWallMs: 0 },
    config: { maxRunningNodes: 2, maxNodes: 20, resourcePools: {}, auto: { maxWallClockMs: 60_000, hardWallClockStop: true, maxCycles: 50 } },
    createdAt: now - 120_000, updatedAt: now - 120_000,
  });
  await store.saveNode('wall-hard', { id: 'n-0006', projectId: 'wall-hard', status: 'running', title: 'hung gpu run' });

  const terminated = [];
  const notified = [];
  const auto = createAutoController({
    store, kernel, cluster: null,
    runtime: { terminate: async (pid, nid, kind, opts) => { terminated.push({ pid, nid, kind, code: opts?.code }); } },
    notifier: { notify: (proj, ev, detail) => { notified.push({ id: proj.id, ev, detail }); } },
    orchestrator: { step: async () => ({ created: [], started: [], errors: [] }) },
    dispatchOnce: async () => ({ started: 0, skipped: [] }),
    intervalMs: 60_000,
  });
  t.after(() => auto.dispose());

  // Manually put driver in running with expired wall clock
  await auto.start('wall-hard');
  // Simulate elapsed window by pausing via maxTotalWallClock
  await store.withWritePermit(() => kernel.executor.commit('wall-hard', {
    actor: { kind: 'system', id: 'test' },
    mutations: [{ op: 'project.update', set: { config: { maxRunningNodes: 2, maxNodes: 20, resourcePools: {}, auto: { maxWallClockMs: 60_000, maxTotalWallClockMs: 1, hardWallClockStop: true, maxCycles: 50 } } } }],
  }));
  await new Promise((r) => setTimeout(r, 15));
  await auto.tick();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(auto.statusOf('wall-hard').status, 'paused');
  assert.equal(auto.statusOf('wall-hard').pauseReason, 'maxTotalWallClock');
  assert.equal(terminated.length, 1);
  assert.equal(terminated[0].nid, 'n-0006');
  assert.equal(terminated[0].code, 'project_wall_clock_exceeded');
  assert.equal(notified.length, 1);
  assert.equal(notified[0].ev, 'auto/paused');
});

test('3. kernel atomically accumulates project.counters.tokensUsed and costUsd across node.put and run.put', async (t) => {
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  t.after(async () => { kernel.dispose(); await store.close(); });
  await store.saveProject({
    id: 'tok-p', name: 'Tok', mode: 'manual', repo: {}, revision: 1, counters: { eventSeq: 0, tokensUsed: 0, costUsd: 0 },
    config: { maxRunningNodes: 1, maxNodes: 20, resourcePools: {} }, createdAt: 0, updatedAt: 0,
  });
  await store.saveNode('tok-p', { id: 'n-0001', projectId: 'tok-p', status: 'running', title: 'root', attempts: [] });

  await kernel.executor.commit('tok-p', {
    actor: { kind: 'system', id: 'runtime' },
    mutations: [{
      op: 'node.put',
      node: {
        id: 'n-0001', projectId: 'tok-p', status: 'completed', title: 'root',
        usage: { inputTokens: 1000, outputTokens: 500, totalTokens: 1500 },
        costUsd: 0.125,
        attempts: [{ index: 1, usage: { totalTokens: 1500 }, costUsd: 0.125 }],
      },
      eventType: 'node/completed',
    }],
  });
  await kernel.executor.commit('tok-p', {
    actor: { kind: 'system', id: 'orchestrator' },
    mutations: [{
      op: 'run.put',
      run: {
        id: 'run-1', role: 'lead', status: 'completed',
        usage: { inputTokens: 2000, outputTokens: 400, totalTokens: 2400 },
        costUsd: 0.25,
      },
      eventType: 'lead/finished',
    }],
  });
  const proj = store.getProject('tok-p');
  assert.equal(proj.counters.tokensUsed, 3900);
  assert.equal(proj.counters.costUsd, 0.375);
});

test('4. cross-project semantic dedup catches paraphrased in-flight and completed duplicates', () => {
  const nodes = [
    {
      id: 'n-0015', parentId: 'n-0005', status: 'running',
      title: 'Optimize S2 blockwise FP8 kernel with double-buffered shared memory',
      prompt: 'Implement double-buffered LDS shared memory pipeline for S2 blockwise FP8 matrix multiplication kernel and benchmark throughput on DCU.',
    },
    {
      id: 'n-0016', parentId: 'n-0007', status: 'completed',
      title: 'Audit non-128 aligned fallback paths D1 D2 R1 R2 for accuracy',
      prompt: 'Verify non-128 aligned fallback cases D1, D2, R1, R2 against fp32 reference and check JSON log consistency.',
      report: { success: true, summary: 'All D1/D2/R1/R2 fallback cases passed.' },
    },
  ];
  // Reworded duplicate of running n-0015 under a DIFFERENT parent (like n-0014 vs n-0015)
  const dupRunning = findSemanticDuplicate({
    title: 'S2 blockwise FP8 kernel optimization via double-buffered shared memory',
    prompt: 'Add double-buffered LDS shared memory pipeline to the S2 blockwise FP8 matrix multiplication kernel and measure DCU throughput.',
  }, nodes, { parentId: 'n-0009' });
  assert.equal(dupRunning.duplicate, true);
  assert.equal(dupRunning.code, 'duplicate_in_flight');
  assert.equal(dupRunning.conflictNodeId, 'n-0015');

  // Reworded duplicate of completed n-0016 (like n-0013 vs n-0016)
  const dupCompleted = findSemanticDuplicate({
    title: 'Re-audit non-128 aligned fallback paths D1 D2 R1 R2 accuracy',
    prompt: 'Check non-128 aligned fallback cases D1, D2, R1, R2 against fp32 reference and inspect JSON log consistency.',
  }, nodes, { parentId: 'n-0007' });
  assert.equal(dupCompleted.duplicate, true);
  assert.equal(dupCompleted.code, 'duplicate_completed');
  assert.equal(dupCompleted.conflictNodeId, 'n-0016');

  // Distinct idea must NOT be blocked
  const distinct = findSemanticDuplicate({
    title: 'Fuse RMSNorm epilogue with warp-level quantization into Triton kernel',
    prompt: 'Design a fused RMSNorm + warp quantization epilogue kernel to eliminate global memory roundtrip between attention and MLP.',
  }, nodes, { parentId: 'n-0007' });
  assert.equal(distinct.duplicate, false);

  const registry = buildActiveDedupRegistry(nodes);
  assert.equal(registry.inFlight.length, 1);
  assert.equal(registry.inFlight[0].id, 'n-0015');
  assert.equal(registry.recentCompleted.length, 1);
  assert.equal(registry.recentCompleted[0].id, 'n-0016');
});

test('5. auto rate-limit (429) uses short backoff instead of midnight freeze', async (t) => {
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  t.after(async () => { kernel.dispose(); await store.close(); });
  await store.saveProject({
    id: 'rl-p', name: 'RL', mode: 'auto', repo: {}, revision: 1, counters: { eventSeq: 0 },
    config: { maxRunningNodes: 1, maxNodes: 20, resourcePools: {}, auto: { idleCycleLimit: 99, maxCycles: 99 } },
    createdAt: 0, updatedAt: 0,
  });
  const auto = createAutoController({
    store, kernel, cluster: null,
    dispatchOnce: async () => ({ started: 0, skipped: [] }),
    orchestrator: {
      step: async () => ({
        created: [], started: [],
        errors: ['lead: HTTP 429 rate limit exceeded (requests per minute)'],
        cycle: { errors: ['lead: HTTP 429 rate limit exceeded'] },
      }),
    },
    intervalMs: 60_000,
  });
  t.after(() => auto.dispose());
  await auto.start('rl-p');
  await auto.tick();
  const st = auto.statusOf('rl-p');
  assert.equal(st.status, 'running', '429 rate limit should backoff in running state, not freeze paused until midnight');
  assert.ok(st.quotaResumeAt > Date.now() && st.quotaResumeAt <= Date.now() + 60_000);
});

test('6. decoupled on-demand GPU job runner borrows GPU briefly, bans hardcoded HIP_VISIBLE_DEVICES=0, and hard-kills on timeout', async (t) => {
  assert.ok(detectHardcodedGpuVisibility('HIP_VISIBLE_DEVICES=0 python train.py'));
  assert.ok(detectHardcodedGpuVisibility('export CUDA_VISIBLE_DEVICES=0,1\npython bench.py'));
  assert.equal(detectHardcodedGpuVisibility('export HIP_VISIBLE_DEVICES="${HIP_VISIBLE_DEVICES:-0}"\npython bench.py'), null);
  assert.match(WORKER_RULES, /HIP_VISIBLE_DEVICES=0/);

  const workDir = await realpath(await mkdtemp(path.join(tmpdir(), 'metainfer-gpujob-')));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  await writeFile(path.join(workDir, 'bad_reproduce.sh'), '#!/bin/bash\nHIP_VISIBLE_DEVICES=0 echo boom\n');

  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  t.after(async () => { kernel.dispose(); await store.close(); });
  await store.saveProject({
    id: 'gpu-p', name: 'GpuJob', mode: 'manual', repo: { path: workDir }, revision: 1, counters: { eventSeq: 0 },
    config: { gpuMode: 'on_demand', resourcePools: { gpu: 2 }, maxNodeTimeoutMinutes: 30 },
    createdAt: 0, updatedAt: 0,
  });
  await store.saveNode('gpu-p', {
    id: 'n-0001', projectId: 'gpu-p', status: 'running', title: 'cpu-thinker',
    needs: { gpu: 0 }, git: { worktreePath: workDir },
  });

  const runner = createGpuJobRunner({ store, kernel });

  // Refuses hardcoded GPU in command AND inside referenced .sh script
  await assert.rejects(
    () => runner.runGpuJob('gpu-p', 'n-0001', { command: 'HIP_VISIBLE_DEVICES=0 echo hi' }),
    { code: 'hardcoded_gpu_device' },
  );
  await assert.rejects(
    () => runner.runGpuJob('gpu-p', 'n-0001', { command: 'bash bad_reproduce.sh' }),
    { code: 'hardcoded_gpu_device' },
  );

  // Normal on-demand run gets exclusive GPU env, completes, and immediately releases GPU
  const res = await runner.runGpuJob('gpu-p', 'n-0001', {
    command: 'echo "ALLOC=$METAINFER_ALLOCATED_GPUS HIP=$HIP_VISIBLE_DEVICES"',
    gpu: 1,
    timeoutMinutes: 1,
    label: 'smoke-bench',
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.allocatedDevices, ['0']);
  assert.match(res.stdoutTail, /ALLOC=0 HIP=0/);
  assert.deepEqual(runner.busyDevices(), {}, 'GPU must be freed immediately after command exits');
  assert.equal(store.getNode('gpu-p', 'n-0001').gpuJobs.length, 1);

  // Hung command is deterministically hard-killed on timeout and releases GPU
  const slow = await runner.runGpuJob('gpu-p', 'n-0001', {
    command: 'sleep 30',
    gpu: 1,
    timeoutMinutes: 0.01, // 600ms
    label: 'hung-kernel',
  });
  assert.equal(slow.ok, false);
  assert.equal(slow.timedOut, true);
  assert.deepEqual(runner.busyDevices(), {}, 'GPU must be freed after hard timeout kill');
});

test('7. zero-CLI auto-mkdir + git init -b main + deliverToMain materializes winning code to primary dir', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'metainfer-zero-cli-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'empty-cfg') };
  const subprocess = {
    spawn({ argv, cwd, env: overrides }) {
      const child = spawnSync(argv[0], argv.slice(1), { cwd, env: { ...env, ...overrides }, encoding: 'utf8' });
      if (child.error) throw child.error;
      const stream = (text) => ({ readFrom: () => ({ text, lossy: false }) });
      return { collected: { stdout: stream(child.stdout), stderr: stream(child.stderr) }, done: Promise.resolve({ exitCode: child.status }) };
    },
  };
  const git = createGitEngine({ subprocess }, { reposRoot: path.join(root, 'cache') });
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  t.after(async () => { kernel.dispose(); await store.close(); });

  const newDir = path.join(root, 'brand-new-project');
  // Preview with createIfMissing stays read-only
  const preview = await git.prepareRepo({ repoPath: newDir, preview: true, createIfMissing: true });
  assert.equal(preview.needsInit, true);
  assert.equal(preview.needsMkdir, true);
  assert.equal(preview.defaultBranch, 'main');

  // Create project with createIfMissing + gpuMode=on_demand — zero manual mkdir or git init!
  const projects = createProjects({
    requireProject: (id) => store.getProject(id),
    store, git, kernel,
  });
  const created = await projects.createProject({
    name: 'ZeroCLI',
    brief: 'Test automatic directory creation, git init, on-demand GPU, and delivery',
    repoPath: newDir,
    createIfMissing: true,
    initialPrompt: 'Implement optimized kernel and produce final deliverable script.',
    config: { gpuMode: 'on_demand', resourcePools: { gpu: 1 } },
    needs: { gpu: 1 },
  });
  assert.equal(created.project.repo.baseBranch, 'main');
  assert.equal(created.rootNode.needs.gpu, 0, 'on_demand mode keeps thinking node at 0 GPU');
  assert.equal(created.rootNode.requestedGpu, 1);

  // Create a worktree commit on n-0001 and deliver it back into newDir (main)!
  const wt = await git.ensureWorktree(created.project, created.rootNode);
  await writeFile(path.join(wt.worktreePath, 'final_solution.py'), 'print("S2 83% optimal!")\n');
  const commit = await git.commitWorktree(created.project, { ...created.rootNode, git: { ...created.rootNode.git, worktreePath: wt.worktreePath } }, 'feat: optimal kernel');
  await kernel.executor.commit(created.project.id, {
    actor: { kind: 'system', id: 'test' },
    mutations: [{
      op: 'node.put',
      node: {
        ...created.rootNode,
        status: 'completed',
        git: { ...created.rootNode.git, worktreePath: wt.worktreePath, headCommit: commit.head },
        report: { summary: 'Achieved 83% S2 throughput', success: true, metrics: [{ name: 'S2', value: '83', unit: '%' }], reproduce: ['bash reproduce.sh'] },
      },
      eventType: 'node/completed',
    }],
  });

  const delivered = await projects.deliverToMain(created.project.id, {});
  assert.equal(delivered.nodeId, created.rootNode.id);
  assert.equal(delivered.appliedToMain, true);
  assert.equal(await readFile(path.join(newDir, 'final_solution.py'), 'utf8'), 'print("S2 83% optimal!")\n');
  const manifestText = await readFile(path.join(newDir, 'METAINFER_DELIVERY.md'), 'utf8');
  assert.match(manifestText, /Achieved 83% S2 throughput/);
});

test('8. notifier formats Feishu/DingTalk/WeCom/Slack payloads, respects cooldown, and supports test ping', async () => {
  assert.equal(detectWebhookKind('https://open.feishu.cn/open-apis/bot/v2/hook/abc'), 'feishu');
  assert.equal(detectWebhookKind('https://oapi.dingtalk.com/robot/send?access_token=xyz'), 'dingtalk');
  assert.equal(detectWebhookKind('https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=123'), 'wecom');
  assert.equal(detectWebhookKind('https://hooks.slack.com/services/A/B/C'), 'slack');
  assert.equal(detectWebhookKind('https://example.com/hook'), 'generic');

  const sent = [];
  const notifier = createNotifier({
    env: {},
    fetchImpl: async (url, init) => {
      sent.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 200 };
    },
  });
  const project = {
    id: 'p-notify', name: 'NotifyLab',
    config: {
      notifications: {
        enabled: true,
        cooldownMs: 60_000,
        webhooks: [{ url: 'https://open.feishu.cn/open-apis/bot/v2/hook/test1', kind: 'auto' }],
      },
    },
  };
  const r1 = await notifier.dispatch(project, 'auto/paused', { reason: 'needUserDecision', note: 'Approve FP8 branch?' });
  assert.equal(r1.sent, 1);
  assert.equal(sent[0].body.msg_type, 'interactive');
  // Second identical alert inside cooldown is suppressed
  const r2 = await notifier.dispatch(project, 'auto/paused', { reason: 'needUserDecision', note: 'Approve FP8 branch?' });
  assert.equal(r2.skipped, 'cooldown');
  // Explicit test ping bypasses cooldown
  const r3 = await notifier.sendTest(project);
  assert.equal(r3.sent, 1);
  assert.equal(sent.length, 2);

  // Sanity check DingTalk request builder
  const dt = buildWebhookRequest({ url: 'https://oapi.dingtalk.com/robot/send?access_token=abc', kind: 'auto' }, { title: 'Hi', text: 'Body' });
  assert.equal(dt.kind, 'dingtalk');
  assert.equal(JSON.parse(dt.body).msgtype, 'markdown');
});

test('9. service.getModels works without projectId for project creation wizard', async (t) => {
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  t.after(async () => { kernel.dispose(); await store.close(); });
  const service = createLabService({
    ctx: {
      effect: () => {},
      get: () => null,
      logger: { info() {}, warn() {} },
      llm: { listProviders: () => [{ id: 'deepseek', models: [{ id: 'deepseek-reasoner', reasoningEfforts: ['low', 'medium', 'high'] }] }] },
    },
    store, git: null, kernel,
  });
  const catalog = await service.getModels('');
  assert.ok(catalog && typeof catalog === 'object');
  assert.ok(Array.isArray(catalog.providers));
  assert.ok(catalog.promptDefaults && typeof catalog.promptDefaults.workerPrefix === 'string');
});


// --- Round 2 adversarial audit regression tests ---

test('10. gpu_job_run: cluster acquire uses amount/requestId/deviceIds + cancels queued tickets', async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), 'metainfer-gpujob-cluster-'));
  try {
    const project = {
      id: 'p-cl',
      name: 'cluster-test',
      repo: { path: workDir },
      config: {
        executionMode: 'cluster',
        gpuMode: 'on_demand',
        resourcePools: { gpu: 4 },
        devicePolicy: { mode: 'pinned', physicalDevices: [2, 3] },
        maxNodeTimeoutMinutes: 10,
      },
    };
    const node = { id: 'n-0001', status: 'running', sessionId: 'sess-1', git: { worktreePath: workDir } };
    const store = {
      getProject: (id) => (id === 'p-cl' ? project : null),
      getNode: (pid, nid) => (pid === 'p-cl' && nid === 'n-0001' ? node : null),
      listProjects: () => [project],
      listNodes: () => [node],
    };

    const calls = { acquire: [], release: [], cancelQueued: [] };
    const cluster = {
      enabled: true,
      getStatus: () => ({
        machineId: 'pclab27',
        devices: [
          { id: 'pclab27:gpu2', physicalIndex: 2 },
          { id: 'pclab27:gpu3', physicalIndex: 3 },
        ],
      }),
      async acquire(req) {
        calls.acquire.push(req);
        return { status: 'granted', lease: { leaseId: 'cl-lease-99', deviceIds: ['pclab27:gpu2', 'pclab27:gpu3'] } };
      },
      async release(leaseId) { calls.release.push(leaseId); return { status: 'released' }; },
      async cancelQueued(req) { calls.cancelQueued.push(req); return { status: 'cancelled' }; },
    };

    const runner = createGpuJobRunner({ store, cluster });
    const res = await runner.runGpuJob('p-cl', 'n-0001', {
      command: 'echo "DEVS=$HIP_VISIBLE_DEVICES"',
      gpu: 2,
      timeoutMinutes: 1,
    });
    assert.equal(res.ok, true);
    assert.deepEqual(res.allocatedDevices, ['2', '3']);
    assert.match(res.stdoutTail, /DEVS=2,3/);
    assert.equal(calls.acquire.length, 1);
    assert.equal(calls.acquire[0].amount, 2);
    assert.ok(calls.acquire[0].requestId.startsWith('gpujob:p-cl:n-0001:'));
    assert.deepEqual(calls.acquire[0].allowedDeviceIds, ['pclab27:gpu2', 'pclab27:gpu3']);
    assert.deepEqual(calls.release, ['cl-lease-99']);

    // Queued cluster response must cancel the queued ticket instead of leaking it
    cluster.acquire = async (req) => {
      calls.acquire.push(req);
      return { status: 'queued', queueTicket: 'qt-42' };
    };
    await assert.rejects(
      () => runner.runGpuJob('p-cl', 'n-0001', { command: 'echo hi', gpu: 2 }),
      (err) => err.code === 'gpu_busy',
    );
    assert.equal(calls.cancelQueued.length, 1);
    assert.equal(calls.cancelQueued[0].queueTicket, 'qt-42');
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('11. gpu_job_run: rejects opensandbox isolation bypass, cross-node worker hijack, and avoids physicalOwners collision', async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), 'metainfer-gpujob-sec-'));
  try {
    const sbProject = {
      id: 'p-sb',
      name: 'sb',
      repo: { path: workDir },
      config: { executionMode: 'opensandbox', resourcePools: { gpu: 2 } },
    };
    const localProject = {
      id: 'p-loc',
      name: 'loc',
      repo: { path: workDir },
      config: { executionMode: 'local', gpuMode: 'on_demand', resourcePools: { gpu: 2 } },
    };
    const holderNode = {
      id: 'n-holder',
      status: 'running',
      sessionId: 'sess-holder',
      lease: { leaseId: 'local-1', physicalDevices: [0] },
      git: { worktreePath: workDir },
    };
    const thinkNode = {
      id: 'n-think',
      status: 'running',
      sessionId: 'sess-think',
      needs: { gpu: 0 },
      git: { worktreePath: workDir },
    };
    const doneNode = {
      id: 'n-done',
      status: 'completed',
      sessionId: 'sess-done',
      git: { worktreePath: workDir },
    };
    const store = {
      getProject: (id) => (id === 'p-sb' ? sbProject : id === 'p-loc' ? localProject : null),
      getNode: (pid, nid) => {
        if (pid === 'p-sb' && nid === 'n-1') return { id: 'n-1', status: 'running', git: { worktreePath: workDir } };
        if (pid === 'p-loc') return [holderNode, thinkNode, doneNode].find((n) => n.id === nid) ?? null;
        return null;
      },
      listProjects: () => [localProject],
      listNodes: (pid) => (pid === 'p-loc' ? [holderNode, thinkNode, doneNode] : []),
    };

    const runner = createGpuJobRunner({ store });

    // OpenSandbox must be rejected fail-closed
    await assert.rejects(
      () => runner.runGpuJob('p-sb', 'n-1', { command: 'echo escape', gpu: 1 }),
      (err) => err.code === 'gpu_job_unsupported_in_sandbox',
    );

    // Worker from another session cannot run commands inside n-think's worktree
    await assert.rejects(
      () => runner.runGpuJob('p-loc', 'n-think', { command: 'echo hijack', gpu: 1 }, { agent: { session: { id: 'sess-other', agentPreset: 'lab-worker' } } }),
      (err) => err.code === 'forbidden',
    );

    // Worker cannot execute on a completed node
    await assert.rejects(
      () => runner.runGpuJob('p-loc', 'n-done', { command: 'echo stale', gpu: 1 }, { agent: { session: { id: 'sess-done', agentPreset: 'lab-worker' } } }),
      (err) => err.code === 'bad_state',
    );

    // Legitimate worker on n-think MUST avoid GPU 0 held by n-holder and receive GPU 1
    const res = await runner.runGpuJob(
      'p-loc',
      'n-think',
      { command: 'echo "ALLOC=$HIP_VISIBLE_DEVICES"', gpu: 1, timeoutMinutes: 1 },
      { agent: { session: { id: 'sess-think', agentPreset: 'lab-worker' } } },
    );
    assert.equal(res.ok, true);
    assert.deepEqual(res.allocatedDevices, ['1']);
    assert.match(res.stdoutTail, /ALLOC=1/);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('12. semantic dedup preserves legitimate shape/hyperparameter sweeps while blocking paraphrased duplicates', () => {
  const existing = [
    {
      id: 'n-0005',
      parentId: 'n-0001',
      status: 'running',
      title: 'Benchmark FP8 GEMM kernel on S1 with tile_64 and lr 1e-4',
      prompt: 'Tune FP8 GEMM kernel for shape S1 using tile_64 block size and learning rate 1e-4 on DCU.',
    },
  ];
  const sweep = findSemanticDuplicate({
    title: 'Benchmark FP8 GEMM kernel on S2 with tile_128 and lr 3e-4',
    prompt: 'Tune FP8 GEMM kernel for shape S2 using tile_128 block size and learning rate 3e-4 on DCU.',
  }, existing, { parentId: 'n-0001' });
  assert.equal(sweep.duplicate, false, 'legitimate S1/tile_64 vs S2/tile_128 sweep should NOT be blocked');

  const trueDup = findSemanticDuplicate({
    title: 'Verify FP8 GEMM kernel on S1 with tile_64 and lr 1e-4',
    prompt: 'Tune FP8 GEMM kernel for shape S1 using tile_64 block size and learning rate 1e-4 on DCU.',
  }, existing, { parentId: 'n-0002' });
  assert.equal(trueDup.duplicate, true);
  assert.equal(trueDup.code, 'duplicate_in_flight');
});

test('13. createProposals in on_demand mode allows L1 createChild without throwing needs_required and stores requestedGpu', async () => {
  const { createProposals } = await import('../host/experts/proposals.js');
  const project = {
    id: 'p-od',
    name: 'on-demand',
    revision: 1,
    repo: { path: '/tmp/fake', worktreeRoot: '/tmp/fake-wt', baseCommit: 'a'.repeat(40) },
    counters: { nextNodeSeq: 2, nodes: 1 },
    config: {
      executionMode: 'local',
      gpuMode: 'on_demand',
      resourcePools: { gpu: 2 },
      nodeTimeoutMinutes: 10,
      maxNodeTimeoutMinutes: 60,
      maxNodes: 20,
      execution: { defaultProfile: 'host', profiles: { host: { driver: 'dsh' } } },
    },
  };
  const parent = {
    id: 'n-0001',
    projectId: 'p-od',
    title: 'Root baseline',
    prompt: 'Measure baseline latency.',
    status: 'completed',
    needs: { gpu: 0 },
    requestedGpu: 1,
    git: { headCommit: 'a'.repeat(40), branch: 'dshex/p-od/n-0001', worktreePath: '/tmp/fake-wt/n-0001' },
    timestamps: { createdAt: 1, completedAt: 2 },
  };
  const nodesMap = new Map([[parent.id, parent]]);
  const store = {
    getProject: () => project,
    listNodes: () => [...nodesMap.values()],
    getNode: (_pid, nid) => nodesMap.get(nid) ?? null,
    withProjectLock: (_pid, fn) => fn(),
  };
  const git = {
    commitWorktree: async () => ({ head: 'b'.repeat(40) }),
    tagCommit: async () => {},
  };
  const commitMutations = async (_pid, muts) => {
    for (const m of muts) {
      if (m.op === 'node.create' && m.node) nodesMap.set(m.node.id, m.node);
    }
    project.revision += 1;
    return { ok: true, revision: project.revision };
  };
  const proposals = createProposals({
    store,
    git,
    requireProject: () => project,
    commitMutations,
    reviewClaims: { claim: () => ({ ok: true }), releaseAll: () => {} },
  });

  const applied = await proposals.applyAdvisorOutput(
    project.id,
    { id: 'c-1', advisorRunId: 'r-1' },
    {
      proposals: [{
        parentId: 'n-0001',
        title: 'Try fused kernel v2',
        prompt: 'Implement fused Triton epilogue and verify latency using gpu_job_run.',
        needs: { gpu: 1 },
        timeboxMinutes: 15,
      }],
    },
    [],
    { createdBy: 'lead', runId: 'r-1' },
  );
  assert.deepEqual(applied.rejected, []);
  assert.deepEqual(applied.createdNodeIds, ['n-0002']);
  const child = nodesMap.get('n-0002');
  assert.equal(child.needs.gpu, 0);
  assert.equal(child.requestedGpu, 1);
});

test('14. auto: transient missing_structured_output backs off up to 2 streaks without tripping errors breaker, and stop() saves activeWallMs + notifies', async () => {
  const project = {
    id: 'p-fmt',
    name: 'Format-Backoff',
    mode: 'auto',
    revision: 1,
    config: {
      maxNodes: 20,
      auto: { maxCycles: 20, maxWallClockMs: 3600_000, maxTotalWallClockMs: 0, idleCycleLimit: 5 },
      notifications: { enabled: true, webhooks: [{ url: 'https://example.com/hook', kind: 'generic' }] },
    },
    counters: { tokensUsed: 0, costUsd: 0 },
  };
  const store = {
    getProject: () => project,
    listProjects: () => [project],
    listNodes: () => [],
    listRuns: () => [],
    getRun: () => null,
  };
  const kernel = {
    executor: { commit: async () => ({ ok: true, revision: ++project.revision }) },
  };
  const notified = [];
  const notifier = {
    notify: (_p, eventType, detail) => notified.push({ eventType, detail }),
  };
  let calls = 0;
  const orchestrator = {
    pendingCandidateCount: () => 0,
    blockedCandidateCount: () => 0,
    cancelProjectRuns: async () => {},
    step: async () => {
      calls += 1;
      return {
        created: [],
        started: [],
        skipped: [{ stage: 'advisor', reason: 'lead_failed' }],
        errors: ['lead: completed without a valid structured result [code=missing_structured_output; retryable=false]'],
        cycle: {
          leadStatus: 'failed',
          leadFailure: { errorCode: 'missing_structured_output', retryable: false, errorDetail: { missingStructured: true } },
          skipped: [{ stage: 'advisor', reason: 'lead_failed' }],
        },
      };
    },
  };
  const auto = createAutoController({ store, kernel, orchestrator, notifier, intervalMs: 60_000 });
  try {
    await auto.start('p-fmt');
    await new Promise((r) => setTimeout(r, 30));
    // First invalid_json failure backs off without incrementing errorStreak or pausing
    const s1 = auto.statusOf('p-fmt');
    assert.equal(calls >= 1, true);
    assert.equal(s1.status, 'running');
    assert.equal(s1.errorStreak, 0);
    assert.equal(s1.lastLeadRetryable, true);
    assert.ok(s1.leadBackoffUntil > Date.now());

    // Simulate elapsed time and call stop(): activeWallMs preserved and auto/stopped notified
    await new Promise((r) => setTimeout(r, 25));
    await auto.stop('p-fmt');
    const s2 = auto.statusOf('p-fmt');
    assert.equal(s2.status, 'off');
    assert.ok(s2.activeWallMs >= 15);
    assert.ok(notified.some((n) => n.eventType === 'auto/stopped'));
  } finally {
    auto.dispose();
  }
});

test('15. notifier formats auto/waiting and auto/stopped events cleanly', async () => {
  const sent = [];
  const notifier = createNotifier({
    fetchImpl: async (url, init) => {
      sent.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 200 };
    },
    env: {},
  });
  const project = {
    id: 'p-n2',
    name: 'AlertLab',
    config: {
      notifications: {
        enabled: true,
        webhooks: [{ url: 'https://example.com/hook', kind: 'generic' }],
        cooldownMs: 0,
      },
    },
  };
  const r1 = await notifier.dispatch(project, 'auto/waiting', { reason: 'awaitingConfirmation', note: '2 proposals ready' });
  const r2 = await notifier.dispatch(project, 'auto/stopped', { activeWallMs: 180_000 });
  assert.equal(r1.sent, 1);
  assert.equal(r2.sent, 1);
  assert.match(sent[0].body.title, /等待人工确认/);
  assert.match(sent[1].body.title, /已结束\/停止/);
  assert.match(sent[1].body.text, /3 分钟/);
});


// --- Round 3 red-team regression tests ---

test('16. gpu_job_run: honors allowedPhysicalDevices, clamps to node.deadlineAt, and aborts active child on node termination', async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), 'metainfer-gpujob-r3-'));
  try {
    const project = {
      id: 'p-r3',
      name: 'r3-allowlist',
      repo: { path: workDir },
      config: {
        executionMode: 'local',
        resourcePools: { gpu: 4 },
        devicePolicy: { allowedPhysicalDevices: [5, 6] },
        maxNodeTimeoutMinutes: 10,
      },
    };
    const expiredNode = {
      id: 'n-expired',
      status: 'running',
      deadlineAt: Date.now() - 1000,
      git: { worktreePath: workDir },
    };
    const liveNode = {
      id: 'n-live',
      status: 'running',
      deadlineAt: Date.now() + 60_000,
      git: { worktreePath: workDir },
    };
    const store = {
      getProject: (id) => (id === 'p-r3' ? project : null),
      getNode: (pid, nid) => (pid === 'p-r3' ? (nid === 'n-expired' ? expiredNode : nid === 'n-live' ? liveNode : null) : null),
      listProjects: () => [project],
      listNodes: () => [expiredNode, liveNode],
    };
    const runner = createGpuJobRunner({ store });

    // Elapsed deadline is rejected immediately
    await assert.rejects(
      () => runner.runGpuJob('p-r3', 'n-expired', { command: 'echo late', gpu: 1 }),
      (err) => err.code === 'node_deadline_elapsed',
    );

    // allowedPhysicalDevices (without physicalDevices) must allocate card 5, not 0!
    const okRes = await runner.runGpuJob('p-r3', 'n-live', { command: 'echo "CARD=$HIP_VISIBLE_DEVICES"', gpu: 1 });
    assert.equal(okRes.ok, true);
    assert.deepEqual(okRes.allocatedDevices, ['5']);
    assert.match(okRes.stdoutTail, /CARD=5/);

    // Aborting node kills active gpu_job_run child promptly and releases GPU
    const jobPromise = runner.runGpuJob('p-r3', 'n-live', { command: 'sleep 30', gpu: 1, timeoutMinutes: 5 });
    await new Promise((r) => setTimeout(r, 120));
    const abortedCount = runner.abortNodeJobs('p-r3', 'n-live');
    assert.equal(abortedCount, 1);
    const abortedRes = await jobPromise;
    assert.equal(abortedRes.ok, false);
    assert.equal(abortedRes.abortedByNode, true);
    assert.equal(abortedRes.status, 'aborted');
    assert.deepEqual(runner.busyDevices(), {});
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('17. normalizeConfig allows explicit on_demand with opensandbox and devicePolicy while still blocking container runner', async () => {
  const { normalizeConfig } = await import('../host/lab/config.js');
  const sbOnDemand = normalizeConfig(
    { gpuMode: 'on_demand' },
    { executionMode: 'opensandbox', resourcePools: { gpu: 1 }, execution: { defaultProfile: 'sb', profiles: { sb: { driver: 'dsh', sandboxProfile: 'pclab27' } } } },
  );
  assert.equal(sbOnDemand.gpuMode, 'on_demand');

  const dpOnDemand = normalizeConfig({
    executionMode: 'local',
    devicePolicy: { physicalDevices: [0] },
    gpuMode: 'on_demand',
    resourcePools: { gpu: 1 },
  });
  assert.equal(dpOnDemand.gpuMode, 'on_demand');

  // Existing on_demand project later enables devicePolicy without passing gpuMode -> preserves on_demand (now supported via kernel cgroup)
  const upgraded = normalizeConfig(
    { devicePolicy: { allowedPhysicalDevices: [2, 3] } },
    { executionMode: 'local', gpuMode: 'on_demand', resourcePools: { gpu: 2 } },
  );
  assert.equal(upgraded.gpuMode, 'on_demand');

  // Legacy container runner still rejects explicit on_demand
  assert.throws(
    () => normalizeConfig({
      executionMode: 'local',
      gpuMode: 'on_demand',
      resourcePools: { gpu: 1 },
      execution: { defaultProfile: 'c', profiles: { c: { driver: 'dsh', runner: 'container', containerImage: 'img:latest' } } },
    }),
    (err) => err.code === 'bad_request' && /on_demand/.test(err.message),
  );
});

test('18. prepareLocal refuses nested missing dir inside parent git repo BEFORE mkdir, and deliverBranchToMain survives *.md in .gitignore', async () => {
  const { stat } = await import('node:fs/promises');
  const root = await mkdtemp(path.join(tmpdir(), 'metainfer-git-r3-'));
  try {
    const { spawn: sp } = await import('node:child_process');
    const git = createGitEngine({
      subprocess: {
        spawn({ argv, cwd, env }) {
          const child = sp(argv[0], argv.slice(1), { cwd, env: env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'] });
          const outChunks = [];
          const errChunks = [];
          child.stdout?.on('data', (c) => outChunks.push(c));
          child.stderr?.on('data', (c) => errChunks.push(c));
          const done = new Promise((resolve) => child.on('close', (code) => resolve({ exitCode: code ?? 1 })));
          return {
            done,
            collected: {
              stdout: { readFrom: () => ({ text: Buffer.concat(outChunks).toString('utf8'), truncated: false }) },
              stderr: { readFrom: () => ({ text: Buffer.concat(errChunks).toString('utf8'), truncated: false }) },
            },
          };
        },
      },
    });
    const parentRepo = path.join(root, 'parent-repo');
    await git.prepareRepo({ repoPath: parentRepo, createIfMissing: true, baseBranch: 'main' });

    // Missing subdir inside parentRepo with allowNestedRepo=false must fail WITHOUT creating the dir
    const nestedMissing = path.join(parentRepo, 'should-not-exist');
    await assert.rejects(
      () => git.prepareRepo({ repoPath: nestedMissing, createIfMissing: true, allowNestedRepo: false }),
      (err) => err.code === 'repo_not_root',
    );
    await assert.rejects(() => stat(nestedMissing), (err) => err.code === 'ENOENT');

    // Repo with `*.md` in .gitignore still commits METAINFER_DELIVERY.md via `git add -f`
    await writeFile(path.join(parentRepo, '.gitignore'), '*.md\n', 'utf8');
    const head = await git.resolveBranch(parentRepo, 'main');
    const { execFileSync } = await import('node:child_process');
    execFileSync('git', ['-C', parentRepo, 'add', '.gitignore']);
    execFileSync('git', ['-C', parentRepo, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-m', 'ignore md']);
    const deliv = await git.deliverBranchToMain(parentRepo, {
      sourceCommit: head,
      targetBranch: 'main',
      deliveryBranchName: 'metainfer/deliver-r3',
      applyToWorkdir: true,
      summaryMarkdown: '# Delivered even with *.md in .gitignore\n',
    });
    assert.equal(deliv.appliedToMain, true);
    const md = await readFile(path.join(parentRepo, 'METAINFER_DELIVERY.md'), 'utf8');
    assert.match(md, /Delivered even with/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('19. notifier filters envWebhooks by DEFAULT_EVENTS unless force=true', async () => {
  const sent = [];
  const notifier = createNotifier({
    fetchImpl: async (url, init) => {
      sent.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 200 };
    },
    env: { METAINFER_WEBHOOK_URL: 'https://example.com/env-hook' },
  });
  const project = { id: 'p-env', name: 'EnvFilter', config: {} };
  const skipped = await notifier.dispatch(project, 'some/unlisted_event', {}, { force: false });
  assert.equal(skipped.sent, 0);
  assert.equal(sent.length, 0);
  const sentRes = await notifier.dispatch(project, 'auto/paused', { reason: 'maxTotalWallClock' }, { force: false });
  assert.equal(sentRes.sent, 1);
  assert.equal(sent.length, 1);
});


// --- Round 4 red-team regression tests ---

test('20. gpu_job_run: abortNodeJobs cancels queued GPU waiters so terminated nodes never spawn ghost jobs', async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), 'metainfer-gpujob-r4-'));
  try {
    const project = {
      id: 'p-r4',
      name: 'r4-queue',
      repo: { path: workDir },
      config: { executionMode: 'local', resourcePools: { gpu: 1 }, maxNodeTimeoutMinutes: 10 },
    };
    const n1 = { id: 'n-0001', status: 'running', git: { worktreePath: workDir } };
    const n2 = { id: 'n-0002', status: 'running', git: { worktreePath: workDir } };
    const store = {
      getProject: (id) => (id === 'p-r4' ? project : null),
      getNode: (pid, nid) => (pid === 'p-r4' ? (nid === 'n-0001' ? n1 : nid === 'n-0002' ? n2 : null) : null),
      listProjects: () => [project],
      listNodes: () => [n1, n2],
    };
    const runner = createGpuJobRunner({ store });
    // n1 holds the sole GPU briefly
    const job1 = runner.runGpuJob('p-r4', 'n-0001', { command: 'sleep 0.5', gpu: 1 });
    await new Promise((r) => setTimeout(r, 60));
    // n2 queues behind n1
    const job2 = runner.runGpuJob('p-r4', 'n-0002', { command: 'echo ghost-must-not-run', gpu: 1, queueWaitMs: 10_000 });
    await new Promise((r) => setTimeout(r, 40));
    // Abort n2 while still queued -> must reject immediately with gpu_job_aborted
    const aborted = runner.abortNodeJobs('p-r4', 'n-0002');
    assert.equal(aborted, 1);
    await assert.rejects(() => job2, (err) => err.code === 'gpu_job_aborted');
    const r1 = await job1;
    assert.equal(r1.ok, true);
    assert.deepEqual(runner.busyDevices(), {});
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('21. notifier ignores non-http(s) webhook URLs and testNotification rejects invalid schemes', async () => {
  const sent = [];
  const notifier = createNotifier({
    fetchImpl: async (url) => { sent.push(url); return { ok: true, status: 200 }; },
    env: {},
  });
  const badProject = {
    id: 'p-badwh',
    name: 'BadWH',
    config: { notifications: { enabled: true, webhooks: [{ url: 'file:///etc/passwd' }, { url: 'javascript:alert(1)' }] } },
  };
  const res = await notifier.sendTest(badProject);
  assert.equal(res.sent, 0);
  assert.equal(sent.length, 0);

  const service = createLabService({
    ctx: {},
    store: { getProject: () => badProject },
    git: {},
    runtime: {},
    notifier,
  });
  await assert.rejects(
    () => service.testNotification('p-badwh', { notifications: { webhooks: [{ url: 'ftp://evil.example/hook' }] } }),
    (err) => err.code === 'bad_request',
  );
});
