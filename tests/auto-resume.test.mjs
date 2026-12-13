/**
 * Regression for `auto_resume` after a maxWallClock pause: resume used to
 * reference an undefined `wasWallClock` (ReferenceError) and, even when it did
 * not throw, the stale window made the next tick pause again immediately.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../host/store.js';
import { createKernel } from '../host/kernel/instance.js';
import { createAutoController } from '../host/auto.js';
import { createLabService } from '../host/lab-service.js';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';

async function fixture(autoConfig) {
  const store = await openStore(storeContext(memoryDomain()));
  const projectId = 'auto-resume-p';
  await store.saveProject({
    id: projectId,
    name: 'auto-resume',
    mode: 'auto',
    repo: {},
    revision: 0,
    counters: { eventSeq: 0 },
    config: { maxRunningNodes: 1, maxNodes: 20, resourcePools: {}, auto: autoConfig },
    createdAt: 0,
    updatedAt: 0,
  });
  const kernel = createKernel({ store });
  const auto = createAutoController({
    store,
    kernel,
    cluster: null,
    dispatchOnce: async () => ({ started: 0, skipped: [] }),
    orchestrator: { step: async () => ({ created: [], started: [], errors: [] }) },
    intervalMs: 60_000,
  });
  return { store, auto, projectId };
}

test('resume after a wall-clock pause starts a new window without throwing', async () => {
  const { store, auto, projectId } = await fixture({ maxWallClockMs: 40, idleCycleLimit: 99, maxCycles: 99 });
  try {
    auto.start(projectId);
    // Let the short window expire, then one tick pauses with maxWallClock.
    await new Promise((resolve) => setTimeout(resolve, 60));
    await auto.tick();
    const paused = auto.statusOf(projectId);
    assert.equal(paused.status, 'paused');
    assert.equal(paused.pauseReason, 'maxWallClock');
    // With the old bug this rejected with "wasWallClock is not defined".
    const resumed = await auto.resume(projectId);
    assert.equal(resumed.status, 'running');
    assert.equal(resumed.pauseReason, null);
    // The fresh window must survive the next tick.
    await auto.tick();
    const after = auto.statusOf(projectId);
    assert.equal(after.status !== 'paused' || after.pauseReason !== 'maxWallClock', true,
      `next tick re-paused with ${after.pauseReason}`);
  } finally {
    auto.dispose();
    await store.close();
  }
});

test('auto start/stop persists project.mode so a restart keeps the mode', async () => {
  const { store, auto, projectId } = await fixture({ idleCycleLimit: 99, maxCycles: 99 });
  try {
    await auto.start(projectId);
    assert.equal(store.getProject(projectId).mode, 'auto');
    const spec = auto.statusOf(projectId);
    assert.equal(spec.status, 'running');
    await auto.stop(projectId);
    assert.equal(store.getProject(projectId).mode, 'manual');
    assert.equal(auto.statusOf(projectId).status, 'off');
  } finally {
    auto.dispose();
    await store.close();
  }
});

test('auto_stop cancels running node attempts through the service', async () => {
  const { store, auto, projectId } = await fixture({ idleCycleLimit: 99, maxCycles: 99 });
  try {
    const cancelled = [];
    const service = createLabService({
      ctx: { effect: () => {}, get: () => null, logger: { info() {}, warn() {} } },
      store,
      kernel: null,
      git: null,
      runtime: { cancel: async (pid, nodeId, options) => {
        cancelled.push([nodeId, options?.reason]);
        return { ok: true, node: { ...(store.getNode(pid, nodeId) ?? { id: nodeId }), status: 'cancelled' } };
      } },
      transcript: null,
      orchestrator: null,
      auto,
      cluster: null,
      clusterAdmin: null,
    });
    await store.saveNode(projectId, {
      id: 'n-0001', projectId, title: 'runner', prompt: 'runner prompt', status: 'running',
      needs: { gpu: 1 }, git: { worktreePath: '/nonexistent', branch: 'b', baseCommit: 'x' },
      timestamps: { createdAt: 1, startedAt: 2 },
    });
    auto.start(projectId);
    const result = await service.autoStop(projectId);
    assert.deepEqual(cancelled, [['n-0001', 'auto_stop']]);
    assert.deepEqual(result.cancelled, ['n-0001']);
  } finally {
    auto.dispose();
    await store.close();
  }
});

test('a hung planning cycle becomes a visible tick_error instead of fake-running', async () => {
  const store = await openStore(storeContext(memoryDomain()));
  const projectId = 'auto-hang-p';
  await store.saveProject({
    id: projectId, name: 'auto-hang', mode: 'auto', repo: {}, revision: 0,
    counters: { eventSeq: 0 },
    config: { maxRunningNodes: 1, maxNodes: 20, resourcePools: {}, auto: { idleCycleLimit: 99, maxCycles: 99, cycleTimeoutMs: 80 } },
    createdAt: 0, updatedAt: 0,
  });
  const kernel = createKernel({ store });
  const events = [];
  const auto = createAutoController({
    store,
    kernel: {
      ...kernel,
      executor: {
        ...kernel.executor,
        async commit(pid, spec) {
          const type = spec?.mutations?.[0]?.type;
          if (type === 'auto/tick_error') events.push(spec.mutations[0].data);
          return kernel.executor.commit(pid, spec);
        },
      },
    },
    cluster: null,
    dispatchOnce: async () => ({ started: 0, skipped: [] }),
    orchestrator: { step: () => new Promise(() => {}), pendingCandidateCount: () => 1, blockedCandidateCount: () => 0 },
    intervalMs: 60_000,
  });
  try {
    await auto.start(projectId);
    await auto.tick();
    await new Promise((resolve) => setTimeout(resolve, 250));
    const tickErrors = events.filter((event) => String(event?.code ?? '') === 'cycle_timeout');
    assert.ok(tickErrors.length >= 1, `expected a recorded cycle_timeout tick_error, got ${JSON.stringify(events)}`);
    const status = auto.statusOf(projectId);
    assert.ok(status.errorStreak >= 1, `errorStreak must advance on a hung cycle: ${JSON.stringify(status)}`);
    // A second tick must not be blocked by the stuck first one (busy cleared).
    await auto.tick();
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.ok(events.filter((event) => String(event?.code ?? '') === 'cycle_timeout').length >= 2,
      `the driver must keep ticking (busy cleared), got ${events.length} tick_error(s)`);
  } finally {
    auto.dispose();
    await store.close();
  }
});

test('auto_start keeps the cumulative cycle ledger across window restarts', async () => {
  const { store, auto, projectId } = await fixture({ idleCycleLimit: 99, maxCycles: 99 });
  try {
    await auto.start(projectId);
    await auto.tick();
    const first = auto.statusOf(projectId);
    assert.ok(first.cyclesTotal >= 1, JSON.stringify(first));
    await auto.stop(projectId);
    await auto.start(projectId);
    const restarted = auto.statusOf(projectId);
    assert.equal(restarted.cycles, 0, 'the wall-clock window restarts fresh');
    assert.ok(restarted.cyclesTotal >= first.cyclesTotal, `cumulative ledger must grow: ${JSON.stringify(restarted)}`);
    assert.ok(Number.isFinite(restarted.firstStartedAt), 'firstStartedAt must survive the restart');
    assert.ok(Array.isArray(restarted.windowRestarts) && restarted.windowRestarts.length >= 2, JSON.stringify(restarted.windowRestarts));
  } finally {
    auto.dispose();
    await store.close();
  }
});

test('resume keeps a normal pause window (no premature reset)', async () => {
  const { store, auto, projectId } = await fixture({ maxCycles: 1, idleCycleLimit: 99, maxWallClockMs: 6 * 60 * 60 * 1000 });
  try {
    auto.start(projectId);
    await auto.tick();
    assert.equal(auto.statusOf(projectId).pauseReason, 'maxCycles');
    const resumed = await auto.resume(projectId);
    assert.equal(resumed.status, 'running');
  } finally {
    auto.dispose();
    await store.close();
  }
});
