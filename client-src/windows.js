/**
 * Detached node-detail window.
 *
 * The side inspector is gone: double-clicking a node opens one of these, and
 * several can stay open so two nodes can be compared. The header drags, the
 * corner resizes, the first button minimises to just the title bar.
 */

/**
 * Shared floating-window shell.
 *
 * Every detached surface in the DAG page (node details, node list, history, the
 * WAL record dialog) is the same object: translucent, draggable by its header,
 * resizable from the corner, collapsible to the title bar, with an optional tab
 * strip. Keeping one shell is what makes them behave and look alike.
 */
function FloatWindow({
  geometry, zIndex, title, meta, tabs, tab, onTab, t,
  onGeometry, onClose, onFocus, testId, nodeId, modifier = '', footer = null, children,
}) {
  const box = geometry !== null && typeof geometry === 'object'
    ? geometry
    : { x: 0, y: 0, w: 560, h: 520, min: false };
  const minimized = box.min === true;
  const dragRef = React.useRef(null);
  const resizeRef = React.useRef(null);
  const [busy, setBusy] = React.useState(false);
  const moveBy = (patch) => { if (typeof onGeometry === 'function') onGeometry(patch); };

  const beginDrag = (event) => {
    if (event?.button !== 0) return;
    const target = event?.target;
    if (target && typeof target.closest === 'function' && target.closest('button') !== null) return;
    dragRef.current = { x: event.clientX ?? 0, y: event.clientY ?? 0, gx: box.x, gy: box.y };
    setBusy(true);
    try { event?.currentTarget?.setPointerCapture?.(event.pointerId); } catch (error) { reportClientFault('window.dragCapture', error); }
  };
  const drag = (event) => {
    const start = dragRef.current;
    if (start === null) return;
    moveBy({
      x: Math.max(0, start.gx + ((event.clientX ?? 0) - start.x)),
      y: Math.max(0, start.gy + ((event.clientY ?? 0) - start.y)),
    });
  };
  const endDrag = (event) => {
    if (dragRef.current === null) return;
    dragRef.current = null;
    setBusy(false);
    try {
      if (event?.currentTarget?.hasPointerCapture?.(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    } catch (error) { reportClientFault('window.dragRelease', error); }
  };
  const beginResize = (event) => {
    if (event?.button !== 0) return;
    event?.stopPropagation?.();
    resizeRef.current = { x: event.clientX ?? 0, y: event.clientY ?? 0, w: box.w, h: box.h };
    setBusy(true);
    try { event?.currentTarget?.setPointerCapture?.(event.pointerId); } catch (error) { reportClientFault('window.resizeCapture', error); }
  };
  const resize = (event) => {
    const start = resizeRef.current;
    if (start === null) return;
    moveBy({
      w: Math.max(320, start.w + ((event.clientX ?? 0) - start.x)),
      h: Math.max(200, start.h + ((event.clientY ?? 0) - start.y)),
    });
  };
  const endResize = (event) => {
    if (resizeRef.current === null) return;
    resizeRef.current = null;
    setBusy(false);
    try {
      if (event?.currentTarget?.hasPointerCapture?.(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    } catch (error) { reportClientFault('window.resizeRelease', error); }
  };

  const tabList = Array.isArray(tabs) ? tabs : [];
  return h(
    'section',
    {
      className: 'rl-node-window rl-float-window' + (modifier === '' ? '' : ' ' + modifier) + (busy ? ' rl-node-window-busy' : '') + (minimized ? ' rl-node-window-min' : ''),
      'data-testid': testId ?? 'float-window',
      'data-node-id': nodeId,
      style: { left: box.x, top: box.y, width: box.w, height: minimized ? 'auto' : box.h, zIndex: zIndex ?? 20 },
      onPointerDown: onFocus,
    },
    h(
      'header',
      {
        className: 'rl-node-window-head',
        onPointerDown: beginDrag,
        onPointerMove: drag,
        onPointerUp: endDrag,
        onPointerCancel: endDrag,
        // Double-clicking the title bar toggles collapse, the same gesture as a
        // desktop window. Buttons keep their own click behaviour.
        onDoubleClick: (event) => {
          const target = event?.target;
          if (target && typeof target.closest === 'function' && target.closest('button') !== null) return;
          moveBy({ min: minimized !== true });
        },
      },
      h('span', { className: 'rl-node-window-grip', 'aria-hidden': true }, '⠿'),
      h('span', { className: 'rl-node-window-title', title: String(title ?? '') }, title),
      meta === undefined || meta === null ? null : h('span', { className: 'rl-node-window-id' }, String(meta)),
      h('button', {
        type: 'button',
        className: 'rl-node-window-btn',
        title: minimized ? t('ws.window.restore') : t('ws.window.minimize'),
        'aria-label': minimized ? t('ws.window.restore') : t('ws.window.minimize'),
        onClick: () => moveBy({ min: minimized !== true }),
      }, minimized ? '▢' : '—'),
      h('button', {
        type: 'button',
        className: 'rl-node-window-btn',
        title: t('ws.window.close'),
        'aria-label': t('ws.window.close'),
        onClick: onClose,
      }, '✕'),
    ),
    minimized ? null : h(
      'div',
      { className: 'rl-node-window-main' },
      tabList.length === 0 ? null : h(
        'div',
        { className: 'rl-node-window-tabs', role: 'tablist' },
        tabList.map((entry) => h('button', {
          key: 'tab-' + entry.id,
          type: 'button',
          role: 'tab',
          'aria-selected': tab === entry.id,
          className: 'rl-node-window-tab' + (tab === entry.id ? ' rl-node-window-tab-active' : ''),
          onClick: () => { if (typeof onTab === 'function') onTab(entry.id); },
        }, entry.label)),
      ),
      h('div', { className: 'rl-node-window-panel', role: 'tabpanel' }, children),
    ),
    footer,
    minimized ? null : h('span', {
      className: 'rl-node-window-resize',
      'aria-hidden': true,
      onPointerDown: beginResize,
      onPointerMove: resize,
      onPointerUp: endResize,
      onPointerCancel: endResize,
    }),
  );
}

/** Node details: the shared shell plus the inspector body for one tab. */
function NodeDetailWindow({ geometry, zIndex, inspector, t, onGeometry, onClose, onFocus }) {
  const [tab, setTab] = React.useState('summary');
  const box = geometry !== null && typeof geometry === 'object' ? geometry : {};
  return h(FloatWindow, {
    geometry: box,
    zIndex,
    title: box.title ?? '',
    meta: box.nodeId ?? '',
    tabs: NODE_WINDOW_TABS.map((id) => ({ id, label: t('ws.window.tab.' + id) })),
    tab,
    onTab: setTab,
    t,
    testId: 'node-window',
    nodeId: box.nodeId,
    modifier: 'rl-detail-window',
    onGeometry,
    onClose,
    onFocus,
  }, typeof inspector === 'function' ? inspector(tab) : null);
}

function TargetLibraryPanel({ projectId, target, disabled, t, onLink, onRefreshLink, onReview, onOpenLibrary }) {
  const [query, setQuery] = React.useState('');
  const [points, setPoints] = React.useState(null);
  const [busy, setBusy] = React.useState('');
  const [error, setError] = React.useState('');
  const links = asArray(target?.checkpoints);
  const linkedIds = new Set(links.map((row) => row.pointId).filter((id) => typeof id === 'string' && id !== ''));
  const staleIds = new Set(links.filter((row) => row.stale === true).map((row) => row.pointId));

  async function searchPoints(nextQuery) {
    const text = firstString(nextQuery ?? query);
    setBusy('search');
    setError('');
    try {
      const data = await api.command({ type: 'library.list', projectId, query: text, limit: 30 }, undefined, t);
      setPoints(asArray(asObject(data).points));
    } catch (reason) {
      setError(describeError(reason, t));
    } finally {
      setBusy('');
    }
  }

  React.useEffect(() => {
    setPoints(null);
    void searchPoints('');
  }, [target?.id]);

  const locked = disabled || busy !== '';

  return h(
    'div',
    { className: 'rl-tp', 'data-testid': 'formal-checkpoints' },
    error !== '' ? h('div', { className: 'rl-fw-error', role: 'alert' }, error) : null,
    h(
      'section',
      { className: 'rl-tp-col' },
      h('div', { className: 'rl-tp-head' },
        h('div', { className: 'rl-tp-head-row' },
          h('strong', null, t('ws.targetPoints.library')),
          typeof onOpenLibrary === 'function' ? h(LabButton, { label: t('ws.targetPoints.openLibrary'), variant: 'ghost', testId: 'formal-open-library', onClick: onOpenLibrary }) : null),
        h('span', { className: 'rl-tp-sub' }, t('ws.targetPoints.libraryHint'))),
      h('div', { className: 'rl-tp-search' },
        h('input', {
          type: 'text', value: query, disabled: locked, 'data-testid': 'formal-library-query',
          placeholder: t('ws.targetPoints.searchPlaceholder'),
          onChange: (event) => setQuery(firstString(event?.target?.value)),
          onKeyDown: (event) => { if (event?.key === 'Enter') { event.preventDefault?.(); void searchPoints(); } },
        }),
        h(LabButton, { label: t('ws.targetPoints.search'), disabled: locked, testId: 'formal-library-search', onClick: () => { void searchPoints(); } })),
      h(
        'div',
        { className: 'rl-tp-list', 'data-testid': 'formal-library-results' },
        points === null
          ? h('p', { className: 'rl-hint' }, t('ws.targetPoints.loading'))
          : points.length === 0
            ? h('p', { className: 'rl-hint' }, t('ws.targetPoints.noResults'))
            : points.map((point) => h('div', { key: point.id, className: 'rl-tp-card', 'data-testid': 'formal-library-result-' + point.id },
              h('div', { className: 'rl-tp-card-title' }, String(point.title ?? '')),
              h('div', { className: 'rl-formal-checkpoint-tags' },
                h('span', { className: 'rl-formal-tag rl-formal-tag-ref' }, String(point.id ?? '')),
                h('span', { className: 'rl-formal-tag' }, t('ws.library.status.' + firstString(point.status || 'draft'))),
                h('span', { className: 'rl-formal-tag' }, t('ws.formal.checkpoint.kind.' + firstString(point.kind || 'risk'))),
                h('span', { className: 'rl-formal-tag' }, firstString(point.category)),
                point.usageCount > 0 ? h('span', { className: 'rl-formal-tag' }, t('ws.targetPoints.usedBy', { count: point.usageCount })) : null),
              h('div', { className: 'rl-formal-checkpoint-desc' }, String(point.description ?? '')),
              h('div', { className: 'rl-tp-card-actions' },
                point.pointId ?? null,
                h(LabButton, {
                  label: linkedIds.has(point.id) ? (staleIds.has(point.id) ? t('ws.targetPoints.refresh') : t('ws.targetPoints.linked')) : t('ws.targetPoints.attach'),
                  variant: linkedIds.has(point.id) ? 'ghost' : 'primary',
                  disabled: locked || (linkedIds.has(point.id) && !staleIds.has(point.id)),
                  testId: 'formal-library-attach-' + point.id,
                  onClick: () => {
                    if (linkedIds.has(point.id)) { if (typeof onRefreshLink === 'function') onRefreshLink(point.id); }
                    else if (typeof onLink === 'function') onLink(point.id);
                  },
                })),
              h('details', { className: 'rl-formal-checkpoint-details' },
                h('summary', null, t('ws.formal.checkpoint.details')),
                h('pre', { className: 'rl-formal-checkpoint-evidence' }, String(point.evidence ?? '')),
                point.obligation ? h('div', { className: 'rl-formal-checkpoint-desc' }, String(point.obligation)) : null,
                point.source?.targetId ? h('div', { className: 'rl-formal-checkpoint-note' }, t('ws.targetPoints.source', { target: String(point.source.targetId), node: String(point.source.nodeId ?? ''), commit: String(point.source.commit ?? '').slice(0, 12) })) : null,
              ))),
      ),
    ),
    h(
      'section',
      { className: 'rl-tp-col' },
      h('div', { className: 'rl-tp-head' },
        h('strong', null, t('ws.targetPoints.current', { count: links.length })),
        h('span', { className: 'rl-tp-sub' }, t('ws.targetPoints.currentHint'))),
      h(
        'div',
        { className: 'rl-tp-list', 'data-testid': 'formal-checkpoint-list' },
        links.length === 0
          ? h('p', { className: 'rl-hint' }, t('ws.targetPoints.none'))
          : links.slice().reverse().map((row) => h('div', {
            key: row.id, className: 'rl-tp-card', 'data-testid': 'formal-checkpoint-' + row.id,
          },
            h('div', { className: 'rl-tp-card-title' }, String(row.title ?? '')),
            h('div', { className: 'rl-formal-checkpoint-tags' },
              h('span', { className: 'rl-formal-tag' }, t('ws.formal.checkpoint.status.' + firstString(row.status || 'proposed'))),
              h('span', { className: 'rl-formal-tag' }, t('ws.formal.checkpoint.kind.' + firstString(row.kind || 'risk'))),
              typeof row.pointId === 'string' && row.pointId !== '' ? h('span', { className: 'rl-formal-tag rl-formal-tag-ref' }, t('ws.targetPoints.point', { id: row.pointId, revision: Number(row.pointRevision) || 1 })) : null,
              typeof row.pointStatus === 'string' && row.pointStatus !== '' ? h('span', { className: 'rl-formal-tag' }, t('ws.targetPoints.pointStatus', { status: t('ws.library.status.' + row.pointStatus) })) : null,
              row.stale === true ? h('span', { className: 'rl-formal-tag rl-tag-warn' }, t('ws.targetPoints.stale')) : null),
            h('div', { className: 'rl-tp-card-actions' },
              h(LabButton, { label: t('ws.formal.checkpoint.accept'), variant: row.status === 'proposed' ? 'primary' : undefined, disabled: locked || row.status === 'accepted', testId: 'formal-checkpoint-accept-' + row.id, onClick: () => { if (typeof onReview === 'function') onReview(row.id, 'accepted'); } }),
              h(LabButton, { label: t('ws.formal.checkpoint.dismiss'), disabled: locked || row.status === 'dismissed', testId: 'formal-checkpoint-dismiss-' + row.id, onClick: () => { if (typeof onReview === 'function') onReview(row.id, 'dismissed'); } }),
              row.status !== 'proposed' ? h(LabButton, { label: t('ws.formal.checkpoint.reopen'), variant: 'ghost', disabled: locked, onClick: () => { if (typeof onReview === 'function') onReview(row.id, 'proposed'); } }) : null,
              row.stale === true ? h(LabButton, { label: t('ws.targetPoints.refresh'), disabled: locked, onClick: () => { if (typeof onRefreshLink === 'function') onRefreshLink(row.pointId); } }) : null),
            h('details', { className: 'rl-formal-checkpoint-details' },
              h('summary', null, t('ws.formal.checkpoint.details')),
              h('pre', { className: 'rl-formal-checkpoint-evidence' }, String(row.evidence ?? '')),
              row.suggestedObligation ? h('div', { className: 'rl-formal-checkpoint-desc' }, String(row.suggestedObligation)) : null,
            )))),
    ),
  );
}

function LibraryPointsPanel({ projectId, refreshKey, t }) {
  const [points, setPoints] = React.useState(null);
  const [query, setQuery] = React.useState('');
  const [status, setStatus] = React.useState('');
  const [busy, setBusy] = React.useState('');
  const [error, setError] = React.useState('');

  async function load(nextQuery = query, nextStatus = status) {
    setBusy('load');
    setError('');
    try {
      const data = await api.command({ type: 'library.list', projectId, query: nextQuery, status: nextStatus, limit: 60 }, undefined, t);
      setPoints(asArray(asObject(data).points));
    } catch (reason) {
      setError(describeError(reason, t));
    } finally {
      setBusy('');
    }
  }

  React.useEffect(() => {
    void load();
  }, [refreshKey, projectId]);

  async function review(pointId, decision) {
    setBusy('review');
    setError('');
    try {
      const data = await api.command({ type: 'library.review', projectId, pointId, decision }, undefined, t);
      const point = asObject(data).point;
      if (point !== null && point.id !== undefined) {
        setPoints((previous) => (previous === null ? previous : previous.map((row) => (row.id === point.id ? { ...row, ...point } : row))));
      }
    } catch (reason) {
      setError(describeError(reason, t));
    } finally {
      setBusy('');
    }
  }

  return h(
    'div',
    { className: 'rl-libpanel', 'data-testid': 'library-points' },
    h('div', { className: 'rl-libpanel-head' },
      h('strong', null, t('ws.library.title')),
      h('span', { className: 'rl-tp-sub' }, t('ws.library.hint'))),
    error !== '' ? h('div', { className: 'rl-fw-error', role: 'alert' }, error) : null,
    h('div', { className: 'rl-libpanel-search' },
      h('input', {
        type: 'text', value: query, disabled: busy !== '', 'data-testid': 'library-query',
        placeholder: t('ws.library.searchPlaceholder'),
        onChange: (event) => setQuery(firstString(event?.target?.value)),
        onKeyDown: (event) => { if (event?.key === 'Enter') { event.preventDefault?.(); void load(); } },
      }),
      h('select', {
        value: status, disabled: busy !== '', 'data-testid': 'library-status',
        'aria-label': t('ws.library.statusLabel'),
        onChange: (event) => { const value = firstString(event?.target?.value); setStatus(value); void load(query, value); },
      },
        h('option', { value: '' }, t('ws.library.filter.all')),
        h('option', { value: 'draft' }, t('ws.library.status.draft')),
        h('option', { value: 'published' }, t('ws.library.status.published')),
        h('option', { value: 'deprecated' }, t('ws.library.status.deprecated'))),
      h(LabButton, { label: t('ws.library.search'), disabled: busy !== '', testId: 'library-search', onClick: () => { void load(); } })),
    h(
      'div',
      { className: 'rl-libpanel-list' },
      points === null
        ? h('p', { className: 'rl-hint' }, t('ws.library.loading'))
        : points.length === 0
          ? h('p', { className: 'rl-hint' }, t('ws.library.empty'))
          : points.map((point) => h('div', { key: point.id, className: 'rl-tp-card', 'data-testid': 'library-point-' + point.id },
            h('div', { className: 'rl-tp-card-title' }, String(point.title ?? '')),
            h('div', { className: 'rl-formal-checkpoint-tags' },
              h('span', { className: 'rl-formal-tag rl-formal-tag-ref' }, String(point.id ?? '')),
              h('span', { className: 'rl-formal-tag' }, t('ws.library.status.' + firstString(point.status || 'draft'))),
              h('span', { className: 'rl-formal-tag' }, t('ws.formal.checkpoint.kind.' + firstString(point.kind || 'risk'))),
              h('span', { className: 'rl-formal-tag' }, firstString(point.category)),
              h('span', { className: 'rl-formal-tag rl-formal-tag-ref' }, `v${Number(point.revision) || 1}`),
              Number(point.usageCount) > 0 ? h('span', { className: 'rl-formal-tag' }, t('ws.targetPoints.usedBy', { count: point.usageCount })) : null),
            h('div', { className: 'rl-formal-checkpoint-desc' }, String(point.description ?? '')),
            h('div', { className: 'rl-tp-card-actions' },
              String(point.source?.targetId ?? '') !== '' ? h('span', { className: 'rl-hint' }, t('ws.library.source', { target: String(point.source.targetId), node: String(point.source.nodeId ?? '') })) : null,
              point.status !== 'published' ? h(LabButton, { label: t('ws.library.publish'), variant: point.status === 'draft' ? 'primary' : undefined, disabled: busy !== '', testId: 'library-publish-' + point.id, onClick: () => { void review(point.id, 'published'); } }) : null,
              point.status !== 'deprecated' ? h(LabButton, { label: t('ws.library.deprecate'), disabled: busy !== '', testId: 'library-deprecate-' + point.id, onClick: () => { void review(point.id, 'deprecated'); } }) : null,
              point.status !== 'draft' ? h(LabButton, { label: t('ws.library.reopen'), variant: 'ghost', disabled: busy !== '', testId: 'library-reopen-' + point.id, onClick: () => { void review(point.id, 'draft'); } }) : null),
            h('details', { className: 'rl-formal-checkpoint-details' },
              h('summary', null, t('ws.formal.checkpoint.details')),
              h('pre', { className: 'rl-formal-checkpoint-evidence' }, String(point.evidence ?? '')),
              point.obligation ? h('div', { className: 'rl-formal-checkpoint-label' }, t('ws.formal.checkpoint.obligation')) : null,
              point.obligation ? h('div', { className: 'rl-formal-checkpoint-desc' }, String(point.obligation)) : null,
              point.appliesWhen ? h('div', { className: 'rl-formal-checkpoint-desc' }, t('ws.library.appliesWhen') + ': ' + String(point.appliesWhen)) : null,
              point.notAppliesWhen ? h('div', { className: 'rl-formal-checkpoint-desc' }, t('ws.library.notAppliesWhen') + ': ' + String(point.notAppliesWhen)) : null,
              Array.isArray(point.usage) && point.usage.length > 0
                ? h('div', { className: 'rl-formal-checkpoint-desc' }, t('ws.library.usage') + ': ' + point.usage.map((row) => `${row.projectId}/${row.targetId} (${row.status})`).join(', '))
                : null,
            )))),
  );
}

function LibraryWorkbenchWindow({ open, geometry, zIndex, projectId, t, onGeometry, onRaise, onClose }) {
  const [targets, setTargets] = React.useState([]);
  const [sourceTargetId, setSourceTargetId] = React.useState('');
  const [chat, setChat] = React.useState(null);
  const [input, setInput] = React.useState('');
  const [busy, setBusy] = React.useState('');
  const [error, setError] = React.useState('');
  const [refreshKey, setRefreshKey] = React.useState(0);
  const pending = chat !== null && chat.pending !== null && chat.pending !== undefined;
  const messages = asArray(chat?.messages).slice(-80);

  async function refreshTargets() {
    try {
      const data = await api.command({ type: 'formal.list', projectId }, undefined, t);
      setTargets(asArray(asObject(data).targets));
    } catch (reason) {
      setError(describeError(reason, t));
    }
  }

  async function loadChat() {
    try {
      const data = await api.command({ type: 'library.chat.get', projectId }, undefined, t);
      const next = asObject(data).chat;
      setChat(next);
      if (next !== null && typeof next.sourceTargetId === 'string' && next.sourceTargetId !== '') setSourceTargetId(next.sourceTargetId);
    } catch (reason) {
      setError(describeError(reason, t));
    }
  }

  React.useEffect(() => {
    if (open !== true) return;
    void refreshTargets();
    void loadChat();
  }, [open, projectId]);

  React.useEffect(() => {
    if (open !== true || chat === null || !pending) return undefined;
    let cancelled = false;
    const timer = setInterval(() => {
      void (async () => {
        try {
          const data = await api.command({ type: 'library.chat.get', projectId }, undefined, t);
          const next = asObject(data).chat;
          if (cancelled || next === null) return;
          setChat(next);
          if (next.pending === null || next.pending === undefined) setRefreshKey((value) => value + 1);
        } catch { /* keep polling */ }
      })();
    }, 2000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [open, projectId, pending]);

  async function sendChat(textValue) {
    const text = firstString(textValue ?? input).trim();
    if (text === '' || busy !== '' || pending) return;
    setBusy('send');
    setError('');
    try {
      const data = await api.command({
        type: 'library.chat.send', projectId, text, sourceTargetId,
      }, undefined, t);
      const next = asObject(data).chat;
      if (next !== null && next !== undefined) setChat(next);
      setInput('');
    } catch (reason) {
      setError(describeError(reason, t));
    } finally {
      setBusy('');
    }
  }

  if (open !== true) return null;

  const targetList = asArray(targets);
  const pendingLabel = t('ws.library.pending');
  const locked = busy !== '' || pending;

  return h(FloatWindow, {
    geometry: geometry ?? { x: 40, y: 30, w: 1480, h: 920 },
    zIndex,
    title: t('ws.library.workbenchTitle'),
    meta: t('ws.library.global'),
    t,
    testId: 'library-workbench',
    onGeometry,
    onClose,
    onFocus: () => { if (typeof onRaise === 'function') onRaise(); },
  }, h(
    'div',
    { className: 'rl-mw' },
    h(
      'header',
      { className: 'rl-mw-top' },
      h(
        'div',
        { className: 'rl-mw-top-main' },
        h('div', { className: 'rl-lib-source-row' },
          h('label', null, t('ws.library.sourceLabel')),
          h('select', {
            className: 'rl-fw-target-select', 'data-testid': 'library-source-select',
            value: sourceTargetId, 'aria-label': t('ws.library.sourceLabel'),
            onChange: (event) => setSourceTargetId(firstString(event?.target?.value)),
          },
            h('option', { value: '' }, t('ws.library.noSource')),
            targetList.map((row) => h('option', { key: row.id, value: row.id },
              `${firstString(row.title) || firstString(row.nodeTitle) || row.id} — ${firstString(row.nodeId)}`)))),
        h('div', { className: 'rl-fw-panel-help' }, t('ws.library.decoupledHint')),
      ),
      h('div', { className: 'rl-fw-top-actions' },
        h(LabButton, { label: t('ws.mining.refresh'), variant: 'ghost', disabled: busy !== '', onClick: () => { void refreshTargets(); void loadChat(); } })),
    ),
    error !== '' ? h('div', { className: 'rl-fw-error', role: 'alert' }, error) : null,
    h(
      'div',
      { className: 'rl-mw-body' },
      h(
        'section',
        { className: 'rl-mw-chat' },
        h('div', { className: 'rl-fw-panel-help' }, t('ws.library.chatHint')),
        h(
          'div',
          { className: 'rl-mw-quick' },
          h(LabButton, { label: t('ws.library.quickSearch'), variant: 'ghost', disabled: locked, testId: 'library-quick-search', onClick: () => { void sendChat(t('ws.library.prompt.search')); } }),
          h(LabButton, { label: t('ws.library.quickMine'), variant: 'ghost', disabled: locked || sourceTargetId === '', testId: 'library-quick-mine', onClick: () => { void sendChat(t('ws.library.prompt.mine')); } }),
          h(LabButton, { label: t('ws.library.quickDirections'), variant: 'ghost', disabled: locked, testId: 'library-quick-directions', onClick: () => { void sendChat(t('ws.library.prompt.directions')); } })),
        h(
          'div',
          { className: 'rl-mw-messages', 'data-testid': 'library-messages' },
          messages.length === 0
            ? h('div', { className: 'rl-fw-empty' }, t('ws.library.chatEmpty'))
            : messages.map((message, index) => h('div', {
              key: 'library-message-' + index,
              className: 'rl-fw-msg rl-fw-msg-' + firstString(message.role || 'human') + (message.kind === 'error' ? ' is-error' : ''),
            },
              h('div', { className: 'rl-fw-msg-role' }, message.role === 'agent' ? 'AI' : t('ws.formal.you')),
              h('div', { className: 'rl-fw-msg-text' }, firstString(message.text)))),
        ),
        pending ? h('div', { className: 'rl-fw-pending' }, pendingLabel) : null,
        h('div', { className: 'rl-mw-input-row' },
          h('textarea', {
            className: 'rl-mw-input', value: input, rows: 3, disabled: busy !== '' || pending,
            'data-testid': 'library-input', placeholder: t('ws.library.inputPlaceholder'),
            onChange: (event) => setInput(firstString(event?.target?.value)),
            onKeyDown: (event) => {
              if (event?.key === 'Enter' && (event?.metaKey === true || event?.ctrlKey === true)) {
                event.preventDefault?.();
                void sendChat(input);
              }
            },
          }),
          h(LabButton, { label: t('ws.mining.send'), variant: 'primary', disabled: locked || input.trim() === '', testId: 'library-send', onClick: () => { void sendChat(input); } })),
      ),
      h(
        'aside',
        { className: 'rl-mw-panel' },
        h(LibraryPointsPanel, { projectId, refreshKey, t }),
      ),
    ),
    h('div', { className: 'rl-fw-footer' },
      h('span', null, t('ws.library.footerHint')),
      h('span', { className: 'rl-fw-saved' }, t('ws.library.messageCount', { count: messages.length }))),
  ));
}

function FormalWorkbenchWindow({ open, geometry, zIndex, projectId, nodes, t, onGeometry, onRaise, onClose, onOpenLibrary }) {
  const [targets, setTargets] = React.useState([]);
  const [target, setTarget] = React.useState(null);
  const [showCreate, setShowCreate] = React.useState(false);
  const [nodeId, setNodeId] = React.useState('');
  const [files, setFiles] = React.useState([]);
  const [fileInfo, setFileInfo] = React.useState({ available: true, reason: '', commit: '' });
  const [createTitle, setCreateTitle] = React.useState('');
  const [createRequirement, setCreateRequirement] = React.useState('');
  const [sourcePath, setSourcePath] = React.useState('');
  const [disasmPath, setDisasmPath] = React.useState('');
  const [title, setTitle] = React.useState('');
  const [requirement, setRequirement] = React.useState('');
  const [direction, setDirection] = React.useState('');
  const [sourceText, setSourceText] = React.useState('');
  const [disasmText, setDisasmText] = React.useState('');
  const [modelText, setModelText] = React.useState('');
  const [specText, setSpecText] = React.useState('');
  const [selection, setSelection] = React.useState(null);
  const [input, setInput] = React.useState('');
  const [note, setNote] = React.useState('');
  const [error, setError] = React.useState('');
  const [busy, setBusy] = React.useState('');
  const [savedAt, setSavedAt] = React.useState(0);
  const [view, setView] = React.useState('review');
  const [apiTab, setApiTab] = React.useState('source');
  const [formalTab, setFormalTab] = React.useState('model');

  const pendingKind = target !== null && target.pending !== null && typeof target.pending === 'object'
    ? String(target.pending.kind ?? '') : '';
  const pending = pendingKind !== '';

  const applyTarget = React.useCallback((next) => {
    const clean = next !== null && typeof next === 'object' ? next : null;
    setTarget(clean);
    if (clean === null) return;
    setTitle(firstString(clean.title));
    setRequirement(firstString(clean.requirement));
    setSourceText(firstString(clean.source?.text));
    setDisasmText(firstString(clean.disasm?.text));
    setSourcePath(firstString(clean.source?.path));
    setDisasmPath(firstString(clean.disasm?.path));
    setModelText(firstString(clean.model?.text));
    setSpecText(firstString(clean.spec?.text));
    setDirection(firstString(clean.direction));
    setSavedAt(Number(clean.updatedAt) || 0);
  }, []);

  async function refreshList() {
    try {
      const data = await api.command({ type: 'formal.list', projectId }, undefined, t);
      setTargets(asArray(asObject(data).targets));
    } catch (reason) {
      setError(describeError(reason, t));
    }
  }

  async function loadTarget(targetId) {
    setError('');
    try {
      const data = await api.command({ type: 'formal.get', projectId, targetId }, undefined, t);
      const body = asObject(data);
      const next = body.target ?? body;
      if (next !== null && next !== undefined && next.id !== undefined) {
        applyTarget(next);
        setSelection(null);
        setInput('');
        setNote('');
        setShowCreate(false);
        setView('review');
        setFormalTab('model');
        setApiTab(String(next.source?.text ?? '').trim() === '' && String(next.disasm?.text ?? '').trim() !== '' ? 'disasm' : 'source');
      }
    } catch (reason) {
      setError(describeError(reason, t));
    }
  }

  async function loadFiles(nextNodeId) {
    setFiles([]);
    setSourcePath('');
    setDisasmPath('');
    setFileInfo({ available: true, reason: '', commit: '' });
    if (firstString(nextNodeId) === '') return;
    try {
      const data = await api.command({ type: 'formal.files', projectId, nodeId: nextNodeId }, undefined, t);
      const body = asObject(data);
      setFiles(asArray(body.files));
      setFileInfo({
        available: body.available !== false,
        reason: firstString(body.reason),
        commit: firstString(body.commit),
      });
    } catch (reason) {
      setFileInfo({ available: false, reason: describeError(reason, t), commit: '' });
    }
  }

  function openCreate() {
    setShowCreate(true);
    setView('review');
    setError('');
    if (nodeId === '') {
      const fallback = target !== null ? target.nodeId : firstString(asArray(nodes)[0]?.id);
      const selected = firstString(fallback);
      setNodeId(selected);
      if (selected !== '') void loadFiles(selected);
    }
  }

  async function run(label, fn) {
    if (busy !== '') return;
    setBusy(label);
    setError('');
    try {
      await fn();
    } catch (reason) {
      setError(describeError(reason, t));
    } finally {
      setBusy('');
    }
  }

  async function createTarget() {
    if (nodeId === '') { setError(t('ws.formal.selectNode')); return; }
    await run('create', async () => {
      const data = await api.command({
        type: 'formal.create', projectId, nodeId, title: createTitle,
        requirement: createRequirement, sourcePath, disasmPath,
      }, undefined, t);
      const next = asObject(data).target;
      if (next !== null && next !== undefined) {
        applyTarget(next);
        setShowCreate(false);
        setCreateTitle('');
        setCreateRequirement('');
        setSelection(null);
        setView('review');
        setFormalTab('model');
        setApiTab(String(next.source?.text ?? '').trim() === '' && String(next.disasm?.text ?? '').trim() !== '' ? 'disasm' : 'source');
        await refreshList();
      }
    });
  }

  async function linkLibraryPoint(pointId, refresh) {
    if (target === null) return;
    await run('library-link', async () => {
      const data = await api.command({
        type: 'formal.link', projectId, targetId: target.id, pointId, refresh: refresh === true,
      }, undefined, t);
      applyTarget(asObject(data).target);
      await refreshList();
    });
  }

  async function reviewCheckpoint(checkpointId, status) {
    if (target === null) return;
    await run('checkpoint', async () => {
      const data = await api.command({
        type: 'formal.checkpoint.review', projectId, targetId: target.id, checkpointId, status,
      }, undefined, t);
      applyTarget(asObject(data).target);
      await refreshList();
    });
  }

  async function saveDraft() {
    if (target === null) return;
    await run('save', async () => {
      const data = await api.command({
        type: 'formal.update', projectId, targetId: target.id, title, requirement,
        sourceText, disasmText, specText, modelText,
      }, undefined, t);
      applyTarget(asObject(data).target);
      await refreshList();
    });
  }

  async function runAiJob(type, payload) {
    if (target === null) return;
    await run(type, async () => {
      const data = await api.command({ type, projectId, targetId: target.id, ...payload }, undefined, t);
      applyTarget(asObject(data).target);
      await refreshList();
    });
  }

  async function sendSelection(mode) {
    if (target === null) return;
    const question = input.trim();
    if (mode === 'decision') {
      await runAiJob('formal.explain', { mode: 'decision', question: '' });
      setInput('');
      return;
    }
    if (mode === 'explain' && selection === null) {
      setError(t('ws.formal.selectFirst'));
      return;
    }
    if (selection === null && question === '') {
      setError(t('ws.formal.enterQuestion'));
      return;
    }
    const payload = selection === null
      ? { mode: 'ask', question }
      : { mode: 'explain', pane: selection.pane, selection: selection.text, question };
    await runAiJob('formal.explain', payload);
    setInput('');
  }

  async function review(decision) {
    if (target === null) return;
    await run('review', async () => {
      const data = await api.command({ type: 'formal.review', projectId, targetId: target.id, decision, note }, undefined, t);
      applyTarget(asObject(data).target);
      setNote('');
      await refreshList();
    });
  }

  function captureSelection(pane) {
    return (event) => {
      const element = event?.currentTarget;
      const value = String(element?.value ?? '');
      const start = Number(element?.selectionStart) || 0;
      const end = Number(element?.selectionEnd) || 0;
      if (end > start) {
        const text = value.slice(start, end);
        if (text.trim() !== '') setSelection({ pane, text });
      }
    };
  }

  React.useEffect(() => {
    if (open !== true) return;
    void refreshList();
  }, [open, projectId]);

  React.useEffect(() => {
    if (open !== true || target !== null || showCreate === true || targets.length === 0) return;
    const first = targets[0];
    if (first !== undefined) void loadTarget(first.id);
  }, [open, targets, target, showCreate]);

  React.useEffect(() => {
    if (open !== true || target === null || pendingKind === '') return undefined;
    const targetId = target.id;
    let cancelled = false;
    const timer = setInterval(() => {
      void (async () => {
        try {
          const data = await api.command({ type: 'formal.get', projectId, targetId }, undefined, t);
          const body = asObject(data);
          const next = body.target ?? body;
          if (cancelled || next === null || next === undefined || next.id === undefined) return;
          applyTarget(next);
          if (next.pending === null || next.pending === undefined) void refreshList();
        } catch { /* keep polling while the turn runs */ }
      })();
    }, 2000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [open, projectId, target?.id, pendingKind]);

  if (open !== true) return null;

  const nodeList = asArray(nodes);
  const targetList = asArray(targets);
  const pickerTargets = target !== null && !targetList.some((row) => row.id === target.id)
    ? [{ id: target.id, title: target.title, nodeTitle: target.nodeTitle, status: target.status }, ...targetList]
    : targetList;
  const sourceOptions = asArray(files);
  const messages = asArray(target?.messages).slice(-30);
  const status = target !== null ? firstString(target.status) : '';
  const statusLabel = status === '' ? '' : t('ws.formal.status.' + status);
  const pendingLabel = pendingKind === 'draft' ? t('ws.formal.pending.draft')
    : (pendingKind === 'mine' ? t('ws.formal.pending.mine') : (pendingKind === 'explain' ? t('ws.formal.pending.explain') : t('ws.formal.pending')));
  const disabled = busy !== '' || pending;
  const canApprove = target !== null && !disabled && specText.trim() !== '' && modelText.trim() !== '';
  const selectionLabel = selection === null ? '' : selection.pane + ' · ' + String(selection.text).slice(0, 90).replace(/\s+/g, ' ');
  const checkpointCount = asArray(target?.checkpoints).length;
  const creating = target === null || showCreate;

  const tabButton = (id, label, active, onClick) => h('button', {
    type: 'button', className: 'rl-fw-tab' + (active ? ' is-active' : ''), 'data-testid': id, onClick,
  }, label);

  const headerInfo = target !== null && !showCreate
    ? h(
      React.Fragment,
      null,
      h('input', {
        className: 'rl-fw-title-input', type: 'text', value: title, disabled,
        'data-testid': 'formal-title', 'aria-label': t('ws.formal.titleLabel'),
        onChange: (event) => setTitle(firstString(event?.target?.value)),
      }),
      h('div', { className: 'rl-fw-requirement' },
        h('span', { className: 'rl-fw-requirement-label' }, t('ws.formal.currentRequirement')),
        h('input', {
          className: 'rl-fw-requirement-input', type: 'text', value: requirement, disabled,
          'data-testid': 'formal-current-requirement', placeholder: t('ws.formal.requirementPlaceholder'),
          'aria-label': t('ws.formal.currentRequirement'),
          onChange: (event) => setRequirement(firstString(event?.target?.value)),
        })),
    )
    : null;

  return h(FloatWindow, {
    geometry: geometry ?? { x: 36, y: 26, w: 1480, h: 920 },
    zIndex,
    title: t('ws.formal.title'),
    meta: target !== null ? target.id : (showCreate ? t('ws.formal.newTarget') : ''),
    t,
    testId: 'formal-workbench',
    onGeometry,
    onClose,
    onFocus: () => { if (typeof onRaise === 'function') onRaise(); },
  }, h(
    'div',
    { className: 'rl-fw' },
    h(
      'header',
      { className: 'rl-fw-top' },
      h(
        'div',
        { className: 'rl-fw-top-main' },
        h(
          'div',
          { className: 'rl-fw-target-row' },
          h('select', {
            className: 'rl-fw-target-select', 'data-testid': 'formal-target-select',
            value: target !== null && !showCreate ? target.id : '',
            'aria-label': t('ws.formal.targets'),
            onChange: (event) => {
              const value = firstString(event?.target?.value);
              if (value === '') { openCreate(); return; }
              void loadTarget(value);
            },
          },
            h('option', { value: '' }, t('ws.formal.selectTarget')),
            pickerTargets.map((row) => h('option', { key: row.id, value: row.id },
              `${firstString(row.title) || firstString(row.nodeTitle) || row.id} — ${firstString(row.nodeId)}`))),
          showCreate && target !== null
            ? h(LabButton, { label: t('ws.formal.back'), variant: 'ghost', onClick: () => setShowCreate(false) })
            : h(LabButton, { label: t('ws.formal.newTarget'), variant: 'ghost', testId: 'formal-new', onClick: openCreate }),
        ),
        target !== null && !showCreate
          ? h('div', { className: 'rl-fw-meta', 'data-testid': 'formal-status' },
            [target.id, target.nodeId, target.commit ? String(target.commit).slice(0, 12) : '', statusLabel].filter((part) => part !== '').join(' · '))
          : null,
        headerInfo,
      ),
      h(
        'div',
        { className: 'rl-fw-top-actions' },
        target !== null && !showCreate ? h(LabButton, { label: t('ws.formal.save'), variant: 'ghost', disabled, testId: 'formal-save', onClick: () => { void saveDraft(); } }) : null,
        target !== null && !showCreate ? h(LabButton, { label: t('ws.formal.aiDraft'), variant: 'primary', disabled, testId: 'formal-ai-draft', onClick: () => { void runAiJob('formal.draft', {}); } }) : null,
      ),
    ),
    pending && !creating ? h('div', { className: 'rl-fw-pending', 'data-testid': 'formal-pending' }, pendingLabel) : null,
    error !== '' ? h('div', { className: 'rl-fw-error', role: 'alert' }, error) : null,
    creating
      ? h(
        'div',
        { className: 'rl-fw-create-wrap', 'data-testid': 'formal-create' },
        h(
          'div',
          { className: 'rl-fw-create-card' },
          h('div', { className: 'rl-fw-create-kicker' }, t('ws.formal.createKicker')),
          h('h2', null, t('ws.formal.newTarget')),
          h('p', { className: 'rl-fw-create-copy' }, t('ws.formal.createCopy')),
          h('label', { className: 'rl-fw-field' }, t('ws.formal.node'),
            h('select', {
              value: nodeId, 'data-testid': 'formal-node-select',
              onChange: (event) => {
                const value = firstString(event?.target?.value);
                setNodeId(value);
                void loadFiles(value);
              },
            },
              h('option', { value: '' }, t('ws.formal.selectNode')),
              nodeList.map((node) => h('option', { key: node.id, value: node.id }, `${firstString(node.id)} · ${firstString(node.title).slice(0, 80)}`)))),
          fileInfo.available === false
            ? h('p', { className: 'rl-hint rl-fw-warn' }, t('ws.formal.worktreeUnavailable', { reason: fileInfo.reason || t('ws.formal.noWorktree') }))
            : null,
          h('label', { className: 'rl-fw-field' }, t('ws.formal.titleLabel'),
            h('input', { type: 'text', value: createTitle, 'data-testid': 'formal-title-input', placeholder: t('ws.formal.titlePlaceholder'), onChange: (event) => setCreateTitle(firstString(event?.target?.value)) })),
          h('label', { className: 'rl-fw-field' }, t('ws.formal.requirement'),
            h('textarea', { value: createRequirement, rows: 3, 'data-testid': 'formal-requirement', placeholder: t('ws.formal.requirementPlaceholder'), onChange: (event) => setCreateRequirement(firstString(event?.target?.value)) })),
          h('div', { className: 'rl-fw-create-files' },
            h('label', { className: 'rl-fw-field' }, t('ws.formal.sourceFile'),
              h('select', { value: sourcePath, 'data-testid': 'formal-source-file', onChange: (event) => setSourcePath(firstString(event?.target?.value)) },
                h('option', { value: '' }, t('ws.formal.noSourceFile')),
                sourceOptions.map((file) => h('option', { key: file.path, value: file.path }, file.path)))),
            h('label', { className: 'rl-fw-field' }, t('ws.formal.disasmFile'),
              h('select', { value: disasmPath, 'data-testid': 'formal-disasm-file', onChange: (event) => setDisasmPath(firstString(event?.target?.value)) },
                h('option', { value: '' }, t('ws.formal.noDisasmFile')),
                sourceOptions.map((file) => h('option', { key: file.path, value: file.path }, file.path))))),
          h('div', { className: 'rl-fw-create-actions' },
            h(LabButton, { label: t('ws.formal.create'), variant: 'primary', disabled: busy !== '' || nodeId === '', testId: 'formal-create-submit', onClick: () => { void createTarget(); } }),
            target !== null ? h(LabButton, { label: t('ws.formal.back'), variant: 'ghost', disabled: busy !== '', onClick: () => setShowCreate(false) }) : null),
        ),
      )
      : h(
        React.Fragment,
        null,
        h(
          'nav',
          { className: 'rl-fw-tabs' },
          tabButton('formal-view-review', t('ws.formal.tabReview'), view === 'review', () => setView('review')),
          tabButton('formal-view-checkpoints', t('ws.formal.tabCheckpoints', { count: checkpointCount }), view === 'checkpoints', () => setView('checkpoints')),
        ),
        view === 'checkpoints'
          ? h(
            'div',
            { className: 'rl-fw-checkpoints-view' },
            h(TargetLibraryPanel, {
              projectId, target, disabled, t, onOpenLibrary,
              onLink: (pointId) => { void linkLibraryPoint(pointId, false); },
              onRefreshLink: (pointId) => { void linkLibraryPoint(pointId, true); },
              onReview: (checkpointId, checkpointStatus) => { void reviewCheckpoint(checkpointId, checkpointStatus); },
            }),
          )
          : h(
            'div',
            { className: 'rl-fw-review' },
            h(
              'div',
              { className: 'rl-fw-left' },
              h(
                'section',
                { className: 'rl-fw-panel' },
                h('div', { className: 'rl-fw-panel-head' },
                  h('span', { className: 'rl-fw-step' }, '1'),
                  h('span', { className: 'rl-fw-panel-title' }, t('ws.formal.stepCode')),
                  h('div', { className: 'rl-fw-seg' },
                    h('button', { type: 'button', className: apiTab === 'source' ? 'is-active' : '', 'data-testid': 'formal-tab-source', onClick: () => setApiTab('source') }, t('ws.formal.tabSource')),
                    h('button', { type: 'button', className: apiTab === 'disasm' ? 'is-active' : '', 'data-testid': 'formal-tab-disasm', onClick: () => setApiTab('disasm') }, t('ws.formal.disasmPane')))),
                h('div', { className: 'rl-fw-panel-meta' },
                  [target.source?.path || (sourceText.trim() !== '' ? t('ws.formal.pasted') : t('ws.formal.noSourceFile')),
                    target.disasm?.path || (disasmText.trim() !== '' ? t('ws.formal.pasted') : t('ws.formal.noDisasmFile'))].join('  ·  ')),
                h('textarea', {
                  className: 'rl-fw-code', style: { display: apiTab === 'source' ? 'block' : 'none' },
                  value: sourceText, disabled, spellCheck: false, placeholder: t('ws.formal.sourcePlaceholder'),
                  'data-testid': 'formal-source', onSelect: captureSelection('source'),
                  onChange: (event) => setSourceText(firstString(event?.target?.value)),
                }),
                h('textarea', {
                  className: 'rl-fw-code', style: { display: apiTab === 'disasm' ? 'block' : 'none' },
                  value: disasmText, disabled, spellCheck: false, placeholder: t('ws.formal.disasmPlaceholder'),
                  'data-testid': 'formal-disasm', onSelect: captureSelection('disasm'),
                  onChange: (event) => setDisasmText(firstString(event?.target?.value)),
                }),
              ),
              h(
                'section',
                { className: 'rl-fw-panel' },
                h('div', { className: 'rl-fw-panel-head' },
                  h('span', { className: 'rl-fw-step' }, '2'),
                  h('span', { className: 'rl-fw-panel-title' }, t('ws.formal.stepFormal')),
                  h('div', { className: 'rl-fw-seg' },
                    h('button', { type: 'button', className: formalTab === 'model' ? 'is-active' : '', 'data-testid': 'formal-tab-model', onClick: () => setFormalTab('model') }, t('ws.formal.tabModel')),
                    h('button', { type: 'button', className: formalTab === 'spec' ? 'is-active' : '', 'data-testid': 'formal-tab-spec', onClick: () => setFormalTab('spec') }, t('ws.formal.spec')))),
                h('div', { className: 'rl-fw-panel-meta' },
                  t('ws.formal.author.' + firstString((formalTab === 'model' ? target.model?.author : target.spec?.author) || 'none'))),
                h('textarea', {
                  className: 'rl-fw-code', style: { display: formalTab === 'model' ? 'block' : 'none' },
                  value: modelText, disabled, spellCheck: false, placeholder: t('ws.formal.modelPlaceholder'),
                  'data-testid': 'formal-model', onSelect: captureSelection('model'),
                  onChange: (event) => setModelText(firstString(event?.target?.value)),
                }),
                h('textarea', {
                  className: 'rl-fw-code', style: { display: formalTab === 'spec' ? 'block' : 'none' },
                  value: specText, disabled, spellCheck: false, placeholder: t('ws.formal.specPlaceholder'),
                  'data-testid': 'formal-spec', onSelect: captureSelection('spec'),
                  onChange: (event) => setSpecText(firstString(event?.target?.value)),
                }),
              ),
            ),
            h(
              'aside',
              { className: 'rl-fw-assistant' },
              h('div', { className: 'rl-fw-panel-head' },
                h('span', { className: 'rl-fw-step' }, '3'),
                h('span', { className: 'rl-fw-panel-title' }, t('ws.formal.stepAssistant')),
                h(LabButton, { label: t('ws.formal.aiDecision'), disabled, testId: 'formal-ai-decision', onClick: () => { void sendSelection('decision'); } })),
              h('p', { className: 'rl-fw-panel-help' }, t('ws.formal.assistantHelp')),
              h(
                'div',
                { className: 'rl-fw-messages', 'data-testid': 'formal-messages' },
                messages.length === 0
                  ? h('div', { className: 'rl-fw-empty' }, t('ws.formal.noMessages'))
                  : messages.map((message, index) => h('div', {
                    key: 'formal-message-' + index,
                    className: 'rl-fw-msg rl-fw-msg-' + firstString(message.role || 'human') + (message.kind === 'error' ? ' is-error' : ''),
                  },
                    h('div', { className: 'rl-fw-msg-role' }, message.role === 'agent' ? 'AI' : t('ws.formal.you')),
                    message.selection
                      ? h('div', { className: 'rl-fw-msg-selection' }, (message.pane || '') + ' · ' + String(message.selection).slice(0, 240))
                      : null,
                    h('div', { className: 'rl-fw-msg-text' }, firstString(message.text)))),
              ),
              selection === null
                ? null
                : h('div', { className: 'rl-fw-selection', 'data-testid': 'formal-selection' },
                  h('div', { className: 'rl-fw-selection-text' }, t('ws.formal.selection') + ': ' + selectionLabel),
                  h(LabButton, { label: t('ws.formal.clearSelection'), variant: 'ghost', onClick: () => setSelection(null) })),
              h('div', { className: 'rl-fw-input-row' },
                h('textarea', {
                  className: 'rl-fw-input', value: input, rows: 2, disabled,
                  'data-testid': 'formal-input', placeholder: t('ws.formal.inputPlaceholder'),
                  onChange: (event) => setInput(firstString(event?.target?.value)),
                }),
                h(LabButton, { label: t('ws.formal.explainSelected'), disabled: disabled || selection === null, testId: 'formal-explain', onClick: () => { void sendSelection('explain'); } }),
                h(LabButton, { label: t('ws.formal.send'), variant: 'primary', disabled: disabled || (input.trim() === '' && selection === null), testId: 'formal-send', onClick: () => { void sendSelection(selection === null ? 'ask' : 'explain'); } })),
              h('div', { className: 'rl-fw-review-row' },
                h('input', {
                  type: 'text', value: note, disabled, 'data-testid': 'formal-review-note',
                  placeholder: t('ws.formal.reviewNote'), onChange: (event) => setNote(firstString(event?.target?.value)),
                }),
                h(LabButton, { label: t('ws.formal.approve'), variant: 'primary', disabled: !canApprove, testId: 'formal-approve', onClick: () => { void review('approved'); } }),
                h(LabButton, { label: t('ws.formal.requestChanges'), disabled, testId: 'formal-changes', onClick: () => { void review('changes'); } }),
                h(LabButton, { label: t('ws.formal.reject'), disabled, testId: 'formal-reject', onClick: () => { void review('rejected'); } })),
            ),
          ),
      ),
    h('div', { className: 'rl-fw-footer' },
      h('span', null, t('ws.formal.footerHint')),
      savedAt > 0 ? h('span', { className: 'rl-fw-saved', 'data-testid': 'formal-saved' }, t('ws.formal.saved')) : null),
  ));
}
