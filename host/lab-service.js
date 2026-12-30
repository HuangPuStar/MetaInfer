import { reportFault } from './observability/faults.js';
/**
 * M1 lab service: project creation, state projection, edits.
 *
 * The service is transport-free: host/http.js calls the same methods the UI
 * uses, and later phases expose the same operations to agent tools.
 */
import manifest from '../package.json' with { type: 'json' };
import { LabError } from './git-engine.js';
import { startActivation } from './subagent-compat.js';
import { buildModelCatalog, cleanModelRef, resolveModelSelection, validateModelSelection } from './models.js';
import { DEFAULT_ADVISOR_PROMPT, DEFAULT_GC_PROMPT, DEFAULT_MERGE_PROMPT, DEFAULT_SCHEDULER_PROMPT, DEFAULT_WORKER_PREFIX, PROMPT_PLACEHOLDERS } from './prompts.js';
import { executionCapabilities } from './execution.js';
import { faultSnapshot } from './observability/faults.js';
import { newSessionId } from './store.js';
import { createMetricsCollector } from './observability/metrics.js';
import { createExplainer } from './observability/explain.js';
import { createDiffCache } from './context/dag.js';
import { createLedgerReader } from './context/ledger.js';
import { projectArgumentDiagnostics, rejection, toActionable } from './kernel/errors.js';
import { actorFromToolExecution, authorizeAction, authorizeWatchdogRequest } from './kernel/policy.js';
import { DISK_PRUNE_EXEC } from './lab/disk-safety.js';
import { leanStateNode, slimStateNode } from './lab/state-projection.js';
export { normalizeNeeds } from './lab/config.js';
import { createProjects } from './lab/projects.js';
import { createDashboards } from './lab/dashboards.js';
import { createEventsAndObservers } from './lab/events-and-observers.js';
import { createProjectSettings } from './lab/project-settings.js';
import { createCopilot } from './lab/copilot.js';
import { createWatchdogManager } from './lab/watchdog.js';
import { createIntake } from './lab/intake.js';
import { createProjectDeletion } from './lab/project-deletion.js';
import { createNodeActions } from './lab/node-actions.js';
import { createQueryAndDispatch } from './lab/query-and-dispatch.js';
import { createExperts } from './lab/experts.js';
import { createGovernance } from './lab/governance.js';
import { createReview } from './lab/review.js';
import { createGpuJobRunner } from './runtime/gpu-job.js';
import { validateWebhookUrl } from './notifier.js';

export { leanStateNode, slimStateNode };
export const LAB_VERSION = manifest.version;


/**
 * @param {{store: object, git: object, version?: string}} deps
 */
export function createLabService({ ctx, store, git, runtime, transcript, orchestrator, auto, cluster, clusterAdmin, kernel = null, dispatchOnce = null, operatorAuthority = null, notifier = null, forgetProject = null, deviceLedger = null, sandboxBackend = null, version = LAB_VERSION }) {
  /**
   * Verify the Host-issued browser credential. HTTP is deliberately not the
   * source of an actor: a verified operator token is mapped to the human actor
   * here, while a missing or forged token stays an absent caller.
   * @param {unknown} token
   */
  function verifyOperatorToken(token) {
    if (!operatorAuthority || typeof operatorAuthority.verify !== 'function') {
      return { ok: false, code: 'operator_required', message: 'this Host has no operator authority' };
    }
    return operatorAuthority.verify(token);
  }

  const metricsCollector = createMetricsCollector();
  const explainer = createExplainer({ store });
  const ledgerReader = createLedgerReader({ store });
  const diffCache = createDiffCache({ maxProjects: 32 });
  // Short-lived per-project deferred slot reservations so a running requeue+defer
  // does not hold store project locks across runtime I/O yet cannot lose the
  // last maxDeferred slot to a concurrent setNodePriority(deferred).
  const deferredSlotMap = new Map();
  const deferredReservations = {
    count(projectId, excludeToken = null) {
      const set = deferredSlotMap.get(projectId);
      if (!set) return 0;
      return excludeToken && set.has(excludeToken) ? set.size - 1 : set.size;
    },
    add(projectId, token) {
      let set = deferredSlotMap.get(projectId);
      if (!set) { set = new Set(); deferredSlotMap.set(projectId, set); }
      set.add(token);
    },
    release(projectId, token) {
      const set = deferredSlotMap.get(projectId);
      if (!set) return;
      set.delete(token);
      if (set.size === 0) deferredSlotMap.delete(projectId);
    },
    clear(projectId) {
      deferredSlotMap.delete(projectId);
    },
  };
  const gpuJobRunner = createGpuJobRunner({
    store,
    kernel,
    git,
    cluster,
    runtime,
    deviceLedger,
    sandboxBackend,
    subprocess: ctx?.subprocess ?? null,
    requireVerifiedWorktree: true,
    requireExplicitOnDemand: true,
  });
  runtime?.attachGpuJobRunner?.(gpuJobRunner);
  // Exploration budgets are per DSH session, not per call: a model that keeps
  // navigating the DAG must run out of budget inside one pass.
  const budgets = new Map();
  const MAX_BUDGET_SESSIONS = 128;
  function requireProject(projectId) {
    const project = typeof projectId === 'string' && projectId.trim() !== ''
      ? store.getProject(projectId)
      : undefined;
    if (project) return project;
    let candidates = [];
    try { candidates = store.listProjects() ?? []; } catch (fault) { reportFault('lab-service.requireProject:72', fault); /* diagnostics stay best effort */ }
    const diagnostic = projectArgumentDiagnostics(projectId, candidates);
    throw new LabError(diagnostic.code, diagnostic.message, diagnostic.status);
  }

  /**
   * WP P1.7: every service mutation goes through the kernel. Callers that already
   * hold the project lock (dashboard refresh/chat, copilot bookkeeping) use
   * `commitLocked` + the write permit; everyone else uses `commit`.
   */
  async function commitMutations(projectId, mutations, options = {}) {
    if (!kernel?.executor) throw new LabError('unavailable', 'lab service requires kernel.executor', 503);
    const spec = {
      actor: options.actor ?? { kind: 'human', id: 'operator' },
      causeId: options.causeId ?? `service:${projectId}`,
      mutations,
    };
    const result = store.isProjectLocked?.(projectId) === true
      ? await store.withWritePermit(() => kernel.executor.commitLocked(projectId, spec))
      : await kernel.executor.commit(projectId, spec);
    if (result.ok !== true) {
      throw new LabError(result.code ?? 'commit_failed', result.message ?? 'commit failed', 500);
    }
    return result;
  }

  /** Replace arbitrary project fields through the executor (dashboard/chat/copilot). */
  async function commitProjectFields(projectId, set, options = {}) {
    return commitMutations(projectId, [{
      op: 'project.update',
      set,
      ...(options.eventType ? { eventType: options.eventType } : {}),
      ...(options.eventData ? { eventData: options.eventData } : {}),
    }], options);
  }

  function requireNode(projectId, nodeId) {
    const node = typeof nodeId === 'string' ? store.getNode(projectId, nodeId) : undefined;
    if (!node) throw new LabError('node_not_found', `unknown node: ${nodeId}`, 404);
    return node;
  }

  const {
  listProjects, validateRepo, prepareRepo, gitStatus, installGit, createProject, getState,
  listNodesPage, getNode, changesSince, walQuery, walLatest, deliverToMain,
  } = createProjects({
  requireProject, store, git, runtime, auto, cluster, kernel, notifier,
  });

  const dashboards = createDashboards({
  requireProject, commitMutations, commitProjectFields, ctx, store, orchestrator, kernel,
  });
  const { refreshDashboard, chatDashboard, updateDashboardLayout, getDashboard, updateDashboard, startDashboardScheduler } = dashboards;

  const eventsAndObservers = createEventsAndObservers({
  requireProject, commitMutations, getState, autoStatus: (...args) => autoStatus(...args),
  resolveDispute: (...args) => resolveDispute(...args), store, auto, ledgerReader,
  readTools: {
    dagGet: (...args) => dagGetAction(...args),
    dagQuery: (...args) => dagQuery(...args),
    dagMap: (...args) => dagMapAction(...args),
    ledgerRead: (...args) => ledgerRead(...args),
  },
  });
  const {
  getEvents, observerSnapshot, waitForEvents, escalateStalled, observe, arbitrate,
  getReplay, migrationStatus, advanceMigration, openResidentSession, callResidentTool,
  closeResidentSession,
  } = eventsAndObservers;

  const {
  updateProject, updateNode, startNode, getCluster, getClusterConfig, updateClusterConfig,
  compilePlacementPolicyForProject,
  } = createProjectSettings({
  requireProject, commitMutations, commitProjectFields, requireNode,
  setNodePriority: (...args) => setNodePriority(...args),
  authorizeIrreversibleTool: (...args) => authorizeIrreversibleTool(...args),
  ctx, store, kernel, runtime, cluster, clusterAdmin, deferredReservations,
  });

  const {
  CHAT_LIMIT, CHAT_TIMEOUT_MS, chatLocks, chatTextOf, chatMessagesOf, chatPrompt,
  saveChatMessage, clearProjectChat, copilotEntriesOf, createPrivateCopilotSession,
  retuneCopilotSessions, getCopilot, openCopilot,
  } = createCopilot({
  requireProject, commitProjectFields, getState, getEvents, getCluster,
  listRuns: (...args) => listRuns(...args), getRun: (...args) => getRun(...args), ctx,
  store, orchestrator, auto,
  });

  const watchdogManager = createWatchdogManager({
    ctx,
    store,
    kernel,
    auto,
    requireProject,
    commitProjectFields,
    observerSnapshot,
    waitForEvents,
  });
  const {
    projectIdForSession: watchdogProjectIdForSession,
    startWatchdog,
    stopWatchdog,
    updateWatchdogModel,
    getWatchdog,
    watchdogWait,
    setWatchdogGuidance,
    startSupervisor: startWatchdogSupervisor,
    dispose: disposeWatchdogSupervisor,
  } = watchdogManager;

  const {
  startIntake, readIntake, patchIntake, readyIntake, messageIntake, confirmIntake,
  discardIntake,
  } = createIntake({ createProject, startNode, chatTextOf, ctx });

  async function getChat(projectId) {
    const project = requireProject(projectId);
    return {
      projectId,
      messages: chatMessagesOf(project),
      running: chatLocks.has(projectId),
    };
  }

  async function projectChat(projectId, rawText) {
    const trimmed = typeof rawText === 'string' ? rawText.trim() : '';
    if (!trimmed) throw new LabError('bad_request', 'chat text is required', 400);
    if (trimmed.length > CHAT_LIMIT) throw new LabError('bad_request', 'chat text is too long', 400);
    if (chatLocks.has(projectId)) throw new LabError('chat_busy', 'a project copilot turn is already running', 409);
    const project = requireProject(projectId);
    const model = resolveModelSelection(ctx, project, null, 'controller');
    await saveChatMessage(projectId, { role: 'user', text: trimmed, at: Date.now() });
    const current = requireProject(projectId);
    const promptText = chatPrompt(current, trimmed);
    const task = (async () => {
      let activation;
      let reply = '';
      let failure = null;
      try {
        const controller = await orchestrator.ensureController(current);
        const sessionId = newSessionId();
        activation = await startActivation(ctx, {
          provider: 'spawn',
          label: `mirl-chat/${projectId}`,
          delivery: 'caller',
          signal: new AbortController().signal,
          childId: sessionId,
          request: {
            parent: controller,
            cwd: current.repo.path,
            prompt: [{ type: 'text', text: promptText }],
            agentPreset: 'lab-chat',
            agentOptions: model,
          },
        });
        const result = await Promise.race([
          activation.result,
          new Promise((_, reject) => {
            const timer = setTimeout(
              () => reject(new LabError('chat_timeout', `project chat exceeded ${CHAT_TIMEOUT_MS / 1000}s`, 504)),
              CHAT_TIMEOUT_MS,
            );
            timer.unref?.();
          }),
        ]);
        if (result?.stopReason !== 'completed') failure = `chat stopped: ${result?.stopReason ?? 'unknown'}`;
        reply = chatTextOf(result?.output);
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      } finally {
        if (activation) {
          try {
            await activation.dispose();
          } catch (fault) {
            reportFault('lab-service.task:216', fault);
            // Best-effort cleanup.
          }
        }
      }
      if (failure) {
        const messages = await saveChatMessage(projectId, { role: 'error', text: `Copilot failed: ${failure}`, at: Date.now() });
        return { messages, running: false, error: failure };
      }
      const messages = await saveChatMessage(projectId, {
        role: 'assistant',
        text: reply || '(copilot returned no text)',
        at: Date.now(),
        model,
      });
      return { messages, running: false };
    })();
    chatLocks.set(projectId, task);
    try {
      return await task;
    } finally {
      chatLocks.delete(projectId);
    }
  }

  async function getModels(projectId) {
    const project = projectId ? requireProject(projectId) : { id: '_new', config: { models: {}, modelOptions: [] } };
    const catalog = await buildModelCatalog(ctx, project);
    return {
      ...catalog,
      promptDefaults: {
        workerPrefix: DEFAULT_WORKER_PREFIX,
        advisor: DEFAULT_ADVISOR_PROMPT,
        scheduler: DEFAULT_SCHEDULER_PROMPT,
        merge: DEFAULT_MERGE_PROMPT,
        gc: DEFAULT_GC_PROMPT,
      },
      promptPlaceholders: PROMPT_PLACEHOLDERS,
    };
  }

  async function escalateNode(projectId, nodeId, input = {}) {
    if (!runtime) throw new LabError('unavailable', 'runtime is not wired', 503);
    const model = input?.model !== undefined ? cleanModelRef(input.model) : undefined;
    if (input?.model !== undefined && !model) {
      throw new LabError('bad_request', 'model must be {profileId} or {provider, model, reasoningEffort?}', 400);
    }
    const timeboxMs = input?.timeboxMs !== undefined
      ? input.timeboxMs
      : (input?.timeboxMinutes !== undefined ? Number(input.timeboxMinutes) * 60_000 : undefined);
    return runtime.escalate(projectId, nodeId, {
      ...(model ? { model } : {}),
      ...(typeof input?.reason === 'string' ? { reason: input.reason } : {}),
      ...(input?.text !== undefined ? { text: input.text } : {}),
      ...(timeboxMs !== undefined ? { timeboxMs } : {}),
    });
  }

  async function retryNode(projectId, nodeId, input = {}) {
    if (!runtime) throw new LabError('unavailable', 'runtime is not wired', 503);
    const model = input?.model !== undefined ? cleanModelRef(input.model) : undefined;
    if (input?.model !== undefined && !model) {
      throw new LabError('bad_request', 'model must be {profileId} or {provider, model, reasoningEffort?}', 400);
    }
    const timeboxMs = input?.timeboxMs !== undefined
      ? input.timeboxMs
      : (input?.timeboxMinutes !== undefined ? Number(input.timeboxMinutes) * 60_000 : undefined);
    try {
      return await runtime.retry(projectId, nodeId, {
        model,
        upgrade: input?.upgrade === true,
        reason: typeof input?.reason === 'string' ? input.reason : undefined,
        ...(input?.text !== undefined ? { text: input.text } : {}),
        ...(timeboxMs !== undefined ? { timeboxMs } : {}),
      });
    } catch (error) {
      // A structural block (for example a replacement chain that already
      // reached a live node) is the real reason the retry is pointless; expose
      // it instead of only the budget envelope.
      if (error && error.code === 'host_budget_held') {
        const project = store.getProject(projectId);
        const blocks = project?.candidateBlocks && typeof project.candidateBlocks === 'object' ? project.candidateBlocks : {};
        const relevant = Object.values(blocks).find((row) => row && row.sourceNodeId === nodeId);
        if (relevant) {
          const detail = `${error.message} (blocked: ${relevant.code} - ${relevant.reason})`;
          throw new LabError(error.code, detail.slice(0, 2000), error.status ?? 409);
        }
      }
      throw error;
    }
  }

  const forgetProjectState = (projectId) => {
    diffCache.reset(projectId);
    deferredReservations.clear(projectId);
    metricsCollector?.reset?.(projectId);
    ledgerReader?.invalidate?.(projectId);
    auto?.forget?.(projectId);
    forgetTraceIndex?.(projectId);
    forgetObserverState?.(projectId);
    dashboards?.forgetProject?.(projectId);
    eventsAndObservers?.forgetProject?.(projectId);
    forgetProject?.(projectId);
  };

  const { deleteProject } = createProjectDeletion({
  diffCache, requireProject,
  authorizeIrreversibleTool: (...args) => authorizeIrreversibleTool(...args), store, git,
  auto, kernel, forgetProject: forgetProjectState,
  });

  const {
  cancelNode, preemptNode, appealPreemption, messageNode, resolveWorktreeFile,
  getExecutionEvents, nodeTraceCandidates, nodeTraceIndex, resolveNodeTrace,
  ensureNodeWorktree, getSessionTranscript, getTranscript, createSuccessor,
  createTraceTask, createMergeNode, pushProject, finishMerge, listRuns, listRunsPage,
  getRun, approveProposal, rejectProposal, autoStart: rawAutoStart, autoStop: rawAutoStop, autoResume, autoStatus,
  forgetTraceIndex,
  } = createNodeActions({
  requireProject, commitMutations, requireNode,
  authorizeIrreversibleTool: (...args) => authorizeIrreversibleTool(...args), ctx, store,
  git, runtime, transcript, orchestrator, auto,
  });

  async function autoStart(projectId, options = {}) {
    const status = await rawAutoStart(projectId, options);
    if (options?.strategy === 'autonomous') {
      const wdOpt = options?.watchdog;
      if (wdOpt === true || (wdOpt && typeof wdOpt === 'object' && wdOpt.enabled === true)) {
        const started = await startWatchdog(projectId, wdOpt === true ? { enabled: true } : wdOpt);
        return { ...status, watchdog: started.watchdog };
      }
      if (wdOpt !== undefined) {
        await stopWatchdog(projectId, { reason: 'disabled_on_start' }).catch((fault) => reportFault('lab-service.autoStart:stopWatchdog', fault));
      }
    }
    return status;
  }

  async function autoStop(projectId, options = {}) {
    const status = await rawAutoStop(projectId, options);
    await stopWatchdog(projectId, { reason: 'auto_stopped' }).catch((fault) => reportFault('lab-service.autoStop:stopWatchdog', fault));
    return status;
  }

  const {
  dispatchOnceAction, resourceStatus, statusFacts, metricsFor, explainNode, traceExplain,
  dagQuery, dagGetAction, dagMapAction, dagWalkAction, dagDiffAction, diskReport,
  diskPrune, nodesPageAction, eventsPageAction, reviewClaimAction, reviewReleaseAction,
  reviewClaimsAction, ledgerRead, ledgerUpdate, curator, forgetObserverState,
  } = createQueryAndDispatch({
  metricsCollector, explainer, ledgerReader, diffCache, budgets, MAX_BUDGET_SESSIONS,
  requireProject, commitMutations, commitProjectFields, requireNode, escalateStalled,
  autoStatus, archiveDeferred: (...args) => archiveDeferred(...args),
  autoJoinCompleted: (...args) => autoJoinCompleted(...args),
  rotateDueExperts: (...args) => rotateDueExperts(...args),
  sweepDisputes: (...args) => sweepDisputes(...args), store, git, orchestrator, auto,
  cluster, dispatchOnce,
  });

  const {
  rotationStatus, rotateExpert, archiveDeferred, autoJoinCompleted, retentionPlan,
  rotateDueExperts, listExperts, recallExpertFor, updateExpert, rollbackExpert,
  createExpert, deleteExpert, hireExpert, inviteExpert, drainExpert, fireExpert,
  nominateDuplicates, recordCuratorOutcome,
  } = createExperts({
  requireProject, commitMutations, commitProjectFields, copilotEntriesOf, curator, ctx,
  store, git, orchestrator, kernel,
  });

  const {
  appealActionOf, expectedScopeKind, authorizeIrreversibleTool, submitIntent, listIntents,
  listDisputes, disputeClasses, openDispute, resolveDispute, reopenDispute, sweepDisputes,
  classBudgetReport,
  } = createGovernance({ requireProject, commitMutations, store, kernel, notifier });

  const {
  generateRetrospective, listRetrospectives, resolveAppeal, withdrawIntent, resetCurator,
  resolveHighReview, sweepHighReviews, setNodePriority,
  } = createReview({
  requireProject, commitMutations, requireNode, statusFacts, curator, appealActionOf,
  expectedScopeKind, listDisputes, classBudgetReport, store, kernel, runtime, deferredReservations,
  });

  async function agentTool(input, exec = null) {
    // Aliases: models routinely pass project_id/node_id/run_id (snake_case from
    // prose) or a display label in projectId. Accept the snake_case aliases
    // explicitly (never silently drop them), then let requireProject() produce a
    // diagnostic error for labels/typos instead of "unknown project: undefined".
    if (input && typeof input === 'object') {
      const aliased = { ...input };
      for (const [alias, canonical] of [['project_id', 'projectId'], ['node_id', 'nodeId'], ['run_id', 'runId'], ['session_id', 'sessionId'], ['intent_id', 'intentId']]) {
        if (aliased[canonical] == null && aliased[alias] != null) { aliased[canonical] = aliased[alias]; delete aliased[alias]; }
      }
      input = aliased;
    }
    const action = input?.action;
    let actor;
    try {
      actor = actorFromToolExecution(exec);
    } catch (error) {
      return rejection(error?.code ?? 'caller_supplied_actor_key', error?.message ?? String(error));
    }
    // Defense in depth: enforce preset action policy directly inside service.agentTool
    // as well as host/agent-tool.js so direct callers cannot bypass preset restrictions.
    if (actor?.preset) {
      if (action === 'disk_prune' && authorizeAction(actor, 'disk_report').ok === true) {
        // disk_prune enforces its own server-side human operator gate via assertDiskPruneAuthorized
        // while permitting read-only dryRun previews for presets that can inspect disk_report.
      } else {
        const verdict = authorizeAction(actor, action);
        if (!verdict.ok && verdict.code === 'forbidden_action') {
          throw new LabError(verdict.code, verdict.message, 403);
        }
      }
      const watchdogVerdict = authorizeWatchdogRequest(actor, input, exec, {
        resolveBoundProjectId: watchdogProjectIdForSession,
      });
      if (!watchdogVerdict.ok) {
        throw new LabError(watchdogVerdict.code, watchdogVerdict.message, 403);
      }
    }
    if (action === 'projects') return { projects: await listProjects() };
    if (action === 'status') {
      if (!input?.projectId) return { projects: await listProjects() };
      const state = await getState(input.projectId);
      return {
        project: state.project,
        nodes: state.nodes.map((node) => ({
          id: node.id,
          title: node.title,
          status: node.status,
          parentId: node.parentId,
          needs: node.needs,
          lease: node.lease ?? null,
          resourceWait: node.resourceWait ?? null,
          timeboxMs: node.timeboxMs,
          deadlineAt: node.deadlineAt ?? null,
          headCommit: node.git?.headCommit ?? null,
          model: node.model ?? null,
          modelResolved: node.modelResolved ?? null,
          attempts: (node.attempts ?? []).map((attempt) => ({
            index: attempt.index,
            model: attempt.model ?? null,
            startedAt: attempt.startedAt,
            endedAt: attempt.endedAt ?? null,
            status: attempt.status ?? null,
            stopReason: attempt.stopReason ?? null,
            error: attempt.error ?? null,
            costUsd: attempt.costUsd ?? null,
            usage: attempt.usage ?? null,
          })),
          usage: node.usage ?? null,
          costUsd: node.costUsd ?? null,
          report: node.report ? { summary: node.report.summary, success: node.report.success } : null,
          reportText: node.reportText ? String(node.reportText).slice(0, 500) : null,
          error: node.error ?? null,
          termination: node.termination ?? null,
          followUps: node.followUps?.length ?? 0,
        })),
        edges: state.edges,
        resources: state.resources,
        cluster: state.cluster,
        revision: state.revision,
      };
    }
    if (action === 'create_project') {
      const result = await createProject(input);
      return {
        project: result.project,
        rootNode: result.rootNode,
        rootNodes: result.rootNodes,
        revision: result.revision,
      };
    }
    if (action === 'state') return getState(input?.projectId, input?.sinceRevision, { full: input?.full === true, modelSafe: true });
    if (action === 'changes_since') return changesSince(input?.projectId, input?.sinceRevision);
    if (action === 'wal_query') return walQuery(input);
    if (action === 'wal_latest') return walLatest(input?.projectId);
    if (action === 'get_node') return getNode(input?.projectId, input?.nodeId);
    if (action === 'update_project') {
      if (input?.config && Object.hasOwn(input.config,'devicePolicy')) {
        throw new LabError('operator_required', 'Change a project device allowlist in the operator settings.', 403);
      }
      return updateProject(input?.projectId, input ?? {});
    }
    if (action === 'update_node') return updateNode(input?.projectId, input?.nodeId, input ?? {}, actor, exec);
    if (action === 'cluster') return getCluster(input?.projectId);
    if (action === 'cluster_config') return getClusterConfig();
    if (action === 'compile_placement') return compilePlacementPolicyForProject(input?.projectId, input?.text);
    if (action === 'cluster_config_update') return updateClusterConfig(input);
    if (action === 'models') return getModels(input?.projectId);
    if (action === 'validate_model') {
      const project = requireProject(input?.projectId);
      const llm = ctx?.llm;
      let providers = null;
      try {
        providers = typeof llm?.listProviders === 'function' ? llm.listProviders().slice(0, 4) : null;
      } catch (error) {
        providers = { error: error instanceof Error ? error.message : String(error) };
      }
      return {
        hasCtx: Boolean(ctx),
        hasLlm: Boolean(llm),
        llmKeys: llm ? Object.keys(Object.getPrototypeOf(llm) ?? {}).slice(0, 20) : null,
        hasResolveModel: typeof llm?.resolveModel === 'function',
        hasListProviders: typeof llm?.listProviders === 'function',
        providers,
        validated: await validateModelSelection(ctx, project, cleanModelRef(input?.model) ?? input?.model),
      };
    }
    if (action === 'start_node') return startNode(input?.projectId, input?.nodeId);
    if (action === 'retry_node') return retryNode(input?.projectId, input?.nodeId, input);
    if (action === 'escalate_node') return escalateNode(input?.projectId, input?.nodeId, input);
    if (action === 'delete_project') return deleteProject(input?.projectId, {
      removeWorktrees: input?.removeWorktrees === true,
      removeGitRefs: input?.removeGitRefs === true,
      nodeId: input?.nodeId, exec,
    });
    if (action === 'cancel_node') return cancelNode(input?.projectId, input?.nodeId, {
      exec,
      claim: input?.claim,
      chiefConfirmed: input?.chiefConfirmed,
      ...(actor?.preset === 'lab-watchdog' ? { humanConfirmed: true } : {}),
    });
    if (action === 'message_node') return runtime.message(input?.projectId, input?.nodeId, input?.text);
    if (action === 'node_files') return ensureNodeWorktree(input?.projectId, input?.nodeId);
    if (action === 'replay') return getReplay(input?.projectId, { limit: input?.limit, afterSeq: input?.afterSeq, nodeLimit: input?.nodeLimit });
    if (action === 'dashboard_get') return getDashboard(input?.projectId);
    if (action === 'dashboard_update') return updateDashboard(input?.projectId, { spec: input?.dashboardSpec ?? input?.spec });
    if (action === 'dashboard_refresh') return refreshDashboard(input?.projectId, { force: true });
    if (action === 'dashboard_chat') return chatDashboard(input?.projectId, input?.text);
    if (action === 'dashboard_layout') return updateDashboardLayout(input?.projectId, input?.layouts);
    if (action === 'transcript') return getTranscript(input?.projectId, input?.nodeId, input?.afterSeq, input?.limit);
    if (action === 'successor') return createSuccessor(input?.projectId, input?.nodeId, input);
    if (action === 'create_merge') return createMergeNode(input?.projectId, input);
    if (action === 'finish_merge') return finishMerge(input?.projectId, input?.nodeId, input);
    if (action === 'push_project') return pushProject(input?.projectId, input);
    if (action === 'approve_node') return approveProposal(input?.projectId, input?.nodeId);
    if (action === 'reject_node') return rejectProposal(input?.projectId, input?.nodeId);
    if (action === 'auto_start') return autoStart(input?.projectId);
    if (action === 'auto_stop') return autoStop(input?.projectId);
    if (action === 'auto_resume') return autoResume(input?.projectId);
    if (action === 'auto_status') return autoStatus(input?.projectId);
    if (action === 'advance_migration') return advanceMigration(input?.projectId, input ?? {}, exec);
    if (action === 'runs') return listRuns(input?.projectId, input?.limit);
    if (action === 'runs_page') { requireProject(input?.projectId); return store.pageRuns(input?.projectId, { limit: input?.limit, cursor: input?.cursor }); }
    if (action === 'run') return getRun(input?.projectId, input?.runId);
    if (action === 'chat') return projectChat(input?.projectId, input?.text);
    if (action === 'clear_chat') return clearProjectChat(input?.projectId);
    if (action === 'copilot') return openCopilot(input?.projectId, { create: input?.create === true, title: input?.title, sessionId: input?.sessionId });
    if (action === 'copilot_retune') return retuneCopilotSessions(input?.projectId);
    if (action === 'intake_read') return readIntake(input?.intakeId);
    if (action === 'intake_patch') return patchIntake(input?.intakeId, input?.values);
    if (action === 'intake_ready') return readyIntake(input?.intakeId);
    if (action === 'intake_start') return startIntake(input);
    if (action === 'intake_message') return messageIntake(input?.intakeId, input?.text);
    if (action === 'intake_confirm') return confirmIntake(input?.intakeId, {
      start: input?.start === true,
      config: input?.config,
      needs: input?.needs,
      ...(input?.cpuOnly !== undefined ? { cpuOnly: input.cpuOnly } : {}),
      ...(input?.timeboxMinutes !== undefined ? { timeboxMinutes: input.timeboxMinutes } : {}),
      ...(input?.createIfMissing === true ? { createIfMissing: true } : {}),
      ...(input?.allowNestedRepo === true ? { allowNestedRepo: true } : {}),
    });
    if (action === 'intake_discard') return discardIntake(input?.intakeId);
    if (action === 'status_facts') return statusFacts(input?.projectId);
    if (action === 'resource_status') return resourceStatus(input?.projectId, input?.nodeId ?? null);
    if (action === 'dispatch_once') return dispatchOnceAction(input?.projectId, { maxStarts: input?.limit });
    if (action === 'metrics') return metricsFor(input?.projectId);
    if (action === 'explain_node') return explainNode(input?.projectId, input?.nodeId, { window: input?.window });
    if (action === 'trace_explain') return traceExplain(input?.projectId, input?.nodeId, { window: input?.window });
    if (action === 'dag_query') return dagQuery(input?.projectId, input, exec);
    if (action === 'dag_get') return dagGetAction(input?.projectId, input, exec);
    if (action === 'dag_map') return dagMapAction(input?.projectId, input);
    if (action === 'dag_walk') return dagWalkAction(input?.projectId, input);
    if (action === 'dag_diff') return dagDiffAction(input?.projectId, input);
    if (action === 'nodes_page') return nodesPageAction(input?.projectId, input);
    if (action === 'disk_report') return diskReport(input?.projectId);
    if (action === 'disk_prune') {
      const payload = input && typeof input === 'object' ? { ...input, [DISK_PRUNE_EXEC]: exec } : { [DISK_PRUNE_EXEC]: exec };
      return diskPrune(input?.projectId, payload);
    }
    if (action === 'events_page') return eventsPageAction(input?.projectId, input);
    if (action === 'claim_review') return reviewClaimAction(input?.projectId, input, exec);
    if (action === 'release_review') return reviewReleaseAction(input?.projectId, input, exec);
    if (action === 'review_claims') return reviewClaimsAction(input?.projectId);
    if (action === 'observe') return observe(input?.projectId);
    if (action === 'watchdog_wait') return watchdogWait(input?.projectId, input, exec);
    if (action === 'watchdog_guidance') return setWatchdogGuidance(input?.projectId, input, exec);
    if (action === 'disputes') return listDisputes(input?.projectId, { limit: input?.limit, status: input?.status ?? null });
    if (action === 'dispute_open') return openDispute(input?.projectId, input, exec);
    if (action === 'arbitrate') return arbitrate(input?.projectId, input, exec);
    if (action === 'health') return health();
    if (action === 'ledger_read') return ledgerRead(input?.projectId, input?.limits);
    if (action === 'ledger_update') return ledgerUpdate(input?.projectId, input, exec);
    if (action === 'set_priority') return setNodePriority(input?.projectId, input?.nodeId, input, actor);
    if (action === 'resolve_high_review') return resolveHighReview(input?.projectId, input?.nodeId, { ...input, action: input?.decision }, exec);
    if (action === 'resident_open') return openResidentSession(input?.projectId, input, exec);
    if (action === 'resident_call') return callResidentTool(input?.projectId, input, exec);
    if (action === 'resident_close') return closeResidentSession(input?.projectId, input?.sessionId, exec);
    if (action === 'intent_submit') return submitIntent(input?.projectId, input, exec);
    if (action === 'intent_list') return listIntents(input?.projectId, { limit: input?.limit, kind: input?.kind ?? null });
    if (action === 'expert_list') return listExperts(input?.projectId, { actor: exec ? actorFromToolExecution(exec) : null });
    if (action === 'expert_recall') return recallExpertFor(input?.projectId, input?.task ?? input?.text ?? '', { limit: input?.limit, actor: exec ? actorFromToolExecution(exec) : null });
    if (action === 'expert_hire') return hireExpert(input?.projectId, input, exec);
    if (action === 'expert_invite') return inviteExpert(input?.projectId, input, exec);
    if (action === 'expert_update') return updateExpert(input?.projectId, input, exec);
    if (action === 'expert_rollback') return rollbackExpert(input?.projectId, input, exec);
    if (action === 'expert_drain') return drainExpert(input?.projectId, input, exec);
    if (action === 'expert_fire') return fireExpert(input?.projectId, input, exec);
    if (action === 'expert_create') return createExpert(input?.projectId, input, exec);
    if (action === 'expert_delete') return deleteExpert(input?.projectId, input, exec);
    if (action === 'curator_nominate') return nominateDuplicates(input?.projectId, input, exec);
    if (action === 'curator_outcome') return recordCuratorOutcome(input);
    if (action === 'curator_reset') return resetCurator();
    if (action === 'intent_withdraw') return withdrawIntent(input?.projectId, input?.intentId, input, exec);
    if (action === 'gpu_job_run') return gpuJobRunner.runGpuJob(input?.projectId, input?.nodeId, input, exec);
    if (action === 'deliver_to_main') return deliverToMain(input?.projectId, input);
    if (action === 'notify_test') return testNotification(input?.projectId, input);
    if (action === 'retention_plan') return retentionPlan(input?.projectId, input);
    throw new LabError('unknown_command', `unknown metainfer_lab action: ${String(action)}`, 400);
  }

  async function testNotification(projectId, input = {}) {
    const project = projectId ? requireProject(projectId) : { id: '_global', name: 'MetaInfer Global', config: {} };
    let validatedNotifications = null;
    if (input?.notifications !== undefined) {
      const rawN = input.notifications;
      if (!rawN || typeof rawN !== 'object' || Array.isArray(rawN)) {
        throw new LabError('bad_request', 'notifications must be an object', 400);
      }
      const allowPrivateNetwork = Boolean(
        rawN.allowPrivateNetwork === true
        || project?.config?.notifications?.allowPrivateNetwork === true
        || process.env.METAINFER_ALLOW_PRIVATE_WEBHOOKS === '1',
      );
      const webhooks = Array.isArray(rawN.webhooks) ? rawN.webhooks.slice(0, 8).map((row, idx) => {
        const url = typeof row?.url === 'string' ? row.url.trim() : '';
        const checked = validateWebhookUrl(url, { allowPrivateNetwork });
        if (!checked.ok) {
          throw new LabError('bad_request', `notifications.webhooks[${idx}].url rejected: ${checked.reason}`, 400);
        }
        const kind = typeof row?.kind === 'string' && ['auto', 'generic', 'feishu', 'dingtalk', 'wecom', 'slack'].includes(row.kind) ? row.kind : 'auto';
        const secret = typeof row?.secret === 'string' && row.secret.trim() ? row.secret.trim().slice(0, 500) : undefined;
        return { url, kind, ...(secret ? { secret } : {}) };
      }) : [];
      validatedNotifications = {
        enabled: rawN.enabled !== false,
        webhooks,
        ...(allowPrivateNetwork ? { allowPrivateNetwork: true } : {}),
      };
    }
    const targetProject = validatedNotifications
      ? { ...project, config: { ...(project.config ?? {}), notifications: validatedNotifications } }
      : project;
    if (!notifier?.sendTest) {
      return { sent: 0, skipped: 'notifier_unavailable', results: [] };
    }
    return notifier.sendTest(targetProject, { note: input?.note ?? '' });
  }

  async function health() {
    // Status is the cached coordinator snapshot. Never probe devices or perform
    // network I/O just to populate a project wizard.
    const state = cluster?.getStatus?.();
    const total = state?.pools?.gpu?.total;
    const localMachineId = typeof state?.machineId === 'string' && state.machineId.trim() ? state.machineId.trim() : null;
    const localDevicesCount = Array.isArray(state?.devices)
      ? state.devices.filter((d) => d && (!localMachineId || !d.machineId || d.machineId === localMachineId)).length
      : null;
    return {
      name: 'metainfer-research-lab',
      version,
      domain: store.domainName,
      storage: 'ready',
      diagnostics: faultSnapshot(),
      executionModes: { ...executionCapabilities(), clusterPlacementMode: cluster?.placementMode ?? 'local', clusterEnabled: cluster?.enabled === true,
        clusterGpuTotal: Number.isSafeInteger(total) ? total : null,
        clusterLocalGpuCount: Number.isSafeInteger(localDevicesCount) ? localDevicesCount : null },
      projects: store.listProjects().length,
      writes: typeof store.writeStats === 'function' ? store.writeStats() : null,
      // Metadata only: lets an open page tell whether its injected token came
      // from this Host process without sending or exposing the token itself.
      operatorIssuedAt: Number.isFinite(operatorAuthority?.issuedAt) ? operatorAuthority.issuedAt : null,
    };
  }

  return {
    name: 'metainfer-research-lab',
    version,
    domainName: store.domainName,
    health,
    verifyOperatorToken,
    listProjects,
    validateRepo,
    prepareRepo,
    gitStatus,
    installGit,
    createProject,
    deliverToMain,
    testNotification,
    getState,
    getNode,
    listNodesPage,
    submitIntent,
    listIntents,
    listDisputes,
    disputeClasses,
    openDispute,
    resolveDispute,
    reopenDispute,
    sweepDisputes,
    classBudgetReport,
    generateRetrospective,
    listRetrospectives,
    reviewClaimsAction,
    withdrawIntent,
    resolveAppeal,
    resetCurator,
    listExperts,
    recallExpertFor,
    createExpert,
    deleteExpert,
    hireExpert,
    inviteExpert,
    updateExpert,
    rollbackExpert,
    drainExpert,
    fireExpert,
    runGpuJob: (projectId, nodeId, input, exec = null) => gpuJobRunner.runGpuJob(projectId, nodeId, input, exec),
    abortNodeGpuJobs: (projectId, nodeId) => gpuJobRunner.abortNodeJobs(projectId, nodeId),
    abortAllGpuJobs: () => gpuJobRunner.abortAll(),
    gpuJobBusyDevices: () => gpuJobRunner.busyDevices(),
    rotationStatus,
    rotateExpert,
    rotateDueExperts,
    archiveDeferred,
    autoJoinCompleted,
    retentionPlan,
    nominateDuplicates,
    recordCuratorOutcome,
    changesSince,
    getEvents,
    getReplay,
    observerSnapshot,
    waitForEvents,
    escalateStalled,
    observe,
    arbitrate,
    updateProject,
    migrationStatus,
    advanceMigration,
    openResidentSession,
    callResidentTool,
    closeResidentSession,
    updateNode,
    startNode,
    retryNode,
    escalateNode,
    getModels,
    getChat,
    clearProjectChat,
    projectChat,
    createTraceTask,
    getCopilot,
    openCopilot,
    retuneCopilotSessions,
    createPrivateCopilotSession,
    getWatchdog,
    watchdogProjectIdForSession,
    startWatchdog,
    stopWatchdog,
    updateWatchdogModel,
    watchdogWait,
    setWatchdogGuidance,
    startWatchdogSupervisor,
    disposeWatchdogSupervisor,
    startIntake,
    readIntake,
    patchIntake,
    readyIntake,
    messageIntake,
    confirmIntake,
    discardIntake,
    getCluster,
    getClusterConfig,
    updateClusterConfig,
    compilePlacementPolicyForProject,
    deleteProject,
    cancelNode,
    preemptNode,
    appealPreemption,
    messageNode,
    getTranscript,
    getSessionTranscript,
    ensureNodeWorktree,
    getDashboard,
    updateDashboard,
    refreshDashboard,
    chatDashboard,
    updateDashboardLayout,
    startDashboardScheduler,
    resolveWorktreeFile,
    getExecutionEvents,
    walQuery,
    walLatest,
    nodeTraceIndex,
    nodeTraceCandidates,
    resolveNodeTrace,
    createSuccessor,
    createMergeNode,
    finishMerge,
    pushProject,
    approveProposal,
    rejectProposal,
    autoStart,
    autoStop,
    autoResume,
    autoStatus,
    listRuns,
    listRunsPage,
    getRun,
    agentTool,
    statusFacts,
    metricsFor,
    dispatchOnce: dispatchOnceAction,
    explainNode,
    traceExplain,
    dagQuery,
    dagGet: dagGetAction,
    ledgerRead,
    ledgerUpdate,
    setNodePriority,
    resolveHighReview,
    sweepHighReviews,
    metricsCollector,
    toActionable,
  };
}
