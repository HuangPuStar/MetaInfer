import { LabError } from '../git-engine.js';
import { rejection } from '../kernel/errors.js';
import { PRIORITY_CLASSES, classBudgetOf } from '../dispatch/reservation.js';
import { DISPUTE_CLASS_MAP, DISPUTE_DEFAULT_ACTION, createDisputeRecord, disputeActorVerdict, disputeAuthorityVerdict, effectiveDispute, expireDisputeRecord, reopenDisputeRecord, resolveDisputeRecord } from '../kernel/disputes.js';
import { actorForSession, actorFromToolExecution } from '../kernel/policy.js';
import { actorKeyOf, hasActorIdentity, isIssuedActorKey, publicView, sameActor } from '../kernel/actors.js';
import { ESCALATION_REASON_CODES, INTENT_KINDS, INTENT_TTL_MS, basisFor, createIntent, detectIntentConflicts, intentBasis, intentId, intentMutation } from '../kernel/intent.js';
import { ACTION_VERIFICATION, IRREVERSIBLE_ACTIONS, citationErrorRate, citationTier, gateClaimAction, verifyClaims } from '../kernel/claims.js';
import { text, actorFromDisputeExecution } from './config.js';

export function createGovernance({ requireProject, commitMutations, store, kernel, notifier = null }) {


  /**
   * The Host-side appeal window starts when the appeal record was opened. It
   * is intentionally not read from the request: a caller can neither shorten
   * nor extend a cooling-off period, and a withdrawal does not erase the fact
   * that the target was appealed during this window.
   */
  function appealActionOf(claim, input = null) {
    const candidates = [
      claim?.targetAction,
      claim?.actionOnTarget,
      claim?.forAction,
      claim?.actionToAuthorize,
      claim?.authorizedAction,
      claim?.target && typeof claim.target === 'object' ? claim.target.action : null,
      claim?.authorization && typeof claim.authorization === 'object' ? claim.authorization.action : null,
      claim?.authorizes && typeof claim.authorizes === 'object' ? claim.authorizes.action : null,
      claim?.scope && typeof claim.scope === 'object' ? claim.scope.action : null,
      input?.targetAction,
      input?.actionOnTarget,
      input?.target && typeof input.target === 'object' ? input.target.action : null,
      input?.action,
    ];
    return candidates.find((value) => typeof value === 'string' && value.length > 0) ?? null;
  }

  /**
   * The one scope shape an irreversible action accepts. A project-wide action
   * is authorized by the project id, never by a node; a node action is
   * authorized by the node id, never by the project id.
   */
  function expectedScopeKind(action) {
    return action === 'delete_project' ? 'project' : 'node';
  }

  function appealState(project, target, action, actor, now = Date.now()) {
    const expectedKind = expectedScopeKind(action);
    const requestedKey = expectedKind === 'project'
      ? (target?.projectId && !target?.nodeId ? `project:${target.projectId}` : null)
      : (target?.nodeId && !target?.projectId ? `node:${target.nodeId}` : null);
    const records = (Array.isArray(project.intents) ? project.intents : [])
      .filter((candidate) => candidate?.kind === 'appeal' && candidate?.claim?.action === 'appeal')
      .map((intent) => {
        // `expiresAt` is written by createIntent on the Host; `at` is the
        // opened timestamp and is the fallback for legacy records. Neither is
        // accepted from the request.
        const openedAt = Number.isFinite(intent.at) ? intent.at : null;
        const expiresAt = Number.isFinite(intent.expiresAt) ? intent.expiresAt : null;
        const targetProjectId = typeof intent.target?.projectId === 'string' && intent.target.projectId
          ? intent.target.projectId
          : null;
        const targetNodeId = typeof intent.target?.nodeId === 'string' && intent.target.nodeId
          ? intent.target.nodeId
          : null;
        const targetAction = appealActionOf(intent.claim);
        const recordKind = targetAction ? expectedScopeKind(targetAction) : null;
        const key = recordKind === 'project'
          ? (targetProjectId && !targetNodeId ? `project:${targetProjectId}` : null)
          : (recordKind === 'node' && targetNodeId && !targetProjectId ? `node:${targetNodeId}` : null);
        return {
          intent,
          key,
          targetProjectId,
          targetNodeId,
          targetAction,
          until: expiresAt !== null ? expiresAt : (openedAt !== null ? openedAt + INTENT_TTL_MS : null),
        };
      });
    const scoped = records.filter((row) => row.key !== null && row.targetAction !== null);
    const malformed = records.length !== scoped.length;
    // Exact target+action for every state. A pending/withdrawn objection to
    // prune must not block cancellation of the same node (and vice versa):
    // those are different operations with different authorization.
    const exactRows = scoped.filter((row) => row.key === requestedKey && row.targetAction === action);
    const pending = exactRows.some((row) => row.intent.status === 'pending' && row.until !== null && row.until > now);
    // A withdrawn appeal is not a hearing and does not become permission when
    // the original TTL passes. It stays unresolved until a different actor
    // writes an explicit resolution.
    const unresolved = exactRows.some((row) => row.intent.status === 'withdrawn');
    const windowed = exactRows.filter((row) => row.until !== null && (row.intent.status === 'resolved' || row.intent.status === 'pending'));
    const exactResolved = exactRows.some((row) => row.intent.status === 'resolved');
    // Any resolved appeal that is not exactly this target+action is a
    // differently-scoped record, not a wildcard authorization.
    const foreignResolved = scoped.some((row) => row.intent.status === 'resolved'
      && (row.key !== requestedKey || row.targetAction !== action));
    const targetMismatch = requestedKey === null || malformed || (foreignResolved && !exactResolved);
    const confirmation = exactRows.find((row) => {
      if (row.intent.status !== 'resolved') return false;
      // A resolution that rejects the objection is not a confirmation to
      // execute. Only the affirmative resolution opens the human gate.
      if (row.intent.resolution !== 'upheld') return false;
      const by = row.intent.resolvedBy;
      if (!by || (by.kind !== 'human' && by.kind !== 'system')) return false;
      // Raiser, requester and resolver are three distinct actors. Identity is
      // the opaque actorKey; display ids only participate for legacy records
      // that predate keys (and then only by exact-byte equality).
      if (!hasActorIdentity(actor) || !hasActorIdentity(row.intent.actor) || !hasActorIdentity(by)) return false;
      // A keyed identity and an unkeyed legacy identity cannot be compared
      // soundly. If any of the three has a key, require all three to have one;
      // mixing them must not turn "not provably equal" into "distinct".
      const resolverKey = actorKeyOf(by);
      const raiserKey = actorKeyOf(row.intent.actor);
      const requesterKey = actorKeyOf(actor);
      // Irreversible confirmation requires three Host-issued identities. A
      // legacy/forged key that was stripped on load is unkeyed and falls back
      // to exact-id equality for read-only comparison only; it can never open
      // the human confirmation gate.
      if (![resolverKey, raiserKey, requesterKey].every(isIssuedActorKey)) return false;
      const identities = [resolverKey, raiserKey, requesterKey];
      if (identities.some(Boolean) && !identities.every(Boolean)) return false;
      if (sameActor(by, actor)) return false;
      if (sameActor(by, row.intent.actor)) return false;
      if (sameActor(row.intent.actor, actor)) return false;
      return true;
    });
    // The same unresolved predicate gates both outcomes: while any withdrawn
    // appeal remains unresolved, neither a positive window nor a resolution
    // from another appeal can let the action through.
    const hasWindow = !unresolved && !targetMismatch && windowed.length > 0;
    return {
      pending,
      unresolved,
      targetMismatch,
      scopeInvalid: requestedKey === null,
      // A corrupt/legacy appeal without a Host timestamp cannot grant a
      // window; and a withdrawn appeal has no window until it is resolved.
      hasWindow,
      until: hasWindow ? Math.max(...windowed.map((row) => row.until ?? 0)) : null,
      humanConfirmation: confirmation && !targetMismatch
        ? { appealId: confirmation.intent.id, by: confirmation.intent.resolvedBy }
        : null,
    };
  }

  function claimStats(project, actorId) {
    const row = project?.claimStats?.[actorId];
    return {
      total: Number.isInteger(row?.total) ? row.total : 0,
      failed: Number.isInteger(row?.failed) ? row.failed : 0,
    };
  }

  function toolActionScope(toolAction) {
    if (toolAction === 'delete_project') return 'delete_project';
    if (toolAction === 'cancel_node') return 'cancel_running';
    return null;
  }

  /**
   * Re-run the complete claim/appeal/human gate at the destructive handler.
   * `submitIntent` is a record of a decision, not the execution path; a
   * transport that deletes or cancels must not be able to skip this.
   */
  async function authorizeIrreversibleTool(projectId, toolAction, input = {}, exec = null) {
    const project = requireProject(projectId);
    const action = toolActionScope(toolAction);
    if (!action) throw new LabError('unknown_action', `unknown irreversible handler: ${toolAction}`, 400);
    const actor = actorFromDisputeExecution(exec);
    if (!actor) throw new LabError('actor_required', 'irreversible actions require an authenticated actor');
    let target;
    if (action === 'delete_project') {
      // Project-wide action: the authorization scope is the project id. A
      // node id here is a scope confusion, not an alias for the project.
      if (input?.nodeId !== undefined && input?.nodeId !== null) {
        throw new LabError('appeal_target_mismatch', 'delete_project is project-scoped and does not accept a nodeId', 400);
      }
      target = { projectId };
    } else {
      const nodeId = text(input?.nodeId, 'nodeId', { required: true });
      if (!store.getNode(projectId, nodeId)) throw new LabError('node_not_found', `unknown node: ${nodeId}`, 404);
      target = { nodeId };
    }
    const stats = claimStats(project, actor.id);
    let submitted = 0;
    if (input?.claim?.evidence !== undefined) {
      if (!Array.isArray(input.claim.evidence)) throw new LabError('bad_request', 'claim.evidence must be an array of predicates');
      const verification = verifyClaims(input.claim.evidence, store.listNodes(projectId));
      submitted = verification.total;
      if (verification.failed > 0) {
        if (kernel?.executor) {
          await commitMutations(projectId, [{
            op: 'claim.recordStats',
            actorId: actor.id,
            deltaTotal: verification.total,
            deltaFailed: verification.failed,
            eventType: 'claim/rejected',
            eventData: { failures: verification.failures.length, action },
          }], { actor, causeId: `claim:${actor.id}` });
        }
        throw new LabError('claim_invalid', `claim failed ${verification.failed}/${verification.total} predicate(s); re-read the cited facts and resubmit`, 400);
      }
    }
    const appeal = appealState(project, target, action, actor);
    const chiefConfirmed = (input?.chiefConfirmed === true || input?.claim?.chiefConfirmed === true)
      && (actor.kind === 'human' || actor.kind === 'system' || actor.preset === 'lab-chief');
    // The UI dialog is the human confirmation: a request that names
    // humanConfirmed and whose server-resolved actor is a human operator counts
    // as the affirmative record. Agent tool calls cannot reach this branch
    // because their actor kind is expert/agent, never human.
    const operatorConfirmed = input?.humanConfirmed === true && actor?.kind === 'human';
    const gate = gateClaimAction(action, stats, {
      submitted,
      chiefConfirmed,
      humanConfirmed: appeal.humanConfirmation !== null || operatorConfirmed,
      humanConfirmedBy: appeal.humanConfirmation?.by ?? (operatorConfirmed ? actor.id : null),
      humanDirect: operatorConfirmed,
      appealPending: appeal.pending,
      appealUnresolved: appeal.unresolved,
      // A verified human operator confirming directly is not relying on a
      // foreign appeal record; unrelated past appeals must not lock them out.
      appealTargetMismatch: operatorConfirmed ? appeal.scopeInvalid : appeal.targetMismatch,
      serverAppealWindow: appeal.hasWindow,
      serverAppealUntil: appeal.until,
      now: Date.now(),
      actor,
    });
    if (!gate.ok) throw new LabError(gate.code, `irreversible action ${action} rejected by the claim gate: ${gate.code}`, 403);
    return { projectRevision: project.revision ?? 0, actor, actorKey: actor.actorKey, target, action, gate };
  }

  /** Append one judgement to the project intent log (Stage 3). */
  async function submitIntent(projectId, input, exec = null) {
    const project = requireProject(projectId);
    if (!kernel?.executor) return rejection('internal_error', 'kernel executor is not wired');
    let kind = typeof input?.kind === 'string' ? input.kind : 'note';
    if (!INTENT_KINDS.includes(kind)) return rejection('bad_request', `intent.kind must be one of ${INTENT_KINDS.join(', ')}`);
    let actor;
    try {
      if (exec !== null && exec !== undefined) {
        actor = actorFromDisputeExecution(exec);
        if (!actor) return rejection('actor_required', 'submitIntent received an unauthenticated exec without a session or actor identity');
      } else {
        actor = actorFromToolExecution(exec) ?? actorForSession({ sessionId: 'operator' });
      }
    } catch (error) {
      return rejection(error?.code ?? 'caller_supplied_actor_key', error?.message ?? String(error));
    }
    // Reject the field even when no appeal exists, before any target lookup:
    // an action must not satisfy its own cooling-off requirement by supplying
    // a future timestamp.
    if (input?.appealUntil !== undefined || input?.claim?.appealUntil !== undefined) {
      return rejection('appeal_window_caller_supplied', 'appealUntil is computed by the Host from the appeal record; remove it from the request');
    }
    let target = input?.target && typeof input.target === 'object'
      ? {
          projectId: input.target.projectId ?? input?.targetProjectId ?? null,
          nodeId: input.target.nodeId ?? input?.nodeId ?? null,
          parentId: input.target.parentId ?? input?.parentId ?? null,
          intentId: input.target.intentId ?? input?.intentId ?? null,
        }
      : (input?.nodeId || input?.parentId || input?.intentId || input?.targetProjectId
        ? { projectId: input.targetProjectId ?? null, nodeId: input.nodeId ?? null, parentId: input.parentId ?? null, intentId: input.intentId ?? null }
        : null);
    let claim = input?.claim;
    // Confirmation is a Host-derived record, never a claim field. Strip any
    // caller-authored copy before it can reach the intent log.
    if (claim && (Object.prototype.hasOwnProperty.call(claim, 'humanConfirmed') || Object.prototype.hasOwnProperty.call(claim, 'humanConfirmedBy'))) {
      const { humanConfirmed: _humanConfirmed, humanConfirmedBy: _humanConfirmedBy, ...rest } = claim;
      claim = rest;
    }
    // An appeal is a first-class judgement, not a note with a flag. Forcing the
    // kind here means every transport gets the same registerable record.
    if (claim?.action === 'appeal') kind = 'appeal';
    if (claim?.action === 'escalate') kind = 'escalate';
    // B13: an escalate intent is only actionable when it names one of the six
    // checklist reason codes. Validate at the write boundary, before the
    // generic intent schema, so the caller gets a stable actionable code.
    if (kind === 'escalate') {
      if (claim?.action !== 'escalate') {
        return rejection('intent_action_mismatch', 'an intent with kind "escalate" must carry claim.action "escalate"');
      }
      const reasonCode = typeof claim?.reasonCode === 'string' ? claim.reasonCode.trim() : '';
      if (!reasonCode) {
        return rejection('escalation_reason_required', 'an escalate intent requires claim.reasonCode', { allowed: [...ESCALATION_REASON_CODES] });
      }
      if (!ESCALATION_REASON_CODES.includes(reasonCode)) {
        return rejection('escalation_reason_invalid', `reasonCode must be one of ${ESCALATION_REASON_CODES.join(', ')}`, { allowed: [...ESCALATION_REASON_CODES] });
      }
      claim = { ...claim, reasonCode };
    }
    // The inverse is not optional: `kind:'appeal'` with a different claim
    // action is a manufactured appeal record, not an objection. Reject it at
    // the write boundary so it cannot create a Host window later.
    if (kind === 'appeal' && claim?.action !== 'appeal') {
      return rejection('intent_action_mismatch', 'an intent with kind "appeal" must carry claim.action "appeal"');
    }
    // An appeal authorizes exactly one scope + one action. A node action is
    // scoped by node id; project-wide delete is scoped by project id. Mixing
    // the two shapes is a target mismatch, not a wildcard.
    if (kind === 'appeal') {
      const scopeAction = appealActionOf(claim, input);
      if (!scopeAction || !IRREVERSIBLE_ACTIONS.includes(scopeAction)) {
        return rejection('appeal_target_mismatch', 'an appeal must carry targetAction naming one irreversible action');
      }
      const claimTarget = claim?.target;
      const authorization = claim?.authorization ?? claim?.authorizes;
      const scope = claim?.scope;
      const scopeNodeId = (typeof claimTarget === 'string' ? claimTarget : null)
        ?? (claimTarget && typeof claimTarget === 'object' ? claimTarget.nodeId : null)
        ?? (typeof claim?.targetNodeId === 'string' ? claim.targetNodeId : null)
        ?? (typeof claim?.nodeId === 'string' ? claim.nodeId : null)
        ?? (authorization && typeof authorization === 'object'
          ? (authorization.nodeId
            ?? (typeof authorization.target === 'string' ? authorization.target : null)
            ?? (authorization.target && typeof authorization.target === 'object' ? authorization.target.nodeId : null))
          : null)
        ?? (typeof scope === 'string' ? scope : null)
        ?? (scope && typeof scope === 'object'
          ? (scope.nodeId ?? (scope.target && typeof scope.target === 'object' ? scope.target.nodeId : null))
          : null)
        ?? (typeof input?.targetNodeId === 'string' ? input.targetNodeId : null)
        ?? null;
      const scopeProjectId = (typeof claim?.projectId === 'string' ? claim.projectId : null)
        ?? (typeof claim?.targetProjectId === 'string' ? claim.targetProjectId : null)
        ?? (claimTarget && typeof claimTarget === 'object' && typeof claimTarget.projectId === 'string' ? claimTarget.projectId : null)
        ?? (authorization && typeof authorization === 'object' && typeof authorization.projectId === 'string' ? authorization.projectId : null)
        ?? (scope && typeof scope === 'object' && typeof scope.projectId === 'string' ? scope.projectId : null)
        ?? (typeof input?.targetProjectId === 'string' ? input.targetProjectId : null)
        ?? (target && typeof target.projectId === 'string' ? target.projectId : null)
        ?? null;
      if (expectedScopeKind(scopeAction) === 'project') {
        // delete_project is project-wide. A node id here would silently turn a
        // node-level objection into authority over the whole project.
        if (scopeNodeId || target?.nodeId || (scopeProjectId && scopeProjectId !== projectId)) {
          return rejection('appeal_target_mismatch', 'a delete_project appeal must be scoped to the project, not a node');
        }
        // The project is the scope, so the known project id is the exact value.
        target = { projectId };
      } else {
        if (scopeProjectId || target?.projectId) {
          return rejection('appeal_target_mismatch', 'a node action appeal cannot be scoped to the project');
        }
        if (scopeNodeId && target?.nodeId && scopeNodeId !== target.nodeId) {
          return rejection('appeal_target_mismatch', 'the appeal target node and the action target node disagree');
        }
        if (!target?.nodeId && scopeNodeId) {
          target = { projectId: null, nodeId: scopeNodeId, parentId: null, intentId: null };
        }
        if (!target?.nodeId) {
          return rejection('appeal_target_mismatch', 'an appeal must carry a target.nodeId and targetAction naming one irreversible action');
        }
      }
      claim = { ...claim, targetAction: scopeAction };
    }
    // A project-wide action never accepts a node target. Keeping this at the
    // action boundary is what stops node authorization from leaking into
    // delete_project.
    if (claim?.action === 'delete_project') {
      if (target?.nodeId) {
        return rejection('appeal_target_mismatch', 'delete_project is project-scoped and cannot target a node');
      }
      if (target?.projectId && target.projectId !== projectId) {
        return rejection('appeal_target_mismatch', 'delete_project target project does not match the request project');
      }
      target = { projectId };
    } else if (claim?.action !== 'appeal' && target?.projectId) {
      return rejection('appeal_target_mismatch', 'this action is node-scoped and cannot target the project');
    }
    // Target validation happens after appeal scope normalization so a node
    // named inside the appeal claim is checked by the same path.
    if (target?.nodeId && !store.getNode(projectId, target.nodeId)) {
      return rejection('node_not_found', `unknown node: ${target.nodeId}`);
    }
    let verifiedStats = null;
    let verification = null;
    if (claim && claim.evidence !== undefined) {
      if (!Array.isArray(claim.evidence)) return rejection('bad_request', 'claim.evidence must be an array of predicates');
      verification = verifyClaims(claim.evidence, store.listNodes(projectId));
      const before = claimStats(project, actor.id);
      verifiedStats = {
        total: before.total + verification.total,
        failed: before.failed + verification.failed,
        updatedAt: Date.now(),
      };
      const rate = citationErrorRate(verifiedStats.failed, verifiedStats.total);
      claim = {
        ...claim,
        verification: {
          total: verification.total,
          failed: verification.failed,
          rate,
          tier: citationTier(rate),
        },
      };
      if (verification.failed > 0) {
        const recorded = await commitMutations(projectId, [{
          op: 'claim.recordStats',
          actorId: actor.id,
          deltaTotal: verification.total,
          deltaFailed: verification.failed,
          eventType: 'claim/rejected',
          eventData: { failures: verification.failures.length },
        }], { actor, causeId: `claim:${actor.id}` });
        if (recorded.ok !== true) return rejection(recorded.code ?? 'internal_error', recorded.message ?? 'claim statistics write failed');
        return rejection('claim_invalid', `claim failed ${verification.failed}/${verification.total} predicate(s); re-read the cited facts and resubmit`, {
          failures: verification.failures.map((row) => ({ predicate: row.predicate, reason: row.reason, claim: row.claim })),
          citationErrorRate: rate,
        });
      }
    }
    const appeal = appealState(project, target, claim?.action, actor);
    if (claim && ACTION_VERIFICATION[claim.action]) {
      // C7 statistical history floor for irreversible actions must be satisfied
      // by prior persisted history, never bootstrapped in a single call.
      const stats = IRREVERSIBLE_ACTIONS.includes(claim.action)
        ? claimStats(project, actor.id)
        : (verifiedStats ?? claimStats(project, actor.id));
      // Chief confirmation is an authority, not a model-authored boolean. A
      // human operator or the single chief preset may confirm; an advisor
      // cannot promote itself by writing `chiefConfirmed: true`.
      const chiefConfirmed = (input?.chiefConfirmed === true || claim?.chiefConfirmed === true)
        && (actor.kind === 'human' || actor.kind === 'system' || actor.preset === 'lab-chief');
      // A request boolean is not a confirmation. The Host derives this only
      // from an appeal resolution written by a human/system actor who is
      // neither the requester nor the appeal raiser.
      const humanConfirmed = appeal.humanConfirmation !== null;
      const humanConfirmedBy = appeal.humanConfirmation?.by ?? null;
      const gate = gateClaimAction(claim.action, stats, {
        submitted: verification?.total ?? 0,
        chiefConfirmed,
        humanConfirmed,
        humanConfirmedBy,
        appealPending: appeal.pending,
        appealUnresolved: appeal.unresolved,
        appealTargetMismatch: appeal.targetMismatch,
        serverAppealWindow: appeal.hasWindow,
        serverAppealUntil: appeal.until,
        now: Date.now(),
        actor,
      });
      if (!gate.ok) {
        if (verifiedStats && verification) {
          await commitMutations(projectId, [{
            op: 'claim.recordStats',
            actorId: actor.id,
            deltaTotal: verification.total,
            deltaFailed: verification.failed,
            eventType: 'claim/rejected',
            eventData: { gate: gate.code },
          }], { actor, causeId: `claim:${actor.id}` });
        }
        return rejection(gate.code, `claim action ${claim.action} did not meet verification level ${gate.level}: ${gate.code}`, {
          citationErrorRate: gate.rate,
          tier: gate.tier,
          total: gate.total,
          level: gate.level,
          submitted: gate.submitted,
          requiredEvidence: gate.requiredEvidence,
          minimumEvidence: gate.minimumEvidence ?? null,
          lowerBound: gate.lowerBound ?? null,
          serverAppealUntil: gate.serverAppealUntil ?? null,
          humanConfirmedBy: gate.humanConfirmedBy ?? null,
        });
      }
      claim = {
        ...claim,
        gate: {
          actorKey: actor.actorKey,
          level: gate.level,
          requiredEvidence: gate.requiredEvidence,
          submitted: gate.submitted,
          chiefConfirmed,
          humanConfirmed,
          humanConfirmedBy,
          appealTargetMismatch: appeal.targetMismatch,
          serverAppealUntil: appeal.until,
          appealPending: appeal.pending,
          appealUnresolved: appeal.unresolved,
          lowerBound: gate.lowerBound,
        },
      };
    }
    let basis;
    try {
      basis = intentBasis(input?.basis === undefined
        ? basisFor(project.revision, store.listNodes(projectId).length)
        : input.basis);
    } catch (error) {
      return rejection('bad_request', error instanceof Error ? error.message : String(error));
    }
    if (basis.projectRevision > project.revision) {
      return rejection('basis_ahead', `basis projectRevision ${basis.projectRevision} is newer than project revision ${project.revision}`);
    }
    // B21: only the project revision can make a judgement stale. Snapshot age
    // and node count are carried for diagnosis; a larger node count from the
    // same revision is not a different world.
    const conflict = (Array.isArray(project.intents) ? project.intents : []).find((candidate) => (
      candidate.status === 'pending'
      && (!Number.isFinite(candidate.expiresAt) || candidate.expiresAt > Date.now())
      && candidate.target?.nodeId
      && candidate.target.nodeId === target?.nodeId
      && Number.isInteger(candidate.basis?.projectRevision)
      && candidate.basis.projectRevision > basis.projectRevision
    ));
    if (conflict) {
      return rejection('stale_basis', `intent ${conflict.id} already judged this target from revision ${conflict.basis.projectRevision}; re-read before submitting`, {
        conflictingIntentId: conflict.id,
        basis: conflict.basis,
        currentRevision: project.revision,
      });
    }
    let intent;
    try {
      intent = createIntent({
        id: intentId(kind, project.revision + 1, actor.id),
        kind,
        actor,
        claim,
        basis,
        target,
        expected: input?.expected,
        rationale: input?.rationale,
      });
    } catch (error) {
      return rejection('bad_request', error instanceof Error ? error.message : String(error));
    }
    const mutations = [{ ...intentMutation(intent), expectedRevision: project.revision ?? 0 }];
    if (verifiedStats && verification) {
      mutations.push({
        op: 'claim.recordStats',
        actorId: actor.id,
        deltaTotal: verification.total,
        deltaFailed: verification.failed,
        eventType: 'claim/verified',
      });
    }
    let commit;
    try {
      commit = await commitMutations(projectId, mutations, {
        actor,
        causeId: `intent:${intent.id}`,
      });
    } catch (error) {
      if (error instanceof LabError) return rejection(error.code, error.message);
      throw error;
    }
    if (commit.ok !== true) return rejection(commit.code ?? 'internal_error', commit.message ?? 'intent write failed');
    if ((kind === 'appeal' || kind === 'escalate') && notifier?.notify) {
      notifier.notify(project, 'appeal/opened', {
        intentId: intent.id,
        kind,
        note: intent.rationale || claim?.reasonCode || `New ${kind} submitted by ${actor.id}`,
      });
    }
    return { ok: true, projectId, intent, revision: store.getProject(projectId)?.revision ?? null, event: commit.events?.[0] ? { seq: commit.events[0].seq, type: commit.events[0].type, causeId: commit.events[0].causeId } : null };
  }

  /** Bounded, newest-last view of the intent log. */
  function listIntents(projectId, { limit = 100, kind = null } = {}) {
    const project = requireProject(projectId);
    const all = (Array.isArray(project.intents) ? project.intents : []).filter((intent) => !kind || intent.kind === kind);
    const size = Number.isFinite(limit) ? Math.max(1, Math.min(500, Math.trunc(limit))) : 100;
    const now = Date.now();
    const intents = all.slice(-size).map((intent) => {
      const expired = intent.status === 'pending' && Number.isFinite(intent.expiresAt) && intent.expiresAt <= now;
      return { ...intent, status: expired ? 'expired' : intent.status, expired };
    });
    return publicView({
      ok: true,
      projectId,
      revision: project.revision,
      intents,
      total: all.length,
      // Q12: pending/claims are first-class, not inferred from the node list.
      boundary: detectIntentConflicts(project.intents ?? [], now),
      _truncated: all.length > intents.length ? { shown: intents.length, total: all.length } : null,
    });
  }

  /** Read-only dispute table: first-class disputes plus legacy appeal intents. */
  function listDisputes(projectId, { limit = 200, status = null } = {}) {
    const project = requireProject(projectId);
    const now = Date.now();
    const size = Number.isFinite(limit) ? Math.max(1, Math.min(500, Math.trunc(limit))) : 200;
    const firstClass = (Array.isArray(project.disputes) ? project.disputes : [])
      .map((record) => effectiveDispute(record, now));
    const appeals = (Array.isArray(project.intents) ? project.intents : [])
      .filter((intent) => intent && (intent.kind === 'appeal' || intent.claim?.action === 'appeal'))
      .map((intent) => ({
        id: intent.id,
        source: 'appeal',
        status: intent.status,
        type: 'appeal',
        authority: 'human',
        defaultAction: DISPUTE_DEFAULT_ACTION,
        deadlineAt: intent.expiresAt ?? null,
        targetAction: intent.claim?.targetAction ?? null,
        target: intent.target ?? null,
        position: null,
        raiser: intent.actor ? { kind: intent.actor.kind, id: intent.actor.id } : null,
        evidence: [],
        reasonCode: null,
        resolution: intent.resolution ?? null,
        resolutionReason: intent.resolutionReason ?? null,
        resolvedBy: intent.resolvedBy ? { kind: intent.resolvedBy.kind, id: intent.resolvedBy.id } : null,
        resolvedAt: intent.resolvedAt ?? null,
        withdrawnBy: intent.withdrawnBy ? { kind: intent.withdrawnBy.kind, id: intent.withdrawnBy.id } : null,
        withdrawnAt: intent.withdrawnAt ?? null,
        openedAt: intent.at ?? null,
        expiresAt: intent.expiresAt ?? null,
      }));
    const matching = [
      ...firstClass.map((record) => ({
        ...record,
        source: 'dispute',
        targetAction: record.target?.action ?? null,
        openedAt: record.at,
        expiresAt: record.deadlineAt,
        raiser: record.raiser,
      })),
      ...appeals,
    ].filter((row) => !status || row.status === status);
    const rows = matching.slice(-size);
    return publicView({ ok: true, projectId, revision: project.revision ?? 0, disputes: rows, total: matching.length, classes: DISPUTE_CLASS_MAP });
  }

  /** Expose the eight-class mapping to the UI and policy tests. */
  function disputeClasses() {
    return publicView({ ok: true, classes: DISPUTE_CLASS_MAP, defaultAction: DISPUTE_DEFAULT_ACTION, resolutions: ['keep_current', 'apply_change', 'upheld', 'rejected'] });
  }

  const DISPUTE_EPOCH_MS = 7 * 24 * 60 * 60_000;

  function disputeQuota(project) {
    const value = Number(project?.config?.disputes?.escalationQuotaPerEpoch ?? project?.config?.disputeEscalationQuota ?? 5);
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 5;
  }

  function disputeEscalationsThisEpoch(project, actor, now) {
    const epoch = Math.floor(now / DISPUTE_EPOCH_MS);
    return (Array.isArray(project.disputes) ? project.disputes : []).filter((record) => {
      if (!record || record.type !== 'priority_inversion' || !sameActor(record.raiser, actor)) return false;
      const at = Number(record.at);
      return Number.isFinite(at) && Math.floor(at / DISPUTE_EPOCH_MS) === epoch;
    }).length;
  }

  async function openDispute(projectId, input = {}, exec = null) {
    const project = requireProject(projectId);
    // Opening a dispute records its raiser. HTTP passes only a verified
    // operator actor (or null); an absent caller must not become a human by
    // default. Agent tool calls still arrive with their DSH session.
    const actor = actorFromDisputeExecution(exec);
    if (!actor) return rejection('actor_required', 'openDispute requires an authenticated actor; an absent caller is not the operator');
    const now = Date.now();
    const budget = Number(project?.config?.disputes?.budgetPerEpoch);
    if (Number.isFinite(budget) && budget >= 0) {
      const epoch = Math.floor(now / DISPUTE_EPOCH_MS);
      const consumed = (Array.isArray(project.disputes) ? project.disputes : [])
        .filter((record) => Number.isFinite(Number(record?.at)) && Math.floor(Number(record.at) / DISPUTE_EPOCH_MS) === epoch).length;
      if (consumed >= budget) {
        return rejection('dispute_budget_exhausted', `project dispute budget ${budget} for this epoch is exhausted`);
      }
    }
    if (input?.type === 'priority_inversion') {
      if (typeof input?.reasonCode !== 'string' || !input.reasonCode.trim()) {
        return rejection('escalation_reason_required', 'a human escalation requires reasonCode');
      }
      if (disputeEscalationsThisEpoch(project, actor, now) >= disputeQuota(project)) {
        return rejection('escalation_quota_exceeded', `expert ${actor.id} exhausted its per-epoch human escalation quota`);
      }
    }
    let record;
    try {
      record = createDisputeRecord({
        ...input,
        id: typeof input.id === 'string' && input.id ? input.id : `dispute-${project.revision + 1}-${now.toString(36)}`,
        projectId,
        raiser: actor,
        at: now,
      });
    } catch (error) {
      return rejection(error?.code ?? 'invalid_dispute', error?.message ?? String(error));
    }
    let result;
    try {
      result = await commitMutations(projectId, [{
        op: 'dispute.open',
        dispute: record,
        expectedRevision: project.revision ?? 0,
      }], { actor, causeId: `dispute:${record.id}` });
    } catch (error) {
      if (error instanceof LabError) return rejection(error.code, error.message);
      throw error;
    }
    if (result?.ok !== true) return rejection(result?.code ?? 'internal_error', result?.message ?? 'dispute open failed');
    return publicView({ ok: true, projectId, dispute: record, revision: store.getProject(projectId)?.revision ?? null });
  }

  async function resolveDispute(projectId, disputeId, input = {}, exec = null) {
    const project = requireProject(projectId);
    const current = (Array.isArray(project.disputes) ? project.disputes : []).find((row) => row.id === disputeId);
    if (!current) return rejection('dispute_not_found', `unknown dispute: ${disputeId}`);
    const actor = actorFromDisputeExecution(exec);
    if (!actor) return rejection('actor_required', 'resolveDispute requires an authenticated actor; an absent exec is not the operator');
    // This is the same actor-class gate the `arbitrate` tool uses. Without it
    // a curator (which has no `arbitrate` action) could resolve a
    // duplicate_claim through the direct service path but not through the tool.
    const actorVerdict = disputeActorVerdict(actor);
    if (actorVerdict.ok !== true) return rejection(actorVerdict.code, actorVerdict.message);
    // The authority map is enforced here as well as in `arbitrate`: the HTTP
    // resolve route used to call this function directly, which let an expert
    // bypass the limited-write check.
    const authority = disputeAuthorityVerdict(actor, current);
    if (authority.ok !== true) return rejection(authority.code, authority.message, { authority: current.authority ?? null });
    let resolved;
    try {
      resolved = resolveDisputeRecord(current, {
        resolution: input.resolution,
        reason: input.reason,
        resolvedBy: actor,
      }, Date.now());
    } catch (error) {
      return rejection(error?.code ?? 'invalid_dispute_resolution', error?.message ?? String(error));
    }
    let result;
    try {
      result = await commitMutations(projectId, [{
        op: 'dispute.resolve',
        dispute: resolved,
        expectedRevision: project.revision ?? 0,
      }], { actor, causeId: `dispute:${disputeId}:resolve` });
    } catch (error) {
      if (error instanceof LabError) return rejection(error.code, error.message);
      throw error;
    }
    if (result?.ok !== true) return rejection(result?.code ?? 'internal_error', result?.message ?? 'dispute resolve failed');
    return publicView({ ok: true, projectId, dispute: resolved, revision: store.getProject(projectId)?.revision ?? null });
  }

  async function reopenDispute(projectId, disputeId, input = {}, exec = null) {
    const project = requireProject(projectId);
    const current = (Array.isArray(project.disputes) ? project.disputes : []).find((row) => row.id === disputeId);
    if (!current) return rejection('dispute_not_found', `unknown dispute: ${disputeId}`);
    const actor = actorFromDisputeExecution(exec);
    if (!actor) return rejection('actor_required', 'reopenDispute requires an authenticated actor; an absent caller is not the operator');
    let reopened;
    try {
      reopened = reopenDisputeRecord(current, { evidence: input.evidence, by: actor }, Date.now());
    } catch (error) {
      return rejection(error?.code ?? 'invalid_dispute_reopen', error?.message ?? String(error));
    }
    // Re-opening is a fresh decision about a resolution. The resolver cannot
    // be the only participant in that challenge: require a comparable, and
    // different, actor whenever the record names one. A system timeout is
    // deliberately exempt because it is not a human decision.
    const priorResolver = current.resolvedBy;
    if (priorResolver && typeof priorResolver === 'object' && priorResolver.kind !== 'system') {
      const priorKey = actorKeyOf(priorResolver);
      const nextKey = actorKeyOf(actor);
      if (Boolean(priorKey) !== Boolean(nextKey)) {
        return rejection('dispute_reopen_actor_not_comparable', 'dispute resolver and reopener identities are not comparable');
      }
      if (sameActor(priorResolver, actor)) {
        return rejection('dispute_reopen_requires_different_actor', 'a dispute resolver cannot reopen their own resolution');
      }
    }
    let result;
    try {
      result = await commitMutations(projectId, [{
        op: 'dispute.reopen',
        dispute: reopened,
        expectedRevision: project.revision ?? 0,
      }], { actor, causeId: `dispute:${disputeId}:reopen` });
    } catch (error) {
      if (error instanceof LabError) return rejection(error.code, error.message);
      throw error;
    }
    if (result?.ok !== true) return rejection(result?.code ?? 'internal_error', result?.message ?? 'dispute reopen failed');
    return publicView({ ok: true, projectId, dispute: reopened, revision: store.getProject(projectId)?.revision ?? null });
  }

  /**
   * Production timeout sweep: every overdue pending dispute applies
   * keep_current. The clock is always Host time; no caller (and no HTTP body)
   * can advance it. This method is called by the scheduler, not exposed as an
   * HTTP mutation.
   */
  async function sweepDisputes(projectId) {
    const project = requireProject(projectId);
    const now = Date.now();
    const pending = (Array.isArray(project.disputes) ? project.disputes : [])
      .filter((row) => row.status === 'pending' && Number.isFinite(row.deadlineAt) && row.deadlineAt <= now);
    if (pending.length === 0) return { ok: true, projectId, timedOut: [] };
    const mutations = pending.map((row) => ({
      op: 'dispute.resolve',
      dispute: expireDisputeRecord(row, now),
    }));
    await commitMutations(projectId, mutations, {
      actor: { kind: 'system', id: 'dispute-timeout' },
      causeId: `dispute:timeout:${projectId}:${now}`,
    });
    return publicView({ ok: true, projectId, timedOut: pending.map((row) => row.id) });
  }

  /** Per-class scheduling budgets plus observed outcomes; missing budgets mean no cap. */
  function classBudgetReport(projectId) {
    const project = requireProject(projectId);
    const nodes = store.listNodes(projectId);
    const classes = PRIORITY_CLASSES.map((priorityClass) => {
      const matching = nodes.filter((node) => (node.priority?.class ?? 'p2') === priorityClass);
      const count = (status) => matching.filter((node) => node.status === status).length;
      return {
        class: priorityClass,
        budget: classBudgetOf(project.config ?? {}, priorityClass),
        running: count('running'),
        queued: matching.filter((node) => ['planned', 'proposed', 'deferred'].includes(node.status)).length,
        completed: count('completed'),
        failed: count('failed'),
        cancelled: count('cancelled'),
        preempted: matching.filter((node) => Boolean(node.preemption)).length,
      };
    });
    const disputes = Array.isArray(project.disputes) ? project.disputes : [];
    const disputeBudget = Number(project?.config?.disputes?.budgetPerEpoch);
    return publicView({
      ok: true,
      projectId,
      revision: project.revision ?? 0,
      classes,
      disputes: {
        budget: Number.isFinite(disputeBudget) && disputeBudget >= 0 ? disputeBudget : null,
        opened: disputes.length,
        resolved: disputes.filter((row) => row.status === 'resolved').length,
        pending: disputes.filter((row) => row.status === 'pending').length,
        consumed: disputes.length,
      },
      escalationQuotaPerEpoch: disputeQuota(project),
    });
  }

  return {
  appealActionOf, expectedScopeKind, authorizeIrreversibleTool, submitIntent, listIntents,
  listDisputes, disputeClasses, openDispute, resolveDispute, reopenDispute, sweepDisputes,
  classBudgetReport,
  };
}
