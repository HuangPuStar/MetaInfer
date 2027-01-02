/**
 * Comprehensive behavioral regressions for decoupled on-demand GPU child nodes
 * (`kind: 'gpu_job'`), lease/occupancy mutual exclusion, crash recovery safety,
 * runtime wiring, and HTTP intake/startNode guards.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { execFileSync, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { openStore } from '../host/store.js';
import { createKernel } from '../host/kernel/instance.js';
import { createGpuJobRunner, isGpuJobNode, reconcileGpuJobNode } from '../host/runtime/gpu-job.js';
import { clearGpuJobReleaseHold } from '../host/runtime/gpu-job-node.js';
import { buildChildEnv } from '../host/runtime/gpu-job-exec.js';
import { createGpuJobLeaseManager, isClusterReleaseConfirmed } from '../host/runtime/gpu-job-lease.js';
import { createDeviceLedger, physicalOwners, resolveLocalLeasePhysicalDevices } from '../host/dispatch/physical-devices.js';
import { createDeviceWorker, DEVICE_PRESET } from '../host/dispatch/device-worker.js';
import { createSandboxWorkerPolicy, SANDBOX_PRESET, SANDBOX_TOOL } from '../host/sandbox-worker.js';
import { createClusterBroker, createLocalPoolBroker } from '../host/dispatch/brokers.js';
import { createHostBudget } from '../host/dispatch/host-budget.js';
import { createHostBudgetWriter } from '../host/dispatch/host-budget-writer.js';
import { createHostAdmission } from '../host/dispatch/host-admission.js';
import { createBudgetBroker } from '../host/dispatch/budget-broker.js';
import { createRuntime } from '../host/runtime.js';
import { createLabService } from '../host/lab-service.js';
import { registerHttpRoutes } from '../host/http.js';
import { createOperatorAuthority } from '../host/operator-token.js';
import { createGitEngine } from '../host/git-engine.js';
import { reconcileRunningNodes } from '../host/reconcile.js';
import { capacityOf } from '../host/kernel/capacity.js';
import { isNonBlockingSuccessor, isRunnableNode } from '../host/kernel/runnable.js';
import { classifyGcTrigger } from '../host/gc.js';
import { hasUnsettledOwner } from '../host/autonomy.js';
import { advisorPrompt, leadPromptParts, resourceFacts, schedulerPrompt } from '../host/experts/planning.js';
import { faultSnapshot } from '../host/observability/faults.js';
import { buildHierarchyReview } from '../host/experts/hierarchy.js';
import { buildStatusFacts } from '../host/observability/status.js';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';

async function makeEnv(t, projectConfig = {}, extraNodes = [], { intents = [] } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'mi-gpujob-child-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repoDir = path.join(dir, 'repo');
  const worktreeRoot = path.join(dir, 'worktrees');
  const nodeWtDir = path.join(worktreeRoot, 'n-0001');
  await mkdir(repoDir, { recursive: true });
  await mkdir(nodeWtDir, { recursive: true });
  const store = await openStore(storeContext(memoryDomain()));
  t.after(() => store.close());
  const kernel = createKernel({ store });
  t.after(() => kernel.dispose());

  const projectId = 'p-gpu';
  const now = Date.now();
  await store.saveProject({
    id: projectId,
    name: 'GPU Job Project',
    brief: 'Test decoupled on-demand GPU jobs',
    repo: { path: repoDir, baseBranch: 'main', baseCommit: 'abc123', worktreeRoot },
    mode: 'manual',
    config: {
      executionMode: 'local',
      gpuMode: 'on_demand',
      workerSandboxMode: 'workspace-write',
      maxRunningNodes: 1,
      maxNodes: 2,
      maxNodeTimeoutMinutes: 60,
      nodeTimeoutMinutes: 30,
      resourcePools: { gpu: 1 },
      ...projectConfig,
    },
    intents,
    counters: { nextNodeSeq: 2, nodes: 1, cycles: 0, eventSeq: 0 },
    revision: 1,
    createdAt: now,
    updatedAt: now,
  });
  await store.saveNode(projectId, {
    id: 'n-0001',
    projectId,
    title: 'Thinking Worker',
    prompt: 'Analyze code and run GPU experiments on demand.',
    status: 'running',
    currentAttempt: 1,
    sessionId: 'sess-1',
    needs: { gpu: 0 },
    requestedGpu: 1,
    deadlineAt: now + 600_000,
    git: { branch: 'dshex/p-gpu/n-0001', worktreePath: nodeWtDir, baseCommit: 'abc123', headCommit: null },
    timestamps: { createdAt: now, startedAt: now, lastActivityAt: now },
  });
  for (const n of extraNodes) {
    await store.saveNode(projectId, { projectId, ...n });
  }
  kernel.load(projectId);
  return { dir: nodeWtDir, repoDir, worktreeRoot, store, kernel, projectId };
}

test('1. gpu_job child node lifecycle: persistent gpu-NNNN, monotonic nextGpuJobSeq, non-sealing parent, curator preservation, and slot/GPU separation', async (t) => {
  const pendingCurate = {
    id: 'intent-curate-1',
    kind: 'curate',
    status: 'pending',
    target: { nodeId: 'n-0001' },
    claim: { nominations: [{ nodeId: 'n-0001', reason: 'test' }] },
  };
  const { store, kernel, projectId } = await makeEnv(t, { resourcePools: { gpu: 2 } }, [], { intents: [pendingCurate] });
  const ledger = createDeviceLedger({ readOwners: () => physicalOwners(store) });
  const runner = createGpuJobRunner({ store, kernel, deviceLedger: ledger });

  let observedRunningGpuNode = null;
  const firstPromise = runner.runGpuJob(
    projectId,
    'n-0001',
    { command: 'sleep 0.08 && echo first-ok', gpu: 1, label: 'First GPU Bench' },
    { agent: { session: { id: 'sess-1' } } },
  );

  // Wait until gpu-0001 appears in running state
  for (let i = 0; i < 40; i += 1) {
    const gpu1 = store.getNode(projectId, 'gpu-0001');
    if (gpu1 && gpu1.status === 'running') {
      observedRunningGpuNode = structuredClone(gpu1);
      break;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(observedRunningGpuNode, 'gpu-0001 child node should be materialized while running');
  assert.equal(isGpuJobNode(observedRunningGpuNode), true);
  assert.equal(observedRunningGpuNode.parentId, 'n-0001');
  assert.equal(observedRunningGpuNode.needs.gpu, 1);
  assert.equal(observedRunningGpuNode.resourcesHeld.gpu, 1);
  assert.equal(isNonBlockingSuccessor(observedRunningGpuNode), true);
  assert.equal(isRunnableNode(observedRunningGpuNode), false);

  // Capacity: parent uses 1 worker slot (0 GPU); gpu-0001 uses 0 worker slots (1 GPU)
  const capWhileRunning = capacityOf(store.getProject(projectId), store.listNodes(projectId));
  assert.equal(capWhileRunning.runningCount, 1, 'gpu_job must not consume an extra LLM worker slot');
  assert.equal(capWhileRunning.held.gpu, 1, 'gpu_job must count in held GPU quota');
  assert.equal(capWhileRunning.free.gpu, 1);

  const first = await firstPromise;
  assert.equal(first.ok, true);
  assert.equal(first.nodeId, 'gpu-0001');
  assert.equal(first.persisted, true);
  assert.match(first.stdoutTail, /first-ok/);

  // Archive gpu-0001, then run a second GPU job -> must allocate gpu-0002, never reuse gpu-0001
  const done1 = store.getNode(projectId, 'gpu-0001');
  assert.equal(done1.status, 'completed');
  assert.equal(done1.lease, undefined);
  assert.equal(done1.resourcesHeld, undefined);
  assert.equal(done1.termination?.verifiedClean, true);

  // Second sequential job -> nextGpuJobSeq must advance monotonically (1 -> 2 -> 3)
  const second = await runner.runGpuJob(
    projectId,
    'n-0001',
    { command: 'echo second-ok', gpu: 1, label: 'Second GPU Bench' },
    { agent: { session: { id: 'sess-1' } } },
  );
  assert.equal(second.ok, true);
  assert.equal(second.nodeId, 'gpu-0002');
  const projectAfter = store.getProject(projectId);
  assert.equal(projectAfter.counters.nextGpuJobSeq, 3, 'nextGpuJobSeq must be monotonic across sequential jobs');
  assert.equal(projectAfter.counters.nodes, 1, 'gpu_job must not increment experiment counters.nodes');
  assert.equal(projectAfter.counters.nextNodeSeq, 2, 'gpu_job must not increment experiment counters.nextNodeSeq');

  // Pending curator nomination on parent must NOT be withdrawn by gpu_job child creation
  assert.equal(projectAfter.intents[0].status, 'pending', 'gpu_job creation must not withdraw pending curator nominations');

  // Parent stays unsealed & leaf in projection, hierarchy, GC, and status facts
  assert.equal(kernel.projection.isLeaf(projectId, 'n-0001'), true);
  assert.deepEqual(kernel.projection.children(projectId, 'n-0001'), []);
  const status = buildStatusFacts({ project: projectAfter, nodes: store.listNodes(projectId) });
  assert.equal(status.counts.total, 1, 'status facts counts must exclude gpu_job children');
  assert.equal(status.resources.held.gpu, 0);
  const hier = buildHierarchyReview({ project: projectAfter, nodes: store.listNodes(projectId) });
  assert.equal(hier.nodes.length, 1, 'hierarchy review must exclude gpu_job children');
  assert.equal(classifyGcTrigger({ id: 'gpu-0001', kind: 'gpu_job', status: 'failed' }).shouldRun, false);
});

test('2. concurrent local queue waiter wakes automatically AFTER durable gpu_job settlement', async (t) => {
  const { store, kernel, projectId } = await makeEnv(t, { resourcePools: { gpu: 1 } });
  const ledger = createDeviceLedger({ readOwners: () => physicalOwners(store) });
  const runner = createGpuJobRunner({ store, kernel, deviceLedger: ledger });

  const [r1, r2] = await Promise.all([
    runner.runGpuJob(projectId, 'n-0001', { command: 'sleep 0.04 && echo j1', gpu: 1, queueWaitMs: 1500 }, { agent: { session: { id: 'sess-1' } } }),
    runner.runGpuJob(projectId, 'n-0001', { command: 'echo j2', gpu: 1, queueWaitMs: 1500 }, { agent: { session: { id: 'sess-1' } } }),
  ]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.notEqual(r1.nodeId, r2.nodeId);
  assert.deepEqual(runner.busyDevices(), {});
  assert.equal(capacityOf(store.getProject(projectId), store.listNodes(projectId)).free.gpu, 1);
});

test('3. same-tick abort, exec.signal abort, pre-spawn lock race, and terminal persist_failed reporting', async (t) => {
  const { store, kernel, projectId } = await makeEnv(t, { resourcePools: { gpu: 1 } });
  const ledger = createDeviceLedger({ readOwners: () => physicalOwners(store) });
  const runner = createGpuJobRunner({ store, kernel, deviceLedger: ledger });

  // 3a. Same-tick abortNodeJobs before first await (realpath) completes
  const pAbort = runner.runGpuJob(projectId, 'n-0001', { command: 'echo must-not-run', gpu: 1 }, { agent: { session: { id: 'sess-1' } } });
  const count = runner.abortNodeJobs(projectId, 'n-0001');
  assert.equal(count, 1, 'same-tick abortNodeJobs must see the job immediately');
  await assert.rejects(() => pAbort, (err) => err?.code === 'gpu_job_aborted');

  // 3b. Pre-aborted exec.signal rejected immediately
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => runner.runGpuJob(projectId, 'n-0001', { command: 'echo must-not-run', gpu: 1 }, { agent: { session: { id: 'sess-1' } }, signal: ac.signal }),
    (err) => err?.code === 'gpu_job_aborted',
  );

  // 3c. Parent mutated (workerSandboxMode -> read-only) while gpu_job_started commit returns -> refuses spawn!
  const origCommitLocked = kernel.executor.commitLocked.bind(kernel.executor);
  let mutatedOnce = false;
  kernel.executor.commitLocked = async (pid, spec) => {
    const res = await origCommitLocked(pid, spec);
    if (!mutatedOnce && spec?.mutations?.some((m) => m.eventType === 'node/gpu_job_started')) {
      mutatedOnce = true;
      const pr = structuredClone(store.getProject(pid));
      pr.config.workerSandboxMode = 'read-only';
      await store.withWritePermit(() => store.saveProject(pr));
    }
    return res;
  };
  await assert.rejects(
    () => runner.runGpuJob(projectId, 'n-0001', { command: 'echo must-not-spawn', gpu: 1 }, { agent: { session: { id: 'sess-1' } } }),
    (err) => err?.code === 'forbidden',
  );
  // Restore sandbox mode & commitLocked
  {
    const pr = structuredClone(store.getProject(projectId));
    pr.config.workerSandboxMode = 'workspace-write';
    await store.withWritePermit(() => store.saveProject(pr));
  }
  kernel.executor.commitLocked = origCommitLocked;

  // 3d. node/gpu_job_finished commit fails with io_error -> returns ok:false, status:'persist_failed', persisted:false
  kernel.executor.commitLocked = async (pid, spec) => {
    if (spec?.mutations?.some((m) => m.eventType === 'node/gpu_job_finished')) {
      return { ok: false, code: 'io_error', message: 'simulated disk full' };
    }
    return origCommitLocked(pid, spec);
  };
  const failPersist = await runner.runGpuJob(projectId, 'n-0001', { command: 'echo ran-ok', gpu: 1 }, { agent: { session: { id: 'sess-1' } } });
  assert.equal(failPersist.ok, false);
  assert.equal(failPersist.status, 'persist_failed');
  assert.equal(failPersist.persisted, false);
  assert.equal(failPersist.persistCode, 'io_error');
  kernel.executor.commitLocked = origCommitLocked;
});

test('4. cluster release ACK strictness, concurrent pool reservation, foreign lease refusal, and expiry enforcement', async (t) => {
  // 4a. Shared strict ACK validation rejects contradictory `{ status: "error", released: true }`
  assert.equal(isClusterReleaseConfirmed({ status: 'released' }), true);
  assert.equal(isClusterReleaseConfirmed({ status: 'released', already: true }), true);
  assert.equal(isClusterReleaseConfirmed({ status: 'error', released: true }), false);
  assert.equal(isClusterReleaseConfirmed({ status: 'error' }), false);
  assert.equal(isClusterReleaseConfirmed(undefined), false);

  const { store, kernel, projectId } = await makeEnv(t, { executionMode: 'cluster', resourcePools: { gpu: 1 } });
  const ledger = createDeviceLedger({ readOwners: () => physicalOwners(store) });

  // 4b. Contradictory release ACK keeps pin + busy + unconfirmedReleaseCount + durable lease
  let pinned = new Set();
  let releaseReply = { status: 'error', released: true };
  let acquireCount = 0;
  const cluster = {
    enabled: true,
    getStatus: () => ({ enabled: true, machineId: 'm1', instanceId: 'h1', clusterId: 'c1', devices: [{ id: 'm1:0', machineId: 'm1', physicalIndex: 0 }] }),
    holdLease: (id) => { pinned.add(id); return { ok: true, release: () => pinned.delete(id) }; },
    acquire: async (req) => {
      acquireCount += 1;
      await new Promise((r) => setTimeout(r, 20));
      return {
        status: 'granted',
        lease: {
          leaseId: `cl-${acquireCount}`,
          requestId: req.requestId,
          projectId: req.projectId,
          nodeId: req.nodeId,
          holderId: 'h1',
          machineId: 'm1',
          placement: 'local',
          deviceIds: ['m1:0'],
          expiresAt: Date.now() + 60_000,
        },
      };
    },
    release: async () => releaseReply,
  };
  const runner = createGpuJobRunner({ store, kernel, cluster, deviceLedger: ledger });

  // Two concurrent cluster calls on pool=1 -> 2nd rejected synchronously before cluster.acquire!
  const [resA, resB] = await Promise.allSettled([
    runner.runGpuJob(projectId, 'n-0001', { command: 'echo ok', gpu: 1 }, { agent: { session: { id: 'sess-1' } } }),
    runner.runGpuJob(projectId, 'n-0001', { command: 'echo second', gpu: 1 }, { agent: { session: { id: 'sess-1' } } }),
  ]);
  assert.equal(acquireCount, 1, 'concurrent 2nd cluster request must not oversubscribe pool=1');
  assert.equal(resB.status, 'rejected');
  assert.equal(resB.reason?.code, 'gpu_busy');
  assert.equal(resA.status, 'fulfilled');
  assert.equal(resA.value.ok, false);
  assert.equal(resA.value.status, 'release_unconfirmed');
  assert.equal(pinned.has('cl-1'), true, 'unconfirmed release must retain lease pin');
  assert.equal(runner.unconfirmedReleaseCount(), 1);
  const stuckGpuNode = store.getNode(projectId, resA.value.nodeId);
  assert.equal(stuckGpuNode.status, 'failed');
  assert.equal(stuckGpuNode.termination?.verifiedClean, false);
  assert.equal(hasUnsettledOwner(stuckGpuNode), true, 'unsettled gpu_job must remain visible to hasUnsettledOwner');
  runner.abortAll();

  // 4c. Foreign lease returned by buggy coordinator is rejected WITHOUT releasing someone else's lease
  let foreignReleased = false;
  const foreignCluster = {
    enabled: true,
    getStatus: () => ({ enabled: true, machineId: 'm1', instanceId: 'h1', clusterId: 'c1', devices: [{ id: 'm1:0', machineId: 'm1', physicalIndex: 0 }] }),
    acquire: async () => ({
      status: 'granted',
      lease: { leaseId: 'other-lease', projectId: 'other-project', nodeId: 'other-node', holderId: 'h1', machineId: 'm1', deviceIds: ['m1:0'], expiresAt: Date.now() + 60_000 },
    }),
    release: async () => { foreignReleased = true; return { status: 'released' }; },
  };
  const { store: s2, kernel: k2, projectId: p2 } = await makeEnv(t, { executionMode: 'cluster', resourcePools: { gpu: 1 } });
  const rForeign = createGpuJobRunner({ store: s2, kernel: k2, cluster: foreignCluster });
  await assert.rejects(
    () => rForeign.runGpuJob(p2, 'n-0001', { command: 'echo x', gpu: 1 }, { agent: { session: { id: 'sess-1' } } }),
    (err) => err?.code === 'cluster_lease_invalid',
  );
  assert.equal(foreignReleased, false, 'must never release a foreign lease');

  // 4d. Expired lease rejected before spawn
  const expiredCluster = {
    enabled: true,
    getStatus: () => ({ enabled: true, machineId: 'm1', instanceId: 'h1', clusterId: 'c1', devices: [{ id: 'm1:0', machineId: 'm1', physicalIndex: 0 }] }),
    acquire: async (req) => ({
      status: 'granted',
      lease: { leaseId: 'cl-exp', requestId: req.requestId, projectId: req.projectId, nodeId: req.nodeId, holderId: 'h1', machineId: 'm1', deviceIds: ['m1:0'], expiresAt: Date.now() - 1000 },
    }),
    release: async () => ({ status: 'released' }),
  };
  const rExp = createGpuJobRunner({ store: s2, kernel: k2, cluster: expiredCluster });
  await assert.rejects(
    () => rExp.runGpuJob(p2, 'n-0001', { command: 'echo x', gpu: 1 }, { agent: { session: { id: 'sess-1' } } }),
    (err) => err?.code === 'cluster_lease_expired',
  );

  // 4e. Queued cancel returning unknown + snapshot holding mismatched projectId/nodeId/queueTicket must NOT release another owner's lease
  let wrongReclaimed = false;
  let capturedReqId = null;
  const mismatchCluster = {
    enabled: true,
    getStatus: () => ({ enabled: true, machineId: 'm1', instanceId: 'h1', clusterId: 'c1', devices: [{ id: 'm1:0', machineId: 'm1', physicalIndex: 0 }] }),
    acquire: async (req) => { capturedReqId = req.requestId; return { status: 'queued', queueTicket: 'qt-mine' }; },
    cancelQueued: async () => ({ status: 'unknown' }),
    refreshStatus: async () => ({
      clusterId: 'c1',
      leases: [{ leaseId: 'foreign-promoted', requestId: capturedReqId, projectId: 'wrong-proj', nodeId: 'wrong-node', holderId: 'h1', queueTicket: 'qt-other' }],
    }),
    release: async () => { wrongReclaimed = true; return { status: 'released' }; },
  };
  const rReclaim = createGpuJobRunner({ store: s2, kernel: k2, cluster: mismatchCluster });
  await assert.rejects(
    () => rReclaim.runGpuJob(p2, 'n-0001', { command: 'echo x', gpu: 1 }, { agent: { session: { id: 'sess-1' } } }),
    (err) => err?.code === 'gpu_busy',
  );
  assert.equal(wrongReclaimed, false, 'ambiguous/mismatched promoted lease must never be released');
});

test('5. bidirectional same-host physical GPU exclusion (local cluster deviceIds <-> local on-demand <-> ClusterBroker/HostAdmission) + Fleet separation + 0-GPU thinking node', async (t) => {
  const { store, kernel, projectId, dir } = await makeEnv(t, { executionMode: 'local', resourcePools: { gpu: 2 } });
  const now = Date.now();
  // Project Q (no devicePolicy) holds local cluster lease m:1 WITHOUT physicalDevices
  await store.saveProject({
    id: 'q-proj', name: 'Q', brief: 'Q', repo: { path: dir, baseBranch: 'main', baseCommit: 'abc', worktreeRoot: dir },
    mode: 'manual', config: { executionMode: 'cluster', gpuMode: 'node_lifetime', maxRunningNodes: 2, resourcePools: { gpu: 2 } },
    counters: { nextNodeSeq: 2, nodes: 1, cycles: 0, eventSeq: 0 }, revision: 1, createdAt: now, updatedAt: now,
  });
  await store.saveNode('q-proj', {
    id: 'n-0001', projectId: 'q-proj', title: 'Q worker', prompt: 'run on m:1', status: 'running',
    needs: { gpu: 1 }, resourcesHeld: { gpu: 1 },
    lease: { broker: 'cluster', leaseId: 'q-lease-1', placement: 'local', machineId: 'm', deviceIds: ['m:1'], resources: { gpu: 1 } },
    timestamps: { createdAt: now, startedAt: now },
  });
  // Project F holds remote Fleet lease remote2:0 -> MUST stay separate from local host!
  await store.saveProject({
    id: 'f-proj', name: 'F', brief: 'F', repo: { path: dir, baseBranch: 'main', baseCommit: 'abc', worktreeRoot: dir },
    mode: 'manual', config: { executionMode: 'cluster', gpuMode: 'node_lifetime', maxRunningNodes: 2, resourcePools: { gpu: 2 } },
    counters: { nextNodeSeq: 2, nodes: 1, cycles: 0, eventSeq: 0 }, revision: 1, createdAt: now, updatedAt: now,
  });
  await store.saveNode('f-proj', {
    id: 'n-0001', projectId: 'f-proj', title: 'Fleet worker', prompt: 'remote fleet', status: 'running',
    needs: { gpu: 1, machines: 2 }, resourcesHeld: { gpu: 1 },
    lease: { broker: 'cluster', leaseId: 'f-lease-1', placement: 'fleet', machineId: 'remote2', machines: [{ machineId: 'remote2', deviceIds: ['remote2:0'] }], deviceIds: ['remote2:0'], resources: { gpu: 1 } },
    timestamps: { createdAt: now, startedAt: now },
  });

  const clusterStatus = {
    enabled: true, machineId: 'm', instanceId: 'inst-1', clusterId: 'c1',
    devices: [
      { id: 'm:0', machineId: 'm', physicalIndex: 0 },
      { id: 'm:1', machineId: 'm', physicalIndex: 1 },
    ],
  };
  assert.deepEqual(resolveLocalLeasePhysicalDevices(store.getNode('q-proj', 'n-0001').lease, clusterStatus).indices, [1]);
  assert.equal(resolveLocalLeasePhysicalDevices(store.getNode('f-proj', 'n-0001').lease, clusterStatus).remote, true);

  const ledger = createDeviceLedger({ readOwners: () => physicalOwners(store, clusterStatus) });
  const runner = createGpuJobRunner({ store, kernel, deviceLedger: ledger });

  // Direction 1: P local on-demand (pool=2) MUST get GPU 0, NOT collide with Q's m:1 (and NOT be blocked by Fleet remote2:0)!
  const pRes = await runner.runGpuJob(projectId, 'n-0001', { command: 'echo "DEV=$CUDA_VISIBLE_DEVICES"', gpu: 1 }, { agent: { session: { id: 'sess-1' } } });
  assert.equal(pRes.ok, true);
  assert.deepEqual(pRes.allocatedDevices, ['0'], 'P must pick physical GPU 0 and avoid Q local cluster m:1');

  // Direction 2: P holds GPU 1; Q (no devicePolicy) via ClusterBroker must avoid/reject m:1!
  let releasedConflict = null;
  const dummyCluster = {
    enabled: true,
    getStatus: () => clusterStatus,
    acquire: async () => ({
      status: 'granted',
      lease: { leaseId: 'q-bad-m1', projectId: 'q-proj', nodeId: 'n-0002', holderId: 'inst-1', machineId: 'm', placement: 'local', deviceIds: ['m:1'], grantedAt: Date.now(), expiresAt: Date.now() + 60_000 },
    }),
    release: async (id) => { releasedConflict = id; return { status: 'released' }; },
  };
  const brokerLedger = createDeviceLedger({
    readOwners: () => [],
    externalBusyDevices: () => [1],
  });
  const cBroker = createClusterBroker({ cluster: dummyCluster, deviceLedger: brokerLedger });
  const ans = await cBroker.acquire({ requestId: 'r-q2', projectId: 'q-proj', nodeId: 'n-0002', amount: 1, machines: 1, placement: 'local' });
  assert.equal(ans.status, 'queued');
  assert.equal(ans.code, 'physical_devices_busy');
  assert.equal(releasedConflict, 'q-bad-m1', 'conflicting cluster grant on locally occupied m:1 must be released cleanly');

  // LocalPoolBroker with amount=0 (thinking node) must NOT be blocked when external GPU occupancy exceeds pool
  const lpBroker = createLocalPoolBroker({
    limits: () => ({ maxRunningNodes: 2, resourcePools: { gpu: 1 } }),
    externalBusyDevices: () => [0, 1],
  });
  const zeroAns = await lpBroker.acquire({ requestId: 'r-think', projectId, nodeId: 'n-think', resources: { gpu: 0 } });
  assert.equal(zeroAns.status, 'granted', '0-GPU thinking node must not be blocked by external GPU occupancy');

  // Unpinned local node_lifetime on 1-GPU host blocks cluster gpu_job_run on same host
  const { store: s3, kernel: k3, projectId: p3, dir: d3 } = await makeEnv(t, { executionMode: 'cluster', resourcePools: { gpu: 1 } });
  await s3.saveProject({
    id: 'q-unpinned', name: 'QU', brief: 'QU', repo: { path: d3, baseBranch: 'main', baseCommit: 'abc', worktreeRoot: d3 },
    mode: 'manual', config: { executionMode: 'local', gpuMode: 'node_lifetime', maxRunningNodes: 1, resourcePools: { gpu: 1 } },
    counters: { nextNodeSeq: 2, nodes: 1, cycles: 0, eventSeq: 0 }, revision: 1, createdAt: now, updatedAt: now,
  });
  await s3.saveNode('q-unpinned', {
    id: 'n-0001', projectId: 'q-unpinned', title: 'Unpinned GPU', prompt: 'holds 1 unpinned local GPU', status: 'running',
    needs: { gpu: 1 }, resourcesHeld: { gpu: 1 },
    lease: { broker: 'local-pool', leaseId: 'loc-1', resources: { gpu: 1 } },
    timestamps: { createdAt: now, startedAt: now },
  });
  let unpinnedReleased = false;
  const oneGpuCluster = {
    enabled: true,
    getStatus: () => ({ enabled: true, machineId: 'm1', instanceId: 'h1', clusterId: 'c1', devices: [{ id: 'm1:0', machineId: 'm1', physicalIndex: 0 }] }),
    acquire: async (req) => ({
      status: 'granted',
      lease: { leaseId: 'cl-unp', requestId: req.requestId, projectId: req.projectId, nodeId: req.nodeId, holderId: 'h1', machineId: 'm1', placement: 'local', deviceIds: ['m1:0'], expiresAt: Date.now() + 60_000 },
    }),
    release: async () => { unpinnedReleased = true; return { status: 'released' }; },
  };
  const rUnpinned = createGpuJobRunner({ store: s3, kernel: k3, cluster: oneGpuCluster });
  await assert.rejects(
    () => rUnpinned.runGpuJob(p3, 'n-0001', { command: 'echo x', gpu: 1 }, { agent: { session: { id: 'sess-1' } } }),
    (err) => err?.code === 'gpu_busy',
  );
  assert.equal(unpinnedReleased, true);
});

test('6. read-only PID-reuse-safe reconcileGpuJobNode + startup reconcileRunningNodes + runtime.cancel(gpuNodeId)', async (t) => {
  // 6a. Missing processIdentity -> fails closed (held), never kills PID, never requeues
  const noIdNode = {
    id: 'gpu-0001', projectId: 'p', kind: 'gpu_job', status: 'running',
    lease: { broker: 'local-pool', leaseId: 'local-gpujob-1', resources: { gpu: 1 }, physicalDevices: [0] },
    resourcesHeld: { gpu: 1 },
    gpuJob: { jobId: 'gpujob-1', broker: 'local-pool', pgid: null, processIdentity: null },
  };
  const recNoId = await reconcileGpuJobNode(noIdNode, 1000);
  assert.equal(recNoId.status, 'failed');
  assert.equal(recNoId.termination.verifiedClean, false);
  assert.ok(recNoId.lease && recNoId.resourcesHeld, 'unverified restart must retain lease and resourcesHeld');

  // 6b. Verified rebooted bootId on local job -> clean release; cluster job -> still held
  const localRebooted = await reconcileGpuJobNode(
    { ...noIdNode, gpuJob: { jobId: 'gpujob-1', broker: 'local-pool', processIdentity: { bootId: 'old-boot', pid: 12345, startTime: '99', jobId: 'gpujob-1' } } },
    1000,
    { verifyExited: async () => ({ verifiedExited: true, reason: 'boot_changed' }) },
  );
  assert.equal(localRebooted.status, 'failed');
  assert.equal(localRebooted.termination.verifiedClean, true);
  assert.equal(localRebooted.lease, undefined);
  assert.equal(localRebooted.resourcesHeld, undefined);

  const clusterRebooted = await reconcileGpuJobNode(
    { ...noIdNode, lease: { broker: 'cluster', leaseId: 'cl-1', resources: { gpu: 1 } }, gpuJob: { jobId: 'gpujob-1', broker: 'cluster', processIdentity: { bootId: 'old-boot', pid: 12345, startTime: '99', jobId: 'gpujob-1' } } },
    1000,
    { verifyExited: async () => ({ verifiedExited: true, reason: 'boot_changed' }) },
  );
  assert.equal(clusterRebooted.status, 'failed');
  assert.equal(clusterRebooted.termination.verifiedClean, false);
  assert.ok(clusterRebooted.lease, 'cluster gpu_job must remain held across restart');

  // 6c. Startup reconcileRunningNodes handles running gpu_job via reconcileGpuJobNode (never requeues to planned)
  const { store, kernel, projectId } = await makeEnv(t, { resourcePools: { gpu: 1 } }, [{
    id: 'gpu-0001', kind: 'gpu_job', parentId: 'n-0001', title: 'Stale GPU Job', status: 'running',
    needs: { gpu: 1 }, resourcesHeld: { gpu: 1 },
    lease: { broker: 'local-pool', leaseId: 'local-gpujob-stale', resources: { gpu: 1 }, physicalDevices: [0] },
    gpuJob: { jobId: 'gpujob-stale', broker: 'local-pool', pgid: null, processIdentity: null },
    timestamps: { createdAt: 1, startedAt: 1 },
  }]);
  const reconciled = await reconcileRunningNodes({ store, kernel });
  assert.ok(reconciled.includes(`${projectId}/gpu-0001`));
  const afterGpu = store.getNode(projectId, 'gpu-0001');
  assert.equal(afterGpu.status, 'failed', 'running gpu_job must transition to failed, never planned');
  assert.equal(afterGpu.termination.verifiedClean, false);

  // 6d. runtime.cancel(projectId, gpuNodeId) cancels a live gpu_job directly, while start/preempt/message/escalate reject it
  const { store: s2, kernel: k2, projectId: p2, dir: d2 } = await makeEnv(t, { resourcePools: { gpu: 1 } });
  const hostBudget = createHostBudget({
    readProject: (id) => s2.getProject(id),
    readNodes: (id) => s2.listNodes(id),
    readNode: (pid, nid) => s2.getNode(pid, nid),
    commitReservation: createHostBudgetWriter({ store: s2, kernel: k2 }),
  });
  const brokers = new Map([['local-pool', createBudgetBroker({
    raw: createLocalPoolBroker({ limits: () => ({ maxRunningNodes: 2, resourcePools: { gpu: 1 } }) }),
    budget: hostBudget,
    readNode: (pid, nid) => s2.getNode(pid, nid),
    readProject: (pid) => s2.getProject(pid),
  })]]);
  const hostAdmission = createHostAdmission({
    store: s2, kernel: k2, budget: hostBudget, brokersFor: async () => brokers, start: async () => ({}),
  });
  const runtime = createRuntime({
    ctx: { logger: { info() {}, warn() {}, error() {} } },
    store: s2, git: createGitEngine({ subprocess: null }), kernel: k2, hostAdmission,
  });
  t.after(() => runtime.dispose());
  const runner2 = createGpuJobRunner({ store: s2, kernel: k2, runtime });
  runtime.attachGpuJobRunner(runner2);

  const longJob = runner2.runGpuJob(p2, 'n-0001', { command: 'sleep 15', gpu: 1 }, { agent: { session: { id: 'sess-1' } } });
  for (let i = 0; i < 40; i += 1) {
    if (s2.getNode(p2, 'gpu-0001')?.status === 'running') break;
    await new Promise((r) => setTimeout(r, 15));
  }
  await assert.rejects(() => runtime.start(p2, 'gpu-0001'), (e) => e?.code === 'unsupported');
  await assert.rejects(() => runtime.preempt(p2, 'gpu-0001'), (e) => e?.code === 'unsupported');
  await assert.rejects(() => runtime.message(p2, 'gpu-0001', 'hi'), (e) => e?.code === 'unsupported');
  await assert.rejects(() => runtime.escalate(p2, 'gpu-0001'), (e) => e?.code === 'unsupported');

  const cancelRes = await runtime.cancel(p2, 'gpu-0001');
  const jobRes = await longJob;
  assert.equal(cancelRes.node.status, 'cancelled');
  assert.equal(jobRes.abortedByNode, true);
  assert.equal(jobRes.status, 'aborted');
  void d2;
});

test('7. HTTP project.intake_confirm forwards cpuOnly & timeboxMinutes; local+machines:1 starts locally; read-only+on_demand GPU fails upfront', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mi-intake-http-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = await openStore(storeContext(memoryDomain()));
  t.after(() => store.close());
  const kernel = createKernel({ store });
  t.after(() => kernel.dispose());

  const git = {
    prepareRepo: async ({ repoPath }) => ({ repoRoot: repoPath, gitDir: path.join(repoPath, '.git'), defaultBranch: 'main', skippedFiles: 0 }),
    resolveBranch: async () => 'deadbeef',
  };
  let startedCalls = [];
  const runtime = {
    start: async (pid, nid) => { startedCalls.push({ pid, nid }); return { node: store.getNode(pid, nid), startOutcome: { status: 'started' } }; },
    decorateNodes: (_pid, list) => list,
  };
  const authority = createOperatorAuthority();
  const service = createLabService({
    ctx: { effect: () => {}, get: () => null, logger: { info() {}, warn() {}, error() {} } },
    store, kernel, git, runtime, transcript: null, orchestrator: null, auto: null, cluster: null, clusterAdmin: null,
    operatorAuthority: authority,
  });

  // Wire HTTP route handler directly via ctx.connection.fetch.register
  const routes = [];
  const fakeCtx = {
    connection: {
      fetch: {
        register: (spec) => { routes.push(spec); return () => {}; },
      },
    },
    logger: { info() {}, warn() {}, error() {} },
  };
  registerHttpRoutes(fakeCtx, service, { operatorAuthority: authority });
  const commandRoute = routes.find((r) => r.methods.includes('POST') && r.path.endsWith('/commands'));
  assert.ok(commandRoute, 'command route must be registered');

  const callCommand = async (body) => {
    const req = new Request(`http://127.0.0.1${commandRoute.path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-metainfer-operator': authority.token },
      body: JSON.stringify(body),
    });
    const res = await commandRoute.fetch(req);
    const payload = await res.json();
    return { statusCode: res.status, payload };
  };

  // Start intake draft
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
    name: 'Intake CPU Test',
    brief: 'Test intake forwarding',
    repoPath: dir,
    initialPrompt: 'Run a thorough CPU baseline benchmark on this repository.',
  });

  // 7a. Conflicting cpuOnly:true + GPU needs rejected through HTTP project.intake_confirm!
  const conflictRes = await callCommand({
    type: 'project.intake_confirm',
    intakeId: draft.intakeId,
    config: { executionMode: 'local', resourcePools: { gpu: 1 } },
    needs: [{ key: 'gpu', amount: 1 }],
    cpuOnly: true,
  });
  assert.equal(conflictRes.payload.ok, false);
  assert.equal(conflictRes.payload.error?.code ?? conflictRes.payload.code, 'bad_request');

  // 7b. cpuOnly:true + needs:{} + timeboxMinutes:15 preserved through HTTP project.intake_confirm!
  const okRes = await callCommand({
    type: 'project.intake_confirm',
    intakeId: draft.intakeId,
    config: { executionMode: 'local', resourcePools: { gpu: 1 } },
    needs: {},
    cpuOnly: true,
    timeboxMinutes: 15,
  });
  assert.equal(okRes.payload.ok, true, JSON.stringify(okRes.payload));
  assert.equal(okRes.payload.data.rootNode.cpuOnly, true);
  assert.equal(okRes.payload.data.rootNode.timeboxMs, 15 * 60_000);

  // 7c. local + node_lifetime + needs:{gpu:1, machines:1} starts cleanly on local (not fleet_unavailable!)
  const localMachinesProj = await service.createProject({
    name: 'Local Machines 1',
    brief: 'Local single-machine node_lifetime test',
    repoPath: dir,
    initialPrompt: 'Run local single-machine experiment with explicit machines=1.',
    config: { executionMode: 'local', gpuMode: 'node_lifetime', resourcePools: { gpu: 1 } },
    needs: { gpu: 1, machines: 1 },
  });
  await service.startNode(localMachinesProj.project.id, localMachinesProj.rootNode.id);
  assert.equal(startedCalls.length, 1);

  // 7d. local + read-only + pool 1 + gpu 1 does NOT default to on_demand; explicit on_demand+read-only+gpu rejects upfront while CPU-only passes
  const roDefault = await service.createProject({
    name: 'RO Default',
    brief: 'Read-only default gpuMode check',
    repoPath: dir,
    initialPrompt: 'Inspect repo in read-only sandbox mode with GPU pool.',
    config: { executionMode: 'local', workerSandboxMode: 'read-only', resourcePools: { gpu: 1 } },
    needs: { gpu: 1 },
  });
  assert.equal(roDefault.project.config.gpuMode, 'node_lifetime');

  await assert.rejects(
    () => service.createProject({
      name: 'RO OnDemand GPU',
      brief: 'Read-only explicit on_demand with GPU',
      repoPath: dir,
      initialPrompt: 'Inspect repo in read-only sandbox with explicit on_demand GPU.',
      config: { executionMode: 'local', gpuMode: 'on_demand', workerSandboxMode: 'read-only', resourcePools: { gpu: 1 } },
      needs: { gpu: 1 },
    }),
    (err) => err?.code === 'bad_request' && /read-only/.test(err.message),
  );

  const roCpu = await service.createProject({
    name: 'RO OnDemand CPU',
    brief: 'Read-only explicit on_demand CPU-only',
    repoPath: dir,
    initialPrompt: 'Analyze codebase read-only without GPU resources.',
    config: { executionMode: 'local', gpuMode: 'on_demand', workerSandboxMode: 'read-only', resourcePools: { gpu: 1 } },
    cpuOnly: true,
  });
  assert.equal(roCpu.rootNode.cpuOnly, true);
});

test('8. parent cleanup & retry fail closed when child gpu_job wait times out or remains unconfirmed, recover once child settles, and isolate prior attempts', async (t) => {
  const { store, kernel, projectId, dir } = await makeEnv(t, { resourcePools: { gpu: 1 } }, [{
    id: 'gpu-0001',
    kind: 'gpu_job',
    parentId: 'n-0001',
    title: 'Active GPU child',
    status: 'running',
    needs: { gpu: 1 },
    resourcesHeld: { gpu: 1 },
    lease: { broker: 'local-pool', leaseId: 'local-gpujob-child', resources: { gpu: 1 }, physicalDevices: [0] },
    gpuJob: { jobId: 'gpujob-child', parentNodeId: 'n-0001', parentAttempt: 1, parentSessionId: 'sess-1', broker: 'local-pool' },
    timestamps: { createdAt: Date.now(), startedAt: Date.now() },
  }]);

  // 8a. Startup reconcileRunningNodes holds parent (reconcile_local_held -> failed, verifiedClean:false) instead of requeueing to planned when its current-attempt gpu_job child is unverified!
  const rec = await reconcileRunningNodes({ store, kernel });
  assert.ok(rec.includes(`${projectId}/gpu-0001`));
  assert.ok(rec.includes(`${projectId}/n-0001`));
  const gpuAfter = store.getNode(projectId, 'gpu-0001');
  const parentAfter = store.getNode(projectId, 'n-0001');
  assert.equal(gpuAfter.status, 'failed');
  assert.equal(gpuAfter.termination?.verifiedClean, false);
  assert.equal(parentAfter.status, 'failed', 'parent with unverified gpu_job child must NOT be requeued to planned');
  assert.equal(parentAfter.termination?.verifiedClean, false);

  // 8b. Retry on parent attempt 1/sess-1 is rejected while child gpu-0001 is unconfirmed
  const hostBudget = createHostBudget({
    readProject: (id) => store.getProject(id),
    readNodes: (id) => store.listNodes(id),
    readNode: (pid, nid) => store.getNode(pid, nid),
    commitReservation: createHostBudgetWriter({ store, kernel }),
  });
  const brokers = new Map([['local-pool', createBudgetBroker({
    raw: createLocalPoolBroker({ limits: () => ({ maxRunningNodes: 2, resourcePools: { gpu: 1 } }) }),
    budget: hostBudget,
    readNode: (pid, nid) => store.getNode(pid, nid),
    readProject: (pid) => store.getProject(pid),
  })]]);
  const hostAdmission = createHostAdmission({
    store, kernel, budget: hostBudget, brokersFor: async () => brokers, start: async () => ({}),
  });
  const runtime = createRuntime({
    ctx: { logger: { info() {}, warn() {}, error() {} } },
    store, git: createGitEngine({ subprocess: null }), kernel, hostAdmission,
  });
  t.after(() => runtime.dispose());

  await assert.rejects(
    () => runtime.retry(projectId, 'n-0001'),
    (e) => e?.code === 'host_budget_held',
    'retry must be blocked while current-attempt gpu_job child is unconfirmed',
  );

  // 8c. Host terminal physical() fails closed if waitNodeJobsSettled returns { settled: false }
  const { createHostTerminal } = await import('../host/runtime/host-terminal.js');
  const fakeParent = {
    id: 'n-0002', projectId, status: 'running', currentAttempt: 2, sessionId: 'sess-2',
    needs: { gpu: 0 }, git: { worktreePath: dir, branch: 'b', baseCommit: 'abc' },
    hostBudgetReservation: { reservationId: 'r2', brokerId: 'local-pool', state: 'bound' },
    lease: { leaseId: 'l2', broker: 'local-pool', resources: {} },
    resourcesHeld: {},
    timestamps: { createdAt: Date.now(), startedAt: Date.now() },
  };
  await store.saveNode(projectId, fakeParent);
  let settledCommitSeen = null;
  const term = createHostTerminal({
    ctx: {}, store, kernel, lifetime: new AbortController(), git: null,
    hostAdmission: { release: async () => ({ released: true }), finalize: async () => ({ released: true }) },
    onTerminated: () => {},
    hostNode: () => store.getNode(projectId, 'n-0002'),
    hostLive: () => store.getNode(projectId, 'n-0002'),
    hostChange: async (_e, _ev, fn) => {
      const next = structuredClone(store.getNode(projectId, 'n-0002'));
      fn(next, store.getProject(projectId));
      settledCommitSeen = next;
      await store.saveNode(projectId, next);
      return next;
    },
    hostResult: (e, status, code) => ({ startOutcome: { status, code }, node: store.getNode(e.projectId, e.nodeId) }),
    hostDisposeHandles: async () => ({ confirmed: true }),
    hostCleanupEntry: async () => {},
    hostAutoUpgrade: async () => {},
    requireNode: (pid, nid) => store.getNode(pid, nid),
    requireProject: (pid) => store.getProject(pid),
    normalizeNodeReport: (r) => r,
    sessionUsage: async () => null,
    verifyManagedMergeWorktree: async () => dir,
    getGpuJobRunner: () => ({
      abortNodeJobs: () => 1,
      waitNodeJobsSettled: async () => ({ settled: false }),
    }),
  });
  const entry = {
    projectId, nodeId: 'n-0002', owner: { currentAttempt: 2, sessionId: 'sess-2' },
    phase: 'running', controller: new AbortController(), rawAdmissionLease: fakeParent.lease,
  };
  const endRes = await term.hostEnd(entry, 'cancel');
  assert.equal(endRes.startOutcome?.status, 'held', 'timed-out child gpu_job wait must keep parent held');
  assert.equal(settledCommitSeen?.cleanup?.verifiedClean, false);
  assert.equal(settledCommitSeen?.hostBudgetCleanup?.verifiedClean, false);
  assert.equal(settledCommitSeen?.hostBudgetCleanup?.phase, 'cleanup-pending');

  // 8d. Once child gpu-0001 settles cleanly AND parent termination is cleared, attempt isolation allows newer attempt (attempt=2, sess-2) NOT to be blocked by attempt=1 child!
  const { parentAttemptGpuJobBlockers } = await import('../host/runtime/gpu-job-node.js');
  assert.equal(parentAttemptGpuJobBlockers(store, projectId, 'n-0001', { attempt: 1, sessionId: 'sess-1' }).length, 1);
  assert.equal(parentAttemptGpuJobBlockers(store, projectId, 'n-0001', { attempt: 2, sessionId: 'sess-2' }).length, 0,
    'unrelated older attempt gpu_job must never block a newer attempt');

  // Mark gpu-0001 cleanly released -> attempt 1 blockers clear to 0!
  const cleanGpu = structuredClone(store.getNode(projectId, 'gpu-0001'));
  delete cleanGpu.lease;
  delete cleanGpu.resourcesHeld;
  cleanGpu.termination = { verifiedClean: true, at: Date.now() };
  await store.saveNode(projectId, cleanGpu);
  assert.equal(parentAttemptGpuJobBlockers(store, projectId, 'n-0001', { attempt: 1, sessionId: 'sess-1' }).length, 0);
});

test('9. reconcileRunningNodes avoids O(N^2) listNodes scans on 2000-node DAGs and stays fail-closed on childrenOf errors', async (t) => {
  const { store, kernel, projectId } = await makeEnv(t);
  const { parentAttemptGpuJobBlockers } = await import('../host/runtime/gpu-job-node.js');

  const now = Date.now();
  // Create 2000 completed nodes + 1 running expert run (no GPU children)
  for (let i = 1; i <= 2000; i += 1) {
    const id = `n-${String(i).padStart(4, '0')}`;
    await store.saveNode(projectId, {
      id,
      projectId,
      kind: 'experiment',
      parentId: i === 1 ? null : `n-${String(i - 1).padStart(4, '0')}`,
      title: `Node ${i}`,
      prompt: 'noop',
      status: 'completed',
      needs: { gpu: 0 },
      git: { branch: `dshex/${projectId}/${id}`, baseCommit: 'abc', headCommit: 'def' },
      timestamps: { createdAt: now - 5000 + i, completedAt: now - 2000 + i },
    });
  }
  await store.saveRun(projectId, {
    id: 'run-active-1',
    projectId,
    role: 'advisor',
    status: 'running',
    startedAt: now - 1000,
  });

  // Spy on store.listNodes calls during reconcileRunningNodes
  let listNodesCalls = 0;
  let totalRowsRead = 0;
  const spiedStore = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === 'listNodes') {
        return (...args) => {
          listNodesCalls += 1;
          const rows = target.listNodes(...args);
          totalRowsRead += rows.length;
          return rows;
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });

  const rec = await reconcileRunningNodes({ store: spiedStore, kernel });
  assert.deepEqual(rec, [], '2000 completed nodes require no node reconciliation');
  assert.ok(listNodesCalls <= 2, `expected <= 2 listNodes calls on 2000-node DAG, got ${listNodesCalls} (${totalRowsRead} rows)`);

  // Legacy orphan gpu_job (missing parentId, only gpuJob.parentNodeId set) still holds its running parent
  await store.saveNode(projectId, {
    id: 'n-parent',
    projectId,
    kind: 'experiment',
    title: 'Running parent',
    prompt: 'run',
    status: 'running',
    currentAttempt: 1,
    sessionId: 'sess-p',
    needs: { gpu: 0 },
    git: { branch: `dshex/${projectId}/n-parent`, baseCommit: 'abc' },
    timestamps: { createdAt: now, startedAt: now },
  });
  await store.saveNode(projectId, {
    id: 'gpu-0099',
    projectId,
    kind: 'gpu_job',
    parentId: null,
    title: 'Orphan GPU job',
    prompt: 'bench',
    status: 'failed',
    resourcesHeld: { gpu: 1 },
    termination: { verifiedClean: false, reason: 'cluster_release_unconfirmed' },
    gpuJob: { jobId: 'j99', parentNodeId: 'n-parent', parentAttempt: 1, parentSessionId: 'sess-p', broker: 'cluster' },
    timestamps: { createdAt: now, startedAt: now },
  });
  listNodesCalls = 0;
  await reconcileRunningNodes({ store: spiedStore, kernel });
  const parentAfter = store.getNode(projectId, 'n-parent');
  assert.equal(parentAfter.status, 'failed', 'running parent with unconfirmed legacy orphan gpu_job must be held failed');
  assert.equal(parentAfter.termination?.verifiedClean, false);
  assert.ok(listNodesCalls <= 2, `reconcile with orphan gpu_job still uses <= 2 listNodes calls (got ${listNodesCalls})`);

  // Read error on store.childrenOf fails closed!
  const throwingStore = {
    childrenOf() { throw new Error('disk_io_error'); },
  };
  const errBlockers = parentAttemptGpuJobBlockers(throwingStore, projectId, 'n-parent', { attempt: 1, sessionId: 'sess-p' });
  assert.equal(errBlockers.length, 1, 'childrenOf error must fail closed with blocker');
});

test('10. launch-lifecycle workerPrompt injects real projectId/nodeId/requestedGpu for on-demand and separates CPU-only & ineligible modes', async (t) => {
  const { store, dir, projectId: pid } = await makeEnv(t, { resourcePools: { gpu: 4 }, gpuMode: 'on_demand' });
  const { createHostLaunch } = await import('../host/runtime/launch-lifecycle.js');

  const capturedPrompts = [];
  const makeLaunch = () => createHostLaunch({
    ctx: {
      agents: { get: () => null },
      subagents: {
        startActivation: async (spec) => {
          capturedPrompts.push(spec.request.prompt[0].text);
          return { result: new Promise(() => {}), dispose: async () => {} };
        },
      },
    },
    git: { ensureWorktree: async () => {}, commitWorktree: async () => ({ committed: false }) },
    store,
    hostAdmission: {
      verify: async () => true,
      beforeEffects: async () => ({ ok: true }),
    },
    cluster: null,
    active: new Map(),
    deadlines: new Map(),
    lifetime: new AbortController(),
    hostNode: (entry) => store.getNode(entry.projectId, entry.nodeId),
    hostLive: (entry) => store.getNode(entry.projectId, entry.nodeId),
    hostResult: (entry, status, code) => ({ startOutcome: { status, code }, node: store.getNode(entry.projectId, entry.nodeId) }),
    hostChange: async (entry, _ev, fn) => {
      const next = structuredClone(store.getNode(entry.projectId, entry.nodeId));
      fn(next, store.getProject(entry.projectId));
      await store.saveNode(entry.projectId, next);
      return next;
    },
    hostEnd: async (entry) => ({ startOutcome: { status: 'ended' }, node: store.getNode(entry.projectId, entry.nodeId) }),
    hostFinish: async () => {},
    hostCleanupEntry: async () => {},
    hostDisposeHandles: async () => ({ confirmed: true }),
    requireProject: (pid) => store.getProject(pid),
    requireNode: (pid, nid) => store.getNode(pid, nid),
    ensureAnchor: async () => 'anchor-1',
    NODE_REPORT_SCHEMA: {},
    resolveNodeSelection: async () => ({ provider: 'mock', model: 'mock-1' }),
    selectionToAgentOptions: () => ({}),
    mergePrompt: () => 'merge',
    prepareMerge: async () => {},
    onMergeTurnEnd: async () => {},
    recordActivity: async () => {},
  });

  // 10a. On-demand node with requestedGpu: 2
  const nOnDemand = {
    id: 'n-od2', projectId: pid, kind: 'experiment', status: 'planned', title: 'On-demand 2 GPU',
    prompt: 'Optimize kernel', needs: { gpu: 0 }, requestedGpu: 2,
    execution: { driver: 'dsh', profile: 'dsh' },
    git: { branch: `dshex/${pid}/n-od2`, baseCommit: 'abc', worktreePath: dir },
    claim: { leaseId: 'lease-od2' },
    timestamps: { createdAt: Date.now() },
  };
  await store.saveNode(pid, nOnDemand);
  const launch = makeLaunch();
  await launch.hostStart(pid, 'n-od2', {
    lease: { projectId: pid, nodeId: 'n-od2', leaseId: 'lease-od2', broker: 'local-pool', resources: { gpu: 0 } },
    decisionId: 'd-od2',
  });
  assert.equal(capturedPrompts.length, 1);
  const odPrompt = capturedPrompts[0];
  assert.ok(odPrompt.includes(`Project ID: ${pid}`), 'prompt must include real Project ID');
  assert.ok(odPrompt.includes(`"projectId": "${pid}"`), 'gpu_job_run example must use real projectId');
  assert.ok(odPrompt.includes('"nodeId": "n-od2"'), 'gpu_job_run example must use real nodeId');
  assert.ok(odPrompt.includes('"gpu": 2'), 'gpu_job_run example must use node requestedGpu=2');
  assert.ok(odPrompt.includes('requestedGpu=2'), 'Constraints must advertise requestedGpu=2');
  assert.ok(odPrompt.includes('thinking/coding session holds gpu=0'), 'Constraints must clearly explain 0-GPU thinking');
  assert.ok(!odPrompt.includes('Resources requested: gpu=0. Do not launch work beyond these.'),
    'must not emit contradictory gpu=0 block for on-demand workers');
  assert.ok(odPrompt.includes('stdoutTail'), 'instructions must tell worker to read returned result');

  // 10b. CPU-only node in an on_demand project must NOT receive gpu_job_run instructions
  const nCpu = {
    id: 'n-cpu', projectId: pid, kind: 'experiment', status: 'planned', title: 'CPU only',
    prompt: 'Analyze logs', needs: { gpu: 0 }, requestedGpu: 0, cpuOnly: true,
    execution: { driver: 'dsh', profile: 'dsh' },
    git: { branch: `dshex/${pid}/n-cpu`, baseCommit: 'abc', worktreePath: dir },
    claim: { leaseId: 'lease-cpu' },
    timestamps: { createdAt: Date.now() },
  };
  await store.saveNode(pid, nCpu);
  await launch.hostStart(pid, 'n-cpu', {
    lease: { projectId: pid, nodeId: 'n-cpu', leaseId: 'lease-cpu', broker: 'local-pool', resources: {} },
    decisionId: 'd-cpu',
  });
  const cpuPrompt = capturedPrompts[1];
  assert.ok(cpuPrompt.includes('CPU-only node'), 'CPU-only node must state CPU-only constraint');
  assert.ok(!cpuPrompt.includes('# On-demand GPU execution mode'), 'CPU-only node must not get on-demand GPU instructions');
});

test('11. gpu_job_run enforces parent.requestedGpu budget (single, concurrent, local, cluster, and in-lock) while preserving undeclared fallback', async (t) => {
  // 11a. Local mode: pool=4, parent requestedGpu=1 -> gpu:2 rejected upfront; concurrent gpu:1 capped at 1
  const { store, kernel, projectId } = await makeEnv(t, { executionMode: 'local', resourcePools: { gpu: 4 } });
  const runner = createGpuJobRunner({ store, kernel });
  t.after(() => runner.abortAll());

  await assert.rejects(
    () => runner.runGpuJob(projectId, 'n-0001', { command: 'echo hi', gpu: 2 }, { agent: { session: { id: 'sess-1' } } }),
    (e) => e?.code === 'gpu_pool_insufficient',
    'local gpu_job_run must reject gpu:2 when parent requestedGpu=1 even in pool=4',
  );

  // Two concurrent gpu:1 calls on requestedGpu=1 with queueWaitMs=0 -> second rejected gpu_busy (never exceeds 1 concurrent GPU)
  const firstLocal = runner.runGpuJob(
    projectId,
    'n-0001',
    { command: 'sleep 0.2 && echo "$CUDA_VISIBLE_DEVICES"', gpu: 1, queueWaitMs: 0 },
    { agent: { session: { id: 'sess-1' } } },
  );
  for (let i = 0; i < 40 && runner.busyDeviceIndices().length === 0; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(runner.busyDeviceIndices().length, 1, 'first local gpu_job must hold 1 GPU before concurrent check');
  await assert.rejects(
    () => runner.runGpuJob(projectId, 'n-0001', { command: 'echo second', gpu: 1, queueWaitMs: 0 }, { agent: { session: { id: 'sess-1' } } }),
    (e) => e?.code === 'gpu_busy',
    'concurrent local gpu_job_run must enforce parent requestedGpu=1 cap',
  );
  const res1 = await firstLocal;
  assert.equal(res1.ok, true);

  // 11b. Cluster mode: pool=4, parent requestedGpu=1 -> gpu:2 rejected before cluster.acquire; concurrent gpu:1 capped synchronously
  const cEnv = await makeEnv(t, { executionMode: 'cluster', resourcePools: { gpu: 4 } });
  let clusterAcquireCalls = 0;
  let releaseFirstAcquire = null;
  let leaseSeq = 0;
  const mockCluster = {
    enabled: true,
    getStatus: () => ({
      enabled: true,
      machineId: 'm1',
      instanceId: 'inst-1',
      devices: [
        { id: 'm1:0', physicalIndex: 0, machineId: 'm1' },
        { id: 'm1:1', physicalIndex: 1, machineId: 'm1' },
        { id: 'm1:2', physicalIndex: 2, machineId: 'm1' },
        { id: 'm1:3', physicalIndex: 3, machineId: 'm1' },
      ],
    }),
    acquire: async (req) => {
      clusterAcquireCalls += 1;
      const mySeq = ++leaseSeq;
      if (mySeq === 1 && releaseFirstAcquire === null) {
        await new Promise((r) => { releaseFirstAcquire = r; });
      }
      const ids = Array.from({ length: req.amount }, (_, i) => `m1:${i}`);
      return {
        status: 'granted',
        lease: {
          leaseId: `cl-${mySeq}`,
          requestId: req.requestId,
          projectId: req.projectId,
          nodeId: req.nodeId,
          holderId: 'inst-1',
          placement: 'local',
          machineId: 'm1',
          deviceIds: ids,
          expiresAt: Date.now() + 60_000,
        },
      };
    },
    release: async () => ({ status: 'released' }),
  };
  const cRunner = createGpuJobRunner({ store: cEnv.store, kernel: cEnv.kernel, cluster: mockCluster });
  t.after(() => cRunner.abortAll());

  await assert.rejects(
    () => cRunner.runGpuJob(cEnv.projectId, 'n-0001', { command: 'echo hi', gpu: 2 }, { agent: { session: { id: 'sess-1' } } }),
    (e) => e?.code === 'gpu_pool_insufficient',
    'cluster gpu_job_run must reject gpu:2 when parent requestedGpu=1',
  );
  assert.equal(clusterAcquireCalls, 0, 'cluster.acquire must not be called when gpu > parent.requestedGpu');

  // Same-tick concurrent cluster gpu:1 calls on requestedGpu=1 -> second rejected before calling cluster.acquire!
  const cFirst = cRunner.runGpuJob(cEnv.projectId, 'n-0001', { command: 'echo c1', gpu: 1 }, { agent: { session: { id: 'sess-1' } } });
  await new Promise((r) => setTimeout(r, 10));
  await assert.rejects(
    () => cRunner.runGpuJob(cEnv.projectId, 'n-0001', { command: 'echo c2', gpu: 1 }, { agent: { session: { id: 'sess-1' } } }),
    (e) => e?.code === 'gpu_busy',
    'concurrent cluster gpu_job_run must respect parent requestedGpu=1',
  );
  assert.equal(clusterAcquireCalls, 1, 'second concurrent cluster call must be rejected without invoking cluster.acquire');
  releaseFirstAcquire?.();
  const cRes = await cFirst;
  assert.equal(cRes.ok, true);

  // 11c. Undeclared requestedGpu (null/undefined) falls back cleanly to project pool cap (4 GPUs)
  const undeclaredParent = structuredClone(store.getNode(projectId, 'n-0001'));
  delete undeclaredParent.requestedGpu;
  await store.saveNode(projectId, undeclaredParent);
  const res2 = await runner.runGpuJob(projectId, 'n-0001', { command: 'echo "DEVS=$CUDA_VISIBLE_DEVICES"', gpu: 2 }, { agent: { session: { id: 'sess-1' } } });
  assert.equal(res2.ok, true);
  assert.equal(res2.allocatedDevices.length, 2, 'undeclared requestedGpu falls back to project pool rules');

  // 11d. In-lock recheck: lowering parent.requestedGpu while commit lock waits blocks spawn and releases GPU
  const parent2 = structuredClone(store.getNode(projectId, 'n-0001'));
  parent2.requestedGpu = 2;
  await store.saveNode(projectId, parent2);
  let releaseLock;
  const lockHeld = new Promise((r) => { releaseLock = r; });
  let lockAcquired;
  const lockReady = new Promise((r) => { lockAcquired = r; });
  const holder = store.withProjectLock(projectId, async () => {
    lockAcquired();
    await lockHeld;
    const shrunk = structuredClone(store.getNode(projectId, 'n-0001'));
    shrunk.requestedGpu = 1;
    await store.saveNode(projectId, shrunk);
  });
  await lockReady;
  const racingJob = runner.runGpuJob(projectId, 'n-0001', { command: 'echo should-not-spawn', gpu: 2 }, { agent: { session: { id: 'sess-1' } } });
  await new Promise((r) => setTimeout(r, 25));
  releaseLock();
  await holder;
  await assert.rejects(
    () => racingJob,
    (e) => e?.code === 'gpu_pool_insufficient',
    'lowering parent.requestedGpu before commit lock must reject spawn and release GPUs',
  );
  assert.deepEqual(runner.busyDeviceIndices(), [], 'rejected in-lock job must release busy GPUs');
});

test('12. HTTP node.gpu_job & agent gpu_job_run require running on_demand DSH parent with verified linked worktree (never main repo)', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'mi-gpujob-http-wt-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repoDir = path.join(root, 'repo');
  const wtRoot = path.join(root, 'worktrees');
  const rogueDir = path.join(root, 'rogue');
  await mkdir(repoDir, { recursive: true });
  await mkdir(wtRoot, { recursive: true });
  await mkdir(rogueDir, { recursive: true });

  // Create a genuine local Git repository + real linked worktree
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
  await writeFile(path.join(repoDir, 'README.md'), 'main repo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  const baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

  const git = createGitEngine({
    subprocess: {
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
    },
  });
  const validWt = path.join(wtRoot, 'n-valid');
  const validBranch = 'dshex/p-sec/n-valid';
  execFileSync('git', ['worktree', 'add', '-b', validBranch, validWt, 'main'], { cwd: repoDir, stdio: 'ignore' });

  const codexWt = path.join(wtRoot, 'n-codex');
  execFileSync('git', ['worktree', 'add', '-b', 'dshex/p-sec/n-codex', codexWt, 'main'], { cwd: repoDir, stdio: 'ignore' });

  const mergeWt = path.join(wtRoot, 'n-merge');
  execFileSync('git', ['worktree', 'add', '-b', 'dshex/p-sec/n-merge', mergeWt, 'main'], { cwd: repoDir, stdio: 'ignore' });

  const store = await openStore(storeContext(memoryDomain()));
  t.after(() => store.close());
  const kernel = createKernel({ store });
  t.after(() => kernel.dispose());

  const now = Date.now();
  await store.saveProject({
    id: 'p-sec',
    name: 'Verified Worktree Project',
    brief: 'Enforce worktree ownership & on_demand parent capability',
    repo: { path: repoDir, baseBranch: 'main', baseCommit, worktreeRoot: wtRoot },
    mode: 'manual',
    config: {
      executionMode: 'local',
      gpuMode: 'on_demand',
      workerSandboxMode: 'workspace-write',
      maxRunningNodes: 4,
      maxNodes: 20,
      maxNodeTimeoutMinutes: 60,
      nodeTimeoutMinutes: 30,
      resourcePools: { gpu: 2 },
    },
    counters: { nextNodeSeq: 10, nodes: 6, cycles: 0, eventSeq: 0 },
    revision: 1,
    createdAt: now,
    updatedAt: now,
  });

  // Legacy project (no gpuMode -> effective node_lifetime)
  await store.saveProject({
    id: 'p-legacy',
    name: 'Legacy Policy Project',
    brief: 'Keep legacy non-on_demand policy intact',
    repo: { path: repoDir, baseBranch: 'main', baseCommit, worktreeRoot: wtRoot },
    mode: 'manual',
    config: {
      executionMode: 'local',
      workerSandboxMode: 'workspace-write',
      maxRunningNodes: 2,
      maxNodes: 10,
      maxNodeTimeoutMinutes: 60,
      nodeTimeoutMinutes: 30,
      resourcePools: { gpu: 2 },
    },
    counters: { nextNodeSeq: 2, nodes: 1, cycles: 0, eventSeq: 0 },
    revision: 1,
    createdAt: now,
    updatedAt: now,
  });

  const baseNode = {
    projectId: 'p-sec',
    kind: 'experiment',
    status: 'running',
    currentAttempt: 1,
    sessionId: 'sess-valid',
    needs: { gpu: 0 },
    requestedGpu: 1,
    execution: { driver: 'dsh' },
    deadlineAt: now + 600_000,
    timestamps: { createdAt: now, startedAt: now, lastActivityAt: now },
  };
  await store.saveNode('p-sec', {
    ...baseNode,
    id: 'n-valid',
    title: 'Valid running DSH experiment',
    git: { branch: validBranch, worktreePath: validWt, baseCommit, headCommit: null },
  });
  await store.saveNode('p-sec', {
    ...baseNode,
    id: 'n-planned',
    status: 'planned',
    sessionId: null,
    title: 'Planned node without worktree',
    git: {},
  });
  await store.saveNode('p-sec', {
    ...baseNode,
    id: 'n-nowt',
    sessionId: 'sess-nowt',
    title: 'Running node missing worktreePath',
    git: { branch: validBranch },
  });
  await store.saveNode('p-sec', {
    ...baseNode,
    id: 'n-mainrepo',
    sessionId: 'sess-mainrepo',
    title: 'Running node pointing at main repo',
    git: { branch: 'main', worktreePath: repoDir },
  });
  await store.saveNode('p-sec', {
    ...baseNode,
    id: 'n-rogue',
    sessionId: 'sess-rogue',
    title: 'Running node pointing at rogue directory',
    git: { branch: validBranch, worktreePath: rogueDir },
  });
  await store.saveNode('p-sec', {
    ...baseNode,
    id: 'n-codex',
    sessionId: 'sess-codex',
    execution: { driver: 'codex' },
    title: 'Running Codex node',
    git: { branch: 'dshex/p-sec/n-codex', worktreePath: codexWt, baseCommit, headCommit: null },
  });
  await store.saveNode('p-sec', {
    ...baseNode,
    id: 'n-merge',
    kind: 'merge',
    sessionId: 'sess-merge',
    title: 'Running Merge node',
    git: { branch: 'dshex/p-sec/n-merge', worktreePath: mergeWt, baseCommit, headCommit: null },
  });
  await store.saveNode('p-legacy', {
    ...baseNode,
    projectId: 'p-legacy',
    id: 'n-legacy',
    sessionId: 'sess-legacy',
    title: 'Legacy running node',
    git: { branch: validBranch, worktreePath: validWt, baseCommit, headCommit: null },
  });
  kernel.load('p-sec');
  kernel.load('p-legacy');

  const authority = createOperatorAuthority();
  const service = createLabService({
    ctx: { effect: () => {}, get: () => null, logger: { info() {}, warn() {}, error() {} } },
    store, kernel, git, runtime: { decorateNodes: (_p, l) => l },
    transcript: null, orchestrator: null, auto: null, cluster: null, clusterAdmin: null,
    operatorAuthority: authority,
  });

  const routes = [];
  registerHttpRoutes({
    connection: { fetch: { register: (spec) => { routes.push(spec); return () => {}; } } },
    logger: { info() {}, warn() {}, error() {} },
  }, service, { operatorAuthority: authority });
  const commandRoute = routes.find((r) => r.methods.includes('POST') && r.path.endsWith('/commands'));
  const callHttp = async (body) => {
    const res = await commandRoute.fetch(new Request(`http://127.0.0.1${commandRoute.path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-metainfer-operator': authority.token },
      body: JSON.stringify(body),
    }));
    return { status: res.status, payload: await res.json() };
  };

  // 12a. HTTP node.gpu_job (exec=null) rejects planned node without worktree — NEVER creates child or touches main repo
  const rPlanned = await callHttp({ type: 'node.gpu_job', projectId: 'p-sec', nodeId: 'n-planned', command: 'pwd', gpu: 1 });
  assert.equal(rPlanned.payload.ok, false);
  assert.equal(rPlanned.payload.error?.code ?? rPlanned.payload.code, 'bad_state');

  // 12b. Both HTTP & agent reject running node missing worktreePath — NEVER falls back to project.repo.path
  const rNoWtHttp = await callHttp({ type: 'node.gpu_job', projectId: 'p-sec', nodeId: 'n-nowt', command: 'pwd', gpu: 1 });
  assert.equal(rNoWtHttp.payload.ok, false);
  assert.equal(rNoWtHttp.payload.error?.code ?? rNoWtHttp.payload.code, 'bad_state');
  await assert.rejects(
    () => service.runGpuJob('p-sec', 'n-nowt', { command: 'pwd', gpu: 1 }, { agent: { session: { id: 'sess-nowt' } } }),
    (e) => e?.code === 'bad_state',
  );

  // 12c. Running node pointing at main repo or rogue non-worktree directory rejected by git.verifyWorktree
  const rMain = await callHttp({ type: 'node.gpu_job', projectId: 'p-sec', nodeId: 'n-mainrepo', command: 'pwd', gpu: 1 });
  assert.equal(rMain.payload.ok, false);
  const rRogue = await callHttp({ type: 'node.gpu_job', projectId: 'p-sec', nodeId: 'n-rogue', command: 'pwd', gpu: 1 });
  assert.equal(rRogue.payload.ok, false);

  // 12d. Codex node, merge node, and legacy non-on_demand project all rejected
  const rCodex = await callHttp({ type: 'node.gpu_job', projectId: 'p-sec', nodeId: 'n-codex', command: 'pwd', gpu: 1 });
  assert.equal(rCodex.payload.ok, false);
  assert.equal(rCodex.payload.error?.code ?? rCodex.payload.code, 'invalid_state');

  const rMerge = await callHttp({ type: 'node.gpu_job', projectId: 'p-sec', nodeId: 'n-merge', command: 'pwd', gpu: 1 });
  assert.equal(rMerge.payload.ok, false);
  assert.equal(rMerge.payload.error?.code ?? rMerge.payload.code, 'invalid_state');

  const rLegacy = await callHttp({ type: 'node.gpu_job', projectId: 'p-legacy', nodeId: 'n-legacy', command: 'pwd', gpu: 1 });
  assert.equal(rLegacy.payload.ok, false);
  assert.equal(rLegacy.payload.error?.code ?? rLegacy.payload.code, 'invalid_state');

  // No gpu_job child nodes were created by any rejected request
  assert.equal(store.listNodes('p-sec').filter((n) => n.kind === 'gpu_job').length, 0);

  // 12e. Service without git.verifyWorktree fails closed
  const noVerifierSvc = createLabService({
    ctx: { effect: () => {}, get: () => null, logger: { info() {}, warn() {}, error() {} } },
    store, kernel, git: {}, runtime: { decorateNodes: (_p, l) => l },
    transcript: null, orchestrator: null, auto: null, cluster: null, clusterAdmin: null,
  });
  await assert.rejects(
    () => noVerifierSvc.runGpuJob('p-sec', 'n-valid', { command: 'pwd', gpu: 1 }),
    (e) => e?.code === 'bad_state',
  );

  // 12f. Valid running on_demand DSH node with real verified linked worktree SUCCEEDS in the worktree (not main repo)
  const expectedRealWt = await realpath(validWt);
  const expectedRealRepo = await realpath(repoDir);
  const rOk = await callHttp({ type: 'node.gpu_job', projectId: 'p-sec', nodeId: 'n-valid', command: 'pwd', gpu: 1, label: 'Verified WT Run' });
  assert.equal(rOk.payload.ok, true, JSON.stringify(rOk.payload));
  assert.equal(rOk.payload.data.ok, true);
  assert.equal(rOk.payload.data.stdoutTail.trim(), expectedRealWt);
  assert.notEqual(rOk.payload.data.stdoutTail.trim(), expectedRealRepo);

  const agentOk = await service.runGpuJob(
    'p-sec',
    'n-valid',
    { command: 'pwd', gpu: 1, label: 'Verified Agent Run' },
    { agent: { session: { id: 'sess-valid' } } },
  );
  assert.equal(agentOk.ok, true);
  assert.equal(agentOk.stdoutTail.trim(), expectedRealWt);
});

test('13. gpu-job buildChildEnv avoids ROCm/Hygon DTK HIP+ROCR double-filtering on non-zero GPU ordinals', async (t) => {
  // Pure unit check: inherited ROCR_VISIBLE_DEVICES & HYGON_VISIBLE_DEVICES are stripped while HIP/CUDA are set
  const env = buildChildEnv('5', 'job-5', 'n-0001', 'gpu-0001', {
    PATH: '/usr/bin',
    ROCR_VISIBLE_DEVICES: '0',
    HYGON_VISIBLE_DEVICES: '0',
    HIP_VISIBLE_DEVICES: '0',
    CUDA_VISIBLE_DEVICES: '0',
    OPENAI_API_KEY: 'sk-should-be-scrubbed',
  });
  assert.equal(env.HIP_VISIBLE_DEVICES, '5');
  assert.equal(env.CUDA_VISIBLE_DEVICES, '5');
  assert.equal(env.METAINFER_ALLOCATED_GPUS, '5');
  assert.equal(Object.prototype.hasOwnProperty.call(env, 'ROCR_VISIBLE_DEVICES'), false,
    'ROCR_VISIBLE_DEVICES must remain unset so ROCm/DTK does not double-filter non-zero GPU ordinals');
  assert.equal(Object.prototype.hasOwnProperty.call(env, 'HYGON_VISIBLE_DEVICES'), false);
  assert.equal(env.OPENAI_API_KEY, undefined);

  // End-to-end runner check with inherited process.env.ROCR_VISIBLE_DEVICES='0'
  const { store, kernel, projectId } = await makeEnv(t, {
    executionMode: 'local',
    resourcePools: { gpu: 6 },
    devicePolicy: { allowedPhysicalDevices: [5] },
  });
  const runner = createGpuJobRunner({ store, kernel });
  const prevRocr = process.env.ROCR_VISIBLE_DEVICES;
  process.env.ROCR_VISIBLE_DEVICES = '0';
  try {
    const res = await runner.runGpuJob(
      projectId,
      'n-0001',
      { command: 'printf "HIP=%s CUDA=%s ROCR=%s" "${HIP_VISIBLE_DEVICES:-}" "${CUDA_VISIBLE_DEVICES:-}" "${ROCR_VISIBLE_DEVICES-<unset>}"', gpu: 1 },
      { agent: { session: { id: 'sess-1' } } },
    );
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.stdoutTail.trim(), 'HIP=5 CUDA=5 ROCR=<unset>');
  } finally {
    if (prevRocr === undefined) delete process.env.ROCR_VISIBLE_DEVICES;
    else process.env.ROCR_VISIBLE_DEVICES = prevRocr;
  }
});

test('14. devicePolicy + on_demand: 0-GPU lab-device-worker allows only gpu_job_run, executes inside kernel cgroup scope, and quarantines on unconfirmed scope close', async (t) => {
  const { store, kernel, projectId, nodeWtDir } = await makeEnv(t, {
    executionMode: 'local',
    gpuMode: 'on_demand',
    resourcePools: { gpu: 1 },
    devicePolicy: { allowedPhysicalDevices: [5], physicalDevices: [5] },
  });
  const fakeInventory = {
    5: { index: 5, kind: 'dcu', file: '/dev/dri/renderD133', rdev: 226 * 256 + 133, hygon: true, kfd: true, bdf: '0000:b5:00.0' },
  };
  const deviceLedger = createDeviceLedger({
    inspect: (idx) => fakeInventory[idx] ?? null,
    available: () => {},
    readOwners: () => physicalOwners(store, null),
  });

  // 14a. 0-GPU thinking worker with devicePolicy + on_demand opens ONLY metainfer_device_exec + metainfer_lab(action=gpu_job_run)
  const localBroker = createLocalPoolBroker({
    limits: () => ({ maxRunningNodes: 2, resourcePools: { gpu: 1 } }),
    deviceLedger,
  });
  const parentLeaseRes = await localBroker.acquire({
    requestId: 'req-parent-od',
    projectId,
    nodeId: 'n-0001',
    resources: { gpu: 0 },
    amount: 0,
    devicePolicy: { allowedPhysicalDevices: [5], physicalDevices: [5] },
    walltimeMs: 60_000,
  });
  assert.equal(parentLeaseRes.status, 'granted');
  assert.deepEqual(parentLeaseRes.lease.physicalDevices, []);

  // Persist parent lease so deviceWorker & gpuJobRunner both see the 0-GPU devicePolicy thinking worker
  const parent = structuredClone(store.getNode(projectId, 'n-0001'));
  parent.lease = parentLeaseRes.lease;
  parent.requestedGpu = 1;
  parent.needs = { gpu: 0 };
  parent.deadlineAt = Date.now() + 60_000;
  await kernel.executor.commit(projectId, {
    actor: { kind: 'system', id: 'test' },
    mutations: [{ op: 'node.put', nodeId: 'n-0001', node: parent, eventType: 'node/updated' }],
  });

  let createdHook = null;
  let guardFn = null;
  let restrictArg = null;
  let registeredTool = null;
  const mockAgent = {
    id: 'sess-1',
    session: { header: { meta: { agentPreset: DEVICE_PRESET } } },
    ctx: {
      tools: {
        restrict(mask) { restrictArg = mask; },
        guard(fn) { guardFn = fn; },
        register(toolDef) { registeredTool = toolDef; },
        schemas() { return [registeredTool, { name: 'metainfer_lab' }, { name: 'structured_output' }]; },
      },
      effect(fn) { fn(); },
    },
  };
  const deviceWorker = createDeviceWorker({
    ctx: { on(_evt, fn) { createdHook = fn; return () => {}; } },
    ledger: deviceLedger,
    readOwner: (sid) => (sid === 'sess-1' ? { project: store.getProject(projectId), node: store.getNode(projectId, 'n-0001') } : null),
    git: { verifyWorktree: async () => nodeWtDir },
  });
  t.after(() => deviceWorker.dispose());
  await createdHook({ agent: mockAgent });
  assert.deepEqual(restrictArg, { allow: ['metainfer_lab'] });
  assert.equal(guardFn({ agent: mockAgent, name: 'metainfer_device_exec' }), undefined);
  assert.equal(guardFn({ agent: mockAgent, name: 'metainfer_lab', args: { action: 'gpu_job_run' } }), undefined);
  assert.ok(guardFn({ agent: mockAgent, name: 'metainfer_lab', args: { action: 'delete_project' } }), 'non-gpu_job_run actions must be blocked');
  assert.ok(guardFn({ agent: mockAgent, name: 'bash' }), 'raw host bash must remain blocked');

  // 14b. gpu_job_run spawns inside systemd-run --scope cgroup with DevicePolicy=closed + renderD133 (and NO HIP/ROCR visible vars inside cgroup)
  const launchedArgvs = [];
  const closedScopes = [];
  let scopeCloseReturn = true;
  const runner = createGpuJobRunner({
    store,
    kernel,
    deviceLedger,
    requireExplicitOnDemand: true,
    launchSubprocessFn: ({ argv }) => {
      launchedArgvs.push(argv);
      return {
        done: Promise.resolve({
          childPid: null,
          exitCode: 0,
          stdout: 'DCU5_OK',
          stderr: '',
          timedOut: false,
          aborted: false,
          leaseLost: false,
          killTriggeredAt: 0,
        }),
      };
    },
    closeScopeFn: async (scope) => {
      closedScopes.push(scope);
      return scopeCloseReturn;
    },
  });

  // Wrong GPU count against pinned single card [5] is rejected upfront
  await assert.rejects(
    () => runner.runGpuJob(projectId, 'n-0001', { command: 'echo bad', gpu: 2 }, { agent: { session: { id: 'sess-1' } } }),
    (err) => err.code === 'device_policy_invalid' || err.code === 'gpu_pool_insufficient',
  );

  const okRes = await runner.runGpuJob(
    projectId,
    'n-0001',
    { command: 'bash bench.sh', gpu: 1, label: 'card5-cgroup' },
    { agent: { session: { id: 'sess-1' } } },
  );
  assert.equal(okRes.ok, true, JSON.stringify(okRes));
  assert.equal(okRes.isolation, 'cgroup');
  assert.deepEqual(okRes.allocatedDevices, ['5']);
  assert.equal(launchedArgvs.length, 1);
  const argv = launchedArgvs[0];
  assert.match(argv[0], /(?:^|\/)systemd-run$/);
  assert.ok(argv.includes('--scope'));
  assert.ok(argv.includes('--property=DevicePolicy=closed'));
  assert.ok(argv.includes('--property=DeviceAllow=/dev/kfd rw'));
  assert.ok(argv.includes('--property=DeviceAllow=/dev/dri/renderD133 rw'));
  assert.ok(!argv.some((a) => /^HIP_VISIBLE_DEVICES=|^ROCR_VISIBLE_DEVICES=/.test(a)),
    'cgroup command must NOT inject HIP/ROCR_VISIBLE_DEVICES when physical devices are bound');
  assert.equal(closedScopes.length, 1);
  const gpuNode1 = store.getNode(projectId, okRes.nodeId);
  assert.equal(gpuNode1.gpuJob.isolation, 'cgroup');
  assert.equal(gpuNode1.gpuJob.systemdScope, closedScopes[0]);
  assert.equal(gpuNode1.termination?.verifiedClean, true);
  assert.deepEqual(deviceLedger.heldDeviceIndices(), [], 'deviceLedger must release card 5 after clean scope close');

  // 14c. If cgroup scope fails to close, device 5 is quarantined and deviceLedger retains reservation
  scopeCloseReturn = false;
  const survived = await runner.runGpuJob(
    projectId,
    'n-0001',
    { command: 'bash bench.sh', gpu: 1, label: 'card5-scope-stuck' },
    { agent: { session: { id: 'sess-1' } } },
  );
  assert.equal(survived.ok, false);
  assert.equal(survived.status, 'kill_failed');
  assert.equal(survived.killSurvived, true);
  assert.ok(runner.quarantinedDevices()['5'], 'card 5 must be quarantined when scope does not close');
  assert.deepEqual(deviceLedger.heldDeviceIndices(), [5], 'deviceLedger must retain card 5 when scope close fails');
  const stuckNode = store.getNode(projectId, survived.nodeId);
  assert.equal(stuckNode.termination?.verifiedClean, false);

  // 14d. Cold restart reconciliation refuses to mark a cgroup gpu_job clean while its scope is still active
  const runningCgroupNode = {
    id: 'gpu-0099',
    kind: 'gpu_job',
    status: 'running',
    resourcesHeld: { gpu: 1 },
    lease: { broker: 'local-pool', resources: { gpu: 1 }, physicalDevices: [5] },
    gpuJob: { jobId: 'gpujob-c99', isolation: 'cgroup', systemdScope: 'metainfer-gpujob-c99.scope', allocatedDevices: ['5'] },
    timestamps: { createdAt: 1, startedAt: 1 },
  };
  const stillActive = await reconcileGpuJobNode(runningCgroupNode, Date.now(), {
    verifyExited: async () => ({ verifiedExited: true, reason: 'process_dead' }),
    verifyScopeInactive: async () => ({ inactive: false, reason: 'scope_active' }),
  });
  assert.equal(stillActive.termination?.verifiedClean, false);
  assert.equal(stillActive.resourcesHeld?.gpu, 1);
  const cleanlyDead = await reconcileGpuJobNode(runningCgroupNode, Date.now(), {
    verifyExited: async () => ({ verifiedExited: true, reason: 'process_dead' }),
    verifyScopeInactive: async () => ({ inactive: true, reason: 'scope_inactive' }),
  });
  assert.equal(cleanlyDead.termination?.verifiedClean, true);
  assert.equal(cleanlyDead.resourcesHeld, undefined);
});

test('15. opensandbox + on_demand: 0-GPU sandbox worker enables gpu_job_run, executes ephemeral GPU container, syncs artifacts back, and fails closed on unconfirmed release', async (t) => {
  const { store, kernel, projectId, nodeWtDir } = await makeEnv(t, {
    executionMode: 'opensandbox',
    gpuMode: 'on_demand',
    resourcePools: { gpu: 2 },
    execution: {
      defaultProfile: 'sb',
      profiles: { sb: { driver: 'dsh', sandboxProfile: 'pclab27' } },
    },
  });

  // Setup running 0-GPU parent OpenSandbox node
  const parent = structuredClone(store.getNode(projectId, 'n-0001'));
  parent.currentAttempt = 1;
  parent.sessionId = 'sb-sess-1';
  parent.requestedGpu = 1;
  parent.needs = { gpu: 0 };
  parent.execution = { driver: 'dsh', sandboxProfile: 'pclab27' };
  parent.git = { worktreePath: nodeWtDir, branch: 'exp/n-0001' };
  parent.deadlineAt = Date.now() + 120_000;
  parent.sandbox = {
    backend: 'opensandbox',
    bindingId: 'bind-parent-0gpu',
    profile: 'pclab27',
    attempt: 1,
    sessionId: 'sb-sess-1',
    state: 'ready',
    verifiedClean: false,
    gpuCount: 0,
    expiresAt: Date.now() + 300_000,
    localLeaseDeadline: Date.now() + 300_000,
    operations: {},
  };
  await kernel.executor.commit(projectId, {
    actor: { kind: 'system', id: 'test' },
    mutations: [{ op: 'node.put', nodeId: 'n-0001', node: parent, eventType: 'node/updated' }],
  });

  // 15a. Sandbox worker policy exposes metainfer_lab(action=gpu_job_run) ONLY when on_demand && gpuCount === 0
  let sbCreated = null;
  let sbGuard = null;
  let sbRestrict = null;
  const sbAgent = {
    id: 'sb-sess-1',
    session: { header: { agentPreset: SANDBOX_PRESET } },
    ctx: {
      tools: {
        restrict(mask) { sbRestrict = mask; },
        guard(fn) { sbGuard = fn; },
        schemas() { return [{ name: SANDBOX_TOOL }, { name: 'metainfer_lab' }, { name: 'run_code' }, { name: 'structured_output' }]; },
      },
    },
  };
  const sbPolicy = createSandboxWorkerPolicy({
    ctx: { on(_e, fn) { sbCreated = fn; return () => {}; }, tools: { register() { return () => {}; } } },
    backend: { async execute() { return { exitCode: 0, success: true }; } },
    readOwner: (sid) => (sid === 'sb-sess-1' ? { project: structuredClone(store.getProject(projectId)), node: structuredClone(store.getNode(projectId, 'n-0001')) } : null),
    commitBinding: async ({ binding }) => {
      const cur = structuredClone(store.getNode(projectId, 'n-0001'));
      cur.sandbox = structuredClone(binding);
      await kernel.executor.commit(projectId, {
        actor: { kind: 'system', id: 'sandbox-backend' },
        mutations: [{ op: 'node.put', nodeId: 'n-0001', node: cur, eventType: 'node/sandbox_policy_installed' }],
      });
    },
  });
  t.after(() => sbPolicy.dispose());
  await sbCreated({ agent: sbAgent });
  assert.deepEqual(sbRestrict, { allow: [SANDBOX_TOOL, 'metainfer_lab'] });
  assert.equal(sbGuard({ agent: sbAgent, name: 'metainfer_lab', args: { action: 'gpu_job_run' } }), undefined);
  assert.ok(sbGuard({ agent: sbAgent, name: 'metainfer_lab', args: { action: 'start_node' } }), 'must block non-gpu_job_run lab actions');

  // 15b. Full ephemeral OpenSandbox GPU job execution + selective artifact sync back + verified release
  const parentFiles = new Map([
    ['bench.py', { path: 'bench.py', size: 12, sha256: 'a'.repeat(64), contentBase64: Buffer.from('print("ok")\n').toString('base64') }],
  ]);
  const calls = { prepare: [], exec: [], writeFiles: [], release: [] };
  let releaseMode = 'clean';
  let prepareMode = 'ready';

  const commitSandboxOnNode = async (pid, nid, binding) => {
    const cur = structuredClone(store.getNode(pid, nid));
    cur.sandbox = structuredClone(binding);
    await kernel.executor.commit(pid, {
      actor: { kind: 'system', id: 'sandbox-backend' },
      mutations: [{ op: 'node.put', nodeId: nid, node: cur, eventType: 'node/sandbox_updated' }],
    });
  };

  const fakeSandboxBackend = {
    async collectManifest(_p, targetNode) {
      if (targetNode.id === 'n-0001') {
        return { files: [...parentFiles.values()], totalBytes: 12, truncated: false };
      }
      return {
        files: [
          ...parentFiles.values(),
          { path: 'metrics.json', size: 18, sha256: 'b'.repeat(64), contentBase64: Buffer.from('{"bw":1033.5}\n').toString('base64') },
        ],
        totalBytes: 30,
        truncated: false,
      };
    },
    async writeFiles(_p, targetNode, files) {
      calls.writeFiles.push({ nodeId: targetNode.id, paths: files.map((f) => f.path) });
      for (const f of files) parentFiles.set(f.path, f);
      return { written: files.length };
    },
    async prepareEphemeral(p, targetNode, opts) {
      calls.prepare.push({ nodeId: targetNode.id, gpuCount: opts.gpuCount, staged: opts.files.map((f) => f.path) });
      opts.beforeAcquire?.();
      if (prepareMode === 'queued') {
        const releasedBinding = {
          backend: 'opensandbox',
          bindingId: `eph-${targetNode.id}`,
          profile: 'pclab27',
          attempt: 1,
          sessionId: targetNode.sessionId,
          state: 'released',
          verifiedClean: true,
          gpuCount: opts.gpuCount,
          renders: [],
          operations: {},
        };
        await commitSandboxOnNode(p.id, targetNode.id, releasedBinding);
        return { status: 'queued', binding: releasedBinding };
      }
      const binding = {
        backend: 'opensandbox',
        bindingId: `eph-${targetNode.id}`,
        profile: 'pclab27',
        attempt: 1,
        sessionId: targetNode.sessionId,
        state: 'ready',
        verifiedClean: false,
        gpuCount: opts.gpuCount,
        renders: ['/dev/dri/renderD133'],
        expiresAt: Date.now() + 200_000,
        localLeaseDeadline: Date.now() + 200_000,
        operations: {},
      };
      await commitSandboxOnNode(p.id, targetNode.id, binding);
      return { status: 'ready', binding };
    },
    async execute(_p, targetNode, args) {
      calls.exec.push({ nodeId: targetNode.id, command: args.command });
      return { exitCode: 0, success: true, truncated: false, stdout: 'BW=1033.5', stderr: '', durationMs: 42 };
    },
    async release(p, targetNode) {
      calls.release.push(targetNode.id);
      if (releaseMode === 'unconfirmed') {
        return { binding: targetNode.sandbox, verifiedClean: false };
      }
      const next = { ...targetNode.sandbox, state: 'released', verifiedClean: true, cancelRequested: false };
      await commitSandboxOnNode(p.id, targetNode.id, next);
      return { binding: next, verifiedClean: true };
    },
  };

  const runner = createGpuJobRunner({
    store,
    kernel,
    sandboxBackend: fakeSandboxBackend,
    requireExplicitOnDemand: true,
  });

  const res = await runner.runGpuJob(
    projectId,
    'n-0001',
    { command: 'python3 bench.py', gpu: 1, cwd: 'sub', label: 'sb-bench' },
    { agent: { session: { id: 'sb-sess-1' } } },
  );
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.isolation, 'opensandbox');
  assert.deepEqual(res.allocatedDevices, ['5']);
  assert.equal(res.stdoutTail.trim(), 'BW=1033.5');
  assert.equal(calls.exec[0].command, "cd 'sub' && python3 bench.py");
  assert.deepEqual(calls.writeFiles, [{ nodeId: 'n-0001', paths: ['metrics.json'] }], 'only newly modified/created artifacts sync back');
  assert.equal(calls.release.length, 1);
  assert.ok(parentFiles.has('metrics.json'));
  const child1 = store.getNode(projectId, res.nodeId);
  assert.equal(child1.gpuJob.broker, 'opensandbox');
  assert.equal(child1.gpuJob.isolation, 'opensandbox');
  assert.equal(child1.termination?.verifiedClean, true);
  assert.equal(child1.resourcesHeld, undefined);

  // 15c. NO_CAPACITY returns gpu_busy and settles child cleanly (no leaked release)
  prepareMode = 'queued';
  await assert.rejects(
    () => runner.runGpuJob(projectId, 'n-0001', { command: 'python3 bench.py', gpu: 1 }, { agent: { session: { id: 'sb-sess-1' } } }),
    (err) => err.code === 'gpu_busy',
  );
  assert.equal(calls.release.length, 1, 'already-verified NO_CAPACITY binding does not double-release');

  // 15d. Unconfirmed OpenSandbox GPU container release fails closed & holds resources
  prepareMode = 'ready';
  releaseMode = 'unconfirmed';
  const unconf = await runner.runGpuJob(
    projectId,
    'n-0001',
    { command: 'python3 bench.py', gpu: 1, label: 'sb-unconfirmed' },
    { agent: { session: { id: 'sb-sess-1' } } },
  );
  assert.equal(unconf.ok, false);
  assert.equal(unconf.status, 'release_unconfirmed');
  assert.equal(unconf.releaseUnconfirmed, true);
  const childUnconf = store.getNode(projectId, unconf.nodeId);
  assert.equal(childUnconf.termination?.verifiedClean, false);
  assert.equal(childUnconf.error?.code, 'sandbox_release_unconfirmed');
  assert.equal(childUnconf.resourcesHeld?.gpu, 1);

  // 15e. Cold restart reconciliation for OpenSandbox gpu_job fails closed if binding is not verifiedClean
  const reconciledSb = await reconcileGpuJobNode({
    id: 'gpu-0088',
    kind: 'gpu_job',
    status: 'running',
    resourcesHeld: { gpu: 1 },
    lease: { broker: 'opensandbox', resources: { gpu: 1 }, physicalDevices: [5] },
    gpuJob: { jobId: 'gpujob-sb88', broker: 'opensandbox', isolation: 'opensandbox', allocatedDevices: ['5'] },
    sandbox: { backend: 'opensandbox', bindingId: 'eph-88', state: 'ready', verifiedClean: false, operations: { op1: { state: 'intent' } } },
    timestamps: { createdAt: 1, startedAt: 1 },
  }, Date.now());
  assert.equal(reconciledSb.status, 'failed');
  assert.equal(reconciledSb.termination?.verifiedClean, false);
  assert.equal(reconciledSb.error?.code, 'restart_sandbox_release_unconfirmed');
  assert.equal(reconciledSb.sandbox.operations.op1.state, 'unknown');
});

test('16. externalOccupied ignores legacy OpenSandbox pre-acquire gates & unleased non-running nodes while still blocking real physical conflicts', async (t) => {
  const { store, kernel, projectId, dir } = await makeEnv(t, {
    executionMode: 'local',
    gpuMode: 'on_demand',
    resourcePools: { gpu: 1 },
    devicePolicy: { allowedPhysicalDevices: [4], physicalDevices: [4] },
  });
  const now = Date.now();
  // Legacy OpenSandbox project WITHOUT config.executionMode, with stale pre-acquire sandboxGate + verifiedClean:false (exact prj-9192ba25 / prj-4a771ac1 shape)
  await store.saveProject({
    id: 'p-legacy-osb',
    name: 'Legacy OSB Probe',
    brief: 'legacy sandbox probe',
    repo: { path: dir, baseBranch: 'main', baseCommit: 'abc', worktreeRoot: dir },
    mode: 'manual',
    config: { resourcePools: { gpu: 6 }, maxRunningNodes: 1 },
    counters: { nextNodeSeq: 3, nodes: 2, cycles: 0, eventSeq: 0 },
    revision: 1,
    createdAt: now,
    updatedAt: now,
  });
  await store.saveNode('p-legacy-osb', {
    id: 'n-0001',
    projectId: 'p-legacy-osb',
    title: 'Planned preflight blocked',
    status: 'planned',
    execution: { profile: 'pclab27', driver: 'dsh', sandboxProfile: 'pclab27' },
    needs: { gpu: 1 },
    sandboxGate: { profile: 'pclab27', code: 'PREFLIGHT_BLOCKED', blockers: ['ssh'], at: now, retryable: false },
    termination: { kind: 'restart', verifiedClean: false, reconciledAfterRestart: true },
    timestamps: { createdAt: now },
  });
  await store.saveNode('p-legacy-osb', {
    id: 'n-0002',
    projectId: 'p-legacy-osb',
    title: 'Failed before acquire',
    status: 'failed',
    execution: { profile: 'pclab27', driver: 'dsh', sandboxProfile: 'pclab27' },
    needs: { gpu: 6 },
    sandboxGate: { profile: 'pclab27', code: 'sandbox_restart_held', blockers: ['restart'], at: now, retryable: false },
    termination: { kind: 'restart', verifiedClean: false, reconciledAfterRestart: true },
    timestamps: { createdAt: now },
  });
  // Unrelated running unpinned local project holding 1 GPU must not starve pinned physical card [4]
  await store.saveProject({
    id: 'p-other-unpinned',
    name: 'Other Unpinned Local',
    brief: 'unpinned',
    repo: { path: dir, baseBranch: 'main', baseCommit: 'abc', worktreeRoot: dir },
    mode: 'manual',
    config: { executionMode: 'local', gpuMode: 'node_lifetime', resourcePools: { gpu: 1 }, maxRunningNodes: 1 },
    counters: { nextNodeSeq: 2, nodes: 1, cycles: 0, eventSeq: 0 },
    revision: 1,
    createdAt: now,
    updatedAt: now,
  });
  await store.saveNode('p-other-unpinned', {
    id: 'n-0001',
    projectId: 'p-other-unpinned',
    title: 'Unpinned local worker',
    status: 'running',
    needs: { gpu: 1 },
    resourcesHeld: { gpu: 1 },
    lease: { broker: 'local-pool', leaseId: 'loc-unp-1', resources: { gpu: 1 } },
    timestamps: { createdAt: now, startedAt: now },
  });

  const fakeInv = {
    4: { index: 4, kind: 'dcu', file: '/dev/dri/renderD132', rdev: 226 * 256 + 132, hygon: true, kfd: true, bdf: '0000:a4:00.0' },
  };
  const deviceLedger = createDeviceLedger({
    inspect: (idx) => fakeInv[idx] ?? null,
    available: () => {},
    readOwners: () => physicalOwners(store, null),
  });
  const runner = createGpuJobRunner({
    store,
    kernel,
    deviceLedger,
    requireExplicitOnDemand: true,
    launchSubprocessFn: () => ({
      done: Promise.resolve({
        childPid: null, exitCode: 0, stdout: 'CARD4_OK', stderr: '',
        timedOut: false, aborted: false, leaseLost: false, killTriggeredAt: 0,
      }),
    }),
    closeScopeFn: async () => true,
  });

  // Card 4 must succeed immediately without being blocked by legacy OpenSandbox gates or unpinned local count
  const ok = await runner.runGpuJob(
    projectId,
    'n-0001',
    { command: 'echo ok', gpu: 1, queueWaitMs: 200 },
    { agent: { session: { id: 'sess-1' } } },
  );
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.deepEqual(ok.allocatedDevices, ['4']);

  // Real physical conflict: an unclean OpenSandbox container holding renderD132 (card 4) MUST still block card 4!
  await store.saveNode('p-legacy-osb', {
    id: 'n-0003',
    projectId: 'p-legacy-osb',
    title: 'Live OSB holding renderD132',
    status: 'running',
    execution: { profile: 'pclab27', driver: 'dsh', sandboxProfile: 'pclab27' },
    needs: { gpu: 1 },
    sandbox: { backend: 'opensandbox', bindingId: 'b-card4', profile: 'pclab27', state: 'ready', verifiedClean: false, gpuCount: 1, renders: ['/dev/dri/renderD132'], operations: {} },
    timestamps: { createdAt: now, startedAt: now },
  });
  await assert.rejects(
    () => runner.runGpuJob(
      projectId,
      'n-0001',
      { command: 'echo blocked', gpu: 1, queueWaitMs: 120 },
      { agent: { session: { id: 'sess-1' } } },
    ),
    (err) => err?.code === 'gpu_busy',
  );
});

test('17. Parallel on_demand GPU queue sharing, actionable gpu_busy diagnostics, and instant signal abort', async (t) => {
  const { store, kernel, projectId, dir } = await makeEnv(t, {
    executionMode: 'local',
    gpuMode: 'on_demand',
    resourcePools: { gpu: 1 },
    maxRunningNodes: 3,
    devicePolicy: { physicalDevices: [4], allowedPhysicalDevices: [4] },
  });
  const wt2 = path.join(dir, 'wt-2');
  const wt3 = path.join(dir, 'wt-3');
  await mkdir(wt2, { recursive: true });
  await mkdir(wt3, { recursive: true });
  const now = Date.now();
  const baseN1 = store.getNode(projectId, 'n-0001');
  await store.saveNode(projectId, {
    ...baseN1,
    deadlineAt: now + 600_000,
    needs: { gpu: 0 },
    requestedGpu: 1,
    sessionId: 's-1',
  });
  for (const [nid, sid, wt] of [['n-0002', 's-2', wt2], ['n-0003', 's-3', wt3]]) {
    await store.saveNode(projectId, {
      id: nid,
      projectId,
      title: `Worker ${nid}`,
      status: 'running',
      currentAttempt: 1,
      sessionId: sid,
      needs: { gpu: 0 },
      requestedGpu: 1,
      execution: { profile: 'dsh', driver: 'dsh' },
      git: { worktreePath: wt, baseCommit: 'a'.repeat(40), headCommit: 'a'.repeat(40) },
      deadlineAt: now + 600_000,
      timestamps: { createdAt: now, startedAt: now },
    });
  }
  const fakeInv = {
    4: { index: 4, kind: 'dcu', file: '/dev/dri/renderD132', rdev: 226 * 256 + 132, hygon: true, kfd: true, bdf: '0000:a4:00.0' },
  };
  const deviceLedger = createDeviceLedger({
    inspect: (idx) => fakeInv[idx] ?? null,
    available: () => {},
    readOwners: () => physicalOwners(store, null),
  });
  let releaseFirst;
  let firstStarted;
  const firstStartedP = new Promise((r) => { firstStarted = r; });
  const firstDoneP = new Promise((r) => { releaseFirst = r; });
  let launchCount = 0;
  const runner = createGpuJobRunner({
    store,
    kernel,
    deviceLedger,
    requireExplicitOnDemand: true,
    launchSubprocessFn: () => {
      launchCount += 1;
      if (launchCount === 1) {
        firstStarted();
        return {
          done: firstDoneP.then(() => ({
            childPid: null, exitCode: 0, stdout: 'JOB1', stderr: '',
            timedOut: false, aborted: false, leaseLost: false, killTriggeredAt: 0,
          })),
        };
      }
      return {
        done: Promise.resolve({
          childPid: null, exitCode: 0, stdout: 'JOB2', stderr: '',
          timedOut: false, aborted: false, leaseLost: false, killTriggeredAt: 0,
        }),
      };
    },
    closeScopeFn: async () => true,
  });

  const job1P = runner.runGpuJob(projectId, 'n-0001', { command: 'echo 1', gpu: 1 }, { agent: { session: { id: 's-1' } } });
  await firstStartedP;

  // Immediate fail (queueWaitMs=0) MUST include actionable diagnostic reason
  await assert.rejects(
    () => runner.runGpuJob(projectId, 'n-0002', { command: 'echo fast', gpu: 1, queueWaitMs: 0 }, { agent: { session: { id: 's-2' } } }),
    (err) => err?.code === 'gpu_busy' && /project GPU pool busy|device\(s\) \[4\] busy/.test(err.message),
  );

  // Worker 3 waits with an AbortController signal; aborting MUST wake immediately (<300ms) instead of waiting 10m
  const ac = new AbortController();
  const abortStart = Date.now();
  const job3P = runner.runGpuJob(projectId, 'n-0003', { command: 'echo 3', gpu: 1 }, { agent: { session: { id: 's-3' } }, signal: ac.signal });
  setTimeout(() => ac.abort(), 40);
  await assert.rejects(() => job3P, (err) => err?.code === 'gpu_job_aborted');
  assert.ok(Date.now() - abortStart < 1500, 'aborting exec.signal while queued must cancel waiter immediately');

  // Worker 2 queues behind Worker 1 on the same single physical card 4 and succeeds once Worker 1 finishes
  const job2P = runner.runGpuJob(projectId, 'n-0002', { command: 'echo 2', gpu: 1, queueWaitMs: 5_000 }, { agent: { session: { id: 's-2' } } });
  setTimeout(() => releaseFirst(), 60);
  const [res1, res2] = await Promise.all([job1P, job2P]);
  assert.equal(res1.ok, true);
  assert.equal(res2.ok, true);
  assert.deepEqual(res1.allocatedDevices, ['4']);
  assert.deepEqual(res2.allocatedDevices, ['4']);
});

test('18. Planning prompts expose on_demand parallelism and activeSkillSection ignores ENOENT', () => {
  const prevEnv = process.env.MIRL_ACTIVE_SKILLS_FILE;
  process.env.MIRL_ACTIVE_SKILLS_FILE = path.join(tmpdir(), `missing-skills-${Date.now()}.json`);
  try {
    const project = {
      id: 'p-od-plan',
      name: 'OD Plan',
      config: {
        executionMode: 'local',
        gpuMode: 'on_demand',
        resourcePools: { gpu: 1 },
        maxRunningNodes: 4,
      },
    };
    const nodes = [
      { id: 'n-0001', status: 'running', kind: 'experiment', needs: { gpu: 0 }, requestedGpu: 1 },
      { id: 'gpu-0001', status: 'running', kind: 'gpu_job', parentId: 'n-0001', needs: { gpu: 1 }, resourcesHeld: { gpu: 1 } },
    ];
    const facts = resourceFacts(project, nodes, null);
    assert.equal(facts.gpuMode, 'on_demand');
    assert.equal(facts.maxRunningNodes, 4);
    assert.equal(facts.runningCount, 1);
    assert.equal(facts.freeSlots, 3);
    assert.equal(facts.free.gpu, 0);

    const lead = leadPromptParts(project, { branchCount: 1, activeBranchCount: 1, groupedTeams: [], escalations: [] }, [], [], { resources: facts }).text;
    assert.match(lead, /GPU mode: on_demand/);
    assert.match(lead, /free worker slots \(3\)/);
    assert.match(lead, /propose multiple parallel branches/i);

    const faultsBefore = faultSnapshot(128).recent.filter((f) => f.operation === 'experts/planning.activeSkillSection:71').length;
    const adv = advisorPrompt(project, { resources: facts }, null);
    assert.match(adv, /Size the proposal count to idle WORKER slots/);
    assert.match(adv, /GPU mode: on_demand/);

    const sched = schedulerPrompt(project, { resources: facts, planned: [] });
    assert.match(sched, /on_demand GPU mode: experiment nodes launch with gpu=0/);

    const faultsAfter = faultSnapshot(128).recent.filter((f) => f.operation === 'experts/planning.activeSkillSection:71').length;
    assert.equal(faultsAfter, faultsBefore, 'missing optional active-skills.json (ENOENT) must not record a fault');
  } finally {
    if (prevEnv === undefined) delete process.env.MIRL_ACTIVE_SKILLS_FILE;
    else process.env.MIRL_ACTIVE_SKILLS_FILE = prevEnv;
  }
});

test('19. P1-4 & P2-4: multi-GPU head-of-line reservation prevents starvation, isolates disjoint pools & node-budget waits, and closes async/abort/external races', async (t) => {
  // 19a. Starvation prevention on a 2-GPU pool [0, 1]:
  //      Job A holds GPU 0; Job B queues for 2 GPUs; interleaved 1-GPU Job C MUST NOT cut ahead
  //      and steal GPU 1; when Job A releases GPU 0, Job B acquires ['0','1'] FIRST before Job C!
  const nodesByProj = new Map();
  const projectsById = new Map();
  const mockStore = {
    getProject: (pid) => projectsById.get(pid) ?? null,
    listProjects: () => [...projectsById.values()],
    listNodes: (pid) => nodesByProj.get(pid) ?? [],
    getNode: (pid, nid) => (nodesByProj.get(pid) ?? []).find((n) => n.id === nid) ?? null,
  };
  const proj2 = {
    id: 'p-2gpu',
    config: { executionMode: 'local', resourcePools: { gpu: 2 }, devicePolicy: { allowedPhysicalDevices: [0, 1] } },
  };
  const projDisjoint = {
    id: 'p-disjoint',
    config: { executionMode: 'local', resourcePools: { gpu: 2 }, devicePolicy: { allowedPhysicalDevices: [6, 7] } },
  };
  const projPartial = {
    id: 'p-partial',
    config: { executionMode: 'local', resourcePools: { gpu: 2 }, devicePolicy: { allowedPhysicalDevices: [1, 2] } },
  };
  projectsById.set(proj2.id, proj2);
  projectsById.set(projDisjoint.id, projDisjoint);
  projectsById.set(projPartial.id, projPartial);

  const leaseMgr = createGpuJobLeaseManager({ store: mockStore });
  t.after(() => leaseMgr.abortAllWaiters(new Set()));

  const devsA = await leaseMgr.acquireLocal(proj2, 1, { projectId: proj2.id, nodeId: 'n-1', jobId: 'job-a' }, 0);
  assert.deepEqual(devsA, ['0']);

  const acquireOrder = [];
  const jobBP = leaseMgr.acquireLocal(proj2, 2, { projectId: proj2.id, nodeId: 'n-2', jobId: 'job-b' }, 5_000)
    .then((d) => { acquireOrder.push({ job: 'job-b', devs: d }); return d; });

  // Immediate 1-GPU cut-in on same project must be blocked with clear diagnostic reason
  await assert.rejects(
    () => leaseMgr.acquireLocal(proj2, 1, { projectId: proj2.id, nodeId: 'n-3', jobId: 'job-cut-0' }, 0),
    (err) => err?.code === 'gpu_busy' && /older multi-GPU waiter/.test(err.message),
  );

  // Queued 1-GPU Job C must wait behind Job B instead of stealing card 1!
  const jobCP = leaseMgr.acquireLocal(proj2, 1, { projectId: proj2.id, nodeId: 'n-3', jobId: 'job-c' }, 5_000)
    .then((d) => { acquireOrder.push({ job: 'job-c', devs: d }); return d; });

  // Disjoint project [6, 7] must NOT be blocked by Job B on [0, 1]!
  const disjointDevs = await leaseMgr.acquireLocal(projDisjoint, 1, { projectId: projDisjoint.id, nodeId: 'n-d', jobId: 'job-disjoint' }, 0);
  assert.deepEqual(disjointDevs, ['6']);
  leaseMgr.releaseBusyDevices(disjointDevs, 'job-disjoint');

  // Partial-overlap project [1, 2] must acquire non-reserved card '2' without stealing '1' from Job B!
  const partialDevs = await leaseMgr.acquireLocal(projPartial, 1, { projectId: projPartial.id, nodeId: 'n-p', jobId: 'job-partial' }, 0);
  assert.deepEqual(partialDevs, ['2']);
  leaseMgr.releaseBusyDevices(partialDevs, 'job-partial');

  // Releasing Job A's GPU 0 must promote 2-GPU Job B FIRST (never Job C)!
  leaseMgr.releaseBusyDevices(devsA, 'job-a');
  const devsB = await jobBP;
  assert.deepEqual(devsB.sort(), ['0', '1']);
  assert.equal(acquireOrder.length, 1);
  assert.equal(acquireOrder[0].job, 'job-b');

  // Releasing Job B then wakes queued 1-GPU Job C cleanly!
  leaseMgr.releaseBusyDevices(devsB, 'job-b');
  const devsC = await jobCP;
  assert.equal(devsC.length, 1);
  assert.deepEqual(acquireOrder.map((x) => x.job), ['job-b', 'job-c']);
  leaseMgr.releaseBusyDevices(devsC, 'job-c');

  // 19b. Aborting OR timing out an older multi-GPU waiter immediately unblocks a queued 1-GPU waiter behind it!
  const devsHold = await leaseMgr.acquireLocal(proj2, 1, { projectId: proj2.id, nodeId: 'n-1', jobId: 'job-hold' }, 0);
  const jobBAbortP = leaseMgr.acquireLocal(proj2, 2, { projectId: proj2.id, nodeId: 'n-2', jobId: 'job-b-abort' }, 5_000);
  const jobCAfterAbortP = leaseMgr.acquireLocal(proj2, 1, { projectId: proj2.id, nodeId: 'n-3', jobId: 'job-c-after-abort' }, 5_000);
  assert.equal(leaseMgr.abortWaiterByJobId('job-b-abort'), true);
  await assert.rejects(() => jobBAbortP, (err) => err?.code === 'gpu_job_aborted');
  const devsCAfterAbort = await jobCAfterAbortP;
  assert.equal(devsCAfterAbort.length, 1);
  leaseMgr.releaseBusyDevices(devsCAfterAbort, 'job-c-after-abort');

  const jobBTimeoutP = leaseMgr.acquireLocal(proj2, 2, { projectId: proj2.id, nodeId: 'n-2', jobId: 'job-b-to' }, 40);
  const jobCAfterTimeoutP = leaseMgr.acquireLocal(proj2, 1, { projectId: proj2.id, nodeId: 'n-3', jobId: 'job-c-after-to' }, 5_000);
  await assert.rejects(() => jobBTimeoutP, (err) => err?.code === 'gpu_busy');
  const devsCAfterTimeout = await jobCAfterTimeoutP;
  assert.equal(devsCAfterTimeout.length, 1);
  leaseMgr.releaseBusyDevices(devsCAfterTimeout, 'job-c-after-to');
  leaseMgr.releaseBusyDevices(devsHold, 'job-hold');

  // 19c. Multi-GPU waiter blocked ONLY by its own parent's requestedGpu budget on a larger pool
  //      must NOT starve unrelated sibling nodes when shared GPUs are free!
  const proj4 = {
    id: 'p-4gpu',
    config: { executionMode: 'local', resourcePools: { gpu: 4 }, devicePolicy: { allowedPhysicalDevices: [0, 1, 2, 3] } },
  };
  projectsById.set(proj4.id, proj4);
  nodesByProj.set(proj4.id, [
    { id: 'n-self', status: 'running', requestedGpu: 2 },
    { id: 'n-other', status: 'running', requestedGpu: 2 },
  ]);
  const selfOne = await leaseMgr.acquireLocal(proj4, 1, { projectId: proj4.id, nodeId: 'n-self', jobId: 'self-1' }, 0);
  const selfTwoP = leaseMgr.acquireLocal(proj4, 2, { projectId: proj4.id, nodeId: 'n-self', jobId: 'self-2' }, 5_000);
  // 3 GPUs are free; n-self is only blocked by its own requestedGpu=2 cap, so n-other MUST acquire immediately!
  const otherOne = await leaseMgr.acquireLocal(proj4, 1, { projectId: proj4.id, nodeId: 'n-other', jobId: 'other-1' }, 0);
  assert.equal(otherOne.length, 1);
  leaseMgr.releaseBusyDevices(selfOne, 'self-1');
  const selfTwo = await selfTwoP;
  assert.equal(selfTwo.length, 2);
  leaseMgr.releaseBusyDevices(otherOne, 'other-1');
  leaseMgr.releaseBusyDevices(selfTwo, 'self-2');

  // 19d. P2-4: releaseAsyncSlot wakes local queued waiter immediately, and unref'd recheck timer
  //      wakes waiter when an external store node finishes without calling releaseBusyDevices!
  leaseMgr.reserveAsyncSlot(proj2, { id: 'n-async' }, 2, 'async-1');
  const afterAsyncP = leaseMgr.acquireLocal(proj2, 1, { projectId: proj2.id, nodeId: 'n-loc', jobId: 'loc-after-async' }, 5_000);
  leaseMgr.releaseAsyncSlot('async-1');
  const devsAfterAsync = await afterAsyncP;
  assert.equal(devsAfterAsync.length, 1);
  leaseMgr.releaseBusyDevices(devsAfterAsync, 'loc-after-async');

  // External store node holds [0, 1], then finishes asynchronously without notifying leaseMgr directly
  nodesByProj.set(proj2.id, [{
    id: 'n-ext',
    status: 'running',
    resourcesHeld: { gpu: 2 },
    lease: { broker: 'local-pool', leaseId: 'ext-l1', resources: { gpu: 2 }, physicalDevices: [0, 1] },
  }]);
  const waitExternalP = leaseMgr.acquireLocal(proj2, 1, { projectId: proj2.id, nodeId: 'n-w', jobId: 'wait-ext' }, 2_000);
  setTimeout(() => { nodesByProj.set(proj2.id, []); }, 60);
  const devsExternal = await waitExternalP;
  assert.equal(devsExternal.length, 1);
  leaseMgr.releaseBusyDevices(devsExternal, 'wait-ext');
});

test('20. Audit P0-01, P0-02, P1-05, P1-09, P2-08: exception-safe timeout & recheck timer, quarantine fail-fast, durable release retry, and waiter ordering diagnostics', async (t) => {
  const uncaught = [];
  const onUncaught = (err) => { uncaught.push(err); };
  process.on('uncaughtException', onUncaught);
  t.after(() => process.off('uncaughtException', onUncaught));

  // --- P0-01: Pool shrinking before waiter timeout MUST NOT throw uncaught LabError, MUST reject cleanly & still drainWaiters() ---
  await t.test('P0-01: pool shrink before timeout rejects cleanly without uncaughtException and still drains queued waiters', async (sub) => {
    const projectsById = new Map();
    const projShrink = {
      id: 'p-shrink',
      config: { executionMode: 'local', resourcePools: { gpu: 2 }, devicePolicy: { allowedPhysicalDevices: [0, 1] } },
    };
    const projSibling = {
      id: 'p-sibling',
      config: { executionMode: 'local', resourcePools: { gpu: 2 }, devicePolicy: { allowedPhysicalDevices: [1] } },
    };
    projectsById.set(projShrink.id, projShrink);
    projectsById.set(projSibling.id, projSibling);
    const mockStore = {
      getProject: (pid) => projectsById.get(pid) ?? null,
      listProjects: () => [...projectsById.values()],
      listNodes: () => [],
      getNode: () => null,
    };
    const mgr = createGpuJobLeaseManager({ store: mockStore });
    sub.after(() => mgr.abortAllWaiters(new Set()));

    const hold0 = await mgr.acquireLocal(projShrink, 1, { projectId: projShrink.id, nodeId: 'n-h', jobId: 'hold-0' }, 0);
    // Queue 2-GPU waiter on projShrink (short timeout) -> reserves card 1
    const wShrinkP = mgr.acquireLocal(projShrink, 2, { projectId: projShrink.id, nodeId: 'n-s', jobId: 'w-shrink' }, 50);
    // Queue 1-GPU waiter on projSibling [1] -> blocked ONLY by wShrink's head-of-line reservation on card 1
    const wSiblingP = mgr.acquireLocal(projSibling, 1, { projectId: projSibling.id, nodeId: 'n-sib', jobId: 'w-sib' }, 5_000);

    // Shrink projShrink's pool to 0 BEFORE wShrink times out!
    projShrink.config.resourcePools.gpu = 0;

    await assert.rejects(
      () => wShrinkP,
      (err) => err?.code === 'gpu_busy',
      'shrunk-pool timeout must cleanly reject promise with gpu_busy instead of hanging or crashing',
    );
    const sibDevs = await wSiblingP;
    assert.deepEqual(sibDevs, ['1'], 'drainWaiters() in timeout finally MUST wake blocked sibling waiter');
    mgr.releaseBusyDevices(sibDevs, 'w-sib');
    mgr.releaseBusyDevices(hold0, 'hold-0');
    assert.equal(uncaught.length, 0, 'zero uncaughtExceptions allowed on shrunk-pool timeout');
  });

  // --- P0-02: Transient store error inside 250ms waiterRecheckTimer MUST NOT crash Host ---
  await t.test('P0-02: transient store.getProject error during waiterRecheckTimer does not crash Host and waiter recovers', async (sub) => {
    const proj = {
      id: 'p-recheck',
      config: { executionMode: 'local', resourcePools: { gpu: 1 }, devicePolicy: { allowedPhysicalDevices: [0] } },
    };
    let extNodes = [{
      id: 'n-ext',
      status: 'running',
      resourcesHeld: { gpu: 1 },
      lease: { broker: 'local-pool', leaseId: 'l-ext', resources: { gpu: 1 }, physicalDevices: [0] },
    }];
    let throwCount = 0;
    let shouldThrow = false;
    const mockStore = {
      getProject: (pid) => {
        if (shouldThrow && throwCount < 2) {
          throwCount += 1;
          throw new Error('SQLITE_BUSY: transient database lock');
        }
        return pid === proj.id ? proj : null;
      },
      listProjects: () => [proj],
      listNodes: () => extNodes,
      getNode: () => null,
    };
    const mgr = createGpuJobLeaseManager({ store: mockStore });
    sub.after(() => mgr.abortAllWaiters(new Set()));

    const waitP = mgr.acquireLocal(proj, 1, { projectId: proj.id, nodeId: 'n-1', jobId: 'job-recheck' }, 3_000);
    shouldThrow = true;
    setTimeout(() => { extNodes = []; }, 400);
    const devs = await waitP;
    assert.deepEqual(devs, ['0'], 'waiter must survive transient recheck error and acquire once store recovers');
    assert.ok(throwCount >= 1, 'recheck timer must have actually hit transient error');
    assert.equal(uncaught.length, 0, 'transient store error in recheck timer must never become uncaughtException');
    mgr.releaseBusyDevices(devs, 'job-recheck');
  });

  // --- P1-05: Quarantining a GPU fails fast impossible 2-GPU waiters and immediately wakes 1-GPU waiters on remaining healthy card ---
  await t.test('P1-05: device quarantine rejects impossible 2-GPU reservation immediately and wakes 1-GPU waiter on healthy card', async (sub) => {
    const proj = {
      id: 'p-quar',
      config: { executionMode: 'local', resourcePools: { gpu: 2 }, devicePolicy: { allowedPhysicalDevices: [0, 1] } },
    };
    const mockStore = {
      getProject: () => proj,
      listProjects: () => [proj],
      listNodes: () => [],
      getNode: () => null,
    };
    const mgr = createGpuJobLeaseManager({ store: mockStore });
    sub.after(() => mgr.abortAllWaiters(new Set()));

    const holdA = await mgr.acquireLocal(proj, 1, { projectId: proj.id, nodeId: 'n-a', jobId: 'job-a' }, 0);
    assert.deepEqual(holdA, ['0']);
    const jobBP = mgr.acquireLocal(proj, 2, { projectId: proj.id, nodeId: 'n-b', jobId: 'job-b' }, 600_000);
    const jobCP = mgr.acquireLocal(proj, 1, { projectId: proj.id, nodeId: 'n-c', jobId: 'job-c' }, 600_000);

    const startMs = Date.now();
    mgr.quarantineDevices(['0'], { jobId: 'job-a', reason: 'kill_survived' });

    await assert.rejects(
      () => jobBP,
      (err) => err?.code === 'gpu_pool_insufficient' && /quarantined/i.test(err.message),
      'quarantining card 0 must immediately reject impossible 2-GPU waiter instead of reserving for 10m',
    );
    const devsC = await jobCP;
    assert.deepEqual(devsC, ['1'], 'healthy 1-GPU waiter must wake immediately on remaining healthy card 1');
    assert.ok(Date.now() - startMs < 1_000, 'quarantine rejection + wakeup must be immediate');
    mgr.releaseBusyDevices(devsC, 'job-c');

    // Brand-new 2-GPU request while card 0 is quarantined must ALSO fail fast (never queue)
    await assert.rejects(
      () => mgr.acquireLocal(proj, 2, { projectId: proj.id, nodeId: 'n-d', jobId: 'job-d' }, 5_000),
      (err) => err?.code === 'gpu_pool_insufficient' && /quarantined/i.test(err.message),
    );
  });

  // --- P1-09: Cluster release retry verifies durable cleanup (ok:false keeps hold & retries persist ONLY without repeating cluster.release) ---
  await t.test('P1-09: cluster release retry retains hold when durable cleanup returns ok=false and retries cleanup without re-releasing cluster', async (sub) => {
    const proj = {
      id: 'p-p109',
      config: { executionMode: 'local', resourcePools: { gpu: 1 }, devicePolicy: { allowedPhysicalDevices: [0] } },
    };
    const mockStore = {
      getProject: () => proj,
      listProjects: () => [proj],
      listNodes: () => [],
      getNode: () => null,
    };
    let clusterReleaseCalls = 0;
    let persistCalls = 0;
    let releaseSecondPersist;
    const firstPersistDone = new Promise((r) => { releaseSecondPersist = r; });
    const mockCluster = {
      release: async () => {
        clusterReleaseCalls += 1;
        if (clusterReleaseCalls === 1) return { status: 'error', error: 'temporary 503' };
        return { status: 'released' };
      },
    };
    const mgr = createGpuJobLeaseManager({
      store: mockStore,
      cluster: mockCluster,
      releaseRetryBaseMs: 30,
      onUnconfirmedReleaseSettled: async () => {
        persistCalls += 1;
        if (persistCalls === 1) {
          setTimeout(() => releaseSecondPersist(), 5);
          return { ok: false, error: new Error('sqlite commit failed') };
        }
        return { ok: true };
      },
    });
    sub.after(() => mgr.abortAllWaiters(new Set()));

    const rel = await mgr.releaseClusterLease({
      clusterLease: { leaseId: 'cl-p109' },
      clusterLeaseHold: { release() {} },
      claimedBusyIds: ['0'],
      gpuCount: 1,
      jobMeta: { projectId: proj.id, nodeId: 'n-1', jobId: 'job-p109' },
      gpuNodeId: 'gpu-0001',
      scheduleRetry: true,
    });
    assert.equal(rel.confirmed, false);
    assert.equal(mgr.unconfirmedReleaseCount(), 1);

    await firstPersistDone;
    assert.equal(clusterReleaseCalls, 2, 'cluster.release succeeded on 1st retry');
    assert.equal(persistCalls, 1);
    assert.equal(mgr.unconfirmedReleaseCount(), 1, 'failed durable cleanup (ok:false) MUST keep unconfirmed hold active');
    assert.ok(Object.hasOwn(mgr.busyDevices(), '0'), 'H8: busyDevices must stay held atomically until durable gpu_job cleanup succeeds');
    assert.equal(mgr.assertProjectPoolAllows(proj, 1).ok, false, 'project pool cap must stay held while durable cleanup is pending');

    // Wait for durable-only retry to succeed and wake queued waiter!
    const waiterP = mgr.acquireLocal(proj, 1, { projectId: proj.id, nodeId: 'n-2', jobId: 'job-after-p109' }, 2_000);
    const devs = await waiterP;
    assert.deepEqual(devs, ['0']);
    assert.equal(persistCalls, 2, 'durable cleanup must have been retried independently');
    assert.equal(clusterReleaseCalls, 2, 'cluster.release MUST NOT be repeated after clusterAcked=true');
    assert.equal(mgr.unconfirmedReleaseCount(), 0);
    mgr.releaseBusyDevices(devs, 'job-after-p109');

    // H8: abortAllWaiters() called mid-flight during cluster.release or onUnconfirmedReleaseSettled MUST NOT resurrect zombie retries!
    let releaseClusterRetry;
    let h8ReleaseCalls = 0;
    let h8PersistCalls = 0;
    const h8Mgr = createGpuJobLeaseManager({
      store: mockStore,
      cluster: {
        release: async () => {
          h8ReleaseCalls += 1;
          if (h8ReleaseCalls === 1) return { status: 'error' };
          await new Promise((r) => { releaseClusterRetry = r; });
          return { status: 'error' };
        },
      },
      releaseRetryBaseMs: 20,
      onUnconfirmedReleaseSettled: async () => {
        h8PersistCalls += 1;
        return { ok: false };
      },
    });
    await h8Mgr.releaseClusterLease({
      clusterLease: { leaseId: 'cl-h8-abort' },
      clusterLeaseHold: { release() {} },
      claimedBusyIds: ['0'],
      gpuCount: 1,
      jobMeta: { projectId: proj.id, nodeId: 'n-h8', jobId: 'job-h8' },
      gpuNodeId: 'gpu-h8',
      scheduleRetry: true,
    });
    while (!releaseClusterRetry) await new Promise((r) => setTimeout(r, 5));
    // Shutdown / abortAllWaiters while 1st retry is awaiting cluster.release!
    h8Mgr.abortAllWaiters(new Set());
    releaseClusterRetry();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(h8ReleaseCalls, 2, 'H8: abortAllWaiters during in-flight retry must prevent further zombie retries');
    assert.equal(h8PersistCalls, 0, 'H8: aborted retry must not invoke onUnconfirmedReleaseSettled');
    assert.equal(h8Mgr.unconfirmedReleaseCount(), 0);

    // Direct unit check on clearGpuJobReleaseHold returning { ok: false } when commitLocked fails
    const fakeStore = {
      withProjectLock: async (_pid, fn) => fn(),
      withWritePermit: async (fn) => fn(),
      getNode: () => ({ id: 'gpu-fail', kind: 'gpu_job', lease: { leaseId: 'cl-1' }, resourcesHeld: { gpu: 1 }, gpuJob: { releaseUnconfirmed: true } }),
    };
    const failingKernel = {
      executor: {
        ensureRecoveredLocked: async () => {},
        commitLocked: async () => ({ ok: false, code: 'io_error', message: 'disk full' }),
      },
    };
    const failedRes = await clearGpuJobReleaseHold({
      store: fakeStore,
      kernel: failingKernel,
      projectId: 'p-p109',
      gpuNodeId: 'gpu-fail',
      leaseId: 'cl-1',
    });
    assert.equal(failedRes.ok, false, 'clearGpuJobReleaseHold must return { ok: false } when commit fails');

    const okKernel = {
      executor: {
        ensureRecoveredLocked: async () => {},
        commitLocked: async () => ({ ok: true }),
      },
    };
    const okRes = await clearGpuJobReleaseHold({
      store: fakeStore,
      kernel: okKernel,
      projectId: 'p-p109',
      gpuNodeId: 'gpu-fail',
      leaseId: 'cl-1',
    });
    assert.equal(okRes.ok, true);
  });

  // --- P2-08: Oldest waiter timing out MUST NOT blame a younger multi-GPU waiter queued behind it ---
  await t.test('P2-08: oldest waiter timeout diagnostic never mislabels younger multi-GPU waiter as queued ahead', async (sub) => {
    const proj = {
      id: 'p-p208',
      config: { executionMode: 'local', resourcePools: { gpu: 2 }, devicePolicy: { allowedPhysicalDevices: [0, 1] } },
    };
    const mockStore = {
      getProject: () => proj,
      listProjects: () => [proj],
      listNodes: () => [],
      getNode: () => null,
    };
    const mgr = createGpuJobLeaseManager({ store: mockStore });
    sub.after(() => mgr.abortAllWaiters(new Set()));

    const holdBoth = await mgr.acquireLocal(proj, 2, { projectId: proj.id, nodeId: 'n-h', jobId: 'hold-both' }, 0);
    // W1 (1 GPU, older) queued FIRST with 40ms timeout; W2 (2 GPU, younger) queued SECOND!
    const w1P = mgr.acquireLocal(proj, 1, { projectId: proj.id, nodeId: 'n-1', jobId: 'w-oldest' }, 40);
    const w2P = mgr.acquireLocal(proj, 2, { projectId: proj.id, nodeId: 'n-2', jobId: 'w-younger' }, 5_000);

    await assert.rejects(
      () => w1P,
      (err) => err?.code === 'gpu_busy' && !/older multi-GPU waiter/.test(err.message),
      'oldest waiter timeout must NOT claim younger waiter W2 was queued ahead of it',
    );
    mgr.releaseBusyDevices(holdBoth, 'hold-both');
    const devs2 = await w2P;
    assert.equal(devs2.length, 2);
    mgr.releaseBusyDevices(devs2, 'w-younger');
  });
});
