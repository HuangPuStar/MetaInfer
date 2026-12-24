/** Migration phase 2/3 controls: explicit S14 parity acknowledgement. */
function MigrationPanel({ project, projectId, reload, t }) {
  const phase = Math.max(1, Math.min(3, Math.trunc(numberOr(asObject(asObject(project).config).migration?.phase, 1))));
  const config = asObject(asObject(project).config);
  const [target, setTarget] = React.useState(Math.min(3, phase + 1));
  const [expertsMode, setExpertsMode] = React.useState(config.expertsMode === 'resident' ? 'resident' : 'hierarchy');
  const [dispatchStrategy, setDispatchStrategy] = React.useState('deterministic');
  const [contestMode, setContestMode] = React.useState(config.contest?.mode === 'consensus' ? 'consensus' : 'shadow');
  const [parity, setParity] = React.useState(config.migration?.parity?.ok === true);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [message, setMessage] = React.useState('');
  React.useEffect(() => {
    setTarget(Math.min(3, phase + 1));
  }, [phase]);
  const advance = async () => {
    if (busy || phase >= 3 || target <= phase) return;
    if (target > 1 && !parity) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const payload = {
        type: 'migration.advance', projectId, phase: target,
        parity: { ok: true },
        dispatchStrategy,
        ...(target >= 2 ? { expertsMode } : {}),
        ...(target >= 3 ? { contestMode } : {}),
      };
      const res = await api.command(payload, undefined, t);
      if (res !== null && typeof res === 'object' && res.ok === false) {
        setError(firstString(asObject(res.error).message, res.message) || t('ws.settings.migration.error'));
        return;
      }
      setMessage(t('ws.settings.migration.advanced', { phase: target }));
      reload();
    } catch (reason) {
      if (!isAbortError(reason)) setError(describeError(reason, t) || t('ws.settings.migration.error'));
    } finally {
      setBusy(false);
    }
  };
  const targetOptions = [phase + 1].filter((value) => value <= 3).map((value) => ({ value: String(value), label: t('ws.settings.migration.phase.' + value) }));
  return h(
    'section',
    { className: 'rl-settings-section rl-migration-panel', 'data-testid': 'settings-migration' },
    h('div', { className: 'rl-section-head' },
      h('h3', { className: 'rl-settings-section-title' }, t('ws.settings.migration.title')),
      h('span', { className: 'rl-chip' }, t('ws.settings.migration.current', { phase }))),
    h('p', { className: 'rl-hint' }, t('ws.settings.migration.hint')),
    h('div', { className: 'rl-form-grid' },
      h(LabField, { label: t('ws.settings.migration.target') },
        h(LabSelect, {
          value: String(target),
          ariaLabel: t('ws.settings.migration.target'),
          disabled: phase >= 3 || targetOptions.length === 0,
          options: targetOptions,
          onChange: (event) => setTarget(Number(event?.target.value)),
        })),
      target >= 2 ? h(LabField, { label: t('ws.settings.migration.expertsMode') },
        h(LabSelect, {
          value: expertsMode,
          ariaLabel: t('ws.settings.migration.expertsMode'),
          options: ['hierarchy', 'resident'].map((value) => ({ value, label: t('ws.settings.migration.experts.' + value) })),
          onChange: (event) => setExpertsMode(event?.target.value),
        })) : null,
      h(LabField, { label: t('ws.settings.migration.dispatch') },
        h(LabSelect, {
          value: dispatchStrategy,
          ariaLabel: t('ws.settings.migration.dispatch'),
          options: ['deterministic'].map((value) => ({ value, label: t('ws.settings.migration.dispatch.' + value) })),
          onChange: (event) => setDispatchStrategy(event?.target.value),
        })),
      target >= 3 ? h(LabField, { label: t('ws.settings.migration.contest') },
        h(LabSelect, {
          value: contestMode,
          ariaLabel: t('ws.settings.migration.contest'),
          options: ['shadow', 'consensus'].map((value) => ({ value, label: t('ws.settings.migration.contest.' + value) })),
          onChange: (event) => setContestMode(event?.target.value),
        })) : null),
    h('label', { className: 'rl-delete-option' },
      h('input', { type: 'checkbox', checked: parity, onChange: (event) => setParity(event?.target.checked === true) }),
      h('span', null, t('ws.settings.migration.parity'))),
    h('p', { className: 'rl-hint' }, t('ws.settings.migration.parityHint')),
    h('div', { className: 'rl-form-actions' },
      h(LabButton, {
        label: busy ? t('ws.settings.migration.advancing') : t('ws.settings.migration.advance'),
        variant: 'primary',
        disabled: busy || phase >= 3 || target <= phase || (target > 1 && !parity),
        onClick: () => void advance(),
      })),
    error !== '' ? h('p', { className: 'rl-error-text', role: 'alert' }, error) : null,
    message !== '' ? h('p', { className: 'rl-config-success', role: 'status' }, message) : null,
    phase >= 3 ? h('p', { className: 'rl-hint' }, t('ws.settings.migration.max')) : null,
  );
}

/** Settings as a page: the full editor plus the migration phase controls. */
function SettingsTab({ project, projectId, cluster, catalogProviders, catalogOptions = [], promptDefaults, promptPlaceholders, onSave, onSavePlacementPolicy, reload, t }) {
  return h(
    'div',
    { className: 'rl-settings-tab', 'data-testid': 'settings-tab' },
    h(SettingsModal, {
      project, projectId, cluster, catalogProviders, catalogOptions, promptDefaults, promptPlaceholders,
      onSave, onSavePlacementPolicy, t,
    }),
    h(MigrationPanel, { project, projectId, reload, t }),
  );
}
