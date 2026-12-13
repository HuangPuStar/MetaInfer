/** Preset the native conversation tab without clobbering other stored keys. */
function presetConversationView(sessionId, view) {
  const id = firstString(sessionId);
  if (id === '') return false;
  const preferred = view === 'chat' ? 'chat' : 'trajectory';
  try {
    if (typeof localStorage === 'undefined' || localStorage === null) return false;
    const key = 'dsh.conversation.' + id;
    let record = {};
    try {
      const raw = localStorage.getItem(key);
      if (typeof raw === 'string' && raw !== '') {
        const parsed = JSON.parse(raw);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) record = parsed;
      }
    } catch (error) {
      reportClientFault('navigation.viewRead', error);
      record = {};
    }
    record.view = preferred;
    localStorage.setItem(key, JSON.stringify(record));
    return true;
  } catch (error) {
    reportClientFault('navigation.viewWrite', error);
    return false;
  }
}

/** The seven first-class project views. The order is the tab order. */
const LAB_TAB_IDS = Object.freeze(['dag', 'observability', 'experts', 'dashboard', 'settings', 'sessions', 'audit', 'trace']);
function normalizeLabTab(value) {
  const id = firstString(value);
  return LAB_TAB_IDS.includes(id) ? id : 'dag';
}
function labWebLocation() {
  if (typeof globalThis === 'undefined') return null;
  return globalThis.location ?? (globalThis.window && globalThis.window.location) ?? null;
}
function labWebHistory() {
  if (typeof globalThis === 'undefined') return null;
  return globalThis.history ?? (globalThis.window && globalThis.window.history) ?? null;
}
/** Last in-Lab route, used when the shell drops the query during a login redirect. */
const LAB_ROUTE_STORAGE_KEY = 'metainfer:last-route';
function readPersistedLabRoute() {
  try {
    if (typeof localStorage === 'undefined' || localStorage === null) return null;
    const raw = localStorage.getItem(LAB_ROUTE_STORAGE_KEY);
    if (typeof raw !== 'string' || raw === '') return null;
    const record = JSON.parse(raw);
    if (record === null || typeof record !== 'object' || Array.isArray(record)) return null;
    const projectId = firstString(record.projectId);
    if (projectId === '') return null;
    return {
      projectId,
      nodeId: firstString(record.nodeId),
      tab: normalizeLabTab(record.tab),
    };
  } catch (error) {
    reportClientFault('navigation.read', error);
    return null;
  }
}
function persistLabRoute() {
  try {
    if (typeof localStorage === 'undefined' || localStorage === null) return false;
    const projectId = firstString(labNavigation.projectId);
    if (projectId === '') {
      localStorage.removeItem(LAB_ROUTE_STORAGE_KEY);
      return true;
    }
    localStorage.setItem(LAB_ROUTE_STORAGE_KEY, JSON.stringify({
      projectId,
      tab: normalizeLabTab(labNavigation.tab),
      nodeId: firstString(labNavigation.nodeId),
    }));
    return true;
  } catch (error) {
    reportClientFault('navigation.persist', error);
    return false;
  }
}
function clearPersistedLabRoute() {
  try {
    if (typeof localStorage !== 'undefined' && localStorage !== null) localStorage.removeItem(LAB_ROUTE_STORAGE_KEY);
  } catch (error) {
    reportClientFault('navigation.clear', error);
    // A disabled storage backend simply means no cross-refresh fallback.
  }
}
/** Read the deep-link contract `?project=<id>&tab=<tab>&node=<id>`. */
function readLabLocation() {
  const location = labWebLocation();
  let search = '';
  try {
    search = location !== null && typeof location.search === 'string' ? location.search : '';
  } catch (error) {
    reportClientFault('navigation.location', error);
    search = '';
  }
  let params = null;
  try {
    params = new URLSearchParams(search);
  } catch (error) {
    reportClientFault('navigation.query', error);
    params = null;
  }
  return {
    projectId: params === null ? '' : firstString(params.get('project')),
    nodeId: params === null ? '' : firstString(params.get('node')),
    tab: normalizeLabTab(params === null ? '' : params.get('tab')),
  };
}
/**
 * Reflect the current project/tab/node into the URL. Tab changes are real
 * history entries so Back returns to the previous view; node selection and
 * the initial normalisation replace the current entry instead.
 */
function syncLabUrl({ replace = false } = {}) {
  const location = labWebLocation();
  const history = labWebHistory();
  const projectId = firstString(labNavigation.projectId);
  // Persist before touching History so a shell without the API still
  // recovers the route after a refresh.
  if (projectId === '') clearPersistedLabRoute();
  else persistLabRoute();
  if (location === null || history === null) return;
  try {
    const url = new URL(location.href);
    if (projectId === '') {
      url.searchParams.delete('project');
      url.searchParams.delete('tab');
      url.searchParams.delete('node');
    } else {
      url.searchParams.set('project', projectId);
      if (labNavigation.tab !== 'dag') url.searchParams.set('tab', labNavigation.tab);
      else url.searchParams.delete('tab');
      const nodeId = firstString(labNavigation.nodeId);
      if (nodeId !== '') url.searchParams.set('node', nodeId);
      else url.searchParams.delete('node');
    }
    const next = url.pathname + url.search + url.hash;
    const state = {
      metainfer: {
        projectId: firstString(labNavigation.projectId),
        nodeId: firstString(labNavigation.nodeId),
        tab: labNavigation.tab,
      },
    };
    if (replace === true) history.replaceState(state, '', next);
    else history.pushState(state, '', next);
  } catch (error) {
    reportClientFault('navigation.history', error);
    // A shell without History API still gets in-memory navigation.
  }
}

/**
 * The URL wins at boot. When the login redirect has already stripped the
 * query, fall back to the last route persisted by the Lab itself.
 */
function readBootLabRoute() {
  const fromUrl = readLabLocation();
  if (fromUrl.projectId !== '') return fromUrl;
  return readPersistedLabRoute() ?? fromUrl;
}
/** Module-scope navigation memory: survives the Lab panel unmounting for native sessions. */
const initialLabLocation = readBootLabRoute();
const labNavigation = {
  projectId: initialLabLocation.projectId,
  nodeId: initialLabLocation.nodeId,
  tab: initialLabLocation.tab,
  returnTarget: false,
  listeners: new Set(),
};
function notifyLabNavigation() {
  for (const listener of Array.from(labNavigation.listeners)) {
    try {
      listener();
    } catch (error) {
      reportClientFault('navigation.notify', error);
      // listeners are UI-only
    }
  }
}
function subscribeLabNavigation(listener) {
  labNavigation.listeners.add(listener);
  return () => {
    labNavigation.listeners.delete(listener);
  };
}
function rememberLabProject(projectId) {
  const id = firstString(projectId);
  if (id === '') { clearPersistedLabRoute(); return; }
  if (labNavigation.projectId !== id) {
    labNavigation.nodeId = '';
    labNavigation.tab = 'dag';
  }
  labNavigation.projectId = id;
}
// #region deep-link-selection
/**
 * Decide whether a deep-link/props navigation should move the selection.
 *
 * The workspace used to re-assert `initialNodeId` on every selection change,
 * which raced the operator's click (click → noteNode → prop change → forced
 * selection) and made the inspector alternate between the clicked node and a
 * stale deep-linked one. A navigation intent applies ONCE per distinct id:
 * after that the operator owns the selection.
 */
function resolveDeepLinkSelection({ wanted, applied, selectedId, nodeIds }) {
  const navId = typeof wanted === 'string' ? wanted : '';
  const last = typeof applied === 'string' ? applied : '';
  const current = typeof selectedId === 'string' ? selectedId : '';
  if (navId === '') return { applied: '', select: null };
  if (navId === last) return { applied: last, select: null };
  const known = Array.isArray(nodeIds) ? nodeIds : [];
  if (!known.includes(navId)) return { applied: last, select: null };
  return { applied: navId, select: navId === current ? null : navId };
}
// #endregion deep-link-selection

function rememberLabNode(projectId, nodeId) {
  const before = labNavigation.nodeId;
  rememberLabProject(projectId);
  labNavigation.nodeId = firstString(nodeId);
  if (labNavigation.nodeId !== before) syncLabUrl({ replace: true });
  else persistLabRoute();
}
function rememberLabTab(projectId, tab) {
  rememberLabProject(projectId);
  labNavigation.tab = normalizeLabTab(tab);
  syncLabUrl({ replace: false });
  persistLabRoute();
}
function markNativeReturnTarget(projectId, nodeId) {
  rememberLabProject(projectId);
  const id = firstString(nodeId);
  if (id !== '') labNavigation.nodeId = id;
  if (labNavigation.projectId === '') {
    labNavigation.returnTarget = false;
  } else {
    labNavigation.returnTarget = true;
  }
  notifyLabNavigation();
}
function clearNativeReturnTarget() {
  if (labNavigation.returnTarget !== true) return;
  labNavigation.returnTarget = false;
  notifyLabNavigation();
}
function restoreLabNavigation() {
  return { projectId: labNavigation.projectId, nodeId: labNavigation.nodeId };
}
/**
 * Boot recovery for the main slot: read the URL, then the persisted route.
 * Returns true when a route exists; `selectPanel` is optional so the page
 * can call this after mounting without reaching into the layout service.
 */
function restoreBootLabRoute(selectPanel) {
  const route = readBootLabRoute();
  labNavigation.projectId = route.projectId;
  labNavigation.nodeId = route.nodeId;
  labNavigation.tab = route.tab;
  if (route.projectId === '') return false;
  persistLabRoute();
  if (typeof selectPanel === 'function') {
    try {
      selectPanel(PANEL_ID);
    } catch (error) {
      reportClientFault('navigation.restore', error);
      return false;
    }
  }
  return true;
}

/** Build the native opener bound to the plugin client context (sessions + uiWorkspace). */
function buildNativeOpener(ctx) {
  return (sessionId, view, context) => {
    const id = firstString(sessionId);
    if (id === '') return { ok: false, error: 'no-session' };
    const scope = context !== null && context !== undefined && typeof context === 'object' ? context : {};
    markNativeReturnTarget(firstString(scope.projectId), firstString(scope.nodeId));
    presetConversationView(id, view);
    try {
      let target = id;
      if (ctx !== null && ctx !== undefined && ctx.sessions !== null && ctx.sessions !== undefined && typeof ctx.sessions.subagentAddress === 'function') {
        const address = ctx.sessions.subagentAddress(id);
        if (address !== undefined && address !== null && String(address) !== '') target = address;
      }
      if (ctx !== null && ctx !== undefined && ctx.uiWorkspace !== null && ctx.uiWorkspace !== undefined && typeof ctx.uiWorkspace.openSession === 'function') {
        ctx.uiWorkspace.openSession(target);
        return { ok: true, sessionId: id, target };
      }
      return { ok: false, error: 'ui-workspace-unavailable' };
    } catch (error) {
      return { ok: false, error: sanitizeErrorDetail(error instanceof Error ? error.message : String(error)) };
    }
  };
}

function nodeUsageOf(node) {
  const usage = asObject(node).usage;
  return usage !== null && typeof usage === 'object' && Object.keys(usage).length > 0 ? usage : null;
}
function usageTotalOf(usage) {
  const record = asObject(usage);
  const total = finiteNumber(record?.totalTokens);
  if (total !== null) return total;
  return numberOr(record?.inputTokens, 0) + numberOr(record?.outputTokens, 0);
}
function formatTokenCount(value) {
  const numeric = finiteNumber(value);
  if (numeric === null) return '0';
  try {
    return new Intl.NumberFormat('en-US').format(Math.max(0, Math.round(numeric)));
  } catch (error) {
    reportClientFault('usage.format', error);
    return String(Math.round(numeric));
  }
}
function runLensOf(run) {
  return firstString(asObject(run).lens);
}
function runPanelSizeOf(run) {
  return finiteNumber(asObject(run).panelSize);
}
function runUsageOf(run) {
  const usage = asObject(run).usage;
  return usage !== null && typeof usage === 'object' && Object.keys(usage).length > 0 ? usage : null;
}
function projectReviewersOf(project) {
  return asArray(configAdvisorOf(project).reviewers).filter((entry) => entry !== null && typeof entry === 'object');
}
function projectPushErrorTextOf(error, t) {
  if (operatorCredentialIssueOf(error)) return describeError(error, t);
  if (error instanceof LabRequestError) {
    if (error.code === 'nothing_to_push') return t('ws.push.nothingToPush') + ' [NOTHING_TO_PUSH]';
    if (error.code === 'git_push_failed') return t('ws.push.gitPushFailed') + ' [GIT_PUSH_FAILED]';
    return describeError(error, t);
  }
  return describeError(error, t);
}
