import { reportFault } from '../observability/faults.js';
import { LabError } from '../git-engine.js';
import { resolveModelSelection } from '../models.js';
import { newSessionId } from '../store.js';
import { text } from './config.js';

export function createCopilot({
  requireProject, commitProjectFields, getState, getEvents, getCluster, listRuns, getRun,
  ctx, store, orchestrator, auto,
  }) {


  // ---------------------------------------------------------------------------
  // Project copilot chat: one project-scoped, read-oriented discussion agent per
  // turn. The Host supplies a complete state snapshot and the agent may call the
  // global metainfer_lab tool for live inspection. Persisted in project.chatLog.
  // ---------------------------------------------------------------------------
  const CHAT_LIMIT = 8000;
  const CHAT_HISTORY = 24;
  const CHAT_TIMEOUT_MS = 150_000;
  const chatLocks = new Map();

  function chatTextOf(blocks) {
    if (!Array.isArray(blocks)) return '';
    return blocks
      .map((block) => (block && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
      .filter(Boolean)
      .join('\n')
      .trim();
  }

  function chatMessagesOf(project) {
    return (Array.isArray(project.chatLog) ? project.chatLog : []).map((message) => ({
      id: String(message.id ?? ''),
      role: message.role === 'assistant' ? 'assistant' : (message.role === 'error' ? 'error' : 'user'),
      text: String(message.text ?? ''),
      at: Number(message.at ?? 0),
    }));
  }

  function compactStateForChat(projectId) {
    const project = requireProject(projectId);
    const state = getState(projectId);
    const runs = listRuns(projectId, 20);
    const events = store.recentEvents(projectId, 40);
    const autoState = auto ? auto.statusOf(projectId) : { status: 'off', pauseReason: null };
    const nodes = (state.nodes ?? []).map((node) => ({
      id: node.id,
      title: node.title,
      status: node.status,
      parentId: node.parentId ?? null,
      parentIds: node.parentIds ?? undefined,
      needs: node.needs ?? {},
      timeboxMinutes: Math.round(((node.timeboxMs ?? 0) / 60000) * 10) / 10,
      deadlineAt: node.deadlineAt ?? null,
      headCommit: node.git?.headCommit ?? null,
      model: node.modelResolved ?? node.model ?? null,
      report: node.report?.summary ?? (node.reportText ? String(node.reportText).slice(0, 1200) : null),
      error: node.error?.message ?? null,
      sealed: node.sealed === true,
      isLeaf: node.isLeaf === true,
      attempts: (node.attempts ?? []).map((attempt) => ({
        index: attempt.index, status: attempt.status ?? null, stopReason: attempt.stopReason ?? null,
        model: attempt.model ?? null, startedAt: attempt.startedAt ?? null, endedAt: attempt.endedAt ?? null,
      })),
      usage: node.usage ?? null,
    }));
    const runRows = (runs.runs ?? []).slice(0, 20).map((run) => ({
      id: run.id,
      role: run.role,
      lens: run.lens ?? null,
      status: run.status,
      sessionId: run.sessionId,
      startedAt: run.startedAt ?? null,
      endedAt: run.endedAt ?? null,
      model: run.model ?? null,
      analysis: typeof run.analysis === 'string' ? run.analysis.slice(0, 1600) : null,
      error: run.error ?? null,
      errorCode: run.errorCode ?? null,
      errorDetail: run.errorDetail ?? null,
      retryable: run.retryable ?? null,
      partialOutput: typeof run.partialOutput === 'string' ? run.partialOutput.slice(0, 1000) : null,
      createdNodeIds: run.createdNodeIds ?? undefined,
      startedNodeIds: run.startedNodeIds ?? undefined,
      output: run.output ? JSON.stringify(run.output).slice(0, 3000) : null,
    }));
    return {
      project: {
        id: project.id,
        name: project.name,
        brief: project.brief,
        mode: project.mode,
        repoPath: project.repo?.path,
        worktreeRoot: project.repo?.worktreeRoot,
        createdAt: project.createdAt,
        revision: project.revision,
        config: {
          resourcePools: project.config?.resourcePools ?? {},
          maxRunningNodes: project.config?.maxRunningNodes,
          maxNodes: project.config?.maxNodes,
          nodeTimeoutMinutes: project.config?.nodeTimeoutMinutes,
          models: project.config?.models ?? {},
          advisor: project.config?.advisor ?? {},
          auto: project.config?.auto ?? {},
        },
      },
      nodes,
      edges: state.edges ?? [],
      resources: state.resources ?? {},
      auto: autoState,
      cluster: state.cluster ?? { enabled: false },
      runs: runRows,
      cycles: runs.cycles ?? [],
      events: events.slice(-40).map((event) => ({
        seq: event.seq,
        at: event.at,
        type: event.type,
        nodeId: event.nodeId ?? null,
        data: event.data ?? null,
      })),
    };
  }

  function chatPrompt(project, userText) {
    const all = chatMessagesOf(project);
    const history = (all.length > 0 && all[all.length - 1].role === 'user' ? all.slice(0, -1) : all).slice(-CHAT_HISTORY);
    const historyText = history.length > 0
      ? history.map((message) => `${message.role === 'assistant' ? 'Assistant' : message.role === 'error' ? 'System error' : 'User'}: ${message.text}`).join('\n\n')
      : '(no previous messages)';
    return [
      'You are the project-level copilot of MetaInfer Research Lab.',
      `Project id: ${project.id}`,
      `Project name: ${project.name}`,
      'You have read access to the whole project through the metainfer_lab tool: use',
      `  metainfer_lab({action:"state", projectId:"${project.id}"})`,
      `  metainfer_lab({action:"runs", projectId:"${project.id}"}) / action:"run" with runId`,
      `  metainfer_lab({action:"transcript", projectId:"${project.id}", nodeId:"..."})`,
      `  metainfer_lab({action:"cluster", projectId:"${project.id}"})`,
      'The Host also embeds a recent complete snapshot below. Prefer live tool data when freshness matters.',
      'You may analyze, explain, compare, summarize, and propose next steps. Treat the project as',
      'READ-ONLY unless the human explicitly asks you to mutate it; never start/stop/cancel/retry',
      'experiments on your own. Answer in the language of the user. Cite node/run ids where useful.',
      '',
      '# Conversation so far',
      historyText,
      '',
      '# Recent project state snapshot',
      JSON.stringify(compactStateForChat(project.id), null, 2),
      '',
      '# Current user message',
      userText,
    ].join('\n');
  }

  async function saveChatMessage(projectId, message) {
    return store.withProjectLock(projectId, async () => {
      const project = requireProject(projectId);
      const log = Array.isArray(project.chatLog) ? project.chatLog.slice() : [];
      log.push({ id: `chat-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, ...message });
      await commitProjectFields(projectId, { chatLog: log.slice(-80) });
      return chatMessagesOf(requireProject(projectId));
    });
  }

  async function clearProjectChat(projectId) {
    return store.withProjectLock(projectId, async () => {
      const project = requireProject(projectId);
      await commitProjectFields(projectId, { chatLog: [] });
      return { projectId, messages: [] };
    });
  }

  // ---------------------------------------------------------------------------
  // Persistent project Copilot session: a root lab-chat agent with a scoped,
  // read-only project-context tool. The Client embeds the native DSH
  // Conversation for this session in a large drawer, so history/trajectory/live
  // thinking are native while the agent still has full project visibility.
  // ---------------------------------------------------------------------------
  const copilotLocks = new Map(); // projectId -> Promise

  async function copilotContext(projectId, input = {}) {
    const action = typeof input?.action === 'string' ? input.action : 'snapshot';
    if (action === 'state') return getState(projectId);
    if (action === 'runs') return listRuns(projectId);
    if (action === 'run') return getRun(projectId, input?.runId);
    if (action === 'events') return getEvents(projectId, input?.after ?? 0);
    if (action === 'cluster') return getCluster(projectId);
    if (action === 'node') {
      const node = store.getNode(projectId, input?.nodeId);
      if (!node) throw new LabError('node_not_found', `unknown node: ${input?.nodeId}`, 404);
      return { node };
    }
    if (action === 'snapshot') return compactStateForChat(projectId);
    throw new LabError('bad_request', `unknown copilot context action: ${action}`, 400);
  }

  function copilotToolDefinition(projectId) {
    return {
      name: 'lab_project_context',
      description:
        'Read the complete state of the current MetaInfer Research Lab project (read-only): ' +
        'snapshot/state/nodes/runs/run/events/cluster. Use this whenever the human asks about ' +
        'project progress, reports, failures, resources or next steps.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['snapshot', 'state', 'runs', 'run', 'events', 'cluster', 'node'],
          },
          nodeId: { type: 'string' },
          runId: { type: 'string' },
          after: { type: 'number' },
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
        render: (args, value) => {
          const text = value && typeof value.result === 'string' ? value.result : JSON.stringify(value);
          return [{ type: 'text', text: text.length > 30_000 ? `${text.slice(0, 30_000)}\n…[truncated]` : text }];
        },
      },
      timeoutMs: 60_000,
      async execute(args) {
        const data = await copilotContext(projectId, args ?? {});
        return { result: JSON.stringify(data) };
      },
    };
  }

  function copilotDescriptor(project, model) {
    const descriptor = {
      version: 3,
      mode: 'continuable',
      provider: 'spawn',
      label: `mirl-copilot/${project.id}`,
    };
    if (model && typeof model.provider === 'string') descriptor.agentProvider = model.provider;
    if (model && typeof model.model === 'string') descriptor.agentModel = model.model;
    if (model && typeof model.reasoningEffort === 'string') descriptor.agentReasoningEffort = model.reasoningEffort;
    return descriptor;
  }

  /** Append the durable child descriptor if an older Copilot session lacks it. */
  function ensureCopilotDescriptor(session, project, model) {
    if (!session || typeof session.append !== 'function') return;
    const header = session.header || {};
    if (header.origin !== 'subagent') return;
    const hasPreset = session.ownEvents().some((event) => event.type === 'agent-preset/selected');
    if (!hasPreset) session.append('agent-preset/selected', { agentPreset: 'lab-chat' });
    const hasDescriptor = session.ownEvents().some((event) => event.type === 'subagent/descriptor');
    if (!hasDescriptor) session.append('subagent/descriptor', copilotDescriptor(project, model));
  }

  function catalogCopilotChild(project, childId, childCreatedAt, controllerSessionId = project.controllerSessionId) {
    if (!controllerSessionId) return;
    const parent = typeof ctx.sessions?.get === 'function' ? ctx.sessions.get(controllerSessionId) : null;
    if (!parent || typeof parent.append !== 'function') return;
    const known = parent.ownEvents().some((event) => (
      event.type === 'subagent/catalog'
      && event.data
      && event.data.childId === childId
    ));
    if (known) return;
    parent.append('subagent/catalog', {
      version: 0,
      childId,
      childCreatedAt: Number(childCreatedAt) || Date.now(),
      mode: 'continuable',
      label: `mirl-copilot/${project.id}`,
    });
  }

  async function setupCopilot(project, model, agentCtx, agent) {
    const session = agent && agent.session ? agent.session : null;
    ensureCopilotDescriptor(session, project, model);
    await ctx.agentPresets.mount(agentCtx, 'lab-chat');
    agentCtx.tools.register(copilotToolDefinition(project.id));
  }

  /** Normalized Copilot session list, including one legacy visible session. */
  function copilotEntriesOf(project) {
    const entries = Array.isArray(project.copilotSessions)
      ? project.copilotSessions
          .filter((entry) => entry && typeof entry.id === 'string' && entry.id)
          .map((entry) => ({
            id: entry.id,
            title: typeof entry.title === 'string' && entry.title.trim() ? entry.title.trim() : 'Copilot',
            createdAt: Number(entry.createdAt) || 0,
            updatedAt: Number(entry.updatedAt) || 0,
            private: entry.private !== false,
            ...(entry.model !== undefined ? { model: entry.model } : {}),
          }))
      : [];
    if (entries.length === 0 && typeof project.copilotSessionId === 'string' && project.copilotSessionId) {
      // Pre-private Copilot sessions were created as root sessions and are
      // visible in the DSH workspace. Keep them listed as legacy history.
      entries.push({
        id: project.copilotSessionId,
        title: 'Copilot (legacy)',
        createdAt: Number(project.updatedAt) || 0,
        updatedAt: Number(project.updatedAt) || 0,
        private: false,
      });
    }
    return entries;
  }

  function copilotSummaryOf(project) {
    const sessions = copilotEntriesOf(project);
    const active = typeof project.activeCopilotSessionId === 'string'
      ? project.activeCopilotSessionId
      : '';
    return {
      sessions,
      activeSessionId: sessions.some((entry) => entry.id === active && entry.private) ? active : null,
      // The model a NEW Copilot session would use right now (the controller role).
      controllerModel: resolveModelSelection(ctx, project, null, 'controller'),
    };
  }

  async function rememberCopilotSession(projectId, sessionId, title, existing) {
    return store.withProjectLock(projectId, async () => {
      const current = requireProject(projectId);
      const sessions = copilotEntriesOf(current);
      const previous = existing ?? sessions.find((entry) => entry.id === sessionId);
      const next = sessions.filter((entry) => entry.id !== sessionId);
      next.unshift({
        id: sessionId,
        title: title || previous?.title || `Copilot ${sessions.filter((entry) => entry.private).length + 1}`,
        createdAt: previous?.createdAt || Date.now(),
        updatedAt: Date.now(),
        private: true,
        ...(previous?.model !== undefined ? { model: previous.model } : {}),
      });
      await commitProjectFields(projectId, {
        copilotSessions: next,
        activeCopilotSessionId: sessionId,
        // Backward-compatible alias for older client builds / status consumers.
        copilotSessionId: sessionId,
      });
      return copilotSummaryOf(requireProject(projectId));
    });
  }

  async function createPrivateCopilotSession(projectId, title = '') {
    const initialProject = requireProject(projectId);
    // Legacy root sessions keep their id, history and project link: creating a
    // new private conversation must not archive them.
    if (!initialProject.controllerSessionId) throw new LabError('bad_request', 'project has no controller session', 400);
    const controller = await orchestrator.ensureController(initialProject);
    // Dynamically resolve the current controllerSessionId after ensureController
    // in case controller rotation minted a new root controller session.
    const project = requireProject(projectId);
    const controllerSessionId = project.controllerSessionId || controller?.session?.id || initialProject.controllerSessionId;
    if (!controllerSessionId) throw new LabError('bad_request', 'project has no controller session', 400);
    const model = resolveModelSelection(ctx, project, null, 'controller');
    const sessionId = newSessionId();
    const handle = await ctx.agents.create({
      sessionId,
      meta: {
        cwd: project.repo.path,
        origin: 'subagent',
        parentSession: controllerSessionId,
        delegationDepth: 1,
        agentPreset: 'lab-chat',
      },
      agentOptions: model,
      setup: async (agentCtx, agent) => {
        const session = agent && agent.session ? agent.session : null;
        ensureCopilotDescriptor(session, project, model);
        await ctx.agentPresets.mount(agentCtx, 'lab-chat');
        agentCtx.tools.register(copilotToolDefinition(project.id));
      },
    });
    catalogCopilotChild(project, sessionId, Date.now(), controllerSessionId);
    // The native subagent composer cold-resumes from persistence. Keep no
    // regular live Agent for the child, otherwise the Manager's cold resume
    // conflicts with the live registry entry.
    await handle.dispose();
    const requestedTitle = typeof title === 'string' ? title.trim() : '';
    const titleText = requestedTitle || `Copilot ${copilotEntriesOf(project).filter((entry) => entry.private).length + 1}`;
    const summary = await rememberCopilotSession(projectId, sessionId, titleText, {
      id: sessionId,
      model: { provider: model.provider, model: model.model, ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}) },
    });
    return { sessionId, reused: false, ...summary };
  }

  async function archiveRootCopilots(projectId) {
    const registry = ctx.get('workspaceRegistry');
    let changed = false;
    await store.withProjectLock(projectId, async () => {
      const project = requireProject(projectId);
      const entries = Array.isArray(project.copilotSessions) ? project.copilotSessions : [];
      const keep = [];
      for (const entry of entries) {
        if (!entry || !entry.id) continue;
        let root = false;
        try {
          const snapshot = await ctx.sessionQuery.readSession(entry.id);
          root = snapshot?.session?.origin !== 'subagent';
        } catch (fault) {
          reportFault('lab/copilot.archiveRootCopilots:403', fault);
          root = true;
        }
        if (!root) {
          keep.push(entry);
          continue;
        }
        changed = true;
        if (registry && typeof registry.archiveSession === 'function') {
          try {
            await registry.archiveSession(entry.id, { stopActivity: true });
          } catch (fault) {
            reportFault('lab/copilot.archiveRootCopilots:414', fault);
            // Archiving is best-effort; removing the project link still hides
            // the Copilot from the picker.
          }
        }
      }
      if (!changed) return;
      project.copilotSessions = keep;
      if (!keep.some((entry) => entry.id === project.activeCopilotSessionId)) {
        project.activeCopilotSessionId = keep[0]?.id ?? '';
      }
      if (!keep.some((entry) => entry.id === project.copilotSessionId)) {
        project.copilotSessionId = project.activeCopilotSessionId || '';
      }
      await commitProjectFields(projectId, {
        copilotSessions: keep,
        activeCopilotSessionId: keep.some((entry) => entry.id === project.activeCopilotSessionId)
          ? project.activeCopilotSessionId
          : (keep[0]?.id ?? ''),
        copilotSessionId: keep.some((entry) => entry.id === project.copilotSessionId)
          ? project.copilotSessionId
          : (keep[0]?.id ?? ''),
      });
    });
  }

  async function ensureCopilotSession(projectId, options = {}) {
    if (copilotLocks.has(projectId)) return copilotLocks.get(projectId);
    const task = (async () => {
      const project = requireProject(projectId);
      // A resumed root agent must be given agentOptions again: agentOptions are
      // resume-time inputs and are not reconstructed from the persisted session.
      const model = resolveModelSelection(ctx, project, null, 'controller');
      // Do not archive legacy root sessions on open: keep them selectable.
      // A proper Copilot is a private subagent child; its history route and
      // cold resume are authorized by the parent controller catalog.
      const sessions = copilotEntriesOf(project);
      const requested = typeof options.sessionId === 'string' ? options.sessionId : '';
      let entry = requested ? sessions.find((candidate) => candidate.id === requested) ?? null : null;
      if (requested && !entry) {
        // Never silently substitute another conversation for the one the caller
        // asked for: the id is part of the contract.
        throw new LabError('copilot_session_not_found', `unknown Copilot session: ${requested}`, 404);
      }
      if (!entry && options.create !== true) {
        const active = typeof project.activeCopilotSessionId === 'string' ? project.activeCopilotSessionId : '';
        entry = sessions.find((candidate) => candidate.id === active && candidate.private)
          ?? sessions.filter((candidate) => candidate.private).sort((left, right) => right.updatedAt - left.updatedAt)[0]
          ?? null;
      }
      if (entry) {
        try {
          const snapshot = await ctx.sessionQuery.readSession(entry.id);
          const hasDescriptor = (snapshot.events || []).some((event) => event.type === 'subagent/descriptor');
          if (snapshot?.session?.origin === 'subagent' && hasDescriptor) {
            // A proper private child is cold-resumed by the native subagent
            // composer from its descriptor; the Lab must not hold a competing
            // regular Agent for it. Only keep the parent controller live.
            await orchestrator.ensureController(project);
            const refreshedProject = requireProject(projectId);
            catalogCopilotChild(refreshedProject, entry.id, entry.createdAt, refreshedProject.controllerSessionId);
            const summary = await rememberCopilotSession(projectId, entry.id, entry.title, entry);
            return { sessionId: entry.id, reused: true, ...summary };
          }
        } catch (fault) {
          reportFault('lab/copilot.task:476', fault);
          // Unreadable legacy entry: create a fresh private child below.
        }
      }
      return createPrivateCopilotSession(projectId, options.title);
    })();
    copilotLocks.set(projectId, task);
    try {
      return await task;
    } finally {
      copilotLocks.delete(projectId);
    }
  }

  /**
   * Re-apply the current controller-role model to every private Copilot session
   * of the project. The native composer cold-resumes each private child from its
   * own descriptor, so the next turn of every listed session picks the new
   * provider/model/effort; history is preserved.
   */
  async function retuneCopilotSessions(projectId) {
    const project = requireProject(projectId);
    const model = resolveModelSelection(ctx, project, null, 'controller');
    const modelSummary = {
      ...(model?.provider ? { provider: model.provider } : {}),
      ...(model?.model ? { model: model.model } : {}),
      ...(model?.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}),
    };
    const descriptor = copilotDescriptor(project, model);
    const sessions = copilotEntriesOf(project).filter((entry) => entry.private);
    const results = [];
    const retunedIds = new Set();
    for (const entry of sessions) {
      try {
        const agent = typeof ctx.agents?.get === 'function' ? ctx.agents.get(entry.id) : null;
        const liveSession = agent?.session ?? (typeof ctx.sessions?.get === 'function' ? ctx.sessions.get(entry.id) : null);
        if (liveSession !== null && liveSession?.header?.origin === 'subagent' && typeof liveSession.append === 'function') {
          liveSession.append('subagent/descriptor', descriptor);
          retunedIds.add(entry.id);
          results.push({ id: entry.id, ok: true });
          continue;
        }
        // Cold/persisted private session: briefly open/resume to append the
        // updated subagent/descriptor, then dispose so no live Agent lingers.
        let updatedCold = false;
        if (typeof ctx.sessions?.open === 'function') {
          const opened = await ctx.sessions.open(entry.id);
          try {
            const targetSession = opened?.session ?? opened;
            if (targetSession?.header?.origin === 'subagent' && typeof targetSession.append === 'function') {
              targetSession.append('subagent/descriptor', descriptor);
              updatedCold = true;
            }
          } finally {
            await opened?.dispose?.();
            await opened?.close?.();
          }
        } else if (typeof ctx.agents?.resume === 'function') {
          let isSubagent = true;
          if (typeof ctx.sessionQuery?.readSession === 'function') {
            try {
              const snapshot = await ctx.sessionQuery.readSession(entry.id);
              isSubagent = snapshot?.session?.origin === 'subagent';
            } catch {
              isSubagent = false;
            }
          }
          if (isSubagent) {
            const handle = await ctx.agents.resume({ resumeSessionId: entry.id, agentOptions: model });
            try {
              const resumedSession = handle?.agent?.session ?? null;
              if (resumedSession?.header?.origin === 'subagent' && typeof resumedSession.append === 'function') {
                resumedSession.append('subagent/descriptor', descriptor);
                updatedCold = true;
              }
            } finally {
              await handle?.dispose?.();
            }
          }
        }
        if (updatedCold) {
          retunedIds.add(entry.id);
          results.push({ id: entry.id, ok: true, cold: true });
        } else {
          results.push({ id: entry.id, ok: false, cold: true, reason: 'no live or resumable subagent session; keeps its creation model until reopened' });
        }
      } catch (error) {
        results.push({ id: entry.id, ok: false, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    if (retunedIds.size > 0 && Object.keys(modelSummary).length > 0) {
      await store.withProjectLock(projectId, async () => {
        const current = requireProject(projectId);
        const updatedEntries = copilotEntriesOf(current).map((entry) => (
          retunedIds.has(entry.id)
            ? { ...entry, model: modelSummary, updatedAt: Date.now() }
            : entry
        ));
        await commitProjectFields(projectId, { copilotSessions: updatedEntries });
      });
    }
    return { ok: true, model, results, summary: copilotSummaryOf(requireProject(projectId)) };
  }

  async function getCopilot(projectId) {
    const project = requireProject(projectId);
    const summary = copilotSummaryOf(project);
    return {
      projectId,
      sessionId: summary.activeSessionId,
      ...summary,
    };
  }

  async function openCopilot(projectId, input = {}) {
    const result = await ensureCopilotSession(projectId, input);
    const agent = ctx.agents.get(result.sessionId);
    const project = requireProject(projectId);
    return {
      ...result,
      projectId,
      origin: agent?.session?.header?.origin ?? null,
      parentSession: agent?.session?.header?.parentSession ?? null,
      // The drawer edits the controller-role model from this snapshot.
      project: { config: project.config },
    };
  }

  return {
  CHAT_LIMIT, CHAT_TIMEOUT_MS, chatLocks, chatTextOf, chatMessagesOf, chatPrompt,
  saveChatMessage, clearProjectChat, copilotEntriesOf, createPrivateCopilotSession,
  retuneCopilotSessions, getCopilot, openCopilot,
  };
}
