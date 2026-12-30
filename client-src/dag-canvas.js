function DagCanvas({ nodes, edges, layout, selectedId, selection, selectionLocked, focusToken, favoriteIds, onToggleFavorite, onOpenFavorites, favoritesOpen, onOpenPalette, layoutMode, onPinNodes, panMode, canvasTool, onCanvasToolChange, onSelectionAction, onOpenQuery, onOpenSelection, viewActive, activeSliceName, slicesCount, onOpenSlices, questionsCount, onOpenQuestions, onAskQuestion, collectionsCount, onOpenCollections, onCreateCollection, onSelectionChange, onToggleSelectionLock, onFocusSelection, selectionBar, now, busyKey, onSelect, onOpenNative, onContinue, onNodeAction, onProposalAction, onRetryRequest, onEscalate, onOpenTrace, onOpenFiles, onSuccessor, onOpenMergeCreate, onOpenDetail, onViewChange, rail, railOpen, onToggleRail, gpuJobCount = 0, showGpuJobs = false, onToggleGpuJobs, gpuJobStatsByParent = null, active = true, t }) {
  const hostRef = React.useRef(null);
  const canvasRef = React.useRef(null);
  const viewRef = React.useRef({ pan: { x: 0, y: 0 }, zoom: 1, dpr: 1, hoverId: null });
  const sceneRef = React.useRef(null);
  const frameRef = React.useRef(0);
  const sizeRef = React.useRef({ width: 0, height: 0 });
  const dragRef = React.useRef(null);
  const movedRef = React.useRef(0);
  const fittedRef = React.useRef(false);
  const zoomStampRef = React.useRef(0);
  const [zoomPct, setZoomPct] = React.useState(100);
  const zoomTimerRef = React.useRef(null);
  React.useEffect(() => () => {
    if (zoomTimerRef.current !== null) { clearTimeout(zoomTimerRef.current); zoomTimerRef.current = null; }
    if (frameRef.current !== 0) {
      const cancel = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : clearTimeout;
      cancel(frameRef.current);
      frameRef.current = 0;
    }
  }, []);
  const [hoverId, setHoverId] = React.useState(null);
  const [dragKind, setDragKind] = React.useState(null);
  // Node search: '#' jumps here, Enter selects + centers, the painter draws a
  // dashed ring around the hit so a large DAG is navigable without scrolling.
  const searchRef = React.useRef(null);
  const [searchQuery, setSearchQuery] = React.useState('');
  const [searchHitId, setSearchHitId] = React.useState(null);
  const [searchMatches, setSearchMatches] = React.useState([]);
  const [searchIndex, setSearchIndex] = React.useState(0);
  const [searchNote, setSearchNote] = React.useState('');
  // Right-click menu: the inspector only carries details; node actions live
  // here so the side panel stops listing everything at once.
  const [menu, setMenu] = React.useState(null);
  const [openSubmenuKey, setOpenSubmenuKey] = React.useState(null);
  // Degraded payloads (a panel mounted before the snapshot arrives) must not
  // crash the canvas: normalise once, then every effect reads the safe values.
  const safeLayout = layout && layout.positions instanceof Map ? layout : { positions: new Map(), width: 0, height: 0 };
  const safeNodes = Array.isArray(nodes) ? nodes : [];
  const safeEdges = Array.isArray(edges) ? edges : [];

  const scene = React.useMemo(
    () => buildDagScene({ nodes: safeNodes, edges: safeEdges, layout: safeLayout, gpuJobStatsByParent, t }),
    [safeNodes, safeEdges, safeLayout, gpuJobStatsByParent, t],
  );
  sceneRef.current = scene;

  // The lineage "line": EVERY ancestor of the selected node plus its direct
  // (first-level) children. A merge node has several parents; each of them
  // has its own ancestor chain (parents, grandparents, ...), and ALL of
  // them belong to the lineage — the old Map kept only the last edge per
  // child, so multi-parent nodes showed exactly one parent's chain.
  const related = React.useMemo(() => {
    if (selectedId === null) return null;
    const parentsOf = new Map();
    const childrenOf = new Map();
    for (const edge of safeEdges) {
      const list = parentsOf.get(edge.to);
      if (list === undefined) parentsOf.set(edge.to, [edge.from]);
      else if (!list.includes(edge.from)) list.push(edge.from);
      const down = childrenOf.get(edge.from);
      if (down === undefined) childrenOf.set(edge.from, [edge.to]);
      else down.push(edge.to);
    }
    const set = new Set([selectedId]);
    const queue = [...(parentsOf.get(selectedId) ?? [])];
    let guard = 0;
    while (queue.length > 0 && guard < 20000) {
      guard += 1;
      const id = queue.shift();
      if (set.has(id)) continue;
      set.add(id);
      for (const parent of parentsOf.get(id) ?? []) {
        if (!set.has(parent)) queue.push(parent);
      }
    }
    for (const child of childrenOf.get(selectedId) ?? []) set.add(child);
    return set;
  }, [safeEdges, selectedId]);

  const paint = React.useCallback(() => {
    const canvas = canvasRef.current;
    const host = hostRef.current;
    if (!canvas || !host) return;
    const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
    if (!ctx) return;
    const size = sizeRef.current;
    const view = viewRef.current;
    if (size.width <= 0 || size.height <= 0) return;
    const nowEmit = Date.now();
    if (nowEmit - viewEmitRef.current > 100 && typeof onViewChange === 'function') {
      viewEmitRef.current = nowEmit;
      onViewChange({ zoom: view.zoom, pan: { x: view.pan.x, y: view.pan.y }, width: size.width, height: size.height });
    }
    const dpr = view.dpr;
    const wantW = Math.max(1, Math.round(size.width * dpr));
    const wantH = Math.max(1, Math.round(size.height * dpr));
    if (canvas.width !== wantW) canvas.width = wantW;
    if (canvas.height !== wantH) canvas.height = wantH;
    paintDag(ctx, sceneRef.current ?? { count: 0, items: [], sortedByX: [], segments: [], neighbours: new Map() }, view, size, {
      theme: dagTheme(),
      selectedId,
      selectedIds: selection instanceof Set ? selection : new Set(selection ?? []),
      favoriteIds,
      marquee: marqueeRef.current,
      dragPositions: view.dragPositions ?? null,
      paintMinimap,
      hoverId: view.hoverId,
      highlightIds: searchMatches.length > 0 ? searchMatches : (searchHitId !== null ? [searchHitId] : []),
      related,
    });
    const stamp = Date.now();
    if (stamp - zoomStampRef.current > 120) {
      zoomStampRef.current = stamp;
      setZoomPct(Math.round(view.zoom * 100));
    } else if (zoomTimerRef.current === null) {
      // Trailing flush: without it the percentage could stay stale after a quick
      // burst of zooming (the last frame inside the throttle window was dropped).
      zoomTimerRef.current = setTimeout(() => {
        zoomTimerRef.current = null;
        zoomStampRef.current = Date.now();
        setZoomPct(Math.round(viewRef.current.zoom * 100));
      }, 130);
    }
  }, [selectedId, related, searchHitId, searchMatches]);

  const schedule = React.useCallback(() => {
    if (frameRef.current !== 0) return;
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
    frameRef.current = raf(() => {
      frameRef.current = 0;
      paint();
    });
  }, [paint]);

  const measure = React.useCallback(() => {
    const host = hostRef.current;
    if (!host) return;
    const rect = host.getBoundingClientRect();
    const width = Math.max(host.clientWidth || 0, rect.width || 0);
    const height = Math.max(host.clientHeight || 0, rect.height || 0);
    sizeRef.current = { width, height };
    const dpr = typeof window !== 'undefined' && Number(window.devicePixelRatio) > 0 ? Math.min(window.devicePixelRatio, 2) : 1;
    viewRef.current.dpr = dpr;
    schedule();
  }, [schedule]);

  React.useEffect(() => {
    measure();
    if (typeof ResizeObserver !== 'function') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    if (hostRef.current) observer.observe(hostRef.current);
    return () => observer.disconnect();
  }, [measure]);

  const fit = React.useCallback(() => {
    const view = viewRef.current;
    const size = sizeRef.current;
    if (!(size.width > 0) || !(size.height > 0) || safeLayout.width <= 0 || safeLayout.height <= 0) {
      view.zoom = 1;
      view.pan = { x: 0, y: 0 };
    } else {
      const scale = Math.min(
        (size.width - FIT_PAD * 2) / safeLayout.width,
        (size.height - FIT_PAD * 2) / safeLayout.height,
        1,
      );
      const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, scale));
      view.zoom = zoom;
      view.pan = { x: (size.width - safeLayout.width * zoom) / 2, y: (size.height - safeLayout.height * zoom) / 2 };
    }
    schedule();
  }, [safeLayout, schedule]);

  const centerOnNode = React.useCallback((nodeId) => {
    const item = sceneRef.current?.byId?.get(nodeId);
    const size = sizeRef.current;
    if (!item || !(size.width > 0) || !(size.height > 0)) return false;
    const view = viewRef.current;
    const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, view.zoom));
    view.zoom = zoom;
    view.pan = {
      x: size.width / 2 - (item.x + item.w / 2) * zoom,
      y: size.height / 2 - (item.y + item.h / 2) * zoom,
    };
    schedule();
    return true;
  }, [schedule]);

  const matchSearch = (query) => matchDagNodes(sceneRef.current?.items ?? [], query);

  const focusMatch = React.useCallback((matches, index) => {
    const id = matches[index] ?? null;
    setSearchHitId(id);
    setSearchIndex(index);
    setSearchNote(id === null
      ? t('ws.canvas.searchMiss')
      : t('ws.canvas.searchMatches', { count: matches.length, index: index + 1 }));
    if (id !== null) {
      onSelect(id);
      centerOnNode(id);
    }
  }, [centerOnNode, onSelect, t]);

  const lastSearchedQueryRef = React.useRef('');
  const runSearch = React.useCallback(() => {
    lastSearchedQueryRef.current = searchQuery;
    const matches = matchSearch(searchQuery);
    setSearchMatches(matches);
    if (matches.length === 0) {
      setSearchHitId(null);
      setSearchIndex(0);
      setSearchNote(t('ws.canvas.searchMiss'));
      return;
    }
    focusMatch(matches, 0);
  }, [searchQuery, focusMatch, t]);

  const nextSearchMatch = React.useCallback((delta = 1) => {
    if (searchMatches.length === 0) { runSearch(); return; }
    const next = (searchIndex + delta + searchMatches.length) % searchMatches.length;
    focusMatch(searchMatches, next);
  }, [searchMatches, searchIndex, runSearch, focusMatch]);

  React.useEffect(() => {
    if (active === false || typeof window === 'undefined') return undefined;
    const onKey = (event) => {
      if (active === false) return;
      const target = event?.target;
      const typing = target && typeof target.closest === 'function'
        && target.closest('input, textarea, select, [contenteditable="true"]') !== null;
      if (event.key === 'Escape' && searchRef.current !== null && document.activeElement === searchRef.current) {
        lastSearchedQueryRef.current = '';
        setSearchQuery('');
        setSearchHitId(null);
        setSearchMatches([]);
        setSearchNote('');
        searchRef.current.blur();
        return;
      }
      if (typing) return;
      const modalOpen = typeof document !== 'undefined' && document.querySelector?.('.rl-modal, [role="dialog"]') !== null;
      if (modalOpen) return;
      if ((event.ctrlKey || event.metaKey) && String(event.key).toLowerCase() === 'f') {
        if (!searchRef.current || searchRef.current.offsetParent === null) return;
        event.preventDefault();
        searchRef.current.focus();
        searchRef.current.select?.();
        return;
      }
      if (event.key === '/' || event.key === '#') {
        if (!searchRef.current || searchRef.current.offsetParent === null) return;
        event.preventDefault();
        searchRef.current.focus();
        return;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active]);

  React.useEffect(() => {
    if (fittedRef.current) return;
    if (safeLayout.width <= 0 || safeLayout.height <= 0) return;
    fittedRef.current = true;
    fit();
  }, [fit, safeLayout.width, safeLayout.height]);

  React.useEffect(() => { schedule(); }, [scene, selectedId, schedule]);

  // Repaint when the shell switches theme: the palette is read from tokens at
  // paint time, so an unobserved class change would leave stale colours.
  React.useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return undefined;
    const onTheme = () => schedule();
    let observer = null;
    if (typeof MutationObserver === 'function' && document.documentElement) {
      observer = new MutationObserver(onTheme);
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
    }
    let media = null;
    if (typeof window.matchMedia === 'function') {
      media = window.matchMedia('(prefers-color-scheme: dark)');
      if (typeof media.addEventListener === 'function') media.addEventListener('change', onTheme);
    }
    return () => {
      if (observer !== null) observer.disconnect();
      if (media !== null && typeof media.removeEventListener === 'function') media.removeEventListener('change', onTheme);
    };
  }, [schedule]);

  // Wheel zoom is anchored at the cursor; both handlers mutate the ref and
  // only schedule a repaint, so React never re-renders during a gesture.
  React.useEffect(() => {
    const host = hostRef.current;
    if (!host || typeof host.addEventListener !== 'function') return undefined;
    const onWheel = (event) => {
      // Wheel belongs to the canvas only. The rail and the facts card live inside
      // this container, so without this guard their scroll wheel zoomed the DAG
      // and preventDefault() made the panel un-scrollable.
      const target = event?.target;
      const surface = target && typeof target.closest === 'function'
        ? target.closest('.rl-rail-window, .rl-node-window, .rl-dag-menu, .rl-canvas-toolbar, .rl-canvas-replay')
        : null;
      if (surface !== null) return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      const rect = host.getBoundingClientRect();
      const view = viewRef.current;
      // Trackpads send wheel events for two-finger scrolls, so a plain wheel pans
      // and ctrl/meta + wheel (pinch) zooms. The zoom buttons stay for mouse users.
      const zooming = event.ctrlKey === true || event.metaKey === true;
      if (!zooming) {
        view.pan = { x: view.pan.x - (event.deltaX ?? 0), y: view.pan.y - (event.deltaY ?? 0) };
        schedule();
        return;
      }
      const pointerX = (event.clientX ?? 0) - rect.left;
      const pointerY = (event.clientY ?? 0) - rect.top;
      const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, view.zoom * Math.exp(-(event.deltaY ?? 0) * 0.0015)));
      if (next === view.zoom) return;
      const ratio = next / view.zoom;
      view.pan = { x: pointerX - (pointerX - view.pan.x) * ratio, y: pointerY - (pointerY - view.pan.y) * ratio };
      view.zoom = next;
      schedule();
    };
    host.addEventListener('wheel', onWheel, { passive: false });
    return () => host.removeEventListener('wheel', onWheel);
  }, [schedule]);

  const zoomBy = (factor) => {
    const view = viewRef.current;
    const size = sizeRef.current;
    const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, view.zoom * factor));
    if (next === view.zoom) return;
    const ratio = next / view.zoom;
    view.pan = {
      x: size.width / 2 - (size.width / 2 - view.pan.x) * ratio,
      y: size.height / 2 - (size.height / 2 - view.pan.y) * ratio,
    };
    view.zoom = next;
    schedule();
  };

  const worldPointOf = (event) => {
    const host = hostRef.current;
    const rect = host ? host.getBoundingClientRect() : { left: 0, top: 0 };
    const view = viewRef.current;
    return {
      x: ((event.clientX ?? 0) - rect.left - view.pan.x) / view.zoom,
      y: ((event.clientY ?? 0) - rect.top - view.pan.y) / view.zoom,
    };
  };

  // Space-drag and middle-drag pan; a plain left drag is a marquee. This is the
  // PowerPoint/Figma convention and the only way a distant multi-node selection
  // can be made without losing what was already picked.
  const minimapRef = React.useRef(null);
  const minimapCacheRef = React.useRef({ scene: null, canvas: null, bounds: null });
  const spaceRef = React.useRef(false);
  const viewEmitRef = React.useRef(0);
  const tool = canvasTool === 'normal' || canvasTool === 'select' || canvasTool === 'pan'
    ? canvasTool
    : (panMode === true ? 'pan' : 'select');
  const panModeRef = React.useRef(false);
  panModeRef.current = tool === 'pan';
  const marqueeRef = React.useRef(null);
  const selectionOf = () => (selection instanceof Set ? selection : new Set(selection ?? []));
  // A pointerdown/up pair already decided the selection; the synthetic click that
  // follows must not toggle it a second time (cmd-click would cancel itself).
  const suppressClickRef = React.useRef(false);
  React.useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const down = (event) => { if (event.code === 'Space' || event.key === ' ') spaceRef.current = true; };
    const up = (event) => { if (event.code === 'Space' || event.key === ' ') spaceRef.current = false; };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      spaceRef.current = false;
    };
  }, []);

  /**
   * The single policy for clicking a card.
   *
   * A plain click never removes anything: it adds the card to the selection (or
   * keeps the set when it is already there) and focuses it. Removing is explicit —
   * Alt+click, the tray row's ✕, or 清空 in the context menu — because the operator
   * builds a selection across many clicks and one stray click must not destroy it.
   */
  const applyCardClick = (hit, event) => {
    if (hit === null) return;
    const current = selectionOf();
    const next = new Set(current);
    const additive = event?.shiftKey === true;
    const toggle = event?.metaKey === true || event?.ctrlKey === true;
    const subtractive = event?.altKey === true;
    if (subtractive) {
      next.delete(hit.id);
      selectIds(next, next.has(hit.id) ? hit.id : (next.size > 0 ? [...next][0] : null));
      return;
    }
    if (toggle && current.has(hit.id)) {
      next.delete(hit.id);
      selectIds(next, next.size > 0 ? [...next][0] : null);
      return;
    }
    next.add(hit.id);
    selectIds(next, hit.id);
    void additive;
  };

  const selectIds = (ids, anchorId) => {
    if (typeof onSelectionChange === 'function') { onSelectionChange(ids, anchorId === undefined ? null : anchorId); return; }
    // Legacy single-selection callers (and probes) only pass onSelect.
    if (typeof onSelect === 'function') {
      const first = ids instanceof Set ? [...ids][0] : undefined;
      onSelect(anchorId === undefined || anchorId === null ? (ids.size === 1 ? first : null) : anchorId);
    }
  };

  /** Nodes whose card intersects a world-space rectangle. */
  const itemsInRect = (rect) => {
    const scene = sceneRef.current;
    const out = [];
    if (scene === null) return out;
    const minX = Math.min(rect.x1, rect.x2);
    const maxX = Math.max(rect.x1, rect.x2);
    const minY = Math.min(rect.y1, rect.y2);
    const maxY = Math.max(rect.y1, rect.y2);
    for (const item of scene.sortedByX) {
      if (item.x > maxX) break;
      if (item.x + item.w < minX) continue;
      if (item.y > maxY || item.y + item.h < minY) continue;
      out.push(item.id);
    }
    return out;
  };

  const onPointerDown = (event) => {
    const button = event?.button ?? 0;
    const touch = event?.pointerType === 'touch';
    // Panning is always available without leaving the select tool: middle-drag,
    // space+drag, right-drag, or one-finger touch drag. The 平移 tool makes a plain
    // left drag pan as well, for trackpads and tablets.
    const panning = button === 1
      || button === 2
      || touch
      || (button === 0 && (spaceRef.current || tool === 'pan'));
    if (button !== 0 && button !== 1 && button !== 2) return;
    movedRef.current = 0;
    const hitAtDown = button === 0 ? hitTestDag(sceneRef.current, worldPointOf(event)) : null;

    // 普通: one node at a time. Click a card to select just it; a drag on blank
    // space pans; a drag on a card moves that card.
    if (button === 0 && !panning && tool === 'normal' && selectionLocked !== true) {
      if (hitAtDown !== null) {
        const world = worldPointOf(event);
        const starts = new Map([[hitAtDown.id, { x: hitAtDown.x, y: hitAtDown.y }]]);
        dragRef.current = {
          mode: 'node',
          ids: [hitAtDown.id],
          starts,
          grabX: world.x - hitAtDown.x,
          grabY: world.y - hitAtDown.y,
          startWorld: world,
          startX: event.clientX ?? 0,
          startY: event.clientY ?? 0,
          single: true,
        };
        viewRef.current.dragPositions = new Map(starts);
        setDragKind('node');
        try { event?.currentTarget?.setPointerCapture?.(event.pointerId); } catch { /* best effort */ }
        schedule();
        return;
      }
      dragRef.current = {
        mode: 'pan',
        blank: true,
        startX: event.clientX ?? 0,
        startY: event.clientY ?? 0,
        panX: viewRef.current.pan.x,
        panY: viewRef.current.pan.y,
      };
      setDragKind('pan');
      try { event?.currentTarget?.setPointerCapture?.(event.pointerId); } catch { /* best effort */ }
      schedule();
      return;
    }

    // 选择: dragging a SELECTED card moves the whole selection; blank space starts
    // a marquee, and an unselected card also starts a marquee so it can be added.
    if (button === 0 && spaceRef.current !== true && tool === 'select') {
      const hit = hitTestDag(sceneRef.current, worldPointOf(event));
      const selected = hit !== null && (selection instanceof Set ? selection.has(hit.id) : selectionOf().has(hit.id));
      if (hit !== null && selected) {
        const world = worldPointOf(event);
        // The whole selection moves together: one delta, every selected card.
        const scene = sceneRef.current;
        const ids = selection instanceof Set ? selection : selectionOf();
        const starts = new Map();
        for (const id of ids) {
          const item = scene.byId?.get(id);
          if (item !== undefined) starts.set(id, { x: item.x, y: item.y });
        }
        if (!starts.has(hit.id)) starts.set(hit.id, { x: hit.x, y: hit.y });
        dragRef.current = {
          mode: 'node',
          ids: [...starts.keys()],
          starts,
          grabX: world.x - hit.x,
          grabY: world.y - hit.y,
          startWorld: world,
          startX: event.clientX ?? 0,
          startY: event.clientY ?? 0,
        };
        viewRef.current.dragPositions = new Map(starts);
        setDragKind('node');
        try { event?.currentTarget?.setPointerCapture?.(event.pointerId); } catch { /* best effort */ }
        schedule();
        return;
      }
    }
    if (panning) {
      dragRef.current = { mode: 'pan', startX: event.clientX ?? 0, startY: event.clientY ?? 0, panX: viewRef.current.pan.x, panY: viewRef.current.pan.y };
    setDragKind('pan');
    } else {
      // Locked selection still allows panning/browsing but never changes the set.
      if (selectionLocked === true) {
        dragRef.current = { mode: 'pan', startX: event.clientX ?? 0, startY: event.clientY ?? 0, panX: viewRef.current.pan.x, panY: viewRef.current.pan.y };
        setDragKind('pan');
      } else {
        dragRef.current = {
          mode: 'marquee',
          startX: event.clientX ?? 0,
          startY: event.clientY ?? 0,
          additive: event.shiftKey === true,
          subtractive: event.altKey === true,
          base: selectionOf(),
        };
        marqueeRef.current = { x1: event.clientX ?? 0, y1: event.clientY ?? 0, x2: event.clientX ?? 0, y2: event.clientY ?? 0 };
        setDragKind('marquee');
      }
    }
    try { event?.currentTarget?.setPointerCapture?.(event.pointerId); } catch { /* best effort */ }
    schedule();
  };
  const onPointerMove = (event) => {
    const drag = dragRef.current;
    if (drag !== null && drag.mode === 'pan') {
      const dx = (event.clientX ?? 0) - drag.startX;
      const dy = (event.clientY ?? 0) - drag.startY;
      movedRef.current = Math.max(movedRef.current, Math.abs(dx) + Math.abs(dy));
      viewRef.current.pan = { x: drag.panX + dx, y: drag.panY + dy };
      schedule();
      return;
    }
    if (drag !== null && drag.mode === 'node') {
      const world = worldPointOf(event);
      const dx = world.x - drag.startWorld.x;
      const dy = world.y - drag.startWorld.y;
      const next = new Map();
      for (const [id, start] of drag.starts) next.set(id, { x: start.x + dx, y: start.y + dy });
      viewRef.current.dragPositions = next;
      movedRef.current = Math.max(
        movedRef.current,
        Math.abs((event.clientX ?? 0) - drag.startX) + Math.abs((event.clientY ?? 0) - drag.startY),
      );
      schedule();
      return;
    }
    if (drag !== null && drag.mode === 'marquee') {
      const rect = hostRef.current ? hostRef.current.getBoundingClientRect() : { left: 0, top: 0 };
      movedRef.current = Math.max(
        movedRef.current,
        Math.abs((event.clientX ?? 0) - drag.startX) + Math.abs((event.clientY ?? 0) - drag.startY),
      );
      marqueeRef.current = {
        x1: drag.startX - rect.left,
        y1: drag.startY - rect.top,
        x2: (event.clientX ?? 0) - rect.left,
        y2: (event.clientY ?? 0) - rect.top,
      };
      schedule();
      return;
    }
    const hit = hitTestDag(sceneRef.current, worldPointOf(event));
    const id = hit === null ? null : hit.id;
    if (id !== viewRef.current.hoverId) {
      viewRef.current.hoverId = id;
      schedule();
    }
  };
  const endDrag = (event) => {
    const drag = dragRef.current;
    if (drag === null) return;
    dragRef.current = null;
    setDragKind(null);
    try {
      if (event?.currentTarget?.hasPointerCapture?.(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    } catch { /* ignore */ }
    if (drag.mode === 'node') {
      const positions = viewRef.current.dragPositions;
      const moved = movedRef.current;
      viewRef.current.dragPositions = null;
      if (drag.single === true) {
        // 普通: a click selects exactly this node; a drag moves it and selects it.
        selectIds(new Set([drag.ids[0]]), drag.ids[0]);
        suppressClickRef.current = true;
      }
      // A plain click on a selected card must not pin it (and must not create a
      // view): only an actual drag writes coordinates.
      if (moved > 3 && positions instanceof Map && typeof onPinNodes === 'function') {
        onPinNodes([...positions.entries()].map(([id, point]) => ({ id, x: point.x, y: point.y })));
      }
      schedule();
      return;
    }
    if (drag.mode === 'pan' && drag.blank === true && movedRef.current <= 4) {
      // 普通: clicking empty space clears the single selection (the one place a
      // click is allowed to clear; 选择 mode never clears).
      selectIds(new Set(), null);
      suppressClickRef.current = true;
      schedule();
      return;
    }
    if (drag.mode !== 'marquee') { marqueeRef.current = null; schedule(); return; }
    const rect = marqueeRef.current;
    marqueeRef.current = null;
    if (movedRef.current > 6 && rect !== null) {
      const view = viewRef.current;
      const host = hostRef.current;
      const box = host ? host.getBoundingClientRect() : { left: 0, top: 0 };
      const toWorld = (sx, sy) => ({
        x: (sx - box.left - view.pan.x) / view.zoom,
        y: (sy - box.top - view.pan.y) / view.zoom,
      });
      const a = toWorld(rect.x1 + box.left, rect.y1 + box.top);
      const b = toWorld(rect.x2 + box.left, rect.y2 + box.top);
      const hits = itemsInRect({ x1: a.x, y1: a.y, x2: b.x, y2: b.y });
      // A marquee that caught nothing is a miss, not a command to clear: the
      // operator often starts the drag a few pixels off the target.
      if (hits.length === 0) { suppressClickRef.current = true; schedule(); return; }
      const next = new Set(drag.base);
      if (drag.subtractive) { for (const id of hits) next.delete(id); }
      else if (drag.additive) { for (const id of hits) next.add(id); }
      else { next.clear(); for (const id of hits) next.add(id); }
      selectIds(next, hits[hits.length - 1]);
      suppressClickRef.current = true;
      schedule();
      return;
    }
    // A click (no drag): add or focus the card under the cursor; a blank click
    // changes nothing. See applyCardClick for the whole policy. A locked
    // selection ignores clicks entirely, like it ignores marquees.
    if (selectionLocked === true) { suppressClickRef.current = true; schedule(); return; }
    // Screen -> world: hitTestDag works in world coordinates. Passing client
    // coordinates made every click miss once the click path started suppressing
    // the synthetic click that used to cover for it.
    const hit = hitTestDag(sceneRef.current, worldPointOf(event));
    if (hit !== null) {
      applyCardClick(hit, event);
      suppressClickRef.current = true;
    }
    schedule();
  };
  const onClick = (event) => {
    if (tool === 'normal') return; // endDrag owns clicks in 普通 mode
    // Real pointer input is handled in endDrag; a bare click (keyboard, tests,
    // synthetic) still selects, but must not run twice for the same gesture.
    if (suppressClickRef.current) { suppressClickRef.current = false; return; }
    if (movedRef.current > 6) { movedRef.current = 0; return; }
    if (selectionLocked === true) return;
    const hit = hitTestDag(sceneRef.current, worldPointOf(event));
    applyCardClick(hit, event); // blank click changes nothing
  };
  const onDoubleClick = (event) => {
    const hit = hitTestDag(sceneRef.current, worldPointOf(event));
    // Double-click is the primary "open details" gesture; the transcript lives in
    // the context menu because it is not the common case.
    if (hit !== null && typeof onOpenDetail === 'function') onOpenDetail(hit.id);
  };
  const closeMenu = React.useCallback(() => { setMenu(null); setOpenSubmenuKey(null); }, []);
  React.useEffect(() => {
  if (menu === null) return undefined;
  const onDocPointer = () => closeMenu();
  const onDocKey = (event) => { if (event.key === 'Escape') closeMenu(); };
  document.addEventListener('pointerdown', onDocPointer);
  document.addEventListener('keydown', onDocKey);
  return () => {
    document.removeEventListener('pointerdown', onDocPointer);
    document.removeEventListener('keydown', onDocKey);
  };
  }, [menu, closeMenu]);

    const onContextMenu = (event) => {
    const targetEl = event?.target && typeof event.target.closest === 'function'
      ? event.target
      : event?.target?.parentElement;
    if (targetEl?.closest?.('input, textarea, .rl-dag-search, .rl-dag-hud, .rl-menu, .rl-canvas-toolbar, .rl-canvas-search')) return;
    if (typeof event?.preventDefault === 'function') event.preventDefault();
    // Right-drag pans the canvas; only a right click (no movement) opens the menu.
    if (movedRef.current > 3) { movedRef.current = 0; return; }
    const hit = hitTestDag(sceneRef.current, worldPointOf(event));
    const id = hit === null ? null : hit.id;
  if (id !== null) onSelect(id);
  const rect = hostRef.current ? hostRef.current.getBoundingClientRect() : { left: 0, top: 0 };
  const itemCount = menuItemsFor(id).length;
  const viewWidth = rect.width || hostRef.current?.clientWidth || 0;
  const viewHeight = rect.height || hostRef.current?.clientHeight || 0;
  const position = clampMenuPosition(
    (event.clientX ?? 0) - rect.left,
    (event.clientY ?? 0) - rect.top,
    220,
    Math.min(480, 16 + itemCount * 29),
    viewWidth,
    viewHeight,
  );
  setMenu({ nodeId: id, x: Math.round(position.x), y: Math.round(position.y) });
  };

  const selectionCount = (selection instanceof Set ? selection : new Set(selection ?? [])).size;
  const selectionAction = (action, nodeId = null) => {
    if (typeof onSelectionAction === 'function') onSelectionAction(action, nodeId);
  };
  const menuItemsFor = (nodeId) => {
    if (nodeId === null) {
      return [
        selectionCount === 0 ? null : { key: 'ask', label: t('ws.menu.ask', { count: selectionCount }), run: () => selectionAction('ask') },
        selectionCount === 0 ? null : { key: 'favorite', label: t('ws.menu.favoriteSelection'), run: () => selectionAction('favorite') },
        selectionCount === 0 ? null : { key: 'copy', label: t('ws.menu.copySelection'), run: () => selectionAction('copy') },
        selectionCount === 0 ? null : { key: 'tag', label: t('ws.menu.batchTag'), run: () => selectionAction('tag') },
        { key: 'query', label: t('ws.menu.querySelect'), run: () => { if (typeof onOpenQuery === 'function') onOpenQuery(); } },
        selectionCount === 0 ? null : { key: 'collection', label: t('ws.menu.cluster'), run: () => selectionAction('collection') },
        selectionCount === 0 ? null : { key: 'slice', label: t('ws.menu.saveView'), run: () => selectionAction('slice') },
        selectionCount === 0 ? null : { key: 'idea', label: t('ws.menu.idea'), run: () => selectionAction('idea') },
        { key: 'focus', label: t('ws.menu.focusSelection'), run: () => selectionAction('focus') },
        { key: 'clear', label: t('ws.menu.clearSelection'), run: () => selectionAction('clear') },
        { key: 'fit', label: t('ws.menu.fit'), run: fit },
        { key: 'zoom-in', label: t('ws.menu.zoomIn'), run: () => zoomBy(1.2) },
        { key: 'zoom-out', label: t('ws.menu.zoomOut'), run: () => zoomBy(1 / 1.2) },
      ].filter(Boolean);
    }
    const node = sceneRef.current?.byId?.get(nodeId)?.node ?? null;
    // The canvas and the conversation lists share one item builder, so both
    // right-click menus offer exactly the same actions (including 建簇).
    const augmented = node === null ? null : { ...node, childCount: sceneRef.current?.childCount?.get(nodeId) ?? 0 };
    return nodeMenuItemsOf({
      node: augmented,
      nodeId,
      favoriteIds,
      selection: selectionOf(),
      selectionCount,
      t,
      actions: {
        successor: onSuccessor,
        files: onOpenFiles,
        detail: onOpenDetail,
        trace: onOpenTrace,
        native: (id) => onOpenNative(id, 'trajectory'),
        nodeAction: onNodeAction,
        continue: onContinue,
        merge: onOpenMergeCreate,
        proposalAction: onProposalAction,
        retry: onRetryRequest,
        escalate: onEscalate,
        favorite: onToggleFavorite,
        askNode: (id) => selectionAction('ask', id),
        askSelection: () => selectionAction('ask'),
        only: (id) => selectionAction('only', id),
        add: (id) => selectionAction('add', id),
        remove: (id) => selectionAction('remove', id),
        cluster: () => selectionAction('cluster'),
        saveView: () => selectionAction('slice'),
        batchTag: () => selectionAction('tag'),
        idea: () => selectionAction('idea'),
        copySelection: () => selectionAction('copy'),
        clearSelection: () => selectionAction('clear'),
      },
    });
  };

  // Flip nested levels to the left when the root menu sits in the right half.
  const flipSubmenu = (sizeRef.current.width || 0) > 0
    && (menu?.x ?? 0) > (sizeRef.current.width || 0) * 0.6;

  const renderMenuLevel = (items, depth, style, extraClass = '', headLabel = '') => h(
    'div',
    {
      className: 'rl-dag-menu' + (depth > 0 ? ' rl-dag-menu-sub' : '') + extraClass,
      'data-testid': depth === 0 ? 'dag-context-menu' : 'dag-context-submenu',
      role: 'menu',
      style,
      onPointerDown: (event) => event?.stopPropagation(),
      onContextMenu: (event) => { event?.preventDefault?.(); event?.stopPropagation?.(); },
    },
    headLabel === '' ? null : h('div', { className: 'rl-dag-menu-head' }, headLabel),
    items.map((item, itemIndex) => {
      if (item?.kind === 'separator') return h('div', { key: 'sep-' + depth + '-' + String(item.key ?? itemIndex), className: 'rl-dag-menu-sep' });
      const children = Array.isArray(item.children) ? item.children : [];
      const open = children.length > 0 && openSubmenuKey === item.key;
      return h('div', { key: 'wrap-' + item.key, className: 'rl-dag-menu-wrap' },
        h('button', {
          type: 'button',
          role: 'menuitem',
          'aria-haspopup': children.length > 0 ? 'menu' : undefined,
          'aria-expanded': children.length > 0 ? open : undefined,
          className: 'rl-dag-menu-item' + (open ? ' rl-dag-menu-item-open' : ''),
          // Only a parent item may change the open level. Clearing it on a leaf
          // hover closed the submenu the moment the pointer moved onto it.
          onMouseEnter: () => {
            if (children.length > 0) {
              if (openSubmenuKey !== item.key) setOpenSubmenuKey(item.key);
              return;
            }
            // Keep the current level open while moving inside it.
          },
          onClick: (event) => {
            if (children.length > 0) { event?.stopPropagation?.(); setOpenSubmenuKey(open ? null : item.key); return; }
            closeMenu();
            item.run();
          },
        },
        h('span', { className: 'rl-dag-menu-label' }, item.label),
        children.length > 0 ? h('span', { className: 'rl-dag-menu-arrow', 'aria-hidden': true }, '▸') : null),
        open
          ? renderMenuLevel(children, depth + 1, { top: 0, left: '100%' }, flipSubmenu ? ' rl-dag-menu-sub-flip' : '')
          : null,
      );
    }),
  );

  /** Content bounds of the whole graph, cached per scene. */
  const sceneBounds = () => {
    const scene = sceneRef.current;
    const cache = minimapCacheRef.current;
    if (cache.scene === scene && cache.bounds !== null) return cache.bounds;
    let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
    for (const item of scene?.items ?? []) {
      minX = Math.min(minX, item.x); minY = Math.min(minY, item.y);
      maxX = Math.max(maxX, item.x + item.w); maxY = Math.max(maxY, item.y + item.h);
    }
    const bounds = Number.isFinite(minX) ? { minX, minY, maxX, maxY } : null;
    cache.scene = scene;
    cache.bounds = bounds;
    return bounds;
  };

  /**
   * Minimap: the whole graph at a glance, with the viewport rectangle and the
   * selected/favorite markers. Content is cached per scene; only the viewport
   * rectangle is redrawn while panning.
   */
  const paintMinimap = (size, view) => {
    const canvas = minimapRef.current;
    if (!canvas || !(size.width > 0)) return;
    const width = canvas.width;
    const height = canvas.height;
    const dpr = view.dpr || 1;
    const ctx = canvas.getContext('2d');
    // Headless canvases (jsdom) expose a partial context; the minimap is purely
    // decorative, so degrade instead of throwing inside paint().
    if (!ctx || typeof ctx.fillRect !== 'function' || typeof ctx.strokeRect !== 'function') return;
    const bounds = sceneBounds();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width / dpr, height / dpr);
    if (bounds === null) return;
    const cssW = width / dpr;
    const cssH = height / dpr;
    const pad = 4;
    const scale = Math.min((cssW - pad * 2) / Math.max(1, bounds.maxX - bounds.minX), (cssH - pad * 2) / Math.max(1, bounds.maxY - bounds.minY));
    const ox = pad - bounds.minX * scale;
    const oy = pad - bounds.minY * scale;
    const cache = minimapCacheRef.current;
    if (cache.canvas === null || cache.scene !== sceneRef.current) {
      const off = typeof document !== 'undefined' && typeof document.createElement === 'function' ? document.createElement('canvas') : null;
      if (off !== null) {
        off.width = width;
        off.height = height;
        const octx = off.getContext('2d');
        if (octx && typeof octx.fillRect === 'function') {
          octx.setTransform(dpr, 0, 0, dpr, 0, 0);
          const theme = dagTheme();
          for (const item of sceneRef.current?.items ?? []) {
            octx.fillStyle = item.color ?? theme.muted;
            octx.fillRect(ox + item.x * scale, oy + item.y * scale, Math.max(1, item.w * scale), Math.max(1, item.h * scale));
          }
        }
        cache.canvas = off;
      }
    }
    if (cache.canvas !== null && typeof ctx.drawImage === 'function') ctx.drawImage(cache.canvas, 0, 0, cssW, cssH);
    const theme = dagTheme();
    // Viewport rectangle.
    const vx = ox + (-view.pan.x / view.zoom) * scale;
    const vy = oy + (-view.pan.y / view.zoom) * scale;
    const vw = (size.width / view.zoom) * scale;
    const vh = (size.height / view.zoom) * scale;
    ctx.strokeStyle = theme.accent;
    ctx.lineWidth = 1.5;
    ctx.strokeRect(vx, vy, vw, vh);
    // Selected + favorite markers.
    const ids = selection instanceof Set ? selection : new Set(selection ?? []);
    const favs = favoriteIds instanceof Set ? favoriteIds : new Set();
    for (const item of sceneRef.current?.items ?? []) {
      const isSelected = ids.has(item.id);
      const isFav = favs.has(item.id);
      if (!isSelected && !isFav) continue;
      ctx.fillStyle = isSelected ? theme.accent : theme.text;
      const px = ox + (item.x + item.w / 2) * scale;
      const py = oy + (item.y + item.h / 2) * scale;
      if (typeof ctx.arc !== 'function') break;
      ctx.beginPath();
      ctx.arc(px, py, 2.2, 0, Math.PI * 2);
      ctx.fill();
    }
  };

  // Focus the current selection: fit its bounding box, or the whole graph when
  // the selection is empty.
  const focusSelection = () => {
    const scene = sceneRef.current;
    const size = sizeRef.current;
    const view = viewRef.current;
    const ids = selection instanceof Set ? selection : new Set(selection ?? []);
    if (scene === null || ids.size === 0 || size.width <= 0 || size.height <= 0) return;
    let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
    for (const id of ids) {
      const item = scene.byId.get(id);
      if (item === undefined) continue;
      minX = Math.min(minX, item.x); minY = Math.min(minY, item.y);
      maxX = Math.max(maxX, item.x + item.w); maxY = Math.max(maxY, item.y + item.h);
    }
    if (!Number.isFinite(minX)) return;
    const pad = 80;
    const zoom = Math.min(
      MAX_ZOOM,
      Math.max(MIN_ZOOM, Math.min((size.width - pad * 2) / Math.max(1, maxX - minX), (size.height - pad * 2) / Math.max(1, maxY - minY), 1.4)),
    );
    view.zoom = zoom;
    view.pan = { x: size.width / 2 - ((minX + maxX) / 2) * zoom, y: size.height / 2 - ((minY + maxY) / 2) * zoom };
    schedule();
  };
  const focusSeenRef = React.useRef(focusToken);
  React.useEffect(() => {
    if (focusToken === focusSeenRef.current) return;
    focusSeenRef.current = focusToken;
    focusSelection();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusToken]);

  const onKeyDown = (event) => {
    if (event.key === '*' && typeof onToggleFavorite === 'function') {
      const ids = selection instanceof Set ? [...selection] : [];
      if (ids.length > 0) { event.preventDefault(); for (const id of ids) onToggleFavorite(id); return; }
    }
    if (event.key === 'Escape' && selectionLocked !== true) {
      const ids = selection instanceof Set ? selection : new Set(selection ?? []);
      if (ids.size > 0) { event.preventDefault(); selectIds(new Set(), null); return; }
    }
    if (event.key === ' ' || event.code === 'Space') { event.preventDefault(); return; }
    const view = viewRef.current;
    const step = 80;
    if (event.key === 'ArrowLeft') view.pan = { ...view.pan, x: view.pan.x + step };
    else if (event.key === 'ArrowRight') view.pan = { ...view.pan, x: view.pan.x - step };
    else if (event.key === 'ArrowUp') view.pan = { ...view.pan, y: view.pan.y + step };
    else if (event.key === 'ArrowDown') view.pan = { ...view.pan, y: view.pan.y - step };
    else if (event.key === '+' || event.key === '=') zoomBy(1.2);
    else if (event.key === '-') zoomBy(1 / 1.2);
    else if (event.key === '0') fit();
    else if (event.key === 'Enter' && selectedId !== null) {
      const selectedItem = sceneRef.current?.byId?.get(selectedId);
      if (selectedItem?.isGpuJob === true && typeof onOpenDetail === 'function') onOpenDetail(selectedId);
      else if (typeof onOpenNative === 'function') onOpenNative(selectedId, 'trajectory');
    }
    else return;
    event.preventDefault?.();
    schedule();
  };

  return h(
    'div',
    {
      className: 'rl-canvas'
        + (panMode === true ? ' rl-canvas-pan' : '')
        + (panMode !== true && hoverId !== null ? ' rl-canvas-hover' : '')
        + (dragKind !== null ? ' rl-canvas-drag-' + dragKind : ''),
      ref: hostRef,
      onContextMenu,
    },
    rail ?? null,
    selectionBar ?? null,
    h('canvas', {
      className: 'rl-minimap',
      'data-testid': 'dag-minimap',
      ref: minimapRef,
      width: 176 * 2,
      height: 120 * 2,
      style: { width: '176px', height: '120px' },
      onPointerDown: (event) => {
        const canvas = minimapRef.current;
        const bounds = sceneBounds();
        if (!canvas || bounds === null) return;
        const rect = canvas.getBoundingClientRect();
        const pad = 4;
        const scale = Math.min((176 - pad * 2) / Math.max(1, bounds.maxX - bounds.minX), (120 - pad * 2) / Math.max(1, bounds.maxY - bounds.minY));
        const ox = pad - bounds.minX * scale;
        const oy = pad - bounds.minY * scale;
        const worldX = ((event.clientX ?? 0) - rect.left - ox) / scale;
        const worldY = ((event.clientY ?? 0) - rect.top - oy) / scale;
        const view = viewRef.current;
        const size = sizeRef.current;
        view.pan = { x: size.width / 2 - worldX * view.zoom, y: size.height / 2 - worldY * view.zoom };
        schedule();
        try { event.currentTarget.setPointerCapture?.(event.pointerId); } catch { /* best effort */ }
      },
      onPointerMove: (event) => {
        if (event?.buttons !== 1) return;
        const canvas = minimapRef.current;
        const bounds = sceneBounds();
        if (!canvas || bounds === null) return;
        const rect = canvas.getBoundingClientRect();
        const pad = 4;
        const scale = Math.min((176 - pad * 2) / Math.max(1, bounds.maxX - bounds.minX), (120 - pad * 2) / Math.max(1, bounds.maxY - bounds.minY));
        const ox = pad - bounds.minX * scale;
        const oy = pad - bounds.minY * scale;
        const worldX = ((event.clientX ?? 0) - rect.left - ox) / scale;
        const worldY = ((event.clientY ?? 0) - rect.top - oy) / scale;
        const view = viewRef.current;
        const size = sizeRef.current;
        view.pan = { x: size.width / 2 - worldX * view.zoom, y: size.height / 2 - worldY * view.zoom };
        schedule();
      },
    }),
    h('canvas', {
      ref: canvasRef,
      className: 'rl-dag-canvas',
      'data-testid': 'dag-canvas',
      role: 'application',
      tabIndex: 0,
      'aria-label': t('ws.canvas.label'),
      onPointerDown,
      onPointerMove,
      onPointerUp: endDrag,
      onPointerCancel: endDrag,
      onClick,
      onDoubleClick,
      onKeyDown,
    }),
    menu === null ? null : renderMenuLevel(
      menuItemsFor(menu.nodeId),
      0,
      { left: Math.min(menu.x, Math.max(0, (sizeRef.current.width || 0) - 210)), top: Math.min(menu.y, Math.max(0, (sizeRef.current.height || 0) - 240)) },
      '',
      menu.nodeId,
    ),
    h(
      'div',
      { className: 'rl-canvas-toolbar' },
      typeof onOpenPalette === 'function' ? h(LabButton, {
        label: '⌘K',
        variant: 'ghost',
        title: t('ws.search.title'),
        onClick: onOpenPalette,
      }) : null,
      // Canvas tool: select vs pan. Panning also works with middle/right/space, so
      // this is a preference for trackpads and tablets, not a mode you are stuck in.
      h('span', { className: 'rl-mode-switch', 'data-testid': 'canvas-mode' },
        h(LabButton, {
          label: '🖱',
          variant: tool === 'normal' ? 'primary' : 'ghost',
          title: t('ws.canvas.mode.normal') + '：' + t('ws.canvas.mode.normalHint'),
          ariaLabel: t('ws.canvas.mode.normal'),
          testId: 'mode-normal',
          onClick: () => { if (typeof onCanvasToolChange === 'function') onCanvasToolChange('normal'); },
        }),
        h(LabButton, {
          label: '⬚',
          variant: tool === 'select' ? 'primary' : 'ghost',
          title: t('ws.canvas.mode.select') + '：' + t('ws.canvas.mode.selectHint'),
          ariaLabel: t('ws.canvas.mode.select'),
          testId: 'mode-select',
          onClick: () => { if (typeof onCanvasToolChange === 'function') onCanvasToolChange('select'); },
        }),
        h(LabButton, {
          label: '✋',
          variant: tool === 'pan' ? 'primary' : 'ghost',
          title: t('ws.canvas.mode.pan') + '：' + t('ws.canvas.mode.panHint'),
          ariaLabel: t('ws.canvas.mode.pan'),
          testId: 'mode-pan',
          onClick: () => { if (typeof onCanvasToolChange === 'function') onCanvasToolChange('pan'); },
        })),
      h(LabButton, {
        label: '☑ ' + String((selection instanceof Set ? selection.size : 0)),
        variant: 'ghost',
        title: t('ws.select.windowTitle'),
        ariaLabel: t('ws.select.windowTitle'),
        testId: 'open-selection',
        onClick: onOpenSelection,
      }),
      h(LabButton, {
        label: '⌕',
        variant: 'ghost',
        title: t('ws.query.title'),
        ariaLabel: t('ws.query.title'),
        testId: 'open-query',
        onClick: onOpenQuery,
      }),
      // The current view, always visible and clickable: it opens the view list.
      h(LabButton, {
        label: t('ws.views.current', {
          name: viewActive === true ? String(activeSliceName ?? '') : t('ws.slices.defaultName'),
        }),
        variant: 'ghost',
        className: 'rl-view-chip',
        testId: 'current-view',
        title: t('ws.views.currentHint'),
        onClick: onOpenSlices,
      }),
      typeof onOpenQuestions === 'function' ? h(LabButton, {
        label: '? ' + String(questionsCount ?? 0),
        variant: 'ghost',
        title: t('ws.questions.title'),
        onClick: onOpenQuestions,
      }) : null,
      typeof onOpenCollections === 'function' ? h(LabButton, {
        label: t('ws.collections.short') + ' ' + String(collectionsCount ?? 0),
        variant: 'ghost',
        title: t('ws.collections.title'),
        onClick: onOpenCollections,
      }) : null,
      typeof onOpenFavorites === 'function' ? h(LabButton, {
        label: '★ ' + String(favoriteIds instanceof Set ? favoriteIds.size : 0),
        variant: favoritesOpen === true ? 'primary' : 'ghost',
        title: t('ws.fav.title'),
        onClick: onOpenFavorites,
      }) : null,
      h('input', {
        ref: searchRef,
        className: 'rl-canvas-search',
        type: 'search',
        value: searchQuery,
        placeholder: t('ws.canvas.searchPlaceholder'),
        'aria-label': t('ws.canvas.searchPlaceholder'),
        title: t('ws.canvas.searchHint'),
        onInput: (event) => {
          const val = event?.target?.value ?? '';
          setSearchQuery(val);
          if (val.trim() === '') {
            lastSearchedQueryRef.current = '';
            setSearchHitId(null);
            setSearchMatches([]);
            setSearchIndex(0);
            setSearchNote('');
          } else if (val !== lastSearchedQueryRef.current) {
            setSearchMatches([]);
            setSearchHitId(null);
            setSearchNote('');
          }
        },
        onChange: (event) => {
          const val = event?.target?.value ?? '';
          setSearchQuery(val);
          if (val.trim() === '') {
            lastSearchedQueryRef.current = '';
            setSearchHitId(null);
            setSearchMatches([]);
            setSearchIndex(0);
            setSearchNote('');
          } else if (val !== lastSearchedQueryRef.current) {
            setSearchMatches([]);
            setSearchHitId(null);
            setSearchNote('');
          }
        },
        onKeyDown: (event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            if (searchQuery !== lastSearchedQueryRef.current || searchMatches.length === 0) runSearch();
            else if (event.shiftKey) nextSearchMatch(-1);
            else nextSearchMatch(1);
          }
          if (event.key === 'Escape') { lastSearchedQueryRef.current = ''; setSearchQuery(''); setSearchHitId(null); setSearchMatches([]); setSearchNote(''); }
        },
      }),
      h(LabButton, { label: t('ws.canvas.searchGo'), variant: 'ghost', onClick: runSearch, title: t('ws.canvas.searchHint') }),
      searchMatches.length > 1 ? h(LabButton, { label: '◀', variant: 'ghost', onClick: () => nextSearchMatch(-1), title: t('ws.canvas.searchPrev') }) : null,
      searchMatches.length > 1 ? h(LabButton, { label: '▶', variant: 'ghost', onClick: () => nextSearchMatch(1), title: t('ws.canvas.searchNext') }) : null,
      typeof onToggleRail === 'function' ? h(LabButton, {
        label: t(railOpen === true ? 'ws.rail.hide' : 'ws.rail.show'),
        variant: railOpen === true ? 'primary' : 'ghost',
        onClick: onToggleRail,
        title: t('ws.rail.toggleHint'),
      }) : null,
      gpuJobCount > 0 && typeof onToggleGpuJobs === 'function' ? h(LabButton, {
        label: t(showGpuJobs === true ? 'ws.canvas.hideGpuJobs' : 'ws.canvas.showGpuJobs', { count: gpuJobCount }),
        variant: showGpuJobs === true ? 'primary' : 'ghost',
        testId: 'canvas-toggle-gpu-jobs',
        onClick: onToggleGpuJobs,
        title: t('ws.canvas.gpuJobsToggleHint'),
      }) : null,
      h(LabButton, { label: t('ws.canvas.fit'), variant: 'ghost', onClick: fit, title: t('ws.canvas.fit') }),
      h(LabButton, { label: '＋', variant: 'ghost', onClick: () => zoomBy(1.2), title: t('ws.canvas.zoomIn') }),
      h('span', { className: 'rl-canvas-zoom' }, zoomPct + '%'),
      h(LabButton, { label: '－', variant: 'ghost', onClick: () => zoomBy(1 / 1.2), title: t('ws.canvas.zoomOut') }),
    ),
    searchNote !== '' ? h('div', { className: 'rl-canvas-search-note' }, searchNote) : null,
    safeNodes.length > 0 ? h('div', { className: 'rl-canvas-hint' }, t('ws.canvas.hint')) : null,
    safeNodes.length === 0 ? h('div', { className: 'rl-canvas-empty' }, t('ws.canvas.empty')) : null,

  );
}

/** World position of one selected node (overlay card placement). */
function selectedNodePosition(scene, id) {
  const item = scene?.byId?.get(id);
  return item === undefined || item === null ? { x: 0, y: 0 } : { x: item.x, y: item.y };
}

/** Parent title lookup for a node card subtitle (merge nodes list all parents). */
function parentTitleOf(node, nodes) {
  const parentIds = nodeParentIdsOf(node);
  if (parentIds.length === 0) return '';
  const titles = parentIds.map((parentId) => {
    for (const candidate of nodes) if (nodeIdOf(candidate) === parentId) return nodeTitleOf(candidate);
    return parentId;
  });
  if (titles.length === 1) return titles[0];
  return titles.slice(0, 2).join(' + ') + (titles.length > 2 ? ' +…' : '');
}
