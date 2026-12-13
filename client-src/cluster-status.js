/** Top-bar cluster chip: mode, GPU free/total and queue length. */
function ClusterModal({ projectId, onClose, onOpenConfig, t }) {
  const { state, refresh } = useCluster(projectId, t, true);
  const cluster = asObject(state.cluster);
  const machines = clusterMachinesOf(cluster);
  const leases = clusterLeasesOf(cluster);
  const queue = clusterQueueOf(cluster);
  const fleet = asObject(asObject(cluster).fleet);
  const fleetMachines = asArray(fleet.machines).filter((machine) => machine !== null && typeof machine === 'object');
  const pools = clusterPoolsOf(cluster);
  const poolKeys = Object.keys(pools);
  const deviceList = (devices) => {
    const list = asArray(devices).filter((device) => device !== null && typeof device === 'object');
    if (list.length === 0) return h('p', { className: 'rl-hint' }, '—');
    return h(
      'div',
      { className: 'rl-device-list' },
      list.map((device, index) => h(
        'div',
        { key: firstString(device.id) || 'device-' + index, className: 'rl-device-row' },
        h('span', { className: 'rl-device-id' }, firstString(device.id) || '—'),
        h('span', { className: 'rl-device-model' }, firstString(device.model) || '—'),
        finiteNumber(device.memoryMiB) !== null
          ? h('span', { className: 'rl-device-memory' }, t('ws.cluster.memory', { memory: Math.round(numberOr(device.memoryMiB, 0)) }))
          : null,
      )),
    );
  };
  let body;
  if (state.phase === 'loading' && state.cluster === null) {
    body = h(LabLoading, { label: t('ws.cluster.loading') });
  } else {
    body = h(
      'div',
      { className: 'rl-cluster-body' },
      h('p', { className: 'rl-hint' }, t('ws.cluster.twoLayerNote')),
      state.error !== '' ? h('p', { className: 'rl-error-text', role: 'alert' }, t('ws.cluster.error') + ': ' + state.error) : null,
      clusterEnabledOf(cluster)
        ? h(
            'div',
            { className: 'rl-report-section' },
            h(LabInfoRow, { label: t('ws.cluster.mode'), value: t('ws.cluster.mode.' + clusterModeOf(cluster)) }),
            h(LabInfoRow, { label: t('ws.cluster.instance'), value: firstString(cluster.instanceId) || '—', mono: true }),
            h(LabInfoRow, { label: t('ws.cluster.machine'), value: firstString(cluster.machineId) || '—', mono: true }),
            h(LabInfoRow, { label: t('ws.cluster.connected'), value: cluster.connected === true ? '✓' : '—' }),
            firstString(cluster.coordinatorUrl)
              ? h(LabInfoRow, { label: t('ws.cluster.coordinator'), value: firstString(cluster.coordinatorUrl), mono: true })
              : null,
            finiteNumber(cluster.heartbeatAt) !== null
              ? h(LabInfoRow, { label: t('ws.cluster.heartbeat'), value: formatDateTime(cluster.heartbeatAt, t) })
              : null,
          )
        : h('p', { className: 'rl-hint' }, t('ws.cluster.disabled')),
      firstString(cluster.error)
        ? h(LabErrorAlert, { ...formatClientErrorParts(cluster.error, t), t })
        : null,
      poolKeys.length > 0
        ? h(
            'div',
            { className: 'rl-report-section' },
            h('h4', { className: 'rl-report-section-title' }, t('ws.cluster.pools')),
            poolKeys.map((key) => h(
              'p',
              { key, className: 'rl-cluster-line' },
              t('ws.cluster.poolRow', {
                pool: key,
                used: Math.round(numberOr(asObject(pools[key]).used, 0)),
                total: Math.round(numberOr(asObject(pools[key]).total, 0)),
                free: Math.round(numberOr(asObject(pools[key]).free, 0)),
              }),
            )),
          )
        : null,
      h(
        'div',
        { className: 'rl-report-section' },
        h('h4', { className: 'rl-report-section-title' }, t('ws.cluster.machines')),
        machines.length === 0
          ? h('p', { className: 'rl-hint' }, t('ws.cluster.empty'))
          : machines.map((machine, index) => h(
              'div',
              { key: firstString(machine.machineId) || 'machine-' + index, className: 'rl-cluster-card' },
              h('p', { className: 'rl-cluster-line rl-cluster-mono' }, firstString(machine.machineId) || '—'),
              h('p', { className: 'rl-cluster-line rl-hint' }, t('ws.cluster.devices')),
              deviceList(machine.devices),
              finiteNumber(machine.lastHeartbeatAt) !== null
                ? h('p', { className: 'rl-cluster-line rl-hint' }, t('ws.cluster.heartbeat') + ': ' + formatDateTime(machine.lastHeartbeatAt, t))
                : null,
            )),
      ),
      h(
        'div',
        { className: 'rl-report-section' },
        h('h4', { className: 'rl-report-section-title' }, t('ws.cluster.leases')),
        leases.length === 0
          ? h('p', { className: 'rl-hint' }, t('ws.cluster.empty'))
          : leases.map((lease, index) => h(
              'div',
              { key: firstString(lease.leaseId) || 'lease-' + index, className: 'rl-cluster-card' },
              h('p', { className: 'rl-cluster-line rl-cluster-mono' }, t('ws.cluster.leaseNode') + ': ' + (firstString(lease.nodeId) || '—')),
              h('p', { className: 'rl-cluster-line' }, t('ws.cluster.leaseMachine', { machine: firstString(lease.machineId) || '—' })),
              h('p', { className: 'rl-cluster-line' }, t('ws.cluster.leaseDevices', { devices: stringListOf(lease.deviceIds).join(', ') || '—' })),
              finiteNumber(lease.expiresAt) !== null
                ? h('p', { className: 'rl-cluster-line rl-hint' }, t('ws.cluster.leaseExpires', { time: formatDateTime(lease.expiresAt, t) }))
                : null,
            )),
      ),
      h(
        'div',
        { className: 'rl-report-section' },
        h('h4', { className: 'rl-report-section-title' }, t('ws.cluster.queueTitle')),
        queue.length === 0
          ? h('p', { className: 'rl-hint' }, t('ws.cluster.empty'))
          : queue.map((entry, index) => h(
              'p',
              { key: firstString(entry?.requestId) || 'queue-' + index, className: 'rl-cluster-line' },
              '#' + String(numberOr(entry?.position, index + 1)) + ' · '
                + t('ws.cluster.queueNode') + ': ' + (firstString(entry?.nodeId) || '—') + ' · '
                + t('ws.cluster.queueAmount') + ': ' + String(numberOr(entry?.amount, 0)) + ' · '
                + (firstString(entry?.machineId) || '—'),
            )),
      ),
      fleet.enabled === true
        ? h(
            'div',
            { className: 'rl-report-section' },
            h('h4', { className: 'rl-report-section-title' }, t('ws.cluster.fleet.title')),
            h(LabInfoRow, {
              label: t('ws.cluster.fleet.placement'),
              value: t('ws.clusterConfig.fleet.placement.' + (CLUSTER_FLEET_PLACEMENTS.indexOf(firstString(fleet.placementMode)) >= 0 ? firstString(fleet.placementMode) : 'local')),
            }),
            fleetMachines.length === 0
              ? h('p', { className: 'rl-hint' }, t('ws.cluster.fleet.empty'))
              : fleetMachines.map((machine, index) => {
                  const container = asObject(machine.container);
                  const devices = asArray(machine.devices);
                  const errorText = firstString(machine.error);
                  return h(
                    'div',
                    { key: firstString(machine.machineId) || 'fleet-' + index, className: 'rl-cluster-card' },
                    h('p', { className: 'rl-cluster-line rl-cluster-mono' }, t('ws.cluster.fleet.machine') + ': ' + (firstString(machine.machineId) || '—')),
                    h('p', { className: 'rl-cluster-line' }, t('ws.cluster.fleet.ssh') + ': ' + (firstString(machine.sshHost) ? ((firstString(machine.sshUser) ? firstString(machine.sshUser) + '@' : '') + firstString(machine.sshHost)) : '—')),
                    h('p', { className: 'rl-cluster-line' }, t('ws.cluster.fleet.container') + ': ' + firstString(container.runtime) + (firstString(container.name) ? ' / ' + firstString(container.name) : '')),
                    h('p', { className: 'rl-cluster-line' }, t('ws.cluster.fleet.devices')),
                    deviceList(devices),
                    h(
                      'div',
                      { className: 'rl-project-chips' },
                      h('span', { className: 'rl-hint' }, t('ws.cluster.fleet.labels') + ':'),
                      asArray(fleetLabelChipsOf(machine.labels)).length === 0
                        ? h('span', { className: 'rl-hint' }, t('ws.fleet.noLabels'))
                        : fleetLabelChipsOf(machine.labels).map((labelChip) => h(
                            'span',
                            { key: labelChip.key, className: 'rl-chip rl-chip-mono' },
                            labelChip.text,
                          )),
                    ),
                    errorText === ''
                      ? h('p', { className: 'rl-cluster-line rl-hint' }, t('ws.cluster.fleet.status') + ': ' + t('ws.cluster.fleet.online'))
                      : h('div', { className: 'rl-cluster-line' },
                          h('span', { className: 'rl-hint' }, t('ws.cluster.fleet.status') + ': ' + t('ws.cluster.fleet.offline')),
                          h(LabErrorAlert, { ...formatClientErrorParts(machine.error, t), t })),
                  );
                }),
          )
        : null,
      h(JsonBlock, { title: t('ws.cluster.usage'), value: asObject(cluster.usage) }),
    );
  }
  return h(
    'div',
    { className: 'rl-overlay-layer rl-overlay-layer-top' },
    h(
      'div',
      { className: 'rl-modal', role: 'dialog', 'aria-label': t('ws.cluster.title') },
      h(
        'div',
        { className: 'rl-modal-head' },
        h('h2', { className: 'rl-modal-title' }, t('ws.cluster.title')),
        typeof onOpenConfig === 'function'
          ? h(LabButton, { label: t('ws.clusterConfig.title'), variant: 'ghost', onClick: onOpenConfig })
          : null,
        h(LabButton, {
          label: state.phase === 'loading' ? t('ws.cluster.refreshing') : t('ws.cluster.refresh'),
          variant: 'ghost',
          disabled: state.phase === 'loading',
          onClick: refresh,
        }),
        h(LabButton, { label: '✕', variant: 'ghost', title: t('ws.cluster.close'), onClick: onClose }),
      ),
      h('div', { className: 'rl-modal-body' }, body),
    ),
  );
}
