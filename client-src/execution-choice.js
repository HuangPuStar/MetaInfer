// #region create-project wizard
/**
 * Canonical new-project form metadata. The manual wizard and the
 * natural-language intake both use these field ids/paths/defaults; the
 * intake flow sends this schema to the Host so the conversation adapts to
 * the same form (including fields added here later).
 */
const EXECUTION_MODES = ['local', 'cluster', 'opensandbox'];
const DEFAULT_EXECUTION_MODE = 'opensandbox';
function executionLimits(mode, capabilities) {
  if (mode !== 'opensandbox') return { pool: 64, perNode: 64, minutes: 1440 };
  const limit = (raw, fallback, min) => Number.isSafeInteger(raw) && raw >= min ? raw : fallback;
  return {
    pool: limit(capabilities?.sandboxPool, 6, 0),
    perNode: limit(capabilities?.sandboxMaxPerNode, 4, 0),
    minutes: limit(capabilities?.sandboxMaxMinutes, 118, 1),
  };
}
function newExecution(capabilities) {
  const mode = capabilities?.defaultMode;
  return { executionMode: EXECUTION_MODES.includes(mode) ? mode : DEFAULT_EXECUTION_MODE, gpuCapacity: 0, nodeGpu: 0, ...devicePolicyDraft(null) };
}
function executionOptions(t) {
  return EXECUTION_MODES.map((value) => ({ value, label: t('wizard.execution.' + value) }));
}
function machineCountValid(value, gpu) {
  return value === undefined || value === '' || (Number.isSafeInteger(value) && value >= 1 && value <= Math.min(8, gpu));
}
function supportsExecutionModes(capabilities) {
  return !!capabilities && typeof capabilities === 'object' && !Array.isArray(capabilities);
}
function sandboxUnavailable(capabilities) {
  return supportsExecutionModes(capabilities) && Object.prototype.hasOwnProperty.call(capabilities, 'sandboxProfile')
    && !firstString(capabilities.sandboxProfile).trim();
}
function executionSelectionValid(values, capabilities) {
  if (!supportsExecutionModes(capabilities)) return false;
  const { executionMode, gpuCapacity, nodeGpu, machines } = values;
  if (executionMode === 'opensandbox' && sandboxUnavailable(capabilities)) return false;
  const limits = executionLimits(executionMode, capabilities);
  return EXECUTION_MODES.includes(executionMode)
    && Number.isSafeInteger(gpuCapacity) && gpuCapacity >= 0 && gpuCapacity <= limits.pool
    && Number.isSafeInteger(nodeGpu) && nodeGpu >= 0 && nodeGpu <= Math.min(gpuCapacity, limits.perNode)
    && (executionMode !== 'cluster' || machineCountValid(machines, nodeGpu))
    && !readDevicePolicy(values, capabilities).issue;
}
function sandboxHint(t, capabilities) {
  const site = firstString(capabilities?.sandboxProfile);
  return (site ? t('wizard.execution.site', { site }) + ' · ' : '')
    + t('wizard.execution.fixed', executionLimits('opensandbox', capabilities));
}
function ExecutionChoice({ values, onChange, disabled, capabilities, t }) {
  const mode = values.executionMode;
  const limits = executionLimits(mode, capabilities);
  const nodeMax = Math.min(limits.perNode, Math.max(0, Number(values.gpuCapacity) || 0));
  const countField = (id, label, min, max, hint) => h(LabField, { label, hint },
    h(LabInput, {
      type: 'number', min, max, step: 1, value: values[id] ?? '', ariaLabel: label, disabled,
      onChange: (event) => {
        const raw = event.target.value;
        onChange({ [id]: raw === '' ? '' : Number(raw), ...(id === 'nodeGpu' && raw !== '' && Number(raw) === 0 ? { machines: '' } : {}) });
      },
    }));
  return h('div', { className: 'rl-section' },
    h('h3', { className: 'rl-section-title' }, t('wizard.execution.title')),
    h('div', { className: 'rl-form-grid', role: 'radiogroup', 'aria-label': t('wizard.execution.title') },
      executionOptions(t).map((option) => h('label', {
        key: option.value, className: 'rl-execution-choice', 'data-selected': mode === option.value,
      },
      h('input', { type: 'radio', name: 'metainfer-execution-mode', value: option.value,
        disabled: disabled || (option.value === 'opensandbox' && sandboxUnavailable(capabilities)),
        checked: mode === option.value, onChange: () => onChange({ executionMode: option.value }) }),
      h('span', null, h('strong', { className: 'rl-label' }, option.label),
        h('span', { className: 'rl-hint' }, option.value === 'opensandbox' && sandboxUnavailable(capabilities)
          ? t('wizard.execution.noSite') : t('wizard.execution.' + option.value + '.hint')))))),
    h('p', { className: 'rl-hint' }, t('wizard.execution.policy')),
    mode === 'cluster' && (capabilities?.clusterEnabled === false || capabilities?.clusterGpuTotal === 0)
      ? h('p', { className: 'rl-hint', role: 'status' }, t(capabilities.clusterEnabled === false
        ? 'wizard.execution.clusterDisabled' : 'wizard.execution.clusterEmpty')) : null,
    h('div', { className: 'rl-form-grid' },
      countField('gpuCapacity', t('wizard.execution.capacity'), 0, limits.pool, t('wizard.execution.range', { min: 0, max: limits.pool })),
      countField('nodeGpu', t('wizard.execution.nodeGpu'), 0, nodeMax, t('wizard.execution.cpu', { max: nodeMax })),
      mode === 'cluster' && (values.nodeGpu > 0 || values.machines)
        ? countField('machines', t('ws.needs.machines'), 1, Math.min(8, Number(values.nodeGpu) || 0), t('wizard.execution.machines')) : null),
    mode === 'opensandbox' && !sandboxUnavailable(capabilities) ? h('p', { className: 'rl-hint' }, sandboxHint(t, capabilities)) : null,
    h(DevicePolicyFields, { values, capabilities, onChange, disabled, t }),
    !supportsExecutionModes(capabilities)
      ? h('p', { className: 'rl-error-text', role: 'alert' }, t('wizard.execution.reloadHost'))
      : !executionSelectionValid(values, capabilities) && !readDevicePolicy(values, capabilities).issue
        ? h('p', { className: 'rl-error-text', role: 'alert' }, t(mode === 'opensandbox' && sandboxUnavailable(capabilities)
          ? 'wizard.execution.noSite' : 'wizard.execution.invalid')) : null);
}

function projectFormSchema(t, selection = newExecution(), lockSelection = false, capabilities = null) {
  const { executionMode, gpuCapacity, nodeGpu, machines } = selection;
  const sandbox = executionMode === 'opensandbox';
  const limits = executionLimits(executionMode, capabilities);
  // Intake is a Host-side draft. Constrain its schema to the human's explicit
  // selection so an assistant cannot replace the backend or request more cards.
  const options = executionOptions(t).filter((item) => !lockSelection || item.value === executionMode);
  return {
    version: 1,
    fields: [
      { id: 'executionMode', path: 'config.executionMode', type: 'select', options, label: t('wizard.execution.title'), help: t('wizard.execution.policy'), required: true, group: 'limits', default: executionMode },
      { id: 'gpuCapacity', path: 'config.resourcePools.gpu', type: 'number', label: t('wizard.execution.capacity'), help: t('intake.help.pools'), required: true, group: 'limits', min: lockSelection ? gpuCapacity : 0, max: lockSelection ? gpuCapacity : limits.pool, default: gpuCapacity },
      { id: 'nodeGpu', path: 'needs.gpu', type: 'number', label: t('wizard.execution.nodeGpu'), help: t('intake.help.pools'), required: true, group: 'limits', min: lockSelection ? nodeGpu : 0, max: lockSelection ? nodeGpu : Math.min(gpuCapacity, limits.perNode), default: nodeGpu },
      ...(executionMode === 'cluster' && machines !== undefined && machines !== '' ? [{
        id: 'machines', path: 'needs.machines', type: 'number', label: t('ws.needs.machines'), help: t('wizard.execution.machines'),
        required: false, group: 'limits', min: lockSelection ? machines : 1, max: lockSelection ? machines : Math.min(8, nodeGpu), default: machines,
      }] : []),
      { id: 'repoPath', path: 'repoPath', type: 'text', label: t('wizard.repoPath'), help: t('intake.help.repoPath'), required: true, group: 'repo', default: '' },
      { id: 'baseBranch', path: 'baseBranch', type: 'text', label: t('wizard.repo.baseBranch'), help: t('intake.help.baseBranch'), required: false, group: 'repo', default: '' },
      { id: 'name', path: 'name', type: 'text', label: t('wizard.name'), help: t('intake.help.name'), required: true, group: 'research', default: '' },
      { id: 'brief', path: 'brief', type: 'textarea', label: t('wizard.brief'), help: t('intake.help.brief'), required: true, group: 'research', rows: 3, default: '' },
      { id: 'initialPrompt', path: 'initialPrompt', type: 'textarea', label: t('wizard.initialPrompt'), help: t('intake.help.initialPrompt'), required: true, group: 'research', rows: 4, default: '' },
      { id: 'maxRunningNodes', path: 'config.maxRunningNodes', type: 'number', label: t('wizard.maxRunningNodes'), help: '', required: false, group: 'limits', min: 1, max: 64, default: 4 },
      { id: 'maxNodes', path: 'config.maxNodes', type: 'number', label: t('wizard.maxNodes'), help: '', required: false, group: 'limits', min: 1, max: 20000, default: 60 },
      { id: 'nodeTimeoutMinutes', path: 'config.nodeTimeoutMinutes', type: 'number', label: t('wizard.nodeTimeoutMinutes'), help: t('intake.help.timeout'), required: false, group: 'timeouts', min: 1, max: limits.minutes, default: 10 },
      { id: 'maxNodeTimeoutMinutes', path: 'config.maxNodeTimeoutMinutes', type: 'number', label: t('wizard.maxNodeTimeoutMinutes'), help: '', required: false, group: 'timeouts', min: 1, max: limits.minutes, default: sandbox ? limits.minutes : 240 },
    ],
  };
}

function projectFormDefaults(schema) {
  const values = {};
  for (const field of schema.fields) values[field.id] = field.default;
  return values;
}

function setProjectFormPath(target, pathValue, value) {
  const parts = String(pathValue).split('.');
  let cursor = target;
  for (let index = 0; index < parts.length - 1; index += 1) {
    const key = parts[index];
    if (!cursor[key] || typeof cursor[key] !== 'object' || Array.isArray(cursor[key])) cursor[key] = {};
    cursor = cursor[key];
  }
  cursor[parts[parts.length - 1]] = value;
}

/** Build the create-project payload from schema paths (manual and NL share this shape). */
function projectFormPayload(schema, values, overrides = {}) {
  const payload = {};
  for (const field of schema.fields) {
    const value = Object.prototype.hasOwnProperty.call(overrides, field.id)
      ? overrides[field.id]
      : values[field.id];
    if (value === undefined || value === null) continue;
    if (typeof value === 'string' && value.trim() === '') continue;
    setProjectFormPath(payload, field.path, value);
  }
  if (!payload?.config || typeof payload?.config !== 'object') payload.config = {};
  return payload;
}
