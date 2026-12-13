const EXPERT_EDIT_LEVELS = Object.freeze(['branch', 'lead', 'chief']);
const EXPERT_LIFECYCLE_STATES = Object.freeze(['catalog', 'active', 'draining', 'retired']);

function expertLifecycleKey(status) {
  return 'ws.experts.lifecycle.' + (EXPERT_LIFECYCLE_STATES.includes(status) ? status : 'catalog');
}

function expertDecisionKey(type) {
  const known = {
    'expert/created': 'created',
    'expert/deleted': 'deleted',
    'expert/hired': 'hired',
    'expert/invited': 'invited',
    'expert/draining': 'draining',
    'expert/retired': 'retired',
    'expert/updated': 'updated',
    'expert/update_rolled_back': 'rolledBack',
  };
  return known[type] ? 'ws.experts.decision.' + known[type] : '';
}

function expertSlugify(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '');
}

function expertCatalogNames(rows) {
  return asArray(rows).map((row) => firstString(row?.name ?? row?.id ?? row)).filter((name) => name !== '');
}

function expertDraftOf(expert) {
  const model = asObject(expert?.model);
  const budget = asObject(expert?.budget);
  return {
    persona: firstString(expert?.persona),
    provider: firstString(model.provider),
    model: firstString(model.model),
    reasoningEffort: firstString(model.reasoningEffort),
    tools: stringListOf(expert?.tools),
    queriesPerRun: String(numberOr(budget.queriesPerRun, '')),
    tokensPerHour: String(numberOr(budget.tokensPerHour, '')),
    wallClockMs: String(numberOr(budget.wallClockMs, '')),
    childVotesPerHour: String(numberOr(budget.childVotesPerHour, 0)),
    triggers: stringListOf(expert?.triggers),
    mayVeto: expert?.mayVeto === true,
    level: EXPERT_EDIT_LEVELS.includes(expert?.level) ? expert.level : 'branch',
    template: firstString(expert?.template),
    name: firstString(expert?.name),
  };
}

function expertDraftPayload(draft) {
  const tools = stringListOf(draft.tools);
  const model = {
    provider: firstString(draft.provider).trim(),
    model: firstString(draft.model).trim(),
  };
  const effort = firstString(draft.reasoningEffort).trim();
  if (effort !== '') model.reasoningEffort = effort;
  return {
    persona: firstString(draft.persona).trim(),
    model,
    tools,
    budget: {
      queriesPerRun: Number(draft.queriesPerRun),
      tokensPerHour: Number(draft.tokensPerHour),
      wallClockMs: Number(draft.wallClockMs),
      childVotesPerHour: Number(draft.childVotesPerHour),
    },
    triggers: stringListOf(draft.triggers),
    mayVeto: draft.mayVeto === true,
    level: EXPERT_EDIT_LEVELS.includes(draft.level) ? draft.level : 'branch',
  };
}

function expertDraftErrors(draft, t, catalogs = {}) {
  const errors = {};
  const tools = expertCatalogNames(catalogs.tools ?? catalogs.toolCatalog);
  const triggers = expertCatalogNames(catalogs.triggers ?? catalogs.triggerCatalog);
  const levels = asArray(catalogs.levels).length > 0 ? asArray(catalogs.levels) : EXPERT_EDIT_LEVELS;
  if (firstString(draft.persona).trim() === '') errors.persona = t('ws.experts.edit.error.persona');
  if (firstString(draft.provider).trim() === '') errors.model = t('ws.experts.edit.error.model');
  if (firstString(draft.model).trim() === '') errors.model = t('ws.experts.edit.error.model');
  for (const tool of stringListOf(draft.tools)) {
    if (!tools.includes(tool)) errors.tools = t('ws.experts.edit.error.tools');
  }
  const numeric = [
    ['queriesPerRun', 1, 1000],
    ['tokensPerHour', 1, 1_000_000_000],
    ['wallClockMs', 1000, 86_400_000],
    ['childVotesPerHour', 0, 1000],
  ];
  for (const [field, min, max] of numeric) {
    const value = Number(draft[field]);
    if (!Number.isInteger(value) || value < min || value > max) {
      errors.budget = t('ws.experts.edit.error.budget');
    }
  }
  for (const trigger of stringListOf(draft.triggers)) {
    if (!triggers.includes(trigger)) errors.triggers = t('ws.experts.edit.error.triggers');
  }
  if (!levels.includes(draft.level)) errors.level = t('ws.experts.edit.error.level');
  return errors;
}

function expertCreateDraftOf(template) {
  const defaults = asObject(template?.defaults);
  const model = asObject(defaults.model);
  const budget = asObject(defaults.budget);
  return {
    name: '',
    id: '',
    idTouched: false,
    template: firstString(template?.id),
    persona: '',
    provider: firstString(model.provider),
    model: firstString(model.model),
    reasoningEffort: firstString(model.reasoningEffort),
    tools: stringListOf(defaults.tools),
    triggers: stringListOf(defaults.triggers),
    queriesPerRun: String(numberOr(budget.queriesPerRun, 1)),
    tokensPerHour: String(numberOr(budget.tokensPerHour, 1)),
    wallClockMs: String(numberOr(budget.wallClockMs, 1000)),
    childVotesPerHour: String(numberOr(budget.childVotesPerHour, 0)),
    mayVeto: template?.mayVeto === true,
    level: firstString(defaults.level) || firstString(template?.defaultLevel) || 'branch',
  };
}

function expertCreateErrors(draft, t, catalogs = {}) {
  const errors = expertDraftErrors(draft, t, catalogs);
  if (firstString(draft.name).trim() === '') errors.name = t('ws.experts.create.error.name');
  const id = firstString(draft.id);
  if (!/^custom:[a-z0-9-]{2,32}$/.test(id)) errors.id = t('ws.experts.create.error.id');
  if (firstString(draft.template) === '') errors.template = t('ws.experts.create.error.template');
  return errors;
}

function expertTriggerText(expert) {
  return stringListOf(expert?.triggers).join(', ');
}

function expertDraftDiff(draft, expert, t) {
  const before = expertDraftOf(expert);
  const after = draft;
  const rows = [];
  const add = (field, label, left, right) => {
    if (JSON.stringify(left) !== JSON.stringify(right)) rows.push({ field, label, before: left, after: right });
  };
  add('persona', t('ws.experts.field.persona'), firstString(before.persona), firstString(after.persona));
  add('model', t('ws.experts.field.model'), before.provider + '/' + before.model, after.provider + '/' + after.model);
  add('reasoningEffort', t('ws.model.effort'), firstString(before.reasoningEffort), firstString(after.reasoningEffort));
  add('tools', t('ws.experts.field.tools'), stringListOf(before.tools).join(', '), stringListOf(after.tools).join(', '));
  add('queriesPerRun', t('ws.experts.field.queries'), String(before.queriesPerRun), String(after.queriesPerRun));
  add('tokensPerHour', t('ws.experts.field.tokens'), String(before.tokensPerHour), String(after.tokensPerHour));
  add('wallClockMs', t('ws.experts.field.wallClock'), String(before.wallClockMs), String(after.wallClockMs));
  add('childVotesPerHour', t('ws.experts.field.childVotes'), String(before.childVotesPerHour), String(after.childVotesPerHour));
  add('triggers', t('ws.experts.field.triggers'), before.triggers.join(', '), after.triggers.join(', '));
  add('mayVeto', t('ws.experts.field.mayVeto'), String(before.mayVeto), String(after.mayVeto));
  add('level', t('ws.experts.field.level'), before.level, after.level);
  return rows;
}

/** First-class expert page: roster, lifecycle, metrics, edit/diff/rollback. */
function ExpertsTab({ projectId, t }) {
  const [snapshot, setSnapshot] = React.useState({
    loading: true, experts: [], catalog: [], custom: [], curator: null, error: '',
    toolCatalog: [], triggerCatalog: [], templates: [], levels: ['branch', 'lead', 'chief'],
    models: { options: [], providers: [], allowlist: [] }, modelError: '',
  });
  const [action, setAction] = React.useState('');
  const [notice, setNotice] = React.useState('');
  const [error, setError] = React.useState('');
  const [editingId, setEditingId] = React.useState('');
  const [draft, setDraft] = React.useState(null);
  const [reason, setReason] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const [inviteTtl, setInviteTtl] = React.useState('24');
  const [creating, setCreating] = React.useState(false);
  const [createDraft, setCreateDraft] = React.useState(null);
  const [createSaving, setCreateSaving] = React.useState(false);

  const load = React.useCallback(async (signal) => {
    setSnapshot((previous) => ({ ...previous, loading: previous.experts.length === 0, error: '' }));
    const [expertsResult, modelsResult] = await Promise.allSettled([
      api.fetchExperts(projectId, signal, t),
      api.fetchModels(projectId, signal, t),
    ]);
    if (signal?.aborted) return;
    if (expertsResult.status === 'rejected') {
      if (!isAbortError(expertsResult.reason)) {
        const parts = formatClientErrorParts(expertsResult.reason, t);
        setSnapshot((previous) => ({ ...previous, loading: false, error: parts.headline, errorDiag: parts.diagnostic }));
      }
      return;
    }
    const data = asObject(expertsResult.value);
    const experts = asArray(data.experts);
    const models = modelsResult.status === 'fulfilled'
      ? normalizeModelCatalog(modelsResult.value)
      : { options: [], providers: [], allowlist: [] };
    setSnapshot({
      loading: false,
      experts,
      catalog: asArray(data.catalog).length > 0 ? asArray(data.catalog) : experts.filter((expert) => expert?.custom !== true),
      custom: asArray(data.custom).length > 0 ? asArray(data.custom) : experts.filter((expert) => expert?.custom === true),
      curator: data.curator ?? null,
      error: '',
      errorDiag: '',
      toolCatalog: asArray(data.toolCatalog),
      triggerCatalog: asArray(data.triggerCatalog),
      templates: asArray(data.templates),
      levels: asArray(data.levels).length > 0 ? asArray(data.levels) : ['branch', 'lead', 'chief'],
      models,
      modelError: modelsResult.status === 'rejected' ? describeError(modelsResult.reason, t) || t('ws.model.error') : '',
    });
  }, [projectId, t]);

  React.useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const runLifecycle = async (type, expertId, extra = {}) => {
    if (action !== '') return;
    setAction(type + ':' + expertId);
    setNotice('');
    setError('');
    try {
      await api.command({ type, projectId, expertId, ...extra }, undefined, t);
      await load(undefined);
      setNotice(t(type === 'expert_hire' ? 'ws.experts.hired'
        : type === 'expert_invite' ? 'ws.experts.invited'
          : type === 'expert_drain' ? 'ws.experts.draining' : 'ws.experts.fired', { id: expertId }));
    } catch (reasonValue) {
      if (!isAbortError(reasonValue)) setError(describeError(reasonValue, t) || t('ws.experts.actionError'));
    } finally {
      setAction('');
    }
  };

  const removeExpert = async (expertId) => {
    if (action !== '') return;
    setAction('delete:' + expertId);
    setNotice('');
    setError('');
    try {
      await api.command({ type: 'expert_delete', projectId, expertId }, undefined, t);
      await load(undefined);
      setNotice(t('ws.experts.deleted', { id: expertId }));
    } catch (reasonValue) {
      if (!isAbortError(reasonValue)) setError(describeError(reasonValue, t) || t('ws.experts.deleteError'));
    } finally {
      setAction('');
    }
  };

  const openEditor = (expert) => {
    setEditingId(firstString(expert?.id));
    setDraft(expertDraftOf(expert));
    setReason('');
    setError('');
    setNotice('');
    setCreating(false);
  };
  const closeEditor = () => {
    setEditingId('');
    setDraft(null);
    setReason('');
  };
  const catalogs = {
    tools: snapshot.toolCatalog,
    triggers: snapshot.triggerCatalog,
    levels: snapshot.levels,
  };
  const errors = draft === null ? {} : expertDraftErrors(draft, t, catalogs);
  const editingExpert = editingId === '' ? null : snapshot.experts.find((expert) => firstString(expert?.id) === editingId) ?? null;
  const diff = draft === null || editingExpert === null ? [] : expertDraftDiff(draft, editingExpert, t);

  const save = async () => {
    if (draft === null || editingExpert === null || saving) return;
    if (Object.keys(errors).length > 0) return;
    setSaving(true);
    setError('');
    try {
      const data = await api.command({
        type: 'expert_update',
        projectId,
        expertId: editingId,
        expert: expertDraftPayload(draft),
        reason: reason.trim(),
      }, undefined, t);
      await load(undefined);
      const seq = asObject(asObject(data).event).seq;
      setNotice(t('ws.experts.edit.saved', { id: editingId, seq: seq ?? '—' }));
      closeEditor();
    } catch (reasonValue) {
      if (!isAbortError(reasonValue)) setError(describeError(reasonValue, t) || t('ws.experts.edit.error.save'));
    } finally {
      setSaving(false);
    }
  };

  const rollback = async (expertId, seq) => {
    if (action !== '') return;
    setAction('rollback:' + expertId + ':' + seq);
    setNotice('');
    setError('');
    try {
      await api.command({ type: 'expert_rollback', projectId, expertId, eventSeq: seq, reason: reason.trim() }, undefined, t);
      await load(undefined);
      setNotice(t('ws.experts.edit.rolledBack', { id: expertId, seq }));
    } catch (reasonValue) {
      if (!isAbortError(reasonValue)) setError(describeError(reasonValue, t) || t('ws.experts.edit.error.rollback'));
    } finally {
      setAction('');
    }
  };

  const openCreate = () => {
    const template = asArray(snapshot.templates)[0] ?? null;
    if (template === null) {
      setError(t('ws.experts.create.error.template'));
      return;
    }
    setCreating(true);
    setCreateDraft(expertCreateDraftOf(template));
    setEditingId('');
    setDraft(null);
    setError('');
    setNotice('');
  };
  const closeCreate = () => {
    setCreating(false);
    setCreateDraft(null);
  };
  const setCreateField = (field, value) => {
    setCreateDraft((previous) => (previous === null ? previous : { ...previous, [field]: value }));
  };
  const setCreateName = (value) => {
    setCreateDraft((previous) => {
      if (previous === null) return previous;
      const next = { ...previous, name: value };
      if (previous.idTouched !== true) {
        const slug = expertSlugify(value);
        next.id = slug.length >= 2 ? 'custom:' + slug : '';
      }
      return next;
    });
  };
  const chooseCreateTemplate = (templateId) => {
    const template = asArray(snapshot.templates).find((row) => firstString(row?.id) === templateId) ?? null;
    if (template === null) return;
    const defaults = expertCreateDraftOf(template);
    setCreateDraft((previous) => ({
      ...defaults,
      name: firstString(previous?.name),
      id: firstString(previous?.id),
      idTouched: previous?.idTouched === true,
      persona: firstString(previous?.persona),
    }));
  };
  const createErrors = createDraft === null ? {} : expertCreateErrors(createDraft, t, catalogs);
  const createTemplate = createDraft === null
    ? null
    : asArray(snapshot.templates).find((row) => firstString(row?.id) === firstString(createDraft.template)) ?? null;

  const submitCreate = async () => {
    if (createDraft === null || createSaving) return;
    if (Object.keys(createErrors).length > 0) return;
    setCreateSaving(true);
    setError('');
    try {
      const payload = expertDraftPayload(createDraft);
      await api.command({
        type: 'expert_create',
        projectId,
        expert: {
          name: firstString(createDraft.name).trim(),
          id: firstString(createDraft.id),
          template: firstString(createDraft.template),
          ...payload,
        },
      }, undefined, t);
      await load(undefined);
      setNotice(t('ws.experts.create.created', { id: firstString(createDraft.id) }));
      closeCreate();
    } catch (reasonValue) {
      if (!isAbortError(reasonValue)) setError(describeError(reasonValue, t) || t('ws.experts.create.error.save'));
    } finally {
      setCreateSaving(false);
    }
  };

  const hired = snapshot.experts.filter((expert) => firstString(expert?.lifecycle?.status) !== 'catalog');
  const active = snapshot.experts.filter((expert) => expert?.lifecycle?.status === 'active');
  const ttl = Math.max(1, Math.min(168, Math.trunc(Number(inviteTtl) || 24)));
  const field = (labelKey, child, hint) => h(LabField, { label: t(labelKey), hint: hint ?? undefined }, child);

  const toolsEditor = (value, setValue) => h('div', { className: 'rl-expert-tools' }, asArray(snapshot.toolCatalog).map((tool) => {
    const name = firstString(tool?.name);
    return h('label', { key: name, className: 'rl-expert-check' },
      h('input', {
        type: 'checkbox',
        value: name,
        'aria-label': name,
        checked: stringListOf(value).includes(name),
        onChange: (event) => setValue(event?.target.checked === true
          ? [...stringListOf(value), name]
          : stringListOf(value).filter((row) => row !== name)),
      }),
      h('span', { className: 'rl-expert-check-copy' },
        h('span', { className: 'rl-mono' }, name),
        h('span', { className: 'rl-hint' }, firstString(tool?.description))));
  }));

  const triggersEditor = (value, setValue) => h('div', { className: 'rl-expert-triggers', 'data-testid': 'expert-trigger-options' }, asArray(snapshot.triggerCatalog).map((trigger) => {
    const name = firstString(trigger?.name);
    return h('label', { key: name, className: 'rl-expert-check' },
      h('input', {
        type: 'checkbox',
        value: name,
        'aria-label': name,
        checked: stringListOf(value).includes(name),
        onChange: (event) => setValue(event?.target.checked === true
          ? [...stringListOf(value), name]
          : stringListOf(value).filter((row) => row !== name)),
      }),
      h('span', { className: 'rl-expert-check-copy' },
        h('span', { className: 'rl-mono' }, name),
        h('span', { className: 'rl-hint' }, firstString(trigger?.description))));
  }));

  const modelEditor = (value, setValue) => h(ModelPicker, {
    model: {
      provider: firstString(value.provider),
      model: firstString(value.model),
      reasoningEffort: firstString(value.reasoningEffort),
    },
    modelOptions: snapshot.models.options,
    modelProviders: snapshot.models.providers,
    disabled: saving || createSaving,
    t,
    onChange: (next) => {
      const model = asObject(next);
      setValue({
        ...value,
        provider: firstString(model.provider),
        model: firstString(model.model),
        reasoningEffort: firstString(model.reasoningEffort),
      });
    },
  });

  const budgetEditor = (value, setValue) => h('div', { className: 'rl-expert-budget-grid' },
    h(LabField, { label: t('ws.experts.field.queries'), hint: t('ws.experts.budget.queriesHint') },
      h(LabInput, { type: 'number', min: 1, max: 1000, step: 1, value: value.queriesPerRun, ariaLabel: t('ws.experts.field.queries'), onChange: (event) => setValue({ ...value, queriesPerRun: event?.target.value ?? '' }) })),
    h(LabField, { label: t('ws.experts.field.tokens'), hint: t('ws.experts.budget.tokensHint') },
      h(LabInput, { type: 'number', min: 1, max: 1_000_000_000, step: 1, value: value.tokensPerHour, ariaLabel: t('ws.experts.field.tokens'), onChange: (event) => setValue({ ...value, tokensPerHour: event?.target.value ?? '' }) })),
    h(LabField, { label: t('ws.experts.field.wallClock'), hint: t('ws.experts.budget.wallClockHint') },
      h(LabInput, { type: 'number', min: 1000, max: 86_400_000, step: 1000, value: value.wallClockMs, ariaLabel: t('ws.experts.field.wallClock'), onChange: (event) => setValue({ ...value, wallClockMs: event?.target.value ?? '' }) })),
    h(LabField, { label: t('ws.experts.field.childVotes'), hint: t('ws.experts.budget.childVotesHint') },
      h(LabInput, { type: 'number', min: 0, max: 1000, step: 1, value: value.childVotesPerHour, ariaLabel: t('ws.experts.field.childVotes'), onChange: (event) => setValue({ ...value, childVotesPerHour: event?.target.value ?? '' }) })));

  const createForm = !creating || createDraft === null ? null : h(
    'section',
    { className: 'rl-expert-editor rl-expert-create', 'data-testid': 'expert-create-form', role: 'region', 'aria-label': t('ws.experts.create.title') },
    h('div', { className: 'rl-expert-editor-head' },
      h('h3', { className: 'rl-card-title' }, t('ws.experts.create.title')),
      h('span', { className: 'rl-chip' }, t('ws.experts.create.projectOnly')),
      h('span', { className: 'rl-chip' }, t('ws.experts.library.noExecute'))),
    h('p', { className: 'rl-hint' }, t('ws.experts.create.hint')),
    h('div', { className: 'rl-expert-editor-grid' },
      field('ws.experts.create.template', h(LabSelect, {
        value: createDraft.template,
        ariaLabel: t('ws.experts.create.template'),
        options: asArray(snapshot.templates).map((template) => ({
          value: firstString(template?.id),
          label: t('ws.experts.template.' + firstString(template?.id)),
        })),
        onChange: (event) => chooseCreateTemplate(event?.target.value),
      }), t('ws.experts.create.templateHint')),
      field('ws.experts.create.name', h(LabInput, {
        value: createDraft.name,
        ariaLabel: t('ws.experts.create.name'),
        placeholder: t('ws.experts.create.namePlaceholder'),
        onChange: (event) => setCreateName(event?.target.value ?? ''),
      })),
      field('ws.experts.create.id', h(LabInput, {
        value: createDraft.id,
        ariaLabel: t('ws.experts.create.id'),
        placeholder: 'custom:delta',
        onChange: (event) => setCreateDraft({ ...createDraft, id: event?.target.value ?? '', idTouched: true }),
      }), t('ws.experts.create.idHint')),
      field('ws.experts.field.persona', h(LabTextarea, {
        value: createDraft.persona,
        rows: 3,
        ariaLabel: t('ws.experts.field.persona'),
        placeholder: t('ws.experts.create.personaPlaceholder'),
        onChange: (event) => setCreateField('persona', event?.target.value ?? ''),
      })),
      field('ws.experts.field.model', modelEditor(createDraft, setCreateDraft)),
      field('ws.experts.field.tools', toolsEditor(createDraft.tools, (tools) => setCreateField('tools', tools))),
      field('ws.experts.field.triggers', triggersEditor(createDraft.triggers, (triggers) => setCreateField('triggers', triggers))),
      field('ws.experts.field.level', h(LabSelect, {
        value: createDraft.level,
        ariaLabel: t('ws.experts.field.level'),
        options: snapshot.levels.map((level) => ({ value: level, label: t('ws.experts.level.' + level) })),
        onChange: (event) => setCreateField('level', event?.target.value),
      })),
      field('ws.experts.field.budget', budgetEditor(createDraft, setCreateDraft)),
    ),
    h('p', { className: 'rl-hint' }, t('ws.experts.create.templateLocked', {
      mayCreate: createTemplate?.mayCreate === true ? t('common.yes') : t('common.no'),
      mayVeto: createTemplate?.mayVeto === true ? t('common.yes') : t('common.no'),
    })),
    h('p', { className: 'rl-hint', 'data-testid': 'expert-create-may-execute-readonly' }, t('ws.experts.edit.readonly')),
    Object.keys(createErrors).length > 0
      ? h('div', { className: 'rl-expert-errors', role: 'alert', 'data-testid': 'expert-create-errors' }, Object.values(createErrors).map((message, index) => h('p', { key: index, className: 'rl-error-text' }, message)))
      : null,
    h('div', { className: 'rl-form-actions' },
      h(LabButton, { label: t('ws.experts.create.cancel'), variant: 'ghost', disabled: createSaving, onClick: closeCreate }),
      h(LabButton, {
        label: createSaving ? t('ws.experts.create.saving') : t('ws.experts.create.submit'),
        variant: 'primary',
        disabled: createSaving || Object.keys(createErrors).length > 0,
        onClick: () => void submitCreate(),
      })),
  );

  const editor = editingExpert === null || draft === null ? null : h(
    'section',
    { className: 'rl-expert-editor', 'data-testid': 'expert-editor', role: 'region', 'aria-label': t('ws.experts.edit.title') },
    h('div', { className: 'rl-expert-editor-head' },
      h('h3', { className: 'rl-card-title' }, t('ws.experts.edit.title') + ' · ' + editingId),
      h('span', { className: 'rl-chip' }, editingExpert.custom === true ? t('ws.experts.create.custom') : t('ws.experts.edit.projectOverride')),
      h('span', { className: 'rl-chip' }, t('ws.experts.library.noExecute'))),
    h('p', { className: 'rl-hint' }, t('ws.experts.edit.hint')),
    h('div', { className: 'rl-expert-editor-grid' },
      editingExpert.custom === true
        ? field('ws.experts.create.template', h(LabSelect, {
            value: firstString(editingExpert.template),
            disabled: true,
            ariaLabel: t('ws.experts.create.template'),
            options: asArray(snapshot.templates).map((template) => ({
              value: firstString(template?.id),
              label: t('ws.experts.template.' + firstString(template?.id)),
            })),
            onChange: () => {},
          }), t('ws.experts.create.templateLockedWhenEditing'))
        : null,
      field('ws.experts.field.persona', h(LabTextarea, {
        value: draft.persona,
        rows: 3,
        ariaLabel: t('ws.experts.field.persona'),
        onChange: (event) => setDraft({ ...draft, persona: event?.target.value ?? '' }),
      })),
      field('ws.experts.field.model', modelEditor(draft, setDraft)),
      field('ws.experts.field.tools', toolsEditor(draft.tools, (tools) => setDraft({ ...draft, tools }))),
      field('ws.experts.field.budget', budgetEditor(draft, setDraft)),
      field('ws.experts.field.triggers', triggersEditor(draft.triggers, (triggers) => setDraft({ ...draft, triggers }))),
      field('ws.experts.field.level', h(LabSelect, {
        value: draft.level,
        ariaLabel: t('ws.experts.field.level'),
        options: snapshot.levels.map((level) => ({ value: level, label: t('ws.experts.level.' + level) })),
        onChange: (event) => setDraft({ ...draft, level: event?.target.value }),
      })),
      editingExpert.custom === true
        ? field('ws.experts.field.mayVeto', h('span', { className: 'rl-chip' }, t('ws.experts.create.capabilityLocked', {
            value: draft.mayVeto === true ? t('common.yes') : t('common.no'),
          })))
        : field('ws.experts.field.mayVeto', h('label', { className: 'rl-expert-check' },
            h('input', { type: 'checkbox', checked: draft.mayVeto, onChange: (event) => setDraft({ ...draft, mayVeto: event?.target.checked === true }) }),
            h('span', null, t('ws.experts.field.mayVetoHint')))),
      field('ws.experts.edit.reason', h(LabInput, {
        value: reason,
        placeholder: t('ws.experts.edit.reasonHint'),
        ariaLabel: t('ws.experts.edit.reason'),
        onChange: (event) => setReason(event?.target.value ?? ''),
      })),
    ),
    h('p', { className: 'rl-hint', 'data-testid': 'expert-may-execute-readonly' }, t('ws.experts.edit.readonly')),
    Object.keys(errors).length > 0
      ? h('div', { className: 'rl-expert-errors', role: 'alert', 'data-testid': 'expert-editor-errors' }, Object.values(errors).map((message, index) => h('p', { key: index, className: 'rl-error-text' }, message)))
      : null,
    h('div', { className: 'rl-expert-diff', 'data-testid': 'expert-editor-diff' },
      h('h4', { className: 'rl-card-title' }, t('ws.experts.edit.diff')),
      diff.length === 0
        ? h('p', { className: 'rl-hint' }, t('ws.experts.edit.noChanges'))
        : h('div', { className: 'rl-expert-diff-table' }, diff.map((row) => h('div', { key: row.field, className: 'rl-expert-diff-row' },
          h('span', { className: 'rl-expert-diff-label' }, row.label),
          h('span', { className: 'rl-expert-diff-before' }, row.before === '' ? '—' : row.before),
          h('span', { className: 'rl-expert-diff-arrow', 'aria-hidden': true }, '→'),
          h('span', { className: 'rl-expert-diff-after' }, row.after === '' ? '—' : row.after))))),
    h('div', { className: 'rl-form-actions' },
      h(LabButton, { label: t('ws.experts.edit.cancel'), variant: 'ghost', disabled: saving, onClick: closeEditor }),
      h(LabButton, {
        label: saving ? t('ws.experts.edit.saving') : t('ws.experts.edit.save'),
        variant: 'primary',
        disabled: saving || Object.keys(errors).length > 0 || diff.length === 0,
        onClick: () => void save(),
      })),
  );

  const emptyGuidance = !snapshot.loading && snapshot.error === '' && hired.length === 0
    ? h('section', { className: 'rl-expert-empty', 'data-testid': 'experts-empty-state' },
        h('h2', { className: 'rl-tab-empty-title' }, t('ws.experts.empty.title')),
        h('p', { className: 'rl-hint' }, t('ws.experts.empty.body')),
        h('p', { className: 'rl-hint' }, t('ws.experts.empty.next')))
    : null;

  const cards = snapshot.experts.map((expert) => {
    const id = firstString(expert?.id);
    const status = firstString(expert?.lifecycle?.status) || 'catalog';
    const isEditing = editingId === id;
    const budgetUsage = asObject(expert?.budgetUsage);
    const decisions = asArray(expert?.recentDecisions);
    return h('article', { key: id, className: 'rl-expert-card' + (isEditing ? ' rl-expert-card-editing' : ''), 'data-testid': 'expert-card', 'data-expert-id': id },
      h('div', { className: 'rl-expert-card-head' },
        h('div', { className: 'rl-expert-card-title' },
          h('strong', { className: 'rl-expert-id rl-mono' }, expert?.custom === true && firstString(expert?.name) !== '' ? firstString(expert.name) + ' · ' + id : id),
          expert?.custom === true ? h('span', { className: 'rl-chip' }, t('ws.experts.template.' + firstString(expert?.template))) : null,
          h('span', { className: 'rl-chip rl-chip-lifecycle rl-chip-lifecycle-' + status }, t(expertLifecycleKey(status))),
          expert?.temporary === true || expert?.roster?.temporary === true ? h('span', { className: 'rl-chip' }, t('ws.experts.temporary')) : null),
        h('div', { className: 'rl-expert-card-actions' },
          status === 'catalog' || status === 'retired'
            ? h(LabButton, { label: action === 'expert_hire:' + id ? '…' : t('ws.experts.hire'), variant: 'ghost', disabled: action !== '', onClick: () => void runLifecycle('expert_hire', id) })
            : null,
          status === 'active'
            ? h(LabButton, { label: action === 'expert_drain:' + id ? '…' : t('ws.experts.drain'), variant: 'ghost', disabled: action !== '', onClick: () => void runLifecycle('expert_drain', id) })
            : null,
          status === 'draining'
            ? h(LabButton, { label: action === 'expert_fire:' + id ? '…' : t('ws.experts.fire'), variant: 'ghost', disabled: action !== '', onClick: () => void runLifecycle('expert_fire', id) })
            : null,
          status === 'catalog' || status === 'retired'
            ? h(LabButton, { label: t('ws.experts.invite'), variant: 'ghost', disabled: action !== '', onClick: () => void runLifecycle('expert_invite', id, { ttlHours: ttl }) })
            : null,
          h(LabButton, { label: t('ws.experts.edit.open'), variant: isEditing ? 'primary' : 'ghost', disabled: action !== '' || saving, onClick: () => (isEditing ? closeEditor() : openEditor(expert)) }),
          expert?.custom === true
            ? h(LabButton, { label: action === 'delete:' + id ? '…' : t('ws.experts.delete'), variant: 'ghost', disabled: action !== '', onClick: () => void removeExpert(id) })
            : null)),
      h('p', { className: 'rl-hint' }, firstString(expert?.persona)),
      h('div', { className: 'rl-expert-meta' },
        h('span', { className: 'rl-chip rl-chip-mono' }, t('ws.experts.providerModel', { provider: firstString(expert?.model?.provider) || '—', model: firstString(expert?.model?.model) || '—' })),
        h('span', { className: 'rl-chip' }, t('ws.experts.lens', { lens: firstString(expert?.lens) || '—' })),
        h('span', { className: 'rl-chip' }, t('ws.experts.level', { level: t('ws.experts.level.' + (firstString(expert?.level) || 'branch')) }))),
      h('div', { className: 'rl-expert-metrics' },
        h('span', null, t('ws.experts.library.metrics', { proposals: numberOr(expert?.metrics?.proposals, 0), completed: numberOr(expert?.metrics?.completed, 0) })),
        h('span', null, t('ws.experts.budgetUsage', {
          queries: numberOr(budgetUsage.queryWindow?.maxPerRun, 0),
          queriesLimit: numberOr(budgetUsage.queryWindow?.limit, 0),
          tokens: numberOr(budgetUsage.tokenWindow?.lastHourTokens, 0),
          tokensLimit: numberOr(budgetUsage.tokenWindow?.limit, 0),
        }))),
      status === 'active'
        ? h('p', { className: 'rl-hint rl-expert-drain-hint', 'data-testid': 'expert-drain-hint' }, t('ws.experts.drainHint'))
        : null,
      h('div', { className: 'rl-expert-flags' },
        expert?.override !== null && expert?.override !== undefined ? h('span', { className: 'rl-chip' }, t('ws.experts.overridden', { count: asArray(expert?.overriddenFields).length })) : null,
        h('span', { className: 'rl-chip' }, t('ws.experts.library.noExecute')),
        h('span', { className: 'rl-chip rl-mono' }, t('ws.experts.toolsChip', { tools: stringListOf(expert?.tools).join(', ') || '—' })),
        h('span', { className: 'rl-chip rl-mono' }, t('ws.experts.triggersChip', { triggers: expertTriggerText(expert) || '—' })),
        expert?.roster?.expiresAt ? h('span', { className: 'rl-chip' }, t('ws.experts.expiresAt', { at: formatDateTime(expert.roster.expiresAt, t) })) : null),
      decisions.length === 0
        ? null
        : h('div', { className: 'rl-expert-decisions' },
            h('h4', { className: 'rl-expert-decisions-title' }, t('ws.experts.decisions')),
            decisions.map((decision) => h('div', {
              key: String(decision?.seq ?? '') + ':' + firstString(decision?.type),
              className: 'rl-expert-decision',
            },
              h('span', { className: 'rl-mono' }, '#' + numberOr(decision?.seq, 0)),
              h('span', null, expertDecisionKey(firstString(decision?.type)) ? t(expertDecisionKey(firstString(decision?.type))) : firstString(decision?.type)),
              h('span', { className: 'rl-hint' }, asArray(decision?.changedFields).join(', ')),
              decision?.type === 'expert/updated'
                ? h(LabButton, { label: t('ws.experts.edit.rollback'), variant: 'ghost', disabled: action !== '', onClick: () => void rollback(id, decision.seq) })
                : null,
            ))),
      editor !== null && isEditing ? editor : null,
    );
  });

  return h(
    'section',
    { className: 'rl-experts-page', 'data-testid': 'experts-tab' },
    h('header', { className: 'rl-experts-head' },
      h('div', null,
        h('h2', { className: 'rl-page-title' }, t('ws.experts.title')),
        h('p', { className: 'rl-page-subtitle' }, t('ws.experts.hint'))),
      h('div', { className: 'rl-experts-stats' },
        h('span', { className: 'rl-chip' }, t('ws.experts.stats.catalog', { count: snapshot.catalog.length })),
        h('span', { className: 'rl-chip' }, t('ws.experts.stats.custom', { count: snapshot.custom.length })),
        h('span', { className: 'rl-chip' }, t('ws.experts.stats.active', { count: active.length })),
        h('label', { className: 'rl-expert-ttl' }, t('ws.experts.inviteTtl'),
          h(LabInput, { type: 'number', min: 1, max: 168, value: inviteTtl, ariaLabel: t('ws.experts.inviteTtl'), onChange: (event) => setInviteTtl(event?.target.value ?? '') })),
        h(LabButton, { label: t('ws.experts.create.open'), variant: 'primary', disabled: snapshot.loading || creating, onClick: openCreate }),
        h(LabButton, { label: snapshot.loading ? t('common.loading') : t('ws.experts.refresh'), variant: 'ghost', disabled: snapshot.loading, onClick: () => void load(undefined) }))),
    snapshot.error !== '' ? h(LabErrorAlert, { headline: snapshot.error, diagnostic: snapshot.errorDiag, t }) : null,
    snapshot.modelError !== '' ? h('p', { className: 'rl-hint', role: 'status' }, snapshot.modelError) : null,
    error !== '' ? h('p', { className: 'rl-error-text', role: 'alert' }, error) : null,
    notice !== '' ? h('p', { className: 'rl-hint', role: 'status' }, notice) : null,
    h('p', { className: 'rl-hint' }, t('ws.experts.drainHint')),
    snapshot.curator !== null ? h('p', { className: 'rl-hint' }, t('ws.experts.curator', { status: firstString(asObject(snapshot.curator).status) || 'unknown' })) : null,
    createForm,
    emptyGuidance,
    snapshot.loading && snapshot.experts.length === 0
      ? h('p', { className: 'rl-hint' }, t('common.loading'))
      : h('div', { className: 'rl-expert-list' }, cards),
  );
}
