/** GUI cluster configuration (coordinator/client); Host validates + hot-applies. */
function ClusterConfigModal({ onClose, onApplied, t }) {
  const [attempt, setAttempt] = React.useState(0);
  const [state, setState] = React.useState({ phase: 'loading', payload: null, draft: null, error: '' });
  const [busy, setBusy] = React.useState('');
  const [reloading, setReloading] = React.useState(false);
  const [error, setError] = React.useState('');
  const [success, setSuccess] = React.useState('');
  const [copied, setCopied] = React.useState(false);
  const [advancedOpen, setAdvancedOpen] = React.useState(false);
  const [stopConfirm, setStopConfirm] = React.useState(false);
  const deviceSeqRef = React.useRef(1);
  const fleetSeqRef = React.useRef(1);
  const [fleetOpen, setFleetOpen] = React.useState(false);
  const payload = state.payload;
  const draft = state.draft;

  React.useEffect(() => {
    let alive = true;
    const controller = new AbortController();
    setReloading(true);
    api.fetchClusterConfig(controller.signal, t)
      .then((data) => {
        if (!alive) return;
        const parsed = clusterConfigPayloadOf(data);
        setState({ phase: 'ready', payload: parsed, draft: clusterConfigDraftOf(parsed), error: '' });
        setError('');
      })
      .catch((fetchError) => {
        if (!alive || isAbortError(fetchError)) return;
        setState((previous) => ({
          phase: previous.payload === null ? 'error' : 'ready',
          payload: previous.payload,
          draft: previous.draft,
          error: clusterConfigErrorTextOf(fetchError, t),
        }));
      })
      .finally(() => {
        if (alive) setReloading(false);
      });
    return () => {
      alive = false;
      controller.abort();
    };
  }, [attempt, t]); // eslint-disable-line react-hooks/exhaustive-deps

  React.useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined;
    const onKeyDown = (event) => {
      if (event?.key !== 'Escape' || busy !== '') return;
      onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose]);

  const setField = (field, value) => {
    setState((previous) => ({ ...previous, draft: Object.assign({}, previous.draft, { [field]: value }) }));
    setError('');
    setSuccess('');
  };
  const setDevice = (key, field, value) => {
    setState((previous) => ({
      ...previous,
      draft: Object.assign({}, previous.draft, {
        devices: asArray(previous.draft.devices).map((row) => (row?.key === key ? Object.assign({}, row, { [field]: value }) : row)),
      }),
    }));
    setError('');
  };
  const addDevice = () => {
    deviceSeqRef.current += 1;
    setState((previous) => ({
      ...previous,
      draft: Object.assign({}, previous.draft, {
        devices: asArray(previous.draft.devices).concat([{
          key: 'cluster-device-' + deviceSeqRef.current,
          id: '',
          model: '',
          memoryMiB: '0',
        }]),
      }),
    }));
  };
  const removeDevice = (key) => {
    setState((previous) => ({
      ...previous,
      draft: Object.assign({}, previous.draft, {
        devices: asArray(previous.draft.devices).filter((row) => row?.key !== key),
      }),
    }));
  };
  const setFleetField = (field, value) => {
    setState((previous) => ({
      ...previous,
      draft: Object.assign({}, previous.draft, {
        fleet: Object.assign({}, previous.draft.fleet, { [field]: value }),
      }),
    }));
    setError('');
    setSuccess('');
  };
  const setFleetMachine = (key, field, value) => {
    setState((previous) => ({
      ...previous,
      draft: Object.assign({}, previous.draft, {
        fleet: Object.assign({}, previous.draft.fleet, {
          machines: asArray(previous.draft.fleet.machines).map((row) => (row?.key === key ? Object.assign({}, row, { [field]: value }) : row)),
        }),
      }),
    }));
    setError('');
  };
  const addFleetMachine = () => {
    fleetSeqRef.current += 1;
    setState((previous) => ({
      ...previous,
      draft: Object.assign({}, previous.draft, {
        fleet: Object.assign({}, previous.draft.fleet, {
          machines: asArray(previous.draft.fleet.machines).concat([{
            key: 'fleet-machine-' + fleetSeqRef.current,
            machineId: 'gpu-node-' + String(asArray(previous.draft.fleet.machines).length + 1),
            masterAddr: '',
            sshHost: '',
            sshUser: 'root',
            sshPort: '22',
            sshKeyPath: '',
            sshOptions: '',
            sshCommand: 'ssh',
            containerRuntime: 'docker',
            containerName: '',
            containerWorkdir: '',
            containerUser: '',
            containerEnv: '',
            devicesMode: 'auto',
            devices: [],
            pathMap: [],
            advancedOpen: false,
          }]),
        }),
      }),
    }));
    setError('');
    setSuccess('');
  };
  const removeFleetMachine = (key) => {
    setState((previous) => ({
      ...previous,
      draft: Object.assign({}, previous.draft, {
        fleet: Object.assign({}, previous.draft.fleet, {
          machines: asArray(previous.draft.fleet.machines).filter((row) => row?.key !== key),
        }),
      }),
    }));
    setError('');
  };
  const setFleetMachineLabel = (machineKey, labelKey, field, value) => {
    setState((previous) => ({
      ...previous,
      draft: Object.assign({}, previous.draft, {
        fleet: Object.assign({}, previous.draft.fleet, {
          machines: asArray(previous.draft.fleet.machines).map((row) => (row?.key === machineKey
            ? Object.assign({}, row, {
                labels: asArray(row?.labels).map((labelRow) => (labelRow.key === labelKey ? Object.assign({}, labelRow, { [field]: value }) : labelRow)),
              })
            : row)),
        }),
      }),
    }));
    setError('');
  };
  const addFleetMachineLabel = (machineKey) => {
    fleetSeqRef.current += 1;
    setState((previous) => ({
      ...previous,
      draft: Object.assign({}, previous.draft, {
        fleet: Object.assign({}, previous.draft.fleet, {
          machines: asArray(previous.draft.fleet.machines).map((row) => (row?.key === machineKey
            ? Object.assign({}, row, {
                labels: asArray(row?.labels).concat([{ key: 'fleet-machine-label-' + fleetSeqRef.current, name: '', value: '' }]),
              })
            : row)),
        }),
      }),
    }));
  };
  const removeFleetMachineLabel = (machineKey, labelKey) => {
    setState((previous) => ({
      ...previous,
      draft: Object.assign({}, previous.draft, {
        fleet: Object.assign({}, previous.draft.fleet, {
          machines: asArray(previous.draft.fleet.machines).map((row) => (row?.key === machineKey
            ? Object.assign({}, row, { labels: asArray(row?.labels).filter((labelRow) => labelRow.key !== labelKey) })
            : row)),
        }),
      }),
    }));
  };
  const setFleetMachineDevice = (machineKey, deviceKey, field, value) => {
    setState((previous) => ({
      ...previous,
      draft: Object.assign({}, previous.draft, {
        fleet: Object.assign({}, previous.draft.fleet, {
          machines: asArray(previous.draft.fleet.machines).map((row) => (row?.key === machineKey
            ? Object.assign({}, row, {
                devices: asArray(row?.devices).map((device) => (device.key === deviceKey ? Object.assign({}, device, { [field]: value }) : device)),
              })
            : row)),
        }),
      }),
    }));
    setError('');
  };
  const addFleetMachineDevice = (machineKey) => {
    fleetSeqRef.current += 1;
    setState((previous) => ({
      ...previous,
      draft: Object.assign({}, previous.draft, {
        fleet: Object.assign({}, previous.draft.fleet, {
          machines: asArray(previous.draft.fleet.machines).map((row) => (row?.key === machineKey
            ? Object.assign({}, row, {
                devices: asArray(row?.devices).concat([{
                  key: 'fleet-device-' + fleetSeqRef.current,
                  id: '',
                  localId: '',
                  model: '',
                  memoryMiB: '0',
                }]),
              })
            : row)),
        }),
      }),
    }));
  };
  const removeFleetMachineDevice = (machineKey, deviceKey) => {
    setState((previous) => ({
      ...previous,
      draft: Object.assign({}, previous.draft, {
        fleet: Object.assign({}, previous.draft.fleet, {
          machines: asArray(previous.draft.fleet.machines).map((row) => (row?.key === machineKey
            ? Object.assign({}, row, { devices: asArray(row?.devices).filter((device) => device.key !== deviceKey) })
            : row)),
        }),
      }),
    }));
  };
  const setFleetPath = (listField, machineKey, pairKey, field, value) => {
    setState((previous) => {
      const fleet = previous.draft.fleet;
      const updateRows = (rows) => asArray(rows).map((pair) => (pair.key === pairKey ? Object.assign({}, pair, { [field]: value }) : pair));
      if (listField === 'pathMap') {
        return { ...previous, draft: Object.assign({}, previous.draft, { fleet: Object.assign({}, fleet, { pathMap: updateRows(fleet.pathMap) }) }) };
      }
      return {
        ...previous,
        draft: Object.assign({}, previous.draft, {
          fleet: Object.assign({}, fleet, {
            machines: asArray(fleet.machines).map((row) => (row?.key === machineKey
              ? Object.assign({}, row, { pathMap: updateRows(row?.pathMap) })
              : row)),
          }),
        }),
      };
    });
    setError('');
  };
  const addFleetPath = (listField, machineKey) => {
    fleetSeqRef.current += 1;
    const pair = { key: 'fleet-path-' + fleetSeqRef.current, from: '', to: '' };
    setState((previous) => {
      const fleet = previous.draft.fleet;
      if (listField === 'pathMap') {
        return { ...previous, draft: Object.assign({}, previous.draft, { fleet: Object.assign({}, fleet, { pathMap: asArray(fleet.pathMap).concat([pair]) }) }) };
      }
      return {
        ...previous,
        draft: Object.assign({}, previous.draft, {
          fleet: Object.assign({}, fleet, {
            machines: asArray(fleet.machines).map((row) => (row?.key === machineKey
              ? Object.assign({}, row, { pathMap: asArray(row?.pathMap).concat([pair]) })
              : row)),
          }),
        }),
      };
    });
  };
  const removeFleetPath = (listField, machineKey, pairKey) => {
    setState((previous) => {
      const fleet = previous.draft.fleet;
      if (listField === 'pathMap') {
        return { ...previous, draft: Object.assign({}, previous.draft, { fleet: Object.assign({}, fleet, { pathMap: asArray(fleet.pathMap).filter((pair) => pair.key !== pairKey) }) }) };
      }
      return {
        ...previous,
        draft: Object.assign({}, previous.draft, {
          fleet: Object.assign({}, fleet, {
            machines: asArray(fleet.machines).map((row) => (row?.key === machineKey
              ? Object.assign({}, row, { pathMap: asArray(row?.pathMap).filter((pair) => pair.key !== pairKey) })
              : row)),
          }),
        }),
      };
    });
  };

  const applyServerPayload = (parsed) => {
    setState({ phase: 'ready', payload: parsed, draft: clusterConfigDraftOf(parsed), error: '' });
    setSuccess(t('ws.clusterConfig.saved'));
    setCopied(false);
    if (typeof onApplied === 'function') onApplied(parsed);
  };
  const save = async () => {
    if (busy !== '' || payload === null || draft === null || payload?.canApply === false) return;
    const built = clusterConfigPatchOf(draft, payload, t);
    if (built.error !== '') {
      setError(built.error);
      return;
    }
    const patch = built.patch;
    if (Object.keys(patch).length === 0) {
      setSuccess(t('ws.clusterConfig.noChanges'));
      setError('');
      return;
    }
    setBusy('save');
    setError('');
    setSuccess('');
    try {
      const data = await api.command({ type: 'cluster.config', config: patch }, undefined, t);
      applyServerPayload(clusterConfigPayloadOf(data));
    } catch (saveError) {
      if (isAbortError(saveError)) return;
      setError(clusterConfigErrorTextOf(saveError, t));
    } finally {
      setBusy('');
    }
  };
  const stopCluster = async () => {
    if (busy !== '') return;
    setBusy('stop');
    setError('');
    setSuccess('');
    try {
      const data = await api.command({ type: 'cluster.config', config: { enabled: false } }, undefined, t);
      applyServerPayload(clusterConfigPayloadOf(data));
      setStopConfirm(false);
    } catch (stopError) {
      if (isAbortError(stopError)) return;
      setError(clusterConfigErrorTextOf(stopError, t));
    } finally {
      setBusy('');
    }
  };
  const reload = () => {
    if (busy !== '') return;
    setError('');
    setSuccess('');
    setAttempt((value) => value + 1);
  };
  const status = asObject(payload === null ? null : payload?.status);
  const dashboardUrl = clusterConfigStatusUrlOf(status);
  const copyUrl = async () => {
    const target = dashboardUrl || (draft === null ? '' : clusterConfigTrimmed(draft.url));
    const didCopy = await copyTextToClipboard(target);
    setCopied(didCopy);
    if (!didCopy) setError(t('ws.clusterConfig.action.copyFailed'));
    else setSuccess('');
  };
  const openDashboard = () => {
    if (dashboardUrl === '' || (payload !== null && payload?.config.dashboard === false) || !/^https?:\/\//i.test(dashboardUrl)) {
      setError(t('ws.clusterConfig.dashboardUnavailable'));
      return;
    }
    try {
      if (typeof window !== 'undefined' && typeof window.open === 'function') window.open(dashboardUrl, '_blank', 'noopener,noreferrer');
      else setError(t('ws.clusterConfig.dashboardUnavailable'));
    } catch (openError) {
      setError(t('ws.clusterConfig.dashboardUnavailable'));
    }
  };

  let body;
  if (state.phase === 'loading' && payload === null) {
    body = h(LabLoading, { label: t('ws.clusterConfig.loading') });
  } else if (state.phase === 'error' && payload === null) {
    body = h(
      'div',
      { className: 'rl-field' },
      h('p', { className: 'rl-error-text', role: 'alert' }, t('ws.clusterConfig.loadError') + ': ' + (state.error || t('error.unknown'))),
      h(LabButton, { label: t('common.retry'), variant: 'ghost', onClick: reload }),
    );
  } else {
    body = h(
      'div',
      { className: 'rl-cluster-config' },
      h(
        'div',
        { className: 'rl-config-status' },
        h('h3', { className: 'rl-config-section-title' }, t('ws.clusterConfig.status.title')),
        h('p', { className: 'rl-hint' }, t('ws.cluster.twoLayerNote')),
        payload?.path !== ''
          ? h(LabInfoRow, { label: t('ws.clusterConfig.status.path'), value: payload?.path, mono: true })
          : null,
        h(LabInfoRow, {
          label: t('ws.clusterConfig.status.enabled'),
          value: payload?.config.enabled ? '✓' : '—',
        }),
        h(LabInfoRow, { label: t('ws.clusterConfig.status.mode'), value: t('ws.cluster.mode.' + clusterModeOf(status)) }),
        h(LabInfoRow, {
          label: t('ws.clusterConfig.status.connected'),
          value: status.connected === true ? '✓' : '—',
        }),
        status.blocked === true ? h(LabInfoRow, { label: t('ws.clusterConfig.status.blocked'), value: '⚠' }) : null,
        firstString(status.claimConflictUrl, status.claimConflict)
          ? h(LabInfoRow, {
              label: t('ws.clusterConfig.status.claimConflict'),
              value: firstString(status.claimConflictUrl, asObject(status.claimConflict).coordinatorUrl, JSON.stringify(asObject(status.claimConflict))),
              mono: true,
            })
          : null,
        firstString(status.error) ? h(LabInfoRow, { label: t('ws.clusterConfig.status.error'), value: firstString(status.error) }) : null,
        firstString(status.clusterId) || payload?.config.clusterId
          ? h(LabInfoRow, { label: t('ws.clusterConfig.status.clusterId'), value: firstString(status.clusterId) || payload?.config.clusterId, mono: true })
          : null,
        firstString(status.coordinatorId)
          ? h(LabInfoRow, { label: t('ws.clusterConfig.status.coordinatorId'), value: firstString(status.coordinatorId), mono: true })
          : null,
        dashboardUrl !== ''
          ? h(LabInfoRow, { label: t('ws.clusterConfig.status.url'), value: dashboardUrl, mono: true })
          : null,
        h(LabInfoRow, { label: t('ws.clusterConfig.status.machines'), value: clusterConfigMachinesSummaryOf(status, t) }),
        Object.keys(clusterPoolsOf(status)).length > 0
          ? h(LabInfoRow, { label: t('ws.clusterConfig.status.pools'), value: clusterPoolSummaryTextOf(status, t) })
          : null,
        payload?.activeLeases > 0
          ? h('p', { className: 'rl-hint rl-merge-conflicts' }, t('ws.clusterConfig.status.activeLeases', { count: payload?.activeLeases }))
          : null,
        payload?.warnings.length > 0
          ? h(
              'div',
              { className: 'rl-report-section' },
              h('h4', { className: 'rl-report-section-title' }, t('ws.clusterConfig.status.warnings')),
              h('ul', { className: 'rl-config-warning' }, payload?.warnings.map((warning, index) => h('li', { key: index }, warning))),
            )
          : null,
      ),
      h(
        'div',
        { className: 'rl-config-section' },
        h('h3', { className: 'rl-config-section-title' }, t('ws.clusterConfig.section.basic')),
        h(
          'label',
          { className: 'rl-delete-option' },
          h('input', {
            type: 'checkbox',
            checked: draft.enabled === true,
            onChange: (event) => setField('enabled', event?.target.checked === true),
          }),
          h('span', null, t('ws.clusterConfig.enabled')),
        ),
        h('p', { className: 'rl-hint' }, t('ws.clusterConfig.enabledHint')),
        h(
          'div',
          { className: 'rl-config-grid' },
          h(LabField, { label: t('ws.clusterConfig.role'), hint: t('ws.clusterConfig.roleHint') },
            h(LabSelect, {
              value: draft.role,
              ariaLabel: t('ws.clusterConfig.role'),
              options: CLUSTER_CONFIG_ROLES.map((role) => ({ value: role, label: t('ws.clusterConfig.role.' + role) })),
              onChange: (event) => setField('role', event?.target.value),
            })),
          h(LabField, { label: t('ws.clusterConfig.clusterId') },
            h(LabInput, {
              value: draft.clusterId,
              ariaLabel: t('ws.clusterConfig.clusterId'),
              onChange: (event) => setField('clusterId', event?.target.value),
            })),
          h(LabField, { label: t('ws.clusterConfig.machineId') },
            h(LabInput, {
              value: draft.machineId,
              ariaLabel: t('ws.clusterConfig.machineId'),
              placeholder: firstString(status.machineId),
              onChange: (event) => setField('machineId', event?.target.value),
            })),
          h(LabField, { label: t('ws.clusterConfig.userId') },
            h(LabInput, {
              value: draft.userId,
              ariaLabel: t('ws.clusterConfig.userId'),
              onChange: (event) => setField('userId', event?.target.value),
            })),
          h(LabField, { label: t('ws.clusterConfig.priority') },
            h(LabInput, {
              type: 'number',
              value: draft.priority,
              ariaLabel: t('ws.clusterConfig.priority'),
              onChange: (event) => setField('priority', event?.target.value),
            })),
        ),
      ),
      h(
        'div',
        { className: 'rl-config-section' },
        h('h3', { className: 'rl-config-section-title' }, t('ws.clusterConfig.section.token')),
        h(
          'div',
          { className: 'rl-config-token-row' },
          h(LabField, {
            label: t('ws.clusterConfig.token'),
            hint: payload?.config.tokenSet ? t('ws.clusterConfig.token.setHint') : t('ws.clusterConfig.token.emptyHint'),
          },
            h(LabInput, {
              type: 'password',
              value: draft.tokenInput,
              ariaLabel: t('ws.clusterConfig.token'),
              disabled: draft.tokenClear === true,
              placeholder: payload?.config.tokenSet ? payload?.config.tokenMasked : '',
              onChange: (event) => setField('tokenInput', event?.target.value),
            })),
          payload?.config.tokenSet
            ? h(LabButton, {
                label: draft.tokenClear === true ? t('ws.clusterConfig.token.undoClear') : t('ws.clusterConfig.token.clear'),
                variant: 'ghost',
                onClick: () => setField('tokenClear', draft.tokenClear !== true),
              })
            : null,
        ),
        draft.tokenClear === true ? h('p', { className: 'rl-hint' }, t('ws.clusterConfig.token.cleared')) : null,
        h('p', { className: 'rl-hint' }, t('ws.clusterConfig.token.copyHint')),
      ),
      h(
        'div',
        { className: 'rl-config-section' },
        h('h3', { className: 'rl-config-section-title' }, t('ws.clusterConfig.section.timing')),
        h(
          'div',
          { className: 'rl-config-grid' },
          h(LabField, { label: t('ws.clusterConfig.heartbeat') },
            h(LabInput, {
              type: 'number',
              value: draft.heartbeatSeconds,
              ariaLabel: t('ws.clusterConfig.heartbeat'),
              onChange: (event) => setField('heartbeatSeconds', event?.target.value),
            })),
          h(LabField, { label: t('ws.clusterConfig.leaseTtl') },
            h(LabInput, {
              type: 'number',
              value: draft.leaseTtlMinutes,
              ariaLabel: t('ws.clusterConfig.leaseTtl'),
              onChange: (event) => setField('leaseTtlMinutes', event?.target.value),
            })),
        ),
      ),
      h(
        'div',
        { className: 'rl-config-section' },
        h('h3', { className: 'rl-config-section-title' }, t('ws.clusterConfig.section.devices')),
        h(LabField, { label: t('ws.clusterConfig.devices.mode') },
          h(LabSelect, {
            value: draft.devicesMode,
            ariaLabel: t('ws.clusterConfig.devices.mode'),
            options: [
              { value: 'auto', label: t('ws.clusterConfig.devices.auto') },
              { value: 'manual', label: t('ws.clusterConfig.devices.manual') },
            ],
            onChange: (event) => setField('devicesMode', event?.target.value),
          })),
        draft.devicesMode === 'manual'
          ? h(
              'div',
              { className: 'rl-field' },
              draft.devices.length === 0 ? h('p', { className: 'rl-hint' }, t('ws.clusterConfig.devices.empty')) : null,
              draft.devices.map((row, index) => h(
                'div',
                { key: row?.key, className: 'rl-config-device-row' },
                h(LabInput, {
                  value: row?.id,
                  placeholder: t('ws.clusterConfig.devices.id'),
                  ariaLabel: t('ws.clusterConfig.devices.id') + ' ' + String(index + 1),
                  onChange: (event) => setDevice(row?.key, 'id', event?.target.value),
                }),
                h(LabInput, {
                  value: row?.model,
                  placeholder: t('ws.clusterConfig.devices.model'),
                  ariaLabel: t('ws.clusterConfig.devices.model') + ' ' + String(index + 1),
                  onChange: (event) => setDevice(row?.key, 'model', event?.target.value),
                }),
                h(LabInput, {
                  type: 'number',
                  value: row?.memoryMiB,
                  placeholder: t('ws.clusterConfig.devices.memory'),
                  ariaLabel: t('ws.clusterConfig.devices.memory') + ' ' + String(index + 1),
                  onChange: (event) => setDevice(row?.key, 'memoryMiB', event?.target.value),
                }),
                h('div', { className: 'rl-reviewer-actions' },
                  h(LabButton, {
                    label: '✕',
                    variant: 'ghost',
                    title: t('ws.clusterConfig.devices.remove'),
                    onClick: () => removeDevice(row?.key),
                  })),
              )),
              h('div', { className: 'rl-form-actions' },
                h(LabButton, { label: t('ws.clusterConfig.devices.add'), variant: 'ghost', onClick: addDevice })),
            )
          : null,
      ),
      h(FleetEditor, {
        fleet: draft.fleet,
        open: fleetOpen,
        onToggle: () => setFleetOpen((value) => !value),
        onField: setFleetField,
        onMachine: setFleetMachine,
        onAddMachine: addFleetMachine,
        onRemoveMachine: removeFleetMachine,
        onDevice: setFleetMachineDevice,
        onAddDevice: addFleetMachineDevice,
        onRemoveDevice: removeFleetMachineDevice,
        onPath: setFleetPath,
        onAddPath: addFleetPath,
        onRemovePath: removeFleetPath,
        onLabel: setFleetMachineLabel,
        onAddLabel: addFleetMachineLabel,
        onRemoveLabel: removeFleetMachineLabel,
        t,
      }),
      h(
        'div',
        { className: 'rl-config-section' },
        h('h3', { className: 'rl-config-section-title' }, t('ws.clusterConfig.section.options')),
        h(
          'div',
          { className: 'rl-config-check-row' },
          h(
            'label',
            { className: 'rl-delete-option' },
            h('input', {
              type: 'checkbox',
              checked: draft.dashboard === true,
              onChange: (event) => setField('dashboard', event?.target.checked === true),
            }),
            h('span', null, t('ws.clusterConfig.dashboard')),
          ),
          h(
            'label',
            { className: 'rl-delete-option' },
            h('input', {
              type: 'checkbox',
              checked: draft.allowMultipleCoordinators === true,
              onChange: (event) => setField('allowMultipleCoordinators', event?.target.checked === true),
            }),
            h('span', null, t('ws.clusterConfig.allowMultipleCoordinators')),
          ),
        ),
        h(LabButton, {
          label: advancedOpen ? t('ws.clusterConfig.advanced.hide') : t('ws.clusterConfig.advanced.show'),
          variant: 'ghost',
          onClick: () => setAdvancedOpen((value) => !value),
        }),
        advancedOpen
          ? h(
              'div',
              { className: 'rl-form-grid' },
              h('p', { className: 'rl-hint' }, t('ws.clusterConfig.advanced.hint')),
              h(
                'div',
                { className: 'rl-config-grid' },
                h(LabField, { label: t('ws.clusterConfig.instanceId') },
                  h(LabInput, {
                    value: draft.instanceId,
                    ariaLabel: t('ws.clusterConfig.instanceId'),
                    onChange: (event) => setField('instanceId', event?.target.value),
                  })),
                h(LabField, { label: t('ws.clusterConfig.coordinatorId') },
                  h(LabInput, {
                    value: draft.coordinatorId,
                    ariaLabel: t('ws.clusterConfig.coordinatorId'),
                    onChange: (event) => setField('coordinatorId', event?.target.value),
                  })),
              ),
              h(LabField, { label: t('ws.clusterConfig.url'), hint: t('ws.clusterConfig.urlHint', { example: 'http://127.0.0.1:8791' }) },
                h(LabInput, {
                  value: draft.url,
                  ariaLabel: t('ws.clusterConfig.url'),
                  onChange: (event) => setField('url', event?.target.value),
                })),
              h(
                'div',
                { className: 'rl-config-grid' },
                h(LabField, { label: t('ws.clusterConfig.listenHost') },
                  h(LabInput, {
                    value: draft.listenHost,
                    ariaLabel: t('ws.clusterConfig.listenHost'),
                    onChange: (event) => setField('listenHost', event?.target.value),
                  })),
                h(LabField, { label: t('ws.clusterConfig.listenPort') },
                  h(LabInput, {
                    type: 'number',
                    value: draft.listenPort,
                    ariaLabel: t('ws.clusterConfig.listenPort'),
                    onChange: (event) => setField('listenPort', event?.target.value),
                  })),
              ),
              h(
                'div',
                { className: 'rl-config-grid' },
                h(LabField, { label: t('ws.clusterConfig.claimDir') },
                  h(LabInput, {
                    value: draft.claimDir,
                    ariaLabel: t('ws.clusterConfig.claimDir'),
                    onChange: (event) => setField('claimDir', event?.target.value),
                  })),
                h(LabField, { label: t('ws.clusterConfig.stateFile') },
                  h(LabInput, {
                    value: draft.stateFile,
                    ariaLabel: t('ws.clusterConfig.stateFile'),
                    onChange: (event) => setField('stateFile', event?.target.value),
                  })),
              ),
            )
          : null,
      ),
      error !== '' ? h('p', { className: 'rl-error-text', role: 'alert' }, error) : null,
      success !== '' ? h('p', { className: 'rl-config-success', role: 'status' }, success + ' · ' + t('ws.clusterConfig.appliedNote')) : null,
      payload?.canApply === false
        ? h('p', { className: 'rl-hint' }, t('ws.clusterConfig.canApplyFalse'))
        : null,
      stopConfirm
        ? h(
            'div',
            { className: 'rl-merge-panel' },
            h('p', { className: 'rl-merge-title' }, t('ws.clusterConfig.action.stopConfirm')),
            h(
              'div',
              { className: 'rl-form-actions' },
              h(LabButton, {
                label: busy === 'stop' ? t('ws.clusterConfig.closing') : t('ws.clusterConfig.action.stopConfirmYes'),
                variant: 'primary',
                disabled: busy !== '',
                onClick: stopCluster,
              }),
              h(LabButton, {
                label: t('ws.clusterConfig.action.stopCancel'),
                disabled: busy !== '',
                onClick: () => setStopConfirm(false),
              }),
            ),
          )
        : null,
      h(
        'div',
        { className: 'rl-config-actions' },
        h(LabButton, {
          label: busy === 'save' ? t('ws.clusterConfig.saving') : t('ws.clusterConfig.save'),
          variant: 'primary',
          disabled: busy !== '' || payload?.canApply === false,
          onClick: save,
        }),
        h(LabButton, {
          label: t('ws.clusterConfig.action.stopCluster'),
          variant: 'ghost',
          disabled: busy !== '',
          onClick: () => setStopConfirm(true),
        }),
        h(LabButton, {
          label: reloading ? t('ws.clusterConfig.reloading') : t('ws.clusterConfig.reload'),
          variant: 'ghost',
          disabled: busy !== '' || reloading,
          onClick: reload,
        }),
        h(LabButton, {
          label: t('ws.clusterConfig.action.dashboard'),
          variant: 'ghost',
          disabled: dashboardUrl === '',
          onClick: openDashboard,
        }),
        h(LabButton, {
          label: copied ? t('ws.clusterConfig.action.copied') : t('ws.clusterConfig.action.copyUrl'),
          variant: 'ghost',
          disabled: dashboardUrl === '',
          onClick: copyUrl,
        }),
        h('span', { className: 'rl-config-actions-meta' }, payload?.path),
      ),
    );
  }
  return h(
    'div',
    { className: 'rl-overlay-layer rl-overlay-layer-top' },
    h(
      'div',
      { className: 'rl-modal', role: 'dialog', 'aria-label': t('ws.clusterConfig.title') },
      h(
        'div',
        { className: 'rl-modal-head' },
        h('h2', { className: 'rl-modal-title' }, t('ws.clusterConfig.title')),
        h(LabButton, { label: '✕', variant: 'ghost', title: t('ws.clusterConfig.close'), disabled: busy !== '', onClick: onClose }),
      ),
      h('div', { className: 'rl-modal-body' }, body),
    ),
  );
}
