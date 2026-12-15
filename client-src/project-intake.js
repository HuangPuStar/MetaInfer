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
  const createdRef = React.useRef(false);
  const [createdPending, setCreatedPending] = React.useState(null);
  const bottomRef = React.useRef(null);

  React.useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const data = await api.command({ type: 'project.intake_start', schema: initialSchema }, undefined, t);
        if (!alive) return;
        const record = asObject(data);
        setIntakeId(firstString(record?.intakeId));
        if (record?.schema && typeof record?.schema === 'object') setSchema(record?.schema);
        setValues(asObject(record?.values));
        setMissing(asArray(record?.missing));
        setMessages(asArray(record?.messages));
        setPhase('ready');
      } catch (startError) {
        if (!alive) return;
        setError(describeError(startError, t));
        setPhase('error');
      }
    })();
    return () => { alive = false; };
  }, [t]);

  React.useEffect(() => {
    const node = bottomRef.current;
    if (node !== null && node !== undefined && typeof node?.scrollIntoView === 'function') {
      try { node?.scrollIntoView({ block: 'end' }); } catch (error) { reportClientFault('intake.scroll', error); }
    }
  }, [messages, busy]);

  const close = () => {
    if (intakeId !== '' && createdRef.current !== true) {
      api.command({ type: 'project.intake_discard', intakeId }, undefined, t).catch(error => reportClientFault('intake.discard', error));
    }
    onClose();
  };

  const send = async () => {
    const message = text.trim();
    if (message === '' || busy || intakeId === '' || creating) return;
    setBusy(true);
    setError('');
    setText('');
    setMessages((previous) => previous.concat([{ role: 'user', text: message, at: Date.now() }]));
    try {
      const data = await api.command({ type: 'project.intake_message', intakeId, text: message }, undefined, t);
      const record = asObject(data);
      if (Array.isArray(record?.messages)) setMessages(asArray(record?.messages));
      setValues(asObject(record?.values));
      setMissing(asArray(record?.missing));
    } catch (sendError) {
      setError(describeError(sendError, t));
    } finally {
      setBusy(false);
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
      const data = await api.command({
        type: 'project.intake_confirm', intakeId, start: true,
        config: { executionMode: selection.executionMode, resourcePools: { gpu: selection.gpuCapacity }, devicePolicy: policySelection.policy,
          ...(policySelection.execution ? { execution: policySelection.execution } : {}) },
        needs: { gpu: selection.nodeGpu, ...(selection.machines ? { machines: selection.machines } : {}) },
      }, undefined, t);
      const record = asObject(data);
      const project = asObject(record?.project);
      const createdId = projectIdOf(project) || firstString(record?.projectId);
      if (createdId === '') {
        setCreateError(t('wizard.error.noProject'));
        setCreating(false);
        return;
      }
      createdRef.current = true;
      if (record.started === false) {
        const wait = record.rootNode?.resourceWait ?? record.resourceWait;
        const reason = firstString(record.startError?.message, record.startError, wait?.reason, wait?.code,
          record.startOutcome?.message, record.startOutcome?.code, t('common.unknown'));
        setCreatedPending({ id: createdId, name: projectNameOf(project) || createdId, reason });
        return;
      }
      onCreated(createdId);
    } catch (confirmError) {
      setCreateError(localizedRepoError(confirmError, t));
      setCreating(false);
    }
  };

  if (createdPending) {
    return h('div', { className: 'rl-overlay-layer rl-overlay-layer-top' },
      h('div', { className: 'rl-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('intake.title') },
        h('div', { className: 'rl-modal-head' }, h('h2', { className: 'rl-modal-title' }, t('intake.pending', { name: createdPending.name }))),
        h('div', { className: 'rl-modal-body' },
          h('p', { role: 'alert', className: 'rl-modal-note', style: { overflowWrap: 'anywhere' } }, createdPending.reason)),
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
