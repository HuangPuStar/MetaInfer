// #region workspace
/** Full workspace: top bar, node rail, DAG canvas, inspector, log and transcript drawer. */
/** Reconstruct the visible DAG at a point in time from node/event timestamps. */
/**
 * Context menu rendered outside the canvas (question thread, lists).
 *
 * Uses the same items and CSS as the DAG menu, so a right-click in a list offers
 * exactly what a right-click on the canvas would.
 */
function FloatingNodeMenu({ items, x, y, t, onClose }) {
  const [openSubmenu, setOpenSubmenu] = React.useState(null);
  React.useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const onDown = (event) => {
      const target = event?.target;
      if (typeof target?.closest === 'function' && target.closest('.rl-dag-menu-floating')) return;
      onClose();
    };
    const onKey = (event) => { if (event?.key === 'Escape') onClose(); };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [onClose]);
  const level = (list, depth, style) => h(
    'div',
    {
      className: 'rl-dag-menu rl-dag-menu-floating' + (depth > 0 ? ' rl-dag-menu-sub' : ''),
      role: 'menu',
      style,
      onPointerDown: (event) => event?.stopPropagation(),
    },
    list.map((item) => {
      if (item?.kind === 'separator') return h('div', { key: 'sep-' + depth + '-' + item.key, className: 'rl-dag-menu-sep' });
      const children = Array.isArray(item.children) ? item.children : [];
      const open = children.length > 0 && openSubmenu === item.key;
      return h('div', { key: 'wrap-' + item.key, className: 'rl-dag-menu-wrap' },
        h('button', {
          type: 'button',
          role: 'menuitem',
          className: 'rl-dag-menu-item' + (open ? ' rl-dag-menu-item-open' : ''),
          onClick: (event) => {
            if (children.length > 0) { event?.stopPropagation?.(); setOpenSubmenu(open ? null : item.key); return; }
            onClose();
            item.run?.();
          },
        },
        h('span', { className: 'rl-dag-menu-label' }, item.label),
        children.length > 0 ? h('span', { className: 'rl-dag-menu-arrow' }, '▸') : null),
        open ? level(children, depth + 1, { top: 0, left: '100%' }) : null);
    }),
  );
  const viewWidth = typeof window !== 'undefined' ? window.innerWidth : 1200;
  const viewHeight = typeof window !== 'undefined' ? window.innerHeight : 800;
  const position = clampMenuPosition(x, y, 220, Math.min(480, 16 + asArray(items).length * 29), viewWidth, viewHeight);
  return h('div', {
    className: 'rl-floating-menu-layer',
    'data-testid': 'floating-node-menu',
    style: { position: 'fixed', left: position.x, top: position.y, zIndex: 100001 },
  }, level(items, 0, { position: 'static' }));
}

/**
 * Destructive-action confirmation.
 *
 * Deletions and state-closing edits ask first. The provider lives in the workspace
 * so the dialog is always the topmost surface; components use this context instead
 * of window.confirm (which is unavailable in the plugin webview and in probes).
 */
const ConfirmContext = React.createContext(null);

function useConfirmRequest() {
  return React.useContext(ConfirmContext);
}

/**
 * Single allocator for floating-window depth.
 *
 * Every surface (node detail, rail, history, WAL record, favorites, collections,
 * slices, questions) draws its z from one sequence, so "opened later" always means
 * "on top". A second counter is how the WAL record once ended up under the history
 * window it was opened from.
 */
function createZAllocator(start = 100) {
  let current = Number.isFinite(start) ? start : 100;
  return () => { current += 1; return current; };
}

/** Merge a drag's moves into a view's existing pins (never replace the map). */
function mergePins(current, moves) {
  const merged = { ...asObject(current) };
  for (const move of asArray(moves)) {
    const id = firstString(move?.id);
    if (id === '' || !Number.isFinite(Number(move?.x)) || !Number.isFinite(Number(move?.y))) continue;
    merged[id] = { x: Math.round(Number(move.x)), y: Math.round(Number(move.y)) };
  }
  return merged;
}

/**
 * Selection after focusing one node.
 *
 * Focus (anchor) and membership are different things: focusing must add the node
 * or keep the set, never replace it. Collapsing a multi-selection to one node was
 * the bug — every `setSelectedId` call site did exactly that.
 */
function selectionAfterFocus(current, id) {
  const next = new Set(current instanceof Set ? current : new Set(current ?? []));
  const key = id === null || id === undefined ? '' : String(id);
  // Seed only when the operator has nothing selected yet. Navigating to a node
  // (search, rail, WAL) must not silently grow the set they will later act on.
  if (key !== '' && next.size === 0) next.add(key);
  return next;
}

/** Coordinates of `ids` in a layout, rounded, as a view's pins map. */
function pinsForNodes(positions, ids) {
  const pins = {};
  if (!(positions instanceof Map)) return pins;
  for (const id of asArray(ids)) {
    const point = positions.get(firstString(id));
    if (point === undefined) continue;
    pins[firstString(id)] = { x: Math.round(point.x), y: Math.round(point.y) };
  }
  return pins;
}

/**
 * Overlay a view's pins on the computed layout.
 *
 * Pins win only for the nodes they name; everything else keeps its automatic
 * position. Because pins belong to a slice, the same node can sit at different
 * coordinates in different views.
 */
function applyPinnedLayout(layout, pins) {
  const points = asObject(pins);
  const ids = Object.keys(points);
  if (ids.length === 0) return layout;
  const positions = new Map(layout.positions);
  for (const id of ids) {
    const point = asObject(points[id]);
    if (!Number.isFinite(Number(point.x)) || !Number.isFinite(Number(point.y))) continue;
    if (!positions.has(id)) continue;
    positions.set(id, { x: Number(point.x), y: Number(point.y) });
  }
  return { ...layout, positions };
}

/**
 * Attention tiers for the change digest (docs/12 §8).
 *
 * interrupt: the operator may need to act now (a failure, a proposal, a question).
 * summary:   worth reading on return (new conclusions, answers, clusters).
 * fold:      everything else, collapsed by default.
 */
function walTierOf(entry) {
  const kind = firstString(asObject(entry).kind);
  const payload = asObject(asObject(entry).payload);
  if (kind === 'node.status') {
    const next = firstString(asObject(payload.after).status);
    if (next === 'failed' || next === 'cancelled') return 'interrupt';
    if (next === 'completed') return 'summary';
    return 'fold';
  }
  if (kind === 'question.created') return 'interrupt';
  if (kind === 'question.answered' || kind === 'collection.created' || kind === 'node.created') return 'summary';
  if (kind === 'favorite.added' || kind === 'favorite.removed' || kind === 'attribute.set') return 'fold';
  return 'fold';
}

/** Counts per tier for a list of WAL entries. */
function summarizeWalTiers(entries) {
  const out = { interrupt: 0, summary: 0, fold: 0, total: 0 };
  for (const entry of asArray(entries)) {
    const tier = walTierOf(entry);
    out[tier] = (out[tier] ?? 0) + 1;
    out.total += 1;
  }
  return out;
}

/** Kind chips offered by the WAL query form (matches host/wal.js). */
const WAL_KIND_OPTIONS = Object.freeze([
  'node.created', 'node.status', 'node.priority', 'node.title', 'node.updated', 'node.removed', 'node.snapshot',
]);

/**
 * Full change dialog.
 *
 * The table has one line per entry, so a multi-field change is necessarily
 * clipped there; this dialog shows the whole record: identity, the before/after
 * table for the fields that changed, and the raw payload.
 */
function WalDetailDialog({ entry, t, onClose, onSelectNode, geometry, onGeometry, onRaise }) {
  if (entry === null || entry === undefined) return null;
  const payload = asObject(entry.payload);
  const before = asObject(payload.before);
  const after = asObject(payload.after);
  const changed = asArray(payload.changed).map((value) => firstString(value)).filter((value) => value !== '');
  const fieldValue = (source, field) => {
    const value = source[field];
    if (value === undefined || value === null || value === '') return '—';
    return String(value);
  };
  const box = geometry !== null && typeof geometry === 'object'
    ? geometry
    : { x: 240, y: 120, w: 640, h: 500 };
  return h(FloatWindow, {
    geometry: box,
    zIndex: box.z ?? 28,
    title: t('ws.wal.detailTitle'),
    meta: '#' + String(entry.projectSeq ?? entry.seq ?? ''),
    t,
    testId: 'wal-detail',
    modifier: 'rl-wal-detail-window',
    onGeometry,
    onClose,
    onFocus: () => { if (typeof onRaise === 'function') onRaise(); },
  }, h(
    'div',
    { className: 'rl-wal-detail-body' },
    h(
      'div',
      { className: 'rl-info-grid' },
      h(LabInfoRow, { label: t('ws.wal.seq'), value: String(entry.projectSeq ?? entry.seq ?? ''), mono: true }),
      h(LabInfoRow, { label: t('ws.wal.globalSeq'), value: String(entry.globalSeq ?? entry.seq ?? ''), mono: true }),
      h(LabInfoRow, { label: t('ws.wal.kind'), value: firstString(entry.kind), mono: true }),
      h(LabInfoRow, { label: t('ws.wal.at'), value: formatDateTime(Number(entry.at) || 0, t) }),
      firstString(entry.nodeId) === ''
        ? null
        : h('div', { className: 'rl-info-row' },
            h('span', { className: 'rl-info-label' }, t('ws.wal.node')),
            h('button', {
              type: 'button',
              className: 'rl-link-btn',
              onClick: () => onSelectNode(firstString(entry.nodeId)),
            }, firstString(entry.nodeId))),
    ),
    changed.length > 0
      ? h(
          'div',
          { className: 'rl-section' },
          h('h3', { className: 'rl-section-title' }, t('ws.wal.detailChanged')),
          h(
            'div',
            { className: 'rl-wal-diff', role: 'table' },
            h('div', { className: 'rl-wal-diff-row rl-wal-diff-head', role: 'row' },
              h('span', { role: 'columnheader' }, t('ws.wal.field')),
              h('span', { role: 'columnheader' }, t('ws.wal.before')),
              h('span', { role: 'columnheader' }, t('ws.wal.after'))),
            changed.map((field) => h(
              'div',
              { key: 'diff-' + field, className: 'rl-wal-diff-row', role: 'row' },
              h('span', { role: 'cell', className: 'rl-wal-diff-field' }, field),
              h('span', { role: 'cell' }, fieldValue(before, field)),
              h('span', { role: 'cell' }, fieldValue(after, field)),
            )),
          ),
        )
      : null,
    h(
      'div',
      { className: 'rl-section' },
      h('h3', { className: 'rl-section-title' }, t('ws.wal.detailPayload')),
      h('pre', { className: 'rl-wal-json', 'data-testid': 'wal-detail-json' }, JSON.stringify(payload, null, 2)),
    ),
  ));
}

/** One-line summary of a WAL payload, for the results table. */
function walSummaryOf(entry, t) {
  const payload = asObject(entry?.payload);
  const kind = firstString(entry?.kind);
  if (kind === 'node.removed') return firstString(payload.title) || '—';
  if (kind === 'node.created' || kind === 'node.snapshot') {
    const bits = [firstString(payload.status), firstString(payload.title)].filter((value) => value !== '');
    return bits.join(' · ') || '—';
  }
  const before = asObject(payload.before);
  const after = asObject(payload.after);
  const changed = asArray(payload.changed).map((value) => firstString(value)).filter(Boolean);
  const parts = [];
  for (const field of changed) {
    if (field === 'status' || field === 'priority' || field === 'title') {
      parts.push(field + ': ' + (firstString(before[field]) || '—') + ' → ' + (firstString(after[field]) || '—'));
    } else {
      parts.push(field);
    }
  }
  return parts.join(' · ') || t('ws.wal.noDetail');
}

/**
 * Human query surface for the DAG write-ahead log.
 *
 * The log is the "what changed since" feed that schedulers and agents use
 * programmatically; this panel is the same query surface for a person, with the
 * seq range, filters and cursor paging exposed directly.
 */
function WalLogPanel({ projectId, onSelect, onDetail, t }) {
  const [fromSeq, setFromSeq] = React.useState('0');
  const [toSeq, setToSeq] = React.useState('');
  const [nodeId, setNodeId] = React.useState('');
  const [kinds, setKinds] = React.useState([]);
  const [limit, setLimit] = React.useState(50);
  const [state, setState] = React.useState({ phase: 'idle', rows: [], cursor: null, hasMore: false, latestSeq: 0, order: 'asc', error: '' });
  const orderRef = React.useRef('asc');
  const aliveRef = React.useRef(true);
  React.useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  const load = React.useCallback(async (options = {}) => {
    const nextOrder = options.order === 'desc'
      ? 'desc'
      : (options.order === 'asc' ? 'asc' : (orderRef.current === 'desc' ? 'desc' : 'asc'));
    orderRef.current = nextOrder;
    const query = {
      fromSeq: options.fromSeq === undefined ? (Number(fromSeq) || 0) : options.fromSeq,
      toSeq: options.toSeq === undefined ? (Number(toSeq) || undefined) : options.toSeq,
      nodeId,
      kinds,
      limit,
      cursor: options.cursor === undefined ? null : options.cursor,
      order: nextOrder,
    };
    setState((previous) => ({ ...previous, phase: 'loading', order: nextOrder, error: '' }));
    try {
      const data = await api.fetchWal(projectId, query, t);
      if (!aliveRef.current) return;
      const rows = asArray(asObject(data).entries);
      setState({
        phase: 'ready',
        rows,
        cursor: firstString(asObject(data).nextCursor) || null,
        hasMore: asObject(data).hasMore === true,
        latestSeq: Number(asObject(data).latestSeq) || 0,
        order: nextOrder,
        error: '',
        loadedAt: Date.now(),
      });
    } catch (error) {
      if (!aliveRef.current) return;
      setState({ phase: 'error', rows: [], cursor: null, hasMore: false, latestSeq: 0, order: nextOrder, error: describeError(error, t) });
    }
  }, [projectId, fromSeq, toSeq, nodeId, kinds, limit, t]);

  // First open loads the newest page so the panel is never empty on arrival.
  React.useEffect(() => {
    let cancelled = false;
    (async () => {
      orderRef.current = 'asc';
      setState((previous) => ({ ...previous, phase: 'loading', order: 'asc' }));
      try {
        const latest = await api.fetchWal(projectId, { limit: 1, order: 'desc' }, t);
        if (cancelled || !aliveRef.current) return;
        const newest = Number(asObject(latest).latestSeq) || 0;
        const start = Math.max(0, newest - limit);
        setFromSeq(String(start));
        const data = await api.fetchWal(projectId, { fromSeq: start, limit }, t);
        if (cancelled || !aliveRef.current) return;
        setState({
          phase: 'ready',
          rows: asArray(asObject(data).entries),
          cursor: firstString(asObject(data).nextCursor) || null,
          hasMore: asObject(data).hasMore === true,
          latestSeq: Number(asObject(data).latestSeq) || newest,
          order: 'asc',
          error: '',
          loadedAt: Date.now(),
        });
      } catch (error) {
        if (cancelled || !aliveRef.current) return;
        setState({ phase: 'error', rows: [], cursor: null, hasMore: false, latestSeq: 0, order: 'asc', error: describeError(error, t) });
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, t]);

  const toggleKind = (kind) => setKinds((previous) => (previous.includes(kind) ? previous.filter((value) => value !== kind) : [...previous, kind]));
  const rows = state.rows;
  return h(
    'div',
    { className: 'rl-wal-panel', 'data-testid': 'wal-panel' },
    h(
      'div',
      { className: 'rl-wal-form' },
      h(LabField, { label: t('ws.wal.fromSeq') },
        h('input', { className: 'rl-input', value: fromSeq, onChange: (event) => setFromSeq(event.target.value), onInput: (event) => setFromSeq(event.target.value), inputMode: 'numeric' })),
      h(LabField, { label: t('ws.wal.toSeq') },
        h('input', { className: 'rl-input', value: toSeq, onChange: (event) => setToSeq(event.target.value), onInput: (event) => setToSeq(event.target.value), inputMode: 'numeric', placeholder: t('ws.wal.toSeqPlaceholder') })),
      h(LabField, { label: t('ws.wal.nodeId') },
        h('input', { className: 'rl-input', value: nodeId, onChange: (event) => setNodeId(event.target.value), onInput: (event) => setNodeId(event.target.value), placeholder: 'n-0001' })),
      h(LabField, { label: t('ws.wal.limit') },
        h(LabSelect, {
          value: String(limit),
          options: [25, 50, 100, 200].map((size) => ({ value: String(size), label: String(size) })),
          ariaLabel: t('ws.wal.limit'),
          onChange: (event) => setLimit(Number(event.target.value) || 50),
        })),
    ),
    h(
      'div',
      { className: 'rl-wal-kinds' },
      WAL_KIND_OPTIONS.map((kind) => h('button', {
        key: 'wal-kind-' + kind,
        type: 'button',
        className: 'rl-chip rl-chip-mono' + (kinds.includes(kind) ? ' rl-chip-active' : ''),
        'aria-pressed': kinds.includes(kind),
        onClick: () => toggleKind(kind),
      }, kind)),
    ),
    h(
      'div',
      { className: 'rl-wal-actions' },
      h(LabButton, { label: t('ws.wal.query'), variant: 'primary', onClick: () => { void load({ cursor: null, order: 'asc' }); } }),
      h(LabButton, { label: t('ws.wal.latest'), onClick: () => { setFromSeq('0'); setToSeq(''); void load({ cursor: null, fromSeq: 0, toSeq: undefined, order: 'desc' }); } }),
      h(LabButton, { label: t('ws.wal.nextPage'), disabled: state.hasMore !== true, onClick: () => { void load({ cursor: state.cursor, order: state.order }); } }),
      h('span', { className: 'rl-hint' }, t('ws.wal.statusLine', { latest: state.latestSeq, count: rows.length }))),
    state.phase === 'error' ? h('p', { className: 'rl-error-text', role: 'alert' }, state.error) : null,
    state.phase === 'loading' ? h(LabLoading, { label: t('common.loading') }) : null,
    state.phase === 'ready' && rows.length === 0 ? h('p', { className: 'rl-hint' }, t('ws.wal.empty')) : null,
    rows.length === 0 ? null : h(
      'div',
      { className: 'rl-wal-table', role: 'table' },
      h(
        'div',
        { className: 'rl-wal-row rl-wal-row-head', role: 'row' },
        h('span', { role: 'columnheader' }, 'seq'),
        h('span', { role: 'columnheader' }, t('ws.wal.at')),
        h('span', { role: 'columnheader' }, t('ws.wal.kind')),
        h('span', { role: 'columnheader' }, t('ws.wal.node')),
        h('span', { role: 'columnheader' }, t('ws.wal.summary')),
        h('span', { role: 'columnheader' }, ''),
      ),
      rows.map((entry) => h(
        'div',
        { key: 'wal-' + String(entry.globalSeq ?? entry.seq), className: 'rl-wal-row', role: 'row' },
        h('span', {
          className: 'rl-wal-seq',
          role: 'cell',
          title: t('ws.wal.globalSeq') + ' ' + String(entry.globalSeq ?? entry.seq),
        }, String(entry.projectSeq ?? entry.seq)),
        h('span', { role: 'cell' }, formatDateTime(Number(entry.at) || 0, t)),
        h('span', { role: 'cell' }, h('span', { className: 'rl-chip rl-chip-mono' }, firstString(entry.kind))),
        h('span', { role: 'cell' },
          firstString(entry.nodeId) === ''
            ? '—'
            : h('button', {
                type: 'button',
                className: 'rl-link-btn',
                onClick: () => onSelect(firstString(entry.nodeId)),
              }, firstString(entry.nodeId))),
        h('button', {
          type: 'button',
          className: 'rl-wal-summary rl-wal-summary-btn',
          title: t('ws.wal.detail'),
          onClick: () => onDetail(entry),
        }, walSummaryOf(entry, t)),
        h('button', {
          type: 'button',
          className: 'rl-link-btn',
          onClick: () => onDetail(entry),
        }, t('ws.wal.detail')),
      )),
    ),
  );
}

/**
 * "History" module: the human query for the WAL and the DAG growth replay share
 * one dialog, because they answer the same question from two directions
 * (what changed vs what the graph looked like at a moment).
 */
/** Process replay: the browsing/research actions in order (not node state). */
function ProcessTimeline({ projectId, t }) {
  const [rows, setRows] = React.useState([]);
  const [error, setError] = React.useState('');
  React.useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    (async () => {
      try {
        const data = await api.fetchWal(projectId, {
          kinds: ['question.created', 'question.answered', 'collection.created', 'slice.created', 'favorite.added', 'attribute.set'],
          limit: 200,
          order: 'desc',
        }, t);
        if (cancelled) return;
        setRows(asArray(asObject(data).entries));
      } catch (reason) {
        if (!cancelled && !isAbortError(reason)) setError(describeError(reason, t));
      }
    })();
    return () => { cancelled = true; controller.abort(); };
  }, [projectId, t]);
  if (error !== '') return h('p', { className: 'rl-error-text', role: 'alert' }, error);
  if (rows.length === 0) return h('p', { className: 'rl-hint' }, t('ws.process.empty'));
  return h(
    'div',
    { className: 'rl-process-list', 'data-testid': 'process-timeline' },
    rows.map((row) => h('div', { key: 'process-' + row.seq, className: 'rl-process-row' },
      h('span', { className: 'rl-process-seq' }, String(row.projectSeq ?? row.seq)),
      h('span', { className: 'rl-process-time' }, formatDateTime(Number(row.at) || 0, t)),
      h('span', { className: 'rl-chip rl-chip-mono' }, firstString(row.kind)),
      h('span', { className: 'rl-process-payload' }, JSON.stringify(asObject(row.payload))),
    )),
  );
}

function HistoryModal({ open, tab, onTab, onClose, walPanel, replayPanel, processPanel, geometry, onGeometry, onRaise, t }) {
  if (open !== true) return null;
  const tabs = [
    { id: 'wal', label: t('ws.history.tab.wal') },
    { id: 'process', label: t('ws.history.tab.process') },
    { id: 'replay', label: t('ws.history.tab.replay') },
  ];
  const active = tab === 'replay' ? 'replay' : (tab === 'process' ? 'process' : 'wal');
  const box = geometry !== null && typeof geometry === 'object'
    ? geometry
    : { x: 180, y: 96, w: 820, h: 560 };
  return h(FloatWindow, {
    geometry: box,
    zIndex: box.z ?? 26,
    title: t('ws.history.title'),
    tabs,
    tab: active,
    onTab,
    t,
    testId: 'history-modal',
    modifier: 'rl-history-window',
    onGeometry,
    onClose,
    onFocus: () => { if (typeof onRaise === "function") onRaise(); },
  }, active === 'wal' ? walPanel : (active === 'process' ? processPanel : replayPanel));
}

function replaySnapshot(data, at) {
  const nodes = asArray(asObject(data).nodes);
  const edges = asArray(asObject(data).edges);
  const events = asArray(asObject(data).events);
  const created = new Map();
  const status = new Map();
  for (const node of nodes) {
    const stamps = asObject(node?.timestamps);
    const createdAt = Number(stamps.createdAt ?? node?.createdAt ?? 0);
    if (createdAt > 0 && createdAt <= at) {
      created.set(node?.id, createdAt);
      status.set(node?.id, firstString(node?.status) === 'proposed' ? 'proposed' : 'planned');
    }
  }
  for (const event of events) {
    if (Number(event?.at) > at) continue;
    const id = firstString(event?.nodeId, asObject(event?.data)?.nodeId);
    if (!id) continue;
    const type = firstString(event?.type);
    if (type === 'node/created' || type === 'node/proposed') {
      if (!created.has(id)) created.set(id, Number(event?.at) || 0);
      status.set(id, type === 'node/proposed' ? 'proposed' : 'planned');
    } else if (type === 'node/approved' || type === 'node/retried' || type === 'node/escalated') {
      status.set(id, 'planned');
    } else if (type === 'node/started') {
      status.set(id, 'running');
    } else if (type === 'node/completed') {
      status.set(id, 'completed');
    } else if (type === 'node/failed' || type === 'node/timeout' || type === 'node/resource_lost') {
      status.set(id, 'failed');
    } else if (type === 'node/cancelled' || type === 'node/rejected') {
      status.set(id, 'cancelled');
    }
  }
  const visible = new Set();
  const resultNodes = [];
  for (const node of nodes) {
    if (!created.has(node?.id)) continue;
    visible.add(node?.id);
    resultNodes.push({ ...node, status: status.get(node?.id) || node?.status });
  }
  const resultEdges = edges.filter((edge) => visible.has(edge.from) && visible.has(edge.to));
  return { nodes: resultNodes, edges: resultEdges };
}

/** Timeline bar for dragging through DAG growth history. */

/** Timeline bar for dragging through DAG growth history. */
function ReplayBar({ data, at, playing, loading, error, onChange, onTogglePlay, onClose, t }) {
  const safeAt = finiteNumber(at) ?? 0;
  const startAt = finiteNumber(asObject(data).startAt) ?? safeAt;
  const endAt = Math.max(startAt, finiteNumber(asObject(data).endAt) ?? Math.max(startAt, safeAt));
  const duration = Math.max(1, endAt - startAt);
  const value = Math.max(startAt, Math.min(endAt, safeAt));
  const formatBound = (ts) => (ts > 0 ? new Date(ts).toLocaleString() : '—');
  return h(
    'div',
    { className: 'rl-replay-bar', role: 'region', 'aria-label': t('replay.title') },
    h('span', { className: 'rl-replay-label' }, t('replay.title')),
    h('button', {
      type: 'button',
      className: 'rl-replay-play',
      title: playing ? t('replay.pause') : t('replay.play'),
      disabled: loading || error !== '',
      onClick: onTogglePlay,
    }, playing ? '❚❚' : '▶'),
    h('span', { className: 'rl-replay-bound' }, formatBound(startAt)),
    h('input', {
      className: 'rl-replay-range',
      type: 'range',
      min: 0,
      max: duration,
      step: 1000,
      value: value - startAt,
      disabled: loading || error !== '',
      onChange: (event) => onChange(startAt + (finiteNumber(event?.target?.value) ?? 0)),
    }),
    h('span', { className: 'rl-replay-bound' }, formatBound(endAt)),
    h('span', { className: 'rl-replay-now' }, formatBound(value)),
    loading ? h('span', { className: 'rl-replay-hint' }, t('replay.loading')) : null,
    error !== '' ? h('span', { className: 'rl-replay-error' }, error) : null,
    h(LabButton, { label: t('replay.close'), variant: 'ghost', onClick: onClose }),
  );
}
