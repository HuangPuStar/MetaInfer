/**
 * Unified, idempotent session usage accounting for non-worker roles
 * (`watchdog`, `copilot`, `question`, `formal`, `library`, `intake`).
 *
 * Persistent multi-turn sessions write to a deterministic per-session `run.put`
 * id (`session-<role>-<sessionId>`). Because `kernel/mutations.js` adds only
 * the monotonic positive delta against any previously stored run with the same
 * id, repeated flushes across turns or process restarts never double-count and
 * never miss tokens.
 */
import { costOfUsage, resolveModelSelection } from './models.js';
import { reportFault } from './observability/faults.js';

export function emptyUsage() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    turns: 0,
    toolCalls: 0,
  };
}

export function mergeSessionUsage(base, delta) {
  const a = base && typeof base === 'object' ? base : emptyUsage();
  const b = delta && typeof delta === 'object' ? delta : emptyUsage();
  const inputTokens = (Number(a.inputTokens) || 0) + (Number(b.inputTokens) || 0);
  const outputTokens = (Number(a.outputTokens) || 0) + (Number(b.outputTokens) || 0);
  const cacheReadTokens = (Number(a.cacheReadTokens) || 0) + (Number(b.cacheReadTokens) || 0);
  const cacheWriteTokens = (Number(a.cacheWriteTokens) || 0) + (Number(b.cacheWriteTokens) || 0);
  const sumTotal = (Number(a.totalTokens) || 0) + (Number(b.totalTokens) || 0);
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens: sumTotal > 0 ? sumTotal : (inputTokens + outputTokens),
    turns: (Number(a.turns) || 0) + (Number(b.turns) || 0),
    toolCalls: (Number(a.toolCalls) || 0) + (Number(b.toolCalls) || 0),
  };
}

function accumulateEventsUsage(events) {
  const totals = emptyUsage();
  for (const event of events ?? []) {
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
  return totals;
}

function readLiveSessionEvents(session) {
  if (!session || typeof session.seq !== 'number' || typeof session.eventAt !== 'function') return null;
  const events = [];
  for (let seq = 0; seq < session.seq; seq += 1) {
    const ev = session.eventAt(seq);
    if (ev !== undefined) events.push(ev);
  }
  return events;
}

export async function readSessionUsage(ctx, sessionId, session = null) {
  const liveEvents = readLiveSessionEvents(session);
  const liveTotals = liveEvents ? accumulateEventsUsage(liveEvents) : emptyUsage();
  if (!ctx?.sessionQuery?.readSurface || !sessionId) return liveTotals;
  try {
    const snapshot = await ctx.sessionQuery.readSurface(sessionId);
    const surfaceTotals = accumulateEventsUsage(snapshot?.events ?? []);
    return surfaceTotals.totalTokens >= liveTotals.totalTokens ? surfaceTotals : liveTotals;
  } catch (fault) {
    if (!liveEvents) reportFault('session-usage.read', fault);
    return liveTotals;
  }
}

function sanitizeKeySegment(value) {
  return String(value ?? '').replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 96) || 'unknown';
}

export function sessionUsageRunId(role, sessionId) {
  return `session-${sanitizeKeySegment(role)}-${sanitizeKeySegment(sessionId)}`;
}

function normalizeModelRecord(model) {
  if (!model || typeof model !== 'object') return null;
  const out = {
    ...(model.provider ? { provider: model.provider } : {}),
    ...(model.model ? { model: model.model } : {}),
    ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}),
    ...(model.source ? { source: model.source } : {}),
  };
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Resolve which project + tracked role owns a persistent DSH session id
 * (`watchdog` or embedded `copilot`). Fail-closed on missing or ambiguous match.
 */
export function resolveTrackedSessionTarget(store, ctx, sessionId) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!sid || !store || typeof store.listProjects !== 'function') return null;

  const matches = [];
  for (const project of store.listProjects()) {
    if (!project?.id) continue;
    if (typeof project.watchdog?.sessionId === 'string' && project.watchdog.sessionId.trim() === sid) {
      matches.push({
        projectId: project.id,
        role: 'watchdog',
        model: project.watchdog.resolvedModel ?? project.watchdog.model ?? resolveModelSelection(ctx, project, null, 'worker'),
        startedAt: project.watchdog.createdAt ?? project.createdAt ?? Date.now(),
      });
      continue;
    }
    const copilotEntries = Array.isArray(project.copilotSessions) ? project.copilotSessions : [];
    const matchedEntry = copilotEntries.find((entry) => entry && typeof entry.id === 'string' && entry.id.trim() === sid);
    if (matchedEntry || project.activeCopilotSessionId === sid || project.copilotSessionId === sid) {
      matches.push({
        projectId: project.id,
        role: 'copilot',
        model: matchedEntry?.model ?? resolveModelSelection(ctx, project, null, 'controller'),
        startedAt: matchedEntry?.createdAt ?? project.createdAt ?? Date.now(),
      });
    }
  }
  return matches.length === 1 ? matches[0] : null;
}

export function createSessionUsageRecorder({ ctx, store, commitMutations }) {
  const inFlight = new Map();

  async function recordUsage({
    projectId,
    role,
    sessionId,
    session = null,
    model = null,
    status = 'completed',
    startedAt = null,
    usage = null,
    runId = null,
  } = {}) {
    if (!projectId || !role || typeof commitMutations !== 'function') return null;
    const keyPart = sessionId || runId;
    if (!keyPart) return null;
    const id = runId || sessionUsageRunId(role, sessionId);
    const lockKey = `${projectId}:${id}`;
    const prevTask = inFlight.get(lockKey) ?? Promise.resolve();
    const task = prevTask.catch(() => {}).then(async () => {
      const project = store?.getProject?.(projectId);
      if (!project) return null;
      const resolvedUsage = usage && typeof usage === 'object'
        ? usage
        : await readSessionUsage(ctx, sessionId, session);
      const totalTokens = Math.max(0, Number(resolvedUsage?.totalTokens) || 0);
      const selection = model ?? resolveModelSelection(ctx, project, null, role === 'watchdog' ? 'worker' : 'controller');
      const priced = costOfUsage(project, selection, resolvedUsage);
      const costUsd = Math.max(0, Number(priced?.usd) || 0);
      if (totalTokens <= 0 && costUsd <= 0) return null;

      const existing = typeof store?.getRun === 'function' ? store.getRun(projectId, id) : null;
      const prevTokens = existing?._usageCounted === true
        ? Math.max(0, Number(existing.usage?.totalTokens) || 0)
        : 0;
      const prevCost = existing?._usageCounted === true
        ? Math.max(0, Number(existing.costUsd) || 0)
        : 0;
      if (totalTokens <= prevTokens && costUsd <= prevCost) {
        return { skipped: true, id, totalTokens, costUsd };
      }

      const now = Date.now();
      const eventPrefix = /^[a-z][a-z0-9_-]*$/.test(role) ? role : 'session';
      try {
        await commitMutations(projectId, [{
          op: 'run.put',
          run: {
            id,
            projectId,
            role,
            sessionId: sessionId ?? null,
            model: normalizeModelRecord(selection),
            status,
            startedAt: existing?.startedAt ?? startedAt ?? now,
            endedAt: now,
            usage: resolvedUsage,
            costUsd,
            priced: Boolean(priced?.priced),
          },
          eventType: `${eventPrefix}/usage`,
          eventData: {
            role,
            sessionId: sessionId ?? null,
            totalTokens,
            deltaTokens: Math.max(0, totalTokens - prevTokens),
            costUsd,
          },
        }], { causeId: `usage:${role}:${id}` });
        return { recorded: true, id, deltaTokens: Math.max(0, totalTokens - prevTokens), deltaCost: Math.max(0, costUsd - prevCost) };
      } catch (fault) {
        if (fault?.code !== 'project_not_found') {
          reportFault(`session-usage.record.${role}`, fault);
        }
        return null;
      }
    });
    inFlight.set(lockKey, task);
    try {
      return await task;
    } finally {
      if (inFlight.get(lockKey) === task) inFlight.delete(lockKey);
    }
  }

  async function recordSessionEvent(session, event) {
    if (event?.type !== 'turn/end') return null;
    const sessionId = typeof session === 'string' ? session : session?.id;
    if (!sessionId) return null;
    const target = resolveTrackedSessionTarget(store, ctx, sessionId);
    if (!target) return null;
    return recordUsage({
      projectId: target.projectId,
      role: target.role,
      sessionId,
      session: typeof session === 'object' ? session : null,
      model: target.model,
      startedAt: target.startedAt,
      status: 'completed',
    });
  }

  return { recordUsage, recordSessionEvent };
}
