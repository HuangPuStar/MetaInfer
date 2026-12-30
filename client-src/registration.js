const exported = {
  inject: ['slots', 'locale', 'sessions', 'uiWorkspace', 'layout', 'sidebarRight'],
  apply(ctx) {
    ctx.effect(
      () => ctx.locale.register(NS, { zh, en }),
      'metainfer-research-lab: dictionaries',
    );
    const t = ctx.locale.bind(NS);
    // Late activation/reapply cannot rely on an old page-injection snapshot.
    void acquireOperatorCredential(t).catch(error => reportClientFault('operator.credentialBootstrap', error));
    const openNativeSession = buildNativeOpener(ctx);
    /** Open a node worktree in DSH's native file sidebar (files + document preview plugins). */
    const openNativeFiles = (sessionId, context) => {
      const result = openNativeSession(sessionId, 'chat', context);
      if (result === null || result === undefined || result?.ok !== true) return result;
      const show = () => {
        try {
          // openTab is keyed to the on-screen Session selected above;
          // openTabIn also covers a Session whose tab store was adopted.
          if (ctx.sidebarRight && typeof ctx.sidebarRight.openTab === 'function') {
            ctx.sidebarRight.openTab('files', { revealIfOpened: true });
          }
          if (ctx.sidebarRight && typeof ctx.sidebarRight.openTabIn === 'function') {
            ctx.sidebarRight.openTabIn(firstString(sessionId), 'files', { revealIfOpened: true });
          }
        } catch (error) {
          reportClientFault('shell.openFiles', error);
          // The native session still opened; a shell without the files tab
          // simply keeps the conversation visible.
        }
      };
      if (typeof setTimeout === 'function') setTimeout(show, 100);
      else show();
      return result;
    };
    /** Retain a private Copilot subagent session for an embedded native Conversation. */
    const retainCopilotSession = (sessionId) => {
      const id = firstString(sessionId);
      if (id === '') return null;
      try {
        if (ctx.sessions === null || ctx.sessions === undefined || typeof ctx.sessions.retain !== 'function') return null;
        // A private Copilot is a durable subagent child; the catalog
        // supplies its exact parent address. Ordinary legacy sessions fall
        // back to their plain id.
        let target = id;
        if (typeof ctx.sessions.subagentAddress === 'function') {
          const address = ctx.sessions.subagentAddress(id);
          if (address !== undefined && address !== null && String(address) !== '') target = address;
        }
        const reference = ctx.sessions.retain(target, { source: 'controllerOperation' });
        return reference !== undefined && reference !== null ? reference : null;
      } catch (error) {
        reportClientFault('shell.retainSession', error);
        return null;
      }
    };
    // Boot recovery happens even when no Lab page is mounted yet: without
    // selecting the main panel the shell stays on its default home view.
    // Only an EXPLICIT deep-link (?project=...) may switch the panel on boot.
    // The persisted last-route fallback must NOT: it is exactly why every DSH
    // cold-start jumped into MetaInfer instead of restoring the conversation
    // the user left (the wave9 "默认进 MetaInfer" complaint). The in-memory
    // labNavigation still keeps the last route so opening the Lab resumes
    // where the user left off.
    const explicitBootRoute = readLabLocation();
    const bootRoute = explicitBootRoute.projectId !== '' ? explicitBootRoute : { ...readBootLabRoute(), __persisted: true };
    if (bootRoute.projectId !== '' && bootRoute.__persisted !== true && ctx.layout !== null && ctx.layout !== undefined
      && typeof ctx.layout.selectPanel === 'function') {
      let bootAttempts = 0;
      const selectBootPanel = () => {
        bootAttempts += 1;
        try {
          ctx.layout.selectPanel(PANEL_ID);
        } catch (error) {
          reportClientFault('shell.selectPanel', error);
          if (bootAttempts < 20 && typeof setTimeout === 'function') setTimeout(selectBootPanel, 50);
        }
      };
      if (typeof setTimeout === 'function') setTimeout(selectBootPanel, 0);
      else selectBootPanel();
    }
    const returnToLab = () => {
      clearNativeReturnTarget();
      try {
        if (ctx.layout !== null && ctx.layout !== undefined && typeof ctx.layout.selectPanel === 'function') {
          ctx.layout.selectPanel(PANEL_ID);
        }
      } catch (error) {
        reportClientFault('shell.returnToLab', error);
      }
    };
    ctx.slots.inject('shell.overlay', () =>
      ctx.slots.register(
        {
          name: 'shell.overlay',
          id: PANEL_ID + '.return',
          order: 80,
          locale: NS,
          inject: () => ({ t, onReturn: returnToLab }),
        },
        LabReturnButton,
      ),
    );

    ctx.slots.inject('main', () =>
      ctx.slots.register(
        {
          name: 'main',
          key: PANEL_ID,
          locale: NS,
          children: { 'metainfer-lab.copilot.scope': { kind: 'single', scope: 'session' } },
          inject: () => ({ t, openNativeSession, openNativeFiles, retainCopilotSession }),
        },
        MetainferLabPage,
      ),
    );

    ctx.slots.inject('sidebar.right.tab.document.actions', () =>
      ctx.slots.register(
        {
          name: 'sidebar.right.tab.document.actions',
          id: 'metainfer-download',
          locale: NS,
          inject: () => ({ t }),
        },
        DocumentDownloadAction,
      ),
    );

    ctx.slots.inject('sidebar.panellist', () =>
      ctx.slots.register(
        {
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 20,
          locale: NS,
          label: () => t('panel'),
        },
        MetainferLabIcon,
      ),
    );

  },
};
// Private component handles for the jsdom smoke test. The flag is only set
// by that test; the Web shell never sees these fields.
if (typeof window !== 'undefined' && window.__METAINFER_TEST__ === true) {
  // Internal renderer entry points used by scripts/dag-canvas-selftest.mjs.
  exported.__dag = { buildDagScene, visibleDagItems, hitTestDag, paintDag, dagTheme, nodeActionsOf, inspectorSectionIndexes, NODE_WINDOW_TABS, replaySnapshot, matchDagNodes, buildLineageReport, renderMarkdownBlocks, walTierOf, summarizeWalTiers, createZAllocator, applyPinnedLayout, pinsForNodes, mergePins, selectionAfterFocus, clampMenuPosition, cameraTravelSpeed, projectPlanePoint, lookPivotMode, pick3DTarget, questionLevels, fitPlaneTile, clusterTree, questionTree, clusterLevels, clusterLevelView, clusterDrillTarget, clusterSubtreeMemberNodes, questionSubtreeAnchorNodes, multiQuestionAnchors, terminalJumpTarget };
  exported.__components = {
    LandingScreen,
    CreateProjectWizard, IntakeModal, DevicePolicyFields,
    MetainferLabPage,
    NodeTraceSection,
    DagCanvas,
    NodeDetailWindow,
    NodeInspector,
    NodeRail,
    WalLogPanel,
    WalDetailDialog,
    CommandPalette,
    FavoritesWindow,
    CollectionsWindow,
    SelectionBar,
    SelectionPill,
    SelectionWindow,
    PlaneBar,
    PlaneTrail,
    LayerRail,
    LayerCanvas,
    GitGraphLayer,
    StackedPlanes,
    OverlayPlanes,
    Plane3DView,
    FamilyPlane,
    InquiryPlane,
    CodePlane,
    NodeTags,
    QuestionsWindow,
    QuestionThreadWindow,
    FormalWorkbenchWindow,
    LibraryWorkbenchWindow,
    LibraryPointsPanel,
    TargetLibraryPanel,
    PromptWindow,
    SlicesWindow,
    NodeQueryWindow,
    AttentionBanner,
    HistoryModal,
    ReplayBar,
    ProjectTabBar,
    ProjectTabPanel,
    ProfilerTab,
    WorkspaceScreen,
    WorkspaceTopBar,
    CompactStatusCluster,
    AutoConfirmModal,
    AutonomousConfirmModal,
    AutonomousStatusBar,
    AutoStatusChip,
    ProjectsPanel,
    DashboardPanel,
    RunsPanel,
    ExplainPanel,
    ProposalPanel,
    GcPanel,
    SettingsModal,
    SettingsTab,
    SessionsTab,
    AuditTab,
    FinishMergeDialog,
    MergeCreateModal,
    SuccessorModal,
    PushDialog,
    DeleteProjectDialog,
    ConfirmDialog,
    AttemptsPanel,
    TrajectoryPage,
    DispatchQueuePanel,
    EventTimelinePanel,
    ClaimEvidencePanel,
    ExpertsTab,
    DisputeTablePanel,
    ObserverPanel,
    RetrospectivePanel,
    ReviewCurationPanel,
    ObservabilityDrawer,
    OperatorCredentialBanner,
  };
  exported.__testing = {
    autoPauseLabelKeyOf, autoPauseDetailOf, autoStrategyOf, autoAutonomyOf, buildAutonomousStartPayload,
    readDevicePolicy, parseDeviceList, deviceDemandIssue, devicePolicyDraft, settingsDraftOf, settingsConfigFromDraft,
    errorHelpers: {
      describeError, formatClientError, formatClientErrorParts, formatStartOutcomeNotice,
      sanitizeErrorDetail, LabRequestError, ERROR_CATALOG, KNOWN_ERROR_KEYS, LabErrorAlert,
    },
    serializeNeedsForWire,
    nodeIsGpuJobOf, nodeRequestedGpuOf, nodeCpuOnlyOf, nodeEffectiveGpuSummaryOf,
    gpuJobHeldGpuOf, gpuJobIsUnconfirmedOf, gpuJobStatusLabelOf, isOnDemandScopeCompatible,
    summarizeGpuJobsByParent, filterDagCanvasGraph, formatParentGpuJobsBadge,
    GpuJobInspectorSection, ParentGpuJobsSection, GpuModeScopeHint,
    LAB_ROUTE_STORAGE_KEY,
    readBootLabRoute,
    restoreBootLabRoute,
    persistLabRoute,
    clearPersistedLabRoute,
  };
}
