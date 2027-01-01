/**
 * Ephemeral GPU OpenSandbox execution for on-demand `gpu_job_run` calls from a
 * 0-GPU OpenSandbox thinking worker.
 *
 * Lifecycle:
 *   1. Collect current workspace files from the parent's 0-GPU container.
 *   2. Materialize durable `kind: 'gpu_job'` child node (`gpu-NNNN`).
 *   3. Acquire an ephemeral GPU OpenSandbox container (`gpuCount` = 1..4,
 *      honoring `devicePolicy` when supported by the site) and stage files.
 *   4. Execute the deterministic command inside the GPU container.
 *   5. Diff & write modified/new artifacts back into the parent's 0-GPU container.
 *   6. Immediately destroy & verify-release (`verifiedClean: true`) the ephemeral
 *      GPU container before settling the child node.
 */
import { LabError } from '../git-engine.js';
import { SANDBOX_MAX_GPUS, SANDBOX_MAX_MINUTES } from '../execution.js';
import { reportFault } from '../observability/faults.js';
import { isAutoGenerationAliveForRunningNode } from '../dispatch/project-request.js';
import { validateRelativePath } from '../sandbox-files.js';
import { operationsUnresolved } from '../sandbox-reconciliation.js';
import { detectHardcodedGpuVisibility, scrubJobSummary, scrubJobText } from './gpu-job-exec.js';
import { createGpuJobNode, recordGpuJobAllocation, settleGpuJobNode } from './gpu-job-node.js';

const MAX_CAPTURE = 32_768;
const MAX_SANDBOX_EXEC_MS = 600_000;

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function ordinalsFromRenders(renders) {
  if (!Array.isArray(renders)) return [];
  const out = [];
  for (const render of renders) {
    const m = /renderD(\d+)$/.exec(String(render ?? ''));
    if (m) {
      const ord = Number(m[1]) - 128;
      if (Number.isInteger(ord) && ord >= 0) out.push(String(ord));
    }
  }
  return out;
}

function scanManifestScripts(command, files) {
  const direct = detectHardcodedGpuVisibility(command);
  if (direct) return { source: 'command', match: direct };
  if (!Array.isArray(files) || files.length === 0) return null;
  const byPath = new Map(files.map((f) => [f?.path, f]));
  const refs = [...String(command).matchAll(/(?:bash|sh|\.\/)[\s]*([A-Za-z0-9_./-]+\.sh)\b/g)];
  const checked = new Set();
  for (const m of refs) {
    const rel = m[1].replace(/^\.\//, '');
    if (checked.has(rel) || rel.includes('..')) continue;
    checked.add(rel);
    const entry = byPath.get(rel);
    if (!entry || typeof entry.contentBase64 !== 'string') continue;
    try {
      const content = Buffer.from(entry.contentBase64, 'base64').toString('utf8');
      const hit = detectHardcodedGpuVisibility(content);
      if (hit) return { source: rel, match: hit };
    } catch { /* ignore binary/unreadable */ }
  }
  return null;
}

function diffChangedFiles(beforeFiles, afterFiles) {
  const prevMap = new Map();
  for (const f of Array.isArray(beforeFiles) ? beforeFiles : []) {
    if (f?.path) prevMap.set(f.path, f.sha256);
  }
  const changed = [];
  for (const f of Array.isArray(afterFiles) ? afterFiles : []) {
    if (!f?.path || typeof f.contentBase64 !== 'string') continue;
    if (prevMap.get(f.path) !== f.sha256) {
      changed.push(f);
    }
  }
  return changed;
}

export async function runSandboxGpuJob({
  store,
  kernel,
  runtime = null,
  sandboxBackend = null,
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
  exec = null,
  assertParentEligible,
  registerActiveJob,
  setActiveByGpuNodeId,
}) {
  if (!sandboxBackend
    || typeof sandboxBackend.prepareEphemeral !== 'function'
    || typeof sandboxBackend.collectManifest !== 'function'
    || typeof sandboxBackend.writeFiles !== 'function'
    || typeof sandboxBackend.execute !== 'function'
    || typeof sandboxBackend.release !== 'function') {
    throw new LabError(
      'gpu_job_unsupported_in_sandbox',
      'OpenSandbox backend is not connected for on-demand GPU jobs.',
      409,
    );
  }
  if (gpuCount > SANDBOX_MAX_GPUS) {
    throw new LabError(
      'SANDBOX_INPUT',
      `OpenSandbox allows at most ${SANDBOX_MAX_GPUS} GPU(s) per on-demand GPU job (got ${gpuCount})`,
      400,
    );
  }
  const parentSandbox = node.sandbox;
  if (!parentSandbox || parentSandbox.backend !== 'opensandbox' || parentSandbox.state !== 'ready'
    || parentSandbox.verifiedClean !== false || operationsUnresolved(node)) {
    throw new LabError(
      'bad_state',
      `node ${nodeId} does not have a live ready 0-GPU OpenSandbox container for gpu_job_run`,
      409,
    );
  }
  if (Number(parentSandbox.gpuCount ?? 0) > 0) {
    throw new LabError(
      'invalid_state',
      `node ${nodeId} already holds a ${parentSandbox.gpuCount}-GPU OpenSandbox container; run GPU commands via metainfer_sandbox directly`,
      409,
    );
  }

  let relCwd = '';
  if (typeof input?.cwd === 'string' && input.cwd.trim() !== '') {
    const rawRel = input.cwd.trim().replace(/^\.\/+/, '').replace(/\/+$/, '');
    if (rawRel !== '' && rawRel !== '.') {
      try {
        relCwd = validateRelativePath(rawRel);
      } catch {
        throw new LabError('forbidden', 'cwd must be a relative path inside /workspace/project', 403);
      }
    }
  }
  const effectiveCommand = relCwd ? `cd ${shellQuote(relCwd)} && ${command}` : command;

  const sandboxHardEnd = Math.min(
    Number(parentSandbox.expiresAt ?? Infinity),
    Number(parentSandbox.localLeaseDeadline ?? Infinity),
  );
  const computeWindow = (curParent) => {
    const now = Date.now();
    const limits = [baseTimeoutMs, MAX_SANDBOX_EXEC_MS, SANDBOX_MAX_MINUTES * 60_000];
    if (Number.isFinite(curParent?.deadlineAt) && curParent.deadlineAt > 0) {
      limits.push(curParent.deadlineAt - now);
    }
    if (Number.isFinite(sandboxHardEnd)) {
      limits.push(sandboxHardEnd - now - 30_000);
    }
    const eff = Math.floor(Math.min(...limits));
    if (eff < 1000) {
      throw new LabError('node_deadline_elapsed', `node ${nodeId} remaining sandbox/timebox window is too short for gpu_job_run`, 409);
    }
    return { startedAt: now, timeoutMs: eff, deadlineAt: now + eff };
  };

  // Validate budget & reserve slot synchronously BEFORE any await.
  leaseManager.reserveAsyncSlot(project, node, gpuCount, jobId);

  const controller = new AbortController();
  let abortedByNode = false;
  let resolveSettled;
  const settledPromise = new Promise((r) => { resolveSettled = r; });
  const jobEntry = {
    jobId,
    gpuNodeId: null,
    settledPromise,
    abort: () => {
      abortedByNode = true;
      controller.abort();
    },
  };
  const unregisterJob = registerActiveJob(projectId, nodeId, jobId, jobEntry);
  const onSignalAbort = () => jobEntry.abort();
  if (exec?.signal && typeof exec.signal.addEventListener === 'function') {
    if (exec.signal.aborted) jobEntry.abort();
    else exec.signal.addEventListener('abort', onSignalAbort, { once: true });
  }

  let gpuNodeId = null;
  let startedAt = Date.now();
  let allocated = [];
  let acquireStarted = false;
  let executed = false;
  let exitCode = null;
  let timedOut = false;
  let releaseUnconfirmed = false;
  let releaseError = null;
  let stdout = '';
  let stderr = '';
  let activeGpuJobSet = false;
  let settledRecord = null;
  let settlementResult = { ok: true };
  let runError = null;
  let initialFiles = [];

  const isAbortedNow = () => abortedByNode || controller.signal.aborted || Boolean(exec?.signal?.aborted);

  const validateLiveParentAndWindow = (curProject, curParent) => {
    if (isAbortedNow()) {
      throw new LabError('gpu_job_aborted', `node ${nodeId} was aborted before GPU sandbox acquisition`, 409);
    }
    if (!curProject) {
      throw new LabError('gpu_job_aborted', `project ${projectId} was removed during GPU job startup`, 409);
    }
    if (!curParent || curParent.archivedAt || curParent.status !== 'running'
      || (expectedAttempt !== null && (curParent.currentAttempt ?? null) !== expectedAttempt)
      || (expectedSessionId !== null && (curParent.sessionId ?? null) !== expectedSessionId)
      || curParent.sandbox?.bindingId !== parentSandbox.bindingId
      || curParent.sandbox?.state !== 'ready'
      || curParent.sandbox?.verifiedClean !== false) {
      throw new LabError('gpu_job_aborted', `node ${nodeId} sandbox owner changed or stopped before GPU job startup`, 409);
    }
    assertParentEligible(curProject, curParent);
    if (expectedAutoGeneration != null && !isAutoGenerationAliveForRunningNode(curProject, expectedAutoGeneration)) {
      throw new LabError('auto_stopped', 'Auto run stopped during OpenSandbox GPU acquisition', 409);
    }
    return computeWindow(curParent);
  };

  try {
    validateLiveParentAndWindow(store.getProject(projectId), store.getNode(projectId, nodeId));

    // 1. Collect current workspace files from parent's 0-GPU sandbox container
    const manifest = await sandboxBackend.collectManifest(
      store.getProject(projectId) ?? project,
      store.getNode(projectId, nodeId) ?? node,
      { signal: controller.signal },
    );
    initialFiles = Array.isArray(manifest?.files) ? manifest.files : [];

    // Enforce hardcoded GPU visibility guard against command and referenced scripts in sandbox
    const violation = scanManifestScripts(command, initialFiles);
    if (violation) {
      throw new LabError(
        'hardcoded_gpu_device',
        `Refused to run GPU job: hardcoded visibility "${violation.match}" found in ${violation.source}. Respect the sandbox-assigned GPU devices instead.`,
        422,
      );
    }

    let windowTiming = validateLiveParentAndWindow(store.getProject(projectId), store.getNode(projectId, nodeId));
    startedAt = windowTiming.startedAt;

    // 2. Materialize durable `kind: 'gpu_job'` child node so sandbox-backend
    // can persist its exact durable binding & operation journal on `gpu-NNNN`.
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
      allocatedDevices: [],
      broker: 'opensandbox',
      isolation: 'opensandbox',
      devicePolicy: project.config?.devicePolicy ?? null,
      execution: node.execution,
      git: node.git ? { worktreePath: node.git.worktreePath, branch: node.git.branch } : null,
      currentAttempt: 1,
      sessionId: jobId,
      timeoutMs: windowTiming.timeoutMs,
      deadlineAt: windowTiming.deadlineAt,
      startedAt: windowTiming.startedAt,
      parentAttempt: expectedAttempt,
      parentSessionId: expectedSessionId,
      validateBeforeCommit: validateLiveParentAndWindow,
    });
    if (!materialized?.gpuNodeId) {
      throw new LabError('unavailable', 'OpenSandbox on-demand GPU jobs require durable kernel storage for gpu_job child nodes.', 503);
    }
    gpuNodeId = materialized.gpuNodeId;
    jobEntry.gpuNodeId = gpuNodeId;
    setActiveByGpuNodeId(projectId, gpuNodeId, jobEntry);

    windowTiming = validateLiveParentAndWindow(store.getProject(projectId), store.getNode(projectId, nodeId));
    startedAt = windowTiming.startedAt;
    const effectiveTimeoutMs = windowTiming.timeoutMs;
    const jobDeadlineAt = windowTiming.deadlineAt;

    runtime?.setActiveGpuJob?.(projectId, nodeId, jobId, { deadlineAt: jobDeadlineAt, gpuNodeId });
    activeGpuJobSet = true;

    // 3. Acquire ephemeral GPU OpenSandbox container & stage parent workspace files
    const gpuNodeBefore = store.getNode(projectId, gpuNodeId);
    const prepared = await sandboxBackend.prepareEphemeral(
      store.getProject(projectId) ?? project,
      gpuNodeBefore,
      {
        files: initialFiles,
        gpuCount,
        timeoutMs: effectiveTimeoutMs,
        devicePolicy: project.config?.devicePolicy ?? null,
        signal: controller.signal,
        beforeAcquire: () => { acquireStarted = true; },
      },
    );

    if (prepared?.status === 'queued') {
      throw new LabError('gpu_busy', 'OpenSandbox GPU pool has no available capacity right now (NO_CAPACITY); retry shortly.', 503);
    }
    if (prepared?.status !== 'ready' || !prepared.binding) {
      throw new LabError('sandbox_unavailable', 'OpenSandbox ephemeral GPU container did not reach ready state.', 503);
    }

    allocated = ordinalsFromRenders(prepared.binding.renders);
    if (allocated.length === 0) {
      allocated = Array.from({ length: gpuCount }, (_, i) => String(i));
    }
    await recordGpuJobAllocation({
      store,
      kernel,
      projectId,
      gpuNodeId,
      allocatedDevices: allocated,
      leaseId: prepared.binding.bindingId ?? null,
      jobId,
    });
    runtime?.touchGpuJobActivity?.(projectId, nodeId, jobId);

    // 4. Execute command inside ephemeral GPU container
    const execWindow = validateLiveParentAndWindow(store.getProject(projectId), store.getNode(projectId, nodeId));
    const gpuNodeReady = store.getNode(projectId, gpuNodeId);
    executed = true;
    const execResult = await sandboxBackend.execute(
      store.getProject(projectId) ?? project,
      gpuNodeReady,
      {
        action: 'exec',
        command: effectiveCommand,
        timeoutMs: Math.max(1000, Math.min(MAX_SANDBOX_EXEC_MS, execWindow.timeoutMs)),
      },
      { signal: controller.signal },
    );
    runtime?.touchGpuJobActivity?.(projectId, nodeId, jobId);

    exitCode = Number.isInteger(execResult?.exitCode) ? execResult.exitCode : 1;
    stdout = String(execResult?.stdout ?? '').slice(-MAX_CAPTURE);
    stderr = String(execResult?.stderr ?? '').slice(-MAX_CAPTURE);
    if (execResult?.truncated === true) {
      stderr = `${stderr}\n[note] OpenSandbox command output was truncated; showing tail.`.slice(-MAX_CAPTURE);
    }

    // 5. Sync new/modified artifacts back into parent's 0-GPU sandbox container
    if (!isAbortedNow()) {
      try {
        const afterManifest = await sandboxBackend.collectManifest(
          store.getProject(projectId) ?? project,
          store.getNode(projectId, gpuNodeId),
          { signal: controller.signal },
        );
        const changed = diffChangedFiles(initialFiles, afterManifest?.files ?? []);
        if (changed.length > 0) {
          const freshParent = store.getNode(projectId, nodeId);
          if (freshParent && freshParent.status === 'running' && freshParent.sandbox?.bindingId === parentSandbox.bindingId) {
            await sandboxBackend.writeFiles(
              store.getProject(projectId) ?? project,
              freshParent,
              changed,
              { signal: controller.signal },
            );
          }
        }
      } catch (syncError) {
        reportFault('gpu-job-sandbox.sync-back', syncError, { projectId, nodeId, gpuNodeId, jobId });
        const msg = syncError instanceof Error ? syncError.message : String(syncError);
        stderr = `${stderr}\n[warning] failed to sync modified files back to 0-GPU sandbox: ${msg}`.slice(-MAX_CAPTURE);
      }
    }
  } catch (error) {
    if (error?.code === 'SANDBOX_CANCELLED' || isAbortedNow()) {
      abortedByNode = true;
    }
    if (error?.code === 'SANDBOX_LEASE' || /timed?\s*out/i.test(String(error?.message ?? ''))) {
      timedOut = true;
    }
    runError = error;
    throw error;
  } finally {
    if (exec?.signal && typeof exec.signal.removeEventListener === 'function') {
      exec.signal.removeEventListener('abort', onSignalAbort);
    }
    if (activeGpuJobSet) {
      if (typeof runtime?.clearActiveGpuJob === 'function') {
        runtime.clearActiveGpuJob(projectId, nodeId, jobId);
      } else {
        runtime?.setActiveGpuJob?.(projectId, nodeId, null, { jobId });
      }
    }

    // 6. ALWAYS release ephemeral GPU container without inheriting abort signal
    if (gpuNodeId) {
      const freshGpu = store.getNode(projectId, gpuNodeId);
      const alreadyVerifiedClean = Boolean(
        freshGpu?.sandbox
        && ['released', 'noCapacity'].includes(freshGpu.sandbox.state)
        && freshGpu.sandbox.verifiedClean === true
        && freshGpu.sandbox.cancelRequested !== true
        && !operationsUnresolved(freshGpu),
      );
      const needsRelease = !alreadyVerifiedClean && Boolean(acquireStarted || freshGpu?.sandbox);
      if (needsRelease) {
        try {
          if (freshGpu?.sandbox) {
            const rel = await sandboxBackend.release(store.getProject(projectId) ?? project, freshGpu);
            const postReleaseNode = store.getNode(projectId, gpuNodeId);
            const clean = rel?.verifiedClean === true
              && postReleaseNode?.sandbox?.verifiedClean === true
              && ['released', 'noCapacity'].includes(postReleaseNode.sandbox.state)
              && !operationsUnresolved(postReleaseNode);
            if (!clean) {
              releaseUnconfirmed = true;
              releaseError = 'OpenSandbox ephemeral GPU container release could not be positively verified clean.';
            }
          } else if (acquireStarted) {
            releaseUnconfirmed = true;
            releaseError = 'OpenSandbox ephemeral GPU acquire started without a persisted binding; cleanup unconfirmed.';
          }
        } catch (relErr) {
          reportFault('gpu-job-sandbox.release', relErr, { projectId, nodeId, gpuNodeId, jobId });
          releaseUnconfirmed = true;
          releaseError = relErr instanceof Error ? relErr.message : String(relErr);
        }
        if (releaseUnconfirmed && releaseError) {
          stderr = `${stderr}\n${releaseError}`.slice(-MAX_CAPTURE);
        }
      }
    }

    leaseManager.releaseAsyncSlot(jobId);

    if (gpuNodeId) {
      const endedAt = Date.now();
      const durationMs = Math.max(0, endedAt - startedAt);
      const cleanRelease = !releaseUnconfirmed;
      const preExecFailed = !executed;
      const procOk = !preExecFailed && cleanRelease && !timedOut && !abortedByNode && exitCode === 0 && !runError;
      const status = releaseUnconfirmed
        ? 'release_unconfirmed'
        : (abortedByNode
          ? 'aborted'
          : (timedOut
            ? 'timeout'
            : (preExecFailed ? 'failed' : (procOk ? 'completed' : 'failed'))));
      settledRecord = {
        jobId,
        nodeId: gpuNodeId,
        label: scrubJobSummary(label || command.slice(0, 60), 120),
        command: scrubJobSummary(command, 1000),
        gpu: gpuCount,
        allocatedDevices: allocated,
        status,
        ok: procOk,
        exitCode: preExecFailed ? (abortedByNode ? 130 : 1) : exitCode,
        timedOut,
        abortedByNode,
        ...(releaseUnconfirmed ? { releaseUnconfirmed: true, error: releaseError } : {}),
        ...(!releaseUnconfirmed && runError ? { error: scrubJobSummary(runError.message || String(runError), 500) } : {}),
        startedAt,
        endedAt,
        durationMs,
        stdoutTail: scrubJobText(stdout, 4000),
        stderrTail: scrubJobText(stderr, 4000),
      };
      settlementResult = await settleGpuJobNode({
        store,
        kernel,
        projectId,
        parentNodeId: nodeId,
        gpuNodeId,
        record: settledRecord,
        cleanRelease,
        releaseError,
        parentAttempt: expectedAttempt,
        parentSessionId: expectedSessionId,
      });
    }

    unregisterJob();
    resolveSettled();
  }

  if (runError) throw runError;
  const persistFailed = settlementResult?.ok !== true;
  const finalOk = !persistFailed && Boolean(settledRecord?.ok);
  const finalStatus = persistFailed
    ? (releaseUnconfirmed ? 'release_unconfirmed' : 'persist_failed')
    : settledRecord.status;
  const persistError = persistFailed
    ? (settlementResult?.error?.message ?? 'Failed to persist OpenSandbox GPU job completion')
    : null;

  return {
    ok: finalOk,
    jobId,
    nodeId: gpuNodeId,
    status: finalStatus,
    persisted: !persistFailed,
    ...(persistError ? { persistError, persistCode: settlementResult?.error?.code ?? 'commit_failed' } : {}),
    exitCode: settledRecord.exitCode,
    timedOut: settledRecord.timedOut,
    abortedByNode: settledRecord.abortedByNode,
    ...(releaseUnconfirmed ? { releaseUnconfirmed: true, error: releaseError } : {}),
    durationMs: settledRecord.durationMs,
    allocatedDevices: allocated,
    devices: allocated,
    isolation: 'opensandbox',
    stdoutTail: settledRecord.stdoutTail,
    stderrTail: settledRecord.stderrTail,
  };
}
