/** The only Host finish path, shared by DSH experiments, merges and external drivers. */
import { LabError } from '../git-engine.js';
import { failureDiagnostic, failureMessage } from '../failure.js';
import { applyPredictionToNode } from '../kernel/prediction.js';
import { blocksText, externalUsage } from './activity.js';
import { probeMergeCommit as probeMergeCommitWithGit, verifyCommittedFilesNoConflictMarkers as verifyCommittedFilesNoConflictMarkersWithGit,
  verifyMergeParents as verifyMergeParentsWithGit } from './merge.js';
import { applyUsage, closeAttempt, isTerminal, lifecycleFault, notifyTerminal, settleAttempt, stopStatus } from './attempt-lifecycle.js';
import { verifyHostCleanup } from './host-cleanup.js';

const hostCopy = structuredClone;
export function createHostTerminal({ ctx, store, git, hostAdmission, onTerminated, hostNode, hostLive, hostChange,
  hostResult, hostDisposeHandles, hostCleanupEntry, hostAutoUpgrade, requireNode, requireProject, normalizeNodeReport,
  sessionUsage, verifyManagedMergeWorktree }) {
  async function syncBeforeExit(entry) {
    if (entry.shrinking) await entry.shrinking;
    if (entry.mirrorPending && typeof hostAdmission.shrink === 'function') {
      try {
        const synced = await hostAdmission.shrink(entry.projectId, entry.nodeId, entry.mirrorPending.resources, entry.mirrorPending.expectedOwner);
        if (synced?.ok === true) entry.mirrorPending = null;
        else lifecycleFault('mirror-unconfirmed', new Error(synced?.reason ?? 'Unknown mirror state'), entry);
      } catch (error) { lifecycleFault('mirror', error, entry); }
    }
    if (entry.wipCommit) await entry.wipCommit;
  }
  function physical(entry) {
    // Timeout/cancellation is allowed to interrupt a finishing worker. Neither
    // side may race a second reaper or a second broker handoff.
    entry.physical ??= verifyHostCleanup({ ctx, hostAdmission, node: hostNode(entry), lease: entry.rawAdmissionLease,
      owner: () => hostNode(entry), remoteStarted: entry.launchAttempted === true });
    return entry.physical;
  }
  /** #8: is the worktree's HEAD already a valid merge commit for this node?
   * All parents must be ancestors of HEAD, no MERGE_HEAD, no conflict markers. */
  async function probeMergeCommit(node) {
    return probeMergeCommitWithGit(git, store, node);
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
    if (entry.terminating && !details.kind) return entry.terminating;
    // Once the terminal handoff begins, a second stop waits for it instead
    // of releasing the same permit or publishing a contradictory outcome.
    entry.settling = true;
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
            applyPredictionToNode(n);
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
          if (details.usage) applyUsage(project, n, details.usage);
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
  }
  function hostEnd(entry, kind, payload = {}) {
    if (Number.isInteger(payload.expectedRevision) && payload.expectedRevision !== requireProject(entry.projectId).revision) throw new LabError('stale_basis', 'project revision changed since authorization', 409);
    if (entry.terminating) return entry.terminating;
    const current = requireNode(entry.projectId, entry.nodeId);
    if (entry.done && (entry.settling || isTerminal(current.status))) return entry.done;
    const requestedAt = Date.now();
    entry.phase = 'terminating'; entry.controller.abort();
    entry.terminating = (async () => {
      try {
        await syncBeforeExit(entry);
        try { await hostDisposeHandles(entry); }
        catch (error) { lifecycleFault('dispose-before-stop', error, entry); }
        hostNode(entry);
        const cancelled = stopStatus(kind) === 'cancelled';
        const timeoutMinutes = Math.max(1, Math.round((Number(current.timeboxMs) || 0) / 60_000));
        const fallbackMessage = kind === 'timeout'
          ? `node exceeded its ${timeoutMinutes} minute deadline and was terminated`
          : cancelled ? 'cancelled by user' : 'Host attempt terminated';
        return await hostTerminal(entry, cancelled ? 'cancelled' : 'failed', { kind, requestedAt, preemptionPayload: payload, stage: kind === 'timeout' ? 'timeout' : 'run', error: payload.message ?? payload.reason ?? fallbackMessage });
      } catch (error) {
        lifecycleFault('host-stop', error, entry);
        // Never write through a changed owner, including a late release ACK.
        return hostResult(entry, 'held', error.code ?? 'HOST_CLEANUP_UNCONFIRMED');
      } finally {
        await hostCleanupEntry(entry);
        if (stopStatus(kind) === 'failed') await hostAutoUpgrade(entry, kind === 'timeout' ? 'timeout' : 'run');
      }
    })();
    entry.done = entry.terminating;
    return entry.terminating;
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
        const usage = entry.external && result.usage ? externalUsage(result.usage) : await sessionUsage(node.sessionId);
        hostLive(entry);
        return await hostTerminal(entry, 'completed', { report, reportText: mergePayload?.message ?? blocksText(result.output), head: commit.head, usage, cleanup, threadId: result.threadId,
          ...(mergePayload ? { merge: { ...node.merge, missingParents: [], state: 'committed', committedAt: Date.now(), committedBy: mergePayload.committedBy ?? 'human', headCommit: commit.head } } : {}) });
      } catch (error) {
        if (entry.terminating) return await entry.terminating;
        hostNode(entry);
        return await hostTerminal(entry, 'failed', { error, ...(error.code === 'host_deadline' ? {kind:'timeout'} : {}), stage: error.code === 'host_deadline' ? 'timeout' : 'run' });
      } finally {
        if (!entry.terminating) await hostCleanupEntry(entry);
        if (!entry.terminating) await hostAutoUpgrade(entry, requireNode(entry.projectId, entry.nodeId).error?.stage ?? 'run');
      }
    })();
    // Callers attach their own completion; retain failures for dispose/cancel too.
    entry.done.catch(error => lifecycleFault('host-finish', error, entry));
    return entry.done;
  }
  return { hostEnd, hostFinish };
}
