import { LabError } from '../git-engine.js';
import { normalizePriority } from '../kernel/priority.js';
import { rejection } from '../kernel/errors.js';
import { actorForSession, actorFromToolExecution } from '../kernel/policy.js';
import { highReviewResolution, validateHighReviewRationale } from '../high-review.js';
import { actorKeyOf, publicView, sameActor } from '../kernel/actors.js';
import { basisFor, createIntent, intentId, intentMutation } from '../kernel/intent.js';
import { IRREVERSIBLE_ACTIONS } from '../kernel/claims.js';
import { chiefPolicy, validateChiefDecision } from '../experts/hierarchy.js';
import { holdsResources, sandboxAdmissionBlock } from '../sandbox-state.js';
import { actorFromDisputeExecution, resolvePriorityTarget, checkDeferredQuota } from './config.js';

const TERMINAL_NODE_STATUSES = new Set(['completed', 'failed', 'cancelled', 'conflict']);

export function createReview({
  requireProject, commitMutations, requireNode, statusFacts, curator, appealActionOf,
  expectedScopeKind, listDisputes, classBudgetReport, store, kernel, runtime = null, deferredReservations = null,
  }) {

  const withProjectLock = (projectId, fn) => (typeof store?.withProjectLock === 'function'
    ? store.withProjectLock(projectId, fn)
    : fn());

  async function commitKernel(projectId, spec) {
    if (store?.isProjectLocked?.(projectId) === true && typeof kernel.executor.commitLocked === 'function') {
      return typeof store.withWritePermit === 'function'
        ? store.withWritePermit(() => kernel.executor.commitLocked(projectId, spec))
        : kernel.executor.commitLocked(projectId, spec);
    }
    return kernel.executor.commit(projectId, spec);
  }

  function nodeHoldsLiveWork(node) {
    if (!node || typeof node !== 'object') return false;
    return Boolean(
      node.status === 'running'
      || holdsResources(node)
      || node.claim
      || node.admission
      || node.hostBudgetReservation
      || node.lease
      || node.resourceWait
      || sandboxAdmissionBlock(node),
    );
  }

  async function releaseQueuedReservation(projectId, nodeId) {
    if (typeof runtime?.cancelQueued === 'function') {
      await runtime.cancelQueued(projectId, nodeId);
    } else if (typeof runtime?.releaseQueued === 'function') {
      await runtime.releaseQueued(projectId, nodeId);
    }
  }


  /** Deterministic Stage-5 retrospective built from durable events/nodes. */
  function retrospectiveOf(project, rawNodes, now) {
    const nodes = (Array.isArray(rawNodes) ? rawNodes : []).filter((node) => node?.kind !== 'gpu_job');
    const completed = nodes.filter((node) => node.status === 'completed');
    const failed = nodes.filter((node) => node.status === 'failed');
    const cancelled = nodes.filter((node) => node.status === 'cancelled');
    const preempted = nodes.filter((node) => Boolean(node.preemption));
    const durations = completed
      .map((node) => Number(node.timestamps?.completedAt) - Number(node.timestamps?.startedAt))
      .filter((value) => Number.isFinite(value) && value >= 0);
    const failureStages = new Map();
    const failureMessages = new Map();
    for (const node of failed) {
      const stage = typeof node.error?.stage === 'string' ? node.error.stage : 'unknown';
      failureStages.set(stage, (failureStages.get(stage) ?? 0) + 1);
      const message = typeof node.error?.message === 'string' ? node.error.message.slice(0, 180) : 'unknown failure';
      failureMessages.set(message, (failureMessages.get(message) ?? 0) + 1);
    }
    const disputes = listDisputes(project.id, { limit: 500 }).disputes;
    const resolved = disputes.filter((row) => row.status === 'resolved');
    const classReport = classBudgetReport(project.id).classes;
    const started = nodes.filter((node) => Number.isFinite(Number(node.timestamps?.startedAt)));
    const wallClockMs = started.length === 0
      ? 0
      : Math.max(0, now - Math.min(...started.map((node) => Number(node.timestamps.startedAt))));
    return {
      id: `retro-${project.id}-${now}`,
      projectId: project.id,
      generatedAt: now,
      projectRevision: project.revision ?? 0,
      window: { wallClockMs, firstStartAt: started.length ? Math.min(...started.map((node) => Number(node.timestamps.startedAt))) : null },
      counts: {
        nodes: nodes.length,
        completed: completed.length,
        failed: failed.length,
        cancelled: cancelled.length,
        preempted: preempted.length,
        running: nodes.filter((node) => node.status === 'running').length,
        planned: nodes.filter((node) => ['planned', 'proposed', 'deferred'].includes(node.status)).length,
      },
      throughputPerHour: wallClockMs > 0 ? Number(((completed.length * 3_600_000) / wallClockMs).toFixed(2)) : null,
      durationMs: { avg: durations.length ? Math.round(durations.reduce((sum, value) => sum + value, 0) / durations.length) : null, max: durations.length ? Math.max(...durations) : null },
      failureStages: [...failureStages.entries()].sort((a, b) => b[1] - a[1]).map(([stage, count]) => ({ stage, count })),
      failureMessages: [...failureMessages.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([message, count]) => ({ message, count })),
      preemptions: preempted.map((node) => ({
        nodeId: node.id,
        forNodeId: node.preemption?.forNodeId ?? null,
        at: node.preemption?.at ?? null,
        appeal: node.preemption?.appeal?.status ?? null,
      })),
      disputes: {
        total: disputes.length,
        resolved: resolved.length,
        upheld: resolved.filter((row) => row.resolution === 'upheld').length,
        rejected: resolved.filter((row) => row.resolution === 'rejected').length,
        withdrawn: disputes.filter((row) => row.status === 'withdrawn').length,
        pending: disputes.filter((row) => row.status === 'pending').length,
        timedOut: resolved.filter((row) => row.resolutionReason === 'timeout_default' || row.defaultApplied === true).length,
      },
      predictions: {
        total: nodes.filter((node) => node.expectedOutcome).length,
        calibrated: nodes.filter((node) => node.expectedOutcome?.calibration === 'calibrated').length,
        directionOff: nodes.filter((node) => node.expectedOutcome?.calibration === 'direction_off').length,
        magnitudeOff: nodes.filter((node) => node.expectedOutcome?.calibration === 'magnitude_off').length,
        missingMetric: nodes.filter((node) => node.expectedOutcome?.calibration === 'missing_metric').length,
        retroOpen: nodes.filter((node) => node.expectedOutcome?.retroOpen).length,
        errors: nodes
          .filter((node) => node.expectedOutcome?.retroOpen)
          .slice(-10)
          .map((node) => ({
            nodeId: node.id,
            title: node.title,
            expected: node.expected ?? null,
            actual: node.expectedOutcome?.actual ?? null,
            delta: node.expectedOutcome?.delta ?? null,
            reason: node.expectedOutcome?.reason ?? null,
          })),
      },
      classBudgets: classReport,
    };
  }

  async function generateRetrospective(projectId, input = {}, exec = null) {
    const project = requireProject(projectId);
    const actor = actorFromDisputeExecution(exec) ?? actorForSession({ sessionId: 'operator' });
    const now = Date.now();
    const retrospective = retrospectiveOf(project, store.listNodes(projectId), now);
    const commit = await commitMutations(projectId, [{
      op: 'event.record',
      type: 'retrospective/generated',
      data: { retrospective, title: typeof input.title === 'string' ? input.title.slice(0, 200) : null },
    }], { actor, causeId: `retrospective:${projectId}:${now}` });
    const event = commit.events?.[0] ?? null;
    return publicView({ ok: true, projectId, retrospective, event: event ? { seq: event.seq, type: event.type } : null });
  }

  function listRetrospectives(projectId, { limit = 20 } = {}) {
    const project = requireProject(projectId);
    const size = Number.isFinite(limit) ? Math.max(1, Math.min(100, Math.trunc(limit))) : 20;
    const rows = store.queryEvents(projectId, { types: ['retrospective/generated'], limit: size, order: 'desc' })
      .reverse()
      .map((event) => ({
        seq: event.seq,
        at: event.at,
        title: event.data?.title ?? null,
        retrospective: event.data?.retrospective ?? null,
      }));
    return publicView({ ok: true, projectId, revision: project.revision ?? 0, retrospectives: rows });
  }

  /**
   * Resolve an appeal. This is deliberately distinct from a generic withdraw:
   * the record names the resolver and the reason, and the status becomes
   * `resolved`, so an audit can tell an appeal that was heard from one that
   * simply expired. Only a human or the chief can resolve an appeal.
   */
  async function resolveAppeal(projectId, intentId, input = {}, exec = null) {
    const project = requireProject(projectId);
    if (!kernel?.executor) return rejection('internal_error', 'kernel executor is not wired');
    const intent = (Array.isArray(project.intents) ? project.intents : []).find((candidate) => candidate.id === intentId);
    if (!intent) return rejection('intent_not_found', `unknown intent: ${intentId}`);
    // Both halves of the appeal register must agree. Checking only `kind`
    // would let a malformed record borrow the appeal path.
    if (intent.kind !== 'appeal' || intent.claim?.action !== 'appeal') {
      return rejection('intent_action_mismatch', `intent ${intentId} is not a valid appeal record`);
    }
    const scopeAction = appealActionOf(intent.claim);
    if (!scopeAction || !IRREVERSIBLE_ACTIONS.includes(scopeAction)) {
      return rejection('appeal_target_mismatch', `appeal ${intentId} does not name an exact target and irreversible action`);
    }
    if (expectedScopeKind(scopeAction) === 'project') {
      if (intent.target?.nodeId || intent.target?.projectId !== projectId) {
        return rejection('appeal_target_mismatch', `delete_project appeal ${intentId} is not scoped to this project`);
      }
    } else {
      if (!intent.target?.nodeId || intent.target?.projectId) {
        return rejection('appeal_target_mismatch', `appeal ${intentId} does not name an exact node target`);
      }
      if (!store.getNode(projectId, intent.target.nodeId)) {
        return rejection('node_not_found', `appeal ${intentId} targets unknown node ${intent.target.nodeId}`);
      }
    }
    let actor;
    try {
      actor = actorFromDisputeExecution(exec);
    } catch (error) {
      return rejection(error?.code ?? 'caller_supplied_actor_key', error?.message ?? String(error));
    }
    if (!actor) return rejection('actor_required', 'resolveAppeal requires an authenticated actor; an absent exec is not the operator');
    if (actor.kind !== 'human' && actor.kind !== 'system' && actor.preset !== 'lab-chief') {
      return rejection('forbidden_action', 'only a human or the chief may resolve an appeal');
    }
    if (intent.status !== 'pending' && intent.status !== 'withdrawn') {
      return rejection('intent_not_pending', `appeal ${intentId} is already ${intent.status}`);
    }
    // A pending appeal still expires, but a withdrawn appeal does not: its TTL
    // cannot turn silence into permission. It needs an explicit hearing.
    if (intent.status === 'pending' && Number.isFinite(intent.expiresAt) && intent.expiresAt <= Date.now()) {
      return rejection('appeal_expired', `appeal ${intentId} expired before it was resolved`);
    }
    // Separation of powers: the actor who raised an appeal cannot also decide
    // it. This is by opaque actorKey, not by role, so a chief cannot self-certify.
    // A keyed actor and an unkeyed legacy raiser are not comparable; fail closed
    // instead of treating "not provably equal" as a different person.
    if (Boolean(actorKeyOf(intent.actor)) !== Boolean(actorKeyOf(actor))) {
      return rejection('forbidden_action', 'appeal raiser and resolver have incomparable actor identities');
    }
    if (sameActor(intent.actor, actor)) {
      return rejection('appeal_self_resolution', 'the actor who raised an appeal cannot resolve it; a different human or the chief must decide');
    }
    let commit;
    try {
      commit = await commitMutations(projectId, [{
        op: 'intent.withdraw',
        intentId,
        expectedStatus: intent.status,
        expectedRevision: project.revision ?? 0,
        resolve: true,
        actor,
        resolution: typeof input?.resolution === 'string' ? input.resolution : 'upheld',
        reason: typeof input?.reason === 'string' ? input.reason : 'appeal resolved by operator',
      }], { actor, causeId: `appeal-resolve:${intentId}` });
    } catch (error) {
      if (error instanceof LabError) return rejection(error.code, error.message);
      throw error;
    }
    if (commit.ok !== true) return rejection(commit.code ?? 'internal_error', commit.message ?? 'appeal resolution failed');
    const fresh = store.getProject(projectId)?.intents?.find((candidate) => candidate.id === intentId) ?? null;
    return { ok: true, projectId, intent: fresh };
  }

  /** Withdraw a pending judgement (curator nomination or stale proposal). */
  async function withdrawIntent(projectId, intentId, input = {}, exec = null) {
    const project = requireProject(projectId);
    if (!kernel?.executor) return rejection('internal_error', 'kernel executor is not wired');
    const intent = (Array.isArray(project.intents) ? project.intents : []).find((candidate) => candidate.id === intentId);
    if (!intent) return rejection('intent_not_found', `unknown intent: ${intentId}`);
    if (intent.status === 'withdrawn') return { ok: true, projectId, intent, alreadyWithdrawn: true };
    if (intent.status === 'resolved') return rejection('intent_not_pending', `intent ${intentId} is already resolved`);
    let actor;
    try {
      actor = actorFromDisputeExecution(exec);
    } catch (error) {
      return rejection(error?.code ?? 'caller_supplied_actor_key', error?.message ?? String(error));
    }
    if (!actor) return rejection('actor_required', 'withdrawIntent requires an authenticated actor; an absent exec is not the operator');
    const appeal = intent.kind === 'appeal';
    // Withdrawal is not a hearing and it does not remove the block: a
    // withdrawn appeal remains `appeal_not_resolved` until an explicit
    // resolution by another actor. An expert may withdraw only the appeal it
    // raised; a different expert cannot silence someone else's objection.
    if (appeal && actor.kind === 'expert' && actor.preset !== 'lab-chief') {
      if (Boolean(actorKeyOf(intent.actor)) !== Boolean(actorKeyOf(actor))) {
        return rejection('forbidden_action', 'appeal raiser and withdrawer have incomparable actor identities');
      }
      if (!sameActor(intent.actor, actor)) {
        return rejection('forbidden_action', 'an expert may withdraw only its own appeal; a human or the chief may withdraw another actor\'s appeal');
      }
    }
    // Withdrawal is not a hearing: it must not write `resolved`, `resolvedBy`
    // or `resolution`, and it cannot be used by an expert to impersonate the
    // resolver role. The TTL never turns the withdrawal into permission.
    let commit;
    try {
      commit = await commitMutations(projectId, [{
        op: 'intent.withdraw',
        intentId,
        expectedStatus: intent.status,
        expectedRevision: project.revision ?? 0,
        actor,
        reason: typeof input?.reason === 'string' ? input.reason : 'withdrawn by operator',
      }], { actor, causeId: `intent-withdraw:${intentId}` });
    } catch (error) {
      if (error instanceof LabError) return rejection(error.code, error.message);
      throw error;
    }
    if (commit.ok !== true) return rejection(commit.code ?? 'internal_error', commit.message ?? 'intent withdraw failed');
    const fresh = store.getProject(projectId)?.intents?.find((candidate) => candidate.id === intentId) ?? null;
    return { ok: true, projectId, intent: fresh };
  }

  /** Human reset for the curator's false-close breaker (production path). */
  function resetCurator() {
    return { ok: true, ...curator.reset() };
  }

  /**
   * B14: resolve one pending high-review window. The chief (or a human owner)
   * can defer/withdraw, or keep with at least one verified raw-data pointer.
   * The node was already materialized as p2, so the normal path is optimistic.
   */
  async function resolveHighReview(projectId, nodeId, input = {}, exec = null) {
    const initialProject = requireProject(projectId);
    const initialNode = requireNode(projectId, nodeId);
    if (!initialNode.pendingHighReview) return rejection('no_pending_high_review', `node ${nodeId} has no pending high review`, { nodeId });
    const actor = exec && (exec.kind || exec.agent) ? actorFromToolExecution(exec) : null;
    if (!actor) return rejection('actor_required', 'high-review resolution requires an actor');
    const chief = chiefPolicy(initialProject);
    // A Host policy (the duplicate/overlap/high-review guards) resolves with a
    // system actor. It is an automatic decision, not a human one; the event and
    // cancelReason therefore carry `system:<policyName>` rather than a session id.
    if (!(actor.kind === 'human' || actor.kind === 'system' || actor.id === chief.chiefId || actor.preset === chief.chiefId || actor.kind === 'chief')) {
      return rejection('forbidden_action', 'only the chief, a human owner, or a Host high-review policy may resolve a high review', { chiefId: chief.chiefId });
    }
    const action = input?.action;
    if (!['defer', 'withdraw', 'keep'].includes(action)) {
      return rejection('bad_request', 'action must be defer, withdraw or keep');
    }
    const rationaleError = validateHighReviewRationale(input, actor);
    if (rationaleError) return rejection(rationaleError.code, rationaleError.message, { resolvedBy: rationaleError.resolvedBy });

    let stoppedByRuntime = false;
    let shouldReleaseQueued = false;
    let finalResponse = null;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const outcome = await withProjectLock(projectId, async () => {
        const project = requireProject(projectId);
        const node = requireNode(projectId, nodeId);
        if (!node.pendingHighReview) {
          return { done: true, response: rejection('no_pending_high_review', `node ${nodeId} has no pending high review`, { nodeId }) };
        }
        if (action === 'defer' && node.status !== 'planned' && node.status !== 'proposed') {
          return {
            done: true,
            response: rejection(
              'priority_frozen',
              `node ${nodeId} is ${node.status}; high-review defer only applies while planned or proposed`,
              { nodeId, status: node.status },
            ),
          };
        }
        if (action === 'withdraw') {
          if (!stoppedByRuntime && TERMINAL_NODE_STATUSES.has(node.status)) {
            return {
              done: true,
              response: rejection(
                'node_already_terminal',
                `node ${nodeId} is already ${node.status} and cannot be withdrawn`,
                { nodeId, status: node.status },
              ),
            };
          }
          if (stoppedByRuntime) {
            if (nodeHoldsLiveWork(node)) {
              return {
                done: true,
                response: rejection(
                  'cleanup_unconfirmed',
                  `node ${nodeId} still holds live work or resources (status=${node.status}) after runtime.cancel`,
                  { nodeId, status: node.status },
                ),
              };
            }
            if (node.status !== 'cancelled') {
              return {
                done: true,
                response: rejection(
                  'node_already_terminal',
                  `node ${nodeId} settled as ${node.status} and cannot be overwritten to cancelled`,
                  { nodeId, status: node.status },
                ),
              };
            }
          }
          if (!stoppedByRuntime && nodeHoldsLiveWork(node)) {
            return { done: false, needsRuntimeStop: true };
          }
        }

        const decision = {
          action,
          reasonCode: typeof input?.reasonCode === 'string' ? input.reasonCode : null,
          verifiedEvidence: Array.isArray(input?.verifiedEvidence) ? input.verifiedEvidence : [],
          evidenceChain: Array.isArray(input?.evidenceChain) ? input.evidenceChain : node.pendingHighReview.evidenceChain ?? [],
        };
        if (action === 'keep') {
          const errors = validateChiefDecision(decision, store.listNodes(projectId));
          if (errors.length > 0) {
            return { done: true, response: rejection('invalid_high_review', errors.join('; '), { errors }) };
          }
        }
        const now = Date.now();
        const provenance = highReviewResolution({
          action,
          reasonCode: decision.reasonCode,
          rationale: input?.rationale ?? input?.reason,
          actor,
          rule: input?.rule ?? input?.policy,
          ruleName: input?.ruleName ?? input?.policyName,
          policyName: input?.policyName,
          whyNotDefer: input?.whyNotDefer,
          at: now,
        });
        const next = structuredClone(node);
        next.pendingHighReview = null;
        next.highReview = {
          ...(node.highReview ?? {}),
          decision: action,
          status: action === 'defer' ? 'deferred' : action === 'withdraw' ? 'withdrawn' : 'kept',
          resolvedAt: now,
          resolvedBy: { kind: actor.kind, id: actor.id },
          resolvedByRef: provenance.resolvedBy,
          reasonCode: provenance.reasonCode,
          rationale: provenance.rationale,
          ...(provenance.rule ? { rule: provenance.rule } : {}),
          evidenceChain: decision.evidenceChain,
        };
        if (action === 'defer') {
          next.priority = { ...(next.priority ?? {}), class: 'deferred', by: actor.id, reason: `high-review veto: defer (${provenance.reasonCode})`, at: now };
          if (node.status === 'planned' && (node.resourceWait || node.hostBudgetReservation)) shouldReleaseQueued = true;
        }
        if (action === 'withdraw') {
          next.status = 'cancelled';
          next.cancelledAt = now;
          next.cancelledBy = { kind: actor.kind, id: actor.id };
          next.cancelReason = provenance.cancelReason;
          next.cancelReasonText = provenance.cancelReasonText;
        }
        if (action === 'keep') next.ratifiedBy = chief.chiefId;
        const commit = await commitKernel(projectId, {
          actor,
          basis: node.rev ?? 0,
          expectedProjectRevision: project.revision ?? 0,
          mutations: [{
            op: 'node.put',
            node: next,
            eventType: 'node/high_review_resolved',
            eventData: {
              decision: action,
              reasonCode: provenance.reasonCode,
              rationale: provenance.rationale,
              resolvedBy: provenance.resolvedBy,
              resolvedByActor: provenance.resolvedByActor,
              ...(provenance.rule ? { rule: provenance.rule } : {}),
              ...(next.cancelReason ? { cancelReason: next.cancelReason } : {}),
            },
          }],
          causeId: `high-review:${nodeId}:${action}`,
        });
        if (commit.ok !== true) {
          return { done: true, response: rejection(commit.code ?? 'internal_error', commit.message ?? 'high review commit failed') };
        }
        return {
          done: true,
          response: { ok: true, projectId, nodeId, decision: action, node: store.getNode(projectId, nodeId), event: commit.events?.[0] ?? null },
        };
      });

      if (outcome.done) {
        finalResponse = outcome.response;
        break;
      }
      if (outcome.needsRuntimeStop) {
        if (typeof runtime?.cancel !== 'function') {
          return rejection('unavailable', `cannot withdraw running or resource-holding node ${nodeId} without runtime.cancel`, { nodeId });
        }
        try {
          await runtime.cancel(projectId, nodeId, { causeId: `high-review:${nodeId}:withdraw` });
        } catch (error) {
          return rejection(error?.code ?? 'cancel_failed', error instanceof Error ? error.message : String(error), { nodeId });
        }
        stoppedByRuntime = true;
      }
    }

    if (shouldReleaseQueued) {
      await releaseQueuedReservation(projectId, nodeId);
    }
    return finalResponse ?? rejection('stale_basis', `node ${nodeId} changed state while resolving high review`, { nodeId });
  }

  /** B14: timeout keeps the optimistic node but records it as unreviewed. */
  async function sweepHighReviews(projectId, now = Date.now()) {
    requireProject(projectId);
    const dueIds = store.listNodes(projectId)
      .filter((node) => node.pendingHighReview && Number(node.pendingHighReview.deadlineAt) > 0 && Number(node.pendingHighReview.deadlineAt) <= now)
      .map((node) => node.id);
    const resolved = [];
    for (const nodeId of dueIds) {
      const ok = await withProjectLock(projectId, async () => {
        const project = store.getProject(projectId);
        const node = store.getNode(projectId, nodeId);
        if (!project || !node?.pendingHighReview) return false;
        const deadlineAt = Number(node.pendingHighReview.deadlineAt);
        if (!(deadlineAt > 0 && deadlineAt <= now)) return false;
        const next = structuredClone(node);
        next.pendingHighReview = null;
        next.highReview = {
          ...(node.highReview ?? {}),
          status: 'unreviewed',
          resolvedAt: now,
          resolvedBy: { kind: 'system', id: 'high-review-sweeper' },
          resolvedByRef: 'system:high-review-sweeper',
          reasonCode: 'window_timeout',
        };
        const commit = await commitKernel(projectId, {
          actor: { kind: 'system', id: 'high-review-sweeper' },
          basis: node.rev ?? 0,
          expectedProjectRevision: project.revision ?? 0,
          mutations: [{ op: 'node.put', node: next, eventType: 'node/high_review_unreviewed', eventData: { deadlineAt, reasonCode: 'window_timeout', resolvedBy: 'system:high-review-sweeper' } }],
          causeId: `high-review:${node.id}:timeout`,
        });
        return commit.ok === true;
      });
      if (ok) resolved.push(nodeId);
    }
    return { ok: true, projectId, resolved };
  }

  async function setNodePriority(projectId, nodeId, input, actor = null) {
    const classes = ['p0', 'p1', 'p2', 'p3', 'deferred'];
    const nestedPriority = input?.priority && typeof input.priority === 'object' ? input.priority : {};
    const requestedClass = input?.class ?? nestedPriority.class;
    if (requestedClass !== undefined && !classes.includes(requestedClass)) {
      return rejection('bad_request', `priority.class must be one of ${classes.join(', ')}`);
    }
    if (!kernel?.executor) return rejection('internal_error', 'kernel executor is not wired');
    // Attribute the commit to the real caller. HTTP/UI passes no actor and is
    // the human operator; a tool call passes its DSH session actor, so a
    // `lab-chat` change is never recorded as a human intervention.
    const commitActor = actor ?? { kind: 'human', id: 'operator' };
    const requestedScore = Number.isFinite(input?.score) ? input.score : (Number.isFinite(nestedPriority.score) ? nestedPriority.score : undefined);
    const priority = {
      ...(requestedClass !== undefined ? { class: requestedClass } : {}),
      ...(requestedScore !== undefined ? { score: requestedScore } : {}),
      reason: typeof input?.reason === 'string' && input.reason.trim() ? input.reason.trim().slice(0, 500) : 'manual priority change',
    };

    // Recover, check status + deferred quota, and commit atomically under the
    // project lock so concurrent deferred calls cannot exceed maxDeferred.
    // Release of queued reservations stays outside the lock.
    const locked = await withProjectLock(projectId, async () => {
      await kernel.executor.ensureRecoveredLocked?.(projectId);
      const project = requireProject(projectId);
      const node = requireNode(projectId, nodeId);
      // Priority is a pre-run scheduling hint. Once a node is running or terminal
      // the dispatch order no longer means anything, and silently accepting the
      // write would fake an intervention that cannot happen (B7).
      if (node.status !== 'planned' && node.status !== 'proposed') {
        return {
          rejected: rejection(
            'priority_frozen',
            `node ${nodeId} is ${node.status}; priority can only change while planned or proposed`,
            { status: node.status },
          ),
        };
      }
      // Q5: pruning is a separate quota. Without this check a project could
      // accumulate unbounded deferred nodes while maxNodes never moved.
      const { before, after: targetPriority } = resolvePriorityTarget(node.priority, priority);
      const quota = checkDeferredQuota(project, store.listNodes(projectId), before, targetPriority, deferredReservations?.count(projectId) ?? 0);
      if (!quota.ok) {
        return {
          rejected: rejection(quota.code, quota.message, { maxDeferred: quota.maxDeferred, deferred: quota.deferred }),
        };
      }
      const judgement = createIntent({
        id: intentId('priority', project.revision + 1, commitActor.id),
        kind: 'priority',
        actor: commitActor,
        claim: { action: 'set_priority', from: before, to: targetPriority, reason: priority.reason },
        basis: basisFor(project.revision, store.listNodes(projectId).length),
        target: { nodeId },
        rationale: priority.reason,
      });
      // G1/B7: the only write path is the kernel executor, so the change is an
      // event-sourced commit (same invariant as dispatch and node edits).
      const commit = await commitKernel(projectId, {
        actor: commitActor,
        mutations: [{ op: 'node.setPriority', nodeId, priority }, intentMutation(judgement)],
        causeId: `intent:${judgement.id}`,
      });
      if (commit.ok !== true) {
        return { rejected: rejection(commit.code ?? 'internal_error', commit.message ?? 'priority update failed') };
      }
      const fresh = store.getNode(projectId, nodeId);
      const after = normalizePriority(fresh?.priority ?? priority);
      const shouldReleaseQueued = after.class === 'deferred'
        && Boolean(fresh?.resourceWait || fresh?.hostBudgetReservation || node.resourceWait || node.hostBudgetReservation);
      return {
        rejected: null,
        fresh,
        before,
        after,
        shouldReleaseQueued,
        revision: store.getProject(projectId)?.revision ?? project.revision,
        event: commit.events?.[0] ? { seq: commit.events[0].seq, type: commit.events[0].type } : null,
      };
    });

    if (locked.rejected) return locked.rejected;
    if (locked.shouldReleaseQueued) {
      await releaseQueuedReservation(projectId, nodeId);
    }
    return {
      ok: true,
      nodeId,
      node: locked.fresh ?? null,
      revision: locked.revision,
      before: locked.before,
      after: locked.after,
      event: locked.event,
      effect: locked.after.class === 'p0'
        ? 'The next dispatch tick will consider this node first.'
        : 'The node keeps its place; runnable ordering updates on the next tick.',
      nextToStart: (await statusFacts(projectId)).nextToStart.slice(0, 3),
    };
  }
  return {
  generateRetrospective, listRetrospectives, resolveAppeal, withdrawIntent, resetCurator,
  resolveHighReview, sweepHighReviews, setNodePriority,
  };
}
