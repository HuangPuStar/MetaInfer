/** Eligibility for the controller's internal proposed -> planned transition.
 * This does not grant a worker lease or authorize a human-only tool action.
 */
import { isAutonomousRunCurrent } from '../dispatch/project-request.js';
import { executionFingerprint, resolveExecutionProfile, validateExecutionDemand } from '../execution.js';
import { isDeferredNode, isRunnableNode } from '../kernel/runnable.js';
import { normalizeNeeds } from '../lab/config.js';
import { isModelInAllowlist } from '../models.js';
import { hasActiveLogicHold } from '../reconcile.js';
import { sandboxAdmissionBlock } from '../sandbox-state.js';
import { expertProposes, resolveRoster } from './activation.js';
import { supportsOnDemandGpu } from '../resource-needs.js';

const builtInRoles = new Map([['advisor', 'advisor'], ['lab-advisor', 'advisor'], ['lab-lead', 'lead']]);

/** Host records, not a prompt or a caller-supplied expert name, establish who proposed the work. */
export function matchesProposalRun(project, node, run) {
  if (!run || run.id !== node.createdByRunId || run.projectId !== project.id || run.status !== 'completed') return false;
  if (run.role === 'expert') {
    return run.expertId === node.createdBy
      && resolveRoster(project).some((expert) => expert.id === node.createdBy && expertProposes(expert));
  }
  return builtInRoles.has(node.createdBy) && run.role === builtInRoles.get(node.createdBy);
}

function requiresReview(node) {
  return node.pendingHighReview || (node.highReview && node.highReview.status !== 'kept')
    || node.requiresHumanApproval || node.proposal?.requiresHumanApproval
    || node.manualHold || node.proposal?.manualHold || node.risk === 'high' || node.proposal?.risk === 'high'
    || node.preemption?.appeal?.status === 'open';
}

function held(node) {
  return node.archivedAt || node.claim || node.admission || node.lease || node.resourcesHeld
    || node.hostBudgetReservation || node.hostBudgetGate || node.hostBudgetCleanup?.verifiedClean === false
    || node.cleanup?.verifiedClean === false || hasActiveLogicHold(node) || sandboxAdmissionBlock(node);
}

function underDispute(project, node, now = Date.now()) {
  const relevant = (item, expiryField) => {
    if (item?.status !== 'pending') return false;
    const expiry = Number(item?.[expiryField]);
    if (Number.isFinite(expiry) && expiry > 0 && expiry <= now) return false;
    const target = item.target?.nodeId ?? item.target?.parentId;
    return !target || target === node.id || target === node.parentId;
  };
  return project.disputes?.some((item) => relevant(item, 'deadlineAt'))
    || project.intents?.some((item) => ['appeal', 'escalate'].includes(item.kind) && relevant(item, 'expiresAt'));
}

function validDemand(project, node, parent) {
  const config = project.config;
  try {
    const profile = resolveExecutionProfile(project, {
      executionProfile: node.execution?.profile, taskType: node.taskType, inheritExecution: parent.execution,
    });
    // A proposal may have outlived a profile edit or a change in the device pool.
    if (!node.execution || executionFingerprint(profile) !== executionFingerprint(node.execution)) return false;
    validateExecutionDemand(config, node);
    if (node.model && !isModelInAllowlist(project, node.model)) return false;
    const { needs, error } = normalizeNeeds(node.needs, project);
    if (error) return false;
    const onDemand = supportsOnDemandGpu(config, profile, node.kind ?? 'experiment');
    if (onDemand && Number(needs.gpu ?? 0) > 0) return false;
    if (node.requestedGpu && (!onDemand || !Number.isSafeInteger(node.requestedGpu)
      || node.requestedGpu < 0 || node.requestedGpu > (config.resourcePools?.gpu ?? 0))) return false;
    // Match the declaration requirement used for direct advisor materialization.
    if (!onDemand && !node.cpuOnly && Object.values(config.resourcePools ?? {}).some((v) => v > 0)
      && !Object.values(needs).some((amount) => amount > 0)) return false;
    return Number.isSafeInteger(node.timeboxMs) && node.timeboxMs > 0
      && node.timeboxMs <= (config.maxNodeTimeoutMinutes ?? 240) * 60_000;
  } catch {
    // Invalid or retired execution profiles remain in the human review queue.
    return false;
  }
}

/** Cheap, side-effect free preflight. The caller repeats it under the project lock. */
export function canAutoApprove(project, node, nodes) {
  if (!project?.config || !isAutonomousRunCurrent(project, project.autoState?.startedAt)
    || !Array.isArray(nodes) || node?.status !== 'proposed' || node.projectId !== project.id
    || !node.createdByRunId || node.createdByRunId !== node.proposal?.runId
    || requiresReview(node) || held(node) || !isRunnableNode({ ...node, status: 'planned' })) return false;
  const uniqueParentIds = Array.isArray(node.parentIds)
    ? [...new Set(node.parentIds.filter((id) => typeof id === 'string' && id))]
    : [];
  const isSafeMultiParentMerge = node.kind === 'merge'
    && project.config?.mergePolicy?.allowed !== false
    && (node.execution?.driver ?? 'dsh') === 'dsh'
    && !node.execution?.sandboxProfile
    && Array.isArray(node.parentIds)
    && uniqueParentIds.length === node.parentIds.length
    && uniqueParentIds.length >= 2
    && (!node.parentId || uniqueParentIds.includes(node.parentId));
  if (!isSafeMultiParentMerge && ((node.kind && node.kind !== 'experiment') || node.parentIds?.length > 1)) return false;
  if (!builtInRoles.has(node.createdBy)
    && !resolveRoster(project).some((expert) => expert.id === node.createdBy && expertProposes(expert))) return false;
  const parentId = isSafeMultiParentMerge ? (node.parentId ?? uniqueParentIds[0]) : node.parentId;
  const parent = nodes.find((row) => row.id === parentId);
  if (!parent || parent.projectId !== project.id || parent.status !== 'completed'
    || !parent.git?.headCommit || node.git?.baseCommit !== parent.git.headCommit
    || requiresReview(parent) || held(parent) || underDispute(project, node)) return false;
  if (isSafeMultiParentMerge) {
    if (parent.report?.success !== true || !parent.git?.branch || parent.sandbox || parent.execution?.sandboxProfile) return false;
    for (const extraParentId of uniqueParentIds) {
      if (extraParentId === parent.id) continue;
      const extraParent = nodes.find((row) => row.id === extraParentId);
      if (!extraParent || extraParent.projectId !== project.id || extraParent.status !== 'completed'
        || extraParent.report?.success !== true || !extraParent.git?.headCommit || !extraParent.git?.branch
        || extraParent.sandbox || extraParent.execution?.sandboxProfile
        || requiresReview(extraParent) || held(extraParent) || underDispute(project, extraParent)) return false;
    }
  }

  // Proposed nodes already count against maxNodes. Approval adds only to planned WIP.
  const active = nodes.filter((row) => !row.archivedAt && row.kind !== 'gpu_job' && !isDeferredNode(row));
  if (active.length > (project.config.maxNodes ?? 1024)) return false;
  const maxPlanned = project.config.maxPlannedInFlight;
  if (maxPlanned > 0 && active.filter((row) => row.status === 'planned').length >= maxPlanned) return false;
  return validDemand(project, node, parent);
}
