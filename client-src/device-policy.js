/** Physical IDs are machine indices, not pool sizes or visible ordinals. */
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
  if (mode !== 'opensandbox' && capabilities.directDeviceExecution !== true) return 'device.directUnsupported';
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

function deviceModulesOf(execution) {
  const profile = execution?.profiles?.[execution.defaultProfile || 'dsh'];
  return Array.isArray(profile?.requiredPythonModules) ? profile.requiredPythonModules.join(', ') : '';
}

/** Invalid input is never normalized to an unrestricted policy. */
function readDevicePolicy(values, capabilities, existing) {
  const allowed = parseDeviceList(values.allowedPhysicalDevicesInput);
  const exact = parseDeviceList(values.physicalDevicesInput);
  if (!allowed || !exact) return { issue: 'device.invalid' };
  const restricted = allowed.length || exact.length;
  const backend = deviceBackendIssue(values.executionMode, capabilities);
  if (restricted && backend) return { issue: backend };
  if (allowed.length && exact.some(id => !allowed.includes(id))) return { issue: 'device.subset' };
  if (restricted && Number(values.machines) > 1) return { issue: 'device.clusterLocal' };
  const policy = restricted ? {
    ...(allowed.length ? { allowedPhysicalDevices: allowed } : {}),
    ...(exact.length ? { physicalDevices: exact } : {}),
  } : null;
  const issue = deviceDemandIssue(policy, values.nodeGpu, values.machines);
  if (issue) return { issue };
  const raw = String(values.requiredPythonModules ?? '').trim();
  if (!raw && !deviceModulesOf(existing)) return { policy };
  if (raw && !policy) return { issue: 'device.modulesPolicy' };
  const name = existing?.defaultProfile || 'dsh';
  const previous = existing?.profiles?.[name];
  if (backend || !['local', 'cluster'].includes(values.executionMode) || capabilities?.requiredPythonModules !== true
    || (previous?.driver && previous.driver !== 'dsh') || previous?.sandboxProfile) return { issue: 'device.modulesUnsupported' };
  const modules = raw ? raw.split(/[,，]/).map(value => value.trim()) : [];
  if (modules.length > 16 || new Set(modules).size !== modules.length
    || modules.some(value => !/^[a-zA-Z_][a-zA-Z_0-9]{0,63}$/.test(value))) return { issue: 'device.modulesInvalid' };
  // Patch only the default profile. Keep DSH model preferences, never copy a
  // legacy execution target or arbitrary machine settings from a stale draft.
  const profile = { driver: 'dsh' };
  if (previous?.model) profile.model = previous.model;
  if (previous?.reasoningEffort) profile.reasoningEffort = previous.reasoningEffort;
  if (modules.length) profile.requiredPythonModules = modules;
  return { policy, execution: { defaultProfile: name, profiles: { [name]: profile } } };
}

function DevicePolicyFields({ values = {}, capabilities, onChange, disabled = false, t, existing }) {
  const issue = deviceBackendIssue(values.executionMode, capabilities);
  const result = readDevicePolicy(values, capabilities, existing);
  const hasInput = !!(values.allowedPhysicalDevicesInput || values.physicalDevicesInput);
  const direct = ['local', 'cluster'].includes(values.executionMode) && capabilities?.directDeviceExecution === true;
  const profile = existing?.profiles?.[existing.defaultProfile || 'dsh'];
  const canCheck = direct && !issue && hasInput && capabilities?.requiredPythonModules === true
    && (!profile?.driver || profile.driver === 'dsh') && !profile?.sandboxProfile;
  const field = (id, key, hint) => h(LabField, { label: t(key), hint: t(hint) },
    h(LabInput, {
      type: 'text', value: values[id] ?? '', ariaLabel: t(key), disabled: disabled || !!issue,
      onChange: event => onChange({ [id]: event.target.value }),
    }));
  return h('div', { className: 'rl-device-policy', role: 'group', 'aria-label': t('device.title') },
    h('h4', { className: 'rl-section-title' }, t('device.title')),
    direct ? h('p', { className: 'rl-hint' }, t('device.direct')) : null,
    issue ? h('p', { className: 'rl-hint', role: 'status' }, t(issue)) : null,
    !issue || hasInput ? h('div', { className: 'rl-form-grid' },
      field('allowedPhysicalDevicesInput', 'device.allowed', 'device.allowedHelp'),
      field('physicalDevicesInput', 'device.exact', 'device.exactHelp')) : null,
    !issue ? h('p', { className: 'rl-hint' }, t('device.syntax')) : null,
    values.executionMode === 'cluster' && !issue ? h('p', { className: 'rl-hint' }, t('device.clusterLocal')) : null,
    canCheck ? field('requiredPythonModules', 'device.requiredPythonModules', 'device.modulesHint') : null,
    canCheck && values.modulesBaseline !== undefined ? h('p', { className: 'rl-hint' }, t('device.modulesFuture')) : null,
    result.issue && result.issue !== issue ? h('p', { role: 'alert', className: 'rl-error-text' }, t(result.issue)) : null,
    (hasInput || values.requiredPythonModules) && EXECUTION_MODES.includes(values.executionMode) && capabilities?.devicePolicy === true
      ? h(LabButton, { label: t(values.requiredPythonModules ? 'device.clearWithModules' : 'device.clear'), variant: 'ghost', disabled,
        onClick: () => onChange({ ...devicePolicyDraft(null), requiredPythonModules: '' }) }) : null);
}

function projectIdentity(name, id, t) {
  return name && id && name !== id ? t('device.wait.identity', { name, id }) : name || id;
}

function isDeviceWait(wait) {
  return ['physical_devices_busy', 'physical_devices_unavailable'].includes(wait?.code) && wait.waitingCount !== 0;
}

/** The Host describes the oldest waiting node, not a project-wide halt. */
function deviceWaitView(wait, t, now = Date.now(), stale = false) {
  if (!isDeviceWait(wait)) return null;
  const ids = [...new Set(asArray(wait.physicalDevices).filter(id => Number.isSafeInteger(id) && id >= 0 && id <= 1023))];
  const separator = t('device.wait.separator');
  const devices = ids.join(separator);
  const count = wait.gpuCount;
  const choice = Number.isSafeInteger(count) && count > 0 && count < ids.length;
  let label = !ids.length ? t('device.wait.generic')
    : choice ? t('device.wait.choice', { count, devices })
    : ids.length > 1 ? t('device.wait.all', { devices }) : t('device.wait.one', { devices });
  const unavailable = wait.code === 'physical_devices_unavailable';
  if (unavailable) label = t('device.wait.unavailable', { devices });
  const node = firstString(wait.nodeId);
  const multiple = Number.isSafeInteger(wait.waitingCount) && wait.waitingCount > 1;
  if (node) label = t(multiple ? 'device.wait.oldest' : 'device.wait.node', { node, label });
  if (stale) label = t('device.wait.stale', { label });

  const minutes = Number.isFinite(wait.since) && wait.since > 0 && now >= wait.since
    ? Math.floor((now - wait.since) / 60000) : null;
  const elapsed = stale ? '' : minutes === null ? t('device.wait.unknownTime')
    : minutes === 0 ? t('device.wait.recent') : t('device.wait.minutes', { minutes });
  const details = [];
  for (const owner of unavailable ? [] : asArray(wait.owners)) {
    const id = firstString(owner?.projectId).trim();
    const held = ids.filter(device => asArray(owner?.physicalDevices).includes(device));
    if (!id || !held.length) continue;
    const project = projectIdentity(firstString(owner.projectName).trim(), id, t);
    const holder = ids.length === 1 ? t('device.wait.holder', { project })
      : t('device.wait.cardHolder', { devices: held.join(separator), project });
    const failed = owner.status === 'failed' && firstString(owner.nodeId)
      ? t('device.wait.failedHolder', { node: owner.nodeId }) : '';
    details.push(holder + failed);
  }
  if (!details.length) details.push(t(unavailable ? 'device.wait.check' : 'device.wait.unknownHolder'));
  if (multiple) details.push(t('device.wait.count', { count: wait.waitingCount }));
  if (Number.isSafeInteger(wait.runningCount) && wait.runningCount > 0) {
    details.unshift(t('device.wait.running', { count: wait.runningCount }));
  }
  const detail = details.join(' · ');
  return { label, elapsed, detail, text: [label, elapsed, detail].filter(Boolean).join(' · ') };
}

function queueDeviceWait(why, nodeId, wait, t, now = Date.now()) {
  if (!isDeviceWait(why)) return null;
  const owners = nodeId && nodeId === wait?.nodeId ? wait.owners : undefined;
  return deviceWaitView({ ...why, owners }, t, now).text;
}

function DeviceWaitNotice({ view }) {
  return h('span', { className: 'rl-device-wait' },
    h('strong', null, view.label),
    view.elapsed ? h('span', { 'aria-live': 'off' }, ' · ' + view.elapsed) : null,
    ' · ' + view.detail);
}

function WorkspaceDeviceWait({ wait, paused, stale, t }) {
  // Local minute display only; do not tick the whole DAG or poll the Host.
  const now = useNow(!paused && !stale, 30000);
  return h('div', { className: 'rl-workspace-device-wait', role: 'status', 'aria-atomic': false },
    h(DeviceWaitNotice, { view: deviceWaitView(wait, t, now, paused || stale) }));
}

function DevicePolicySummary({ policy, execution, t }) {
  if (!policy) return null;
  const modules = deviceModulesOf(execution);
  return h('div', { className: 'rl-field' },
    modules ? h(LabInfoRow, { label: t('device.requiredPythonModules'), value: modules, mono: true }) : null,
    policy.allowedPhysicalDevices?.length ? h(LabInfoRow, {
      label: t('device.allowed'), value: policy.allowedPhysicalDevices.join(', '), mono: true,
    }) : null,
    policy.physicalDevices?.length ? h(LabInfoRow, {
      label: t('device.exact'), value: policy.physicalDevices.join(', '), mono: true,
    }) : null);
}
