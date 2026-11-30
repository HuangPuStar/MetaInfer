/**
 * The explain cause chain must not render every cause as "older than the event
 * window" on a busy project: the Host falls back to an exact causeId lookup
 * outside the window and marks those rows.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createExplainer } from '../host/observability/explain.js';

function storeWith(events, node, project) {
  return {
    getProject: () => project,
    getNode: () => node,
    listEvents: (projectId, after = 0) => events.filter((event) => event.seq > after).map((event) => ({ ...event })),
  };
}

test('a cause outside the default window is resolved by exact lookup', () => {
  const project = { id: 'p', counters: { eventSeq: 5000 } };
  const node = { id: 'n-0001', projectId: 'p', status: 'failed' };
  // The node points at the START event via `data.causeId` (the Host does not
  // put the link in the top-level causeId); the start event's own causeId is
  // the creation event far outside a 500-event window.
  const events = [
    { seq: 1, nodeId: 'n-0001', type: 'node/created', causeId: 'root-cause', at: 1000, data: {} },
    { seq: 4800, nodeId: 'n-0001', type: 'node/started', causeId: 'root-cause', at: 4800, data: { causeId: 'start-cause' } },
    { seq: 4900, nodeId: 'n-0001', type: 'node/failed', causeId: 'fail-cause', at: 4900, data: {} },
  ];
  node.lastCauseId = 'start-cause';
  const explainer = createExplainer({ store: storeWith(events, node, project) });
  const result = explainer.explainNode('p', 'n-0001', { window: 500 });
  const summaries = result.causeChain.map((entry) => entry.summary);
  assert.ok(!summaries.every((text) => text === 'cause is older than the explain window'),
    `every cause fell out of the window: ${JSON.stringify(result.causeChain)}`);
  // The carrier of the walked id (the start event) is inside the window, so the
  // first hop is not marked; the second hop resolves the root cause from the
  // full log and must be marked as an outside-window resolution.
  if (!(result.causeChain.length >= 2)) throw new Error('chain too short (' + result.causeChain.length + '): ' + JSON.stringify(result.causeChain));
  if (result.causeChain[0]?.causeId !== 'start-cause') throw new Error('chain[0] mismatch: ' + JSON.stringify(result.causeChain));
  if (result.causeChain[1]?.causeId !== 'root-cause') {
    throw new Error('chain[1].causeId mismatch: ' + JSON.stringify(result.causeChain));
  }
  // The walked id's carrier (the start event) is in the window, so its own row
  // stays seq 4800; the resolution that produced the NEXT hop came from the full
  // log and is flagged on the row that carries it.
  if (result.causeChain[1]?.outsideWindow !== true) throw new Error('outsideWindow missing: ' + JSON.stringify(result.causeChain));
});
