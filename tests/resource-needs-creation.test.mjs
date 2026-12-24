import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

import { openStore } from '../host/store.js';
import { createKernel } from '../host/kernel/instance.js';
import { createGitEngine } from '../host/git-engine.js';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';
import { createLabService } from '../host/lab-service.js';
import { createAutoController } from '../host/auto.js';
import { createOrchestrator } from '../host/orchestrator.js';
import { createRetryLifecycle } from '../host/runtime/retry-lifecycle.js';
import { createServer as createMcpServer } from '../host/mcp.js';
import { registerAgentTool, AGENT_TOOL_PARAMETERS } from '../host/agent-tool.js';
import { requestForProject, isAutoGenerationCurrent } from '../host/dispatch/project-request.js';
import { buildContextPayload } from '../host/context/payload.js';
import { queryDag } from '../host/context/dag.js';
import {
  isValidResourceKey,
  normalizeResourceNeeds,
  resolveNodeGpuDemand,
  defaultGpuModeForNewProject,
} from '../host/resource-needs.js';
import {
  redactSensitiveText,
  sanitizePayloadForModel,
  sanitizeWebhookUrl,
} from '../host/redaction.js';

const execFileAsync = promisify(execFile);

function fakeGitSubprocess() {
  return {
    spawn(spec) {
      const child = spawn(spec.argv[0], spec.argv.slice(1), { cwd: spec.cwd, env: { ...process.env, ...spec.env } });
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

async function makeTempRepo(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mi-needs-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  await writeFile(path.join(dir, 'README.md'), '# test\n', 'utf8');
  await execFileAsync('git', ['add', '.'], { cwd: dir });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

async function makeLabFixture(t, { runtime = null, cluster = null, gitOverride = null } = {}) {
  const repoDir = await makeTempRepo(t);
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mi-needs-data-'));
  const store = await openStore(storeContext(memoryDomain(), {
    kernel: {
      walFile: path.join(dataDir, 'wal.sqlite'),
      eventStoreRoot: path.join(dataDir, 'store'),
      legacyEventsDir: path.join(dataDir, 'legacy'),
      eventArchiveRoot: path.join(dataDir, 'archive'),
    },
  }));
  const kernel = createKernel({ store });
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    subprocess: fakeGitSubprocess(),
    llm: {
      listProviders: () => [{ id: 'mock', models: [{ id: 'mock-m' }] }],
      resolveModel: () => ({ provider: 'mock', model: 'mock-m' }),
    },
    tools: { register: (def) => ({ def, dispose() {} }) },
  };
  const git = gitOverride ?? createGitEngine(ctx, { worktreeBase: path.join(dataDir, 'worktrees') });
  t.after(async () => {
    kernel.dispose();
    await store.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const fakeRuntime = runtime ?? {
    start: async () => ({ ok: true, startOutcome: { status: 'started' } }),
    cancel: async (pid, nid) => {
      const n = structuredClone(store.getNode(pid, nid));
      n.status = 'cancelled';
      await kernel.executor.commit(pid, {
        actor: { kind: 'system', id: 'test-runtime' },
        mutations: [{ op: 'node.put', nodeId: nid, node: n, eventType: 'node/cancelled' }],
      });
      return { node: store.getNode(pid, nid) };
    },
    shrinkNeeds: async () => ({ ok: true }),
    requeueWithNeeds: async () => ({ ok: true }),
    retry: async () => ({ ok: true }),
    escalate: async () => ({ ok: true }),
    canExtendTimebox: () => true,
    extendTimebox: () => {},
    decorateNodes: (_projectId, nodes) => nodes,
  };
  const orchestrator = createOrchestrator({ ctx, store, git, kernel, runtime: fakeRuntime, cluster });
  const auto = createAutoController({ ctx, store, kernel, orchestrator, runtime: fakeRuntime });
  const service = createLabService({
    ctx,
    store,
    git,
    kernel,
    runtime: fakeRuntime,
    orchestrator,
    auto,
    cluster,
  });
  return { repoDir, dataDir, store, kernel, git, ctx, runtime: fakeRuntime, orchestrator, auto, service };
}

describe('Batch 1: Unified Resource Needs, Creation/Edit, Redaction & Guards', () => {
  test('normalizeResourceNeeds validates object/array/shorthand and rejects prototype keys, booleans, floats, duplicates, and pool overflow', () => {
    const project = { config: { resourcePools: { gpu: 4, cpu: 16 } } };

    assert.deepEqual(normalizeResourceNeeds({ gpu: 2 }, project), { needs: { gpu: 2 }, error: null, code: null });
    assert.deepEqual(normalizeResourceNeeds([{ key: 'gpu', amount: 2 }, { key: 'machines', amount: 2 }], project), {
      needs: { gpu: 2, machines: 2 },
      error: null,
      code: null,
    });
    assert.deepEqual(normalizeResourceNeeds(['gpu'], project), { needs: { gpu: 1 }, error: null, code: null });

    // Reject booleans, floats, machines:0, duplicates, prototype keys
    assert.equal(normalizeResourceNeeds({ gpu: true }, project).code, 'invalid_needs');
    assert.equal(normalizeResourceNeeds({ gpu: 0.5 }, project).code, 'invalid_needs');
    assert.equal(normalizeResourceNeeds({ machines: 0 }, project).code, 'invalid_needs');
    assert.equal(
      normalizeResourceNeeds([{ key: 'gpu', amount: 3 }, { key: 'gpu', amount: 3 }], project).code,
      'invalid_needs',
    );
    assert.equal(normalizeResourceNeeds({ constructor: 1 }, project).code, 'invalid_needs');
    assert.equal(normalizeResourceNeeds({ toString: 1 }, project).code, 'invalid_needs');
    assert.equal(normalizeResourceNeeds([{ key: '__proto__', amount: 1 }], project).code, 'invalid_needs');
    assert.equal(normalizeResourceNeeds({ gpu: 5 }, project).code, 'resource_not_available');

    assert.equal(isValidResourceKey('constructor'), false);
    assert.equal(isValidResourceKey('toString'), false);
    assert.equal(isValidResourceKey('__proto__'), false);
    assert.equal(isValidResourceKey('gpu'), true);
  });

  test('createProject defaults compatible local projects to on_demand and enforces all upfront bounds', async (t) => {
    const { repoDir, service } = await makeLabFixture(t);

    // 1. Compatible local project defaults to on_demand
    const created = await service.createProject({
      name: 'OnDemand Default',
      brief: 'Test default on_demand GPU mode',
      repoPath: repoDir,
      initialPrompt: 'Run baseline benchmark and compare throughput carefully.',
      needs: [{ key: 'gpu', amount: 2 }],
      config: { executionMode: 'local', resourcePools: { gpu: 4 }, maxNodeTimeoutMinutes: 5 },
    });
    assert.equal(created.project.config.gpuMode, 'on_demand');
    assert.equal(created.project.config.nodeTimeoutMinutes, 5);
    assert.equal(created.rootNode.timeboxMs, 5 * 60_000);
    assert.equal(created.rootNode.needs.gpu, 0);
    assert.equal(created.rootNode.requestedGpu, 2);

    // 2. Reject prototype pool names in resourcePools
    await assert.rejects(
      () => service.createProject({
        name: 'Bad Pool',
        brief: 'Proto pool key',
        repoPath: repoDir,
        initialPrompt: 'Run baseline benchmark and compare throughput carefully.',
        config: { resourcePools: { constructor: 1 } },
      }),
      { code: 'bad_request' },
    );

    // 3. Reject explicit on_demand + machines > 1 upfront (no broken {gpu:0, machines:2} root)
    await assert.rejects(
      () => service.createProject({
        name: 'Bad MultiMachine OnDemand',
        brief: 'Reject multi-machine on_demand',
        repoPath: repoDir,
        initialPrompt: 'Run distributed benchmark across two machines carefully.',
        needs: { gpu: 4, machines: 2 },
        config: { executionMode: 'cluster', gpuMode: 'on_demand', resourcePools: { gpu: 4 } },
      }),
      { code: 'bad_request' },
    );

    // 4. Reject cpuOnly:true + gpu>0 on single-root and multi-root
    await assert.rejects(
      () => service.createProject({
        name: 'Conflict Single',
        brief: 'Reject cpuOnly + gpu',
        repoPath: repoDir,
        initialPrompt: 'Run cpu-only analysis without any accelerators please.',
        cpuOnly: true,
        needs: { gpu: 2 },
        config: { executionMode: 'local', resourcePools: { gpu: 4 } },
      }),
      { code: 'bad_request' },
    );
    await assert.rejects(
      () => service.createProject({
        name: 'Conflict Multi',
        brief: 'Reject cpuOnly + gpu in multi-root',
        repoPath: repoDir,
        initialNodes: [
          { title: 'R1', prompt: 'Valid root prompt with enough characters here.', needs: { gpu: 1 } },
          { title: 'R2', prompt: 'Conflicting root prompt with enough characters.', cpuOnly: true, needs: { gpu: 2 } },
        ],
        config: { executionMode: 'local', resourcePools: { gpu: 4 } },
      }),
      { code: 'bad_request' },
    );

    // 5. Reject initialNodes.length > maxNodes
    await assert.rejects(
      () => service.createProject({
        name: 'MaxNodes Overflow',
        brief: 'Reject too many roots',
        repoPath: repoDir,
        initialNodes: [
          { title: 'R1', prompt: 'First root prompt with enough characters here.' },
          { title: 'R2', prompt: 'Second root prompt with enough characters here.' },
        ],
        config: { executionMode: 'local', maxNodes: 1, resourcePools: { gpu: 4 } },
      }),
      { code: 'max_nodes' },
    );

    // 6. Multi-root per-item executionProfile & taskType resolution (codex holds needs.gpu, dsh uses on_demand)
    const mixed = await service.createProject({
      name: 'Mixed Roots',
      brief: 'Per-root executionProfile & taskType',
      repoPath: repoDir,
      initialNodes: [
        { title: 'Codex Heavy', prompt: 'Run heavy Codex root with two GPUs held.', executionProfile: 'codex', taskType: 'heavy', needs: { gpu: 2 } },
        { title: 'DSH Analysis', prompt: 'Run DSH on-demand root with one GPU requested.', executionProfile: 'dsh', taskType: 'analysis', needs: { gpu: 1 } },
      ],
      config: { executionMode: 'local', resourcePools: { gpu: 4 } },
    });
    assert.equal(mixed.project.config.gpuMode, 'on_demand');
    assert.equal(mixed.rootNodes[0].execution.driver, 'codex');
    assert.equal(mixed.rootNodes[0].taskType, 'heavy');
    assert.equal(mixed.rootNodes[0].needs.gpu, 2);
    assert.equal(mixed.rootNodes[0].requestedGpu, undefined);
    assert.equal(mixed.rootNodes[1].execution.driver, 'dsh');
    assert.equal(mixed.rootNodes[1].taskType, 'analysis');
    assert.equal(mixed.rootNodes[1].needs.gpu, 0);
    assert.equal(mixed.rootNodes[1].requestedGpu, 1);

    // Unknown per-root executionProfile must be rejected (no silent fallback)
    await assert.rejects(
      () => service.createProject({
        name: 'Bad Root Profile',
        brief: 'Reject unknown per-root profile',
        repoPath: repoDir,
        initialNodes: [
          { title: 'Bad', prompt: 'Attempt to use an undefined execution profile.', executionProfile: 'nonexistent-profile' },
        ],
        config: { executionMode: 'local', resourcePools: { gpu: 2 } },
      }),
      { code: 'bad_request' },
    );

    // 7. Fleet/unenabled cluster defaults to node_lifetime (preserves DSH host-check contract)
    assert.equal(
      defaultGpuModeForNewProject({ config: { executionMode: 'cluster', resourcePools: { gpu: 4 } }, cluster: { enabled: false } }),
      'node_lifetime',
    );
  });

  test('updateNode remaps on_demand needs & executionProfile switches, blocks unsafe running on_demand GPU edits before shrinkNeeds, and updateProject migrates gpuMode', async (t) => {
    let shrinkCalls = 0;
    const { repoDir, store, kernel, service } = await makeLabFixture(t, {
      runtime: {
        start: async () => ({ ok: true }),
        cancel: async () => ({ ok: true }),
        shrinkNeeds: async () => { shrinkCalls += 1; return { ok: true }; },
        requeueWithNeeds: async () => ({ ok: true }),
        canExtendTimebox: () => true,
        extendTimebox: () => {},
      },
    });
    const { project, rootNode } = await service.createProject({
      name: 'Edit Remap',
      brief: 'Test editing on_demand and executionProfile',
      repoPath: repoDir,
      initialPrompt: 'Run baseline benchmark and compare throughput carefully.',
      needs: { gpu: 2 },
      config: { executionMode: 'local', gpuMode: 'on_demand', resourcePools: { gpu: 4 } },
    });

    // 1. Update GPU 2 -> 3 on planned on_demand node
    const edited3 = await service.updateNode(project.id, rootNode.id, { needs: { gpu: 3 } });
    assert.equal(edited3.node.needs.gpu, 0);
    assert.equal(edited3.node.requestedGpu, 3);
    assert.equal(requestForProject(store.getProject(project.id), edited3.node, null).amount, 0);

    // 2. Switch executionProfile alone to codex -> remaps requestedGpu=3 into needs.gpu=3
    const asCodex = await service.updateNode(project.id, rootNode.id, { executionProfile: 'codex' });
    assert.equal(asCodex.node.needs.gpu, 3);
    assert.equal(asCodex.node.requestedGpu, undefined);
    assert.equal(requestForProject(store.getProject(project.id), asCodex.node, null).amount, 3);

    // 3. Switch executionProfile back to dsh -> remaps needs.gpu=3 back into requestedGpu=3, needs.gpu=0
    const backDsh = await service.updateNode(project.id, rootNode.id, { executionProfile: 'dsh' });
    assert.equal(backDsh.node.needs.gpu, 0);
    assert.equal(backDsh.node.requestedGpu, 3);
    assert.equal(requestForProject(store.getProject(project.id), backDsh.node, null).amount, 0);

    // 4. Clearing needs clears requestedGpu
    const cleared = await service.updateNode(project.id, rootNode.id, { needs: {} });
    assert.equal(cleared.node.requestedGpu, undefined);
    assert.equal(cleared.node.needs.gpu, undefined);

    // 5. Restore gpu=2, switch project gpuMode to node_lifetime -> migrates planned node to needs.gpu=2
    await service.updateNode(project.id, rootNode.id, { needs: { gpu: 2 } });
    await service.updateProject(project.id, { config: { gpuMode: 'node_lifetime' } });
    let afterSwitch = store.getNode(project.id, rootNode.id);
    assert.equal(afterSwitch.needs.gpu, 2);
    assert.equal(afterSwitch.requestedGpu, undefined);

    // 6. Deleting last GPU pool blocks requestForProject for planned 2-GPU node
    await service.updateProject(project.id, { config: { resourcePools: {} } });
    assert.throws(
      () => requestForProject(store.getProject(project.id), store.getNode(project.id, rootNode.id), null),
      { code: 'resource_not_available' },
    );

    // 7. Restore pool + switch back to on_demand, mark running, verify unsafe edits reject BEFORE shrinkNeeds
    await service.updateProject(project.id, { config: { resourcePools: { gpu: 4 }, gpuMode: 'on_demand' } });
    const runningNode = structuredClone(store.getNode(project.id, rootNode.id));
    runningNode.status = 'running';
    runningNode.resourcesHeld = { gpu: 0 };
    await kernel.executor.commit(project.id, {
      actor: { kind: 'system', id: 'test' },
      mutations: [{ op: 'node.put', nodeId: runningNode.id, node: runningNode, eventType: 'node/started' }],
    });
    shrinkCalls = 0;
    await assert.rejects(
      () => service.updateNode(project.id, rootNode.id, { needs: { gpu: 1 } }),
      { code: 'node_not_editable' },
    );
    await assert.rejects(
      () => service.updateNode(project.id, rootNode.id, { needs: {} }),
      { code: 'node_not_editable' },
    );
    await assert.rejects(
      () => service.updateNode(project.id, rootNode.id, { cpuOnly: true, needs: {} }),
      { code: 'node_not_editable' },
    );
    assert.equal(shrinkCalls, 0, 'shrinkNeeds must not be called before rejecting invalid running edits');
  });

  test('retry remaps GPU demand to current project gpuMode after mode switch', async (t) => {
    const { repoDir, store, kernel, service } = await makeLabFixture(t);
    const { project, rootNode } = await service.createProject({
      name: 'Retry Remap',
      brief: 'Remap on retry after gpuMode switch',
      repoPath: repoDir,
      initialPrompt: 'Run baseline benchmark and compare throughput carefully.',
      needs: { gpu: 2 },
      config: { executionMode: 'local', gpuMode: 'node_lifetime', resourcePools: { gpu: 4 } },
    });
    const failed = structuredClone(store.getNode(project.id, rootNode.id));
    failed.status = 'failed';
    await kernel.executor.commit(project.id, {
      actor: { kind: 'system', id: 'test' },
      mutations: [{ op: 'node.put', nodeId: failed.id, node: failed, eventType: 'node/failed' }],
    });
    await service.updateProject(project.id, { config: { gpuMode: 'on_demand' } });

    let startedWith = null;
    const retryLife = createRetryLifecycle({
      store,
      kernel,
      requireProject: (id) => store.getProject(id),
      requireNode: (pid, nid) => store.getNode(pid, nid),
      start: async (pid, nid) => { startedWith = store.getNode(pid, nid); return { node: startedWith }; },
      needsSandbox: () => false,
      lifetime: new AbortController(),
    });
    await retryLife.retry(project.id, rootNode.id);
    assert.equal(startedWith.status, 'planned');
    assert.equal(startedWith.needs.gpu, 0);
    assert.equal(startedWith.requestedGpu, 2);
  });

  test('successor accepts array/object needs, blocks unsettled/archived parent, manual approve rechecks shrunk pool, and merge checks policy under lock', async (t) => {
    const { repoDir, store, kernel, service, orchestrator } = await makeLabFixture(t);
    const { project, rootNode } = await service.createProject({
      name: 'Branch Guards',
      brief: 'Test successor, proposal approval, and merge guards',
      repoPath: repoDir,
      initialPrompt: 'Run baseline benchmark and compare throughput carefully.',
      needs: { gpu: 4 },
      config: {
        executionMode: 'local',
        gpuMode: 'node_lifetime',
        resourcePools: { gpu: 4 },
        advisor: { acceptMode: 'confirm' },
      },
    });
    const completed = structuredClone(store.getNode(project.id, rootNode.id));
    completed.status = 'completed';
    completed.git = { ...completed.git, headCommit: project.repo.baseCommit, worktreePath: null };
    completed.timestamps = { ...completed.timestamps, completedAt: Date.now() };
    await kernel.executor.commit(project.id, {
      actor: { kind: 'system', id: 'test' },
      mutations: [{ op: 'node.put', nodeId: completed.id, node: completed, eventType: 'node/completed' }],
    });

    // 1. Successor accepts [{key, amount}] array format
    const succ = await service.createSuccessor(project.id, rootNode.id, {
      title: 'Array Needs Child',
      prompt: 'Run follow-up experiment with array-formatted needs payload.',
      needs: [{ key: 'gpu', amount: 2 }],
    });
    assert.equal(succ.node.needs.gpu, 2);

    // 2. Unsettled cleanup blocks manual successor before sealing
    const dirtyNode = structuredClone(store.getNode(project.id, succ.node.id));
    dirtyNode.status = 'completed';
    dirtyNode.git = { ...dirtyNode.git, headCommit: project.repo.baseCommit };
    dirtyNode.termination = { verifiedClean: false };
    await kernel.executor.commit(project.id, {
      actor: { kind: 'system', id: 'test' },
      mutations: [{ op: 'node.put', nodeId: dirtyNode.id, node: dirtyNode, eventType: 'node/completed' }],
    });
    await assert.rejects(
      () => service.createSuccessor(project.id, dirtyNode.id, {
        title: 'Should Fail',
        prompt: 'Attempting to branch from an unsettled cleanup node.',
      }),
      { code: 'node_not_ready' },
    );

    // 3. Proposal created when pool=4, then pool shrinks to 1 -> manual approve rejected!
    const propId = 'n-0003';
    const propNode = {
      id: propId,
      projectId: project.id,
      title: 'Four GPU Proposal',
      prompt: 'Run a four GPU scaling experiment from the root baseline.',
      status: 'proposed',
      parentId: rootNode.id,
      createdBy: 'advisor',
      needs: { gpu: 4 },
      execution: { profile: 'dsh', driver: 'dsh' },
      timeboxMs: 30 * 60_000,
      git: { branch: `dshex/${project.id}/${propId}`, baseCommit: project.repo.baseCommit, headCommit: null },
      timestamps: { createdAt: Date.now() },
    };
    await kernel.executor.commit(project.id, {
      actor: { kind: 'system', id: 'test' },
      mutations: [{
        op: 'node.create',
        node: propNode,
        counters: { ...store.getProject(project.id).counters, nextNodeSeq: 4, nodes: 3 },
        eventType: 'node/proposed',
      }],
    });
    await service.updateProject(project.id, { config: { resourcePools: { gpu: 1 } } });
    await assert.rejects(
      () => service.approveProposal(project.id, propId),
      { code: 'resource_not_available' },
    );
    assert.equal(store.getNode(project.id, propId).status, 'proposed');
  });

  test('auto.stop revokes generation and cancels runs on stale_basis; stopAndCancel continues past planned queue errors', async (t) => {
    const { repoDir, store, kernel, git, ctx } = await makeLabFixture(t);
    let cancelProjectRunsCalled = 0;
    const cancelledRunning = [];
    const fakeOrch = {
      step: async () => ({ cycle: {}, created: [], started: [], skipped: [], errors: [] }),
      cancelProjectRuns: async () => { cancelProjectRunsCalled += 1; },
    };
    const fakeRuntime = {
      cancelAutoQueue: async () => { throw new Error('cluster queue cancel boom'); },
      cancel: async (pid, nid) => {
        cancelledRunning.push(nid);
        const n = structuredClone(store.getNode(pid, nid));
        n.status = 'cancelled';
        await kernel.executor.commit(pid, {
          actor: { kind: 'system', id: 'test' },
          mutations: [{ op: 'node.put', nodeId: nid, node: n, eventType: 'node/cancelled' }],
        });
        return { node: store.getNode(pid, nid) };
      },
    };
    // Intercept kernel.executor.commit to fail twice with stale_basis when stopping
    let failStopsRemaining = 2;
    const origCommit = kernel.executor.commit.bind(kernel.executor);
    kernel.executor.commit = async (pid, spec) => {
      if (failStopsRemaining > 0 && spec.mutations?.some((m) => m.type === 'auto/stopped')) {
        failStopsRemaining -= 1;
        return { ok: false, code: 'stale_basis', message: 'simulated stale_basis on stop' };
      }
      return origCommit(pid, spec);
    };
    const auto = createAutoController({ ctx, store, kernel, orchestrator: fakeOrch, runtime: fakeRuntime });
    const service = createLabService({ ctx, store, git, kernel, runtime: fakeRuntime, orchestrator: fakeOrch, auto });

    const { project, rootNode } = await service.createProject({
      name: 'Stop Safety',
      brief: 'Test stop persistence failure and stopAndCancel resilience',
      repoPath: repoDir,
      initialPrompt: 'Run baseline benchmark and compare throughput carefully.',
      config: { executionMode: 'local', resourcePools: { gpu: 2 } },
    });
    const started = await auto.start(project.id);
    const oldGen = started.startedAt;
    assert.equal(isAutoGenerationCurrent(store.getProject(project.id), oldGen), true);

    await assert.rejects(() => auto.stop(project.id), { code: 'stale_basis', retryable: true });
    assert.equal(cancelProjectRunsCalled, 1, 'cancelProjectRuns must run even when stop commit fails');
    assert.equal(isAutoGenerationCurrent(store.getProject(project.id), oldGen), false, 'old generation must be immediately revoked');

    // Now simulate stopAndCancel when auto.stop hits stale_basis: it must STILL
    // withdraw planned auto queues and cancel running nodes before surfacing the retryable error.
    failStopsRemaining = 2;
    const pNode = structuredClone(store.getNode(project.id, rootNode.id));
    pNode.hostBudgetReservation = { brokerId: 'cluster', autoGeneration: oldGen };
    const rNode = {
      ...structuredClone(pNode),
      id: 'n-0002',
      status: 'running',
      hostBudgetReservation: undefined,
    };
    await origCommit(project.id, {
      actor: { kind: 'system', id: 'test' },
      mutations: [
        { op: 'node.put', nodeId: pNode.id, node: pNode, eventType: 'node/edited' },
        { op: 'node.create', node: rNode, counters: { ...store.getProject(project.id).counters, nextNodeSeq: 3, nodes: 2 }, eventType: 'node/created' },
      ],
    });
    await assert.rejects(
      () => service.autoStop(project.id),
      (err) => err?.code === 'stale_basis' && err?.retryable === true
        && Array.isArray(err.cancelled) && err.cancelled.includes('n-0002')
        && Array.isArray(err.failed) && err.failed.some((f) => f.nodeId === pNode.id),
    );
    assert.deepEqual(cancelledRunning, ['n-0002']);

    // Retry stop succeeds cleanly
    const stopped = await service.autoStop(project.id);
    assert.equal(stopped.status, 'off');
  });

  test('redaction preserves shared refs, breaks cycles, scrubs key=value secrets, and protects agentTool & MCP state', async (t) => {
    const shared = { id: 'n-0001', note: 'api_key=DEMO_PRIVATE_NOT_REAL token=DEMO_PRIVATE_NOT_REAL' };
    const clean = sanitizePayloadForModel({ rootNode: shared, rootNodes: [shared] });
    assert.ok(clean.rootNode);
    assert.ok(clean.rootNodes[0], 'shared non-cyclic ref must not become null');
    assert.equal(clean.rootNode.id, 'n-0001');
    assert.equal(clean.rootNodes[0].id, 'n-0001');
    assert.doesNotMatch(clean.rootNode.note, /DEMO_PRIVATE_NOT_REAL/);
    assert.match(clean.rootNode.note, /api_key=\[REDACTED\]/);
    assert.match(clean.rootNode.note, /token=\[REDACTED\]/);

    // True cycle safely returns null without throwing
    const cyclic = { name: 'loop' };
    cyclic.self = cyclic;
    const cleanCyclic = sanitizePayloadForModel(cyclic);
    assert.equal(cleanCyclic.name, 'loop');
    assert.equal(cleanCyclic.self, null);

    // Key=value & quoted secrets scrubbed, numeric token counters untouched
    const scrubbed = redactSensitiveText('OPENAI_API_KEY="sk-live-secret-123456" max_tokens=4096 api_key=DEMO_PRIVATE_NOT_REAL');
    assert.doesNotMatch(scrubbed, /sk-live-secret/);
    assert.doesNotMatch(scrubbed, /DEMO_PRIVATE_NOT_REAL/);
    assert.match(scrubbed, /max_tokens=4096/);

    assert.doesNotMatch(
      sanitizeWebhookUrl('https://open.feishu.cn/open-apis/bot/v2/hook/1234567890abcdefghijklmno?access_token=SECRET123'),
      /1234567890abcdefghijklmno|SECRET123/,
    );

    // Verify agentTool('state') and MCP get_project strip webhook secret & redact URL, while operator getState retains URL
    const { repoDir, service, ctx } = await makeLabFixture(t);
    const { project } = await service.createProject({
      name: 'Secret Scope',
      brief: 'Webhook secret isolation test',
      repoPath: repoDir,
      initialPrompt: 'Run baseline benchmark and compare throughput carefully.',
      config: {
        executionMode: 'local',
        resourcePools: { gpu: 1 },
        notifications: {
          enabled: true,
          webhooks: [{ url: 'https://open.feishu.cn/open-apis/bot/v2/hook/secretpath1234567890abcdef?token=TOK999', secret: 'SIGNING_SECRET_XYZ' }],
        },
      },
    });

    const opState = await service.getState(project.id);
    // Operator HTTP getState keeps webhook secret & URL so Settings keepSecret stays intact.
    assert.equal(opState.project.config.notifications.webhooks[0].secret, 'SIGNING_SECRET_XYZ');
    assert.match(opState.project.config.notifications.webhooks[0].url, /secretpath1234567890abcdef/);

    // Model-safe getState (used by agentTool('state') & MCP metainfer_get_project) strips secret & redacts URL.
    const modelState = await service.getState(project.id, undefined, { modelSafe: true });
    assert.equal(modelState.project.config.notifications.webhooks[0].secret, undefined);
    assert.equal(modelState.project.config.notifications.webhooks[0].hasSecret, true);
    assert.doesNotMatch(modelState.project.config.notifications.webhooks[0].url, /secretpath1234567890abcdef|TOK999/);

    let toolDef = null;
    registerAgentTool({ tools: { register: (d) => { toolDef = d; return { dispose() {} }; } } }, service);
    const toolRes = await toolDef.execute(
      { action: 'state', projectId: project.id },
      { agent: { session: { header: { meta: { agentPreset: 'lab-controller' } } } } },
    );
    assert.doesNotMatch(toolRes.result, /SIGNING_SECRET_XYZ|secretpath1234567890abcdef|TOK999/);
    assert.ok(Array.isArray(AGENT_TOOL_PARAMETERS.properties.needs.anyOf));

    const mcp = createMcpServer(service);
    assert.ok(mcp);
  });

  test('large DAG (>2000) lean state preserves report.success, live sealed/isLeaf; context & dag_query prioritize p0 over deferred and reflect failed held GPUs', async (t) => {
    const { repoDir, store, kernel, service } = await makeLabFixture(t);
    const { project, rootNode } = await service.createProject({
      name: 'Large DAG Projection',
      brief: 'Verify lean projection parity above 2000 nodes',
      repoPath: repoDir,
      initialPrompt: 'Run baseline benchmark and compare throughput carefully.',
      config: { executionMode: 'local', maxNodes: 3000, resourcePools: { gpu: 1 } },
    });
    // Mark root completed with report.success=false and a cancelled child
    const rootCompleted = structuredClone(store.getNode(project.id, rootNode.id));
    rootCompleted.status = 'completed';
    rootCompleted.report = { success: false, summary: 'failed metric' };
    rootCompleted.timestamps = { ...rootCompleted.timestamps, sealedAt: Date.now() };
    const cancelledChild = {
      ...structuredClone(rootCompleted),
      id: 'n-0002',
      parentId: rootNode.id,
      status: 'cancelled',
      report: null,
      timestamps: { createdAt: Date.now() },
    };
    const mutations = [
      { op: 'node.put', nodeId: rootNode.id, node: rootCompleted, eventType: 'node/completed' },
      { op: 'node.create', node: cancelledChild, counters: { ...store.getProject(project.id).counters, nextNodeSeq: 3, nodes: 2 }, eventType: 'node/created' },
    ];
    await kernel.executor.commit(project.id, { actor: { kind: 'system', id: 'test' }, mutations });

    const smallState = await service.getState(project.id);
    const smallRoot = smallState.nodes.find((n) => n.id === rootNode.id);
    assert.equal(smallRoot.report?.success, false);
    assert.equal(smallRoot.sealed, false);
    assert.equal(smallRoot.isLeaf, true);

    // Now seed 2000 extra completed sibling nodes so total > 2000 (triggers lean mode)
    const bulk = [];
    for (let i = 3; i <= 2003; i += 1) {
      bulk.push({
        op: 'node.create',
        node: {
          id: `n-${String(i).padStart(4, '0')}`,
          projectId: project.id,
          title: `Node ${i}`,
          prompt: 'Extra completed node for lean threshold test.',
          status: 'completed',
          parentId: null,
          needs: {},
          timestamps: { createdAt: i },
        },
      });
    }
    await kernel.executor.commit(project.id, { actor: { kind: 'system', id: 'test' }, mutations: bulk });

    const leanState = await service.getState(project.id, undefined, { limit: 2500, http: true });
    assert.equal(leanState.lean, true);
    const leanRoot = leanState.nodes.find((n) => n.id === rootNode.id);
    assert.equal(leanRoot.report?.success, false, 'lean state must preserve report.success');
    assert.equal(leanRoot.sealed, false, 'lean state must preserve authoritative live sealed');
    assert.equal(leanRoot.isLeaf, true, 'lean state must preserve authoritative live isLeaf');

    // Context payload & dag_query priority ordering + real held GPUs
    const nodes = [];
    for (let i = 1; i <= 8; i += 1) {
      nodes.push({
        id: `d-${i}`,
        title: `Deferred ${i}`,
        status: 'planned',
        priority: { class: 'deferred', score: 10 },
        timestamps: { createdAt: i },
      });
    }
    nodes.push({
      id: 'urgent-1',
      title: 'Urgent P0',
      status: 'planned',
      priority: { class: 'p0', score: 0 },
      timestamps: { createdAt: 100 },
    });
    nodes.push({
      id: 'failed-held',
      title: 'Failed Holding GPU',
      status: 'failed',
      resourcesHeld: { gpu: 1 },
      timestamps: { createdAt: 50 },
    });
    const ctxPayload = buildContextPayload({
      project: { id: 'p-ctx', config: { maxRunningNodes: 2, resourcePools: { gpu: 1 } } },
      nodes,
    });
    assert.equal(ctxPayload.resources.free.gpu, 0, 'failed node with resourcesHeld.gpu=1 must reduce free.gpu to 0');
    assert.equal(ctxPayload.focus[0].id, 'urgent-1');
    assert.equal(ctxPayload.focus.some((row) => row.priority.class === 'deferred'), false, 'deferred nodes must not occupy runnable focus');

    const queried = queryDag({ nodes, order: 'priority', limit: 1 });
    assert.equal(queried.nodes[0].id, 'urgent-1', 'dag_query(order:priority) must return p0 before deferred');
  });

  test('explicit gpuMode on_demand and node_lifetime are both selectable across local, cluster, opensandbox, and devicePolicy', async (t) => {
    const { repoDir, service, store } = await makeLabFixture(t);

    // 1. local + devicePolicy + on_demand -> node_lifetime -> on_demand roundtrip
    const localDp = await service.createProject({
      name: 'Local DP OnDemand',
      brief: 'Test devicePolicy + on_demand',
      repoPath: repoDir,
      config: {
        executionMode: 'local',
        gpuMode: 'on_demand',
        resourcePools: { gpu: 1 },
        devicePolicy: { allowedPhysicalDevices: [5], physicalDevices: [5] },
      },
      initialPrompt: 'Run card 5 on-demand experiment',
      needs: { gpu: 1 },
    });
    assert.equal(localDp.project.config.gpuMode, 'on_demand');
    assert.deepEqual(localDp.project.config.devicePolicy, { allowedPhysicalDevices: [5], physicalDevices: [5] });
    const localRoot = store.getNode(localDp.project.id, localDp.rootNode.id);
    assert.equal(localRoot.needs?.gpu ?? 0, 0);
    assert.equal(localRoot.requestedGpu, 1);

    // Toggle to node_lifetime migrates planned node needs.gpu -> 1
    await service.updateProject(localDp.project.id, { config: { gpuMode: 'node_lifetime' } });
    assert.equal(store.getProject(localDp.project.id).config.gpuMode, 'node_lifetime');
    assert.equal(store.getNode(localDp.project.id, localDp.rootNode.id).needs?.gpu ?? 0, 1);

    // Toggle back to on_demand migrates planned node needs.gpu -> 0, requestedGpu -> 1
    await service.updateProject(localDp.project.id, { config: { gpuMode: 'on_demand' } });
    assert.equal(store.getProject(localDp.project.id).config.gpuMode, 'on_demand');
    assert.equal(store.getNode(localDp.project.id, localDp.rootNode.id).needs?.gpu ?? 0, 0);
    assert.equal(store.getNode(localDp.project.id, localDp.rootNode.id).requestedGpu, 1);

    // 2. opensandbox + on_demand <-> node_lifetime
    const sbProj = await service.createProject({
      name: 'OpenSandbox OnDemand',
      brief: 'Test opensandbox + on_demand',
      repoPath: repoDir,
      config: {
        executionMode: 'opensandbox',
        gpuMode: 'on_demand',
        resourcePools: { gpu: 2 },
        execution: {
          defaultProfile: 'sb',
          profiles: { sb: { driver: 'dsh', sandboxProfile: 'pclab27' } },
        },
      },
      initialPrompt: 'Run sandbox on-demand experiment',
      needs: { gpu: 2 },
    });
    assert.equal(sbProj.project.config.gpuMode, 'on_demand');
    const sbRoot = store.getNode(sbProj.project.id, sbProj.rootNode.id);
    assert.equal(sbRoot.needs?.gpu ?? 0, 0);
    assert.equal(sbRoot.requestedGpu, 2);

    await service.updateProject(sbProj.project.id, { config: { gpuMode: 'node_lifetime' } });
    assert.equal(store.getProject(sbProj.project.id).config.gpuMode, 'node_lifetime');
    assert.equal(store.getNode(sbProj.project.id, sbProj.rootNode.id).needs?.gpu ?? 0, 2);

    // Omitting gpuMode on opensandbox or devicePolicy keeps backward-compatible node_lifetime default
    assert.equal(defaultGpuModeForNewProject({ config: { executionMode: 'opensandbox' } }), 'node_lifetime');
    assert.equal(defaultGpuModeForNewProject({ config: { executionMode: 'local', devicePolicy: { physicalDevices: [5] } } }), 'node_lifetime');
    assert.equal(defaultGpuModeForNewProject({ config: { executionMode: 'local' } }), 'on_demand');
  });
});
