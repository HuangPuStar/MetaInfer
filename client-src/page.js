/**
 * Keyed `main` slot page. The only local routing state is the selected project
 * id; everything else is fetched from the Host by the screen below it.
 */
function MetainferLabPage(props) {
  const t = typeof props.t === 'function' ? props.t : (key) => key;
  const openNativeSession = typeof props.openNativeSession === 'function' ? props.openNativeSession : null;
  const openNativeFiles = typeof props.openNativeFiles === 'function' ? props.openNativeFiles : null;
  const retainCopilotSession = typeof props.retainCopilotSession === 'function' ? props.retainCopilotSession : null;
  const SessionProvider = typeof props.SessionProvider === 'function' ? props.SessionProvider : null;
  const renderFactorySlot = typeof props.renderFactorySlot === 'function' ? props.renderFactorySlot : null;
  const [cleanupReport, setCleanupReport] = React.useState(null);
  const [activeProjectId, setActiveProjectId] = React.useState(() => labNavigation.projectId || null);
  const [activeTab, setActiveTab] = React.useState(() => labNavigation.tab);
  const [deepLinkNodeId, setDeepLinkNodeId] = React.useState(() => labNavigation.nodeId);
  React.useEffect(() => {
    if (labNavigation.returnTarget === true && activeProjectId === labNavigation.projectId) clearNativeReturnTarget();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  React.useEffect(() => {
    // A panel can mount after the shell booted (or after a login redirect
    // stripped the query): read the route again here, not only at module
    // init, and put the recovered project/tab/node back in the URL.
    const boot = readBootLabRoute();
    if (boot.projectId !== '' && (boot.projectId !== labNavigation.projectId
      || boot.tab !== labNavigation.tab
      || boot.nodeId !== labNavigation.nodeId
      || activeProjectId !== boot.projectId)) {
      labNavigation.projectId = boot.projectId;
      labNavigation.tab = boot.tab;
      labNavigation.nodeId = boot.nodeId;
      setActiveProjectId(boot.projectId);
      setActiveTab(boot.tab);
      setDeepLinkNodeId(boot.nodeId);
    }
    // Normalise a native-return project into the URL without adding a
    // history entry the user cannot explain.
    syncLabUrl({ replace: true });
    const onPopState = () => {
      const next = readLabLocation();
      labNavigation.projectId = next.projectId;
      labNavigation.nodeId = next.nodeId;
      labNavigation.tab = next.tab;
      if (next.projectId === '') clearPersistedLabRoute();
      else persistLabRoute();
      setActiveProjectId(next.projectId === '' ? null : next.projectId);
      setActiveTab(next.tab);
      setDeepLinkNodeId(next.nodeId);
    };
    const target = typeof window !== 'undefined' ? window : null;
    if (target && typeof target.addEventListener === 'function') target.addEventListener('popstate', onPopState);
    return () => {
      if (target && typeof target.removeEventListener === 'function') target.removeEventListener('popstate', onPopState);
    };
  }, []);
  const openProject = React.useCallback((projectId) => {
    rememberLabProject(projectId);
    labNavigation.nodeId = '';
    labNavigation.tab = 'dag';
    setActiveProjectId(typeof projectId === 'string' && projectId.length > 0 ? projectId : null);
    setActiveTab('dag');
    setDeepLinkNodeId('');
    syncLabUrl({ replace: false });
  }, []);
  const backToList = React.useCallback(() => {
    labNavigation.projectId = '';
    labNavigation.nodeId = '';
    labNavigation.tab = 'dag';
    setActiveProjectId(null);
    setActiveTab('dag');
    setDeepLinkNodeId('');
    syncLabUrl({ replace: false });
  }, []);
  const selectTab = React.useCallback((nextTab) => {
    if (activeProjectId === null) return;
    const tabId = normalizeLabTab(nextTab);
    rememberLabTab(activeProjectId, tabId);
    setActiveTab(tabId);
  }, [activeProjectId]);
  const noteNode = React.useCallback((nodeId) => {
    const id = firstString(nodeId);
    setDeepLinkNodeId(id);
    if (activeProjectId !== null) rememberLabNode(activeProjectId, id);
  }, [activeProjectId]);
  const page = h(
    MetainferLabErrorBoundary,
    { t },
    activeProjectId === null
      ? h(LandingScreen, { key: 'landing', t, onOpenProject: openProject, onCleanup: setCleanupReport })
      : h(WorkspaceScreen, {
          onCleanup: setCleanupReport,
          key: activeProjectId,
          projectId: activeProjectId,
          initialNodeId: deepLinkNodeId,
          tab: activeTab,
          onSelectTab: selectTab,
          onNodeChange: noteNode,
          onBack: backToList,
          openNativeSession,
          openNativeFiles,
          retainCopilotSession,
          SessionProvider,
          renderFactorySlot,
          t,
        }),
  );
  return h(
    'div',
    { className: 'rl-operator-shell' },
    h(OperatorCredentialBanner, { t }),
    h(CleanupReport, { report: cleanupReport, onDismiss: () => setCleanupReport(null), t }),
    h('div', { className: 'rl-operator-main' }, page),
  );
}

/**
 * Original DAG glyph for the sidebar rail: one root, two branches and one
 * merge, drawn with `currentColor`. Decorative — the sidebar row owns the
 * accessible label, and the active row asks for the brand color.
 */
function MetainferLabIcon({ size, active }) {
  const edge = typeof size === 'number' && size > 0 ? size : 16;
  const color = active === true
    ? 'var(--dsw-alias-brand-primary)'
    : 'var(--dsw-alias-label-secondary)';
  return h(
    'svg',
    {
      viewBox: '0 0 16 16',
      width: edge,
      height: edge,
      'aria-hidden': true,
      focusable: 'false',
      style: { display: 'block', flex: 'none', color },
    },
    h(
      'g',
      { fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' },
      h('path', { d: 'M8 3.4 L3.6 8' }),
      h('path', { d: 'M8 3.4 L12.4 8' }),
      h('path', { d: 'M3.6 8 L8 12.6' }),
      h('path', { d: 'M12.4 8 L8 12.6' }),
    ),
    h('circle', { cx: 8, cy: 3.4, r: 1.6, fill: 'currentColor' }),
    h('circle', { cx: 3.6, cy: 8, r: 1.35, fill: 'currentColor' }),
    h('circle', { cx: 12.4, cy: 8, r: 1.35, fill: 'currentColor' }),
    h('circle', { cx: 8, cy: 12.6, r: 1.6, fill: 'currentColor' }),
  );
}
// #endregion
