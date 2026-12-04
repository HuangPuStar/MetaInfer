#!/usr/bin/env node
/**
 * Tag editor probe.
 *
 * NodeTags loads a node's attributes, renders them as chips, posts attribute.set on
 * Enter (`key=value`) and attribute.remove on the chip's ×. The input event is the
 * delicate part: React's change tracker must see the value, so this probe mounts the
 * component in a fresh environment of its own.
 */
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';


const dom = new JSDOM('<!doctype html><html><body></body></html>', {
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
globalThis.CustomEvent = window.CustomEvent;
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.__METAINFER_TEST__ = true;
globalThis.__METAINFER_OPERATOR_TOKEN__ = 'tag-ui-token';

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
const wait = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));

const commands = [];
let attributes = [{ key: 'user:topic', values: ['tn'] }];
globalThis.fetch = async (url, init = {}) => {
  const parsed = new URL(String(url), 'http://localhost');
  const method = String(init.method ?? 'GET').toUpperCase();
  if (parsed.pathname.endsWith('/operator/credential')) {
    return { ok: true, status: 200, json: async () => ({ ok: true, data: { token: 'tag-ui-token', issuedAt: Date.now() } }) };
  }
  if (method === 'POST' && parsed.pathname.endsWith('/commands')) {
    const body = JSON.parse(String(init.body ?? '{}'));
    commands.push(body);
    if (body.type === 'attribute.set') {
      attributes = [...attributes.filter((row) => row.key !== body.key), { key: body.key, values: [body.value] }];
    }
    if (body.type === 'attribute.remove') {
      attributes = attributes.filter((row) => row.key !== body.key);
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, data: {} }) };
  }
  return { ok: true, status: 200, json: async () => ({ ok: true, data: { projectId: 'p1', attributes } }) };
};

let factory = null;
window.__ModuleLoader__ = { load({ factory: captured }) { factory = captured; } };
await import('../client.js?tag-ui-selftest=1');
const mod = factory((id) => {
  if (id === 'react') return React;
  throw new Error(`unexpected require(${id})`);
});
const NodeTags = mod.__components.NodeTags;
assert.equal(typeof NodeTags, 'function', 'NodeTags is exported');
const t = (key) => key;

const host = window.document.createElement('div');
window.document.body.appendChild(host);
const root = createRoot(host);
await React.act(async () => {
  root.render(React.createElement(NodeTags, { projectId: 'p1', nodeId: 'n-1', t }));
  await wait(80);
});
check('existing tags render as chips', (host.textContent ?? '').includes('user:topic=tn'), host.textContent ?? '');

const input = host.querySelector('.rl-node-tag-input');
check('the tag editor has an input', input !== null);
const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
setter.call(input, 'topic:kernel=fused');
await React.act(async () => {
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  await wait(40);
});
check('typing updates the draft', host.querySelector('.rl-node-tag-input')?.value === 'topic:kernel=fused',
  host.querySelector('.rl-node-tag-input')?.value ?? '(none)');
const addButton = [...host.querySelectorAll('button')].find((button) => (button.textContent ?? '') === 'ws.tags.add');
check('the tag editor has an add button', addButton !== undefined);
await React.act(async () => {
  addButton.click();
  await wait(80);
});
const added = commands.find((body) => body.type === 'attribute.set');
check('Enter posts attribute.set with key and value',
  added !== undefined && added.key === 'topic:kernel' && added.value === 'fused', JSON.stringify(commands.slice(0, 2)));
check('the new tag appears after reload', (host.textContent ?? '').includes('topic:kernel=fused'), host.textContent ?? '');

const remove = [...host.querySelectorAll('.rl-node-tag-remove')][0];
await React.act(async () => { remove.click(); await wait(40); });
check('the chip × asks before removing', host.querySelector('.rl-node-tag-confirm') !== null && commands.every((body) => body.type !== 'attribute.remove'), JSON.stringify(commands));
await React.act(async () => { host.querySelector('.rl-row-confirm-danger').click(); await wait(80); });
check('confirming the chip posts attribute.remove', commands.some((body) => body.type === 'attribute.remove'), JSON.stringify(commands));

await React.act(async () => { root.unmount(); });
host.remove();
process.stdout.write(`\ntag-ui-selftest: ${failures.length === 0 ? 'all checks passed' : failures.length + ' check(s) failed'}\n`);
for (const failure of failures) process.stdout.write(` - ${failure}\n`);
process.exit(failures.length === 0 ? 0 : 1);
