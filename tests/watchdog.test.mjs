import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';
import { openStore } from '../host/store.js';
import { createKernel } from '../host/kernel/instance.js';
import { createAutoController } from '../host/auto.js';
import { createLabService } from '../host/lab-service.js';
import { registerAgentTool } from '../host/agent-tool.js';
import {
  classifyTurnEnd,
  createWatchdogManager,
  extractUserMessageRpcId,
  hasInteractiveWatchdogActivity,
  hasUnsettledWatchdogWork,
  inspectPauseTurnOutcome,
  isSignificantWatchdogEvent,
  normalizeWatchdogOptions,
  WATCHDOG_CHECK_INTERVAL_MS,
  WATCHDOG_DEFAULT_CHECK_INTERVAL_MINUTES,
  WATCHDOG_PAUSE_MAX_POST_DRAIN,
  WATCHDOG_PAUSE_MAX_RETRIES,
  WATCHDOG_PAUSE_SCAN_LIMIT,
  WATCHDOG_PRESET,
  WATCHDOG_WAIT_DEFAULT_SECONDS,
} from '../host/lab/watchdog.js';
import {
  actorForSession,
  actorFromToolExecution,
  assertWatchdogProjectPatchAllowed,
  authorizeAction,
  authorizeWatchdogRequest,
  watchdogBoundProjectId,
} from '../host/kernel/policy.js';
import { autonomousPlanningInstruction } from '../host/experts/autonomous-review.js';
import { hasUnsettledOwner } from '../host/autonomy.js';
import { faultSnapshot } from '../host/observability/faults.js';
import { normalizeConfig } from '../host/lab/config.js';
import { INTERNAL_MODE_PRESET_IDS } from '../host/mode-visibility.js';
import { REQUIRED_PRESETS } from '../host/role-presets.js';

const BASE_COMMIT = 'a'.repeat(40);
const COMMIT_1 = 'b'.repeat(40);
const DEFAULT_EXEC = { profile: 'dsh', driver: 'dsh' };

async function makeStore(t) {
  const root = await mkdtemp(join(tmpdir(), 'mi-watchdog-'));
  const store = await openStore(storeContext(memoryDomain(), {
    kernel: {
      walFile: join(root, 'wal.sqlite'),
      eventStoreRoot: join(root, 'events'),
      eventArchiveRoot: join(root, 'archive'),
      legacyEventsDir: join(root, 'legacy'),
    },
  }));
  const kernel = createKernel({ store });
  t.after(async () => {
    kernel.dispose();
    await store.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, store, kernel };
}

function makeFakeDshCtx() {
  const liveAgents = new Map();
  const persistedSessions = new Map();
  const createdSpecs = [];
  const attached = [];
  const renamed = [];
  const mountedPresets = [];
  const workspaces = [
    {
      id: 'ws-a',
      path: '/repo/a',
      sessionIds: [],
      async attachSession(sid) {
        this.sessionIds.push(sid);
        attached.push({ workspaceId: this.id, sessionId: sid });
      },
    },
    {
      id: 'ws-b',
      path: '/repo/b',
      sessionIds: [],
      async attachSession(sid) {
        this.sessionIds.push(sid);
        attached.push({ workspaceId: this.id, sessionId: sid });
      },
    },
  ];
  const makeAgent = (sessionId, meta, agentOptions) => {
    const selectedModels = [{ ...agentOptions }];
    const messages = [];
    // Mirror real @deepseek-ai/dsh-session SessionStore.prepare(): ONLY fixed
    // SessionHeader fields survive; custom meta keys are stripped and fields are
    // flat on `session.header` (no `header.meta` wrapper).
    const header = Object.freeze({
      version: 4,
      id: sessionId,
      createdAt: Date.now(),
      ...(meta?.cwd !== undefined ? { cwd: meta.cwd } : {}),
      ...(meta?.parentSession !== undefined ? { parentSession: meta.parentSession } : {}),
      isSeeded: meta?.isSeeded ?? false,
      ...(meta?.origin !== undefined ? { origin: meta.origin } : {}),
      ...(meta?.delegationDepth !== undefined ? { delegationDepth: meta.delegationDepth } : {}),
      ...(meta?.agentPreset !== undefined ? { agentPreset: meta.agentPreset } : {}),
    });
    const agent = {
      id: sessionId,
      status: 'idle',
      inbox: { nextTurn: [], nextStep: [] },
      session: { id: sessionId, header },
      model: {
        select(sel) { selectedModels.push({ ...sel }); },
        current() { return selectedModels.at(-1); },
      },
      selectedModels,
      messages,
      followup(msg) { messages.push(msg); },
      steer(msg) { messages.push({ ...msg, steered: true }); },
    };
    return agent;
  };
  const ctx = {
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' }),
    },
    agentPresets: {
      async mount(_agentCtx, presetId) { mountedPresets.push(presetId); },
    },
    agents: {
      get(id) { return liveAgents.get(id) ?? null; },
      async create({ sessionId, meta, agentOptions, setup }) {
        createdSpecs.push({ sessionId, meta, agentOptions });
        const agent = makeAgent(sessionId, meta, agentOptions);
        if (typeof setup === 'function') await setup({}, agent);
        liveAgents.set(sessionId, agent);
        persistedSessions.set(sessionId, { meta: { ...meta }, agentOptions: { ...agentOptions } });
        return { agent };
      },
      async resume({ resumeSessionId, agentOptions, setup }) {
        const saved = persistedSessions.get(resumeSessionId);
        if (!saved) throw new Error(`unknown session ${resumeSessionId}`);
        const agent = makeAgent(resumeSessionId, saved.meta, agentOptions ?? saved.agentOptions);
        if (typeof setup === 'function') await setup({}, agent);
        liveAgents.set(resumeSessionId, agent);
        return { agent };
      },
    },
    get(serviceName) {
      if (serviceName === 'workspaceRegistry') return { list: () => workspaces };
      if (serviceName === 'sessionTitle') {
        return {
          rename(session, title) {
            renamed.push({ sessionId: session.id, title });
            return { title, eventSeq: 1 };
          },
        };
      }
      return null;
    },
    // Test helpers
    evictLive(sessionId) { liveAgents.delete(sessionId); },
    liveAgents,
    createdSpecs,
    attached,
    renamed,
    mountedPresets,
    workspaces,
  };
  return ctx;
}

test('WDOG-1: preset registration and strict 4-category security policy enforcement', () => {
  assert.equal(REQUIRED_PRESETS.watchdog, WATCHDOG_PRESET);
  assert.ok(INTERNAL_MODE_PRESET_IDS.includes(WATCHDOG_PRESET));

  const exec = {
    agent: {
      session: {
        id: 'sess-wd-1',
        header: { meta: { agentPreset: WATCHDOG_PRESET, watchdogProjectId: 'p-bound' } },
      },
    },
  };
  const actor = actorFromToolExecution(exec);
  assert.equal(actor.preset, WATCHDOG_PRESET);
  assert.equal(actor.kind, 'human', 'lab-watchdog acts as an audited human delegate');
  assert.equal(watchdogBoundProjectId(exec), 'p-bound');

  // Category 1 (danger), 2 (cross-project/create), 3 (remote push), 4 (framework admin / GPU direct)
  const forbidden = [
    'delete_project',
    'cluster_config_update',
    'projects',
    'create_project',
    'intake_read',
    'intake_patch',
    'intake_ready',
    'intake_start',
    'intake_message',
    'intake_confirm',
    'intake_discard',
    'push_project',
    'advance_migration',
    'curator_reset',
    'expert_delete',
    'expert_fire',
    'gpu_job_run',
  ];
  for (const action of forbidden) {
    const res = authorizeAction(actor, action);
    assert.equal(res.ok, false, `lab-watchdog must be denied ${action}`);
    assert.equal(res.code, 'forbidden_action');
  }

  // Allowed human-delegate operational actions (including local deliver_to_main, decisions, wrap-up)
  const allowed = [
    'state', 'get_node', 'dag_map', 'dag_diff', 'observe', 'transcript', 'node_files', 'explain_node',
    'approve_node', 'reject_node', 'resolve_high_review', 'arbitrate',
    'update_node', 'set_priority', 'successor', 'create_merge', 'finish_merge',
    'start_node', 'retry_node', 'escalate_node', 'cancel_node', 'message_node',
    'disk_prune', 'update_project', 'auto_resume', 'auto_stop', 'auto_start',
    'deliver_to_main', 'watchdog_wait', 'watchdog_guidance',
  ];
  for (const action of allowed) {
    const res = authorizeAction(actor, action);
    assert.equal(res.ok, true, `lab-watchdog must be allowed ${action}: ${JSON.stringify(res)}`);
  }

  // Cross-project isolation
  assert.equal(authorizeWatchdogRequest(actor, { action: 'state', projectId: 'p-bound' }, exec).ok, true);
  assert.equal(authorizeWatchdogRequest(actor, { action: 'state', projectId: 'p-other' }, exec).code, 'forbidden_project');
  assert.equal(authorizeWatchdogRequest(actor, { action: 'state' }, exec).code, 'forbidden_project');
  assert.equal(authorizeWatchdogRequest(actor, { action: 'health' }, exec).ok, true);
  assert.equal(authorizeWatchdogRequest(actor, { action: 'cluster' }, exec).ok, true);

  // Safety-boundary & hard-budget patch guard on update_project
  for (const badPatch of [
    { config: { devicePolicy: { physicalDevices: [0, 1] } } },
    { config: { executionMode: 'local' } },
    { config: { resourcePools: { gpu: 8 } } },
    { config: { auto: { maxWallClockMs: 999_999_999 } } },
    { config: { auto: { maxTotalWallClockMs: 999_999_999 } } },
    { config: { auto: { maxCostUsd: 9999 } } },
    { config: { auto: { maxTokens: 999_999_999 } } },
    { config: { auto: { hardWallClockStop: false } } },
  ]) {
    const patchRes = assertWatchdogProjectPatchAllowed(badPatch);
    assert.equal(patchRes.ok, false, `must reject unsafe patch ${JSON.stringify(badPatch)}`);
    assert.equal(patchRes.code, 'forbidden_watchdog_patch');
  }
  assert.equal(assertWatchdogProjectPatchAllowed({ brief: 'updated note', config: { auto: { autoDeliverBest: true } } }).ok, true);
  assert.equal(actorForSession({ agentPreset: WATCHDOG_PRESET, sessionId: 's' }).kind, 'human');
});

test('WDOG-2: 1:1 per-project external top-level DSH session creation, reuse across runs, and model override/live switch', async (t) => {
  const { root, store, kernel } = await makeStore(t);
  const ctx = makeFakeDshCtx();

  for (const [id, name, repoPath, model] of [
    ['p-a', 'Kernel Opt A', '/repo/a', { provider: 'deepseek', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' }],
    ['p-b', 'Kernel Opt B', '/repo/b', { provider: 'openai', model: 'gpt-5', reasoningEffort: 'high' }],
  ]) {
    await store.saveProject({
      id,
      name,
      brief: `Optimize ${name}`,
      mode: 'manual',
      revision: 1,
      repo: { path: repoPath, worktreeRoot: join(root, id), baseCommit: BASE_COMMIT },
      counters: { nodes: 0, nextNodeSeq: 1, eventSeq: 0 },
      config: normalizeConfig({
        executionMode: 'local',
        resourcePools: { gpu: 1 },
        models: { default: model },
        auto: { maxWallClockMs: 4 * 60 * 60_000 },
      }),
    });
    kernel.load(id);
  }

  const auto = createAutoController({
    store,
    kernel,
    dispatchOnce: async () => ({ started: 0, skipped: [] }),
    orchestrator: {
      step: async () => ({ created: [], started: [], errors: [], cycle: { id: 'c1' } }),
      autonomousReview: async () => ({ action: 'continue', sourceId: '', reason: 'ok', runId: 'r1' }),
      cancelProjectRuns: async () => {},
    },
  });
  t.after(() => auto.dispose());

  const commitProjectFields = async (projectId, fields) => {
    const res = await kernel.executor.commit(projectId, {
      actor: { kind: 'system', id: 'test' },
      causeId: `patch:${projectId}:${Date.now()}`,
      mutations: [{ op: 'project.update', set: fields }],
    });
    assert.equal(res.ok, true);
  };

  const wd = createWatchdogManager({
    ctx,
    store,
    kernel,
    auto,
    requireProject: (pid) => store.getProject(pid),
    commitProjectFields,
    observerSnapshot: () => ({}),
    waitForEvents: async (pid, { after }) => ({ events: [], next: after ?? 0, cursor: after ?? 0, timedOut: true, escalation: null }),
    tickIntervalMs: 0,
  });
  t.after(() => wd.dispose());

  // 1. Project A first start: creates top-level external DSH conversation inheriting project's default model.
  await auto.start('p-a', { strategy: 'autonomous', autonomy: { goal: 'Speed up GEMM', goalPolicy: 'optimize' } });
  const startA1 = await wd.startWatchdog('p-a', { enabled: true, wrapUpMinutes: 30 });
  assert.equal(startA1.reused, false);
  assert.equal(startA1.dispatched, true);
  assert.ok(startA1.sessionId);

  const specA = ctx.createdSpecs[0];
  assert.equal(specA.meta.agentPreset, WATCHDOG_PRESET);
  assert.equal(specA.meta.origin, undefined, 'external DSH Watchdog must NOT be hidden as origin=subagent');
  assert.equal(specA.meta.parentSession, undefined, 'external DSH Watchdog must be a top-level session');
  assert.equal(wd.projectIdForSession(startA1.sessionId), 'p-a');
  assert.equal(wd.projectIdForSession('nonexistent-session'), null);
  assert.deepEqual(specA.agentOptions, { provider: 'deepseek', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' });
  assert.ok(ctx.attached.some((row) => row.workspaceId === 'ws-a' && row.sessionId === startA1.sessionId));
  assert.ok(ctx.renamed.some((row) => row.sessionId === startA1.sessionId && row.title === '[Watchdog] Kernel Opt A'));
  assert.equal(ctx.liveAgents.get(startA1.sessionId).messages.length, 1);

  // 2. Project B gets its own separate Watchdog conversation.
  await auto.start('p-b', { strategy: 'autonomous', autonomy: { goal: 'Speed up Conv', goalPolicy: 'optimize' } });
  const startB = await wd.startWatchdog('p-b', { enabled: true });
  assert.equal(startB.reused, false);
  assert.notEqual(startB.sessionId, startA1.sessionId);
  assert.equal(ctx.createdSpecs[1].agentOptions.model, 'gpt-5');

  // 3. Stopping and restarting Project A (even after cold eviction) REUSES the exact same Watchdog session
  //    and applies a user-overridden model!
  await wd.stopWatchdog('p-a');
  ctx.evictLive(startA1.sessionId);
  const startA2 = await wd.startWatchdog('p-a', {
    enabled: true,
    wrapUpMinutes: 45,
    model: { provider: 'anthropic', model: 'claude-opus-4', reasoningEffort: 'high' },
  });
  assert.equal(startA2.reused, true, 'same project must reuse its existing Watchdog conversation');
  assert.equal(startA2.sessionId, startA1.sessionId);
  assert.equal(ctx.createdSpecs.length, 2, 'must not create a third DSH session');
  const liveA = ctx.liveAgents.get(startA1.sessionId);
  assert.deepEqual(liveA.model.current(), { provider: 'anthropic', model: 'claude-opus-4', reasoningEffort: 'high' });
  assert.equal(store.getProject('p-a').watchdog.wrapUpMinutes, 45);

  // 4. Live model switch updates the active Watchdog conversation immediately.
  const switched = await wd.updateWatchdogModel('p-a', { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'medium' });
  assert.equal(switched.liveApplied, true);
  assert.deepEqual(liveA.model.current(), { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'medium' });
  assert.equal(store.getProject('p-a').watchdog.resolvedModel.model, 'deepseek-reasoner');
});

test('WDOG-3: watchdog_guidance injects wrap-up steering into planning, watchdog_wait reports countdown, and supervisor maintains continuous watch', async (t) => {
  const { root, store, kernel } = await makeStore(t);
  const ctx = makeFakeDshCtx();
  const projectId = 'p-wrap';
  await store.saveProject({
    id: projectId,
    name: 'WrapUp Lab',
    brief: 'Optimize BW1000 kernel',
    mode: 'manual',
    revision: 1,
    repo: { path: '/repo/a', worktreeRoot: join(root, 'wt'), baseCommit: BASE_COMMIT },
    counters: { nodes: 1, nextNodeSeq: 2, eventSeq: 0 },
    config: normalizeConfig({
      executionMode: 'local',
      resourcePools: { gpu: 1 },
      models: { default: { provider: 'deepseek', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' } },
      auto: { maxWallClockMs: 4 * 60 * 60_000 },
    }),
  });
  await store.saveNode(projectId, {
    id: 'n-0001',
    projectId,
    rev: 1,
    status: 'running',
    title: 'Active GEMM kernel',
    prompt: 'optimize',
    execution: DEFAULT_EXEC,
    needs: { gpu: 1 },
    timeboxMs: 30 * 60_000,
    deadlineAt: Date.now() + 20 * 60_000,
    git: { baseCommit: BASE_COMMIT },
    timestamps: { createdAt: Date.now() - 10 * 60_000, startedAt: Date.now() - 10 * 60_000 },
  });
  kernel.load(projectId);

  const auto = createAutoController({
    store,
    kernel,
    dispatchOnce: async () => ({ started: 0, skipped: [] }),
    orchestrator: {
      step: async () => ({ created: [], started: [], errors: [], cycle: { id: 'c1' } }),
      autonomousReview: async () => ({ action: 'continue', sourceId: '', reason: 'ok', runId: 'r1' }),
      cancelProjectRuns: async () => {},
    },
  });
  t.after(() => auto.dispose());

  const service = createLabService({
    ctx,
    store,
    git: {},
    runtime: { cancel: async () => ({}), start: async () => ({}) },
    transcript: { read: async () => ({ events: [] }) },
    orchestrator: {
      step: async () => ({ created: [], started: [], errors: [], cycle: { id: 'c1' } }),
      autonomousReview: async () => ({ action: 'continue', sourceId: '', reason: 'ok', runId: 'r1' }),
      cancelProjectRuns: async () => {},
    },
    auto,
    kernel,
  });
  t.after(() => service.disposeWatchdogSupervisor());
  service.startWatchdogSupervisor();

  // Start Full Auto WITH Watchdog via service.autoStart!
  const started = await service.autoStart(projectId, {
    strategy: 'autonomous',
    autonomy: { goal: 'Achieve >= 2.0x speedup', goalPolicy: 'optimize' },
    watchdog: { enabled: true, wrapUpMinutes: 30 },
  });
  assert.ok(started.watchdog?.sessionId);
  const wdSessionId = started.watchdog.sessionId;
  const liveAgent = ctx.liveAgents.get(wdSessionId);
  // Real DSH ToolRunContext passes the live Agent whose session.header has NO
  // custom watchdogProjectId and NO header.meta — only flat standard header fields!
  assert.equal(liveAgent.session.header.agentPreset, WATCHDOG_PRESET);
  assert.equal(liveAgent.session.header.watchdogProjectId, undefined);
  assert.equal(liveAgent.session.header.meta, undefined);
  const wdExec = { agent: liveAgent };

  // Also test through the actual registered `metainfer_lab` DSH agent tool!
  let registeredTool = null;
  registerAgentTool({ tools: { register(def) { registeredTool = def; return () => {}; } } }, service);
  assert.ok(registeredTool, 'registerAgentTool must register metainfer_lab');
  const callTool = async (args, exec = wdExec) => JSON.parse((await registeredTool.execute(args, exec)).result);

  // Watchdog agentTool enforces cross-project & dangerous action denials end-to-end.
  await assert.rejects(
    () => service.agentTool({ action: 'delete_project', projectId }, wdExec),
    (err) => err?.code === 'forbidden_action',
  );
  await assert.rejects(
    () => service.agentTool({ action: 'state', projectId: 'other-project' }, wdExec),
    (err) => err?.code === 'forbidden_project',
  );
  await assert.rejects(
    () => service.agentTool({ action: 'update_project', projectId, config: { auto: { maxWallClockMs: 999999999 } } }, wdExec),
    (err) => err?.code === 'forbidden_watchdog_patch',
  );
  const toolForbiddenOther = await callTool({ action: 'watchdog_wait', projectId: 'other-project', afterSeq: 0, timeoutSeconds: 5 });
  assert.equal(toolForbiddenOther.error?.code, 'forbidden_project');
  const toolUnboundSession = await callTool(
    { action: 'watchdog_wait', projectId, afterSeq: 0, timeoutSeconds: 5 },
    { agent: { id: 'rogue-wd', session: { id: 'rogue-wd', header: { version: 4, id: 'rogue-wd', agentPreset: WATCHDOG_PRESET } } } },
  );
  assert.equal(toolUnboundSession.error?.code, 'forbidden_project', 'unbound lab-watchdog session must fail closed');

  // Watchdog writes wrap-up guidance via registered metainfer_lab({ action: 'watchdog_guidance' }).
  const guidanceRes = await callTool({
    action: 'watchdog_guidance',
    projectId,
    wrapUp: true,
    guidance: '距离4小时上限不足30分钟，停止探索新架构，集中验证并合并当前最优核函数。',
  });
  assert.equal(guidanceRes.ok, true);
  assert.equal(guidanceRes.watchdogGuidance.wrapUp, true);

  // Verify autonomousPlanningInstruction immediately embeds wrap-up mode & Watchdog guidance!
  const instruction = autonomousPlanningInstruction(store.getProject(projectId));
  assert.match(instruction, /TIME-BUDGET WRAP-UP MODE ACTIVE/);
  assert.match(instruction, /距离4小时上限不足30分钟/);

  // Verify watchdog_wait succeeds through registered metainfer_lab even with stripped DSH SessionHeader!
  const waitRes = await callTool({ action: 'watchdog_wait', projectId, afterSeq: 0, timeoutSeconds: 5 });
  assert.equal(waitRes.ok, true);
  assert.equal(waitRes.shouldStopWatching, false);
  assert.equal(waitRes.wallBudget.configured, true);
  assert.equal(waitRes.wallBudget.wrapUpMinutes, 30);
  assert.equal(waitRes.wallBudget.wrapUpActive, true);
  assert.equal(waitRes.runningNodes.length, 1);
  assert.equal(waitRes.runningNodes[0].id, 'n-0001');

  // Verify companion supervisor emits wrapup event & wakes idle Watchdog when simulated clock enters T-25min!
  const beforeMsgs = liveAgent.messages.length;
  const wdMgr = createWatchdogManager({
    ctx,
    store,
    kernel,
    auto,
    requireProject: (pid) => store.getProject(pid),
    commitProjectFields: async (pid, fields) => {
      await kernel.executor.commit(pid, {
        actor: { kind: 'system', id: 'test' },
        causeId: `wd-tick:${Date.now()}`,
        mutations: [{ op: 'project.update', set: fields }],
      });
    },
    observerSnapshot: () => ({}),
    waitForEvents: async () => ({ events: [], next: 0, cursor: 0, timedOut: true }),
    tickIntervalMs: 0,
    reengageIdleMs: 1_000,
  });
  t.after(() => wdMgr.dispose());
  const nowNearEnd = Date.now() + (3 * 60 + 35) * 60_000; // 25 min remaining (< 30 min threshold)
  await wdMgr.tick(nowNearEnd);
  assert.equal(liveAgent.messages.length, beforeMsgs + 1, 'idle Watchdog must be woken when entering wrap-up window');
  assert.match(liveAgent.messages.at(-1).content[0].text, /时间收尾提醒/);

  // When autoStop runs, Watchdog cleanly disables itself (shouldStopWatching=true) while preserving sessionId!
  await service.autoStop(projectId);
  assert.equal(store.getProject(projectId).watchdog.enabled, false);
  assert.equal(store.getProject(projectId).watchdog.sessionId, wdSessionId, 'sessionId must stay persisted for reuse');
  const afterStopWait = await service.agentTool({ action: 'watchdog_wait', projectId, afterSeq: 9999, timeoutSeconds: 5 }, wdExec);
  assert.equal(afterStopWait.shouldStopWatching, true);
});

test('WDOG-4: normalizeWatchdogOptions and assembled client.js payload contract', async () => {
  assert.deepEqual(normalizeWatchdogOptions(false), { enabled: false, model: null, wrapUpMinutes: 30 });
  assert.deepEqual(normalizeWatchdogOptions({ enabled: true, wrapUpMinutes: 20, model: { provider: 'p', model: 'm', reasoningEffort: 'high' } }), {
    enabled: true,
    model: { provider: 'p', model: 'm', reasoningEffort: 'high' },
    wrapUpMinutes: 20,
  });
  assert.throws(
    () => normalizeWatchdogOptions({ enabled: true, model: { provider: 'only-provider' } }),
    (err) => err?.code === 'bad_request',
  );

  // Verify client.js includes the Watchdog UI controls & i18n keys.
  const clientBundle = await readFile(new URL('../client.js', import.meta.url), 'utf8');
  for (const needle of [
    'autonomous-watchdog-enabled',
    'autonomous-watchdog-provider',
    'autonomous-watchdog-wrapup',
    'autonomous-open-watchdog',
    'autonomous-switch-watchdog-model',
    'watchdog.update_model',
    'ws.auto.autonomous.watchdog.enable',
  ]) {
    assert.ok(clientBundle.includes(needle), `client.js bundle missing expected watchdog token: ${needle}`);
  }

  // Verify presets.patch.yml uses event-driven + 10-minute check persona (no 45s spin loop).
  const presetsYml = await readFile(new URL('../presets.patch.yml', import.meta.url), 'utf8');
  assert.ok(!presetsYml.includes('timeoutSeconds: 45'), 'preset-lab-watchdog must not instruct 45s busy-looping');
  assert.match(presetsYml, /END YOUR TURN/);
  assert.match(presetsYml, /10 minutes/);
});

test('WDOG-5: real-DSH runtime edge cases (agent.status running/inbox guard, cancel_node delegate, conflicting binding fail-closed, concurrent resume race)', async (t) => {
  const { root, store, kernel } = await makeStore(t);
  const ctx = makeFakeDshCtx();
  const projectId = 'p-live-dsh';
  await store.saveProject({
    id: projectId,
    name: 'Live DSH Edge Cases',
    brief: 'Verify real DSH contracts',
    mode: 'manual',
    revision: 1,
    repo: { path: '/repo/a', worktreeRoot: join(root, 'wt'), baseCommit: BASE_COMMIT },
    counters: { nodes: 1, nextNodeSeq: 2, eventSeq: 0 },
    config: normalizeConfig({
      executionMode: 'local',
      resourcePools: { gpu: 1 },
      models: { default: { provider: 'deepseek', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' } },
      auto: { maxWallClockMs: 2 * 60 * 60_000 },
    }),
  });
  await store.saveNode(projectId, {
    id: 'n-stuck',
    projectId,
    rev: 1,
    status: 'running',
    title: 'Hung worker',
    prompt: 'optimize',
    execution: DEFAULT_EXEC,
    needs: { gpu: 1 },
    timeboxMs: 30 * 60_000,
    git: { baseCommit: BASE_COMMIT },
    timestamps: { createdAt: Date.now() - 60_000, startedAt: Date.now() - 60_000 },
  });
  kernel.load(projectId);

  const cancelled = [];
  const auto = createAutoController({
    store,
    kernel,
    dispatchOnce: async () => ({ started: 0, skipped: [] }),
    orchestrator: {
      step: async () => ({ created: [], started: [], errors: [], cycle: { id: 'c1' } }),
      autonomousReview: async () => ({ action: 'continue', sourceId: '', reason: 'ok', runId: 'r1' }),
      cancelProjectRuns: async () => {},
    },
  });
  t.after(() => auto.dispose());

  const service = createLabService({
    ctx,
    store,
    git: {},
    runtime: {
      cancel: async (pid, nid) => {
        cancelled.push({ pid, nid });
        return { cancelled: true, nodeId: nid };
      },
      start: async () => ({}),
    },
    transcript: { read: async () => ({ events: [] }) },
    orchestrator: {
      step: async () => ({ created: [], started: [], errors: [], cycle: { id: 'c1' } }),
      autonomousReview: async () => ({ action: 'continue', sourceId: '', reason: 'ok', runId: 'r1' }),
      cancelProjectRuns: async () => {},
    },
    auto,
    kernel,
  });
  t.after(() => service.disposeWatchdogSupervisor());

  const started = await service.autoStart(projectId, {
    strategy: 'autonomous',
    autonomy: { goal: 'Test live DSH', goalPolicy: 'optimize' },
    watchdog: { enabled: true, wrapUpMinutes: 30 },
  });
  const sid = started.watchdog.sessionId;
  const liveAgent = ctx.liveAgents.get(sid);

  // 1. Conflicting header watchdogProjectId vs authoritative Host store binding fails closed.
  const conflictExec = {
    agent: {
      id: sid,
      session: {
        id: sid,
        header: { version: 4, id: sid, agentPreset: WATCHDOG_PRESET, watchdogProjectId: 'p-wrong' },
      },
    },
  };
  assert.equal(watchdogBoundProjectId(conflictExec, service.watchdogProjectIdForSession), null);
  const conflictVerdict = authorizeWatchdogRequest(
    actorFromToolExecution(conflictExec),
    { action: 'watchdog_wait', projectId },
    conflictExec,
    { resolveBoundProjectId: service.watchdogProjectIdForSession },
  );
  assert.equal(conflictVerdict.ok, false);
  assert.equal(conflictVerdict.code, 'forbidden_project');

  // 2. Watchdog can cancel a stuck node in its bound project through metainfer_lab (and still cannot delete_project).
  let registeredTool = null;
  registerAgentTool({ tools: { register(def) { registeredTool = def; return () => {}; } } }, service);
  const cancelRes = JSON.parse((await registeredTool.execute(
    { action: 'cancel_node', projectId, nodeId: 'n-stuck' },
    { agent: liveAgent },
  )).result);
  assert.equal(cancelRes.cancelled, true);
  assert.deepEqual(cancelled, [{ pid: projectId, nid: 'n-stuck' }]);
  const deleteRes = JSON.parse((await registeredTool.execute(
    { action: 'delete_project', projectId },
    { agent: liveAgent },
  )).result);
  assert.equal(deleteRes.error?.code, 'forbidden_action');

  // 3. Companion supervisor respects official DSH `agent.status === 'running'` and `agent.inbox.nextTurn`!
  const wdMgr = createWatchdogManager({
    ctx,
    store,
    kernel,
    auto,
    requireProject: (pid) => store.getProject(pid),
    commitProjectFields: async (pid, fields) => {
      await kernel.executor.commit(pid, {
        actor: { kind: 'system', id: 'test' },
        causeId: `wd-edge:${Date.now()}`,
        mutations: [{ op: 'project.update', set: fields }],
      });
    },
    observerSnapshot: () => ({}),
    waitForEvents: async () => ({ events: [], next: 0, cursor: 0, timedOut: true }),
    tickIntervalMs: 0,
    reengageIdleMs: 1_000,
  });
  t.after(() => wdMgr.dispose());

  const msgCountBefore = liveAgent.messages.length;
  liveAgent.status = 'running';
  assert.equal(service.getWatchdog(projectId).running, true);
  await wdMgr.tick(Date.now() + 60_000);
  assert.equal(liveAgent.messages.length, msgCountBefore, 'must not nudge while agent.status === running');

  liveAgent.status = 'idle';
  liveAgent.inbox.nextTurn.push({ id: 'queued-1' });
  await wdMgr.tick(Date.now() + 120_000);
  assert.equal(liveAgent.messages.length, msgCountBefore, 'must not nudge while inbox already has pending turns');

  liveAgent.inbox.nextTurn.length = 0;
  await wdMgr.tick(Date.now() + 180_000);
  assert.equal(liveAgent.messages.length, msgCountBefore + 1, 'must re-engage once truly idle with empty inbox');

  // 4. Concurrent resume race (SessionAlreadyOwnedError while another handler just published liveAgent) reuses liveAgent without splitting sessions.
  const origResume = ctx.agents.resume;
  ctx.evictLive(sid);
  const createdBeforeRace = ctx.createdSpecs.length;
  ctx.agents.resume = async () => {
    // Simulate dsh-api-session-controller finishing its concurrent resume right as our call races.
    ctx.liveAgents.set(sid, liveAgent);
    const err = new Error('session already owned');
    err.name = 'SessionAlreadyOwnedError';
    throw err;
  };
  try {
    const ensured = await wdMgr.ensureWatchdogSession(projectId);
    assert.equal(ensured.reused, true);
    assert.equal(ensured.sessionId, sid);
    assert.equal(ctx.createdSpecs.length, createdBeforeRace, 'must reuse raced live agent instead of creating a duplicate session');
  } finally {
    ctx.agents.resume = origResume;
  }
});

test('WDOG-6: event-driven problem push + 10-minute periodic check + heartbeat filtering (zero idle token burn)', async (t) => {
  assert.equal(WATCHDOG_DEFAULT_CHECK_INTERVAL_MINUTES, 10);
  assert.equal(WATCHDOG_CHECK_INTERVAL_MS, 10 * 60_000);
  assert.equal(WATCHDOG_WAIT_DEFAULT_SECONDS, 0);

  // Heartbeat / background churn must be ignored; real issues must pass through.
  assert.equal(isSignificantWatchdogEvent({ type: 'node/activity' }), false);
  assert.equal(isSignificantWatchdogEvent({ type: 'auto/cache_pruned' }), false);
  assert.equal(isSignificantWatchdogEvent({ type: 'auto/waiting', data: { reason: 'capacityFull' } }), false);
  assert.equal(isSignificantWatchdogEvent({ type: 'auto/waiting', data: { reason: 'awaitingConfirmation' } }), true);
  assert.equal(isSignificantWatchdogEvent({ type: 'auto/paused' }), true);
  assert.equal(isSignificantWatchdogEvent({ type: 'node/failed' }), true);
  assert.equal(isSignificantWatchdogEvent({ type: 'auto/watchdog_wrapup' }), true);

  const { root, store, kernel } = await makeStore(t);
  const ctx = makeFakeDshCtx();
  const projectId = 'p-10m-event';
  await store.saveProject({
    id: projectId,
    name: 'Conv Opt 10m',
    brief: 'Optimize CPU conv',
    mode: 'manual',
    revision: 1,
    repo: { path: '/repo/a', worktreeRoot: join(root, 'wt'), baseCommit: BASE_COMMIT },
    counters: { nodes: 1, nextNodeSeq: 2, eventSeq: 10 },
    config: normalizeConfig({
      executionMode: 'local',
      resourcePools: {},
      models: { default: { provider: 'deepseek', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' } },
      auto: { maxWallClockMs: 24 * 60 * 60_000 },
    }),
  });
  await store.saveNode(projectId, {
    id: 'n-run',
    projectId,
    rev: 1,
    status: 'running',
    title: 'Active CPU conv',
    prompt: 'optimize',
    execution: DEFAULT_EXEC,
    needs: {},
    timeboxMs: 30 * 60_000,
    git: { baseCommit: BASE_COMMIT },
    timestamps: { createdAt: Date.now() - 60_000, startedAt: Date.now() - 60_000 },
  });
  kernel.load(projectId);

  const auto = createAutoController({
    store,
    kernel,
    dispatchOnce: async () => ({ started: 0, skipped: [] }),
    orchestrator: {
      step: async () => ({ created: [], started: [], errors: [], cycle: { id: 'c1' } }),
      autonomousReview: async () => ({ action: 'continue', sourceId: '', reason: 'ok', runId: 'r1' }),
      cancelProjectRuns: async () => {},
    },
  });
  t.after(() => auto.dispose());

  let fakeObserverSnap = { stalled: [], starving: [] };
  let waitCalls = 0;
  const wdMgr = createWatchdogManager({
    ctx,
    store,
    kernel,
    auto,
    requireProject: (pid) => store.getProject(pid),
    commitProjectFields: async (pid, fields) => {
      await kernel.executor.commit(pid, {
        actor: { kind: 'system', id: 'test' },
        causeId: `wd-10m:${Date.now()}`,
        mutations: [{ op: 'project.update', set: fields }],
      });
    },
    observerSnapshot: () => fakeObserverSnap,
    waitForEvents: async (_pid, { after, timeoutMs }) => {
      waitCalls += 1;
      // First call simulates a routine 15s node/activity heartbeat; second call times out cleanly.
      if (timeoutMs > 0 && waitCalls === 1) {
        return { events: [{ seq: (after ?? 0) + 1, type: 'node/activity' }], next: (after ?? 0) + 1, cursor: (after ?? 0) + 1, timedOut: false, escalation: null };
      }
      if (timeoutMs === 0) {
        return { events: [{ seq: 10, type: 'node/activity' }], next: 10, cursor: 10, timedOut: false, escalation: null };
      }
      return { events: [], next: (after ?? 0) + 1, cursor: (after ?? 0) + 1, timedOut: true, escalation: null };
    },
    tickIntervalMs: 0,
  });
  t.after(() => wdMgr.dispose());

  await auto.start(projectId, { strategy: 'autonomous', autonomy: { goal: 'Speed up conv', goalPolicy: 'optimize' } });
  const started = await wdMgr.startWatchdog(projectId, { enabled: true, wrapUpMinutes: 30 });
  const liveAgent = ctx.liveAgents.get(started.sessionId);

  // Mission prompt instructs one-shot check + sleep (never timeoutSeconds: 45 busy-loop).
  const initialPrompt = liveAgent.messages[0].content[0].text;
  assert.ok(!initialPrompt.includes('timeoutSeconds: 45'), 'mission prompt must not instruct 45s loop');
  assert.match(initialPrompt, /立刻结束本轮回复进入休眠/);
  assert.match(initialPrompt, /10 分钟/);

  // Default watchdog_wait is instant snapshot, strips node/activity, recommends sleeping.
  const snap = await wdMgr.watchdogWait(projectId, { afterSeq: 0 });
  assert.equal(snap.ok, true);
  assert.equal(snap.timedOut, false);
  assert.equal(snap.events.length, 0, 'routine node/activity heartbeats must be filtered out');
  assert.equal(snap.checkIntervalMinutes, 10);
  assert.equal(snap.sleepRecommended, true);
  assert.match(snap.pollingHint, /End your turn now/);

  // Even explicit blocking watchdog_wait(timeoutSeconds: 1) skips node/activity heartbeats instead of waking early.
  waitCalls = 0;
  const blocked = await wdMgr.watchdogWait(projectId, { afterSeq: 10, timeoutSeconds: 1 });
  assert.equal(blocked.timedOut, true, 'must skip routine node/activity heartbeat instead of returning early');
  assert.equal(blocked.events.length, 0);
  assert.equal(waitCalls, 2);

  // 10-minute cadence: silent at +2m and +9m59s, wakes at +10m01s!
  const t0 = Date.now();
  const baseCount = liveAgent.messages.length;
  await wdMgr.tick(t0 + 2 * 60_000);
  await wdMgr.tick(t0 + 9 * 60_000 + 59_000);
  assert.equal(liveAgent.messages.length, baseCount, 'must stay silent before 10-minute interval elapses');

  await wdMgr.tick(t0 + 10 * 60_000 + 1_000);
  assert.equal(liveAgent.messages.length, baseCount + 1, 'must fire routine check after 10 minutes');
  assert.match(liveAgent.messages.at(-1).content[0].text, /定时巡检（每 10 分钟）/);

  // Recent human chat inside the Watchdog session resets the 10-minute quiet clock.
  const tChat = t0 + 15 * 60_000;
  liveAgent.session.seq = 5;
  liveAgent.session.eventAt = (idx) => (idx === 4 ? { time: tChat } : null);
  const countAfter10m = liveAgent.messages.length;
  await wdMgr.tick(tChat + 7 * 60_000); // only 7m after human chat (12m after Host prompt)
  assert.equal(liveAgent.messages.length, countAfter10m, 'must count 10m from latest Watchdog/user conversation activity');
  await wdMgr.tick(tChat + 10 * 60_000 + 1_000);
  assert.equal(liveAgent.messages.length, countAfter10m + 1);

  // Instant event-driven problem push during quiet interval (deduped once per issue!):
  // 1) New pending proposal appears 1m after last check -> wakes immediately, does not re-spam.
  const tQuiet = tChat + 11 * 60_000;
  const countBeforeIssue = liveAgent.messages.length;
  await store.saveNode(projectId, {
    id: 'n-prop-1',
    projectId,
    rev: 1,
    status: 'proposed',
    title: 'Risky rewrite',
    prompt: 'rewrite',
    execution: DEFAULT_EXEC,
    needs: {},
    git: { baseCommit: BASE_COMMIT },
    timestamps: { createdAt: tQuiet },
  });
  await wdMgr.tick(tQuiet);
  assert.equal(liveAgent.messages.length, countBeforeIssue + 1, 'pending proposal must wake Watchdog immediately');
  assert.match(liveAgent.messages.at(-1).content[0].text, /异常反馈提醒/);
  assert.match(liveAgent.messages.at(-1).content[0].text, /n-prop-1/);
  await wdMgr.tick(tQuiet + 30_000);
  assert.equal(liveAgent.messages.length, countBeforeIssue + 1, 'same pending proposal must not spam every 15s');

  // 2) Observer stall wakes immediately even inside quiet interval!
  fakeObserverSnap = { stalled: [{ nodeId: 'n-run' }], starving: [] };
  await wdMgr.tick(tQuiet + 45_000);
  assert.equal(liveAgent.messages.length, countBeforeIssue + 2, 'stalled node must wake Watchdog immediately');
  assert.match(liveAgent.messages.at(-1).content[0].text, /卡死/);
  await wdMgr.tick(tQuiet + 60_000);
  assert.equal(liveAgent.messages.length, countBeforeIssue + 2, 'same stalled node must not re-spam');
});

test('WDOG-7 (P1-04): real DSH event.data.source.rpcId, strict turn/end classification, planned/unsettled guards, and bounded pause retries', async (t) => {
  // Unit checks for real DSH 0.2.2-rc.5 event shapes + legacy fallback.
  assert.equal(extractUserMessageRpcId({ type: 'user/message', data: { source: { rpcId: 'wd-real-1' } } }), 'wd-real-1');
  assert.equal(extractUserMessageRpcId({ type: 'user/message', data: { message: { source: { rpcId: 'wd-legacy-1' } } } }), 'wd-legacy-1');
  assert.equal(classifyTurnEnd({ type: 'turn/end', data: { reason: { kind: 'completed' } } }), 'completed');
  assert.equal(classifyTurnEnd({ type: 'turn/end', data: { reason: { kind: 'error', error: { message: 'stream reset' } } } }), 'failed');
  assert.equal(classifyTurnEnd({ type: 'turn/end', data: { reason: { kind: 'aborted' } } }), 'failed');
  assert.equal(classifyTurnEnd({ type: 'turn/end', data: { reason: { kind: 'blocked' } } }), 'failed');
  assert.equal(classifyTurnEnd({ type: 'turn/end', data: { reason: { kind: 'max-tokens' } } }), 'failed');
  assert.equal(classifyTurnEnd({ type: 'turn/end', data: { reason: { kind: 'interrupted' } } }), 'failed');
  assert.equal(classifyTurnEnd({ type: 'turn/end', data: { error: 'boom' } }), 'failed');
  assert.equal(classifyTurnEnd({ type: 'user/message', data: { source: { rpcId: 'wd-1' } } }), null);

  // Mirror Arm A's `isProjectCleanlyTerminal` gate to assert premature exit never fires.
  const isArmACleanlyTerminal = (autoStatus, project, nodes) => {
    if (!['off', 'paused', 'stopped'].includes(autoStatus?.status)) return false;
    if (autoStatus.status === 'paused' && project?.watchdog?.enabled !== false) return false;
    for (const n of nodes) {
      if (!n || n.archivedAt) continue;
      if (n.status === 'running') return false;
    }
    return true;
  };

  async function makePauseHarness(sub, projectId) {
    const { root, store, kernel } = await makeStore(sub);
    const now = Date.now();
    await store.saveProject({
      id: projectId,
      name: `P1-04 ${projectId}`,
      brief: 'opt',
      mode: 'auto',
      revision: 1,
      repo: { path: '/repo/a', worktreeRoot: join(root, 'wt'), baseCommit: BASE_COMMIT },
      counters: { nodes: 0, nextNodeSeq: 1, eventSeq: 5 },
      config: normalizeConfig({ executionMode: 'local', resourcePools: { gpu: 2 }, auto: { maxWallClockMs: 4 * 60 * 60_000 } }),
    });
    kernel.load(projectId);

    const events = [];
    const messages = [];
    let liveSid = null;
    const fakeAgent = {
      id: 'wd-s',
      status: 'idle',
      inbox: { nextTurn: [], nextStep: [] },
      session: {
        id: 'wd-s',
        get seq() { return events.length; },
        eventAt(i) { return events[i]; },
      },
      model: { select() {} },
      followup(msg) {
        messages.push(msg);
        // Real DSH 0.2.2-rc.5 appends user/message with `data.source.rpcId` (NOT data.message.source.rpcId).
        events.push({
          type: 'user/message',
          time: Date.now(),
          data: {
            content: msg.content,
            source: { kind: 'user', rpcId: msg.source.rpcId },
          },
        });
      },
    };
    const ctx = {
      agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' }) },
      agentPresets: { async mount() {} },
      agents: {
        get: (id) => (id && id === liveSid ? fakeAgent : null),
        create: async ({ sessionId }) => {
          liveSid = sessionId;
          fakeAgent.id = sessionId;
          fakeAgent.session.id = sessionId;
          return { agent: fakeAgent };
        },
        resume: async ({ resumeSessionId }) => {
          liveSid = resumeSessionId;
          return { agent: fakeAgent };
        },
      },
    };
    let autoStatus = {
      status: 'running',
      strategy: 'autonomous',
      startedAt: now,
      pauseReason: null,
      lastPauseAt: null,
      autonomy: { goal: 'opt', goalPolicy: 'optimize', bestNodeId: null },
    };
    const wdMgr = createWatchdogManager({
      ctx,
      store,
      kernel,
      auto: {
        statusOf: () => autoStatus,
        wallBudgetStatus: () => ({ configured: true, maxWallClockMs: 4 * 60 * 60_000, elapsedWallMs: 30 * 60_000, remainingWallMs: 210 * 60_000, remainingRatio: 0.875 }),
      },
      requireProject: (pid) => store.getProject(pid),
      commitProjectFields: async (pid, fields) => {
        const cur = store.getProject(pid);
        await store.saveProject({ ...cur, ...fields });
      },
      observerSnapshot: () => ({ stalled: [], starving: [] }),
      waitForEvents: async () => ({ events: [], next: 5, cursor: 5, timedOut: true }),
      tickIntervalMs: 0,
    });
    sub.after(() => wdMgr.dispose());
    await wdMgr.startWatchdog(projectId, { enabled: true, wrapUpMinutes: 30 });
    events.push({ type: 'turn/end', time: now + 500, data: { reason: { kind: 'completed' } } });
    return {
      now,
      store,
      events,
      messages,
      fakeAgent,
      wdMgr,
      setAutoStatus(next) { autoStatus = next; },
      getAutoStatus() { return autoStatus; },
    };
  }

  // Row A: Only real DSH `wd-*` wakeup `user/message` (data.source.rpcId), agent idle -> NEVER closes; enters bounded retries.
  await t.test('real DSH wd-* wakeup without turn/end stays open and uses bounded retries', async (sub) => {
    const h = await makePauseHarness(sub, 'p-wd-only-wakeup');
    const tPause = h.now + 60_000;
    h.setAutoStatus({ ...h.getAutoStatus(), status: 'paused', pauseReason: 'goalPlateau', lastPauseAt: tPause });
    await h.wdMgr.tick(tPause);
    assert.equal(h.messages.length, 2, 'initial pause wakeup sent');
    assert.equal(h.events.at(-1).data.source.rpcId.startsWith('wd-'), true);

    // Immediate tick while idle with ONLY the real-format wd-* user/message + DSH runtime/time-context injections in session.
    h.events.push({ type: 'user/message', time: tPause + 1_000, data: { source: { kind: 'agent-instructions' } } });
    h.events.push({ type: 'user/message', time: tPause + 1_100, data: { source: { kind: 'runtime-context' } } });
    h.events.push({ type: 'user/message', time: tPause + 1_200, data: { source: { kind: 'time-context' } } });
    await h.wdMgr.tick(tPause + 5_000);
    assert.equal(h.store.getProject('p-wd-only-wakeup').watchdog.enabled, true);
    assert.equal(isArmACleanlyTerminal(h.getAutoStatus(), h.store.getProject('p-wd-only-wakeup'), []), false);

    // Advancing well past old graceElapsed (10m, 20m, 30m, 50m) must NEVER falsely close;
    // it performs at most WATCHDOG_PAUSE_MAX_RETRIES bounded retries and stays enabled.
    await h.wdMgr.tick(tPause + 11 * 60_000);
    assert.equal(h.messages.length, 3, 'bounded retry #1');
    assert.equal(h.store.getProject('p-wd-only-wakeup').watchdog.enabled, true);
    await h.wdMgr.tick(tPause + 22 * 60_000);
    assert.equal(h.messages.length, 4, 'bounded retry #2');
    assert.equal(h.store.getProject('p-wd-only-wakeup').watchdog.enabled, true);
    await h.wdMgr.tick(tPause + 33 * 60_000);
    await h.wdMgr.tick(tPause + 55 * 60_000);
    assert.equal(h.messages.length, 2 + WATCHDOG_PAUSE_MAX_RETRIES, 'retries must stay strictly bounded');
    assert.equal(h.store.getProject('p-wd-only-wakeup').watchdog.enabled, true, 'exhausted pause retries must NEVER falsely emit paused_concluded');
    assert.equal(isArmACleanlyTerminal(h.getAutoStatus(), h.store.getProject('p-wd-only-wakeup'), []), false);
  });

  // Row B: turn/end with error / aborted / blocked -> NEVER closes; bounded retries; recovers cleanly if a retry completes!
  await t.test('turn/end error, aborted, and blocked enter bounded retries and never trigger paused_concluded', async (sub) => {
    const h = await makePauseHarness(sub, 'p-wd-abnormal-end');
    const tPause = h.now + 60_000;
    h.setAutoStatus({ ...h.getAutoStatus(), status: 'paused', pauseReason: 'goalPlateau', lastPauseAt: tPause });
    await h.wdMgr.tick(tPause);
    assert.equal(h.messages.length, 2);

    // Attempt 0 ends with `error` -> must NOT close; triggers retry #1.
    h.events.push({ type: 'turn/end', time: tPause + 2_000, data: { reason: { kind: 'error', error: { message: '502' } } } });
    await h.wdMgr.tick(tPause + 3_000);
    assert.equal(h.store.getProject('p-wd-abnormal-end').watchdog.enabled, true);
    assert.equal(isArmACleanlyTerminal(h.getAutoStatus(), h.store.getProject('p-wd-abnormal-end'), []), false);
    assert.equal(h.messages.length, 3, 'error turn/end triggers bounded retry #1');

    // Retry #1 ends with `aborted` -> must NOT close; triggers retry #2.
    h.events.push({ type: 'turn/end', time: tPause + 5_000, data: { reason: { kind: 'aborted' } } });
    await h.wdMgr.tick(tPause + 6_000);
    assert.equal(h.store.getProject('p-wd-abnormal-end').watchdog.enabled, true);
    assert.equal(h.messages.length, 4, 'aborted turn/end triggers bounded retry #2');

    // Retry #2 ends with `blocked` -> retries exhausted, STILL must NOT close!
    h.events.push({ type: 'turn/end', time: tPause + 8_000, data: { reason: { kind: 'blocked' } } });
    await h.wdMgr.tick(tPause + 9_000);
    await h.wdMgr.tick(tPause + 20 * 60_000);
    assert.equal(h.store.getProject('p-wd-abnormal-end').watchdog.enabled, true);
    assert.equal(h.messages.length, 4, 'no further retries after WATCHDOG_PAUSE_MAX_RETRIES');
    assert.equal(isArmACleanlyTerminal(h.getAutoStatus(), h.store.getProject('p-wd-abnormal-end'), []), false);

    // Separate run: error -> retry #1 completes cleanly -> closes with paused_concluded!
    const h2 = await makePauseHarness(sub, 'p-wd-retry-recovers');
    h2.setAutoStatus({ ...h2.getAutoStatus(), status: 'paused', pauseReason: 'goalReached', lastPauseAt: tPause });
    await h2.wdMgr.tick(tPause);
    h2.events.push({ type: 'turn/end', time: tPause + 2_000, data: { reason: { kind: 'error' } } });
    await h2.wdMgr.tick(tPause + 3_000);
    assert.equal(h2.store.getProject('p-wd-retry-recovers').watchdog.enabled, true);
    assert.equal(h2.messages.length, 3);
    h2.events.push({ type: 'turn/end', time: tPause + 5_000, data: { reason: { kind: 'completed' } } });
    await h2.wdMgr.tick(tPause + 6_000);
    assert.equal(h2.store.getProject('p-wd-retry-recovers').watchdog.enabled, false);
    assert.equal(h2.store.getProject('p-wd-retry-recovers').watchdog.lastStopReason, 'paused_concluded');
  });

  // Row C & D & E: ordinary `planned` node, `running` node, and `hasUnsettledOwner` prevent paused_concluded; clean completion closes.
  await t.test('ordinary planned node, running node, and unsettled owner block paused_concluded; clean empty completion closes', async (sub) => {
    const h = await makePauseHarness(sub, 'p-wd-planned-guard');
    const tPause = h.now + 60_000;
    await h.store.saveNode('p-wd-planned-guard', {
      id: 'n-plan-1',
      projectId: 'p-wd-planned-guard',
      rev: 1,
      status: 'planned',
      title: 'Queued deep experiment',
      prompt: 'optimize',
      execution: DEFAULT_EXEC,
      needs: { gpu: 1 },
      git: { baseCommit: BASE_COMMIT },
      timestamps: { createdAt: h.now },
    });
    h.setAutoStatus({ ...h.getAutoStatus(), status: 'paused', pauseReason: 'maxCycles', lastPauseAt: tPause });
    await h.wdMgr.tick(tPause);
    h.events.push({ type: 'turn/end', time: tPause + 2_000, data: { reason: { kind: 'completed' } } });
    await h.wdMgr.tick(tPause + 3_000);
    assert.equal(h.store.getProject('p-wd-planned-guard').watchdog.enabled, true, 'ordinary planned node must keep watchdog enabled');
    assert.equal(isArmACleanlyTerminal(h.getAutoStatus(), h.store.getProject('p-wd-planned-guard'), h.store.listNodes('p-wd-planned-guard')), false);

    // Transition to `running` -> still stays open.
    await h.store.saveNode('p-wd-planned-guard', { ...h.store.getNode('p-wd-planned-guard', 'n-plan-1'), status: 'running' });
    await h.wdMgr.tick(tPause + 4_000);
    assert.equal(h.store.getProject('p-wd-planned-guard').watchdog.enabled, true, 'running node must keep watchdog enabled');

    // Completed with unverified cleanup (hasUnsettledOwner) -> still stays open!
    await h.store.saveNode('p-wd-planned-guard', {
      ...h.store.getNode('p-wd-planned-guard', 'n-plan-1'),
      status: 'completed',
      cleanup: { verifiedClean: false },
    });
    assert.equal(hasUnsettledWatchdogWork(h.store.getProject('p-wd-planned-guard'), h.store.listNodes('p-wd-planned-guard'), tPause + 5_000), true);
    await h.wdMgr.tick(tPause + 5_000);
    assert.equal(h.store.getProject('p-wd-planned-guard').watchdog.enabled, true, 'unsettled owner cleanup must keep watchdog enabled');

    // Once cleanly settled, Host wakes Watchdog ONE post-drain turn so it can inspect
    // the finished node instead of closing on the stale pre-drain turn!
    await h.store.saveNode('p-wd-planned-guard', {
      ...h.store.getNode('p-wd-planned-guard', 'n-plan-1'),
      cleanup: { verifiedClean: true },
    });
    const msgsBeforePostDrain = h.messages.length;
    await h.wdMgr.tick(tPause + 6_000);
    assert.equal(h.messages.length, msgsBeforePostDrain + 1, 'must wake Watchdog once after in-flight work drains');
    assert.match(h.messages.at(-1).content[0].text, /此前在跑\/待执行的节点已全部结清/);
    assert.equal(h.store.getProject('p-wd-planned-guard').watchdog.enabled, true, 'must wait for post-drain turn before closing');
    assert.equal(isArmACleanlyTerminal(h.getAutoStatus(), h.store.getProject('p-wd-planned-guard'), h.store.listNodes('p-wd-planned-guard')), false);

    // After Watchdog completes the post-drain inspection turn cleanly without calling auto_resume -> closes cleanly!
    h.events.push({ type: 'turn/end', time: tPause + 8_000, data: { reason: { kind: 'completed' } } });
    await h.wdMgr.tick(tPause + 9_000);
    assert.equal(h.store.getProject('p-wd-planned-guard').watchdog.enabled, false);
    assert.equal(h.store.getProject('p-wd-planned-guard').watchdog.lastStopReason, 'paused_concluded');
    assert.equal(isArmACleanlyTerminal(h.getAutoStatus(), h.store.getProject('p-wd-planned-guard'), h.store.listNodes('p-wd-planned-guard')), true);

    // Direct helper check: inspectPauseTurnOutcome ignores stale turn/end before wakeup.
    const staleAgent = {
      session: {
        seq: 2,
        eventAt: (i) => [
          { type: 'turn/end', time: 100, data: { reason: { kind: 'completed' } } },
          { type: 'user/message', time: 200, data: { source: { rpcId: 'wd-fresh' } } },
        ][i],
      },
    };
    assert.equal(inspectPauseTurnOutcome(staleAgent, { at: 200, beforeSeq: 1, postSeq: 2, rpcId: 'wd-fresh' }), 'pending');
  });
});

test('WDOG-8 (P1-04): stopWatchdog re-verifies generation, pauseReason, lastPauseAt, and unsettled work inside project lock (TOCTOU safe)', async (t) => {
  const { root, store, kernel } = await makeStore(t);
  const now = Date.now();
  const projectId = 'p-wd-toctou';
  await store.saveProject({
    id: projectId,
    name: 'TOCTOU Guard',
    brief: 'opt',
    mode: 'auto',
    revision: 1,
    repo: { path: '/repo/a', worktreeRoot: join(root, 'wt'), baseCommit: BASE_COMMIT },
    counters: { nodes: 0, nextNodeSeq: 1, eventSeq: 5 },
    config: normalizeConfig({ executionMode: 'local', resourcePools: { gpu: 2 }, auto: { maxWallClockMs: 4 * 60 * 60_000 } }),
  });
  kernel.load(projectId);

  const events = [];
  let liveSid = null;
  const fakeAgent = {
    id: 'wd-race',
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    session: { id: 'wd-race', get seq() { return events.length; }, eventAt: (i) => events[i] },
    model: { select() {} },
    followup(msg) {
      events.push({ type: 'user/message', time: Date.now(), data: { source: { kind: 'user', rpcId: msg.source.rpcId } } });
    },
  };
  const ctx = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' }) },
    agentPresets: { async mount() {} },
    agents: {
      get: (id) => (id && id === liveSid ? fakeAgent : null),
      create: async ({ sessionId }) => {
        liveSid = sessionId;
        fakeAgent.id = sessionId;
        fakeAgent.session.id = sessionId;
        return { agent: fakeAgent };
      },
      resume: async ({ resumeSessionId }) => { liveSid = resumeSessionId; return { agent: fakeAgent }; },
    },
  };

  let autoStatus = {
    status: 'running',
    strategy: 'autonomous',
    startedAt: now,
    pauseReason: null,
    lastPauseAt: null,
    autonomy: { goal: 'opt', goalPolicy: 'optimize', bestNodeId: null },
  };
  let onFlushHook = null;
  const wdMgr = createWatchdogManager({
    ctx,
    store,
    kernel,
    auto: {
      statusOf: () => autoStatus,
      wallBudgetStatus: () => ({ configured: true, maxWallClockMs: 4 * 60 * 60_000, elapsedWallMs: 60_000, remainingWallMs: 4 * 60 * 60_000 - 60_000, remainingRatio: 0.99 }),
    },
    requireProject: (pid) => store.getProject(pid),
    commitProjectFields: async (pid, fields) => {
      const cur = store.getProject(pid);
      await store.saveProject({ ...cur, ...fields });
    },
    observerSnapshot: () => ({ stalled: [], starving: [] }),
    waitForEvents: async () => ({ events: [], next: 5, cursor: 5, timedOut: true }),
    recordSessionUsage: async () => {
      if (typeof onFlushHook === 'function') await onFlushHook();
    },
    tickIntervalMs: 0,
  });
  t.after(() => wdMgr.dispose());

  await wdMgr.startWatchdog(projectId, { enabled: true, wrapUpMinutes: 30 });
  events.push({ type: 'turn/end', time: now + 100, data: { reason: { kind: 'completed' } } });

  // Case 1: During flushWatchdogUsage (before lock acquisition), project resumes to `running`!
  const tPause1 = now + 10_000;
  autoStatus = { ...autoStatus, status: 'paused', pauseReason: 'goalPlateau', lastPauseAt: tPause1 };
  await wdMgr.tick(tPause1);
  events.push({ type: 'turn/end', time: tPause1 + 500, data: { reason: { kind: 'completed' } } });
  onFlushHook = async () => {
    autoStatus = { ...autoStatus, status: 'running', startedAt: tPause1 + 1_000, pauseReason: null, lastPauseAt: null };
  };
  await wdMgr.tick(tPause1 + 600);
  assert.equal(store.getProject(projectId).watchdog.enabled, true, 'resuming to running during stopWatchdog flush must abort paused_concluded');
  assert.notEqual(store.getProject(projectId).watchdog.lastStopReason, 'paused_concluded');

  // Next tick while running clears stale pause state.
  onFlushHook = null;
  await wdMgr.tick(tPause1 + 2_000);

  // Case 2: During flushWatchdogUsage, a NEW pause with different lastPauseAt/pauseReason arrives!
  const tPause2 = tPause1 + 10_000;
  autoStatus = { ...autoStatus, status: 'paused', pauseReason: 'maxCycles', lastPauseAt: tPause2 };
  await wdMgr.tick(tPause2);
  events.push({ type: 'turn/end', time: tPause2 + 500, data: { reason: { kind: 'completed' } } });
  onFlushHook = async () => {
    autoStatus = { ...autoStatus, status: 'paused', pauseReason: 'goalPlateau', lastPauseAt: tPause2 + 999 };
  };
  await wdMgr.tick(tPause2 + 600);
  assert.equal(store.getProject(projectId).watchdog.enabled, true, 'pauseReason/lastPauseAt change during flush must abort paused_concluded');

  // Case 3: During flushWatchdogUsage, a new ordinary `planned` node is inserted!
  const tPause3 = tPause2 + 20_000;
  autoStatus = { ...autoStatus, status: 'paused', pauseReason: 'goalPlateau', lastPauseAt: tPause3 };
  await wdMgr.tick(tPause3);
  events.push({ type: 'turn/end', time: tPause3 + 500, data: { reason: { kind: 'completed' } } });
  onFlushHook = async () => {
    await store.saveNode(projectId, {
      id: 'n-raced-plan',
      projectId,
      rev: 1,
      status: 'planned',
      title: 'Raced planned node',
      prompt: 'run',
      execution: DEFAULT_EXEC,
      needs: {},
      git: { baseCommit: BASE_COMMIT },
      timestamps: { createdAt: tPause3 + 550 },
    });
  };
  await wdMgr.tick(tPause3 + 600);
  assert.equal(store.getProject(projectId).watchdog.enabled, true, 'newly added planned node during flush must abort paused_concluded');
});

test('WDOG-9 (R2 audit P1-1..P1-3 + P2-1): strict turn-correlated pause inspection, terminal gpu_job guards, busy-period/post-drain safety, and interactive backoff reset', async (t) => {
  // --- P1-1: inspectPauseTurnOutcome strict DSH turn/start + turn/end correlation ---
  const makeSessionAgent = (evList) => ({
    session: {
      get seq() { return evList.length; },
      eventAt: (i) => evList[i],
    },
  });

  // 1a. Pause turn (turn=2) fails with `error`, followed by wrap-up reminder (turn=3) completing cleanly
  //     -> MUST report `'failed'` for turn=2 and NEVER mistake turn=3's `completed` for pause success!
  const pauseFailThenWrapupOk = [
    { type: 'turn/start', time: 1000, data: { turn: 2 } },
    { type: 'user/message', time: 1001, data: { source: { kind: 'user', rpcId: 'wd-pause-1' } } },
    { type: 'user/message', time: 1002, data: { source: { kind: 'runtime-context' } } },
    { type: 'turn/end', time: 1010, data: { turn: 2, reason: { kind: 'error', error: { message: '502' } } } },
    { type: 'turn/start', time: 1020, data: { turn: 3 } },
    { type: 'user/message', time: 1021, data: { source: { kind: 'user', rpcId: 'wd-wrapup-1' } } },
    { type: 'turn/end', time: 1030, data: { turn: 3, reason: { kind: 'completed' } } },
  ];
  assert.equal(
    inspectPauseTurnOutcome(makeSessionAgent(pauseFailThenWrapupOk), { at: 1000, beforeSeq: 0, postSeq: 2, rpcId: 'wd-pause-1' }),
    'failed',
    'must correlate strictly to turn=2 and never borrow turn=3 wrap-up completion',
  );

  // 1b. Pause turn (turn=2) missing its own turn/end while turn=3 completes -> fail closed `'pending'`!
  const pauseMissingEndThenWrapupOk = [
    { type: 'turn/start', time: 1000, data: { turn: 2 } },
    { type: 'user/message', time: 1001, data: { source: { kind: 'user', rpcId: 'wd-pause-2' } } },
    { type: 'turn/start', time: 1020, data: { turn: 3 } },
    { type: 'user/message', time: 1021, data: { source: { kind: 'user', rpcId: 'wd-wrapup-2' } } },
    { type: 'turn/end', time: 1030, data: { turn: 3, reason: { kind: 'completed' } } },
  ];
  assert.equal(
    inspectPauseTurnOutcome(makeSessionAgent(pauseMissingEndThenWrapupOk), { at: 1000, beforeSeq: 0, postSeq: 2, rpcId: 'wd-pause-2' }),
    'pending',
    'missing turn/end for pause turn must fail closed even when a later turn completes',
  );

  // 1c. Missing turn/start before numbered turn/end -> fail closed `'pending'`!
  const missingTurnStart = [
    { type: 'user/message', time: 1001, data: { source: { kind: 'user', rpcId: 'wd-pause-3' } } },
    { type: 'turn/end', time: 1010, data: { turn: 9, reason: { kind: 'completed' } } },
  ];
  assert.equal(
    inspectPauseTurnOutcome(makeSessionAgent(missingTurnStart), { at: 1000, beforeSeq: 0, postSeq: 1, rpcId: 'wd-pause-3' }),
    'pending',
    'numbered turn/end without correlated turn/start must fail closed',
  );

  // 1d. Duplicate ambiguous rpcId -> fail closed `'pending'`!
  const dupRpc = [
    { type: 'turn/start', time: 1000, data: { turn: 2 } },
    { type: 'user/message', time: 1001, data: { source: { kind: 'user', rpcId: 'wd-dup' } } },
    { type: 'turn/end', time: 1002, data: { turn: 2, reason: { kind: 'completed' } } },
    { type: 'turn/start', time: 1003, data: { turn: 3 } },
    { type: 'user/message', time: 1004, data: { source: { kind: 'user', rpcId: 'wd-dup' } } },
    { type: 'turn/end', time: 1005, data: { turn: 3, reason: { kind: 'completed' } } },
  ];
  assert.equal(
    inspectPauseTurnOutcome(makeSessionAgent(dupRpc), { at: 1000, beforeSeq: 0, postSeq: 2, rpcId: 'wd-dup' }),
    'pending',
    'duplicate ambiguous rpcId must fail closed',
  );

  // 1e. Scan-window overflow (> WATCHDOG_PAUSE_SCAN_LIMIT events since beforeSeq) -> fail closed `'pending'`!
  const overflowAgent = {
    session: {
      seq: WATCHDOG_PAUSE_SCAN_LIMIT + 5,
      eventAt: (i) => (i === WATCHDOG_PAUSE_SCAN_LIMIT + 4
        ? { type: 'turn/end', time: 9999, data: { turn: 99, reason: { kind: 'completed' } } }
        : { type: 'assistant/delta', time: 1000 + i }),
    },
  };
  assert.equal(
    inspectPauseTurnOutcome(overflowAgent, { at: 1000, beforeSeq: 0, postSeq: 1, rpcId: 'wd-old' }),
    'pending',
    'exceeding scan window must fail closed instead of borrowing a later turn',
  );

  // 1f. turn/start sitting at beforeSeq - 1 still correlates cleanly with target rpcId!
  const preSeqStart = [
    { type: 'turn/start', time: 999, data: { turn: 4 } },
    { type: 'user/message', time: 1000, data: { source: { kind: 'user', rpcId: 'wd-exact' } } },
    { type: 'turn/end', time: 1005, data: { turn: 4, reason: { kind: 'completed' } } },
  ];
  assert.equal(
    inspectPauseTurnOutcome(makeSessionAgent(preSeqStart), { at: 1000, beforeSeq: 1, postSeq: 2, rpcId: 'wd-exact' }),
    'completed',
  );

  // --- P1-2: Terminal gpu_job unsettled cleanup / residual lease / resourcesHeld guard ---
  const baseGpuChild = {
    id: 'gpu-0001',
    projectId: 'p-gpu-wd',
    kind: 'gpu_job',
    parentId: 'n-0001',
    status: 'failed',
    timestamps: { createdAt: 100, startedAt: 100, completedAt: 200 },
  };
  assert.equal(
    hasUnsettledWatchdogWork({}, [{ ...baseGpuChild, termination: { verifiedClean: false } }], 300),
    true,
    'failed gpu_job with termination.verifiedClean=false must count as unsettled',
  );
  assert.equal(
    hasUnsettledWatchdogWork({}, [{ ...baseGpuChild, status: 'cancelled', resourcesHeld: { gpu: 1 } }], 300),
    true,
    'cancelled gpu_job with residual resourcesHeld.gpu=1 must count as unsettled',
  );
  assert.equal(
    hasUnsettledWatchdogWork({}, [{ ...baseGpuChild, lease: { broker: 'local-pool', leaseId: 'loc-1', resources: { gpu: 1 } } }], 300),
    true,
    'failed gpu_job with unreleased lease must count as unsettled',
  );
  assert.equal(
    hasUnsettledWatchdogWork({}, [{ ...baseGpuChild, termination: { verifiedClean: true } }], 300),
    false,
    'cleanly settled failed gpu_job with no lease/resourcesHeld must unblock',
  );

  // --- P2-1: Interactive human message followed by Watchdog reply still resets healthy backoff ---
  const interactiveAfterReply = makeSessionAgent([
    { type: 'user/message', time: 1000, data: { source: { kind: 'user', rpcId: 'wd-host-1' } } },
    { type: 'turn/end', time: 1010, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'user/message', time: 2000, data: { source: { kind: 'user', rpcId: 'human-chat-1' } } },
    { type: 'user/message', time: 2001, data: { source: { kind: 'runtime-context' } } },
    { type: 'assistant/message', time: 2005, data: { text: '收到，继续关注。' } },
    { type: 'turn/end', time: 2010, data: { turn: 2, reason: { kind: 'completed' } } },
  ]);
  assert.equal(
    hasInteractiveWatchdogActivity(interactiveAfterReply, 1000),
    true,
    'human user/message after lastHostPromptAt must remain detected even after assistant reply + turn/end',
  );
  const hostOnlyAfterReply = makeSessionAgent([
    { type: 'user/message', time: 1000, data: { source: { kind: 'user', rpcId: 'wd-host-1' } } },
    { type: 'user/message', time: 1001, data: { source: { kind: 'agent-instructions' } } },
    { type: 'user/message', time: 1002, data: { source: { kind: 'time-context' } } },
    { type: 'assistant/message', time: 1005, data: { text: '健康。' } },
    { type: 'turn/end', time: 1010, data: { turn: 1, reason: { kind: 'completed' } } },
  ]);
  assert.equal(
    hasInteractiveWatchdogActivity(hostOnlyAfterReply, 1000),
    false,
    'Host wd-* prompt + DSH system injections + assistant reply must NOT falsely reset backoff',
  );

  // --- Full manager end-to-end checks for P1-1, P1-2, P1-3a (busy-period missed work), P1-3b (post-drain cap), P2-1 ---
  const makeMgrHarness = async (sub, projectId) => {
    const { root, store, kernel } = await makeStore(sub);
    const now = Date.now();
    await store.saveProject({
      id: projectId,
      name: projectId,
      brief: 'opt',
      mode: 'auto',
      revision: 1,
      repo: { path: '/repo/a', worktreeRoot: join(root, 'wt'), baseCommit: BASE_COMMIT },
      counters: { nodes: 0, nextNodeSeq: 1, eventSeq: 5 },
      config: normalizeConfig({ executionMode: 'local', resourcePools: { gpu: 2 }, auto: { maxWallClockMs: 4 * 60 * 60_000 } }),
    });
    kernel.load(projectId);
    const events = [];
    const messages = [];
    let turnCounter = 0;
    let liveSid = null;
    const fakeAgent = {
      id: 'wd-e2e',
      status: 'idle',
      inbox: { nextTurn: [], nextStep: [] },
      session: { id: 'wd-e2e', get seq() { return events.length; }, eventAt: (i) => events[i] },
      model: { select() {} },
      followup(msg) {
        messages.push(msg);
        turnCounter += 1;
        events.push({ type: 'turn/start', time: Date.now(), data: { turn: turnCounter } });
        events.push({ type: 'user/message', time: Date.now(), data: { source: { kind: 'user', rpcId: msg.source.rpcId } } });
      },
    };
    const ctx = {
      agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' }) },
      agentPresets: { async mount() {} },
      agents: {
        get: (id) => (id && id === liveSid ? fakeAgent : null),
        create: async ({ sessionId }) => {
          liveSid = sessionId;
          fakeAgent.id = sessionId;
          fakeAgent.session.id = sessionId;
          return { agent: fakeAgent };
        },
        resume: async ({ resumeSessionId }) => { liveSid = resumeSessionId; return { agent: fakeAgent }; },
      },
    };
    let autoStatus = {
      status: 'running',
      strategy: 'autonomous',
      startedAt: now,
      pauseReason: null,
      lastPauseAt: null,
      autonomy: { goal: 'opt', goalPolicy: 'optimize', bestNodeId: null },
    };
    let wallBudget = {
      configured: true,
      maxWallClockMs: 4 * 60 * 60_000,
      elapsedWallMs: 60_000,
      remainingWallMs: 4 * 60 * 60_000 - 60_000,
      remainingRatio: 0.99,
    };
    const autoListeners = new Set();
    const wdMgr = createWatchdogManager({
      ctx,
      store,
      kernel,
      auto: {
        statusOf: () => autoStatus,
        wallBudgetStatus: () => wallBudget,
        onEvent: (fn) => {
          autoListeners.add(fn);
          return () => autoListeners.delete(fn);
        },
      },
      requireProject: (pid) => store.getProject(pid),
      commitProjectFields: async (pid, fields) => {
        const cur = store.getProject(pid);
        await store.saveProject({ ...cur, ...fields });
      },
      observerSnapshot: () => ({ stalled: [], starving: [] }),
      waitForEvents: async () => ({ events: [], next: 5, cursor: 5, timedOut: true }),
      tickIntervalMs: 0,
    });
    sub.after(() => wdMgr.dispose());
    await wdMgr.startWatchdog(projectId, { enabled: true, wrapUpMinutes: 30, checkIntervalMinutes: 10 });
    events.push({ type: 'turn/end', time: now + 100, data: { turn: turnCounter, reason: { kind: 'completed' } } });
    return {
      store,
      wdMgr,
      fakeAgent,
      events,
      messages,
      now,
      currentTurn: () => turnCounter,
      nextTurn: () => { turnCounter += 1; return turnCounter; },
      setAutoStatus: (s) => { autoStatus = s; },
      getAutoStatus: () => autoStatus,
      setWallBudget: (b) => { wallBudget = b; },
    };
  };

  // P1-1 E2E: pause turn fails, then wrap-up reminder completes -> must retry, NEVER conclude!
  await t.test('P1-1 E2E: failed pause turn followed by completed wrap-up turn triggers retry instead of paused_concluded', async (sub) => {
    const h = await makeMgrHarness(sub, 'p-wd9-p1-1');
    const tPause = h.now + 60_000;
    h.setAutoStatus({ ...h.getAutoStatus(), status: 'paused', pauseReason: 'goalPlateau', lastPauseAt: tPause });
    await h.wdMgr.tick(tPause);
    const pauseTurn = h.currentTurn();
    // Pause turn fails with error; then a wrap-up reminder turn completes cleanly.
    h.events.push({ type: 'turn/end', time: tPause + 1_000, data: { turn: pauseTurn, reason: { kind: 'error', error: { message: 'timeout' } } } });
    const wrapTurn = h.nextTurn();
    h.events.push({ type: 'turn/start', time: tPause + 2_000, data: { turn: wrapTurn } });
    h.events.push({ type: 'user/message', time: tPause + 2_001, data: { source: { kind: 'user', rpcId: 'wd-wrapup-other' } } });
    h.events.push({ type: 'turn/end', time: tPause + 2_500, data: { turn: wrapTurn, reason: { kind: 'completed' } } });

    const msgsBefore = h.messages.length;
    await h.wdMgr.tick(tPause + 3_000);
    assert.equal(h.store.getProject('p-wd9-p1-1').watchdog.enabled, true, 'must NOT conclude from wrap-up reminder turn');
    assert.equal(h.messages.length, msgsBefore + 1, 'must send bounded retry for failed pause turn');
  });

  // P1-2 E2E: terminal failed gpu_job with unverified cleanup blocks paused_concluded until cleanly settled
  await t.test('P1-2 E2E: terminal failed gpu_job with verifiedClean=false blocks paused_concluded until released', async (sub) => {
    const h = await makeMgrHarness(sub, 'p-wd9-p1-2');
    const tPause = h.now + 60_000;
    await h.store.saveNode('p-wd9-p1-2', {
      id: 'gpu-0001',
      projectId: 'p-wd9-p1-2',
      kind: 'gpu_job',
      parentId: 'n-0001',
      rev: 1,
      status: 'failed',
      title: 'Unclean GPU job',
      prompt: 'bench',
      resourcesHeld: { gpu: 1 },
      termination: { verifiedClean: false },
      timestamps: { createdAt: h.now, startedAt: h.now, completedAt: tPause - 5_000 },
    });
    h.setAutoStatus({ ...h.getAutoStatus(), status: 'paused', pauseReason: 'maxCycles', lastPauseAt: tPause });
    await h.wdMgr.tick(tPause);
    h.events.push({ type: 'turn/end', time: tPause + 1_000, data: { turn: h.currentTurn(), reason: { kind: 'completed' } } });
    await h.wdMgr.tick(tPause + 2_000);
    assert.equal(h.store.getProject('p-wd9-p1-2').watchdog.enabled, true, 'unclean terminal gpu_job must block paused_concluded');

    // Cleanly release the gpu_job -> triggers post-drain wakeup, then concludes cleanly
    await h.store.saveNode('p-wd9-p1-2', {
      ...h.store.getNode('p-wd9-p1-2', 'gpu-0001'),
      resourcesHeld: null,
      termination: { verifiedClean: true },
    });
    const beforePost = h.messages.length;
    await h.wdMgr.tick(tPause + 3_000);
    assert.equal(h.messages.length, beforePost + 1, 'settling unclean gpu_job must trigger post-drain wakeup');
    h.events.push({ type: 'turn/end', time: tPause + 4_000, data: { turn: h.currentTurn(), reason: { kind: 'completed' } } });
    await h.wdMgr.tick(tPause + 5_000);
    assert.equal(h.store.getProject('p-wd9-p1-2').watchdog.enabled, false);
    assert.equal(h.store.getProject('p-wd9-p1-2').watchdog.lastStopReason, 'paused_concluded');
  });

  // P1-3a + P1-3b E2E: work that starts & finishes while Watchdog is busy is NOT missed,
  // and hitting WATCHDOG_PAUSE_MAX_POST_DRAIN NEVER falls through to paused_concluded!
  await t.test('P1-3 E2E: busy-period node start/finish triggers post-drain wakeup and post-drain cap never concludes unverified work', async (sub) => {
    const h = await makeMgrHarness(sub, 'p-wd9-p1-3');
    const tPause = h.now + 60_000;
    h.setAutoStatus({ ...h.getAutoStatus(), status: 'paused', pauseReason: 'maxCycles', lastPauseAt: tPause });
    await h.wdMgr.tick(tPause);
    // Watchdog is now busy running its pause turn.
    h.fakeAgent.status = 'running';

    // While Watchdog is busy, a node starts AND completes!
    await h.store.saveNode('p-wd9-p1-3', {
      id: 'n-busy-1',
      projectId: 'p-wd9-p1-3',
      rev: 1,
      status: 'running',
      title: 'Busy-window node',
      prompt: 'opt',
      execution: DEFAULT_EXEC,
      needs: {},
      git: { baseCommit: BASE_COMMIT },
      timestamps: { createdAt: tPause + 500, startedAt: tPause + 500 },
    });
    await h.wdMgr.tick(tPause + 1_000); // tick while Watchdog is busy observes running node
    await h.store.saveNode('p-wd9-p1-3', {
      ...h.store.getNode('p-wd9-p1-3', 'n-busy-1'),
      status: 'completed',
      git: { baseCommit: BASE_COMMIT, headCommit: COMMIT_1 },
      report: { success: true, summary: 'improved' },
      timestamps: { createdAt: tPause + 500, startedAt: tPause + 500, completedAt: tPause + 1_500 },
    });

    // Now Watchdog finishes its stale turn -> MUST send post-drain #1 instead of closing!
    h.fakeAgent.status = 'idle';
    h.events.push({ type: 'turn/end', time: tPause + 2_000, data: { turn: h.currentTurn(), reason: { kind: 'completed' } } });
    const msgsAfterBusy = h.messages.length;
    await h.wdMgr.tick(tPause + 2_500);
    assert.equal(h.store.getProject('p-wd9-p1-3').watchdog.enabled, true, 'busy-period settled node must trigger post-drain wakeup');
    assert.equal(h.messages.length, msgsAfterBusy + 1);

    // Exhaust all WATCHDOG_PAUSE_MAX_POST_DRAIN post-drain wakeups with new settled work each time
    for (let k = 2; k <= WATCHDOG_PAUSE_MAX_POST_DRAIN + 1; k += 1) {
      await h.store.saveNode('p-wd9-p1-3', {
        id: `n-busy-${k}`,
        projectId: 'p-wd9-p1-3',
        rev: 1,
        status: 'completed',
        title: `Post-drain node ${k}`,
        prompt: 'opt',
        execution: DEFAULT_EXEC,
        needs: {},
        git: { baseCommit: BASE_COMMIT, headCommit: COMMIT_1 },
        report: { success: true, summary: `done ${k}` },
        timestamps: { createdAt: tPause + k * 5_000, startedAt: tPause + k * 5_000, completedAt: tPause + k * 5_000 + 500 },
      });
      h.events.push({ type: 'turn/end', time: tPause + k * 5_000 + 1_000, data: { turn: h.currentTurn(), reason: { kind: 'completed' } } });
      await h.wdMgr.tick(tPause + k * 5_000 + 1_500);
    }
    // Even after reaching WATCHDOG_PAUSE_MAX_POST_DRAIN with unverified work, Watchdog MUST stay enabled!
    assert.equal(h.store.getProject('p-wd9-p1-3').watchdog.enabled, true, 'hitting post-drain retry cap must keep watchdog enabled, NEVER conclude unverified work');
    assert.notEqual(h.store.getProject('p-wd9-p1-3').watchdog.lastStopReason, 'paused_concluded');
  });

  // P2-1 E2E: human chat followed by Watchdog reply resets adaptive healthy backoff from 20m back to 10m
  await t.test('P2-1 E2E: human message followed by Watchdog turn/end resets healthy scheduled backoff to 1x', async (sub) => {
    const h = await makeMgrHarness(sub, 'p-wd9-p2-1');
    await h.store.saveNode('p-wd9-p2-1', {
      id: 'n-healthy',
      projectId: 'p-wd9-p2-1',
      rev: 1,
      status: 'running',
      title: 'Healthy worker',
      prompt: 'opt',
      execution: DEFAULT_EXEC,
      needs: {},
      git: { baseCommit: BASE_COMMIT },
      timestamps: { createdAt: h.now, startedAt: h.now, lastActivityAt: h.now },
    });
    // Trigger 1st healthy scheduled check at +11m -> raises streak to 1 (normally 20m next interval)
    const t1 = h.now + 11 * 60_000;
    await h.wdMgr.tick(t1);
    assert.equal(h.messages.length, 2, '1st scheduled check sent at +11m');
    h.events.push({ type: 'turn/end', time: t1 + 1_000, data: { turn: h.currentTurn(), reason: { kind: 'completed' } } });

    // Human chats with Watchdog at +12m, and Watchdog replies + finishes turn at +12m10s
    const tHuman = t1 + 60_000;
    const humanTurn = h.nextTurn();
    h.events.push({ type: 'turn/start', time: tHuman, data: { turn: humanTurn } });
    h.events.push({ type: 'user/message', time: tHuman + 1, data: { source: { kind: 'user', rpcId: 'human-msg-1' } } });
    h.events.push({ type: 'assistant/message', time: tHuman + 5_000, data: { text: '好的，已记下。' } });
    h.events.push({ type: 'turn/end', time: tHuman + 10_000, data: { turn: humanTurn, reason: { kind: 'completed' } } });

    // At +10m15s after Watchdog's reply (well under the 20m backed-off cadence!), backoff MUST have reset to 10m!
    await h.wdMgr.tick(tHuman + 10_000 + 10 * 60_000 + 5_000);
    assert.equal(h.messages.length, 3, 'human activity followed by reply must reset backoff from 20m back to 10m');
  });
});

test('WDOG-10 (Audit P1-01..P1-04, P2-01..P2-04): strict turn correlation, empty-DAG digest, lifecycle rev races, budget-exhausted suppression, numbered turn/end, legacy released leases, deferred wrapUp commit, and >1024-event interactive scan', async (t) => {
  const makeSessionAgent = (evList) => ({
    session: {
      id: 'sess-unit',
      get seq() { return evList.length; },
      eventAt: (i) => evList[i],
    },
  });

  // --- P1-01: Strict unambiguous turn correlation ---
  // (a) Pause wakeup lacks turn/start, followed by next turn's turn/start + user/message + turn/end -> MUST NOT borrow turn 3!
  const borrowNextTurnEvents = [
    { type: 'user/message', time: 1000, data: { source: { kind: 'user', rpcId: 'wd-pause-no-start' } } },
    { type: 'turn/start', time: 1010, data: { turn: 3 } },
    { type: 'user/message', time: 1011, data: { source: { kind: 'user', rpcId: 'wd-wrapup-next' } } },
    { type: 'turn/end', time: 1020, data: { turn: 3, reason: { kind: 'completed' } } },
  ];
  assert.equal(
    inspectPauseTurnOutcome(makeSessionAgent(borrowNextTurnEvents), { at: 1000, beforeSeq: 0, postSeq: 1, rpcId: 'wd-pause-no-start' }),
    'pending',
    'P1-01a: forward scan must NEVER borrow a later turn/start owned by the next user/Host message',
  );

  // (b) Duplicate turn/start with same turn number -> ambiguous -> fail closed 'pending'!
  const dupTurnStartEvents = [
    { type: 'turn/start', time: 990, data: { turn: 2 } },
    { type: 'turn/start', time: 1000, data: { turn: 2 } },
    { type: 'user/message', time: 1001, data: { source: { kind: 'user', rpcId: 'wd-dup-start' } } },
    { type: 'turn/end', time: 1010, data: { turn: 2, reason: { kind: 'completed' } } },
  ];
  assert.equal(
    inspectPauseTurnOutcome(makeSessionAgent(dupTurnStartEvents), { at: 1000, beforeSeq: 0, postSeq: 3, rpcId: 'wd-dup-start' }),
    'pending',
    'P1-01b: duplicate turn/start numbers must fail closed',
  );

  // (c) Intervening user message inside turn span before turn/end -> fail closed 'pending'!
  const interveningUserMsg = [
    { type: 'turn/start', time: 1000, data: { turn: 2 } },
    { type: 'user/message', time: 1001, data: { source: { kind: 'user', rpcId: 'wd-span-1' } } },
    { type: 'user/message', time: 1005, data: { source: { kind: 'user', rpcId: 'human-interrupt' } } },
    { type: 'turn/end', time: 1010, data: { turn: 2, reason: { kind: 'completed' } } },
  ];
  assert.equal(
    inspectPauseTurnOutcome(makeSessionAgent(interveningUserMsg), { at: 1000, beforeSeq: 0, postSeq: 2, rpcId: 'wd-span-1' }),
    'pending',
    'P1-01c: intervening user/Host message inside turn span must fail closed',
  );

  // (d) Structured numbered stream missing target rpcId -> fail closed 'pending' (never fall back to stub)!
  const missingRpcStructured = [
    { type: 'turn/start', time: 1000, data: { turn: 5 } },
    { type: 'turn/end', time: 1010, data: { turn: 5, reason: { kind: 'completed' } } },
  ];
  assert.equal(
    inspectPauseTurnOutcome(makeSessionAgent(missingRpcStructured), { at: 1000, beforeSeq: 0, postSeq: 0, rpcId: 'wd-missing-rpc' }),
    'pending',
    'P1-01d: missing target rpcId in a structured numbered stream must fail closed',
  );

  // --- P2-01: Numbered turn/end without reason & explicit success marker must NOT be classified completed ---
  assert.equal(classifyTurnEnd({ type: 'turn/end', data: { turn: 2 } }), null);
  assert.equal(classifyTurnEnd({ type: 'turn/end', data: { turn: 2, ok: true } }), 'completed');
  assert.equal(classifyTurnEnd({ type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } }), 'completed');
  assert.equal(classifyTurnEnd({ type: 'turn/end', data: {} }), 'completed', 'unnumbered legacy mock stub stays compatible');
  const numberedMissingReason = [
    { type: 'turn/start', time: 1000, data: { turn: 2 } },
    { type: 'user/message', time: 1001, data: { source: { kind: 'user', rpcId: 'wd-no-reason' } } },
    { type: 'turn/end', time: 1010, data: { turn: 2 } },
  ];
  assert.equal(
    inspectPauseTurnOutcome(makeSessionAgent(numberedMissingReason), { at: 1000, beforeSeq: 0, postSeq: 2, rpcId: 'wd-no-reason' }),
    'pending',
    'P2-01: numbered turn/end without reason or explicit success marker must remain pending',
  );

  // --- P2-02: Legacy released lease / zero resourcesHeld are settled in both hasUnsettledOwner & hasUnsettledWatchdogWork ---
  const legacyZeroNode = {
    id: 'gpu-legacy-0',
    kind: 'gpu_job',
    status: 'completed',
    lease: { state: 'released', verifiedClean: true },
    resourcesHeld: { gpu: 0 },
  };
  const legacyEmptyResNode = {
    id: 'n-legacy-empty',
    kind: 'experiment',
    status: 'failed',
    resourcesHeld: {},
  };
  assert.equal(hasUnsettledOwner(legacyZeroNode), false);
  assert.equal(hasUnsettledOwner(legacyEmptyResNode), false);
  assert.equal(hasUnsettledWatchdogWork({}, [legacyZeroNode, legacyEmptyResNode], Date.now()), false);
  assert.equal(hasUnsettledOwner({ id: 'n-held', status: 'failed', resourcesHeld: { gpu: 1 } }), true);

  // --- P2-04 unit: >1,024 events after human message MUST STILL detect human activity ---
  const longEvents = [
    { type: 'user/message', time: 1000, data: { source: { kind: 'user', rpcId: 'wd-host-old' } } },
    { type: 'user/message', time: 2000, data: { source: { kind: 'user', rpcId: 'human-deep' } } },
  ];
  for (let i = 0; i < 1500; i += 1) {
    longEvents.push({ type: 'tool/result', time: 2001 + i, data: { ok: true } });
  }
  assert.equal(
    hasInteractiveWatchdogActivity(makeSessionAgent(longEvents), 1000),
    true,
    'P2-04: stateless check must detect human activity even >1,024 events behind head',
  );
  const scanCursor = { sessionId: 'sess-unit', lastScannedSeq: 0, lastHumanTs: 0, sawUntimedHumanAfterSeq: -1 };
  assert.equal(hasInteractiveWatchdogActivity(makeSessionAgent(longEvents), 1000, scanCursor), true);
  assert.equal(scanCursor.lastScannedSeq, longEvents.length);
  // Adding 200 more tool events still remembers human activity via incremental cursor!
  for (let i = 0; i < 200; i += 1) {
    longEvents.push({ type: 'assistant/delta', time: 5000 + i, data: { text: '.' } });
  }
  assert.equal(hasInteractiveWatchdogActivity(makeSessionAgent(longEvents), 1000, scanCursor), true);
  assert.equal(hasInteractiveWatchdogActivity(makeSessionAgent(longEvents), 2500, scanCursor), false);

  // Helper to build full WatchdogManager harness for E2E checks (P1-02, P1-03, P1-04, P2-03, P2-04)
  async function makeAuditHarness(sub, projectId, { onResume = null, onFlush = null } = {}) {
    const { root, store, kernel } = await makeStore(sub);
    const now = Date.now();
    await store.saveProject({
      id: projectId,
      name: projectId,
      brief: 'opt',
      mode: 'auto',
      revision: 1,
      repo: { path: '/repo/a', worktreeRoot: join(root, 'wt'), baseCommit: BASE_COMMIT },
      counters: { nodes: 0, nextNodeSeq: 1, eventSeq: 5 },
      config: normalizeConfig({ executionMode: 'local', resourcePools: { gpu: 2 }, auto: { maxWallClockMs: 4 * 60 * 60_000 } }),
    });
    kernel.load(projectId);
    const events = [];
    const messages = [];
    let turnCounter = 0;
    let liveSid = null;
    const fakeAgent = {
      id: 'wd-audit',
      status: 'idle',
      inbox: { nextTurn: [], nextStep: [] },
      session: { id: 'wd-audit', get seq() { return events.length; }, eventAt: (i) => events[i] },
      model: { select() {} },
      followup(msg) {
        messages.push(msg);
        turnCounter += 1;
        events.push({ type: 'turn/start', time: Date.now(), data: { turn: turnCounter } });
        events.push({ type: 'user/message', time: Date.now(), data: { source: { kind: 'user', rpcId: msg.source.rpcId } } });
      },
    };
    let liveLookupEnabled = true;
    const ctx = {
      agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' }) },
      agentPresets: { async mount() {} },
      agents: {
        get: (id) => (liveLookupEnabled && id && id === liveSid ? fakeAgent : null),
        create: async ({ sessionId }) => {
          liveSid = sessionId;
          fakeAgent.id = sessionId;
          fakeAgent.session.id = sessionId;
          return { agent: fakeAgent };
        },
        resume: async ({ resumeSessionId }) => {
          if (typeof onResume === 'function') await onResume();
          liveSid = resumeSessionId;
          return { agent: fakeAgent };
        },
      },
    };
    let autoStatus = {
      status: 'running',
      strategy: 'autonomous',
      startedAt: now,
      pauseReason: null,
      lastPauseAt: null,
      autonomy: { goal: 'opt', goalPolicy: 'optimize', bestNodeId: null },
    };
    let wallBudget = {
      configured: true,
      maxWallClockMs: 4 * 60 * 60_000,
      elapsedWallMs: 60_000,
      remainingWallMs: 4 * 60 * 60_000 - 60_000,
      remainingRatio: 0.99,
    };
    const autoListeners = new Set();
    const wdMgr = createWatchdogManager({
      ctx,
      store,
      kernel,
      auto: {
        statusOf: () => autoStatus,
        wallBudgetStatus: () => wallBudget,
        onEvent: (fn) => {
          autoListeners.add(fn);
          return () => autoListeners.delete(fn);
        },
      },
      requireProject: (pid) => store.getProject(pid),
      commitProjectFields: async (pid, fields) => {
        const cur = store.getProject(pid);
        await store.saveProject({ ...cur, ...fields });
      },
      observerSnapshot: () => ({ stalled: [], starving: [] }),
      waitForEvents: async () => ({ events: [], next: 5, cursor: 5, timedOut: true }),
      recordSessionUsage: async () => { if (typeof onFlush === 'function') await onFlush(); },
      tickIntervalMs: 0,
    });
    sub.after(() => wdMgr.dispose());
    await wdMgr.startWatchdog(projectId, { enabled: true, wrapUpMinutes: 30, checkIntervalMinutes: 10 });
    events.push({ type: 'turn/end', time: now + 100, data: { turn: turnCounter, reason: { kind: 'completed' } } });
    return {
      store,
      wdMgr,
      fakeAgent,
      events,
      messages,
      now,
      currentTurn: () => turnCounter,
      nextTurn: () => { turnCounter += 1; return turnCounter; },
      setAutoStatus: (s) => { autoStatus = s; },
      getAutoStatus: () => autoStatus,
      setWallBudget: (b) => { wallBudget = b; },
      setLiveLookup: (v) => { liveLookupEnabled = v; },
      emitAutoEvent: async (evt) => {
        for (const fn of autoListeners) fn(evt);
        await new Promise((r) => setTimeout(r, 20));
      },
    };
  }

  // --- P1-02 E2E: Empty DAG digest `""` detects newly added completed node & prevents premature paused_concluded ---
  await t.test('P1-02 E2E: empty DAG digest "" triggers post-drain when new node settles instead of premature paused_concluded', async (sub) => {
    let flushHook = null;
    const h = await makeAuditHarness(sub, 'p-wd10-p102', { onFlush: async () => { if (flushHook) await flushHook(); } });
    assert.equal(h.store.listNodes('p-wd10-p102').length, 0, 'precondition: empty DAG');
    const tPause = h.now + 60_000;
    h.setAutoStatus({ ...h.getAutoStatus(), status: 'paused', pauseReason: 'goalPlateau', lastPauseAt: tPause });
    await h.wdMgr.tick(tPause);
    // While Watchdog runs its pause turn on an empty DAG, a new node is created & completes!
    await h.store.saveNode('p-wd10-p102', {
      id: 'n-from-empty',
      projectId: 'p-wd10-p102',
      rev: 1,
      status: 'completed',
      title: 'Appeared from empty DAG',
      prompt: 'opt',
      execution: DEFAULT_EXEC,
      needs: {},
      git: { baseCommit: BASE_COMMIT, headCommit: COMMIT_1 },
      report: { success: true, summary: 'done' },
      timestamps: { createdAt: tPause + 100, startedAt: tPause + 100, completedAt: tPause + 200 },
    });
    h.events.push({ type: 'turn/end', time: tPause + 500, data: { turn: h.currentTurn(), reason: { kind: 'completed' } } });
    const msgsBefore = h.messages.length;
    await h.wdMgr.tick(tPause + 600);
    assert.equal(h.store.getProject('p-wd10-p102').watchdog.enabled, true, 'empty DAG digest "" -> non-empty must NOT conclude prematurely');
    assert.equal(h.messages.length, msgsBefore + 1, 'must send post-drain wakeup for node added after empty DAG');

    // Also test empty DAG -> new node arriving DURING stopWatchdog flush!
    const h2 = await makeAuditHarness(sub, 'p-wd10-p102b', {
      onFlush: async () => {
        await h2.store.saveNode('p-wd10-p102b', {
          id: 'n-during-flush',
          projectId: 'p-wd10-p102b',
          rev: 1,
          status: 'completed',
          title: 'Arrived during flush',
          prompt: 'opt',
          execution: DEFAULT_EXEC,
          needs: {},
          git: { baseCommit: BASE_COMMIT, headCommit: COMMIT_1 },
          report: { success: true, summary: 'done' },
          timestamps: { createdAt: tPause + 550, completedAt: tPause + 560 },
        });
      },
    });
    h2.setAutoStatus({ ...h2.getAutoStatus(), status: 'paused', pauseReason: 'goalPlateau', lastPauseAt: tPause });
    await h2.wdMgr.tick(tPause);
    h2.events.push({ type: 'turn/end', time: tPause + 500, data: { turn: h2.currentTurn(), reason: { kind: 'completed' } } });
    await h2.wdMgr.tick(tPause + 600);
    assert.equal(h2.store.getProject('p-wd10-p102b').watchdog.enabled, true, 'expectedPause.nodeDigest="" must abort stopWatchdog when node arrives during flush');
  });

  // --- P1-03 E2E: Lifecycle revision guards human stopWatchdog against racing nudge AND stale auto/stopped from old generation ---
  await t.test('P1-03 E2E: lifecycle revision prevents in-flight nudge from clobbering human stop and blocks stale auto/stopped from killing Gen 2', async (sub) => {
    let releaseResume;
    let resumeEntered;
    const resumeEnteredP = new Promise((r) => { resumeEntered = r; });
    const resumeGateP = new Promise((r) => { releaseResume = r; });
    const h = await makeAuditHarness(sub, 'p-wd10-p103', {
      onResume: async () => {
        resumeEntered();
        await resumeGateP;
      },
    });
    // Force ensureWatchdogSession to take the async resume path during nudge
    h.setLiveLookup(false);
    const tPause = h.now + 60_000;
    h.setAutoStatus({ ...h.getAutoStatus(), status: 'paused', pauseReason: 'maxCycles', lastPauseAt: tPause });
    const msgsBefore = h.messages.length;
    const racingTickP = h.wdMgr.tick(tPause);
    await resumeEnteredP;

    // Human explicitly stops Watchdog while tick's nudge is awaiting resume!
    await h.wdMgr.stopWatchdog('p-wd10-p103', { reason: 'human_stop' });
    assert.equal(h.store.getProject('p-wd10-p103').watchdog.enabled, false);

    // Let the stale resume complete -> MUST NOT re-enable watchdog or dispatch a message!
    releaseResume();
    await racingTickP;
    assert.equal(h.store.getProject('p-wd10-p103').watchdog.enabled, false, 'stale nudge must NOT overwrite human stopWatchdog');
    assert.equal(h.messages.length, msgsBefore, 'stale nudge must NOT enqueue a followup after human stop');

    // Now start Gen 2 and send a stale auto/stopped event belonging to old Gen 1 -> MUST NOT disable Gen 2!
    h.setLiveLookup(true);
    const gen1 = h.now;
    const gen2 = h.now + 120_000;
    h.setAutoStatus({ ...h.getAutoStatus(), status: 'running', startedAt: gen2, pauseReason: null, lastPauseAt: null });
    await h.wdMgr.startWatchdog('p-wd10-p103', { enabled: true });
    await h.emitAutoEvent({
      type: 'auto/stopped',
      projectId: 'p-wd10-p103',
      status: { status: 'stopped', startedAt: gen1 },
    });
    assert.equal(h.store.getProject('p-wd10-p103').watchdog.enabled, true, 'stale auto/stopped from Gen 1 must NOT kill active Gen 2 Watchdog');
  });

  // --- P1-04 E2E: Budget-exhausted terminal pause + permanently unsettled work suppresses repeated paid prompts ---
  await t.test('P1-04 E2E: exhausted total budget + permanently unsettled work stops paid pause spam and only re-wakes on settlement change', async (sub) => {
    const h = await makeAuditHarness(sub, 'p-wd10-p104');
    const tPause = h.now + 60_000;
    // Simulate a 4h run that already emitted wrap-up & final countdown earlier before hitting 0m remaining.
    const projInit = h.store.getProject('p-wd10-p104');
    await h.store.saveProject({
      ...projInit,
      watchdog: { ...projInit.watchdog, wrapUpNotifiedWindow: h.now, finalWrapUpNotifiedWindow: h.now },
    });
    await h.store.saveNode('p-wd10-p104', {
      id: 'gpu-stuck',
      projectId: 'p-wd10-p104',
      kind: 'gpu_job',
      parentId: 'n-0001',
      rev: 1,
      status: 'failed',
      title: 'Permanently unsettled gpu_job',
      prompt: 'bench',
      resourcesHeld: { gpu: 1 },
      termination: { verifiedClean: false },
      timestamps: { createdAt: h.now, startedAt: h.now, completedAt: tPause - 5_000 },
    });
    h.setWallBudget({
      configured: true,
      maxWallClockMs: 4 * 60 * 60_000,
      elapsedWallMs: 4 * 60 * 60_000,
      remainingWallMs: 0,
      remainingRatio: 0,
    });
    h.setAutoStatus({ ...h.getAutoStatus(), status: 'paused', pauseReason: 'maxTotalWallClock', lastPauseAt: tPause });

    const faultsBefore = faultSnapshot(128).recent.filter((f) => f.operation === 'lab/watchdog.pauseUnsettledBudgetExhausted').length;
    await h.wdMgr.tick(tPause);
    const msgsAfterInitialPause = h.messages.length;
    assert.equal(msgsAfterInitialPause, 2, 'initial pause wakeup sent');
    // Watchdog cleanly completes initial pause turn
    h.events.push({ type: 'turn/end', time: tPause + 1_000, data: { turn: h.currentTurn(), reason: { kind: 'completed' } } });

    // Advance clock across 20 ticks (200 minutes) while state is unchanged -> ZERO extra paid prompts!
    for (let i = 1; i <= 20; i += 1) {
      await h.wdMgr.tick(tPause + i * 10 * 60_000);
    }
    assert.equal(h.messages.length, msgsAfterInitialPause, 'P1-04: must NOT send periodic paid pause prompts when budget exhausted & unsettled state unchanged');
    const faultsAfter = faultSnapshot(128).recent.filter((f) => f.operation === 'lab/watchdog.pauseUnsettledBudgetExhausted').length;
    assert.equal(faultsAfter - faultsBefore, 1, 'must emit at most ONE bounded warning fault per unchanged digest');

    // Once the unsettled gpu_job finally settles cleanly, post-drain wakes Watchdog ONCE and then concludes!
    await h.store.saveNode('p-wd10-p104', {
      ...h.store.getNode('p-wd10-p104', 'gpu-stuck'),
      resourcesHeld: null,
      termination: { verifiedClean: true },
    });
    await h.wdMgr.tick(tPause + 210 * 60_000);
    assert.equal(h.messages.length, msgsAfterInitialPause + 1, 'clearing unsettled gpu_job must re-wake Watchdog once for post-drain');
    h.events.push({ type: 'turn/end', time: tPause + 210 * 60_000 + 1_000, data: { turn: h.currentTurn(), reason: { kind: 'completed' } } });
    await h.wdMgr.tick(tPause + 210 * 60_000 + 2_000);
    assert.equal(h.store.getProject('p-wd10-p104').watchdog.enabled, false);
    assert.equal(h.store.getProject('p-wd10-p104').watchdog.lastStopReason, 'paused_concluded');
  });

  // --- P2-03 E2E: Wrap-up notification state is NOT persisted until enqueue actually succeeds ---
  await t.test('P2-03 E2E: busy Watchdog defers wrapUpNotifiedWindow persistence until next idle tick delivers reminder', async (sub) => {
    const h = await makeAuditHarness(sub, 'p-wd10-p203');
    h.setWallBudget({
      configured: true,
      maxWallClockMs: 4 * 60 * 60_000,
      elapsedWallMs: 3.6 * 60 * 60_000,
      remainingWallMs: 24 * 60_000,
      remainingRatio: 0.10,
    });
    const msgsBefore = h.messages.length;
    h.fakeAgent.status = 'running'; // busy!
    await h.wdMgr.tick(h.now + 60_000);
    assert.equal(h.messages.length, msgsBefore, 'busy agent must not receive wrap-up nudge');
    assert.equal(h.store.getProject('p-wd10-p203').watchdog.wrapUpNotifiedWindow ?? null, null, 'P2-03: wrapUpNotifiedWindow must NOT be persisted while enqueue was skipped');

    // Next idle tick delivers the wrap-up reminder and THEN persists wrapUpNotifiedWindow!
    h.fakeAgent.status = 'idle';
    await h.wdMgr.tick(h.now + 70_000);
    assert.equal(h.messages.length, msgsBefore + 1, 'wrap-up reminder must be delivered on next idle tick');
    assert.equal(h.store.getProject('p-wd10-p203').watchdog.wrapUpNotifiedWindow, h.now);
  });

  // --- P2-04 E2E: Human message followed by >1,024 tool events still resets healthy backoff via incremental cursor ---
  await t.test('P2-04 E2E: >1,024 events after human message still reset Watchdog healthy backoff', async (sub) => {
    const h = await makeAuditHarness(sub, 'p-wd10-p204');
    await h.store.saveNode('p-wd10-p204', {
      id: 'n-healthy',
      projectId: 'p-wd10-p204',
      rev: 1,
      status: 'running',
      title: 'Healthy worker',
      prompt: 'opt',
      execution: DEFAULT_EXEC,
      needs: {},
      git: { baseCommit: BASE_COMMIT },
      timestamps: { createdAt: h.now, startedAt: h.now, lastActivityAt: h.now },
    });
    // Trigger 1st healthy scheduled check -> raises backoff streak to 1 (20m)
    const t1 = h.now + 11 * 60_000;
    await h.wdMgr.tick(t1);
    assert.equal(h.messages.length, 2);
    h.events.push({ type: 'turn/end', time: t1 + 1_000, data: { turn: h.currentTurn(), reason: { kind: 'completed' } } });

    // Human speaks, followed by 1,200 tool/delta events and Watchdog reply
    const tHuman = t1 + 60_000;
    const hTurn = h.nextTurn();
    h.events.push({ type: 'turn/start', time: tHuman, data: { turn: hTurn } });
    h.events.push({ type: 'user/message', time: tHuman + 1, data: { source: { kind: 'user', rpcId: 'human-1500' } } });
    for (let i = 0; i < 1200; i += 1) {
      h.events.push({ type: 'tool/result', time: tHuman + 10 + i, data: { idx: i } });
    }
    const tReplyEnd = tHuman + 5_000;
    h.events.push({ type: 'turn/end', time: tReplyEnd, data: { turn: hTurn, reason: { kind: 'completed' } } });

    // At +10m10s after reply end (far under 20m backed-off interval), backoff MUST have reset to 10m!
    await h.wdMgr.tick(tReplyEnd + 10 * 60_000 + 10_000);
    assert.equal(h.messages.length, 3, 'P2-04: human message >1,024 events back must still reset backoff from 20m to 10m');
  });
});

test('WDOG-11 (Graceful shutdown from Wave1 log audit): autoStop & stopWatchdog cancel active Watchdog turn/inbox without self-deadlock or post-stop LLM calls', async (t) => {
  const { root, store, kernel } = await makeStore(t);
  const now = Date.now();
  const projectId = 'p-wd11-shutdown';
  await store.saveProject({
    id: projectId,
    name: 'Graceful Shutdown',
    brief: 'opt',
    mode: 'auto',
    revision: 1,
    repo: { path: '/repo/a', worktreeRoot: join(root, 'wt'), baseCommit: BASE_COMMIT },
    counters: { nodes: 0, nextNodeSeq: 1, eventSeq: 5 },
    config: normalizeConfig({ executionMode: 'local', resourcePools: { gpu: 2 }, auto: { maxWallClockMs: 4 * 60 * 60_000 } }),
  });
  kernel.load(projectId);

  const cancels = [];
  const callOrder = [];
  let idleResolver = null;
  let idlePromise = Promise.resolve();
  let liveSid = null;
  const fakeAgent = {
    id: 'wd-shutdown',
    status: 'running',
    inbox: { nextTurn: [], nextStep: [] },
    session: { id: 'wd-shutdown', seq: 0, eventAt: () => null },
    model: { select() {} },
    followup() {},
    cancel(cause) {
      cancels.push(cause);
      callOrder.push(`cancel:${cause?.kind}:${cause?.reason ?? ''}`);
      if (idleResolver) {
        const r = idleResolver;
        idleResolver = null;
        setTimeout(() => { fakeAgent.status = 'idle'; r(); }, 15);
      }
    },
    whenIdle() {
      callOrder.push('whenIdle');
      return idlePromise;
    },
  };
  const ctx = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' }) },
    agentPresets: { async mount() {} },
    agents: {
      get: (id) => (id && id === liveSid ? fakeAgent : null),
      create: async ({ sessionId }) => {
        liveSid = sessionId;
        fakeAgent.id = sessionId;
        fakeAgent.session.id = sessionId;
        return { agent: fakeAgent };
      },
      resume: async ({ resumeSessionId }) => { liveSid = resumeSessionId; return { agent: fakeAgent }; },
    },
  };
  const autoListeners = new Set();
  let autoStatus = { status: 'running', strategy: 'autonomous', startedAt: now, pauseReason: null, lastPauseAt: null };
  const fakeAuto = {
    statusOf: () => autoStatus,
    wallBudgetStatus: () => ({ configured: true, maxWallClockMs: 4 * 60 * 60_000, elapsedWallMs: 60_000, remainingWallMs: 4 * 60 * 60_000 - 60_000, remainingRatio: 0.99 }),
    stop: async () => {
      callOrder.push('rawAutoStop');
      autoStatus = { ...autoStatus, status: 'off' };
      return autoStatus;
    },
    onEvent: (fn) => { autoListeners.add(fn); return () => autoListeners.delete(fn); },
  };
  const service = createLabService({
    ctx,
    store,
    kernel,
    git: {},
    runtime: { decorateNodes: (_p, l) => l, cancel: async () => ({ status: 'cancelled' }) },
    transcript: null,
    orchestrator: { cancelProjectRuns: async () => {} },
    auto: fakeAuto,
    cluster: null,
    clusterAdmin: null,
  });
  t.after(() => service.disposeWatchdogSupervisor());
  service.startWatchdogSupervisor();
  assert.equal(autoListeners.size, 1, 'M7: supervisor must actually register auto event listener before testing stale auto/stopped');

  // 1) Watchdog itself invokes `auto_stop` via agentTool while its turn is active (`whenIdle` never resolves until tool returns!):
  //    MUST cancel Watchdog synchronously (preventing post-auto_stop LLM call) WITHOUT deadlocking on `whenIdle`!
  await service.startWatchdog(projectId, { enabled: true });
  assert.ok(liveSid);
  idlePromise = new Promise(() => {}); // would hang forever if self-awaited!
  callOrder.length = 0;
  cancels.length = 0;
  await service.agentTool(
    { action: 'auto_stop', projectId },
    { agent: { id: liveSid, session: { id: liveSid, header: { meta: { agentPreset: WATCHDOG_PRESET } } } } },
  );
  assert.equal(store.getProject(projectId).watchdog.enabled, false);
  assert.equal(cancels.length, 1);
  assert.deepEqual(cancels[0], { kind: 'hook', reason: 'watchdog_stopped:auto_stopped' });
  assert.ok(!callOrder.includes('whenIdle'), 'self auto_stop from Watchdog must NEVER deadlock awaiting its own whenIdle()');
  assert.ok(
    callOrder.indexOf('cancel:hook:watchdog_stopped:auto_stopped') < callOrder.indexOf('rawAutoStop'),
    'Watchdog must be cancelled BEFORE rawAutoStop flips autoStatus to off',
  );

  // 2) External caller (Arm A driver / operator) calls `service.autoStop(projectId)` while Watchdog is busy:
  //    MUST cancel Watchdog AND await `whenIdle()` BEFORE calling `rawAutoStop`!
  autoStatus = { status: 'running', strategy: 'autonomous', startedAt: now + 1000, pauseReason: null, lastPauseAt: null };
  fakeAgent.status = 'running';
  await service.startWatchdog(projectId, { enabled: true });
  idlePromise = new Promise((r) => { idleResolver = r; });
  callOrder.length = 0;
  cancels.length = 0;
  await service.autoStop(projectId);
  assert.equal(fakeAgent.status, 'idle', 'external autoStop must wait for cancelled Watchdog turn to settle to idle');
  assert.equal(cancels.length, 1);
  assert.ok(callOrder.includes('whenIdle'));
  assert.ok(callOrder.indexOf('whenIdle') < callOrder.indexOf('rawAutoStop'), 'external autoStop must drain Watchdog before rawAutoStop');

  // 3) Stale `auto/stopped` event from old generation MUST NOT cancel active Gen-3 Watchdog!
  const gen3 = now + 5000;
  autoStatus = { status: 'running', strategy: 'autonomous', startedAt: gen3, pauseReason: null, lastPauseAt: null };
  fakeAgent.status = 'running';
  await service.startWatchdog(projectId, { enabled: true });
  cancels.length = 0;
  for (const fn of autoListeners) {
    fn({ type: 'auto/stopped', projectId, status: { status: 'stopped', startedAt: now } });
  }
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(cancels.length, 0, 'stale Gen-1 auto/stopped must NOT cancel active Gen-3 Watchdog agent');
  assert.equal(store.getProject(projectId).watchdog.enabled, true);

  // 4) Disposing watchdog supervisor cancels any remaining enabled Watchdog with `{ kind: 'disposed' }`!
  service.disposeWatchdogSupervisor();
  assert.deepEqual(cancels.at(-1), { kind: 'disposed' });
});

test('WDOG-12 (Audit B1, H1-H5, H10): shutdown fence, non-blocking rawAutoStop on hung readSurface, lifecycle serialization, rejection safety, lock-safe merge, terminal-pause urgent alerts, and explicit stop immunity', async (t) => {
  // --- B1: Hung readSurface() / recordSessionUsage MUST NEVER block rawAutoStop or hang autoStop ---
  await t.test('B1: hung readSurface() cannot block rawAutoStop worker cancellation or hang external autoStop', async (sub) => {
    const { root, store, kernel } = await makeStore(sub);
    const now = Date.now();
    const projectId = 'p-wd12-b1';
    await store.saveProject({
      id: projectId,
      name: 'B1 Hung ReadSurface',
      brief: 'opt',
      mode: 'auto',
      revision: 1,
      repo: { path: '/repo/b1', worktreeRoot: join(root, 'wt'), baseCommit: BASE_COMMIT },
      counters: { nodes: 1, nextNodeSeq: 2, eventSeq: 5 },
      config: normalizeConfig({ executionMode: 'local', resourcePools: { gpu: 2 }, auto: { maxWallClockMs: 4 * 60 * 60_000 } }),
    });
    await store.saveNode(projectId, {
      id: 'n-0001',
      projectId,
      rev: 1,
      status: 'running',
      title: 'Running GPU worker',
      prompt: 'opt',
      timestamps: { createdAt: now - 5_000, startedAt: now - 5_000 },
    });
    kernel.load(projectId);

    let liveSid = null;
    const cancelledNodes = [];
    const callOrder = [];
    const fakeAgent = {
      id: 'wd-b1',
      status: 'idle',
      inbox: { nextTurn: [], nextStep: [] },
      session: { id: 'wd-b1', seq: 0, eventAt: () => null },
      model: { select() {} },
      followup() {},
      cancel() { callOrder.push('wdCancel'); },
      whenIdle: () => Promise.resolve(),
    };
    const ctx = {
      agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-v4.1-flash' }) },
      agentPresets: { async mount() {} },
      sessionQuery: {
        // Permanently hung readSurface() — simulates slow/dead DSH session store at 4h deadline!
        readSurface: () => {
          callOrder.push('readSurfaceStart');
          return new Promise(() => {});
        },
      },
      agents: {
        get: (id) => (id && id === liveSid ? fakeAgent : null),
        create: async ({ sessionId }) => {
          liveSid = sessionId;
          fakeAgent.id = sessionId;
          fakeAgent.session.id = sessionId;
          return { agent: fakeAgent };
        },
        resume: async ({ resumeSessionId }) => { liveSid = resumeSessionId; return { agent: fakeAgent }; },
      },
    };
    let autoStatus = { status: 'running', strategy: 'autonomous', startedAt: now, pauseReason: null, lastPauseAt: null };
    const fakeAuto = {
      statusOf: () => autoStatus,
      wallBudgetStatus: () => ({ configured: true, maxWallClockMs: 4 * 60 * 60_000, elapsedWallMs: 60_000, remainingWallMs: 4 * 60 * 60_000 - 60_000, remainingRatio: 0.99 }),
      stop: async () => {
        callOrder.push('rawAutoStop');
        autoStatus = { ...autoStatus, status: 'off' };
        return autoStatus;
      },
      onEvent: () => () => {},
    };
    const service = createLabService({
      ctx,
      store,
      kernel,
      git: {},
      runtime: {
        decorateNodes: (_p, l) => l,
        cancel: async (_pid, nid) => {
          cancelledNodes.push(nid);
          await store.saveNode(projectId, { ...store.getNode(projectId, nid), status: 'cancelled' });
          return { node: store.getNode(projectId, nid) };
        },
      },
      transcript: null,
      orchestrator: { cancelProjectRuns: async () => {} },
      auto: fakeAuto,
      cluster: null,
      clusterAdmin: null,
    });
    sub.after(() => service.disposeWatchdogSupervisor());

    await service.startWatchdog(projectId, { enabled: true });
    callOrder.length = 0;

    const t0 = Date.now();
    const stopRes = await service.autoStop(projectId, { cancelRunning: true, flushTimeoutMs: 60 });
    const elapsedMs = Date.now() - t0;

    assert.equal(stopRes.status, 'off');
    assert.deepEqual(cancelledNodes, ['n-0001'], 'B1: rawAutoStop MUST reach runtime.cancel even when readSurface() hangs forever');
    assert.equal(store.getProject(projectId).watchdog.enabled, false, 'B1: watchdog.enabled=false MUST persist even when readSurface() hangs');
    assert.ok(elapsedMs < 1_000, `B1: autoStop must complete within bounded flush timeout (took ${elapsedMs}ms)`);
    assert.ok(callOrder.includes('wdCancel') && callOrder.includes('rawAutoStop'));
    assert.ok(callOrder.indexOf('wdCancel') < callOrder.indexOf('rawAutoStop'), 'Watchdog cancel must precede rawAutoStop');
    if (callOrder.includes('readSurfaceStart')) {
      assert.ok(callOrder.indexOf('rawAutoStop') < callOrder.indexOf('readSurfaceStart'), 'rawAutoStop must run BEFORE best-effort readSurface() usage flush');
    }
  });

  // --- H1: Per-project stopping fence blocks tick/enqueue during shutdown AND blocks first-time session creation ---
  await t.test('H1: stopping fence blocks concurrent tick/enqueue during drain AND blocks first-time ensureWatchdogSession when watchdog is null', async (sub) => {
    const { root, store, kernel } = await makeStore(sub);
    const now = Date.now();
    const projectId = 'p-wd12-h1';
    await store.saveProject({
      id: projectId,
      name: 'H1 Fence',
      brief: 'opt',
      mode: 'auto',
      revision: 1,
      repo: { path: '/repo/h1', worktreeRoot: join(root, 'wt'), baseCommit: BASE_COMMIT },
      counters: { nodes: 0, nextNodeSeq: 1, eventSeq: 1 },
      config: normalizeConfig({ executionMode: 'local', resourcePools: { gpu: 1 } }),
    });
    kernel.load(projectId);

    // (a) First-time session creation (`project.watchdog === null`) raced by stopWatchdog:
    let releaseCreate;
    let createCalls = 0;
    const createdCancels = [];
    const followups = [];
    const liveAgents = new Map();
    const ctx = {
      agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-v4.1-flash' }) },
      agentPresets: { async mount() {} },
      agents: {
        get: (id) => liveAgents.get(id) ?? null,
        create: async ({ sessionId }) => {
          createCalls += 1;
          await new Promise((r) => { releaseCreate = r; });
          const ag = {
            id: sessionId,
            status: 'idle',
            inbox: { nextTurn: [], nextStep: [] },
            session: { id: sessionId, seq: 0, eventAt: () => null },
            model: { select() {} },
            followup(msg) { followups.push(msg); },
            cancel(cause) { createdCancels.push({ sessionId, cause }); },
            whenIdle: () => Promise.resolve(),
          };
          liveAgents.set(sessionId, ag);
          return { agent: ag };
        },
        resume: async ({ resumeSessionId }) => ({ agent: liveAgents.get(resumeSessionId) }),
      },
    };
    let autoStatus = { status: 'running', strategy: 'autonomous', startedAt: now, pauseReason: null, lastPauseAt: null };
    let releaseFlush = null;
    const wdMgr = createWatchdogManager({
      ctx,
      store,
      kernel,
      auto: {
        statusOf: () => autoStatus,
        wallBudgetStatus: () => ({ configured: false }),
        onEvent: () => () => {},
      },
      requireProject: (id) => store.getProject(id),
      commitProjectFields: async (id, fields) => {
        const cur = store.getProject(id);
        await store.saveProject({ ...cur, ...fields });
      },
      recordSessionUsage: async () => {
        if (releaseFlush) await new Promise((r) => { releaseFlush(r); });
      },
      checkIntervalMs: 1_000,
      tickIntervalMs: 0,
    });
    sub.after(() => wdMgr.dispose());

    // Start first-time Watchdog while project.watchdog is still null
    const startP = wdMgr.startWatchdog(projectId, { enabled: true });
    while (!releaseCreate) await new Promise((r) => setTimeout(r, 5));
    assert.equal(store.getProject(projectId).watchdog, undefined, 'precondition: watchdog is still unset during first-time create');

    // Stop while first-time creation is mid-flight!
    await wdMgr.stopWatchdog(projectId, { reason: 'operator_stopped' });
    releaseCreate();
    const startRes = await startP;
    assert.equal(createCalls, 1);
    assert.equal(startRes.aborted, true, 'H1: first-time startWatchdog MUST abort when stopWatchdog fired while watchdog was null');
    assert.equal(startRes.dispatched, false);
    assert.equal(followups.length, 0, 'H1: must NOT enqueue mission prompt after concurrent stop during first-time creation');
    assert.equal(store.getProject(projectId).watchdog, undefined, 'H1: must NOT commit enabled watchdog after concurrent stop');
    assert.equal(createdCancels.length, 1, 'H1: orphaned newly created agent must be cancelled');

    // (b) Concurrent tick() & startWatchdog() during active stopWatchdog drain/flush MUST be blocked by stoppingFence!
    ctx.agents.create = async ({ sessionId }) => {
      const ag = {
        id: sessionId,
        status: 'idle',
        inbox: { nextTurn: [], nextStep: [] },
        session: { id: sessionId, seq: 0, eventAt: () => null },
        model: { select() {} },
        followup(msg) { followups.push(msg); },
        cancel() {},
        whenIdle: () => new Promise((r) => { setTimeout(r, 40); }),
      };
      liveAgents.set(sessionId, ag);
      return { agent: ag };
    };
    const started2 = await wdMgr.startWatchdog(projectId, { enabled: true });
    assert.equal(started2.dispatched, true);
    const msgsAfterStart = followups.length;

    let resumeFlush;
    releaseFlush = (resolve) => { resumeFlush = resolve; };
    const stopP = wdMgr.stopWatchdog(projectId, { reason: 'operator_stopped', waitIdleMs: 100 });
    // Immediately invoke tick() (far in the future) and startWatchdog() while stopWatchdog is in drain/flush!
    await wdMgr.tick(now + 60 * 60_000);
    const blockedStart = await wdMgr.startWatchdog(projectId, { enabled: true });
    assert.equal(blockedStart.aborted, true, 'H1: startWatchdog must be blocked while stoppingFence is held');
    assert.equal(followups.length, msgsAfterStart, 'H1: tick() during stop drain/flush MUST NOT enqueue any LLM turn');
    while (!resumeFlush) await new Promise((r) => setTimeout(r, 5));
    resumeFlush();
    await stopP;
    assert.equal(store.getProject(projectId).watchdog.enabled, false);
  });

  // --- H2: autoStop + autoResume serialization AND out-of-band generation guard ---
  await t.test('H2: autoStop serializes with service.autoResume AND verifies target generation against out-of-band Gen-2 resume', async (sub) => {
    const { root, store, kernel } = await makeStore(sub);
    const now = Date.now();
    const projectId = 'p-wd12-h2';
    await store.saveProject({
      id: projectId,
      name: 'H2 Serialization',
      brief: 'opt',
      mode: 'auto',
      revision: 1,
      repo: { path: '/repo/h2', worktreeRoot: join(root, 'wt'), baseCommit: BASE_COMMIT },
      counters: { nodes: 1, nextNodeSeq: 2, eventSeq: 1 },
      config: normalizeConfig({ executionMode: 'local', resourcePools: { gpu: 2 } }),
    });
    await store.saveNode(projectId, {
      id: 'n-gen2',
      projectId,
      rev: 1,
      status: 'running',
      title: 'Worker',
      prompt: 'opt',
      timestamps: { createdAt: now, startedAt: now },
    });
    kernel.load(projectId);

    let liveSid = null;
    let releaseIdle = null;
    const eventsOrder = [];
    const cancelledNodes = [];
    const fakeAgent = {
      id: 'wd-h2',
      status: 'running',
      inbox: { nextTurn: [], nextStep: [] },
      session: { id: 'wd-h2', seq: 0, eventAt: () => null },
      model: { select() {} },
      followup() {},
      cancel() { eventsOrder.push('wdCancel'); },
      whenIdle: () => new Promise((r) => { releaseIdle = r; }),
    };
    const ctx = {
      agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-v4.1-flash' }) },
      agentPresets: { async mount() {} },
      agents: {
        get: (id) => (id && id === liveSid ? fakeAgent : null),
        create: async ({ sessionId }) => {
          liveSid = sessionId;
          fakeAgent.id = sessionId;
          fakeAgent.session.id = sessionId;
          return { agent: fakeAgent };
        },
        resume: async ({ resumeSessionId }) => { liveSid = resumeSessionId; return { agent: fakeAgent }; },
      },
    };
    let autoStatus = { status: 'paused', strategy: 'autonomous', startedAt: now, pauseReason: 'maxCycles', lastPauseAt: now };
    const fakeAuto = {
      statusOf: () => autoStatus,
      wallBudgetStatus: () => ({ configured: false }),
      stop: async () => {
        eventsOrder.push(`rawAutoStop:${autoStatus.startedAt}`);
        autoStatus = { ...autoStatus, status: 'off' };
        return autoStatus;
      },
      resume: async () => {
        eventsOrder.push(`rawAutoResume:${autoStatus.status}`);
        if (autoStatus.status !== 'paused') {
          throw new Error(`cannot resume from ${autoStatus.status}`);
        }
        autoStatus = { ...autoStatus, status: 'running', startedAt: now + 5_000, pauseReason: null };
        return autoStatus;
      },
      onEvent: () => () => {},
    };
    const service = createLabService({
      ctx,
      store,
      kernel,
      git: {},
      runtime: {
        decorateNodes: (_p, l) => l,
        cancel: async (_pid, nid) => {
          cancelledNodes.push(nid);
          return { node: { id: nid, status: 'cancelled' } };
        },
      },
      transcript: null,
      orchestrator: { cancelProjectRuns: async () => {} },
      auto: fakeAuto,
      cluster: null,
      clusterAdmin: null,
    });
    sub.after(() => service.disposeWatchdogSupervisor());

    // (a) Concurrent service.autoResume while service.autoStop is draining Watchdog MUST serialize AFTER autoStop!
    await service.startWatchdog(projectId, { enabled: true });
    const stopP = service.autoStop(projectId, { cancelRunning: true });
    while (!releaseIdle) await new Promise((r) => setTimeout(r, 5));
    const resumeP = service.autoResume(projectId).catch((err) => ({ rejected: err.message }));
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(eventsOrder, ['wdCancel'], 'H2: service.autoResume MUST wait while service.autoStop is draining Watchdog');
    releaseIdle();
    const [stopRes, resumeRes] = await Promise.all([stopP, resumeP]);
    assert.equal(stopRes.status, 'off');
    assert.equal(resumeRes.rejected, 'cannot resume from off', 'H2: autoResume queued behind autoStop sees stopped state instead of launching Gen-2 mid-drain');

    // (b) Out-of-band Gen-1 -> Gen-2 transition during drain MUST skip rawAutoStop and leave Gen-2 worker & Watchdog untouched!
    autoStatus = { status: 'paused', strategy: 'autonomous', startedAt: now + 10_000, pauseReason: 'maxCycles', lastPauseAt: now + 10_000 };
    await service.startWatchdog(projectId, { enabled: true });
    releaseIdle = null;
    eventsOrder.length = 0;
    cancelledNodes.length = 0;
    const stopP2 = service.autoStop(projectId, { cancelRunning: true });
    while (!releaseIdle) await new Promise((r) => setTimeout(r, 5));
    // Simulate out-of-band direct auto.resume advancing to Gen-2 while draining!
    autoStatus = { status: 'running', strategy: 'autonomous', startedAt: now + 20_000, pauseReason: null, lastPauseAt: null };
    releaseIdle();
    const stopRes2 = await stopP2;
    assert.equal(stopRes2.staleStopSkipped, true, 'H2: generation mismatch after drain MUST skip rawAutoStop');
    assert.equal(cancelledNodes.length, 0, 'H2: Gen-2 running workers MUST NOT be cancelled by stale Gen-1 stop');
    assert.equal(store.getProject(projectId).watchdog.enabled, true, 'H2: Gen-2 Watchdog must remain enabled when stale Gen-1 stop is skipped');
  });

  // --- H3: Async rejected Promises from cancel() & followup() never leak unhandledRejection or persist wrapUp ---
  await t.test('H3: async rejected cancel() and followup() produce zero unhandledRejection and never persist wrapUpNotifiedWindow', async (sub) => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    sub.after(() => process.off('unhandledRejection', onUnhandled));

    const { root, store, kernel } = await makeStore(sub);
    const now = Date.now();
    const projectId = 'p-wd12-h3';
    await store.saveProject({
      id: projectId,
      name: 'H3 Rejection Safety',
      brief: 'opt',
      mode: 'auto',
      revision: 1,
      repo: { path: '/repo/h3', worktreeRoot: join(root, 'wt'), baseCommit: BASE_COMMIT },
      counters: { nodes: 0, nextNodeSeq: 1, eventSeq: 1 },
      config: normalizeConfig({ executionMode: 'local', resourcePools: { gpu: 1 } }),
    });
    kernel.load(projectId);

    let rejectFollowup = false;
    const liveAgents = new Map();
    const ctx = {
      agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-v4.1-flash' }) },
      agentPresets: { async mount() {} },
      agents: {
        get: (id) => liveAgents.get(id) ?? null,
        create: async ({ sessionId }) => {
          const ag = {
            id: sessionId,
            status: 'idle',
            inbox: { nextTurn: [], nextStep: [] },
            session: { id: sessionId, seq: 0, eventAt: () => null },
            model: { select() {} },
            followup() {
              if (rejectFollowup) return Promise.reject(new Error('followup_rejected_async'));
              return Promise.resolve();
            },
            cancel() {
              return Promise.reject(new Error('cancel_rejected_async'));
            },
            whenIdle: () => Promise.resolve(),
          };
          liveAgents.set(sessionId, ag);
          return { agent: ag };
        },
        resume: async ({ resumeSessionId }) => ({ agent: liveAgents.get(resumeSessionId) }),
      },
    };
    const wdMgr = createWatchdogManager({
      ctx,
      store,
      kernel,
      auto: {
        statusOf: () => ({ status: 'running', strategy: 'autonomous', startedAt: now, pauseReason: null, lastPauseAt: null }),
        wallBudgetStatus: () => ({ configured: true, maxWallClockMs: 4 * 60 * 60_000, elapsedWallMs: 3.7 * 60 * 60_000, remainingWallMs: 18 * 60_000, remainingRatio: 0.075 }),
        onEvent: () => () => {},
      },
      requireProject: (id) => store.getProject(id),
      commitProjectFields: async (id, fields) => {
        const cur = store.getProject(id);
        await store.saveProject({ ...cur, ...fields });
      },
      tickIntervalMs: 0,
    });
    sub.after(() => wdMgr.dispose());

    await wdMgr.startWatchdog(projectId, { enabled: true, wrapUpMinutes: 30 });
    rejectFollowup = true;
    await wdMgr.tick(now + 60_000);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(store.getProject(projectId).watchdog.wrapUpNotifiedWindow, null, 'H3: failed async followup MUST NOT persist wrapUpNotifiedWindow');

    // Trigger both stopWatchdog cancel rejection and dispose cancel rejection
    await wdMgr.stopWatchdog(projectId, { reason: 'operator_stopped' });
    rejectFollowup = false;
    await wdMgr.startWatchdog(projectId, { enabled: true, wrapUpMinutes: 30 });
    wdMgr.dispose();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(unhandled.length, 0, `H3: expected zero unhandledRejection, got ${unhandled.map(String).join(', ')}`);
  });

  // --- H4: Lock-safe metadata merge in updateWatchdogModel and ensureWatchdogSession ---
  await t.test('H4: concurrent updateWatchdogModel and ensureWatchdogSession preserve enabled=false and wrapUpNotifiedWindow inside project lock', async (sub) => {
    const { root, store, kernel } = await makeStore(sub);
    const now = Date.now();
    const projectId = 'p-wd12-h4';
    await store.saveProject({
      id: projectId,
      name: 'H4 Lock Merge',
      brief: 'opt',
      mode: 'auto',
      revision: 1,
      repo: { path: '/repo/h4', worktreeRoot: join(root, 'wt'), baseCommit: BASE_COMMIT },
      counters: { nodes: 0, nextNodeSeq: 1, eventSeq: 1 },
      config: normalizeConfig({ executionMode: 'local', resourcePools: { gpu: 1 } }),
    });
    kernel.load(projectId);

    let holdModelResolve = null;
    let holdResume = null;
    const liveAgents = new Map();
    const ctx = {
      agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-v4.1-flash' }) },
      agentPresets: { async mount() {} },
      llm: {
        listProviders: () => [{ id: 'deepseek', name: 'deepseek' }],
        resolveModelInfo: async (_provider, model) => {
          if (holdModelResolve) await new Promise((r) => { holdModelResolve(r); });
          return { name: model };
        },
      },
      agents: {
        get: (id) => liveAgents.get(id) ?? null,
        create: async ({ sessionId }) => {
          const ag = {
            id: sessionId,
            status: 'idle',
            inbox: { nextTurn: [], nextStep: [] },
            session: { id: sessionId, seq: 0, eventAt: () => null },
            model: { select() {} },
            followup() {},
            cancel() {},
            whenIdle: () => Promise.resolve(),
          };
          liveAgents.set(sessionId, ag);
          return { agent: ag };
        },
        resume: async ({ resumeSessionId }) => {
          if (holdResume) await new Promise((r) => { holdResume(r); });
          const ag = {
            id: resumeSessionId,
            status: 'idle',
            inbox: { nextTurn: [], nextStep: [] },
            session: { id: resumeSessionId, seq: 0, eventAt: () => null },
            model: { select() {} },
            followup() {},
            cancel() {},
            whenIdle: () => Promise.resolve(),
          };
          liveAgents.set(resumeSessionId, ag);
          return { agent: ag };
        },
      },
    };
    const wdMgr = createWatchdogManager({
      ctx,
      store,
      kernel,
      auto: {
        statusOf: () => ({ status: 'running', strategy: 'autonomous', startedAt: now, pauseReason: null, lastPauseAt: null }),
        wallBudgetStatus: () => ({ configured: false }),
        onEvent: () => () => {},
      },
      requireProject: (id) => store.getProject(id),
      commitProjectFields: async (id, fields) => {
        const cur = store.getProject(id);
        await store.saveProject({ ...cur, ...fields });
      },
      tickIntervalMs: 0,
    });
    sub.after(() => wdMgr.dispose());

    const started = await wdMgr.startWatchdog(projectId, { enabled: true });
    // Case A: ensureWatchdogSession (resume path) must preserve wrapUpNotifiedWindow written concurrently during resume
    liveAgents.delete(started.sessionId);
    let releaseResume;
    holdResume = (r) => { releaseResume = r; };
    const ensureP = wdMgr.ensureWatchdogSession(projectId);
    while (!releaseResume) await new Promise((r) => setTimeout(r, 5));
    await store.saveProject({
      ...store.getProject(projectId),
      watchdog: { ...store.getProject(projectId).watchdog, wrapUpNotifiedWindow: 777 },
    });
    releaseResume();
    holdResume = null;
    await ensureP;
    assert.equal(store.getProject(projectId).watchdog.wrapUpNotifiedWindow, 777, 'H4: ensureWatchdogSession must NOT clobber concurrent wrapUpNotifiedWindow');

    // Case B: updateWatchdogModel must preserve enabled=false, lastStopReason, and wrapUpNotifiedWindow committed while resolving model
    let releaseModel;
    holdModelResolve = (r) => { releaseModel = r; };
    const updateP = wdMgr.updateWatchdogModel(projectId, { provider: 'deepseek', model: 'deepseek-reasoner' });
    while (!releaseModel) await new Promise((r) => setTimeout(r, 5));
    await wdMgr.stopWatchdog(projectId, { reason: 'operator_stopped' });
    releaseModel();
    holdModelResolve = null;
    await updateP;
    const finalWd = store.getProject(projectId).watchdog;
    assert.equal(finalWd.enabled, false, 'H4: updateWatchdogModel MUST NOT resurrect enabled=true after concurrent stopWatchdog');
    assert.equal(finalWd.lastStopReason, 'operator_stopped', 'H4: updateWatchdogModel MUST preserve lastStopReason');
    assert.equal(finalWd.wrapUpNotifiedWindow, 777, 'H4: updateWatchdogModel MUST preserve wrapUpNotifiedWindow');
    assert.equal(finalWd.model.model, 'deepseek-reasoner', 'H4: updateWatchdogModel MUST apply the requested model');
  });

  // --- H5: Terminal pause suppresses repeated paused reminders while still alerting on NEW approvals/disputes ---
  await t.test('H5: budget-exhausted terminal pause suppresses periodic paused spam while still waking Watchdog on new pending proposals/disputes', async (sub) => {
    const { root, store, kernel } = await makeStore(sub);
    const now = Date.now();
    const projectId = 'p-wd12-h5';
    await store.saveProject({
      id: projectId,
      name: 'H5 Terminal Urgent',
      brief: 'opt',
      mode: 'auto',
      revision: 1,
      repo: { path: '/repo/h5', worktreeRoot: join(root, 'wt'), baseCommit: BASE_COMMIT },
      counters: { nodes: 1, nextNodeSeq: 2, eventSeq: 1 },
      config: normalizeConfig({ executionMode: 'local', resourcePools: { gpu: 1 } }),
    });
    const tPause = now + 10_000;
    await store.saveNode(projectId, {
      id: 'gpu-unsettled',
      projectId,
      kind: 'gpu_job',
      parentId: 'n-0001',
      rev: 1,
      status: 'failed',
      title: 'Unsettled gpu_job',
      prompt: 'bench',
      resourcesHeld: { gpu: 1 },
      termination: { verifiedClean: false },
      timestamps: { createdAt: now, startedAt: now, completedAt: tPause - 2_000 },
    });
    kernel.load(projectId);

    const events = [];
    const messages = [];
    const liveAgents = new Map();
    const ctx = {
      agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-v4.1-flash' }) },
      agentPresets: { async mount() {} },
      agents: {
        get: (id) => liveAgents.get(id) ?? null,
        create: async ({ sessionId }) => {
          const ag = {
            id: sessionId,
            status: 'idle',
            inbox: { nextTurn: [], nextStep: [] },
            session: {
              id: sessionId,
              get seq() { return events.length; },
              eventAt: (i) => events[i] ?? null,
            },
            model: { select() {} },
            followup(msg) {
              messages.push(msg);
              events.push({ type: 'user/message', time: Date.now(), data: { source: msg.source } });
            },
            cancel() {},
            whenIdle: () => Promise.resolve(),
          };
          liveAgents.set(sessionId, ag);
          return { agent: ag };
        },
        resume: async ({ resumeSessionId }) => ({ agent: liveAgents.get(resumeSessionId) }),
      },
    };
    const autoStatus = { status: 'paused', strategy: 'autonomous', startedAt: now, pauseReason: 'maxTotalWallClock', lastPauseAt: tPause };
    const wdMgr = createWatchdogManager({
      ctx,
      store,
      kernel,
      auto: {
        statusOf: () => autoStatus,
        wallBudgetStatus: () => ({ configured: true, maxWallClockMs: 4 * 60 * 60_000, elapsedWallMs: 4 * 60 * 60_000, remainingWallMs: 0, remainingRatio: 0 }),
        onEvent: () => () => {},
      },
      requireProject: (id) => store.getProject(id),
      commitProjectFields: async (id, fields) => {
        const cur = store.getProject(id);
        await store.saveProject({ ...cur, ...fields });
      },
      checkIntervalMs: 10 * 60_000,
      tickIntervalMs: 0,
    });
    sub.after(() => wdMgr.dispose());

    await wdMgr.startWatchdog(projectId, { enabled: true });
    // Mark wrap-up & final-countdown windows already notified earlier in the 4h run
    // so tPause exercises the terminal-pause path cleanly.
    await store.saveProject({
      ...store.getProject(projectId),
      watchdog: {
        ...store.getProject(projectId).watchdog,
        wrapUpNotifiedWindow: now,
        finalWrapUpNotifiedWindow: now,
      },
    });
    events.push({ type: 'turn/end', time: now + 100, data: { reason: { kind: 'completed' } } });

    await wdMgr.tick(tPause);
    assert.equal(messages.length, 2, 'initial pause wakeup sent');
    events.push({ type: 'turn/end', time: tPause + 500, data: { reason: { kind: 'completed' } } });

    // 5 periodic ticks with unchanged unsettled gpu_job -> ZERO repeated paused reminders
    for (let i = 1; i <= 5; i += 1) {
      await wdMgr.tick(tPause + i * 10 * 60_000);
    }
    assert.equal(messages.length, 2, 'periodic paused reminders must stay suppressed');

    // Now a genuinely NEW pending proposal arrives -> Watchdog MUST be alerted ONCE!
    await store.saveNode(projectId, {
      id: 'n-prop-new',
      projectId,
      rev: 1,
      status: 'proposed',
      title: 'High-impact final deliver proposal',
      prompt: 'Deliver verified best kernel',
      timestamps: { createdAt: tPause + 60 * 60_000 },
    });
    await wdMgr.tick(tPause + 60 * 60_000 + 1_000);
    assert.equal(messages.length, 3, 'H5: new pending proposal during terminal pause MUST wake Watchdog');
    assert.match(messages[2].content[0].text, /n-prop-new/);

    // Subsequent tick with same pending proposal -> still suppressed (no spam!)
    await wdMgr.tick(tPause + 70 * 60_000);
    assert.equal(messages.length, 3, 'H5: already-notified proposal and periodic paused reminder must NOT spam');
  });

  // --- H10: Same-gen auto/resumed and dispose() MUST NOT abort explicit operator_stopped ---
  await t.test('H10: same-gen auto/resumed or dispose() arriving during explicit operator_stopped cannot abort shutdown', async (sub) => {
    const { root, store, kernel } = await makeStore(sub);
    const now = Date.now();
    const projectId = 'p-wd12-h10';
    await store.saveProject({
      id: projectId,
      name: 'H10 Explicit Stop Immunity',
      brief: 'opt',
      mode: 'auto',
      revision: 1,
      repo: { path: '/repo/h10', worktreeRoot: join(root, 'wt'), baseCommit: BASE_COMMIT },
      counters: { nodes: 0, nextNodeSeq: 1, eventSeq: 1 },
      config: normalizeConfig({ executionMode: 'local', resourcePools: { gpu: 1 } }),
    });
    kernel.load(projectId);

    let releaseIdle = null;
    const autoListeners = new Set();
    const liveAgents = new Map();
    const ctx = {
      agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-v4.1-flash' }) },
      agentPresets: { async mount() {} },
      agents: {
        get: (id) => liveAgents.get(id) ?? null,
        create: async ({ sessionId }) => {
          const ag = {
            id: sessionId,
            status: 'running',
            inbox: { nextTurn: [], nextStep: [] },
            session: { id: sessionId, seq: 0, eventAt: () => null },
            model: { select() {} },
            followup() {},
            cancel() {},
            whenIdle: () => new Promise((r) => { releaseIdle = r; }),
          };
          liveAgents.set(sessionId, ag);
          return { agent: ag };
        },
        resume: async ({ resumeSessionId }) => ({ agent: liveAgents.get(resumeSessionId) }),
      },
    };
    const wdMgr = createWatchdogManager({
      ctx,
      store,
      kernel,
      auto: {
        statusOf: () => ({ status: 'running', strategy: 'autonomous', startedAt: now, pauseReason: null, lastPauseAt: null }),
        wallBudgetStatus: () => ({ configured: false }),
        onEvent: (fn) => { autoListeners.add(fn); return () => autoListeners.delete(fn); },
      },
      requireProject: (id) => store.getProject(id),
      commitProjectFields: async (id, fields) => {
        const cur = store.getProject(id);
        await store.saveProject({ ...cur, ...fields });
      },
      tickIntervalMs: 0,
    });
    sub.after(() => wdMgr.dispose());
    wdMgr.startSupervisor();

    // Case A: same-gen auto/resumed during explicit operator_stopped
    await wdMgr.startWatchdog(projectId, { enabled: true });
    releaseIdle = null;
    const stopA = wdMgr.stopWatchdog(projectId, { reason: 'operator_stopped', waitIdleMs: 500 });
    while (!releaseIdle) await new Promise((r) => setTimeout(r, 5));
    for (const fn of autoListeners) {
      fn({ type: 'auto/resumed', projectId, status: { status: 'running', startedAt: now } });
    }
    await new Promise((r) => setTimeout(r, 15));
    releaseIdle();
    const resA = await stopA;
    assert.notEqual(resA.aborted, true, 'H10: same-gen auto/resumed must NOT abort explicit operator_stopped');
    assert.equal(store.getProject(projectId).watchdog.enabled, false);
    assert.equal(store.getProject(projectId).watchdog.lastStopReason, 'operator_stopped');

    // Case B: dispose() during explicit operator_stopped
    await wdMgr.startWatchdog(projectId, { enabled: true });
    releaseIdle = null;
    const stopB = wdMgr.stopWatchdog(projectId, { reason: 'operator_stopped', waitIdleMs: 500 });
    while (!releaseIdle) await new Promise((r) => setTimeout(r, 5));
    wdMgr.dispose();
    releaseIdle();
    const resB = await stopB;
    assert.notEqual(resB.aborted, true, 'H10: dispose() must NOT abort pending explicit operator_stopped');
    assert.equal(store.getProject(projectId).watchdog.enabled, false);
    assert.equal(store.getProject(projectId).watchdog.lastStopReason, 'operator_stopped');
  });
});
