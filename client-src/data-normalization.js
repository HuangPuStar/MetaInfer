function useModelCatalog(projectId, t) {
  const [state, setState] = React.useState({ phase: 'loading', catalog: null, error: '' });
  const [attempt, setAttempt] = React.useState(0);
  React.useEffect(() => {
    if (!projectId) return undefined;
    let alive = true;
    const controller = new AbortController();
    setState((previous) => ({ phase: previous.catalog === null ? 'loading' : 'ready', catalog: previous.catalog, error: '' }));
    api.fetchModels(projectId, controller.signal, t)
      .then((data) => {
        if (!alive) return;
        setState({ phase: 'ready', catalog: normalizeModelCatalog(data), error: '' });
      })
      .catch((error) => {
        if (!alive || isAbortError(error)) return;
        setState((previous) => ({ phase: previous.catalog === null ? 'error' : 'ready', catalog: previous.catalog, error: describeError(error, t) }));
      });
    return () => {
      alive = false;
      controller.abort();
    };
  }, [projectId, attempt, t]);
  const retry = React.useCallback(() => setAttempt((value) => value + 1), []);
  return { state, retry };
}

function useCluster(projectId, t, open) {
  const [state, setState] = React.useState({ phase: 'idle', cluster: null, error: '' });
  const [attempt, setAttempt] = React.useState(0);
  React.useEffect(() => {
    if (!open || !projectId) return undefined;
    let alive = true;
    let timer = null;
    let controller = null;
    const doc = typeof document !== 'undefined' ? document : null;
    const load = async () => {
      if (doc !== null && doc.visibilityState === 'hidden') {
        if (alive) timer = setTimeout(load, POLL_CLUSTER_MS);
        return;
      }
      if (controller) controller.abort();
      controller = new AbortController();
      try {
        const data = await api.fetchCluster(projectId, controller.signal, t);
        if (!alive) return;
        setState({ phase: 'ready', cluster: asObject(data), error: '' });
      } catch (error) {
        if (!alive || isAbortError(error)) return;
        setState((previous) => ({ phase: previous.cluster === null ? 'error' : 'ready', cluster: previous.cluster, error: describeError(error, t) }));
      }
      if (alive) timer = setTimeout(load, POLL_CLUSTER_MS);
    };
    void load();
    return () => {
      alive = false;
      if (timer !== null) clearTimeout(timer);
      if (controller) controller.abort();
    };
  }, [projectId, open, attempt, t]);
  const refresh = React.useCallback(() => setAttempt((value) => value + 1), []);
  return { state, refresh };
}

function nodeProposalOf(node) {
  const proposal = asObject(node).proposal;
  return proposal !== null && typeof proposal === 'object' && Object.keys(proposal).length > 0 ? proposal : null;
}
function nodeApprovedAtOf(node) {
  return finiteNumber(asObject(node).approvedAt);
}
function terminationGcPostmortemOf(node) {
  const termination = nodeTerminationOf(node);
  if (termination === null) return null;
  const postmortem = termination.gcPostmortem;
  return postmortem !== null && typeof postmortem === 'object' ? postmortem : null;
}
function terminationGcRunIdOf(node) {
  const termination = nodeTerminationOf(node);
  return termination === null ? '' : firstString(termination.gcRunId);
}

const AUTONOMY_GOAL_MAX_CHARS = 2000;
const AUTONOMY_MIN_RECOVERIES = 1;
const AUTONOMY_MAX_RECOVERIES = 30;
const AUTONOMY_DEFAULT_RECOVERIES = 6;
const AUTONOMY_MIN_EXTRA_PHASES = 0;
const AUTONOMY_MAX_EXTRA_PHASES = 3;
const AUTONOMY_DEFAULT_EXTRA_PHASES = 0;
const WATCHDOG_MIN_WRAPUP_MINUTES = 5;
const WATCHDOG_MAX_WRAPUP_MINUTES = 240;
const WATCHDOG_DEFAULT_WRAPUP_MINUTES = 30;

function autoStatusOf(auto) {
  const status = firstString(asObject(auto).status);
  return status === 'off' || status === 'running' || status === 'paused' || status === 'waiting' ? status : 'off';
}
function autoStrategyOf(auto, project) {
  const record = asObject(auto);
  const nested = asObject(record.state);
  const raw = firstString(record.strategy, nested.strategy);
  if (raw === 'autonomous' || raw === 'standard') return raw;
  const projectRecord = asObject(project);
  if (projectRecord.mode === 'auto') {
    const projectStrategy = firstString(asObject(projectRecord.autoState).strategy);
    if (projectStrategy === 'autonomous' || projectStrategy === 'standard') return projectStrategy;
  }
  return 'standard';
}
function autoAutonomyOf(auto, project) {
  const record = asObject(auto);
  const nested = asObject(record.state);
  const projectAuto = asObject(asObject(project).autoState);
  const raw = (record.autonomy && typeof record.autonomy === 'object' ? record.autonomy : null)
    ?? (nested.autonomy && typeof nested.autonomy === 'object' ? nested.autonomy : null)
    ?? (projectAuto.autonomy && typeof projectAuto.autonomy === 'object' ? projectAuto.autonomy : null)
    ?? {};
  const goalRaw = typeof raw.goal === 'string' ? raw.goal : '';
  const goal = goalRaw.length > AUTONOMY_GOAL_MAX_CHARS ? goalRaw.slice(0, AUTONOMY_GOAL_MAX_CHARS) : goalRaw;
  const goalPolicy = raw.goalPolicy === 'optimize' ? 'optimize' : 'stop';
  const parsedMax = finiteNumber(raw.maxRecoveries);
  const maxRecoveries = parsedMax !== null
    ? Math.min(AUTONOMY_MAX_RECOVERIES, Math.max(AUTONOMY_MIN_RECOVERIES, Math.trunc(parsedMax)))
    : AUTONOMY_DEFAULT_RECOVERIES;
  const parsedExtra = finiteNumber(raw.extraPhases);
  const extraPhases = parsedExtra !== null
    ? Math.min(AUTONOMY_MAX_EXTRA_PHASES, Math.max(AUTONOMY_MIN_EXTRA_PHASES, Math.trunc(parsedExtra)))
    : AUTONOMY_DEFAULT_EXTRA_PHASES;
  const parsedPhase = finiteNumber(raw.phase);
  const phase = parsedPhase !== null ? Math.max(1, Math.trunc(parsedPhase)) : 1;
  const resumeOnRestart = raw.resumeOnRestart !== false;
  const parsedRecoveries = finiteNumber(raw.recoveries);
  const recoveries = parsedRecoveries !== null ? Math.max(0, Math.trunc(parsedRecoveries)) : 0;
  const lastAction = firstString(raw.lastAction).trim();
  const goalReached = raw.goalReached === true;
  const bestNodeId = firstString(raw.bestNodeId) || null;
  return {
    goal,
    goalPolicy,
    maxRecoveries,
    extraPhases,
    phase,
    resumeOnRestart,
    recoveries,
    lastAction,
    goalReached,
    bestNodeId,
  };
}
function autoWatchdogGuidanceOf(auto, project) {
  const record = asObject(auto);
  const nested = asObject(record.state);
  const projectAuto = asObject(asObject(project).autoState);
  const raw = (record.autonomy && typeof record.autonomy === 'object' ? record.autonomy : null)
    ?? (nested.autonomy && typeof nested.autonomy === 'object' ? nested.autonomy : null)
    ?? (projectAuto.autonomy && typeof projectAuto.autonomy === 'object' ? projectAuto.autonomy : null)
    ?? {};
  const guidance = raw.watchdogGuidance && typeof raw.watchdogGuidance === 'object' ? raw.watchdogGuidance : null;
  if (!guidance) return null;
  return {
    text: firstString(guidance.text).trim(),
    wrapUp: guidance.wrapUp === true,
  };
}
function projectWatchdogOf(project) {
  const raw = asObject(asObject(project).watchdog);
  const parsedWrap = finiteNumber(raw.wrapUpMinutes);
  const wrapUpMinutes = parsedWrap !== null
    ? Math.min(WATCHDOG_MAX_WRAPUP_MINUTES, Math.max(WATCHDOG_MIN_WRAPUP_MINUTES, Math.trunc(parsedWrap)))
    : WATCHDOG_DEFAULT_WRAPUP_MINUTES;
  const model = raw.model && typeof raw.model === 'object' && Object.keys(raw.model).length > 0 ? raw.model : null;
  const resolvedModel = raw.resolvedModel && typeof raw.resolvedModel === 'object' && Object.keys(raw.resolvedModel).length > 0
    ? raw.resolvedModel
    : model;
  return {
    sessionId: firstString(raw.sessionId) || null,
    title: firstString(raw.title) || '',
    enabled: raw.enabled === true,
    model,
    resolvedModel,
    wrapUpMinutes,
  };
}
function buildAutonomousStartPayload(projectId, draft) {
  const input = asObject(draft);
  const goal = typeof input.goal === 'string' ? input.goal.trim() : '';
  if (goal.length > AUTONOMY_GOAL_MAX_CHARS) {
    return { ok: false, field: 'goal', errorKey: 'ws.auto.autonomous.error.goalTooLong' };
  }
  const goalPolicy = input.goalPolicy === 'optimize' ? 'optimize' : input.goalPolicy === 'stop' ? 'stop' : null;
  if (goalPolicy === null) {
    return { ok: false, field: 'goalPolicy', errorKey: 'ws.auto.autonomous.error.goalPolicy' };
  }
  const maxText = input.maxRecoveries === undefined || input.maxRecoveries === null ? '' : String(input.maxRecoveries).trim();
  const rawMax = maxText === '' ? AUTONOMY_DEFAULT_RECOVERIES : Number(maxText);
  if (!Number.isInteger(rawMax) || rawMax < AUTONOMY_MIN_RECOVERIES || rawMax > AUTONOMY_MAX_RECOVERIES) {
    return { ok: false, field: 'maxRecoveries', errorKey: 'ws.auto.autonomous.error.maxRecoveries' };
  }
  const extraText = input.extraPhases === undefined || input.extraPhases === null ? '' : String(input.extraPhases).trim();
  const rawExtra = extraText === '' ? AUTONOMY_DEFAULT_EXTRA_PHASES : Number(extraText);
  if (!Number.isInteger(rawExtra) || rawExtra < AUTONOMY_MIN_EXTRA_PHASES || rawExtra > AUTONOMY_MAX_EXTRA_PHASES) {
    return { ok: false, field: 'extraPhases', errorKey: 'ws.auto.autonomous.error.extraPhases' };
  }
  const resumeOnRestart = input.resumeOnRestart !== false;
  let watchdogPayload;
  if (input.watchdogEnabled === true) {
    const wrapText = input.watchdogWrapUpMinutes === undefined || input.watchdogWrapUpMinutes === null
      ? ''
      : String(input.watchdogWrapUpMinutes).trim();
    const rawWrap = wrapText === '' ? WATCHDOG_DEFAULT_WRAPUP_MINUTES : Number(wrapText);
    if (!Number.isInteger(rawWrap) || rawWrap < WATCHDOG_MIN_WRAPUP_MINUTES || rawWrap > WATCHDOG_MAX_WRAPUP_MINUTES) {
      return { ok: false, field: 'watchdogWrapUpMinutes', errorKey: 'ws.auto.autonomous.watchdog.error.wrapUpMinutes' };
    }
    const wdProvider = firstString(input.watchdogProvider).trim();
    const wdModel = firstString(input.watchdogModel).trim();
    const wdEffort = firstString(input.watchdogEffort).trim();
    if ((wdProvider !== '' && wdModel === '') || (wdProvider === '' && wdModel !== '')) {
      return { ok: false, field: 'watchdogModel', errorKey: 'ws.auto.autonomous.watchdog.error.modelPair' };
    }
    const model = wdProvider !== '' && wdModel !== ''
      ? Object.assign({ provider: wdProvider, model: wdModel }, wdEffort !== '' ? { reasoningEffort: wdEffort } : {})
      : (wdEffort !== '' ? { reasoningEffort: wdEffort } : null);
    watchdogPayload = {
      enabled: true,
      wrapUpMinutes: rawWrap,
      model,
    };
  } else if (input.watchdogEnabled === false && input.watchdogWasEnabled === true) {
    watchdogPayload = { enabled: false };
  }
  return {
    ok: true,
    payload: {
      type: 'auto.start',
      projectId,
      strategy: 'autonomous',
      autonomy: {
        goal,
        goalPolicy,
        maxRecoveries: rawMax,
        extraPhases: rawExtra,
        resumeOnRestart,
      },
      ...(watchdogPayload !== undefined ? { watchdog: watchdogPayload } : {}),
    },
  };
}
function autoPauseReasonOf(auto) {
  const reason = firstString(asObject(auto).pauseReason, asObject(asObject(auto).state).pauseReason);
  return reason;
}
function autoDecisionNoteOf(auto) {
  if (autoPauseReasonOf(auto) !== 'needUserDecision') return '';
  const skip = firstString(auto?.lastPlanSkip);
  return firstString(auto?.note, auto?.pauseNote, /^need user decision: /i.test(skip) ? skip.slice(20) : '').trim();
}
function autoPauseDetailOf(auto) {
  const decision = autoDecisionNoteOf(auto);
  if (decision) return decision;
  const reason = autoPauseReasonOf(auto);
  if (reason === 'goalReached' || reason === 'goalInfeasible' || reason === 'goalPlateau' || reason === 'waitTimeout' || reason === 'recoveryExhausted' || reason === 'recoveryBlocked' || reason === 'errors' || reason === 'deadlock') {
    const record = asObject(auto);
    const nested = asObject(record.state);
    const postmortem = asObject(record.postmortem || nested.postmortem);
    return firstString(record.pauseNote, record.note, nested.pauseNote, nested.note, postmortem.rootCause).trim();
  }
  return '';
}
function autoPauseLabelKeyOf(reason) {
  const known = ['maxCycles', 'maxWallClock', 'maxTotalWallClock', 'maxNodes', 'maxDeferred', 'noProgress', 'needUserDecision', 'idle', 'errors', 'awaitingConfirmation', 'hostRestarted', 'maxTokens', 'maxCost', 'resourcesQueued', 'quota_backoff', 'deadlock', 'goalReached', 'goalInfeasible', 'goalPlateau', 'waitTimeout', 'recoveryExhausted', 'recoveryBlocked'];
  return known.indexOf(reason) >= 0 ? 'ws.auto.pause.' + reason : 'ws.auto.pause.unknown';
}
/** Waiting is not always "waiting for a human": map the Host reason. */
function autoWaitingLabelKeyOf(reason) {
  const known = ['capacityFull', 'awaitingGpu', 'awaitingConfirmation', 'quota_backoff'];
  return known.indexOf(reason) >= 0 ? 'ws.auto.waiting.' + reason : 'ws.auto.waiting.generic';
}
function autoWaitingReasonOf(auto) {
  return String(asObject(asObject(auto).state).pauseReason ?? asObject(auto).pauseReason ?? '');
}
function autoLimitsOf(auto, project) {
  const limits = asObject(asObject(auto).limits);
  const config = projectConfig(project);
  const autoConfig = asObject(config.auto);
  return {
    maxCycles: numberOr(limits.maxCycles, numberOr(autoConfig.maxCycles, 50)),
    maxWallClockMs: numberOr(limits.maxWallClockMs, numberOr(autoConfig.maxWallClockMs, 72 * 60 * 60 * 1000)),
    maxTotalWallClockMs: numberOr(limits.maxTotalWallClockMs, numberOr(autoConfig.maxTotalWallClockMs, 0)),
    hardWallClockStop: limits.hardWallClockStop !== undefined ? limits.hardWallClockStop !== false : autoConfig.hardWallClockStop !== false,
    idleCycleLimit: numberOr(limits.idleCycleLimit, numberOr(autoConfig.idleCycleLimit, 3)),
    maxNodes: numberOr(limits.maxNodes, numberOr(config.maxNodes, 60)),
    maxTokens: numberOr(limits.maxTokens, numberOr(autoConfig.maxTokens, 0)),
    maxCostUsd: numberOr(limits.maxCostUsd, numberOr(autoConfig.maxCostUsd, 0)),
  };
}
function configAdvisorOf(project) {
  return asObject(projectConfig(project).advisor);
}
function configAutoOf(project) {
  return asObject(projectConfig(project).auto);
}
function configModelsOf(project) {
  return asObject(projectConfig(project).models);
}
function configPromptsOf(project) {
  return asObject(projectConfig(project).prompts);
}
/**
 * Serialize a client `{ key: amount }` needs map to the wire-compatible
 * `[{ key, amount }]` array accepted by BOTH older running Hosts (which
 * required array syntax on `node.successor` / `node.merge`) and v6 Hosts.
 * Returns `undefined` when empty so callers omit `needs` instead of sending `{}`.
 */
function serializeNeedsForWire(needsMap) {
  if (!needsMap || typeof needsMap !== 'object') return undefined;
  if (Array.isArray(needsMap)) {
    const cleaned = needsMap
      .filter((entry) => entry && typeof entry === 'object' && typeof entry.key === 'string' && entry.key.trim() !== '')
      .map((entry) => ({ key: entry.key.trim(), amount: Number(entry.amount) }))
      .filter((entry) => Number.isSafeInteger(entry.amount) && entry.amount >= 0);
    return cleaned.length > 0 ? cleaned : undefined;
  }
  const list = [];
  for (const key of Object.keys(needsMap)) {
    const trimmed = String(key ?? '').trim();
    const amount = Number(needsMap[key]);
    if (!trimmed || !Number.isSafeInteger(amount) || amount < 0) continue;
    list.push({ key: trimmed, amount });
  }
  return list.length > 0 ? list : undefined;
}

/** Localize project.delete failures; unknown errors fall back to the catalog formatter. */
function projectDeleteErrorTextOf(error, t) {
  if (operatorCredentialIssueOf(error)) return describeError(error, t);
  if (error instanceof LabRequestError) {
    if (error.code === 'project_busy') return t('landing.delete.error.project_busy');
    if (error.code === 'project_not_found') return t('landing.delete.error.project_not_found');
    return describeError(error, t);
  }
  return describeError(error, t);
}

function formatHoursFromMs(milliseconds) {
  const value = finiteNumber(milliseconds);
  if (value === null || value <= 0) return '0';
  return String(Math.round((value / 3600000) * 10) / 10);
}
function runDisplayRoleLabelOf(run, t) {
  const role = runRoleOf(run);
  const lens = runLensOf(run);
  if (role === 'advisor' && lens !== '') return t('ws.experts.reviewer') + ' · ' + lens;
  return runRoleLabelOf(role, t);
}
function runDurationTextOf(run) {
  return formatDurationBetween(asObject(run).startedAt, asObject(run).endedAt);
}
function runRoleLabelOf(role, t) {
  if (role === 'advisor' || role === 'scheduler' || role === 'gc') return t('ws.runs.role.' + role);
  return role || t('common.unknown');
}
function gcPostmortemTextOf(postmortem, field) {
  return firstString(asObject(postmortem)[field]);
}
function gcPostmortemListOf(postmortem, field) {
  return stringListOf(asObject(postmortem)[field]);
}
function runGcSummaryOf(run) {
  const record = asObject(run);
  const output = asObject(record?.output);
  return firstString(record?.summary, output.summary, output.postmortemSummary);
}
function runGcRecommendationOf(run) {
  const record = asObject(run);
  const output = asObject(record?.output);
  return firstString(record?.recommendation, output.recommendation, output.nextStep);
}

/** `mm:ss` / `h:mm:ss` remaining time, plus an overdue flag. */
function countdownOf(deadlineAt, now) {
  const deadline = finiteNumber(deadlineAt);
  if (deadline === null) return null;
  const diff = deadline - (finiteNumber(now) === null ? Date.now() : now);
  const remaining = Math.max(0, diff);
  const totalSeconds = Math.ceil(remaining / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const mmss = pad2(minutes) + ':' + pad2(seconds);
  const text = hours > 0 ? String(hours) + ':' + pad2(minutes) + ':' + pad2(seconds) : mmss;
  return { text, overdue: diff <= 0, remainingMs: diff };
}
function pad2(value) {
  return value < 10 ? '0' + value : String(value);
}
/** Normalize a report list (strings or scalar objects) into display strings. */
function stringListOf(value) {
  const out = [];
  for (const item of asArray(value)) {
    if (typeof item === 'string') {
      if (item?.trim()) out.push(item?.trim());
    } else if (typeof item === 'number' || typeof item === 'boolean') {
      out.push(String(item));
    } else if (item !== null && typeof item === 'object') {
      try {
        out.push(JSON.stringify(item));
      } catch (error) {
        reportClientFault('report.entry', error);
        /* non-serializable entry: skip */
      }
    }
  }
  return out;
}
function needsSummaryOf(needs) {
  const record = asObject(needs);
  return Object.keys(record)
    .filter((key) => numberOr(record[key], 0) > 0)
    .map((key) => key + '×' + numberOr(record[key], 0))
    .join(', ');
}
function freeResourcesOf(resources) {
  return asObject(asObject(resources).free);
}

function formatDurationBetween(startedAt, endedAt) {
  const start = finiteNumber(startedAt);
  if (start === null) return '—';
  const end = finiteNumber(endedAt);
  const milliseconds = Math.max(0, (end === null ? Date.now() : end) - start);
  if (milliseconds < 1000) return String(Math.round(milliseconds)) + 'ms';
  if (milliseconds < 60000) return (milliseconds / 1000).toFixed(1) + 's';
  const totalSeconds = Math.floor(milliseconds / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return String(minutes) + 'm ' + pad2(totalSeconds % 60) + 's';
  const hours = Math.floor(minutes / 60);
  return String(hours) + 'h ' + pad2(minutes % 60) + 'm';
}
function runRoleOf(run) {
  const role = firstString(asObject(run).role);
  return role === 'advisor' || role === 'scheduler' ? role : role;
}
function runStatusOf(run) {
  const status = firstString(asObject(run).status);
  return status === 'running' || status === 'completed' || status === 'failed' ? status : 'completed';
}
function runIdOf(run) {
  return firstString(asObject(run).id, asObject(run).runId);
}
function runErrorTextOf(run) {
  const record = asObject(run);
  const error = record?.error;
  if (typeof error === 'string' && error.length > 0) return error;
  const message = firstString(asObject(error).message);
  return message;
}
function idListOf(value) {
  return asArray(value).filter((item) => typeof item === 'string' && item?.length > 0);
}
function normalizeRuns(data) {
  const record = asObject(data);
  return {
    runs: asArray(record?.runs).filter((run) => run !== null && typeof run === 'object'),
    cycles: asArray(record?.cycles).filter((cycle) => cycle !== null && typeof cycle === 'object'),
  };
}
function shortCommitOf(value) {
  return shortCommit(value);
}

function shortCommit(value) {
  const text = firstString(value);
  return text.length > 7 ? text.slice(0, 7) : text;
}
function formatDateTime(value, t) {
  const numeric = finiteNumber(value);
  if (numeric === null) return typeof t === 'function' ? t('common.none') : '—';
  try {
    return new Intl.DateTimeFormat(t('intl.locale'), { dateStyle: 'short', timeStyle: 'short' }).format(new Date(numeric));
  } catch (error) {
    reportClientFault('dates.format', error);
    return t('common.none');
  }
}
function formatClock(value, t) {
  const numeric = finiteNumber(value);
  if (numeric === null) return '--:--:--';
  try {
    return new Intl.DateTimeFormat(t('intl.locale'), {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(new Date(numeric));
  } catch (error) {
    reportClientFault('dates.relative', error);
    return '--:--:--';
  }
}
function basenameOfPath(value) {
  const text = firstString(value).replace(/[\\/]+$/, '');
  if (!text) return '';
  const parts = text.split(/[\\/]/);
  return parts.length > 0 ? parts[parts.length - 1] : '';
}
function parseInteger(value, fallback) {
  const text = value === null || value === undefined ? '' : String(value).trim();
  const numeric = Number.parseInt(text, 10);
  return Number.isFinite(numeric) ? numeric : fallback;
}

/** Normalize the GET /projects payload into an array of project records. */
function normalizeProjects(data) {
  const list = Array.isArray(data) ? data : asArray(asObject(data).projects);
  return list.filter((project) => project !== null && typeof project === 'object');
}

/** Normalize the GET /repo payload (branches may be absent on malformed input). */
function normalizeRepoInfo(data) {
  const record = asObject(data);
  const branches = asArray(record?.branches).filter((branch) => typeof branch === 'string' && branch.length > 0);
  const defaultBranch = firstString(record?.defaultBranch, branches.length > 0 ? branches[0] : '');
  return {
    repoRoot: firstString(record?.repoRoot, record?.root),
    gitDir: firstString(record?.gitDir, record?.gitdir),
    branches,
    defaultBranch,
    baseCommit: firstString(record?.baseCommit, record?.commit),
    dirty: record?.dirty === true,
    // `prepared` tells the wizard the Host did some work for this path.
    prepared: firstString(record?.prepared, 'existing'),
    needsInit: record?.needsInit === true,
    needsMkdir: record?.needsMkdir === true,
    initialized: record?.initialized === true,
    remote: firstString(record?.remote, ''),
  };
}

/** Normalize the GET /state payload. Edges fall back to node?.parentId. */
function normalizeState(data) {
  const record = asObject(data);
  const project = asObject(record?.project);
  const nodes = asArray(record?.nodes)
    .filter((node) => node !== null && typeof node === 'object')
    .map((node) => record?.lean === true ? { ...node, lean: true } : node);
  const known = {};
  for (const node of nodes) {
    const id = nodeIdOf(node);
    if (id) known[id] = true;
  }
  let edges = asArray(record?.edges)
    .map((edge) => {
      const raw = asObject(edge);
      return { from: firstString(raw.from, raw.parentId, raw.parent), to: firstString(raw.to, raw.childId, raw.child) };
    })
    .filter((edge) => edge.from.length > 0 && edge.to.length > 0 && known[edge.from] === true && known[edge.to] === true);
  if (edges.length === 0) {
    edges = nodes
      .map((node) => {
        const parent = nodeParentIdOf(node);
        const id = nodeIdOf(node);
        return parent && id && known[parent] === true ? { from: parent, to: id } : null;
      })
      .filter((edge) => edge !== null);
  }
  const rawResources = record?.resources;
  const resources = rawResources !== null && typeof rawResources === 'object'
    ? {
        pools: asObject(rawResources.pools),
        held: asObject(rawResources.held),
        free: asObject(rawResources.free),
      }
    : null;
  const rawAuto = record?.auto;
  const auto = rawAuto !== null && typeof rawAuto === 'object' ? rawAuto : null;
  const rawCluster = record?.cluster;
  const cluster = rawCluster !== null && typeof rawCluster === 'object' ? rawCluster : null;
  const seenEdges = new Set();
  const uniqueEdges = edges.filter((edge) => {
    const key = `${edge.from}->${edge.to}`;
    if (seenEdges.has(key)) return false;
    seenEdges.add(key);
    return true;
  });
  return {
    project,
    nodes,
    edges: uniqueEdges,
    resources,
    worktreeRoot: firstString(record?.worktreeRoot, projectWorktreeRoot(project)),
    revision: finiteNumber(record?.revision),
    auto,
    cluster,
    pendingProposals: Math.max(0, Math.round(numberOr(record?.pendingProposals, 0))),
    lean: record?.lean === true,
    nextCursor: typeof record?.nextCursor === 'string' && record.nextCursor ? record.nextCursor : null,
    truncated: record?._truncated && typeof record._truncated === 'object' ? record._truncated : null,
  };
}
// #endregion
