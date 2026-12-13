// #region trajectory page
/**
 * Mount the MetaInfer trajectory UI inside the Research Lab panel.
 * The module loader resolves the rewritten assets through the Host bridge;
 * there is no iframe, no second sidebar entry and no second browser origin.
 */
function TrajectoryPage({ onClose, t, project }) {
  const hostRef = React.useRef(null);
  const [error, setError] = React.useState('');
  const projectId = project && typeof project.id === 'string' ? project.id : '';
  const projectName = project ? projectNameOf(project) : '';
  const repoPath = project ? projectRepoPath(project) : '';
  React.useEffect(() => {
    let dispose = null;
    let cancelled = false;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/metainfer/trajectory-assets/trajectory.css';
    document.head.appendChild(link);
    import('/metainfer/trajectory-assets/mount.js')
      .then((module) => {
        if (cancelled || !hostRef.current) return;
        dispose = module.mount(hostRef.current, { projectId, projectName, repoPath });
      })
      .catch((reason) => {
        if (!cancelled) setError(String(reason?.message || reason));
      });
    return () => {
      cancelled = true;
      if (typeof dispose === 'function') dispose();
      link.remove();
    };
  }, [projectId, projectName, repoPath]);
  return h(
    'div',
    { className: 'mirl-trajectory-page' },
    h(LabStyle),
    h('style', null,
      '.mirl-trajectory-page { box-sizing: border-box; display: flex; flex-direction: column; height: 100%; min-height: 0; overflow: hidden; background: var(--dsw-alias-bg-base);'
      + ' --bg: var(--dsw-alias-bg-base); --bg-elev: var(--dsw-alias-bg-layer-1); --panel: var(--dsw-alias-bg-layer-1); --panel-2: var(--dsw-alias-bg-layer-2);'
      + ' --fg: var(--dsw-alias-label-primary); --fg-dim: var(--dsw-alias-label-secondary); --muted: var(--dsw-alias-label-secondary);'
      + ' --border: var(--dsw-alias-border-l2); --border-soft: var(--dsw-alias-border-l1);'
      + ' --accent: var(--dsw-alias-brand-primary); --accent-2: var(--dsw-alias-brand-primary); --purple: #8b5cf6;'
      + ' --ok: #22c55e; --err: #ef4444; --warn: #f59e0b; --idle: var(--dsw-alias-label-secondary);'
      + ' --fs-xs: 11px; --fs-sm: 12px; --fs-md: 13px; --fs-lg: 16px; --fs-mono: 11.5px;'
      + ' --sp-1: 4px; --sp-2: 8px; --sp-3: 12px; --sp-4: 16px; --sp-5: 20px; --sp-8: 32px;'
      + ' --radius-sm: 4px; --radius: 8px; --radius-lg: 12px; --shadow-2: 0 8px 24px rgba(0,0,0,.18); }'
      + '.mirl-trajectory-host { display: flex; flex: 1 1 auto; flex-direction: column; min-height: 0; overflow: auto; }'
      + '.mirl-trajectory-error { margin: 24px; padding: 14px 16px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; line-height: 20px; }'
      + '.mirl-trajectory-bar { display: flex; align-items: center; gap: 8px; flex: none; padding: 8px 14px; border-bottom: 0.5px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); }'),
    h('div', { className: 'mirl-trajectory-bar' },
      h('button', {
        type: 'button',
        className: 'rl-btn rl-btn-ghost',
        onClick: typeof onClose === 'function' ? onClose : undefined,
      }, '← ' + (typeof t === 'function' ? t('trajectory.back') : '返回科研实验台'))),
    error
      ? h('div', { className: 'mirl-trajectory-error', role: 'alert' }, error)
      : h('div', { className: 'mirl-trajectory-host', ref: hostRef }),
  );
}

// #endregion
