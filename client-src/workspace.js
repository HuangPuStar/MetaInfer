function WorkspaceScreen({ projectId, initialNodeId, tab, onSelectTab, onNodeChange, onBack, onCleanup, openNativeSession, openNativeFiles, retainCopilotSession, SessionProvider, renderFactorySlot, t }) {
  // Copilot 打开时它几乎盖满工作区：暂停被遮挡区域的轮询，避免两套界面互相刷新。
  const copilotPauseRef = React.useRef(false);
  const { snapshot, events, offline, refresh, retry, reload, loadMore, applyAutoResult, applyCommandResult } = useProjectWorkspace(projectId, t, { pausedRef: copilotPauseRef });
  const [selectedId, setSelectedId] = React.useState(null);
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
  const floatZRef = React.useRef(40);
  const nextFloatZ = React.useCallback(() => { floatZRef.current += 1; return floatZRef.current; }, []);
  const [historyBox, setHistoryBox] = React.useState({ x: 180, y: 96, w: 820, h: 560, min: false, z: 26 });
  const [walDetailBox, setWalDetailBox] = React.useState({ x: 240, y: 120, w: 640, h: 500, min: false, z: 28 });
  const [railBox, setRailBox] = React.useState({ x: 12, y: 64, w: 320, h: 460, min: false, z: 24 });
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
  const layout = React.useMemo(
    () => computeLayout(canvasGraph.nodes, canvasGraph.edges),
    [canvasGraph.nodes, canvasGraph.edges],
  );
  const experimentNodes = React.useMemo(
    () => nodes.filter((node) => !nodeIsGpuJobOf(node)),
    [nodes],
  );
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
    if (selectedId === null) return;
    for (const node of nodes) if (nodeIdOf(node) === selectedId) return;
    setSelectedId(null);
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
      if (cancelRequest !== null) {
        event.preventDefault?.();
        setCancelRequest(null);
        return;
      }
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
      if (continueNodeId !== null) {
        event.preventDefault?.();
        setContinueNodeId(null);
      } else if (copilotOpen) {
        event.preventDefault?.();
        closeCopilot();
      } else setSelectedId(null);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [continueNodeId, successorOpen, runsOpen, cancelRequest, confirmRequest, autoConfirmOpen, autonomousConfirmOpen, deleteOpen, projectMenuOpen, mergeCreateOpen, finishMergeNodeId, pushOpen, clusterOpen, clusterConfigOpen, replayOpen, copilotOpen, closeCopilot]);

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
    body = h(
      'div',
      { className: 'rl-workspace-grid' },
      h(DagCanvas, {
        active: activeTab === 'dag',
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
        layout: displayLayout,
        selectedId,
        now: displayNow,
        busyKey,
        onSelect: setSelectedId,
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

        t,
      }),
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
      mountedTabs.has('audit') ? h(AuditTab, { projectId, nodes, onOpenNode: openNode, t }) : null),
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
      onSelect: setSelectedId,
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
        onSelect: setSelectedId,
        onDetail: (entry) => { setWalDetail(entry); setWalDetailBox((previous) => ({ ...previous, z: nextFloatZ(), min: false })); },
        t,
      }),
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
    h(WalDetailDialog, {
      entry: walDetail,
      geometry: walDetailBox,
      onGeometry: (patch) => setWalDetailBox((previous) => ({ ...previous, ...patch, z: patch?.z ?? nextFloatZ() })),
      t,
      onClose: () => setWalDetail(null),
      onSelectNode: (nodeId) => { setSelectedId(nodeId); setWalDetail(null); },
    }),
  );

  return h(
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
      onLocateNode: (nodeId) => { if (nodeId) { setSelectedId(nodeId); noteNode(nodeId); selectTab('dag'); } },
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
  );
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
