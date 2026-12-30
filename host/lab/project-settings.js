import { LabError } from '../git-engine.js';
import { cleanModelRef, validateModelSelection } from '../models.js';
import { compilePlacementPolicy, describePlacementSpec, sanitizePlacementSpec } from '../placement.js';
import { validateExecutionDemand, executionSnapshot, resolveExecutionProfile } from '../execution.js';
import { requestForProject } from '../dispatch/project-request.js';
import { holdsResources, sandboxAdmissionBlock, sandboxProfileOf } from '../sandbox-state.js';
import { clampNodeTitle } from '../titles.js';
import { actorFromToolExecution, authorizeAction } from '../kernel/policy.js';
import { normalizePriority } from '../kernel/priority.js';
import { basisFor, createIntent, intentId, intentMutation } from '../kernel/intent.js';
import { promptHash } from '../snapshot.js';
import { planGpuModeTransition, resolveNodeGpuDemand, resolveNodeTimeboxMinutes, supportsOnDemandGpu } from '../resource-needs.js';
import { text, integer, normalizeNeeds, normalizeConfig, KNOWN_CONFIG_KEYS, resolvePriorityTarget, checkDeferredQuota } from './config.js';

const PRIORITY_CLASSES = ['p0', 'p1', 'p2', 'p3', 'deferred'];

export function createProjectSettings({
  requireProject, commitMutations, commitProjectFields, requireNode, setNodePriority,
  authorizeIrreversibleTool = null, ctx, store, kernel = null, runtime, cluster, clusterAdmin, deferredReservations = null,
  }) {

  async function releaseQueuedReservation(projectId, nodeId) {
    if (typeof runtime?.cancelQueued === 'function') {
      await runtime.cancelQueued(projectId, nodeId);
    } else if (typeof runtime?.releaseQueued === 'function') {
      await runtime.releaseQueued(projectId, nodeId);
    }
  }

  async function updateProject(projectId, input) {
    return store.withProjectLock(projectId, async () => {
      await kernel?.executor?.ensureRecoveredLocked?.(projectId);
      const project = structuredClone(requireProject(projectId));
      const warnings = [];
      let changed = false;
      if (input?.name !== undefined) {
        project.name = text(input.name, 'name', { required: true, max: 120 });
        changed = true;
      }
      if (input?.brief !== undefined) {
        project.brief = text(input.brief, 'brief', { required: true, max: 8000 });
        changed = true;
      }
      if (input?.config !== undefined) {
        const nextConfig = normalizeConfig(input.config, project.config);
        // Unknown config keys are dropped by normalizeConfig; surface them so a
        // caller can see its write was ignored instead of wondering why the
        // setting never takes effect (j20r1n18's retest-channel request).
        const unknownConfigKeys = Object.keys(input.config ?? {})
          .filter((key) => !KNOWN_CONFIG_KEYS.has(key) && !(key in (project.config ?? {})));
        if (unknownConfigKeys.length > 0) {
          warnings.push(`unknown config keys dropped: ${unknownConfigKeys.join(', ')}`);
        }
        if (input.config?.execution !== undefined) {
          for (const node of store.listNodes(projectId)) {
            if (!(holdsResources(node) || node.claim || node.admission || sandboxAdmissionBlock(node))) continue;
            const name = node.execution?.profile ?? 'dsh';
            const previous = sandboxProfileOf(node);
            const next = nextConfig.execution?.profiles?.[name];
            if (previous !== (next?.sandboxProfile ?? null) || (node.execution?.driver ?? 'dsh') !== (next?.driver ?? 'dsh')) {
              throw new LabError('execution_in_use', 'execution target is in use by an active, claimed, reserved or unresolved node', 409);
            }
          }
        }
        let gpuModeMigrations = [];
        if (input.config?.devicePolicy !== undefined && JSON.stringify(nextConfig.devicePolicy) !== JSON.stringify(project.config.devicePolicy)) {
          for (const node of store.listNodes(projectId, {includeArchived:true})) {
            if (holdsResources(node) || node.hostBudgetReservation || node.claim || node.lease || node.admission || node.resourceWait || sandboxAdmissionBlock(node)) {
              throw new LabError('execution_in_use','Stop and reconcile all active or queued work before changing physical device policy.',409);
            }
            if (['planned','proposed'].includes(node.status) && !node.archivedAt && node.kind !== 'gpu_job') validateExecutionDemand(nextConfig,node);
          }
        }
        if ((nextConfig.gpuMode ?? 'node_lifetime') !== (project.config?.gpuMode ?? 'node_lifetime')) {
          const transition = planGpuModeTransition(project, nextConfig, store.listNodes(projectId, { includeArchived: true }));
          gpuModeMigrations = transition.mutations;
        }
        project.config = nextConfig;
        project._gpuModeMigrations = gpuModeMigrations;
        changed = true;
      }
      if (!changed) return { project, revision: project.revision };
      const extraMutations = Array.isArray(project._gpuModeMigrations) ? project._gpuModeMigrations : [];
      delete project._gpuModeMigrations;
      let result;
      if (extraMutations.length > 0 && typeof commitMutations === 'function') {
        result = await commitMutations(projectId, [
          {
            op: 'project.update',
            set: { name: project.name, brief: project.brief, config: project.config },
            eventType: 'project/edited',
            eventData: { revision: (project.revision ?? 0) + 1 },
          },
          ...extraMutations,
        ], { causeId: `project-edit:${projectId}` });
      } else {
        result = await commitProjectFields(projectId, {
          name: project.name,
          brief: project.brief,
          config: project.config,
        }, { eventType: 'project/edited', eventData: { revision: (project.revision ?? 0) + 1 } });
      }
      return { project: requireProject(projectId), revision: result.revision, ...(warnings.length > 0 ? { warnings } : {}) };
    });
  }

  async function updateNode(projectId, nodeId, input, actor = null, exec = null) {
    // 1. Pure static input validation BEFORE any reads, recovery, or runtime side effects.
    let parsedPriority = null;
    if (input?.priority !== undefined) {
      if (typeof input.priority !== 'object' || input.priority === null || Array.isArray(input.priority)) {
        throw new LabError('bad_request', 'priority must be {class, score?}', 400);
      }
      const pClass = input.priority.class;
      if (pClass !== undefined && !PRIORITY_CLASSES.includes(pClass)) {
        throw new LabError('bad_request', `priority.class must be one of ${PRIORITY_CLASSES.join(', ')}`, 400);
      }
      const pScore = Number.isFinite(input.priority.score) ? input.priority.score : undefined;
      parsedPriority = {
        ...(pClass !== undefined ? { class: pClass } : {}),
        ...(pScore !== undefined ? { score: pScore } : {}),
        reason: typeof input.reason === 'string' && input.reason.trim() ? input.reason.trim().slice(0, 500) : 'manual priority change',
      };
    }
    if (input?.title !== undefined) {
      clampNodeTitle(text(input.title, 'title', { required: true }));
    }
    if (input?.prompt !== undefined) {
      const prePrompt = text(input.prompt, 'prompt', { required: true, max: 8000 });
      if (prePrompt.length < 10) throw new LabError('bad_request', 'prompt must be at least 10 characters', 400);
    }
    if (input?.successCriteria !== undefined) {
      text(input.successCriteria, 'successCriteria', { max: 2000 });
    }
    let modelCandidate = null;
    if (input?.model !== undefined) {
      modelCandidate = cleanModelRef(input.model);
      if (!modelCandidate) throw new LabError('bad_request', 'model must be {profileId} or {provider, model, reasoningEffort?}', 400);
    }

    if (input?.cpuOnly !== undefined && typeof input.cpuOnly !== 'boolean') {
      throw new LabError('bad_request', 'cpuOnly must be a boolean', 400);
    }

    const FIELD_EDITS = ['title', 'prompt', 'successCriteria', 'timeboxMinutes', 'needs', 'cpuOnly', 'model', 'executionProfile', 'taskType'];
    const editedFields = FIELD_EDITS.filter((key) => input?.[key] !== undefined);

    // 2. Recover, validate against recovered state, and (when requeuing + deferring)
    // atomically reserve a short-lived deferred slot INSIDE the initial project lock
    // BEFORE releasing the lock for async model validation / runtime.requeueWithNeeds.
    let deferredReservationToken = null;
    const {
      preProject,
      checkedRunningNeeds,
      willShrinkRunningNeeds,
      willRequeueRunningNeeds,
    } = await store.withProjectLock(projectId, async () => {
      await kernel?.executor?.ensureRecoveredLocked?.(projectId);
      const preProject = structuredClone(requireProject(projectId));
      const preNode = structuredClone(requireNode(projectId, nodeId));
      if (preNode.kind === 'gpu_job') {
        throw new LabError('node_not_editable', 'GPU job child nodes are managed by the Host and cannot be edited.', 409);
      }
      const preNodes = store.listNodes(projectId);

      let preTimeboxMs = null;
      if (input?.timeboxMinutes !== undefined) {
        const minutes = resolveNodeTimeboxMinutes(preProject.config, input.timeboxMinutes, 'timeboxMinutes');
        preTimeboxMs = minutes * 60_000;
      }
      const preExec = (input?.executionProfile !== undefined || input?.taskType !== undefined)
        ? resolveExecutionProfile(preProject, { ...input, inheritExecution: preNode.execution })
        : preNode.execution;
      const effectiveCpuOnly = input?.cpuOnly !== undefined ? input.cpuOnly : preNode.cpuOnly;
      let checkedDemand = null;
      let checkedRunningNeeds = null;
      let willShrinkRunningNeeds = false;
      let willRequeueRunningNeeds = false;
      if (input?.needs !== undefined || input?.cpuOnly !== undefined || input?.executionProfile !== undefined || input?.taskType !== undefined) {
        let baseNeeds = preNode.needs ?? {};
        let baseRequestedGpu = preNode.requestedGpu ?? 0;
        if (input?.needs !== undefined) {
          const checked = normalizeNeeds(input.needs, preProject);
          if (checked.error) throw new LabError(checked.code ?? 'bad_request', checked.error, 400);
          baseNeeds = checked.needs;
          baseRequestedGpu = 0; // explicit needs edit replaces prior requestedGpu (clearing GPU clears requestedGpu)
        }
        checkedDemand = resolveNodeGpuDemand(preProject, {
          needs: baseNeeds,
          requestedGpu: baseRequestedGpu,
          cpuOnly: effectiveCpuOnly,
          execution: preExec,
          kind: preNode.kind ?? 'experiment',
        });
        if (input?.needs !== undefined && preNode.status === 'running') {
          const nonRunningWithNeeds = ['title', 'prompt', 'successCriteria', 'cpuOnly', 'model', 'executionProfile', 'taskType']
            .filter((key) => input?.[key] !== undefined);
          const runningOnDemand = supportsOnDemandGpu(preProject.config, preNode.execution, preNode.kind ?? 'experiment');
          const requestedGpuChanged = Number(checkedDemand.requestedGpu ?? 0) !== Number(preNode.requestedGpu ?? 0);
          checkedRunningNeeds = { needs: checkedDemand.needs, requestedGpu: checkedDemand.requestedGpu, cpuOnly: checkedDemand.cpuOnly };
          validateExecutionDemand(preProject.config, {
            ...preNode,
            needs: checkedDemand.needs,
            requestedGpu: checkedDemand.requestedGpu,
            cpuOnly: checkedDemand.cpuOnly,
            ...(preTimeboxMs !== null ? { timeboxMs: preTimeboxMs } : {}),
            ...(preExec ? { execution: executionSnapshot(preExec) } : {}),
          });
          const sandboxed = Boolean(preNode.sandbox || preNode.execution?.sandboxProfile);
          const increases = Object.keys(checkedDemand.needs)
            .some((key) => Number(checkedDemand.needs[key] ?? 0) > Number(preNode.needs?.[key] ?? 0));
          if (runningOnDemand && requestedGpuChanged) {
            throw new LabError(
              'node_not_editable',
              'Cannot change on-demand GPU demand while the node is running; stop the node or edit a planned node instead.',
              409,
            );
          }
          if (!increases && !sandboxed && typeof runtime?.shrinkNeeds === 'function') {
            if (nonRunningWithNeeds.length > 0) {
              throw new LabError(
                'node_not_editable',
                'only planned or proposed nodes can be edited (running nodes may shrink needs or extend timeboxMinutes)',
                409,
              );
            }
            willShrinkRunningNeeds = true;
          } else {
            willRequeueRunningNeeds = true;
          }
        }
      }
      if (input?.executionProfile !== undefined || input?.taskType !== undefined || checkedDemand !== null) {
        validateExecutionDemand(preProject.config, {
          ...preNode,
          ...(checkedDemand ? { needs: checkedDemand.needs, requestedGpu: checkedDemand.requestedGpu, cpuOnly: checkedDemand.cpuOnly } : {}),
          ...(preTimeboxMs !== null ? { timeboxMs: preTimeboxMs } : {}),
          ...(preExec ? { execution: executionSnapshot(preExec), taskType: preExec.taskType ?? preNode.taskType } : {}),
        });
      }

      if (preNode.status === 'running') {
        if (willShrinkRunningNeeds) {
          if (parsedPriority !== null) {
            throw new LabError('priority_frozen', `node ${nodeId} is running; priority can only change while planned or proposed`, 409);
          }
          const nonRunningEditable = ['title', 'prompt', 'successCriteria', 'cpuOnly', 'model', 'executionProfile', 'taskType']
            .filter((key) => input?.[key] !== undefined);
          if (nonRunningEditable.length > 0) {
            throw new LabError('node_not_editable', 'only planned or proposed nodes can be edited (running nodes may shrink needs or extend timeboxMinutes)', 409);
          }
          if (preTimeboxMs !== null) {
            if (preTimeboxMs <= preNode.timeboxMs) throw new LabError('bad_request', 'A running timebox may only be extended.', 400);
            if (preNode.execution?.sandboxProfile || preNode.admission || preNode.lease?.broker !== 'local-pool' || !runtime?.canExtendTimebox?.(projectId, preNode)) {
              throw new LabError('fixed_lease', 'Only a live Local attempt can extend its timebox. A fixed lease needs fresh admission.', 409);
            }
          }
        } else if (willRequeueRunningNeeds) {
          if (parsedPriority !== null) {
            const { before, after } = resolvePriorityTarget(preNode.priority, parsedPriority);
            const quota = checkDeferredQuota(preProject, preNodes, before, after, deferredReservations?.count(projectId) ?? 0);
            if (!quota.ok) throw new LabError(quota.code, quota.message, 409);
            if (after.class === 'deferred' && before.class !== 'deferred' && deferredReservations) {
              deferredReservationToken = Symbol(`defer:${projectId}:${nodeId}`);
              deferredReservations.add(projectId, deferredReservationToken);
            }
          }
        } else {
          if (parsedPriority !== null) {
            throw new LabError('priority_frozen', `node ${nodeId} is running; priority can only change while planned or proposed`, 409);
          }
          const extendingOnly = editedFields.length === 1 && editedFields[0] === 'timeboxMinutes';
          if (editedFields.length > 0 && !extendingOnly) {
            throw new LabError('node_not_editable', 'only planned or proposed nodes can be edited (running nodes may extend timeboxMinutes)', 409);
          }
          if (extendingOnly) {
            if (preTimeboxMs <= preNode.timeboxMs) throw new LabError('bad_request', 'A running timebox may only be extended.', 400);
            if (preNode.execution?.sandboxProfile || preNode.admission || preNode.lease?.broker !== 'local-pool' || !runtime?.canExtendTimebox?.(projectId, preNode)) {
              throw new LabError('fixed_lease', 'Only a live Local attempt can extend its timebox. A fixed lease needs fresh admission.', 409);
            }
          }
        }
      } else if (preNode.status !== 'planned' && preNode.status !== 'proposed') {
        if (parsedPriority !== null) {
          throw new LabError('priority_frozen', `node ${nodeId} is ${preNode.status}; priority can only change while planned or proposed`, 409);
        }
        if (editedFields.length > 0) {
          throw new LabError('node_not_editable', 'only planned or proposed nodes can be edited (running nodes may extend timeboxMinutes)', 409);
        }
      }
      return { preProject, checkedRunningNeeds, willShrinkRunningNeeds, willRequeueRunningNeeds };
    });

    try {
    let validatedModel;
    if (modelCandidate) {
      validatedModel = await validateModelSelection(ctx, preProject, modelCandidate);
    }

    // 3. Running-node needs adjustment (shrink or requeue) only after all static validation passed.
    let shrinkingRunningNeeds = false;
    let requeuedRunningNeeds = false;
    if (willShrinkRunningNeeds) {
      const shrunk = await runtime.shrinkNeeds(projectId, nodeId, checkedRunningNeeds.needs, 'needs_shrunk');
      if (shrunk?.ok !== true) {
        throw new LabError(shrunk?.code ?? 'needs_shrink_failed', shrunk?.message ?? 'needs could not be shrunk', 409);
      }
      shrinkingRunningNeeds = true;
    } else if (willRequeueRunningNeeds) {
      const resolvedActor = exec ? actorFromToolExecution(exec) : actor;
      if (resolvedActor && authorizeAction(resolvedActor, 'cancel_node').ok !== true) {
        throw new LabError(
          'forbidden_action',
          `requeuing a running node terminates the live worker and is forbidden for ${resolvedActor.preset ? `preset ${resolvedActor.preset}` : (resolvedActor.kind ?? 'this actor')}`,
          403,
        );
      }
      if (typeof authorizeIrreversibleTool === 'function' && resolvedActor?.kind !== 'system') {
        await authorizeIrreversibleTool(
          projectId,
          'cancel_node',
          { nodeId, ...input, ...(resolvedActor?.preset === 'lab-watchdog' ? { humanConfirmed: true } : {}) },
          exec ?? actor ?? null,
        );
      }
      if (typeof runtime?.requeueWithNeeds !== 'function') {
        throw new LabError('unavailable', 'runtime cannot requeue this node', 503);
      }
      const requeued = await runtime.requeueWithNeeds(projectId, nodeId, checkedRunningNeeds.needs, 'needs_changed');
      if (requeued?.ok !== true) {
        throw new LabError(requeued?.code ?? 'requeue_failed', requeued?.message ?? 'needs change could not be applied', 409);
      }
      requeuedRunningNeeds = true;
    }

    // 4. Atomic single-commit under project lock (recovery -> full validation -> single commitLocked).
    let postExtend = null;
    let shouldReleaseQueued = false;
    const outcome = await store.withProjectLock(projectId, async () => {
      await kernel?.executor?.ensureRecoveredLocked?.(projectId);
      const project = requireProject(projectId);
      const originalNode = requireNode(projectId, nodeId);
      const node = structuredClone(originalNode);
      const remainingFields = (shrinkingRunningNeeds || requeuedRunningNeeds)
        ? editedFields.filter((key) => key !== 'needs')
        : editedFields;
      const hasFieldEdits = remainingFields.length > 0;
      const hasPriorityEdit = parsedPriority !== null;
      if ((shrinkingRunningNeeds || requeuedRunningNeeds) && !hasFieldEdits && !hasPriorityEdit) {
        return { node: store.getNode(projectId, nodeId), revision: store.getProject(projectId)?.revision ?? project.revision, priority: node.priority ?? null };
      }

      // A running node may only shrink needs (handled above) or extend its timebox.
      const extendingRunningTimebox = node.status === 'running'
        && remainingFields.length === 1 && remainingFields[0] === 'timeboxMinutes' && !hasPriorityEdit;
      if (hasFieldEdits && node.status !== 'planned' && node.status !== 'proposed' && !extendingRunningTimebox) {
        throw new LabError('node_not_editable', 'only planned or proposed nodes can be edited (running nodes may extend timeboxMinutes)', 409);
      }
      if (hasFieldEdits && !extendingRunningTimebox && !shrinkingRunningNeeds && (node.claim || node.admission || node.hostBudgetReservation || sandboxAdmissionBlock(node))) {
        throw new LabError('execution_in_use', 'execution fields are in use by a claimed, reserved or unresolved sandbox node', 409);
      }
      if (hasPriorityEdit && node.status !== 'planned' && node.status !== 'proposed') {
        throw new LabError('priority_frozen', `node ${nodeId} is ${node.status}; priority can only change while planned or proposed`, 409);
      }

      let changed = false;
      if (input?.title !== undefined) {
        node.title = clampNodeTitle(text(input.title, 'title', { required: true }));
        changed = true;
      }
      if (input?.prompt !== undefined) {
        const prompt = text(input.prompt, 'prompt', { required: true, max: 8000 });
        if (prompt.length < 10) throw new LabError('bad_request', 'prompt must be at least 10 characters', 400);
        node.prompt = prompt;
        node.promptHash = promptHash(prompt);
        changed = true;
      }
      if (input?.successCriteria !== undefined) {
        node.successCriteria = text(input.successCriteria, 'successCriteria', { max: 2000 }) ?? '';
        changed = true;
      }
      if (input?.timeboxMinutes !== undefined) {
        const minutes = resolveNodeTimeboxMinutes(project.config, input.timeboxMinutes, 'timeboxMinutes');
        node.timeboxMs = minutes * 60_000;
        if (node.status === 'running') {
          const startedAt = Number(node.timestamps?.startedAt);
          const base = Number.isFinite(startedAt) && startedAt > 0 ? startedAt : Date.now();
          node.deadlineAt = Math.max(base + node.timeboxMs, Date.now() + 60_000);
        }
        changed = true;
      }
      if (input?.executionProfile !== undefined || input?.taskType !== undefined) {
        const execution = resolveExecutionProfile(project, { ...input, inheritExecution: node.execution });
        node.execution = executionSnapshot(execution);
        node.taskType = execution.taskType;
        changed = true;
      }
      if ((input?.needs !== undefined || input?.cpuOnly !== undefined || input?.executionProfile !== undefined || input?.taskType !== undefined)
        && !shrinkingRunningNeeds && !requeuedRunningNeeds) {
        let baseNeeds = node.needs ?? {};
        let baseRequestedGpu = node.requestedGpu ?? 0;
        if (input?.needs !== undefined) {
          const checked = normalizeNeeds(input.needs, project);
          if (checked.error) throw new LabError(checked.code ?? 'bad_request', checked.error, 400);
          baseNeeds = checked.needs;
          baseRequestedGpu = 0;
        }
        const demand = resolveNodeGpuDemand(project, {
          needs: baseNeeds,
          requestedGpu: baseRequestedGpu,
          cpuOnly: input?.cpuOnly !== undefined ? input.cpuOnly : node.cpuOnly,
          execution: node.execution,
          kind: node.kind ?? 'experiment',
        });
        node.needs = demand.needs;
        if (demand.requestedGpu > 0) node.requestedGpu = demand.requestedGpu;
        else delete node.requestedGpu;
        if (demand.cpuOnly) node.cpuOnly = true;
        else delete node.cpuOnly;
        changed = true;
      }
      if (validatedModel) {
        node.model = {
          ...cleanModelRef(validatedModel),
          source: 'user',
          ...(typeof input.reason === 'string' && input.reason.trim() ? { reason: input.reason.trim().slice(0, 500) } : {}),
        };
        changed = true;
      }
      if (changed) {
        validateExecutionDemand(project.config, node);
        if (extendingRunningTimebox) {
          if (node.timeboxMs <= originalNode.timeboxMs) throw new LabError('bad_request', 'A running timebox may only be extended.', 400);
          if (node.execution?.sandboxProfile || node.admission || node.lease?.broker !== 'local-pool' || !runtime?.canExtendTimebox?.(projectId, originalNode)) {
            throw new LabError('fixed_lease', 'Only a live Local attempt can extend its timebox. A fixed lease needs fresh admission.', 409);
          }
        }
      }

      const mutations = [];
      if (changed) {
        node.timestamps = { ...(node.timestamps ?? {}), lastActivityAt: Date.now() };
        mutations.push({
          op: 'node.put',
          node,
          eventType: 'node/edited',
          eventData: { revision: (project.revision ?? 0) + 1 },
        });
      }

      const commitActor = actor ?? { kind: 'human', id: 'operator' };
      let causeId = `service:${projectId}`;
      if (hasPriorityEdit) {
        const { before: beforePriority, after: targetPriority } = resolvePriorityTarget(originalNode.priority, parsedPriority);
        const quota = checkDeferredQuota(project, store.listNodes(projectId), beforePriority, targetPriority, deferredReservations?.count(projectId, deferredReservationToken) ?? 0);
        if (!quota.ok) {
          throw new LabError(quota.code, quota.message, 409);
        }
        const judgement = createIntent({
          id: intentId('priority', (project.revision ?? 0) + 1, commitActor.id),
          kind: 'priority',
          actor: commitActor,
          claim: { action: 'set_priority', from: beforePriority, to: targetPriority, reason: parsedPriority.reason },
          basis: basisFor(project.revision, store.listNodes(projectId).length),
          target: { nodeId },
          rationale: parsedPriority.reason,
        });
        mutations.push({ op: 'node.setPriority', nodeId, priority: parsedPriority }, intentMutation(judgement));
        if (!changed) causeId = `intent:${judgement.id}`;
      }

      if (mutations.length === 0) {
        return { node: originalNode, revision: project.revision, priority: originalNode.priority ?? null };
      }

      const result = await commitMutations(projectId, mutations, { actor: commitActor, causeId });
      const fresh = store.getNode(projectId, nodeId);
      if (extendingRunningTimebox) {
        postExtend = { timeboxMs: node.timeboxMs, deadlineAt: node.deadlineAt, sessionId: node.sessionId };
      }
      if (hasPriorityEdit && normalizePriority(fresh?.priority ?? parsedPriority).class === 'deferred'
        && (fresh?.resourceWait || fresh?.hostBudgetReservation || originalNode.resourceWait || originalNode.hostBudgetReservation)) {
        shouldReleaseQueued = true;
      }
      return { node: fresh, revision: result.revision, priority: fresh?.priority ?? null };
    });

    if (postExtend) {
      runtime.extendTimebox(projectId, nodeId, postExtend.timeboxMs, postExtend.deadlineAt, postExtend.sessionId);
    }
    if (shouldReleaseQueued) {
      await releaseQueuedReservation(projectId, nodeId);
    }
    return outcome;
    } finally {
      if (deferredReservationToken) {
        deferredReservations?.release(projectId, deferredReservationToken);
      }
    }
  }

  async function startNode(projectId, nodeId) {
    const project = requireProject(projectId);
    const node = requireNode(projectId, nodeId);
    // Validate before reserving anything; dispatch and retry use the same router.
    const req = requestForProject(project, node, cluster);
    const legacyExplicitMachines = project.config?.executionMode === undefined && Number(node.needs?.machines ?? 0) > 0;
    if (legacyExplicitMachines || req.placement === 'fleet') {
      const status = cluster?.getStatus?.() ?? null;
      const fleetEnabled = Boolean(cluster?.fleetEnabled ?? status?.fleet?.enabled);
      const statusMachines = Array.isArray(status?.fleet?.machines) ? status.fleet.machines : [];
      const directMachines = typeof cluster?.getFleetMachines === 'function'
        ? (cluster.getFleetMachines() ?? [])
        : [];
      const machineCount = Math.max(statusMachines.length, Array.isArray(directMachines) ? directMachines.length : 0);
      if (!fleetEnabled || machineCount === 0) {
        throw new LabError(
          'fleet_unavailable',
          'node requires needs.machines but no fleet inventory is registered on this Host',
          409,
        );
      }
    }
    // Caller-side double safety (j20r1n08's suggestion): an admission outcome
    // marked retryable (currently STALE_NO_WRITE, a proven benign race) gets one
    // bounded retry here so even a caller that never re-invokes startNode does
    // not observe a transient `held`.
    const first = await runtime.start(projectId, nodeId, { recheckPreflight: true });
    const outcome = first?.startOutcome ?? null;
    if (outcome?.status === 'held' && outcome?.retryable === true) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const second = await runtime.start(projectId, nodeId);
      return second?.startOutcome?.status === 'held' ? second : (second ?? first);
    }
    return first;
  }

  async function getCluster(projectId) {
    if (projectId !== undefined) requireProject(projectId);
    return cluster ? cluster.getStatus() : { enabled: false, mode: 'local' };
  }

  async function getClusterConfig() {
    if (!clusterAdmin) throw new LabError('unavailable', 'cluster admin is not wired', 503);
    return clusterAdmin.getConfigPayload();
  }

  async function updateClusterConfig(input = {}) {
    if (!clusterAdmin) throw new LabError('unavailable', 'cluster admin is not wired', 503);
    return clusterAdmin.applyConfig(input.config ?? {}, { force: input.force === true });
  }

  async function compilePlacementPolicyForProject(projectId, textValue) {
    const project = requireProject(projectId);
    const fleetMachines = cluster?.getFleetMachines?.() ?? [];
    const fleetStatusMachines = cluster?.getStatus?.()?.fleet?.machines ?? [];
    const statusById = new Map(fleetStatusMachines.map((machine) => [machine.machineId, machine]));
    const machines = fleetMachines.map((machine) => {
      const statusMachine = statusById.get(machine.machineId);
      const devices = statusMachine?.devices?.length > 0
        ? statusMachine.devices.map((device) => ({ model: device.model ?? device.id }))
        : (machine.devices ?? []).map((device) => ({ model: device.model }));
      return { machineId: machine.machineId, labels: machine.labels ?? {}, devices };
    });
    const sourceText = typeof textValue === 'string' ? textValue : (project.config.placementPolicy?.text ?? '');
    const compiled = compilePlacementPolicy(sourceText, { machines });
    let spec;
    try {
      spec = sanitizePlacementSpec(compiled.spec);
    } catch (error) {
      throw new LabError('bad_request', error instanceof Error ? error.message : String(error));
    }
    const policy = {
      text: sourceText.slice(0, 4000),
      spec,
      compiledAt: Date.now(),
      explanation: compiled.explanation,
      warnings: compiled.warnings,
      compiler: 'rule-based-v1',
      summary: describePlacementSpec(spec),
    };
    return {
      policy,
      explanation: compiled.explanation,
      warnings: compiled.warnings,
      summary: policy.summary,
      catalog: compiled.catalog,
      machineCount: machines.length,
    };
  }

  return {
  updateProject, updateNode, startNode, getCluster, getClusterConfig, updateClusterConfig,
  compilePlacementPolicyForProject,
  };
}
