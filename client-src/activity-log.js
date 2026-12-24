/** Bottom activity log fed by `/events`; clickable rows select their node. */
function ActivityLog({ events, onSelectNode, onOpenRun, t }) {
  const [expanded, setExpanded] = React.useState(true);
  const listRef = React.useRef(null);
  const followRef = React.useRef(true);
  const latest = events.length > 0 ? events[events.length - 1] : null;

  React.useEffect(() => {
    const list = listRef.current;
    if (list && followRef.current) list.scrollTop = list.scrollHeight;
  }, [events]);

  const onScroll = () => {
    const list = listRef.current;
    if (!list) return;
    followRef.current = list.scrollHeight - list.scrollTop - list.clientHeight < 24;
  };

  return h(
    'section',
    { className: 'rl-log', 'aria-label': t('ws.log.title') },
    h(
      'div',
      { className: 'rl-log-head' },
      h(
        'button',
        {
          type: 'button',
          className: 'rl-log-toggle',
          'aria-expanded': expanded,
          onClick: () => setExpanded((value) => !value),
        },
        (expanded ? '▾ ' : '▸ ') + t('ws.log.title'),
      ),
      h('span', { className: 'rl-card-meta' }, t('ws.log.count', { count: events.length })),
      !expanded && latest !== null ? h('span', { className: 'rl-log-latest' }, eventSummary(latest, t)) : null,
    ),
    expanded
      ? events.length === 0
        ? h('p', { className: 'rl-log-empty' }, t('ws.log.empty'))
        : h(
            'ul',
            { className: 'rl-log-list', ref: listRef, onScroll },
            events.map((event, index) =>
              h(ActivityLogRow, { key: eventKeyOf(event, index), event, onSelectNode, onOpenRun, t })),
          )
      : null,
  );
}

function eventKeyOf(event, index) {
  const seq = finiteNumber(asObject(event).seq);
  return seq === null ? 'event-' + index : 'event-' + seq;
}
function eventLabelOf(event, t) {
  const type = firstString(asObject(event).type, asObject(event).kind);
  if (!type) return t('common.unknown');
  const localeKey = EVENT_LABEL_KEYS[type];
  return localeKey === undefined ? type : t(localeKey);
}
function eventDetailOf(event) {
  const data = asObject(asObject(event).data);
  const candidates = ['message', 'summary', 'title', 'reason', 'detail'];
  for (const key of candidates) {
    const value = data[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}
function eventSummary(event, t) {
  const record = asObject(event);
  const node = firstString(record?.nodeId);
  return formatClock(record?.at, t) + ' · ' + eventLabelOf(event, t) + (node ? ' · ' + node : '');
}
function ActivityLogRow({ event, onSelectNode, onOpenRun, t }) {
  const record = asObject(event);
  const data = asObject(record?.data);
  const nodeId = firstString(record?.nodeId, record?.node);
  const runId = firstString(data?.runId, record?.runId);
  const cycleId = firstString(data?.cycleId, record?.cycleId);
  const content = [
    h('span', { key: 'time', className: 'rl-log-time' }, formatClock(record?.at, t)),
    h('span', { key: 'type', className: 'rl-log-type' }, eventLabelOf(event, t) + (nodeId ? ' · ' + nodeId : '')),
    h('span', { key: 'detail', className: 'rl-log-detail' }, eventDetailOf(event)),
  ];
  if (nodeId) {
    return h(
      'li',
      { className: 'rl-log-list-item' },
      h('button', { type: 'button', className: 'rl-log-row-btn', onClick: () => onSelectNode(nodeId) }, content),
    );
  }
  if (runId || cycleId) {
    return h(
      'li',
      { className: 'rl-log-list-item' },
      h(
        'button',
        {
          type: 'button',
          className: 'rl-log-row-btn',
          title: t('ws.log.openRun'),
          onClick: () => onOpenRun(runId || null),
        },
        content,
      ),
    );
  }
  return h('li', { className: 'rl-log-list-item' }, h('div', { className: 'rl-log-row' }, content));
}

/** Persistent, localised credential recovery; never replays an operation. */
function OperatorCredentialBanner({ t }) {
  const ready = useOperatorCredential(t);
  const [busy, setBusy] = React.useState(false);
  const retry = async () => {
    if (busy) return;
    setBusy(true);
    try { await acquireOperatorCredential(t); }
    catch (error) { reportClientFault('operator.refresh', error); }
    finally { setBusy(false); }
  };
  if (ready) return null;
  return h(
    'div',
    { className: 'rl-banner', role: 'alert', 'data-testid': 'operator-credential-banner' },
    h('span', { className: 'rl-banner-dot', 'aria-hidden': true }),
    h('span', { className: 'rl-banner-text' }, operatorCredentialMessage(t)),
    h(LabButton, { label: busy ? t('common.loading') : t('common.retry'), variant: 'primary', disabled: busy, onClick: retry }),
    h(LabButton, { label: t('ws.operator.reload'), variant: 'ghost', onClick: reloadOperatorPage }),
  );
}

/** Inline polling-failure banner with countdown hint and immediate retry. */
function PollBanner({ offline, onRetry, t }) {
  const info = asObject(offline);
  const delay = finiteNumber(info.delay);
  return h(
    'div',
    { className: 'rl-banner', role: 'alert' },
    h('span', { className: 'rl-banner-dot', 'aria-hidden': true }),
    h('span', { className: 'rl-banner-text' }, t('ws.poll.offline') + (info.message ? ' · ' + info.message : '')),
    delay !== null
      ? h('span', { className: 'rl-banner-meta' }, t('ws.poll.nextRetry', { seconds: Math.round(delay / 100) / 10 }))
      : null,
    h(LabButton, { label: t('ws.poll.retry'), variant: 'ghost', onClick: onRetry }),
  );
}
// #endregion

/** Floating shell overlay button shown while a native session hides the Lab panel. */
function LabReturnButton({ t, onReturn }) {
  const [, bump] = React.useState(0);
  React.useEffect(() => subscribeLabNavigation(() => bump((value) => value + 1)), []);
  if (labNavigation.returnTarget !== true || labNavigation.projectId === '') return null;
  const style = {
    position: 'fixed',
    right: 'clamp(8px, 2vw, 16px)',
    // Keep the return chip below the DSH frame header/step, not on top of it.
    top: 'calc(var(--dsh-frame-top-clearance, 48px) + clamp(32px, 5vh, 48px))',
    zIndex: 40,
    pointerEvents: 'auto',
    display: 'inline-flex',
    alignItems: 'center',
    minHeight: '28px',
    padding: '5px 12px',
    border: '0.5px solid var(--dsw-alias-border-l2)',
    borderRadius: '16px',
    background: 'var(--dsw-alias-bg-layer-1)',
    color: 'var(--dsw-alias-label-primary)',
    font: 'inherit',
    fontSize: '12px',
    lineHeight: '18px',
    cursor: 'pointer',
    whiteSpace: 'nowrap',
  };
  return h(
    'button',
    {
      type: 'button',
      className: 'rl-return-to-lab',
      style,
      title: t('nav.returnToLab'),
      'aria-label': t('nav.returnToLab'),
      onClick: onReturn,
    },
    t('nav.returnToLab'),
  );
}
