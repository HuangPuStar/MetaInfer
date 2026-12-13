/** One absolutely positioned node card with hover quick actions. */
function NodeCard({
  node,
  position,
  selected,
  dim,
  parentTitle,
  isLeaf,
  sealed,
  busyKey,
  now,
  onSelect,
  onOpenNative,
  onContinue,
  onNodeAction,
  onProposalAction,
  onRetryRequest,
  onEscalate,
  t,
}) {
  const status = nodeStatusOf(node);
  const id = nodeIdOf(node);
  const title = nodeTitleOf(node, t);
  const prompt = nodePromptOf(node);
  const needs = nodeNeedsEntries(node);
  const minutes = nodeTimeboxMinutesOf(node, null);
  const head = nodeHeadCommitOf(node);
  const countdown = countdownOf(nodeDeadlineOf(node), now);
  const busy = typeof busyKey === 'string' && busyKey.endsWith(':' + id);
  const isMergeNode = nodeIsMergeOf(node);
  const isGpuJobNode = nodeIsGpuJobOf(node);
  const gpuSummary = nodeEffectiveGpuSummaryOf(node, null, t);
  const usage = nodeUsageOf(node);
  const isFleet = nodeIsFleetOf(node);
  const modelLabel = nodeModelLabelOf(node);
  const nodeCost = nodeCostUsdOf(node);
  const wait = nodeResourceWaitOf(node);
  const blocked = busy || wait !== null;
  const actions = [];
  if (isGpuJobNode) {
    if (status === 'running') {
      actions.push({ key: 'cancel', label: t('ws.action.cancel'), run: () => onNodeAction('node.cancel', id) });
    }
  } else if (status === 'planned' && wait !== null) {
    actions.push({ key: 'cancel', label: t('ws.cancel.queue'), run: () => onNodeAction('node.cancel', id) });
  } else if (status === 'planned') {
    actions.push({ key: 'start', label: t('ws.action.start'), run: () => onNodeAction('node.start', id) });
  } else if (status === 'running') {
    actions.push({ key: 'cancel', label: t('ws.action.cancel'), run: () => onNodeAction('node.cancel', id) });
    if (isMergeNode) actions.push({ key: 'continue', label: t('ws.native.continue'), run: () => onContinue(id) });
  } else if (status === 'completed' && isLeaf === true) {
    actions.push({
      key: 'continue',
      label: sealed === true ? t('ws.action.openTranscript') : t('ws.action.continue'),
      run: () => (sealed === true ? onOpenNative(id, 'trajectory') : onContinue(id)),
    });
  } else if (status === 'proposed') {
    actions.push({ key: 'approve', label: t('ws.proposed.approve'), run: () => onProposalAction('approve', id) });
    actions.push({ key: 'reject', label: t('ws.proposed.reject'), run: () => onProposalAction('reject', id) });
  } else if (status === 'failed') {
    actions.push({ key: 'retry', label: t('ws.retry.action'), run: () => onRetryRequest(id) });
    actions.push({ key: 'escalate', label: t('ws.escalate.action'), run: () => onEscalate(id) });
  } else if (status === 'cancelled') {
    actions.push({ key: 'retry', label: t('ws.retry.cancelled'), run: () => onRetryRequest(id) });
  }
  // Priority is a pre-run scheduling hint accepted by the Host only while a
  // node is planned or proposed (running and terminal nodes return priority_frozen).
  if (!isGpuJobNode && (status === 'planned' || status === 'proposed')) {
    const currentClass = nodePriorityClassOf(node);
    if (currentClass !== 'p0') {
      actions.push({
        key: 'priority-raise',
        label: t('ws.priority.raise'),
        title: t('ws.priority.current', { class: currentClass }),
        run: () => onNodeAction('node.priority', id, { priority: { class: nodePriorityTargetOf(node, 'raise') } }),
      });
    }
    if (currentClass !== 'deferred') {
      actions.push({
        key: 'priority-lower',
        label: t('ws.priority.lower'),
        title: t('ws.priority.current', { class: currentClass }),
        run: () => onNodeAction('node.priority', id, { priority: { class: nodePriorityTargetOf(node, 'lower') } }),
      });
    }
  }
  let className = 'rl-node rl-node-' + status;
  if (isMergeNode) className += ' rl-node-merge';
  if (isGpuJobNode) className += ' rl-node-gpujob';
  if (isFleet) className += ' rl-node-fleet';
  if (wait !== null) className += ' rl-node-waiting';
  if (selected) className += ' rl-node-selected';
  if (dim) className += ' rl-node-dim';
  return h(
    'div',
    {
      role: 'button',
      tabIndex: 0,
      className,
      style: { left: position.x, top: position.y, width: NODE_W, height: NODE_H },
      title,
      'aria-pressed': selected,
      onClick: (event) => {
        event?.stopPropagation();
        onSelect(id);
      },
      onDoubleClick: (event) => {
        event?.stopPropagation();
        if (!isGpuJobNode) onOpenNative(id, 'trajectory');
      },
      onKeyDown: (event) => {
        if (event?.key !== 'Enter' && event?.key !== ' ') return;
        event?.preventDefault();
        onSelect(id);
      },
    },
    h(
      'span',
      { className: 'rl-node-head' },
      h(StatusDot, { status }),
      h('span', { className: 'rl-node-id' }, id),
      h('span', { className: 'rl-node-title' }, title),
      sealed === true ? h('span', { className: 'rl-lock-badge', title: t('ws.sealed') }, '🔒') : null,
    ),
    actions.length > 0
      ? h(
          'span',
          { className: 'rl-node-actions' },
          actions.map((action) =>
            h(
              'button',
              {
                key: action.key,
                type: 'button',
                className: 'rl-node-action',
                disabled: action.key === 'cancel' ? busy : blocked,
                title: action.key !== 'cancel' && wait !== null ? t('ws.cluster.waitHint') : action.label,
                onClick: (event) => {
                  event?.stopPropagation();
                  action.run();
                },
              },
              action.label,
            )),
        )
      : null,
    h(
      'span',
      { className: 'rl-node-sub' },
      parentTitle ? t('ws.node.parentPrefix') + parentTitle : (prompt || t('common.none')),
    ),
    h(
      'span',
      { className: 'rl-node-chips' },
      status === 'proposed' ? h('span', { className: 'rl-chip rl-chip-warn' }, t('ws.proposed.badge')) : null,
      isGpuJobNode ? h('span', { className: 'rl-chip rl-chip-merge' }, t('ws.gpuJob.badge')) : null,
      isGpuJobNode && gpuSummary.unconfirmed ? h('span', { className: 'rl-chip rl-chip-warn' }, t('ws.gpuJob.unconfirmedBadge')) : null,
      gpuSummary.label !== '' ? h('span', { className: 'rl-chip rl-chip-mono' }, gpuSummary.label) : null,
      isMergeNode ? h('span', { className: 'rl-chip rl-chip-merge' }, t('ws.merge.badge')) : null,
      isMergeNode ? h('span', { className: 'rl-chip' }, t('ws.merge.parentCount', { count: nodeParentIdsOf(node).length })) : null,
      isFleet ? h('span', { className: 'rl-chip rl-chip-merge' }, nodeFleetBadgeTextOf(node, t)) : null,
      !isGpuJobNode ? needs.map((entry) => h('span', { key: entry?.key, className: 'rl-chip' }, entry?.key + '×' + entry?.amount)) : null,
      status === 'running' && countdown !== null
        ? h(
            'span',
            {
              className: 'rl-chip rl-countdown' + (countdown.overdue ? ' rl-countdown-overdue' : ''),
              title: t('ws.running.remaining', { time: countdown.text }),
            },
            countdown.overdue ? t('ws.running.overdue') : t('ws.card.remaining', { time: countdown.text }),
          )
        : h('span', { className: 'rl-chip' }, t('ws.node.minutes', { minutes })),
      head ? h('span', { className: 'rl-chip rl-chip-mono' }, shortCommit(head)) : null,
      usage !== null ? h('span', { className: 'rl-chip rl-chip-usage' }, t('ws.usage.chip', { count: formatTokenCount(usageTotalOf(usage)) })) : null,
      modelLabel !== '' ? h('span', { className: 'rl-chip rl-chip-mono' }, modelLabel) : null,
      nodeCost !== null ? h('span', { className: 'rl-chip' }, formatUsdAmount(nodeCost)) : null,
      wait !== null
        ? h('span', { className: 'rl-chip rl-chip-warn' }, t('ws.cluster.nodeWait', {
            pool: firstString(wait.pool) || 'gpu',
            amount: numberOr(wait.amount, 0),
          }) + (finiteNumber(wait.position) !== null ? ' · #' + String(numberOr(wait.position, 0)) : ''))
        : null,
    ),
  );
}

/**
 * Right inspector: prompt + success criteria and timebox editors (planned
 * nodes only), plus read-only Git/timestamp readback.
 */
// Explainability (U4/U9/O8): the reason chain for one node, fetched on
// demand so opening an inspector does not cost an extra request per node.
function ExplainPanel({ projectId, nodeId, t }) {
  const [open, setOpen] = React.useState(false);
  const [state, setState] = React.useState({ status: 'idle', data: null, error: '' });
  const abortRef = React.useRef(null);
  const load = React.useCallback(async () => {
    if (abortRef.current) abortRef.current.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setState({ status: 'loading', data: null, error: '' });
    try {
      const result = await api.fetchExplain(projectId, nodeId, controller.signal, t);
      if (controller.signal.aborted) return;
      if (result === null || typeof result !== 'object' || result?.ok === false) {
        throw new Error(result !== null && typeof result === 'object' && typeof result?.message === 'string' ? result?.message : t('ws.explain.error'));
      }
      setState({ status: 'ready', data: result, error: '' });
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) return;
      setState({ status: 'error', data: null, error: describeError(error, t) });
    }
  }, [projectId, nodeId, t]);
  React.useEffect(() => {
    if (abortRef.current) { abortRef.current.abort(); abortRef.current = null; }
    setOpen(false);
    setState({ status: 'idle', data: null, error: '' });
    return () => {
      if (abortRef.current) { abortRef.current.abort(); abortRef.current = null; }
    };
  }, [projectId, nodeId]);
  const chain = state.data !== null && Array.isArray(state.data.causeChain) ? state.data.causeChain : [];
  const events = state.data !== null && Array.isArray(state.data.events) ? state.data.events : [];
  return h(
    'div',
    { className: 'rl-section rl-explain' },
    h('h3', { className: 'rl-section-title' }, t('ws.explain.title')),
    h(LabButton, {
      label: open ? t('ws.explain.hide') : t('ws.explain.show'),
      variant: 'ghost',
      onClick: () => {
        if (open) {
          setOpen(false);
          return;
        }
        setOpen(true);
        if (state.status === 'idle' || state.status === 'error') load();
      },
    }),
    open
      ? h(
          'div',
          { className: 'rl-explain-body' },
          state.status === 'loading' ? h('p', { className: 'rl-hint' }, t('ws.explain.loading')) : null,
          state.status === 'error'
            ? h(
                'div',
                null,
                h('p', { className: 'rl-error-text', role: 'alert' }, t('ws.explain.error') + ': ' + state.error),
                h(LabButton, { label: t('ws.explain.retry'), onClick: load }),
              )
            : null,
          state.status === 'ready' && chain.length === 0 && events.length === 0
            ? h('p', { className: 'rl-hint' }, t('ws.explain.empty'))
            : null,
          chain.length > 0
            ? h(
                'div',
                null,
                h('h4', { className: 'rl-explain-subtitle' }, t('ws.explain.cause')),
                h(
                  'ol',
                  { className: 'rl-explain-list' },
                  chain.map((entry, index) => h(
                    'li',
                    { key: 'cause-' + index },
                    h('span', { className: 'rl-explain-kind' }, atOrDash(entry, t)),
                    h('span', { className: 'rl-explain-detail' }, firstString(entry?.summary) || t('ws.explain.empty')),
                  )),
                ),
              )
            : null,
          events.length > 0
            ? h(
                'div',
                null,
                h('h4', { className: 'rl-explain-subtitle' }, t('ws.explain.events')),
                h(
                  'ul',
                  { className: 'rl-explain-list' },
                  events.slice(-10).reverse().map((event) => h(
                    'li',
                    { key: 'ev-' + String(event?.seq) },
                    h('span', { className: 'rl-explain-kind' }, firstString(event?.type) || ''),
                    h('span', { className: 'rl-explain-time' }, formatDateTime(event?.at, t)),
                    h('span', { className: 'rl-explain-detail' }, firstString(event?.detail) || ''),
                  )),
                ),
              )
            : null,
        )
      : null,
  );
}

function atOrDash(entry, t) {
  if (entry === null || typeof entry !== 'object') return t('ws.explain.older');
  const at = finiteNumber(entry?.at);
  return at === null ? t('ws.explain.older') : formatDateTime(at, t);
}
