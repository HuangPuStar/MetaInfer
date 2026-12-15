/** Bounded automatic retries: pin both owner and auto generation across timers. */
import { LabError } from '../git-engine.js';
import { cleanModelRef, nextTierSelection } from '../models.js';
import { isNonBlockingSuccessor } from '../kernel/runnable.js';
import { sandboxAdmissionBlock } from '../sandbox-state.js';
import { reviewedRelease } from '../sandbox-reconciliation.js';
import { validateExecutionDemand } from '../execution.js';
import { isAutoGenerationCurrent } from '../dispatch/project-request.js';
import { reportFault } from '../observability/faults.js';
import { attemptKey as keyOf, lifecycleFault, isTerminal, scopeOf, sameOwner } from './attempt-lifecycle.js';

export function hostUnresolved(node) {
  return Boolean(node.hostBudgetReservation || node.claim || node.admission || node.lease || node.resourcesHeld
    || node.hostBudgetGate || node.cleanup?.verifiedClean === false || node.hostBudgetCleanup?.verifiedClean === false);
}

export function createRetryLifecycle({ store, kernel, requireProject, requireNode, start, needsSandbox, lifetime }) {
  async function retry(projectId, nodeId, options = {}) {
    const source = requireNode(projectId, nodeId);
    const owner = scopeOf(source);
    const sandbox = needsSandbox(source);
    if (sandbox && (options.model || options.upgrade || options.text)) throw new LabError('sandbox_not_supported', 'Sandbox retries must preserve the isolated profile.', 409);
    if (!isTerminal(source.status) || (sandbox && source.status === 'completed')) {
      throw new LabError('node_not_retryable', 'Retry requires a supported terminal state.', 409);
    }
    await store.withProjectLock(projectId, async () => {
      await kernel.executor.ensureRecoveredLocked?.(projectId);
      const project = requireProject(projectId);
      const n = structuredClone(requireNode(projectId, nodeId));
      if (lifetime.signal.aborted || !isAutoGenerationCurrent(project, options.autoGeneration)) throw new LabError('auto_stopped', 'Automatic retry stopped.', 409);
      if (n.status !== source.status || !sameOwner(n, owner) || (options.retryOwner && !sameOwner(n, options.retryOwner))) {
        throw new LabError('stale_basis', 'Retry owner changed before readmission.', 409);
      }
      if (Number.isInteger(options.expectedRevision) && options.expectedRevision !== project.revision) throw new LabError('stale_basis', 'Project revision changed before retry.', 409);
      if (hostUnresolved(n) || sandboxAdmissionBlock(n) || n.termination?.verifiedClean === false
        || (n.sandbox && (n.sandbox.verifiedClean !== true || !['released', 'noCapacity'].includes(n.sandbox.state)))) {
        throw new LabError(sandbox ? 'sandbox_held' : 'host_budget_held', 'Attempt cleanup or budget unresolved; retry cannot erase ownership.', 409);
      }
      if (store.childrenOf?.(projectId, nodeId)?.some(child => child.status !== 'proposed' && !isNonBlockingSuccessor(child))) throw new LabError('node_sealed', 'Node has successors.', 409);
      const candidate = options.model ?? (options.upgrade ? nextTierSelection(project, n.modelResolved ?? n.model) : null);
      if (options.upgrade && !candidate) throw new LabError('no_upgrade', 'No stronger model profile is configured.', 409);
      if (candidate) n.model = cleanModelRef(candidate);
      if (Number.isInteger(options.timeboxMs) && options.timeboxMs > 0) n.timeboxMs = options.timeboxMs;
      if (options.text) n.prompt = `${n.prompt ?? ''}\n\n# Additional instruction\n${options.text}`;
      validateExecutionDemand(project.config, n);
      if (sandbox && n.sandboxCleanupReview) {
        const last = n.attempts?.at(-1);
        if (!reviewedRelease(n) || last.sandbox || last.sandboxCleanupReview || n.dispatchHold) {
          throw new LabError('sandbox_held', 'Reviewed sandbox history changed; retry cannot overwrite it.', 409);
        }
        // Keep the original unknown results on the terminal attempt. The new
        // attempt must not inherit either the binding or its review authority.
        last.sandbox = n.sandbox;
        last.sandboxCleanupReview = n.sandboxCleanupReview;
        delete n.sandbox;
        delete n.sandboxCleanupReview;
      }
      n.status = 'planned'; n.report = null; n.deadlineAt = null;
      delete n.error; delete n.termination; delete n.executionThreadId; delete n.leaseTtlWarning; delete n.resourceWait;
      n.timestamps = { ...n.timestamps, lastActivityAt: Date.now(), completedAt: null };
      const result = await store.withWritePermit(() => kernel.executor.commitLocked(projectId, {
        actor: { kind: 'system', id: 'runtime-retry' }, expectedProjectRevision: project.revision, basis: n.rev ?? 0,
        mutations: [{ op: 'node.put', nodeId, node: n, eventType: 'node/retried', eventData: { freshSandboxAttemptRequired: sandbox } }],
      }));
      if (!result.ok) throw new LabError(result.code ?? 'commit_failed', result.message ?? 'Retry commit failed', 409);
    });
    clearRateRetryTimer(keyOf(projectId, nodeId));
    return start(projectId, nodeId, { ...(options.model ? { model: options.model } : {}), ...(options.upgrade ? { upgrade: true } : {}),
      ...(options.autoGeneration != null ? { autoGeneration: options.autoGeneration } : {}) });
  }

  async function retryPinned(project, node, options = {}) {
    const generation = node.attempts?.at(-1)?.autoGeneration ?? (project.mode === 'auto' ? project.autoState?.startedAt ?? 0 : null);
    if (!isAutoGenerationCurrent(store.getProject(project.id), generation) || lifetime.signal.aborted) return;
    return retry(project.id, node.id, { ...options, retryOwner: scopeOf(node), autoGeneration: generation });
  }

  async function hostAutoUpgrade(entry, stage) {
    if (lifetime.signal.aborted) return;
    const node = structuredClone(store.getNode(entry.projectId, entry.nodeId));
    if (!node || node.currentAttempt !== entry.owner.currentAttempt || node.sessionId !== entry.owner.sessionId || node.status !== 'failed' || hostUnresolved(node)) return;
    const project = structuredClone(store.getProject(entry.projectId));
    if (!project || !isAutoGenerationCurrent(project, entry.autoGeneration)) return;
    try {
      if (!(await maybeAutoRetry(project, node, stage))) await maybeAutoUpgrade(project, node, stage);
    } catch (error) { lifecycleFault('auto-retry', error, entry); }
  }

  // Transient provider failures (request timeout, stream disconnect, provider
  // unavailable) waste a whole timebox when the worker keeps partial work but
  // the node never retries (the wave5 report's #3). Retry in place with the
  // SAME model a bounded number of times; model escalation stays the separate
  // autoUpgrade path below.
  const RETRYABLE_WORKER_CODES = new Set(['stream_disconnected', 'run_timeout', 'provider_unavailable', 'provider_rate_limited']);
  function isTransientWorkerFailure(node) {
    const code = node?.error?.code ?? node?.attempts?.[node.attempts.length - 1]?.errorCode ?? null;
    if (code !== null && RETRYABLE_WORKER_CODES.has(code)) return true;
    const message = String(node?.error?.message ?? '');
    return /(request timed out|stream disconnected|disconnected before completion|econnreset|etimedout|socket hang up)/i.test(message);
  }

  // wave33 (08 + j20r1n18, shared TODO): an upstream 429 kills the worker
  // session after pi-ai's internal retries exhaust; a retry then restarts the
  // node IMMEDIATELY, re-spamming the same provider and amplifying the storm
  // (two hosts x N arms share one quota). Rate-limit retries are therefore
  // deferred with an exponential backoff instead of running inline. The node
  // stays `failed` (occupies no dispatch slot) until the timer fires; a Host
  // restart drops the timer, and lead/manual retry remain as the fallback.
  const rateRetryTimers = new Map();
  function clearRateRetryTimer(key) {
    const timer = rateRetryTimers.get(key);
    if (timer) { clearTimeout(timer); rateRetryTimers.delete(key); }
  }
  lifetime.signal?.addEventListener?.('abort', () => { for (const key of [...rateRetryTimers.keys()]) clearRateRetryTimer(key); });
  function rateLimitedFailure(node) {
    const code = node?.error?.code ?? node?.attempts?.[node.attempts.length - 1]?.errorCode ?? null;
    if (code === 'provider_rate_limited') return true;
    const message = String(node?.error?.message ?? '');
    return /\b429\b|rate limit|too many requests/i.test(message);
  }
  function rateRetryDelayMs(project, node) {
    const configured = Number(project?.config?.routing?.rateRetryBaseMs);
    const baseMs = Number.isFinite(configured) && configured > 0 ? configured : 30_000;
    const attemptIndex = Array.isArray(node.attempts) && node.attempts.length > 0 ? node.attempts.length : 1;
    const base = baseMs * Math.pow(2, Math.max(0, attemptIndex - 1));
    const bump = /\b429\b/.test(String(node?.error?.message ?? '')) ? 2 : 1;
    const jitter = 0.8 + Math.random() * 0.4;
    return Math.min(300_000, Math.round(base * bump * jitter));
  }
  function scheduleRateLimitedRetry(project, node) {
    const key = keyOf(project.id, node.id);
    clearRateRetryTimer(key);
    const delayMs = rateRetryDelayMs(project, node);
    const timer = setTimeout(() => {
      rateRetryTimers.delete(key);
      if (lifetime.signal.aborted) return;
      void retryPinned(project, node).catch(error => lifecycleFault('delayed-retry', error, node));
    }, delayMs);
    timer.unref?.();
    rateRetryTimers.set(key, timer);
    reportFault('runtime.retry-backoff', new Error(`Rate-limited; retry in ${delayMs}ms`), { projectId: project.id, nodeId: node.id });
    return true; // handled: caller must not also retry inline or upgrade
  }

  async function maybeAutoRetry(project, node, stage) {
    if (needsSandbox(node)) return false;
    if (project.config.routing?.autoRetry === false) return false;
    const maxAttempts = project.config.routing?.maxAttempts ?? 2;
    const attempts = Array.isArray(node.attempts) ? node.attempts.length : 0;
    // wave20 (j20r1n18): a seed/root that timed out before any node completed is
    // an undersized-timebox problem, not a dead branch. Give it two extra
    // attempts (timebox grows in the timeout branch below) so the arm can still
    // make progress instead of parking in noProgress forever.
    const isRootNode = !node.parentId && !node.parentIds?.length;
    let zeroProgressRoot = false;
    if (isRootNode) {
      try { zeroProgressRoot = (store.listNodes(project.id) || []).filter((x) => x.status === 'completed').length === 0; }
      catch (error) { lifecycleFault('retry-progress', error, node); zeroProgressRoot = false; }
    }
    const attemptCap = zeroProgressRoot ? maxAttempts + 2 : maxAttempts;
    if (attempts >= attemptCap) return false;
    // A merge used to be exempt from every retry (a 20-minute join that timed out
    // stayed failed forever and the branch was never merged). With the short merge
    // budget a timeout is cheap, so merges retry too -- but only on timeout, and only
    // while scheduling.mergeMaxAttempts (default 2) allows it.
    const isMerge = node.kind === 'merge';
    if (isMerge) {
      const mergeCap = Math.max(1, Number(project.config?.scheduling?.mergeMaxAttempts ?? 2));
      if (stage !== 'timeout' || attempts >= mergeCap) return false;
    }
    if (node.status !== 'failed' || hostUnresolved(node)) return false;
    // wave33: rate-limit failures never retry inline -- schedule a deferred
    // retry instead (attempt caps above still bound the loop).
    if (rateLimitedFailure(node)) return scheduleRateLimitedRetry(project, node);
    if (stage === 'timeout') {
      // A timeout that left a WIP checkpoint commit is not "no progress": the
      // worktree advanced, so retrying resumes from real work instead of
      // pausing the whole arm as noProgress (the wave10 report: one short
      // timebox stalled the arm forever).
      const head = node.git?.headCommit ?? null;
      const base = node.git?.baseCommit ?? null;
      const hasCheckpoint = head !== null && base !== null && head !== base;
      // wave15 (j20r1n18): a 60-min timeout that never committed anything used to
      // be non-retryable, so the only node in the DAG stayed failed, auto kept
      // cycling noProgress and the arm burned the rest of its window. Opt in via
      // routing.retryTimeoutWithoutCheckpoint; maxAttempts still bounds the loop.
      if (!hasCheckpoint && project.config.routing?.retryTimeoutWithoutCheckpoint !== true) return false;
      // wave20 (j20r1n18): a root that timed out with nothing produced means the
      // timebox is too small for the task at hand, not that the task is
      // hopeless. Grow the node timebox (up to maxNodeTimeoutMinutes) before the
      // retry so the arm does not burn every attempt on the same too-short slice
      // and then park the whole DAG in noProgress.
      let grownTimeboxMs = null;
      try {
        const cap = Math.max(1, Number(project.config.maxNodeTimeoutMinutes ?? 240));
        const cur = Math.round(Number(node.timeboxMs ?? 0) / 60000);
        const isRoot = !node.parentId && !node.parentIds?.length;
        const completed = (store.listNodes(project.id) || []).filter((x) => x.status === 'completed').length;
        if (isRoot && completed === 0 && cur > 0 && cur < cap) {
          grownTimeboxMs = Math.min(cap, Math.ceil(cur * 1.5)) * 60000;
        }
      } catch (error) { lifecycleFault('retry-timebox', error, node); }
      await retryPinned(project, node, grownTimeboxMs ? { timeboxMs: grownTimeboxMs } : {});
      return true;
    }
    // wave19 (j20r1n18): a host-side attempt abort ("Host attempt terminated")
    // reaches this hook with stage 'run' when the attempt never produced a
    // result (hung worker, no tokens, no checkpoint). With
    // routing.retryTimeoutWithoutCheckpoint the arm must resume instead of
    // parking the only node in the DAG; maxAttempts still bounds the loop.
    if (/host attempt terminated/i.test(String(node?.error?.message ?? ''))
        && project.config.routing?.retryTimeoutWithoutCheckpoint === true) {
      await retryPinned(project, node, {});
      return true;
    }
    if (stage !== 'run') return false; // only run-stage transient failures otherwise
    if (!isTransientWorkerFailure(node)) return false;
    await retryPinned(project, node, {});
    return true;
  }

  async function maybeAutoUpgrade(project, node, stage) {
    if (needsSandbox(node)) return false; // Never upgrade unknown sandbox outcomes.
    if (stage !== 'run' && stage !== 'timeout') return false;
    if (rateLimitedFailure(node)) return false; // wave33: never escalate a rate-limited provider (same upstream quota).
    if (project.config.routing?.autoUpgrade !== true) return false;
    const maxAttempts = project.config.routing?.maxAttempts ?? 2;
    const attempts = Array.isArray(node.attempts) ? node.attempts.length : 0;
    if (attempts >= maxAttempts) return false;
    const maxCost = project.config.auto?.maxCostUsd ?? 0;
    if (maxCost > 0 && (node.costUsd ?? 0) >= maxCost) return false;
    if (node.kind === 'merge' || node.status !== 'failed' || hostUnresolved(node)) return false;
    const candidate = nextTierSelection(project, node.modelResolved ?? node.model);
    if (!candidate) return false;
    await retryPinned(project, node, { model: candidate, upgrade: true });
    return true;
  }
  return { retry, hostAutoUpgrade };
}
