/** Project settings page body (advisor/auto budgets/limits/pools/models/prompts). */
function SettingsModal({ project, projectId, cluster, catalogProviders, catalogOptions = [], promptDefaults, promptPlaceholders, onSave, onSavePlacementPolicy, t }) {
  const [draft, setDraft] = React.useState(() => settingsDraftOf(project, promptDefaults));
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState('');
  const [notifyTestBusy, setNotifyTestBusy] = React.useState(false);
  const [notifyTestMsg, setNotifyTestMsg] = React.useState('');
  const [browserNotifyPerm, setBrowserNotifyPerm] = React.useState(() => (
    typeof window !== 'undefined' && typeof window.Notification === 'function' ? window.Notification.permission : 'unsupported'
  ));
  const poolSeqRef = React.useRef(draft.pools.length);
  const reviewerSeqRef = React.useRef(asArray(draft.reviewers).length);
  const initialPlacement = placementPolicyOf(project);
  const [placementText, setPlacementText] = React.useState(initialPlacement.text);
  const [savedPlacement, setSavedPlacement] = React.useState(initialPlacement);
  const [compileState, setCompileState] = React.useState({ busy: false, result: null, error: '' });
  const aliveRef = React.useRef(true);
  React.useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);
  const [placementAction, setPlacementAction] = React.useState('');
  const [placementMessage, setPlacementMessage] = React.useState('');
  const [placementError, setPlacementError] = React.useState('');
  const compilePlacement = async () => {
    if (compileState.busy === true) return;
    setPlacementError('');
    setPlacementMessage('');
    setCompileState((previous) => ({ ...previous, busy: true, error: '' }));
    try {
      const data = await api.command(
        { type: 'project.compile_placement', projectId, text: placementText },
        undefined,
        t,
      );
      if (!aliveRef.current) return;
      setCompileState({ busy: false, result: placementCompileResultOf(data), error: '' });
    } catch (compileError) {
      if (!aliveRef.current) return;
      if (isAbortError(compileError)) {
        setCompileState((previous) => ({ ...previous, busy: false }));
        return;
      }
      setCompileState({ busy: false, result: null, error: placementErrorTextOf(compileError, t) });
    }
  };
  const savePlacement = async () => {
    if (placementAction !== '' || compileState.busy === true) return;
    const result = compileState.result;
    if (result === null || result?.policy.text !== placementText) {
      setPlacementError(t('ws.settings.placement.needCompile'));
      return;
    }
    setPlacementAction('save');
    setPlacementError('');
    setPlacementMessage('');
    const outcome = await onSavePlacementPolicy(result?.policy);
    if (!aliveRef.current) return;
    setPlacementAction('');
    if (outcome !== null && outcome !== undefined && outcome.ok === true) {
      setSavedPlacement(result?.policy);
      setPlacementMessage(t('ws.settings.placement.savedMessage'));
    } else {
      setPlacementError((outcome && outcome.error) || t('ws.settings.placement.error'));
    }
  };
  const clearPlacement = async () => {
    if (placementAction !== '' || compileState.busy === true) return;
    setPlacementAction('clear');
    setPlacementError('');
    setPlacementMessage('');
    const outcome = await onSavePlacementPolicy({
      text: '',
      spec: null,
      compiledAt: null,
      explanation: [],
      warnings: [],
      compiler: null,
      summary: '',
    });
    if (!aliveRef.current) return;
    setPlacementAction('');
    if (outcome !== null && outcome !== undefined && outcome.ok === true) {
      setSavedPlacement(PLACEMENT_EMPTY_POLICY);
      setPlacementText('');
      setCompileState({ busy: false, result: null, error: '' });
      setPlacementMessage(t('ws.settings.placement.clearedMessage'));
    } else {
      setPlacementError((outcome && outcome.error) || t('ws.settings.placement.error'));
    }
  };
  const modelOptionSeqRef = React.useRef(asArray(draft.modelOptions).length);
  const touchedPromptsRef = React.useRef({ workerPrefix: false, advisorPrompt: false, schedulerPrompt: false });
  React.useEffect(() => {
    const defaults = asObject(promptDefaults);
    const overrides = configPromptsOf(project);
    const pairs = [
      ['workerPrefix', 'workerPrefix'],
      ['advisorPrompt', 'advisor'],
      ['schedulerPrompt', 'scheduler'],
    ];
    setDraft((previous) => {
      let next = previous;
      for (const [field, key] of pairs) {
        if (touchedPromptsRef.current[field]) continue;
        if (firstString(overrides[key]) !== '') continue;
        const fallback = firstString(defaults[key]);
        if (fallback === '') continue;
        if (firstString(previous[field]) !== '') continue;
        if (next === previous) next = { ...previous, promptsBaseline: { ...asObject(previous.promptsBaseline) } };
        next[field] = fallback;
        next.promptsBaseline[key] = fallback;
      }
      return next;
    });
  }, [promptDefaults, project]);
  const setField = (field, value) => {
    if (field === 'workerPrefix' || field === 'advisorPrompt' || field === 'schedulerPrompt') {
      touchedPromptsRef.current[field] = true;
    }
    setDraft((previous) => ({ ...previous, [field]: value }));
    setError('');
  };
  const setPool = (id, field, value) => {
    setDraft((previous) => ({
      ...previous,
      pools: previous.pools.map((row) => (row?.id === id ? { ...row, [field]: value } : row)),
    }));
    setError('');
  };
  const addPool = () => {
    poolSeqRef.current += 1;
    setDraft((previous) => ({
      ...previous,
      pools: previous.pools.concat([{ id: 'settings-pool-' + poolSeqRef.current, key: '', value: '1' }]),
    }));
  };
  const removePool = (id) => {
    setDraft((previous) => ({ ...previous, pools: previous.pools.filter((row) => row?.id !== id) }));
  };
  const setReviewer = (id, field, value) => {
    setDraft((previous) => ({
      ...previous,
      reviewers: asArray(previous.reviewers).map((row) => (row?.id === id ? { ...row, [field]: value } : row)),
    }));
    setError('');
  };
  const addReviewer = () => {
    setDraft((previous) => {
      const rows = asArray(previous.reviewers);
      if (rows.length >= 4) return previous;
      reviewerSeqRef.current += 1;
      return {
        ...previous,
        reviewers: rows.concat([{
          id: 'settings-reviewer-' + reviewerSeqRef.current,
          lens: '',
          provider: '',
          model: '',
          reasoningEffort: '',
        }]),
      };
    });
  };
  const setModelOption = (id, field, value) => {
    setDraft((previous) => ({
      ...previous,
      modelOptions: asArray(previous.modelOptions).map((row) => (row?.id === id ? { ...row, [field]: value } : row)),
    }));
    setError('');
  };
  const addModelOption = () => {
    setDraft((previous) => {
      const rows = asArray(previous.modelOptions);
      if (rows.length >= 50) return previous;
      modelOptionSeqRef.current += 1;
      return {
        ...previous,
        modelOptions: rows.concat([{
          id: 'settings-model-option-' + modelOptionSeqRef.current,
          optionId: '',
          provider: '',
          model: '',
          reasoningEffort: '',
          tags: '',
          priceIn: '0',
          priceOut: '0',
        }]),
      };
    });
  };
  const removeModelOption = (id) => {
    setDraft((previous) => ({
      ...previous,
      modelOptions: asArray(previous.modelOptions).filter((row) => row?.id !== id),
    }));
  };
  const removeReviewer = (id) => {
    setDraft((previous) => ({
      ...previous,
      reviewers: asArray(previous.reviewers).filter((row) => row?.id !== id),
    }));
  };
  const reset = () => {
    const next = settingsDraftOf(project, promptDefaults);
    poolSeqRef.current = next.pools.length;
    touchedPromptsRef.current = {};
    setDraft(next);
    setError('');
  };
  const save = async () => {
    if (saving) return;
    let config;
    try {
      config = settingsConfigFromDraft(draft, project, promptDefaults, t);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t('ws.settings.invalid'));
      return;
    }
    // resourcePools is omitted when the pool rows were not edited, so an
    // unchanged save must not demand them here (the Host keeps the old value).
    if (config.resourcePools !== undefined && Object.keys(config.resourcePools).length === 0) {
      setError(t('wizard.pools.required'));
      return;
    }
    if (projectConfig(project).executionMode === 'opensandbox' && config.maxNodeTimeoutMinutes > executionLimits('opensandbox', project?.executionModes).minutes
      && (config.maxNodeTimeoutMinutes !== projectMaxTimeoutMinutes(project) || config.nodeTimeoutMinutes !== projectDefaultTimeoutMinutes(project))) {
      setError(sandboxHint(t, project?.executionModes));
      return;
    }
    if (config.nodeTimeoutMinutes > config.maxNodeTimeoutMinutes) {
      setError(t('ws.settings.invalid'));
      return;
    }
    const priorityRaw = String(draft.clusterPriority === undefined || draft.clusterPriority === null ? '' : draft.clusterPriority).trim();
    const priorityValue = Number(priorityRaw);
    if (priorityRaw === '' || !Number.isFinite(priorityValue) || priorityValue < 0 || priorityValue > 100) {
      setError(t('ws.settings.clusterPriority.invalid'));
      return;
    }
    setSaving(true);
    setError('');
    const result = await onSave(config);
    if (!aliveRef.current) return;
    setSaving(false);
    if (result !== null && result !== undefined && result?.ok === true) {
      // Reset the dirty baseline only after a confirmed write, preserving
      // any fields the user did not submit.
      if (config.resourcePools) setDraft(previous => ({ ...previous, poolsBaseline: { ...config.resourcePools } }));
      if (config.routing?.maxAttempts) setDraft(previous => ({ ...previous, attemptsBaseline: String(config.routing.maxAttempts) }));
      if (config.execution) {
        const saved = deviceModulesOf(config.execution);
        setDraft(previous => ({ ...previous, requiredPythonModules: saved, modulesBaseline: saved, profileBaseline: config.execution.defaultProfile }));
      }
      if (Object.prototype.hasOwnProperty.call(config, 'devicePolicy')) {
        const saved = devicePolicyDraft(config.devicePolicy);
        setDraft(previous => ({ ...previous, ...saved, devicePolicyBaseline: saved }));
      }
      if (config.notifications) {
        const savedHooks = asArray(config.notifications.webhooks);
        const savedFirst = asObject(savedHooks[0]);
        const savedUrl = firstString(savedFirst.url);
        const savedKind = firstString(savedFirst.kind) || 'auto';
        const savedEnabled = config.notifications.enabled === undefined ? null : Boolean(config.notifications.enabled);
        setDraft(previous => ({
          ...previous,
          webhookUrl: savedUrl,
          webhookKind: savedKind,
          notificationsBaseline: {
            url: savedUrl,
            kind: savedKind,
            enabled: savedEnabled,
            count: savedHooks.length,
            secret: firstString(savedFirst.secret),
          },
        }));
      }
      if (config.auto) {
        setDraft(previous => {
          const nextBase = { ...asObject(previous.autoBaseline) };
          const nextFields = {};
          if (Object.prototype.hasOwnProperty.call(config.auto, 'maxCycles')) {
            nextBase.maxCycles = String(config.auto.maxCycles);
            nextFields.maxCycles = nextBase.maxCycles;
          }
          if (Object.prototype.hasOwnProperty.call(config.auto, 'maxWallClockMs')) {
            nextBase.maxWallClockMinutes = String(Math.round(config.auto.maxWallClockMs / 60000));
            nextFields.maxWallClockMinutes = nextBase.maxWallClockMinutes;
          }
          if (Object.prototype.hasOwnProperty.call(config.auto, 'maxTotalWallClockMs')) {
            nextBase.maxTotalWallClockMinutes = String(Math.round(config.auto.maxTotalWallClockMs / 60000));
            nextFields.maxTotalWallClockMinutes = nextBase.maxTotalWallClockMinutes;
          }
          if (Object.prototype.hasOwnProperty.call(config.auto, 'hardWallClockStop')) {
            nextBase.hardWallClockStop = config.auto.hardWallClockStop !== false;
            nextFields.hardWallClockStop = nextBase.hardWallClockStop;
          }
          if (Object.prototype.hasOwnProperty.call(config.auto, 'autoDeliverBest')) {
            nextBase.autoDeliverBest = config.auto.autoDeliverBest === true;
            nextFields.autoDeliverBest = nextBase.autoDeliverBest;
          }
          if (Object.prototype.hasOwnProperty.call(config.auto, 'idleCycleLimit')) {
            nextBase.idleCycleLimit = String(config.auto.idleCycleLimit);
            nextFields.idleCycleLimit = nextBase.idleCycleLimit;
          }
          if (Object.prototype.hasOwnProperty.call(config.auto, 'maxTokens')) {
            nextBase.autoMaxTokens = String(config.auto.maxTokens);
            nextFields.autoMaxTokens = nextBase.autoMaxTokens;
          }
          if (Object.prototype.hasOwnProperty.call(config.auto, 'maxCostUsd')) {
            nextBase.autoMaxCostUsd = String(config.auto.maxCostUsd);
            nextFields.autoMaxCostUsd = nextBase.autoMaxCostUsd;
          }
          return { ...previous, ...nextFields, autoBaseline: nextBase };
        });
      }
      if (config.prompts) {
        const defaults = asObject(promptDefaults);
        setDraft(previous => {
          const nextBase = { ...asObject(previous.promptsBaseline) };
          for (const [, key] of [['workerPrefix', 'workerPrefix'], ['advisorPrompt', 'advisor'], ['schedulerPrompt', 'scheduler']]) {
            if (Object.prototype.hasOwnProperty.call(config.prompts, key)) {
              nextBase[key] = config.prompts[key] === '' ? firstString(defaults[key]) : config.prompts[key];
            }
          }
          return { ...previous, promptsBaseline: nextBase };
        });
      }
    } else {
      setError((result && result?.error) || t('ws.settings.error'));
    }
  };
  const promptDefaultOf = (key) => firstString(asObject(promptDefaults)[key]);
  const promptIsDefault = (field, key) => String(draft[field] === undefined || draft[field] === null ? '' : draft[field]).trim() === promptDefaultOf(key).trim();
  const promptState = (field, key) =>
    h(
      'div',
      { className: 'rl-project-chips' },
      h('span', { className: 'rl-chip' }, promptIsDefault(field, key) ? t('ws.settings.prompts.default') : t('ws.settings.prompts.overridden')),
      promptIsDefault(field, key)
        ? null
        : h(LabButton, {
            label: t('ws.settings.prompts.restoreDefault'),
            variant: 'ghost',
            onClick: () => setField(field, promptDefaultOf(key)),
          }),
    );
  const promptPlaceholderLine = () => (promptPlaceholders.length > 0
    ? h('p', { className: 'rl-hint' }, t('ws.settings.prompts.placeholders', { list: promptPlaceholders.join(', ') }))
    : null);
  const modelField = (role, providerKey, modelKey, effortKey) => {
    const provider = draft[providerKey];
    const currentModel = draft[modelKey];
    return h(
      'div',
      { className: 'rl-settings-model-row' },
      h('span', { className: 'rl-settings-model-role' }, t('ws.settings.model.' + role)),
      h(LabSelect, {
        value: provider,
        ariaLabel: t('ws.settings.model.' + role) + ' ' + t('ws.settings.model.provider'),
        options: providerChoicesOf(catalogProviders, provider, t),
        onChange: (event) => {
          const nextProvider = String(event?.target?.value ?? '');
          setField(providerKey, nextProvider);
          const nextChoices = nextProvider !== ''
            ? modelChoicesOf(catalogProviders, nextProvider, '', t).filter((c) => c && c.value !== '')
            : [];
          setField(modelKey, nextChoices.length > 0 ? nextChoices[0].value : '');
          if (effortKey) setField(effortKey, '');
        },
      }),
      h(LabSelect, {
        value: currentModel,
        ariaLabel: t('ws.settings.model.' + role) + ' ' + t('ws.settings.model.model'),
        disabled: String(provider === undefined || provider === null ? '' : provider) === '',
        options: modelChoicesOf(catalogProviders, provider, currentModel, t),
        onChange: (event) => {
          setField(modelKey, event?.target.value);
          if (effortKey) setField(effortKey, '');
        },
      }),
      effortKey === undefined ? null : h(LabSelect, {
        value: draft[effortKey],
        ariaLabel: t('ws.settings.model.' + role) + ' ' + t('ws.settings.model.effort'),
        title: t('ws.settings.model.effortHint'),
        options: modelEffortChoicesOf(catalogProviders, catalogOptions, provider, currentModel, draft[effortKey], t),
        onChange: (event) => setField(effortKey, event?.target.value),
      }),
    );
  };

  return h(
    'div',
    { className: 'rl-settings-page' },
    h(
      'div',
      { className: 'rl-settings-panel', role: 'region', 'aria-label': t('ws.settings.title') },
      h('div', { className: 'rl-settings-head' },
        h('h2', { className: 'rl-page-title' }, t('ws.settings.title')),
        h('p', { className: 'rl-page-subtitle' }, t('ws.settings.pageHint'))),
      h(
        'div',
        { className: 'rl-settings-body' },
        h(
          'div',
          { className: 'rl-settings-section' },
          h('h3', { className: 'rl-settings-section-title' }, t('ws.settings.section.advisor')),
          h(LabField, { label: t('ws.settings.acceptMode'), hint: t('ws.settings.acceptMode.hint') },
            h(LabSelect, {
              value: draft.acceptMode,
              ariaLabel: t('ws.settings.acceptMode'),
              options: [
                { value: 'auto', label: t('ws.settings.acceptMode.auto') },
                { value: 'confirm', label: t('ws.settings.acceptMode.confirm') },
              ],
              onChange: (event) => setField('acceptMode', event?.target.value),
            })),
          h(
            'div',
            { className: 'rl-form-grid' },
            h(LabField, { label: t('ws.settings.maxProposalsPerPass') },
              h(LabInput, {
                type: 'number',
                value: draft.maxProposalsPerPass,
                ariaLabel: t('ws.settings.maxProposalsPerPass'),
                onChange: (event) => setField('maxProposalsPerPass', event?.target.value),
              })),
            h(LabField, { label: t('ws.settings.maxPendingProposals') },
              h(LabInput, {
                type: 'number',
                value: draft.maxPendingProposals,
                ariaLabel: t('ws.settings.maxPendingProposals'),
                onChange: (event) => setField('maxPendingProposals', event?.target.value),
              })),
          ),
          h(LabField, {
            label: t('ws.settings.advisorTimeoutSeconds'),
            hint: t('ws.settings.advisorTimeoutSeconds.hint'),
          },
            h(LabInput, {
              type: 'number',
              min: 30,
              max: 1800,
              value: draft.advisorTimeoutSeconds,
              ariaLabel: t('ws.settings.advisorTimeoutSeconds'),
              onChange: (event) => setField('advisorTimeoutSeconds', event?.target.value),
            })),
        ),
        h(
          'div',
          { className: 'rl-settings-section' },
          h('h3', { className: 'rl-settings-section-title' }, t('ws.settings.section.reviewers')),
          h('p', { className: 'rl-hint' }, t('ws.settings.reviewers.hint')),
          asArray(draft.reviewers).map((row, index) =>
            h(
              'div',
              { key: row?.id, className: 'rl-reviewer-row' },
              h(LabInput, {
                value: row?.lens,
                placeholder: t('ws.settings.reviewer.lens'),
                ariaLabel: t('ws.settings.reviewer.lens') + ' ' + String(index + 1),
                onChange: (event) => setReviewer(row?.id, 'lens', event?.target.value),
              }),
              h(LabSelect, {
                value: row?.provider,
                ariaLabel: t('ws.settings.reviewer.provider') + ' ' + String(index + 1),
                options: providerChoicesOf(catalogProviders, row?.provider, t),
                onChange: (event) => {
                  setReviewer(row?.id, 'provider', event?.target.value);
                  setReviewer(row?.id, 'model', '');
                },
              }),
              h(LabSelect, {
                value: row?.model,
                ariaLabel: t('ws.settings.reviewer.model') + ' ' + String(index + 1),
                disabled: String(row?.provider === undefined || row?.provider === null ? '' : row?.provider) === '',
                options: modelChoicesOf(catalogProviders, row?.provider, row?.model, t),
                onChange: (event) => setReviewer(row?.id, 'model', event?.target.value),
              }),
              h(LabSelect, {
                value: row?.reasoningEffort,
                ariaLabel: t('ws.settings.reviewer.effort') + ' ' + String(index + 1),
                options: (() => {
                  const efforts = effortChoicesOf(catalogOptions, row?.provider, row?.model);
                  const choices = [{ value: '', label: t('ws.settings.reviewer.effort.auto') }];
                  for (const effort of efforts.efforts) choices.push({ value: effort, label: effort });
                  if (firstString(row?.reasoningEffort) !== '' && !efforts.efforts.includes(row.reasoningEffort)) {
                    choices.push({ value: row.reasoningEffort, label: row.reasoningEffort });
                  }
                  return choices;
                })(),
                onChange: (event) => setReviewer(row?.id, 'reasoningEffort', event?.target.value),
              }),
              h(
                'div',
                { className: 'rl-reviewer-actions' },
                h(LabButton, { label: '✕', variant: 'ghost', title: t('ws.settings.reviewer.remove'), onClick: () => removeReviewer(row?.id) }),
              ),
            )),
          h(
            'div',
            { className: 'rl-form-actions' },
            h(LabButton, {
              label: t('ws.settings.reviewer.add'),
              variant: 'ghost',
              disabled: asArray(draft.reviewers).length >= 4,
              title: asArray(draft.reviewers).length >= 4 ? t('ws.settings.reviewer.max') : undefined,
              onClick: addReviewer,
            }),
          ),
        ),
        h(
          'div',
          { className: 'rl-settings-section' },
          h('h3', { className: 'rl-settings-section-title' }, t('ws.settings.section.modelOptions')),
          h('p', { className: 'rl-hint' }, t('ws.settings.modelOptions.hint')),
          asArray(draft.modelOptions).map((row, index) =>
            h(
              'div',
              { key: row?.id, className: 'rl-model-option-row' },
              h(LabInput, {
                value: row?.optionId,
                placeholder: t('ws.settings.modelOption.id'),
                ariaLabel: t('ws.settings.modelOption.id') + ' ' + String(index + 1),
                onChange: (event) => setModelOption(row?.id, 'optionId', event?.target.value),
              }),
              h(LabSelect, {
                value: row?.provider,
                ariaLabel: t('ws.settings.modelOption.provider') + ' ' + String(index + 1),
                options: providerChoicesOf(catalogProviders, row?.provider, t),
                onChange: (event) => {
                  setModelOption(row?.id, 'provider', event?.target.value);
                  setModelOption(row?.id, 'model', '');
                },
              }),
              h(LabSelect, {
                value: row?.model,
                ariaLabel: t('ws.settings.modelOption.model') + ' ' + String(index + 1),
                disabled: String(row?.provider === undefined || row?.provider === null ? '' : row?.provider) === '',
                options: modelChoicesOf(catalogProviders, row?.provider, row?.model, t),
                onChange: (event) => setModelOption(row?.id, 'model', event?.target.value),
              }),
              h(LabSelect, {
                value: row?.reasoningEffort,
                ariaLabel: t('ws.settings.modelOption.effort') + ' ' + String(index + 1),
                options: (() => {
                  const efforts = effortChoicesOf(catalogOptions, row?.provider, row?.model);
                  const choices = [{
                    value: '',
                    label: efforts.defaultEffort !== ''
                      ? t('ws.model.effort.defaultNamed', { effort: efforts.defaultEffort })
                      : t('ws.model.effort.inherit'),
                  }];
                  for (const effort of efforts.efforts) choices.push({ value: effort, label: effort });
                  if (firstString(row?.reasoningEffort) !== '' && !efforts.efforts.includes(row.reasoningEffort)) {
                    choices.push({ value: row.reasoningEffort, label: row.reasoningEffort });
                  }
                  return choices;
                })(),
                onChange: (event) => setModelOption(row?.id, 'reasoningEffort', event?.target.value),
              }),
              h(LabInput, {
                value: row?.tags,
                placeholder: t('ws.settings.modelOption.tags'),
                ariaLabel: t('ws.settings.modelOption.tags') + ' ' + String(index + 1),
                onChange: (event) => setModelOption(row?.id, 'tags', event?.target.value),
              }),
              h(LabInput, {
                type: 'number',
                value: row?.priceIn,
                placeholder: t('ws.settings.modelOption.priceIn'),
                ariaLabel: t('ws.settings.modelOption.priceIn') + ' ' + String(index + 1),
                onChange: (event) => setModelOption(row?.id, 'priceIn', event?.target.value),
              }),
              h(LabInput, {
                type: 'number',
                value: row?.priceOut,
                placeholder: t('ws.settings.modelOption.priceOut'),
                ariaLabel: t('ws.settings.modelOption.priceOut') + ' ' + String(index + 1),
                onChange: (event) => setModelOption(row?.id, 'priceOut', event?.target.value),
              }),
              h(
                'div',
                { className: 'rl-reviewer-actions' },
                h(LabButton, { label: '✕', variant: 'ghost', title: t('ws.settings.modelOption.remove'), onClick: () => removeModelOption(row?.id) }),
              ),
            )),
          h(
            'div',
            { className: 'rl-form-actions' },
            h(LabButton, { label: t('ws.settings.modelOption.add'), variant: 'ghost', onClick: addModelOption }),
          ),
        ),
        h(
          'div',
          { className: 'rl-settings-section' },
          h('h3', { className: 'rl-settings-section-title' }, t('ws.settings.section.routing')),
          h('p', { className: 'rl-hint' }, t('ws.settings.routing.hint')),
          h(
            'div',
            { className: 'rl-settings-checkbox-row' },
            h(
              'label',
              { className: 'rl-delete-option' },
              h('input', {
                type: 'checkbox',
                checked: draft.advisorMaySelectModels === true,
                onChange: (event) => setField('advisorMaySelectModels', event?.target.checked === true),
              }),
              h('span', null, t('ws.settings.advisorMaySelectModels')),
            ),
            h(
              'label',
              { className: 'rl-delete-option' },
              h('input', {
                type: 'checkbox',
                checked: draft.autoUpgrade === true,
                onChange: (event) => setField('autoUpgrade', event?.target.checked === true),
              }),
              h('span', null, t('ws.settings.autoUpgrade')),
            ),
          ),
          h(LabField, { label: t('ws.settings.maxAttempts') },
            h(LabInput, {
              type: 'number',
              value: draft.routingMaxAttempts, min: 1, max: 10, step: 1,
              ariaLabel: t('ws.settings.maxAttempts'),
              onChange: (event) => setField('routingMaxAttempts', event?.target.value),
            })),
        ),
        h(
          'div',
          { className: 'rl-settings-section' },
          h('h3', { className: 'rl-settings-section-title' }, t('ws.settings.section.auto')),
          h(
            'div',
            { className: 'rl-form-grid' },
            h(LabField, { label: t('ws.settings.maxCycles') },
              h(LabInput, {
                type: 'number',
                value: draft.maxCycles,
                ariaLabel: t('ws.settings.maxCycles'),
                onChange: (event) => setField('maxCycles', event?.target.value),
              })),
            h(LabField, { label: t('ws.settings.maxWallClockMinutes') },
              h(LabInput, {
                type: 'number',
                value: draft.maxWallClockMinutes,
                ariaLabel: t('ws.settings.maxWallClockMinutes'),
                onChange: (event) => setField('maxWallClockMinutes', event?.target.value),
              })),
            h(LabField, { label: t('ws.settings.idleCycleLimit') },
              h(LabInput, {
                type: 'number',
                value: draft.idleCycleLimit,
                ariaLabel: t('ws.settings.idleCycleLimit'),
                onChange: (event) => setField('idleCycleLimit', event?.target.value),
              })),
            h(LabField, { label: t('ws.settings.maxTokens') },
              h(LabInput, {
                type: 'number',
                value: draft.autoMaxTokens,
                ariaLabel: t('ws.settings.maxTokens'),
                onChange: (event) => setField('autoMaxTokens', event?.target.value),
              })),
            h(LabField, { label: t('ws.settings.maxCostUsd') },
              h(LabInput, {
                type: 'number',
                value: draft.autoMaxCostUsd,
                ariaLabel: t('ws.settings.maxCostUsd'),
                onChange: (event) => setField('autoMaxCostUsd', event?.target.value),
              })),
            h(LabField, { label: t('ws.settings.clusterPriority'), hint: t('ws.settings.clusterPriorityHint') },
              h(LabInput, {
                type: 'number',
                value: draft.clusterPriority,
                ariaLabel: t('ws.settings.clusterPriority'),
                onChange: (event) => setField('clusterPriority', event?.target.value),
              })),
          ),
        ),
        h(
          'div',
          { className: 'rl-settings-section' },
          h('h3', { className: 'rl-settings-section-title' }, t('ws.settings.cluster.title')),
          h('p', { className: 'rl-hint' }, t('ws.settings.cluster.hint')),
          cluster !== null && clusterEnabledOf(cluster)
            ? h(
                'div',
                { className: 'rl-report-section' },
                h(LabInfoRow, { label: t('ws.cluster.mode'), value: t('ws.cluster.mode.' + clusterModeOf(cluster)) }),
                h(LabInfoRow, {
                  label: t('ws.cluster.connected'),
                  value: asObject(cluster).connected === true ? t('ws.settings.cluster.connected') : t('ws.settings.cluster.disconnected'),
                }),
                h(LabInfoRow, { label: t('ws.cluster.machines'), value: String(clusterMachinesOf(cluster).length) }),
                h(LabInfoRow, { label: t('ws.cluster.queueTitle'), value: String(clusterQueueOf(cluster).length) }),
                h(LabInfoRow, { label: t('ws.cluster.pools'), value: clusterPoolSummaryTextOf(cluster, t) }),
              )
            : h('p', { className: 'rl-hint' }, t('ws.cluster.disabled')),
        ),
        h(
          'div',
          { className: 'rl-settings-section' },
          h('h3', { className: 'rl-settings-section-title' }, t('ws.settings.section.limits')),
          h(
            'div',
            { className: 'rl-form-grid' },
            h(LabField, { label: t('ws.settings.nodeTimeoutMinutes') },
              h(LabInput, {
                type: 'number',
                value: draft.nodeTimeoutMinutes,
                ariaLabel: t('ws.settings.nodeTimeoutMinutes'),
                onChange: (event) => setField('nodeTimeoutMinutes', event?.target.value),
              })),
            h(LabField, { label: t('ws.settings.maxNodeTimeoutMinutes') },
              h(LabInput, {
                type: 'number',
                value: draft.maxNodeTimeoutMinutes,
                ariaLabel: t('ws.settings.maxNodeTimeoutMinutes'),
                onChange: (event) => setField('maxNodeTimeoutMinutes', event?.target.value),
              })),
            h(LabField, { label: t('ws.settings.maxRunningNodes') },
              h(LabInput, {
                type: 'number',
                value: draft.maxRunningNodes,
                ariaLabel: t('ws.settings.maxRunningNodes'),
                onChange: (event) => setField('maxRunningNodes', event?.target.value),
              })),
            h(LabField, { label: t('ws.settings.maxNodes') },
              h(LabInput, {
                type: 'number',
                value: draft.maxNodes,
                ariaLabel: t('ws.settings.maxNodes'),
                onChange: (event) => setField('maxNodes', event?.target.value),
              })),
            h(LabField, { label: t('ws.settings.nodeStallMinutes') },
              h(LabInput, {
                type: 'number',
                value: draft.nodeStallMinutes,
                ariaLabel: t('ws.settings.nodeStallMinutes'),
                onChange: (event) => setField('nodeStallMinutes', event?.target.value),
              })),
            h(LabField, { label: t('ws.settings.maxTotalWallClockMinutes') },
              h(LabInput, {
                type: 'number',
                value: draft.maxTotalWallClockMinutes,
                ariaLabel: t('ws.settings.maxTotalWallClockMinutes'),
                onChange: (event) => setField('maxTotalWallClockMinutes', event?.target.value),
              })),
            (() => {
              const cfg = projectConfig(project);
              const hasCardText = String(draft.physicalDevicesInput ?? '').trim() !== '' || String(draft.allowedPhysicalDevicesInput ?? '').trim() !== '';
              const scope = isOnDemandScopeCompatible({
                executionMode: cfg.executionMode,
                devicePolicy: cfg.devicePolicy,
                hasCardText,
                workerSandboxMode: cfg.workerSandboxMode,
                capabilities: project?.executionModes,
                cluster,
              });
              const odBlocked = !scope.eligible;
              return h(LabField, { label: t('ws.settings.gpuMode') },
                h(LabSelect, {
                  value: odBlocked ? 'node_lifetime' : draft.gpuMode,
                  disabled: odBlocked,
                  ariaLabel: t('ws.settings.gpuMode'),
                  options: [
                    { value: 'on_demand', label: t('wizard.gpuMode.onDemand') },
                    { value: 'node_lifetime', label: t('wizard.gpuMode.nodeLifetime') },
                  ],
                  onChange: (event) => setField('gpuMode', event?.target?.value === 'on_demand' ? 'on_demand' : 'node_lifetime'),
                }),
                h(GpuModeScopeHint, { blocked: odBlocked, reasonKey: scope.reasonKey, t }));
            })(),
          ),
          h('div', { className: 'rl-form-row', style: { marginTop: '8px', flexWrap: 'wrap', gap: '12px' } },
            h('label', { className: 'rl-checkbox' },
              h('input', { type: 'checkbox', checked: draft.hardWallClockStop !== false, onChange: (e) => setField('hardWallClockStop', Boolean(e?.target?.checked)) }),
              h('span', null, t('ws.settings.hardWallClockStop'))),
            h('label', { className: 'rl-checkbox' },
              h('input', { type: 'checkbox', checked: draft.autoDeliverBest === true, onChange: (e) => setField('autoDeliverBest', Boolean(e?.target?.checked)) }),
              h('span', null, t('ws.settings.autoDeliverBest'))),
          ),
        ),
        h(
          'div',
          { className: 'rl-settings-section' },
          h('h3', { className: 'rl-settings-section-title' }, t('ws.settings.notifications.title')),
          h('p', { className: 'rl-hint' }, t('ws.settings.notifications.hint')),
          h(
            'div',
            { className: 'rl-form-grid' },
            h(LabField, { label: t('ws.settings.notifications.webhookUrl') },
              h(LabInput, {
                value: draft.webhookUrl,
                placeholder: 'https://open.feishu.cn/open-apis/bot/v2/hook/...',
                ariaLabel: t('ws.settings.notifications.webhookUrl'),
                onChange: (event) => setField('webhookUrl', event?.target?.value ?? ''),
              })),
            h(LabField, { label: t('ws.settings.notifications.webhookKind') },
              h(LabSelect, {
                value: draft.webhookKind,
                ariaLabel: t('ws.settings.notifications.webhookKind'),
                options: [
                  { value: 'auto', label: 'Auto' },
                  { value: 'feishu', label: 'Feishu / Lark' },
                  { value: 'dingtalk', label: 'DingTalk' },
                  { value: 'wecom', label: 'WeCom' },
                  { value: 'slack', label: 'Slack' },
                  { value: 'generic', label: 'Generic JSON' },
                ],
                onChange: (event) => setField('webhookKind', event?.target?.value || 'auto'),
              })),
          ),
          h('div', { className: 'rl-form-actions', style: { marginTop: '6px', gap: '8px', flexWrap: 'wrap' } },
            browserNotifyPerm !== 'unsupported'
              ? h(LabButton, {
                  label: t('ws.settings.notifications.browserEnable') + ' (' + browserNotifyPerm + ')',
                  variant: 'ghost',
                  disabled: browserNotifyPerm === 'granted',
                  onClick: async () => {
                    try {
                      if (typeof window !== 'undefined' && typeof window.Notification?.requestPermission === 'function') {
                        const res = await window.Notification.requestPermission();
                        if (!aliveRef.current) return;
                        setBrowserNotifyPerm(res || window.Notification.permission || 'default');
                      }
                    } catch { /* ignore */ }
                  },
                })
              : null,
            h(LabButton, {
              label: notifyTestBusy ? t('ws.settings.notifications.testing') : t('ws.settings.notifications.test'),
              variant: 'ghost',
              disabled: notifyTestBusy,
              onClick: async () => {
                const url = String(draft.webhookUrl ?? '').trim();
                if (url === '') {
                  setNotifyTestMsg(t('ws.settings.notifications.testFail', { error: t('ws.settings.notifications.urlRequired') }));
                  return;
                }
                setNotifyTestBusy(true);
                setNotifyTestMsg('');
                try {
                  const kind = draft.webhookKind || 'auto';
                  const savedHook = asObject(asArray(asObject(projectConfig(project).notifications).webhooks)[0]);
                  const unchangedSaved = savedHook.url === url && (savedHook.kind || 'auto') === kind;
                  const notifications = unchangedSaved
                    ? undefined
                    : { enabled: true, webhooks: [{ url, kind, ...(savedHook.url === url && savedHook.secret ? { secret: savedHook.secret } : {}) }] };
                  const res = await api.command({ type: 'notifications.test', projectId: projectIdOf(project), ...(notifications ? { notifications } : {}) }, undefined, t);
                  if (!aliveRef.current) return;
                  const results = asArray(res?.results);
                  const sent = Number(res?.sent ?? 0);
                  const total = Number(res?.total ?? results.length);
                  const failedEntry = results.find((r) => r && !r.ok);
                  if (res?.skipped || sent === 0) {
                    const reason = firstString(failedEntry?.error, res?.skipped)
                      || (failedEntry?.status ? `HTTP ${failedEntry.status}` : `${sent}/${total}`);
                    setNotifyTestMsg(t('ws.settings.notifications.testFail', { error: reason }));
                  } else {
                    const failSuffix = failedEntry
                      ? ` (${sanitizeErrorDetail(firstString(failedEntry?.error)) || (failedEntry?.status ? `HTTP ${failedEntry.status}` : t('ws.settings.notifications.partial'))})`
                      : '';
                    setNotifyTestMsg(t('ws.settings.notifications.testOk', { sent: String(sent), total: String(total) }) + failSuffix);
                  }
                } catch (err) {
                  if (!aliveRef.current) return;
                  setNotifyTestMsg(t('ws.settings.notifications.testFail', { error: describeError(err, t) }));
                } finally {
                  if (aliveRef.current) setNotifyTestBusy(false);
                }
              },
            }),
          ),
          notifyTestMsg !== '' ? h('p', { className: 'rl-hint' }, notifyTestMsg) : null,
        ),
        h(
          'div',
          { className: 'rl-settings-section' },
          h('h3', { className: 'rl-settings-section-title' }, t('ws.settings.section.pools')),
          EXECUTION_MODES.includes(projectConfig(project).executionMode)
            ? h(LabInfoRow, { label: t('wizard.execution.title'), value: t('wizard.execution.' + projectConfig(project).executionMode) }) : null,
          h('p', { className: 'rl-hint' }, t('wizard.execution.policy')),
          projectConfig(project).executionMode === 'opensandbox' ? h('p', { className: 'rl-hint' }, sandboxHint(t, project?.executionModes)) : null,
          h(
            'div',
            { className: 'rl-successor-needs' },
            draft.pools.map((row) =>
              h(
                'div',
                { key: row?.id, className: 'rl-need-row' },
                h(LabInput, {
                  value: row?.key,
                  placeholder: t('wizard.pool.key'),
                  ariaLabel: t('wizard.pool.key'),
                  onChange: (event) => setPool(row?.id, 'key', event?.target.value),
                }),
                h(LabInput, {
                  type: 'number',
                  value: row?.value,
                  min: 0, step: 1, max: row.key === 'gpu' ? executionLimits(projectConfig(project).executionMode, project?.executionModes).pool : undefined,
                  ariaLabel: t('wizard.pool.value'),
                  onChange: (event) => setPool(row?.id, 'value', event?.target.value),
                }),
                h(LabButton, { label: '✕', variant: 'ghost', title: t('wizard.pool.remove'), onClick: () => removePool(row?.id) }),
              )),
          ),
          h(DevicePolicyFields, {
            values: { ...draft, executionMode: projectConfig(project).executionMode },
            capabilities: project?.executionModes, existing: projectConfig(project).execution, disabled: saving, t,
            onChange: patch => { setDraft(previous => ({ ...previous, ...patch })); setError(''); },
          }),
          h('p', { className: 'rl-hint' }, t('ws.settings.pools.hint')),
          h('div', { className: 'rl-form-actions' }, h(LabButton, { label: t('wizard.pool.add'), variant: 'ghost', onClick: addPool })),
        ),
        h(
          'div',
          { className: 'rl-settings-section' },
          h('h3', { className: 'rl-settings-section-title' }, t('ws.settings.section.models')),
          h('p', { className: 'rl-hint' }, t('ws.settings.models.hint')),
          modelField('worker', 'workerProvider', 'workerModel', 'workerEffort'),
          modelField('advisor', 'advisorProvider', 'advisorModel', 'advisorEffort'),
          modelField('scheduler', 'schedulerProvider', 'schedulerModel', 'schedulerEffort'),
          h(
            'div',
            { className: 'rl-settings-model-row' },
            h('span', { className: 'rl-settings-model-role' }, t('ws.settings.model.defaultEffort')),
            h(LabSelect, {
              value: draft.modelDefaultEffort,
              ariaLabel: t('ws.settings.model.defaultEffort'),
              title: t('ws.settings.model.defaultEffortHint'),
              options: allEffortChoicesOf(catalogProviders, catalogOptions, draft.modelDefaultEffort, t),
              onChange: (event) => setField('modelDefaultEffort', event?.target.value),
            }),
          ),
          h('p', { className: 'rl-hint' }, t('ws.settings.model.defaultEffortHint')),
        ),
        h(
          'div',
          { className: 'rl-settings-section' },
          h('h3', { className: 'rl-settings-section-title' }, t('ws.settings.section.prompts')),
          h(
            'details',
            { className: 'rl-settings-details' },
            h('summary', null, t('ws.settings.prompts.workerPrefix')),
            h('div', { className: 'rl-settings-details-body' },
              promptState('workerPrefix', 'workerPrefix'),
              promptDefaultOf('workerPrefix') === '' && String(draft.workerPrefix === undefined || draft.workerPrefix === null ? '' : draft.workerPrefix).trim() === ''
                ? h('p', { className: 'rl-hint' }, t('ws.settings.prompts.workerEmpty'))
                : null,
              h(LabTextarea, {
                value: draft.workerPrefix,
                rows: 2,
                ariaLabel: t('ws.settings.prompts.workerPrefix'),
                onChange: (event) => setField('workerPrefix', event?.target.value),
              })),
          ),
          h(
            'details',
            { className: 'rl-settings-details' },
            h('summary', null, t('ws.settings.prompts.advisor')),
            h('div', { className: 'rl-settings-details-body' },
              promptState('advisorPrompt', 'advisor'),
              promptPlaceholderLine(),
              h('p', { className: 'rl-hint' }, t('ws.settings.prompts.appendHint')),
              h(LabTextarea, {
                value: draft.advisorPrompt,
                rows: 3,
                ariaLabel: t('ws.settings.prompts.advisor'),
                onChange: (event) => setField('advisorPrompt', event?.target.value),
              })),
          ),
          h(
            'details',
            { className: 'rl-settings-details' },
            h('summary', null, t('ws.settings.prompts.scheduler')),
            h('div', { className: 'rl-settings-details-body' },
              promptState('schedulerPrompt', 'scheduler'),
              h('p', { className: 'rl-hint' }, t('ws.settings.prompts.schedulerHint')),
              promptPlaceholderLine(),
              h('p', { className: 'rl-hint' }, t('ws.settings.prompts.appendHint')),
              h(LabTextarea, {
                value: draft.schedulerPrompt,
                rows: 3,
                ariaLabel: t('ws.settings.prompts.scheduler'),
                onChange: (event) => setField('schedulerPrompt', event?.target.value),
              })),
          ),
        ),
        h(
          'div',
          { className: 'rl-settings-section' },
          h('h3', { className: 'rl-settings-section-title' }, t('ws.settings.section.placement')),
          h('p', { className: 'rl-hint' }, t('ws.settings.placement.hint')),
          (() => {
            const savedText = savedPlacement.text;
            const dirty = placementText !== savedText;
            const previewMatches = compileState.result !== null && compileState.result.policy.text === placementText;
            const statusKey = dirty
              ? (previewMatches ? 'previewed' : 'unsaved')
              : (savedPlacement.spec !== null ? 'saved' : 'empty');
            return h(
              'div',
              { className: 'rl-project-chips' },
              h('span', { className: 'rl-chip' }, t('ws.settings.placement.status.' + statusKey)),
              savedPlacement.compiledAt !== null
                ? h('span', { className: 'rl-chip rl-chip-mono' }, t('ws.settings.placement.compiledAt', { time: formatDateTime(savedPlacement.compiledAt, t) }))
                : null,
            );
          })(),
          h(LabTextarea, {
            value: placementText,
            rows: 3,
            ariaLabel: t('ws.settings.placement.text'),
            placeholder: t('ws.settings.placement.placeholder'),
            disabled: compileState.busy === true || placementAction !== '',
            onChange: (event) => {
              setPlacementText(event?.target.value);
              setPlacementError('');
              setPlacementMessage('');
            },
          }),
          h(
            'div',
            { className: 'rl-form-actions' },
            h(LabButton, {
              label: compileState.busy ? t('ws.settings.placement.compiling') : t('ws.settings.placement.compile'),
              disabled: compileState.busy === true || placementAction !== '',
              onClick: compilePlacement,
            }),
            h(LabButton, {
              label: placementAction === 'save' ? t('ws.settings.placement.saving') : t('ws.settings.placement.save'),
              variant: 'primary',
              disabled: compileState.busy === true || placementAction !== '',
              onClick: savePlacement,
            }),
            h(LabButton, {
              label: placementAction === 'clear' ? t('ws.settings.placement.clearing') : t('ws.settings.placement.clear'),
              variant: 'ghost',
              disabled: compileState.busy === true || placementAction !== '' || savedPlacement.spec === null,
              onClick: clearPlacement,
            }),
          ),
          compileState.error !== '' ? h('p', { className: 'rl-error-text', role: 'alert' }, compileState.error) : null,
          placementError !== '' ? h('p', { className: 'rl-error-text', role: 'alert' }, placementError) : null,
          placementMessage !== '' ? h('p', { className: 'rl-config-success', role: 'status' }, placementMessage) : null,
          compileState.result !== null
            ? h(
                'div',
                { className: 'rl-report-section' },
                h('h4', { className: 'rl-report-section-title' }, t('ws.settings.placement.preview')),
                h(LabInfoRow, { label: t('ws.settings.placement.summary'), value: compileState.result.summary }),
                compileState.result.explanation.length > 0
                  ? h(
                      'div',
                      { className: 'rl-report-section' },
                      h('h4', { className: 'rl-report-section-title' }, t('ws.settings.placement.explanation')),
                      h('ul', { className: 'rl-report-list' }, compileState.result.explanation.map((item, index) => h('li', { key: index }, item))),
                    )
                  : null,
                compileState.result.warnings.length > 0
                  ? h(
                      'div',
                      { className: 'rl-report-section' },
                      h('h4', { className: 'rl-report-section-title' }, t('ws.settings.placement.warnings')),
                      h('ul', { className: 'rl-config-warning' }, compileState.result.warnings.map((item, index) => h('li', { key: index }, item))),
                    )
                  : null,
                h('p', { className: 'rl-hint' }, t('ws.settings.placement.machineCount', { count: compileState.result.catalog.machineCount })),
                compileState.result.catalog.labelKeys.length === 0 && compileState.result.catalog.models.length === 0
                  ? h('p', { className: 'rl-hint' }, t('ws.settings.placement.catalogEmpty'))
                  : h(
                      'div',
                      { className: 'rl-project-chips' },
                      compileState.result.catalog.labelKeys.map((key) => h(
                        'span',
                        { key: 'label-' + key, className: 'rl-chip rl-chip-mono' },
                        key + ': ' + stringListOf(compileState.result.catalog.labels[key]).join(', '),
                      )),
                      compileState.result.catalog.models.map((model) => h(
                        'span',
                        { key: 'model-' + model, className: 'rl-chip' },
                        model,
                      )),
                    ),
              )
            : null,
          savedPlacement.spec !== null
            ? h(
                'div',
                { className: 'rl-report-section' },
                h('h4', { className: 'rl-report-section-title' }, t('ws.settings.placement.savedPolicy')),
                savedPlacement.summary !== '' ? h('p', { className: 'rl-text-prewrap' }, savedPlacement.summary) : null,
                h(
                  'div',
                  { className: 'rl-project-chips' },
                  placementRuleChipsOf(savedPlacement, t).map((chip, index) => h('span', { key: index, className: 'rl-chip' }, chip)),
                ),
                savedPlacement.warnings.length > 0
                  ? h('ul', { className: 'rl-config-warning' }, savedPlacement.warnings.map((item, index) => h('li', { key: index }, item)))
                  : null,
              )
            : null,
        ),
        error ? h('p', { className: 'rl-error-text', role: 'alert' }, t('ws.settings.error') + ': ' + error) : null,
      ),
      h(
        'div',
        { className: 'rl-settings-foot' },
        h(LabButton, { label: t('ws.settings.reset'), variant: 'ghost', onClick: reset }),
        h(LabButton, {
          label: saving ? t('ws.settings.saving') : t('ws.settings.save'),
          variant: 'primary',
          disabled: saving,
          onClick: save,
        }),
      ),
    ),
  );
}
