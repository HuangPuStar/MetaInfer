import { reportFault } from '../observability/faults.js';
import path from 'node:path';
import { cp, mkdir, rename, rm } from 'node:fs/promises';
import { dshHome } from '../store.js';
import { buildStatusFacts } from '../observability/status.js';
import { computeProjectMetrics } from '../observability/metrics.js';
import { queryDag, dagGet, mapDag, walkDag } from '../context/dag.js';
import { createExplorationBudget } from '../context/limits.js';
import { runnableSince } from '../kernel/runnable.js';
import { rejection } from '../kernel/errors.js';
import { publicView } from '../kernel/actors.js';
import { createCurator } from '../experts/curator.js';
import { buildHierarchyReview, chiefActivationMetrics, chiefPolicy, escalationRate } from '../experts/hierarchy.js';
import { DISK_PRUNE_EXEC, assertDiskPruneAuthorized, verifySafePruneSource } from './disk-safety.js';
import { text, actorFromDisputeExecution } from './config.js';

export function createQueryAndDispatch({
  metricsCollector, explainer, ledgerReader, diffCache, budgets, MAX_BUDGET_SESSIONS,
  requireProject, commitMutations, commitProjectFields, requireNode, escalateStalled,
  autoStatus, archiveDeferred, autoJoinCompleted, rotateDueExperts, sweepDisputes, store,
  git, orchestrator, auto, cluster, dispatchOnce,
  }) {


  /**
   * One dispatcher for the `metainfer_lab` agent tool (same operations as the UI).
   * @param {object} input tool arguments.
   * @returns {Promise<object>} compact result object for the tool.
   */
  function budgetFor(exec) {
    const sessionId = exec?.agent?.session?.id ?? 'anonymous';
    let entry = budgets.get(sessionId);
    if (!entry) {
      entry = { budget: createExplorationBudget(), lastAt: Date.now() };
      if (budgets.size >= MAX_BUDGET_SESSIONS) {
        const oldest = [...budgets.entries()].sort((a, b) => a[1].lastAt - b[1].lastAt)[0];
        if (oldest) budgets.delete(oldest[0]);
      }
      budgets.set(sessionId, entry);
    }
    entry.lastAt = Date.now();
    return entry.budget;
  }

  function projectNodes(projectId) {
    requireProject(projectId);
    return store.listNodes(projectId);
  }

  const observerSweepAt = new Map();

  function forgetObserverState(projectId) {
    observerSweepAt.delete(projectId);
  }

  async function moveAcrossDevices(source, target) {
    try {
      await rename(source, target);
    } catch (error) {
      if (error?.code !== 'EXDEV') throw error;
      await cp(source, target, { recursive: true, force: true, errorOnExist: false, verbatimSymlinks: true });
      try {
        await rm(source, { recursive: true, force: true });
      } catch (rmError) {
        await rm(target, { recursive: true, force: true }).catch(() => {});
        throw rmError;
      }
    }
  }

  async function dispatchOnceAction(projectId, options = {}) {
    if (typeof dispatchOnce !== 'function') {
      return rejection('unavailable', 'deterministic dispatch is not wired in this Host build');
    }
    requireProject(projectId);
    const now = Date.now();
    // The auto tick runs every 2s; scanning the full event log for observer
    // dedup on every tick would be O(all events). Explicit dispatch_once still
    // sweeps immediately, while auto sweeps at the observer's own cadence.
    const sweepObserver = options.includeStatus !== false
      || now - (observerSweepAt.get(projectId) ?? 0) >= 30_000;
    if (sweepObserver) {
      observerSweepAt.set(projectId, now);
      await escalateStalled(projectId, { now });
    }
    await archiveDeferred(projectId, { now });
    const joined = await autoJoinCompleted(projectId);
    await rotateDueExperts(projectId);
    // Timeout defaults are applied by the same tick that takes the dispatch
    // commit point; a pending dispute therefore cannot block forever.
    await sweepDisputes(projectId);
    const round = await dispatchOnce(projectId, options);
    // O3: runnable→claimed latency is measured from the instant the node could
    // actually enter the runnable queue (plannedAt, deferUntil or the release
    // of dispatchHold), not from createdAt. The same pass records the
    // per-decision rows so a percentile can be audited back to a concrete node.
    const afterNodes = new Map(store.listNodes(projectId).map((node) => [node.id, node]));
    const at = Date.now();
    const queueWaits = [];
    const decisions = [];
    for (const nodeId of round.startedNodeIds ?? []) {
      const node = afterNodes.get(nodeId);
      const queuedAt = runnableSince(node);
      const startedAt = Number(node?.timestamps?.startedAt ?? at);
      const waitMs = Number.isFinite(queuedAt) ? Math.max(0, startedAt - queuedAt) : null;
      if (waitMs !== null) queueWaits.push({ nodeId, waitMs });
      decisions.push({ nodeId, status: 'started', code: null, waitMs, at });
    }
    for (const skip of round.skipped ?? []) {
      decisions.push({ nodeId: skip?.nodeId ?? null, status: skip?.status ?? 'skipped', code: skip?.code ?? null, waitMs: null, at });
    }
    metricsCollector.recordDispatch(projectId, {
      durationMs: round.durationMs ?? 0,
      started: round.started ?? 0,
      skipped: round.skipped ?? [],
      queueWaits,
      decisions,
      at,
    });
    if (options.includeStatus === false) return { ...round };
    return { ...round, status: await statusFacts(projectId) };
  }

  /**
   * Resource-side facts for one node (or the project): queue position, held and
   * free pools, the broker's blocked reason and any reserved start. This is the
   * read-only tool experts use before proposing a smaller shape; it never
   * mutates or reserves anything.
   */
  async function resourceStatus(projectId, nodeId = null) {
    const facts = await statusFacts(projectId);
    const node = nodeId ? requireNode(projectId, nodeId) : null;
    const queueEntry = node ? facts.queueRows.find((row) => row.nodeId === node.id) ?? null : null;
    const position = queueEntry
      ? facts.queueRows.findIndex((row) => row.nodeId === node.id) + 1
      : null;
    const resourceWait = node?.resourceWait ?? null;
    return {
      ok: true,
      projectId,
      revision: facts.revision,
      generatedAt: facts.generatedAt,
      resources: facts.resources,
      queue: {
        runnable: facts._truncated?.nextToStart?.total ?? facts.nextToStart.length,
        truncated: facts._truncated?.nextToStart ?? null,
        position,
      },
      node: node
        ? {
            nodeId: node.id,
            status: node.status,
            priority: node.priority ?? null,
            needs: node.needs ?? {},
            resourcesHeld: node.resourcesHeld ?? {},
            lease: node.lease ?? null,
            resourceWait,
            blockedBy: resourceWait?.reason ?? resourceWait?.code ?? node.sandboxGate?.code ?? node.dispatchHold?.code ?? queueEntry?.why ?? null,
            reservedStartAt: resourceWait?.startAt ?? resourceWait?.reservedStartAt ?? null,
            why: queueEntry?.why ?? null,
          }
        : null,
    };
  }

  async function statusFacts(projectId) {
    const project = requireProject(projectId);
    let autoStatus = null;
    try {
      autoStatus = auto.statusOf(projectId);
    } catch (fault) {
      reportFault('lab/query-and-dispatch.statusFacts:151', fault);
      autoStatus = null;
    }
    return buildStatusFacts({
      project,
      nodes: store.listNodes(projectId),
      auto: autoStatus,
      cluster,
      now: Date.now(),
    });
  }

  async function metricsFor(projectId) {
    const project = requireProject(projectId);
    let autoStatus = null;
    try {
      autoStatus = auto.statusOf(projectId);
    } catch (fault) {
      reportFault('lab/query-and-dispatch.metricsFor:168', fault);
      autoStatus = null;
    }
    const nodes = store.listNodes(projectId);
    const runs = store.listRuns(projectId, 100);
    const metrics = computeProjectMetrics({
      project,
      nodes,
      archived: store.countArchived(projectId),
      runs,
      cycles: store.listCycles(projectId, 100),
      live: metricsCollector.snapshot(projectId),
      auto: autoStatus,
      now: Date.now(),
    });
    // C2/5.4: expose the hierarchy's chief ratio, escalation rate, pending
    // windows and compression/coverage next to the ordinary run metrics.
    const hierarchy = buildHierarchyReview({ project, nodes, now: Date.now() });
    const chiefRuns = runs.filter((run) => run.preset === 'lab-chief' || run.expertId === 'lab-chief' || run.createdBy === 'lab-chief');
    const completed = nodes.filter((node) => node.status === 'completed').length;
    const escalationRows = Array.isArray(project.reviewEscalations) ? project.reviewEscalations : [];
    return {
      ...metrics,
      review: {
        levels: hierarchy.layers.map((layer) => layer.level),
        branchCount: hierarchy.branchCount,
        groupedTeams: hierarchy.groupedTeams,
        chief: { ...chiefPolicy(project), ...chiefActivationMetrics({ activations: chiefRuns.length, completed }) },
        escalationRate: escalationRate({ escalations: escalationRows, intents: Array.isArray(project.intents) ? project.intents : [] }),
        pendingHighReview: nodes.filter((node) => node.pendingHighReview).length,
        unreviewed: nodes.filter((node) => node.highReview?.status === 'unreviewed').length,
        coverage: hierarchy.coverage,
        compression: hierarchy.compression.perLayer,
      },
    };
  }

  function explainNode(projectId, nodeId, options = {}) {
    requireProject(projectId);
    return publicView(explainer.explainNode(projectId, nodeId, options));
  }

  function traceExplain(projectId, nodeId, options = {}) {
    requireProject(projectId);
    return publicView(explainer.traceExplain(projectId, nodeId, options));
  }

  function projectRevision(projectId) {
    return store.getProject(projectId)?.revision ?? 0;
  }

  async function dagQuery(projectId, input, exec) {
    const budget = budgetFor(exec);
    const nodes = projectNodes(projectId);
    const result = { ...queryDag({
      nodes,
      filter: input?.filter ?? {},
      select: input?.select,
      limit: input?.limit,
      cursor: input?.cursor ?? null,
      order: input?.order,
    }), revision: projectRevision(projectId) };
    const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
    const charge = budget.charge({ bytes });
    if (!charge.ok) return { ok: false, error: { code: charge.code, dimension: charge.dimension, message: charge.message, nextStep: charge.nextStep } };
    return { ...result, budget: { remaining: charge.remaining } };
  }

  async function dagGetAction(projectId, input, exec) {
    const budget = budgetFor(exec);
    const result = { ...dagGet({ nodes: projectNodes(projectId), nodeIds: input?.nodeIds ?? [], select: input?.select, neighbors: input?.neighbors !== false }), revision: projectRevision(projectId) };
    const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
    const charge = budget.charge({ bytes });
    if (!charge.ok) return { ok: false, error: { code: charge.code, dimension: charge.dimension, message: charge.message, nextStep: charge.nextStep } };
    return { ...result, budget: { remaining: charge.remaining } };
  }

  function dagMapAction(projectId, input) {
    requireProject(projectId);
    const by = ['status', 'depth', 'owner', 'parent'].includes(input?.by) ? input.by : 'status';
    const sample = Number.isFinite(input?.sample) ? Math.max(1, Math.min(20, input.sample)) : 5;
    const revision = projectRevision(projectId);
    return mapDag({ nodes: projectNodes(projectId), by, sample, envelope: { projectId, revision } });
  }

  function dagWalkAction(projectId, input) {
    requireProject(projectId);
    const from = text(input?.from, 'from', { required: true, max: 120 });
    const nodes = projectNodes(projectId);
    const revision = projectRevision(projectId);
    if (input?.direction === 'both') {
      const up = walkDag({ nodes, from, direction: 'up', depth: input?.depth, limit: input?.limit, envelope: { projectId, revision } });
      if (up.ok !== true) return rejection(up.code ?? 'node_not_found', up.message ?? `node ${from} does not exist`);
      const down = walkDag({ nodes, from, direction: 'down', depth: input?.depth, limit: input?.limit, envelope: { projectId, revision } });
      if (down.ok !== true) return rejection(down.code ?? 'node_not_found', down.message ?? `node ${from} does not exist`);
      const nodeMap = new Map();
      for (const row of [...(up.nodes ?? []), ...(down.nodes ?? [])]) {
        if (row && typeof row.id === 'string' && !nodeMap.has(row.id)) nodeMap.set(row.id, row);
      }
      const allMerged = [...nodeMap.values()];
      const maxNodes = Number.isFinite(input?.limit) ? Math.max(1, Math.trunc(input.limit)) : allMerged.length;
      const limitBounded = allMerged.slice(0, maxNodes);
      const edgeKeys = new Set();
      const allEdges = [];
      for (const edge of [...(up.edges ?? []), ...(down.edges ?? [])]) {
        if (!edge) continue;
        const key = `${edge.from}->${edge.to}`;
        if (edgeKeys.has(key)) continue;
        edgeKeys.add(key);
        allEdges.push(edge);
      }
      const maxBytes = 24 * 1024;
      const totalDiscovered = Math.max(
        allMerged.length,
        (up.truncated?.discovered ?? up.nodes?.length ?? 0) + (down.truncated?.discovered ?? down.nodes?.length ?? 0) - 1,
      );
      const stabilizeBytes = (obj) => {
        if (!obj.truncated) return Buffer.byteLength(JSON.stringify(obj), 'utf8');
        obj.truncated.bytes = { max: maxBytes, used: 0 };
        let measured = 0;
        for (let pass = 0; pass < 4; pass += 1) {
          measured = Buffer.byteLength(JSON.stringify(obj), 'utf8');
          if (obj.truncated.bytes.used === measured) break;
          obj.truncated.bytes.used = measured;
        }
        return measured;
      };
      const buildMerged = (kept, byteHit) => {
        const ids = new Set(kept.map((row) => row.id));
        const edges = allEdges.filter((edge) => ids.has(edge.from) && ids.has(edge.to));
        const pageLimited = byteHit || kept.length < limitBounded.length;
        const limitHit = limitBounded.length < allMerged.length;
        const wasTruncated = Boolean(pageLimited || limitHit || up.truncated || down.truncated);
        return {
          ok: true,
          projectId,
          revision,
          from,
          direction: 'both',
          depth: up.depth,
          nodes: kept,
          edges,
          truncated: wasTruncated
            ? {
                shown: kept.length,
                total: Math.max(0, totalDiscovered - 1),
                discovered: totalDiscovered,
                reachable: Math.max(0, totalDiscovered - 1),
                reason: (pageLimited || up.truncated?.reason === 'bytes' || down.truncated?.reason === 'bytes') ? 'bytes' : 'limit',
              }
            : null,
        };
      };
      let kept = limitBounded;
      let merged = buildMerged(kept, false);
      let usedBytes = merged.truncated ? stabilizeBytes(merged) : Buffer.byteLength(JSON.stringify(merged), 'utf8');
      while (kept.length > 0 && usedBytes > maxBytes) {
        kept = kept.slice(0, -1);
        merged = buildMerged(kept, true);
        usedBytes = stabilizeBytes(merged);
      }
      if (merged.truncated) {
        stabilizeBytes(merged);
      }
      return merged;
    }
    const result = walkDag({ nodes, from, direction: ['up', 'ancestors'].includes(input?.direction) ? 'up' : 'down', depth: input?.depth, limit: input?.limit, envelope: { projectId, revision } });
    if (result.ok !== true) return rejection(result.code ?? 'node_not_found', result.message ?? `node ${from} does not exist`);
    return result;
  }

  function dagDiffAction(projectId, input) {
    requireProject(projectId);
    const since = Number.isFinite(Number(input?.sinceRevision)) ? Math.max(0, Math.trunc(Number(input.sinceRevision))) : null;
    const nodes = projectNodes(projectId);
    const revision = projectRevision(projectId);
    // The cache keeps a bounded snapshot history. A caller-supplied revision
    // older than that history cannot be reconstructed (events are the durable
    // source) — the cache returns `diff_unavailable` instead of a wrong delta.
    return { ...diffCache.diff(projectId, nodes, revision, since), projectId, revision };
  }

  // ---------------------------------------------------------------------------
  // Disk audit (2026-11-26): worktrees accumulate untracked raw captures. Report
  // what is there and, on explicit human confirmation, move duplicates to trash.
  // ---------------------------------------------------------------------------
  const DISK_AUDIT_MIN_HASH_BYTES = 20 * 1024 * 1024;
  const DISK_AUDIT_MAX_HASH_FILES = 120;

  async function diskReport(projectId) {
    requireProject(projectId);
    if (typeof git?.untrackedFiles !== 'function') return rejection('unavailable', 'git engine cannot inspect worktrees');
    const nodes = store.listNodes(projectId);
    const rows = [];
    const bySize = new Map();
    let hashed = 0;
    for (const node of nodes) {
      const worktree = node.git?.worktreePath;
      if (!worktree) continue;
      const files = await git.untrackedFiles(worktree);
      const totalBytes = files.reduce((sum, file) => sum + Number(file.size ?? 0), 0);
      if (files.length === 0) continue;
      const top = [...files].sort((left, right) => right.size - left.size).slice(0, 10);
      rows.push({
        nodeId: node.id,
        status: node.status,
        untrackedFiles: files.length,
        untrackedBytes: totalBytes,
        top: top.map((file) => ({ path: file.path, sizeBytes: file.size })),
      });
      for (const file of files) {
        if (file.size < DISK_AUDIT_MIN_HASH_BYTES || hashed >= DISK_AUDIT_MAX_HASH_FILES) continue;
        hashed += 1;
        const digest = await hashFile(path.join(worktree, file.path));
        if (!digest) continue;
        const key = `${digest}:${file.size}`;
        if (!bySize.has(key)) bySize.set(key, { digest, sizeBytes: file.size, copies: [] });
        bySize.get(key).copies.push({ nodeId: node.id, status: node.status, path: file.path, worktree, absolute: path.join(worktree, file.path) });
      }
    }
    const duplicates = [...bySize.values()]
      .filter((group) => group.copies.length > 1)
      .map((group) => ({
        digest: group.digest,
        sizeBytes: group.sizeBytes,
        copies: group.copies.map(({ absolute, ...rest }) => rest),
        reclaimableBytes: group.sizeBytes * (group.copies.length - 1),
      }))
      .sort((left, right) => right.reclaimableBytes - left.reclaimableBytes);
    const totals = rows.reduce((acc, row) => ({
      untrackedFiles: acc.untrackedFiles + row.untrackedFiles,
      untrackedBytes: acc.untrackedBytes + row.untrackedBytes,
    }), { untrackedFiles: 0, untrackedBytes: 0 });
    return {
      ok: true,
      projectId,
      totals: { ...totals, reclaimableBytes: duplicates.reduce((sum, group) => sum + group.reclaimableBytes, 0) },
      nodes: rows.sort((left, right) => right.untrackedBytes - left.untrackedBytes),
      duplicates,
      hashedFiles: hashed,
    };
  }

  async function hashFile(absolutePath) {
    try {
      const { createHash } = await import('node:crypto');
      const handle = await import('node:fs');
      const hash = createHash('sha256');
      await new Promise((resolve, reject) => {
        const stream = handle.createReadStream(absolutePath);
        stream.on('data', (chunk) => hash.update(chunk));
        stream.on('error', reject);
        stream.on('end', resolve);
      });
      return hash.digest('hex');
    } catch (fault) {
      reportFault('lab/query-and-dispatch.hashFile:347', fault);
      return null;
    }
  }

  async function diskPrune(projectId, input = {}) {
    const project = requireProject(projectId);
    const hasExec = Boolean(input && Object.prototype.hasOwnProperty.call(input, DISK_PRUNE_EXEC) && input[DISK_PRUNE_EXEC]);
    const actor = hasExec ? actorFromDisputeExecution(input[DISK_PRUNE_EXEC]) : null;
    assertDiskPruneAuthorized({ input, hasExec, actor });
    const report = await diskReport(projectId);
    if (report.ok !== true) return report;
    const running = new Set(store.listNodes(projectId).filter((node) => node.status === 'running').map((node) => node.id));
    const actions = [];
    const trashRoot = path.join(dshHome(), 'metainfer-research-lab', 'trash', `disk-prune-${Date.now()}`);
    let reclaimedBytes = 0;
    for (const group of report.duplicates) {
      const keep = group.copies[0];
      for (const copy of group.copies.slice(1)) {
        if (running.has(copy.nodeId)) { actions.push({ ...copy, action: 'skipped-running' }); continue; }
        const source = path.join(copy.worktree ?? path.join(project.repo.worktreeRoot, copy.nodeId), copy.path);
        const safe = await verifySafePruneSource({ worktreeRoot: project.repo.worktreeRoot, candidatePath: source });
        if (!safe.ok) {
          actions.push({ ...copy, action: 'skipped-unsafe', error: safe.error });
          continue;
        }
        const target = path.join(trashRoot, copy.nodeId, copy.path);
        if (input?.dryRun === true) { actions.push({ ...copy, action: 'would-move', sizeBytes: group.sizeBytes }); continue; }
        try {
          await mkdir(path.dirname(target), { recursive: true });
          await moveAcrossDevices(safe.sourceReal, target);
          actions.push({ ...copy, action: 'moved', sizeBytes: group.sizeBytes });
          reclaimedBytes += group.sizeBytes;
        } catch (error) {
          actions.push({ ...copy, action: 'failed', error: error instanceof Error ? error.message : String(error) });
        }
      }
      actions.push({ nodeId: keep.nodeId, path: keep.path, action: 'kept' });
    }
    if (input?.dryRun !== true && reclaimedBytes > 0) {
      try {
        await commitProjectFields(projectId, {}, {
          actor: actor ?? { kind: 'human', id: 'operator' },
          eventType: 'project/disk_pruned',
          eventData: { reclaimedBytes, trashRoot, moved: actions.filter((row) => row.action === 'moved').length },
          causeId: `disk-prune:${projectId}`,
        });
      } catch (fault) { reportFault('lab/query-and-dispatch.diskPrune:394', fault); /* the audit event is best effort; the move already happened */ }
    }
    return { ok: true, projectId, dryRun: input?.dryRun === true, reclaimedBytes, trashRoot: input?.dryRun === true ? null : trashRoot, actions };
  }

  async function nodesPageAction(projectId, input) {
    requireProject(projectId);
    const limit = Number.isFinite(input?.limit) ? Math.max(1, Math.min(500, input.limit)) : 100;
    const cursor = typeof input?.cursor === 'string' && input.cursor ? input.cursor : null;
    const size = Math.trunc(limit);
    const rows = store.listNodes(projectId, { limit: size + 1, cursor });
    const total = store.countNodes(projectId);
    const page = rows.slice(0, size);
    const nextCursor = rows.length > size ? page.at(-1).id : null;
    // Full prompts/reports made this page huge and burned context on every call.
    // Return the planning fields by default; `full: true` still yields the raw record.
    const nodes = input?.full === true ? page : page.map((node) => ({
      id: node.id,
      title: node.title,
      status: node.status,
      kind: node.kind ?? null,
      parentIds: node.parentIds?.length ? node.parentIds : node.parentId ? [node.parentId] : [],
      currentAttempt: node.currentAttempt ?? 0,
      priority: node.priority ?? null,
      error: node.error ? { code: node.error.code ?? null, message: node.error.message ?? '' } : null,
      timestamps: {
        createdAt: node.timestamps?.createdAt ?? null,
        startedAt: node.timestamps?.startedAt ?? null,
        completedAt: node.timestamps?.completedAt ?? null,
      },
    }));
    return { ok: true, projectId, nodes, nextCursor, total, hasMore: nextCursor !== null, compact: input?.full !== true };
  }

  async function eventsPageAction(projectId, input) {
    requireProject(projectId);
    const after = Number.isFinite(Number(input?.after)) ? Math.max(0, Math.trunc(Number(input.after))) : 0;
    const limit = Number.isFinite(input?.limit) ? Math.max(1, Math.min(500, input.limit)) : 100;
    const page = store.pageEvents(projectId, { after, limit });
    return { ok: true, projectId, events: page.events, nextSeq: page.nextSeq, total: page.total, hasMore: page.hasMore };
  }

  function reviewClaimAction(projectId, input, exec) {
    requireProject(projectId);
    if (!orchestrator) return rejection('unavailable', 'review claims are not wired');
    const nodeId = text(input?.nodeId, 'nodeId', { required: true, max: 120 });
    const expertId = exec?.agent?.session?.id ?? 'operator';
    const result = orchestrator.reviewClaims.claim({ projectId, nodeId, expertId, intent: input?.op, title: input?.title, ttlMs: input?.ttlMs });
    if (result.ok !== true) return rejection(result.code ?? 'review_claimed', result.message ?? 'claim failed', result.holder ? { holder: result.holder } : {});
    return { ok: true, claim: result.claim, refreshed: result.refreshed === true };
  }

  function reviewReleaseAction(projectId, input, exec) {
    requireProject(projectId);
    if (!orchestrator) return rejection('unavailable', 'review claims are not wired');
    const nodeId = text(input?.nodeId, 'nodeId', { required: true, max: 120 });
    const expertId = exec?.agent?.session?.id ?? 'operator';
    const result = orchestrator.reviewClaims.release({ projectId, nodeId, expertId });
    if (result.ok !== true) return rejection(result.code ?? 'not_claimed', result.message ?? 'release failed', result.holder ? { holder: result.holder } : {});
    return { ok: true };
  }

  function reviewClaimsAction(projectId) {
    requireProject(projectId);
    if (!orchestrator) return rejection('unavailable', 'review claims are not wired');
    return { ok: true, projectId, claims: orchestrator.reviewClaims.list(projectId) };
  }

  function ledgerRead(projectId, limits) {
    requireProject(projectId);
    return publicView({ ok: true, projectId, ledger: ledgerReader.view(projectId, limits) });
  }

  async function ledgerUpdate(projectId, input, exec) {
    const project = requireProject(projectId);
    const op = input?.op;
    // `id` is the claim id. The public tool schema never documented it, so agents
    // legitimately call ledger_update(op=open, hypothesis=...) without one and used
    // to get a hard "id is required" — mint a stable-ish one instead of failing.
    const rawId = typeof input?.id === 'string' ? input.id.trim() : '';
    const id = rawId
      ? text(rawId, 'id', { required: true, max: 120 })
      : `claim-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const known = ['open', 'confirm', 'rule_out'];
    if (!known.includes(op)) {
      return rejection('bad_request', `ledger op must be one of ${known.join(', ')}`);
    }
    const data = { id, expertId: exec?.agent?.session?.id ?? 'operator' };
    if (op === 'open') data.hypothesis = text(input?.hypothesis, 'hypothesis', { required: true, max: 2000 });
    if (op === 'rule_out') data.reason = text(input?.reason, 'reason', { required: true, max: 1000 });
    if (op === 'confirm') data.note = text(input?.note, 'note', { max: 1000 });
    if (input?.nodeId) data.nodeId = text(input.nodeId, 'nodeId', { max: 120 });
    if (Array.isArray(input?.evidence)) data.evidence = input.evidence.slice(0, 10);
    const result = await commitMutations(projectId, [{
      op: 'event.record',
      type: `ledger/${op}`,
      data,
    }], { actor: { kind: 'expert', id: data.expertId }, causeId: `ledger:${projectId}:${data.expertId}` });
    const event = result.events[0];
    ledgerReader.invalidate(projectId);
    return { ok: true, projectId, event: { seq: event.seq, type: event.type }, ledger: ledgerReader.view(projectId) };
  }

  const curator = createCurator({ clock: () => Date.now() });

  return {
  dispatchOnceAction, resourceStatus, statusFacts, metricsFor, explainNode, traceExplain,
  dagQuery, dagGetAction, dagMapAction, dagWalkAction, dagDiffAction, diskReport,
  diskPrune, nodesPageAction, eventsPageAction, reviewClaimAction, reviewReleaseAction,
  reviewClaimsAction, ledgerRead, ledgerUpdate, curator, forgetObserverState,
  };
}
