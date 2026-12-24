/** Large drawer hosting the persistent native Copilot Conversation (or a native fallback). */
function CopilotDrawer({ projectId, onClose, openNativeSession, retainCopilotSession, SessionProvider, renderFactorySlot, modelCatalogProviders = [], t }) {
  const [phase, setPhase] = React.useState('loading');
  const [sessionId, setSessionId] = React.useState('');
  const [reused, setReused] = React.useState(false);
  const [reference, setReference] = React.useState(null);
  const [reason, setReason] = React.useState('');
  const [attempt, setAttempt] = React.useState(0);
  const [sessions, setSessions] = React.useState([]);
  const [parentSessionId, setParentSessionId] = React.useState('');
  const [controllerModel, setControllerModel] = React.useState(null);
  const [modelCatalog, setModelCatalog] = React.useState([]);
  const [nextModelKey, setNextModelKey] = React.useState('');
  const [modelSaving, setModelSaving] = React.useState(false);
  const [modelError, setModelError] = React.useState('');
  const projectConfigRef = React.useRef({});
  const referenceRef = React.useRef(null);
  const requestRef = React.useRef({ sessionId: '', create: false });

  React.useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined;
    const onKeyDown = (event) => {
      if (event?.key !== 'Escape' || event.defaultPrevented) return;
      if (document.querySelector?.('.rl-modal, [role="dialog"]:not(.rl-copilot-native)') !== null) return;
      onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  React.useEffect(() => {
    let alive = true;
    const request = requestRef.current && typeof requestRef.current === 'object' ? requestRef.current : {};
    requestRef.current = { sessionId: '', create: false };
    setPhase('loading');
    setSessionId('');
    setReused(false);
    setReference(null);
    setReason('');
    (async () => {
      try {
        const body = { type: 'project.copilot', projectId };
        if (firstString(request?.sessionId) !== '') body.sessionId = firstString(request?.sessionId);
        if (request?.create === true) body.create = true;
        const data = await api.command(body, undefined, t);
        if (!alive) return;
        const record = asObject(data);
        const id = firstString(record?.sessionId);
        const isReused = record?.reused === true;
        const parent = firstString(record?.parentSessionId);
        const list = asArray(record?.sessions)
          .filter((entry) => entry !== null && typeof entry === 'object' && firstString(entry?.id) !== '')
          .map((entry) => ({
            id: firstString(entry?.id),
            title: firstString(entry?.title) || firstString(entry?.id),
            model: entry?.model !== null && typeof entry?.model === 'object' ? entry.model : null,
            // Legacy root sessions stay listed and are opened natively; new
            // private children are the ones embedded in the drawer.
            legacy: entry?.private === false,
          }));
        setSessions(list);
        setParentSessionId(parent);
        const resolved = record?.controllerModel;
        if (resolved !== null && typeof resolved === 'object') setControllerModel(resolved);
        const recordProject = asObject(record?.project);
        if (recordProject.config !== undefined) projectConfigRef.current = asObject(recordProject.config);
        if (id === '') {
          setPhase('fallback');
          setReason(t('ws.copilot.loadError'));
          return;
        }
        setSessionId(id);
        setReused(isReused);
        const ref = typeof retainCopilotSession === 'function' ? retainCopilotSession(id, parent, attempt) : null;
        if (ref === null || ref === undefined) {
          setPhase('fallback');
          setReason(t('ws.copilot.embedUnavailable'));
          return;
        }
        referenceRef.current = ref;
        setReference(ref);
        try {
          await Promise.resolve(ref.ready);
        } catch (error) {
          if (!alive) return;
          setPhase('fallback');
          setReason(t('ws.copilot.embedFailed') + ': ' + describeError(error, t));
          return;
        }
        if (!alive) return;
        setPhase('ready');
      } catch (error) {
        if (!alive || isAbortError(error)) return;
        setPhase('fallback');
        setReason(describeError(error, t));
      }
    })();
    return () => {
      alive = false;
      const current = referenceRef.current;
      referenceRef.current = null;
      if (current !== null && current !== undefined && typeof current.release === 'function') {
        try {
          current.release();
        } catch (error) {
          reportClientFault('copilot.release', error);
          // release is best-effort
        }
      }
    };
  }, [projectId, attempt, retainCopilotSession, t]);

  const switchCopilotSession = (nextId) => {
    const id = firstString(nextId);
    if (id === '' || id === sessionId) return;
    const picked = sessions.find((entry) => entry?.id === id);
    if (picked?.legacy === true) {
      // A legacy root session keeps its id/history and continues in the
      // native DSH view; embedding it would need a private child.
      const result = typeof openNativeSession === 'function'
        ? openNativeSession(id, 'chat', { projectId, nodeId: '' })
        : null;
      if (result === null || result === undefined || result?.ok !== true) {
        setPhase('fallback');
        setReason(t('ws.copilot.legacyOpenFailed'));
        return;
      }
      onClose();
      return;
    }
    requestRef.current = { sessionId: id, create: false };
    setAttempt((value) => value + 1);
  };
  const createCopilotSession = () => {
    requestRef.current = { sessionId: '', create: true };
    setAttempt((value) => value + 1);
  };
  const currentSessionTitle = (() => {
    for (const entry of sessions) if (entry?.id === sessionId) return entry?.title;
    return '';
  })();
  const currentSessionEntry = sessions.find((entry) => entry?.id === sessionId) ?? null;
  const creationModel = currentSessionEntry?.model !== null && typeof currentSessionEntry?.model === 'object'
    ? currentSessionEntry.model
    : null;
  const modelKeyOf = (value) => value !== null && typeof value === 'object'
    ? `${firstString(value?.provider)}/${firstString(value?.model)}`
    : '';
  // The dropdown lists every provider/model the project catalog advertises;
  // the creation model stays selectable even when it is no longer listed.
  const modelChoices = React.useMemo(() => {
    // The "keep" option shows the actual model in use, not a static label:
    // the operator otherwise cannot tell which model is currently selected
    // without closing the dropdown.
    const currentKey = modelKeyOf(controllerModel) || modelKeyOf(creationModel);
    const choices = [{
      value: '',
      label: currentKey !== ''
        ? t('ws.copilot.model.keepCurrent', { model: currentKey })
        : t('ws.copilot.model.keep'),
    }];
    const seen = new Set();
    for (const provider of asArray(modelCatalogProviders)) {
      for (const model of asArray(provider?.models)) {
        const key = `${firstString(provider?.id)}/${firstString(model?.id)}`;
        if (seen.has(key) || key === '/') continue;
        seen.add(key);
        choices.push({ value: key, label: `${firstString(provider?.name) || firstString(provider?.id)} / ${firstString(model?.name) || firstString(model?.id)}` });
      }
    }
    const creation = modelKeyOf(creationModel);
    if (creation !== '' && !seen.has(creation)) choices.push({ value: creation, label: t('ws.copilot.model.created', { model: creation }) });
    const current = firstString(nextModelKey);
    if (current !== '' && !seen.has(current) && current !== creation) choices.push({ value: current, label: current });
    return choices;
  }, [modelCatalogProviders, controllerModel, creationModel, nextModelKey, t]);
  const saveCopilotModel = async () => {
    const key = firstString(nextModelKey);
    if (key === '' || modelSaving) return;
    const slash = key.indexOf('/');
    if (slash <= 0 || slash === key.length - 1) { setModelError(t('ws.copilot.model.invalid')); return; }
    const provider = key.slice(0, slash);
    const model = key.slice(slash + 1);
    setModelSaving(true);
    setModelError('');
    try {
      const config = projectConfigRef.current;
      const roles = Object.assign({}, asObject(asObject(config.models).roles));
      roles.controller = { provider, model };
      await api.command({
        type: 'project.update', projectId,
        config: { models: { roles }, migration: config.migration },
      }, undefined, t);
      // Apply the new controller model to every live Copilot session now.
      await api.command({ type: 'project.copilot_retune', projectId }, undefined, t).catch(error => { reportClientFault('copilot.retune', error); return null; });
      setControllerModel({ provider, model });
      setNextModelKey('');
      setAttempt((value) => value + 1);
    } catch (error) {
      setModelError(describeError(error, t));
    } finally {
      setModelSaving(false);
    }
  };

  const openNative = (view) => {
    const id = firstString(sessionId);
    if (id === '') return;
    if (typeof openNativeSession === 'function') {
      openNativeSession(id, view === 'trajectory' ? 'trajectory' : 'chat', { projectId, nodeId: '' });
    }
  };
  const fallbackPanel = (message) =>
    h(
      'div',
      { className: 'rl-copilot-native-fallback', role: 'alert' },
      h('p', { className: 'rl-copilot-intro' }, t('ws.copilot.nativeTitle')),
      h('p', { className: 'rl-error-text' }, message),
      h('p', { className: 'rl-hint' }, t('ws.copilot.embedUnavailable')),
      h(
        'div',
        { className: 'rl-form-actions' },
        h(LabButton, {
          label: t('ws.copilot.openNative'),
          variant: 'primary',
          disabled: sessionId === '',
          onClick: () => openNative('chat'),
        }),
        h(LabButton, {
          label: t('ws.copilot.openTrajectory'),
          disabled: sessionId === '',
          onClick: () => openNative('trajectory'),
        }),
        h(LabButton, { label: t('ws.copilot.retry'), variant: 'ghost', onClick: () => setAttempt((value) => value + 1) }),
      ),
    );

  const [probe, setProbe] = React.useState(null);
  // The embedded native body keys its composer-seat CSS on data-content-phase; the
  // factory slot may not forward the prop, so stamp it once the session is mounted.
  React.useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const stamp = () => {
      const root = document.querySelector('.rl-copilot-native');
      const content = root === null ? null : root.querySelector('[data-conversation-content]');
      if (content !== null && content.getAttribute('data-content-phase') !== 'active') {
        content.setAttribute('data-content-phase', 'active');
      }
    };
    stamp();
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(stamp) : 0;
    return () => {
      if (typeof cancelAnimationFrame === 'function' && raf !== 0) cancelAnimationFrame(raf);
    };
  }, [attempt, sessionId]);
  const runLayoutProbe = () => {
    try {
      const root = typeof document === 'undefined' ? null : document.querySelector('.rl-copilot-native');
      const seat = root === null ? null : root.querySelector('[data-composer-seat]');
      const rows = [];
      let cursor = seat;
      for (let guard = 0; cursor !== null && cursor !== undefined && guard < 24; guard += 1) {
        const style = window.getComputedStyle(cursor);
        const rect = cursor.getBoundingClientRect();
        const slot = cursor.getAttribute('data-slot') || cursor.getAttribute('data-conversation-region') || '';
        rows.push(
          `${cursor.tagName.toLowerCase()}${slot === '' ? '' : '[' + slot + ']'} | y=${Math.round(rect.top)} h=${Math.round(rect.height)} | client=${cursor.clientHeight} scroll=${cursor.scrollHeight} | pos=${style.position} ovf=${style.overflowY} disp=${style.display} flex=${style.flex} h=${style.height} | ${String(cursor.className).slice(0, 64)}`,
        );
        if (root !== null && cursor === root) break;
        cursor = cursor.parentElement;
      }
      const text = [
        `window=${window.innerWidth}x${window.innerHeight}`,
        `drawer=${root === null ? 'missing' : Math.round(root.getBoundingClientRect().height)}`,
        ...rows,
      ].join('\n');
      setProbe(text);
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(text).catch(error => reportClientFault('copilot.clipboard', error));
      }
    } catch (error) {
      reportClientFault('copilot.clipboard', error);
      setProbe('probe failed: ' + describeError(error, t));
    }
  };

  let body;
  if (phase === 'loading') {
    body = h('div', { className: 'rl-copilot-native-loading' }, h(LabLoading, { label: t('ws.copilot.loading') }));
  } else if (phase === 'fallback') {
    body = fallbackPanel(reason || t('ws.copilot.loadError'));
  } else if (reference === null || typeof SessionProvider !== 'function' || typeof renderFactorySlot !== 'function') {
    body = fallbackPanel(t('ws.copilot.embedUnavailable'));
  } else {
    body = h(
      CopilotEmbedBoundary,
      {
        renderFallback: (error) => fallbackPanel(t('ws.copilot.embedFailed') + ': ' + describeError(error, t)),
      },
      h(
        SessionProvider,
        { session: reference },
        h('div', { className: 'rl-copilot-native-view' }, renderFactorySlot('conversation.content', { variant: 'embedded', phase: 'active', hero: false })),
      ),
    );
  }
  return h(
    'div',
    { className: 'rl-copilot-native-layer' },
    h('div', { className: 'rl-copilot-native-backdrop', onClick: onClose }),
    h(
      'div',
      { className: 'rl-copilot-native', role: 'dialog', 'aria-label': t('ws.copilot.nativeTitle') },
      h(
        'div',
        { className: 'rl-copilot-native-head' },
        h('span', { className: 'rl-copilot-native-title' }, t('ws.copilot.nativeTitle')),
        h(LabSelect, {
          value: sessionId,
          ariaLabel: t('ws.copilot.sessionPicker'),
          options: sessions.length > 0
            ? sessions.map((entry) => ({ value: entry?.id, label: (entry?.legacy === true ? t('ws.copilot.legacyTag') + ' ' : '') + entry?.title }))
            : [{ value: '', label: t('ws.copilot.noSessions') }],
          onChange: (event) => switchCopilotSession(event?.target.value),
        }),
        h(
          'span',
          { className: 'rl-copilot-model', 'data-testid': 'copilot-model-row' },
          h('span', { className: 'rl-hint' }, t('ws.copilot.model.label')),
          h('span', { className: 'rl-chip rl-chip-mono', title: modelKeyOf(controllerModel) || t('ws.copilot.model.current') },
            controllerModel !== null && typeof controllerModel === 'object'
              ? `${firstString(controllerModel?.provider)}/${firstString(controllerModel?.model)}${firstString(controllerModel?.reasoningEffort) !== '' ? ' · ' + firstString(controllerModel?.reasoningEffort) : ''}`
              : t('ws.copilot.model.unknown')),
          creationModel !== null && modelKeyOf(creationModel) !== modelKeyOf(controllerModel)
            ? h('span', { className: 'rl-chip', title: t('ws.copilot.model.createdAt') }, t('ws.copilot.model.createdAt') + ': ' + modelKeyOf(creationModel))
            : null,
          h(LabSelect, {
            value: nextModelKey,
            ariaLabel: t('ws.copilot.model.switch'),
            options: modelChoices,
            onChange: (event) => { setNextModelKey(event?.target.value); setModelError(''); },
          }),
          h(LabButton, {
            label: t('ws.copilot.model.save'),
            variant: 'ghost',
            disabled: nextModelKey === '' || modelSaving,
            onClick: saveCopilotModel,
          }),
          modelError !== '' ? h('span', { className: 'rl-error' }, modelError) : null,
        ),
        h(LabButton, {
          label: t('ws.copilot.newSession'),
          variant: 'ghost',
          disabled: phase === 'loading',
          onClick: () => createCopilotSession(),
        }),
        reused ? h('span', { className: 'rl-chip' }, t('ws.copilot.reused')) : (sessionId !== '' ? h('span', { className: 'rl-chip' }, t('ws.copilot.created')) : null),
        currentSessionTitle !== '' ? h('span', { className: 'rl-chip' }, currentSessionTitle) : null,
        sessionId !== '' ? h('span', { className: 'rl-chip rl-chip-mono' }, sessionId) : null,
        h('span', { className: 'rl-hint rl-copilot-native-hint' }, t('ws.copilot.embeddedHint')),
        h(LabButton, {
          label: t('ws.copilot.openNative'),
          variant: 'ghost',
          disabled: sessionId === '',
          onClick: () => openNative('chat'),
        }),
        h(LabButton, {
          label: t('ws.copilot.openTrajectory'),
          variant: 'ghost',
          disabled: sessionId === '',
          onClick: () => openNative('trajectory'),
        }),
        h(LabButton, {
          label: t('ws.copilot.layoutProbe'),
          variant: 'ghost',
          title: t('ws.copilot.layoutProbeHint'),
          onClick: runLayoutProbe,
        }),
        h(LabButton, { label: '✕', variant: 'ghost', title: t('ws.copilot.close'), onClick: onClose }),
      ),
      probe === null ? null : h('pre', { className: 'rl-copilot-probe', title: 'Click to close', onClick: () => setProbe(null) }, probe),
      h('div', { className: 'rl-copilot-native-body' }, body),
    ),
  );
}
