import { LabError } from '../git-engine.js';
import { cleanModelRef, validateModelSelection } from '../models.js';
import { compilePlacementPolicy, describePlacementSpec, sanitizePlacementSpec } from '../placement.js';
import { validateExecutionDemand, executionSnapshot, resolveExecutionProfile } from '../execution.js';
import { requestForProject } from '../dispatch/project-request.js';
import { holdsResources, sandboxAdmissionBlock, sandboxProfileOf } from '../sandbox-state.js';
import { clampNodeTitle } from '../titles.js';
import { text, integer, normalizeNeeds, normalizeConfig } from './config.js';

export function createProjectSettings({
  requireProject, commitMutations, commitProjectFields, requireNode, setNodePriority, ctx,
  store, runtime, cluster, clusterAdmin,
  }) {


  async function updateProject(projectId, input) {
    return store.withProjectLock(projectId, async () => {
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
        const knownTopLevel = new Set(['devicePolicy', 'executionMode', 'placementPolicy', 'prompts', 'resourcePools', 'maxRunningNodes', 'maxNodes', 'maxDeferred', 'clusterPriority',
          'nodeTimeoutMinutes', 'maxNodeTimeoutMinutes', 'leaseTtlMinutes', 'reservationNoEffectTtlMinutes',
          'mergePolicy', 'diskPolicy', 'workerSandboxMode', 'execution', 'models', 'auto', 'advisor', 'routing', 'terminalReservationTtlMinutes',
          'merge', 'disputes', 'disputeEscalationQuota', 'maxEscalationsPerEpoch', 'migration', 'reviewEpoch',
          'defaultEffort', 'review', 'contest', 'copilot', 'dashboard', 'experts', 'highReview', 'chief',
          'planner', 'scheduling', 'quotas', 'budgets', 'lease', 'timeoutMinutes', 'timeboxMinutes']);
        const unknownConfigKeys = Object.keys(input.config ?? {})
          .filter((key) => !knownTopLevel.has(key) && !(key in (project.config ?? {})));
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
        if (input.config?.devicePolicy !== undefined && JSON.stringify(nextConfig.devicePolicy) !== JSON.stringify(project.config.devicePolicy)) {
          for (const node of store.listNodes(projectId, {includeArchived:true})) {
            if (holdsResources(node) || node.hostBudgetReservation || node.claim || node.lease || node.admission || node.resourceWait || sandboxAdmissionBlock(node)) {
              throw new LabError('execution_in_use','Stop and reconcile all active or queued work before changing physical device policy.',409);
            }
            if (['planned','proposed'].includes(node.status) && !node.archivedAt) validateExecutionDemand(nextConfig,node);
          }
        }
        project.config = nextConfig;
        changed = true;
      }
      if (!changed) return { project, revision: project.revision };
      const result = await commitProjectFields(projectId, {
        name: project.name,
        brief: project.brief,
        config: project.config,
      }, { eventType: 'project/edited', eventData: { revision: (project.revision ?? 0) + 1 } });
      return { project: requireProject(projectId), revision: result.revision, ...(warnings.length > 0 ? { warnings } : {}) };
    });
  }

  async function updateNode(projectId, nodeId, input, actor = null) {
    // Priority is a separate executor commit (G1): apply it before the edit so
    // a terminal node's priority is rejected even when fields are also edited.
    let priorityResult = null;
    if (input?.priority !== undefined) {
      if (typeof input.priority !== 'object' || input.priority === null || Array.isArray(input.priority)) {
        throw new LabError('bad_request', 'priority must be {class, score?}', 400);
      }
      priorityResult = await setNodePriority(projectId, nodeId, { ...input.priority, reason: input.reason }, actor);
      if (priorityResult.ok !== true) {
        const error = priorityResult.error ?? {};
        throw new LabError(error.code ?? 'priority_frozen', error.message ?? 'priority update failed', 409);
      }
    }
    let validatedModel;
    if (input?.model !== undefined) {
      const candidate = cleanModelRef(input.model);
      if (!candidate) throw new LabError('bad_request', 'model must be {profileId} or {provider, model, reasoningEffort?}', 400);
      const preProject = requireProject(projectId);
      validatedModel = await validateModelSelection(ctx, preProject, candidate);
    }
    // Changing `needs` on a running node is a re-admission: terminate the current
    // attempt (audited) and let the scheduler start it again with the new
    // resources. Editing the field alone would not acquire anything.
    const preProject = requireProject(projectId);
    const preNode = requireNode(projectId, nodeId);
    if (input?.needs !== undefined && preNode.status === 'running') {
      const checkedNeeds = normalizeNeeds(input.needs, preProject);
      if (checkedNeeds.error) throw new LabError('bad_request', checkedNeeds.error, 400);
      validateExecutionDemand(preProject.config, { ...preNode, needs: checkedNeeds.needs });
      const sandboxed = Boolean(preNode.sandbox || preNode.execution?.sandboxProfile);
      // L2-2: shrinking a reservation never needs a new admission. Release the
      // delta in place so the quota is usable immediately; only an increase
      // requires re-admission (terminate + requeue).
      const increases = Object.keys(checkedNeeds.needs)
        .some((key) => Number(checkedNeeds.needs[key] ?? 0) > Number(preNode.needs?.[key] ?? 0));
      if (!increases && !sandboxed && typeof runtime?.shrinkNeeds === 'function') {
        const shrunk = await runtime.shrinkNeeds(projectId, nodeId, checkedNeeds.needs, 'needs_shrunk');
        if (shrunk?.ok !== true) {
          throw new LabError(shrunk?.code ?? 'needs_shrink_failed', shrunk?.message ?? 'needs could not be shrunk', 409);
        }
      } else {
        if (typeof runtime?.requeueWithNeeds !== 'function') {
          throw new LabError('unavailable', 'runtime cannot requeue this node', 503);
        }
        const requeued = await runtime.requeueWithNeeds(projectId, nodeId, checkedNeeds.needs, 'needs_changed');
        if (requeued?.ok !== true) {
          throw new LabError(requeued?.code ?? 'requeue_failed', requeued?.message ?? 'needs change could not be applied', 409);
        }
      }
    }

    return store.withProjectLock(projectId, async () => {
      const project = requireProject(projectId);
      const node = structuredClone(requireNode(projectId, nodeId));
      const FIELD_EDITS = ['title', 'prompt', 'successCriteria', 'timeboxMinutes', 'needs', 'model', 'executionProfile', 'taskType'];
      const editedFields = FIELD_EDITS.filter((key) => input?.[key] !== undefined);
      const hasFieldEdits = editedFields.length > 0;
      // A running node may only have its timebox extended: that is a scheduling
      // decision on the live attempt, not a rewrite of the task itself.
      const extendingRunningTimebox = node.status === 'running'
        && editedFields.length === 1 && editedFields[0] === 'timeboxMinutes';
      if (hasFieldEdits && node.status !== 'planned' && node.status !== 'proposed' && !extendingRunningTimebox) {
        throw new LabError('node_not_editable', 'only planned or proposed nodes can be edited (running nodes may extend timeboxMinutes)', 409);
      }
      // The running timebox extension passed the guard above; a running node
      // ALWAYS carries claim/admission, so without this exemption the second
      // guard made every timebox extension on a running node a 409 (the wave10
      // report: a too-short timebox could never be extended mid-run).
      if (hasFieldEdits && !extendingRunningTimebox && (node.claim || node.admission || node.hostBudgetReservation || sandboxAdmissionBlock(node))) {
        throw new LabError('execution_in_use', 'execution fields are in use by a claimed, reserved or unresolved sandbox node', 409);
      }
      let changed = false;
      if (input?.title !== undefined) {
        // A title is a label: clamp an over-long edit instead of rejecting it.
        node.title = clampNodeTitle(text(input.title, 'title', { required: true }));
        changed = true;
      }
      if (input?.prompt !== undefined) {
        const prompt = text(input.prompt, 'prompt', { required: true, max: 8000 });
        if (prompt.length < 10) throw new LabError('bad_request', 'prompt must be at least 10 characters');
        node.prompt = prompt;
        changed = true;
      }
      if (input?.successCriteria !== undefined) {
        node.successCriteria = text(input.successCriteria, 'successCriteria', { max: 2000 }) ?? '';
        changed = true;
      }
      if (input?.timeboxMinutes !== undefined) {
        const minutes = integer(input.timeboxMinutes, 'timeboxMinutes', project.config.nodeTimeoutMinutes, 1, project.config.maxNodeTimeoutMinutes);
        node.timeboxMs = minutes * 60_000;
        if (node.status === 'running') {
          // Keep the elapsed part: the deadline moves with the new budget, and
          // never lands in the past (a too-small budget still gets a short grace).
          const startedAt = Number(node.timestamps?.startedAt);
          const base = Number.isFinite(startedAt) && startedAt > 0 ? startedAt : Date.now();
          node.deadlineAt = Math.max(base + node.timeboxMs, Date.now() + 60_000);
        }
        changed = true;
      }
      if (input?.needs !== undefined) {
        const checked = normalizeNeeds(input.needs, project);
        if (checked.error) throw new LabError('bad_request', checked.error, 400);
        node.needs = checked.needs;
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
      if (input?.executionProfile !== undefined || input?.taskType !== undefined) {
        const execution = resolveExecutionProfile(project, { ...input, inheritExecution: node.execution });
        node.execution = executionSnapshot(execution);
        node.taskType = execution.taskType;
        changed = true;
      }
      if (!changed) return { node, revision: project.revision };
      validateExecutionDemand(project.config, node);
      if (extendingRunningTimebox) {
        const prior = requireNode(projectId, nodeId);
        if (node.timeboxMs <= prior.timeboxMs) throw new LabError('bad_request', 'A running timebox may only be extended.', 400);
        if (node.execution?.sandboxProfile || node.admission || node.lease?.broker !== 'local-pool' || !runtime?.canExtendTimebox?.(projectId, prior)) {
          throw new LabError('fixed_lease', 'Only a live Local attempt can extend its timebox. A fixed lease needs fresh admission.', 409);
        }
      }
      node.timestamps = { ...(node.timestamps ?? {}), lastActivityAt: Date.now() };
      const result = await commitMutations(projectId, [{
        op: 'node.put',
        node,
        eventType: 'node/edited',
        eventData: { revision: (project.revision ?? 0) + 1 },
      }], actor ? { actor } : {});
      if (extendingRunningTimebox) runtime.extendTimebox(projectId, nodeId, node.timeboxMs, node.deadlineAt, node.sessionId);
      return { node: store.getNode(projectId, nodeId), revision: result.revision, priority: node.priority ?? null };
    });
  }

  async function startNode(projectId, nodeId) {
    // Validate before reserving anything; dispatch and retry use the same router.
    requestForProject(requireProject(projectId), requireNode(projectId, nodeId), cluster);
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
