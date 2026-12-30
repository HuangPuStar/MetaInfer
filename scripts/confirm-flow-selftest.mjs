#!/usr/bin/env node
/**
 * End-to-end confirmation flow.
 *
 * The unit probe proves ConfirmDialog works on its own; this one proves the workspace
 * wiring: open the slices window, press ✕, cancel leaves the slice, confirm deletes it,
 * and the delete command actually leaves the client.
 */
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://localhost/?project=p1',
  pretendToBeVisual: true,
});
const { window } = dom;
globalThis.window = window;
globalThis.document = window.document;
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true });
globalThis.localStorage = window.localStorage;
globalThis.HTMLElement = window.HTMLElement;
globalThis.Node = window.Node;
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.__METAINFER_OPERATOR_TOKEN__ = 'confirm-flow-token';
window.__METAINFER_TEST__ = true;

// A minimal 2D context so the DAG canvas can paint under jsdom.
window.HTMLCanvasElement.prototype.getContext = function getContext() {
  const noop = () => {};
  return {
    canvas: this, save: noop, restore: noop, scale: noop, translate: noop, clearRect: noop,
    beginPath: noop, closePath: noop, moveTo: noop, lineTo: noop, bezierCurveTo: noop,
    arc: noop, arcTo: noop, rect: noop, roundRect: noop, fill: noop, stroke: noop,
    fillRect: noop, strokeRect: noop, drawImage: noop, fillText: noop, setLineDash: noop,
    measureText: () => ({ width: 10 }), setTransform: noop,
    fillStyle: '#000', strokeStyle: '#000', lineWidth: 1, globalAlpha: 1, font: '10px sans-serif', textBaseline: 'top',
  };
};

const failures = [];
function check(name, condition, detail = '') {
  if (condition) process.stdout.write(`ok   ${name}\n`);
  else failures.push(name + (detail === '' ? '' : ': ' + detail));
}
const wait = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));

const React = (await import('react')).default;
const { createRoot } = await import('react-dom/client');

const requests = [];
const commands = [];
let slices = [
  { id: 'sl-1', name: 'night run', query: { nodeIds: ['n1'] }, pins: {} },
  { id: 'sl-2', name: 'two nodes', query: { nodeIds: ['n1', 'n2'] }, pins: {} },
];
const project = {
  id: 'p1', name: 'Project One', mode: 'manual', revision: 2,
  repo: { path: '/tmp/p1', branch: 'main', baseCommit: 'abcdef0' },
  config: {}, nodes: [], edges: [],
};
const state = {
  project,
  nodes: [
    { id: 'n1', title: 'Node One', status: 'completed', prompt: 'p', needs: {}, resourcesHeld: {}, attempts: [], report: {} },
    { id: 'n2', title: 'Node Two', status: 'failed', prompt: 'p', needs: {}, resourcesHeld: {}, attempts: [], report: {} },
  ],
  edges: [], resources: {}, worktreeRoot: '', revision: 2, auto: null, nextCursor: null,
};

globalThis.fetch = async (url, init = {}) => {
  const parsed = new URL(String(url), 'http://localhost');
  const method = String(init.method ?? 'GET').toUpperCase();
  requests.push(parsed.pathname + parsed.search);
  if (parsed.pathname.endsWith('/operator/credential')) {
    return { ok: true, status: 200, json: async () => ({ ok: true, data: { token: 'confirm-flow-token', issuedAt: Date.now() } }) };
  }
  if (method === 'POST' && parsed.pathname.endsWith('/commands')) {
    const body = JSON.parse(String(init.body ?? '{}'));
    commands.push(body);
    if (body.type === 'slice.delete') slices = slices.filter((row) => row.id !== body.sliceId);
    return { ok: true, status: 200, json: async () => ({ ok: true, data: { deleted: true } }) };
  }
  if (parsed.pathname.endsWith('/slices')) return { ok: true, status: 200, json: async () => ({ ok: true, data: { projectId: 'p1', slices } }) };
  if (parsed.pathname.endsWith('/favorites')) return { ok: true, status: 200, json: async () => ({ ok: true, data: { projectId: 'p1', favorites: [] } }) };
  if (parsed.pathname.endsWith('/questions')) {
    return { ok: true, status: 200, json: async () => ({ ok: true, data: { projectId: 'p1', questions: [{ id: 'q1', text: 'why', status: 'answered', anchors: { nodes: ['n1', 'n2'], refs: [] }, messages: [], agentId: 'qagent-1' }] } }) };
  }
  if (parsed.pathname.endsWith('/collections')) return { ok: true, status: 200, json: async () => ({ ok: true, data: { projectId: 'p1', collections: [] } }) };
  if (parsed.pathname.endsWith('/attributes')) return { ok: true, status: 200, json: async () => ({ ok: true, data: { attributes: [] } }) };
  if (parsed.pathname.endsWith('/wal')) return { ok: true, status: 200, json: async () => ({ ok: true, data: { entries: [], latestSeq: 0 } }) };
  if (parsed.pathname.endsWith('/state')) return { ok: true, status: 200, json: async () => ({ ok: true, data: state }) };
  if (parsed.pathname.endsWith('/projects')) return { ok: true, status: 200, json: async () => ({ ok: true, data: { projects: [project] } }) };
  return { ok: true, status: 200, json: async () => ({ ok: true, data: {} }) };
};

let factory = null;
window.__ModuleLoader__ = { load({ factory: captured }) { factory = captured; } };
await import('../client.js?confirm-flow-selftest=1');
const mod = factory((id) => {
  if (id === 'react') return React;
  throw new Error(`unexpected require(${id})`);
});
const t = (key) => key;

const host = window.document.createElement('div');
window.document.body.appendChild(host);
const root = createRoot(host);
await React.act(async () => {
  root.render(React.createElement(mod.__components.MetainferLabPage, { t }));
  await wait(150);
});

const buttonByText = (needle) => [...host.querySelectorAll('button')].find((button) => (button.textContent ?? '').includes(needle));
check('the workspace mounted', host.querySelector('[data-testid="metainfer-research-lab-workspace"]') !== null);

const slicesButton = host.querySelector('[data-testid="current-view"]');
check('the current-view button exists', slicesButton !== null);
await React.act(async () => { slicesButton.click(); await wait(120); });
const sliceRows = [...host.querySelectorAll('.rl-slice-row')];
check('the slices window lists the fixture slices', sliceRows.length === 2, String(sliceRows.length));

// The selection window's query must reach the host (this is the wiring the operator
// uses when pressing 预览).
await React.act(async () => {
  const openSelection = host.querySelector('[data-testid="open-selection"]');
  if (openSelection !== null) openSelection.click();
  await wait(80);
});
const queryPreview = [...host.querySelectorAll('button')].find((button) => (button.textContent ?? '') === 'ws.query.preview');
check('the selection window offers a query preview', queryPreview !== undefined);
if (queryPreview !== undefined) {
  const before = requests.filter((path) => path.includes('/node-query')).length;
  await React.act(async () => { queryPreview.click(); await wait(120); });
  check('previewing calls the host query endpoint',
    requests.filter((path) => path.includes('/node-query')).length === before + 1,
    JSON.stringify(requests.filter((path) => path.includes('/node-query'))));
}

// Sticky selection through the real workspace: apply a two-node view, then click a
// node in the rail — the tray must still hold both.
const nameButton = [...host.querySelectorAll('.rl-slice-name')].find((button) => (button.textContent ?? '') === 'two nodes');
check('the view list shows the two-node view', nameButton !== undefined);
await React.act(async () => { nameButton.click(); await wait(120); });
const openSelection = host.querySelector('[data-testid="open-selection"]');
check('the toolbar offers the selection window', openSelection !== null);
await React.act(async () => { openSelection.click(); await wait(80); });
check('applying a view selects its nodes', host.querySelectorAll('.rl-selection-row').length === 2,
  String(host.querySelectorAll('.rl-selection-row').length));
const railButton = [...host.querySelectorAll('button')].find((button) => (button.textContent ?? '') === 'ws.rail.show');
check('the node-list toggle exists', railButton !== undefined);
await React.act(async () => { railButton.click(); await wait(120); });
const railRows = [...host.querySelectorAll('.rl-rail-row')];
check('the node list lists nodes', railRows.length >= 1, String(railRows.length));
await React.act(async () => { railRows[0].click(); await wait(80); });
check('clicking a node in the list keeps the whole selection (sticky)',
  host.querySelectorAll('.rl-selection-row').length === 2,
  String(host.querySelectorAll('.rl-selection-row').length));

// The three plane views are switchable in the browser.
{
  const stacked = host.querySelector('[data-testid="view-stacked"]');
  check('the view switch offers stacked', stacked !== null);
  await React.act(async () => { stacked.click(); await wait(160); });
  check('stacked view renders four bands', host.querySelectorAll('[data-testid="stacked-planes"] .rl-stack-band').length === 4);
  const overlay = host.querySelector('[data-testid="view-overlay"]');
  check('the view switch offers overlay', overlay !== null);
  await React.act(async () => { overlay.click(); await wait(160); });
  check('overlay view renders over the records', host.querySelector('[data-testid="overlay-planes"]') !== null);
  check('overlay keeps the records canvas mounted',
    host.querySelector('[data-testid="overlay-planes"] [data-testid="dag-canvas"]') !== null);
  const space = host.querySelector('[data-testid="view-space"]');
  check('the view switch offers 3D', space !== null);
  await React.act(async () => { space.click(); await wait(160); });
  check('3D view renders', host.querySelector('[data-testid="space-planes"]') !== null);
  await React.act(async () => { host.querySelector('[data-testid="view-tabs"]').click(); await wait(120); });
  check('tabs view comes back', host.querySelector('[data-testid="layer-rail"]') !== null);
  const trail = host.querySelector('[data-testid="layer-rail"]');
  check('the layer directory is always visible', trail !== null);
  check('the directory lists every layer',
    host.querySelectorAll('.rl-rail-item').length === 4,
    String(host.querySelectorAll('.rl-rail-item').length));
  await React.act(async () => { host.querySelector('[data-testid="rail-inquiry"]').click(); await wait(120); });
  check('the directory opens the conversation layer', host.querySelector('[data-testid="layer-canvas"]') !== null);
  await React.act(async () => { host.querySelector('[data-testid="rail-family"]').click(); await wait(120); });
  check('the directory opens the cluster layer', host.querySelector('[data-testid="layer-canvas"]') !== null);
}

// Plane tabs switch the content without touching the selection.
{
  const rowsBefore = host.querySelectorAll('.rl-selection-row').length;
  for (const [plane, testId] of [['family', 'layer-canvas'], ['inquiry', 'layer-canvas'], ['code', 'git-graph']]) {
    const tab = host.querySelector(`[data-testid="rail-${plane}"]`);
    check(`the ${plane} plane entry exists`, tab !== null);
    await React.act(async () => { tab.click(); await wait(80); });
    check(`the ${plane} plane renders`, host.querySelector(`[data-testid="${testId}"]`) !== null);
    check(`switching to ${plane} keeps the selection`, host.querySelectorAll('.rl-selection-row').length === rowsBefore,
      `${host.querySelectorAll('.rl-selection-row').length} vs ${rowsBefore}`);
  }
  // A question's anchor count jumps back to the records plane with those nodes selected.
  await React.act(async () => { host.querySelector('[data-testid="rail-inquiry"]').click(); await wait(80); });
  // Double-click drills into a layer node; blank click clears the focus.
  await React.act(async () => { host.querySelector('[data-testid="rail-family"]').click(); await wait(120); });
  {
    const layerSurface = host.querySelector('[data-testid="layer-canvas"] canvas');
    check('the cluster layer renders a canvas', layerSurface !== null);
    if (layerSurface !== null) {
      const positions = JSON.parse(layerSurface.dataset.layerPositions ?? '[]');
      if (positions.length > 0) {
        const first = positions[0];
        await React.act(async () => {
          layerSurface.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: first.x, clientY: first.y }));
          await wait(80);
        });
        check('double-click drills into the node', String(layerSurface.dataset.layerFocus) === String(first.id),
          `${layerSurface.dataset.layerFocus} vs ${first.id}`);
        await React.act(async () => {
          layerSurface.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 10, clientY: 10, button: 0 }));
          layerSurface.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true, cancelable: true, clientX: 10, clientY: 10, button: 0 }));
          await wait(60);
        });
        check('a blank click clears the drill focus', String(layerSurface.dataset.layerFocus) === '',
          layerSurface.dataset.layerFocus);
      }
    }
  }
  // Clicking the 对话 header returns to the root level with no node highlighted.
  await React.act(async () => { host.querySelector('[data-testid="rail-inquiry"]').click(); await wait(80); });
  {
    const firstQuestion = host.querySelector('[data-testid^="rail-question-"]');
    if (firstQuestion !== null) {
      const questionId = firstQuestion.getAttribute('data-testid').replace('rail-question-', '');
      await React.act(async () => { firstQuestion.click(); await wait(80); });
      await React.act(async () => { host.querySelector('[data-testid="rail-inquiry"]').click(); await wait(80); });
      const node = host.querySelector(`[data-testid="rail-question-${questionId}"]`);
      check('opening the conversation layer clears the old drill highlight',
        node !== null && !node.classList.contains('is-active'),
        node === null ? 'missing' : node.className);
    }
  }
  await React.act(async () => { host.querySelector('[data-testid="rail-records"]').click(); await wait(80); });
  check('the records plane brings the canvas back', host.querySelector('[data-testid="dag-canvas"]') !== null);
  check('returning to records keeps the selection', host.querySelectorAll('.rl-selection-row').length === rowsBefore);
}

// Asking from the selection window must anchor every selected node.
{
  const openSel = host.querySelector('[data-testid="open-selection"]');
  if (openSel !== null) { await React.act(async () => { openSel.click(); await wait(80); }); }
  const askButton = [...host.querySelectorAll('button')].find((button) => (button.textContent ?? '') === 'ws.select.ask');
  check('the selection window offers ask', askButton !== undefined);
  if (askButton !== undefined) {
    await React.act(async () => { askButton.click(); await wait(80); });
    const threadBody = host.querySelector('.rl-thread-body');
    const input = host.querySelector('.rl-thread-input');
    check('asking opens the thread composer', input !== null);
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    await React.act(async () => {
      setter.call(input, 'why these two?');
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
      await wait(20);
    });
    const send = [...host.querySelectorAll('button')].find((button) => (button.textContent ?? '') === 'ws.thread.send');
    await React.act(async () => { send.click(); await wait(120); });
    const ask = commands.find((body) => body.type === 'question.ask');
    check('the question anchors the whole selection',
      ask !== undefined && Array.isArray(ask.nodeIds) && ask.nodeIds.length === 2,
      JSON.stringify(ask?.nodeIds));
  }
}

// The row asks inline; cancel keeps the slice, confirm deletes it.
await React.act(async () => { host.querySelector('.rl-slice-row .rl-node-window-btn').click(); await wait(60); });
check('the slice row asks before deleting', host.querySelector('.rl-row-confirm') !== null);
check('no delete is sent before confirmation', commands.every((body) => body.type !== 'slice.delete'), JSON.stringify(commands));
const cancel = host.querySelector('.rl-row-confirm-cancel');
await React.act(async () => { cancel.click(); await wait(60); });
check('cancel restores the row', host.querySelector('.rl-row-confirm') === null && host.querySelectorAll('.rl-slice-row').length === 2);
check('cancel sends no delete', commands.every((body) => body.type !== 'slice.delete'), JSON.stringify(commands));

await React.act(async () => { host.querySelector('.rl-slice-row .rl-node-window-btn').click(); await wait(60); });
const confirm = host.querySelector('.rl-row-confirm-danger');
check('the inline prompt offers delete', confirm !== null);
await React.act(async () => { confirm.click(); await wait(150); });
check('confirming sends slice.delete', commands.some((body) => body.type === 'slice.delete' && body.sliceId === 'sl-1'), JSON.stringify(commands));
check('confirming removes the row', host.querySelectorAll('.rl-slice-row').length === 1, String(host.querySelectorAll('.rl-slice-row').length));

await React.act(async () => { root.unmount(); });
host.remove();
process.stdout.write(`\nconfirm-flow-selftest: ${failures.length === 0 ? 'all checks passed' : failures.length + ' check(s) failed'}\n`);
for (const failure of failures) process.stdout.write(` - ${failure}\n`);
process.exit(failures.length === 0 ? 0 : 1);
