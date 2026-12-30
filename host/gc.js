import { reportFault } from './observability/faults.js';
import { randomUUID } from 'node:crypto';
import { DEFAULT_GC_PROMPT } from './prompts.js';
import { assertModelSchema } from './schema-check.js';
import { startActivation } from './subagent-compat.js';
import { resolveModelSelection, capControlRoleEffort, validateModelSelection, costOfUsage } from './models.js';
import { isAutoSpendBudgetExhausted, isAutonomousRunCurrent } from './dispatch/project-request.js';
import { installControlRoleToolPolicy } from './experts/role-tool-policy.js';

/**
 * GC (after-care) runner: after a deterministic termination, spawn one cheap
 * lab-gc agent to explain what happened and flag leftovers. It never participates
 * in killing or resource release — those happen in runtime.terminate().
 */
export const GC_SCHEMA = {
  type: 'object',
  properties: {
    cause: { type: 'string' },
    leftovers: { type: 'array', items: { type: 'string' } },
    cleanupRequested: { type: 'boolean' },
    recommendation: {
      type: 'string',
      enum: ['retry', 'split_into_smaller_nodes', 'extend_timebox', 'abandon_branch', 'none'],
    },
    summary: { type: 'string' },
  },
  required: ['cause', 'leftovers', 'cleanupRequested', 'recommendation', 'summary'],
  additionalProperties: false,
};

async function readGcSessionUsage(ctx, sessionId) {
  const totals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, turns: 0, toolCalls: 0 };
  if (!ctx?.sessionQuery?.readSurface || !sessionId) return totals;
  try {
    const snapshot = await ctx.sessionQuery.readSurface(sessionId);
    for (const event of snapshot?.events ?? []) {
      if (event?.type === 'tool/call' || event?.type === 'tool/use') totals.toolCalls += 1;
      if (event?.type !== 'assistant/message' && event?.type !== 'agent/usage') continue;
      const usage = event?.data?.usage;
      if (!usage || typeof usage !== 'object') continue;
      const inTok = Number(usage.inputTokens ?? 0) || 0;
      const outTok = Number(usage.outputTokens ?? 0) || 0;
      const cacheRead = Number(usage.cacheReadTokens ?? 0) || 0;
      const cacheWrite = Number(usage.cacheWriteTokens ?? 0) || 0;
      totals.inputTokens += inTok;
      totals.outputTokens += outTok;
      totals.cacheReadTokens += cacheRead;
      totals.cacheWriteTokens += cacheWrite;
      totals.totalTokens += Number(usage.totalTokens ?? 0) || (inTok + outTok);
      totals.turns += 1;
    }
    if (totals.totalTokens === 0) totals.totalTokens = totals.inputTokens + totals.outputTokens;
  } catch (fault) {
    reportFault('gc.readGcSessionUsage', fault);
  }
  return totals;
}

function blocksText(blocks) {
  if (!Array.isArray(blocks)) return '';
  return blocks
    .map((block) => (block && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
}

function gcPrompt(project, node, termination) {
  const payload = {
    project: { name: project.name, brief: project.brief },
    node: {
      id: node.id,
      title: node.title,
      prompt: node.prompt,
      timeboxMinutes: Math.round((node.timeboxMs ?? 0) / 60_000),
      needs: node.needs ?? {},
      worktreePath: node.git?.worktreePath,
      lastReport: node.report?.summary ?? node.reportText ?? null,
      error: node.error ?? null,
      followUps: node.followUps?.length ?? 0,
    },
    termination,
  };
  const custom = project.config?.prompts?.gc;
  return [
    custom && custom.trim() ? custom.trim() : DEFAULT_GC_PROMPT,
    'The deterministic watchdog already killed this node\'s agent tree and processes; the Host has',
    'already released its resources. You never decide whether to kill anything. Read the report below,',
    'inspect the worktree read-only if useful, and produce a short postmortem.',
    '',
    'Rules:',
    '1. Explain the likely cause (task too large, wrong approach, tool hang, environment issue).',
    '2. Report leftovers from the Reaper report; if something still looks leaked, say exactly what.',
    '3. Recommend one of: retry / split_into_smaller_nodes / extend_timebox / abandon_branch / none.',
    '4. Keep it factual and short; submit via structured_output.',
    '',
    '# Report',
    JSON.stringify(payload, null, 2),
  ].join('\n');
}

const NON_GC_TERMINATION_KINDS = new Set(['cancel', 'cancelled', 'dispose', 'preempted', 'requeue']);

/**
 * True when the node belongs to a sandboxed execution lane; Host-shell GC must
 * never run for sandbox nodes. Aligned with `host/runtime.js` `needsSandbox`.
 */
export function isSandboxNode(node) {
  if (!node || typeof node !== 'object') return false;
  return Boolean(
    (node.execution && Object.hasOwn(node.execution, 'sandboxProfile'))
    || node.sandbox?.backend === 'opensandbox'
    || (node.sandbox && Object.hasOwn(node.sandbox, 'profile') && node.sandbox.profile !== undefined)
    || node.admission?.broker === 'sandbox-admission'
    || (node.admission && Object.hasOwn(node.admission, 'profile') && node.admission.profile !== undefined)
    || node.sandboxGate,
  );
}

/**
 * Classify whether an `onTerminated` callback should launch a Host GC postmortem
 * and normalize the termination payload (including normal `hostFinish` failures
 * where `node.status === 'failed'` and `termination` is null).
 */
export function classifyGcTrigger(node, termination = null) {
  if (!node || typeof node !== 'object') {
    return { shouldRun: false, reason: 'missing_node', termination: null };
  }
  if (node.kind === 'gpu_job') {
    return { shouldRun: false, reason: 'gpu_job_node', termination: null };
  }
  if (isSandboxNode(node)) {
    return { shouldRun: false, reason: 'sandbox_boundary', termination: null };
  }
  const effective = termination && typeof termination === 'object'
    ? termination
    : (node.termination && typeof node.termination === 'object' ? node.termination : null);
  const kind = typeof effective?.kind === 'string' ? effective.kind : null;
  if (kind && NON_GC_TERMINATION_KINDS.has(kind)) {
    return { shouldRun: false, reason: `ignored_termination:${kind}`, termination: null };
  }
  if (node.status === 'completed' || node.status === 'cancelled') {
    return { shouldRun: false, reason: `terminal_${node.status}`, termination: null };
  }
  if (node.error?.code === 'merge_unresolved_autonomous') {
    return { shouldRun: false, reason: 'autonomous_merge_fast_fail', termination: null };
  }
  if (effective) {
    return { shouldRun: true, reason: `termination:${kind ?? 'abnormal'}`, termination: effective };
  }
  if (node.status === 'failed') {
    const attempts = Array.isArray(node.attempts) ? node.attempts : [];
    const latestAttempt = attempts.find((row) => (row?.index ?? row?.attempt) === node.currentAttempt)
      ?? attempts[attempts.length - 1]
      ?? null;
    const synthesized = {
      kind: 'failed',
      reason: node.error?.message || latestAttempt?.stopReason || 'worker_failed',
      errorCode: node.error?.code ?? null,
      stage: node.error?.stage ?? null,
      stopReason: latestAttempt?.stopReason ?? null,
      attempt: node.currentAttempt ?? latestAttempt?.index ?? latestAttempt?.attempt ?? null,
      sessionId: node.sessionId ?? latestAttempt?.sessionId ?? null,
      at: node.error?.at ?? node.timestamps?.completedAt ?? Date.now(),
      synthesized: true,
    };
    return { shouldRun: true, reason: 'node_failed', termination: synthesized };
  }
  return { shouldRun: false, reason: `status_${node.status ?? 'unknown'}`, termination: null };
}

/**
 * @param {{ctx: object, store: object, orchestrator: object}} deps
 */
export function createGcRunner({ ctx, store, orchestrator, kernel, start = startActivation }) {
  const inFlight = new Set();
  const lifetime = new AbortController();
  const disposeControlToolPolicy = installControlRoleToolPolicy({ ctx });

  function gcBlockedByAutoPolicy(project, autonomousGen = null) {
    if (autonomousGen !== null) {
      return !project || !isAutonomousRunCurrent(project, autonomousGen);
    }
    if (!project || project.mode !== 'auto') return false;
    if (isAutoSpendBudgetExhausted(project)) return true;
    if (project.autoState?.strategy === 'autonomous'
      && project.autoState?.autonomy?.goalReached === true
      && project.autoState?.autonomy?.goalPolicy === 'stop') {
      return true;
    }
    return false;
  }

  async function run(projectId, nodeId, termination) {
    const project = store.getProject(projectId);
    const node = store.getNode(projectId, nodeId);
    if (!project || !node) return null;
    if (node.kind === 'gpu_job' || isSandboxNode(node)) return null;
    const autonomousGen = project.mode === 'auto' && project.autoState?.strategy === 'autonomous'
      ? (project.autoState?.startedAt ?? 0)
      : null;
    if (gcBlockedByAutoPolicy(project, autonomousGen)) return null;
    const targetAttempt = node.currentAttempt ?? 0;
    const targetSessionId = node.sessionId ?? null;
    const effectiveTermination = termination && typeof termination === 'object'
      ? termination
      : (classifyGcTrigger(node, termination).termination ?? {
        kind: 'failed',
        reason: node.error?.message || 'worker_failed',
        attempt: targetAttempt,
        sessionId: targetSessionId,
      });
    const key = `${projectId}__${nodeId}__a${targetAttempt}__${targetSessionId ?? ''}`;
    if (inFlight.has(key)) return null;
    inFlight.add(key);
    try {
      const controller = await orchestrator.ensureController(project);
      if (gcBlockedByAutoPolicy(store.getProject(projectId), autonomousGen)) return null;
      // The DSH subagent API now requires an explicit provider/model. Every other
      // spawn (worker, merge, dashboard) passes them; gc did not, so every
      // postmortem died in 1-8s with "gc stopped: error" and was never noticed
      // because the breaker only counts planning roles (bug #27, reported by 08).
      const resolvedSelection = capControlRoleEffort(
        project,
        'gc',
        resolveModelSelection(ctx, project, null, 'gc'),
      );
      const selection = resolvedSelection.provider && resolvedSelection.model && ctx.llm
        ? await validateModelSelection(ctx, project, resolvedSelection)
        : resolvedSelection;
      if (gcBlockedByAutoPolicy(store.getProject(projectId), autonomousGen)) return null;
      const id = `run-${Math.random().toString(36).slice(2, 10)}`;
      const sessionId = `session-${randomUUID()}`;
      const record = {
        id,
        projectId,
        nodeId,
        attempt: targetAttempt,
        targetSessionId,
        cycleId: null,
        role: 'gc',
        sessionId,
        // Same shape as worker/lead runs (beginAttempt): provider+model (+ effort),
        // so a gc run is indistinguishable in form from the run it postmortems.
        model: {
          provider: selection.provider,
          model: selection.model,
          ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
          source: selection.source ?? 'default',
        },
        status: 'running',
        inputSnapshot: { nodeId, attempt: targetAttempt, sessionId: targetSessionId, termination: effectiveTermination },
        startedAt: Date.now(),
      };
      // WP P1.7: run records and the postmortem node update are one commit.
      if (!kernel?.executor) throw new Error('gc requires kernel.executor');
      const commit = (mutations, causeId) => kernel.executor.commit(projectId, {
        actor: { kind: 'system', id: 'gc' },
        causeId,
        mutations,
      });
      if (gcBlockedByAutoPolicy(store.getProject(projectId), autonomousGen)) return null;
      const startCommit = await commit([{ op: 'run.put', run: record, eventType: 'gc/started' }], `${nodeId}-gc-${id}`);
      if (startCommit.ok !== true) throw new Error(startCommit.message ?? 'gc start commit failed');
      if (gcBlockedByAutoPolicy(store.getProject(projectId), autonomousGen)) {
        record.status = 'cancelled';
        record.stopReason = 'cancelled';
        record.endedAt = Date.now();
        record.error = 'GC cancelled: autonomous run stopped or budget exhausted before activation.';
        await commit([{ op: 'run.put', run: record, eventType: 'gc/cancelled' }], `${nodeId}-gc-${id}-cancel`)
          .catch((fault) => reportFault('gc.cancelPreActivation', fault));
        return null;
      }
      let result = null;
      let failure = null;
      let activation;
      let timeoutTimer = null;
      try {
        assertModelSchema(GC_SCHEMA, 'gc');
        activation = await start(ctx, {
          provider: 'spawn',
          label: `mirl-gc/${projectId}/${nodeId}`,
          delivery: 'caller',
          signal: lifetime.signal,
          childId: sessionId,
          request: {
            parent: controller,
            cwd: project.repo.path,
            prompt: [{ type: 'text', text: gcPrompt(project, node, effectiveTermination) }],
            agentPreset: 'lab-gc',
            outputSchema: GC_SCHEMA,
            agentOptions: {
              provider: selection.provider,
              model: selection.model,
              ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
            },
          },
        });
        result = await Promise.race([
          activation.result,
          new Promise((_, reject) => {
            // Postmortem GC runs go through the reasoning model and routinely
            // exceed two minutes; the old 120s cap failed 5/5 attempts in a
            // 30-minute window (#43). Give the run a real chance to finish.
            timeoutTimer = setTimeout(() => reject(new Error('gc run timed out')), 300_000);
            timeoutTimer.unref?.();
          }),
        ]);
        if (result?.stopReason !== 'completed') failure = new Error(`gc stopped: ${result?.stopReason}`);
      } catch (error) {
        failure = error;
      } finally {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (activation) {
          try {
            await activation.dispose();
          } catch (fault) {
            reportFault('gc.run:242', fault);
            // already settled
          }
        }
      }
      record.endedAt = Date.now();
      record.usage = await readGcSessionUsage(ctx, sessionId);
      const priced = costOfUsage(project, record.model ?? selection, record.usage);
      record.costUsd = priced.usd;
      record.priced = priced.priced;
      if (failure) {
        record.status = 'failed';
        record.error = failure instanceof Error ? failure.message : String(failure);
      } else {
        record.status = 'completed';
        let parsed = result?.structured ?? null;
        if (typeof parsed === 'string') {
          try {
            const decoded = JSON.parse(parsed);
            if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) parsed = decoded;
          } catch (fault) {
            reportFault('gc.run:258', fault);
            parsed = null;
          }
        }
        record.output = parsed;
        if (!record.output) record.rawText = blocksText(result?.output);
      }
      const runMutation = { op: 'run.put', run: record, eventType: 'gc/finished' };
      const buildNodePatch = (rawCurrent) => {
        const current = structuredClone(rawCurrent);
        current.termination = {
          ...(current.termination ?? effectiveTermination),
          attempt: targetAttempt,
          sessionId: targetSessionId,
          gcRunId: id,
          gcAttempt: targetAttempt,
          gcPostmortem: record.output ?? null,
        };
        if (Array.isArray(current.attempts) && current.attempts.length > 0) {
          let matchedIndex = current.attempts.findIndex(
            (entry) => (entry?.index ?? entry?.attempt) === targetAttempt
              && (!targetSessionId || !entry.sessionId || entry.sessionId === targetSessionId),
          );
          if (matchedIndex < 0 && targetSessionId) {
            matchedIndex = current.attempts.findIndex((entry) => entry?.sessionId === targetSessionId);
          }
          if (matchedIndex < 0 && targetAttempt > 0) {
            matchedIndex = current.attempts.findIndex((entry) => (entry?.index ?? entry?.attempt) === targetAttempt);
          }
          if (matchedIndex >= 0) {
            current.attempts[matchedIndex] = {
              ...current.attempts[matchedIndex],
              gcRunId: id,
              gcStatus: record.status,
              gcPostmortem: record.output ?? null,
            };
          }
        }
        return current;
      };
      const isStaleCommit = (res) => Boolean(
        res
        && res.ok !== true
        && (res.code === 'stale' || res.code === 'stale_basis' || res.stale === true),
      );
      const MAX_FINISH_RETRIES = 3;
      let committed = false;
      for (let attemptIdx = 0; attemptIdx < MAX_FINISH_RETRIES; attemptIdx += 1) {
        const rawCurrent = store.getNode(projectId, nodeId);
        const sameAttempt = Boolean(
          rawCurrent
          && !isSandboxNode(rawCurrent)
          && (rawCurrent.currentAttempt ?? 0) === targetAttempt
          && (rawCurrent.sessionId ?? null) === targetSessionId,
        );
        if (!sameAttempt) {
          const runOnlyCommit = await kernel.executor.commit(projectId, {
            actor: { kind: 'system', id: 'gc' },
            causeId: `${nodeId}-gc-${id}`,
            mutations: [runMutation],
          });
          if (runOnlyCommit.ok !== true) throw new Error(runOnlyCommit.message ?? 'gc finish commit failed');
          committed = true;
          break;
        }
        const current = buildNodePatch(rawCurrent);
        const endCommit = await kernel.executor.commit(projectId, {
          actor: { kind: 'system', id: 'gc' },
          causeId: `${nodeId}-gc-${id}`,
          ...(Number.isInteger(current.rev) ? { basis: current.rev } : {}),
          mutations: [
            runMutation,
            {
              op: 'node.put',
              nodeId: current.id,
              node: current,
              eventType: 'gc/finished',
              eventData: {
                runId: id,
                attempt: targetAttempt,
                sessionId: targetSessionId,
                status: record.status,
                recommendation: record.output?.recommendation ?? null,
              },
            },
          ],
        });
        if (endCommit.ok === true) {
          committed = true;
          break;
        }
        if (!isStaleCommit(endCommit)) {
          throw new Error(endCommit.message ?? 'gc finish commit failed');
        }
      }
      if (!committed) {
        // Persistent concurrent contention: persist the terminal GC run record
        // durably without touching the node.
        const fallbackCommit = await kernel.executor.commit(projectId, {
          actor: { kind: 'system', id: 'gc' },
          causeId: `${nodeId}-gc-${id}`,
          mutations: [runMutation],
        });
        if (fallbackCommit.ok !== true) throw new Error(fallbackCommit.message ?? 'gc finish commit failed');
      }
      return record;
    } catch (fault) {
      reportFault('gc.run:364', fault);
      return null;
    } finally {
      inFlight.delete(key);
    }
  }

  function dispose() {
    lifetime.abort();
    disposeControlToolPolicy();
  }

  return { run, dispose };
}
