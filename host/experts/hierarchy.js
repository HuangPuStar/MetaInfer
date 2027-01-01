/**
 * Q8/B11/B12/B14/5.4/5.3.10: hierarchical review primitives.
 *
 * The hierarchy is a *context compression tree*, not a panel of lenses reading
 * the same snapshot:
 *   L0 branch reviewer  -> BranchReport for exactly one branch subtree
 *   L1 lead             -> 1..2 leads per project, may materialize nodes
 *   L2 chief            -> exactly one, exception arbiter with veto
 *
 * Everything in this module is deterministic and side-effect free. The
 * orchestrator owns model calls and kernel writes; this module owns the
 * slicing, evidence checks, compression accounting and arbitration policy so
 * those rules cannot drift between call sites.
 */

import { ESCALATION_TRIGGER_CODES, evaluateEscalationTriggers, filterEscalationCodes } from './triggers.js';
import { getExpertDescriptor } from './registry.js';
import { nodeFailureReason } from '../failure.js';
import { isNonBlockingSuccessor } from '../kernel/runnable.js';
import { replacementChainForNode } from './candidates.js';

export const EXPERT_LEVELS = Object.freeze(['branch', 'lead', 'chief']);

export const HIERARCHY_DESCRIPTORS = Object.freeze([
  Object.freeze({
    id: 'lab-branch',
    level: 'branch',
    persona: 'Branch reviewer: summarizes one subtree and recommends next steps as text.',
    mayCreate: false,
    mayVeto: false,
    mayPropose: Object.freeze(['branch_report', 'escalate']),
    tools: Object.freeze(['dag_map', 'dag_walk', 'dag_get', 'dag_query']),
    budget: Object.freeze({ queriesPerRun: 2, tokensPerRun: 20_000, wallClockMs: 60_000 }),
    latencyMs: Object.freeze({ min: 30_000, max: 60_000 }),
    schema: Object.freeze({ type: 'object', required: ['branchId', 'health', 'verified', 'ruledOut', 'candidates', 'escalate'] }),
  }),
  Object.freeze({
    id: 'lab-lead',
    level: 'lead',
    persona: 'Direction lead: owns 1+ branch reports, materializes the next nodes and escalates exceptions.',
    mayCreate: true,
    mayVeto: false,
    mayPropose: Object.freeze(['proposal', 'priority', 'escalate']),
    tools: Object.freeze(['dag_map', 'dag_walk', 'dag_get', 'dag_query', 'ledger_read']),
    budget: Object.freeze({ queriesPerRun: 4, tokensPerRun: 40_000, wallClockMs: 90_000 }),
    latencyMs: Object.freeze({ min: 60_000, max: 90_000 }),
    schema: Object.freeze({ type: 'object', required: ['teamId', 'proposals'] }),
  }),
  Object.freeze({
    id: 'lab-chief',
    level: 'chief',
    persona: 'Exception arbiter: invisible to peers; decides only routed exceptions and may veto within the window.',
    mayCreate: false,
    mayVeto: true,
    mayPropose: Object.freeze(['review', 'priority']),
    tools: Object.freeze(['dag_map', 'dag_get', 'dag_query', 'ledger_read']),
    budget: Object.freeze({ queriesPerRun: 8, tokensPerRun: 40_000, wallClockMs: 180_000 }),
    latencyMs: Object.freeze({ min: 120_000, max: 180_000 }),
    schema: Object.freeze({ type: 'object', required: ['decision', 'reasonCode', 'verifiedEvidence'] }),
  }),
]);

export const BRANCH_REPORT_SCHEMA = Object.freeze({
  type: 'object',
  required: ['branchId', 'health', 'verified', 'ruledOut', 'candidates', 'escalate', 'evidence'],
  properties: {
    branchId: { type: 'string' },
    health: { type: 'string', enum: ['healthy', 'watch', 'dead'] },
    verified: { type: 'array' },
    ruledOut: { type: 'array' },
    doNotRetryNodeIds: { type: 'array' },
    executionFailures: { type: 'array' },
    candidates: { type: 'array' },
    escalate: { type: 'boolean' },
    reasonCodes: { type: 'array', items: { type: 'string', enum: [...ESCALATION_TRIGGER_CODES] } },
    evidence: { type: 'array' },
    // `_truncated` is host-only: the deterministic report carries it for the
    // prompt, but the model-facing schema may not declare `type: ['object','null']`
    // because DSH structured output rejects type arrays.
  },
});

/** Fields an evidence pointer may cite. The Host validates this list, not the model. */
export const EVIDENCE_FIELDS = Object.freeze([
  'title',
  'prompt',
  'status',
  'successCriteria',
  'failureReason',
  'report.summary',
  'report.headline',
  'report.metrics',
  'report.hypothesis',
  'report.changes',
  'report.next',
  'report.risks',
  'report.blockers',
  'report.reproduce',
  'report.artifacts',
  'review.verdict',
  'git.headCommit',
]);

export const HIGH_REVIEW_WINDOW_MS = 10 * 60_000;
export const CHIEF_VETO_ACTIONS = Object.freeze(['defer', 'withdraw']);

const LEVEL_BY_ID = new Map(HIERARCHY_DESCRIPTORS.map((descriptor) => [descriptor.id, descriptor.level]));
export const BRANCH_BYTES_LIMIT = 20_000;
// A branch smaller than this cannot carry 3x because BranchReport has mandatory
// evidence/health fields; larger branches must meet the 3x contract.
const BRANCH_SMALL_INPUT_BYTES = 4_000;
export const BRANCH_NODE_LIMIT = 15;
const BRANCH_EVIDENCE_LIMIT = 6;
const BRANCH_FAILURE_CHARS = 320;
const BRANCH_DO_NOT_RETRY_LIMIT = 24;
const BRANCH_DO_NOT_RETRY_BYTES = 6_000;
const BRANCH_EXECUTION_FAILURE_LIMIT = 16;
const BRANCH_EXECUTION_FAILURE_BYTES = 3_200;
const BRANCH_FOCUS_NODE_LIMIT = 4;
const BRANCH_FOCUS_NODE_BYTES = 4_000;
const BRANCH_NEGATIVE_TEXT_CHARS = 240;
const BRANCH_NEGATIVE_LIST_LIMIT = 3;
const BRANCH_NEGATIVE_METRIC_LIMIT = 5;
const LAYER_COMPRESSION = 3;
const MAX_DEPTH = 3;

// A compression ratio alone is not an absolute bound: with a 1/3 rule the
// chief context grows with the DAG. Keep the model-facing layers bounded even
// when the tree is very large, and make the omitted sample explicit.
export const LEAD_CONTEXT_MAX_BYTES = 64 * 1024;
export const CHIEF_CONTEXT_MAX_BYTES = 8 * 1024;
export const HIERARCHY_SAMPLE_POLICY = 'health_desc,escalate_desc,ruledOut_desc,branchId_asc';

function text(value, max = 500) {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function parseFiniteNumber(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function parentIdsOf(node) {
  if (Array.isArray(node?.parentIds) && node.parentIds.length > 0) return node.parentIds;
  return node?.parentId ? [node.parentId] : [];
}

/**
 * Resolve the canonical root of a node's branch.
 * - Normal DAG: walks primary parent pointers to the root with no parents.
 * - Missing parent: returns the highest ancestor present in `byId`.
 * - Parent cycle (e.g. a <-> b or z -> b <-> a): returns the lexicographically
 *   smallest node id inside the cycle so every entry point agrees on one root.
 */
function resolveBranchRoot(nodeId, byId, cache = null) {
  if (cache && cache.has(nodeId)) return cache.get(nodeId);
  const trail = [];
  const indexById = new Map();
  let current = nodeId;
  let root;
  while (typeof current === 'string' && byId.has(current)) {
    if (cache && cache.has(current)) {
      root = cache.get(current);
      break;
    }
    if (indexById.has(current)) {
      const cycle = trail.slice(indexById.get(current));
      root = [...cycle].sort()[0];
      break;
    }
    indexById.set(current, trail.length);
    trail.push(current);
    const parents = parentIdsOf(byId.get(current));
    if (parents.length === 0) {
      root = current;
      break;
    }
    current = parents[0];
  }
  if (root === undefined) {
    root = trail.length > 0 ? trail[trail.length - 1] : nodeId;
  }
  if (cache) {
    for (const id of trail) cache.set(id, root);
    cache.set(nodeId, root);
  }
  return root;
}

/** The root of a node's subtree is the stable branch identity. */
export function branchIdOf(nodeId, byId) {
  return resolveBranchRoot(nodeId, byId, null);
}

export function branchEventKey(node) {
  const version = node?.timestamps?.completedAt ?? node?.timestamps?.updatedAt ?? node?.timestamps?.createdAt ?? '';
  return `${node?.id ?? ''}:${node?.status ?? ''}:${version}`;
}

export function branchNodes(nodes, branchId) {
  const byId = new Map((Array.isArray(nodes) ? nodes : []).map((node) => [node.id, node]));
  return (Array.isArray(nodes) ? nodes : [])
    .filter((node) => node && !node.archivedAt && node.kind !== 'gpu_job' && branchIdOf(node.id, byId) === branchId)
    .sort((a, b) => Number(a.timestamps?.createdAt ?? 0) - Number(b.timestamps?.createdAt ?? 0));
}

/** Validate Q8 evidence pointers against the Host's node facts. */
export function validateEvidencePointers(evidence, nodes, { requireQuote = false } = {}) {
  const byId = new Map((Array.isArray(nodes) ? nodes : []).map((node) => [node.id, node]));
  const errors = [];
  if (!Array.isArray(evidence) || evidence.length === 0) return ['evidence must be a non-empty array'];
  evidence.forEach((pointer, index) => {
    if (!pointer || typeof pointer !== 'object' || Array.isArray(pointer)) {
      errors.push(`evidence[${index}] must be an object`);
      return;
    }
    const nodeId = pointer.nodeId;
    if (typeof nodeId !== 'string' || !byId.has(nodeId)) {
      errors.push(`evidence[${index}].nodeId must reference an existing node`);
      return;
    }
    const field = pointer.field;
    const allowed = EVIDENCE_FIELDS.join(', ');
    if (field === undefined || field === null || field === '') {
      errors.push(`evidence[${index}] missing field (allowed: ${allowed}; add "field" with one of these exact values)`);
      return;
    }
    if (!EVIDENCE_FIELDS.includes(field)) {
      errors.push(`evidence[${index}].field ${JSON.stringify(field)} is not whitelisted (allowed: ${allowed}; use one of these exact values)`);
      return;
    }
    const node = byId.get(nodeId);
    const value = evidenceFieldValue(node, field);
    if (value === undefined || value === null) {
      errors.push(`evidence[${index}].field ${field} is absent on ${nodeId}`);
      return;
    }
    if (requireQuote) {
      const quote = pointer.quote;
      if (typeof quote !== 'string' || quote.trim().length === 0) errors.push(`evidence[${index}].quote is required`);
      else if (!quoteMatchesValue(value, quote)) errors.push(`evidence[${index}].quote is not present in ${field}`);
    }
  });
  return errors;
}

/**
 * Does `quote` actually occur in `value`?
 *
 * The reviewer copies text out of the rendered prompt, so the comparison must not
 * require the quote to match its JSON-escaped form. The old check was
 * `JSON.stringify(value).includes(quote)`, which made every quote containing a
 * double quote, a newline or a backslash unmatchable — long markdown prompts and
 * report summaries are full of them, so the chief's escalations were rejected as
 * "quote is not present in prompt" while quoting perfectly faithfully (three
 * consecutive cycles lost to this).
 *
 * Accept the quote when it appears in the raw string value, in the JSON form, in
 * the JSON form after unescaping the quote, or in either after whitespace
 * squashing (a quote may span a line break the model normalised).
 */
function quoteMatchesValue(value, quote) {
  if (typeof quote !== 'string' || quote.trim().length === 0) return false;
  const json = JSON.stringify(value);
  if (json.includes(quote)) return true;
  if (typeof value === 'string' && value.includes(quote)) return true;
  const unescaped = quote.replace(/\\(["\\/bfnrt])/g, (match, code) => ({
    '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t',
  }[code] ?? match));
  if (unescaped !== quote && unescaped.trim().length > 0 && (json.includes(unescaped) || (typeof value === 'string' && value.includes(unescaped)))) return true;
  const squash = (text) => text.replace(/\s+/g, ' ').trim();
  const squashedQuote = squash(quote);
  if (!squashedQuote) return false;
  return squash(json).includes(squashedQuote) || (typeof value === 'string' && squash(value).includes(squashedQuote));
}

function evidenceFieldValue(node, field) {
  if (!node || typeof field !== 'string') return undefined;
  if (field === 'failureReason') return nodeFailureReason(node, BRANCH_FAILURE_CHARS);
  return field.split('.').reduce((current, key) => (
    current && typeof current === 'object' ? current[key] : undefined
  ), node);
}

function executionFailureKind(node) {
  if (node?.status === 'cancelled') return 'cancelled';
  const code = String(node?.error?.code ?? node?.attempts?.at(-1)?.errorCode ?? '').toLowerCase();
  const stop = String(node?.termination?.kind ?? node?.attempts?.at(-1)?.stopReason ?? '').toLowerCase();
  const reason = nodeFailureReason(node, 400).toLowerCase();
  const combined = `${code} ${stop} ${reason}`;
  if (/cancel|abort|preempt/.test(combined)) return 'cancelled';
  if (/timeout|deadline|timebox|postmortem|timed out/.test(combined)) return 'timeout';
  if (/gpu|resource|admission|budget|capacity|lease/.test(combined)) return 'resource';
  if (/provider|rate.?limit|quota|stream|network|econn|socket|http/.test(combined)) return 'provider';
  if (/compile|build|toolchain|environment|sandbox|container|command/.test(combined)) return 'environment';
  return 'execution';
}

function isScientificRefutation(node) {
  return node?.status === 'completed' && node?.report?.success === false;
}

function isExecutionFailure(node) {
  return node?.status === 'failed' || node?.status === 'cancelled';
}

function nodeTime(node) {
  return Number(node?.timestamps?.updatedAt ?? node?.timestamps?.completedAt ?? node?.timestamps?.createdAt ?? 0);
}

function boundedStringList(value, maxItems = BRANCH_NEGATIVE_LIST_LIMIT, maxChars = 140) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => typeof item === 'string' && item.trim())
    .slice(0, maxItems)
    .map((item) => text(item.trim(), maxChars));
}

function boundedMetrics(value, maxItems = BRANCH_NEGATIVE_METRIC_LIMIT) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => item && typeof item === 'object' && typeof item.name === 'string' && item.name.trim())
    .slice(0, maxItems)
    .map((item) => ({
      name: text(item.name.trim(), 80),
      value: text(String(item.value ?? ''), 80),
      ...(item.unit ? { unit: text(String(item.unit), 24) } : {}),
    }));
}

function failedConditionsOf(node) {
  const report = node?.report && typeof node.report === 'object' ? node.report : {};
  return [
    ...boundedStringList(report.blockers, BRANCH_NEGATIVE_LIST_LIMIT),
    ...boundedStringList(report.risks, BRANCH_NEGATIVE_LIST_LIMIT),
  ].slice(0, BRANCH_NEGATIVE_LIST_LIMIT);
}

/**
 * Compact raw snapshot reserved strictly for current branch event nodes so L0
 * and L1 retain exact metrics, success criteria, and failure diagnostics
 * without duplicating full reports for every historical node in the branch.
 */
function focusNodeSnapshot(node) {
  const report = node?.report && typeof node.report === 'object' && !Array.isArray(node.report)
    ? node.report
    : null;
  const row = {
    id: node.id,
    title: text(node.title, 160),
    status: node.status,
    currentEvent: true,
  };
  const criteria = text(node.successCriteria, 300);
  if (criteria) row.successCriteria = criteria;
  if (report) {
    const compact = {
      summary: text(report.summary, 360),
      success: report.success === true,
    };
    const metrics = boundedMetrics(report.metrics, 8);
    if (metrics.length > 0) compact.metrics = metrics;
    const changes = boundedStringList(report.changes, 4, 140);
    if (changes.length > 0) compact.changes = changes;
    const risks = boundedStringList(report.risks, 4, 140);
    if (risks.length > 0) compact.risks = risks;
    const blockers = boundedStringList(report.blockers, 4, 140);
    if (blockers.length > 0) compact.blockers = blockers;
    row.report = compact;
  }
  if (isExecutionFailure(node)) {
    row.failureReason = nodeFailureReason(node, BRANCH_FAILURE_CHARS);
  }
  return row;
}

/**
 * Structured negative result for Lead/Worker reuse. Omits empty optional fields
 * to stay compact while preserving nodeId, criteria, failed conditions and
 * measured metrics across the full branch history.
 */
function negativeFindingRow(node) {
  const report = node?.report && typeof node.report === 'object' ? node.report : {};
  const row = {
    nodeId: node.id,
    doNotRetry: true,
    title: text(node.title, 140),
    reason: text(report.summary, BRANCH_NEGATIVE_TEXT_CHARS)
      || text(report.headline, BRANCH_NEGATIVE_TEXT_CHARS)
      || nodeFailureReason(node, BRANCH_NEGATIVE_TEXT_CHARS),
  };
  const hypothesis = text(node.hypothesis ?? report.hypothesis, 200);
  if (hypothesis) row.hypothesis = hypothesis;
  const criteria = text(node.successCriteria, 200);
  if (criteria) row.successCriteria = criteria;
  const failedConditions = failedConditionsOf(node);
  if (failedConditions.length > 0) row.failedConditions = failedConditions;
  const metrics = boundedMetrics(report.metrics);
  if (metrics.length > 0) row.metrics = metrics;
  return row;
}

function executionFailureRow(node) {
  const row = {
    nodeId: node.id,
    outcome: 'execution_failure',
    kind: executionFailureKind(node),
    status: node.status,
    reason: nodeFailureReason(node, BRANCH_FAILURE_CHARS),
  };
  const title = text(node.title, 140);
  if (title) row.title = title;
  const stopReason = node.termination?.kind ?? node.attempts?.at(-1)?.stopReason ?? null;
  if (stopReason) row.stopReason = stopReason;
  const errorCode = node.error?.code ?? node.attempts?.at(-1)?.errorCode ?? null;
  if (errorCode) row.errorCode = errorCode;
  return row;
}

function packRowsUnderBudget(rows, maxBytes) {
  const out = [];
  let bytes = 2;
  for (const row of rows) {
    const rowBytes = jsonBytes(row);
    const nextBytes = out.length === 0 ? 2 + rowBytes : bytes + 1 + rowBytes;
    if (out.length > 0 && nextBytes > maxBytes) break;
    out.push(row);
    bytes = nextBytes;
  }
  return out;
}

/**
 * Shared branch-death gate used by both `normalizeBranchOutput` and
 * `review-pass.mergeReport` so model-output sanitisation and cycle summaries
 * cannot drift.
 *
 * A branch may NOT be marked `dead` when:
 * - active work (`running`/`planned`/`proposed`) still exists (`healthy`),
 * - it has execution failures with zero scientific refutations, OR
 * - it is not already deterministically dead and the triggering events for
 *   this review are exclusively execution failures (e.g. a timeout on a mixed
 *   branch that also happens to have an older scientific refutation).
 */
export function branchCanBeDead(report) {
  if (!report || typeof report !== 'object') return false;
  if (report.health === 'healthy') return false;
  if (report.health === 'dead') return true;
  const ruledOutCount = Array.isArray(report.ruledOut)
    ? report.ruledOut.length
    : Number(report.ruledOutCount ?? 0);
  const executionFailureIds = Array.isArray(report.executionFailures)
    ? report.executionFailures.map((row) => row?.nodeId).filter(Boolean)
    : (Array.isArray(report.executionFailureIds) ? report.executionFailureIds : []);
  const executionFailureCount = Array.isArray(report.executionFailures)
    ? report.executionFailures.length
    : Number(report.executionFailureCount ?? executionFailureIds.length);
  if (executionFailureCount > 0 && ruledOutCount === 0) return false;
  const eventIds = Array.isArray(report.eventNodeIds) ? report.eventNodeIds.filter(Boolean) : [];
  if (eventIds.length > 0 && executionFailureIds.length > 0) {
    const execSet = new Set(executionFailureIds);
    if (eventIds.every((id) => execSet.has(id))) return false;
  }
  return true;
}

/**
 * Host-authoritative BranchReport output normaliser. A model may not move an
 * execution failure into ruledOut, invent a ruledOut node that is not a
 * completed negative experiment, leak hallucinated doNotRetryNodeIds, or
 * declare a branch dead / escalating solely from runtime failures.
 */
export function normalizeBranchOutput(output, report) {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return output;
  const next = { ...output };
  const ruledOut = Array.isArray(report?.ruledOut) ? report.ruledOut : [];
  const executionFailures = Array.isArray(report?.executionFailures) ? report.executionFailures : [];
  next.ruledOut = ruledOut;
  next.executionFailures = executionFailures;
  if (ruledOut.length > 0) next.doNotRetryNodeIds = ruledOut.map((row) => row.nodeId);
  else delete next.doNotRetryNodeIds;

  const canBeDead = branchCanBeDead(report);
  const rawReasonCodes = Array.isArray(output.reasonCodes) ? output.reasonCodes : [];
  const hadDeadClaim = output.health === 'dead' || rawReasonCodes.includes('branch_death');
  if (!['healthy', 'watch', 'dead'].includes(next.health)) {
    next.health = report?.health === 'dead' ? 'dead' : (report?.health === 'healthy' ? 'healthy' : 'watch');
  } else if (next.health === 'dead' && !canBeDead) {
    next.health = report?.health === 'healthy' ? 'healthy' : 'watch';
  }
  // Enforce canonical ESCALATION_TRIGGER_CODES only; never let free-form LLM
  // status tags (e.g. `baseline_verified`) survive into escalation routing,
  // and clear reasonCodes whenever the reviewer did not request escalation.
  const canonicalCodes = filterEscalationCodes(rawReasonCodes, { autonomousOptimize: false, allowBranchDeath: canBeDead });
  if (Array.isArray(next.reasonCodes)) {
    next.reasonCodes = next.escalate === true || next.health === 'dead' ? canonicalCodes : [];
  }
  if (!canBeDead && hadDeadClaim && (!Array.isArray(next.reasonCodes) || next.reasonCodes.length === 0)) {
    next.escalate = false;
  } else if (next.escalate === true && rawReasonCodes.length > 0 && canonicalCodes.length === 0) {
    next.escalate = false;
  }
  return next;
}

/** Compact one branch into a bounded BranchReport (<=15 newest nodes / <=20 KB). */
export function buildBranchReport({ branchId, nodes = [], inputNodes = null, bucketNodes = null, eventNodeIds = [], now = Date.now() }) {
  // `bucketNodes` is the O(n) path used by buildHierarchyReview: the caller has
  // already assigned each node to this branch once. Keep the old public shape
  // for direct callers, which still need the branchNodes scan.
  const all = Array.isArray(bucketNodes) ? bucketNodes : branchNodes(nodes, branchId);
  const source = all.length > 0 ? all : (Array.isArray(inputNodes) ? inputNodes : []);
  const inputBytes = jsonBytes(source);
  const focusIds = new Set((Array.isArray(eventNodeIds) ? eventNodeIds : [])
    .filter((id) => typeof id === 'string' && id));
  const sourceIndex = new Map(source.map((node, index) => [node.id, index]));
  const newestFirst = [...source].sort((left, right) => nodeTime(right) - nodeTime(left) || String(right.id).localeCompare(String(left.id)));

  // Target report budget obeys both the hard BRANCH_BYTES_LIMIT and the 3x
  // compression ratio for branches above BRANCH_SMALL_INPUT_BYTES.
  const targetBytes = inputBytes >= BRANCH_SMALL_INPUT_BYTES
    ? Math.min(BRANCH_BYTES_LIMIT, Math.max(1_600, Math.floor(inputBytes / LAYER_COMPRESSION) - 256))
    : BRANCH_BYTES_LIMIT;

  // Deterministic do-not-retry and execution-failure lists come from ALL branch
  // history, both sorted newest-first so truncation always keeps the latest
  // evidence and drops oldest entries first.
  const ruledOutBudget = Math.min(BRANCH_DO_NOT_RETRY_BYTES, Math.max(1_200, Math.floor(targetBytes * 0.35)));
  const execFailBudget = Math.min(BRANCH_EXECUTION_FAILURE_BYTES, Math.max(800, Math.floor(targetBytes * 0.2)));
  const ruledOut = packRowsUnderBudget(
    newestFirst.filter(isScientificRefutation).slice(0, BRANCH_DO_NOT_RETRY_LIMIT).map(negativeFindingRow),
    ruledOutBudget,
  );
  const executionFailures = packRowsUnderBudget(
    newestFirst.filter(isExecutionFailure).slice(0, BRANCH_EXECUTION_FAILURE_LIMIT).map(executionFailureRow),
    execFailBudget,
  );

  // Current branch events are prioritised first, then filled from the newest
  // frontier up to BRANCH_NODE_LIMIT so live work is never displaced.
  const candidateNodes = [];
  const seen = new Set();
  for (const node of source) {
    if (focusIds.has(node.id) && !seen.has(node.id)) {
      seen.add(node.id);
      candidateNodes.push(node);
    }
  }
  for (let index = source.length - 1; index >= 0; index -= 1) {
    const node = source[index];
    if (!node || seen.has(node.id)) continue;
    seen.add(node.id);
    candidateNodes.push(node);
  }

  const selectedRaw = [];
  const compactBudget = Math.max(1_500, Math.floor(targetBytes * 0.45));
  let compactBytes = 2;
  for (const node of candidateNodes) {
    if (selectedRaw.length >= BRANCH_NODE_LIMIT) break;
    const currentEvent = focusIds.has(node.id);
    const row = {
      id: node.id,
      title: text(node.title, 120),
      status: node.status,
      hypothesis: text(node.hypothesis ?? node.report?.hypothesis, 160),
      confidence: parseFiniteNumber(node.confidence ?? node.report?.confidence),
      summary: text(node.report?.summary, 180),
      updatedAt: nodeTime(node),
    };
    const rowBytes = jsonBytes(row);
    const nextBytes = selectedRaw.length === 0 ? 2 + rowBytes : compactBytes + 1 + rowBytes;
    if (selectedRaw.length > 0 && nextBytes > compactBudget && !currentEvent) break;
    selectedRaw.push({ row, node });
    compactBytes = nextBytes;
  }
  const selectedWithSource = selectedRaw.sort((left, right) => (
    (sourceIndex.get(left.node.id) ?? Number.MAX_SAFE_INTEGER)
    - (sourceIndex.get(right.node.id) ?? Number.MAX_SAFE_INTEGER)
  ));
  const compact = selectedWithSource.map((entry) => entry.node);

  // Rich raw snapshots ONLY for current branch events (metrics, criteria,
  // failureReason) within a strict byte cap so BranchReport stays compressed.
  const focusBudget = Math.min(BRANCH_FOCUS_NODE_BYTES, Math.max(800, Math.floor(targetBytes * 0.25)));
  const focusNodes = packRowsUnderBudget(
    compact.filter((node) => focusIds.has(node.id)).slice(0, BRANCH_FOCUS_NODE_LIMIT).map(focusNodeSnapshot),
    focusBudget,
  );

  const verified = compact.filter((node) => node.status === 'completed' && node.report?.success !== false)
    .map((node) => ({
      nodeId: node.id,
      hypothesis: text(node.hypothesis ?? node.report?.hypothesis, 160),
      confidence: Number(node.report?.confidence ?? node.confidence ?? 0),
    }));
  const candidates = compact.filter((node) => node.status === 'proposed' || node.status === 'planned')
    .map((node) => ({ nodeId: node.id, title: text(node.title, 120), textOnly: true }));
  const active = source.some((node) => node.status === 'running' || node.status === 'planned' || node.status === 'proposed');
  const onlyScientificRefutations = source.length > 0
    && executionFailures.length === 0
    && source.every(isScientificRefutation);
  const health = active ? 'healthy' : (onlyScientificRefutations ? 'dead' : 'watch');

  // Evidence is ordered by decision priority: current event, then failures,
  // then newest completed reports. Quotes stay bounded so total size stays
  // strictly inside targetBytes.
  const eventOrder = new Map([...focusIds].map((id, index) => [id, index]));
  const evidenceNodes = [...compact].sort((left, right) => {
    const leftEvent = eventOrder.has(left.id);
    const rightEvent = eventOrder.has(right.id);
    if (leftEvent !== rightEvent) return leftEvent ? -1 : 1;
    if (leftEvent && rightEvent) return eventOrder.get(left.id) - eventOrder.get(right.id);
    const leftFailure = isExecutionFailure(left);
    const rightFailure = isExecutionFailure(right);
    if (leftFailure !== rightFailure) return leftFailure ? -1 : 1;
    return nodeTime(right) - nodeTime(left);
  });
  const evidenceBudget = Math.max(600, Math.floor(targetBytes * 0.2));
  const rawEvidence = [];
  for (const node of evidenceNodes) {
    if (rawEvidence.length >= BRANCH_EVIDENCE_LIMIT) break;
    const summary = typeof node.report?.summary === 'string'
      ? node.report.summary.trim().slice(0, 240)
      : '';
    if (node.status === 'completed' && summary) {
      rawEvidence.push({ nodeId: node.id, field: 'report.summary', quote: summary });
    } else if (isExecutionFailure(node)) {
      rawEvidence.push({ nodeId: node.id, field: 'failureReason', quote: nodeFailureReason(node, BRANCH_FAILURE_CHARS) });
    }
  }
  const evidence = packRowsUnderBudget(rawEvidence, evidenceBudget);

  const report = {
    branchId,
    level: 'branch',
    health,
    nodeCount: compact.length,
    totalNodes: all.length || source.length,
    eventNodeIds: compact.filter((node) => focusIds.has(node.id)).map((node) => node.id),
    ...(focusNodes.length > 0 ? { focusNodes } : {}),
    verified,
    ruledOut,
    ...(ruledOut.length > 0 ? { doNotRetryNodeIds: ruledOut.map((row) => row.nodeId) } : {}),
    executionFailures,
    candidates,
    escalate: health === 'dead' || ruledOut.length > 0,
    reasonCodes: health === 'dead' ? ['branch_death'] : [],
    evidence,
    _truncated: (all.length || source.length) > compact.length || (all.length || source.length) > BRANCH_NODE_LIMIT
      ? { shown: compact.length, total: all.length || source.length }
      : null,
    inputBytes,
    outputBytes: 0,
    createdAt: now,
  };
  // Final hard ceiling enforcement: trim optional trailing items in reverse
  // priority order if the assembled object still exceeds targetBytes.
  const trimToTarget = () => {
    const hardLimit = Math.min(BRANCH_BYTES_LIMIT, targetBytes);
    let size = jsonBytes(report);
    if (size <= hardLimit) return size;
    const trimList = (arr, minLen) => {
      while (size > hardLimit && Array.isArray(arr) && arr.length > minLen) {
        arr.pop();
        size = jsonBytes(report);
      }
    };
    trimList(report.evidence, Math.min(1, report.evidence.length));
    trimList(report.executionFailures, Math.min(3, report.executionFailures.length));
    trimList(report.focusNodes, Math.min(1, (report.focusNodes ?? []).length));
    trimList(report.ruledOut, Math.min(5, report.ruledOut.length));
    if (report.doNotRetryNodeIds) {
      report.doNotRetryNodeIds = report.ruledOut.map((row) => row.nodeId);
      if (report.doNotRetryNodeIds.length === 0) delete report.doNotRetryNodeIds;
      size = jsonBytes(report);
    }
    trimList(report.verified, Math.min(3, report.verified.length));
    trimList(report.candidates, Math.min(3, report.candidates.length));
    return size;
  };
  report.outputBytes = trimToTarget();
  report.compressionRatio = report.outputBytes > 0 ? Number((inputBytes / report.outputBytes).toFixed(3)) : null;
  return report;
}

function layerRowId(row) {
  return row?.branchId ?? row?.teamId ?? row?.id ?? null;
}

function layerRowScore(row) {
  const health = row?.health === 'dead' ? 3 : row?.health === 'watch' ? 2 : row?.health === 'healthy' ? 1 : 0;
  const reasonCount = Array.isArray(row?.reasonCodes) ? row.reasonCodes.length : 0;
  const ruledOut = Array.isArray(row?.ruledOut) ? row.ruledOut.length : Number(row?.ruledOut) || 0;
  const candidates = Array.isArray(row?.candidates) ? row.candidates.length : Number(row?.candidates) || 0;
  const verified = Array.isArray(row?.verified) ? row.verified.length : Number(row?.verified) || 0;
  // Deterministic concern ordering: dead/escalating branches first, then more
  // ruled-out evidence and more live candidates. The id is the final tie-break.
  return (health * 1_000_000)
    + (row?.escalate === true ? 100_000 : 0)
    + (reasonCount * 10_000)
    + (ruledOut * 1_000)
    + (candidates * 10)
    + verified;
}

/** Compress a layer to at least 3x; returns the compact summary, ratio and omitted sample. */
export function compressLayer(rows, { maxBytes = null, policy = HIERARCHY_SAMPLE_POLICY } = {}) {
  const inputBytes = jsonBytes(rows);
  const limit = maxBytes ?? Math.max(1, Math.floor(inputBytes / LAYER_COMPRESSION));
  const ranked = (Array.isArray(rows) ? rows : [])
    .map((row, index) => ({ row, index, score: layerRowScore(row) }))
    .sort((a, b) => (b.score - a.score)
      || String(layerRowId(a.row) ?? '').localeCompare(String(layerRowId(b.row) ?? ''))
      || (a.index - b.index));
  const summary = [];
  // Incremental JSON accounting: serializing the growing prefix for every row
  // would make this layer O(n²) even though branch bucketing is O(n).
  let summaryBytes = 2;
  for (const { row } of ranked) {
    const compact = {
      id: layerRowId(row),
      health: row.health ?? null,
      escalate: row.escalate === true,
      reasonCodes: Array.isArray(row.reasonCodes) ? row.reasonCodes.slice(0, 6) : [],
      candidates: Array.isArray(row.candidates) ? row.candidates.length : 0,
      verified: Array.isArray(row.verified) ? row.verified.length : 0,
      ruledOut: Array.isArray(row.ruledOut) ? row.ruledOut.length : 0,
    };
    const compactBytes = jsonBytes(compact);
    const nextBytes = summary.length === 0 ? 2 + compactBytes : summaryBytes + 1 + compactBytes;
    if (nextBytes > limit && summary.length > 0) break;
    summary.push(compact);
    summaryBytes = nextBytes;
  }
  if (summary.length === 0 && ranked.length > 0) {
    summary.push({ id: layerRowId(ranked[0].row) });
  }
  if (jsonBytes(summary) > limit && summary.length > 0) {
    summary.splice(0, summary.length, { id: summary[0]?.id ?? null });
  }
  const omitted = {
    totalBranches: ranked.length,
    includedBranches: summary.length,
    policy,
  };
  const outputBytes = jsonBytes(summary);
  return {
    rows: summary,
    inputBytes,
    outputBytes,
    ratio: outputBytes > 0 ? Number((inputBytes / outputBytes).toFixed(3)) : null,
    omitted,
    maxBytes: limit,
  };
}

export function groupCount(activeBranches) {
  return Math.max(1, Math.ceil(Math.max(0, Number(activeBranches) || 0) / 2));
}

/** Exactly one chief per project, and it is not visible to peer experts. */
export function chiefPolicy(project) {
  const configured = project?.config?.experts?.chiefId;
  const chiefId = typeof configured === 'string' && configured.trim() ? configured.trim() : 'lab-chief';
  return { chiefId, count: 1, visibleToPeers: false, visibleTo: ['human', 'chief'] };
}

export function canSeeExpert(actor, expert) {
  if (!expert || expert.level !== 'chief') return true;
  // No actor means the operator-facing library (HTTP/UI), which may see the
  // arbiter. Only a peer expert is excluded from knowing it exists.
  if (!actor || actor.kind === 'human' || actor.kind === 'system') return true;
  return actor.kind === 'chief' || actor.id === 'lab-chief' || actor.preset === 'lab-chief';
}

export function filterVisibleExperts(experts, actor) {
  return (Array.isArray(experts) ? experts : []).filter((expert) => canSeeExpert(actor, expert));
}

/** Chief ratio is activations/completed and must stay well below 100%. */
export function chiefActivationMetrics({ activations = 0, completed = 0 }) {
  const ratio = completed > 0 ? Number((activations / completed).toFixed(3)) : 0;
  return { activations, completed, ratio, exceptionArbiter: ratio < 0.5 };
}

/** Validate the L2 decision: at least one verified raw-data pointer. */
export function validateChiefDecision(decision, nodes) {
  const errors = [];
  if (!decision || typeof decision !== 'object') return ['decision must be an object'];
  if (!CHIEF_VETO_ACTIONS.includes(decision.action) && decision.action !== 'keep' && decision.action !== 'unreviewed') {
    errors.push('decision.action must be defer/withdraw/keep/unreviewed');
  }
  const verified = Array.isArray(decision.verifiedEvidence) ? decision.verifiedEvidence : [];
  if (verified.length === 0) errors.push('verifiedEvidence must contain at least one raw-data pointer');
  errors.push(...validateEvidencePointers(verified, nodes, { requireQuote: true }));
  if (!Array.isArray(decision.evidenceChain) || decision.evidenceChain.length === 0) errors.push('evidenceChain must not be empty');
  return errors;
}

/** One review tree: L0 reports -> L1 team compression -> one L2 arbiter. */
export function buildHierarchyReview({ project, nodes = [], now = Date.now() }) {
  const byId = new Map((Array.isArray(nodes) ? nodes : []).map((node) => [node.id, node]));
  const present = (Array.isArray(nodes) ? nodes : []).filter((node) => !node.archivedAt && node.kind !== 'gpu_job');
  const active = present.filter((node) => ['planned', 'running', 'proposed'].includes(node.status));

  // One root lookup per node with path compression. buildBranchReport used to
  // scan all nodes once per branch (O(branches * nodes)); this pass is O(n) and
  // produces the branch buckets that buildBranchReport consumes directly.
  const rootCache = new Map();
  const rootOf = (nodeId) => resolveBranchRoot(nodeId, byId, rootCache);

  const branchBuckets = new Map();
  for (const node of present) {
    const branchId = rootOf(node.id);
    if (!branchBuckets.has(branchId)) branchBuckets.set(branchId, []);
    branchBuckets.get(branchId).push(node);
  }
  for (const bucket of branchBuckets.values()) {
    bucket.sort((a, b) => Number(a.timestamps?.createdAt ?? 0) - Number(b.timestamps?.createdAt ?? 0));
  }
  const branchIds = [...branchBuckets.keys()].sort();
  const activeBranchIds = [...new Set(active.map((node) => rootOf(node.id)))].sort();
  const reviewedEvents = new Set((Array.isArray(project?.branchReviews) ? project.branchReviews : []).map((row) => row?.eventKey).filter(Boolean));
  const branchEvents = present
    .filter((node) => node.status === 'completed' || node.status === 'failed')
    .map((node) => ({ nodeId: node.id, branchId: rootOf(node.id), eventKey: branchEventKey(node), status: node.status }))
    .filter((event) => !reviewedEvents.has(event.eventKey));
  const eventNodeIdsByBranch = new Map();
  for (const event of branchEvents) {
    const ids = eventNodeIdsByBranch.get(event.branchId) ?? [];
    ids.push(event.nodeId);
    eventNodeIdsByBranch.set(event.branchId, ids);
  }
  const reports = branchIds.map((branchId) => buildBranchReport({
    branchId,
    bucketNodes: branchBuckets.get(branchId) ?? [],
    eventNodeIds: eventNodeIdsByBranch.get(branchId) ?? [],
    now,
  }));
  const grouped = groupCount(activeBranchIds.length);
  const branchBytes = jsonBytes(reports);
  const presentBytes = jsonBytes(present);
  const leadLimit = Math.max(1, Math.min(Math.floor(branchBytes / LAYER_COMPRESSION), LEAD_CONTEXT_MAX_BYTES));
  const leadCompressed = compressLayer(reports, { maxBytes: leadLimit });
  const leadRows = leadCompressed.rows;
  const leadBytes = jsonBytes(leadRows);
  const chiefLimit = Math.max(1, Math.min(Math.floor(leadBytes / LAYER_COMPRESSION), CHIEF_CONTEXT_MAX_BYTES));
  const chiefCompressed = compressLayer(leadRows, { maxBytes: chiefLimit });
  const chiefRows = chiefCompressed.rows;
  const chiefBytes = jsonBytes(chiefRows);

  // Group branch ids first, then attach only this team's sampled rows. The old
  // implementation put the entire leadRows array in every team (N copies).
  const teamBranchIds = Array.from({ length: grouped }, () => []);
  activeBranchIds.forEach((branchId, index) => teamBranchIds[index % grouped].push(branchId));
  const leadRowsById = new Map(leadRows.map((row) => [String(row.id), row]));
  const teams = teamBranchIds.map((ids, index) => ({
    teamId: `team-${index + 1}`,
    level: 'lead',
    branchIds: ids,
    reports: ids.map((branchId) => leadRowsById.get(String(branchId))).filter(Boolean),
  }));
  const branchOmitted = {
    totalBranches: branchIds.length,
    includedBranches: reports.length,
    policy: 'all_branch_reports',
  };
  const omitted = {
    // Flattened lead-layer aliases keep the summary easy to inspect; the
    // per-layer objects below differentiate branch/lead/chief.
    totalBranches: leadCompressed.omitted.totalBranches,
    includedBranches: leadCompressed.omitted.includedBranches,
    policy: leadCompressed.omitted.policy,
    branch: branchOmitted,
    lead: leadCompressed.omitted,
    chief: chiefCompressed.omitted,
  };
  const layers = [
    { level: 'branch', bytes: branchBytes, rows: reports, omitted: branchOmitted },
    { level: 'lead', bytes: leadBytes, rows: leadRows, omitted: leadCompressed.omitted },
    { level: 'chief', bytes: chiefBytes, rows: chiefRows, omitted: chiefCompressed.omitted },
  ];
  const chief = chiefPolicy(project);
  const escalationRows = evaluateEscalationTriggers({ nodes: present, project, knownHypotheses: project?.knownHypotheses ?? [], now });
  const escalations = {};
  for (const report of reports) escalations[report.branchId] = [];
  for (const row of escalationRows) {
    const ids = [...(row.detail?.nodeIds ?? []), ...(row.detail?.nodeId ? [row.detail.nodeId] : [])];
    if (ids.length === 0) {
      for (const branchId of activeBranchIds) escalations[branchId].push(row.code);
      continue;
    }
    for (const nodeId of ids) {
      const node = byId.get(nodeId);
      if (!node) continue;
      const branchId = rootOf(node.id);
      if (escalations[branchId] && !escalations[branchId].includes(row.code)) escalations[branchId].push(row.code);
    }
  }
  const completed = present.filter((node) => node.status === 'completed').length;
  const coveredCompleted = reports.reduce((sum, report) => sum + report.verified.length
    + report.ruledOut.filter(row => byId.get(row.nodeId)?.status === 'completed').length, 0);
  return {
    enabled: true,
    generatedAt: now,
    l0Trigger: branchEvents.length > 0 ? 'branch_event' : 'noop',
    eventDriven: true,
    branchEvents,
    depth: layers.length,
    maxDepth: MAX_DEPTH,
    branchCount: branchIds.length,
    activeBranchCount: activeBranchIds.length,
    groupedTeams: grouped,
    chief,
    layers,
    omitted,
    compression: {
      perLayer: [
        {
          level: 'branch',
          inputBytes: presentBytes,
          outputBytes: branchBytes,
          ratio: branchBytes > 0 ? Number((presentBytes / branchBytes).toFixed(3)) : null,
          // A one-node branch cannot carry 3x because BranchReport has mandatory
          // evidence/health fields. Mark that explicitly instead of skipping the
          // layer silently; validateHierarchyReview still enforces the 3x rule for
          // every branch whose raw slice is large enough.
          smallBranch: presentBytes < BRANCH_SMALL_INPUT_BYTES && presentBytes < branchBytes * LAYER_COMPRESSION,
          omitted: branchOmitted,
        },
        {
          level: 'lead',
          inputBytes: branchBytes,
          outputBytes: leadBytes,
          ratio: leadBytes > 0 ? Number((branchBytes / leadBytes).toFixed(3)) : null,
          maxBytes: leadLimit,
          omitted: leadCompressed.omitted,
        },
        {
          level: 'chief',
          inputBytes: leadBytes,
          outputBytes: chiefBytes,
          ratio: chiefBytes > 0 ? Number((leadBytes / chiefBytes).toFixed(3)) : null,
          maxBytes: chiefLimit,
          omitted: chiefCompressed.omitted,
        },
      ],
      omitted: { lead: leadCompressed.omitted, chief: chiefCompressed.omitted },
    },
    coverage: {
      completed,
      coveredCompleted,
      ratio: completed > 0 ? Number((coveredCompleted / completed).toFixed(3)) : 1,
    },
    evidenceChain: reports.flatMap((report) => report.evidence),
    createdBy: 'lab-lead',
    ratifiedBy: null,
    reports,
    teams,
    escalations,
    nodes: present,
  };
}




/** C2: one lead cannot escalate without bound in one review epoch. */
export function escalationQuota({ project = {}, leadId = 'lab-lead', epoch = 1, limit = null } = {}) {
  const configured = Number(project?.config?.maxEscalationsPerEpoch ?? project?.config?.migration?.maxEscalationsPerEpoch);
  const max = Math.max(1, Number.isFinite(limit) ? limit : (Number.isFinite(configured) && configured > 0 ? configured : 3));
  const rows = (Array.isArray(project.reviewEscalations) ? project.reviewEscalations : [])
    .filter((row) => row && row.leadId === leadId && String(row.epoch) === String(epoch));
  return { leadId, epoch: String(epoch), used: rows.length, limit: max, allowed: rows.length < max, remaining: Math.max(0, max - rows.length) };
}

/** C2: escalation-rate monitoring has explicit alert/tighten codes. */
export function escalationRate({ escalations = [], intents = [], alertAt = 0.25, tightenAt = 0.5 } = {}) {
  const count = escalations.length;
  const denominator = Math.max(0, intents.length);
  const ratio = denominator > 0 ? Number((count / denominator).toFixed(3)) : 0;
  const status = ratio >= tightenAt ? 'tighten' : ratio >= alertAt ? 'alert' : 'normal';
  return {
    escalations: count,
    intents: denominator,
    ratio,
    status,
    code: status === 'normal' ? null : status === 'alert' ? 'escalation_rate_alert' : 'escalation_rate_tighten',
    alertAt,
    tightenAt,
  };
}

const getPath = (obj, path) => path.split('.').reduce((current, key) => (current && typeof current === 'object' ? current[key] : undefined), obj);

export const CHILD_VOTE_WINDOW_MS = 60 * 60_000;

/**
 * C8/Round 41: the lead's child-creation budget is a rolling 60-minute quota.
 * Return the window state, not just pass/fail, so prompts, rejection text and
 * the auto driver can all talk about the same reset instant.
 */
export function childVoteQuota({ project = {}, expertId = 'lab-lead', now = Date.now() }) {
  const votes = Array.isArray(project.childVotes) ? project.childVotes : [];
  const sameExpert = votes.filter((vote) => vote.expertId === expertId);
  const rosterConfig = Array.isArray(project.config?.experts) ? null : project.config?.experts;
  const descriptorBudget = getExpertDescriptor(expertId)?.budget ?? {};
  // A project override (`expert_update` -> project.config.expertOverrides) is
  // the per-project way to raise this quota — `config.expertsVotesPerHour` is
  // dropped by normalizeConfig, so the override must be consulted here or the
  // setting is displayed by `expert_list` and silently ignored by the throttle.
  const overrideBudget = project?.config?.expertOverrides?.[expertId]?.budget
    ?? project?.expertOverrides?.[expertId]?.budget
    ?? null;
  const limit = Math.max(1, Number(
    project.config?.expertsVotesPerHour
    ?? rosterConfig?.votesPerHour
    ?? overrideBudget?.childVotesPerHour
    ?? descriptorBudget.childVotesPerHour
    ?? 50,
  ));
  const hourAgo = now - CHILD_VOTE_WINDOW_MS;
  const recent = sameExpert
    .filter((vote) => Number(vote.at) >= hourAgo)
    .sort((a, b) => Number(a.at) - Number(b.at));
  const used = recent.length;
  const remaining = Math.max(0, limit - used);
  const oldest = recent[0] ?? null;
  const resetsAt = used >= limit && oldest ? Math.max(now, Number(oldest.at) + CHILD_VOTE_WINDOW_MS) : null;
  const resetsInMs = resetsAt === null ? null : Math.max(0, resetsAt - now);
  return {
    expertId,
    limit,
    maxPerHour: limit,
    windowMs: CHILD_VOTE_WINDOW_MS,
    windowMinutes: 60,
    used,
    remaining,
    oldestVoteAt: oldest ? Number(oldest.at) : null,
    resetsAt,
    resetsInMs,
  };
}

/** C8: child creation is a vote only when dedupe/budget/quota pass. */
export function childVoteWeight({ project = {}, nodes = [], parent = null, child = null, expertId = 'lab-lead', now = Date.now() }) {
  const votes = Array.isArray(project.childVotes) ? project.childVotes : [];
  const sameExpert = votes.filter((vote) => vote.expertId === expertId);
  const sameTarget = sameExpert.filter((vote) => vote.parentId === parent?.id && vote.nodeId === child?.id);
  if (sameTarget.length > 0) return { weight: 0, reason: 'same_expert_same_node', quota: childVoteQuota({ project, expertId, now }) };
  const quota = childVoteQuota({ project, expertId, now });
  if (quota.used >= quota.limit) return { weight: 0, reason: 'quota_exceeded', quota };
  const prompt = text(child?.prompt, 500);
  const targetParentId = parent?.id ?? child?.parentId ?? null;
  const parentsOfNode = (node) => (Array.isArray(node.parentIds) && node.parentIds.length > 0
    ? node.parentIds
    : (node.parentId ? [node.parentId] : []));
  const excludedIds = new Set();
  if (child?.id) excludedIds.add(child.id);
  if (child?.replacesNodeId) {
    excludedIds.add(child.replacesNodeId);
    for (const chainNode of replacementChainForNode(nodes, child.replacesNodeId)) {
      if (chainNode?.id) excludedIds.add(chainNode.id);
    }
  }
  const duplicate = (nodes || []).some((node) => {
    if (!node || excludedIds.has(node.id) || node.archivedAt) return false;
    if (node.status === 'cancelled' || isNonBlockingSuccessor(node, now)) return false;
    const nodeParents = parentsOfNode(node);
    const sameParent = targetParentId !== null
      ? (nodeParents.length === 0 || nodeParents.includes(targetParentId))
      : nodeParents.length === 0;
    if (!sameParent) return false;
    return (Boolean(prompt && node.promptHash && child?.promptHash && node.promptHash === child.promptHash))
      || (text(node.title, 200) === text(child?.title, 200) && text(node.prompt, 500) === prompt);
  });
  if (duplicate) return { weight: 0, reason: 'duplicate', quota };
  return { weight: 1, reason: 'counted', quota, vote: { expertId, parentId: parent?.id ?? null, nodeId: child?.id ?? null, at: now, weight: 1 } };
}

/** Validate depth<=3 and each layer >=3x compression. */
export function validateHierarchyReview(review, nodes = review?.nodes ?? []) {
  const errors = [];
  if (!review || typeof review !== 'object') return ['review missing'];
  if (review.branchCount === 0 && (review.compression?.perLayer ?? []).every((layer) => layer.inputBytes <= 2)) return errors;
  if (review.depth > MAX_DEPTH) errors.push(`depth ${review.depth} exceeds ${MAX_DEPTH}`);
  if (review.chief?.count !== 1) errors.push('exactly one chief is required');
  const chain = Array.isArray(review.evidenceChain) ? review.evidenceChain : [];
  if (chain.length > 0) errors.push(...validateEvidencePointers(chain, nodes, { requireQuote: false }));
  for (const layer of review.compression?.perLayer ?? []) {
    if (layer.level === 'branch' && layer.smallBranch === true && layer.inputBytes < BRANCH_SMALL_INPUT_BYTES) {
      if (layer.outputBytes > BRANCH_BYTES_LIMIT) errors.push(`branch report ${layer.outputBytes} exceeds the ${BRANCH_BYTES_LIMIT} byte bound`);
      continue;
    }
    if (layer.level === 'branch' && layer.smallBranch === true) {
      errors.push(`branch smallBranch claim is invalid for ${layer.inputBytes} input bytes`);
      continue;
    }
    if (layer.inputBytes > 0 && !(layer.ratio >= LAYER_COMPRESSION)) errors.push(`${layer.level} compression ${layer.ratio} is below ${LAYER_COMPRESSION}x`);
  }
  return errors;
}

export function descriptorForLevel(level) {
  return HIERARCHY_DESCRIPTORS.find((descriptor) => descriptor.level === level) ?? null;
}

export function levelOfExpert(expertId) {
  return LEVEL_BY_ID.get(expertId) ?? null;
}

// Round 33: candidate identity/consumption is part of the hierarchy review
// surface so callers do not have to import an implementation module directly.
export {
  MAX_CANDIDATES,
  MAX_CONSUMPTIONS,
  buildBranchCandidateQueue,
  candidateNoProposalReason,
  candidateSkipReason,
  candidateStats,
} from './candidates.js';
