function autoDraftOf(project) {
  const auto = configAutoOf(project);
  return {
    maxCycles: String(numberOr(auto.maxCycles, 50)),
    maxWallClockMinutes: String(Math.round(numberOr(auto.maxWallClockMs, 72 * 3600000) / 60000)),
    maxTotalWallClockMinutes: String(Math.round(numberOr(auto.maxTotalWallClockMs, 0) / 60000)),
    hardWallClockStop: auto.hardWallClockStop !== false,
    autoDeliverBest: auto.autoDeliverBest === true,
    idleCycleLimit: String(numberOr(auto.idleCycleLimit, 3)),
    autoMaxTokens: String(numberOr(auto.maxTokens, 0)),
    autoMaxCostUsd: String(projectAutoMaxCostUsd(project)),
  };
}

/** Draft for the project settings form (string fields keep inputs controlled). */
function settingsDraftOf(project, promptDefaults) {
  const config = projectConfig(project);
  const advisor = configAdvisorOf(project);
  const auto = configAutoOf(project);
  const pools = asObject(config.resourcePools);
  const models = configModelsOf(project);
  const prompts = configPromptsOf(project);
  const defaults = asObject(promptDefaults);
  const promptValueOf = (key) => firstString(prompts[key]) || firstString(defaults[key]);
  const modelOf = (role) => {
    const roleCfg = asObject(asObject(models.roles)[role] ?? models[role]);
    return {
      provider: firstString(roleCfg.provider),
      model: firstString(roleCfg.model),
      reasoningEffort: firstString(roleCfg.reasoningEffort),
    };
  };
  const worker = modelOf('worker');
  const advisorModel = modelOf('advisor');
  const schedulerModel = modelOf('scheduler');
  const poolKeys = Object.keys(pools);
  const routing = projectRoutingOf(project);
  const autoDraft = autoDraftOf(project);
  return {
    requiredPythonModules: deviceModulesOf(config.execution),
    modulesBaseline: deviceModulesOf(config.execution),
    profileBaseline: config.execution?.defaultProfile || 'dsh',
    ...devicePolicyDraft(config.devicePolicy),
    devicePolicyBaseline: devicePolicyDraft(config.devicePolicy),
    poolsBaseline: { ...pools },
    attemptsBaseline: String(routing.maxAttempts),
    acceptMode: advisor.acceptMode === 'confirm' ? 'confirm' : 'auto',
    maxProposalsPerPass: String(numberOr(advisor.maxProposalsPerPass, 3)),
    maxPendingProposals: String(numberOr(advisor.maxPendingProposals, 20)),
    advisorTimeoutSeconds: String(numberOr(advisor.timeoutSeconds, 240)),
    ...autoDraft,
    autoBaseline: { ...autoDraft },
    nodeStallMinutes: String(Math.round(numberOr(config.nodeStallMinutes, 15))),
    gpuMode: config.gpuMode === 'on_demand' ? 'on_demand' : 'node_lifetime',
    gpuModeBaseline: config.gpuMode === 'on_demand' ? 'on_demand' : 'node_lifetime',
    ...(() => {
      const nCfg = asObject(config.notifications);
      const hooks = asArray(nCfg.webhooks);
      const first = asObject(hooks[0]);
      const url = firstString(first.url);
      const kind = firstString(first.kind) || 'auto';
      return {
        webhookUrl: url,
        webhookKind: kind,
        notificationsBaseline: {
          url,
          kind,
          enabled: nCfg.enabled === undefined ? null : Boolean(nCfg.enabled),
          count: hooks.length,
          secret: firstString(first.secret),
        },
      };
    })(),
    nodeTimeoutMinutes: String(Math.round(projectDefaultTimeoutMinutes(project))),
    maxNodeTimeoutMinutes: String(Math.round(projectMaxTimeoutMinutes(project))),
    maxRunningNodes: String(Math.round(projectMaxRunningNodes(project))),
    maxNodes: String(Math.round(projectMaxNodes(project))),
    clusterPriority: String(Math.round(numberOr(projectConfig(project).clusterPriority, 0))),
    advisorMaySelectModels: routing.advisorMaySelectModels,
    autoUpgrade: routing.autoUpgrade,
    routingMaxAttempts: String(routing.maxAttempts),
    modelOptions: projectModelOptionsOf(project).map((option, index) => ({
      id: 'settings-model-option-' + index,
      optionId: firstString(option.id),
      provider: firstString(option.provider),
      model: firstString(option.model),
      reasoningEffort: firstString(option.reasoningEffort),
      tags: stringListOf(option.tags).join(', '),
      priceIn: String(numberOr(option.pricePerMTokIn, 0)),
      priceOut: String(numberOr(option.pricePerMTokOut, 0)),
    })),
    reviewers: projectReviewersOf(project).map((reviewer, index) => ({
      id: 'settings-reviewer-' + index,
      lens: firstString(reviewer.lens),
      provider: firstString(reviewer.provider),
      model: firstString(reviewer.model),
      reasoningEffort: firstString(reviewer.reasoningEffort),
    })),
    pools: poolKeys.map((key, index) => ({ id: 'settings-pool-' + index, key, value: String(numberOr(pools[key], 0)) })),
    workerProvider: worker.provider,
    workerModel: worker.model,
    workerEffort: firstString(worker.reasoningEffort),
    advisorProvider: advisorModel.provider,
    advisorModel: advisorModel.model,
    advisorEffort: firstString(advisorModel.reasoningEffort),
    schedulerProvider: schedulerModel.provider,
    schedulerModel: schedulerModel.model,
    schedulerEffort: firstString(schedulerModel.reasoningEffort),
    modelDefaultEffort: firstString(asObject(projectConfig(project).models).defaultEffort),
    workerPrefix: promptValueOf('workerPrefix'),
    advisorPrompt: promptValueOf('advisor'),
    schedulerPrompt: promptValueOf('scheduler'),
    promptsBaseline: {
      workerPrefix: promptValueOf('workerPrefix'),
      advisor: promptValueOf('advisor'),
      scheduler: promptValueOf('scheduler'),
    },
  };
}

/** Build the partial project config sent by `project.update`. */
function settingsConfigFromDraft(draft, project, promptDefaults, t) {
  const config = projectConfig(project);
  const advisor = Object.assign({}, asObject(config.advisor));
  const models = Object.assign({}, asObject(config.models));
  advisor.acceptMode = draft.acceptMode === 'confirm' ? 'confirm' : 'auto';
  advisor.maxProposalsPerPass = parseInteger(draft.maxProposalsPerPass, 3);
  advisor.maxPendingProposals = parseInteger(draft.maxPendingProposals, 20);
  advisor.timeoutSeconds = Math.max(30, Math.min(1800, parseInteger(draft.advisorTimeoutSeconds, 240)));
  // Only submit auto budget/limit fields that were actively edited relative to
  // the opened draft baseline so stale tabs never clear concurrent spend caps
  // and untouched sub-minute durations are never rounded on save.
  const autoBase = draft.autoBaseline && typeof draft.autoBaseline === 'object'
    ? draft.autoBaseline
    : autoDraftOf(project);
  const autoTextChanged = (field) => String(draft[field] === undefined || draft[field] === null ? '' : draft[field]).trim()
    !== String(autoBase[field] === undefined || autoBase[field] === null ? '' : autoBase[field]).trim();
  const autoPatch = {};
  if (autoTextChanged('maxCycles')) {
    autoPatch.maxCycles = parseInteger(draft.maxCycles, 50);
  }
  if (autoTextChanged('maxWallClockMinutes')) {
    autoPatch.maxWallClockMs = Math.max(1, parseInteger(draft.maxWallClockMinutes, 4320)) * 60000;
  }
  if (autoTextChanged('maxTotalWallClockMinutes')) {
    autoPatch.maxTotalWallClockMs = Math.max(0, parseInteger(draft.maxTotalWallClockMinutes, 0)) * 60000;
  }
  if ((draft.hardWallClockStop !== false) !== (autoBase.hardWallClockStop !== false)) {
    autoPatch.hardWallClockStop = draft.hardWallClockStop !== false;
  }
  if ((draft.autoDeliverBest === true) !== (autoBase.autoDeliverBest === true)) {
    autoPatch.autoDeliverBest = draft.autoDeliverBest === true;
  }
  if (autoTextChanged('idleCycleLimit')) {
    autoPatch.idleCycleLimit = parseInteger(draft.idleCycleLimit, 3);
  }
  if (autoTextChanged('autoMaxTokens')) {
    autoPatch.maxTokens = Math.max(0, parseInteger(draft.autoMaxTokens, 0));
  }
  if (autoTextChanged('autoMaxCostUsd')) {
    const maxCostRaw = Number(draft.autoMaxCostUsd);
    autoPatch.maxCostUsd = Number.isFinite(maxCostRaw) && maxCostRaw > 0 ? maxCostRaw : 0;
  }
  const autoChanged = Object.keys(autoPatch).length > 0;
  const clusterPriorityRaw = Number(draft.clusterPriority);
  const clusterPriority = Number.isFinite(clusterPriorityRaw)
    ? Math.max(0, Math.min(100, Math.round(clusterPriorityRaw)))
    : 0;
  const routing = {
    advisorMaySelectModels: draft.advisorMaySelectModels === true,
    autoUpgrade: draft.autoUpgrade === true,
  };
  if (draft.attemptsBaseline !== draft.routingMaxAttempts) {
    const attempts = Number(draft.routingMaxAttempts);
    if (!Number.isSafeInteger(attempts) || attempts < 1 || attempts > 10) throw new Error(t('ws.settings.invalid'));
    routing.maxAttempts = attempts;
  }
  const modelOptions = [];
  for (const row of asArray(draft.modelOptions)) {
    const provider = String(row?.provider === undefined || row?.provider === null ? '' : row?.provider).trim();
    const model = String(row?.model === undefined || row?.model === null ? '' : row?.model).trim();
    if (!provider || !model) continue;
    const id = String(row?.optionId === undefined || row?.optionId === null ? '' : row?.optionId).trim();
    const effort = String(row?.reasoningEffort === undefined || row?.reasoningEffort === null ? '' : row?.reasoningEffort).trim();
    const tags = String(row?.tags === undefined || row?.tags === null ? '' : row?.tags)
      .split(',').map((tag) => tag.trim()).filter((tag) => tag.length > 0).slice(0, 8);
    const priceIn = Number(row?.priceIn);
    const priceOut = Number(row?.priceOut);
    if (!Number.isFinite(priceIn) || priceIn < 0 || !Number.isFinite(priceOut) || priceOut < 0) {
      throw new Error(typeof t === 'function' ? t('ws.settings.invalid') : 'Invalid settings');
    }
    modelOptions.push(Object.assign(
      { provider, model },
      id ? { id } : {},
      effort ? { reasoningEffort: effort } : {},
      tags.length > 0 ? { tags } : {},
      { pricePerMTokIn: priceIn, pricePerMTokOut: priceOut },
    ));
    if (modelOptions.length >= 50) break;
  }
  const reviewers = [];
  for (const row of asArray(draft.reviewers)) {
    const lens = String(row?.lens === undefined || row?.lens === null ? '' : row?.lens).trim();
    const provider = String(row?.provider === undefined || row?.provider === null ? '' : row?.provider).trim();
    const model = String(row?.model === undefined || row?.model === null ? '' : row?.model).trim();
    const effort = String(row?.reasoningEffort === undefined || row?.reasoningEffort === null ? '' : row?.reasoningEffort).trim();
    if (!lens && !provider && !model) continue;
    reviewers.push({
      lens,
      provider,
      model,
      ...(effort ? { reasoningEffort: effort } : {}),
    });
    if (reviewers.length >= 4) break;
  }
  advisor.reviewers = reviewers;
  const pools = {};
  for (const row of draft.pools) {
    const key = String(row?.key === undefined || row?.key === null ? '' : row?.key).trim();
    const amount = finiteNumber(row?.value);
    if (!key || !Number.isSafeInteger(amount) || amount < 0) throw new Error(t('ws.settings.invalid'));
    if (Object.prototype.hasOwnProperty.call(pools, key)) throw new Error(t('wizard.pools.duplicate'));
    if (config.resourcePools?.[key] !== amount) {
      if (key === 'machines') throw new Error(t('wizard.execution.machines'));
      const max = executionLimits(config.executionMode, project?.executionModes).pool;
      if (key === 'gpu' && amount > max) throw new Error(t('wizard.execution.range', { min: 0, max }));
    }
    pools[key] = amount;
  }
  // A10: a stale settings tab must not erase a pool added elsewhere (the
  // report saw a custom d1pair pool disappear on the next save). Only send
  // resourcePools when the edited rows actually differ from the project.
  const poolsFingerprint = (value) => JSON.stringify(Object.keys(value ?? {}).sort().map((key) => [key, Number(value[key] ?? 0)]));
  const originalPools = poolsFingerprint(draft.poolsBaseline ?? config.resourcePools);
  const poolsChanged = poolsFingerprint(pools) !== originalPools;
  if (poolsChanged && originalPools !== poolsFingerprint(config.resourcePools)) throw new Error(t('device.poolsChanged'));
  // The Host reads config.models.roles[role]; the legacy flat
  // config.models[role] is only a pre-refactor alias. Writing only the flat
  // key was silently dropped by the Host role projection, which is why a
  // settings save appeared to revert.
  const roles = Object.assign({}, asObject(models.roles));
  const setModel = (role, provider, model, effort) => {
    const p = String(provider === undefined || provider === null ? '' : provider).trim();
    const m = String(model === undefined || model === null ? '' : model).trim();
    const e = String(effort === undefined || effort === null ? '' : effort).trim();
    if (p && m) roles[role] = { provider: p, model: m, ...(e ? { reasoningEffort: e } : {}) };
    // 只选思考强度、模型留空 = 继承 profile 模型但单独指定挡位。
    else if (e) roles[role] = { reasoningEffort: e };
    // 显式 null 表示「改回继承」：Host 会删除该角色的模型，而不是保留旧值。
    else roles[role] = null;
  };
  setModel('worker', draft.workerProvider, draft.workerModel, draft.workerEffort);
  setModel('advisor', draft.advisorProvider, draft.advisorModel, draft.advisorEffort);
  setModel('scheduler', draft.schedulerProvider, draft.schedulerModel, draft.schedulerEffort);
  models.roles = roles;
  models.defaultEffort = String(draft.modelDefaultEffort ?? '').trim();
  const defaults = asObject(promptDefaults);
  const prevPrompts = asObject(config.prompts);
  const promptsBaseline = draft.promptsBaseline && typeof draft.promptsBaseline === 'object' ? draft.promptsBaseline : null;
  const promptsPatch = {};
  const setPrompt = (key, value) => {
    const text = String(value === undefined || value === null ? '' : value).trim();
    const fallback = firstString(defaults[key]).trim();
    const baseVal = promptsBaseline
      ? String(promptsBaseline[key] === undefined || promptsBaseline[key] === null ? '' : promptsBaseline[key]).trim()
      : (firstString(prevPrompts[key]).trim() || fallback);
    if (text === baseVal) return;
    if (text === '' || text === fallback) promptsPatch[key] = '';
    else promptsPatch[key] = text;
  };
  setPrompt('workerPrefix', draft.workerPrefix);
  setPrompt('advisor', draft.advisorPrompt);
  setPrompt('scheduler', draft.schedulerPrompt);
  const promptsChanged = Object.keys(promptsPatch).length > 0;
  // Compare against what was originally displayed, not against a newly
  // polled project. An unrelated settings save must not undo another edit.
  const initial = draft.devicePolicyBaseline;
  const policyChanged = initial && Object.keys(initial).some(key => draft[key] !== initial[key]);
  const modulesChanged = draft.modulesBaseline !== undefined && draft.requiredPythonModules !== draft.modulesBaseline;
  let devicePolicy, execution;
  if (policyChanged || modulesChanged) {
    if (draft.modulesBaseline !== undefined && (draft.profileBaseline !== (config.execution?.defaultProfile || 'dsh')
      || deviceModulesOf(config.execution) !== draft.modulesBaseline)) throw new Error(t('device.changed'));
    const current = devicePolicyDraft(config.devicePolicy);
    if (Object.keys(initial).some(key => initial[key] !== current[key])) throw new Error(t('device.changed'));
    if (!EXECUTION_MODES.includes(config.executionMode)) throw new Error(t('device.legacy'));
    if (project?.executionModes?.devicePolicy !== true) throw new Error(t('device.unsupported'));
    const parsed = readDevicePolicy({ ...draft, executionMode: config.executionMode }, project.executionModes, config.execution);
    if (parsed.issue) throw new Error(t(parsed.issue));
    if (modulesChanged) execution = parsed.execution;
    devicePolicy = parsed.policy;
  }
  const effectiveDevicePolicy = policyChanged ? devicePolicy : config.devicePolicy;
  const gpuScope = isOnDemandScopeCompatible({
    executionMode: config.executionMode,
    devicePolicy: effectiveDevicePolicy,
    workerSandboxMode: config.workerSandboxMode,
    capabilities: project?.executionModes,
  });
  const desiredGpuMode = gpuScope.eligible && draft.gpuMode === 'on_demand' ? 'on_demand' : 'node_lifetime';
  const gpuModeBase = draft.gpuModeBaseline ?? (config.gpuMode === 'on_demand' ? 'on_demand' : 'node_lifetime');
  const gpuModeChanged = draft.gpuModeBaseline !== undefined
    ? (desiredGpuMode !== gpuModeBase || (!gpuScope.eligible && config.gpuMode === 'on_demand'))
    : (desiredGpuMode !== (config.gpuMode === 'on_demand' ? 'on_demand' : 'node_lifetime'));
  return {
    ...(policyChanged ? { devicePolicy } : {}),
    ...(execution ? { execution } : {}),
    ...(poolsChanged ? { resourcePools: pools } : {}),
    maxRunningNodes: Math.max(1, parseInteger(draft.maxRunningNodes, 4)),
    maxNodes: Math.max(1, parseInteger(draft.maxNodes, 60)),
    nodeTimeoutMinutes: Math.max(1, parseInteger(draft.nodeTimeoutMinutes, 10)),
    maxNodeTimeoutMinutes: Math.max(1, parseInteger(draft.maxNodeTimeoutMinutes, 240)),
    nodeStallMinutes: Math.max(0, parseInteger(draft.nodeStallMinutes, 15)),
    ...(gpuModeChanged ? { gpuMode: desiredGpuMode } : {}),
    ...(() => {
      const prevN = asObject(config.notifications);
      const prevHooks = asArray(prevN.webhooks);
      const firstPrev = asObject(prevHooks[0]);
      const currUrl = firstString(firstPrev.url);
      const currKind = firstString(firstPrev.kind) || 'auto';
      const currEnabled = prevN.enabled === undefined ? null : Boolean(prevN.enabled);
      const currSecret = firstString(firstPrev.secret);
      const nextUrl = String(draft.webhookUrl ?? '').trim();
      const nextKind = firstString(draft.webhookKind) || 'auto';
      const nBase = draft.notificationsBaseline && typeof draft.notificationsBaseline === 'object' ? draft.notificationsBaseline : null;
      const notificationsChanged = nBase
        ? (nextUrl !== nBase.url || (nextUrl !== '' && nextKind !== nBase.kind))
        : (nextUrl !== currUrl || (nextUrl !== '' && nextKind !== currKind));
      if (!notificationsChanged) return {};
      if (nBase && (
        currUrl !== nBase.url
        || currKind !== nBase.kind
        || prevHooks.length !== nBase.count
        || currEnabled !== nBase.enabled
        || currSecret !== (nBase.secret ?? '')
      )) {
        throw new Error(typeof t === 'function' ? t('ws.settings.notifications.changed') : 'Notifications changed elsewhere. Reset the form before saving.');
      }
      const baseMeta = {
        ...(Array.isArray(prevN.events) && prevN.events.length > 0 ? { events: prevN.events } : {}),
        ...(Number.isFinite(Number(prevN.cooldownMs)) ? { cooldownMs: Number(prevN.cooldownMs) } : {}),
        ...(prevN.allowPrivateNetwork === true ? { allowPrivateNetwork: true } : {}),
      };
      if (nextUrl !== '') {
        const keepSecret = Boolean(firstPrev.secret) && firstPrev.url === nextUrl;
        const primaryHook = {
          url: nextUrl,
          kind: nextKind,
          ...(keepSecret ? { secret: firstPrev.secret } : {}),
        };
        const nextEnabled = prevN.enabled === false && prevHooks.length > 0 ? false : true;
        return { notifications: { ...baseMeta, enabled: nextEnabled, webhooks: [primaryHook, ...prevHooks.slice(1)] } };
      }
      if (prevHooks.length > 0) {
        const restHooks = prevHooks.slice(1);
        const nextEnabled = restHooks.length === 0 ? false : (prevN.enabled === false ? false : true);
        return { notifications: { ...baseMeta, enabled: nextEnabled, webhooks: restHooks } };
      }
      return {};
    })(),
    advisor,
    ...(autoChanged ? { auto: autoPatch } : {}),
    models,
    ...(promptsChanged ? { prompts: promptsPatch } : {}),
    routing,
    modelOptions,
    clusterPriority,
  };
}

/** The settings entry point only links to pages; configuration lives in tabs. */
