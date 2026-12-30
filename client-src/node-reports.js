/** In-app preview of the lineage report (no download needed). */
function LineageModal({ open, report, geometry, onGeometry, onClose, onDownload, busy, t }) {
  const reportText = open === true && report !== null ? report.text : '';
  const content = React.useMemo(() => (reportText ? renderMarkdownBlocks(reportText) : null), [reportText]);
  if (open !== true || report === null) return null;
  const box = geometry !== null && typeof geometry === 'object'
    ? geometry
    : { x: 220, y: 96, w: 720, h: 560 };
  return h(FloatWindow, {
    geometry: box,
    zIndex: box.z ?? 34,
    title: t('ws.lineage.previewTitle', { id: report.id }),
    meta: t('ws.lineage.counts', report.counts),
    t,
    testId: 'lineage-modal',
    modifier: 'rl-lineage-window',
    onGeometry,
    onClose,
    footer: h(
      'div',
      { className: 'rl-form-actions' },
      h(LabButton, {
        label: busy ? t('ws.lineage.busy') : t('ws.lineage.download'),
        variant: 'ghost',
        disabled: busy,
        onClick: onDownload,
      }),
    ),
  }, h('div', { className: 'rl-md' }, content));
}

/**
 * Tags of one node: namespaced, editable inline. `key=value` adds a tag; the ✕
 * removes the whole key. Prefixes must be registered (user:, agent:, topic: …).
 */
function NodeTags({ projectId, nodeId, t }) {
  const [state, setState] = React.useState({ phase: 'loading', rows: [] });
  const [draft, setDraft] = React.useState('');
  const [error, setError] = React.useState('');
  const [pendingRemove, setPendingRemove] = React.useState(null);
  const reload = React.useCallback(async (signal) => {
    try {
      const data = await api.fetchAttributes(projectId, 'node', nodeId, signal, t);
      setState({ phase: 'ready', rows: asArray(asObject(data).attributes) });
    } catch (reason) {
      if (isAbortError(reason)) return;
      setState({ phase: 'ready', rows: [] });
    }
  }, [projectId, nodeId, t]);
  React.useEffect(() => {
    const controller = new AbortController();
    void reload(controller.signal);
    return () => controller.abort();
  }, [reload]);
  const add = async () => {
    const text = draft.trim();
    if (text === '') return;
    const at = text.indexOf('=');
    const key = (at >= 0 ? text.slice(0, at) : text).trim();
    const value = at >= 0 ? text.slice(at + 1).trim() : 'true';
    if (key === '') return;
    setError('');
    try {
      await api.command({ type: 'attribute.set', projectId, subjectType: 'node', subjectId: nodeId, key, value }, undefined, t);
      setDraft('');
      void reload();
    } catch (reason) {
      setError(describeError(reason, t));
    }
  };
  const remove = async (key) => {
    setError('');
    try {
      await api.command({ type: 'attribute.remove', projectId, subjectType: 'node', subjectId: nodeId, key }, undefined, t);
      void reload();
    } catch (reason) {
      setError(describeError(reason, t));
    }
  };
  return h(
    'div',
    { className: 'rl-node-tags', 'data-testid': 'node-tags' },
    // Keyed children: without keys the input is remounted whenever the chip list
    // grows, which drops focus and loses the in-flight value.
    h('span', { key: 'label', className: 'rl-node-tags-label' }, t('ws.tags.title')),
    h('span', { key: 'chips', className: 'rl-node-tags-chips' },
      state.rows.map((row) => h('span', { key: 'tag-' + row.key, className: 'rl-node-tag' + (pendingRemove === row.key ? ' rl-node-tag-confirm' : '') },
        h('span', { className: 'rl-node-tag-text' }, row.key + (asArray(row.values).length > 0 ? '=' + asArray(row.values).join(',') : '')),
        pendingRemove === row.key
          ? h('span', { className: 'rl-node-tag-confirm-actions' },
              h('button', { type: 'button', className: 'rl-row-confirm-danger', onClick: () => { setPendingRemove(null); void remove(row.key); } }, t('ws.confirm.remove')),
              h('button', { type: 'button', className: 'rl-row-confirm-cancel', onClick: () => setPendingRemove(null) }, t('ws.confirm.cancel')))
          : h('button', { type: 'button', className: 'rl-node-tag-remove', title: t('ws.tags.remove'), onClick: () => setPendingRemove(row.key) }, '×')))),
    h('input', {
      key: 'input',
      className: 'rl-node-tag-input',
      value: draft,
      placeholder: t('ws.tags.placeholder'),
      'aria-label': t('ws.tags.placeholder'),
      onInput: (event) => setDraft(event.target.value),
      onChange: (event) => setDraft(event.target.value),
      onKeyDown: (event) => { if (event.key === 'Enter') { event.preventDefault(); void add(); } },
    }),
    h('button', { key: 'add', type: 'button', className: 'rl-link-btn', onClick: () => { void add(); } }, t('ws.tags.add')),
    error === '' ? null : h('span', { key: 'error', className: 'rl-error-text' }, error),
  );
}

/** Structured NodeReport card: summary, blockers, metrics and lists. */
function ReportCard({ report, t }) {
  const record = asObject(report);
  const success = record?.success === true;
  const summary = firstString(record?.summary);
  const metrics = asArray(record?.metrics).filter((metric) => metric !== null && typeof metric === 'object');
  const section = (title, items, extraClass) => {
    if (items.length === 0) return null;
    return h(
      'div',
      { className: 'rl-report-section' },
      h('h4', { className: 'rl-report-section-title' }, title),
      h(
        'ul',
        { className: 'rl-report-list' + (extraClass === undefined ? '' : ' ' + extraClass) },
        items.map((item, index) => h('li', { key: index }, item)),
      ),
    );
  };
  return h(
    'div',
    { className: 'rl-report' },
    h(
      'span',
      { className: 'rl-report-status ' + (success ? 'rl-report-status-ok' : 'rl-report-status-bad') },
      success ? t('ws.report.success') : t('ws.report.failed'),
    ),
    summary ? h('p', { className: 'rl-report-summary' }, summary) : null,
    section(t('ws.report.blockers'), stringListOf(record?.blockers), 'rl-report-blockers'),
    metrics.length > 0
      ? h(
          'div',
          { className: 'rl-report-section' },
          h('h4', { className: 'rl-report-section-title' }, t('ws.report.metrics')),
          h(
            'table',
            { className: 'rl-metrics' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                h('th', null, t('ws.report.metricName')),
                h('th', null, t('ws.report.metricValue')),
              ),
            ),
            h(
              'tbody',
              null,
              metrics.map((metric, index) => {
                const entry = asObject(metric);
                const value = firstString(String(asObject(entry).value === undefined ? '' : entry?.value));
                const unit = firstString(entry?.unit);
                return h(
                  'tr',
                  { key: index },
                  h('td', null, firstString(entry?.name) || '—'),
                  h('td', null, value === '' ? '—' : unit ? value + ' ' + unit : value),
                );
              }),
            ),
          ),
        )
      : null,
    section(t('ws.report.changes'), stringListOf(record?.changes)),
    section(t('ws.report.reproduce'), stringListOf(record?.reproduce)),
    section(t('ws.report.next'), stringListOf(record?.next)),
    section(t('ws.report.risks'), stringListOf(record?.risks)),
  );
}

/** Deterministic termination record (timeout/cancel/failure reaper output). */
function TerminationPanel({ termination, t, onOpenRun }) {
  const record = asObject(termination);
  const kind = firstString(record?.kind);
  const kindLabel = ['timeout', 'cancel', 'failure'].indexOf(kind) >= 0
    ? t('ws.termination.kind.' + kind)
    : (kind || t('common.unknown'));
  const pids = asArray(record?.killedPids).map((pid) => String(pid));
  const jobs = asArray(record?.killedJobs).map((job) => String(job));
  const leftover = stringListOf(record?.leftover);
  const flag = (value) => {
    if (value === true) return t('ws.termination.yes');
    if (value === false) return t('ws.termination.no');
    return t('common.unknown');
  };
  return h(
    'div',
    { className: 'rl-termination' },
    h('p', { className: 'rl-termination-title' }, kindLabel),
    finiteNumber(record?.killedAt) !== null
      ? h(LabInfoRow, { label: t('ws.termination.killedAt'), value: formatDateTime(record?.killedAt, t) })
      : null,
    h(LabInfoRow, { label: t('ws.termination.pids'), value: pids.length > 0 ? pids.join(', ') : '—' }),
    h(LabInfoRow, { label: t('ws.termination.jobs'), value: jobs.length > 0 ? jobs.join(', ') : '—' }),
    record?.gpuFreed !== undefined
      ? h(LabInfoRow, { label: t('ws.termination.gpuFreed'), value: flag(record?.gpuFreed) })
      : null,
    record?.verifiedClean !== undefined
      ? h(LabInfoRow, { label: t('ws.termination.verifiedClean'), value: flag(record?.verifiedClean) })
      : null,
    leftover.length > 0
      ? h(
          'div',
          { className: 'rl-report-section' },
          h('h4', { className: 'rl-report-section-title' }, t('ws.termination.leftover')),
          h(
            'ul',
            { className: 'rl-report-list rl-report-blockers' },
            leftover.map((item, index) => h('li', { key: index }, item)),
          ),
        )
      : null,
    record?.gcPostmortem !== null && typeof record?.gcPostmortem === 'object'
      ? h(GcPanel, {
          postmortem: record?.gcPostmortem,
          gcRunId: firstString(record?.gcRunId),
          onOpenRun,
          t,
        })
      : null,
  );
}

/** Follow-up conversation summaries appended by `node?.message` rounds. */
function FollowUpsList({ followUps, t }) {
  return h(
    'div',
    { className: 'rl-followups' },
    followUps.map((entry, index) => {
      const record = asObject(entry);
      const head = firstString(record?.headCommit);
      const user = firstString(record?.user);
      const assistant = firstString(record?.assistant);
      return h(
        'div',
        { key: index, className: 'rl-followup' },
        h(
          'div',
          { className: 'rl-followup-head' },
          h('span', null, formatDateTime(record?.at, t)),
          head ? h('span', { className: 'rl-chip rl-chip-mono' }, shortCommit(head)) : null,
        ),
        user ? h('p', { className: 'rl-followup-user' }, user) : null,
        assistant ? h('p', { className: 'rl-followup-assistant' }, assistant) : null,
      );
    }),
  );
}

/** Stable identity of one transcript row (seq may repeat within a step). */
function transcriptRowKey(row) {
  const record = asObject(row);
  try {
    return JSON.stringify([
      record?.seq,
      record?.kind,
      record?.at,
      record?.name,
      record?.text,
      record?.args,
      record?.result,
      record?.error,
    ]);
  } catch (error) {
    reportClientFault('report.serialize', error);
    return String(record?.seq) + ':' + String(record?.kind);
  }
}
function transcriptKeyOf(row, index) {
  const seq = finiteNumber(asObject(row).seq);
  return seq === null ? 'transcript-row-' + index : 'transcript-row-' + seq;
}
function rowKindOf(row) {
  const kind = firstString(asObject(row).kind, asObject(row).type).toLowerCase();
  if (kind === 'user' || kind === 'assistant' || kind === 'tool' || kind === 'reasoning') return kind;
  if (kind === 'tool-result' || kind === 'tool_result' || kind === 'toolresult') return 'tool-result';
  return 'assistant';
}
function rowTextOf(row) {
  const record = asObject(row);
  return firstString(record?.text, record?.content, record?.message);
}
function stringifyPayload(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch (error) {
    reportClientFault('report.format', error);
    return String(value);
  }
}
