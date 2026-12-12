/**
 * M3 orchestrator: advisor (review board) + scheduler role runs and the manual
 * Step cycle. All LLM calls happen outside project locks; validation and node
 * creation happen inside them.
 */
import { buildQuestionTurnPrompt } from './answer-prompt.js';
import { explore } from './question-explore.js';
import { createHash, randomUUID } from 'node:crypto';
import { ROLE_PRESETS } from './role-presets.js';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LabError } from './git-engine.js';
import { cleanModelRef, registeredProviderIds, validateModelSelection } from './models.js';
import { executionSnapshot, resolveExecutionProfile } from './execution.js';
import { startOutcomeOf } from './dispatch/types.js';
import { startActivation } from './subagent-compat.js';
import { sandboxProfileOf } from './sandbox-state.js';
import { newSessionId } from './store.js';
import { buildAdvisorSnapshot, buildSchedulerSnapshot, promptHash } from './snapshot.js';
import { DEFAULT_ADVISOR_PROMPT, DEFAULT_SCHEDULER_PROMPT } from './prompts.js';
import { clampNodeTitle, isBlank } from './titles.js';
import { createReviewClaimBoard } from './dispatch/review-claims.js';
import { createLedgerReader } from './context/ledger.js';
import { basisFor, createIntent, intentId, intentMutation } from './kernel/intent.js';
import { baselineFor, normalizeExpected } from './kernel/prediction.js';
import { BRANCH_REPORT_SCHEMA, EVIDENCE_FIELDS, HIGH_REVIEW_WINDOW_MS, branchIdOf, buildHierarchyReview, branchEventKey, childVoteQuota, childVoteWeight, escalationQuota, validateChiefDecision } from './experts/hierarchy.js';
import { EXPERT_ACTIVATION_CAP, buildExpertPrompt, expertProposes, expertSchemaFor, firedTriggers, resolveRoster, selectActivations } from './experts/activation.js';
import { MAX_CONSUMPTIONS, buildBranchCandidateQueue, candidateSkipReason, candidateStats, candidateStructureKey, replacementChainForNode } from './experts/candidates.js';
import { assertModelSchema } from './schema-check.js';
import { classifyRoleFailure, formatRoleFailure } from './role-errors.js';
import { highReviewResolution } from './high-review.js';
import { capacityOf } from './kernel/capacity.js';
import { isNonBlockingSuccessor } from './kernel/runnable.js';

const ROLE_RUN_TIMEOUT_MS = 180_000;
// 5.3.8: O1 measured advisor p90 at the old 180 s ceiling; the default budget
// now leaves headroom instead of cutting the tail off. Projects can still pin
// `config.advisor.timeoutSeconds` within 30..1800 s.
export const DEFAULT_ADVISOR_TIMEOUT_SECONDS = 240;
export const NODE_TIMEOUT_DEFAULTS = Object.freeze({ nodeTimeoutMinutes: 60, maxNodeTimeoutMinutes: 240 });
const NODE_TIMEOUT_MIN_MINUTES = 1;
const NODE_TIMEOUT_MAX_MINUTES = 1440;

/**
 * Round 37: the same bounds used by checkProposal and the API validators, so a
 * lead prompt cannot advertise a range the Host will not enforce.
 */
export function nodeTimeboxBounds(project) {
  const rawMax = Number(project?.config?.maxNodeTimeoutMinutes);
  const maxNodeTimeoutMinutes = Number.isFinite(rawMax)
    ? Math.max(NODE_TIMEOUT_MIN_MINUTES, Math.min(NODE_TIMEOUT_MAX_MINUTES, Math.round(rawMax)))
    : NODE_TIMEOUT_DEFAULTS.maxNodeTimeoutMinutes;
  const rawDefault = Number(project?.config?.nodeTimeoutMinutes);
  const nodeTimeoutMinutes = Number.isFinite(rawDefault)
    ? Math.max(NODE_TIMEOUT_MIN_MINUTES, Math.min(maxNodeTimeoutMinutes, Math.round(rawDefault)))
    : Math.min(maxNodeTimeoutMinutes, NODE_TIMEOUT_DEFAULTS.nodeTimeoutMinutes);
  return { min: NODE_TIMEOUT_MIN_MINUTES, max: maxNodeTimeoutMinutes, default: nodeTimeoutMinutes };
}

function timeboxLimitLine(project, role = 'lead') {
  const bounds = nodeTimeboxBounds(project);
  const minutes = bounds.default === 1 ? 'minute' : 'minutes';
  const scope = role === 'branch'
    ? 'if a candidate suggests a node timebox, it must stay within this range'
    : role === 'advisor'
      ? 'proposal timeboxes outside this range are rejected'
      : 'proposals outside this range are rejected';
  return `Timebox limit: timeboxMinutes must be an integer in ${bounds.min}..${bounds.max} (this project's default node budget is ${bounds.default} ${minutes}); ${scope}.`;
}

function formatReceivedValue(value) {
  if (typeof value === 'string') return JSON.stringify(value).slice(0, 80);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return String(value);
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value).slice(0, 80);
  } catch {
    return String(value).slice(0, 80);
  }
}

/**
 * Read the platform-published expert-skill overlay.  The MetaInfer trajectory
 * registry writes this file; the Lab only consumes it for advisor/scheduler
 * prompts and never mutates it.
 */
function activeSkillSection(roles, seed = '') {
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const file = process.env.MIRL_ACTIVE_SKILLS_FILE
    || path.join(dshHome, 'metainfer-research-lab', 'active-skills.json');
  let payload;
  try {
    payload = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return '';
  }
  const entries = payload && typeof payload === 'object' ? payload.entries : null;
  if (!entries || typeof entries !== 'object') return '';
  const wanted = new Set(roles);
  const lines = [];
  for (const [role, entry] of Object.entries(entries)) {
    if (!wanted.has(String(role)) || !entry || typeof entry !== 'object') continue;
    const percent = Number(entry.canaryPercent ?? 100);
    if (Number.isFinite(percent) && percent < 100) {
      const digest = createHash('sha256')
        .update(`${entry.releaseId}:${seed}`)
        .digest('hex');
      if (parseInt(digest.slice(0, 8), 16) % 100 >= Math.max(0, percent)) continue;
    }
    lines.push(`<!-- METAINFER_SKILL_RELEASE:${entry.releaseId};ROLE:${role} -->`);
    lines.push(`Skill: ${entry.skillName || entry.skillId} (version ${entry.skillVersion || '?'})`);
    lines.push('Apply these reviewed expert-skill changes where relevant:');
    for (const change of entry.changes || []) {
      if (change && typeof change.change === 'string' && change.change.trim()) {
        lines.push(`- [${change.type || 'change'}] ${change.change.trim()}`);
      }
    }
    lines.push('');
  }
  return lines.length === 0 ? '' : ['# Active expert skill', ...lines].join('\n');
}

const ADVISOR_SCHEMA = {
  type: 'object',
  properties: {
    analysis: { type: 'string' },
    proposals: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          parentId: { type: 'string' },
          // Round 33: the lead echoes the Host-derived id of a branch-report
          // candidate it is materializing. Optional for ordinary advisor
          // proposals; hierarchy candidates without it fall back to lineage.
          candidateId: { type: 'string' },
          title: { type: 'string' },
          prompt: { type: 'string' },
          needs: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                key: { type: 'string' },
                amount: { type: 'integer' },
              },
              required: ['key', 'amount'],
              additionalProperties: false,
            },
          },
          successCriteria: { type: 'string' },
          timeboxMinutes: { type: 'integer' },
          cpuOnly: { type: 'boolean' },
          rationale: { type: 'string' },
          expectedInfoGain: { type: 'string' },
          expected: {
            type: 'object',
            properties: {
              metric: { type: 'string' },
              direction: { type: 'string', enum: ['up', 'down'] },
              magnitude: { type: 'number' },
              unit: { type: 'string' },
            },
            required: ['metric', 'direction', 'magnitude'],
            additionalProperties: false,
          },
          recommendedModel: {
            type: 'object',
            additionalProperties: false,
            properties: {
              profileId: { type: 'string' },
              provider: { type: 'string' },
              model: { type: 'string' },
              reasoningEffort: { type: 'string' },
              rationale: { type: 'string' },
            },
          },
          executionProfile: { type: 'string' },
          taskType: { type: 'string' },
        },
        required: ['parentId', 'title', 'prompt', 'rationale'],
        additionalProperties: false,
      },
    },
    // Round 34: the lead must say what it did with every pending candidate it
    // did not materialize. The Host stores this verbatim and merges it with the
    // structural candidate reasons, so a no-create cycle is auditable.
    candidateDecisions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          candidateId: { type: 'string' },
          decision: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['candidateId', 'reason'],
        additionalProperties: false,
      },
    },
    needUserDecision: { type: 'boolean' },
    note: { type: 'string' },
  },
  required: ['analysis', 'proposals', 'needUserDecision'],
  additionalProperties: false,
};

const SCHEDULER_SCHEMA = {
  type: 'object',
  properties: {
    analysis: { type: 'string' },
    starts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          nodeId: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['nodeId', 'reason'],
        additionalProperties: false,
      },
    },
    note: { type: 'string' },
  },
  required: ['analysis', 'starts'],
  additionalProperties: false,
};

const CHIEF_SCHEMA = {
  type: 'object',
  properties: {
    decision: { type: 'string', enum: ['defer', 'withdraw', 'keep'] },
    reasonCode: { type: 'string' },
    rationale: { type: 'string' },
    ruleName: { type: 'string' },
    whyNotDefer: { type: 'string' },
    verifiedEvidence: { type: 'array', items: { type: 'object' } },
    evidenceChain: { type: 'array', items: { type: 'object' } },
  },
  required: ['decision', 'reasonCode', 'verifiedEvidence', 'evidenceChain'],
  additionalProperties: false,
};

export { ROLE_PRESETS };
const ROLE_BUDGETS = Object.freeze({
  branch: { maxQueries: 2, timeoutMs: 60_000 },
  lead: { maxQueries: 4, timeoutMs: 90_000 },
  chief: { maxQueries: 8, timeoutMs: 180_000 },
});

/**
 * Round 35: lead/advisor/branch share `config.advisor.timeoutSeconds`; role
 * defaults are documented and preserved when no value is configured. Chief is
 * deliberately not configurable by the advisor budget (its 180 s exception
 * window is a separate mechanism).
 */
export const ROLE_TIMEOUT_DEFAULTS = Object.freeze({
  branch: 60_000,
  lead: 90_000,
  advisor: DEFAULT_ADVISOR_TIMEOUT_SECONDS * 1000,
  // 08: 180 s was too tight for arbitration on a reasoning model (35 timeouts at
  // ~181.5 s vs p90 completed 158.7 s over 48 h). 360 s keeps the separate-exception
  // window but stops converting healthy-but-slow chief turns into breaker errors.
  chief: 360_000,
  // 08's Patch C: an expert run is a full model turn. A reasoning model cannot
  // finish in 60 s, and an expert that times out silently contributes nothing while
  // still burning the cycle. Keep 180 s as the floor and let a project raise it.
  expert: 180_000,
});
// 08: chief is the arbitration role and routinely needs >180 s on a reasoning
// model (p90 completed 159 s, failures clustered at 181 s). Its own default is
// 360 s (ROLE_TIMEOUT_DEFAULTS) and a project may raise it either through
// `config.advisor.roleTimeouts.chief` or the shared advisor timeout below.
const CONFIGURABLE_ROLE_TIMEOUTS = new Set(['branch', 'lead', 'advisor', 'expert', 'chief']);
/** Per-role override: config.advisor.roleTimeouts = { lead: 300, expert: 600 }. */
function configuredRoleSeconds(project, role) {
  const table = project?.config?.advisor?.roleTimeouts;
  if (!table || typeof table !== 'object') return null;
  const raw = table[role];
  if (raw === undefined || raw === null || raw === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

function configuredAdvisorSeconds(project) {
  const raw = project?.config?.advisor?.timeoutSeconds;
  if (raw === undefined || raw === null || raw === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

export function roleTimeoutMs(project, role) {
  const fallback = ROLE_TIMEOUT_DEFAULTS[role] ?? ROLE_RUN_TIMEOUT_MS;
  if (!CONFIGURABLE_ROLE_TIMEOUTS.has(role)) return fallback;
  const perRole = configuredRoleSeconds(project, role);
  if (perRole !== null) return Math.max(30_000, Math.min(1_800_000, Math.round(perRole) * 1000));
  const configured = configuredAdvisorSeconds(project);
  if (configured === null) return fallback;
  return Math.max(30_000, Math.min(1_800_000, Math.round(configured) * 1000));
}

function roleTimeoutSource(project, role) {
  if (!CONFIGURABLE_ROLE_TIMEOUTS.has(role)) return 'role-default';
  if (configuredRoleSeconds(project, role) !== null) return 'config.advisor.roleTimeouts';
  return configuredAdvisorSeconds(project) !== null ? 'config.advisor.timeoutSeconds' : 'role-default';
}

const RESOURCE_OMIT_ADVICE = 'omit needs to use the default pool';

function resourceAvailabilityLabel(project) {
  const keys = Object.keys(project?.config?.resourcePools ?? {});
  return keys.length > 0 ? keys.join(', ') : 'none';
}

function quotaResetMinutes(quota, now = Date.now()) {
  if (!Number.isFinite(Number(quota?.resetsAt))) return null;
  return Math.max(1, Math.ceil((Number(quota.resetsAt) - now) / 60_000));
}

function childVoteQuotaText(quota, now = Date.now()) {
  const reset = quotaResetMinutes(quota, now);
  return `childVotes: ${quota.used}/${quota.limit} used in last ${quota.windowMinutes}m${reset === null ? '' : `; resets in ${reset}m`}`;
}

function childVoteQuotaLine(project) {
  const quota = childVoteQuota({ project, expertId: 'lab-lead' });
  const reset = quotaResetMinutes(quota);
  return `Child creation quota: ${quota.remaining}/${quota.limit} childVotes remaining this hour (rolling ${quota.windowMinutes}m${reset === null ? '' : `; next reset in ${reset}m`}).`;
}

/** Running nodes past half their timebox: candidates for staged decomposition. */
function runningAtRiskNodes(nodes) {
  const now = Date.now();
  return (Array.isArray(nodes) ? nodes : [])
    .filter((node) => node?.status === 'running')
    .map((node) => {
      const timeboxMs = Number(node.timeboxMs ?? 0) || (Number(node.timeboxMinutes) || 0) * 60_000;
      const startedAt = Number(node.timestamps?.startedAt ?? 0) || null;
      const elapsedMs = startedAt !== null ? Math.max(0, now - startedAt) : null;
      const ratio = timeboxMs > 0 && elapsedMs !== null ? elapsedMs / timeboxMs : 0;
      return { id: node.id, title: typeof node.title === 'string' ? node.title.slice(0, 120) : '', timeboxMs, elapsedMs, ratio };
    })
    .filter((row) => row.ratio >= 0.5)
    .sort((a, b) => b.ratio - a.ratio)
    .slice(0, 12)
    .map((row) => ({ id: row.id, title: row.title, elapsedMin: Math.round((row.elapsedMs ?? 0) / 60000), timeboxMin: Math.round(row.timeboxMs / 60000), ratio: Number(row.ratio.toFixed(2)) }));
}

/** Live resource facts for a role prompt (same arithmetic as status_facts). */
function resourceFacts(project, nodes = [], cluster = null) {
  const capacity = capacityOf(project, nodes, cluster);
  return {
    pools: project?.config?.resourcePools ?? {},
    free: capacity.free ?? {},
    held: capacity.held ?? {},
    maxRunningNodes: project?.config?.maxRunningNodes ?? 4,
    runningCount: capacity.runningCount ?? 0,
  };
}

/**
 * Round 40: L0/L1/advisor must know which resource keys exist before they can
 * propose `needs`. A missing section made a CPU-only project look like it had a
 * `gpu` pool, and every proposal was then rejected as `unknown resource`.
 */
function resourcePromptSection(project, facts = null) {
  const source = facts && typeof facts === 'object' ? facts : resourceFacts(project);
  const pools = source.pools && typeof source.pools === 'object' ? source.pools : (project?.config?.resourcePools ?? {});
  const free = source.free && typeof source.free === 'object' ? source.free : {};
  const held = source.held && typeof source.held === 'object' ? source.held : {};
  const keys = [...new Set([...Object.keys(pools), ...Object.keys(free)])];
  const available = keys.filter((key) => Number(free[key] ?? 0) > 0);
  const maxRunningNodes = Number.isFinite(Number(source.maxRunningNodes)) ? Number(source.maxRunningNodes) : 4;
  const runningCount = Number.isFinite(Number(source.runningCount)) ? Number(source.runningCount) : 0;
  const poolRows = keys.length > 0
    ? keys.map((key) => {
        const total = Number.isFinite(Number(pools[key])) ? Number(pools[key]) : null;
        return `${key}: total=${total === null ? 'unknown' : total}, free=${Number(free[key] ?? 0)}, held=${Number(held[key] ?? 0)}`;
      }).join('; ')
    : 'none';
  return [
    '# Resource capability',
    `Configured resource keys: ${keys.length > 0 ? keys.join(', ') : 'none'}`,
    `Available now (free > 0): ${available.length > 0 ? available.join(', ') : 'none'}`,
    `Pools: ${poolRows}`,
    `maxRunningNodes: ${maxRunningNodes} (running=${runningCount}, free slots=${Math.max(0, maxRunningNodes - runningCount)})`,
    `needs rule: use only a configured key, or machines 1..8; an unlisted key is rejected as unknown resource. Amounts must fit the pool. If no key is available, ${RESOURCE_OMIT_ADVICE}.`,
  ].join('\n');
}

function branchPrompt(project, event, report, resources = null) {
  return [
    'You are the L0 branch reviewer. Compress exactly one branch subtree into a BranchReport.',
    'Do not create nodes, do not edit the ledger, and do not review other branches.',
    'Return the BranchReport through structured_output: branchId, health, verified, ruledOut, candidates, escalate, evidence.',
    'Every evidence pointer must cite a real nodeId, a whitelisted field and a quote from that field.',
    `Budget: at most ${ROLE_BUDGETS.branch.maxQueries} read calls; finish within ${roleTimeoutMs(project, 'branch') / 1000} seconds.`,
    timeboxLimitLine(project, 'branch'),
    'Evidence fields must be exact literals from this list: ' + EVIDENCE_FIELDS.join(', ') + '.',
    resourcePromptSection(project, resources),
    '',
    '# Branch event',
    JSON.stringify(event),
    '',
    '# Deterministic slice',
    JSON.stringify(report),
    '',
    `Project: ${project.id}`,
  ].join('\n');
}

const LEAD_MAX_CANDIDATES = 8;
const LEAD_QUOTE_CHARS = 240;
const LEAD_TEXT_CHARS = 320;
const LEAD_MAX_REPORT_ROWS = 6;
const LEAD_MAX_EVIDENCE = 4;

function priorityRank(priority) {
  const raw = typeof priority === 'string' ? priority.toLowerCase() : '';
  return ({ p0: 0, p1: 1, p2: 2, p3: 3 })[raw] ?? 4;
}

function candidateKindKey(row) {
  return `${row?.branchId ?? 'branch'}|${row?.sourceNodeId ?? 'branch'}|${row?.kind ?? 'idea'}`;
}

function compactExpected(expected) {
  if (!expected || typeof expected !== 'object') return null;
  return {
    metric: boundedText(expected.metric, 120),
    direction: boundedText(expected.direction, 20),
    magnitude: Number.isFinite(Number(expected.magnitude)) ? Number(expected.magnitude) : null,
    unit: boundedText(expected.unit, 60),
  };
}

function compactEvidencePointer(pointer) {
  if (!pointer || typeof pointer !== 'object') return null;
  return {
    nodeId: typeof pointer.nodeId === 'string' ? pointer.nodeId : null,
    field: boundedText(pointer.field, 80),
    quote: boundedText(pointer.quote, LEAD_QUOTE_CHARS),
  };
}

function leadCandidateRow(candidate) {
  return {
    candidateId: candidate.candidateId,
    branchId: candidate.branchId,
    sourceNodeId: candidate.sourceNodeId,
    sourceParentId: candidate.sourceParentId,
    sourceStatus: candidate.sourceStatus,
    kind: candidate.kind,
    priority: candidate.priority,
    title: boundedText(candidate.title, 200),
    detail: boundedText(candidate.detail, 220),
    needs: candidate.needs && typeof candidate.needs === 'object' ? candidate.needs : null,
    expected: compactExpected(candidate.expected),
    lowConfidence: candidate.lowConfidence === true,
  };
}

/**
 * Round 35: cap the lead's queue. Failed-source retries come first, then
 * priority, then non-low-confidence and recency. A candidate whose
 * branch/source/kind was already consumed is not shown again.
 */
function leadCandidateLimit(project) {
  const raw = project?.config?.advisor?.maxLeadCandidates;
  if (raw === undefined || raw === null || raw === '') return LEAD_MAX_CANDIDATES;
  const configured = Number(raw);
  return Number.isFinite(configured) ? Math.max(1, Math.min(24, Math.round(configured))) : LEAD_MAX_CANDIDATES;
}

function selectLeadCandidates(project, pendingCandidates) {
  const limit = leadCandidateLimit(project);
  const consumedKinds = new Set((Array.isArray(project?.candidateConsumptions) ? project.candidateConsumptions : [])
    .map((row) => candidateKindKey(row))
    .filter(Boolean));
  const dedupedConsumed = [];
  const eligible = [];
  for (const candidate of pendingCandidates) {
    if (consumedKinds.has(candidateKindKey(candidate))) {
      dedupedConsumed.push(candidate.candidateId);
      continue;
    }
    eligible.push(candidate);
  }
  eligible.sort((left, right) => {
    const leftRank = left.sourceStatus === 'failed' || left.sourceStatus === 'cancelled' ? 0 : 1;
    const rightRank = right.sourceStatus === 'failed' || right.sourceStatus === 'cancelled' ? 0 : 1;
    if (leftRank !== rightRank) return leftRank - rightRank;
    const priority = priorityRank(left.priority) - priorityRank(right.priority);
    if (priority !== 0) return priority;
    if (Boolean(left.lowConfidence) !== Boolean(right.lowConfidence)) return left.lowConfidence ? 1 : -1;
    const recency = Number(right.reportAt ?? 0) - Number(left.reportAt ?? 0);
    if (recency !== 0) return recency;
    return String(left.candidateId).localeCompare(String(right.candidateId));
  });
  const selected = eligible.slice(0, limit);
  return {
    selected,
    dedupedConsumed,
    omitted: Math.max(0, pendingCandidates.length - selected.length - dedupedConsumed.length),
  };
}

function compactBranchReport(run) {
  const output = run?.output && typeof run.output === 'object' ? run.output : {};
  const compactRows = (rows, mapper) => (Array.isArray(rows) ? rows.slice(0, LEAD_MAX_REPORT_ROWS).map(mapper) : []);
  return {
    branchId: run?.branchId ?? output.branchId ?? null,
    status: run?.status ?? null,
    candidateCount: Array.isArray(output.candidates) ? output.candidates.length : 0,
    events: Array.isArray(run?.events)
      ? run.events.slice(0, 3).map((event) => ({ eventKey: event?.eventKey ?? null, nodeId: event?.nodeId ?? null, status: event?.status ?? null }))
      : [],
    output: {
      branchId: output.branchId ?? run?.branchId ?? null,
      health: output.health ?? null,
      escalate: output.escalate === true,
      reasonCodes: Array.isArray(output.reasonCodes) ? output.reasonCodes.slice(0, 8) : [],
      verified: compactRows(output.verified, (row) => ({
        nodeId: row?.nodeId ?? null,
        kind: row?.kind ?? null,
        confidence: Number.isFinite(Number(row?.confidence)) ? Number(row.confidence) : null,
        claim: boundedText(row?.claim ?? row?.hypothesis ?? row?.reason, LEAD_TEXT_CHARS),
        evidence: compactEvidencePointer(row?.evidence),
      })),
      ruledOut: compactRows(output.ruledOut, (row) => ({
        nodeId: row?.nodeId ?? null,
        kind: row?.kind ?? null,
        reason: boundedText(row?.reason, LEAD_TEXT_CHARS),
        evidence: compactEvidencePointer(row?.evidence),
      })),
      evidence: Array.isArray(output.evidence)
        ? output.evidence.slice(0, LEAD_MAX_EVIDENCE).map(compactEvidencePointer)
        : [],
    },
  };
}

function leadPromptParts(project, review, branchRuns, pendingCandidates = [], options = {}) {
  const previousLeadFeedback = options.previousLeadFeedback ?? null;
  const resourceText = resourcePromptSection(project, options.resources ?? null);
  const selection = selectLeadCandidates(project, pendingCandidates);
  const candidates = selection.selected.map(leadCandidateRow);
  const reports = (Array.isArray(branchRuns) ? branchRuns : []).map(compactBranchReport);
  const rawCandidates = pendingCandidates.slice(0, 24).map((candidate) => ({
    candidateId: candidate.candidateId,
    branchId: candidate.branchId,
    sourceNodeId: candidate.sourceNodeId,
    sourceParentId: candidate.sourceParentId,
    sourceStatus: candidate.sourceStatus,
    kind: candidate.kind,
    priority: candidate.priority,
    title: candidate.title,
    detail: candidate.detail,
    needs: candidate.needs,
    expected: candidate.expected,
    lowConfidence: candidate.lowConfidence,
  }));
  const branchBytesBefore = Buffer.byteLength(JSON.stringify(branchRuns ?? []), 'utf8');
  const candidateBytesBefore = Buffer.byteLength(JSON.stringify(rawCandidates), 'utf8');
  const branchBytesAfter = Buffer.byteLength(JSON.stringify(reports), 'utf8');
  const candidateBytesAfter = Buffer.byteLength(JSON.stringify(candidates), 'utf8');
  const atRisk = (options.atRiskNodes ?? []).slice(0, 12);
  const text = [
    'You are the L1 lead. Use the bounded L0 BranchReports and the pending candidate queue to materialize the next useful nodes.',
    'Decompose big goals: a task that cannot finish in one timebox must be split into parallel staged nodes (probe first, then measure, then aggregate), not left as one giant running node. When a running node is likely to time out or a completed node reports partial/unmet results, prefer proposing the smaller next-stage nodes that finish the remaining work instead of one more monolithic retry.',
    'Do not spawn unbounded derivations from a REFUTED goal: when a completed node reports success=false (goal refuted), propose a successor only if it can change that conclusion (new hypothesis, new method, or closing a specific blocker), and say which one in the rationale. Re-running the same refuted hypothesis with cosmetic changes is duplicate work and will be rejected.',
    'Any completed node may receive a successor, including one that already has children: the DAG is a graph, not a frontier-only tree. Branching from an older node is the supported way to re-open a state whose experiment was missing or wrong.',
    'What is forbidden is duplicate WORK: the same hypothesis (same prompt content) from the same parent is rejected. Return proposals with parentId, title, prompt, rationale.',
    'If a proposal implements one of the pending branch-report candidates, set candidateId to that exact id.',
    'A candidate is consumed only when the Host creates its node; repeating the same candidate without creating a node is useless.',
    'For every pending candidate you do not implement, return a candidateDecisions entry: candidateId, decision (blocked_by_failed_source, needs_human_scope_decision, duplicate_of_consumed, low_confidence_only, deferred_by_pass_limit, not_selected_by_lead, implemented), and a one-line reason.',
    'A retry/replace/decouple candidate whose sourceStatus is failed may be proposed under sourceParentId with the same scope and needs; the Host allows that one replacement even though the failed child exists.',
    timeboxLimitLine(project, 'lead'),
    resourceText,
    childVoteQuotaLine(project),
    'Escalate an exception instead of silently guessing; the chief is invisible to peers.',
    `Budget: at most ${ROLE_BUDGETS.lead.maxQueries} read calls; finish within ${roleTimeoutMs(project, 'lead') / 1000} seconds.`,
    '',
    ...(previousLeadFeedback ? ['', '# Previous lead rejection feedback', JSON.stringify(previousLeadFeedback)] : []),
    '',
    '# Branch reports',
    JSON.stringify(reports),
    '',
    '# Pending branch-report candidates',
    JSON.stringify({ shown: candidates.length, omitted: selection.omitted, dedupedConsumedKinds: selection.dedupedConsumed.length, candidates }),
    '',
    '# Running nodes at risk (past half their timebox; propose staged successors that split or finish their work)',
    JSON.stringify(atRisk),
    '',
    '# Review tree',
    JSON.stringify({ branchCount: review.branchCount, activeBranchCount: review.activeBranchCount, groupedTeams: review.groupedTeams, escalations: review.escalations }),
    '',
    `Project: ${project.id}`,
  ].join('\n');
  const afterCandidateSection = JSON.stringify({ shown: candidates.length, omitted: selection.omitted, dedupedConsumedKinds: selection.dedupedConsumed.length, candidates });
  const beforeCandidateSection = JSON.stringify({
    shown: rawCandidates.length,
    omitted: Math.max(0, pendingCandidates.length - rawCandidates.length),
    dedupedConsumedKinds: 0,
    candidates: rawCandidates,
  });
  const beforeText = text
    .replace(JSON.stringify(reports), JSON.stringify(Array.isArray(branchRuns) ? branchRuns : []))
    .replace(afterCandidateSection, beforeCandidateSection);
  return {
    text,
    stats: {
      inputBytes: Buffer.byteLength(text, 'utf8'),
      inputBytesBefore: Buffer.byteLength(beforeText, 'utf8'),
      branchReportBytesBefore: branchBytesBefore,
      branchReportBytesAfter: branchBytesAfter,
      candidateBytesBefore,
      candidateBytesAfter,
      candidateCount: pendingCandidates.length,
      candidateShown: candidates.length,
      candidateOmitted: selection.omitted,
      dedupedConsumedKinds: selection.dedupedConsumed.length,
      branchReportCount: reports.length,
      previousRejectionCount: previousLeadFeedback?.rejectedCount ?? 0,
    },
  };
}

function leadPrompt(project, review, branchRuns, pendingCandidates = [], options = {}) {
  return leadPromptParts(project, review, branchRuns, pendingCandidates, options).text;
}


// Round 34: these are the named reasons a pending candidate can carry when the
// lead did not materialize it. They are stable machine-readable codes; `reason`
// keeps the lead's own sentence next to the code.
const LEAD_DECISION_CODES = new Set([
  'blocked_by_failed_source',
  'needs_human_scope_decision',
  'duplicate_of_consumed',
  'low_confidence_only',
  'deferred_by_pass_limit',
  'not_selected_by_lead',
  'lead_claimed_implemented_unapplied',
  'proposal_rejected',
  'implemented',
]);

function boundedText(value, max) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

function leadDecisionCode(row) {
  const rawDecision = typeof row?.decision === 'string' ? row.decision.trim().toLowerCase() : '';
  if (LEAD_DECISION_CODES.has(rawDecision)) return rawDecision;
  const rawReason = typeof row?.reason === 'string' ? row.reason.trim().toLowerCase() : '';
  for (const code of LEAD_DECISION_CODES) {
    if (rawReason === code || rawReason.startsWith(`${code}:`) || rawReason.startsWith(`${code} `)) return code;
  }
  return 'lead_declined';
}

/** Parse the lead's own per-candidate decisions, restricted to pending ids. */
function leadDecisionMap(output, pendingCandidates) {
  const pendingIds = new Set(pendingCandidates.map((candidate) => candidate.candidateId));
  const map = new Map();
  const rows = Array.isArray(output?.candidateDecisions) ? output.candidateDecisions : [];
  for (const row of rows) {
    const candidateId = typeof row?.candidateId === 'string' ? row.candidateId.trim() : '';
    if (!candidateId || !pendingIds.has(candidateId) || map.has(candidateId)) continue;
    map.set(candidateId, {
      decision: leadDecisionCode(row),
      reason: boundedText(row.reason, 1000) || 'lead gave no reason',
    });
  }
  return map;
}

const STRUCTURAL_REJECTION_CODES = new Set(['parent_already_has_successor', 'replacement_chain_exhausted']);

function rejectionReasonCode(result, candidate) {
  if (result?.code === 'candidate_not_pending') return 'duplicate_of_consumed';
  if (result?.code === 'max_proposals') return 'deferred_by_pass_limit';
  if (result?.code === 'replacement_chain_exhausted') return 'replacement_chain_exhausted';
  if (result?.code === 'invalid_timebox') return 'invalid_timebox';
  if (result?.code === 'resource_not_available') return 'resource_not_available';
  if (result?.code === 'quota_exceeded') return 'quota_exceeded';
  if (result?.code === 'provider_rate_limited') return 'provider_rate_limited';
  if (result?.code === 'invalid_needs') return 'invalid_needs';
  if (result?.code === 'parent_already_has_successor') {
    return candidate?.sourceStatus === 'failed' || candidate?.sourceStatus === 'cancelled'
      ? 'blocked_by_failed_source'
      : 'duplicate_of_consumed';
  }
  const reason = String(result?.reason ?? '');
  if (/replacement for .* already exists|already has a live successor/i.test(reason)) return 'duplicate_of_consumed';
  if (candidate?.lowConfidence) return 'low_confidence_only';
  if (/model/i.test(reason)) return 'needs_human_scope_decision';
  return 'proposal_rejected';
}

/** Every pending candidate gets one named decision, even if the lead omitted it. */
function candidateDecisionRows({ pendingCandidates, applied, project, nodes, leadDecisions }) {
  const resultsByCandidate = new Map();
  for (const result of applied?.proposalResults ?? []) {
    if (result?.candidateId && !resultsByCandidate.has(result.candidateId)) resultsByCandidate.set(result.candidateId, result);
  }
  const successful = new Set((applied?.createdCandidates ?? []).map((row) => row.candidateId).filter(Boolean));
  const consumedThisCycle = new Set(applied?.consumedCandidateIds ?? []);
  // Use prior consumptions for the "this branch was already advanced" fallback.
  // A retry created in this same cycle must not make its siblings look like
  // duplicates of an earlier consumed candidate.
  const consumedBranches = new Set((project?.candidateConsumptions ?? [])
    .filter((row) => !consumedThisCycle.has(row.candidateId))
    .map((row) => row.branchId)
    .filter(Boolean));
  const parentsOf = (node) => (Array.isArray(node.parentIds) && node.parentIds.length > 0 ? node.parentIds : (node.parentId ? [node.parentId] : []));
  return pendingCandidates.map((candidate) => {
    const result = resultsByCandidate.get(candidate.candidateId) ?? null;
    if (successful.has(candidate.candidateId) || result?.status === 'created') {
      return {
        candidateId: candidate.candidateId,
        branchId: candidate.branchId,
        sourceNodeId: candidate.sourceNodeId,
        kind: candidate.kind,
        lowConfidence: candidate.lowConfidence,
        decision: 'created',
        reasonCode: 'created',
        skipReason: null,
        reason: 'Host created the proposal node',
        nodeId: result?.nodeId ?? (applied?.createdCandidates ?? []).find((row) => row.candidateId === candidate.candidateId)?.nodeId ?? null,
      };
    }
    if (result?.status === 'rejected') {
      const reasonCode = rejectionReasonCode(result, candidate);
      return {
        candidateId: candidate.candidateId,
        branchId: candidate.branchId,
        sourceNodeId: candidate.sourceNodeId,
        kind: candidate.kind,
        lowConfidence: candidate.lowConfidence,
        decision: 'rejected',
        reasonCode,
        skipReason: reasonCode,
        reason: boundedText(result.reason, 1000),
        code: result.code ?? null,
        proposalIndex: result.index ?? null,
      };
    }
    const lead = leadDecisions.get(candidate.candidateId) ?? null;
    if (lead) {
      const code = lead.decision === 'implemented' ? 'lead_claimed_implemented_unapplied' : lead.decision;
      return {
        candidateId: candidate.candidateId,
        branchId: candidate.branchId,
        sourceNodeId: candidate.sourceNodeId,
        kind: candidate.kind,
        lowConfidence: candidate.lowConfidence,
        decision: 'lead_declined',
        reasonCode: code,
        skipReason: code,
        reason: lead.reason,
        leadDecision: lead.decision,
      };
    }
    let reasonCode = 'not_selected_by_lead';
    let reason = 'lead returned no proposal or decision for this candidate';
    if (candidate.lowConfidence) {
      reasonCode = 'low_confidence_only';
      reason = 'candidate confidence is below 0.5; the lead did not spend a proposal on it';
    } else if (candidate.sourceStatus === 'failed' || candidate.sourceStatus === 'cancelled') {
      reasonCode = 'blocked_by_failed_source';
      reason = `source ${candidate.sourceNodeId} is ${candidate.sourceStatus}; retry/replacement was not proposed`;
    } else if (consumedBranches.has(candidate.branchId)) {
      reasonCode = 'duplicate_of_consumed';
      reason = `branch ${candidate.branchId} already has a consumed candidate and was not advanced again`;
    } else if (nodes.some((node) => node.id !== candidate.branchId && parentsOf(node).includes(candidate.branchId) && node.status !== 'failed' && node.status !== 'cancelled')) {
      reasonCode = 'branch_already_advanced';
      reason = `branch ${candidate.branchId} already has a live child; the candidate was not selected`;
    } else if (candidate.kind === 'split' || candidate.kind === 'decouple') {
      reasonCode = 'needs_human_scope_decision';
      reason = `${candidate.kind} changes scope and needs an explicit scope decision`;
    }
    return {
      candidateId: candidate.candidateId,
      branchId: candidate.branchId,
      sourceNodeId: candidate.sourceNodeId,
      kind: candidate.kind,
      lowConfidence: candidate.lowConfidence,
      decision: 'not_selected',
      reasonCode,
      skipReason: reasonCode,
      reason,
    };
  });
}

function decisionSummary(decisions) {
  const counts = new Map();
  for (const row of decisions) {
    counts.set(row.reasonCode, (counts.get(row.reasonCode) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([code, count]) => `${code}=${count}`).join(', ');
}

function leadStallReason({ proposalCount, applied, decisions, pendingCount }) {
  const summary = decisionSummary(decisions);
  if (proposalCount === 0) {
    return `lead returned 0 proposals for ${pendingCount} pending candidate(s); ${summary || 'no candidate decisions'}`;
  }
  const firstRejection = applied?.rejected?.[0]?.reason;
  return firstRejection
    ? `lead made ${proposalCount} proposal(s) but created 0; first rejection: ${boundedText(firstRejection, 300)} (${summary})`
    : `lead made ${proposalCount} proposal(s) but created 0; ${summary || 'no candidate decisions'}`;
}

/**
 * Round 37: a rejected proposal must be visible to the next lead activation.
 * The cycle trace keeps the rejection; this compacts the most recent one into a
 * small prompt section (count + first reason, with up to three examples).
 */
function mostRecentLeadFeedback(cycles, currentCycleId) {
  for (const cycle of Array.isArray(cycles) ? cycles : []) {
    if (!cycle || cycle.id === currentCycleId) continue;
    const lead = cycle.lead;
    if (!lead) continue;
    const rejected = Array.isArray(lead.rejected) ? lead.rejected : [];
    const proposalRejections = (Array.isArray(lead.proposals) ? lead.proposals : [])
      .filter((proposal) => proposal?.status === 'rejected' && proposal?.rejection);
    const rows = rejected.length > 0 ? rejected : proposalRejections.map((proposal) => ({
      parentId: proposal.parentId,
      title: proposal.title,
      candidateId: proposal.candidateId,
      reason: proposal.rejection,
      code: null,
    }));
    if (rows.length === 0) continue;
    const first = rows[0];
    return {
      cycleId: cycle.id,
      proposalCount: Number(lead.proposalCount ?? lead.considered ?? 0),
      rejectedCount: rows.length,
      firstRejection: {
        parentId: first.parentId ?? null,
        candidateId: first.candidateId ?? null,
        title: boundedText(first.title, 300),
        reason: boundedText(first.reason, 1000),
        code: first.code ?? null,
      },
      rejected: rows.slice(0, 3).map((row) => ({
        parentId: row.parentId ?? null,
        candidateId: row.candidateId ?? null,
        title: boundedText(row.title, 200),
        reason: boundedText(row.reason, 500),
        code: row.code ?? null,
      })),
    };
  }
  return null;
}

/** Persist the lead's actual answer next to the Host's per-candidate decisions. */
function buildLeadTrace({ leadRun, applied, decisions, skipReason, input = null }) {
  const output = leadRun?.record?.output ?? null;
  const proposals = Array.isArray(output?.proposals) ? output.proposals : [];
  const results = new Map((applied?.proposalResults ?? []).map((row) => [row.index, row]));
  const leadRows = Array.isArray(output?.candidateDecisions) ? output.candidateDecisions : [];
  return {
    runId: leadRun?.record?.id ?? null,
    status: leadRun?.failure ? 'failed' : (output ? 'completed' : 'no_output'),
    error: leadRun?.record?.error ?? null,
    errorCode: leadRun?.record?.errorCode ?? null,
    errorDetail: leadRun?.record?.errorDetail ?? null,
    retryable: leadRun?.record?.retryable ?? null,
    timeoutMs: leadRun?.record?.timeoutMs ?? null,
    timeoutSource: leadRun?.record?.timeoutSource ?? null,
    analysis: boundedText(output?.analysis, 6000),
    note: boundedText(output?.note, 3000),
    needUserDecision: output?.needUserDecision === true,
    considered: proposals.length,
    proposalCount: proposals.length,
    proposals: proposals.slice(0, 50).map((proposal, index) => ({
      index,
      candidateId: typeof proposal?.candidateId === 'string' ? proposal.candidateId : null,
      parentId: proposal?.parentId ?? null,
      title: boundedText(proposal?.title, 300),
      status: results.get(index)?.status ?? (index >= (applied?.proposalResults?.length ?? 0) ? 'not_processed' : 'unknown'),
      nodeId: results.get(index)?.nodeId ?? null,
      rejection: results.get(index)?.reason ?? null,
    })),
    leadCandidateDecisions: leadRows.slice(0, 200).map((row) => ({
      candidateId: typeof row?.candidateId === 'string' ? row.candidateId : null,
      decision: typeof row?.decision === 'string' ? boundedText(row.decision, 200) : null,
      reason: boundedText(row?.reason, 1000),
    })),
    rejected: (applied?.rejected ?? []).slice(0, 50).map((row) => ({
      parentId: row?.parentId ?? null,
      title: boundedText(row?.title, 300),
      candidateId: row?.candidateId ?? null,
      reason: boundedText(row?.reason, 1000),
      code: row?.code ?? null,
      quota: row?.quota ?? null,
    })),
    throttle: applied?.throttle ?? null,
    decisions,
    candidateDecisions: decisions,
    decisionCounts: decisions.reduce((acc, row) => {
      acc[row.reasonCode] = (acc[row.reasonCode] ?? 0) + 1;
      return acc;
    }, {}),
    inputBytes: Number(leadRun?.record?.inputBytes) || Number(input?.inputBytes) || 0,
    inputBytesBefore: Number.isFinite(Number(input?.inputBytesBefore)) ? Number(input.inputBytesBefore) : null,
    branchReportBytesBefore: input?.branchReportBytesBefore ?? null,
    branchReportBytesAfter: input?.branchReportBytesAfter ?? null,
    candidateBytesBefore: input?.candidateBytesBefore ?? null,
    candidateBytesAfter: input?.candidateBytesAfter ?? null,
    candidateCount: input?.candidateCount ?? null,
    candidateShown: input?.candidateShown ?? null,
    candidateOmitted: input?.candidateOmitted ?? null,
    dedupedConsumedKinds: input?.dedupedConsumedKinds ?? null,
    skipReason,
  };
}

function chiefPrompt(project, node, review) {
  return [
    'You are the L2 chief. Decide one routed exception. You may keep, defer or withdraw the node.',
    'A keep requires at least one verified raw-data pointer and a non-empty evidence chain.',
    'Each verifiedEvidence item must be {nodeId, field, quote}. Allowed field values (exact): ' + EVIDENCE_FIELDS.join(', ') + '.',
    'field must be one of those exact literals, not a description; a missing or unknown field is rejected with the allowed list. quote must be text present in that field.',
    'For defer/withdraw, include a rationale. If an automatic rule selected the action, name it in ruleName and explain why withdraw is required instead of defer.',
    'Do not create nodes or run the experiment; the lead already materialized the optimistic p2 child.',
    `Budget: at most ${ROLE_BUDGETS.chief.maxQueries} read calls; finish within ${roleTimeoutMs(project, 'chief') / 1000} seconds.`,
    '',
    '# Pending node',
    JSON.stringify({ id: node.id, title: node.title, priority: node.priority, pendingHighReview: node.pendingHighReview }),
    '',
    '# Review tree',
    JSON.stringify({ branchCount: review.branchCount, escalations: review.escalations, reports: review.reports.map((r) => ({ branchId: r.branchId, health: r.health, evidence: r.evidence })) }),
    '',
    `Project: ${project.id}`,
  ].join('\n');
}

function advisorPrompt(project, snapshot, lens) {
  const custom = project.config?.prompts?.advisor;
  return [
    lens ? `Perspective for this review pass (one of several independent reviewers): ${lens}` : '',
    custom && custom.trim() ? custom.trim() : DEFAULT_ADVISOR_PROMPT,
    activeSkillSection(['advisor', 'reviewer'], project.id),
    '',
    '# Rules',
    '1. The payload is intentionally incomplete. `focus` holds up to 8 active leaves; navigate with',
    '   dag_query (filter by status / subtreeOf / depth / since / text) and dag_get(nodeIds). A parent must be',
    '   a completed node with a commit. It does NOT have to be a leaf: a node that already has children may',
    '   still receive a new successor, which is how a branch is re-opened from a historical state (an ancestor',
    '   that turned out to be missing an experiment, or whose verdict is now suspect). Only duplicate work is',
    '   rejected — the same hypothesis from the same parent.',
    '2. Size the proposal count to idle capacity: resources.free / resources.maxRunningNodes say how many',
    '   slots are idle. When free slots exceed the runnable nodes, propose 2-4 INDEPENDENT successors so the',
    '   queue does not drain; when capacity is tight (free < 2) propose only the best next step.',
    '   Never exceed policy.maxProposalsPerReviewer in one answer: the Host rejects the extras.',
    '3. Each proposal prompt must be self-contained: a fresh agent with only the project brief, the',
    '   parent worktree and ancestor summaries must be able to execute it.',
    '4. needs is an array of {key, amount}; keys must be in resources.pools and within the pool size.',
    `4b. ${timeboxLimitLine(project, 'advisor')}`,
    '5. Never re-propose a hypothesis in ledger.ruledOut, and build on ledger.confirmed. If the ledger is',
    '   empty, that is a signal to explore, not a licence to repeat the obvious. Record new hypotheses with',
    '   the ledger_update tool so later passes do not relitigate them.',
    '6. Do not duplicate an existing node or a recent proposal (recentProposals).',
    '7. A failed node with errorStage=timeout was killed deterministically: you may split the task,',
    '   extend its timebox with a concrete reason, try another approach, or abandon the branch.',
    '8. Return proposals: [] when nothing is worth doing.',
    '9. Submit your entire answer through structured_output.',
    '10. Optional: recommend a model for a proposal via recommendedModel {profileId or provider/model/reasoningEffort, rationale}.',
    '   It is only honored when the project enables advisor model selection and the Host allowlist accepts it.',
    '11. Optional: set executionProfile (or taskType mapped by config.execution.taskTypes) to select a',
    '    local execution runtime such as a Codex profile. The Host rejects unknown profiles.',
    '12. Keep the answer compact: `analysis` <= 800 characters and every proposal prompt <= 4000',
    '    characters. Long answers get truncated by the model gateway into invalid JSON (MALFORMED_RESPONSE)',
    '    and the whole pass is lost, so put the evidence in numbers, not prose.',
    '',
    resourcePromptSection(project, snapshot?.resources ?? null),
    '',
    '# Snapshot',
    // Compact JSON: the snapshot is dominated by candidateParents and pretty-printing
    // it costs ~13% of the prompt for no benefit to the model.
    JSON.stringify(snapshot),
  ].join('\n');
}

function schedulerPrompt(project, snapshot) {
  const custom = project.config?.prompts?.scheduler;
  const clusterSection = snapshot.cluster?.enabled
    ? [
        '# Two-layer authority (multi-machine / cluster mode)',
        '- You are the PROJECT-LEVEL experiment scheduler (an LLM). You only choose which planned node ids',
        '  should be started next and in what priority. You do NOT allocate GPUs and cannot reserve a card.',
        '- The CLUSTER COORDINATOR is a separate deterministic service. It is the final authority for',
        '  whole-GPU admission across all projects/machines: every node with needs.gpu>0 must acquire a',
        '  lease when it starts; if no card is free the node waits in the coordinator queue.',
        `- This DSH instance is machine-affine: it can only use GPUs on machine "${snapshot.cluster.machineId ?? 'unknown'}".`,
        '  You cannot choose a machine; the coordinator either grants a card on this machine or queues the node.',
        '- If resources.cluster.pools.gpu.free is 0, prefer starts: [] (or explicitly accept queueing for a',
        '  high-priority node and say so). Do not assume capacity beyond what resources.cluster reports.',
        '- resources.cluster.project.gpuQuota (if set) is the optional per-project GPU concurrency cap; never',
        '  propose starts that would exceed it.',
        '- If resources.cluster.fleet.enabled is true, a node with needs.machines>1 asks the coordinator for a',
        '  multi-machine whole-GPU lease and the Host runs its GPU workload via SSH/containers on those machines.',
        '  You still only choose node ids; you cannot choose which machines are granted.',
        '- resources.cluster.placementPolicy (if set) is the project\'s natural-language GPU allocation preference,',
        '  already compiled into hard requirements/preferences. If the matching free fleet machines are 0 (see',
        '  resources.cluster.fleetMachines labels/models), prefer starts: [] instead of queueing unnecessarily.',
      ].join('\n')
    : '';
  const base = custom && custom.trim()
    ? custom.trim()
    : DEFAULT_SCHEDULER_PROMPT;
  return [
    base,
    activeSkillSection(['scheduler'], project.id),
    clusterSection,
    '',
    '# Rules',
    '1. Only choose nodeIds from planned.',
    snapshot.cluster?.enabled
      ? '2. Never claim a GPU is reserved: runtime acquires a whole-GPU lease from the coordinator at start; if unavailable the node enters the coordinator queue.'
      : '2. Chosen needs plus resources.held must stay within resources.pools; running + chosen must not exceed maxRunningNodes.',
    '3. Array order is priority. Prefer cheap, high-information nodes that unblock later work.',
    '4. starts: [] is valid when waiting is better.',
    '5. Submit your entire answer through structured_output.',
    '',
    '# Snapshot',
    JSON.stringify(snapshot, null, 2),
  ].filter((line, index, lines) => !(line === '' && lines[index - 1] === '')).join('\n');
}

/** Round 38: recover the durable turn error when the live child event was missed. */
async function sessionFailure(ctx, sessionId) {
  try {
    const snapshot = await ctx.sessionQuery.readSurface(sessionId);
    const events = Array.isArray(snapshot?.events) ? snapshot.events : [];
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event?.type === 'turn/end' && event.data?.error) return event.data.error;
    }
  } catch {
    // surface unavailable
  }
  return null;
}

async function sessionUsage(ctx, sessionId) {
  const totals = { inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, toolCalls: 0 };
  try {
    const snapshot = await ctx.sessionQuery.readSurface(sessionId);
    for (const event of snapshot?.events ?? []) {
      if (typeof event?.type === 'string' && /tool/.test(event.type) && !/result/.test(event.type)) totals.toolCalls += 1;
      if (event?.type !== 'assistant/message') continue;
      const usage = event?.data?.usage;
      if (!usage) continue;
      totals.inputTokens += usage.inputTokens ?? 0;
      totals.outputTokens += usage.outputTokens ?? 0;
      totals.cacheReadTokens += usage.cacheReadTokens ?? 0;
      totals.cacheWriteTokens += usage.cacheWriteTokens ?? 0;
      totals.totalTokens += usage.totalTokens ?? ((usage.inputTokens ?? 0) + (usage.outputTokens ?? 0));
    }
  } catch {
    // surface unavailable
  }
  if (totals.totalTokens === 0) totals.totalTokens = totals.inputTokens + totals.outputTokens;
  return totals;
}

function mergeAdvisorOutputs(project, outputs) {
  const max = project.config.advisor?.maxProposalsPerPass ?? 3;
  // Per-reviewer cap: one lens cannot fill the whole pass, otherwise a single
  // chatty reviewer crowds out every other perspective (and the DAG stays one
  // node wide). Independent reviewers each get their own slice of the budget.
  const perReviewer = Math.max(1, project.config.advisor?.maxProposalsPerReviewer ?? 2);
  const seen = new Set();
  const proposals = [];
  for (const output of outputs) {
    if (!output || typeof output !== 'object') continue;
    let taken = 0;
    for (const proposal of Array.isArray(output.proposals) ? output.proposals : []) {
      if (taken >= perReviewer) break;
      const key = `${proposal?.parentId ?? ''}::${promptHash(proposal?.prompt ?? '')}`;
      if (seen.has(key)) continue;
      seen.add(key);
      proposals.push(proposal);
      taken += 1;
    }
  }
  return {
    analysis: outputs
      .map((output) => (typeof output?.analysis === 'string' ? output.analysis : ''))
      .filter(Boolean)
      .join('\n\n---\n\n'),
    proposals: proposals.slice(0, max),
    needUserDecision: outputs.some((output) => output?.needUserDecision === true),
    note: outputs
      .map((output) => (typeof output?.note === 'string' ? output.note : ''))
      .filter(Boolean)
      .join(' | '),
    aggregatedFrom: outputs.length,
  };
}

function blocksText(blocks) {
  if (!Array.isArray(blocks)) return '';
  return blocks
    .map((block) => (block && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
}

function runId() {
  return `run-${randomUUID().slice(0, 8)}`;
}

function cycleId() {
  return `cyc-${randomUUID().slice(0, 8)}`;
}

/**
 * @param {{ctx: object, store: object, git: object, runtime: object}} deps
 */
/** #5B (08 report): node references in a proposal prompt must be ancestors.
 * The lead sometimes writes "needs the conclusion of n-0105" while wiring the
 * parent edge to n-0104 — a structural deadlock no fallback can restore,
 * because the deferred child hangs off the wrong parent. Scan the prompt for
 * node ids and verify each is reachable through the proposed parents' chains;
 * an unreachable reference rejects the proposal so the lead re-wires it.
 * Exported for unit tests. */
export function unreachableNodeReferences(proposal, nodes, parentIds) {
  const prompt = `${proposal?.title ?? ''}\n${proposal?.prompt ?? ''}`;
  const referenced = [...new Set([...prompt.matchAll(/\bn-\d{3,6}\b/g)].map((match) => match[0]))];
  if (referenced.length === 0) return [];
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const parentsOf = (node) => (Array.isArray(node?.parentIds) && node.parentIds.length > 0 ? node.parentIds : (node?.parentId ? [node.parentId] : []));
  const reachable = new Set();
  const queue = [...parentIds];
  let guard = 0;
  while (queue.length > 0 && guard < 20000) {
    guard += 1;
    const id = queue.shift();
    if (reachable.has(id)) continue;
    reachable.add(id);
    const node = byId.get(id);
    if (node) queue.push(...parentsOf(node));
  }
  return referenced.filter((id) => byId.has(id) && !reachable.has(id));
}

/**
 * joinMode='synthesize' (wave32): the Host writes the merged record itself
 * instead of handing the join to a worker session. Keeping the node shape in a
 * pure function lets the shape be tested without a live store or git.
 */
export function buildSynthesizedMerge({
  projectId, nodeId, title, prompt, successCriteria = '', parents, ids, taskType,
  timeboxMinutes, worktreeRoot, now = Date.now(),
}) {
  const primary = parents[0];
  const heads = parents.map((parent) => ({ nodeId: parent.id, headCommit: parent.git?.headCommit ?? null }));
  const reportText = [
    `Synthesized merge of ${ids.join(', ')} (Host-side, no worker session).`,
    ...heads.map((row) => `- ${row.nodeId} at ${row.headCommit ?? 'unknown'}`),
    'No file conflicts were resolved here: each parent branch already stands on its own commit.',
    'Anything that needs a real three-way merge is left to the planner as a normal node.',
  ].join('\n');
  return {
    id: nodeId,
    projectId,
    title,
    prompt,
    successCriteria,
    status: 'completed',
    kind: 'merge',
    parentId: primary.id,
    parentIds: ids,
    createdBy: 'user',
    createdByRunId: null,
    execution: { profile: 'dsh', driver: 'dsh' },
    taskType,
    needs: {},
    timeboxMs: timeboxMinutes * 60_000,
    anchorSessionId: newSessionId(),
    sessionId: newSessionId(),
    deadlineAt: null,
    attempts: [],
    reportText,
    report: null,
    merge: {
      primaryParentId: primary.id,
      parentIds: ids,
      state: 'synthesized',
      conflictFiles: [],
      prepared: heads,
      synthesizedAt: now,
    },
    git: {
      branch: `dshex/${projectId}/${nodeId}`,
      worktreePath: path.join(worktreeRoot, nodeId),
      baseCommit: primary.git.headCommit,
      headCommit: primary.git.headCommit,
    },
    timestamps: { createdAt: now, lastActivityAt: now, plannedAt: now, runnableAt: now, startedAt: now, finishedAt: now, updatedAt: now },
  };
}

export function createOrchestrator({ ctx, store, git, runtime, cluster, kernel }) {
  /**
   * Review claims (QA Q9): one expert at a time may propose a successor for one
   * parent. The board is liveness state; durable claim events are written by
   * the intent log once the expert runtime lands.
   */
  const reviewClaims = createReviewClaimBoard();
  const ledgerReader = createLedgerReader({ store });
  const controllerHandles = new Map();
  const controllerLocks = new Map();
  const roleActivations = new Map(); // sessionId -> { activation, projectId, record }
  const cycleLocks = new Map(); // projectId -> promise
  const lifetime = new AbortController();

  function roleModel(project, role) {
    const configured = project.config?.models?.[role];
    if (configured && configured.provider && configured.model) {
      return {
        provider: configured.provider,
        model: configured.model,
        ...(configured.reasoningEffort ? { reasoningEffort: configured.reasoningEffort } : {}),
      };
    }
    const current = ctx.agentDefaultModel.currentSelection();
    return {
      provider: current.provider,
      model: current.model,
      ...(current.reasoningEffort ? { reasoningEffort: current.reasoningEffort } : {}),
    };
  }

  function requireProject(projectId) {
    const project = store.getProject(projectId);
    if (!project) throw new LabError('project_not_found', `unknown project: ${projectId}`, 404);
    return project;
  }

  async function commitMutations(projectId, mutations, options = {}) {
    if (!kernel?.executor) throw new LabError('unavailable', 'orchestrator requires kernel.executor', 503);
    const spec = {
      actor: options.actor ?? { kind: 'system', id: options.source ?? 'orchestrator' },
      causeId: options.causeId ?? `orchestrator:${projectId}`,
      mutations,
    };
    const result = store.isProjectLocked?.(projectId) === true
      ? await store.withWritePermit(() => kernel.executor.commitLocked(projectId, spec))
      : await kernel.executor.commit(projectId, spec);
    if (result.ok !== true) throw new LabError(result.code ?? 'commit_failed', result.message ?? 'commit failed', 500);
    return result;
  }

  async function persistEvent(project, type, payload = {}) {
    return commitMutations(project.id, [{
      op: 'event.record',
      type,
      ...(payload.nodeId ? { nodeId: payload.nodeId } : {}),
      data: payload.data ?? {},
    }], { causeId: payload.causeId ?? `${type}:${project.id}` });
  }

  async function saveRun(projectId, record, eventType = 'run/saved', eventData = undefined) {
    return commitMutations(projectId, [{
      op: 'run.put',
      run: record,
      eventType,
      ...(eventData ? { eventData } : {}),
    }], { causeId: `${eventType}:${record.id}` });
  }

  async function ensureController(project) {
    const existing = ctx.agents.get(project.controllerSessionId);
    if (existing) return existing;
    // Reviewer panels call this concurrently for the same project.
    if (controllerLocks.has(project.id)) return controllerLocks.get(project.id);
    const promise = (async () => {
      const setup = async (agentCtx) => {
        await ctx.agentPresets.mount(agentCtx, 'lab-controller');
      };
      const model = roleModel(project, 'controller');
      let sessionId = project.controllerSessionId;
      let handle = null;
      try {
        handle = await ctx.agents.resume({ resumeSessionId: sessionId, setup });
        // DSH ≥0.2.2-rc.5 refuses children under a delegated (`origin: subagent`)
        // session resumed in a new host process: it has no active runtime owner.
        // Older builds expose no rootOf and accept the resumed handle as before.
        if (typeof ctx.subagents.rootOf === 'function') {
          try {
            ctx.subagents.rootOf(handle.agent);
          } catch {
            handle = null;
          }
        }
      } catch {
        handle = null;
      }
      if (handle === null) {
        // Mint a fresh root controller (no `origin`) so it can own its subagent tree
        // in this process, and persist it for later host starts.
        sessionId = newSessionId();
        handle = await ctx.agents.create({
          sessionId,
          meta: { cwd: project.repo.path, agentPreset: 'lab-controller' },
          agentOptions: model,
          setup,
        });
        await commitMutations(project.id, [{
          op: 'project.update',
          set: { controllerSessionId: sessionId },
        }], { causeId: `controller:${project.id}` });
      }
      controllerHandles.set(sessionId, handle);
      return handle.agent;
    })();
    controllerLocks.set(project.id, promise);
    try {
      return await promise;
    } finally {
      controllerLocks.delete(project.id);
    }
  }

  /** Per-project advisor wall-clock budget (seconds -> ms), with the measured default. */

  async function runRole(project, role, cycle, promptText, schema, inputSnapshot, options = {}) {
    // The Host provider validates this before an activation starts; failing
    // here names the role and prevents a malformed schema from becoming a
    // silent lead-stage skip after the branch reports have already failed.
    assertModelSchema(schema, role);
    const controller = await ensureController(project);
    const id = runId();
    const sessionId = newSessionId();
    const model = options.modelOverride
      ? { ...options.modelOverride }
      : roleModel(project, role);
    const preset = ROLE_PRESETS[role] ?? 'lab-scheduler';
    const roleBudget = ROLE_BUDGETS[role] ?? null;
    const maxQueries = Number.isFinite(Number(options.maxQueries)) ? Number(options.maxQueries) : roleBudget?.maxQueries ?? null;
    const resolvedTimeoutMs = Number(options.timeoutMs);
    const timeoutMs = Math.max(
      30_000,
      Math.min(1_800_000, Number.isFinite(resolvedTimeoutMs) && resolvedTimeoutMs > 0
        ? resolvedTimeoutMs
        : roleTimeoutMs(project, role)),
    );
    const timeoutSource = roleTimeoutSource(project, role);
    const record = {
      id,
      projectId: project.id,
      cycleId: cycle.id,
      role,
      ...(options.expertId ? { expertId: options.expertId } : {}),
      sessionId,
      model,
      status: 'running',
      inputSnapshot,
      lens: options.lens ?? null,
      preset,
      timeoutMs,
      timeoutSource,
      budget: maxQueries ? { maxQueries, timeoutMs } : { timeoutMs },
      startedAt: Date.now(),
      // Observability: the real prompt size in bytes, and the snapshot size as
      // a separate regression metric (B3 in the observability package).
      inputBytes: Buffer.byteLength(promptText, 'utf8'),
      snapshotBytes: Buffer.byteLength(JSON.stringify(inputSnapshot ?? {}), 'utf8'),
    };
    await saveRun(project.id, record, `${role}/started`, { runId: id, cycleId: cycle.id });

    let activation;
    let result = null;
    let failure = null;
    let syntheticFailure = false;
    let childError = null;
    let childAgent = null;
    let offChildError = null;
    try {
      activation = await startActivation(ctx, {
        provider: 'spawn',
        label: `mirl-${role}${options.expertId ? `:${String(options.expertId).slice(0, 24)}` : ''}${options.lens ? `-${options.lens.slice(0, 20)}` : ''}/${project.id}`,
        delivery: 'caller',
        signal: lifetime.signal,
        childId: sessionId,
        request: {
          parent: controller,
          cwd: project.repo.path,
          prompt: [{ type: 'text', text: promptText }],
          agentPreset: preset,
          agentOptions: model,
          outputSchema: schema,
        },
      });
      roleActivations.set(sessionId, { activation, projectId: project.id, record });
      // The subagent seam reports a child-level failure as stopReason=error and
      // deliberately does not include the original exception on the result.
      // The child's scoped event is the only place the cause survives.
      childAgent = ctx.agents?.get?.(sessionId) ?? null;
      if (childAgent?.ctx?.on) {
        try {
          offChildError = childAgent.ctx.on('agent/error', (payload) => {
            if (payload?.agent && payload.agent !== childAgent) return;
            childError = payload?.error ?? childError;
          });
        } catch {
          // The activation result remains the primary observation.
        }
      }
      result = await Promise.race([
        activation.result,
        new Promise((_, reject) => {
          const timer = setTimeout(
            () => reject(new LabError('run_timeout', `${role} run exceeded ${timeoutMs / 1000}s (role=${role}, timeoutMs=${timeoutMs}, source=${timeoutSource})`, 504)),
            timeoutMs,
          );
          timer.unref?.();
        }),
      ]);
      if (result?.stopReason !== 'completed') {
        failure = new Error(`${role} stopped: ${result?.stopReason} (timeoutMs=${timeoutMs}, source=${timeoutSource})`);
        syntheticFailure = true;
      }
    } catch (error) {
      failure = error;
    } finally {
      try {
        if (typeof offChildError === 'function') offChildError();
      } catch {
        // listener already detached
      }
      roleActivations.delete(sessionId);
      if (activation) {
        try {
          await activation.dispose();
        } catch {
          // already settled
        }
      }
    }

    record.endedAt = Date.now();
    record.usage = await sessionUsage(ctx, sessionId);
    const rawText = blocksText(result?.output);
    if (!childError) childError = await sessionFailure(ctx, sessionId);
    let missingStructured = false;
    if (!failure && maxQueries && Number(record.usage.toolCalls ?? 0) > maxQueries) {
      failure = new LabError('query_budget_exceeded', `${role} used ${record.usage.toolCalls} tool calls, budget ${maxQueries}`, 429);
    }
    // A schema-backed activation must commit a structured result. Some provider
    // failures end as `completed` without one; make that observable instead of
    // silently treating the run as a successful empty answer.
    if (!failure && result && (result.structured === undefined || result.structured === null)) {
      missingStructured = true;
      failure = new Error(`${role} completed without a valid structured result`);
    }
    if (!failure && typeof result?.structured === 'string') {
      try {
        JSON.parse(result.structured);
      } catch (error) {
        failure = error;
      }
    }
    if (failure) {
      const info = classifyRoleFailure({
        role,
        failure,
        childError,
        result,
        stopReason: result?.stopReason ?? null,
        rawText,
        syntheticFailure,
        missingStructured,
        hasStructured: result?.structured !== undefined && result?.structured !== null,
      });
      record.status = 'failed';
      record.stopReason = 'error';
      record.error = info.error;
      record.errorCode = info.errorCode;
      record.errorDetail = info.errorDetail;
      record.retryable = info.retryable;
      record.failureSummary = formatRoleFailure(record);
      record.partialOutput = rawText ? rawText.slice(0, 2000) : null;
    } else {
      record.status = 'completed';
      record.stopReason = 'completed';
      record.output = result?.structured ?? null;
      if (record.output && typeof record.output.analysis === 'string') record.analysis = record.output.analysis;
      if (!record.output) record.rawText = rawText;
    }
    await saveRun(project.id, record, `${role}/finished`, {
      runId: id,
      status: record.status,
      error: record.error ?? null,
      errorCode: record.errorCode ?? null,
      retryable: record.retryable ?? null,
      errorDetail: record.errorDetail ?? null,
      created: record.createdNodeIds?.length ?? 0,
    });
    return { record, failure };
  }

  function normalizeNeeds(raw, project) {
    if (raw === undefined || raw === null) return { needs: {}, code: null, error: null };
    // Two callers exist: advisor structured output sends [{key, amount}] while
    // the agent tool / project config use the compact {gpu: 4} form. Accept
    // both here so a user-facing `successor` call cannot fail on a shape the
    // tool description advertises.
    let entries;
    if (Array.isArray(raw)) {
      entries = raw;
    } else if (typeof raw === 'object') {
      entries = Object.entries(raw).map(([key, amount]) => ({ key, amount }));
    } else {
      return { needs: {}, code: 'invalid_needs', error: 'needs must be an object {gpu: 4} or an array of {key, amount}' };
    }
    const pools = project.config.resourcePools ?? {};
    const availableLabel = resourceAvailabilityLabel(project);
    const needs = {};
    for (const item of entries) {
      // Round 40: accept the compact string shorthand (needs: ["gpu"]) as a
      // request for one unit. The unknown-key error must not degrade to
      // "needs[].key is required" for the shape a model actually sends.
      const key = typeof item === 'string'
        ? item.trim()
        : (typeof item?.key === 'string' ? item.key.trim() : '');
      const amount = typeof item === 'string' ? 1 : Number(item?.amount);
      if (!key) return { needs: {}, code: 'invalid_needs', error: 'needs[].key is required' };
      if (!Number.isInteger(amount) || amount < 0) return { needs: {}, code: 'invalid_needs', error: `needs[${key}] must be a non-negative integer` };
      if (key === 'machines') {
        if (amount < 1 || amount > 8) return { needs: {}, code: 'invalid_needs', error: 'needs[machines] must be 1..8' };
        needs.machines = amount;
        continue;
      }
      if (!(key in pools)) {
        return {
          needs: {},
          code: 'resource_not_available',
          error: `unknown resource: ${key} (available: ${availableLabel}; ${RESOURCE_OMIT_ADVICE})`,
        };
      }
      const total = Number(pools[key] ?? 0);
      if (amount > total) {
        return {
          needs: {},
          code: 'resource_not_available',
          error: `needs ${key}=${amount} exceeds pool ${key}=${total} (available: ${availableLabel}; ${RESOURCE_OMIT_ADVICE})`,
        };
      }
      needs[key] = (needs[key] ?? 0) + amount;
    }
    return { needs, code: null, error: null };
  }

  function checkProposal(project, proposal, nodes, candidate = null) {
    const parentId = typeof proposal?.parentId === 'string' ? proposal.parentId : '';
    if (!parentId) return { ok: false, reason: 'parentId is required' };
    const parent = nodes.find((node) => node.id === parentId);
    if (!parent || parent.status !== 'completed') return { ok: false, reason: `parent ${parentId} is not completed` };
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
      var referenceWarning = unreachable.length > 0
        ? `prompt references ${unreachable.join(', ')} but no proposed parent chain reaches it (parentId=${parentId}); treat the citation as context, not a data dependency`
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
    const children = nodes.filter((node) => node.id !== parentId && parentsOf(node).includes(parentId));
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
    if (prompt.length < 10 || prompt.length > 8000) return { ok: false, reason: 'prompt must be 10..8000 characters' };
    const rawNeeds = proposal?.needs === undefined || proposal?.needs === null ? source?.needs : proposal.needs;
    const { needs, code: needsCode, error } = normalizeNeeds(rawNeeds, project);
    if (error) return { ok: false, code: needsCode, reason: error };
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
      return { ok: false, reason: 'duplicate proposal (same parent and prompt hash)' };
    }
    if (nodes.length >= (project.config.maxNodes ?? 1024)) return { ok: false, reason: 'maxNodes reached' };
    let execution;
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
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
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
        needs,
        timeboxMinutes,
        ...(proposal.cpuOnly === true ? { cpuOnly: true } : {}),
        model: null,
        execution,
        ...(replacingFailedSource ? { replacesNodeId: replacementTarget } : {}),
      },
    };
  }

  /** Commit the parent's frozen version and tag it once. */
  async function sealParent(project, parent, head) {
    if (parent.timestamps?.sealedAt) return;
    // Branch names and tags share the same dshex/... namespace; suffix the tag so
    // `git merge <branch>` never sees an ambiguous refname.
    const tag = `dshex-sealed/${project.id}/${parent.id}`;
    try {
      await git.tagCommit(project.repo.path, tag, head);
    } catch {
      // Tag failure is recorded by later reconciliation; the node is still sealed.
    }
    parent.timestamps = { ...(parent.timestamps ?? {}), sealedAt: Date.now() };
    await commitMutations(project.id, [{
      op: 'node.put',
      node: parent,
      eventType: 'node/sealed',
      eventData: { tag, headCommit: head },
    }], { causeId: `seal:${parent.id}` });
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
      ...(meta.branchFromHistoricalState ? { branchFromHistoricalState: true } : {}),
      ...(spec.replacesNodeId ? { replacesNodeId: spec.replacesNodeId } : {}),
      ...(meta.reviewLevel ? { reviewLevel: meta.reviewLevel, ratifiedBy: null } : {}),
      ...(meta.pendingHighReview ? { pendingHighReview: meta.pendingHighReview, highReview: { status: 'pending', openedAt: meta.pendingHighReview.openedAt } } : {}),
      ...(meta.expected ? { expected: meta.expected, expectedBaseline: meta.expectedBaseline ?? null } : {}),
      ...(spec.model ? { model: spec.model } : {}),
      execution: executionSnapshot(spec.execution ?? resolveExecutionProfile(project, { inheritExecution: parent.execution })),
      taskType: spec.execution?.taskType ?? '',
      needs: spec.needs ?? {},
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

  /** Create a planned child from a completed parent, commit and seal the parent. */
  async function createChild(project, parent, spec, meta) {
    // Advisor/lead materialization: a node with empty needs cannot launch any
    // real work, and auto mode starts it within seconds, so the operator never
    // gets a chance to fill it in. Require an explicit declaration up front.
    const pools = project.config?.resourcePools ?? {};
    const hasPools = Object.values(pools).some((amount) => Number(amount) > 0);
    const declared = Object.values(spec.needs ?? {}).some((amount) => Number(amount) > 0);
    if (hasPools && meta.createdBy !== 'user' && meta.createdBy !== 'seed' && !declared && spec.cpuOnly !== true) {
      throw new LabError('needs_required',
        'this project has resource pools: advisor-created nodes must declare needs (e.g. {"gpu":8}) or set cpuOnly:true for a node that needs no accelerator', 422);
    }
    parent = structuredClone(parent);
    const now = Date.now();
    let head = parent.git?.headCommit ?? null;
    const commit = await git.commitWorktree(project, parent, `dshex(${parent.id}): ${parent.title} (seal)`);
    head = commit.head;
    parent.git.headCommit = head;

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
      execution: executionSnapshot(spec.execution ?? resolveExecutionProfile(project, { inheritExecution: parent.execution })),
      taskType: spec.execution?.taskType ?? '',
      needs: spec.needs ?? {},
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
        parentId: parent.id,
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
      const codesKey = [...(meta.escalation.codes ?? [])].sort().join(',');
      const alreadyReported = (project.reviewEscalations ?? []).some((prior) => prior
        && prior.branchId === meta.escalation.branchId
        && prior.epoch === meta.escalation.epoch
        && [...(prior.codes ?? [])].sort().join(',') === codesKey);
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
    await commitMutations(project.id, mutations, { causeId: `create:${nodeId}` });

    await sealParent(project, parent, head);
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

  async function applyAdvisorOutput(projectId, cycle, output, pendingCandidates = []) {
    const applied = { createdNodeIds: [], rejected: [], consumedCandidateIds: [], createdCandidates: [], proposalResults: [] };
    if (!output || typeof output !== 'object') {
      applied.rejected.push({ reason: 'advisor run had no structured output' });
      return applied;
    }
    const proposals = Array.isArray(output.proposals) ? output.proposals : [];
    const expertId = `advisor:${cycle.advisorRunId ?? cycle.id}`;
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
      const max = project.config.advisor?.maxProposalsPerPass ?? 3;
      const extra = proposals.slice(max);
      for (const [extraIndex, proposal] of extra.entries()) {
        const reason = `maxProposalsPerPass=${max}`;
        const candidateId = typeof proposal?.candidateId === 'string' && proposal.candidateId.trim() ? proposal.candidateId.trim() : null;
        applied.rejected.push({ parentId: proposal?.parentId ?? null, title: proposal?.title ?? null, candidateId, reason, code: 'max_proposals' });
        applied.proposalResults.push({ index: max + extraIndex, candidateId, parentId: proposal?.parentId ?? null, title: proposal?.title ?? null, status: 'rejected', reason, code: 'max_proposals', nodeId: null });
      }
      let availableCandidates = [...pendingCandidates];
      for (const [proposalIndex, proposal] of proposals.slice(0, max).entries()) {
        project = requireProject(projectId);
        const nodes = store.listNodes(projectId);
        const result = {
          index: proposalIndex,
          candidateId: typeof proposal?.candidateId === 'string' && proposal.candidateId.trim() ? proposal.candidateId.trim() : null,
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
        if (candidateSelection.candidate) result.candidateId = candidateSelection.candidate.candidateId;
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
          const hierarchy = cycle.hierarchy?.enabled ? cycle.hierarchy : null;
          const parentBranchId = hierarchy ? branchIdOf(check.parent.id, new Map(nodes.map((node) => [node.id, node]))) : null;
          const reasonCodes = hierarchy?.escalations?.[parentBranchId] ?? [];
          const now = Date.now();
          const epoch = String(project.config?.reviewEpoch ?? project.revision ?? 0);
          // Dedup (acceptance requirement 三): the same hypothesis must not
          // escalate twice in one epoch — 246 ms apart, the lead fired the same
          // escalation twice and only maxEscalationsPerEpoch stopped the flood.
          // The fingerprint includes the initiator (leadId), branch, source
          // parent and the sorted reason codes; a repeat is denied WITHOUT
          // consuming quota, and the record now carries a trigger row so the
          // labloop gate can consume lead-initiated escalations uniformly.
          const escalationFingerprint = `${'lab-lead'}:${parentBranchId ?? ''}:${check.parent.id}:${[...reasonCodes].sort().join('+')}:${epoch}`;
          const alreadyEscalated = (Array.isArray(project.reviewEscalations) ? project.reviewEscalations : [])
            .some((row) => row?.fingerprint === escalationFingerprint);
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
          const reviewMeta = {
            createdBy: hierarchy ? 'lab-lead' : 'advisor',
            runId: cycle.leadRunId ?? cycle.advisorRunId,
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
          const parent = store.getNode(projectId, check.parent.id);
          if (parent) {
            parent.review = {
              reviewedAt: Date.now(),
              reviewedHeadCommit: parent.git?.headCommit ?? null,
              runId: cycle.advisorRunId,
              decision: 'proposed',
            };
            await commitMutations(projectId, [{
              op: 'node.put',
              node: parent,
              eventType: 'node/reviewed',
              eventData: { decision: 'proposed', runId: cycle.advisorRunId },
            }], { causeId: `review:${parent.id}` });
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
      const reviewedParents = new Set(proposals.map((proposal) => proposal?.parentId));
      project = requireProject(projectId);
      const nodes = store.listNodes(projectId);
      const parentIds = (node) => (Array.isArray(node.parentIds) && node.parentIds.length > 0 ? node.parentIds : (node.parentId ? [node.parentId] : []));
      const withChildren = new Set();
      const pendingParents = new Set();
      for (const node of nodes) {
        if (node.status === 'proposed') {
          for (const id of parentIds(node)) pendingParents.add(id);
          continue;
        }
        for (const id of parentIds(node)) withChildren.add(id);
      }
      for (const node of nodes) {
        if (node.status !== 'completed' || withChildren.has(node.id) || pendingParents.has(node.id)) continue;
        if (reviewedParents.has(node.id)) continue;
        node.review = {
          reviewedAt: Date.now(),
          reviewedHeadCommit: node.git?.headCommit ?? null,
          runId: cycle.advisorRunId,
          decision: 'none',
        };
        await commitMutations(projectId, [{
          op: 'node.put',
          node,
          eventType: 'node/reviewed',
          eventData: { decision: 'none', runId: cycle.advisorRunId },
        }], { causeId: `review:${node.id}` });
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
    const starts = Array.isArray(output.starts) ? output.starts.slice(0, 20) : [];
    for (const item of starts) {
      const nodeId = typeof item?.nodeId === 'string' ? item.nodeId : '';
      const planned = store.getNode(projectId, nodeId);
      if (!planned || planned.status !== 'planned') {
        applied.rejected.push({ nodeId, reason: 'not a planned node' });
        continue;
      }
      try {
        const launchContext = structuredClone(planned);
        const result = await runtime.start(projectId, nodeId);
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
      escalations: review.escalations,
      reports: review.reports.map((report) => ({
        branchId: report.branchId,
        health: report.health,
        nodeCount: report.nodeCount,
        totalNodes: report.totalNodes,
        escalate: report.escalate,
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
    const due = store.listNodes(projectId).filter((node) => node.pendingHighReview
      && Number(node.pendingHighReview.deadlineAt) > 0
      && Number(node.pendingHighReview.deadlineAt) <= now);
    const resolved = [];
    for (const node of due) {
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
      const commit = await kernel.executor.commit(projectId, {
        actor: { kind: 'system', id: 'high-review-sweeper' },
        mutations: [{ op: 'node.put', node: next, eventType: 'node/high_review_unreviewed', eventData: { deadlineAt: node.pendingHighReview.deadlineAt, reasonCode: 'window_timeout', resolvedBy: 'system:high-review-sweeper' } }],
        causeId: `high-review:${node.id}:timeout`,
      });
      if (commit.ok === true) resolved.push(node.id);
    }
    return resolved;
  }

  async function applyChiefActivation(projectId, node, output) {
    const project = requireProject(projectId);
    const decision = {
      action: output?.decision,
      reasonCode: typeof output?.reasonCode === 'string' ? output.reasonCode : null,
      verifiedEvidence: Array.isArray(output?.verifiedEvidence) ? output.verifiedEvidence : [],
      evidenceChain: Array.isArray(output?.evidenceChain) ? output.evidenceChain : (node.pendingHighReview?.evidenceChain ?? []),
    };
    const errors = validateChiefDecision(decision, store.listNodes(projectId));
    if (errors.length > 0) return { ok: false, errors };
    const now = Date.now();
    const actor = { kind: 'chief', id: 'lab-chief' };
    const provenance = highReviewResolution({
      action: decision.action,
      reasonCode: decision.reasonCode,
      rationale: output?.rationale,
      actor,
      ruleName: output?.ruleName,
      whyNotDefer: output?.whyNotDefer,
      at: now,
    });
    const next = structuredClone(node);
    next.pendingHighReview = null;
    next.highReview = {
      ...(node.highReview ?? {}),
      decision: decision.action,
      status: decision.action === 'defer' ? 'deferred' : decision.action === 'withdraw' ? 'withdrawn' : 'kept',
      resolvedAt: now,
      resolvedBy: { kind: 'chief', id: 'lab-chief' },
      resolvedByRef: provenance.resolvedBy,
      reasonCode: provenance.reasonCode,
      rationale: provenance.rationale,
      ...(provenance.rule ? { rule: provenance.rule } : {}),
      evidenceChain: decision.evidenceChain,
    };
    if (decision.action === 'defer') next.priority = { ...(next.priority ?? {}), class: 'deferred', by: 'lab-chief', reason: `high-review veto: defer (${provenance.reasonCode})`, at: now };
    if (decision.action === 'withdraw') {
      next.status = 'cancelled';
      next.cancelledAt = now;
      next.cancelledBy = actor;
      next.cancelReason = provenance.cancelReason;
      next.cancelReasonText = provenance.cancelReasonText;
    }
    if (decision.action === 'keep') next.ratifiedBy = 'lab-chief';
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
    }], { causeId: `high-review:${node.id}:${decision.action}`, actor });
    return { ok: true, node: next };
  }

  /**
   * B11: a real hierarchy pass. A completed/failed branch event activates L0;
   * only after the bounded BranchReports does L1 materialize; L2 is activated
   * only for a routed pending window. The old advisor pass is not used in
   * hierarchy mode, so `createdBy=lab-lead` is a real lead activation result,
   * not a label attached to an advisor run.
   */
  async function runHierarchyPass(projectId, cycle) {
    let project = requireProject(projectId);
    const nodes = store.listNodes(projectId);
    const review = buildHierarchyReview({ project, nodes, now: Date.now() });
    cycle.hierarchy = hierarchySummary(review);
    const events = Array.isArray(review.branchEvents) ? review.branchEvents : [];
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
    cycle.hierarchy.planTrigger = events.length > 0 ? 'branch_event' : queue.pendingCount > 0 ? 'candidate_queue' : queue.blockedCount > 0 ? 'candidate_blocked' : 'noop';
    const initialSkip = events.length === 0 && queue.pendingCount === 0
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
      // nothing new to compress, but L1 still has real work: the pending
      // candidates in those reports.
      branchRuns = queue.reports;
      cycle.skipped.push({
        stage: 'branch',
        reason: `reused ${branchRuns.length} stored branch report(s); ${queue.pendingCount} unconsumed candidate(s)`,
      });
    } else {
      for (const [branchId, branchEvents] of byBranch) {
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
        branchRuns.push({ branchId, events: branchEvents, output: run.record.output ?? null, report });
        const fresh = requireProject(projectId);
        const reviewed = [...(Array.isArray(fresh.branchReviews) ? fresh.branchReviews : [])];
        for (const event of branchEvents) {
          reviewed.push({ branchId, eventKey: event.eventKey, nodeId: event.nodeId, at: Date.now(), runId: run.record.id });
        }
        await commitMutations(projectId, [{
          op: 'project.update',
          set: { branchReviews: reviewed.slice(-200) },
          eventType: 'review/branch_reviewed',
          eventData: { branchId, events: branchEvents.map((event) => event.eventKey) },
        }], { causeId: `branch-review:${branchId}:${run.record.id}` });
      }
    }
    cycle.branchReports = branchRuns;
    for (const run of branchRuns) {
      const codes = Array.isArray(run.output?.reasonCodes) ? run.output.reasonCodes : [];
      if (codes.length === 0) continue;
      const current = Array.isArray(cycle.hierarchy.escalations?.[run.branchId]) ? cycle.hierarchy.escalations[run.branchId] : [];
      cycle.hierarchy.escalations = {
        ...(cycle.hierarchy.escalations ?? {}),
        [run.branchId]: [...new Set([...current, ...codes])],
      };
    }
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
      return;
    }
    if (branchRuns.length === 0) {
      if (queue.pendingCount > 0 && queue.reports.length > 0) {
        branchRuns = queue.reports;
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
    project = requireProject(projectId);
    const previousLeadFeedback = mostRecentLeadFeedback(store.listCycles(projectId, 20), cycle.id);
    cycle.previousLeadFeedback = previousLeadFeedback;
    const leadParts = leadPromptParts(
      project,
      { ...review, escalations: cycle.hierarchy.escalations },
      branchRuns,
      queue.pending,
      { previousLeadFeedback, resources: resourceFacts(project, store.listNodes(projectId), cluster),
        atRiskNodes: runningAtRiskNodes(store.listNodes(projectId)) },
    );
    cycle.leadInputBytes = leadParts.stats.inputBytes;
    cycle.leadInputStats = leadParts.stats;
    const leadRun = await runRole(
      project,
      'lead',
      cycle,
      leadParts.text,
      ADVISOR_SCHEMA,
      { branchReports: branchRuns, pendingCandidates: queue.pending, review: { branchCount: review.branchCount, escalations: review.escalations } },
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
      const failedReason = queue.pendingCount > 0
        ? `blocked by failed lead run: ${boundedText(leadRun.record.error ?? 'unknown error', 500)}; ${queue.pendingCount} candidate(s) pending; ${decisionSummary(decisions)}`
        : candidateSkipReason(queue, { events, reports: queue.reports.length });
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
      return;
    }
    let applied = { createdNodeIds: [], rejected: [], consumedCandidateIds: [], createdCandidates: [], proposalResults: [] };
    if (leadRun.record.output && Array.isArray(leadRun.record.output.proposals)) {
      try {
        applied = await applyAdvisorOutput(projectId, cycle, leadRun.record.output, queue.pending);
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
    const stallReason = applied.createdNodeIds.length === 0
      ? (queue.pendingCount > 0
          ? leadStallReason({ proposalCount, applied, decisions, pendingCount: queue.pendingCount })
          : candidateSkipReason(queue, { events, reports: queue.reports.length }))
      : null;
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

    // L2 is exception-only: it activates only for a node that got a pending
    // window in this cycle. No pending node means no chief run at all.
    const pending = store.listNodes(projectId).filter((node) => applied.createdNodeIds.includes(node.id) && node.pendingHighReview);
    cycle.chiefRunIds = [];
    for (const node of pending) {
      const chiefRun = await runRole(
        project,
        'chief',
        cycle,
        chiefPrompt(project, node, review),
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
    const { fired, leaves, attachable, recent } = firedTriggers({ project, nodes, cycle });
    if (recent.length === 0) return;
    let runs = [];
    try { runs = store.listRuns(projectId, 200) ?? []; } catch { runs = []; }
    const chosen = selectActivations({ roster, fired, runs, leaves, attachable, cap: EXPERT_ACTIVATION_CAP });
    cycle.expertActivations = [];
    if (chosen.length === 0) return;
    const snapshot = buildAdvisorSnapshot(store, project);
    // The installed provider routes are the only ones an expert may name: a
    // hard-coded `deepseek` fails with NO_ADAPTER on relay/catalog installs.
    let providers = null;
    try { providers = await registeredProviderIds(ctx); } catch { providers = null; }
    const usable = (model) => {
      if (!model || typeof model !== 'object') return true;
      if (!model.provider) return true;
      return providers === null || providers.includes(model.provider);
    };
    for (const expert of chosen) {
      project = requireProject(projectId);
      const proposer = expertProposes(expert.template);
      const schema = expertSchemaFor(expert.template);
      const maxProposals = Math.min(2, Number(project.config?.advisor?.maxProposalsPerPass ?? 2));
      const prompt = buildExpertPrompt({ project, expert, leaves: proposer ? leaves : recent, fired, maxProposals });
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
        } else if (proposer) {
          const proposals = Array.isArray(record.output?.proposals) ? record.output.proposals : [];
          if (proposals.length > 0) {
            const applied = await applyAdvisorOutput(projectId, cycle, { analysis: record.output?.analysis ?? '', proposals }, []);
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

  /**
   * Answer at most one open question per cycle.
   *
   * Questions are the asynchronous channel from the operator to the expert agents:
   * the pass feeds the oldest (by priority, then age) open question, its anchored
   * nodes' reports and any referenced questions to an advisor role, and stores the
   * answer together with the evidence the model cited.
   */
  async function runQuestionPass(projectId, cycle) {
    const project = requireProject(projectId);
    const open = store.listQuestions(projectId, { status: 'open' })
      .slice()
      .sort((left, right) => (Number(left.priority) || 0) - (Number(right.priority) || 0) || (Number(left.at) || 0) - (Number(right.at) || 0));
    if (open.length === 0) return;
    const question = open[0];
    const anchorIds = Array.isArray(question.anchors?.nodes) ? question.anchors.nodes : [];
    const anchors = anchorIds
      .map((nodeId) => store.getNode(projectId, nodeId))
      .filter((node) => node !== undefined)
      .slice(0, 6)
      .map((node) => `- ${node.id} [${node.status}] ${node.title ?? ''}: ${String(node.report?.summary ?? node.reportText ?? '').slice(0, 400)}`);
    const refs = (Array.isArray(question.anchors?.refs) ? question.anchors.refs : [])
      .map((refId) => store.getQuestion(projectId, refId))
      .filter((ref) => ref !== undefined)
      .slice(0, 4)
      .map((ref) => `- ${ref.id}: ${ref.text}${ref.answer?.text ? ' => ' + String(ref.answer.text).slice(0, 240) : ''}`);
    const prompt = [
      'You are answering an operator question about this experiment DAG. Answer ONLY from the evidence below; if it is insufficient, say what is missing.',
      '',
      'Question: ' + question.text,
      '',
      'Anchored nodes:',
      anchors.length > 0 ? anchors.join('\n') : '(none)',
      '',
      'Referenced questions:',
      refs.length > 0 ? refs.join('\n') : '(none)',
      '',
      'Return JSON: {"answer": string (<= 600 chars), "evidence": [{"kind":"node"|"commit"|"report","ref": string,"note": string}]}',
    ].join('\n');
    const schema = {
      type: 'object',
      additionalProperties: false,
      properties: {
        answer: { type: 'string' },
        evidence: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: { kind: { type: 'string' }, ref: { type: 'string' }, note: { type: 'string' } },
            required: ['kind', 'ref'],
          },
        },
      },
      required: ['answer'],
    };
    const snapshot = buildAdvisorSnapshot(store, project);
    const { record, failure } = await runRole(project, 'advisor', cycle, prompt, schema, snapshot, { timeoutMs: 180_000 });
    if (failure !== null && failure !== undefined) return;
    const output = record?.output ?? null;
    if (output === null || typeof output !== 'object' || typeof output.answer !== 'string' || output.answer.trim() === '') return;
    await store.withWritePermit(() => store.answerQuestion(projectId, question.id, {
      text: output.answer,
      evidence: Array.isArray(output.evidence) ? output.evidence : [],
      by: 'agent:advisor',
    }));
  }

  async function runCycle(projectId, trigger) {
    let project = requireProject(projectId);
    const cycle = {
      id: cycleId(),
      projectId,
      trigger,
      startedAt: Date.now(),
      createdNodeIds: [],
      startedNodeIds: [],
      skipped: [],
      errors: [],
    };
    cycle.highReviewSwept = await sweepDueHighReviews(projectId, cycle.startedAt);
    if (hierarchyMode(project)) {
      // B11/Q8/5.4: the review tree is planned from a bounded slice of the DAG
      // before any model call. L0 never writes; the summary is persisted so a
      // restart can audit coverage/compression.
      cycle.hierarchy = hierarchySummary(buildHierarchyReview({ project, nodes: store.listNodes(projectId), now: cycle.startedAt }));
    }
    await commitMutations(projectId, [{
      op: 'cycle.put',
      cycle,
      eventType: 'cycle/started',
      eventData: { trigger },
    }], { causeId: `cycle:${cycle.id}:started` });

    // --- hierarchy pass (real L0/L1/L2 activations) -------------------------
    if (hierarchyMode(project)) {
      await runHierarchyPass(projectId, cycle);
      // P4: wake the hired experts AFTER the hierarchy pass so they see the
      // branch reports it just persisted.
      try {
        await runExpertPass(projectId, cycle);
      } catch (error) {
        cycle.errors.push(`expert pass: ${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        await runQuestionPass(projectId, cycle);
      } catch (error) {
        cycle.errors.push(`question pass: ${error instanceof Error ? error.message : String(error)}`);
      }
    } else {
    // --- advisor pass -------------------------------------------------------
    project = requireProject(projectId);
    const allNodes = store.listNodes(projectId);
    const completed = allNodes.filter((node) => node.status === 'completed');
    const parentIdsOf = (node) => (Array.isArray(node.parentIds) && node.parentIds.length > 0 ? node.parentIds : (node.parentId ? [node.parentId] : []));
    const withChildren = new Set();
    const pendingParents = new Set();
    for (const node of allNodes) {
      for (const id of parentIdsOf(node)) (node.status === 'proposed' ? pendingParents : withChildren).add(id);
    }
    const candidateCount = allNodes.filter((node) => node.status === 'completed'
      && !withChildren.has(node.id) && !pendingParents.has(node.id)
      && (node.review?.reviewedHeadCommit ?? null) !== (node.git?.headCommit ?? null)).length;
    if (completed.length === 0 || candidateCount === 0) {
      cycle.skipped.push({
        stage: 'advisor',
        reason: completed.length === 0 ? 'no completed nodes to review' : 'no actionable candidate parents',
      });
    } else {
      const snapshot = buildAdvisorSnapshot(store, project, cluster, { ledgerReader });
      const reviewers = Array.isArray(project.config.advisor?.reviewers) ? project.config.advisor.reviewers : [];
      try {
        const runs = reviewers.length > 0
          ? await Promise.all(reviewers.map((reviewer, index) => runRole(
              project,
              'advisor',
              cycle,
              advisorPrompt(project, snapshot, reviewer.lens),
              ADVISOR_SCHEMA,
              snapshot,
              {
                lens: reviewer.lens || `reviewer-${index + 1}`,
                timeoutMs: advisorTimeoutMs(project),
                modelOverride: reviewer.provider && reviewer.model
                  ? {
                      provider: reviewer.provider,
                      model: reviewer.model,
                      ...(reviewer.reasoningEffort ? { reasoningEffort: reviewer.reasoningEffort } : {}),
                    }
                  : undefined,
              },
            )))
          : [await runRole(project, 'advisor', cycle, advisorPrompt(project, snapshot), ADVISOR_SCHEMA, snapshot, { timeoutMs: advisorTimeoutMs(project) })];
        cycle.advisorRunIds = runs.map((run) => run.record.id);
        cycle.advisorRunId = cycle.advisorRunIds[0] ?? null;
        const successful = runs.filter((run) => !run.failure && run.record.output);
        for (const run of runs) {
          if (run.failure) cycle.errors.push(`advisor${run.record.lens ? `[${run.record.lens}]` : ''}: ${run.record.failureSummary ?? formatRoleFailure(run.record)}`);
        }
        if (successful.length > 0) {
          const merged = reviewers.length > 0
            ? mergeAdvisorOutputs(project, successful.map((run) => run.record.output))
            : successful[0].record.output;
          const applied = await applyAdvisorOutput(projectId, cycle, merged);
          cycle.throttle = applied.throttle ?? null;
          cycle.createdNodeIds.push(...applied.createdNodeIds);
          successful.forEach((run, index) => {
            run.record.createdNodeIds = index === 0 ? applied.createdNodeIds : [];
            run.record.rejected = index === 0 ? applied.rejected : [];
            run.record.panelSize = runs.length;
          });
          for (const run of runs) await saveRun(projectId, run.record, 'run/updated', { created: run.record.createdNodeIds?.length ?? 0 });
          if (applied.rejected.length > 0) {
            cycle.skipped.push({ stage: 'advisor', reason: `${applied.rejected.length} proposal(s) rejected` });
          }
        }
      } catch (error) {
        cycle.errors.push(`advisor: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    }

    // --- scheduler pass -----------------------------------------------------
    project = requireProject(projectId);
    const planned = store.listNodes(projectId).filter((node) => node.status === 'planned');
    if (planned.length === 0) {
      cycle.skipped.push({ stage: 'scheduler', reason: 'no planned nodes' });
    } else {
      const snapshot = buildSchedulerSnapshot(store, project, cluster);
      try {
        const { record, failure } = await runRole(
          project,
          'scheduler',
          cycle,
          schedulerPrompt(project, snapshot),
          SCHEDULER_SCHEMA,
          snapshot,
        );
        cycle.schedulerRunId = record.id;
        if (failure) {
          cycle.errors.push(`scheduler: ${record.failureSummary ?? formatRoleFailure(record)}`);
        } else {
          const applied = await applySchedulerOutput(projectId, cycle, record.output);
          cycle.startedNodeIds.push(...applied.startedNodeIds);
          cycle.skipped.push(...applied.skipped.map((row) => ({ stage: 'scheduler', ...row })));
          record.startedNodeIds = applied.startedNodeIds;
          record.rejected = applied.rejected;
          await saveRun(projectId, record, 'run/updated', { started: applied.startedNodeIds.length });
          if (applied.rejected.length > 0) {
            cycle.skipped.push({ stage: 'scheduler', reason: `${applied.rejected.length} start(s) rejected` });
          }
        }
      } catch (error) {
        cycle.errors.push(`scheduler: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    // --- finish -------------------------------------------------------------
    project = requireProject(projectId);
    cycle.endedAt = Date.now();
    const counters = { ...project.counters, cycles: (project.counters.cycles ?? 0) + 1 };
    await commitMutations(projectId, [{
      op: 'cycle.put',
      cycle,
      counters,
      eventType: 'cycle/finished',
      eventData: {
        created: cycle.createdNodeIds.length,
        started: cycle.startedNodeIds.length,
        errors: cycle.errors.length,
      },
    }], { causeId: `cycle:${cycle.id}:finished` });
    return {
      cycle,
      created: cycle.createdNodeIds,
      started: cycle.startedNodeIds,
      skipped: cycle.skipped,
      errors: cycle.errors,
    };
  }

  async function step(projectId, trigger = 'manual') {
    if (cycleLocks.has(projectId)) {
      throw new LabError('cycle_busy', 'a cycle is already running for this project', 409);
    }
    const task = (async () => {
      try {
        return await runCycle(projectId, trigger);
      } finally {
        cycleLocks.delete(projectId);
      }
    })();
    cycleLocks.set(projectId, task);
    return task;
  }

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
      return { node, revision: project.revision };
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
      if (parent && store.listNodes(projectId).every((candidate) => candidate.parentId !== parent.id)) {
        delete parent.review;
        mutations.push({ op: 'node.put', node: parent, eventType: 'node/reopened', eventData: { reason: 'proposal rejected' } });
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
      const execution = resolveExecutionProfile(project, {
        executionProfile: input?.executionProfile,
        taskType: input?.taskType,
      });
      if (execution.driver !== 'dsh') {
        throw new LabError('bad_request', 'merge nodes require the dsh execution profile', 400);
      }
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
      if (execution.sandboxProfile !== undefined || parents.some((parent) => sandboxProfileOf(parent) !== null || parent.sandbox?.backend === 'opensandbox')) {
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
      const duplicate = nodes.find((node) => node.kind === 'merge' && node.status !== 'cancelled' && node.status !== 'failed'
        && Array.isArray(node.parentIds) && [...node.parentIds].sort().join('+') === parentSet);
      if (duplicate) {
        // A COMPLETED merge only blocks when nothing changed since: if any
        // parent's headCommit moved past what that merge prepared, this is a
        // legitimate re-merge of updated inputs, not duplicate work.
        const prepared = Array.isArray(duplicate.merge?.prepared) ? duplicate.merge.prepared : [];
        const parentsMoved = duplicate.status === 'completed' && prepared.length > 0
          && parents.some((parent) => {
            const prep = prepared.find((row) => row?.parentId === parent.id);
            return prep?.headCommit && parent.git?.headCommit && prep.headCommit !== parent.git.headCommit;
          });
        if (!parentsMoved) {
          throw new LabError('merge_duplicate',
            `a merge with the same parents already exists: ${duplicate.id} (status=${duplicate.status}); cancel it first if a re-merge is intended, or let a parent advance before re-merging`,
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
      // Freeze each parent at its committed HEAD first.
      for (const parent of parents) {
        const commit = await git.commitWorktree(project, parent, `dshex(${parent.id}): ${parent.title} (merge freeze)`);
        parent.git.headCommit = commit.head;
        await commitMutations(projectId, [{
          op: 'node.put',
          node: parent,
          eventType: 'node/frozen',
          eventData: { headCommit: commit.head, reason: 'merge freeze' },
        }], { causeId: `freeze:${parent.id}` });
      }
      const primary = parents[0];
      const nodeId = `n-${String(project.counters.nextNodeSeq).padStart(4, '0')}`;
      // joinMode='synthesize' (wave31/32): a merge is bookkeeping, not a worker
      // session. Multi-parent joins were being handed to a fresh DSH run with a
      // 20-minute wall clock while six siblings competed for the same slot, so
      // they timed out far more often than they merged (08: 1.7% completion over
      // 225 joins). In this mode the Host writes the merged record itself and
      // leaves real conflicts to the planner as ordinary nodes.
      if (project.config?.scheduling?.joinMode === 'synthesize') {
        const now = Date.now();
        // The worker path builds its prompt inside the attempt; the synthesize
        // path has no attempt, so derive one here (operator input or a default
        // that names the parents). Without this the branch crashed with
        // "prompt is not defined" (w38 live verification, first HTTP call).
        const prompt = typeof input?.prompt === 'string' && input.prompt.trim()
          ? input.prompt.trim().slice(0, 4000)
          : `Join ${ids.join(' + ')}: Host-synthesized merge of completed parent branches (${parents.map((p) => p.id).join(', ')}). No worker session runs; conflicts are left to the planner.`;
        const node = buildSynthesizedMerge({
          projectId,
          nodeId,
          title,
          prompt,
          successCriteria: typeof input?.successCriteria === 'string' ? input.successCriteria.trim() : '',
          parents,
          ids,
          taskType: execution.taskType,
          timeboxMinutes,
          worktreeRoot: project.repo.worktreeRoot,
          now,
        });
        const counters = {
          ...project.counters,
          nextNodeSeq: (project.counters.nextNodeSeq ?? 2) + 1,
          nodes: (project.counters.nodes ?? 0) + 1,
        };
        const result = await commitMutations(projectId, [{
          op: 'node.create',
          node,
          counters,
          eventType: 'node/synthesized',
          eventData: { title: node.title, parentId: primary.id, parentIds: ids, kind: 'merge', state: 'synthesized' },
        }], { causeId: `merge:${nodeId}` });
        for (const parent of parents) {
          await sealParent(project, parent, parent.git.headCommit);
        }
        return { node: store.getNode(projectId, nodeId), revision: result.revision, synthesized: true };
      }
      const counters = {
        ...project.counters,
        nextNodeSeq: (project.counters.nextNodeSeq ?? 2) + 1,
        nodes: (project.counters.nodes ?? 0) + 1,
      };
      const result = await commitMutations(projectId, [{
        op: 'node.create',
        node,
        counters,
        eventType: 'node/created',
        eventData: { title: node.title, parentId: primary.id, parentIds: ids, kind: 'merge', timeboxMinutes },
      }], { causeId: `merge:${nodeId}` });
      for (const parent of parents) {
        await sealParent(project, parent, parent.git.headCommit);
      }
      return { node: store.getNode(projectId, nodeId), revision: result.revision };
    });
  }

  /**
   * Round 33: auto mode needs to know that an existing BranchReport still has
   * unconsumed candidates even when no branch event exists. This is a cheap
   * deterministic read, never a model call.
   */
  function pendingCandidateCount(projectId) {
    const project = requireProject(projectId);
    if (!hierarchyMode(project)) return 0;
    const queue = buildBranchCandidateQueue({
      project,
      nodes: store.listNodes(projectId),
      runs: store.listRuns(projectId, 500),
    });
    return queue.pendingCount;
  }

  /** Round 36: a fully blocked queue still needs one cycle to explain why. */
  function blockedCandidateCount(projectId) {
    const project = requireProject(projectId);
    if (!hierarchyMode(project)) return 0;
    const queue = buildBranchCandidateQueue({
      project,
      nodes: store.listNodes(projectId),
      runs: store.listRuns(projectId, 500),
    });
    return queue.blockedCount;
  }

  function listRuns(projectId, limit = 50) {
    requireProject(projectId);
    const size = Math.max(1, Math.min(500, Number.isFinite(limit) ? limit : 50));
    return {
      runs: store.listRuns(projectId, size),
      cycles: store.listCycles(projectId, size),
      _truncated: null,
    };
  }

  function getRun(projectId, runIdValue) {
    requireProject(projectId);
    const run = store.getRun(projectId, runIdValue);
    if (!run) throw new LabError('run_not_found', `unknown run: ${runIdValue}`, 404);
    return { run };
  }

  /**
   * Cancel in-flight advisor/scheduler activations for one project (used when
   * auto mode is stopped, so the UI does not show a fake running expert run).
   */
  async function cancelProjectRuns(projectId) {
    const cancelled = [];
    for (const [sessionId, entry] of [...roleActivations.entries()]) {
      if (entry.projectId !== projectId) continue;
      cancelled.push(sessionId);
      try {
        await entry.activation.dispose();
      } catch {
        // best-effort; mark the run below regardless
      }
      try {
        const record = store.getRun(projectId, entry.record.id) ?? entry.record;
        if (record.status === 'running') {
          record.status = 'failed';
          record.stopReason = 'cancelled';
          record.endedAt = Date.now();
          const cancelled = classifyRoleFailure({
            role: record.role ?? 'role',
            failure: new Error('cancelled because auto mode was stopped'),
            stopReason: 'cancelled',
          });
          record.error = cancelled.error;
          record.errorCode = cancelled.errorCode;
          record.errorDetail = cancelled.errorDetail;
          record.retryable = cancelled.retryable;
          record.failureSummary = formatRoleFailure(record);
          await saveRun(projectId, record, 'run/cancelled', { status: record.status, errorCode: record.errorCode, retryable: record.retryable });
        }
      } catch {
        // run record best-effort
      }
      roleActivations.delete(sessionId);
    }
    return { cancelled: cancelled.length };
  }

  function dispose() {
    lifetime.abort();
    for (const entry of roleActivations.values()) {
      try {
        entry.activation?.dispose?.();
      } catch {
        // ignore
      }
    }
    roleActivations.clear();
    for (const handle of controllerHandles.values()) {
      try {
        handle.dispose?.();
      } catch {
        // ignore
      }
    }
    controllerHandles.clear();
    controllerLocks.clear();
    cycleLocks.clear();
  }

  const questionRuns = new Set();

  /**
   * Answer one question thread, out of band.
   *
   * Unlike the cycle pass this runs on demand (question.ask / question.message) so a
   * question gets an answer even when auto mode is off. The thread is sent as context,
   * which makes follow-ups real multi-turn conversations.
   */
  // -------------------------------------------------------------------------
  // Question agent: one continuable DSH child session per question. The model
  // gets a small tool surface and explores the DAG itself; the session keeps the
  // multi-turn context (cache-friendly) instead of re-sending every node.
  // -------------------------------------------------------------------------
  const questionAgentHandles = new Map();

  function questionToolDefinition(projectId) {
    const summarizeNode = (node) => {
      if (node === undefined || node === null) return null;
      const parents = Array.isArray(node.parentIds) && node.parentIds.length > 0
        ? node.parentIds : (node.parentId ? [node.parentId] : []);
      return {
        id: node.id,
        title: node.title ?? '',
        status: node.status ?? null,
        parents,
        children: store.listNodes(projectId).filter((child) => (Array.isArray(child.parentIds) ? child.parentIds : [child.parentId]).filter(Boolean).includes(node.id)).map((child) => child.id),
        headCommit: node.git?.headCommit ?? null,
        report: String(node.report?.summary ?? node.reportText ?? '').slice(0, 2000),
        error: node.error?.message ?? null,
      };
    };
    return {
      name: 'lab_explore',
      description: 'Read-only, batch-oriented exploration of the MetaInfer Research Lab DAG: nodes, clusters, commits and conversations. Prefer node_get{ids}, node_expand{ids,depth}, cluster_get{ids}, commit_get{commits}, question_get{ids} over one-id calls.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['node_get', 'node_search', 'node_expand', 'node_neighbors', 'cluster_list', 'cluster_get', 'commit_get', 'question_list', 'question_get', 'question_tree', 'question_search'],
            description: 'node_get/node_expand/cluster_get/commit_get/question_get accept batches (ids/commits); node_search and question_search are paginated.',
          },
          ids: { type: 'array', items: { type: 'string' }, description: 'Batch ids (<=50).' },
          id: { type: 'string' },
          nodeIds: { type: 'array', items: { type: 'string' } },
          clusterIds: { type: 'array', items: { type: 'string' } },
          questionIds: { type: 'array', items: { type: 'string' } },
          commits: { type: 'array', items: { type: 'string' } },
          commit: { type: 'string' },
          clusterId: { type: 'string' },
          questionId: { type: 'string' },
          text: { type: 'string' },
          query: { type: 'string' },
          status: { type: 'string' },
          tag: { type: 'string' },
          parentId: { type: 'string' },
          depth: { type: 'number', description: 'node_expand depth, 1..2.' },
          direction: { type: 'string', enum: ['both', 'up', 'down'] },
          include: { type: 'string', enum: ['summary', 'report'] },
          includeMembers: { type: 'boolean' },
          limit: { type: 'number' },
          cursor: { type: 'number' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: { result: { type: 'string' } },
          required: ['result'],
          additionalProperties: false,
        },
        render: (args, value) => [{ type: 'text', text: String(value?.result ?? JSON.stringify(value)) }],
      },
      timeoutMs: 30_000,
      async execute(args) {
        return { result: JSON.stringify(explore(store, projectId, args ?? {})) };
      },
    };
  }

  const userMessage = (text) => ({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  });

  async function ensureQuestionAgent(project, question) {
    const setup = (agentCtx) => {
      ctx.agentPresets.mount(agentCtx, 'lab-question');
      agentCtx.tools.register(questionToolDefinition(project.id));
    };
    const existingId = typeof question.agentSessionId === 'string' ? question.agentSessionId : '';
    if (existingId !== '') {
      const live = ctx.agents.get(existingId);
      if (live !== undefined) return live;
      try {
        const handle = await ctx.agents.resume({ resumeSessionId: existingId, setup });
        questionAgentHandles.set(existingId, handle);
        return handle.agent;
      } catch {
        // Fall through: start a fresh session seeded with recent history.
      }
    }
    const controller = await ensureController(project);
    const sessionId = newSessionId();
    const handle = await ctx.agents.create({
      sessionId,
      meta: {
        cwd: project.repo.path,
        origin: 'subagent',
        parentSession: project.controllerSessionId ?? controller?.sessionId,
        delegationDepth: 1,
        agentPreset: 'lab-question',
      },
      agentOptions: roleModel(project, 'advisor'),
      setup,
    });
    questionAgentHandles.set(sessionId, handle);
    await store.withWritePermit(() => store.saveQuestion(project.id, { ...question, agentSessionId: sessionId }));
    return handle.agent;
  }

  async function runQuestionTurn(project, question, text) {
    const agent = await ensureQuestionAgent(project, question);
    await agent.whenIdle();
    const firstSeq = agent.session.seq;
    agent.followup(userMessage(text));
    const subagents = ctx.get('subagents');
    for (;;) {
      await agent.whenIdle();
      const idleSeq = agent.session.seq;
      const pending = typeof subagents?.waitForChildren === 'function' ? await subagents.waitForChildren(agent) : false;
      if (!pending && agent.status === 'idle' && agent.session.seq === idleSeq) break;
    }
    try { await ctx.sessions?.flush?.(agent.session); } catch { /* best effort */ }
    let reply = '';
    let reason = null;
    const length = agent.session.seq;
    for (let seq = firstSeq; seq < length; seq += 1) {
      const event = agent.session.eventAt(seq);
      if (event === undefined) break;
      if (event.type === 'assistant/message') {
        const joined = (event.data?.message?.content ?? []).filter((block) => block.type === 'text').map((block) => block.text).join('');
        if (joined !== '') reply = joined;
      }
      if (event.type === 'turn/end') reason = event.data?.reason ?? null;
    }
    return { reply: reply.trim(), reason };
  }

  async function answerQuestionNow(projectId, questionId) {
    if (questionRuns.has(questionId)) return null;
    questionRuns.add(questionId);
    try {
      const project = requireProject(projectId);
      const question = store.getQuestion(projectId, questionId);
      if (question === undefined) return null;
      const messages = Array.isArray(question.messages) ? question.messages : [];
      const lastHuman = [...messages].reverse().find((message) => message.role !== 'agent');
      const override = typeof question.promptOverride === 'string' && question.promptOverride.trim() !== '' ? question.promptOverride : null;
      const turnText = override ?? buildQuestionTurnPrompt(projectId, question, lastHuman?.text ?? '');
      let reply = '';
      let reason = null;
      try {
        const result = await runQuestionTurn(project, question, turnText);
        reply = result.reply;
        reason = result.reason;
      } catch (error) {
        await store.withWritePermit(() => store.saveQuestion(projectId, {
          ...question, answerError: error instanceof Error ? error.message : String(error), updatedAt: Date.now(),
        }));
        return null;
      }
      if (reply === '') {
        await store.withWritePermit(() => store.saveQuestion(projectId, {
          ...question, answerError: `agent returned no answer (reason=${String(reason)})`, updatedAt: Date.now(),
        }));
        return null;
      }
      const answered = await store.withWritePermit(() => store.answerQuestion(projectId, questionId, { text: reply, evidence: [], by: 'agent:advisor' }));
      const threadNext = [...(Array.isArray(answered?.messages) ? answered.messages : []), {
        role: 'agent', text: reply, at: Date.now(), by: 'agent:advisor', evidence: [],
        // What this turn actually sent; the session keeps the multi-turn context.
        prompt: String(turnText).slice(0, 200_000),
        promptEdited: override !== null,
        sessionId: answered?.agentSessionId ?? null,
      }];
      const next = { ...answered, messages: threadNext, answerError: null };
      if (next.promptOverride !== undefined) delete next.promptOverride;
      await store.withWritePermit(() => store.saveQuestion(projectId, next));
      return next;
    } finally {
      questionRuns.delete(questionId);
    }
  }

  return {
    step,
    answerQuestionNow,
    createSuccessor,
    createMergeNode,
    mergeTimeboxMinutes,
    approveProposal,
    rejectProposal,
    listRuns,
    pendingCandidateCount,
    blockedCandidateCount,
    getRun,
    ensureController,
    cancelProjectRuns,
    reviewClaims,
    dispose,
  };
}

export { ADVISOR_SCHEMA, SCHEDULER_SCHEMA, CHIEF_SCHEMA, advisorPrompt, schedulerPrompt, mergeAdvisorOutputs, leadPromptParts };


/** 5.3.8: bounded advisor wall-clock budget in ms; default is the measured 240 s. */
export function advisorTimeoutMs(project) {
  return roleTimeoutMs(project, 'advisor');
}
