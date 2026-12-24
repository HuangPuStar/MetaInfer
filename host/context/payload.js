/**
 * Advisor/scheduler context payload (QA Q6, design decision B25).
 *
 * The old snapshot inlined every node, every candidate parent and the whole
 * report into the prompt; at a few hundred nodes it blew the context budget and
 * the advisor started truncating silently. This module builds a **bounded**
 * payload instead:
 *
 *   project   identity + a <=1500 char brief (not the whole config)
 *   budget    what is left, so the advisor can throttle itself
 *   focus     <=8 active leaves, with priority and a machine-readable reason
 *   running   what occupies the GPUs, with elapsed / lastActivity
 *   failures  <=5 recent failures with the error and cause pointer
 *   ledger    open / confirmed / ruled out hypotheses (bounded)
 *   index     counts only; navigation goes through dag_query / dag_get
 *
 * `_truncated` markers are always explicit ({shown,total}) so a reader can tell
 * the difference between "there are 3 failures" and "there are 3 shown of 41".
 * The byte budget is enforced by dropping decorative sections first; the final
 * fallback keeps identity, budget and counts.
 */

import { nodeFailureReason } from '../failure.js';
import { capacityOf } from '../kernel/capacity.js';
import { comparePriority } from '../kernel/priority.js';
import { isDeferredNode } from '../kernel/runnable.js';

export const CONTEXT_BUDGET_BYTES = 12 * 1024;

export const DEFAULT_CONTEXT_LIMITS = Object.freeze({
  brief: 1_500,
  goal: 600,
  focus: 8,
  running: 6,
  failures: 5,
  errorChars: 300,
  ledgerOpen: 8,
  ledgerConfirmed: 4,
  ledgerRuledOut: 6,
  evidence: 2,
  maxBytes: CONTEXT_BUDGET_BYTES,
});

const ACTIVE_STATUSES = new Set(['planned', 'running', 'failed', 'proposed']);

function text(value, max) {
  if (typeof value !== 'string') return '';
  if (max <= 0) return '';
  return value.length > max ? `${value.slice(0, Math.max(0, max - 1))}…` : value;
}

function truncateUtf8(value, maxBytes) {
  if (typeof value !== 'string' || maxBytes <= 0) return '';
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  const ellipsis = '…';
  const ellipsisBytes = Buffer.byteLength(ellipsis, 'utf8');
  if (maxBytes <= ellipsisBytes) return '';
  const target = maxBytes - ellipsisBytes;
  let out = '';
  let used = 0;
  for (const ch of value) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (used + chBytes > target) break;
    out += ch;
    used += chBytes;
  }
  return out + ellipsis;
}

function finiteTimestamp(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return null;
}

function attemptCountOf(node) {
  if (Number.isInteger(node?.currentAttempt) && node.currentAttempt > 0) return node.currentAttempt;
  if (Array.isArray(node?.attempts) && node.attempts.length > 0) return node.attempts.length;
  return Number.isFinite(node?.attempt) ? node.attempt : 0;
}

function failedTimestampOf(node) {
  return finiteTimestamp(
    node?.timestamps?.finishedAt,
    node?.timestamps?.completedAt,
    node?.finishedAt,
    node?.completedAt,
  );
}

function parentsOf(node) {
  if (Array.isArray(node.parentIds) && node.parentIds.length > 0) return node.parentIds;
  return node.parentId ? [node.parentId] : [];
}

function childCounts(nodes) {
  const counts = new Map();
  for (const node of nodes) {
    if (node.status === 'proposed' || node.kind === 'gpu_job') continue;
    for (const parentId of parentsOf(node)) counts.set(parentId, (counts.get(parentId) ?? 0) + 1);
  }
  return counts;
}

/** Resolve the human brief: explicit config first, then top-level brief/title/goal. */
export function projectBrief(project, max = 1_500) {
  const config = project?.config ?? {};
  const nonEmpty = (value) => (typeof value === 'string' && value.trim().length > 0 ? value.trim() : '');
  const raw = nonEmpty(config.brief)
    || nonEmpty(config.summary)
    || nonEmpty(config.goal)
    || nonEmpty(project?.brief);
  const fallback = [project?.title, project?.name, config.goal]
    .map(nonEmpty)
    .filter(Boolean)
    .join('\n');
  return text(raw || fallback || '', max);
}

/** Local capacity view; cluster free counts are folded in by the caller when known. */
function resourcesView(project, nodes) {
  const cap = capacityOf(project ?? { config: {} }, nodes);
  const pools = project?.config?.resourcePools ?? {};
  const maxRunningNodes = project?.config?.maxRunningNodes ?? 4;
  return {
    pools,
    held: cap.held,
    free: cap.free,
    maxRunningNodes,
    runningCount: cap.runningCount,
    occupiedCount: cap.occupiedCount,
    freeSlots: Math.max(0, maxRunningNodes - (cap.occupiedCount ?? cap.runningCount ?? 0)),
    gpuMode: project?.config?.gpuMode === 'on_demand' ? 'on_demand' : 'node_lifetime',
  };
}

function budgetView(project, now) {
  const auto = project?.config?.auto ?? {};
  const counters = project?.counters ?? {};
  const autoState = project?.autoState && typeof project.autoState === 'object' ? project.autoState : null;
  const priorActive = finiteTimestamp(autoState?.activeWallMs);
  const autoStartedAt = finiteTimestamp(autoState?.segmentStartedAt, autoState?.startedAt);
  const startedAt = finiteTimestamp(
    auto.startedAt,
    autoStartedAt,
    project?.timestamps?.startedAt,
    project?.createdAt,
  );
  let elapsedMs = 0;
  if (autoState?.status === 'running' && autoStartedAt !== null) {
    elapsedMs = Math.max(0, priorActive ?? 0) + Math.max(0, now - autoStartedAt);
  } else if (priorActive !== null && autoState?.status && autoState.status !== 'running') {
    elapsedMs = Math.max(0, priorActive);
  } else if (startedAt !== null) {
    elapsedMs = Math.max(0, now - startedAt);
  }
  return {
    maxTokens: auto.maxTokens ?? 0,
    tokensUsed: Math.round(counters.tokensUsed ?? 0),
    maxCostUsd: auto.maxCostUsd ?? 0,
    costUsed: Number((counters.costUsd ?? 0).toFixed(4)),
    maxCycles: auto.maxCycles ?? 50,
    cycles: Math.round(counters.cycles ?? 0),
    maxWallClockMs: auto.maxWallClockMs ?? 72 * 60 * 60 * 1000,
    elapsedMs,
  };
}

function focusReason(node) {
  if (node.status === 'running') return 'running';
  if (node.status === 'proposed') return 'awaiting_approval';
  if (node.status === 'failed') return 'failed_needs_decision';
  if (node.dispatchHold) return 'dispatch_hold';
  return 'next_by_priority';
}

function focusRow(node) {
  return {
    id: node.id,
    title: text(node.title ?? '', 160),
    status: node.status,
    why: focusReason(node),
    priority: { class: node.priority?.class ?? 'p2', score: Number(node.priority?.score ?? 0) },
    parentIds: parentsOf(node),
    needs: node.needs ?? {},
    timeboxMs: node.timeboxMs ?? null,
    rev: node.rev ?? 0,
  };
}

function runningRow(node, now) {
  const startedAt = finiteTimestamp(node.timestamps?.startedAt, node.startedAt);
  const lastActivity = finiteTimestamp(node.timestamps?.lastActivityAt, node.timestamps?.lastEventAt, node.lastEventAt, startedAt);
  return {
    id: node.id,
    ...(node.kind === 'gpu_job' ? { kind: 'gpu_job', parentId: node.parentId ?? null } : {}),
    title: text(node.title ?? '', 120),
    elapsedMs: startedAt !== null ? Math.max(0, now - startedAt) : null,
    lastActivityMs: lastActivity !== null ? Math.max(0, now - lastActivity) : null,
    attempt: attemptCountOf(node),
    needs: node.needs ?? {},
    ...(node.resourcesHeld ? { resourcesHeld: node.resourcesHeld } : {}),
  };
}

function failureRow(node, maxError) {
  const reason = nodeFailureReason(node, Math.max(1, maxError + 1));
  return {
    id: node.id,
    title: text(node.title ?? '', 120),
    error: text(reason, maxError),
    causeId: node.causeId ?? node.lastCauseId ?? null,
    finishedAt: failedTimestampOf(node),
    attempts: attemptCountOf(node),
  };
}

/** Re-bound an incoming ledger view to the payload's own limits (B25). */
export function boundedLedger(view, limits) {
  const counts = view?.counts ?? { open: 0, confirmed: 0, ruledOut: 0, total: 0 };
  const pick = (list, max) => (Array.isArray(list) ? list.slice(0, max) : []);
  const open = pick(view?.open, limits.ledgerOpen);
  const confirmed = pick(view?.confirmed, limits.ledgerConfirmed);
  const ruledOut = pick(view?.ruledOut, limits.ledgerRuledOut);
  return {
    counts,
    open,
    confirmed,
    ruledOut,
    _truncated: {
      open: counts.open > open.length ? { shown: open.length, total: counts.open } : null,
      confirmed: counts.confirmed > confirmed.length ? { shown: confirmed.length, total: counts.confirmed } : null,
      ruledOut: counts.ruledOut > ruledOut.length ? { shown: ruledOut.length, total: counts.ruledOut } : null,
    },
  };
}

/**
 * Compute the DAG depth per node iteratively (O(nodes + edges), immune to call
 * stack overflow regardless of parent-first or child-first node ordering).
 * @returns {{ maxDepth: number, depth: Map<string, number> }}
 */
export function dagDepth(nodes) {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const depth = new Map();
  const visiting = new Set();
  for (const startNode of nodes) {
    if (depth.has(startNode.id)) continue;
    const stack = [{
      node: startNode,
      parents: parentsOf(startNode).filter((id) => byId.has(id)),
      idx: 0,
      maxParentDepth: -1,
    }];
    visiting.add(startNode.id);
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      if (frame.idx < frame.parents.length) {
        const parentId = frame.parents[frame.idx];
        frame.idx += 1;
        if (depth.has(parentId)) {
          frame.maxParentDepth = Math.max(frame.maxParentDepth, depth.get(parentId));
        } else if (visiting.has(parentId)) {
          // Cycle guard: matches recursive `if (visiting.has(id)) return 0`.
          frame.maxParentDepth = Math.max(frame.maxParentDepth, 0);
        } else {
          const parentNode = byId.get(parentId);
          visiting.add(parentId);
          stack.push({
            node: parentNode,
            parents: parentsOf(parentNode).filter((id) => byId.has(id)),
            idx: 0,
            maxParentDepth: -1,
          });
        }
      } else {
        stack.pop();
        visiting.delete(frame.node.id);
        const value = frame.parents.length === 0 ? 0 : 1 + frame.maxParentDepth;
        depth.set(frame.node.id, value);
        if (stack.length > 0) {
          stack[stack.length - 1].maxParentDepth = Math.max(stack[stack.length - 1].maxParentDepth, value);
        }
      }
    }
  }
  let maxDepth = 0;
  for (const value of depth.values()) maxDepth = Math.max(maxDepth, value);
  return { maxDepth, depth };
}

/**
 * @param {object} input
 * @param {object} input.project
 * @param {object[]} input.nodes
 * @param {object} [input.ledger] output of ledgerView()
 * @param {number} [input.now]
 * @param {object} [input.limits]
 */
export function buildContextPayload({ project, nodes = [], ledger = null, now = Date.now(), limits = {} }) {
  const effectiveNow = finiteTimestamp(now) ?? Date.now();
  const config = { ...DEFAULT_CONTEXT_LIMITS, ...limits };
  const counts = {};
  for (const node of nodes) counts[node.status] = (counts[node.status] ?? 0) + 1;
  const children = childCounts(nodes);
  const running = nodes.filter((node) => node.status === 'running')
    .sort((a, b) => (finiteTimestamp(b.timestamps?.startedAt, b.startedAt) ?? -Infinity) - (finiteTimestamp(a.timestamps?.startedAt, a.startedAt) ?? -Infinity));
  const active = nodes
    .filter((node) => node.kind !== 'gpu_job'
      && ACTIVE_STATUSES.has(node.status)
      && !(node.status === 'planned' && isDeferredNode(node, effectiveNow))
      && (node.status === 'running' || (children.get(node.id) ?? 0) === 0))
    .sort((a, b) => {
      const rank = { running: 0, proposed: 1, planned: 2, failed: 3 };
      const byRank = (rank[a.status] ?? 4) - (rank[b.status] ?? 4);
      if (byRank !== 0) return byRank;
      return comparePriority(a, b);
    });
  const failed = nodes
    .filter((node) => node.kind !== 'gpu_job' && node.status === 'failed')
    .sort((a, b) => (failedTimestampOf(b) ?? -Infinity) - (failedTimestampOf(a) ?? -Infinity));
  const { maxDepth } = dagDepth(nodes);

  const focus = active.slice(0, config.focus).map(focusRow);
  const payload = {
    project: {
      id: project?.id ?? null,
      title: text(project?.title ?? project?.name ?? '', 200),
      mode: project?.mode ?? 'manual',
      brief: projectBrief(project, config.brief),
      tags: Array.isArray(project?.config?.tags) ? project.config.tags.slice(0, 12) : [],
      revision: project?.revision ?? 0,
      rootNodeId: project?.rootNodeId ?? project?.config?.rootNodeId ?? null,
    },
    budget: budgetView(project, effectiveNow),
    resources: resourcesView(project, nodes),
    focus,
    running: running.slice(0, config.running).map((node) => runningRow(node, effectiveNow)),
    recentFailures: failed.slice(0, config.failures).map((node) => failureRow(node, config.errorChars)),
    ledger: boundedLedger(ledger, config),
    index: { counts, total: nodes.length, maxDepth },
    _truncated: {
      focus: active.length > config.focus ? { shown: focus.length, total: active.length } : null,
      running: running.length > config.running ? { shown: config.running, total: running.length } : null,
      recentFailures: failed.length > config.failures ? { shown: config.failures, total: failed.length } : null,
    },
    guidance: {
      navigation: 'This payload is intentionally incomplete. Use dag_query (status / subtreeOf / depth / since / text) and dag_get(nodeIds) for anything not in focus.',
      propose: 'Propose successors for any completed node with a commit — a leaf in focus, or an ancestor found via dag_query. A parent that already has children may still be branched again (that is how an older state is re-opened); only the same hypothesis from the same parent is rejected.',
    },
  };
  return enforceByteBudget(payload, config.maxBytes);
}

/** @returns {number} UTF-8 bytes of the serialized payload. */
export function payloadBytes(payload) {
  return Buffer.byteLength(JSON.stringify(payload), 'utf8');
}

/**
 * Drop decorative sections until the payload fits. Ordered so the advisor
 * loses history before it loses the work it must decide on (B25 explicit
 * truncation, never silent).
 * @param {object} payload
 * @param {number} maxBytes
 */
export function enforceByteBudget(payload, maxBytes = CONTEXT_BUDGET_BYTES) {
  if (payloadBytes(payload) <= maxBytes) return payload;
  const out = structuredClone(payload ?? {});
  if (!out._truncated || typeof out._truncated !== 'object' || Array.isArray(out._truncated)) {
    out._truncated = {};
  }
  const mark = (key, shown, total) => {
    out._truncated[key] = { shown, total };
  };
  const stages = [
    () => {
      if (Array.isArray(out.ledger?.ruledOut)) {
        const total = out.ledger.ruledOut.length;
        out.ledger.ruledOut = [];
        mark('ledger.ruledOut', 0, total);
      }
    },
    () => {
      if (Array.isArray(out.recentFailures)) {
        const total = out.recentFailures.length;
        out.recentFailures = out.recentFailures.slice(0, 2);
        mark('recentFailures', out.recentFailures.length, total);
      }
    },
    () => {
      if (Array.isArray(out.ledger?.confirmed)) {
        const total = out.ledger.confirmed.length;
        out.ledger.confirmed = [];
        mark('ledger.confirmed', 0, total);
      }
    },
    () => {
      if (Array.isArray(out.focus)) {
        const total = out.focus.length;
        out.focus = out.focus.slice(0, Math.min(4, total));
        mark('focus', out.focus.length, total);
      }
    },
    () => {
      if (Array.isArray(out.running)) {
        const total = out.running.length;
        out.running = out.running.slice(0, 2);
        mark('running', out.running.length, total);
      }
    },
    () => {
      if (typeof out.project?.brief === 'string') {
        const total = out.project.brief.length;
        out.project.brief = truncateUtf8(text(out.project.brief, 400), Math.min(400, Math.max(32, Math.floor(maxBytes / 3))));
        mark('project.brief', out.project.brief.length, total);
      }
    },
    () => {
      if (Array.isArray(out.focus)) {
        const total = out.focus.length;
        out.focus = [];
        mark('focus', 0, total);
      }
      if (out.ledger && typeof out.ledger === 'object') {
        if (Array.isArray(out.ledger.open)) {
          const total = out.ledger.open.length;
          out.ledger.open = [];
          mark('ledger.open', 0, total);
        }
      }
      if (Array.isArray(out.recentFailures)) {
        const total = out.recentFailures.length;
        out.recentFailures = [];
        mark('recentFailures', 0, total);
      }
      if (out.budget && typeof out.budget === 'object') {
        out.budget = { maxTokens: out.budget.maxTokens ?? 0, tokensUsed: out.budget.tokensUsed ?? 0 };
      }
      out._truncated.full = true;
    },
  ];
  for (const stage of stages) {
    stage();
    if (payloadBytes(out) <= maxBytes) return out;
  }
  // Last resort: identity, counts and budget only. Never return an oversized
  // payload just because the caller asked for an impossible budget or multibyte UTF-8 text.
  const rawTitle = typeof out.project?.title === 'string' ? out.project.title : '';
  const minimal = {
    project: { id: out.project?.id ?? null, title: truncateUtf8(text(rawTitle, 120), Math.max(16, Math.floor(maxBytes / 4))) },
    index: { counts: out.index?.counts ?? {}, total: out.index?.total ?? 0 },
    budget: { maxTokens: out.budget?.maxTokens ?? 0, tokensUsed: out.budget?.tokensUsed ?? 0 },
    _truncated: { ...out._truncated, full: true },
  };
  if (payloadBytes(minimal) <= maxBytes) return minimal;
  const bare = { project: { id: out.project?.id ?? null }, index: { total: out.index?.total ?? 0 }, _truncated: { full: true } };
  if (payloadBytes(bare) <= maxBytes) return bare;
  const tiny = { project: { id: typeof out.project?.id === 'string' ? truncateUtf8(out.project.id, Math.max(0, maxBytes - 48)) : null }, _truncated: { full: true } };
  return payloadBytes(tiny) <= maxBytes ? tiny : { _truncated: { full: true } };
}
