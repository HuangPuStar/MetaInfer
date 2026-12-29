/**
 * Deterministic queue hygiene for Full Auto (`autonomous`) mode (C3).
 *
 * Prevents historical garbage from stalling unattended runs while strictly
 * preserving every genuine human-approval redline (high-risk, disputes,
 * manualHold, pendingHighReview, and multi-parent merges):
 *   1. When unarchived `deferred` nodes exceed `maxDeferred`, archive the
 *      oldest deferred leaves that have no active (running/planned/proposed)
 *      descendants.
 *   2. When `proposed` nodes are unapprovable ONLY because of config/model
 *      fingerprint drift (stale execution profile, retired model, or shrunken
 *      resource pool), archive them so they cannot trap Full Auto in
 *      `awaitingConfirmation`.
 */
import { executionFingerprint, resolveExecutionProfile, validateExecutionDemand } from '../execution.js';
import { expireDisputeRecord } from '../kernel/disputes.js';
import { normalizePriority } from '../kernel/priority.js';
import { isDeferredNode } from '../kernel/runnable.js';
import { normalizeNeeds } from '../lab/config.js';
import { isModelInAllowlist } from '../models.js';
import { hasActiveLogicHold } from '../reconcile.js';
import { sandboxAdmissionBlock } from '../sandbox-state.js';

function parentsOf(node) {
  if (!node) return [];
  if (Array.isArray(node.parentIds) && node.parentIds.length > 0) return node.parentIds;
  return node.parentId ? [node.parentId] : [];
}

function hasActiveDescendant(targetId, nodes) {
  const childrenByParent = new Map();
  for (const node of nodes) {
    if (!node || node.archivedAt || node.kind === 'gpu_job') continue;
    for (const pid of parentsOf(node)) {
      if (!childrenByParent.has(pid)) childrenByParent.set(pid, []);
      childrenByParent.get(pid).push(node);
    }
  }
  const seen = new Set([targetId]);
  const queue = [targetId];
  while (queue.length > 0) {
    const id = queue.shift();
    for (const child of childrenByParent.get(id) ?? []) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      if (['running', 'planned', 'proposed'].includes(child.status) && !isDeferredNode(child)) {
        return true;
      }
      queue.push(child.id);
    }
  }
  return false;
}

function hasGovernanceGate(project, node, { allowPolicyForbiddenMerge = false, now = Date.now() } = {}) {
  if (node.pendingHighReview || (node.highReview && node.highReview.status !== 'kept')
    || node.requiresHumanApproval || node.proposal?.requiresHumanApproval
    || node.manualHold || node.proposal?.manualHold
    || node.risk === 'high' || node.proposal?.risk === 'high'
    || node.preemption?.appeal?.status === 'open') {
    return true;
  }
  const policyForbiddenMerge = allowPolicyForbiddenMerge && node.kind === 'merge' && project.config?.mergePolicy?.allowed === false;
  if (!policyForbiddenMerge) {
    if (node.kind && node.kind !== 'experiment') return true;
    if (Array.isArray(node.parentIds) && node.parentIds.length > 1) return true;
  }
  if (node.claim || node.admission || node.lease || node.resourcesHeld
    || node.hostBudgetReservation || node.hostBudgetGate
    || hasActiveLogicHold(node) || sandboxAdmissionBlock(node)) {
    return true;
  }
  const relevant = (item, expiryField) => {
    if (item?.status !== 'pending') return false;
    const expiry = Number(item?.[expiryField]);
    if (Number.isFinite(expiry) && expiry > 0 && expiry <= now) return false;
    const target = item.target?.nodeId ?? item.target?.parentId;
    return !target || target === node.id || target === node.parentId;
  };
  return Boolean(
    project.disputes?.some((item) => relevant(item, 'deadlineAt'))
    || project.intents?.some((item) => ['appeal', 'escalate'].includes(item.kind) && relevant(item, 'expiresAt')),
  );
}

/**
 * True ONLY when a `proposed` node carries NO governance/human-approval hold
 * and fails eligibility specifically due to config/profile/model/pool drift
 * (or a merge proposal invalidated by `mergePolicy.allowed === false`).
 */
export function isConfigDriftedProposal(project, node, nodes, now = Date.now()) {
  if (!project?.config || node?.status !== 'proposed' || node.archivedAt) return false;
  if (hasGovernanceGate(project, node, { allowPolicyForbiddenMerge: true, now })) return false;
  if (!node.createdByRunId || node.createdByRunId !== node.proposal?.runId) return false;
  if (node.kind === 'merge' && project.config?.mergePolicy?.allowed === false) return true;
  const parent = nodes.find((row) => row.id === node.parentId);
  if (!parent || parent.archivedAt || parent.status !== 'completed' || !parent.git?.headCommit) return false;
  if (node.git?.baseCommit && node.git.baseCommit !== parent.git.headCommit) return true;
  try {
    const profile = resolveExecutionProfile(project, {
      executionProfile: node.execution?.profile,
      taskType: node.taskType,
      inheritExecution: parent.execution,
    });
    if (!node.execution || executionFingerprint(profile) !== executionFingerprint(node.execution)) return true;
    validateExecutionDemand(project.config, node);
    if (node.model && !isModelInAllowlist(project, node.model)) return true;
    const { error } = normalizeNeeds(node.needs, project);
    if (error) return true;
    const maxMs = (project.config.maxNodeTimeoutMinutes ?? 240) * 60_000;
    if (!Number.isSafeInteger(node.timeboxMs) || node.timeboxMs <= 0 || node.timeboxMs > maxMs) return true;
    return false;
  } catch {
    return true;
  }
}

export async function archiveStaleDeferredOverflow({ kernel, project, nodes, now = Date.now() }) {
  const maxDeferred = project?.config?.maxDeferred ?? 20;
  const totalDeferred = nodes.filter((node) => node && !node.archivedAt && node.kind !== 'gpu_job' && isDeferredNode(node, now)).length;
  const excess = totalDeferred - maxDeferred;
  if (excess <= 0 || !kernel?.executor) return [];

  // Only archive planned nodes explicitly placed in priority class `deferred`
  // (never future-scheduled `deferUntil` nodes), matching canonical `node.archive`.
  const archivableDeferred = nodes
    .filter((node) => node && !node.archivedAt && node.kind !== 'gpu_job'
      && node.status === 'planned' && normalizePriority(node.priority).class === 'deferred')
    .sort((a, b) => (a.timestamps?.createdAt ?? 0) - (b.timestamps?.createdAt ?? 0));

  const toArchive = [];
  for (const node of archivableDeferred) {
    if (toArchive.length >= excess) break;
    if (hasActiveDescendant(node.id, nodes)) continue;
    toArchive.push(node);
  }
  if (toArchive.length === 0) return [];

  const mutations = [
    ...toArchive.map((node) => ({
      op: 'node.archive',
      nodeId: node.id,
      reason: 'autonomous_stale_deferred',
    })),
    {
      op: 'event.record',
      type: 'auto/deferred_archived',
      data: { nodeIds: toArchive.map((n) => n.id), maxDeferred, at: now },
    },
  ];
  const res = await kernel.executor.commit(project.id, {
    actor: { kind: 'system', id: 'autonomous-hygiene' },
    causeId: `auto-archive-deferred:${project.id}:${now}`,
    mutations,
  });
  return res?.ok === true ? toArchive.map((n) => n.id) : [];
}

export async function archiveConfigDriftedProposals({ kernel, project, nodes, now = Date.now() }) {
  if (!kernel?.executor) return [];
  const drifted = nodes.filter((node) => isConfigDriftedProposal(project, node, nodes, now));
  if (drifted.length === 0) return [];
  const mutations = [
    ...drifted.map((node) => ({
      op: 'node.update',
      nodeId: node.id,
      basis: node.rev ?? 0,
      set: { archivedAt: now, archiveReason: 'autonomous_stale_proposal_drift' },
    })),
    {
      op: 'event.record',
      type: 'auto/stale_proposals_archived',
      data: { nodeIds: drifted.map((n) => n.id), at: now },
    },
  ];
  const res = await kernel.executor.commit(project.id, {
    actor: { kind: 'system', id: 'autonomous-hygiene' },
    causeId: `auto-archive-drifted:${project.id}:${now}`,
    mutations,
  });
  return res?.ok === true ? drifted.map((n) => n.id) : [];
}

/**
 * Deterministically settle expired `pending` disputes (via canonical
 * `expireDisputeRecord`) and expired `pending` appeal/escalate intents whose
 * Host-written deadlines already passed. Active disputes/appeals are NEVER touched.
 */
export async function sweepExpiredGovernanceGates({ kernel, project, now = Date.now() }) {
  if (!kernel?.executor || !project) return { expiredDisputes: [], expiredIntents: [] };
  const rawDisputes = Array.isArray(project.disputes) ? project.disputes : [];
  const expiredDisputes = [];
  const nextDisputes = rawDisputes.map((record) => {
    if (record?.status !== 'pending' || !Number.isFinite(Number(record.deadlineAt)) || Number(record.deadlineAt) > now) {
      return record;
    }
    const settled = expireDisputeRecord(record, now);
    if (settled !== record && settled.status !== 'pending') {
      expiredDisputes.push(record.id ?? 'dispute');
      return settled;
    }
    return record;
  });

  const rawIntents = Array.isArray(project.intents) ? project.intents : [];
  const expiredIntents = [];
  const nextIntents = rawIntents.map((intent) => {
    if (intent?.status !== 'pending' || !['appeal', 'escalate'].includes(intent.kind)) return intent;
    const expiresAt = Number(intent.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= 0 || expiresAt > now) return intent;
    expiredIntents.push(intent.id ?? intent.kind);
    return { ...intent, status: 'expired', expiredAt: now };
  });

  if (expiredDisputes.length === 0 && expiredIntents.length === 0) {
    return { expiredDisputes: [], expiredIntents: [] };
  }
  const set = {};
  if (expiredDisputes.length > 0) set.disputes = nextDisputes;
  if (expiredIntents.length > 0) set.intents = nextIntents;
  const res = await kernel.executor.commit(project.id, {
    actor: { kind: 'system', id: 'autonomous-hygiene' },
    causeId: `auto-sweep-governance:${project.id}:${now}`,
    expectedProjectRevision: project.revision,
    mutations: [
      { op: 'project.update', set },
      {
        op: 'event.record',
        type: 'auto/governance_gates_swept',
        data: { expiredDisputes, expiredIntents, at: now },
      },
    ],
  });
  return res?.ok === true ? { expiredDisputes, expiredIntents } : { expiredDisputes: [], expiredIntents: [] };
}
