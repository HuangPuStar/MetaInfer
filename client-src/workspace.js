function WorkspaceScreen({ projectId, initialNodeId, tab, onSelectTab, onNodeChange, onBack, onCleanup, openNativeSession, openNativeFiles, retainCopilotSession, SessionProvider, renderFactorySlot, t }) {
  // Copilot 打开时它几乎盖满工作区：暂停被遮挡区域的轮询，避免两套界面互相刷新。
  const copilotPauseRef = React.useRef(false);
  const { snapshot, events, offline, refresh, retry, reload, loadMore, applyAutoResult, applyCommandResult } = useProjectWorkspace(projectId, t, { pausedRef: copilotPauseRef });
  const [selectedId, setSelectedIdRaw] = React.useState(null);
  // Multi-selection. The canvas owns marquee/shift/alt gestures; `selectedId`
  // stays the single anchor used by detail windows, lineage and the rail, so an
  // explicit source (rail, WAL, audit, search) collapses the selection to one.
  const [selectedIds, setSelectedIds] = React.useState(() => new Set());
  const [selectionLocked, setSelectionLocked] = React.useState(false);
  const [focusToken, setFocusToken] = React.useState(0);
  // Favorites: project-scoped bookmarks, loaded once and kept in sync locally.
  const setSelectedId = React.useCallback((id) => {
    const next = id === null || id === undefined || id === '' ? null : String(id);
    setSelectedIdRaw(next);
    // Anchor only, plus a seed when nothing is selected yet. Never collapse the
    // set: membership changes are explicit (click adds, Alt/Cmd removes, menu
    // clears). Clearing the anchor (null) leaves the selection untouched.
    if (next !== null) setSelectedIds((previous) => selectionAfterFocus(previous, next));
  }, []);
  const applySelection = React.useCallback((ids, anchorId) => {
    const list = Array.isArray(ids) ? ids : Array.from(ids ?? []);
    const next = new Set(list.map((value) => String(value)));
    setSelectedIds(next);
    setSelectedIdRaw(anchorId === undefined || anchorId === null ? null : String(anchorId));
  }, []);
  const clearSelection = React.useCallback(() => applySelection([], null), [applySelection]);
  const [favoriteIds, setFavoriteIds] = React.useState(() => new Set());
  const [favoritesOpen, setFavoritesOpen] = React.useState(false);
  const [favoritesBox, setFavoritesBox] = React.useState({ x: 280, y: 96, w: 360, h: 420, min: false, z: 104 });
  const [paletteOpen, setPaletteOpen] = React.useState(false);
  const [attention, setAttention] = React.useState(null);
  const [attentionLatest, setAttentionLatest] = React.useState(0);
  const attentionCursorKey = 'dsw.metainfer.walCursor.' + projectId;
  const readCursor = () => {
    try {
      const raw = typeof localStorage !== 'undefined' && localStorage !== null ? localStorage.getItem(attentionCursorKey) : null;
      const value = Number(raw);
      return Number.isFinite(value) && value >= 0 ? value : 0;
    } catch { return 0; }
  };
  const writeCursor = (value) => {
    try {
      if (typeof localStorage !== 'undefined' && localStorage !== null) localStorage.setItem(attentionCursorKey, String(value));
    } catch { /* best effort */ }
  };
  React.useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    (async () => {
      try {
        const latestData = await api.fetchWalLatest(projectId, controller.signal, t);
        const latest = Number(asObject(latestData).latestSeq) || 0;
        if (cancelled || latest === 0) return;
        setAttentionLatest(latest);
        const cursor = readCursor();
        if (cursor >= latest) return;
        const data = await api.fetchWal(projectId, { fromSeq: cursor, limit: 200 }, t);
        if (cancelled) return;
        const counts = summarizeWalTiers(asArray(asObject(data).entries));
        setAttention(counts.total === 0 ? null : counts);
      } catch (error) {
        if (!isAbortError(error)) setAttention(null);
      }
    })();
    return () => { cancelled = true; controller.abort(); };
  }, [projectId, t]);
  const [slices, setSlices] = React.useState([]);
  const [slicesOpen, setSlicesOpen] = React.useState(false);
  const [slicesBox, setSlicesBox] = React.useState({ x: 400, y: 150, w: 340, h: 380, min: false, z: 106 });
  const reloadSlices = React.useCallback(async (signal) => {
    try {
      const data = await api.fetchSlices(projectId, signal, t);
      setSlices(asArray(asObject(data).slices));
    } catch (error) {
      if (!isAbortError(error)) setSlices([]);
    }
  }, [projectId, t]);
  React.useEffect(() => {
    const controller = new AbortController();
    void reloadSlices(controller.signal);
    return () => controller.abort();
  }, [reloadSlices]);
  const viewPositionsRef = React.useRef(null);
  const saveSliceFromSelection = React.useCallback(async (name) => {
    const clean = firstString(name).trim();
    const ids = [...selectedIds];
    if (clean === '' || ids.length === 0) return;
    // A slice captures where the nodes are *now*: applying it later restores the
    // coordinates the operator saw when pressing save, not the automatic layout.
    const pins = pinsForNodes(viewPositionsRef.current, ids);
    try {
      const created = await api.command({ type: 'slice.create', projectId, name: clean, query: { nodeIds: ids }, pins }, undefined, t);
      const row = asObject(asObject(created).slice ?? created);
      setSlices((previous) => [...previous, row]);
      setSlicesOpen(true);
    } catch (error) {
      setActionError(describeError(error, t));
    }
  }, [projectId, selectedIds, t]);
  const [questions, setQuestions] = React.useState([]);
  const runNodeQuery = React.useCallback((query) => api.fetchNodeQuery(projectId, query, undefined, t), [projectId, t]);
  const applyQuerySelection = React.useCallback((ids, mode) => {
    const list = asArray(ids).map((value) => firstString(value)).filter((value) => value !== '');
    if (mode === 'add') {
      applySelection([...new Set([...selectedIds, ...list])], list.length > 0 ? list[0] : null);
    } else {
      applySelection(list, list.length > 0 ? list[0] : null);
    }
    setQueryOpen(false);
  }, [applySelection, selectedIds]);
  const [threadOpen, setThreadOpen] = React.useState(false);
  const [threadQuestion, setThreadQuestion] = React.useState(null);
  const [threadBusy, setThreadBusy] = React.useState(false);
  const [threadTargets, setThreadTargets] = React.useState([]);
  const [threadClusters, setThreadClusters] = React.useState([]);
  const [selectedQuestionIds, setSelectedQuestionIds] = React.useState(() => new Set());
  const [canvasView, setCanvasView] = React.useState(null);
  const [planeView, setPlaneView] = React.useState(() => {
    try {
      const stored = typeof localStorage !== 'undefined' ? localStorage?.getItem('dsw.metainfer.planeView') : null;
      return ['tabs', 'stacked', 'overlay', 'space'].includes(stored) ? stored : 'tabs';
    } catch { return 'tabs'; }
  });
  const changePlaneView = React.useCallback((next) => {
    const mode = next === 'stacked' || next === 'overlay' || next === 'space' ? next : 'tabs';
    setPlaneView(mode);
    try { if (typeof localStorage !== 'undefined' && localStorage !== null) localStorage.setItem('dsw.metainfer.planeView', mode); } catch { /* best effort */ }
  }, []);
  const [dagPlane, setDagPlane] = React.useState(() => {
    try {
      const stored = typeof localStorage !== 'undefined' ? localStorage?.getItem('dsw.metainfer.dagPlane') : null;
      return ['records', 'family', 'inquiry', 'code'].includes(stored) ? stored : 'records';
    } catch { return 'records'; }
  });
  const [familyDrill, setFamilyDrill] = React.useState([]);
  const [familyFocus, setFamilyFocus] = React.useState(null);
  const [questionFocus, setQuestionFocus] = React.useState(null);
  const [layerMenu, setLayerMenu] = React.useState(null);
  const [selectedClusterIds, setSelectedClusterIds] = React.useState(() => new Set());
  const [highlightClusterIds, setHighlightClusterIds] = React.useState(() => new Set());
  const [questionDrill, setQuestionDrill] = React.useState([]);
  const planeHistoryRef = React.useRef(null);
  const [planeHistoryIndex, setPlaneHistoryIndex] = React.useState(0);
  if (planeHistoryRef.current === null) {
    planeHistoryRef.current = [{ plane: 'records', family: [], inquiry: [] }];
  }
  const applyPlaneEntry = (entry, index) => {
    setDagPlane(entry.plane);
    setFamilyDrill(asArray(entry.family));
    setQuestionDrill(asArray(entry.inquiry));
    setPlaneHistoryIndex(index);
  };
  const pushPlaneEntry = (entry) => {
    const history = planeHistoryRef.current.slice(0, planeHistoryIndex + 1);
    history.push(entry);
    planeHistoryRef.current = history;
    applyPlaneEntry(entry, history.length - 1);
  };
  const planeEntry = { plane: dagPlane, family: familyDrill, inquiry: questionDrill };
  const codeCommits = React.useMemo(() => {
    const groups = new Map();
    for (const node of asArray(snapshot?.nodes)) {
      const commit = firstString(asObject(asObject(node).git).headCommit);
      if (commit === '') continue;
      const entry = groups.get(commit) ?? { commit, nodes: [], statuses: new Map() };
      entry.nodes.push(nodeIdOf(node));
      const status = nodeStatusOf(node);
      entry.statuses.set(status, (entry.statuses.get(status) ?? 0) + 1);
      groups.set(commit, entry);
    }
    return [...groups.values()]
      .sort((left, right) => right.nodes.length - left.nodes.length)
      .map((entry) => ({ ...entry, statuses: [...entry.statuses.entries()] }));
  }, [snapshot?.nodes]);
  const [threadBox, setThreadBox] = React.useState({ x: 380, y: 140, w: 460, h: 520, min: false, z: 110 });
  const [formalOpen, setFormalOpen] = React.useState(false);
  const [formalBox, setFormalBox] = React.useState(() => {
    const vw = typeof window !== 'undefined' && Number.isFinite(window.innerWidth) ? window.innerWidth : 1600;
    const vh = typeof window !== 'undefined' && Number.isFinite(window.innerHeight) ? window.innerHeight : 1000;
    // Leave room for DSH's left navigation; the workbench lives in the workspace pane.
    const w = Math.min(1480, Math.max(980, vw - 330));
    const h = Math.min(940, Math.max(660, vh - 80));
    return { x: Math.max(20, Math.round((vw - 330 - w) / 2)), y: Math.max(20, Math.round((vh - h) / 2)), w, h, min: false, z: 113 };
  });
  const [miningOpen, setMiningOpen] = React.useState(false);
  const [miningBox, setMiningBox] = React.useState(() => {
    const vw = typeof window !== 'undefined' && Number.isFinite(window.innerWidth) ? window.innerWidth : 1600;
    const vh = typeof window !== 'undefined' && Number.isFinite(window.innerHeight) ? window.innerHeight : 1000;
    const w = Math.min(1480, Math.max(980, vw - 330));
    const h = Math.min(940, Math.max(660, vh - 80));
    return { x: Math.max(20, Math.round((vw - 330 - w) / 2)), y: Math.max(20, Math.round((vh - h) / 2)), w, h, min: false, z: 114 };
  });
  const openThread = React.useCallback((question, targets, clusters) => {
    setThreadQuestion(question ?? null);
    // The anchors are fixed when the window opens: the selection may change while
    // the operator is typing, and the question must still be about what they saw.
    // Reopening an existing question keeps the anchors it was asked with.
    const ownAnchors = question === null || question === undefined ? null : asArray(asObject(asObject(question).anchors).nodes);
    setThreadTargets(Array.isArray(targets) ? targets : (ownAnchors ?? [...selectedIds]));
    const ownClusters = question === null || question === undefined ? null : asArray(asObject(asObject(question).anchors).clusters);
    setThreadClusters(Array.isArray(clusters) ? clusters : (ownClusters ?? []));
    setThreadOpen(true);
    setThreadBox((previous) => ({ ...previous, z: nextFloatZ(), min: false }));
  }, [selectedIds]);
  const sendNewQuestion = React.useCallback(async (text, promptOverride) => {
    const ids = threadTargets;
    setThreadBusy(true);
    try {
      const created = await api.command({ type: 'question.ask', projectId, text, nodeIds: ids, clusterIds: threadClusters, ...(typeof promptOverride === 'string' ? { promptOverride } : {}) }, undefined, t);
      const row = asObject(asObject(created).question ?? created);
      setQuestions((previous) => [row, ...previous]);
      setThreadQuestion(row);
    } finally {
      setThreadBusy(false);
    }
  }, [projectId, threadTargets, threadClusters, t]);
  // While the last message is the operator's, the answer pass is running out of
  // band: poll that question so the reply appears without a page refresh.
  React.useEffect(() => {
    if (threadOpen !== true || threadQuestion === null) return undefined;
    const messages = asArray(threadQuestion.messages);
    const last = messages[messages.length - 1];
    if (last === undefined || last.role !== 'human') return undefined;
    let cancelled = false;
    let tries = 0;
    const tick = async () => {
      if (cancelled) return;
      tries += 1;
      try {
        const data = await api.fetchQuestion(projectId, threadQuestion.id, undefined, t);
        const row = asObject(data);
        if (!cancelled && firstString(row.id) !== '') {
          setThreadQuestion(row);
          setQuestions((previous) => previous.map((entry) => (entry.id === row.id ? row : entry)));
        }
      } catch { /* keep polling */ }
      if (!cancelled && tries < 120) setTimeout(tick, 1500);
    };
    const timer = setTimeout(tick, 700);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [threadOpen, threadQuestion, projectId, t]);

  const previewThreadPrompt = React.useCallback(async (text) => {
    const data = await api.command({
      type: 'question.preview', projectId, text,
      questionId: threadQuestion === null ? undefined : firstString(asObject(threadQuestion).id),
      nodeIds: threadTargets,
      clusterIds: threadClusters,
    }, undefined, t);
    const body = asObject(data);
    const payload = typeof body.prompt === 'string' ? body : asObject(body.data);
    return {
      prompt: typeof payload.prompt === 'string' ? payload.prompt : '',
      system: typeof payload.system === 'string' ? payload.system : '',
    };
  }, [projectId, t, threadClusters, threadQuestion, threadTargets]);

  const sendThreadMessage = React.useCallback(async (questionId, text, promptOverride) => {
    setThreadBusy(true);
    try {
      const updated = await api.command({ type: 'question.message', projectId, questionId, text, ...(typeof promptOverride === 'string' ? { promptOverride } : {}) }, undefined, t);
      const row = asObject(asObject(updated).question ?? updated);
      setThreadQuestion(row);
      setQuestions((previous) => previous.map((entry) => (entry.id === row.id ? row : entry)));
    } finally {
      setThreadBusy(false);
    }
  }, [projectId, t]);
  const [questionsOpen, setQuestionsOpen] = React.useState(false);
  const [questionsBox, setQuestionsBox] = React.useState({ x: 360, y: 130, w: 420, h: 460, min: false, z: 107 });
  const reloadQuestions = React.useCallback(async (signal) => {
    try {
      const data = await api.fetchQuestions(projectId, '', signal, t);
      setQuestions(asArray(asObject(data).questions));
    } catch (error) {
      if (!isAbortError(error)) setQuestions([]);
    }
  }, [projectId, t]);
  React.useEffect(() => {
    const controller = new AbortController();
    void reloadQuestions(controller.signal);
    return () => controller.abort();
  }, [reloadQuestions]);
  const saveIdea = React.useCallback(async (text) => {
    const clean = firstString(text).trim();
    if (clean === '') return;
    try {
      const created = await api.command({ type: 'question.ask', projectId, kind: 'idea', text: clean, nodeIds: [...selectedIds] }, undefined, t);
      const row = asObject(asObject(created).question ?? created);
      setQuestions((previous) => [row, ...previous]);
      setQuestionsOpen(true);
    } catch (error) {
      setActionError(describeError(error, t));
    }
  }, [projectId, selectedIds, t]);

  const askQuestion = React.useCallback(async (text) => {
    const clean = firstString(text).trim();
    const ids = [...selectedIds];
    if (clean === '' || ids.length === 0) return;
    try {
      const created = await api.command({ type: 'question.ask', projectId, text: clean, nodeIds: ids }, undefined, t);
      const row = asObject(asObject(created).question ?? created);
      setQuestions((previous) => [row, ...previous]);
      setQuestionsOpen(true);
    } catch (error) {
      setActionError(describeError(error, t));
    }
  }, [projectId, selectedIds, t]);
  const [collections, setCollections] = React.useState([]);
  const [collectionsOpen, setCollectionsOpen] = React.useState(false);
  const [collectionsBox, setCollectionsBox] = React.useState({ x: 320, y: 110, w: 340, h: 420, min: false, z: 105 });
  const reloadCollections = React.useCallback(async (signal) => {
    try {
      const data = await api.fetchCollections(projectId, signal, t);
      setCollections(asArray(asObject(data).collections));
    } catch (error) {
      if (!isAbortError(error)) setCollections([]);
    }
  }, [projectId, t]);
  React.useEffect(() => {
    const controller = new AbortController();
    void reloadCollections(controller.signal);
    return () => controller.abort();
  }, [reloadCollections]);
  const createCollectionFromSelection = React.useCallback(async (name) => {
    const ids = [...selectedIds];
    const clean = firstString(name).trim();
    if (clean === '' || ids.length === 0) return;
    try {
      const created = await api.command({ type: 'collection.create', projectId, name: clean, nodeIds: ids }, undefined, t);
      const row = asObject(asObject(created).collection ?? created);
      setCollections((previous) => [...previous, row]);
      setCollectionsOpen(true);
    } catch (error) {
      setActionError(describeError(error, t));
    }
  }, [projectId, selectedIds, t]);
  React.useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onKey = (event) => {
      const meta = event.metaKey === true || event.ctrlKey === true;
      if (meta && (event.key === 'k' || event.key === 'K')) {
        event.preventDefault();
        setPaletteOpen((value) => value !== true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  React.useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    (async () => {
      try {
        const data = await api.fetchFavorites(projectId, controller.signal, t);
        if (cancelled) return;
        const rows = asArray(asObject(data).favorites);
        setFavoriteIds(new Set(rows.filter((row) => firstString(row.type) === 'node').map((row) => firstString(row.id))));
      } catch (error) {
        if (!cancelled && !isAbortError(error)) setFavoriteIds(new Set());
      }
    })();
    return () => { cancelled = true; controller.abort(); };
  }, [projectId, t]);
  const jumpToNode = React.useCallback((nodeId) => {
    const id = firstString(nodeId);
    if (id === '') return;
    setSelectedIdRaw(id);
    setSelectedIds((previous) => selectionAfterFocus(previous, id));
    setFocusToken((value) => value + 1);
  }, []);
  const toggleFavorite = React.useCallback(async (nodeId) => {
    const id = firstString(nodeId);
    if (id === '') return;
    const wasFavorite = favoriteIds.has(id);
    setFavoriteIds((previous) => {
      const next = new Set(previous);
      if (wasFavorite) next.delete(id); else next.add(id);
      return next;
    });
    try {
      await api.command(
        { type: wasFavorite ? 'favorite.remove' : 'favorite.add', projectId, type: 'node', id },
        undefined,
        t,
      );
    } catch (error) {
      // Roll back the optimistic toggle so the star reflects reality.
      setFavoriteIds((previous) => {
        const next = new Set(previous);
        if (wasFavorite) next.add(id); else next.delete(id);
        return next;
      });
      setActionError(describeError(error, t));
    }
  }, [favoriteIds, projectId, t]);
  const toggleFavoritesOfSelection = React.useCallback(() => {
    const ids = [...selectedIds];
    if (ids.length === 0) return;
    void Promise.all(ids.map((id) => toggleFavorite(id)));
  }, [selectedIds, toggleFavorite]);

  const [continueNodeId, setContinueNodeId] = React.useState(null);
  const [busyKey, setBusyKey] = React.useState('');
  const [actionError, setActionError] = React.useState('');
  const [actionErrorDiag, setActionErrorDiag] = React.useState('');
  const [actionNotice, setActionNotice] = React.useState('');
  const [successorOpen, setSuccessorOpen] = React.useState(false);
  const [successorNodeId, setSuccessorNodeId] = React.useState(null);
  const [runsOpen, setRunsOpen] = React.useState(false);
  const activeTab = normalizeLabTab(tab);
  // Cross-panel bridge: the node inspector (DAG tab) asks the Profiler tab to
  // open one or more of the node's trace files. A window event keeps the two
  // panels decoupled — the inspector does not need the tab plumbing.
  const [traceRequest, setTraceRequest] = React.useState(null);
  // Detached detail windows: one per node, several at once for comparison.
  const [nodeWindows, setNodeWindows] = React.useState([]);
  // The node list is an optional overlay, closed by default so it never pushes
  // the canvas.
  const [railOpen, setRailOpen] = React.useState(false);
  const [showGpuJobsOnCanvas, setShowGpuJobsOnCanvas] = React.useState(false);
  const [deliverBusy, setDeliverBusy] = React.useState(false);
  const [historyOpen, setHistoryOpen] = React.useState(false);
  const [historyTab, setHistoryTab] = React.useState('wal');
  const [walDetail, setWalDetail] = React.useState(null);
  // One z counter for every floating surface: raising any window (detail, list,
  // history, WAL record) wins over the others, whatever its type.
  // ONE counter for every floating surface. Two counters (node windows starting at
  // 20, the rest at 40) meant a window opened later could still land underneath an
  // older one — e.g. the WAL record opened from the history dialog.
  const nextFloatZ = React.useMemo(() => createZAllocator(100), []);
  const [selectionOpen, setSelectionOpen] = React.useState(false);
  const [selectionBox, setSelectionBox] = React.useState({ x: 300, y: 120, w: 520, h: 520, min: false, z: 109 });
  const [queryOpen, setQueryOpen] = React.useState(false);
  const [queryBox, setQueryBox] = React.useState({ x: 420, y: 170, w: 380, h: 320, min: false, z: 108 });
  const openSelectionWindow = React.useCallback(() => {
    setSelectionOpen(true);
    setSelectionBox((previous) => ({ ...previous, z: nextFloatZ(), min: false }));
  }, [nextFloatZ]);
  const openQuery = React.useCallback(() => {
    setQueryOpen(true);
    setQueryBox((previous) => ({ ...previous, z: nextFloatZ(), min: false }));
  }, [nextFloatZ]);

  const [promptState, setPromptState] = React.useState(null);
  const [promptBox, setPromptBox] = React.useState({ x: 420, y: 180, w: 340, h: 180, min: false, z: 105 });
  const askPrompt = React.useCallback((options) => {
    setPromptState(options);
    setPromptBox((previous) => ({ ...previous, z: nextFloatZ(), min: false }));
  }, [nextFloatZ]);
  const closePrompt = React.useCallback(() => setPromptState(null), []);
  const batchTagSelection = React.useCallback(() => {
    const ids = [...selectedIds];
    if (ids.length === 0) return;
    askPrompt({
      title: t('ws.tag.batchTitle'),
      placeholder: t('ws.tag.batchPlaceholder', { count: ids.length }),
      confirmLabel: t('ws.tag.batchApply'),
      onConfirm: (raw) => {
        const text = firstString(raw).trim();
        if (text === '') return;
        const at = text.indexOf('=');
        const key = (at >= 0 ? text.slice(0, at) : text).trim();
        const value = at >= 0 ? text.slice(at + 1).trim() : 'true';
        if (key === '') return;
        closePrompt();
        void (async () => {
          let failed = 0;
          for (const id of ids) {
            try {
              await api.command({ type: 'attribute.set', projectId, subjectType: 'node', subjectId: id, key, value }, undefined, t);
            } catch { failed += 1; }
          }
          if (failed > 0) setActionError(t('ws.tag.batchDone', { count: ids.length - failed, key }) + ` (${failed} failed)`);
        })();
      },
    });
  }, [askPrompt, closePrompt, projectId, selectedIds, t]);

  const addSelectionToCollection = React.useCallback(async (collectionId) => {
    const ids = [...selectedIds];
    if (ids.length === 0) return;
    try {
      await api.command({ type: 'collection.add', projectId, collectionId, nodeIds: ids }, undefined, t);
      void reloadCollections();
    } catch (error) {
      setActionError(describeError(error, t));
    }
  }, [projectId, reloadCollections, selectedIds, t]);
  const showTreeInDag = React.useCallback((kind, id) => {
    const nodeIds = kind === 'family'
      ? clusterSubtreeMemberNodes(collections, id)
      : questionSubtreeAnchorNodes(questions, id);
    const unique = [...new Set(nodeIds.filter((nodeId) => firstString(nodeId) !== ''))];
    if (unique.length > 0) applySelection(unique, unique[0]);
    setFamilyFocus(null);
    setHighlightClusterIds(new Set());
    pushPlaneEntry({ plane: 'records', family: familyDrill, inquiry: questionDrill });
  }, [applySelection, collections, familyDrill, questionDrill, questions]);

  const pickRailNode = React.useCallback((kind, id) => {
    const nodeId = firstString(id);
    if (kind === 'family') {
      const tree = clusterLevels(collections);
      const kids = asArray(tree.childrenOf.get(nodeId));
      if (kids.length === 0) { showTreeInDag('family', nodeId); return; }
      setFamilyFocus(null);
      setHighlightClusterIds(new Set());
      pushPlaneEntry({ plane: 'family', family: [...asArray(tree.ancestors.get(nodeId)), nodeId], inquiry: questionDrill });
      return;
    }
    const tree = questionTree(questions);
    const kids = asArray(tree.childrenOf.get(nodeId));
    if (kids.length === 0) { showTreeInDag('inquiry', nodeId); return; }
    setQuestionFocus(null);
    pushPlaneEntry({ plane: 'inquiry', family: familyDrill, inquiry: [...asArray(tree.ancestors.get(nodeId)), nodeId] });
  }, [collections, familyDrill, pushPlaneEntry, questionDrill, questions, showTreeInDag]);

  const createParentCluster = React.useCallback(() => {
    const ids = [...selectedClusterIds];
    if (ids.length === 0) return;
    askPrompt({
      title: t('ws.planes.parentClusterTitle'),
      placeholder: t('ws.collections.namePlaceholder'),
      confirmLabel: t('ws.collections.create'),
      onConfirm: (name) => {
        const clean = firstString(name).trim();
        if (clean === '') return;
        closePrompt();
        void (async () => {
          try {
            await api.command({ type: 'collection.create', projectId, name: clean, collectionIds: ids }, undefined, t);
            setSelectedClusterIds(new Set());
            setFamilyFocus(null);
            pushPlaneEntry({ plane: 'family', family: [], inquiry: questionDrill });
            void reloadCollections();
          } catch (error) {
            setActionError(describeError(error, t));
          }
        })();
      },
    });
  }, [askPrompt, closePrompt, projectId, questionDrill, reloadCollections, selectedClusterIds, t]);

  const createChildCollection = React.useCallback((parentId) => {
    const ids = [...selectedIds];
    if (ids.length === 0) return;
    askPrompt({
      title: t('ws.planes.familyChildTitle'),
      placeholder: t('ws.collections.namePlaceholder'),
      confirmLabel: t('ws.planes.familyChildCreate'),
      onConfirm: (name) => {
        const clean = firstString(name).trim();
        if (clean === '') return;
        closePrompt();
        void (async () => {
          try {
            const created = await api.command({ type: 'collection.create', projectId, name: clean, nodeIds: ids }, undefined, t);
            const row = asObject(asObject(created).collection ?? created);
            if (firstString(row.id) !== '') {
              await api.command({ type: 'collection.add', projectId, collectionId: parentId, collectionIds: [row.id] }, undefined, t);
            }
            void reloadCollections();
          } catch (error) {
            setActionError(describeError(error, t));
          }
        })();
      },
    });
  }, [askPrompt, closePrompt, projectId, reloadCollections, selectedIds, t]);
  const toggleQuestionSelection = React.useCallback((questionId) => {
    const id = firstString(questionId);
    if (id === '') return;
    setSelectedQuestionIds((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }, []);
  const createMetaQuestion = React.useCallback(() => {
    const refs = [...selectedQuestionIds];
    if (refs.length === 0) return;
    askPrompt({
      title: t('ws.planes.inquiryMetaTitle'),
      placeholder: t('ws.thread.placeholder'),
      confirmLabel: t('ws.thread.send'),
      onConfirm: (text) => {
        const clean = firstString(text).trim();
        if (clean === '') return;
        closePrompt();
        void (async () => {
          try {
            // Anchor the meta-question to everything the selected conversations
            // point at, not only to the current node selection.
            const anchors = multiQuestionAnchors(questions, refs, selectedIds);
            // The new question is the PARENT: create it without refs, then attach the
            // selected conversations beneath it (child -> parent refs).
            const created = await api.command({
              type: 'question.ask', projectId, text: clean,
              nodeIds: anchors.nodeIds, clusterIds: anchors.clusterIds, refs: [],
            }, undefined, t);
            const row = asObject(asObject(created).question ?? created);
            await api.command({ type: 'question.attach', projectId, parentId: row.id, childIds: refs }, undefined, t);
            // Refetch the canonical list so the client tree and the store cannot drift.
            const refreshed = await api.fetchQuestions(projectId, '', undefined, t);
            setQuestions(asArray(asObject(refreshed).questions));
            setSelectedQuestionIds(new Set());
            openThread(row);
          } catch (error) {
            setActionError(describeError(error, t));
          }
        })();
      },
    });
  }, [askPrompt, closePrompt, openThread, projectId, questions, selectedIds, selectedQuestionIds, t]);

  const handleSelectionAction = React.useCallback((action, nodeId = null) => {
    const clicked = firstString(nodeId);
    const ids = [...selectedIds];
    if (action === 'only' && clicked !== '') { applySelection([clicked], clicked); return; }
    if (action === 'add' && clicked !== '') { applySelection([...new Set([...ids, clicked])], clicked); return; }
    if (action === 'remove' && clicked !== '') {
      const next = ids.filter((id) => id !== clicked);
      applySelection(next, next.length > 0 ? next[0] : null);
      return;
    }
    if (action === 'clear') { clearSelection(); return; }
    if (action === 'focus') { setFocusToken((value) => value + 1); return; }
    if (action === 'copy') { void copyTextToClipboard(ids.join('\n')); return; }
    if (action === 'favorite') { toggleFavoritesOfSelection(); return; }
    if (action === 'tag') { batchTagSelection(); return; }
    if (action === 'ask') {
      const targets = clicked !== '' && !ids.includes(clicked) ? [clicked] : ids;
      if (targets.length === 0) return;
      openThread(null, targets);
      return;
    }
    if (action === 'collection' || action === 'cluster') {
      askPrompt({
        title: t('ws.collections.title'),
        placeholder: t('ws.collections.namePlaceholder'),
        confirmLabel: t('ws.collections.create'),
        onConfirm: (name) => { void createCollectionFromSelection(name); closePrompt(); },
      });
      return;
    }
    if (action === 'slice') {
      askPrompt({
        title: t('ws.views.title'),
        placeholder: t('ws.slices.namePlaceholder'),
        confirmLabel: t('ws.select.slice'),
        onConfirm: (name) => { void saveSliceFromSelection(name); closePrompt(); },
      });
      return;
    }
    if (action === 'idea') {
      askPrompt({
        title: t('ws.ideas.placeholder'),
        placeholder: t('ws.ideas.placeholder'),
        confirmLabel: t('ws.select.idea'),
        onConfirm: (text) => { void saveIdea(text); closePrompt(); },
      });
      return;
    }
  }, [applySelection, askPrompt, batchTagSelection, clearSelection, closePrompt, createCollectionFromSelection, openThread, saveIdea, saveSliceFromSelection, selectedIds, toggleFavoritesOfSelection]);

  const [confirmState, setConfirmState] = React.useState(null);
  const confirmResolverRef = React.useRef(null);
  const askConfirm = React.useCallback((options) => new Promise((resolve) => {
    confirmResolverRef.current = resolve;
    setConfirmState(options);
  }), []);
  const settleConfirm = React.useCallback((value) => {
    const resolve = confirmResolverRef.current;
    confirmResolverRef.current = null;
    setConfirmState(null);
    if (typeof resolve === 'function') resolve(value);
  }, []);
  const [railBox, setRailBox] = React.useState({ x: 12, y: 64, w: 320, h: 460, min: false, z: 101 });
  const [historyBox, setHistoryBox] = React.useState({ x: 180, y: 96, w: 820, h: 560, min: false, z: 102 });
  const [walDetailBox, setWalDetailBox] = React.useState({ x: 240, y: 120, w: 640, h: 500, min: false, z: 103 });
  const openNodeWindow = React.useCallback((nodeId) => {
    const id = firstString(nodeId);
    if (id === '') return;
    const z = nextFloatZ();
    setNodeWindows((previous) => {
      if (previous.some((entry) => entry.nodeId === id)) {
        return previous.map((entry) => (entry.nodeId === id ? { ...entry, min: false, z } : entry));
      }
      const offset = 40 + (previous.length % 6) * 28;
      return [...previous, { nodeId: id, x: 96 + offset, y: 72 + offset, w: 560, h: 520, min: false, z }];
    });
  }, [nextFloatZ]);
  const updateNodeWindow = React.useCallback((nodeId, patch) => {
    setNodeWindows((previous) => previous.map((entry) => (entry.nodeId === nodeId ? { ...entry, ...patch } : entry)));
  }, []);
  const closeNodeWindow = React.useCallback((nodeId) => {
    setNodeWindows((previous) => previous.filter((entry) => entry.nodeId !== nodeId));
  }, []);
  const raiseNodeWindow = React.useCallback((nodeId) => {
    const z = nextFloatZ();
    // Raising must not expand a collapsed window: a single click would then undo
    // the collapse the operator just made. Only z changes here.
    setNodeWindows((previous) => previous.map((entry) => (entry.nodeId === nodeId ? { ...entry, z } : entry)));
  }, [nextFloatZ]);
  const [mountedTabs, setMountedTabs] = React.useState(() => new Set([activeTab]));
  const selectTab = typeof onSelectTab === 'function' ? onSelectTab : () => {};
  const noteNode = typeof onNodeChange === 'function' ? onNodeChange : () => {};
  React.useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onOpenTrace = (event) => {
      const detail = asObject(event?.detail);
      const projectIdOfRequest = firstString(detail.projectId);
      const nodeIdOfRequest = firstString(detail.nodeId);
      const relPaths = asArray(detail.relPaths).map((value) => firstString(value)).filter((value) => value !== '');
      if (projectIdOfRequest === '' || nodeIdOfRequest === '' || relPaths.length === 0) return;
      setTraceRequest({ projectId: projectIdOfRequest, nodeId: nodeIdOfRequest, relPaths, at: Date.now() });
      selectTab('trace');
    };
    const onOpenNodeTrace = (event) => {
      const detail = asObject(event?.detail);
      const nodeIdOfRequest = firstString(detail.nodeId);
      if (nodeIdOfRequest === '') return;
      // No relPaths: the Profiler tab preselects the node and lists its traces.
      setTraceRequest({ projectId: firstString(detail.projectId), nodeId: nodeIdOfRequest, relPaths: [], at: Date.now() });
      selectTab('trace');
    };
    window.addEventListener('metainfer:open-trace', onOpenTrace);
    window.addEventListener('metainfer:open-node-trace', onOpenNodeTrace);
    return () => {
      window.removeEventListener('metainfer:open-trace', onOpenTrace);
      window.removeEventListener('metainfer:open-node-trace', onOpenNodeTrace);
    };
  }, [selectTab]);
  React.useEffect(() => {
    setMountedTabs((previous) => previous.has(activeTab) ? previous : new Set([...previous, activeTab]));
  }, [activeTab]);
  const [replayOpen, setReplayOpen] = React.useState(false);
  const [replayData, setReplayData] = React.useState(null);
  const [replayAt, setReplayAt] = React.useState(0);
  const [replayPlaying, setReplayPlaying] = React.useState(false);
  const [replayLoading, setReplayLoading] = React.useState(false);
  const [replayError, setReplayError] = React.useState('');
  const replayAbortRef = React.useRef(null);
  React.useEffect(() => () => {
    if (replayAbortRef.current !== null) {
      replayAbortRef.current.abort();
      replayAbortRef.current = null;
    }
  }, [projectId]);
  const [runsInitialRunId, setRunsInitialRunId] = React.useState(null);
  const [autoBusy, setAutoBusy] = React.useState(false);
  const [autoConfirmOpen, setAutoConfirmOpen] = React.useState(false);
  const [autonomousConfirmOpen, setAutonomousConfirmOpen] = React.useState(false);
  const [confirmRequest, setConfirmRequest] = React.useState(null);
  // Cancelling a running node is irreversible: confirm first, then send the
  // human confirmation the claim gate requires (a single click must not kill
  // a live attempt by accident).
  const [cancelRequest, setCancelRequest] = React.useState(null);
  const [projectMenuOpen, setProjectMenuOpen] = React.useState(false);
  const [deleteOpen, setDeleteOpen] = React.useState(false);
  const [deleteBusy, setDeleteBusy] = React.useState(false);
  const [deleteError, setDeleteError] = React.useState('');
  const [mergeCreateOpen, setMergeCreateOpen] = React.useState(false);
  const [mergeCreateSeed, setMergeCreateSeed] = React.useState(null);
  const [finishMergeNodeId, setFinishMergeNodeId] = React.useState(null);
  const [pushOpen, setPushOpen] = React.useState(false);
  const [clusterOpen, setClusterOpen] = React.useState(false);
  const [clusterConfigOpen, setClusterConfigOpen] = React.useState(false);
  const [copilotOpen, setCopilotOpen] = React.useState(() => {
    try {
      return typeof localStorage !== 'undefined' && localStorage !== null && localStorage.getItem('dsh.metainfer.copilot.' + projectId) === '1';
    } catch (error) {
      reportClientFault('copilot.preferenceRead', error);
      return false;
    }
  });
  const closeCopilot = React.useCallback(() => {
    setCopilotOpen(false);
    try {
      if (typeof localStorage !== 'undefined' && localStorage !== null) {
        localStorage.setItem('dsh.metainfer.copilot.' + projectId, '0');
      }
    } catch (error) {
      reportClientFault('copilot.preferenceWrite', error);
    }
  }, [projectId]);
  // 打开 Copilot 时暂停工作区轮询与倒计时；仅在从打开切换到关闭时立即恢复刷新（避免首次挂载多刷一次）。
  const prevCopilotOpenRef = React.useRef(copilotOpen);
  React.useEffect(() => {
    const wasOpen = prevCopilotOpenRef.current;
    prevCopilotOpenRef.current = copilotOpen;
    copilotPauseRef.current = copilotOpen;
    if (wasOpen && !copilotOpen && typeof refresh === 'function') refresh();
  }, [copilotOpen, refresh]);
  const busyRef = React.useRef('');
  const autoBusyRef = React.useRef(false);
  const nodes = snapshot?.nodes;
  const edges = snapshot?.edges;
  const project = snapshot?.project;
  const mode = projectConfig(project).executionMode;
  const [executionModes, setExecutionModes] = React.useState(undefined);
  React.useEffect(() => {
    const controller = new AbortController();
    api.health(controller.signal, t)
      .then((health) => { if (!controller.signal.aborted) setExecutionModes(health?.executionModes ?? null); })
      .catch(error => { reportClientFault('workspace.executionModes', error); if (!controller.signal.aborted) setExecutionModes(null); });
    return () => controller.abort();
  }, [projectId, t]);
  // View metadata only. Never merge site capability hints into project.config.
  const editorProject = React.useMemo(() => {
    if (!project) return project;
    const pinned = projectConfig(project).executionSandboxProfile;
    const hints = mode === 'opensandbox' && pinned && pinned !== executionModes?.sandboxProfile
      ? { ...executionModes, sandboxProfile: pinned, sandboxPool: undefined, sandboxDeviceSelection: false }
      : executionModes;
    return { ...project, executionModes: hints };
  }, [project, mode, executionModes]);
  const gpuJobStatsByParent = React.useMemo(() => summarizeGpuJobsByParent(nodes), [nodes]);
  const canvasGraph = React.useMemo(
    () => filterDagCanvasGraph(nodes, edges, { showGpuJobs: showGpuJobsOnCanvas, selectedId }),
    [nodes, edges, showGpuJobsOnCanvas, selectedId],
  );
  const experimentNodes = React.useMemo(
    () => nodes.filter((node) => !nodeIsGpuJobOf(node)),
    [nodes],
  );
  const layout = React.useMemo(() => computeLayout(nodes, edges), [nodes, edges]);
  // Views: an active slice may pin nodes to absolute coordinates. Pins override the
  // automatic layout for those nodes only, so the same node can sit differently in
  // different slices (docs/12 §5).
  const [canvasTool, setCanvasTool] = React.useState(() => {
    try {
      const stored = typeof localStorage !== 'undefined' ? localStorage?.getItem('dsw.metainfer.canvasTool') : null;
      if (stored === 'normal' || stored === 'select' || stored === 'pan') return stored;
      // Migrate the old two-state preference.
      return typeof localStorage !== 'undefined' && localStorage?.getItem('dsw.metainfer.canvasMode') === 'pan' ? 'pan' : 'select';
    } catch { return 'select'; }
  });
  const changeCanvasTool = React.useCallback((next) => {
    const tool = next === 'normal' || next === 'pan' ? next : 'select';
    setCanvasTool(tool);
    try { if (typeof localStorage !== 'undefined' && localStorage !== null) localStorage.setItem('dsw.metainfer.canvasTool', tool); } catch { /* best effort */ }
  }, []);
  const [activeSliceId, setActiveSliceId] = React.useState(null);
  const activeSlice = slices.find((row) => row.id === activeSliceId) ?? null;
  const pinnedLayout = React.useMemo(
    () => applyPinnedLayout(layout, activeSlice?.pins),
    [layout, activeSlice],
  );
  viewPositionsRef.current = pinnedLayout.positions;
  // Pins of the active view live in a ref as well as in state: two drags in a row
  // must merge, not overwrite each other (that is how only the last moved node
  // survived in the saved view).
  const activeViewIdRef = React.useRef(null);
  const viewPinsRef = React.useRef({});
  const currentViewId = activeSlice?.id ?? null;
  if (activeViewIdRef.current !== currentViewId) {
    activeViewIdRef.current = currentViewId;
    viewPinsRef.current = { ...asObject(activeSlice?.pins) };
  }
  const persistViewPins = React.useCallback((viewId, pins) => {
    setSlices((previous) => previous.map((row) => (row.id === viewId ? { ...row, pins } : row)));
    void api.command({ type: 'slice.update', projectId, sliceId: viewId, pins }, undefined, t)
      .catch((error) => setActionError(describeError(error, t)));
  }, [projectId, t]);
  const pinNodes = React.useCallback((moves) => {
    const pins = mergePins(viewPinsRef.current, moves);
    if (Object.keys(pins).length === Object.keys(viewPinsRef.current).length) return;
    viewPinsRef.current = pins;
    if (activeSlice === null) {
      // First drag without a view: create one so the layout has somewhere to live.
      const defaultNames = new Set([t('ws.slices.defaultName'), '布局', 'Layout']);
      const existing = slices.find((row) => defaultNames.has(row.name));
      if (existing !== undefined) {
        setActiveSliceId(existing.id);
        persistViewPins(existing.id, pins);
        return;
      }
      // Optimistic: the cards must stay where they were dropped while the command
      // is in flight, otherwise they snap back for a frame.
      const localId = 'local-' + String(Date.now());
      setSlices((previous) => [...previous, { id: localId, name: t('ws.slices.defaultName'), query: {}, pins, local: true }]);
      setActiveSliceId(localId);
      void api.command({ type: 'slice.create', projectId, name: t('ws.slices.defaultName'), query: {}, pins }, undefined, t)
        .then((created) => {
          const row = asObject(asObject(created).slice ?? created);
          if (firstString(row.id) === '') return;
          setSlices((previous) => previous.map((entry) => (entry.id === localId ? row : entry)));
          setActiveSliceId((current) => (current === localId ? row.id : current));
        })
        .catch((error) => {
          setSlices((previous) => previous.filter((entry) => entry.id !== localId));
          setActiveSliceId((current) => (current === localId ? null : current));
          setActionError(describeError(error, t));
        });
      return;
    }
    persistViewPins(activeSlice.id, pins);
  }, [activeSlice, slices, projectId, persistViewPins, t]);
  const runningNodes = React.useMemo(
    () => experimentNodes
      .filter((node) => nodeStatusOf(node) === 'running')
      .sort((left, right) => {
        const num = (node) => {
          const match = /^n-(\d+)$/.exec(String(node?.id ?? ''));
          return match === null ? Number.MAX_SAFE_INTEGER : Number(match[1]);
        };
        return num(left) - num(right) || String(left?.id ?? '').localeCompare(String(right?.id ?? ''));
      }),
    [experimentNodes],
  );
  const runningCount = runningNodes.length;
  const anyNodeRunning = React.useMemo(
    () => nodes.some((node) => nodeStatusOf(node) === 'running'),
    [nodes],
  );
  const pendingProposalsCount = React.useMemo(
    () => experimentNodes.filter((node) => nodeStatusOf(node) === 'proposed').length,
    [experimentNodes],
  );
  const autoState = snapshot?.auto;
  const autoStatus = autoStatusOf(autoState);
  // Keep ref synchronized on render so useNow immediately reflects copilotOpen.
  copilotPauseRef.current = copilotOpen;
  // Copilot 打开时暂停倒计时刷新，关闭后自动恢复。
  const now = useNow(!copilotPauseRef.current && (anyNodeRunning || autoStatus === 'running'));
  const modelCatalog = useModelCatalog(projectId, t);
  const runsFeed = useRuns(projectId, t);
  const modelOptions = modelCatalog.state.catalog === null ? [] : asArray(modelCatalog.state.catalog.options);
  const modelProviders = modelCatalog.state.catalog === null ? [] : asArray(modelCatalog.state.catalog.providers);
  const promptDefaults = modelCatalog.state.catalog === null ? null : asObject(modelCatalog.state.catalog.promptDefaults);
  const promptPlaceholders = modelCatalog.state.catalog === null ? [] : stringListOf(modelCatalog.state.catalog.promptPlaceholders);

  React.useEffect(() => { rememberLabProject(projectId); }, [projectId]);

  const prevAutoAlertRef = React.useRef({ projectId: '', sig: '' });
  const origDocTitleRef = React.useRef(null);
  React.useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return undefined;
    const restoreTitle = () => {
      if (origDocTitleRef.current !== null && !document.hidden) {
        document.title = origDocTitleRef.current;
        origDocTitleRef.current = null;
      }
    };
    const onVis = () => { if (!document.hidden) restoreTitle(); };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('focus', restoreTitle);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('focus', restoreTitle);
      if (origDocTitleRef.current !== null) {
        document.title = origDocTitleRef.current;
        origDocTitleRef.current = null;
      }
    };
  }, []);
  React.useEffect(() => {
    if (snapshot?.phase !== 'ready') {
      if (prevAutoAlertRef.current.projectId !== projectId) {
        prevAutoAlertRef.current = { projectId: '', sig: '' };
      }
      return;
    }
    const reason = autoPauseReasonOf(autoState);
    const sig = autoStatus + ':' + reason;
    const prev = prevAutoAlertRef.current;
    if (prev.projectId !== projectId || !prev.sig) {
      prevAutoAlertRef.current = { projectId, sig };
      return;
    }
    if (prev.sig === sig) return;
    prevAutoAlertRef.current = { projectId, sig };
    const isPausedAlert = autoStatus === 'paused' && reason !== '' && reason !== 'hostRestarted';
    const isWaitingConfirm = autoStatus === 'waiting' && reason === 'awaitingConfirmation';
    if (isPausedAlert || isWaitingConfirm) {
      const pName = projectNameOf(project) || projectId;
      const title = t('ws.notify.browserTitle', { name: pName });
      const body = isWaitingConfirm
        ? t('ws.notify.waitingBody')
        : t('ws.notify.pausedBody', { reason: t(autoPauseLabelKeyOf(reason)) });
      try {
        if (typeof document !== 'undefined' && document.hidden) {
          if (origDocTitleRef.current === null) origDocTitleRef.current = document.title;
          document.title = '[!] ' + title;
        }
        if (typeof window !== 'undefined' && typeof window.Notification === 'function' && window.Notification.permission === 'granted') {
          new window.Notification(title, { body });
        }
      } catch { /* best-effort browser notification */ }
    }
  }, [snapshot?.phase, autoStatus, autoState, project, projectId, t]);

  // Deep link / Back-Forward: apply the navigation intent once, then let the
  // operator's own selection win. Re-asserting the prop on every selection
  // change raced the click and made the inspector flicker between two nodes.
  const appliedNavRef = React.useRef('');
  React.useEffect(() => {
    const wanted = firstString(initialNodeId);
    const nodeIds = nodes.map((node) => nodeIdOf(node));
    const decision = resolveDeepLinkSelection({
      wanted,
      applied: appliedNavRef.current,
      selectedId: selectedId === null ? '' : selectedId,
      nodeIds,
    });
    appliedNavRef.current = decision.applied;
    if (decision.select !== null) setSelectedId(decision.select);
  }, [initialNodeId, nodes, selectedId]);

  React.useEffect(() => {
    if (selectedId !== null) {
      rememberLabNode(projectId, selectedId);
      noteNode(selectedId);
    }
  }, [projectId, selectedId]);

  React.useEffect(() => {
    if (!Array.isArray(nodes)) return;
    const present = new Set(nodes.map((node) => nodeIdOf(node)));
    // Membership must not outlive the nodes themselves: a deleted node used to
    // stay in the tray forever once focusing stopped clearing the set.
    setSelectedIds((previous) => {
      let changed = false;
      const next = new Set();
      for (const id of previous) {
        if (present.has(id)) next.add(id); else changed = true;
      }
      return changed ? next : previous;
    });
    if (selectedId !== null && !present.has(selectedId)) setSelectedIdRaw(null);
  }, [nodes, selectedId]);

  React.useEffect(() => {
    if (continueNodeId === null) return;
    for (const node of nodes) if (nodeIdOf(node) === continueNodeId) return;
    setContinueNodeId(null);
  }, [nodes, continueNodeId]);

  React.useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined;
    const onKeyDown = (event) => {
      if (event?.key !== 'Escape') return;
      // Escape belongs to whatever has focus: a text field, a floating window or
      // the palette first; only a bare canvas Escape clears the selection.
      const target = event?.target;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable === true) return;
      if (typeof target?.closest === 'function' && target.closest('.rl-node-windows, .rl-modal, .rl-overlay-layer, .rl-canvas-toolbar, .rl-dag-menu')) return;
      if (confirmRequest !== null) {
        event.preventDefault?.();
        setConfirmRequest(null);
        return;
      }
      if (mergeCreateOpen) {
        event.preventDefault?.();
        setMergeCreateOpen(false);
        setMergeCreateSeed(null);
        return;
      }
      if (finishMergeNodeId !== null) {
        event.preventDefault?.();
        setFinishMergeNodeId(null);
        return;
      }
      if (pushOpen) {
        event.preventDefault?.();
        setPushOpen(false);
        return;
      }
      if (clusterOpen) {
        event.preventDefault?.();
        setClusterOpen(false);
        return;
      }
      if (clusterConfigOpen) {
        event.preventDefault?.();
        setClusterConfigOpen(false);
        return;
      }
      if (deleteOpen) {
        event.preventDefault?.();
        setDeleteOpen(false);
        setDeleteError('');
        return;
      }
      if (replayOpen) {
        event.preventDefault?.();
        if (replayAbortRef.current !== null) {
          replayAbortRef.current.abort();
          replayAbortRef.current = null;
        }
        setReplayOpen(false);
        setReplayPlaying(false);
        setReplayLoading(false);
        return;
      }
      if (projectMenuOpen) {
        event.preventDefault?.();
        setProjectMenuOpen(false);
        return;
      }
      if (autonomousConfirmOpen) {
        event.preventDefault?.();
        setAutonomousConfirmOpen(false);
        return;
      }
      if (autoConfirmOpen) {
        event.preventDefault?.();
        setAutoConfirmOpen(false);
        return;
      }
      if (successorOpen) {
        event.preventDefault?.();
        setSuccessorOpen(false);
        setSuccessorNodeId(null);
        return;
      }
      if (runsOpen) {
        event.preventDefault?.();
        setRunsOpen(false);
        setRunsInitialRunId(null);
        return;
      }
      if (continueNodeId !== null) setContinueNodeId(null);
      else if (copilotOpen) setCopilotOpen(false);
      else if (selectionLocked !== true) clearSelection();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [continueNodeId, successorOpen, runsOpen, confirmRequest, autoConfirmOpen, deleteOpen, projectMenuOpen, mergeCreateOpen, finishMergeNodeId, pushOpen, clusterOpen, clusterConfigOpen, replayOpen, copilotOpen, clearSelection, selectionLocked]);

  React.useEffect(() => {
    if (confirmRequest === null) return;
    for (const node of nodes) if (nodeIdOf(node) === confirmRequest?.nodeId) return;
    setConfirmRequest(null);
  }, [nodes, confirmRequest]);

  React.useEffect(() => {
    if (!successorOpen) return;
    for (const node of nodes) if (nodeIdOf(node) === successorNodeId) return;
    setSuccessorOpen(false);
    setSuccessorNodeId(null);
  }, [nodes, successorOpen, successorNodeId]);

  const selectedNode = React.useMemo(() => {
    if (selectedId === null) return null;
    for (const node of nodes) if (nodeIdOf(node) === selectedId) return node;
    return null;
  }, [nodes, selectedId]);

  const continueNode = React.useMemo(() => {
    if (continueNodeId === null) return null;
    for (const node of nodes) if (nodeIdOf(node) === continueNodeId) return node;
    return null;
  }, [nodes, continueNodeId]);

  const successorParent = React.useMemo(() => {
    if (successorNodeId === null) return null;
    for (const node of nodes) if (nodeIdOf(node) === successorNodeId) return node;
    return null;
  }, [nodes, successorNodeId]);

  const saveNode = React.useCallback(async (targetNodeId, patch) => {
    const resolvedId = typeof targetNodeId === 'string' && targetNodeId !== ''
      ? targetNodeId
      : (selectedNode !== null ? nodeIdOf(selectedNode) : '');
    const resolvedPatch = typeof targetNodeId === 'string' ? patch : targetNodeId;
    if (resolvedId === '') return { ok: false, error: t('ws.inspector.error') };
    try {
      const data = await api.command(
        { type: 'node.edit', projectId, nodeId: resolvedId, ...resolvedPatch },
        undefined,
        t,
      );
      applyCommandResult(data);
      return { ok: true };
    } catch (error) {
      if (isAbortError(error)) return { ok: false, error: t('error.unknown') };
      return { ok: false, error: describeError(error, t) };
    }
  }, [applyCommandResult, projectId, selectedId, selectedNode, t]);

  /** Run one node command once at a time; errors & held/queued outcomes surface clearly. */
  const runNodeCommand = React.useCallback(async (type, nodeId, extra) => {
    if (busyRef.current !== '') return { ok: false, error: t('ws.action.failed') };
    const key = type + ':' + nodeId;
    busyRef.current = key;
    setBusyKey(key);
    setActionError('');
    setActionErrorDiag('');
    setActionNotice('');
    try {
      const data = await api.command(
        { type, projectId, nodeId, ...(extra === undefined ? {} : extra) },
        undefined,
        t,
      );
      const mutatesResources = type === 'node.start' || type === 'node.cancel' || type === 'node.retry';
      applyCommandResult(data, { forceReload: mutatesResources });
      const outcome = formatStartOutcomeNotice(data?.startOutcome, type, t);
      if (outcome.blocked) {
        setActionError(outcome.text);
        setActionErrorDiag(outcome.diagnostic);
        return { ok: false, error: outcome.text, startOutcome: data?.startOutcome };
      }
      if (outcome.severity === 'info' && outcome.text !== '') {
        setActionNotice(outcome.text);
        return { ok: true, queued: true, notice: outcome.text, startOutcome: data?.startOutcome };
      }
      return { ok: true };
    } catch (error) {
      if (isAbortError(error)) return { ok: false, error: t('error.unknown') };
      const parts = formatClientErrorParts(error, t);
      setActionError(parts.headline);
      setActionErrorDiag(parts.diagnostic);
      return { ok: false, error: parts.headline };
    } finally {
      busyRef.current = '';
      setBusyKey('');
    }
  }, [applyCommandResult, projectId, t]);

  const handleNodeAction = React.useCallback((type, nodeId, extra) => {
    // The claims gate requires human confirmation for cancel_running on ANY
    // node status, not only running: a planned/proposed node goes through
    // the same L2 gate, and a ghost run (running but no live attempt) can
    // only be stopped this way. Without the dialog the gate always rejected
    // the request with human_confirmation_required.
    if (type === 'node.cancel' && extra?.humanConfirmed !== true) {
      const target = nodes.find((node) => nodeIdOf(node) === nodeId) ?? null;
      const status = target !== null ? nodeStatusOf(target) : null;
      if (status !== null && status !== 'completed' && status !== 'failed' && status !== 'cancelled') {
        setSelectedId(nodeId);
        setCancelRequest({ nodeId, queued: status === 'planned' && (target?.queued === true || nodeResourceWaitOf(target) !== null) });
        return;
      }
    }
    void runNodeCommand(type, nodeId, extra);
  }, [nodes, runNodeCommand]);
  /** Open a session in DSH's native conversation (trajectory/chat preset). */
  const openSessionNative = React.useCallback((sessionId, view, nodeId) => {
    if (typeof openNativeSession !== 'function') {
      setActionError(t('ws.native.openFailed'));
      return;
    }
    const result = openNativeSession(
      sessionId,
      view === 'chat' ? 'chat' : 'trajectory',
      { projectId, nodeId: typeof nodeId === 'string' ? nodeId : '' },
    );
    if (result === null || result === undefined || result?.ok !== true) {
      setActionError(t('ws.native.openFailed'));
    }
  }, [openNativeSession, projectId, t]);
  const openNodeNative = React.useCallback(async (nodeId, view) => {
    setSelectedId(nodeId);
    let target = null;
    for (const node of nodes) if (nodeIdOf(node) === nodeId) target = node;
    let sessionId = target === null ? '' : nodeSessionIdOf(target);
    if (sessionId === '' && target?.lean === true) {
      try {
        const detail = await api.fetchNode(projectId, nodeId, undefined, t);
        const fullNode = detail?.node ?? detail;
        sessionId = nodeSessionIdOf(fullNode);
      } catch (error) {
        if (!isAbortError(error)) setActionError(describeError(error, t));
        return;
      }
    }
    if (sessionId === '') {
      setActionError(t('ws.native.noSession'));
      return;
    }
    openSessionNative(sessionId, view, nodeId);
  }, [nodes, openSessionNative, projectId, t]);
  const openNodeFiles = React.useCallback(async (nodeId) => {
    if (busyRef.current !== '') return;
    const key = 'node.files:' + nodeId;
    busyRef.current = key;
    setBusyKey(key);
    setActionError('');
    try {
      const data = await api.command(
        { type: 'node.files', projectId, nodeId },
        undefined,
        t,
      );
      const sessionId = firstString(data?.sessionId);
      if (sessionId === '') throw new Error(t('ws.files.failed'));
      if (typeof openNativeFiles !== 'function') throw new Error(t('ws.files.failed'));
      const result = openNativeFiles(sessionId, { projectId, nodeId });
      if (result === null || result === undefined || result?.ok !== true) {
        throw new Error(t('ws.files.failed'));
      }
    } catch (error) {
      if (!isAbortError(error)) setActionError(describeError(error, t));
    } finally {
      busyRef.current = '';
      setBusyKey('');
    }
  }, [openNativeFiles, projectId, t]);
  const requestContinue = React.useCallback((nodeId) => {
    setSelectedId(nodeId);
    setContinueNodeId(nodeId);
  }, []);
  const closeContinue = React.useCallback(() => setContinueNodeId(null), []);
  const toggleCopilot = React.useCallback(() => {
    setCopilotOpen((value) => {
      const next = value !== true;
      try {
        if (typeof localStorage !== 'undefined' && localStorage !== null) {
          localStorage.setItem('dsh.metainfer.copilot.' + projectId, next ? '1' : '0');
        }
      } catch (error) {
        reportClientFault('copilot.preferenceWrite', error);
      }
      return next;
    });
  }, [projectId]);
  const sendContinue = React.useCallback(async (text) => {
    if (continueNodeId === null) return { ok: false, error: t('error.unknown') };
    return runNodeCommand('node.message', continueNodeId, { text });
  }, [continueNodeId, runNodeCommand, t]);

  const openNodeTrace = React.useCallback((nodeId) => {
    setSelectedId(nodeId);
    if (typeof window !== 'undefined' && typeof window.CustomEvent === 'function') {
      window.dispatchEvent(new window.CustomEvent('metainfer:open-node-trace', {
        detail: { projectId, nodeId, at: Date.now() },
      }));
    }
    selectTab('trace');
  }, [projectId, selectTab]);
  const openSuccessor = React.useCallback((nodeId) => {
    setSuccessorNodeId(nodeId);
    setSuccessorOpen(true);
  }, []);
  const closeSuccessor = React.useCallback(() => {
    setSuccessorOpen(false);
    setSuccessorNodeId(null);
  }, []);
  const submitSuccessor = React.useCallback(async (payload) => {
    try {
      const wireNeeds = serializeNeedsForWire(payload?.needs);
      const data = await api.command(
        {
          type: 'node.successor',
          projectId,
          nodeId: payload?.nodeId,
          title: payload?.title,
          prompt: payload?.prompt,
          ...(wireNeeds !== undefined ? { needs: wireNeeds } : {}),
          successCriteria: payload?.successCriteria,
          timeboxMinutes: payload?.timeboxMinutes,
          ...(payload?.model !== undefined ? { model: payload.model } : {}),
        },
        undefined,
        t,
      );
      applyCommandResult(data);
      const createdNode = asObject(asObject(data).node);
      if (nodeIdOf(createdNode)) setSelectedId(nodeIdOf(createdNode));
      reload();
      return { ok: true };
    } catch (error) {
      if (isAbortError(error)) return { ok: false, error: t('error.unknown') };
      return { ok: false, error: describeError(error, t) };
    }
  }, [applyCommandResult, projectId, reload, t]);

  const openRuns = React.useCallback((runId) => {
    setRunsInitialRunId(typeof runId === 'string' && runId.length > 0 ? runId : null);
    setRunsOpen(true);
  }, []);
  const closeRuns = React.useCallback(() => {
    setRunsOpen(false);
    setRunsInitialRunId(null);
  }, []);

  /** One auto-mode command at a time; response carries the new auto status. */
  const runAutoCommand = React.useCallback(async (type, extra = undefined) => {
    if (autoBusyRef.current) return { ok: false, error: t('ws.auto.busy') };
    autoBusyRef.current = true;
    setAutoBusy(true);
    setActionError('');
    setActionErrorDiag('');
    setActionNotice('');
    try {
      const body = extra && typeof extra === 'object' ? { ...extra, type, projectId } : { type, projectId };
      const data = await api.command(body, undefined, t);
      applyAutoResult(data);
      reload();
      if (type === 'auto.stop' && Array.isArray(data?.failed) && data.failed.length > 0) {
        const items = data.failed
          .map((item) => {
            const nid = firstString(item?.nodeId);
            const code = stableCodeTagOf(firstString(item?.code));
            return nid ? (code ? nid + ' [' + code + ']' : nid) : '';
          })
          .filter(Boolean);
        setActionError(t('ws.auto.stopUnconfirmed', {
          count: String(data.failed.length),
          nodes: items.join(', '),
        }) + ' [HOST_STOP_UNCONFIRMED]');
      }
      return { ok: true };
    } catch (error) {
      if (isAbortError(error)) return { ok: false, error: t('error.unknown') };
      const parts = formatClientErrorParts(error, t);
      setActionError(parts.headline);
      setActionErrorDiag(parts.diagnostic);
      return { ok: false, error: parts.headline };
    } finally {
      autoBusyRef.current = false;
      setAutoBusy(false);
    }
  }, [applyAutoResult, projectId, reload, t]);

  const confirmAutoStart = React.useCallback(() => {
    setAutoConfirmOpen(false);
    void runAutoCommand('auto.start');
  }, [runAutoCommand]);
  const cancelAutoStart = React.useCallback(() => setAutoConfirmOpen(false), []);
  const confirmAutonomousStart = React.useCallback((payload) => {
    setAutonomousConfirmOpen(false);
    const extra = payload && typeof payload === 'object'
      ? {
          strategy: payload.strategy ?? 'autonomous',
          ...(payload.autonomy ? { autonomy: payload.autonomy } : {}),
          ...(payload.watchdog !== undefined ? { watchdog: payload.watchdog } : {}),
        }
      : { strategy: 'autonomous' };
    void runAutoCommand('auto.start', extra);
  }, [runAutoCommand]);
  const openWatchdogConversation = React.useCallback((sessionId) => {
    const id = firstString(sessionId);
    if (id === '') return;
    openSessionNative(id, 'chat', '');
  }, [openSessionNative]);
  const changeWatchdogModel = React.useCallback(async (model) => {
    setActionError('');
    setActionErrorDiag('');
    setActionNotice('');
    try {
      const res = await api.command({ type: 'watchdog.update_model', projectId, model }, undefined, t);
      const label = modelLabelOf(res?.watchdog?.resolvedModel) || t('ws.model.inherit');
      setActionNotice(t('ws.auto.autonomous.watchdog.modelUpdated', { model: label }));
      reload();
    } catch (error) {
      if (!isAbortError(error)) {
        const parts = formatClientErrorParts(error, t);
        setActionError(parts.headline);
        setActionErrorDiag(parts.diagnostic);
      }
    }
  }, [projectId, reload, t]);
  const cancelAutonomousStart = React.useCallback(() => setAutonomousConfirmOpen(false), []);
  const switchToManual = React.useCallback(() => {
    if (autoStatusOf(snapshot?.auto) === 'off') return;
    void runAutoCommand('auto.stop');
  }, [runAutoCommand, snapshot?.auto]);
  const stopAuto = React.useCallback(() => {
    void runAutoCommand('auto.stop');
  }, [runAutoCommand]);
  const resumeAuto = React.useCallback(() => {
    void runAutoCommand('auto.resume');
  }, [runAutoCommand]);
  const deliverBestNode = React.useCallback(async (nodeId) => {
    const id = firstString(nodeId);
    if (id === '' || deliverBusy) return;
    setDeliverBusy(true);
    setActionError('');
    setActionErrorDiag('');
    setActionNotice('');
    try {
      const res = await api.command({ type: 'project.deliver', projectId, nodeId: id, applyToWorkdir: true }, undefined, t);
      if (res?.skipped === true || (res?.appliedToMain !== true && res?.branchUpdated === false)) {
        setActionError(res?.warning || t('ws.deliver.failed', { error: t('ws.deliver.skipped') }));
      } else {
        setActionNotice(
          t('ws.deliver.done', {
            node: res?.nodeId || id,
            branch: res?.deliveryBranch || 'metainfer/deliver',
            applied: res?.appliedToMain ? t('common.yes') : t('common.no'),
          }) + (res?.warning ? ' — ' + res.warning : ''),
        );
      }
      reload();
    } catch (error) {
      if (!isAbortError(error)) {
        const parts = formatClientErrorParts(error, t);
        setActionError(parts.headline || describeError(error, t));
        setActionErrorDiag(parts.diagnostic || '');
      }
    } finally {
      setDeliverBusy(false);
    }
  }, [deliverBusy, projectId, reload, t]);
  const viewPendingProposals = React.useCallback(() => {
    for (const node of nodes) {
      if (nodeStatusOf(node) !== 'proposed') continue;
      setSelectedId(nodeIdOf(node));
      return;
    }
  }, [nodes]);

  /** Propose approve/reject behind a confirmation dialog. */
  const requestProposalAction = React.useCallback((kind, nodeId) => {
    setSelectedId(nodeId);
    setConfirmRequest({ kind: kind === 'reject' ? 'reject' : 'approve', nodeId });
  }, []);
  const runProposalAction = React.useCallback(async (type, nodeId) => {
    if (busyRef.current !== '') return { ok: false, error: t('ws.action.failed') };
    const key = type + ':' + nodeId;
    busyRef.current = key;
    setBusyKey(key);
    setActionError('');
    try {
      const data = await api.command({ type, projectId, nodeId }, undefined, t);
      applyCommandResult(data);
      reload();
      return { ok: true };
    } catch (error) {
      if (isAbortError(error)) return { ok: false, error: t('error.unknown') };
      const message = describeError(error, t);
      setActionError(message);
      return { ok: false, error: message };
    } finally {
      busyRef.current = '';
      setBusyKey('');
    }
  }, [applyCommandResult, projectId, reload, t]);
  const confirmProposal = React.useCallback(() => {
    const request = confirmRequest;
    if (request === null) return;
    setConfirmRequest(null);
    if (request?.kind === 'retry') {
      void runNodeCommand('node.retry', request?.nodeId).then((result) => {
        if (result !== null && result !== undefined && result?.ok === true) reload();
      });
      return;
    }
    void runProposalAction(request?.kind === 'reject' ? 'node.reject' : 'node.approve', request?.nodeId);
  }, [confirmRequest, reload, runNodeCommand, runProposalAction]);
  const cancelConfirm = React.useCallback(() => setConfirmRequest(null), []);
  const confirmCancelRunning = React.useCallback(() => {
    const request = cancelRequest;
    setCancelRequest(null);
    if (request === null) return;
    void runNodeCommand('node.cancel', request.nodeId, { humanConfirmed: true });
  }, [cancelRequest, runNodeCommand]);
  const dismissCancelRunning = React.useCallback(() => setCancelRequest(null), []);

  /** Failed-node retry (server decides planned-restart vs follow-up re-run). */
  const requestRetry = React.useCallback((nodeId) => {
    setSelectedId(nodeId);
    setConfirmRequest({ kind: 'retry', nodeId });
  }, []);

  /** Project deletion from the top-bar menu: same dialog, then back to the list. */
  const requestDeleteProject = React.useCallback(() => {
    setProjectMenuOpen(false);
    setDeleteError('');
    setDeleteOpen(true);
  }, []);
  const cancelDeleteProject = React.useCallback(() => {
    if (deleteBusy) return;
    setDeleteOpen(false);
    setDeleteError('');
  }, [deleteBusy]);
  const confirmDeleteProject = React.useCallback(async (removeWorktrees) => {
    if (deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError('');
    try {
      const result = await api.command(
        { type: 'project.delete', projectId, removeWorktrees: removeWorktrees === true, removeGitRefs: removeWorktrees === true, humanConfirmed: true },
        undefined,
        t,
      );
      if (removeWorktrees) onCleanup?.({ name: projectNameOf(project) || projectId, worktreesRemoved: result?.worktreesRemoved, gitRefs: result?.gitRefs });
      setDeleteOpen(false);
      onBack();
    } catch (error) {
      if (isAbortError(error)) return;
      setDeleteError(projectDeleteErrorTextOf(error, t));
    } finally {
      setDeleteBusy(false);
    }
  }, [deleteBusy, onBack, onCleanup, project, projectId, t]);

  /** Save the project settings draft through `project.update {config}`. */
  const saveProjectConfig = React.useCallback(async (config) => {
    try {
      const data = await api.command({ type: 'project.update', projectId, config }, undefined, t);
      applyCommandResult(data);
      reload();
      return { ok: true };
    } catch (error) {
      if (isAbortError(error)) return { ok: false, error: t('error.unknown') };
      return { ok: false, error: describeError(error, t) };
    }
  }, [applyCommandResult, projectId, reload, t]);

  /** Merge creation from the inspector: 2..4 completed parents. */
  const openMergeCreate = React.useCallback((nodeId) => {
    setMergeCreateSeed(typeof nodeId === 'string' && nodeId.length > 0 ? nodeId : null);
    setMergeCreateOpen(true);
  }, []);
  const closeMergeCreate = React.useCallback(() => {
    setMergeCreateOpen(false);
    setMergeCreateSeed(null);
  }, []);
  const submitMerge = React.useCallback(async (payload) => {
    try {
      const wireNeeds = serializeNeedsForWire(payload?.needs);
      const data = await api.command(
        {
          type: 'node.merge',
          projectId,
          parentIds: idListOf(payload?.parentIds),
          title: payload?.title,
          prompt: payload?.prompt,
          ...(payload?.timeboxMinutes !== undefined ? { timeboxMinutes: payload.timeboxMinutes } : {}),
          ...(wireNeeds !== undefined ? { needs: wireNeeds } : {}),
          ...(payload?.model !== undefined ? { model: payload.model } : {}),
        },
        undefined,
        t,
      );
      applyCommandResult(data);
      const createdNode = asObject(asObject(data).node);
      if (nodeIdOf(createdNode)) setSelectedId(nodeIdOf(createdNode));
      reload();
      return { ok: true };
    } catch (error) {
      if (isAbortError(error)) return { ok: false, error: t('error.unknown') };
      return { ok: false, error: describeError(error, t) };
    }
  }, [applyCommandResult, projectId, reload, t]);

  const openFinishMerge = React.useCallback((nodeId) => {
    setSelectedId(nodeId);
    setFinishMergeNodeId(nodeId);
  }, []);
  const closeFinishMerge = React.useCallback(() => setFinishMergeNodeId(null), []);
  const submitFinishMerge = React.useCallback(async (payload) => {
    if (finishMergeNodeId === null) return { ok: false, error: t('ws.merge.finishError') };
    try {
      const data = await api.command(
        { type: 'node.finish_merge', projectId, nodeId: finishMergeNodeId, ...(payload === undefined ? {} : payload) },
        undefined,
        t,
      );
      applyCommandResult(data);
      reload();
      return { ok: true };
    } catch (error) {
      if (isAbortError(error)) return { ok: false, error: t('error.unknown') };
      return { ok: false, error: describeError(error, t) };
    }
  }, [applyCommandResult, finishMergeNodeId, projectId, reload, t]);

  /** Push branches/tags; the dialog keeps pushed refs and git output inline. */
  /** Placement policy save (project.update config.placementPolicy). */
  const savePlacementPolicy = React.useCallback(async (policy) => {
    try {
      const data = await api.command(
        { type: 'project.update', projectId, config: { placementPolicy: policy } },
        undefined,
        t,
      );
      applyCommandResult(data);
      return { ok: true };
    } catch (error) {
      if (isAbortError(error)) return { ok: false, error: t('error.unknown') };
      return { ok: false, error: placementErrorTextOf(error, t) };
    }
  }, [applyCommandResult, projectId, t]);

  /** GUI cluster configuration: one modal shared by every entry point. */
  const openClusterConfig = React.useCallback(() => {
    setClusterOpen(false);
    setClusterConfigOpen(true);
  }, []);

  /** Manual model escalation: new attempt with the next stronger tier. */
  const handleEscalate = React.useCallback(async (nodeId) => {
    const result = await runNodeCommand('node.escalate', nodeId);
    if (result !== null && result !== undefined && result?.ok === true) reload();
  }, [reload, runNodeCommand]);

  const openPush = React.useCallback(() => setPushOpen(true), []);
  const closePush = React.useCallback(() => setPushOpen(false), []);
  const submitPush = React.useCallback(async (remote) => {
    try {
      const data = await api.command(
        { type: 'project.push', projectId, remote: typeof remote === 'string' && remote.length > 0 ? remote : 'origin' },
        undefined,
        t,
      );
      return { ok: true, result: data };
    } catch (error) {
      if (isAbortError(error)) return { ok: false, error: t('error.unknown') };
      return { ok: false, error: projectPushErrorTextOf(error, t) };
    }
  }, [projectId, t]);

  const closeReplay = React.useCallback(() => {
    if (replayAbortRef.current !== null) {
      replayAbortRef.current.abort();
      replayAbortRef.current = null;
    }
    setReplayOpen(false);
    setReplayPlaying(false);
    setReplayLoading(false);
  }, []);
  const openReplay = React.useCallback(async () => {
    if (replayOpen) {
      closeReplay();
      return;
    }
    if (replayAbortRef.current !== null) replayAbortRef.current.abort();
    const controller = new AbortController();
    replayAbortRef.current = controller;
    setReplayOpen(true);
    setReplayLoading(true);
    setReplayError('');
    try {
      const data = await api.fetchReplayAll(projectId, controller.signal, t);
      if (controller.signal.aborted || replayAbortRef.current !== controller) return;
      setReplayData(data);
      setReplayAt(Number(data?.endAt) || Date.now());
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error) || replayAbortRef.current !== controller) return;
      setReplayError(describeError(error, t));
    } finally {
      if (replayAbortRef.current === controller) {
        replayAbortRef.current = null;
        setReplayLoading(false);
      }
    }
  }, [projectId, replayOpen, closeReplay, t]);
  React.useEffect(() => {
    if (!replayPlaying || replayData === null) return undefined;
    const startAt = Number(replayData.startAt) || 0;
    const endAt = Number(replayData.endAt) || startAt;
    const step = Math.max(1000, Math.ceil(Math.max(1, endAt - startAt) / 120));
    const timer = setInterval(() => {
      setReplayAt((value) => Math.min(endAt, value + step));
    }, 200);
    return () => clearInterval(timer);
  }, [replayPlaying, replayData]);
  React.useEffect(() => {
    if (!replayPlaying || replayData === null) return;
    const startAt = Number(replayData.startAt) || 0;
    const endAt = Number(replayData.endAt) || startAt;
    if (replayAt >= endAt) setReplayPlaying(false);
  }, [replayPlaying, replayData, replayAt]);
  const replayView = React.useMemo(
    () => (replayOpen && replayData !== null ? replaySnapshot(replayData, replayAt) : null),
    [replayOpen, replayData, replayAt],
  );
  const replayGraph = React.useMemo(
    () => (replayView !== null ? filterDagCanvasGraph(replayView.nodes, replayView.edges, { showGpuJobs: showGpuJobsOnCanvas, selectedId }) : null),
    [replayView, showGpuJobsOnCanvas, selectedId],
  );
  const displayLayout = React.useMemo(
    () => (replayGraph !== null ? computeLayout(replayGraph.nodes, replayGraph.edges) : layout),
    [replayGraph, layout],
  );
  const displayGpuJobStats = React.useMemo(
    () => (replayView !== null ? summarizeGpuJobsByParent(replayView.nodes) : gpuJobStatsByParent),
    [replayView, gpuJobStatsByParent],
  );

  let body;
  if (snapshot?.phase === 'ready') {
    const displayNodes = replayGraph !== null ? replayGraph.nodes : canvasGraph.nodes;
    const displayEdges = replayGraph !== null ? replayGraph.edges : canvasGraph.edges;
    const displayGpuJobCount = replayGraph !== null ? replayGraph.totalGpuJobs : canvasGraph.totalGpuJobs;
    const displayNow = replayView !== null ? replayAt : now;
    const canvasNode = h(DagCanvas, {
        railOpen,
        onToggleRail: () => {
          setRailOpen((value) => value !== true);
          setRailBox((previous) => ({ ...previous, z: nextFloatZ(), min: false }));
        },
        gpuJobCount: displayGpuJobCount,
        showGpuJobs: showGpuJobsOnCanvas,
        onToggleGpuJobs: () => setShowGpuJobsOnCanvas((value) => value !== true),
        gpuJobStatsByParent: displayGpuJobStats,
        onOpenHistory: () => {
        setHistoryOpen(true);
        setHistoryBox((previous) => ({ ...previous, z: nextFloatZ(), min: false }));
      },
        nodes: displayNodes,
        edges: displayEdges,
        layout: pinnedLayout,
        layoutMode: activeSlice !== null,
        panMode: canvasTool === 'pan',
        canvasTool,
        onCanvasToolChange: changeCanvasTool,
        viewActive: activeSlice !== null,
        activeSliceName: activeSlice?.name ?? '',
        onPinNodes: pinNodes,
        onSelectionAction: handleSelectionAction,
        onOpenQuery: openQuery,
        onOpenSelection: openSelectionWindow,
        selectedId,
        selection: selectedIds,
        selectionLocked,
        focusToken,
        favoriteIds,
        onToggleFavorite: (nodeId) => { void toggleFavorite(nodeId); },
        onOpenFavorites: () => {
          setFavoritesOpen((value) => value !== true);
          setFavoritesBox((previous) => ({ ...previous, z: nextFloatZ(), min: false }));
        },
        onOpenPalette: () => setPaletteOpen(true),
        slicesCount: slices.length,
        onOpenSlices: () => {
          setSlicesOpen((value) => value !== true);
          setSlicesBox((previous) => ({ ...previous, z: nextFloatZ(), min: false }));
        },
        questionsCount: questions.filter((row) => row.status === 'open').length,
        onOpenQuestions: () => {
          setQuestionsOpen((value) => value !== true);
          setQuestionsBox((previous) => ({ ...previous, z: nextFloatZ(), min: false }));
        },
        onAskQuestion: (text) => { void askQuestion(text); },
        collectionsCount: collections.length,
        onOpenCollections: () => {
          setCollectionsOpen((value) => value !== true);
          setCollectionsBox((previous) => ({ ...previous, z: nextFloatZ(), min: false }));
        },
        onCreateCollection: (name) => { void createCollectionFromSelection(name); },
        favoritesOpen,
        onSelectionChange: applySelection,
        onToggleSelectionLock: () => setSelectionLocked((value) => !value),
        onFocusSelection: () => setFocusToken((value) => value + 1),
        selectionBar: selectedIds.size === 0 ? null : h(SelectionPill, {
          ids: selectedIds,
          locked: selectionLocked,
          t,
          onOpen: openSelectionWindow,
          onClear: clearSelection,
        }),
        onSelectionAction: handleSelectionAction,
        now: displayNow,
        busyKey,
        onSelect: (nodeId) => setSelectedIdRaw(nodeId === null || nodeId === undefined || nodeId === '' ? null : String(nodeId)),
        onOpenNative: openNodeNative,
        onContinue: requestContinue,
        onNodeAction: handleNodeAction,
        onProposalAction: requestProposalAction,
        onRetryRequest: requestRetry,
        onEscalate: handleEscalate,
        onOpenTrace: openNodeTrace,
        onOpenFiles: openNodeFiles,
        onSuccessor: openSuccessor,
        onOpenMergeCreate: openMergeCreate,
        onOpenDetail: openNodeWindow,
        onViewChange: (next) => setCanvasView(next),
        t,
    });
    const canvasBody = h('div', { className: 'rl-workspace-grid' }, canvasNode);
    body = h(
      'div',
      { className: 'rl-planes-shell rl-layer-shell' },
      planeView === 'stacked'
        ? h(StackedPlanes, {
            records: canvasNode,
            canvasView,
            layout: pinnedLayout,
            questions, collections, commits: codeCommits, t,
            onOpenThread: (row) => openThread(row),
            onSelectNodes: (ids) => {
              const list = asArray(ids).map((id) => firstString(id)).filter((id) => id !== '');
              if (list.length > 0) applySelection(list, list[0]);
            },
            onSelectMembers: (ids) => {
              const list = asArray(ids).map((id) => firstString(id)).filter((id) => id !== '');
              if (list.length > 0) applySelection(list, list[0]);
            },
          })
        : planeView === 'overlay'
          ? h(OverlayPlanes, {
              records: canvasNode,
              canvasView,
              layout: pinnedLayout,
              questions, collections, commits: codeCommits, t,
              onOpenThread: (row) => openThread(row),
              onSelectNodes: (ids) => {
                const list = asArray(ids).map((id) => firstString(id)).filter((id) => id !== '');
                if (list.length > 0) applySelection(list, list[0]);
              },
              onSelectMembers: (ids) => {
                const list = asArray(ids).map((id) => firstString(id)).filter((id) => id !== '');
                if (list.length > 0) applySelection(list, list[0]);
              },
            })
        : planeView === 'space'
          ? h(Plane3DView, {
              nodes, edges: displayEdges, layout: pinnedLayout, questions, collections, commits: codeCommits,
              selectedIds, t,
              onOpenThread: (row) => openThread(row),
              onSelectNodes: (ids) => {
                const list = asArray(ids).map((id) => firstString(id)).filter((id) => id !== '');
                if (list.length > 0) applySelection(list, list[0]);
              },
              onSelectMembers: (ids) => {
                const list = asArray(ids).map((id) => firstString(id)).filter((id) => id !== '');
                if (list.length > 0) applySelection(list, list[0]);
              },
            })
        : dagPlane === 'records'
        ? canvasBody
        : dagPlane === 'family'
          ? (() => {
              const tree = clusterLevels(collections);
              const path = asArray(familyDrill).map(firstString);
              const view = clusterLevelView(collections, path);
              const itemOf = (id) => ({ id, label: String(tree.byId.get(id)?.name ?? id) });
              const nodeOf = (id) => {
                const node = asArray(nodes).find((candidate) => nodeIdOf(candidate) === id);
                return { id: 'node:' + id, label: nodeTitleOf(node ?? { id }, t), kind: 'node' };
              };
              const focusId = familyFocus;
              const items = [
                ...view.clusters.map(itemOf),
                ...view.members.map(nodeOf),
              ].filter((item) => item.id !== undefined);
              const parentLevelIds = path.length === 0 ? [] : (path.length === 1 ? tree.roots : asArray(tree.childrenOf.get(path[path.length - 2])));
              const parentItems = parentLevelIds.map(itemOf);
              const children = focusId === null ? [] : [
                  ...asArray(tree.childrenOf.get(firstString(focusId))).map(itemOf),
                  ...asArray(tree.byId.get(firstString(focusId))?.members)
                    .filter((member) => firstString(member.type) === 'node')
                    .map((member) => {
                      const nodeId = firstString(member.id);
                      const node = asArray(nodes).find((candidate) => nodeIdOf(candidate) === nodeId);
                      return { id: 'node:' + nodeId, label: nodeTitleOf(node ?? { id: nodeId }, t), kind: 'node' };
                    }),
              ];
              return h(LayerCanvas, {
                kind: 'family',
                items,
                children,
                parentItems,
                focusId,
                highlightIds: new Set([...highlightClusterIds, ...selectedClusterIds]),
                t,
                onFocus: (id) => {
                  if (id === null) { setFamilyFocus(null); setHighlightClusterIds(new Set()); return; }
                  if (String(id).startsWith('node:')) {
                    applySelection([String(id).slice(5)], String(id).slice(5));
                    return;
                  }
                  const clusterId = firstString(id);
                  const target = clusterDrillTarget(collections, clusterId);
                  setFamilyFocus(null);
                  setHighlightClusterIds(new Set());
                  if (target.kind === 'dag') {
                    // Bottom-level cluster: drill out to the DAG and highlight its
                    // nodes there instead of opening a one-cluster plane.
                    if (target.members.length > 0) applySelection(target.members, target.members[0]);
                    pushPlaneEntry({ plane: 'records', family: familyDrill, inquiry: questionDrill });
                  } else {
                    pushPlaneEntry({ plane: 'family', family: target.path, inquiry: questionDrill });
                  }
                },
                onSelect: (ids) => {
                  const list = asArray(ids).map((id) => firstString(id)).filter((id) => id !== '');
                  const nodeIds = list.filter((id) => id.startsWith('node:')).map((id) => id.slice(5));
                  const clusterIds = list.filter((id) => !id.startsWith('node:'));
                  if (nodeIds.length > 0) applySelection(nodeIds, nodeIds[0]);
                  if (clusterIds.length > 0) {
                    setSelectedClusterIds(new Set(clusterIds));
                    // Selecting a cluster must not drill: expansion is explicit and
                    // double-click is the drill gesture.
                    setFamilyFocus(null);
                  } else if (nodeIds.length === 0) {
                    setSelectedClusterIds(new Set());
                  }
                },
                onContext: (id, x, y) => {
                  const clusterId = firstString(id);
                  if (!selectedClusterIds.has(clusterId)) setSelectedClusterIds(new Set([clusterId]));
                  setLayerMenu({ kind: 'family', id: clusterId, x, y });
                },
              });
            })()
          : dagPlane === 'inquiry'
            ? (() => {
                const tree = questionTree(questions);
                const path = asArray(questionDrill).map(firstString);
                const levelIds = path.length === 0 ? tree.roots : asArray(tree.childrenOf.get(path[path.length - 1]));
                const itemOf = (id) => ({ id, label: String(tree.byId.get(id)?.text ?? id).slice(0, 24) });
                const focusId = questionFocus;
                const items = levelIds.map(itemOf).filter((item) => item.id !== undefined);
                const children = [];
                return h(LayerCanvas, {
                  kind: 'inquiry',
                  items,
                  children,
                  parentItems: items,
                  focusId,
                  t,
                  onFocus: (id) => {
                    if (id === null) { setQuestionFocus(null); return; }
                    // Same outward rule as the cluster layer: a conversation node
                    // points at its clusters (highlighted on their level) or at the
                    // DAG nodes it anchors.
                    const row = String(id).startsWith('msg:')
                      ? tree.byId.get(firstString(focusId))
                      : tree.byId.get(firstString(id));
                    const target = terminalJumpTarget(row, collections);
                    if (target.anchors.length > 0) applySelection(target.anchors, target.anchors[0]);
                    if (target.levelOwners.length > 0) {
                      setQuestionFocus(null);
                      setFamilyFocus(null);
                      setHighlightClusterIds(new Set(target.levelOwners));
                      pushPlaneEntry({ plane: 'family', family: target.ancestors, inquiry: questionDrill });
                    } else {
                      setQuestionFocus(null);
                      setHighlightClusterIds(new Set());
                      pushPlaneEntry({ plane: 'records', family: familyDrill, inquiry: questionDrill });
                    }
                  },
                  highlightIds: selectedQuestionIds,
                  onSelect: (ids) => {
                    const list = asArray(ids).map((id) => firstString(id)).filter((id) => id !== '');
                    setSelectedQuestionIds(new Set(list));
                  },
                  onContext: (id, x, y) => {
                  const questionId = firstString(id);
                  if (!(selectedQuestionIds instanceof Set) || !selectedQuestionIds.has(questionId)) {
                    setSelectedQuestionIds(new Set([questionId]));
                  }
                  setLayerMenu({ kind: 'inquiry', id: questionId, x, y });
                },
                });
              })()
            : h(GitGraphLayer, {
                commits: codeCommits, t,
                onSelectNodes: (ids) => {
                  const list = asArray(ids).map((id) => firstString(id)).filter((id) => id !== '');
                  if (list.length > 0) applySelection(list, list[0]);
                },
                onOpenCommit: (entry) => {
                  const list = asArray(entry.nodes).map((id) => firstString(id)).filter((id) => id !== '');
                  if (list.length > 0) applySelection(list, list[0]);
                  pushPlaneEntry({ plane: 'records', family: familyDrill, inquiry: questionDrill });
                },
              }),
      h(LayerRail, {
        layer: dagPlane,
        familyPath: familyDrill,
        questionPath: questionDrill,
        collections,
        questions,
        highlightIds: highlightClusterIds,
        view: planeView,
        t,
        onLayer: (next) => {
          // Clicking a layer header always opens that layer at its root: the drill
          // path of the previous visit must not keep a node highlighted.
          if (next === 'family') {
            setFamilyDrill([]);
            setFamilyFocus(null);
            setHighlightClusterIds(new Set());
          }
          if (next === 'inquiry') {
            setQuestionDrill([]);
            setQuestionFocus(null);
            setSelectedQuestionIds(new Set());
          }
          pushPlaneEntry({
            plane: next,
            family: next === 'family' ? [] : familyDrill,
            inquiry: next === 'inquiry' ? [] : questionDrill,
          });
        },
        onPick: pickRailNode,
        onCopyId: (id) => { void copyTextToClipboard(id); },
        onTreeMenu: (kind, id, x, y) => setLayerMenu({ kind: 'tree-' + kind, id, x, y }),
        onViewChange: changePlaneView,
      }),
      layerMenu === null ? null : h('div', {
        className: 'rl-layer-menu',
        style: { left: String(layerMenu.x) + 'px', top: String(layerMenu.y) + 'px' },
        onMouseLeave: () => setLayerMenu(null),
      },
        h('div', { className: 'rl-layer-menu-title' }, layerMenu.kind === 'family'
          ? t('ws.planes.selectedClusters', { count: selectedClusterIds.size }) + ' · ' + String(layerMenu.id)
          : t('ws.planes.inquiryLayer') + ' · ' + String(layerMenu.id)),
        layerMenu.kind === 'tree-family' || layerMenu.kind === 'tree-inquiry'
          ? [
              h(LabButton, { key: 'tm-dag', label: t('ws.planes.showInDag'), variant: 'primary', testId: 'layer-menu-dag', onClick: () => {
                showTreeInDag(layerMenu.kind === 'tree-family' ? 'family' : 'inquiry', layerMenu.id);
                setLayerMenu(null);
              } }),
              h(LabButton, { key: 'tm-copy', label: t('ws.planes.copyId'), variant: 'ghost', testId: 'layer-menu-copy', onClick: () => {
                void copyTextToClipboard(String(layerMenu.id));
                setLayerMenu(null);
              } }),
              h(LabButton, { key: 'tm-drill', label: t('ws.planes.drillIn'), variant: 'ghost', onClick: () => {
                pickRailNode(layerMenu.kind === 'tree-family' ? 'family' : 'inquiry', layerMenu.id);
                setLayerMenu(null);
              } }),
              h(LabButton, { key: 'tm-close', label: t('ws.planes.close'), variant: 'ghost', onClick: () => setLayerMenu(null) }),
            ]
          : layerMenu.kind === 'family'
          ? [
              h(LabButton, { key: 'lm-drill', label: t('ws.planes.drillIn'), variant: 'ghost', testId: 'layer-menu-drill', onClick: () => {
                const target = clusterDrillTarget(collections, layerMenu.id);
                setLayerMenu(null);
                setFamilyFocus(null);
                setHighlightClusterIds(new Set());
                if (target.kind === 'dag') {
                  if (target.members.length > 0) applySelection(target.members, target.members[0]);
                  pushPlaneEntry({ plane: 'records', family: familyDrill, inquiry: questionDrill });
                } else {
                  pushPlaneEntry({ plane: 'family', family: target.path, inquiry: questionDrill });
                }
              } }),
              h(LabButton, { key: 'lm-copy', label: t('ws.planes.copyId'), variant: 'ghost', testId: 'layer-menu-copy', onClick: () => {
                void copyTextToClipboard([...selectedClusterIds].join('\n'));
                setLayerMenu(null);
              } }),
              h(LabButton, { key: 'lm-expand', label: t('ws.planes.expandMembers'), variant: 'ghost', onClick: () => { setFamilyFocus(layerMenu.id); setLayerMenu(null); } }),
              h(LabButton, { key: 'lm-members', label: t('ws.planes.selectMembers'), variant: 'ghost', onClick: () => {
                const tree = clusterTree(collections);
                const members = [...selectedClusterIds].flatMap((id) => asArray(tree.byId.get(id)?.members)
                  .filter((member) => firstString(member.type) === 'node').map((member) => firstString(member.id)));
                if (members.length > 0) applySelection(members, members[0]);
                setLayerMenu(null);
              } }),
              h(LabButton, { key: 'lm-ask', label: t('ws.planes.askCluster'), variant: 'primary', onClick: () => {
                const tree = clusterTree(collections);
                const members = [...selectedClusterIds].flatMap((id) => asArray(tree.byId.get(id)?.members)
                  .filter((member) => firstString(member.type) === 'node').map((member) => firstString(member.id)));
                const unique = [...new Set(members)];
                openThread(null, unique.length > 0 ? unique : [...selectedIds], [...selectedClusterIds]);
                setLayerMenu(null);
              } }),
              h(LabButton, { key: 'lm-parent', label: t('ws.planes.parentCluster'), variant: 'ghost', onClick: () => { setLayerMenu(null); createParentCluster(); } }),
              h(LabButton, { key: 'lm-clear', label: t('ws.planes.clear'), variant: 'ghost', onClick: () => { setSelectedClusterIds(new Set()); setFamilyFocus(null); setLayerMenu(null); } }),
            ]
          : [
              h(LabButton, { key: 'lm-copy-q', label: t('ws.planes.copyId'), variant: 'ghost', testId: 'layer-menu-copy', onClick: () => {
                void copyTextToClipboard([...selectedQuestionIds].join('\n'));
                setLayerMenu(null);
              } }),
              h(LabButton, { key: 'lm-meta', label: t('ws.planes.askSelectedQuestions', { count: selectedQuestionIds instanceof Set ? selectedQuestionIds.size : 0 }), variant: 'primary', disabled: !(selectedQuestionIds instanceof Set) || selectedQuestionIds.size === 0, testId: 'layer-menu-meta', onClick: () => { setLayerMenu(null); createMetaQuestion(); } }),
              h(LabButton, { key: 'lm-jump', label: t('ws.planes.drillIn'), variant: 'ghost', testId: 'layer-menu-drill', onClick: () => {
                const row = asArray(questions).find((question) => firstString(question.id) === firstString(layerMenu.id));
                const target = terminalJumpTarget(row, collections);
                setLayerMenu(null);
                if (target.anchors.length > 0) applySelection(target.anchors, target.anchors[0]);
                if (target.levelOwners.length > 0) {
                  setHighlightClusterIds(new Set(target.levelOwners));
                  pushPlaneEntry({ plane: 'family', family: target.ancestors, inquiry: questionDrill });
                } else {
                  pushPlaneEntry({ plane: 'records', family: familyDrill, inquiry: questionDrill });
                }
              } }),
              h(LabButton, { key: 'lm-thread', label: t('ws.thread.title'), variant: 'ghost', onClick: () => {
                const row = asArray(questions).find((question) => firstString(question.id) === firstString(layerMenu.id));
                if (row !== undefined) openThread(row);
                setLayerMenu(null);
              } }),
              h(LabButton, { key: 'lm-close', label: t('ws.planes.close'), variant: 'ghost', onClick: () => setLayerMenu(null) }),
            ]),
    );
  } else if (snapshot?.phase === 'error') {
    body = h(
      'div',
      { className: 'rl-workspace-center' },
      h(
        'div',
        { className: 'rl-center-card' },
        h('h2', { className: 'rl-card-title' }, t('ws.loadError')),
        h('p', { className: 'rl-hint' }, snapshot?.error || t('error.unknown')),
        h('p', { className: 'rl-hint' }, t('ws.loadingHint')),
        h(LabButton, { label: t('common.retry'), onClick: retry }),
      ),
    );
  } else {
    body = h('div', { className: 'rl-workspace-center' }, h(LabLoading, { label: t('ws.loading') }));
  }

  const openNode = (nodeId) => {
    setSelectedId(nodeId);
    noteNode(nodeId);
    selectTab('dag');
  };
  const tabPanels = [
    h(ProjectTabPanel, { key: 'dag', tab: 'dag', active: activeTab === 'dag' },
      mountedTabs.has('dag') ? body : null),
    h(ProjectTabPanel, { key: 'observability', tab: 'observability', active: activeTab === 'observability' },
      mountedTabs.has('observability')
        ? h(ObservabilityDrawer, { projectId, embedded: true, active: activeTab === 'observability' && !copilotOpen, t })
        : null),
    h(ProjectTabPanel, { key: 'experts', tab: 'experts', active: activeTab === 'experts' },
      mountedTabs.has('experts')
        ? h(ExpertsTab, { projectId, t })
        : null),
    h(ProjectTabPanel, { key: 'dashboard', tab: 'dashboard', active: activeTab === 'dashboard' },
      mountedTabs.has('dashboard')
        ? h(DashboardPanel, {
            projectId,
            events,
            onSelectNode: openNode,
            onOpenRun: openRuns,
            open: activeTab === 'dashboard',
            t,
          })
        : null),
    h(ProjectTabPanel, { key: 'settings', tab: 'settings', active: activeTab === 'settings' },
      mountedTabs.has('settings')
        ? h(SettingsTab, {
            project: editorProject,
            projectId,
            cluster: snapshot?.cluster,
            catalogProviders: modelProviders,
            catalogOptions: modelOptions,
            promptDefaults,
            promptPlaceholders,
            onSave: saveProjectConfig,
            onSavePlacementPolicy: savePlacementPolicy,
            reload,
            t,
          })
        : null),
    h(ProjectTabPanel, { key: 'sessions', tab: 'sessions', active: activeTab === 'sessions' },
      mountedTabs.has('sessions') ? h(SessionsTab, { projectId, nodes, onOpenSession: openSessionNative, t }) : null),
    h(ProjectTabPanel, { key: 'audit', tab: 'audit', active: activeTab === 'audit' },
      mountedTabs.has('audit') ? h(AuditTab, { projectId, nodes, onOpenNode: (nodeId) => { jumpToNode(nodeId); noteNode(nodeId); selectTab('dag'); }, t }) : null),
    h(ProjectTabPanel, { key: 'trace', tab: 'trace', active: activeTab === 'trace' },
      mountedTabs.has('trace') ? h(ProfilerTab, { projectId, nodes, request: traceRequest, t, active: activeTab === 'trace' }) : null),
  ];

  const floatLayer = h(
    'div',
    { className: 'rl-node-windows', 'aria-live': 'polite' },
    h(NodeRail, {
      project,
      nodes,
      selectedId,
      onSelect: (nodeId) => jumpToNode(nodeId),
      open: railOpen,
      geometry: railBox,
      onGeometry: (patch) => setRailBox((previous) => ({ ...previous, ...patch, z: patch?.z ?? nextFloatZ() })),
      onClose: () => setRailOpen(false),
      t,
    }),
    nodeWindows.map((entry) => {
      const detailNode = nodes.find((row) => nodeIdOf(row) === entry.nodeId) ?? null;
      if (detailNode === null) return null;
      return h(NodeDetailWindow, {
        key: 'window-' + entry.nodeId,
        geometry: {
          nodeId: entry.nodeId,
          title: nodeTitleOf(detailNode, t),
          x: entry.x,
          y: entry.y,
          w: entry.w,
          h: entry.h,
          min: entry.min === true,
        },
        zIndex: entry.z,
        t,
        onGeometry: (patch) => updateNodeWindow(entry.nodeId, patch),
        onClose: () => closeNodeWindow(entry.nodeId),
        onFocus: () => raiseNodeWindow(entry.nodeId),
        inspector: (tab) => h(NodeInspector, {
          project: editorProject,
          nodes,
          edges: Array.isArray(edges) ? edges : [],
          node: detailNode,
          now,
          busyKey,
          onSave: (patch) => saveNode(entry.nodeId, patch),
          onAction: handleNodeAction,
          onSelectNode: (targetId) => {
            if (!targetId) return;
            setSelectedId(targetId);
            openNodeWindow(targetId);
          },
          onOpenSession: openSessionNative,
          onOpenFiles: openNodeFiles,
          onContinue: requestContinue,
          onSuccessor: openSuccessor,
          onProposalAction: requestProposalAction,
          onOpenRun: openRuns,
          onRetryRequest: requestRetry,
          onOpenMergeCreate: openMergeCreate,
          onFinishMerge: openFinishMerge,
          onEscalate: handleEscalate,
          modelOptions,
          modelProviders,
          clusterEnabled: clusterEnabledOf(snapshot?.cluster),
          section: tab,
          t,
        }),
      });
    }),
    h(HistoryModal, {
      onRaise: () => setHistoryBox((previous) => ({ ...previous, z: nextFloatZ(), min: false })),
      open: historyOpen,
      tab: historyTab,
      geometry: historyBox,
      onGeometry: (patch) => setHistoryBox((previous) => ({ ...previous, ...patch, z: patch?.z ?? nextFloatZ() })),
      onTab: setHistoryTab,
      onClose: () => {
        setHistoryOpen(false);
        setWalDetail(null);
        if (replayOpen) closeReplay();
      },
      t,
      walPanel: h(WalLogPanel, {
        projectId,
        onSelect: (nodeId) => { jumpToNode(nodeId); },
        onDetail: (entry) => { setWalDetail(entry); setWalDetailBox((previous) => ({ ...previous, z: nextFloatZ(), min: false })); },
        t,
      }),
      processPanel: h(ProcessTimeline, { projectId, t }),
      replayPanel: h(
        'div',
        { className: 'rl-history-replay' },
        h('p', { className: 'rl-hint' }, t('ws.history.replayHint')),
        replayOpen && replayData !== null
          ? h(ReplayBar, {
              data: replayData,
              at: replayAt,
              playing: replayPlaying,
              loading: replayLoading,
              error: replayError,
              onChange: (value) => { setReplayAt(value); setReplayPlaying(false); },
              onTogglePlay: () => { setReplayPlaying((value) => !value); },
              onClose: closeReplay,
              t,
            })
          : h(LabButton, {
              label: replayLoading ? t('ws.replay.loading') : t('ws.replay.open'),
              variant: 'primary',
              onClick: () => { void openReplay(); },
            }),
      ),
    }),
    h(FavoritesWindow, {
      onRaise: () => setFavoritesBox((previous) => ({ ...previous, z: nextFloatZ(), min: false })),
      open: favoritesOpen,
      geometry: favoritesBox,
      zIndex: favoritesBox.z,
      nodes,
      favoriteIds,
      t,
      onJump: (nodeId) => { jumpToNode(nodeId); },
      onRemove: (nodeId) => { void toggleFavorite(nodeId); },
      onGeometry: (patch) => setFavoritesBox((previous) => ({ ...previous, ...patch })),
      onClose: () => setFavoritesOpen(false),
    }),
    h(SelectionWindow, {
      onRaise: () => setSelectionBox((previous) => ({ ...previous, z: nextFloatZ(), min: false })),
      open: selectionOpen,
      geometry: selectionBox,
      zIndex: selectionBox.z,
      ids: selectedIds,
      nodes: nodes ?? [],
      locked: selectionLocked,
      t,
      onFocusNode: (id) => { applySelection([...selectedIds], firstString(id)); },
      onRemove: (id) => {
        const next = new Set(selectedIds);
        next.delete(firstString(id));
        applySelection([...next], next.size > 0 ? [...next][0] : null);
      },
      onAddMatch: (id) => {
        const key = firstString(id);
        if (key === '' || selectedIds.has(key)) return;
        applySelection([...selectedIds, key], key);
      },
      onClear: clearSelection,
      onBatchTag: () => batchTagSelection(),
      onAsk: (ids) => openThread(null, ids),
      onSaveView: () => askPrompt({
        title: t('ws.views.title'),
        placeholder: t('ws.slices.namePlaceholder'),
        confirmLabel: t('ws.select.slice'),
        onConfirm: (name) => { void saveSliceFromSelection(name); closePrompt(); },
      }),
      onFavorite: () => toggleFavoritesOfSelection(),
      onCopy: () => { void copyTextToClipboard([...selectedIds].join('\n')); },
      onRunQuery: runNodeQuery,
      onApplyQuery: applyQuerySelection,
      onToggleLock: () => setSelectionLocked((value) => !value),
      onGeometry: (patch) => setSelectionBox((previous) => ({ ...previous, ...patch })),
      onClose: () => setSelectionOpen(false),
    }),
    h(NodeQueryWindow, {
      onRaise: () => setQueryBox((previous) => ({ ...previous, z: nextFloatZ(), min: false })),
      open: queryOpen,
      geometry: queryBox,
      zIndex: queryBox.z,
      t,
      onRun: runNodeQuery,
      onApply: applyQuerySelection,
      onGeometry: (patch) => setQueryBox((previous) => ({ ...previous, ...patch })),
      onClose: () => setQueryOpen(false),
    }),
    h(PromptWindow, {
      onRaise: () => setPromptBox((previous) => ({ ...previous, z: nextFloatZ(), min: false })),
      open: promptState !== null,
      geometry: promptBox,
      zIndex: promptBox.z,
      title: promptState?.title ?? '',
      placeholder: promptState?.placeholder ?? '',
      confirmLabel: promptState?.confirmLabel ?? '',
      t,
      onConfirm: (value) => promptState?.onConfirm?.(value),
      onClose: closePrompt,
      onGeometry: (patch) => setPromptBox((previous) => ({ ...previous, ...patch })),
    }),
    h(FormalWorkbenchWindow, {
      open: formalOpen,
      geometry: formalBox,
      zIndex: formalBox.z,
      projectId,
      nodes: nodes ?? [],
      t,
      onRaise: () => setFormalBox((previous) => ({ ...previous, z: nextFloatZ(), min: false })),
      onGeometry: (patch) => setFormalBox((previous) => ({ ...previous, ...patch })),
      onClose: () => setFormalOpen(false),
      onOpenLibrary: () => { setMiningOpen(true); setMiningBox((previous) => ({ ...previous, z: nextFloatZ(), min: false })); },
    }),
    h(LibraryWorkbenchWindow, {
      open: miningOpen,
      geometry: miningBox,
      zIndex: miningBox.z,
      projectId,
      t,
      onRaise: () => setMiningBox((previous) => ({ ...previous, z: nextFloatZ(), min: false })),
      onGeometry: (patch) => setMiningBox((previous) => ({ ...previous, ...patch })),
      onClose: () => setMiningOpen(false),
    }),
    h(QuestionThreadWindow, {
      onRaise: () => setThreadBox((previous) => ({ ...previous, z: nextFloatZ(), min: false })),
      open: threadOpen,
      geometry: threadBox,
      zIndex: threadBox.z,
      question: threadQuestion,
      targets: threadTargets,
      nodes: nodes ?? [],
      favoriteIds,
      selectionCount: selectedIds.size,
      menuActions: {
        successor: openSuccessor,
        files: openNodeFiles,
        detail: openNodeWindow,
        trace: openNodeTrace,
        native: openNodeNative,
        nodeAction: handleNodeAction,
        continue: requestContinue,
        merge: openMergeCreate,
        proposalAction: requestProposalAction,
        retry: requestRetry,
        escalate: handleEscalate,
        favorite: (nodeId) => { void toggleFavorite(nodeId); },
        askSelection: () => handleSelectionAction('ask'),
        askNode: (nodeId) => openThread(null, [firstString(nodeId)]),
        only: (nodeId) => handleSelectionAction('only', nodeId),
        add: (nodeId) => handleSelectionAction('add', nodeId),
        remove: (nodeId) => handleSelectionAction('remove', nodeId),
        cluster: () => handleSelectionAction('cluster'),
        saveView: () => handleSelectionAction('slice'),
        batchTag: () => handleSelectionAction('tag'),
        idea: () => handleSelectionAction('idea'),
        copySelection: () => handleSelectionAction('copy'),
        clearSelection: () => handleSelectionAction('clear'),
      },
      busy: threadBusy,
      t,
      onFocusNode: (nodeId) => jumpToNode(nodeId),
      onOpenNodeDetail: (nodeId) => openNodeWindow(nodeId),
      onSelectAnchors: (ids) => { const list = asArray(ids).map((value) => firstString(value)).filter(Boolean); if (list.length > 0) applySelection(list, list[0]); },
      onCreate: sendNewQuestion,
      onMessage: sendThreadMessage,
      onPreview: previewThreadPrompt,
      onGeometry: (patch) => setThreadBox((previous) => ({ ...previous, ...patch })),
      onClose: () => { setThreadOpen(false); setThreadQuestion(null); },
    }),
    h(SlicesWindow, {
      onRaise: () => setSlicesBox((previous) => ({ ...previous, z: nextFloatZ(), min: false })),
      open: slicesOpen,
      geometry: slicesBox,
      zIndex: slicesBox.z,
      slices,
      t,
      onApply: (row) => {
        setActiveSliceId(firstString(row.id));
        const ids = asArray(asObject(row.query).nodeIds).map((value) => firstString(value)).filter((value) => value !== '');
        if (ids.length > 0) applySelection(ids, ids[0]);
      },
      onDelete: (row) => {
        const id = firstString(row.id);
        if (id === '') return;
        void (async () => {
          await api.command({ type: 'slice.delete', projectId, sliceId: id }, undefined, t)
          .then(() => {
            setSlices((previous) => previous.filter((entry) => entry.id !== id));
            setActiveSliceId((current) => (current === id ? null : current));
          })
            .catch((error) => setActionError(describeError(error, t)));
        })();
      },
      onGeometry: (patch) => setSlicesBox((previous) => ({ ...previous, ...patch })),
      onClose: () => setSlicesOpen(false),
    }),
    h(QuestionsWindow, {
      onRaise: () => setQuestionsBox((previous) => ({ ...previous, z: nextFloatZ(), min: false })),
      open: questionsOpen,
      geometry: questionsBox,
      zIndex: questionsBox.z,
      questions,
      t,
      onPick: (nodeIds) => { if (nodeIds.length > 0) applySelection(nodeIds, nodeIds[0]); },
      onOpen: (row) => openThread(row),
      onResolve: (row) => {
        const id = firstString(row.id);
        if (id === '') return;
        void (async () => {
          await api.command({ type: 'question.resolve', projectId, questionId: id }, undefined, t)
          .then(() => setQuestions((previous) => previous.map((entry) => (entry.id === id ? { ...entry, status: 'resolved' } : entry))))
            .catch((error) => setActionError(describeError(error, t)));
        })();
      },
      onGeometry: (patch) => setQuestionsBox((previous) => ({ ...previous, ...patch })),
      onClose: () => setQuestionsOpen(false),
    }),
    h(CollectionsWindow, {
      onRaise: () => setCollectionsBox((previous) => ({ ...previous, z: nextFloatZ(), min: false })),
      open: collectionsOpen,
      geometry: collectionsBox,
      zIndex: collectionsBox.z,
      collections,
      t,
      onPick: (row) => {
        const members = asArray(asObject(row).members).filter((member) => firstString(member.type) === 'node').map((member) => firstString(member.id));
        if (members.length > 0) applySelection(members, members[0]);
      },
      onDelete: (row) => {
        const id = firstString(row.id);
        if (id === '') return;
        void (async () => {
          await api.command({ type: 'collection.delete', projectId, collectionId: id }, undefined, t)
          .then(() => setCollections((previous) => previous.filter((entry) => entry.id !== id)))
            .catch((error) => setActionError(describeError(error, t)));
        })();
      },
      onGeometry: (patch) => setCollectionsBox((previous) => ({ ...previous, ...patch })),
      onClose: () => setCollectionsOpen(false),
    }),
    h(WalDetailDialog, {
      onRaise: () => setWalDetailBox((previous) => ({ ...previous, z: nextFloatZ(), min: false })),
      entry: walDetail,
      geometry: walDetailBox,
      onGeometry: (patch) => setWalDetailBox((previous) => ({ ...previous, ...patch, z: patch?.z ?? nextFloatZ() })),
      t,
      onClose: () => setWalDetail(null),
      onSelectNode: (nodeId) => { jumpToNode(nodeId); setWalDetail(null); },
    }),
  );

  return h(
    ConfirmContext.Provider,
    { value: askConfirm },
    h(
    'section',
    { className: 'rl-workspace', 'data-testid': 'metainfer-research-lab-workspace' },
    h(LabStyle),
    h(WorkspaceTopBar, {
      project,
      resources: snapshot?.resources,
      revision: snapshot?.revision,
      nodeCount: experimentNodes.length,
      runningCount,
      runningNodes,
      onLocateNode: (nodeId) => { if (nodeId) { jumpToNode(nodeId); noteNode(nodeId); selectTab('dag'); } },
      auto: autoState,
      pendingProposals: Math.max(pendingProposalsCount, Math.round(numberOr(snapshot?.pendingProposals, 0))),
      autoBusy,
      onOpenExperts: () => selectTab('experts'),
      onOpenStatus: () => selectTab('settings'),
      activeTab,
      onSelectTab: selectTab,
      replayOpen,
      onOpenHistory: () => setHistoryOpen(true),
      historyOpen,
      onAutoStart: () => setAutoConfirmOpen(true),
      onAutonomousStart: () => setAutonomousConfirmOpen(true),
      onAutoStop: stopAuto,
      onAutoResume: resumeAuto,
      onManualMode: switchToManual,
      onViewPending: viewPendingProposals,
      projectMenuOpen,
      onToggleProjectMenu: () => setProjectMenuOpen((value) => !value),
      onDeleteProject: requestDeleteProject,
      onPush: openPush,
      onOpenClusterConfig: openClusterConfig,
      onCloseProjectMenu: () => setProjectMenuOpen(false),
      onOpenCluster: () => setClusterOpen(true),
      onOpenFormal: () => setFormalOpen(true),
      onOpenMining: () => setMiningOpen(true),
      runs: runsFeed.state.runs,
      copilotOpen,
      onToggleCopilot: toggleCopilot,
      onBack,
      t,
    }),
    h(AutonomousStatusBar, {
      auto: autoState,
      project,
      pendingProposals: Math.max(pendingProposalsCount, Math.round(numberOr(snapshot?.pendingProposals, 0))),
      busy: autoBusy,
      deliverBusy,
      modelOptions,
      modelProviders,
      onResume: resumeAuto,
      onStop: stopAuto,
      onViewPending: viewPendingProposals,
      onLocateNode: (nodeId) => { if (nodeId) { setSelectedId(nodeId); noteNode(nodeId); selectTab('dag'); } },
      onDeliverBest: deliverBestNode,
      onOpenWatchdog: openWatchdogConversation,
      onChangeWatchdogModel: changeWatchdogModel,
      t,
    }),
    offline !== null ? h(PollBanner, { offline, onRetry: retry, t }) : null,
    isDeviceWait(project?.deviceWait)
      ? h(WorkspaceDeviceWait, { wait: project.deviceWait, paused: copilotOpen, stale: offline?.stateFailed === true, t })
      : null,
    h(AttentionBanner, {
      counts: attention,
      t,
      onOpen: () => setHistoryOpen(true),
      onDismiss: () => { writeCursor(attentionLatest); setAttention(null); },
    }),
    snapshot?.nextCursor
      ? h(
          'div',
          { className: 'rl-banner', role: 'status' },
          h('span', { className: 'rl-banner-dot', 'aria-hidden': true }),
          h('span', { className: 'rl-banner-text' }, t('ws.state.partial', {
            shown: nodes.length,
            total: Number(snapshot.truncated?.nodes?.total) || nodes.length,
          })),
          h(LabButton, {
            label: snapshot.loadingMore ? t('ws.loading') : t('ws.state.more'),
            variant: 'ghost',
            onClick: () => { void loadMore(); },
          }),
        )
      : null,
    actionNotice !== ''
      ? h(
          'div',
          { className: 'rl-banner', role: 'status', 'data-testid': 'action-notice' },
          h('span', { className: 'rl-banner-dot', 'aria-hidden': true }),
          h('span', { className: 'rl-banner-text' }, actionNotice),
          h(LabButton, { label: t('ws.action.dismiss'), variant: 'ghost', onClick: () => setActionNotice('') }),
        )
      : null,
    actionError !== ''
      ? h(
          'div',
          { className: 'rl-action-error', role: 'alert' },
          h(LabErrorAlert, {
            headline: actionError,
            diagnostic: actionErrorDiag,
            className: 'rl-action-error-text',
            t,
          }),
          h(LabButton, { label: t('ws.action.dismiss'), variant: 'ghost', onClick: () => { setActionError(''); setActionErrorDiag(''); } }),
        )
      : null,
    h('div', { className: 'rl-workspace-shell' },
      h('div', { className: 'rl-workspace-main' }, tabPanels),
    ),
    copilotOpen
      ? h(CopilotDrawer, {
          modelCatalogProviders: modelProviders,
          projectId,
          onClose: closeCopilot,
          openNativeSession,
          retainCopilotSession,
          SessionProvider,
          renderFactorySlot,
          t,
        })
      : null,
    confirmState !== null
      ? h(ConfirmDialog, {
          title: confirmState.title,
          body: confirmState.body,
          confirmLabel: confirmState.confirmLabel,
          cancelLabel: confirmState.cancelLabel,
          danger: confirmState.danger,
          onConfirm: () => settleConfirm(true),
          onCancel: () => settleConfirm(false),
          t,
        })
      : null,
    continueNode !== null
      ? h(ContinueDialog, {
          node: continueNode,
          nodes,
          resources: snapshot?.resources,
          onClose: closeContinue,
          onSend: sendContinue,
          t,
        })
      : null,
    runsOpen
      ? h(RunsPanel, {
          projectId,
          initialRunId: runsInitialRunId,
          onClose: closeRuns,
          runsState: runsFeed.state,
          onRetryRuns: runsFeed.retry,
          onOpenSession: (sessionId, view) => openSessionNative(sessionId, view, ''),
          t,
        })
      : null,
    successorOpen && successorParent !== null
      ? h(SuccessorModal, {
          project: editorProject,
          parent: successorParent,
          onClose: closeSuccessor,
          onSubmit: submitSuccessor,
          modelOptions,
          modelProviders,
          t,
        })
      : null,
    autoConfirmOpen
      ? h(AutoConfirmModal, {
          project,
          onConfirm: confirmAutoStart,
          onClose: cancelAutoStart,
          t,
        })
      : null,
    autonomousConfirmOpen
      ? h(AutonomousConfirmModal, {
          project,
          auto: autoState,
          modelOptions,
          modelProviders,
          busy: autoBusy,
          onConfirm: confirmAutonomousStart,
          onClose: cancelAutonomousStart,
          t,
        })
      : null,
    mergeCreateOpen
      ? h(MergeCreateModal, {
          project: editorProject,
          nodes,
          initialNodeId: mergeCreateSeed,
          onClose: closeMergeCreate,
          onSubmit: submitMerge,
          modelOptions,
          modelProviders,
          t,
        })
      : null,
    finishMergeNodeId !== null
      ? h(FinishMergeDialog, {
          onSubmit: submitFinishMerge,
          onClose: closeFinishMerge,
          t,
        })
      : null,
    pushOpen ? h(PushDialog, { onClose: closePush, onPush: submitPush, t }) : null,
    clusterOpen
      ? h(ClusterModal, {
          projectId,
          onClose: () => setClusterOpen(false),
          onOpenConfig: openClusterConfig,
          t,
        })
      : null,
    clusterConfigOpen
      ? h(ClusterConfigModal, {
          onClose: () => setClusterConfigOpen(false),
          onApplied: () => reload(),
          t,
        })
      : null,
    deleteOpen
      ? h(DeleteProjectDialog, {
          canClean: supportsExecutionModes(executionModes), checkingHost: executionModes === undefined,
          projectName: projectNameOf(project) || t('ws.project.unknown'),
          busy: deleteBusy,
          error: deleteError,
          onConfirm: confirmDeleteProject,
          onCancel: cancelDeleteProject,
          t,
        })
      : null,
    confirmRequest !== null
      ? h(ConfirmDialog, {
          title: confirmRequest?.kind === 'approve'
            ? t('ws.confirm.approveTitle')
            : confirmRequest?.kind === 'reject'
              ? t('ws.confirm.rejectTitle')
              : (confirmRequest?.kind === 'retry' && nodes.some((node) => nodeIdOf(node) === confirmRequest?.nodeId && nodeStatusOf(node) === 'cancelled'))
                ? t('ws.retry.cancelledConfirmTitle')
                : t('ws.retry.confirmTitle'),
          body: confirmRequest?.kind === 'approve'
            ? t('ws.confirm.approveBody')
            : confirmRequest?.kind === 'reject'
              ? t('ws.confirm.rejectBody')
              : (confirmRequest?.kind === 'retry' && nodes.some((node) => nodeIdOf(node) === confirmRequest?.nodeId && nodeStatusOf(node) === 'cancelled'))
                ? t('ws.retry.cancelledConfirmBody')
                : t('ws.retry.confirmBody'),
          confirmLabel: confirmRequest?.kind === 'approve'
            ? t('ws.confirm.approve')
            : confirmRequest?.kind === 'reject'
              ? t('ws.confirm.reject')
              : t('ws.retry.confirm'),
          danger: confirmRequest?.kind === 'reject',
          onConfirm: confirmProposal,
          onCancel: cancelConfirm,
          t,
        })
      : null,
    cancelRequest !== null
      ? h(ConfirmDialog, {
          title: t(cancelRequest.queued ? 'ws.cancel.queue' : 'ws.cancel.confirmTitle'),
          body: t(cancelRequest.queued ? 'ws.cancel.queueBody' : 'ws.cancel.confirmBody'),
          confirmLabel: t(cancelRequest.queued ? 'ws.cancel.queue' : 'ws.cancel.confirmLabel'),
          danger: true,
          onConfirm: confirmCancelRunning,
          onCancel: dismissCancelRunning,
          t,
        })
      : null,
    floatLayer,
    // The palette is a command surface: it must sit above every floating window,
    // so it lives outside the window layer and owns the highest z-index.
    h(CommandPalette, {
      open: paletteOpen,
      projectId,
      t,
      onClose: () => setPaletteOpen(false),
      onPick: (row) => {
        if (row?.kind === 'node' && firstString(row.id) !== '') jumpToNode(firstString(row.id));
      },
    }),
    ),
  );
}

/**
 * Selection tray: what is selected, how much of it, and the few actions that
 * make sense for a set. It never clears on its own — the operator decides.
 */
function SelectionBar({ ids, nodes, locked, t, onFocus, onToggleLock, onTag, onFocusNode, onRemoveNode }) {
  // Compact and interactive: the tray is the selection's home, so it lists the
  // nodes (click to focus, ✕ to drop one) instead of only counting them.
  const list = Array.from(ids ?? []);
  if (list.length === 0) return null;
  const byId = new Map(asArray(nodes).map((node) => [nodeIdOf(node), node]));
  const rows = list.slice(0, 6).map((id) => byId.get(id) ?? { id, title: id, status: 'planned' });
  const byStatus = new Map();
  for (const node of asArray(nodes)) {
    if (!ids.has(nodeIdOf(node))) continue;
    const status = nodeStatusOf(node);
    byStatus.set(status, (byStatus.get(status) ?? 0) + 1);
  }
  const chips = [...byStatus.entries()].map(([status, count]) => t('status.' + status) + ' ' + count);
  return h(
    'div',
    { className: 'rl-selection-bar', 'data-testid': 'selection-bar' },
    h('div', { className: 'rl-selection-head' },
      h('span', { className: 'rl-selection-count' }, t('ws.select.count', { count: list.length })),
      chips.length === 0 ? null : h('span', { className: 'rl-selection-chips' }, chips.join(' · ')),
      h('span', { className: 'rl-selection-actions' },
        h(LabButton, { label: t('ws.select.focus'), variant: 'ghost', onClick: onFocus }),
        h(LabButton, {
          label: locked ? t('ws.select.unlock') : t('ws.select.lock'),
          variant: locked ? 'primary' : 'ghost',
          onClick: onToggleLock,
        }),
        typeof onTag === 'function' ? h(LabButton, { label: t('ws.select.tag'), variant: 'ghost', onClick: onTag }) : null,
        )),
    h('div', { className: 'rl-selection-list' },
      rows.map((node) => h('div', { key: 'sel-' + nodeIdOf(node), className: 'rl-selection-row' },
        h(StatusDot, { status: nodeStatusOf(node) }),
        h('button', {
          type: 'button',
          className: 'rl-selection-title',
          title: nodeTitleOf(node, t),
          onClick: () => onFocusNode(nodeIdOf(node)),
        }, nodeTitleOf(node, t)),
        h('button', {
          type: 'button',
          className: 'rl-selection-remove',
          title: t('ws.select.removeOne'),
          onClick: () => onRemoveNode(nodeIdOf(node)),
        }, '×'))),
      list.length > rows.length ? h('span', { className: 'rl-selection-more' }, '…') : null),
  );
}

/**
 * Favorites: the operator's short list. A large DAG makes some records hard to
 * find again; favorites are the deliberate counterweight to search.
 */
function FavoritesWindow({ geometry, zIndex, open, nodes, favoriteIds, t, onJump, onRemove, onGeometry, onRaise, onClose }) {
  // The shell is mounted by the workspace unconditionally; without this the ✕
  // would clear the state but leave an empty title bar on screen.
  if (open !== true) return null;
  const [pendingDelete, setPendingDelete] = React.useState(null);
  const ids = favoriteIds instanceof Set ? favoriteIds : new Set();
  const rows = asArray(nodes ?? []).filter((node) => ids.has(nodeIdOf(node)));
  return h(FloatWindow, {
    geometry: geometry ?? { x: 240, y: 120, w: 360, h: 420 },
    zIndex,
    title: t('ws.fav.title'),
    meta: String(rows.length),
    t,
    testId: 'favorites-window',
    onGeometry,
    onClose,
    onFocus: () => { if (typeof onRaise === "function") onRaise(); },
  }, h(
    'div',
    { className: 'rl-favorites-body' },
    rows.length === 0
      ? h('p', { className: 'rl-hint' }, t('ws.fav.empty'))
      : rows.map((node) => {
        const id = nodeIdOf(node);
        return h('div', { key: 'fav-' + id, className: 'rl-favorite-row' },
          h(StatusDot, { status: nodeStatusOf(node) }),
          h('button', {
            type: 'button',
            className: 'rl-favorite-title',
            title: nodeTitleOf(node, t),
            onClick: () => onJump(id),
          }, nodeTitleOf(node, t)),
          h('span', { className: 'rl-favorite-id' }, id),
          pendingDelete === id
            ? h('span', { className: 'rl-row-confirm' },
                h('span', { className: 'rl-row-confirm-text' }, t('ws.confirm.removeInline')),
                h('button', { type: 'button', className: 'rl-row-confirm-danger', onClick: () => { setPendingDelete(null); onRemove(id); } }, t('ws.confirm.remove')),
                h('button', { type: 'button', className: 'rl-row-confirm-cancel', onClick: () => setPendingDelete(null) }, t('ws.confirm.cancel')))
            : h('button', {
                type: 'button',
                className: 'rl-node-window-btn',
                title: t('ws.menu.unfavorite'),
                onClick: () => setPendingDelete(id),
              }, '✕'));
      })),
  );
}

/**
 * Slices window: named views. A slice's query is opaque to the Host; the client
 * applies it (today: the node ids captured when the slice was saved).
 */
function SlicesWindow({ geometry, zIndex, open, slices, t, onApply, onDelete, onGeometry, onRaise, onClose }) {
  if (open !== true) return null;
  const [pendingDelete, setPendingDelete] = React.useState(null);
  const rows = asArray(slices ?? []);
  return h(FloatWindow, {
    geometry: geometry ?? { x: 400, y: 150, w: 340, h: 380 },
    zIndex,
    title: t('ws.slices.title'),
    meta: String(rows.length),
    t,
    testId: 'slices-window',
    onGeometry,
    onClose,
    onFocus: () => { if (typeof onRaise === "function") onRaise(); },
  }, h(
    'div',
    { className: 'rl-slices-body' },
    rows.length === 0 ? h('p', { className: 'rl-hint' }, t('ws.slices.empty')) : null,
    rows.map((row) => (pendingDelete === row.id
      ? h('div', { key: 'slice-' + row.id, className: 'rl-slice-row rl-row-confirm' },
          h('span', { className: 'rl-row-confirm-text' }, t('ws.confirm.deleteSliceInline', { name: row.name })),
          h('button', {
            type: 'button',
            className: 'rl-row-confirm-danger',
            onClick: () => { setPendingDelete(null); onDelete(row); },
          }, t('ws.confirm.delete')),
          h('button', {
            type: 'button',
            className: 'rl-row-confirm-cancel',
            onClick: () => setPendingDelete(null),
          }, t('ws.confirm.cancel')))
      : h('div', { key: 'slice-' + row.id, className: 'rl-slice-row' },
          h('button', {
            type: 'button',
            className: 'rl-slice-name',
            title: row.name,
            onClick: () => onApply(row),
          }, row.name),
          h('span', { className: 'rl-slice-count' }, String(asArray(asObject(row.query).nodeIds).length)),
          h('button', {
            type: 'button',
            className: 'rl-node-window-btn',
            title: t('ws.slices.delete'),
            onClick: () => setPendingDelete(row.id),
          }, '✕')))),
  ));
}

/** Compact bottom pill: how many are selected and a way into the window. */
function SelectionPill({ ids, locked, t, onOpen, onClear }) {
  const count = ids instanceof Set ? ids.size : 0;
  if (count === 0) return null;
  return h(
    'div',
    { className: 'rl-selection-pill', 'data-testid': 'selection-pill' },
    h('button', { type: 'button', className: 'rl-selection-pill-count', onClick: onOpen, title: t('ws.select.openHint') },
      t('ws.select.count', { count }) + (locked === true ? ' · ' + t('ws.select.lock') : '')),
    h('button', { type: 'button', className: 'rl-selection-pill-clear', title: t('ws.menu.clearSelection'), onClick: onClear }, '×'),
  );
}

/** Plane switcher: records / family / inquiry / code in one tab strip. */
/**
 * Always-visible plane navigator: four plane chips (the entry points), the drill
 * trail of the current plane, and back/forward. The DAG is the final level — it is
 * shown as the last crumb and has no drill action.
 */
function PlaneTrail({ plane, familyDrill, questionDrill, collections, questions, counts, view, t, canBack, canForward, onBack, onForward, onCrumb, onOpenPlane, onViewChange }) {
  const familyById = new Map(asArray(collections).map((row) => [firstString(row.id), row]));
  const questionById = new Map(asArray(questions).map((row) => [firstString(row.id), row]));
  const labelOf = (kind, id) => {
    if (kind === 'family') return String(familyById.get(firstString(id))?.name ?? id);
    return String(questionById.get(firstString(id))?.text ?? id).slice(0, 18);
  };
  const crumbs = [];
  for (let index = 0; index < asArray(familyDrill).length; index += 1) {
    crumbs.push({ key: 'fam-' + index, label: labelOf('family', familyDrill[index]), action: () => onCrumb('family', index + 1) });
  }
  for (let index = 0; index < asArray(questionDrill).length; index += 1) {
    crumbs.push({ key: 'inq-' + index, label: labelOf('inquiry', questionDrill[index]), action: () => onCrumb('inquiry', index + 1) });
  }
  const chips = [
    ['code', t('ws.planes.code'), counts?.code],
    ['records', t('ws.planes.records'), counts?.records],
    ['family', t('ws.planes.family'), counts?.family],
    ['inquiry', t('ws.planes.inquiry'), counts?.inquiry],
  ];
  return h('div', { className: 'rl-plane-trail', 'data-testid': 'plane-trail' },
    h('span', { className: 'rl-plane-trail-title' }, t('ws.planes.title')),
    h(LabButton, { label: '←', variant: 'ghost', disabled: canBack !== true, testId: 'plane-back', onClick: onBack }),
    h(LabButton, { label: '→', variant: 'ghost', disabled: canForward !== true, testId: 'plane-forward', onClick: onForward }),
    h('span', { className: 'rl-plane-trail-chips' },
      chips.map(([id, label, count]) => h(LabButton, {
        key: 'chip-' + id,
        label: label + (count === undefined ? '' : ' ' + String(count)),
        variant: plane === id ? 'primary' : 'ghost',
        testId: 'trail-plane-' + id,
        onClick: () => onOpenPlane(id),
      }))),
    h('span', { className: 'rl-plane-trail-crumbs' },
      ...crumbs.map((crumb) => h('span', { key: crumb.key, className: 'rl-plane-crumb-wrap' },
        h('span', { className: 'rl-plane-crumb-sep' }, '›'),
        h('button', { type: 'button', className: 'rl-plane-crumb', onClick: crumb.action }, crumb.label))),
      plane === 'records'
        ? h('span', { className: 'rl-plane-crumb-wrap' },
            h('span', { className: 'rl-plane-crumb-sep' }, '›'),
            h('span', { className: 'rl-plane-crumb rl-plane-crumb-final' }, t('ws.planes.recordsFinal')))
        : null),
    h('span', { className: 'rl-plane-trail-hint' }, t('ws.planes.trailHint')),
    h('span', { className: 'rl-plane-view-switch', 'data-testid': 'plane-view-switch' },
      [['tabs', 'ws.planes.modeTabs'], ['stacked', 'ws.planes.modeStacked'], ['overlay', 'ws.planes.modeOverlay'], ['space', 'ws.planes.mode3d']].map(([id, label]) => h(LabButton, {
        key: 'view-' + id,
        label: t(label),
        variant: view === id ? 'primary' : 'ghost',
        testId: 'view-' + id,
        onClick: () => onViewChange(id),
      }))));
}

function PlaneBar({ plane, counts, view, t, onChange, onViewChange }) {
  const items = [
    ['records', 'ws.planes.records', counts?.records ?? 0],
    ['family', 'ws.planes.family', counts?.family ?? 0],
    ['inquiry', 'ws.planes.inquiry', counts?.inquiry ?? 0],
    ['code', 'ws.planes.code', counts?.code ?? 0],
  ];
  return h('div', { className: 'rl-plane-bar', 'data-testid': 'plane-bar' },
    h('span', { className: 'rl-plane-bar-title' }, t('ws.planes.title')),
    items.map(([id, label, count]) => h(LabButton, {
      key: 'plane-' + id,
      label: t(label) + ' ' + String(count),
      variant: plane === id ? 'primary' : 'ghost',
      testId: 'plane-' + id,
      onClick: () => onChange(id),
    })),
    h('span', { className: 'rl-plane-view-switch', 'data-testid': 'plane-view-switch' },
      [['tabs', 'ws.planes.modeTabs'], ['stacked', 'ws.planes.modeStacked'], ['overlay', 'ws.planes.modeOverlay'], ['space', 'ws.planes.mode3d']].map(([id, label]) => h(LabButton, {
        key: 'view-' + id,
        label: t(label),
        variant: view === id ? 'primary' : 'ghost',
        testId: 'view-' + id,
        onClick: () => onViewChange(id),
      }))));
}

/** Small ResizeObserver hook for the stacked bands. */
function useElementSize(ref) {
  const [size, setSize] = React.useState({ width: 0, height: 0 });
  React.useEffect(() => {
    const element = ref.current;
    if (element === null) return undefined;
    const measure = () => {
      const rect = element.getBoundingClientRect?.();
      if (rect !== undefined) setSize({ width: rect.width || 0, height: rect.height || 0 });
    };
    measure();
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(measure);
      observer.observe(element);
      return () => observer.disconnect();
    }
    return undefined;
  }, [ref]);
  return size;
}

/**
 * 方案 B：同屏四带（共享 x）。
 *
 * The records band hosts the real DAG canvas; the upper bands align their cards to
 * the same world x by reading the canvas view (pan/zoom). References are vertical:
 * hovering a question drops a thin line to each anchored record's x.
 */
function StackedPlanes({ records, canvasView, layout, questions, collections, commits, t, onOpenThread, onSelectNodes, onSelectMembers, onOpenNode }) {
  const shellRef = React.useRef(null);
  const size = useElementSize(shellRef);
  const [hoverQuestion, setHoverQuestion] = React.useState(null);
  const worldX = (nodeId) => {
    const point = layout?.positions instanceof Map ? layout.positions.get(String(nodeId)) : undefined;
    return point === undefined ? null : point.x;
  };
  const screenX = (x) => {
    if (canvasView === null || x === null || !(canvasView.width > 0)) return null;
    return canvasView.pan.x + x * canvasView.zoom;
  };
  const place = (x) => {
    const width = canvasView?.width ?? size.width;
    if (x === null || width <= 0) return null;
    return Math.max(6, Math.min(width - 36, x));
  };
  const questionRows = asArray(questions).slice(0, 60).map((row) => {
    const anchors = asArray(asObject(row.anchors).nodes);
    const xs = anchors.map(worldX).filter((x) => x !== null);
    const mean = xs.length > 0 ? xs.reduce((sum, x) => sum + x, 0) / xs.length : null;
    return { row, anchors, mean, left: place(screenX(mean)) };
  });
  const familyRows = asArray(collections).slice(0, 40).map((row) => {
    const nodeIds = asArray(row.members).filter((member) => member.type === 'node').map((member) => member.id);
    const xs = nodeIds.map(worldX).filter((x) => x !== null);
    const mean = xs.length > 0 ? xs.reduce((sum, x) => sum + x, 0) / xs.length : null;
    return { row, nodeIds, left: place(screenX(mean)) };
  });
  const codeRows = asArray(commits).slice(0, 40).map((entry) => {
    const xs = asArray(entry.nodes).map(worldX).filter((x) => x !== null);
    const mean = xs.length > 0 ? xs.reduce((sum, x) => sum + x, 0) / xs.length : null;
    return { entry, left: place(screenX(mean)) };
  });
  const hovered = questionRows.find((item) => firstString(item.row.id) === hoverQuestion) ?? null;
  const bands = [
    { key: 'inquiry', title: t('ws.planes.inquiry'), flex: 0.22 },
    { key: 'family', title: t('ws.planes.family'), flex: 0.16 },
    { key: 'code', title: t('ws.planes.code'), flex: 0.12 },
  ];
  const renderBandBody = (key) => {
    if (key === 'inquiry') {
      return questionRows.length === 0
        ? h('span', { className: 'rl-stack-empty' }, t('ws.planes.inquiryEmpty'))
        : questionRows.map((item, index) => (item.left === null ? null : h('button', {
            key: 'stack-q-' + item.row.id,
            type: 'button',
            className: 'rl-stack-card rl-stack-question',
            style: { left: String(item.left) + 'px', top: String(6 + (index % 3) * 26) + 'px' },
            title: String(item.row.text ?? ''),
            onMouseEnter: () => setHoverQuestion(firstString(item.row.id)),
            onMouseLeave: () => setHoverQuestion(null),
            onClick: () => onOpenThread(item.row),
          },
          h(StatusDot, { status: item.row.status === 'answered' ? 'completed' : (item.row.status === 'resolved' ? 'completed' : 'planned') }),
          h('span', { className: 'rl-stack-card-text' }, String(item.row.text ?? '').slice(0, 22)),
          h('span', { className: 'rl-stack-badge' }, String(item.anchors.length)))));
    }
    if (key === 'family') {
      return familyRows.length === 0
        ? h('span', { className: 'rl-stack-empty' }, t('ws.planes.familyEmpty'))
        : familyRows.map((item, index) => (item.left === null ? null : h('button', {
            key: 'stack-f-' + item.row.id,
            type: 'button',
            className: 'rl-stack-card rl-stack-family',
            style: { left: String(item.left) + 'px', top: String(6 + (index % 2) * 24) + 'px' },
            title: item.row.name,
            onClick: () => onSelectMembers(item.nodeIds),
          },
          h('span', { className: 'rl-stack-card-text' }, String(item.row.name ?? '').slice(0, 20)),
          h('span', { className: 'rl-stack-badge' }, String(item.nodeIds.length)))));
    }
    return codeRows.length === 0
      ? h('span', { className: 'rl-stack-empty' }, t('ws.planes.codeEmpty'))
      : codeRows.map((item) => (item.left === null ? null : h('button', {
          key: 'stack-c-' + item.entry.commit,
          type: 'button',
          className: 'rl-stack-card rl-stack-code',
          style: { left: String(item.left) + 'px', top: '8px' },
          title: item.entry.commit,
          onClick: () => onSelectNodes(item.entry.nodes),
        },
        h('span', { className: 'rl-stack-card-text rl-mono' }, String(item.entry.commit).slice(0, 8)),
        h('span', { className: 'rl-stack-badge' }, String(item.entry.nodes.length)))));
  };
  return h('div', { className: 'rl-stack-shell', ref: shellRef, 'data-testid': 'stacked-planes' },
    bands.map((band) => h('div', {
      key: 'band-' + band.key,
      className: 'rl-stack-band',
      'data-testid': 'stack-band-' + band.key,
      style: { flex: String(band.flex) + ' 1 0' },
    },
    h('span', { className: 'rl-stack-band-title' }, band.title),
    h('div', { className: 'rl-stack-band-body' }, renderBandBody(band.key)))),
    h('div', { className: 'rl-stack-band rl-stack-records-band', style: { flex: '0.5 1 0' }, 'data-testid': 'stack-band-records' },
      h('span', { className: 'rl-stack-band-title' }, t('ws.planes.records')),
      h('div', { className: 'rl-stack-records' }, h('div', { className: 'rl-planes-records-host' }, records))),
    hovered === null ? null : hovered.anchors.map((anchorId) => {
      const x = place(screenX(worldX(anchorId)));
      if (x === null) return null;
      return h('span', {
        key: 'tick-' + anchorId,
        className: 'rl-stack-tick',
        style: { left: String(x) + 'px', top: '22%', bottom: '0' },
      });
    }),
  );
}

/**
 * 透明度叠加：记录画布之上叠三层的标记，透明度可调。
 *
 * 这是"用不透明度区分层级"的试验：所有平面共享记录画布的坐标系（pan/zoom），
 * 问询/族/代码以半透明标记落在对应记录的位置上；悬停问题时画出到锚点的引线。
 */
function OverlayPlanes({ records, canvasView, layout, questions, collections, commits, t, onOpenThread, onSelectNodes, onSelectMembers }) {
  const hostRef = React.useRef(null);
  const size = useElementSize(hostRef);
  const [opacity, setOpacity] = React.useState({ inquiry: 0.85, family: 0.6, code: 0.55 });
  const [focusLayer, setFocusLayer] = React.useState('all');
  const [hover, setHover] = React.useState(null);
  // Focusing a layer keeps it readable and fades the others to almost nothing.
  const effectiveOpacity = (kind) => {
    const key = kind === 'question' ? 'inquiry' : kind === 'family' ? 'family' : 'code';
    if (focusLayer === 'all') return opacity[key];
    return focusLayer === key ? Math.max(0.95, opacity[key]) : 0.05;
  };
  const worldPoint = (nodeId) => (layout?.positions instanceof Map ? layout.positions.get(String(nodeId)) : undefined);
  const toScreen = (point) => {
    if (point === undefined || canvasView === null) return null;
    return { x: canvasView.pan.x + point.x * canvasView.zoom, y: canvasView.pan.y + point.y * canvasView.zoom };
  };
  const meanOf = (ids) => {
    const points = asArray(ids).map(worldPoint).filter((point) => point !== undefined);
    if (points.length === 0) return undefined;
    return points.reduce((acc, point) => ({ x: acc.x + point.x / points.length, y: acc.y + point.y / points.length }), { x: 0, y: 0 });
  };
  const markers = [];
  for (const row of asArray(questions)) {
    const anchors = asArray(asObject(row.anchors).nodes);
    const at = toScreen(meanOf(anchors));
    if (at !== null) markers.push({ id: 'q:' + row.id, kind: 'question', row, anchors, at });
  }
  for (const row of asArray(collections)) {
    const ids = asArray(row.members).filter((member) => member.type === 'node').map((member) => member.id);
    const at = toScreen(meanOf(ids));
    if (at !== null) markers.push({ id: 'f:' + row.id, kind: 'family', row, ids, at });
  }
  for (const entry of asArray(commits)) {
    const at = toScreen(meanOf(entry.nodes));
    if (at !== null) markers.push({ id: 'c:' + entry.commit, kind: 'commit', entry, at });
  }
  const hovered = markers.find((marker) => marker.id === hover) ?? null;
  const lines = hovered === null || hovered.kind !== 'question'
    ? []
    : asArray(hovered.anchors).map((anchorId) => {
        const at = toScreen(worldPoint(anchorId));
        return at === null ? null : { x1: hovered.at.x, y1: hovered.at.y, x2: at.x, y2: at.y };
      }).filter(Boolean);
  const colorOf = (kind) => (kind === 'question' ? '#10b981' : kind === 'family' ? '#8b5cf6' : '#f59e0b');
  const alphaOf = effectiveOpacity;
  return h('div', { className: 'rl-overlay-shell', ref: hostRef, 'data-testid': 'overlay-planes' },
    h('div', { className: 'rl-overlay-records' }, h('div', { className: 'rl-planes-records-host' }, records)),
    h('svg', { className: 'rl-overlay-lines', width: '100%', height: '100%' },
      lines.map((line, index) => h('line', {
        key: 'line-' + index,
        x1: line.x1, y1: line.y1, x2: line.x2, y2: line.y2,
        stroke: '#10b981', strokeWidth: 1, strokeDasharray: '3 3', opacity: 0.8,
      }))),
    markers.map((marker) => h('button', {
      key: marker.id,
      type: 'button',
      className: 'rl-overlay-marker rl-overlay-' + marker.kind,
      title: marker.kind === 'question' ? String(marker.row.text ?? '') : marker.kind === 'family' ? String(marker.row.name ?? '') : String(marker.entry.commit),
      'data-on-marker': 'true',
      style: {
        left: String(marker.at.x) + 'px',
        top: String(marker.at.y) + 'px',
        borderColor: colorOf(marker.kind),
        opacity: String(alphaOf(marker.kind)),
      },
      onMouseEnter: () => setHover(marker.id),
      onMouseLeave: () => setHover(null),
      onClick: () => {
        if (marker.kind === 'question') onOpenThread(marker.row);
        else if (marker.kind === 'family') onSelectMembers(marker.ids);
        else onSelectNodes(marker.entry.nodes);
      },
    }, marker.kind === 'question' ? String(marker.row.id ?? '') : marker.kind === 'family' ? String(marker.row.name ?? '').slice(0, 10) : String(marker.entry.commit).slice(0, 6))),
    h('div', { className: 'rl-overlay-controls' },
      h('span', { className: 'rl-overlay-title' }, t('ws.planes.focusLayer')),
      [['all', 'ws.planes.allLayers'], ['inquiry', 'ws.planes.inquiry'], ['family', 'ws.planes.family'], ['code', 'ws.planes.code']].map(([id, label]) => h(LabButton, {
        key: 'focus-' + id,
        label: t(label),
        variant: focusLayer === id ? 'primary' : 'ghost',
        testId: 'focus-layer-' + id,
        onClick: () => setFocusLayer(id),
      })),
      h('span', { className: 'rl-overlay-title' }, t('ws.planes.overlayHint')),
      [['inquiry', 'ws.planes.inquiry'], ['family', 'ws.planes.family'], ['code', 'ws.planes.code']].map(([key, label]) => h('label', { key: 'op-' + key, className: 'rl-overlay-slider' },
        h('span', null, t(label)),
        h('input', {
          type: 'range', min: '0', max: '1', step: '0.05',
          value: String(opacity[key]),
          'aria-label': t(label) + ' ' + t('ws.planes.opacity'),
          onChange: (event) => setOpacity((previous) => ({ ...previous, [key]: Number(event.target.value) })),
        })))),
  );
}

/**
 * 方案 C：正交 3D 平面空间（原型）。
 *
 * Each plane keeps its own 2D layout; z is the plane identity only. Rendering is a
 * 2D canvas projection (no WebGL), so the plugin stays a single file: the camera is
 * pure math and every object is drawn as a billboarded rect.
 */
/** Fit a plane tile around a group of markers, with padding. */
function fitPlaneTile(points, pad) {
  const rows = Array.isArray(points) ? points.filter((point) => point !== null && Number.isFinite(point.x) && Number.isFinite(point.y)) : [];
  if (rows.length === 0) return { at: { x: 0.5, y: 0.5 }, halfX: 0.16, halfY: 0.16 };
  let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
  for (const point of rows) {
    minX = Math.min(minX, point.x); maxX = Math.max(maxX, point.x);
    minY = Math.min(minY, point.y); maxY = Math.max(maxY, point.y);
  }
  const padding = Number.isFinite(pad) ? pad : 0.08;
  return {
    at: { x: (minX + maxX) / 2, y: (minY + maxY) / 2 },
    halfX: Math.max(0.14, (maxX - minX) / 2 + padding),
    halfY: Math.max(0.14, (maxY - minY) / 2 + padding),
  };
}

/**
 * Level of each question in the conversation hierarchy: a question that references
 * another question sits one level above it. Questions on the same level share one
 * plane in the 3D view.
 */
function questionLevels(questions) {
  const rows = Array.isArray(questions) ? questions : [];
  const byId = new Map(rows.map((row) => [firstString(row.id), row]));
  const memo = new Map();
  const visiting = new Set();
  const levelOf = (id) => {
    if (memo.has(id)) return memo.get(id);
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const row = byId.get(id);
    let level = 0;
    if (row !== undefined) {
      const refs = asArray(asObject(row.anchors).refs).map((ref) => firstString(ref)).filter((ref) => byId.has(ref));
      for (const ref of refs) level = Math.max(level, levelOf(ref) + 1);
    }
    visiting.delete(id);
    memo.set(id, level);
    return level;
  };
  for (const row of rows) levelOf(firstString(row.id));
  return memo;
}

/**
 * Pick the object under a screen point: test the painted rectangles, then take the
 * nearest in camera depth (smaller is closer); centre distance only breaks ties.
 */
function pick3DTarget(records, x, y) {
  let best = null;
  let bestDepth = Infinity;
  let bestCenter = Infinity;
  for (const point of Array.isArray(records) ? records : []) {
    const halfW = Math.max(4, (point.pickWidth ?? 10) / 2) + 2;
    const halfH = Math.max(4, (point.pickHeight ?? 10) / 2) + 2;
    if (x < point.sx - halfW || x > point.sx + halfW || y < point.sy - halfH || y > point.sy + halfH) continue;
    const center = Math.hypot(point.sx - x, point.sy - y);
    const depth = Number.isFinite(point.depth) ? point.depth : 0;
    if (best === null || depth < bestDepth - 0.0001 || (Math.abs(depth - bestDepth) <= 0.0001 && center < bestCenter)) {
      best = point; bestDepth = depth; bestCenter = center;
    }
  }
  return best;
}

/**
 * The rotation pivot depends on where the camera is: outside the model it orbits
 * the model centre (the model turns), inside or hugging it the camera rotates in
 * place (FPS look).
 */
function lookPivotMode(cameraPoint, box) {
  const margin = 0.08;
  const inside = cameraPoint.x >= box.min.x - margin && cameraPoint.x <= box.max.x + margin
    && cameraPoint.y >= box.min.y - margin && cameraPoint.y <= box.max.y + margin
    && cameraPoint.z >= box.min.z - margin && cameraPoint.z <= box.max.z + margin;
  if (inside) return 'fps';
  const dx = Math.max(box.min.x - cameraPoint.x, 0, cameraPoint.x - box.max.x);
  const dy = Math.max(box.min.y - cameraPoint.y, 0, cameraPoint.y - box.max.y);
  const dz = Math.max(box.min.z - cameraPoint.z, 0, cameraPoint.z - box.max.z);
  return Math.hypot(dx, dy, dz) < 0.2 ? 'fps' : 'orbit';
}

function Plane3DView({ nodes, edges, layout, questions, collections, commits, t, selectedIds, onOpenThread, onSelectNodes, onSelectMembers }) {
  const hostRef = React.useRef(null);
  const canvasRef = React.useRef(null);
  const size = useElementSize(hostRef);
  // dist is the camera's distance from the orbit centre: C/Z (and the wheel) move
  // the camera through the planes instead of scaling the model.
  const HOME_CAMERA = { yaw: -0.38, tilt: 0.42, dist: 3, panX: 0, panY: 0, cx: 0.5, cy: 0.5, cz: 1.5 };
  const cameraRef = React.useRef({ ...HOME_CAMERA });
  const targetRef = React.useRef({ ...HOME_CAMERA });
  const keysRef = React.useRef(new Set());
  const keyTimesRef = React.useRef({});
  const holdFramesRef = React.useRef({});
  const speedRef = React.useRef(0);
  const timerRef = React.useRef(0);
  const orbitSessionRef = React.useRef(null);
  const lookModeRef = React.useRef('orbit');
  const lookActiveRef = React.useRef(false);
  const lastStepRef = React.useRef(0);
  const dragRef = React.useRef(null);
  // Damped orbit/fly camera: pointer and keys move a target, the rAF loop eases
  // the rendered camera toward it, so every gesture is smooth and interruptible.
  // One always-on ticker keeps the camera smooth and sidesteps rAF/interval
  // lifecycle bugs: idle ticks are free, only a moving camera repaints.
  const ensureLoop = React.useCallback(() => {}, []);
  React.useEffect(() => {
    let last = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const step = () => {
      const stamp = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const dt = Math.min(0.05, Math.max(0.001, (stamp - last) / 1000));
      last = stamp;
      lastStepRef.current = Date.now();
      const cam = cameraRef.current;
      const target = targetRef.current;
      const keys = keysRef.current;
      const hold = holdFramesRef.current;
      let moveHold = 0;
      for (const name of ['w', 'a', 's', 'd']) {
        if (keys.has(name)) { hold[name] = (hold[name] ?? 0) + 1; moveHold = Math.max(moveHold, hold[name]); }
        else hold[name] = 0;
      }
      const speed = cameraTravelSpeed(760, moveHold);
      // FPS movement: W/S along the view direction, A/D strafe; the camera and its
      // target translate together in world space.
      const stride = speed * dt * 0.0032;
      if (keys.has('w') || keys.has('s') || keys.has('a') || keys.has('d')) {
        const basis = viewBasis(target);
        const forward = (keys.has('w') ? 1 : 0) - (keys.has('s') ? 1 : 0);
        const strafe = (keys.has('d') ? 1 : 0) - (keys.has('a') ? 1 : 0);
        target.cx += (basis.forward.x * forward + basis.right.x * strafe) * stride;
        target.cy += (basis.forward.y * forward + basis.right.y * strafe) * stride;
        target.cz += (basis.forward.z * forward + basis.right.z * strafe) * stride;
      }
      speedRef.current = speed;
      let moving = false;
      const ease = 1 - Math.exp(-dt * 14);
      for (const key of ['yaw', 'tilt', 'dist', 'panX', 'panY', 'cx', 'cy', 'cz']) {
        const diff = target[key] - cam[key];
        const epsilon = key === 'dist' ? 0.0005 : 0.0005;
        if (Math.abs(diff) > epsilon) { cam[key] += diff * ease; moving = true; }
        else cam[key] = target[key];
      }
      if (keys.size > 0) moving = true;
      if (moving) force();
    };
    const timer = setInterval(step, 16);
    return () => clearInterval(timer);
  }, []);
  /**
   * Decide the rotation pivot once, when a rotation starts.
   *
   * If the model overflows the viewport on all four sides, orbit the point under the
   * screen centre (viewport); otherwise the model still fits some side, so orbit the
   * model centre. The decision is frozen for the whole gesture.
   */
  /** World position of the camera (the orbit centre plus dist along the view axis). */
  const cameraPosition = (cam) => {
    const local = cameraUnrotate(cam.yaw, cam.tilt, { x: 0, y: 0, z: cam.dist });
    return {
      x: cam.cx + local.x / 1.6,
      y: cam.cy + local.y / 1.2,
      z: cam.cz + local.z / 0.6,
    };
  };

  /** World-space forward/right unit vectors for FPS movement. */
  const viewBasis = (cam) => {
    const unit = (vector) => {
      const length = Math.hypot(vector.x, vector.y, vector.z) || 1;
      return { x: vector.x / length, y: vector.y / length, z: vector.z / length };
    };
    const forward = cameraUnrotate(cam.yaw, cam.tilt, { x: 0, y: 0, z: -1 });
    const right = cameraUnrotate(cam.yaw, cam.tilt, { x: 1, y: 0, z: 0 });
    return {
      forward: unit({ x: forward.x / 1.6, y: forward.y / 1.2, z: forward.z / 0.6 }),
      right: unit({ x: right.x / 1.6, y: right.y / 1.2, z: right.z / 0.6 }),
    };
  };

  // FPS look: the camera position stays put; the orientation rotates around it.
  const beginLook = () => {
    lookActiveRef.current = true;
    const cam = cameraRef.current;
    const point = cameraPosition(cam);
    const box = { min: { x: 0, y: 0, z: -0.9 }, max: { x: 1, y: 1, z: 0.9 } };
    const mode = lookPivotMode(point, box);
    lookModeRef.current = mode;
    orbitSessionRef.current = {
      pivot: mode === 'fps' ? point : { x: 0.5, y: 0.5, z: 1.5 },
      yaw: cam.yaw,
      tilt: cam.tilt,
      center: { x: cam.cx, y: cam.cy, z: cam.cz },
    };
  };

  /** Apply a look immediately (no damping) and keep the session pivot pinned. */
  const applyLook = (yaw, tilt) => {
    const cam = cameraRef.current;
    const session = orbitSessionRef.current;
    if (session !== null) {
      const SX = 1.6; const SY = 1.2; const SZ = 0.6;
      const v = {
        x: (session.pivot.x - session.center.x) * SX,
        y: (session.pivot.y - session.center.y) * SY,
        z: (session.pivot.z - session.center.z) * SZ,
      };
      const w = cameraRotate(session.yaw, session.tilt, v);
      const vNew = cameraUnrotate(yaw, tilt, w);
      cam.cx = session.pivot.x - vNew.x / SX;
      cam.cy = session.pivot.y - vNew.y / SY;
      cam.cz = session.pivot.z - vNew.z / SZ;
      targetRef.current.cx = cam.cx;
      targetRef.current.cy = cam.cy;
      targetRef.current.cz = cam.cz;
    }
    cam.yaw = yaw; cam.tilt = tilt;
    targetRef.current.yaw = yaw; targetRef.current.tilt = tilt;
    force();
  };

  const [frame, force] = React.useReducer((value) => value + 1, 0);
  const pointsRef = React.useRef([]);
  const projectedRef = React.useRef([]);
  const planesRef = React.useRef([]);
  const [focusPlane, setFocusPlane] = React.useState(null);

  const bounds = React.useMemo(() => {
    let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
    for (const point of layout?.positions instanceof Map ? layout.positions.values() : []) {
      minX = Math.min(minX, point.x); minY = Math.min(minY, point.y);
      maxX = Math.max(maxX, point.x); maxY = Math.max(maxY, point.y);
    }
    return Number.isFinite(minX) ? { minX, minY, maxX, maxY } : null;
  }, [layout]);

  // Build the 3D scene: code plane at the bottom, the DAG above it, then one plane
  // per cluster and one per question, in that order.
  React.useEffect(() => {
    const Z_CODE = 0;
    const Z_RECORDS = 1;
    const FAMILY_BASE = 2;
    const FAMILY_STEP = 0.42;
    const MAX_PLANES = 10;
    const points = [];
    const planes = [];
    const norm = (point) => (bounds === null ? { x: 0.5, y: 0.5 } : {
      x: (point.x - bounds.minX) / Math.max(1, bounds.maxX - bounds.minX),
      y: (point.y - bounds.minY) / Math.max(1, bounds.maxY - bounds.minY),
    });
    const meanOf = (ids) => {
      const xs = ids.map((id) => layout?.positions.get(id)).filter((point) => point !== undefined);
      if (xs.length === 0) return null;
      const mean = xs.reduce((acc, point) => ({ x: acc.x + point.x / xs.length, y: acc.y + point.y / xs.length }), { x: 0, y: 0 });
      return norm(mean);
    };
    for (const node of asArray(nodes)) {
      const point = layout?.positions instanceof Map ? layout.positions.get(nodeIdOf(node)) : undefined;
      if (point === undefined) continue;
      const normalized = norm(point);
      points.push({ id: 'node:' + nodeIdOf(node), nodeId: nodeIdOf(node), x: normalized.x, y: normalized.y, z: Z_RECORDS, kind: 'node', label: nodeTitleOf(node, t), status: nodeStatusOf(node) });
    }
    for (const entry of asArray(commits)) {
      const ids = asArray(entry.nodes);
      const at = meanOf(ids);
      if (at === null) continue;
      points.push({ id: 'commit:' + entry.commit, commit: entry.commit, ids, x: at.x, y: at.y, z: Z_CODE, kind: 'commit', label: String(entry.commit).slice(0, 7) });
    }
    planes.push({ kind: 'code', z: Z_CODE });
    planes.push({ kind: 'records', z: Z_RECORDS });
    const families = asArray(collections).slice(0, MAX_PLANES);
    families.forEach((row, index) => {
      const ids = asArray(row.members).filter((member) => member.type === 'node').map((member) => member.id);
      const at = meanOf(ids);
      if (at === null) return;
      const z = FAMILY_BASE + index * FAMILY_STEP;
      points.push({ id: 'family:' + row.id, collectionId: row.id, ids, x: at.x, y: at.y, z, kind: 'family', label: String(row.name ?? '') });
      planes.push({ kind: 'family', z, at, label: String(row.name ?? '') });
    });
    const questionBase = FAMILY_BASE + families.length * FAMILY_STEP;
    const levels = questionLevels(asArray(questions));
    const levelSet = new Set(asArray(questions).map((row) => levels.get(firstString(row.id)) ?? 0));
    const sortedLevels = [...levelSet].sort((a, b) => a - b).slice(0, MAX_PLANES);
    const zOfQuestionLevel = new Map(sortedLevels.map((level, index) => [level, questionBase + index * FAMILY_STEP]));
    const questionsShown = asArray(questions).slice(0, MAX_PLANES * 8);
    const entries = questionsShown.map((row) => {
      const anchors = asArray(asObject(row.anchors).nodes);
      const level = levels.get(firstString(row.id)) ?? 0;
      return { row, anchors, at: meanOf(anchors), level, z: zOfQuestionLevel.get(level) ?? questionBase };
    });
    // Questions with no anchors sit at the centre of their own level, never in a
    // corner far away from the plane that is supposed to frame them.
    for (const level of sortedLevels) {
      const group = entries.filter((entry) => entry.level === level);
      const placed = group.filter((entry) => entry.at !== null);
      const center = placed.length === 0 ? { x: 0.5, y: 0.5 } : {
        x: placed.reduce((acc, entry) => acc + entry.at.x / placed.length, 0),
        y: placed.reduce((acc, entry) => acc + entry.at.y / placed.length, 0),
      };
      for (const entry of group) if (entry.at === null) entry.at = center;
      const tile = fitPlaneTile(group.map((entry) => entry.at), 0.1);
      planes.push({
        kind: 'question', z: zOfQuestionLevel.get(level), level,
        at: tile.at, halfX: tile.halfX, halfY: tile.halfY, label: 'L' + String(level),
      });
    }
    for (const entry of entries) {
      points.push({ id: 'question:' + entry.row.id, question: entry.row, anchors: entry.anchors, level: entry.level, x: entry.at.x, y: entry.at.y, z: entry.z, kind: 'question', label: String(entry.row.text ?? '') });
    }
    pointsRef.current = points;
    planesRef.current = planes;
  }, [nodes, layout, questions, collections, commits, bounds, t]);

  React.useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null) return;
    const width = Math.max(1, size.width);
    const height = Math.max(1, size.height);
    canvas.width = Math.max(1, Math.round(width * (window.devicePixelRatio || 1)));
    canvas.height = Math.max(1, Math.round(height * (window.devicePixelRatio || 1)));
    const ctx = canvas.getContext?.('2d');
    if (!ctx) return;
    ctx.setTransform?.(window.devicePixelRatio || 1, 0, 0, window.devicePixelRatio || 1, 0, 0);
    const camera = cameraRef.current;
    const cy = Math.cos(camera.yaw); const sy = Math.sin(camera.yaw);
    const cx = Math.cos(camera.tilt); const sx = Math.sin(camera.tilt);
    // Perspective camera: `dist` is how far the camera sits from the orbit centre
    // along the view axis; projectPlanePoint clips whatever it has passed.
    const project = (point) => projectPlanePoint(camera, point, width, height);
    const NEAR = 0.02;
    const focal = Math.min(width, height) * 0.62 * 3;
    const palette = dagTheme();
    const projectFast = (wx, wy, wz) => {
      const px = (wx - camera.cx) * 1.6;
      const py = (wy - camera.cy) * 1.2;
      const pz = (wz - camera.cz) * 0.6;
      const rx = px * cy + pz * sy;
      const rz = -px * sy + pz * cy;
      const ry = py * cx - rz * sx;
      const depth = py * sx + rz * cx;
      const cameraDepth = camera.dist - depth;
      const factor = focal / Math.max(0.02, cameraDepth);
      return {
        x: width / 2 + rx * factor + camera.panX,
        y: height / 2 + ry * factor + camera.panY,
        depth: cameraDepth,
        visible: cameraDepth > 0.02,
      };
    };
    const poly = (points, fill, stroke) => {
      if (points.some((point) => !point.visible)) return;
      ctx.beginPath?.();
      points.forEach((point, index) => (index === 0 ? ctx.moveTo?.(point.x, point.y) : ctx.lineTo?.(point.x, point.y)));
      ctx.closePath?.();
      if (fill) { ctx.fillStyle = fill; ctx.fill?.(); }
      if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = 0.5; ctx.stroke?.(); }
    };
    const depthA = projectFast(0.5, 0.5, 0.5);
    const depthB = projectFast(0.5, 0.5, 1.5);
    const depthRaw = { x: depthB.x - depthA.x, y: depthB.y - depthA.y };
    const depthLen = Math.hypot(depthRaw.x, depthRaw.y) || 1;
    // Off-screen (or degenerate) projection: fall back to straight up.
    const depthDir = depthB.visible && depthA.visible ? { x: depthRaw.x / depthLen, y: depthRaw.y / depthLen } : { x: 0, y: -1 };
    const cardSize = bounds === null ? { width: 0.02, height: 0.008 } : {
      width: NODE_W / Math.max(1, bounds.maxX - bounds.minX),
      height: NODE_H / Math.max(1, bounds.maxY - bounds.minY),
    };
    ctx.clearRect?.(0, 0, width, height);
    // Planes: full sheets for code and records, a tile for each cluster and
    // question plane (they stack above the DAG).
    const colorOfPlane = { code: '#f59e0b', records: '#3b82f6', family: '#8b5cf6', question: '#10b981' };
    const nameOfPlane = { code: t('ws.planes.code'), records: t('ws.planes.records'), family: t('ws.planes.family'), question: t('ws.planes.inquiry') };
    const planeList = planesRef.current;
    for (const plane of planeList) {
      const isSheet = plane.kind === 'code' || plane.kind === 'records';
      const halfX = isSheet ? 0.5 : Math.max(0.14, plane.halfX ?? 0.16);
      const halfY = isSheet ? 0.5 : Math.max(0.14, plane.halfY ?? 0.16);
      const cx0 = isSheet ? 0.5 : plane.at.x;
      const cy0 = isSheet ? 0.5 : plane.at.y;
      const corners = [
        { x: cx0 - halfX, y: cy0 - halfY, z: plane.z }, { x: cx0 + halfX, y: cy0 - halfY, z: plane.z },
        { x: cx0 + halfX, y: cy0 + halfY, z: plane.z }, { x: cx0 - halfX, y: cy0 + halfY, z: plane.z },
      ].map((point) => project(point));
      if (corners.some((corner) => !corner.visible)) continue;
      ctx.beginPath?.();
      corners.forEach((corner, index) => (index === 0 ? ctx.moveTo?.(corner.x, corner.y) : ctx.lineTo?.(corner.x, corner.y)));
      ctx.closePath?.();
      ctx.fillStyle = colorOfPlane[plane.kind] + (isSheet ? '14' : '22');
      ctx.fill?.();
      ctx.strokeStyle = colorOfPlane[plane.kind] + (isSheet ? '60' : '90');
      ctx.lineWidth = isSheet ? 1 : 1.2;
      ctx.stroke?.();
      const label = corners[0];
      ctx.fillStyle = colorOfPlane[plane.kind];
      ctx.font = isSheet ? '11px sans-serif' : '10px sans-serif';
      const suffix = isSheet ? '' : ' · ' + String(plane.label ?? '').slice(0, 14);
      ctx.fillText?.(nameOfPlane[plane.kind] + suffix, label.x + 4, label.y - 4);
    }

    // References between planes: code to records, cluster to records, question to
    // records and to the cluster planes that contain its anchors.
    ctx.lineWidth = 1;
    const familyPoints = pointsRef.current.filter((point) => point.kind === 'family');
    let referenceCount = 0;
    const reference = (from, to, color) => {
      const a = project(from); const b = project(to);
      if (!a.visible || !b.visible) return;
      referenceCount += 1;
      ctx.strokeStyle = color;
      ctx.beginPath?.();
      ctx.moveTo?.(a.x, a.y);
      ctx.lineTo?.(b.x, b.y);
      ctx.stroke?.();
    };
    for (const point of pointsRef.current) {
      if (point.kind === 'commit') {
        for (const id of asArray(point.ids).slice(0, 24)) {
          const at = layout?.positions instanceof Map ? layout.positions.get(firstString(id)) : undefined;
          if (at === undefined) continue;
          const normalized = bounds === null ? null : {
            x: (at.x - bounds.minX) / Math.max(1, bounds.maxX - bounds.minX),
            y: (at.y - bounds.minY) / Math.max(1, bounds.maxY - bounds.minY),
          };
          if (normalized !== null) reference({ x: point.x, y: point.y, z: point.z }, { ...normalized, z: 1 }, 'rgba(245,158,11,0.28)');
        }
      } else if (point.kind === 'family') {
        for (const id of asArray(point.ids).slice(0, 24)) {
          const at = layout?.positions instanceof Map ? layout.positions.get(firstString(id)) : undefined;
          if (at === undefined) continue;
          const normalized = bounds === null ? null : {
            x: (at.x - bounds.minX) / Math.max(1, bounds.maxX - bounds.minX),
            y: (at.y - bounds.minY) / Math.max(1, bounds.maxY - bounds.minY),
          };
          if (normalized !== null) reference({ x: point.x, y: point.y, z: point.z }, { ...normalized, z: 1 }, 'rgba(139,92,246,0.32)');
        }
      } else if (point.kind === 'question') {
        for (const id of asArray(point.anchors).slice(0, 16)) {
          const at = layout?.positions instanceof Map ? layout.positions.get(firstString(id)) : undefined;
          if (at === undefined) continue;
          const normalized = bounds === null ? null : {
            x: (at.x - bounds.minX) / Math.max(1, bounds.maxX - bounds.minX),
            y: (at.y - bounds.minY) / Math.max(1, bounds.maxY - bounds.minY),
          };
          if (normalized !== null) reference({ x: point.x, y: point.y, z: point.z }, { ...normalized, z: 1 }, 'rgba(16,185,129,0.4)');
        }
        // Question -> referenced questions (the conversation hierarchy).
        const questionPoints = pointsRef.current.filter((candidate) => candidate.kind === 'question');
        for (const ref of asArray(asObject(point.question?.anchors).refs).slice(0, 12)) {
          const target = questionPoints.find((candidate) => firstString(candidate.question?.id) === firstString(ref));
          if (target !== undefined) reference({ x: point.x, y: point.y, z: point.z }, { x: target.x, y: target.y, z: target.z }, 'rgba(16,185,129,0.3)');
        }
        // Question -> the cluster planes that contain any of its anchors.
        const anchorSet = new Set(asArray(point.anchors).map((id) => firstString(id)));
        for (const familyPoint of familyPoints) {
          if (!asArray(familyPoint.ids).some((id) => anchorSet.has(firstString(id)))) continue;
          reference({ x: point.x, y: point.y, z: point.z }, { x: familyPoint.x, y: familyPoint.y, z: familyPoint.z }, 'rgba(16,185,129,0.22)');
        }
      }
    }

    // Records-plane edges: a sampled subset keeps the shape readable and the
    // frame cheap; edges touching the selection are always drawn.
    const edgeList = asArray(edges);
    const stride = Math.max(1, Math.ceil(edgeList.length / 4000));
    const worldToNormalized = (world) => (bounds === null ? null : {
      x: (world.x - bounds.minX) / Math.max(1, bounds.maxX - bounds.minX),
      y: (world.y - bounds.minY) / Math.max(1, bounds.maxY - bounds.minY),
    });
    ctx.lineWidth = 1;
    for (let index = 0; index < edgeList.length; index += stride) {
      const edge = edgeList[index];
      const from = layout?.positions instanceof Map ? layout.positions.get(firstString(edge.from)) : undefined;
      const to = layout?.positions instanceof Map ? layout.positions.get(firstString(edge.to)) : undefined;
      if (from === undefined || to === undefined) continue;
      const a = worldToNormalized(from); const b = worldToNormalized(to);
      if (a === null || b === null) continue;
      const pa = project({ ...a, z: 1 }); const pb = project({ ...b, z: 1 });
      if (!pa.visible || !pb.visible) continue;
      const selectedEdge = selectedIds instanceof Set && (selectedIds.has(firstString(edge.from)) || selectedIds.has(firstString(edge.to)));
      ctx.strokeStyle = selectedEdge ? 'rgba(74,163,255,0.95)' : 'rgba(148,163,184,0.4)';
      ctx.lineWidth = selectedEdge ? 3 : 2;
      ctx.beginPath?.();
      ctx.moveTo?.(pa.x, pa.y);
      ctx.lineTo?.(pb.x, pb.y);
      ctx.stroke?.();
    }

    // Objects, near last.
    const projected = [];
    const sorted = [...pointsRef.current].sort((left, right) => project(right).depth - project(left).depth);
    for (const point of sorted) {
      const at = project(point);
      if (!at.visible) continue;
      const record = { ...point, sx: at.x, sy: at.y, depth: at.depth, pickWidth: 16, pickHeight: 14 };
      projected.push(record);
      const active = focusPlane === null || focusPlane === point.z;
      ctx.globalAlpha = active ? 1 : 0.22;
      if (point.kind === 'node') {
        const selected = selectedIds instanceof Set && selectedIds.has(point.nodeId);
        const perspective = Math.min(width, height) * 0.62 * 3 / Math.max(NEAR, at.depth);
        const cardWidth = Math.max(2, cardSize.width * 1.6 * perspective);
        const cardHeight = Math.max(2, cardSize.height * 1.2 * perspective);
        if (at.x + cardWidth < 0 || at.x - cardWidth > width || at.y + cardHeight < 0 || at.y - cardHeight > height) {
          ctx.globalAlpha = 1;
          continue;
        }
        // Brick thickness: offset the back face by a screen-space amount along the
        // projected depth axis, so the slab reads clearly at any zoom level.
        record.pickWidth = Math.max(6, cardWidth);
        record.pickHeight = Math.max(6, cardHeight);
        const left = at.x - cardWidth / 2;
        const top = at.y - cardHeight / 2;
        const brick = Math.max(5, Math.min(20, cardHeight * 0.6));
        // depthDir points toward the camera; the back face goes the other way.
        const backLeft = left - depthDir.x * brick;
        const backTop = top - depthDir.y * brick;
        const backRight = backLeft + cardWidth;
        const backBottom = backTop + cardHeight;
        const back = [
          { x: backLeft, y: backTop }, { x: backRight, y: backTop },
          { x: backRight, y: backBottom }, { x: backLeft, y: backBottom },
        ];
        const front = [
          { x: left, y: top }, { x: left + cardWidth, y: top },
          { x: left + cardWidth, y: top + cardHeight }, { x: left, y: top + cardHeight },
        ];
        const shade = palette.cardAlt;
        ctx.fillStyle = shade;
        ctx.fillRect?.(backLeft, backTop, cardWidth, cardHeight);
        const side = (a, b, c, d) => {
          ctx.beginPath?.();
          ctx.moveTo?.(a.x, a.y); ctx.lineTo?.(b.x, b.y); ctx.lineTo?.(c.x, c.y); ctx.lineTo?.(d.x, d.y);
          ctx.closePath?.();
          ctx.fillStyle = shade;
          ctx.fill?.();
          ctx.strokeStyle = palette.border;
          ctx.lineWidth = 0.5;
          ctx.stroke?.();
        };
        side(front[0], front[1], back[1], back[0]);
        side(front[1], front[2], back[2], back[1]);
        side(front[2], front[3], back[3], back[2]);
        side(front[3], front[0], back[0], back[3]);
        // Same language as the 2D canvas: card background, status stripe on the
        // left edge, accent ring when selected, title only when it fits.
        ctx.fillStyle = palette.card;
        ctx.fillRect?.(left, top, cardWidth, cardHeight);
        ctx.fillStyle = DAG_STATUS_COLOR[point.status] ?? '#8a93a6';
        ctx.fillRect?.(left, top, Math.max(1.2, cardWidth * 0.09), cardHeight);
        if (selected) {
          ctx.strokeStyle = palette.accent ?? '#4aa3ff';
          ctx.lineWidth = 1.5;
          ctx.strokeRect?.(left - 1, top - 1, cardWidth + 2, cardHeight + 2);
        } else {
          ctx.strokeStyle = palette.border;
          ctx.lineWidth = 0.5;
          ctx.strokeRect?.(left, top, cardWidth, cardHeight);
        }
        if (cardWidth > 42 && cardHeight >= 10) {
          ctx.fillStyle = palette.text ?? '#dbe4ee';
          ctx.font = '10px sans-serif';
          ctx.fillText?.(String(point.label ?? '').slice(0, Math.max(4, Math.floor(cardWidth / 6))), left + Math.max(3, cardWidth * 0.09) + 3, at.y + 3);
        }
      } else {
        const color = point.kind === 'question' ? '#10b981' : point.kind === 'family' ? '#8b5cf6' : '#f59e0b';
        ctx.fillStyle = color;
        ctx.fillRect?.(at.x - 4, at.y - 4, 8, 8);
        if (focusPlane === point.z || point.kind === 'question') {
          ctx.fillStyle = '#e2ecf5';
          ctx.font = '10px sans-serif';
          ctx.fillText?.(String(point.label).slice(0, 16), at.x + 8, at.y + 3);
        }
      }
      ctx.globalAlpha = 1;
    }
    projectedRef.current = projected;
    canvas.dataset.refLines = String(referenceCount);
    let questionsOutside = 0;
    for (const point of pointsRef.current) {
      if (point.kind !== 'question') continue;
      const plane = planesRef.current.find((candidate) => candidate.kind === 'question' && candidate.level === point.level);
      if (plane === undefined) continue;
      if (Math.abs(point.x - plane.at.x) > plane.halfX + 1e-6 || Math.abs(point.y - plane.at.y) > plane.halfY + 1e-6) questionsOutside += 1;
    }
    canvas.dataset.questionOutside = String(questionsOutside);
    canvas.dataset.planes = planesRef.current.map((plane) => plane.kind + ':' + plane.z.toFixed(2)).join('|');
    ctx.fillStyle = '#94a3b8';
    ctx.font = '10px sans-serif';
    ctx.fillText?.(t('ws.planes.controls3d'), 10, height - 10);
  }, [size, t, focusPlane, selectedIds, frame, edges]);

  const onPointerDown = (event) => {
    const button = event.button ?? 0;
    if (button !== 0) return;
    // Left drag is the only rotation gesture.
    const cam = targetRef.current;
    beginLook();
    dragRef.current = {
      mode: 'orbit',
      x: event.clientX ?? 0,
      y: event.clientY ?? 0,
      yaw: cam.yaw,
      tilt: cam.tilt,
      moved: 0,
    };
    ensureLoop();
    try { event.currentTarget.setPointerCapture?.(event.pointerId); } catch { /* best effort */ }
  };
  const paintPointOf = (event) => {
    const rect = canvasRef.current?.getBoundingClientRect?.() ?? { left: 0, top: 0, width: 0, height: 0 };
    const cssWidth = Math.max(1, rect.width || size.width || 1);
    const cssHeight = Math.max(1, rect.height || size.height || 1);
    return {
      x: ((event.clientX ?? 0) - rect.left) * (size.width > 0 ? size.width / cssWidth : 1),
      y: ((event.clientY ?? 0) - rect.top) * (size.height > 0 ? size.height / cssHeight : 1),
    };
  };
  const updateHoverCursor = (event) => {
    const canvas = canvasRef.current;
    if (canvas === null) return;
    const at = paintPointOf(event);
    const hit = pick3DTarget(projectedRef.current, at.x, at.y);
    canvas.style.cursor = hit === null ? 'grab' : 'pointer';
  };
  const onPointerMove = (event) => {
    const drag = dragRef.current;
    if (drag === null) { updateHoverCursor(event); return; }
    const canvas = canvasRef.current;
    if (canvas !== null) canvas.style.cursor = 'grabbing';
    const dx = (event.clientX ?? 0) - drag.x;
    const dy = (event.clientY ?? 0) - drag.y;
    drag.moved = Math.max(drag.moved, Math.abs(dx) + Math.abs(dy));
    applyLook(drag.yaw + dx * 0.006, drag.tilt - dy * 0.004);
  };
  const onPointerUp = (event) => {
    const drag = dragRef.current;
    dragRef.current = null;
    lookActiveRef.current = false;
    orbitSessionRef.current = null;
    if (canvasRef.current !== null) canvasRef.current.style.cursor = 'grab';
    // Keep the look session alive until the damped orientation settles, otherwise the
    // camera would drift while the last frames play out after the button is released.
    if (drag === null || drag.moved > 6 || drag.mode !== 'orbit') return;
    const rect = canvasRef.current?.getBoundingClientRect?.() ?? hostRef.current?.getBoundingClientRect?.() ?? { left: 0, top: 0 };
    // Map CSS pixels back into the painting coordinate space if the canvas is scaled.
    const cssWidth = Math.max(1, rect.width || size.width || 1);
    const cssHeight = Math.max(1, rect.height || size.height || 1);
    const scaleX = size.width > 0 ? size.width / cssWidth : 1;
    const scaleY = size.height > 0 ? size.height / cssHeight : 1;
    const x = ((event.clientX ?? 0) - rect.left) * scaleX;
    const y = ((event.clientY ?? 0) - rect.top) * scaleY;
    const best = pick3DTarget(projectedRef.current, x, y);
    if (best === null) return;
    if (best.kind === 'node') onSelectNodes([best.nodeId]);
    else if (best.kind === 'question') onOpenThread(best.question);
    else if (best.kind === 'family') onSelectMembers(best.ids);
    else if (best.kind === 'commit') onSelectNodes(best.ids);
  };
  const onWheel = (event) => {
    event.preventDefault?.();
    const rect = hostRef.current?.getBoundingClientRect?.() ?? { left: 0, top: 0 };
    const mx = (event.clientX ?? 0) - rect.left;
    const my = (event.clientY ?? 0) - rect.top;
    const cam = cameraRef.current;
    // Wheel moves the camera forward/back; the perspective divide does the zoom.
    cam.dist += (event.deltaY ?? 0) * 0.004;
    targetRef.current.dist = cam.dist;
    void mx; void my;
    force();
  };
  React.useEffect(() => {
    const isTyping = (target) => target && typeof target.closest === 'function'
      && target.closest('input, textarea, select, [contenteditable="true"]') !== null;
    const onKeyDown = (event) => {
      if (isTyping(event.target)) return;
      const key = String(event.key).toLowerCase();
      if (!['w', 'a', 's', 'd'].includes(key)) return;
      event.preventDefault?.();
      keysRef.current.add(key);
      if (keyTimesRef.current[key] === undefined) keyTimesRef.current[key] = typeof performance !== 'undefined' ? performance.now() : Date.now();
      force();
      ensureLoop();
    };
    const onKeyUp = (event) => {
      const key = String(event.key).toLowerCase();
      keysRef.current.delete(key);
      delete keyTimesRef.current[key];
      holdFramesRef.current[key] = 0;
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [ensureLoop]);
  return h('div', {
    className: 'rl-space3d',
    ref: hostRef,
    'data-testid': 'space-planes',
    'data-frame': String(frame),
    'data-yaw': cameraRef.current.yaw.toFixed(4),
    'data-tilt': cameraRef.current.tilt.toFixed(4),
    'data-dist': cameraRef.current.dist.toFixed(4),
    'data-lookmode': lookModeRef.current,
    'data-viewport': size.width.toFixed(0) + ',' + size.height.toFixed(0),
    'data-camera': (() => { const p = cameraPosition(cameraRef.current); return [p.x, p.y, p.z].map((v) => v.toFixed(3)).join(','); })(),
    'data-center': [cameraRef.current.cx, cameraRef.current.cy, cameraRef.current.cz].map((value) => value.toFixed(3)).join(','),
    'data-speed': speedRef.current.toFixed(0),
  },
    h('div', { className: 'rl-space3d-tools' },
      h(LabButton, { label: t('ws.planes.front'), variant: 'ghost', onClick: () => { applyLook(0, 0.02); } }),
      h(LabButton, { label: t('ws.planes.reset'), variant: 'ghost', onClick: () => {
        cameraRef.current = { ...HOME_CAMERA };
        targetRef.current = { ...HOME_CAMERA };
        orbitSessionRef.current = null;
        setFocusPlane(null);
        force();
      } })),
    h('canvas', {
      ref: canvasRef,
      className: 'rl-space3d-canvas',
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onWheel,
      onPointerLeave: () => { if (canvasRef.current !== null) canvasRef.current.style.cursor = 'grab'; },
      onContextMenu: (event) => event?.preventDefault?.(),
    }));
}

/** Code layer: a branch graph of the commits used by the DAG. */
function GitGraphLayer({ commits, t, onSelectNodes, onOpenCommit }) {
  const hostRef = React.useRef(null);
  const canvasRef = React.useRef(null);
  const size = useElementSize(hostRef);
  const layoutRef = React.useRef([]);
  React.useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null) return;
    const width = Math.max(1, size.width);
    const height = Math.max(1, size.height);
    canvas.width = Math.max(1, Math.round(width * (window.devicePixelRatio || 1)));
    canvas.height = Math.max(1, Math.round(height * (window.devicePixelRatio || 1)));
    const ctx = canvas.getContext?.('2d');
    if (!ctx) return;
    ctx.setTransform?.(window.devicePixelRatio || 1, 0, 0, window.devicePixelRatio || 1, 0, 0);
    const palette = dagTheme();
    const rows = asArray(commits);
    const laneCount = Math.max(1, Math.min(4, Math.ceil(Math.sqrt(Math.max(1, rows.length)))));
    const top = 28; const step = Math.max(34, Math.min(64, (height - 40) / Math.max(1, rows.length)));
    const colGap = (width - 80) / laneCount;
    const posOf = (index) => ({
      x: 40 + ((index % laneCount) + 0.5) * colGap,
      y: top + index * step,
    });
    ctx.clearRect?.(0, 0, width, height);
    ctx.strokeStyle = palette.edge;
    ctx.lineWidth = 2;
    for (let lane = 0; lane < laneCount; lane += 1) {
      const x = 40 + (lane + 0.5) * colGap;
      ctx.beginPath?.(); ctx.moveTo?.(x, top - 10); ctx.lineTo?.(x, top + Math.max(1, rows.length - 1) * step + 10); ctx.stroke?.();
    }
    layoutRef.current = rows.map((entry, index) => {
      const at = posOf(index);
      const previous = index > 0 ? posOf(index - 1) : null;
      if (previous !== null) {
        ctx.strokeStyle = palette.edgeActive;
        ctx.lineWidth = 1;
        ctx.beginPath?.(); ctx.moveTo?.(previous.x, previous.y); ctx.lineTo?.(at.x, at.y); ctx.stroke?.();
      }
      ctx.fillStyle = palette.accent;
      ctx.beginPath?.(); ctx.arc?.(at.x, at.y, 5, 0, Math.PI * 2); ctx.fill?.();
      ctx.fillStyle = palette.text;
      ctx.font = '11px sans-serif';
      ctx.fillText?.(String(entry.commit).slice(0, 8) + ' · ' + String(asArray(entry.nodes).length), at.x + 10, at.y + 4);
      return { entry, x: at.x, y: at.y };
    });
    canvas.dataset.gitCommits = String(rows.length);
    canvas.dataset.gitLanes = String(laneCount);
  }, [commits, size, t]);
  const pointOf = (event) => {
    const rect = canvasRef.current?.getBoundingClientRect?.() ?? { left: 0, top: 0 };
    return { x: (event.clientX ?? 0) - rect.left, y: (event.clientY ?? 0) - rect.top };
  };
  const hit = (event) => {
    const at = pointOf(event);
    return layoutRef.current.find((entry) => Math.hypot(entry.x - at.x, entry.y - at.y) <= 12) ?? null;
  };
  return h('div', { className: 'rl-layer-canvas', ref: hostRef, 'data-testid': 'git-graph' },
    h('canvas', {
      ref: canvasRef,
      className: 'rl-layer-canvas-surface',
      onPointerMove: (event) => { if (canvasRef.current !== null) canvasRef.current.style.cursor = hit(event) === null ? 'default' : 'pointer'; },
      onClick: (event) => { const found = hit(event); if (found !== null && typeof onSelectNodes === 'function') onSelectNodes(asArray(found.entry.nodes)); },
      onDoubleClick: (event) => { const found = hit(event); if (found !== null && typeof onOpenCommit === 'function') onOpenCommit(found.entry); },
    }));
}

/** Every DAG node inside a cluster subtree (for "show in DAG"). */
function clusterSubtreeMemberNodes(collections, clusterId) {
  const tree = clusterLevels(collections);
  const seen = new Set();
  const out = [];
  const walk = (id) => {
    if (seen.has(id)) return;
    seen.add(id);
    const row = tree.byId.get(id);
    if (row === undefined) return;
    for (const member of asArray(row.members)) {
      if (firstString(member.type) === 'node') out.push(firstString(member.id));
    }
    for (const child of asArray(tree.childrenOf.get(id))) walk(child);
  };
  walk(firstString(clusterId));
  return [...new Set(out)];
}

/** Anchors for a meta-question over several conversations. */
function multiQuestionAnchors(questions, refs, fallbackNodeIds) {
  const byId = new Map(asArray(questions).map((row) => [firstString(row.id), row]));
  const nodeIds = new Set(asArray(fallbackNodeIds).map((id) => firstString(id)).filter((id) => id !== ''));
  const clusterIds = new Set();
  for (const ref of asArray(refs)) {
    const row = byId.get(firstString(ref));
    if (row === undefined) continue;
    for (const nodeId of asArray(asObject(row.anchors).nodes)) nodeIds.add(firstString(nodeId));
    for (const clusterId of asArray(asObject(row.anchors).clusters)) clusterIds.add(firstString(clusterId));
  }
  return { nodeIds: [...nodeIds], clusterIds: [...clusterIds] };
}

/** Every DAG node anchored by a question subtree (for "show in DAG"). */
function questionSubtreeAnchorNodes(questions, questionId) {
  const tree = questionTree(questions);
  const seen = new Set();
  const out = [];
  const walk = (id) => {
    if (seen.has(id)) return;
    seen.add(id);
    const row = tree.byId.get(id);
    if (row === undefined) return;
    for (const node of asArray(asObject(row.anchors).nodes)) out.push(firstString(node));
    for (const child of asArray(tree.childrenOf.get(id))) walk(child);
  };
  walk(firstString(questionId));
  return [...new Set(out)];
}

/** Collapsible directory tree for the layer stack (clusters, conversations). */
function LayerRail({ layer, familyPath, questionPath, collections, questions, highlightIds, view, t, onLayer, onPick, onTreeMenu, onCopyId, onViewChange }) {
  const [collapsed, setCollapsed] = React.useState(() => new Set());
  const [copiedId, setCopiedId] = React.useState(null);
  const copyId = (id) => {
    if (typeof onCopyId === 'function') onCopyId(id);
    setCopiedId(id);
    setTimeout(() => setCopiedId((current) => (current === id ? null : current)), 1200);
  };
  const familyTree = clusterLevels(collections);
  const inquiryTree = questionTree(questions);
  const familyDepth = asArray(familyPath).length;
  const inquiryDepth = asArray(questionPath).length;
  const toggle = (key) => setCollapsed((previous) => {
    const next = new Set(previous);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });
  const treeRow = (kind, id, depth, label, options) => {
    const key = kind + ':' + id;
    const kids = options.kids;
    const isCollapsed = collapsed.has(key);
    const active = options.active === true;
    const highlighted = options.highlighted === true;
    return [
      h('div', {
        key: 'rail-node-' + key,
        className: 'rl-rail-node',
        style: { paddingLeft: String(4 + depth * 10) + 'px' },
      },
        h('button', {
          type: 'button',
          className: 'rl-rail-chevron',
          'aria-label': isCollapsed ? t('ws.planes.expand') : t('ws.planes.collapse'),
          'data-testid': 'rail-toggle-' + kind + '-' + id,
          disabled: kids.length === 0,
          onClick: () => toggle(key),
        }, kids.length === 0 ? '' : (isCollapsed ? '▸' : '▾')),
        h('button', {
          type: 'button',
          className: 'rl-rail-tree' + (active ? ' is-active' : '') + (highlighted ? ' is-highlight' : ''),
          title: label + ' · ' + id,
          'data-testid': 'rail-' + (kind === 'family' ? 'cluster' : 'question') + '-' + id,
          onClick: () => onPick(kind, id),
          onContextMenu: (event) => {
            event.preventDefault?.();
            if (kids.length > 0 && typeof onTreeMenu === 'function') onTreeMenu(kind, id, event.clientX ?? 0, event.clientY ?? 0);
          },
        }, h('span', { className: 'rl-rail-tree-name' }, label),
          h('button', {
            type: 'button',
            className: 'rl-rail-tree-id',
            title: t('ws.planes.copyId'),
            'data-testid': 'rail-copy-' + id,
            onClick: () => copyId(id),
          }, copiedId === id ? t('ws.planes.copiedId') : id))),
      ...(isCollapsed ? [] : kids.flatMap((childId) => renderNode(kind, childId, depth + 1))),
    ];
  };
  const renderNode = (kind, id, depth) => {
    if (kind === 'family') {
      const row = familyTree.byId.get(firstString(id));
      if (row === undefined) return [];
      const kids = asArray(familyTree.childrenOf.get(firstString(id)));
      const active = layer === 'family' && familyDepth > 0 && firstString(familyPath[familyDepth - 1]) === firstString(id);
      const highlighted = highlightIds instanceof Set && highlightIds.has(firstString(id));
      return treeRow('family', firstString(id), depth, String(row.name ?? id), { kids, active, highlighted });
    }
    const row = inquiryTree.byId.get(firstString(id));
    if (row === undefined) return [];
    const kids = asArray(inquiryTree.childrenOf.get(firstString(id)));
    const active = layer === 'inquiry' && inquiryDepth > 0 && firstString(questionPath[inquiryDepth - 1]) === firstString(id);
    return treeRow('inquiry', firstString(id), depth, String(row.text ?? id).slice(0, 20), { kids, active, highlighted: false });
  };
  return h('aside', { className: 'rl-layer-rail', 'data-testid': 'layer-rail' },
    h('div', { className: 'rl-rail-group' },
      h('div', { className: 'rl-rail-group-title' }, t('ws.planes.layerStack')),
      h('button', { type: 'button', className: 'rl-rail-item' + (layer === 'code' ? ' is-active' : ''), 'data-testid': 'rail-code', onClick: () => onLayer('code') },
        h('span', { className: 'rl-rail-item-label' }, t('ws.planes.gitLayer'))),
      h('button', { type: 'button', className: 'rl-rail-item' + (layer === 'records' ? ' is-active' : ''), 'data-testid': 'rail-records', onClick: () => onLayer('records') },
        h('span', { className: 'rl-rail-item-label' }, t('ws.planes.dagLayer'))),
      h('button', { type: 'button', className: 'rl-rail-item' + (layer === 'family' ? ' is-active' : ''), 'data-testid': 'rail-family', onClick: () => onLayer('family') },
        h('span', { className: 'rl-rail-item-label' }, t('ws.planes.clusterLayer'))),
      ...asArray(familyTree.roots).flatMap((id) => renderNode('family', id, 1)),
      h('button', { type: 'button', className: 'rl-rail-item' + (layer === 'inquiry' ? ' is-active' : ''), 'data-testid': 'rail-inquiry', onClick: () => onLayer('inquiry') },
        h('span', { className: 'rl-rail-item-label' }, t('ws.planes.inquiryLayer'))),
      ...asArray(inquiryTree.roots).flatMap((id) => renderNode('inquiry', id, 1))),
    h('div', { className: 'rl-rail-views' },
      [['tabs', 'ws.planes.modeTabs'], ['stacked', 'ws.planes.modeStacked'], ['overlay', 'ws.planes.modeOverlay'], ['space', 'ws.planes.mode3d']].map(([id, label]) => h('button', {
        key: 'rv-' + id,
        type: 'button',
        className: 'rl-rail-view' + (view === id ? ' is-active' : ''),
        'data-testid': 'view-' + id,
        onClick: () => onViewChange(id),
      }, t(label)))));
}

/** Double-clicking a cluster: child level when it has children, else the DAG. */
function clusterDrillTarget(collections, clusterId) {
  const tree = clusterLevels(collections);
  const id = firstString(clusterId);
  const children = asArray(tree.childrenOf.get(id));
  if (children.length > 0) {
    return { kind: 'level', path: [...asArray(tree.ancestors.get(id)), id] };
  }
  const members = asArray(tree.byId.get(id)?.members)
    .filter((member) => firstString(member.type) === 'node')
    .map((member) => firstString(member.id));
  return { kind: 'dag', members };
}

/** What a cluster path shows: child clusters, or the members of a leaf cluster. */
function clusterLevelView(collections, path) {
  const tree = clusterLevels(collections);
  const ids = asArray(path).map((id) => firstString(id)).filter((id) => id !== '');
  if (ids.length === 0) return { clusters: tree.roots, members: [] };
  const last = ids[ids.length - 1];
  const children = asArray(tree.childrenOf.get(last));
  if (children.length > 0) return { clusters: children, members: [] };
  const members = asArray(tree.byId.get(last)?.members)
    .filter((member) => firstString(member.type) === 'node')
    .map((member) => firstString(member.id));
  return { clusters: [], members };
}

/** Depth and ancestor path of every cluster (roots are level 0). */
function clusterLevels(collections) {
  const { byId, childrenOf, roots } = clusterTree(collections);
  const depth = new Map();
  const ancestors = new Map();
  const walk = (id, depthValue, path) => {
    depth.set(id, depthValue);
    ancestors.set(id, path);
    for (const child of asArray(childrenOf.get(id))) walk(child, depthValue + 1, [...path, id]);
  };
  for (const root of roots) walk(root, 0, []);
  return { byId, childrenOf, roots, depth, ancestors };
}

/** Where a terminal conversation node leads: its anchors and their owning cluster. */
function terminalJumpTarget(row, collections) {
  const anchors = asArray(asObject(row?.anchors).nodes).map((anchor) => firstString(anchor)).filter((anchor) => anchor !== '');
  const owners = asArray(collections).filter((collection) => asArray(collection.members)
    .some((member) => firstString(member.type) === 'node' && anchors.includes(firstString(member.id))))
    .map((collection) => firstString(collection.id));
  const levels = clusterLevels(collections);
  const deepest = owners.reduce((max, id) => Math.max(max, levels.depth.get(id) ?? 0), -1);
  const atLevel = owners.filter((id) => (levels.depth.get(id) ?? 0) === deepest);
  return { anchors, ownerIds: owners, level: deepest, levelOwners: atLevel, ancestors: atLevel.length > 0 ? asArray(levels.ancestors.get(atLevel[0])) : [] };
}

/** Cluster hierarchy: parent membership rows define the nesting. */
function clusterTree(collections) {
  const rows = asArray(collections);
  const byId = new Map(rows.map((row) => [firstString(row.id), row]));
  const childrenOf = new Map();
  const isChild = new Set();
  for (const row of rows) {
    for (const member of asArray(row.members)) {
      if (firstString(member.type) !== 'collection') continue;
      const childId = firstString(member.id);
      if (!byId.has(childId)) continue;
      const parentId = firstString(row.id);
      isChild.add(childId);
      const list = childrenOf.get(parentId) ?? [];
      list.push(childId);
      childrenOf.set(parentId, list);
    }
  }
  return { byId, childrenOf, roots: rows.filter((row) => !isChild.has(firstString(row.id))).map((row) => firstString(row.id)) };
}

/** Question hierarchy: anchors.refs point from a follow-up to its parent. */
function questionTree(questions) {
  // Hierarchy is derived from anchors.refs — the single source of truth. Stored data
  // can still be messy (older clients wrote multi-parent refs, cycles or dangling
  // ids), so the tree is cleaned deterministically:
  //   - duplicate ids collapse to the first row;
  //   - refs to missing questions and self-refs are ignored;
  //   - a question with several valid parents attaches to its first parent once
  //     (never duplicated in the tree);
  //   - primary-parent cycles break by promoting the nodes to roots.
  const rows = [];
  const byId = new Map();
  for (const row of asArray(questions)) {
    const id = firstString(row.id);
    if (id === '' || byId.has(id)) continue;
    byId.set(id, row);
    rows.push(row);
  }
  const primaryParent = new Map();
  const childrenOf = new Map();
  for (const row of rows) {
    const id = firstString(row.id);
    const refs = asArray(asObject(row.anchors).refs)
      .map((ref) => firstString(ref))
      .filter((ref) => ref !== '' && ref !== id && byId.has(ref));
    if (refs.length === 0) continue;
    const parent = refs[0];
    primaryParent.set(id, parent);
    const list = childrenOf.get(parent) ?? [];
    list.push(id);
    childrenOf.set(parent, list);
  }
  // Break cycles in the primary-parent links.
  for (const row of rows) {
    const id = firstString(row.id);
    const path = [];
    const seen = new Set();
    let cursor = id;
    while (cursor !== undefined && !seen.has(cursor)) {
      seen.add(cursor);
      path.push(cursor);
      cursor = primaryParent.get(cursor);
    }
    if (cursor !== undefined && path.includes(cursor)) {
      for (const nodeId of path.slice(path.indexOf(cursor))) {
        const parent = primaryParent.get(nodeId);
        if (parent !== undefined) {
          primaryParent.delete(nodeId);
          childrenOf.set(parent, asArray(childrenOf.get(parent)).filter((childId) => childId !== nodeId));
        }
      }
    }
  }
  const roots = rows.map((row) => firstString(row.id)).filter((id) => !primaryParent.has(id));
  const ancestors = new Map();
  const visited = new Set();
  const walk = (id, path) => {
    if (visited.has(id)) return;
    visited.add(id);
    ancestors.set(id, path);
    for (const child of asArray(childrenOf.get(id))) walk(child, [...path, id]);
  };
  for (const root of roots) walk(root, []);
  return { byId, childrenOf, roots, ancestors };
}

/**
 * Generic layer canvas: one layer of the stack (clusters or questions), with
 * double-click drill-down, a fitted viewport, dimmed context and marquee selection.
 */
function LayerCanvas({ kind, items, children, parentItems, focusId, highlightIds, t, onFocus, onSelect, onContext, onOpen }) {
  const hostRef = React.useRef(null);
  const canvasRef = React.useRef(null);
  const size = useElementSize(hostRef);
  const dragRef = React.useRef(null);
  const [, force] = React.useReducer((value) => value + 1, 0);
  const [hoverId, setHoverId] = React.useState(null);
  const [marquee, setMarquee] = React.useState(null);
  const [selected, setSelected] = React.useState(() => new Set());
  const layoutRef = React.useRef({ items: [], byId: new Map(), scale: 1, offsetX: 0, offsetY: 0 });

  React.useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null) return;
    const width = Math.max(1, size.width);
    const height = Math.max(1, size.height);
    canvas.width = Math.max(1, Math.round(width * (window.devicePixelRatio || 1)));
    canvas.height = Math.max(1, Math.round(height * (window.devicePixelRatio || 1)));
    const ctx = canvas.getContext?.('2d');
    if (!ctx) return;
    ctx.setTransform?.(window.devicePixelRatio || 1, 0, 0, window.devicePixelRatio || 1, 0, 0);
    const palette = dagTheme();
    const current = asArray(items);
    const kids = asArray(children);
    const source = kids.length > 0 ? kids : current;
    const columns = Math.max(1, Math.ceil(Math.sqrt(source.length)));
    const rows = Math.max(1, Math.ceil(source.length / columns));
    const cellW = 200; const cellH = 76;
    const worldW = columns * cellW; const worldH = rows * cellH;
    const scale = Math.max(0.2, Math.min((width - 40) / worldW, (height - 40) / worldH));
    const offsetX = (width - worldW * scale) / 2;
    const offsetY = (height - worldH * scale) / 2;
    const posOf = (index) => ({
      x: offsetX + ((index % columns) + 0.5) * cellW * scale,
      y: offsetY + (Math.floor(index / columns) + 0.5) * cellH * scale,
    });
    const byId = new Map();
    // Keep the previous level as a faint background, so drilling still shows where
    // the current level came from.
    asArray(parentItems).forEach((item, index) => {
      const px = 18 + index * 34; const py = 14;
      ctx.globalAlpha = 0.12;
      ctx.fillStyle = palette.cardAlt;
      ctx.fillRect?.(px, py, 30, 9);
      ctx.globalAlpha = 1;
    });
    const highlights = highlightIds instanceof Set ? highlightIds : new Set(asArray(highlightIds));
    const drawCard = (item, x, y, alpha, primary, highlighted) => {
      const w = 168 * scale; const h = 52 * scale;
      ctx.globalAlpha = alpha;
      ctx.fillStyle = primary ? palette.cardAlt : palette.card;
      ctx.fillRect?.(x - w / 2, y - h / 2, w, h);
      ctx.strokeStyle = (primary || highlighted) ? palette.accent : palette.border;
      ctx.lineWidth = highlighted ? 2.4 : (primary ? 1.4 : 0.7);
      ctx.strokeRect?.(x - w / 2, y - h / 2, w, h);
      ctx.fillStyle = palette.text;
      const labelSize = Math.max(9, Math.min(13, 11 * Math.max(0.7, scale)));
      ctx.font = labelSize + 'px sans-serif';
      const label = String(item.label ?? '').slice(0, 22);
      ctx.fillText?.(label, x - w / 2 + 6, h > 26 ? y - 2 : y + 4);
      // Observability: every layer node shows its stable id.
      if (h >= 10) {
        const rawId = String(item.id ?? '');
        const shownId = rawId.startsWith('node:') ? rawId.slice(5) : rawId;
        ctx.fillStyle = palette.muted ?? '#9aa0a6';
        ctx.font = Math.max(7, Math.min(10, 9 * Math.max(0.7, scale))) + 'px monospace';
        ctx.fillText?.(shownId.slice(0, 26), x - w / 2 + 6, y + 12);
      }
      ctx.globalAlpha = 1;
      byId.set(String(item.id), { item, x, y, w, h, alpha });
    };
    ctx.clearRect?.(0, 0, width, height);
    if (kids.length > 0) {
      // Drilled view: the children are the focus, everything else is context.
      current.forEach((item, index) => {
        if (String(item.id) === String(focusId)) return;
        const at = posOf(index);
        drawCard(item, at.x, at.y, 0.22, false);
      });
      kids.forEach((item) => {
        const position = posOf(kids.indexOf(item));
        drawCard(item, position.x, position.y, 1, true, highlights.has(String(item.id)));
      });
    } else {
      source.forEach((item, index) => {
        const at = posOf(index);
        const isFocus = focusId !== null && String(item.id) === String(focusId);
        drawCard(item, at.x, at.y, 1, isFocus, highlights.has(String(item.id)));
      });
    }
    if (marquee !== null) {
      ctx.strokeStyle = palette.accent;
      ctx.lineWidth = 1;
      ctx.strokeRect?.(Math.min(marquee.x1, marquee.x2), Math.min(marquee.y1, marquee.y2),
        Math.abs(marquee.x2 - marquee.x1), Math.abs(marquee.y2 - marquee.y1));
    }
    layoutRef.current = { byId, scale, offsetX, offsetY, columns, cellW, cellH };
    canvas.dataset.layerItems = String(kids.length > 0 ? kids.length : source.length);
    canvas.dataset.layerFocus = String(focusId ?? '');
    canvas.dataset.layerPositions = JSON.stringify([...byId.values()].map((entry) => ({ id: String(entry.item.id), x: Math.round(entry.x), y: Math.round(entry.y) })));
  }, [items, children, parentItems, focusId, highlightIds, size, t, marquee, hoverId]);

  const localPoint = (event) => {
    const rect = canvasRef.current?.getBoundingClientRect?.() ?? { left: 0, top: 0 };
    return { x: (event.clientX ?? 0) - rect.left, y: (event.clientY ?? 0) - rect.top };
  };
  const hitTest = (point) => {
    let best = null;
    for (const entry of layoutRef.current.byId.values()) {
      if (Math.abs(point.x - entry.x) <= entry.w / 2 + 2 && Math.abs(point.y - entry.y) <= entry.h / 2 + 2) best = entry;
    }
    return best;
  };
  const onPointerDown = (event) => {
    if ((event.button ?? 0) !== 0) return;
    const at = localPoint(event);
    const hit = hitTest(at);
    dragRef.current = { start: at, moved: 0, hit };
    try { event.currentTarget.setPointerCapture?.(event.pointerId); } catch { /* best effort */ }
  };
  const onPointerMove = (event) => {
    const at = localPoint(event);
    const drag = dragRef.current;
    if (drag === null) {
      const hit = hitTest(at);
      setHoverId(hit === null ? null : String(hit.item.id));
      if (canvasRef.current !== null) canvasRef.current.style.cursor = hit === null ? 'default' : 'pointer';
      return;
    }
    drag.moved = Math.max(drag.moved, Math.abs(at.x - drag.start.x) + Math.abs(at.y - drag.start.y));
    if (drag.moved > 3) setMarquee({ x1: drag.start.x, y1: drag.start.y, x2: at.x, y2: at.y });
  };
  const onPointerUp = (event) => {
    const at = localPoint(event);
    const drag = dragRef.current;
    dragRef.current = null;
    if (drag === null) return;
    if (drag.moved > 3) {
      const box = {
        x1: Math.min(drag.start.x, at.x), y1: Math.min(drag.start.y, at.y),
        x2: Math.max(drag.start.x, at.x), y2: Math.max(drag.start.y, at.y),
      };
      const ids = [];
      for (const entry of layoutRef.current.byId.values()) {
        if (entry.x >= box.x1 && entry.x <= box.x2 && entry.y >= box.y1 && entry.y <= box.y2) ids.push(String(entry.item.id));
      }
      setMarquee(null);
      setSelected(new Set(ids));
      if (typeof onSelect === 'function') onSelect(ids);
      return;
    }
    setMarquee(null);
    const hit = hitTest(at);
    if (hit === null) {
      setSelected(new Set());
      if (typeof onFocus === 'function') onFocus(null);
      return;
    }
    const id = String(hit.item.id);
    if (event?.shiftKey === true) {
      const next = new Set(selected);
      next.add(id);
      setSelected(next);
      if (typeof onSelect === 'function') onSelect([...next]);
    } else {
      setSelected(new Set([id]));
      if (typeof onSelect === 'function') onSelect([id]);
    }
  };
  return h('div', { className: 'rl-layer-canvas', ref: hostRef, 'data-testid': 'layer-canvas' },
    h('canvas', {
      ref: canvasRef,
      className: 'rl-layer-canvas-surface',
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerLeave: () => setHoverId(null),
      onDoubleClick: (event) => {
        const hit = hitTest(localPoint(event));
        if (hit !== null && typeof onFocus === 'function') onFocus(String(hit.item.id));
      },
      onContextMenu: (event) => {
        event.preventDefault?.();
        const hit = hitTest(localPoint(event));
        if (hit !== null && typeof onContext === 'function') onContext(String(hit.item.id), event.clientX ?? 0, event.clientY ?? 0);
      },
    }));
}

/** Family plane: nested collections as a tree (cluster of clusters). */
function FamilyPlane({ collections, nodes, t, selectedCount, onSelectMembers, onAddSelection, onCreateChild, onOpenList, drillIds, onDrill }) {
  const [collapsed, setCollapsed] = React.useState(() => new Set());
  const rows = asArray(collections);
  const byId = new Map(rows.map((row) => [firstString(row.id), row]));
  const childrenOf = new Map();
  const isChild = new Set();
  for (const row of rows) {
    for (const member of asArray(row.members)) {
      if (firstString(member.type) !== 'collection') continue;
      const parentId = firstString(member.id);
      if (!byId.has(parentId)) continue;
      isChild.add(parentId);
      const list = childrenOf.get(firstString(row.id)) ?? [];
      list.push(parentId);
      childrenOf.set(firstString(row.id), list);
    }
  }
  const roots = rows.filter((row) => !isChild.has(firstString(row.id)));
  const drill = asArray(drillIds).map((id) => firstString(id));
  const scope = drill.length === 0 ? roots : asArray(childrenOf.get(drill[drill.length - 1])).map((id) => byId.get(id)).filter(Boolean);
  const renderRow = (row, depth) => {
    const id = firstString(row.id);
    const kids = asArray(childrenOf.get(id));
    const isCollapsed = collapsed.has(id);
    return [
      h('div', { key: 'fam-' + id, className: 'rl-plane-row', style: { paddingLeft: String(8 + depth * 16) + 'px' } },
        h('button', {
          type: 'button',
          className: 'rl-plane-chevron',
          'aria-label': isCollapsed ? t('ws.planes.expand') : t('ws.planes.collapse'),
          onClick: () => setCollapsed((previous) => {
            const next = new Set(previous);
            if (next.has(id)) next.delete(id); else next.add(id);
            return next;
          }),
        }, kids.length === 0 ? '' : (isCollapsed ? '▸' : '▾')),
        h('span', { className: 'rl-plane-row-name' }, row.name),
        h('span', { className: 'rl-plane-row-meta' }, t('ws.planes.members', { nodes: row.nodeCount ?? 0, clusters: row.collectionCount ?? 0 })),
        h('span', { className: 'rl-plane-row-actions' },
          kids.length > 0 ? h(LabButton, { label: t('ws.planes.drillIn'), variant: 'primary', onClick: () => onDrill(id) }) : null,
          h(LabButton, { label: t('ws.planes.selectMembers'), variant: 'ghost', onClick: () => onSelectMembers(asArray(row.members).filter((member) => member.type === 'node').map((member) => ({ id: member.id }))) }),
          h(LabButton, { label: t('ws.planes.addSelection'), variant: 'ghost', disabled: selectedCount === 0, onClick: () => onAddSelection(id) }),
          h(LabButton, { label: t('ws.planes.child'), variant: 'ghost', disabled: selectedCount === 0, onClick: () => onCreateChild(id) }))),
    ];
  };
  return h('div', { className: 'rl-plane', 'data-testid': 'family-plane' },
    h('div', { className: 'rl-plane-head' },
      h('span', null, t('ws.planes.familyHint')),
      h(LabButton, { label: t('ws.planes.openList'), variant: 'ghost', onClick: onOpenList })),
    scope.length === 0
      ? h('p', { className: 'rl-hint' }, t('ws.planes.familyEmpty'))
      : scope.map((row) => h('div', { key: 'root-' + row.id }, renderRow(row, 0))));
}

/** Inquiry plane: questions as a DAG (roots + refs), with multi-select for meta-questions. */
function InquiryPlane({ questions, t, selectedQuestionIds, onToggleQuestion, onOpenThread, onCreateMeta, onGotoRecords, drillIds, onDrill }) {
  const rows = asArray(questions);
  const byId = new Map(rows.map((row) => [firstString(row.id), row]));
  // A question that references another is its *child*: q2 = "about q1" means
  // q1 -> q2. Build the tree that way round, otherwise the follow-up becomes the
  // root and the original question hangs under it.
  const referenced = new Set();
  const childrenOf = new Map();
  for (const row of rows) {
    const childId = firstString(row.id);
    for (const ref of asArray(asObject(row.anchors).refs)) {
      const parentId = firstString(ref);
      if (!byId.has(parentId)) continue;
      referenced.add(childId);
      const list = childrenOf.get(parentId) ?? [];
      list.push(childId);
      childrenOf.set(parentId, list);
    }
  }
  const roots = rows.filter((row) => !referenced.has(firstString(row.id)));
  const drill = asArray(drillIds).map((id) => firstString(id));
  const scope = drill.length === 0 ? roots : asArray(childrenOf.get(drill[drill.length - 1])).map((id) => byId.get(id)).filter(Boolean);
  const renderRow = (row, depth) => {
    const id = firstString(row.id);
    const anchors = asArray(asObject(row.anchors).nodes);
    const selected = selectedQuestionIds instanceof Set && selectedQuestionIds.has(id);
    return [
      h('div', { key: 'inq-' + id, className: 'rl-plane-row', style: { paddingLeft: String(8 + depth * 16) + 'px' } },
        h('input', { type: 'checkbox', checked: selected, 'aria-label': t('ws.planes.pickQuestion'), onChange: () => onToggleQuestion(id) }),
        h('span', { className: 'rl-chip rl-chip-mono' }, t('ws.questions.status.' + (row.status ?? 'open'))),
        h('button', { type: 'button', className: 'rl-plane-row-name', title: row.text, onClick: () => onOpenThread(row) }, row.text),
        h('button', {
          type: 'button',
          className: 'rl-link-btn',
          title: t('ws.planes.gotoRecords'),
          onClick: () => onGotoRecords(anchors),
        }, t('ws.planes.anchors', { count: anchors.length })),
        h('span', { className: 'rl-plane-row-meta' }, id),
        asArray(childrenOf.get(id)).length > 0
          ? h(LabButton, { label: t('ws.planes.drillIn'), variant: 'ghost', onClick: () => onDrill(id) })
          : null),
    ];
  };
  return h('div', { className: 'rl-plane', 'data-testid': 'inquiry-plane' },
    h('div', { className: 'rl-plane-head' },
      h('span', null, t('ws.planes.inquiryHint', { count: selectedQuestionIds instanceof Set ? selectedQuestionIds.size : 0 })),
      h(LabButton, { label: t('ws.planes.createMeta'), variant: 'primary', disabled: (selectedQuestionIds instanceof Set ? selectedQuestionIds.size : 0) === 0, onClick: onCreateMeta })),
    scope.length === 0
      ? h('p', { className: 'rl-hint' }, t('ws.planes.inquiryEmpty'))
      : scope.map((row) => h('div', { key: 'root-' + row.id }, renderRow(row, 0))));
}

/** Code plane: commits, with the records that used them. */
function CodePlane({ commits, t, onSelectNodes }) {
  const rows = asArray(commits);
  return h('div', { className: 'rl-plane', 'data-testid': 'code-plane' },
    h('div', { className: 'rl-plane-head' }, h('span', null, t('ws.planes.codeHint'))),
    rows.length === 0
      ? h('p', { className: 'rl-hint' }, t('ws.planes.codeEmpty'))
      : rows.map((entry) => h('div', { key: 'commit-' + entry.commit, className: 'rl-plane-row' },
          h('span', { className: 'rl-plane-row-name rl-mono' }, String(entry.commit).slice(0, 12)),
          h('span', { className: 'rl-plane-row-meta' }, t('ws.planes.commitNodes', { count: entry.nodes.length })),
          h('span', { className: 'rl-plane-row-meta' }, asArray(entry.statuses).map(([status, count]) => t('status.' + status) + ' ' + count).join(' · ')),
          h('span', { className: 'rl-plane-row-actions' },
            h(LabButton, { label: t('ws.planes.selectNodes'), variant: 'ghost', onClick: () => onSelectNodes(entry.nodes) })))));
}

/**
 * Selection workspace.
 *
 * The selected nodes live here, not in a one-line tray: every row can be focused
 * or dropped, and the same window can add matches from a query (by status/text/tag)
 * or run the batch actions (tag, ask, save view, favorite, copy, clear).
 */
function SelectionWindow({ geometry, zIndex, open, ids, nodes, locked, t, onFocusNode, onRemove, onAddMatch, onClear, onBatchTag, onAsk, onSaveView, onFavorite, onCopy, onRunQuery, onApplyQuery, onToggleLock, onGeometry, onRaise, onClose }) {
  if (open !== true) return null;
  const list = Array.from(ids ?? []);
  const byId = new Map(asArray(nodes).map((node) => [nodeIdOf(node), node]));
  const [status, setStatus] = React.useState('any');
  const [text, setText] = React.useState('');
  const [tag, setTag] = React.useState('');
  const [preview, setPreview] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const run = async () => {
    setBusy(true);
    setError('');
    try {
      const data = await onRunQuery({ status, text, tag });
      const next = { ids: asArray(asObject(data).ids), count: Number(asObject(data).count) || 0 };
      setPreview(next);
      return next;
    } catch (reason) {
      setError(describeError(reason, t));
      return null;
    } finally {
      setBusy(false);
    }
  };
  // Selecting matches also works without pressing 预览 first: the query runs and
  // applies in one click, which is the common path.
  const apply = async (mode) => {
    const current = preview ?? await run();
    if (current === null) return;
    onApplyQuery(current.ids, mode);
  };
  const body = h(
    'div',
    { className: 'rl-selection-window' },
    h('div', { className: 'rl-selection-head' },
      h('span', { className: 'rl-selection-count' }, t('ws.select.count', { count: list.length })),
      h(LabButton, { label: locked ? t('ws.select.unlock') : t('ws.select.lock'), variant: locked ? 'primary' : 'ghost', onClick: onToggleLock }),
      h('span', { className: 'rl-selection-actions' },
        h(LabButton, { label: t('ws.select.focus'), variant: 'ghost', onClick: () => { if (list.length > 0) onFocusNode(list[0]); } }),
        h(LabButton, { label: t('ws.select.tag'), variant: 'ghost', onClick: onBatchTag }),
        h(LabButton, { label: t('ws.select.ask'), variant: 'ghost', onClick: () => onAsk(list) }),
        h(LabButton, { label: t('ws.select.slice'), variant: 'ghost', onClick: onSaveView }),
        h(LabButton, { label: t('ws.select.favorite'), variant: 'ghost', onClick: onFavorite }),
        h(LabButton, { label: t('ws.select.copy'), variant: 'ghost', onClick: onCopy }))),
    h('div', { className: 'rl-selection-list rl-selection-list-tall' },
      list.length === 0 ? h('p', { className: 'rl-hint' }, t('ws.select.empty')) : null,
      list.map((id) => {
        const node = byId.get(id) ?? { id, title: id, status: 'planned' };
        return h('div', { key: 'selwin-' + id, className: 'rl-selection-row' },
          h(StatusDot, { status: nodeStatusOf(node) }),
          h('button', {
            type: 'button',
            className: 'rl-selection-title',
            title: nodeTitleOf(node, t),
            onClick: () => onFocusNode(id),
          }, nodeTitleOf(node, t)),
          h('span', { className: 'rl-selection-id' }, id),
          h('button', { type: 'button', className: 'rl-selection-remove', title: t('ws.select.removeOne'), onClick: () => onRemove(id) }, '×'));
      })),
    preview === null
      ? null
      : h('div', { className: 'rl-selection-matches' },
          h('div', { className: 'rl-selection-match-head' },
            h('span', { className: 'rl-selection-match-count' }, t('ws.query.count', { count: preview.count })),
            h(LabButton, { label: t('ws.query.add'), variant: 'ghost', onClick: () => { void apply('add'); } }),
            h(LabButton, { label: t('ws.query.replace'), variant: 'primary', onClick: () => { void apply('replace'); } })),
          h('div', { className: 'rl-selection-list' },
            preview.ids.slice(0, 100).map((id) => {
              const node = byId.get(id) ?? { id, title: id, status: 'planned' };
              return h('div', { key: 'match-' + id, className: 'rl-selection-row' },
                h(StatusDot, { status: nodeStatusOf(node) }),
                h('button', { type: 'button', className: 'rl-selection-title', title: nodeTitleOf(node, t), onClick: () => onFocusNode(id) }, nodeTitleOf(node, t)),
                h('span', { className: 'rl-selection-id' }, id),
                ids.has(id)
                  ? h('span', { className: 'rl-selection-in' }, t('ws.query.alreadyIn'))
                  : h('button', { type: 'button', className: 'rl-selection-add', title: t('ws.query.addOne'), onClick: () => onAddMatch(id) }, '+'));
            }),
            preview.ids.length > 100 ? h('span', { className: 'rl-selection-more' }, t('ws.query.more', { count: preview.ids.length - 100 })) : null)),
    h('div', { className: 'rl-selection-query' },
      h('select', {
        className: 'rl-input',
        value: status,
        'aria-label': t('ws.query.status'),
        onChange: (event) => setStatus(event.target.value),
      }, ['any', 'planned', 'running', 'completed', 'failed', 'cancelled'].map((value) => h('option', { key: 'sq-' + value, value }, t('ws.query.status.' + value)))),
      h('input', {
        className: 'rl-input',
        value: text,
        placeholder: t('ws.query.textPlaceholder'),
        'aria-label': t('ws.query.text'),
        onInput: (event) => setText(event.target.value),
        onChange: (event) => setText(event.target.value),
      }),
      h('input', {
        className: 'rl-input',
        value: tag,
        placeholder: t('ws.query.tagPlaceholder'),
        'aria-label': t('ws.query.tag'),
        onInput: (event) => setTag(event.target.value),
        onChange: (event) => setTag(event.target.value),
      }),
      h(LabButton, { label: t('ws.query.preview'), variant: 'ghost', disabled: busy, onClick: () => { void run(); } }),
      h(LabButton, { label: t('ws.query.replace'), variant: 'primary', disabled: busy, onClick: () => { void apply('replace'); } }),
      h(LabButton, { label: t('ws.query.add'), variant: 'ghost', disabled: busy, onClick: () => { void apply('add'); } }),
      h('span', { className: 'rl-selection-query-count' }, busy
        ? t('ws.query.running')
        : (preview === null ? t('ws.query.notRun') : t('ws.query.count', { count: preview.count })))),
    error === '' ? null : h('p', { className: 'rl-error-text', role: 'alert' }, error),
    h('div', { className: 'rl-selection-foot' },
      h(LabButton, { label: t('ws.menu.clearSelection'), variant: 'ghost', onClick: onClear })),
  );
  return h(FloatWindow, {
    geometry: geometry ?? { x: 300, y: 120, w: 520, h: 520 },
    zIndex,
    title: t('ws.select.windowTitle'),
    meta: String(list.length),
    t,
    testId: 'selection-window',
    onGeometry,
    onClose,
    onFocus: () => { if (typeof onRaise === 'function') onRaise(); },
  }, body);
}

/**
 * Query window: select every node that matches a small query.
 *
 * Runs on the Host (status/kind are typed fields, text scans title/id/prompt/report,
 * tag matches an attribute key or key=value), so the result is the same set the
 * agent API would see.
 */
function NodeQueryWindow({ geometry, zIndex, open, t, onRun, onApply, onClose, onGeometry, onRaise }) {
  if (open !== true) return null;
  const [status, setStatus] = React.useState('any');
  const [text, setText] = React.useState('');
  const [tag, setTag] = React.useState('');
  const [result, setResult] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const run = async () => {
    setBusy(true);
    setError('');
    try {
      const data = await onRun({ status, text, tag });
      setResult({ ids: asArray(asObject(data).ids), count: Number(asObject(data).count) || 0 });
    } catch (reason) {
      setError(describeError(reason, t));
    } finally {
      setBusy(false);
    }
  };
  const apply = (mode) => {
    if (result === null) return;
    onApply(result.ids, mode);
  };
  const body = h(
    'div',
    { className: 'rl-query-body' },
    h('label', { className: 'rl-query-row' },
      h('span', null, t('ws.query.status')),
      h('select', {
        className: 'rl-input',
        value: status,
        'aria-label': t('ws.query.status'),
        onChange: (event) => setStatus(event.target.value),
      },
      ['any', 'planned', 'running', 'completed', 'failed', 'cancelled'].map((value) => h('option', { key: 'st-' + value, value }, t('ws.query.status.' + value))))),
    h('label', { className: 'rl-query-row' },
      h('span', null, t('ws.query.text')),
      h('input', {
        className: 'rl-input',
        value: text,
        placeholder: t('ws.query.textPlaceholder'),
        'aria-label': t('ws.query.text'),
        onInput: (event) => setText(event.target.value),
        onChange: (event) => setText(event.target.value),
      })),
    h('label', { className: 'rl-query-row' },
      h('span', null, t('ws.query.tag')),
      h('input', {
        className: 'rl-input',
        value: tag,
        placeholder: t('ws.query.tagPlaceholder'),
        'aria-label': t('ws.query.tag'),
        onInput: (event) => setTag(event.target.value),
        onChange: (event) => setTag(event.target.value),
      })),
    error === '' ? null : h('p', { className: 'rl-error-text', role: 'alert' }, error),
    h('p', { className: 'rl-query-count' }, result === null
      ? t('ws.query.notRun')
      : t('ws.query.count', { count: result.count })),
    h('div', { className: 'rl-thread-actions' },
      h(LabButton, { label: t('ws.query.preview'), variant: 'ghost', disabled: busy, onClick: () => { void run(); } }),
      h(LabButton, { label: t('ws.query.replace'), variant: 'primary', disabled: busy || result === null, onClick: () => apply('replace') }),
      h(LabButton, { label: t('ws.query.add'), variant: 'ghost', disabled: busy || result === null, onClick: () => apply('add') })),
  );
  return h(FloatWindow, {
    geometry: geometry ?? { x: 420, y: 170, w: 380, h: 320 },
    zIndex,
    title: t('ws.query.title'),
    t,
    testId: 'node-query',
    onGeometry,
    onClose,
    onFocus: () => { if (typeof onRaise === 'function') onRaise(); },
  }, body);
}

/** Small floating input window used by menu actions that need a name. */
function PromptWindow({ geometry, zIndex, open, title, placeholder, confirmLabel, busy, t, onConfirm, onClose, onGeometry, onRaise }) {
  if (open !== true) return null;
  const [text, setText] = React.useState('');
  React.useEffect(() => { setText(''); }, [title]);
  const confirm = async () => {
    const value = text.trim();
    if (value === '' || busy === true) return;
    await onConfirm(value);
  };
  const body = h(
    'div',
    { className: 'rl-prompt-body' },
    h('input', {
      className: 'rl-input',
      value: text,
      placeholder,
      'aria-label': placeholder,
      onInput: (event) => setText(event.target.value),
      onChange: (event) => setText(event.target.value),
      onKeyDown: (event) => {
        if (event.key === 'Enter') { event.preventDefault(); void confirm(); }
        if (event.key === 'Escape') { event.preventDefault(); onClose(); }
      },
    }),
    h('div', { className: 'rl-thread-actions' },
      h(LabButton, { label: t('ws.window.close'), variant: 'ghost', onClick: onClose }),
      h(LabButton, { label: confirmLabel, variant: 'primary', disabled: busy === true, onClick: () => { void confirm(); } })),
  );
  return h(FloatWindow, {
    geometry: geometry ?? { x: 420, y: 180, w: 340, h: 180 },
    zIndex,
    title,
    t,
    testId: 'prompt-window',
    onGeometry,
    onClose,
    onFocus: () => { if (typeof onRaise === 'function') onRaise(); },
  }, body);
}

/**
 * One question, one thread, one agent.
 *
 * Asking opens this window instead of a one-line composer: the question can be
 * followed up, and every answer lands in the same thread with its evidence.
 */
function QuestionThreadWindow({ geometry, zIndex, open, question, busy, targets, nodes, favoriteIds, selectionCount, menuActions, t, onCreate, onMessage, onPreview, onClose, onGeometry, onRaise, onFocusNode, onSelectAnchors, onOpenNodeDetail }) {
  if (open !== true) return null;
  const [draft, setDraft] = React.useState('');
  const [error, setError] = React.useState('');
  const [nodeMenu, setNodeMenu] = React.useState(null);
  const [promptIndex, setPromptIndex] = React.useState(null);
  const [preview, setPreview] = React.useState(null);
  const [previewMenu, setPreviewMenu] = React.useState(false);
  const active = question ?? null;
  React.useEffect(() => { setDraft(''); setError(''); }, [active?.id ?? 'new']);
  const messages = asArray(active?.messages);
  const send = async (override) => {
    const text = draft.trim();
    if (text === '' || busy === true) return;
    setError('');
    try {
      if (active === null) await onCreate(text, override);
      else await onMessage(active.id, text, override);
      setDraft('');
      setPreview(null);
    } catch (reason) {
      setError(describeError(reason, t));
    }
  };
  const openPreview = async () => {
    setPreviewMenu(false);
    const text = draft.trim();
    if (text === '' || busy === true || typeof onPreview !== 'function') return;
    setError('');
    setPreview({ loading: true, base: text, text: '', system: '' });
    try {
      const result = await onPreview(text);
      const prompt = typeof result === 'string' ? result : String(result?.prompt ?? '');
      const system = typeof result === 'object' && result !== null ? String(result.system ?? '') : '';
      setPreview({ loading: false, base: text, text: prompt, system });
    } catch (reason) {
      setPreview(null);
      setError(describeError(reason, t));
    }
  };
  return h(FloatWindow, {
    geometry: geometry ?? { x: 380, y: 140, w: 460, h: 520 },
    zIndex,
    title: t('ws.thread.title'),
    meta: active === null ? t('ws.thread.new') : (active.agentId ?? ''),
    t,
    testId: 'question-thread',
    onGeometry,
    onClose,
    onFocus: () => { if (typeof onRaise === 'function') onRaise(); },
  }, h(
    'div',
    { className: 'rl-thread-body' },
    active === null
      ? h('p', { className: 'rl-hint' }, t('ws.thread.intro', { count: asArray(targets).length }))
      : null,
    (() => {
      // The anchors are the question's identity: show the nodes themselves, not a
      // count, so reopening a historical question answers "what was this about?".
      const anchorIds = asArray(active === null ? targets : asObject(active.anchors).nodes)
        .map((value) => firstString(value))
        .filter((value) => value !== '');
      const evidenceIds = [];
      for (const message of messages) {
        for (const evidence of asArray(message.evidence)) {
          const ref = firstString(asObject(evidence).ref);
          if (asObject(evidence).kind === 'node' && ref !== '' && !anchorIds.includes(ref)) evidenceIds.push(ref);
        }
      }
      const nodeIds = [...new Set([...anchorIds, ...evidenceIds])];
      const clusterIds = asArray(asObject(active?.anchors).clusters).map((value) => firstString(value)).filter((value) => value !== '');
      const byId = new Map(asArray(nodes).map((node) => [nodeIdOf(node), node]));
      return h('div', { className: 'rl-thread-anchors', 'data-testid': 'thread-anchors' },
        h('div', { className: 'rl-thread-anchors-head' },
          h('span', null, t('ws.thread.nodes', { count: anchorIds.length, evidence: evidenceIds.length })
            + (clusterIds.length === 0 ? '' : ' · ' + t('ws.thread.clusters', { count: clusterIds.length }))),
          nodeIds.length === 0 ? null : h('span', { className: 'rl-thread-anchors-actions' },
            h(LabButton, { label: t('ws.thread.selectAnchors'), variant: 'ghost', onClick: () => onSelectAnchors(anchorIds) }))),
        nodeIds.length === 0
          ? h('p', { className: 'rl-hint' }, t('ws.thread.noAnchors'))
          : h('div', { className: 'rl-thread-anchors-list' },
              nodeIds.map((id) => {
                const node = byId.get(id) ?? { id, title: id, status: 'planned' };
                return h('div', { key: 'anchor-' + id, className: 'rl-selection-row' },
                  h(StatusDot, { status: nodeStatusOf(node) }),
                  h('button', {
                    type: 'button',
                    className: 'rl-selection-title',
                    title: nodeTitleOf(node, t),
                    onClick: () => onOpenNodeDetail(id),
                    onContextMenu: (event) => {
                      event?.preventDefault?.();
                      event?.stopPropagation?.();
                      setNodeMenu({ nodeId: id, x: event.clientX ?? 0, y: event.clientY ?? 0 });
                    },
                  }, nodeTitleOf(node, t)),
                  h('span', { className: 'rl-selection-id' }, id));
              })),
        nodeMenu === null
          ? null
          : h(FloatingNodeMenu, {
              items: nodeMenuItemsOf({
                node: byId.get(nodeMenu.nodeId) ?? null,
                nodeId: nodeMenu.nodeId,
                favoriteIds,
                selection: new Set(asArray(targets)),
                selectionCount,
                t,
                actions: menuActions,
              }),
              x: nodeMenu.x,
              y: nodeMenu.y,
              t,
              onClose: () => setNodeMenu(null),
            }));
    })(),
    h('div', { className: 'rl-thread-messages' },
          messages.map((message, index) => h('div', {
            key: 'msg-' + index,
            className: 'rl-thread-message rl-thread-' + String(message.role ?? 'human'),
          },
          h('span', { className: 'rl-thread-role' }, String(message.role ?? 'human') === 'agent' ? t('ws.thread.agent') : t('ws.thread.human')),
          h('p', { className: 'rl-thread-text' }, String(message.text ?? '')),
          asArray(message.evidence).length === 0
            ? null
            : h('span', { className: 'rl-thread-evidence' }, t('ws.questions.evidence', { count: asArray(message.evidence).length })),
          (() => {
            // Agent messages carry the prompt that produced them; a human message
            // shows the prompt of the reply that followed it.
            let prompt = typeof message.prompt === 'string' && message.prompt !== '' ? message.prompt : '';
            if (prompt === '' && String(message.role) !== 'agent') {
              for (let next = index + 1; next < messages.length; next += 1) {
                if (typeof messages[next]?.prompt === 'string' && messages[next].prompt !== '') { prompt = messages[next].prompt; break; }
              }
            }
            if (prompt === '') return null;
            return [
              h('button', {
                key: 'prompt-' + index,
                type: 'button',
                className: 'rl-thread-debug-btn',
                title: t('ws.thread.debugPrompt'),
                'data-testid': 'thread-prompt-' + index,
                onClick: () => setPromptIndex(promptIndex === index ? null : index),
              }, '⌥'),
              promptIndex === index
                ? h('pre', { key: 'prompt-body-' + index, className: 'rl-thread-prompt', 'data-testid': 'thread-prompt-body-' + index }, prompt)
                : null,
            ];
          })(),
          ))),
    active !== null && asArray(active.messages).length > 0 && asArray(active.messages)[asArray(active.messages).length - 1].role === 'human'
      ? h('p', { className: 'rl-thread-waiting' }, t('ws.thread.waiting'))
      : null,
    active !== null && firstString(active.answerError) !== ''
      ? h('p', { className: 'rl-error-text', role: 'alert' }, t('ws.thread.failed') + ': ' + String(active.answerError).slice(0, 200))
      : null,
    error === '' ? null : h('p', { className: 'rl-error-text', role: 'alert' }, error),
    h('div', { className: 'rl-thread-compose' },
      h('textarea', {
        className: 'rl-thread-input',
        value: draft,
        rows: 3,
        placeholder: t('ws.thread.placeholder'),
        'aria-label': t('ws.thread.placeholder'),
        onInput: (event) => setDraft(event.target.value),
        onChange: (event) => setDraft(event.target.value),
        onKeyDown: (event) => {
          if (event.key === 'Enter' && (event.metaKey === true || event.ctrlKey === true)) {
            event.preventDefault();
            void send();
          }
        },
      }),
      h('div', { className: 'rl-thread-actions' },
        h('span', { className: 'rl-thread-hint' }, t('ws.thread.sendHint')),
        h('span', { className: 'rl-thread-preview-wrap' },
          h(LabButton, { label: t('ws.thread.preview') + ' ▾', variant: 'ghost', testId: 'thread-preview', onClick: () => setPreviewMenu(!previewMenu) }),
          previewMenu
            ? h('div', { className: 'rl-thread-preview-menu' },
                h('button', { type: 'button', className: 'rl-thread-preview-item', 'data-testid': 'thread-preview-open', onClick: () => { void openPreview(); } }, t('ws.thread.previewOpen')))
            : null),
        h(LabButton, { label: t('ws.thread.send'), variant: 'primary', disabled: busy === true, testId: 'thread-send', onClick: () => { void send(); } }))),
    preview === null ? null : h('div', { className: 'rl-thread-preview-panel', 'data-testid': 'thread-preview-panel' },
      h('div', { className: 'rl-thread-preview-head' }, t('ws.thread.previewTitle')),
      preview.system === '' ? null : h('details', { className: 'rl-thread-preview-system' },
        h('summary', null, t('ws.thread.previewSystem')),
        h('pre', { className: 'rl-thread-prompt' }, preview.system)),
      preview.loading
        ? h('p', { className: 'rl-hint' }, t('ws.thread.previewLoading'))
        : h('textarea', {
            className: 'rl-thread-preview-text',
            rows: 8,
            value: preview.text,
            'aria-label': t('ws.thread.previewTitle'),
            onInput: (event) => setPreview((previous) => (previous === null ? previous : { ...previous, text: event.target.value })),
            onChange: (event) => setPreview((previous) => (previous === null ? previous : { ...previous, text: event.target.value })),
          }),
      h('div', { className: 'rl-thread-preview-actions' },
        h(LabButton, { label: t('ws.thread.send'), variant: 'primary', disabled: busy === true || preview.loading === true, testId: 'thread-preview-send', onClick: () => { void send(preview.text); } }),
        h(LabButton, { label: t('ws.thread.previewCancel'), variant: 'ghost', onClick: () => setPreview(null) }))),
  ));
}

/**
 * Questions window: the asynchronous channel to the expert agents. Open questions
 * wait at the top; answered ones show the answer and its evidence count.
 */
function QuestionsWindow({ geometry, zIndex, open, questions, t, onPick, onResolve, onOpen, onGeometry, onRaise, onClose }) {
  if (open !== true) return null;
  const [view, setView] = React.useState('all');
  const [pendingResolve, setPendingResolve] = React.useState(null);
  const all = asArray(questions ?? []);
  const rows = view === 'all' ? all : all.filter((row) => (row.kind ?? 'question') === view);
  const statusOrder = { open: 0, answered: 1, resolved: 2 };
  const sorted = rows.slice().sort((a, b) => (statusOrder[a.status] ?? 3) - (statusOrder[b.status] ?? 3));
  return h(FloatWindow, {
    geometry: geometry ?? { x: 360, y: 130, w: 420, h: 460 },
    zIndex,
    title: t('ws.questions.title'),
    meta: String(sorted.filter((row) => row.status === 'open').length) + ' / ' + String(sorted.length),
    t,
    testId: 'questions-window',
    onGeometry,
    onClose,
    onFocus: () => { if (typeof onRaise === "function") onRaise(); },
  }, h(
    'div',
    { className: 'rl-questions-body' },
    h('div', { className: 'rl-questions-tabs' },
      h(LabButton, { label: t('ws.questions.tab.all'), variant: view === 'all' ? 'primary' : 'ghost', onClick: () => setView('all') }),
      h(LabButton, { label: t('ws.questions.tab.question'), variant: view === 'question' ? 'primary' : 'ghost', onClick: () => setView('question') }),
      h(LabButton, { label: t('ws.questions.tab.idea'), variant: view === 'idea' ? 'primary' : 'ghost', onClick: () => setView('idea') })),
    sorted.length === 0 ? h('p', { className: 'rl-hint' }, t('ws.questions.empty')) : null,
    sorted.map((row) => {
      const anchors = asArray(asObject(row.anchors).nodes);
      const answer = asObject(row.answer);
      return h('div', { key: 'q-' + row.id, className: 'rl-question-row' },
        h('div', { className: 'rl-question-head' },
          h('span', { className: 'rl-chip rl-chip-mono' }, t('ws.questions.status.' + (row.status ?? 'open'))),
          h('span', { className: 'rl-question-id' }, row.id),
          anchors.length === 0 ? null : h('button', {
            type: 'button',
            className: 'rl-link-btn',
            onClick: () => onPick(anchors),
          }, t('ws.questions.anchors', { count: anchors.length })),
          typeof onOpen === 'function' ? h('button', {
            type: 'button',
            className: 'rl-link-btn',
            onClick: () => onOpen(row),
          }, t('ws.questions.openThread')) : null),
        h('p', { className: 'rl-question-text' }, row.text),
        answer.text === undefined || answer.text === ''
          ? null
          : h('div', { className: 'rl-question-answer' },
              h('p', { className: 'rl-question-answer-text' }, answer.text),
              h('span', { className: 'rl-question-evidence' }, t('ws.questions.evidence', { count: asArray(answer.evidence).length }))),
        row.status === 'answered'
          ? (pendingResolve === row.id
            ? h('span', { className: 'rl-row-confirm' },
                h('span', { className: 'rl-row-confirm-text' }, t('ws.confirm.resolveInline')),
                h('button', { type: 'button', className: 'rl-row-confirm-danger', onClick: () => { setPendingResolve(null); onResolve(row); } }, t('ws.confirm.resolve')),
                h('button', { type: 'button', className: 'rl-row-confirm-cancel', onClick: () => setPendingResolve(null) }, t('ws.confirm.cancel')))
            : h('button', { type: 'button', className: 'rl-link-btn', onClick: () => setPendingResolve(row.id) }, t('ws.questions.resolve')))
          : null,
      );
    }),
  ));
}

/**
 * Attention banner: what changed while the operator was away, in three tiers.
 * The cursor lives in localStorage per project; "全部已读" advances it.
 */
function AttentionBanner({ counts, onOpen, onDismiss, t }) {
  if (counts === null || counts === undefined || !(Number(counts.total) > 0)) return null;
  return h(
    'div',
    { className: 'rl-attention-banner', 'data-testid': 'attention-banner', role: 'status' },
    h('span', { className: 'rl-attention-title' }, t('ws.attention.title', { count: counts.total })),
    counts.interrupt > 0 ? h('span', { className: 'rl-attention-tier rl-attention-interrupt' }, t('ws.attention.interrupt', { count: counts.interrupt })) : null,
    counts.summary > 0 ? h('span', { className: 'rl-attention-tier rl-attention-summary' }, t('ws.attention.summary', { count: counts.summary })) : null,
    counts.fold > 0 ? h('span', { className: 'rl-attention-tier' }, t('ws.attention.fold', { count: counts.fold })) : null,
    h('span', { className: 'rl-attention-actions' },
      h(LabButton, { label: t('ws.attention.open'), variant: 'ghost', onClick: onOpen }),
      h(LabButton, { label: t('ws.attention.dismiss'), variant: 'ghost', onClick: onDismiss })),
  );
}

/**
 * Command palette (⌘K): one input over the project's records. The canvas search
 * box stays for "where is this node on screen"; the palette is for "where is the
 * thing I remember".
 */
function CommandPalette({ open, projectId, t, onClose, onPick }) {
  const [query, setQuery] = React.useState('');
  const [state, setState] = React.useState({ phase: 'idle', rows: [], total: 0, error: '' });
  const [index, setIndex] = React.useState(0);
  const inputRef = React.useRef(null);
  React.useEffect(() => {
    if (open !== true) return undefined;
    setQuery('');
    setState({ phase: 'idle', rows: [], total: 0, error: '' });
    setIndex(0);
    const timer = setTimeout(() => { try { inputRef.current?.focus?.(); } catch { /* ignore */ } }, 20);
    return () => clearTimeout(timer);
  }, [open]);
  React.useEffect(() => {
    if (open !== true) return undefined;
    const text = query.trim();
    if (text === '') { setState({ phase: 'idle', rows: [], total: 0, error: '' }); return undefined; }
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const data = await api.fetchSearch(projectId, text, controller.signal, t);
        setState({ phase: 'ready', rows: asArray(asObject(data).results), total: Number(asObject(data).total) || 0, error: '' });
        setIndex(0);
      } catch (error) {
        if (isAbortError(error)) return;
        setState({ phase: 'error', rows: [], total: 0, error: describeError(error, t) });
      }
    }, 180);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [open, projectId, query, t]);
  if (open !== true) return null;
  const rows = state.rows;
  const pick = (row) => { if (row) { onPick(row); onClose(); } };
  return h(
    'div',
    {
      className: 'rl-overlay-layer rl-overlay-layer-top rl-overlay-layer-palette',
      'data-testid': 'command-palette',
      style: { zIndex: 99999 },
    },
    h(
      'div',
      { className: 'rl-modal rl-palette', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('ws.search.title') },
      h('div', { className: 'rl-palette-head' },
        h('input', {
          ref: inputRef,
          className: 'rl-palette-input',
          value: query,
          placeholder: t('ws.search.placeholder'),
          'aria-label': t('ws.search.placeholder'),
          onInput: (event) => setQuery(event.target.value),
          onChange: (event) => setQuery(event.target.value),
          onKeyDown: (event) => {
            if (event.key === 'Escape') { event.preventDefault(); onClose(); return; }
            if (event.key === 'ArrowDown') { event.preventDefault(); setIndex((value) => Math.min(rows.length - 1, value + 1)); return; }
            if (event.key === 'ArrowUp') { event.preventDefault(); setIndex((value) => Math.max(0, value - 1)); return; }
            if (event.key === 'Enter') { event.preventDefault(); pick(rows[index]); }
          },
        }),
        h(LabButton, { label: '✕', variant: 'ghost', title: t('ws.window.close'), onClick: onClose })),
      state.error === '' ? null : h('p', { className: 'rl-error-text', role: 'alert' }, state.error),
      state.phase === 'ready' && rows.length === 0 ? h('p', { className: 'rl-hint' }, t('ws.search.empty')) : null,
      rows.length === 0 ? null : h(
        'div',
        { className: 'rl-palette-list', role: 'listbox' },
        rows.map((row, rowIndex) => h('button', {
          key: 'palette-' + row.id + '-' + rowIndex,
          type: 'button',
          role: 'option',
          'aria-selected': rowIndex === index,
          className: 'rl-palette-row' + (rowIndex === index ? ' rl-palette-row-active' : ''),
          onMouseEnter: () => setIndex(rowIndex),
          onClick: () => pick(row),
        },
        h('span', { className: 'rl-palette-kind' }, row.kind),
        h('span', { className: 'rl-palette-title' }, row.title || row.id),
        h('span', { className: 'rl-palette-id' }, row.id),
        h('span', { className: 'rl-palette-snippet' }, row.snippet ?? ''),
        )),
      ),
      h('div', { className: 'rl-palette-foot' }, t('ws.search.hint')),
    ),
  );
}

/**
 * Collections (clusters) window: the index above the DAG. Picking one selects
 * its member nodes; counts show how much each cluster covers.
 */
function CollectionsWindow({ geometry, zIndex, open, collections, t, onPick, onDelete, onGeometry, onRaise, onClose }) {
  if (open !== true) return null;
  const [pendingDelete, setPendingDelete] = React.useState(null);
  const rows = asArray(collections ?? []);
  return h(FloatWindow, {
    geometry: geometry ?? { x: 320, y: 110, w: 340, h: 420 },
    zIndex,
    title: t('ws.collections.title'),
    meta: String(rows.length),
    t,
    testId: 'collections-window',
    onGeometry,
    onClose,
    onFocus: () => { if (typeof onRaise === "function") onRaise(); },
  }, h(
    'div',
    { className: 'rl-collections-body' },
    open !== true ? null : (rows.length === 0
      ? h('p', { className: 'rl-hint' }, t('ws.collections.empty'))
      : rows.map((row) => (pendingDelete === row.id
        ? h('div', { key: 'col-' + row.id, className: 'rl-collection-row rl-row-confirm' },
            h('span', { className: 'rl-row-confirm-text' }, t('ws.confirm.deleteCollectionInline', { name: row.name })),
            h('button', {
              type: 'button',
              className: 'rl-row-confirm-danger',
              onClick: () => { setPendingDelete(null); onDelete(row); },
            }, t('ws.confirm.delete')),
            h('button', {
              type: 'button',
              className: 'rl-row-confirm-cancel',
              onClick: () => setPendingDelete(null),
            }, t('ws.confirm.cancel')))
        : h('div', { key: 'col-' + row.id, className: 'rl-collection-row' },
            h('button', {
              type: 'button',
              className: 'rl-collection-name',
              title: row.name,
              onClick: () => onPick(row),
            }, row.name),
            h('span', { className: 'rl-collection-count' }, String(row.nodeCount ?? row.memberCount ?? 0)),
            h('button', {
              type: 'button',
              className: 'rl-node-window-btn',
              title: t('ws.collections.delete'),
              onClick: () => setPendingDelete(row.id),
            }, '✕'))))),
  ));
}

/** Top bar: project identity, repo chip, resources, running count, mode, runs and Step. */
/** Local boundary: embedded native Conversation seats must never crash the Lab panel. */
class CopilotEmbedBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error) {
    return { error };
  }
  componentDidCatch(error) {
    if (typeof this.props.onError === 'function') this.props.onError(error);
  }
  render() {
    if (this.state.error === null) return this.props.children;
    return typeof this.props.renderFallback === 'function' ? this.props.renderFallback(this.state.error) : null;
  }
}
