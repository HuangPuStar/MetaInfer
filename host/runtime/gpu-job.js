/**
 * Decoupled on-demand GPU job coordinator.
 *
 * Orchestrates `gpu-job-exec.js` (command safety + process group execution),
 * `gpu-job-lease.js` (local/cluster GPU allocation, occupancy mutex, confirmed
 * release & reclaim), and `gpu-job-node.js` (persistent `kind: 'gpu_job'` DAG
 * child node lifecycle & restart reconciliation).
 */
import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { LabError } from '../git-engine.js';
import { DEFAULT_EXECUTION_PROFILES, supportsOnDemandGpu } from '../execution.js';
import { reportFault } from '../observability/faults.js';
import { actorFromToolExecution } from '../kernel/policy.js';
import { isAutoGenerationAliveForRunningNode } from '../dispatch/project-request.js';
import { isSandboxNode } from '../gc.js';
import { deviceCommand } from '../dispatch/device-worker.js';
import {
  DEFAULT_GPU_JOB_GRACE_MS,
  buildChildEnv,
  closeSystemdScope,
  detectHardcodedGpuVisibility,
  ensureProcessGroupDead,
  launchGpuSubprocess,
  pathWithin,
  processGroupAlive,
  resolveKillWaitMs,
  scanCommandAndScripts,
  scrubJobSummary,
  scrubJobText,
  settleWaitMsFor,
} from './gpu-job-exec.js';
import { createGpuJobLeaseManager, resolveGpuOrdinal } from './gpu-job-lease.js';
import {
  clearGpuJobReleaseHold,
  createGpuJobNode,
  isGpuJobNode,
  reconcileGpuJobNode,
  recordGpuJobPid,
  settleGpuJobNode,
} from './gpu-job-node.js';
import { runSandboxGpuJob } from './gpu-job-sandbox.js';

export { detectHardcodedGpuVisibility, resolveGpuOrdinal, isGpuJobNode, reconcileGpuJobNode };

function resolveEffectiveNodeExecution(project, node) {
  if (node?.execution && typeof node.execution === 'object') {
    return node.execution;
  }
  const execCfg = project?.config?.execution;
  const defaultName = typeof execCfg?.defaultProfile === 'string' ? execCfg.defaultProfile.trim() : '';
  if (defaultName) {
    const configured = execCfg?.profiles?.[defaultName];
    if (configured && typeof configured === 'object') return configured;
    const builtin = DEFAULT_EXECUTION_PROFILES[defaultName];
    if (builtin) return builtin;
  }
  return { driver: 'dsh' };
}

function assertGpuJobParentEligible(project, node, { requireExplicitOnDemand = false } = {}) {
  const nodeId = node?.id ?? '';
  if (node.kind === 'gpu_job') {
    throw new LabError('invalid_state', `node ${nodeId} is itself a gpu_job child node and cannot spawn nested GPU jobs`, 409);
  }
  if (node.kind === 'merge') {
    throw new LabError('invalid_state', `merge node ${nodeId} does not support gpu_job_run`, 409);
  }
  const effectiveExecution = resolveEffectiveNodeExecution(project, node);
  const isOpenSandbox = project.config?.executionMode === 'opensandbox' || isSandboxNode(node);
  if (isOpenSandbox) {
    if (project.config?.gpuMode === 'node_lifetime' || Number(node.sandbox?.gpuCount ?? 0) > 0) {
      throw new LabError(
        'gpu_job_unsupported_in_sandbox',
        'gpu_job_run is disabled when the OpenSandbox node already holds GPU(s) under node_lifetime; run GPU commands via metainfer_sandbox directly or switch gpuMode to on_demand.',
        409,
      );
    }
    if (requireExplicitOnDemand && !supportsOnDemandGpu(project.config, effectiveExecution, node.kind ?? 'experiment')) {
      throw new LabError(
        'gpu_job_unsupported_in_sandbox',
        'gpu_job_run requires gpuMode=on_demand for OpenSandbox nodes; run GPU commands inside the bound sandbox or enable on-demand GPU mode.',
        409,
      );
    }
  }
  if (project.config?.workerSandboxMode === 'read-only') {
    throw new LabError('forbidden', 'gpu_job_run is disabled when project workerSandboxMode is read-only', 403);
  }
  const driver = effectiveExecution?.driver ?? 'dsh';
  if (driver !== 'dsh') {
    throw new LabError(
      'invalid_state',
      `gpu_job_run requires a DSH experiment worker (node ${nodeId} uses driver "${driver}")`,
      409,
    );
  }
  if (Number(node.needs?.machines ?? 1) > 1) {
    throw new LabError(
      'invalid_state',
      `gpu_job_run only supports single-machine on-demand nodes (node ${nodeId} requests ${node.needs.machines} machines)`,
      409,
    );
  }
  if (node.cpuOnly === true) {
    throw new LabError('invalid_state', `node ${nodeId} is marked cpuOnly and cannot run gpu_job_run`, 409);
  }
  const holdsNodeLifetimeGpu = Number(node.lease?.resources?.gpu ?? node.resourcesHeld?.gpu ?? 0) > 0
    || (Array.isArray(node.lease?.physicalDevices) && node.lease.physicalDevices.length > 0)
    || Number(node.sandbox?.gpuCount ?? 0) > 0;
  if (project.config?.gpuMode === 'node_lifetime' || holdsNodeLifetimeGpu) {
    throw new LabError(
      'invalid_state',
      project.config?.gpuMode === 'node_lifetime'
        ? 'gpu_job_run is disabled when project gpuMode is node_lifetime; use the node GPU lease directly or switch gpuMode to on_demand'
        : `node ${nodeId} already holds a node_lifetime GPU lease; run commands directly on its assigned GPU instead of gpu_job_run`,
      409,
    );
  }
  if (requireExplicitOnDemand) {
    if (!supportsOnDemandGpu(project.config, effectiveExecution, node.kind ?? 'experiment')) {
      throw new LabError(
        'invalid_state',
        `node ${nodeId} is not eligible for on_demand gpu_job_run under this project's active policy`,
        409,
      );
    }
  }
  if (node.archivedAt || node.status !== 'running') {
    throw new LabError(
      'bad_state',
      `gpu_job_run requires an active running parent node (node ${nodeId} is ${node.archivedAt ? 'archived' : node.status})`,
      409,
    );
  }
}

async function resolveVerifiedJobWorktree(project, node, { git = null, requireVerifiedWorktree = false } = {}) {
  const nodeId = node?.id ?? '';
  const rawWorktreePath = typeof node.git?.worktreePath === 'string' ? node.git.worktreePath.trim() : '';
  if (!rawWorktreePath || rawWorktreePath.includes('\0')) {
    throw new LabError(
      'bad_state',
      `node ${nodeId} has no isolated worktree directory; refusing to fall back to the main repository`,
      409,
    );
  }

  let verifiedPath = rawWorktreePath;
  const mustVerifyOwnership = Boolean(git) || requireVerifiedWorktree;
  if (mustVerifyOwnership) {
    if (typeof git?.verifyWorktree !== 'function') {
      throw new LabError(
        'bad_state',
        'worktree ownership verifier is unavailable; refusing to execute gpu_job_run in an unverified directory',
        409,
      );
    }
    const checked = await git.verifyWorktree(project, node);
    if (typeof checked !== 'string' || !checked.trim()) {
      throw new LabError('bad_state', `node ${nodeId} worktree ownership could not be verified`, 409);
    }
    verifiedPath = checked;
  }

  let worktreePath;
  try {
    worktreePath = await realpath(verifiedPath);
    const info = await stat(worktreePath);
    if (!info.isDirectory()) {
      throw new Error('not_a_directory');
    }
  } catch {
    throw new LabError('bad_state', `node ${nodeId} worktree directory is inaccessible`, 409);
  }

  let repoRealPath = null;
  if (typeof project.repo?.path === 'string' && project.repo.path.trim()) {
    try { repoRealPath = await realpath(project.repo.path); } catch { /* ignore */ }
  }
  let worktreeRootReal = null;
  if (typeof project.repo?.worktreeRoot === 'string' && project.repo.worktreeRoot.trim()) {
    try { worktreeRootReal = await realpath(project.repo.worktreeRoot); } catch { /* ignore */ }
  }
  if (mustVerifyOwnership && repoRealPath && worktreePath === repoRealPath) {
    throw new LabError(
      'forbidden',
      `node ${nodeId} worktree resolves to the project main repository; refusing to execute gpu_job_run there`,
      403,
    );
  }
  if (repoRealPath && worktreeRootReal && repoRealPath !== worktreeRootReal) {
    if (worktreePath === repoRealPath) {
      throw new LabError(
        'forbidden',
        `node ${nodeId} worktree resolves to the project main repository; refusing to execute gpu_job_run there`,
        403,
      );
    }
    if (!pathWithin(worktreeRootReal, worktreePath)) {
      throw new LabError(
        'forbidden',
        `node ${nodeId} worktree escapes project worktreeRoot`,
        403,
      );
    }
  }
  if (project.config?.workerSandboxMode === 'workspace-write') {
    const allowedRoots = [worktreeRootReal, repoRealPath].filter(Boolean);
    if (allowedRoots.length > 0 && !allowedRoots.some((rootDir) => pathWithin(rootDir, worktreePath))) {
      throw new LabError('forbidden', 'worktree path escapes project root under workspace-write mode', 403);
    }
  }
  return { rawWorktreePath, worktreePath };
}

export function createGpuJobRunner({
  store,
  kernel,
  git = null,
  cluster = null,
  runtime = null,
  deviceLedger = null,
  sandboxBackend = null,
  subprocess = null,
  renewIntervalMs = null,
  requireVerifiedWorktree = false,
  requireExplicitOnDemand = false,
  enforceDevicePolicyCgroup = Boolean(deviceLedger || requireExplicitOnDemand),
  killWaitMs = null,
  settleWaitMs = null,
  launchSubprocessFn = launchGpuSubprocess,
  closeScopeFn = closeSystemdScope,
} = {}) {
  const effectiveKillWaitMs = resolveKillWaitMs(killWaitMs);
  const effectiveSettleWaitMs = Number.isFinite(Number(settleWaitMs)) && Number(settleWaitMs) > 0
    ? Math.max(effectiveKillWaitMs + 1_000, Math.round(Number(settleWaitMs)))
    : settleWaitMsFor(effectiveKillWaitMs);
  // Active abort & completion tracking keyed by `${projectId}::${parentNodeId}` -> Set<entry>
  const activeJobs = new Map();
  // Active GPU child nodes keyed by `${projectId}::${gpuNodeId}` -> entry
  const activeByGpuNodeId = new Map();

  const leaseManager = createGpuJobLeaseManager({
    store,
    cluster,
    deviceLedger,
    onUnconfirmedReleaseSettled: ({ projectId, gpuNodeId, leaseId }) => clearGpuJobReleaseHold({
      store,
      kernel,
      projectId,
      gpuNodeId,
      leaseId,
    }),
  });

  function nodeKey(projectId, nodeId) {
    return `${projectId}::${nodeId}`;
  }

  function registerActiveJob(projectId, parentNodeId, jobId, entry) {
    const key = nodeKey(projectId, parentNodeId);
    let set = activeJobs.get(key);
    if (!set) {
      set = new Set();
      activeJobs.set(key, set);
    }
    set.add(entry);
    return () => {
      set.delete(entry);
      if (set.size === 0) activeJobs.delete(key);
      if (entry.gpuNodeId) {
        const gKey = nodeKey(projectId, entry.gpuNodeId);
        if (activeByGpuNodeId.get(gKey) === entry) activeByGpuNodeId.delete(gKey);
      }
    };
  }

  function abortNodeJobs(projectId, nodeId) {
    const abortedIds = new Set();
    let unkeyed = leaseManager.abortWaiters(projectId, nodeId, abortedIds);
    const key = nodeKey(projectId, nodeId);
    const set = activeJobs.get(key);
    if (set) {
      for (const entry of [...set]) {
        try {
          entry.abort();
          if (entry.jobId) abortedIds.add(entry.jobId);
          else unkeyed += 1;
        } catch { /* ignore */ }
      }
    }
    return abortedIds.size + unkeyed;
  }

  /**
   * Wait for all currently active GPU jobs belonging to `nodeId` to finish
   * terminating their process groups and releasing leases (bounded by `timeoutMs`).
   */
  async function waitNodeJobsSettled(projectId, nodeId, timeoutMs = effectiveSettleWaitMs) {
    const key = nodeKey(projectId, nodeId);
    const set = activeJobs.get(key);
    if (!set || set.size === 0) return { settled: true };
    const promises = [...set].map((entry) => entry.settledPromise).filter(Boolean);
    if (promises.length === 0) return { settled: true };
    let timer = null;
    try {
      const winner = await Promise.race([
        Promise.allSettled(promises).then(() => 'settled'),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve('timeout'), Math.max(100, timeoutMs));
          timer.unref?.();
        }),
      ]);
      return { settled: winner === 'settled' };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Cancel one live `kind: 'gpu_job'` child node directly (e.g. from UI/runtime.cancel).
   */
  async function cancelJob(projectId, gpuNodeId) {
    const gKey = nodeKey(projectId, gpuNodeId);
    const entry = activeByGpuNodeId.get(gKey);
    if (!entry) {
      const existing = store?.getNode?.(projectId, gpuNodeId);
      if (!existing || existing.kind !== 'gpu_job') {
        throw new LabError('node_not_found', `unknown GPU job node: ${gpuNodeId}`, 404);
      }
      if (existing.status !== 'running') {
        return { node: existing, alreadyTerminal: true };
      }
      // Orphaned running gpu_job node from before restart/crash -> reconcile immediately
      const reconciled = await reconcileGpuJobNode(existing, Date.now());
      if (reconciled && kernel?.executor) {
        await store.withProjectLock(projectId, async () => {
          const fresh = store.getNode(projectId, gpuNodeId);
          if (!fresh || fresh.status !== 'running') return;
          await store.withWritePermit(() => kernel.executor.commitLocked(projectId, {
            actor: { kind: 'system', id: 'gpu-job' },
            causeId: `gpu_job_cancel_orphan:${gpuNodeId}`,
            mutations: [{ op: 'node.put', nodeId: gpuNodeId, node: reconciled, eventType: 'node/gpu_job_finished' }],
          }));
        });
      }
      const after = store.getNode(projectId, gpuNodeId);
      const held = after?.termination?.verifiedClean === false;
      return {
        node: after,
        ...(held ? { startOutcome: { status: 'held', code: after?.error?.code ?? 'GPU_JOB_STOP_UNCONFIRMED' } } : {}),
      };
    }
    entry.abort();
    if (entry.settledPromise) {
      await Promise.race([
        entry.settledPromise.catch(() => {}),
        new Promise((resolve) => { const t = setTimeout(resolve, effectiveSettleWaitMs); t.unref?.(); }),
      ]);
    }
    const after = store?.getNode?.(projectId, gpuNodeId) ?? null;
    const unconfirmed = !after || after.status === 'running' || after.termination?.verifiedClean === false;
    return {
      node: after,
      ...(unconfirmed ? {
        startOutcome: {
          status: 'held',
          code: after?.error?.code ?? 'GPU_JOB_STOP_UNCONFIRMED',
        },
      } : {}),
    };
  }

  function abortAll() {
    const abortedIds = new Set();
    let unkeyed = leaseManager.abortAllWaiters(abortedIds);
    for (const set of [...activeJobs.values()]) {
      for (const entry of [...set]) {
        try {
          entry.abort();
          if (entry.jobId) abortedIds.add(entry.jobId);
          else unkeyed += 1;
        } catch { /* ignore */ }
      }
    }
    return abortedIds.size + unkeyed;
  }

  async function runGpuJob(projectId, nodeId, input = {}, exec = null) {
    const project = store.getProject(projectId);
    if (!project) throw new LabError('not_found', `unknown project: ${projectId}`, 404);
    const node = store.getNode(projectId, nodeId);
    if (!node) throw new LabError('not_found', `unknown node: ${nodeId}`, 404);

    // 0. Static, lifecycle, and on-demand capability gates (synchronous, before ANY await)
    assertGpuJobParentEligible(project, node, { requireExplicitOnDemand });

    const actor = exec ? actorFromToolExecution(exec) : null;
    const callerSessionId = exec?.agent?.session?.id ?? exec?.sessionId ?? null;
    if (exec?.agent && !callerSessionId) {
      throw new LabError('forbidden', `agent execution without session id cannot execute gpu_job_run on node ${nodeId}`, 403);
    }
    const isAgentExecution = Boolean(exec?.agent) || Boolean(actor && actor.kind !== 'human' && actor.kind !== 'system');
    if (isAgentExecution) {
      const requireSessionMatch = Boolean(node.sessionId) || Boolean(exec?.agent) || exec?.sessionId !== undefined || exec?.id !== undefined;
      if (requireSessionMatch && (!callerSessionId || !node.sessionId || callerSessionId !== node.sessionId)) {
        throw new LabError('forbidden', `worker session ${callerSessionId ?? '<missing>'} cannot execute gpu_job_run on node ${nodeId}`, 403);
      }
    }

    // Strict input validation BEFORE any await
    const command = typeof input.command === 'string' ? input.command.trim() : '';
    if (!command || command.length > 8000) {
      throw new LabError('bad_request', 'command must be a non-empty string (<= 8000 chars)', 400);
    }
    const rawGpu = input.gpu === undefined ? 1 : input.gpu;
    if (typeof rawGpu !== 'number' || !Number.isSafeInteger(rawGpu) || rawGpu < 1 || rawGpu > 64) {
      throw new LabError('bad_request', 'gpu must be an integer between 1 and 64', 400);
    }
    const gpuCount = rawGpu;
    const maxMin = Math.min(120, Math.max(1, Number(project.config?.maxNodeTimeoutMinutes ?? 60)));
    const timeoutMinutes = Number.isFinite(Number(input.timeoutMinutes)) && Number(input.timeoutMinutes) > 0
      ? Math.min(maxMin, Math.max(0.1, Number(input.timeoutMinutes)))
      : Math.min(maxMin, 10);
    const baseTimeoutMs = Math.round(timeoutMinutes * 60_000);
    let timeoutMs = baseTimeoutMs;
    if (Number.isFinite(node.deadlineAt) && node.deadlineAt > 0) {
      const remainingMs = node.deadlineAt - Date.now();
      if (remainingMs <= 0) {
        throw new LabError('node_deadline_elapsed', `node ${nodeId} deadline has already elapsed; refusing new gpu_job_run`, 409);
      }
      timeoutMs = Math.min(baseTimeoutMs, Math.max(1, Math.floor(remainingMs)));
    }

    const label = typeof input.label === 'string' ? input.label.trim().slice(0, 120) : '';
    const expectedAttempt = node.currentAttempt ?? null;
    const expectedSessionId = node.sessionId ?? null;
    const currentAttemptRecord = Array.isArray(node.attempts) && node.attempts.length > 0
      ? node.attempts[node.attempts.length - 1]
      : null;
    const expectedAutoGeneration = currentAttemptRecord?.autoGeneration ?? node.lease?.autoGeneration ?? null;

    const jobId = `gpujob-${randomUUID().slice(0, 10)}`;

    // OpenSandbox on-demand path: delegate to ephemeral GPU sandbox runner
    if (project.config?.executionMode === 'opensandbox' || isSandboxNode(node)) {
      if (exec?.signal?.aborted) {
        throw new LabError('gpu_job_aborted', `gpu_job_run caller signal was already aborted`, 409);
      }
      return runSandboxGpuJob({
        store,
        kernel,
        runtime,
        sandboxBackend,
        leaseManager,
        project,
        node,
        projectId,
        nodeId,
        jobId,
        label,
        command,
        input,
        gpuCount,
        baseTimeoutMs,
        expectedAttempt,
        expectedSessionId,
        expectedAutoGeneration,
        exec,
        assertParentEligible: (p, n) => assertGpuJobParentEligible(p, n, { requireExplicitOnDemand }),
        registerActiveJob,
        setActiveByGpuNodeId: (pid, gid, entry) => activeByGpuNodeId.set(nodeKey(pid, gid), entry),
      });
    }

    const expectedRawWorktreePath = typeof node.git?.worktreePath === 'string' ? node.git.worktreePath.trim() : '';
    const expectedBranch = node.git?.branch ?? null;
    if (!expectedRawWorktreePath || expectedRawWorktreePath.includes('\0')) {
      throw new LabError(
        'bad_state',
        `node ${nodeId} has no isolated worktree directory; refusing to fall back to the main repository`,
        409,
      );
    }
    if (exec?.signal?.aborted) {
      throw new LabError('gpu_job_aborted', `gpu_job_run caller signal was already aborted`, 409);
    }

    // Upfront devicePolicy, project pool, and node requestedGpu budget checks before any async I/O
    leaseManager.assertDevicePolicyCountAllows(project, gpuCount);
    leaseManager.assertProjectPoolAllows(project, gpuCount);
    leaseManager.assertNodeGpuBudgetAllows(projectId, node, gpuCount);

    const jobMeta = { jobId, projectId, nodeId, startedAt: Date.now() };
    let abortedDuringAcquire = false;
    let activeTriggerKill = null;
    let resolveSettled;
    const settledPromise = new Promise((r) => { resolveSettled = r; });

    const jobEntry = {
      jobId,
      gpuNodeId: null,
      settledPromise,
      abort: () => {
        abortedDuringAcquire = true;
        leaseManager.abortWaiterByJobId(jobId);
        activeTriggerKill?.('node_abort');
      },
    };

    // Register abort hook BEFORE the VERY FIRST `await` (including realpath /
    // script scan / acquire) so same-tick abortNodeJobs/abortAll and exec.signal
    // always see and stop this job!
    const unregisterJob = registerActiveJob(projectId, nodeId, jobId, jobEntry);
    const onSignalAbort = () => jobEntry.abort();
    if (exec?.signal && typeof exec.signal.addEventListener === 'function') {
      exec.signal.addEventListener('abort', onSignalAbort, { once: true });
    }

    let allocated = [];
    let claimedBusyIds = [];
    let clusterLease = null;
    let clusterLeaseHold = null;
    let clusterOrigin = null;
    let clusterRenewTimer = null;
    let physicalInventory = null;
    let ledgerLeaseId = null;
    let systemdScope = null;
    let gpuNodeId = null;
    let startedAt = Date.now();
    let exitCode = null;
    let timedOut = false;
    let abortedByNode = false;
    let leaseLost = false;
    let killSurvived = false;
    let killSurvivalError = null;
    let releaseUnconfirmed = false;
    let releaseError = null;
    let stdout = '';
    let stderr = '';
    const MAX_CAPTURE = 32_768;
    let childPid = null;
    let killTriggeredAt = 0;
    let activeGpuJobSet = false;
    let spawned = false;

    const triggerLeaseLost = (reason) => {
      if (leaseLost) return;
      leaseLost = true;
      stderr = `${stderr}\ncluster GPU lease lost during job (${reason}); terminating process group`.slice(-MAX_CAPTURE);
      activeTriggerKill?.('lease_lost');
    };

    const isAbortedNow = () => abortedDuringAcquire || Boolean(exec?.signal?.aborted);

    let settledRecord = null;
    let settledCleanRelease = true;
    let settlementResult = { ok: true };
    let runError = null;

    try {
      // 1. Verify isolated worktree ownership & enforce hardcoded GPU visibility guard
      const { worktreePath } = await resolveVerifiedJobWorktree(project, node, {
        git,
        requireVerifiedWorktree,
      });
      if (isAbortedNow()) {
        throw new LabError('gpu_job_aborted', `node ${nodeId} was aborted before GPU acquisition`, 409);
      }
      let effectiveCwd = worktreePath;
      let relCwd = '';
      if (typeof input.cwd === 'string' && input.cwd.trim() !== '') {
        const candidateCwd = path.resolve(worktreePath, input.cwd.trim());
        let resolvedCwd;
        try {
          resolvedCwd = await realpath(candidateCwd);
        } catch {
          throw new LabError('bad_request', `cwd does not exist: ${input.cwd}`, 400);
        }
        if (!pathWithin(worktreePath, resolvedCwd)) {
          throw new LabError('forbidden', `cwd must stay within node worktree`, 403);
        }
        effectiveCwd = resolvedCwd;
        relCwd = path.relative(worktreePath, resolvedCwd);
      }

      // Always enforce hardcoded GPU visibility guard (never bypassable by models)
      const violation = await scanCommandAndScripts(worktreePath, command);
      if (violation) {
        throw new LabError(
          'hardcoded_gpu_device',
          `Refused to run GPU job: hardcoded visibility "${violation.match}" found in ${violation.source}. Respect the Host-injected HIP_VISIBLE_DEVICES / CUDA_VISIBLE_DEVICES / ROCR_VISIBLE_DEVICES instead.`,
          422,
        );
      }
      if (isAbortedNow()) {
        throw new LabError('gpu_job_aborted', `node ${nodeId} was aborted before GPU acquisition`, 409);
      }

      // 2. Acquire exclusive GPU lease ONLY for this command.
      // Ping parent activity while queued so parallel on-demand nodes sharing
      // 1 GPU are never falsely terminated by worker_stalled while waiting.
      const broker = project.config?.executionMode === 'cluster' ? 'cluster' : 'local-pool';
      const waitHeartbeat = typeof onJobActivity === 'function'
        ? setInterval(() => {
            if (!isAbortedNow()) {
              try { onJobActivity(projectId, nodeId, jobId, Date.now()); } catch { /* ignore */ }
            }
          }, 30_000)
        : null;
      waitHeartbeat?.unref?.();
      try {
        if (broker === 'cluster') {
          const granted = await leaseManager.acquireCluster(project, nodeId, gpuCount, timeoutMs, jobMeta, isAbortedNow);
          allocated = granted.allocated;
          claimedBusyIds = granted.claimedBusyIds;
          clusterLease = granted.clusterLease;
          clusterLeaseHold = granted.clusterLeaseHold;
          clusterOrigin = granted.clusterOrigin ?? null;
        } else {
          const defaultLocalWaitMs = 600_000;
          const maxLocalWaitMs = Math.max(timeoutMs, 1_800_000);
          const requestedWait = input.queueWaitMs !== undefined && input.queueWaitMs !== null
            ? Math.max(0, Number(input.queueWaitMs))
            : defaultLocalWaitMs;
          const safeWait = Number.isFinite(requestedWait) ? Math.min(maxLocalWaitMs, requestedWait) : defaultLocalWaitMs;
          const waitBudget = Number.isFinite(node.deadlineAt) && node.deadlineAt > 0
            ? Math.min(safeWait, Math.max(0, node.deadlineAt - Date.now()))
            : safeWait;
          allocated = await leaseManager.acquireLocal(project, gpuCount, jobMeta, waitBudget);
          claimedBusyIds = [...allocated];
        }
      } finally {
        if (waitHeartbeat) clearInterval(waitHeartbeat);
      }

      // 2b. When project configures devicePolicy and cgroup enforcement is active
      // (always true in production), verify physical inventory and reserve in
      // deviceLedger so execution runs inside a Linux kernel cgroup scope.
      const activeDevicePolicy = project.config?.devicePolicy ?? null;
      const useCgroupIsolation = Boolean(activeDevicePolicy && enforceDevicePolicyCgroup);
      const isolation = useCgroupIsolation ? 'cgroup' : 'env';
      if (useCgroupIsolation) {
        const claimed = leaseManager.claimDevicePolicyInventory(project, allocated, jobMeta);
        physicalInventory = claimed.physicalInventory;
        ledgerLeaseId = claimed.ledgerLeaseId;
        systemdScope = `metainfer-gpujob-${jobId}-${randomUUID().slice(0, 8)}.scope`;
      }

      const validateLiveParentAndWindow = (curProject, curParent) => {
        if (isAbortedNow()) {
          throw new LabError('gpu_job_aborted', `node ${nodeId} was aborted before spawning; releasing GPU without spawning`, 409);
        }
        if (!curProject) {
          throw new LabError('gpu_job_aborted', `project ${projectId} was removed during GPU acquisition`, 409);
        }
        if (!curParent || curParent.archivedAt
          || curParent.status !== 'running'
          || (expectedAttempt !== null && (curParent.currentAttempt ?? null) !== expectedAttempt)
          || (expectedSessionId !== null && (curParent.sessionId ?? null) !== expectedSessionId)
          || (typeof curParent.git?.worktreePath === 'string' ? curParent.git.worktreePath.trim() : '') !== expectedRawWorktreePath
          || (curParent.git?.branch ?? null) !== expectedBranch) {
          throw new LabError('gpu_job_aborted', `node ${nodeId} changed or is no longer active before spawning; releasing GPU without spawning`, 409);
        }
        assertGpuJobParentEligible(curProject, curParent, { requireExplicitOnDemand });
        const livePoolCheck = leaseManager.assertProjectPoolAllows(curProject, gpuCount, { excludeJobId: jobId });
        if (!livePoolCheck.ok) {
          throw new LabError('gpu_busy', `Project GPU pool limit reached before spawning (${livePoolCheck.inUse}/${livePoolCheck.poolCap})`, 503);
        }
        const liveNodeBudgetCheck = leaseManager.assertNodeGpuBudgetAllows(projectId, curParent, gpuCount, { excludeJobId: jobId });
        if (!liveNodeBudgetCheck.ok) {
          throw new LabError('gpu_busy', `Node ${nodeId} requestedGpu budget reached before spawning (${liveNodeBudgetCheck.inUse}/${liveNodeBudgetCheck.nodeCap})`, 503);
        }
        if (expectedAutoGeneration != null && !isAutoGenerationAliveForRunningNode(curProject, expectedAutoGeneration)) {
          throw new LabError('auto_stopped', 'Auto run stopped during GPU acquisition; releasing GPU without spawning', 409);
        }
        const now = Date.now();
        const dl = Number.isFinite(curParent.deadlineAt) && curParent.deadlineAt > 0
          ? curParent.deadlineAt
          : (Number.isFinite(node.deadlineAt) && node.deadlineAt > 0 ? node.deadlineAt : null);
        let effTimeoutMs = baseTimeoutMs;
        if (dl !== null) {
          const remaining = dl - now;
          if (remaining <= 0) {
            throw new LabError('node_deadline_elapsed', `node ${nodeId} deadline elapsed before spawning; releasing GPU without spawning`, 409);
          }
          effTimeoutMs = Math.min(baseTimeoutMs, Math.max(1, Math.floor(remaining)));
        }
        return { startedAt: now, timeoutMs: effTimeoutMs, deadlineAt: now + effTimeoutMs };
      };

      // 3. Re-verify abort flag, policy, parent lifecycle, attempt/session,
      // autoGeneration, and deadline RIGHT AFTER acquisition.
      let windowTiming = validateLiveParentAndWindow(store.getProject(projectId), store.getNode(projectId, nodeId));
      startedAt = windowTiming.startedAt;

      // 4. Materialize visible, persistent `kind: 'gpu_job'` DAG child node,
      // re-validating parent/policy/budget/deadline INSIDE the project lock!
      const materialized = await createGpuJobNode({
        store,
        kernel,
        projectId,
        parentNodeId: nodeId,
        jobId,
        label,
        command,
        relCwd,
        gpuCount,
        allocatedDevices: allocated,
        broker,
        isolation,
        systemdScope,
        devicePolicy: activeDevicePolicy,
        clusterLease,
        timeoutMs: windowTiming.timeoutMs,
        deadlineAt: windowTiming.deadlineAt,
        startedAt: windowTiming.startedAt,
        parentAttempt: expectedAttempt,
        parentSessionId: expectedSessionId,
        validateBeforeCommit: validateLiveParentAndWindow,
      });
      if (materialized?.gpuNodeId) {
        gpuNodeId = materialized.gpuNodeId;
        jobEntry.gpuNodeId = gpuNodeId;
        activeByGpuNodeId.set(nodeKey(projectId, gpuNodeId), jobEntry);
      }

      // 4b. Re-verify fresh parent/policy/autoGeneration, cluster lease
      // expiry/liveness, and re-clamp timeout immediately BEFORE spawning.
      windowTiming = validateLiveParentAndWindow(store.getProject(projectId), store.getNode(projectId, nodeId));
      if (clusterLease) {
        const leaseCheck = leaseManager.isClusterLeaseValidNow(clusterLease, clusterOrigin, windowTiming.startedAt);
        if (!leaseCheck.ok) {
          throw new LabError(leaseCheck.code, leaseCheck.reason, 409);
        }
      }
      startedAt = windowTiming.startedAt;
      const effectiveTimeoutMs = windowTiming.timeoutMs;
      const jobDeadlineAt = windowTiming.deadlineAt;

      // 5. Start cluster lease renewal & notify runtime of live GPU job
      if (clusterLease && typeof cluster?.renew === 'function') {
        const renewEveryMs = Number.isFinite(renewIntervalMs) && renewIntervalMs > 0
          ? renewIntervalMs
          : Math.max(10_000, Math.min(60_000, Number(cluster.heartbeatMs) || 30_000));
        let renewing = false;
        clusterRenewTimer = setInterval(() => {
          if (renewing || !clusterLease || leaseLost) return;
          renewing = true;
          const remaining = Math.max(60_000, (jobDeadlineAt - Date.now()) + 60_000);
          Promise.resolve(cluster.renew(clusterLease.leaseId, remaining))
            .then((res) => {
              if (res?.status !== 'renewed') {
                const reason = res?.reason ?? res?.status ?? 'not_renewed';
                reportFault('gpu-job.renew-cluster-lost', new Error(`cluster lease renewal rejected: ${reason}`), {
                  projectId, nodeId, jobId, leaseId: clusterLease?.leaseId,
                });
                triggerLeaseLost(reason);
              }
            })
            .catch((fault) => {
              reportFault('gpu-job.renew-cluster', fault);
              triggerLeaseLost(fault?.message ?? 'renew_error');
            })
            .finally(() => { renewing = false; });
        }, renewEveryMs);
        clusterRenewTimer.unref?.();
      }
      runtime?.setActiveGpuJob?.(projectId, nodeId, jobId, { deadlineAt: jobDeadlineAt, gpuNodeId });
      activeGpuJobSet = true;

      // 6. Execute deterministic command in detached process group (or kernel cgroup scope for devicePolicy)
      const deviceCsv = allocated.join(',');
      const env = buildChildEnv(deviceCsv, jobId, nodeId, gpuNodeId);
      const cgroupArgv = physicalInventory && systemdScope
        ? deviceCommand(effectiveCwd, physicalInventory, command, {
            mode: project.config?.executionMode ?? 'local',
            scope: systemdScope,
            extraEnv: {
              METAINFER_GPU_JOB_ID: jobId,
              METAINFER_NODE_ID: nodeId,
              ...(gpuNodeId ? { METAINFER_GPU_NODE_ID: gpuNodeId } : {}),
              METAINFER_ALLOCATED_GPUS: deviceCsv,
            },
          })
        : null;
      spawned = true;
      const run = launchSubprocessFn({
        command,
        argv: cgroupArgv,
        cwd: effectiveCwd,
        env,
        timeoutMs: effectiveTimeoutMs,
        maxCapture: MAX_CAPTURE,
        onSpawn: (pid) => {
          childPid = pid;
          void recordGpuJobPid({ store, kernel, projectId, gpuNodeId, pid, jobId });
        },
        onActivity: () => { runtime?.touchGpuJobActivity?.(projectId, nodeId, jobId); },
        onKillControl: (triggerKill) => {
          activeTriggerKill = triggerKill;
          if (isAbortedNow()) triggerKill('node_abort');
          else if (leaseLost) triggerKill('lease_lost');
        },
      });
      const procResult = await run.done;
      activeTriggerKill = null;
      childPid = procResult.childPid ?? childPid;
      exitCode = procResult.exitCode;
      stdout = procResult.stdout;
      stderr = stderr ? `${stderr}\n${procResult.stderr}`.slice(-MAX_CAPTURE) : procResult.stderr;
      timedOut = procResult.timedOut;
      abortedByNode = procResult.aborted;
      leaseLost = leaseLost || procResult.leaseLost;
      killTriggeredAt = procResult.killTriggeredAt;
    } catch (error) {
      runError = error;
      throw error;
    } finally {
      if (exec?.signal && typeof exec.signal.removeEventListener === 'function') {
        exec.signal.removeEventListener('abort', onSignalAbort);
      }
      activeTriggerKill = null;
      if (clusterRenewTimer) {
        clearInterval(clusterRenewTimer);
        clusterRenewTimer = null;
      }

      // Verify entire process group (and systemd device cgroup scope when used)
      // is completely dead BEFORE releasing GPU lease
      let processGroupDead = true;
      if (childPid) {
        if (timedOut || abortedByNode || leaseLost) {
          const remainingGraceMs = killTriggeredAt
            ? Math.max(0, DEFAULT_GPU_JOB_GRACE_MS - (Date.now() - killTriggeredAt))
            : DEFAULT_GPU_JOB_GRACE_MS;
          processGroupDead = await ensureProcessGroupDead(childPid, {
            graceMs: remainingGraceMs,
            killWaitMs: effectiveKillWaitMs,
          });
        } else if (processGroupAlive(childPid)) {
          try { process.kill(-childPid, 'SIGTERM'); } catch { /* already gone */ }
          processGroupDead = await ensureProcessGroupDead(childPid, {
            graceMs: 200,
            killWaitMs: effectiveKillWaitMs,
          });
        }
      }
      if (systemdScope && spawned) {
        const scopeClosed = await closeScopeFn(systemdScope, { subprocess, timeoutMs: effectiveSettleWaitMs });
        const scopeOk = typeof scopeClosed === 'boolean' ? scopeClosed : scopeClosed?.closed === true;
        if (!scopeOk) processGroupDead = false;
      }

      if (activeGpuJobSet) {
        if (typeof runtime?.clearActiveGpuJob === 'function') {
          runtime.clearActiveGpuJob(projectId, nodeId, jobId);
        } else {
          runtime?.setActiveGpuJob?.(projectId, nodeId, null, { jobId });
        }
      }

      const hasDurableNode = Boolean(spawned || gpuNodeId);
      let shouldNotifyWaiters = false;
      if (!processGroupDead) {
        killSurvived = true;
        killSurvivalError = systemdScope
          ? `GPU job ${jobId} cgroup scope ${systemdScope} / process group -${childPid} survived termination; quarantining device(s) [${allocated.join(',')}] instead of releasing`
          : `GPU job ${jobId} process group -${childPid} survived SIGKILL; quarantining device(s) [${allocated.join(',')}] instead of releasing`;
        reportFault('gpu-job.sigkill-survived', new Error(killSurvivalError), { projectId, nodeId, jobId, childPid, systemdScope, allocated });
        stderr = `${stderr}\n${killSurvivalError}`.slice(-MAX_CAPTURE);
        leaseManager.quarantineDevices(claimedBusyIds, { ...jobMeta, childPid, systemdScope, reason: 'sigkill_survived' });
      } else if (clusterLease) {
        const rel = await leaseManager.releaseClusterLease({
          clusterLease,
          clusterLeaseHold,
          claimedBusyIds,
          gpuCount,
          jobMeta,
          gpuNodeId,
          scheduleRetry: true,
          notify: !hasDurableNode,
        });
        clusterLeaseHold = null;
        if (!rel.confirmed) {
          releaseUnconfirmed = true;
          releaseError = rel.error;
          stderr = `${stderr}\n${releaseError}`.slice(-MAX_CAPTURE);
        } else {
          leaseManager.releaseDevicePolicyLedger(ledgerLeaseId);
          ledgerLeaseId = null;
          shouldNotifyWaiters = hasDurableNode;
        }
      } else {
        leaseManager.releaseDevicePolicyLedger(ledgerLeaseId);
        ledgerLeaseId = null;
        if (claimedBusyIds.length > 0) {
          leaseManager.releaseBusyDevices(claimedBusyIds, jobId, { notify: !hasDurableNode });
          shouldNotifyWaiters = hasDurableNode;
        }
      }

      // Persist terminal settlement BEFORE waking queued waiters, unregistering,
      // or resolving `settledPromise`, so queued jobs & `waitNodeJobsSettled`
      // observe the freed durable GPU quota and authoritative terminal node!
      if (hasDurableNode) {
        const endedAt = Date.now();
        const durationMs = Math.max(0, endedAt - startedAt);
        settledCleanRelease = !killSurvived && !releaseUnconfirmed;
        const preSpawnAborted = !spawned;
        const procOk = !preSpawnAborted && settledCleanRelease && !timedOut && !abortedByNode && !leaseLost && exitCode === 0;
        const status = killSurvived
          ? 'kill_failed'
          : (releaseUnconfirmed
            ? 'release_unconfirmed'
            : (preSpawnAborted
              ? 'aborted'
              : (leaseLost
                ? 'lease_lost'
                : (abortedByNode
                  ? 'aborted'
                  : (timedOut ? 'timeout' : (procOk ? 'completed' : 'failed'))))));
        const scrubbedStdout = scrubJobText(stdout, 4000);
        const scrubbedStderr = scrubJobText(stderr, 4000);
        settledRecord = {
          jobId,
          ...(gpuNodeId ? { nodeId: gpuNodeId } : {}),
          label: scrubJobSummary(label || command.slice(0, 60), 120),
          command: scrubJobSummary(command, 1000),
          gpu: gpuCount,
          allocatedDevices: allocated,
          status,
          ok: procOk,
          exitCode: preSpawnAborted ? 130 : exitCode,
          timedOut,
          abortedByNode: preSpawnAborted ? true : abortedByNode,
          ...(leaseLost ? { leaseLost: true } : {}),
          ...(killSurvived ? { killSurvived: true, error: killSurvivalError } : {}),
          ...(releaseUnconfirmed ? { releaseUnconfirmed: true, error: releaseError } : {}),
          startedAt,
          endedAt,
          durationMs,
          stdoutTail: scrubbedStdout,
          stderrTail: scrubbedStderr,
        };
        settlementResult = await settleGpuJobNode({
          store,
          kernel,
          projectId,
          parentNodeId: nodeId,
          gpuNodeId,
          record: settledRecord,
          cleanRelease: settledCleanRelease,
          releaseError,
          parentAttempt: expectedAttempt,
          parentSessionId: expectedSessionId,
        });
        if (shouldNotifyWaiters && settlementResult?.ok === true) {
          leaseManager.notifyDeviceAvailable();
        }
        // If persisting terminal settlement failed while a gpu_job child node
        // exists, schedule bounded background retry so the node does not remain
        // stuck in `running` forever once storage recovers.
        if (settlementResult?.ok !== true && gpuNodeId) {
          const retryPayload = {
            store,
            kernel,
            projectId,
            parentNodeId: nodeId,
            gpuNodeId,
            record: settledRecord,
            cleanRelease: settledCleanRelease,
            releaseError,
            parentAttempt: expectedAttempt,
            parentSessionId: expectedSessionId,
          };
          let retryAttempt = 0;
          const schedulePersistRetry = () => {
            if (retryAttempt >= 5) return;
            retryAttempt += 1;
            const delayMs = Math.min(15_000, 1000 * (2 ** (retryAttempt - 1)));
            const t = setTimeout(async () => {
              const cur = store.getNode(projectId, gpuNodeId);
              if (!cur || cur.status !== 'running') return;
              const res = await settleGpuJobNode(retryPayload);
              if (res?.ok === true) {
                if (shouldNotifyWaiters) leaseManager.notifyDeviceAvailable();
              } else {
                schedulePersistRetry();
              }
            }, delayMs);
            t.unref?.();
          };
          schedulePersistRetry();
        }
      }

      unregisterJob();
      resolveSettled();
    }

    if (runError) throw runError;
    const persistFailed = settlementResult?.ok !== true;
    const finalOk = !persistFailed && Boolean(settledRecord?.ok);
    const finalStatus = persistFailed
      ? (killSurvived ? 'kill_failed' : (releaseUnconfirmed ? 'release_unconfirmed' : 'persist_failed'))
      : settledRecord.status;
    const persistError = persistFailed
      ? (settlementResult?.error?.message ?? 'Failed to persist GPU job completion')
      : null;

    return {
      ok: finalOk,
      jobId,
      ...(gpuNodeId ? { nodeId: gpuNodeId } : {}),
      status: finalStatus,
      persisted: !persistFailed,
      ...(persistError ? { persistError, persistCode: settlementResult?.error?.code ?? 'commit_failed' } : {}),
      exitCode: settledRecord.exitCode,
      timedOut: settledRecord.timedOut,
      abortedByNode: settledRecord.abortedByNode,
      ...(leaseLost ? { leaseLost: true } : {}),
      ...(killSurvived ? { killSurvived: true, error: killSurvivalError } : {}),
      ...(releaseUnconfirmed ? { releaseUnconfirmed: true, error: releaseError } : {}),
      durationMs: settledRecord.durationMs,
      allocatedDevices: allocated,
      devices: allocated,
      isolation: systemdScope ? 'cgroup' : 'env',
      stdoutTail: settledRecord.stdoutTail,
      stderrTail: settledRecord.stderrTail,
    };
  }

  function hasActiveNodeJobs(projectId, nodeId) {
    const set = activeJobs.get(nodeKey(projectId, nodeId));
    return Boolean(set && set.size > 0);
  }

  return {
    runGpuJob,
    cancelJob,
    abortNodeJobs,
    waitNodeJobsSettled,
    hasActiveNodeJobs,
    abortAll,
    killWaitMs: effectiveKillWaitMs,
    settleWaitMs: effectiveSettleWaitMs,
    notifyDeviceAvailable: leaseManager.notifyDeviceAvailable,
    busyDevices: leaseManager.busyDevices,
    busyDeviceIndices: leaseManager.busyDeviceIndices,
    quarantinedDevices: leaseManager.quarantinedDevices,
    unconfirmedReleaseCount: leaseManager.unconfirmedReleaseCount,
  };
}
