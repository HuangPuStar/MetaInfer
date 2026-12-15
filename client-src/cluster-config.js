function clusterOf(snapshot) {
  const cluster = asObject(asObject(snapshot).cluster);
  return cluster !== null && Object.keys(cluster).length > 0 ? cluster : null;
}
function clusterEnabledOf(cluster) {
  return asObject(cluster).enabled === true;
}
function clusterModeOf(cluster) {
  const mode = firstString(asObject(cluster).mode);
  return ['local', 'coordinator', 'client', 'both'].indexOf(mode) >= 0 ? mode : 'local';
}
function clusterLeasesOf(cluster) {
  return asArray(asObject(cluster).leases).filter((entry) => entry !== null && typeof entry === 'object');
}
function clusterQueueOf(cluster) {
  return asArray(asObject(cluster).queue).filter((entry) => entry !== null && typeof entry === 'object');
}
function clusterMachinesOf(cluster) {
  return asArray(asObject(cluster).machines).filter((entry) => entry !== null && typeof entry === 'object');
}
function clusterPoolsOf(cluster) {
  return asObject(asObject(cluster).pools);
}

const CLUSTER_CONFIG_ROLES = ['coordinator', 'client', 'both'];

/** Defensive parse of GET /cluster/config / cluster.config responses. */
const PLACEMENT_EMPTY_POLICY = { text: '', spec: null, compiledAt: null, explanation: [], warnings: [], compiler: null, summary: '' };

function placementPolicyOf(project) {
  const policy = asObject(projectConfig(project).placementPolicy);
  return {
    text: firstString(policy.text),
    spec: policy.spec !== null && typeof policy.spec === 'object' && Object.keys(policy.spec).length > 0 ? policy.spec : null,
    compiledAt: finiteNumber(policy.compiledAt),
    explanation: stringListOf(policy.explanation),
    warnings: stringListOf(policy.warnings),
    compiler: firstString(policy.compiler),
    summary: firstString(policy.summary),
  };
}

function placementCompileResultOf(data) {
  const record = asObject(data);
  const rawPolicy = asObject(record?.policy);
  const policy = {
    text: firstString(rawPolicy.text),
    spec: rawPolicy.spec !== null && typeof rawPolicy.spec === 'object' && Object.keys(rawPolicy.spec).length > 0 ? rawPolicy.spec : null,
    compiledAt: finiteNumber(rawPolicy.compiledAt),
    explanation: stringListOf(rawPolicy.explanation),
    warnings: stringListOf(rawPolicy.warnings),
    compiler: firstString(rawPolicy.compiler),
    summary: firstString(rawPolicy.summary),
  };
  return {
    policy,
    explanation: stringListOf(record?.explanation, policy.explanation),
    warnings: stringListOf(record?.warnings, policy.warnings),
    summary: firstString(record?.summary, policy.summary),
    catalog: placementCatalogOf(record),
  };
}

function placementCatalogOf(data) {
  const record = asObject(data);
  const catalog = asObject(record?.catalog);
  const labels = asObject(catalog.labels);
  return {
    machines: asArray(catalog.machines).filter((machine) => machine !== null && typeof machine === 'object'),
    labelKeys: Object.keys(labels),
    labels,
    models: stringListOf(catalog.models),
    machineCount: Math.max(0, Math.round(numberOr(record?.machineCount, 0))),
  };
}

/** Flatten a compiled placement spec into localized rule chips. */
function placementRuleChipsOf(policy, t) {
  const spec = asObject(policy.spec);
  if (policy.spec === null || Object.keys(spec).length === 0) return [];
  const chips = [];
  const require = asObject(spec.require);
  const requireLabels = asObject(require.machineLabels);
  for (const key of Object.keys(requireLabels)) {
    chips.push(t('ws.settings.placement.rule.requireLabels', { key, values: stringListOf(requireLabels[key]).join(',') }));
  }
  if (stringListOf(require.gpuModels).length > 0) {
    chips.push(t('ws.settings.placement.rule.requireModel', { values: stringListOf(require.gpuModels).join(',') }));
  }
  if (stringListOf(require.excludeGpuModels).length > 0) {
    chips.push(t('ws.settings.placement.rule.excludeModel', { values: stringListOf(require.excludeGpuModels).join(',') }));
  }
  if (stringListOf(require.machineIds).length > 0) {
    chips.push(t('ws.settings.placement.rule.requireMachines', { values: stringListOf(require.machineIds).join(',') }));
  }
  if (stringListOf(require.excludeMachineIds).length > 0) {
    chips.push(t('ws.settings.placement.rule.excludeMachines', { values: stringListOf(require.excludeMachineIds).join(',') }));
  }
  const excludeLabels = asObject(require.excludeMachineLabels);
  for (const key of Object.keys(excludeLabels)) {
    chips.push(t('ws.settings.placement.rule.excludeLabels', { key, values: stringListOf(excludeLabels[key]).join(',') }));
  }
  if (firstString(require.colocate) !== '') {
    chips.push(t('ws.settings.placement.rule.colocate', { key: firstString(require.colocate) }));
  }
  if (firstString(spec.preferColocate) !== '') {
    chips.push(t('ws.settings.placement.rule.preferColocate', { key: firstString(spec.preferColocate) }));
  }
  for (const preference of asArray(spec.prefer)) {
    const prefer = asObject(preference);
    const preferLabels = asObject(prefer.machineLabels);
    for (const key of Object.keys(preferLabels)) {
      chips.push(t('ws.settings.placement.rule.preferLabels', { key, values: stringListOf(preferLabels[key]).join(',') }));
    }
    if (stringListOf(prefer.gpuModels).length > 0) {
      chips.push(t('ws.settings.placement.rule.preferModel', { values: stringListOf(prefer.gpuModels).join(',') }));
    }
    if (stringListOf(prefer.machineIds).length > 0) {
      chips.push(t('ws.settings.placement.rule.preferMachines', { values: stringListOf(prefer.machineIds).join(',') }));
    }
  }
  return chips;
}

function placementErrorTextOf(error, t) {
  if (operatorCredentialIssueOf(error)) return describeError(error, t);
  if (error instanceof LabRequestError) {
    if (error.code === 'bad_request' || error.code === 'cluster_config_invalid') {
      return t('ws.settings.placement.invalid') + ': ' + (error.message || '');
    }
    return error.message || t('ws.settings.placement.error');
  }
  return describeError(error, t);
}

function fleetLabelsOf(raw) {
  const labels = asObject(raw);
  const result = {};
  for (const key of Object.keys(labels)) {
    const value = firstString(labels[key]);
    if (key !== '' && value !== '') result[key] = value;
  }
  return result;
}
function fleetLabelChipsOf(raw) {
  const labels = fleetLabelsOf(raw);
  return Object.keys(labels).map((key) => ({ key, value: labels[key], text: key + '=' + labels[key] }));
}

const CLUSTER_FLEET_PLACEMENTS = ['local', 'fleet', 'auto'];
const CLUSTER_FLEET_RUNTIMES = ['none', 'docker', 'podman', 'apptainer'];

// A missing runtime in a saved machine historically means Docker. Only new
// rows opt into direct SSH and use a key distinct from persisted row indices.
function newFleetMachineDraft(machines, sequence) {
  const ids = new Set(machines.map(machine => machine.machineId));
  let index = machines.length + 1;
  while (ids.has('gpu-node-' + index)) index++;
  const machine = { machineId: 'gpu-node-' + index, container: { runtime: 'none' } };
  const draft = fleetDraftOf(fleetConfigOf({ machines: [machine] }));
  return { ...draft.machines[0], key: 'fleet-machine-new-' + sequence };
}

function fleetPairsOf(raw) {
  return asArray(raw)
    .filter((pair) => pair !== null && typeof pair === 'object')
    .map((pair) => ({ from: firstString(pair.from), to: firstString(pair.to) }))
    .filter((pair) => pair.from !== '' && pair.to !== '');
}

function fleetMachineOf(raw, index) {
  const machine = asObject(raw);
  const ssh = asObject(machine.ssh);
  const container = asObject(machine.container);
  const env = asObject(container.env);
  return {
    machineId: firstString(machine.machineId) || 'gpu-node-' + String(index + 1),
    masterAddr: firstString(machine.masterAddr),
    ssh: {
      host: firstString(ssh.host),
      user: firstString(ssh.user) || 'root',
      port: Math.max(1, Math.min(65535, Math.round(numberOr(ssh.port, 22)))),
      keyPath: firstString(ssh.keyPath),
      options: stringListOf(ssh.options),
      command: firstString(ssh.command) || 'ssh',
    },
    container: {
      runtime: CLUSTER_FLEET_RUNTIMES.indexOf(firstString(container.runtime)) >= 0 ? firstString(container.runtime) : 'docker',
      name: firstString(container.name),
      workdir: firstString(container.workdir),
      user: firstString(container.user),
      env: Object.keys(env).reduce((result, key) => {
        result[key] = String(env[key] === undefined || env[key] === null ? '' : env[key]);
        return result;
      }, {}),
    },
    devices: machine.devices === null || machine.devices === undefined
      ? null
      : asArray(machine.devices)
        .filter((device) => device !== null && typeof device === 'object')
        .map((device, deviceIndex) => ({
          id: firstString(device.id) || String(deviceIndex),
          localId: firstString(device.localId) || firstString(device.id) || String(deviceIndex),
          model: firstString(device.model) || 'GPU',
          memoryMiB: Math.max(0, Math.round(numberOr(device.memoryMiB, 0))),
        })),
    pathMap: fleetPairsOf(machine.pathMap),
    labels: fleetLabelsOf(machine.labels),
  };
}

function fleetConfigOf(raw) {
  const fleet = asObject(raw);
  return {
    enabled: fleet.enabled === true,
    placementMode: CLUSTER_FLEET_PLACEMENTS.indexOf(firstString(fleet.placementMode)) >= 0 ? firstString(fleet.placementMode) : 'local',
    masterPort: Math.max(1024, Math.min(65535, Math.round(numberOr(fleet.masterPort, 29500)))),
    pathMap: fleetPairsOf(fleet.pathMap),
    machines: asArray(fleet.machines)
      .filter((machine) => machine !== null && typeof machine === 'object')
      .map((machine, index) => fleetMachineOf(machine, index)),
  };
}

/** Editable fleet draft: scalar fields are strings, env/options are text lines. */
function fleetDraftOf(fleet) {
  return {
    enabled: fleet.enabled === true,
    placementMode: CLUSTER_FLEET_PLACEMENTS.indexOf(firstString(fleet.placementMode)) >= 0 ? firstString(fleet.placementMode) : 'local',
    masterPort: String(Math.round(numberOr(fleet.masterPort, 29500))),
    pathMap: fleet.pathMap.map((pair, index) => ({ key: 'fleet-path-' + index, from: pair.from, to: pair.to })),
    machines: fleet.machines.map((machine, index) => ({
      key: 'fleet-machine-' + index,
      machineId: machine.machineId,
      masterAddr: machine.masterAddr,
      sshHost: machine.ssh.host,
      sshUser: machine.ssh.user,
      sshPort: String(machine.ssh.port),
      sshKeyPath: machine.ssh.keyPath,
      sshOptions: machine.ssh.options.join('\n'),
      sshCommand: machine.ssh.command,
      containerRuntime: machine.container.runtime,
      containerName: machine.container.name,
      containerWorkdir: machine.container.workdir,
      containerUser: machine.container.user,
      containerEnv: Object.keys(machine.container.env).map((key) => key + '=' + machine.container.env[key]).join('\n'),
      devicesMode: machine.devices === null ? 'auto' : 'manual',
      devices: asArray(machine.devices).map((device, deviceIndex) => ({
        key: 'fleet-device-' + index + '-' + deviceIndex,
        id: device.id,
        localId: device.localId,
        model: device.model,
        memoryMiB: String(Math.round(numberOr(device.memoryMiB, 0))),
      })),
      pathMap: machine.pathMap.map((pair, pairIndex) => ({ key: 'fleet-machine-path-' + index + '-' + pairIndex, from: pair.from, to: pair.to })),
      labels: Object.keys(machine.labels).map((key, labelIndex) => ({ key: 'fleet-machine-label-' + index + '-' + labelIndex, name: key, value: machine.labels[key] })),
      advancedOpen: false,
    })),
  };
}

/** Build the API fleet object from the draft; returns { fleet } or { error }. */
function fleetConfigFromDraft(draft, t) {
  const pathMap = asArray(draft.pathMap)
    .map((row) => ({ from: clusterConfigTrimmed(row?.from), to: clusterConfigTrimmed(row?.to) }))
    .filter((row) => row?.from !== '' && row?.to !== '');
  const machines = [];
  for (const row of asArray(draft.machines)) {
    const machineId = clusterConfigTrimmed(row?.machineId);
    const sshHost = clusterConfigTrimmed(row?.sshHost);
    if (machineId === '' && sshHost === '') continue;
    const env = {};
    for (const line of String(row?.containerEnv === undefined || row?.containerEnv === null ? '' : row?.containerEnv).split('\n')) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      const separator = trimmed.indexOf('=');
      if (separator <= 0) return { error: t('ws.clusterConfig.fleet.container.env.invalid') };
      env[trimmed.slice(0, separator).trim()] = trimmed.slice(separator + 1).trim();
    }
    const manualDevices = asArray(row?.devices)
      .map((device) => ({
        id: clusterConfigTrimmed(device.id),
        localId: clusterConfigTrimmed(device.localId) || clusterConfigTrimmed(device.id),
        model: clusterConfigTrimmed(device.model) || 'GPU',
        memoryMiB: Math.max(0, Math.round(numberOr(device.memoryMiB, 0))),
      }))
      .filter((device) => device.id !== '');
    machines.push({
      machineId: machineId === '' ? 'gpu-node-' + String(machines.length + 1) : machineId,
      masterAddr: clusterConfigTrimmed(row?.masterAddr) === '' ? null : clusterConfigTrimmed(row?.masterAddr),
      ssh: {
        host: sshHost,
        user: clusterConfigTrimmed(row?.sshUser) || 'root',
        port: Math.max(1, Math.min(65535, Math.round(numberOr(row?.sshPort, 22)))),
        keyPath: clusterConfigTrimmed(row?.sshKeyPath),
        options: String(row?.sshOptions === undefined || row?.sshOptions === null ? '' : row?.sshOptions)
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line !== ''),
        command: clusterConfigTrimmed(row?.sshCommand) || 'ssh',
      },
      container: row?.containerRuntime === 'none' ? { runtime: 'none', env } : {
        runtime: CLUSTER_FLEET_RUNTIMES.indexOf(firstString(row?.containerRuntime)) >= 0 ? firstString(row?.containerRuntime) : 'docker',
        name: clusterConfigTrimmed(row?.containerName),
        workdir: clusterConfigTrimmed(row?.containerWorkdir),
        user: clusterConfigTrimmed(row?.containerUser),
        env,
      },
      devices: row?.devicesMode === 'auto' ? null : manualDevices,
      labels: (() => {
        const labels = {};
        for (const labelRow of asArray(row?.labels)) {
          const key = clusterConfigTrimmed(labelRow.name).toLowerCase();
          const value = clusterConfigTrimmed(labelRow.value).toLowerCase();
          if (key !== '' && value !== '') labels[key] = value;
        }
        return labels;
      })(),
      pathMap: asArray(row?.pathMap)
        .map((pair) => ({ from: clusterConfigTrimmed(pair.from), to: clusterConfigTrimmed(pair.to) }))
        .filter((pair) => pair.from !== '' && pair.to !== ''),
    });
  }
  return {
    fleet: {
      enabled: draft.enabled === true,
      placementMode: CLUSTER_FLEET_PLACEMENTS.indexOf(firstString(draft.placementMode)) >= 0 ? firstString(draft.placementMode) : 'local',
      masterPort: Math.max(1024, Math.min(65535, Math.round(numberOr(draft.masterPort, 29500)))),
      pathMap,
      machines,
    },
  };
}

/** Node fleet helpers (remote execution + multi-machine lease). */
function nodeRemoteOf(node) {
  const remote = asObject(asObject(node).remote);
  return remote !== null && typeof remote === 'object' && firstString(remote.mode) === 'fleet' ? remote : null;
}
function nodeLeaseMachinesOf(node) {
  const lease = asObject(asObject(node).lease);
  if (lease === null || typeof lease !== 'object') return [];
  return asArray(lease.machines).filter((group) => group !== null && typeof group === 'object');
}
function nodeIsFleetOf(node) {
  return nodeRemoteOf(node) !== null || nodeLeaseMachinesOf(node).length > 1;
}
function nodeFleetMachineCountOf(node) {
  const remote = nodeRemoteOf(node);
  const machineIds = remote === null ? [] : stringListOf(remote.machineIds);
  if (machineIds.length > 0) return machineIds.length;
  return Math.max(1, nodeLeaseMachinesOf(node).length || 1);
}
function nodeFleetGpuCountOf(node) {
  const machines = nodeLeaseMachinesOf(node);
  let count = 0;
  for (const group of machines) count += stringListOf(group.deviceIds).length;
  if (count > 0) return count;
  const needs = nodeNeedsOf(node);
  return Math.max(1, numberOr(needs.gpu, numberOr(needs.machines, 1)));
}
function nodeFleetBadgeTextOf(node, t) {
  return t('ws.fleet.badge', { machines: nodeFleetMachineCountOf(node), gpus: nodeFleetGpuCountOf(node) });
}

function clusterConfigPayloadOf(data) {
  const record = asObject(data);
  const raw = asObject(record?.config);
  const listen = asObject(raw.listen);
  return {
    path: firstString(record?.path),
    config: {
      enabled: raw.enabled === true,
      role: CLUSTER_CONFIG_ROLES.indexOf(firstString(raw.role)) >= 0 ? firstString(raw.role) : 'both',
      clusterId: firstString(raw.clusterId) || 'default',
      instanceId: firstString(raw.instanceId),
      machineId: firstString(raw.machineId),
      coordinatorId: firstString(raw.coordinatorId),
      userId: firstString(raw.userId) || 'default',
      url: firstString(raw.url),
      listenHost: firstString(listen.host) || '127.0.0.1',
      listenPort: Math.max(1, Math.round(numberOr(listen.port, 8791))),
      tokenSet: raw.tokenSet === true,
      tokenMasked: firstString(raw.tokenMasked),
      heartbeatMs: Math.max(1000, Math.round(numberOr(raw.heartbeatMs, 10000))),
      leaseTtlMs: Math.max(1000, Math.round(numberOr(raw.leaseTtlMs, 900000))),
      devices: raw.devices === null || raw.devices === undefined
        ? null
        : asArray(raw.devices)
          .filter((device) => device !== null && typeof device === 'object')
          .map((device) => ({
            id: firstString(device.id),
            model: firstString(device.model),
            memoryMiB: Math.max(0, Math.round(numberOr(device.memoryMiB, 0))),
          })),
      priority: Math.round(numberOr(raw.priority, 0)),
      dashboard: raw.dashboard !== false,
      allowMultipleCoordinators: raw.allowMultipleCoordinators === true,
      claimDir: firstString(raw.claimDir),
      stateFile: firstString(raw.stateFile),
      fleet: fleetConfigOf(raw.fleet),
    },
    status: asObject(record?.status),
    activeLeases: Math.max(0, Math.round(numberOr(record?.activeLeases, 0))),
    canApply: record?.canApply !== false,
    warnings: stringListOf(record?.warnings),
  };
}

/** Form draft (all scalar inputs are strings; token is never prefilled). */
function clusterConfigDraftOf(payload) {
  const config = asObject(payload).config;
  const status = asObject(asObject(payload).status);
  const devices = asArray(config.devices);
  const listenPort = Math.max(1, Math.round(numberOr(config.listenPort, 8791)));
  const derivedUrl = 'http://127.0.0.1:' + String(listenPort);
  return {
    enabled: config.enabled === true,
    role: CLUSTER_CONFIG_ROLES.indexOf(firstString(config.role)) >= 0 ? firstString(config.role) : 'both',
    clusterId: firstString(config.clusterId) || 'default',
    machineId: firstString(config.machineId) || firstString(status.machineId),
    userId: firstString(config.userId) || 'default',
    instanceId: firstString(config.instanceId),
    coordinatorId: firstString(config.coordinatorId),
    url: firstString(config.url) || derivedUrl,
    listenHost: firstString(config.listenHost) || '127.0.0.1',
    listenPort: String(listenPort),
    heartbeatSeconds: String(Math.round(numberOr(config.heartbeatMs, 10000) / 1000)),
    leaseTtlMinutes: String(Math.round(numberOr(config.leaseTtlMs, 900000) / 60000)),
    tokenInput: '',
    tokenClear: false,
    devicesMode: config.devices === null ? 'auto' : 'manual',
    devices: devices.map((device, index) => ({
      key: 'cluster-device-' + index,
      id: firstString(device.id),
      model: firstString(device.model),
      memoryMiB: String(Math.round(numberOr(device.memoryMiB, 0))),
    })),
    dashboard: config.dashboard !== false,
    allowMultipleCoordinators: config.allowMultipleCoordinators === true,
    priority: String(Math.round(numberOr(config.priority, 0))),
    claimDir: firstString(config.claimDir),
    stateFile: firstString(config.stateFile),
    fleet: fleetDraftOf(fleetConfigOf(config.fleet)),
  };
}

function clusterConfigTrimmed(value) {
  return String(value === undefined || value === null ? '' : value).trim();
}

/** Build the POST patch (and inline error) from only the fields the user changed. */
function clusterConfigPatchOf(draft, payload, t) {
  const config = asObject(payload).config;
  const patch = {};
  const role = CLUSTER_CONFIG_ROLES.indexOf(firstString(draft.role)) >= 0 ? firstString(draft.role) : 'both';
  const clusterId = clusterConfigTrimmed(draft.clusterId) || 'default';
  const machineId = clusterConfigTrimmed(draft.machineId);
  const userId = clusterConfigTrimmed(draft.userId) || 'default';
  const priority = Math.round(numberOr(draft.priority, 0));
  if (draft.enabled === true !== (config.enabled === true)) patch.enabled = draft.enabled === true;
  if (role !== firstString(config.role)) patch.role = role;
  if (clusterId !== firstString(config.clusterId)) patch.clusterId = clusterId;
  if (machineId !== firstString(config.machineId)) patch.machineId = machineId === '' ? null : machineId;
  if (userId !== firstString(config.userId)) patch.userId = userId;
  if (priority !== Math.round(numberOr(config.priority, 0))) patch.priority = priority;
  if ((draft.dashboard === true) !== (config.dashboard !== false)) patch.dashboard = draft.dashboard === true;
  if ((draft.allowMultipleCoordinators === true) !== (config.allowMultipleCoordinators === true)) {
    patch.allowMultipleCoordinators = draft.allowMultipleCoordinators === true;
  }
  const instanceId = clusterConfigTrimmed(draft.instanceId);
  const coordinatorId = clusterConfigTrimmed(draft.coordinatorId);
  const url = clusterConfigTrimmed(draft.url);
  const listenHost = clusterConfigTrimmed(draft.listenHost) || '127.0.0.1';
  const listenPort = Math.max(1, Math.round(numberOr(draft.listenPort, 8791)));
  const claimDir = clusterConfigTrimmed(draft.claimDir);
  const stateFile = clusterConfigTrimmed(draft.stateFile);
  if (instanceId !== firstString(config.instanceId)) patch.instanceId = instanceId === '' ? null : instanceId;
  if (coordinatorId !== firstString(config.coordinatorId)) patch.coordinatorId = coordinatorId === '' ? null : coordinatorId;
  if (url !== firstString(config.url)) patch.url = url === '' ? null : url;
  if (claimDir !== firstString(config.claimDir)) patch.claimDir = claimDir === '' ? null : claimDir;
  if (stateFile !== firstString(config.stateFile)) patch.stateFile = stateFile === '' ? null : stateFile;
  if (listenHost !== firstString(config.listenHost) || listenPort !== Math.round(numberOr(config.listenPort, 8791))) {
    patch.listen = { host: listenHost, port: listenPort };
  }
  const heartbeatSeconds = Math.max(1, Math.round(numberOr(draft.heartbeatSeconds, 10)));
  const leaseTtlMinutes = Math.max(1, Math.round(numberOr(draft.leaseTtlMinutes, 15)));
  if (heartbeatSeconds * 1000 !== Math.round(numberOr(config.heartbeatMs, 10000))) patch.heartbeatMs = heartbeatSeconds * 1000;
  if (leaseTtlMinutes * 60000 !== Math.round(numberOr(config.leaseTtlMs, 900000))) patch.leaseTtlMs = leaseTtlMinutes * 60000;
  const manualDevices = asArray(draft.devices)
    .map((device) => ({
      id: clusterConfigTrimmed(device.id),
      model: clusterConfigTrimmed(device.model),
      memoryMiB: Math.max(0, Math.round(numberOr(device.memoryMiB, 0))),
    }))
    .filter((device) => device.id !== '');
  const devicesChanged = draft.devicesMode === 'auto'
    ? config.devices !== null
    : JSON.stringify(manualDevices) !== JSON.stringify(config.devices === null ? [] : config.devices);
  if (devicesChanged) patch.devices = draft.devicesMode === 'auto' ? null : manualDevices;
  if (draft.tokenClear === true) patch.token = '';
  else if (clusterConfigTrimmed(draft.tokenInput) !== '') patch.token = String(draft.tokenInput).trim();
  const builtFleet = fleetConfigFromDraft(draft.fleet, t);
  if (builtFleet.error !== undefined) return { patch, error: builtFleet.error };
  if (JSON.stringify(fleetConfigOf(builtFleet.fleet)) !== JSON.stringify(fleetConfigOf(config.fleet))) patch.fleet = builtFleet.fleet;
  return { patch, error: '' };
}

function clusterConfigErrorTextOf(error, t) {
  if (operatorCredentialIssueOf(error)) return describeError(error, t);
  if (error instanceof LabRequestError) {
    if (error.code === 'cluster_busy') return t('ws.clusterConfig.error.busy');
    if (error.code === 'bad_request' || error.code === 'cluster_config_invalid') {
      return t('ws.clusterConfig.error.invalid') + ': ' + (error.message || '');
    }
    if (error.code === 'unavailable') return t('ws.clusterConfig.error.unavailable');
    return error.message || t('ws.clusterConfig.loadError');
  }
  return describeError(error, t);
}

function clusterConfigStatusUrlOf(status) {
  const record = asObject(status);
  return firstString(record?.url, record?.coordinatorUrl);
}

function clusterConfigMachinesSummaryOf(status, t) {
  const machines = clusterMachinesOf(asObject(status));
  if (machines.length === 0) return t('ws.cluster.empty');
  return machines.map((machine) => {
    const devices = asArray(machine.devices);
    return (firstString(machine.machineId) || '—') + ' · ' + t('ws.clusterConfig.devices.summary', { count: devices.length });
  }).join(' · ');
}

async function copyTextToClipboard(value) {
  const text = String(value === undefined || value === null ? '' : value);
  if (text === '') return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (error) {
    reportClientFault('cluster.statusUrl', error);
    return false;
  }
  return false;
}

function clusterPoolSummaryTextOf(cluster, t) {
  const pools = clusterPoolsOf(cluster);
  const keys = Object.keys(pools);
  if (keys.length === 0) return t('ws.cluster.empty');
  return keys.map((key) => {
    const pool = asObject(pools[key]);
    return t('ws.cluster.poolRow', {
      pool: key,
      used: Math.round(numberOr(pool.used, 0)),
      total: Math.round(numberOr(pool.total, 0)),
      free: Math.round(numberOr(pool.free, 0)),
    });
  }).join(' · ');
}
