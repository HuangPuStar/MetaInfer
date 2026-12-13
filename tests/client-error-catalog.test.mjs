/**
 * Comprehensive regression suite for modular client error localization,
 * diagnostic redaction, wire compatibility, on-demand GPU scope/UI,
 * persistent `gpu_job` lean/full views, merge timebox defaults, and
 * inspector `sealed`/`isLeaf` preservation.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

import { leanStateNode } from '../host/lab/state-projection.js';
import { reconcileGpuJobNode } from '../host/runtime/gpu-job-node.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const React = require('react');
const { createRoot } = require('react-dom/client');

const zhDict = JSON.parse(readFileSync(path.join(ROOT, 'locale/zh.json'), 'utf8')).keys;
const enDict = JSON.parse(readFileSync(path.join(ROOT, 'locale/en.json'), 'utf8')).keys;

function makeTranslator(dict) {
  return (key, params) => {
    let text = Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : key;
    if (params && typeof params === 'object') {
      for (const [k, v] of Object.entries(params)) {
        text = text.replaceAll(`{${k}}`, String(v));
      }
    }
    return text;
  };
}

const tZh = makeTranslator(zhDict);
const tEn = makeTranslator(enDict);

function loadCompiledClient() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:3080/' });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.Node = dom.window.Node;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  dom.window.__METAINFER_TEST__ = true;

  let factory = null;
  dom.window.__ModuleLoader__ = {
    load({ factory: captured }) {
      factory = captured;
    },
  };
  const source = readFileSync(path.join(ROOT, 'client.js'), 'utf8');
  vm.runInThisContext(source, { filename: 'client.js' });
  assert.equal(typeof factory, 'function', 'client.js must register a factory via window.__ModuleLoader__.load');
  const mod = factory((id) => {
    if (id === 'react') return React;
    throw new Error(`unexpected require: ${id}`);
  });
  return { mod, dom };
}

test('1. error-catalog: all mapped codes localize cleanly in zh & en with identical stable [CODE] and zero mixed-language splicing', () => {
  const { mod } = loadCompiledClient();
  const {
    ERROR_CATALOG,
    LabRequestError,
    formatClientError,
    formatClientErrorParts,
  } = mod.__testing.errorHelpers;

  const codes = Object.keys(ERROR_CATALOG);
  assert.ok(codes.length >= 90, `expected comprehensive catalog (>= 90 codes), got ${codes.length}`);

  const rawEnglishDetail = 'Internal synthetic detail xyz123 from host process';
  for (const code of codes) {
    const err = new LabRequestError(code, rawEnglishDetail, 409, { nextStep: 'Raw English nextStep from host' });
    const zhParts = formatClientErrorParts(err, tZh);
    const enParts = formatClientErrorParts(err, tEn);
    const expectedTag = `[${code.toUpperCase()}]`;

    assert.ok(zhParts.headline.includes(expectedTag), `zh missing tag ${expectedTag} for ${code}: ${zhParts.headline}`);
    assert.ok(enParts.headline.includes(expectedTag), `en missing tag ${expectedTag} for ${code}: ${enParts.headline}`);
    assert.equal(zhParts.code, enParts.code, `stable code must match across locales for ${code}`);
    assert.notEqual(zhParts.headline, enParts.headline, `zh and en headlines must differ for ${code}`);
    assert.ok(!zhParts.headline.includes(rawEnglishDetail), `zh headline must never splice raw machine detail for ${code}`);
    assert.ok(!zhParts.headline.includes('Raw English nextStep'), `zh headline must never splice raw English nextStep for ${code}`);
    assert.ok(zhParts.diagnostic.includes(rawEnglishDetail), `diagnostic keeps sanitized raw detail for ${code}`);
  }

  // Screenshot legacy wire error without code emits stable [INVALID_NEEDS] and plain Chinese (no "Host")
  const legacyErr = new Error('needs must be an array of {key, amount}');
  const zhWire = formatClientError(legacyErr, tZh);
  const enWire = formatClientError(legacyErr, tEn);
  assert.ok(zhWire.includes('[INVALID_NEEDS]'));
  assert.ok(enWire.includes('[INVALID_NEEDS]'));
  assert.ok(!zhWire.includes('Host'), 'Chinese wire mismatch copy avoids English Host jargon');
  assert.ok(!zhWire.includes('needs must be an array'), 'Chinese headline replaces raw English wire message');

  // Unmapped custom code stays pure target language + [CODE], raw text only in diagnostic
  const customErr = new LabRequestError('custom_biz_error', 'raw english machine reason', 400);
  const customZh = formatClientErrorParts(customErr, tZh);
  assert.ok(customZh.headline.includes('[CUSTOM_BIZ_ERROR]'));
  assert.ok(!customZh.headline.includes('raw english machine reason'));
  assert.ok(customZh.diagnostic.includes('raw english machine reason'));

  // Untrusted long/secret code is rejected (falls back to CLIENT_ERROR)
  const badCodeErr = { code: 'sk-1234567890abcdef_secret code with spaces', message: 'oops' };
  const badCodeParts = formatClientErrorParts(badCodeErr, tZh);
  assert.equal(badCodeParts.code, 'CLIENT_ERROR');
  assert.ok(!badCodeParts.headline.includes('sk-1234567890'));
});

test('2. sanitizeErrorDetail scrubs JSON secrets, env keys, webhook query/path credentials, stacks, and Host paths', () => {
  const { mod } = loadCompiledClient();
  const { sanitizeErrorDetail } = mod.__testing.errorHelpers;

  const samples = [
    ['{"secret":"TEST_FAKE_SECRET"}', 'TEST_FAKE_SECRET'],
    ['PROVIDER_API_KEY=FAKE_KEY_1234 failed', 'FAKE_KEY_1234'],
    ['https://hooks.example.invalid/robot?key=TEST_LINK_TOKEN failed', 'TEST_LINK_TOKEN'],
    ['https://hooks.slack.com/services/team/bot/TEST_HOOK_CREDENTIAL failed', 'TEST_HOOK_CREDENTIAL'],
    ['Authorization: Bearer SECRET_BEARER_VALUE_999', 'SECRET_BEARER_VALUE_999'],
    ['Error at /home/alice/secret-repo/run.py\n    at runJob (/data/lhm/app.js:42:5)', '/home/alice/secret-repo'],
    ['Failed opening C:\\Users\\Alice\\private\\key.pem', 'C:\\Users\\Alice'],
  ];

  for (const [input, forbidden] of samples) {
    const cleaned = sanitizeErrorDetail(input);
    assert.ok(!cleaned.includes(forbidden), `expected "${forbidden}" to be scrubbed from: ${cleaned}`);
  }
});

test('3. formatStartOutcomeNotice handles held & queued outcomes in pure localized copy + [CODE]', () => {
  const { mod } = loadCompiledClient();
  const { formatStartOutcomeNotice } = mod.__testing.errorHelpers;

  const heldStop = formatStartOutcomeNotice(
    { status: 'held', code: 'HOST_STOP_UNCONFIRMED', reason: 'process still alive' },
    'node.cancel',
    tZh,
  );
  assert.equal(heldStop.blocked, true);
  assert.equal(heldStop.code, 'HOST_STOP_UNCONFIRMED');
  assert.ok(heldStop.text.includes('[HOST_STOP_UNCONFIRMED]'));
  assert.ok(!heldStop.text.includes('process still alive'), 'headline never mixes raw English reason');
  assert.equal(heldStop.diagnostic, 'process still alive');

  const queued = formatStartOutcomeNotice(
    { status: 'queued', code: 'CLUSTER_QUEUED', position: 3 },
    'node.start',
    tZh,
  );
  assert.equal(queued.blocked, false);
  assert.equal(queued.severity, 'info');
  assert.ok(queued.text.includes('3') && queued.text.includes('[CLUSTER_QUEUED]'));
});

test('4. serializeNeedsForWire guarantees dual-Host compatibility for successor/merge payloads', () => {
  const { mod } = loadCompiledClient();
  const { serializeNeedsForWire } = mod.__testing;

  assert.equal(serializeNeedsForWire({}), undefined, 'empty needs map omits needs instead of sending {}');
  assert.deepEqual(
    serializeNeedsForWire({ gpu: 2, cpu: 4 }),
    [{ key: 'gpu', amount: 2 }, { key: 'cpu', amount: 4 }],
  );
  assert.deepEqual(
    serializeNeedsForWire([{ key: 'gpu', amount: 1 }, { key: 'bad', amount: -1 }]),
    [{ key: 'gpu', amount: 1 }],
  );
});

test('5. gpu_job leanStateNode preserves heldGpu, unconfirmed warning & log flag; UI localizes status & restricts actions', async () => {
  const { mod, dom } = loadCompiledClient();
  const {
    nodeEffectiveGpuSummaryOf,
    gpuJobHeldGpuOf,
    gpuJobIsUnconfirmedOf,
    ParentGpuJobsSection,
  } = mod.__testing;
  const { nodeActionsOf, buildDagScene } = mod.__dag;

  // Simulate restarted local gpu_job whose process exit could NOT be verified -> held with 2 GPUs
  const runningGpuJob = {
    id: 'gpu-0001',
    projectId: 'p1',
    kind: 'gpu_job',
    parentId: 'n-0001',
    parentIds: ['n-0001'],
    title: 'Benchmark FP8',
    prompt: 'python bench.py',
    status: 'running',
    needs: { gpu: 2 },
    resourcesHeld: { gpu: 2 },
    lease: { broker: 'local-pool', leaseId: 'local-1', resources: { gpu: 2 }, physicalDevices: [0, 1] },
    gpuJob: {
      jobId: 'job-1',
      parentNodeId: 'n-0001',
      label: 'Benchmark FP8',
      gpu: 2,
      allocatedDevices: ['0', '1'],
      broker: 'local-pool',
      command: 'python bench.py',
      stdoutTail: 'step 1 ok',
      stderrTail: '',
      processIdentity: null,
    },
    timestamps: { createdAt: 1000, startedAt: 1000, updatedAt: 1000 },
  };
  const reconciled = await reconcileGpuJobNode(runningGpuJob, 2000);
  const leanUnconfirmed = { ...leanStateNode(reconciled), lean: true };

  assert.equal(gpuJobHeldGpuOf(leanUnconfirmed), 2, 'lean unconfirmed gpu_job preserves heldGpu=2');
  assert.equal(gpuJobIsUnconfirmedOf(leanUnconfirmed), true, 'lean unconfirmed gpu_job preserves warning flag');
  assert.equal(leanUnconfirmed.gpuJob.logsAvailable, true, 'lean gpu_job signals logsAvailable for detail fetch');

  const runningLean = { ...leanStateNode(runningGpuJob), lean: true };
  assert.equal(gpuJobHeldGpuOf(runningLean), 2, 'lean running gpu_job preserves heldGpu=2');

  const summaryZh = nodeEffectiveGpuSummaryOf(leanUnconfirmed, null, tZh);
  assert.equal(summaryZh.heldGpu, 2);
  assert.equal(summaryZh.unconfirmed, true);
  assert.ok(summaryZh.label.includes('占用中'), `expected held label in zh, got: ${summaryZh.label}`);

  // Cleanly released gpu_job distinguishes historical allocated devices from live occupancy
  const cleanGpuJob = {
    ...runningGpuJob,
    id: 'gpu-0002',
    status: 'completed',
    resourcesHeld: undefined,
    lease: undefined,
    termination: { verifiedClean: true, at: 3000 },
    gpuJob: { ...runningGpuJob.gpuJob, jobId: 'job-2', exitCode: 0, durationMs: 4200, status: 'completed' },
  };
  const cleanLean = { ...leanStateNode(cleanGpuJob), lean: true };
  assert.equal(gpuJobHeldGpuOf(cleanLean), 0);
  const cleanSummaryZh = nodeEffectiveGpuSummaryOf(cleanLean, null, tZh);
  assert.ok(cleanSummaryZh.label.includes('已释放'), `expected released label in zh, got: ${cleanSummaryZh.label}`);

  // Render ParentGpuJobsSection in zh and verify ZERO raw English completed/failed/exit=
  const host = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(host);
  const root = createRoot(host);
  await React.act(async () => {
    root.render(React.createElement(ParentGpuJobsSection, {
      node: { id: 'n-0001', title: 'Parent' },
      nodes: [{ id: 'n-0001', title: 'Parent' }, leanUnconfirmed, cleanLean],
      onSelectNode: () => {},
      t: tZh,
    }));
  });
  const parentText = host.textContent || '';
  assert.ok(parentText.includes('清理待确认'), 'parent GPU job list shows unconfirmed warning on lean row');
  assert.ok(parentText.includes('退出码 0'), 'exit code is localized in zh');
  assert.ok(!/\bcompleted\b|\bfailed\b|\bexit=/.test(parentText), `raw English leaked into zh GPU job list: ${parentText}`);
  await React.act(async () => root.unmount());
  host.remove();

  // Actions and DAG childCount
  assert.deepEqual(nodeActionsOf({ status: 'running', isGpuJob: true }), ['detail', 'cancel', 'copy']);
  assert.deepEqual(nodeActionsOf({ status: 'completed', isGpuJob: true }), ['detail', 'copy']);
  const scene = buildDagScene({
    nodes: [{ id: 'n-0001', status: 'completed', title: 'P' }, cleanLean],
    edges: [{ from: 'n-0001', to: 'gpu-0002' }],
    layout: { positions: new Map([['n-0001', { x: 0, y: 0 }], ['gpu-0002', { x: 240, y: 0 }]]) },
    t: tZh,
  });
  assert.equal(scene.childCount.get('n-0001') ?? 0, 0, 'gpu_job child does not count as blocking child on parent');
});

test('6. on-demand scope compatibility, settings gpuModeBaseline dirtiness, wizard opensandbox->local switch, and merge timebox default', async () => {
  const { mod, dom } = loadCompiledClient();
  const {
    isOnDemandScopeCompatible,
    settingsDraftOf,
    settingsConfigFromDraft,
  } = mod.__testing;
  const { CreateProjectWizard, MergeCreateModal, NodeInspector } = mod.__components;

  // Scope checks: local, single-machine cluster, opensandbox, and devicePolicy are ALL eligible for on_demand
  assert.equal(isOnDemandScopeCompatible({ executionMode: 'local' }).eligible, true);
  assert.equal(isOnDemandScopeCompatible({ executionMode: 'cluster' }).eligible, true);
  assert.equal(isOnDemandScopeCompatible({ executionMode: 'opensandbox' }).eligible, true);
  assert.equal(isOnDemandScopeCompatible({ executionMode: 'local', devicePolicy: { physicalDevices: [5] }, hasCardText: true }).eligible, true);
  assert.equal(isOnDemandScopeCompatible({ executionMode: 'cluster', devicePolicy: { allowedPhysicalDevices: [4, 5] }, hasCardText: true }).eligible, true);
  assert.equal(isOnDemandScopeCompatible({ executionMode: 'local', workerSandboxMode: 'read-only' }).eligible, false);
  assert.equal(isOnDemandScopeCompatible({ executionMode: 'local', driver: 'codex' }).eligible, false);
  assert.equal(isOnDemandScopeCompatible({ executionMode: 'cluster', machines: 2 }).reasonKey, 'gpuMode.scope.blocked.multiMachine');
  assert.equal(
    isOnDemandScopeCompatible({ executionMode: 'cluster', capabilities: { clusterPlacementMode: 'fleet', clusterEnabled: true } }).reasonKey,
    'gpuMode.scope.blocked.remoteFleetOnly',
  );
  assert.equal(
    isOnDemandScopeCompatible({ executionMode: 'cluster', capabilities: { clusterEnabled: true, clusterLocalGpuCount: 0, clusterGpuTotal: 4 } }).reasonKey,
    'gpuMode.scope.blocked.remoteFleetOnly',
  );

  // Settings gpuModeBaseline dirtiness
  const proj = {
    id: 'p1',
    config: {
      executionMode: 'local',
      gpuMode: 'on_demand',
      resourcePools: { gpu: 2 },
      maxRunningNodes: 2,
      maxNodes: 20,
      nodeTimeoutMinutes: 10,
      maxNodeTimeoutMinutes: 60,
    },
    executionModes: { devicePolicy: true },
  };
  const draft = settingsDraftOf(proj, {});
  assert.equal(draft.gpuModeBaseline, 'on_demand');
  const untouchedPatch = settingsConfigFromDraft(draft, proj, {}, tEn);
  assert.equal(Object.prototype.hasOwnProperty.call(untouchedPatch, 'gpuMode'), false, 'untouched settings save omits gpuMode');
  const editedPatch = settingsConfigFromDraft({ ...draft, gpuMode: 'node_lifetime' }, proj, {}, tEn);
  assert.equal(editedPatch.gpuMode, 'node_lifetime', 'explicit gpuMode edit is included in patch');

  // Wizard allows toggling on_demand <-> node_lifetime across opensandbox, local, and cluster (including with physical card allowlist)
  const wHost = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(wHost);
  const wRoot = createRoot(wHost);
  await React.act(async () => {
    wRoot.render(React.createElement(CreateProjectWizard, {
      t: tEn,
      capabilities: {
        defaultMode: 'opensandbox',
        sandboxProfile: 'pclab27',
        sandboxPool: 2,
        sandboxMaxPerNode: 2,
        sandboxMaxMinutes: 118,
        devicePolicy: true,
        directDeviceExecution: true,
        clusterEnabled: true,
        clusterLocalGpuCount: 8,
        clusterGpuTotal: 8,
      },
      onCreated: () => {},
    }));
  });
  const gpuSelect = () => wHost.querySelector(`select[aria-label="${tEn('wizard.gpuMode.label')}"]`);
  assert.equal(gpuSelect().disabled, false, 'opensandbox keeps gpuMode select enabled');
  assert.equal(gpuSelect().value, 'on_demand', 'opensandbox allows on_demand by default when untouched');
  const localRadio = wHost.querySelector('input[type="radio"][value="local"]');
  assert.ok(localRadio, 'local execution radio exists');
  await React.act(async () => {
    localRadio.click();
  });
  assert.equal(gpuSelect().disabled, false, 'local mode keeps gpuMode select enabled');
  assert.equal(gpuSelect().value, 'on_demand');
  // Typing a physical card allowlist keeps gpuMode enabled so users can combine devicePolicy + on_demand OR node_lifetime
  const allowedInput = wHost.querySelector(`input[aria-label="${tEn('device.allowed')}"]`);
  assert.ok(allowedInput, 'physical card allowlist input exists');
  const setNativeValue = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set;
  await React.act(async () => {
    setNativeValue.call(allowedInput, '5');
    allowedInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    allowedInput.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  });
  assert.equal(gpuSelect().disabled, false, 'devicePolicy allowlist keeps gpuMode select enabled');
  const setSelectValue = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set;
  await React.act(async () => {
    setSelectValue.call(gpuSelect(), 'node_lifetime');
    gpuSelect().dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  });
  assert.equal(gpuSelect().value, 'node_lifetime', 'user can freely switch to node_lifetime');
  await React.act(async () => {
    setSelectValue.call(gpuSelect(), 'on_demand');
    gpuSelect().dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  });
  assert.equal(gpuSelect().value, 'on_demand', 'user can freely switch back to on_demand');
  await React.act(async () => wRoot.unmount());
  wHost.remove();

  // MergeCreateModal uses scheduling.mergeTimeboxMinutes (default 10, clamped to max), omits timeboxMinutes when untouched, and excludes gpu_job
  const submittedMerge = [];
  const mHost = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(mHost);
  const mRoot = createRoot(mHost);
  const mergeProject = {
    id: 'p1',
    config: {
      executionMode: 'local',
      nodeTimeoutMinutes: 60,
      maxNodeTimeoutMinutes: 60,
      scheduling: { mergeTimeboxMinutes: 5 },
    },
  };
  await React.act(async () => {
    mRoot.render(React.createElement(MergeCreateModal, {
      project: mergeProject,
      nodes: [
        { id: 'n-0001', status: 'completed', title: 'A' },
        { id: 'n-0002', status: 'completed', title: 'B' },
        { id: 'gpu-0001', kind: 'gpu_job', status: 'completed', title: 'GPU Child' },
      ],
      initialNodeId: 'n-0001',
      onClose: () => {},
      onSubmit: async (payload) => { submittedMerge.push(payload); return { ok: true }; },
      modelOptions: [],
      modelProviders: [],
      t: tEn,
    }));
  });
  const checkboxes = [...mHost.querySelectorAll('input[type="checkbox"]')];
  assert.equal(checkboxes.length, 2, 'gpu_job node excluded from MergeCreateModal parent options');
  const tbInput = mHost.querySelector(`input[aria-label="${tEn('ws.merge.field.timebox')}"]`);
  assert.equal(tbInput.value, '5', 'merge modal reads config.scheduling.mergeTimeboxMinutes=5 (not nodeTimeoutMinutes=60)');
  await React.act(async () => { checkboxes[1].click(); });
  const createBtn = [...mHost.querySelectorAll('button')].find((b) => b.textContent === tEn('ws.merge.submit'));
  await React.act(async () => { createBtn.click(); await Promise.resolve(); });
  assert.equal(submittedMerge.length, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(submittedMerge[0], 'timeboxMinutes'), false,
    'untouched merge timebox omits timeboxMinutes so Host computes mergeTimeboxMinutes(project, parents)');
  await React.act(async () => mRoot.unmount());
  mHost.remove();

  // NodeInspector preserves top-level sealed=false/isLeaf=true from api.fetchNode even when node.git.tag is old
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/node')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          data: {
            sealed: false,
            isLeaf: true,
            node: {
              id: 'n-0001',
              projectId: 'p1',
              status: 'completed',
              title: 'Unmet parent',
              prompt: 'Full prompt body loaded from Host',
              git: { tag: 'dshex-sealed/p1/n-0001', baseCommit: 'aaa', headCommit: 'bbb' },
              report: { success: false, summary: 'did not meet target' },
              timestamps: { createdAt: 1000, sealedAt: 1500 },
            },
          },
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, data: {} }) };
  };
  const iHost = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(iHost);
  const iRoot = createRoot(iHost);
  try {
    await React.act(async () => {
      iRoot.render(React.createElement(NodeInspector, {
        project: mergeProject,
        nodes: [{ id: 'n-0001', status: 'completed', title: 'Unmet parent', lean: true, sealed: false, isLeaf: true }],
        edges: [],
        node: { id: 'n-0001', status: 'completed', title: 'Unmet parent', lean: true, sealed: false, isLeaf: true },
        now: Date.now(),
        busyKey: '',
        onSave: async () => ({ ok: true }),
        onAction: () => {},
        onOpenSession: () => {},
        onOpenFiles: () => {},
        onContinue: () => {},
        onSuccessor: () => {},
        onProposalAction: () => {},
        onOpenRun: () => {},
        onRetryRequest: () => {},
        onOpenMergeCreate: () => {},
        onFinishMerge: () => {},
        onEscalate: () => {},
        modelOptions: [],
        modelProviders: [],
        clusterEnabled: false,
        t: tZh,
      }));
      await new Promise((r) => setTimeout(r, 30));
    });
    assert.ok(!iHost.textContent.includes(tZh('ws.sealed')),
      'NodeInspector must keep top-level sealed=false from fetchNode instead of reverting to stale git.tag');
  } finally {
    globalThis.fetch = savedFetch;
    await React.act(async () => iRoot.unmount());
    iHost.remove();
  }
});

test('7. DAG canvas collapses historical gpu_job cards by default while preserving running/unconfirmed/selected and parent GPU badges', () => {
  const { mod } = loadCompiledClient();
  const { summarizeGpuJobsByParent, filterDagCanvasGraph } = mod.__testing;
  const { buildDagScene } = mod.__dag;

  const nodes = [
    { id: 'n-0001', title: 'Root exp', status: 'running' },
    { id: 'n-0002', title: 'Branch 2', status: 'planned', parentId: 'n-0001' },
    { id: 'gpu-0001', kind: 'gpu_job', parentId: 'n-0001', title: 'done job 1', status: 'completed', gpuJob: { allocatedDevices: ['4'] } },
    { id: 'gpu-0002', kind: 'gpu_job', parentId: 'n-0001', title: 'done job 2', status: 'completed', gpuJob: { allocatedDevices: ['4'] } },
    { id: 'gpu-0003', kind: 'gpu_job', parentId: 'n-0001', title: 'live job', status: 'running', resourcesHeld: { gpu: 1 }, gpuJob: { allocatedDevices: ['4'] } },
    { id: 'gpu-0004', kind: 'gpu_job', parentId: 'n-0001', title: 'unconf job', status: 'failed', termination: { verifiedClean: false }, gpuJob: { allocatedDevices: ['4'], releaseUnconfirmed: true } },
  ];
  const edges = [
    { from: 'n-0001', to: 'n-0002' },
    { from: 'n-0001', to: 'gpu-0001' },
    { from: 'n-0001', to: 'gpu-0002' },
    { from: 'n-0001', to: 'gpu-0003' },
    { from: 'n-0001', to: 'gpu-0004' },
  ];

  const collapsed = filterDagCanvasGraph(nodes, edges, { showGpuJobs: false, selectedId: null });
  assert.equal(collapsed.totalGpuJobs, 4);
  assert.equal(collapsed.hiddenGpuJobs, 2);
  assert.deepEqual(collapsed.nodes.map((n) => n.id), ['n-0001', 'n-0002', 'gpu-0003', 'gpu-0004']);
  assert.equal(collapsed.edges.length, 3);

  // Selecting a collapsed historical gpu_job immediately reveals it on canvas
  const withSelected = filterDagCanvasGraph(nodes, edges, { showGpuJobs: false, selectedId: 'gpu-0002' });
  assert.ok(withSelected.nodes.some((n) => n.id === 'gpu-0002'));
  assert.equal(withSelected.hiddenGpuJobs, 1);

  // Expanding shows all gpu_job cards
  const expanded = filterDagCanvasGraph(nodes, edges, { showGpuJobs: true, selectedId: null });
  assert.equal(expanded.nodes.length, 6);
  assert.equal(expanded.hiddenGpuJobs, 0);

  // Parent GPU badge reflects running/total + unconfirmed warning in both locales
  const stats = summarizeGpuJobsByParent(nodes);
  assert.deepEqual(stats.get('n-0001'), { total: 4, running: 1, unconfirmed: 1 });
  for (const [lang, translator] of [['zh', tZh], ['en', tEn]]) {
    const scene = buildDagScene({
      nodes: collapsed.nodes,
      edges: collapsed.edges,
      layout: { positions: new Map(collapsed.nodes.map((n, i) => [n.id, { x: i * 240, y: 0 }])) },
      gpuJobStatsByParent: stats,
      t: translator,
    });
    const parentItem = scene.byId.get('n-0001');
    assert.ok(parentItem.subtitle.includes('1/4') && parentItem.subtitle.includes('⚠'), `bad subtitle (${lang}): ${parentItem.subtitle}`);
    if (lang === 'en') assert.doesNotMatch(parentItem.subtitle, /[\u4e00-\u9fff]/);
  }
});
