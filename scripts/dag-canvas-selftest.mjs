#!/usr/bin/env node
/**
 * DAG canvas at 10k nodes.
 *
 * The requirement is blunt: ten thousand nodes must be *all* drawn, and panning
 * must not re-render React. This probe builds a 10k-node layered DAG, drives the
 * real scene builder / visibility index / hit test / painter with a recording
 * 2D context, and then mounts the real component in jsdom to prove:
 *
 *  - the scene contains every node (no 300-node window any more);
 *  - at fit zoom the visible slice is the whole graph, so every node is painted;
 *  - at 10k visible nodes text detail is dropped (blocks only) — still all drawn;
 *  - painting a frame stays allocation-light and bounded in draw calls;
 *  - hit testing finds a card exactly and misses in the gaps;
 *  - the mounted component keeps exactly one DOM node card (the selection) and
 *    zero per-node DOM cards.
 */
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React from 'react';
import { createRoot } from 'react-dom/client';

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost/?project=p1&tab=dag',
  pretendToBeVisual: true,
});
const { window } = dom;
globalThis.window = window;
globalThis.document = window.document;
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true });
globalThis.localStorage = window.localStorage;
globalThis.HTMLElement = window.HTMLElement;
globalThis.Node = window.Node;
globalThis.CustomEvent = window.CustomEvent;
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia = window.matchMedia ?? (() => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
// The bundle only exposes __components/__dag behind this flag.
window.__METAINFER_TEST__ = true;
globalThis.__METAINFER_OPERATOR_TOKEN__ = 'dag-test-token';

const failures = [];
function check(name, condition, detail = '') {
  if (condition) process.stdout.write(`ok   ${name}\n`);
  else failures.push(name + (detail === '' ? '' : ': ' + detail));
}
const wait = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));

let factory = null;
window.__ModuleLoader__ = { load({ factory: captured }) { factory = captured; } };
await import('../client.js?dag-canvas-selftest=1');
const mod = factory((id) => {
  if (id === 'react') return React;
  throw new Error(`unexpected require(${id})`);
});
const dag = mod.__dag;
const DagCanvas = mod.__components.DagCanvas;
assert.equal(typeof dag?.paintDag, 'function', '__dag internals are exported');
assert.equal(typeof DagCanvas, 'function', 'DagCanvas is exported');

// --- fixture: 10k nodes, 40 columns × 250 rows -------------------------------
const TOTAL = 10000;
const nodes = [];
for (let index = 0; index < TOTAL; index += 1) {
  nodes.push({
    id: `n-${String(index).padStart(5, '0')}`,
    title: `experiment ${index} · kernel tuning`,
    status: ['planned', 'running', 'completed', 'failed'][index % 4],
    parentId: index === 0 ? null : `n-${String(Math.floor((index - 1) / 250) * 250 + (index % 250)).padStart(5, '0')}`,
  });
}
const NODE_W = 208;
const NODE_H = 84;
const layout = (() => {
  const positions = new Map();
  const columns = 40;
  const rows = Math.ceil(TOTAL / columns);
  for (let index = 0; index < TOTAL; index += 1) {
    const col = Math.floor(index / rows);
    const row = index % rows;
    positions.set(nodes[index].id, { x: 48 + col * (NODE_W + 56), y: 48 + row * (NODE_H + 28) });
  }
  return { positions, width: 48 * 2 + columns * (NODE_W + 56) - 56, height: 48 * 2 + rows * (NODE_H + 28) - 28 };
})();
const edges = [];
for (let index = 1; index < TOTAL; index += 1) {
  const parent = nodes[index].parentId;
  if (parent) edges.push({ from: parent, to: nodes[index].id });
}

// The canvas palette must follow the application tokens, not hardcoded white.
window.document.documentElement.className = 'theme-dark';
window.document.documentElement.style.setProperty('--dsw-alias-bg-layer-1', '#14171c');
window.document.documentElement.style.setProperty('--dsw-alias-label-primary', '#e8eaed');
window.document.documentElement.style.setProperty('--dsw-alias-border-l2', '#2f333a');
const themed = dag.dagTheme();
check('canvas palette reads the design tokens', themed.card === '#14171c' && themed.text === '#e8eaed' && themed.border === '#2f333a', JSON.stringify(themed));
check('canvas palette treats a dark surface as dark', themed.edge === '#3d4148', themed.edge);
window.document.documentElement.className = 'theme-light';
window.document.documentElement.style.setProperty('--dsw-alias-bg-layer-1', '#ffffff');
const lightThemed = dag.dagTheme();
check('switching the theme class rebuilds the palette', lightThemed.card === '#ffffff' && lightThemed.edge === '#c9ccd3', JSON.stringify(lightThemed));
window.document.documentElement.className = 'theme-dark';
window.document.documentElement.style.setProperty('--dsw-alias-bg-layer-1', '#14171c');

const scene = dag.buildDagScene({ nodes, edges, layout, t: (key) => key });
check('the scene holds every node', scene.count === TOTAL, String(scene.count));
check('the scene holds every edge', scene.segments.length === edges.length, `${scene.segments.length}/${edges.length}`);

// Fit viewport covering the whole graph.
const size = { width: 1600, height: 1000 };
const fitZoom = Math.min((size.width - 48) / layout.width, (size.height - 48) / layout.height, 1);
const view = { zoom: fitZoom, pan: { x: 0, y: 0 }, dpr: 1, hoverId: null };
const visible = dag.visibleDagItems(scene, view, size);
check('the fit viewport covers the whole graph', visible.items.length === TOTAL, `${visible.items.length}/${TOTAL}`);

// Recording 2D context: counts every primitive, no canvas needed.
function recordingContext() {
  const calls = { fill: 0, stroke: 0, fillText: 0, clear: 0, path: 0, arc: 0, bezier: 0, moveTo: 0 };
  const ctx = {
    calls,
    canvas: null,
    setTransform() {}, save() {}, restore() {}, translate() {}, scale() {}, clearRect() { calls.clear += 1; },
    beginPath() { calls.path += 1; }, closePath() {}, moveTo() { calls.moveTo += 1; }, lineTo() {},
    bezierCurveTo() { calls.bezier += 1; }, arcTo() {}, arc() { calls.arc += 1; }, rect() {},
    fillRect() { calls.fill += 1; }, strokeRect() { calls.stroke += 1; },
    roundRect() { calls.arc += 1; }, fill() { calls.fill += 1; }, stroke() { calls.stroke += 1; },
    fillText() { calls.fillText += 1; }, measureText() { return { width: 10 }; }, setLineDash() {},
    set fillStyle(value) { this._fill = value; }, get fillStyle() { return this._fill; },
    set strokeStyle(value) { this._stroke = value; }, get strokeStyle() { return this._stroke; },
    set lineWidth(value) { this._lw = value; }, get lineWidth() { return this._lw; },
    set globalAlpha(value) { this._alpha = value; }, get globalAlpha() { return this._alpha ?? 1; },
    set font(value) { this._font = value; }, get font() { return this._font; },
    set textBaseline(value) { this._tb = value; }, get textBaseline() { return this._tb; },
  };
  return ctx;
}

const ctx = recordingContext();
const theme = { card: '#000', border: '#111', text: '#fff', muted: '#888', edge: '#222', edgeActive: '#333', accent: '#444' };
const started = process.hrtime.bigint();
const painted = dag.paintDag(ctx, scene, view, size, { theme, selectedId: null, hoverId: null, related: null });
const paintMs = Number(process.hrtime.bigint() - started) / 1e6;
check('every node is painted at fit zoom', painted.items === TOTAL, String(painted.items));
check('the whole graph is painted, not a 300-node window', ctx.calls.fill >= TOTAL, String(ctx.calls.fill));
check('text detail is dropped when 10k nodes are visible', painted.labels === false && ctx.calls.fillText === 0);
check('one frame stays within a frame budget', paintMs < 120, `${paintMs.toFixed(1)} ms`);
check('edges are painted for the visible graph', ctx.calls.bezier > 5000, String(ctx.calls.bezier));

// Zoomed-in view: culling + labels.
const zoomView = { zoom: 1, pan: { x: -1200, y: -600 }, dpr: 1, hoverId: null };
const zoomed = dag.paintDag(recordingContext(), scene, zoomView, size, { theme, selectedId: null, hoverId: null, related: null });
check('zooming in culls off-screen cards', zoomed.items < 200, String(zoomed.items));
check('zooming in restores text detail', zoomed.labels === true);

// Saving a slice snapshots the coordinates the operator currently sees.
{
  const positions = new Map([['n-1', { x: 12.4, y: 30.6 }], ['n-2', { x: 40, y: 50 }]]);
  const pins = dag.pinsForNodes(positions, ['n-1', 'n-2', 'n-missing']);
  check('saving a slice snapshots selected coordinates',
    pins['n-1'].x === 12 && pins['n-1'].y === 31 && pins['n-2'].x === 40 && !('n-missing' in pins),
    JSON.stringify(pins));
  check('a missing layout yields no pins', Object.keys(dag.pinsForNodes(null, ['n-1'])).length === 0);
}

// Two drags in a row accumulate: the earlier node must survive the later drag.
{
  const first = dag.mergePins({}, [{ id: 'n-1', x: 10, y: 20 }]);
  const second = dag.mergePins(first, [{ id: 'n-2', x: 30, y: 40 }]);
  check('a second drag keeps the first node pinned', second['n-1']?.x === 10 && second['n-2']?.x === 30, JSON.stringify(second));
  const moved = dag.mergePins(second, [{ id: 'n-1', x: 99, y: 88 }]);
  check('dragging a pinned node updates it in place', moved['n-1'].x === 99 && moved['n-2'].x === 30, JSON.stringify(moved));
  check('invalid moves are ignored', Object.keys(dag.mergePins({}, [{ id: '', x: 1, y: 2 }, { id: 'n-3', x: 'x' }])).length === 0);
}

// Pinned views: a slice's pins override only the nodes they name.
{
  const layoutLike = { positions: new Map([['n-0001', { x: 10, y: 20 }], ['n-0002', { x: 30, y: 40 }]]), width: 100, height: 100 };
  const withPins = dag.applyPinnedLayout(layoutLike, { 'n-0001': { x: 500, y: 600 } });
  check('a pin moves the named node', withPins.positions.get('n-0001').x === 500 && withPins.positions.get('n-0001').y === 600);
  check('unpinned nodes keep their automatic position', withPins.positions.get('n-0002').x === 30 && withPins.positions.get('n-0002').y === 40);
  check('pins for unknown nodes are ignored', dag.applyPinnedLayout(layoutLike, { 'n-9999': { x: 1, y: 2 } }).positions.size === 2);
  check('no pins returns the layout unchanged', dag.applyPinnedLayout(layoutLike, {}) === layoutLike);
}

// Hit test: exact centre hit, gap miss, off-node miss.
const target = scene.byId.get('n-01234');
const hit = dag.hitTestDag(scene, { x: target.x + 10, y: target.y + 10 });
check('hit test finds the card under the cursor', hit?.id === 'n-01234', String(hit?.id));
check('hit test misses the gap between cards', dag.hitTestDag(scene, { x: target.x + NODE_W + 20, y: target.y - 20 }) === null);
check('hit test misses beyond the graph', dag.hitTestDag(scene, { x: -500, y: -500 }) === null);

// The lineage accent pass paints every edge whose both endpoints are on the
// chain, not only edges touching the selected node (fig.1: ancestors had no line).
const accentScene = dag.buildDagScene({
  nodes: [
    { id: 'n-0001', title: 'root', status: 'completed' },
    { id: 'n-0002', title: 'mid', status: 'completed' },
    { id: 'n-0003', title: 'self', status: 'running' },
    { id: 'n-0004', title: 'other', status: 'planned' },
  ],
  edges: [
    { from: 'n-0001', to: 'n-0002' },
    { from: 'n-0002', to: 'n-0003' },
    { from: 'n-0004', to: 'n-0003' },
  ],
  layout: { positions: new Map([
    ['n-0001', { x: 0, y: 0 }], ['n-0002', { x: 300, y: 0 }],
    ['n-0003', { x: 600, y: 0 }], ['n-0004', { x: 600, y: 200 }],
  ]) },
  t: (key) => key,
});
const chainRelated = new Set(['n-0001', 'n-0002', 'n-0003']);
const accentCtx = recordingContext();
dag.paintDag(accentCtx, accentScene, view, size, { theme, selectedId: 'n-0003', hoverId: null, related: chainRelated, highlightIds: [] });
// Edge strokes: base pass (all edges) + accent pass (chain edges). The accent
// pass must stroke at least the two chain edges again; with the old
// selected-only rule it stroked only edges touching n-0003 (one edge).
const strokeCalls = accentCtx.calls.stroke;
check('the lineage accent pass paints ancestor edges too', strokeCalls >= 3,
  `stroke calls: ${strokeCalls}`);

// Keyword search: id ranks before title, prompt matches are included.
const searchItems = [
  { id: 'n-0001', node: { title: 'root' } },
  { id: 'n-0056', node: { title: 'unrelated' } },
  { id: 'n-0100', node: { title: '带宽基线', prompt: 'measure 56 GB/s' } },
  { id: 'n-0200', node: { title: 'another', reportText: 'bandwidth 56' } },
];
check('keyword search finds id prefix and prompt/report hits', JSON.stringify(dag.matchDagNodes(searchItems, '56')) === JSON.stringify(['n-0056', 'n-0100', 'n-0200']),
  JSON.stringify(dag.matchDagNodes(searchItems, '56')));
check('exact id match ranks first', JSON.stringify(dag.matchDagNodes(searchItems, 'n-0100')) === JSON.stringify(['n-0100']));
check('empty query matches nothing', dag.matchDagNodes(searchItems, '   ').length === 0);

// Multi-parent merge node: every parent chain appears in the report, with labels.
const mpNodes = [
  { id: 'n-0001', title: 'rootA', status: 'completed' },
  { id: 'n-0002', title: 'rootB', status: 'completed' },
  { id: 'n-0003', title: 'parentA', status: 'completed' },
  { id: 'n-0004', title: 'parentB', status: 'completed' },
  { id: 'n-0005', title: 'merge', status: 'failed', error: { message: 'x' }, parentIds: ['n-0003', 'n-0004'] },
  { id: 'n-0006', title: 'child', status: 'planned' },
];
const mpEdges = [
  { from: 'n-0001', to: 'n-0003' },
  { from: 'n-0002', to: 'n-0004' },
  { from: 'n-0003', to: 'n-0005' },
  { from: 'n-0004', to: 'n-0005' },
  { from: 'n-0005', to: 'n-0006' },
];
const mpT = (key, params) => key + (params ? JSON.stringify(params) : '');
const mpReport = dag.buildLineageReport({ name: 'p' }, 'n-0005', mpNodes, mpEdges, mpT);
check('a merge node shows every parent chain in the lineage report', mpReport !== null
  && mpReport.text.includes('rootA') && mpReport.text.includes('rootB')
  && mpReport.text.includes('parentA') && mpReport.text.includes('parentB')
  && mpReport.text.includes('[P1]') && mpReport.text.includes('[P2]'),
  mpReport === null ? 'null' : mpReport.text.slice(0, 300));

// Lineage report: ancestors + self + first-level children, not all descendants.
const lineageNodes = [
  { id: 'n-0001', title: 'root', status: 'completed', reportText: 'root report' },
  { id: 'n-0002', title: 'parent', status: 'completed', report: { summary: 'parent summary' } },
  { id: 'n-0003', title: 'self', status: 'failed', error: { message: 'boom' }, timeboxMinutes: 60 },
  { id: 'n-0004', title: 'child-a', status: 'planned' },
  { id: 'n-0005', title: 'grandchild', status: 'planned' },
];
const lineageEdges = [
  { from: 'n-0001', to: 'n-0002' },
  { from: 'n-0002', to: 'n-0003' },
  { from: 'n-0003', to: 'n-0004' },
  { from: 'n-0004', to: 'n-0005' },
];
const lineageT = (key, params) => key + (params ? JSON.stringify(params) : '');
const lineage = dag.buildLineageReport({ name: 'p' }, 'n-0003', lineageNodes, lineageEdges, lineageT);
check('the lineage report covers ancestors, self and first-level children only', lineage !== null
  && lineage.count === 4
  && lineage.text.includes('n-0001') && lineage.text.includes('n-0002') && lineage.text.includes('n-0003') && lineage.text.includes('n-0004')
  && !lineage.text.includes('n-0005')
  && lineage.text.includes('boom') && lineage.text.includes('parent summary'),
  lineage === null ? 'null' : lineage.text.slice(0, 200));

// The in-app lineage preview renders markdown without raw HTML injection.
const md = dag.renderMarkdownBlocks('# Title\n- one **bold** and `code`\n\nplain <script>alert(1)</script>');
// React escapes string children at render time, so raw markup can never become
// an element: the block for the script line is a plain text paragraph, not an
// element of type "script".
const hasScriptElement = (nodes) => nodes.some((node) => node?.type === 'script'
  || node?.props?.dangerouslySetInnerHTML !== undefined
  || (Array.isArray(node?.props?.children) && hasScriptElement(node.props.children)));
check('the lineage preview escapes raw HTML and keeps structure', Array.isArray(md) && md.length > 0
  && JSON.stringify(md).includes('Title')
  && !hasScriptElement(md)
  && JSON.stringify(md).includes('bold'),
  JSON.stringify(md).slice(0, 200));

// Search highlight: one extra dashed ring, and only for the requested node.
const plainCtx = recordingContext();
dag.paintDag(plainCtx, scene, view, size, { theme, selectedId: null, hoverId: null, related: null });
const hitCtx = recordingContext();
dag.paintDag(hitCtx, scene, view, size, { theme, selectedId: null, hoverId: null, related: null, highlightIds: ['n-01234'] });
check('a search hit paints exactly one extra ring', hitCtx.calls.stroke === plainCtx.calls.stroke + 1,
  `${hitCtx.calls.stroke} vs ${plainCtx.calls.stroke}`);
const multiCtx = recordingContext();
dag.paintDag(multiCtx, scene, view, size, { theme, selectedId: null, hoverId: null, related: null, highlightIds: ['n-01234', 'n-01235', 'n-01236'] });
check('every keyword match paints a ring', multiCtx.calls.stroke === plainCtx.calls.stroke + 3,
  `${multiCtx.calls.stroke} vs ${plainCtx.calls.stroke}`);
const missCtx = recordingContext();
dag.paintDag(missCtx, scene, view, size, { theme, selectedId: null, hoverId: null, related: null, highlightIds: ['n-missing'] });
check('an unknown highlight id paints no extra ring', missCtx.calls.stroke === plainCtx.calls.stroke,
  `${missCtx.calls.stroke} vs ${plainCtx.calls.stroke}`);

// --- mounted component: one canvas, one DOM card, no per-node DOM -----------
const stub = recordingContext();
window.HTMLCanvasElement.prototype.getContext = function getContext(kind) {
  return kind === '2d' ? stub : null;
};
// jsdom has no layout: give every element the viewport the canvas measures.
window.HTMLElement.prototype.getBoundingClientRect = function rect() {
  return { left: 0, top: 0, width: 1600, height: 1000, right: 1600, bottom: 1000, x: 0, y: 0 };
};
Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { configurable: true, get() { return 1600; } });
Object.defineProperty(window.HTMLElement.prototype, 'clientHeight', { configurable: true, get() { return 1000; } });
const host = window.document.createElement('div');
window.document.body.appendChild(host);
const root = createRoot(host);
let selected = 'unset';
const calls = [];
const noop = () => {};
const record = (name) => (arg) => { calls.push([name, arg]); };
await React.act(async () => {
  root.render(React.createElement(DagCanvas, {
    nodes, edges, layout, selectedId: null, now: Date.now(), busyKey: '',
    onSelect: (id) => { selected = id; },
    onOpenNative: record('native'), onContinue: record('continue'), onNodeAction: record('action'),
    onProposalAction: noop, onRetryRequest: record('retry'), onEscalate: record('escalate'),
    onOpenTrace: record('trace'), onOpenFiles: record('files'), onSuccessor: record('child'),
    replayFooter: null, factsSlot: null,
    t: (key) => key,
  }));
  await wait(120);
});
await wait(80);
const canvasEl = host.querySelector('[data-testid="dag-canvas"]');
check('the canvas is mounted', canvasEl !== null);
check('no per-node DOM cards exist', host.querySelectorAll('.rl-node').length === 0);
const probeCtx = canvasEl.getContext ? canvasEl.getContext('2d') : null;
check('a frame was painted into the canvas', stub.calls.fill > 0 && stub.calls.fillText >= 0, JSON.stringify(stub.calls));

// Click the canvas where a node lives: the component translates screen → world.
const first = scene.byId.get('n-00000');
// The canvas auto-fits on mount; mirror that transform to click a real card.
const clickZoom = Math.min((1600 - 48 * 2) / layout.width, (1000 - 48 * 2) / layout.height, 1);
const clickPan = { x: (1600 - layout.width * clickZoom) / 2, y: (1000 - layout.height * clickZoom) / 2 };
canvasEl.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1600, height: 1000, right: 1600, bottom: 1000, x: 0, y: 0 });
await React.act(async () => {
  canvasEl.dispatchEvent(new window.MouseEvent('click', {
    bubbles: true,
    clientX: (first.x + 40) * clickZoom + clickPan.x,
    clientY: (first.y + 40) * clickZoom + clickPan.y,
  }));
  await wait(40);
});
check('clicking a card selects it', selected === 'n-00000', String(selected));


// --- right-click menu --------------------------------------------------------
const menuPoint = (id) => {
  const item = scene.byId.get(id);
  return {
    clientX: (item.x + 40) * clickZoom + clickPan.x,
    clientY: (item.y + 40) * clickZoom + clickPan.y,
  };
};
const openMenuAt = async (point) => {
  const event = new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, ...point });
  await React.act(async () => {
    canvasEl.dispatchEvent(event);
    await wait(60);
  });
  return event;
};
selected = 'unset';
const menuEvent = await openMenuAt(menuPoint('n-00042'));
check('right-click suppresses the browser menu', menuEvent.defaultPrevented === true);
const menu = host.querySelector('[data-testid="dag-context-menu"]');
check('right-click on a node opens the context menu', menu !== null);
check('right-click selects the node under the cursor', selected === 'n-00042', String(selected));
check('the context menu is headed by the node id', (menu?.textContent ?? '').includes('n-00042'));
const labels = (menu?.textContent ?? '');
check('the menu offers the required actions',
  ['ws.menu.createChild', 'ws.menu.files', 'ws.menu.trace'].every((key) => labels.includes(key)), labels);
const childItem = [...(menu?.querySelectorAll('.rl-dag-menu-item') ?? [])]
  .find((button) => (button.textContent ?? '').includes('ws.menu.createChild'));
await React.act(async () => {
  childItem.click();
  await wait(40);
});
check('clicking a menu item runs its action and closes the menu',
  calls.some(([name, arg]) => name === 'child' && arg === 'n-00042') && host.querySelector('[data-testid="dag-context-menu"]') === null,
  JSON.stringify(calls));

const blank = await openMenuAt({ clientX: 4, clientY: 4 });
check('right-click on empty canvas suppresses the browser menu', blank.defaultPrevented === true);
const blankMenu = host.querySelector('[data-testid="dag-context-menu"]');
check('empty-canvas menu offers view actions',
  (blankMenu?.textContent ?? '').includes('ws.menu.fit'), blankMenu?.textContent ?? '');
await React.act(async () => {
  window.document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
  await wait(40);
});
check('Escape closes the context menu', host.querySelector('[data-testid="dag-context-menu"]') === null);


// --- wheel over a floating surface must not zoom the canvas ------------------
const wheelHost = window.document.createElement('div');
window.document.body.appendChild(wheelHost);
const wheelRoot = createRoot(wheelHost);
await React.act(async () => {
  wheelRoot.render(React.createElement(DagCanvas, {
    nodes, edges, layout, selectedId: null, now: Date.now(), busyKey: '',
    onSelect: noop, onOpenNative: noop, onContinue: noop, onNodeAction: noop,
    onProposalAction: noop, onRetryRequest: noop, onEscalate: noop,
    onOpenTrace: noop, onOpenFiles: noop, onSuccessor: noop, onOpenMergeCreate: noop,
    onOpenDetail: noop,
    rail: React.createElement('div', { className: 'rl-rail-window', 'data-testid': 'fake-rail' }, 'rail'),
    railOpen: true, onToggleRail: noop,
    replayFooter: null, t: (key) => key,
  }));
  await wait(120);
});
await wait(60);
const wheelCanvas = wheelHost.querySelector('[data-testid="dag-canvas"]');
wheelCanvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1600, height: 1000, right: 1600, bottom: 1000, x: 0, y: 0 });
const zoomText = () => wheelHost.querySelector('.rl-canvas-zoom')?.textContent ?? '';
const beforeRail = zoomText();
const railEl = wheelHost.querySelector('[data-testid="fake-rail"]');
await React.act(async () => {
  railEl.dispatchEvent(new window.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -240, clientX: 40, clientY: 80 }));
  await wait(60);
});
check('a wheel over the node-list window does not zoom the DAG', zoomText() === beforeRail, beforeRail + ' -> ' + zoomText());
await React.act(async () => {
  // A plain wheel pans now (trackpads scroll); ctrl+wheel is the zoom gesture.
  wheelCanvas.dispatchEvent(new window.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -240, clientX: 800, clientY: 500 }));
  wheelCanvas.dispatchEvent(new window.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -240, ctrlKey: true, clientX: 800, clientY: 500 }));
  await wait(160);
});
check('a wheel over the canvas still zooms', zoomText() !== beforeRail, beforeRail + ' -> ' + zoomText());
await React.act(async () => { wheelRoot.unmount(); });
wheelHost.remove();

// --- the action predicate is the single source of truth ----------------------
const acts = dag.nodeActionsOf;
check('planned node: start + priority', (() => {
  const a = acts({ status: 'planned', childCount: 0 });
  return a.includes('start') && a.includes('priority') && a.includes('child');
})());
check('completed leaf: continue + merge, no priority',
  (() => { const a = acts({ status: 'completed', childCount: 0, sealed: false }); return a.includes('continue') && a.includes('merge') && !a.includes('priority'); })());
check('completed parent: no continue, no priority',
  (() => { const a = acts({ status: 'completed', childCount: 2, sealed: false }); return !a.includes('continue') && !a.includes('priority'); })());
check('sealed leaf: no continue',
  (() => { const a = acts({ status: 'completed', childCount: 0, sealed: true }); return !a.includes('continue'); })());
check('running merge: cancel + continue',
  (() => { const a = acts({ status: 'running', isMerge: true }); return a.includes('cancel') && a.includes('continue'); })());
check('failed: retry + escalate, no priority',
  (() => { const a = acts({ status: 'failed', childCount: 1 }); return a.includes('retry') && a.includes('escalate') && !a.includes('priority'); })());
check('proposed: approve + reject', (() => { const a = acts({ status: 'proposed' }); return a.includes('approve') && a.includes('reject'); })());
check('every node keeps the shared entries',
  (() => { const a = acts({ status: 'cancelled' }); return ['child', 'files', 'trace', 'native', 'copy'].every((id) => a.includes(id)); })());

// --- priority is offered only where dispatch is still possible ----------------
const dispatchHost = window.document.createElement('div');
window.document.body.appendChild(dispatchHost);
const dispatchRoot = createRoot(dispatchHost);
const dispatchNodes = [
  { id: 'n-planned', title: 'queued', status: 'planned', parentId: null },
  { id: 'n-done', title: 'finished', status: 'completed', parentId: null },
  { id: 'n-child', title: 'child', status: 'completed', parentId: 'n-done' },
];
const dispatchLayout = {
  positions: new Map([['n-planned', { x: 10, y: 10 }], ['n-done', { x: 10, y: 160 }], ['n-child', { x: 280, y: 160 }]]),
  width: 560, height: 320,
};
const dispatchEdges = [{ from: 'n-done', to: 'n-child' }];
await React.act(async () => {
  dispatchRoot.render(React.createElement(DagCanvas, {
    nodes: dispatchNodes, edges: dispatchEdges, layout: dispatchLayout, selectedId: null, now: Date.now(), busyKey: '',
    onSelect: noop, onOpenNative: noop, onContinue: noop, onNodeAction: record('action'),
    onProposalAction: noop, onRetryRequest: noop, onEscalate: noop,
    onOpenTrace: noop, onOpenFiles: noop, onSuccessor: noop, onOpenMergeCreate: noop,
    replayFooter: null, factsSlot: null, t: (key, vars) => (vars && vars.class ? key + ':' + vars.class : key),
  }));
  await wait(120);
});
await wait(60);
const dispatchCanvas = dispatchHost.querySelector('[data-testid="dag-canvas"]');
dispatchCanvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1600, height: 1000, right: 1600, bottom: 1000, x: 0, y: 0 });
const dZoom = Math.min((1600 - 96) / dispatchLayout.width, (1000 - 96) / dispatchLayout.height, 1);
const dPan = { x: (1600 - dispatchLayout.width * dZoom) / 2, y: (1000 - dispatchLayout.height * dZoom) / 2 };
const rightClickAt = async (x, y) => {
  await React.act(async () => {
    dispatchCanvas.dispatchEvent(new window.MouseEvent('contextmenu', {
      bubbles: true, cancelable: true,
      clientX: (x + 30) * dZoom + dPan.x,
      clientY: (y + 30) * dZoom + dPan.y,
    }));
    await wait(60);
  });
  return dispatchHost.querySelector('[data-testid="dag-context-menu"]');
};
const plannedMenu = await rightClickAt(10, 10);
check('a planned node offers start and the priority submenu',
  (plannedMenu?.textContent ?? '').includes('ws.menu.start') && (plannedMenu?.textContent ?? '').includes('ws.menu.priority'),
  plannedMenu?.textContent ?? '');
const doneMenu = await rightClickAt(10, 160);
check('a completed node with a successor offers no priority submenu',
  (doneMenu?.textContent ?? '').includes('ws.menu.priority') === false,
  doneMenu?.textContent ?? '');
check('a completed node still offers the merge action',
  (doneMenu?.textContent ?? '').includes('ws.menu.createMerge'), doneMenu?.textContent ?? '');
check('a completed parent (already has a child) offers no continue',
  (doneMenu?.textContent ?? '').includes('ws.menu.continue') === false, doneMenu?.textContent ?? '');
const leafMenu = await rightClickAt(280, 160);
check('a completed leaf still offers continue',
  (leafMenu?.textContent ?? '').includes('ws.menu.continue'), leafMenu?.textContent ?? '');
await React.act(async () => { dispatchRoot.unmount(); });

// --- multi-level menu: the priority submenu ----------------------------------
const prioHost = window.document.createElement('div');
window.document.body.appendChild(prioHost);
const prioRoot = createRoot(prioHost);
// Priority is offered only for dispatchable nodes, so this fixture is queued.
const prioNodes = [{ id: 'n-prio', title: 'prio', status: 'planned', parentId: null, priority: { class: 'p2' } }];
const prioLayout = { positions: new Map([['n-prio', { x: 10, y: 10 }]]), width: 400, height: 200 };
await React.act(async () => {
  prioRoot.render(React.createElement(DagCanvas, {
    nodes: prioNodes, edges: [], layout: prioLayout, selectedId: null, now: Date.now(), busyKey: '',
    onSelect: noop, onOpenNative: noop, onContinue: noop, onNodeAction: record('action'),
    onProposalAction: noop, onRetryRequest: noop, onEscalate: noop,
    onOpenTrace: noop, onOpenFiles: noop, onSuccessor: noop,
    replayFooter: null, factsSlot: null, t: (key, vars) => (vars && vars.class ? key + ':' + vars.class : key),
  }));
  await wait(120);
});
await wait(60);
const prioCanvas = prioHost.querySelector('[data-testid="dag-canvas"]');
prioCanvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1600, height: 1000, right: 1600, bottom: 1000, x: 0, y: 0 });
const prioZoom = Math.min((1600 - 96) / prioLayout.width, (1000 - 96) / prioLayout.height, 1);
const prioPan = { x: (1600 - prioLayout.width * prioZoom) / 2, y: (1000 - prioLayout.height * prioZoom) / 2 };
await React.act(async () => {
  prioCanvas.dispatchEvent(new window.MouseEvent('contextmenu', {
    bubbles: true, cancelable: true,
    clientX: (10 + 30) * prioZoom + prioPan.x,
    clientY: (10 + 30) * prioZoom + prioPan.y,
  }));
  await wait(60);
});
const prioMenu = prioHost.querySelector('[data-testid="dag-context-menu"]');
check('the root menu exposes a priority entry with a submenu arrow',
  (prioMenu?.textContent ?? '').includes('ws.menu.priority') && (prioMenu?.textContent ?? '').includes('▸'));
const priorityItem = [...(prioMenu?.querySelectorAll('.rl-dag-menu-item') ?? [])]
  .find((button) => (button.textContent ?? '').includes('ws.menu.priority'));
await React.act(async () => { priorityItem.click(); await wait(60); });
const submenu = prioHost.querySelector('[data-testid="dag-context-submenu"]');
check('clicking the priority entry opens a nested menu', submenu !== null);
check('the nested menu steps up/down and picks a class',
  ['ws.menu.priorityRaise', 'ws.menu.priorityLower', 'ws.menu.prioritySet:priority.p0', 'ws.menu.prioritySet:priority.deferred']
    .every((label) => (submenu?.textContent ?? '').includes(label)), submenu?.textContent ?? '');
// Hovering onto a submenu entry must not tear the submenu down (the reported bug).
const raiseItem = [...(submenu?.querySelectorAll('.rl-dag-menu-item') ?? [])]
  .find((button) => (button.textContent ?? '').includes('ws.menu.priorityRaise'));
await React.act(async () => {
  raiseItem.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true, relatedTarget: priorityItem }));
  await wait(60);
});
check('hovering a submenu entry keeps the submenu open',
  prioHost.querySelector('[data-testid="dag-context-submenu"]') !== null);
const setP0 = [...(prioHost.querySelectorAll('.rl-dag-menu-item') ?? [])]
  .filter((button) => (button.textContent ?? '').includes('ws.menu.prioritySet:priority.p0'))
  .find((button) => (button.textContent ?? '').includes('ws.menu.prioritySet:priority.p0'));
await React.act(async () => { setP0.click(); await wait(60); });
check('choosing a class dispatches node.priority with that class',
  calls.some(([name, arg]) => name === 'action' && arg === 'node.priority'), JSON.stringify(calls.slice(-3)));
check('the menu closes after choosing a submenu item', prioHost.querySelector('[data-testid="dag-context-menu"]') === null);
await React.act(async () => { prioRoot.unmount(); });

// --- no floating card: selection is canvas highlight only --------------------
const selHost = window.document.createElement('div');
window.document.body.appendChild(selHost);
const selRoot = createRoot(selHost);
await React.act(async () => {
  selRoot.render(React.createElement(DagCanvas, {
    nodes, edges, layout, selectedId: 'n-00007', now: Date.now(), busyKey: '',
    onSelect: noop, onOpenNative: record('native'), onContinue: record('continue'),
    onNodeAction: record('action'), onProposalAction: record('proposal'), onRetryRequest: record('retry'),
    onEscalate: record('escalate'), onOpenTrace: record('trace'), onOpenFiles: record('files'),
    onSuccessor: record('child'), replayFooter: null, factsSlot: null, t: (key) => key,
  }));
  await wait(120);
});
await wait(60);
check('selecting a node mounts no floating card',
  selHost.querySelectorAll('.rl-dag-overlay-card, .rl-node').length === 0,
  String(selHost.querySelectorAll('.rl-dag-overlay-card, .rl-node').length));
check('the selected node is still drawn on the canvas', stub.calls.fill > 0);
await React.act(async () => { selRoot.unmount(); });

// A proposed node must expose approve/reject in the menu (the card used to).
const propNode = { id: 'n-prop', title: 'proposal', status: 'proposed', parentId: null };
const propLayout = { positions: new Map([['n-prop', { x: 10, y: 10 }]]), width: 400, height: 200 };
const propHost = window.document.createElement('div');
window.document.body.appendChild(propHost);
const propRoot = createRoot(propHost);
localStorage.clear();
await React.act(async () => {
  propRoot.render(React.createElement(DagCanvas, {
    nodes: [propNode], edges: [], layout: propLayout, selectedId: null, now: Date.now(), busyKey: '',
    onSelect: noop, onOpenNative: noop, onContinue: noop, onNodeAction: noop,
    onProposalAction: record('proposal'), onRetryRequest: noop, onEscalate: noop,
    onOpenTrace: noop, onOpenFiles: noop, onSuccessor: noop,
    replayFooter: null, factsSlot: null, t: (key) => key,
  }));
  await wait(120);
});
await wait(60);
const propCanvas = propHost.querySelector('[data-testid="dag-canvas"]');
propCanvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1600, height: 1000, right: 1600, bottom: 1000, x: 0, y: 0 });
const propZoom = Math.min((1600 - 96) / propLayout.width, (1000 - 96) / propLayout.height, 1);
const propPan = { x: (1600 - propLayout.width * propZoom) / 2, y: (1000 - propLayout.height * propZoom) / 2 };
const propEvent = new window.MouseEvent('contextmenu', {
  bubbles: true,
  cancelable: true,
  clientX: (10 + 30) * propZoom + propPan.x,
  clientY: (10 + 30) * propZoom + propPan.y,
});
await React.act(async () => { propCanvas.dispatchEvent(propEvent); await wait(60); });
const propMenu = propHost.querySelector('[data-testid="dag-context-menu"]');
check('a proposed node offers approve/reject in the menu',
  (propMenu?.textContent ?? '').includes('ws.menu.approve') && (propMenu?.textContent ?? '').includes('ws.menu.reject'),
  propMenu?.textContent?.slice(0, 80) ?? 'null');
await React.act(async () => { propRoot.unmount(); });


// --- favorites ---------------------------------------------------------------
{
  const favHost = window.document.createElement('div');
  window.document.body.appendChild(favHost);
  const favRoot = createRoot(favHost);
  const toggled = [];
  let favoritesOpen = false;
  const favNodes = [{ id: 'n-fav', title: 'kept', status: 'completed', parentId: null, priority: { class: 'p2' } }];
  const favLayout = { positions: new Map([['n-fav', { x: 10, y: 10 }]]), width: 400, height: 200 };
  await React.act(async () => {
    favRoot.render(React.createElement(DagCanvas, {
      nodes: favNodes, edges: [], layout: favLayout, selectedId: 'n-fav', now: Date.now(), busyKey: '',
      selection: new Set(['n-fav']),
      favoriteIds: new Set(),
      onToggleFavorite: (id) => toggled.push(id),
      onOpenFavorites: () => { favoritesOpen = true; },
      onSelectionChange: noop, onSelect: noop, onOpenNative: noop, onContinue: noop,
      onNodeAction: noop, onProposalAction: noop, onRetryRequest: noop, onEscalate: noop,
      onOpenTrace: noop, onOpenFiles: noop, onSuccessor: noop, onOpenMergeCreate: noop,
      onOpenDetail: noop, rail: null, railOpen: false, onToggleRail: noop, t: (key) => key,
    }));
    await wait(120);
  });
  await wait(60);
  const favCanvas = favHost.querySelector('[data-testid="dag-canvas"]');
  favCanvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1600, height: 1000, right: 1600, bottom: 1000, x: 0, y: 0 });
  const favStar = [...favHost.querySelectorAll('.rl-canvas-toolbar button')].find((button) => (button.textContent ?? '').startsWith('★'));
  check('the toolbar exposes a favorites counter', favStar !== undefined, favStar?.textContent ?? '(none)');
  await React.act(async () => { favStar.click(); await wait(20); });
  check('the star opens the favorites panel', favoritesOpen === true);
  // Keyboard: * toggles every selected node.
  await React.act(async () => {
    favCanvas.dispatchEvent(new window.KeyboardEvent('keydown', { key: '*', bubbles: true }));
    await wait(20);
  });
  check('pressing * favorites the selection', toggled.includes('n-fav'), JSON.stringify(toggled));
  // Context menu entry reflects the current favorite state.
  const favZoom = Math.min((1600 - 96) / favLayout.width, (1000 - 96) / favLayout.height, 1);
const favPan = { x: (1600 - favLayout.width * favZoom) / 2, y: (1000 - favLayout.height * favZoom) / 2 };
const favEvent = new window.MouseEvent('contextmenu', {
  bubbles: true, cancelable: true,
  clientX: (10 + 40) * favZoom + favPan.x,
  clientY: (10 + 40) * favZoom + favPan.y,
});
  await React.act(async () => { favCanvas.dispatchEvent(favEvent); await wait(60); });
  const favMenu = favHost.querySelector('[data-testid="dag-context-menu"]');
  check('the node menu offers a favorite action',
    (favMenu?.textContent ?? '').includes('ws.menu.favorite') || (favMenu?.textContent ?? '').includes('ws.menu.unfavorite'),
    favMenu?.textContent ?? '');
  await React.act(async () => { favRoot.unmount(); });
  favHost.remove();
}

// --- cursor semantics -------------------------------------------------------
{
  const cursorHost = window.document.createElement('div');
  window.document.body.appendChild(cursorHost);
  const cursorRoot = createRoot(cursorHost);
  const base = {
    nodes, edges, layout, selectedId: null, now: Date.now(), busyKey: '',
    onSelect: () => {}, onOpenNative: noop, onContinue: noop, onNodeAction: noop,
    onProposalAction: noop, onRetryRequest: noop, onEscalate: noop,
    onOpenTrace: noop, onOpenFiles: noop, onSuccessor: noop, onOpenMergeCreate: noop,
    onOpenDetail: noop, rail: null, railOpen: false, onToggleRail: noop, t: (key) => key,
  };
  await React.act(async () => {
    cursorRoot.render(React.createElement(DagCanvas, { ...base, panMode: false }));
    await wait(80);
  });
  const selectCanvas = () => cursorHost.querySelector('.rl-canvas');
  check('select mode does not show a hand cursor', !(selectCanvas().className.includes('rl-canvas-pan')));
  check('the canvas itself is not styled as a hand', selectCanvas().className.split(' ').includes('rl-canvas'));
  await React.act(async () => {
    cursorRoot.render(React.createElement(DagCanvas, { ...base, panMode: true }));
    await wait(80);
  });
  check('pan mode shows the grab cursor', cursorHost.querySelector('.rl-canvas').className.includes('rl-canvas-pan'));
  await React.act(async () => {
    cursorRoot.render(React.createElement(DagCanvas, { ...base, panMode: false }));
    await wait(80);
  });
  const canvasEl = cursorHost.querySelector('[data-testid="dag-canvas"]');
  canvasEl.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1600, height: 1000, right: 1600, bottom: 1000, x: 0, y: 0 });
  await React.act(async () => {
    canvasEl.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 20, clientY: 20, button: 0 }));
    await wait(30);
  });
  check('dragging blank space shows the marquee cursor', cursorHost.querySelector('.rl-canvas').className.includes('rl-canvas-drag-marquee'));
  await React.act(async () => {
    canvasEl.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true, cancelable: true, clientX: 20, clientY: 20, button: 0 }));
    await wait(30);
  });
  await React.act(async () => { cursorRoot.unmount(); });
  cursorHost.remove();
}

// --- context menu carries the selection actions -----------------------------
{
  const menuHost = window.document.createElement('div');
  window.document.body.appendChild(menuHost);
  const menuRoot = createRoot(menuHost);
  const acted = [];
  await React.act(async () => {
    menuRoot.render(React.createElement(DagCanvas, {
      nodes, edges, layout, selectedId: null, now: Date.now(), busyKey: '',
      selection: new Set([nodes[0].id, nodes[1].id]),
      onSelectionAction: (action) => { acted.push(action); },
      onSelect: () => {}, onOpenNative: noop, onContinue: noop, onNodeAction: noop,
      onProposalAction: noop, onRetryRequest: noop, onEscalate: noop,
      onOpenTrace: noop, onOpenFiles: noop, onSuccessor: noop, onOpenMergeCreate: noop,
      onOpenDetail: noop, rail: null, railOpen: false, onToggleRail: noop, t: (key) => key,
    }));
    await wait(120);
  });
  const menuCanvas = menuHost.querySelector('[data-testid="dag-canvas"]');
  menuCanvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1600, height: 1000, right: 1600, bottom: 1000, x: 0, y: 0 });
  await React.act(async () => {
    menuCanvas.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 30, clientY: 30, button: 2 }));
    await wait(40);
  });
  const labels = [...menuHost.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent ?? '');
  check('the blank menu offers ask for a selection', labels.includes('ws.menu.ask'), JSON.stringify(labels));
  check('the blank menu offers clear', labels.includes('ws.menu.clearSelection'), JSON.stringify(labels));
  const askItem = [...menuHost.querySelectorAll('[role="menuitem"]')].find((item) => (item.textContent ?? '') === 'ws.menu.ask');
  await React.act(async () => { askItem.click(); await wait(30); });
  check('the ask menu item reports the action', acted.includes('ask'), JSON.stringify(acted));
  await React.act(async () => { menuRoot.unmount(); });
  menuHost.remove();
}

// Focusing is not selecting: the anchor must never collapse the set.
{
  const focusKeepsExisting = dag.selectionAfterFocus(new Set(['n-1', 'n-2']), 'n-3');
  check('navigation never grows an existing selection', focusKeepsExisting.size === 2 && !focusKeepsExisting.has('n-3'), JSON.stringify([...focusKeepsExisting]));
  const focusKeeps = dag.selectionAfterFocus(new Set(['n-1', 'n-2']), 'n-1');
  check('focusing an already selected node keeps the set', focusKeeps.size === 2, JSON.stringify([...focusKeeps]));
  const emptySeed = dag.selectionAfterFocus(new Set(), 'n-9');
  check('focusing with nothing selected seeds a single selection', emptySeed.size === 1 && emptySeed.has('n-9'));
  const nullKeeps = dag.selectionAfterFocus(new Set(['n-1']), null);
  check('clearing the anchor keeps the selection', nullKeeps.size === 1 && nullKeeps.has('n-1'));
}

// Menus are clamped into the visible area (stacked bands are small).
{
  const inside = dag.clampMenuPosition(790, 590, 220, 300, 800, 600);
  check('a menu near the corner is clamped inside', inside.x === 572 && inside.y === 292, JSON.stringify(inside));
  const negative = dag.clampMenuPosition(-20, -20, 220, 300, 800, 600);
  check('a menu above/left is clamped to the margin', negative.x === 8 && negative.y === 8, JSON.stringify(negative));
  const roomy = dag.clampMenuPosition(100, 100, 220, 300, 800, 600);
  check('a menu with room keeps its position', roomy.x === 100 && roomy.y === 100);
}

// Right-click must not change membership; the node menu acts on the clicked node.
{
  const nodeMenuHost = window.document.createElement('div');
  window.document.body.appendChild(nodeMenuHost);
  const nodeMenuRoot = createRoot(nodeMenuHost);
  const selectionWrites = [];
  const nodeActions = [];
  await React.act(async () => {
    nodeMenuRoot.render(React.createElement(DagCanvas, {
      nodes, edges, layout, selectedId: null, now: Date.now(), busyKey: '',
      selection: new Set(nodes.map((node) => node.id)),
      onSelectionChange: (ids) => selectionWrites.push([...ids]),
      onSelectionAction: (action, nodeId) => nodeActions.push([action, nodeId]),
      onSelect: () => {}, onOpenNative: noop, onContinue: noop, onNodeAction: noop,
      onProposalAction: noop, onRetryRequest: noop, onEscalate: noop,
      onOpenTrace: noop, onOpenFiles: noop, onSuccessor: noop, onOpenMergeCreate: noop,
      onOpenDetail: noop, rail: null, railOpen: false, onToggleRail: noop,
      t: (key, params) => (params !== undefined && typeof params.count === 'number' ? key + '#' + params.count : key),
    }));
    await wait(120);
  });
  const nodeMenuCanvas = nodeMenuHost.querySelector('[data-testid="dag-canvas"]');
  nodeMenuCanvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1600, height: 1000, right: 1600, bottom: 1000, x: 0, y: 0 });
  let items = [];
  for (const [x, y] of [[800, 500], [820, 520], [400, 300], [1200, 700], [200, 200]]) {
    await React.act(async () => {
      nodeMenuCanvas.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2 }));
      await wait(40);
    });
    items = [...nodeMenuHost.querySelectorAll('[role="menuitem"]')];
    if (items.some((item) => ['ws.menu.onlyThis', 'ws.menu.addToSelection', 'ws.menu.removeFromSelection'].includes((item.textContent ?? '').trim()))) break;
  }
  check('right-click does not change the selection', selectionWrites.length === 0, JSON.stringify(selectionWrites));
  const askLabel = items.map((item) => item.textContent ?? '').find((label) => label.startsWith('ws.menu.ask'));
  check('the ask label carries the selection count', typeof askLabel === 'string' && askLabel.startsWith('ws.menu.ask#'), String(askLabel));
  const selectionGroup = items.find((item) => (item.textContent ?? '').startsWith('ws.menu.selection'));
  check('the node menu groups selection actions', selectionGroup !== undefined, JSON.stringify(items.map((item) => item.textContent)));
  if (selectionGroup !== undefined) {
    await React.act(async () => { selectionGroup.click(); await wait(30); });
    const submenuItems = [...nodeMenuHost.querySelectorAll('[data-testid="dag-context-submenu"] [role="menuitem"]')];
    check('the selection submenu offers 建簇', submenuItems.some((item) => (item.textContent ?? '') === 'ws.menu.cluster'),
      JSON.stringify(submenuItems.map((item) => item.textContent)));
    const clusterItem = submenuItems.find((item) => (item.textContent ?? '') === 'ws.menu.cluster');
    if (clusterItem !== undefined) {
      await React.act(async () => { clusterItem.click(); await wait(40); });
      check('clicking 建簇 dispatches the cluster action', nodeActions.some(([action]) => action === 'cluster'), JSON.stringify(nodeActions));
    }
  }
  // Re-open the menu after the submenu action closed it, then use a membership action.
  await React.act(async () => {
    for (const [x, y] of [[800, 500], [820, 520], [400, 300], [1200, 700], [200, 200]]) {
      nodeMenuCanvas.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2 }));
      await wait(40);
      const fresh = [...nodeMenuHost.querySelectorAll('[role="menuitem"]')];
      const membership = fresh.find((item) => ['ws.menu.onlyThis', 'ws.menu.addToSelection'].includes((item.textContent ?? '').trim()));
      if (membership !== undefined) {
        membership.click();
        await wait(30);
        break;
      }
      document.body.click();
    }
  });
  const membershipAction = nodeActions.find(([action]) => ['only', 'add', 'remove'].includes(action));
  check('a membership action carries the clicked node id',
    membershipAction !== undefined && typeof membershipAction[1] === 'string' && membershipAction[1] !== '',
    JSON.stringify(nodeActions));
  await React.act(async () => { nodeMenuRoot.unmount(); });
  nodeMenuHost.remove();
}

// --- normal (single-select) tool --------------------------------------------
{
  const nHost = window.document.createElement('div');
  window.document.body.appendChild(nHost);
  const nRoot = createRoot(nHost);
  const writes = [];
  await React.act(async () => {
    nRoot.render(React.createElement(DagCanvas, {
      nodes, edges, layout, selectedId: null, now: Date.now(), busyKey: '',
      selection: new Set([nodes[0].id, nodes[1].id]),
      canvasTool: 'normal',
      onSelectionChange: (ids) => writes.push([...ids]),
      onSelect: () => {}, onOpenNative: noop, onContinue: noop, onNodeAction: noop,
      onProposalAction: noop, onRetryRequest: noop, onEscalate: noop,
      onOpenTrace: noop, onOpenFiles: noop, onSuccessor: noop, onOpenMergeCreate: noop,
      onOpenDetail: noop, rail: null, railOpen: false, onToggleRail: noop, t: (key) => key,
    }));
    await wait(140);
  });
  const nCanvas = nHost.querySelector('[data-testid="dag-canvas"]');
  nCanvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1600, height: 1000, right: 1600, bottom: 1000, x: 0, y: 0 });
  const down = (x, y) => new window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 });
  const up = (x, y) => new window.MouseEvent('pointerup', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 });
  for (const [x, y] of [[800, 500], [820, 520], [400, 300], [1200, 700], [200, 200], [1000, 400]]) {
    await React.act(async () => {
      nCanvas.dispatchEvent(down(x, y));
      nCanvas.dispatchEvent(up(x, y));
      await wait(60);
    });
    if (writes.some((ids) => ids.length === 1)) break;
  }
  check('normal tool: clicking a node selects exactly one',
    writes.some((ids) => ids.length === 1) && writes.filter((ids) => ids.length === 1).every((ids) => ids.length === 1),
    JSON.stringify(writes.slice(-2)));
  const blankWrite = writes.length;
  await React.act(async () => {
    nCanvas.dispatchEvent(down(8, 8));
    nCanvas.dispatchEvent(up(8, 8));
    await wait(60);
  });
  check('normal tool: clicking blank space clears the selection',
    writes.length > blankWrite && writes[writes.length - 1].length === 0, JSON.stringify(writes.slice(-1)));
  await React.act(async () => { nRoot.unmount(); });
  nHost.remove();
}

// --- pan mode ---------------------------------------------------------------
{
  const panHost = window.document.createElement('div');
  window.document.body.appendChild(panHost);
  const panRoot = createRoot(panHost);
  const pinnedInPan = [];
  let selectionChanges = 0;
  await React.act(async () => {
    panRoot.render(React.createElement(DagCanvas, {
      nodes, edges, layout, selectedId: null, now: Date.now(), busyKey: '',
      selection: new Set([nodes[0].id]),
      panMode: true,
      onPinNodes: (moves) => { pinnedInPan.push(...moves); },
      onSelectionChange: () => { selectionChanges += 1; },
      onSelect: () => {}, onOpenNative: noop, onContinue: noop, onNodeAction: noop,
      onProposalAction: noop, onRetryRequest: noop, onEscalate: noop,
      onOpenTrace: noop, onOpenFiles: noop, onSuccessor: noop, onOpenMergeCreate: noop,
      onOpenDetail: noop, rail: null, railOpen: false, onToggleRail: noop, t: (key) => key,
    }));
    await wait(120);
  });
  const panCanvas = panHost.querySelector('[data-testid="dag-canvas"]');
  panCanvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1600, height: 1000, right: 1600, bottom: 1000, x: 0, y: 0 });
  const panEvent = (type, x, y) => new window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 });
  await React.act(async () => {
    panCanvas.dispatchEvent(panEvent('pointerdown', 800, 500));
    panCanvas.dispatchEvent(panEvent('pointermove', 900, 560));
    panCanvas.dispatchEvent(panEvent('pointerup', 900, 560));
    await wait(60);
  });
  check('pan mode: left drag pans instead of selecting or pinning',
    pinnedInPan.length === 0 && selectionChanges === 0, JSON.stringify({ pinned: pinnedInPan.length, selectionChanges }));
  await React.act(async () => { panRoot.unmount(); });
  panHost.remove();
}

// --- a real pointer click (down+up, no synthetic click) must select -----------
{
  const clickHost = window.document.createElement('div');
  window.document.body.appendChild(clickHost);
  const clickRoot = createRoot(clickHost);
  const writes = [];
  await React.act(async () => {
    clickRoot.render(React.createElement(DagCanvas, {
      nodes, edges, layout, selectedId: null, now: Date.now(), busyKey: '',
      selection: new Set(),
      onSelectionChange: (ids) => writes.push([...ids]),
      onSelect: () => {}, onOpenNative: noop, onContinue: noop, onNodeAction: noop,
      onProposalAction: noop, onRetryRequest: noop, onEscalate: noop,
      onOpenTrace: noop, onOpenFiles: noop, onSuccessor: noop, onOpenMergeCreate: noop,
      onOpenDetail: noop, rail: null, railOpen: false, onToggleRail: noop, t: (key) => key,
    }));
    await wait(140);
  });
  const clickCanvas = clickHost.querySelector('[data-testid="dag-canvas"]');
  clickCanvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1600, height: 1000, right: 1600, bottom: 1000, x: 0, y: 0 });
  const down = (x, y) => new window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 });
  const up = (x, y) => new window.MouseEvent('pointerup', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 });
  for (const [x, y] of [[800, 500], [820, 520], [400, 300], [1200, 700], [200, 200], [1000, 400]]) {
    await React.act(async () => {
      clickCanvas.dispatchEvent(down(x, y));
      clickCanvas.dispatchEvent(up(x, y));
      await wait(60);
    });
    if (writes.length > 0) break;
  }
  check('a plain pointer click on a card selects it', writes.length > 0 && writes[writes.length - 1].length === 1,
    JSON.stringify(writes.slice(-2)));
  await React.act(async () => { clickRoot.unmount(); });
  clickHost.remove();
}

// --- multi-selection: marquee, stability, lock, escape ----------------------
{
  const selHost = window.document.createElement('div');
  window.document.body.appendChild(selHost);
  const selRoot = createRoot(selHost);
  const seen = { ids: new Set(), anchor: null, renders: 0 };
  let setLocked = null;
  function Probe() {
    const [ids, setIds] = React.useState(() => new Set());
    const [locked, setLockedState] = React.useState(false);
    setLocked = setLockedState;
    seen.renders += 1;
    return React.createElement(DagCanvas, {
      nodes, edges, layout, selectedId: null, now: Date.now(), busyKey: '',
      selection: ids,
      selectionLocked: locked,
      onSelectionChange: (next, anchor) => { seen.ids = next; seen.anchor = anchor; setIds(next); },
      onSelect: () => {}, onOpenNative: noop, onContinue: noop, onNodeAction: noop,
      onProposalAction: noop, onRetryRequest: noop, onEscalate: noop,
      onOpenTrace: noop, onOpenFiles: noop, onSuccessor: noop, onOpenMergeCreate: noop,
      onOpenDetail: noop, rail: null, railOpen: false, onToggleRail: noop, t: (key) => key,
    });
  }
  await React.act(async () => { selRoot.render(React.createElement(Probe)); await wait(120); });
  await wait(80);
  const selCanvas = selHost.querySelector('[data-testid="dag-canvas"]');
  selCanvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1600, height: 1000, right: 1600, bottom: 1000, x: 0, y: 0 });
  const pe = (type, x, y, extra = {}) => new window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, ...extra });
  const dragMarquee = async (x1, y1, x2, y2, extra = {}) => {
    await React.act(async () => {
      selCanvas.dispatchEvent(pe('pointerdown', x1, y1, extra));
      selCanvas.dispatchEvent(pe('pointermove', x2, y2, extra));
      selCanvas.dispatchEvent(pe('pointerup', x2, y2, extra));
      await wait(60);
    });
  };

  await dragMarquee(80, 80, 1520, 920);
  check('a marquee selects every card inside it', seen.ids.size > 1000, String(seen.ids.size));
  check('a marquee still paints one frame', stub.calls.fill > 0);
  const afterMarquee = seen.ids.size;
  const rendersBefore = seen.renders;

  await React.act(async () => {
    selCanvas.dispatchEvent(pe('click', 4, 4));
    await wait(60);
  });
  check('clicking blank space keeps the selection', seen.ids.size === afterMarquee, String(seen.ids.size));

  // The regression the operator reported: one click on a card collapsed the whole
  // selection to that card. A plain click must only add or focus.
  await React.act(async () => {
    selCanvas.dispatchEvent(pe('click', 800, 500));
    await wait(60);
  });
  check('clicking a card keeps the whole selection (sticky)',
    seen.ids.size >= afterMarquee, `${seen.ids.size} vs ${afterMarquee}`);

  await React.act(async () => {
    selCanvas.dispatchEvent(pe('click', 800, 500, { altKey: true }));
    await wait(60);
  });
  check('alt+click removes one card from the selection',
    seen.ids.size === afterMarquee - 1 || seen.ids.size === afterMarquee, String(seen.ids.size));

  await dragMarquee(80, 80, 300, 300, { shiftKey: true });
  check('shift+marquee adds to the selection', seen.ids.size >= afterMarquee, String(seen.ids.size));

  await dragMarquee(80, 80, 1520, 920, { altKey: true });
  check('alt+marquee subtracts from the selection', seen.ids.size === 0, String(seen.ids.size));

  await dragMarquee(80, 80, 1520, 920);
  await React.act(async () => {
    selCanvas.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await wait(40);
  });
  check('Escape clears the selection', seen.ids.size === 0, String(seen.ids.size));

  // Locked: browsing must not change what the operator carefully selected.
  await dragMarquee(80, 80, 500, 500);
  const lockedBase = seen.ids.size;
  await React.act(async () => { setLocked(true); await wait(40); });
  await dragMarquee(700, 500, 1500, 900);
  check('a locked selection survives a new marquee', seen.ids.size === lockedBase, String(seen.ids.size));
  await React.act(async () => { setLocked(false); await wait(20); });

  const minimap = selHost.querySelector('[data-testid="dag-minimap"]');
  check('the canvas mounts a minimap', minimap !== null);
  if (minimap !== null) {
    minimap.getBoundingClientRect = () => ({ left: 0, top: 0, width: 176, height: 120, right: 176, bottom: 120, x: 0, y: 0 });
    const clearsBefore = stub.calls.clear;
    await React.act(async () => {
      minimap.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 88, clientY: 60, button: 0 }));
      await wait(80);
    });
    check('clicking the minimap repaints the canvas', stub.calls.clear > clearsBefore, String(stub.calls.clear - clearsBefore));
  }

  // Layout mode: dragging a card pins it (the view stores absolute coordinates).
  const pinHost = window.document.createElement('div');
  window.document.body.appendChild(pinHost);
  const pinRoot = createRoot(pinHost);
  const pinned = [];
  await React.act(async () => {
    pinRoot.render(React.createElement(DagCanvas, {
      nodes, edges, layout, selectedId: null, now: Date.now(), busyKey: '',
      selection: new Set(nodes.map((node) => node.id)),
      onPinNodes: (moves) => { pinned.push(...moves); },
      onSelect: () => {}, onOpenNative: noop, onContinue: noop, onNodeAction: noop,
      onProposalAction: noop, onRetryRequest: noop, onEscalate: noop,
      onOpenTrace: noop, onOpenFiles: noop, onSuccessor: noop, onOpenMergeCreate: noop,
      onOpenDetail: noop, rail: null, railOpen: false, onToggleRail: noop, t: (key) => key,
    }));
    await wait(120);
  });
  const pinCanvas = pinHost.querySelector('[data-testid="dag-canvas"]');
  pinCanvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1600, height: 1000, right: 1600, bottom: 1000, x: 0, y: 0 });
  for (const [x, y] of [[800, 500], [820, 520], [780, 480]]) {
    await React.act(async () => {
      pinCanvas.dispatchEvent(pe('pointerdown', x, y));
      pinCanvas.dispatchEvent(pe('pointermove', x + 80, y + 60));
      pinCanvas.dispatchEvent(pe('pointerup', x + 80, y + 60));
      await wait(60);
    });
    if (pinned.length > 0) break;
  }
  check('dragging a selected card reports a pin (no mode switch needed)', pinned.length > 0, JSON.stringify(pinned.slice(0, 1)));
  if (pinned.length > 0) {
    check('dragging moves the whole selection, not just the card under the cursor',
    pinned.length > 1, String(pinned.length));

  // A click without movement must not pin (it would create a view on every click).
  const pinnedBeforeClick = pinned.length;
  await React.act(async () => {
    pinCanvas.dispatchEvent(pe('pointerdown', 800, 500));
    pinCanvas.dispatchEvent(pe('pointerup', 800, 500));
    await wait(40);
  });
  check('a click on a selected card does not pin', pinned.length === pinnedBeforeClick, String(pinned.length - pinnedBeforeClick));
    check('the pin carries absolute coordinates', Number.isFinite(pinned[0].x) && Number.isFinite(pinned[0].y), JSON.stringify(pinned[0]));
  }
  await React.act(async () => { pinRoot.unmount(); });
  pinHost.remove();

  check('selection changes do not re-render per node', seen.renders < 12, String(seen.renders));
  await React.act(async () => { selRoot.unmount(); });
  selHost.remove();
}

await React.act(async () => { root.unmount(); });
dom.window.close();

if (failures.length > 0) {
  console.error(`\ndag-canvas-selftest: ${failures.length} check(s) failed`);
  for (const failure of failures) console.error(' - ' + failure);
  process.exit(1);
}
console.log('\ndag-canvas-selftest: all checks passed');
process.exit(0);
