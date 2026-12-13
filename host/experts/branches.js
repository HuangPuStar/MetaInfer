import { createHash } from 'node:crypto';
import path from 'node:path';
import { LabError } from '../git-engine.js';
import { cleanModelRef, validateModelSelection } from '../models.js';
import { executionSnapshot, resolveExecutionProfile, validateExecutionDemand } from '../execution.js';
import { sandboxProfileOf } from '../sandbox-state.js';
import { newSessionId } from '../store.js';
import { promptHash } from '../snapshot.js';
import { clampNodeTitle, isBlank } from '../titles.js';
import { isNonBlockingSuccessor } from '../kernel/runnable.js';
import { nodeTimeboxBounds, formatReceivedValue, buildSynthesizedMerge } from './planning.js';

export function createBranches({
  requireProject, commitMutations, normalizeNeeds, sealParent, createChild, ctx, store,
  git,
  }) {


  async function createSuccessor(projectId, parentId, input) {
    let validatedModel = null;
    if (input?.model !== undefined) {
      const candidate = cleanModelRef(input.model);
      if (!candidate) throw new LabError('bad_request', 'model must be {profileId} or {provider, model, reasoningEffort?}', 400);
      validatedModel = await validateModelSelection(ctx, requireProject(projectId), candidate);
    }
    return store.withProjectLock(projectId, async () => {
      const project = requireProject(projectId);
      const parent = store.getNode(projectId, parentId);
      if (!parent) throw new LabError('node_not_found', `unknown node: ${parentId}`, 404);
      if (parent.status !== 'completed') {
        throw new LabError('node_not_completed_source', `node ${parentId} is ${parent.status}; only completed nodes can get successors ("sealed" only means the node already has children)`, 409);
      }
      // Clamp rather than reject: see host/titles.js.
      const title = clampNodeTitle(input?.title);
      const prompt = typeof input?.prompt === 'string' ? input.prompt.trim() : '';
      if (isBlank(title)) throw new LabError('bad_request', 'title is required', 400);
      if (prompt.length < 10 || prompt.length > 8000) throw new LabError('bad_request', 'prompt must be 10..8000 characters', 400);
      const { needs, code: needsCode, error } = normalizeNeeds(input?.needs, project);
      if (error) throw new LabError(needsCode ?? 'bad_request', error, 400);
      const bounds = nodeTimeboxBounds(project);
      const timeboxMinutes = input?.timeboxMinutes === undefined || input?.timeboxMinutes === null
        ? bounds.default
        : input.timeboxMinutes;
      if (!Number.isInteger(timeboxMinutes) || timeboxMinutes < bounds.min || timeboxMinutes > bounds.max) {
        throw new LabError('bad_request', `timeboxMinutes must be ${bounds.min}..${bounds.max} (got ${formatReceivedValue(timeboxMinutes)})`, 400);
      }
      const nodes = store.listNodes(projectId);
      if (nodes.length >= (project.config.maxNodes ?? 1024)) {
        throw new LabError('max_nodes', 'maxNodes reached for this project', 409);
      }
      const execution = resolveExecutionProfile(project, {
        executionProfile: input?.executionProfile,
        taskType: input?.taskType,
        inheritExecution: parent.execution,
      });
      validateExecutionDemand(project.config, { execution, needs, timeboxMs: timeboxMinutes * 60000 });
      const node = await createChild(project, parent, {
        title,
        prompt,
        successCriteria: typeof input?.successCriteria === 'string' ? input.successCriteria.trim() : '',
        needs,
        timeboxMinutes,
        model: validatedModel
          ? { ...cleanModelRef(validatedModel), source: 'user' }
          : null,
        execution,
      }, {
        createdBy: 'user',
        // Same marker the lead path records: an operator may also branch from a
        // node that already advanced, so review/reports must be able to label it.
        branchFromHistoricalState: nodes.some((node) => {
          const parents = Array.isArray(node.parentIds) && node.parentIds.length > 0
            ? node.parentIds
            : (node.parentId ? [node.parentId] : []);
          return node.id !== parent.id && parents.includes(parent.id)
            && node.status !== 'proposed' && !isNonBlockingSuccessor(node);
        }),
      });
      return { node, revision: requireProject(projectId).revision };
    });
  }

  async function approveProposal(projectId, nodeId) {
    return store.withProjectLock(projectId, async () => {
      const project = requireProject(projectId);
      const node = store.getNode(projectId, nodeId);
      if (!node) throw new LabError('node_not_found', `unknown node: ${nodeId}`, 404);
      if (node.status !== 'proposed') {
        throw new LabError('node_not_proposed', `node ${nodeId} is ${node.status}, expected proposed`, 409);
      }
      const parent = store.getNode(projectId, node.parentId);
      if (!parent) throw new LabError('parent_not_found', `unknown parent: ${node.parentId}`, 409);
      if (parent.status !== 'completed') {
        throw new LabError('parent_not_ready', `parent ${parent.id} is ${parent.status}; try again later`, 409);
      }
      const commit = await git.commitWorktree(project, parent, `dshex(${parent.id}): ${parent.title} (approve)`);
      parent.git.headCommit = commit.head;
      await sealParent(project, parent, commit.head);
      node.git.baseCommit = commit.head;
      node.status = 'planned';
      node.approvedAt = Date.now();
      delete node.proposal;
      const result = await commitMutations(projectId, [{
        op: 'node.put',
        node,
        eventType: 'node/approved',
        eventData: { parentId: parent.id, headCommit: commit.head },
      }], { causeId: `approve:${nodeId}` });
      return { node: store.getNode(projectId, nodeId), revision: result.revision };
    });
  }

  async function rejectProposal(projectId, nodeId) {
    return store.withProjectLock(projectId, async () => {
      const project = requireProject(projectId);
      const node = store.getNode(projectId, nodeId);
      if (!node) throw new LabError('node_not_found', `unknown node: ${nodeId}`, 404);
      if (node.status !== 'proposed') {
        throw new LabError('node_not_proposed', `node ${nodeId} is ${node.status}, expected proposed`, 409);
      }
      const counters = { ...project.counters, nodes: Math.max(0, (project.counters.nodes ?? 1) - 1) };
      const mutations = [{
        op: 'node.delete',
        nodeId,
        counters,
        eventType: 'node/rejected',
        eventData: { parentId: node.parentId },
      }];
      const parent = store.getNode(projectId, node.parentId);
      const hasOtherChild = parent && store.listNodes(projectId).some((candidate) => {
        if (candidate.id === nodeId) return false;
        const pIds = Array.isArray(candidate.parentIds) && candidate.parentIds.length > 0
          ? candidate.parentIds
          : (candidate.parentId ? [candidate.parentId] : []);
        return pIds.includes(parent.id);
      });
      if (parent && !hasOtherChild) {
        const reopened = structuredClone(parent);
        delete reopened.review;
        mutations.push({ op: 'node.put', node: reopened, eventType: 'node/reopened', eventData: { reason: 'proposal rejected' } });
      }
      const result = await commitMutations(projectId, mutations, { causeId: `reject:${nodeId}` });
      return { nodeId, revision: result.revision };
    });
  }

  /** Create a multi-parent merge node and freeze/seal every parent commit. */
  /**
   * 08's field data: joins were 38% of all nodes with a 1.8% completion rate, and every
   * one of them burned its whole timebox. Inheriting the parents' budget made that worse
   * on a 60-minute arm, so a merge gets a SHORT budget of its own
   * (scheduling.mergeTimeboxMinutes, default 10) -- a join is a git operation with a model
   * turn on top, not a second experiment. If a real conflict needs longer, raise the key.
   */
  function mergeTimeboxMinutes(project, parents) {
    const bounds = nodeTimeboxBounds(project);
    const inherited = (parents ?? [])
      .map((parent) => Math.round(Number(parent?.timeboxMs ?? 0) / 60000)
        || Number(parent?.timeboxMinutes ?? 0))
      .filter((value) => Number.isInteger(value) && value > 0);
    const inheritedMinutes = inherited.length > 0 ? Math.max(...inherited) : bounds.default;
    const raw = Number(project?.config?.scheduling?.mergeTimeboxMinutes ?? 10);
    const budget = Number.isFinite(raw) && raw > 0 ? raw : 10;
    return Math.min(bounds.max, Math.max(bounds.min,
      Math.min(budget, Math.max(bounds.default, inheritedMinutes))));
  }

  async function createMergeNode(projectId, input) {
    if (requireProject(projectId).config?.mergePolicy?.allowed === false) {
      throw new LabError('merge_disabled',
        'this project forbids multi-parent merges (config.mergePolicy.allowed=false); use a single-parent successor and synthesise the result in the report instead',
        409);
    }
    let validatedModel = null;
    if (input?.model !== undefined) {
      const candidate = cleanModelRef(input.model);
      if (!candidate) throw new LabError('bad_request', 'model must be {profileId} or {provider, model, reasoningEffort?}', 400);
      validatedModel = await validateModelSelection(ctx, requireProject(projectId), candidate);
    }
    return store.withProjectLock(projectId, async () => {
      const project = requireProject(projectId);
      const ids = Array.isArray(input?.parentIds)
        ? [...new Set(input.parentIds.filter((id) => typeof id === 'string'))]
        : [];
      if (ids.length < 2 || ids.length > 4) {
        throw new LabError('bad_request', 'parentIds must contain 2..4 unique node ids', 400);
      }
      const nodes = store.listNodes(projectId);
      const parents = ids.map((id) => nodes.find((node) => node.id === id));
      if (parents.some((parent) => !parent)) {
        throw new LabError('node_not_found', 'one or more merge parents do not exist', 404);
      }
      if (parents.some((parent) => sandboxProfileOf(parent) !== null || parent.sandbox?.backend === 'opensandbox')) {
        throw new LabError('not_supported', 'sandbox merge is not supported in this integration phase', 400);
      }
      const parentExec = parents[0]?.execution;
      const mergeInherit = parentExec
        ? (parentExec.driver === 'dsh' ? parentExec : { profile: 'dsh', driver: 'dsh' })
        : undefined;
      const execution = resolveExecutionProfile(project, {
        executionProfile: input?.executionProfile,
        taskType: input?.taskType,
        inheritExecution: mergeInherit,
      });
      if (execution.driver !== 'dsh') {
        throw new LabError('bad_request', 'merge nodes require the dsh execution profile', 400);
      }
      if (execution.sandboxProfile !== undefined) {
        throw new LabError('not_supported', 'sandbox merge is not supported in this integration phase', 400);
      }
      if (parents.some((parent) => parent.status !== 'completed')) {
        throw new LabError('merge_parent_not_ready', 'all merge parents must be completed', 409);
      }
      if (parents.some((parent) => !parent.git?.headCommit)) {
        throw new LabError('merge_parent_not_ready', 'all merge parents must have a commit', 409);
      }
      // Duplicate join guard (wave9 report): two merge nodes with the SAME
      // parent set were both created and both committed — the same merge done
      // twice, each holding a worker slot. An identical live merge (any
      // non-terminal status, or a completed one with the same parents) makes
      // the new one duplicate work by definition.
      const parentSet = [...ids].sort().join('+');
      const sameParentMerges = nodes.filter((node) => node.kind === 'merge' && node.status !== 'cancelled' && node.status !== 'failed'
        && Array.isArray(node.parentIds) && [...node.parentIds].sort().join('+') === parentSet);
      for (const candidate of sameParentMerges) {
        // Any live merge (non-completed) or any completed merge whose recorded
        // parent heads match the current parents blocks creating a duplicate.
        if (candidate.status !== 'completed') {
          throw new LabError('merge_duplicate',
            `a merge with the same parents already exists: ${candidate.id} (status=${candidate.status}); cancel it first if a re-merge is intended, or let a parent advance before re-merging`,
            409);
        }
        const prepared = Array.isArray(candidate.merge?.prepared) ? candidate.merge.prepared : [];
        const dupPrimaryId = candidate.merge?.primaryParentId ?? candidate.parentId ?? candidate.parentIds?.[0] ?? null;
        const recordedHeadFor = (parentId) => {
          const row = prepared.find((entry) => (entry?.parentId ?? entry?.nodeId) === parentId);
          if (row?.headCommit) return row.headCommit;
          if (parentId === dupPrimaryId && candidate.git?.baseCommit) return candidate.git.baseCommit;
          return null;
        };
        const hasRecordedHeads = parents.some((parent) => Boolean(recordedHeadFor(parent.id)));
        const parentsMoved = hasRecordedHeads && parents.some((parent) => {
          const recorded = recordedHeadFor(parent.id);
          return Boolean(recorded && parent.git?.headCommit && recorded !== parent.git.headCommit);
        });
        if (!parentsMoved) {
          throw new LabError('merge_duplicate',
            `a merge with the same parents already exists: ${candidate.id} (status=${candidate.status}); cancel it first if a re-merge is intended, or let a parent advance before re-merging`,
            409);
        }
      }
      if (nodes.length >= (project.config.maxNodes ?? 1024)) {
        throw new LabError('max_nodes', 'maxNodes reached for this project', 409);
      }
      const rawTitle = typeof input?.title === 'string' && input.title.trim()
        ? input.title
        // 08 asked for a parent-set fingerprint in the title: two joins of the same
        // parents are then obvious at a glance in the DAG instead of looking like
        // legitimate parallel work.
        : `Merge: ${parents.map((parent) => parent.title).join(' ⊕ ')} [${createHash('sha256')
          .update(parents.map((parent) => parent.id).sort().join('|'))
          .digest('hex').slice(0, 6)}]`;
      const title = clampNodeTitle(rawTitle);
      if (isBlank(title)) throw new LabError('bad_request', 'title is required', 400);
      const bounds = nodeTimeboxBounds(project);
      // wave23 (j20r1n18): a merge inherits the project default timebox, so a
      // 20-minute project produced 20-minute merges of 60-minute branches and
      // every one of them timed out (kind='merge' is also exempt from
      // maybeAutoRetry, so the branch stayed unmerged forever). Give the merge
      // at least as much room as its longest parent, capped by the schema.
      const timeboxMinutes = input?.timeboxMinutes === undefined || input?.timeboxMinutes === null
        ? mergeTimeboxMinutes(project, parents)
        : input.timeboxMinutes;
      if (!Number.isInteger(timeboxMinutes) || timeboxMinutes < bounds.min || timeboxMinutes > bounds.max) {
        throw new LabError('bad_request', `timeboxMinutes must be ${bounds.min}..${bounds.max} (got ${formatReceivedValue(timeboxMinutes)})`, 400);
      }
      const { needs, error: needsError, code: needsCode } = normalizeNeeds(input?.needs, project);
      if (needsError) throw new LabError(needsCode ?? 'bad_request', needsError, 400);
      validateExecutionDemand(project.config, { kind: 'merge', execution, needs, timeboxMs: timeboxMinutes * 60000 });
      // Freeze each parent at its committed HEAD first (clone before mutating).
      const frozenParents = [];
      for (const rawParent of parents) {
        const parent = structuredClone(rawParent);
        const commit = await git.commitWorktree(project, parent, `dshex(${parent.id}): ${parent.title} (merge freeze)`);
        parent.git = { ...(parent.git ?? {}), headCommit: commit.head };
        await commitMutations(projectId, [{
          op: 'node.put',
          node: parent,
          eventType: 'node/frozen',
          eventData: { headCommit: commit.head, reason: 'merge freeze' },
        }], { causeId: `freeze:${parent.id}` });
        frozenParents.push(store.getNode(projectId, parent.id) ?? parent);
      }
      // Re-read the project after parent freeze commits so `counters.eventSeq`
      // is not rewound by stale pre-freeze counters.
      const latestProject = requireProject(projectId);
      const primary = frozenParents[0];
      const nodeId = `n-${String(latestProject.counters.nextNodeSeq).padStart(4, '0')}`;
      // joinMode='synthesize' (wave31/32): a merge is bookkeeping, not a worker
      // session. Multi-parent joins were being handed to a fresh DSH run with a
      // 20-minute wall clock while six siblings competed for the same slot, so
      // they timed out far more often than they merged (08: 1.7% completion over
      // 225 joins). In this mode the Host writes the merged record itself and
      // leaves real conflicts to the planner as ordinary nodes.
      if (latestProject.config?.scheduling?.joinMode === 'synthesize') {
        const now = Date.now();
        // The worker path builds its prompt inside the attempt; the synthesize
        // path has no attempt, so derive one here (operator input or a default
        // that names the parents). Without this the branch crashed with
        // "prompt is not defined" (w38 live verification, first HTTP call).
        const prompt = typeof input?.prompt === 'string' && input.prompt.trim()
          ? input.prompt.trim().slice(0, 4000)
          : `Join ${ids.join(' + ')}: Host-synthesized merge of completed parent branches (${frozenParents.map((p) => p.id).join(', ')}). No worker session runs; conflicts are left to the planner.`;
        const node = buildSynthesizedMerge({
          projectId,
          nodeId,
          title,
          prompt,
          successCriteria: typeof input?.successCriteria === 'string' ? input.successCriteria.trim() : '',
          parents: frozenParents,
          ids,
          taskType: execution.taskType,
          timeboxMinutes,
          worktreeRoot: latestProject.repo.worktreeRoot,
          now,
        });
        const counters = {
          ...latestProject.counters,
          nextNodeSeq: (latestProject.counters.nextNodeSeq ?? 2) + 1,
          nodes: (latestProject.counters.nodes ?? 0) + 1,
        };
        const result = await commitMutations(projectId, [{
          op: 'node.create',
          node,
          counters,
          eventType: 'node/synthesized',
          eventData: { title: node.title, parentId: primary.id, parentIds: ids, kind: 'merge', state: 'synthesized' },
        }], { causeId: `merge:${nodeId}` });
        for (const parent of frozenParents) {
          await sealParent(requireProject(projectId), parent, parent.git.headCommit);
        }
        return { node: store.getNode(projectId, nodeId), revision: requireProject(projectId).revision, synthesized: true };
      }
      const prompt = typeof input?.prompt === 'string' && input.prompt.trim().length >= 10
        ? input.prompt.trim().slice(0, 4000)
        : [
            `Merge the evidence of these parent experiments into one node: ${ids.join(', ')}.`,
            'Resolve any conflicts, keep the strongest evidence from each branch, and produce a short',
            'merged report plus any reusable notes or artifacts. Do not modify unrelated code.',
          ].join('\n');
      const now = Date.now();
      const node = {
        id: nodeId,
        projectId,
        title,
        prompt,
        promptHash: promptHash(prompt),
        successCriteria: typeof input?.successCriteria === 'string' ? input.successCriteria.trim() : '',
        status: 'planned',
        kind: 'merge',
        parentId: primary.id,
        parentIds: ids,
        createdBy: 'user',
        createdByRunId: null,
        ...(validatedModel ? { model: { ...cleanModelRef(validatedModel), source: 'user' } } : {}),
        execution: executionSnapshot(execution),
        taskType: execution.taskType,
        needs,
        timeboxMs: timeboxMinutes * 60_000,
        anchorSessionId: newSessionId(),
        sessionId: newSessionId(),
        deadlineAt: null,
        merge: {
          primaryParentId: primary.id,
          parentIds: ids,
          state: 'pending',
          conflictFiles: [],
        },
        git: {
          branch: `dshex/${projectId}/${nodeId}`,
          worktreePath: path.join(latestProject.repo.worktreeRoot, nodeId),
          baseCommit: primary.git.headCommit,
          headCommit: null,
        },
        timestamps: { createdAt: now, lastActivityAt: null },
      };
      const counters = {
        ...latestProject.counters,
        nextNodeSeq: (latestProject.counters.nextNodeSeq ?? 2) + 1,
        nodes: (latestProject.counters.nodes ?? 0) + 1,
      };
      const result = await commitMutations(projectId, [{
        op: 'node.create',
        node,
        counters,
        eventType: 'node/created',
        eventData: { title: node.title, parentId: primary.id, parentIds: ids, kind: 'merge', timeboxMinutes },
      }], { causeId: `merge:${nodeId}` });
      for (const parent of frozenParents) {
        await sealParent(requireProject(projectId), parent, parent.git.headCommit);
      }
      return { node: store.getNode(projectId, nodeId), revision: requireProject(projectId).revision };
    });
  }

  return { createSuccessor, approveProposal, rejectProposal, mergeTimeboxMinutes, createMergeNode };
}
