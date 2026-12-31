import { reportFault } from './observability/faults.js';
/**
 * M3 orchestrator: advisor (review board) + scheduler role runs and the manual
 * Step cycle. All LLM calls happen outside project locks; validation and node
 * creation happen inside them.
 */
import { buildQuestionTurnPrompt } from './answer-prompt.js';
import { explore } from './question-explore.js';
import { buildFormalAskPrompt, buildFormalDraftPrompt, buildFormalExplainPrompt } from './formal-prompt.js';
import { getFormalPattern, searchFormalPatterns } from './formal-patterns.js';
import { getVerificationLibrary } from './verification-library.js';
import { buildLibraryChatPrompt } from './library-prompt.js';
import { createHash, randomUUID } from 'node:crypto';
import { ROLE_PRESETS } from './role-presets.js';
import { resolveModelSelection, capControlRoleEffort, isModelInAllowlist, validateModelSelection, costOfUsage } from './models.js';
import { runnableQueue } from './kernel/runnable.js';
import { capacityOf } from './kernel/capacity.js';
import { isAutoGenerationCurrent, isAutoSpendBudgetExhausted, isAutonomousRunCurrent } from './dispatch/project-request.js';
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
  roleTimeoutSource, leadPromptParts, advisorPrompt, schedulerPrompt,
  extractLiveSessionEvents, sessionOutcome, sessionUsage,
  mergeAdvisorOutputs, blocksText, runId, cycleId,
  } from './experts/planning.js';
export {
  DEFAULT_ADVISOR_TIMEOUT_SECONDS, NODE_TIMEOUT_DEFAULTS, nodeTimeboxBounds, ROLE_PRESETS,
  ROLE_TIMEOUT_DEFAULTS, roleTimeoutMs, unreachableNodeReferences, buildSynthesizedMerge,
  } from './experts/planning.js';
import { createProposals } from './experts/proposals.js';
import { autonomousPlanningInstruction, reviewAutonomousStep } from './experts/autonomous-review.js';
import { createReviewPass } from './experts/review-pass.js';
import { createBranches } from './experts/branches.js';
import { installControlRoleToolPolicy } from './experts/role-tool-policy.js';
import { createSessionUsageRecorder } from './session-usage.js';

export function createOrchestrator({ ctx, store, git, runtime, cluster, kernel, library = null }) {
  /**
   * Review claims (QA Q9): one expert at a time may propose a successor for one
   * parent. The board is liveness state; durable claim events are written by
   * the intent log once the expert runtime lands.
   */
  const verificationLibrary = library ?? getVerificationLibrary();
  const reviewClaims = createReviewClaimBoard();
  const ledgerReader = createLedgerReader({ store });
  const controllerHandles = new Map();
  const controllerLocks = new Map();
  const roleActivations = new Map(); // sessionId -> { activation, projectId, record }
  const cycleLocks = new Map(); // projectId -> promise
  const lifetime = new AbortController();
  const disposeControlToolPolicy = installControlRoleToolPolicy({ ctx });

  function roleModel(project, role, override = null) {
    const rawSelection = resolveModelSelection(ctx, project, override ? { model: override } : null, role);
    const selection = capControlRoleEffort(project, role, rawSelection, override);
    if (selection.provider && selection.model && !isModelInAllowlist(project, selection)) {
      throw new LabError(
        'model_not_allowed',
        `model ${selection.provider}/${selection.model} is not in this project's allowlist`,
        400,
      );
    }
    return {
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
      ...(selection.profileId ? { profileId: selection.profileId } : {}),
      ...(selection.effortSource ? { effortSource: selection.effortSource } : {}),
    };
  }

  function toAgentOptions(model) {
    return {
      provider: model.provider,
      model: model.model,
      ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}),
    };
  }

  function requireProject(projectId) {
    const project = store.getProject(projectId);
    if (!project) throw new LabError('project_not_found', `unknown project: ${projectId}`, 404);
    return project;
  }

  function withProjectLockIfNeeded(projectId, fn) {
    if (store.isProjectLocked?.(projectId) === true || typeof store.withProjectLock !== 'function') {
      return fn();
    }
    return store.withProjectLock(projectId, fn);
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

  const sessionUsageRecorder = createSessionUsageRecorder({ ctx, store, commitMutations });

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
      const model = toAgentOptions(roleModel(project, 'controller'));
      let sessionId = project.controllerSessionId;
      let handle = null;
      try {
        handle = await ctx.agents.resume({ resumeSessionId: sessionId, setup, agentOptions: model });
        // DSH ≥0.2.2-rc.5 refuses children under a delegated (`origin: subagent`)
        // session resumed in a new host process: it has no active runtime owner.
        // Older builds expose no rootOf and accept the resumed handle as before.
        if (typeof ctx.subagents.rootOf === 'function') {
          try {
            ctx.subagents.rootOf(handle.agent);
          } catch (fault) {
            reportFault('orchestrator.promise:129', fault);
            try {
              await handle?.dispose?.();
            } catch (disposeFault) {
              reportFault('orchestrator.promise:134', disposeFault);
            }
            handle = null;
          }
        }
      } catch (fault) {
        reportFault('orchestrator.promise:133', fault);
        if (handle) {
          try {
            await handle.dispose?.();
          } catch (disposeFault) {
            reportFault('orchestrator.promise:141', disposeFault);
          }
        }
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

  function isAutoCycleAbortError(error) {
    return error?.code === 'auto_stopped' || error?.code === 'auto_budget_exhausted';
  }

  function assertAutoCycleActive(projectId, cycle) {
    if (!['auto', 'low_water'].includes(cycle?.trigger)) return requireProject(projectId);
    const fresh = requireProject(projectId);
    const active = cycle.autonomous
      ? !lifetime.signal.aborted && isAutonomousRunCurrent(fresh, cycle.autoGeneration)
      : isAutoGenerationCurrent(fresh, cycle.autoGeneration);
    if (!active) {
      const sameGenRunning = fresh.mode === 'auto'
        && fresh.autoState?.status !== 'off'
        && (fresh.autoState?.startedAt ?? 0) === cycle.autoGeneration;
      if (sameGenRunning && isAutoSpendBudgetExhausted(fresh)) {
        throw new LabError('auto_budget_exhausted', 'Auto spend budget is exhausted; stopping remaining planning roles.', 409);
      }
      throw new LabError('auto_stopped', 'This auto run is no longer active; stopping remaining planning roles.', 409);
    }
    return fresh;
  }

  // Cancellation and normal completion can race for one DSH handle.
  function releaseRole(entry) {
    if (entry.activation) entry.disposal ??= Promise.resolve().then(() => entry.activation.dispose());
    return entry.disposal;
  }

  function raceWithTimeout(promise, ms, makeTimeout) {
    let timer = null;
    const wrapped = Promise.resolve(promise);
    wrapped.catch(() => {});
    return Promise.race([
      wrapped,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(makeTimeout()), Math.max(1, ms));
        timer.unref?.();
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  const AUTONOMOUS_SETTLE_TIMEOUT_MS = 5_000;
  // Cold persisted readSurface scans all historical session directories on disk
  // when live-session capture is unavailable; keep disposal snappy at 5s while
  // giving the cold fallback enough headroom not to false-timeout under I/O.
  const AUTONOMOUS_USAGE_READ_TIMEOUT_MS = 20_000;

  async function runRole(project, role, cycle, promptText, schema, inputSnapshot, options = {}) {
    const currentProject = () => {
      const fresh = assertAutoCycleActive(project.id, cycle);
      if (options.isCurrent && !options.isCurrent()) throw new LabError('auto_stopped', 'Review stopped.', 409);
      return fresh;
    };
    const effectiveTimeoutRole = options.timeoutRole ?? (options.expertId === 'auto-recovery' ? 'recovery' : role);
    const resolvedTimeoutMs = Number(options.timeoutMs);
    const minRoleTimeoutMs = cycle.autonomous && Number.isFinite(resolvedTimeoutMs) && resolvedTimeoutMs > 0 ? 1_000 : 30_000;
    const timeoutMs = Math.max(
      minRoleTimeoutMs,
      Math.min(1_800_000, Number.isFinite(resolvedTimeoutMs) && resolvedTimeoutMs > 0
        ? resolvedTimeoutMs
        : roleTimeoutMs(project, effectiveTimeoutRole)),
    );
    const timeoutSource = roleTimeoutSource(project, effectiveTimeoutRole);
    const makeRunTimeout = () => new LabError(
      'run_timeout',
      `${role} run exceeded ${timeoutMs / 1000}s (role=${role}, timeoutMs=${timeoutMs}, source=${timeoutSource})`,
      504,
    );
    const controllerSignal = cycle.autonomous ? new AbortController() : null;
    const signal = controllerSignal
      ? AbortSignal.any([lifetime.signal, controllerSignal.signal])
      : lifetime.signal;
    const deadlineAt = Date.now() + timeoutMs;
    const remainingBudgetMs = () => Math.max(1, deadlineAt - Date.now());
    const boundedPreStep = (promise) => (cycle.autonomous
      ? raceWithTimeout(promise, remainingBudgetMs(), makeRunTimeout)
      : promise);
    // The Host provider validates this before an activation starts; failing
    // here names the role and prevents a malformed schema from becoming a
    // silent lead-stage skip after the branch reports have already failed.
    assertModelSchema(schema, role);
    project = currentProject();
    const controller = await boundedPreStep(ensureController(project));
    // Re-check durable project state AFTER awaiting controller creation/resume
    // so an auto.stop() or generation switch during controller prep never
    // persists a running record or launches a new activation.
    project = currentProject();
    if (cycle.autonomous && options.expertId !== 'auto-recovery') {
      promptText = autonomousPlanningInstruction(project) + '\n' + promptText;
    }
    const id = runId();
    const sessionId = newSessionId();
    const resolvedModel = options.modelOverride
      ? roleModel(project, role, options.modelOverride)
      : roleModel(project, role);
    const validatedModel = resolvedModel.provider && resolvedModel.model && ctx.llm
      ? await boundedPreStep(validateModelSelection(ctx, project, resolvedModel))
      : resolvedModel;
    project = currentProject();
    const model = {
      provider: validatedModel.provider,
      model: validatedModel.model,
      ...(validatedModel.reasoningEffort ? { reasoningEffort: validatedModel.reasoningEffort } : {}),
      ...(validatedModel.profileId ? { profileId: validatedModel.profileId } : {}),
    };
    const agentOptions = toAgentOptions(validatedModel);
    const preset = ROLE_PRESETS[role] ?? 'lab-scheduler';
    const roleBudget = ROLE_BUDGETS[role] ?? null;
    const maxQueries = Number.isFinite(Number(options.maxQueries)) ? Number(options.maxQueries) : roleBudget?.maxQueries ?? null;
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
    // Re-check durable auto state/budget right after saveRun returns (e.g. if
    // auto.stop(), generation switch, or spend exhaustion committed while
    // saveRun awaited the project lock). Settle the unactivated run record so
    // no ghost 'running' row or spurious usage remains.
    try {
      project = currentProject();
    } catch (error) {
      record.status = 'cancelled';
      record.stopReason = 'cancelled';
      record.endedAt = Date.now();
      record.durationMs = Math.max(0, record.endedAt - record.startedAt);
      record.abortSource = 'auto_stop';
      record.abortReason = error?.code ?? 'auto_stopped';
      record.aborted = true;
      record.timedOut = false;
      record.exitStopReason = null;
      record.error = error instanceof Error ? error.message : String(error);
      record.errorCode = error?.code ?? 'auto_stopped';
      record.failureCause = record.errorCode;
      try {
        await saveRun(project.id, record, `${role}/cancelled`, {
          runId: id,
          cycleId: cycle.id,
          status: 'cancelled',
          errorCode: record.errorCode,
        });
      } catch (saveFault) {
        reportFault('orchestrator.runRole:cancelPreActivation', saveFault);
      }
      throw error;
    }

    let activation;
    let result = null;
    let failure = null;
    let syntheticFailure = false;
    let childError = null;
    let childAgent = null;
    let offChildError = null;
    let offSessionDisposed = null;
    let capturedSessionEvents = null;
    let timeoutTimer = null;
    let timeoutFired = false;
    let controllerAborted = false;
    let startUnconfirmed = false;
    let stopUnconfirmed = false;
    let usageUnsettled = false;
    const entry = { activation: null, projectId: project.id, record, controllerSignal };
    let onAbort;
    try {
      // Capture committed session events in memory right before DSH detaches
      // the subagent session (dsh-subagent disposes before activation.result
      // resolves, which otherwise forces readSurface into a full persisted
      // corpus scan on disk).
      if (typeof ctx?.on === 'function') {
        try {
          offSessionDisposed = ctx.on('session/disposed', (session) => {
            if (!session || session.id !== sessionId) return;
            const events = extractLiveSessionEvents(session);
            if (events) capturedSessionEvents = events;
          });
        } catch (fault) {
          reportFault('orchestrator.runRole:sessionDisposedListener', fault);
        }
      }
      // Include an activation that has not yet returned a handle in auto.stop.
      if (controllerSignal) roleActivations.set(sessionId, entry);
      const pending = startActivation(ctx, {
        provider: 'spawn',
        label: `mirl-${role}${options.expertId ? `:${String(options.expertId).slice(0, 24)}` : ''}${options.lens ? `-${options.lens.slice(0, 20)}` : ''}/${project.id}`,
        delivery: 'caller',
        signal,
        childId: sessionId,
        request: {
          parent: controller,
          cwd: project.repo.path,
          prompt: [{ type: 'text', text: promptText }],
          agentPreset: preset,
          agentOptions,
          outputSchema: schema,
        },
      });
      const cancelled = controllerSignal ? new Promise((_, reject) => {
        onAbort = () => {
          controllerAborted = true;
          reject(new LabError('auto_stopped', 'Planning role stopped.', 409));
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }) : null;
      let runTimeoutPromise = null;
      if (cancelled) {
        let startSettled = false;
        runTimeoutPromise = new Promise((_, reject) => {
          timeoutTimer = setTimeout(() => {
            timeoutFired = true;
            controllerSignal?.abort();
            reject(makeRunTimeout());
          }, remainingBudgetMs());
          timeoutTimer.unref?.();
        });
        runTimeoutPromise.catch(() => {});
        const ready = Promise.resolve(pending).then(handle => {
          startSettled = true;
          entry.activation = handle;
          // A late result must not resurrect a role after stop or disposal.
          handle.result?.catch?.(() => {});
          if (signal.aborted) releaseRole(entry)?.catch(fault => reportFault('orchestrator.lateRole', fault));
          return handle;
        }, (err) => {
          startSettled = true;
          throw err;
        });
        ready.catch(() => {});
        try {
          activation = await Promise.race([ready, cancelled, runTimeoutPromise]);
        } catch (startErr) {
          // Only mark startUnconfirmed if startActivation never settled (timed out or
          // aborted while still pending); explicit rejection means no activation started.
          if (!startSettled && !entry.activation) startUnconfirmed = true;
          controllerSignal?.abort();
          throw startErr;
        }
        currentProject();
      } else {
        activation = entry.activation = await pending;
        roleActivations.set(sessionId, entry);
      }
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
        ...(cancelled ? [cancelled] : []),
        runTimeoutPromise ?? new Promise((_, reject) => {
          timeoutTimer = setTimeout(
            () => {
              timeoutFired = true;
              reject(makeRunTimeout());
            },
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
      if (onAbort) signal.removeEventListener('abort', onAbort);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      try {
        if (typeof offChildError === 'function') offChildError();
      } catch (fault) {
        reportFault('orchestrator.runRole:268', fault);
        // listener already detached
      }
      if (!capturedSessionEvents) {
        const liveSession = ctx.sessions?.get?.(sessionId) ?? childAgent?.session ?? null;
        const events = extractLiveSessionEvents(liveSession);
        if (events) capturedSessionEvents = events;
      }
      roleActivations.delete(sessionId);
      if (activation) {
        try {
          if (cycle.autonomous) {
            await raceWithTimeout(
              releaseRole(entry),
              AUTONOMOUS_SETTLE_TIMEOUT_MS,
              () => new LabError('autonomous_review_unsettled', `${role} dispose timed out after ${AUTONOMOUS_SETTLE_TIMEOUT_MS}ms`, 504),
            );
          } else {
            await releaseRole(entry);
          }
        } catch (fault) {
          if (cycle.autonomous && fault?.code === 'autonomous_review_unsettled') {
            stopUnconfirmed = true;
          }
          reportFault('orchestrator.runRole:275', fault);
          // already settled or bounded out
        }
      }
      try {
        if (typeof offSessionDisposed === 'function') offSessionDisposed();
      } catch (fault) {
        reportFault('orchestrator.runRole:offSessionDisposed', fault);
      }
    }

    record.endedAt = Date.now();
    record.durationMs = Math.max(0, record.endedAt - record.startedAt);
    const hostTimedOut = timeoutFired || failure?.code === 'run_timeout';
    const childTimedOut = !hostTimedOut && result?.stopReason === 'timeout';
    record.timedOut = hostTimedOut || childTimedOut;
    record.exitStopReason = result?.stopReason ?? null;
    record.abortSource = hostTimedOut
      ? 'role_timeout'
      : childTimedOut
        ? 'child_timeout'
        : (controllerAborted || failure?.code === 'auto_stopped')
          ? 'auto_stop'
          : (result && result.stopReason && result.stopReason !== 'completed')
            ? 'child'
            : 'none';
    record.abortReason = failure?.code
      ?? (result?.stopReason && result.stopReason !== 'completed' ? result.stopReason : null);
    record.aborted = record.abortSource !== 'none';
    const hasSpendBudget = (Number(project?.config?.auto?.maxTokens) || 0) > 0
      || (Number(project?.config?.auto?.maxCostUsd) || 0) > 0;
    let usageUnsettledReason = null;
    let usageSource = 'none';
    if (capturedSessionEvents) {
      const outcome = await sessionOutcome(ctx, sessionId, { events: capturedSessionEvents });
      record.usage = outcome.usage;
      usageSource = outcome.source;
      if (!childError && outcome.childError) childError = outcome.childError;
    } else if (cycle.autonomous) {
      try {
        const outcome = await raceWithTimeout(
          sessionOutcome(ctx, sessionId, { throwOnError: hasSpendBudget }),
          AUTONOMOUS_USAGE_READ_TIMEOUT_MS,
          () => new LabError('autonomous_review_unsettled', `${role} sessionUsage timed out after ${AUTONOMOUS_USAGE_READ_TIMEOUT_MS}ms`, 504),
        );
        record.usage = outcome.usage;
        usageSource = outcome.source;
        if (!childError && outcome.childError) childError = outcome.childError;
      } catch (fault) {
        usageUnsettled = true;
        usageSource = 'unavailable';
        usageUnsettledReason = fault?.code === 'autonomous_review_unsettled' ? 'usage_timeout' : 'usage_read_error';
        record.usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, turns: 0, toolCalls: 0 };
        reportFault('orchestrator.runRole:sessionUsageUnsettled', fault);
      }
    } else {
      const outcome = await sessionOutcome(ctx, sessionId);
      record.usage = outcome.usage;
      usageSource = outcome.source;
      if (!childError && outcome.childError) childError = outcome.childError;
    }
    record.usageSource = usageSource;
    const rawText = blocksText(result?.output);
    // Keep fail-closed protection for runaway activations (start/stop unconfirmed)
    // and whenever a hard spend cap (maxTokens/maxCostUsd) requires exact usage
    // accounting. When there is no spend cap and disposal succeeded, a cold disk
    // readSurface lag must not discard a completed role decision or halt the run.
    const billingSensitiveUnsettled = Boolean(usageUnsettled && hasSpendBudget);
    const unsettled = Boolean(cycle.autonomous && (startUnconfirmed || stopUnconfirmed || billingSensitiveUnsettled));
    if (usageUnsettled && !unsettled) {
      record.usageUnavailable = true;
      record.usageUnsettledReason = usageUnsettledReason ?? 'usage_timeout';
    }
    if (unsettled) {
      record.unsettledBilling = true;
      record.unsettledReason = startUnconfirmed
        ? 'start_unconfirmed'
        : stopUnconfirmed
          ? 'dispose_timeout'
          : (usageUnsettledReason ?? 'usage_timeout');
      if (!failure) {
        failure = new LabError(
          'autonomous_review_unsettled',
          `${role} did not confirm disposal or usage accounting (${record.unsettledReason}); blocking further paid actions.`,
          504,
        );
      }
      if (failure && typeof failure === 'object') failure.unsettledBilling = true;
    }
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
      record.failureCause = record.errorCode ?? record.exitStopReason ?? null;
      record.partialOutput = rawText ? rawText.slice(0, 2000) : null;
    } else {
      record.status = 'completed';
      record.stopReason = 'completed';
      record.output = parsedStructured;
      if (record.output && typeof record.output.analysis === 'string') record.analysis = record.output.analysis;
      if (!record.output) record.rawText = rawText;
    }
    if (record.usage) {
      const priced = costOfUsage(project, record.model ?? model, record.usage);
      record.costUsd = priced.usd;
      record.priced = priced.priced;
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
    if (cycle.autonomous) {
      if (record.unsettledBilling && options.expertId !== 'auto-recovery') {
        const unsettledErr = new LabError(
          'autonomous_review_unsettled',
          record.failureSummary || record.error || 'Role disposal or usage accounting unsettled; blocking further paid actions.',
          504,
        );
        unsettledErr.unsettledBilling = true;
        throw unsettledErr;
      }
      currentProject();
    }
    return { record, failure };
  }

  const { normalizeNeeds, sealParent, createChild, createRecoveryNode, applyAdvisorOutput, applySchedulerOutput } = createProposals({
  reviewClaims, requireProject, commitMutations, persistEvent, ctx, store, git, runtime, kernel,
  });

  const { hierarchyMode, hierarchySummary, sweepDueHighReviews, runHierarchyPass, runExpertPass } = createReviewPass({
  requireProject, withProjectLockIfNeeded, commitMutations, saveRun, runRole, assertAutoCycleActive,
  applyAdvisorOutput, ctx, store, cluster, kernel, ledgerReader,
  });

  /** Commit the parent's frozen version and tag it once. */

  /**
   * Round 33: consume a branch-report candidate in the same Host commit that
   * creates its node. Recording the nodeId is the cause/lineage link; no text
   * comparison is involved.
   */
  function candidateConsumptionMutation(project, meta, nodeId) {
    if (!meta?.candidateId) return null;
    const record = {
      candidateId: meta.candidateId,
      branchId: meta.candidate?.branchId ?? null,
      sourceNodeId: meta.candidate?.sourceNodeId ?? null,
      kind: meta.candidate?.kind ?? null,
      nodeId,
      runId: meta.runId ?? null,
      consumedAt: Date.now(),
    };
    return {
      op: 'project.update',
      set: { candidateConsumptions: [...(project.candidateConsumptions ?? []), record].slice(-MAX_CONSUMPTIONS) },
      eventType: 'review/candidate_consumed',
      eventData: record,
    };
  }

  /** Create a `proposed` node (confirm mode): no worktree, parent stays unfrozen. */
  async function createProposed(project, parent, spec, meta) {
    const pending = store.listNodes(project.id).filter((node) => node.status === 'proposed');
    const limit = project.config.advisor?.maxPendingProposals ?? 20;
    if (pending.length >= limit) {
      throw new LabError('max_pending_proposals', `maxPendingProposals=${limit} reached`, 409);
    }
    const now = Date.now();
    const nodeId = `n-${String(project.counters.nextNodeSeq).padStart(4, '0')}`;
    const node = {
      id: nodeId,
      projectId: project.id,
      title: spec.title,
      prompt: spec.prompt,
      promptHash: promptHash(spec.prompt),
      successCriteria: spec.successCriteria ?? '',
      status: 'proposed',
      parentId: parent.id,
      createdBy: meta.createdBy,
      createdByRunId: meta.runId ?? null,
      ...(meta.candidateId ? { candidateId: meta.candidateId } : {}),
      ...(meta.branchFromHistoricalState ? { branchFromHistoricalState: true } : {}),
      ...(spec.replacesNodeId ? { replacesNodeId: spec.replacesNodeId } : {}),
      ...(meta.reviewLevel ? { reviewLevel: meta.reviewLevel, ratifiedBy: null } : {}),
      ...(meta.pendingHighReview ? { pendingHighReview: meta.pendingHighReview, highReview: { status: 'pending', openedAt: meta.pendingHighReview.openedAt } } : {}),
      ...(meta.expected ? { expected: meta.expected, expectedBaseline: meta.expectedBaseline ?? null } : {}),
      ...(spec.model ? { model: spec.model } : {}),
      execution: executionSnapshot(spec.execution ?? resolveExecutionProfile(project, { inheritExecution: parent.execution })),
      taskType: spec.execution?.taskType ?? '',
      needs: spec.needs ?? {},
      timeboxMs: spec.timeboxMinutes * 60_000,
      anchorSessionId: newSessionId(),
      sessionId: newSessionId(),
      deadlineAt: null,
      proposal: {
        runId: meta.runId ?? null,
        rationale: meta.rationale ?? null,
        expectedInfoGain: meta.expectedInfoGain ?? null,
        ...(meta.expected ? { expected: meta.expected, expectedBaseline: meta.expectedBaseline ?? null } : {}),
        createdAt: now,
      },
      git: {
        branch: `dshex/${project.id}/${nodeId}`,
        worktreePath: path.join(project.repo.worktreeRoot, nodeId),
        baseCommit: parent.git?.headCommit ?? null,
        headCommit: null,
      },
      timestamps: { createdAt: now, lastActivityAt: null },
    };
    const counters = {
      ...project.counters,
      nextNodeSeq: (project.counters.nextNodeSeq ?? 2) + 1,
      nodes: (project.counters.nodes ?? 0) + 1,
    };
    const proposalIntent = createIntent({
      id: intentId('proposal', project.revision + 1, meta.createdBy ?? 'advisor'),
      kind: 'proposal',
      actor: { kind: 'expert', id: meta.createdBy ?? 'advisor' },
      claim: {
        action: 'propose_node',
        parentId: parent.id,
        title: node.title,
        expectedInfoGain: meta.expectedInfoGain ?? null,
        ...(meta.expected ? { expected: meta.expected } : {}),
      },
      basis: basisFor(project.revision, store.listNodes(project.id).length),
      target: { nodeId, parentId: parent.id },
      rationale: meta.rationale ?? null,
    });
    const mutations = [{
      op: 'node.create',
      node,
      counters,
      eventType: 'node/proposed',
      eventData: { title: node.title, parentId: parent.id, createdBy: node.createdBy, timeboxMinutes: spec.timeboxMinutes },
    }, intentMutation(proposalIntent)];
    const consumption = candidateConsumptionMutation(project, meta, nodeId);
    if (consumption) mutations.push(consumption);
    const result = await commitMutations(project.id, mutations, { causeId: `intent:${proposalIntent.id}` });
    if (result.ok !== true) throw new LabError(result.code ?? 'commit_failed', result.message ?? 'proposal commit failed', 500);
    return store.getNode(project.id, nodeId);
  }

  /** Create a planned child from a completed parent, commit and seal the parent. */

  /**
   * Round 33: bind a proposal to a pending branch-report candidate. The lead is
   * asked to echo candidateId. If it omits it, use node lineage (a candidate
   * whose source node is the parent or an ancestor), then the parent's branch.
   * No title/prompt text comparison is used.
   */
  function candidateForProposal(proposal, parent, nodes, pendingCandidates) {
    const explicit = typeof proposal?.candidateId === 'string' ? proposal.candidateId.trim() : '';
    if (explicit) {
      const candidate = pendingCandidates.find((row) => row.candidateId === explicit);
      if (candidate) return { candidate, explicit: true };
      // Legacy advisor passes register no candidates at all (only the
      // lead/high-review flow produces them). A model-invented id there must not
      // kill an otherwise valid proposal: fall through to the lineage/branch
      // matching below. When candidates DO exist, keep rejecting unknown ids so a
      // consumed candidate cannot be re-materialized.
      if (pendingCandidates.length > 0) return { candidate: null, explicit: true, unknown: explicit };
    }
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const parentIdsOf = (node) => (Array.isArray(node.parentIds) && node.parentIds.length > 0 ? node.parentIds : (node.parentId ? [node.parentId] : []));
    const parentNodeId = parent?.id ?? '';
    // A retry's source is the failed child, not an ancestor of the parent. Match
    // that direct failed child before falling back to lineage/branch so an
    // omitted candidateId cannot bind a retry to an unrelated branch candidate.
    const failedChildren = new Set(nodes
      .filter((node) => parentNodeId && parentIdsOf(node).includes(parentNodeId) && (node.status === 'failed' || node.status === 'cancelled'))
      .map((node) => node.id));
    const failedChildMatch = pendingCandidates.find((row) => row.sourceNodeId && failedChildren.has(row.sourceNodeId));
    if (failedChildMatch) return { candidate: failedChildMatch, explicit: false };
    const ancestry = new Set();
    const stack = [parent];
    while (stack.length > 0) {
      const cursor = stack.pop();
      if (!cursor?.id || ancestry.has(cursor.id)) continue;
      ancestry.add(cursor.id);
      const parentIds = Array.isArray(cursor.parentIds) && cursor.parentIds.length > 0
        ? cursor.parentIds
        : (cursor.parentId ? [cursor.parentId] : []);
      for (const parentId of parentIds) {
        const ancestor = byId.get(parentId);
        if (ancestor) stack.push(ancestor);
      }
    }
    const lineageMatch = pendingCandidates.find((row) => row.sourceNodeId && ancestry.has(row.sourceNodeId));
    if (lineageMatch) return { candidate: lineageMatch, explicit: false };
    const branchId = parent ? branchIdOf(parent.id, byId) : null;
    const branchMatch = pendingCandidates.find((row) => row.branchId === branchId);
    return { candidate: branchMatch ?? null, explicit: false };
  }

  /**
   * Round 36: remember a candidate the DAG structurally rejects. The block carries
   * a fingerprint of the relevant parent/source/replacement chain; it expires by
   * itself when that structure changes (for example when a live replacement
   * fails), so a changed scope can be proposed again.
   */
  async function persistCandidateBlock(projectId, candidate, code, reason, cycleId) {
    if (!candidate?.candidateId || !STRUCTURAL_REJECTION_CODES.has(code)) return;
    const project = requireProject(projectId);
    const nodes = store.listNodes(projectId);
    const structureKey = candidateStructureKey(candidate, nodes);
    const now = Date.now();
    const blocks = project.candidateBlocks && typeof project.candidateBlocks === 'object' ? { ...project.candidateBlocks } : {};
    blocks[candidate.candidateId] = {
      code,
      reason: boundedText(reason, 1000),
      structureKey,
      at: now,
      cycleId,
      branchId: candidate.branchId ?? null,
      sourceNodeId: candidate.sourceNodeId ?? null,
      kind: candidate.kind ?? null,
    };
    const trimmed = Object.fromEntries(Object.entries(blocks)
      .sort(([, a], [, b]) => Number(b?.at ?? 0) - Number(a?.at ?? 0))
      .slice(0, 1000));
    await commitMutations(projectId, [{
      op: 'project.update',
      set: { candidateBlocks: trimmed },
      eventType: 'review/candidate_blocked',
      eventData: { candidateId: candidate.candidateId, code, reason: blocks[candidate.candidateId].reason, structureKey },
    }], { causeId: `candidate-block:${candidate.candidateId}` });
  }



  // The legacy advisor cycle has been removed: every project is supervised by the
  // expert hierarchy (or resident experts). Kept as a named predicate because the
  // planner reads it in several places, but it is now unconditional.


  /**
   * B14: a pending high-review window must expire in the production tick, not
   * only when an operator remembers to call the service. The node stays
   * materialized; only its review status becomes `unreviewed`.
   */

  async function applyChiefActivation(projectId, node, output) {
    const project = requireProject(projectId);
    const decision = {
      action: output?.decision,
      reasonCode: typeof output?.reasonCode === 'string' ? output.reasonCode : null,
      verifiedEvidence: Array.isArray(output?.verifiedEvidence) ? output.verifiedEvidence : [],
      evidenceChain: Array.isArray(output?.evidenceChain) ? output.evidenceChain : (node.pendingHighReview?.evidenceChain ?? []),
    };
    const errors = validateChiefDecision(decision, store.listNodes(projectId));
    if (errors.length > 0) return { ok: false, errors };
    const now = Date.now();
    const actor = { kind: 'chief', id: 'lab-chief' };
    const provenance = highReviewResolution({
      action: decision.action,
      reasonCode: decision.reasonCode,
      rationale: output?.rationale,
      actor,
      ruleName: output?.ruleName,
      whyNotDefer: output?.whyNotDefer,
      at: now,
    });
    const next = structuredClone(node);
    next.pendingHighReview = null;
    next.highReview = {
      ...(node.highReview ?? {}),
      decision: decision.action,
      status: decision.action === 'defer' ? 'deferred' : decision.action === 'withdraw' ? 'withdrawn' : 'kept',
      resolvedAt: now,
      resolvedBy: { kind: 'chief', id: 'lab-chief' },
      resolvedByRef: provenance.resolvedBy,
      reasonCode: provenance.reasonCode,
      rationale: provenance.rationale,
      ...(provenance.rule ? { rule: provenance.rule } : {}),
      evidenceChain: decision.evidenceChain,
    };
    if (decision.action === 'defer') next.priority = { ...(next.priority ?? {}), class: 'deferred', by: 'lab-chief', reason: `high-review veto: defer (${provenance.reasonCode})`, at: now };
    if (decision.action === 'withdraw') {
      next.status = 'cancelled';
      next.cancelledAt = now;
      next.cancelledBy = actor;
      next.cancelReason = provenance.cancelReason;
      next.cancelReasonText = provenance.cancelReasonText;
    }
    if (decision.action === 'keep') next.ratifiedBy = 'lab-chief';
    await commitMutations(projectId, [{
      op: 'node.put',
      node: next,
      eventType: 'node/high_review_resolved',
      eventData: {
        decision: decision.action,
        reasonCode: provenance.reasonCode,
        rationale: provenance.rationale,
        resolvedBy: provenance.resolvedBy,
        resolvedByActor: provenance.resolvedByActor,
        ...(provenance.rule ? { rule: provenance.rule } : {}),
        ...(next.cancelReason ? { cancelReason: next.cancelReason } : {}),
      },
    }], { causeId: `high-review:${node.id}:${decision.action}`, actor });
    return { ok: true, node: next };
  }

  /**
   * B11: a real hierarchy pass. A completed/failed branch event activates L0;
   * only after the bounded BranchReports does L1 materialize; L2 is activated
   * only for a routed pending window. The old advisor pass is not used in
   * hierarchy mode, so `createdBy=lab-lead` is a real lead activation result,
   * not a label attached to an advisor run.
   */

  /**
   * P4 wiring: wake the hired experts whose triggers fired, collect their
   * answers, and route proposals through the same Host validation the advisor
   * uses. Reviewers only record a verdict; they never mutate the DAG.
   */

  /**
   * Answer at most one open question per cycle.
   *
   * Questions are the asynchronous channel from the operator to the expert agents:
   * the pass feeds the oldest (by priority, then age) open question, its anchored
   * nodes' reports and any referenced questions to an advisor role, and stores the
   * answer together with the evidence the model cited.
   */
  async function runQuestionPass(projectId, cycle) {
    const project = requireProject(projectId);
    const open = store.listQuestions(projectId, { status: 'open' })
      .slice()
      .sort((left, right) => (Number(left.priority) || 0) - (Number(right.priority) || 0) || (Number(left.at) || 0) - (Number(right.at) || 0));
    if (open.length === 0) return;
    const question = open[0];
    const anchorIds = Array.isArray(question.anchors?.nodes) ? question.anchors.nodes : [];
    const anchors = anchorIds
      .map((nodeId) => store.getNode(projectId, nodeId))
      .filter((node) => node !== undefined)
      .slice(0, 6)
      .map((node) => `- ${node.id} [${node.status}] ${node.title ?? ''}: ${String(node.report?.summary ?? node.reportText ?? '').slice(0, 400)}`);
    const refs = (Array.isArray(question.anchors?.refs) ? question.anchors.refs : [])
      .map((refId) => store.getQuestion(projectId, refId))
      .filter((ref) => ref !== undefined)
      .slice(0, 4)
      .map((ref) => `- ${ref.id}: ${ref.text}${ref.answer?.text ? ' => ' + String(ref.answer.text).slice(0, 240) : ''}`);
    const prompt = [
      'You are answering an operator question about this experiment DAG. Answer ONLY from the evidence below; if it is insufficient, say what is missing.',
      '',
      'Question: ' + question.text,
      '',
      'Anchored nodes:',
      anchors.length > 0 ? anchors.join('\n') : '(none)',
      '',
      'Referenced questions:',
      refs.length > 0 ? refs.join('\n') : '(none)',
      '',
      'Return JSON: {"answer": string (<= 600 chars), "evidence": [{"kind":"node"|"commit"|"report","ref": string,"note": string}]}',
    ].join('\n');
    const schema = {
      type: 'object',
      additionalProperties: false,
      properties: {
        answer: { type: 'string' },
        evidence: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: { kind: { type: 'string' }, ref: { type: 'string' }, note: { type: 'string' } },
            required: ['kind', 'ref'],
          },
        },
      },
      required: ['answer'],
    };
    const snapshot = buildAdvisorSnapshot(store, project);
    const { record, failure } = await runRole(project, 'advisor', cycle, prompt, schema, snapshot, { timeoutMs: 180_000 });
    if (failure !== null && failure !== undefined) return;
    const output = record?.output ?? null;
    if (output === null || typeof output !== 'object' || typeof output.answer !== 'string' || output.answer.trim() === '') return;
    await store.withWritePermit(() => store.answerQuestion(projectId, question.id, {
      text: output.answer,
      evidence: Array.isArray(output.evidence) ? output.evidence : [],
      by: 'agent:advisor',
    }));
  }

  async function runCycle(projectId, trigger, options = {}) {
    let project = requireProject(projectId);
    const cycle = {
      id: cycleId(),
      projectId,
      trigger,
      ...(['auto', 'low_water'].includes(trigger) ? {
        autoGeneration: project.autoState?.startedAt ?? 0,
        ...(project.autoState?.strategy === 'autonomous' ? { autonomous: true } : {}),
        ...(options?.decisionFollowUp ? { decisionFollowUp: options.decisionFollowUp } : {}),
      } : {}),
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

    let cycleAborted = null;
    try {
    assertAutoCycleActive(projectId, cycle);
    // --- hierarchy pass (real L0/L1/L2 activations) -------------------------
    if (hierarchyMode(project)) {
      await runHierarchyPass(projectId, cycle);
      assertAutoCycleActive(projectId, cycle);
      // P4: wake the hired experts AFTER the hierarchy pass so they see the
      // branch reports it just persisted.
      try {
        await runExpertPass(projectId, cycle);
      } catch (error) {
        if (isAutoCycleAbortError(error)) throw error;
        cycle.errors.push(`expert pass: ${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        await runQuestionPass(projectId, cycle);
      } catch (error) {
        cycle.errors.push(`question pass: ${error instanceof Error ? error.message : String(error)}`);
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
          const seenLeafHeads = new Map(completed.map((node) => [node.id, node.git?.headCommit ?? null]));
          const applied = await applyAdvisorOutput(projectId, cycle, merged, [], { seenLeafHeads });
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
        if (isAutoCycleAbortError(error)) throw error;
        cycle.errors.push(`advisor: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    }

    // --- scheduler pass -----------------------------------------------------
    project = assertAutoCycleActive(projectId, cycle);
    const schedulerNodes = store.listNodes(projectId);
    const planned = runnableQueue(schedulerNodes);
    const schedCapacity = capacityOf(project, schedulerNodes, cluster);
    if (planned.length === 0) {
      cycle.skipped.push({ stage: 'scheduler', reason: 'no runnable planned nodes' });
    } else if (!schedCapacity.canStart) {
      cycle.skipped.push({ stage: 'scheduler', reason: 'no free worker slots (maxRunningNodes reached)' });
    } else {
      // Deterministic scheduler fast-path for automatic cycles: when there is
      // only 1 runnable planned node, or every runnable node fits simultaneously
      // into free worker slots and free resource pools without contention, no
      // LLM prioritization decision exists — dispatch directly with 0 tokens.
      const isAutoTrigger = trigger === 'auto' || trigger === 'low_water';
      const maxRunning = Math.max(1, Number(project.config?.maxRunningNodes ?? 4));
      const freeSlots = Math.max(0, maxRunning - Number(schedCapacity.runningCount ?? 0));
      const clusterEnabled = cluster?.enabled === true && !['local', 'opensandbox'].includes(project.config?.executionMode);
      const allFitSimultaneously = (() => {
        if (clusterEnabled) return false;
        if (planned.length === 1) return true;
        if (planned.length > freeSlots) return false;
        const needed = {};
        for (const node of planned) {
          for (const [key, rawAmount] of Object.entries(node.needs ?? {})) {
            const amount = Number(rawAmount) || 0;
            if (amount > 0) needed[key] = (needed[key] ?? 0) + amount;
          }
        }
        return Object.entries(needed).every(([key, amount]) => Number(schedCapacity.free?.[key] ?? 0) >= amount);
      })();
      if (isAutoTrigger && allFitSimultaneously) {
        try {
          cycle.schedulerFastPath = true;
          const applied = await applySchedulerOutput(projectId, cycle, {
            analysis: 'deterministic fast-path: trivial runnable queue fits free capacity',
            starts: planned.map((node) => ({ nodeId: node.id, reason: 'no slot/resource contention' })),
          });
          cycle.startedNodeIds.push(...applied.startedNodeIds);
          cycle.skipped.push(...applied.skipped.map((row) => ({ stage: 'scheduler', ...row })));
          if (applied.rejected.length > 0) {
            cycle.skipped.push({ stage: 'scheduler', reason: `${applied.rejected.length} start(s) rejected` });
          }
        } catch (error) {
          if (isAutoCycleAbortError(error)) throw error;
          cycle.errors.push(`scheduler: ${error instanceof Error ? error.message : String(error)}`);
        }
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
          if (isAutoCycleAbortError(error)) throw error;
          cycle.errors.push(`scheduler: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    } catch (error) {
      if (!isAutoCycleAbortError(error)) throw error;
      cycleAborted = error;
      cycle.skipped.push({ stage: 'auto', reason: error.code });
    }

    // --- finish -------------------------------------------------------------
    // Acquire the project lock before reading counters so concurrent
    // tokensUsed/costUsd/nextNodeSeq increments cannot be wiped by cycle.put.
    await withProjectLockIfNeeded(projectId, async () => {
      const lockedProject = requireProject(projectId);
      cycle.endedAt = Date.now();
      const emptyPoll = isEmptyPollCycle(cycle);
      if (emptyPoll) {
        cycle.emptyPoll = true;
        cycle.budgetCounted = false;
      }
      const counters = emptyPoll
        ? undefined
        : { cycles: (Number(lockedProject.counters?.cycles) || 0) + 1 };
      await commitMutations(projectId, [{
        op: 'cycle.put',
        cycle,
        ...(counters ? { counters } : {}),
        eventType: 'cycle/finished',
        eventData: {
          created: cycle.createdNodeIds.length,
          started: cycle.startedNodeIds.length,
          errors: cycle.errors.length,
          ...(emptyPoll ? { emptyPoll: true } : {}),
        },
      }], { causeId: `cycle:${cycle.id}:finished` });
    });
    return {
      cycle,
      created: cycle.createdNodeIds,
      started: cycle.startedNodeIds,
      skipped: cycle.skipped,
      errors: cycle.errors,
    };
  }

  async function exclusively(projectId, run) {
    if (cycleLocks.has(projectId)) {
      throw new LabError('cycle_busy', 'a cycle is already running for this project', 409);
    }
    cycleLocks.set(projectId, true);
    try {
      return await run();
    } finally {
      cycleLocks.delete(projectId);
    }
  }

  function step(projectId, trigger = 'manual', options = {}) {
    return exclusively(projectId, () => runCycle(projectId, trigger, options));
  }

  // Internal Host API only. No additional tool or operator permission.
  function autonomousReview(projectId, input = {}) {
    return exclusively(projectId, async () => {
      const cycle = { id: cycleId(), trigger: 'auto', autoGeneration: input.generation, autonomous: true };
      const project = assertAutoCycleActive(projectId, cycle);
      const decision = await reviewAutonomousStep(project, store, runRole, cycle, input);
      assertAutoCycleActive(projectId, cycle);
      if (input.isCurrent && !input.isCurrent()) throw new LabError('auto_stopped', 'Review stopped.', 409);
      return decision;
    });
  }

  const { createSuccessor, approveProposal, rejectProposal, mergeTimeboxMinutes, createMergeNode } = createBranches({
  requireProject, commitMutations, normalizeNeeds, sealParent, createChild, ctx, store, kernel,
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
        entry.controllerSignal?.abort();
        const disposal = releaseRole(entry);
        if (disposal) {
          await raceWithTimeout(
            disposal,
            AUTONOMOUS_SETTLE_TIMEOUT_MS,
            () => new LabError('dispose_timeout', `cancelProjectRuns dispose timed out after ${AUTONOMOUS_SETTLE_TIMEOUT_MS}ms`, 504),
          );
        }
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
          record.durationMs = Math.max(0, record.endedAt - record.startedAt);
          record.abortSource = 'auto_stop';
          record.abortReason = 'auto_stopped';
          record.aborted = true;
          record.timedOut = false;
          record.exitStopReason = 'cancelled';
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
          record.failureCause = record.errorCode ?? 'run_cancelled';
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
    disposeControlToolPolicy();
    for (const entry of roleActivations.values()) {
      try {
        releaseRole(entry)?.catch(fault => reportFault('orchestrator.disposeRole', fault));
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

  const questionRuns = new Set();

  /**
   * Answer one question thread, out of band.
   *
   * Unlike the cycle pass this runs on demand (question.ask / question.message) so a
   * question gets an answer even when auto mode is off. The thread is sent as context,
   * which makes follow-ups real multi-turn conversations.
   */
  // -------------------------------------------------------------------------
  // Question agent: one continuable DSH child session per question. The model
  // gets a small tool surface and explores the DAG itself; the session keeps the
  // multi-turn context (cache-friendly) instead of re-sending every node.
  // -------------------------------------------------------------------------
  const questionAgentHandles = new Map();

  function questionToolDefinition(projectId) {
    const summarizeNode = (node) => {
      if (node === undefined || node === null) return null;
      const parents = Array.isArray(node.parentIds) && node.parentIds.length > 0
        ? node.parentIds : (node.parentId ? [node.parentId] : []);
      return {
        id: node.id,
        title: node.title ?? '',
        status: node.status ?? null,
        parents,
        children: store.listNodes(projectId).filter((child) => (Array.isArray(child.parentIds) ? child.parentIds : [child.parentId]).filter(Boolean).includes(node.id)).map((child) => child.id),
        headCommit: node.git?.headCommit ?? null,
        report: String(node.report?.summary ?? node.reportText ?? '').slice(0, 2000),
        error: node.error?.message ?? null,
      };
    };
    return {
      name: 'lab_explore',
      description: 'Read-only, batch-oriented exploration of the MetaInfer Research Lab DAG: nodes, clusters, commits and conversations. Prefer node_get{ids}, node_expand{ids,depth}, cluster_get{ids}, commit_get{commits}, question_get{ids} over one-id calls.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['node_get', 'node_search', 'node_expand', 'node_neighbors', 'cluster_list', 'cluster_get', 'commit_get', 'question_list', 'question_get', 'question_tree', 'question_search'],
            description: 'node_get/node_expand/cluster_get/commit_get/question_get accept batches (ids/commits); node_search and question_search are paginated.',
          },
          ids: { type: 'array', items: { type: 'string' }, description: 'Batch ids (<=50).' },
          id: { type: 'string' },
          nodeIds: { type: 'array', items: { type: 'string' } },
          clusterIds: { type: 'array', items: { type: 'string' } },
          questionIds: { type: 'array', items: { type: 'string' } },
          commits: { type: 'array', items: { type: 'string' } },
          commit: { type: 'string' },
          clusterId: { type: 'string' },
          questionId: { type: 'string' },
          text: { type: 'string' },
          query: { type: 'string' },
          status: { type: 'string' },
          tag: { type: 'string' },
          parentId: { type: 'string' },
          depth: { type: 'number', description: 'node_expand depth, 1..2.' },
          direction: { type: 'string', enum: ['both', 'up', 'down'] },
          include: { type: 'string', enum: ['summary', 'report'] },
          includeMembers: { type: 'boolean' },
          limit: { type: 'number' },
          cursor: { type: 'number' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: { result: { type: 'string' } },
          required: ['result'],
          additionalProperties: false,
        },
        render: (args, value) => [{ type: 'text', text: String(value?.result ?? JSON.stringify(value)) }],
      },
      timeoutMs: 30_000,
      async execute(args) {
        return { result: JSON.stringify(explore(store, projectId, args ?? {})) };
      },
    };
  }

  const userMessage = (text) => ({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  });

  async function ensureQuestionAgent(project, question) {
    const setup = (agentCtx) => {
      ctx.agentPresets.mount(agentCtx, 'lab-question');
      agentCtx.tools.register(questionToolDefinition(project.id));
    };
    const existingId = typeof question.agentSessionId === 'string' ? question.agentSessionId : '';
    if (existingId !== '') {
      const live = ctx.agents.get(existingId);
      if (live !== undefined) return live;
      try {
        const handle = await ctx.agents.resume({ resumeSessionId: existingId, setup, agentOptions: roleModel(project, 'advisor') });
        questionAgentHandles.set(existingId, handle);
        return handle.agent;
      } catch {
        // Fall through: start a fresh session seeded with recent history.
      }
    }
    const controller = await ensureController(project);
    const sessionId = newSessionId();
    const handle = await ctx.agents.create({
      sessionId,
      meta: {
        cwd: project.repo.path,
        origin: 'subagent',
        parentSession: project.controllerSessionId ?? controller?.sessionId,
        delegationDepth: 1,
        agentPreset: 'lab-question',
      },
      agentOptions: roleModel(project, 'advisor'),
      setup,
    });
    questionAgentHandles.set(sessionId, handle);
    await store.withWritePermit(() => store.saveQuestion(project.id, { ...question, agentSessionId: sessionId }));
    return handle.agent;
  }

  async function runTrackedPersistentTurn({ project, role, agent, fallbackSessionId = null, text, errorFallback }) {
    const startedAt = Date.now();
    const model = roleModel(project, 'advisor');
    let turnStatus = 'failed';
    try {
      await agent.whenIdle();
      const firstSeq = agent.session.seq;
      agent.followup(userMessage(text));
      const subagents = ctx.get('subagents');
      for (;;) {
        await agent.whenIdle();
        const idleSeq = agent.session.seq;
        const pending = typeof subagents?.waitForChildren === 'function' ? await subagents.waitForChildren(agent) : false;
        if (!pending && agent.status === 'idle' && agent.session.seq === idleSeq) break;
      }
      try { await ctx.sessions?.flush?.(agent.session); } catch { /* best effort */ }
      let reply = '';
      let reason = null;
      const length = agent.session.seq;
      for (let seq = firstSeq; seq < length; seq += 1) {
        const event = agent.session.eventAt(seq);
        if (event === undefined) break;
        if (event.type === 'assistant/message') {
          const joined = (event.data?.message?.content ?? []).filter((block) => block.type === 'text').map((block) => block.text).join('');
          if (joined !== '') reply = joined;
        }
        if (event.type === 'turn/end') reason = event.data?.reason ?? null;
      }
      if (reason !== null && reason !== undefined && (reason.kind === 'error' || reason.error !== undefined)) {
        throw new Error(reason.error?.message ?? reason.message ?? errorFallback);
      }
      turnStatus = 'completed';
      return { reply: reply.trim(), reason };
    } finally {
      const sid = agent?.session?.id ?? fallbackSessionId ?? null;
      if (sid) {
        await sessionUsageRecorder.recordUsage({
          projectId: project.id,
          role,
          sessionId: sid,
          session: agent?.session ?? null,
          model,
          status: turnStatus,
          startedAt,
        });
      }
    }
  }

  async function runQuestionTurn(project, question, text) {
    const agent = await ensureQuestionAgent(project, question);
    return runTrackedPersistentTurn({
      project,
      role: 'question',
      agent,
      fallbackSessionId: store.getQuestion(project.id, question.id)?.agentSessionId ?? question.agentSessionId ?? null,
      text,
      errorFallback: 'agent turn ended with an error',
    });
  }

  async function answerQuestionNow(projectId, questionId) {
    if (questionRuns.has(questionId)) return null;
    questionRuns.add(questionId);
    try {
      const project = requireProject(projectId);
      const question = store.getQuestion(projectId, questionId);
      if (question === undefined) return null;
      const messages = Array.isArray(question.messages) ? question.messages : [];
      const lastHuman = [...messages].reverse().find((message) => message.role !== 'agent');
      const override = typeof question.promptOverride === 'string' && question.promptOverride.trim() !== '' ? question.promptOverride : null;
      const turnText = override ?? buildQuestionTurnPrompt(projectId, question, lastHuman?.text ?? '');
      let reply = '';
      let reason = null;
      try {
        const result = await runQuestionTurn(project, question, turnText);
        reply = result.reply;
        reason = result.reason;
      } catch (error) {
        await store.withWritePermit(() => store.saveQuestion(projectId, {
          ...question, answerError: error instanceof Error ? error.message : String(error), updatedAt: Date.now(),
        }));
        return null;
      }
      if (reply === '') {
        await store.withWritePermit(() => store.saveQuestion(projectId, {
          ...question, answerError: `agent returned no answer (reason=${String(reason)})`, updatedAt: Date.now(),
        }));
        return null;
      }
      const answered = await store.withWritePermit(() => store.answerQuestion(projectId, questionId, { text: reply, evidence: [], by: 'agent:advisor' }));
      const threadNext = [...(Array.isArray(answered?.messages) ? answered.messages : []), {
        role: 'agent', text: reply, at: Date.now(), by: 'agent:advisor', evidence: [],
        // What this turn actually sent; the session keeps the multi-turn context.
        prompt: String(turnText).slice(0, 200_000),
        promptEdited: override !== null,
        sessionId: answered?.agentSessionId ?? null,
      }];
      const next = { ...answered, messages: threadNext, answerError: null };
      if (next.promptOverride !== undefined) delete next.promptOverride;
      await store.withWritePermit(() => store.saveQuestion(projectId, next));
      return next;
    } finally {
      questionRuns.delete(questionId);
    }
  }

  // -------------------------------------------------------------------------
  // Formal review workbench: one continuable child session per target. The
  // operator selects a target, and the agent helps draft the formal model/spec,
  // explains selected source/disassembly/formal text, and briefs review
  // decisions. It can propose drafts but can never approve.
  // -------------------------------------------------------------------------
  const formalAgentHandles = new Map();

  function formalToolDefinition(projectId, targetId) {
    const clip = (value, max) => {
      const text = String(value ?? '');
      return text.length > max ? `${text.slice(0, max)}\n…[truncated ${text.length - max} chars]` : text;
    };
    return {
      name: 'lab_formal',
      description: 'Read context and draft material for the formal review target: target/source/disasm/spec/model/requirement/messages read; checkpoints lists this target\'s linked verification points; submit writes a model/spec draft. Mining happens in the library workbench. Never approve.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['target', 'source', 'disasm', 'spec', 'model', 'requirement', 'messages', 'checkpoints', 'submit'],
          },
          kind: { type: 'string', enum: ['spec', 'model', 'risk', 'property', 'assumption', 'coverage', 'fidelity'] },
          content: { type: 'string', description: 'Complete draft text for submit.' },
          rationale: { type: 'string' },
          maxChars: { type: 'number' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: { result: { type: 'string' } },
          required: ['result'],
          additionalProperties: false,
        },
        render: (args, value) => [{ type: 'text', text: String(value?.result ?? JSON.stringify(value)) }],
      },
      timeoutMs: 30_000,
      async execute(args) {
        const action = String(args?.action ?? '');
        const current = store.getFormal(projectId, targetId);
        if (current === undefined) return { result: JSON.stringify({ error: 'target not found' }) };
        if (action === 'submit') {
          const kind = args?.kind === 'spec' ? 'spec' : (args?.kind === 'model' ? 'model' : null);
          const content = typeof args?.content === 'string' ? args.content : '';
          if (kind === null || content.trim() === '') return { result: JSON.stringify({ error: 'kind and content are required' }) };
          if (content.length > 200_000) return { result: JSON.stringify({ error: 'content too large' }) };
          const next = {
            ...current,
            [kind]: {
              text: content,
              author: 'agent',
              at: Date.now(),
              revision: (Number(current[kind]?.revision) || 0) + 1,
              rationale: typeof args?.rationale === 'string' ? args.rationale.slice(0, 4000) : '',
            },
            status: current.status === 'draft' ? 'reviewing' : current.status,
            updatedAt: Date.now(),
          };
          await store.withWritePermit(() => store.saveFormal(projectId, next));
          return { result: JSON.stringify({ ok: true, kind, revision: next[kind].revision }) };
        }
        if (action === 'checkpoints') {
          const rows = (Array.isArray(current.checkpoints) ? current.checkpoints : []).slice(-50).map((row) => ({
            id: row.id, title: row.title, status: row.status, kind: row.kind, category: row.category,
            evidence: row.evidence, suggestedObligation: row.suggestedObligation, patternId: row.patternId ?? null,
          }));
          return { result: JSON.stringify({ checkpoints: rows }) };
        }
        const maxChars = Math.max(1000, Math.min(60_000, Number.isFinite(Number(args?.maxChars)) ? Number(args.maxChars) : 30_000));
        if (action === 'target') {
          return {
            result: JSON.stringify({
              id: current.id, nodeId: current.nodeId, nodeTitle: current.nodeTitle ?? '', commit: current.commit ?? '',
              title: current.title ?? '', requirement: clip(current.requirement ?? '', 4000), status: current.status,
              checkpoints: { total: Array.isArray(current.checkpoints) ? current.checkpoints.length : 0,
                accepted: (Array.isArray(current.checkpoints) ? current.checkpoints : []).filter((row) => row.status === 'accepted').length },
              direction: current.direction ?? '',
              source: { path: current.source?.path ?? null, chars: String(current.source?.text ?? '').length },
              disasm: { path: current.disasm?.path ?? null, chars: String(current.disasm?.text ?? '').length },
              spec: { chars: String(current.spec?.text ?? '').length, revision: current.spec?.revision ?? 0, author: current.spec?.author ?? null },
              model: { chars: String(current.model?.text ?? '').length, revision: current.model?.revision ?? 0, author: current.model?.author ?? null },
            }),
          };
        }
        if (action === 'messages') {
          const messages = (Array.isArray(current.messages) ? current.messages : []).slice(-8).map((message) => ({
            role: message.role ?? 'human', kind: message.kind ?? 'ask', text: clip(message.text ?? '', 1500), pane: message.pane ?? null,
          }));
          return { result: JSON.stringify({ messages }) };
        }
        if (action === 'source') return { result: JSON.stringify({ section: 'source', path: current.source?.path ?? null, text: clip(current.source?.text ?? '', maxChars) }) };
        if (action === 'disasm') return { result: JSON.stringify({ section: 'disasm', path: current.disasm?.path ?? null, text: clip(current.disasm?.text ?? '', maxChars) }) };
        if (action === 'spec') return { result: JSON.stringify({ section: 'spec', text: clip(current.spec?.text ?? '', maxChars), revision: current.spec?.revision ?? 0, author: current.spec?.author ?? null }) };
        if (action === 'model') return { result: JSON.stringify({ section: 'model', text: clip(current.model?.text ?? '', maxChars), revision: current.model?.revision ?? 0, author: current.model?.author ?? null }) };
        if (action === 'requirement') return { result: JSON.stringify({ section: 'requirement', text: clip(current.requirement ?? '', maxChars) }) };
        return { result: JSON.stringify({ error: 'unknown action' }) };
      },
    };
  }

  async function ensureFormalAgent(project, target) {
    const setup = (agentCtx) => {
      ctx.agentPresets.mount(agentCtx, 'lab-formal');
      agentCtx.tools.register(formalToolDefinition(project.id, target.id));
    };
    const current = store.getFormal(project.id, target.id) ?? target;
    const existingId = typeof current.agentSessionId === 'string' ? current.agentSessionId : '';
    if (existingId !== '') {
      const live = ctx.agents.get(existingId);
      if (live !== undefined) return live;
      try {
        const handle = await ctx.agents.resume({ resumeSessionId: existingId, setup, agentOptions: roleModel(project, 'advisor') });
        formalAgentHandles.set(existingId, handle);
        return handle.agent;
      } catch {
        // Fall through to a fresh session; the target context is reconstructable.
      }
    }
    const controller = await ensureController(project);
    const sessionId = newSessionId();
    const handle = await ctx.agents.create({
      sessionId,
      meta: {
        cwd: project.repo.path,
        origin: 'subagent',
        parentSession: project.controllerSessionId ?? controller?.sessionId,
        delegationDepth: 1,
        agentPreset: 'lab-formal',
      },
      agentOptions: roleModel(project, 'advisor'),
      setup,
    });
    formalAgentHandles.set(sessionId, handle);
    const latest = store.getFormal(project.id, target.id) ?? current;
    await store.withWritePermit(() => store.saveFormal(project.id, { ...latest, agentSessionId: sessionId, updatedAt: Date.now() }));
    return handle.agent;
  }

  async function runFormalTurn(project, target, text) {
    const agent = await ensureFormalAgent(project, target);
    return runTrackedPersistentTurn({
      project,
      role: 'formal',
      agent,
      fallbackSessionId: store.getFormal(project.id, target.id)?.agentSessionId ?? target.agentSessionId ?? null,
      text,
      errorFallback: 'agent turn ended with an error',
    });
  }

  // -------------------------------------------------------------------------
  // Global verification-library workbench: a project-scoped chat session that
  // reads and writes the cross-project library. A target can be selected as a
  // source for one turn, but the resulting vpt-* points are library-owned.
  // -------------------------------------------------------------------------
  const libraryAgentHandles = new Map();

  function libraryToolDefinition(projectId) {
    const clip = (value, max) => {
      const text = String(value ?? '');
      return text.length > max ? `${text.slice(0, max)}\n…[truncated ${text.length - max} chars]` : text;
    };
    const targetSources = new Map();
    return {
      name: 'lab_library',
      description: 'Global verification-point library and issue-pattern tools: search_points/get_point, patterns, targets/read_target, submit_point (draft vpt-*), update_point (draft only). Never publish or attach points for the human.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['search_points', 'get_point', 'patterns', 'targets', 'read_target', 'submit_point', 'update_point'],
          },
          query: { type: 'string' },
          pointId: { type: 'string' },
          kind: { type: 'string', enum: ['risk', 'property', 'assumption', 'coverage', 'fidelity'] },
          status: { type: 'string', enum: ['draft', 'published', 'deprecated'] },
          limit: { type: 'number' },
          targetId: { type: 'string' },
          section: { type: 'string', enum: ['summary', 'source', 'disasm', 'links'] },
          sourceTargetId: { type: 'string' },
          title: { type: 'string' },
          category: { type: 'string' },
          description: { type: 'string' },
          evidence: { type: 'string' },
          obligation: { type: 'string' },
          appliesWhen: { type: 'string' },
          notAppliesWhen: { type: 'string' },
          severity: { type: 'string', enum: ['low', 'medium', 'high'] },
          confidence: { type: 'string', enum: ['low', 'medium', 'high'] },
          patternId: { type: 'string' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', properties: { result: { type: 'string' } }, required: ['result'], additionalProperties: false },
        render: (args, value) => [{ type: 'text', text: String(value?.result ?? JSON.stringify(value)) }],
      },
      timeoutMs: 30_000,
      async execute(args) {
        const action = String(args?.action ?? '');
        if (action === 'search_points') {
          const points = await verificationLibrary.searchPoints(String(args?.query ?? ''), {
            limit: Number(args?.limit) || 20,
            status: ['draft', 'published', 'deprecated'].includes(args?.status) ? args.status : '',
            kind: ['risk', 'property', 'assumption', 'coverage', 'fidelity'].includes(args?.kind) ? args.kind : '',
          });
          return { result: JSON.stringify({ points: points.map((point) => ({
            id: point.id, title: point.title, status: point.status, kind: point.kind, category: point.category,
            description: point.description, evidence: point.evidence, obligation: point.obligation,
            appliesWhen: point.appliesWhen, notAppliesWhen: point.notAppliesWhen,
            source: point.source, patternId: point.patternId ?? null, revision: point.revision,
            references: point.references,
          })) }) };
        }
        if (action === 'get_point') {
          const point = await verificationLibrary.getPoint(String(args?.pointId ?? ''));
          return { result: JSON.stringify(point === undefined ? { error: 'point not found' } : { point }) };
        }
        if (action === 'patterns') {
          const rows = searchFormalPatterns(String(args?.query ?? ''), args?.limit).map((pattern) => ({
            id: pattern.id, title: pattern.title, category: pattern.category, kind: pattern.kind,
            summary: pattern.summary, checkQuestion: pattern.checkQuestion,
            appliesWhen: pattern.appliesWhen, notAppliesWhen: pattern.notAppliesWhen,
            suggestedObligation: pattern.suggestedObligation, references: pattern.references,
          }));
          return { result: JSON.stringify({ patterns: rows }) };
        }
        if (action === 'targets') {
          const rows = store.listFormal(projectId).slice(0, 50).map((target) => ({
            id: target.id, nodeId: target.nodeId, nodeTitle: target.nodeTitle ?? '', title: target.title ?? '',
            commit: target.commit ?? '', status: target.status ?? 'draft',
            links: (Array.isArray(target.checkpoints) ? target.checkpoints : []).length,
            linksAccepted: (Array.isArray(target.checkpoints) ? target.checkpoints : []).filter((row) => row.status === 'accepted').length,
          }));
          return { result: JSON.stringify({ targets: rows }) };
        }
        if (action === 'read_target') {
          const target = store.getFormal(projectId, String(args?.targetId ?? ''));
          if (target === undefined) return { result: JSON.stringify({ error: 'target not found' }) };
          const section = String(args?.section ?? 'summary');
          if (section === 'source') return { result: JSON.stringify({ section, targetId: target.id, path: target.source?.path ?? null, text: clip(target.source?.text ?? '', 20000) }) };
          if (section === 'disasm') return { result: JSON.stringify({ section, targetId: target.id, path: target.disasm?.path ?? null, text: clip(target.disasm?.text ?? '', 20000) }) };
          if (section === 'links') {
            return { result: JSON.stringify({ section, targetId: target.id, links: (Array.isArray(target.checkpoints) ? target.checkpoints : []).slice(-50).map((row) => ({
              id: row.id, pointId: row.pointId ?? null, pointRevision: row.pointRevision ?? null, title: row.title, status: row.status, kind: row.kind,
            })) }) };
          }
          return { result: JSON.stringify({ section, targetId: target.id, title: target.title ?? '', nodeId: target.nodeId ?? '', commit: target.commit ?? '',
            requirement: clip(target.requirement ?? '', 4000), status: target.status ?? 'draft',
            source: { path: target.source?.path ?? null, chars: String(target.source?.text ?? '').length },
            disasm: { path: target.disasm?.path ?? null, chars: String(target.disasm?.text ?? '').length } }) };
        }
        if (action === 'submit_point') {
          const title = String(args?.title ?? '').trim().slice(0, 300);
          const evidence = String(args?.evidence ?? '').trim().slice(0, 6000);
          if (title === '' || evidence === '') return { result: JSON.stringify({ error: 'title and evidence are required' }) };
          const pattern = typeof args?.patternId === 'string' && args.patternId !== '' ? getFormalPattern(args.patternId) : undefined;
          const sourceTargetId = String(args?.sourceTargetId ?? '');
          let source = null;
          if (sourceTargetId !== '') {
            const sourceTarget = store.getFormal(projectId, sourceTargetId);
            if (sourceTarget === undefined) return { result: JSON.stringify({ error: 'source target not found' }) };
            source = {
              projectId, targetId: sourceTarget.id, nodeId: sourceTarget.nodeId ?? null, commit: sourceTarget.commit ?? null,
              path: sourceTarget.source?.path ?? null, at: Date.now(),
            };
          }
          try {
            const point = await verificationLibrary.createPoint({
              title,
              category: String(args?.category ?? pattern?.category ?? 'general').slice(0, 80),
              kind: ['risk', 'property', 'assumption', 'coverage', 'fidelity'].includes(args?.kind) ? args.kind : (pattern?.kind ?? 'risk'),
              description: String(args?.description ?? pattern?.summary ?? '').slice(0, 4000),
              evidence,
              obligation: String(args?.obligation ?? pattern?.suggestedObligation ?? '').slice(0, 4000),
              appliesWhen: String(args?.appliesWhen ?? pattern?.appliesWhen ?? '').slice(0, 2000),
              notAppliesWhen: String(args?.notAppliesWhen ?? pattern?.notAppliesWhen ?? '').slice(0, 2000),
              severity: ['low', 'medium', 'high'].includes(args?.severity) ? args.severity : (pattern?.severityHint ?? 'medium'),
              confidence: ['low', 'medium', 'high'].includes(args?.confidence) ? args.confidence : 'medium',
              patternId: pattern?.id ?? null,
              patternTitle: pattern?.title ?? '',
              references: Array.isArray(pattern?.references) ? pattern.references : [],
            }, { by: 'agent', source });
            return { result: JSON.stringify({ ok: true, id: point.id, status: point.status, revision: point.revision }) };
          } catch (error) {
            return { result: JSON.stringify({ error: error instanceof Error ? error.message : String(error), duplicate: error?.code === 'point_duplicate', pointId: error?.pointId ?? null }) };
          }
        }
        if (action === 'update_point') {
          const point = await verificationLibrary.getPoint(String(args?.pointId ?? ''));
          if (point === undefined) return { result: JSON.stringify({ error: 'point not found' }) };
          if (point.status !== 'draft') return { result: JSON.stringify({ error: 'only draft points can be edited; ask the human to move it back to draft' }) };
          const pattern = typeof args?.patternId === 'string' && args.patternId !== '' ? getFormalPattern(args.patternId) : undefined;
          const patch = {};
          for (const [field, max] of [['title', 300], ['category', 80], ['description', 4000], ['evidence', 6000], ['obligation', 4000], ['appliesWhen', 2000], ['notAppliesWhen', 2000]]) {
            if (typeof args?.[field] === 'string') patch[field] = args[field].slice(0, max);
          }
          if (['risk', 'property', 'assumption', 'coverage', 'fidelity'].includes(args?.kind)) patch.kind = args.kind;
          else if (pattern !== undefined) patch.kind = pattern.kind;
          if (['low', 'medium', 'high'].includes(args?.severity)) patch.severity = args.severity;
          if (['low', 'medium', 'high'].includes(args?.confidence)) patch.confidence = args.confidence;
          if (pattern !== undefined) {
            patch.patternId = pattern.id;
            patch.patternTitle = pattern.title;
            patch.references = pattern.references;
            if (patch.category === undefined) patch.category = pattern.category;
            if (patch.description === undefined) patch.description = pattern.summary;
            if (patch.obligation === undefined) patch.obligation = pattern.suggestedObligation;
            if (patch.appliesWhen === undefined) patch.appliesWhen = pattern.appliesWhen;
            if (patch.notAppliesWhen === undefined) patch.notAppliesWhen = pattern.notAppliesWhen;
          }
          try {
            const nextPoint = await verificationLibrary.updatePoint(point.id, patch, { by: 'agent' });
            return { result: JSON.stringify({ ok: true, id: nextPoint.id, revision: nextPoint.revision, title: nextPoint.title }) };
          } catch (error) {
            return { result: JSON.stringify({ error: error instanceof Error ? error.message : String(error) }) };
          }
        }
        return { result: JSON.stringify({ error: 'unknown action' }) };
      },
    };
  }

  async function ensureLibraryAgent(project, chat) {
    const setup = (agentCtx) => {
      ctx.agentPresets.mount(agentCtx, 'lab-library');
      agentCtx.tools.register(libraryToolDefinition(project.id));
    };
    const current = await verificationLibrary.getChat(project.id);
    const existingId = typeof current.sessionId === 'string' ? current.sessionId : (typeof chat?.sessionId === 'string' ? chat.sessionId : '');
    if (existingId !== '') {
      const live = ctx.agents.get(existingId);
      if (live !== undefined) return live;
      try {
        const handle = await ctx.agents.resume({ resumeSessionId: existingId, setup, agentOptions: roleModel(project, 'advisor') });
        libraryAgentHandles.set(existingId, handle);
        return handle.agent;
      } catch { /* fall through to a fresh session */ }
    }
    const controller = await ensureController(project);
    const sessionId = newSessionId();
    const handle = await ctx.agents.create({
      sessionId,
      meta: {
        cwd: project.repo.path, origin: 'subagent',
        parentSession: project.controllerSessionId ?? controller?.sessionId,
        delegationDepth: 1, agentPreset: 'lab-library',
      },
      agentOptions: roleModel(project, 'advisor'),
      setup,
    });
    libraryAgentHandles.set(sessionId, handle);
    const latest = await verificationLibrary.getChat(project.id);
    await verificationLibrary.saveChat(project.id, { ...latest, sessionId });
    return handle.agent;
  }

  async function runLibraryTurn(project, chat, text) {
    const agent = await ensureLibraryAgent(project, chat);
    return runTrackedPersistentTurn({
      project,
      role: 'library',
      agent,
      fallbackSessionId: chat?.sessionId ?? null,
      text,
      errorFallback: 'library agent turn ended with an error',
    });
  }

  async function libraryChat(projectId, payload = {}) {
    const project = requireProject(projectId);
    const chat = await verificationLibrary.getChat(project.id);
    const prompt = buildLibraryChatPrompt({
      project,
      text: payload?.text ?? '',
      sourceTargetId: payload?.sourceTargetId ?? (chat.sourceTargetId ?? ''),
    });
    const result = await runLibraryTurn(project, chat, prompt);
    return { reply: result.reply, reason: result.reason };
  }

  async function formalDraft(projectId, targetId) {
    const project = requireProject(projectId);
    const target = store.getFormal(projectId, targetId);
    if (target === undefined) throw new LabError('not_found', 'formal target not found', 404);
    const result = await runFormalTurn(project, target, buildFormalDraftPrompt(target));
    return { reply: result.reply, reason: result.reason };
  }

  async function formalExplain(projectId, targetId, payload = {}) {
    const project = requireProject(projectId);
    const target = store.getFormal(projectId, targetId);
    if (target === undefined) throw new LabError('not_found', 'formal target not found', 404);
    const prompt = payload?.mode === 'ask'
      ? buildFormalAskPrompt(target, payload?.question ?? '')
      : buildFormalExplainPrompt(target, payload);
    const result = await runFormalTurn(project, target, prompt);
    return { reply: result.reply, reason: result.reason };
  }

  async function formalAsk(projectId, targetId, text) {
    return formalExplain(projectId, targetId, { mode: 'ask', question: String(text ?? '') });
  }

  return {
    step,
    autonomousReview,
    createRecoveryNode,
    answerQuestionNow,
    formalDraft,
    formalExplain,
    formalAsk,
    libraryChat,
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

/**
 * True when a real orchestrator cycle completed with zero node mutations and
 * zero fresh LLM/role activations (e.g. a deterministic `noop` or
 * `candidate_blocked` poll while waiting for running work). Returns `false`
 * when `cycle` is absent so minimal unit-test mocks stay unaffected.
 */
export function isEmptyPollCycle(cycle) {
  if (!cycle || typeof cycle !== 'object') return false;
  if (cycle.emptyPoll === true) return true;
  if (Array.isArray(cycle.createdNodeIds) && cycle.createdNodeIds.length > 0) return false;
  if (Array.isArray(cycle.startedNodeIds) && cycle.startedNodeIds.length > 0) return false;
  const hasFreshBranchRun = (Array.isArray(cycle.branchReports) && cycle.branchReports.length > 0)
    || (Array.isArray(cycle.hierarchy?.branchRuns) && cycle.hierarchy.branchRuns.some((row) => row && !row.stored && row.runId));
  const hasLeadRun = Boolean(cycle.leadRunId) || Boolean(cycle.lead?.runId) || Boolean(cycle.leadFailure);
  const hasAdvisorRun = Boolean(cycle.advisorRunId) || (Array.isArray(cycle.advisorRunIds) && cycle.advisorRunIds.length > 0);
  const hasSchedulerRun = Boolean(cycle.schedulerRunId);
  const hasChiefRun = Array.isArray(cycle.chiefRunIds) && cycle.chiefRunIds.length > 0;
  const hasExpertRun = Array.isArray(cycle.expertActivations) && cycle.expertActivations.some((row) => row?.runId);
  const hasSwept = Array.isArray(cycle.highReviewSwept) && cycle.highReviewSwept.length > 0;
  if (hasFreshBranchRun || hasLeadRun || hasAdvisorRun || hasSchedulerRun || hasChiefRun || hasExpertRun || hasSwept) {
    return false;
  }
  return Boolean(cycle.id && (cycle.hierarchy || Array.isArray(cycle.skipped) || Number.isFinite(cycle.startedAt)));
}

export { ADVISOR_SCHEMA, SCHEDULER_SCHEMA, CHIEF_SCHEMA, advisorPrompt, schedulerPrompt, mergeAdvisorOutputs, leadPromptParts };


/** 5.3.8: bounded advisor wall-clock budget in ms; default is the measured 240 s. */
export function advisorTimeoutMs(project) {
  return roleTimeoutMs(project, 'advisor');
}
