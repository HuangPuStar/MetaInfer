import { reportFault } from './observability/faults.js';
/**
 * M3 orchestrator: advisor (review board) + scheduler role runs and the manual
 * Step cycle. All LLM calls happen outside project locks; validation and node
 * creation happen inside them.
 */
import { ROLE_PRESETS } from './role-presets.js';
import { LabError } from './git-engine.js';
import { startActivation } from './subagent-compat.js';
import { newSessionId } from './store.js';
import { buildAdvisorSnapshot, buildSchedulerSnapshot } from './snapshot.js';
import { createReviewClaimBoard } from './dispatch/review-claims.js';
import { createLedgerReader } from './context/ledger.js';
import { buildHierarchyReview } from './experts/hierarchy.js';
import { buildBranchCandidateQueue } from './experts/candidates.js';
import { assertModelSchema } from './schema-check.js';
import { classifyRoleFailure, formatRoleFailure } from './role-errors.js';
import {
  ADVISOR_SCHEMA, SCHEDULER_SCHEMA, CHIEF_SCHEMA, ROLE_BUDGETS, roleTimeoutMs,
  roleTimeoutSource, leadPromptParts, advisorPrompt, schedulerPrompt, sessionFailure,
  sessionUsage, mergeAdvisorOutputs, blocksText, runId, cycleId,
  } from './experts/planning.js';
export {
  DEFAULT_ADVISOR_TIMEOUT_SECONDS, NODE_TIMEOUT_DEFAULTS, nodeTimeboxBounds, ROLE_PRESETS,
  ROLE_TIMEOUT_DEFAULTS, roleTimeoutMs, unreachableNodeReferences, buildSynthesizedMerge,
  } from './experts/planning.js';
import { createProposals } from './experts/proposals.js';
import { createReviewPass } from './experts/review-pass.js';
import { createBranches } from './experts/branches.js';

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

  function withProjectLockIfNeeded(projectId, fn) {
    return store.isProjectLocked?.(projectId) === true
      ? fn()
      : store.withProjectLock(projectId, fn);
  }

  async function commitMutations(projectId, mutations, options = {}) {
    if (!kernel?.executor) throw new LabError('unavailable', 'orchestrator requires kernel.executor', 503);
    const spec = {
      actor: options.actor ?? { kind: 'system', id: options.source ?? 'orchestrator' },
      causeId: options.causeId ?? `orchestrator:${projectId}`,
      ...(Number.isInteger(options.basis) ? { basis: options.basis } : {}),
      ...(Number.isInteger(options.expectedProjectRevision) ? { expectedProjectRevision: options.expectedProjectRevision } : {}),
      mutations,
    };
    const result = store.isProjectLocked?.(projectId) === true
      ? await store.withWritePermit(() => kernel.executor.commitLocked(projectId, spec))
      : await kernel.executor.commit(projectId, spec);
    if (result.ok !== true) {
      throw new LabError(result.code ?? 'commit_failed', result.message ?? 'commit failed', result.code === 'stale_basis' ? 409 : 500);
    }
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
          } catch (fault) {
            reportFault('orchestrator.promise:129', fault);
            handle = null;
          }
        }
      } catch (fault) {
        reportFault('orchestrator.promise:133', fault);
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
    let timeoutTimer = null;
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
        } catch (fault) {
          reportFault('orchestrator.runRole:244', fault);
          // The activation result remains the primary observation.
        }
      }
      result = await Promise.race([
        activation.result,
        new Promise((_, reject) => {
          timeoutTimer = setTimeout(
            () => reject(new LabError('run_timeout', `${role} run exceeded ${timeoutMs / 1000}s (role=${role}, timeoutMs=${timeoutMs}, source=${timeoutSource})`, 504)),
            timeoutMs,
          );
          timeoutTimer.unref?.();
        }),
      ]);
      if (result?.stopReason !== 'completed') {
        failure = new Error(`${role} stopped: ${result?.stopReason} (timeoutMs=${timeoutMs}, source=${timeoutSource})`);
        syntheticFailure = true;
      }
    } catch (error) {
      failure = error;
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      try {
        if (typeof offChildError === 'function') offChildError();
      } catch (fault) {
        reportFault('orchestrator.runRole:268', fault);
        // listener already detached
      }
      roleActivations.delete(sessionId);
      if (activation) {
        try {
          await activation.dispose();
        } catch (fault) {
          reportFault('orchestrator.runRole:275', fault);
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
    let parsedStructured = result?.structured ?? null;
    if (!failure && typeof result?.structured === 'string') {
      try {
        const parsed = JSON.parse(result.structured);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          failure = new Error(`${role} structured result JSON must be an object`);
        } else {
          parsedStructured = parsed;
        }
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
      record.output = parsedStructured;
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

  const { normalizeNeeds, sealParent, createChild, applyAdvisorOutput, applySchedulerOutput } = createProposals({
  reviewClaims, requireProject, commitMutations, persistEvent, ctx, store, git, runtime,
  });

  const { hierarchyMode, hierarchySummary, sweepDueHighReviews, runHierarchyPass, runExpertPass } = createReviewPass({
  requireProject, withProjectLockIfNeeded, commitMutations, saveRun, runRole,
  applyAdvisorOutput, ctx, store, cluster, kernel,
  });

  async function runCycle(projectId, trigger) {
    let project = requireProject(projectId);
    const cycle = {
      id: cycleId(),
      projectId,
      trigger,
      ...(['auto', 'low_water'].includes(trigger) ? { autoGeneration: project.autoState?.startedAt ?? 0 } : {}),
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

  const { createSuccessor, approveProposal, rejectProposal, mergeTimeboxMinutes, createMergeNode } = createBranches({
  requireProject, commitMutations, normalizeNeeds, sealParent, createChild, ctx, store,
  git,
  });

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
      } catch (fault) {
        reportFault('orchestrator.cancelProjectRuns:602', fault);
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
      } catch (fault) {
        reportFault('orchestrator.cancelProjectRuns:623', fault);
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
      } catch (fault) {
        reportFault('orchestrator.dispose:636', fault);
        // ignore
      }
    }
    roleActivations.clear();
    for (const handle of controllerHandles.values()) {
      try {
        handle.dispose?.();
      } catch (fault) {
        reportFault('orchestrator.dispose:644', fault);
        // ignore
      }
    }
    controllerHandles.clear();
    controllerLocks.clear();
    cycleLocks.clear();
  }

  return {
    step,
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
