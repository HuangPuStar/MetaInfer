/** Compact live expert-run chip for the workspace top bar. */
function ExpertChip({ runs, onOpen, t }) {
  const running = asArray(runs).filter((run) => runStatusOf(run) === 'running');
  const counts = { advisor: 0, reviewer: 0, scheduler: 0, gc: 0 };
  for (const run of running) {
    const role = runRoleOf(run);
    if (role === 'gc') counts.gc += 1;
    else if (role === 'scheduler') counts.scheduler += 1;
    else if (role === 'advisor' && runLensOf(run) !== '') counts.reviewer += 1;
    else counts.advisor += 1;
  }
  return h(
    'button',
    {
      type: 'button',
      className: 'rl-chip rl-expert-chip' + (running.length > 0 ? ' rl-expert-chip-live' : ''),
      title: t('ws.experts.chipHint'),
      onClick: onOpen,
    },
    running.length > 0 ? h('span', { className: 'rl-expert-dot', 'aria-hidden': true }) : null,
    running.length > 0
      ? t('ws.experts.chipRunning', { count: running.length })
      : t('ws.experts.chipIdle'),
    running.length > 0
      ? h('span', { className: 'rl-expert-meta' }, t('ws.experts.roles', counts))
      : null,
  );
}

/** One compact, clickable status cluster for auto state, node budget and running count. */
function CompactStatusCluster({ auto, project, nodeCount, runningCount, runningNodes = [], pendingProposals, onOpen, onLocateNode, t }) {
  const status = autoStatusOf(auto);
  const strategy = autoStrategyOf(auto, project);
  const isAutonomous = status !== 'off' && strategy === 'autonomous';
  const autonomy = isAutonomous ? autoAutonomyOf(auto, project) : null;
  const maxNodes = Math.round(projectMaxNodes(project));
  const reason = status === 'paused' ? t(autoPauseLabelKeyOf(autoPauseReasonOf(auto))) : '';
  const note = status === 'paused' ? autoPauseDetailOf(auto) : '';
  const cycles = status !== 'off' && Number.isSafeInteger(auto?.cycles)
    ? t('ws.auto.cycles', { count: auto.cycles, max: autoLimitsOf(auto, project).maxCycles }) : '';
  const total = cycles && Number.isSafeInteger(auto.cyclesTotal) ? t('ws.auto.totalCycles', { count: auto.cyclesTotal }) : '';
  const waitingText = t(autoWaitingLabelKeyOf(autoWaitingReasonOf(auto)));
  const statusText = status === 'off' ? t('ws.mode.manual')
    : status === 'running' ? t(isAutonomous ? 'ws.auto.autonomous.running' : 'ws.auto.running')
      : status === 'paused' ? t(isAutonomous ? 'ws.auto.autonomous.paused' : 'ws.auto.paused')
        : status === 'waiting' ? (isAutonomous ? t('ws.mode.autonomous') + ' · ' + waitingText : waitingText)
          : t('ws.auto.waiting.generic');
  const autonomyTitle = isAutonomous
    ? [
        t('ws.auto.autonomous.recoveries', { used: autonomy.recoveries, max: autonomy.maxRecoveries }),
        (autonomy.extraPhases > 0 || autonomy.phase > 1)
          ? t('ws.auto.autonomous.phase', { phase: autonomy.phase, total: 1 + autonomy.extraPhases })
          : '',
        autonomy.goalReached ? t('ws.auto.autonomous.goalReached') : '',
        autonomy.bestNodeId ? t('ws.auto.autonomous.bestNode', { nodeId: autonomy.bestNodeId }) : '',
        autonomy.lastAction,
      ].filter(Boolean).join(' · ')
    : '';
  const [runningMenuOpen, setRunningMenuOpen] = React.useState(false);
  const wrapRef = React.useRef(null);
  React.useEffect(() => {
    if (runningCount === 0 && runningMenuOpen) setRunningMenuOpen(false);
  }, [runningCount, runningMenuOpen]);
  React.useEffect(() => {
    if (!runningMenuOpen) return undefined;
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined;
    const onPointerDown = (event) => {
      if (wrapRef.current && event?.target && wrapRef.current.contains(event.target)) return;
      setRunningMenuOpen(false);
    };
    const onKeyDown = (event) => {
      if (event?.key === 'Escape') setRunningMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [runningMenuOpen]);
  const runningLabel = t('ws.runningCount', { count: runningCount });
  return h(
    'div',
    { ref: wrapRef, className: 'rl-compact-status-wrap rl-menu-wrap' },
    h(
      'button',
      {
        type: 'button',
        className: 'rl-compact-status rl-compact-status-' + status,
        title: [statusText, reason, cycles, total, autonomyTitle, note].filter(Boolean).join(' · '),
        'aria-label': statusText + (reason === '' ? '' : ' · ' + reason),
        onClick: onOpen,
      },
      h('span', { className: 'rl-compact-dot', 'aria-hidden': true }),
      h('span', { className: 'rl-compact-label' }, statusText + (reason === '' ? '' : ' · ' + reason)),
      h('span', { className: 'rl-compact-metric rl-mono' }, t('ws.compact.nodes', { count: nodeCount, max: maxNodes })),
      h('span', { className: 'rl-compact-metric' }, runningLabel),
      pendingProposals > 0 ? h('span', { className: 'rl-compact-metric' }, t('ws.compact.pending', { count: pendingProposals })) : null,
    ),
    // Clicking the running count opens a small list of the nodes that are
    // actually running; picking one selects it on the canvas (it is centered
    // by the DagCanvas selection effect).
    runningCount > 0
      ? h(
          React.Fragment,
          null,
          h(LabButton, {
            label: '▾',
            variant: 'ghost',
            title: t('ws.runningMenu'),
            ariaLabel: t('ws.runningMenu'),
            className: 'rl-compact-running-toggle',
            onClick: (event) => { event?.stopPropagation?.(); setRunningMenuOpen((value) => !value); },
          }),
          runningMenuOpen
            ? h(
                'div',
                { className: 'rl-menu rl-running-menu', role: 'menu', 'aria-label': t('ws.runningMenu') },
                runningNodes.map((node) => h('button', {
                  type: 'button',
                  key: String(node?.id ?? ''),
                  className: 'rl-menu-item rl-menu-item-node',
                  role: 'menuitem',
                  title: firstString(node?.title),
                  onClick: () => {
                    setRunningMenuOpen(false);
                    if (typeof onLocateNode === 'function') onLocateNode(String(node?.id ?? ''));
                  },
                },
                  h('span', { className: 'rl-mono' }, String(node?.id ?? '')),
                  ' ',
                  h('span', { className: 'rl-running-title' }, (() => { const text = firstString(node?.title); return text.length > 48 ? text.slice(0, 48) + '…' : text; })()),
                )),
              )
            : null,
        )
      : null,
  );
}

function WorkspaceTopBar({
  project,
  resources,
  revision,
  nodeCount,
  runningCount,
  runningNodes = [],
  onLocateNode,
  auto,
  pendingProposals,
  autoBusy,
  onOpenExperts,
  onOpenStatus,
  activeTab,
  onSelectTab,
  replayOpen,
  onOpenHistory,
  historyOpen,
  onAutoStart,
  onAutonomousStart,
  onAutoStop,
  onAutoResume,
  onManualMode,
  onViewPending,
  projectMenuOpen,
  onToggleProjectMenu,
  onCloseProjectMenu,
  onDeleteProject,
  onPush,
  onOpenClusterConfig,
  onOpenCluster,
  onOpenFormal,
  onOpenMining,
  runs,
  copilotOpen,
  onToggleCopilot,
  onBack,
  t,
}) {
  const autoStatus = autoStatusOf(auto);
  const autoStrategy = autoStrategyOf(auto, project);
  const isStandardAuto = autoStatus !== 'off' && autoStrategy !== 'autonomous';
  const isAutonomousAuto = autoStatus !== 'off' && autoStrategy === 'autonomous';
  const id = projectIdOf(project);
  const name = projectNameOf(project) || id || t('ws.project.unknown');
  const branch = projectBranch(project);
  const commit = shortCommit(projectBaseCommit(project));
  const repoPath = projectRepoPath(project);
  const dirty = projectGitDirty(project);
  const chips = resourceChips(resources, projectConfig(project));
  const resourceText = chips.map((chip) => t('ws.resourceChip', { key: chip.key, free: chip.free, total: chip.total })).join(' · ');
  const projectTitle = [projectIdentity(name, id, t), repoPath, branch ? branch + '@' + commit : '', dirty ? t('ws.dirty') : '', resourceText, t('ws.revision', { revision })]
    .filter((part) => part !== '' && part !== null && part !== undefined)
    .join(' · ');
  const autoActions = [];
  if (autoStatus === 'paused') {
    const resumeLabel = t(isAutonomousAuto ? 'ws.auto.autonomous.resume' : 'ws.auto.resume');
    autoActions.push(h(LabButton, { key: 'resume', label: '▶', variant: 'primary', title: resumeLabel, ariaLabel: resumeLabel, disabled: autoBusy === true, onClick: onAutoResume }));
    autoActions.push(h(LabButton, { key: 'stop', label: '■', title: t('ws.auto.stop'), ariaLabel: t('ws.auto.stop'), disabled: autoBusy === true, onClick: onAutoStop }));
  } else if (autoStatus === 'running') {
    autoActions.push(h(LabButton, { key: 'stop', label: '■', title: t('ws.auto.stop'), ariaLabel: t('ws.auto.stop'), disabled: autoBusy === true, onClick: onAutoStop }));
  } else if (autoStatus === 'waiting') {
    autoActions.push(h(LabButton, { key: 'view', label: '…', title: t('ws.auto.viewPending'), ariaLabel: t('ws.auto.viewPending'), disabled: autoBusy === true, onClick: onViewPending }));
    autoActions.push(h(LabButton, { key: 'stop', label: '■', title: t('ws.auto.stop'), ariaLabel: t('ws.auto.stop'), disabled: autoBusy === true, onClick: onAutoStop }));
  }
  return h(
    React.Fragment,
    null,
    h(
      'header',
      { className: projectMenuOpen ? 'rl-topbar rl-topbar-menu-open' : 'rl-topbar' },
      h(LabButton, { label: '←', variant: 'ghost', title: t('ws.back'), ariaLabel: t('ws.back'), onClick: onBack }),
      h(
        'div',
        { className: 'rl-topbar-project' },
        h('h1', { className: 'rl-topbar-title', title: projectTitle },
          h('span', { className: 'rl-topbar-name' }, name),
          id && id !== name ? h('span', { className: 'rl-project-id' }, id) : null),
        branch || commit
          ? h('span', { className: 'rl-chip rl-chip-mono rl-topbar-branch', title: projectTitle },
              [branch, commit].filter((part) => part !== '').join('@') + (dirty ? ' *' : ''))
          : null,
      ),
      h(
        'div',
        { className: 'rl-segment rl-topbar-mode', 'data-testid': 'topbar-action-mode' },
        h('button', {
          type: 'button',
          'data-testid': 'mode-btn-manual',
          className: 'rl-segment-item' + (autoStatus === 'off' ? ' rl-segment-active' : ''),
          'aria-pressed': autoStatus === 'off',
          disabled: autoBusy === true,
          onClick: autoStatus === 'off' ? undefined : onManualMode,
        }, t('ws.mode.manual')),
        h('button', {
          type: 'button',
          'data-testid': 'mode-btn-auto',
          className: 'rl-segment-item' + (isStandardAuto ? ' rl-segment-active' : ''),
          'aria-pressed': isStandardAuto,
          disabled: autoBusy === true || autoStatus !== 'off',
          title: isAutonomousAuto ? t('ws.auto.switchRequiresStop') : undefined,
          onClick: autoStatus === 'off' ? onAutoStart : undefined,
        }, t('ws.mode.auto')),
        h('button', {
          type: 'button',
          'data-testid': 'mode-btn-autonomous',
          className: 'rl-segment-item rl-segment-item-autonomous' + (isAutonomousAuto ? ' rl-segment-active rl-segment-active-autonomous' : ''),
          'aria-pressed': isAutonomousAuto,
          disabled: autoBusy === true || autoStatus !== 'off',
          title: isStandardAuto ? t('ws.auto.switchRequiresStop') : t('ws.mode.autonomousHint'),
          onClick: autoStatus === 'off' ? onAutonomousStart : undefined,
        }, t('ws.mode.autonomous')),
      ),
      h('div', { className: 'rl-topbar-spacer' }),
      h(CompactStatusCluster, {
        auto,
        project,
        nodeCount,
        runningCount,
        runningNodes,
        pendingProposals,
        onOpen: onOpenStatus,
        onLocateNode,
        t,
      }),
      h(
        'div',
        { className: 'rl-topbar-actions' },
        h('span', { 'data-testid': 'topbar-action-auto', className: 'rl-topbar-auto-actions' }, autoActions),
        h('span', { 'data-testid': 'topbar-action-experts' }, h(ExpertChip, { runs, onOpen: onOpenExperts, t })),
        h(
          'div',
          { className: 'rl-menu-wrap', 'data-testid': 'topbar-action-menu' },
          h(LabButton, {
            label: '⋯',
            variant: 'ghost',
            title: t('ws.projectMenu'),
            ariaLabel: t('ws.projectMenu'),
            onClick: onToggleProjectMenu,
          }),
          projectMenuOpen
            ? h(
                'div',
                { className: 'rl-menu', role: 'menu', 'aria-label': t('ws.projectMenu') },
                h('button', {
                  type: 'button',
                  className: 'rl-menu-item',
                  role: 'menuitem',
                  onClick: () => { onCloseProjectMenu(); onOpenCluster(); },
                }, t('ws.projectMenu.cluster')),
                h('button', {
                  type: 'button',
                  className: 'rl-menu-item',
                  role: 'menuitem',
                  onClick: () => { onCloseProjectMenu(); onOpenClusterConfig(); },
                }, t('ws.projectMenu.clusterConfig')),
                h('button', {
                  type: 'button',
                  className: 'rl-menu-item',
                  role: 'menuitem',
                  onClick: () => { onCloseProjectMenu(); if (typeof onOpenFormal === 'function') onOpenFormal(); },
                }, t('ws.projectMenu.formal')),
                h('button', {
                  type: 'button',
                  className: 'rl-menu-item',
                  role: 'menuitem',
                  onClick: () => { onCloseProjectMenu(); if (typeof onOpenMining === 'function') onOpenMining(); },
                }, t('ws.projectMenu.library')),
                h('button', {
                  type: 'button',
                  className: 'rl-menu-item',
                  role: 'menuitem',
                  onClick: () => { onCloseProjectMenu(); onPush(); },
                }, t('ws.projectMenu.push')),
                h('button', {
                  type: 'button',
                  className: 'rl-menu-item rl-menu-item-danger',
                  role: 'menuitem',
                  onClick: () => { onCloseProjectMenu(); onDeleteProject(); },
                }, t('ws.projectMenu.delete')),
              )
            : null,
        ),
      ),
    ),
    h(
      'div',
      { className: 'rl-topbar-tabs' },
      h(ProjectTabBar, { activeTab, onSelect: onSelectTab, t }),
      h(
        'div',
        { className: 'rl-topbar-secondary' },
        h('span', { 'data-testid': 'topbar-action-copilot' }, h(LabButton, {
          label: '💬',
          variant: copilotOpen ? 'primary' : 'ghost',
          title: t('ws.copilot.toggle'),
          ariaLabel: t('ws.copilot.toggle'),
          onClick: onToggleCopilot,
        })),
        // The clock is the History entry: replay lives inside that dialog now,
        // so a separate bottom replay bar would be a second, staler control.
        h('span', { 'data-testid': 'topbar-action-history' }, h(LabButton, {
          label: '◷',
          variant: historyOpen === true ? 'primary' : 'ghost',
          title: t('ws.history.open'),
          ariaLabel: t('ws.history.open'),
          onClick: onOpenHistory,
        })),
      ),
    ),
  );
}

/** Resources currently held by running nodes (`gpu -> held`). */
function heldEntriesOf(resources) {
  const held = asObject(asObject(resources).held);
  return Object.keys(held)
    .map((key) => ({ key, held: numberOr(held[key], 0) }))
    .filter((entry) => entry?.held > 0);
}

/** `gpu free/total` chips, using state.resources with project config as fallback. */
function resourceChips(resources, config) {
  const record = asObject(resources);
  const pools = asObject(record?.pools);
  const free = asObject(record?.free);
  const configured = asObject(config.resourcePools);
  const keys = {};
  for (const key of Object.keys(pools)) keys[key] = true;
  for (const key of Object.keys(free)) keys[key] = true;
  for (const key of Object.keys(configured)) keys[key] = true;
  return Object.keys(keys).map((key) => ({
    key,
    free: numberOr(free[key], 0),
    total: numberOr(pools[key], numberOr(configured[key], 0)),
  }));
}

/** Left rail: nodes grouped by status with counts; clicking selects. */
/**
 * Node list as an optional floating window.
 *
 * It used to be a permanent left column that pushed the canvas; it is now a
 * detached, semi-transparent panel that is closed by default and groups nodes
 * into status tabs instead of one endless scroll.
 */
function NodeRail({ project, nodes, selectedId, onSelect, open, geometry, onGeometry, onClose, t }) {
  const buckets = React.useMemo(() => {
    const byStatus = {};
    for (const status of STATUS_ORDER) byStatus[status] = [];
    for (const node of nodes) {
      const status = nodeStatusOf(node);
      if (byStatus[status] === undefined) byStatus[status] = [];
      byStatus[status].push(node);
    }
    const idOrdinal = (node) => {
      const match = /^n-(\d+)$/.exec(String(nodeIdOf(node)));
      return match === null ? Number.MAX_SAFE_INTEGER : Number(match[1]);
    };
    // Operator request: the task list follows the node number, so a node can
    // be found by scanning n-0001, n-0002, ... instead of by recency.
    for (const status of Object.keys(byStatus)) {
      byStatus[status].sort((left, right) =>
        idOrdinal(left) - idOrdinal(right)
        || String(nodeIdOf(left)).localeCompare(String(nodeIdOf(right))));
    }
    return byStatus;
  }, [nodes]);
  const statuses = React.useMemo(
    () => STATUS_ORDER.filter((status) => (buckets[status] ?? []).length > 0),
    [buckets],
  );
  const [activeTab, setActiveTab] = React.useState(null);
  const tab = activeTab !== null && statuses.includes(activeTab) ? activeTab : (statuses[0] ?? null);
  const RAIL_PAGE = 200;
  const [limit, setLimit] = React.useState(RAIL_PAGE);
  React.useEffect(() => { setLimit(RAIL_PAGE); }, [tab]);
  if (open !== true) return null;
  const box = geometry !== null && typeof geometry === 'object'
    ? geometry
    : { x: 12, y: 64, w: 320, h: 460 };
  const rows = tab === null ? [] : (buckets[tab] ?? []).slice(0, limit);
  const hidden = tab === null ? 0 : Math.max(0, (buckets[tab] ?? []).length - rows.length);

  return h(FloatWindow, {
    geometry: box,
    zIndex: box.z ?? 24,
    title: t('ws.rail.title'),
    meta: nodes.length,
    tabs: statuses.map((status) => ({ id: status, label: t('status.' + status) + ' ' + String((buckets[status] ?? []).length) })),
    tab,
    onTab: setActiveTab,
    t,
    testId: 'node-rail-window',
    modifier: 'rl-rail-window',
    onGeometry,
    onClose,
    onFocus: () => { if (typeof onGeometry === 'function') onGeometry({}); },
  }, h(
    'div',
    { className: 'rl-rail-window-body' },
    nodes.length === 0 ? h('p', { className: 'rl-empty-note' }, t('ws.rail.empty')) : null,
    rows.map((node) => {
      const id = nodeIdOf(node);
      const active = id === selectedId;
      const minutes = nodeTimeboxMinutesOf(node, project);
      return h(
        'button',
        {
          key: id,
          type: 'button',
          className: 'rl-rail-row' + (active ? ' rl-rail-row-active' : ''),
          'aria-pressed': active,
          title: nodeTitleOf(node, t),
          onClick: () => onSelect(id),
        },
        h(StatusDot, { status: nodeStatusOf(node) }),
        h(
          'span',
          { className: 'rl-rail-row-main' },
          h('span', { className: 'rl-rail-row-title' }, nodeTitleOf(node, t)),
          h('span', { className: 'rl-rail-row-sub' }, id),
        ),
        h('span', { className: 'rl-rail-row-meta' }, t('ws.node.minutes', { minutes })),
      );
    }),
    hidden > 0
      ? h(
          'button',
          { type: 'button', className: 'rl-rail-more', onClick: () => setLimit((value) => value + RAIL_PAGE) },
          t('ws.rail.loadMore', { count: hidden }),
        )
      : null,
  ));
}

/**
 * DAG canvas: one SVG for edges under absolutely positioned node cards.
 * Background drag pans, wheel zooms around the pointer, the toolbar fits the
 * graph, and clicking empty space clears the selection.
 */
/**
 * Host facts are computed by the Host, not written by an agent: counts,
 * the next node that will start and why, and the newest failure. Visually a
 * monospace "HOST" card so it cannot be mistaken for advisor commentary.
 */
/**
 * Pure viewport windowing for the DAG (S8). Kept outside the component and
 * exported through the source region below so the scale test can execute
 * the *real* function without a browser.
 *
 * @returns {{nodes: Array<object>, edges: Array<object>, hidden: number}}
 */
/**
 * Apply a `changes_since` delta to the local index (S9). Returns `null` when
 * the delta cannot be applied safely (unknown id, removal of a node we do
 * not have) — the caller then falls back to a full `state` fetch rather
 * than inventing nodes. Kept pure and source-extracted for the UI test.
 */
