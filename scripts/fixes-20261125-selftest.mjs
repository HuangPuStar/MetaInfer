#!/usr/bin/env node
/**
 * Contract guard for the 2026-11-25 batch (AFD 22h run defect list):
 *  - multi-parent merge commits each parent step and never reports a false clean
 *  - a failed merge preparation fails the node instead of starting a worker
 *  - running attempts checkpoint their worktree and commit once before a timeout
 *  - successor's "parent not completed" error code no longer says "sealed"
 *  - the agent tool schema exposes `prompt` for successor
 *  - retry surfaces a structural candidate block as the real reason
 *  - auto resume after a wall-clock pause starts a new window
 *  - nodes_page returns planning fields unless `full` is requested
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const read = (name) => readFileSync(join(here, '..', name), 'utf8');
const runtime = read('host/runtime.js');
const service = read('host/lab-service.js');
const tool = read('host/agent-tool.js');
const auto = read('host/auto.js');
const orch = read('host/orchestrator.js');
const client = read('client.js');
let checks = 0;
const check = (name, ok) => { assert.ok(ok, name); checks += 1; console.log('ok   ' + name); };

check('each merged parent is committed before the next merge', /const step = await git\.finishMergeInWorktree\(node\.git\.worktreePath, `dshex\(\$\{node\.id\}\): merge parent \$\{other\.id\} \(prepare\)`\);/.test(runtime));
check('merge preparation reports failures instead of clean', /state: openConflicts\.length > 0 \? 'conflict' : failure \? 'failed' : 'clean'/.test(runtime));
check('a failed merge preparation fails the node', /merge_prepare_failed/.test(runtime));
check('running attempts checkpoint on a timer', /WIP_CHECKPOINT_MS = 10 \* 60_000/.test(runtime) && /entry\.wipTimer = setInterval/.test(runtime));
check('a timeout commits a final checkpoint', /details\.stage === 'timeout'[\s\S]{0,400}checkpoint before/.test(runtime));
check('successor uses node_not_completed_source', /node_not_completed_source/.test(orch) && !/node_not_sealed_source/.test(orch));
check('agent tool exposes prompt for successor', /prompt: \{ type: 'string', description: 'for successor/.test(tool));
check('retry surfaces the structural candidate block', /blocked: \$\{relevant\.code\} - \$\{relevant\.reason\}/.test(service));
check('auto resume starts a new wall-clock window', /const wasWallClock = state\.pauseReason === 'maxWallClock';/.test(auto) && /if \(wasWallClock \|\| !state\.startedAt\) state\.startedAt = Date\.now\(\);/.test(auto));
check('nodes_page is compact unless full is requested', /const nodes = input\?\.full === true \? page : page\.map/.test(service));
check('nodes_page full flag is documented', /full: \{ type: 'boolean', description: 'for nodes_page/.test(tool));
check('merge state failed has translations', /"ws\.merge\.state\.failed": "合并失败"/.test(client) && /"ws\.merge\.state\.failed": "Merge failed"/.test(client));
check('runtime exposes requeueWithNeeds', /requeueWithNeeds,/.test(runtime) && /async function requeueWithNeeds\(projectId, nodeId, needs, reason = 'needs_changed'\)/.test(runtime));
check('requeue terminates the attempt without auto-upgrade', /\['cancel', 'dispose', 'preempted', 'requeue'\]\.includes\(kind\)/.test(runtime));
check('editing needs on a running node delegates to requeue', /runtime\.requeueWithNeeds\(projectId, nodeId, checkedNeeds\.needs, 'needs_changed'\)/.test(service));
check('advisor nodes in a pooled project must declare needs', /needs_required/.test(orch) && /spec\.cpuOnly !== true/.test(orch));
check('agent tool and advisor schema accept cpuOnly', /cpuOnly: \{ type: 'boolean'/.test(tool) && /cpuOnly: \{ type: 'boolean' \}/.test(orch));
const registry = read('host/experts/registry.js');
const activation = read('host/experts/activation.js');
const models = read('host/models.js');
check('built-in experts inherit the install model instead of hard-coding deepseek', /model: null, \/\/ inherit/.test(registry) && !/provider: 'deepseek'/.test(registry));
check('roster resolution never invents a provider', !/\?\? 'deepseek'/.test(activation));
check('registered provider routes are enumerable', /export async function registeredProviderIds\(ctx\)/.test(models));
check('an unregistered expert provider falls back to the project/default model', /provider "\$\{expert\.model\?\.provider\}" is not registered/.test(orch));
check('hiring without an explicit model stores no model override', /provider && model \? \{ provider, model \} : \{\}/.test(service));
check('running needs can shrink in place', /async function shrinkNeeds\(projectId, nodeId, needs, reason = 'needs_shrunk'\)/.test(runtime) && /needs_increase_requires_readmission/.test(runtime));
check('shrinking releases the quota delta on the held record', /held\[key\] = Math\.max\(0, Number\(held\[key\] \?\? 0\) - released\)/.test(runtime));
check('the service routes decreases to shrink and increases to requeue', /await runtime\.shrinkNeeds\(projectId, nodeId, checkedNeeds\.needs, 'needs_shrunk'\)/.test(service));
check('lease TTL is configurable and swept with a warning before release', /leaseTtlMinutes: integer\(input\.leaseTtlMinutes/.test(service) && /async function sweepLeaseTtl\(nowMs = Date\.now\(\)\)/.test(runtime) && /node\/lease_idle_warning/.test(runtime) && /lease TTL expired/.test(runtime));

check('canvas search box is wired to a centering lookup', /className: 'rl-canvas-search'/.test(client) && /const runSearch = React\.useCallback/.test(client) && /centerOnNode\(id\)/.test(client) && /searchMatches/.test(client));
check('canvas search is keyword based and testable', /function matchDagNodes\(items, query\)/.test(client) && /node\.prompt,/.test(client) && /node\.reportText,/.test(client));
check('the task list follows the node number', /const idOrdinal = \(node\) =>/.test(client) && /idOrdinal\(left\) - idOrdinal\(right\)/.test(client));
check('search has a highlight ring and shortcuts', /highlightIds: searchMatches/.test(client) && /setLineDash/.test(client) && /event\.key === '\/'/.test(client));

check('cancelling a running node asks for confirmation first', /const \[cancelRequest, setCancelRequest\]/.test(client) && /setCancelRequest\(\{ nodeId \}\)/.test(client) && /ws\.cancel\.confirmTitle/.test(client));
check('the cancel confirmation sends humanConfirmed', /runNodeCommand\('node\.cancel', request\.nodeId, \{ humanConfirmed: true \}\)/.test(client));
check('humanDirect covers every irreversible action', /context\.humanDirect === true && IRREVERSIBLE_ACTIONS\.includes\(action\)/.test(read('host/kernel/claims.js')));

check('the project menu escapes the clipped topbar', /rl-topbar-menu-open/.test(client) && /projectMenuOpen \? 'rl-topbar rl-topbar-menu-open' : 'rl-topbar'/.test(client));

check('waiting shows the Host reason instead of a flat approval message', /autoWaitingLabelKeyOf/.test(client) && /ws\.auto\.waiting\.capacityFull/.test(client) && /ws\.auto\.waiting\.awaitingGpu/.test(client));
check('known gate errors get a human message', /KNOWN_ERROR_KEYS/.test(client) && /error\.code\.human_confirmation_required/.test(client));

const promptsSrc = read('host/prompts.js');
const gitSrc = read('host/git-engine.js');
check('the default worker prefix carries the disk policy', /Disk policy \(hard requirement/.test(promptsSrc) && /NEVER copy raw captures/.test(promptsSrc));
check('the commit guard refuses oversized untracked artifacts', /artifact_too_large/.test(gitSrc) && /maxFileMb/.test(gitSrc) && /untrackedFiles/.test(gitSrc));
check('default repository excludes are installed and never committed', /ensureRepoExcludes/.test(gitSrc) && /info\/exclude/.test(gitSrc) && /profile\//.test(gitSrc));
check('the node report declares artifacts with sizes', /artifacts: \{/.test(runtime) && /sizeBytes/.test(runtime));
check('disk audit and cleanup actions exist', /async function diskReport\(projectId\)/.test(service) && /async function diskPrune\(projectId, input = \{\}\)/.test(service) && /disk_report/.test(read('host/agent-tool.js')));
check('terminal disk warnings are recorded', /diskWarning/.test(runtime) && /maxUntrackedMb/.test(runtime));

check('the settings page can pin a role thinking effort', /modelField\('worker', 'workerProvider', 'workerModel', 'workerEffort'\)/.test(client) && /ws\.settings\.model\.effort/.test(client));
check('models.defaultEffort defaults to max and degrades gracefully', /models\.defaultEffort = .*\?\? 'max'/.test(service) && /projectDefaultEffort/.test(read('host/models.js')) && /effortFallbackFrom/.test(read('host/models.js')));
check('a saved role effort reaches the model ref', /roles\[role\] = \{ provider: p, model: m, \.\.\.\(e \? \{ reasoningEffort: e \} : \{\}\) \}/.test(client));

check('needs keys are validated against the project pools in the service path', /unknown resource: \$\{name\} \(available:/.test(service));
check('a project can forbid multi-parent merges', /mergePolicy: \{/.test(service) && /merge_disabled/.test(service) && /merge_disabled/.test(orch));

check('auto resume reads wasWallClock before clearing the reason', /const wasWallClock = state\.pauseReason === 'maxWallClock';/.test(read('host/auto.js')) && /if \(wasWallClock \|\| !state\.startedAt\) state\.startedAt = Date\.now\(\);/.test(read('host/auto.js')));
check('needs.machines without a fleet fails fast', /fleet_unavailable/.test(service) && /no fleet inventory is registered/.test(service));

check('host slots count live attempts, not stale claims', /slotsUsed:live\.length/.test(read('host/dispatch/host-budget.js')) && /persistent-owner/.test(read('host/dispatch/host-budget.js')));
check('boot clears stale ownership on planned/terminal nodes', /node\/ownership_cleared/.test(read('host/reconcile.js')));
check('ghost attempts are reaped', /async function sweepGhostAttempts/.test(runtime) && /ghost_attempt/.test(runtime));
check('provider quota exhaustion pauses as quota_backoff', /provider_quota_exhausted/.test(read('host/role-errors.js')) && /quotaFailureOf/.test(read('host/auto.js')) && /nextLocalMidnight/.test(read('host/auto.js')));
check('a stale settings save cannot erase pools', /poolsChanged/.test(client) && /poolsFingerprint/.test(client));
check('workers are told to clean up their services', /Clean up before you finish/.test(read('host/prompts.js')));

check('the model catalog advertises adapter reasoning efforts', /resolveCapabilities\(ctx, provider\.id, model\.id\)/.test(read('host/models.js')) && /defaultEffort/.test(read('host/models.js')));
check('effort selects use the model gears with a generic fallback', /GENERIC_EFFORTS/.test(client) && /modelEffortsOf\(/.test(client) && /allEffortChoicesOf\(/.test(client));

check('a role can pin only its thinking effort', /else if \(e\) roles\[role\] = \{ reasoningEffort: e \}/.test(client) && /effort-only ref is valid/.test(read('host/models.js')));
check('provider and model must be given together', /provider and model must be provided together/.test(service));

check('shrinking needs keeps the Host reservation vector in sync', /next\.hostBudgetReservation = \{ \.\.\.next\.hostBudgetReservation, resources \}/.test(runtime));
check('quota accounting follows live owners', /for \(const row of live\) for/.test(read('host/dispatch/host-budget.js')));
check('set_priority accepts the documented nested shape', /const requestedClass = input\?\.class \?\? nestedPriority\.class/.test(service));

check('project mode persists with autoState', /set: \{ \.\.\.\(typeof project\.mode === 'string'/.test(read('host/auto.js')));
check('a requeued node drops the dead start ownership', /if \(requeued\) \{\s*delete node\.claim/.test(read('host/reconcile.js')));
check('defaults are 60 minutes and 1024 nodes', /nodeTimeoutMinutes \?\? 60/.test(service) && /maxNodes \?\? 1024/.test(service) && /maxNodes: 1024/.test(client));
check('a settings save without pool edits does not demand pools', /config\.resourcePools !== undefined && Object\.keys\(config\.resourcePools\)\.length === 0/.test(client));
check('the running count opens a node dropdown', /rl-compact-running-toggle/.test(client) && /rl-running-menu/.test(client) && /onLocateNode/.test(client));

check('a legacy project config write passes the migration gate', /legacyDefault/.test(read('host/kernel/mutations.js')) && /nextMigration\.phase === 2/.test(read('host/kernel/mutations.js')));
check('the expert role timeout is configurable', /CONFIGURABLE_ROLE_TIMEOUTS = new Set\(\['branch', 'lead', 'advisor', 'expert'\]\)/.test(read('host/orchestrator.js')));

check('copilot sessions record their creation model', /controllerModel: resolveModelSelection\(ctx, project, null, 'controller'\)/.test(service) && /model: \{ provider: model\.provider, model: model\.model/.test(service));
check('copilot_retune re-applies the controller model to live sessions', /copilot_retune/.test(service) && /retuneCopilotSessions/.test(service) && /copilot_retune/.test(read('host/agent-tool.js')) && /copilot_retune: 'write'/.test(read('host/kernel/policy.js')));
check('the Copilot drawer exposes a next-turn model switch', /copilot-model-row/.test(client) && /ws\.copilot\.model\.switch/.test(client) && /saveCopilotModel/.test(client));

check('the settings save writes config.models.roles', /models\.roles = roles;/.test(client) && /roles\[role\] = \{ provider: p, model: m/.test(client));
check('the host merges config.models.roles on update_project', /if \(input\.models\.roles !== undefined\)/.test(service) && /unknown model role/.test(service));

check('the explain cause chain resolves causes outside the window', /findOutside\(walkedId\)/.test(read('host/observability/explain.js')) && /outsideWindow = true/.test(read('host/observability/explain.js')));
check('the client asks for a wide explain window', /window=50000/.test(client));

check('selecting a node highlights ancestors plus first-level children', /EVERY ancestor of the selected node plus its direct/.test(client) && /parentsOf\.get\(selectedId\) \?\? \[\]/.test(client));
check('multi-parent merge nodes show every ancestor chain', /directParents = \[\.\.\.new Set\(\[\.\.\.\(parentOf\.get\(selectedId\) \?\? \[\]\)\]\)\]/.test(client) && /entry\.chain/.test(client));
check('the lineage report is downloadable from the inspector', /buildLineageReport\(project, id, nodes, edges, t\)/.test(client) && /lineage-actions/.test(client) && /lineage-\' \+ selectedId \+ \'\.md/.test(client));

check('the lineage report previews in-app without a download', /function LineageModal/.test(client) && /renderMarkdownBlocks/.test(client) && /ws\.lineage\.preview/.test(client));

check('terminal nodes drop Host ownership at boot', /terminal node still holds Host ownership/.test(read('host/reconcile.js')));
check('auto_stop cancels running attempts', /cancelRunning !== false/.test(service) && /reason: 'auto_stop'/.test(service));
check('transient worker failures auto-retry with the same model', /maybeAutoRetry/.test(runtime) && /RETRYABLE_WORKER_CODES/.test(runtime) && /autoRetry/.test(service));
check('deadlock restores a deferred child to p2 instead of pausing forever', /deadlock fallback restored/.test(read('host/auto.js')) && /auto\/deadlock_restored/.test(read('host/auto.js')));
check('a resolved merge conflict is committed by the host', /mergeResolutionOf/.test(runtime) && /committedBy: 'host'/.test(runtime));
check('build byproducts are repo-excluded by default', /__pycache__/.test(read('host/git-engine.js')) && /\*\.so/.test(read('host/git-engine.js')) && /\*\.pyc/.test(read('host/git-engine.js')));

check('the lineage accent pass paints edges between chain nodes', /onLine = related !== null && related\.has\(segment\.from\) && related\.has\(segment\.to\)/.test(client));
check('the lineage window is movable and resizable', /setLineageBox\(\(previous\) => \(\{ \.\.\.previous, \.\.\.patch \}\)\)/.test(client));
check('the lineage report includes run results', /ws\.lineage\.attempts/.test(client) && /entry\.totalTokens/.test(client) && /entry\.headCommit/.test(client));
check('the active window tab is visibly marked', /rl-node-window-tab-active::after/.test(client) && /rl-node-window-title', title: String/.test(client));

check('completed-unmet nodes show 未达成 not 已完成', /nodeDisplayStatusOf/.test(client) && /completed_unmet/.test(client) && /status\.completed_unmet/.test(client));
check('the cancel dialog covers every non-terminal status', /status !== 'completed' && status !== 'failed' && status !== 'cancelled'/.test(client));
check('a ghost run can be cancelled directly', /ghost-cancel:/.test(runtime) && /cancelled a running node with no live Host attempt/.test(runtime));
check('the lead prompt pushes decomposition of big tasks', /Decompose big goals/.test(read('host/orchestrator.js')) && /runningAtRiskNodes/.test(read('host/orchestrator.js')));

check('the copilot keep option shows the current model', /keepCurrent/.test(client) && /modelKeyOf\(controllerModel\) \|\| modelKeyOf\(creationModel\)/.test(client));

check('merge commits carry the lab identity fallback', /identity\.push\('-c', `user\.email=\$\{GIT_IDENTITY\.email\}`\)/.test(read('host/git-engine.js')) && /userName\.code !== 0 \|\| userName\.stdout\.trim\(\) === ''/.test(read('host/git-engine.js')));
check('prepareMerge records merged and missing parents', /conflictedParent = other\.id;/.test(runtime) && /deferred behind open conflict/.test(runtime) && /missingParents/.test(runtime));
check('a merge timed out after commit upgrades to completed', /probeMergeCommit/.test(runtime) && /merge completed in the worktree before the timebox fired/.test(runtime));
check('finish_merge is idempotent for committed merges', /idempotent: true/.test(runtime));
check('finish continues parents deferred behind a conflict', /merge parent \$\{parentId\} \(finish\)/.test(runtime));
check('state output bounds the intents history', /boundedIntents/.test(service) && /_intentsTruncated/.test(service));
check('auto_start preserves the cumulative cycle ledger', /cyclesTotal/.test(read('host/auto.js')) && /windowRestarts/.test(read('host/auto.js')) && /firstStartedAt/.test(read('host/auto.js')));

check('a host-committed merge closes the node instead of idling', /Close the loop: a Host-committed merge is DONE/.test(runtime) && /return await hostFinish\(entry,/.test(runtime));
check('host-lane terminal transitions fire onTerminated', /onTerminated\?\.\(entry\.projectId/.test(runtime));
check('the auto driver wakes on terminal events', /auto\?\.notifyChange\(projectId\)/.test(read('index.js')));
check('a hung planning cycle is bounded and recorded', /cycle_timeout/.test(read('host/auto.js')) && /auto\/tick_error/.test(read('host/auto.js')) && /roleTimeoutMs\(project, 'lead'\)/.test(read('host/auto.js')));

check('every worktree carries the lab identity in local config', /ensureWorktreeIdentity/.test(read('host/git-engine.js')) && /config', '--local', '--get', 'user\.name'/.test(read('host/git-engine.js')));

check('the onTerminated backfill only dispatches for auto projects', /if \(store\.getProject\(projectId\)\?\.mode === 'auto'\) autoDispatch/.test(read('index.js')));
check('preset regexes accept digits (lab-sandbox-worker-v2)', /lab-\[a-z0-9-\]\+/.test(read('scripts/plugin-smoke-child.mjs')) && /lab-\[a-z0-9-\]\+/.test(read('scripts/hierarchy-selftest.mjs')));

check('STALE_NO_WRITE gets a bounded retry and retryable flag', /answerCode=\(\)=>answer\.code\?\?answer\.reason/.test(read('host/dispatch/host-admission.js')) && /out\.startOutcome\.retryable=true/.test(read('host/dispatch/host-admission.js')));
check('the budget broker preserves code as a first-class field', /code:reservation\.code\?\?null/.test(read('host/dispatch/budget-broker.js')));

check('startNode retries a retryable held outcome once', /Caller-side double safety/.test(service) && /outcome\?\.retryable === true/.test(service));

check('append-only conflicts resolve via the union driver in info/attributes', /ensureUnionMergeAttributes/.test(runtime) && /NOTES\.md merge=union/.test(runtime) && /results\/\* merge=union/.test(runtime));

check("proposals referencing unreachable nodes are accepted with a warning (bug 47: prose citations must not starve the driver)", /referenceWarning/.test(read("host/orchestrator.js")) && /export function unreachableNodeReferences/.test(read("host/orchestrator.js")) && !/unreachable_node_reference/.test(read("host/orchestrator.js")));

check('lead escalations dedup by fingerprint within an epoch', /escalationFingerprint/.test(read('host/orchestrator.js')) && /deduped: true/.test(read('host/orchestrator.js')) && /kind: 'lead_escalation'/.test(read('host/orchestrator.js')));

check('bound no-effect reservations are swept after a TTL', /no_effect_released/.test(runtime) && /reservationNoEffectTtlMinutes/.test(runtime) && /bound\/reserved reservation with effectStarted=false/.test(runtime));
check('the no-effect idle fallback uses reservation.createdAt', /staleReservation\.createdAt \?\? stored\.timestamps\?\.updatedAt/.test(runtime));

check('the no-effect TTL key is registered in normalizeConfig', /reservationNoEffectTtlMinutes: integer/.test(service));
check('unknown config keys surface as warnings instead of vanishing', /unknown config keys dropped/.test(service));
check('a test-only fault injection can produce bound no-effect reservations', /METAINFER_FAULT === 'no-effect-after-bind'/.test(runtime) && /FAULT_INJECTED_NO_EFFECT/.test(runtime));

check('a merge with the same parent set is rejected as duplicate', /merge_duplicate/.test(read('host/orchestrator.js')) && /parentsMoved/.test(read('host/orchestrator.js')));
check('an unsupported project default effort downgrades to the nearest weaker gear', /GEAR_ORDER = \['off', 'minimal', 'low', 'medium', 'high', 'max'\]/.test(read('host/models.js')) && /rank\(gear\) <= requested/.test(read('host/models.js')));
check('an effort downgrade is visible on the attempt and the started event', /effortFallbackFrom: selection\.effortFallbackFrom/.test(runtime) && /model_effort_fallback/.test(runtime));

check('running timebox extension is exempt from execution_in_use', /!extendingRunningTimebox && \(node\.claim \|\| node\.admission/.test(service));
check('a timeout with a checkpoint commit auto-retries', /stage === 'timeout'/.test(runtime) && /hasCheckpoint/.test(runtime) && /the whole arm as noProgress/.test(runtime));

const storeSrc = read('host/store.js');
check('boot only switches the panel for an explicit deep-link, not the persisted last route (默认进 MetaInfer fix)', /explicitBootRoute/.test(client) && /__persisted/.test(client));
check('the hot event table default is small so storageDomain.open stays fast', /hotEvents: cfg\?\.kernel\?\.hotEvents \?\? 1_000/.test(storeSrc));
// wave16 supersedes the hot-table model: events are no longer a DSH table, so
// there is no activation drain and no lazily-indexed hot tail. The invariants
// that replaced them: boot touches nothing event-shaped, and a page read is a
// seq-range read across the three sources.
check('boot never calls the event compaction (wave16)', /drainEvents/.test(read('index.js')) === false);
check('the old per-record event table is no longer declared to DSH', (() => {
  const declared = /export const DOMAIN_TABLE_NAMES = Object\.freeze\(\[([\s\S]*?)\]\);/.exec(storeSrc);
  return Boolean(declared) && !/'events'/.test(declared[1]);
})());
check('pageEvents reads a seq range across segment, legacy JSON and the project store', /function pageEvents/.test(storeSrc) && /readEventRange\(projectId/.test(storeSrc) && /ensureEvents\(projectId\)/.test(storeSrc) === false);

const budgetWriter = read('host/dispatch/host-budget-writer.js');
const hostAdmission = read('host/dispatch/host-admission.js');
const hostBudget = read('host/dispatch/host-budget.js');
check('a grace-expired terminal reservation can be force-released without touching the normal cleanup gate (wave14)', /forceTerminalRelease/.test(budgetWriter) && /forceTerminalRelease/.test(hostBudget) && /releaseOrphanTerminal/.test(hostAdmission));
check('the reaper sweeps terminal nodes that still hold a reservation past a TTL', /terminal_reservation_released/.test(runtime) && /terminalReservationTtlMinutes/.test(runtime));
check('the terminal-reservation TTL is a registered config key', /terminalReservationTtlMinutes/.test(service));

console.log(`\nfixes-20261125-selftest: ${checks} checks passed`);
