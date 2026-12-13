import { reportFault } from '../observability/faults.js';
import { normalizePriority } from '../kernel/priority.js';
import { runnableQueue, runnableSince } from '../kernel/runnable.js';
import { capacityOf, nodeFits } from '../kernel/capacity.js';
import { supportsOnDemandGpu } from '../resource-needs.js';
import { rejection } from '../kernel/errors.js';
import { DISPUTE_RESOLUTIONS, disputeActorVerdict, disputeAuthorityVerdict, effectiveDispute } from '../kernel/disputes.js';
import { actorFromToolExecution } from '../kernel/policy.js';
import { actorKeyOf, publicView, sameActor } from '../kernel/actors.js';
import { createLedgerReader } from '../context/ledger.js';
import { evaluateEscalationTriggers, evaluateThresholdTriggers, queueOverloadState, THRESHOLD_TRIGGER_CODES, TRIGGER_CODES } from '../experts/triggers.js';
import { createResidentSession, RESIDENT_LIMITS } from '../experts/resident.js';
import { normalizeConfig, actorFromDisputeExecution } from './config.js';

export function createEventsAndObservers({
  requireProject, commitMutations, getState, autoStatus, resolveDispute, store, auto,
  readTools = null, queryHandlers = null, ledgerReader = null,
  }) {
  const resolvedReadTools = readTools ?? queryHandlers ?? null;
  const ownLedgerReader = !ledgerReader && store && (typeof store.queryEvents === 'function' || typeof store.listEvents === 'function')
    ? createLedgerReader({ store })
    : null;
  const activeLedgerReader = ledgerReader ?? ownLedgerReader;


  async function getEvents(projectId, after = 0, options = {}) {
    requireProject(projectId);
    const parsedAfter = Number.isFinite(Number(after)) ? Math.max(0, Math.trunc(Number(after))) : 0;
    if (options.limit !== undefined) {
      const limit = Math.max(1, Math.min(1000, Number.isFinite(options.limit) ? Math.trunc(options.limit) : 100));
      const afterSeq = options.tail === true ? Math.max(0, store.maxEventSeq(projectId) - limit) : parsedAfter;
      const page = store.pageEvents(projectId, { after: afterSeq, limit });
      return publicView({ events: page.events, next: store.maxEventSeq(projectId), page: { total: page.total, hasMore: page.hasMore, nextSeq: page.nextSeq }, _truncated: page.hasMore ? { shown: page.events.length, total: page.total } : null });
    }
    // Wave16: no unbounded read. A caller that does not ask for a page still
    // gets one (bounded) page, and `next` only advances to the last event that
    // was actually returned so a truncated page cannot look complete.
    const total = store.maxEventSeq(projectId);
    // `after = 0` means "show me the log", not "read from the first event ever":
    // a fresh panel wants the recent tail. Bounded either way.
    const page = parsedAfter > 0
      ? store.pageEvents(projectId, { after: parsedAfter, limit: 1000 })
      : store.pageEvents(projectId, { after: Math.max(0, total - 1000), limit: 1000 });
    return publicView({
      events: page.events,
      next: page.hasMore ? page.nextSeq : total,
      page: { total, hasMore: page.hasMore, nextSeq: page.nextSeq, tail: parsedAfter <= 0 },
      _truncated: page.events.length < total ? { shown: page.events.length, total } : null,
    });
  }

  const OBSERVER_STALL_MS = 15 * 60_000;
  const queueOverloadSince = new Map();
  const OBSERVER_STARVE_MS = 10 * 60_000;
  // The cheap observer long-polls for a full minute; a shorter cap would make
  // the external model poll more often than the checklist (5.3.13) allows.
  const OBSERVER_MAX_WAIT_MS = 60_000;

  /**
   * 5.3.13 observe surface: what is running, what is idle, what the event cursor
   * is and which nodes are stalled, starving, or held by a paused driver.
   * Read-only; escalation writes happen in escalateStalled().
   */
  function observerSnapshot(projectId, { now = Date.now(), stallMs = OBSERVER_STALL_MS, starveMs = OBSERVER_STARVE_MS } = {}) {
    const project = requireProject(projectId);
    const nodes = store.listNodes(projectId);
    const events = store.recentEvents(projectId, 40);
    const lastEventByNode = new Map();
    const progressEvents = new Set(['node/started', 'node/activity', 'node/resumed', 'turn/start', 'turn/end', 'assistant/message', 'tool/call', 'tool/use', 'tool/result', 'reasoning/message', 'step/start', 'step/end']);
    for (const event of events) {
      if (!event?.nodeId || !progressEvents.has(event.type)) continue;
      lastEventByNode.set(event.nodeId, Math.max(lastEventByNode.get(event.nodeId) ?? 0, Number(event.at) || 0));
    }
    const running = nodes.filter((node) => node.status === 'running');
    const runningExp = running.filter((node) => node.kind !== 'gpu_job');
    const stalled = runningExp
      .map((node) => {
        const last = Math.max(
          Number(node.timestamps?.lastActivityAt) || 0,
          Number(node.timestamps?.startedAt) || 0,
          lastEventByNode.get(node.id) ?? 0,
        );
        return { nodeId: node.id, title: node.title, idleMs: Math.max(0, now - last), lastActivityAt: last || null };
      })
      .filter((row) => row.idleMs >= stallMs);
    const pools = project.config?.resourcePools ?? {};
    const held = {};
    for (const node of running) {
      for (const [key, amount] of Object.entries(node.resourcesHeld ?? {})) held[key] = (held[key] ?? 0) + Number(amount || 0);
    }
    const maxRunning = Math.max(1, Number(project.config?.maxRunningNodes ?? 1));
    const freeWorkerSlots = Math.max(0, maxRunning - runningExp.length);
    const poolFreeSlots = Object.keys(pools).length > 0
      ? Object.entries(pools).reduce((sum, [key, total]) => sum + Math.max(0, Number(total) - (held[key] ?? 0)), 0)
      : freeWorkerSlots;
    const freeSlots = supportsOnDemandGpu(project.config)
      ? freeWorkerSlots
      : Math.min(freeWorkerSlots, poolFreeSlots);
    const capacity = capacityOf(project, nodes, null);
    const starving = runnableQueue(nodes, now)
      .filter((node) => freeWorkerSlots > 0 && nodeFits(node, capacity))
      .map((node) => {
        const queuedAt = runnableSince(node) ?? 0;
        return {
          nodeId: node.id,
          title: node.title ?? '',
          className: normalizePriority(node.priority).class,
          waitingMs: queuedAt > 0 ? Math.max(0, now - queuedAt) : 0,
          queuedAt: queuedAt || null,
        };
      })
      // A runnable node is only starving when there is a free slot that fits it.
      // On a single-GPU / single-worker arm (including on_demand where the
      // running node holds gpu=0 between gpu_jobs), every queued node crosses
      // the wait threshold by design and must not flood starving_node events.
      .filter((row) => freeSlots > 0 && row.waitingMs >= starveMs);
    const autoStatus = auto?.statusOf?.(projectId) ?? null;
    const pauseReason = autoStatus?.status === 'paused' ? (autoStatus.pauseReason || 'unknown') : null;
    const blockedBy = Array.isArray(autoStatus?.blockedBy) ? autoStatus.blockedBy : [];
    const lastCommitError = autoStatus?.lastCommitError ?? null;
    const openDisputes = (Array.isArray(project.disputes) ? project.disputes : [])
      .map((record) => effectiveDispute(record, now))
      .filter((record) => record.status === 'pending');
    const overload = queueOverloadState(nodes, freeSlots);
    if (!overload.overloaded) queueOverloadSince.delete(projectId);
    else if (!queueOverloadSince.has(projectId)) queueOverloadSince.set(projectId, now);
    let ledger = project.ledger ?? null;
    if (!ledger && activeLedgerReader && typeof activeLedgerReader.view === 'function') {
      try {
        ledger = activeLedgerReader.view(projectId, { open: 50, confirmed: 50, ruledOut: 50 });
      } catch (fault) {
        reportFault('lab/events-and-observers.observerSnapshot:ledger', fault);
      }
    }
    const escalation = evaluateEscalationTriggers({ nodes, project, ledger, knownHypotheses: project.knownHypotheses ?? [], now });
    const thresholds = evaluateThresholdTriggers({
      nodes,
      runs: store.listRuns(projectId, 100),
      intents: Array.isArray(project.intents) ? project.intents : [],
      project,
      now,
      freeSlots,
      queueOverloadSince: queueOverloadSince.get(projectId),
    });
    return publicView({
      ok: true,
      projectId,
      revision: project.revision ?? 0,
      cursor: store.maxEventSeq(projectId),
      now,
      stallMs,
      starveMs,
      running: runningExp.map((node) => ({ nodeId: node.id, title: node.title, startedAt: node.timestamps?.startedAt ?? null })),
      stalled,
      starving,
      pauseReason,
      blockedBy,
      lastCommitError,
      triggers: escalation,
      triggerCodes: [...TRIGGER_CODES],
      thresholdTriggers: thresholds,
      thresholdTriggerCodes: [...THRESHOLD_TRIGGER_CODES],
      openDisputes: openDisputes.map((record) => ({ id: record.id, type: record.type, deadlineAt: record.deadlineAt, authority: record.authority })),
      recentEvents: events.slice(-20).map((event) => ({ seq: event.seq, type: event.type, at: event.at, nodeId: event.nodeId ?? null })),
    });
  }

  /** Build the single escalation envelope when any 5.3.13 condition is met. */
  function observerEscalation(snapshot) {
    if (snapshot.stalled.length > 0) {
      return { code: 'observer_stalled', nodes: snapshot.stalled, stalled: snapshot.stalled, starving: snapshot.starving, pauseReason: snapshot.pauseReason };
    }
    // A paused driver is the root cause; it must not be masked by the
    // starvation it necessarily causes.
    if (snapshot.pauseReason) {
      return { code: 'observer_paused', nodes: [], stalled: snapshot.stalled, starving: snapshot.starving, pauseReason: snapshot.pauseReason };
    }
    if (snapshot.starving.length > 0) {
      return { code: 'observer_starving', nodes: snapshot.starving, stalled: snapshot.stalled, starving: snapshot.starving, pauseReason: snapshot.pauseReason };
    }
    return null;
  }

  /**
   * Long-poll: hold the request until the event cursor advances, a stall /
   * starvation / driver pause is observable, or the 60s bound expires.
   * No model and no write here.
   */
  async function waitForEvents(projectId, { after = null, timeoutMs = OBSERVER_MAX_WAIT_MS, pollMs = 250, signal = null } = {}) {
    requireProject(projectId);
    const started = Date.now();
    const timeout = Number.isFinite(timeoutMs) ? Math.max(0, Math.min(OBSERVER_MAX_WAIT_MS, Math.trunc(timeoutMs))) : OBSERVER_MAX_WAIT_MS;
    const interval = Number.isFinite(pollMs) ? Math.max(25, Math.min(1_000, Math.trunc(pollMs))) : 250;
    let cursor = Number.isFinite(after) ? Math.max(0, Math.trunc(after)) : store.maxEventSeq(projectId);
    const sleep = (ms) => new Promise((resolve) => {
      if (signal?.aborted) { resolve(); return; }
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener?.('abort', onAbort);
        resolve();
      }, ms);
      signal?.addEventListener?.('abort', onAbort, { once: true });
    });
    while (!signal?.aborted && Date.now() - started <= timeout) {
      const page = await getEvents(projectId, cursor);
      if (signal?.aborted) break;
      if (page.events.length > 0) {
        return publicView({
          ok: true,
          projectId,
          events: page.events,
          next: page.next,
          cursor: page.next,
          waitedMs: Date.now() - started,
          timedOut: false,
          escalation: null,
        });
      }
      const snapshot = observerSnapshot(projectId);
      const escalation = observerEscalation(snapshot);
      if (escalation) {
        return publicView({
          ok: true,
          projectId,
          events: [],
          next: page.next,
          cursor: page.next,
          waitedMs: Date.now() - started,
          timedOut: false,
          escalation,
        });
      }
      const remaining = timeout - (Date.now() - started);
      if (remaining <= 0 || signal?.aborted) break;
      await sleep(Math.min(interval, remaining));
      // Keep the original cursor: an event that arrives during the sleep must
      // be returned by the next page read, not silently skipped.
    }
    const aborted = Boolean(signal?.aborted);
    return publicView({
      ok: true,
      projectId,
      events: [],
      next: store.maxEventSeq(projectId),
      cursor: store.maxEventSeq(projectId),
      waitedMs: Date.now() - started,
      timedOut: !aborted,
      ...(aborted ? { aborted: true } : {}),
      escalation: null,
    });
  }

  /** Deterministic escalation write: one observer event per idle/starve/pause window. */
  async function escalateStalled(projectId, { now = Date.now() } = {}) {
    const snapshot = observerSnapshot(projectId, { now });
    // Indexed: escalations are one-per-node-per-window, so a bounded tail is
    // enough for the dedupe and no longer walks the whole history.
    const events = store.queryEvents(projectId, { types: ['observer/escalation'], limit: 2_000, order: 'desc' });
    const escalated = [];
    const starving = [];
    const paused = [];
    for (const row of snapshot.stalled) {
      const lastActivityAt = Number(row.lastActivityAt) || 0;
      const already = events.some((event) => event?.type === 'observer/escalation'
        && event.data?.code === 'stalled_node'
        && event.data?.nodeId === row.nodeId
        && (Number(event.at) || 0) >= lastActivityAt);
      if (already) continue;
      await commitMutations(projectId, [{
        op: 'event.record',
        type: 'observer/escalation',
        data: { nodeId: row.nodeId, code: 'stalled_node', idleMs: row.idleMs, lastActivityAt: row.lastActivityAt ?? null, at: now },
      }], { actor: { kind: 'system', id: 'observer' }, causeId: `observer:escalation:${row.nodeId}:${now}` });
      escalated.push(row.nodeId);
    }
    for (const row of snapshot.starving) {
      const queuedAt = Number(row.queuedAt) || 0;
      const already = events.some((event) => event?.type === 'observer/escalation'
        && event.data?.code === 'starving_node'
        && event.data?.nodeId === row.nodeId
        && (Number(event.at) || 0) >= queuedAt);
      if (already) continue;
      await commitMutations(projectId, [{
        op: 'event.record',
        type: 'observer/escalation',
        data: { nodeId: row.nodeId, code: 'starving_node', waitingMs: row.waitingMs, className: row.className, queuedAt: row.queuedAt, at: now },
      }], { actor: { kind: 'system', id: 'observer' }, causeId: `observer:starving:${row.nodeId}:${now}` });
      starving.push(row.nodeId);
    }
    if (snapshot.pauseReason) {
      const already = events.some((event) => event?.type === 'observer/escalation'
        && event.data?.code === 'driver_paused'
        && event.data?.pauseReason === snapshot.pauseReason
        && (Number(event.at) || 0) >= now - OBSERVER_STALL_MS);
      if (!already) {
        await commitMutations(projectId, [{
          op: 'event.record',
          type: 'observer/escalation',
          data: { code: 'driver_paused', pauseReason: snapshot.pauseReason, at: now },
        }], { actor: { kind: 'system', id: 'observer' }, causeId: `observer:paused:${projectId}:${now}` });
        paused.push(snapshot.pauseReason);
      }
    }
    return publicView({ ok: true, projectId, escalated, starving, paused, stalled: snapshot.stalled, starvingNodes: snapshot.starving, pauseReason: snapshot.pauseReason });
  }

  /** 5.3.14 bounded observe surface; no handles, no secrets, no writes. */
  function observe(projectId) {
    const snapshot = observerSnapshot(projectId);
    const project = requireProject(projectId);
    const intents = (Array.isArray(project.intents) ? project.intents : [])
      .filter((intent) => intent.status === 'pending' && !(Number.isFinite(intent.expiresAt) && intent.expiresAt <= snapshot.now))
      .slice(-20)
      .map((intent) => ({ id: intent.id, kind: intent.kind, actor: intent.actor ? { kind: intent.actor.kind, id: intent.actor.id } : null, claim: intent.claim ?? null, expiresAt: intent.expiresAt ?? null }));
    return publicView({ ...snapshot, pendingIntents: intents });
  }

  /**
   * Arbitration is a limited write: only a dispute resolution, never a runtime
   * action. Human-authority disputes cannot be overridden by a model arbiter.
   */
  async function arbitrate(projectId, input = {}, exec = null) {
    const actor = actorFromDisputeExecution(exec);
    if (!actor) return rejection('actor_required', 'arbitrate requires an authenticated actor; an absent exec is not the operator');
    const actorVerdict = disputeActorVerdict(actor);
    if (actorVerdict.ok !== true) return rejection(actorVerdict.code, actorVerdict.message);
    const project = requireProject(projectId);
    const record = (Array.isArray(project.disputes) ? project.disputes : []).find((row) => row.id === input.disputeId);
    if (!record) return rejection('dispute_not_found', `unknown dispute: ${input.disputeId ?? ''}`);
    const authority = disputeAuthorityVerdict(actor, record);
    if (authority.ok !== true) return rejection(authority.code, authority.message, { authority: record.authority ?? null });
    let resolution = input.resolution;
    let reason = input.reason;
    if (resolution && typeof resolution === 'object' && !Array.isArray(resolution)) {
      if (reason === undefined && typeof resolution.reason === 'string') reason = resolution.reason;
      resolution = resolution.resolution ?? resolution.decision ?? resolution.action;
    }
    if (typeof resolution !== 'string' || !DISPUTE_RESOLUTIONS.includes(resolution)) {
      return rejection('invalid_dispute_resolution', `dispute.resolution must be one of ${DISPUTE_RESOLUTIONS.join(', ')}`);
    }
    return resolveDispute(projectId, input.disputeId, {
      resolution,
      reason,
    }, exec);
  }

  async function getReplay(projectId, options = {}) {
    const nodeLimit = Number.isFinite(options.nodeLimit) ? Math.max(1, Math.min(5000, Math.trunc(options.nodeLimit))) : 2000;
    const eventLimit = Number.isFinite(options.limit) ? Math.max(1, Math.min(5000, Math.trunc(options.limit))) : 2000;
    const afterSeq = Number.isFinite(options.afterSeq) ? Math.max(0, Math.trunc(options.afterSeq)) : 0;
    const nodeCursor = typeof options.nodeCursor === 'string' && options.nodeCursor ? options.nodeCursor : null;
    const state = await getState(projectId, undefined, { limit: nodeLimit, cursor: nodeCursor });
    // S5: replay events use the same bounded page as /events. Reading all
    // events just to slice the first N made 10k+ event projects O(all) and
    // ignored the cursor even though the response already advertised one.
    const eventPage = store.pageEvents(projectId, { after: afterSeq, limit: eventLimit });
    const events = eventPage.events;
    const nextSeq = eventPage.nextSeq ?? (events.length > 0 ? events[events.length - 1].seq : afterSeq);
    // Replay spans the first node's creation through the last node activity,
    // not project creation or the current wall clock. Accumulate extrema in a
    // loop: spreading 10k+ timestamps into Math.min/Math.max can overflow the
    // argument limit (S5).
    let startAt = Infinity;
    let endAt = -Infinity;
    for (const node of store.listNodes(projectId)) {
      const stamps = node.timestamps && typeof node.timestamps === 'object' ? node.timestamps : {};
      for (const value of Object.values(stamps)) {
        const stamp = Number(value);
        if (!Number.isFinite(stamp) || stamp <= 0) continue;
        if (stamp < startAt) startAt = stamp;
        if (stamp > endAt) endAt = stamp;
      }
    }
    for (const event of events) {
      if (!event?.nodeId && !String(event?.type ?? '').startsWith('node/')) continue;
      const stamp = Number(event.at);
      if (!Number.isFinite(stamp) || stamp <= 0) continue;
      if (stamp < startAt) startAt = stamp;
      if (stamp > endAt) endAt = stamp;
    }
    if (!Number.isFinite(startAt)) startAt = Number(state.project.createdAt) || Date.now();
    if (!Number.isFinite(endAt)) endAt = startAt + 1000;
    if (!(endAt > startAt)) endAt = startAt + 1000;
    return publicView({
      projectId,
      project: {
        id: state.project.id,
        name: state.project.name,
        createdAt: state.project.createdAt,
      },
      startAt,
      endAt,
      nodes: state.nodes,
      edges: state.edges,
      events,
      revision: state.revision,
      nextSeq,
      nextNodeCursor: state.nextCursor ?? null,
      eventHasMore: eventPage.hasMore,
      _truncated: {
        nodes: state._truncated?.nodes ?? null,
        events: eventPage.total > events.length
          ? { shown: events.length, total: eventPage.total, max: eventLimit }
          : null,
      },
    });
  }

  /** C14: read the staged switches and the S14 parity gate as one object. */
  function migrationStatus(projectId) {
    const project = requireProject(projectId);
    const migration = project.config?.migration ?? {};
    return {
      ok: true,
      projectId,
      phase: migration.phase ?? 2,
      switches: {
        dispatch: project.config?.dispatch?.strategy ?? 'deterministic',
        experts: project.config?.expertsMode ?? 'hierarchy',
        contest: project.config?.contest?.mode ?? 'off',
      },
      parity: migration.parity ?? null,
      zeroDowntime: true,
      staged: [
        { phase: 2, switch: 'expertsMode', values: ['hierarchy', 'resident'] },
        { phase: 3, switch: 'contest.mode', values: ['off', 'shadow', 'consensus'] },
      ],
    };
  }

  /** C14: move one phase at a time; phase > 1 requires a passing S14 parity run. */
  async function advanceMigration(projectId, input = {}, exec = null, actorOverride = null) {
    const project = requireProject(projectId);
    const actor = actorOverride ?? (exec ? actorFromToolExecution(exec) : { kind: 'human', id: 'operator' });
    if (actor.kind === 'expert') return rejection('forbidden_expert_action', 'experts may not advance the migration');
    const target = Number(input.phase);
    if (![2, 3].includes(target)) return rejection('bad_request', 'phase must be 2 or 3 (the legacy phase 1 runtime no longer exists)');
    const current = project.config?.migration?.phase ?? 2;
    if (target !== current && target !== current + 1) return rejection('invalid_migration_step', `migration must advance one phase at a time (current ${current})`);
    const parity = input.parity ?? project.config?.migration?.parity ?? null;
    if (target > 1 && parity?.ok !== true) return rejection('parity_required', 'S14 parity must pass before phase 2 or 3');
    // normalizeConfig coerces the removed `legacy-cycle` mode forward, so the
    // switch this response reports has to be the coerced value — not the raw
    // phase-1 config. Otherwise phase 2 stores `hierarchy` but answers
    // `experts: "legacy-cycle"`.
    const coerceExperts = (mode) => (mode === 'legacy-cycle' ? 'hierarchy' : mode);
    const currentExpertMode = coerceExperts(project.config?.expertsMode ?? 'hierarchy');
    const requestedExperts = input.expertsMode ?? null;
    if (requestedExperts !== null && !['hierarchy', 'resident'].includes(requestedExperts)) {
      return rejection('bad_request', 'expertsMode must be hierarchy or resident');
    }
    const expertsMode = coerceExperts(requestedExperts ?? currentExpertMode);
    const requestedContest = input.contestMode ?? null;
    if (requestedContest !== null && !['off', 'shadow', 'consensus'].includes(requestedContest)) {
      return rejection('bad_request', 'contestMode must be off, shadow or consensus');
    }
    const contestMode = target >= 3 ? (requestedContest && requestedContest !== 'off' ? requestedContest : (project.config?.contest?.mode === 'off' ? 'shadow' : project.config.contest.mode)) : 'off';
    const requestedDispatch = input.dispatchStrategy ?? null;
    if (requestedDispatch !== null && requestedDispatch !== 'deterministic') {
      return rejection('bad_request', 'dispatchStrategy must be deterministic');
    }
    const dispatchStrategy = requestedDispatch ?? project.config?.dispatch?.strategy ?? 'deterministic';
    const next = {
      ...project.config,
      migration: { ...(project.config.migration ?? {}), phase: target, parity, switchedAt: Date.now(), switchedBy: { kind: actor.kind, id: actor.id } },
      expertsMode,
      contest: { ...(project.config.contest ?? {}), mode: contestMode },
      dispatch: { ...(project.config.dispatch ?? {}), strategy: dispatchStrategy },
    };
    if (target >= 3 && contestMode === 'off') return rejection('invalid_migration_step', 'phase 3 must select contest shadow or consensus');
    const normalized = normalizeConfig(next, project.config, { allowMigration: true });
    const commit = await commitMutations(projectId, [{ op: 'project.migration', config: normalized }], { eventType: 'project/migration_advanced', eventData: { from: current, to: target, switches: { expertsMode, contestMode } }, actor, causeId: `migration:${projectId}:${target}` });
    if (commit?.ok !== true) return rejection(commit?.code ?? 'internal_error', commit?.message ?? 'migration commit failed');
    return { ok: true, projectId, phase: target, switches: { dispatch: next.dispatch.strategy, experts: expertsMode, contest: contestMode } };
  }

  const residentSessions = new Map();
  const RESIDENT_SESSION_TTL_MS = 15 * 60_000;
  const MAX_RESIDENT_SESSIONS = 8;

  function pruneResidentSessions(now = Date.now()) {
    for (const [sessionId, row] of residentSessions) {
      if (Number(row.expiresAt) > now) continue;
      try { row.session.dispose(); } catch (fault) { reportFault('lab/events-and-observers.pruneResidentSessions:437', fault); /* already disposed */ }
      residentSessions.delete(sessionId);
    }
  }

  function resolveResidentActor(exec) {
    if (!exec || typeof exec !== 'object') return null;
    const actor = actorFromDisputeExecution(exec);
    if (!actor) return null;
    return {
      kind: actor.kind,
      id: actor.id,
      actorKey: actorKeyOf(actor) ?? null,
      preset: actor.preset ?? null,
      sessionId: typeof exec?.agent?.session?.id === 'string' ? exec.agent.session.id : null,
    };
  }

  function ownsResidentSession(row, caller) {
    if (!row.owner) return true;
    if (!caller) return false;
    if (caller.kind === 'human' || caller.kind === 'system') return true;
    const ownerKey = actorKeyOf(row.owner);
    const callerKey = actorKeyOf(caller);
    if (ownerKey && callerKey) return sameActor(row.owner, caller);
    if (row.owner.sessionId && caller.sessionId) return row.owner.sessionId === caller.sessionId;
    return row.owner.kind === caller.kind && row.owner.id === caller.id;
  }

  function buildResidentHandlers(projectId, execRef) {
    if (!resolvedReadTools || typeof resolvedReadTools !== 'object') return null;
    const dagGetFn = typeof resolvedReadTools.dag_get === 'function' ? resolvedReadTools.dag_get
      : (typeof resolvedReadTools.dagGet === 'function' ? resolvedReadTools.dagGet : null);
    const dagQueryFn = typeof resolvedReadTools.dag_query === 'function' ? resolvedReadTools.dag_query
      : (typeof resolvedReadTools.dagQuery === 'function' ? resolvedReadTools.dagQuery : null);
    const dagMapFn = typeof resolvedReadTools.dag_map === 'function' ? resolvedReadTools.dag_map
      : (typeof resolvedReadTools.dagMap === 'function' ? resolvedReadTools.dagMap : null);
    const ledgerReadFn = typeof resolvedReadTools.ledger_read === 'function' ? resolvedReadTools.ledger_read
      : (typeof resolvedReadTools.ledgerRead === 'function' ? resolvedReadTools.ledgerRead : null);
    const handlers = {};
    if (dagGetFn) {
      handlers.dag_get = (args = {}) => {
        const normalized = args && typeof args === 'object' && typeof args.nodeId === 'string' && !Array.isArray(args.nodeIds)
          ? { ...args, nodeIds: [args.nodeId] }
          : (args ?? {});
        return dagGetFn(projectId, normalized, execRef.current);
      };
    }
    if (dagQueryFn) {
      handlers.dag_query = (args = {}) => {
        const normalized = args && typeof args === 'object' && typeof args.status === 'string' && !args.filter
          ? { ...args, filter: { status: args.status } }
          : (args ?? {});
        return dagQueryFn(projectId, normalized, execRef.current);
      };
    }
    if (dagMapFn) {
      handlers.dag_map = (args = {}) => dagMapFn(projectId, args ?? {}, execRef.current);
    }
    if (ledgerReadFn) {
      handlers.ledger_read = (args = {}) => ledgerReadFn(projectId, args?.limits ?? args, execRef.current);
    }
    return Object.keys(handlers).length > 0 ? handlers : null;
  }

  /** B16: open a resident Host session; its budget is enforced by the module. */
  function openResidentSession(projectId, input = {}, exec = null) {
    requireProject(projectId);
    pruneResidentSessions();
    if (residentSessions.size >= MAX_RESIDENT_SESSIONS) return rejection('resident_capacity', `resident session cap ${MAX_RESIDENT_SESSIONS} reached`);
    const owner = resolveResidentActor(exec);
    const expertId = typeof input?.expertId === 'string' && input.expertId ? input.expertId : (exec?.agent?.session?.header?.meta?.agentPreset ?? 'lab-advisor');
    const sessionId = `resident-${projectId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const execRef = { current: exec };
    const session = createResidentSession({
      expertId,
      sessionId,
      maxQueries: input?.maxQueries ?? RESIDENT_LIMITS.maxQueries,
      maxTokens: input?.maxTokens ?? RESIDENT_LIMITS.maxTokens,
      wallClockMs: input?.wallClockMs ?? RESIDENT_LIMITS.wallClockMs,
      handlers: buildResidentHandlers(projectId, execRef),
    });
    const ttlMs = Math.max(1, Math.min(RESIDENT_SESSION_TTL_MS, Number(input?.ttlMs) || RESIDENT_SESSION_TTL_MS));
    const expiresAt = Date.now() + ttlMs;
    residentSessions.set(sessionId, { session, projectId, expertId, expiresAt, owner, execRef });
    return { ok: true, projectId, sessionId, expertId, expiresAt, ttlMs, snapshot: session.snapshot(), tools: session.tools.map((tool) => tool.name) };
  }

  /** B16: every tool call, including submit, goes through the same resident session. */
  async function callResidentTool(projectId, input = {}, exec = null) {
    const row = residentSessions.get(input?.sessionId);
    if (!row || row.projectId !== projectId) {
      pruneResidentSessions();
      return rejection('session_not_found', 'resident session not found');
    }
    if (Number(row.expiresAt) <= Date.now()) {
      try { row.session.dispose(); } catch (fault) { reportFault('lab/events-and-observers.callResidentTool:470', fault); /* already disposed */ }
      residentSessions.delete(input.sessionId);
      return rejection('session_expired', 'resident session TTL elapsed');
    }
    if (row.owner) {
      const caller = resolveResidentActor(exec);
      if (!caller) return rejection('actor_required', 'callResidentTool requires an authenticated actor');
      if (!ownsResidentSession(row, caller)) {
        return rejection('forbidden_session_owner', 'resident session belongs to another actor');
      }
    }
    pruneResidentSessions();
    row.execRef.current = exec;
    const outcome = await row.session.invoke(input?.tool, input?.args ?? {});
    return { ok: outcome.ok === true, projectId, sessionId: input.sessionId, outcome, snapshot: row.session.snapshot() };
  }

  function closeResidentSession(projectId, sessionId, exec = null) {
    const row = residentSessions.get(sessionId);
    if (!row || row.projectId !== projectId) return { ok: false, code: 'session_not_found' };
    if (row.owner && exec !== null && exec !== undefined) {
      const caller = resolveResidentActor(exec);
      if (!caller || !ownsResidentSession(row, caller)) {
        return rejection('forbidden_session_owner', 'resident session belongs to another actor');
      }
    }
    const snapshot = row.session.dispose();
    residentSessions.delete(sessionId);
    return { ok: true, projectId, sessionId, snapshot };
  }

  function forgetProject(projectId) {
    queueOverloadSince.delete(projectId);
    ownLedgerReader?.invalidate?.(projectId);
    for (const [sessionId, row] of residentSessions) {
      if (row.projectId !== projectId) continue;
      try { row.session.dispose(); } catch (fault) { reportFault('lab/events-and-observers.forgetProject', fault); }
      residentSessions.delete(sessionId);
    }
  }

  return {
  getEvents, observerSnapshot, waitForEvents, escalateStalled, observe, arbitrate,
  getReplay, migrationStatus, advanceMigration, openResidentSession, callResidentTool,
  closeResidentSession, forgetProject,
  };
}
