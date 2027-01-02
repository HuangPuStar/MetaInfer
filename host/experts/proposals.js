import { reportFault } from '../observability/faults.js';
import path from 'node:path';
import { LabError } from '../git-engine.js';
import { cleanModelRef, validateModelSelection } from '../models.js';
import { executionSnapshot, resolveExecutionProfile, validateExecutionDemand } from '../execution.js';
import { startOutcomeOf } from '../dispatch/types.js';
import { newSessionId } from '../store.js';
import { promptHash } from '../snapshot.js';
import { clampNodeTitle, isBlank } from '../titles.js';
import { basisFor, createIntent, intentId, intentMutation } from '../kernel/intent.js';
import { baselineFor, normalizeExpected } from '../kernel/prediction.js';
import { HIGH_REVIEW_WINDOW_MS, branchIdOf, childVoteWeight, escalationQuota } from './hierarchy.js';
import { filterEscalationCodes, isAutonomousOptimizeProject } from './triggers.js';
import { MAX_CONSUMPTIONS, candidateStructureKey, replacementChainForNode } from './candidates.js';
import { findSemanticDuplicate } from './dedup.js';
import { recoveryNodeCreator } from './recovery-node.js';
import { isDeferredNode, isNonBlockingSuccessor, isRunnableNode } from '../kernel/runnable.js';
import { normalizeResourceNeeds, resolveNodeGpuDemand, supportsOnDemandGpu } from '../resource-needs.js';
import { nodeTimeboxBounds, formatReceivedValue, RESOURCE_OMIT_ADVICE, resourceAvailabilityLabel, childVoteQuotaText, boundedText, STRUCTURAL_REJECTION_CODES, cycleId, unreachableNodeReferences, isPlaceholderProposal } from './planning.js';

export { isPlaceholderProposal };

export function createProposals({
  reviewClaims, requireProject, commitMutations, persistEvent, ctx, store, git, runtime, kernel,
  }) {


  function hasReusableParentCommit(parent) {
    const head = parent?.git?.headCommit;
    if (typeof head !== 'string' || !head.trim()) return false;
    const synthesized = parent?.merge?.state === 'synthesized' || parent?.git?.synthesized === true;
    const noWorktree = !parent?.git?.worktreePath;
    const alreadySealed = Boolean(parent?.timestamps?.sealedAt);
    return synthesized || noWorktree || alreadySealed;
  }

  function escalationKeyMatches(prior, { leadId = 'lab-lead', branchId, epoch, codes, fingerprint }) {
    if (!prior || typeof prior !== 'object') return false;
    if (fingerprint && prior.fingerprint === fingerprint) return true;
    const priorCodes = [...(prior.codes ?? [])].sort().join(',');
    const nextCodes = [...(codes ?? [])].sort().join(',');
    return (prior.leadId ?? 'lab-lead') === leadId
      && prior.branchId === branchId
      && prior.epoch === epoch
      && priorCodes === nextCodes;
  }

  function normalizeNeeds(raw, project) {
    return normalizeResourceNeeds(raw, project);
  }

  function checkProposal(project, proposal, nodes, candidate = null) {
    const parentId = typeof proposal?.parentId === 'string' ? proposal.parentId : '';
    if (!parentId) return { ok: false, reason: 'parentId is required' };
    const parent = nodes.find((node) => node.id === parentId);
    if (!parent || parent.status !== 'completed') return { ok: false, reason: `parent ${parentId} is not completed` };
    if (parent.kind === 'gpu_job') return { ok: false, code: 'invalid_parent', reason: `parent ${parentId} is a GPU job child node and cannot be branched` };
    if (!parent.git?.headCommit) return { ok: false, reason: `parent ${parentId} has no commit` };
    {
      const parentIds = Array.isArray(proposal?.parentIds) && proposal.parentIds.length > 0 ? proposal.parentIds : [parentId];
      const unreachable = unreachableNodeReferences(proposal, nodes, parentIds);
      // Bug #47 (08 report, wave34 live): rejecting the whole proposal for a
      // prose reference starved the auto driver — the lead cited a completed
      // sibling in prose, every proposal bounced, and the arm parked in
      // noProgress. The structured wiring (parentId/parentIds) is still hard
      // validation; a prose mention is now a recorded warning on the node so
      // reviewers can see the citation the wiring does not guarantee.
      const unfinishedUnreachable = unreachable
        .map((id) => nodes.find((node) => node.id === id))
        .filter((node) => node && !['completed', 'failed', 'cancelled'].includes(node.status))
        .map((node) => `${node.id} [${node.status}]`);
      var referenceWarning = unreachable.length > 0
        ? `prompt references ${unreachable.join(', ')}${unfinishedUnreachable.length > 0 ? ` (unfinished: ${unfinishedUnreachable.join(', ')})` : ''} but no proposed parent chain reaches it (parentId=${parentId}); treat the citation as context, not a data dependency`
        : null;
    }
    const parentsOf = (node) => (Array.isArray(node.parentIds) && node.parentIds.length > 0 ? node.parentIds : (node.parentId ? [node.parentId] : []));
    const sourceNodeId = typeof candidate?.sourceNodeId === 'string' ? candidate.sourceNodeId : '';
    const source = sourceNodeId ? nodes.find((node) => node.id === sourceNodeId) ?? null : null;
    const sourceFailed = Boolean(source && (source.status === 'failed' || source.status === 'cancelled'));
    // Round 34: a failed child blocks ordinary succession, but it must not
    // block its own retry/replacement. The replacement is a sibling under the
    // failed node's completed parent, with the same scope and needs unless the
    // lead overrides them.
    const replacingFailedSource = Boolean(sourceFailed && parentsOf(source).includes(parentId));
    const children = nodes.filter((node) => node.id !== parentId && node.kind !== 'gpu_job' && parentsOf(node).includes(parentId));
    // A deferred child means "not this time", and a cancelled child is gone.
    const blockingChildren = children.filter((node) => node.status !== 'proposed' && !isNonBlockingSuccessor(node));
    // The graph is a DAG, not a tree restricted to its frontier.
    //
    // A completed node may receive a NEW child even when it already has live
    // ones. The only invariant in that area is commit immutability — a parent's
    // code state must not change after it has branched — and that is enforced by
    // `baseCommit = parent.git.headCommit` in createChild(), NOT by a child
    // count. Siblings are the supported way to re-open a branch from a
    // historical state (a review finds that an ancestor, now a grandparent,
    // never ran one of its experiments).
    //
    // Duplicate *work* is still rejected: the prompt-hash check below refuses
    // the same hypothesis from the same parent. That is the real guard; a child
    // count was never a proxy for it, and using one turned every non-leaf parent
    // into a permanently closed branch.
    //
    // True when the parent already advanced: this child hangs off a historical
    // state instead of continuing the frontier. Recorded on the node so review,
    // the dashboard and the reports can label the branch.
    const branchFromHistoricalState = blockingChildren.length > 0;
    let replacementTarget = null;
    if (replacingFailedSource) {
      // Round 36: a failed replacement is not a live successor. Walk the
      // replacesNodeId chain so A(failed) -> B(failed) can produce C, and C's
      // replacesNodeId points at B. Cap the chain at three attempts so a scope
      // cannot be retried forever; a fourth proposal gets a named rejection.
      const chain = replacementChainForNode(nodes, source.id);
      const chainLabel = chain.map((node) => node.id).join(' -> ');
      const liveReplacement = chain.find((node) => node.id !== source.id && node.status !== 'failed' && node.status !== 'cancelled' && !isNonBlockingSuccessor(node));
      if (liveReplacement) {
        return {
          ok: false,
          code: 'replacement_chain_exhausted',
          reason: `replacement chain for ${chain[0]?.id ?? source.id} already reached live node ${liveReplacement.id} (${chainLabel}); no further attempt`,
        };
      }
      if (chain.length >= 3) {
        return {
          ok: false,
          code: 'replacement_chain_exhausted',
          reason: `replacement chain for ${chain[0]?.id ?? source.id} exhausted after 3 attempts (${chainLabel}); no further attempt`,
        };
      }
      const terminal = chain.at(-1) ?? source;
      replacementTarget = terminal.id;
    }
    // A title is a label, not an instruction: clamp it instead of rejecting the
    // whole proposal (rejections here used to starve the auto driver silently).
    const title = clampNodeTitle(proposal?.title || (source?.title ? `Retry ${source.title}` : ''));
    const prompt = typeof proposal?.prompt === 'string' && proposal.prompt.trim()
      ? proposal.prompt.trim()
      : (typeof source?.prompt === 'string' ? source.prompt.trim() : '');
    if (isBlank(title)) return { ok: false, reason: 'title is required' };
    if (isPlaceholderProposal(title, prompt, proposal?.rationale)) {
      return {
        ok: false,
        code: 'declined_placeholder',
        reason: 'proposal is a declined/dummy placeholder; omit unused slots from proposals (return only real proposals or [] instead of padding with placeholder items) and record declined candidates in candidateDecisions',
      };
    }
    if (prompt.length < 10 || prompt.length > 8000) return { ok: false, reason: 'prompt must be 10..8000 characters' };
    const inheritedNeedsFromSource = proposal?.needs === undefined || proposal?.needs === null;
    const rawNeeds = inheritedNeedsFromSource ? source?.needs : proposal.needs;
    const inheritedRequestedGpu = inheritedNeedsFromSource ? Number(source?.requestedGpu ?? 0) : 0;
    const inheritedCpuOnly = proposal?.cpuOnly !== undefined
      ? proposal.cpuOnly
      : (inheritedNeedsFromSource ? source?.cpuOnly : undefined);
    const { needs, code: needsCode, error } = normalizeNeeds(rawNeeds, project);
    if (error) return { ok: false, code: needsCode, reason: error };
    if (inheritedCpuOnly === true && (Number(needs?.gpu ?? 0) > 0 || inheritedRequestedGpu > 0)) {
      return { ok: false, code: 'invalid_needs', reason: 'cpuOnly proposals cannot request positive GPU resources' };
    }
    const bounds = nodeTimeboxBounds(project);
    const sourceTimeboxMinutes = source?.timeboxMs ? Math.ceil(source.timeboxMs / 60_000) : null;
    const requestedTimebox = proposal?.timeboxMinutes;
    const timeboxMinutes = requestedTimebox === undefined || requestedTimebox === null
      ? (sourceTimeboxMinutes ?? bounds.default)
      : requestedTimebox;
    if (!Number.isInteger(timeboxMinutes) || timeboxMinutes < bounds.min || timeboxMinutes > bounds.max) {
      return {
        ok: false,
        code: 'invalid_timebox',
        reason: `timeboxMinutes must be ${bounds.min}..${bounds.max} (got ${formatReceivedValue(timeboxMinutes)})`,
      };
    }
    const hash = promptHash(prompt);
    if (!replacingFailedSource && nodes.some((node) => node.parentId === parentId
      && !isNonBlockingSuccessor(node)
      && promptHash(node.prompt) === hash)) {
      return { ok: false, code: 'duplicate_proposal', reason: 'duplicate proposal (same parent and prompt hash)' };
    }
    const semDup = findSemanticDuplicate(
      { title, prompt, targetComponent: proposal?.targetComponent, hypothesisKey: proposal?.hypothesisKey },
      nodes,
      { parentId, replacingFailedSource, replacementTarget },
    );
    if (semDup.duplicate) {
      return { ok: false, code: semDup.code, reason: semDup.reason, conflictNodeId: semDup.conflictNodeId };
    }
    const activeNodeCount = nodes.filter((node) => !node.archivedAt && node.kind !== 'gpu_job' && !isDeferredNode(node)).length;
    if (activeNodeCount >= (project.config.maxNodes ?? 1024)) return { ok: false, reason: 'maxNodes reached' };
    let execution;
    let demand;
    try {
      execution = resolveExecutionProfile(project, {
        executionProfile: proposal?.executionProfile ?? source?.execution?.profile,
        taskType: proposal?.taskType ?? source?.taskType,
        inheritExecution: source?.execution ?? parent.execution,
        // A wrong profile name in a suggestion is not a reason to throw the
        // experiment away; it falls back to the project default and the cycle
        // records the correction.
        fallbackToDefault: true,
      });
      demand = resolveNodeGpuDemand(project, {
        needs,
        requestedGpu: inheritedRequestedGpu,
        cpuOnly: inheritedCpuOnly,
        execution,
        kind: 'experiment',
      });
      validateExecutionDemand(project.config, {
        execution,
        needs: demand.needs,
        requestedGpu: demand.requestedGpu,
        cpuOnly: demand.cpuOnly,
        timeboxMs: timeboxMinutes * 60000,
      });
    } catch (error) {
      return {
        ok: false,
        ...(error instanceof LabError && error.code ? { code: error.code } : {}),
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    return {
      ok: true,
      parent,
      replacesNodeId: replacingFailedSource ? replacementTarget : null,
      branchFromHistoricalState,
      referenceWarning: referenceWarning ?? null,
      executionNote: execution.profileFallback
        ? { requestedProfile: execution.requestedProfile, usedProfile: execution.profile }
        : null,
      spec: {
        title,
        prompt,
        successCriteria: typeof proposal.successCriteria === 'string' ? proposal.successCriteria.trim() : '',
        needs: demand.needs,
        ...(demand.requestedGpu > 0 ? { requestedGpu: demand.requestedGpu } : {}),
        timeboxMinutes,
        ...(demand.cpuOnly ? { cpuOnly: true } : {}),
        model: null,
        execution,
        ...(replacingFailedSource ? { replacesNodeId: replacementTarget } : {}),
      },
    };
  }

  /** Commit the parent's frozen version and tag it once. */
  async function sealParent(project, parent, head, { prepareOnly = false } = {}) {
    if (parent.timestamps?.sealedAt) return;
    // Branch names and tags share the same dshex/... namespace; suffix the tag so
    // `git merge <branch>` never sees an ambiguous refname.
    const tag = `dshex-sealed/${project.id}/${parent.id}`;
    try {
      await git.tagCommit(project.repo.path, tag, head);
    } catch (fault) {
      reportFault('experts/proposals.sealParent:226', fault);
      // Tag failure is recorded by later reconciliation; the node is still sealed.
    }
    const sealed = structuredClone(parent);
    sealed.timestamps = { ...(sealed.timestamps ?? {}), sealedAt: Date.now() };
    const mutation = {
      op: 'node.put',
      node: sealed,
      eventType: 'node/sealed',
      eventData: { tag, headCommit: head },
    };
    if (prepareOnly) return mutation;
    await commitMutations(project.id, [mutation], { causeId: `seal:${sealed.id}` });
  }

  /**
   * Round 33: consume a branch-report candidate in the same Host commit that
   * creates its node. Recording the nodeId is the cause/lineage link; no text
   * comparison is involved.
   */
  function candidateConsumptionMutation(project, meta, nodeId) {
    if (!meta?.candidateId) return null;
    const record = {
      candidateId: meta.candidateId,
      branchId: meta.candidate?.branchId ?? null,
      sourceNodeId: meta.candidate?.sourceNodeId ?? null,
      kind: meta.candidate?.kind ?? null,
      nodeId,
      runId: meta.runId ?? null,
      consumedAt: Date.now(),
    };
    return {
      op: 'project.update',
      set: { candidateConsumptions: [...(project.candidateConsumptions ?? []), record].slice(-MAX_CONSUMPTIONS) },
      eventType: 'review/candidate_consumed',
      eventData: record,
    };
  }

  /** Create a `proposed` node (confirm mode): no worktree, parent stays unfrozen. */
  async function createProposed(project, parent, spec, meta) {
    const resolvedExecution = spec.execution ?? resolveExecutionProfile(project, { inheritExecution: parent.execution });
    const demand = resolveNodeGpuDemand(project, {
      needs: spec.needs ?? {},
      requestedGpu: spec.requestedGpu ?? 0,
      cpuOnly: spec.cpuOnly,
      execution: resolvedExecution,
      kind: 'experiment',
    });
    const pending = store.listNodes(project.id).filter((node) => node.status === 'proposed');
    const limit = project.config.advisor?.maxPendingProposals ?? 20;
    if (pending.length >= limit) {
      throw new LabError('max_pending_proposals', `maxPendingProposals=${limit} reached`, 409);
    }
    const now = Date.now();
    const nodeId = `n-${String(project.counters.nextNodeSeq).padStart(4, '0')}`;
    const node = {
      id: nodeId,
      projectId: project.id,
      title: spec.title,
      prompt: spec.prompt,
      promptHash: promptHash(spec.prompt),
      successCriteria: spec.successCriteria ?? '',
      status: 'proposed',
      parentId: parent.id,
      createdBy: meta.createdBy,
      createdByRunId: meta.runId ?? null,
      ...(meta.candidateId ? { candidateId: meta.candidateId } : {}),
      ...(meta.referenceWarning ? { proposalWarnings: [meta.referenceWarning] } : {}),
      ...(meta.branchFromHistoricalState ? { branchFromHistoricalState: true } : {}),
      ...(spec.replacesNodeId ? { replacesNodeId: spec.replacesNodeId } : {}),
      ...(meta.reviewLevel ? { reviewLevel: meta.reviewLevel, ratifiedBy: null } : {}),
      ...(meta.pendingHighReview ? { pendingHighReview: meta.pendingHighReview, highReview: { status: 'pending', openedAt: meta.pendingHighReview.openedAt } } : {}),
      ...(meta.expected ? { expected: meta.expected, expectedBaseline: meta.expectedBaseline ?? null } : {}),
      ...(spec.model ? { model: spec.model } : {}),
      execution: executionSnapshot(resolvedExecution),
      taskType: spec.execution?.taskType ?? '',
      needs: demand.needs,
      ...(demand.cpuOnly ? { cpuOnly: true } : {}),
      ...(demand.requestedGpu > 0 ? { requestedGpu: demand.requestedGpu } : {}),
      timeboxMs: spec.timeboxMinutes * 60_000,
      anchorSessionId: newSessionId(),
      sessionId: newSessionId(),
      deadlineAt: null,
      proposal: {
        runId: meta.runId ?? null,
        rationale: meta.rationale ?? null,
        expectedInfoGain: meta.expectedInfoGain ?? null,
        ...(meta.expected ? { expected: meta.expected, expectedBaseline: meta.expectedBaseline ?? null } : {}),
        createdAt: now,
      },
      git: {
        branch: `dshex/${project.id}/${nodeId}`,
        worktreePath: path.join(project.repo.worktreeRoot, nodeId),
        baseCommit: parent.git?.headCommit ?? null,
        headCommit: null,
      },
      timestamps: { createdAt: now, lastActivityAt: null },
    };
    const counters = {
      ...project.counters,
      nextNodeSeq: (project.counters.nextNodeSeq ?? 2) + 1,
      nodes: (project.counters.nodes ?? 0) + 1,
    };
    const proposalIntent = createIntent({
      id: intentId('proposal', project.revision + 1, meta.createdBy ?? 'advisor'),
      kind: 'proposal',
      actor: { kind: 'expert', id: meta.createdBy ?? 'advisor' },
      claim: {
        action: 'propose_node',
        parentId: parent.id,
        title: node.title,
        expectedInfoGain: meta.expectedInfoGain ?? null,
        ...(meta.expected ? { expected: meta.expected } : {}),
      },
      basis: basisFor(project.revision, store.listNodes(project.id).length),
      target: { nodeId, parentId: parent.id },
      rationale: meta.rationale ?? null,
    });
    const mutations = [{
      op: 'node.create',
      node,
      counters,
      eventType: 'node/proposed',
      eventData: { title: node.title, parentId: parent.id, createdBy: node.createdBy, timeboxMinutes: spec.timeboxMinutes },
    }, intentMutation(proposalIntent)];
    const consumption = candidateConsumptionMutation(project, meta, nodeId);
    if (consumption) mutations.push(consumption);
    const result = await commitMutations(project.id, mutations, { causeId: `intent:${proposalIntent.id}` });
    if (result.ok !== true) throw new LabError(result.code ?? 'commit_failed', result.message ?? 'proposal commit failed', 500);
    return store.getNode(project.id, nodeId);
  }

  /** Recovery may start a new root from a known commit when no successful ancestor exists. */
  async function createChild(project, parent, spec, meta) {
    // Advisor/lead materialization: a node with empty needs cannot launch any
    // real work, and auto mode starts it within seconds, so the operator never
    // gets a chance to fill it in. Require an explicit declaration up front.
    const pools = project.config?.resourcePools ?? {};
    const hasPools = Object.values(pools).some((amount) => Number(amount) > 0);
    const resolvedExecution = spec.execution ?? resolveExecutionProfile(project, { inheritExecution: parent?.execution });
    const allowOnDemand = supportsOnDemandGpu(project.config, resolvedExecution, 'experiment');
    const demand = resolveNodeGpuDemand(project, {
      needs: spec.needs ?? {},
      requestedGpu: spec.requestedGpu ?? 0,
      cpuOnly: spec.cpuOnly,
      execution: resolvedExecution,
      kind: 'experiment',
    });
    const effectiveNeeds = demand.needs;
    const effectiveRequestedGpu = demand.requestedGpu;
    const declared = Object.values(effectiveNeeds).some((amount) => Number(amount) > 0)
      || effectiveRequestedGpu > 0
      || allowOnDemand;
    if (hasPools && meta.createdBy !== 'user' && meta.createdBy !== 'seed' && !declared && !demand.cpuOnly) {
      throw new LabError('needs_required',
        'this project has resource pools: advisor-created nodes must declare needs (e.g. {"gpu":8}) or set cpuOnly:true for a node that needs no accelerator', 422);
    }
    parent = structuredClone(parent);
    const now = Date.now();
    // A recovery is pinned to a previously committed result. In particular, do
    // not stage an interrupted worker's files or create a branch from its HEAD.
    let head = meta.recovery?.baseCommit ?? parent?.git?.headCommit ?? null;
    if (!meta.recovery && !hasReusableParentCommit(parent)) {
      const commit = await git.commitWorktree(project, parent, `dshex(${parent.id}): ${parent.title} (seal)`);
      head = commit.head;
      parent.git = { ...(parent.git ?? {}), headCommit: head };
    }

    const nodeId = `n-${String(project.counters.nextNodeSeq).padStart(4, '0')}`;
    const node = {
      id: nodeId,
      projectId: project.id,
      title: spec.title,
      prompt: spec.prompt,
      promptHash: promptHash(spec.prompt),
      successCriteria: spec.successCriteria ?? '',
      status: 'planned',
      ...(meta.createdBy === 'user'
        ? { priority: { class: 'p0', by: 'human', reason: 'human request', at: now } }
        : (meta.reviewLevel ? { priority: { class: 'p2', by: meta.createdBy, reason: 'lead materialization', at: now } } : {})),
      ...(meta.escalationDenied ? { escalationDenied: meta.escalationDenied } : {}),
      parentId: parent?.id ?? null,
      ...(meta.recovery ? { kind: 'experiment', recovery: meta.recovery } : {}),
      createdBy: meta.createdBy,
      createdByRunId: meta.runId ?? null,
      ...(meta.candidateId ? { candidateId: meta.candidateId } : {}),
      ...(meta.referenceWarning ? { proposalWarnings: [meta.referenceWarning] } : {}),
      ...(meta.branchFromHistoricalState ? { branchFromHistoricalState: true } : {}),
      ...(spec.replacesNodeId ? { replacesNodeId: spec.replacesNodeId } : {}),
      ...(meta.reviewLevel ? { reviewLevel: meta.reviewLevel, ratifiedBy: null } : {}),
      ...(meta.pendingHighReview ? { pendingHighReview: meta.pendingHighReview, highReview: { status: 'pending', openedAt: meta.pendingHighReview.openedAt } } : {}),
      ...(meta.expected ? { expected: meta.expected, expectedBaseline: meta.expectedBaseline ?? null } : {}),
      ...(spec.model ? { model: spec.model } : {}),
      execution: executionSnapshot(resolvedExecution),
      taskType: spec.execution?.taskType ?? '',
      needs: effectiveNeeds,
      ...(demand.cpuOnly ? { cpuOnly: true } : {}),
      ...(effectiveRequestedGpu > 0 ? { requestedGpu: effectiveRequestedGpu } : {}),
      timeboxMs: spec.timeboxMinutes * 60_000,
      anchorSessionId: newSessionId(),
      sessionId: newSessionId(),
      deadlineAt: null,
      git: {
        branch: `dshex/${project.id}/${nodeId}`,
        worktreePath: path.join(project.repo.worktreeRoot, nodeId),
        baseCommit: head,
        headCommit: null,
      },
      timestamps: { createdAt: now, lastActivityAt: null },
    };
    const counters = {
      ...project.counters,
      nextNodeSeq: (project.counters.nextNodeSeq ?? 2) + 1,
      nodes: (project.counters.nodes ?? 0) + 1,
    };
    const hierarchy = meta.hierarchy === true;
    const vote = hierarchy
      ? childVoteWeight({ project, nodes: store.listNodes(project.id), parent, child: node, expertId: meta.createdBy, now })
      : null;
    if (vote && vote.weight === 0) {
      if (vote.reason === 'duplicate') {
        throw new LabError('duplicate_child', 'child creation vote rejected: duplicate', 409);
      }
      const detail = vote.quota ? ` (${childVoteQuotaText(vote.quota, now)})` : '';
      const error = new LabError('quota_exceeded', `child creation vote rejected: quota_exceeded${detail}`, 409);
      error.quota = vote.quota ?? null;
      throw error;
    }
    const mutations = [{
      op: 'node.create',
      node,
      counters,
      eventType: 'node/created',
      eventData: {
        title: node.title,
        parentId: node.parentId,
        ...(meta.recovery ? { recovery: meta.recovery } : {}),
        createdBy: node.createdBy,
        baseCommit: head,
        timeboxMinutes: spec.timeboxMinutes,
        ...(vote ? { voteWeight: vote.weight } : {}),
      },
    }];
    if (vote?.vote) {
      mutations.push({
        op: 'project.update',
        set: { childVotes: [...(project.childVotes ?? []), vote.vote] },
        eventType: 'review/vote_counted',
        eventData: { expertId: vote.vote.expertId, nodeId: vote.vote.nodeId, parentId: vote.vote.parentId, weight: 1 },
      });
    }
    if (meta.escalation) {
      // wave22 (j20r1n18): the escalation predicates are state predicates, not
      // events: while a branch keeps one low-confidence or conflicting node the
      // same (branch, codes, epoch) tuple is recomputed on every lead cycle and
      // was re-emitted with every created node. The chief's per-epoch review
      // budget then ran out on duplicates and later escalations were silently
      // dropped (node/high_review_unreviewed). Re-emitting the same tuple in one
      // epoch carries no new information, so skip it.
      const alreadyReported = (project.reviewEscalations ?? []).some((prior) => escalationKeyMatches(prior, {
        leadId: meta.escalation.leadId ?? 'lab-lead',
        branchId: meta.escalation.branchId,
        epoch: meta.escalation.epoch,
        codes: meta.escalation.codes,
        fingerprint: meta.escalation.fingerprint,
      }));
      if (!alreadyReported) {
        mutations.push({
          op: 'project.update',
          set: { reviewEscalations: [...(project.reviewEscalations ?? []), meta.escalation] },
          eventType: 'review/escalated',
          eventData: { leadId: meta.escalation.leadId, branchId: meta.escalation.branchId, codes: meta.escalation.codes, epoch: meta.escalation.epoch },
        });
      }
    }
    const consumption = candidateConsumptionMutation(project, meta, nodeId);
    if (consumption) mutations.push(consumption);
    if (meta.recovery) {
      const seal = parent && await sealParent(project, parent, head, { prepareOnly: true });
      if (seal) mutations.push(seal);
      meta.checkCurrent();
      await commitMutations(project.id, mutations, {
        causeId: `recovery:${meta.recovery.generation}:${meta.recovery.attempt}`,
        expectedProjectRevision: project.revision,
      });
    } else {
      await commitMutations(project.id, mutations, { causeId: `create:${nodeId}` });
      await sealParent(project, parent, head);
    }
    return store.getNode(project.id, nodeId);
  }

  /**
   * Round 33: bind a proposal to a pending branch-report candidate. The lead is
   * asked to echo candidateId. If it omits it, use node lineage (a candidate
   * whose source node is the parent or an ancestor), then the parent's branch.
   * No title/prompt text comparison is used.
   */
  function candidateForProposal(proposal, parent, nodes, pendingCandidates) {
    const explicit = typeof proposal?.candidateId === 'string' ? proposal.candidateId.trim() : '';
    if (explicit) {
      const candidate = pendingCandidates.find((row) => row.candidateId === explicit);
      if (candidate) return { candidate, explicit: true };
      // Legacy advisor passes register no candidates at all (only the
      // lead/high-review flow produces them). A model-invented id there must not
      // kill an otherwise valid proposal: fall through to the lineage/branch
      // matching below. When candidates DO exist, keep rejecting unknown ids so a
      // consumed candidate cannot be re-materialized.
      if (pendingCandidates.length > 0) return { candidate: null, explicit: true, unknown: explicit };
    }
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const parentIdsOf = (node) => (Array.isArray(node.parentIds) && node.parentIds.length > 0 ? node.parentIds : (node.parentId ? [node.parentId] : []));
    const parentNodeId = parent?.id ?? '';
    // A retry's source is the failed child, not an ancestor of the parent. Match
    // that direct failed child before falling back to lineage/branch so an
    // omitted candidateId cannot bind a retry to an unrelated branch candidate.
    const failedChildren = new Set(nodes
      .filter((node) => parentNodeId && parentIdsOf(node).includes(parentNodeId) && (node.status === 'failed' || node.status === 'cancelled'))
      .map((node) => node.id));
    const failedChildMatch = pendingCandidates.find((row) => row.sourceNodeId && failedChildren.has(row.sourceNodeId));
    if (failedChildMatch) return { candidate: failedChildMatch, explicit: false };
    const ancestry = new Set();
    const stack = [parent];
    while (stack.length > 0) {
      const cursor = stack.pop();
      if (!cursor?.id || ancestry.has(cursor.id)) continue;
      ancestry.add(cursor.id);
      const parentIds = Array.isArray(cursor.parentIds) && cursor.parentIds.length > 0
        ? cursor.parentIds
        : (cursor.parentId ? [cursor.parentId] : []);
      for (const parentId of parentIds) {
        const ancestor = byId.get(parentId);
        if (ancestor) stack.push(ancestor);
      }
    }
    const lineageMatch = pendingCandidates.find((row) => row.sourceNodeId && ancestry.has(row.sourceNodeId));
    if (lineageMatch) return { candidate: lineageMatch, explicit: false };
    const branchId = parent ? branchIdOf(parent.id, byId) : null;
    const branchMatch = pendingCandidates.find((row) => row.branchId === branchId);
    return { candidate: branchMatch ?? null, explicit: false };
  }

  /**
   * Round 36: remember a candidate the DAG structurally rejects. The block carries
   * a fingerprint of the relevant parent/source/replacement chain; it expires by
   * itself when that structure changes (for example when a live replacement
   * fails), so a changed scope can be proposed again.
   */
  async function persistCandidateBlock(projectId, candidate, code, reason, cycleId) {
    if (!candidate?.candidateId || !STRUCTURAL_REJECTION_CODES.has(code)) return;
    const project = requireProject(projectId);
    const nodes = store.listNodes(projectId);
    const structureKey = candidateStructureKey(candidate, nodes);
    const now = Date.now();
    const blocks = project.candidateBlocks && typeof project.candidateBlocks === 'object' ? { ...project.candidateBlocks } : {};
    blocks[candidate.candidateId] = {
      code,
      reason: boundedText(reason, 1000),
      structureKey,
      at: now,
      cycleId,
      branchId: candidate.branchId ?? null,
      sourceNodeId: candidate.sourceNodeId ?? null,
      kind: candidate.kind ?? null,
    };
    const trimmed = Object.fromEntries(Object.entries(blocks)
      .sort(([, a], [, b]) => Number(b?.at ?? 0) - Number(a?.at ?? 0))
      .slice(0, 1000));
    await commitMutations(projectId, [{
      op: 'project.update',
      set: { candidateBlocks: trimmed },
      eventType: 'review/candidate_blocked',
      eventData: { candidateId: candidate.candidateId, code, reason: blocks[candidate.candidateId].reason, structureKey },
    }], { causeId: `candidate-block:${candidate.candidateId}` });
  }

  async function applyAdvisorOutput(projectId, cycle, output, pendingCandidates = [], options = {}) {
    const applied = { createdNodeIds: [], rejected: [], consumedCandidateIds: [], createdCandidates: [], proposalResults: [] };
    if (!output || typeof output !== 'object') {
      applied.rejected.push({ reason: 'advisor run had no structured output' });
      return applied;
    }
    const proposals = Array.isArray(output.proposals) ? output.proposals : [];
    const expertId = options.expertId ?? options.createdBy ?? `advisor:${cycle.advisorRunId ?? cycle.id}`;
    const preProject = requireProject(projectId);
    const advisorModels = new Map();
    if (preProject.config.routing?.advisorMaySelectModels === true) {
      for (let index = 0; index < Math.min(proposals.length, 50); index += 1) {
        const raw = proposals[index]?.recommendedModel;
        if (!raw) continue;
        const candidate = cleanModelRef(raw);
        if (!candidate) {
          advisorModels.set(index, { error: 'recommendedModel must be {profileId} or {provider, model, reasoningEffort?}' });
          continue;
        }
        try {
          const validated = await validateModelSelection(ctx, preProject, candidate);
          advisorModels.set(index, {
            model: {
              ...cleanModelRef(validated),
              source: 'advisor',
              ...(typeof raw.rationale === 'string' && raw.rationale.trim() ? { reason: raw.rationale.trim().slice(0, 500) } : {}),
            },
          });
        } catch (error) {
          advisorModels.set(index, { error: error instanceof Error ? error.message : String(error) });
        }
      }
    }
    try {
    await store.withProjectLock(projectId, async () => {
      // Candidate parents are frozen for this pass: creating the first child seals
      // the parent, but later proposals from the same advisor answer may still
      // branch from that same (now frozen) parent commit.
      let project = requireProject(projectId);
      const max = Number.isInteger(options.maxProposals) && options.maxProposals > 0
        ? options.maxProposals
        : (project.config.advisor?.maxProposalsPerPass ?? 3);

      // Pre-filter declined/dummy placeholder entries BEFORE applying
      // `maxProposalsPerPass` quota AND BEFORE lineage candidate inference, so:
      //  1) a leading placeholder never burns `maxProposalsPerPass` needed by a
      //     valid sibling proposal, and
      //  2) a placeholder lacking an explicit `candidateId` NEVER inherits and
      //     permanently declines an unrelated pending candidate by lineage.
      const eligibleProposals = [];
      for (let proposalIndex = 0; proposalIndex < proposals.length; proposalIndex += 1) {
        const proposal = proposals[proposalIndex];
        const rawTitle = clampNodeTitle(proposal?.title ?? '');
        const rawPrompt = typeof proposal?.prompt === 'string' ? proposal.prompt.trim() : '';
        if (isPlaceholderProposal(rawTitle, rawPrompt, proposal?.rationale)) {
          const explicitId = typeof proposal?.candidateId === 'string' && proposal.candidateId.trim()
            ? proposal.candidateId.trim()
            : null;
          const matchedExplicit = explicitId
            ? pendingCandidates.find((row) => row.candidateId === explicitId) ?? null
            : null;
          const reason = 'proposal is a declined/dummy placeholder; omit unused slots from proposals (return only real proposals or [] instead of padding with placeholder items) and record declined candidates in candidateDecisions';
          const result = {
            index: proposalIndex,
            candidateId: matchedExplicit ? matchedExplicit.candidateId : null,
            explicitCandidate: Boolean(matchedExplicit),
            parentId: proposal?.parentId ?? null,
            title: proposal?.title ?? null,
            status: 'rejected',
            reason,
            code: 'declined_placeholder',
            nodeId: null,
          };
          applied.proposalResults.push(result);
          applied.rejected.push({
            parentId: proposal?.parentId ?? null,
            title: proposal?.title ?? null,
            candidateId: result.candidateId,
            reason,
            code: 'declined_placeholder',
          });
          continue;
        }
        eligibleProposals.push({ proposalIndex, proposal });
      }

      const extra = eligibleProposals.slice(max);
      for (const { proposalIndex, proposal } of extra) {
        const reason = `maxProposalsPerPass=${max}`;
        const candidateId = typeof proposal?.candidateId === 'string' && proposal.candidateId.trim() ? proposal.candidateId.trim() : null;
        applied.rejected.push({ parentId: proposal?.parentId ?? null, title: proposal?.title ?? null, candidateId, reason, code: 'max_proposals' });
        applied.proposalResults.push({ index: proposalIndex, candidateId, parentId: proposal?.parentId ?? null, title: proposal?.title ?? null, status: 'rejected', reason, code: 'max_proposals', nodeId: null });
      }
      let availableCandidates = [...pendingCandidates];
      for (const { proposalIndex, proposal } of eligibleProposals.slice(0, max)) {
        project = requireProject(projectId);
        const nodes = store.listNodes(projectId);
        const result = {
          index: proposalIndex,
          candidateId: typeof proposal?.candidateId === 'string' && proposal.candidateId.trim() ? proposal.candidateId.trim() : null,
          explicitCandidate: Boolean(typeof proposal?.candidateId === 'string' && proposal.candidateId.trim()),
          parentId: proposal?.parentId ?? null,
          title: proposal?.title ?? null,
          status: 'rejected',
          reason: null,
          code: null,
          nodeId: null,
        };
        applied.proposalResults.push(result);
        const rejectResult = (reason, code = null, extra = null) => {
          result.status = 'rejected';
          result.reason = reason;
          result.code = code;
          if (extra && typeof extra === 'object') Object.assign(result, extra);
          applied.rejected.push({
            parentId: proposal?.parentId ?? null,
            title: proposal?.title ?? null,
            candidateId: result.candidateId,
            reason,
            ...(code ? { code } : {}),
            ...(extra ?? {}),
          });
        };
        const advisorModel = advisorModels.get(proposalIndex);
        const parent = nodes.find((node) => node.id === (typeof proposal?.parentId === 'string' ? proposal.parentId : '')) ?? null;
        const candidateSelection = candidateForProposal(proposal, parent, nodes, availableCandidates);
        if (candidateSelection.candidate) {
          result.candidateId = candidateSelection.candidate.candidateId;
          result.explicitCandidate = Boolean(candidateSelection.explicit);
        }
        if (candidateSelection.unknown) {
          rejectResult(`candidateId ${candidateSelection.unknown} is not pending`, 'candidate_not_pending');
          continue;
        }
        if (advisorModel?.error) {
          rejectResult(`recommendedModel rejected: ${advisorModel.error}`, 'recommended_model_rejected');
          continue;
        }
        const selectedCandidate = candidateSelection.candidate;
        const check = checkProposal(project, proposal, nodes, selectedCandidate);
        if (!check.ok) {
          const code = check.code ?? (/already has a successor|already has a live successor|replacement for .* already exists/.test(check.reason)
            ? 'parent_already_has_successor'
            : null);
          rejectResult(check.reason, code);
          if (selectedCandidate && code && STRUCTURAL_REJECTION_CODES.has(code)) {
            try {
              await persistCandidateBlock(projectId, selectedCandidate, code, check.reason, cycle.id);
            } catch (blockError) {
              applied.rejected.push({ candidateId: selectedCandidate.candidateId, reason: `candidate block not persisted: ${blockError instanceof Error ? blockError.message : String(blockError)}`, code: 'block_persist_failed' });
            }
          }
          continue;
        }
        let expected = null;
        try {
          expected = normalizeExpected(proposal?.expected);
        } catch (expectedError) {
          rejectResult(`expected rejected: ${expectedError.message}`, 'invalid_expected');
          continue;
        }
        const claim = reviewClaims.claim({
          projectId,
          nodeId: check.parent.id,
          expertId,
          intent: 'propose',
          title: proposal?.title ?? '',
        });
        if (!claim.ok) {
          rejectResult(claim.message, claim.code);
          continue;
        }
        try {
          if (advisorModel?.model) check.spec.model = advisorModel.model;
          const acceptMode = project.config.advisor?.acceptMode ?? 'auto';
          const useHierarchy = options.hierarchy !== undefined ? Boolean(options.hierarchy) : Boolean(cycle.hierarchy?.enabled);
          const hierarchy = useHierarchy && cycle.hierarchy?.enabled ? cycle.hierarchy : null;
          const parentBranchId = hierarchy ? branchIdOf(check.parent.id, new Map(nodes.map((node) => [node.id, node]))) : null;
          const rawReasonCodes = hierarchy?.escalations?.[parentBranchId] ?? [];
          const suppressOptimizeNoise = isAutonomousOptimizeProject(project);
          const reasonCodes = filterEscalationCodes(rawReasonCodes, { autonomousOptimize: suppressOptimizeNoise, allowBranchDeath: true });
          const now = Date.now();
          const epoch = String(project.config?.reviewEpoch ?? cycle?.id ?? project.revision ?? 0);
          // Dedup (acceptance requirement 三): the same hypothesis must not
          // escalate twice in one epoch — 246 ms apart, the lead fired the same
          // escalation twice and only maxEscalationsPerEpoch stopped the flood.
          // The fingerprint includes the initiator (leadId), branch, source
          // parent and the sorted reason codes; a repeat is denied WITHOUT
          // consuming quota, and the record now carries a trigger row so the
          // labloop gate can consume lead-initiated escalations uniformly.
          const escalationFingerprint = `${'lab-lead'}:${parentBranchId ?? ''}:${[...reasonCodes].sort().join('+')}:${epoch}`;
          const alreadyEscalated = (Array.isArray(project.reviewEscalations) ? project.reviewEscalations : [])
            .some((row) => escalationKeyMatches(row, {
              leadId: 'lab-lead',
              branchId: parentBranchId,
              epoch,
              codes: reasonCodes,
              fingerprint: escalationFingerprint,
            }));
          const quota = hierarchy && reasonCodes.length > 0 ? escalationQuota({ project, leadId: 'lab-lead', epoch }) : null;
          const allowedEscalation = reasonCodes.length > 0 && quota?.allowed === true && !alreadyEscalated;
          const evidenceChain = hierarchy?.reports?.find((report) => report.branchId === parentBranchId)?.evidence ?? [];
          const pendingHighReview = allowedEscalation
            ? { reasonCodes, openedAt: now, deadlineAt: now + HIGH_REVIEW_WINDOW_MS, by: 'lab-lead', evidenceChain }
            : null;
          const escalation = allowedEscalation
            ? { leadId: 'lab-lead', branchId: parentBranchId, codes: reasonCodes, epoch, at: now,
                parentId: check.parent.id, fingerprint: escalationFingerprint,
                triggers: [{ kind: 'lead_escalation', fingerprint: escalationFingerprint, parentId: check.parent.id, branchId: parentBranchId, codes: reasonCodes, epoch }] }
            : null;
          const escalationDenied = reasonCodes.length > 0 && !allowedEscalation
            ? { codes: reasonCodes, epoch, quota, ...(alreadyEscalated ? { deduped: true, fingerprint: escalationFingerprint } : {}) }
            : null;
          const reviewRunId = options.runId ?? (cycle.leadRunId ?? cycle.advisorRunId);
          const reviewMeta = {
            createdBy: options.createdBy ?? (hierarchy ? 'lab-lead' : 'advisor'),
            runId: reviewRunId,
            rationale: proposal.rationale,
            expected,
            expectedBaseline: baselineFor(check.parent, expected),
            ...(check.branchFromHistoricalState ? { branchFromHistoricalState: true } : {}),
            ...(selectedCandidate ? { candidateId: selectedCandidate.candidateId, candidate: selectedCandidate } : {}),
            ...(hierarchy ? { reviewLevel: 'lead', hierarchy: true } : {}),
            ...(pendingHighReview ? { pendingHighReview } : {}),
            ...(escalation ? { escalation } : {}),
            ...(escalationDenied ? { escalationDenied } : {}),
          };
          // B14: the L1 proposal is materialized immediately as p2. The old
          // `confirm` accept mode would hold it as proposed and never start the
          // ten-minute chief window.
          const metaWithWarning = check.referenceWarning
            ? { ...reviewMeta, referenceWarning: check.referenceWarning }
            : reviewMeta;
          const node = !hierarchy && acceptMode === 'confirm'
            ? await createProposed(project, check.parent, check.spec, { ...metaWithWarning, expectedInfoGain: proposal.expectedInfoGain })
            : await createChild(project, check.parent, check.spec, metaWithWarning);
          applied.createdNodeIds.push(node.id);
          applied.createdCandidates.push({ candidateId: selectedCandidate?.candidateId ?? null, nodeId: node.id, parentId: check.parent.id, replacesNodeId: check.replacesNodeId ?? null });
          result.status = 'created';
          result.reason = null;
          result.code = null;
          result.nodeId = node.id;
          if (selectedCandidate) {
            applied.consumedCandidateIds.push(selectedCandidate.candidateId);
            availableCandidates = availableCandidates.filter((row) => row.candidateId !== selectedCandidate.candidateId);
          }
          if (check.executionNote) {
            // Visible, non-fatal correction: the proposal asked for a profile this
            // project does not define, so the node runs on the default profile.
            await persistEvent(project, 'node/profile_fallback', {
              nodeId: node.id,
              data: check.executionNote,
            });
          }
          const rawParent = store.getNode(projectId, check.parent.id);
          if (rawParent) {
            const reviewedParent = structuredClone(rawParent);
            reviewedParent.review = {
              reviewedAt: Date.now(),
              reviewedHeadCommit: reviewedParent.git?.headCommit ?? null,
              runId: reviewRunId,
              decision: 'proposed',
            };
            await commitMutations(projectId, [{
              op: 'node.put',
              node: reviewedParent,
              eventType: 'node/reviewed',
              eventData: { decision: 'proposed', runId: reviewRunId },
            }], { causeId: `review:${reviewedParent.id}` });
          }
        } catch (error) {
          const code = error instanceof LabError ? error.code : 'create_failed';
          const quota = error?.quota ?? null;
          rejectResult(
            error instanceof Error ? error.message : String(error),
            code,
            quota ? { quota } : null,
          );
          if (code === 'quota_exceeded') {
            applied.throttle = applied.throttle ?? {
              kind: 'child_votes',
              code,
              quota,
              at: Date.now(),
            };
          }
        }
      }
      // Mark remaining completed leaves as reviewed without new nodes, so a
      // later pass does not relitigate a leaf that this pass saw and skipped.
      if (options.skipLeafSweep !== true) {
        const reviewedParents = new Set(proposals.map((proposal) => proposal?.parentId));
        project = requireProject(projectId);
        const nodes = store.listNodes(projectId);
        const parentIds = (node) => (Array.isArray(node.parentIds) && node.parentIds.length > 0 ? node.parentIds : (node.parentId ? [node.parentId] : []));
        const withChildren = new Set();
        const pendingParents = new Set();
        for (const node of nodes) {
          if (node.kind === 'gpu_job') continue;
          if (node.status === 'proposed') {
            for (const id of parentIds(node)) pendingParents.add(id);
            continue;
          }
          for (const id of parentIds(node)) withChildren.add(id);
        }
        const leafRunId = options.runId ?? (cycle.leadRunId ?? cycle.advisorRunId);
        const seenHeads = options.seenLeafHeads instanceof Map
          ? options.seenLeafHeads
          : (options.seenLeafHeads instanceof Set
            ? options.seenLeafHeads
            : (options.seenLeafHeads && typeof options.seenLeafHeads === 'object'
              ? new Map(Object.entries(options.seenLeafHeads))
              : null));
        for (const node of nodes) {
          if (node.kind === 'gpu_job') continue;
          if (node.status !== 'completed' || withChildren.has(node.id) || pendingParents.has(node.id)) continue;
          if (reviewedParents.has(node.id)) continue;
          const currentHead = node.git?.headCommit ?? null;
          // Only stamp leaves that were actually present in Lead's snapshot
          // (never nodes that completed mid-Lead-turn).
          if (seenHeads instanceof Map) {
            if (!seenHeads.has(node.id)) continue;
            if ((seenHeads.get(node.id) ?? null) !== currentHead) continue;
          } else if (seenHeads instanceof Set) {
            if (!seenHeads.has(node.id)) continue;
          }
          // Skip re-committing leaves already reviewed at this exact commit.
          if (node.review && (node.review.reviewedHeadCommit ?? null) === currentHead) continue;
          const reviewedNode = structuredClone(node);
          reviewedNode.review = {
            reviewedAt: Date.now(),
            reviewedHeadCommit: reviewedNode.git?.headCommit ?? null,
            runId: leafRunId,
            decision: 'none',
          };
          await commitMutations(projectId, [{
            op: 'node.put',
            node: reviewedNode,
            eventType: 'node/reviewed',
            eventData: { decision: 'none', runId: leafRunId },
          }], { causeId: `review:${reviewedNode.id}` });
        }
      }
    });
    } finally {
      reviewClaims.releaseAll(projectId, expertId);
    }
    return applied;
  }

  async function applySchedulerOutput(projectId, cycle, output) {
    const applied = { startedNodeIds: [], rejected: [], skipped: [] };
    if (!output || typeof output !== 'object') {
      applied.rejected.push({ reason: 'scheduler run had no structured output' });
      return applied;
    }
    const now = Date.now();
    const starts = Array.isArray(output.starts) ? output.starts.slice(0, 20) : [];
    for (const item of starts) {
      const nodeId = typeof item?.nodeId === 'string' ? item.nodeId : '';
      const planned = store.getNode(projectId, nodeId);
      if (!planned || planned.status !== 'planned') {
        applied.rejected.push({ nodeId, reason: 'not a planned node' });
        continue;
      }
      if (!isRunnableNode(planned, now)) {
        applied.rejected.push({ nodeId, reason: 'node is not runnable (deferred, claimed, held, or archived)' });
        continue;
      }
      try {
        const launchContext = structuredClone(planned);
        const result = await runtime.start(projectId, nodeId, { autoGeneration: cycle.autoGeneration });
        const outcome = startOutcomeOf(result, store.getNode(projectId, nodeId), launchContext);
        if (outcome.status === 'started') applied.startedNodeIds.push(nodeId);
        else applied.skipped.push({ nodeId, status: outcome.status, reason: outcome.code ?? outcome.status });
      } catch (error) {
        applied.rejected.push({ nodeId, reason: error instanceof Error ? error.message : String(error) });
        if (error instanceof LabError && error.code === 'project_not_found') break;
      }
    }
    return applied;
  }

  const createRecoveryNode = recoveryNodeCreator({ store, kernel, git, requireProject, normalizeNeeds, createChild });
  return { normalizeNeeds, sealParent, createChild, createRecoveryNode, applyAdvisorOutput, applySchedulerOutput };
}
