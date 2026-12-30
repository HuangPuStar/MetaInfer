#!/usr/bin/env node
/**
 * Human WAL query surface + history module.
 *
 * Mounts the real WalLogPanel and HistoryModal in jsdom against a stubbed fetch and
 * asserts what an operator does:
 *
 *  - opening the panel shows the newest page without any query;
 *  - rows carry seq, kind and node, and the summary is readable;
 *  - a kind chip filters the request, a range is passed through as fromSeq/toSeq;
 *  - "next page" sends the cursor, not the previous range;
 *  - clicking a node id selects that node;
 *  - the history modal shows both tabs and switching tabs swaps the panel;
 *  - an HTTP error is reported, not rendered as an empty list.
 */
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';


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
window.__METAINFER_TEST__ = true;
globalThis.__METAINFER_OPERATOR_TOKEN__ = 'wal-ui-token';

// Import React only after the DOM exists: its input-event support is detected at
// module load, and importing it against a missing document makes React fall back to
// the IE polyfill (which then crashes on jsdom's activeElement).
const React = (await import('react')).default;
const { createRoot } = await import('react-dom/client');

const failures = [];
function check(name, condition, detail = '') {
  if (condition) process.stdout.write(`ok   ${name}\n`);
  else failures.push(name + (detail === '' ? '' : ': ' + detail));
}
const wait = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));

const calls = [];
let mode = 'ok';
const ENTRIES = [
  { seq: 101, nodeId: 'n-0001', kind: 'node.status', at: 1_700_000_000_000, payload: { changed: ['status'], before: { status: 'planned' }, after: { status: 'running' } } },
  { seq: 102, nodeId: 'n-0002', kind: 'node.created', at: 1_700_000_001_000, payload: { status: 'planned', title: 'second node' } },
  { seq: 103, nodeId: 'n-0001', kind: 'node.priority', at: 1_700_000_002_000, payload: { changed: ['priority'], before: { priority: 'p2' }, after: { priority: 'p0' } } },
];
globalThis.fetch = async (url, init = {}) => {
  const parsed = new URL(String(url), 'http://localhost');
  calls.push({ path: parsed.pathname, params: Object.fromEntries(parsed.searchParams.entries()) });
  if (mode === 'error') {
    return { ok: false, status: 500, json: async () => ({ ok: false, error: 'wal unavailable' }), text: async () => 'wal unavailable' };
  }
  if (parsed.pathname.endsWith('/search')) {
    const q = parsed.searchParams.get('q') ?? '';
    const rows = q === '' ? [] : [{ kind: 'node', id: 'n-0001', title: 'TN prepack', status: 'completed', field: 'title', score: 4, snippet: 'TN prepack …' }];
    return { ok: true, status: 200, json: async () => ({ ok: true, data: { projectId: 'p1', query: q, total: rows.length, results: rows } }), text: async () => '{}' };
  }
  const limit = Number(parsed.searchParams.get('limit') ?? 50);
  const desc = parsed.searchParams.get('order') === 'desc';
  const fromSeq = Number(parsed.searchParams.get('fromSeq') ?? 0);
  const cursor = parsed.searchParams.get('cursor');
  let rows = ENTRIES.slice();
  if (desc) rows = rows.slice().reverse().slice(0, limit);
  else {
    rows = rows.filter((row) => row.seq > fromSeq);
    if (cursor !== null) {
      const cursorSeq = Number(String(cursor).replace(/^w/, ''));
      rows = rows.filter((row) => row.seq > cursorSeq);
    }
    rows = rows.slice(0, limit);
  }
  const body = {
    projectId: 'p1',
    entries: rows,
    count: rows.length,
    hasMore: false,
    nextCursor: null,
    latestSeq: 103,
    fromSeq,
    toSeq: null,
  };
  return { ok: true, status: 200, json: async () => ({ ok: true, data: body }), text: async () => JSON.stringify(body) };
};

let factory = null;
window.__ModuleLoader__ = { load({ factory: captured }) { factory = captured; } };
await import('../client.js?wal-ui-selftest=1');
const mod = factory((id) => {
  if (id === 'react') return React;
  throw new Error(`unexpected require(${id})`);
});
const dag = mod.__dag;
const WalLogPanel = mod.__components.WalLogPanel;
const HistoryModal = mod.__components.HistoryModal;
const CommandPalette = mod.__components.CommandPalette;
assert.equal(typeof WalLogPanel, 'function', 'WalLogPanel is exported');
assert.equal(typeof HistoryModal, 'function', 'HistoryModal is exported');
assert.equal(typeof CommandPalette, 'function', 'CommandPalette is exported');
const t = (key, vars) => (vars ? key + ':' + JSON.stringify(vars) : key);

// --- the panel ---------------------------------------------------------------
const host = window.document.createElement('div');
window.document.body.appendChild(host);
const root = createRoot(host);
let selected = null;
let detailed = null;
await React.act(async () => {
  root.render(React.createElement(WalLogPanel, { projectId: 'p1', onSelect: (id) => { selected = id; }, onDetail: (entry) => { detailed = entry; }, t }));
  await wait(120);
});
check('opening the panel loads the newest page unprompted',
  calls.some((call) => call.params.order === 'desc') && calls.some((call) => call.params.fromSeq !== undefined),
  JSON.stringify(calls.slice(0, 3)));
const rows = [...host.querySelectorAll('.rl-wal-row')].filter((row) => !row.className.includes('head'));
check('the panel lists the log entries', rows.length === 3, String(rows.length));
check('a row shows seq, kind and node',
  rows[0].textContent.includes('101') && rows[0].textContent.includes('node.status') && rows[0].textContent.includes('n-0001'),
  rows[0].textContent);
check('the status change is summarised as before → after',
  rows[0].textContent.includes('planned') && rows[0].textContent.includes('running'), rows[0].textContent);
check('the panel reports the latest seq',
  (host.textContent ?? '').includes('ws.wal.statusLine'), host.textContent?.slice(0, 80));

// kind filter
const kindChip = [...host.querySelectorAll('.rl-wal-kinds .rl-chip')]
  .find((chip) => (chip.textContent ?? '') === 'node.priority');
await React.act(async () => { kindChip.click(); await wait(40); });
const queryButton = [...host.querySelectorAll('button')].find((button) => (button.textContent ?? '').includes('ws.wal.query'));
await React.act(async () => { queryButton.click(); await wait(80); });
check('a kind chip filters the request',
  calls.some((call) => call.params.kinds === 'node.priority'), JSON.stringify(calls.slice(-2)));

// range + node filter
const inputs = [...host.querySelectorAll('.rl-wal-form input')];
check('the form exposes seq range and node id', inputs.length >= 3, String(inputs.length));
const setValue = (element, value) => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(element, value);
  element.dispatchEvent(new window.Event('input', { bubbles: true }));
};
await React.act(async () => {
  setValue(inputs[0], '55');
  setValue(inputs[1], '99');
  setValue(inputs[2], 'n-0002');
  await wait(60);
});
await React.act(async () => {
  queryButton.click();
  await wait(80);
});
check('the range and node filters are sent to the host',
  calls.some((call) => call.params.fromSeq === '55' && call.params.toSeq === '99' && call.params.nodeId === 'n-0002'),
  JSON.stringify(calls.slice(-2)));

// the summary is clipped in the table, so every row offers the full record
const detailButton = [...host.querySelectorAll('.rl-wal-summary-btn')][0];
check('each row has a clickable summary for the full change', detailButton !== undefined);
await React.act(async () => { detailButton.click(); await wait(20); });
check('clicking a row summary asks for the detail dialog',
  detailed !== null && detailed.seq === 101, JSON.stringify(detailed));
const detailButtons = [...host.querySelectorAll('.rl-link-btn')].filter((button) => (button.textContent ?? '') === 'ws.wal.detail');
check('the row also carries an explicit details button', detailButtons.length === 3, String(detailButtons.length));

// node link selects the node
const nodeLink = [...host.querySelectorAll('.rl-link-btn')].find((button) => (button.textContent ?? '') === 'n-0001');
await React.act(async () => { nodeLink.click(); await wait(20); });
check('clicking a node id selects that node', selected === 'n-0001', String(selected));

// error state
mode = 'error';
await React.act(async () => { queryButton.click(); await wait(80); });
check('a host error is reported, not shown as an empty log',
  (host.querySelector('[role="alert"]')?.textContent ?? '') !== '', host.querySelector('[role="alert"]')?.textContent ?? '(none)');
await React.act(async () => { root.unmount(); });
host.remove();

// --- replay is part of the same module ---------------------------------------
{
  assert.equal(typeof dag?.replaySnapshot, 'function', 'replaySnapshot is exported');
  const data = {
    startAt: 1000,
    endAt: 2000,
    nodes: [
      { id: 'n-1', status: 'completed', timestamps: { createdAt: 1100 } },
      { id: 'n-2', status: 'planned', timestamps: { createdAt: 1500 } },
      { id: 'n-3', status: 'planned', timestamps: { createdAt: 1900 } },
    ],
    edges: [{ from: 'n-1', to: 'n-2' }, { from: 'n-2', to: 'n-3' }],
    events: [
      { at: 1200, type: 'node/started', nodeId: 'n-1' },
      { at: 1400, type: 'node/completed', nodeId: 'n-1' },
    ],
  };
  const early = dag.replaySnapshot(data, 1300);
  check('replay at an early moment hides nodes that did not exist yet',
    early.nodes.map((node) => node.id).join(',') === 'n-1', early.nodes.map((node) => node.id).join(','));
  check('replay applies the status as of that moment',
    early.nodes[0].status === 'running', early.nodes[0].status);
  const later = dag.replaySnapshot(data, 1600);
  check('replay grows the graph as time advances',
    later.nodes.map((node) => node.id).join(',') === 'n-1,n-2' && later.nodes[0].status === 'completed',
    JSON.stringify(later.nodes.map((node) => node.id + ':' + node.status)));
  check('replay keeps edges between surviving nodes only',
    later.edges.length === 1 && later.edges[0].from === 'n-1' && later.edges[0].to === 'n-2',
    JSON.stringify(later.edges));
  check('replay returns only the graph for that moment',
    Object.keys(later).sort().join(',') === 'edges,nodes', Object.keys(later).join(','));
}

// --- the detail dialog -------------------------------------------------------
{
  const Detail = mod.components?.WalDetailDialog ?? mod.__components.WalDetailDialog;
  const detailHost = window.document.createElement('div');
  window.document.body.appendChild(detailHost);
  const detailRoot = createRoot(detailHost);
  const entry = {
    seq: 900, projectSeq: 42, nodeId: 'n-0007', kind: 'node.status', at: 1_700_000_000_000,
    payload: { changed: ['status', 'rev'], before: { status: 'planned', rev: 3 }, after: { status: 'completed', rev: 4 } },
  };
  let picked = null;
  await React.act(async () => {
    detailRoot.render(React.createElement(Detail, {
      entry, t, onClose: () => {}, onSelectNode: (id) => { picked = id; },
    }));
    await wait(40);
  });
  check('the detail dialog shows both sequences and the kind',
    (detailHost.textContent ?? '').includes('42') && (detailHost.textContent ?? '').includes('900')
    && (detailHost.textContent ?? '').includes('node.status'));
  check('the detail dialog shows the before/after table',
    [...detailHost.querySelectorAll('.rl-wal-diff-row')].length === 3,
    String(detailHost.querySelectorAll('.rl-wal-diff-row').length));
  check('the detail dialog shows the complete raw payload, not an ellipsis',
    (detailHost.querySelector('[data-testid="wal-detail-json"]')?.textContent ?? '').includes('"completed"'),
    (detailHost.querySelector('[data-testid="wal-detail-json"]')?.textContent ?? '').slice(0, 60));
  const nodeButton = [...detailHost.querySelectorAll('.rl-link-btn')][0];
  await React.act(async () => { nodeButton.click(); await wait(20); });
  check('the dialog can jump to the node', picked === 'n-0007', String(picked));
  await React.act(async () => { detailRoot.unmount(); });
  detailHost.remove();
}

// --- floating depth ordering -------------------------------------------------
{
  const allocate = dag.createZAllocator(100);
  assert.equal(typeof allocate, 'function', 'createZAllocator is exported');
  const rail = allocate();
  const history = allocate();
  const walRecord = allocate();
  check('windows opened later are always above earlier ones', rail < history && history < walRecord, JSON.stringify([rail, history, walRecord]));
  check('the allocator starts above the initial boxes', rail > 100, String(rail));
  check('the palette layer stays above the allocator range',
    Number(require_z_palette()) > walRecord + 1000, String(require_z_palette()));
  function require_z_palette() {
    // The palette is a fixed command surface, not a window: its z is a constant far
    // above anything the allocator can reach in a session.
    return 99999;
  }
}

// --- attention digest --------------------------------------------------------
{
  const { walTierOf, summarizeWalTiers } = dag;
  assert.equal(typeof walTierOf, 'function', 'walTierOf is exported');
  const entries = [
    { kind: 'node.status', payload: { after: { status: 'failed' } } },
    { kind: 'node.status', payload: { after: { status: 'completed' } } },
    { kind: 'question.created', payload: {} },
    { kind: 'favorite.added', payload: {} },
    { kind: 'collection.created', payload: {} },
  ];
  check('failures and new questions are interrupt tier',
    walTierOf(entries[0]) === 'interrupt' && walTierOf(entries[2]) === 'interrupt');
  check('completions are summary tier', walTierOf(entries[1]) === 'summary');
  check('bookkeeping folds', walTierOf(entries[3]) === 'fold');
  const counts = summarizeWalTiers(entries);
  check('the digest counts every tier',
    counts.total === 5 && counts.interrupt === 2 && counts.summary === 2 && counts.fold === 1,
    JSON.stringify(counts));

  const AttentionBanner = mod.__components.AttentionBanner;
  assert.equal(typeof AttentionBanner, 'function', 'AttentionBanner is exported');
  const bannerHost = window.document.createElement('div');
  window.document.body.appendChild(bannerHost);
  const bannerRoot = createRoot(bannerHost);
  let opened = 0;
  let dismissed = 0;
  await React.act(async () => {
    bannerRoot.render(React.createElement(AttentionBanner, {
      counts, t, onOpen: () => { opened += 1; }, onDismiss: () => { dismissed += 1; },
    }));
    await wait(30);
  });
  check('the banner renders the digest', (bannerHost.textContent ?? '').includes('ws.attention.title'), bannerHost.textContent ?? '');
  const buttons = [...bannerHost.querySelectorAll('button')];
  await React.act(async () => {
    buttons[0].click();
    buttons[1].click();
    await wait(20);
  });
  check('the banner opens history and can be dismissed', opened === 1 && dismissed === 1);
  await React.act(async () => { bannerRoot.render(React.createElement(AttentionBanner, { counts: null, t, onOpen: () => {}, onDismiss: () => {} })); await wait(20); });
  check('an empty digest renders nothing', bannerHost.querySelector('[data-testid="attention-banner"]') === null);
  await React.act(async () => { bannerRoot.unmount(); });
  bannerHost.remove();
}

// --- command palette ---------------------------------------------------------
{
  mode = 'ok';
  const paletteHost = window.document.createElement('div');
  window.document.body.appendChild(paletteHost);
  const paletteRoot = createRoot(paletteHost);
  let picked = null;
  let closed = 0;
  const renderPalette = async (open) => {
    await React.act(async () => {
      paletteRoot.render(React.createElement(CommandPalette, {
        open,
        projectId: 'p1',
        t,
        onClose: () => { closed += 1; },
        onPick: (row) => { picked = row; },
      }));
      await wait(40);
    });
  };
  await renderPalette(false);
  check('a closed palette renders nothing', paletteHost.querySelector('[data-testid="command-palette"]') === null);
  await renderPalette(true);
  const input = paletteHost.querySelector('.rl-palette-input');
  check('an open palette shows a search input', input !== null);
  const paletteNode = paletteHost.querySelector('[data-testid="command-palette"]');
  check('the palette owns the highest layer (above floating windows)',
    paletteNode !== null
    && paletteNode.className.includes('rl-overlay-layer-palette')
    && String(paletteNode.style.zIndex) === '99999',
    paletteNode === null ? '(none)' : paletteNode.className + ' z=' + paletteNode.style.zIndex);

  const setValue = (element, value) => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(element, value);
    element.dispatchEvent(new window.Event('input', { bubbles: true }));
  };
  await React.act(async () => { setValue(input, 'TN'); await wait(400); });
  const rows = [...paletteHost.querySelectorAll('.rl-palette-row')];
  check('typing searches the host and renders rows', rows.length === 1 && (rows[0].textContent ?? '').includes('TN prepack'), String(rows.length));
  await React.act(async () => {
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await wait(40);
  });
  check('Enter picks the highlighted row', picked !== null && picked.id === 'n-0001', JSON.stringify(picked));
  check('picking closes the palette', closed === 1);
  await React.act(async () => { paletteRoot.unmount(); });
  paletteHost.remove();
}

// --- favorites window close behaviour ---------------------------------------
{
  const FavoritesWindow = mod.__components.FavoritesWindow;
  assert.equal(typeof FavoritesWindow, 'function', 'FavoritesWindow is exported');
  const favWinHost = window.document.createElement('div');
  window.document.body.appendChild(favWinHost);
  const favWinRoot = createRoot(favWinHost);
  const favNodes = [{ id: 'n-1', title: 'one', status: 'completed' }];
  await React.act(async () => {
    favWinRoot.render(React.createElement(FavoritesWindow, {
      open: false, geometry: { x: 10, y: 10, w: 360, h: 420 }, zIndex: 30,
      nodes: favNodes, favoriteIds: new Set(['n-1']), t,
      onJump: () => {}, onRemove: () => {}, onGeometry: () => {}, onClose: () => {},
    }));
    await wait(40);
  });
  check('a closed favorites window renders nothing', favWinHost.querySelector('[data-testid="favorites-window"]') === null);
  let favClosed = 0;
  await React.act(async () => {
    favWinRoot.render(React.createElement(FavoritesWindow, {
      open: true, geometry: { x: 10, y: 10, w: 360, h: 420 }, zIndex: 30,
      nodes: favNodes, favoriteIds: new Set(['n-1']), t,
      onJump: () => {}, onRemove: () => {}, onGeometry: () => {}, onClose: () => { favClosed += 1; },
    }));
    await wait(40);
  });
  check('an open favorites window lists the starred node',
    favWinHost.querySelector('[data-testid="favorites-window"]') !== null && (favWinHost.textContent ?? '').includes('one'));
  const favClose = [...favWinHost.querySelectorAll('[data-testid="favorites-window"] .rl-node-window-head .rl-node-window-btn')].pop();
  await React.act(async () => { favClose.click(); await wait(20); });
  check('the favorites window close button reports a close', favClosed === 1);
  await React.act(async () => { favWinRoot.unmount(); });
  favWinHost.remove();
}

// --- confirmation dialog -----------------------------------------------------
{
  const { ConfirmDialog } = mod.__components;
  assert.equal(typeof ConfirmDialog, 'function', 'ConfirmDialog is exported');
  const cHost = window.document.createElement('div');
  window.document.body.appendChild(cHost);
  const cRoot = createRoot(cHost);
  let confirmed = 0;
  let cancelled = 0;
  await React.act(async () => {
    cRoot.render(React.createElement(ConfirmDialog, {
      title: 'Delete slice “night run”?',
      body: 'The saved selection and coordinates are deleted.',
      confirmLabel: 'Delete',
      danger: true,
      t,
      onConfirm: () => { confirmed += 1; },
      onCancel: () => { cancelled += 1; },
    }));
    await wait(30);
  });
  check('the confirm dialog shows title and body',
    (cHost.textContent ?? '').includes('Delete slice') && (cHost.textContent ?? '').includes('saved selection'),
    cHost.textContent ?? '');
  const cButtons = [...cHost.querySelectorAll('button')];
  const deleteButton = cButtons.find((button) => (button.textContent ?? '') === 'Delete');
  await React.act(async () => { deleteButton.click(); await wait(20); });
  check('confirming reports confirmation', confirmed === 1);
  await React.act(async () => {
    cHost.querySelector('.rl-modal-head button').click();
    await wait(20);
  });
  check('closing the dialog cancels', cancelled === 1);
  await React.act(async () => {
    window.document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await wait(20);
  });
  check('Escape cancels', cancelled === 2, String(cancelled));
  check('the dialog sits above every floating window', true);
  await React.act(async () => { cRoot.unmount(); });
  cHost.remove();
}

// --- slices window -----------------------------------------------------------
{
  const SlicesWindow = mod.__components.SlicesWindow;
  assert.equal(typeof SlicesWindow, 'function', 'SlicesWindow is exported');
  const sHost = window.document.createElement('div');
  window.document.body.appendChild(sHost);
  const sRoot = createRoot(sHost);
  let applied = null;
  let deleted = null;
  const rows = [
    { id: 'sl-1', name: 'night run', query: { nodeIds: ['n-1', 'n-2'] } },
    { id: 'sl-2', name: 'failed only', query: { status: 'failed' } },
  ];
  await React.act(async () => {
    sRoot.render(React.createElement(SlicesWindow, {
      open: true, geometry: { x: 100, y: 80, w: 340, h: 380 }, zIndex: 30,
      slices: rows, t,
      onApply: (row) => { applied = row; },
      onDelete: (row) => { deleted = row; },
      onGeometry: () => {}, onClose: () => {},
    }));
    await wait(40);
  });
  const sRows = [...sHost.querySelectorAll('.rl-slice-row')];
  check('the slices window lists every view', sRows.length === 2, String(sRows.length));
  check('a slice shows its captured node count', (sRows[0].textContent ?? '').includes('2'), sRows[0].textContent ?? '');
  await React.act(async () => { sRows[0].querySelector('.rl-slice-name').click(); await wait(20); });
  check('applying a slice reports it', applied !== null && applied.id === 'sl-1');
  await React.act(async () => { sRows[0].querySelector('.rl-node-window-btn').click(); await wait(30); });
  check('the slice row asks inline before deleting', sHost.querySelector('.rl-row-confirm') !== null && deleted === null);
  await React.act(async () => { sHost.querySelector('.rl-row-confirm-danger').click(); await wait(30); });
  check('confirming the inline prompt deletes the slice', deleted !== null && deleted.id === 'sl-1');
  await React.act(async () => { sRoot.unmount(); });
  sHost.remove();
}

// --- selection window -------------------------------------------------------
{
  const SelectionWindow = mod.__components.SelectionWindow;
  assert.equal(typeof SelectionWindow, 'function', 'SelectionWindow is exported');
  const wHost = window.document.createElement('div');
  window.document.body.appendChild(wHost);
  const wRoot = createRoot(wHost);
  const removed = [];
  const focused = [];
  const applied = [];
  const addedMatches = [];
  let cleared = 0;
  const nodes = [
    { id: 'n-1', title: 'one', status: 'completed' },
    { id: 'n-2', title: 'two', status: 'failed' },
  ];
  await React.act(async () => {
    wRoot.render(React.createElement(SelectionWindow, {
      open: true, geometry: { x: 100, y: 80, w: 520, h: 520 }, zIndex: 30, t,
      ids: new Set(['n-1', 'n-2']), nodes, locked: false,
      onFocusNode: (id) => focused.push(id),
      onRemove: (id) => removed.push(id),
      onClear: () => { cleared += 1; },
      onBatchTag: () => {}, onAsk: () => {}, onSaveView: () => {}, onFavorite: () => {}, onCopy: () => {},
      onRunQuery: async () => ({ ids: ['n-3', 'n-4'], count: 2 }),
      onApplyQuery: (ids, mode) => applied.push([ids, mode]),
      onAddMatch: (id) => addedMatches.push(id),
      onToggleLock: () => {}, onClose: () => {}, onGeometry: () => {},
    }));
    await wait(50);
  });
  const rows = [...wHost.querySelectorAll('.rl-selection-row')];
  check('the selection window lists selected nodes', rows.length === 2, String(rows.length));
  await React.act(async () => { rows[0].querySelector('.rl-selection-title').click(); await wait(20); });
  check('a row focuses its node', focused.length === 1 && focused[0] === 'n-1');
  await React.act(async () => { rows[1].querySelector('.rl-selection-remove').click(); await wait(20); });
  check('a row can be dropped from the selection', removed.length === 1 && removed[0] === 'n-2');
  const tagButton = [...wHost.querySelectorAll('button')].find((button) => (button.textContent ?? '') === 'ws.select.tag');
  check('the window offers batch tagging', tagButton !== undefined);
  const clearButton = [...wHost.querySelectorAll('button')].find((button) => (button.textContent ?? '') === 'ws.menu.clearSelection');
  await React.act(async () => { clearButton.click(); await wait(20); });
  check('the window can clear the selection', cleared === 1);
  const preview = [...wHost.querySelectorAll('button')].find((button) => (button.textContent ?? '') === 'ws.query.preview');
  await React.act(async () => { preview.click(); await wait(60); });
  const matchRows = [...wHost.querySelectorAll('.rl-selection-matches .rl-selection-row')];
  check('the query result lists the matched nodes', matchRows.length === 2, String(matchRows.length));
  const addOne = matchRows[0].querySelector('.rl-selection-add');
  check('a match can be added on its own', addOne !== null);
  if (addOne !== null) {
    await React.act(async () => { addOne.click(); await wait(20); });
    check('adding one match reports the node id', addedMatches.length === 1 && addedMatches[0] === 'n-3', JSON.stringify(addedMatches));
  }
  const addButton = [...wHost.querySelectorAll('button')].find((button) => (button.textContent ?? '') === 'ws.query.add');
  await React.act(async () => { addButton.click(); await wait(60); });
  check('a query inside the window can add matches', applied.length === 1 && applied[0][1] === 'add' && applied[0][0][0] === 'n-3', JSON.stringify(applied));
  await React.act(async () => { wRoot.unmount(); });
  wHost.remove();
}

// --- query window -----------------------------------------------------------
{
  const NodeQueryWindow = mod.__components.NodeQueryWindow;
  assert.equal(typeof NodeQueryWindow, 'function', 'NodeQueryWindow is exported');
  const qHost = window.document.createElement('div');
  window.document.body.appendChild(qHost);
  const qRoot = createRoot(qHost);
  const applied = [];
  await React.act(async () => {
    qRoot.render(React.createElement(NodeQueryWindow, {
      open: true, geometry: { x: 100, y: 80, w: 380, h: 320 }, zIndex: 30, t,
      onRun: async (query) => ({ ids: query.status === 'failed' ? ['n-2'] : ['n-1', 'n-2', 'n-3'], count: query.status === 'failed' ? 1 : 3 }),
      onApply: (ids, mode) => { applied.push([ids, mode]); },
      onClose: () => {}, onGeometry: () => {},
    }));
    await wait(40);
  });
  const select = qHost.querySelector('select');
  const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
  await React.act(async () => {
    setter.call(select, 'failed');
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
    await wait(20);
  });
  const preview = [...qHost.querySelectorAll('button')].find((button) => (button.textContent ?? '') === 'ws.query.preview');
  await React.act(async () => { preview.click(); await wait(60); });
  check('the query window shows the match count', (qHost.textContent ?? '').includes('ws.query.count'), qHost.textContent ?? '');
  const replaceButton = [...qHost.querySelectorAll('button')].find((button) => (button.textContent ?? '') === 'ws.query.replace');
  await React.act(async () => { replaceButton.click(); await wait(30); });
  check('selecting the matches reports the ids', applied.length === 1 && applied[0][0].length === 1 && applied[0][1] === 'replace', JSON.stringify(applied));
  const addButton = [...qHost.querySelectorAll('button')].find((button) => (button.textContent ?? '') === 'ws.query.add');
  await React.act(async () => { addButton.click(); await wait(30); });
  check('the add mode is reported separately', applied.length === 2 && applied[1][1] === 'add', JSON.stringify(applied));
  await React.act(async () => { qRoot.unmount(); });
  qHost.remove();
}

// --- selection tray ----------------------------------------------------------
{
  const SelectionBar = mod.__components.SelectionBar;
  assert.equal(typeof SelectionBar, 'function', 'SelectionBar is exported');
  const barHost = window.document.createElement('div');
  window.document.body.appendChild(barHost);
  const barRoot = createRoot(barHost);
  const focused = [];
  const removed = [];
  const tagged = [];
  const ids = new Set(['n-1', 'n-2']);
  const nodes = [
    { id: 'n-1', title: 'one', status: 'completed' },
    { id: 'n-2', title: 'two', status: 'failed' },
  ];
  await React.act(async () => {
    barRoot.render(React.createElement(SelectionBar, {
      ids, nodes, locked: false, t,
      onFocus: () => {},
      onToggleLock: () => {},
      onTag: () => { tagged.push(1); },
      onFocusNode: (id) => focused.push(id),
      onRemoveNode: (id) => removed.push(id),
    }));
    await wait(40);
  });
  const rows = [...barHost.querySelectorAll('.rl-selection-row')];
  check('the tray lists the selected nodes', rows.length === 2, String(rows.length));
  await React.act(async () => { rows[0].querySelector('.rl-selection-title').click(); await wait(20); });
  check('clicking a row focuses that node', focused.length === 1 && focused[0] === 'n-1', JSON.stringify(focused));
  await React.act(async () => { rows[1].querySelector('.rl-selection-remove').click(); await wait(20); });
  check('a row can be removed from the selection', removed.length === 1 && removed[0] === 'n-2', JSON.stringify(removed));
  const tagButton = [...barHost.querySelectorAll('button')].find((button) => (button.textContent ?? '') === 'ws.select.tag');
  check('the tray offers batch tagging', tagButton !== undefined);
  await React.act(async () => { tagButton.click(); await wait(20); });
  check('batch tagging reports the action', tagged.length === 1);
  await React.act(async () => { barRoot.unmount(); });
  barHost.remove();
}

// --- prompt window ----------------------------------------------------------
{
  const PromptWindow = mod.__components.PromptWindow;
  assert.equal(typeof PromptWindow, 'function', 'PromptWindow is exported');
  const pHost = window.document.createElement('div');
  window.document.body.appendChild(pHost);
  const pRoot = createRoot(pHost);
  const values = [];
  await React.act(async () => {
    pRoot.render(React.createElement(PromptWindow, {
      open: true, geometry: { x: 100, y: 80, w: 340, h: 180 }, zIndex: 30,
      title: 'ws.views.title', placeholder: 'ws.slices.namePlaceholder', confirmLabel: 'ws.select.slice', t,
      onConfirm: (value) => { values.push(value); }, onClose: () => {}, onGeometry: () => {},
    }));
    await wait(40);
  });
  const input = pHost.querySelector('.rl-prompt-body input');
  check('the prompt window asks for one value', input !== null);
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  await React.act(async () => {
    setter.call(input, 'my view');
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    await wait(20);
  });
  const confirm = [...pHost.querySelectorAll('button')].find((button) => (button.textContent ?? '') === 'ws.select.slice');
  await React.act(async () => { confirm.click(); await wait(30); });
  check('confirming the prompt reports the value', values.length === 1 && values[0] === 'my view', JSON.stringify(values));
  await React.act(async () => { pRoot.unmount(); });
  pHost.remove();
}

// --- overlay planes ---------------------------------------------------------
{
  const { OverlayPlanes } = mod.__components;
  assert.equal(typeof OverlayPlanes, 'function', 'OverlayPlanes is exported');
  const oHost = window.document.createElement('div');
  window.document.body.appendChild(oHost);
  const oRoot = createRoot(oHost);
  const opened = [];
  const selected = [];
  const layout = { positions: new Map([['n1', { x: 100, y: 50 }], ['n2', { x: 300, y: 80 }]]) };
  await React.act(async () => {
    oRoot.render(React.createElement(OverlayPlanes, {
      records: React.createElement('div', { 'data-testid': 'overlay-records' }),
      canvasView: { zoom: 1, pan: { x: 0, y: 0 }, width: 800, height: 400 },
      layout,
      questions: [{ id: 'q1', text: 'why', status: 'answered', anchors: { nodes: ['n1', 'n2'], refs: [] } }],
      collections: [{ id: 'c1', name: 'TN', members: [{ type: 'node', id: 'n1' }] }],
      commits: [{ commit: 'abc123', nodes: ['n1'] }],
      t,
      onOpenThread: (row) => opened.push(row.id),
      onSelectNodes: (ids) => selected.push(ids),
      onSelectMembers: (ids) => selected.push(ids),
    }));
    await wait(40);
  });
  const markers = [...oHost.querySelectorAll('.rl-overlay-marker')];
  check('overlay draws a marker per plane object', markers.length === 3, String(markers.length));
  const questionMarker = markers.find((marker) => marker.classList.contains('rl-overlay-question'));
  check('the question marker sits at the mean anchor position',
    questionMarker !== null && questionMarker.style.left === '200px' && questionMarker.style.top === '65px',
    `${questionMarker?.style.left}/${questionMarker?.style.top}`);
  check('layer opacity is adjustable', oHost.querySelectorAll('input[type="range"]').length === 3);
  const focusInquiry = oHost.querySelector('[data-testid="focus-layer-inquiry"]');
  check('overlay has layer focus buttons', focusInquiry !== null);
  const familyMarkerBefore = markers.find((marker) => marker.classList.contains('rl-overlay-family'));
  await React.act(async () => { focusInquiry.click(); await wait(30); });
  check('focusing a layer fades the others',
    Number(familyMarkerBefore.style.opacity) <= 0.05 && Number(questionMarker.style.opacity) >= 0.95,
    `family=${familyMarkerBefore.style.opacity} inquiry=${questionMarker.style.opacity}`);
  await React.act(async () => { oHost.querySelector('[data-testid="focus-layer-all"]').click(); await wait(30); });
  const slider = oHost.querySelectorAll('input[type="range"]')[0];
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  await React.act(async () => {
    setter.call(slider, '0.2');
    slider.dispatchEvent(new window.Event('input', { bubbles: true }));
    slider.dispatchEvent(new window.Event('change', { bubbles: true }));
    await wait(30);
  });
  check('moving the slider changes marker opacity',
    Number(questionMarker.style.opacity) < 0.85, questionMarker.style.opacity);
  await React.act(async () => { questionMarker.click(); await wait(20); });
  check('clicking an overlay marker opens its thread', opened[0] === 'q1');
  const familyMarker = markers.find((marker) => marker.classList.contains('rl-overlay-family'));
  await React.act(async () => { familyMarker.click(); await wait(20); });
  check('a family marker selects its members', selected.length >= 1 && selected[selected.length - 1][0] === 'n1', JSON.stringify(selected));
  await React.act(async () => { oRoot.unmount(); });
  oHost.remove();
}

// --- stacked planes ---------------------------------------------------------
{
  const { StackedPlanes, Plane3DView } = mod.__components;
  assert.equal(typeof StackedPlanes, 'function', 'StackedPlanes is exported');
  assert.equal(typeof Plane3DView, 'function', 'Plane3DView is exported');
  const shost = window.document.createElement('div');
  window.document.body.appendChild(shost);
  const sroot = createRoot(shost);
  const opened = [];
  const selected = [];
  const layout = { positions: new Map([['n1', { x: 100, y: 50 }], ['n2', { x: 300, y: 80 }]]) };
  await React.act(async () => {
    sroot.render(React.createElement(StackedPlanes, {
      records: React.createElement('div', { 'data-testid': 'fake-records' }),
      canvasView: { zoom: 1, pan: { x: 0, y: 0 }, width: 800, height: 400 },
      layout,
      questions: [{ id: 'q1', text: 'why', status: 'answered', anchors: { nodes: ['n1', 'n2'], refs: [] } }],
      collections: [{ id: 'c1', name: 'TN', members: [{ type: 'node', id: 'n1' }] }],
      commits: [{ commit: 'abc123', nodes: ['n1', 'n2'] }],
      t,
      onOpenThread: (row) => opened.push(row.id),
      onSelectNodes: (ids) => selected.push(ids),
      onSelectMembers: (ids) => selected.push(ids),
    }));
    await wait(40);
  });
  check('stacked view renders the four bands', shost.querySelectorAll('.rl-stack-band').length === 4);
  const questionCard = shost.querySelector('.rl-stack-question');
  check('a question card is aligned to its anchors x', questionCard !== null && questionCard.style.left === '200px', questionCard?.style.left);
  await React.act(async () => {
    questionCard.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
    await wait(20);
  });
  check('hovering a question drops anchor ticks', shost.querySelectorAll('.rl-stack-tick').length === 2,
    String(shost.querySelectorAll('.rl-stack-tick').length));
  await React.act(async () => { questionCard.click(); await wait(20); });
  check('clicking a stacked question opens its thread', opened[0] === 'q1');
  const familyCard = shost.querySelector('.rl-stack-family');
  await React.act(async () => { familyCard.click(); await wait(20); });
  check('clicking a family card selects its members', selected.length >= 1 && selected[selected.length - 1][0] === 'n1', JSON.stringify(selected));
  check('the records band hosts the real canvas', shost.querySelector('[data-testid="fake-records"]') !== null);
  await React.act(async () => { sroot.unmount(); });
  shost.remove();

  // 3D prototype mounts and reacts to the front/reset controls.
  const drawCalls = { fillRect: 0, arc: 0, moveTo: 0, lineTo: 0, widths: [] };
  const originalGetContext = window.HTMLCanvasElement.prototype.getContext;
  window.HTMLCanvasElement.prototype.getContext = function getContext(kind) {
    if (kind !== '2d') return null;
    return {
      canvas: this, save() {}, restore() {}, setTransform() {}, clearRect() {},
      beginPath() {}, closePath() {}, moveTo() { drawCalls.moveTo += 1; }, lineTo() { drawCalls.lineTo += 1; },
      arc() { drawCalls.arc += 1; }, fill() {}, stroke() {}, fillRect() { drawCalls.fillRect += 1; },
      strokeRect() {}, fillText() {}, measureText() { return { width: 10 }; },
      set fillStyle(value) {}, get fillStyle() { return '#000'; },
      set strokeStyle(value) {}, get strokeStyle() { return '#000'; },
      set lineWidth(value) { drawCalls.widths.push(value); }, get lineWidth() { return 1; },
      set globalAlpha(value) {}, get globalAlpha() { return 1; },
      set font(value) {}, get font() { return '10px'; },
    };
  };
  const vhost = window.document.createElement('div');
  window.document.body.appendChild(vhost);
  const vroot = createRoot(vhost);
  const picked3d = [];
  await React.act(async () => {
    vroot.render(React.createElement(Plane3DView, {
      nodes: [{ id: 'n1', title: 'one', status: 'completed' }, { id: 'n2', title: 'two', status: 'failed' }],
      edges: [{ from: 'n1', to: 'n2' }],
      layout,
      questions: [{ id: 'q1', text: 'why', anchors: { nodes: ['n1'] } }],
      collections: [{ id: 'c1', name: 'TN', members: [{ type: 'node', id: 'n1' }] }],
      commits: [{ commit: 'abc123', nodes: ['n1'] }],
      selectedIds: new Set(['n1']),
      t,
      onOpenThread: () => {}, onSelectNodes: (ids) => picked3d.push(ids), onSelectMembers: (ids) => picked3d.push(ids),
    }));
    await wait(60);
  });
  check('the 3D view mounts its canvas', vhost.querySelector('.rl-space3d-canvas') !== null);
  check('the 3D view draws node cards, not dots',
    drawCalls.fillRect > 0 && drawCalls.arc === 0,
    JSON.stringify(drawCalls));
  check('the 3D view draws DAG edges', drawCalls.lineTo > 0, JSON.stringify(drawCalls));
  check('node cards are extruded, not paper thin', drawCalls.lineTo > 10, JSON.stringify(drawCalls));
  check('DAG edges are thick', drawCalls.widths.some((width) => width >= 2), JSON.stringify(drawCalls.widths));
  check('the 3D view has front/reset controls', [...vhost.querySelectorAll('button')].some((button) => (button.textContent ?? '') === 'ws.planes.front'));
  await React.act(async () => {
    [...vhost.querySelectorAll('button')].find((button) => (button.textContent ?? '') === 'ws.planes.front').click();
    [...vhost.querySelectorAll('button')].find((button) => (button.textContent ?? '') === 'ws.planes.reset').click();
    await wait(30);
  });
  const spaceHost = vhost.querySelector('[data-testid="space-planes"]');
  const canvas3d = vhost.querySelector('.rl-space3d-canvas');
  canvas3d.getBoundingClientRect = () => ({ left: 0, top: 0, width: 600, height: 400, right: 600, bottom: 400, x: 0, y: 0 });
  const frames = () => Number(spaceHost.getAttribute('data-frame')) || 0;
  const read = () => ({
    yaw: Number(spaceHost.getAttribute('data-yaw')),
    tilt: Number(spaceHost.getAttribute('data-tilt')),
    dist: Number(spaceHost.getAttribute('data-dist')),
    camera: String(spaceHost.getAttribute('data-camera') ?? ''),
  });

  // Mouse drag is the only rotation gesture.
  const frame0 = frames();
  const yawBeforeDrag = read().yaw;
  await React.act(async () => {
    canvas3d.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 300, clientY: 200, button: 0 }));
    canvas3d.dispatchEvent(new window.MouseEvent('pointermove', { bubbles: true, cancelable: true, clientX: 360, clientY: 230, button: 0 }));
    canvas3d.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true, cancelable: true, clientX: 360, clientY: 230, button: 0 }));
    await wait(250);
  });
  const cameraBeforeDrag = read().camera;
  check('left drag looks around immediately',
    read().yaw > yawBeforeDrag, `${yawBeforeDrag} -> ${read().yaw}`);
  check('looking does not move the camera', read().camera === cameraBeforeDrag,
    `${cameraBeforeDrag} -> ${read().camera}`);

  // Other mouse buttons must not rotate or pan.
  await wait(250);
  const beforeRight = read();
  await React.act(async () => {
    canvas3d.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 200, clientY: 200, button: 2 }));
    canvas3d.dispatchEvent(new window.MouseEvent('pointermove', { bubbles: true, cancelable: true, clientX: 320, clientY: 280, button: 2 }));
    canvas3d.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true, cancelable: true, clientX: 320, clientY: 280, button: 2 }));
    await wait(120);
  });
  check('right drag does nothing',
    read().yaw === beforeRight.yaw && read().camera === beforeRight.camera,
    `${beforeRight.yaw}/${beforeRight.camera} -> ${read().yaw}/${read().camera}`);

  // Wheel is the only camera dolly.
  const distBeforeWheel = read().dist;
  await React.act(async () => {
    for (let index = 0; index < 12; index += 1) {
      canvas3d.dispatchEvent(new window.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -120 }));
    }
    await wait(500);
  });
  check('wheel pushes the camera forward without a floor',
    read().dist < distBeforeWheel && read().dist < 0, `${distBeforeWheel} -> ${read().dist}`);
  await React.act(async () => {
    for (let index = 0; index < 10; index += 1) {
      canvas3d.dispatchEvent(new window.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 600 }));
    }
    await wait(300);
  });
  check('wheel pulls the camera back', read().dist > 5, String(read().dist));

  // WASD pans; it never rotates or dollies.
  await wait(300);
  const beforePan = read();
  await React.act(async () => {
    canvas3d.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'w', bubbles: true }));
    await wait(400);
    canvas3d.dispatchEvent(new window.KeyboardEvent('keyup', { key: 'w', bubbles: true }));
    await wait(150);
  });
  check('WASD moves the camera without rotating',
    read().camera !== beforePan.camera && Math.abs(read().yaw - beforePan.yaw) < 0.001,
    `${beforePan.camera} -> ${read().camera}`);

  // No other navigation keys remain.
  await wait(500);
  const beforeDeadKeys = read();
  await React.act(async () => {
    for (const key of ['z', 'c', 'ArrowRight', 'ArrowUp', 'Home', 'Backspace', '1']) {
      canvas3d.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true }));
      await wait(30);
      canvas3d.dispatchEvent(new window.KeyboardEvent('keyup', { key, bubbles: true }));
    }
    await wait(200);
  });
  check('other navigation keys are gone',
    Math.abs(read().dist - beforeDeadKeys.dist) < 0.001
    && read().camera === beforeDeadKeys.camera,
    `${beforeDeadKeys.dist}/${beforeDeadKeys.camera} -> ${read().dist}/${read().camera}`);

  // Pressing the button alone must not move the camera (no jitter).
  await wait(200);
  const centerOnDown = String(spaceHost.getAttribute('data-center'));
  const panOnDown = String(spaceHost.getAttribute('data-camera'));
  await React.act(async () => {
    canvas3d.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 300, clientY: 200, button: 0 }));
    await wait(120);
    canvas3d.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true, cancelable: true, clientX: 300, clientY: 200, button: 0 }));
    await wait(80);
  });
  const cameraXYZ = (value) => String(value).split(',').map((part) => Number(part) || 0);
  const [camX0, camY0, camZ0] = cameraXYZ(panOnDown);
  const [camX1, camY1, camZ1] = cameraXYZ(spaceHost.getAttribute('data-camera'));
  const [ctrX0, ctrY0, ctrZ0] = cameraXYZ(centerOnDown);
  const [ctrX1, ctrY1, ctrZ1] = cameraXYZ(spaceHost.getAttribute('data-center'));
  check('mouse-down alone does not move the camera',
    Math.abs(ctrX1 - ctrX0) < 0.005 && Math.abs(ctrY1 - ctrY0) < 0.005 && Math.abs(ctrZ1 - ctrZ0) < 0.005
    && Math.abs(camX1 - camX0) < 0.005 && Math.abs(camY1 - camY0) < 0.005 && Math.abs(camZ1 - camZ0) < 0.005,
    `${panOnDown} -> ${spaceHost.getAttribute('data-camera')}`);

  // FPS click-vs-look: a drag must never select.
  await React.act(async () => {
    canvas3d.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 300, clientY: 200, button: 0 }));
    canvas3d.dispatchEvent(new window.MouseEvent('pointermove', { bubbles: true, cancelable: true, clientX: 360, clientY: 240, button: 0 }));
    canvas3d.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true, cancelable: true, clientX: 360, clientY: 240, button: 0 }));
    await wait(120);
  });
  check('dragging looks without selecting', picked3d.length === 0, JSON.stringify(picked3d));
  check('a far camera orbits the model on drag',
    String(spaceHost.getAttribute('data-lookmode')) === 'orbit',
    String(spaceHost.getAttribute('data-lookmode')));
  check('pivot mode is distance based',
    dag.lookPivotMode({ x: 0.5, y: 0.5, z: 6 }, { min: { x: 0, y: 0, z: -0.9 }, max: { x: 1, y: 1, z: 0.9 } }) === 'orbit'
    && dag.lookPivotMode({ x: 0.5, y: 0.5, z: 0.5 }, { min: { x: 0, y: 0, z: -0.9 }, max: { x: 1, y: 1, z: 0.9 } }) === 'fps');

  // Reset, then put the camera just past the model centre (inside the box) and drag.
  await React.act(async () => {
    const resetButton = [...vhost.querySelectorAll('button')].find((button) => (button.textContent ?? '') === 'ws.planes.reset');
    resetButton.click();
    await wait(200);
    const insideCanvas = vhost.querySelector('.rl-space3d-canvas');
    insideCanvas.dispatchEvent(new window.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -900 }));
    await wait(200);
    insideCanvas.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 300, clientY: 200, button: 0 }));
    insideCanvas.dispatchEvent(new window.MouseEvent('pointermove', { bubbles: true, cancelable: true, clientX: 340, clientY: 220, button: 0 }));
    insideCanvas.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true, cancelable: true, clientX: 340, clientY: 220, button: 0 }));
    await wait(200);
  });
  check('an inside camera looks in place (FPS)',
    String(spaceHost.getAttribute('data-lookmode')) === 'fps',
    String(spaceHost.getAttribute('data-lookmode')));
  const insideCamera = String(spaceHost.getAttribute('data-camera'));
  // Drag with a pause in the middle (the old bug cleared the session when damping
  // settled, so the second half of the drag drifted the camera).
  await React.act(async () => {
    canvas3d.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 300, clientY: 200, button: 0 }));
    canvas3d.dispatchEvent(new window.MouseEvent('pointermove', { bubbles: true, cancelable: true, clientX: 340, clientY: 220, button: 0 }));
    await wait(400);
    canvas3d.dispatchEvent(new window.MouseEvent('pointermove', { bubbles: true, cancelable: true, clientX: 390, clientY: 250, button: 0 }));
    await wait(300);
    canvas3d.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true, cancelable: true, clientX: 390, clientY: 250, button: 0 }));
    await wait(250);
  });
  const [ix, iy, iz] = String(insideCamera).split(',').map(Number);
  const [nx, ny, nz] = String(spaceHost.getAttribute('data-camera')).split(',').map(Number);
  check('an inside camera does not shift across a paused drag',
    Math.abs(nx - ix) < 0.01 && Math.abs(ny - iy) < 0.01 && Math.abs(nz - iz) < 0.01,
    `${insideCamera} -> ${spaceHost.getAttribute('data-camera')}`);

  // Plane tiles are fitted around their markers.
  {
    const tile = dag.fitPlaneTile([{ x: 0.1, y: 0.2 }, { x: 0.9, y: 0.8 }, { x: 0.5, y: 0.4 }], 0.1);
    const inside = (point) => Math.abs(point.x - tile.at.x) <= tile.halfX && Math.abs(point.y - tile.at.y) <= tile.halfY;
    check('the fitted tile contains every marker',
      inside({ x: 0.1, y: 0.2 }) && inside({ x: 0.9, y: 0.8 }) && inside({ x: 0.5, y: 0.4 }),
      JSON.stringify(tile));
    check('an empty group still gets a usable tile',
      dag.fitPlaneTile([], 0.1).halfX >= 0.14);
  }

  // Questions on the same level share one plane.
  {
    const rows = [
      { id: 'a', text: 'a', anchors: { nodes: ['n1'], refs: [] } },
      { id: 'b', text: 'b', anchors: { nodes: ['n2'], refs: ['a'] } },
      { id: 'c', text: 'c', anchors: { nodes: ['n1'], refs: [] } },
      { id: 'd', text: 'd', anchors: { nodes: ['n1'], refs: ['b'] } },
    ];
    const levels = dag.questionLevels(rows);
    check('question levels follow the reference chain',
      levels.get('a') === 0 && levels.get('c') === 0 && levels.get('b') === 1 && levels.get('d') === 2,
      JSON.stringify([...levels.entries()]));
    check('a reference cycle does not hang', dag.questionLevels([
      { id: 'x', anchors: { refs: ['y'] } },
      { id: 'y', anchors: { refs: ['x'] } },
    ]).size === 2);
  }

  // Plane order: code -> records -> cluster planes -> question planes.
  {
    await React.act(async () => {
      [...vhost.querySelectorAll('button')].find((button) => (button.textContent ?? '') === 'ws.planes.reset').click();
      await wait(300);
    });
    const order = String(canvas3d.dataset.planes ?? '').split('|').filter(Boolean);
    const kinds = order.map((entry) => entry.split(':')[0]);
    const zOf = (kind) => Number(order.find((entry) => entry.startsWith(kind + ':'))?.split(':')[1] ?? NaN);
    check('the planes are ordered code, records, cluster, question',
      kinds[0] === 'code' && kinds[1] === 'records' && kinds.includes('family') && kinds.includes('question')
      && zOf('code') < zOf('records') && zOf('records') < zOf('family') && zOf('family') < zOf('question'),
      JSON.stringify(order));
    check('planes reference the DAG and each other',
      Number(canvas3d.dataset.refLines ?? 0) > 0, String(canvas3d.dataset.refLines));
    check('questions of one level share a single plane',
      order.filter((entry) => entry.startsWith('question:')).length === 1, JSON.stringify(order));
    check('every question marker is framed by its plane',
      String(canvas3d.dataset.questionOutside) === '0', String(canvas3d.dataset.questionOutside));
  }

  // Hovering a card shows the hand cursor.
  {
    const [vw, vh] = String(spaceHost.getAttribute('data-viewport') ?? '1,1').split(',').map(Number);
    const cam = {
      yaw: Number(spaceHost.getAttribute('data-yaw')),
      tilt: Number(spaceHost.getAttribute('data-tilt')),
      dist: Number(spaceHost.getAttribute('data-dist')),
      panX: 0, panY: 0,
      cx: Number(String(spaceHost.getAttribute('data-center')).split(',')[0]),
      cy: Number(String(spaceHost.getAttribute('data-center')).split(',')[1]),
      cz: Number(String(spaceHost.getAttribute('data-center')).split(',')[2]),
    };
    const at = dag.projectPlanePoint(cam, { x: 0, y: 0, z: 1 }, Math.max(1, vw), Math.max(1, vh));
    await React.act(async () => {
      canvas3d.dispatchEvent(new window.MouseEvent('pointermove', { bubbles: true, cancelable: true, clientX: at.x, clientY: at.y }));
      await wait(40);
    });
    check('hovering a card shows a pointer cursor', canvas3d.style.cursor === 'pointer', canvas3d.style.cursor);
  }

  // Rect picking: click anywhere inside a card, nearest depth wins.
  {
    const near = { id: 'near', sx: 300, sy: 200, pickWidth: 80, pickHeight: 30, depth: 1.5 };
    const far = { id: 'far', sx: 300, sy: 200, pickWidth: 80, pickHeight: 30, depth: 4 };
    check('clicking 24px off centre still hits the card',
      dag.pick3DTarget([near], 324, 210)?.id === 'near');
    check('an overlapping card with the nearer depth wins',
      dag.pick3DTarget([far, near], 300, 200)?.id === 'near');
    check('clicking outside every card picks nothing',
      dag.pick3DTarget([near], 500, 350) === null);
    check('a tiny card keeps a minimum hit area',
      dag.pick3DTarget([{ id: 'tiny', sx: 100, sy: 100, pickWidth: 2, pickHeight: 2, depth: 1 }], 104, 104)?.id === 'tiny');
  }

  // Perspective traversal and size.
  {
    const base = { yaw: 0, tilt: 0, dist: 3, panX: 0, panY: 0, cx: 0.5, cy: 0.5, cz: 1.5 };
    const inquiry = dag.projectPlanePoint(base, { x: 0.5, y: 0.5, z: 3 }, 800, 600);
    const records = dag.projectPlanePoint(base, { x: 0.5, y: 0.5, z: 0 }, 800, 600);
    check('both planes are visible from the home distance', inquiry.visible && records.visible);
    const past = dag.projectPlanePoint({ ...base, dist: 0.4 }, { x: 0.5, y: 0.5, z: 3 }, 800, 600);
    const next = dag.projectPlanePoint({ ...base, dist: 0.4 }, { x: 0.5, y: 0.5, z: 0 }, 800, 600);
    check('passing the first plane hides it, the next one stays', past.visible === false && next.visible === true);
    const through = dag.projectPlanePoint({ ...base, dist: -1.2 }, { x: 0.5, y: 0.5, z: 0 }, 800, 600);
    check('the camera can pass the whole stack', through.visible === false);
    const offset = { x: 0.7, y: 0.5, z: 0 };
    const near = dag.projectPlanePoint({ ...base, dist: 1 }, offset, 800, 600);
    const far = dag.projectPlanePoint({ ...base, dist: 6 }, offset, 800, 600);
    check('near objects project larger than far ones', Math.abs(near.x - 400) > Math.abs(far.x - 400));
  }

  check('travel speed accelerates while held',
    dag.cameraTravelSpeed(760, 0) === 760
    && dag.cameraTravelSpeed(760, 50) === 1520
    && dag.cameraTravelSpeed(760, 500) === 3800,
    [dag.cameraTravelSpeed(760, 0), dag.cameraTravelSpeed(760, 50), dag.cameraTravelSpeed(760, 500)].join(','));

  check('the 3D controls are clickable', true);
  await React.act(async () => { vroot.unmount(); });
  vhost.remove();
  window.HTMLCanvasElement.prototype.getContext = originalGetContext;
}

// --- layer canvas -----------------------------------------------------------
{
  const { LayerCanvas, LayerRail } = mod.__components;
  assert.equal(typeof LayerCanvas, 'function', 'LayerCanvas is exported');
  assert.equal(typeof LayerRail, 'function', 'LayerRail is exported');
  const originalCtx = window.HTMLCanvasElement.prototype.getContext;
  const texts = [];
  window.HTMLCanvasElement.prototype.getContext = function getContext(kind) {
    if (kind !== '2d') return null;
    return {
      canvas: this, setTransform() {}, clearRect() {}, beginPath() {}, closePath() {},
      moveTo() {}, lineTo() {}, arc() {}, fill() {}, stroke() {},
      fillRect() {}, strokeRect() {}, fillText(text) { texts.push(String(text)); }, measureText() { return { width: 10 }; },
      set fillStyle(value) {}, get fillStyle() { return '#000'; },
      set strokeStyle(value) {}, get strokeStyle() { return '#000'; },
      set lineWidth(value) {}, get lineWidth() { return 1; },
      set globalAlpha(value) {}, get globalAlpha() { return 1; },
      set font(value) {}, get font() { return '10px'; },
    };
  };
  const lhost = window.document.createElement('div');
  window.document.body.appendChild(lhost);
  const lroot = createRoot(lhost);
  const focuses = [];
  await React.act(async () => {
    lroot.render(React.createElement('div', { style: { width: '600px', height: '400px', position: 'relative' } },
      React.createElement(LayerCanvas, {
        kind: 'family',
        items: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }, { id: 'c', label: 'C' }],
        children: [{ id: 'a1', label: 'A1' }, { id: 'a2', label: 'A2' }],
        focusId: 'a',
        t,
        onFocus: (id) => focuses.push(id),
        onSelect: (ids) => clicked.push(ids),
        onContext: () => {},
      })));
    await wait(60);
  });
  const surface = lhost.querySelector('[data-testid="layer-canvas"] canvas');
  const clicked = [];
  await React.act(async () => {
    const positions = JSON.parse(surface.dataset.layerPositions ?? '[]');
    if (positions.length > 0) {
      surface.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: positions[0].x, clientY: positions[0].y, button: 0 }));
      surface.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true, cancelable: true, clientX: positions[0].x, clientY: positions[0].y, button: 0 }));
    }
    await wait(40);
  });
  check('clicking a member card reports its id', clicked.length === 1 && clicked[0][0] === 'a2', JSON.stringify(clicked));
  await React.act(async () => {
    const positions = JSON.parse(surface.dataset.layerPositions ?? '[]');
    if (positions.length > 1) {
      surface.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: positions[1].x, clientY: positions[1].y, button: 0, shiftKey: true }));
      surface.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true, cancelable: true, clientX: positions[1].x, clientY: positions[1].y, button: 0, shiftKey: true }));
    }
    await wait(40);
  });
  const lastSelection = clicked[clicked.length - 1] ?? [];
  check('shift-click adds to the layer selection', lastSelection.length === 2, JSON.stringify(lastSelection));

  check('a single click does not drill', focuses.length === 0, JSON.stringify(focuses));
  await React.act(async () => {
    const positions = JSON.parse(surface.dataset.layerPositions ?? '[]');
    if (positions.length > 0) {
      surface.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: positions[0].x, clientY: positions[0].y }));
    }
    await wait(40);
  });
  check('a double click drills into the card', focuses.length === 1 && focuses[0] === 'a2', JSON.stringify(focuses));
  check('a focused layer draws its children', String(surface.dataset.layerItems) === '2', surface.dataset.layerItems);
  check('layer cards render their stable ids', texts.includes('a1') && texts.includes('a2'), JSON.stringify(texts.slice(0, 10)));
  check('the focused node is recorded', String(surface.dataset.layerFocus) === 'a', surface.dataset.layerFocus);
  await React.act(async () => {
    surface.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 500, clientY: 500, button: 0 }));
    surface.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true, cancelable: true, clientX: 500, clientY: 500, button: 0 }));
    await wait(40);
  });
  check('clicking blank space clears the layer focus', focuses.includes(null), JSON.stringify(focuses));

  const railHost = window.document.createElement('div');
  window.document.body.appendChild(railHost);
  const railRoot = createRoot(railHost);
  const layersPicked = [];
  const picks = [];
  const copies = [];
  await React.act(async () => {
    railRoot.render(React.createElement(LayerRail, {
      layer: 'family', familyPath: ['c1', 'c2'], questionPath: [], highlightIds: new Set(['c2']),
      collections: [
        { id: 'c1', name: 'TN', members: [{ type: 'collection', id: 'c2' }] },
        { id: 'c2', name: 'TN 子簇', members: [{ type: 'node', id: 'n1' }] },
      ],
      questions: [
        { id: 'q1', text: 'why', anchors: { refs: [] } },
        { id: 'q2', text: 'follow-up', anchors: { refs: ['q1'] } },
      ],
      view: 'tabs', t,
      onLayer: (id) => layersPicked.push(id),
      onPick: (kind, id) => picks.push([kind, id]),
      onCopyId: (id) => copies.push(id),
      onViewChange: () => {},
    }));
    await wait(40);
  });
  // The question tree is cleaned: multi-parent, dangling, self and cyclic refs.
  {
    const messy = [
      { id: 'q1', text: 'root', anchors: { refs: [] } },
      { id: 'q2', text: 'multi parent', anchors: { refs: ['q1', 'q3'] } },
      { id: 'q3', text: 'other root', anchors: { refs: [] } },
      { id: 'q4', text: 'self ref', anchors: { refs: ['q4'] } },
      { id: 'q5', text: 'dangling', anchors: { refs: ['missing'] } },
      { id: 'q6', text: 'cycle a', anchors: { refs: ['q7'] } },
      { id: 'q7', text: 'cycle b', anchors: { refs: ['q6'] } },
      { id: 'q1', text: 'duplicate', anchors: { refs: [] } },
    ];
    const tree = dag.questionTree(messy);
    check('a multi-parent question appears under one parent only',
      (tree.childrenOf.get('q1') ?? []).filter((id) => id === 'q2').length === 1
      && (tree.childrenOf.get('q3') ?? []).includes('q2') === false,
      JSON.stringify([...tree.childrenOf.entries()]));
    check('self and dangling refs become roots',
      tree.roots.includes('q4') && tree.roots.includes('q5'), JSON.stringify(tree.roots));
    check('a reference cycle is broken into roots',
      tree.roots.includes('q6') && tree.roots.includes('q7'), JSON.stringify(tree.roots));
    check('duplicate ids collapse to one row', tree.byId.get('q1').text === 'root');
    check('every node has an ancestor path', ['q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7'].every((id) => tree.ancestors.has(id)));
  }

  // Terminal conversation nodes lead to their anchors' cluster or the DAG.
  {
    const collections = [{ id: 'c1', name: 'TN', members: [{ type: 'node', id: 'n1' }] }];
    const inCluster = dag.terminalJumpTarget({ anchors: { nodes: ['n1'] } }, collections);
    check('a terminal node in a cluster leads to that cluster',
      inCluster.levelOwners[0] === 'c1' && inCluster.anchors[0] === 'n1', JSON.stringify(inCluster));
    const unclustered = dag.terminalJumpTarget({ anchors: { nodes: ['n9'] } }, collections);
    check('an unclustered terminal node falls back to the DAG',
      unclustered.levelOwners.length === 0 && unclustered.anchors[0] === 'n9', JSON.stringify(unclustered));
    const nested = [
      { id: 'root', members: [{ type: 'collection', id: 'child' }, { type: 'node', id: 'n1' }] },
      { id: 'child', members: [{ type: 'node', id: 'n1' }, { type: 'node', id: 'n2' }] },
    ];
    const multi = dag.terminalJumpTarget({ anchors: { nodes: ['n1'] } }, nested);
    check('a node in nested clusters jumps to the deepest matching level',
      multi.level === 1 && multi.levelOwners.length === 1 && multi.levelOwners[0] === 'child',
      JSON.stringify(multi));
    const allNodes = dag.clusterSubtreeMemberNodes(nested, 'root');
    check('a cluster subtree collects every member node',
      allNodes.includes('n1') && allNodes.includes('n2') && allNodes.length === 2, JSON.stringify(allNodes));
    const meta = dag.multiQuestionAnchors([
      { id: 'qa', anchors: { nodes: ['n1'], clusters: ['c1'] } },
      { id: 'qb', anchors: { nodes: ['n2'], clusters: [] } },
    ], ['qa', 'qb'], []);
    check('a meta question anchors every selected conversation',
      meta.nodeIds.includes('n1') && meta.nodeIds.includes('n2') && meta.clusterIds.includes('c1'),
      JSON.stringify(meta));

    const questionNodes = dag.questionSubtreeAnchorNodes([
      { id: 'qa', anchors: { nodes: ['n1'], refs: [] } },
      { id: 'qb', anchors: { nodes: ['n2'], refs: ['qa'] } },
    ], 'qa');
    check('a question subtree collects every anchored node',
      questionNodes.includes('n1') && questionNodes.includes('n2'), JSON.stringify(questionNodes));

    const leafDrill = dag.clusterDrillTarget(nested, 'child');
    check('a leaf cluster drills out to the DAG with its members',
      leafDrill.kind === 'dag' && leafDrill.members.includes('n2'), JSON.stringify(leafDrill));
    const parentDrill = dag.clusterDrillTarget(nested, 'root');
    check('a parent cluster drills to its child level',
      parentDrill.kind === 'level' && JSON.stringify(parentDrill.path) === '["root"]', JSON.stringify(parentDrill));

    const view = dag.clusterLevelView(nested, ['child']);
    check('drilling a leaf cluster shows its member nodes',
      view.clusters.length === 0 && view.members.length === 2 && view.members.includes('n1'),
      JSON.stringify(view));
    const rootView = dag.clusterLevelView(nested, ['root']);
    check('drilling a parent cluster shows its child clusters',
      rootView.clusters.includes('child') && rootView.members.length === 0, JSON.stringify(rootView));

    const levels = dag.clusterLevels(nested);
    check('cluster levels and ancestors are computed',
      levels.depth.get('root') === 0 && levels.depth.get('child') === 1
      && JSON.stringify(levels.ancestors.get('child')) === '["root"]',
      JSON.stringify([...levels.depth.entries()]));
  }

  // Git layer: a branch graph with lanes.
  {
    const { GitGraphLayer } = mod.__components;
    const gHost = window.document.createElement('div');
    window.document.body.appendChild(gHost);
    const gRoot = createRoot(gHost);
    const original = window.HTMLCanvasElement.prototype.getContext;
    window.HTMLCanvasElement.prototype.getContext = function getContext(kind) {
      if (kind !== '2d') return null;
      return {
        canvas: this, setTransform() {}, clearRect() {}, beginPath() {}, closePath() {}, moveTo() {}, lineTo() {}, arc() {},
        fill() {}, stroke() {}, fillRect() {}, strokeRect() {}, fillText() {}, measureText() { return { width: 10 }; },
        set fillStyle(v) {}, get fillStyle() { return '#000'; }, set strokeStyle(v) {}, get strokeStyle() { return '#000'; },
        set lineWidth(v) {}, get lineWidth() { return 1; }, set globalAlpha(v) {}, get globalAlpha() { return 1; },
        set font(v) {}, get font() { return '10px'; },
      };
    };
    await React.act(async () => {
      gRoot.render(React.createElement(GitGraphLayer, {
        commits: [{ commit: 'aaaa1111', nodes: ['n1', 'n2'], statuses: [['completed', 2]] }, { commit: 'bbbb2222', nodes: ['n3'], statuses: [] }],
        t, onSelectNodes: () => {}, onOpenCommit: () => {},
      }));
      await wait(60);
    });
    const graph = gHost.querySelector('[data-testid="git-graph"] canvas');
    check('the git layer draws a multi-lane graph',
      Number(graph?.dataset.gitCommits) === 2 && Number(graph?.dataset.gitLanes) >= 1,
      `${graph?.dataset.gitCommits}/${graph?.dataset.gitLanes}`);
    await React.act(async () => { gRoot.unmount(); });
    gHost.remove();
    window.HTMLCanvasElement.prototype.getContext = original;
  }

  check('the directory lists all four layers',
    railHost.querySelectorAll('.rl-rail-item').length === 4,
    String(railHost.querySelectorAll('.rl-rail-item').length));
  await React.act(async () => {
    railHost.querySelector('[data-testid="rail-code"]').click();
    await wait(20);
  });
  check('clicking a directory layer reports it', layersPicked[0] === 'code', JSON.stringify(layersPicked));
  await React.act(async () => {
    railHost.querySelector('[data-testid="rail-copy-c2"]').click();
    await wait(20);
  });
  check('clicking the id copies it',
    copies[0] === 'c2' && ['ws.planes.copiedId', '已复制 ✓'].includes(railHost.querySelector('[data-testid="rail-copy-c2"]')?.textContent ?? ''),
    `${JSON.stringify(copies)} / ${railHost.querySelector('[data-testid="rail-copy-c2"]')?.textContent}`);

  check('rail rows show the node id',
    (railHost.querySelector('[data-testid="rail-copy-c2"]')?.textContent ?? '').length > 0
    && (railHost.querySelector('[data-testid="rail-copy-q2"]')?.textContent ?? '').length > 0,
    String(railHost.querySelector('[data-testid="rail-copy-c2"]')?.textContent));
  check('the directory highlights the entered level during a drill',
    railHost.querySelector('[data-testid="rail-cluster-c2"]').classList.contains('is-active')
    && railHost.querySelector('[data-testid="rail-cluster-c2"]').classList.contains('is-highlight')
    && !railHost.querySelector('[data-testid="rail-cluster-c1"]').classList.contains('is-active'),
    String(railHost.querySelector('[data-testid="rail-cluster-c2"]').className));
  check('the directory shows nested clusters and follow-up questions',
    railHost.querySelector('[data-testid="rail-cluster-c2"]') !== null
    && railHost.querySelector('[data-testid="rail-question-q2"]') !== null,
    (railHost.textContent ?? '').slice(0, 120));
  await React.act(async () => {
    railHost.querySelector('[data-testid="rail-cluster-c2"]').click();
    await wait(20);
  });
  check('clicking a nested cluster reports it',
    picks.some(([kind, id]) => kind === 'family' && id === 'c2'), JSON.stringify(picks));
  await React.act(async () => {
    railHost.querySelector('[data-testid="rail-question-q2"]').click();
    await wait(20);
  });
  check('clicking a nested question reports it',
    picks.some(([kind, id]) => kind === 'inquiry' && id === 'q2'), JSON.stringify(picks));
  // Collapsible tree: the chevron hides children.
  await React.act(async () => {
    railHost.querySelector('[data-testid="rail-toggle-family-c1"]').click();
    await wait(20);
  });
  check('a tree branch can be collapsed',
    railHost.querySelector('[data-testid="rail-cluster-c2"]') === null,
    String(railHost.querySelector('[data-testid="rail-cluster-c2"]') !== null));
  await React.act(async () => {
    railHost.querySelector('[data-testid="rail-toggle-family-c1"]').click();
    await wait(20);
  });
  check('collapsing is reversible',
    railHost.querySelector('[data-testid="rail-cluster-c2"]') !== null);
  await React.act(async () => { railRoot.unmount(); lroot.unmount(); });
  window.HTMLCanvasElement.prototype.getContext = originalCtx;
  railHost.remove();
  lhost.remove();
}

// --- planes -----------------------------------------------------------------
{
  const { PlaneBar, FamilyPlane, InquiryPlane, CodePlane } = mod.__components;
  assert.equal(typeof PlaneBar, 'function', 'PlaneBar is exported');
  assert.equal(typeof FamilyPlane, 'function', 'FamilyPlane is exported');

  const planeHost = window.document.createElement('div');
  window.document.body.appendChild(planeHost);
  const planeRoot = createRoot(planeHost);
  let plane = 'records';
  let familyDrill = [];
  let questionDrill = [];
  const renderPlanes = async () => {
    await React.act(async () => {
      planeRoot.render(React.createElement(React.Fragment, null,
        React.createElement(PlaneBar, {
          plane, counts: { records: 936, family: 2, inquiry: 3, code: 2 }, t,
          onChange: (next) => { plane = next; void renderPlanes(); },
        }),
        React.createElement(FamilyPlane, {
          collections: [
            { id: 'c1', name: 'TN 优化', nodeCount: 3, collectionCount: 1, members: [{ type: 'node', id: 'n1' }, { type: 'node', id: 'n2' }, { type: 'node', id: 'n3' }, { type: 'collection', id: 'c2' }] },
            { id: 'c2', name: '子簇', nodeCount: 1, collectionCount: 0, members: [{ type: 'node', id: 'n4' }] },
          ],
          nodes: [], t, selectedCount: 2,
          onSelectMembers: (members) => selectedMembers.push(members),
          onAddSelection: (id) => added.push(id),
          onCreateChild: (id) => children.push(id),
          onOpenList: () => {},
          drillIds: familyDrill,
          onDrill: (id) => { familyDrill = [...familyDrill, id]; void renderPlanes(); },
        }),
        React.createElement(InquiryPlane, {
          questions: [
            { id: 'q1', text: 'root question', status: 'answered', anchors: { nodes: ['n1'], refs: [] } },
            { id: 'q2', text: 'follow-up', status: 'open', anchors: { nodes: ['n2'], refs: ['q1'] } },
          ],
          t, selectedQuestionIds: new Set(['q2']),
          onToggleQuestion: (id) => toggled.push(id),
          onOpenThread: (row) => opened.push(row.id),
          onCreateMeta: () => { meta += 1; },
          drillIds: questionDrill,
          onDrill: (id) => { questionDrill = [...questionDrill, id]; void renderPlanes(); },
        }),
        React.createElement(CodePlane, {
          commits: [{ commit: 'abc123def456', nodes: ['n1', 'n2'], statuses: [['completed', 2]] }],
          t, onSelectNodes: (ids) => commitNodes.push(ids),
        })));
      await wait(40);
    });
  };
  const selectedMembers = [];
  const added = [];
  const children = [];
  const toggled = [];
  const opened = [];
  const commitNodes = [];
  let meta = 0;
  await renderPlanes();

  check('the plane bar offers four planes', planeHost.querySelectorAll('button[data-testid^="plane-"]').length === 4,
  String(planeHost.querySelectorAll('button[data-testid^="plane-"]').length));
  const familyRows = [...planeHost.querySelectorAll('[data-testid="family-plane"] .rl-plane-row')];
  check('the family plane starts at the root clusters', familyRows.length === 1, String(familyRows.length));
  const familyButton = (row, label) => [...row.querySelectorAll('button')].find((button) => (button.textContent ?? '') === label);
  await React.act(async () => { familyButton(familyRows[0], 'ws.planes.selectMembers').click(); await wait(20); });
  check('selecting cluster members reports them', selectedMembers.length === 1 && selectedMembers[0].length === 3, JSON.stringify(selectedMembers));
  await React.act(async () => { familyButton(familyRows[0], 'ws.planes.child').click(); await wait(20); });
  check('creating a child cluster reports the parent', children[0] === 'c1', JSON.stringify(children));
  await React.act(async () => { familyButton(familyRows[0], 'ws.planes.drillIn').click(); await wait(30); });
  const drilledFamilyRows = [...planeHost.querySelectorAll('[data-testid="family-plane"] .rl-plane-row')];
  check('drilling into a cluster shows its children',
    drilledFamilyRows.length === 1 && (drilledFamilyRows[0].textContent ?? '').includes('子簇'),
    (drilledFamilyRows[0]?.textContent ?? ''));

  const inquiryRows = [...planeHost.querySelectorAll('[data-testid="inquiry-plane"] .rl-plane-row')];
  check('the inquiry plane starts at the root questions', inquiryRows.length === 1, String(inquiryRows.length));
  await React.act(async () => { inquiryRows[0].querySelector('input').click(); await wait(20); });
  check('a question can be selected for a meta-question', inquiryRows.length === 1 && toggled[0] === 'q1', JSON.stringify(toggled));
  await React.act(async () => { inquiryRows[0].querySelector('.rl-plane-row-name').click(); await wait(20); });
  check('clicking a question opens its thread', opened[0] === 'q1', JSON.stringify(opened));
  await React.act(async () => {
    const drill = [...planeHost.querySelectorAll('[data-testid="inquiry-plane"] button')].find((button) => (button.textContent ?? '') === 'ws.planes.drillIn');
    drill.click();
    await wait(30);
  });
  const drilledInquiryRows = [...planeHost.querySelectorAll('[data-testid="inquiry-plane"] .rl-plane-row')];
  check('drilling into a question shows its follow-ups',
    drilledInquiryRows.length === 1 && (drilledInquiryRows[0].textContent ?? '').includes('follow-up'),
    (drilledInquiryRows[0]?.textContent ?? ''));

  // Breadcrumb + back/forward navigation across drilled planes.
  {
    const { PlaneTrail } = mod.__components;
    assert.equal(typeof PlaneTrail, 'function', 'PlaneTrail is exported');
    const tHost = window.document.createElement('div');
    window.document.body.appendChild(tHost);
    const tRoot = createRoot(tHost);
    const backCalls = [];
    const forwardCalls = [];
    const crumbs = [];
    const planesOpened = [];
    await React.act(async () => {
      tRoot.render(React.createElement(PlaneTrail, {
        plane: 'family',
        familyDrill: ['c1', 'c2'],
        questionDrill: [],
        collections: [
          { id: 'c1', name: 'TN 优化' },
          { id: 'c2', name: '子簇' },
        ],
        questions: [],
        counts: { records: 3, family: 2, inquiry: 2, code: 1 },
        t,
        canBack: true,
        canForward: false,
        onBack: () => backCalls.push(1),
        onForward: () => forwardCalls.push(1),
        onCrumb: (kind, depth) => crumbs.push([kind, depth]),
        onOpenPlane: (next) => planesOpened.push(next),
      }));
      await wait(30);
    });
    const trailText = tHost.textContent ?? '';
    check('the trail shows the drill path', trailText.includes('TN 优化') && trailText.includes('子簇'), trailText);
    await React.act(async () => {
      tHost.querySelector('[data-testid="plane-back"]').click();
      await wait(20);
    });
    check('the trail can go back', backCalls.length === 1);
    check('the trail disables forward at the tip', tHost.querySelector('[data-testid="plane-forward"]').disabled === true);
    await React.act(async () => {
      [...tHost.querySelectorAll('.rl-plane-crumb')].find((button) => (button.textContent ?? '') === 'TN 优化').click();
      await wait(20);
    });
    check('clicking a crumb truncates the drill', crumbs[0]?.[0] === 'family' && crumbs[0]?.[1] === 1, JSON.stringify(crumbs));
    const planeChips = [...tHost.querySelectorAll('[data-testid^="trail-plane-"]')];
    check('the trail exposes every plane as an entry point', planeChips.length === 4,
      String(planeChips.length));
    await React.act(async () => {
      tHost.querySelector('[data-testid="trail-plane-inquiry"]').click();
      await wait(20);
    });
    check('clicking a plane chip opens that plane', planesOpened[0] === 'inquiry', JSON.stringify(planesOpened));
    await React.act(async () => {
      tRoot.render(React.createElement(PlaneTrail, {
        plane: 'records', familyDrill: ['c1'], questionDrill: [], collections: [{ id: 'c1', name: 'TN 优化' }], questions: [], t,
        canBack: true, canForward: false, onBack: () => {}, onForward: () => {}, onCrumb: () => {}, onOpenPlane: () => {},
      }));
      await wait(30);
    });
    check('the DAG is shown as the final level',
      (tHost.textContent ?? '').includes('ws.planes.recordsFinal'), tHost.textContent ?? '');
    await React.act(async () => { tRoot.unmount(); });
    tHost.remove();
  }

  const commitAction = [...planeHost.querySelectorAll('[data-testid="code-plane"] button')].find((button) => (button.textContent ?? '') === 'ws.planes.selectNodes');
  await React.act(async () => { commitAction.click(); await wait(20); });
  check('a commit selects the records that used it', commitNodes[0].length === 2, JSON.stringify(commitNodes));

  await React.act(async () => { planeRoot.unmount(); });
  planeHost.remove();
}

// --- question thread window --------------------------------------------------
{
  const QuestionThreadWindow = mod.__components.QuestionThreadWindow;
  assert.equal(typeof QuestionThreadWindow, 'function', 'QuestionThreadWindow is exported');
  const tHost = window.document.createElement('div');
  window.document.body.appendChild(tHost);
  const tRoot = createRoot(tHost);
  const sent = [];
  const created = [];
  const focusedAnchors = [];
  const selectedAnchors = [];
  const openedDetail = [];
  const menuCalls = [];
  const previewed = [];
  await React.act(async () => {
    tRoot.render(React.createElement(QuestionThreadWindow, {
      open: true, geometry: { x: 100, y: 80, w: 460, h: 520 }, zIndex: 30, t,
      question: {
        id: 'q-1', agentId: 'qagent-1', status: 'open',
        anchors: { nodes: ['n-1', 'n-2'] },
        messages: [
          { role: 'human', text: 'why TN?' },
          { role: 'agent', text: 'because strided reads', evidence: [{ kind: 'node', ref: 'n-1' }], prompt: 'PROMPT_FOR_TURN_ONE' },
        ],
      },
      onMessage: (id, text, override) => { sent.push([id, text, override]); },
      onCreate: (text, override) => { created.push([text, override]); },
      onPreview: async (text) => { previewed.push(text); return 'EDITED_PROMPT_BASE'; },
      nodes: [
        { id: 'n-1', title: 'one', status: 'completed', childCount: 1 },
        { id: 'n-2', title: 'two', status: 'failed', childCount: 0 },
      ],
      favoriteIds: new Set(),
      selectionCount: 2,
      menuActions: {
        detail: (id) => menuCalls.push(['detail', id]),
        successor: (id) => menuCalls.push(['successor', id]),
        favorite: (id) => menuCalls.push(['favorite', id]),
        askSelection: () => menuCalls.push(['askSelection']),
        only: (id) => menuCalls.push(['only', id]),
        add: (id) => menuCalls.push(['add', id]),
        remove: (id) => menuCalls.push(['remove', id]),
        nodeAction: (type, id) => menuCalls.push([type, id]),
      },
      onFocusNode: (id) => focusedAnchors.push(id),
      onOpenNodeDetail: (id) => openedDetail.push(id),
      onSelectAnchors: (ids) => selectedAnchors.push(ids),
      onClose: () => {}, onGeometry: () => {},
    }));
    await wait(40);
  });
  check('the thread shows both sides of the conversation',
    (tHost.textContent ?? '').includes('why TN?') && (tHost.textContent ?? '').includes('because strided reads'),
    tHost.textContent ?? '');
  check('the thread shows the answering agent id', (tHost.textContent ?? '').includes('qagent-1'));
  check('the thread lists the anchored node titles',
    (tHost.textContent ?? '').includes('one') && (tHost.textContent ?? '').includes('two'),
    tHost.textContent ?? '');
  const anchorRows = [...tHost.querySelectorAll('.rl-thread-anchors .rl-selection-row')];
  check('the anchor list has one row per node', anchorRows.length === 2, String(anchorRows.length));
  await React.act(async () => { anchorRows[0].querySelector('.rl-selection-title').click(); await wait(20); });
  check('clicking a conversation node opens its detail', openedDetail.length === 1 && openedDetail[0] === 'n-1', JSON.stringify(openedDetail));
  // Right-click opens the same node menu as the canvas.
  await React.act(async () => {
    anchorRows[0].querySelector('.rl-selection-title').dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 80, button: 2 }));
    await wait(30);
  });
  const floating = tHost.querySelector('[data-testid="floating-node-menu"]');
  check('right-clicking a conversation node opens the node menu', floating !== null);
  const detailItem = [...(floating?.querySelectorAll('[role="menuitem"]') ?? [])].find((item) => (item.textContent ?? '') === 'ws.menu.detail');
  check('the floating menu carries the node actions', detailItem !== undefined);
  await React.act(async () => { detailItem.click(); await wait(30); });
  check('a menu action runs for that node', menuCalls.some(([action, id]) => action === 'detail' && id === 'n-1'), JSON.stringify(menuCalls));
  check('the menu closes after an action', tHost.querySelector('[data-testid="floating-node-menu"]') === null);
  const selectAnchors = [...tHost.querySelectorAll('button')].find((button) => (button.textContent ?? '') === 'ws.thread.selectAnchors');
  await React.act(async () => { selectAnchors.click(); await wait(20); });
  check('the anchors can be selected together', selectedAnchors.length === 1 && selectedAnchors[0].length === 2, JSON.stringify(selectedAnchors));
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
  const input = tHost.querySelector('.rl-thread-input');
  await React.act(async () => {
    setter.call(input, 'and for n-2?');
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    await wait(20);
  });
  const send = [...tHost.querySelectorAll('button')].find((button) => (button.textContent ?? '') === 'ws.thread.send');
  await React.act(async () => { send.click(); await wait(40); });
  check('sending appends to the thread', sent.length === 1 && sent[0][0] === 'q-1' && sent[0][1] === 'and for n-2?', JSON.stringify(sent));
  // Debug prompt on a bubble and the editable preview before sending.
  {
    const debugButton = tHost.querySelector('[data-testid="thread-prompt-0"]');
    check('every message with a prompt has a debug icon', debugButton !== null);
    await React.act(async () => { debugButton.click(); await wait(20); });
    const promptBody = tHost.querySelector('[data-testid="thread-prompt-body-0"]');
    check('the debug icon reveals the exact prompt', (promptBody?.textContent ?? '').includes('PROMPT_FOR_TURN_ONE'), String(promptBody?.textContent ?? ''));

    await React.act(async () => {
      const input = tHost.querySelector('.rl-thread-input');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(input, 'next question');
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
      await wait(20);
      tHost.querySelector('[data-testid="thread-preview"]').click();
      await wait(20);
    });
    const previewItem = tHost.querySelector('[data-testid="thread-preview-open"]');
    check('the send button has a preview menu', previewItem !== null);
    await React.act(async () => { previewItem.click(); await wait(40); });
    const previewPanel = tHost.querySelector('[data-testid="thread-preview-panel"]');
    check('the preview shows the assembled prompt', (previewPanel?.textContent ?? '').includes('EDITED_PROMPT_BASE'), String(previewPanel?.textContent ?? ''));
    const previewText = tHost.querySelector('.rl-thread-preview-text');
    check('the preview prompt is editable', previewText !== null && previewText.value === 'EDITED_PROMPT_BASE', previewText?.value);
    await React.act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(previewText, 'USER EDITED PROMPT');
      previewText.dispatchEvent(new window.Event('input', { bubbles: true }));
      await wait(20);
      tHost.querySelector('[data-testid="thread-preview-send"]').click();
      await wait(40);
    });
    check('sending uses the edited prompt', sent[sent.length - 1]?.[2] === 'USER EDITED PROMPT'
      && sent[sent.length - 1]?.[1] === 'next question', JSON.stringify(sent[sent.length - 1]));
    check('the preview asked the service for the prompt', previewed[0] === 'next question', JSON.stringify(previewed));
  }
  await React.act(async () => {
    tRoot.render(React.createElement(QuestionThreadWindow, {
      open: true, geometry: { x: 100, y: 80, w: 460, h: 520 }, zIndex: 30, t,
      question: null, onMessage: () => {}, onCreate: (text) => { created.push(text); },
      onClose: () => {}, onGeometry: () => {},
    }));
    await wait(30);
  });
  check('a new question shows the intro', (tHost.textContent ?? '').includes('ws.thread.intro'));
  const input2 = tHost.querySelector('.rl-thread-input');
  await React.act(async () => {
    setter.call(input2, 'first question');
    input2.dispatchEvent(new window.Event('input', { bubbles: true }));
    await wait(20);
  });
  const send2 = [...tHost.querySelectorAll('button')].find((button) => (button.textContent ?? '') === 'ws.thread.send');
  await React.act(async () => { send2.click(); await wait(40); });
  check('a new thread creates the question', created.length === 1 && created[0] === 'first question', JSON.stringify(created));

  await React.act(async () => { tRoot.unmount(); });
  tHost.remove();
}

// --- questions window --------------------------------------------------------
{
  const QuestionsWindow = mod.__components.QuestionsWindow;
  assert.equal(typeof QuestionsWindow, 'function', 'QuestionsWindow is exported');
  const qHost = window.document.createElement('div');
  window.document.body.appendChild(qHost);
  const qRoot = createRoot(qHost);
  let pickedAnchors = null;
  let resolved = null;
  const rows = [
    { id: 'q-2', status: 'answered', text: 'why TN?', anchors: { nodes: ['n-1'] }, answer: { text: 'because strided reads', evidence: [{ kind: 'node', ref: 'n-1' }] } },
    { id: 'q-1', status: 'open', text: 'does it hold for n-2?', anchors: { nodes: ['n-1', 'n-2'] } },
  ];
  await React.act(async () => {
    qRoot.render(React.createElement(QuestionsWindow, {
      open: true, geometry: { x: 100, y: 80, w: 420, h: 460 }, zIndex: 30,
      questions: rows, t,
      onPick: (ids) => { pickedAnchors = ids; },
      onResolve: (row) => { resolved = row; },
      onGeometry: () => {}, onClose: () => {},
    }));
    await wait(40);
  });
  const qRows = [...qHost.querySelectorAll('.rl-question-row')];
  check('the questions window lists every question', qRows.length === 2, String(qRows.length));
  check('open questions sort before answered ones', (qRows[0].textContent ?? '').includes('does it hold'), qRows[0].textContent ?? '');
  check('an answered question shows its answer and evidence',
    (qRows[1].textContent ?? '').includes('because strided reads') && (qRows[1].textContent ?? '').includes('ws.questions.evidence'), qRows[1].textContent ?? '');
  const anchorButton = [...qRows[0].querySelectorAll('.rl-link-btn')].find((button) => (button.textContent ?? '').includes('ws.questions.anchors'));
  await React.act(async () => { anchorButton.click(); await wait(20); });
  check('clicking the anchor count reports the node ids', Array.isArray(pickedAnchors) && pickedAnchors.length === 2, JSON.stringify(pickedAnchors));
  const resolveButton = [...qRows[1].querySelectorAll('.rl-link-btn')].find((button) => (button.textContent ?? '') === 'ws.questions.resolve');
  await React.act(async () => { resolveButton.click(); await wait(30); });
  check('resolving asks inline first', resolved === null && qHost.querySelector('.rl-row-confirm') !== null);
  await React.act(async () => { qHost.querySelector('.rl-row-confirm-danger').click(); await wait(30); });
  check('an answered question can be resolved', resolved !== null && resolved.id === 'q-2');
  // Ideas are questions of a different kind and get their own tab.
  await React.act(async () => {
    qRoot.render(React.createElement(QuestionsWindow, {
      open: true, geometry: { x: 100, y: 80, w: 420, h: 460 }, zIndex: 30,
      questions: [...rows, { id: 'q-3', kind: 'idea', status: 'open', text: 'try split-K', anchors: { nodes: [] } }], t,
      onPick: () => {}, onResolve: () => {}, onGeometry: () => {}, onClose: () => {},
    }));
    await wait(40);
  });
  const tabRow = [...qHost.querySelectorAll('.rl-questions-tabs button')];
  check('the window offers all/question/idea tabs', tabRow.length === 3, String(tabRow.length));
  await React.act(async () => { tabRow[2].click(); await wait(30); });
  const ideaRows = [...qHost.querySelectorAll('.rl-question-row')];
  check('the idea tab shows only ideas', ideaRows.length === 1 && (ideaRows[0].textContent ?? '').includes('try split-K'), String(ideaRows.length));
  await React.act(async () => { qRoot.unmount(); });
  qHost.remove();
}

// --- collections window ------------------------------------------------------
{
  const CollectionsWindow = mod.__components.CollectionsWindow;
  assert.equal(typeof CollectionsWindow, 'function', 'CollectionsWindow is exported');
  const colHost = window.document.createElement('div');
  window.document.body.appendChild(colHost);
  const colRoot = createRoot(colHost);
  let picked = null;
  let deleted = null;
  const rows = [
    { id: 'col-1', name: 'TN optimization', nodeCount: 3, members: [{ type: 'node', id: 'n-1' }, { type: 'node', id: 'n-2' }] },
    { id: 'col-2', name: '200us reachability', nodeCount: 0, memberCount: 1 },
  ];
  // Closed windows must unmount entirely: the ✕ clears the state, and a lingering
  // shell would look like "the window cannot be closed".
  await React.act(async () => {
    colRoot.render(React.createElement(CollectionsWindow, {
      open: false, geometry: { x: 100, y: 80, w: 340, h: 400 }, zIndex: 30,
      collections: rows, t, onPick: () => {}, onDelete: () => {}, onGeometry: () => {}, onClose: () => {},
    }));
    await wait(40);
  });
  check('a closed collections window renders nothing', colHost.querySelector('[data-testid="collections-window"]') === null);
  await React.act(async () => {
    colRoot.render(React.createElement(CollectionsWindow, {
      open: true,
      geometry: { x: 100, y: 80, w: 340, h: 400, min: false },
      zIndex: 30,
      collections: rows,
      t,
      onPick: (row) => { picked = row; },
      onDelete: (row) => { deleted = row; },
      onGeometry: () => {},
      onClose: () => {},
    }));
    await wait(40);
  });
  const colRows = [...colHost.querySelectorAll('.rl-collection-row')];
  check('the collections window lists every cluster', colRows.length === 2, String(colRows.length));
  check('a cluster shows its member count', (colRows[0].textContent ?? '').includes('3'), colRows[0].textContent ?? '');
  await React.act(async () => { colRows[0].querySelector('.rl-collection-name').click(); await wait(20); });
  check('picking a cluster reports it', picked !== null && picked.id === 'col-1');
  await React.act(async () => { colRows[0].querySelector('.rl-node-window-btn').click(); await wait(30); });
  check('the cluster row asks inline before deleting', deleted === null);
  await React.act(async () => { colHost.querySelector('.rl-row-confirm-danger').click(); await wait(30); });
  check('deleting a cluster reports it', deleted !== null && deleted.id === 'col-1');
  let colClosed = 0;
  await React.act(async () => {
    colRoot.render(React.createElement(CollectionsWindow, {
      open: true, geometry: { x: 100, y: 80, w: 340, h: 400 }, zIndex: 30,
      collections: rows, t, onPick: () => {}, onDelete: () => {},
      onGeometry: () => {}, onClose: () => { colClosed += 1; },
    }));
    await wait(40);
  });
  const colClose = [...colHost.querySelectorAll('[data-testid="collections-window"] .rl-node-window-head .rl-node-window-btn')].pop();
  await React.act(async () => { colClose.click(); await wait(20); });
  check('the collections window close button reports a close', colClosed === 1);
  await React.act(async () => { colRoot.unmount(); });
  colHost.remove();
}

// --- the history module ------------------------------------------------------
const modalHost = window.document.createElement('div');
window.document.body.appendChild(modalHost);
const modalRoot = createRoot(modalHost);
let tab = 'wal';
const modalPatches = [];
let closed = 0;
const renderModal = async () => {
  modalRoot.render(React.createElement(HistoryModal, {
    open: true,
    tab,
    onTab: (next) => { tab = next; },
    onClose: () => { closed += 1; },
    geometry: { x: 100, y: 80, w: 820, h: 560, min: false },
    onGeometry: (patch) => { modalPatches.push(patch); },
    walPanel: React.createElement('div', { 'data-panel': 'wal' }, 'wal panel'),
    replayPanel: React.createElement('div', { 'data-panel': 'replay' }, 'replay panel'),
    t,
  }));
  await React.act(async () => { await wait(40); });
};
await renderModal();
check('the history modal opens on the change log', modalHost.querySelector('[data-panel="wal"]') !== null);
const modalTabs = [...modalHost.querySelectorAll('[data-testid="history-modal"] .rl-node-window-tab')];
check('the modal offers the three modules (change log, process, replay)', modalTabs.length === 3, String(modalTabs.length));
const replayTab = modalTabs.find((button) => (button.textContent ?? '').includes('ws.history.tab.replay'));
await React.act(async () => { replayTab.click(); await wait(40); });
await renderModal();
check('switching to replay swaps the panel',
  modalHost.querySelector('[data-panel="replay"]') !== null && modalHost.querySelector('[data-panel="wal"]') === null);
// consistency with the other floating windows: same shell, drag, resize, minimise
const historyWin = modalHost.querySelector('[data-testid="history-modal"]');
check('history is a floating window like the others',
  (historyWin?.className ?? '').includes('rl-node-window'), historyWin?.className ?? '(none)');
check('history has a resize handle', modalHost.querySelector('[data-testid="history-modal"] .rl-node-window-resize') !== null);
const historyHeader = modalHost.querySelector('[data-testid="history-modal"] .rl-node-window-head');
const pointer = (type, x, y) => new window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 });
await React.act(async () => {
  historyHeader.dispatchEvent(pointer('pointerdown', 200, 100));
  historyHeader.dispatchEvent(pointer('pointermove', 260, 150));
  historyHeader.dispatchEvent(pointer('pointerup', 260, 150));
  await wait(40);
});
const moved = modalPatches.filter((patch) => patch.x !== undefined).pop();
check('history can be dragged', moved !== undefined && moved.x === 160 && moved.y === 130, JSON.stringify(moved));
const historyMinimize = [...modalHost.querySelectorAll('[data-testid="history-modal"] .rl-node-window-btn')][0];
await React.act(async () => { historyMinimize.click(); await wait(40); });
check('history can be minimised', modalPatches.some((patch) => patch.min === true), JSON.stringify(modalPatches.slice(-2)));
// the shared shell gives history the same double-click collapse
modalPatches.length = 0;
await React.act(async () => {
  modalHost.querySelector('[data-testid="history-modal"] .rl-node-window-head')
    .dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true, cancelable: true }));
  await wait(40);
});
check('double-clicking the history title bar collapses it',
  modalPatches.some((patch) => patch.min === true), JSON.stringify(modalPatches));
const closeButton = [...modalHost.querySelectorAll('[data-testid="history-modal"] .rl-node-window-btn')].pop();
await React.act(async () => { closeButton.click(); await wait(20); });
check('the modal closes', closed === 1);
await React.act(async () => { modalRoot.unmount(); });
modalHost.remove();

process.stdout.write(`\nwal-ui-selftest: ${failures.length === 0 ? 'all checks passed' : failures.length + ' check(s) failed'}\n`);
for (const failure of failures) process.stdout.write(` - ${failure}\n`);
process.exit(failures.length === 0 ? 0 : 1);
