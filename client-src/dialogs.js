/** Push plugin-managed branches/tags to a remote, showing refs and output. */
function PushDialog({ onClose, onPush, t }) {
  const [remote, setRemote] = React.useState('origin');
  const [pushing, setPushing] = React.useState(false);
  const [error, setError] = React.useState('');
  const [result, setResult] = React.useState(null);
  const submit = async () => {
    if (pushing) return;
    setPushing(true);
    setError('');
    const outcome = await onPush(remote.trim());
    setPushing(false);
    if (outcome !== null && outcome !== undefined && outcome.ok === true) setResult(asObject(outcome.result));
    else setError((outcome && outcome.error) || t('ws.push.error'));
  };
  const refs = result === null ? [] : stringListOf(result?.pushedRefs);
  return h(
    'div',
    { className: 'rl-overlay-layer rl-overlay-layer-top' },
    h(
      'div',
      { className: 'rl-modal rl-modal-narrow', role: 'dialog', 'aria-label': t('ws.push.title') },
      h(
        'div',
        { className: 'rl-modal-head' },
        h('h2', { className: 'rl-modal-title' }, t('ws.push.title')),
        h(LabButton, { label: '✕', variant: 'ghost', title: t('ws.push.close'), onClick: onClose }),
      ),
      h(
        'div',
        { className: 'rl-modal-body' },
        h('p', { className: 'rl-modal-note' }, t('ws.push.intro')),
        h(LabField, { label: t('ws.push.remote') },
          h(LabInput, {
            value: remote,
            placeholder: t('ws.push.remotePlaceholder'),
            ariaLabel: t('ws.push.remote'),
            disabled: pushing || result !== null,
            onChange: (event) => setRemote(event?.target.value),
          })),
        error ? h('p', { className: 'rl-error-text', role: 'alert' }, error) : null,
        result !== null
          ? h(
              'div',
              { className: 'rl-push-result' },
              h('p', { className: 'rl-push-result-title' }, t('ws.push.done', { count: refs.length })),
              firstString(result?.stdout) ? h('pre', { className: 'rl-push-stdout' }, firstString(result?.stdout)) : null,
            )
          : null,
      ),
      h(
        'div',
        { className: 'rl-modal-foot' },
        h(LabButton, { label: t('ws.push.cancel'), variant: 'ghost', onClick: onClose }),
        result === null
          ? h(LabButton, {
              label: pushing ? t('ws.push.pushing') : t('ws.push.submit'),
              variant: 'primary',
              disabled: pushing,
              onClick: submit,
            })
          : null,
      ),
    ),
  );
}

/** Delete-project confirmation with the optional worktree removal checkbox. */
function DeleteProjectDialog({ projectName, busy, error, onConfirm, onCancel, canClean = false, checkingHost = false, t }) {
  const [removeWorktrees, setRemoveWorktrees] = React.useState(false);
  const submitBlocked = busy === true || (removeWorktrees && !canClean);
  React.useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined;
    const onKeyDown = (event) => {
      if (event?.key === 'Escape' && busy !== true) onCancel();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [busy, onCancel]);
  return h(
    'div',
    { className: 'rl-overlay-layer rl-overlay-layer-confirm' },
    h(
      'div',
      { className: 'rl-modal rl-modal-narrow', role: 'dialog', 'aria-label': t('landing.delete.confirmTitle', { name: projectName }) },
      h(
        'div',
        { className: 'rl-modal-head' },
        h('h2', { className: 'rl-modal-title' }, t('landing.delete.confirmTitle', { name: projectName })),
        h(LabButton, { label: '✕', variant: 'ghost', title: t('landing.delete.close'), onClick: busy ? undefined : onCancel }),
      ),
      h(
        'div',
        { className: 'rl-modal-body' },
        h('p', { className: 'rl-modal-note' }, t('landing.delete.body')),
        h(
          'label',
          { className: 'rl-delete-option' },
          h('input', {
            type: 'checkbox',
            checked: removeWorktrees,
            disabled: busy === true || (!canClean && !removeWorktrees),
            onChange: (event) => setRemoveWorktrees(canClean && event?.target.checked === true),
          }),
          h('span', null, t('landing.delete.worktrees')),
        ),
        !canClean ? h('p', { className: 'rl-hint', role: 'status' }, t(checkingHost ? 'common.loading' : 'wizard.execution.reloadHost')) : null,
        h('p', { className: 'rl-hint' }, t('landing.delete.scope')),
        h('p', { className: 'rl-delete-warning', 'aria-live': 'polite' }, t(removeWorktrees ? 'landing.delete.warningRefs' : 'landing.delete.warning')),
        error ? h('p', { className: 'rl-error-text', role: 'alert' }, t('landing.delete.error') + ': ' + error) : null,
      ),
      h(
        'div',
        { className: 'rl-modal-foot' },
        h(LabButton, { label: t('landing.delete.cancel'), variant: 'ghost', disabled: busy === true, onClick: onCancel }),
        h(LabButton, {
          label: busy === true ? t('landing.delete.deleting') : t(removeWorktrees ? 'landing.delete.confirmRefs' : 'landing.delete.confirm'),
          variant: 'ghost',
          disabled: submitBlocked,
          onClick: () => { if (!submitBlocked) onConfirm(removeWorktrees); },
        }),
      ),
    ),
  );
}

/** Small confirmation dialog used for proposal approve/reject. */
function ConfirmDialog({ title, body, confirmLabel, cancelLabel, danger, onConfirm, onCancel, t }) {
  React.useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined;
    const onKeyDown = (event) => { if (event?.key === 'Escape') onCancel(); };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onCancel]);
  return h(
    'div',
    { className: 'rl-overlay-layer rl-overlay-layer-confirm' },
    h(
      'div',
      { className: 'rl-modal rl-modal-narrow', role: 'dialog', 'aria-label': title },
      h(
        'div',
        { className: 'rl-modal-head' },
        h('h2', { className: 'rl-modal-title' }, title),
        h(LabButton, { label: '✕', variant: 'ghost', title: t('ws.confirm.close'), onClick: onCancel }),
      ),
      h('div', { className: 'rl-modal-body' }, h('p', { className: 'rl-confirm-text' }, body)),
      h(
        'div',
        { className: 'rl-modal-foot' },
        h(LabButton, { label: cancelLabel || t('ws.confirm.cancel'), variant: 'ghost', onClick: onCancel }),
        h(LabButton, { label: confirmLabel, variant: danger === true ? 'ghost' : 'primary', onClick: onConfirm }),
      ),
    ),
  );
}

/** Budget summary shown before switching to auto mode. */
function AutoConfirmModal({ project, onConfirm, onClose, t }) {
  const limits = autoLimitsOf(null, project);
  return h(
    'div',
    { className: 'rl-overlay-layer rl-overlay-layer-confirm' },
    h(
      'div',
      { className: 'rl-modal rl-modal-narrow', role: 'dialog', 'aria-label': t('ws.auto.confirmTitle') },
      h(
        'div',
        { className: 'rl-modal-head' },
        h('h2', { className: 'rl-modal-title' }, t('ws.auto.confirmTitle')),
        h(LabButton, { label: '✕', variant: 'ghost', title: t('ws.auto.cancel'), onClick: onClose }),
      ),
      h(
        'div',
        { className: 'rl-modal-body' },
        h('p', { className: 'rl-modal-note' }, t('ws.auto.confirmIntro')),
        h(
          'ul',
          { className: 'rl-budget-list' },
          h('li', null, t('ws.auto.budget.cycles', { count: limits.maxCycles })),
          h('li', null, t('ws.auto.budget.wallClock', { hours: formatHoursFromMs(limits.maxWallClockMs) })),
          h('li', null, t('ws.auto.budget.nodes', { count: limits.maxNodes })),
          h('li', null, t('ws.auto.budget.idle', { count: limits.idleCycleLimit })),
        ),
        h('p', { className: 'rl-modal-note' }, t('ws.auto.costHint')),
      ),
      h(
        'div',
        { className: 'rl-modal-foot' },
        h(LabButton, { label: t('ws.auto.cancel'), variant: 'ghost', onClick: onClose }),
        h(LabButton, { label: t('ws.auto.start'), variant: 'primary', onClick: onConfirm }),
      ),
    ),
  );
}

/** Full-permission autonomous mode confirmation and configuration dialog. */
function AutonomousConfirmModal({ project, auto, modelOptions = [], modelProviders = [], busy, onConfirm, onClose, t }) {
  const limits = autoLimitsOf(auto, project);
  const initial = React.useMemo(() => autoAutonomyOf(auto, project), [auto, project]);
  const existingWatchdog = React.useMemo(() => projectWatchdogOf(project), [project]);
  const [goal, setGoal] = React.useState(() => initial.goal);
  const [goalPolicy, setGoalPolicy] = React.useState(() => initial.goalPolicy);
  const [maxRecoveries, setMaxRecoveries] = React.useState(() => String(initial.maxRecoveries));
  const [extraPhases, setExtraPhases] = React.useState(() => String(initial.extraPhases));
  const [resumeOnRestart, setResumeOnRestart] = React.useState(() => initial.resumeOnRestart);
  const [watchdogEnabled, setWatchdogEnabled] = React.useState(() => existingWatchdog.enabled === true);
  const [watchdogWrapUpMinutes, setWatchdogWrapUpMinutes] = React.useState(() => String(existingWatchdog.wrapUpMinutes));
  const [watchdogProvider, setWatchdogProvider] = React.useState(() => firstString(existingWatchdog.model?.provider));
  const [watchdogModel, setWatchdogModel] = React.useState(() => firstString(existingWatchdog.model?.model));
  const [watchdogEffort, setWatchdogEffort] = React.useState(() => firstString(existingWatchdog.model?.reasoningEffort));
  const [submitError, setSubmitError] = React.useState('');

  React.useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined;
    const onKeyDown = (event) => {
      if (event?.key === 'Escape' && busy !== true && typeof onClose === 'function') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose]);

  const validation = buildAutonomousStartPayload(projectIdOf(project), {
    goal,
    goalPolicy,
    maxRecoveries,
    extraPhases,
    resumeOnRestart,
    watchdogEnabled,
    watchdogWasEnabled: existingWatchdog.enabled === true,
    watchdogWrapUpMinutes,
    watchdogProvider,
    watchdogModel,
    watchdogEffort,
  });
  const briefPreview = firstString(asObject(project).brief).trim();
  const trimmedGoalLen = typeof goal === 'string' ? goal.trim().length : 0;
  const validationMessage = !validation.ok
    ? t(validation.errorKey, {
        max: AUTONOMY_GOAL_MAX_CHARS,
        min: validation.field === 'extraPhases'
          ? AUTONOMY_MIN_EXTRA_PHASES
          : validation.field === 'watchdogWrapUpMinutes'
            ? WATCHDOG_MIN_WRAPUP_MINUTES
            : AUTONOMY_MIN_RECOVERIES,
        limit: validation.field === 'extraPhases'
          ? AUTONOMY_MAX_EXTRA_PHASES
          : validation.field === 'watchdogWrapUpMinutes'
            ? WATCHDOG_MAX_WRAPUP_MINUTES
            : AUTONOMY_MAX_RECOVERIES,
      })
    : '';
  const errorText = submitError || validationMessage;
  const wdProviderChoices = providerChoicesOf(modelProviders, watchdogProvider, t);
  const wdModelChoices = modelChoicesOf(modelProviders, watchdogProvider, watchdogModel, t);
  const wdEffortChoices = watchdogProvider !== '' && watchdogModel !== ''
    ? modelEffortChoicesOf(modelProviders, modelOptions, watchdogProvider, watchdogModel, watchdogEffort, t)
    : allEffortChoicesOf(modelProviders, modelOptions, watchdogEffort, t);
  const projectDefaultLabel = modelLabelOf(projectConfig(project).models?.roles?.worker || projectConfig(project).models?.default) || t('ws.model.inherit');

  const handleConfirm = () => {
    if (busy === true) return;
    if (!validation.ok) {
      setSubmitError(validationMessage);
      return;
    }
    setSubmitError('');
    if (typeof onConfirm === 'function') onConfirm(validation.payload);
  };

  return h(
    'div',
    { className: 'rl-overlay-layer rl-overlay-layer-confirm' },
    h(
      'div',
      {
        className: 'rl-modal rl-modal-autonomy',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': t('ws.auto.autonomous.confirmTitle'),
        'data-testid': 'autonomous-confirm-modal',
      },
      h(
        'div',
        { className: 'rl-modal-head' },
        h('h2', { className: 'rl-modal-title' }, t('ws.auto.autonomous.confirmTitle')),
        h(LabButton, { label: '✕', variant: 'ghost', title: t('ws.auto.cancel'), disabled: busy === true, onClick: onClose }),
      ),
      h(
        'div',
        { className: 'rl-modal-body' },
        h('p', { className: 'rl-modal-note' }, t('ws.auto.autonomous.confirmIntro')),
        h(
          'div',
          { className: 'rl-autonomy-notice' },
          h('p', { className: 'rl-autonomy-notice-title' }, t('ws.auto.autonomous.scopeTitle')),
          h(
            'ul',
            { className: 'rl-budget-list' },
            h('li', null, t('ws.auto.autonomous.scope.approve')),
            h('li', null, t('ws.auto.autonomous.scope.recover')),
            h('li', null, t('ws.auto.autonomous.scope.goal')),
            h('li', null, t('ws.auto.autonomous.scope.bounds')),
          ),
        ),
        h(
          'ul',
          { className: 'rl-budget-list' },
          h('li', null, t('ws.auto.budget.cycles', { count: limits.maxCycles })),
          h('li', null, t('ws.auto.budget.wallClock', { hours: formatHoursFromMs(limits.maxWallClockMs) })),
          h('li', null, t('ws.auto.budget.nodes', { count: limits.maxNodes })),
          h('li', null, t('ws.auto.budget.idle', { count: limits.idleCycleLimit })),
          limits.maxTokens > 0
            ? h('li', null, t('ws.auto.tokens', { used: formatTokenCount(numberOr(asObject(auto).tokensUsed, 0)), max: formatTokenCount(limits.maxTokens) }))
            : null,
          limits.maxCostUsd > 0
            ? h('li', null, t('ws.auto.cost', { used: formatUsdAmount(numberOr(asObject(auto).costUsed, 0)), max: formatUsdAmount(limits.maxCostUsd) }))
            : null,
        ),
        h(
          LabField,
          {
            label: t('ws.auto.autonomous.goalLabel'),
            hint: t('ws.auto.autonomous.goalHint', {
              count: trimmedGoalLen,
              max: AUTONOMY_GOAL_MAX_CHARS,
            }) + (briefPreview ? ' · ' + t('ws.auto.autonomous.briefFallback', { brief: briefPreview.length > 80 ? briefPreview.slice(0, 80) + '…' : briefPreview }) : ''),
          },
          h('textarea', {
            className: 'rl-textarea',
            'data-testid': 'autonomous-goal-input',
            value: goal,
            rows: 3,
            maxLength: AUTONOMY_GOAL_MAX_CHARS,
            placeholder: t('ws.auto.autonomous.goalPlaceholder'),
            'aria-label': t('ws.auto.autonomous.goalLabel'),
            disabled: busy === true,
            spellCheck: false,
            onChange: (event) => {
              setSubmitError('');
              setGoal(String(event?.target?.value ?? ''));
            },
          }),
        ),
        h(
          LabField,
          {
            label: t('ws.auto.autonomous.goalPolicyLabel'),
            hint: t('ws.auto.autonomous.goalPolicyHint.' + (goalPolicy === 'optimize' ? 'optimize' : 'stop')),
          },
          h(
            'select',
            {
              className: 'rl-select',
              'data-testid': 'autonomous-goal-policy',
              value: goalPolicy,
              'aria-label': t('ws.auto.autonomous.goalPolicyLabel'),
              disabled: busy === true,
              onChange: (event) => {
                setSubmitError('');
                setGoalPolicy(event?.target?.value === 'optimize' ? 'optimize' : 'stop');
              },
            },
            h('option', { value: 'stop' }, t('ws.auto.autonomous.goalPolicy.stop')),
            h('option', { value: 'optimize' }, t('ws.auto.autonomous.goalPolicy.optimize')),
          ),
        ),
        h(
          'div',
          { className: 'rl-autonomy-form-grid' },
          h(
            LabField,
            {
              label: t('ws.auto.autonomous.maxRecoveriesLabel'),
              hint: t('ws.auto.autonomous.maxRecoveriesHint', { min: AUTONOMY_MIN_RECOVERIES, max: AUTONOMY_MAX_RECOVERIES }),
            },
            h('input', {
              className: 'rl-input',
              type: 'number',
              'data-testid': 'autonomous-max-recoveries',
              value: maxRecoveries,
              min: String(AUTONOMY_MIN_RECOVERIES),
              max: String(AUTONOMY_MAX_RECOVERIES),
              step: '1',
              'aria-label': t('ws.auto.autonomous.maxRecoveriesLabel'),
              disabled: busy === true,
              onChange: (event) => {
                setSubmitError('');
                setMaxRecoveries(String(event?.target?.value ?? ''));
              },
            }),
          ),
          h(
            LabField,
            {
              label: t('ws.auto.autonomous.extraPhasesLabel'),
              hint: t('ws.auto.autonomous.extraPhasesHint', { min: AUTONOMY_MIN_EXTRA_PHASES, max: AUTONOMY_MAX_EXTRA_PHASES }),
            },
            h('input', {
              className: 'rl-input',
              type: 'number',
              'data-testid': 'autonomous-extra-phases',
              value: extraPhases,
              min: String(AUTONOMY_MIN_EXTRA_PHASES),
              max: String(AUTONOMY_MAX_EXTRA_PHASES),
              step: '1',
              'aria-label': t('ws.auto.autonomous.extraPhasesLabel'),
              disabled: busy === true,
              onChange: (event) => {
                setSubmitError('');
                setExtraPhases(String(event?.target?.value ?? ''));
              },
            }),
          ),
        ),
        h(
          'label',
          { className: 'rl-delete-option' },
          h('input', {
            type: 'checkbox',
            'data-testid': 'autonomous-resume-restart',
            checked: resumeOnRestart === true,
            disabled: busy === true,
            onChange: (event) => setResumeOnRestart(event?.target?.checked === true),
          }),
          h('span', null, t('ws.auto.autonomous.resumeOnRestart')),
        ),
        h(
          'div',
          { className: 'rl-autonomy-watchdog-box', 'data-testid': 'autonomous-watchdog-section' },
          h(
            'label',
            { className: 'rl-delete-option' },
            h('input', {
              type: 'checkbox',
              'data-testid': 'autonomous-watchdog-enabled',
              checked: watchdogEnabled === true,
              disabled: busy === true,
              onChange: (event) => {
                setSubmitError('');
                setWatchdogEnabled(event?.target?.checked === true);
              },
            }),
            h('span', null, t('ws.auto.autonomous.watchdog.enable')),
          ),
          h(
            'p',
            { className: 'rl-hint' },
            existingWatchdog.sessionId
              ? t('ws.auto.autonomous.watchdog.reuseHint', { sessionId: existingWatchdog.sessionId })
              : t('ws.auto.autonomous.watchdog.newHint'),
          ),
          watchdogEnabled === true
            ? h(
                'div',
                { className: 'rl-autonomy-watchdog-fields' },
                h(
                  LabField,
                  {
                    label: t('ws.auto.autonomous.watchdog.modelLabel'),
                    hint: t('ws.auto.autonomous.watchdog.modelHint', { model: projectDefaultLabel }),
                  },
                  h(
                    'div',
                    { className: 'rl-autonomy-watchdog-model-row' },
                    h(
                      'select',
                      {
                        className: 'rl-select',
                        'data-testid': 'autonomous-watchdog-provider',
                        value: watchdogProvider,
                        disabled: busy === true,
                        onChange: (event) => {
                          setSubmitError('');
                          const nextProvider = String(event?.target?.value ?? '');
                          setWatchdogProvider(nextProvider);
                          if (nextProvider === '') {
                            setWatchdogModel('');
                          } else {
                            const choices = modelChoicesOf(modelProviders, nextProvider, '', t);
                            setWatchdogModel(choices[0]?.value ?? '');
                          }
                        },
                      },
                      wdProviderChoices.map((choice) => h('option', { key: choice.value, value: choice.value }, choice.label)),
                    ),
                    watchdogProvider !== ''
                      ? h(
                          'select',
                          {
                            className: 'rl-select',
                            'data-testid': 'autonomous-watchdog-model',
                            value: watchdogModel,
                            disabled: busy === true,
                            onChange: (event) => {
                              setSubmitError('');
                              setWatchdogModel(String(event?.target?.value ?? ''));
                            },
                          },
                          wdModelChoices.map((choice) => h('option', { key: choice.value, value: choice.value }, choice.label)),
                        )
                      : null,
                    h(
                      'select',
                      {
                        className: 'rl-select',
                        'data-testid': 'autonomous-watchdog-effort',
                        value: watchdogEffort,
                        disabled: busy === true,
                        onChange: (event) => {
                          setSubmitError('');
                          setWatchdogEffort(String(event?.target?.value ?? ''));
                        },
                      },
                      wdEffortChoices.map((choice) => h('option', { key: choice.value, value: choice.value }, choice.label)),
                    ),
                  ),
                ),
                h(
                  LabField,
                  {
                    label: t('ws.auto.autonomous.watchdog.wrapUpLabel'),
                    hint: t('ws.auto.autonomous.watchdog.wrapUpHint', { min: WATCHDOG_MIN_WRAPUP_MINUTES, max: WATCHDOG_MAX_WRAPUP_MINUTES }),
                  },
                  h('input', {
                    className: 'rl-input',
                    type: 'number',
                    'data-testid': 'autonomous-watchdog-wrapup',
                    value: watchdogWrapUpMinutes,
                    min: String(WATCHDOG_MIN_WRAPUP_MINUTES),
                    max: String(WATCHDOG_MAX_WRAPUP_MINUTES),
                    step: '1',
                    disabled: busy === true,
                    onChange: (event) => {
                      setSubmitError('');
                      setWatchdogWrapUpMinutes(String(event?.target?.value ?? ''));
                    },
                  }),
                ),
              )
            : null,
        ),
        errorText ? h('p', { className: 'rl-error-text', role: 'alert', 'data-testid': 'autonomous-confirm-error' }, errorText) : null,
      ),
      h(
        'div',
        { className: 'rl-modal-foot' },
        h(LabButton, { label: t('ws.auto.cancel'), variant: 'ghost', disabled: busy === true, onClick: onClose }),
        h(LabButton, {
          label: busy === true ? t('ws.auto.busy') : t('ws.auto.autonomous.start'),
          variant: 'primary',
          disabled: busy === true || !validation.ok,
          className: 'rl-autonomy-confirm-btn',
          onClick: handleConfirm,
        }),
      ),
    ),
  );
}

/** Slim live banner shown while full-permission autonomous mode is active or paused. */
function AutonomousStatusBar({ auto, project, pendingProposals, busy, deliverBusy = false, modelOptions = [], modelProviders = [], onResume, onStop, onViewPending, onLocateNode, onDeliverBest, onOpenWatchdog, onChangeWatchdogModel, t }) {
  const status = autoStatusOf(auto);
  const strategy = autoStrategyOf(auto, project);
  const watchdog = projectWatchdogOf(project);
  const [wdPickerOpen, setWdPickerOpen] = React.useState(false);
  const [wdProvider, setWdProvider] = React.useState(() => firstString(watchdog.model?.provider));
  const [wdModel, setWdModel] = React.useState(() => firstString(watchdog.model?.model));
  const [wdEffort, setWdEffort] = React.useState(() => firstString(watchdog.model?.reasoningEffort));
  if (status === 'off' || strategy !== 'autonomous') return null;
  const autonomy = autoAutonomyOf(auto, project);
  const watchdogGuidance = autoWatchdogGuidanceOf(auto, project);
  const limits = autoLimitsOf(auto, project);
  const watchdogModelLabel = modelLabelOf(watchdog.resolvedModel) || t('ws.model.inherit');
  const wdWrapUpActive = watchdogGuidance?.wrapUp === true;
  const cycles = numberOr(asObject(auto).cycles, 0);
  const pauseReason = status === 'paused' ? autoPauseReasonOf(auto) : '';
  const waitingReason = status === 'waiting' ? autoWaitingReasonOf(auto) : '';
  const pauseDetail = status === 'paused' ? autoPauseDetailOf(auto) : '';
  const statusLabel = status === 'running'
    ? t('ws.auto.autonomous.running')
    : status === 'paused'
      ? t('ws.auto.autonomous.paused') + (pauseReason ? ' · ' + t(autoPauseLabelKeyOf(pauseReason)) : '')
      : t(autoWaitingLabelKeyOf(waitingReason));
  const goalLabel = autonomy.goalReached
    ? (autonomy.goalPolicy === 'optimize' && status === 'running'
        ? t('ws.auto.autonomous.goalReachedOptimizing')
        : t('ws.auto.autonomous.goalReached'))
    : t('ws.auto.autonomous.goalInProgress');
  const goalTitle = autonomy.goal || firstString(asObject(project).brief) || '';
  const recoveryWarn = autonomy.recoveries >= autonomy.maxRecoveries
    || pauseReason === 'recoveryExhausted'
    || pauseReason === 'recoveryBlocked';
  const actionParts = [];
  if (autonomy.lastAction) actionParts.push(autonomy.lastAction);
  if (pauseDetail && pauseDetail !== autonomy.lastAction) actionParts.push(pauseDetail);
  if (status === 'paused' && pauseReason === 'maxNodes') {
    actionParts.push(t('ws.auto.pause.maxNodesHint', { max: limits.maxNodes }));
  }
  const actionText = actionParts.join(' · ');

  return h(
    'div',
    {
      className: 'rl-autonomy-bar rl-autonomy-bar-' + status,
      role: 'status',
      'data-testid': 'autonomous-status-bar',
    },
    h(
      'div',
      { className: 'rl-autonomy-bar-main' },
      h('span', { className: 'rl-autonomy-badge', 'data-testid': 'autonomous-tier-badge' }, t('ws.mode.autonomous')),
      h('span', { className: 'rl-autonomy-status', 'data-testid': 'autonomous-status-label' }, statusLabel),
      h('span', { className: 'rl-autonomy-pill', 'data-testid': 'autonomous-policy-pill' }, t('ws.auto.autonomous.policyShort.' + autonomy.goalPolicy)),
      h(
        'span',
        {
          className: 'rl-autonomy-pill' + (autonomy.goalReached ? ' rl-autonomy-pill-goal' : ''),
          'data-testid': 'autonomous-goal-status',
          title: goalTitle || undefined,
        },
        goalLabel,
      ),
      h(
        'span',
        {
          className: 'rl-autonomy-pill rl-mono' + (recoveryWarn ? ' rl-autonomy-pill-warn' : ''),
          'data-testid': 'autonomous-recovery-progress',
        },
        t('ws.auto.autonomous.recoveries', { used: autonomy.recoveries, max: autonomy.maxRecoveries }),
      ),
      (autonomy.extraPhases > 0 || autonomy.phase > 1)
        ? h(
            'span',
            {
              className: 'rl-autonomy-pill rl-mono',
              'data-testid': 'autonomous-phase-progress',
            },
            t('ws.auto.autonomous.phase', { phase: autonomy.phase, total: 1 + autonomy.extraPhases }),
          )
        : null,
      h('span', { className: 'rl-autonomy-meta rl-mono' }, t('ws.auto.cycles', { count: cycles, max: limits.maxCycles })),
      autonomy.bestNodeId
        ? h(
            'button',
            {
              type: 'button',
              className: 'rl-autonomy-node-btn rl-mono',
              'data-testid': 'autonomous-best-node',
              title: t('ws.auto.autonomous.locateBestNode', { nodeId: autonomy.bestNodeId }),
              onClick: () => { if (typeof onLocateNode === 'function') onLocateNode(autonomy.bestNodeId); },
            },
            t('ws.auto.autonomous.bestNode', { nodeId: autonomy.bestNodeId }),
          )
        : null,
      watchdog.enabled && watchdog.sessionId
        ? h(
            'span',
            {
              className: 'rl-autonomy-pill rl-autonomy-pill-watchdog' + (wdWrapUpActive ? ' rl-autonomy-pill-warn' : ''),
              'data-testid': 'autonomous-watchdog-pill',
              title: watchdog.title || watchdog.sessionId,
            },
            wdWrapUpActive
              ? t('ws.auto.autonomous.watchdog.pillWrapUp', { model: watchdogModelLabel })
              : t('ws.auto.autonomous.watchdog.pill', { model: watchdogModelLabel }),
          )
        : null,
      actionText
        ? h(
            'span',
            {
              className: 'rl-autonomy-action',
              'data-testid': 'autonomous-last-action',
              title: actionText,
            },
            t('ws.auto.autonomous.lastAction', { text: actionText }),
          )
        : null,
    ),
    h(
      'div',
      { className: 'rl-autonomy-bar-actions' },
      watchdog.enabled && watchdog.sessionId && typeof onOpenWatchdog === 'function'
        ? h(LabButton, {
            label: t('ws.auto.autonomous.watchdog.openChat'),
            variant: 'ghost',
            testId: 'autonomous-open-watchdog',
            onClick: () => onOpenWatchdog(watchdog.sessionId),
          })
        : null,
      watchdog.enabled && watchdog.sessionId && typeof onChangeWatchdogModel === 'function'
        ? h(LabButton, {
            label: t('ws.auto.autonomous.watchdog.switchModel'),
            variant: 'ghost',
            disabled: busy === true,
            testId: 'autonomous-switch-watchdog-model',
            onClick: () => {
              setWdProvider(firstString(watchdog.model?.provider));
              setWdModel(firstString(watchdog.model?.model));
              setWdEffort(firstString(watchdog.model?.reasoningEffort));
              setWdPickerOpen((open) => !open);
            },
          })
        : null,
      wdPickerOpen && watchdog.enabled && watchdog.sessionId && typeof onChangeWatchdogModel === 'function'
        ? h(
            'div',
            { className: 'rl-autonomy-watchdog-inline', 'data-testid': 'autonomous-watchdog-model-inline' },
            h(
              'select',
              {
                className: 'rl-select',
                value: wdProvider,
                onChange: (event) => {
                  const nextP = String(event?.target?.value ?? '');
                  setWdProvider(nextP);
                  if (nextP === '') setWdModel('');
                  else setWdModel(modelChoicesOf(modelProviders, nextP, '', t)[0]?.value ?? '');
                },
              },
              providerChoicesOf(modelProviders, wdProvider, t).map((c) => h('option', { key: c.value, value: c.value }, c.label)),
            ),
            wdProvider !== ''
              ? h(
                  'select',
                  {
                    className: 'rl-select',
                    value: wdModel,
                    onChange: (event) => setWdModel(String(event?.target?.value ?? '')),
                  },
                  modelChoicesOf(modelProviders, wdProvider, wdModel, t).map((c) => h('option', { key: c.value, value: c.value }, c.label)),
                )
              : null,
            h(
              'select',
              {
                className: 'rl-select',
                value: wdEffort,
                onChange: (event) => setWdEffort(String(event?.target?.value ?? '')),
              },
              (wdProvider !== '' && wdModel !== ''
                ? modelEffortChoicesOf(modelProviders, modelOptions, wdProvider, wdModel, wdEffort, t)
                : allEffortChoicesOf(modelProviders, modelOptions, wdEffort, t)
              ).map((c) => h('option', { key: c.value, value: c.value }, c.label)),
            ),
            h(LabButton, {
              label: t('common.save'),
              variant: 'primary',
              disabled: busy === true || (wdProvider !== '' && wdModel === ''),
              onClick: () => {
                const nextModel = wdProvider !== '' && wdModel !== ''
                  ? Object.assign({ provider: wdProvider, model: wdModel }, wdEffort !== '' ? { reasoningEffort: wdEffort } : {})
                  : (wdEffort !== '' ? { reasoningEffort: wdEffort } : null);
                setWdPickerOpen(false);
                onChangeWatchdogModel(nextModel);
              },
            }),
          )
        : null,
      status === 'paused' && pauseReason === 'goalReached' && autonomy.bestNodeId && typeof onDeliverBest === 'function'
        ? h(LabButton, {
            label: deliverBusy === true
              ? t('ws.deliver.running')
              : t('ws.auto.autonomous.deliverBest', { nodeId: autonomy.bestNodeId }),
            variant: 'primary',
            disabled: busy === true || deliverBusy === true,
            testId: 'autonomous-deliver-best',
            className: 'rl-autonomy-deliver-btn',
            onClick: () => onDeliverBest(autonomy.bestNodeId),
          })
        : null,
      status === 'paused'
        ? h(LabButton, {
            label: pauseReason === 'goalReached' && autonomy.goalPolicy === 'stop'
              ? t('ws.auto.autonomous.continueOptimize')
              : t('ws.auto.autonomous.resume'),
            variant: pauseReason === 'goalReached' && autonomy.bestNodeId && typeof onDeliverBest === 'function' ? 'ghost' : 'primary',
            disabled: busy === true || deliverBusy === true,
            className: 'rl-autonomy-resume-btn',
            onClick: onResume,
          })
        : null,
      status === 'waiting' && (pendingProposals > 0 || waitingReason === 'awaitingConfirmation')
        ? h(LabButton, {
            label: t('ws.auto.viewPending'),
            variant: 'ghost',
            disabled: busy === true,
            onClick: onViewPending,
          })
        : null,
      h(LabButton, {
        label: t('ws.auto.stop'),
        variant: 'ghost',
        disabled: busy === true,
        className: 'rl-autonomy-stop-btn',
        onClick: onStop,
      }),
    ),
  );
}

/** Auto-mode chip with status, runtime/limits and resume/stop controls. */
function AutoStatusChip({ auto, project, pendingProposals, busy, onResume, onStop, onViewPending, t }) {
  const status = autoStatusOf(auto);
  if (status === 'off') return null;
  const strategy = autoStrategyOf(auto, project);
  const isAutonomous = strategy === 'autonomous';
  const autonomy = isAutonomous ? autoAutonomyOf(auto, project) : null;
  const limits = autoLimitsOf(auto, project);
  const cycles = numberOr(asObject(auto).cycles, 0);
  const startedAt = finiteNumber(asObject(auto).startedAt);
  const elapsed = startedAt === null ? '' : formatDurationBetween(startedAt, null);
  const tokensUsed = numberOr(asObject(auto).tokensUsed, 0);
  const tokensText = limits.maxTokens > 0
    ? ' · ' + t('ws.auto.tokens', { used: formatTokenCount(tokensUsed), max: formatTokenCount(limits.maxTokens) })
    : '';
  const costUsed = numberOr(asObject(auto).costUsed, 0);
  const costText = limits.maxCostUsd > 0
    ? ' · ' + t('ws.auto.cost', { used: formatUsdAmount(costUsed), max: formatUsdAmount(limits.maxCostUsd) })
    : '';
  const autonomyMeta = isAutonomous
    ? [
        t('ws.auto.autonomous.recoveries', { used: autonomy.recoveries, max: autonomy.maxRecoveries }),
        (autonomy.extraPhases > 0 || autonomy.phase > 1)
          ? t('ws.auto.autonomous.phase', { phase: autonomy.phase, total: 1 + autonomy.extraPhases })
          : '',
        autonomy.goalReached ? t('ws.auto.autonomous.goalReached') : '',
        autonomy.lastAction,
      ].filter(Boolean).join(' · ')
    : '';
  let label;
  let meta;
  if (status === 'running') {
    label = t(isAutonomous ? 'ws.auto.autonomous.running' : 'ws.auto.running');
    meta = t('ws.auto.cycles', { count: cycles, max: limits.maxCycles }) + (elapsed ? ' · ' + t('ws.auto.elapsed', { time: elapsed }) : '');
  } else if (status === 'paused') {
    label = t(isAutonomous ? 'ws.auto.autonomous.paused' : 'ws.auto.paused');
    meta = [t(autoPauseLabelKeyOf(autoPauseReasonOf(auto))), autoPauseDetailOf(auto)].filter(Boolean).join(' · ');
  } else {
    label = t(autoWaitingLabelKeyOf(autoWaitingReasonOf(auto)));
    meta = t('ws.auto.viewPending') + ' ' + String(pendingProposals);
  }
  meta = [meta, autonomyMeta].filter(Boolean).join(' · ') + tokensText + costText;
  const actions = [];
  if (status === 'paused') {
    actions.push(h(LabButton, { key: 'resume', label: t(isAutonomous ? 'ws.auto.autonomous.resume' : 'ws.auto.resume'), variant: 'primary', disabled: busy, onClick: onResume }));
    actions.push(h(LabButton, { key: 'stop', label: t('ws.auto.stop'), disabled: busy, onClick: onStop }));
  } else if (status === 'running') {
    actions.push(h(LabButton, { key: 'stop', label: t('ws.auto.stop'), disabled: busy, onClick: onStop }));
  } else if (status === 'waiting') {
    actions.push(h(LabButton, { key: 'view', label: t('ws.auto.viewPending'), disabled: busy, onClick: onViewPending }));
    actions.push(h(LabButton, { key: 'stop', label: t('ws.auto.stop'), disabled: busy, onClick: onStop }));
  }
  return h(
    'span',
    { className: 'rl-auto-chip rl-auto-chip-' + status + (isAutonomous ? ' rl-auto-chip-autonomous' : '') },
    h('span', null, label),
    meta ? h('span', { className: 'rl-auto-meta' }, meta) : null,
    busy ? h('span', { className: 'rl-spinner', 'aria-hidden': true }) : null,
    actions.length > 0 ? h('span', { className: 'rl-auto-actions' }, actions) : null,
  );
}

/** Proposal detail readback for a `proposed` node. */
function ProposalPanel({ proposal, t }) {
  const record = asObject(proposal);
  const rationale = firstString(record?.rationale);
  const infoGain = firstString(record?.expectedInfoGain);
  const runId = firstString(record?.runId);
  return h(
    'div',
    { className: 'rl-proposal-panel' },
    h('p', { className: 'rl-proposal-title' }, t('ws.proposed.title')),
    rationale ? h(LabInfoRow, { label: t('ws.proposed.rationale'), value: rationale }) : null,
    infoGain ? h(LabInfoRow, { label: t('ws.proposed.infoGain'), value: infoGain }) : null,
    finiteNumber(record?.createdAt) !== null
      ? h(LabInfoRow, { label: t('ws.proposed.createdAt'), value: formatDateTime(record?.createdAt, t) })
      : null,
    runId ? h(LabInfoRow, { label: t('ws.proposed.run'), value: runId, mono: true }) : null,
  );
}

/** GC postmortem block shown inside the termination panel. */
function GcPanel({ postmortem, gcRunId, onOpenRun, t }) {
  const record = asObject(postmortem);
  const cause = gcPostmortemTextOf(record, 'cause');
  const summary = gcPostmortemTextOf(record, 'summary');
  const recommendation = gcPostmortemTextOf(record, 'recommendation');
  const leftovers = gcPostmortemListOf(record, 'leftovers');
  const cleanupRequested = record?.cleanupRequested === true
    ? t('ws.termination.yes')
    : record?.cleanupRequested === false ? t('ws.termination.no') : '';
  return h(
    'div',
    { className: 'rl-gc-panel' },
    h('p', { className: 'rl-gc-title' }, t('ws.gc.title')),
    cause ? h(LabInfoRow, { label: t('ws.gc.cause'), value: cause }) : null,
    summary ? h(LabInfoRow, { label: t('ws.gc.summary'), value: summary }) : null,
    recommendation ? h(LabInfoRow, { label: t('ws.gc.recommendation'), value: recommendation }) : null,
    cleanupRequested ? h(LabInfoRow, { label: t('ws.gc.cleanupRequested'), value: cleanupRequested }) : null,
    leftovers.length > 0
      ? h(
          'div',
          { className: 'rl-report-section' },
          h('h4', { className: 'rl-report-section-title' }, t('ws.gc.leftovers')),
          h('ul', { className: 'rl-report-list rl-report-blockers' }, leftovers.map((item, index) => h('li', { key: index }, item))),
        )
      : null,
    gcRunId && typeof onOpenRun === 'function'
      ? h(
          'div',
          { className: 'rl-form-actions' },
          h(LabButton, { label: t('ws.gc.openRun'), variant: 'ghost', onClick: () => onOpenRun(gcRunId) }),
        )
      : null,
  );
}
