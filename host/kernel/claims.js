/**
 * Atomic claim verification (B24/B27, Q14).
 *
 * A claim is a list of deterministic predicates over the project snapshot. The
 * Host verifies every atom before the intent is written, so a model that cites
 * a node that does not exist is corrected at submission time instead of being
 * trusted and audited later.
 *
 * Pure: the caller supplies the nodes; no store, clock or model is involved.
 */

export const CLAIM_PREDICATES = Object.freeze([
  'nodeExists',
  'statusIs',
  'parentOf',
  'metricIs',
  'textContains',
  'countWhere',
  'reviewedBy',
]);

/** Actions whose effect cannot be undone; they require a clean citation record. */
export const IRREVERSIBLE_ACTIONS = Object.freeze(['delete_project', 'cancel_running', 'prune_branch']);

/**
 * B27: five verification strengths. `evidence` is the number of *fresh, verified
 * atoms in this submission*; the statistical floor below is computed over the
 * actor's whole verified history. Levels 2 and 3 cannot be self-confirmed by an
 * expert: `chiefConfirmed` is accepted only from a human or the chief preset by
 * `submitIntent`.
 */
export const VERIFICATION_LEVELS = Object.freeze([
  { level: 0, name: 'planned_create', evidence: 0, description: 'parent exists and is not deferred' },
  { level: 1, name: 'defer_nominate', evidence: 1, description: 'one verified atom' },
  { level: 2, name: 'cancel_running', evidence: 2, chief: true, humanConfirmation: true, description: 'two verified atoms + chief + independent human confirmation' },
  { level: 3, name: 'prune_branch', evidence: 3, chief: true, appeal: true, humanConfirmation: true, description: 'three verified atoms + chief + independent human confirmation + appeal window' },
  { level: 4, name: 'delete_project', humanOnly: true, humanConfirmation: true, appeal: true, description: 'human operator only, with explicit confirmation and an appeal window' },
]);

export const ACTION_VERIFICATION = Object.freeze({
  create_planned: VERIFICATION_LEVELS[0],
  defer_planned: VERIFICATION_LEVELS[1],
  apply_nomination: VERIFICATION_LEVELS[1],
  cancel_running: VERIFICATION_LEVELS[2],
  prune_branch: VERIFICATION_LEVELS[3],
  delete_project: VERIFICATION_LEVELS[4],
});

/** C7: a handful of clean claims is not a citation record. */
export const MIN_CITATION_EVIDENCE = 20;
/** C7: Wilson lower bound on the clean-citation rate (95% one-sided z=1.96). */
export const MIN_CITATION_LOWER_BOUND = 0.80;
export const WILSON_Z = 1.96;

const MAX_EVIDENCE = 200;

function asMap(nodes) {
  const map = new Map();
  for (const node of Array.isArray(nodes) ? nodes : []) {
    if (node && typeof node.id === 'string') map.set(node.id, node);
  }
  return map;
}

function fail(predicate, reason, claim = null) {
  return { ok: false, predicate, reason, claim };
}

function invalid(predicate, reason, claim) {
  return fail(predicate, `invalid_claim:${reason}`, claim);
}

const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

function findMetric(node, name) {
  if (typeof name !== 'string' || FORBIDDEN_PATH_SEGMENTS.has(name)) return undefined;
  const metrics = node?.report?.metrics ?? node?.metrics;
  if (Array.isArray(metrics)) {
    const hit = metrics.find((row) => row && (row.name === name || row.metric === name || row.key === name));
    return hit ? (hit.value ?? hit.target ?? hit.actual) : undefined;
  }
  if (metrics && typeof metrics === 'object' && Object.hasOwn(metrics, name)) return metrics[name];
  return undefined;
}

function fieldValue(node, field) {
  const parts = String(field).split('.');
  let value = node;
  for (const part of parts) {
    if (!part || FORBIDDEN_PATH_SEGMENTS.has(part)) return undefined;
    if (value === undefined || value === null || typeof value !== 'object') return undefined;
    if (!Object.hasOwn(value, part)) return undefined;
    value = value[part];
  }
  return value;
}

function claimCanonicalKey(claim) {
  if (!claim || typeof claim !== 'object') return null;
  const predicate = typeof claim.predicate === 'string' ? claim.predicate : '';
  switch (predicate) {
    case 'nodeExists':
      return `nodeExists:${String(claim.nodeId ?? '')}`;
    case 'statusIs':
      return `statusIs:${String(claim.nodeId ?? '')}:${String(claim.status ?? '')}`;
    case 'parentOf':
      return `parentOf:${String(claim.parentId ?? '')}:${String(claim.nodeId ?? '')}`;
    case 'metricIs': {
      let serializedVal;
      try { serializedVal = JSON.stringify(claim.value); } catch { serializedVal = String(claim.value); }
      return `metricIs:${String(claim.nodeId ?? '')}:${String(claim.metric ?? '')}:${serializedVal}`;
    }
    case 'textContains':
      return `textContains:${String(claim.nodeId ?? '')}:${typeof claim.field === 'string' ? claim.field : 'title'}:${String(claim.text ?? '')}`;
    case 'countWhere':
      return `countWhere:${typeof claim.status === 'string' ? claim.status : '*'}:${String(claim.count ?? '')}`;
    case 'reviewedBy':
      return `reviewedBy:${String(claim.nodeId ?? '')}:${String(claim.reviewer ?? '')}`;
    default:
      return null;
  }
}

function reviewedBy(node, reviewer) {
  const review = node?.review;
  if (review && (review.by === reviewer || review.reviewer === reviewer)) return true;
  return (Array.isArray(node?.reviews) ? node.reviews : []).some((row) => (
    row === reviewer || row?.by === reviewer || row?.reviewer === reviewer
  ));
}

/**
 * Verify one atom.
 *
 * @param {object} claim
 * @param {Map<string, object>|Array<object>} nodes
 * @returns {{ok: boolean, predicate: string, reason: string, claim: object|null}}
 */
export function verifyClaim(claim, nodes) {
  const map = nodes instanceof Map ? nodes : asMap(nodes);
  const predicate = claim?.predicate;
  if (typeof predicate !== 'string' || !CLAIM_PREDICATES.includes(predicate)) {
    return fail(String(predicate ?? 'unknown'), 'unknown_predicate', claim ?? null);
  }
  const nodeId = claim.nodeId;
  const node = typeof nodeId === 'string' ? map.get(nodeId) : undefined;
  if (predicate !== 'countWhere' && predicate !== 'parentOf' && !node) {
    return fail(predicate, 'node_missing', claim);
  }
  switch (predicate) {
    case 'nodeExists':
      return { ok: true, predicate, reason: 'ok', claim };
    case 'statusIs':
      if (typeof claim.status !== 'string') return invalid(predicate, 'status_required', claim);
      return node.status === claim.status
        ? { ok: true, predicate, reason: 'ok', claim }
        : fail(predicate, `status_is_${node.status ?? 'unknown'}`, claim);
    case 'parentOf': {
      if (typeof claim.parentId !== 'string' || typeof nodeId !== 'string') return invalid(predicate, 'parent_and_child_required', claim);
      const parentIds = Array.isArray(node?.parentIds) ? node.parentIds : (node?.parentId ? [node.parentId] : []);
      return parentIds.includes(claim.parentId)
        ? { ok: true, predicate, reason: 'ok', claim }
        : fail(predicate, 'not_a_parent', claim);
    }
    case 'metricIs': {
      if (typeof claim.metric !== 'string' || claim.value === undefined) return invalid(predicate, 'metric_and_value_required', claim);
      const actual = findMetric(node, claim.metric);
      const expected = claim.value;
      const match = typeof actual === 'number' && typeof expected === 'number' ? Object.is(actual, expected) : actual === expected;
      return match ? { ok: true, predicate, reason: 'ok', claim } : fail(predicate, 'metric_mismatch', claim);
    }
    case 'textContains': {
      if (typeof claim.text !== 'string' || claim.text.length === 0) return invalid(predicate, 'text_required', claim);
      const field = typeof claim.field === 'string' ? claim.field : 'title';
      const value = fieldValue(node, field);
      return typeof value === 'string' && value.includes(claim.text)
        ? { ok: true, predicate, reason: 'ok', claim }
        : fail(predicate, 'text_not_found', claim);
    }
    case 'countWhere': {
      if (!Number.isInteger(claim.count) || claim.count < 0) return invalid(predicate, 'count_required', claim);
      const rows = [...map.values()];
      const actual = typeof claim.status === 'string' ? rows.filter((row) => row.status === claim.status).length : rows.length;
      return actual === claim.count ? { ok: true, predicate, reason: 'ok', claim } : fail(predicate, `count_is_${actual}`, claim);
    }
    case 'reviewedBy': {
      if (typeof claim.reviewer !== 'string' || claim.reviewer.length === 0) return invalid(predicate, 'reviewer_required', claim);
      return reviewedBy(node, claim.reviewer) ? { ok: true, predicate, reason: 'ok', claim } : fail(predicate, 'review_missing', claim);
    }
    default:
      return fail(predicate, 'unknown_predicate', claim);
  }
}

/** Verify a claim set. `rate` is failures / atoms, not failures / submissions. */
export function verifyClaims(claims, nodes) {
  if (!Array.isArray(claims)) {
    return { ok: false, total: 0, failed: 0, rate: 0, tier: 'full', results: [], failures: [], code: 'evidence_required' };
  }
  if (claims.length > MAX_EVIDENCE) {
    return { ok: false, total: claims.length, failed: claims.length, rate: 1, tier: 'nominate', results: [], failures: [], code: 'evidence_too_large' };
  }
  const map = nodes instanceof Map ? nodes : asMap(nodes);
  // Deduplicate identical claim predicates so an actor cannot submit the same
  // trivial predicate repeatedly to farm evidence count or Wilson history.
  const seenKeys = new Set();
  const uniqueClaims = [];
  for (const claim of claims) {
    const key = claimCanonicalKey(claim);
    if (key !== null) {
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
    }
    uniqueClaims.push(claim);
  }
  const results = uniqueClaims.map((claim) => verifyClaim(claim, map));
  const failures = results.filter((row) => !row.ok);
  // Prevent single-call farming of 20 atoms via 20 different `textContains`
  // substrings of one node field: verify every predicate (so failures always
  // count), but credit at most one passing `textContains` atom per (nodeId, field).
  const creditedTextTargets = new Set();
  let passed = 0;
  for (const row of results) {
    if (!row.ok) continue;
    if (row.predicate === 'textContains') {
      const field = typeof row.claim?.field === 'string' ? row.claim.field : 'title';
      const targetKey = `${String(row.claim?.nodeId ?? '')}:${field}`;
      if (creditedTextTargets.has(targetKey)) continue;
      creditedTextTargets.add(targetKey);
    }
    passed += 1;
  }
  const failed = failures.length;
  const total = passed + failed;
  const rate = citationErrorRate(failed, total);
  return {
    ok: failed === 0,
    total,
    failed,
    rate,
    tier: citationTier(rate),
    results,
    failures,
  };
}

/** `citationErrorRate` with the empty denominator treated as a clean record. */
export function citationErrorRate(failed, total) {
  if (!Number.isFinite(total) || total <= 0) return 0;
  return Math.min(1, Math.max(0, failed / total));
}

/**
 * Permission trial tiers:
 *   < 5%  full      — may propose irreversible actions
 *   5–15% review    — may propose, but no irreversible action
 *   > 15% nominate  — may only nominate for a human/curator
 */
export function citationTier(rate) {
  const value = Number.isFinite(rate) ? rate : 1;
  if (value < 0.05) return 'full';
  if (value <= 0.15) return 'review';
  return 'nominate';
}

/**
 * Wilson score interval lower bound for a binomial success rate. C7 uses the
 * clean-citation rate (success = verified atom); with `successes = total` this
 * grows only as the history grows, so a single clean atom cannot buy a full
 * permission tier. `z=1.96` is a 95% one-sided bound.
 */
export function wilsonLowerBound(successes, total, z = WILSON_Z) {
  const n = Number.isFinite(total) ? Math.max(0, total) : 0;
  if (n === 0) return 0;
  const s = Math.min(n, Math.max(0, Number.isFinite(successes) ? successes : 0));
  const p = s / n;
  const z2 = z * z;
  const denominator = 1 + z2 / n;
  const centre = p + z2 / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n);
  return Math.max(0, Math.min(1, (centre - margin) / denominator));
}

/**
 * Verify permission to perform `action`.
 *
 * B27 checks this submission's evidence count, chief confirmation and appeal
 * window. C7 then checks the actor's whole citation history: at least
 * `MIN_CITATION_EVIDENCE` atoms and a Wilson lower bound of at least
 * `MIN_CITATION_LOWER_BOUND`. Keeping both in this one function is deliberate:
 * a caller cannot satisfy the action count and forget the statistical floor.
 *
 * `context.submitted` (alias `context.evidence`) is the number of fresh verified
 * atoms in this submission; it defaults to `stats.total` for direct callers.
 */
export function gateClaimAction(action, stats = {}, context = {}) {
  const total = Number.isInteger(stats.total) ? stats.total : 0;
  const failed = Number.isInteger(stats.failed) ? stats.failed : 0;
  const rate = citationErrorRate(failed, total);
  const tier = citationTier(rate);
  const requirement = ACTION_VERIFICATION[action];
  if (!requirement) return { ok: true, action, tier, rate, total };
  const submitted = Number.isInteger(context.submitted)
    ? context.submitted
    : Number.isInteger(context.evidence) ? context.evidence : total;
  const base = {
    ok: false,
    action,
    tier,
    rate,
    total,
    level: requirement.level,
    requiredEvidence: requirement.evidence ?? 0,
    submitted,
    serverAppealUntil: Number.isFinite(context.serverAppealUntil) ? context.serverAppealUntil : null,
    humanConfirmedBy: context.humanConfirmedBy ?? null,
    appealTargetMismatch: context.appealTargetMismatch === true,
  };
  const actor = context.actor ?? null;
  // A caller-supplied timestamp can never satisfy a cooling-off requirement.
  // The window is evidence about the Host's appeal record, not an input.
  if (context.appealUntil !== undefined) return { ...base, code: 'appeal_window_caller_supplied' };
  // A live appeal blocks the exact target+action it names, including L0/L1 and
  // `cancel_running` (L2). Scope is derived by the service from the intent
  // record; a foreign action's pending appeal must not DoS this one. This check
  // precedes every level-specific rule.
  if (context.appealPending === true) return { ...base, code: 'appeal_pending' };
  // A withdrawn appeal is not a resolution. For irreversible actions it keeps
  // the gate closed until a separate valid resolution is recorded; the TTL
  // never clears it. `cancel_running` has no `appeal: true` level, so this
  // must be a separate early check.
  if (context.appealUnresolved === true && IRREVERSIBLE_ACTIONS.includes(action)) {
    return { ...base, code: 'appeal_not_resolved' };
  }
  // A resolved appeal for another target or action is not a wildcard
  // authorization. Do not silently fall back to a boolean or a stale window.
  // A verified human operator confirming directly (humanDirect) is not relying
  // on an unrelated appeal record and must not be permanently locked out by one.
  const isVerifiedHumanDirect = context.humanDirect === true
    && context.humanConfirmed === true
    && actor?.kind === 'human';
  if (context.appealTargetMismatch === true && !isVerifiedHumanDirect && IRREVERSIBLE_ACTIONS.includes(action)) {
    return { ...base, code: 'appeal_target_mismatch' };
  }
  if (requirement.humanOnly && actor?.kind !== 'human') {
    return { ...base, code: 'human_only' };
  }
  // Every irreversible action has an independent human/system confirmation
  // requirement, regardless of its evidence level. The boolean is produced by
  // the service from a resolved-appeal record, never from request input.
  if (IRREVERSIBLE_ACTIONS.includes(action) && context.humanConfirmed !== true) {
    return { ...base, code: 'human_confirmation_required' };
  }
  // A verified human operator who confirmed in the UI is the top of the
  // authority chain for a human-only action. The L3/L4 appeal window and the
  // citation-evidence floor exist to stop agents from talking their way into an
  // irreversible step; they made a single-operator install unable to delete a
  // project at all (there is no second human to resolve an appeal). The service
  // only sets humanDirect for an operator-token request whose resolved actor is
  // human, so an agent tool call can never reach this branch.
  if (isVerifiedHumanDirect && context.humanDirect === true && IRREVERSIBLE_ACTIONS.includes(action)) {
    // A verified human operator who confirmed in the UI is the authority for any
    // irreversible action; the evidence/chief/appeal requirements exist to stop
    // agents from talking their way into one.
    return { ...base, ok: true, lowerBound: null, requiredEvidence: 0, humanDirect: true };
  }
  if (requirement.humanConfirmation && context.humanConfirmed !== true) {
    return { ...base, code: 'human_confirmation_required' };
  }
  if (submitted < (requirement.evidence ?? 0)) {
    return { ...base, code: 'claim_evidence_required' };
  }
  if (requirement.chief && context.chiefConfirmed !== true) {
    return { ...base, code: 'chief_confirmation_required' };
  }
  // L0/L1 are planning and nomination: they are deliberately outside C7. A new
  // expert with no citation history must still be able to propose (B27 L0) and
  // defer one atom (L1); the 20-atom statistical floor begins at the first
  // irreversible action (L2).
  if (requirement.level < 2) {
    return { ...base, ok: true, lowerBound: null, requiredEvidence: requirement.evidence ?? 0 };
  }
  if (requirement.appeal) {
    // L3/L4 need a Host-registered appeal window. The boolean is derived from
    // the project's intent log; no client value is accepted here.
    if (context.serverAppealWindow !== true) return { ...base, code: 'appeal_window_required' };
  }
  if (total < MIN_CITATION_EVIDENCE) {
    return { ...base, code: 'citation_evidence_floor', minimumEvidence: MIN_CITATION_EVIDENCE };
  }
  const lowerBound = wilsonLowerBound(total - failed, total);
  if (lowerBound < MIN_CITATION_LOWER_BOUND) {
    return { ...base, code: 'citation_confidence_too_low', lowerBound, minimumLowerBound: MIN_CITATION_LOWER_BOUND };
  }
  if (rate >= 0.05) return { ...base, code: 'citation_error_rate' };
  return {
    ...base,
    ok: true,
    lowerBound,
    requiredEvidence: requirement.evidence ?? 0,
  };
}
