import { reportFault } from '../observability/faults.js';
import { registeredProviderIds } from '../models.js';
import { buildAdvisorSnapshot } from '../snapshot.js';
import { BRANCH_REPORT_SCHEMA, EVIDENCE_FIELDS, branchCanBeDead, branchIdOf, buildHierarchyReview, escalationQuota, normalizeBranchOutput, validateChiefDecision } from './hierarchy.js';
import { filterEscalationCodes, isAutonomousOptimizeProject } from './triggers.js';
import { EXPERT_ACTIVATION_CAP, buildExpertPrompt, expertProposes, expertSchemaFor, firedTriggers, resolveRoster, selectActivations } from './activation.js';
import { buildBranchCandidateQueue, candidateSkipReason, candidateStats, LEAD_DECLINE_PERSIST_CODES, leadDeclineStructureKey, MAX_DECLINES } from './candidates.js';
import { buildActiveDedupRegistry } from './dedup.js';
import { formatRoleFailure } from '../role-errors.js';
import { highReviewResolution } from '../high-review.js';
import { ADVISOR_SCHEMA, CHIEF_SCHEMA, ROLE_BUDGETS, roleTimeoutMs, runningAtRiskNodes, resourceFacts, branchPrompt, leadPromptParts, windowWallBudgetOf, boundedText, leadDecisionMap, candidateDecisionRows, decisionSummary, leadStallReason, mostRecentLeadFeedback, buildLeadTrace, chiefPrompt } from './planning.js';

export function createReviewPass({
  requireProject, withProjectLockIfNeeded, commitMutations, saveRun, runRole, assertAutoCycleActive = null,
  applyAdvisorOutput, ctx, store, cluster, kernel, ledgerReader = null,
  }) {
  const checkAutoActive = (projectId, cycle) => (
    typeof assertAutoCycleActive === 'function'
      ? assertAutoCycleActive(projectId, cycle)
      : requireProject(projectId)
  );


  // The legacy advisor cycle has been removed: every project is supervised by the
  // expert hierarchy (or resident experts). Kept as a named predicate because the
  // planner reads it in several places, but it is now unconditional.
  function hierarchyMode() {
    return true;
  }

  function hierarchySummary(review) {
    if (!review) return null;
    return {
      enabled: true,
      generatedAt: review.generatedAt,
      l0Trigger: review.l0Trigger,
      eventDriven: review.eventDriven,
      branchEvents: review.branchEvents,
      depth: review.depth,
      branchCount: review.branchCount,
      activeBranchCount: review.activeBranchCount,
      groupedTeams: review.groupedTeams,
      chief: review.chief,
      compression: review.compression,
      coverage: review.coverage,
      escalations: { ...review.escalations },
      reports: review.reports.map((report) => ({
        branchId: report.branchId,
        health: report.health,
        nodeCount: report.nodeCount,
        totalNodes: report.totalNodes,
        escalate: report.escalate,
        reasonCodes: report.reasonCodes,
        ruledOutCount: report.ruledOut.length,
        executionFailureCount: (report.executionFailures ?? []).length,
        executionFailureIds: (report.executionFailures ?? []).map((row) => row.nodeId),
        eventNodeIds: Array.isArray(report.eventNodeIds) ? report.eventNodeIds : [],
        evidence: report.evidence,
      })),
    };
  }

  /**
   * B14: a pending high-review window must expire in the production tick, not
   * only when an operator remembers to call the service. The node stays
   * materialized; only its review status becomes `unreviewed`.
   */
  async function sweepDueHighReviews(projectId, now = Date.now()) {
    const dueIds = store.listNodes(projectId)
      .filter((node) => node.pendingHighReview
        && Number(node.pendingHighReview.deadlineAt) > 0
        && Number(node.pendingHighReview.deadlineAt) <= now)
      .map((node) => node.id);
    const resolved = [];
    for (const nodeId of dueIds) {
      await withProjectLockIfNeeded(projectId, async () => {
        const freshProject = store.getProject(projectId);
        const fresh = store.getNode(projectId, nodeId);
        if (!freshProject || !fresh || !fresh.pendingHighReview) return;
        const deadlineAt = Number(fresh.pendingHighReview.deadlineAt);
        if (!(deadlineAt > 0 && deadlineAt <= now)) return;
        const next = structuredClone(fresh);
        next.pendingHighReview = null;
        next.highReview = {
          ...(fresh.highReview ?? {}),
          status: 'unreviewed',
          resolvedAt: now,
          resolvedBy: { kind: 'system', id: 'high-review-sweeper' },
          resolvedByRef: 'system:high-review-sweeper',
          reasonCode: 'window_timeout',
        };
        const commit = await store.withWritePermit(() => kernel.executor.commitLocked(projectId, {
          actor: { kind: 'system', id: 'high-review-sweeper' },
          ...(Number.isInteger(fresh.rev) ? { basis: fresh.rev } : {}),
          ...(Number.isInteger(freshProject.revision) ? { expectedProjectRevision: freshProject.revision } : {}),
          mutations: [{ op: 'node.put', node: next, eventType: 'node/high_review_unreviewed', eventData: { deadlineAt, reasonCode: 'window_timeout', resolvedBy: 'system:high-review-sweeper' } }],
          causeId: `high-review:${fresh.id}:timeout`,
        }));
        if (commit.ok === true) resolved.push(fresh.id);
      });
    }
    return resolved;
  }

  async function applyChiefActivation(projectId, node, output, clock = null) {
    return withProjectLockIfNeeded(projectId, async () => {
      const freshProject = requireProject(projectId);
      const fresh = store.getNode(projectId, node?.id);
      if (!fresh) return { ok: false, errors: [`unknown node: ${node?.id ?? ''}`] };
      if (!fresh.pendingHighReview) {
        return { ok: false, errors: [`node ${fresh.id} has no pending high review`] };
      }
      if (node?.pendingHighReview?.openedAt !== undefined
        && fresh.pendingHighReview.openedAt !== node.pendingHighReview.openedAt) {
        return { ok: false, errors: [`pending high review on ${fresh.id} was superseded`] };
      }
      if (fresh.status === 'cancelled' || fresh.status === 'completed' || fresh.status === 'failed') {
        return { ok: false, errors: [`cannot resolve high review on terminal node ${fresh.id} (${fresh.status})`] };
      }
      // Evaluate the arbitration timestamp strictly AFTER acquiring the project
      // lock and re-reading the pending window, so a decision returned before
      // deadlineAt that waited past deadlineAt for the lock settles as timeout.
      const decidedAt = typeof clock === 'function'
        ? Number(clock())
        : (Number.isFinite(clock) ? Number(clock) : Date.now());
      const deadlineAt = Number(fresh.pendingHighReview.deadlineAt);
      if (deadlineAt > 0 && deadlineAt <= decidedAt) {
        const expiredNext = structuredClone(fresh);
        expiredNext.pendingHighReview = null;
        expiredNext.highReview = {
          ...(fresh.highReview ?? {}),
          status: 'unreviewed',
          resolvedAt: decidedAt,
          resolvedBy: { kind: 'system', id: 'high-review-sweeper' },
          resolvedByRef: 'system:high-review-sweeper',
          reasonCode: 'window_timeout',
        };
        try {
          await commitMutations(projectId, [{
            op: 'node.put',
            node: expiredNext,
            eventType: 'node/high_review_unreviewed',
            eventData: { deadlineAt, resolvedAt: decidedAt, reasonCode: 'window_timeout', resolvedBy: 'system:high-review-sweeper' },
          }], {
            causeId: `high-review:${fresh.id}:timeout`,
            actor: { kind: 'system', id: 'high-review-sweeper' },
            ...(Number.isInteger(fresh.rev) ? { basis: fresh.rev } : {}),
            ...(Number.isInteger(freshProject.revision) ? { expectedProjectRevision: freshProject.revision } : {}),
          });
        } catch (error) {
          return { ok: false, expired: true, errors: [error instanceof Error ? error.message : String(error)] };
        }
        return {
          ok: false,
          expired: true,
          errors: [`high review window on ${fresh.id} expired before chief decision`],
          node: store.getNode(projectId, fresh.id) ?? expiredNext,
        };
      }
      const decision = {
        action: output?.decision,
        reasonCode: typeof output?.reasonCode === 'string' ? output.reasonCode : null,
        verifiedEvidence: Array.isArray(output?.verifiedEvidence) ? output.verifiedEvidence : [],
        evidenceChain: Array.isArray(output?.evidenceChain) ? output.evidenceChain : (fresh.pendingHighReview?.evidenceChain ?? []),
      };
      const errors = validateChiefDecision(decision, store.listNodes(projectId));
      if (errors.length > 0) return { ok: false, errors };
      const actor = { kind: 'chief', id: 'lab-chief' };
      const provenance = highReviewResolution({
        action: decision.action,
        reasonCode: decision.reasonCode,
        rationale: output?.rationale,
        actor,
        ruleName: output?.ruleName,
        whyNotDefer: output?.whyNotDefer,
        at: decidedAt,
      });
      const next = structuredClone(fresh);
      next.pendingHighReview = null;
      next.highReview = {
        ...(fresh.highReview ?? {}),
        decision: decision.action,
        status: decision.action === 'defer' ? 'deferred' : decision.action === 'withdraw' ? 'withdrawn' : 'kept',
        resolvedAt: decidedAt,
        resolvedBy: { kind: 'chief', id: 'lab-chief' },
        resolvedByRef: provenance.resolvedBy,
        reasonCode: provenance.reasonCode,
        rationale: provenance.rationale,
        ...(provenance.rule ? { rule: provenance.rule } : {}),
        evidenceChain: decision.evidenceChain,
      };
      if (decision.action === 'defer') next.priority = { ...(next.priority ?? {}), class: 'deferred', by: 'lab-chief', reason: `high-review veto: defer (${provenance.reasonCode})`, at: decidedAt };
      if (decision.action === 'withdraw') {
        next.status = 'cancelled';
        next.cancelledAt = decidedAt;
        next.cancelledBy = actor;
        next.cancelReason = provenance.cancelReason;
        next.cancelReasonText = provenance.cancelReasonText;
      }
      if (decision.action === 'keep') next.ratifiedBy = 'lab-chief';
      try {
        await commitMutations(projectId, [{
          op: 'node.put',
          node: next,
          eventType: 'node/high_review_resolved',
          eventData: {
            decision: decision.action,
            reasonCode: provenance.reasonCode,
            rationale: provenance.rationale,
            resolvedBy: provenance.resolvedBy,
            resolvedByActor: provenance.resolvedByActor,
            ...(provenance.rule ? { rule: provenance.rule } : {}),
            ...(next.cancelReason ? { cancelReason: next.cancelReason } : {}),
          },
        }], {
          causeId: `high-review:${fresh.id}:${decision.action}`,
          actor,
          ...(Number.isInteger(fresh.rev) ? { basis: fresh.rev } : {}),
          ...(Number.isInteger(freshProject.revision) ? { expectedProjectRevision: freshProject.revision } : {}),
        });
      } catch (error) {
        return { ok: false, errors: [error instanceof Error ? error.message : String(error)] };
      }
      return { ok: true, node: store.getNode(projectId, fresh.id) ?? next };
    });
  }

  // An escalation without a new node is advisory. It has no veto window and
  // cannot mutate a completed node. Reserve the same epoch quota before waking
  // Chief; replaying a stored report must not spend a second activation.
  async function notifyBranchExceptions(projectId, cycle, branchRuns) {
    const initialProject = requireProject(projectId);
    const suppressOptimizeNoise = isAutonomousOptimizeProject(initialProject);
    const createdNodesThisCycle = Array.isArray(cycle?.createdNodeIds) && cycle.createdNodeIds.length > 0;
    for (const run of branchRuns) {
      if (run.stored || !run.runId) continue;
      const {branchId, runId} = run;
      const report = cycle.hierarchy.reports.find(row => row.branchId === branchId);
      const rawCodes = cycle.hierarchy.escalations[branchId] ?? [];
      const codes = filterEscalationCodes(rawCodes, { autonomousOptimize: suppressOptimizeNoise, allowBranchDeath: true });
      // In autonomous optimize mode, once L1 Lead has already materialized new
      // nodes this cycle, do not delay dispatching them for an advisory-only L2
      // chief opinion unless a hard emergency (branch_death/budget_shift) fired.
      if (suppressOptimizeNoise && createdNodesThisCycle
        && !codes.some((code) => code === 'branch_death' || code === 'budget_shift')) continue;
      if (!report?.escalate || !codes.length) continue;
      const escalation = await withProjectLockIfNeeded(projectId, async () => {
        const project = requireProject(projectId);
        const epoch = String(project.config?.reviewEpoch ?? cycle.id);
        const prior = project.reviewEscalations ?? [];
        const fingerprint = `lab-lead:${branchId}:branch:${runId}`;
        if (prior.some(row => row.fingerprint === fingerprint || (row.branchId === branchId && row.epoch === epoch
          && [...(row.codes ?? [])].sort().join(',') === [...codes].sort().join(',')))) return null;
        if (!escalationQuota({project, epoch}).allowed) {
          cycle.skipped.push({stage:'chief', branchId, reason:'escalation quota reached'});
          return null;
        }
        const parentId = run.events.at(-1)?.nodeId;
        const row = { leadId:'lab-lead', branchId, parentId, codes, epoch, fingerprint, sourceRunId:runId, at:Date.now(),
          triggers:[{kind:'lead_escalation', branchId, parentId, codes, epoch, fingerprint}] };
        await commitMutations(projectId, [{op:'project.update', set:{reviewEscalations:[...prior,row]},
          eventType:'review/escalated',eventData:{leadId:row.leadId, branchId, codes, epoch, sourceRunId:runId}}],
          {causeId:`branch-escalation:${runId}`});
        return row;
      });
      if (!escalation) continue;
      const project = requireProject(projectId);
      const input = { branchId, escalation, report, leadNote:cycle.lead?.note ?? null };
      const prompt = [
        'You are the L2 chief. Review this branch exception only. No pending node exists for this exception.',
        'Give an advisory recommendation and rationale only. Do not change nodes or run experiments.',
        'Cite verifiedEvidence with real nodeId, field, quote and a non-empty evidenceChain.',
        'Each verifiedEvidence item must be {nodeId, field, quote}. Allowed field values (exact): ' + EVIDENCE_FIELDS.join(', ') + '.',
        'field must be one of those exact literals, not a description; a missing or unknown field is rejected with the allowed list. quote must be text present in that field.',
        `Project: ${projectId}`, JSON.stringify(input),
      ].join('\n');
      const { record, failure } = await runRole(project, 'chief', cycle, prompt, CHIEF_SCHEMA, input,
        {timeoutMs:roleTimeoutMs(project,'chief'),maxQueries:ROLE_BUDGETS.chief.maxQueries});
      cycle.chiefRunIds.push(record.id);
      const errors = failure ? [record.failureSummary ?? formatRoleFailure(record)]
        : validateChiefDecision({...record.output, action:record.output?.decision},store.listNodes(projectId));
      if (errors.length) cycle.errors.push(`chief[${branchId}]: ${errors.join('; ')}`);
      await saveRun(projectId, record, 'run/updated', {branchId, sourceRunId:runId, advisory:true, verified:!errors.length});
    }
  }

  /**
   * B11: a real hierarchy pass. A completed/failed branch event activates L0;
   * only after the bounded BranchReports does L1 materialize; L2 reviews
   * routed node windows or branch-only exceptions. The old advisor pass is not used in
   * hierarchy mode, so `createdBy=lab-lead` is a real lead activation result,
   * not a label attached to an advisor run.
   */
  async function runHierarchyPass(projectId, cycle) {
    let project = requireProject(projectId);
    const nodes = store.listNodes(projectId);
    let ledger = project.ledger ?? null;
    if (!ledger && ledgerReader && typeof ledgerReader.view === 'function') {
      try { ledger = ledgerReader.view(projectId, { open: 50, confirmed: 50, ruledOut: 50 }); }
      catch (fault) { reportFault('experts/review-pass.runHierarchyPass:ledger', fault); }
    }
    const projectWithLedger = ledger ? { ...project, ledger } : project;
    const review = buildHierarchyReview({ project: projectWithLedger, nodes, now: Date.now() });
    cycle.hierarchy = hierarchySummary(review);
    const events = Array.isArray(review.branchEvents) ? review.branchEvents : [];
    cycle.chiefRunIds = [];
    const summaries = new Map(cycle.hierarchy.reports.map(row => [row.branchId, row]));
    const suppressOptimizeNoise = isAutonomousOptimizeProject(project);
    const mergeReport = ({branchId, output}) => {
      const summary = summaries.get(branchId);
      if (!summary || !output) return;
      const canBeDead = branchCanBeDead(summary);
      const hadBlockedDead = !canBeDead && (output.health === 'dead'
        || (Array.isArray(output.reasonCodes) && output.reasonCodes.includes('branch_death')));
      if (['healthy', 'watch', 'dead'].includes(output.health)
        && (output.health !== 'dead' || canBeDead)) summary.health = output.health;
      const rawOutputCodes = (output.escalate === true || output.health === 'dead') && Array.isArray(output.reasonCodes)
        ? output.reasonCodes.filter(code => typeof code === 'string' && code)
        : [];
      const codes = filterEscalationCodes(rawOutputCodes, { autonomousOptimize: suppressOptimizeNoise, allowBranchDeath: canBeDead });
      if (summary.health === 'dead' && canBeDead && !codes.includes('branch_death')) codes.push('branch_death');
      summary.reasonCodes = [...new Set(codes)];
      const onlyFilteredOut = rawOutputCodes.length > 0 && codes.length === 0;
      const suppressEscalate = onlyFilteredOut || (hadBlockedDead && codes.length === 0);
      summary.escalate = (!suppressEscalate && output.escalate === true) || summary.reasonCodes.length > 0;
      const reviewCodes = filterEscalationCodes(review.escalations[branchId] ?? [], {
        autonomousOptimize: suppressOptimizeNoise,
        allowBranchDeath: canBeDead,
      });
      cycle.hierarchy.escalations[branchId] = [...new Set([...reviewCodes, ...summary.reasonCodes])];
    };
    const recordCandidates = (queue, options = {}) => {
      const stats = candidateStats(queue, { events, ...options });
      cycle.candidates = stats;
      cycle.candidateStats = stats;
      return stats;
    };

    // Round 33: a planning cycle is triggered by a fresh completed/failed
    // branch event OR by a candidate in an existing BranchReport that has not
    // yet been consumed. The latter must not wait for another branch event:
    // otherwise a project whose branches all completed can optimize exactly
    // once and then park forever.
    let queue = buildBranchCandidateQueue({ project, nodes, runs: store.listRuns(projectId, 500) });
    const decisionFollowUp = cycle.autonomous
      && cycle.decisionFollowUp
      && cycle.decisionFollowUp.generation === cycle.autoGeneration
      ? cycle.decisionFollowUp
      : null;
    const followUpFallbackNode = decisionFollowUp && events.length === 0 && queue.pendingCount === 0 && queue.reports.length === 0
      ? nodes
        .filter((node) => node && !node.archivedAt && node.status === 'completed')
        .sort((a, b) => (b.timestamps?.completedAt ?? 0) - (a.timestamps?.completedAt ?? 0))[0] ?? null
      : null;
    const canRunDecisionFollowUp = Boolean(decisionFollowUp && (queue.reports.length > 0 || followUpFallbackNode));
    cycle.hierarchy.planTrigger = events.length > 0
      ? 'branch_event'
      : queue.pendingCount > 0
        ? 'candidate_queue'
        : canRunDecisionFollowUp
          ? 'autonomous_decision'
          : queue.blockedCount > 0
            ? 'candidate_blocked'
            : 'noop';
    const latestReportByBranch = new Map(review.reports.map((row) => [row.branchId, row]));
    const hydrateStoredRuns = (storedRuns) => storedRuns.map((row) => {
      const freshReport = latestReportByBranch.get(row.branchId) ?? row.report ?? null;
      return {
        ...row,
        report: freshReport,
        output: freshReport && row.output ? normalizeBranchOutput(row.output, freshReport) : row.output,
      };
    });
    // A noop still carries the latest successful L0 view, without notifying
    // Chief again. A fresh event supersedes the earlier opinion on its branch.
    const changed = new Set(events.map(row => row.branchId));
    for (const row of hydrateStoredRuns(queue.reports)) if (!changed.has(row.branchId)) mergeReport(row);
    const initialSkip = events.length === 0 && queue.pendingCount === 0 && !canRunDecisionFollowUp
      ? candidateSkipReason(queue, { events, reports: queue.reports.length })
      : null;
    if (initialSkip) {
      recordCandidates(queue, { skipReason: initialSkip });
      cycle.branchReports = [];
      cycle.hierarchy.branchEventCount = 0;
      cycle.hierarchy.branchRuns = [];
      cycle.skipped.push({ stage: 'advisor', reason: initialSkip });
      return;
    }

    const byBranch = new Map();
    for (const event of events) {
      const rows = byBranch.get(event.branchId) ?? [];
      rows.push(event);
      byBranch.set(event.branchId, rows);
    }
    let branchRuns = [];
    if (events.length === 0) {
      // Reuse the stored successful BranchReports. L0 is event-driven and has
      // nothing new to compress, but L1 still has real work: pending candidates
      // or a single bounded autonomous technical-decision follow-up pass.
      if (queue.reports.length > 0) {
        branchRuns = hydrateStoredRuns(queue.reports);
        cycle.skipped.push({
          stage: 'branch',
          reason: canRunDecisionFollowUp && queue.pendingCount === 0
            ? `reused ${branchRuns.length} stored branch report(s) for autonomous decision follow-up`
            : `reused ${branchRuns.length} stored branch report(s); ${queue.pendingCount} unconsumed candidate(s)`,
        });
      } else if (followUpFallbackNode) {
        const byId = new Map(nodes.map((node) => [node.id, node]));
        const branchId = branchIdOf(followUpFallbackNode.id, byId);
        branchRuns = [{
          branchId,
          runId: null,
          events: [],
          output: {
            branchId,
            summary: `Autonomous technical decision follow-up on ${followUpFallbackNode.id}: ${String(project.autoState?.autonomy?.lastDecision ?? '').slice(0, 300)}`,
            bestNodeId: followUpFallbackNode.id,
            candidates: [],
            escalate: false,
            reasonCodes: [],
          },
          report: latestReportByBranch.get(branchId) ?? null,
        }];
        cycle.skipped.push({
          stage: 'branch',
          reason: `synthesized read-only context from ${followUpFallbackNode.id} for autonomous decision follow-up`,
        });
      }
    } else {
      for (const [branchId, branchEvents] of byBranch) {
        project = checkAutoActive(projectId, cycle);
        const report = review.reports.find((row) => row.branchId === branchId) ?? null;
        const run = await runRole(
          project,
          'branch',
          cycle,
          branchPrompt(project, branchEvents, report, resourceFacts(project, store.listNodes(projectId), cluster)),
          BRANCH_REPORT_SCHEMA,
          { branchId, events: branchEvents, report },
          { lens: branchId, timeoutMs: roleTimeoutMs(project, 'branch'), maxQueries: ROLE_BUDGETS.branch.maxQueries },
        );
        cycle.branchRunIds = [...(cycle.branchRunIds ?? []), run.record.id];
        if (run.failure) {
          cycle.errors.push(`branch[${branchId}]: ${run.record.failureSummary ?? formatRoleFailure(run.record)}`);
          continue;
        }
        // The Host report is authoritative for negative/execution-failure
        // classification. Normalise the L0 model output before it is stored or
        // shown to L1 so a model cannot move a failed/cancelled node into
        // ruledOut (or declare an execution-only branch dead).
        if (report && run.record.output) {
          run.record.output = normalizeBranchOutput(run.record.output, report);
          await saveRun(projectId, run.record, 'run/updated', { branchId, sanitized: true });
        }
        branchRuns.push({ branchId, runId: run.record.id, events: branchEvents, output: run.record.output ?? null, report });
        const fresh = requireProject(projectId);
        const reviewedByKey = new Map();
        for (const entry of Array.isArray(fresh.branchReviews) ? fresh.branchReviews : []) {
          if (entry?.eventKey) reviewedByKey.set(entry.eventKey, entry);
        }
        const reviewedAt = Date.now();
        for (const event of branchEvents) {
          reviewedByKey.set(event.eventKey, { branchId, eventKey: event.eventKey, nodeId: event.nodeId, at: reviewedAt, runId: run.record.id });
        }
        const maxBranchReviews = Math.max(2048, Number(fresh.config?.maxNodes ?? 1024) * 2);
        const reviewed = [...reviewedByKey.values()].slice(-maxBranchReviews);
        await commitMutations(projectId, [{
          op: 'project.update',
          set: { branchReviews: reviewed },
          eventType: 'review/branch_reviewed',
          eventData: { branchId, events: branchEvents.map((event) => event.eventKey) },
        }], { causeId: `branch-review:${branchId}:${run.record.id}` });
      }
    }
    cycle.branchReports = branchRuns;
    for (const run of branchRuns) mergeReport(run);
    cycle.hierarchy.branchEventCount = events.length;
    cycle.hierarchy.branchRuns = cycle.branchRunIds ?? [];

    // Recompute after fresh L0 writes: their outputs may add candidates this
    // cycle, and an old report may still hold candidates that were never acted
    // on. A failed L0 must not hide a usable stored report.
    project = requireProject(projectId);
    queue = buildBranchCandidateQueue({ project, nodes: store.listNodes(projectId), runs: store.listRuns(projectId, 500) });
    recordCandidates(queue);
    if (queue.pendingCount === 0 && queue.blockedCount > 0) {
      const reason = candidateSkipReason(queue, { events, reports: queue.reports.length });
      recordCandidates(queue, { skipReason: reason });
      cycle.skipped.push({ stage: 'lead', reason });
      return notifyBranchExceptions(projectId, cycle, branchRuns);
    }
    if (branchRuns.length === 0) {
      if (queue.pendingCount > 0 && queue.reports.length > 0) {
        branchRuns = hydrateStoredRuns(queue.reports);
        cycle.branchReports = branchRuns;
        cycle.skipped.push({
          stage: 'branch',
          reason: `reused ${branchRuns.length} stored branch report(s); ${queue.pendingCount} unconsumed candidate(s)`,
        });
      } else {
        const reason = candidateSkipReason(queue, { events, reports: queue.reports.length });
        recordCandidates(queue, { skipReason: reason });
        cycle.skipped.push({ stage: 'lead', reason });
        return;
      }
    }

    // L1 only runs after at least one bounded branch report exists. It is the
    // only role allowed to create nodes; applyAdvisorOutput is the same Host
    // validator/materializer used by the old advisor path.
    project = checkAutoActive(projectId, cycle);
    const previousLeadFeedback = mostRecentLeadFeedback(store.listCycles(projectId, 20), cycle.id);
    cycle.previousLeadFeedback = previousLeadFeedback;
    const latestNodesBeforeLead = store.listNodes(projectId);
    const seenLeafHeads = new Map(
      latestNodesBeforeLead
        .filter((node) => node.status === 'completed')
        .map((node) => [node.id, node.git?.headCommit ?? null]),
    );
    const bestNodeId = project.autoState?.autonomy?.bestNodeId ?? null;
    const bestNode = bestNodeId
      ? latestNodesBeforeLead.find((node) => node.id === bestNodeId && !node.archivedAt && node.status === 'completed')
      : null;
    const incumbentBest = bestNode ? {
      id: bestNode.id,
      headCommit: bestNode.git?.headCommit ?? null,
      title: boundedText(bestNode.title, 160),
      summary: boundedText(bestNode.report?.summary, 360),
      metrics: Array.isArray(bestNode.report?.metrics)
        ? bestNode.report.metrics.slice(0, 8).map((m) => ({
          name: boundedText(m?.name, 80),
          value: boundedText(String(m?.value ?? ''), 80),
          ...(m?.unit ? { unit: boundedText(String(m.unit), 24) } : {}),
        }))
        : [],
    } : null;
    const leadWallBudget = windowWallBudgetOf(project);
    const leadParts = leadPromptParts(
      project,
      { ...review, escalations: cycle.hierarchy.escalations },
      branchRuns,
      queue.pending,
      {
        previousLeadFeedback,
        incumbentBest,
        wallBudget: leadWallBudget,
        resources: resourceFacts(project, latestNodesBeforeLead, cluster),
        atRiskNodes: runningAtRiskNodes(latestNodesBeforeLead),
        activeDedupRegistry: buildActiveDedupRegistry(latestNodesBeforeLead),
      },
    );
    cycle.leadInputBytes = leadParts.stats.inputBytes;
    cycle.leadInputStats = leadParts.stats;
    const leadRun = await runRole(
      project,
      'lead',
      cycle,
      leadParts.text,
      ADVISOR_SCHEMA,
      { branchReports: branchRuns, pendingCandidates: queue.pending, review: { branchCount: review.branchCount, escalations: cycle.hierarchy.escalations } },
      { timeoutMs: roleTimeoutMs(project, 'lead'), maxQueries: ROLE_BUDGETS.lead.maxQueries },
    );
    leadRun.record.inputStats = leadParts.stats;
    cycle.leadRunId = leadRun.record.id;
    const pendingBefore = [...queue.pending];
    if (leadRun.failure) {
      cycle.leadFailure = {
        runId: leadRun.record.id,
        error: leadRun.record.error,
        errorCode: leadRun.record.errorCode ?? null,
        errorDetail: leadRun.record.errorDetail ?? null,
        retryable: leadRun.record.retryable === true,
      };
      cycle.errors.push(`lead: ${leadRun.record.failureSummary ?? formatRoleFailure(leadRun.record)}`);
      const leadDecisions = leadDecisionMap(leadRun.record.output, pendingBefore);
      const decisions = candidateDecisionRows({
        pendingCandidates: pendingBefore,
        applied: { createdNodeIds: [], createdCandidates: [], proposalResults: [], rejected: [] },
        project,
        nodes: store.listNodes(projectId),
        leadDecisions,
      });
      const failedReason = `blocked by failed lead run: ${boundedText(leadRun.record.error ?? 'unknown error', 500)}; ${queue.pendingCount} candidate(s) pending; ${decisionSummary(decisions)}`;
      cycle.lead = buildLeadTrace({
        leadRun,
        applied: { createdNodeIds: [], createdCandidates: [], proposalResults: [], rejected: [] },
        decisions,
        skipReason: failedReason,
        input: leadParts.stats,
      });
      leadRun.record.candidateDecisions = decisions;
      leadRun.record.outcome = {
        status: 'failed',
        error: leadRun.record.error ?? null,
        errorCode: leadRun.record.errorCode ?? null,
        retryable: leadRun.record.retryable === true,
        proposalCount: 0,
        created: 0,
        rejected: 0,
        decisionCounts: cycle.lead.decisionCounts,
        skipReason: failedReason,
      };
      await saveRun(projectId, leadRun.record, 'run/updated', { created: 0, failed: true, errorCode: leadRun.record.errorCode ?? null, retryable: leadRun.record.retryable ?? null });
      if (failedReason) {
        recordCandidates(queue, { skipReason: failedReason });
        cycle.skipped.push({ stage: 'advisor', reason: failedReason });
      }
      return notifyBranchExceptions(projectId, cycle, branchRuns);
    }
    let applied = { createdNodeIds: [], rejected: [], consumedCandidateIds: [], createdCandidates: [], proposalResults: [] };
    if (leadRun.record.output && Array.isArray(leadRun.record.output.proposals)) {
      try {
        applied = await applyAdvisorOutput(projectId, cycle, leadRun.record.output, queue.pending, { seenLeafHeads });
        cycle.throttle = applied.throttle ?? null;
        cycle.createdNodeIds.push(...applied.createdNodeIds);
      } catch (error) {
        cycle.errors.push(`lead apply: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    // Candidate accounting is recomputed from the durable consumption records,
    // not assumed from the lead's answer. The lead's own answer and one named
    // decision per pending candidate are written even when it created nothing.
    project = requireProject(projectId);
    queue = buildBranchCandidateQueue({ project, nodes: store.listNodes(projectId), runs: store.listRuns(projectId, 500) });
    const leadDecisions = leadDecisionMap(leadRun.record.output, pendingBefore);
    const decisions = candidateDecisionRows({
      pendingCandidates: pendingBefore,
      applied,
      project,
      nodes: store.listNodes(projectId),
      leadDecisions,
    });
    const proposalCount = Array.isArray(leadRun.record.output?.proposals) ? leadRun.record.output.proposals.length : 0;
    const note = boundedText(leadRun.record.output?.note, 3000).trim();
    const stallReason = applied.createdNodeIds.length > 0 ? null
      : leadRun.record.output?.needUserDecision === true ? (note ? `need user decision: ${note}` : 'need user decision')
      : leadStallReason({ proposalCount, applied, decisions, pendingCount: queue.pendingCount });
    recordCandidates(queue, { consumedThisCycle: applied.consumedCandidateIds?.length ?? 0, skipReason: stallReason });
    cycle.lead = buildLeadTrace({ leadRun, applied, decisions, skipReason: stallReason, input: leadParts.stats });
    leadRun.record.createdNodeIds = applied.createdNodeIds;
    leadRun.record.rejected = applied.rejected;
    leadRun.record.candidateDecisions = decisions;
    leadRun.record.outcome = {
      status: cycle.lead.status,
      proposalCount,
      created: applied.createdNodeIds.length,
      rejected: applied.rejected.length,
      decisionCounts: cycle.lead.decisionCounts,
      skipReason: stallReason,
    };
    await saveRun(projectId, leadRun.record, 'run/updated', { created: applied.createdNodeIds.length });
    if (stallReason) cycle.skipped.push({ stage: 'advisor', reason: stallReason });

    // Persist explicit lead candidate declines scoped to the current DAG state
    // so unchanged declined candidates do not re-trigger planning loops every tick.
    // When lead creates 0 nodes in a pass and explicitly defers waiting candidates
    // (`deferred_by_pass_limit`), also scope-persist them until the DAG changes.
    const persistPassLimitDefer = applied.createdNodeIds.length === 0;
    const explicitDeclines = decisions.filter((row) => (
      (row.decision === 'lead_declined' && (
        LEAD_DECLINE_PERSIST_CODES.has(row.reasonCode)
        || (persistPassLimitDefer && row.reasonCode === 'deferred_by_pass_limit')
      ))
      || (
        row.decision === 'rejected'
        && row.code === 'declined_placeholder'
        && row.explicitCandidate === true
        && LEAD_DECLINE_PERSIST_CODES.has(row.reasonCode)
      )
    ));
    if (explicitDeclines.length > 0) {
      try {
        await withProjectLockIfNeeded(projectId, async () => {
          const lockedProject = requireProject(projectId);
          const liveNodes = store.listNodes(projectId);
          const candidateById = new Map(pendingBefore.map((candidate) => [candidate.candidateId, candidate]));
          const now = Date.now();
          const declines = lockedProject.candidateDeclines && typeof lockedProject.candidateDeclines === 'object'
            ? { ...lockedProject.candidateDeclines }
            : {};
          for (const row of explicitDeclines) {
            const candidate = candidateById.get(row.candidateId) ?? { candidateId: row.candidateId, branchId: row.branchId, sourceNodeId: row.sourceNodeId };
            declines[row.candidateId] = {
              code: row.reasonCode,
              reason: boundedText(row.reason, 500),
              structureKey: row.reasonCode === 'duplicate_of_consumed' ? null : leadDeclineStructureKey(candidate, liveNodes),
              at: now,
              cycleId: cycle.id,
              runId: leadRun.record.id,
              branchId: row.branchId ?? null,
              sourceNodeId: row.sourceNodeId ?? null,
            };
          }
          const trimmed = Object.fromEntries(Object.entries(declines)
            .sort(([, a], [, b]) => Number(b?.at ?? 0) - Number(a?.at ?? 0))
            .slice(0, MAX_DECLINES));
          await commitMutations(projectId, [{
            op: 'project.update',
            set: { candidateDeclines: trimmed },
            eventType: 'review/candidates_declined',
            eventData: { count: explicitDeclines.length, codes: explicitDeclines.map((row) => row.reasonCode) },
          }], { causeId: `candidate-declines:${cycle.id}` });
        });
      } catch (fault) {
        reportFault('experts/review-pass.persistLeadDeclines', fault);
      }
    }

    // Keep the normal node-veto path separate from branch-only advice.
    const pending = store.listNodes(projectId).filter((node) => applied.createdNodeIds.includes(node.id) && node.pendingHighReview);
    for (const node of pending) {
      const chiefResources = resourceFacts(project, store.listNodes(projectId), cluster);
      const chiefRun = await runRole(
        project,
        'chief',
        cycle,
        chiefPrompt(project, node, cycle.hierarchy, { resources: chiefResources }),
        CHIEF_SCHEMA,
        { nodeId: node.id, pendingHighReview: node.pendingHighReview },
        { timeoutMs: roleTimeoutMs(project, 'chief'), maxQueries: ROLE_BUDGETS.chief.maxQueries },
      );
      cycle.chiefRunIds.push(chiefRun.record.id);
      if (chiefRun.failure) {
        cycle.errors.push(`chief[${node.id}]: ${chiefRun.record.failureSummary ?? formatRoleFailure(chiefRun.record)}`);
        continue;
      }
      const outcome = await applyChiefActivation(projectId, node, chiefRun.record.output);
      if (!outcome.ok) cycle.errors.push(`chief[${node.id}]: ${outcome.errors.join('; ')}`);
      await saveRun(projectId, chiefRun.record, 'run/updated', { reviewed: outcome.ok ? node.id : null });
    }
    await notifyBranchExceptions(projectId, cycle, branchRuns);
  }

  /**
   * P4 wiring: wake the hired experts whose triggers fired, collect their
   * answers, and route proposals through the same Host validation the advisor
   * uses. Reviewers only record a verdict; they never mutate the DAG.
   */
  async function runExpertPass(projectId, cycle) {
    let project = requireProject(projectId);
    const roster = resolveRoster(project);
    if (roster.length === 0) return;
    const nodes = store.listNodes(projectId);
    let runs = [];
    try { runs = store.listRuns(projectId, 200) ?? []; } catch (fault) { reportFault('experts/review-pass.runExpertPass:506', fault); runs = []; }
    let ledger = project.ledger ?? null;
    if (!ledger && ledgerReader && typeof ledgerReader.view === 'function') {
      try { ledger = ledgerReader.view(projectId, { open: 50, confirmed: 50, ruledOut: 50 }); }
      catch (fault) { reportFault('experts/review-pass.runExpertPass:ledger', fault); }
    }
    const { fired, leaves, attachable, recent } = firedTriggers({ project, nodes, cycle, runs, ledger });
    if (recent.length === 0 && fired.size === 0) return;
    const chosen = selectActivations({ roster, fired, runs, leaves, attachable, cap: EXPERT_ACTIVATION_CAP });
    cycle.expertActivations = [];
    if (chosen.length === 0) return;
    const snapshot = buildAdvisorSnapshot(store, project);
    // The installed provider routes are the only ones an expert may name: a
    // hard-coded `deepseek` fails with NO_ADAPTER on relay/catalog installs.
    let providers = null;
    try { providers = await registeredProviderIds(ctx); } catch (fault) { reportFault('experts/review-pass.runExpertPass:514', fault); providers = null; }
    const usable = (model) => {
      if (!model || typeof model !== 'object') return true;
      if (!model.provider) return true;
      return providers === null || providers.includes(model.provider);
    };
    for (const expert of chosen) {
      project = checkAutoActive(projectId, cycle);
      const proposer = expert.mayCreate === true && expertProposes(expert);
      const schema = expertSchemaFor(expert);
      const maxProposals = Math.min(2, Number(project.config?.advisor?.maxProposalsPerPass ?? 2));
      const prompt = buildExpertPrompt({
        project,
        expert,
        leaves: proposer ? (leaves.length ? leaves : attachable.slice(0, 6)) : recent,
        attachable,
        fired,
        maxProposals,
      });
      const timeoutMs = Number(expert.budget?.wallClockMs);
      const maxQueries = Number(expert.budget?.queriesPerRun);
      let outcome = null;
      try {
        const inherited = !usable(expert.model);
        if (inherited) {
          cycle.errors.push(`expert ${expert.id}: provider "${expert.model?.provider}" is not registered; using the project/default model`);
        }
        const { record, failure } = await runRole(project, 'expert', cycle, prompt, schema, snapshot, {
          expertId: expert.id,
          lens: expert.lens || expert.name || null,
          modelOverride: inherited ? undefined : (expert.model ?? undefined),
          ...(Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : {}),
          ...(Number.isFinite(maxQueries) && maxQueries > 0 ? { maxQueries } : {}),
        });
        outcome = {
          expertId: expert.id,
          runId: record.id,
          status: failure ? 'failed' : 'completed',
          error: failure ? (record.failureSummary ?? String(failure)) : null,
        };
        if (failure) {
          cycle.errors.push(`expert ${expert.id}: ${outcome.error}`);
        } else if (proposer && expert.mayCreate === true) {
          const proposals = Array.isArray(record.output?.proposals) ? record.output.proposals : [];
          if (proposals.length > 0) {
            const applied = await applyAdvisorOutput(
              projectId,
              cycle,
              { analysis: record.output?.analysis ?? '', proposals },
              [],
              {
                createdBy: expert.id,
                runId: record.id,
                expertId: expert.id,
                maxProposals,
                skipLeafSweep: true,
                hierarchy: false,
              },
            );
            cycle.createdNodeIds.push(...applied.createdNodeIds);
            record.createdNodeIds = applied.createdNodeIds;
            record.rejected = applied.rejected;
            outcome.created = applied.createdNodeIds.length;
            outcome.rejected = applied.rejected.length;
          }
          await saveRun(projectId, record, 'run/updated', { expertId: expert.id, created: outcome.created ?? 0 });
        } else {
          await commitMutations(projectId, [{
            op: 'event.record',
            type: 'expert/reviewed',
            data: {
              expertId: expert.id,
              runId: record.id,
              verdict: record.output?.verdict ?? null,
              reason: record.output?.reason ?? null,
              pruneSuggestions: record.output?.pruneSuggestions ?? [],
            },
          }], { causeId: `expert-review:${record.id}` });
          cycle.expertReviews = [...(cycle.expertReviews ?? []), {
            expertId: expert.id, runId: record.id, verdict: record.output?.verdict ?? null,
          }];
          await saveRun(projectId, record, 'run/updated', { expertId: expert.id });
        }
      } catch (error) {
        outcome = { expertId: expert.id, status: 'failed', error: error instanceof Error ? error.message : String(error) };
        cycle.errors.push(`expert ${expert.id}: ${outcome.error}`);
      }
      cycle.expertActivations.push(outcome);
    }
  }

  return { hierarchyMode, hierarchySummary, sweepDueHighReviews, runHierarchyPass, runExpertPass };
}
