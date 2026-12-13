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
