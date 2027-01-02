/** Host-only materialization of a reserved autonomous recovery action. */
import { LabError } from '../git-engine.js';
import { effectiveWallBudgetOf, insufficientWallReasonForNewNode, isAutonomousRunCurrent } from '../dispatch/project-request.js';
import { executionSnapshot, resolveExecutionProfile, validateExecutionDemand } from '../execution.js';
import { parentIdsOf } from '../kernel/mutations.js';
import { isDeferredNode } from '../kernel/runnable.js';
import { hasActiveLogicHold, isLaunchFailureHold } from '../reconcile.js';
import { hostUnresolved } from '../runtime/retry-lifecycle.js';
import { sandboxAdmissionBlock } from '../sandbox-state.js';
import { promptHash } from '../snapshot.js';
import { clampNodeTitle } from '../titles.js';
import { isPlaceholderProposal, nodeTimeboxBounds } from './planning.js';
import { isModelInAllowlist } from '../models.js';
import { resolveNodeGpuDemand } from '../resource-needs.js';
import { findSemanticDuplicate } from './dedup.js';

const commitId = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value);
const eligible = (node, { allowLaunchFailureHold = false } = {}) => node.kind !== 'gpu_job'
  && !node.archivedAt && !node.pendingHighReview
  && node.priority?.class !== 'deferred' && !(node.deferUntil > Date.now())
  && !hostUnresolved(node)
  && (!hasActiveLogicHold(node) || (allowLaunchFailureHold && isLaunchFailureHold(node)))
  && !sandboxAdmissionBlock(node)
  && node.termination?.verifiedClean !== false
  && (!node.sandbox || (node.sandbox.verifiedClean === true && ['released', 'noCapacity'].includes(node.sandbox.state)));

// A failed attempt can supply context, never a working tree or result commit.
// Breadth-first traversal also covers a failed merge with multiple parents.
// When recovering a failed multi-parent merge, prefer `preferredIds` (e.g.
// verified `bestNodeId`) and `report.success === true` parents before falling
// back to raw parentIds[0] order.
function closestResult(source, byId, { preferredIds = [] } = {}) {
  const preferredSet = new Set(preferredIds.filter((id) => typeof id === 'string' && id));
  const seen = new Set([source.id]);
  const queue = [source];
  const orderedParents = (node) => {
    const ids = parentIdsOf(node);
    if (ids.length <= 1) return ids;
    return [...ids].sort((a, b) => {
      const pa = preferredSet.has(a) ? 2 : (byId.get(a)?.report?.success === true ? 1 : 0);
      const pb = preferredSet.has(b) ? 2 : (byId.get(b)?.report?.success === true ? 1 : 0);
      return pb - pa;
    });
  };
  for (const node of queue) {
    if (node.status === 'completed' && node.report?.success !== false
        && commitId(node.git?.headCommit) && eligible(node)) return node;
    for (const id of orderedParents(node)) {
      const parent = byId.get(id);
      if (parent && !seen.has(id)) {
        seen.add(id);
        queue.push(parent);
      }
    }
  }
  return null;
}

function recoverySpec(project, source, input, normalizeNeeds) {
  const title = clampNodeTitle(input.title);
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  if (!title || prompt.length < 10 || prompt.length > 8000) {
    throw new LabError('bad_request', 'Recovery requires a title and a prompt of 10..8000 characters.', 400);
  }
  if (isPlaceholderProposal(title, prompt, input.reason)) {
    throw new LabError('bad_request', 'Recovery proposal cannot be a placeholder or dummy stub.', 400);
  }
  // Preserve the original driver and isolation snapshot, even if the project
  // default or named profile has changed since the failed attempt.
  const execution = executionSnapshot(source.execution ?? resolveExecutionProfile(project));
  const raw = { ...source.needs };
  const gpu = Math.max(raw.gpu ?? 0, source.requestedGpu ?? 0);
  if (gpu > 0) raw.gpu = gpu;
  const override = input.needs;
  const poolMaxGpu = Number(project.config?.resourcePools?.gpu ?? 0) || 0;
  if (override != null) {
    const ask = override.gpu;
    const canChangeGpu = !source.cpuOnly && !project.config.devicePolicy && !execution.sandboxProfile
      && (source.needs?.machines ?? 1) === 1;
    const canEscalateFailed = source.status === 'failed' && gpu > 0 && canChangeGpu && ask > gpu && ask <= poolMaxGpu;
    const canReduce = ask >= 0 && ask <= gpu && (ask === gpu || canChangeGpu);
    if (!Number.isSafeInteger(ask) || Object.keys(override).some(key => key !== 'gpu') || (!canReduce && !canEscalateFailed)) {
      throw new LabError('invalid_needs', 'Recovery may only adjust unpinned, non-sandbox GPU demand within project limits.', 400);
    }
    raw.gpu = ask;
  }
  if (raw.gpu === 0 && !Object.hasOwn(project.config.resourcePools ?? {}, 'gpu')) delete raw.gpu;
  const checked = normalizeNeeds(raw, project);
  if (checked.error) throw new LabError(checked.code, checked.error, 400);
  const cpuOnly = source.cpuOnly === true || override?.gpu === 0
    || (!checked.needs.gpu && project.config.gpuMode !== 'on_demand');
  const demand = resolveNodeGpuDemand(project, {
    needs: checked.needs,
    cpuOnly,
    execution,
    kind: 'experiment',
  });
  const bounds = nodeTimeboxBounds(project);
  const sourceMinutes = Math.min(bounds.max, Math.max(bounds.min, Math.ceil((source.timeboxMs ?? 0) / 60000) || bounds.default));
  let timeboxMinutes = sourceMinutes;
  if (input.timeboxMinutes != null) {
    const requested = input.timeboxMinutes;
    const maxStep = Math.min(bounds.max, Math.max(sourceMinutes, Math.ceil(sourceMinutes * 2)));
    if (!Number.isSafeInteger(requested) || requested < bounds.min || requested > maxStep) {
      throw new LabError('bad_request', `Recovery timeboxMinutes must be an integer between ${bounds.min} and ${maxStep}.`, 400);
    }
    timeboxMinutes = requested;
  }
  validateExecutionDemand(project.config, {
    kind: 'experiment',
    cpuOnly: demand.cpuOnly,
    execution,
    needs: demand.needs,
    requestedGpu: demand.requestedGpu,
    timeboxMs: timeboxMinutes * 60000,
  });
  const model = source.model && isModelInAllowlist(project, source.model) ? source.model : null;
  return {
    title,
    prompt,
    needs: demand.needs,
    ...(demand.requestedGpu > 0 ? { requestedGpu: demand.requestedGpu } : {}),
    cpuOnly: demand.cpuOnly,
    timeboxMinutes,
    execution: { ...execution, taskType: source.taskType ?? '' },
    successCriteria: source.successCriteria ?? '',
    model,
  };
}

export function recoveryNodeCreator({ store, kernel, git, requireProject, normalizeNeeds, createChild }) {
  return async function createRecoveryNode(projectId, input) {
    const { generation, attempt, sourceId, kind, isCurrent } = input ?? {};
    if (!Number.isSafeInteger(attempt) || attempt < 1 || !Number.isSafeInteger(generation)
        || !['diagnose', 'repair', 'alternative', 'verify'].includes(kind) || typeof isCurrent !== 'function') {
      throw new LabError('bad_request', 'Invalid recovery action.', 400);
    }
    if (!kernel?.executor) throw new LabError('unavailable', 'Recovery requires the project kernel.', 503);
    return store.withProjectLock(projectId, async () => {
      await kernel.executor.ensureRecoveredLocked(projectId);
      const project = requireProject(projectId);
      const entryNow = Date.now();
      const checkWallBudget = (currentProject) => {
        const now = Date.now();
        let lockedWallBudget = effectiveWallBudgetOf(currentProject, currentProject.autoState, now, { requireStarted: false });
        if (!lockedWallBudget && input?.wallBudget?.configured === true) {
          const driftMs = Math.max(0, now - entryNow);
          const rawRem = Number(input.wallBudget.remainingWallMs);
          const rawTotalRem = Number(input.wallBudget.totalRemainingWallMs);
          lockedWallBudget = {
            ...input.wallBudget,
            ...(Number.isFinite(rawRem) ? { remainingWallMs: Math.max(0, rawRem - driftMs) } : {}),
            ...(Number.isFinite(rawTotalRem) ? { totalRemainingWallMs: Math.max(0, rawTotalRem - driftMs) } : {}),
          };
        }
        const lockedWallBlock = insufficientWallReasonForNewNode(lockedWallBudget);
        if (lockedWallBlock) {
          throw new LabError(
            'wall_budget_imminent',
            `Insufficient wall-clock budget (< 2m remaining; ${lockedWallBlock}) to create a new recovery node.`,
            409,
          );
        }
      };
      const checkCurrent = () => {
        const current = requireProject(projectId);
        if (!isAutonomousRunCurrent(current, generation) || isCurrent() !== true || current.revision !== project.revision) {
          throw new LabError('auto_stopped', 'Autonomous recovery is no longer current.', 409);
        }
        checkWallBudget(current);
      };
      checkCurrent();
      const nodes = store.listNodes(projectId, { includeArchived: true });
      const prior = nodes.find(node => node.recovery?.generation === generation && node.recovery.attempt === attempt);
      if (prior) return { node: prior, created: false };
      const policy = project.autoState.autonomy;
      if (policy?.recoveries !== attempt || attempt > (policy.maxRecoveries ?? 6)) {
        throw new LabError('recovery_exhausted', 'Recovery slot was not reserved or has expired.', 409);
      }
      const hot = nodes.filter(node => !node.archivedAt && node.kind !== 'gpu_job');
      const deferred = hot.filter(node => isDeferredNode(node)).length;
      if (deferred > (project.config.maxDeferred ?? 20) || hot.length - deferred >= (project.config.maxNodes ?? 1024)) {
        throw new LabError('max_nodes', 'No capacity for another recovery node.', 409);
      }
      const byId = new Map(nodes.map(node => [node.id, node]));
      const source = byId.get(sourceId);
      if (input.sourceRevision !== undefined && source?.rev !== input.sourceRevision) {
        throw new LabError('stale_basis', 'Source changed after recovery review.', 409);
      }
      const allowLaunchFailureSource = isLaunchFailureHold(source);
      if (!source
        || (!['completed', 'failed'].includes(source.status) && !allowLaunchFailureSource)
        || !eligible(source, { allowLaunchFailureHold: allowLaunchFailureSource })) {
        throw new LabError('recovery_blocked', 'Recovery requires a settled source with no outstanding holds.', 409);
      }
      const spec = recoverySpec(project, source, input, normalizeNeeds);
      const preferredIds = policy?.bestNodeId ? [policy.bestNodeId] : [];
      const parent = closestResult(source, byId, { preferredIds });
      if (kind === 'verify' && parent !== source) {
        throw new LabError('recovery_blocked', 'Verification requires the successful source commit.', 409);
      }
      let baseCommit = parent?.git.headCommit ?? project.repo?.baseCommit;
      if (!commitId(baseCommit)) {
        const base = source.git?.baseCommit;
        if (!commitId(base) || typeof git?.resolveBranch !== 'function'
            || await git.resolveBranch(project.repo.path, base) !== base) {
          throw new LabError('recovery_blocked', 'No trusted commit for recovery.', 409);
        }
        baseCommit = base;
        checkCurrent();
      }
      const hash = promptHash(spec.prompt);
      const duplicate = hot.find(node => node.recovery?.generation === generation
        && node.recovery.sourceId === sourceId && node.recovery.kind === kind && promptHash(node.prompt) === hash);
      if (duplicate) return { node: duplicate, created: false };
      if (kind === 'alternative' || kind === 'diagnose') {
        const semDup = findSemanticDuplicate(
          { title: spec.title, prompt: spec.prompt },
          hot,
          { parentId: parent?.id ?? null, replacementTarget: source.status === 'failed' ? source.id : null },
        );
        if (semDup.duplicate) {
          throw new LabError(
            'duplicate_recovery',
            `Recovery ${kind} duplicates ${semDup.conflictStatus} node ${semDup.conflictNodeId}: ${semDup.reason}`,
            409,
          );
        }
      }

      const recovery = { sourceId, generation, kind, attempt, baseCommit, reason: String(input.reason ?? '').slice(0, 500) };
      const node = await createChild(project, parent, spec, {
        createdBy: 'lab-recovery', runId: input.runId ?? null, recovery, checkCurrent,
      });
      return { node, created: true };
    });
  };
}
