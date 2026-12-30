import { reportFault } from '../observability/faults.js';
import { spawn } from 'node:child_process';
import { LabError } from '../git-engine.js';
import { startActivation } from '../subagent-compat.js';
import { resolveModelSelection, validateModelSelection, costOfUsage } from '../models.js';
import { isDeferredNode } from '../kernel/runnable.js';
import { DEFAULT_DASHBOARD_SPEC, DASHBOARD_CHAT_SCHEMA, WIDGET_DATA_RESULT_SCHEMA, sanitizeDashboardSpec, normalizeWidgets, normalizeWidgetData, applyWidgetLayouts, buildWidgetPrompt, buildDashboardChatPrompt } from '../dashboard.js';
import { assertModelSchema } from '../schema-check.js';
import { NEXT_STEPS } from '../kernel/errors.js';
import { isAutoSpendBudgetExhausted } from '../dispatch/project-request.js';
import { text } from './config.js';

/**
 * Three scheduled-refresh gates for `tickDashboards()`:
 *  1. Skip when the project's spend budget (`maxTokens` / `maxCostUsd`) is exhausted.
 *  2. Skip when `project.revision` has not advanced since the last successful refresh.
 *  3. Skip when the project is inactive (no running nodes and auto is not running).
 *
 * Manual `refreshDashboard(projectId, { force: true })` bypasses these gates.
 */
export function shouldSkipScheduledDashboardRefresh({ project, dash, nodes = [], autoStatus = null }) {
  if (!project || !dash) return { skip: true, reason: 'missing_project' };
  if (isAutoSpendBudgetExhausted(project)) {
    return { skip: true, reason: 'budget_exhausted' };
  }
  const lastRun = dash.lastRun && typeof dash.lastRun === 'object' ? dash.lastRun : null;
  if (lastRun?.status === 'ok') {
    const baseline = Number.isFinite(Number(lastRun.committedRevision))
      ? Number(lastRun.committedRevision)
      : (Number.isFinite(Number(lastRun.revision)) ? Number(lastRun.revision) : null);
    if (baseline !== null && (Number(project.revision) || 0) <= baseline) {
      return { skip: true, reason: 'unchanged_revision' };
    }
  }
  const hasRunningNode = Array.isArray(nodes)
    && nodes.some((node) => node && !node.archivedAt && node.status === 'running');
  const autoRunning = autoStatus
    ? autoStatus.status === 'running'
    : (project.mode === 'auto' && project.autoState?.status === 'running');
  if (!hasRunningNode && !autoRunning) {
    return { skip: true, reason: 'project_inactive' };
  }
  return { skip: false, reason: null };
}

export function createDashboards({
  requireProject, commitMutations, commitProjectFields, ctx, store, orchestrator, kernel, auto = null,
  }) {


  const dashboardRuns = new Map();
  const dashboardChatRuns = new Map();
  const projectTimers = new Map(); // projectId -> Set<Timeout>
  const projectAborts = new Map(); // projectId -> Set<() => void>

  function trackTimer(projectId, timer) {
    timer.unref?.();
    if (!projectTimers.has(projectId)) projectTimers.set(projectId, new Set());
    projectTimers.get(projectId).add(timer);
    return () => {
      clearTimeout(timer);
      const set = projectTimers.get(projectId);
      if (set) {
        set.delete(timer);
        if (set.size === 0) projectTimers.delete(projectId);
      }
    };
  }

  function trackAbort(projectId, cancelFn) {
    if (!projectAborts.has(projectId)) projectAborts.set(projectId, new Set());
    projectAborts.get(projectId).add(cancelFn);
    return () => {
      const set = projectAborts.get(projectId);
      if (set) {
        set.delete(cancelFn);
        if (set.size === 0) projectAborts.delete(projectId);
      }
    };
  }

  function forgetProject(projectId) {
    const timers = projectTimers.get(projectId);
    if (timers) {
      for (const timer of timers) clearTimeout(timer);
      projectTimers.delete(projectId);
    }
    const aborts = projectAborts.get(projectId);
    if (aborts) {
      for (const cancel of aborts) {
        try { cancel(); } catch (fault) { reportFault('lab/dashboards.forgetProject', fault); }
      }
      projectAborts.delete(projectId);
    }
    dashboardRuns.delete(projectId);
    dashboardChatRuns.delete(projectId);
  }

  async function readDashboardSessionUsage(sessionId) {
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
      reportFault('lab/dashboards.readDashboardSessionUsage', fault);
    }
    return totals;
  }

  async function recordDashboardUsage(projectId, selection, sessionId, startedAt, status) {
    if (!sessionId || typeof commitMutations !== 'function') return;
    const project = store.getProject(projectId);
    if (!project) return;
    const usage = await readDashboardSessionUsage(sessionId);
    const priced = costOfUsage(project, selection, usage);
    if ((usage.totalTokens ?? 0) <= 0 && (priced.usd ?? 0) <= 0) return;
    const runId = `dash-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      await commitMutations(projectId, [{
        op: 'run.put',
        run: {
          id: runId,
          projectId,
          role: 'dashboard',
          sessionId,
          model: {
            provider: selection.provider,
            model: selection.model,
            ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
            source: selection.source ?? 'default',
          },
          status,
          startedAt,
          endedAt: Date.now(),
          usage,
          costUsd: priced.usd,
          priced: priced.priced,
        },
        eventType: 'dashboard/usage',
      }], { causeId: `dashboard:${projectId}:usage:${runId}` });
    } catch (fault) {
      if (fault?.code !== 'project_not_found') {
        reportFault('lab/dashboards.recordDashboardUsage', fault);
      }
    }
  }

  function dashboardOf(project) {
    const stored = project.dashboard && typeof project.dashboard === 'object' ? project.dashboard : {};
    const chat = (Array.isArray(stored.chat) ? stored.chat.slice(-60) : []).map((entry) => ({
      ...entry,
      // Attribution is structural, not a rendering choice: a chat reply is
      // agent-authored even though it is stored next to Host facts.
      source: entry?.role === 'user' ? 'human' : 'agent',
    }));
    return {
      spec: sanitizeDashboardSpec(stored.spec ?? DEFAULT_DASHBOARD_SPEC, DEFAULT_DASHBOARD_SPEC),
      widgets: Array.isArray(stored.widgets) ? stored.widgets : [],
      chat,
      lastRun: stored.lastRun ?? null,
      lastChat: stored.lastChat ?? null,
      nextRunAt: stored.nextRunAt ?? null,
      updatedAt: stored.updatedAt ?? null,
    };
  }

  /** Host-computed facts only; no widget body, chat text or agent prose. */
  function dashboardHostFacts(project) {
    const now = Date.now();
    const allNodes = store.listNodes(project.id, { includeArchived: true });
    const nodes = allNodes.filter((node) => !node.archivedAt);
    const archivedCount = allNodes.length - nodes.length;
    const running = nodes.filter((node) => node.status === 'running');
    const pools = project.config?.resourcePools ?? {};
    const held = {};
    for (const node of running) {
      for (const [key, amount] of Object.entries(node.resourcesHeld ?? {})) held[key] = (held[key] ?? 0) + amount;
    }
    const free = Object.fromEntries(Object.entries(pools).map(([key, total]) => [key, Math.max(0, Number(total) - (held[key] ?? 0))]));
    // O12: GPU, cost and narrative are structured Host facts, not prose a model
    // can rewrite. `narrative` is a stable list of sections for the UI.
    const gpuTotal = Math.max(0, Number(pools.gpu ?? 0));
    const gpuHeld = Math.max(0, Number(held.gpu ?? 0));
    const gpu = {
      total: gpuTotal,
      held: gpuHeld,
      free: Math.max(0, gpuTotal - gpuHeld),
      utilization: gpuTotal > 0 ? Number((gpuHeld / gpuTotal).toFixed(3)) : null,
      runningNodes: running.filter((node) => Number(node.needs?.gpu ?? node.resourcesHeld?.gpu ?? 0) > 0).length,
    };
    const tokensUsed = Math.max(0, Number(project.counters?.tokensUsed ?? 0));
    const costUsd = Number(project.counters?.costUsd ?? 0);
    const cost = {
      tokensUsed,
      costUsd: Number.isFinite(costUsd) ? Number(costUsd.toFixed(6)) : 0,
      maxTokens: Number(project.config?.auto?.maxTokens ?? 0),
      maxCostUsd: Number(project.config?.auto?.maxCostUsd ?? 0),
      tokenUtilization: Number(project.config?.auto?.maxTokens ?? 0) > 0
        ? Number((tokensUsed / Number(project.config.auto.maxTokens)).toFixed(3)) : null,
      costUtilization: Number(project.config?.auto?.maxCostUsd ?? 0) > 0
        ? Number((costUsd / Number(project.config.auto.maxCostUsd)).toFixed(3)) : null,
    };
    return {
      source: 'host',
      computedAt: Date.now(),
      projectRevision: project.revision ?? 0,
      counts: {
        total: nodes.length,
        running: running.length,
        planned: nodes.filter((node) => node.status === 'planned').length,
        completed: nodes.filter((node) => node.status === 'completed').length,
        failed: nodes.filter((node) => node.status === 'failed').length,
        deferred: nodes.filter((node) => isDeferredNode(node, now) || node.status === 'deferred').length,
        archived: archivedCount,
      },
      resources: pools,
      gpu,
      cost,
      narrative: {
        headline: `${running.length} running · ${nodes.filter((node) => node.status === 'planned').length} queued`,
        sections: [
          { key: 'execution', label: 'Execution', values: { running: running.length, queued: nodes.filter((node) => node.status === 'planned').length, completed: nodes.filter((node) => node.status === 'completed').length, failed: nodes.filter((node) => node.status === 'failed').length } },
          { key: 'gpu', label: 'GPU', values: gpu },
          { key: 'cost', label: 'Cost', values: cost },
        ],
      },
    };
  }

  function dashboardView(project) {
    const dash = dashboardOf(project);
    const now = Date.now();
    const staleAfterMs = Math.max(60_000, dash.spec.intervalMinutes * 2 * 60_000);
    const lastRun = dash.lastRun && typeof dash.lastRun === 'object' ? dash.lastRun : null;
    // A partial refresh is a failure for freshness purposes: at least one
    // widget did not update, so the top-level commentary must not claim fresh.
    const failed = lastRun?.status === 'error' || lastRun?.status === 'partial';
    const consecutiveFailures = Number.isInteger(lastRun?.consecutiveFailures) ? lastRun.consecutiveFailures : 0;
    const lastSuccessAt = Number.isFinite(lastRun?.lastSuccessAt)
      ? lastRun.lastSuccessAt
      : (!failed && Number.isFinite(lastRun?.endedAt) ? lastRun.endedAt : null);
    const degraded = failed && consecutiveFailures >= 3;
    const widgets = dash.widgets.map((widget) => {
      const config = widget.config && typeof widget.config === 'object' ? widget.config : {};
      const at = Number.isFinite(widget.updatedAt) ? widget.updatedAt : null;
      const ageMs = at === null ? null : Math.max(0, now - at);
      return {
        ...widget,
        dataSource: config.collector === 'script' || config.script ? 'host' : 'agent',
        ageMs,
        stale: at === null || ageMs > staleAfterMs,
        degraded,
        lastSuccessAt: at,
      };
    });
    const times = widgets.map((widget) => widget.updatedAt).filter((at) => Number.isFinite(at));
    if (Number.isFinite(lastSuccessAt)) times.push(lastSuccessAt);
    const commentaryAt = times.length > 0 ? Math.max(...times) : null;
    const ageMs = commentaryAt === null ? null : Math.max(0, now - commentaryAt);
    // `revision` is the revision the refresh actually read. The dashboard's own
    // metadata write also advances the project revision, so freshness compares
    // the post-write `committedRevision` when it is present.
    const revisionKey = Number.isInteger(lastRun?.committedRevision)
      ? lastRun.committedRevision
      : lastRun?.revision;
    const revisionChanged = Number.isInteger(revisionKey) && revisionKey !== (project.revision ?? 0);
    // A failed refresh is never evidence of freshness. Even when the project
    // revision happens to match the last successful read, the attempt failed and
    // the old commentary must stay visibly stale.
    const stale = failed || commentaryAt === null || ageMs > staleAfterMs || revisionChanged;
    const staleReason = failed
      ? (lastRun?.status === 'partial' ? 'refresh_partial' : 'refresh_failed')
      : commentaryAt === null
        ? 'never_generated'
        : revisionChanged
          ? 'revision_changed'
          : stale ? 'age' : null;
    return {
      projectId: project.id,
      ...dash,
      widgets,
      hostFacts: dashboardHostFacts(project),
      commentary: {
        source: 'agent',
        generatedAt: commentaryAt,
        lastSuccessAt,
        lastAttemptAt: Number.isFinite(lastRun?.endedAt) ? lastRun.endedAt : null,
        ageMs,
        stale,
        staleReason,
        staleAfterMs,
        failureCount: consecutiveFailures,
        degraded,
        error: typeof lastRun?.error === 'string' ? lastRun.error : null,
      },
      stale,
      ageMs,
      staleReason,
      failureCount: consecutiveFailures,
      degraded,
    };
  }

  function dashboardSnapshot(project) {
    const nodes = store.listNodes(project.id).map((node) => ({
      id: node.id,
      title: node.title,
      status: node.status,
      kind: node.kind ?? 'experiment',
      createdBy: node.createdBy,
      execution: node.execution ?? null,
      executionRun: node.executionRun ?? null,
      needs: node.needs ?? {},
      git: node.git ? { branch: node.git.branch, headCommit: node.git.headCommit } : null,
      report: node.report ?? null,
      reportText: (node.reportText ?? '').slice(0, 1200),
      error: node.error ?? null,
      timestamps: node.timestamps ?? null,
      usage: node.usage ?? null,
    }));
    const runs = store.listRuns(project.id, 20).map((run) => ({
      id: run.id,
      role: run.role,
      status: run.status,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      proposals: Array.isArray(run.output?.proposals) ? run.output.proposals.length : 0,
      error: run.error ?? null,
    }));
    const experimentNodes = nodes.filter((node) => node.kind !== 'gpu_job');
    return {
      project: { id: project.id, name: project.name, brief: project.brief, mode: project.mode, revision: project.revision },
      nodes,
      runs,
      resources: project.config?.resourcePools ?? {},
      counts: {
        total: experimentNodes.length,
        running: experimentNodes.filter((node) => node.status === 'running').length,
        completed: experimentNodes.filter((node) => node.status === 'completed').length,
        failed: experimentNodes.filter((node) => node.status === 'failed').length,
        planned: experimentNodes.filter((node) => node.status === 'planned').length,
      },
    };
  }

  function runWidgetScript(script, cwd, projectId = null) {
    return new Promise((resolve, reject) => {
      const command = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
      const args = process.platform === 'win32' ? ['/d', '/s', '/c', script] : ['-c', script];
      const child = spawn(command, args, { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      const rawTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (fault) { reportFault('lab/dashboards.timer:220', fault);} }, 120_000);
      const releaseTimer = projectId ? trackTimer(projectId, rawTimer) : () => clearTimeout(rawTimer);
      const releaseAbort = projectId
        ? trackAbort(projectId, () => { try { child.kill('SIGKILL'); } catch {} })
        : () => {};
      const cleanup = () => { releaseTimer(); releaseAbort(); };
      child.stdout?.on('data', (chunk) => { if (stdout.length < 2_000_000) stdout += chunk.toString(); });
      child.stderr?.on('data', (chunk) => { if (stderr.length < 100_000) stderr += chunk.toString(); });
      child.once('error', (error) => { cleanup(); reject(error); });
      child.once('close', (code) => {
        cleanup();
        if (code !== 0) {
          reject(new LabError('dashboard_script_failed', `widget script exited with code ${code}: ${stderr.trim().slice(0, 1000)}`, 500));
          return;
        }
        try {
          const parsed = JSON.parse(stdout);
          resolve(normalizeWidgetData(parsed?.data ?? parsed));
        } catch (error) {
          reject(error instanceof LabError ? error : new LabError('dashboard_script_invalid', `widget script did not return JSON data: ${error instanceof Error ? error.message : String(error)}`, 500));
        }
      });
    });
  }

  async function runDashboardAgent(project, prompt, outputSchema = WIDGET_DATA_RESULT_SCHEMA) {
    if (!ctx.subagents || !orchestrator) throw new LabError('unavailable', 'dashboard agent runtime is unavailable', 503);
    assertModelSchema(outputSchema, 'dashboard');
    const controller = await orchestrator.ensureController(project);
    const resolvedModel = resolveModelSelection(ctx, project, null, 'dashboard');
    const model = resolvedModel.provider && resolvedModel.model && ctx.llm
      ? await validateModelSelection(ctx, project, resolvedModel)
      : resolvedModel;
    const deadlineMs = 600_000;
    // A dashboard edit is one very large structured_output call (the agent returns the
    // whole widget list), and a provider can end the turn with an unusable tool payload
    // (e.g. MALFORMED_RESPONSE). One retry keeps a single bad stream from losing the edit.
    const maxAttempts = 2;
    let lastReason = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const attemptStartedAt = Date.now();
      const abort = new AbortController();
      let activation = null;
      let timedOut = false;
      let attemptStatus = 'failed';
      const rawTimer = setTimeout(() => {
        timedOut = true;
        abort.abort();
        try { activation?.dispose?.().catch?.(fault => reportFault('lab/dashboards.timer:258', fault)); } catch (fault) { reportFault('lab/dashboards.timer:258', fault);}
      }, deadlineMs);
      const releaseTimer = trackTimer(project.id, rawTimer);
      const releaseAbort = trackAbort(project.id, () => {
        abort.abort();
        try { activation?.dispose?.().catch?.(() => {}); } catch {}
      });
      let releaseRejectTimer = () => {};
      const attemptPrompt = attempt === 1
        ? prompt
        : `${prompt}\n\n# Retry\nThe previous attempt ended with an unusable tool payload (invalid JSON).\nProduce the same content again, but keep every string short (aim for <= 600 characters per widget query) so the structured_output payload stays small and valid.`;
      try {
        activation = await startActivation(ctx, {
          provider: 'spawn',
          label: `mir-dashboard/${project.id}`,
          delivery: 'caller',
          signal: abort.signal,
          request: {
            parent: controller,
            cwd: project.repo.path,
            prompt: [{ type: 'text', text: attemptPrompt }],
            agentPreset: 'lab-dashboard',
            agentOptions: {
              provider: model.provider,
              model: model.model,
              ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}),
            },
            outputSchema,
          },
        });
        const timeout = new Promise((_, reject) => {
          const rejectTimer = setTimeout(
            () => reject(new LabError('dashboard_timeout', `dashboard agent did not finish within ${Math.round(deadlineMs / 1000)}s`, 504)),
            deadlineMs + 500,
          );
          releaseRejectTimer = trackTimer(project.id, rejectTimer);
        });
        const result = await Promise.race([activation.result, timeout]);
        if (timedOut) throw new LabError('dashboard_timeout', `dashboard agent did not finish within ${Math.round(deadlineMs / 1000)}s`, 504);
        if (result.stopReason === 'completed' && result.structured) {
          attemptStatus = 'completed';
          return { result: result.structured, agentSessionId: activation.childId ?? null };
        }
        lastReason = result.stopReason ?? 'unknown';
        if (result.stopReason !== 'error') break;
      } finally {
        releaseTimer();
        releaseRejectTimer();
        releaseAbort();
        const childId = activation?.childId ?? null;
        try { await activation?.dispose(); } catch (fault) { reportFault('lab/dashboards.runDashboardAgent:294', fault);}
        if (childId) {
          await recordDashboardUsage(project.id, model, childId, attemptStartedAt, attemptStatus);
        }
      }
    }
    throw new LabError('dashboard_agent_failed', `dashboard agent stopped: ${lastReason ?? 'unknown'}`, 500);
  }

  async function refreshDashboard(projectId, options = {}) {
    if (dashboardRuns.has(projectId)) return dashboardRuns.get(projectId);
    const project = requireProject(projectId);
    const current = dashboardOf(project);
    if (current.spec.enabled !== true && options.force !== true) {
      throw new LabError('dashboard_disabled', 'dashboard is disabled', 409);
    }
    if (current.widgets.length === 0) {
      throw new LabError('dashboard_empty', 'dashboard has no widgets to refresh', 409);
    }
    const task = (async () => {
      const startedAt = Date.now();
      // The revision the refresh actually starts from. The outer `project`
      // snapshot can predate a successful commit by two revisions; recording it
      // made every later view look permanently revision_changed.
      const readRevision = requireProject(projectId).revision ?? 0;
      await store.withProjectLock(projectId, async () => {
        const locked = requireProject(projectId);
        const baseDashboard = structuredClone(locked.dashboard ?? {});
        const previous = baseDashboard.lastRun && typeof baseDashboard.lastRun === 'object'
          ? baseDashboard.lastRun
          : {};
        const nextDashboard = {
          ...baseDashboard,
          lastRun: {
            ...previous,
            status: 'running',
            startedAt,
            revision: previous.revision ?? null,
            lastSuccessAt: previous.lastSuccessAt
              ?? (previous.status !== 'error' && Number.isFinite(previous.endedAt) ? previous.endedAt : null),
            consecutiveFailures: previous.consecutiveFailures ?? 0,
            error: null,
          },
        };
        await commitProjectFields(projectId, { dashboard: nextDashboard });
      });
      const errors = [];
      let updated = 0;
      const widgets = [];
      // Each widget owns its own collector; refresh them independently.
      for (const widget of current.widgets) {
        const config = widget.config && typeof widget.config === 'object' ? widget.config : {};
        try {
          let data;
          let agentSessionId = null;
          if (config.collector === 'script' || config.script) {
            if (!config.script) throw new LabError('widget_script_required', 'widget script is empty', 400);
            data = await runWidgetScript(config.script, project.repo.path, projectId);
          } else {
            const generated = await runDashboardAgent(
              requireProject(projectId),
              buildWidgetPrompt(requireProject(projectId), widget, dashboardSnapshot(requireProject(projectId))),
              WIDGET_DATA_RESULT_SCHEMA,
            );
            data = normalizeWidgetData(generated.result.data);
            agentSessionId = generated.agentSessionId;
          }
          widgets.push({
            ...widget,
            data,
            updatedAt: Date.now(),
            lastRefresh: { status: 'ok', at: Date.now(), agentSessionId, error: null },
          });
          updated += 1;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          // A collector agent can die for reasons unrelated to the widget's data
          // (model transport faults, structured-output parse failures). Without a
          // fallback the entire dashboard goes stale while the numbers are sitting
          // in the project store, and every later refresh repeats the same death.
          // When a fallback script is available, collect deterministically instead
          // so a flaky model can never take the dashboard down with it.
          const fallback = typeof config.fallbackScript === 'string' && config.fallbackScript.trim()
            ? config.fallbackScript
            : (process.env.DSH_DASHBOARD_FALLBACK_SCRIPT ?? '');
          if (fallback.trim()) {
            try {
              const data = await runWidgetScript(fallback, project.repo.path, projectId);
              widgets.push({
                ...widget,
                data,
                updatedAt: Date.now(),
                lastRefresh: {
                  status: 'ok',
                  at: Date.now(),
                  agentSessionId: null,
                  error: null,
                  dataSource: 'script-fallback',
                  fallbackReason: message,
                },
              });
              updated += 1;
              // G1: even a marker event goes through the kernel. The refresh
              // already holds the project lock, so commitMutations takes the
              // locked path (commitLocked behind a write permit).
              await commitMutations(projectId, [{
                op: 'event.record',
                type: 'dashboard/fallback_used',
                data: { widgetId: widget.id, reason: message },
              }], { causeId: `dashboard:${projectId}:fallback:${widget.id}` });
              continue;
            } catch (fallbackError) {
              const fallbackMessage = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
              errors.push({
                widgetId: widget.id,
                title: widget.title,
                error: `${message}; fallback failed: ${fallbackMessage}`,
                code: typeof error?.code === 'string' ? error.code : 'error',
              });
              widgets.push({
                ...widget,
                lastRefresh: {
                  status: 'error',
                  at: Date.now(),
                  agentSessionId: null,
                  error: `${message}; fallback failed: ${fallbackMessage}`,
                },
              });
              continue;
            }
          }
          errors.push({
            widgetId: widget.id,
            title: widget.title,
            error: message,
            code: typeof error?.code === 'string' ? error.code : 'error',
          });
          widgets.push({
            ...widget,
            lastRefresh: { status: 'error', at: Date.now(), agentSessionId: null, error: message },
          });
        }
      }
      const now = Date.now();
      const status = errors.length === 0 ? 'ok' : updated > 0 ? 'partial' : 'error';
      const failed = status !== 'ok';
      const refreshedById = new Map(widgets.map((entry) => [entry.id, entry]));
      await store.withProjectLock(projectId, async () => {
        const locked = store.getProject(projectId);
        if (!locked) return;
        const baseDashboard = structuredClone(locked.dashboard ?? {});
        const liveDash = dashboardOf(locked);
        const liveSpec = liveDash.spec;
        // Merge refreshed data onto the latest stored widgets so concurrent
        // layout/spec/chat edits are never clobbered.
        const mergedWidgets = structuredClone(liveDash.widgets).map((liveWidget) => {
          const refreshed = refreshedById.get(liveWidget.id);
          if (!refreshed) return liveWidget;
          return {
            ...liveWidget,
            ...(refreshed.data !== undefined ? { data: structuredClone(refreshed.data) } : {}),
            ...(refreshed.updatedAt !== undefined ? { updatedAt: refreshed.updatedAt } : {}),
            ...(refreshed.lastRefresh !== undefined ? { lastRefresh: structuredClone(refreshed.lastRefresh) } : {}),
          };
        });
        const previous = baseDashboard.lastRun && typeof baseDashboard.lastRun === 'object'
          ? baseDashboard.lastRun
          : {};
        const previousFailures = Number.isInteger(previous.consecutiveFailures) ? previous.consecutiveFailures : 0;
        const consecutiveFailures = failed ? previousFailures + 1 : 0;
        // Preserve the last success on failure; do not copy this attempt's
        // revision or timestamp into the freshness inputs.
        const lastSuccessAt = failed
          ? (Number.isFinite(previous.lastSuccessAt)
            ? previous.lastSuccessAt
            : (!['error', 'partial'].includes(previous.status) && Number.isFinite(previous.endedAt) ? previous.endedAt : null))
          : now;
        const intervalMs = Math.max(60_000, liveSpec.intervalMinutes * 60_000);
        // Exponential backoff after total failures, capped at 30 minutes. This
        // is the degradation: a broken dashboard stops hammering its collector.
        const backoffMs = failed
          ? Math.min(30 * 60_000, intervalMs * (2 ** Math.min(consecutiveFailures - 1, 4)))
          : intervalMs;
        const nextDashboard = {
          ...baseDashboard,
          spec: liveSpec,
          widgets: mergedWidgets,
          lastRun: {
            status,
            startedAt,
            endedAt: now,
            durationMs: now - startedAt,
            // Record the revision the data actually came from; the dashboard
            // write itself advances the project revision, so keep the
            // post-write revision separately for the freshness comparison.
            revision: failed ? (previous.revision ?? null) : readRevision,
            dataRevision: failed ? (previous.dataRevision ?? null) : readRevision,
            committedRevision: failed ? (previous.committedRevision ?? null) : ((locked.revision ?? 0) + 1),
            lastSuccessAt,
            consecutiveFailures,
            failedAt: failed ? now : (previous.failedAt ?? null),
            updated,
            errors,
            error: errors.length > 0 ? `${errors.length} widget(s) failed` : null,
            errorCode: errors[0]?.code ?? null,
            errorHint: errors[0]?.code ? (NEXT_STEPS[errors[0].code] ?? NEXT_STEPS.error) : null,
          },
          updatedAt: now,
          nextRunAt: liveSpec.enabled ? now + backoffMs : null,
        };
        await commitProjectFields(projectId, { dashboard: nextDashboard }, {
          eventType: status === 'ok' ? 'dashboard/updated' : status === 'partial' ? 'dashboard/partial' : 'dashboard/failed',
          eventData: { updated, errors: errors.length, durationMs: now - startedAt, consecutiveFailures },
        });
      });
      return dashboardView(requireProject(projectId));
    })();
    dashboardRuns.set(projectId, task);
    // A completed run must not become a permanent memoized response: the next
    // refresh has to collect fresh data. Keep the in-flight dedupe only.
    task.finally(() => {
      if (dashboardRuns.get(projectId) === task) dashboardRuns.delete(projectId);
    }).catch(fault => reportFault('lab/dashboards.refreshDashboard:495', fault));
    return task;
  }

  async function chatDashboard(projectId, textValue) {
    const text = typeof textValue === 'string' ? textValue.trim() : '';
    if (!text) throw new LabError('bad_request', 'dashboard chat text is required', 400);
    if (text.length > 8000) throw new LabError('bad_request', 'dashboard chat text is too long', 400);
    if (dashboardChatRuns.has(projectId)) return getDashboard(projectId);
    const project = requireProject(projectId);
    const current = dashboardOf(project);
    const at = Date.now();
    const userMessage = { role: 'user', text, at };
    const pendingMessage = { role: 'assistant', text: 'Dashboard agent is working…', at, pending: true };
    const history = [...current.chat, userMessage].slice(-60);
    await store.withProjectLock(projectId, async () => {
      const locked = requireProject(projectId);
      const baseDashboard = structuredClone(locked.dashboard ?? {});
      const nextDashboard = {
        ...baseDashboard,
        spec: current.spec,
        widgets: current.widgets,
        chat: [...history, pendingMessage].slice(-60),
        lastChat: { status: 'running', startedAt: at },
      };
      await commitProjectFields(projectId, { dashboard: nextDashboard });
    });
    const task = (async () => {
      try {
        try {
          const generated = await runDashboardAgent(
            requireProject(projectId),
            buildDashboardChatPrompt(requireProject(projectId), current.spec, dashboardSnapshot(requireProject(projectId)), current.widgets, history, text),
            DASHBOARD_CHAT_SCHEMA,
          );
          const widgets = normalizeWidgets(generated.result.widgets ?? [], current.widgets);
          const requestedSpec = generated.result.spec && typeof generated.result.spec === 'object'
            ? generated.result.spec
            : null;
          const nextSpec = requestedSpec
            ? sanitizeDashboardSpec({ ...current.spec, ...requestedSpec }, current.spec)
            : current.spec;
          const assistantMessage = {
            role: 'assistant',
            text: typeof generated.result.reply === 'string' && generated.result.reply.trim() ? generated.result.reply.trim() : 'Dashboard updated.',
            at: Date.now(),
          };
          await store.withProjectLock(projectId, async () => {
            const locked = store.getProject(projectId);
            if (!locked) return;
            const baseDashboard = structuredClone(locked.dashboard ?? {});
            const nextDashboard = {
              ...baseDashboard,
              spec: nextSpec,
              widgets,
              chat: [...history, assistantMessage].slice(-60),
              lastChat: { status: 'ok', startedAt: at, endedAt: Date.now(), agentSessionId: generated.agentSessionId },
              updatedAt: Date.now(),
              nextRunAt: nextSpec.enabled ? Date.now() + nextSpec.intervalMinutes * 60_000 : null,
            };
            await commitProjectFields(projectId, { dashboard: nextDashboard }, {
              eventType: 'dashboard/chat',
              eventData: { widgetCount: widgets.length },
            });
          });
        } catch (error) {
          if (error?.code === 'project_not_found' || !store.getProject(projectId)) return;
          await store.withProjectLock(projectId, async () => {
            const locked = store.getProject(projectId);
            if (!locked) return;
            const baseDashboard = structuredClone(locked.dashboard ?? {});
            const nextDashboard = {
              ...baseDashboard,
              chat: [...history, { role: 'assistant', text: `Dashboard update failed: ${error instanceof Error ? error.message : String(error)}`, at: Date.now(), error: true }].slice(-60),
              lastChat: { status: 'error', startedAt: at, endedAt: Date.now(), error: error instanceof Error ? error.message : String(error) },
            };
            await commitProjectFields(projectId, { dashboard: nextDashboard });
          });
        }
      } catch (outerFault) {
        if (outerFault?.code !== 'project_not_found') {
          reportFault('lab/dashboards.chatDashboard:task', outerFault);
        }
      } finally {
        if (dashboardChatRuns.get(projectId) === task) dashboardChatRuns.delete(projectId);
      }
    })();
    dashboardChatRuns.set(projectId, task);
    return getDashboard(projectId);
  }

  function withLock(projectId, fn) {
    return typeof store.withProjectLock === 'function' ? store.withProjectLock(projectId, fn) : fn();
  }

  async function updateDashboardLayout(projectId, layouts) {
    if (!Array.isArray(layouts)) throw new LabError('bad_request', 'layouts must be an array', 400);
    await withLock(projectId, async () => {
      const project = requireProject(projectId);
      const current = dashboardOf(project);
      const allowed = new Set(current.widgets.map((widget) => widget.id));
      const safe = layouts.filter((entry) => entry && typeof entry.id === 'string' && allowed.has(entry.id));
      await commitProjectFields(projectId, {
        dashboard: {
          ...(project.dashboard ?? {}),
          widgets: applyWidgetLayouts(current.widgets, safe),
          updatedAt: Date.now(),
        },
      });
    });
    return { ...dashboardView(requireProject(projectId)), running: dashboardRuns.has(projectId) };
  }

  async function getDashboard(projectId, actor = null) {
    const initial = requireProject(projectId);
    const initialDash = dashboardOf(initial);
    if (initialDash.lastChat?.status === 'running' && !dashboardChatRuns.has(projectId)) {
      await withLock(projectId, async () => {
        const project = requireProject(projectId);
        const dash = dashboardOf(project);
        if (dash.lastChat?.status !== 'running' || dashboardChatRuns.has(projectId)) return;
        const message = 'Dashboard chat was interrupted or timed out. Please retry.';
        await commitProjectFields(projectId, {
          dashboard: {
            ...(project.dashboard ?? {}),
            chat: [
              ...dash.chat.filter((entry) => !entry?.pending),
              { role: 'assistant', text: message, at: Date.now(), error: true },
            ].slice(-60),
            lastChat: {
              ...(dash.lastChat ?? {}),
              status: 'error',
              endedAt: Date.now(),
              error: message,
            },
          },
        }, { actor: actor ?? { kind: 'system', id: 'dashboard-watchdog' } });
      });
    }
    return { ...dashboardView(requireProject(projectId)), running: dashboardRuns.has(projectId), chatting: dashboardChatRuns.has(projectId) };
  }

  async function updateDashboard(projectId, input) {
    await withLock(projectId, async () => {
      const project = requireProject(projectId);
      const current = dashboardOf(project);
      const spec = sanitizeDashboardSpec(input?.spec ?? input, current.spec);
      const next = {
        ...(project.dashboard ?? {}),
        spec,
        widgets: current.widgets,
        chat: current.chat,
        lastRun: current.lastRun,
        lastChat: current.lastChat,
        updatedAt: Date.now(),
        nextRunAt: spec.enabled ? Date.now() + spec.intervalMinutes * 60_000 : null,
      };
      await commitProjectFields(projectId, { dashboard: next }, {
        eventType: 'dashboard/spec_updated',
        eventData: { enabled: spec.enabled, intervalMinutes: spec.intervalMinutes },
      });
    });
    return { ...dashboardView(requireProject(projectId)), running: dashboardRuns.has(projectId), chatting: dashboardChatRuns.has(projectId) };
  }

  async function tickDashboards() {
    for (const project of store.listProjects()) {
      const dash = dashboardOf(project);
      if (!dash.spec.enabled) continue;
      if (dash.widgets.length === 0) continue;
      if (dash.nextRunAt !== null && dash.nextRunAt > Date.now()) continue;
      if (dashboardRuns.has(project.id)) continue;
      const nodes = typeof store.listNodes === 'function' ? store.listNodes(project.id) : [];
      const autoStatus = typeof auto?.statusOf === 'function' ? auto.statusOf(project.id) : null;
      if (shouldSkipScheduledDashboardRefresh({ project, dash, nodes, autoStatus }).skip) continue;
      refreshDashboard(project.id, { force: false }).catch(fault => reportFault('lab/dashboards.tickDashboards:642', fault));
    }
  }

  function startDashboardScheduler() {
    const timer = setInterval(() => {
      tickDashboards().catch(fault => reportFault('lab/dashboards.timer:648', fault));
    }, 30_000);
    timer.unref?.();
    return () => {
      clearInterval(timer);
      for (const projectId of [...new Set([...projectTimers.keys(), ...projectAborts.keys()])]) {
        forgetProject(projectId);
      }
    };
  }

  return {
    refreshDashboard,
    chatDashboard,
    updateDashboardLayout,
    getDashboard,
    updateDashboard,
    tickDashboards,
    startDashboardScheduler,
    forgetProject,
  };
}
