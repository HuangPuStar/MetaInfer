/** Physical IDs are Host indices, not pool sizes or container-local ordinals. */
function devicePolicyDraft(policy) {
  const text = value => Array.isArray(value) ? value.join(', ') : '';
  return {
    allowedPhysicalDevicesInput: text(policy?.allowedPhysicalDevices),
    physicalDevicesInput: text(policy?.physicalDevices),
  };
}

function parseDeviceList(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return [];
  const parts = value.split(/[,，]/).map(item => item.trim());
  if (parts.length > 64 || parts.some(part => !/^\d{1,4}$/.test(part) || Number(part) > 1023)) return null;
  const ids = parts.map(Number);
  return new Set(ids).size === ids.length ? ids.sort((a, b) => a - b) : null;
}

function deviceBackendIssue(mode, capabilities) {
  if (!EXECUTION_MODES.includes(mode)) return 'device.legacy';
  if (capabilities?.devicePolicy !== true) return 'device.unsupported';
  if (mode === 'opensandbox' && capabilities.sandboxDeviceSelection !== true) return 'device.sandboxUnsupported';
  if (mode === 'cluster' && capabilities.clusterPlacementMode === 'fleet') return 'device.clusterLocal';
  return '';
}

function deviceDemandIssue(policy, gpu, machines) {
  if (!policy || !gpu) return '';
  if (Number(machines) > 1) return 'device.clusterLocal';
  if (policy.physicalDevices?.length && policy.physicalDevices.length !== gpu) return 'device.count';
  if (policy.allowedPhysicalDevices?.length && gpu > policy.allowedPhysicalDevices.length) return 'device.capacity';
  return '';
}

/** Invalid input is never normalized to an unrestricted policy. */
function readDevicePolicy(values, capabilities) {
  const allowed = parseDeviceList(values.allowedPhysicalDevicesInput);
  const exact = parseDeviceList(values.physicalDevicesInput);
  if (!allowed || !exact) return { issue: 'device.invalid' };
  if (!allowed.length && !exact.length) return { policy: null };
  const backend = deviceBackendIssue(values.executionMode, capabilities);
  if (backend) return { issue: backend };
  if (allowed.length && exact.some(id => !allowed.includes(id))) return { issue: 'device.subset' };
  if (Number(values.machines) > 1) return { issue: 'device.clusterLocal' };
  const policy = {
    ...(allowed.length ? { allowedPhysicalDevices: allowed } : {}),
    ...(exact.length ? { physicalDevices: exact } : {}),
  };
  const issue = deviceDemandIssue(policy, values.nodeGpu, values.machines);
  return issue ? { issue } : { policy };
}

function DevicePolicyFields({ values, capabilities, onChange, disabled = false, t }) {
  const issue = deviceBackendIssue(values.executionMode, capabilities);
  const result = readDevicePolicy(values, capabilities);
  const hasInput = !!(values.allowedPhysicalDevicesInput || values.physicalDevicesInput);
  const field = (id, key, hint) => h(LabField, { label: t(key), hint: t(hint) },
    h(LabInput, {
      type: 'text', value: values[id] ?? '', ariaLabel: t(key), disabled: disabled || !!issue,
      onChange: event => onChange({ [id]: event.target.value }),
    }));
  return h('div', { className: 'rl-device-policy', role: 'group', 'aria-label': t('device.title') },
    h('h4', { className: 'rl-section-title' }, t('device.title')),
    issue ? h('p', { className: 'rl-hint', role: 'status' }, t(issue)) : null,
    !issue || hasInput ? h('div', { className: 'rl-form-grid' },
      field('allowedPhysicalDevicesInput', 'device.allowed', 'device.allowedHelp'),
      field('physicalDevicesInput', 'device.exact', 'device.exactHelp')) : null,
    !issue ? h('p', { className: 'rl-hint' }, t('device.syntax')) : null,
    values.executionMode === 'cluster' && !issue ? h('p', { className: 'rl-hint' }, t('device.clusterLocal')) : null,
    result.issue && result.issue !== issue ? h('p', { role: 'alert', className: 'rl-error-text' }, t(result.issue)) : null,
    hasInput && EXECUTION_MODES.includes(values.executionMode) && capabilities?.devicePolicy === true
      ? h(LabButton, { label: t('device.clear'), variant: 'ghost', disabled,
        onClick: () => onChange(devicePolicyDraft(null)) }) : null);
}

function DevicePolicySummary({ policy, t }) {
  if (!policy) return null;
  return h('div', { className: 'rl-field' },
    policy.allowedPhysicalDevices?.length ? h(LabInfoRow, {
      label: t('device.allowed'), value: policy.allowedPhysicalDevices.join(', '), mono: true,
    }) : null,
    policy.physicalDevices?.length ? h(LabInfoRow, {
      label: t('device.exact'), value: policy.physicalDevices.join(', '), mono: true,
    }) : null);
}
