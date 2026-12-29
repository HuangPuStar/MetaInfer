/** The only Host finish path, shared by DSH experiments, merges and external drivers. */
import { LabError } from '../git-engine.js';
import { failureDiagnostic, failureMessage } from '../failure.js';
import { applyPredictionToNode } from '../kernel/prediction.js';
import { blocksText, externalUsage } from './activity.js';
import { probeMergeCommit as probeMergeCommitWithGit, verifyCommittedFilesNoConflictMarkers as verifyCommittedFilesNoConflictMarkersWithGit,
  verifyMergeParents as verifyMergeParentsWithGit } from './merge.js';
import { applyUsage, closeAttempt, isTerminal, lifecycleFault, notifyTerminal, settleAttempt, stopStatus } from './attempt-lifecycle.js';
import { verifyHostCleanup } from './host-cleanup.js';
import { parentAttemptGpuJobBlockers } from './gpu-job-node.js';
import { DEFAULT_GPU_JOB_SETTLE_WAIT_MS } from './gpu-job-exec.js';

const hostCopy = structuredClone;
export function createHostTerminal({ ctx, store, kernel, lifetime, git, hostAdmission, onTerminated, hostNode, hostLive, hostChange,
  hostResult, hostDisposeHandles, hostCleanupEntry, hostAutoUpgrade, requireNode, requireProject, normalizeNodeReport,
  sessionUsage, verifyManagedMergeWorktree, getGpuJobRunner = null }) {
  async function syncBeforeExit(entry) {
    if (entry.shrinking) await entry.shrinking;
    if (entry.mirrorPending && typeof hostAdmission.shrink === 'function') {
      try {
        const synced = await hostAdmission.shrink(entry.projectId, entry.nodeId, entry.mirrorPending.resources, entry.mirrorPending.expectedOwner);
        if (synced?.ok === true) entry.mirrorPending = null;
        else lifecycleFault('mirror-unconfirmed', new Error(synced?.reason ?? 'Unknown mirror state'), entry);
      } catch (error) { lifecycleFault('mirror', error, entry); }
    }
    if (entry.wipCommit) {
      let wipTimer;
      await Promise.race([
        entry.wipCommit,
        new Promise((resolve) => { wipTimer = setTimeout(resolve, 10_000); wipTimer.unref?.(); }),
      ]).catch((error) => lifecycleFault('wip-exit-wait', error, entry)).finally(() => clearTimeout(wipTimer));
    }
  }
  function physical(entry) {
    // Timeout/cancellation is allowed to interrupt a finishing worker. Neither
    // side may race a second reaper or a second broker handoff. Abort and wait
    // for any child on-demand GPU jobs BEFORE verifying/reaping the parent
    // worktree, and fail closed whenever a child GPU job timed out, threw, or
    // remains active/unconfirmed for this attempt/session.
    entry.physical ??= (async () => {
      const runner = typeof getGpuJobRunner === 'function' ? getGpuJobRunner() : null;
      const gpuLeftover = [];
      if (runner) {
        try {
          runner.abortNodeJobs?.(entry.projectId, entry.nodeId);
        } catch (error) {
          lifecycleFault('gpu-job-abort', error, entry);
          gpuLeftover.push(`failed to abort child GPU job(s): ${error instanceof Error ? error.message : String(error)}`);
        }
        if (typeof runner.waitNodeJobsSettled === 'function') {
          try {
            const waitBudgetMs = Math.max(DEFAULT_GPU_JOB_SETTLE_WAIT_MS, Number(runner.settleWaitMs) || 0);
            const waitRes = await runner.waitNodeJobsSettled(entry.projectId, entry.nodeId, waitBudgetMs);
            if (waitRes?.settled !== true) {
              gpuLeftover.push('on-demand GPU child job did not finish settling within cleanup timeout');
            }
          } catch (error) {
            lifecycleFault('gpu-job-wait', error, entry);
            gpuLeftover.push(`waiting for child GPU job settlement failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
      const attemptBlockers = parentAttemptGpuJobBlockers(store, entry.projectId, entry.nodeId, {
        attempt: entry.owner?.currentAttempt ?? null,
        sessionId: entry.owner?.sessionId ?? null,
      });
      if (gpuLeftover.length > 0 || attemptBlockers.length > 0) {
        return {
          verifiedClean: false,
          at: Date.now(),
          leftover: [...gpuLeftover, ...attemptBlockers],
          proofScope: 'gpu-job-child-unsettled',
        };
      }
      return verifyHostCleanup({ ctx, hostAdmission, node: hostNode(entry), lease: entry.rawAdmissionLease,
        owner: () => hostNode(entry), remoteStarted: entry.launchAttempted === true });
    })();
    return entry.physical;
  }
  /** #8: is the worktree's HEAD already a valid merge commit for this node?
   * All parents must be ancestors of HEAD, no MERGE_HEAD, no conflict markers. */
  async function probeMergeCommit(node) {
    return probeMergeCommitWithGit(git, store, node);
  }

  const TERMINAL_USAGE_TIMEOUT_MS = 150;
  const USAGE_PENDING = Symbol('usage_pending');

  function hasAutoSpendBudget(project) {
    if (project?.mode !== 'auto') return false;
    const autoCfg = project.config?.auto;
    return (Number.isFinite(Number(autoCfg?.maxTokens)) && Number(autoCfg.maxTokens) > 0)
      || (Number.isFinite(Number(autoCfg?.maxCostUsd)) && Number(autoCfg.maxCostUsd) > 0);
  }

  function hasMeasuredTokens(usage) {
    if (!usage || typeof usage !== 'object') return false;
    return (Number(usage.totalTokens) || 0) > 0
      || (Number(usage.inputTokens) || 0) > 0
      || (Number(usage.outputTokens) || 0) > 0;
  }

  async function collectTerminalUsage(entry, details = {}, { bounded = true } = {}) {
    if (details.usage && typeof details.usage === 'object') return details.usage;
    if (entry.external) {
      const raw = details.rawUsage ?? details.error?.usage ?? entry.lastExternalUsage ?? null;
      return raw ? externalUsage(raw) : null;
    }
    const sessionId = entry.owner?.sessionId;
    if (typeof sessionId !== 'string' || !sessionId || typeof sessionUsage !== 'function') return null;
    const readPromise = entry.usagePromise ?? (entry.usagePromise = Promise.resolve().then(() => sessionUsage(sessionId)).then(
      (measured) => (measured && typeof measured === 'object' ? measured : null),
      (error) => { lifecycleFault('session-usage', error, entry); return null; },
    ));
    if (!bounded) return await readPromise;
    let timer;
    try {
      return await Promise.race([
        readPromise,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(USAGE_PENDING), TERMINAL_USAGE_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function reconcileLateUsage(entry, expectedAttempt, expectedSessionId, usage) {
    if (lifetime?.signal?.aborted) return 'aborted';
    if (!hasMeasuredTokens(usage)) return 'no_usage';
    if (!kernel?.executor) return 'write_failed';
    const runLocked = typeof store?.withProjectLock === 'function'
      ? (fn) => store.withProjectLock(entry.projectId, fn)
      : (fn) => fn();
    const MAX_RECONCILE_ATTEMPTS = 3;
    for (let attemptIdx = 0; attemptIdx < MAX_RECONCILE_ATTEMPTS; attemptIdx += 1) {
      try {
        const outcome = await runLocked(async () => {
          if (lifetime?.signal?.aborted) return 'aborted';
          await kernel.executor.ensureRecoveredLocked?.(entry.projectId);
          const project = store.getProject(entry.projectId);
          const rawNode = store.getNode(entry.projectId, entry.nodeId);
          if (!project || !rawNode || !isTerminal(rawNode.status)) return 'stale_owner';
          if ((rawNode.currentAttempt ?? 0) !== expectedAttempt || rawNode.sessionId !== expectedSessionId) return 'stale_owner';
          const attempt = rawNode.attempts?.at(-1);
          if (attempt && attempt.sessionId === expectedSessionId && attempt.usage) {
            const prevTotal = Number(attempt.usage.totalTokens ?? 0) || 0;
            const nextTotal = Number(usage.totalTokens ?? 0) || 0;
            if (prevTotal >= nextTotal) return 'already_recorded';
          }
          const nextNode = hostCopy(rawNode);
          const nextProject = hostCopy(project);
          applyUsage(nextProject, nextNode, usage);
          const commitFn = typeof store?.withWritePermit === 'function' && typeof kernel.executor.commitLocked === 'function'
            ? () => store.withWritePermit(() => kernel.executor.commitLocked(entry.projectId, {
                actor: { kind: 'system', id: 'runtime' },
                causeId: `${entry.nodeId}:usage:${expectedAttempt}`,
                expectedProjectRevision: project.revision,
                basis: rawNode.rev ?? 0,
                mutations: [{ op: 'node.put', nodeId: entry.nodeId, node: nextNode, eventType: 'node/usage_reconciled' }],
              }))
            : () => kernel.executor.commit(entry.projectId, {
                actor: { kind: 'system', id: 'runtime' },
                causeId: `${entry.nodeId}:usage:${expectedAttempt}`,
                expectedProjectRevision: project.revision,
                basis: rawNode.rev ?? 0,
                mutations: [{ op: 'node.put', nodeId: entry.nodeId, node: nextNode, eventType: 'node/usage_reconciled' }],
              });
          const res = await commitFn();
          if (res?.ok === true) return 'reconciled';
          return res?.code === 'stale_basis' ? 'retryable_write_failed' : 'write_failed';
        });
        if (outcome !== 'retryable_write_failed') return outcome;
      } catch (error) {
        lifecycleFault('late-usage', error, entry);
        if (attemptIdx + 1 >= MAX_RECONCILE_ATTEMPTS) return 'write_failed';
      }
    }
    return 'write_failed';
  }

  async function maybeHostAutoUpgrade(entry, stage) {
    const project = store.getProject(entry.projectId);
    if (entry.usagePending && hasAutoSpendBudget(project)) {
      if (entry.lateUsageSettled) {
        if (entry.lateUsageAccounted !== true) return;
        const fresh = store.getNode(entry.projectId, entry.nodeId);
        if (fresh && isTerminal(fresh.status)
          && (fresh.currentAttempt ?? 0) === (entry.owner?.currentAttempt ?? 0)
          && fresh.sessionId === entry.owner?.sessionId) {
          await hostAutoUpgrade(entry, stage);
        }
      } else {
        entry.deferredAutoUpgradeStage = stage;
      }
      return;
    }
    await hostAutoUpgrade(entry, stage);
  }

  function applyUsageIfUnrecorded(project, node, usage) {
    if (!usage || typeof usage !== 'object') return;
    const attempt = node.attempts?.at(-1);
    if (attempt && attempt.sessionId === node.sessionId && attempt.usage) {
      const prevTotal = Number(attempt.usage.totalTokens ?? 0) || 0;
      const nextTotal = Number(usage.totalTokens ?? 0) || 0;
      if (prevTotal >= nextTotal) return;
    }
    applyUsage(project, node, usage);
  }

  async function hostTerminal(entry, status, details = {}) {
    const requestedAt = details.requestedAt ?? Date.now(), payload = details.preemptionPayload ?? {};
    const preemption = details.kind === 'preempted' ? { at: requestedAt, by: payload.by ?? 'dispatcher',
      forNodeId: payload.forNodeId ?? null, reason: payload.reason ?? 'higher-priority work needed this slot',
      causeId: payload.causeId ?? `preempt:${entry.nodeId}:${requestedAt}`,
      appeal: { status: 'open', deadlineAt: Date.now() + 24 * 60 * 60_000, endpoint: '/api/metainfer-research-lab/preemption/appeal' } } : null;
    const cleanup = details.cleanup ?? await physical(entry);
    hostNode(entry);
    // Disk policy enforcement (after-the-fact): flag a node that left oversized
    // untracked files in its worktree so a human can inspect/clean before the next
    // node copies them around. The commit guard already refuses to add >maxFileMb
    // files to history.
    let diskWarning = null;
    try {
      const project = requireProject(entry.projectId);
      const policy = project.config?.diskPolicy ?? {};
      const maxUntrackedMb = Number(policy.maxUntrackedMb ?? 200);
      const maxFileMb = Number(policy.maxFileMb ?? 100);
      const currentWorktree = hostNode(entry).git?.worktreePath;
      const files = currentWorktree && typeof git?.untrackedFiles === 'function' ? await git.untrackedFiles(currentWorktree) : [];
      const totalBytes = files.reduce((sum, file) => sum + Number(file.size ?? 0), 0);
      const largest = files.reduce((max, file) => (Number(file.size ?? 0) > Number(max?.size ?? 0) ? file : max), null);
      const tooMuch = maxUntrackedMb > 0 && totalBytes > maxUntrackedMb * 1024 * 1024;
      const tooBig = maxFileMb > 0 && largest !== null && Number(largest.size) > maxFileMb * 1024 * 1024;
      if (tooMuch || tooBig) {
        diskWarning = {
          at: Date.now(),
          untrackedBytes: totalBytes,
          untrackedFiles: files.length,
          largestFile: largest ? { path: largest.path, sizeBytes: Number(largest.size) } : null,
          maxUntrackedMb,
          maxFileMb,
        };
      }
    } catch (error) { lifecycleFault('disk-warning', error, entry); }
    if (entry.terminating && !details.fromHostEnd) return entry.terminating;
    let wipHead = null;
    if (cleanup.verifiedClean && status !== 'completed' && details.stage === 'timeout') {
      // Preserve non-merge worker progress before timeout; skip merges so open conflicts are never staged.
      try {
        const snapshotNode = hostNode(entry);
        if (snapshotNode.kind !== 'merge') {
          const wip = await git.commitWorktree(requireProject(entry.projectId), snapshotNode, `wip(${snapshotNode.id}): checkpoint before ${status}`);
          if (wip?.head) wipHead = wip.head;
        }
      } catch (error) { lifecycleFault('timeout-checkpoint', error, entry); }
    }
    // A merge node whose timebox fired AFTER the worktree was already committed
    // correctly is not a failure: the merge result exists even though the Host
    // attempt ended as 'failed' (the j20r1n08 report's #8). Probe the worktree
    // before writing the terminal state; a valid merge commit upgrades the
    // outcome to completed.
    let terminalStatus = status;
    let mergeProbe = null;
    if (status === 'failed' && (() => { const node = requireNode(entry.projectId, entry.nodeId); return node.kind === 'merge'; })()) {
      try { mergeProbe = await probeMergeCommit(hostNode(entry)); } catch (error) { lifecycleFault('merge-probe', error, entry); }
      if (mergeProbe?.valid === true) terminalStatus = 'completed';
    }
    if (entry.terminating && !details.fromHostEnd) return entry.terminating;
    if (entry.terminalPromise) return entry.terminalPromise;
    // Once the terminal handoff begins, a second stop waits for it instead
    // of releasing the same permit or publishing a contradictory outcome.
    entry.settling = true;
    let pending;
    pending = (async () => {
      const collected = await collectTerminalUsage(entry, details);
      const usageTimedOut = collected === USAGE_PENDING;
      const resolvedUsage = usageTimedOut ? null : collected;
      if (usageTimedOut) {
        entry.usagePending = true;
        const expectedAttempt = entry.owner?.currentAttempt ?? 0;
        const expectedSessionId = entry.owner?.sessionId ?? null;
        if (entry.usagePromise && !entry.lateUsageAttached) {
          entry.lateUsageAttached = true;
          entry.lateUsagePromise = entry.usagePromise.then(async (lateUsage) => {
            try { await pending; } catch {}
            if (lifetime?.signal?.aborted) return;
            let accounted = false;
            if (lateUsage && typeof lateUsage === 'object') {
              try {
                const outcome = await reconcileLateUsage(entry, expectedAttempt, expectedSessionId, lateUsage);
                accounted = outcome === 'no_usage' || outcome === 'already_recorded' || outcome === 'reconciled';
              } catch (error) {
                lifecycleFault('late-usage', error, entry);
                accounted = false;
              }
            }
            entry.lateUsageAccounted = accounted;
            entry.lateUsageSettled = true;
            if (accounted && entry.deferredAutoUpgradeStage && !lifetime?.signal?.aborted) {
              const stage = entry.deferredAutoUpgradeStage;
              entry.deferredAutoUpgradeStage = null;
              try {
                const fresh = store.getNode(entry.projectId, entry.nodeId);
                if (fresh && isTerminal(fresh.status)
                  && (fresh.currentAttempt ?? 0) === expectedAttempt
                  && fresh.sessionId === expectedSessionId) {
                  await hostAutoUpgrade(entry, stage);
                }
              } catch (error) {
                lifecycleFault('deferred-auto-upgrade', error, entry);
              }
            }
          }).catch((error) => {
            entry.lateUsageAccounted = false;
            entry.lateUsageSettled = true;
            lifecycleFault('late-usage', error, entry);
          });
        }
      }
      hostNode(entry);
      const result = await settleAttempt(entry, {
        own: released => hostNode(entry, released),
        physical: async () => cleanup,
        release: () => entry.rawRelease ??= hostAdmission.release(entry.projectId, entry.nodeId, hostCopy(entry.rawAdmissionLease)),
        commit: async ({ clean }) => {
          await hostChange(entry, preemption ? 'node/preempted' : terminalStatus === 'completed' ? 'node/completed' : terminalStatus === 'cancelled' ? 'node/cancelled' : 'node/failed', (n, project) => {
            if (!['planned', 'running'].includes(n.status)) throw new LabError('host_budget_held', 'Host attempt is already terminal', 409);
            if (terminalStatus === 'completed') {
              if (mergeProbe?.valid !== true) hostLive(entry);
              if (mergeProbe?.valid === true) {
                // The worktree already carries the result: adopt it as the report.
                n.report = normalizeNodeReport({ summary: `merge completed in the worktree before the timebox fired (adopted from HEAD ${mergeProbe.head ?? 'unknown'})`, success: true }) ?? n.report ?? { summary: 'merge completed in the worktree before the timebox fired', success: true };
                n.reportText = details.reportText ?? n.reportText ?? '';
                if (mergeProbe.head) n.git.headCommit = mergeProbe.head;
                n.merge = { ...(n.merge ?? {}), state: 'committed', committedAt: Date.now(), committedBy: 'host', headCommit: mergeProbe.head ?? n.merge?.headCommit ?? null };
              } else {
                n.report = details.report; n.reportText = details.reportText ?? '';
                if (details.head) n.git.headCommit = details.head;
                if (details.merge) n.merge = details.merge;
              }
              const predOutcome = applyPredictionToNode(n);
              if (predOutcome?.openRetroTicket) {
                n.predictionRetro = { at: Date.now(), outcome: predOutcome.prediction };
              }
            } else {
              n.report = null;
              if (wipHead && n.git) n.git.headCommit = wipHead;
            }
            n.status = terminalStatus; n.cleanup = cleanup;
            if (!clean) n.hostBudgetCleanup = { attempt: n.currentAttempt, sessionId: n.sessionId,
              verifiedClean: false, at: Date.now(), phase: cleanup.verifiedClean ? 'release-pending' : 'cleanup-pending' };
            if (details.error && terminalStatus !== 'completed') n.error = failureDiagnostic(n, details.stage ?? 'run', details.error); else delete n.error;
            if (details.kind && terminalStatus !== 'completed') n.termination = { ...cleanup, kind: details.kind, requestedAt, killedAt: Date.now() };
            else if (terminalStatus === 'completed') delete n.termination;
            if (preemption) n.preemption = preemption;
            if (resolvedUsage) applyUsageIfUnrecorded(project, n, resolvedUsage);
            if (diskWarning !== null) n.diskWarning = diskWarning;
            if (entry.external && n.executionRun) {
              n.executionRun = { ...n.executionRun, status: terminalStatus, endedAt: Date.now(),
                ...(details.kind ? { termination: details.kind } : {}) };
              if (details.threadId) n.executionThreadId = details.threadId;
            }
            closeAttempt(n, terminalStatus, details.kind ?? terminalStatus, Date.now(),
              details.error && terminalStatus !== 'completed' ? failureMessage(details.error) : undefined);
            if (clean) {
              for (const field of ['claim', 'admission', 'resourcesHeld', 'lease', 'hostBudgetGate', 'leaseTtlWarning']) delete n[field];
              n.deadlineAt = null;
              n.hostBudgetCleanup = { attempt: n.currentAttempt, sessionId: n.sessionId, verifiedClean: true, at: Date.now() };
            }
          }, { cleaned: clean, ...(diskWarning !== null ? { data: { diskWarning } } : {}), ...(preemption ? { causeId: preemption.causeId, data: { kind: 'preempted', preemption, ...(diskWarning !== null ? { diskWarning } : {}) } } : {}) });
        },
        finalize: () => hostAdmission.finalize(entry.projectId, entry.nodeId),
      });
      if (!result.released) return hostResult(entry, 'held', 'HOST_CLEANUP_UNCONFIRMED');
      notifyTerminal(store, entry, onTerminated);
      return { node: hostCopy(requireNode(entry.projectId, entry.nodeId)), revision: requireProject(entry.projectId).revision };
    })();
    entry.terminalPromise = pending;
    try {
      return await pending;
    } catch (error) {
      if (entry.terminalPromise === pending) {
        entry.terminalPromise = null;
        entry.settling = false;
      }
      throw error;
    }
  }
  function hostEnd(entry, kind, payload = {}) {
    if (Number.isInteger(payload.expectedRevision) && payload.expectedRevision !== requireProject(entry.projectId).revision) throw new LabError('stale_basis', 'project revision changed since authorization', 409);
    if (entry.terminating) return entry.terminating;
    const current = requireNode(entry.projectId, entry.nodeId);
    if (entry.done && (entry.settling || isTerminal(current.status))) return entry.done;
    const requestedAt = Date.now();
    const priorPhase = entry.phase;
    entry.stopUnconfirmed = false;
    entry.phase = 'terminating'; entry.controller.abort();
    let stopUnconfirmed = false;
    let stopPromise;
    stopPromise = (async () => {
      try {
        await syncBeforeExit(entry);
        let disposed = { confirmed: true };
        try {
          disposed = (await hostDisposeHandles(entry, { requireStopConfirmation: true })) ?? { confirmed: true };
        } catch (error) {
          lifecycleFault('dispose-before-stop', error, entry);
          disposed = { confirmed: false, error };
        }
        if (disposed.confirmed !== true && !entry.activationSettled) {
          stopUnconfirmed = true;
          entry.stopUnconfirmed = true;
          entry.phase = entry.activation ? 'running' : priorPhase;
          entry.controller = new AbortController();
          if (entry.terminating === stopPromise) entry.terminating = null;
          if (entry.done === stopPromise) entry.done = null;
          return hostResult(entry, 'held', 'HOST_STOP_UNCONFIRMED');
        }
        hostNode(entry);
        const cancelled = stopStatus(kind) === 'cancelled';
        const timeoutMinutes = Math.max(1, Math.round((Number(current.timeboxMs) || 0) / 60_000));
        const fallbackMessage = kind === 'timeout'
          ? `node exceeded its ${timeoutMinutes} minute deadline and was terminated`
          : cancelled ? 'cancelled by user' : 'Host attempt terminated';
        return await hostTerminal(entry, cancelled ? 'cancelled' : 'failed', { kind, fromHostEnd: true, requestedAt, preemptionPayload: payload, stage: kind === 'timeout' ? 'timeout' : 'run', error: payload.message ?? payload.reason ?? fallbackMessage });
      } catch (error) {
        lifecycleFault('host-stop', error, entry);
        // Never write through a changed owner, including a late release ACK.
        return hostResult(entry, 'held', error.code ?? 'HOST_CLEANUP_UNCONFIRMED');
      } finally {
        if (!stopUnconfirmed) {
          await hostCleanupEntry(entry);
          if (stopStatus(kind) === 'failed') await maybeHostAutoUpgrade(entry, kind === 'timeout' ? 'timeout' : 'run');
        }
      }
    })();
    entry.terminating = stopPromise;
    entry.done = stopPromise;
    return stopPromise;
  }
  function hostFinish(entry, result, failure, mergePayload) {
    if (entry.done) return entry.done;
    entry.phase = 'finishing';
    entry.done = (async () => {
      try {
        await syncBeforeExit(entry);
        let node = hostLive(entry), project = hostCopy(requireProject(entry.projectId));
        if (failure) throw failure;
        if (result?.stopReason !== 'completed') throw new LabError('worker_incomplete', `worker stopped: ${result?.stopReason}`, 409);
        const report = normalizeNodeReport(mergePayload ? { summary: mergePayload.summary?.trim() || 'Merge completed by the user', success: true } : result.structured);
        if (!report) throw new LabError('invalid_report', 'worker returned no valid structured report', 409);
        const verifiedMergeWt = (mergePayload || node.kind === 'merge')
          ? await verifyManagedMergeWorktree(project, node)
          : node.git.worktreePath;
        const verifiedMergeNode = (mergePayload || node.kind === 'merge')
          ? { ...node, git: { ...(node.git ?? {}), worktreePath: verifiedMergeWt } }
          : node;
        const branch = await git.branchOf(verifiedMergeWt); node = hostLive(entry);
        if (branch !== node.git.branch) throw new LabError('branch_changed', 'worker left the expected Host branch', 409);
        const cleanup = await physical(entry); node = hostLive(entry);
        if (!cleanup.verifiedClean) throw new LabError('cleanup_unconfirmed', 'Cannot commit while worktree cleanup remains unconfirmed.', 409);
        if (mergePayload && mergePayload.skipMissing !== true) {
          // Parents that stayed unmerged behind an open conflict are merged now,
          // after the agent resolved it (the j20r1n08 report's #7 continuation).
          const missing = Array.isArray(node.merge?.missingParents) ? node.merge.missingParents : [];
          for (const parentId of missing) {
            const parent = store.getNode(project.id, parentId);
            if (!parent?.git?.branch) continue;
            const step = await git.mergeBranchIntoWorktree(verifiedMergeWt, parent.git.branch, { project, node: verifiedMergeNode });
            if (step.code !== 0 || step.conflicts.length > 0) {
              throw new LabError('merge_conflicts', `parent ${parentId} still conflicts after the agent's resolution: ${step.conflicts.join(', ') || step.stderr}`, 409);
            }
            const stepCommit = await git.finishMergeInWorktree(verifiedMergeWt, `dshex(${node.id}): merge parent ${parentId} (finish)`, { project, node: verifiedMergeNode });
            node = hostLive(entry);
            node.git.headCommit = stepCommit.head;
          }
        }
        const commit = mergePayload
          ? await git.finishMergeInWorktree(verifiedMergeWt, `dshex(${node.id}): merge ${(node.parentIds ?? []).join(' + ')}`, { project, node: verifiedMergeNode })
          : await git.commitWorktree(project, node, `dshex(${node.id}): ${node.title}`);
        node = hostLive(entry);
        if (mergePayload || node.kind === 'merge') {
          const parentCheck = await verifyMergeParentsWithGit(git, store, verifiedMergeNode, { headRef: commit.head || 'HEAD' });
          if (!parentCheck.ok) {
            throw new LabError('merge_incomplete', `merge HEAD does not contain all frozen parents: ${parentCheck.reason}`, 409);
          }
          const baseRef = typeof node.git?.baseCommit === 'string' && node.git.baseCommit.trim()
            ? node.git.baseCommit.trim()
            : parentCheck.firstParentHead;
          if (baseRef && typeof git?.runGit === 'function') {
            const cleanCheck = await verifyCommittedFilesNoConflictMarkersWithGit(git, verifiedMergeWt, baseRef, commit.head || 'HEAD');
            if (!cleanCheck.ok) {
              throw new LabError('merge_conflicts', `committed merge failed verification: ${cleanCheck.reason}`, 409);
            }
          }
        }
        const usage = entry.external && result.usage
          ? externalUsage(result.usage)
          : await (entry.usagePromise ?? (entry.usagePromise = Promise.resolve().then(() => sessionUsage(node.sessionId))));
        hostLive(entry);
        return await hostTerminal(entry, 'completed', { report, reportText: mergePayload?.message ?? blocksText(result.output), head: commit.head, usage, cleanup, threadId: result.threadId,
          ...(mergePayload ? { merge: { ...node.merge, missingParents: [], state: 'committed', committedAt: Date.now(), committedBy: mergePayload.committedBy ?? 'human', headCommit: commit.head } } : {}) });
      } catch (error) {
        if (entry.terminating) return await entry.terminating;
        hostNode(entry);
        return await hostTerminal(entry, 'failed', {
          error,
          rawUsage: result?.usage ?? error?.usage ?? null,
          ...(error.code === 'host_deadline' ? { kind: 'timeout' } : {}),
          stage: error.code === 'host_deadline' ? 'timeout' : 'run',
        });
      } finally {
        if (!entry.terminating) await hostCleanupEntry(entry);
        if (!entry.terminating) await maybeHostAutoUpgrade(entry, requireNode(entry.projectId, entry.nodeId).error?.stage ?? 'run');
      }
    })();
    // Callers attach their own completion; retain failures for dispose/cancel too.
    entry.done.catch(error => lifecycleFault('host-finish', error, entry));
    return entry.done;
  }
  return { hostEnd, hostFinish };
}
