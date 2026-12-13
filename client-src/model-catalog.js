function projectModelOptionsOf(project) {
  return asArray(projectConfig(project).modelOptions).filter((entry) => entry !== null && typeof entry === 'object');
}
function projectRoutingOf(project) {
  const routing = asObject(projectConfig(project).routing);
  return {
    advisorMaySelectModels: routing.advisorMaySelectModels === true,
    autoUpgrade: routing.autoUpgrade === true,
    maxAttempts: Math.max(1, Math.min(20, Math.round(numberOr(routing.maxAttempts, 2)))),
  };
}
function projectAutoMaxCostUsd(project) {
  return Math.max(0, numberOr(configAutoOf(project).maxCostUsd, 0));
}
function nodeModelOf(node) {
  const model = asObject(node).model;
  return model !== null && typeof model === 'object' && Object.keys(model).length > 0 ? model : null;
}
function nodeModelResolvedOf(node) {
  const resolved = asObject(node).modelResolved;
  if (resolved !== null && typeof resolved === 'object' && Object.keys(resolved).length > 0) return resolved;
  return nodeModelOf(node);
}
function modelLabelOf(model) {
  const record = asObject(model);
  const name = firstString(record?.model, record?.provider, record?.profileId);
  if (name === '') return '';
  const effort = firstString(record?.reasoningEffort);
  return effort === '' ? name : name + '·' + effort;
}
function nodeModelLabelOf(node) {
  return modelLabelOf(nodeModelResolvedOf(node));
}
function modelSourceLabelKeyOf(source) {
  const value = firstString(source);
  const known = ['user', 'advisor', 'escalation', 'project-role', 'project-default', 'default'];
  return known.indexOf(value) >= 0 ? 'ws.model.source.' + value : 'ws.model.source.default';
}
function nodeAttemptsOf(node) {
  return asArray(asObject(node).attempts).filter((attempt) => attempt !== null && typeof attempt === 'object');
}
function nodeCostUsdOf(node) {
  return finiteNumber(asObject(node).costUsd);
}
function nodeCostPricedOf(node) {
  return asObject(node).costPriced === true;
}
function nodeLeaseOf(node) {
  const lease = asObject(node).lease;
  return lease !== null && typeof lease === 'object' && Object.keys(lease).length > 0 ? lease : null;
}
function nodeResourceWaitOf(node) {
  const wait = asObject(node).resourceWait;
  return wait !== null && typeof wait === 'object' && Object.keys(wait).length > 0 ? wait : null;
}
function attemptDurationTextOf(attempt) {
  const record = asObject(attempt);
  const startedAt = finiteNumber(record?.startedAt);
  if (startedAt === null) return '';
  const endedAt = finiteNumber(record?.endedAt);
  return formatDurationBetween(startedAt, endedAt === null ? null : endedAt);
}
function formatUsdAmount(value) {
  const amount = finiteNumber(value);
  if (amount === null) return '';
  if (amount <= 0) return '$0';
  if (amount < 0.01) return '$' + amount.toFixed(4);
  return '$' + amount.toFixed(2);
}
function providerChoicesOf(providers, currentProvider, t) {
  const choices = [{ value: '', label: t('ws.model.inherit') }];
  const seen = new Set();
  for (const provider of asArray(providers)) {
    const id = firstString(provider.id);
    if (id === '' || seen.has(id)) continue;
    seen.add(id);
    choices.push({ value: id, label: firstString(provider.name) || id });
  }
  const current = firstString(currentProvider);
  if (current !== '' && !seen.has(current)) choices.push({ value: current, label: current });
  return choices;
}
function providerModelCountOf(providers, provider) {
  const providerId = firstString(provider);
  const match = asArray(providers).filter((entry) => firstString(entry?.id) === providerId)[0] || null;
  return match === null ? 0 : asArray(match.models).filter((model) => firstString(model.id) !== '').length;
}
function effortChoicesOf(options, provider, model) {
  const providerId = firstString(provider);
  const modelId = firstString(model);
  const match = asArray(options).filter((option) => option.provider === providerId && option.model === modelId)[0] || null;
  return {
    efforts: match === null ? [] : stringListOf(match.efforts),
    defaultEffort: match === null ? '' : firstString(match.defaultEffort),
  };
}
// Fallback gears when an adapter does not advertise its own reasoning efforts.
const GENERIC_EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'max'];

/** Efforts a specific provider/model advertises (catalog), plus configured tiers. */
function modelEffortsOf(catalogProviders, catalogOptions, provider, model) {
  const seen = new Set();
  const providerEntry = asArray(catalogProviders).filter((entry) => firstString(entry?.id) === firstString(provider))[0] || null;
  const modelEntry = providerEntry === null ? null
    : asArray(providerEntry.models).filter((entry) => firstString(entry?.id) === firstString(model))[0] || null;
  for (const effort of asArray(modelEntry?.efforts)) {
    const id = firstString(effort);
    if (id !== '') seen.add(id);
  }
  for (const option of asArray(catalogOptions)) {
    if (firstString(option?.provider) !== firstString(provider) || firstString(option?.model) !== firstString(model)) continue;
    for (const effort of asArray(option?.efforts)) {
      const id = firstString(effort);
      if (id !== '') seen.add(id);
    }
  }
  return {
    efforts: [...seen],
    defaultEffort: firstString(modelEntry?.defaultEffort),
  };
}

/** Thinking-strength choices: inherit + the gears this model actually accepts. */
function modelEffortChoicesOf(catalogProviders, catalogOptions, provider, model, current, t) {
  const choices = [{ value: '', label: t('ws.settings.model.effort.inherit') }];
  const info = modelEffortsOf(catalogProviders, catalogOptions, provider, model);
  const efforts = info.efforts.length > 0 ? info.efforts : GENERIC_EFFORTS;
  const seen = new Set();
  for (const id of efforts) {
    if (seen.has(id)) continue;
    seen.add(id);
    choices.push({ value: id, label: id === info.defaultEffort ? `${id}${t('ws.settings.model.effortDefaultSuffix')}` : id });
  }
  const currentValue = firstString(current);
  if (currentValue !== '' && !seen.has(currentValue)) choices.push({ value: currentValue, label: currentValue });
  return choices;
}

/** Union of every model's gears, used by the project-level default select. */
function allEffortChoicesOf(catalogProviders, catalogOptions, current, t) {
  const choices = [{ value: '', label: t('ws.settings.model.effort.inherit') }];
  const seen = new Set();
  const add = (id) => {
    const value = firstString(id);
    if (value === '' || seen.has(value)) return;
    seen.add(value);
    choices.push({ value, label: value });
  };
  for (const provider of asArray(catalogProviders)) {
    for (const model of asArray(provider?.models)) for (const effort of asArray(model?.efforts)) add(effort);
  }
  for (const option of asArray(catalogOptions)) for (const effort of asArray(option?.efforts)) add(effort);
  if (seen.size === 0) for (const effort of GENERIC_EFFORTS) add(effort);
  const currentValue = firstString(current);
  if (currentValue !== '' && !seen.has(currentValue)) choices.push({ value: currentValue, label: currentValue });
  return choices;
}

function modelChoicesOf(providers, provider, currentModel, t) {
  const providerId = firstString(provider);
  const choices = [];
  const seen = new Set();
  const match = asArray(providers).filter((entry) => firstString(entry?.id) === providerId)[0] || null;
  for (const model of match === null ? [] : asArray(match.models)) {
    const id = firstString(model.id);
    if (id === '' || seen.has(id)) continue;
    seen.add(id);
    choices.push({ value: id, label: firstString(model.name) || id });
  }
  const current = firstString(currentModel);
  if (current !== '' && !seen.has(current)) choices.push({ value: current, label: current });
  if (choices.length === 0) {
    return [{ value: '', label: providerId === '' ? t('ws.model.inherit') : t('ws.model.catalogEmpty') }];
  }
  return choices;
}

function modelPayloadOf(model) {
  const record = asObject(model);
  const effort = firstString(record?.reasoningEffort);
  const profileId = firstString(record?.profileId);
  if (profileId !== '') return Object.assign({ profileId }, effort === '' ? {} : { reasoningEffort: effort });
  const provider = firstString(record?.provider);
  const name = firstString(record?.model);
  if (provider !== '' && name !== '') return Object.assign({ provider, model: name }, effort === '' ? {} : { reasoningEffort: effort });
  return undefined;
}
function normalizeModelCatalog(data) {
  const record = asObject(data);
  const options = asArray(record?.options)
    .filter((option) => option !== null && typeof option === 'object')
    .map((option) => ({
      id: firstString(option.id),
      provider: firstString(option.provider),
      model: firstString(option.model),
      reasoningEffort: firstString(option.reasoningEffort),
      tags: stringListOf(option.tags),
      priceIn: Math.max(0, numberOr(option.pricePerMTokIn, 0)),
      priceOut: Math.max(0, numberOr(option.pricePerMTokOut, 0)),
      available: option.available === true,
      reason: firstString(option.reason),
      efforts: stringListOf(option.efforts),
      defaultEffort: firstString(option.defaultEffort),
      contextWindow: finiteNumber(option.contextWindow),
    }))
    .filter((option) => option.id !== '' || (option.provider !== '' && option.model !== ''));
  const routing = asObject(record?.routing);
  const defaults = asObject(record?.promptDefaults);
  let providers = asArray(record?.providers)
    .filter((provider) => provider !== null && typeof provider === 'object')
    .map((provider) => ({
      id: firstString(provider.id),
      name: firstString(provider.name) || firstString(provider.id),
      models: asArray(provider.models)
        .filter((model) => model !== null && typeof model === 'object')
        .map((model) => ({
          id: firstString(model.id),
          name: firstString(model.name) || firstString(model.id),
          efforts: stringListOf(model.efforts),
          defaultEffort: firstString(model.defaultEffort),
        }))
        .filter((model) => model.id !== ''),
    }))
    .filter((provider) => provider.id !== '');
  if (providers.length === 0 && options.length > 0) {
    const byProvider = {};
    for (const option of options) {
      if (option.provider === '' || option.model === '') continue;
      if (!byProvider[option.provider]) byProvider[option.provider] = { id: option.provider, name: option.provider, models: [] };
      if (!byProvider[option.provider].models.some((model) => model.id === option.model)) {
        byProvider[option.provider].models.push({ id: option.model, name: option.model });
      }
    }
    providers = Object.keys(byProvider).map((key) => byProvider[key]);
  }
  return {
    options,
    promptDefaults: {
      workerPrefix: firstString(defaults.workerPrefix),
      advisor: firstString(defaults.advisor),
      scheduler: firstString(defaults.scheduler),
    },
    promptPlaceholders: stringListOf(record?.promptPlaceholders),
    routing: {
      advisorMaySelectModels: routing.advisorMaySelectModels === true,
      autoUpgrade: routing.autoUpgrade === true,
      maxAttempts: Math.max(1, Math.round(numberOr(routing.maxAttempts, 2))),
    },
    roles: asObject(record?.roles),
    defaultModel: asObject(record?.default),
    providers,
    allowlist: stringListOf(record?.allowlist),
  };
}
