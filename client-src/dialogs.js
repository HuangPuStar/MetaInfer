/** Push plugin-managed branches/tags to a remote, showing refs and output. */
function PushDialog({ onClose, onPush, t }) {
  const [remote, setRemote] = React.useState('origin');
  const [pushing, setPushing] = React.useState(false);
  const [error, setError] = React.useState('');
  const [result, setResult] = React.useState(null);
  const submit = async () => {
    if (pushing) return;
    setPushing(true);
    setError('');
    const outcome = await onPush(remote.trim());
    setPushing(false);
    if (outcome !== null && outcome !== undefined && outcome.ok === true) setResult(asObject(outcome.result));
    else setError((outcome && outcome.error) || t('ws.push.error'));
  };
  const refs = result === null ? [] : stringListOf(result?.pushedRefs);
  return h(
    'div',
    { className: 'rl-overlay-layer rl-overlay-layer-top' },
    h(
      'div',
      { className: 'rl-modal rl-modal-narrow', role: 'dialog', 'aria-label': t('ws.push.title') },
      h(
        'div',
        { className: 'rl-modal-head' },
        h('h2', { className: 'rl-modal-title' }, t('ws.push.title')),
        h(LabButton, { label: '✕', variant: 'ghost', title: t('ws.push.close'), onClick: onClose }),
      ),
      h(
        'div',
        { className: 'rl-modal-body' },
        h('p', { className: 'rl-modal-note' }, t('ws.push.intro')),
        h(LabField, { label: t('ws.push.remote') },
          h(LabInput, {
            value: remote,
            placeholder: t('ws.push.remotePlaceholder'),
            ariaLabel: t('ws.push.remote'),
            disabled: pushing || result !== null,
            onChange: (event) => setRemote(event?.target.value),
          })),
        error ? h('p', { className: 'rl-error-text', role: 'alert' }, error) : null,
        result !== null
          ? h(
              'div',
              { className: 'rl-push-result' },
              h('p', { className: 'rl-push-result-title' }, t('ws.push.done', { count: refs.length })),
              firstString(result?.stdout) ? h('pre', { className: 'rl-push-stdout' }, firstString(result?.stdout)) : null,
            )
          : null,
      ),
      h(
        'div',
        { className: 'rl-modal-foot' },
        h(LabButton, { label: t('ws.push.cancel'), variant: 'ghost', onClick: onClose }),
        result === null
          ? h(LabButton, {
              label: pushing ? t('ws.push.pushing') : t('ws.push.submit'),
              variant: 'primary',
              disabled: pushing,
              onClick: submit,
            })
          : null,
      ),
    ),
  );
}

/** Delete-project confirmation with the optional worktree removal checkbox. */
function DeleteProjectDialog({ projectName, busy, error, onConfirm, onCancel, canClean = false, checkingHost = false, t }) {
  const [removeWorktrees, setRemoveWorktrees] = React.useState(false);
  const submitBlocked = busy === true || (removeWorktrees && !canClean);
  React.useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined;
    const onKeyDown = (event) => {
      if (event?.key === 'Escape' && busy !== true) onCancel();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [busy, onCancel]);
  return h(
    'div',
    { className: 'rl-overlay-layer rl-overlay-layer-confirm' },
    h(
      'div',
      { className: 'rl-modal rl-modal-narrow', role: 'dialog', 'aria-label': t('landing.delete.confirmTitle', { name: projectName }) },
      h(
        'div',
        { className: 'rl-modal-head' },
        h('h2', { className: 'rl-modal-title' }, t('landing.delete.confirmTitle', { name: projectName })),
        h(LabButton, { label: '✕', variant: 'ghost', title: t('landing.delete.close'), onClick: busy ? undefined : onCancel }),
      ),
      h(
        'div',
        { className: 'rl-modal-body' },
        h('p', { className: 'rl-modal-note' }, t('landing.delete.body')),
        h(
          'label',
          { className: 'rl-delete-option' },
          h('input', {
            type: 'checkbox',
            checked: removeWorktrees,
            disabled: busy === true || (!canClean && !removeWorktrees),
            onChange: (event) => setRemoveWorktrees(canClean && event?.target.checked === true),
          }),
          h('span', null, t('landing.delete.worktrees')),
        ),
        !canClean ? h('p', { className: 'rl-hint', role: 'status' }, t(checkingHost ? 'common.loading' : 'wizard.execution.reloadHost')) : null,
        h('p', { className: 'rl-hint' }, t('landing.delete.scope')),
        h('p', { className: 'rl-delete-warning', 'aria-live': 'polite' }, t(removeWorktrees ? 'landing.delete.warningRefs' : 'landing.delete.warning')),
        error ? h('p', { className: 'rl-error-text', role: 'alert' }, t('landing.delete.error') + ': ' + error) : null,
      ),
      h(
        'div',
        { className: 'rl-modal-foot' },
        h(LabButton, { label: t('landing.delete.cancel'), variant: 'ghost', disabled: busy === true, onClick: onCancel }),
        h(LabButton, {
          label: busy === true ? t('landing.delete.deleting') : t(removeWorktrees ? 'landing.delete.confirmRefs' : 'landing.delete.confirm'),
          variant: 'ghost',
          disabled: submitBlocked,
          onClick: () => { if (!submitBlocked) onConfirm(removeWorktrees); },
        }),
      ),
    ),
  );
}

/** Small confirmation dialog used for proposal approve/reject. */
function ConfirmDialog({ title, body, confirmLabel, cancelLabel, danger, onConfirm, onCancel, t }) {
  return h(
    'div',
    { className: 'rl-overlay-layer rl-overlay-layer-confirm' },
    h(
      'div',
      { className: 'rl-modal rl-modal-narrow', role: 'dialog', 'aria-label': title },
      h(
        'div',
        { className: 'rl-modal-head' },
        h('h2', { className: 'rl-modal-title' }, title),
        h(LabButton, { label: '✕', variant: 'ghost', title: t('ws.confirm.close'), onClick: onCancel }),
      ),
      h('div', { className: 'rl-modal-body' }, h('p', { className: 'rl-confirm-text' }, body)),
      h(
        'div',
        { className: 'rl-modal-foot' },
        h(LabButton, { label: cancelLabel || t('ws.confirm.cancel'), variant: 'ghost', onClick: onCancel }),
        h(LabButton, { label: confirmLabel, variant: danger === true ? 'ghost' : 'primary', onClick: onConfirm }),
      ),
    ),
  );
}

/** Budget summary shown before switching to auto mode. */
function AutoConfirmModal({ project, onConfirm, onClose, t }) {
  const limits = autoLimitsOf(null, project);
  return h(
    'div',
    { className: 'rl-overlay-layer rl-overlay-layer-confirm' },
    h(
      'div',
      { className: 'rl-modal rl-modal-narrow', role: 'dialog', 'aria-label': t('ws.auto.confirmTitle') },
      h(
        'div',
        { className: 'rl-modal-head' },
        h('h2', { className: 'rl-modal-title' }, t('ws.auto.confirmTitle')),
        h(LabButton, { label: '✕', variant: 'ghost', title: t('ws.auto.cancel'), onClick: onClose }),
      ),
      h(
        'div',
        { className: 'rl-modal-body' },
        h('p', { className: 'rl-modal-note' }, t('ws.auto.confirmIntro')),
        h(
          'ul',
          { className: 'rl-budget-list' },
          h('li', null, t('ws.auto.budget.cycles', { count: limits.maxCycles })),
          h('li', null, t('ws.auto.budget.wallClock', { hours: formatHoursFromMs(limits.maxWallClockMs) })),
          h('li', null, t('ws.auto.budget.nodes', { count: limits.maxNodes })),
          h('li', null, t('ws.auto.budget.idle', { count: limits.idleCycleLimit })),
        ),
        h('p', { className: 'rl-modal-note' }, t('ws.auto.costHint')),
      ),
      h(
        'div',
        { className: 'rl-modal-foot' },
        h(LabButton, { label: t('ws.auto.cancel'), variant: 'ghost', onClick: onClose }),
        h(LabButton, { label: t('ws.auto.start'), variant: 'primary', onClick: onConfirm }),
      ),
    ),
  );
}

/** Auto-mode chip with status, runtime/limits and resume/stop controls. */
function AutoStatusChip({ auto, project, pendingProposals, busy, onResume, onStop, onViewPending, t }) {
  const status = autoStatusOf(auto);
  if (status === 'off') return null;
  const limits = autoLimitsOf(auto, project);
  const cycles = numberOr(asObject(auto).cycles, 0);
  const startedAt = finiteNumber(asObject(auto).startedAt);
  const elapsed = startedAt === null ? '' : formatDurationBetween(startedAt, null);
  const tokensUsed = numberOr(asObject(auto).tokensUsed, 0);
  const tokensText = limits.maxTokens > 0
    ? ' · ' + t('ws.auto.tokens', { used: formatTokenCount(tokensUsed), max: formatTokenCount(limits.maxTokens) })
    : '';
  const costUsed = numberOr(asObject(auto).costUsed, 0);
  const costText = limits.maxCostUsd > 0
    ? ' · ' + t('ws.auto.cost', { used: formatUsdAmount(costUsed), max: formatUsdAmount(limits.maxCostUsd) })
    : '';
  let label;
  let meta;
  if (status === 'running') {
    label = t('ws.auto.running');
    meta = t('ws.auto.cycles', { count: cycles, max: limits.maxCycles }) + (elapsed ? ' · ' + t('ws.auto.elapsed', { time: elapsed }) : '');
  } else if (status === 'paused') {
    label = t('ws.auto.paused');
    meta = [t(autoPauseLabelKeyOf(autoPauseReasonOf(auto))), autoDecisionNoteOf(auto)].filter(Boolean).join(' · ');
  } else {
    label = t(autoWaitingLabelKeyOf(autoWaitingReasonOf(auto)));
    meta = t('ws.auto.viewPending') + ' ' + String(pendingProposals);
  }
  meta = (meta ? meta : '') + tokensText + costText;
  const actions = [];
  if (status === 'paused') {
    actions.push(h(LabButton, { key: 'resume', label: t('ws.auto.resume'), variant: 'primary', disabled: busy, onClick: onResume }));
    actions.push(h(LabButton, { key: 'stop', label: t('ws.auto.stop'), disabled: busy, onClick: onStop }));
  } else if (status === 'running') {
    actions.push(h(LabButton, { key: 'stop', label: t('ws.auto.stop'), disabled: busy, onClick: onStop }));
  } else if (status === 'waiting') {
    actions.push(h(LabButton, { key: 'view', label: t('ws.auto.viewPending'), disabled: busy, onClick: onViewPending }));
    actions.push(h(LabButton, { key: 'stop', label: t('ws.auto.stop'), disabled: busy, onClick: onStop }));
  }
  return h(
    'span',
    { className: 'rl-auto-chip rl-auto-chip-' + status },
    h('span', null, label),
    meta ? h('span', { className: 'rl-auto-meta' }, meta) : null,
    busy ? h('span', { className: 'rl-spinner', 'aria-hidden': true }) : null,
    actions.length > 0 ? h('span', { className: 'rl-auto-actions' }, actions) : null,
  );
}

/** Proposal detail readback for a `proposed` node. */
function ProposalPanel({ proposal, t }) {
  const record = asObject(proposal);
  const rationale = firstString(record?.rationale);
  const infoGain = firstString(record?.expectedInfoGain);
  const runId = firstString(record?.runId);
  return h(
    'div',
    { className: 'rl-proposal-panel' },
    h('p', { className: 'rl-proposal-title' }, t('ws.proposed.title')),
    rationale ? h(LabInfoRow, { label: t('ws.proposed.rationale'), value: rationale }) : null,
    infoGain ? h(LabInfoRow, { label: t('ws.proposed.infoGain'), value: infoGain }) : null,
    finiteNumber(record?.createdAt) !== null
      ? h(LabInfoRow, { label: t('ws.proposed.createdAt'), value: formatDateTime(record?.createdAt, t) })
      : null,
    runId ? h(LabInfoRow, { label: t('ws.proposed.run'), value: runId, mono: true }) : null,
  );
}

/** GC postmortem block shown inside the termination panel. */
function GcPanel({ postmortem, gcRunId, onOpenRun, t }) {
  const record = asObject(postmortem);
  const cause = gcPostmortemTextOf(record, 'cause');
  const summary = gcPostmortemTextOf(record, 'summary');
  const recommendation = gcPostmortemTextOf(record, 'recommendation');
  const leftovers = gcPostmortemListOf(record, 'leftovers');
  const cleanupRequested = record?.cleanupRequested === true
    ? t('ws.termination.yes')
    : record?.cleanupRequested === false ? t('ws.termination.no') : '';
  return h(
    'div',
    { className: 'rl-gc-panel' },
    h('p', { className: 'rl-gc-title' }, t('ws.gc.title')),
    cause ? h(LabInfoRow, { label: t('ws.gc.cause'), value: cause }) : null,
    summary ? h(LabInfoRow, { label: t('ws.gc.summary'), value: summary }) : null,
    recommendation ? h(LabInfoRow, { label: t('ws.gc.recommendation'), value: recommendation }) : null,
    cleanupRequested ? h(LabInfoRow, { label: t('ws.gc.cleanupRequested'), value: cleanupRequested }) : null,
    leftovers.length > 0
      ? h(
          'div',
          { className: 'rl-report-section' },
          h('h4', { className: 'rl-report-section-title' }, t('ws.gc.leftovers')),
          h('ul', { className: 'rl-report-list rl-report-blockers' }, leftovers.map((item, index) => h('li', { key: index }, item))),
        )
      : null,
    gcRunId && typeof onOpenRun === 'function'
      ? h(
          'div',
          { className: 'rl-form-actions' },
          h(LabButton, { label: t('ws.gc.openRun'), variant: 'ghost', onClick: () => onOpenRun(gcRunId) }),
        )
      : null,
  );
}
