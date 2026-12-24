// #region hooks
/** Load the project list and a non-blocking Host health probe for the landing page. */
function useProjectsData(t) {
  const [state, setState] = React.useState({ phase: 'loading', projects: [], health: null, error: null });
  const [attempt, setAttempt] = React.useState(0);
  React.useEffect(() => {
    const controller = new AbortController();
    let alive = true;
    setState((previous) => ({
      ...previous,
      phase: previous.projects.length > 0 ? 'ready' : 'loading',
      refreshing: true,
      error: null,
    }));
    (async () => {
      try {
        const payload = await api.listProjects(controller.signal, t);
        let health = null;
        try {
          health = await api.health(controller.signal, t);
        } catch (error) {
          reportClientFault('projects.health', error);
          if (isAbortError(error)) throw error;
        }
        if (!alive) return;
        setState({
          phase: 'ready',
          projects: normalizeProjects(payload),
          health: health !== null && typeof health === 'object' ? health : null,
          error: null,
        });
      } catch (error) {
        if (!alive || isAbortError(error)) return;
        setState((previous) => ({
          phase: 'error',
          projects: previous.projects,
          health: previous.health,
          error: describeError(error, t),
        }));
      }
    })();
    return () => {
      alive = false;
      controller.abort();
    };
  }, [attempt, t]);

  // One visible-list refresh, not one request per waiting row. A manual retry
  // or local deletion invalidates the captured list and cancels this request.
  React.useEffect(() => {
    if (state.refreshing || !state.projects.some(project => isDeviceWait(project.deviceWait))) return undefined;
    const doc = typeof document === 'undefined' ? null : document;
    const controller = new AbortController();
    const nextAt = Date.now() + 60000;
    let timer = null;
    let inFlight = false;
    const refreshWaits = async () => {
      if (controller.signal.aborted || doc?.hidden || inFlight) return;
      inFlight = true;
      let patch;
      try {
        const payload = await api.listProjects(controller.signal, t);
        patch = { phase: 'ready', projects: normalizeProjects(payload), error: null };
      } catch (error) {
        if (controller.signal.aborted) return;
        patch = { phase: 'error', error: describeError(error, t) };
      }
      if (!controller.signal.aborted) {
        setState(previous => previous === state ? { ...previous, ...patch } : previous);
      }
    };
    const schedule = () => {
      clearTimeout(timer);
      if (!doc?.hidden && !inFlight) timer = setTimeout(refreshWaits, Math.max(0, nextAt - Date.now()));
    };
    schedule();
    doc?.addEventListener('visibilitychange', schedule);
    return () => {
      clearTimeout(timer);
      controller.abort();
      doc?.removeEventListener('visibilitychange', schedule);
    };
  }, [state, attempt, t]);
  const retry = React.useCallback(() => {
    setAttempt((value) => value + 1);
  }, []);
  /** Drop one project from the local list after a successful delete. */
  const removeProject = React.useCallback((projectId) => {
    setState((previous) => ({
      ...previous,
      projects: previous.projects.filter((project) => projectIdOf(project) !== projectId),
    }));
  }, []);
  return { state, retry, removeProject };
}

// Cross-project owner changes do not increment the waiting project's revision.
function withDeviceWait(snapshot, delta) {
  if (!snapshot?.project || !delta || !Object.hasOwn(delta, 'deviceWait')) return snapshot;
  const old = snapshot.project.deviceWait ?? null, next = delta.deviceWait ?? null;
  if (old === next || JSON.stringify(old) === JSON.stringify(next)) return snapshot;
  return { ...snapshot, project: { ...snapshot.project, deviceWait: next } };
}
// Optional live auto status (e.g. autonomous lastAction / recoveries / goalReached) on incremental deltas.
function withAutoState(snapshot, delta) {
  if (!snapshot || !delta || !Object.hasOwn(delta, 'auto')) return snapshot;
  const old = snapshot.auto ?? null;
  const next = delta.auto !== null && typeof delta.auto === 'object' ? delta.auto : null;
  if (old === next || JSON.stringify(old) === JSON.stringify(next)) return snapshot;
  return { ...snapshot, auto: next };
}

/**
 * Poll one project: `/state` every 1.5s with revision short-circuit, `/events`
 * every 2s with an `after` cursor. Polling pauses while the document is
 * hidden and resumes with an immediate refetch; failures back off
 * 1.5s → 3s → 5s and surface through the inline banner.
 */
function useProjectWorkspace(projectId, t, options = undefined) {
  const pausedRef = options !== null && typeof options === 'object' ? options.pausedRef : undefined;
  const [snapshot, setSnapshot] = React.useState({
    phase: 'loading',
    project: null,
    nodes: [],
    edges: [],
    resources: null,
    worktreeRoot: '',
    revision: null,
    auto: null,
    cluster: null,
    pendingProposals: 0,
    nextCursor: null,
    truncated: null,
    loadingMore: false,
    error: null,
  });
  const [events, setEvents] = React.useState([]);
  const [offline, setOffline] = React.useState(null);
  const revisionRef = React.useRef(null);
  // null means the first request should start at the newest page.
  const eventsNextRef = React.useRef(null);
  /** Highest event seq already shown; `next` is the global maximum only. */
  const lastEventSeqRef = React.useRef(0);
  const stateBackoffRef = React.useRef(0);
  const eventsBackoffRef = React.useRef(0);
  const snapshotRef = React.useRef(null);
  React.useEffect(() => { snapshotRef.current = snapshot; }, [snapshot]);
  const refreshRef = React.useRef(null);
  const retryRef = React.useRef(null);

  React.useEffect(() => {
    let alive = true;
    revisionRef.current = null;
    eventsNextRef.current = null;
    lastEventSeqRef.current = 0;
    stateBackoffRef.current = 0;
    eventsBackoffRef.current = 0;
    setSnapshot({
      phase: 'loading',
      project: null,
      nodes: [],
      edges: [],
      resources: null,
      worktreeRoot: '',
      revision: null,
      auto: null,
      cluster: null,
      pendingProposals: 0,
      nextCursor: null,
      truncated: null,
      loadingMore: false,
      error: null,
    });
    setEvents([]);
    setOffline(null);

    const doc = typeof document !== 'undefined' ? document : null;
    const timers = { state: null, events: null };
    const flights = { state: null, events: null };
    /** Per-channel failure flags: the banner clears only when both recover. */
    const failing = { state: false, events: false };
    const visible = () => doc === null || doc.visibilityState === 'visible';
    const clearTimer = (name) => {
      const timer = timers[name];
      if (timer !== null) {
        clearTimeout(timer);
        timers[name] = null;
      }
    };
    const schedule = (name, delay, run) => {
      clearTimer(name);
      if (!alive || !visible()) return;
      timers[name] = setTimeout(() => {
        timers[name] = null;
        if (alive && visible()) void run();
      }, delay);
    };
    const abortFlight = (name) => {
      const controller = flights[name];
      if (controller === null) return;
      flights[name] = null;
      try {
        controller.abort();
      } catch (error) {
        /* the request may already be settled */
      }
    };
    const backoffDelay = (counterRef) => BACKOFF_MS[Math.min(counterRef.current, BACKOFF_MS.length - 1)];
    const recordFailure = (name, counterRef, error, nextRun) => {
      failing[name] = true;
      const delay = backoffDelay(counterRef);
      counterRef.current = Math.min(counterRef.current + 1, BACKOFF_MS.length - 1);
      const message = describeError(error, t);
      setOffline({ message, delay, stateFailed: failing.state });
      setSnapshot((previous) => (previous.phase === 'ready' ? previous : { ...previous, phase: 'error', error: message }));
      schedule(name, delay, nextRun);
    };
    const clearFailure = (name) => {
      failing[name] = false;
      if (!failing.state && !failing.events) setOffline(null);
      else if (name === 'state') setOffline(prev => prev?.stateFailed ? { ...prev, stateFailed: false } : prev);
    };

    const pollState = async () => {
      if (!alive || !visible()) return;
      if (pausedRef?.current) {
        schedule('state', PAUSED_POLL_MS, pollState);
        return;
      }
      abortFlight('state');
      const controller = new AbortController();
      flights.state = controller;
      try {
        // Cheap path first (S9): ask for the delta since our revision. The
        // full state is only fetched when the journal cannot answer.
        let delta = null;
        if (revisionRef.current !== null && revisionRef.current > 0) {
          delta = await api.fetchChanges(projectId, revisionRef.current, controller.signal, t);
          if (!alive || controller.signal.aborted || flights.state !== controller) return;
          if (delta !== null && typeof delta === 'object' && delta.unchanged === true) {
            revisionRef.current = finiteNumber(delta.revision) ?? revisionRef.current;
            setSnapshot(previous => withAutoState(withDeviceWait(previous, delta), delta));
            stateBackoffRef.current = 0;
            clearFailure('state');
            schedule('state', POLL_STATE_MS, pollState);
            return;
          }
          const merged = applyChangeDelta(snapshotRef.current, delta);
          if (merged !== null) {
            const revision = finiteNumber(delta.revision);
            if (revision !== null) revisionRef.current = revision;
            setSnapshot({ ...withAutoState(withDeviceWait(merged, delta), delta), revision: revision ?? merged.revision, error: null });
            stateBackoffRef.current = 0;
            clearFailure('state');
            schedule('state', POLL_STATE_MS, pollState);
            return;
          }
        }
        const data = await api.fetchStateAll(projectId, revisionRef.current, controller.signal, t);
        if (!alive || controller.signal.aborted || flights.state !== controller) return;
        if (data !== null && typeof data === 'object' && data?.unchanged === true) {
          const revision = finiteNumber(data?.revision);
          if (revision !== null) revisionRef.current = revision;
        } else {
          const normalized = normalizeState(data);
          revisionRef.current = normalized.revision;
          setSnapshot({
            phase: 'ready',
            project: normalized.project,
            nodes: normalized.nodes,
            edges: normalized.edges,
            resources: normalized.resources,
            worktreeRoot: normalized.worktreeRoot,
            revision: normalized.revision,
            auto: normalized.auto,
            pendingProposals: normalized.pendingProposals,
            cluster: normalized.cluster,
            nextCursor: normalized.nextCursor,
            truncated: normalized.truncated,
            loadingMore: false,
            error: null,
          });
        }
        stateBackoffRef.current = 0;
        clearFailure('state');
        schedule('state', POLL_STATE_MS, pollState);
      } catch (error) {
        if (!alive || controller.signal.aborted || isAbortError(error) || flights.state !== controller) return;
        recordFailure('state', stateBackoffRef, error, pollState);
      } finally {
        if (flights.state === controller) flights.state = null;
      }
    };

    const pollEvents = async () => {
      if (!alive || !visible()) return;
      if (pausedRef?.current) {
        schedule('events', PAUSED_POLL_MS, pollEvents);
        return;
      }
      abortFlight('events');
      const controller = new AbortController();
      flights.events = controller;
      try {
        const after = eventsNextRef.current;
        const data = await api.fetchEvents(projectId, after ?? 0, controller.signal, t, MAX_LOG_EVENTS, after === null);
        if (!alive || controller.signal.aborted || flights.events !== controller) return;
        const payload = asObject(data);
        const incoming = asArray(payload?.events).filter((event) => event !== null && typeof event === 'object');
        const fresh = [];
        let highest = lastEventSeqRef.current;
        for (const event of incoming) {
          const seq = finiteNumber(asObject(event).seq);
          if (seq === null) {
            fresh.push(event);
            continue;
          }
          if (seq > lastEventSeqRef.current) fresh.push(event);
          if (seq > highest) highest = seq;
        }
        lastEventSeqRef.current = highest;
        if (fresh.length > 0) {
          setEvents((previous) => {
            const merged = previous.concat(fresh);
            return merged.length > MAX_LOG_EVENTS ? merged.slice(merged.length - MAX_LOG_EVENTS) : merged;
          });
        }
        const page = asObject(payload.page);
        const next = Math.max(highest, finiteNumber(page.nextSeq) ?? 0, after ?? 0);
        eventsNextRef.current = next;
        const catchUp = page.hasMore === true && next > (after ?? 0);
        eventsBackoffRef.current = 0;
        clearFailure('events');
        schedule('events', catchUp ? 0 : POLL_EVENTS_MS, pollEvents);
      } catch (error) {
        if (!alive || controller.signal.aborted || isAbortError(error) || flights.events !== controller) return;
        recordFailure('events', eventsBackoffRef, error, pollEvents);
      } finally {
        if (flights.events === controller) flights.events = null;
      }
    };

    const onVisibilityChange = () => {
      if (!alive) return;
      if (!visible()) {
        clearTimer('state');
        clearTimer('events');
        abortFlight('state');
        abortFlight('events');
        return;
      }
      stateBackoffRef.current = 0;
      eventsBackoffRef.current = 0;
      clearTimer('state');
      clearTimer('events');
      void pollState();
      void pollEvents();
    };

    if (doc !== null && typeof doc.addEventListener === 'function') {
      doc.addEventListener('visibilitychange', onVisibilityChange);
    }
    refreshRef.current = () => {
      if (!alive) return;
      stateBackoffRef.current = 0;
      eventsBackoffRef.current = 0;
      failing.state = false;
      failing.events = false;
      clearTimer('state');
      clearTimer('events');
      void pollState();
      void pollEvents();
    };
    retryRef.current = () => {
      stateBackoffRef.current = 0;
      eventsBackoffRef.current = 0;
      setOffline(null);
      const run = refreshRef.current;
      if (run) run();
    };
    void pollState();
    void pollEvents();

    return () => {
      alive = false;
      clearTimer('state');
      clearTimer('events');
      abortFlight('state');
      abortFlight('events');
      if (doc !== null && typeof doc.removeEventListener === 'function') {
        doc.removeEventListener('visibilitychange', onVisibilityChange);
      }
      refreshRef.current = null;
      retryRef.current = null;
    };
  }, [projectId, t]);

  const refresh = React.useCallback(() => {
    const run = refreshRef.current;
    if (run) run();
  }, []);
  const retry = React.useCallback(() => {
    const run = retryRef.current;
    if (run) run();
  }, []);
  /** Force a full state refetch (bypasses the revision short-circuit). */
  const reload = React.useCallback(() => {
    revisionRef.current = null;
    const run = refreshRef.current;
    if (run) run();
  }, []);
  /**
   * Append one more `/state` page when the initial 5 MB budget stopped the
   * bounded fetch. The Host keeps `nextCursor` instead of silently loading
   * the whole DAG; the workspace banner exposes this explicitly.
   */
  const loadMoreProjectRef = React.useRef(projectId);
  loadMoreProjectRef.current = projectId;
  const loadMore = React.useCallback(async () => {
    const current = snapshotRef.current;
    if (current === null || typeof current !== 'object' || !current.nextCursor || current.loadingMore) return;
    const cursor = current.nextCursor;
    const targetProjectId = projectId;
    setSnapshot((previous) => ({ ...previous, loadingMore: true }));
    try {
      const page = await api.fetchState(targetProjectId, null, undefined, t, cursor, 1000);
      if (loadMoreProjectRef.current !== targetProjectId) return;
      if (page === null || typeof page !== 'object' || page.unchanged === true) {
        setSnapshot((previous) => ({ ...previous, loadingMore: false }));
        return;
      }
      setSnapshot((previous) => {
        if (previous.nextCursor !== cursor) return { ...previous, loadingMore: false };
        const nodeMap = new Map();
        const extraNodes = [];
        for (const node of [...(Array.isArray(previous.nodes) ? previous.nodes : []), ...(Array.isArray(page.nodes) ? page.nodes : [])]) {
          const id = nodeIdOf(node);
          if (id) nodeMap.set(id, node);
          else if (node !== null && typeof node === 'object') extraNodes.push(node);
        }
        const edgeMap = new Map();
        for (const edge of [...(Array.isArray(previous.edges) ? previous.edges : []), ...(Array.isArray(page.edges) ? page.edges : [])]) {
          if (edge === null || typeof edge !== 'object') continue;
          const from = firstString(edge.from, edge.parentId, edge.parent);
          const to = firstString(edge.to, edge.childId, edge.child);
          if (from && to) edgeMap.set(`${from}->${to}`, edge);
        }
        const merged = normalizeState({
          ...page,
          nodes: [...nodeMap.values(), ...extraNodes],
          edges: [...edgeMap.values()],
        });
        const total = Number(page?._truncated?.nodes?.total) || merged.nodes.length;
        const truncated = page?._truncated && typeof page._truncated === 'object'
          ? { ...page._truncated, nodes: { shown: merged.nodes.length, total } }
          : null;
        return {
          ...previous,
          nodes: merged.nodes,
          edges: merged.edges,
          nextCursor: merged.nextCursor,
          truncated,
          loadingMore: false,
        };
      });
    } catch (error) {
      if (loadMoreProjectRef.current !== targetProjectId || isAbortError(error)) return;
      setSnapshot((previous) => ({ ...previous, loadingMore: false, error: describeError(error, t) }));
    }
  }, [projectId, t]);
  /** Apply an auto-mode command result (status object, or `{auto}`/`{revision}`). */
  const applyAutoResult = React.useCallback((data) => {
    const payload = asObject(data);
    const nested = payload?.auto !== null && typeof payload?.auto === 'object' ? payload?.auto : null;
    const candidate = nested !== null
      ? nested
      : (typeof payload?.status === 'string' ? payload : null);
    const revision = finiteNumber(payload?.revision);
    if (revision !== null) revisionRef.current = revision;
    setSnapshot((previous) => ({
      ...previous,
      auto: candidate !== null ? candidate : previous.auto,
      revision: revision !== null ? revision : previous.revision,
    }));
    const run = refreshRef.current;
    if (run) run();
  }, []);
  /** Apply a command result locally, then reconcile with the Host. */
  const applyCommandResult = React.useCallback((data, options = {}) => {
    const payload = asObject(data);
    const revision = finiteNumber(payload?.revision);
    const nextResources = payload?.resources !== null && typeof payload?.resources === 'object' ? payload.resources : null;
    const forceReload = options?.forceReload === true || nextResources === null;
    // Do not advance revisionRef when resources are absent, or refresh() would
    // receive { unchanged: true } and leave pool free/held counts stale.
    if (revision !== null && !forceReload) revisionRef.current = revision;
    const nextNode = payload?.node !== null && typeof payload?.node === 'object' ? payload?.node : null;
    const nextProject = payload?.project !== null && typeof payload?.project === 'object' ? payload?.project : null;
    setSnapshot((previous) => {
      let nodes = previous.nodes;
      if (nextNode !== null) {
        const id = nodeIdOf(nextNode);
        if (id) {
          let found = false;
          nodes = nodes.map((node) => {
            if (nodeIdOf(node) === id) {
              found = true;
              return { ...node, ...nextNode };
            }
            return node;
          });
          if (!found) nodes = nodes.concat([nextNode]);
        }
      }
      return {
        ...previous,
        phase: 'ready',
        nodes,
        project: nextProject !== null ? nextProject : previous.project,
        resources: nextResources !== null ? nextResources : previous.resources,
        revision: revision !== null ? revision : previous.revision,
        error: null,
      };
    });
    if (forceReload) reload();
    else refresh();
  }, [refresh, reload]);

  return { snapshot, events, offline, refresh, retry, reload, loadMore, applyAutoResult, applyCommandResult };
}

/** Wall-clock ticker (1s) for running-node countdowns; only active while needed. */
function useNow(active, intervalMs = 1000) {
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    if (!active) return undefined;
    let alive = true;
    let timer = null;
    const tick = () => {
      if (!alive) return;
      setNow(Date.now());
      timer = setTimeout(tick, intervalMs);
    };
    setNow(Date.now());
    timer = setTimeout(tick, intervalMs);
    return () => {
      alive = false;
      if (timer !== null) clearTimeout(timer);
    };
  }, [active, intervalMs]);
  return now;
}

/**
 * Poll `/runs` every 2s while the runs panel is mounted (the panel component
 * exists only while open). Full-list refresh, visibility pause, 1.5/3/5s
 * backoff, AbortController cleanup.
 */
function useRuns(projectId, t) {
  const [state, setState] = React.useState({ phase: 'loading', runs: [], cycles: [], error: null, delay: 0 });
  const backoffRef = React.useRef(0);
  const snapshotRef = React.useRef(null);
  const refreshRef = React.useRef(null);
  const retryRef = React.useRef(null);

  React.useEffect(() => {
    let alive = true;
    backoffRef.current = 0;
    setState({ phase: 'loading', runs: [], cycles: [], error: null, delay: 0 });
    const doc = typeof document !== 'undefined' ? document : null;
    let timer = null;
    let flight = null;
    const visible = () => doc === null || doc.visibilityState === 'visible';
    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const abortFlight = () => {
      if (flight === null) return;
      try {
        flight.abort();
      } catch (error) {
        /* already settled */
      }
      flight = null;
    };
    const schedule = (delay) => {
      clearTimer();
      if (!alive || !visible()) return;
      timer = setTimeout(() => {
        timer = null;
        if (alive && visible()) void poll();
      }, delay);
    };
    const poll = async () => {
      if (!alive || !visible()) return;
      abortFlight();
      const controller = new AbortController();
      flight = controller;
      try {
        const data = await api.fetchRuns(projectId, controller.signal, t);
        if (!alive || controller.signal.aborted || flight !== controller) return;
        const normalized = normalizeRuns(data);
        setState({ phase: 'ready', runs: normalized.runs, cycles: normalized.cycles, error: null, delay: 0 });
        backoffRef.current = 0;
        schedule(RUNS_POLL_MS);
      } catch (error) {
        if (!alive || controller.signal.aborted || isAbortError(error) || flight !== controller) return;
        const delay = BACKOFF_MS[Math.min(backoffRef.current, BACKOFF_MS.length - 1)];
        backoffRef.current = Math.min(backoffRef.current + 1, BACKOFF_MS.length - 1);
        setState((previous) => ({
          ...previous,
          phase: previous.runs.length > 0 || previous.cycles.length > 0 ? 'ready' : 'error',
          error: describeError(error, t),
          delay,
        }));
        schedule(delay);
      } finally {
        if (flight === controller) flight = null;
      }
    };
    const onVisibilityChange = () => {
      if (!alive) return;
      if (!visible()) {
        clearTimer();
        abortFlight();
        return;
      }
      backoffRef.current = 0;
      clearTimer();
      void poll();
    };
    if (doc !== null && typeof doc.addEventListener === 'function') doc.addEventListener('visibilitychange', onVisibilityChange);
    refreshRef.current = () => {
      if (!alive) return;
      backoffRef.current = 0;
      clearTimer();
      void poll();
    };
    retryRef.current = () => {
      backoffRef.current = 0;
      setState((previous) => ({ ...previous, error: null, delay: 0 }));
      const run = refreshRef.current;
      if (run) run();
    };
    void poll();
    return () => {
      alive = false;
      clearTimer();
      abortFlight();
      if (doc !== null && typeof doc.removeEventListener === 'function') doc.removeEventListener('visibilitychange', onVisibilityChange);
      refreshRef.current = null;
      retryRef.current = null;
    };
  }, [projectId, t]);

  const refresh = React.useCallback(() => {
    const run = refreshRef.current;
    if (run) run();
  }, []);
  const retry = React.useCallback(() => {
    const run = retryRef.current;
    if (run) run();
  }, []);
  return { state, refresh, retry };
}

/** Fetch one full run record (input snapshot/output/rejected) once per run id. */
function useRunDetail(projectId, runId, t) {
  const [state, setState] = React.useState({ phase: 'idle', run: null, error: null });
  const [attempt, setAttempt] = React.useState(0);
  React.useEffect(() => {
    if (runId === null || runId === '') {
      setState({ phase: 'idle', run: null, error: null });
      return undefined;
    }
    const controller = new AbortController();
    let alive = true;
    setState((previous) => (previous.run === null ? { phase: 'loading', run: null, error: null } : previous));
    (async () => {
      try {
        const data = await api.fetchRun(projectId, runId, controller.signal, t);
        if (!alive) return;
        setState({ phase: 'ready', run: asObject(asObject(data).run), error: null });
      } catch (error) {
        if (!alive || isAbortError(error)) return;
        setState({ phase: 'error', run: null, error: describeError(error, t) });
      }
    })();
    return () => {
      alive = false;
      controller.abort();
    };
  }, [projectId, runId, attempt, t]);
  const retry = React.useCallback(() => {
    setAttempt((value) => value + 1);
  }, []);
  const liveStatus = state.run === null ? '' : runStatusOf(state.run);
  React.useEffect(() => {
    if (liveStatus !== 'running') return undefined;
    const timer = setTimeout(() => setAttempt((value) => value + 1), 2000);
    return () => clearTimeout(timer);
  }, [liveStatus, state.run]);
  return { state, retry };
}

// #endregion
