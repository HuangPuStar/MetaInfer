/**
 * M2 runtime: one worker activation per node, per-node anchor Agent, worktree
 * lifecycle, deterministic timeout watchdog + process reaper, follow-up messages.
 *
 * The runtime owns session/agent handles (memory only); durable node state lives in
 * the ProjectStore. Killing on timeout is plain Host code — never an Agent.
 */
import { LabError } from './git-engine.js';
import { resolveModelSelection, validateModelSelection } from './models.js';
import { validateExecutionDemand } from './execution.js';
import { isAutoGenerationCurrent } from './dispatch/project-request.js';
import { isDispatchableClass } from './kernel/priority.js';
import { isSandboxNode as needsSandbox } from './gc.js';
import { installControlRoleToolPolicy } from './experts/role-tool-policy.js';
import { ACTIVITY_EVENT_TYPES, ACTIVITY_WRITE_INTERVAL_MS, DEFAULT_EXPERIMENT_STALL_MS, MERGE_STALL_MS, blocksText,
  experimentAttemptStalled, isTurnActivityEvent, mergeAttemptStalled, turnIdOf } from './runtime/activity.js';
import { deliverWorkerStepWarning } from './runtime/worker-guards.js';
import { attemptKey as keyOf, scopeOf as hostScope, sameOwner, deadlinePassed, lifecycleFault } from './runtime/attempt-lifecycle.js';
import { createHostLaunch } from './runtime/launch-lifecycle.js';
import { createHostTerminal } from './runtime/host-terminal.js';
import { DEFAULT_GPU_JOB_SETTLE_WAIT_MS } from './runtime/gpu-job-exec.js';
import { createMergeLifecycle } from './runtime/merge-lifecycle.js';
import { createReservationLifecycle } from './runtime/reservation-lifecycle.js';
import { createRetryLifecycle } from './runtime/retry-lifecycle.js';
import { createHostRecovery } from './runtime/host-recovery.js';

export {
  ACTIVITY_EVENT_TYPES,
  ACTIVITY_WRITE_INTERVAL_MS,
  DEFAULT_EXPERIMENT_STALL_MS,
  MERGE_STALL_MS,
  experimentAttemptStalled,
  isTurnActivityEvent,
  mergeAttemptStalled,
  turnIdOf,
};

/** JSON schema accepted by DSH's structured-output tool (supported subset only). */
export const NODE_REPORT_SCHEMA = {
  type: 'object',
  properties: {
    // Source limit (B26/D16): the report is durable, so bound the summary at
    // write time. Detail belongs in changes/metrics/reproduce, not one blob.
    // Length is enforced by normalizeNodeReport, not by the schema: the DSH
    // structured-output subset rejects minLength/maxLength keywords outright.
    summary: { type: 'string' },
    changes: { type: 'array', items: { type: 'string' } },
    metrics: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          value: { type: 'string' },
          unit: { type: 'string' },
        },
        required: ['name', 'value'],
        additionalProperties: false,
      },
    },
    reproduce: { type: 'array', items: { type: 'string' } },
    success: { type: 'boolean' },
    blockers: { type: 'array', items: { type: 'string' } },
    next: { type: 'array', items: { type: 'string' } },
    risks: { type: 'array', items: { type: 'string' } },
    // Disk policy contract: every produced artifact is declared with its size so
    // the Host can flag oversized outputs instead of discovering them at commit time.
    artifacts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          sizeBytes: { type: 'number' },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
  },
  required: ['summary', 'changes', 'metrics', 'reproduce', 'success', 'blockers', 'next', 'risks'],
  additionalProperties: false,
};


/** Report field bounds: durable records must not grow without a source limit. */
export const REPORT_LIMITS = Object.freeze({
  summary: 1_200,
  headline: 300,
  listItems: 200,
  listItemChars: 2_000,
});

/**
 * Normalise a structured report before it is persisted.
 *
 * The JSON schema rejects an over-long summary, but remote/external execution
 * drivers do not go through DSH's structured-output validator, so the Host
 * enforces the same bound here. `headline` is derived by the Host (never by the
 * model) and is the only field the state index keeps.
 */
export function normalizeNodeReport(report) {
  if (report === null || typeof report !== 'object' || Array.isArray(report)) return null;
  const summary = typeof report.summary === 'string' ? report.summary.trim().slice(0, REPORT_LIMITS.summary) : '';
  if (!summary) return null;
  const clampList = (value) => (Array.isArray(value)
    ? value
      .filter((item) => typeof item === 'string' && item.trim())
      .slice(0, REPORT_LIMITS.listItems)
      .map((item) => item.trim().slice(0, REPORT_LIMITS.listItemChars))
    : []);
  const metrics = Array.isArray(report.metrics)
    ? report.metrics
      .filter((item) => item && typeof item === 'object' && typeof item.name === 'string')
      .slice(0, REPORT_LIMITS.listItems)
      .map((item) => ({ name: String(item.name).slice(0, 120), value: String(item.value ?? '').slice(0, 200), unit: String(item.unit ?? '').slice(0, 40) }))
    : [];
  const headline = typeof report.headline === 'string' && report.headline.trim()
    ? report.headline.trim().slice(0, REPORT_LIMITS.headline)
    : summary.slice(0, REPORT_LIMITS.headline);
  const artifacts = Array.isArray(report.artifacts)
    ? report.artifacts
      .filter((item) => item && typeof item === 'object' && typeof item.path === 'string' && item.path.trim())
      .slice(0, 50)
      .map((item) => ({
        path: String(item.path).trim().slice(0, 300),
        sizeBytes: Number.isFinite(Number(item.sizeBytes)) ? Math.max(0, Math.trunc(Number(item.sizeBytes))) : null,
      }))
    : [];
  return {
    artifacts,
    summary,
    headline,
    changes: clampList(report.changes),
    metrics,
    reproduce: clampList(report.reproduce),
    success: report.success === true,
    blockers: clampList(report.blockers),
    next: clampList(report.next),
    risks: clampList(report.risks),
  };
}

/** All production starts, retries, scheduled work and continuations use one admission service. */
export function createRuntime({ ctx, store, git, onTerminated, cluster, kernel, sandboxFactory, sandboxBackend, hostAdmission }) {
  if (!kernel?.executor || !['request', 'verify', 'beforeEffects', 'release', 'finalize'].every(k => typeof hostAdmission?.[k] === 'function')) {
    throw new LabError('host_admission_required', 'Runtime requires kernel and HostAdmission; no unmetered execution fallback.', 503);
  }
  const active = new Map(); // key -> entry
  const deadlines = new Map(); // key -> epoch ms
  const pendingFollowUps = new Map(); // sessionId -> pending record
  const anchorHandles = new Map(); // sessionId -> AgentHandle
  const lifetime = new AbortController();
  const disposeControlToolPolicy = installControlRoleToolPolicy({ ctx });
  let gpuJobRunner = null;
  function attachGpuJobRunner(runner) {
    gpuJobRunner = runner ?? null;
  }
  const hostCopy = structuredClone;
  const sandboxAdmission = {
    request: hostAdmission.request, verify: hostAdmission.verify, beforeEffects: hostAdmission.beforeEffects,
    release: (pid, lease) => hostAdmission.release(pid, lease.nodeId, lease),
    finalize: (pid, nid) => hostAdmission.finalize(pid, nid),
  };
  const sandboxRuntime = sandboxFactory ? sandboxFactory({ ctx, store, kernel, git,
    backend: sandboxBackend, admission: sandboxAdmission, onTerminated,
    getGpuJobRunner: () => gpuJobRunner,
    worker: { select: (project, node) => resolveNodeSelection(project, node, 'worker'),
      options: selectionToAgentOptions, schema: NODE_REPORT_SCHEMA, normalize: normalizeNodeReport,
      anchor: ensureAnchor, releaseAnchor: disposeAnchor, usage: sessionUsage } }) : null;

  const deps = { ctx, store, kernel, git, active, hostAdmission, cluster, lifetime, deadlines, onTerminated,
    hostChange, hostLive, hostNode, hostResult, requireProject, requireNode, hostCleanupEntry, hostDisposeHandles,
    recordActivity };
  const { retry, hostAutoUpgrade, hasPendingAutoRetry } = createRetryLifecycle({ ...deps, start, needsSandbox });
  const { hostFinish, hostEnd } = createHostTerminal({ ...deps, normalizeNodeReport, sessionUsage, hostAutoUpgrade,
    verifyManagedMergeWorktree: (...args) => merge.verifyManagedMergeWorktree(...args),
    getGpuJobRunner: () => gpuJobRunner });
  const merge = createMergeLifecycle({ ...deps, hostFinish, sessionUsage });
  const { hostStart, releaseClusterLeaseHold } = createHostLaunch({ ...deps, ...merge, hostFinish, hostEnd,
    ensureAnchor, NODE_REPORT_SCHEMA, resolveNodeSelection, selectionToAgentOptions });
  const { sweepGhostAttempts, sweepLeaseTtl, cancelGhost } = createHostRecovery({ ...deps, hostAutoUpgrade, hostEnd, getGpuJobRunner: () => gpuJobRunner });
  const { extendTimebox, canExtendTimebox, shrinkNeeds, requeueWithNeeds } = createReservationLifecycle({ ...deps, hostEnd });

  function sandboxLane() {
    if (!sandboxRuntime) throw new LabError('sandbox_unavailable', 'Sandbox execution is not connected; do not run this node locally.', 409);
    return sandboxRuntime;
  }
  function rejectSandboxOperation(node, action) {
    if (needsSandbox(node)) throw new LabError('sandbox_not_supported', `Sandbox ${action} is not supported; use an explicitly isolated successor after cleanup.`, 409);
  }
  function hostNode(entry, released = false) {
    const node = hostCopy(requireNode(entry.projectId, entry.nodeId));
    if (needsSandbox(node) || !sameOwner(node, entry.owner, released)) {
      throw new LabError('host_budget_held', 'Host admission owner changed', 409);
    }
    return node;
  }
  function hostLive(entry) {
    const node = hostNode(entry);
    if (node.status !== 'running' || !['preparing', 'running', 'idle', 'finishing'].includes(entry.phase)) {
      throw new LabError('host_budget_held', 'Host attempt is no longer executable', 409);
    }
    if (!Number.isFinite(node.deadlineAt) || deadlinePassed(node, entry.node?.deadlineAt, Date.now())) throw new LabError('host_deadline', 'Host admission deadline elapsed', 409);
    return node;
  }
  function hostResult(entry, status, code) {
    return { node: hostCopy(requireNode(entry.projectId, entry.nodeId)), revision: requireProject(entry.projectId).revision,
      startOutcome: { status, attempt: entry.owner.currentAttempt, sessionId: entry.owner.sessionId ?? null,
        ...(status === 'held' ? { retryable: false, code } : {}) } };
  }
  async function hostChange(entry, eventType, change, options = {}) {
    if (entry.shrinking) {
      try { await entry.shrinking; } catch (error) { lifecycleFault('shrink', error, entry); }
    }
    const priorStatus = hostNode(entry).status, phase = entry.phase;
    let written;
    await store.withProjectLock(entry.projectId, async () => {
      await kernel.executor.ensureRecoveredLocked?.(entry.projectId);
      const project = hostCopy(requireProject(entry.projectId)), node = hostNode(entry);
      if (node.status !== priorStatus || entry.phase !== phase) throw new LabError('host_budget_held', 'Host lifecycle changed while waiting for the project lock', 409);
      if (Number.isInteger(options.expectedRevision) && options.expectedRevision !== project.revision) throw new LabError('stale_basis', 'project revision changed since authorization', 409);
      const basis = node.rev ?? 0;
      const hadRetro = Boolean(node.predictionRetro);
      change(node, project);
      written = hostCopy(node);
      const mutations = [{ op: 'node.put', nodeId: node.id, node, eventType, ...(options.data ? { eventData: options.data } : {}) }];
      if (options.cleaned) mutations.push({ op: 'event.record', nodeId: node.id, type: 'node/host_budget_cleaned', eventType: 'node/host_budget_cleaned', data: node.hostBudgetCleanup });
      if (!hadRetro && node.predictionRetro) mutations.push({ op: 'event.record', nodeId: node.id, type: 'retro/opened', eventType: 'retro/opened', data: node.predictionRetro });
      const result = await store.withWritePermit(() => kernel.executor.commitLocked(entry.projectId, {
        actor: { kind: 'system', id: 'host-runtime' }, expectedProjectRevision: project.revision, basis, mutations, ...(options.causeId ? { causeId: options.causeId } : {}),
      }));
      if (result.ok !== true) throw new LabError(result.code ?? 'commit_failed', result.message ?? 'Host runtime commit failed', 409);
    });
    return written;
  }
  async function boundedCall(fn, label, entry, timeoutMs = 5_000) {
    if (typeof fn !== 'function') return { ok: true };
    let timer;
    let timedOut = false;
    try {
      await Promise.race([
        Promise.resolve().then(() => fn()),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new Error(`${label} timed out after ${timeoutMs}ms`));
          }, timeoutMs);
          timer.unref?.();
        }),
      ]);
      return { ok: true };
    } catch (error) {
      lifecycleFault(label, error, entry);
      return { ok: false, error, timedOut };
    } finally {
      clearTimeout(timer);
    }
  }
  async function hostDisposeHandles(entry, { requireStopConfirmation = false } = {}) {
    const requirePendingWait = requireStopConfirmation
      && (entry.rawAdmissionLease?.broker === 'cluster' || Boolean(entry.rawAdmissionLease?.devicePolicy));
    if (requirePendingWait && entry.activationPending) {
      const pendingOutcome = await boundedCall(
        async () => {
          try { await entry.activationPending; } catch { /* startActivation itself failed; no live handle */ }
        },
        'await-activation-start',
        entry,
        5_000,
      );
      if (!pendingOutcome.ok) {
        return { confirmed: false, error: pendingOutcome.error, timedOut: pendingOutcome.timedOut };
      }
    }
    const activation = entry.activation;
    if (activation?.dispose) {
      const disposeBudgetMs = Math.max(DEFAULT_GPU_JOB_SETTLE_WAIT_MS, Number(gpuJobRunner?.settleWaitMs) || 0);
      const res = await boundedCall(() => activation.dispose(), 'dispose-activation', entry, disposeBudgetMs);
      if (!res.ok && !entry.activationSettled) {
        // Yield once so a synchronous activation.result settlement emitted right before dispose() threw is observed.
        await new Promise((resolve) => setImmediate(resolve));
      }
      if (!res.ok && requireStopConfirmation && !entry.activationSettled) {
        return { confirmed: false, error: res.error, timedOut: res.timedOut };
      }
    }
    entry.activation = null;
    if (entry.wipTimer) { clearInterval(entry.wipTimer); entry.wipTimer = null; }
    if (entry.stallTimer) { clearInterval(entry.stallTimer); entry.stallTimer = null; }
    if (entry.owner?.sessionId) pendingFollowUps.delete(entry.owner.sessionId);
    await boundedCall(() => disposeAnchor({ anchorSessionId: entry.owner.anchorSessionId }), 'dispose-anchor', entry, 5_000);
    return { confirmed: true };
  }
  async function hostCleanupEntry(entry) {
    const key = keyOf(entry.projectId, entry.nodeId);
    try {
      await hostDisposeHandles(entry);
    } catch (error) {
      lifecycleFault('dispose-handles', error, entry);
    } finally {
      releaseClusterLeaseHold(entry);
      if (active.get(key) === entry) {
        active.delete(key);
        deadlines.delete(key);
        timeoutBackoffUntil.delete(key);
        activityWrites.delete(key);
        leaseRenewedAt.delete(key);
      }
    }
  }
  function roleModel(project, role) {
    const selection = resolveModelSelection(ctx, project, null, role);
    return {
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
    };
  }

  function selectionToAgentOptions(selection) {
    return {
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
    };
  }

  /** Resolve + validate the effective model for one node/role. */
  async function resolveNodeSelection(project, node, role) {
    const selection = resolveModelSelection(ctx, project, node, role);
    return validateModelSelection(ctx, project, selection);
  }

  function requireProject(projectId) {
    const project = store.getProject(projectId);
    if (!project) throw new LabError('project_not_found', `unknown project: ${projectId}`, 404);
    return project;
  }

  function requireNode(projectId, nodeId) {
    const node = store.getNode(projectId, nodeId);
    if (!node) throw new LabError('node_not_found', `unknown node: ${nodeId}`, 404);
    return node;
  }

  async function ensureAnchor(project, node) {
    const existing = ctx.agents.get(node.anchorSessionId);
    if (existing) return existing;
    const model = roleModel(project, 'controller');
    try {
      const handle = await ctx.agents.create({
        sessionId: node.anchorSessionId,
        // DSH >= 0.2.2-rc.5 refuses to parent children under a session marked origin:'subagent'
        // once this host process no longer owns that session. An anchor only has to be a
        // durable private parent, so create it as its own root instead.
        meta: { cwd: node.git.worktreePath, agentPreset: 'lab-controller' },
        agentOptions: model,
        setup: async (agentCtx) => {
          await ctx.agentPresets.mount(agentCtx, 'lab-controller');
        },
      });
      anchorHandles.set(node.anchorSessionId, handle);
      return handle.agent;
    } catch (error) {
      // A previous attempt may already have created this anchor session and then
      // dropped the handle when it failed: `get()` finds nothing in memory while
      // the session still exists on disk. Resume it instead of stranding the node.
      if (!/already exists/i.test(String(error?.message ?? error))) throw error;
      return resumeAnchor(project, node);
    }
  }

  async function resumeAnchor(project, node) {
    const existing = ctx.agents.get(node.anchorSessionId);
    if (existing) return existing;
    const handle = await ctx.agents.resume({
      resumeSessionId: node.anchorSessionId,
      setup: async (agentCtx) => {
        await ctx.agentPresets.mount(agentCtx, 'lab-controller');
      },
    });
    anchorHandles.set(node.anchorSessionId, handle);
    void project;
    return handle.agent;
  }

  async function disposeAnchor(node) {
    const handle = anchorHandles.get(node.anchorSessionId);
    if (!handle) return;
    anchorHandles.delete(node.anchorSessionId);
    try {
      await handle.dispose();
    } catch (error) { lifecycleFault('dispose-anchor', error, node); }
  }

  function followUpPrompt(node, text, { keepStructuredOutput = false } = {}) {
    return [
      `Additional instruction for node ${node.id} "${node.title}":`,
      text,
      '',
      keepStructuredOutput
        ? 'Work only inside the current worktree, do not run git write commands, and still conclude the run by submitting your final report through structured_output.'
        : 'Work only inside the current worktree, do not run git write commands, and finish with a short plain-text summary of what changed and what you observed. Do not call structured_output.',
    ].join('\n');
  }

  function rejectGpuJobOperation(node, action) {
    if (node?.kind === 'gpu_job') {
      throw new LabError('unsupported', `GPU job child nodes do not support ${action}; manage them through their parent experiment node or cancel them directly.`, 409);
    }
  }
  async function start(projectId, nodeId, options = {}) {
    const preProject = requireProject(projectId);
    const preNode = requireNode(projectId, nodeId);
    rejectGpuJobOperation(preNode, 'start');
    if (lifetime.signal.aborted) throw new LabError('runtime_disposed', 'Runtime is shutting down.', 409);
    if (!isDispatchableClass(preNode.priority ?? {})) {
      throw new LabError('node_not_dispatchable', `node ${nodeId} is deferred; restore its priority before starting it`, 409);
    }
    validateExecutionDemand(preProject.config, preNode);
    if (!isAutoGenerationCurrent(preProject, options.autoGeneration)) throw new LabError('auto_stopped', 'This auto run has stopped.', 409);
    if (!options.lease && !options.decisionId && options.recheckPreflight === true && options.autoGeneration == null
      && needsSandbox(preNode) && preNode.sandboxGate?.code === 'PREFLIGHT_BLOCKED') {
      return sandboxLane().recheckPreflight(projectId, nodeId);
    }
    if (!options.lease && !options.decisionId) return hostAdmission.request(projectId, nodeId, options);
    const lease = options.lease;
    if (!lease || !options.decisionId || lease.projectId !== projectId || lease.nodeId !== nodeId
      || (lease.broker === 'sandbox-admission') !== needsSandbox(preNode)) {
      throw new LabError('host_budget_permit', 'A matching admission and dispatch decision are required.', 409);
    }
    return needsSandbox(preNode) ? sandboxLane().start(projectId, nodeId, options) : hostStart(projectId, nodeId, options);
  }

  async function terminate(projectId, nodeId, kind, payload = {}) {
    if (needsSandbox(store.getNode(projectId, nodeId))) return sandboxLane().terminate(projectId, nodeId, kind, payload);
    const entry = active.get(keyOf(projectId, nodeId));
    return entry ? hostEnd(entry, kind, payload) : null;
  }

  /** Record a human/system appeal against a preemption; the slot decision is never rewritten. */
  async function appealPreemption(projectId, nodeId, options = {}) {
    const project = requireProject(projectId);
    const node = hostCopy(requireNode(projectId, nodeId));
    if (!node.preemption) {
      throw new LabError('preemption_not_found', `node ${nodeId} has no preemption record`, 404);
    }
    const appeal = node.preemption.appeal ?? {};
    if (appeal.status === 'appealed') {
      throw new LabError('preemption_already_appealed', `node ${nodeId} preemption is already appealed`, 409);
    }
    const reason = typeof options.reason === 'string' ? options.reason.trim().slice(0, 2000) : '';
    if (!reason) throw new LabError('bad_request', 'preemption appeal reason is required', 400);
    if (!options.actor || typeof options.actor !== 'object' || typeof options.actor.id !== 'string' || !options.actor.id) {
      throw new LabError('actor_required', 'preemption appeal requires an authenticated actor', 403);
    }
    node.preemption = {
      ...node.preemption,
      appeal: {
        ...appeal,
        status: 'appealed',
        at: Date.now(),
        by: options.actor,
        reason,
      },
    };
    const result = await kernel.executor.commit(projectId, {
      actor: { kind: 'system', id: 'runtime' }, expectedProjectRevision: project.revision, basis: node.rev ?? 0,
      mutations: [{ op: 'node.put', nodeId, node, eventType: 'node/preemption_appealed',
        eventData: { reason, by: node.preemption.appeal.by, preemption: node.preemption } }],
    });
    if (!result.ok) throw new LabError(result.code ?? 'commit_failed', result.message ?? 'Appeal commit failed.', 409);
    return { node: store.getNode(projectId, nodeId), revision: store.getProject(projectId)?.revision ?? null };
  }

  /**
   * Project-local p0 preemption (5.3.2/Q3 mechanism C).
   * The dispatcher selects a lower-class victim that has run > 10 min; this
   * method is the only producer of the `preempted` termination kind.
   */
  async function preempt(projectId, nodeId, options = {}) {
    const node = requireNode(projectId, nodeId);
    rejectGpuJobOperation(node, 'preemption');
    rejectSandboxOperation(node, 'preemption');
    if (node.status !== 'running') {
      throw new LabError('node_not_preemptible', `node ${nodeId} is ${node.status}; only a running node can be preempted`, 409);
    }
    if (node.kind === 'merge') {
      throw new LabError('node_not_preemptible', 'merge nodes are never preempted', 409);
    }
    const outcome = await terminate(projectId, nodeId, 'preempted', {
      ...options,
      forNodeId: options.forNodeId ?? null,
      reason: options.reason ?? 'higher-priority work needed this slot',
      by: options.by ?? 'dispatcher',
    });
    if (!outcome || outcome.startOutcome?.status === 'held' || outcome.node?.termination?.kind !== 'preempted') {
      throw new LabError('cleanup_unconfirmed', 'The preemption did not release the previous owner.', 409);
    }
    return outcome;
  }

  async function cancel(projectId, nodeId, options = {}) {
    const project = requireProject(projectId);
    const node = requireNode(projectId, nodeId);
    const key = keyOf(projectId, nodeId);
    const expectedRevision = Number.isInteger(options.expectedRevision) ? options.expectedRevision : null;
    if (expectedRevision !== null && (project.revision ?? 0) !== expectedRevision) {
      throw new LabError('stale_basis', `project revision changed since authorization (expected ${expectedRevision}, actual ${project.revision ?? 0})`, 409);
    }
    if (node.kind === 'gpu_job') {
      if (!gpuJobRunner?.cancelJob) {
        if (node.status !== 'running') {
          throw new LabError('node_not_cancellable', `GPU job node ${nodeId} is ${node.status}`, 409);
        }
        throw new LabError('unavailable', 'GPU job runner is not wired', 503);
      }
      const res = await gpuJobRunner.cancelJob(projectId, nodeId);
      return {
        node: res?.node ? hostCopy(res.node) : hostCopy(requireNode(projectId, nodeId)),
        revision: requireProject(projectId).revision,
        ...(res?.startOutcome ? { startOutcome: res.startOutcome } : {}),
        ...(res?.alreadyTerminal ? { alreadyTerminal: true } : {}),
      };
    }
    if (needsSandbox(node)) return sandboxLane().terminate(projectId, nodeId, 'cancel', options);
    const entry = active.get(key);
    if (entry) return hostEnd(entry, 'cancel', options);
    if (node.status === 'running') {
      if (!await cancelGhost(node, expectedRevision)) throw new LabError('cleanup_unconfirmed', 'Cannot discard an unverified attempt or remote lease.', 409);
      return { node: hostCopy(requireNode(projectId, nodeId)), revision: requireProject(projectId).revision };
    }
    if (node.status !== 'planned') throw new LabError('node_not_cancellable', `node ${nodeId} is ${node.status}`, 409);
    const planned = { projectId, nodeId, owner: hostScope(node), phase: 'cancelling' };
    await hostChange(planned, 'node/cancelled', current => {
      current.status = 'cancelled'; delete current.resourceWait;
      current.timestamps = { ...(current.timestamps ?? {}), completedAt: Date.now() };
    }, { ...options, causeId: options.causeId ?? `cancel:${projectId}:${nodeId}:${node.rev ?? 0}` });
    if (node.hostBudgetReservation?.brokerId === 'cluster') await hostAdmission.cancelQueued?.(projectId, nodeId);
    return { node: hostCopy(requireNode(projectId, nodeId)), revision: requireProject(projectId).revision };
  }

  async function lastAssistantText(sessionId) {
    try {
      const snapshot = await ctx.sessionQuery.readSurface(sessionId);
      const events = snapshot?.events ?? [];
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index];
        if (event?.type !== 'assistant/message') continue;
        const text = blocksText(event?.data?.message?.content);
        if (text) return text;
      }
    } catch (error) {
      lifecycleFault('session-answer', error);
    }
    return '';
  }

  /** Sum TokenUsage carried by assistant/message events of one node session. */
  async function sessionUsage(sessionId) {
    const totals = {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    try {
      const snapshot = await ctx.sessionQuery.readSurface(sessionId);
      for (const event of snapshot?.events ?? []) {
        if (event?.type !== 'assistant/message') continue;
        const usage = event?.data?.usage;
        if (!usage) continue;
        totals.inputTokens += usage.inputTokens ?? 0;
        totals.outputTokens += usage.outputTokens ?? 0;
        totals.cacheReadTokens += usage.cacheReadTokens ?? 0;
        totals.cacheWriteTokens += usage.cacheWriteTokens ?? 0;
        totals.totalTokens += usage.totalTokens ?? ((usage.inputTokens ?? 0) + (usage.outputTokens ?? 0));
      }
    } catch (error) {
      lifecycleFault('session-usage', error);
    }
    if (totals.totalTokens === 0) totals.totalTokens = totals.inputTokens + totals.outputTokens;
    return totals;
  }

  async function message(projectId, nodeId, text, options = {}) {
    const preNode = requireNode(projectId, nodeId);
    rejectGpuJobOperation(preNode, 'followup');
    rejectSandboxOperation(preNode, 'followup');
    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (!trimmed) throw new LabError('bad_request', 'message text is required', 400);
    if (trimmed.length > 8000) throw new LabError('bad_request', 'message text is too long', 400);
    const entry = active.get(keyOf(projectId, nodeId));
    if (entry?.shrinking) {
      try { await entry.shrinking; } catch (error) { lifecycleFault('followup-shrink', error, entry); }
    }
    const current = hostCopy(requireNode(projectId, nodeId));
    if (current.status !== 'running') return retry(projectId, nodeId, { ...options, text: trimmed });
    if (!entry || entry.done || !['running', 'idle'].includes(entry.phase)) throw new LabError('host_budget_held', 'No live admitted Host attempt is available', 409);
    hostLive(entry);
    const verified = await hostAdmission.verify(hostCopy(requireProject(projectId)), current, hostCopy(entry.rawAdmissionLease), entry.decisionId);
    hostLive(entry);
    if (verified !== true) throw new LabError('host_budget_held', 'Live Host permit is not verified', 409);
    const anchor = await ensureAnchor(hostCopy(requireProject(projectId)), hostLive(entry)); hostLive(entry);
    if (entry.external) throw new LabError('not_continuable', 'One-shot drivers cannot receive messages.', 409);
    const isMerge = entry.mode === 'merge';
    const previousPhase = entry.phase;
    if (isMerge) {
      entry.phase = 'running';
      pendingFollowUps.set(current.sessionId, { projectId, nodeId, sessionId: current.sessionId, mode: 'merge', text: trimmed });
    }
    try {
      await ctx.subagents.sendMessage(
        anchor,
        current.sessionId,
        [{ type: 'text', text: followUpPrompt(current, trimmed, { keepStructuredOutput: !isMerge }) }],
        { signal: entry.controller.signal },
      );
    } catch (error) {
      if (isMerge) {
        pendingFollowUps.delete(current.sessionId);
        if (entry.phase === 'running' && !entry.done && !entry.terminating) entry.phase = previousPhase;
      }
      throw error;
    }
    hostLive(entry);
    return hostResult(entry, 'started');
  }

  /** Human-in-the-loop completion of a merge node: verify + commit the merge. */
  async function finishMerge(projectId, nodeId, payload = {}) {
    rejectSandboxOperation(requireNode(projectId, nodeId), 'merge');
    // Idempotency: two concurrent merge-watchdogs calling finish_merge on the
    // same node used to race into a 409 (the j20r1n08 report's #9). A merge
    // that is already committed simply returns the existing result.
    const existing = requireNode(projectId, nodeId);
    if (existing.kind === 'merge' && existing.merge?.state === 'committed' && existing.status === 'completed') {
      return { node: hostCopy(existing), revision: requireProject(projectId).revision, idempotent: true };
    }
    const managed = active.get(keyOf(projectId, nodeId));
    if (!managed || requireNode(projectId, nodeId).kind !== 'merge') throw new LabError('host_budget_held', 'No admitted live merge owner', 409);
    hostLive(managed);
    return hostFinish(managed, { stopReason: 'completed', output: [] }, null, payload);
  }

  /** Manual upgrade: rerun failed or completed-unsealed nodes with a stronger model. */
  async function escalate(projectId, nodeId, options = {}) {
    const preNode = requireNode(projectId, nodeId);
    rejectGpuJobOperation(preNode, 'escalation');
    rejectSandboxOperation(preNode, 'escalation');
    return retry(projectId, nodeId, { ...options, upgrade: !options.model });
  }

  const activityWrites = new Map();

  /** Find the active node whose worker session emitted this event. */
  function activeEntryForSession(sessionId) {
    if (!sessionId) return null;
    for (const entry of active.values()) {
      if (entry?.node?.sessionId === sessionId) return entry;
    }
    return null;
  }

  function notifyWorkerStepWarning(entry, verdict) {
    if (!entry || entry.done || entry.terminating || entry.phase !== 'running' || entry.external) return;
    void deliverWorkerStepWarning({
      ctx,
      sessionId: entry.node?.sessionId,
      signal: entry.controller?.signal,
      message: verdict?.message,
      getAnchor: async () => {
        const project = store.getProject(entry.projectId);
        const node = store.getNode(entry.projectId, entry.nodeId);
        if (!project || !node || node.status !== 'running') return null;
        return ensureAnchor(hostCopy(project), hostCopy(node));
      },
    }).catch((error) => lifecycleFault('step-warning', error, entry));
  }

  /**
   * K8/1.3: a turn can run for minutes without a turn/end. Assistant/tool/step
   * events still prove the node is alive, so move `lastActivityAt` and write a
   * bounded `node/activity` record. The first event of a turn is immediate; the
   * rest are throttled per node to avoid turning a token stream into event spam.
   */
  async function recordActivity(entry, event, now) {
    entry.livelock?.observe(event, now);
    const stepVerdict = entry.stepGuard?.observe(event);
    if (stepVerdict?.action === 'hard_stop') {
      if (!entry.done && !entry.terminating && entry.phase === 'running') {
        void hostEnd(entry, 'stall', {
          message: { code: stepVerdict.code, message: stepVerdict.message },
        }).catch((error) => lifecycleFault('step-limit', error, entry));
      }
      return false;
    }
    if (stepVerdict?.action === 'soft_warn') {
      notifyWorkerStepWarning(entry, stepVerdict);
      if (!entry.done && !entry.terminating && entry.phase === 'running') {
        void hostChange(entry, 'node/step_warning', (current) => {
          current.stepWarning = { steps: stepVerdict.steps, softSteps: stepVerdict.softSteps, hardSteps: stepVerdict.hardSteps, at: now };
        }).catch((error) => lifecycleFault('step-warning-event', error, entry));
      }
    }
    const key = keyOf(entry.projectId, entry.nodeId);
    const turnId = turnIdOf(event);
    const previous = activityWrites.get(key);
    const newTurn = turnId !== null && previous?.turnId !== turnId;
    if (!newTurn && previous && now - previous.at < ACTIVITY_WRITE_INTERVAL_MS) return false;
    activityWrites.set(key, { at: now, turnId: turnId ?? previous?.turnId ?? null });
    const project = store.getProject(entry.projectId);
    const node = store.getNode(entry.projectId, entry.nodeId);
    if (!project || !node || node.status !== 'running') return false;
    hostLive(entry);
    await hostChange(entry, 'node/activity', current => { hostLive(entry); current.timestamps = { ...(current.timestamps ?? {}), lastActivityAt: now }; });
    return true;
  }

  async function onSessionEvent(session, event) {
    if (session?.id && isTurnActivityEvent(event)) {
      const entry = activeEntryForSession(session.id);
      if (entry) {
        try {
          await recordActivity(entry, event, Date.now());
        } catch (error) { lifecycleFault('activity', error, entry); }
      } else if (sandboxRuntime?.onSessionEvent) {
        try {
          await sandboxRuntime.onSessionEvent(session, event);
        } catch (error) { lifecycleFault('sandbox-activity', error); }
      }
      return;
    }
    if (event?.type !== 'turn/end') return;
    const pending = pendingFollowUps.get(session?.id);
    if (!pending) return;
    pendingFollowUps.delete(session.id);
    const reasonKind = event?.data?.reason?.kind ?? 'unknown';
    const entry = active.get(keyOf(pending.projectId, pending.nodeId));
    if (!entry || entry.owner.sessionId !== pending.sessionId || entry.mode !== 'merge') return;
    const text = await lastAssistantText(hostLive(entry).sessionId);
    hostLive(entry);
    await merge.onMergeTurnEnd(entry, { stopReason: reasonKind, output: [{ type: 'text', text }] });
  }

  const leaseRenewedAt = new Map();

  async function renewLeases() {
    const now = Date.now();
    for (const [key, entry] of active.entries()) {
      if (!['running', 'idle'].includes(entry.phase)) continue;
      if (entry.rawAdmissionLease.broker !== 'cluster') continue;
      const leaseId = entry.rawAdmissionLease.leaseId;
      const leaseLiveLocally = Boolean(cluster?.enabled)
        && (typeof cluster?.isLeaseLiveSync !== 'function' || cluster.isLeaseLiveSync(leaseId) === true);
      if (leaseLiveLocally) {
        const last = leaseRenewedAt.get(key) ?? 0;
        if (now - last < cluster.heartbeatMs) continue;
      }
      leaseRenewedAt.set(key, now);
      try {
        const current = hostLive(entry);
        if (!cluster?.enabled) throw new Error('cluster disabled');
        if (await hostAdmission.verify(hostCopy(requireProject(entry.projectId)), current, hostCopy(entry.rawAdmissionLease), entry.decisionId) !== true) throw new Error('Host permit lost');
        hostLive(entry);
        const renewTtlMs = Math.max(1, current.deadlineAt - Date.now()) + 120_000;
        const renewed = typeof hostAdmission?.renew === 'function'
          ? await hostAdmission.renew(entry.projectId, entry.nodeId, hostCopy(entry.rawAdmissionLease), renewTtlMs)
          : await cluster.renew(leaseId, renewTtlMs);
        hostLive(entry);
        if (renewed?.status !== 'renewed') throw new Error('lease lost');
      } catch (error) {
        lifecycleFault('lease-renew', error, entry);
        if (!entry.done && !entry.terminating && active.get(key) === entry) {
          await hostEnd(entry, deadlinePassed(entry.node, deadlines.get(key), Date.now()) ? 'timeout' : 'resource_lost');
        }
      }
    }
  }

  async function pumpLeases() {
    if (lifetime.signal.aborted) return;
    await hostAdmission.pumpLeases?.();
    await sandboxRuntime?.pumpLeases();
  }

  function startLeasePump(intervalMs = 2000) {
    const timer = setInterval(() => {
      pumpLeases().catch(error => lifecycleFault('lease-pump', error));
    }, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  const inFlightTimeouts = new Set();
  const timeoutBackoffUntil = new Map();
  let renewingLeases = false;
  let sandboxTicking = false;
  async function tick() {
    if (lifetime.signal.aborted) return;
    const now = Date.now();
    // Never let a single slow hostEnd / cleanup / remote probe freeze the global
    // 1-second deadline watchdog for other workers.
    const immediate = [];
    for (const [key, end] of [...deadlines]) {
      if (now < end || inFlightTimeouts.has(key)) continue;
      if ((timeoutBackoffUntil.get(key) ?? 0) > now) continue;
      const entry = active.get(key);
      if (!entry || !deadlinePassed(entry.node, deadlines.get(key), now)) continue;
      inFlightTimeouts.add(key);
      const job = Promise.resolve()
        .then(async () => {
          const outcome = await hostEnd(entry, 'timeout');
          if (outcome?.startOutcome?.status === 'held') {
            timeoutBackoffUntil.set(key, Date.now() + 15_000);
          } else {
            timeoutBackoffUntil.delete(key);
          }
        })
        .catch((error) => {
          timeoutBackoffUntil.set(key, Date.now() + 15_000);
          lifecycleFault('watchdog-timeout', error, entry);
        })
        .finally(() => inFlightTimeouts.delete(key));
      immediate.push(job);
    }
    if (sandboxRuntime && !sandboxTicking) {
      sandboxTicking = true;
      const sbJob = Promise.resolve()
        .then(() => sandboxRuntime.tick())
        .catch((error) => lifecycleFault('watchdog-sandbox', error))
        .finally(() => { sandboxTicking = false; });
      immediate.push(sbJob);
    }
    if (!renewingLeases) {
      renewingLeases = true;
      const rnJob = Promise.resolve()
        .then(() => renewLeases())
        .catch((error) => lifecycleFault('watchdog-renew', error))
        .finally(() => { renewingLeases = false; });
      immediate.push(rnJob);
    }
    if (immediate.length > 0) {
      let guardTimer;
      await Promise.race([
        Promise.allSettled(immediate),
        new Promise((resolve) => { guardTimer = setTimeout(resolve, 1_500); guardTimer.unref?.(); }),
      ]).finally(() => clearTimeout(guardTimer));
    }
  }

  function decorateNodes(projectId, nodes) {
    return nodes.map((node) => {
      if (node.status !== 'running') return node;
      const deadlineAt = deadlines.get(keyOf(projectId, node.id)) ?? node.deadlineAt ?? null;
      return { ...node, deadlineAt };
    });
  }

  async function dispose() {
    lifetime.abort();
    disposeControlToolPolicy();
    const closing = [...active.values()].map(async entry => hostEnd(entry, 'dispose'));
    if (maintenance) closing.push(maintenance);
    closing.push(sandboxRuntime?.dispose());
    for (const outcome of await Promise.allSettled(closing)) {
      if (outcome.status === 'rejected') lifecycleFault('dispose', outcome.reason);
    }
    await Promise.all([...anchorHandles.keys()].map(anchorSessionId => disposeAnchor({ anchorSessionId })));
    pendingFollowUps.clear(); deadlines.clear(); activityWrites.clear(); leaseRenewedAt.clear();
  }

  let maintenance;
  const leaseTtlTimer = setInterval(() => {
    if (maintenance || lifetime.signal.aborted) return;
    maintenance = Promise.allSettled([sweepLeaseTtl(), sweepGhostAttempts()]).then(rows => {
      for (const row of rows) if (row.status === 'rejected') lifecycleFault('maintenance', row.reason);
    }).finally(() => { maintenance = null; });
  }, 60_000);
  leaseTtlTimer.unref?.();
  lifetime.signal.addEventListener('abort', () => clearInterval(leaseTtlTimer), { once: true });

  return {
    start,
    cancel,
    requeueWithNeeds,
    shrinkNeeds,
    extendTimebox,
    canExtendTimebox,
    cancelAutoQueue: (projectId, nodeId) => hostAdmission?.cancelQueued?.(projectId, nodeId, { autoOnly: true }),
    cancelQueued: async (projectId, nodeId, options = {}) => {
      const node = store.getNode(projectId, nodeId);
      if (!node || node.status !== 'planned') return { released: false, reason: 'node_not_planned' };
      if (needsSandbox(node)) {
        return sandboxRuntime?.releaseQueued?.(projectId, nodeId, options) ?? { released: false, reason: 'sandbox_unavailable' };
      }
      if (node.hostBudgetReservation?.brokerId === 'cluster') {
        return hostAdmission?.cancelQueued?.(projectId, nodeId, options) ?? { released: false, reason: 'cluster_cancel_unavailable' };
      }
      return { released: true, already: true };
    },
    releaseQueuedNode: async (projectId, nodeId, options = {}) => {
      const node = store.getNode(projectId, nodeId);
      if (!node || node.status !== 'planned') return { released: false, reason: 'node_not_planned' };
      if (needsSandbox(node)) {
        return sandboxRuntime?.releaseQueued?.(projectId, nodeId, options) ?? { released: false, reason: 'sandbox_unavailable' };
      }
      if (node.hostBudgetReservation?.brokerId === 'cluster') {
        return hostAdmission?.cancelQueued?.(projectId, nodeId, options) ?? { released: false, reason: 'cluster_cancel_unavailable' };
      }
      return { released: true, already: true };
    },
    sweepLeaseTtl,
    sweepGhostAttempts,
    message,
    retry,
    escalate,
    finishMerge,
    terminate,
    tick,
    pumpLeases,
    startLeasePump,
    decorateNodes,
    ensureAnchor,
    onSessionEvent,
    preempt,
    appealPreemption,
    isTurnActivityEvent,
    setActiveGpuJob: (projectId, nodeId, jobId, options = {}) => {
      const entry = active.get(keyOf(projectId, nodeId));
      if (!entry) return;
      const now = Date.now();
      if (!(entry.activeGpuJobs instanceof Map)) entry.activeGpuJobs = new Map();
      if (jobId) {
        entry.activeGpuJobs.set(jobId, {
          startedAt: now,
          deadlineAt: Number.isFinite(options?.deadlineAt) ? options.deadlineAt : null,
          lastActivityAt: now,
        });
      } else if (options?.jobId) {
        entry.activeGpuJobs.delete(options.jobId);
      } else {
        entry.activeGpuJobs.clear();
      }
      const remaining = [...entry.activeGpuJobs.keys()];
      entry.activeGpuJob = remaining.length > 0 ? remaining[remaining.length - 1] : null;
      entry.lastGpuJobActivityAt = now;
      if (jobId && entry.phase === 'running' && !entry.done && !entry.terminating) {
        Promise.resolve(recordActivity(entry, { type: 'tool/use', data: { source: 'gpu_job', jobId } }, now))
          .catch((error) => lifecycleFault('gpu-job-activity', error, entry));
      }
    },
    clearActiveGpuJob: (projectId, nodeId, jobId) => {
      const entry = active.get(keyOf(projectId, nodeId));
      if (!entry) return;
      const now = Date.now();
      if (entry.activeGpuJobs instanceof Map) {
        if (jobId) entry.activeGpuJobs.delete(jobId);
        else entry.activeGpuJobs.clear();
        const remaining = [...entry.activeGpuJobs.keys()];
        entry.activeGpuJob = remaining.length > 0 ? remaining[remaining.length - 1] : null;
      } else if (!jobId || entry.activeGpuJob === jobId) {
        entry.activeGpuJob = null;
      }
      entry.lastGpuJobActivityAt = now;
    },
    touchGpuJobActivity: (projectId, nodeId, jobId = null) => {
      const entry = active.get(keyOf(projectId, nodeId));
      if (!entry) return;
      const now = Date.now();
      entry.lastGpuJobActivityAt = now;
      if (jobId && entry.activeGpuJobs instanceof Map && entry.activeGpuJobs.has(jobId)) {
        entry.activeGpuJobs.get(jobId).lastActivityAt = now;
      }
      if (entry.phase === 'running' && !entry.done && !entry.terminating) {
        Promise.resolve(recordActivity(entry, { type: 'tool/use', data: { source: 'gpu_job', jobId } }, now))
          .catch((error) => lifecycleFault('gpu-job-activity', error, entry));
      }
    },
    recordSessionActivity: async (sessionId, event) => {
      const entry = activeEntryForSession(sessionId);
      if (entry) return recordActivity(entry, event, Date.now());
      if (sandboxRuntime?.recordSessionActivity) return sandboxRuntime.recordSessionActivity(sessionId, event);
      return false;
    },
    remoteOrphanStatus: (projectId = null) => {
      const host = recovery.remoteOrphanStatus(projectId);
      const sandbox = sandboxRuntime?.remoteOrphanStatus?.(projectId) ?? { count: 0, transientCount: 0, oldestSince: null, items: [] };
      const items = [...host.items, ...sandbox.items]
        .sort((a, b) => (a.firstFailedAt ?? 0) - (b.firstFailedAt ?? 0))
        .slice(0, 10);
      return {
        count: host.count + sandbox.count,
        transientCount: host.transientCount + sandbox.transientCount,
        oldestSince: items[0]?.firstFailedAt ?? null,
        items,
      };
    },
    resetRemoteOrphanBackoff: (projectId = null) => {
      recovery.resetRemoteOrphanBackoff(projectId);
      sandboxRuntime?.resetOrphanBackoff?.(projectId);
    },
    hasPendingAutoRetry,
    attachGpuJobRunner,
    dispose,
  };
}
