import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

const readText = (rel) => readFileSync(new URL('../' + rel, import.meta.url), 'utf8');
const zhDict = JSON.parse(readText('locale/zh.json')).keys;
const enDict = JSON.parse(readText('locale/en.json')).keys;

function makeTranslator(dict) {
  return (key, values = {}) => {
    assert.ok(Object.hasOwn(dict, key), `missing locale key: ${key}`);
    return dict[key].replace(/\{(\w+)\}/g, (_, name) => {
      assert.ok(Object.hasOwn(values, name), `missing placeholder {${name}} for ${key}`);
      return String(values[name]);
    });
  };
}

const tZh = makeTranslator(zhDict);
const tEn = makeTranslator(enDict);

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
});
const { window } = dom;
globalThis.window = window;
globalThis.document = window.document;
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true });
globalThis.localStorage = window.localStorage;
globalThis.HTMLElement = window.HTMLElement;
globalThis.HTMLInputElement = window.HTMLInputElement;
globalThis.HTMLTextAreaElement = window.HTMLTextAreaElement;
globalThis.HTMLSelectElement = window.HTMLSelectElement;
globalThis.Event = window.Event;
globalThis.Node = window.Node;
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.__METAINFER_TEST__ = true;

const React = (await import('react')).default;
const { createRoot } = await import('react-dom/client');

let factory = null;
window.__ModuleLoader__ = {
  load({ factory: captured }) {
    factory = captured;
  },
};
await import('../client.js?autonomous-ui-test=1');
assert.equal(typeof factory, 'function', 'client.js factory must register');
const clientModule = factory((id) => {
  if (id === 'react') return React;
  throw new Error(`unexpected require(${id})`);
});
const {
  WorkspaceScreen,
  WorkspaceTopBar,
  AutonomousConfirmModal,
  AutonomousStatusBar,
  AutoStatusChip,
  ProjectsPanel,
} = clientModule.__components;
const {
  autoPauseLabelKeyOf,
  autoPauseDetailOf,
  autoStrategyOf,
  autoAutonomyOf,
  buildAutonomousStartPayload,
} = clientModule.__testing;

function setReactInputValue(el, value) {
  const proto = el.tagName === 'TEXTAREA'
    ? window.HTMLTextAreaElement.prototype
    : el.tagName === 'SELECT'
      ? window.HTMLSelectElement.prototype
      : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
  el.dispatchEvent(new window.Event('input', { bubbles: true }));
  el.dispatchEvent(new window.Event('change', { bubbles: true }));
}

async function mountComponent(t, element) {
  const host = window.document.createElement('div');
  window.document.body.appendChild(host);
  const root = createRoot(host);
  t.after(async () => {
    await React.act(async () => root.unmount());
    host.remove();
  });
  await React.act(async () => {
    root.render(element);
    await new Promise((r) => setTimeout(r, 30));
  });
  return { host, root };
}

test('autonomy pure helpers normalize defaults, validate payload bounds, and localize new pause reasons and events in zh/en', () => {
  // Defaults
  assert.equal(autoStrategyOf(null, null), 'standard');
  assert.equal(autoStrategyOf({ status: 'running', strategy: 'autonomous' }, null), 'autonomous');
  assert.equal(autoStrategyOf(null, { mode: 'auto', autoState: { strategy: 'autonomous' } }), 'autonomous');
  assert.deepEqual(autoAutonomyOf(null, null), {
    goal: '',
    goalPolicy: 'stop',
    maxRecoveries: 6,
    extraPhases: 0,
    phase: 1,
    resumeOnRestart: true,
    recoveries: 0,
    lastAction: '',
    goalReached: false,
    bestNodeId: null,
  });

  // Exact start payload contract
  const okDefault = buildAutonomousStartPayload('p1', { goal: '  ', goalPolicy: 'stop', maxRecoveries: '6', extraPhases: '0', resumeOnRestart: true });
  assert.equal(okDefault.ok, true);
  assert.deepEqual(okDefault.payload, {
    type: 'auto.start',
    projectId: 'p1',
    strategy: 'autonomous',
    autonomy: {
      goal: '',
      goalPolicy: 'stop',
      maxRecoveries: 6,
      extraPhases: 0,
      resumeOnRestart: true,
    },
  });

  const okBoundaries = buildAutonomousStartPayload('p2', {
    goal: 'a'.repeat(2000),
    goalPolicy: 'optimize',
    maxRecoveries: 30,
    extraPhases: 3,
    resumeOnRestart: false,
  });
  assert.equal(okBoundaries.ok, true);
  assert.equal(okBoundaries.payload.autonomy.goal.length, 2000);
  assert.equal(okBoundaries.payload.autonomy.maxRecoveries, 30);
  assert.equal(okBoundaries.payload.autonomy.extraPhases, 3);
  assert.equal(okBoundaries.payload.autonomy.resumeOnRestart, false);

  // Validation rejections
  assert.equal(buildAutonomousStartPayload('p1', { goal: 'x'.repeat(2001), goalPolicy: 'stop', maxRecoveries: 6, extraPhases: 0 }).ok, false);
  for (const badMax of [0, -1, 31, 1.5, 'abc']) {
    const res = buildAutonomousStartPayload('p1', { goal: '', goalPolicy: 'stop', maxRecoveries: badMax, extraPhases: 0 });
    assert.equal(res.ok, false, `maxRecoveries=${badMax} must fail`);
    assert.equal(res.field, 'maxRecoveries');
  }
  for (const badExtra of [-1, 4, 1.5, 'xyz']) {
    const res = buildAutonomousStartPayload('p1', { goal: '', goalPolicy: 'stop', maxRecoveries: 6, extraPhases: badExtra });
    assert.equal(res.ok, false, `extraPhases=${badExtra} must fail`);
    assert.equal(res.field, 'extraPhases');
  }
  assert.equal(buildAutonomousStartPayload('p1', { goal: '', goalPolicy: 'invalid', maxRecoveries: 6, extraPhases: 0 }).ok, false);

  // Pause reasons & detail
  for (const reason of ['goalReached', 'recoveryExhausted', 'recoveryBlocked']) {
    const key = autoPauseLabelKeyOf(reason);
    assert.equal(key, 'ws.auto.pause.' + reason);
    assert.ok(tZh(key).length > 0);
    assert.ok(tEn(key).length > 0);
    assert.doesNotMatch(tEn(key), /[\u4e00-\u9fff]/);
  }
  assert.equal(autoPauseDetailOf({ pauseReason: 'recoveryBlocked', pauseNote: 'Missing GPU quota' }), 'Missing GPU quota');

  // All 9 new autonomous event types mapped in constants.js and both locales
  const constantsSrc = readText('client-src/constants.js');
  const expectedEvents = [
    'recovery_started',
    'recovery_created',
    'decision',
    'goal_reached',
    'goal_check',
    'recovery_backoff',
    'approval',
    'restart_resumed',
    'phase_started',
  ];
  for (const name of expectedEvents) {
    assert.ok(constantsSrc.includes(`'auto/${name}': 'log.type.auto.${name}'`), `missing event mapping auto/${name}`);
    const key = `log.type.auto.${name}`;
    assert.ok(tZh(key).length > 0);
    assert.ok(tEn(key).length > 0);
    assert.doesNotMatch(tEn(key), /[\u4e00-\u9fff]/);
  }
});

test('AutonomousConfirmModal validates inputs, prefills saved autonomy settings, and emits exact payload', async (t) => {
  const submitted = [];
  const project = {
    id: 'prj-auto',
    name: 'Bench',
    brief: 'Improve kernel throughput by 20%',
    config: { maxNodes: 40, auto: { maxCycles: 25, maxWallClockMs: 7200_000, idleCycleLimit: 3, maxTokens: 500_000, maxCostUsd: 10 } },
    autoState: {
      strategy: 'autonomous',
      autonomy: { goal: 'Previous goal', goalPolicy: 'optimize', maxRecoveries: 9, extraPhases: 1, resumeOnRestart: false },
    },
  };
  const { host } = await mountComponent(
    t,
    React.createElement(AutonomousConfirmModal, {
      project,
      auto: null,
      busy: false,
      onConfirm: (payload) => submitted.push(payload),
      onClose: () => {},
      t: tZh,
    }),
  );

  const modal = host.querySelector('[data-testid="autonomous-confirm-modal"]');
  assert.ok(modal, 'autonomous confirmation modal renders');
  assert.match(modal.textContent, /自动审批普通技术提案/);
  assert.match(modal.textContent, /修复\/恢复节点/);
  assert.match(modal.textContent, /目标达成即停/);
  assert.match(modal.textContent, /安全边界/);

  const goalInput = host.querySelector('[data-testid="autonomous-goal-input"]');
  const policySelect = host.querySelector('[data-testid="autonomous-goal-policy"]');
  const maxRecInput = host.querySelector('[data-testid="autonomous-max-recoveries"]');
  const extraPhasesInput = host.querySelector('[data-testid="autonomous-extra-phases"]');
  const resumeCheckbox = host.querySelector('[data-testid="autonomous-resume-restart"]');
  const submitBtn = host.querySelector('.rl-autonomy-confirm-btn');

  // Prefilled from previous project.autoState.autonomy
  assert.equal(goalInput.value, 'Previous goal');
  assert.equal(policySelect.value, 'optimize');
  assert.equal(maxRecInput.value, '9');
  assert.equal(extraPhasesInput.value, '1');
  assert.equal(resumeCheckbox.checked, false);

  // Invalid extraPhases blocks submit with alert
  await React.act(async () => {
    setReactInputValue(extraPhasesInput, '4');
  });
  assert.equal(submitBtn.disabled, true);
  assert.ok(host.querySelector('[data-testid="autonomous-confirm-error"]'));

  // Invalid maxRecoveries blocks submit
  await React.act(async () => {
    setReactInputValue(extraPhasesInput, '2');
    setReactInputValue(maxRecInput, '35');
  });
  assert.equal(submitBtn.disabled, true);

  // Valid values enable submit and emit exact contract payload
  await React.act(async () => {
    setReactInputValue(goalInput, 'Reach >= 90% MFU');
    setReactInputValue(policySelect, 'stop');
    setReactInputValue(maxRecInput, '12');
    setReactInputValue(extraPhasesInput, '2');
    resumeCheckbox.click();
  });
  assert.equal(submitBtn.disabled, false);
  await React.act(async () => {
    submitBtn.click();
  });
  assert.equal(submitted.length, 1);
  assert.deepEqual(submitted[0], {
    type: 'auto.start',
    projectId: 'prj-auto',
    strategy: 'autonomous',
    autonomy: {
      goal: 'Reach >= 90% MFU',
      goalPolicy: 'stop',
      maxRecoveries: 12,
      extraPhases: 2,
      resumeOnRestart: true,
    },
  });
});

test('WorkspaceScreen 3-tier flow preserves standard auto, supports autonomous start/pause/resume/stop, and enforces stop-before-switch', async (t) => {
  const sentCommands = [];
  let currentAuto = { status: 'off', strategy: 'standard', cycles: 0, autonomy: null };
  let currentMode = 'manual';
  const savedFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = savedFetch; });

  globalThis.fetch = async (url, init = {}) => {
    const text = String(url);
    if (text.includes('/operator/credential')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: { token: 'op-test', issuedAt: 1 } }) };
    }
    if (text.includes('/commands')) {
      const body = JSON.parse(String(init.body || '{}'));
      sentCommands.push(body);
      if (body.type === 'auto.start') {
        currentMode = 'auto';
        const isAuton = body.strategy === 'autonomous';
        currentAuto = isAuton
          ? {
              status: 'running',
              strategy: 'autonomous',
              cycles: 1,
              autonomy: {
                goal: body.autonomy.goal,
                goalPolicy: body.autonomy.goalPolicy,
                maxRecoveries: body.autonomy.maxRecoveries,
                extraPhases: body.autonomy.extraPhases ?? 0,
                resumeOnRestart: body.autonomy.resumeOnRestart,
                phase: 1,
                recoveries: 0,
                lastAction: 'Started autonomous planning',
                goalReached: false,
                bestNodeId: 'n-0001',
              },
            }
          : { status: 'running', strategy: 'standard', cycles: 0 };
        return { ok: true, status: 200, json: async () => ({ ok: true, data: { auto: currentAuto, revision: sentCommands.length + 1 } }) };
      }
      if (body.type === 'auto.stop') {
        currentMode = 'manual';
        currentAuto = { ...currentAuto, status: 'off' };
        return { ok: true, status: 200, json: async () => ({ ok: true, data: { auto: currentAuto, revision: sentCommands.length + 1 } }) };
      }
      if (body.type === 'auto.resume') {
        currentMode = 'auto';
        currentAuto = { ...currentAuto, status: 'running', pauseReason: null };
        return { ok: true, status: 200, json: async () => ({ ok: true, data: { auto: currentAuto, revision: sentCommands.length + 1 } }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, data: {} }) };
    }
    if (text.includes('/state')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          data: {
            project: {
              id: 'p1', name: 'AutoLab', brief: 'Optimize matmul', mode: currentMode,
              config: { maxNodes: 30, auto: { maxCycles: 20, maxWallClockMs: 3600_000, idleCycleLimit: 3 } },
              repo: { path: '/tmp/repo', baseBranch: 'main', baseCommit: 'abc1234' },
            },
            nodes: [{ id: 'n-0001', projectId: 'p1', title: 'Baseline', status: 'completed', rev: 1, timestamps: { createdAt: 1, updatedAt: 1 } }],
            edges: [],
            resources: { pools: { gpu: 1 }, held: {}, free: { gpu: 1 } },
            worktreeRoot: '/tmp/wt',
            revision: sentCommands.length + 1,
            auto: currentAuto,
          },
        }),
      };
    }
    if (text.includes('/events')) return { ok: true, status: 200, json: async () => ({ ok: true, data: { events: [], next: 0 } }) };
    if (text.includes('/runs')) return { ok: true, status: 200, json: async () => ({ ok: true, data: { runs: [], cycles: [] } }) };
    if (text.includes('/models')) return { ok: true, status: 200, json: async () => ({ ok: true, data: { providers: [], options: [] } }) };
    if (text.includes('/health')) return { ok: true, status: 200, json: async () => ({ ok: true, data: { ok: true, executionModes: {} } }) };
    return { ok: true, status: 200, json: async () => ({ ok: true, data: {} }) };
  };

  const { host } = await mountComponent(
    t,
    React.createElement(WorkspaceScreen, {
      projectId: 'p1',
      initialNodeId: null,
      tab: 'dag',
      onSelectTab: () => {},
      onNodeChange: () => {},
      onBack: () => {},
      openNativeSession: () => ({ ok: false }),
      openNativeFiles: () => ({ ok: false }),
      retainCopilotSession: () => null,
      t: tZh,
    }),
  );

  // 1) Start Standard Auto: unchanged confirm modal & payload
  const btnManual = () => host.querySelector('[data-testid="mode-btn-manual"]');
  const btnAuto = () => host.querySelector('[data-testid="mode-btn-auto"]');
  const btnAuton = () => host.querySelector('[data-testid="mode-btn-autonomous"]');
  assert.equal(btnManual().getAttribute('aria-pressed'), 'true');
  assert.equal(btnAuto().disabled, false);
  assert.equal(btnAuton().disabled, false);
  assert.equal(host.querySelector('[data-testid="autonomous-status-bar"]'), null);

  await React.act(async () => { btnAuto().click(); });
  // Standard AutoConfirmModal opens, NOT AutonomousConfirmModal
  assert.equal(host.querySelector('[data-testid="autonomous-confirm-modal"]'), null);
  const stdConfirmBtn = [...host.querySelectorAll('.rl-modal-foot button')].find((b) => b.textContent === tZh('ws.auto.start'));
  assert.ok(stdConfirmBtn, 'standard auto confirm button renders');
  await React.act(async () => {
    stdConfirmBtn.click();
    await new Promise((r) => setTimeout(r, 40));
  });
  assert.deepEqual(sentCommands[0], { type: 'auto.start', projectId: 'p1' });
  assert.equal(btnAuto().getAttribute('aria-pressed'), 'true');
  assert.equal(btnAuton().disabled, true, 'cannot switch directly from standard auto to full auto without stopping');
  assert.equal(host.querySelector('[data-testid="autonomous-status-bar"]'), null, 'standard auto does not show autonomous banner');

  // 2) Stop Standard Auto via Manual button -> both auto tiers become selectable again
  await React.act(async () => {
    btnManual().click();
    await new Promise((r) => setTimeout(r, 40));
  });
  assert.deepEqual(sentCommands[1], { type: 'auto.stop', projectId: 'p1' });
  assert.equal(btnAuton().disabled, false);

  // 3) Click Full Auto -> confirm modal -> sends autonomous payload
  await React.act(async () => { btnAuton().click(); });
  assert.ok(host.querySelector('[data-testid="autonomous-confirm-modal"]'));
  await React.act(async () => {
    setReactInputValue(host.querySelector('[data-testid="autonomous-goal-input"]'), 'Beat baseline by 15%');
    setReactInputValue(host.querySelector('[data-testid="autonomous-goal-policy"]'), 'optimize');
    setReactInputValue(host.querySelector('[data-testid="autonomous-max-recoveries"]'), '8');
    setReactInputValue(host.querySelector('[data-testid="autonomous-extra-phases"]'), '1');
  });
  await React.act(async () => {
    host.querySelector('.rl-autonomy-confirm-btn').click();
    await new Promise((r) => setTimeout(r, 40));
  });
  assert.deepEqual(sentCommands[2], {
    type: 'auto.start',
    projectId: 'p1',
    strategy: 'autonomous',
    autonomy: {
      goal: 'Beat baseline by 15%',
      goalPolicy: 'optimize',
      maxRecoveries: 8,
      extraPhases: 1,
      resumeOnRestart: true,
    },
  });

  // 4) Runtime bar shows tier, goal, recovery progress, phase, bestNode, lastAction, and blocks direct standard switch
  assert.equal(btnAuton().getAttribute('aria-pressed'), 'true');
  assert.equal(btnAuto().disabled, true, 'cannot switch directly from full auto to standard auto without stopping');
  const bar = host.querySelector('[data-testid="autonomous-status-bar"]');
  assert.ok(bar, 'autonomous status bar is shown');
  assert.equal(bar.querySelector('[data-testid="autonomous-tier-badge"]').textContent, tZh('ws.mode.autonomous'));
  assert.match(bar.querySelector('[data-testid="autonomous-recovery-progress"]').textContent, /0\/8/);
  assert.match(bar.querySelector('[data-testid="autonomous-phase-progress"]').textContent, /1\/2/);
  assert.match(bar.querySelector('[data-testid="autonomous-best-node"]').textContent, /n-0001/);
  assert.match(bar.querySelector('[data-testid="autonomous-last-action"]').textContent, /Started autonomous planning/);

  // 5) Stop from autonomous status bar
  await React.act(async () => {
    bar.querySelector('.rl-autonomy-stop-btn').click();
    await new Promise((r) => setTimeout(r, 40));
  });
  assert.deepEqual(sentCommands[3], { type: 'auto.stop', projectId: 'p1' });
  assert.equal(host.querySelector('[data-testid="autonomous-status-bar"]'), null);
});

test('AutonomousStatusBar and AutoStatusChip render paused goalReached/recoveryExhausted/recoveryBlocked states, locate bestNode, and resume in en/zh', async (t) => {
  const located = [];
  let resumed = 0;
  let stopped = 0;
  const project = { id: 'p1', name: 'Demo', brief: 'Goal brief', config: { maxNodes: 20, auto: { maxCycles: 10 } } };

  for (const [reason, extraAutonomy] of [
    ['goalReached', { goalReached: true, recoveries: 2, maxRecoveries: 6, extraPhases: 2, phase: 2, bestNodeId: 'n-0012', lastAction: 'Target latency 8.2ms achieved' }],
    ['recoveryExhausted', { goalReached: false, recoveries: 6, maxRecoveries: 6, extraPhases: 0, phase: 1, bestNodeId: 'n-0009', lastAction: 'Exhausted 6 recovery attempts' }],
    ['recoveryBlocked', { goalReached: false, recoveries: 3, maxRecoveries: 6, extraPhases: 0, phase: 1, bestNodeId: null, lastAction: 'Requires manual credential' }],
  ]) {
    const auto = {
      status: 'paused',
      strategy: 'autonomous',
      pauseReason: reason,
      cycles: 4,
      autonomy: { goal: 'Latency < 10ms', goalPolicy: 'stop', resumeOnRestart: true, ...extraAutonomy },
    };
    for (const [lang, translator] of [['zh', tZh], ['en', tEn]]) {
      const { host } = await mountComponent(
        t,
        React.createElement(
          React.Fragment,
          null,
          React.createElement(AutonomousStatusBar, {
            auto,
            project,
            pendingProposals: 0,
            busy: false,
            onResume: () => { resumed += 1; },
            onStop: () => { stopped += 1; },
            onViewPending: () => {},
            onLocateNode: (id) => located.push(id),
            t: translator,
          }),
          React.createElement(AutoStatusChip, {
            auto,
            project,
            pendingProposals: 0,
            busy: false,
            onResume: () => {},
            onStop: () => {},
            onViewPending: () => {},
            t: translator,
          }),
        ),
      );
      const bar = host.querySelector('[data-testid="autonomous-status-bar"]');
      assert.ok(bar);
      if (lang === 'en') {
        assert.doesNotMatch(bar.textContent, /[\u4e00-\u9fff]/, `English autonomous bar leaked Chinese for ${reason}`);
      }
      assert.ok(bar.textContent.includes(translator('ws.auto.pause.' + reason)), `pause reason ${reason} rendered (${lang})`);
      assert.ok(bar.querySelector('[data-testid="autonomous-last-action"]').textContent.includes(extraAutonomy.lastAction));
      const bestBtn = bar.querySelector('[data-testid="autonomous-best-node"]');
      if (extraAutonomy.bestNodeId) {
        assert.ok(bestBtn);
        await React.act(async () => { bestBtn.click(); });
      } else {
        assert.equal(bestBtn, null);
      }
      await React.act(async () => {
        bar.querySelector('.rl-autonomy-resume-btn').click();
        bar.querySelector('.rl-autonomy-stop-btn').click();
      });
    }
  }

  assert.deepEqual(located, ['n-0012', 'n-0012', 'n-0009', 'n-0009']);
  assert.equal(resumed, 6);
  assert.equal(stopped, 6);
});

test('ProjectsPanel renders Full Auto chip when autoStrategy is autonomous while preserving Manual and Auto badges', async (t) => {
  const { host } = await mountComponent(
    t,
    React.createElement(ProjectsPanel, {
      state: {
        phase: 'ready',
        refreshing: false,
        error: '',
        health: { version: '6.0' },
        projects: [
          { id: 'p-man', name: 'ManualProj', mode: 'manual', nodeCount: 2, updatedAt: 1000 },
          { id: 'p-std', name: 'StdAutoProj', mode: 'auto', autoStrategy: 'standard', nodeCount: 4, updatedAt: 2000 },
          { id: 'p-aut', name: 'FullAutoProj', mode: 'auto', autoStrategy: 'autonomous', nodeCount: 6, updatedAt: 3000 },
        ],
      },
      onRetry: () => {},
      onOpen: () => {},
      onDelete: () => {},
      t: tEn,
    }),
  );
  const text = host.textContent;
  assert.ok(text.includes('Manual'));
  assert.ok(text.includes('Auto'));
  assert.ok(text.includes('Full Auto'));
  assert.ok(host.querySelector('.rl-chip-autonomous'), 'autonomous project row carries distinct badge class');
  assert.doesNotMatch(text, /[\u4e00-\u9fff]/);
});

test('WorkspaceScreen surfaces stopUnconfirmed warning banner when auto.stop returns held running tasks in failed[]', async (t) => {
  const savedFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = savedFetch; });
  let currentAuto = {
    status: 'running',
    strategy: 'autonomous',
    cycles: 1,
    autonomy: { goal: 'G', goalPolicy: 'stop', maxRecoveries: 4, extraPhases: 0, resumeOnRestart: true, phase: 1, recoveries: 0 },
  };
  globalThis.fetch = async (url, init = {}) => {
    const text = String(url);
    if (text.includes('/operator/credential')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: { token: 'op-test', issuedAt: 1 } }) };
    }
    if (text.includes('/commands')) {
      const body = JSON.parse(String(init.body || '{}'));
      if (body.type === 'auto.stop') {
        currentAuto = { ...currentAuto, status: 'off' };
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            data: {
              ...currentAuto,
              cancelled: [],
              failed: [{ nodeId: 'n-0001', code: 'HOST_STOP_UNCONFIRMED', status: 'running', error: 'still running' }],
            },
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, data: {} }) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        data: {
          project: { id: 'prj-held', name: 'HeldProj', mode: currentAuto.status === 'off' ? 'manual' : 'auto', brief: 'b', config: {} },
          nodes: [{ id: 'n-0001', title: 'GPU run', status: 'running', needs: { gpu: 1 } }],
          auto: currentAuto,
          revision: 2,
          events: [],
        },
      }),
    };
  };

  const { host } = await mountComponent(
    t,
    React.createElement(WorkspaceScreen, {
      projectId: 'prj-held',
      onBack: () => {},
      onOpenSettings: () => {},
      lang: 'zh',
      onToggleLang: () => {},
      t: tZh,
    }),
  );
  const waitUi = () => new Promise((r) => setTimeout(r, 40));
  await React.act(async () => { await waitUi(); });
  const stopBtn = host.querySelector('[data-testid="autonomous-status-bar"] .rl-autonomy-stop-btn');
  assert.ok(stopBtn);
  await React.act(async () => {
    stopBtn.click();
    await waitUi();
  });
  assert.ok(host.textContent.includes('n-0001'), 'warning banner must name unconfirmed node');
  assert.ok(host.textContent.includes('HOST_STOP_UNCONFIRMED'), 'warning banner must surface unconfirmed stop code');
});

test('AutonomousStatusBar shows Deliver CTA and Continue optimizing label on goalReached in both zh and en', async (t) => {
  const delivered = [];
  const project = { id: 'p1', name: 'Demo', brief: 'Goal', config: { maxNodes: 20, auto: { maxCycles: 10 } } };
  const auto = {
    status: 'paused',
    strategy: 'autonomous',
    pauseReason: 'goalReached',
    cycles: 0,
    autonomy: { goal: 'Target', goalPolicy: 'stop', goalReached: true, recoveries: 0, maxRecoveries: 6, extraPhases: 0, phase: 1, bestNodeId: 'n-0002', lastAction: 'Goal achieved' },
  };
  for (const [lang, translator] of [['zh', tZh], ['en', tEn]]) {
    const { host } = await mountComponent(
      t,
      React.createElement(AutonomousStatusBar, {
        auto,
        project,
        pendingProposals: 0,
        busy: false,
        onResume: () => {},
        onStop: () => {},
        onViewPending: () => {},
        onLocateNode: () => {},
        onDeliverBest: (id) => delivered.push(id),
        t: translator,
      }),
    );
    const bar = host.querySelector('[data-testid="autonomous-status-bar"]');
    const deliverBtn = bar.querySelector('[data-testid="autonomous-deliver-best"]');
    const resumeBtn = bar.querySelector('.rl-autonomy-resume-btn');
    assert.ok(deliverBtn, `deliver button rendered (${lang})`);
    assert.ok(deliverBtn.textContent.includes('n-0002'));
    assert.equal(resumeBtn.textContent, translator('ws.auto.autonomous.continueOptimize'));
    if (lang === 'en') {
      assert.doesNotMatch(bar.textContent, /[\u4e00-\u9fff]/);
    }
    await React.act(async () => { deliverBtn.click(); });
  }
  assert.deepEqual(delivered, ['n-0002', 'n-0002']);
});
