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
