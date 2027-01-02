/**
 * Persistent DAG child node (`kind: 'gpu_job'`) lifecycle and startup
 * reconciliation for on-demand GPU experiments.
 *
 * Design invariants:
 * - Each `gpu_job_run` materializes a visible, independent DAG child node
 *   (`id: gpu-NNNN`, `kind: 'gpu_job'`, `parentId: <workerNodeId>`).
 * - NEVER seals the parent node, NEVER increments experiment `counters.nodes`
 *   or `counters.nextNodeSeq`, and NEVER invokes a second LLM.
 * - Retains `lease`, `resourcesHeld`, and `termination.verifiedClean = false`
 *   whenever process-group stop OR cluster release ACK is unconfirmed.
 * - Never writes stale job records back onto a parent whose attempt/session
 *   has already moved on.
 * - On Host restart, running `gpu_job` nodes transition directly to `failed`
 *   (or remain quarantined if `-pgid` is alive / cluster lease unconfirmed) and
 *   are NEVER requeued to `planned`.
 */
import { LabError } from '../git-engine.js';
import { reportFault } from '../observability/faults.js';
import { clampNodeTitle } from '../titles.js';
import { operationsUnresolved } from '../sandbox-reconciliation.js';
import { captureProcessIdentity, isSystemdScopeInactive, scrubJobSummary, scrubJobText, verifyPersistedGpuJobExited } from './gpu-job-exec.js';

export function isGpuJobNode(node) {
  return Boolean(node && node.kind === 'gpu_job');
}

/**
 * Inspect durable `kind: 'gpu_job'` child nodes belonging to a specific parent
 * attempt/session and return human-readable blockers for any child job that is
 * still running or whose termination/lease release is unconfirmed.
 *
 * Strictly scoped by `(attempt, sessionId)` when present so settled/unrelated
 * prior attempts never falsely block a newer attempt on the same parent node.
 */
export function parentAttemptGpuJobBlockers(
  store,
  projectId,
  parentNodeId,
  { attempt = null, sessionId = null, candidates = null, extraChildIds = null } = {},
) {
  if (!projectId || !parentNodeId) return [];
  const blockers = [];
  let nodes;
  if (Array.isArray(candidates)) {
    nodes = candidates;
  } else if (store && typeof store.childrenOf === 'function') {
    try {
      const direct = store.childrenOf(projectId, parentNodeId) ?? [];
      if (Array.isArray(extraChildIds) && extraChildIds.length > 0 && typeof store.getNode === 'function') {
        const seen = new Set(direct.map((c) => c?.id).filter(Boolean));
        nodes = [...direct];
        for (const extraId of extraChildIds) {
          if (!extraId || seen.has(extraId)) continue;
          const extra = store.getNode(projectId, extraId);
          if (extra) {
            seen.add(extra.id);
            nodes.push(extra);
          }
        }
      } else {
        nodes = direct;
      }
    } catch {
      return ['failed to read project nodes while verifying GPU child jobs'];
    }
  } else if (store && typeof store.listNodes === 'function') {
    try {
      nodes = store.listNodes(projectId, { includeArchived: true }) ?? [];
    } catch {
      return ['failed to read project nodes while verifying GPU child jobs'];
    }
  } else {
    return [];
  }
  for (const child of nodes) {
    if (!child || child.kind !== 'gpu_job') continue;
    const ownerParent = child.parentId ?? child.gpuJob?.parentNodeId ?? null;
    if (ownerParent !== parentNodeId) continue;
    const childAttempt = child.gpuJob?.parentAttempt ?? null;
    const childSession = child.gpuJob?.parentSessionId ?? null;
    if (attempt !== null && attempt !== undefined && childAttempt !== null && childAttempt !== attempt) continue;
    if (sessionId !== null && sessionId !== undefined && childSession !== null && childSession !== sessionId) continue;
    const activeOrUnconfirmed = child.status === 'running'
      || child.termination?.verifiedClean === false
      || child.gpuJob?.killSurvived === true
      || child.gpuJob?.releaseUnconfirmed === true
      || Boolean(child.lease && !(child.lease.state === 'released' && child.lease.verifiedClean === true))
      || Boolean(child.resourcesHeld && Object.keys(child.resourcesHeld).length > 0);
    if (activeOrUnconfirmed) {
      const reason = child.termination?.reason ?? child.error?.code ?? child.gpuJob?.status ?? child.status;
      blockers.push(`on-demand GPU child ${child.id} (${reason}) is still active or cleanup-unconfirmed`);
    }
  }
  return blockers;
}

function nextGpuJobSeqFor(project, nodes) {
  let maxExisting = 0;
  for (const n of nodes ?? []) {
    const m = /^gpu-(\d+)$/.exec(String(n?.id ?? ''));
    if (m) maxExisting = Math.max(maxExisting, Number(m[1]));
  }
  const counterSeq = Number.isInteger(project?.counters?.nextGpuJobSeq) && project.counters.nextGpuJobSeq >= 1
    ? project.counters.nextGpuJobSeq
    : 1;
  return Math.max(counterSeq, maxExisting + 1);
}

/**
 * Commit a brand-new `kind: 'gpu_job'` child node in `running` state before
 * spawning the subprocess. Returns `{ gpuNodeId, node }` or `null` if no
 * `kernel.executor` is wired (minimal unit test fixtures).
 */
export async function createGpuJobNode({
  store,
  kernel,
  projectId,
  parentNodeId,
  jobId,
  label,
  command,
  relCwd = '',
  gpuCount,
  allocatedDevices,
  broker,
  isolation = 'env',
  systemdScope = null,
  devicePolicy = null,
  execution = null,
  git = null,
  currentAttempt = null,
  sessionId = null,
  clusterLease = null,
  timeoutMs,
  deadlineAt,
  startedAt,
  parentAttempt = null,
  parentSessionId = null,
  validateBeforeCommit = null,
}) {
  if (!kernel?.executor || typeof store?.withProjectLock !== 'function') return null;

  const safeCommand = scrubJobSummary(command, 1000);
  const safeLabel = clampNodeTitle(scrubJobSummary(label || safeCommand.slice(0, 80), 120));
  const physicalDevices = (allocatedDevices ?? []).map((id) => Number(id)).filter((n) => Number.isInteger(n) && n >= 0);

  let createdNode = null;
  let effectiveTimeoutMs = timeoutMs;
  let effectiveDeadlineAt = deadlineAt;
  let effectiveStartedAt = startedAt;
  await store.withProjectLock(projectId, async () => {
    await kernel.executor.ensureRecoveredLocked?.(projectId);
    const project = store.getProject(projectId);
    if (!project) throw new LabError('not_found', `unknown project: ${projectId}`, 404);
    const parent = store.getNode(projectId, parentNodeId);
    if (!parent) throw new LabError('not_found', `unknown node: ${parentNodeId}`, 404);
    if (typeof validateBeforeCommit === 'function') {
      const checked = validateBeforeCommit(project, parent);
      if (checked && typeof checked === 'object') {
        if (Number.isFinite(checked.timeoutMs)) effectiveTimeoutMs = checked.timeoutMs;
        if (Number.isFinite(checked.deadlineAt)) effectiveDeadlineAt = checked.deadlineAt;
        if (Number.isFinite(checked.startedAt)) effectiveStartedAt = checked.startedAt;
      }
    }
    const existingNodes = store.listNodes(projectId, { includeArchived: true });
    const seq = nextGpuJobSeqFor(project, existingNodes);
    const gpuNodeId = `gpu-${String(seq).padStart(4, '0')}`;
    const node = {
      id: gpuNodeId,
      projectId,
      kind: 'gpu_job',
      parentId: parentNodeId,
      parentIds: [parentNodeId],
      title: safeLabel || `GPU Job ${gpuNodeId}`,
      prompt: safeCommand,
      status: 'running',
      createdBy: 'gpu-job',
      ...(Number.isInteger(currentAttempt) ? { currentAttempt } : {}),
      ...(typeof sessionId === 'string' && sessionId ? { sessionId } : {}),
      ...(execution && typeof execution === 'object' ? { execution: structuredClone(execution) } : {}),
      ...(git && typeof git === 'object' ? { git: structuredClone(git) } : {}),
      needs: { gpu: gpuCount },
      resourcesHeld: { gpu: gpuCount },
      lease: {
        broker,
        leaseId: clusterLease?.leaseId ?? `${broker === 'opensandbox' ? 'sandbox' : 'local'}-gpujob-${jobId}`,
        resources: { gpu: gpuCount },
        physicalDevices,
        ...(devicePolicy ? { devicePolicy: structuredClone(devicePolicy) } : {}),
        ...(clusterLease?.deviceIds ? { deviceIds: [...clusterLease.deviceIds] } : {}),
        ...(clusterLease?.machineId ? { machineId: clusterLease.machineId } : {}),
        grantedAt: effectiveStartedAt,
      },
      timeboxMs: effectiveTimeoutMs,
      deadlineAt: effectiveDeadlineAt,
      gpuJob: {
        jobId,
        parentNodeId,
        parentAttempt,
        parentSessionId,
        label: safeLabel || safeCommand.slice(0, 60),
        command: safeCommand,
        cwd: relCwd || '',
        gpu: gpuCount,
        allocatedDevices: [...(allocatedDevices ?? [])],
        broker,
        isolation,
        ...(systemdScope ? { systemdScope } : {}),
        leaseId: clusterLease?.leaseId ?? null,
        pgid: null,
        processIdentity: null,
        exitCode: null,
        timedOut: false,
        abortedByNode: false,
        leaseLost: false,
        killSurvived: false,
        releaseUnconfirmed: false,
        durationMs: null,
        stdoutTail: '',
        stderrTail: '',
      },
      timestamps: { createdAt: effectiveStartedAt, startedAt: effectiveStartedAt, lastActivityAt: effectiveStartedAt },
    };
    const counters = {
      ...(project.counters ?? {}),
      nextGpuJobSeq: seq + 1,
    };
    const commit = await store.withWritePermit(() => kernel.executor.commitLocked(projectId, {
      actor: { kind: 'system', id: 'gpu-job' },
      causeId: `gpu_job_start:${jobId}`,
      mutations: [{
        op: 'node.create',
        node,
        counters,
        eventType: 'node/gpu_job_started',
        eventData: {
          jobId,
          nodeId: gpuNodeId,
          parentId: parentNodeId,
          gpu: gpuCount,
          allocatedDevices: [...(allocatedDevices ?? [])],
          broker,
          label: node.gpuJob.label,
        },
      }],
    }));
    if (commit?.ok !== true) {
      throw new LabError(commit?.code ?? 'commit_failed', commit?.message ?? 'Failed to persist gpu_job child node', 409);
    }
    createdNode = store.getNode(projectId, gpuNodeId) ?? node;
  });
  return createdNode
    ? { gpuNodeId: createdNode.id, node: createdNode, timeoutMs: effectiveTimeoutMs, deadlineAt: effectiveDeadlineAt, startedAt: effectiveStartedAt }
    : null;
}

/**
 * Persist the spawned process identity (`bootId + pid + startTime + jobId`)
 * onto the `gpu_job` node for safe, PID-reuse-resistant crash recovery.
 */
export async function recordGpuJobPid({ store, kernel, projectId, gpuNodeId, pid, jobId }) {
  if (!gpuNodeId || !Number.isInteger(pid) || pid <= 0 || !kernel?.executor) return;
  try {
    const identity = await captureProcessIdentity(pid, jobId, gpuNodeId);
    await store.withProjectLock(projectId, async () => {
      const current = store.getNode(projectId, gpuNodeId);
      if (!current || current.kind !== 'gpu_job' || current.status !== 'running') return;
      const next = structuredClone(current);
      next.gpuJob = {
        ...(next.gpuJob ?? {}),
        pgid: pid,
        ...(identity ? { processIdentity: identity } : {}),
      };
      next.timestamps = { ...(next.timestamps ?? {}), lastActivityAt: Date.now() };
      await store.withWritePermit(() => kernel.executor.commitLocked(projectId, {
        actor: { kind: 'system', id: 'gpu-job' },
        causeId: `gpu_job_pid:${gpuNodeId}:${pid}`,
        mutations: [{ op: 'node.put', nodeId: gpuNodeId, node: next }],
      }));
    });
  } catch (fault) {
    reportFault('gpu-job.record-pid', fault, { projectId, gpuNodeId, pid });
  }
}

/**
 * Record physical device allocation onto a running `gpu_job` node once
 * asynchronously granted (e.g. OpenSandbox ephemeral GPU container `renders`).
 */
export async function recordGpuJobAllocation({ store, kernel, projectId, gpuNodeId, allocatedDevices, leaseId = null, jobId }) {
  if (!gpuNodeId || !kernel?.executor) return;
  const allocated = Array.isArray(allocatedDevices) ? allocatedDevices.map((d) => String(d)) : [];
  const physicalDevices = allocated.map((d) => Number(d)).filter((n) => Number.isInteger(n) && n >= 0);
  try {
    await store.withProjectLock(projectId, async () => {
      const current = store.getNode(projectId, gpuNodeId);
      if (!current || current.kind !== 'gpu_job' || current.status !== 'running') return;
      const next = structuredClone(current);
      next.gpuJob = {
        ...(next.gpuJob ?? {}),
        allocatedDevices: allocated,
        ...(leaseId ? { leaseId } : {}),
      };
      if (next.lease) {
        next.lease = {
          ...next.lease,
          physicalDevices,
          ...(leaseId ? { leaseId } : {}),
        };
      }
      next.timestamps = { ...(next.timestamps ?? {}), lastActivityAt: Date.now() };
      await store.withWritePermit(() => kernel.executor.commitLocked(projectId, {
        actor: { kind: 'system', id: 'gpu-job' },
        causeId: `gpu_job_alloc:${gpuNodeId}:${jobId}`,
        mutations: [{ op: 'node.put', nodeId: gpuNodeId, node: next }],
      }));
    });
  } catch (fault) {
    reportFault('gpu-job.record-allocation', fault, { projectId, gpuNodeId, jobId });
  }
}

/**
 * Settle the `gpu_job` child node and (only when parent attempt/session still
 * match) append the bounded summary to `parent.gpuJobs`. Retries boundedly on
 * transient commit failures (`stale_basis`).
 */
export async function settleGpuJobNode({
  store,
  kernel,
  projectId,
  parentNodeId,
  gpuNodeId = null,
  record,
  cleanRelease,
  releaseError = null,
  parentAttempt = null,
  parentSessionId = null,
}) {
  if (!kernel?.executor || typeof store?.withProjectLock !== 'function') return { ok: true };

  const safeRecord = {
    ...record,
    ...(gpuNodeId ? { nodeId: gpuNodeId } : {}),
    label: scrubJobSummary(record.label, 120),
    command: scrubJobSummary(record.command, 1000),
    stdoutTail: scrubJobText(record.stdoutTail, 4000),
    stderrTail: scrubJobText(record.stderrTail, 4000),
  };

  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      let commitResult = null;
      await store.withProjectLock(projectId, async () => {
        await kernel.executor.ensureRecoveredLocked?.(projectId);
        const mutations = [];

        if (gpuNodeId) {
          const currentGpu = store.getNode(projectId, gpuNodeId);
          if (currentGpu && currentGpu.kind === 'gpu_job') {
            const nextGpu = structuredClone(currentGpu);
            const terminalStatus = !cleanRelease
              ? 'failed'
              : (safeRecord.abortedByNode ? 'cancelled' : (safeRecord.ok ? 'completed' : 'failed'));
            nextGpu.status = terminalStatus;
            nextGpu.gpuJob = {
              ...(nextGpu.gpuJob ?? {}),
              allocatedDevices: Array.isArray(safeRecord.allocatedDevices)
                ? [...safeRecord.allocatedDevices]
                : (nextGpu.gpuJob?.allocatedDevices ?? []),
              exitCode: safeRecord.exitCode,
              timedOut: Boolean(safeRecord.timedOut),
              abortedByNode: Boolean(safeRecord.abortedByNode),
              leaseLost: Boolean(safeRecord.leaseLost),
              killSurvived: Boolean(safeRecord.killSurvived),
              releaseUnconfirmed: Boolean(safeRecord.releaseUnconfirmed),
              durationMs: safeRecord.durationMs,
              stdoutTail: safeRecord.stdoutTail,
              stderrTail: safeRecord.stderrTail,
              status: safeRecord.status,
              ...(releaseError ? { releaseError: scrubJobSummary(releaseError, 500) } : {}),
            };
            nextGpu.timestamps = {
              ...(nextGpu.timestamps ?? {}),
              completedAt: safeRecord.endedAt,
              finishedAt: safeRecord.endedAt,
              lastActivityAt: safeRecord.endedAt,
            };
            if (cleanRelease) {
              delete nextGpu.lease;
              delete nextGpu.resourcesHeld;
              nextGpu.termination = { verifiedClean: true, at: safeRecord.endedAt };
              if (terminalStatus === 'failed') {
                nextGpu.error = {
                  code: safeRecord.leaseLost ? 'gpu_lease_lost' : (safeRecord.timedOut ? 'gpu_job_timeout' : 'gpu_job_failed'),
                  message: safeRecord.error || `GPU job exited with status ${safeRecord.status} (code=${safeRecord.exitCode})`,
                };
              }
            } else {
              // Keep lease + resourcesHeld intact so capacity & recovery know GPUs are still occupied!
              const isSandboxJob = nextGpu.gpuJob?.broker === 'opensandbox' || nextGpu.sandbox?.backend === 'opensandbox';
              const reason = safeRecord.killSurvived
                ? 'sigkill_survived'
                : (isSandboxJob ? 'sandbox_release_unconfirmed' : 'cluster_release_unconfirmed');
              const msg = safeRecord.error || releaseError || `GPU job cleanup unconfirmed (${reason})`;
              nextGpu.termination = { verifiedClean: false, reason, error: scrubJobSummary(msg, 500), at: safeRecord.endedAt };
              nextGpu.error = { code: reason, message: scrubJobSummary(msg, 500) };
            }
            mutations.push({
              op: 'node.put',
              nodeId: gpuNodeId,
              node: nextGpu,
              eventType: 'node/gpu_job_finished',
              eventData: {
                jobId: safeRecord.jobId,
                nodeId: gpuNodeId,
                parentId: parentNodeId,
                status: safeRecord.status,
                nodeStatus: terminalStatus,
                exitCode: safeRecord.exitCode,
                timedOut: Boolean(safeRecord.timedOut),
                abortedByNode: Boolean(safeRecord.abortedByNode),
                cleanRelease: Boolean(cleanRelease),
                durationMs: safeRecord.durationMs,
                allocatedDevices: safeRecord.allocatedDevices,
              },
            });
          }
        }

        // Only append summary onto parent.gpuJobs when parent still belongs to
        // the SAME attempt and session — never contaminate a newer attempt!
        const freshParent = store.getNode(projectId, parentNodeId);
        const sameAttempt = parentAttempt === null || (freshParent?.currentAttempt ?? null) === parentAttempt;
        const sameSession = parentSessionId === null || (freshParent?.sessionId ?? null) === parentSessionId;
        if (freshParent && sameAttempt && sameSession) {
          const nextParent = structuredClone(freshParent);
          nextParent.gpuJobs = [...(Array.isArray(nextParent.gpuJobs) ? nextParent.gpuJobs : []), safeRecord].slice(-20);
          nextParent.timestamps = { ...(nextParent.timestamps ?? {}), lastActivityAt: safeRecord.endedAt };
          mutations.push({
            op: 'node.put',
            nodeId: parentNodeId,
            node: nextParent,
            ...(!gpuNodeId ? {
              eventType: 'node/gpu_job_finished',
              eventData: {
                jobId: safeRecord.jobId,
                status: safeRecord.status,
                exitCode: safeRecord.exitCode,
                timedOut: Boolean(safeRecord.timedOut),
                abortedByNode: Boolean(safeRecord.abortedByNode),
                cleanRelease: Boolean(cleanRelease),
                durationMs: safeRecord.durationMs,
                allocatedDevices: safeRecord.allocatedDevices,
              },
            } : {}),
          });
        }

        if (mutations.length === 0) {
          commitResult = { ok: true };
          return;
        }
        commitResult = await store.withWritePermit(() => kernel.executor.commitLocked(projectId, {
          actor: { kind: 'system', id: 'gpu-job' },
          causeId: `gpu_job:${safeRecord.jobId}`,
          mutations,
        }));
      });

      if (commitResult?.ok === true) return { ok: true };
      lastError = new LabError(commitResult?.code ?? 'commit_failed', commitResult?.message ?? 'gpu_job settlement commit failed', 409);
      if (commitResult?.code !== 'stale_basis') break;
    } catch (fault) {
      lastError = fault;
      if (fault?.code !== 'stale_basis') break;
    }
  }
  if (lastError) reportFault('gpu-job.persist', lastError, { projectId, parentNodeId, gpuNodeId, jobId: safeRecord.jobId });
  return { ok: false, error: lastError };
}

/**
 * Clear an unconfirmed cluster release hold on a `gpu_job` node once a
 * background retry receives a confirmed release ACK.
 */
export async function clearGpuJobReleaseHold({ store, kernel, projectId, gpuNodeId, leaseId }) {
  if (!kernel?.executor || !gpuNodeId) return { ok: true };
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      let outcome = { ok: true };
      await store.withProjectLock(projectId, async () => {
        await kernel.executor.ensureRecoveredLocked?.(projectId);
        const current = store.getNode(projectId, gpuNodeId);
        if (!current || current.kind !== 'gpu_job') return;
        if (current.lease?.leaseId && leaseId && current.lease.leaseId !== leaseId) return;
        if (current.gpuJob?.killSurvived === true) return;
        const next = structuredClone(current);
        delete next.lease;
        delete next.resourcesHeld;
        next.gpuJob = { ...(next.gpuJob ?? {}), releaseUnconfirmed: false };
        delete next.gpuJob.releaseError;
        next.termination = { verifiedClean: true, at: Date.now(), reason: 'cluster_release_retry_confirmed' };
        next.timestamps = { ...(next.timestamps ?? {}), lastActivityAt: Date.now() };
        const commitResult = await store.withWritePermit(() => kernel.executor.commitLocked(projectId, {
          actor: { kind: 'system', id: 'gpu-job' },
          causeId: `gpu_job_release_confirmed:${gpuNodeId}`,
          mutations: [{
            op: 'node.put',
            nodeId: gpuNodeId,
            node: next,
            eventType: 'node/gpu_job_released',
            eventData: { nodeId: gpuNodeId, leaseId },
          }],
        }));
        if (commitResult?.ok !== true) {
          outcome = {
            ok: false,
            code: commitResult?.code ?? 'commit_failed',
            error: new LabError(commitResult?.code ?? 'commit_failed', commitResult?.message ?? 'clearGpuJobReleaseHold commit failed', 409),
          };
        }
      });
      if (outcome.ok) return { ok: true };
      lastError = outcome.error;
      if (outcome.code !== 'stale_basis') break;
    } catch (fault) {
      lastError = fault;
      if (fault?.code !== 'stale_basis') break;
    }
  }
  if (lastError) reportFault('gpu-job.clear-release-hold', lastError, { projectId, gpuNodeId, leaseId });
  return { ok: false, error: lastError };
}

/**
 * Read-only Host startup reconciliation for a `kind: 'gpu_job'` child node.
 * NEVER sends signals to a persisted numeric PID (guards against PID reuse),
 * NEVER requeues a `gpu_job` to `planned`, and fails closed (retaining `lease`
 * + `resourcesHeld` + `termination.verifiedClean = false`) whenever process
 * exit or cluster lease release cannot be positively verified.
 */
export async function reconcileGpuJobNode(
  node,
  now = Date.now(),
  { verifyExited = verifyPersistedGpuJobExited, verifyScopeInactive = isSystemdScopeInactive } = {},
) {
  if (!node || node.kind !== 'gpu_job') return null;
  if (node.status !== 'running') return null;

  const next = structuredClone(node);
  next.status = 'failed';
  next.timestamps = { ...(next.timestamps ?? {}), completedAt: now, finishedAt: now, lastActivityAt: now };

  const isSandboxJob = next.sandbox?.backend === 'opensandbox' || next.gpuJob?.broker === 'opensandbox';
  if (isSandboxJob) {
    if (next.sandbox?.operations && typeof next.sandbox.operations === 'object') {
      for (const row of Object.values(next.sandbox.operations)) {
        if (row && (row.state === 'intent' || row.state === 'inProgress')) {
          row.state = 'unknown';
          row.finishedAt = now;
          row.errorCode = 'HOST_RESTART';
        }
      }
    }
    const sandboxClean = Boolean(
      next.sandbox
      && next.sandbox.verifiedClean === true
      && ['released', 'noCapacity'].includes(next.sandbox.state)
      && next.sandbox.cancelRequested !== true
      && !operationsUnresolved(next),
    );
    if (sandboxClean) {
      delete next.lease;
      delete next.resourcesHeld;
      next.termination = { verifiedClean: true, reason: 'restart_sandbox_verified_clean', reconciledAfterRestart: true, at: now };
      next.gpuJob = { ...(next.gpuJob ?? {}), status: 'failed' };
      next.error = { code: 'host_restarted', message: 'Host restarted while OpenSandbox GPU job was running; ephemeral container was already verified released.' };
    } else {
      next.termination = { verifiedClean: false, reason: 'restart_sandbox_release_unconfirmed', reconciledAfterRestart: true, at: now };
      next.gpuJob = { ...(next.gpuJob ?? {}), status: 'release_unconfirmed', releaseUnconfirmed: true };
      next.error = {
        code: 'restart_sandbox_release_unconfirmed',
        message: 'Host restarted while OpenSandbox ephemeral GPU container was active; container release must be confirmed before freeing GPUs.',
      };
    }
    return next;
  }

  const isCluster = node.lease?.broker === 'cluster' || node.gpuJob?.broker === 'cluster';
  const check = await verifyExited(node.gpuJob?.processIdentity ?? null);
  const scopeName = typeof node.gpuJob?.systemdScope === 'string' && node.gpuJob.systemdScope
    ? node.gpuJob.systemdScope
    : null;
  const scopeCheck = scopeName ? await verifyScopeInactive(scopeName) : { inactive: true, reason: 'no_scope' };
  const locallyDead = check?.verifiedExited === true && scopeCheck?.inactive === true;
  const localFailureReason = check?.verifiedExited !== true
    ? (check?.reason ?? 'unverified_process')
    : (scopeCheck?.reason ?? 'unverified_scope');

  if (isCluster || !locallyDead) {
    const reason = isCluster
      ? (locallyDead ? 'restart_cluster_release_unconfirmed' : `restart_${localFailureReason}`)
      : `restart_${localFailureReason}`;
    next.termination = { verifiedClean: false, reason, reconciledAfterRestart: true, at: now };
    next.gpuJob = {
      ...(next.gpuJob ?? {}),
      status: isCluster && locallyDead ? 'release_unconfirmed' : 'unverified_restart',
      ...(isCluster ? { releaseUnconfirmed: true } : {}),
    };
    next.error = {
      code: reason,
      message: isCluster && locallyDead
        ? 'Host restarted while cluster GPU job lease was active; lease remains held until release is confirmed.'
        : `Host restarted and GPU job process/cgroup exit could not be positively verified (${localFailureReason}); devices remain held without signalling an unverified PID.`,
    };
  } else {
    delete next.lease;
    delete next.resourcesHeld;
    next.termination = { verifiedClean: true, reason: `restart_${check.reason}`, reconciledAfterRestart: true, at: now };
    next.gpuJob = { ...(next.gpuJob ?? {}), status: 'failed' };
    next.error = { code: 'host_restarted', message: 'Host restarted while on-demand GPU job was running; prior process verified exited.' };
  }
  return next;
}
