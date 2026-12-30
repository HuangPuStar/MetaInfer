// #region apply-change-delta
function nodeIdOfLocal(node) {
  return node !== null && typeof node === 'object' && typeof node?.id === 'string' ? node?.id : '';
}
function applyChangeDelta(snapshot, delta) {
  if (snapshot === null || typeof snapshot !== 'object') return null;
  if (delta === null || typeof delta !== 'object' || delta.full === true || delta.partial === true) return null;
  // Server changesSince deltas carry fromRevision; refuse to acknowledge a new
  // revision unless the server explicitly proved the delta covers all changes.
  if (delta.fromRevision !== undefined && delta.partial !== false) return null;
  const removed = Array.isArray(delta.removed) ? delta.removed : [];
  const changed = Array.isArray(delta.changed) ? delta.changed : [];
  // A revision bump with no node rows came from a project-level mutation
  // (config, auto state, resources, proposals); fetch full state instead.
  if (removed.length === 0 && changed.length === 0) return null;
  const nodes = Array.isArray(snapshot?.nodes) ? snapshot?.nodes : [];
  const index = new Map();
  for (const node of nodes) index.set(nodeIdOfLocal(node), node);
  for (const id of removed) if (!index.has(id)) return null;
  for (const row of changed) {
    if (row === null || typeof row !== 'object') return null;
    const id = row?.id;
    if (typeof id !== 'string' || id === '') return null;
    const existing = index.get(id);
    if (!existing && row?.kind !== 'created') return null;
    // Any status transition (e.g. planned -> running, proposed -> planned, or
    // terminal transitions) can update resources, pendingProposals, sessionId,
    // deadlineAt, resourceWait, lease, reports, errors, or git state that the
    // lightweight index delta omits; fall back to full state fetch.
    if (existing && typeof row.status === 'string' && existing.status !== row.status) {
      return null;
    }
    // If rev changed while every summary field (status, title, priority) stayed
    // identical, a non-summary field (prompt, needs, gpuJobs, pendingHighReview,
    // etc.) changed; trigger a full /state refresh instead of dropping it.
    if (existing && Number.isFinite(row.rev) && existing.rev !== row.rev) {
      const sameTitle = typeof row.title !== 'string' || row.title === existing.title;
      const existingPriority = typeof existing.priority === 'string'
        ? existing.priority
        : (existing.priority !== null && typeof existing.priority === 'object' && typeof existing.priority.class === 'string' ? existing.priority.class : null);
      const rowPriority = typeof row.priority === 'string'
        ? row.priority
        : (row.priority !== null && typeof row.priority === 'object' && typeof row.priority.class === 'string' ? row.priority.class : null);
      const samePriority = row.priority === undefined || rowPriority === existingPriority;
      if (sameTitle && samePriority) return null;
    }
  }
  const normalizeDeltaPriority = (prior, patchPriority) => {
    if (patchPriority === undefined) return prior;
    if (typeof patchPriority === 'string') {
      const base = prior !== null && typeof prior === 'object' && !Array.isArray(prior) ? prior : {};
      return { ...base, class: patchPriority };
    }
    return patchPriority;
  };
  const removedSet = new Set(removed);
  const changedMap = new Map(changed.filter((row) => row && typeof row?.id === 'string').map((row) => [row?.id, row]));
  const nextNodes = [];
  for (const node of nodes) {
    const id = nodeIdOfLocal(node);
    if (removedSet.has(id)) continue;
    const patch = changedMap.get(id);
    if (patch === undefined) { nextNodes.push(node); continue; }
    changedMap.delete(id);
    nextNodes.push({
      ...node,
      status: typeof patch.status === 'string' ? patch.status : node?.status,
      rev: Number.isFinite(patch.rev) ? patch.rev : node?.rev,
      title: typeof patch.title === 'string' ? patch.title : node?.title,
      priority: normalizeDeltaPriority(node?.priority, patch.priority),
      timestamps: { ...(node?.timestamps ?? {}), ...(Number.isFinite(patch.updatedAt) ? { updatedAt: patch.updatedAt } : {}) },
      _delta: true,
    });
  }
  // A created row we already knew is a no-op; an id we never saw is fine to
  // append only when the row carries enough to render (title/status).
  for (const row of changedMap.values()) {
    if (row?.kind !== 'created' || typeof row?.title !== 'string' || typeof row?.status !== 'string') return null;
    nextNodes.push({
      id: row?.id,
      title: row?.title,
      status: row?.status,
      rev: row?.rev,
      priority: normalizeDeltaPriority(undefined, row?.priority),
      timestamps: { updatedAt: row?.updatedAt },
      _delta: true,
    });
  }
  const nextEdges = removedSet.size > 0 && Array.isArray(snapshot.edges)
    ? snapshot.edges.filter((edge) => !removedSet.has(edge?.from) && !removedSet.has(edge?.to))
    : snapshot.edges;
  return { ...snapshot, nodes: nextNodes, ...(nextEdges !== undefined ? { edges: nextEdges } : {}) };
}
// #endregion apply-change-delta


// #region dag-canvas-scene
/**
 * Canvas DAG renderer.
 *
 * The old canvas mounted one DOM card per visible node and dropped everything
 * beyond a hard cap — at 10k nodes that meant both a tiny window (nodes
 * visibly missing) and a React re-render per pan/zoom frame. This renderer keeps
 * ONE canvas: the whole graph is painted, pan/zoom only mutates a transform and
 * schedules a rAF, and React state is touched at most ten times a second (the
 * zoom percentage). A single DOM card is kept for the selected node so its
 * quick actions stay available.
 */
const DAG_THEME = {
  dark: {
    card: '#24262b', cardAlt: '#2b2e34', border: '#3a3d44', text: '#e6e7ea', muted: '#9aa0a6',
    edge: '#3d4148', edgeActive: '#6ea8ff', accent: '#4aa3ff', grid: '#202227',
  },
  light: {
    card: '#ffffff', cardAlt: '#f6f7f9', border: '#d6d8de', text: '#1c1e21', muted: '#5f6368',
    edge: '#c9ccd3', edgeActive: '#2f6fd0', accent: '#2f6fd0', grid: '#eef0f3',
  },
};
const DAG_STATUS_COLOR = {
  planned: '#8a93a6',
  running: '#4aa3ff',
  completed: '#35c26b',
  failed: '#ff5d5d',
  cancelled: '#8a8a8a',
  proposed: '#c08cff',
  deferred: '#c9a227',
  paused: '#c9a227',
};

/**
 * Canvas colours follow the *application* theme, not just the OS media query:
 * the shell can force light/dark with a class, and hardcoded fallbacks showed
 * a white menu on a dark page. The palette is read from the same design tokens
 * the DOM uses and cached against a cheap signature.
 */
let dagThemeCache = { key: '', palette: null };
function dagTheme() {
  const mediaDark = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)').matches
    : true;
  const fallback = mediaDark ? DAG_THEME.dark : DAG_THEME.light;
  if (typeof window === 'undefined' || typeof getComputedStyle !== 'function' || !document?.documentElement) {
    return fallback;
  }
  const root = document.documentElement;
  const key = (root.className || '') + '|' + (root.dataset?.theme || '') + '|' + String(mediaDark);
  if (dagThemeCache.key === key && dagThemeCache.palette !== null) return dagThemeCache.palette;
  const style = getComputedStyle(root);
  const read = (name) => {
    const value = style.getPropertyValue(name);
    return typeof value === 'string' ? value.trim() : '';
  };
  const card = read('--dsw-alias-bg-layer-1') || fallback.card;
  const text = read('--dsw-alias-label-primary') || fallback.text;
  const muted = read('--dsw-alias-label-tertiary') || read('--dsw-alias-label-secondary') || fallback.muted;
  const border = read('--dsw-alias-border-l2') || fallback.border;
  const accent = read('--dsw-alias-brand-primary') || fallback.accent;
  const layer2 = read('--dsw-alias-bg-layer-2') || card;
  const darkSurface = luminanceOf(card) < 0.5;
  const palette = {
    card,
    cardAlt: layer2,
    border,
    text,
    muted,
    edge: darkSurface ? DAG_THEME.dark.edge : DAG_THEME.light.edge,
    edgeActive: accent,
    accent,
    grid: darkSurface ? DAG_THEME.dark.grid : DAG_THEME.light.grid,
  };
  dagThemeCache = { key, palette };
  return palette;
}

/** Relative luminance of #rgb / #rrggbb / rgb(); anything unparseable is dark. */
function luminanceOf(color) {
  const value = String(color ?? '').trim();
  let r = 0;
  let g = 0;
  let b = 0;
  const hex = /^#([0-9a-f]{3,8})$/i.exec(value);
  if (hex) {
    const raw = hex[1];
    const full = raw.length === 3 || raw.length === 4
      ? raw.split('').map((ch) => ch + ch).join('')
      : raw;
    r = parseInt(full.slice(0, 2), 16);
    g = parseInt(full.slice(2, 4), 16);
    b = parseInt(full.slice(4, 6), 16);
  } else {
    const rgb = /rgba?\(([^)]+)\)/i.exec(value);
    if (!rgb) return 0;
    const parts = rgb[1].split(/[,/\s]+/).filter(Boolean).map(Number);
    [r, g, b] = [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
  }
  if (![r, g, b].every(Number.isFinite)) return 0;
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

/** Truncate by an average glyph width: measuring 10k strings per frame is slower. */
/**
 * Fit `text` into `width` px using the context's current font. The previous
 * implementation estimated characters at 0.58em, which fits Latin text but
 * overflows for CJK (a Chinese glyph is ~1em), so long Chinese titles were
 * painted past the card edge. Measure for real and binary-search the cut.
 */
function truncateForWidth(ctx, text, width) {
  const value = String(text ?? '');
  if (typeof ctx?.measureText !== 'function' || width <= 0) return value;
  if (ctx.measureText(value).width <= width) return value;
  let low = 0;
  let high = value.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (ctx.measureText(value.slice(0, mid) + '…').width <= width) low = mid;
    else high = mid - 1;
  }
  return value.slice(0, low) + '…';
}

/**
 * Flatten the DAG into a draw model: absolute rects, pre-computed edge
 * endpoints, x-sorted arrays for culling, and adjacency for the selection dim.
 * Built once per (nodes, edges, layout).
 */
function buildDagScene({ nodes, edges, layout, gpuJobStatsByParent = null, t }) {
  const items = [];
  const byId = new Map();
  for (const node of nodes) {
    const id = nodeIdOf(node);
    if (!id) continue;
    const position = layout.positions.get(id);
    if (!position) continue;
    const isGpuJob = nodeIsGpuJobOf(node);
    const gpuSummary = isGpuJob ? nodeEffectiveGpuSummaryOf(node, null, t) : null;
    const unconfirmed = isGpuJob ? gpuJobIsUnconfirmedOf(node) : false;
    const parentGpuStats = !isGpuJob && gpuJobStatsByParent instanceof Map ? gpuJobStatsByParent.get(id) : null;
    const parentGpuBadge = parentGpuStats ? formatParentGpuJobsBadge(parentGpuStats, t) : '';
    const item = {
      id,
      node,
      x: position.x,
      y: position.y,
      w: NODE_W,
      h: NODE_H,
      isGpuJob,
      unconfirmed,
      status: nodeStatusOf(node),
      // Painted label: the raw status key leaked onto the canvas in non-English UIs.
      statusLabel: isGpuJob ? gpuJobStatusLabelOf(nodeStatusOf(node), t) : nodeStatusLabelOf(node, t),
      title: nodeTitleOf(node, t),
      subtitle: isGpuJob && gpuSummary ? gpuSummary.label : parentGpuBadge,
      color: isGpuJob
        ? (unconfirmed ? '#f59e0b' : (DAG_STATUS_COLOR[nodeStatusOf(node)] ?? '#14b8a6'))
        : (DAG_STATUS_COLOR[nodeDisplayStatusOf(node) === 'completed_unmet' ? 'failed' : nodeStatusOf(node)] ?? '#8a93a6'),
    };
    items.push(item);
    byId.set(id, item);
  }
  const neighbours = new Map();
  const segments = [];
  for (const edge of edges) {
    const from = byId.get(edge.from);
    const to = byId.get(edge.to);
    if (!from || !to) continue;
    const x1 = from.x + from.w;
    const y1 = from.y + from.h / 2;
    const x2 = to.x;
    const y2 = to.y + to.h / 2;
    const bend = Math.max(24, (x2 - x1) / 2);
    segments.push({ from: edge.from, to: edge.to, isGpuJobEdge: to.isGpuJob === true, x1, y1, x2, y2, bend, minX: Math.min(x1, x2), maxX: Math.max(x1, x2), minY: Math.min(y1, y2), maxY: Math.max(y1, y2) });
    if (!neighbours.has(edge.from)) neighbours.set(edge.from, new Set());
    if (!neighbours.has(edge.to)) neighbours.set(edge.to, new Set());
    neighbours.get(edge.from).add(edge.to);
    neighbours.get(edge.to).add(edge.from);
  }
  const childCount = new Map();
  for (const edge of edges) {
    const from = byId.get(edge.from);
    const to = byId.get(edge.to);
    if (!from || !to || to.isGpuJob === true) continue;
    childCount.set(edge.from, (childCount.get(edge.from) ?? 0) + 1);
  }
  const sortedByX = items.slice().sort((a, b) => (a.x - b.x) || (a.y - b.y));
  const sortedByY = items.slice().sort((a, b) => (a.y - b.y) || (a.x - b.x));
  return {
    items,
    byId,
    sortedByX,
    sortedByY,
    segments,
    segmentsBySource: null,
    neighbours,
    childCount,
    count: items.length,
  };
}

/** First index whose key is >= value in an ascending array (lower bound). */
function lowerBound(list, value, key) {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (key(list[mid]) < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Nodes intersecting the padded viewport, via the x-sorted index. */
function visibleDagItems(scene, view, size, pad = 200) {
  const zoom = view.zoom;
  const pan = view.pan;
  const left = -pan.x / zoom - pad;
  const top = -pan.y / zoom - pad;
  const right = left + size.width / zoom + pad * 2;
  const bottom = top + size.height / zoom + pad * 2;
  const start = lowerBound(scene.sortedByX, left - NODE_W, (item) => item.x);
  const out = [];
  for (let index = start; index < scene.sortedByX.length; index += 1) {
    const item = scene.sortedByX[index];
    if (item.x > right) break;
    if (item.y + item.h < top || item.y > bottom) continue;
    out.push(item);
  }
  return { items: out, left, top, right, bottom };
}

/** Node under a world-space point (linear over the x-sorted index). */
function hitTestDag(scene, world) {
  const start = lowerBound(scene.sortedByX, world.x - NODE_W, (item) => item.x);
  for (let index = start; index < scene.sortedByX.length; index += 1) {
    const item = scene.sortedByX[index];
    if (item.x > world.x) break;
    if (world.x >= item.x && world.x <= item.x + item.w && world.y >= item.y && world.y <= item.y + item.h) return item;
  }
  return null;
}

function roundRectPath(ctx, x, y, w, h, r) {
  if (typeof ctx.roundRect === 'function') {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
    return;
  }
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

/**
 * Paint one frame. Everything here reads refs; nothing schedules React work.
 * Detail degrades with the number of visible nodes: at 10k nodes the whole graph
 * is still drawn, only the per-node text is dropped (blocks + status colour).
 */
function paintDag(ctx, scene, view, size, options) {
  const theme = options.theme;
  const zoom = view.zoom;
  const pan = view.pan;
  const dpr = view.dpr ?? 1;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, size.width, size.height);
  if (scene.count === 0) return { items: 0, edges: 0, labels: false };
  ctx.save();
  ctx.translate(pan.x, pan.y);
  ctx.scale(zoom, zoom);

  const pad = 240;
  const visible = visibleDagItems(scene, { zoom, pan }, size, pad);
  const selectedId = options.selectedId;
  const selectedIds = options.selectedIds instanceof Set && options.selectedIds.size > 0
    ? options.selectedIds
    : (selectedId !== null && selectedId !== undefined ? new Set([selectedId]) : null);
  const hoverId = options.hoverId;
  const favoriteIds = options.favoriteIds instanceof Set ? options.favoriteIds : null;
  const highlightIds = Array.isArray(options.highlightIds)
    ? new Set(options.highlightIds)
    : (options.highlightId ? new Set([options.highlightId]) : null);
  const related = options.related ?? null;
  const labelBudget = 1400;
  const detail = visible.items.length <= labelBudget && zoom >= 0.35;

  // Edges: only those whose endpoints can both be on screen.
  const seenFrom = new Set();
  for (const item of visible.items) seenFrom.add(item.id);
  ctx.lineWidth = Math.max(1 / zoom, 0.6);
  ctx.strokeStyle = theme.edge;
  ctx.beginPath();
  let edgeCount = 0;
  for (const segment of scene.segments) {
    if (!seenFrom.has(segment.from) && !seenFrom.has(segment.to)) continue;
    if (segment.maxX < visible.left || segment.minX > visible.right) continue;
    if (segment.maxY < visible.top || segment.minY > visible.bottom) continue;
    const active = selectedId !== null && (segment.from === selectedId || segment.to === selectedId);
    if (active) continue; // painted in the accent pass below
    ctx.moveTo(segment.x1, segment.y1);
    ctx.bezierCurveTo(segment.x1 + segment.bend, segment.y1, segment.x2 - segment.bend, segment.y2, segment.x2, segment.y2);
    edgeCount += 1;
  }
  ctx.stroke();
  if (selectedId !== null) {
    ctx.save();
    ctx.strokeStyle = theme.edgeActive;
    ctx.lineWidth = Math.max(1.6 / zoom, 1);
    ctx.beginPath();
    for (const segment of scene.segments) {
      // The lineage line: every edge whose BOTH endpoints are on the chain
      // (ancestor -> ... -> selected -> child), not only edges touching the
      // selected node. Without this the ancestors above the selected node
      // showed no blue line at all (the wave report's fig.1).
      const onLine = related !== null && related.has(segment.from) && related.has(segment.to);
      const direct = segment.from === selectedId || segment.to === selectedId;
      if (!onLine && !direct) continue;
      ctx.moveTo(segment.x1, segment.y1);
      ctx.bezierCurveTo(segment.x1 + segment.bend, segment.y1, segment.x2 - segment.bend, segment.y2, segment.x2, segment.y2);
    }
    ctx.stroke();
    ctx.restore();
  }

  // Nodes. A card being dragged in layout mode is painted at its transient
  // position, so the move is visible before the pin is committed.
  const dimmed = selectedIds !== null;
  const dragPositions = options?.dragPositions ?? null;
  for (let item of visible.items) {
    const moved = dragPositions !== null ? dragPositions.get(item.id) : undefined;
    if (moved !== undefined) {
      // Copy, never mutate: the scene is shared with hit-testing and the minimap.
      item = { ...item, x: moved.x, y: moved.y };
    }
    const isSelected = selectedIds !== null && selectedIds.has(item.id);
    const isHover = item.id === hoverId;
    const isRelated = !dimmed || isSelected || (related !== null && related.has(item.id));
    ctx.globalAlpha = isRelated ? 1 : 0.28;
    ctx.fillStyle = theme.card;
    roundRectPath(ctx, item.x, item.y, item.w, item.h, 8);
    ctx.fill();
    // Status stripe on the left edge: readable at any zoom.
    ctx.fillStyle = item.color;
    roundRectPath(ctx, item.x, item.y, 5, item.h, 3);
    ctx.fill();
    ctx.strokeStyle = isSelected ? theme.accent : (isHover ? theme.edgeActive : theme.border);
    ctx.lineWidth = Math.max((isSelected ? 2 : 1) / zoom, 0.75);
    roundRectPath(ctx, item.x, item.y, item.w, item.h, 8);
    ctx.stroke();
    if (favoriteIds !== null && favoriteIds.has(item.id)) {
      // Favorites: a small filled star at the card's top-right corner, visible at
      // any zoom because it is drawn in world space with a zoom-scaled radius.
      ctx.save();
      ctx.fillStyle = theme.accent;
      ctx.beginPath();
      ctx.arc(item.x + item.w - 12, item.y + 12, Math.max(4 / zoom, 3), 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
    if (highlightIds !== null && highlightIds.has(item.id)) {
      // Search result ring: drawn outside the card so it survives the
      // selected/hover styles and is visible at any zoom.
      ctx.save();
      if (typeof ctx.setLineDash === 'function') ctx.setLineDash([Math.max(6 / zoom, 4), Math.max(4 / zoom, 2)]);
      ctx.strokeStyle = theme.accent;
      ctx.lineWidth = Math.max(3 / zoom, 1.5);
      roundRectPath(ctx, item.x - 4, item.y - 4, item.w + 8, item.h + 8, 11);
      ctx.stroke();
      ctx.restore();
    }
    if (detail) {
      const fontSize = 11;
      ctx.font = '600 ' + fontSize + 'px system-ui, -apple-system, "Segoe UI", sans-serif';
      ctx.fillStyle = theme.text;
      ctx.textBaseline = 'middle';
      ctx.fillText(truncateForWidth(ctx, item.title, item.w - 24), item.x + 12, item.y + 26);
      ctx.font = '10px system-ui, -apple-system, "Segoe UI", sans-serif';
      ctx.fillStyle = theme.muted;
      const metaLine = item.isGpuJob && item.subtitle
        ? (item.statusLabel ?? item.status) + ' · ' + item.subtitle + (item.unconfirmed ? ' ⚠' : '')
        : (item.statusLabel ?? item.status) + ' · ' + item.id + (item.subtitle ? ' · ' + item.subtitle : '');
      ctx.fillText(truncateForWidth(ctx, metaLine, item.w - 24), item.x + 12, item.y + 52);
    }
  }
  ctx.globalAlpha = 1;
  ctx.restore();

  // Marquee: drawn in screen space, above the graph, so it reads like a rubber
  // band even at extreme zoom levels.
  const marquee = options.marquee;
  if (marquee !== null && marquee !== undefined) {
    const x = Math.min(marquee.x1, marquee.x2);
    const y = Math.min(marquee.y1, marquee.y2);
    const w = Math.abs(marquee.x2 - marquee.x1);
    const h = Math.abs(marquee.y2 - marquee.y1);
    ctx.save();
    ctx.fillStyle = theme.alphaFill ?? 'rgba(64, 128, 255, 0.12)';
    ctx.strokeStyle = theme.accent;
    ctx.lineWidth = 1;
    if (typeof ctx.setLineDash === 'function') ctx.setLineDash([4, 3]);
    ctx.fillRect(x, y, w, h);
    ctx.strokeRect(x, y, w, h);
    ctx.restore();
  }
  if (typeof options.paintMinimap === 'function') options.paintMinimap(size, view);
  return { items: visible.items.length, edges: edgeCount, labels: detail };
}
// #endregion dag-canvas-scene

/**
 * Keyword match for the canvas search: node id (exact > prefix > contains),
 * then title, prompt, success criteria, report and error text. Returns ids in
 * match-priority order; the UI highlights every hit and cycles through them.
 */
function matchDagNodes(items, query) {
  const needle = String(query ?? '').trim().toLowerCase();
  if (needle === '') return [];
  const score = (item) => {
    const node = item?.node ?? {};
    const id = String(item?.id ?? '').toLowerCase();
    if (id === needle) return 0;
    if (id.startsWith(needle)) return 1;
    if (id.includes(needle)) return 2;
    const text = [
      item?.title,
      node.title,
      node.prompt,
      node.successCriteria,
      node.report?.summary,
      node.reportText,
      node.error?.message,
    ].filter((value) => typeof value === 'string' && value !== '').join(' ').toLowerCase();
    return text.includes(needle) ? 3 : -1;
  };
  return (Array.isArray(items) ? items : [])
    .map((item, order) => ({ id: item?.id, order, rank: score(item) }))
    .filter((row) => typeof row.id === 'string' && row.id !== '' && row.rank >= 0)
    .sort((left, right) => left.rank - right.rank || left.order - right.order)
    .map((row) => row.id);
}
