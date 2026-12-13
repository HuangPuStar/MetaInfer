/** Minimal dependency-free SVG line chart for a dashboard widget. */
function DashboardChart({ series, t }) {
  const list = asArray(series).filter((item) => asArray(asObject(item).points).length > 0);
  if (list.length === 0) return h('p', { className: 'rl-dw-text' }, t('dashboard.chartEmpty'));
  const all = [];
  for (const item of list) for (const point of asArray(asObject(item).points)) all.push(Number(asObject(point).y) || 0);
  const minY = Math.min(...all);
  const maxY = Math.max(...all);
  const span = Math.max(1, maxY - minY);
  const width = 320;
  const height = 132;
  const left = 8;
  const top = 8;
  const bottom = 20;
  const plotW = width - left - 8;
  const plotH = height - top - bottom;
  const colors = ['#60a5fa', '#f59e0b', '#34d399', '#f472b6'];
  const paths = list.map((item, seriesIndex) => {
    const points = asArray(asObject(item).points);
    const coords = points.map((point, index) => {
      const x = points.length <= 1 ? left : left + (plotW * index) / (points.length - 1);
      const y = top + plotH - ((Number(asObject(point).y) || 0) - minY) / span * plotH;
      return x.toFixed(1) + ',' + y.toFixed(1);
    });
    return { name: firstString(asObject(item).name) || 'series ' + (seriesIndex + 1), points: coords.join(' '), color: colors[seriesIndex % colors.length], last: points[points.length - 1] };
  });
  return h(
    'div',
    { className: 'rl-dw-chart' },
    h(
      'svg',
      { viewBox: '0 0 ' + width + ' ' + height, role: 'img', 'aria-label': t('dashboard.chart'), preserveAspectRatio: 'none' },
      h('line', { x1: left, y1: top + plotH, x2: left + plotW, y2: top + plotH, stroke: 'var(--dsw-alias-border-l2)', strokeWidth: 0.5 }),
      ...paths.map((path) => h('polyline', {
        key: path.name,
        points: path.points,
        fill: 'none',
        stroke: path.color,
        strokeWidth: 1.6,
        strokeLinejoin: 'round',
        strokeLinecap: 'round',
      })),
    ),
    h('div', { className: 'rl-dw-legend' }, paths.map((path) => h('span', { key: path.name, className: 'rl-dw-legend-item' },
      h('i', { className: 'rl-dw-legend-dot', style: { background: path.color } }),
      path.name + (path.last ? ' · ' + String(asObject(path.last).y) : ''),
    ))),
  );
}

const DASH_GRID = 8;
const DASH_GAP = 12;
const DASH_PAD = 16;

function dashSnap(value, targets, threshold = 8) {
  let best = Number(value);
  let bestDistance = threshold + 1;
  for (const target of targets) {
    const distance = Math.abs(Number(value) - target);
    if (distance < bestDistance) { bestDistance = distance; best = target; }
  }
  const grid = Math.round(Number(value) / DASH_GRID) * DASH_GRID;
  if (Math.abs(Number(value) - grid) <= 4 && Math.abs(Number(value) - grid) < bestDistance) {
    best = grid;
    bestDistance = Math.abs(Number(value) - grid);
  }
  return bestDistance <= threshold ? best : Number(value);
}

function dashTargets(widgets, exceptId) {
  const xs = [];
  const ys = [];
  for (const widget of widgets) {
    if (widget.id === exceptId) continue;
    const layout = asObject(widget.layout);
    const x = Number(layout.x) || 0;
    const y = Number(layout.y) || 0;
    const width = Number(layout.w) || 0;
    const height = Number(layout.h) || 0;
    xs.push(x, x + width / 2, x + width);
    ys.push(y, y + height / 2, y + height);
  }
  return { xs, ys };
}

function dashOverlaps(a, b) {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

/** Move widgets that collide with a resized widget to its right or below. */
function pushDashboardWidgets(widgets, fixedId, canvasWidth) {
  const fixed = widgets.find((widget) => widget.id === fixedId);
  if (!fixed) return widgets;
  const placed = [{ id: fixed.id, ...asObject(fixed.layout) }];
  const rest = widgets
    .filter((widget) => widget.id !== fixedId)
    .sort((a, b) => (Number(asObject(a.layout).y) || 0) - (Number(asObject(b.layout).y) || 0) || (Number(asObject(a.layout).x) || 0) - (Number(asObject(b.layout).x) || 0));
  const limit = Math.max(320, Number(canvasWidth) || 1200);
  for (const widget of rest) {
    const layout = asObject(widget.layout);
    let next = {
      x: Number(layout.x) || DASH_PAD,
      y: Number(layout.y) || DASH_PAD,
      w: Number(layout.w) || 280,
      h: Number(layout.h) || 160,
    };
    let guard = 0;
    while (guard++ < 80) {
      const blockers = placed.filter((other) => dashOverlaps(next, other));
      if (blockers.length === 0) break;
      const right = Math.max(...blockers.map((other) => other.x + other.w)) + DASH_GAP;
      const below = Math.max(...blockers.map((other) => other.y + other.h)) + DASH_GAP;
      if (right + next.w <= limit - DASH_PAD) {
        next.x = right;
      } else {
        next.x = DASH_PAD;
        next.y = below;
      }
    }
    placed.push({ id: widget.id, ...next });
  }
  const byId = new Map(placed.map((layout) => [layout.id, layout]));
  return widgets.map((widget) => {
    const layout = byId.get(widget.id);
    return layout ? { ...widget, layout } : widget;
  });
}

/** One draggable dashboard widget. */
function dashboardAge(ms, t) {
  if (!Number.isFinite(ms) || ms < 60_000) return t('dashboard.ageNow');
  if (ms < 3_600_000) return t('dashboard.ageMinutes', { count: Math.floor(ms / 60_000) });
  return t('dashboard.ageHours', { count: Math.floor(ms / 3_600_000) });
}

function DashboardWidget({ widget, widgets, events, onLayout, onConfigure, t }) {
  const [dragging, setDragging] = React.useState(null);
  const [resizing, setResizing] = React.useState(null);
  const pointerCleanupRef = React.useRef(null);
  React.useEffect(() => () => {
    if (typeof pointerCleanupRef.current === 'function') {
      pointerCleanupRef.current();
      pointerCleanupRef.current = null;
    }
  }, []);
  const targets = dashTargets(widgets ?? [], widget.id);
  const layout = asObject(widget.layout);
  const x = Number.isFinite(Number(layout.x)) ? Number(layout.x) : 16;
  const y = Number.isFinite(Number(layout.y)) ? Number(layout.y) : 16;
  const w = Number.isFinite(Number(layout.w)) ? Number(layout.w) : 280;
  const height = Number.isFinite(Number(layout.h)) ? Number(layout.h) : 160;
  const onPointerDown = (event) => {
    if (event?.button !== undefined && event?.button !== 0) return;
    event?.preventDefault();
    const startX = event?.clientX;
    const startY = event?.clientY;
    const origin = { x, y };
    setDragging({ x, y });
    const snappedPosition = (eventX, eventY) => {
      const rawX = Math.max(0, origin.x + eventX - startX);
      const rawY = Math.max(0, origin.y + eventY - startY);
      let nextX = dashSnap(rawX, targets.xs);
      let nextY = dashSnap(rawY, targets.ys);
      const rightSnap = dashSnap(rawX + w, targets.xs);
      if (Math.abs(rightSnap - (rawX + w)) < Math.abs(nextX - rawX)) nextX = Math.max(0, rightSnap - w);
      const bottomSnap = dashSnap(rawY + height, targets.ys);
      if (Math.abs(bottomSnap - (rawY + height)) < Math.abs(nextY - rawY)) nextY = Math.max(0, bottomSnap - height);
      return { x: nextX, y: nextY };
    };
    const move = (moveEvent) => {
      setDragging(snappedPosition(moveEvent.clientX, moveEvent.clientY));
    };
    const cleanup = () => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', cancel);
      if (pointerCleanupRef.current === cleanup) pointerCleanupRef.current = null;
    };
    const cancel = () => {
      cleanup();
      setDragging(null);
    };
    const up = (upEvent) => {
      cleanup();
      const next = { ...snappedPosition(upEvent.clientX, upEvent.clientY), w, h: height };
      setDragging(null);
      onLayout(widget.id, next);
    };
    if (typeof pointerCleanupRef.current === 'function') pointerCleanupRef.current();
    pointerCleanupRef.current = cleanup;
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up, { once: true });
    document.addEventListener('pointercancel', cancel, { once: true });
  };
  const onResizePointerDown = (event) => {
    if (event?.button !== undefined && event?.button !== 0) return;
    event?.preventDefault();
    event?.stopPropagation();
    const startX = event?.clientX;
    const startY = event?.clientY;
    const origin = { w, h: height };
    setResizing(origin);
    const snappedSize = (eventX, eventY) => {
      const rawRight = x + origin.w + eventX - startX;
      const rawBottom = y + origin.h + eventY - startY;
      const right = dashSnap(rawRight, targets.xs);
      const bottom = dashSnap(rawBottom, targets.ys);
      return {
        w: Math.max(180, Math.min(900, right - x)),
        h: Math.max(100, Math.min(700, bottom - y)),
      };
    };
    const move = (moveEvent) => {
      setResizing(snappedSize(moveEvent.clientX, moveEvent.clientY));
    };
    const cleanup = () => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', cancel);
      if (pointerCleanupRef.current === cleanup) pointerCleanupRef.current = null;
    };
    const cancel = () => {
      cleanup();
      setResizing(null);
    };
    const up = (upEvent) => {
      cleanup();
      const next = { x, y, ...snappedSize(upEvent.clientX, upEvent.clientY) };
      setResizing(null);
      onLayout(widget.id, next, 'resize');
    };
    if (typeof pointerCleanupRef.current === 'function') pointerCleanupRef.current();
    pointerCleanupRef.current = cleanup;
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up, { once: true });
    document.addEventListener('pointercancel', cancel, { once: true });
  };
  const position = dragging ?? { x, y };
  const width = resizing?.w ?? w;
  const heightNow = resizing?.h ?? height;
  const data = asObject(widget.data);
  const type = firstString(widget.type) || 'metric';
  const status = firstString(data?.status) || 'idle';
  return h(
    'section',
    {
      className: 'rl-dw' + (dragging ? ' rl-dw-dragging' : ''),
      style: { left: position.x + 'px', top: position.y + 'px', width: width + 'px', height: heightNow + 'px' },
      'aria-label': firstString(widget.title) || 'widget',
    },
    h(
      'div',
      { className: 'rl-dw-head', onPointerDown, title: t('dashboard.dragHint') },
      h('span', { className: 'rl-dw-title' }, firstString(widget.title) || 'Widget'),
      h('span', {
        className: 'rl-dw-source rl-dw-source-' + (widget.dataSource === 'host' ? 'host' : 'agent'),
        title: t(widget.dataSource === 'host' ? 'dashboard.sourceHost' : 'dashboard.sourceAgent'),
      }, t(widget.dataSource === 'host' ? 'dashboard.sourceHost' : 'dashboard.sourceAgent')),
      widget.stale ? h('span', { className: 'rl-dw-stale', title: t('dashboard.staleRevision') }, t('dashboard.stale', { age: dashboardAge(widget.ageMs, t) })) : null,
      h('button', {
        type: 'button',
        className: 'rl-dw-config',
        title: t('dashboard.configure'),
        'aria-label': t('dashboard.configure'),
        onPointerDown: (event) => event?.stopPropagation(),
        onClick: (event) => { event?.stopPropagation(); onConfigure(widget); },
      }, '⚙'),
      h('span', { className: 'rl-dw-type' }, type),
    ),
    h(
      'div',
      { className: 'rl-dw-body' },
      widget.degraded
        ? h('p', { className: 'rl-dw-degraded' }, t('dashboard.degradedWidget', { age: dashboardAge(widget.ageMs, t) }))
        : type === 'metric'
        ? h(
            'div',
            { className: 'rl-dw-metric' },
            h('span', { className: 'rl-dw-value rl-dw-' + status }, firstString(data?.value) || '—'),
            firstString(data?.unit) ? h('span', { className: 'rl-dw-unit' }, firstString(data?.unit)) : null,
            firstString(data?.detail) ? h('p', { className: 'rl-dw-detail' }, firstString(data?.detail)) : null,
          )
        : type === 'text'
          ? h('p', { className: 'rl-dw-text' }, firstString(data?.body) || firstString(data?.detail) || '—')
          : type === 'list'
            ? (asArray(data?.items).length > 0
                ? h('ul', { className: 'rl-dw-list' }, asArray(data?.items).map((item, index) => h('li', { key: index }, String(item))))
                : h('p', { className: 'rl-dw-text' }, '—'))
            : type === 'chart'
              ? h(DashboardChart, { series: asArray(data?.series), t })
              : h(
                'div',
                { className: 'rl-dw-activity' },
                asArray(events).slice(-8).reverse().map((event, index) => h('div', { key: index, className: 'rl-dw-activity-row' }, eventSummary(event, t))),
              ),
    ),
    h('div', {
      className: 'rl-dw-resize',
      title: t('dashboard.resizeHint'),
      'aria-label': t('dashboard.resizeHint'),
      onPointerDown: onResizePointerDown,
    }),
  );
}

/** Read-only explanation of how one widget is produced and rendered. */
function WidgetMechanismDialog({ widget, spec, t, onClose }) {
  const config = asObject(widget.config);
  const data = asObject(widget.data);
  const type = firstString(widget.type) || 'metric';
  const source = firstString(config.source, config.metric, config.description) || '—';
  const formula = firstString(config.formula)
    || (type === 'chart' ? t('dashboard.mechChart') : type === 'text' ? t('dashboard.mechText') : type === 'list' ? t('dashboard.mechList') : type === 'activity' ? t('dashboard.mechActivity') : t('dashboard.mechMetric'));
  const mode = firstString(asObject(spec).mode) === 'script' ? t('dashboard.scriptMode') : t('dashboard.agentMode');
  return h(
    'div',
    { className: 'rl-dw-mech-overlay', role: 'dialog', 'aria-modal': 'true', onClick: onClose },
    h(
      'div',
      { className: 'rl-dw-mech', onClick: (event) => event?.stopPropagation() },
      h('div', { className: 'rl-dw-mech-head' },
        h('span', { className: 'rl-dw-mech-title' }, firstString(widget.title) || 'Widget'),
        h(LabButton, { label: '✕', variant: 'ghost', title: t('dashboard.close'), onClick: onClose }),
      ),
      h('p', { className: 'rl-hint' }, t('dashboard.mechanismHint')),
      h(LabInfoRow, { label: t('dashboard.mechanism'), value: formula }),
      h(LabInfoRow, { label: t('dashboard.source'), value: source }),
      h(LabInfoRow, { label: t('dashboard.collector'), value: firstString(config.collector) || (firstString(config.script) ? 'script' : 'agent') }),
      h(LabInfoRow, {
        label: t('dashboard.query'),
        value: firstString(config.query) || t('dashboard.queryMissing'),
      }),
      firstString(config.script) ? h(LabInfoRow, { label: t('dashboard.script'), value: firstString(config.script) }) : null,
      h(LabInfoRow, { label: t('dashboard.generatedBy'), value: mode }),
      h(LabInfoRow, { label: t('dashboard.updatedAt'), value: widget.updatedAt ? new Date(widget.updatedAt).toLocaleString() : '—' }),
      h(LabInfoRow, { label: t('dashboard.layout'), value: JSON.stringify(asObject(widget.layout)) }),
      h('h4', { className: 'rl-dw-mech-subtitle' }, t('dashboard.rawConfig')),
      h('pre', { className: 'rl-dw-mech-code' }, JSON.stringify(config, null, 2)),
      h('h4', { className: 'rl-dw-mech-subtitle' }, t('dashboard.rawData')),
      h('pre', { className: 'rl-dw-mech-code' }, JSON.stringify(data, null, 2)),
    ),
  );
}

/** Full-screen translucent dashboard with free-moving widgets and a widget-editing chat. */
function DashboardPanel({ projectId, events, onSelectNode, onOpenRun, open, t }) {
  const [dashboard, setDashboard] = React.useState(null);
  const [widgets, setWidgets] = React.useState([]);
  const [busy, setBusy] = React.useState('');
  const [error, setError] = React.useState('');
  const [chatText, setChatText] = React.useState('');
  const [chatBusy, setChatBusy] = React.useState(false);
  const [layoutError, setLayoutError] = React.useState('');
  const [dismissedFailureAt, setDismissedFailureAt] = React.useState(0);
  const canvasRef = React.useRef(null);
  const chatBusyRef = React.useRef(false);
  const layoutSavingRef = React.useRef(0);
  const mutationVersionRef = React.useRef(0);
  const [configWidget, setConfigWidget] = React.useState(null);
  const load = React.useCallback(async (signal) => {
    if (chatBusyRef.current || layoutSavingRef.current > 0) return true;
    const versionAtStart = mutationVersionRef.current;
    try {
      const data = await api.fetchDashboard(projectId, signal, t);
      if (signal?.aborted) return false;
      if (chatBusyRef.current || layoutSavingRef.current > 0 || mutationVersionRef.current !== versionAtStart) {
        return true;
      }
      setDashboard(data);
      setWidgets(asArray(data?.widgets));
      setError('');
      return true;
    } catch (reason) {
      if (signal?.aborted || isAbortError(reason)) return false;
      setError(describeError(reason, t));
      // This GET may mutate server state. A rejected operation must wait
      // for explicit user recovery, not an automatic polling replay.
      return false;
    }
  }, [projectId, t]);
  React.useEffect(() => {
    if (!open) return undefined;
    let cancelled = false;
    let timer = null;
    const controller = new AbortController();
    const tick = async () => {
      if (cancelled || controller.signal.aborted) return;
      const loaded = await load(controller.signal);
      if (!cancelled && !controller.signal.aborted && loaded) timer = setTimeout(tick, 5000);
    };
    void tick();
    return () => { cancelled = true; controller.abort(); if (timer !== null) clearTimeout(timer); };
  }, [open, load]);
  const refresh = async () => {
    if (busy !== '') return;
    mutationVersionRef.current += 1;
    setBusy('refresh');
    setError('');
    try {
      const refreshed = await api.refreshDashboard(projectId, undefined, t);
      mutationVersionRef.current += 1;
      setDashboard(refreshed);
      setWidgets(asArray(refreshed?.widgets));
    } catch (reason) {
      setError(describeError(reason, t));
    } finally {
      setBusy('');
    }
  };
  const sendChat = async () => {
    const message = chatText.trim();
    if (!message || chatBusy || dashboard?.chatting === true) return;
    chatBusyRef.current = true;
    mutationVersionRef.current += 1;
    setChatBusy(true);
    setError('');
    const pending = { role: 'assistant', text: t('dashboard.chatThinking'), at: Date.now(), pending: true };
    setDashboard((previous) => previous
      ? { ...previous, chat: [...asArray(previous.chat), { role: 'user', text: message, at: Date.now() }, pending] }
      : previous);
    setChatText('');
    try {
      const updated = await api.chatDashboard(projectId, message, undefined, t);
      mutationVersionRef.current += 1;
      setDashboard(updated);
      setWidgets(asArray(updated?.widgets));
      setChatText('');
    } catch (reason) {
      const messageText = describeError(reason, t);
      setError(messageText);
      setDashboard((previous) => previous
        ? {
            ...previous,
            chat: asArray(previous.chat).map((entry) => (
              entry && entry?.pending ? { ...entry, pending: false, error: true, text: messageText } : entry
            )),
          }
        : previous);
    } finally {
      chatBusyRef.current = false;
      mutationVersionRef.current += 1;
      setChatBusy(false);
    }
  };
  const moveWidget = async (id, layout, mode) => {
    let next = widgets.map((widget) => widget.id === id ? { ...widget, layout } : widget);
    if (mode === 'resize') {
      const canvasWidth = canvasRef.current?.clientWidth ?? 1200;
      next = pushDashboardWidgets(next, id, canvasWidth);
    }
    layoutSavingRef.current += 1;
    mutationVersionRef.current += 1;
    setWidgets(next);
    setLayoutError('');
    try {
      const updated = await api.saveDashboardLayout(
        projectId,
        next.map((widget) => ({ id: widget.id, ...asObject(widget.layout) })),
        undefined,
        t,
      );
      mutationVersionRef.current += 1;
      setDashboard(updated);
      setWidgets(asArray(updated?.widgets));
    } catch (reason) {
      setLayoutError(describeError(reason, t));
    } finally {
      layoutSavingRef.current = Math.max(0, layoutSavingRef.current - 1);
      mutationVersionRef.current += 1;
    }
  };
  if (!open) return null;
  const spec = dashboard?.spec ?? null;
  const chat = asArray(dashboard?.chat);
  const lastRun = dashboard?.lastRun ?? null;
  const chatting = chatBusy || dashboard?.chatting === true;
  const failureAt = Number(lastRun?.failedAt ?? lastRun?.endedAt ?? 0);
  const failureCount = Number(lastRun?.consecutiveFailures ?? dashboard?.failureCount ?? 0);
  const degraded = dashboard?.degraded === true || failureCount >= 3;
  const showFailureAlert = (lastRun?.status === 'error' || lastRun?.status === 'partial') && failureAt !== dismissedFailureAt;
  return h(
    'div',
    { className: 'rl-dash-embedded', role: 'region', 'aria-label': t('dashboard.title') },
    h(
      'div',
      { className: 'rl-dash-window rl-dash-window-embedded' },
      h(
        'div',
        { className: 'rl-dash-head' },
        h('span', { className: 'rl-dash-head-title' }, firstString(asObject(spec).title) || t('dashboard.title')),
        h('span', {
          className: 'rl-dash-badge ' + (dashboard?.stale ? 'rl-dash-badge-stale' : 'rl-dash-badge-fresh'),
          title: dashboard?.staleReason === 'revision_changed'
            ? t('dashboard.staleRevision')
            : dashboard?.staleReason === 'refresh_failed' ? t('dashboard.staleFailed') : dashboard?.staleReason === 'refresh_partial' ? t('dashboard.stalePartial') : '',
        }, dashboard?.stale ? t('dashboard.stale', { age: dashboardAge(dashboard?.ageMs, t) }) : t('dashboard.fresh')),
        h('span', { className: 'rl-dash-head-hint' }, t('dashboard.hint')),
        h('div', { className: 'rl-dash-head-actions' },
          h(LabButton, {
            label: busy === 'refresh' ? t('dashboard.refreshing') : t('dashboard.refresh'),
            variant: 'ghost',
            disabled: busy !== '',
            onClick: refresh,
          }),
        ),
      ),
      showFailureAlert
        ? h('div', { className: 'rl-dash-alert', role: 'alert' },
            h('span', { className: 'rl-dash-alert-text' },
              t(lastRun?.status === 'partial' ? 'dashboard.partialAlert' : 'dashboard.failedAlert', {
                error: firstString(lastRun?.error) || t('dashboard.error'),
                age: dashboardAge(dashboard?.ageMs, t),
              }),
              degraded ? h('span', { className: 'rl-dash-alert-degraded' }, ' ' + t('dashboard.failedDegraded', { count: failureCount })) : null),
            h('button', {
              type: 'button',
              className: 'rl-dash-alert-dismiss',
              title: t('dashboard.dismissAlert'),
              'aria-label': t('dashboard.dismissAlert'),
              onClick: () => setDismissedFailureAt(failureAt),
            }, '×'))
        : null,
      h(
        'div',
        { className: 'rl-dash-facts', 'aria-label': t('dashboard.facts') },
        h('span', { className: 'rl-dash-facts-label' }, t('dashboard.facts')),
        Object.entries(asObject(dashboard?.hostFacts?.counts)).map(([key, value]) => h('span', { key, className: 'rl-dash-fact' }, key + ' ' + value)),
        h('span', { className: 'rl-dash-facts-at' }, t('dashboard.computedAt', { at: dashboard?.hostFacts?.computedAt ? new Date(dashboard.hostFacts.computedAt).toLocaleTimeString() : '—' })),
      ),
      h(
        'div',
        { className: 'rl-dash-grid' },
        h(
          'div',
          { className: 'rl-dash-canvas' + (widgets.length === 0 ? ' rl-dash-canvas-empty' : ''), role: 'region', 'aria-label': t('dashboard.widgets'), ref: canvasRef },
          widgets.length === 0
            ? h('p', { className: 'rl-dash-empty' }, t('dashboard.empty'))
            : widgets.map((widget) => h(DashboardWidget, {
                key: widget.id,
                widget,
                widgets,
                events,
                onLayout: moveWidget,
                onConfigure: setConfigWidget,
                t,
              })),
          layoutError !== '' ? h('div', { className: 'rl-dash-error', role: 'alert' }, layoutError) : null,
        ),
        h(
          'aside',
          { className: 'rl-dash-chat', 'aria-label': t('dashboard.chat') },
          h('h3', { className: 'rl-dash-chat-title' }, t('dashboard.chat'), h('span', { className: 'rl-dash-commentary-tag' }, t('dashboard.commentary'))),
          h('p', { className: 'rl-hint' }, t('dashboard.chatHint')),
          h(
            'div',
            { className: 'rl-dash-chat-list' },
            chat.length === 0
              ? h('p', { className: 'rl-hint' }, t('dashboard.chatEmpty'))
              : chat.map((message, index) => h(
                  'div',
                  { key: index, className: 'rl-dash-msg rl-dash-msg-' + (firstString(asObject(message).role) || 'assistant') + (asObject(message).pending ? ' rl-dash-msg-pending' : '') + (asObject(message).error ? ' rl-dash-msg-error' : '') },
                  h('span', { className: 'rl-dash-msg-role' }, firstString(asObject(message).role) === 'user' ? 'you' : 'agent'),
                  h('span', { className: 'rl-dash-msg-text' }, asObject(message).pending ? t('dashboard.chatThinking') : firstString(asObject(message).text)),
                )),
          ),
          chatting ? h('p', { className: 'rl-hint' }, t('dashboard.chatWorkingHint')) : null,
          h(LabTextarea, {
            value: chatText,
            rows: 3,
            placeholder: t('dashboard.chatPlaceholder'),
            disabled: chatting,
            onChange: (event) => setChatText(event?.target.value),
            onKeyDown: (event) => {
              if (event?.key === 'Enter' && (event?.metaKey || event?.ctrlKey)) {
                event?.preventDefault();
                void sendChat();
              }
            },
          }),
          h(
            'div',
            { className: 'rl-form-actions' },
            h(LabButton, {
              label: chatting ? t('dashboard.chatSending') : t('dashboard.chatSend'),
              variant: 'primary',
              disabled: chatting || chatText.trim() === '',
              onClick: () => void sendChat(),
            }),
          ),
        ),
      ),
      error !== '' || lastRun?.status === 'error' || lastRun?.status === 'partial'
        ? h('p', { className: 'rl-dash-error', role: 'alert' }, t('dashboard.error') + ': ' + (error || firstString(lastRun?.error)) + (firstString(lastRun?.errorHint) ? ' — ' + firstString(lastRun.errorHint) : ''))
        : null,
      h(ActivityLog, { events: Array.isArray(events) ? events : [], onSelectNode, onOpenRun, t }),
      configWidget ? h(WidgetMechanismDialog, { widget: configWidget, spec, t, onClose: () => setConfigWidget(null) }) : null,
    ),
  );
}
