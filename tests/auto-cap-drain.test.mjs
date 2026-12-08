/**
 * Regression for the wave28 g3 stall: `maxNodes` is a *node creation* cap, but
 * the breaker ran before the dispatch fast-path, so a project at its cap with
 * a runnable planned node paused instead of draining. The node sat idle with a
 * free slot and no resourceWait for the rest of the window.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../host/store.js';
import { createKernel } from '../host/kernel/instance.js';
import { createAutoController } from '../host/auto.js';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';

async function fixture({ maxNodes = 2, nodes = [], started = 0, idleCycleLimit = 99 } = {}) {
  const store = await openStore(storeContext(memoryDomain()));
  const projectId = 'auto-cap-p';
  await store.saveProject({
    id: projectId,
    name: 'auto-cap',
    mode: 'auto',
    repo: {},
    revision: 0,
    counters: { eventSeq: 0 },
    config: { maxRunningNodes: 1, maxNodes, resourcePools: {}, auto: { idleCycleLimit, maxCycles: 99 } },
    createdAt: 0,
    updatedAt: 0,
  });
  const kernel = createKernel({ store });
  const calls = [];
  const auto = createAutoController({
    store,
    kernel,
    cluster: null,
    dispatchOnce: async () => {
      calls.push(Date.now());
      return { started, skipped: [] };
    },
    orchestrator: { step: async () => ({ created: [], started: [], errors: [] }) },
    intervalMs: 60_000,
  });
  for (const node of nodes) await store.saveNode(projectId, { projectId, ...node });
  return { store, auto, projectId, calls };
}

const planned = (id) => ({
  id,
  projectId: 'auto-cap-p',
  title: id,
  status: 'planned',
  kind: 'experiment',
  priority: { class: 'p2', score: 0 },
  needs: { gpu: 1 },
  createdAt: 0,
  updatedAt: 0,
  counters: {},
});

test('a maxNodes pause still drains a runnable planned node first', async () => {
  const { auto, projectId, calls } = await fixture({
    maxNodes: 1,
    nodes: [planned('n-0001')],
    started: 1,
  });
  try {
    auto.start(projectId);
    await auto.tick();
    assert.equal(calls.length, 1, 'dispatch must run even though the node cap is reached');
    const status = auto.statusOf(projectId);
    assert.notEqual(status.pauseReason, 'maxNodes', 'a drain that started work must not report the cap pause');
  } finally {
    auto.dispose();
  }
});

test('the cap still pauses once the runnable queue is empty', async () => {
  const { auto, projectId } = await fixture({ maxNodes: 1, nodes: [planned('n-0001')], started: 0 });
  try {
    auto.start(projectId);
    await auto.tick();
    const status = auto.statusOf(projectId);
    assert.equal(status.status, 'paused');
    assert.equal(status.pauseReason, 'maxNodes');
  } finally {
    auto.dispose();
  }
});

async function pausedFixture({ maxNodes = 1, nodes = [] } = {}) {
  const store = await openStore(storeContext(memoryDomain()));
  const projectId = 'auto-capped-p';
  await store.saveProject({
    id: projectId,
    name: 'auto-capped',
    mode: 'auto',
    repo: {},
    revision: 0,
    counters: { eventSeq: 0 },
    config: { maxRunningNodes: 1, maxNodes, resourcePools: {}, auto: { idleCycleLimit: 99, maxCycles: 99 } },
    createdAt: 0,
    updatedAt: 0,
  });
  const kernel = createKernel({ store });
  const box = { started: 0, calls: 0 };
  const auto = createAutoController({
    store,
    kernel,
    cluster: null,
    dispatchOnce: async () => {
      box.calls += 1;
      return { started: box.started, skipped: [] };
    },
    orchestrator: { step: async () => ({ created: [], started: [], errors: [] }) },
    intervalMs: 60_000,
  });
  for (const node of nodes) await store.saveNode(projectId, { projectId, ...node });
  return { auto, store, projectId, box };
}

test('a project already paused by maxNodes keeps draining the queue', async () => {
  // wave30 k1: the pause had already been recorded when a later node finished.
  // With no ticker running for paused projects the runnable node sat idle with
  // zero running nodes until a human resumed the lab.
  const { auto, projectId, box } = await pausedFixture({
    maxNodes: 2,
    nodes: [planned('n-0001'), planned('n-0002'), planned('n-0003')],
  });
  try {
    auto.start(projectId);
    await auto.tick();
    assert.equal(auto.statusOf(projectId).pauseReason, 'maxNodes', 'the cap is still a pause');
    const before = box.calls;
    // A slot frees up while the driver is already paused.
    box.started = 1;
    await auto.tick();
    assert.ok(box.calls > before, 'a capped pause must still poll the dispatch path');
    const status = auto.statusOf(projectId);
    assert.equal(status.status, 'paused', 'draining behind a cap must not resume planning');
    assert.equal(status.pauseReason, 'maxNodes');
  } finally {
    auto.dispose();
  }
});

test('a noProgress pause still drains a runnable planned node (wave34 r2)', async () => {
  const { store, auto, projectId, calls } = await fixture({ nodes: [], started: 0, idleCycleLimit: 1 });
  try {
    auto.start(projectId);
    await auto.tick(); // empty queue -> the cycle runs and pauses with noProgress
    assert.equal(auto.statusOf(projectId).pauseReason, 'noProgress', 'fixture must reach the noProgress pause');
    await store.saveNode(projectId, { projectId, ...planned('n-0001') });
    const before = calls.length;
    await auto.tick(); // tick 2: paused + runnable planned -> drain
    assert.ok(calls.length > before, 'drain must dispatch the planned node behind a noProgress pause');
    assert.equal(auto.statusOf(projectId).pauseReason, 'noProgress', 'drain must keep the pause state');
  } finally {
    auto.dispose();
  }
});

test('a noProgress pause with an empty queue must not spin dispatch', async () => {
  const { auto, projectId, calls } = await fixture({ nodes: [], started: 0, idleCycleLimit: 1 });
  try {
    auto.start(projectId);
    await auto.tick();
    assert.equal(auto.statusOf(projectId).pauseReason, 'noProgress', 'fixture must reach the noProgress pause');
    const before = calls.length;
    await auto.tick();
    assert.equal(calls.length, before, 'no runnable planned node -> no drain');
  } finally {
    auto.dispose();
  }
});
