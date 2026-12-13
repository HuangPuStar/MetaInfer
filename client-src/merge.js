/** Per-node attempt timeline with tokens and cost. */
function AttemptsPanel({ node, t }) {
  const attempts = nodeAttemptsOf(node);
  const costUsd = nodeCostUsdOf(node);
  const priced = nodeCostPricedOf(node);
  return h(
    'div',
    { className: 'rl-section' },
    h('h3', { className: 'rl-section-title' }, t('ws.attempts.title')),
    attempts.length === 0
      ? h('p', { className: 'rl-hint' }, t('ws.attempts.empty'))
      : h(
          'div',
          { className: 'rl-attempts' },
          attempts.map((attempt, index) => {
            const usage = asObject(attempt.usage);
            const modelLabel = modelLabelOf(attempt.model);
            const status = firstString(attempt.status);
            const stopReason = firstString(attempt.stopReason);
            const rawAttemptError = attempt.error;
            const hasAttemptError = Boolean(
              rawAttemptError && (typeof rawAttemptError === 'string'
                ? rawAttemptError.trim() !== ''
                : (typeof rawAttemptError === 'object' && (firstString(rawAttemptError.code, rawAttemptError.message) !== ''))),
            );
            const attemptErrorParts = hasAttemptError ? formatClientErrorParts(rawAttemptError, t) : null;
            return h(
              'div',
              { key: String(numberOr(attempt.index, index + 1)), className: 'rl-attempt' },
              h(
                'div',
                { className: 'rl-attempt-head' },
                h('span', { className: 'rl-attempt-index' }, t('ws.attempts.index', { index: numberOr(attempt.index, index + 1) })),
                modelLabel ? h('span', { className: 'rl-chip rl-chip-mono' }, modelLabel) : null,
                status ? h('span', { className: 'rl-hint' }, t('status.' + status)) : null,
                attemptDurationTextOf(attempt) ? h('span', { className: 'rl-hint' }, attemptDurationTextOf(attempt)) : null,
                finiteNumber(attempt.costUsd) !== null ? h('span', { className: 'rl-chip' }, t('ws.cost.chip', { amount: formatUsdAmount(attempt.costUsd) })) : null,
              ),
              h(
                'div',
                { className: 'rl-attempt-meta' },
                h('span', null, t('ws.attempts.tokens') + ': ' + formatTokenCount(usageTotalOf(usage))),
                stopReason ? h('span', null, t('ws.attempts.stopReason', { reason: stopReason })) : null,
                attemptErrorParts !== null
                  ? h(LabErrorAlert, {
                      headline: attemptErrorParts.headline,
                      diagnostic: attemptErrorParts.diagnostic,
                      className: 'rl-attempt-error',
                      t,
                    })
                  : null,
              ),
            );
          }),
        ),
    costUsd !== null
      ? h(LabInfoRow, {
          label: t('ws.cost.total'),
          value: formatUsdAmount(costUsd) + (priced === false ? ' (' + t('ws.cost.unpriced') + ')' : ''),
          mono: true,
        })
      : null,
  );
}

/** Token usage readback (node/report/runs panels). */
function UsageRows({ usage, title, t }) {
  const record = asObject(usage);
  return h(
    'div',
    { className: 'rl-report-section' },
    title ? h('h4', { className: 'rl-report-section-title' }, title) : null,
    h(LabInfoRow, { label: t('ws.usage.label.total'), value: formatTokenCount(usageTotalOf(record)) }),
    h(LabInfoRow, { label: t('ws.usage.label.input'), value: formatTokenCount(record?.inputTokens) }),
    h(LabInfoRow, { label: t('ws.usage.label.output'), value: formatTokenCount(record?.outputTokens) }),
    finiteNumber(record?.cacheReadTokens) !== null
      ? h(LabInfoRow, { label: t('ws.usage.label.cacheRead'), value: formatTokenCount(record?.cacheReadTokens) })
      : null,
    finiteNumber(record?.cacheWriteTokens) !== null
      ? h(LabInfoRow, { label: t('ws.usage.label.cacheWrite'), value: formatTokenCount(record?.cacheWriteTokens) })
      : null,
  );
}

/** Merge readback: state, conflict files, parent baselines and the finish action. */
function MergeSection({ node, nodes, busy, onFinish, t }) {
  const merge = nodeMergeOf(node);
  if (merge === null) return null;
  const state = mergeStateOf(node);
  const conflicts = mergeConflictFilesOf(node);
  const prepared = mergePreparedOf(node);
  const parentIds = nodeParentIdsOf(node);
  const parentTitleOfId = (id) => {
    for (const candidate of asArray(nodes)) if (nodeIdOf(candidate) === id) return nodeTitleOf(candidate, t);
    return id;
  };
  const rows = prepared.length > 0 ? prepared : parentIds.map((id) => ({ parentId: id }));
  return h(
    'div',
    { className: 'rl-merge-panel' },
    h('p', { className: 'rl-merge-title' }, t('ws.merge.title')),
    h(
      'div',
      { className: 'rl-project-chips' },
      state ? h('span', { className: 'rl-chip rl-chip-merge' }, t(mergeStateLabelKeyOf(state))) : null,
      h('span', { className: 'rl-chip' }, t('ws.merge.parentCount', { count: parentIds.length })),
    ),
    conflicts.length > 0
      ? h(
          'div',
          { className: 'rl-report-section' },
          h('h4', { className: 'rl-report-section-title' }, t('ws.merge.conflicts')),
          h('ul', { className: 'rl-merge-conflicts' }, conflicts.map((file, index) => h('li', { key: index }, file))),
        )
      : null,
    rows.length > 0
      ? h(
          'div',
          { className: 'rl-report-section' },
          h('h4', { className: 'rl-report-section-title' }, t('ws.merge.prepared')),
          rows.map((entry, index) => {
            const record = asObject(entry);
            const parentId = firstString(record?.parentId);
            const branch = firstString(record?.branch);
            const commit = shortCommit(firstString(record?.headCommit));
            const clean = record?.clean === true ? t('ws.merge.clean') : (record?.clean === false ? t('ws.merge.dirty') : '');
            return h(
              'div',
              { key: parentId || 'parent-' + index, className: 'rl-merge-parent' },
              h('span', { className: 'rl-merge-parent-title' }, parentTitleOfId(parentId)),
              h(
                'span',
                { className: 'rl-merge-parent-meta' },
                [parentId, branch, commit, clean].filter((part) => part !== '').join(' · '),
              ),
            );
          }),
        )
      : null,
    finiteNumber(merge.committedAt) !== null
      ? h(LabInfoRow, { label: t('ws.merge.committedAt'), value: formatDateTime(merge.committedAt, t) })
      : null,
    firstString(merge.headCommit)
      ? h(LabInfoRow, { label: t('ws.merge.headCommit'), value: firstString(merge.headCommit), mono: true })
      : null,
    nodeStatusOf(node) === 'running' && state !== 'committed' && typeof onFinish === 'function'
      ? h(
          'div',
          { className: 'rl-form-actions' },
          h(LabButton, { label: t('ws.merge.finish'), variant: 'primary', disabled: busy === true, onClick: onFinish }),
        )
      : null,
  );
}

/** Create a merge node from 2..4 completed parents. */
function MergeCreateModal({ project, nodes, initialNodeId, onClose, onSubmit, modelOptions, modelProviders, t }) {
  const completed = asArray(nodes).filter((node) => nodeStatusOf(node) === 'completed' && !nodeIsMergeOf(node) && !nodeIsGpuJobOf(node));
  const [selected, setSelected] = React.useState(
    typeof initialNodeId === 'string' && initialNodeId.length > 0 ? [initialNodeId] : [],
  );
  const [title, setTitle] = React.useState('');
  const [prompt, setPrompt] = React.useState('');
  const maxMinutes = Math.min(Math.round(projectMaxTimeoutMinutes(project)),
    executionLimits(projectConfig(project).executionMode, project?.executionModes).minutes);
  const configuredMergeMinutes = finiteNumber(asObject(projectConfig(project).scheduling).mergeTimeboxMinutes);
  const defaultMergeMinutes = Math.min(
    maxMinutes,
    Math.max(1, Math.round(configuredMergeMinutes !== null && configuredMergeMinutes > 0 ? configuredMergeMinutes : 10)),
  );
  const [timebox, setTimebox] = React.useState(String(defaultMergeMinutes));
  const [timeboxTouched, setTimeboxTouched] = React.useState(false);
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState('');
  const [model, setModel] = React.useState(null);
  const toggle = (id) => {
    setError('');
    setSelected((previous) => {
      if (previous.indexOf(id) >= 0) return previous.filter((entry) => entry !== id);
      if (previous.length >= 4) return previous;
      return previous.concat([id]);
    });
  };
  const submit = async () => {
    if (submitting) return;
    if (selected?.length < 2 || selected?.length > 4) {
      setError(t('ws.merge.required.parents'));
      return;
    }
    const minutes = parseInteger(timebox, 0);
    if (minutes < 1 || minutes > maxMinutes) {
      setError(t('ws.inspector.timebox.invalid', { max: maxMinutes }));
      return;
    }
    const modelPayload = modelPayloadOf(model);
    setSubmitting(true);
    setError('');
    const result = await onSubmit({
      type: 'node.merge',
      parentIds: selected,
      title: title.trim(),
      prompt: prompt.trim(),
      ...(timeboxTouched ? { timeboxMinutes: minutes } : {}),
      ...(modelPayload === undefined ? {} : { model: modelPayload }),
    });
    setSubmitting(false);
    if (result !== null && result !== undefined && result?.ok === true) onClose();
    else setError((result && result?.error) || t('ws.merge.error'));
  };
  return h(
    'div',
    { className: 'rl-overlay-layer rl-overlay-layer-top' },
    h(
      'div',
      { className: 'rl-modal', role: 'dialog', 'aria-label': t('ws.merge.createTitle') },
      h(
        'div',
        { className: 'rl-modal-head' },
        h('h2', { className: 'rl-modal-title' }, t('ws.merge.createTitle')),
        h(LabButton, { label: '✕', variant: 'ghost', title: t('ws.merge.close'), onClick: onClose }),
      ),
      h(
        'div',
        { className: 'rl-modal-body' },
        h('p', { className: 'rl-modal-note' }, t('ws.merge.intro')),
        h(
          'div',
          { className: 'rl-field' },
          h(
            'span',
            { className: 'rl-label' },
            t('ws.merge.parents') + ' · ' + t('ws.merge.selected', { count: selected?.length, max: 4 }),
          ),
          completed.length === 0
            ? h('p', { className: 'rl-hint' }, t('ws.merge.required.parents'))
            : h(
                'div',
                { className: 'rl-merge-node-list' },
                completed.map((node) => {
                  const id = nodeIdOf(node);
                  const checked = selected?.indexOf(id) >= 0;
                  return h(
                    'label',
                    { key: id, className: 'rl-merge-option' },
                    h('input', { type: 'checkbox', checked, onChange: () => toggle(id) }),
                    h(
                      'span',
                      { className: 'rl-merge-option-main' },
                      h('span', null, nodeTitleOf(node, t)),
                      h(
                        'span',
                        { className: 'rl-merge-option-id' },
                        id + (nodeHeadCommitOf(node) ? ' · ' + shortCommit(nodeHeadCommitOf(node)) : ''),
                      ),
                    ),
                  );
                }),
              ),
        ),
        h(
          'div',
          { className: 'rl-form-grid' },
          h(LabField, { label: t('ws.merge.field.title') },
            h(LabInput, {
              value: title,
              placeholder: t('ws.merge.field.titlePlaceholder'),
              ariaLabel: t('ws.merge.field.title'),
              onChange: (event) => setTitle(event?.target.value),
            })),
          h(LabField, { label: t('ws.merge.field.timebox'), hint: t('ws.inspector.timebox.hint', { max: maxMinutes }) },
            h(LabInput, {
              type: 'number',
              value: timebox,
              ariaLabel: t('ws.merge.field.timebox'),
              onChange: (event) => {
                setTimebox(event?.target.value);
                setTimeboxTouched(true);
              },
            })),
        ),
        h(LabField, { label: t('ws.merge.field.prompt') },
          h(LabTextarea, {
            value: prompt,
            placeholder: t('ws.merge.field.promptPlaceholder'),
            ariaLabel: t('ws.merge.field.prompt'),
            rows: 4,
            onChange: (event) => setPrompt(event?.target.value),
          })),
        h(LabField, { label: t('ws.model.title'), hint: t('ws.model.inheritHint') },
          h(ModelPicker, { model, onChange: setModel, modelOptions, modelProviders, disabled: submitting, t })),
        error ? h('p', { className: 'rl-error-text', role: 'alert' }, t('ws.merge.error') + ': ' + error) : null,
      ),
      h(
        'div',
        { className: 'rl-modal-foot' },
        h(LabButton, { label: t('ws.successor.cancel'), variant: 'ghost', onClick: onClose }),
        h(LabButton, {
          label: submitting ? t('ws.merge.creating') : t('ws.merge.submit'),
          variant: 'primary',
          disabled: submitting,
          onClick: submit,
        }),
      ),
    ),
  );
}

/** Finish a running merge node; surfaces unresolved conflict paths inline. */
function FinishMergeDialog({ onSubmit, onClose, t }) {
  const [summary, setSummary] = React.useState('');
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState('');
  const submit = async () => {
    if (submitting) return;
    setSubmitting(true);
    setError('');
    const result = await onSubmit(summary.trim() ? { summary: summary.trim() } : {});
    setSubmitting(false);
    if (result !== null && result !== undefined && result?.ok === true) onClose();
    else setError((result && result?.error) || t('ws.merge.finishError'));
  };
  return h(
    'div',
    { className: 'rl-overlay-layer rl-overlay-layer-top' },
    h(
      'div',
      { className: 'rl-modal rl-modal-narrow', role: 'dialog', 'aria-label': t('ws.merge.finishTitle') },
      h(
        'div',
        { className: 'rl-modal-head' },
        h('h2', { className: 'rl-modal-title' }, t('ws.merge.finishTitle')),
        h(LabButton, { label: '✕', variant: 'ghost', title: t('ws.merge.close'), onClick: onClose }),
      ),
      h(
        'div',
        { className: 'rl-modal-body' },
        h('p', { className: 'rl-modal-note' }, t('ws.merge.finishIntro')),
        h(LabField, { label: t('ws.merge.finishSummary') },
          h(LabTextarea, {
            value: summary,
            rows: 3,
            ariaLabel: t('ws.merge.finishSummary'),
            onChange: (event) => setSummary(event?.target.value),
          })),
        error ? h('p', { className: 'rl-error-text', role: 'alert' }, error) : null,
      ),
      h(
        'div',
        { className: 'rl-modal-foot' },
        h(LabButton, { label: t('ws.successor.cancel'), variant: 'ghost', onClick: onClose }),
        h(LabButton, {
          label: submitting ? t('ws.merge.finishing') : t('ws.merge.finishSubmit'),
          variant: 'primary',
          disabled: submitting,
          onClick: submit,
        }),
      ),
    ),
  );
}
