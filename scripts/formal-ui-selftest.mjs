#!/usr/bin/env node
/**
 * Formal workbench UI probe: renders the real component against a stubbed
 * operator/command transport and checks the human-AI review interaction:
 * selection -> explanation request, AI draft action, and the human verdict.
 */
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/?project=p1&tab=dag', pretendToBeVisual: true });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
globalThis.localStorage = dom.window.localStorage;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Node = dom.window.Node;
globalThis.CustomEvent = dom.window.CustomEvent;
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.__METAINFER_OPERATOR_TOKEN__ = 'formal-ui-token';
dom.window.__METAINFER_TEST__ = true;

const React = (await import('react')).default;
const { createRoot } = await import('react-dom/client');

let checks = 0;
const failures = [];
function check(name, condition, detail = '') {
  checks += 1;
  if (condition) console.log(`ok   ${name}`);
  else failures.push(name + (detail ? ': ' + detail : ''));
}
const wait = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));

let target = {
  id: 'ft-one', projectId: 'p1', nodeId: 'n-1', nodeTitle: 'kernel node', title: 'review',
  commit: 'c0ffee12', requirement: 'check kernel', status: 'reviewing', revision: 2,
  source: { path: 'kernel.cu', text: 'kernel body', origin: 'worktree', at: 1 },
  disasm: { path: 'kernel.ptx', text: '.entry k() { ret; }', origin: 'worktree', at: 1 },
  model: { text: 'model text', author: 'agent', revision: 1, at: 1, rationale: '' },
  spec: { text: 'spec text', author: 'agent', revision: 1, at: 1, rationale: '' },
  messages: [{ role: 'human', kind: 'explain', text: 'please explain', pane: 'disasm', selection: '.entry k()', at: 1 }],
  miningMessages: [{ role: 'agent', kind: 'chat', text: 'initial mining context', at: 1 }],
  checkpoints: [{ id: 'cp-ui1', pointId: 'vpt-one', pointRevision: 1, pointStatus: 'published', stale: false, title: 'ui checkpoint', category: 'concurrency', kind: 'risk', description: 'desc', evidence: 'line 1', suggestedObligation: 'prove it', severity: 'high', confidence: 'medium', status: 'proposed', patternId: 'chk-race', references: [] }],
  direction: '', reviews: [], pending: null, error: null, agentSessionId: '', createdAt: 1, updatedAt: 2,
};
const calls = [];
let libraryPoints = [
  { id: 'vpt-one', title: 'ui checkpoint', status: 'published', kind: 'risk', category: 'concurrency', revision: 1, description: 'desc', evidence: 'line 1', obligation: 'prove it', source: { targetId: 'ft-one', nodeId: 'n-1', commit: 'c0ffee12' }, usageCount: 0, usage: [], references: [] },
  { id: 'vpt-two', title: 'race pattern', status: 'draft', kind: 'risk', category: 'concurrency', revision: 1, description: 'race desc', evidence: 'line 2', obligation: 'prove race freedom', source: null, usageCount: 0, usage: [], references: [] },
];
let libraryChat = { projectId: 'p1', sessionId: '', sourceTargetId: null, messages: [{ role: 'agent', kind: 'chat', text: 'initial library context', at: 1 }], pending: null };
globalThis.fetch = async (url, init = {}) => {
  const path = String(url);
  if (path.includes('operator/credential')) {
    return { ok: true, status: 200, json: async () => ({ ok: true, data: { token: 'formal-ui-token', issuedAt: Date.now() } }), text: async () => '{}' };
  }
  if (!path.includes('commands')) return { ok: false, status: 404, json: async () => ({ ok: false, error: 'not found' }), text: async () => '' };
  const body = JSON.parse(String(init.body ?? '{}'));
  calls.push(body);
  const command = body.type;
  if (command === 'formal.list') {
    return { ok: true, status: 200, json: async () => ({ ok: true, data: { projectId: 'p1', targets: [{ id: target.id, nodeId: target.nodeId, nodeTitle: target.nodeTitle, title: target.title, status: target.status, pending: null, hasSpec: true, hasModel: true, updatedAt: 2 }] } }), text: async () => '{}' };
  }
  if (command === 'formal.get') {
    return { ok: true, status: 200, json: async () => ({ ok: true, data: target }), text: async () => '{}' };
  }
  if (command === 'formal.files') {
    return { ok: true, status: 200, json: async () => ({ ok: true, data: { available: true, files: [{ path: 'kernel.cu', size: 11, ext: '.cu' }, { path: 'kernel.ptx', size: 20, ext: '.ptx' }], commit: 'c0ffee12', worktreePath: '/tmp' } }), text: async () => '{}' };
  }
  if (command === 'formal.draft') {
    target = { ...target, model: { ...target.model, text: 'AI model draft', author: 'agent' }, spec: { ...target.spec, text: 'AI spec draft', author: 'agent' }, pending: null };
    return { ok: true, status: 200, json: async () => ({ ok: true, data: { target } }), text: async () => '{}' };
  }
  if (command === 'formal.explain') {
    target = { ...target, messages: [...target.messages, { role: 'agent', kind: 'explain', text: 'explained: ' + (body.selection ?? '') }], pending: null };
    return { ok: true, status: 200, json: async () => ({ ok: true, data: { target } }), text: async () => '{}' };
  }
  if (command === 'formal.link') {
    const point = libraryPoints.find((row) => row.id === body.pointId);
    if (point === undefined) return { ok: false, status: 404, json: async () => ({ ok: false, error: 'missing point' }), text: async () => '{}' };
    const existing = (target.checkpoints ?? []).find((row) => row.pointId === point.id);
    if (existing === undefined) {
      target = { ...target, checkpoints: [...(target.checkpoints ?? []), { id: 'tvl-two', pointId: point.id, pointRevision: point.revision, pointStatus: point.status, stale: false, title: point.title, category: point.category, kind: point.kind, description: point.description, evidence: point.evidence, suggestedObligation: point.obligation, severity: 'medium', confidence: 'medium', status: 'proposed', references: [] }] };
    } else {
      target = { ...target, checkpoints: (target.checkpoints ?? []).map((row) => row.pointId === point.id ? { ...row, pointRevision: point.revision, pointStatus: point.status, stale: false } : row) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, data: { target } }), text: async () => '{}' };
  }
  if (command === 'library.list') {
    return { ok: true, status: 200, json: async () => ({ ok: true, data: { points: libraryPoints } }), text: async () => '{}' };
  }
  if (command === 'library.review') {
    libraryPoints = libraryPoints.map((row) => row.id === body.pointId ? { ...row, status: body.decision } : row);
    const point = libraryPoints.find((row) => row.id === body.pointId);
    return { ok: true, status: 200, json: async () => ({ ok: true, data: { point } }), text: async () => '{}' };
  }
  if (command === 'library.chat.get') {
    return { ok: true, status: 200, json: async () => ({ ok: true, data: { chat: libraryChat } }), text: async () => '{}' };
  }
  if (command === 'library.chat.send') {
    libraryChat = { ...libraryChat, sourceTargetId: body.sourceTargetId ?? null, messages: [...libraryChat.messages, { role: 'human', kind: 'chat', text: body.text, at: 1 }, { role: 'agent', kind: 'chat', text: 'search done', at: 1 }], pending: null };
    return { ok: true, status: 200, json: async () => ({ ok: true, data: { chat: libraryChat } }), text: async () => '{}' };
  }
  if (command === 'formal.checkpoint.review') {
    target = { ...target, checkpoints: (target.checkpoints ?? []).map((row) => row.id === body.checkpointId ? { ...row, status: body.status } : row) };
    return { ok: true, status: 200, json: async () => ({ ok: true, data: { target } }), text: async () => '{}' };
  }
  if (command === 'formal.review') {
    target = { ...target, status: body.decision, reviews: [{ decision: body.decision, note: body.note ?? '' }], pending: null };
    return { ok: true, status: 200, json: async () => ({ ok: true, data: { target } }), text: async () => '{}' };
  }
  return { ok: true, status: 200, json: async () => ({ ok: true, data: { target } }), text: async () => '{}' };
};

// module loader (same convention as the other UI probes)
let factory = null;
dom.window.__ModuleLoader__ = { load({ factory: captured }) { factory = captured; } };
await import('../client.js?formal-ui-selftest=1');
const mod = factory((id) => {
  if (id === 'react') return React;
  throw new Error('unexpected require(' + id + ')');
});
const FormalWorkbenchWindow = mod.__components.FormalWorkbenchWindow;
assert.equal(typeof FormalWorkbenchWindow, 'function', 'FormalWorkbenchWindow is exported');
const t = (key, vars) => (vars ? key + ':' + JSON.stringify(vars) : key);

const host = document.createElement('div');
document.body.appendChild(host);
const root = createRoot(host);
await React.act(async () => {
  root.render(React.createElement(FormalWorkbenchWindow, {
    open: true,
    geometry: { x: 10, y: 10, w: 1200, h: 800, min: false, z: 110 },
    zIndex: 110, projectId: 'p1', nodes: [{ id: 'n-1', title: 'kernel node' }], t,
    onGeometry: () => {}, onRaise: () => {}, onClose: () => {},
  }));
  await wait(150);
});
check('the workbench lists targets and opens the first one', calls.some((call) => call.type === 'formal.list') && calls.some((call) => call.type === 'formal.get'));
const source = host.querySelector('[data-testid="formal-source"]');
const disasm = host.querySelector('[data-testid="formal-disasm"]');
check('the workbench shell contains the header and footer', (() => {
  const shell = host.querySelector('.rl-fw');
  return shell !== null && shell.querySelector('.rl-fw-top') !== null && shell.querySelector('.rl-fw-footer') !== null;
})());

check('the workbench shows source, disassembly and formal drafts',
  source?.value === 'kernel body' && disasm?.value.includes('.entry') && host.querySelector('[data-testid="formal-model"]')?.value === 'model text'
  && host.querySelector('[data-testid="formal-spec"]')?.value === 'spec text');
check('the workbench shows the target metadata', (host.querySelector('[data-testid="formal-status"]')?.textContent ?? '').includes('ft-one'));

// Selection on the disassembly + "Explain selection" sends the pane and text.
await React.act(async () => {
  host.querySelector('[data-testid="formal-tab-disasm"]').click();
  await wait(30);
});
await React.act(async () => {
  disasm.focus();
  disasm.setSelectionRange(0, 10);
  disasm.dispatchEvent(new window.Event('select', { bubbles: true }));
  await wait(30);
});
check('selecting disassembly text shows the selection bar', (host.querySelector('[data-testid="formal-selection"]')?.textContent ?? '').includes('.entry'));
await React.act(async () => {
  host.querySelector('[data-testid="formal-explain"]').click();
  await wait(60);
});
const explainCall = calls.find((call) => call.type === 'formal.explain');
check('explain sends the selected pane and text to the backend', explainCall?.pane === 'disasm' && explainCall?.selection === '.entry k()', JSON.stringify(explainCall));

// AI draft action.
await React.act(async () => {
  host.querySelector('[data-testid="formal-ai-draft"]').click();
  await wait(60);
});
check('AI draft action triggers the draft command', calls.some((call) => call.type === 'formal.draft'));

// Human approval with a note.
const note = host.querySelector('[data-testid="formal-review-note"]');
await React.act(async () => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(note, 'looks good');
  note.dispatchEvent(new window.Event('input', { bubbles: true }));
  await wait(20);
});
await React.act(async () => {
  const approve = host.querySelector('[data-testid="formal-approve"]');
  check('approve is enabled when both drafts exist', approve.disabled === false);
  approve.click();
  await wait(60);
});
const reviewCall = calls.find((call) => call.type === 'formal.review');
check('human approval sends the decision and note', reviewCall?.decision === 'approved' && reviewCall?.note === 'looks good', JSON.stringify(reviewCall));

await React.act(async () => {
  host.querySelector('[data-testid="formal-view-checkpoints"]').click();
  await wait(60);
});
check('the panel lists the target checkpoints',
  (host.querySelector('[data-testid="formal-checkpoint-cp-ui1"]')?.textContent ?? '').includes('ui checkpoint'));
await React.act(async () => {
  host.querySelector('[data-testid="formal-checkpoint-accept-cp-ui1"]').click();
  await wait(60);
});
const checkpointCall = calls.find((call) => call.type === 'formal.checkpoint.review');
check('accepting a checkpoint sends the human triage decision',
  checkpointCall?.checkpointId === 'cp-ui1' && checkpointCall?.status === 'accepted', JSON.stringify(checkpointCall));
await wait(80);
check('the target panel searches the global library', calls.some((call) => call.type === 'library.list') && (host.querySelector('[data-testid="formal-library-result-vpt-two"]')?.textContent ?? '').includes('race pattern'));
await React.act(async () => {
  host.querySelector('[data-testid="formal-library-attach-vpt-two"]').click();
  await wait(60);
});
const linkCall = calls.find((call) => call.type === 'formal.link');
check('a library point can be linked to the target',
  linkCall?.pointId === 'vpt-two' && (host.querySelector('[data-testid="formal-checkpoint-list"]')?.textContent ?? '').includes('race pattern'), JSON.stringify(linkCall));

await React.act(async () => root.unmount());
host.remove();

// The library workbench: global points + project chat with an optional source target.
const LibraryWorkbenchWindow = mod.__components.LibraryWorkbenchWindow;
assert.equal(typeof LibraryWorkbenchWindow, 'function', 'LibraryWorkbenchWindow is exported');
const libraryHost = document.createElement('div');
document.body.appendChild(libraryHost);
const libraryRoot = createRoot(libraryHost);
await React.act(async () => {
  libraryRoot.render(React.createElement(LibraryWorkbenchWindow, {
    open: true,
    geometry: { x: 10, y: 10, w: 1400, h: 840, min: false, z: 115 },
    zIndex: 115, projectId: 'p1', t,
    onGeometry: () => {}, onRaise: () => {}, onClose: () => {},
  }));
  await wait(220);
});
check('the library workbench loads targets, chat and the global library',
  calls.some((call) => call.type === 'formal.list') && calls.some((call) => call.type === 'library.chat.get') && calls.some((call) => call.type === 'library.list'));
check('the library workbench shell wraps chat and the global point rail', (() => {
  const shell = libraryHost.querySelector('.rl-mw');
  return shell !== null && shell.querySelector('.rl-mw-chat') !== null && shell.querySelector('.rl-mw-panel') !== null
    && shell.querySelector('[data-testid="library-points"]') !== null
    && libraryHost.querySelector('[data-testid="library-source-select"]') !== null;
})());
check('the library workbench shows the persisted library chat',
  (libraryHost.querySelector('[data-testid="library-messages"]')?.textContent ?? '').includes('initial library context'));
check('the library workbench lists global verification points',
  (libraryHost.querySelector('[data-testid="library-point-vpt-one"]')?.textContent ?? '').includes('ui checkpoint')
  && (libraryHost.querySelector('[data-testid="library-point-vpt-two"]')?.textContent ?? '').includes('race pattern'));
await React.act(async () => {
  libraryHost.querySelector('[data-testid="library-quick-search"]').click();
  await wait(100);
});
const libraryChatCall = calls.find((call) => call.type === 'library.chat.send');
check('a library quick action sends the library chat request', typeof libraryChatCall?.text === 'string' && libraryChatCall.text.length > 0, JSON.stringify(libraryChatCall));
check('the library chat reply is shown', (libraryHost.querySelector('[data-testid="library-messages"]')?.textContent ?? '').includes('search done'));
await React.act(async () => {
  libraryHost.querySelector('[data-testid="library-publish-vpt-two"]').click();
  await wait(80);
});
const libraryReviewCall = calls.find((call) => call.type === 'library.review');
check('a human can publish a library draft', libraryReviewCall?.pointId === 'vpt-two' && libraryReviewCall?.decision === 'published', JSON.stringify(libraryReviewCall));
await React.act(async () => libraryRoot.unmount());
libraryHost.remove();
if (failures.length > 0) {
  for (const failure of failures) console.error('FAIL ' + failure);
  process.exit(1);
}
console.log(`formal-ui-selftest: all ${checks} checks passed`);
