function DisputeTablePanel({ projectId, t }) {
  const operatorReady = useOperatorCredential(t);
  const [snapshot, setSnapshot] = React.useState({ loading: true, rows: [], classes: {}, error: '', errorDiag: '', credentialError: false, busy: '', failed: {} });
  const load = React.useCallback(async (signal) => {
    setSnapshot((previous) => ({ ...previous, loading: previous.rows.length === 0, error: '', errorDiag: '', credentialError: false }));
    const [rowsResult, classesResult] = await Promise.allSettled([
      api.fetchDisputes(projectId, signal, t),
      api.fetchDisputeClasses(projectId, signal, t),
    ]);
    if (signal?.aborted) return;
    const failed = { rows: rowsResult.status === 'rejected', classes: classesResult.status === 'rejected' };
    const rejected = [rowsResult, classesResult].filter((row) => row.status === 'rejected');
    const errorParts = rejected.length > 0 ? formatClientErrorParts(rejected[0].reason, t) : null;
    setSnapshot((previous) => ({
      ...previous,
      loading: false,
      rows: rowsResult.status === 'fulfilled' ? asArray(asObject(rowsResult.value).disputes) : previous.rows,
      classes: classesResult.status === 'fulfilled' ? asObject(asObject(classesResult.value).classes) : previous.classes,
      error: errorParts ? errorParts.headline : '',
      errorDiag: errorParts ? errorParts.diagnostic : '',
      credentialError: false,
      busy: '',
      failed,
    }));
  }, [projectId, t]);
  const flightRef = React.useRef(null);
  const startLoad = React.useCallback(() => {
    if (flightRef.current !== null) flightRef.current.abort();
    const controller = new AbortController();
    flightRef.current = controller;
    void load(controller.signal);
  }, [load]);
  React.useEffect(() => {
    startLoad();
    return () => {
      if (flightRef.current !== null) {
        flightRef.current.abort();
        flightRef.current = null;
      }
    };
  }, [startLoad]);
  React.useEffect(() => {
    if (operatorReady && snapshot.credentialError) {
      setSnapshot((previous) => previous.credentialError
        ? { ...previous, error: '', credentialError: false }
        : previous);
    }
  }, [operatorReady, snapshot.credentialError]);
  const resolve = async (row, resolution) => {
    if (!row?.id || snapshot.busy) return;
    setSnapshot((previous) => ({ ...previous, busy: row.id, error: '', credentialError: false }));
    try {
      await api.arbitrateDispute(projectId, undefined, t, {
        disputeId: row.id,
        resolution,
        reason: resolution === 'keep_current' ? 'operator kept current state' : 'operator applied the change',
      });
      await load(undefined);
      setSnapshot((previous) => ({ ...previous, busy: '' }));
    } catch (reason) {
      const parts = formatClientErrorParts(reason, t);
      setSnapshot((previous) => ({ ...previous, busy: '', error: parts.headline, errorDiag: parts.diagnostic, credentialError: operatorCredentialIssueOf(reason) }));
    }
  };
  const resolved = snapshot.rows.filter((row) => row?.status === 'resolved');
  const pending = snapshot.rows.filter((row) => row?.status === 'pending');
  const failed = asObject(snapshot.failed);
  const head = h('div', { className: 'rl-card-head' },
    h('h3', { className: 'rl-card-title' }, 'Dispute table'),
    h('span', { className: 'rl-card-meta' }, failed.rows
      ? 'dispute counts unavailable'
      : `${snapshot.rows.length} disputes · ${pending.length} pending · ${resolved.length} resolved`),
    h(LabButton, { label: 'Retry', variant: 'ghost', disabled: snapshot.loading, onClick: startLoad }));
  if (snapshot.loading) return h('section', { className: 'rl-card', 'data-testid': 'obs-dispute-table' }, head, h('p', { className: 'rl-hint' }, t('common.loading')));
  return h(
    'section',
    { className: 'rl-card', 'data-testid': 'obs-dispute-table' },
    head,
    snapshot.error !== '' ? h(LabErrorAlert, { headline: snapshot.error, diagnostic: snapshot.errorDiag, className: 'rl-hint', t }) : null,
    !operatorReady
      ? h('p', { className: 'rl-hint', 'data-testid': 'dispute-operator-unavailable' }, t('ws.operator.missing'))
      : null,
    failed.classes
      ? h('p', { className: 'rl-hint' }, 'Class map unavailable until /disputes/classes succeeds.')
      : h('p', { className: 'rl-hint' }, 'Eight classes: ' + Object.keys(snapshot.classes).join(', ') + ' · default action keep_current'),
    failed.rows
      ? null
      : snapshot.rows.length === 0
      ? h('p', { className: 'rl-hint' }, 'No appeal or dispute has been opened.')
      : snapshot.rows.slice().reverse().map((row) => h('div', { key: row?.id, className: 'rl-log-row' },
          h('span', { className: 'rl-mono' }, firstString(row?.status) || 'pending'),
          h('span', { className: 'rl-mono' }, firstString(row?.type) || firstString(row?.targetAction) || 'appeal'),
          h('span', null,
            'target ' + (firstString(asObject(row?.target).nodeId) || 'project')
            + (row?.authority ? ' · ' + firstString(row.authority) : '')
            + (row?.resolution ? ' · ' + row.resolution : '')
            + (row?.defaultApplied ? ' · default applied' : '')
            + (row?.resolvedBy ? ' by ' + firstString(asObject(row.resolvedBy).id) : '')
            + (row?.resolutionReason ? ' · ' + firstString(row.resolutionReason) : '')
            + (row?.deadlineAt ? ' · due ' + formatDateTime(row.deadlineAt, t) : '')),
          row?.status === 'pending' && row?.source === 'dispute' && operatorReady
            ? h('span', { style: { display: 'inline-flex', gap: 6 } },
                h(LabButton, { label: 'Keep current', variant: 'ghost', disabled: snapshot.busy === row.id, onClick: () => void resolve(row, 'keep_current') }),
                h(LabButton, { label: 'Apply change', variant: 'ghost', disabled: snapshot.busy === row.id, onClick: () => void resolve(row, 'apply_change') }))
            : null)),
  );
}

function RetrospectivePanel({ projectId, t }) {
  const [snapshot, setSnapshot] = React.useState({ loading: true, rows: [], error: '', busy: false });
  const load = React.useCallback(async (signal) => {
    const data = await api.fetchRetrospectives(projectId, signal, t);
    if (signal?.aborted) return;
    setSnapshot((previous) => ({ ...previous, loading: false, rows: asArray(asObject(data).retrospectives), error: '' }));
  }, [projectId, t]);
  React.useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal).catch((reason) => {
      if (!controller.signal.aborted && !isAbortError(reason)) setSnapshot({ loading: false, rows: [], error: describeError(reason, t), busy: false });
    });
    return () => controller.abort();
  }, [load, t]);
  const generate = async () => {
    if (snapshot.busy) return;
    setSnapshot((previous) => ({ ...previous, busy: true, error: '' }));
    try {
      await api.generateRetrospective(projectId, undefined, t);
      const data = await api.fetchRetrospectives(projectId, undefined, t);
      setSnapshot({ loading: false, rows: asArray(asObject(data).retrospectives), error: '', busy: false });
    } catch (reason) {
      setSnapshot((previous) => ({ ...previous, busy: false, error: describeError(reason, t) }));
    }
  };
  if (snapshot.loading) return h('p', { className: 'rl-hint' }, t('common.loading'));
  const latest = asObject(asArray(snapshot.rows).slice(-1)[0]?.retrospective);
  const counts = asObject(latest.counts);
  const disputes = asObject(latest.disputes);
  return h(
    'section',
    { className: 'rl-card', 'data-testid': 'obs-retrospective' },
    h('div', { className: 'rl-card-head' },
      h('h3', { className: 'rl-card-title' }, 'Retrospective'),
      h(LabButton, { label: snapshot.busy ? 'Generating…' : 'Generate retrospective', variant: 'primary', disabled: snapshot.busy, onClick: generate })),
    snapshot.error !== '' ? h(LabErrorAlert, { headline: snapshot.error, diagnostic: snapshot.errorDiag, className: 'rl-hint', t }) : null,
    snapshot.rows.length === 0
      ? h('p', { className: 'rl-hint' }, 'No retrospective has been generated for this project.')
      : h('div', null,
          h('p', { className: 'rl-hint' }, 'Generated ' + formatDateTime(latest.generatedAt, t) + ' · revision ' + numberOr(latest.projectRevision, 0)),
          h('div', { className: 'rl-log-row' },
            h('span', { className: 'rl-mono' }, 'nodes'),
            h('span', { className: 'rl-mono' }, String(numberOr(counts.nodes, 0))),
            h('span', null, `completed ${numberOr(counts.completed, 0)} · failed ${numberOr(counts.failed, 0)} · cancelled ${numberOr(counts.cancelled, 0)} · preempted ${numberOr(counts.preempted, 0)}`)),
          h('div', { className: 'rl-log-row' },
            h('span', { className: 'rl-mono' }, 'disputes'),
            h('span', { className: 'rl-mono' }, String(numberOr(disputes.total, 0))),
            h('span', null, `resolved ${numberOr(disputes.resolved, 0)} · upheld ${numberOr(disputes.upheld, 0)} · rejected ${numberOr(disputes.rejected, 0)} · pending ${numberOr(disputes.pending, 0)}`)),
          h('h4', { className: 'rl-card-title' }, 'Failure stages'),
          asArray(latest.failureStages).length === 0
            ? h('p', { className: 'rl-hint' }, 'No failed nodes in this retrospective.')
            : asArray(latest.failureStages).map((row, index) => h('div', { key: index, className: 'rl-log-row' },
                h('span', { className: 'rl-mono' }, String(index + 1)),
                h('span', { className: 'rl-mono' }, firstString(row?.stage) || 'unknown'),
                h('span', null, String(numberOr(row?.count, 0)) + ' failure(s)'))),
          h('h4', { className: 'rl-card-title' }, 'Per-class budget report'),
          asArray(latest.classBudgets).map((row) => h('div', { key: row?.class, className: 'rl-log-row' },
            h('span', { className: 'rl-mono' }, firstString(row?.class) || 'p2'),
            h('span', { className: 'rl-mono' }, row?.budget === null || row?.budget === undefined ? 'uncapped' : 'cap ' + String(row.budget)),
            h('span', null, `running ${numberOr(row?.running, 0)} · completed ${numberOr(row?.completed, 0)} · failed ${numberOr(row?.failed, 0)}`))),
          h('details', null,
            h('summary', null, 'Full retrospective record'),
            h('pre', { className: 'rl-mono' }, observerJson(latest, 8000)))),
  );
}

function ReviewCurationPanel({ projectId, t }) {
  const [snapshot, setSnapshot] = React.useState({ loading: true, claims: [], curator: null, error: '' });
  React.useEffect(() => {
    const controller = new AbortController();
    Promise.allSettled([
      api.fetchReviews(projectId, controller.signal, t),
      api.fetchExperts(projectId, controller.signal, t),
    ]).then((results) => {
      if (controller.signal.aborted) return;
      const reviews = results[0].status === 'fulfilled' ? results[0].value : null;
      const experts = results[1].status === 'fulfilled' ? results[1].value : null;
      const rejected = results.filter((row) => row.status === 'rejected');
      setSnapshot({
        loading: false,
        claims: asArray(asObject(reviews).claims),
        curator: asObject(experts).curator ?? null,
        // A missing review surface is the important half; do not hide it
        // just because the expert roster loaded.
        error: rejected.length > 0 ? describeError(rejected[0].reason, t) : '',
      });
    });
    return () => controller.abort();
  }, [projectId, t]);
  if (snapshot.loading) return h('p', { className: 'rl-hint' }, t('common.loading'));
  const curator = asObject(snapshot.curator);
  return h(
    'section',
    { className: 'rl-card', 'data-testid': 'obs-review-curation' },
    h('div', { className: 'rl-card-head' },
      h('h3', { className: 'rl-card-title' }, 'Review & curation'),
      h('span', { className: 'rl-card-meta' }, `${snapshot.claims.length} review claims`)),
    snapshot.error !== '' ? h(LabErrorAlert, { headline: snapshot.error, diagnostic: snapshot.errorDiag, className: 'rl-hint', t }) : null,
    h('p', { className: 'rl-hint' }, 'Curator: ' + (firstString(curator.status) || (curator.open === true ? 'open' : 'unknown'))),
    snapshot.claims.length === 0
      ? h('p', { className: 'rl-hint' }, 'No active review claim.')
      : snapshot.claims.map((claim) => h('div', { key: firstString(claim?.nodeId) + ':' + firstString(claim?.expertId), className: 'rl-log-row' },
          h('span', { className: 'rl-mono' }, firstString(claim?.intent) || 'review'),
          h('span', { className: 'rl-mono' }, firstString(claim?.nodeId) || '—'),
          h('span', null, (firstString(claim?.expertId) || 'unclaimed') + ' · expires ' + formatDateTime(claim?.expiresAt, t)))),
  );
}

function deriveObserverEscalation(obs, fallbackEscalation = null) {
  const record = asObject(obs);
  if (record.escalation && typeof record.escalation === 'object') return record.escalation;
  const stalled = asArray(record.stalled);
  const starving = asArray(record.starving);
  const pauseReason = firstString(record.pauseReason);
  if (stalled.length > 0) {
    return { code: 'observer_stalled', nodes: stalled, stalled, starving, pauseReason: pauseReason || null };
  }
  if (pauseReason !== '') {
    return { code: 'observer_paused', nodes: [], stalled, starving, pauseReason };
  }
  if (starving.length > 0) {
    return { code: 'observer_starving', nodes: starving, stalled, starving, pauseReason: pauseReason || null };
  }
  const fired = asArray(record.triggers).filter((row) => row !== null && typeof row === 'object' && row.fired !== false);
  if (fired.length > 0) {
    const first = fired[0];
    const detail = asObject(first?.detail);
    const triggerNodes = Array.isArray(first?.nodes) && first.nodes.length > 0
      ? first.nodes
      : Array.isArray(detail.nodeIds) && detail.nodeIds.length > 0
        ? detail.nodeIds
        : (firstString(detail.nodeId) !== '' ? [firstString(detail.nodeId)] : []);
    return {
      code: firstString(first?.code) || 'observer_trigger',
      nodes: triggerNodes,
      stalled,
      starving,
      pauseReason: pauseReason || null,
    };
  }
  return fallbackEscalation;
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener?.('abort', finish, { once: true });
  });
}

function ObserverPanel({ projectId, active = true, t }) {
  const [snapshot, setSnapshot] = React.useState({ loading: true, observer: {}, events: [], error: '', live: false });
  const loadObserver = React.useCallback(async (signal, escalationOverride) => {
    const data = asObject(await api.fetchObserver(projectId, signal, t));
    if (signal?.aborted) return;
    setSnapshot((previous) => {
      const fallback = escalationOverride !== undefined ? escalationOverride : (previous.observer?.escalation ?? null);
      const escalation = deriveObserverEscalation(data, fallback);
      const nextObserver = escalation ? { ...data, escalation } : data;
      return { ...previous, loading: false, observer: nextObserver, error: '' };
    });
  }, [projectId, t]);
  React.useEffect(() => {
    const controller = new AbortController();
    void loadObserver(controller.signal, null).catch((reason) => {
      if (!controller.signal.aborted && !isAbortError(reason)) setSnapshot({ loading: false, observer: {}, events: [], error: describeError(reason, t), live: false });
    });
    return () => controller.abort();
  }, [loadObserver, t]);
  React.useEffect(() => {
    if (active === false || snapshot.live !== true) return undefined;
    const controller = new AbortController();
    let cancelled = false;
    const loop = async () => {
      let cursor = Number(asObject(snapshot.observer).cursor) || 0;
      while (!cancelled) {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          await sleepAbortable(2000, controller.signal);
          continue;
        }
        try {
          const page = asObject(await api.waitForEvents(projectId, controller.signal, t, cursor, 60_000));
          if (cancelled || controller.signal.aborted) return;
          const pageEvents = asArray(page.events);
          cursor = Number(page.cursor ?? page.next ?? cursor) || cursor;
          const escalation = page.escalation && typeof page.escalation === 'object' ? page.escalation : null;
          setSnapshot((previous) => ({
            ...previous,
            events: [...previous.events, ...pageEvents].slice(-100),
            observer: escalation
              ? { ...previous.observer, cursor, escalation }
              : { ...previous.observer, cursor },
          }));
          await loadObserver(controller.signal, escalation);
          if (cancelled || controller.signal.aborted) return;
          if (pageEvents.length === 0 || escalation !== null) {
            await sleepAbortable(escalation !== null ? 2000 : 1000, controller.signal);
          }
        } catch (reason) {
          if (cancelled || controller.signal.aborted || isAbortError(reason)) return;
          setSnapshot((previous) => ({ ...previous, live: false, error: describeError(reason, t) }));
          return;
        }
      }
    };
    void loop();
    return () => { cancelled = true; controller.abort(); };
  }, [active, snapshot.live, projectId, t, loadObserver]);
  const observer = asObject(snapshot.observer);
  const running = asArray(observer.running);
  const stalled = asArray(observer.stalled);
  const starving = asArray(observer.starving);
  const pauseReason = firstString(observer.pauseReason);
  return h(
    'section',
    { className: 'rl-card', 'data-testid': 'obs-observer' },
    h('div', { className: 'rl-card-head' },
      h('h3', { className: 'rl-card-title' }, 'Observer'),
      h(LabButton, {
        label: snapshot.live ? 'Stop live watch' : 'Watch live',
        variant: snapshot.live ? 'primary' : 'ghost',
        onClick: () => setSnapshot((previous) => ({ ...previous, live: !previous.live, error: '' })),
      })),
    snapshot.error !== '' ? h(LabErrorAlert, { headline: snapshot.error, diagnostic: snapshot.errorDiag, className: 'rl-hint', t }) : null,
    h('p', { className: 'rl-hint' }, `cursor ${numberOr(observer.cursor, 0)} · ${running.length} running · ${stalled.length} stalled · ${starving.length} starving · ${asArray(observer.openDisputes).length} open disputes` + (pauseReason ? ` · paused: ${pauseReason}` : '')),
    observer.escalation
      ? h('p', { className: 'rl-hint', role: 'alert' }, `Escalation ${firstString(asObject(observer.escalation).code) || 'stalled'}: ${asArray(asObject(observer.escalation).nodes).map((row) => (typeof row === 'string' ? row : firstString(row?.nodeId))).filter(Boolean).join(', ')}` + (firstString(asObject(observer.escalation).pauseReason) ? ` · pauseReason ${firstString(asObject(observer.escalation).pauseReason)}` : ''))
      : null,
    stalled.length === 0
      ? h('p', { className: 'rl-hint' }, 'No stalled running node.')
      : stalled.map((row) => h('div', { key: row?.nodeId, className: 'rl-log-row' },
          h('span', { className: 'rl-mono' }, 'stalled'),
          h('span', { className: 'rl-mono' }, firstString(row?.nodeId) || 'node'),
          h('span', null, `idle ${Math.round(numberOr(row?.idleMs, 0) / 1000)}s`))),
    starving.length === 0
      ? h('p', { className: 'rl-hint' }, 'No starving queued node.')
      : starving.map((row) => h('div', { key: row?.nodeId, className: 'rl-log-row' },
          h('span', { className: 'rl-mono' }, 'starving'),
          h('span', { className: 'rl-mono' }, firstString(row?.nodeId) || 'node'),
          h('span', null, `waiting ${Math.round(numberOr(row?.waitingMs, 0) / 1000)}s`))),
    h('h4', { className: 'rl-card-title' }, 'Live events'),
    snapshot.events.length === 0
      ? h('p', { className: 'rl-hint' }, snapshot.live ? 'Waiting for the next event…' : 'Start a live watch to long-poll the event cursor.')
      : snapshot.events.slice(-20).map((event, index) => h('div', { key: `${event?.seq}-${index}`, className: 'rl-log-row' },
          h('span', { className: 'rl-mono' }, String(event?.seq ?? '')),
          h('span', { className: 'rl-mono' }, firstString(event?.type) || 'event'),
          h('span', null, firstString(event?.nodeId) || ''))),
  );
}


/** Failure clustering, failure timeline and stall attribution for one project. */
function FailureClusterPanel({ projectId, t }) {
  const [snapshot, setSnapshot] = React.useState({ loading: true, runs: [], events: [], observer: {}, error: '' });
  React.useEffect(() => {
    const controller = new AbortController();
    Promise.allSettled([
      api.fetchRuns(projectId, controller.signal, t),
      api.fetchEvents(projectId, 0, controller.signal, t, MAX_LOG_EVENTS, true),
      api.fetchObserver(projectId, controller.signal, t),
    ]).then((results) => {
      if (controller.signal.aborted) return;
      const failed = results.find((row) => row.status === 'rejected');
      setSnapshot({
        loading: false,
        runs: results[0].status === 'fulfilled' ? asArray(asObject(results[0].value).runs) : [],
        events: results[1].status === 'fulfilled' ? asArray(asObject(results[1].value).events) : [],
        observer: results[2].status === 'fulfilled' ? asObject(results[2].value) : {},
        error: failed === undefined || isAbortError(failed.reason) ? '' : describeError(failed.reason, t),
      });
    });
    return () => controller.abort();
  }, [projectId, t]);
  if (snapshot.loading) return h('p', { className: 'rl-hint' }, t('common.loading'));
  const failedRuns = asArray(snapshot.runs).filter((run) => ['failed', 'error', 'timeout', 'aborted'].includes(firstString(run?.status)));
  const clusters = new Map();
  for (const run of failedRuns) {
    const cause = firstString(run?.causeId, run?.errorCode, run?.errorDetail, t('ws.obs.failures.noCause'));
    const row = clusters.get(cause) ?? { cause, count: 0, roles: new Set(), lastAt: 0, nodeId: '', detail: '' };
    row.count += 1;
    if (firstString(run?.role) !== '') row.roles.add(firstString(run.role));
    row.lastAt = Math.max(row.lastAt, Number(run?.endedAt ?? run?.startedAt ?? 0) || 0);
    row.nodeId = firstString(row.nodeId, run?.nodeId);
    row.detail = firstString(row.detail, run?.errorDetail, run?.error);
    clusters.set(cause, row);
  }
  const clusterRows = [...clusters.values()].sort((a, b) => b.count - a.count);
  const failureEvents = asArray(snapshot.events)
    .filter((event) => /fail|error|timeout|abort|preempt/i.test(firstString(event?.type)))
    .slice(-40)
    .reverse();
  const stalled = asArray(asObject(snapshot.observer).stalled);
  return h(
    'section',
    { className: 'rl-sessions-section', 'data-testid': 'obs-failures' },
    h('h3', { className: 'rl-settings-section-title' }, t('ws.obs.failures.title')),
    snapshot.error !== '' ? h('p', { className: 'rl-error-text', role: 'alert' }, snapshot.error) : null,
    clusterRows.length === 0
      ? h('p', { className: 'rl-hint' }, t('ws.obs.failures.empty'))
      : h('div', { className: 'rl-session-table' }, clusterRows.map((row) => h('div', { key: row.cause, className: 'rl-log-row' },
          h('span', { className: 'rl-chip' }, t('ws.obs.failures.count', { count: row.count })),
          h('span', { className: 'rl-mono' }, row.cause),
          h('span', null, [...row.roles].join(', ') || '—'),
          h('span', { className: 'rl-hint' }, row.detail || formatDateTime(row.lastAt, t)),
          row.nodeId !== '' ? h('span', { className: 'rl-mono' }, row.nodeId) : null))),
    h('h4', { className: 'rl-expert-decisions-title' }, t('ws.obs.failures.stalls')),
    stalled.length === 0
      ? h('p', { className: 'rl-hint' }, t('ws.obs.failures.stallsEmpty'))
      : stalled.map((row, index) => h('div', { key: firstString(row?.nodeId) + ':' + firstString(row?.why, row?.title) + ':' + String(index), className: 'rl-log-row' },
          h('span', { className: 'rl-mono' }, firstString(row?.nodeId) || '—'),
          h('span', { className: 'rl-chip' }, firstString(row?.why, row?.title) || t('ws.obs.failures.noCause')),
          h('span', { className: 'rl-hint' }, t('ws.obs.failures.elapsed', { seconds: Math.round(numberOr(row?.idleMs ?? row?.stalledMs ?? row?.elapsedMs ?? row?.waitingMs, 0) / 1000) })))),
    h('h4', { className: 'rl-expert-decisions-title' }, t('ws.obs.failures.timeline')),
    failureEvents.length === 0
      ? h('p', { className: 'rl-hint' }, t('ws.obs.failures.timelineEmpty'))
      : failureEvents.map((event) => h('div', { key: String(event?.seq), className: 'rl-log-row' },
          h('span', { className: 'rl-mono' }, String(event?.seq ?? '')),
          h('span', { className: 'rl-mono' }, firstString(event?.type) || 'event'),
          h('span', null, firstString(event?.nodeId) || ''),
          h('span', { className: 'rl-hint' }, firstString(event?.causeId) || ''))),
  );
}

function ObservabilityDrawer({ projectId, onClose, embedded = false, active: drawerActive = true, t }) {
  const [tab, setTab] = React.useState('queue');
  const tabs = [
    { id: 'queue', labelKey: 'ws.obs.tab.queue', render: () => h(DispatchQueuePanel, { projectId, active: drawerActive, t }) },
    { id: 'observer', labelKey: 'ws.obs.tab.observer', render: () => h(ObserverPanel, { projectId, active: drawerActive, t }) },
    { id: 'failures', labelKey: 'ws.obs.tab.failures', render: () => h(FailureClusterPanel, { projectId, t }) },
    { id: 'timeline', labelKey: 'ws.obs.tab.timeline', render: () => h(EventTimelinePanel, { projectId, t }) },
    { id: 'claims', labelKey: 'ws.obs.tab.claims', render: () => h(ClaimEvidencePanel, { projectId, t }) },
    { id: 'disputes', labelKey: 'ws.obs.tab.disputes', render: () => h(DisputeTablePanel, { projectId, t }) },
    { id: 'retrospective', labelKey: 'ws.obs.tab.retrospective', render: () => h(RetrospectivePanel, { projectId, t }) },
    { id: 'reviews', labelKey: 'ws.obs.tab.reviews', render: () => h(ReviewCurationPanel, { projectId, t }) },
  ];
  const active = tabs.find((entry) => entry.id === tab) ?? tabs[0];
  const head = h('div', { className: 'rl-dash-head' },
    h('span', { className: 'rl-dash-head-title' }, t('ws.obs.title')),
    h('div', { className: 'rl-dash-head-actions', style: { flexWrap: 'wrap' } },
      tabs.map((entry) => h(LabButton, {
        key: entry.id,
        label: t(entry.labelKey),
        variant: entry.id === tab ? 'primary' : 'ghost',
        onClick: () => setTab(entry.id),
      })),
      embedded ? null : h(LabButton, { label: '✕', variant: 'ghost', title: t('ws.obs.close'), onClick: onClose })));
  return h(
    'div',
    embedded
      ? { className: 'rl-obs-embedded', role: 'region', 'aria-label': t('ws.obs.title') }
      : { className: 'rl-dash-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('ws.obs.title') },
    h('div', { className: 'rl-dash-window' + (embedded ? ' rl-dash-window-embedded' : ''), 'data-testid': 'observability-drawer' },
      head,
      h('div', { className: 'rl-dash-facts' },
        h('span', { className: 'rl-dash-facts-label' }, t('ws.obs.readonly')),
        h('span', { className: 'rl-dash-fact' }, t('ws.obs.endpoints'))),
      h('div', { className: 'rl-dash-grid' },
        h('div', { className: 'rl-dash-canvas' }, active.render()))),
  );
}
