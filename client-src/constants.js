// #region constants
/** Key shared by the `main` page and its `sidebar.panellist` icon entry. */
const PANEL_ID = 'metainfer-research-lab';
/** Client locale namespace owned by this plugin. */
const NS = 'metainferLab';

/** Host routes, always fetched as relative URLs so mount prefixes keep working. */
const ROUTES = {
  models: 'api/metainfer-research-lab/models',
  cluster: 'api/metainfer-research-lab/cluster',
  clusterConfig: 'api/metainfer-research-lab/cluster/config',
  health: 'api/metainfer-research-lab/health',
  operatorCredential: 'api/metainfer-research-lab/operator/credential',
  projects: 'api/metainfer-research-lab/projects',
  repo: 'api/metainfer-research-lab/repo',
  repoPrepare: 'api/metainfer-research-lab/repo/prepare',
  git: 'api/metainfer-research-lab/git',
  gitInstall: 'api/metainfer-research-lab/git/install',
  state: 'api/metainfer-research-lab/state',
  events: 'api/metainfer-research-lab/events',
  replay: 'api/metainfer-research-lab/replay',
  wal: 'api/metainfer-research-lab/wal',
  favorites: 'api/metainfer-research-lab/favorites',
  search: 'api/metainfer-research-lab/search',
  collections: 'api/metainfer-research-lab/collections',
  attributes: 'api/metainfer-research-lab/attributes',
  questions: 'api/metainfer-research-lab/questions',
  slices: 'api/metainfer-research-lab/slices',
  nodeQuery: 'api/metainfer-research-lab/node-query',
  namespaces: 'api/metainfer-research-lab/namespaces',
  commands: 'api/metainfer-research-lab/commands',
  runs: 'api/metainfer-research-lab/runs',
  execution: 'api/metainfer-research-lab/execution',
  dashboard: 'api/metainfer-research-lab/dashboard',
  dashboardRefresh: 'api/metainfer-research-lab/dashboard/refresh',
  dashboardChat: 'api/metainfer-research-lab/dashboard/chat',
  dashboardLayout: 'api/metainfer-research-lab/dashboard/layout',
  filesInfo: 'api/metainfer-research-lab/files/info',
  facts: 'api/metainfer-research-lab/status',
  metrics: 'api/metainfer-research-lab/metrics',
  experts: 'api/metainfer-research-lab/experts',
  copilot: 'api/metainfer-research-lab/copilot',
  intents: 'api/metainfer-research-lab/intents',
  disputes: 'api/metainfer-research-lab/disputes',
  disputeClasses: 'api/metainfer-research-lab/disputes/classes',
  observer: 'api/metainfer-research-lab/observer',
  observe: 'api/metainfer-research-lab/observe',
  eventsWait: 'api/metainfer-research-lab/events/wait',
  rotations: 'api/metainfer-research-lab/rotations',
  arbitrate: 'api/metainfer-research-lab/arbitrate',
  budgets: 'api/metainfer-research-lab/budgets',
  reviews: 'api/metainfer-research-lab/reviews',
  retrospective: 'api/metainfer-research-lab/retrospective',
  node: 'api/metainfer-research-lab/node',
  explain: 'api/metainfer-research-lab/explain',
  filesDownload: 'api/metainfer-research-lab/files/download',
  trace: 'api/metainfer-research-lab/trace',
  chat: 'api/metainfer-research-lab/chat',
};

/** Poll cadence while the page is visible. */
const POLL_STATE_MS = 1500;
/** Copilot 打开时的慢速状态检查间隔：被遮挡的工作区不再按 1.5s 轮询。 */
const PAUSED_POLL_MS = 15000;
const POLL_EVENTS_MS = 2000;
/** Transcript drawer cadence while it is open and the page is visible. */
/** Runs panel cadence while it is open (state/events keep 1500/2000ms). */
const RUNS_POLL_MS = 2000;
const POLL_CLUSTER_MS = 2000;
/** Error backoff steps (1.5s → 3s → 5s, capped at the last step). */
const BACKOFF_MS = [1500, 3000, 5000];
/** Activity log keeps only the newest entries. */
const MAX_LOG_EVENTS = 200;
/** In-memory compatibility globals; authority comes only from bootstrap. */
const OPERATOR_TOKEN_GLOBAL = '__METAINFER_OPERATOR_TOKEN__';
const OPERATOR_ISSUED_AT_GLOBAL = '__METAINFER_OPERATOR_ISSUED_AT__';
const OPERATOR_ISSUE_EVENT = 'metainfer:operator-required';
const OPERATOR_READY_EVENT = 'metainfer:operator-ready';

/** DAG canvas geometry (layer = column, one node per row cell). */
const NODE_W = 260;
const NODE_H = 84;
const GAP_X = 72;
const GAP_Y = 28;
const CANVAS_PAD = 80;
/** Allow very dense DAGs to shrink almost completely; fit() can still raise it. */
const MIN_ZOOM = 0.01;
const MAX_ZOOM = 1.5;
const FIT_PAD = 48;

/** Status order used by the left rail and by fallback normalization. */
const STATUS_ORDER = ['proposed', 'planned', 'running', 'completed', 'failed', 'cancelled'];

/** Wizard defaults; the Host applies the same defaults server-side. */
const DEFAULT_CONFIG = {
  maxRunningNodes: 4,
  maxNodes: 1024,
  nodeTimeoutMinutes: 60,
  maxNodeTimeoutMinutes: 240,
};
/** Documented limit used before a project config is available. */
const FALLBACK_MAX_TIMEOUT_MINUTES = 240;

/** Known Host event types mapped to locale keys; unknown types render raw. */
const EVENT_LABEL_KEYS = {
  // Host M1 emits `domain/verb` types; dotted variants are tolerated too.
  'project/created': 'log.type.project.created',
  'project/edited': 'log.type.project.updated',
  'project/updated': 'log.type.project.updated',
  'node/created': 'log.type.node.created',
  'node/edited': 'log.type.node.edited',
  'node/proposed': 'log.type.node.proposed',
  'node/approved': 'log.type.node.approved',
  'node/rejected': 'log.type.node.rejected',
  'node/started': 'log.type.node.started',
  'node/completed': 'log.type.node.completed',
  'node/failed': 'log.type.node.failed',
  'node/cancelled': 'log.type.node.cancelled',
  'node/messaged': 'log.type.node.messaged',
  'node/terminated': 'log.type.node.terminated',
  'node/sealed': 'log.type.node.sealed',
  'node/resource_waiting': 'log.type.node/resource_waiting',
  'node/resource_granted': 'log.type.node/resource_granted',
  'node/resource_lost': 'log.type.node/resource_lost',
  'node/escalated': 'log.type.node/escalated',
  'node/model_changed': 'log.type.node/model_changed',
  'node/retried': 'log.type.node.retried',
  'cycle/started': 'log.type.cycle.started',
  'cycle/finished': 'log.type.cycle.finished',
  'advisor/started': 'log.type.advisor.started',
  'advisor/finished': 'log.type.advisor.finished',
  'scheduler/started': 'log.type.scheduler.started',
  'scheduler/finished': 'log.type.scheduler.finished',
  'gc/started': 'log.type.gc.started',
  'gc/finished': 'log.type.gc.finished',
  'auto/started': 'log.type.auto.started',
  'auto/stopped': 'log.type.auto.stopped',
  'auto/resumed': 'log.type.auto.resumed',
  'auto/paused': 'log.type.auto.paused',
  'auto/recovery_started': 'log.type.auto.recovery_started',
  'auto/recovery_created': 'log.type.auto.recovery_created',
  'auto/decision': 'log.type.auto.decision',
  'auto/goal_reached': 'log.type.auto.goal_reached',
  'auto/goal_infeasible': 'log.type.auto.goal_infeasible',
  'auto/goal_plateau': 'log.type.auto.goal_plateau',
  'auto/goal_check': 'log.type.auto.goal_check',
  'auto/recovery_backoff': 'log.type.auto.recovery_backoff',
  'auto/approval': 'log.type.auto.approval',
  'auto/restart_resumed': 'log.type.auto.restart_resumed',
  'auto/phase_started': 'log.type.auto.phase_started',
  'auto/wait_timeout': 'log.type.auto.wait_timeout',
  'auto/postmortem': 'log.type.auto.postmortem',
  'auto/cache_pruned': 'log.type.auto.cache_pruned',
  'auto/artifacts_pruned': 'log.type.auto.artifacts_pruned',
  'auto/deferred_archived': 'log.type.auto.deferred_archived',
  'auto/stale_proposals_archived': 'log.type.auto.stale_proposals_archived',
  'auto/governance_gates_swept': 'log.type.auto.governance_gates_swept',
  'auto/delivery_fallback_branch': 'log.type.auto.delivery_fallback_branch',
  'cycle/completed': 'log.type.cycle.completed',
  'project.created': 'log.type.project.created',
  'project.updated': 'log.type.project.updated',
  'node.created': 'log.type.node.created',
  'node.edited': 'log.type.node.edited',
  'node.proposed': 'log.type.node.proposed',
  'node.approved': 'log.type.node.approved',
  'node.rejected': 'log.type.node.rejected',
  'node.started': 'log.type.node.started',
  'node.completed': 'log.type.node.completed',
  'node.failed': 'log.type.node.failed',
  'node.cancelled': 'log.type.node.cancelled',
  'cycle.completed': 'log.type.cycle.completed',
  'auto.started': 'log.type.auto.started',
  'auto.stopped': 'log.type.auto.stopped',
  'node.sealed': 'log.type.node.sealed',
  'node.resource_waiting': 'log.type.node/resource_waiting',
  'node.resource_granted': 'log.type.node/resource_granted',
  'node.resource_lost': 'log.type.node/resource_lost',
  'node.escalated': 'log.type.node/escalated',
  'node.model_changed': 'log.type.node/model_changed',
  'node.retried': 'log.type.node.retried',
  'cycle.started': 'log.type.cycle.started',
  'cycle.finished': 'log.type.cycle.finished',
  'advisor.started': 'log.type.advisor.started',
  'advisor.finished': 'log.type.advisor.finished',
  'scheduler.started': 'log.type.scheduler.started',
  'scheduler.finished': 'log.type.scheduler.finished',
  'gc.started': 'log.type.gc.started',
  'gc.finished': 'log.type.gc.finished',
  'auto.resumed': 'log.type.auto.resumed',
  'auto.paused': 'log.type.auto.paused',
  'auto.recovery_started': 'log.type.auto.recovery_started',
  'auto.recovery_created': 'log.type.auto.recovery_created',
  'auto.decision': 'log.type.auto.decision',
  'auto.goal_reached': 'log.type.auto.goal_reached',
  'auto.goal_infeasible': 'log.type.auto.goal_infeasible',
  'auto.goal_plateau': 'log.type.auto.goal_plateau',
  'auto.goal_check': 'log.type.auto.goal_check',
  'auto.recovery_backoff': 'log.type.auto.recovery_backoff',
  'auto.approval': 'log.type.auto.approval',
  'auto.restart_resumed': 'log.type.auto.restart_resumed',
  'auto.phase_started': 'log.type.auto.phase_started',
  'auto.wait_timeout': 'log.type.auto.wait_timeout',
  'auto.postmortem': 'log.type.auto.postmortem',
  'auto.cache_pruned': 'log.type.auto.cache_pruned',
  'auto.artifacts_pruned': 'log.type.auto.artifacts_pruned',
  'auto.deferred_archived': 'log.type.auto.deferred_archived',
  'auto.stale_proposals_archived': 'log.type.auto.stale_proposals_archived',
  'auto.governance_gates_swept': 'log.type.auto.governance_gates_swept',
  'auto.delivery_fallback_branch': 'log.type.auto.delivery_fallback_branch',
};

/** Monospace stack the Host uses for ids, paths and hashes. */
const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
// #endregion
