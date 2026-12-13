function nodePoolKeys(project) {
  const config = projectConfig(project);
  const keys = Object.keys(asObject(config.resourcePools)).filter((key) => key !== 'machines');
  // Older projects have no explicit mode. Preserve their fleet controls.
  if ((!config.executionMode || config.executionMode === 'cluster') && Number(config.resourcePools?.gpu) > 0) keys.push('machines');
  return keys;
}
function gpuLimitOf(project) {
  const config = projectConfig(project);
  const limits = executionLimits(config.executionMode, project?.executionModes);
  return Math.min(limits.pool, limits.perNode, Math.max(0, Number(config.resourcePools?.gpu) || 0));
}
function nodeResourceMax(key, project, rows) {
  if (key === 'gpu') return gpuLimitOf(project);
  if (key === 'machines') return Math.min(8, Number(rows.find((row) => row.key === 'gpu')?.value) || 0);
  return projectConfig(project).resourcePools?.[key];
}
function collectNodeNeeds(rows, project, t) {
  const needs = {};
  for (const row of rows) {
    const key = String(row?.key ?? '').trim();
    if (key === 'machines' && row.value === '') continue;
    const amount = finiteNumber(row?.value);
    if (!key || !Number.isSafeInteger(amount) || amount < 0) return { error: t('ws.inspector.needsInvalid') };
    if (key === 'gpu' && amount > gpuLimitOf(project)) return { error: t('wizard.execution.range', { min: 0, max: gpuLimitOf(project) }) };
    if (Object.prototype.hasOwnProperty.call(needs, key)) return { error: t('wizard.pools.duplicate') };
    needs[key] = amount;
  }
  if (needs.machines !== undefined && (!nodePoolKeys(project).includes('machines') || !machineCountValid(needs.machines, needs.gpu ?? 0))) {
    return { error: t('wizard.execution.machines') };
  }
  const issue = deviceDemandIssue(projectConfig(project).devicePolicy, needs.gpu, needs.machines);
  if (issue) return { error: t(issue) };
  return { needs };
}

/** Key-value editor for node?.needs (planned/proposed nodes). */
function NeedsEditor({ node, project, busy, onSave, t }) {
  const cfg = projectConfig(project);
  const isCpuOnly = nodeCpuOnlyOf(node);
  const gpuSummary = nodeEffectiveGpuSummaryOf(node, project, t);
  const initialRows = () => {
    const entries = nodeNeedsEntries(node).map((entry) => ({ ...entry }));
    const reqGpu = nodeRequestedGpuOf(node);
    if (!isCpuOnly && reqGpu > 0) {
      const existingGpu = entries.find((entry) => entry?.key === 'gpu');
      if (existingGpu) existingGpu.amount = Math.max(numberOr(existingGpu.amount, 0), reqGpu);
      else entries.unshift({ key: 'gpu', amount: reqGpu });
    }
    return entries.map((entry, index) => ({ id: 'needs-' + index, key: entry?.key, value: String(entry?.amount) }));
  };
  const [rows, setRows] = React.useState(initialRows);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState('');
  const seqRef = React.useRef(rows.length);
  const poolKeys = nodePoolKeys(project);
  const keyChoicesFor = (currentKey) => {
    const values = poolKeys.slice();
    const current = String(currentKey === undefined || currentKey === null ? '' : currentKey).trim();
    if (current !== '' && values.indexOf(current) < 0) values.push(current);
    return values.map((key) => ({ value: key, label: key === 'machines' ? t('ws.needs.machines') : key }));
  };
  const update = (id, field, value) => {
    setRows((previous) => previous.map((row) => (row?.id === id ? { ...row, [field]: value } : row)));
    setError('');
  };
  const add = () => {
    seqRef.current += 1;
    setRows((previous) => {
      const used = new Set(previous.map((row) => String(row?.key ?? '').trim()).filter(Boolean));
      const defaultKey = poolKeys.find((k) => !used.has(k)) ?? poolKeys[0];
      if (!defaultKey) return previous;
      return previous.concat([{ id: 'needs-' + seqRef.current, key: defaultKey, value: defaultKey === 'gpu' ? '0' : defaultKey === 'machines' ? '' : '1' }]);
    });
  };
  const remove = (id) => {
    setRows((previous) => previous.filter((row) => row?.id !== id));
  };
  const save = async () => {
    if (saving || busy) return;
    const { needs, error: invalid } = collectNodeNeeds(rows, project, t);
    if (invalid) { setError(invalid); return; }
    setSaving(true);
    setError('');
    const result = await onSave(needs);
    setSaving(false);
    if (!(result !== null && result !== undefined && result?.ok === true)) {
      setError((result && result?.error) || t('ws.inspector.error'));
    }
  };
  return h(
    'div',
    { className: 'rl-field' },
    h('span', { className: 'rl-label' }, t('ws.inspector.needs')),
    h(DevicePolicySummary, { policy: cfg.devicePolicy, t }),
    gpuSummary.label !== ''
      ? h('p', { className: 'rl-hint' }, t('ws.needs.gpuAccounting', { summary: gpuSummary.label }))
      : null,
    isCpuOnly
      ? h('p', { className: 'rl-hint' }, t('ws.needs.cpuOnlyHint'))
      : null,
    rows.length === 0 ? h('p', { className: 'rl-hint' }, t('ws.inspector.noNeeds')) : null,
    rows.map((row) =>
      h(
        'div',
        { key: row?.id, className: 'rl-need-row' },
        h(LabSelect, {
          value: row?.key,
          ariaLabel: t('ws.needs.poolKey'),
          options: keyChoicesFor(row?.key),
          onChange: (event) => update(row?.id, 'key', event?.target.value),
        }),
        h(LabInput, {
          type: 'number',
          value: row?.value,
          min: row.key === 'machines' ? 1 : 0, step: 1, max: nodeResourceMax(row.key, project, rows),
          ariaLabel: t('wizard.pool.value'),
          onChange: (event) => update(row?.id, 'value', event?.target.value),
        }),
        h(LabButton, { label: '✕', variant: 'ghost', title: t('wizard.pool.remove'), onClick: () => remove(row?.id) }),
      )),
    poolKeys.length === 0 ? h('p', { className: 'rl-hint' }, t('ws.needs.noPools')) : null,
    h('div', { className: 'rl-form-actions' },
      h(LabButton, {
        label: t('wizard.pool.add'),
        variant: 'ghost',
        disabled: poolKeys.length === 0,
        onClick: add,
      }),
      h(LabButton, {
        label: saving ? t('ws.inspector.saving') : t('ws.inspector.saveNeeds'),
        disabled: saving || busy === true,
        onClick: save,
      })),
    h('p', { className: 'rl-hint' }, t('wizard.execution.policy')),
    error ? h('p', { className: 'rl-error-text', role: 'alert' }, error) : null,
  );
}
