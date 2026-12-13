function DagCanvas({ nodes, edges, layout, selectedId, now, busyKey, onSelect, onOpenNative, onContinue, onNodeAction, onProposalAction, onRetryRequest, onEscalate, onOpenTrace, onOpenFiles, onSuccessor, onOpenMergeCreate, onOpenDetail, rail, railOpen, onToggleRail, gpuJobCount = 0, showGpuJobs = false, onToggleGpuJobs, gpuJobStatsByParent = null, active = true, t }) {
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
    const dpr = view.dpr;
    const wantW = Math.max(1, Math.round(size.width * dpr));
    const wantH = Math.max(1, Math.round(size.height * dpr));
    if (canvas.width !== wantW) canvas.width = wantW;
    if (canvas.height !== wantH) canvas.height = wantH;
    paintDag(ctx, sceneRef.current ?? { count: 0, items: [], sortedByX: [], segments: [], neighbours: new Map() }, view, size, {
      theme: dagTheme(),
      selectedId,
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

  const onPointerDown = (event) => {
    if (event?.button !== 0) return;
    dragRef.current = { startX: event.clientX ?? 0, startY: event.clientY ?? 0, panX: viewRef.current.pan.x, panY: viewRef.current.pan.y };
    movedRef.current = 0;
    try { event?.currentTarget?.setPointerCapture?.(event.pointerId); } catch (error) { reportClientFault('canvas.dragCapture', error); }
  };
  const onPointerMove = (event) => {
    const drag = dragRef.current;
    if (drag !== null) {
      const dx = (event.clientX ?? 0) - drag.startX;
      const dy = (event.clientY ?? 0) - drag.startY;
      movedRef.current = Math.max(movedRef.current, Math.abs(dx) + Math.abs(dy));
      viewRef.current.pan = { x: drag.panX + dx, y: drag.panY + dy };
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
    if (dragRef.current === null) return;
    dragRef.current = null;
    try {
      if (event?.currentTarget?.hasPointerCapture?.(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    } catch (error) { reportClientFault('canvas.dragRelease', error); }
  };
  const onClick = (event) => {
    if (movedRef.current > 4) { movedRef.current = 0; return; }
    const hit = hitTestDag(sceneRef.current, worldPointOf(event));
    onSelect(hit === null ? null : hit.id);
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
    const hit = hitTestDag(sceneRef.current, worldPointOf(event));
    const id = hit === null ? null : hit.id;
  if (id !== null) onSelect(id);
  const rect = hostRef.current ? hostRef.current.getBoundingClientRect() : { left: 0, top: 0 };
  setMenu({
    nodeId: id,
    x: Math.max(0, Math.round((event.clientX ?? 0) - rect.left)),
    y: Math.max(0, Math.round((event.clientY ?? 0) - rect.top)),
  });
  };

  const menuItemsFor = (nodeId) => {
    if (nodeId === null) {
      return [
        { key: 'fit', label: t('ws.menu.fit'), run: fit },
        { key: 'zoom-in', label: t('ws.menu.zoomIn'), run: () => zoomBy(1.2) },
        { key: 'zoom-out', label: t('ws.menu.zoomOut'), run: () => zoomBy(1 / 1.2) },
        { key: 'clear', label: t('ws.menu.clearSelection'), run: () => onSelect(null) },
      ];
    }
    const node = sceneRef.current?.byId?.get(nodeId)?.node ?? null;
    const status = node === null ? 'planned' : nodeStatusOf(node);
    const childCount = sceneRef.current?.childCount?.get(nodeId) ?? 0;
    const sealed = node === null ? false : nodeSealedFlagOf(node);
    const isMerge = node === null ? false : nodeIsMergeOf(node);
    const isGpuJob = node === null ? false : nodeIsGpuJobOf(node);
    const currentPriority = node === null ? '' : nodePriorityClassOf(node);
    const queued = status === 'planned' && (node?.queued === true || nodeResourceWaitOf(node) !== null);
    const actions = nodeActionsOf({ status, childCount, sealed, isMerge, queued, isGpuJob });

    const builders = {
      child: () => ({ label: t('ws.menu.createChild'), run: () => onSuccessor(nodeId) }),
      files: () => ({ label: t('ws.menu.files'), run: () => onOpenFiles(nodeId) }),
      detail: () => ({ label: t('ws.menu.detail'), run: () => { if (typeof onOpenDetail === 'function') onOpenDetail(nodeId); } }),
      trace: () => ({ label: t('ws.menu.trace'), run: () => onOpenTrace(nodeId) }),
      native: () => ({ label: t('ws.menu.native'), run: () => onOpenNative(nodeId, 'trajectory') }),
      start: () => ({ label: t('ws.menu.start'), run: () => onNodeAction('node.start', nodeId) }),
      cancel: () => ({ label: t(queued ? 'ws.cancel.queue' : 'ws.menu.cancel'), run: () => onNodeAction('node.cancel', nodeId) }),
      continue: () => ({ label: t('ws.menu.continue'), run: () => onContinue(nodeId) }),
      merge: () => ({ label: t('ws.menu.createMerge'), run: () => { if (typeof onOpenMergeCreate === 'function') onOpenMergeCreate(nodeId); } }),
      approve: () => ({ label: t('ws.menu.approve'), run: () => onProposalAction('approve', nodeId) }),
      reject: () => ({ label: t('ws.menu.reject'), run: () => onProposalAction('reject', nodeId) }),
      retry: () => ({ label: t('ws.menu.retry'), run: () => onRetryRequest(nodeId) }),
      escalate: () => ({ label: t('ws.menu.escalate'), run: () => onEscalate(nodeId) }),
      copy: () => ({ label: t('ws.menu.copyId'), run: () => { void copyTextToClipboard(nodeId); } }),
      priority: () => ({
        label: t('ws.menu.priority'),
        children: [
          {
            key: 'raise',
            label: t('ws.menu.priorityRaise'),
            run: () => onNodeAction('node.priority', nodeId, { priority: { class: nodePriorityTargetOf(node, 'raise') } }),
          },
          {
            key: 'lower',
            label: t('ws.menu.priorityLower'),
            run: () => onNodeAction('node.priority', nodeId, { priority: { class: nodePriorityTargetOf(node, 'lower') } }),
          },
          { key: 'sep', kind: 'separator' },
          ...PRIORITY_ORDER.map((cls) => ({
            key: 'set-' + cls,
            label: (cls === currentPriority ? '✓ ' : '') + t('ws.menu.prioritySet', { class: t('priority.' + cls) }),
            run: () => onNodeAction('node.priority', nodeId, { priority: { class: cls } }),
          })),
        ],
      }),
    };
    return actions.map((id) => {
      const build = builders[id];
      if (typeof build !== 'function') return null;
      return { key: id, ...build() };
    }).filter(Boolean);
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

  const onKeyDown = (event) => {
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
    { className: 'rl-canvas' + (dragRef.current !== null ? ' rl-canvas-dragging' : ''), ref: hostRef, onContextMenu },
    rail ?? null,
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
