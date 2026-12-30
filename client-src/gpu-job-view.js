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
/** WASD travel speed: 2x the old base, accelerating while the key is held. */
function cameraTravelSpeed(base, heldFrames) {
  return base * (1 + Math.min(4, Math.max(0, Number(heldFrames) || 0) * 0.02));
}

/** Camera rotation M = Rx(tilt) * Ry(yaw), applied to a world vector. */
function cameraRotate(yaw, tilt, v) {
  const cy = Math.cos(yaw); const sy = Math.sin(yaw);
  const cx = Math.cos(tilt); const sx = Math.sin(tilt);
  const rx = v.x * cy + v.z * sy;
  const rz = -v.x * sy + v.z * cy;
  const ry = v.y * cx - rz * sx;
  const depth = v.y * sx + rz * cx;
  return { x: rx, y: ry, z: depth };
}

/** Inverse camera rotation M^T, applied to a camera-space vector. */
function cameraUnrotate(yaw, tilt, v) {
  const cy = Math.cos(yaw); const sy = Math.sin(yaw);
  const cx = Math.cos(tilt); const sx = Math.sin(tilt);
  const py = v.y * cx + v.z * sx;
  const rz = -v.y * sx + v.z * cx;
  const px = v.x * cy - rz * sy;
  const pz = v.x * sy + rz * cy;
  return { x: px, y: py, z: pz };
}

/**
 * Perspective projection of a plane point.
 *
 * Returns camera-space depth and visibility; anything with depth <= near is behind
 * the camera, which is what makes a passed plane disappear instead of scaling.
 */
function projectPlanePoint(camera, point, width, height) {
  const cy = Math.cos(camera.yaw); const sy = Math.sin(camera.yaw);
  const cx = Math.cos(camera.tilt); const sx = Math.sin(camera.tilt);
  const px = (point.x - camera.cx) * 1.6;
  const py = (point.y - camera.cy) * 1.2;
  const pz = (point.z - camera.cz) * 0.6;
  const rx = px * cy + pz * sy;
  const rz = -px * sy + pz * cy;
  const ry = py * cx - rz * sx;
  const depth = py * sx + rz * cx;
  const cameraDepth = camera.dist - depth;
  const near = 0.02;
  const focal = Math.min(width, height) * 0.62 * 3;
  const factor = focal / Math.max(near, cameraDepth);
  return {
    x: width / 2 + rx * factor + (camera.panX || 0),
    y: height / 2 + ry * factor + (camera.panY || 0),
    depth: cameraDepth,
    visible: cameraDepth > near,
  };
}

/** Keep a menu fully on screen: flip/clamp instead of spilling over the edge. */
function clampMenuPosition(x, y, menuWidth, menuHeight, viewWidth, viewHeight) {
  const margin = 8;
  const left = Math.max(margin, Math.min(Number(x) || 0, Math.max(margin, viewWidth - menuWidth - margin)));
  const top = Math.max(margin, Math.min(Number(y) || 0, Math.max(margin, viewHeight - menuHeight - margin)));
  return { x: left, y: top };
}

/**
 * Items of a node's context menu, shared by the canvas and the question thread.
 *
 * `actions` carries the callbacks: askNode/askSelection/only/add/remove for the
 * selection level, and the node operations. The canvas passes its own handlers, so
 * a menu opened from a list behaves exactly like the one from the DAG.
 */
function nodeMenuItemsOf({ node, nodeId, favoriteIds, selection, selectionCount, t, actions }) {
  const status = node === null ? 'planned' : nodeStatusOf(node);
  const childCount = node?.childCount ?? 0;
  const sealed = node === null ? false : nodeSealedFlagOf(node);
  const isMerge = node === null ? false : nodeIsMergeOf(node);
  const currentPriority = node === null ? '' : nodePriorityClassOf(node);
  const act = actions ?? {};
  const call = (name, ...args) => { if (typeof act[name] === 'function') act[name](...args); };
  const builders = {
    child: () => ({ label: t('ws.menu.createChild'), run: () => call('successor', nodeId) }),
    files: () => ({ label: t('ws.menu.files'), run: () => call('files', nodeId) }),
    detail: () => ({ label: t('ws.menu.detail'), run: () => call('detail', nodeId) }),
    trace: () => ({ label: t('ws.menu.trace'), run: () => call('trace', nodeId) }),
    native: () => ({ label: t('ws.menu.native'), run: () => call('native', nodeId) }),
    start: () => ({ label: t('ws.menu.start'), run: () => call('nodeAction', 'node.start', nodeId) }),
    cancel: () => ({ label: t('ws.menu.cancel'), run: () => call('nodeAction', 'node.cancel', nodeId) }),
    continue: () => ({ label: t('ws.menu.continue'), run: () => call('continue', nodeId) }),
    merge: () => ({ label: t('ws.menu.createMerge'), run: () => call('merge', nodeId) }),
    approve: () => ({ label: t('ws.menu.approve'), run: () => call('proposalAction', 'approve', nodeId) }),
    reject: () => ({ label: t('ws.menu.reject'), run: () => call('proposalAction', 'reject', nodeId) }),
    retry: () => ({ label: t('ws.menu.retry'), run: () => call('retry', nodeId) }),
    escalate: () => ({ label: t('ws.menu.escalate'), run: () => call('escalate', nodeId) }),
    favorite: () => ({
      label: (favoriteIds instanceof Set && favoriteIds.has(nodeId)) ? t('ws.menu.unfavorite') : t('ws.menu.favorite'),
      run: () => call('favorite', nodeId),
    }),
    copy: () => ({ label: t('ws.menu.copyId'), run: () => { void copyTextToClipboard(nodeId); } }),
    priority: () => ({
      label: t('ws.menu.priority'),
      children: [
        { key: 'raise', label: t('ws.menu.priorityRaise'), run: () => call('nodeAction', 'node.priority', nodeId, { priority: { class: nodePriorityTargetOf(node, 'raise') } }) },
        { key: 'lower', label: t('ws.menu.priorityLower'), run: () => call('nodeAction', 'node.priority', nodeId, { priority: { class: nodePriorityTargetOf(node, 'lower') } }) },
        { key: 'sep', kind: 'separator' },
        ...PRIORITY_ORDER.map((cls) => ({
          key: 'set-' + cls,
          label: (cls === currentPriority ? '✓ ' : '') + t('ws.menu.prioritySet', { class: t('priority.' + cls) }),
          run: () => call('nodeAction', 'node.priority', nodeId, { priority: { class: cls } }),
        })),
      ],
    }),
  };
  const isGpuJob = node === null ? false : nodeKindOf(node) === 'gpu_job';
  const actionsList = nodeActionsOf({ status, childCount, sealed, isMerge, isGpuJob });
  const items = actionsList.map((id) => {
    const build = builders[id];
    if (typeof build !== 'function') return null;
    return { key: id, ...build() };
  }).filter(Boolean);
  const inSelection = (selection instanceof Set ? selection : new Set(selection ?? [])).has(nodeId);
  if (selectionCount > 0) {
    items.push({
      key: 'selection-actions',
      label: t('ws.menu.selection'),
      children: [
        { key: 'sel-cluster', label: t('ws.menu.cluster'), run: () => call('cluster') },
        { key: 'sel-save-view', label: t('ws.menu.saveView'), run: () => call('saveView') },
        { key: 'sel-tag', label: t('ws.menu.batchTag'), run: () => call('batchTag') },
        { key: 'sel-idea', label: t('ws.menu.idea'), run: () => call('idea') },
        { key: 'sel-copy', label: t('ws.menu.copySelection'), run: () => call('copySelection') },
        { key: 'sel-sep', kind: 'separator' },
        { key: 'sel-clear', label: t('ws.menu.clearSelection'), run: () => call('clearSelection') },
      ],
    });
  }
  if (inSelection) {
    items.unshift({ key: 'ask', label: t('ws.menu.ask', { count: selectionCount }), run: () => call('askSelection') });
  } else {
    items.unshift({ key: 'ask', label: t('ws.menu.askNode'), run: () => call('askNode', nodeId) });
    if (selectionCount > 0) items.unshift({ key: 'ask-selection', label: t('ws.menu.ask', { count: selectionCount }), run: () => call('askSelection') });
  }
  items.unshift(inSelection
    ? { key: 'only', label: t('ws.menu.onlyThis'), run: () => call('only', nodeId) }
    : { key: 'add', label: t('ws.menu.addToSelection'), run: () => call('add', nodeId) });
  if (inSelection) items.unshift({ key: 'remove', label: t('ws.menu.removeFromSelection'), run: () => call('remove', nodeId) });
  return items;
}

function nodeActionsOf({ status, childCount = 0, sealed = false, isMerge = false, queued = false, isGpuJob = false } = {}) {
  if (isGpuJob === true) {
    const actions = ['detail'];
    if (status === 'running') actions.push('cancel');
    actions.push('copy');
    return actions;
  }
  const leaf = childCount === 0;
  const actions = ['detail', 'child', 'files', 'trace', 'native', 'favorite'];
  if (status === 'planned') actions.push('start');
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

/**
 * View-model helpers and focused UI components for decoupled on-demand GPU
 * execution (`gpuMode: 'on_demand'`) and persistent `kind: 'gpu_job'` child
 * nodes. Keeps GPU-job presentation decoupled from `workspace.js` and
 * `node-inspector.js`.
 */

function nodeIsGpuJobOf(node) {
  return firstString(asObject(node).kind) === 'gpu_job';
}

function nodeGpuJobOf(node) {
  const raw = asObject(node).gpuJob;
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
}

function nodeRequestedGpuOf(node) {
  const value = finiteNumber(asObject(node).requestedGpu);
  return value !== null && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function nodeCpuOnlyOf(node) {
  return asObject(node).cpuOnly === true;
}

/** Translate any gpu_job node/job status to pure localized UI copy. */
function gpuJobStatusLabelOf(status, t) {
  const raw = firstString(status).toLowerCase();
  const map = {
    running: 'status.running',
    completed: 'status.completed',
    failed: 'status.failed',
    cancelled: 'status.cancelled',
    planned: 'status.planned',
    timed_out: 'ws.gpuJob.status.timed_out',
    timeout: 'ws.gpuJob.status.timed_out',
    aborted: 'ws.gpuJob.status.aborted',
    lease_lost: 'ws.gpuJob.status.lease_lost',
    persist_failed: 'ws.gpuJob.status.persist_failed',
    release_unconfirmed: 'ws.gpuJob.status.release_unconfirmed',
    unverified_restart: 'ws.gpuJob.status.unverified_restart',
    sigkill_survived: 'ws.gpuJob.status.sigkill_survived',
  };
  const key = map[raw];
  if (key && typeof t === 'function') {
    const text = t(key);
    if (text && text !== key) return text;
  }
  return typeof t === 'function' ? t('common.unknown') : 'unknown';
}

/** Whether a `gpu_job` node is still actively holding GPUs or unconfirmed cleanup. */
function gpuJobIsUnconfirmedOf(node) {
  if (!node || typeof node !== 'object') return false;
  const job = nodeGpuJobOf(node);
  const termination = nodeTerminationOf(node);
  return termination?.verifiedClean === false
    || job?.killSurvived === true
    || job?.releaseUnconfirmed === true;
}

function gpuJobHeldGpuOf(node) {
  if (!node || typeof node !== 'object') return 0;
  const directHeld = finiteNumber(asObject(node.resourcesHeld).gpu);
  if (directHeld !== null && directHeld > 0) return Math.round(directHeld);
  const leaseGpu = finiteNumber(asObject(node.lease?.resources).gpu);
  if (leaseGpu !== null && leaseGpu > 0 && !(node.lease?.state === 'released' && node.lease?.verifiedClean === true)) {
    return Math.round(leaseGpu);
  }
  const job = nodeGpuJobOf(node);
  const jobGpu = finiteNumber(job?.gpu);
  if ((nodeStatusOf(node) === 'running' || gpuJobIsUnconfirmedOf(node)) && jobGpu !== null && jobGpu > 0) {
    return Math.round(jobGpu);
  }
  return 0;
}

function gpuJobUnconfirmedReasonTextOf(node, t) {
  const termination = nodeTerminationOf(node);
  const job = nodeGpuJobOf(node) || {};
  const errCode = firstString(asObject(node?.error).code);
  const rawCode = firstString(termination?.reason, errCode, job.status);
  const code = stableCodeTagOf(rawCode) || 'CLEANUP_UNCONFIRMED';
  const catalogKey = lookupErrorCatalogKey(rawCode);
  const localized = catalogKey ? safeTranslate(t, catalogKey) : '';
  const body = localized || safeTranslate(t, 'ws.gpuJob.unconfirmedGeneric') || 'GPU cleanup is unconfirmed';
  return body + ' [' + code + ']';
}

/**
 * Single client-side capability predicate mirroring `host/execution.js:supportsOnDemandGpu`
 * so the wizard, intake modal, settings tab, and resource editor share exact
 * eligibility rules and user explanations.
 */
function isOnDemandScopeCompatible({
  executionMode = 'local',
  workerSandboxMode = 'auto',
  driver = 'dsh',
  kind = 'experiment',
  machines = 1,
  clusterPlacementMode = null,
  clusterLocalAvailable = null,
  capabilities = null,
  cluster = null,
} = {}) {
  if (workerSandboxMode === 'read-only') {
    return { eligible: false, reasonKey: 'gpuMode.scope.blocked.readOnly' };
  }
  if (typeof driver === 'string' && driver !== '' && driver !== 'dsh') {
    return { eligible: false, reasonKey: 'gpuMode.scope.blocked.externalDriver' };
  }
  if (kind === 'merge' || kind === 'gpu_job') {
    return { eligible: false, reasonKey: 'gpuMode.scope.blocked.merge' };
  }
  const machineNum = Number(machines);
  if (Number.isFinite(machineNum) && machineNum > 1) {
    return { eligible: false, reasonKey: 'gpuMode.scope.blocked.multiMachine' };
  }
  if (executionMode === 'cluster') {
    const placement = firstString(clusterPlacementMode, capabilities?.clusterPlacementMode, cluster?.placementMode);
    if (placement === 'fleet') {
      return { eligible: false, reasonKey: 'gpuMode.scope.blocked.remoteFleetOnly' };
    }
    if (clusterLocalAvailable === false) {
      return { eligible: false, reasonKey: 'gpuMode.scope.blocked.remoteFleetOnly' };
    }
    const capEnabled = capabilities?.clusterEnabled === true;
    const capLocal = finiteNumber(capabilities?.clusterLocalGpuCount);
    const capTotal = finiteNumber(capabilities?.clusterGpuTotal);
    if (capEnabled && capLocal !== null && capLocal === 0 && (capTotal === null || capTotal > 0)) {
      return { eligible: false, reasonKey: 'gpuMode.scope.blocked.remoteFleetOnly' };
    }
    if (cluster && cluster.enabled === true && Array.isArray(cluster.devices)) {
      const localMid = firstString(cluster.machineId);
      const localCount = cluster.devices.filter((d) => d && (!localMid || !d.machineId || d.machineId === localMid)).length;
      const totalCluster = finiteNumber(cluster.pools?.gpu?.total) ?? clusterMachinesOf(cluster).reduce((sum, m) => sum + asArray(m?.devices).length, 0);
      if (localCount === 0 && totalCluster > 0) {
        return { eligible: false, reasonKey: 'gpuMode.scope.blocked.remoteFleetOnly' };
      }
    }
  }
  return { eligible: true, reasonKey: '' };
}

/**
 * Summarize a node's dual GPU accounting (declared `requestedGpu` budget vs
 * currently held GPU lease, and for `gpu_job` children: historical allocated
 * devices vs live occupancy).
 */
function nodeEffectiveGpuSummaryOf(node, project, t) {
  if (nodeIsGpuJobOf(node)) {
    const job = nodeGpuJobOf(node);
    const devs = asArray(job?.allocatedDevices).length > 0
      ? asArray(job?.allocatedDevices)
      : asArray(asObject(node?.lease).physicalDevices);
    const heldGpu = gpuJobHeldGpuOf(node);
    const unconfirmed = gpuJobIsUnconfirmedOf(node);
    const allocatedCount = Math.max(
      heldGpu,
      numberOr(job?.gpu, 0),
      numberOr(asObject(node?.needs).gpu, 0),
    );
    const devText = devs.map((d) => String(d)).join(',');
    let label = '';
    if (heldGpu > 0 || unconfirmed) {
      label = devText !== ''
        ? t('ws.gpuJob.chipHeldDevices', { count: Math.max(1, heldGpu || allocatedCount), devices: devText })
        : t('ws.gpuJob.chipHeldCount', { count: Math.max(1, heldGpu || allocatedCount) });
    } else {
      label = devText !== ''
        ? t('ws.gpuJob.chipReleasedDevices', { count: Math.max(1, allocatedCount), devices: devText })
        : t('ws.gpuJob.chipReleasedCount', { count: Math.max(1, allocatedCount) });
    }
    return {
      kind: 'gpu_job',
      requestedGpu: allocatedCount,
      heldGpu,
      unconfirmed,
      devices: devs.map((d) => String(d)),
      label,
    };
  }
  if (nodeCpuOnlyOf(node)) {
    return {
      kind: 'cpu_only',
      requestedGpu: 0,
      heldGpu: 0,
      unconfirmed: false,
      devices: [],
      label: t('ws.gpu.cpuOnlyChip'),
    };
  }
  const cfg = project ? projectConfig(project) : {};
  const execution = asObject(node?.execution);
  const scope = isOnDemandScopeCompatible({
    executionMode: cfg.executionMode,
    devicePolicy: cfg.devicePolicy,
    workerSandboxMode: cfg.workerSandboxMode,
    driver: firstString(execution.driver) || 'dsh',
    kind: firstString(asObject(node).kind) || 'experiment',
  });
  const onDemand = cfg.gpuMode === 'on_demand' && scope.eligible;
  const requestedGpu = nodeRequestedGpuOf(node);
  const needsGpu = numberOr(asObject(node?.needs).gpu, 0);
  const heldGpu = numberOr(asObject(node?.resourcesHeld).gpu, numberOr(asObject(node?.lease?.resources).gpu, 0));
  if (onDemand && needsGpu === 0 && requestedGpu > 0) {
    return {
      kind: 'on_demand',
      requestedGpu,
      heldGpu,
      unconfirmed: false,
      devices: [],
      label: t('ws.gpu.onDemandDual', { requested: requestedGpu, held: heldGpu }),
    };
  }
  if (requestedGpu > 0 && requestedGpu !== needsGpu) {
    return {
      kind: 'dual',
      requestedGpu,
      heldGpu,
      unconfirmed: false,
      devices: [],
      label: t('ws.gpu.onDemandDual', { requested: requestedGpu, held: heldGpu }),
    };
  }
  return {
    kind: 'standard',
    requestedGpu: Math.max(requestedGpu, needsGpu),
    heldGpu,
    unconfirmed: false,
    devices: [],
    label: '',
  };
}

/** Concise scope & compatibility notice for gpuMode selectors. */
function GpuModeScopeHint({ blocked, reasonKey, t }) {
  return h(
    'div',
    { className: 'rl-gpumode-scope' },
    blocked && reasonKey
      ? h('p', { className: 'rl-hint' }, t(reasonKey))
      : null,
    h('p', { className: 'rl-hint' }, t('gpuMode.scope.summary')),
  );
}

/** Dedicated inspector view for a `kind: 'gpu_job'` child node. */
function GpuJobInspectorSection({ node, nodes, busy, loadingDetail = false, detailFailed = false, onRetryDetail = null, onCancel, onSelectNode, t }) {
  const job = nodeGpuJobOf(node) || {};
  const status = nodeStatusOf(node);
  const parentId = firstString(asObject(node).parentId, job.parentNodeId);
  const parentNode = parentId !== '' ? asArray(nodes).find((n) => nodeIdOf(n) === parentId) ?? null : null;
  const lease = asObject(node?.lease);
  const devices = asArray(job.allocatedDevices).length > 0
    ? asArray(job.allocatedDevices)
    : asArray(lease.physicalDevices);
  const heldGpu = gpuJobHeldGpuOf(node);
  const allocatedCount = Math.max(
    heldGpu,
    numberOr(job.gpu, 0),
    numberOr(asObject(node?.needs).gpu, 0),
  );
  const durationText = finiteNumber(job.durationMs) !== null
    ? t('ws.gpuJob.durationSeconds', { seconds: String(Math.round((job.durationMs / 100)) / 10) })
    : t('common.none');
  const unconfirmed = gpuJobIsUnconfirmedOf(node);
  const occupancyText = heldGpu > 0 || unconfirmed
    ? t('ws.gpuJob.occupancyHeld', { count: Math.max(1, heldGpu || allocatedCount) })
    : t('ws.gpuJob.occupancyReleased');
  const stdoutTail = firstString(job.stdoutTail);
  const stderrTail = firstString(job.stderrTail);
  const commandText = firstString(job.command, nodePromptOf(node));
  const brokerRaw = firstString(job.broker, lease.broker) || 'local-pool';
  const brokerText = brokerRaw === 'cluster'
    ? t('ws.gpuJob.brokerCluster')
    : (brokerRaw === 'opensandbox' ? t('ws.gpuJob.brokerOpenSandbox') : t('ws.gpuJob.brokerLocal'));
  const isolationRaw = firstString(job.isolation);
  const isolationText = isolationRaw === 'cgroup'
    ? t('ws.gpuJob.isolationCgroup')
    : (isolationRaw === 'opensandbox'
      ? t('ws.gpuJob.isolationOpenSandbox')
      : (isolationRaw === 'env' ? t('ws.gpuJob.isolationEnv') : ''));

  return h(
    'div',
    { className: 'rl-section rl-gpujob-inspector', 'data-testid': 'gpu-job-inspector' },
    h('h3', { className: 'rl-section-title' }, t('ws.gpuJob.detailTitle')),
    h('p', { className: 'rl-hint' }, t('ws.gpuJob.detailHint')),
    unconfirmed
      ? h('p', { className: 'rl-error-text', role: 'alert', 'data-testid': 'gpu-job-unconfirmed-banner' },
          gpuJobUnconfirmedReasonTextOf(node, t))
      : null,
    parentId !== ''
      ? h('div', { className: 'rl-form-row', style: { marginBottom: '6px' } },
          h(LabInfoRow, {
            label: t('ws.inspector.parent'),
            value: parentNode ? (parentId + ' · ' + nodeTitleOf(parentNode, t)) : parentId,
            mono: !parentNode,
          }),
          typeof onSelectNode === 'function'
            ? h(LabButton, {
                label: t('ws.gpuJob.openParent'),
                variant: 'ghost',
                onClick: () => onSelectNode(parentId),
              })
            : null)
      : null,
    h(LabInfoRow, { label: t('ws.gpuJob.jobId'), value: firstString(job.jobId, nodeIdOf(node)), mono: true }),
    h(LabInfoRow, { label: t('ws.gpuJob.broker'), value: brokerText }),
    isolationText !== '' ? h(LabInfoRow, { label: t('ws.gpuJob.isolation'), value: isolationText }) : null,
    h(LabInfoRow, { label: t('ws.gpuJob.occupancy'), value: occupancyText }),
    h(LabInfoRow, { label: t('ws.gpuJob.gpuCount'), value: String(allocatedCount) }),
    h(LabInfoRow, { label: t('ws.gpuJob.allocatedDevices'), value: devices.length > 0 ? devices.join(', ') : t('common.none'), mono: true }),
    h(LabInfoRow, { label: t('ws.gpuJob.duration'), value: durationText, mono: true }),
    job.exitCode !== undefined && job.exitCode !== null
      ? h(LabInfoRow, { label: t('ws.gpuJob.exitCode'), value: String(job.exitCode), mono: true })
      : null,
    firstString(job.cwd) !== ''
      ? h(LabInfoRow, { label: t('ws.gpuJob.cwd'), value: firstString(job.cwd), mono: true })
      : null,
    status === 'running' && typeof onCancel === 'function'
      ? h('div', { className: 'rl-form-actions', style: { marginTop: '8px' } },
          h(LabButton, {
            label: t('ws.gpuJob.cancel'),
            variant: 'danger',
            disabled: busy === true,
            onClick: () => onCancel(nodeIdOf(node)),
          }))
      : null,
    loadingDetail
      ? h('p', { className: 'rl-hint', role: 'status' }, t('ws.gpuJob.loadingLogs'))
      : null,
    detailFailed
      ? h('div', { className: 'rl-form-row' },
          h('span', { className: 'rl-error-text', role: 'alert' }, t('ws.inspector.detailUnavailable')),
          typeof onRetryDetail === 'function'
            ? h(LabButton, { label: t('common.retry'), variant: 'ghost', onClick: onRetryDetail })
            : null)
      : null,
    commandText !== ''
      ? h('div', { className: 'rl-report-section' },
          h('h4', { className: 'rl-report-section-title' }, t('ws.gpuJob.command')),
          h('pre', { className: 'rl-execution-text' }, commandText))
      : null,
    stdoutTail !== ''
      ? h('div', { className: 'rl-report-section' },
          h('h4', { className: 'rl-report-section-title' }, t('ws.gpuJob.stdout')),
          h('pre', { className: 'rl-execution-text' }, stdoutTail))
      : null,
    stderrTail !== ''
      ? h('div', { className: 'rl-report-section' },
          h('h4', { className: 'rl-report-section-title' }, t('ws.gpuJob.stderr')),
          h('pre', { className: 'rl-execution-text' }, stderrTail))
      : null,
  );
}

/** Parent experiment inspector section listing its persistent `gpu_job` children + summaries. */
function ParentGpuJobsSection({ node, nodes, onSelectNode, t }) {
  const parentId = nodeIdOf(node);
  const childNodes = asArray(nodes)
    .filter((candidate) => nodeIsGpuJobOf(candidate)
      && (firstString(candidate?.parentId, candidate?.gpuJob?.parentNodeId) === parentId));
  const seenJobIds = new Set();
  const rows = [];
  for (const child of childNodes) {
    const job = nodeGpuJobOf(child) || {};
    const jobKey = firstString(job.jobId, nodeIdOf(child));
    if (jobKey) seenJobIds.add(jobKey);
    const devs = asArray(job.allocatedDevices).length > 0
      ? asArray(job.allocatedDevices)
      : asArray(asObject(child?.lease).physicalDevices);
    const heldGpu = gpuJobHeldGpuOf(child);
    const unconfirmed = gpuJobIsUnconfirmedOf(child);
    rows.push({
      key: nodeIdOf(child) || jobKey,
      nodeId: nodeIdOf(child),
      label: firstString(job.label, child.title, nodeIdOf(child)),
      status: firstString(child.status, job.status),
      devices: devs,
      heldGpu,
      durationMs: job.durationMs,
      exitCode: job.exitCode,
      unconfirmed,
    });
  }
  for (const summary of asArray(node?.gpuJobs).slice(-20)) {
    const jobKey = firstString(summary?.jobId);
    if (jobKey && seenJobIds.has(jobKey)) continue;
    const unconfirmed = summary?.killSurvived === true || summary?.releaseUnconfirmed === true;
    rows.push({
      key: jobKey || String(rows.length),
      nodeId: firstString(summary?.nodeId),
      label: firstString(summary?.label, jobKey),
      status: firstString(summary?.status),
      devices: asArray(summary?.allocatedDevices),
      heldGpu: unconfirmed ? Math.max(1, numberOr(summary?.gpu, 1)) : 0,
      durationMs: summary?.durationMs,
      exitCode: summary?.exitCode,
      unconfirmed,
    });
  }
  if (rows.length === 0) return null;
  const recent = rows.slice(-12).reverse();
  return h(
    'div',
    { className: 'rl-section', 'data-testid': 'parent-gpu-jobs' },
    h('h3', { className: 'rl-section-title' }, t('ws.gpuJobs.title')),
    recent.map((row) => {
      const statusText = gpuJobStatusLabelOf(row.status, t);
      const devText = row.devices.length > 0 ? row.devices.join(',') : t('common.none');
      const occupancyTag = row.heldGpu > 0 || row.unconfirmed
        ? t('ws.gpuJob.occupancyHeld', { count: Math.max(1, row.heldGpu || row.devices.length || 1) })
        : t('ws.gpuJob.occupancyReleased');
      const durText = finiteNumber(row.durationMs) !== null
        ? t('ws.gpuJob.durationSeconds', { seconds: String(Math.round(row.durationMs / 1000)) })
        : t('ws.gpuJob.durationRunning');
      const exitPart = row.exitCode !== undefined && row.exitCode !== null
        ? ' · ' + t('ws.gpuJob.exitCodeChip', { code: String(row.exitCode) })
        : '';
      return h(
        'div',
        { key: row.key, className: 'rl-field', style: { marginBottom: '6px' } },
        h(LabInfoRow, {
          label: row.label + ' (' + statusText + ')' + (row.unconfirmed ? ' · ' + t('ws.gpuJob.unconfirmedBadge') : ''),
          value: t('ws.gpuJob.summaryRow', { devices: devText, occupancy: occupancyTag, duration: durText }) + exitPart,
          mono: true,
        }),
        row.nodeId !== '' && typeof onSelectNode === 'function'
          ? h(LabButton, {
              label: t('ws.gpuJob.inspectChild', { id: row.nodeId }),
              variant: 'ghost',
              onClick: () => onSelectNode(row.nodeId),
            })
          : null,
      );
    }),
  );
}

/**
 * Aggregate persistent `gpu_job` child nodes by parent experiment node id so
 * parent DAG cards show live GPU job activity even when historical gpu_job
 * cards are collapsed off the canvas.
 */
function summarizeGpuJobsByParent(nodes) {
  const byParent = new Map();
  for (const node of asArray(nodes)) {
    if (!nodeIsGpuJobOf(node)) continue;
    const parentId = firstString(node?.parentId, node?.gpuJob?.parentNodeId);
    if (parentId === '') continue;
    let stats = byParent.get(parentId);
    if (stats === undefined) {
      stats = { total: 0, running: 0, unconfirmed: 0 };
      byParent.set(parentId, stats);
    }
    stats.total += 1;
    if (nodeStatusOf(node) === 'running') stats.running += 1;
    if (gpuJobIsUnconfirmedOf(node)) stats.unconfirmed += 1;
  }
  return byParent;
}

/**
 * Filter DAG canvas nodes/edges for `gpu_job` collapse mode: when collapsed,
 * keep every experiment/merge node plus any `gpu_job` that is actively running,
 * has unconfirmed cleanup, or is currently selected so live GPU holds and
 * inspector jumps are never hidden while 40–200 completed tool runs stay tidy.
 */
function filterDagCanvasGraph(nodes, edges, { showGpuJobs = false, selectedId = null } = {}) {
  const allNodes = asArray(nodes);
  const allEdges = asArray(edges);
  let totalGpuJobs = 0;
  for (const node of allNodes) {
    if (nodeIsGpuJobOf(node)) totalGpuJobs += 1;
  }
  if (showGpuJobs === true || totalGpuJobs === 0) {
    return { nodes: allNodes, edges: allEdges, totalGpuJobs, hiddenGpuJobs: 0 };
  }
  const keptNodes = [];
  const keptIds = new Set();
  let hiddenGpuJobs = 0;
  for (const node of allNodes) {
    const id = nodeIdOf(node);
    if (nodeIsGpuJobOf(node)) {
      const keep = nodeStatusOf(node) === 'running'
        || gpuJobIsUnconfirmedOf(node)
        || (selectedId !== null && id === selectedId);
      if (!keep) {
        hiddenGpuJobs += 1;
        continue;
      }
    }
    keptNodes.push(node);
    if (id !== '') keptIds.add(id);
  }
  const keptEdges = allEdges.filter((edge) => keptIds.has(edge?.from) && keptIds.has(edge?.to));
  return { nodes: keptNodes, edges: keptEdges, totalGpuJobs, hiddenGpuJobs };
}

/** Compact parent-card subtitle suffix describing its `gpu_job` children. */
function formatParentGpuJobsBadge(stats, t) {
  if (!stats || !(stats.total > 0)) return '';
  const base = stats.running > 0
    ? t('ws.dag.parentGpuRunning', { running: stats.running, total: stats.total })
    : t('ws.dag.parentGpuCount', { total: stats.total });
  return stats.unconfirmed > 0 ? base + ' ⚠' : base;
}
