/**
 * Two-section wizard: preview a local directory or prepare a remote repository and collect the
 * research setup, then POST one project and open its workspace.
 */
function CreateProjectWizard({ t, onCreated, embedded = false, capabilities }) {
  const [values, setValues] = React.useState(() => projectFormDefaults(projectFormSchema(t, newExecution(capabilities), false, capabilities)));
  const formSchema = projectFormSchema(t, values, false, capabilities);
  const formDefaults = projectFormDefaults(formSchema);
  const [repoPhase, setRepoPhase] = React.useState('idle');
  const [repoInfo, setRepoInfo] = React.useState(null);
  const [repoError, setRepoError] = React.useState('');
  const [repoHint, setRepoHint] = React.useState('');
  const [repoErrorCode, setRepoErrorCode] = React.useState('');
  const [repoNeedsCredential, setRepoNeedsCredential] = React.useState(false);
  const [gitInstallPhase, setGitInstallPhase] = React.useState('idle');
  const [nameTouched, setNameTouched] = React.useState(false);
  const [pools, setPools] = React.useState([]); // Optional non-accelerator resources only.
  const [createPhase, setCreatePhase] = React.useState('idle');
  const [createError, setCreateError] = React.useState('');
  const [createIfMissing, setCreateIfMissing] = React.useState(true);
  const [allowNestedRepo, setAllowNestedRepo] = React.useState(false);
  const [gpuMode, setGpuMode] = React.useState('on_demand');
  const [gpuModeTouched, setGpuModeTouched] = React.useState(false);
  const [wizardCatalog, setWizardCatalog] = React.useState(null);
  const [modelProvider, setModelProvider] = React.useState('');
  const [modelId, setModelId] = React.useState('');
  const [modelEffort, setModelEffort] = React.useState('');
  const modelLoadedRef = React.useRef(false);
  const loadWizardModels = React.useCallback(() => {
    if (modelLoadedRef.current) return;
    modelLoadedRef.current = true;
    api.fetchModels('', undefined, t).then((data) => {
      if (data && typeof data === 'object') setWizardCatalog(data);
    }).catch(() => { modelLoadedRef.current = false; });
  }, [t]);
  React.useEffect(() => {
    if (modelEffort === '') return;
    const info = modelEffortsOf(asArray(wizardCatalog?.providers), asArray(wizardCatalog?.options), modelProvider, modelId);
    const supported = info.efforts.length > 0 ? info.efforts : ['low', 'medium', 'high', 'max'];
    if (!supported.includes(modelEffort)) setModelEffort('');
  }, [wizardCatalog, modelProvider, modelId, modelEffort]);
  const poolSeqRef = React.useRef(1);
  const repoAbortRef = React.useRef(null);
  const createAbortRef = React.useRef(null);
  const setValue = React.useCallback((id, value) => {
    setValues((previous) => ({ ...previous, [id]: value }));
  }, []);

  React.useEffect(() => () => {
    if (repoAbortRef.current !== null) repoAbortRef.current.abort();
    if (createAbortRef.current !== null) createAbortRef.current.abort();
  }, []);

  const validateRepo = async () => {
    const path = String(values.repoPath === undefined || values.repoPath === null ? '' : values.repoPath).trim();
    if (!path) {
      setRepoPhase('error');
      setRepoError(t('wizard.repoPath.required'));
      setRepoHint('');
      setRepoErrorCode('');
      return;
    }
    if (repoAbortRef.current !== null) repoAbortRef.current.abort();
    const controller = new AbortController();
    repoAbortRef.current = controller;
    setRepoPhase('validating');
    setRepoError('');
    setRepoHint('');
    setRepoErrorCode('');
    setRepoNeedsCredential(false);
    setRepoInfo(null);
    try {
      const payload = await api.prepareRepo(path, controller.signal, t, { createIfMissing, allowNestedRepo });
      if (controller.signal.aborted) return;
      const info = normalizeRepoInfo(payload);
      if (!info.repoRoot && info.branches.length === 0) {
        throw new LabRequestError('invalid_repo', t('wizard.repo.error.invalid_repo'));
      }
      setRepoInfo(info);
      setRepoPhase('valid');
      loadWizardModels();
      setValues((previous) => {
        const next = { ...previous };
        next.repoPath = info.repoRoot || path;
        next.baseBranch = previous.baseBranch && info.branches.indexOf(previous.baseBranch) >= 0
          ? previous.baseBranch
          : info.defaultBranch;
        if (!(nameTouched && String(previous.name || '').trim())) {
          const suggested = basenameOfPath(info.repoRoot || path);
          if (suggested) next.name = suggested;
        }
        return next;
      });
    } catch (error) {
      if (isAbortError(error)) return;
      setRepoPhase('error');
      setRepoError(localizedRepoError(error, t));
      setRepoHint(repoErrorHint(error, t));
      setRepoErrorCode(error instanceof LabRequestError ? error.code : '');
      setRepoNeedsCredential(operatorCredentialIssueOf(error));
    }
  };

  const installGit = async () => {
    if (gitInstallPhase === 'installing') return;
    setGitInstallPhase('installing');
    setRepoError('');
    setRepoHint('');
    setRepoErrorCode('');
    try {
      await api.installGit(undefined, t);
      setGitInstallPhase('idle');
      // Git may only become visible after the installer runs: re-probe by
      // preparing the same path again instead of asking for a second click.
      await validateRepo();
    } catch (error) {
      if (isAbortError(error)) return;
      setGitInstallPhase('idle');
      setRepoPhase('error');
      setRepoError(localizedRepoError(error, t));
      setRepoHint(repoErrorHint(error, t));
      setRepoErrorCode(error instanceof LabRequestError ? error.code : '');
      setRepoNeedsCredential(operatorCredentialIssueOf(error));
    }
  };

  const updatePool = (id, field, value) => {
    setPools((previous) => previous.map((pool) => (pool.id === id ? { ...pool, [field]: value } : pool)));
  };
  const addPool = () => {
    poolSeqRef.current += 1;
    setPools((previous) => previous.concat([{ id: 'pool-' + poolSeqRef.current, key: '', value: '1' }]));
  };
  const removePool = (id) => {
    setPools((previous) => previous.filter((pool) => pool.id !== id));
  };
  /** Validate pool rows into a `{key: amount}` map. */
  const collectPools = () => {
    const resourcePools = { gpu: values.gpuCapacity };
    for (const pool of pools) {
      const key = String(pool.key ?? '').trim();
      const amount = finiteNumber(pool.value);
      if (key === 'machines') return { error: t('wizard.execution.machines') };
      if (!/^[a-z][a-z0-9_-]{0,31}$/.test(key) || !Number.isSafeInteger(amount) || amount <= 0) return { error: t('wizard.pools.required') };
      if (Object.prototype.hasOwnProperty.call(resourcePools, key)) return { error: t('wizard.pools.duplicate') };
      resourcePools[key] = amount;
    }
    return { value: resourcePools };
  };

  const create = async () => {
    if (createPhase === 'creating') return;
    if (repoInfo === null || repoPhase !== 'valid') {
      setCreateError(t('wizard.required.repo'));
      return;
    }
    if (!String(values.name === undefined || values.name === null ? '' : values.name).trim()) {
      setCreateError(t('wizard.required.name'));
      return;
    }
    if (!String(values.brief === undefined || values.brief === null ? '' : values.brief).trim()) {
      setCreateError(t('wizard.required.brief'));
      return;
    }
    if (!String(values.initialPrompt === undefined || values.initialPrompt === null ? '' : values.initialPrompt).trim()) {
      setCreateError(t('wizard.required.prompt'));
      return;
    }
    if (!executionSelectionValid(values, capabilities)) {
      setCreateError(t('wizard.execution.invalid'));
      return;
    }
    const numericValues = {};
    for (const field of formSchema.fields.filter((item) => item.type === 'number')) {
      const amount = finiteNumber(values[field.id]);
      if (!Number.isSafeInteger(amount) || amount < field.min || amount > field.max) {
        setCreateError(field.label + ': ' + t('wizard.execution.range', { min: field.min, max: field.max }));
        return;
      }
      numericValues[field.id] = amount;
    }
    if (numericValues.nodeTimeoutMinutes > numericValues.maxNodeTimeoutMinutes) {
      setCreateError(t('ws.inspector.timebox.invalid', { max: numericValues.maxNodeTimeoutMinutes }));
      return;
    }
    const collected = collectPools();
    if (collected.error) {
      setCreateError(collected.error);
      return;
    }
    setCreatePhase('creating');
    setCreateError('');
    const controller = new AbortController();
    createAbortRef.current = controller;
    try {
      const payload = projectFormPayload(formSchema, values, {
        ...numericValues,
        repoPath: repoInfo.repoRoot || String(values.repoPath || '').trim(),
        baseBranch: values.baseBranch || repoInfo.defaultBranch,
      });
      payload.config.resourcePools = collected.value;
      const { policy, execution } = readDevicePolicy(values, capabilities);
      payload.config.devicePolicy = policy;
      if (execution) payload.config.execution = execution;
      const scope = isOnDemandScopeCompatible({
        executionMode: values.executionMode,
        devicePolicy: policy,
        machines: values.machines,
        capabilities,
      });
      const effectiveGpuMode = scope.eligible ? (gpuModeTouched ? gpuMode : 'on_demand') : 'node_lifetime';
      payload.config.gpuMode = effectiveGpuMode;
      if (createIfMissing) payload.createIfMissing = true;
      if (allowNestedRepo) payload.allowNestedRepo = true;
      if ((modelProvider && modelId) || modelEffort) {
        const pairChoice = (modelProvider && modelId)
          ? { provider: modelProvider, model: modelId, ...(modelEffort ? { reasoningEffort: modelEffort } : {}) }
          : null;
        payload.config.models = {
          ...(modelEffort ? { defaultEffort: modelEffort } : {}),
          ...(pairChoice ? { default: pairChoice, roles: { worker: pairChoice, advisor: pairChoice } } : {}),
        };
      }
      const response = await api.createProject(payload, controller.signal, t);
      const record = asObject(response);
      const project = record?.project !== null && typeof record?.project === 'object' ? record?.project : null;
      const createdId = project !== null ? projectIdOf(project) : firstString(record?.projectId, record?.id);
      if (!createdId) {
        setCreateError(t('wizard.error.noProject'));
        setCreatePhase('idle');
        return;
      }
      onCreated(createdId);
    } catch (error) {
      if (isAbortError(error)) return;
      setCreateError(localizedRepoError(error, t));
      setCreatePhase('idle');
    }
  };

  const validating = repoPhase === 'validating';
  const creating = createPhase === 'creating';
  const installingGit = gitInstallPhase === 'installing';
  const canInstallGit = repoErrorCode === 'git_missing' || repoErrorCode === 'git_install_failed';
  let branchOptions = [];
  if (repoInfo !== null) {
    const branches = repoInfo.branches.length > 0
      ? repoInfo.branches
      : (repoInfo.defaultBranch ? [repoInfo.defaultBranch] : []);
    const currentBranch = String(values.baseBranch || '');
    const choices = currentBranch && branches.indexOf(currentBranch) < 0 ? [currentBranch].concat(branches) : branches;
    branchOptions = choices.map((branch) => ({ value: branch, label: branch }));
  }
  const placeholders = {
    name: t('wizard.name.placeholder'),
    brief: t('wizard.brief.placeholder'),
    initialPrompt: t('wizard.initialPrompt.placeholder'),
  };
  const renderPlainField = (field) => {
    const value = values[field.id] === undefined || values[field.id] === null ? '' : values[field.id];
    const hint = field.help || '';
    const onChange = (event) => {
      setValue(field.id, event?.target.value);
      if (field.id === 'name') setNameTouched(true);
    };
    if (field.type === 'textarea') {
      return h(LabField, { key: field.id, label: field.label, hint },
        h(LabTextarea, {
          value,
          rows: field.rows || 3,
          placeholder: placeholders[field.id] || '',
          ariaLabel: field.label,
          onChange,
        }));
    }
    return h(LabField, { key: field.id, label: field.label, hint },
      h(LabInput, {
        type: field.type === 'number' ? 'number' : 'text',
        value,
        ...(field.min !== undefined ? { min: field.min } : {}),
        ...(field.max !== undefined ? { max: field.max } : {}),
        placeholder: placeholders[field.id] || '',
        ariaLabel: field.label,
        onChange,
      }));
  };
  const researchFields = formSchema.fields.filter((field) => field.group === 'research');
  const researchGridFields = researchFields.filter((field) => field.type !== 'textarea');
  const researchTextFields = researchFields.filter((field) => field.type === 'textarea');
  const limitNumberFields = formSchema.fields.filter((field) => ['maxRunningNodes', 'maxNodes'].includes(field.id));
  const timeoutFields = formSchema.fields.filter((field) => field.group === 'timeouts');

  return h(
    'section',
    { className: 'rl-card' + (embedded ? ' rl-card-embedded' : ''), 'aria-label': t('wizard.title') },
    embedded
      ? null
      : h(
          'div',
          { className: 'rl-card-head' },
          h('h2', { className: 'rl-card-title' }, t('wizard.title')),
          h('span', { className: 'rl-card-meta' }, t('wizard.section.repo')),
        ),
    h(ExecutionChoice, {
      values, capabilities, disabled: creating, t,
      onChange: (patch) => {
        setCreateError('');
        setValues((previous) => {
          const next = { ...previous, ...patch };
          if (next.executionMode !== 'cluster') delete next.machines;
          if (patch.executionMode && previous.maxNodeTimeoutMinutes === formDefaults.maxNodeTimeoutMinutes) {
            next.maxNodeTimeoutMinutes = patch.executionMode === 'opensandbox' ? executionLimits(patch.executionMode, capabilities).minutes : 240;
          }
          return next;
        });
      },
    }),
    h('p', { className: 'rl-hint' }, t('wizard.intro')),

    h(
      'div',
      { className: 'rl-section' },
      h(
        'div',
        { className: 'rl-field' },
        h('span', { className: 'rl-label' }, t('wizard.repoPath')),
        h(
          'div',
          { className: 'rl-form-row' },
          h(LabInput, {
            value: values.repoPath === undefined || values.repoPath === null ? '' : values.repoPath,
            placeholder: t('wizard.repoPath.placeholder'),
            ariaLabel: t('wizard.repoPath'),
            onChange: (event) => {
              repoAbortRef.current?.abort();
              setValue('repoPath', event?.target.value);
              if (repoPhase !== 'idle') setRepoPhase('idle');
              if (repoInfo !== null) setRepoInfo(null);
              if (repoError) setRepoError('');
              if (repoHint) setRepoHint('');
              if (repoErrorCode) setRepoErrorCode('');
            },
          }),
          h(LabButton, {
            label: validating ? t('wizard.validating') : t('wizard.validate'),
            variant: 'ghost',
            disabled: validating,
            onClick: validateRepo,
          }),
        ),
        h(
          'div',
          { className: 'rl-form-row', style: { marginTop: '6px', flexWrap: 'wrap', gap: '12px' } },
          h('label', { className: 'rl-checkbox' },
            h('input', { type: 'checkbox', checked: createIfMissing, onChange: (e) => { setCreateIfMissing(Boolean(e?.target?.checked)); if (repoPhase === 'error') { setRepoPhase('idle'); setRepoError(''); } } }),
            h('span', null, t('wizard.repo.createIfMissing'))),
          h('label', { className: 'rl-checkbox' },
            h('input', { type: 'checkbox', checked: allowNestedRepo, onChange: (e) => { setAllowNestedRepo(Boolean(e?.target?.checked)); if (repoPhase === 'error') { setRepoPhase('idle'); setRepoError(''); } } }),
            h('span', null, t('wizard.repo.allowNestedRepo'))),
        ),
      ),
      repoPhase === 'error'
        ? h(
            'div',
            { className: 'rl-repo-error' },
            h(
              'p',
              { className: 'rl-error-text', role: 'alert' },
              t('wizard.repo.error') + ': ' + repoError,
            ),
            repoHint ? h('p', { className: 'rl-hint rl-repo-hint' }, repoHint) : null,
            repoNeedsCredential
              ? h(LabButton, {
                  label: t('common.retry'),
                  variant: 'primary',
                  onClick: () => {
                    void acquireOperatorCredential(t).then(() => {
                      setRepoNeedsCredential(false);
                      setRepoPhase('idle');
                      setRepoError('');
                      setRepoHint('');
                    }).catch(error => reportClientFault('project.retryCredential', error));
                  },
                })
              : null,
            canInstallGit
              ? h(LabButton, {
                  label: installingGit ? t('wizard.git.installing') : t('wizard.git.install'),
                  variant: 'ghost',
                  disabled: installingGit,
                  onClick: installGit,
                })
              : null,
          )
        : null,
      repoInfo !== null
        ? h(
            'div',
            { className: 'rl-repo-info' },
            h(
              'div',
              { className: 'rl-repo-info-head' },
              h('span', { className: 'rl-chip' }, t(repoInfo.needsInit ? 'wizard.repo.pendingInit' : 'wizard.repo.valid')),
              !repoInfo.needsInit ? h('span', { className: 'rl-chip' }, t('wizard.repo.branches', { count: repoInfo.branches.length })) : null,
              !repoInfo.needsInit ? h('span', { className: 'rl-chip' }, repoInfo.dirty ? t('wizard.repo.dirty') : t('wizard.repo.clean')) : null,
              repoInfo.prepared === 'local-create' || repoInfo.needsMkdir ? h('span', { className: 'rl-chip' }, t('wizard.repo.prepared.localCreate')) : null,
              !repoInfo.needsInit && repoInfo.prepared === 'local-init' ? h('span', { className: 'rl-chip' }, t('wizard.repo.prepared.localInit')) : null,
              repoInfo.prepared === 'remote-clone' ? h('span', { className: 'rl-chip' }, t('wizard.repo.prepared.remoteClone')) : null,
              repoInfo.prepared === 'remote-cache' ? h('span', { className: 'rl-chip' }, t('wizard.repo.prepared.remoteCache')) : null,
              repoInfo.initialized ? h('span', { className: 'rl-chip' }, t('wizard.repo.prepared.initialCommit')) : null,
            ),
            h(LabInfoRow, { label: t('wizard.repo.root'), value: repoInfo.repoRoot }),
            repoInfo.gitDir ? h(LabInfoRow, { label: t('wizard.repo.gitDir'), value: repoInfo.gitDir, mono: true }) : null,
            repoInfo.needsInit ? h('p', { className: 'rl-hint' }, t(repoInfo.needsMkdir || repoInfo.prepared === 'local-create' ? 'wizard.repo.createHint' : 'wizard.repo.initHint'))
              : h(LabInfoRow, { label: t('wizard.repo.commit'), value: repoInfo.baseCommit, mono: true }),
            branchOptions.length > 0
              ? h(
                  'div',
                  { className: 'rl-field' },
                  h('span', { className: 'rl-label' }, t('wizard.repo.baseBranch')),
                  h(LabSelect, {
                    value: values.baseBranch === undefined || values.baseBranch === null ? '' : values.baseBranch,
                    options: branchOptions,
                    ariaLabel: t('wizard.repo.baseBranch'),
                    onChange: (event) => setValue('baseBranch', event?.target.value),
                  }),
                )
              : null,
          )
        : null,
    ),

    h(
      'div',
      { className: 'rl-section' },
      h('h3', { className: 'rl-section-title' }, t('wizard.section.research')),
      h('div', { className: 'rl-form-grid' }, researchGridFields.map(renderPlainField)),
      researchTextFields.map(renderPlainField),
      h(
        'div',
        { className: 'rl-field' },
        h('span', { className: 'rl-label' }, t('wizard.pools')),
        h('span', { className: 'rl-hint' }, t('wizard.pools.hint')),
        h(
          'div',
          { className: 'rl-field' },
          pools.map((pool) =>
            h(
              'div',
              { key: pool.id, className: 'rl-form-row' },
              h(LabInput, {
                value: pool.key,
                placeholder: t('wizard.pool.key'),
                ariaLabel: t('wizard.pool.key'),
                onChange: (event) => updatePool(pool.id, 'key', event?.target.value),
              }),
              h(LabInput, {
                type: 'number',
                value: pool.value,
                ariaLabel: t('wizard.pool.value'),
                onChange: (event) => updatePool(pool.id, 'value', event?.target.value),
              }),
              h(LabButton, {
                label: '✕',
                variant: 'ghost',
                title: t('wizard.pool.remove'),
                onClick: () => removePool(pool.id),
              }),
            )),
        ),
        h(LabButton, { label: t('wizard.pool.add'), variant: 'ghost', onClick: addPool }),
      ),
      h('div', { className: 'rl-form-grid' }, limitNumberFields.map(renderPlainField)),
      (() => {
        const catOptions = asArray(wizardCatalog?.options);
        const catProviders = asArray(wizardCatalog?.providers);
        const providerChoices = [{ value: '', label: t('wizard.model.inherit') }].concat(
          providerChoicesOf(catProviders, modelProvider, t).filter((r) => r.value !== ''),
        );
        const modelChoices = [{ value: '', label: t('wizard.model.inherit') }].concat(
          modelChoicesOf(catProviders, modelProvider, modelId, t).filter((r) => r.value !== ''),
        );
        const effortInfo = modelEffortsOf(catProviders, catOptions, modelProvider, modelId);
        const rawEfforts = effortInfo.efforts.length > 0 ? effortInfo.efforts : ['low', 'medium', 'high', 'max'];
        const effortChoices = [{ value: '', label: effortInfo.defaultEffort ? t('ws.model.effort.defaultNamed', { effort: effortInfo.defaultEffort }) : t('wizard.model.inherit') }]
          .concat(rawEfforts.map((ef) => ({ value: ef, label: ef })));
        const resetUnsupportedEffort = (nextProvider, nextModel) => {
          if (modelEffort === '') return;
          const nextInfo = modelEffortsOf(catProviders, catOptions, nextProvider, nextModel);
          const nextSupported = nextInfo.efforts.length > 0 ? nextInfo.efforts : ['low', 'medium', 'high', 'max'];
          if (!nextSupported.includes(modelEffort)) setModelEffort('');
        };
        return h(
          'div',
          { className: 'rl-field', style: { marginTop: '12px' }, onFocus: loadWizardModels },
          h('h3', { className: 'rl-section-title' }, t('wizard.section.model')),
          h(
            'div',
            { className: 'rl-form-grid' },
            h(LabField, { label: t('wizard.model.provider') },
              h(LabSelect, {
                value: modelProvider,
                ariaLabel: t('wizard.model.provider'),
                options: providerChoices,
                onFocus: loadWizardModels,
                onChange: (event) => {
                  const nextProvider = event?.target?.value ?? '';
                  setModelProvider(nextProvider);
                  setModelId('');
                  resetUnsupportedEffort(nextProvider, '');
                },
              })),
            h(LabField, { label: t('wizard.model.model'), hint: modelProvider && !modelId ? t('wizard.model.pickModelHint') : undefined },
              h(LabSelect, {
                value: modelId,
                ariaLabel: t('wizard.model.model'),
                options: modelChoices,
                onFocus: loadWizardModels,
                onChange: (event) => {
                  const nextModel = event?.target?.value ?? '';
                  setModelId(nextModel);
                  resetUnsupportedEffort(modelProvider, nextModel);
                },
              })),
            h(LabField, { label: t('wizard.model.effort') },
              h(LabSelect, {
                value: modelEffort,
                ariaLabel: t('wizard.model.effort'),
                options: effortChoices,
                onFocus: loadWizardModels,
                onChange: (event) => setModelEffort(event?.target?.value ?? ''),
              })),
            (() => {
              const dp = readDevicePolicy(values, capabilities);
              const hasCardText = String(values.physicalDevicesInput ?? '').trim() !== '' || String(values.allowedPhysicalDevicesInput ?? '').trim() !== '';
              const scope = isOnDemandScopeCompatible({
                executionMode: values.executionMode,
                devicePolicy: dp?.policy,
                hasCardText,
                machines: values.machines,
                capabilities,
              });
              const onDemandBlocked = !scope.eligible;
              const displayedGpuMode = onDemandBlocked ? 'node_lifetime' : (gpuModeTouched ? gpuMode : 'on_demand');
              return h(LabField, { label: t('wizard.gpuMode.label') },
                h(LabSelect, {
                  value: displayedGpuMode,
                  disabled: onDemandBlocked,
                  ariaLabel: t('wizard.gpuMode.label'),
                  options: [
                    { value: 'on_demand', label: t('wizard.gpuMode.onDemand') },
                    { value: 'node_lifetime', label: t('wizard.gpuMode.nodeLifetime') },
                  ],
                  onChange: (event) => {
                    setGpuModeTouched(true);
                    setGpuMode(event?.target?.value === 'on_demand' ? 'on_demand' : 'node_lifetime');
                  },
                }),
                h(GpuModeScopeHint, { blocked: onDemandBlocked, reasonKey: scope.reasonKey, t }));
            })(),
          ),
        );
      })(),
      h('h3', { className: 'rl-section-title' }, t('wizard.timeouts')),
      h('div', { className: 'rl-form-grid' }, timeoutFields.map(renderPlainField)),
      h(
        'p',
        { className: 'rl-hint' },
        t('wizard.timeouts.hint', { max: parseInteger(values.maxNodeTimeoutMinutes, formDefaults.maxNodeTimeoutMinutes) }),
      ),
    ),

    createError
      ? h('p', { className: 'rl-error-text', role: 'alert' }, t('wizard.error') + ': ' + createError)
      : null,
    h(
      'div',
      { className: 'rl-form-actions' },
      h(LabButton, {
        label: creating ? t('wizard.creating') : t('wizard.create'),
        variant: 'primary',
        disabled: creating || !executionSelectionValid(values, capabilities),
        onClick: create,
      }),
    ),
  );
}
// #endregion

/**
 * Natural-language new-project intake. The agent fills a Host-side draft
 * derived from the same form metadata as the manual wizard; the human sees
 * the current values and clicks confirm to create the project.
 */
function IntakeModal({ t, onClose, onCreated, capabilities }) {
  const [selection, setSelection] = React.useState(() => newExecution(capabilities));
  const [started, setStarted] = React.useState(false);
  if (started) return h(IntakeConversation, { selection, capabilities, t, onClose, onCreated });
  const choose = (patch) => setSelection((previous) => {
    const next = { ...previous, ...patch };
    if (next.executionMode !== 'cluster' || next.machines === '') delete next.machines;
    return next;
  });
  return h('div', { className: 'rl-overlay-layer rl-overlay-layer-top' },
    h('div', { className: 'rl-modal rl-modal-wide', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('intake.title') },
      h('div', { className: 'rl-modal-head' },
        h('h2', { className: 'rl-modal-title' }, t('intake.title')),
        h(LabButton, { label: '✕', variant: 'ghost', title: t('intake.close'), onClick: onClose })),
      h('div', { className: 'rl-modal-body' },
        h(ExecutionChoice, { values: selection, capabilities, onChange: choose, t }),
        h('p', { className: 'rl-hint' }, t('intake.execution.locked'))),
      h('div', { className: 'rl-modal-foot' },
        h(LabButton, { label: t('common.cancel'), variant: 'ghost', onClick: onClose }),
        h(LabButton, { label: t('intake.execution.next'), variant: 'primary', disabled: !executionSelectionValid(selection, capabilities), onClick: () => setStarted(true) }))));
}

function IntakeConversation({ selection, capabilities, t, onClose, onCreated }) {
  const [phase, setPhase] = React.useState('starting');
  const [intakeId, setIntakeId] = React.useState('');
  const [initialSchema] = React.useState(() => projectFormSchema(t, selection, true, capabilities));
  const [schema, setSchema] = React.useState(initialSchema);
  const [values, setValues] = React.useState({});
  const [missing, setMissing] = React.useState([]);
  const [messages, setMessages] = React.useState([]);
  const [text, setText] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [creating, setCreating] = React.useState(false);
  const [error, setError] = React.useState('');
  const [createError, setCreateError] = React.useState('');
  const [intakeCatalog, setIntakeCatalog] = React.useState(null);
  const [intakeProvider, setIntakeProvider] = React.useState('');
  const [intakeModel, setIntakeModel] = React.useState('');
  const [intakeEffort, setIntakeEffort] = React.useState('');
  const [intakeGpuMode, setIntakeGpuMode] = React.useState('on_demand');
  const [intakeGpuModeTouched, setIntakeGpuModeTouched] = React.useState(false);
  const [intakeCreateDir, setIntakeCreateDir] = React.useState(true);
  React.useEffect(() => {
    let alive = true;
    api.fetchModels('', undefined, t).then((data) => {
      if (alive && data && typeof data === 'object') setIntakeCatalog(data);
    }).catch(() => {});
    return () => { alive = false; };
  }, [t]);
  const aliveRef = React.useRef(true);
  const createdRef = React.useRef(false);
  const intakeIdRef = React.useRef('');
  const discardedRef = React.useRef(false);
  const [createdPending, setCreatedPending] = React.useState(null);
  const bottomRef = React.useRef(null);

  const discardDraft = React.useCallback((id = intakeIdRef.current) => {
    if (!id || createdRef.current === true || discardedRef.current === true) return;
    discardedRef.current = true;
    api.command({ type: 'project.intake_discard', intakeId: id }, undefined, t)
      .catch((discardError) => reportClientFault('intake.discard', discardError));
  }, [t]);

  React.useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      discardDraft();
    };
  }, [discardDraft]);

  React.useEffect(() => {
    if (intakeEffort === '') return;
    const info = modelEffortsOf(asArray(intakeCatalog?.providers), asArray(intakeCatalog?.options), intakeProvider, intakeModel);
    const supported = info.efforts.length > 0 ? info.efforts : ['low', 'medium', 'high', 'max'];
    if (!supported.includes(intakeEffort)) setIntakeEffort('');
  }, [intakeCatalog, intakeProvider, intakeModel, intakeEffort]);

  React.useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const data = await api.command({ type: 'project.intake_start', schema: initialSchema }, undefined, t);
        const record = asObject(data);
        const startedId = firstString(record?.intakeId);
        if (!alive || !aliveRef.current) {
          if (startedId !== '') discardDraft(startedId);
          return;
        }
        intakeIdRef.current = startedId;
        setIntakeId(startedId);
        if (record?.schema && typeof record?.schema === 'object') setSchema(record?.schema);
        setValues(asObject(record?.values));
        setMissing(asArray(record?.missing));
        setMessages(asArray(record?.messages));
        setPhase('ready');
      } catch (startError) {
        if (!alive || !aliveRef.current) return;
        setError(describeError(startError, t));
        setPhase('error');
      }
    })();
    return () => { alive = false; };
  }, [t, discardDraft]);

  React.useEffect(() => {
    const node = bottomRef.current;
    if (node !== null && node !== undefined && typeof node?.scrollIntoView === 'function') {
      try { node?.scrollIntoView({ block: 'end' }); } catch (error) { reportClientFault('intake.scroll', error); }
    }
  }, [messages, busy]);

  const close = React.useCallback(() => {
    discardDraft();
    onClose();
  }, [discardDraft, onClose]);

  React.useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined;
    const onKeyDown = (event) => {
      if (event?.key === 'Escape') {
        event.preventDefault?.();
        close();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [close]);

  const applyConversation = (data) => {
    if (!aliveRef.current) return null;
    const record = asObject(data);
    if (Array.isArray(record?.messages)) setMessages(asArray(record?.messages));
    setValues(asObject(record?.values));
    setMissing(asArray(record?.missing));
    return record;
  };

  const send = async () => {
    const message = text.trim();
    if (message === '' || busy || intakeId === '' || creating) return;
    setBusy(true);
    setError('');
    setText('');
    setMessages((previous) => previous.concat([{ role: 'user', text: message, at: Date.now() }]));
    try {
      // The Host starts the intake turn in the background and answers
      // immediately with pending=true, so one long model turn never depends on
      // a single HTTP response outliving gateway/relay timeouts.
      let record = applyConversation(await api.command({ type: 'project.intake_message', intakeId, text: message }, undefined, t));
      const deadline = Date.now() + 180000;
      while (record?.pending === true && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        if (!aliveRef.current) return;
        try {
          const polled = await api.command({ type: 'project.intake_get', intakeId }, undefined, t);
          if (!aliveRef.current) return;
          record = applyConversation(polled);
        } catch (pollError) {
          const code = String(pollError?.code ?? '').toUpperCase();
          if (code === 'HTTP_504' || Number(pollError?.status) === 504) continue;
          throw pollError;
        }
      }
      if (!aliveRef.current) return;
      if (record?.pending === true) throw new Error('intake assistant is still replying; please retry in a moment');
      if (typeof record?.error === 'string' && record.error !== '') setError(record.error);
    } catch (sendError) {
      if (!aliveRef.current) return;
      setError(describeError(sendError, t));
    } finally {
      if (aliveRef.current) setBusy(false);
    }
  };

  const policySelection = readDevicePolicy(selection, capabilities);
  const selectionMatches = executionSelectionValid(values, capabilities) && !policySelection.issue
    && ['executionMode', 'gpuCapacity', 'nodeGpu', 'machines'].every((id) => values[id] === selection[id]);
  const confirm = async () => {
    if (intakeId === '' || creating || busy || missing.length > 0 || !selectionMatches) return;
    setCreating(true);
    setCreateError('');
    try {
      const intakeModels = ((intakeProvider && intakeModel) || intakeEffort) ? (() => {
        const pairChoice = (intakeProvider && intakeModel)
          ? { provider: intakeProvider, model: intakeModel, ...(intakeEffort ? { reasoningEffort: intakeEffort } : {}) }
          : null;
        return {
          ...(intakeEffort ? { defaultEffort: intakeEffort } : {}),
          ...(pairChoice ? { default: pairChoice, roles: { worker: pairChoice, advisor: pairChoice } } : {}),
        };
      })() : undefined;
      const intakeScope = isOnDemandScopeCompatible({
        executionMode: selection.executionMode,
        devicePolicy: policySelection.policy,
        machines: selection.machines,
        capabilities,
      });
      const effectiveIntakeGpuMode = intakeScope.eligible ? (intakeGpuModeTouched ? intakeGpuMode : 'on_demand') : 'node_lifetime';
      const data = await api.command({
        type: 'project.intake_confirm', intakeId, start: true,
        createIfMissing: intakeCreateDir,
        config: { executionMode: selection.executionMode, resourcePools: { gpu: selection.gpuCapacity }, devicePolicy: policySelection.policy,
          ...(policySelection.execution ? { execution: policySelection.execution } : {}),
          ...(intakeModels ? { models: intakeModels } : {}),
          gpuMode: effectiveIntakeGpuMode },
        needs: { gpu: selection.nodeGpu, ...(selection.machines ? { machines: selection.machines } : {}) },
      }, undefined, t);
      const record = asObject(data);
      const project = asObject(record?.project);
      const createdId = projectIdOf(project) || firstString(record?.projectId);
      if (createdId === '') {
        if (!aliveRef.current) return;
        setCreateError(t('wizard.error.noProject'));
        setCreating(false);
        return;
      }
      createdRef.current = true;
      if (!aliveRef.current) return;
      if (record.started === false) {
        const wait = record.rootNode?.resourceWait ?? record.resourceWait;
        const outcomeNotice = formatStartOutcomeNotice(record.startOutcome, 'node.start', t);
        let reason = outcomeNotice.text;
        let diagnostic = outcomeNotice.diagnostic;
        if (!reason && record.startError) {
          const errParts = formatClientErrorParts(record.startError, t);
          reason = errParts.headline;
          diagnostic = errParts.diagnostic;
        }
        if (!reason && wait) {
          const waitNotice = formatStartOutcomeNotice({ status: 'queued', position: wait.position, code: wait.code, reason: wait.reason }, 'node.start', t);
          reason = waitNotice.text;
          diagnostic = waitNotice.diagnostic;
        }
        if (!reason) {
          reason = t('intake.pendingFallback') + ' [START_DEFERRED]';
        }
        setCreatedPending({ id: createdId, name: projectNameOf(project) || createdId, reason, diagnostic });
        return;
      }
      onCreated(createdId);
    } catch (confirmError) {
      if (!aliveRef.current) return;
      setCreateError(localizedRepoError(confirmError, t));
      setCreating(false);
    }
  };

  if (createdPending) {
    return h('div', { className: 'rl-overlay-layer rl-overlay-layer-top' },
      h('div', { className: 'rl-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('intake.title') },
        h('div', { className: 'rl-modal-head' }, h('h2', { className: 'rl-modal-title' }, t('intake.pending', { name: createdPending.name }))),
        h('div', { className: 'rl-modal-body' },
          h(LabErrorAlert, {
            headline: createdPending.reason,
            diagnostic: createdPending.diagnostic,
            className: 'rl-modal-note',
            t,
          })),
        h('div', { className: 'rl-modal-foot' },
          h(LabButton, { label: t('landing.projects.open'), variant: 'primary', onClick: () => onCreated(createdPending.id) }))));
  }
  const formatValue = (field) => {
    const value = values[field.id];
    if (value === undefined || value === null || value === '') return '—';
    if (field.type === 'pools') return JSON.stringify(value);
    if (field.type === 'boolean') return value ? 'true' : 'false';
    return String(value);
  };
  const missingIds = new Set(missing.map((item) => firstString(asObject(item).id)).filter(Boolean));
  const groups = [];
  const groupIndex = new Map();
  for (const field of asArray(schema.fields)) {
    const key = firstString(field.group) || 'general';
    if (!groupIndex.has(key)) {
      const entry = { key, fields: [] };
      groupIndex.set(key, entry);
      groups.push(entry);
    }
    groupIndex.get(key).fields.push(field);
  }

  return h(
    'div',
    { className: 'rl-overlay-layer rl-overlay-layer-top' },
    h(
      'div',
      { className: 'rl-modal rl-modal-wide', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('intake.title') },
      h(
        'div',
        { className: 'rl-modal-head' },
        h('h2', { className: 'rl-modal-title' }, t('intake.title')),
        h(LabButton, { label: '✕', variant: 'ghost', title: t('intake.close'), onClick: close }),
      ),
      h(
        'div',
        { className: 'rl-modal-body' },
        h('p', { className: 'rl-hint' }, t('intake.intro')),
        phase === 'ready' && !selectionMatches ? h('p', { role: 'alert', className: 'rl-error-text' }, t('intake.execution.mismatch')) : null,
        h(
          'div',
          { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(250px, 340px)', gap: '14px', alignItems: 'start' } },
          h(
            'div',
            { className: 'rl-section' },
            h('h3', { className: 'rl-section-title' }, t('intake.chat')),
            h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '8px', maxHeight: '46vh', overflow: 'auto', paddingRight: '4px' } },
              messages.length === 0 ? h('p', { className: 'rl-hint' }, t('intake.empty')) : null,
              messages.map((message, index) => {
                const role = firstString(asObject(message).role) === 'assistant' ? 'assistant' : 'user';
                return h(
                  'div',
                  { key: 'intake-message-' + index, className: 'rl-copilot-message' + (role === 'user' ? ' rl-copilot-message-user' : '') },
                  h('div', { className: 'rl-copilot-message-head' }, h('span', { className: 'rl-copilot-message-role' }, role === 'user' ? t('ws.copilot.user') : t('ws.copilot.assistant'))),
                  h('p', { className: 'rl-copilot-message-text' }, String(asObject(message).text ?? '')),
                );
              }),
              busy ? h('div', { className: 'rl-copilot-thinking' }, t('intake.sending')) : null,
              h('div', { ref: bottomRef }),
            ),
            error !== '' ? h('p', { className: 'rl-error-text', role: 'alert' }, t('intake.error') + ': ' + error) : null,
            h(LabTextarea, {
              value: text,
              rows: 3,
              placeholder: t('intake.placeholder'),
              ariaLabel: t('intake.placeholder'),
              disabled: phase !== 'ready' || busy || creating,
              onChange: (event) => setText(event?.target.value),
            }),
            h(
              'div',
              { className: 'rl-form-actions' },
              h(LabButton, {
                label: busy ? t('intake.sending') : t('intake.send'),
                variant: 'primary',
                disabled: busy || creating || phase !== 'ready' || text.trim() === '',
                onClick: send,
              }),
            ),
          ),
          h(
            'div',
            { className: 'rl-section' },
            h('h3', { className: 'rl-section-title' }, t('intake.preview')),
            h(DevicePolicySummary, { policy: policySelection.policy, execution: policySelection.execution, t }),
            phase === 'starting' ? h('p', { className: 'rl-hint' }, t('intake.starting')) : null,
            missing.length > 0
              ? h('p', { className: 'rl-hint' }, t('intake.missing') + ': ' + missing.map((item) => firstString(asObject(item).label) || firstString(asObject(item).id)).join(', '))
              : (phase !== 'starting' ? h('span', { className: 'rl-chip' }, t('intake.ready')) : null),
            groups.map((group) => h(
              'div',
              { key: 'intake-group-' + group.key, className: 'rl-field' },
              h('h4', { className: 'rl-section-title' }, t('intake.group.' + group.key, { fallback: group.key })),
              group.fields.map((field) => h(
                'div',
                { key: 'intake-value-' + field.id, className: 'rl-field' },
                h('span', { className: 'rl-label' }, firstString(field.label) + (missingIds.has(field.id) ? ' *' : '')),
                h('span', { className: 'rl-hint', style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, formatValue(field)),
              )),
            )),
            (() => {
              const catOptions = asArray(intakeCatalog?.options);
              const catProviders = asArray(intakeCatalog?.providers);
              const pChoices = [{ value: '', label: t('wizard.model.inherit') }].concat(providerChoicesOf(catProviders, intakeProvider, t).filter((r) => r.value !== ''));
              const mChoices = [{ value: '', label: t('wizard.model.inherit') }].concat(modelChoicesOf(catProviders, intakeProvider, intakeModel, t).filter((r) => r.value !== ''));
              const efInfo = modelEffortsOf(catProviders, catOptions, intakeProvider, intakeModel);
              const efList = efInfo.efforts.length > 0 ? efInfo.efforts : ['low', 'medium', 'high', 'max'];
              const eChoices = [{ value: '', label: efInfo.defaultEffort ? t('ws.model.effort.defaultNamed', { effort: efInfo.defaultEffort }) : t('wizard.model.inherit') }].concat(efList.map((e) => ({ value: e, label: e })));
              const resetIntakeEffort = (nextProvider, nextModel) => {
                if (intakeEffort === '') return;
                const nextInfo = modelEffortsOf(catProviders, catOptions, nextProvider, nextModel);
                const nextSupported = nextInfo.efforts.length > 0 ? nextInfo.efforts : ['low', 'medium', 'high', 'max'];
                if (!nextSupported.includes(intakeEffort)) setIntakeEffort('');
              };
              return h('div', { className: 'rl-field', style: { marginTop: '8px', borderTop: '1px solid var(--dsw-alias-border-subtle)', paddingTop: '8px' } },
                h('h4', { className: 'rl-section-title' }, t('wizard.section.model')),
                h(LabField, { label: t('wizard.model.provider') }, h(LabSelect, {
                  value: intakeProvider,
                  options: pChoices,
                  ariaLabel: t('wizard.model.provider'),
                  onChange: (e) => {
                    const nextProvider = e?.target?.value ?? '';
                    setIntakeProvider(nextProvider);
                    setIntakeModel('');
                    resetIntakeEffort(nextProvider, '');
                  },
                })),
                h(LabField, { label: t('wizard.model.model'), hint: intakeProvider && !intakeModel ? t('wizard.model.pickModelHint') : undefined }, h(LabSelect, {
                  value: intakeModel,
                  options: mChoices,
                  ariaLabel: t('wizard.model.model'),
                  onChange: (e) => {
                    const nextModel = e?.target?.value ?? '';
                    setIntakeModel(nextModel);
                    resetIntakeEffort(intakeProvider, nextModel);
                  },
                })),
                h(LabField, { label: t('wizard.model.effort') }, h(LabSelect, { value: intakeEffort, options: eChoices, ariaLabel: t('wizard.model.effort'), onChange: (e) => setIntakeEffort(e?.target?.value ?? '') })),
                (() => {
                  const hasCardText = String(selection.physicalDevicesInput ?? '').trim() !== '' || String(selection.allowedPhysicalDevicesInput ?? '').trim() !== '';
                  const scope = isOnDemandScopeCompatible({
                    executionMode: selection.executionMode,
                    devicePolicy: policySelection?.policy,
                    hasCardText,
                    machines: selection.machines,
                    capabilities,
                  });
                  const odBlocked = !scope.eligible;
                  const displayedGpuMode = odBlocked ? 'node_lifetime' : (intakeGpuModeTouched ? intakeGpuMode : 'on_demand');
                  return h(LabField, { label: t('wizard.gpuMode.label') },
                    h(LabSelect, {
                      value: displayedGpuMode,
                      disabled: odBlocked,
                      ariaLabel: t('wizard.gpuMode.label'),
                      options: [
                        { value: 'on_demand', label: t('wizard.gpuMode.onDemand') },
                        { value: 'node_lifetime', label: t('wizard.gpuMode.nodeLifetime') },
                      ],
                      onChange: (e) => {
                        setIntakeGpuModeTouched(true);
                        setIntakeGpuMode(e?.target?.value === 'on_demand' ? 'on_demand' : 'node_lifetime');
                      },
                    }),
                    h(GpuModeScopeHint, { blocked: odBlocked, reasonKey: scope.reasonKey, t }));
                })(),
                h('label', { className: 'rl-checkbox' }, h('input', { type: 'checkbox', checked: intakeCreateDir, onChange: (e) => setIntakeCreateDir(Boolean(e?.target?.checked)) }), h('span', null, t('wizard.repo.createIfMissing'))),
              );
            })(),
            createError !== '' ? h('p', { className: 'rl-error-text', role: 'alert' }, t('wizard.error') + ': ' + createError) : null,
            h(
              'div',
              { className: 'rl-form-actions' },
              h(LabButton, {
                label: creating ? t('intake.creating') : t('intake.confirm'),
                variant: 'primary',
                disabled: creating || busy || !selectionMatches || missing.length > 0 || intakeId === '',
                onClick: confirm,
              }),
            ),
          ),
        ),
      ),
    ),
  );
}
