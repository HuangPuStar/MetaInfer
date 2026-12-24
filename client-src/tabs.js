const PROJECT_TAB_LABEL_KEYS = Object.freeze({
  dag: 'ws.tabs.dag',
  observability: 'ws.tabs.observability',
  experts: 'ws.tabs.experts',
  dashboard: 'ws.tabs.dashboard',
  settings: 'ws.tabs.settings',
  sessions: 'ws.tabs.sessions',
  audit: 'ws.tabs.audit',
  trace: 'ws.tabs.trace',
});
function projectTabDomId(tab) {
  return 'metainfer-project-tab-' + tab;
}
function projectTabPanelDomId(tab) {
  return 'metainfer-project-panel-' + tab;
}

/** Accessible, URL-backed tab bar for one project. */
function ProjectTabBar({ activeTab, onSelect, t }) {
  const current = normalizeLabTab(activeTab);
  const onKeyDown = (event) => {
    const key = event?.key;
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) return;
    event.preventDefault();
    const index = LAB_TAB_IDS.indexOf(current);
    let next = index;
    if (key === 'Home') next = 0;
    else if (key === 'End') next = LAB_TAB_IDS.length - 1;
    else if (key === 'ArrowRight') next = (index + 1) % LAB_TAB_IDS.length;
    else if (key === 'ArrowLeft') next = (index - 1 + LAB_TAB_IDS.length) % LAB_TAB_IDS.length;
    const target = LAB_TAB_IDS[next];
    onSelect(target);
    const node = typeof document !== 'undefined' ? document.getElementById(projectTabDomId(target)) : null;
    if (node && typeof node.focus === 'function') node.focus();
  };
  return h(
    'div',
    { className: 'rl-project-tabs', role: 'tablist', 'aria-label': t('ws.tabs.label') },
    LAB_TAB_IDS.map((tab) => h(
      'button',
      {
        key: tab,
        type: 'button',
        role: 'tab',
        id: projectTabDomId(tab),
        className: 'rl-project-tab' + (tab === current ? ' rl-project-tab-active' : ''),
        'aria-selected': tab === current,
        'aria-controls': projectTabPanelDomId(tab),
        tabIndex: tab === current ? 0 : -1,
        onClick: () => onSelect(tab),
        onKeyDown,
      },
      t(PROJECT_TAB_LABEL_KEYS[tab]),
    )),
  );
}

/** A tab panel is rendered only after its tab has been visited. */
function ProjectTabPanel({ tab, active, children }) {
  return h(
    'div',
    {
      className: 'rl-project-panel' + (active ? ' rl-project-panel-active' : ''),
      role: 'tabpanel',
      id: projectTabPanelDomId(tab),
      'aria-labelledby': projectTabDomId(tab),
      'data-tab': tab,
      hidden: !active,
      tabIndex: 0,
    },
    children,
  );
}

/** Copilot conversations plus the node execution records behind them. */
/** Default rows per session section; large projects must not render every row. */
const SESSIONS_DEFAULT_ROWS = 10;
function SessionsTab({ projectId, nodes, onOpenSession, t }) {
  const [snapshot, setSnapshot] = React.useState({ loading: true, copilot: [], runs: [], error: '', partial: false });
  const [nodeFilter, setNodeFilter] = React.useState('');
  const [visibleRows, setVisibleRows] = React.useState(SESSIONS_DEFAULT_ROWS);
  React.useEffect(() => { setVisibleRows(SESSIONS_DEFAULT_ROWS); }, [nodeFilter]);
  const load = React.useCallback(async (signal) => {
    setSnapshot((previous) => ({ ...previous, loading: true, error: '', partial: false }));
    const [copilotResult, runsResult] = await Promise.allSettled([
      api.fetchCopilot(projectId, signal, t),
      api.fetchRuns(projectId, signal, t),
    ]);
    if (signal?.aborted) return;
    const failures = [];
    if (copilotResult.status === 'rejected' && !isAbortError(copilotResult.reason)) failures.push(describeError(copilotResult.reason, t));
    if (runsResult.status === 'rejected' && !isAbortError(runsResult.reason)) failures.push(describeError(runsResult.reason, t));
    const copilot = copilotResult.status === 'fulfilled' ? asArray(asObject(copilotResult.value).sessions) : [];
    const runs = runsResult.status === 'fulfilled' ? asArray(asObject(runsResult.value).runs) : [];
    setSnapshot({
      loading: false,
      copilot,
      runs,
      error: failures.length > 0 ? failures[0] : '',
      partial: failures.length > 0 && (copilot.length > 0 || runs.length > 0),
    });
  }, [projectId, t]);
  React.useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const sessionNodes = asArray(nodes).filter((node) => !nodeIsGpuJobOf(node));
  const nodeOptions = [{ value: '', label: t('ws.sessions.allNodes') }].concat(
    sessionNodes.map((node) => ({ value: nodeIdOf(node), label: nodeIdOf(node) + ' · ' + (firstString(node?.title) || t('ws.sessions.untitled')) })),
  );
  const matchingNode = (node) => nodeFilter === '' || nodeIdOf(node) === nodeFilter;
  const selectedNode = nodeFilter === '' ? null : sessionNodes.find((node) => nodeIdOf(node) === nodeFilter) ?? null;
  const nodeRows = [];
  for (const node of sessionNodes) {
    if (!matchingNode(node)) continue;
    const id = nodeIdOf(node);
    const attempts = asArray(node?.attempts);
    if (attempts.length > 0) {
      attempts.forEach((attempt, index) => {
        nodeRows.push({
          key: id + ':' + String(index),
          nodeId: id,
          title: firstString(node?.title),
          label: t('ws.sessions.attempt', { index: numberOr(attempt?.attempt, index + 1) }),
          status: firstString(attempt?.status, node?.status),
          sessionId: attemptSessionIdOf(attempt),
          runId: firstString(attempt?.runId),
          startedAt: attempt?.startedAt ?? null,
          endedAt: attempt?.endedAt ?? null,
          error: firstString(attempt?.error, asObject(attempt?.error).message),
        });
      });
      continue;
    }
    if (nodeFilter === '' && !node?.executionRun && node?.status !== 'running' && node?.status !== 'failed') continue;
    const execution = asObject(node?.executionRun);
    nodeRows.push({
      key: id,
      nodeId: id,
      title: firstString(node?.title),
      label: t('ws.sessions.nodeRun'),
      status: firstString(node?.status),
      sessionId: nodeSessionIdOf(node),
      runId: firstString(execution?.runId, node?.runId),
      startedAt: node?.timestamps?.startedAt ?? null,
      endedAt: node?.timestamps?.completedAt ?? null,
      error: firstString(node?.error, asObject(node?.error).message),
    });
  }
  const visibleRuns = asArray(snapshot.runs).filter((run) => nodeFilter === '' || firstString(run?.nodeId, run?.inputSnapshot?.nodeId) === nodeFilter);
  const visibleSessions = asArray(snapshot.copilot);
  const totalRows = Math.max(visibleSessions.length, nodeRows.length, visibleRuns.length);
  const remainingRows = Math.max(0, totalRows - visibleRows);

  return h(
    'section',
    { className: 'rl-sessions-page', 'data-testid': 'sessions-tab' },
    h('header', { className: 'rl-experts-head' },
      h('div', null,
        h('h2', { className: 'rl-page-title' }, t('ws.sessions.title')),
        h('p', { className: 'rl-page-subtitle' }, t('ws.sessions.hint')),
        h('p', { className: 'rl-hint', 'data-testid': 'sessions-page-size' }, t('ws.sessions.defaultLimit', { count: SESSIONS_DEFAULT_ROWS }))),
      h('div', { className: 'rl-experts-stats' },
        h('label', { className: 'rl-expert-ttl' }, t('ws.sessions.nodeFilter'),
          h(LabSelect, {
            value: nodeFilter,
            ariaLabel: t('ws.sessions.nodeFilter'),
            options: nodeOptions,
            onChange: (event) => setNodeFilter(event?.target.value ?? ''),
          })),
        h(LabButton, { label: snapshot.loading ? t('common.loading') : t('ws.sessions.refresh'), variant: 'ghost', disabled: snapshot.loading, onClick: () => void load(undefined) }))),
    snapshot.error !== '' ? h('p', { className: 'rl-error-text', role: 'alert' }, snapshot.error + (snapshot.partial ? ' · ' + t('ws.sessions.partial') : '')) : null,
    h('section', { className: 'rl-sessions-section' },
      h('h3', { className: 'rl-settings-section-title' }, t('ws.sessions.copilot')),
      h('p', { className: 'rl-hint' }, t('ws.sessions.copilotHint')),
      visibleSessions.length === 0
        ? h('p', { className: 'rl-hint' }, t('ws.sessions.copilotEmpty'))
        : h('div', { className: 'rl-session-list' }, visibleSessions.slice(0, visibleRows).map((session) => h('div', { key: firstString(session?.id), className: 'rl-session-row' },
            h('span', { className: 'rl-mono' }, firstString(session?.id)),
            h('span', { className: 'rl-session-title' }, firstString(session?.title) || t('ws.sessions.untitled')),
            h('span', { className: 'rl-hint' }, formatDateTime(session?.updatedAt, t)),
            h('span', { className: 'rl-row-actions' },
              h(LabButton, {
                label: t('ws.sessions.open'),
                variant: 'ghost',
                disabled: firstString(session?.id) === '' || typeof onOpenSession !== 'function',
                onClick: () => onOpenSession(firstString(session?.id), 'chat', ''),
              }),
              h(LabButton, {
                label: t('ws.sessions.openTrajectory'),
                variant: 'ghost',
                disabled: firstString(session?.id) === '' || typeof onOpenSession !== 'function',
                onClick: () => onOpenSession(firstString(session?.id), 'trajectory', ''),
              })))))),
    h('section', { className: 'rl-sessions-section' },
      h('h3', { className: 'rl-settings-section-title' }, t('ws.sessions.nodeRuns')),
      h('p', { className: 'rl-hint' }, selectedNode === null ? t('ws.sessions.nodeRunsHint') : (firstString(selectedNode?.title) || nodeIdOf(selectedNode))),
      nodeRows.length === 0
        ? h('p', { className: 'rl-hint' }, t('ws.sessions.nodeRunsEmpty'))
        : h('div', { className: 'rl-session-table' }, nodeRows.slice(0, visibleRows).map((row) => h('div', { key: row.key, className: 'rl-session-run-row' },
            h('span', { className: 'rl-mono' }, row.nodeId),
            h('span', null, row.title),
            h('span', { className: 'rl-mono' }, row.label),
            h('span', { className: 'rl-chip' }, row.status || '—'),
            h('span', { className: 'rl-hint' }, row.sessionId || row.runId || '—'),
            h('span', { className: 'rl-hint' }, row.error || formatDateTime(row.startedAt, t)),
            firstString(row.sessionId) !== '' && typeof onOpenSession === 'function'
              ? h(LabButton, { label: t('ws.sessions.openTrajectory'), variant: 'ghost', onClick: () => onOpenSession(row.sessionId, 'trajectory', row.nodeId) })
              : null)))),
    h('section', { className: 'rl-sessions-section' },
      h('h3', { className: 'rl-settings-section-title' }, t('ws.sessions.cycleRuns')),
      h('p', { className: 'rl-hint' }, t('ws.sessions.cycleRunsHint')),
      visibleRuns.length === 0
        ? h('p', { className: 'rl-hint' }, t('ws.sessions.cycleRunsEmpty'))
        : h('div', { className: 'rl-session-table' }, visibleRuns.slice(0, visibleRows).map((run) => h('div', { key: firstString(run?.id), className: 'rl-session-run-row' },
            h('span', { className: 'rl-mono' }, firstString(run?.id)),
            h('span', { className: 'rl-mono' }, firstString(run?.role)),
            h('span', { className: 'rl-chip' }, firstString(run?.status)),
            h('span', { className: 'rl-hint' }, firstString(run?.sessionId) || '—'),
            h('span', { className: 'rl-hint' }, formatDateTime(run?.startedAt, t)),
            firstString(run?.sessionId) !== '' && typeof onOpenSession === 'function'
              ? h(LabButton, { label: t('ws.sessions.openTrajectory'), variant: 'ghost', onClick: () => onOpenSession(firstString(run.sessionId), 'trajectory', '') })
              : null)))),
    totalRows > SESSIONS_DEFAULT_ROWS
      ? h('div', { className: 'rl-form-actions', 'data-testid': 'sessions-pager' },
          h('span', { className: 'rl-hint' }, t('ws.sessions.rowCount', { shown: Math.min(visibleRows, totalRows), total: totalRows })),
          remainingRows > 0
            ? h(LabButton, { label: t('ws.sessions.more', { count: Math.min(SESSIONS_DEFAULT_ROWS, remainingRows) }), variant: 'ghost', onClick: () => setVisibleRows((value) => value + SESSIONS_DEFAULT_ROWS) })
            : null,
          visibleRows > SESSIONS_DEFAULT_ROWS
            ? h(LabButton, { label: t('ws.sessions.collapse'), variant: 'ghost', onClick: () => setVisibleRows(SESSIONS_DEFAULT_ROWS) })
            : null)
      : null,
  );
}

/** Project the event-sourced hypothesis ledger for the audit page. */
function ledgerEntriesOf(events) {
  const state = new Map();
  for (const event of asArray(events)) {
    const data = asObject(event?.data);
    const id = firstString(data?.id);
    if (id === '') continue;
    const at = event?.at ?? event?.timestamps?.at ?? null;
    if (event?.type === 'ledger/open' && !state.has(id)) {
      state.set(id, {
        id,
        hypothesis: firstString(data?.hypothesis, data?.text),
        state: 'open',
        nodeId: firstString(data?.nodeId),
        expertId: firstString(data?.expertId),
        evidence: asArray(data?.evidence),
        createdAt: at,
        updatedAt: at,
      });
      continue;
    }
    const entry = state.get(id);
    if (!entry) continue;
    if (event?.type === 'ledger/confirm') {
      entry.state = 'confirmed';
      entry.updatedAt = at;
      entry.note = firstString(data?.note);
      entry.evidence = entry.evidence.concat(asArray(data?.evidence));
    } else if (event?.type === 'ledger/rule_out') {
      entry.state = 'ruled_out';
      entry.updatedAt = at;
      entry.reason = firstString(data?.reason);
      entry.evidence = entry.evidence.concat(asArray(data?.evidence));
    }
  }
  const rows = [...state.values()].sort((a, b) => numberOr(b.updatedAt, 0) - numberOr(a.updatedAt, 0));
  return {
    open: rows.filter((row) => row.state === 'open'),
    confirmed: rows.filter((row) => row.state === 'confirmed'),
    ruledOut: rows.filter((row) => row.state === 'ruled_out'),
  };
}

/** Ledger hypotheses, high-review decision chain and disputes in one tab. */
function AuditTab({ projectId, nodes, onOpenNode, t }) {
  const [snapshot, setSnapshot] = React.useState({ loading: true, events: [], error: '' });
  const load = React.useCallback(async (signal) => {
    setSnapshot((previous) => ({ ...previous, loading: true, error: '' }));
    try {
      const data = await api.fetchEvents(projectId, 0, signal, t, 1000, true);
      if (signal?.aborted) return;
      setSnapshot({ loading: false, events: asArray(asObject(data).events), error: '' });
    } catch (reason) {
      if (!signal?.aborted && !isAbortError(reason)) setSnapshot({ loading: false, events: [], error: describeError(reason, t) });
    }
  }, [projectId, t]);
  React.useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const events = asArray(snapshot.events).slice(-1000);
  const ledger = ledgerEntriesOf(events);
  const resolved = events
    .filter((event) => event?.type === 'node/high_review_resolved')
    .slice(-100)
    .reverse()
    .map((event) => ({
      seq: event.seq,
      nodeId: firstString(event.nodeId, event.data?.nodeId),
      decision: firstString(event.data?.decision),
      resolvedBy: firstString(asObject(event.data?.resolvedBy).id, event.data?.resolvedBy, asObject(event.data?.resolvedByActor).id, event.data?.resolvedByRef),
      rationale: firstString(event.data?.rationale),
      reasonCode: firstString(event.data?.reasonCode),
      rule: firstString(asObject(event.data?.rule).name, event.data?.rule),
    }));
  const pending = asArray(nodes)
    .filter((node) => node?.pendingHighReview)
    .map((node) => ({ nodeId: nodeIdOf(node), title: firstString(node?.title), deadlineAt: node.pendingHighReview?.deadlineAt ?? null }));
  const groups = [
    { id: 'open', label: t('ws.audit.ledger.open'), rows: ledger.open },
    { id: 'confirmed', label: t('ws.audit.ledger.confirmed'), rows: ledger.confirmed },
    { id: 'ruled_out', label: t('ws.audit.ledger.ruledOut'), rows: ledger.ruledOut },
  ];
  return h(
    'section',
    { className: 'rl-audit-page', 'data-testid': 'audit-tab' },
    h('header', { className: 'rl-experts-head' },
      h('div', null,
        h('h2', { className: 'rl-page-title' }, t('ws.audit.title')),
        h('p', { className: 'rl-page-subtitle' }, t('ws.audit.hint') + ' ' + t('ws.audit.tail'))),
      h('div', { className: 'rl-experts-stats' },
        h('span', { className: 'rl-chip' }, t('ws.audit.ledger.counts', { open: ledger.open.length, confirmed: ledger.confirmed.length, ruledOut: ledger.ruledOut.length })),
        h(LabButton, { label: snapshot.loading ? t('common.loading') : t('ws.audit.refresh'), variant: 'ghost', disabled: snapshot.loading, onClick: () => void load(undefined) }))),
    snapshot.error !== '' ? h('p', { className: 'rl-error-text', role: 'alert' }, snapshot.error) : null,
    h('section', { className: 'rl-sessions-section' },
      h('h3', { className: 'rl-settings-section-title' }, t('ws.audit.ledger.title')),
      h('p', { className: 'rl-hint' }, t('ws.audit.ledger.hint')),
      ledger.open.length + ledger.confirmed.length + ledger.ruledOut.length === 0
        ? h('p', { className: 'rl-hint' }, t('ws.audit.ledger.empty'))
        : h('div', { className: 'rl-audit-ledger' }, groups.map((group) => h('div', { key: group.id, className: 'rl-audit-ledger-group' },
            h('h4', { className: 'rl-expert-decisions-title' }, group.label + ' · ' + group.rows.length),
            group.rows.length === 0
              ? h('p', { className: 'rl-hint' }, t('ws.audit.ledger.none'))
              : group.rows.map((row) => h('div', { key: row.id, className: 'rl-audit-row' },
                  h('span', { className: 'rl-mono' }, row.id),
                  h('span', { className: 'rl-audit-hypothesis' }, row.hypothesis || '—'),
                  row.nodeId !== '' ? h(LabButton, { label: row.nodeId, variant: 'ghost', onClick: () => onOpenNode(row.nodeId) }) : null,
                  h('span', { className: 'rl-hint' }, row.reason || row.note || ''),
                  h('span', { className: 'rl-hint' }, formatDateTime(row.updatedAt, t)))))))),
    h('section', { className: 'rl-sessions-section' },
      h('h3', { className: 'rl-settings-section-title' }, t('ws.audit.highReview.title')),
      h('p', { className: 'rl-hint' }, t('ws.audit.highReview.hint')),
      pending.length === 0 && resolved.length === 0
        ? h('p', { className: 'rl-hint' }, t('ws.audit.highReview.empty'))
        : h('div', { className: 'rl-audit-table' },
            pending.map((row) => h('div', { key: 'pending:' + row.nodeId, className: 'rl-audit-row' },
              h('span', { className: 'rl-mono' }, row.nodeId),
              h('span', { className: 'rl-chip' }, t('ws.audit.highReview.pending')),
              h('span', null, row.title),
              h('span', { className: 'rl-hint' }, t('ws.audit.highReview.deadline', { at: formatDateTime(row.deadlineAt, t) })),
              h(LabButton, { label: t('ws.audit.openNode'), variant: 'ghost', onClick: () => onOpenNode(row.nodeId) }))),
            resolved.map((row) => h('div', { key: 'resolved:' + row.seq, className: 'rl-audit-row' },
              h('span', { className: 'rl-mono' }, row.nodeId),
              h('span', { className: 'rl-chip' }, row.decision),
              h('span', { className: 'rl-mono' }, row.resolvedBy || '—'),
              h('span', { className: 'rl-audit-hypothesis' }, row.rationale || row.reasonCode || '—'),
              h('span', { className: 'rl-hint' }, row.rule || '#' + row.seq),
              h(LabButton, { label: t('ws.audit.openNode'), variant: 'ghost', onClick: () => onOpenNode(row.nodeId) }))))),
    h('section', { className: 'rl-sessions-section' },
      h('h3', { className: 'rl-settings-section-title' }, t('ws.audit.disputes')),
      h(DisputeTablePanel, { projectId, t })),
  );
}

/**
 * Detached node-detail window.
 *
 * The side inspector is gone: double-clicking a node opens one of these, and
 * several can stay open so two nodes can be compared. The header drags, the
 * corner resizes, the first button minimises to just the title bar.
 */
