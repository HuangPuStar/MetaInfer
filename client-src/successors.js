/** Catalog-backed model selector: provider/model selects (no free text) + effort. */
function ModelPicker({ model, onChange, modelOptions, modelProviders, disabled, t }) {
  const record = asObject(model);
  const options = asArray(modelOptions);
  const profileId = firstString(record?.profileId);
  const profileOption = profileId === '' ? null : (options.filter((option) => option.id === profileId)[0] || null);
  const provider = firstString(record?.provider) || (profileOption === null ? '' : profileOption.provider);
  const currentModel = firstString(record?.model) || (profileOption === null ? '' : profileOption.model);
  const effortValue = firstString(record?.reasoningEffort);
  const providers = asArray(modelProviders);
  const providerChoices = providerChoicesOf(providers, provider, t);
  const modelChoices = modelChoicesOf(providers, provider, currentModel, t);
  const matchedOption = options.filter((option) => (
    (profileId !== '' && option.id === profileId)
    || (option.provider === provider && option.model === currentModel)
  ))[0] || null;
  const efforts = effortChoicesOf(options, provider, currentModel);
  const effortChoices = efforts.efforts.length > 0
    ? efforts.efforts
    : (matchedOption !== null && matchedOption.efforts.length > 0 ? matchedOption.efforts : []);
  const providerModelCount = providerModelCountOf(providers, provider);
  const modelNeedsFreeEntry = provider !== '' && providerModelCount === 0;
  const datalistId = 'rl-model-list-' + String(provider).replace(/[^a-zA-Z0-9_-]/g, '-');
  const selectedModelAvailable = matchedOption !== null ? matchedOption.available : null;
  const selectedModelReason = matchedOption !== null ? matchedOption.reason : '';
  const emit = (nextProvider, nextModel, nextEffort) => {
    const providerId = firstString(nextProvider);
    if (providerId === '') {
      onChange(null);
      return;
    }
    const modelName = typeof nextModel === 'string' ? nextModel : '';
    const next = { provider: providerId, model: modelName };
    const effort = nextEffort === undefined ? effortValue : nextEffort;
    if (effort !== '') next.reasoningEffort = effort;
    onChange(next);
  };
  const changeProvider = (value) => {
    if (value === '') {
      onChange(null);
      return;
    }
    const models = modelChoicesOf(providers, value, '', t).filter((choice) => choice.value !== '');
    emit(value, models.length > 0 ? models[0].value : '');
  };
  const changeEffort = (value) => {
    if (provider === '') {
      onChange(value === '' ? null : { reasoningEffort: value });
      return;
    }
    emit(provider, currentModel, value);
  };
  const emptyCatalog = providers.length === 0 && provider === '';
  return h(
    'div',
    { className: 'rl-model-picker' },
    h(
      'div',
      { className: 'rl-form-grid' },
      h(LabField, { label: t('ws.model.provider'), hint: t('ws.model.inheritHint') },
        h(LabSelect, {
          value: provider,
          ariaLabel: t('ws.model.provider'),
          disabled: disabled === true || emptyCatalog,
          options: providerChoices,
          onChange: (event) => changeProvider(event?.target.value),
        })),
      h(LabField, { label: t('ws.model.model'), hint: modelNeedsFreeEntry ? t('ws.model.freeHint') : undefined },
        modelNeedsFreeEntry
          ? h('div', { className: 'rl-model-free' },
              h('input', {
                className: 'rl-input',
                type: 'text',
                list: datalistId,
                value: currentModel,
                disabled: disabled === true,
                'aria-label': t('ws.model.model'),
                spellCheck: false,
                onChange: (event) => emit(provider, event?.target.value ?? ''),
              }),
              h('datalist', { id: datalistId }, modelChoices
                .filter((choice) => choice.value !== '')
                .map((choice) => h('option', { key: choice.value, value: choice.value }, choice.label))))
          : h(LabSelect, {
              value: currentModel,
              ariaLabel: t('ws.model.model'),
              disabled: disabled === true || provider === '' || emptyCatalog,
              options: modelChoices,
              onChange: (event) => emit(provider, event?.target.value),
            })),
      h(LabField, { label: t('ws.model.effort') },
        h(LabSelect, {
          value: effortValue,
          ariaLabel: t('ws.model.effort'),
          disabled: disabled === true || provider === '',
          options: [{
            value: '',
            label: efforts.defaultEffort !== ''
              ? t('ws.model.effort.defaultNamed', { effort: efforts.defaultEffort })
              : t('ws.model.effort.inherit'),
          }].concat(
            effortChoices
              .filter((effort) => effort !== '')
              .map((effort) => ({ value: effort, label: effort === efforts.defaultEffort ? effort + ' · ' + t('ws.model.effort.default') : effort })),
          ),
          onChange: (event) => changeEffort(event?.target.value),
        })),
    ),
    emptyCatalog ? h('p', { className: 'rl-hint' }, t('ws.model.catalogEmpty')) : null,
    selectedModelAvailable === false
      ? h('p', { className: 'rl-hint rl-merge-conflicts' }, t('ws.model.unavailable', { reason: selectedModelReason || '' }))
      : null,
  );
}

function SuccessorModal({ project, parent, onClose, onSubmit, modelOptions, modelProviders, t }) {
  const parentId = nodeIdOf(parent);
  const parentTitle = nodeTitleOf(parent, t);
  const cfg = projectConfig(project);
  const parentGpuSummary = nodeEffectiveGpuSummaryOf(parent, project, t);
  const initialParentNeeds = (() => {
    const entries = nodeNeedsEntries(parent).slice();
    const hasGpuEntry = entries.some((entry) => entry?.key === 'gpu');
    const inheritedGpu = nodeCpuOnlyOf(parent)
      ? 0
      : Math.max(numberOr(asObject(parent?.needs).gpu, 0), nodeRequestedGpuOf(parent));
    const maxGpu = gpuLimitOf(project);
    const clampedGpu = maxGpu > 0 ? Math.min(inheritedGpu, maxGpu) : 0;
    const filtered = entries
      .filter((entry) => {
        if (!entry?.key) return false;
        if (entry.key === 'machines') {
          return nodePoolKeys(project).includes('machines') && entry.amount > 1;
        }
        return true;
      })
      .map((entry) => (entry.key === 'gpu' ? { key: 'gpu', amount: clampedGpu } : entry));
    if (!hasGpuEntry && clampedGpu > 0) {
      filtered.unshift({ key: 'gpu', amount: clampedGpu });
    }
    return filtered;
  })();
  const [title, setTitle] = React.useState('');
  const [prompt, setPrompt] = React.useState('');
  const [criteria, setCriteria] = React.useState('');
  const [timebox, setTimebox] = React.useState(String(nodeTimeboxMinutesOf(parent, project)));
  const [needs, setNeeds] = React.useState(
    initialParentNeeds.length > 0
      ? initialParentNeeds.map((entry, index) => ({ id: 'need-' + index, key: entry?.key, value: String(entry?.amount) }))
      : [],
  );
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState('');
  const [model, setModel] = React.useState(null);
  const needSeqRef = React.useRef(needs.length);
  const maxMinutes = Math.min(Math.round(projectMaxTimeoutMinutes(project)),
    executionLimits(projectConfig(project).executionMode, project?.executionModes).minutes);

  const updateNeed = (id, field, value) => {
    setNeeds((previous) => previous.map((need) => (need.id === id ? { ...need, [field]: value } : need)));
  };
  const poolKeys = nodePoolKeys(project);
  const addNeed = () => {
    needSeqRef.current += 1;
    setNeeds((previous) => {
      const used = new Set(previous.map((need) => String(need?.key ?? '').trim()).filter(Boolean));
      const defaultKey = poolKeys.find((k) => !used.has(k)) ?? poolKeys[0];
      if (!defaultKey) return previous;
      return previous.concat([{ id: 'need-' + needSeqRef.current, key: defaultKey, value: defaultKey === 'gpu' ? '0' : defaultKey === 'machines' ? '' : '1' }]);
    });
  };
  const removeNeed = (id) => {
    setNeeds((previous) => previous.filter((need) => need.id !== id));
  };

  const submit = async () => {
    if (submitting) return;
    if (!title.trim()) {
      setError(t('ws.successor.required.title'));
      return;
    }
    if (!prompt.trim()) {
      setError(t('ws.successor.required.prompt'));
      return;
    }
    if (prompt.trim().length < 10) {
      setError(t('ws.successor.required.promptMin'));
      return;
    }
    const minutes = parseInteger(timebox, 0);
    if (minutes < 1 || minutes > maxMinutes) {
      setError(t('ws.inspector.timebox.invalid', { max: maxMinutes }));
      return;
    }
    const { needs: needsMap, error: invalid } = collectNodeNeeds(needs, project, t);
    if (invalid) { setError(invalid); return; }
    const wireNeeds = serializeNeedsForWire(needsMap);
    const modelPayload = modelPayloadOf(model);
    setSubmitting(true);
    setError('');
    const result = await onSubmit({
      type: 'node.successor',
      nodeId: parentId,
      title: title.trim(),
      prompt: prompt.trim(),
      successCriteria: criteria.trim(),
      timeboxMinutes: minutes,
      ...(wireNeeds !== undefined ? { needs: wireNeeds } : {}),
      ...(modelPayload === undefined ? {} : { model: modelPayload }),
    });
    setSubmitting(false);
    if (result !== null && result !== undefined && result?.ok === true) {
      onClose();
    } else {
      setError((result && result?.error) || t('ws.successor.error'));
    }
  };

  return h(
    'div',
    { className: 'rl-overlay-layer rl-overlay-layer-drawer-above' },
    h(
      'div',
      { className: 'rl-modal', role: 'dialog', 'aria-label': t('ws.successor.title', { title: parentTitle }) },
      h(
        'div',
        { className: 'rl-modal-head' },
        h('h2', { className: 'rl-modal-title' }, t('ws.successor.title', { title: parentTitle })),
        h(LabButton, { label: '✕', variant: 'ghost', title: t('ws.successor.close'), onClick: onClose }),
      ),
      h(
        'div',
        { className: 'rl-modal-body' },
        h('p', { className: 'rl-modal-note' }, t('ws.successor.intro')),
        cfg.gpuMode === 'on_demand' && parentGpuSummary.label !== ''
          ? h('p', { className: 'rl-hint' }, t('ws.successor.onDemandHint', { summary: parentGpuSummary.label }))
          : null,
        h(LabField, { label: t('ws.successor.field.title') },
          h(LabInput, {
            value: title,
            placeholder: t('ws.successor.field.titlePlaceholder'),
            ariaLabel: t('ws.successor.field.title'),
            onChange: (event) => {
              setTitle(event?.target.value);
              setError('');
            },
          })),
        h(LabField, { label: t('ws.successor.field.prompt') },
          h(LabTextarea, {
            value: prompt,
            placeholder: t('ws.successor.field.promptPlaceholder'),
            ariaLabel: t('ws.successor.field.prompt'),
            rows: 5,
            onChange: (event) => {
              setPrompt(event?.target.value);
              setError('');
            },
          })),
        h(LabField, { label: t('ws.successor.field.criteria') },
          h(LabTextarea, {
            value: criteria,
            placeholder: t('ws.successor.field.criteriaPlaceholder'),
            ariaLabel: t('ws.successor.field.criteria'),
            rows: 2,
            onChange: (event) => setCriteria(event?.target.value),
          })),
        h(
          'div',
          { className: 'rl-form-grid' },
          h(LabField, { label: t('ws.successor.field.timebox'), hint: t('ws.inspector.timebox.hint', { max: maxMinutes }) },
            h(LabInput, {
              type: 'number',
              value: timebox,
              ariaLabel: t('ws.successor.field.timebox'),
              onChange: (event) => {
                setTimebox(event?.target.value);
                setError('');
              },
            })),
        ),
        h(
          'div',
          { className: 'rl-field' },
          h('span', { className: 'rl-label' }, t('ws.successor.field.needs')),
          h(
            'div',
            { className: 'rl-successor-needs' },
            needs.map((need) =>
              h(
                'div',
                { key: need.id, className: 'rl-need-row' },
                (() => {
                  const values = poolKeys.slice();
                  const current = String(need.key === undefined || need.key === null ? '' : need.key).trim();
                  if (current !== '' && values.indexOf(current) < 0) values.push(current);
                  return h(LabSelect, {
                    value: need.key,
                    ariaLabel: t('ws.successor.needKey'),
                    options: values.map((key) => ({ value: key, label: key === 'machines' ? t('ws.needs.machines') : key })),
                    onChange: (event) => updateNeed(need.id, 'key', event?.target.value),
                  });
                })(),
                h(LabInput, {
                  type: 'number',
                  value: need.value,
                  min: need.key === 'machines' ? 1 : 0, step: 1, max: nodeResourceMax(need.key, project, needs),
                  ariaLabel: t('ws.successor.needValue'),
                  onChange: (event) => updateNeed(need.id, 'value', event?.target.value),
                }),
                h(LabButton, { label: '✕', variant: 'ghost', title: t('ws.successor.removeNeed'), onClick: () => removeNeed(need.id) }),
              )),
          ),
          poolKeys.length === 0
            ? h('p', { className: 'rl-hint' }, t('ws.needs.noPools'))
            : null,
          h('div', { className: 'rl-form-actions' }, h(LabButton, {
            label: t('ws.successor.addNeed'),
            variant: 'ghost',
            disabled: poolKeys.length === 0,
            onClick: addNeed,
          })),
        ),
        h(LabField, { label: t('ws.model.title'), hint: t('ws.model.inheritHint') },
        h(ModelPicker, { model, onChange: setModel, modelOptions, modelProviders, disabled: submitting, t })),
      error ? h('p', { className: 'rl-error-text', role: 'alert' }, t('ws.successor.error') + ': ' + error) : null,
      ),
      h(
        'div',
        { className: 'rl-modal-foot' },
        h('p', { className: 'rl-modal-foot-note' }, t('ws.sealed.successorHint')),
        h(LabButton, { label: t('ws.successor.cancel'), variant: 'ghost', onClick: onClose }),
        h(LabButton, {
          label: submitting ? t('ws.successor.creating') : t('ws.successor.submit'),
          variant: 'primary',
          disabled: submitting,
          onClick: submit,
        }),
      ),
    ),
  );
}
