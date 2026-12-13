// #region page, error boundary, sidebar icon
/** Inline chrome for the crash fallback (the panel stylesheet may not be mounted). */
const CRASH_STYLE = {
  boxSizing: 'border-box',
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
  height: '100%',
  padding: 24,
  background: 'var(--dsw-alias-bg-base)',
  color: 'var(--dsw-alias-label-primary)',
  fontFamily: 'inherit',
  fontSize: 13,
  lineHeight: '20px',
};
const CRASH_TITLE_STYLE = {
  margin: 0,
  color: 'var(--dsw-alias-state-error-primary)',
  fontSize: 14,
  fontWeight: 500,
  lineHeight: '22px',
};
const CRASH_LINE_STYLE = {
  margin: 0,
  color: 'var(--dsw-alias-label-secondary)',
  fontSize: 12,
  lineHeight: '18px',
  overflowWrap: 'anywhere',
};

/**
 * Contain a render crash to this slot entry: the framework blanks a slot entry
 * whose component throws, so the panel renders its own inline fallback instead.
 */
class MetainferLabErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error) {
    reportClientFault('panel.render', error);
  }

  render() {
    if (this.state.error === null) return this.props.children;
    const t = typeof this.props.t === 'function' ? this.props.t : (key) => key;
    const parts = formatClientErrorParts(this.state.error, t);
    return h(
      'section',
      { role: 'alert', style: CRASH_STYLE },
      h('p', { style: CRASH_TITLE_STYLE }, t('crash.title')),
      h('p', { style: CRASH_LINE_STYLE }, t('crash.hint')),
      h(LabErrorAlert, { headline: parts.headline, diagnostic: parts.diagnostic, className: 'rl-hint', t }),
    );
  }
}

// ---------------------------------------------------------------------
// Observability panels (Wave 2). Each panel reads a real Host endpoint;
// every payload is optional so a degraded Host renders an explanation
// instead of crashing the workspace.
// ---------------------------------------------------------------------

function observerJson(value, max = 4000) {
  try {
    const text = JSON.stringify(value, null, 2);
    return text.length > max ? text.slice(0, max) + '\n…' : text;
  } catch (error) {
    reportClientFault('observer.preview', error);
    return String(value);
  }
}

function observerMetricRows(value, prefix = '', depth = 0, out = []) {
  if (depth > 3 || out.length >= 12 || value === null || value === undefined) return out;
  if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean') {
    out.push({ key: prefix || 'value', value });
    return out;
  }
  if (typeof value !== 'object') return out;
  for (const [key, entry] of Object.entries(value)) {
    if (out.length >= 12) break;
    observerMetricRows(entry, prefix ? prefix + '.' + key : key, depth + 1, out);
  }
  return out;
}

function observerNodeClass(node) {
  return firstString(asObject(asObject(node).priority).class) || 'p2';
}

function DispatchQueuePanel({ projectId, active = true, t }) {
  const [snapshot, setSnapshot] = React.useState({ projectId, loading: true, state: null, facts: null, metrics: null, budgets: null, error: '', errorDiag: '', failed: {} });
  // Q5: pruned/deferred nodes stay in the DAG for restoration, but are not
  // part of the executable queue. Default to hiding them, with an explicit
  // toggle so a human can audit what was pruned.
  const [showDeferred, setShowDeferred] = React.useState(false);
  const retryControllerRef = React.useRef(null);
  React.useEffect(() => () => {
    if (retryControllerRef.current !== null) {
      retryControllerRef.current.abort();
      retryControllerRef.current = null;
    }
  }, [projectId]);
  const load = React.useCallback(async (signal) => {
    setSnapshot((previous) => ({ ...previous, loading: (previous.projectId !== projectId) || (previous.state === null && previous.facts === null), error: '' }));
    const results = await Promise.allSettled([
      api.fetchStateAll(projectId, undefined, signal, t),
      api.fetchFacts(projectId, signal, t),
      api.fetchMetrics(projectId, signal, t),
      api.fetchBudgets(projectId, signal, t),
    ]);
    if (signal?.aborted) return;
    const rejected = results.filter((row) => row.status === 'rejected');
    const errorParts = rejected.length > 0 ? formatClientErrorParts(rejected[0].reason, t) : null;
    const error = errorParts ? errorParts.headline : '';
    const errorDiag = errorParts ? errorParts.diagnostic : '';
    setSnapshot((previous) => {
      const same = previous.projectId === projectId;
      const state = results[0].status === 'fulfilled' ? results[0].value : (same ? previous.state : null);
      const facts = results[1].status === 'fulfilled' ? results[1].value : (same ? previous.facts : null);
      const metrics = results[2].status === 'fulfilled' ? results[2].value : (same ? previous.metrics : null);
      const budgets = results[3].status === 'fulfilled' ? results[3].value : (same ? previous.budgets : null);
      return {
        projectId,
        loading: false,
        state,
        facts,
        metrics,
        budgets,
        failed: {
          state: results[0].status === 'rejected' && state === null,
          facts: results[1].status === 'rejected' && facts === null,
          metrics: results[2].status === 'rejected' && metrics === null,
          budgets: results[3].status === 'rejected' && budgets === null,
        },
        error,
        errorDiag,
      };
    });
  }, [projectId, t]);
  React.useEffect(() => {
    if (active === false) return undefined;
    const controller = new AbortController();
    let timer = null;
    let inFlight = false;
    let pending = false;
    const isHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';
    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const tick = async () => {
      clearTimer();
      if (controller.signal.aborted) return;
      if (inFlight) {
        pending = true;
        return;
      }
      inFlight = true;
      try {
        if (!isHidden()) await load(controller.signal);
      } finally {
        inFlight = false;
      }
      if (controller.signal.aborted) return;
      if (pending) {
        pending = false;
        void tick();
        return;
      }
      clearTimer();
      timer = setTimeout(tick, 4000);
    };
    const onVis = () => {
      if (!isHidden() && !controller.signal.aborted) {
        clearTimer();
        if (inFlight) {
          pending = true;
          return;
        }
        void tick();
      }
    };
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVis);
    }
    void tick();
    return () => {
      controller.abort();
      clearTimer();
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVis);
      }
    };
  }, [active, load]);
  const nodes = asArray(asObject(snapshot.state).nodes);
  const running = nodes.filter((node) => node?.status === 'running');
  const queued = nodes.filter((node) => node?.status === 'planned' || node?.status === 'proposed' || node?.status === 'deferred');
  const blocked = queued.filter((node) => node?.resourceWait || node?.claim || node?.deferUntil);
  const deferredNodes = queued.filter((node) => asObject(node?.priority).class === 'deferred');
  const metrics = asObject(snapshot.metrics);
  const queueMetrics = asObject(metrics.queue);
  const facts = asObject(snapshot.facts);
  const summary = asObject(facts.summary);
  const failed = asObject(snapshot.failed);
  const queueRows = asArray(facts.queueRows).map((row) => ({
    nodeId: firstString(asObject(row).nodeId),
    why: asObject(asObject(row).why),
  })).filter((row) => row.nodeId !== '');
  const queueOrder = asArray(facts.queueOrder).map((row) => {
    if (typeof row === 'string') return { nodeId: row, why: {} };
    return { nodeId: firstString(asObject(row).nodeId), why: asObject(asObject(row).why) };
  }).filter((row) => row.nodeId !== '');
  const orderedQueue = queueRows.length > 0 ? queueRows : queueOrder;
  const queueTruncation = asObject(asObject(facts._truncated).queueOrder);
  const nextToStart = asArray(facts.nextToStart);
  // Every queue row must come from the same ordering that produced
  // queueRows. Slicing /state here and looking positions up in queueRows
  // split one queue into two orders; mixed priorities then lost #100 and
  // any row without a queueRows match had no why.
  const queueNodeById = new Map(nodes.map((node) => [node?.id, node]));
  const seenQueueIds = new Set();
  const renderableQueue = (orderedQueue.length > 0
    ? orderedQueue
    : queued.slice(0, 100).map((node) => ({ nodeId: node?.id, why: {} })))
    .filter((row) => {
      const id = firstString(row.nodeId);
      if (id === '' || seenQueueIds.has(id) || !queueNodeById.has(id)) return false;
      seenQueueIds.add(id);
      return true;
    });
  const renderedQueue = renderableQueue.map((row, index) => ({
    node: queueNodeById.get(row.nodeId),
    why: asObject(row.why),
    position: index + 1,
  }));
  const queueShown = renderedQueue.length;
  const queueTotal = Math.max(queued.length, numberOr(queueTruncation.total, 0));
  const queueTruncationText = queueTotal > queueShown ? `showing ${queueShown} of ${queueTotal} queued` : '';
  const head = h('div', { className: 'rl-card-head' },
    h('h3', { className: 'rl-card-title' }, 'Dispatch & queue'),
    h('span', { className: 'rl-card-meta' }, failed.state
      ? 'running — · queued — · blocked —'
      : `${running.length} running · ${queued.length} queued · ${blocked.length} blocked`),
    h(LabButton, { label: 'Retry', variant: 'ghost', disabled: snapshot.loading, onClick: () => { if (retryControllerRef.current !== null) retryControllerRef.current.abort(); const controller = new AbortController(); retryControllerRef.current = controller; void load(controller.signal); } }),
    h('label', { className: 'rl-hint', style: { display: 'inline-flex', gap: '6px', alignItems: 'center', marginLeft: '8px' } },
      h('input', { type: 'checkbox', checked: showDeferred, onChange: (event) => setShowDeferred(event.target.checked), 'data-testid': 'show-deferred' }),
      `show pruned (${deferredNodes.length})`));
  if (snapshot.loading) return h('section', { className: 'rl-card', 'data-testid': 'obs-dispatch-queue' }, head, h('p', { className: 'rl-hint' }, t('common.loading')));
  return h(
    'section',
    { className: 'rl-card', 'data-testid': 'obs-dispatch-queue' },
    head,
    snapshot.error !== '' ? h(LabErrorAlert, { headline: snapshot.error, diagnostic: snapshot.errorDiag, className: 'rl-hint', t }) : null,
    queueTruncationText !== '' && !failed.state
      ? h('p', { className: 'rl-hint', 'data-testid': 'queue-truncation' }, queueTruncationText + ' (cap 100; remaining rows are not shown)')
      : null,
    h('div', { className: 'rl-hint' },
      `revision ${numberOr(asObject(snapshot.state).revision, 0)} · runnable ${numberOr(queueMetrics.runnable, numberOr(summary.runnable, queued.length))} · claimed ${numberOr(queueMetrics.claimed, numberOr(summary.claimed, 0))} · held ${numberOr(queueMetrics.held, numberOr(summary.held, 0))}`),
    h('h4', { className: 'rl-card-title' }, 'Running'),
    failed.state
      ? h('p', { className: 'rl-hint' }, 'Running nodes are unavailable until /state succeeds.')
      : running.length === 0
      ? h('p', { className: 'rl-hint' }, 'No node is running.')
      : running.map((node) => {
          const elapsedMs = Number.isFinite(Number(node?.timestamps?.startedAt)) ? Math.max(0, Date.now() - Number(node.timestamps.startedAt)) : null;
          const gpu = numberOr(asObject(node?.resourcesHeld).gpu, numberOr(asObject(node?.needs).gpu, 0));
          const branch = firstString(asObject(node?.git).branch);
          return h('div', { key: node?.id, className: 'rl-log-row' },
            h('span', { className: 'rl-mono' }, observerNodeClass(node)),
            h('span', { className: 'rl-mono' }, firstString(node?.id)),
            h('span', null,
              firstString(node?.title)
              + (elapsedMs === null ? ' · elapsed —' : ' · elapsed ' + Math.round(elapsedMs / 1000) + 's')
              + ' · GPU ' + String(gpu)
              + (branch ? ' · ' + branch : '')
              + (node?.timestamps?.startedAt ? ' · started ' + formatDateTime(node.timestamps.startedAt, t) : '')));
        }),
    h('h4', { className: 'rl-card-title' }, 'Waiting / blocked'),
    failed.state
      ? h('p', { className: 'rl-hint' }, 'Queue positions are unavailable until /state succeeds.')
      : queued.length === 0
      ? h('p', { className: 'rl-hint' }, 'The executable queue is empty.')
      : renderedQueue.map(({ node, why, position }) => {
          const nextRow = nextToStart.find((row) => (row?.nodeId ?? row?.id) === node?.id);
          const nextWhy = asObject(nextRow?.why);
          const rowWhy = firstString(why.message) || firstString(why.code) ? why : nextWhy;
          const waitText = queueDeviceWait(rowWhy, node?.id, snapshot.state?.project?.deviceWait, t);
          const whyText = waitText || firstString(rowWhy.message) || firstString(rowWhy.code);
          const reason = whyText
            || firstString(asObject(node?.resourceWait).reason)
            || firstString(asObject(node?.claim).status)
            || (node?.deferUntil ? 'deferred until ' + formatDateTime(node.deferUntil, t) : '');
          return h('div', { key: node?.id, className: 'rl-log-row' },
            h('span', { className: 'rl-mono' }, '#' + String(position)),
            h('span', { className: 'rl-mono' }, observerNodeClass(node)),
            h('span', { className: 'rl-mono' }, firstString(node?.id)),
            h('span', waitText ? { className: 'rl-queue-device-wait' } : null,
              firstString(node?.title) + (reason ? ' · ' + reason : '') + (node?.resourceWait && !waitText ? ' · resource wait' : '')));
        }),
    showDeferred && deferredNodes.length > 0
      ? h('div', { 'data-testid': 'deferred-list' },
          h('h4', { className: 'rl-card-title' }, 'Pruned / deferred'),
          deferredNodes.map((node) => h('div', { key: node?.id, className: 'rl-log-row' },
            h('span', { className: 'rl-mono' }, 'deferred'),
            h('span', { className: 'rl-mono' }, firstString(node?.id)),
            h('span', null, firstString(node?.title) + (node?.priority?.reason ? ' · ' + node.priority.reason : '')))))
      : null,
    h('h4', { className: 'rl-card-title' }, 'Dispatch metrics'),
    failed.metrics
      ? h('p', { className: 'rl-hint' }, 'Metrics are unavailable until /metrics succeeds.')
      : h('div', { className: 'rl-hint' }, observerMetricRows(metrics).map((row) => `${row.key}=${String(row.value)}`).join(' · ') || 'No metrics payload.'),
    h('h4', { className: 'rl-card-title' }, 'Per-class budgets'),
    failed.budgets
      ? h('p', { className: 'rl-hint' }, 'Class budgets are unavailable until /budgets succeeds.')
      : asArray(asObject(snapshot.budgets).classes).length === 0
      ? h('p', { className: 'rl-hint' }, 'No class-budget report payload.')
      : asArray(asObject(snapshot.budgets).classes).map((row) => h('div', { key: row?.class, className: 'rl-log-row' },
          h('span', { className: 'rl-mono' }, firstString(row?.class) || 'p2'),
          h('span', { className: 'rl-mono' }, row?.budget === null || row?.budget === undefined ? 'uncapped' : 'cap ' + String(row.budget)),
          h('span', null, `running ${numberOr(row?.running, 0)} · queued ${numberOr(row?.queued, 0)} · done ${numberOr(row?.completed, 0)} · failed ${numberOr(row?.failed, 0)} · preempted ${numberOr(row?.preempted, 0)}`))),
  );
}

function EventTimelinePanel({ projectId, t }) {
  const [events, setEvents] = React.useState([]);
  const [error, setError] = React.useState(null);
  const [loading, setLoading] = React.useState(true);
  const [selected, setSelected] = React.useState(null);
  const [explanation, setExplanation] = React.useState(null);
  const [explainError, setExplainError] = React.useState('');
  const loadEvents = React.useCallback(async (signal) => {
    setLoading(true);
    setError(null);
    try {
      const data = await api.fetchEvents(projectId, 0, signal, t, 150, true);
      if (!signal?.aborted) { setEvents(asArray(asObject(data).events)); setError(null); }
    } catch (reason) {
      if (!signal?.aborted && !isAbortError(reason)) setError(formatClientErrorParts(reason, t));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [projectId, t]);
  const flightRef = React.useRef(null);
  const startLoadEvents = React.useCallback(() => {
    if (flightRef.current !== null) flightRef.current.abort();
    const controller = new AbortController();
    flightRef.current = controller;
    void loadEvents(controller.signal);
  }, [loadEvents]);
  React.useEffect(() => {
    startLoadEvents();
    return () => {
      if (flightRef.current !== null) {
        flightRef.current.abort();
        flightRef.current = null;
      }
    };
  }, [startLoadEvents]);
  React.useEffect(() => {
    if (!selected) { setExplanation(null); setExplainError(''); return undefined; }
    const controller = new AbortController();
    setExplainError('');
    api.fetchExplain(projectId, selected, controller.signal, t)
      .then((data) => { if (!controller.signal.aborted) setExplanation(data); })
      .catch((reason) => { if (!controller.signal.aborted && !isAbortError(reason)) { setExplanation(null); setExplainError(describeError(reason, t)); } });
    return () => controller.abort();
  }, [projectId, selected, t]);
  const sorted = events.slice().sort((left, right) => Number(right?.seq ?? 0) - Number(left?.seq ?? 0)).slice(0, 150);
  const chain = asArray(asObject(explanation).causeChain);
  return h(
    'section',
    { className: 'rl-card', 'data-testid': 'obs-event-timeline' },
    h('div', { className: 'rl-card-head' },
      h('h3', { className: 'rl-card-title' }, 'Event timeline'),
      h('span', { className: 'rl-card-meta' }, loading ? 'loading' : `${events.length} events`),
      h(LabButton, { label: 'Retry', variant: 'ghost', disabled: loading, onClick: startLoadEvents })),
    error !== null ? h(LabErrorAlert, { headline: error.headline, diagnostic: error.diagnostic, className: 'rl-hint', t }) : null,
    loading
      ? h('p', { className: 'rl-hint' }, t('common.loading'))
      : error !== null
      ? null
      : sorted.length === 0
      ? h('p', { className: 'rl-hint' }, 'No events yet.')
      : sorted.map((event, index) => {
          const errTimeout = finiteNumber(asObject(event?.error).timeoutMs);
          const dataErrTimeout = finiteNumber(asObject(event?.data?.error).timeoutMs);
          return h('button', {
            key: `${String(event?.seq ?? event?.id ?? event?.type ?? 'event')}:${index}`,
            type: 'button',
            className: 'rl-log-row-btn',
            onClick: () => setSelected(event?.nodeId ?? null),
          },
            h('span', { className: 'rl-mono' }, '#' + String(event?.seq ?? '—')),
            h('span', { className: 'rl-mono' }, firstString(event?.type) || 'event'),
            h('span', null,
              firstString(event?.nodeId) ? 'node ' + event.nodeId : 'project',
              event?.causeId ? ' · cause ' + event.causeId : '',
              firstString(asObject(event?.error).stage) ? ' · stage ' + firstString(event.error.stage) : '',
              firstString(asObject(event?.data?.error).stage) ? ' · stage ' + firstString(event.data.error.stage) : '',
              firstString(asObject(event?.error).role) ? ' · role ' + firstString(event.error.role) : '',
              firstString(asObject(event?.data?.error).role) ? ' · role ' + firstString(event.data.error.role) : '',
              errTimeout !== null ? ' · timeout ' + String(errTimeout) + 'ms' : '',
              dataErrTimeout !== null ? ' · timeout ' + String(dataErrTimeout) + 'ms' : '',
              event?.at ? ' · ' + formatDateTime(event.at, t) : ''));
        }),
    selected
      ? h('div', null,
          h('h4', { className: 'rl-card-title' }, 'Cause chain · ' + selected),
          explainError !== '' ? h('p', { className: 'rl-hint', role: 'alert' }, explainError) : null,
          chain.length === 0
            ? h('p', { className: 'rl-hint' }, 'The Host returned no cause chain for this node.')
            : chain.map((link, index) => h('div', { key: index, className: 'rl-log-row' },
                h('span', { className: 'rl-mono' }, String(index + 1)),
                h('span', { className: 'rl-mono' }, firstString(asObject(link).ref?.type) || 'ref'),
                h('span', null, observerJson(asObject(link).ref ?? link, 300)))),
          h('details', null,
            h('summary', null, 'Explanation payload'),
            h('pre', { className: 'rl-mono' }, observerJson(explanation, 6000))))
      : h('p', { className: 'rl-hint' }, 'Select an event with a node to load its cause chain.'),
  );
}

function ClaimEvidencePanel({ projectId, t }) {
  const [snapshot, setSnapshot] = React.useState({ projectId, loading: true, state: null, intents: [], hasIntents: false, error: '', errorDiag: '', failed: {} });
  const [selected, setSelected] = React.useState(null);
  const loadEvidence = React.useCallback(async (signal) => {
    setSnapshot((previous) => ({ ...previous, loading: (previous.projectId !== projectId) || previous.state === null, error: '', errorDiag: '' }));
    const results = await Promise.allSettled([
      api.fetchStateAll(projectId, undefined, signal, t),
      api.fetchIntents(projectId, signal, t, 200),
    ]);
    if (signal?.aborted) return;
    const rejected = results.filter((row) => row.status === 'rejected');
    const errorParts = rejected.length > 0 ? formatClientErrorParts(rejected[0].reason, t) : null;
    const error = errorParts ? errorParts.headline : '';
    const errorDiag = errorParts ? errorParts.diagnostic : '';
    setSnapshot((previous) => {
      const same = previous.projectId === projectId;
      const state = results[0].status === 'fulfilled' ? results[0].value : (same ? previous.state : null);
      const intentsOk = results[1].status === 'fulfilled';
      const hasIntents = intentsOk || (same && previous.hasIntents === true);
      const intents = intentsOk ? asArray(asObject(results[1].value).intents) : (same ? previous.intents : []);
      return {
        projectId,
        loading: false,
        state,
        intents,
        hasIntents,
        error,
        errorDiag,
        failed: {
          state: results[0].status === 'rejected' && state === null,
          intents: results[1].status === 'rejected' && !hasIntents,
        },
      };
    });
  }, [projectId, t]);
  const flightRef = React.useRef(null);
  const startLoadEvidence = React.useCallback(() => {
    if (flightRef.current !== null) flightRef.current.abort();
    const controller = new AbortController();
    flightRef.current = controller;
    void loadEvidence(controller.signal);
  }, [loadEvidence]);
  React.useEffect(() => {
    startLoadEvidence();
    return () => {
      if (flightRef.current !== null) {
        flightRef.current.abort();
        flightRef.current = null;
      }
    };
  }, [startLoadEvidence]);
  const nodes = asArray(asObject(snapshot.state).nodes);
  const claimed = nodes.filter((node) => node?.claim || node?.preemption || asObject(node?.priority).class === 'p0');
  const actions = snapshot.intents.filter((intent) => intent?.claim || intent?.actor || intent?.resolvedBy);
  const failed = asObject(snapshot.failed);
  const head = h('div', { className: 'rl-card-head' },
    h('h3', { className: 'rl-card-title' }, 'Claims & evidence'),
    h('span', { className: 'rl-card-meta' }, failed.state && failed.intents
      ? 'claim counts unavailable'
      : failed.state
      ? `node claims unavailable · ${actions.length} intents`
      : failed.intents
      ? `${claimed.length} node claims · intents unavailable`
      : `${claimed.length} node claims · ${actions.length} intents`),
    h(LabButton, { label: 'Retry', variant: 'ghost', disabled: snapshot.loading, onClick: startLoadEvidence }));
  if (snapshot.loading) return h('section', { className: 'rl-card', 'data-testid': 'obs-claim-evidence' }, head, h('p', { className: 'rl-hint' }, t('common.loading')));
  return h(
    'section',
    { className: 'rl-card', 'data-testid': 'obs-claim-evidence' },
    head,
    snapshot.error !== '' ? h(LabErrorAlert, { headline: snapshot.error, diagnostic: snapshot.errorDiag, className: 'rl-hint', t }) : null,
    h('h4', { className: 'rl-card-title' }, 'Node claims'),
    failed.state
      ? h('p', { className: 'rl-hint' }, 'Node claims are unavailable until /state succeeds.')
      : claimed.length === 0
      ? h('p', { className: 'rl-hint' }, 'No dispatch claim, preemption, or p0 priority is recorded.')
      : claimed.slice(0, 100).map((node) => h('button', {
          key: node?.id, type: 'button', className: 'rl-log-row-btn',
          onClick: () => setSelected({ kind: 'node', value: node }),
        },
          h('span', { className: 'rl-mono' }, observerNodeClass(node)),
          h('span', { className: 'rl-mono' }, firstString(node?.id)),
          h('span', null,
            (node?.claim ? 'claim ' + (firstString(asObject(node.claim).status) || 'present') + ' ' : '')
            + (node?.preemption ? 'preempted for ' + firstString(node.preemption.forNodeId) + ' · appeal ' + firstString(asObject(node.preemption.appeal).status) : '')
            + (node?.priority?.class === 'p0' ? ' p0 priority' : '')))),
    h('h4', { className: 'rl-card-title' }, 'Intent claims / evidence'),
    failed.intents
      ? h('p', { className: 'rl-hint' }, 'Intent claims are unavailable until /intents succeeds.')
      : actions.length === 0
      ? h('p', { className: 'rl-hint' }, failed.state ? '0 intents loaded (node state unavailable).' : 'No judgement intents have been recorded.')
      : actions.slice().reverse().slice(0, 100).map((intent) => h('button', {
          key: intent?.id, type: 'button', className: 'rl-log-row-btn',
          onClick: () => setSelected({ kind: 'intent', value: intent }),
        },
          h('span', { className: 'rl-mono' }, firstString(intent?.kind) || 'intent'),
          h('span', { className: 'rl-mono' }, firstString(intent?.id)),
          h('span', null,
            firstString(asObject(intent?.claim).action) + ' · ' + firstString(intent?.status)
            + (intent?.resolvedBy ? ' · resolved by ' + firstString(intent.resolvedBy.id) : '')
            + (asObject(intent?.claim?.gate).level ? ' · level ' + intent.claim.gate.level : '')))),
    selected
      ? h('details', { open: true },
          h('summary', null, 'Selected ' + selected.kind + ' evidence'),
          h('pre', { className: 'rl-mono' }, observerJson(selected.value, 6000)))
      : null,
  );
}


// ---- top-level expert management ----------------------------------------
// The server owns the enumerable catalogs (GET /experts); these helpers only
// choose how to render them. No tool/trigger/level list is duplicated here.
