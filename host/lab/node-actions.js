import { reportFault } from '../observability/faults.js';
import path from 'node:path';
import { realpath, stat } from 'node:fs/promises';
import { LabError } from '../git-engine.js';
import { executionSnapshot, resolveExecutionProfile, validateExecutionDemand } from '../execution.js';
import { ExecutionLog } from '../execution-log.js';
import { newSessionId } from '../store.js';
import { clampNodeTitle } from '../titles.js';
import { listNodeTraces, resolveNodeTracePath } from '../profiler/node-traces.js';
import { text, actorFromDisputeExecution } from './config.js';
import { promptHash } from '../snapshot.js';
import { isDeferredNode } from '../kernel/runnable.js';
import { isAutoGenerationRevoked } from '../dispatch/project-request.js';
import { resolveNodeTimeboxMinutes } from '../resource-needs.js';

export function createNodeActions({
  requireProject, commitMutations, requireNode, authorizeIrreversibleTool, ctx, store, git,
  runtime, transcript, orchestrator, auto,
  }) {


  async function cancelNode(projectId, nodeId, options = {}) {
    const authorization = await authorizeIrreversibleTool(projectId, 'cancel_node', { nodeId, ...options }, options.exec ?? null);
    return runtime.cancel(projectId, nodeId, { expectedRevision: authorization.projectRevision });
  }

  /**
   * Internal/system preemption entrypoint (5.3.2/Q3). The dispatcher owns the
   * decision; this wrapper exists for the process probe and recoverable
   * operator tooling, not as a human bypass of the p0 policy.
   */
  async function preemptNode(projectId, nodeId, options = {}) {
    return runtime.preempt(projectId, nodeId, {
      forNodeId: options.forNodeId ?? null,
      reason: options.reason ?? 'project-local p0 preemption',
      by: options.by ?? 'dispatcher',
      causeId: options.causeId ?? null,
    });
  }

  async function appealPreemption(projectId, nodeId, input = {}, exec = null) {
    const actor = actorFromDisputeExecution(exec);
    if (!actor) throw new LabError('actor_required', 'preemption appeal requires an authenticated actor');
    // `input.actor` is body data and is deliberately ignored.
    return runtime.appealPreemption(projectId, nodeId, {
      reason: input.reason,
      actor,
    });
  }

  async function messageNode(projectId, nodeId, text) {
    return runtime.message(projectId, nodeId, text);
  }

  /**
   * Resolve a previewed absolute path to a regular file inside a managed node
   * worktree. Symlinks that escape the worktree are rejected.
   */
  async function resolveWorktreeFile(filePath) {
    const requested = typeof filePath === 'string' ? filePath.trim() : '';
    if (!requested || !path.isAbsolute(requested)) {
      throw new LabError('bad_request', 'absolute file path is required', 400);
    }
    let resolved;
    try {
      resolved = await realpath(requested);
    } catch {
      throw new LabError('file_not_found', `file not found: ${requested}`, 404);
    }
    let matched = null;
    for (const project of store.listProjects()) {
      const root = project.repo?.worktreeRoot;
      if (!root) continue;
      let rootReal;
      try {
        rootReal = await realpath(root);
      } catch (fault) {
        reportFault('lab/node-actions.resolveWorktreeFile:72', fault);
        continue;
      }
      const relative = path.relative(rootReal, resolved);
      if (relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
        const segments = relative.split(path.sep);
        const internal = segments.some((seg) => seg === '.git' || seg === '.dshex-run' || seg.startsWith('.sandbox-v2-'));
        if (internal) {
          throw new LabError('forbidden_path', 'internal worktree metadata files cannot be downloaded', 403);
        }
        matched = project;
        break;
      }
    }
    if (!matched) throw new LabError('file_not_found', 'file is outside managed worktrees', 404);
    let info;
    try {
      info = await stat(resolved);
    } catch {
      throw new LabError('file_not_found', `file not found: ${requested}`, 404);
    }
    if (!info.isFile()) throw new LabError('bad_request', 'path is not a regular file', 400);
    return { path: resolved, name: path.basename(resolved), size: info.size, projectId: matched.id };
  }

  /** Read the durable event trace of one node's external execution. */
  async function getExecutionEvents(projectId, nodeId, after = 0) {
    const node = requireNode(projectId, nodeId);
    const run = node.executionRun;
    if (!run || !run.logPath) {
      return { events: [], next: 0, running: node.status === 'running', executionRun: null };
    }
    const log = new ExecutionLog(run.logPath);
    const parsedAfter = Number.isFinite(Number(after)) ? Math.max(0, Math.trunc(Number(after))) : 0;
    const result = await log.read(parsedAfter);
    return {
      events: result.events,
      next: result.next,
      running: node.status === 'running' && run.status === 'running',
      executionRun: run,
    };
  }

  /**
   * Ensure a node's worktree exists for browsing. A worktree deleted to reclaim
   * disk is recreated from the node branch; a planned node gets its branch at
   * the recorded base commit. No experiment is started.
   */
  /**
   * Trace files produced inside one node's worktree (issue #94 follow-up: DAG →
   * trace hop). Read-only: it enumerates, it never opens or writes.
   */
  async function nodeTraceCandidates(projectId, nodeId) {
    const project = requireProject(projectId);
    const node = requireNode(projectId, nodeId);
    const worktree = node?.git?.worktreePath;
    if (!worktree) throw new LabError('worktree_not_recorded', 'node has no recorded worktree path', 404);
    const listing = await listNodeTraces(worktree);
    return { projectId: project.id, nodeId: node.id, ...listing };
  }

  const traceIndexCache = new Map();
  const traceIndexInFlight = new Map();
  const TRACE_INDEX_TTL_MS = 120_000;

  function forgetTraceIndex(projectId) {
    traceIndexCache.delete(projectId);
    traceIndexInFlight.delete(projectId);
  }

  /**
   * Which nodes actually produced `*.json.gz` traces.
   *
   * The Profiler picker must not list 900 nodes that have nothing to open, so the
   * Host does one bounded, cached pass over the worktrees instead of letting the
   * client probe node by node. Nodes without a worktree directory are skipped
   * without a filesystem walk, and each existing worktree stops at the first hit.
   */
  async function nodeTraceIndex(projectId, options = {}) {
    const project = requireProject(projectId);
    const limit = Number.isFinite(options.limit) && options.limit > 0 ? Math.trunc(options.limit) : 500;
    const cached = traceIndexCache.get(projectId);
    if (cached && Date.now() - cached.at < TRACE_INDEX_TTL_MS && !options.refresh) {
      return { ...cached.value, cached: true, ageMs: Date.now() - cached.at };
    }
    const scanToken = Symbol('traceIndexScan');
    let activeScans = traceIndexInFlight.get(projectId);
    if (!activeScans) {
      activeScans = new Set();
      traceIndexInFlight.set(projectId, activeScans);
    }
    activeScans.add(scanToken);
    try {
      const nodes = store.listNodes(projectId);
      // Any node with a recorded worktree can carry traces (completed, failed and
      // cancelled runs all do; a hand-seeded worktree may too), so the index does
      // not filter by status — a missing directory is skipped by the stat below.
      const candidates = nodes.filter((node) => node?.git?.worktreePath);
      const rows = [];
      let scanned = 0;
      let skipped = 0;
      const CONCURRENCY = 8;
      let cursor = 0;
      const worker = async () => {
        for (;;) {
          const index = cursor;
          cursor += 1;
          if (index >= candidates.length) return;
          const node = candidates[index];
          scanned += 1;
          const worktree = node.git.worktreePath;
          let info = null;
          try {
            info = await stat(worktree);
          } catch (fault) {
            reportFault('lab/node-actions.worker:172', fault);
            info = null;
          }
          if (!info || !info.isDirectory()) { skipped += 1; continue; }
          try {
            const listing = await listNodeTraces(worktree, { stopAfter: 1, limit: 1 });
            if (listing.candidates.length > 0) {
              rows.push({
                nodeId: node.id,
                title: node.title ?? node.id,
                status: node.status ?? null,
                count: listing.total > 1 ? null : 1,
                latestMtimeMs: listing.candidates[0].mtimeMs,
                sample: listing.candidates[0].relPath,
              });
            }
          } catch (fault) {
            reportFault('lab/node-actions.worker:188', fault);
            skipped += 1;
          }
        }
      };
      await Promise.all(Array.from({ length: CONCURRENCY }, worker));
      rows.sort((left, right) => (right.latestMtimeMs ?? 0) - (left.latestMtimeMs ?? 0));
      const value = {
        projectId: project.id,
        worktrees: candidates.length,
        scanned,
        skipped,
        total: rows.length,
        nodes: rows.slice(0, limit),
      };
      // Prevent async re-insertion into cache after project deletion.
      if (traceIndexInFlight.get(projectId)?.has(scanToken) && store.getProject(projectId)) {
        traceIndexCache.set(projectId, { at: Date.now(), value });
      }
      return { ...value, cached: false, ageMs: 0 };
    } finally {
      const set = traceIndexInFlight.get(projectId);
      if (set) {
        set.delete(scanToken);
        if (set.size === 0) traceIndexInFlight.delete(projectId);
      }
    }
  }

  /** Resolve a node-relative trace path, refusing anything outside the worktree. */  /** Resolve a node-relative trace path, refusing anything outside the worktree. */
  function resolveNodeTrace(projectId, nodeId, relPath) {
    requireProject(projectId);
    const node = requireNode(projectId, nodeId);
    const worktree = node?.git?.worktreePath;
    if (!worktree) throw new LabError('worktree_not_recorded', 'node has no recorded worktree path', 404);
    const absolute = resolveNodeTracePath(worktree, relPath);
    return { absolute, node, relPath: String(relPath).trim() };
  }

  async function ensureNodeWorktree(projectId, nodeId) {
    if (!runtime) throw new LabError('unavailable', 'runtime is not wired', 503);
    const project = requireProject(projectId);
    const node = requireNode(projectId, nodeId);
    if (!node.git || !node.git.worktreePath) {
      throw new LabError('worktree_not_recorded', 'node has no recorded worktree path', 404);
    }
    const ensured = await git.ensureWorktree(project, node);
    let sessionId = typeof node.sessionId === 'string' ? node.sessionId : '';
    let sessionAvailable = false;
    if (sessionId && ctx.sessionQuery) {
      try {
        await ctx.sessionQuery.readSession(sessionId);
        sessionAvailable = true;
      } catch (fault) {
        reportFault('lab/node-actions.ensureNodeWorktree:231', fault);
        sessionAvailable = false;
      }
    }
    if (!sessionAvailable) {
      if (!node.anchorSessionId) {
        throw new LabError('session_unavailable', 'node has no usable session for file browsing', 404);
      }
      await runtime.ensureAnchor(project, node);
      sessionId = node.anchorSessionId;
    }
    if (!ensured.reused) {
      await commitMutations(projectId, [{
        op: 'event.record',
        type: 'worktree/ensured',
        nodeId,
        data: { path: ensured.worktreePath, branch: node.git.branch },
      }], { causeId: `worktree:${nodeId}` });
    }
    return {
      projectId,
      nodeId,
      worktreePath: ensured.worktreePath,
      branch: node.git.branch,
      sessionId,
      recreated: !ensured.reused,
    };
  }

  async function getSessionTranscript(projectId, sessionId, afterSeq = 0, limit = 200) {
    const project = requireProject(projectId);
    const id = typeof sessionId === 'string' ? sessionId : '';
    if (!id) throw new LabError('bad_request', 'sessionId is required', 400);
    const allowed = new Set();
    const add = (value) => { if (typeof value === 'string' && value) allowed.add(value); };
    add(project.controllerSessionId);
    for (const entry of project.copilotSessions || []) add(entry?.id);
    add(project.activeCopilotSessionId);
    for (const node of store.listNodes(projectId)) {
      add(node.anchorSessionId); add(node.sessionId);
      for (const attempt of node.attempts || []) {
        add(attempt.sessionId); add(attempt.anchorSessionId);
      }
    }
    if (orchestrator && typeof orchestrator.listRuns === 'function') {
      try {
        const listed = await orchestrator.listRuns(projectId);
        const runs = Array.isArray(listed) ? listed : (Array.isArray(listed?.runs) ? listed.runs : []);
        for (const run of runs) add(run.sessionId);
      } catch (fault) {
        reportFault('lab/node-actions.getSessionTranscript:280', fault);
        // A run index failure must not make controller/node transcripts unreadable.
      }
    }
    if (!allowed.has(id)) throw new LabError('session_not_found', `session does not belong to project: ${id}`, 404);
    const after = Number.isFinite(Number(afterSeq)) ? Math.max(0, Math.trunc(Number(afterSeq))) : 0;
    let snapshot;
    try {
      snapshot = await ctx.sessionQuery.readSurface(id);
    } catch (fault) {
      reportFault('lab/node-actions.getSessionTranscript:289', fault);
      return { sessionId: id, rows: [], nextSeq: after, unavailable: true };
    }
    const rows = [];
    const maxRows = Math.max(1, Math.min(1000, Number.isFinite(limit) ? Math.trunc(limit) : 200));
    let hasMore = false;
    let scannedThrough = after;
    const textOf = (blocks) => (Array.isArray(blocks) ? blocks : [])
      .map((block) => (block && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
      .filter(Boolean).join('\n').trim();
    for (const event of Array.isArray(snapshot?.events) ? snapshot.events : []) {
      const seq = event?.seq;
      if (!Number.isFinite(seq) || seq <= after) continue;
      scannedThrough = seq;
      const data = event?.data ?? {};
      if (event.type === 'user/message') {
        const text = textOf(data.content);
        if (text) rows.push({ seq, at: event.time, kind: 'user', text });
      } else if (event.type === 'assistant/message') {
        for (const block of data.message?.content ?? []) {
          if (block?.type === 'text' && block.text) rows.push({ seq, at: event.time, kind: 'assistant', text: block.text });
          else if (block?.type === 'reasoning' && block.text) rows.push({ seq, at: event.time, kind: 'reasoning', text: block.text });
          else if (block?.type === 'tool-call') rows.push({ seq, at: event.time, kind: 'tool', name: block.name, args: block.arguments });
        }
      } else if (event.type === 'tool/result') {
        rows.push({ seq, at: event.time, kind: 'tool-result', text: textOf(data.message?.content), error: Boolean(data.message?.isError) });
      }
      if (rows.length >= maxRows) { hasMore = true; break; }
    }
    rows.sort((a, b) => a.seq - b.seq || (a.at ?? 0) - (b.at ?? 0));
    const nextSeq = rows.length ? Math.max(...rows.map((row) => row.seq)) : after;
    return {
      sessionId: id,
      header: snapshot?.header ?? null,
      rows,
      nextSeq: hasMore ? Math.max(nextSeq, scannedThrough) : nextSeq,
      hasMore,
      _truncated: hasMore ? { rows: { shown: rows.length, max: maxRows } } : null,
    };
  }

  async function getTranscript(projectId, nodeId, afterSeq, limit = 200) {
    if (!transcript) throw new LabError('unavailable', 'transcript reader is not wired', 503);
    return transcript.read(projectId, nodeId, afterSeq, limit);
  }

  async function createSuccessor(projectId, nodeId, input) {
    if (!orchestrator) throw new LabError('unavailable', 'orchestrator is not wired', 503);
    return orchestrator.createSuccessor(projectId, nodeId, input);
  }

  /**
   * Issue #94: a profiling span may materialise a root DAG node.
   *
   * A trace action ("kernel fusing research", "targeted optimisation") must
   * become an executable task without pretending it descends from a completed
   * node. Root nodes are exactly what `createProject` mints, so this mirrors
   * that shape: status `planned`, `createdBy: 'user'`, its own branch/worktree
   * from the project base commit, and the same counters/event mutation.
   */
  async function createTraceTask(projectId, input = {}) {
    const title = clampNodeTitle(input?.title);
    if (typeof title !== 'string' || title.trim() === '') {
      throw new LabError('bad_request', 'title is required', 400);
    }
    const prompt = text(input?.prompt, 'prompt', { required: true, max: 8000 });
    if (prompt.length < 10) throw new LabError('bad_request', 'prompt must be at least 10 characters', 400);
    return store.withProjectLock(projectId, async () => {
      const project = requireProject(projectId);
      const activeNodes = store.listNodes(projectId).filter((n) => !n.archivedAt && n.kind !== 'gpu_job' && !isDeferredNode(n));
      if (activeNodes.length >= (project.config.maxNodes ?? 1024)) {
        throw new LabError('max_nodes', 'maxNodes reached for this project', 409);
      }
      const now = Date.now();
      const execution = resolveExecutionProfile(project, {
        ...(input?.executionProfile !== undefined ? { executionProfile: input.executionProfile } : {}),
        taskType: input?.taskType ?? 'general',
      });
      const timeboxMinutes = resolveNodeTimeboxMinutes(
        project.config,
        input?.timeboxMinutes === null ? undefined : input?.timeboxMinutes,
        'timeboxMinutes',
      );
      const nodeId = `n-${String(project.counters.nextNodeSeq ?? 2).padStart(4, '0')}`;
      const node = {
        id: nodeId,
        projectId,
        title,
        prompt,
        promptHash: promptHash(prompt),
        successCriteria: '',
        status: 'planned',
        priority: { class: 'p1', by: 'human', reason: 'profiling trace action', at: now },
        parentId: null,
        createdBy: 'user',
        needs: {},
        timeboxMs: timeboxMinutes * 60_000,
        anchorSessionId: newSessionId(),
        sessionId: newSessionId(),
        deadlineAt: null,
        taskType: execution.taskType,
        execution: executionSnapshot(execution),
        source: {
          kind: 'profiling-trace',
          traceId: typeof input?.traceId === 'string' ? input.traceId.slice(0, 64) : null,
          kernelIndex: Number.isInteger(input?.kernelIndex) ? input.kernelIndex : null,
          action: typeof input?.action === 'string' ? input.action.slice(0, 32) : null,
        },
        git: {
          branch: `dshex/${projectId}/${nodeId}`,
          worktreePath: path.join(project.repo.worktreeRoot, nodeId),
          baseCommit: project.repo.baseCommit,
          headCommit: null,
        },
        timestamps: { createdAt: now, lastActivityAt: null },
      };
      validateExecutionDemand(project.config, node);
      const counters = {
        ...project.counters,
        nextNodeSeq: (project.counters.nextNodeSeq ?? 2) + 1,
        nodes: (project.counters.nodes ?? 0) + 1,
      };
      const result = await commitMutations(projectId, [{
        op: 'node.create',
        node,
        counters,
        eventType: 'node/created',
        eventData: {
          title: node.title,
          parentId: null,
          isRoot: true,
          createdBy: node.createdBy,
          source: 'profiling-trace',
          timeboxMinutes,
        },
      }], {
        actor: { kind: 'human', id: 'operator' },
        causeId: `trace:${node.source.traceId ?? 'unknown'}:${node.source.kernelIndex ?? '?'}`,
      });
      return { node: store.getNode(projectId, nodeId), revision: result.revision };
    });
  }

  async function createMergeNode(projectId, input) {
    if (requireProject(projectId).config?.mergePolicy?.allowed === false) {
      throw new LabError('merge_disabled',
        'this project forbids multi-parent merges (config.mergePolicy.allowed=false); use a single-parent successor and synthesise the result in the report instead',
        409);
    }
    if (!orchestrator) throw new LabError('unavailable', 'orchestrator is not wired', 503);
    return orchestrator.createMergeNode(projectId, input);
  }

  async function pushProject(projectId, input = {}) {
    const project = requireProject(projectId);
    // Push only refs that actually exist (planned nodes may have a branch name but no ref yet).
    const branchRefs = await git.listRefs(project.repo.path, `refs/heads/dshex/${projectId}/`);
    const tagRefs = await git.listRefs(project.repo.path, `refs/tags/dshex-sealed/${projectId}/`);
    const nodeBranches = store
      .listNodes(projectId)
      .map((node) => node.git?.branch)
      .filter(Boolean)
      .map((branch) => `refs/heads/${branch}`);
    const refs = [...new Set([...branchRefs, ...nodeBranches.filter((ref) => branchRefs.includes(ref)), ...tagRefs])];
    if (refs.length === 0) throw new LabError('nothing_to_push', 'no branches or tags to push', 409);
    const remote = (typeof input.remote === 'string' && input.remote.trim())
      || project.config.git?.remote
      || 'origin';
    const result = await git.pushProject(project.repo.path, remote, refs);
    return {
      projectId,
      remote: result.remote,
      pushedRefs: result.refs,
      stdout: result.stdout,
    };
  }

  async function finishMerge(projectId, nodeId, input) {
    if (!runtime) throw new LabError('unavailable', 'runtime is not wired', 503);
    return runtime.finishMerge(projectId, nodeId, input ?? {});
  }

  async function listRuns(projectId, limit) {
    if (!orchestrator) throw new LabError('unavailable', 'orchestrator is not wired', 503);
    return orchestrator.listRuns(projectId, limit);
  }

  function listRunsPage(projectId, { limit = 50, cursor = null } = {}) {
    requireProject(projectId);
    const page = store.pageRuns(projectId, { limit, cursor });
    return {
      ok: true,
      projectId,
      ...page,
      hasMore: page.nextCursor !== null,
      _truncated: page.nextCursor !== null ? { runs: { shown: page.runs.length, total: page.total } } : null,
    };
  }

  async function getRun(projectId, runIdValue) {
    if (!orchestrator) throw new LabError('unavailable', 'orchestrator is not wired', 503);
    return orchestrator.getRun(projectId, runIdValue);
  }

  async function approveProposal(projectId, nodeId) {
    if (!orchestrator) throw new LabError('unavailable', 'orchestrator is not wired', 503);
    const result = await orchestrator.approveProposal(projectId, nodeId);
    auto?.notifyChange(projectId);
    return result;
  }

  async function rejectProposal(projectId, nodeId) {
    if (!orchestrator) throw new LabError('unavailable', 'orchestrator is not wired', 503);
    const result = await orchestrator.rejectProposal(projectId, nodeId);
    auto?.notifyChange(projectId);
    return result;
  }

  // The controller stops planning first. Keep the service-level stop in flight
  // until its queue withdrawals and node cancellations finish as well.
  const stopping = new Map();
  async function autoStart(projectId, options = {}) {
    if (!auto) throw new LabError('unavailable', 'auto controller is not wired', 503);
    while (stopping.has(projectId)) await stopping.get(projectId);
    return auto.start(projectId, options);
  }

  async function autoStop(projectId, options = {}) {
    if (!auto) throw new LabError('unavailable', 'auto controller is not wired', 503);
    if (stopping.has(projectId)) return stopping.get(projectId);
    const pending = stopAndCancel(projectId, options);
    stopping.set(projectId, pending);
    try { return await pending; }
    finally { stopping.delete(projectId); }
  }

  async function stopAndCancel(projectId, options) {
    let status = null;
    let stopPersistError = null;
    try {
      status = await auto.stop(projectId);
    } catch (error) {
      // Only proceed with runtime cancellation & auto-queue cleanup when
      // auto.stop has already revoked the active generation and begun stopping.
      if (error?.generationRevoked !== true) throw error;
      stopPersistError = error;
      status = await autoStatus(projectId);
    }
    const cancelled = [];
    const failed = [];
    // Withdraw only automatically enqueued work. Manual requests have a null
    // generation and remain valid even while the auto driver is off. Collect
    // errors per node so one failed queue withdrawal never skips cancelling
    // running nodes or GPU jobs.
    for (const node of store.listNodes(projectId)) {
      if (node.status !== 'planned') continue;
      if (node.hostBudgetReservation?.brokerId === 'cluster') {
        try {
          await runtime?.cancelAutoQueue?.(projectId, node.id);
        } catch (error) {
          failed.push({
            nodeId: node.id,
            code: typeof error?.code === 'string' ? error.code : 'queue_cancel_failed',
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      if (node.resourceWait?.autoGeneration == null) continue;
      try {
        await store.withProjectLock(projectId, async () => {
          const project = requireProject(projectId), current = store.getNode(projectId, node.id);
          const stopAuthorized = project.mode === 'manual'
            || isAutoGenerationRevoked(projectId, node.resourceWait.autoGeneration);
          if (!stopAuthorized || current?.status !== 'planned' || current.resourceWait?.autoGeneration !== node.resourceWait.autoGeneration
            || current.claim || current.admission || current.hostBudgetReservation) return;
          await commitMutations(projectId, [{ op: 'node.update', nodeId: current.id, basis: current.rev ?? 0,
            unset: ['resourceWait'], eventType: 'node/auto_wait_cancelled' }]);
        });
      } catch (error) {
        failed.push({
          nodeId: node.id,
          code: typeof error?.code === 'string' ? error.code : 'wait_cancel_failed',
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    // "Stop the experiment" used to stop only the scheduler: running node
    // attempts kept burning GPU until their own timebox fired, and their late
    // commits polluted the next wave (the wave5 report's #6). An explicit
    // auto_stop is the operator closing the window, so cancel the running
    // attempts too. Nodes already terminal or merely planned are untouched.
    if (options.cancelRunning !== false && runtime && typeof runtime.cancel === 'function') {
      const runningNodes = store.listNodes(projectId)
        .filter((node) => node?.status === 'running')
        .sort((a, b) => Number(a.kind === 'gpu_job') - Number(b.kind === 'gpu_job'));
      for (const node of runningNodes) {
        const latest = store.getNode(projectId, node.id);
        if (latest && latest.status !== 'running') continue;
        try {
          const outcome = await runtime.cancel(projectId, node.id, { reason: 'auto_stop' });
          const after = outcome?.node ?? store.getNode(projectId, node.id);
          const stopStatus = outcome?.startOutcome?.status;
          const stopCode = outcome?.startOutcome?.code;
          const stillLive = after?.status === 'running' || stopStatus === 'held';
          if (stillLive) {
            failed.push({
              nodeId: node.id,
              code: stopCode ?? 'stop_unconfirmed',
              status: after?.status ?? 'running',
              error: stopCode
                ? `Stop not confirmed (${stopCode}); node remains ${after?.status ?? 'running'} and resources stay held.`
                : `Stop not confirmed; node remains ${after?.status ?? 'running'}.`,
            });
          } else {
            cancelled.push(node.id);
          }
        } catch (error) {
          failed.push({
            nodeId: node.id,
            code: typeof error?.code === 'string' ? error.code : 'cancel_failed',
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
    if (stopPersistError) {
      stopPersistError.cancelled = cancelled;
      stopPersistError.failed = failed;
      stopPersistError.status = stopPersistError.status ?? 409;
      throw stopPersistError;
    }
    return { ...status, cancelled, failed };
  }

  async function autoResume(projectId) {
    if (!auto) throw new LabError('unavailable', 'auto controller is not wired', 503);
    while (stopping.has(projectId)) await stopping.get(projectId);
    return auto.resume(projectId);
  }

  async function autoStatus(projectId) {
    if (!auto) return { status: 'off', pauseReason: null };
    return auto.statusOf(projectId);
  }

  return {
  cancelNode, preemptNode, appealPreemption, messageNode, resolveWorktreeFile,
  getExecutionEvents, nodeTraceCandidates, nodeTraceIndex, resolveNodeTrace,
  ensureNodeWorktree, getSessionTranscript, getTranscript, createSuccessor,
  createTraceTask, createMergeNode, pushProject, finishMerge, listRuns, listRunsPage,
  getRun, approveProposal, rejectProposal, autoStart, autoStop, autoResume, autoStatus,
  forgetTraceIndex,
  };
}
