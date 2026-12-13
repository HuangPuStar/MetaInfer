/**
 * Cross-project semantic deduplication and uncompressed active-work registry.
 *
 * Pure prompt-hash equality under the same parent let paraphrased duplicates
 * slip through (burning millions of tokens when L1 re-proposed an already
 * running or completed experiment with slightly different wording). This module
 * provides deterministic, zero-LLM semantic similarity guards and a compact
 * active/completed registry injected directly into L1 planning prompts.
 */
import { isNonBlockingSuccessor } from '../kernel/runnable.js';

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'onto', 'over', 'under',
  'using', 'based', 'test', 'run', 'verify', 'check', 'experiment', 'node', 'task',
  'implement', 'create', 'update', 'improve', 'optimize', 'evaluate', 'benchmark',
  '进行', '执行', '测试', '验证', '实验', '节点', '优化', '改进', '检查', '对比', '分析', '以及', '通过', '使用', '针对',
]);

/** Extract normalized ASCII words + CJK character bigrams for language-agnostic matching. */
export function normalizeConceptTokens(text) {
  const raw = String(text ?? '').toLowerCase().trim();
  if (!raw) return new Set();
  const tokens = new Set();
  // ASCII / alphanumeric identifiers (e.g. fp8, s2, d1, hip, triton, blockwise_128)
  for (const m of raw.matchAll(/[a-z0-9][a-z0-9_.-]{1,}/g)) {
    const tok = m[0].replace(/^[._-]+|[._-]+$/g, '');
    if (tok.length >= 2 && !STOP_WORDS.has(tok)) tokens.add(tok);
  }
  // CJK character bigrams so Chinese rewordings still share strong overlap
  for (const m of raw.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const seg = m[0];
    if (seg.length === 2) {
      if (!STOP_WORDS.has(seg)) tokens.add(seg);
    } else {
      for (let i = 0; i < seg.length - 1; i += 1) {
        const bg = seg.slice(i, i + 2);
        if (!STOP_WORDS.has(bg)) tokens.add(bg);
      }
    }
  }
  return tokens;
}

export function jaccardSimilarity(setA, setB) {
  if (!setA || !setB || setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  const [small, big] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  for (const tok of small) if (big.has(tok)) inter += 1;
  const union = setA.size + setB.size - inter;
  return union > 0 ? inter / union : 0;
}

export function semanticSignatureOf(item) {
  const comp = typeof item?.targetComponent === 'string' ? item.targetComponent.trim().toLowerCase() : '';
  const hyp = typeof item?.hypothesisKey === 'string' ? item.hypothesisKey.trim().toLowerCase() : '';
  if (!comp && !hyp) return null;
  return `${comp}::${hyp}`;
}

/**
 * Extract numeric / shape / variant identifiers (e.g. s1, s2, d1, 64, 128,
 * 1e-4, 3e-4, tile_64, bf16, fp8) so legitimate parameter sweeps across
 * distinct shapes or hyperparams are not falsely flagged as semantic duplicates.
 */
export function extractVariantTokens(text) {
  const raw = String(text ?? '').toLowerCase();
  const out = new Set();
  for (const m of raw.matchAll(/\b(?:[a-z]+[_-]?\d+(?:\.[a-z0-9_-]+)?|\d+(?:\.\d+)?(?:e[+-]?\d+)?[a-z0-9_-]*)\b/g)) {
    const tok = m[0];
    // Skip node IDs like n-0014 so citing a parent/sibling node does not mask a duplicate
    if (/^n-\d+$/.test(tok)) continue;
    out.add(tok);
  }
  return out;
}

function hasDistinctVariantSweep(propTitle, propPrompt, nodeTitle, nodePrompt) {
  const pTitleVar = extractVariantTokens(propTitle);
  const nTitleVar = extractVariantTokens(nodeTitle);
  if (pTitleVar.size > 0 && nTitleVar.size > 0) {
    const titleVarSim = jaccardSimilarity(pTitleVar, nTitleVar);
    const pOnly = [...pTitleVar].some((t) => !nTitleVar.has(t));
    const nOnly = [...nTitleVar].some((t) => !pTitleVar.has(t));
    if (pOnly && nOnly && titleVarSim < 0.5) return true;
  }
  const pAllVar = extractVariantTokens(`${propTitle} ${propPrompt}`);
  const nAllVar = extractVariantTokens(`${nodeTitle} ${nodePrompt}`);
  if (pAllVar.size >= 2 && nAllVar.size >= 2) {
    const allVarSim = jaccardSimilarity(pAllVar, nAllVar);
    const pOnly = [...pAllVar].filter((t) => !nAllVar.has(t)).length;
    const nOnly = [...nAllVar].filter((t) => !pAllVar.has(t)).length;
    if (pOnly >= 2 && nOnly >= 2 && allVarSim < 0.4) return true;
  }
  return false;
}

/**
 * Find a semantically duplicate active (running/planned/proposed) or completed
 * node across the entire project.
 *
 * @returns {{ duplicate: boolean, code?: string, conflictNodeId?: string, conflictStatus?: string, similarity?: number, reason?: string }}
 */
export function findSemanticDuplicate(proposal, nodes, {
  parentId = null,
  replacingFailedSource = false,
  replacementTarget = null,
} = {}) {
  if (replacingFailedSource) return { duplicate: false };
  const propTitle = String(proposal?.title ?? '').trim();
  const propPrompt = String(proposal?.prompt ?? '').trim();
  const propSig = semanticSignatureOf(proposal);
  const titleTokens = normalizeConceptTokens(propTitle);
  const combinedTokens = normalizeConceptTokens(`${propTitle} ${propPrompt}`);
  const hasEnoughTokens = combinedTokens.size >= 4;

  for (const node of nodes || []) {
    if (!node || node.archivedAt) continue;
    if (replacementTarget && node.id === replacementTarget) continue;
    if (isNonBlockingSuccessor(node)) continue;
    const status = node.status;
    const isInFlight = status === 'running' || status === 'planned' || status === 'proposed';
    const isCompleted = status === 'completed';
    if (!isInFlight && !isCompleted) continue;

    // 1. Explicit semantic signature match (works across all parents)
    const nodeSig = semanticSignatureOf(node) || semanticSignatureOf(node.reviewMeta);
    if (propSig && nodeSig && propSig === nodeSig) {
      return {
        duplicate: true,
        code: isInFlight ? 'duplicate_in_flight' : 'duplicate_completed',
        conflictNodeId: node.id,
        conflictStatus: status,
        similarity: 1,
        reason: `duplicate semantic signature (${propSig}) already ${status} in ${node.id} (${node.title ?? node.id})`,
      };
    }

    if (!hasEnoughTokens) continue;
    const nodeTitleTokens = normalizeConceptTokens(node.title);
    const nodeCombinedTokens = normalizeConceptTokens(`${node.title ?? ''} ${node.prompt ?? ''}`);
    if (nodeCombinedTokens.size < 4) continue;

    if (hasDistinctVariantSweep(propTitle, propPrompt, node.title ?? '', node.prompt ?? '')) continue;

    const titleSim = jaccardSimilarity(titleTokens, nodeTitleTokens);
    const combinedSim = jaccardSimilarity(combinedTokens, nodeCombinedTokens);

    // 2. Active in-flight nodes: strict under the same parent; across different
    // parents require rich non-node-id token diversity so generic branch titles
    // like "child for optimization n-0003" vs "n-0004" on distinct parents do not collide.
    if (isInFlight) {
      const sameParent = Boolean(parentId && node.parentId === parentId);
      const hitSameParent = sameParent && (combinedSim >= 0.62 || (titleTokens.size >= 3 && nodeTitleTokens.size >= 3 && titleSim >= 0.72 && combinedSim >= 0.42));
      const nonIdCount = (set) => {
        let count = 0;
        for (const tok of set) if (!/^n-\d+$/.test(tok)) count += 1;
        return count;
      };
      const hitCrossParent = !sameParent
        && nonIdCount(combinedTokens) >= 5
        && nonIdCount(nodeCombinedTokens) >= 5
        && (combinedSim >= 0.64 || (titleTokens.size >= 4 && nodeTitleTokens.size >= 4 && titleSim >= 0.72 && combinedSim >= 0.45));
      if (hitSameParent || hitCrossParent) {
        const sim = Number(Math.max(combinedSim, titleSim).toFixed(2));
        return {
          duplicate: true,
          code: 'duplicate_in_flight',
          conflictNodeId: node.id,
          conflictStatus: status,
          similarity: sim,
          reason: `duplicate of ${status} node ${node.id} ("${String(node.title ?? '').slice(0, 80)}", similarity=${sim}); wait for it to finish instead of re-dispatching`,
        };
      }
    }

    // 3. Completed nodes: guard same-parent strongly and cross-project when very high overlap
    if (isCompleted) {
      const sameParent = Boolean(parentId && node.parentId === parentId);
      const hitSameParent = sameParent && (combinedSim >= 0.65 || (titleTokens.size >= 3 && titleSim >= 0.78 && combinedSim >= 0.45));
      const hitCrossProject = !sameParent && combinedSim >= 0.78;
      if (hitSameParent || hitCrossProject) {
        const sim = Number(Math.max(combinedSim, titleSim).toFixed(2));
        return {
          duplicate: true,
          code: 'duplicate_completed',
          conflictNodeId: node.id,
          conflictStatus: status,
          similarity: sim,
          reason: `duplicate of completed node ${node.id} ("${String(node.title ?? '').slice(0, 80)}", similarity=${sim}); build on ${node.id} instead of repeating it`,
        };
      }
    }
  }
  return { duplicate: false };
}

/** Compact, uncompressed registry of all active + recent completed nodes for L1 prompts. */
export function buildActiveDedupRegistry(nodes = [], { maxActive = 30, maxCompleted = 25 } = {}) {
  const present = (Array.isArray(nodes) ? nodes : []).filter((n) => n && !n.archivedAt);
  const inFlight = present
    .filter((n) => n.status === 'running' || n.status === 'planned' || n.status === 'proposed')
    .sort((a, b) => Number(b.timestamps?.updatedAt ?? b.timestamps?.createdAt ?? 0) - Number(a.timestamps?.updatedAt ?? a.timestamps?.createdAt ?? 0))
    .slice(0, maxActive)
    .map((n) => ({
      id: n.id,
      status: n.status,
      parentId: n.parentId ?? null,
      title: String(n.title ?? '').slice(0, 120),
      goal: String(n.prompt ?? '').replace(/\s+/g, ' ').slice(0, 180),
      ...(semanticSignatureOf(n) ? { signature: semanticSignatureOf(n) } : {}),
    }));
  const recentCompleted = present
    .filter((n) => n.status === 'completed')
    .sort((a, b) => Number(b.timestamps?.completedAt ?? b.timestamps?.updatedAt ?? 0) - Number(a.timestamps?.completedAt ?? a.timestamps?.updatedAt ?? 0))
    .slice(0, maxCompleted)
    .map((n) => ({
      id: n.id,
      parentId: n.parentId ?? null,
      title: String(n.title ?? '').slice(0, 120),
      success: n.report?.success !== false,
      summary: String(n.report?.summary ?? '').replace(/\s+/g, ' ').slice(0, 180),
    }));
  return { inFlight, recentCompleted };
}
