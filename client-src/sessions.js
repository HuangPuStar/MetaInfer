/** DSH-native session/trajectory controls for one node (read-only history). */
function NativeSessionPanel({ node, onOpenSession, onOpenFiles, t }) {
  const sessionId = nodeSessionIdOf(node);
  const attempts = nodeAttemptsOf(node).filter((attempt) => attemptSessionIdOf(attempt) !== '');
  return h(
    'div',
    { className: 'rl-section' },
    h('h3', { className: 'rl-section-title' }, t('ws.native.title')),
    h('p', { className: 'rl-hint' }, t('ws.native.hint')),
    h('p', { className: 'rl-hint' }, t('ws.files.openHint')),
    sessionId !== ''
      ? h(LabInfoRow, { label: t('ws.native.sessionId'), value: sessionId, mono: true })
      : h('p', { className: 'rl-hint' }, t('ws.native.noSession')),
    h(
      'div',
      { className: 'rl-files-actions' },
      h(LabButton, {
        className: 'rl-files-button',
        label: t('ws.files.open'),
        onClick: () => onOpenFiles(),
      }),
    ),
    h(
      'div',
      { className: 'rl-form-actions' },
      sessionId !== ''
        ? h(LabButton, { label: t('ws.native.trajectory'), onClick: () => onOpenSession(sessionId, 'trajectory') })
        : null,
      sessionId !== ''
        ? h(LabButton, { label: t('ws.native.chat'), onClick: () => onOpenSession(sessionId, 'chat') })
        : null,
    ),
    attempts.length > 0
      ? h(
          'div',
          { className: 'rl-report-section' },
          h('h4', { className: 'rl-report-section-title' }, t('ws.native.attempts')),
          attempts.map((attempt, index) => h(
            'div',
            { key: String(numberOr(attempt.index, index + 1)), className: 'rl-native-attempt' },
            h(
              'span',
              { className: 'rl-hint' },
              t('ws.native.attemptOpen', { index: numberOr(attempt.index, index + 1) })
                + (modelLabelOf(attempt.model) !== '' ? ' · ' + modelLabelOf(attempt.model) : ''),
            ),
            h(LabButton, {
              label: t('ws.native.openTrajectoryShort'),
              onClick: () => onOpenSession(attemptSessionIdOf(attempt), 'trajectory'),
            }),
            h(LabButton, {
              label: t('ws.native.openChatShort'),
              onClick: () => onOpenSession(attemptSessionIdOf(attempt), 'chat'),
            }),
          )),
        )
      : h('p', { className: 'rl-hint' }, t('ws.native.noAttempts')),
    h('p', { className: 'rl-hint' }, t('ws.native.devHint')),
  );
}

/** Follow-up composer: sends node?.message; history stays in the native DSH view. */
function ContinueDialog({ node, nodes, resources, onClose, onSend, t }) {
  const [draft, setDraft] = React.useState('');
  const [sending, setSending] = React.useState(false);
  const [error, setError] = React.useState('');
  const [success, setSuccess] = React.useState(false);
  const canContinue = nodeCanContinueOf(node, nodes);
  const isMerge = nodeIsMergeOf(node);
  const needs = nodeNeedsEntries(node);
  const free = freeResourcesOf(resources);
  const needsText = needsSummaryOf(nodeNeedsOf(node));
  const freeText = needs.map((entry) => entry?.key + '×' + numberOr(free[entry?.key], 0)).join(', ');
  const insufficient = needs.some((entry) => numberOr(free[entry?.key], 0) < entry?.amount);
  const send = async () => {
    if (!canContinue || sending) return;
    const text = draft.trim();
    if (text === '') return;
    setSending(true);
    setError('');
    setSuccess(false);
    const result = await onSend(text);
    setSending(false);
    if (result !== null && result !== undefined && result?.ok === true) {
      setDraft('');
      setSuccess(true);
    } else {
      setError(result && result?.error ? result?.error : t('ws.native.continueError'));
    }
  };
  return h(
    'div',
    { className: 'rl-overlay-layer rl-overlay-layer-top' },
    h(
      'div',
      { className: 'rl-modal rl-modal-narrow', role: 'dialog', 'aria-label': t('ws.native.continueTitle') },
      h(
        'div',
        { className: 'rl-modal-head' },
        h('h2', { className: 'rl-modal-title' }, t('ws.native.continueTitle') + ' · ' + nodeTitleOf(node, t)),
        h(LabButton, { label: '✕', variant: 'ghost', title: t('ws.native.continueClose'), onClick: onClose }),
      ),
      h(
        'div',
        { className: 'rl-modal-body' },
        h('p', { className: 'rl-modal-note' }, t('ws.native.continueHint')),
        isMerge ? h('p', { className: 'rl-hint' }, t('ws.native.runningMerge')) : null,
        h('p', { className: 'rl-hint' }, t('ws.native.devHint')),
        needs.length > 0
          ? h(
              'p',
              { className: 'rl-hint' + (insufficient ? ' rl-drawer-foot-warn' : '') },
              insufficient
                ? t('ws.native.continueInsufficient', { needs: needsText, free: freeText })
                : t('ws.native.continueNeeds', { needs: needsText, free: freeText }),
            )
          : null,
        canContinue
          ? h(LabTextarea, {
              value: draft,
              rows: 3,
              disabled: sending,
              ariaLabel: t('ws.native.continuePlaceholder'),
              placeholder: t('ws.native.continuePlaceholder'),
              onChange: (event) => {
                setDraft(event?.target.value);
                setError('');
                setSuccess(false);
              },
              onKeyDown: (event) => {
                if (event?.key === 'Enter' && (event?.metaKey === true || event?.ctrlKey === true)) {
                  event?.preventDefault();
                  void send();
                }
              },
            })
          : h('p', { className: 'rl-hint' }, t('ws.native.continueDisabled')),
        error !== '' ? h('p', { className: 'rl-error-text', role: 'alert' }, t('ws.native.continueError') + ': ' + error) : null,
        success ? h('p', { className: 'rl-config-success', role: 'status' }, t('ws.native.continueSuccess')) : null,
      ),
      h(
        'div',
        { className: 'rl-modal-foot' },
        h(LabButton, { label: t('ws.native.continueClose'), variant: 'ghost', onClick: onClose }),
        h(LabButton, {
          label: sending ? t('ws.native.continueSending') : t('ws.native.continueSend'),
          variant: 'primary',
          disabled: !canContinue || sending || draft.trim().length === 0,
          onClick: send,
        }),
      ),
    ),
  );
}

/** Human-readable summary of one streamed execution event. */
function executionEventText(event) {
  const data = asObject(event?.data);
  const type = firstString(event?.type);
  if (type === 'run/started') {
    return 'run/started · ' + firstString(data?.profile) + ' · ' + firstString(data?.driver) + (data?.model ? ' · ' + firstString(data?.model) : '');
  }
  if (type === 'run/completed') return 'run/completed' + (data?.threadId ? ' · thread ' + firstString(data?.threadId) : '');
  if (type === 'run/failed') return 'run/failed · ' + firstString(data?.message);
  if (type === 'run/cancelled') return 'run/cancelled';
  const item = asObject(data?.item);
  const itemType = firstString(item?.type);
  if (itemType === 'command_execution') {
    return 'command · ' + firstString(item?.command) + (item?.aggregated_output ? '\n' + firstString(item?.aggregated_output).slice(0, 4000) : '');
  }
  if (itemType === 'agent_message') return 'agent · ' + firstString(item?.text);
  if (itemType === 'reasoning') return 'reasoning · ' + firstString(item?.text);
  if (itemType === 'file_change') {
    const changes = asArray(item?.changes).map((change) => firstString(asObject(change).path)).filter(Boolean);
    return 'file_change · ' + changes.join(', ');
  }
  if (itemType === 'mcp_tool_call') return 'mcp · ' + firstString(item?.server) + '/' + firstString(item?.tool);
  if (itemType === 'web_search') return 'web_search · ' + firstString(item?.query);
  if (itemType === 'todo_list') return 'todo_list · ' + asArray(item?.items).length + ' items';
  if (itemType === 'error') return 'error · ' + firstString(item?.message);
  try { return type + ' · ' + JSON.stringify(data).slice(0, 1200); } catch (error) { reportClientFault('sessions.preview', error); return type; }
}

/**
 * DAG node -> profiling traces (issue #94 follow-up).
 *
 * The inspector lists the trace files this node's worktree produced and lets
 * the operator open one, or several at once for the comparison table. Opening
 * is a window event so this panel stays decoupled from the tab plumbing; the
 * Workspace switches to the Profiler tab and forwards the paths.
 */
function NodeTraceSection({ projectId: explicitProjectId, node, t }) {
  const projectId = firstString(explicitProjectId, node?.projectId);
  const nodeId = firstString(node?.id);
  const [state, setState] = React.useState({ nodeId: '', rows: [], busy: false, error: '' });
  const [picked, setPicked] = React.useState([]);
  React.useEffect(() => {
    if (projectId === '' || nodeId === '') return undefined;
    let cancelled = false;
    setState({ nodeId, rows: [], busy: true, error: '' });
    setPicked([]);
    (async () => {
      try {
        const data = await api.fetchTraceCandidates(projectId, nodeId, t);
        if (cancelled) return;
        setState({ nodeId, rows: asArray(asObject(data).candidates), busy: false, error: '' });
      } catch (reason) {
        if (cancelled) return;
        setState({ nodeId, rows: [], busy: false, error: describeError(reason, t) });
      }
    })();
    return () => { cancelled = true; };
  }, [projectId, nodeId, t]);

  const openTraces = (relPaths) => {
    const paths = asArray(relPaths).map((value) => firstString(value)).filter((value) => value !== '');
    if (paths.length === 0 || typeof window === 'undefined') return;
    // CustomEvent is not a Node global; take it from the window the panel runs in.
    const Ctor = typeof window.CustomEvent === 'function' ? window.CustomEvent : null;
    if (Ctor === null) return;
    window.dispatchEvent(new Ctor('metainfer:open-trace', {
      detail: { projectId, nodeId, relPaths: paths, at: Date.now() },
    }));
  };

  const rows = state.rows;
  return h('div', { className: 'rl-section rl-node-traces', 'data-testid': 'node-traces' },
    h('h3', { className: 'rl-section-title' }, t('ws.nodeTrace.title')),
    h('p', { className: 'rl-hint' }, t('ws.nodeTrace.hint')),
    state.busy === true ? h(LabLoading, { label: t('ws.nodeTrace.scanning') }) : null,
    state.error !== '' ? h('p', { className: 'rl-error-text', role: 'alert' }, state.error) : null,
    state.busy !== true && state.error === '' && rows.length === 0
      ? h('p', { className: 'rl-hint' }, t('ws.nodeTrace.empty'))
      : null,
    rows.length === 0 ? null : h('div', { className: 'rl-node-traces-list' },
      rows.map((row) => {
        const entry = asObject(row);
        const relPath = firstString(entry.relPath);
        const checked = picked.indexOf(relPath) >= 0;
        return h('label', { key: 'node-trace-' + relPath, className: 'rl-trace-candidate' + (checked ? ' rl-trace-candidate-on' : '') },
          h('input', {
            type: 'checkbox',
            checked,
            'aria-label': relPath,
            onChange: () => setPicked((previous) => (previous.indexOf(relPath) >= 0
              ? previous.filter((value) => value !== relPath)
              : [...previous, relPath])),
          }),
          h('span', { className: 'rl-trace-candidate-name', title: relPath }, relPath),
          h('span', { className: 'rl-trace-kmeta' }, formatTraceBytes(numberOr(entry.size, 0))));
      })),
    rows.length === 0 ? null : h('div', { className: 'rl-node-traces-actions' },
      h(LabButton, {
        label: t('ws.nodeTrace.open'),
        onClick: () => openTraces(picked.length > 0 ? picked : [firstString(asObject(rows[0]).relPath)]),
      }),
      h(LabButton, {
        label: t('ws.nodeTrace.compare'),
        variant: 'primary',
        disabled: picked.length < 2,
        onClick: () => openTraces(picked),
      })));
}

/** Live/persisted trace of one external execution run. */
function ExecutionTraceSection({ projectId: explicitProjectId, node, t }) {
  const projectId = firstString(explicitProjectId, node?.projectId);
  const run = asObject(node?.executionRun);
  const runId = firstString(run?.runId);
  const [events, setEvents] = React.useState([]);
  const [running, setRunning] = React.useState(run?.status === 'running');
  const [error, setError] = React.useState('');
  React.useEffect(() => {
    if (runId === '' || projectId === '') return undefined;
    setEvents([]);
    setRunning(run?.status === 'running');
    setError('');
    let cancelled = false;
    let after = 0;
    let timer = null;
    const tick = async () => {
      try {
        const data = await api.fetchExecution(projectId, node?.id, after, undefined, t);
        if (cancelled) return;
        after = Number.isFinite(Number(data?.next)) ? Number(data?.next) : after;
        const incoming = asArray(data?.events);
        if (incoming.length > 0) setEvents((previous) => [...previous, ...incoming].slice(-300));
        setRunning(data?.running === true);
        setError('');
        if (data?.running === true) timer = setTimeout(tick, 1200);
      } catch (reason) {
        if (cancelled) return;
        setError(describeError(reason, t));
      }
    };
    void tick();
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [runId, projectId, node?.id, t]);
  if (runId === '') return null;
  return h(
    'div',
    { className: 'rl-section' },
    h('h3', { className: 'rl-section-title' }, t('ws.execution.title')),
    h('p', { className: 'rl-hint' }, t('ws.execution.hint')),
    h(LabInfoRow, { label: t('ws.execution.profile'), value: firstString(run?.profile) || '—', mono: true }),
    h(LabInfoRow, { label: t('ws.execution.driver'), value: firstString(run?.driver) || '—', mono: true }),
    h(LabInfoRow, { label: t('ws.execution.model'), value: firstString(run?.model) || 'native', mono: true }),
    h('span', { className: 'rl-chip' }, running ? t('ws.execution.running') : t('ws.execution.done')),
    error !== '' ? h('p', { className: 'rl-error-text', role: 'alert' }, t('ws.execution.error') + ': ' + error) : null,
    events.length === 0
      ? h('p', { className: 'rl-hint' }, running ? t('ws.execution.noEvents') : t('ws.execution.empty'))
      : h(
          'div',
          { className: 'rl-execution-events' },
          events.map((event) => h(
            'div',
            { key: String(event?.seq), className: 'rl-execution-event' },
            h('span', { className: 'rl-execution-seq' }, '#' + String(event?.seq)),
            h('span', { className: 'rl-execution-type' }, firstString(event?.type)),
            h('pre', { className: 'rl-execution-text' }, executionEventText(event)),
          )),
        ),
  );
}

/** Project-level dashboard: natural-language spec plus scheduled/generated metrics. */
