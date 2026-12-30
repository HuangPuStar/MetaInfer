/** Host-owned sandbox lifecycle. All durable writes cross the kernel; there is no local runner. */
import { randomUUID } from 'node:crypto';
import { attemptKey as keyOf, applyUsage, closeAttempt, deadlinePassed, isTerminal, lifecycleFault,
  notifyTerminal, openAttempt, sameOwner, scopeOf, settleAttempt, stopStatus } from './runtime/attempt-lifecycle.js';
import { ACTIVITY_WRITE_INTERVAL_MS, DEFAULT_EXPERIMENT_STALL_MS, DEFAULT_LIVELOCK_WINDOW_MS, experimentAttemptStalled, isTurnActivityEvent, turnIdOf } from './runtime/activity.js';
import { createWorkerLivelockDetector, createWorkerStepGuard, deliverWorkerStepWarning } from './runtime/worker-guards.js';
import { isDeepStrictEqual } from 'node:util';
import { sandboxAdmissionBlock, unusedSandboxPermit } from './sandbox-state.js';
import { cleanupCandidate, reviewedRelease } from './sandbox-reconciliation.js';
import { isAutoGenerationCurrent } from './dispatch/project-request.js';
import { isDispatchableClass } from './kernel/priority.js';
import { isRunnableNode } from './kernel/runnable.js';
import { startActivation } from './subagent-compat.js';
import { supportsOnDemandGpu } from './execution.js';
import { buildDecoupledGpuInstructions, DEFAULT_WORKER_PREFIX, WORKER_RULES } from './prompts.js';
import { parentAttemptGpuJobBlockers } from './runtime/gpu-job-node.js';
import { DEFAULT_GPU_JOB_SETTLE_WAIT_MS } from './runtime/gpu-job-exec.js';
import { isTransientRemoteError } from './runtime/remote-orphan-tracker.js';

const clone = value => structuredClone(value);
const uncertain = binding => Object.values(binding?.operations ?? {}).some(row => row?.state !== 'completed');
const SELF_CLEANUP_HOLD_CODES = new Set([
  'ADMISSION_RELEASE_UNCONFIRMED',
  'CLEANUP_UNRESOLVED',
  'CLEANUP_UNKNOWN',
  'NO_CLEANUP_PROOF',
]);
function isSelfCleanupHold(hold) {
  if (!hold || typeof hold !== 'object') return false;
  if (!SELF_CLEANUP_HOLD_CODES.has(hold.code)) return false;
  if (hold.reason !== undefined && hold.reason !== 'sandbox_held') return false;
  // Require explicit self-ownership (`by === 'sandbox-runtime'`), except for the
  // bare legacy shorthand `{ code: 'CLEANUP_UNRESOLVED' }` that carries neither
  // `by` nor `reason`. Any hold with a foreign `by` (e.g. 'operator') or a
  // `reason: 'sandbox_held'` without `by === 'sandbox-runtime'` stays preserved.
  if (hold.by !== undefined) return hold.by === 'sandbox-runtime';
  return hold.reason === undefined;
}
function check(value, message) {
  if (!value) { const error = new Error(message); error.code = 'SANDBOX_SCOPE'; throw error; }
}
async function boundedDispose(activation) {
  if (!activation?.dispose) return;
  let timer;
  try { await Promise.race([Promise.resolve().then(() => activation.dispose()), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Sandbox disposal timed out')), 2000); })]); }
  catch (error) { lifecycleFault('sandbox-handle', error); }
  finally { clearTimeout(timer); }
}

export function createSandboxRuntime({ ctx, store, kernel, git, backend, admission, worker, onTerminated, getGpuJobRunner = null, clock = Date.now }) {
  check(kernel?.executor && store?.withProjectLock && store?.withWritePermit, 'Sandbox runtime requires the kernel and project lock.');
  const active = new Map();
  const activityWrites = new Map();
  let disposed = false, ticking = false, pumping = false;
  // Orphan-binding release sweep (P4, j20r1n08): a terminal node whose cleanup
  // could not prove the container gone (bridge RPC error, CLEANUP_UNRESOLVED,
  // or a reload that dropped the in-memory entry) used to be forgotten with an
  // unclean binding — nothing ever re-drove the release, so the physical
  // container kept running on its GPU card for hours (E0 n-0064 executed 40
  // min past completion; E5 n-0086 kept running after the auto_stop cancel).
  // Release is idempotent and owner-CASed, so the Host can re-drive it from
  // the node's recorded binding alone.
  const orphanRelease = new Map(); // key -> { nextAt, fails, lastError }
  const ORPHAN_SCAN_MS = 30_000, ORPHAN_GRACE_MS = 60_000;
  let orphanScanAt = -Infinity;
  const isSandbox = node => Boolean(backend.isSandbox(node));
  function snapshot(projectId, nodeId) {
    const project = clone(store.getProject(projectId)), node = clone(store.getNode(projectId, nodeId));
    check(project && node && node.projectId === projectId && node.id === nodeId, 'Sandbox owner no longer exists.');
    return { project, node };
  }
  function own(entry, released = false) {
    const current = snapshot(entry.projectId, entry.nodeId), n = current.node;
    if (entry.recovering) check(!active.has(entry.key) && isTerminal(n.status), 'Sandbox recovery replaced by a live owner.');
    check(sameOwner(n, entry.owner, released), 'Sandbox reservation owner changed.');
    if (entry.bindingId) check(n.sandbox?.bindingId === entry.bindingId, 'Sandbox binding owner changed.');
    return current;
  }
  function running(entry, enforceDeadline = true) {
    const current = own(entry);
    check(!entry.controller.signal.aborted && current.node.status === 'running', 'Sandbox attempt is no longer running.');
    if (enforceDeadline) check(!deadlinePassed(current.node, entry.deadlineAt, clock()), 'Sandbox fixed deadline elapsed.');
    return current;
  }
  async function change(entry, event, update) {
    const expectedStatus = own(entry).node.status, expectedPhase = entry.phase;
    return store.withProjectLock(entry.projectId, async () => {
      const { project, node } = own(entry), next = clone(node);
      check(node.status === expectedStatus && entry.phase === expectedPhase, 'Sandbox lifecycle changed while waiting for the project lock.');
      update(next, project);
      let mutations;
      if (next.status !== node.status || event === 'node/sandbox_usage') {
        // node.transition consumes claim and forbids running->planned; a clean queue must retain its envelope claim.
        // node/sandbox_usage uses node.put so the kernel atomically accumulates deltaTokens/deltaCost into project.counters.
        mutations = [{ op: 'node.put', nodeId: node.id, node: next, eventType: event }];
      } else {
        const set = {}, unset = [];
        for (const field of new Set([...Object.keys(node), ...Object.keys(next)])) {
          if (['id', 'rev', 'claim'].includes(field) || isDeepStrictEqual(node[field], next[field])) continue;
          if (Object.hasOwn(next, field)) set[field] = next[field]; else unset.push(field);
        }
        check(!next.claim || isDeepStrictEqual(next.claim, node.claim), 'Runtime cannot replace a dispatch claim.');
        mutations = [...(node.claim && !next.claim ? [{ op: 'node.releaseClaim', nodeId: node.id, decisionId: node.claim.decisionId, reason: 'sandbox_clean' }] : []),
          { op: 'node.update', nodeId: node.id, set, unset, eventType: event }];
      }
      const result = await store.withWritePermit(() => kernel.executor.commitLocked(project.id, {
        actor: { kind: 'system', id: 'sandbox-runtime' }, causeId: `${node.id}-a${entry.attempt ?? 0}`,
        expectedProjectRevision: project.revision, basis: node.rev, mutations,
      }));
      check(result?.ok === true, result?.message ?? 'Sandbox lifecycle commit rejected.');
      return snapshot(entry.projectId, entry.nodeId);
    });
  }
  function response(entry, status, fields = {}) {
    return { node: clone(store.getNode(entry.projectId, entry.nodeId)), revision: store.getProject(entry.projectId)?.revision ?? null,
      startOutcome: { status, attempt: entry.attempt ?? 0, sessionId: entry.sessionId ?? null, ...(status === 'held' ? { retryable: false } : {}), ...fields } };
  }
  function forget(entry) { if (active.get(entry.key) === entry) { active.delete(entry.key); activityWrites.delete(entry.key); } }
  const SANDBOX_TERMINAL_USAGE_TIMEOUT_MS = 150;
  const SANDBOX_USAGE_PENDING = Symbol('sandbox_usage_pending');

  function hasSandboxMeasuredTokens(usage) {
    if (!usage || typeof usage !== 'object') return false;
    return (Number(usage.totalTokens) || 0) > 0
      || (Number(usage.inputTokens) || 0) > 0
      || (Number(usage.outputTokens) || 0) > 0;
  }

  async function reconcileLateSandboxUsage(entry, expectedAttempt, expectedSessionId, usage) {
    if (disposed || !hasSandboxMeasuredTokens(usage)) return false;
    for (let attemptIdx = 0; attemptIdx < 3; attemptIdx += 1) {
      const outcome = await store.withProjectLock(entry.projectId, async () => {
        if (disposed) return 'aborted';
        const project = clone(store.getProject(entry.projectId));
        const node = clone(store.getNode(entry.projectId, entry.nodeId));
        if (!project || !node || !isTerminal(node.status)) return 'stale_owner';
        if ((node.currentAttempt ?? 0) !== expectedAttempt || node.sessionId !== expectedSessionId) return 'stale_owner';
        const attempt = node.attempts?.at(-1);
        if (attempt && attempt.sessionId === expectedSessionId && attempt.usage) {
          const prevTotal = Number(attempt.usage.totalTokens ?? 0) || 0;
          const nextTotal = Number(usage.totalTokens ?? 0) || 0;
          if (prevTotal >= nextTotal) return 'already_recorded';
        }
        const next = clone(node);
        applySandboxUsage(project, next, usage);
        const res = await store.withWritePermit(() => kernel.executor.commitLocked(project.id, {
          actor: { kind: 'system', id: 'sandbox-runtime' },
          causeId: `${node.id}-a${expectedAttempt}:usage`,
          expectedProjectRevision: project.revision,
          basis: node.rev,
          mutations: [{ op: 'node.put', nodeId: node.id, node: next, eventType: 'node/sandbox_usage' }],
        }));
        if (res?.ok === true) return 'reconciled';
        return res?.code === 'stale_basis' ? 'retryable' : 'failed';
      });
      if (outcome !== 'retryable') return outcome === 'reconciled' || outcome === 'already_recorded';
    }
    return false;
  }

  function attachLateSandboxUsage(entry) {
    if (!entry.usagePromise || entry.lateUsageAttached) return;
    entry.lateUsageAttached = true;
    const expectedAttempt = entry.attempt ?? entry.owner?.currentAttempt ?? 0;
    const expectedSessionId = entry.sessionId ?? entry.owner?.sessionId ?? null;
    entry.usagePromise.then(async (lateUsage) => {
      try { await (entry.terminating ?? entry.cleanup); } catch {}
      if (disposed || !lateUsage || typeof lateUsage !== 'object') return;
      try {
        await reconcileLateSandboxUsage(entry, expectedAttempt, expectedSessionId, lateUsage);
      } catch (error) {
        lifecycleFault('sandbox-late-usage', error, entry);
      }
    }).catch((error) => lifecycleFault('sandbox-late-usage', error, entry));
  }

  async function safeSandboxUsage(entry, { bounded = false } = {}) {
    if (!entry.workerStarted || !entry.sessionId || typeof worker?.usage !== 'function') return null;
    const readPromise = entry.usagePromise ?? (entry.usagePromise = Promise.resolve().then(() => worker.usage(entry.sessionId)).then(
      (measured) => (measured && typeof measured === 'object' ? measured : null),
      (error) => { lifecycleFault('sandbox-usage', error, entry); return null; },
    ));
    if (!bounded) return await readPromise;
    let timer;
    try {
      const outcome = await Promise.race([
        readPromise,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(SANDBOX_USAGE_PENDING), SANDBOX_TERMINAL_USAGE_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
      if (outcome === SANDBOX_USAGE_PENDING) {
        attachLateSandboxUsage(entry);
        return null;
      }
      return outcome;
    } finally {
      clearTimeout(timer);
    }
  }
  function applySandboxUsage(project, node, usage) {
    if (!usage || typeof usage !== 'object') return;
    const attempt = node.attempts?.at(-1);
    if (attempt && attempt.sessionId === node.sessionId && attempt.usage) {
      const prevTotal = Number(attempt.usage.totalTokens ?? 0) || 0;
      const nextTotal = Number(usage.totalTokens ?? 0) || 0;
      if (prevTotal >= nextTotal) return;
    }
    applyUsage(project, node, usage);
  }
  function endAttempt(node, status, stopReason) {
    closeAttempt(node, status, stopReason, clock());
  }
  async function hold(entry, code) {
    try {
      const current = own(entry).node;
      if (current.dispatchHold && !isSelfCleanupHold(current.dispatchHold)) return;
      await change(entry, 'node/sandbox_held', n => {
        if (n.dispatchHold && !isSelfCleanupHold(n.dispatchHold)) return;
        n.dispatchHold = { untilMs: null, reason: 'sandbox_held', by: 'sandbox-runtime', code };
      });
    } catch (error) { lifecycleFault('sandbox-hold', error, entry); }
  }
  function bindingClean(binding) {
    return binding?.verifiedClean === true && ['released', 'noCapacity'].includes(binding.state)
      && binding.cancelRequested !== true && !uncertain(binding);
  }
  function cleanForSettlement(node) {
    return bindingClean(node.sandbox) || reviewedRelease(node);
  }
  function matchesBinding(binding, entry) {
    return binding && binding.bindingId === entry.bindingId && binding.sessionId === entry.sessionId
      && binding.attempt === entry.attempt && binding.profile === entry.execution.sandboxProfile
      && (binding.nodeId === undefined || binding.nodeId === entry.nodeId)
      && (binding.projectId === undefined || binding.projectId === entry.projectId);
  }
  async function physical(entry) {
    const gpuRunner = typeof getGpuJobRunner === 'function' ? getGpuJobRunner() : null;
    if (!entry.recovering && gpuRunner) {
      try { gpuRunner.abortNodeJobs?.(entry.projectId, entry.nodeId); } catch (error) { lifecycleFault('sandbox-gpu-abort', error, entry); }
      if (typeof gpuRunner.waitNodeJobsSettled === 'function') {
        try {
          const waitBudgetMs = Math.max(DEFAULT_GPU_JOB_SETTLE_WAIT_MS, Number(gpuRunner.settleWaitMs) || 0);
          const settled = await gpuRunner.waitNodeJobsSettled(entry.projectId, entry.nodeId, waitBudgetMs);
          if (settled?.settled !== true) return { verifiedClean: false, code: 'GPU_JOB_CHILD_UNSETTLED' };
        } catch (error) {
          lifecycleFault('sandbox-gpu-wait', error, entry);
          return { verifiedClean: false, code: 'GPU_JOB_CHILD_UNSETTLED' };
        }
      }
    }
    const childBlockers = parentAttemptGpuJobBlockers(store, entry.projectId, entry.nodeId, {
      attempt: entry.attempt ?? null,
      sessionId: entry.sessionId ?? null,
    });
    if (childBlockers.length > 0) {
      return { verifiedClean: false, code: 'GPU_JOB_CHILD_UNSETTLED' };
    }
    const current = own(entry), binding = current.node.sandbox, proof = current.node.hostBudgetCleanup;
    // An absent binding is never proof. A live positive boundary or an exact
    // earlier durable before-acquire receipt can settle an unused local permit.
    const noAcquire = (!binding || cleanForSettlement(current.node)) && !entry.effectUnconfirmed
      && ((!entry.recovering && entry.acquireStarted === false)
        || (entry.recovering && proof?.phase === 'before-acquire' && proof.verifiedClean === true
          && proof.attempt === (entry.attempt ?? 0) && proof.sessionId === entry.sessionId
          && proof.leaseId === entry.lease?.leaseId && Boolean(proof.leaseId)));
    let released = null;
    if (!noAcquire) {
      if (!binding || binding.attempt !== entry.attempt || binding.sessionId !== entry.sessionId) {
        return { verifiedClean: false, code: 'NO_CLEANUP_PROOF' };
      }
      entry.bindingId ??= binding.bindingId;
      if (!matchesBinding(binding, entry)) return { verifiedClean: false, code: 'NO_CLEANUP_PROOF' };
      if (!cleanForSettlement(current.node)) {
        // Releasing the container must never erase an unknown prior command.
        if (entry.recovering && binding.verifiedClean && uncertain(binding)) return { verifiedClean: false, code: 'CLEANUP_UNRESOLVED' };
        released = await backend.release(current.project, current.node);
        const latest = own(entry).node.sandbox;
        if (released?.verifiedClean !== true || !matchesBinding(latest, entry) || uncertain(latest)) {
          return { verifiedClean: false, code: 'CLEANUP_UNRESOLVED' };
        }
        if (!bindingClean(latest) && (!entry.recovering || !matchesBinding(released.binding, entry)
          || !bindingClean(released.binding) || !isDeepStrictEqual(latest, binding))) {
          return { verifiedClean: false, code: 'CLEANUP_UNRESOLVED' };
        }
      }
    }
    await change(entry, 'node/sandbox_physically_clean', n => {
      if (noAcquire) {
        check((entry.recovering || entry.acquireStarted === false) && isDeepStrictEqual(n.sandbox, binding), 'Acquire boundary changed.');
        if (n.sandbox && n.sandbox.attempt !== n.currentAttempt) delete n.sandbox;
        if (entry.rechecking) {
          check(unusedSandboxPermit(n) && n.rev === entry.recheckRev && n.sandboxGate?.code === 'PREFLIGHT_BLOCKED',
            'Preflight gate changed during operator recheck.');
          delete n.resourceWait;
        }
        n.hostBudgetCleanup = { phase: 'before-acquire', leaseId: entry.lease.leaseId,
          ...(entry.rechecking ? { rechecked:true } : {}),
          attempt: n.currentAttempt ?? 0, sessionId: n.sessionId, verifiedClean: true, at: clock() };
      } else {
        if (!bindingClean(n.sandbox) && entry.recovering && isDeepStrictEqual(n.sandbox, binding)
            && matchesBinding(released?.binding, entry) && bindingClean(released.binding) && !uncertain(n.sandbox)) {
          // Persist only the physical ACK, retaining the Host's operation ledger.
          n.sandbox = { ...n.sandbox, state: 'released', verifiedClean: true, cancelRequested: false };
        }
        check(matchesBinding(n.sandbox, entry) && cleanForSettlement(n), 'No fresh physical release proof.');
      }
      if (n.dispatchHold && !isSelfCleanupHold(n.dispatchHold)) return;
      delete n.resourcesHeld; n.deadlineAt = null;
      if (isSelfCleanupHold(n.dispatchHold)) delete n.dispatchHold;
      delete n.sandboxGate;
      if (n.termination) n.termination.verifiedClean = true;
    });
    return { verifiedClean: true, noAcquire };
  }
  function cleanup(entry) {
    if (entry.cleanup) return entry.cleanup;
    entry.cleanup = settleAttempt(entry, {
      own: released => own(entry, released),
      physical: () => physical(entry),
      release: () => entry.lease ? admission.release(entry.projectId, clone(entry.lease)) : { released: true },
      commit: async ({ clean }) => {
        if (!clean || (!entry.lease && !entry.claim)) return;
        await change(entry, 'node/sandbox_released', n => {
          check(!n.sandbox || cleanForSettlement(n), 'Physical cleanup no longer confirmed.');
          delete n.admission; delete n.claim;
        });
      },
      finalize: () => {
        const current = own(entry, true).node;
        if (entry.recovering && !current.hostBudgetReservation) return { released: true };
        if (!admission.finalize) return { released: !current.hostBudgetReservation };
        return admission.finalize(entry.projectId, entry.nodeId, clone(entry.lease));
      },
      hold: code => hold(entry, code),
    }).catch(async error => {
      lifecycleFault('sandbox-cleanup', error, entry);
      await hold(entry, 'CLEANUP_UNKNOWN');
      return { released: false, held: true, reason: 'CLEANUP_UNKNOWN' };
    });
    return entry.cleanup;
  }
  async function settle(entry) {
    const result = await cleanup(entry);
    if (result.released) notifyTerminal(store, entry, onTerminated);
    return result;
  }
  async function releaseHandles(entry) {
    const activation = entry.activation;
    entry.activation = null;
    await boundedDispose(activation);
    if (entry.anchor) {
      entry.anchor = null;
      try { await worker.releaseAnchor(clone(entry.anchorNode)); } catch (error) { lifecycleFault('sandbox-anchor', error, entry); }
    }
  }
  async function terminateEntry(entry, kind, payload = {}) {
    if (entry.terminating) return entry.terminating;
    let current;
    try { current = own(entry); } catch (error) {
      try { current = own(entry, true); } catch (stale) { lifecycleFault('sandbox-stop-owner', stale, entry); }
    }
    if (current && !['planned', 'running'].includes(current.node.status)) return kind === 'dispose' ? entry.done ?? null : null;
    if (Number.isInteger(payload.expectedRevision)) check(snapshot(entry.projectId, entry.nodeId).project.revision === payload.expectedRevision, 'Cancellation revision changed.');
    const priorPhase = entry.phase;
    entry.terminating = (async () => {
      let accepted = false, stale = false;
      try {
        await change(entry, 'node/sandbox_terminated', (n, project) => {
          check(['planned', 'running'].includes(n.status), 'Sandbox attempt is already terminal.');
          if (Number.isInteger(payload.expectedRevision)) check(project.revision === payload.expectedRevision, 'Cancellation revision changed.');
          entry.phase = 'terminating';
          n.status = stopStatus(kind);
          n.error = { code: payload.code ?? kind, message: String(payload.message ?? kind).slice(0, 2000) };
          n.termination = { kind, requestedAt: clock(), verifiedClean: false };
          if (entry.acquireStarted && n.sandbox?.attempt === entry.attempt && n.sandbox.sessionId === entry.sessionId) n.sandbox.cancelRequested = true;
          delete n.resourceWait;
          if (priorPhase === 'preflight') n.timestamps = { ...n.timestamps, completedAt: clock() };
          else endAttempt(n, n.status, kind === 'cancel' ? 'cancelled' : kind);
        });
        accepted = true;
        entry.controller.abort();
        try { getGpuJobRunner?.()?.abortNodeJobs?.(entry.projectId, entry.nodeId); } catch (error) { lifecycleFault('sandbox-gpu-abort', error, entry); }
        await releaseHandles(entry);
        if (priorPhase !== 'preflight' && entry.workerStarted) {
          const usage = await safeSandboxUsage(entry, { bounded: true });
          const hasTokens = usage && (
            (Number(usage.totalTokens) || 0) > 0
            || (Number(usage.inputTokens) || 0) > 0
            || (Number(usage.outputTokens) || 0) > 0
          );
          if (hasTokens) {
            try {
              await change(entry, 'node/sandbox_usage', (n, project) => {
                applySandboxUsage(project, n, usage);
              });
            } catch (usageError) {
              lifecycleFault('sandbox-usage-commit', usageError, entry);
            }
          }
        }
        await settle(entry);
      } catch (error) {
        try { own(entry); } catch (ownerError) { lifecycleFault('sandbox-terminated-owner', ownerError, entry); stale = true; }
        if (!accepted && !stale) { entry.phase = priorPhase; entry.terminating = null; }
        throw error;
      } finally {
        if (accepted || stale) { entry.controller.abort(); await releaseHandles(entry); forget(entry); }
      }
      return response(entry, 'held', { code: kind.toUpperCase() });
    })();
    return entry.terminating;
  }
  async function finish(entry, result, rejection) {
    if (entry.phase !== 'running') return;
    entry.phase = 'finishing';
    try {
      // A liveness status may have started just before this phase; wait for it to settle so a
      // transient intent is not mistaken for an unresolved effect (tick never starts a new one now).
      if (entry.heartbeat) { try { await entry.heartbeat; } catch (error) { lifecycleFault('sandbox-heartbeat-sync', error, entry); } }
      running(entry);
      check(!rejection && result?.stopReason === 'completed', rejection?.message ?? 'Worker did not complete.');
      const report = clone(worker.normalize(result.structured));
      check(report, 'Worker did not return a valid structured report.');
      let current = running(entry);
      check(!uncertain(current.node.sandbox), 'Uncertain execution cannot be reported completed.');
      if (Object.values(current.node.sandbox.operations ?? {}).some(row => row.action === 'exec'
        && (row.result?.exitCode !== 0 || row.result?.success !== true || row.result?.truncated !== false))) report.success = false;
      const collected = await backend.collect(current.project, current.node, { signal: entry.controller.signal });
      current = running(entry);
      check(collected && Array.isArray(collected.files) && collected.truncated === false, 'Artifact collection is incomplete.');
      const branch = await git.branchOf(current.node.git.worktreePath);
      current = running(entry); check(branch === current.node.git.branch, 'Host branch changed before commit.');
      const commit = await git.commitWorktree(current.project, current.node, `sandbox(${current.node.id}): ${current.node.title ?? current.node.id}`);
      current = running(entry);
      const afterBranch = await git.branchOf(current.node.git.worktreePath);
      current = running(entry); check(afterBranch === current.node.git.branch, 'Host branch changed during commit.');
      const usage = await safeSandboxUsage(entry);
      running(entry);
      await change(entry, 'node/completed', (n, project) => {
        running(entry);
        check(!uncertain(n.sandbox), 'Uncertain execution cannot be reported completed.');
        if (Object.values(n.sandbox.operations ?? {}).some(row => row.action === 'exec'
          && (row.result?.exitCode !== 0 || row.result?.success !== true || row.result?.truncated !== false))) report.success = false;
        n.status = 'completed'; n.report = clone(report); n.artifacts = clone(collected);
        n.git = { ...n.git, headCommit: commit.head };
        if (usage) applySandboxUsage(project, n, usage);
        endAttempt(n, 'completed', result.stopReason);
      });
      await settle(entry);
    } catch (error) {
      if (entry.phase !== 'terminating') {
        try {
          running(entry, false);
          if (clock() >= entry.deadlineAt) { await terminateEntry(entry, 'timeout'); return; }
          const usage = await safeSandboxUsage(entry, { bounded: true });
          running(entry, false);
          await change(entry, 'node/failed', (n, project) => {
            n.status = 'failed';
            n.error = { code: 'SANDBOX_RUN_FAILED', message: String(error.message ?? error).slice(0, 2000) };
            if (usage) applySandboxUsage(project, n, usage);
            endAttempt(n, 'failed', result?.stopReason ?? 'failed');
          });
          await settle(entry);
        } catch (ownerError) { lifecycleFault('sandbox-finish', ownerError, entry); }
      }
    } finally {
      if (entry.phase !== 'terminating') { await releaseHandles(entry); forget(entry); }
    }
  }
  async function start(projectId, nodeId, options = {}) {
    check(!disposed, 'Sandbox runtime is disposed.');
    const initial = snapshot(projectId, nodeId), n = initial.node;
    check(isSandbox(n) && n.execution?.driver === 'dsh', 'Node is not a supported sandbox worker.');
    check(n.kind !== 'merge' && !options.message && !options.continue && !options.resume, 'Sandbox merge and continuation are unsupported.');
    check(n.status === 'planned' && !active.has(keyOf(projectId, nodeId)), 'Sandbox node is not startable.');
    if (!options.lease) return admission.request(projectId, nodeId, options);
    const lease = clone(options.lease);
    check(lease.broker === 'sandbox-admission' && lease.projectId === projectId && lease.nodeId === nodeId
      && lease.profile === n.execution.sandboxProfile && lease.forAttempt === (n.currentAttempt ?? 0) + 1
      && typeof lease.launchGeneration === 'string' && isDeepStrictEqual(n.admission, lease)
      && n.claim?.leaseId === lease.leaseId && (!options.decisionId || n.claim.decisionId === options.decisionId), 'Sandbox admission scope is invalid.');
    check(await admission.verify(initial.project, n, lease, options.decisionId), 'Sandbox admission was not verified.');
    const entry = { key: keyOf(projectId, nodeId), projectId, nodeId, lease, owner: scopeOf(n), execution: clone(n.execution),
      attempt: n.currentAttempt, sessionId: n.sessionId, anchorSessionId: n.anchorSessionId, claim: clone(n.claim), needs: clone(n.needs), timeboxMs: n.timeboxMs,
      controller: new AbortController(),
      acquireStarted: false, workerStarted: false, phase: 'preflight', heartbeatAt: -Infinity, heartbeat: null, bindingId: null, anchor: null, activation: null };
    own(entry);
    check(!active.has(entry.key), 'Sandbox start is already in progress.');
    active.set(entry.key, entry);
    try {
      let preflight;
      try { preflight = await backend.preflight(lease.profile, { signal: entry.controller.signal }); }
      catch (error) { preflight = { ready: false, blockers: [String(error.code ?? 'SANDBOX_PREFLIGHT') + ': ' + String(error.message ?? error).slice(0, 1000)] }; }
      let current = own(entry);
      check(!entry.controller.signal.aborted && current.node.status === 'planned', 'Preflight owner was cancelled.');
      if (preflight?.ready !== true) {
        // A STOP/Unknown preflight is an operator gate, not a local input
        // validation failure. Preserve it; never auto-retry or infer clean.
        await change(entry, 'node/sandbox_gate', node => {
          node.sandboxGate = { profile: lease.profile, code: 'PREFLIGHT_BLOCKED', blockers: clone(preflight?.blockers ?? ['preflight not ready']), at: clock(), retryable: false };
          node.resourceWait = { backend: 'opensandbox-guard', autoGeneration: options.autoGeneration ?? null, code: 'PREFLIGHT_BLOCKED', since: clock(), reason: node.sandboxGate.blockers[0] };
        });
        forget(entry); return response(entry, 'held', { code: 'PREFLIGHT_BLOCKED' });
      }
      check(!current.node.sandbox || (current.node.sandbox.verifiedClean === true && !uncertain(current.node.sandbox)), 'Existing sandbox ownership is unresolved.');
      const selection = await worker.select(current.project, current.node);
      current = own(entry); check(current.node.status === 'planned' && !entry.controller.signal.aborted, 'Model selection owner changed.');
      const timebox = current.node.timeboxMs ?? current.project.config?.nodeTimeoutMinutes * 60000;
      check(Number.isInteger(timebox) && timebox > 0 && timebox <= 7080000, 'Invalid fixed sandbox timebox.');
      const now = clock(), sessionId = randomUUID(), anchorSessionId = randomUUID();
      let deadlineAt, committedOwner;
      await change(entry, 'node/started', (node, project) => {
        check(isAutoGenerationCurrent(project, options.autoGeneration), 'The auto run was stopped.');
        deadlineAt = openAttempt(node, { project, lease, sessionId, anchorSessionId, selection, now, autoGeneration: options.autoGeneration });
        delete node.sandboxGate;
        committedOwner = scopeOf(node);
      });
      entry.owner = committedOwner;
      entry.attempt = lease.forAttempt; entry.sessionId = sessionId; entry.anchorSessionId = anchorSessionId;
      entry.deadlineAt = deadlineAt; entry.phase = 'preparing';
      current = running(entry);
      if (admission.beforeEffects) {
        entry.effectUnconfirmed = true;
        const marker = await admission.beforeEffects(projectId, nodeId, clone(lease));
        current = running(entry);
        check(marker?.ok === true, 'Shared Host effect intent was not confirmed.');
        entry.effectUnconfirmed = false;
      }
      const worktree = await git.ensureWorktree(current.project, current.node);
      running(entry);
      await change(entry, 'node/sandbox_worktree', node => { node.git = { ...node.git, worktreePath: worktree.worktreePath }; });
      entry.owner.worktreePath = worktree.worktreePath;
      current = running(entry); entry.worktreePath = current.node.git.worktreePath; entry.branch = current.node.git.branch;
      // An adapter without a positive boundary hook is conservatively assumed
      // to have started acquisition as soon as prepare is called.
      entry.acquireStarted = backend.hasAcquireBoundary !== true;
      const prepared = await backend.prepare(current.project, current.node, { signal: entry.controller.signal, beforeAcquire() {
        check(isAutoGenerationCurrent(running(entry).project, options.autoGeneration), 'The auto run was stopped.');
        entry.acquireStarted = true;
      } });
      current = running(entry);
      check(prepared?.binding?.bindingId === current.node.sandbox?.bindingId && current.node.sandbox.attempt === entry.attempt
        && current.node.sandbox.sessionId === entry.sessionId && current.node.sandbox.profile === lease.profile, 'Prepare returned a stale binding.');
      entry.bindingId = current.node.sandbox.bindingId;
      if (prepared.status === 'queued') {
        check(current.node.sandbox.verifiedClean === true && !uncertain(current.node.sandbox), 'NO_CAPACITY lacks verified clean release.');
        await change(entry, 'node/sandbox_queued', node => {
          node.status = 'planned'; endAttempt(node, 'planned', 'no_capacity');
          delete node.resourcesHeld; node.deadlineAt = null;
          node.resourceWait = { backend: 'opensandbox', code: 'NO_CAPACITY', autoGeneration: options.autoGeneration ?? null, since: clock(), retryAfter: clock() + 5000 };
        });
        forget(entry); return response(entry, 'queued', { code: 'NO_CAPACITY', verifiedClean: true, retryable: true });
      }
      check(prepared.status === 'ready' && current.node.sandbox.state === 'ready' && current.node.sandbox.verifiedClean === false, 'Sandbox is not ready.');
      const anchor = await worker.anchor(current.project, current.node);
      entry.anchor = anchor; entry.anchorNode = clone(current.node);
      current = running(entry);
      entry.workerStarted = true;
      entry.livelock = createWorkerLivelockDetector(current.project);
      entry.stepGuard = createWorkerStepGuard(current.project);
      const sandboxOnDemand = supportsOnDemandGpu(current.project?.config, current.node?.execution, current.node?.kind ?? 'experiment')
        && current.node?.cpuOnly !== true
        && Number(current.node?.sandbox?.gpuCount ?? 0) === 0;
      const onDemandInstructions = sandboxOnDemand
        ? buildDecoupledGpuInstructions({
            projectId: current.project.id,
            nodeId: current.node.id,
            requestedGpu: current.node.requestedGpu ?? 0,
            poolGpu: current.project.config?.resourcePools?.gpu ?? 0,
            devicePolicy: current.project.config?.devicePolicy ?? null,
            sandbox: true,
          })
        : '';
      const activation = await startActivation(ctx, {
        provider: 'spawn', label: `sandbox/${projectId}/${nodeId}`, delivery: 'caller', signal: entry.controller.signal, childId: entry.sessionId,
        request: { parent: anchor, cwd: current.node.git.worktreePath, agentPreset: 'lab-sandbox-worker-v2', agentOptions: worker.options(selection), outputSchema: worker.schema,
          prompt: [{ type: 'text', text: [
            '# Project-specific worker instructions',
            (typeof current.project.config?.prompts?.workerPrefix === 'string' && current.project.config.prompts.workerPrefix.trim()) || DEFAULT_WORKER_PREFIX,
            '',
            `# Project: ${current.project.name ?? current.project.id}`,
            current.project.brief ?? '',
            '',
            `# Task (${current.node.id}: ${current.node.title ?? current.node.id})`,
            current.node.prompt ?? current.node.title ?? current.node.id,
            '',
            prepared.prompt ?? '',
            ...(onDemandInstructions ? ['', onDemandInstructions] : []),
            '',
            '# Rules',
            WORKER_RULES,
            'Return the required structured report. Preserve failure: nonzero/truncated or uncertain execution is not success. Never replay an unknown operation.',
          ].filter(Boolean).join('\n') }] },
      });
      entry.activation = activation;
      running(entry);
      entry.phase = 'running';
      entry.done = Promise.resolve(activation.result).then(result => finish(entry, result), error => finish(entry, undefined, error));
      entry.done.catch(error => lifecycleFault('sandbox-result', error, entry));
      return response(entry, 'started');
    } catch (error) {
      if (entry.terminating) {
        await releaseHandles(entry);
        return response(entry, 'held', { code: 'CANCELLED' });
      }
      try {
        const current = own(entry);
        if (current.node.status === 'running') {
          if (clock() >= entry.deadlineAt) return await terminateEntry(entry, 'timeout');
          const usage = await safeSandboxUsage(entry, { bounded: true });
          own(entry);
          await change(entry, 'node/failed', (node, project) => {
            node.status = 'failed';
            node.error = { code: error.code ?? 'SANDBOX_START_FAILED', message: String(error.message ?? error).slice(0, 2000) };
            if (usage) applySandboxUsage(project, node, usage);
            endAttempt(node, 'failed', 'start_failed');
          });
          await settle(entry);
        } else if (current.node.status === 'planned' && !entry.acquireStarted) {
          await change(entry, 'node/sandbox_start_rejected', node => {
            node.status = 'failed'; node.error = { code: error.code ?? 'START_BLOCKED', message: String(error.message ?? error).slice(0, 1000) };
            node.timestamps = { ...node.timestamps, completedAt: clock() };
            delete node.resourceWait;
          });
          await cleanup(entry);
        }
      } catch (ownerError) { lifecycleFault('sandbox-start', ownerError, entry); }
      await releaseHandles(entry); forget(entry);
      return response(entry, 'held', { code: error.code ?? 'SANDBOX_START_FAILED' });
    }
  }
  // Manual start only. A blocked permit has no execution lifetime to resume;
  // return it through normal settlement and get a fresh lease and deadline.
  const rechecks = new Set();
  async function recheckPreflight(projectId, nodeId) {
    const key = keyOf(projectId, nodeId), { project, node } = snapshot(projectId, nodeId);
    const lease = node.admission;
    const entry = { key, projectId, nodeId, lease, owner: scopeOf(node), claim:node.claim,
      attempt:node.currentAttempt, sessionId:node.sessionId, phase:'preflight', acquireStarted:false,
      rechecking:true, recheckRev:node.rev };
    const blocked = () => response(entry, 'held', { code:'PREFLIGHT_BLOCKED' });
    if (disposed || active.has(key) || rechecks.has(key) || !unusedSandboxPermit(node)
      || sandboxAdmissionBlock(node) !== 'sandbox_gate:PREFLIGHT_BLOCKED'
      || (node.resourceWait && node.resourceWait.backend !== 'opensandbox-guard')) return blocked();
    rechecks.add(key);
    try {
      if (!await admission.verify(project, node, lease, node.claim.decisionId)) return blocked();
      let result;
      try { result = await backend.preflight(lease.profile); }
      catch (error) { return response(entry, 'held', {code:'PREFLIGHT_BLOCKED', reason:String(error.message ?? error).slice(0,1000)}); }
      const current = snapshot(projectId, nodeId);
      if (result?.ready !== true || disposed || active.has(key) || !isDeepStrictEqual(node, current.node)
        || !await admission.verify(current.project, current.node, lease, node.claim.decisionId)) return blocked();
      const retired = await cleanup(entry);
      if (!retired.released || disposed) return response(entry, 'held', {code:retired.reason ?? 'START_REVOKED'});
      return await admission.request(projectId, nodeId, {});
    } finally { rechecks.delete(key); }
  }
  async function terminate(projectId, nodeId, kind, payload = {}) {
    check(['cancel', 'timeout', 'failure', 'resource_lost', 'dispose'].includes(kind), 'Sandbox preemption/continuation is unsupported.');
    const entry = active.get(keyOf(projectId, nodeId));
    if (!entry && kind === 'cancel') {
      // A blocked site has no active worker. Only cancel the exact unused
      // local permit after verifying the same owner; do not lift the site STOP.
      const { project: initial, node: pending } = snapshot(projectId, nodeId);
      const lease = pending.admission, record = pending.hostBudgetReservation;
      if (pending.status === 'planned' && pending.sandboxGate?.code === 'PREFLIGHT_BLOCKED'
        && pending.resourceWait?.backend === 'opensandbox-guard' && lease?.broker === 'sandbox-admission'
        && record?.effectStarted === false && record.state === 'bound' && record.bound?.leaseId === lease.leaseId
        && pending.claim?.leaseId === lease.leaseId && !pending.dispatchHold
        && (!pending.sandbox || (pending.sandbox.verifiedClean === true && !uncertain(pending.sandbox) && !pending.sandbox.cancelRequested))
        && await admission.verify(initial, pending, lease, pending.claim.decisionId)) {
        const key = keyOf(projectId, nodeId);
        const gated = { key, projectId, nodeId, lease, owner: scopeOf(pending), claim: pending.claim, phase: 'preflight', acquireStarted: false,
          attempt: pending.currentAttempt, sessionId: pending.sessionId, anchorSessionId: pending.anchorSessionId,
          execution: pending.execution, needs: pending.needs, timeboxMs: pending.timeboxMs, controller: new AbortController() };
        check(!active.has(key) && own(gated).node.rev === pending.rev, 'The pending sandbox owner changed.');
        return terminateEntry(gated, kind, { ...payload, expectedRevision: payload.expectedRevision ?? initial.revision });
      }
      return store.withProjectLock(projectId, async () => {
        const { project, node } = snapshot(projectId, nodeId);
        check(!Number.isInteger(payload.expectedRevision) || project.revision === payload.expectedRevision, 'Cancellation revision changed.');
        check(node.status === 'planned' && !node.claim && !node.admission && !node.hostBudgetReservation
          && !sandboxAdmissionBlock(node), 'No clean queued sandbox attempt can be cancelled.');
        node.status = 'cancelled'; delete node.resourceWait;
        node.timestamps = { ...node.timestamps, completedAt: clock() };
        const result = await store.withWritePermit(() => kernel.executor.commitLocked(projectId, {
          actor: { kind: 'system', id: 'sandbox-runtime' }, expectedProjectRevision: project.revision,
          basis: node.rev ?? 0, mutations: [{ op: 'node.put', node, eventType: 'node/cancelled' }],
        }));
        check(result.ok === true, 'Queued cancellation rejected.');
        return { node: clone(store.getNode(projectId, nodeId)), revision: result.revision };
      });
    }
    if (!entry) return null;
    return terminateEntry(entry, kind, payload);
  }
  function activeEntryForSession(sessionId) {
    if (!sessionId) return null;
    for (const entry of active.values()) {
      if (entry.sessionId === sessionId) return entry;
    }
    return null;
  }
  function notifySandboxStepWarning(entry, verdict) {
    if (!entry || entry.phase !== 'running') return;
    void deliverWorkerStepWarning({
      ctx,
      sessionId: entry.sessionId,
      anchor: entry.anchor ?? null,
      signal: entry.controller?.signal,
      message: verdict?.message,
    }).catch((error) => lifecycleFault('sandbox-step-warning', error, entry));
  }
  async function recordActivity(entry, event, now = clock()) {
    if (disposed || entry.phase !== 'running') return false;
    entry.livelock?.observe(event, now);
    const stepVerdict = entry.stepGuard?.observe(event);
    if (stepVerdict?.action === 'hard_stop') {
      void terminateEntry(entry, 'timeout', {
        code: stepVerdict.code,
        message: stepVerdict.message,
      }).catch((error) => lifecycleFault('sandbox-step-limit', error, entry));
      return false;
    }
    if (stepVerdict?.action === 'soft_warn') {
      notifySandboxStepWarning(entry, stepVerdict);
    }
    // Update activity in memory ONLY while the sandbox is running. Writing
    // node/activity increments node.rev outside sandbox-backend's serialized RPC
    // lanes and trips SANDBOX_CAS on in-flight status/exec/read/write RPCs.
    entry.lastActivityAt = Math.max(Number(entry.lastActivityAt ?? 0), now);
    const turnId = turnIdOf(event);
    const previous = activityWrites.get(entry.key);
    activityWrites.set(entry.key, { at: now, turnId: turnId ?? previous?.turnId ?? null });
    return true;
  }
  async function onSessionEvent(session, event) {
    const sessionId = typeof session === 'string' ? session : session?.id;
    if (!sessionId || !isTurnActivityEvent(event)) return false;
    const entry = activeEntryForSession(sessionId);
    if (!entry) return false;
    try {
      return await recordActivity(entry, event, clock());
    } catch (error) {
      lifecycleFault('sandbox-activity', error, entry);
      return false;
    }
  }
  async function recordSessionActivity(sessionId, event) {
    const entry = activeEntryForSession(sessionId);
    if (!entry) return false;
    return recordActivity(entry, event, clock());
  }
  async function releaseQueued(projectId, nodeId) {
    const key = keyOf(projectId, nodeId);
    if (disposed || active.has(key) || rechecks.has(key)) return { released: false, reason: 'SANDBOX_ACTIVE' };
    const { project, node } = snapshot(projectId, nodeId);
    if (node.status !== 'planned') return { released: false, reason: 'NODE_NOT_PLANNED' };
    if (unusedSandboxPermit(node) && node.sandboxGate?.code === 'PREFLIGHT_BLOCKED'
      && (!node.resourceWait || node.resourceWait.backend === 'opensandbox-guard')) {
      rechecks.add(key);
      try {
        const lease = node.admission;
        if (!await admission.verify(project, node, lease, node.claim.decisionId)) {
          return { released: false, reason: 'PERMIT_UNVERIFIED' };
        }
        const entry = { key, projectId, nodeId, lease, owner: scopeOf(node), claim: node.claim,
          attempt: node.currentAttempt, sessionId: node.sessionId, phase: 'preflight', acquireStarted: false,
          rechecking: true, recheckRev: node.rev };
        return await cleanup(entry);
      } finally { rechecks.delete(key); }
    }
    if (node.resourceWait?.backend === 'opensandbox' && !node.claim && !node.admission && !node.hostBudgetReservation
      && !sandboxAdmissionBlock(node)) {
      return store.withProjectLock(projectId, async () => {
        const fresh = snapshot(projectId, nodeId);
        if (fresh.node.status !== 'planned' || fresh.node.resourceWait?.backend !== 'opensandbox'
          || fresh.node.claim || fresh.node.admission || fresh.node.hostBudgetReservation) {
          return { released: false, reason: 'STATE_CHANGED' };
        }
        const result = await store.withWritePermit(() => kernel.executor.commitLocked(projectId, {
          actor: { kind: 'system', id: 'sandbox-runtime' }, expectedProjectRevision: fresh.project.revision,
          basis: fresh.node.rev ?? 0,
          mutations: [{ op: 'node.update', nodeId, unset: ['resourceWait'], eventType: 'node/sandbox_wait_released' }],
        }));
        return { released: result?.ok === true };
      });
    }
    return { released: true, already: true };
  }
  async function tick() {
    if (disposed || ticking) return;
    ticking = true;
    try {
      if (clock() - orphanScanAt >= ORPHAN_SCAN_MS) { orphanScanAt = clock(); await sweepOrphanBindings(clock()); }
      const pendingKills = [];
      for (const entry of [...active.values()]) {
        if (!['preparing', 'running', 'finishing'].includes(entry.phase)) continue;
        let current;
        try { current = running(entry, false); } catch (error) { lifecycleFault('sandbox-tick-owner', error, entry); continue; }
        if (deadlinePassed(current.node, entry.deadlineAt, clock())) {
          pendingKills.push(terminateEntry(entry, 'timeout').catch((error) => lifecycleFault('sandbox-timeout', error, entry)));
          continue;
        }
        const rawStallMin = current.project.config?.nodeStallMinutes;
        const parsedStallMin = rawStallMin !== null && rawStallMin !== undefined && rawStallMin !== '' ? Number(rawStallMin) : NaN;
        const stallMs = Number.isFinite(parsedStallMin)
          ? (parsedStallMin <= 0 ? 0 : Math.max(1, parsedStallMin) * 60_000)
          : DEFAULT_EXPERIMENT_STALL_MS;
        const hasPendingOp = Object.values(current.node.sandbox?.operations ?? {}).some(
          (op) => op && (op.state === 'intent' || op.state === 'inProgress'),
        ) || Boolean(getGpuJobRunner?.()?.hasActiveNodeJobs?.(entry.projectId, entry.nodeId));
        const lastActivityAt = Math.max(
          Number(current.node.timestamps?.lastActivityAt ?? 0),
          Number(current.node.timestamps?.startedAt ?? 0),
          Number(entry.lastActivityAt ?? 0),
        ) || (current.node.timestamps?.lastActivityAt ?? current.node.timestamps?.startedAt);
        if (entry.phase === 'running' && !hasPendingOp && entry.livelock) {
          const liveCheck = entry.livelock.check(clock());
          if (liveCheck.livelocked) {
            const spanMinutes = Math.max(1, Math.round((liveCheck.spanMs ?? DEFAULT_LIVELOCK_WINDOW_MS) / 60_000));
            pendingKills.push(terminateEntry(entry, 'timeout', {
              code: 'worker_livelocked',
              message: `sandbox worker repeated the same no-progress pattern for ${spanMinutes} min (${liveCheck.count} events, ${liveCheck.unique} distinct signature(s), ratio=${liveCheck.ratio}) and was terminated`,
            }).catch((error) => lifecycleFault('sandbox-livelock', error, entry)));
            continue;
          }
        }
        if (stallMs > 0 && entry.phase === 'running' && !hasPendingOp && experimentAttemptStalled({
          kind: current.node.kind,
          phase: entry.phase,
          lastActivityAt,
          now: clock(),
          stallMs,
        })) {
          pendingKills.push(terminateEntry(entry, 'timeout', {
            code: 'worker_stalled',
            message: `sandbox experiment was silent past ${Math.round(stallMs / 60_000)}m stall threshold and was terminated`,
          }).catch((error) => lifecycleFault('sandbox-stall', error, entry)));
          continue;
        }
        if (entry.phase !== 'running' || entry.heartbeat || clock() - entry.heartbeatAt < 30000) continue;
        entry.heartbeatAt = clock();
        const beatCall = (async () => {
          try {
            const beat = await backend.heartbeat(current.project, current.node);
            running(entry);
            if (beat?.skipped === true && beat.reason === 'operation_in_progress') return;
            check(beat?.live === true, 'Sandbox heartbeat did not prove liveness.');
          } catch (error) {
            lifecycleFault('sandbox-heartbeat', error, entry);
            try { running(entry, false); await terminateEntry(entry, clock() >= entry.deadlineAt ? 'timeout' : 'resource_lost'); }
            catch (stale) { lifecycleFault('sandbox-heartbeat-stop', stale, entry); }
          } finally {
            if (entry.heartbeat === beatCall) entry.heartbeat = null;
          }
        })();
        entry.heartbeat = beatCall;
        beatCall.catch(error => lifecycleFault('sandbox-beat', error, entry));
      }
      if (pendingKills.length > 0) {
        let guardTimer;
        await Promise.race([
          Promise.allSettled(pendingKills),
          new Promise((resolve) => { guardTimer = setTimeout(resolve, 1_500); guardTimer.unref?.(); }),
        ]).finally(() => clearTimeout(guardTimer));
      }
    } finally { ticking = false; }
  }
  async function pumpLeases() {
    if (disposed || pumping) return;
    pumping = true;
    try {
      for (const project of store.listProjects()) for (const node of store.listNodes(project.id)) {
        if (!isSandbox(node) || node.status !== 'planned' || node.claim || node.admission || node.resourceWait?.backend !== 'opensandbox'
          || node.resourceWait.retryAfter > clock() || sandboxAdmissionBlock(node) || active.has(keyOf(project.id, node.id))) continue;
        if (!isAutoGenerationCurrent(project, node.resourceWait.autoGeneration) || !isRunnableNode(node, clock())) continue;
        try { await start(project.id, node.id, { autoGeneration: node.resourceWait.autoGeneration }); } catch (error) { lifecycleFault('sandbox-wait', error, node); }
      }
    } finally { pumping = false; }
  }
  async function sweepOrphanGpuJobBinding(project, stored, nowMs) {
    if (!['completed', 'failed', 'cancelled'].includes(stored.status)) return;
    const binding = stored.sandbox;
    if (!binding || binding.backend !== 'opensandbox') return;
    const key = keyOf(project.id, stored.id);
    if (cleanForSettlement(stored) && !stored.lease && !stored.resourcesHeld && stored.termination?.verifiedClean !== false) {
      orphanRelease.delete(key);
      return;
    }
    const parentId = stored.parentId ?? stored.gpuJob?.parentNodeId ?? null;
    if (parentId && getGpuJobRunner?.()?.hasActiveNodeJobs?.(project.id, parentId)) return;
    if (uncertain(binding) && binding.verifiedClean === true) return;
    const terminalAt = Math.max(
      Number(stored.termination?.requestedAt ?? 0),
      Number(stored.timestamps?.completedAt ?? 0),
      Number(stored.timestamps?.updatedAt ?? 0),
    );
    if (terminalAt !== 0 && nowMs - terminalAt < ORPHAN_GRACE_MS) return;
    const backoff = orphanRelease.get(key);
    if (backoff && nowMs < backoff.nextAt) return;
    try {
      const rel = await backend.release(project, stored);
      const latest = store.getNode(project.id, stored.id);
      if (rel?.verifiedClean !== true || !latest?.sandbox || !bindingClean(latest.sandbox)) {
        throw new Error('SANDBOX_GPU_JOB_RELEASE_UNCONFIRMED');
      }
      await store.withProjectLock(project.id, async () => {
        const curProject = store.getProject(project.id);
        const cur = store.getNode(project.id, stored.id);
        if (!curProject || !cur || cur.kind !== 'gpu_job') return;
        const next = clone(cur);
        delete next.lease;
        delete next.resourcesHeld;
        if (next.termination) next.termination = { ...next.termination, verifiedClean: true };
        if (next.gpuJob) next.gpuJob = { ...next.gpuJob, releaseUnconfirmed: false };
        await store.withWritePermit(() => kernel.executor.commitLocked(project.id, {
          actor: { kind: 'system', id: 'sandbox-runtime' },
          causeId: `gpu_job_sandbox_orphan_clean:${stored.id}`,
          expectedProjectRevision: curProject.revision,
          basis: cur.rev ?? 0,
          mutations: [{ op: 'node.put', nodeId: stored.id, node: next, eventType: 'node/gpu_job_release_confirmed' }],
        }));
      });
      orphanRelease.delete(key);
    } catch (error) {
      lifecycleFault('sandbox-gpu-job-recovery', error, stored);
      const fails = (backoff?.fails ?? 0) + 1;
      orphanRelease.set(key, {
        nextAt: nowMs + Math.min(10 * 60_000, ORPHAN_SCAN_MS * 2 ** Math.min(fails, 5)),
        fails,
        lastError: String(error?.message ?? error).slice(0, 300),
      });
    }
  }
  async function sweepOrphanBindings(nowMs = clock()) {
    for (const project of store.listProjects()) {
      for (const stored of store.listNodes(project.id, { includeArchived: true })) {
        if (!isSandbox(stored)) continue;
        if (stored.kind === 'gpu_job') {
          await sweepOrphanGpuJobBinding(project, stored, nowMs);
          continue;
        }
        if (stored.status === 'planned' && (Boolean(stored.archivedAt) || !isDispatchableClass(stored.priority ?? {}))
          && unusedSandboxPermit(stored) && stored.sandboxGate?.code === 'PREFLIGHT_BLOCKED') {
          try { await releaseQueued(project.id, stored.id); } catch (error) { lifecycleFault('sandbox-deferred-release', error, stored); }
          continue;
        }
        if (!['completed', 'failed', 'cancelled'].includes(stored.status)) continue;
        const binding = stored.sandbox;
        const physicallyClean = cleanForSettlement(stored);
        if (!binding && !stored.admission && !stored.claim && !stored.hostBudgetReservation) { orphanRelease.delete(keyOf(project.id, stored.id)); continue; }
        const needsLogical = Boolean(
          stored.admission
          || stored.claim
          || stored.hostBudgetReservation
          || stored.resourcesHeld !== undefined
          || stored.sandboxGate
          || isSelfCleanupHold(stored.dispatchHold),
        );
        const key = keyOf(project.id, stored.id);
        if (physicallyClean && !needsLogical) {
          orphanRelease.delete(key);
          continue;
        }
        // A newer attempt owns the container only if it replaced the binding — which the
        // writer forbids while a binding is unclean — so a mismatch means another owner acts now.
        if (binding && (binding.attempt !== stored.currentAttempt || binding.sessionId !== stored.sessionId)) continue;
        if (active.has(key)) continue; // an in-flight cleanup already owns this attempt
        const terminalAt = Math.max(Number(stored.termination?.requestedAt ?? 0), Number(stored.timestamps?.completedAt ?? 0),
          Number(stored.timestamps?.updatedAt ?? 0), ...(stored.attempts ?? []).map(row => Number(row.endedAt ?? 0)));
        if (terminalAt !== 0 && nowMs - terminalAt < ORPHAN_GRACE_MS) continue;
        const backoff = orphanRelease.get(key);
        if (backoff && nowMs < backoff.nextAt) continue;
        try {
          // Reconstruct only the recorded identity, not a live execution or a
          // fresh permit. The same transaction as a normal exit verifies each ACK.
          const entry = { key, projectId: project.id, nodeId: stored.id, owner: scopeOf(stored),
            attempt: stored.currentAttempt, sessionId: stored.sessionId, anchorSessionId: stored.anchorSessionId,
            execution: clone(stored.execution), lease: clone(stored.admission), claim: clone(stored.claim),
            needs: clone(stored.needs), timeboxMs: stored.timeboxMs, bindingId: binding?.bindingId,
            recovering: true, phase: 'recovering' };
          if (stored.claim && (!stored.admission || stored.claim.leaseId !== stored.admission.leaseId)) continue;
          if (entry.lease && (entry.lease.projectId !== project.id || entry.lease.nodeId !== stored.id || entry.lease.profile !== stored.execution.sandboxProfile)) continue;
          if (stored.dispatchHold && !isSelfCleanupHold(stored.dispatchHold)) {
            // An operator dispatch hold is not a reason to keep a finished
            // container alive. Record only the physical receipt; never settle
            // the permit, claim, or budget on the operator's behalf.
            if (stored.dispatchHold.reason === 'sandbox_held' && stored.dispatchHold.by === 'operator'
                && !stored.sandboxGate && binding?.state === 'ready' && binding.verifiedClean === false && !uncertain(binding)) {
              const receipt = await physical(entry);
              if (!receipt.verifiedClean) throw new Error(receipt.code);
              orphanRelease.delete(key);
            }
            continue;
          }
          if (!physicallyClean && binding?.verifiedClean && uncertain(binding) && backend.reviewedCleanup) {
            const review = await backend.reviewedCleanup(stored);
            if (review) {
              await change(entry, 'node/sandbox_resource_reviewed', n => {
                check(!disposed && isDeepStrictEqual(cleanupCandidate(n), review), 'Sandbox cleanup evidence changed.');
                n.sandboxCleanupReview = clone(review);
              });
            } else if (stored.dispatchHold?.code === 'CLEANUP_UNRESOLVED') {
              // A recorded unknown needs human review, not repeated identical
              // kernel writes or Bridge calls. Recheck the receipt next sweep.
              continue;
            }
          }
          const result = await settle(entry);
          if (!result.released) throw new Error(result.reason ?? 'SANDBOX_RELEASE_UNCONFIRMED');
          orphanRelease.delete(key);
        } catch (error) {
          lifecycleFault('sandbox-recovery', error, stored);
          const fails = (backoff?.fails ?? 0) + 1;
          const transient = isTransientRemoteError(error);
          const capMs = transient ? 5 * 60_000 : 10 * 60_000;
          orphanRelease.set(key, {
            nextAt: nowMs + Math.min(capMs, ORPHAN_SCAN_MS * 2 ** Math.min(fails, 5)),
            fails,
            transient,
            firstFailedAt: backoff?.firstFailedAt ?? nowMs,
            projectId: project.id,
            nodeId: stored.id,
            lastError: String(error?.message ?? error).slice(0, 300),
          });
        }
      }
    }
    if (orphanRelease.size > 64) for (const [k, row] of orphanRelease) if (row.nextAt < nowMs - 3600_000) orphanRelease.delete(k);
  }
  async function dispose() {
    disposed = true;
    await Promise.all([...active.values()].map(entry => terminateEntry(entry, 'dispose').catch(error => lifecycleFault('sandbox-dispose', error, entry))));
    activityWrites.clear();
  }
  return { isSandbox, has: (projectId, nodeId) => active.has(keyOf(projectId, nodeId)), start, terminate, tick, pumpLeases, dispose,
    onSessionEvent, recordSessionActivity, releaseQueued,
    recheckPreflight, sweepOrphanBindings,
    orphanBindings: () => [...orphanRelease].map(([key, row]) => ({ key, ...row })),
    resetOrphanBackoff: (projectId) => {
      for (const [k, row] of orphanRelease) if (!projectId || row.projectId === projectId) orphanRelease.delete(k);
    },
    remoteOrphanStatus: (projectId = null) => {
      const items = [...orphanRelease.values()].filter((row) => !projectId || row.projectId === projectId);
      items.sort((a, b) => (a.firstFailedAt ?? 0) - (b.firstFailedAt ?? 0));
      return {
        count: items.length,
        transientCount: items.filter((r) => r.transient).length,
        oldestSince: items[0]?.firstFailedAt ?? null,
        items: items.slice(0, 10),
      };
    } };
}
