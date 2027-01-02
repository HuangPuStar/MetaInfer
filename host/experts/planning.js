import { reportFault } from '../observability/faults.js';
import { createHash, randomUUID } from 'node:crypto';
import { ROLE_PRESETS } from '../role-presets.js';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { newSessionId } from '../store.js';
import { promptHash } from '../snapshot.js';
import { DEFAULT_ADVISOR_PROMPT, DEFAULT_SCHEDULER_PROMPT } from '../prompts.js';
import { EVIDENCE_FIELDS, childVoteQuota } from './hierarchy.js';
import { capacityOf } from '../kernel/capacity.js';
import { supportsOnDemandGpu } from '../execution.js';
import { isAutonomousOptimizeProject } from './triggers.js';
import { effectiveWallBudgetOf, insufficientWallReasonForNewNode, isFinalWrapUpActive, minWallRemainingRatio } from '../dispatch/project-request.js';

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
  } catch (fault) {
    reportFault('experts/planning.formatReceivedValue:54', fault);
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
  } catch (fault) {
    if (fault?.code !== 'ENOENT') {
      reportFault('experts/planning.activeSkillSection:71', fault);
    }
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
  scheduler: 180_000,
  // Autonomous recovery/goalCheck runs on heavy reasoning models (same class as
  // chief); 180s caused 31/33 stream interrupts in field runs. Give recovery a
  // dedicated 360s default while keeping plain scheduler at 180s.
  recovery: 360_000,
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
const CONFIGURABLE_ROLE_TIMEOUTS = new Set(['branch', 'lead', 'scheduler', 'recovery', 'advisor', 'expert', 'chief']);
/** Per-role override: config.advisor.roleTimeouts = { lead: 300, expert: 600 }. */
function configuredRoleSeconds(project, role) {
  const table = project?.config?.advisor?.roleTimeouts;
  if (!table || typeof table !== 'object') return null;
  let raw = table[role];
  if ((raw === undefined || raw === null || raw === '') && role === 'recovery') {
    raw = table.scheduler;
  }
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
  const advisorMs = Math.max(30_000, Math.min(1_800_000, Math.round(configured) * 1000));
  // normalizeConfig always populates advisor.timeoutSeconds = 180 by default;
  // do not shrink recovery below its 360s floor unless explicitly overridden
  // via config.advisor.roleTimeouts.recovery / .scheduler.
  if (role === 'recovery') return Math.max(fallback, advisorMs);
  return advisorMs;
}

function roleTimeoutSource(project, role) {
  if (!CONFIGURABLE_ROLE_TIMEOUTS.has(role)) return 'role-default';
  if (configuredRoleSeconds(project, role) !== null) return 'config.advisor.roleTimeouts';
  const configured = configuredAdvisorSeconds(project);
  if (configured === null) return 'role-default';
  if (role === 'recovery') {
    const fallback = ROLE_TIMEOUT_DEFAULTS[role] ?? ROLE_RUN_TIMEOUT_MS;
    const advisorMs = Math.max(30_000, Math.min(1_800_000, Math.round(configured) * 1000));
    return advisorMs > fallback ? 'config.advisor.timeoutSeconds' : 'role-default';
  }
  return 'config.advisor.timeoutSeconds';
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
  const maxRunningNodes = project?.config?.maxRunningNodes ?? 4;
  const runningCount = capacity.runningCount ?? 0;
  return {
    pools: project?.config?.resourcePools ?? {},
    free: capacity.free ?? {},
    held: capacity.held ?? {},
    maxRunningNodes,
    runningCount,
    freeSlots: Math.max(0, maxRunningNodes - runningCount),
    gpuMode: supportsOnDemandGpu(project?.config) ? 'on_demand' : 'node_lifetime',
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
  const freeSlots = Math.max(0, maxRunningNodes - runningCount);
  const onDemand = source.gpuMode === 'on_demand' || supportsOnDemandGpu(project?.config);
  const poolRows = keys.length > 0
    ? keys.map((key) => {
        const total = Number.isFinite(Number(pools[key])) ? Number(pools[key]) : null;
        return `${key}: total=${total === null ? 'unknown' : total}, free=${Number(free[key] ?? 0)}, held=${Number(held[key] ?? 0)}`;
      }).join('; ')
    : 'none';
  return [
    '# Resource capability',
    `Configured resource keys: ${keys.length > 0 ? keys.join(', ') : 'none'}`,
    `GPU mode: ${onDemand ? 'on_demand (thinking/coding sessions hold 0 GPUs and borrow GPUs per command via gpu_job_run)' : 'node_lifetime (GPUs are held for the full node lifetime)'}`,
    `Available now (free > 0): ${available.length > 0 ? available.join(', ') : 'none'}`,
    `Pools: ${poolRows}`,
    `maxRunningNodes: ${maxRunningNodes} (running=${runningCount}, free slots=${freeSlots})`,
    ...(onDemand ? [
      `on_demand parallelism: up to ${maxRunningNodes} experiment nodes can run in parallel sharing the GPU pool on demand; parallel proposal/dispatch capacity is governed by free worker slots (${freeSlots}), NOT transient free.gpu. A transient free.gpu=0 during a running gpu_job does NOT block proposing or starting new experiment nodes. Declare per-job GPU budget (e.g. {"key":"gpu","amount":1} within pool size); do NOT set gpu=0 unless the node is strictly CPU-only.`,
    ] : []),
    `needs rule: use only a configured key, or machines 1..8; an unlisted key is rejected as unknown resource. Amounts must fit the pool. If no key is available, ${RESOURCE_OMIT_ADVICE}.`,
  ].join('\n');
}

function branchPrompt(project, event, report, resources = null) {
  const optimizeMode = isAutonomousOptimizeProject(project);
  return [
    'You are the L0 branch reviewer. Compress exactly one branch subtree into a BranchReport.',
    'Do not create nodes, do not edit the ledger, and do not review other branches.',
    'Return the BranchReport through structured_output: branchId, health, verified, ruledOut, executionFailures, candidates, escalate, evidence.',
    'The deterministic slice already contains the Host-authoritative ruledOut (do-not-retry) and executionFailures lists generated from the full branch history. Preserve those nodeIds; ruledOut items carry successCriteria, failedConditions and original metrics.',
    'Execution failures (failed/cancelled, timeout, resource/GPU, provider/API, tool/compile/environment) are NOT scientific refutations: list them only in executionFailures, never in ruledOut, and do not mark the branch dead solely because of them.',
    'Escalation contract: set escalate=false and reasonCodes=[] for normal progress. Populate reasonCodes ONLY when escalate=true using exact canonical codes (conflict, budget_shift, new_direction, branch_death, low_confidence, ledger_conflict); never invent custom status strings.',
    ...(optimizeMode ? [
      'Prototype vs fundamental refutation (optimize mode): distinguish a proven hardware/math ceiling or semantic impossibility from an untuned/incomplete first prototype (e.g., an initial Winograd, hardware matrix/MMAC/MFMA, or persistent kernel draft that ran slower than a heavily tuned baseline). Record the specific tested variant and bottleneck without declaring an entire high-ceiling algorithmic family permanently dead.',
    ] : []),
    'Every evidence pointer must cite a real nodeId, a whitelisted field and a quote from that field.',
    'Prioritize the current branch event, success criteria/metrics, failure reasons and raw node evidence snapshots. Preserve original numbers and fields; do not paraphrase them into new values.',
    `Budget: no external tool calls; use the deterministic slice below, submit directly through structured_output, and finish within ${roleTimeoutMs(project, 'branch') / 1000} seconds.`,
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
const LEAD_QUOTE_CHARS = 320;
const LEAD_TEXT_CHARS = 360;
const LEAD_MAX_REPORT_ROWS = 8;
const LEAD_MAX_EVIDENCE = 6;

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
  // Deduplicate modern consumption rows strictly by exact candidateId (so
  // distinct pending candidates sharing a branch|source|kind are never hidden).
  // Only legacy rows lacking candidateId fall back to branch|source|kind.
  const consumedRows = Array.isArray(project?.candidateConsumptions) ? project.candidateConsumptions : [];
  const consumedIds = new Set();
  const consumedLegacyKinds = new Set();
  for (const row of consumedRows) {
    const cid = typeof row?.candidateId === 'string' && row.candidateId.trim() ? row.candidateId.trim() : null;
    if (cid) consumedIds.add(cid);
    else if (row && (row.branchId || row.sourceNodeId || row.kind)) consumedLegacyKinds.add(candidateKindKey(row));
  }
  const dedupedConsumed = [];
  const eligible = [];
  for (const candidate of pendingCandidates) {
    if ((candidate?.candidateId && consumedIds.has(candidate.candidateId))
      || (consumedLegacyKinds.size > 0 && consumedLegacyKinds.has(candidateKindKey(candidate)))) {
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

function compactNegativeFinding(row) {
  const out = {
    nodeId: row?.nodeId ?? null,
    doNotRetry: row?.doNotRetry !== false,
    title: boundedText(row?.title, 140),
    reason: boundedText(row?.reason, LEAD_TEXT_CHARS),
  };
  const hypothesis = boundedText(row?.hypothesis, 200);
  if (hypothesis) out.hypothesis = hypothesis;
  const successCriteria = boundedText(row?.successCriteria, 200);
  if (successCriteria) out.successCriteria = successCriteria;
  if (Array.isArray(row?.failedConditions)) {
    const conds = row.failedConditions
      .filter((item) => typeof item === 'string' && item.trim())
      .slice(0, 4)
      .map((item) => boundedText(item.trim(), 160));
    if (conds.length > 0) out.failedConditions = conds;
  }
  if (Array.isArray(row?.metrics) && row.metrics.length > 0) {
    out.metrics = row.metrics.slice(0, 5).map((metric) => ({
      name: boundedText(metric?.name, 80),
      value: boundedText(String(metric?.value ?? ''), 80),
      ...(metric?.unit ? { unit: boundedText(String(metric.unit), 24) } : {}),
    }));
  }
  return out;
}

function compactBranchReport(run) {
  const output = run?.output && typeof run.output === 'object' ? run.output : {};
  const compactRows = (rows, mapper) => (Array.isArray(rows) ? rows.slice(0, LEAD_MAX_REPORT_ROWS).map(mapper) : []);
  const sourceReport = run?.report && typeof run.report === 'object'
    ? run.report
    : (run?.inputSnapshot?.report && typeof run.inputSnapshot.report === 'object' ? run.inputSnapshot.report : null);
  const compactExecutionFailure = (row) => {
    const out = {
      nodeId: row?.nodeId ?? null,
      outcome: row?.outcome ?? 'execution_failure',
      kind: row?.kind ?? null,
      status: row?.status ?? null,
      reason: boundedText(row?.reason, LEAD_TEXT_CHARS),
    };
    if (row?.stopReason) out.stopReason = row.stopReason;
    if (row?.errorCode) out.errorCode = row.errorCode;
    return out;
  };
  const authoritativeRuledOut = Array.isArray(sourceReport?.ruledOut) ? sourceReport.ruledOut : null;
  const authoritativeFailures = Array.isArray(sourceReport?.executionFailures) ? sourceReport.executionFailures : null;
  const doNotRetryNodeIds = authoritativeRuledOut
    ? authoritativeRuledOut.map((row) => row?.nodeId).filter(Boolean)
    : (Array.isArray(output.ruledOut) ? output.ruledOut.map((row) => row?.nodeId).filter(Boolean) : []);
  return {
    branchId: run?.branchId ?? output.branchId ?? null,
    status: run?.status ?? null,
    candidateCount: Array.isArray(output.candidates) ? output.candidates.length : 0,
    events: Array.isArray(run?.events)
      ? run.events.slice(0, 6).map((event) => ({ eventKey: event?.eventKey ?? null, nodeId: event?.nodeId ?? null, status: event?.status ?? null }))
      : [],
    // Compact Host-owned raw evidence for current events only (metrics,
    // successCriteria, failureReason). Full do-not-retry details appear ONCE in
    // the top-level do-not-retry block instead of repeating per branch.
    evidenceSnapshot: sourceReport ? {
      branchId: sourceReport.branchId ?? null,
      eventNodeIds: Array.isArray(sourceReport.eventNodeIds) ? sourceReport.eventNodeIds : [],
      nodeCount: sourceReport.nodeCount ?? 0,
      totalNodes: sourceReport.totalNodes ?? 0,
      focusNodes: Array.isArray(sourceReport.focusNodes) ? sourceReport.focusNodes : [],
      evidence: Array.isArray(sourceReport.evidence) ? sourceReport.evidence.slice(0, LEAD_MAX_EVIDENCE) : [],
      doNotRetryNodeIds,
    } : null,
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
      doNotRetryNodeIds,
      executionFailures: authoritativeFailures
        ? authoritativeFailures.slice(0, LEAD_MAX_REPORT_ROWS).map(compactExecutionFailure)
        : compactRows(output.executionFailures, compactExecutionFailure),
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
  const rawBranchRuns = Array.isArray(branchRuns) ? branchRuns : [];
  const reports = rawBranchRuns.map(compactBranchReport);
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
  const branchBytesBefore = Buffer.byteLength(JSON.stringify(rawBranchRuns), 'utf8');
  const candidateBytesBefore = Buffer.byteLength(JSON.stringify(rawCandidates), 'utf8');
  const branchBytesAfter = Buffer.byteLength(JSON.stringify(reports), 'utf8');
  const candidateBytesAfter = Buffer.byteLength(JSON.stringify(candidates), 'utf8');
  const atRisk = (options.atRiskNodes ?? []).slice(0, 12);
  const dedupRegistry = options.activeDedupRegistry ?? null;
  const incumbentBest = options.incumbentBest ?? null;
  const wallBudget = options.wallBudget ?? null;
  const optimizeMode = isAutonomousOptimizeProject(project);
  const hasWindowBudget = Number.isFinite(Number(wallBudget?.windowMaxWallClockMs)) && Number(wallBudget.windowMaxWallClockMs) > 0;
  const hasTotalBudget = Number.isFinite(Number(wallBudget?.totalMaxWallClockMs)) && Number(wallBudget.totalMaxWallClockMs) > 0;
  const deadlineImminent = Boolean(
    wallBudget
    && insufficientWallReasonForNewNode({ configured: true, ...wallBudget }),
  );
  const effectiveRemainingRatio = wallBudget
    ? minWallRemainingRatio({ configured: true, ...wallBudget })
    : null;
  const remainingMsCandidates = [
    Number(wallBudget?.remainingWallMs),
    ...(hasWindowBudget ? [Number(wallBudget.windowRemainingWallMs)] : []),
    ...(hasTotalBudget ? [Number(wallBudget.totalRemainingWallMs)] : []),
  ].filter((v) => Number.isFinite(v));
  const effectiveRemainingMinutes = remainingMsCandidates.length > 0
    ? Math.max(0, Math.round(Math.min(...remainingMsCandidates) / 60_000))
    : (Number.isFinite(Number(wallBudget?.remainingMinutes)) ? Number(wallBudget.remainingMinutes) : null);

  const formatBudgetWindowSummary = () => {
    if (!wallBudget) return 'wrap-up active';
    const effPct = effectiveRemainingRatio !== null
      ? Math.round(effectiveRemainingRatio * 100)
      : Math.round((Number(wallBudget.remainingRatio) || 0) * 100);
    const effMin = effectiveRemainingMinutes ?? wallBudget.remainingMinutes ?? 0;
    if (hasWindowBudget && hasTotalBudget) {
      const winPct = Math.round((Number(wallBudget.windowRemainingRatio) || 0) * 100);
      const totalPct = Math.round((Number(wallBudget.totalRemainingRatio) || 0) * 100);
      const winMin = Math.max(0, Math.round((Number(wallBudget.windowRemainingWallMs) || 0) / 60_000));
      const totalMin = Math.max(0, Math.round((Number(wallBudget.totalRemainingWallMs) || 0) / 60_000));
      if (Math.abs(winPct - totalPct) >= 2 || winMin !== totalMin) {
        return `effective ${effMin} min / ${effPct}% (window ${winMin} min / ${winPct}%, total ${totalMin} min / ${totalPct}%)`;
      }
    }
    return `${effMin} min / ${effPct}%`;
  };

  const lateConvergence = Boolean(
    optimizeMode
    && effectiveRemainingRatio !== null
    && effectiveRemainingRatio <= 0.25,
  );
  const finalWrapUp = isFinalWrapUpActive(project, wallBudget ? { configured: true, ...wallBudget } : null);
  const suppressParallelExplore = lateConvergence || finalWrapUp || deadlineImminent;
  const earlyExploreWindow = Boolean(
    optimizeMode
    && !suppressParallelExplore
    && (effectiveRemainingRatio === null || effectiveRemainingRatio > 0.40),
  );
  const gpuPoolSize = Number(project?.config?.resourcePools?.gpu ?? 0) || 0;
  const doNotRetryFindings = [];
  const seenNegativeNodeIds = new Set();
  for (const run of rawBranchRuns) {
    const sourceReport = run?.report && typeof run.report === 'object'
      ? run.report
      : (run?.inputSnapshot?.report && typeof run.inputSnapshot.report === 'object' ? run.inputSnapshot.report : null);
    const rows = Array.isArray(sourceReport?.ruledOut)
      ? sourceReport.ruledOut
      : (Array.isArray(run?.output?.ruledOut) ? run.output.ruledOut : []);
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const nodeId = typeof row.nodeId === 'string' && row.nodeId ? row.nodeId : null;
      if (nodeId && seenNegativeNodeIds.has(nodeId)) continue;
      if (nodeId) seenNegativeNodeIds.add(nodeId);
      doNotRetryFindings.push(compactNegativeFinding(row));
      if (doNotRetryFindings.length >= 24) break;
    }
    if (doNotRetryFindings.length >= 24) break;
  }
  const text = [
    'You are the L1 lead. Use the bounded L0 BranchReports and the pending candidate queue to materialize the next useful nodes.',
    optimizeMode
      ? 'Optimize-mode depth over fragmentation (anti-fragmentation discipline): keep active exploration concentrated in at most 2 long-lived deep tracks rather than splintering into dozens of shallow 10–25-step probes, micro-tweak cascades, or audit/reconciliation-only nodes. Give each deep Worker a full timebox to run a complete multi-iteration profile -> implement -> benchmark -> refine loop (up to 260 steps) on par with a deep single-session optimizer.'
      : 'Decompose big goals: a task that cannot finish in one timebox must be split into parallel staged nodes (probe first, then measure, then aggregate), not left as one giant running node. When a running node is likely to time out or a completed node reports partial/unmet results, prefer proposing the smaller next-stage nodes that finish the remaining work instead of one more monolithic retry.',
    ...(optimizeMode && !suppressParallelExplore && gpuPoolSize >= 2 ? [
      `Multi-GPU anti-anchoring dual-track utilization (gpuPool=${gpuPoolSize}): avoid leaving the second GPU idle behind a single serial branch AND avoid anchoring every branch on the root node's initial conservative architecture. Maintain 2 complementary deep tracks when fewer than 2 deep workers are active — Track A (Exploitation): deep iterative optimization anchored on incumbentBest; Track B (Paradigm Shift${earlyExploreWindow ? ' — REQUIRED in first 60% budget if incumbentBest is still below hardware roofline or uses scalar/vector FMA' : ''}): a genuinely higher-ceiling algorithmic family or hardware primitive (e.g., hardware matrix/tensor/MMAC/MFMA instructions, Winograd/implicit-GEMM reformulation, cross-operator fusion, or layout restructuring) rather than incremental tweaks to Track A. Do NOT spawn a 3rd shallow "build hardening / safety / audit" side-node alongside 2 active deep optimization tracks during early/mid budget — fold build portability and clean-rebuild verification into the deep tracks or into the final wrap-up window.`,
    ] : []),
    ...(optimizeMode ? [
      'No premature algorithmic-family lock-out: treat do-not-retry entries as banning the same already-tested variant/parameters, NOT as permanently forbidding a redesigned high-ceiling algorithmic family (e.g., Winograd, MMAC/MFMA, persistent kernel) whose earlier prototype was untuned or truncated; when proposing a redesigned family, cite the prior nodeId and the specific architectural bottleneck being removed.',
    ] : []),
    ...(deadlineImminent ? [
      `DEADLINE IMMINENT (< 2 min wall budget remaining): DO NOT start a new experiment node that cannot compile and benchmark before deadline. Return proposals: [] so the run settles cleanly on the verified incumbent.`,
    ] : []),
    ...(lateConvergence && !deadlineImminent && !finalWrapUp ? [
      `LATE-PHASE CONVERGENCE WINDOW (${formatBudgetWindowSummary()} wall budget left): STOP opening speculative scratch rewrites or unrequested merge branches, but DO NOT freeze into delivery-only sign-off yet while >10% budget remains. Concentrate 1–2 focused deep optimization tracks directly on incumbentBest's winning algorithmic family (tiling, fusion, occupancy/register/LDS tuning, vectorization, MMAC/Winograd refinement) to push speedup higher, and deliver only verified strict improvements.`,
    ] : []),
    ...(finalWrapUp && !deadlineImminent ? [
      `LATE-PHASE CONVERGENCE WINDOW / FINAL WRAP-UP (${formatBudgetWindowSummary()}): STOP opening new exploratory optimizations. Propose at most 1 focused cold-build verification / numerical-generalization & steady-state hardening sign-off on incumbentBest if not already verified, or return proposals: [] if incumbentBest is already verified and delivered. Never overwrite a stronger verified incumbent delivery.`,
    ] : []),
    ...(supportsOnDemandGpu(project?.config) && !suppressParallelExplore ? [
      'Parallel exploration in on_demand GPU mode: experiment nodes hold 0 GPUs while coding/thinking and borrow GPUs transiently via gpu_job_run. When free worker slots (maxRunningNodes - running) >= 2 and independent hypotheses exist, propose multiple parallel branches (preferring 2 distinct deep tracks over shallow micro-tweaks) instead of serializing on pools.gpu=1.',
    ] : []),
    'Do not spawn unbounded derivations from a REFUTED goal: when a completed node reports success=false (goal refuted), propose a successor only if it can change that conclusion (new hypothesis, new method, or closing a specific blocker), and say which one in the rationale. Re-running the same refuted hypothesis with cosmetic changes is duplicate work and will be rejected.',
    'Any completed node may receive a successor, including one that already has children: the DAG is a graph, not a frontier-only tree. Branching from an older node is the supported way to re-open a state whose experiment was missing or wrong.',
    'What is forbidden is duplicate WORK: NEVER propose an experiment that repeats any node in Active/Recent Work below (whether running, planned, or already completed — even with reworded prose or a different parent). The Host enforces cross-project semantic dedup and rejects duplicates. Return proposals with parentId, title, prompt, rationale.',
    'Never propose a child mounted on an older ancestor whose task depends on the future output or commit of a currently running, planned, or deferred node: if the next step requires a running node\'s result, wait for it to finish (return proposals: []) instead of creating a premature child. Only propose independent hypotheses that can execute directly from parentId\'s existing commit.',
    'Every item in proposals WILL be materialized as a real executable DAG node. NEVER include declined, skipped, or placeholder items (e.g. "（不选）", "skip", "do not run", "placeholder", "dummy", "none") in proposals; if you only want 1 proposal, return a 1-element array without padding.',
    'If a proposal implements one of the pending branch-report candidates, set candidateId to that exact id.',
    'For every pending candidate you do not materialize in proposals, omit it from proposals and return a candidateDecisions entry: candidateId, decision (blocked_by_failed_source, needs_human_scope_decision, duplicate_of_consumed, low_confidence_only, deferred_by_pass_limit, not_selected_by_lead), and a one-line reason. Use duplicate_of_consumed (not implemented) when an existing planned/running/completed node already covers that candidate; Host persists declined candidates across cycles so you never need a dummy proposal to consume one.',
    'A retry/replace/decouple candidate whose sourceStatus is failed may be proposed under sourceParentId with the same scope and needs; the Host allows that one replacement even though the failed child exists.',
    timeboxLimitLine(project, 'lead'),
    resourceText,
    childVoteQuotaLine(project),
    'Escalate an exception instead of silently guessing; the chief is invisible to peers.',
    'Each branch report may include evidenceSnapshot.focusNodes from the Host. Treat its metrics, successCriteria, failureReason and report fields as the authoritative raw evidence for the current branch event.',
    'The Host-authoritative do-not-retry block below lists completed scientific refutations by nodeId, successCriteria, failedConditions and original metrics. NEVER propose a node that repeats one of these hypotheses/conditions; if a genuinely new condition or method is proposed, cite the nodeId it differs from in the rationale.',
    'executionFailures in branch reports are operational failures (timeout/provider/resource/tool/cancellation), not scientific refutations; do not treat them as do-not-retry evidence or a dead branch.',
    `Budget: no external tool calls; use the branch reports and candidate queue below, submit directly through structured_output, and finish within ${roleTimeoutMs(project, 'lead') / 1000} seconds.`,
    '',
    ...(previousLeadFeedback ? ['', '# Previous lead rejection feedback', JSON.stringify(previousLeadFeedback)] : []),
    ...(incumbentBest ? ['', '# Incumbent best verified node (protect this baseline; prefer building stronger optimizations directly on its commit)', JSON.stringify(incumbentBest)] : []),
    '',
    '# Authoritative do-not-retry findings (Host-derived, by nodeId, with success criteria, failed conditions and metrics)',
    JSON.stringify({ count: doNotRetryFindings.length, findings: doNotRetryFindings }),
    '',
    '# Branch reports',
    JSON.stringify(reports),
    '',
    '# Pending branch-report candidates',
    JSON.stringify({ shown: candidates.length, omitted: selection.omitted, dedupedConsumedKinds: selection.dedupedConsumed.length, candidates }),
    '',
    ...(dedupRegistry ? [
      '# Active & recent work registry (DO NOT duplicate any running, planned, or completed experiment listed here)',
      JSON.stringify(dedupRegistry),
      '',
    ] : []),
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
      doNotRetryCount: doNotRetryFindings.length,
      previousRejectionCount: previousLeadFeedback?.rejectedCount ?? 0,
    },
  };
}

export function windowWallBudgetOf(project, now = Date.now()) {
  const budget = effectiveWallBudgetOf(project, project?.autoState, now, { requireStarted: true });
  if (!budget) return null;
  return {
    ...budget,
    remainingRatio: Number(budget.remainingRatio.toFixed(3)),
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

const DECLINED_PROPOSAL_TITLE_RE = /^(?:[（(\[【]\s*(?:不选|放弃|跳过|不采用|不执行|do\s*not\s*(?:run|select|execute)|skip|declined?|not\s*selected)\s*[）)\]】])/i;

// Ordered phrase/word scanner for compound placeholder detection (English + CJK).
// Consumes separators, indices, strong placeholder terms, decline/empty terms,
// and generic slot/container words; any remaining text indicates actionable content.
const PLACEHOLDER_ATOM_RE = new RegExp(
  [
    '(?<sep>[\\s\\-–—_:|/,.;!?()\\[\\]{}（）【】「」"\'`、。，；：]+)',
    '(?<strongPhrase>(?<![a-z0-9])(?:not\\s+applicable|n\\/a)(?![a-z0-9]))',
    '(?<declinePhrase>(?<![a-z0-9])(?:do\\s+not\\s+(?:run|select|execute)|not\\s+selected|no\\s+(?:action|proposal|op)|no-op)(?![a-z0-9]))',
    '(?<strongWord>(?<![a-z0-9])(?:placeholder|dummy|stub|todo|tbd|na)(?![a-z0-9])|占位符|占位|待补充|待定|略)',
    '(?<declineWord>(?<![a-z0-9])(?:none|null|noop|empty|unused|skip(?:ped)?|declined?|omitted|ignored?)(?![a-z0-9])|请勿(?:执行|运行)|不要(?:执行|运行)|不采用|不执行|不选|跳过|放弃|忽略|空|无)',
    '(?<container>(?<![a-z0-9])(?:proposal|node|item|task|entry|slot|candidate|option|only|just|please|this|is|a|an|the|for|to)(?![a-z0-9])|提案|节点|任务|条目|槽位|候选|仅|请)',
    '(?<index>#?\\d+(?![a-z0-9]))',
  ].join('|'),
  'giy',
);

function classifyPlaceholderText(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return 'empty';
  let pos = 0;
  let strongCount = 0;
  let declineCount = 0;
  while (pos < text.length) {
    PLACEHOLDER_ATOM_RE.lastIndex = pos;
    const match = PLACEHOLDER_ATOM_RE.exec(text);
    if (!match || match.index !== pos || match[0].length === 0) {
      return 'actionable';
    }
    const g = match.groups;
    if (g.strongPhrase || g.strongWord) strongCount += 1;
    else if (g.declinePhrase || g.declineWord) declineCount += 1;
    pos = PLACEHOLDER_ATOM_RE.lastIndex;
  }
  if (strongCount > 0) return 'strong';
  if (declineCount > 0) return 'ambiguous';
  return 'actionable';
}

/**
 * Contextual placeholder detector shared by Lead proposal validation and
 * autonomous recovery materialization.
 *
 * - Always rejects explicit bracket-prefixed declined titles (e.g. `（不选）...`)
 *   and proposals whose `prompt` itself consists solely of placeholder/decline
 *   vocabulary — including compound stubs like `"dummy placeholder"`,
 *   `"placeholder - do not run"`, `"not applicable"`, or `"placeholder (2)"`.
 * - Accepts ANY real actionable prompt (even short prompts < 40 chars such as
 *   `{ title: "Skip", prompt: "Skip redundant HIP sync", rationale: "" }`) so
 *   concise executable optimization proposals are NEVER falsely discarded.
 */
export function isPlaceholderProposal(title, prompt, rationale = '') {
  const t = String(title ?? '').trim();
  if (DECLINED_PROPOSAL_TITLE_RE.test(t)) return true;
  const titleClass = classifyPlaceholderText(title);
  const promptClass = classifyPlaceholderText(prompt);
  const rationaleClass = classifyPlaceholderText(rationale);
  if (promptClass === 'strong' || promptClass === 'ambiguous') return true;
  if (promptClass === 'empty') return titleClass === 'strong' || titleClass === 'ambiguous';
  if (titleClass === 'strong' && rationaleClass !== 'actionable') return true;
  return false;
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
  if (result?.code === 'declined_placeholder') return 'not_selected_by_lead';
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
        ...(result.explicitCandidate !== undefined ? { explicitCandidate: result.explicitCandidate } : {}),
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

function chiefPrompt(project, node, review, options = {}) {
  const resources = options?.resources ?? null;
  return [
    'You are the L2 chief. Decide one routed exception. You may keep, defer or withdraw the node.',
    'A keep requires at least one verified raw-data pointer and a non-empty evidence chain.',
    'Each verifiedEvidence item must be {nodeId, field, quote}. Allowed field values (exact): ' + EVIDENCE_FIELDS.join(', ') + '.',
    'field must be one of those exact literals, not a description; a missing or unknown field is rejected with the allowed list. quote must be text present in that field.',
    'For defer/withdraw, include a rationale. If an automatic rule selected the action, name it in ruleName and explain why withdraw is required instead of defer.',
    'Do not create nodes or run the experiment; the lead already materialized the optimistic p2 child.',
    'Keeping a node (`keep`) leaves it queued as `planned`: the Host dispatcher already enforces `maxRunningNodes`, device policies, and GPU leases, so a kept node will NOT run concurrently when slots are full.',
    'Do NOT `defer` a valid queued node merely because another node is currently running (deferring permanently removes it from the runnable queue and does not auto-wake when the running node finishes). Use `withdraw` if the proposal is duplicate, invalid, or prematurely depends on an unfinished node\'s future output.',
    `Budget: no external tool calls; use the node and review tree below, submit directly through structured_output, and finish within ${roleTimeoutMs(project, 'chief') / 1000} seconds.`,
    '',
    '# Pending node',
    JSON.stringify({
      id: node.id,
      parentId: node.parentId ?? null,
      title: node.title,
      priority: node.priority,
      ...(Array.isArray(node.proposalWarnings) && node.proposalWarnings.length > 0 ? { proposalWarnings: node.proposalWarnings } : {}),
      pendingHighReview: node.pendingHighReview,
    }),
    ...(resources ? [
      '',
      '# Project concurrency & capacity',
      JSON.stringify({
        runningCount: resources.runningCount ?? 0,
        maxRunningNodes: resources.maxRunningNodes ?? project?.config?.maxRunningNodes ?? 4,
        maxNodes: project?.config?.maxNodes ?? 1024,
        gpuMode: supportsOnDemandGpu(project?.config) ? 'on_demand' : 'whole_node',
      }),
    ] : []),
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
    supportsOnDemandGpu(project?.config)
      ? '2. Size the proposal count to idle WORKER slots (resources.maxRunningNodes - resources.runningCount): in on_demand GPU mode, nodes hold 0 GPUs while thinking and share the GPU pool via gpu_job_run. When free worker slots exceed runnable nodes, propose 2-4 INDEPENDENT parallel successors (even if pools.gpu=1 or free.gpu=0 transiently); when free worker slots < 2 propose only the best next step.'
      : '2. Size the proposal count to idle capacity: resources.free / resources.maxRunningNodes say how many\n   slots are idle. When free slots exceed the runnable nodes, propose 2-4 INDEPENDENT successors so the\n   queue does not drain; when capacity is tight (free < 2) propose only the best next step.',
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
        '- If cluster.pools.gpu.free is 0, prefer starts: [] (or explicitly accept queueing for a',
        '  high-priority node and say so). Do not assume capacity beyond what cluster reports.',
        '- cluster.project.gpuQuota (if set) is the optional per-project GPU concurrency cap; never',
        '  propose starts that would exceed it.',
        '- If cluster.fleet.enabled is true, a node with needs.machines>1 asks the coordinator for a',
        '  multi-machine whole-GPU lease and the Host runs its GPU workload via SSH/containers on those machines.',
        '  You still only choose node ids; you cannot choose which machines are granted.',
        '- cluster.placementPolicy (if set) is the project\'s natural-language GPU allocation preference,',
        '  already compiled into hard requirements/preferences. If the matching free fleet machines are 0 (see',
        '  cluster.fleetMachines labels/models), prefer starts: [] instead of queueing unnecessarily.',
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
      ? (supportsOnDemandGpu(project?.config)
          ? '2. on_demand GPU mode: single-machine experiment nodes launch with gpu=0 and borrow GPUs transiently via gpu_job_run, so running + chosen may fill up to maxRunningNodes even when cluster.pools.gpu.free is 0; for whole-GPU / multi-machine nodes, runtime acquires a coordinator lease at start.'
          : '2. Never claim a GPU is reserved: runtime acquires a whole-GPU lease from the coordinator at start; if unavailable the node enters the coordinator queue.')
      : (supportsOnDemandGpu(project?.config)
          ? '2. on_demand GPU mode: experiment nodes launch with gpu=0 and share the GPU pool per gpu_job_run; running + chosen may fill up to maxRunningNodes even while a sibling gpu_job temporarily holds free.gpu=0. Non-GPU resource needs must still fit resources.pools.'
          : '2. Chosen needs plus resources.held must stay within resources.pools; running + chosen must not exceed maxRunningNodes.'),
    '3. Worktree isolation: every experiment node executes in its own isolated git worktree and branch (never a shared working directory). Sibling nodes sharing parentId or baseCommit cannot interfere with each other\'s files or git state; do NOT hold back parallel siblings out of fear of source-state interference.',
    '4. Array order is priority. Prefer cheap, high-information nodes that unblock later work.',
    '5. starts: [] is valid when waiting is better.',
    '6. Submit your entire answer through structured_output.',
    '',
    '# Snapshot',
    JSON.stringify(snapshot, null, 2),
  ].filter((line, index, lines) => !(line === '' && lines[index - 1] === '')).join('\n');
}

/** Extract committed events directly from a live in-memory DSH Session (zero disk I/O). */
function extractLiveSessionEvents(session) {
  if (!session || typeof session !== 'object') return null;
  try {
    if (typeof session.snapshotEvents === 'function') {
      const events = session.snapshotEvents();
      if (Array.isArray(events) && events.length > 0) return events;
    }
    if (typeof session.seq === 'number' && typeof session.eventAt === 'function') {
      const events = [];
      for (let seq = 0; seq < session.seq; seq += 1) {
        const ev = session.eventAt(seq);
        if (ev !== undefined) events.push(ev);
      }
      if (events.length > 0) return events;
    }
  } catch (fault) {
    reportFault('experts/planning.extractLiveSessionEvents', fault);
  }
  return null;
}

function extractEventsFailure(events) {
  const list = Array.isArray(events) ? events : [];
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const event = list[index];
    if (event?.type === 'turn/end' && event.data?.error) return event.data.error;
  }
  return null;
}

function extractEventsUsage(events) {
  const totals = { inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, toolCalls: 0 };
  for (const event of Array.isArray(events) ? events : []) {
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
  if (totals.totalTokens === 0) totals.totalTokens = totals.inputTokens + totals.outputTokens;
  return totals;
}

/**
 * Extract both token usage and durable turn error from either an in-memory
 * live session snapshot (0 disk I/O) or a SINGLE `readSurface` fallback read.
 */
async function sessionOutcome(ctx, sessionId, { throwOnError = false, events = null } = {}) {
  if (Array.isArray(events)) {
    return {
      usage: extractEventsUsage(events),
      childError: extractEventsFailure(events),
      source: 'live_session',
    };
  }
  if (typeof ctx?.sessionQuery?.readSurface !== 'function') {
    return {
      usage: extractEventsUsage(null),
      childError: null,
      source: 'none',
    };
  }
  try {
    const snapshot = await ctx.sessionQuery.readSurface(sessionId);
    const surfaceEvents = Array.isArray(snapshot?.events) ? snapshot.events : [];
    return {
      usage: extractEventsUsage(surfaceEvents),
      childError: extractEventsFailure(surfaceEvents),
      source: 'read_surface',
    };
  } catch (fault) {
    reportFault('experts/planning.sessionUsage:1048', fault);
    if (throwOnError) throw fault;
    return {
      usage: extractEventsUsage(null),
      childError: null,
      source: 'unavailable',
    };
  }
}

/** Round 38: recover the durable turn error when the live child event was missed. */
async function sessionFailure(ctx, sessionId) {
  try {
    const snapshot = await ctx.sessionQuery.readSurface(sessionId);
    return extractEventsFailure(snapshot?.events);
  } catch (fault) {
    reportFault('experts/planning.sessionFailure:1027', fault);
    // surface unavailable
  }
  return null;
}

async function sessionUsage(ctx, sessionId, { throwOnError = false } = {}) {
  const outcome = await sessionOutcome(ctx, sessionId, { throwOnError });
  return outcome.usage;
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
  const heads = parents.map((parent) => ({ parentId: parent.id, nodeId: parent.id, headCommit: parent.git?.headCommit ?? null }));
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
      branch: primary.git?.branch ?? null,
      worktreePath: null,
      synthesized: true,
      baseCommit: primary.git?.headCommit ?? null,
      headCommit: primary.git?.headCommit ?? null,
    },
    timestamps: { createdAt: now, lastActivityAt: now, plannedAt: now, runnableAt: now, startedAt: now, finishedAt: now, updatedAt: now },
  };
}

export {
  formatReceivedValue, ADVISOR_SCHEMA, SCHEDULER_SCHEMA, CHIEF_SCHEMA, ROLE_BUDGETS,
  roleTimeoutSource, RESOURCE_OMIT_ADVICE, resourceAvailabilityLabel, childVoteQuotaText,
  runningAtRiskNodes, resourceFacts, branchPrompt, leadPromptParts, boundedText,
  leadDecisionMap, STRUCTURAL_REJECTION_CODES, candidateDecisionRows, decisionSummary,
  leadStallReason, mostRecentLeadFeedback, buildLeadTrace, chiefPrompt, advisorPrompt,
  schedulerPrompt, extractLiveSessionEvents, sessionOutcome, sessionFailure, sessionUsage,
  mergeAdvisorOutputs, blocksText, runId, cycleId,
  };
