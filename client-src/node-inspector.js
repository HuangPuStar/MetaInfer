/** Tab order of the node detail window. */
const NODE_WINDOW_TABS = Object.freeze(['summary', 'edit', 'exec', 'report', 'stats']);

/**
 * Split the inspector body into contiguous tab slices.
 *
 * Derived from the body length instead of hardcoded indices: a section added to
 * the inspector must never silently fall outside every tab. The union always
 * covers [0, count) exactly once (asserted by the window probe).
 */
function inspectorSectionIndexes(count) {
  const out = { summary: [], edit: [], exec: [], report: [], stats: [] };
  if (!(count > 0)) return out;
  const per = Math.ceil(count / NODE_WINDOW_TABS.length);
  for (let index = 0; index < count; index += 1) {
    const tab = NODE_WINDOW_TABS[Math.min(NODE_WINDOW_TABS.length - 1, Math.floor(index / per))];
    out[tab].push(index);
  }
  return out;
}

function hasPromptBody(node) {
  return node?.lean !== true && node?.promptComplete !== false && typeof node?.prompt === 'string'
    && (finiteNumber(node.promptChars) ?? 0) <= node.prompt.length;
}

function NodeInspector({ project, nodes, edges = [], node: summary, now, busyKey, onSave, onAction, onSelectNode = null, onOpenSession, onOpenFiles, onContinue, onSuccessor, onProposalAction, onOpenRun, onRetryRequest, onOpenMergeCreate, onFinishMerge, onEscalate, modelOptions, modelProviders, clusterEnabled, section = null, t }) {
  // A separate fetch per open window avoids replacing another node's full
  // prompt with its 400-character index row when selection changes.
  const projectId = projectIdOf(project);
  const nodeKey = nodeIdOf(summary);
  const isSummaryGpuJob = nodeIsGpuJobOf(summary);
  const needsFull = !!summary && (
    !hasPromptBody(summary)
    || summary.reportAvailable === true
    || (isSummaryGpuJob && (summary.lean === true || summary.gpuJob?.logsAvailable === true))
  );
  const [detail, setDetail] = React.useState(null);
  const [retryDetail, setRetryDetail] = React.useState(0);
  const detailKey = `${projectId}:${nodeKey}:${summary?.rev ?? summary?.timestamps?.updatedAt ?? ''}:${summary?.status}:${retryDetail}`;
  React.useEffect(() => {
    if (!needsFull || !nodeKey || !projectId) return undefined;
    const controller = new AbortController();
    api.fetchNode(projectId, nodeKey, controller.signal, t)
      .then((data) => {
        if (controller.signal.aborted) return;
        const baseNode = data?.node ?? data;
        const full = baseNode && typeof baseNode === 'object'
          ? {
              ...baseNode,
              ...(typeof data?.sealed === 'boolean' ? { sealed: data.sealed } : {}),
              ...(typeof data?.isLeaf === 'boolean' ? { isLeaf: data.isLeaf } : {}),
            }
          : baseNode;
        if (nodeIdOf(full) !== nodeKey || (full?.projectId && full.projectId !== projectId) || (!isSummaryGpuJob && !hasPromptBody(full))
          || (summary.rev != null && full.rev != null && full.rev < summary.rev)) {
          setDetail({ key: detailKey, failed: true });
          return;
        }
        setDetail({ key: detailKey, node: full });
      })
      .catch(error => { reportClientFault('inspector.detail', error); if (!controller.signal.aborted) setDetail({ key: detailKey, failed: true }); });
    return () => controller.abort();
  }, [projectId, nodeKey, detailKey, needsFull, isSummaryGpuJob, t]);
  const currentDetail = needsFull && detail?.key === detailKey ? detail : null;
  const node = currentDetail?.node ?? summary;
  const completePrompt = hasPromptBody(node) && (!needsFull || !!currentDetail?.node);
  const aliveRef = React.useRef(true);
  React.useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);
  const [lineageBusy, setLineageBusy] = React.useState(false);
  const [lineageError, setLineageError] = React.useState('');
  const [lineagePreview, setLineagePreview] = React.useState(null);
  const [lineageBox, setLineageBox] = React.useState({ x: 220, y: 96, w: 720, h: 560, min: false, z: 34 });
  const downloadLineage = React.useCallback(async () => {
    if (node === null || lineageBusy) return;
    setLineageBusy(true);
    setLineageError('');
    try {
      const id = nodeIdOf(node);
      const report = buildLineageReport(project, id, nodes, edges, t);
      if (report === null) throw new Error(t('ws.lineage.empty'));
      const blob = new Blob([report.text], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = report.fileName;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (reason) {
      if (aliveRef.current) setLineageError(describeError(reason, t));
    } finally {
      if (aliveRef.current) setLineageBusy(false);
    }
  }, [node, nodes, edges, project, lineageBusy, t]);
  const openLineagePreview = React.useCallback(() => {
    if (node === null) return;
    try {
      const id = nodeIdOf(node);
      const report = buildLineageReport(project, id, nodes, edges, t);
      if (report === null) { setLineageError(t('ws.lineage.empty')); return; }
      setLineageError('');
      setLineagePreview(report);
    } catch (reason) {
      setLineageError(describeError(reason, t));
    }
  }, [node, nodes, edges, project, t]);
  const [promptDraft, setPromptDraft] = React.useState('');
  const [criteriaDraft, setCriteriaDraft] = React.useState('');
  const [timeboxDraft, setTimeboxDraft] = React.useState('');
  const [savingField, setSavingField] = React.useState('');
  const [saved, setSaved] = React.useState(false);
  const [saveError, setSaveError] = React.useState('');
  const [deliverBusy, setDeliverBusy] = React.useState(false);
  const [deliverNote, setDeliverNote] = React.useState('');
  const [modelDraft, setModelDraft] = React.useState(null);

  const nodeHydrationKey = node === null ? '' : `${nodeKey}:${completePrompt ? 'full' : 'partial'}:${node.rev ?? node.timestamps?.updatedAt ?? ''}`;
  const [hydratedKey, setHydratedKey] = React.useState('');
  const syncedBaselineRef = React.useRef({ key: '', prompt: '', criteria: '', timebox: '' });

  React.useEffect(() => {
    setHydratedKey(completePrompt ? nodeHydrationKey : '');
    if (node === null) {
      setPromptDraft('');
      setCriteriaDraft('');
      setTimeboxDraft('');
      setModelDraft(null);
      setSaved(false);
      setSaveError('');
      setDeliverBusy(false);
      setDeliverNote('');
      syncedBaselineRef.current = { key: '', prompt: '', criteria: '', timebox: '' };
      return;
    }
    const baseline = syncedBaselineRef.current;
    const switchedNode = baseline.key !== nodeKey;
    const nextPrompt = completePrompt ? nodePromptOf(node) : (switchedNode ? '' : baseline.prompt);
    const nextCriteria = completePrompt ? nodeSuccessCriteriaOf(node) : (switchedNode ? '' : baseline.criteria);
    const nextTimebox = String(nodeTimeboxMinutesOf(node, project));
    if (switchedNode) {
      setModelDraft(nodeModelOf(node));
      setPromptDraft(nextPrompt);
      setCriteriaDraft(nextCriteria);
      setTimeboxDraft(nextTimebox);
      setSaved(false);
      setSaveError('');
      setDeliverBusy(false);
      setDeliverNote('');
    } else {
      // Capture the previous baseline before the batched updates run.
      if (completePrompt && !baseline.complete) setModelDraft(nodeModelOf(node));
      setPromptDraft((prev) => (prev === baseline.prompt ? nextPrompt : prev));
      setCriteriaDraft((prev) => (prev === baseline.criteria ? nextCriteria : prev));
      setTimeboxDraft((prev) => (prev === baseline.timebox ? nextTimebox : prev));
    }
    syncedBaselineRef.current = { key: nodeKey, complete: completePrompt, prompt: nextPrompt, criteria: nextCriteria, timebox: nextTimebox };
  }, [nodeKey, nodeHydrationKey]); // eslint-disable-line react-hooks/exhaustive-deps

  if (node === null) {
    return h(
      'aside',
      { className: 'rl-inspector', 'aria-label': t('ws.inspector.title') },
      h('h2', { className: 'rl-card-title' }, t('ws.inspector.title')),
      h('p', { className: 'rl-inspector-empty' }, t('ws.inspector.empty')),
    );
  }

  const status = nodeStatusOf(node);
  const isGpuJobNode = nodeIsGpuJobOf(node);
  const gpuSummary = nodeEffectiveGpuSummaryOf(node, project, t);
  const editable = !isGpuJobNode && (status === 'planned' || status === 'proposed');
  const maxMinutes = Math.min(Math.round(projectMaxTimeoutMinutes(project)),
    executionLimits(projectConfig(project).executionMode, project?.executionModes).minutes);
  const timestamps = nodeTimestampsOf(node);
  const createdBy = nodeCreatedByOf(node);
  const createdByLabel = createdBy === ''
    ? ''
    : (['user', 'advisor', 'seed'].indexOf(createdBy) >= 0 ? t('createdBy.' + createdBy) : createdBy);
  const errorMessage = firstString(nodeErrorOf(node).message);
  const cancelReasonText = nodeCancelReasonTextOf(node);
  const nodeKeyId = nodeIdOf(node);
  const busy = typeof busyKey === 'string' && busyKey.endsWith(':' + nodeKeyId);
  const countdown = countdownOf(nodeDeadlineOf(node), now);
  const nodeReport = nodeReportOf(node);
  const reportText = nodeReportTextOf(node);
  const termination = nodeTerminationOf(node);
  const followUps = nodeFollowUpsOf(node);
  const held = nodeResourcesHeldOf(node);
  const heldEntries = Object.keys(held)
    .map((key) => ({ key, amount: numberOr(held[key], 0) }))
    .filter((entry) => entry?.amount > 0);
  const sealedNode = nodeSealedFlagOf(node);
  const leafAndOpen = nodeIsLeafOf(node, nodes) && !sealedNode;
  const proposal = nodeProposalOf(node);
  const isMergeNode = nodeIsMergeOf(node);
  const nodeUsage = nodeUsageOf(node);
  const lastReportText = firstString(asObject(node).lastReport);
  const resolvedModel = nodeModelResolvedOf(node);
  const resolvedModelLabel = modelLabelOf(resolvedModel);
  const resolvedModelSource = firstString(asObject(resolvedModel).source);
  const nodeCost = nodeCostUsdOf(node);
  const nodeCostPriced = nodeCostPricedOf(node);
  const attempts = nodeAttemptsOf(node);
  const lease = nodeLeaseOf(node);
  const remote = nodeRemoteOf(node);
  const leaseMachines = nodeLeaseMachinesOf(node);
  const isFleet = remote !== null || leaseMachines.length > 1;
  const wait = nodeResourceWaitOf(node);
  const waiting = wait !== null;
  const blocked = busy || waiting;

  const promptEditable = editable && completePrompt && hydratedKey === nodeHydrationKey;
  const promptChanged = promptDraft.trim() !== nodePromptOf(node).trim();
  const criteriaChanged = criteriaDraft.trim() !== nodeSuccessCriteriaOf(node).trim();
  const savePrompt = async () => {
    if (!promptEditable || savingField !== '' || (!promptChanged && !criteriaChanged)) return;
    const prompt = promptDraft.trim();
    if (promptChanged && !prompt) {
      setSaveError(t('ws.inspector.promptRequired'));
      setSaved(false);
      return;
    }
    setSavingField('prompt');
    setSaveError('');
    const result = await onSave({
      ...(promptChanged ? { prompt } : {}),
      ...(criteriaChanged ? { successCriteria: criteriaDraft.trim() } : {}),
    });
    if (!aliveRef.current) return;
    setSavingField('');
    if (result?.ok) {
      setSaved(true);
    } else {
      setSaved(false);
      setSaveError(result?.error || t('ws.inspector.error'));
    }
  };
  const saveModel = async () => {
    if (!promptEditable || savingField !== '') return;
    setSavingField('model');
    setSaveError('');
    const payload = modelPayloadOf(modelDraft);
    if (payload === undefined) {
      setSavingField('');
      setSaved(false);
      setSaveError(t('ws.model.inheritHint'));
      return;
    }
    const result = await onSave({ model: payload });
    if (!aliveRef.current) return;
    setSavingField('');
    if (result?.ok) setSaved(true);
    else {
      setSaved(false);
      setSaveError(result?.error || t('ws.inspector.error'));
    }
  };
  const saveTimebox = async () => {
    if (!promptEditable || savingField !== '') return;
    const minutes = parseInteger(timeboxDraft, 0);
    if (minutes < 1 || minutes > maxMinutes) {
      setSaveError(t('ws.inspector.timebox.invalid', { max: maxMinutes }));
      setSaved(false);
      return;
    }
    setSavingField('timebox');
    setSaveError('');
    const result = await onSave({ timeboxMinutes: minutes });
    if (!aliveRef.current) return;
    setSavingField('');
    if (result?.ok) {
      setSaved(true);
    } else {
      setSaved(false);
      setSaveError(result?.error || t('ws.inspector.error'));
    }
  };

  if (isGpuJobNode) {
    const gpuSections = [
      h(GpuJobInspectorSection, {
        node,
        nodes,
        busy,
        loadingDetail: needsFull && currentDetail === null,
        detailFailed: currentDetail?.failed === true,
        onRetryDetail: () => setRetryDetail((value) => value + 1),
        onCancel: (id) => onAction('node.cancel', id),
        onSelectNode,
        t,
      }),
      termination !== null
        ? h(
            'div',
            { className: 'rl-section' },
            h('h3', { className: 'rl-section-title' }, t('ws.termination.title')),
            h(TerminationPanel, { termination, onOpenRun, t }),
          )
        : null,
      h(
        'div',
        { className: 'rl-section' },
        h('h3', { className: 'rl-section-title' }, t('ws.inspector.timestamps')),
        h(LabInfoRow, { label: t('ws.inspector.createdAt'), value: formatDateTime(timestamps.createdAt, t) }),
        finiteNumber(timestamps.startedAt) !== null
          ? h(LabInfoRow, { label: t('ws.inspector.startedAt'), value: formatDateTime(timestamps.startedAt, t) })
          : null,
        finiteNumber(timestamps.completedAt) !== null
          ? h(LabInfoRow, { label: t('ws.inspector.completedAt'), value: formatDateTime(timestamps.completedAt, t) })
          : null,
      ),
      errorMessage || firstString(nodeErrorOf(node).code) !== ''
        ? h(
            'div',
            { className: 'rl-section' },
            h('h3', { className: 'rl-section-title' }, t('ws.inspector.errorLabel')),
            h(LabErrorAlert, {
              ...formatClientErrorParts(nodeErrorOf(node), t),
              t,
            }),
          )
        : null,
    ].filter(Boolean);
    return h(
      'aside',
      { className: 'rl-inspector' + (section ? ' rl-inspector-sectioned' : ''), 'aria-label': t('ws.inspector.title') },
      h(
        'div',
        { className: 'rl-inspector-head' },
        h('h2', { className: 'rl-inspector-title' }, nodeTitleOf(node, t)),
        h('span', { className: 'rl-chip rl-chip-merge' }, t('ws.gpuJob.badge')),
        h(
          'span',
          { className: 'rl-status-pill' + (status === 'failed' ? ' rl-status-failed' : '') },
          h(StatusDot, { status }),
          gpuJobStatusLabelOf(status, t),
        ),
        h('span', { className: 'rl-inspector-id' }, nodeIdOf(node)),
      ),
      ...gpuSections,
    );
  }

  // The inspector body is a flat list of sections; a floating window shows one
  // slice per tab so the operator does not scroll one endless column.
  const inspectorBody = [
    gpuSummary.label !== ''
      ? h(
          'div',
          { className: 'rl-section' },
          h('h3', { className: 'rl-section-title' }, t('ws.gpu.accountingTitle')),
          h('p', { className: 'rl-hint' }, gpuSummary.label),
        )
      : null,
    proposal !== null
      ? h(ProposalPanel, { proposal, t })
      : null,
    resolvedModelLabel !== '' || editable
      ? h(
          'div',
          { className: 'rl-section' },
          h('h3', { className: 'rl-section-title' }, t('ws.model.title')),
          h(LabInfoRow, { label: t('ws.model.resolved'), value: resolvedModelLabel || t('ws.model.none'), mono: true }),
          resolvedModelSource !== ''
            ? h(LabInfoRow, { label: t('ws.model.source'), value: t(modelSourceLabelKeyOf(resolvedModelSource)) })
            : null,
          editable
            ? h(ModelPicker, { model: modelDraft, onChange: setModelDraft, modelOptions, modelProviders, disabled: !promptEditable || savingField !== '', t })
            : null,
          editable
            ? h(
                'div',
                { className: 'rl-form-actions' },
                h(LabButton, {
                  label: savingField === 'model' ? t('ws.settings.saving') : t('ws.inspector.saveModel'),
                  disabled: !promptEditable || savingField !== '',
                  onClick: saveModel,
                }),
              )
            : null,
        )
      : null,
    waiting
      ? h(
          'div',
          { className: 'rl-merge-panel rl-wait-panel' },
          h('p', { className: 'rl-merge-title' }, t('ws.cluster.nodeWait', {
            pool: firstString(wait.pool) || 'gpu',
            amount: numberOr(wait.amount, 0),
          })),
          finiteNumber(wait.position) !== null
            ? h(LabInfoRow, { label: t('ws.cluster.queueTitle'), value: t('ws.cluster.nodeWaitPosition', { position: numberOr(wait.position, 0) }) })
            : null,
          firstString(wait.machineId) ? h(LabInfoRow, { label: t('ws.cluster.machine'), value: firstString(wait.machineId), mono: true }) : null,
          h('p', { className: 'rl-hint' }, t('ws.cluster.waitHint')),
          clusterEnabled === true ? h('p', { className: 'rl-hint' }, t('ws.cluster.waitSchedulerHint')) : null,
          status === 'planned' ? h(LabButton, {
            label: t('ws.cancel.queue'), variant: 'ghost', disabled: busy,
            onClick: () => onAction('node.cancel', nodeKeyId),
          }) : null,
        )
      : null,
    lease !== null
      ? h(
          'div',
          { className: 'rl-merge-panel' },
          h('p', { className: 'rl-merge-title' }, t('ws.cluster.lease')),
          h(LabInfoRow, { label: t('ws.cluster.machine'), value: firstString(lease.machineId) || '—', mono: true }),
          h(LabInfoRow, { label: t('ws.cluster.devices'), value: stringListOf(lease.deviceIds).join(', ') || '—' }),
          finiteNumber(lease.expiresAt) !== null
            ? h(LabInfoRow, { label: t('ws.cluster.leaseExpiresLabel'), value: formatDateTime(lease.expiresAt, t) })
            : null,
        )
      : null,
    isFleet
      ? h(
          'div',
          { className: 'rl-merge-panel rl-fleet-panel' },
          h('p', { className: 'rl-merge-title' }, t('ws.fleet.panel')),
          h(LabInfoRow, {
            label: t('ws.fleet.placement'),
            value: firstString(asObject(lease).placement) === 'fleet' || remote !== null ? t('ws.fleet.placement.fleet') : t('ws.fleet.placement.local'),
          }),
          leaseMachines.length > 0
            ? h(
                'div',
                { className: 'rl-report-section' },
                h('h4', { className: 'rl-report-section-title' }, t('ws.fleet.machines')),
                leaseMachines.map((group, index) => h(
                  'div',
                  { key: firstString(group.machineId) || 'group-' + index, className: 'rl-merge-parent' },
                  h('span', { className: 'rl-merge-parent-title' }, firstString(group.machineId) || '—'),
                  h('span', { className: 'rl-merge-parent-meta' }, stringListOf(group.deviceIds).join(', ')),
                  fleetLabelChipsOf(group.labels).length > 0
                    ? h(
                        'div',
                        { className: 'rl-project-chips' },
                        h('span', { className: 'rl-hint' }, t('ws.fleet.labels') + ':'),
                        fleetLabelChipsOf(group.labels).map((labelChip) => h(
                          'span',
                          { key: labelChip.key, className: 'rl-chip rl-chip-mono' },
                          labelChip.text,
                        )),
                      )
                    : null,
                )),
              )
            : (remote !== null
                ? h(LabInfoRow, { label: t('ws.fleet.machines'), value: stringListOf(remote.machineIds).join(', ') || '—' })
                : null),
          remote !== null && finiteNumber(remote.masterPort) !== null
            ? h(LabInfoRow, { label: t('ws.fleet.masterPort'), value: String(Math.round(numberOr(remote.masterPort, 0))) })
            : null,
          remote !== null && firstString(remote.dir) !== ''
            ? h(LabInfoRow, { label: t('ws.fleet.remoteDir'), value: firstString(remote.dir), mono: true })
            : null,
          h('p', { className: 'rl-hint' }, t('ws.fleet.workerHint')),
        )
      : null,
    waiting ? h('p', { className: 'rl-hint rl-wait-hint' }, t('ws.cluster.waitHint')) : null,
    (() => {
      const execution = asObject(node?.execution);
      const profile = firstString(execution.profile);
      const executionConfig = asObject(projectConfig(project).execution);
      const profiles = Object.keys(asObject(executionConfig.profiles));
      if (profile === '') return null;
      return h(
        'div',
        { className: 'rl-section' },
        h('h3', { className: 'rl-section-title' }, t('ws.execution.title')),
        h(LabInfoRow, { label: t('ws.execution.profile'), value: profile, mono: true }),
        h(LabInfoRow, { label: t('ws.execution.driver'), value: firstString(execution.driver) || 'dsh', mono: true }),
        h(LabInfoRow, { label: t('ws.execution.model'), value: firstString(execution.model) || 'native', mono: true }),
        editable && profiles.length > 0
          ? h(
              'div',
              { className: 'rl-form-row' },
              h(LabSelect, {
                value: profile,
                options: profiles.map((name) => ({ value: name, label: name })),
                disabled: savingField !== '',
                ariaLabel: t('ws.execution.profile'),
                onChange: (event) => {
                  const next = event?.target.value;
                  if (next === profile) return;
                  setSavingField('execution');
                  setSaveError('');
                  Promise.resolve(onSave({ executionProfile: next })).then((result) => {
                    if (!aliveRef.current) return;
                    setSavingField('');
                    if (result && result?.ok) setSaved(true);
                    else setSaveError(result?.error || t('ws.inspector.error'));
                  });
                },
              }),
            )
          : null,
        h('p', { className: 'rl-hint' }, t('ws.execution.profileHint')),
      );
    })(),
    h(ExecutionTraceSection, { projectId, node, t }),
    h(NativeSessionPanel, { node, onOpenSession: (sessionId, view) => onOpenSession(sessionId, view, nodeKeyId), onOpenFiles: () => onOpenFiles(nodeKeyId), t }),
    isMergeNode
      ? h(MergeSection, { node, nodes, busy, onFinish: () => onFinishMerge(nodeKeyId), t })
      : null,
    isMergeNode && lastReportText !== ''
      ? h(
          'div',
          { className: 'rl-section' },
          h('h3', { className: 'rl-section-title' }, t('ws.merge.lastReport')),
          h('p', { className: 'rl-text-prewrap' }, lastReportText),
        )
      : null,
    status === 'running'
      ? h(
          'div',
          { className: 'rl-running-panel' },
          h(
            'div',
            { className: 'rl-running-head' },
            h('span', { className: 'rl-spinner', 'aria-hidden': true }),
            h('span', null, t('ws.running.title')),
            countdown !== null
              ? h(
                  'span',
                  {
                    className: 'rl-running-time' + (countdown.overdue ? ' rl-running-time-overdue' : ''),
                  },
                  countdown.overdue
                    ? t('ws.running.overdue')
                    : t('ws.running.remaining', { time: countdown.text }),
                )
              : null,
          ),
          finiteNumber(nodeDeadlineOf(node)) !== null
            ? h(LabInfoRow, { label: t('ws.running.deadline'), value: formatDateTime(nodeDeadlineOf(node), t) })
            : null,
          heldEntries.length > 0
            ? h(
                'div',
                { className: 'rl-project-chips' },
                heldEntries.map((entry) =>
                  h('span', { key: entry?.key, className: 'rl-chip' }, t('ws.held', {
                    key: entry?.key,
                    held: entry?.amount,
                  }))),
              )
            : null,
          h('p', { className: 'rl-hint' }, t('ws.running.hint')),
        )
      : null,
    editable ? null : h('p', { className: 'rl-notice' }, t('ws.inspector.readonly', { status: t('status.' + status) })),

    h(
      'div',
      { className: 'rl-section' },
      h('h3', { className: 'rl-section-title' }, t('ws.inspector.prompt')),
      !completePrompt ? h('div', { className: 'rl-form-row' },
        currentDetail?.failed
          ? h('span', { role: 'alert', className: 'rl-error-text' }, t('ws.inspector.detailUnavailable'))
          : h('span', { role: 'status', className: 'rl-hint' }, t('common.loading')),
        currentDetail?.failed ? h(LabButton, { variant: 'ghost', label: t('common.retry'), onClick: () => setRetryDetail((value) => value + 1) }) : null) : null,
      h(LabTextarea, {
        value: promptDraft,
        placeholder: t('ws.inspector.prompt.placeholder'),
        ariaLabel: t('ws.inspector.prompt'),
        rows: 5,
        disabled: !promptEditable,
        onChange: (event) => {
          setPromptDraft(event?.target.value);
          setSaved(false);
          setSaveError('');
        },
      }),
      h('span', { className: 'rl-hint' }, t('ws.inspector.prompt.chars', { count: promptDraft.length })),
      h('span', { className: 'rl-label' }, t('ws.inspector.successCriteria')),
      h(LabTextarea, {
        value: criteriaDraft,
        placeholder: t('ws.inspector.successCriteria.placeholder'),
        ariaLabel: t('ws.inspector.successCriteria'),
        rows: 3,
        disabled: !promptEditable,
        onChange: (event) => {
          setCriteriaDraft(event?.target.value);
          setSaved(false);
          setSaveError('');
        },
      }),
      h(
        'div',
        { className: 'rl-form-actions' },
        h(LabButton, {
          label: savingField === 'prompt' ? t('ws.inspector.saving') : t('ws.inspector.savePrompt'),
          variant: 'primary',
          disabled: !promptEditable || savingField !== '' || (!promptChanged && !criteriaChanged),
          onClick: savePrompt,
        }),
      ),
    ),

    h(
      'div',
      { className: 'rl-section' },
      h('h3', { className: 'rl-section-title' }, t('ws.inspector.timebox')),
      h(
        'div',
        { className: 'rl-form-row' },
        h(LabInput, {
          type: 'number',
          value: timeboxDraft,
          disabled: !editable,
          ariaLabel: t('ws.inspector.timebox'),
          onChange: (event) => {
            setTimeboxDraft(event?.target.value);
            setSaved(false);
            setSaveError('');
          },
        }),
        h(LabButton, {
          label: savingField === 'timebox' ? t('ws.inspector.saving') : t('ws.inspector.saveTimebox'),
          disabled: !promptEditable || savingField !== '',
          onClick: saveTimebox,
        }),
      ),
      h('span', { className: 'rl-hint' }, t('ws.inspector.timebox.hint', { max: maxMinutes })),
    ),

    editable
      ? h(
          'div',
          { className: 'rl-section' },
          promptEditable && node.lean !== true ? h(NeedsEditor, {
            key: 'needs-' + nodeHydrationKey,
            node,
            project,
            busy,
            onSave: (needs) => onSave({ needs }),
            t,
          }) : h('p', { className: 'rl-hint' }, t(currentDetail?.failed ? 'ws.inspector.detailUnavailable' : 'common.loading')),
        )
      : null,

    saved ? h('span', { className: 'rl-saved' }, t('ws.inspector.saved')) : null,
    saveError ? h('p', { className: 'rl-error-text', role: 'alert' }, t('ws.inspector.error') + ': ' + saveError) : null,

    nodeReport !== null || reportText !== ''
      ? h(
          'div',
          { className: 'rl-section' },
          h('h3', { className: 'rl-section-title' }, t('ws.report.title')),
          nodeReport !== null
            ? h(ReportCard, { report: nodeReport, t })
            : h('p', { className: 'rl-text-prewrap' }, reportText),
        )
      : null,

    h(ExplainPanel, { key: 'explain-' + nodeKeyId, projectId: projectIdOf(project), nodeId: nodeKeyId, t }),

    termination !== null
      ? h(
          'div',
          { className: 'rl-section' },
          h('h3', { className: 'rl-section-title' }, t('ws.termination.title')),
          h(TerminationPanel, { termination, onOpenRun, t }),
        )
      : null,

    followUps.length > 0
      ? h(
          'div',
          { className: 'rl-section' },
          h('h3', { className: 'rl-section-title' }, t('ws.followUps.title')),
          h(FollowUpsList, { followUps, t }),
        )
      : null,

    nodeUsage !== null
      ? h(
          'div',
          { className: 'rl-section' },
          h('h3', { className: 'rl-section-title' }, t('ws.usage.title')),
          h(UsageRows, { usage: nodeUsage, t }),
        )
      : null,
    attempts.length > 0 || nodeCost !== null
      ? h(AttemptsPanel, { node, t })
      : null,

    h(
      'div',
      { className: 'rl-section' },
      h('h3', { className: 'rl-section-title' }, t('ws.inspector.git')),
      h(LabInfoRow, { label: t('ws.inspector.branch'), value: nodeBranchOf(node), mono: true }),
      h(LabInfoRow, { label: t('ws.inspector.worktree'), value: nodeWorktreeOf(node), mono: true }),
      h(LabInfoRow, { label: t('ws.inspector.baseCommit'), value: nodeBaseCommitOf(node), mono: true }),
      nodeHeadCommitOf(node) ? h(LabInfoRow, { label: t('ws.inspector.headCommit'), value: nodeHeadCommitOf(node), mono: true }) : null,
      nodeTagOf(node) ? h(LabInfoRow, { label: t('ws.inspector.tag'), value: nodeTagOf(node), mono: true }) : null,
      projectWorktreeRoot(project)
        ? h(LabInfoRow, { label: t('ws.inspector.worktreeRoot'), value: projectWorktreeRoot(project), mono: true })
        : null,
      nodeHeadCommitOf(node)
        ? h('div', { className: 'rl-form-actions', style: { marginTop: '8px' } },
            h(LabButton, {
              label: deliverBusy ? t('ws.deliver.running') : t('ws.deliver.button'),
              variant: 'ghost',
              disabled: deliverBusy,
              onClick: async () => {
                setDeliverBusy(true);
                setDeliverNote('');
                try {
                  const res = await api.command({ type: 'project.deliver', projectId: projectIdOf(project), nodeId: nodeKeyId, applyToWorkdir: true }, undefined, t);
                  if (!aliveRef.current) return;
                  if (res?.skipped === true || (res?.appliedToMain !== true && res?.branchUpdated === false)) {
                    setDeliverNote(res?.warning || t('ws.deliver.failed', { error: t('ws.deliver.skipped') }));
                  } else {
                    setDeliverNote(t('ws.deliver.done', { node: res?.nodeId || nodeKeyId, branch: res?.deliveryBranch || 'metainfer/deliver', applied: res?.appliedToMain ? t('common.yes') : t('common.no') }) + (res?.warning ? ' — ' + res.warning : ''));
                  }
                } catch (err) {
                  if (!aliveRef.current) return;
                  setDeliverNote(t('ws.deliver.failed', { error: describeError(err, t) }));
                } finally {
                  if (aliveRef.current) setDeliverBusy(false);
                }
              },
            }),
          )
        : null,
      deliverNote !== '' ? h('p', { className: 'rl-hint' }, deliverNote) : null,
    ),
    h(ParentGpuJobsSection, { node, nodes, onSelectNode, t }),

    h(
      'div',
      { className: 'rl-section' },
      h('h3', { className: 'rl-section-title' }, t('ws.inspector.timestamps')),
      h(LabInfoRow, { label: t('ws.inspector.parent'), value: parentTitleOf(node, nodes) || t('ws.node.root') }),
      createdByLabel ? h(LabInfoRow, { label: t('ws.inspector.createdBy'), value: createdByLabel }) : null,
      h(LabInfoRow, { label: t('ws.inspector.createdAt'), value: formatDateTime(timestamps.createdAt, t) }),
      finiteNumber(timestamps.lastActivityAt) !== null
        ? h(LabInfoRow, { label: t('ws.inspector.updatedAt'), value: formatDateTime(timestamps.lastActivityAt, t) })
        : null,
      finiteNumber(timestamps.startedAt) !== null
        ? h(LabInfoRow, { label: t('ws.inspector.startedAt'), value: formatDateTime(timestamps.startedAt, t) })
        : null,
      finiteNumber(timestamps.completedAt) !== null
        ? h(LabInfoRow, { label: t('ws.inspector.completedAt'), value: formatDateTime(timestamps.completedAt, t) })
        : null,
    ),

    errorMessage || firstString(nodeErrorOf(node).code) !== ''
      ? h(
          'div',
          { className: 'rl-section' },
          h('h3', { className: 'rl-section-title' }, t('ws.inspector.errorLabel')),
          h(LabErrorAlert, {
            ...formatClientErrorParts(nodeErrorOf(node), t),
            t,
          }),
        )
      : null,

    cancelReasonText
      ? h(
          'div',
          { className: 'rl-section' },
          h('h3', { className: 'rl-section-title' }, t('ws.inspector.cancelReason')),
          h('p', { className: 'rl-error-text' }, cancelReasonText),
        )
      : null,
  
  ];
  const visibleSections = section === undefined || section === null
    ? inspectorBody
    : (inspectorSectionIndexes(inspectorBody.length)[section] ?? []).map((index) => inspectorBody[index]).filter(Boolean);
  return h(
    'aside',
    { className: 'rl-inspector' + (section ? ' rl-inspector-sectioned' : ''), 'aria-label': t('ws.inspector.title') },
    h(
      'div',
      { className: 'rl-inspector-head' },
      h('h2', { className: 'rl-inspector-title' }, nodeTitleOf(node, t)),
      h(
        'span',
        { className: 'rl-status-pill' + (status === 'failed' || nodeDisplayStatusOf(node) === 'completed_unmet' ? ' rl-status-failed' : ''), title: nodeDisplayStatusOf(node) === 'completed_unmet' ? t('status.completed_unmetHint') : undefined },
        h(StatusDot, { status: nodeDisplayStatusOf(node) === 'completed_unmet' ? 'failed' : status }),
        nodeStatusLabelOf(node, t),
      ),
      h('span', { className: 'rl-inspector-id' }, nodeIdOf(node)),
      sealedNode ? h('span', { className: 'rl-chip' }, '🔒 ' + t('ws.sealed')) : null,
      h(
        'div',
        { className: 'rl-inspector-actions', 'data-testid': 'lineage-actions' },
        h(LabButton, {
          label: t('ws.lineage.preview'),
          variant: 'ghost',
          title: t('ws.lineage.previewHint'),
          onClick: openLineagePreview,
        }),
        h(LabButton, {
          label: lineageBusy ? t('ws.lineage.busy') : t('ws.lineage.download'),
          variant: 'ghost',
          disabled: lineageBusy,
          title: t('ws.lineage.hint'),
          onClick: downloadLineage,
        }),
        lineageError !== '' ? h('span', { className: 'rl-error' }, lineageError) : null,
      ),
    ),

    section === null || section === 'summary'
      ? h(NodeTags, { projectId: project?.id ?? '', nodeId: nodeIdOf(node), t })
      : null,
    ...visibleSections,
    lineagePreview !== null
      ? h(LineageModal, {
          open: true,
          report: lineagePreview,
          geometry: lineageBox,
          onGeometry: (patch) => setLineageBox((previous) => ({ ...previous, ...patch })),
          onClose: () => setLineagePreview(null),
          onDownload: downloadLineage,
          busy: lineageBusy,
          t,
        })
      : null,
  );

}
