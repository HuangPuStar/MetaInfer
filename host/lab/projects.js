import { reportFault } from '../observability/faults.js';
import path from 'node:path';
import { capacityOf } from '../kernel/capacity.js';
import { candidates } from '../dispatch/device-policy.js';
import { physicalBlockers, physicalOwners } from '../dispatch/physical-devices.js';
import { LabError } from '../git-engine.js';
import { validateExecutionDemand, executionSnapshot, resolveExecutionProfile } from '../execution.js';
import { newProjectId, newSessionId } from '../store.js';
import { clampNodeTitle } from '../titles.js';
import { isNonBlockingSuccessor } from '../kernel/runnable.js';
import { publicView } from '../kernel/actors.js';
import { detectIntentConflicts } from '../kernel/intent.js';
import { slimStateNode } from './state-projection.js';
import { STATE_LEAN_NODE_THRESHOLD, MAX_ROOT_NODES, text, normalizeNeeds, normalizeConfig } from './config.js';
import { hasUnsettledOwner } from '../autonomy.js';
import { autonomyGoal } from '../experts/autonomous-review.js';
import { hasActiveLogicHold } from '../reconcile.js';
import { defaultGpuModeForNewProject, resolveNodeGpuDemand, resolveNodeTimeboxMinutes } from '../resource-needs.js';
import { sanitizeProjectForModel } from '../redaction.js';

export function createProjects({
  requireProject, store, git, runtime, auto, cluster, kernel, notifier = null,
  }) {


  // A project can have running work and blocked siblings at the same time.
  // Only the oldest waiting node is expanded; never expose the owner's lease.
  function deviceWait(project, nodes, owners) {
    const physicalDevices = candidates(project.config?.devicePolicy);
    if (!physicalDevices.length) return null;
    let oldest, waitingCount = 0, runningCount = 0;
    for (const node of nodes ?? store.listNodes(project.id)) {
      if (node.status === 'running') runningCount++;
      if (node.status !== 'planned' || !['physical_devices_busy','physical_devices_unavailable'].includes(node.resourceWait?.code)) continue;
      waitingCount++;
      if (!oldest || node.resourceWait.since < oldest.resourceWait.since) oldest = node;
    }
    if (!oldest) return null;
    const {code, since, retryAfter} = oldest.resourceWait;
    return {nodeId:oldest.id, code, since, retryAfter, physicalDevices:[...physicalDevices],
      gpuCount:oldest.needs?.gpu, waitingCount, runningCount,
      owners:code === 'physical_devices_busy' ? physicalBlockers(store, project, oldest, owners).slice(0, 64) : []};
  }

  async function listProjects() {
    let owners;
    const readOwners = () => owners ??= physicalOwners(store);
    return store.listProjects().map((project) => {
      const wait = deviceWait(project, null, readOwners);
      return {
        ...(wait ? {deviceWait:wait} : {}),
        id: project.id,
        name: project.name,
        repoPath: project.repo?.path,
        baseBranch: project.repo?.baseBranch,
        baseCommit: project.repo?.baseCommit,
        mode: project.mode,
        autoStrategy: project.mode === 'auto' && project.autoState?.strategy === 'autonomous' ? 'autonomous' : 'standard',
        executionMode: project.config?.executionMode ?? null,
        nodeCount: project.counters?.nodes ?? 0,
        createdAt: project.createdAt,
        updatedAt: project.updatedAt,
        revision: project.revision,
      };
    });
  }

  async function validateRepo(repoPath) {
    return git.validateRepo(repoPath);
  }

  /** Validate and, when needed, initialise or clone a repository. */
  async function prepareRepo(input) {
    const prepared = await git.prepareRepo(input);
    if (!input?.preview && prepared.prepared !== 'existing') {
      try { await git.ensureRepoExcludes?.(prepared.repoRoot); } catch (fault) { reportFault('lab/projects.prepareRepo:41', fault); /* best effort */ }
    }
    return prepared;
  }

  /** Git availability and installer facts for the wizard. */
  async function gitStatus() {
    return git.gitInfo();
  }

  /** Install Git through the platform installer after explicit consent. */
  async function installGit(input) {
    return git.installGit(input);
  }

  async function createProject(input) {
    const name = text(input?.name, 'name', { required: true, max: 120 });
    const brief = text(input?.brief, 'brief', { required: true, max: 8000 });
    const repoPath = text(input?.repoPath, 'repoPath', { required: true, max: 4096 });

    const requestedBranch = text(input?.baseBranch, 'baseBranch', { max: 256 });
    const config = normalizeConfig(input?.config);
    const rootExecution = resolveExecutionProfile({ config }, {
      executionProfile: input?.executionProfile,
      taskType: input?.taskType ?? 'general',
    });

    // A project may open several independent root nodes, so two or more DAG
    // branches can grow in parallel from the base commit with no edge between
    // them. `initialPrompt` describes the single-root form; `initialNodes`
    // generalises it to N roots. Every root gets its own branch/worktree.
    const rootSpecs = [];
    const initialNodes = Array.isArray(input?.initialNodes) ? input.initialNodes : null;
    if (initialNodes && initialNodes.length > 0) {
      if (initialNodes.length > MAX_ROOT_NODES) {
        throw new LabError('bad_request', `initialNodes supports at most ${MAX_ROOT_NODES} root nodes`, 400);
      }
      if (initialNodes.length > (config.maxNodes ?? 1024)) {
        throw new LabError('max_nodes', `initialNodes count (${initialNodes.length}) exceeds config.maxNodes (${config.maxNodes})`, 400);
      }
      initialNodes.forEach((spec, index) => {
        const label = `initialNodes[${index}]`;
        // A title is a label: clamp it rather than rejecting the whole request.
        const title = clampNodeTitle(text(spec?.title, `${label}.title`, { required: true }));
        const prompt = text(spec?.prompt, `${label}.prompt`, { required: true, max: 8000 });
        if (prompt.length < 10) {
          throw new LabError('bad_request', `${label}.prompt must be at least 10 characters`, 400);
        }
        let needs = {};
        if (spec?.needs !== undefined) {
          const checked = normalizeNeeds(spec.needs, { config });
          if (checked.error) throw new LabError(checked.code ?? 'bad_request', `${label}: ${checked.error}`, 400);
          needs = checked.needs;
        }
        if (spec?.cpuOnly !== undefined && typeof spec.cpuOnly !== 'boolean') {
          throw new LabError('bad_request', `${label}.cpuOnly must be a boolean`, 400);
        }
        const rawTimebox = spec?.timeboxMinutes === null ? undefined : spec?.timeboxMinutes;
        const timeboxMinutes = resolveNodeTimeboxMinutes(config, rawTimebox, `${label}.timeboxMinutes`);
        const specExecution = resolveExecutionProfile({ config }, {
          executionProfile: spec?.executionProfile !== undefined ? spec.executionProfile : input?.executionProfile,
          taskType: spec?.taskType !== undefined ? spec.taskType : (input?.taskType ?? 'general'),
        });
        const successCriteria = spec?.successCriteria !== undefined
          ? (text(spec.successCriteria, `${label}.successCriteria`, { max: 2000 }) ?? '')
          : '';
        rootSpecs.push({ title, prompt, successCriteria, needs, cpuOnly: spec?.cpuOnly, timeboxMinutes, execution: specExecution });
      });
    } else {
      const initialPrompt = text(input?.initialPrompt, 'initialPrompt', { required: true, max: 8000 });
      if (initialPrompt.length < 10) throw new LabError('bad_request', 'initialPrompt must be at least 10 characters');
      let rootNeeds = {};
      if (input?.needs !== undefined) {
        const checked = normalizeNeeds(input.needs, { config });
        if (checked.error) throw new LabError(checked.code ?? 'bad_request', checked.error, 400);
        rootNeeds = checked.needs;
      }
      if (input?.cpuOnly !== undefined && typeof input.cpuOnly !== 'boolean') {
        throw new LabError('bad_request', 'cpuOnly must be a boolean', 400);
      }
      const rawTimebox = input?.timeboxMinutes === null ? undefined : input?.timeboxMinutes;
      const timeboxMinutes = resolveNodeTimeboxMinutes(config, rawTimebox, 'timeboxMinutes');
      const successCriteria = input?.successCriteria !== undefined
        ? (text(input.successCriteria, 'successCriteria', { max: 2000 }) ?? '')
        : '';
      rootSpecs.push({
        title: '根节点',
        prompt: initialPrompt,
        successCriteria,
        needs: rootNeeds,
        cpuOnly: input?.cpuOnly,
        timeboxMinutes,
        execution: rootExecution,
      });
    }

    // Compatible new projects default to on-demand GPU mode when caller did
    // not explicitly pick one; existing projects are never auto-switched.
    if (input?.config?.gpuMode === undefined) {
      config.gpuMode = defaultGpuModeForNewProject({ config, rootExecution, rootSpecs, cluster });
    }

    const resolvedRoots = rootSpecs.map((spec) => {
      const demand = resolveNodeGpuDemand(config, {
        needs: spec.needs,
        cpuOnly: spec.cpuOnly,
        execution: spec.execution,
        kind: 'experiment',
      });
      validateExecutionDemand(config, {
        execution: spec.execution,
        needs: demand.needs,
        requestedGpu: demand.requestedGpu,
        cpuOnly: demand.cpuOnly,
        timeboxMs: spec.timeboxMinutes * 60000,
      });
      return { ...spec, ...demand };
    });
    if (!kernel?.executor) throw new LabError('unavailable', 'lab service requires kernel.executor', 503);

    // Only a valid create request may initialise a directory. A URL must go
    // through the explicit clone flow first; never clone on project creation.
    const repo = git.prepareRepo
      ? await prepareRepo({
        repoPath,
        baseBranch: requestedBranch,
        localOnly: true,
        createIfMissing: input?.createIfMissing === true,
        allowNestedRepo: input?.allowNestedRepo === true,
      })
      : await git.validateRepo(repoPath);
    const baseBranch = requestedBranch || repo.defaultBranch;
    const baseCommit = await git.resolveBranch(repo.repoRoot, baseBranch);
    const projectId = newProjectId();
    const now = Date.now();
    const worktreeRoot = store.worktreeRootFor(projectId);
    const project = {
      id: projectId,
      name,
      brief,
      controllerSessionId: newSessionId(),
      repo: {
        path: repo.repoRoot,
        gitDir: repo.gitDir,
        baseBranch,
        baseCommit,
        worktreeRoot,
      },
      mode: 'manual',
      config,
      counters: { nextNodeSeq: rootSpecs.length + 1, nodes: rootSpecs.length, cycles: 0, eventSeq: 0 },
      revision: 1,
      createdAt: now,
      updatedAt: now,
    };

    const rootNodes = resolvedRoots.map((spec, index) => {
      const nodeId = `n-${String(index + 1).padStart(4, '0')}`;
      return {
        id: nodeId,
        projectId,
        title: spec.title,
        anchorSessionId: newSessionId(),
        sessionId: newSessionId(),
        deadlineAt: null,
        prompt: spec.prompt,
        successCriteria: spec.successCriteria ?? '',
        status: 'planned',
        execution: executionSnapshot(spec.execution),
        taskType: spec.execution.taskType,
        parentId: null,
        createdBy: 'seed',
        needs: spec.needs,
        ...(spec.cpuOnly ? { cpuOnly: true } : {}),
        ...(spec.requestedGpu > 0 ? { requestedGpu: spec.requestedGpu } : {}),
        timeboxMs: spec.timeboxMinutes * 60_000,
        git: {
          branch: `dshex/${projectId}/${nodeId}`,
          worktreePath: path.join(worktreeRoot, nodeId),
          baseCommit,
          headCommit: null,
        },
        timestamps: { createdAt: now, lastActivityAt: null },
      };
    });

    const created = await kernel.executor.bootstrapProject(projectId, project, {
      actor: { kind: 'human', id: 'operator' },
      causeId: `project:${projectId}:created`,
      mutations: [
        {
          op: 'event.record',
          type: 'project/created',
          data: {
            name,
            repoPath: repo.repoRoot,
            baseBranch,
            baseCommit,
            rootNodeIds: rootNodes.map((node) => node.id),
          },
        },
        ...rootNodes.map((node) => ({
          op: 'node.create',
          node,
          eventData: { title: node.title, status: node.status, createdBy: node.createdBy, isRoot: true },
        })),
      ],
    });
    if (created.ok !== true) {
      throw new LabError(created.code ?? 'commit_failed', created.message ?? 'project creation failed', 500);
    }
    const storedProject = requireProject(projectId);
    const byId = new Map(store.listNodes(projectId).map((node) => [node.id, node]));
    const storedRoots = rootNodes.map((node) => byId.get(node.id)).filter(Boolean);
    return {
      project: storedProject, rootNode: storedRoots[0], rootNodes: storedRoots,
      revision: storedProject.revision, skippedFiles: repo.skippedFiles ?? 0,
    };
  }

  /**
   * `state` is an index, not an archive (S4/D16): prompts and report bodies are
   * capped here and the full records are fetched per node on selection
   * (`getNode`). Without this, 5,000 nodes serialize to ~80 MB.
   */
  function stateNode(node, options = {}) {
    return slimStateNode(node, options);
  }

  async function getState(projectId, sinceRevision, options = {}) {
    const project = requireProject(projectId);
    if (sinceRevision !== undefined && sinceRevision !== null && sinceRevision !== '') {
      const parsed = Number(sinceRevision);
      if (Number.isFinite(parsed) && parsed === project.revision) {
        return { unchanged: true, revision: project.revision };
      }
    }
    const allRaw = runtime
      ? runtime.decorateNodes(projectId, store.listNodes(projectId))
      : store.listNodes(projectId);
    // HTTP callers page this response; internal callers may pass `limit: null`
    // to get the full index in one object.
    const limit = Number.isFinite(options.limit) ? Math.max(1, Math.min(5000, Math.trunc(options.limit))) : null;
    const cursor = typeof options.cursor === 'string' && options.cursor ? options.cursor : null;
    let start = 0;
    if (limit !== null && cursor) {
      const at = allRaw.findIndex((node) => node.id === cursor);
      start = at >= 0 ? at + 1 : 0;
    }
    const rawNodes = limit === null ? allRaw : allRaw.slice(start, start + limit);
    const nextCursor = limit !== null && start + rawNodes.length < allRaw.length
      ? rawNodes[rawNodes.length - 1]?.id ?? null
      : null;
    const lean = options.full !== true
      && (options.lean === true
        || (options.lean !== false && options.http === true && allRaw.length > STATE_LEAN_NODE_THRESHOLD));
    const parentIds = new Set();
    for (const node of allRaw) {
      if (node.status === 'proposed' || isNonBlockingSuccessor(node)) continue;
      const ids = Array.isArray(node.parentIds) && node.parentIds.length > 0
        ? node.parentIds
        : (node.parentId ? [node.parentId] : []);
      for (const id of ids) parentIds.add(id);
    }
    // Attach authoritative live `sealed` and `isLeaf` on BOTH lean (>2000) and
    // standard projections so large-DAG rows never revert to stale git.tag or
    // drop report.success / leaf continuability.
    const projected = options.full === true
      ? rawNodes
      : rawNodes.map((node) => stateNode(
          lean
            ? { ...node, sealed: parentIds.has(node.id), isLeaf: !parentIds.has(node.id) }
            : node,
          { lean },
        ));
    const nodes = lean
      ? projected
      : projected.map((node) => ({
          ...node,
          sealed: parentIds.has(node.id),
          isLeaf: !parentIds.has(node.id),
        }));
    const edges = [];
    // Build edges from the unprojected records: lean nodes intentionally omit
    // parentIds, but a multi-parent graph must not lose its extra edges.
    for (const node of rawNodes) {
      const ids = Array.isArray(node.parentIds) && node.parentIds.length > 0
        ? node.parentIds
        : (node.parentId ? [node.parentId] : []);
      for (const id of ids) edges.push({ from: id, to: node.id });
    }

    const pools = project.config?.resourcePools ?? {};
    const { held, free } = capacityOf(project, allRaw, cluster);

    // #10: `project.intents` grows with the full history (evidenceChain and
    // all), so `state` ballooned to megabytes and blew up agent contexts (the
    // j20r1n08 report's #10). State keeps only a bounded tail by default;
    // intents=0 strips it entirely, intents=N keeps the newest N.
    const boundedIntents = (() => {
      const list = Array.isArray(project.intents) ? project.intents : [];
      const keep = options.intents === 0 ? 0 : (Number.isFinite(options.intents) ? Math.max(0, Math.trunc(options.intents)) : 50);
      const bounded = keep === 0 ? [] : list.slice(-keep);
      return keep >= list.length ? list : bounded;
    })();
    const projectView = boundedIntents.length === (Array.isArray(project.intents) ? project.intents.length : 0)
      ? project
      : { ...project, intents: boundedIntents, _intentsTruncated: (Array.isArray(project.intents) ? project.intents.length : 0) - boundedIntents.length };

    const wait = deviceWait(project, allRaw);
    const baseProjectView = options.modelSafe === true ? sanitizeProjectForModel(projectView) : projectView;
    return publicView({
      project: wait ? { ...baseProjectView, deviceWait: wait } : baseProjectView,
      nodes,
      edges,
      resources: { pools, held, free },
      worktreeRoot: project.repo?.worktreeRoot,
      revision: project.revision,
      lastEventSeq: project.counters?.eventSeq ?? 0,
      pendingProposals: allRaw.filter((node) => node.status === 'proposed').length,
      archivedCount: store.countArchived(projectId),
      // Q12: the UI and MCP can read the intent boundary and claim map without
      // scanning every event. `writer` makes the single-writer invariant explicit.
      intents: (() => {
        const boundary = detectIntentConflicts(project.intents ?? []);
        return { ...boundary, claims: allRaw.filter((node) => node.claim).map((node) => ({ nodeId: node.id, status: node.claim.status ?? 'claimed', by: node.claim.strategyId ?? null, at: node.claim.at ?? null })) };
      })(),
      auto: auto ? auto.statusOf(projectId) : { status: 'off', pauseReason: null },
      cluster: cluster ? cluster.getStatus() : { enabled: false, mode: 'local' },
      _indexed: options.full !== true,
      lean,
      nextCursor,
      _truncated: nextCursor !== null ? { nodes: { shown: nodes.length, total: allRaw.length } } : null,
    });
  }

  /** Bounded node list for MCP/host surfaces that must not dump the DAG. */
  function listNodesPage(projectId, { limit = 100, cursor = null, status = null } = {}) {
    const project = requireProject(projectId);
    const size = Number.isFinite(limit) ? Math.max(1, Math.min(500, Math.trunc(limit))) : 100;
    const all = status ? store.listNodes(projectId).filter((node) => node.status === status) : store.listNodes(projectId);
    const start = typeof cursor === 'string' && cursor ? Math.max(0, all.findIndex((node) => node.id === cursor) + 1) : 0;
    const nodes = all.slice(start, start + size);
    const nextCursor = start + size < all.length ? nodes[nodes.length - 1]?.id ?? null : null;
    return {
      ok: true,
      projectId,
      revision: project.revision,
      nodes,
      count: nodes.length,
      total: all.length,
      nextCursor,
      hasMore: nextCursor !== null,
      _truncated: nextCursor !== null ? { nodes: { shown: nodes.length, total: all.length } } : null,
    };
  }

  /** Full record for one node (inspector/agent deep read); O(1) via the store index. */
  function getNode(projectId, nodeId) {
    requireProject(projectId);
    const node = store.getNode(projectId, nodeId);
    if (!node) throw new LabError('node_not_found', `unknown node: ${nodeId}`, 404);
    const hasChildren = store.childrenOf(projectId, node.id)
      .some((candidate) => candidate.id !== node.id && !isNonBlockingSuccessor(candidate));
    return publicView({ ok: true, node, sealed: hasChildren, isLeaf: !hasChildren });
  }

  /** Delta read (S10): node ids changed since a revision, or `full` when unknowable. */
  function changesSince(projectId, sinceRevision) {
    const project = requireProject(projectId);
    // The owner may release a device without changing the waiter's revision.
    return publicView({...store.changesSince(projectId, sinceRevision), deviceWait:deviceWait(project)});
  }

  /**
   * Read the DAG write-ahead log.
   *
   * A consumer keeps the `seq` (= `projectSeq`) of the last entry it applied and
   * calls this with `fromSeq` = that seq: the reply is exactly the changes since
   * its position, in order, page by page (`cursor`/`nextCursor`) or bounded
   * (`fromSeq`..`toSeq`). Each public entry also preserves `globalSeq` for the
   * database-wide row id while low-level `store.walQuery` keeps raw row ids.
   */
  function walQuery(input = {}) {
    const projectId = requireProject(input?.projectId).id;
    const limit = Number(input?.limit);
    const fromSeq = Number(input?.fromSeq);
    const toSeq = Number(input?.toSeq);
    const nodeId = typeof input?.nodeId === 'string' && input.nodeId !== '' ? input.nodeId : null;
    const kinds = Array.isArray(input.kinds)
      ? input.kinds.filter((kind) => typeof kind === 'string' && kind !== '')
      : (typeof input?.kinds === 'string' && input.kinds !== '' ? input.kinds.split(',').map((kind) => kind.trim()).filter(Boolean) : null);
    const raw = publicView(store.walQuery({
      projectId,
      fromSeq: Number.isFinite(fromSeq) ? fromSeq : 0,
      toSeq: Number.isFinite(toSeq) ? toSeq : null,
      nodeId,
      kinds,
      limit: Number.isFinite(limit) && limit > 0 ? limit : 100,
      cursor: typeof input?.cursor === 'string' ? input.cursor : null,
      order: input?.order === 'desc' ? 'desc' : 'asc',
    }));
    const entries = Array.isArray(raw?.entries)
      ? raw.entries.map((entry) => {
          const projectSeq = Number.isFinite(entry?.projectSeq) ? entry.projectSeq : entry?.seq;
          const globalSeq = Number.isFinite(entry?.globalSeq) ? entry.globalSeq : entry?.seq;
          return { ...entry, seq: projectSeq, projectSeq, globalSeq };
        })
      : [];
    return { ...raw, entries, kinds: store.walKinds() };
  }

  /** Cursor helper: the newest seq (and total entries) for a project. */
  function walLatest(projectId) {
    const project = requireProject(projectId);
    return publicView(store.walLatestSeq(project.id));
  }

  /**
   * Deliver a completed node (or auto-selected best completed node) back into
   * the project's primary repository directory so final deliverables do not
   * stay fragmented inside hidden worktrees.
   */
  async function deliverToMain(projectId, input = {}) {
    if (typeof git?.deliverBranchToMain !== 'function') {
      throw new LabError('unavailable', 'git engine does not support deliverBranchToMain', 503);
    }
    const runDeliver = async () => {
    const requireVerifiedGoal = input?.requireVerifiedGoal === true;
    const isAutoDelivery = input?.autoDelivery === true;
    if ((requireVerifiedGoal || isAutoDelivery) && typeof kernel?.executor?.ensureRecoveredLocked === 'function') {
      await kernel.executor.ensureRecoveredLocked(projectId);
    }
    const project = requireProject(projectId);
    if (isAutoDelivery) {
      if (project.mode !== 'auto'
        || project.autoState?.status !== 'paused'
        || project.config?.auto?.autoDeliverBest !== true
        || (input?.expectedAutoGeneration !== undefined && (project.autoState?.startedAt ?? null) !== input.expectedAutoGeneration)
        || (typeof input?.expectedPauseReason === 'string' && input.expectedPauseReason && project.autoState?.pauseReason !== input.expectedPauseReason)) {
        throw new LabError('auto_stopped', 'Automatic delivery aborted because the auto run state or delivery setting changed.', 409);
      }
    }
    const allNodes = store.listNodes(projectId).filter((n) => n && !n.archivedAt && n.kind !== 'gpu_job');
    let targetNode = null;
    if (requireVerifiedGoal) {
      if (typeof input?.nodeId !== 'string' || !input.nodeId.trim()) {
        throw new LabError('deliver_unverified_goal', 'Verified goal delivery requires an explicit accepted nodeId.', 409);
      }
      targetNode = allNodes.find((n) => n.id === input.nodeId.trim()) ?? null;
      if (!targetNode) throw new LabError('deliver_node_ineligible', `Accepted goal node ${input.nodeId} is missing or archived.`, 409);
      if (targetNode.status !== 'completed' || targetNode.report?.success !== true || !targetNode.git?.headCommit
        || targetNode.pendingHighReview || targetNode.dispatchHold
        || hasActiveLogicHold(targetNode) || hasUnsettledOwner(targetNode)) {
        throw new LabError('deliver_node_ineligible', `Accepted goal node ${targetNode.id} is no longer eligible for delivery.`, 409);
      }
      if (typeof input?.expectedHeadCommit !== 'string' || !input.expectedHeadCommit
        || targetNode.git.headCommit !== input.expectedHeadCommit) {
        throw new LabError('deliver_commit_mismatch', `Accepted goal node ${targetNode.id} headCommit changed before delivery.`, 409);
      }
      const autoPolicy = project.autoState?.autonomy;
      const currentGoal = autonomyGoal(project);
      if ((typeof input?.expectedGoal === 'string' && input.expectedGoal && currentGoal !== input.expectedGoal)
        || autoPolicy?.goalReached !== true
        || autoPolicy?.bestNodeId !== targetNode.id
        || (autoPolicy?.bestHeadCommit && autoPolicy.bestHeadCommit !== targetNode.git.headCommit)) {
        throw new LabError('deliver_goal_mismatch', 'Project goal or acceptance state no longer matches the target node.', 409);
      }
    } else if (typeof input?.nodeId === 'string' && input.nodeId.trim()) {
      targetNode = allNodes.find((n) => n.id === input.nodeId.trim());
      if (!targetNode) throw new LabError('not_found', `unknown node: ${input.nodeId}`, 404);
      if (!targetNode.git?.headCommit) throw new LabError('bad_state', `node ${targetNode.id} has no committed headCommit yet`, 409);
      if (typeof input?.expectedHeadCommit === 'string' && input.expectedHeadCommit
        && targetNode.git.headCommit !== input.expectedHeadCommit) {
        throw new LabError('deliver_commit_mismatch', `node ${targetNode.id} headCommit changed before delivery`, 409);
      }
    } else {
      const parentIds = new Set();
      for (const n of allNodes) {
        if (n.status === 'proposed' || isNonBlockingSuccessor(n)) continue;
        if (n.parentId) parentIds.add(n.parentId);
        if (Array.isArray(n.parentIds)) for (const pid of n.parentIds) parentIds.add(pid);
      }
      const candidates = allNodes
        .filter((n) => n.status === 'completed' && n.git?.headCommit)
        .sort((a, b) => {
          const sa = a.report?.success === false ? 0 : 1;
          const sb = b.report?.success === false ? 0 : 1;
          if (sb !== sa) return sb - sa;
          const la = parentIds.has(a.id) ? 0 : 1;
          const lb = parentIds.has(b.id) ? 0 : 1;
          if (lb !== la) return lb - la;
          return Number(b.timestamps?.completedAt ?? b.timestamps?.updatedAt ?? 0)
            - Number(a.timestamps?.completedAt ?? a.timestamps?.updatedAt ?? 0);
        });
      targetNode = candidates[0] ?? null;
      if (!targetNode) {
        throw new LabError('no_deliverable_node', 'No completed node with a committed snapshot is available to deliver.', 409);
      }
    }

    const metricsLines = Array.isArray(targetNode.report?.metrics)
      ? targetNode.report.metrics.map((m) => `- **${m.name}**: ${m.value}${m.unit ? ` ${m.unit}` : ''}`)
      : [];
    const reproduceLines = Array.isArray(targetNode.report?.reproduce)
      ? targetNode.report.reproduce.map((cmd) => `- \`${cmd}\``)
      : [];
    const summaryMd = [
      `# MetaInfer Delivery Manifest`,
      ``,
      `- **Project**: ${project.name} (\`${project.id}\`)`,
      `- **Delivered Node**: \`${targetNode.id}\` — ${targetNode.title}`,
      `- **Source Commit**: \`${targetNode.git.headCommit}\``,
      `- **Delivered At**: ${new Date().toISOString()}`,
      ``,
      `## Summary`,
      targetNode.report?.summary || '(no summary provided)',
      ...(metricsLines.length ? ['', '## Key Metrics', ...metricsLines] : []),
      ...(reproduceLines.length ? ['', '## Reproduce', ...reproduceLines] : []),
      '',
    ].join('\n');

    const resolvedTargetBranch = typeof input?.targetBranch === 'string' && input.targetBranch.trim()
      ? input.targetBranch.trim()
      : (project.repo.baseBranch || 'main');
    const resolvedDeliveryBranch = typeof input?.deliveryBranchName === 'string' && input.deliveryBranchName.trim()
      ? input.deliveryBranchName.trim()
      : `metainfer/deliver-${targetNode.id}`;
    if (!resolvedDeliveryBranch.startsWith('metainfer/')) {
      throw new LabError('bad_branch', 'deliveryBranchName must start with "metainfer/"', 400);
    }
    if (resolvedDeliveryBranch === resolvedTargetBranch) {
      throw new LabError('bad_branch', 'deliveryBranchName must differ from targetBranch', 400);
    }

    const delivered = await git.deliverBranchToMain(project.repo.path, {
      sourceCommit: targetNode.git.headCommit,
      targetBranch: resolvedTargetBranch,
      deliveryBranchName: resolvedDeliveryBranch,
      applyToWorkdir: input?.applyToWorkdir !== false,
      force: input?.force === true,
      summaryMarkdown: input?.writeManifest === false ? null : summaryMd,
      project,
    });

    const skipped = delivered.skipped === true || (delivered.appliedToMain !== true && delivered.branchUpdated === false);
    const branchUpdated = skipped ? false : (delivered.branchUpdated !== false);
    const record = {
      nodeId: targetNode.id,
      nodeTitle: targetNode.title,
      sourceCommit: delivered.sourceCommit,
      finalCommit: delivered.finalCommit,
      deliveryBranch: delivered.deliveryBranch,
      targetBranch: delivered.targetBranch,
      appliedToMain: delivered.appliedToMain === true,
      branchUpdated,
      skipped,
      warning: delivered.warning ?? null,
      deliveredAt: Date.now(),
    };
    if (skipped) {
      return record;
    }
    if (kernel?.executor) {
      const commitFn = typeof kernel.executor.commitLocked === 'function' && typeof store?.withProjectLock === 'function'
        ? kernel.executor.commitLocked
        : kernel.executor.commit;
      const commitResult = await commitFn(projectId, {
        actor: { kind: 'human', id: 'operator' },
        causeId: `deliver:${targetNode.id}`,
        mutations: [
          { op: 'project.update', set: { lastDelivery: record } },
          { op: 'event.record', type: 'project/delivered', nodeId: targetNode.id, data: record },
        ],
      });
      if (commitResult?.ok !== true) {
        throw new LabError(
          commitResult?.code ?? 'commit_failed',
          commitResult?.message ?? 'failed to record delivery in kernel',
          500,
        );
      }
    }
    if (notifier?.notify) notifier.notify(project, 'project/delivered', record);
    return record;
    };
    return typeof store?.withProjectLock === 'function'
      ? store.withProjectLock(projectId, runDeliver)
      : runDeliver();
  }

  return {
  listProjects, validateRepo, prepareRepo, gitStatus, installGit, createProject, getState,
  listNodesPage, getNode, changesSince, walQuery, walLatest, deliverToMain,
  };
}
