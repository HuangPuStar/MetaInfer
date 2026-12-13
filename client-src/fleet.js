/** Remote GPU fleet editor (SSH + containers + NFS path maps). */
function FleetEditor({ fleet, open, onToggle, onField, onMachine, onAddMachine, onRemoveMachine, onDevice, onAddDevice, onRemoveDevice, onPath, onAddPath, onRemovePath, onLabel, onAddLabel, onRemoveLabel, t }) {
  const pathRows = (listField, machineKey, rows, keyPrefix) =>
    h(
      'div',
      { className: 'rl-field' },
      h('span', { className: 'rl-label' }, t(listField === 'pathMap' ? 'ws.clusterConfig.fleet.pathMap' : 'ws.clusterConfig.fleet.machine.pathMap')),
      asArray(rows).length === 0 ? h('p', { className: 'rl-hint' }, keyPrefix) : null,
      asArray(rows).map((pair) => h(
        'div',
        { key: pair.key, className: 'rl-config-device-row' },
        h(LabInput, {
          value: pair.from,
          placeholder: t('ws.clusterConfig.fleet.pathMap.from'),
          ariaLabel: t('ws.clusterConfig.fleet.pathMap.from') + ' ' + pair.key,
          onChange: (event) => onPath(listField, machineKey, pair.key, 'from', event?.target.value),
        }),
        h(LabInput, {
          value: pair.to,
          placeholder: t('ws.clusterConfig.fleet.pathMap.to'),
          ariaLabel: t('ws.clusterConfig.fleet.pathMap.to') + ' ' + pair.key,
          onChange: (event) => onPath(listField, machineKey, pair.key, 'to', event?.target.value),
        }),
        h('div', { className: 'rl-reviewer-actions' },
          h(LabButton, {
            label: '✕',
            variant: 'ghost',
            title: t('ws.clusterConfig.fleet.pathMap.remove'),
            onClick: () => onRemovePath(listField, machineKey, pair.key),
          })),
      )),
      h('div', { className: 'rl-form-actions' },
        h(LabButton, {
          label: t('ws.clusterConfig.fleet.pathMap.add'),
          variant: 'ghost',
          onClick: () => onAddPath(listField, machineKey),
        })),
    );
  return h(
    'div',
    { className: 'rl-config-section' },
    h('h3', { className: 'rl-config-section-title' }, t('ws.clusterConfig.fleet.title')),
    h('p', { className: 'rl-hint' }, t('ws.clusterConfig.fleet.hint')),
    h(LabButton, {
      label: open ? t('ws.clusterConfig.fleet.hide') : t('ws.clusterConfig.fleet.show'),
      variant: 'ghost',
      onClick: onToggle,
    }),
    open
      ? h(
          'div',
          { className: 'rl-cluster-config' },
          h(
            'label',
            { className: 'rl-delete-option' },
            h('input', {
              type: 'checkbox',
              checked: fleet.enabled === true,
              onChange: (event) => onField('enabled', event?.target.checked === true),
            }),
            h('span', null, t('ws.clusterConfig.fleet.enabled')),
          ),
          h(
            'div',
            { className: 'rl-config-grid' },
            h(LabField, { label: t('ws.clusterConfig.fleet.placementMode') },
              h(LabSelect, {
                value: fleet.placementMode,
                ariaLabel: t('ws.clusterConfig.fleet.placementMode'),
                options: CLUSTER_FLEET_PLACEMENTS.map((mode) => ({ value: mode, label: t('ws.clusterConfig.fleet.placement.' + mode) })),
                onChange: (event) => onField('placementMode', event?.target.value),
              })),
            h(LabField, { label: t('ws.clusterConfig.fleet.masterPort') },
              h(LabInput, {
                type: 'number',
                value: fleet.masterPort,
                ariaLabel: t('ws.clusterConfig.fleet.masterPort'),
                onChange: (event) => onField('masterPort', event?.target.value),
              })),
          ),
          pathRows('pathMap', null, fleet.pathMap, t('ws.clusterConfig.fleet.pathMap')),
          h('h4', { className: 'rl-config-section-title' }, t('ws.clusterConfig.fleet.machines')),
          asArray(fleet.machines).length === 0
            ? h('p', { className: 'rl-hint' }, t('ws.clusterConfig.fleet.machines.empty'))
            : asArray(fleet.machines).map((machine) => h(
                'div',
                { key: machine.key, className: 'rl-config-section rl-config-machine' },
                h(
                  'div',
                  { className: 'rl-config-machine-head' },
                  h('span', { className: 'rl-config-section-title' }, machine.machineId || t('ws.clusterConfig.fleet.machine.id')),
                  h(LabButton, {
                    label: '✕',
                    variant: 'ghost',
                    title: t('ws.clusterConfig.fleet.machine.remove'),
                    onClick: () => onRemoveMachine(machine.key),
                  }),
                ),
                h(
                  'div',
                  { className: 'rl-config-grid' },
                  h(LabField, { label: t('ws.clusterConfig.fleet.machine.id') },
                    h(LabInput, {
                      value: machine.machineId,
                      ariaLabel: t('ws.clusterConfig.fleet.machine.id') + ' ' + machine.key,
                      onChange: (event) => onMachine(machine.key, 'machineId', event?.target.value),
                    })),
                  h(LabField, { label: t('ws.clusterConfig.fleet.ssh.host') },
                    h(LabInput, {
                      value: machine.sshHost,
                      ariaLabel: t('ws.clusterConfig.fleet.ssh.host') + ' ' + machine.key,
                      onChange: (event) => onMachine(machine.key, 'sshHost', event?.target.value),
                    })),
                  h(LabField, { label: t('ws.clusterConfig.fleet.ssh.user') },
                    h(LabInput, {
                      value: machine.sshUser,
                      ariaLabel: t('ws.clusterConfig.fleet.ssh.user') + ' ' + machine.key,
                      onChange: (event) => onMachine(machine.key, 'sshUser', event?.target.value),
                    })),
                  h(LabField, { label: t('ws.clusterConfig.fleet.ssh.port') },
                    h(LabInput, {
                      type: 'number',
                      value: machine.sshPort,
                      ariaLabel: t('ws.clusterConfig.fleet.ssh.port') + ' ' + machine.key,
                      onChange: (event) => onMachine(machine.key, 'sshPort', event?.target.value),
                    })),
                  h(LabField, { label: t('ws.clusterConfig.fleet.ssh.keyPath') },
                    h(LabInput, {
                      value: machine.sshKeyPath,
                      ariaLabel: t('ws.clusterConfig.fleet.ssh.keyPath') + ' ' + machine.key,
                      onChange: (event) => onMachine(machine.key, 'sshKeyPath', event?.target.value),
                    })),
                  h(LabField, { label: t('ws.clusterConfig.fleet.container.runtime') },
                    h(LabSelect, {
                      value: machine.containerRuntime,
                      ariaLabel: t('ws.clusterConfig.fleet.container.runtime') + ' ' + machine.key,
                      options: CLUSTER_FLEET_RUNTIMES.map((runtime) => ({ value: runtime, label: runtime })),
                      onChange: (event) => onMachine(machine.key, 'containerRuntime', event?.target.value),
                    })),
                  machine.containerRuntime === 'none'
                    ? h('p', { className: 'rl-hint' }, t('ws.clusterConfig.fleet.baremetal.hint'))
                    : null,
                  h(LabField, { label: t('ws.clusterConfig.fleet.container.name') },
                    h(LabInput, {
                      value: machine.containerName,
                      ariaLabel: t('ws.clusterConfig.fleet.container.name') + ' ' + machine.key,
                      onChange: (event) => onMachine(machine.key, 'containerName', event?.target.value),
                    })),
                  h(LabField, { label: t('ws.clusterConfig.fleet.container.workdir') },
                    h(LabInput, {
                      value: machine.containerWorkdir,
                      ariaLabel: t('ws.clusterConfig.fleet.container.workdir') + ' ' + machine.key,
                      onChange: (event) => onMachine(machine.key, 'containerWorkdir', event?.target.value),
                    })),
                  h(LabField, { label: t('ws.clusterConfig.fleet.container.user') },
                    h(LabInput, {
                      value: machine.containerUser,
                      ariaLabel: t('ws.clusterConfig.fleet.container.user') + ' ' + machine.key,
                      onChange: (event) => onMachine(machine.key, 'containerUser', event?.target.value),
                    })),
                ),
                h(LabField, { label: t('ws.clusterConfig.fleet.container.env') },
                  h(LabTextarea, {
                    value: machine.containerEnv,
                    rows: 2,
                    ariaLabel: t('ws.clusterConfig.fleet.container.env') + ' ' + machine.key,
                    onChange: (event) => onMachine(machine.key, 'containerEnv', event?.target.value),
                  })),
                h(LabField, { label: t('ws.clusterConfig.fleet.devices') },
                  h(LabSelect, {
                    value: machine.devicesMode,
                    ariaLabel: t('ws.clusterConfig.fleet.devices') + ' ' + machine.key,
                    options: [
                      { value: 'auto', label: t('ws.clusterConfig.fleet.devices.auto') },
                      { value: 'manual', label: t('ws.clusterConfig.fleet.devices.manual') },
                    ],
                    onChange: (event) => onMachine(machine.key, 'devicesMode', event?.target.value),
                  })),
                machine.devicesMode === 'manual'
                  ? h(
                      'div',
                      { className: 'rl-field' },
                      asArray(machine.devices).map((device, deviceIndex) => h(
                        'div',
                        { key: device.key, className: 'rl-config-device-row' },
                        h(LabInput, {
                          value: device.id,
                          placeholder: t('ws.clusterConfig.fleet.devices.id'),
                          ariaLabel: t('ws.clusterConfig.fleet.devices.id') + ' ' + machine.key + ' ' + String(deviceIndex + 1),
                          onChange: (event) => onDevice(machine.key, device.key, 'id', event?.target.value),
                        }),
                        h(LabInput, {
                          value: device.localId,
                          placeholder: t('ws.clusterConfig.fleet.devices.localId'),
                          ariaLabel: t('ws.clusterConfig.fleet.devices.localId') + ' ' + machine.key + ' ' + String(deviceIndex + 1),
                          onChange: (event) => onDevice(machine.key, device.key, 'localId', event?.target.value),
                        }),
                        h(LabInput, {
                          value: device.model,
                          placeholder: t('ws.clusterConfig.fleet.devices.model'),
                          ariaLabel: t('ws.clusterConfig.fleet.devices.model') + ' ' + machine.key + ' ' + String(deviceIndex + 1),
                          onChange: (event) => onDevice(machine.key, device.key, 'model', event?.target.value),
                        }),
                        h(LabInput, {
                          type: 'number',
                          value: device.memoryMiB,
                          placeholder: t('ws.clusterConfig.fleet.devices.memory'),
                          ariaLabel: t('ws.clusterConfig.fleet.devices.memory') + ' ' + machine.key + ' ' + String(deviceIndex + 1),
                          onChange: (event) => onDevice(machine.key, device.key, 'memoryMiB', event?.target.value),
                        }),
                        h('div', { className: 'rl-reviewer-actions' },
                          h(LabButton, {
                            label: '✕',
                            variant: 'ghost',
                            title: t('ws.clusterConfig.fleet.devices.remove'),
                            onClick: () => onRemoveDevice(machine.key, device.key),
                          })),
                      )),
                      h('div', { className: 'rl-form-actions' },
                        h(LabButton, {
                          label: t('ws.clusterConfig.fleet.devices.add'),
                          variant: 'ghost',
                          onClick: () => onAddDevice(machine.key),
                        })),
                    )
                  : null,
                h('p', { className: 'rl-hint' }, t('ws.clusterConfig.fleet.machine.labelsHint')),
                h(
                  'div',
                  { className: 'rl-field' },
                  h('span', { className: 'rl-label' }, t('ws.clusterConfig.fleet.machine.labels')),
                  asArray(machine.labels).map((labelRow) => h(
                    'div',
                    { key: labelRow.key, className: 'rl-config-device-row' },
                    h(LabInput, {
                      value: labelRow.name,
                      placeholder: t('ws.clusterConfig.fleet.machine.labels.key'),
                      ariaLabel: t('ws.clusterConfig.fleet.machine.labels.key') + ' ' + labelRow.key,
                      onChange: (event) => onLabel(machine.key, labelRow.key, 'name', event?.target.value),
                    }),
                    h(LabInput, {
                      value: labelRow.value,
                      placeholder: t('ws.clusterConfig.fleet.machine.labels.value'),
                      ariaLabel: t('ws.clusterConfig.fleet.machine.labels.value') + ' ' + labelRow.key,
                      onChange: (event) => onLabel(machine.key, labelRow.key, 'value', event?.target.value),
                    }),
                    h('div', { className: 'rl-reviewer-actions' },
                      h(LabButton, {
                        label: '✕',
                        variant: 'ghost',
                        title: t('ws.clusterConfig.fleet.machine.labels.remove'),
                        onClick: () => onRemoveLabel(machine.key, labelRow.key),
                      })),
                  )),
                  h('div', { className: 'rl-form-actions' },
                    h(LabButton, {
                      label: t('ws.clusterConfig.fleet.machine.labels.add'),
                      variant: 'ghost',
                      onClick: () => onAddLabel(machine.key),
                    })),
                ),
                h(LabButton, {
                  label: t('ws.clusterConfig.fleet.machine.advanced'),
                  variant: 'ghost',
                  onClick: () => onMachine(machine.key, 'advancedOpen', machine.advancedOpen !== true),
                }),
                machine.advancedOpen === true
                  ? h(
                      'div',
                      { className: 'rl-form-grid' },
                      h(LabField, { label: t('ws.clusterConfig.fleet.machine.masterAddr') },
                        h(LabInput, {
                          value: machine.masterAddr,
                          ariaLabel: t('ws.clusterConfig.fleet.machine.masterAddr') + ' ' + machine.key,
                          onChange: (event) => onMachine(machine.key, 'masterAddr', event?.target.value),
                        })),
                      h(LabField, { label: t('ws.clusterConfig.fleet.ssh.command') },
                        h(LabInput, {
                          value: machine.sshCommand,
                          ariaLabel: t('ws.clusterConfig.fleet.ssh.command') + ' ' + machine.key,
                          onChange: (event) => onMachine(machine.key, 'sshCommand', event?.target.value),
                        })),
                      h(LabField, { label: t('ws.clusterConfig.fleet.ssh.options') },
                        h(LabTextarea, {
                          value: machine.sshOptions,
                          rows: 2,
                          ariaLabel: t('ws.clusterConfig.fleet.ssh.options') + ' ' + machine.key,
                          onChange: (event) => onMachine(machine.key, 'sshOptions', event?.target.value),
                        })),
                      pathRows('machinePathMap', machine.key, machine.pathMap, t('ws.clusterConfig.fleet.machine.pathMap')),
                    )
                  : null,
              )),
          h('div', { className: 'rl-form-actions' },
            h(LabButton, {
              label: t('ws.clusterConfig.fleet.machine.add'),
              variant: 'ghost',
              onClick: onAddMachine,
            })),
        )
      : null,
  );
}
