/** Multi-parent preparation and follow-up; no unaudited merge launch path. */
import { LabError } from '../git-engine.js';
import { blocksText } from './activity.js';
import { attemptKey as keyOf, lifecycleFault, applyUsage } from './attempt-lifecycle.js';
import { buildMergePrompt, ensureUnionMergeAttributes as ensureUnionMergeAttributesWithGit,
  mergeResolutionOf as mergeResolutionOfWithGit } from './merge.js';
const hostCopy = structuredClone;
const UNION_MERGE_RULES = Object.freeze(['NOTES.md merge=union', 'results/* merge=union']);

export function createMergeLifecycle({ active, store, git, hostLive, hostChange, hostFinish, requireProject, sessionUsage }) {
  /** Union driver for append-only conflict files, scoped to this worktree. */
  async function ensureUnionMergeAttributes(worktreePath) {
    return ensureUnionMergeAttributesWithGit(git, worktreePath, UNION_MERGE_RULES);
  }

  function mergePrompt(project, node, selection, remotePrompt = '', external = false) {
    return buildMergePrompt(store, project, node, selection, remotePrompt, external);
  }

  async function verifyManagedMergeWorktree(project, node) {
    if (typeof git?.verifyWorktree === 'function') {
      return await git.verifyWorktree(project, node);
    }
    return node?.git?.worktreePath;
  }

  async function prepareMerge(project, node, managed) {
    // Re-verify managed linked-worktree ownership BEFORE writing union
    // attributes or running any Git merge/commit operation.
    const verifiedWt = await verifyManagedMergeWorktree(project, node);
    // Gap 1 (acceptance report): append-only artifacts — NOTES.md and results/*
    // checker outputs — collide in virtually every multi-way join, and the
    // merge worker frequently ends its turn without touching them, parking the
    // join on the only slot until a human merges by hand. git's union driver
    // resolves those automatically (both sides concatenated, exactly the append
    // semantic). It is installed per-worktree via info/attributes so tracked
    // files stay untouched and genuine conflicts still reach the worker.
    await ensureUnionMergeAttributes(verifiedWt);
    const others = (node.parentIds ?? [])
      .slice(1)
      .map((id) => store.getNode(project.id, id))
      .filter(Boolean);
    const prepared = [];
    const mergedParents = [];
    const missingParents = [];
    let conflicts = [];
    let failure = null;
    let conflictedParent = null;
    // Attempt EVERY parent instead of stopping at the first conflict — but git
    // cannot merge into a worktree that has unresolved conflicts, so after the
    // first conflicting parent the remaining parents are recorded as
    // missingParents and the Host merges them AFTER the agent resolves the open
    // conflict (see finishMergeInWorktreeWithMissing). This fixes the old loop
    // that broke at the first conflict and silently delivered an incomplete set
    // of parents to the merge agent (the j20r1n08 report's #7).
    for (const other of others) {
      if (!other.git?.headCommit || !other.git?.branch) {
        missingParents.push(other.id);
        prepared.push({ parentId: other.id, branch: other.git?.branch, headCommit: other.git?.headCommit, missing: 'no committed branch' });
        continue;
      }
      if (conflictedParent !== null) {
        missingParents.push(other.id);
        prepared.push({ parentId: other.id, branch: other.git.branch, headCommit: other.git.headCommit, missing: `deferred behind open conflict in ${conflictedParent}` });
        continue;
      }
      hostLive(managed);
      const result = await git.mergeBranchIntoWorktree(verifiedWt, other.git.branch, { project, node });
      hostLive(managed);
      const ok = result.code === 0 && result.conflicts.length === 0;
      prepared.push({
        parentId: other.id,
        branch: other.git.branch,
        headCommit: other.git.headCommit,
        clean: ok,
        conflicts: result.conflicts,
        stderr: result.stderr,
      });
      if (!ok) {
        conflicts = conflicts.concat(result.conflicts);
        if (!failure) failure = result.stderr || `git merge exited with ${result.code}`;
        // Leave the conflict markers in the worktree for the agent to resolve.
        conflictedParent = other.id;
        continue;
      }
      // `git merge --no-commit` leaves MERGE_HEAD behind; committing each parent
      // immediately is what lets the next parent merge in. Without this the 3rd
      // parent always failed with "MERGE_HEAD exists" and the failure was then
      // reported as a clean merge.
      try {
        // Route the direct two-argument prepare commit shape through verified
        // canonical-path + managed `{ project, node }` ownership enforcement.
        const commitPreparedParent = async (git) => {
          const step = await git.finishMergeInWorktree(node.git.worktreePath, `dshex(${node.id}): merge parent ${other.id} (prepare)`);
          return step;
        };
        const step = await commitPreparedParent({
          finishMergeInWorktree: async (rawWt, msg) => {
            const canonicalWt = await verifyManagedMergeWorktree(project, { ...node, git: { ...(node.git ?? {}), worktreePath: rawWt } });
            return git.finishMergeInWorktree(canonicalWt, msg, {
              project,
              node: { ...node, git: { ...(node.git ?? {}), worktreePath: canonicalWt } },
            });
          },
        });
        prepared[prepared.length - 1].mergeCommit = step.head;
        mergedParents.push(other.id);
      } catch (error) {
        if (error instanceof LabError && (error.code === 'worktree_conflict' || error.code === 'bad_path' || error.code === 'bad_branch')) {
          throw error;
        }
        // Committing the clean parent failed (for example a missing git
        // identity); keep the merge open for the agent instead of hiding it.
        conflictedParent = other.id;
        conflicts = conflicts.concat(['<commit-stage>']);
        prepared[prepared.length - 1].missing = String(error instanceof Error ? error.message : error).slice(0, 500);
      }
    }
    const openConflicts = [...new Set(conflicts)];
    node.merge = {
      ...(node.merge ?? {}),
      state: openConflicts.length > 0 ? 'conflict' : failure ? 'failed' : 'clean',
      conflictFiles: openConflicts,
      error: failure ? String(failure).slice(0, 2000) : null,
      prepared,
      mergedParents,
      missingParents,
      conflictedParent,
      preparedAt: Date.now(),
    };
    await hostChange(managed, 'node/merge_prepared', current => { hostLive(managed); current.merge = hostCopy(node.merge); });
  }

  async function mergeResolutionOf(node) {
    return mergeResolutionOfWithGit(git, node, store);
  }

  function isAutonomousMerge(project) {
    return project?.mode === 'auto' && project?.autoState?.strategy === 'autonomous';
  }

  async function onMergeTurnEnd(entry, result) {
    const { projectId, nodeId } = entry;
    if (active.get(keyOf(projectId, nodeId)) !== entry || entry.phase !== 'running') return;
    if (entry.shrinking) {
      try { await entry.shrinking; } catch (error) { lifecycleFault('merge-shrink', error, entry); }
    }
    // If the worker finished its turn on a conflicted merge, check whether it
    // resolved the tree; if so, commit it as a Host merge (committedBy=host).
    // In headless/autonomous mode, also settle clean merges immediately and
    // fail unresolved conflicts immediately instead of parking in `idle` for a
    // human UI click until the 10-minute watchdog kills the node.
    let resolvedHostMerge = null;
    let autonomousMode = false;
    let unresolvedConflicts = [];
    let unresolvedReason = null;
    const failAutonomousMerge = async (detail, conflictInfo = null) => {
      await hostChange(entry, 'node/merge_conflict_summary', (node) => {
        hostLive(entry);
        const current = node.merge ?? {};
        const reportedConflicts = Array.isArray(conflictInfo?.conflicts) ? conflictInfo.conflicts : [];
        const concreteReported = reportedConflicts.filter((f) => typeof f === 'string' && !f.startsWith('<'));
        const existingConflicts = Array.isArray(current.conflictFiles) ? current.conflictFiles : [];
        const resolvedFiles = concreteReported.length > 0
          ? concreteReported
          : (existingConflicts.length > 0 ? existingConflicts : reportedConflicts);
        node.merge = {
          ...current,
          conflictSummary: {
            parentIds: Array.isArray(node.parentIds) ? [...node.parentIds] : [],
            conflictFiles: [...resolvedFiles],
            conflictedParent: conflictInfo?.parentId ?? current.conflictedParent ?? null,
            mergedParents: Array.isArray(current.mergedParents) ? [...current.mergedParents] : [],
            missingParents: Array.isArray(current.missingParents) ? [...current.missingParents] : [],
            detail,
            at: Date.now(),
          },
        };
      }).catch((err) => lifecycleFault('merge-conflict-summary', err, entry));
      return await hostFinish(
        entry,
        null,
        new LabError('merge_unresolved_autonomous', detail, 409),
      );
    };
    try {
      const live = hostLive(entry);
      const project = hostCopy(requireProject(projectId));
      autonomousMode = isAutonomousMerge(project);
      const verifiedWt = await verifyManagedMergeWorktree(project, live);
      const verifiedLive = { ...live, git: { ...(live.git ?? {}), worktreePath: verifiedWt } };
      const resolution = await mergeResolutionOf(verifiedLive);
      const mergeDeferredParents = async () => {
        const missing = Array.isArray(live.merge?.missingParents) ? [...live.merge.missingParents] : [];
        const mergedParents = Array.isArray(live.merge?.mergedParents) ? [...live.merge.mergedParents] : [];
        for (let idx = 0; idx < missing.length; idx += 1) {
          const parentId = missing[idx];
          const parent = store.getNode(projectId, parentId);
          if (!parent?.git?.branch) continue;
          const step = await git.mergeBranchIntoWorktree(verifiedWt, parent.git.branch, { project, node: verifiedLive });
          if (step.code !== 0 || step.conflicts.length > 0) {
            const usage = await sessionUsage(live.sessionId);
            const remainingMissing = missing.slice(idx + 1);
            await hostChange(entry, 'node/merge_turn', (node, proj) => {
              hostLive(entry);
              applyUsage(proj, node, usage);
              node.merge = {
                ...(node.merge ?? {}),
                state: 'conflict',
                conflictFiles: step.conflicts,
                conflictedParent: parentId,
                mergedParents,
                missingParents: remainingMissing,
              };
              node.timestamps = { ...(node.timestamps ?? {}), lastActivityAt: Date.now() };
            });
            return { ok: false, parentId, conflicts: step.conflicts ?? [] };
          }
          await git.finishMergeInWorktree(verifiedWt, `dshex(${live.id}): merge parent ${parentId} (finish)`, { project, node: verifiedLive });
          mergedParents.push(parentId);
        }
        return { ok: true, mergedParents };
      };
      if (resolution?.resolved === true) {
        // Commit the resolved conflict first if MERGE_HEAD is still open,
        // then continue any parents deferred behind it.
        if (resolution.needsCommit) {
          await git.finishMergeInWorktree(verifiedWt, `dshex(${live.id}): merge resolved conflict`, { project, node: verifiedLive });
        }
        const deferred = await mergeDeferredParents();
        if (!deferred.ok) {
          if (autonomousMode) {
            return await failAutonomousMerge(
              `Autonomous merge encountered an unresolved conflict while merging parent ${deferred.parentId}: ${deferred.conflicts.join(', ') || 'unmerged files'}`,
              deferred,
            );
          }
          entry.phase = 'idle';
          return;
        }
        resolvedHostMerge = {
          summary: `merge committed by host after the worker resolved all conflicts (parents: ${(live.parentIds ?? []).join(' + ')})`,
          message: blocksText(result?.output) || undefined,
          committedBy: 'host',
          skipMissing: true,
        };
      } else if (autonomousMode && live.merge?.state === 'clean' && result?.stopReason === 'completed') {
        const deferred = await mergeDeferredParents();
        if (!deferred.ok) {
          return await failAutonomousMerge(
            `Autonomous merge encountered an unresolved conflict while merging parent ${deferred.parentId}: ${deferred.conflicts.join(', ') || 'unmerged files'}`,
            deferred,
          );
        }
        resolvedHostMerge = {
          summary: `clean merge auto-completed by host in autonomous mode (parents: ${(live.parentIds ?? []).join(' + ')})`,
          message: blocksText(result?.output) || undefined,
          committedBy: 'host',
          skipMissing: true,
        };
      } else if (resolution && resolution.resolved === false) {
        unresolvedConflicts = Array.isArray(resolution.conflicts) ? resolution.conflicts : [];
        unresolvedReason = resolution.reason ?? null;
      }
    } catch (error) { lifecycleFault('merge-auto-commit', error, entry); }
    if (resolvedHostMerge) {
      // ② Close the loop: a Host-committed merge is DONE. The old path only
      // recorded the commit and went idle, so the node stayed `running` and
      // held its slot until the 30-minute lease TTL reaped it (the wave6
      // report's 10–29 minute stall). Finish the node as completed now, the
      // same as a human clicking finish_merge.
      return await hostFinish(entry, {
        stopReason: 'completed',
        output: result?.output ?? [],
        usage: result?.usage ?? null,
      }, null, resolvedHostMerge);
    }
    if (result?.stopReason !== 'completed') return hostFinish(entry, null, new Error(`merge worker stopped: ${result?.stopReason}`));
    const usage = await sessionUsage(hostLive(entry).sessionId);
    await hostChange(entry, 'node/merge_turn', (node, project) => { hostLive(entry); node.lastReport = blocksText(result?.output) || node.lastReport || ''; applyUsage(project, node, usage); node.timestamps = { ...(node.timestamps ?? {}), lastActivityAt: Date.now() }; });
    if (autonomousMode) {
      const detail = unresolvedConflicts.length > 0
        ? `unresolved conflicts: ${unresolvedConflicts.join(', ')}`
        : (unresolvedReason || 'merge remained uncommitted after worker turn');
      return await failAutonomousMerge(
        `Autonomous merge did not converge (${detail}); failing fast instead of waiting for manual UI completion.`,
        { conflicts: unresolvedConflicts },
      );
    }
    entry.phase = 'idle'; return;
  }
  return { mergePrompt, verifyManagedMergeWorktree, prepareMerge, onMergeTurnEnd };
}
