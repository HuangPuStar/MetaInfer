// #region model helpers (defensive: every Host field is optional on the wire)
function asObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
}
function asArray(value) {
  return Array.isArray(value) ? value : [];
}
function firstString() {
  for (let index = 0; index < arguments.length; index += 1) {
    const value = arguments[index];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return '';
}
function finiteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}
function numberOr(value, fallback) {
  const numeric = finiteNumber(value);
  return numeric === null ? fallback : numeric;
}

function projectIdOf(project) {
  const record = asObject(project);
  return firstString(record?.id, record?.projectId);
}
function projectNameOf(project) {
  return firstString(asObject(project).name);
}
function projectRepoPath(project) {
  const record = asObject(project);
  return firstString(asObject(record?.repo).path, record?.repoPath);
}
function projectBranch(project) {
  const record = asObject(project);
  return firstString(asObject(record?.repo).baseBranch, record?.baseBranch);
}
function projectBaseCommit(project) {
  const record = asObject(project);
  return firstString(asObject(record?.repo).baseCommit, record?.baseCommit);
}
function projectGitDirty(project) {
  const record = asObject(project);
  const repo = asObject(record?.repo);
  return repo.dirty === true || record?.dirty === true;
}
function projectWorktreeRoot(project) {
  const record = asObject(project);
  return firstString(asObject(record?.repo).worktreeRoot, record?.worktreeRoot);
}
function projectConfig(project) {
  return asObject(asObject(project).config);
}
function projectMaxNodes(project) {
  return numberOr(projectConfig(project).maxNodes, DEFAULT_CONFIG.maxNodes);
}
function projectMaxRunningNodes(project) {
  return numberOr(projectConfig(project).maxRunningNodes, DEFAULT_CONFIG.maxRunningNodes);
}
function projectDefaultTimeoutMinutes(project) {
  const config = projectConfig(project);
  const minutes = finiteNumber(config.nodeTimeoutMinutes);
  if (minutes !== null && minutes > 0) return minutes;
  const milliseconds = finiteNumber(config.nodeTimeoutMs);
  if (milliseconds !== null && milliseconds > 0) return Math.round(milliseconds / 60000);
  return DEFAULT_CONFIG.nodeTimeoutMinutes;
}
function projectMaxTimeoutMinutes(project) {
  const config = projectConfig(project);
  const minutes = finiteNumber(config.maxNodeTimeoutMinutes);
  if (minutes !== null && minutes > 0) return minutes;
  const milliseconds = finiteNumber(config.maxNodeTimeoutMs);
  if (milliseconds !== null && milliseconds > 0) return Math.round(milliseconds / 60000);
  return FALLBACK_MAX_TIMEOUT_MINUTES;
}

function nodeIdOf(node) {
  const record = asObject(node);
  return firstString(record?.id, record?.nodeId);
}
function nodeTitleOf(node, t) {
  const record = asObject(node);
  const title = firstString(record?.title, record?.name);
  if (title) return title;
  const id = nodeIdOf(record);
  return id || (typeof t === 'function' ? t('common.unknown') : '');
}
function nodeStatusOf(node) {
  const status = asObject(node).status;
  return typeof status === 'string' && STATUS_ORDER.indexOf(status) >= 0 ? status : 'planned';
}
/** The display status: a completed node whose report says the goal was NOT
 * achieved (report.success === false) must not look like a win. */
function nodeDisplayStatusOf(node) {
  const status = nodeStatusOf(node);
  if (status !== 'completed') return status;
  const report = asObject(node)?.report;
  if (report !== null && typeof report === 'object' && report.success === false) return 'completed_unmet';
  return status;
}
function nodeStatusLabelOf(node, t) {
  const display = nodeDisplayStatusOf(node);
  return display === 'completed_unmet' ? t('status.completed_unmet') : t('status.' + display);
}
function nodePromptOf(node) {
  return firstString(asObject(node).prompt);
}
function nodeSuccessCriteriaOf(node) {
  return firstString(asObject(node).successCriteria);
}
function nodeParentIdOf(node) {
  const record = asObject(node);
  return firstString(record?.parentId, record?.parent);
}
function nodeNeedsOf(node) {
  return asObject(asObject(node).needs);
}
function nodeNeedsEntries(node) {
  const needs = nodeNeedsOf(node);
  return Object.keys(needs)
    .map((key) => ({ key, amount: numberOr(needs[key], 0) }))
    .filter((entry) => entry?.amount > 0);
}
function nodeGitOf(node) {
  return asObject(asObject(node).git);
}
function nodeBranchOf(node) {
  return firstString(nodeGitOf(node).branch);
}
function nodeWorktreeOf(node) {
  const git = nodeGitOf(node);
  return firstString(git.worktreePath, git.worktree);
}
function nodeBaseCommitOf(node) {
  return firstString(nodeGitOf(node).baseCommit);
}
function nodeHeadCommitOf(node) {
  return firstString(nodeGitOf(node).headCommit);
}
function nodeTagOf(node) {
  return firstString(nodeGitOf(node).tag);
}
function nodeTimestampsOf(node) {
  return asObject(asObject(node).timestamps);
}
function nodeCreatedByOf(node) {
  return firstString(asObject(node).createdBy);
}
function nodeErrorOf(node) {
  return asObject(asObject(node).error);
}
function nodeCancelReasonOf(node) {
  const reason = asObject(node).cancelReason;
  return reason !== null && typeof reason === 'object' ? asObject(reason) : null;
}
function nodeCancelReasonTextOf(node) {
  const record = asObject(node);
  const explicit = firstString(record.cancelReasonText);
  if (explicit !== '') return explicit;
  const reason = nodeCancelReasonOf(node);
  if (reason === null) return firstString(record.cancelReason);
  const bits = [];
  if (firstString(reason.decision) !== '') bits.push(firstString(reason.decision));
  if (firstString(reason.reasonCode) !== '') bits.push('reason=' + firstString(reason.reasonCode));
  if (firstString(reason.resolvedBy) !== '') bits.push('by=' + firstString(reason.resolvedBy));
  if (firstString(asObject(reason.rule).name) !== '') bits.push('rule=' + firstString(asObject(reason.rule).name));
  if (firstString(reason.rationale) !== '') bits.push(firstString(reason.rationale));
  return bits.join(' · ');
}
function nodeTimeboxMinutesOf(node, project) {
  const record = asObject(node);
  const minutes = finiteNumber(record?.timeboxMinutes);
  if (minutes !== null && minutes > 0) return Math.round(minutes);
  const milliseconds = finiteNumber(record?.timeboxMs);
  if (milliseconds !== null && milliseconds > 0) return Math.max(1, Math.round(milliseconds / 60000));
  return Math.round(projectDefaultTimeoutMinutes(project));
}

function nodeDeadlineOf(node) {
  return finiteNumber(asObject(node).deadlineAt);
}
function nodeResourcesHeldOf(node) {
  return asObject(asObject(node).resourcesHeld);
}
const PRIORITY_ORDER = ['p0', 'p1', 'p2', 'p3', 'deferred'];
function nodePriorityClassOf(node) {
  const value = asObject(asObject(node).priority).class;
  return PRIORITY_ORDER.includes(value) ? value : 'p2';
}
function nodePriorityTargetOf(node, direction) {
  const current = PRIORITY_ORDER.indexOf(nodePriorityClassOf(node));
  const next = direction === 'raise' ? Math.max(0, current - 1) : Math.min(PRIORITY_ORDER.length - 1, current + 1);
  return PRIORITY_ORDER[next];
}
function nodeReportOf(node) {
  const report = asObject(node).report;
  return report !== null && typeof report === 'object' ? report : null;
}
function nodeReportTextOf(node) {
  return firstString(asObject(node).reportText);
}
function nodeTerminationOf(node) {
  const termination = asObject(node).termination;
  return termination !== null && typeof termination === 'object' ? termination : null;
}
function nodeFollowUpsOf(node) {
  return asArray(asObject(node).followUps).filter((entry) => entry !== null && typeof entry === 'object');
}
function nodeSealedOf(node) {
  // The Host derives `sealed` from live successors. It must win even when
  // false: a node sealed earlier by a child that was later deferred or
  // cancelled is reopenable, and sealedAt/tag are historical.
  const derived = asObject(node).sealed;
  if (typeof derived === 'boolean') return derived;
  if (finiteNumber(nodeTimestampsOf(node).sealedAt) !== null) return true;
  return nodeTagOf(node) !== '';
}
function nodeHasChildrenOf(node, nodes) {
  const id = nodeIdOf(node);
  if (!id) return false;
  return asArray(nodes).some((candidate) => nodeKindOf(candidate) !== 'gpu_job' && nodeParentIdsOf(candidate).includes(id));
}
/** Prefer the Host-derived `isLeaf` flag; fall back to scanning parent links. */
function nodeIsLeafOf(node, nodes) {
  const derived = asObject(node).isLeaf;
  if (typeof derived === 'boolean') return derived;
  return !nodeHasChildrenOf(node, nodes);
}
/** Prefer the Host-derived `sealed` flag; fall back to sealedAt/tag. */
function nodeSealedFlagOf(node) {
  return nodeSealedOf(node);
}
function nodeKindOf(node) {
  return firstString(asObject(node).kind);
}
function nodeIsMergeOf(node) {
  return nodeKindOf(node) === 'merge';
}
function nodeParentIdsOf(node) {
  const record = asObject(node);
  const ids = idListOf(record?.parentIds);
  if (ids.length > 0) return ids;
  const single = nodeParentIdOf(record);
  return single ? [single] : [];
}
function nodeMergeOf(node) {
  const merge = asObject(node).merge;
  return merge !== null && typeof merge === 'object' && Object.keys(merge).length > 0 ? merge : null;
}
function mergeStateOf(node) {
  const merge = nodeMergeOf(node);
  const state = merge === null ? '' : firstString(merge.state);
  return state === 'pending' || state === 'conflict' || state === 'clean' || state === 'committed' ? state : '';
}
function mergeStateLabelKeyOf(state) {
  return state === 'pending' || state === 'conflict' || state === 'clean' || state === 'committed'
    ? 'ws.merge.state.' + state
    : 'ws.merge.state.pending';
}
function mergeConflictFilesOf(node) {
  const merge = nodeMergeOf(node);
  return merge === null ? [] : stringListOf(merge.conflictFiles);
}
function mergePreparedOf(node) {
  const merge = nodeMergeOf(node);
  return merge === null ? [] : asArray(merge.prepared).filter((entry) => entry !== null && typeof entry === 'object');
}

/** Session id for a node: node?.sessionId, else the latest attempt's session. */
function nodeSessionIdOf(node) {
  const direct = firstString(asObject(node).sessionId);
  if (direct !== '') return direct;
  const attempts = nodeAttemptsOf(node);
  for (let index = attempts.length - 1; index >= 0; index -= 1) {
    const attempt = asObject(attempts[index]);
    const id = firstString(attempt.sessionId, attempt.anchorSessionId);
    if (id !== '') return id;
  }
  return '';
}
function attemptSessionIdOf(attempt) {
  const record = asObject(attempt);
  return firstString(record?.sessionId, record?.anchorSessionId);
}
// #region node-actions
/**
 * Single source of truth for "what may the operator do with this node".
 *
 * The context menu used to re-derive these rules inline and drifted from the
 * Host predicates (it offered 继续对话 on parents and sealed nodes, and priority
 * on finished nodes). Every action id returned here must correspond to a Host
 * command that would actually be accepted.
 *
 * @param {{status: string, childCount?: number, sealed?: boolean, isMerge?: boolean}} input
 * @returns {string[]} action ids in menu order
 */
function nodeActionsOf({ status, childCount = 0, sealed = false, isMerge = false, queued = false, isGpuJob = false } = {}) {
  if (isGpuJob === true) {
    const actions = ['detail'];
    if (status === 'running') actions.push('cancel');
    actions.push('copy');
    return actions;
  }
  const leaf = childCount === 0;
  const actions = ['detail', 'child', 'files', 'trace', 'native'];
  if (status === 'planned') actions.push(queued ? 'cancel' : 'start');
  if (status === 'running') {
    actions.push('cancel');
    if (isMerge) actions.push('continue');
  }
  if (status === 'completed' && leaf && !sealed) actions.push('continue');
  if (status === 'completed' && !isMerge) actions.push('merge');
  if (status === 'proposed') actions.push('approve', 'reject');
  if (status === 'failed' || status === 'cancelled') actions.push('retry');
  if (status === 'failed') actions.push('escalate');
  // Priority is a pre-run scheduling hint accepted by the Host only while a
  // node is planned or proposed (running and terminal nodes return priority_frozen).
  if (status === 'planned' || status === 'proposed') actions.push('priority');
  actions.push('copy');
  return actions;
}
// #endregion node-actions

function nodeCanContinueOf(node, nodes) {
  if (nodeKindOf(node) === 'gpu_job') return false;
  const status = nodeStatusOf(node);
  const isLeaf = nodeIsLeafOf(node, nodes);
  const sealed = nodeSealedOf(node);
  const isMerge = nodeIsMergeOf(node);
  return (status === 'completed' && isLeaf && !sealed) || (status === 'running' && isMerge);
}
