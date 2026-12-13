/** One collapsed JSON document (details/summary, no state needed). */
function JsonBlock({ title, value, open }) {
  const text = stringifyPayload(value);
  return h(
    'details',
    { className: 'rl-json', open: open === true || undefined },
    h('summary', null, title),
    h('pre', { className: 'rl-json-pre' }, text === '' ? '—' : text),
  );
}

function rejectedTextsOf(run) {
  const out = [];
  for (const entry of asArray(asObject(run).rejected)) {
    if (typeof entry === 'string') {
      if (entry?.trim()) out.push(entry?.trim());
      continue;
    }
    const reason = firstString(asObject(entry).reason);
    if (reason) out.push(reason);
    else {
      const text = stringifyPayload(entry);
      if (text) out.push(text);
    }
  }
  return out;
}

/** Full run record: analysis, rejected proposals and collapsible JSON payloads. */
function RunDetailView({ state, onBack, onRetry, onOpenSession, t }) {
  if (state.phase === 'loading' || state.phase === 'idle') {
    return h('div', { className: 'rl-modal-body' }, h(LabLoading, { label: t('ws.runs.detail.loading') }));
  }
  if (state.phase === 'error') {
    return h(
      'div',
      { className: 'rl-modal-body' },
      h('p', { className: 'rl-error-text', role: 'alert' }, t('ws.runs.detail.error') + ': ' + state.error),
      h('div', { className: 'rl-form-actions' }, h(LabButton, { label: t('common.retry'), onClick: onRetry })),
    );
  }
  const run = asObject(state.run);
  const role = runRoleOf(run);
  const status = runStatusOf(run);
  const analysis = firstString(run?.analysis);
  const errorText = runErrorTextOf(run);
  const rejected = rejectedTextsOf(run);
  const roleLabel = runRoleLabelOf(role, t);
  const statusLabel = status === 'running' || status === 'completed' || status === 'failed'
    ? t('ws.runs.status.' + status)
    : status;
  const gcSummary = role === 'gc' ? runGcSummaryOf(run) : '';
  const gcRecommendation = role === 'gc' ? runGcRecommendationOf(run) : '';
  return h(
    'div',
    { className: 'rl-modal-body' },
    h(
      'div',
      { className: 'rl-run-head' },
      h('span', { className: 'rl-run-role' }, roleLabel),
      h('span', { className: 'rl-run-status rl-run-status-' + status }, h(StatusDot, { status: status === 'running' ? 'running' : status === 'failed' ? 'failed' : 'completed' }), statusLabel),
      h('span', { className: 'rl-run-meta' }, t('ws.runs.duration', { time: formatDurationBetween(run?.startedAt, run?.endedAt) })),
      runIdOf(run) ? h('span', { className: 'rl-chip rl-chip-mono' }, runIdOf(run)) : null,
    ),
    h('p', { className: 'rl-hint' }, t('ws.experts.backgroundNote')),
    firstString(run?.sessionId) !== '' && typeof onOpenSession === 'function'
      ? h(
          'div',
          { className: 'rl-form-actions' },
          h(LabButton, {
            label: t('ws.experts.openTrajectory'),
            onClick: () => onOpenSession(firstString(run?.sessionId), 'trajectory'),
          }),
          h(LabButton, {
            label: t('ws.experts.openChat'),
            onClick: () => onOpenSession(firstString(run?.sessionId), 'chat'),
          }),
        )
      : null,
    h(LabInfoRow, { label: t('ws.runs.detail.session'), value: firstString(run?.sessionId), mono: true }),
    h(LabInfoRow, { label: t('ws.runs.detail.model'), value: firstString(asObject(run?.model).model, run?.model), mono: true }),
    runLensOf(run) ? h(LabInfoRow, { label: t('ws.runs.lensLabel'), value: runLensOf(run) }) : null,
    runPanelSizeOf(run) !== null ? h(LabInfoRow, { label: t('ws.runs.panelLabel'), value: formatTokenCount(runPanelSizeOf(run)) }) : null,
    runUsageOf(run) !== null ? h(UsageRows, { usage: runUsageOf(run), title: t('ws.usage.title'), t }) : null,
    firstString(run?.stopReason) ? h(LabInfoRow, { label: t('ws.runs.stopReason'), value: firstString(run?.stopReason) }) : null,
    errorText ? h('p', { className: 'rl-run-error', role: 'alert' }, t('ws.runs.detail.errorLabel') + ': ' + errorText) : null,
    analysis ? h('div', { className: 'rl-report-section' }, h('h4', { className: 'rl-report-section-title' }, t('ws.runs.detail.analysis')), h('p', { className: 'rl-text-prewrap' }, analysis)) : null,
    gcSummary ? h('div', { className: 'rl-report-section' }, h('h4', { className: 'rl-report-section-title' }, t('ws.gc.summary')), h('p', { className: 'rl-text-prewrap' }, gcSummary)) : null,
    gcRecommendation ? h('div', { className: 'rl-report-section' }, h('h4', { className: 'rl-report-section-title' }, t('ws.gc.recommendation')), h('p', { className: 'rl-text-prewrap' }, gcRecommendation)) : null,
    rejected.length > 0
      ? h(
          'div',
          { className: 'rl-report-section' },
          h('h4', { className: 'rl-report-section-title' }, t('ws.runs.detail.rejected')),
          h('ul', { className: 'rl-report-list rl-report-blockers' }, rejected.map((item, index) => h('li', { key: index }, item))),
        )
      : null,
    h(JsonBlock, { title: t('ws.runs.detail.input'), value: run?.inputSnapshot }),
    h(JsonBlock, { title: t('ws.runs.detail.output'), value: run?.output }),
    h(
      'div',
      { className: 'rl-form-actions' },
      h(LabButton, { label: t('ws.runs.back'), variant: 'ghost', onClick: onBack }),
      h(LabButton, { label: t('ws.experts.refresh'), onClick: onRetry }),
    ),
  );
}

/** One advisor/scheduler run row; clicking opens the full record. */
function RunRow({ run, onOpen, onOpenSession, t }) {
  const role = runRoleOf(run);
  const status = runStatusOf(run);
  const sessionId = firstString(asObject(run).sessionId);
  const created = idListOf(asObject(run).createdNodeIds).length;
  const started = idListOf(asObject(run).startedNodeIds).length;
  const rejected = asArray(asObject(run).rejected).length;
  const roleLabel = runDisplayRoleLabelOf(run, t);
  const errorText = runErrorTextOf(run);
  const gcSummary = role === 'gc' ? runGcSummaryOf(run) : '';
  const gcRecommendation = role === 'gc' ? runGcRecommendationOf(run) : '';
  const lens = runLensOf(run);
  const panelSize = runPanelSizeOf(run);
  const usage = runUsageOf(run);
  const nativeActions = typeof onOpenSession === 'function' && sessionId !== ''
    ? h(
        'div',
        { className: 'rl-run-row-actions' },
        h(LabButton, {
          label: t('ws.experts.openTrajectory'),
          variant: 'ghost',
          onClick: () => onOpenSession(sessionId, 'trajectory'),
        }),
        h(LabButton, {
          label: t('ws.experts.openChat'),
          variant: 'ghost',
          onClick: () => onOpenSession(sessionId, 'chat'),
        }),
      )
    : null;
  return h(
    'li',
    null,
    h(
      'div',
      { className: 'rl-run-row-wrap' },
    h(
      'button',
      { type: 'button', className: 'rl-run-row rl-run-row-' + status, 'aria-label': t('ws.runs.openDetail'), onClick: onOpen },
      h(
        'span',
        { className: 'rl-run-head' },
        h('span', { className: 'rl-run-role' }, roleLabel),
        h(
          'span',
          { className: 'rl-run-status rl-run-status-' + status },
          h(StatusDot, { status: status === 'running' ? 'running' : status === 'failed' ? 'failed' : 'completed' }),
          t('ws.runs.status.' + status),
        ),
        h('span', { className: 'rl-run-meta' }, t('ws.runs.duration', { time: formatDurationBetween(run?.startedAt, run?.endedAt) })),
      ),
      h(
        'span',
        { className: 'rl-run-chips' },
        h('span', { className: 'rl-chip' }, t('ws.runs.created', { count: created })),
        h('span', { className: 'rl-chip' }, t('ws.runs.started', { count: started })),
        rejected > 0 ? h('span', { className: 'rl-chip' }, t('ws.runs.rejected', { count: rejected })) : null,
        lens ? h('span', { className: 'rl-chip rl-chip-merge' }, t('ws.runs.lens', { lens })) : null,
        panelSize !== null ? h('span', { className: 'rl-chip' }, t('ws.runs.panel', { count: panelSize })) : null,
        usage !== null ? h('span', { className: 'rl-chip rl-chip-usage' }, t('ws.usage.chip', { count: formatTokenCount(usageTotalOf(usage)) })) : null,
        firstString(run?.stopReason) ? h('span', { className: 'rl-chip' }, t('ws.runs.stopReason') + ': ' + firstString(run?.stopReason)) : null,
      ),
      errorText ? h('p', { className: 'rl-run-error' }, errorText) : null,
      gcRecommendation ? h('p', { className: 'rl-run-meta' }, t('ws.gc.recommendation') + ': ' + gcRecommendation) : null,
      gcSummary ? h('p', { className: 'rl-run-meta' }, t('ws.gc.summary') + ': ' + gcSummary) : null,
    ),
    nativeActions,
    ),
  );
}

/** One cycle row with trigger, counts, skipped stages and errors. */
function CycleRow({ cycle, t }) {
  const record = asObject(cycle);
  const created = idListOf(record?.createdNodeIds).length;
  const started = idListOf(record?.startedNodeIds).length;
  const skipped = asArray(record?.skipped);
  const errors = stringListOf(record?.errors);
  return h(
    'li',
    null,
    h(
      'div',
      { className: 'rl-cycle-row' },
      h(
        'span',
        { className: 'rl-run-head' },
        h('span', { className: 'rl-run-role' }, firstString(record?.trigger) || t('ws.runs.tab.cycles')),
        h('span', { className: 'rl-run-meta' }, t('ws.runs.duration', { time: formatDurationBetween(record?.startedAt, record?.endedAt) })),
        firstString(record?.id) ? h('span', { className: 'rl-chip rl-chip-mono' }, firstString(record?.id)) : null,
      ),
      h(
        'span',
        { className: 'rl-run-chips' },
        h('span', { className: 'rl-chip' }, t('ws.runs.created', { count: created })),
        h('span', { className: 'rl-chip' }, t('ws.runs.started', { count: started })),
        skipped.length > 0 ? h('span', { className: 'rl-chip' }, t('ws.runs.skipped', { count: skipped.length })) : null,
        errors.length > 0 ? h('span', { className: 'rl-chip' }, t('ws.runs.errors', { count: errors.length })) : null,
      ),
      skipped.length > 0
        ? h(
            'span',
            { className: 'rl-run-meta' },
            skipped.map((entry, index) => {
              const item = asObject(entry);
              const stage = firstString(item?.stage);
              const reason = firstString(item?.reason);
              return (stage || reason) ? (index > 0 ? ' · ' : '') + [stage, reason].filter((part) => part !== '').join(': ') : '';
            }),
          )
        : null,
      errors.length > 0 ? h('p', { className: 'rl-run-error' }, errors.join(' · ')) : null,
    ),
  );
}

/** Runs/cycles panel: list + detail; polls `/runs` every 2s while mounted. */
function RunsPanel({ projectId, initialRunId, onClose, runsState, onRetryRuns, onOpenSession, t }) {
  const source = asObject(runsState);
  const state = {
    phase: firstString(source.phase) || 'ready',
    runs: asArray(source.runs),
    cycles: asArray(source.cycles),
    error: source.error ?? null,
  };
  const retry = typeof onRetryRuns === 'function' ? onRetryRuns : () => {};
  const [tab, setTab] = React.useState('runs');
  const [selectedRunId, setSelectedRunId] = React.useState(
    typeof initialRunId === 'string' && initialRunId.length > 0 ? initialRunId : null,
  );
  const detail = useRunDetail(projectId, selectedRunId, t);
  const canOpenSession = typeof onOpenSession === 'function';

  let listBody;
  if (state.phase === 'loading') {
    listBody = h(LabLoading, { label: t('ws.runs.loading') });
  } else if (state.phase === 'error') {
    listBody = h(
      'div',
      { className: 'rl-field' },
      h('p', { className: 'rl-error-text', role: 'alert' }, t('ws.runs.error') + ': ' + state.error),
      h(LabButton, { label: t('common.retry'), onClick: retry }),
    );
  } else if (tab === 'runs') {
    listBody = state.runs.length === 0
      ? h('p', { className: 'rl-transcript-empty' }, t('ws.runs.empty'))
      : h(
          'ul',
          { className: 'rl-run-list' },
          state.runs.map((run, index) =>
            h(RunRow, {
              key: runIdOf(run) || 'run-' + index,
              run,
              onOpen: () => setSelectedRunId(runIdOf(run)),
              onOpenSession: canOpenSession ? onOpenSession : null,
              t,
            })),
        );
  } else {
    listBody = state.cycles.length === 0
      ? h('p', { className: 'rl-transcript-empty' }, t('ws.runs.empty'))
      : h(
          'ul',
          { className: 'rl-run-list' },
          state.cycles.map((cycle, index) => h(CycleRow, { key: firstString(asObject(cycle).id) || 'cycle-' + index, cycle, t })),
        );
  }

  return h(
    'div',
    { className: 'rl-overlay-layer' },
    h(
      'div',
      { className: 'rl-modal rl-modal-wide', role: 'dialog', 'aria-label': t('ws.runs.title') },
      h(
        'div',
        { className: 'rl-modal-head' },
        h('h2', { className: 'rl-modal-title' }, selectedRunId === null ? t('ws.runs.title') : t('ws.runs.detail')),
        h('span', { className: 'rl-card-meta' }, t('ws.runs.count', { runs: state.runs.length, cycles: state.cycles.length })),
        h(LabButton, { label: '✕', variant: 'ghost', title: t('ws.runs.close'), onClick: onClose }),
      ),
      selectedRunId !== null
        ? h(RunDetailView, {
            state: detail.state,
            onBack: () => setSelectedRunId(null),
            onRetry: detail.retry,
            onOpenSession: canOpenSession ? onOpenSession : null,
            t,
          })
        : h(
            'div',
            { className: 'rl-modal-body' },
            state.error !== null
              ? h(
                  'div',
                  { className: 'rl-transcript-error', role: 'alert' },
                  h('span', { className: 'rl-error-text' }, state.error),
                  h(LabButton, { label: t('common.retry'), variant: 'ghost', onClick: retry }),
                )
              : null,
            h(
              'div',
              { className: 'rl-tabs', role: 'tablist' },
              h(
                'button',
                { type: 'button', className: 'rl-tab' + (tab === 'runs' ? ' rl-tab-active' : ''), 'aria-selected': tab === 'runs', onClick: () => setTab('runs') },
                t('ws.runs.tab.runs'),
              ),
              h(
                'button',
                { type: 'button', className: 'rl-tab' + (tab === 'cycles' ? ' rl-tab-active' : ''), 'aria-selected': tab === 'cycles', onClick: () => setTab('cycles') },
                t('ws.runs.tab.cycles'),
              ),
            ),
            listBody,
          ),
    ),
  );
}

/** Successor dialog: creates one planned child from the parent HEAD and seals it. */
