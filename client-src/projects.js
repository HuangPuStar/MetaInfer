function CleanupReport({ report, onDismiss, t }) {
  if (!report) return null;
  const refs = report.gitRefs;
  const deleted = asArray(refs?.deleted);
  const kept = asArray(refs?.kept);
  const warnings = asArray(refs?.warnings);
  const incomplete = !refs || kept.length > 0 || warnings.length > 0;
  return h('div', { className: 'rl-cleanup-report', role: incomplete ? 'alert' : 'status' },
    h('div', { className: 'rl-card-head' },
      h('strong', null, t('landing.delete.result', { name: report.name })),
      h(LabButton, { label: '✕', title: t('landing.delete.dismiss'), ariaLabel: t('landing.delete.dismiss'), variant: 'ghost', onClick: onDismiss })),
    h('p', null, t('landing.delete.deletedWorktrees', { count: finiteNumber(report.worktreesRemoved) ?? '—' })),
    !refs ? h('p', null, t('landing.delete.unknown')) : h('p', null, t('landing.delete.deletedRefs', { count: deleted.length })),
    kept.length > 0 ? h('p', null, t('landing.delete.kept') + '\n' + kept.join('\n')) : null,
    warnings.length > 0 ? h('p', { className: 'rl-delete-warning' }, t('landing.delete.warnings') + '\n' + warnings.join('\n')) : null);
}

function LandingScreen({ t, onOpenProject, onCleanup }) {
  const { state, retry, removeProject } = useProjectsData(t);
  const [clusterConfigOpen, setClusterConfigOpen] = React.useState(false);
  const [createOpen, setCreateOpen] = React.useState(false);
  const [intakeOpen, setIntakeOpen] = React.useState(false);
  const [guideOpen, setGuideOpen] = React.useState(false);
  const [deleteTarget, setDeleteTarget] = React.useState(null);
  const [deleteBusy, setDeleteBusy] = React.useState(false);
  const [deleteError, setDeleteError] = React.useState('');

  React.useEffect(() => {
    if (!createOpen && !intakeOpen) return undefined;
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined;
    const onKeyDown = (event) => {
      if (event?.key === 'Escape' && !event.defaultPrevented) {
        setCreateOpen(false);
        setIntakeOpen(false);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [createOpen, intakeOpen]);

  const requestDelete = React.useCallback((project) => {
    setDeleteError('');
    setDeleteTarget(project !== null && typeof project === 'object' ? project : null);
  }, []);
  const cancelDelete = React.useCallback(() => {
    if (deleteBusy) return;
    setDeleteTarget(null);
    setDeleteError('');
  }, [deleteBusy]);
  const confirmDelete = React.useCallback(async (removeWorktrees) => {
    const target = deleteTarget;
    if (target === null) return;
    const id = projectIdOf(target);
    if (!id) return;
    setDeleteBusy(true);
    setDeleteError('');
    try {
      const result = await api.command(
        { type: 'project.delete', projectId: id, removeWorktrees: removeWorktrees === true, removeGitRefs: removeWorktrees === true, humanConfirmed: true },
        undefined,
        t,
      );
      if (removeWorktrees) onCleanup?.({ name: projectNameOf(target) || id, worktreesRemoved: result?.worktreesRemoved, gitRefs: result?.gitRefs });
      removeProject(id);
      setDeleteTarget(null);
    } catch (error) {
      if (isAbortError(error)) return;
      setDeleteError(projectDeleteErrorTextOf(error, t));
    } finally {
      setDeleteBusy(false);
    }
  }, [deleteTarget, removeProject, onCleanup, t]);

  return h(
    'section',
    { className: 'rl-landing', 'data-testid': 'metainfer-research-lab-landing' },
    h(LabStyle),
    h(
      'header',
      { className: 'rl-page-head' },
      h(
        'div',
        { className: 'rl-page-heading' },
        h('h1', { className: 'rl-page-title' }, t('title')),
        h('p', { className: 'rl-page-subtitle' }, t('subtitle')),
      ),
      h(
        'div',
        { className: 'rl-page-actions' },
        h(
          'span',
          { className: 'rl-badge' },
          h('span', { className: 'rl-badge-dot', 'aria-hidden': true }),
          t('badge'),
        ),
        h(LabButton, {
          label: '＋ ' + t('wizard.title'),
          variant: 'primary',
          title: t('wizard.title'),
          onClick: () => setCreateOpen(true),
        }),
        h(LabButton, {
          label: '💬 ' + t('intake.title'),
          variant: 'ghost',
          title: t('intake.title'),
          onClick: () => setIntakeOpen(true),
        }),
        h(LabButton, {
          label: '? ' + t('guide.open'),
          variant: 'ghost',
          title: t('guide.title'),
          onClick: () => setGuideOpen(true),
        }),
        h(LabButton, {
          label: '⚙ ' + t('landing.clusterConfig'),
          variant: 'ghost',
          title: t('ws.clusterConfig.title'),
          onClick: () => setClusterConfigOpen(true),
        }),
      ),
    ),
    h(
      'div',
      { className: 'rl-landing-list' },
      h(ProjectsPanel, { state, onRetry: retry, onOpen: onOpenProject, onDelete: requestDelete, t }),
    ),
    createOpen
      ? h(
          'div',
          { className: 'rl-overlay-layer rl-overlay-layer-top' },
          h(
            'div',
            { className: 'rl-modal rl-modal-wide', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('wizard.title') },
            h(
              'div',
              { className: 'rl-modal-head' },
              h('h2', { className: 'rl-modal-title' }, t('wizard.title')),
              h(LabButton, {
                label: '✕',
                variant: 'ghost',
                title: t('wizard.close'),
                onClick: () => setCreateOpen(false),
              }),
            ),
            h(
              'div',
              { className: 'rl-modal-body' },
              state.phase === 'loading' && !state.health ? h('span', { role: 'status' }, t('common.loading')) : h(CreateProjectWizard, {
                t,
                capabilities: state.health?.executionModes,
                embedded: true,
                onCreated: (projectId) => {
                  setCreateOpen(false);
                  onOpenProject(projectId);
                },
              }),
            ),
          ),
        )
      : null,
    intakeOpen && (state.phase !== 'loading' || state.health)
      ? h(IntakeModal, {
          t,
          capabilities: state.health?.executionModes,
          onClose: () => setIntakeOpen(false),
          onCreated: (projectId) => {
            setIntakeOpen(false);
            onOpenProject(projectId);
          },
        })
      : null,
    guideOpen
      ? h(GuideModal, {
          t,
          onClose: () => setGuideOpen(false),
          onStart: () => {
            setGuideOpen(false);
            setCreateOpen(true);
          },
        })
      : null,
    clusterConfigOpen
      ? h(ClusterConfigModal, {
          onClose: () => setClusterConfigOpen(false),
          onApplied: () => retry(),
          t,
        })
      : null,
    deleteTarget !== null
      ? h(DeleteProjectDialog, {
          canClean: supportsExecutionModes(state.health?.executionModes),
          checkingHost: state.phase === 'loading' && !state.health,
          projectName: projectIdentity(projectNameOf(deleteTarget), projectIdOf(deleteTarget), t) || t('common.unknown'),
          busy: deleteBusy,
          error: deleteError,
          onConfirm: confirmDelete,
          onCancel: cancelDelete,
          t,
        })
      : null,
  );
}

/** Existing project list with loading / error / empty states. */
function ProjectsPanel({ state, onRetry, onOpen, onDelete, t }) {
  const projects = state.projects;
  const health = state.health;
  let body;
  if (state.phase === 'loading' && projects.length === 0) {
    body = h(LabLoading, { label: t('landing.projects.loading') });
  } else if (state.phase === 'error' && projects.length === 0) {
    body = h(
      'div',
      { className: 'rl-field' },
      h('p', { className: 'rl-error-text', role: 'alert' }, state.error || t('landing.projects.error')),
      h(LabButton, { label: t('common.retry'), variant: 'ghost', onClick: onRetry }),
    );
  } else if (projects.length === 0) {
    body = h('p', { className: 'rl-empty-state' }, t('landing.projects.empty'));
  } else {
    body = h(
      'div',
      { className: 'rl-field', role: 'list' },
      projects.map((project, index) =>
        h(ProjectRow, {
          key: projectIdOf(project) || 'project-' + index,
          project,
          stale: state.phase === 'error',
          onOpen,
          onDelete,
          t,
        })),
    );
  }
  let hostChip = null;
  if (health !== null && typeof health === 'object') {
    hostChip = h(
      'span',
      { className: 'rl-chip' },
      t('landing.host.ready') + (firstString(health.version) ? ' · ' + t('landing.host.version', { version: firstString(health.version) }) : ''),
    );
  } else if (state.phase === 'ready') {
    hostChip = h('span', { className: 'rl-chip' }, t('landing.host.down'));
  }
  return h(
    'section',
    { className: 'rl-card', 'aria-label': t('landing.projects.title') },
    h(
      'div',
      { className: 'rl-card-head' },
      h('h2', { className: 'rl-card-title' }, t('landing.projects.title')),
      h('span', { className: 'rl-card-meta' }, t('landing.projects.count', { count: projects.length })),
      h(LabButton, { label: t('common.refresh'), variant: 'ghost', disabled: state.refreshing, onClick: onRetry }),
    ),
    hostChip !== null ? h('div', { className: 'rl-project-chips' }, hostChip) : null,
    state.phase === 'error' && projects.length > 0
      ? h('p', { className: 'rl-error-text', role: 'alert' }, state.error)
      : null,
    body,
  );
}

/** One clickable project summary row with a separate delete action. */
function ProjectRow({ project, stale, onOpen, onDelete, t }) {
  const record = asObject(project);
  const id = projectIdOf(record);
  const name = projectNameOf(record) || id || t('common.unknown');
  const identity = projectIdentity(name, id, t);
  const wait = deviceWaitView(record.deviceWait, t, Date.now(), stale);
  const repoPath = projectRepoPath(record);
  const branch = projectBranch(record);
  const commit = shortCommit(projectBaseCommit(record));
  const mode = record?.mode === 'auto' ? 'auto' : 'manual';
  const isAutonomous = mode === 'auto'
    && (record?.autoStrategy === 'autonomous'
      || record?.strategy === 'autonomous'
      || asObject(record?.autoState).strategy === 'autonomous');
  const count = finiteNumber(record?.nodeCount);
  return h(
    'div',
    { className: 'rl-project-row-wrap', role: 'listitem' },
    h(
      'button',
      {
        type: 'button',
        className: 'rl-project-row',
        onClick: () => onOpen(id),
        'aria-label': t('landing.projects.open') + ': ' + identity + (wait ? ' · ' + wait.text : ''),
      },
      h(
        'span',
        { className: 'rl-project-main' },
        h('span', { className: 'rl-project-heading' },
          h('span', { className: 'rl-project-title', title: identity }, name),
          id && id !== name ? h('span', { className: 'rl-project-id' }, id) : null),
        wait ? h(DeviceWaitNotice, { view: wait }) : null,
        repoPath ? h('span', { className: 'rl-project-path', title: repoPath }, repoPath) : null,
        h(
          'span',
          { className: 'rl-project-chips' },
          branch || commit
            ? h('span', { className: 'rl-chip rl-chip-mono' }, [branch, commit].filter((part) => part !== '').join('@'))
            : null,
          h(
            'span',
            { className: 'rl-chip' + (isAutonomous ? ' rl-chip-autonomous' : '') },
            isAutonomous
              ? t('landing.projects.mode.autonomous')
              : (mode === 'auto' ? t('landing.projects.mode.auto') : t('landing.projects.mode.manual')),
          ),
          count !== null ? h('span', { className: 'rl-chip' }, t('landing.projects.nodes', { count })) : null,
        ),
      ),
      h(
        'span',
        { className: 'rl-project-side' },
        h('span', null, formatDateTime(record?.updatedAt, t)),
        h('span', { className: 'rl-project-open' }, t('landing.projects.open') + ' →'),
      ),
    ),
    h(
      'button',
      {
        type: 'button',
        className: 'rl-project-delete',
        title: t('landing.delete'),
        'aria-label': t('landing.delete') + ': ' + identity,
        onClick: (event) => {
          event?.stopPropagation();
          if (typeof onDelete === 'function') onDelete(project);
        },
      },
      '🗑',
    ),
  );
}
// #endregion
