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
