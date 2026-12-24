import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createAutoController } from '../host/auto.js';
import { createNodeActions } from '../host/lab/node-actions.js';
import { createKernel } from '../host/kernel/instance.js';
import { openStore } from '../host/store.js';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';

const id = 'auto-window';
const idle = () => ({ created: [], started: [], errors: [] });
const probe = storeContext(memoryDomain()).config.kernel;
let serial = 0;

async function fixture(t, { autoState, limits, config, nodes = [], dispatchOnce, step = async () => idle(), cancelProjectRuns } = {}) {
  const root = join(probe.eventStoreRoot, String(++serial));
  const store = await openStore(storeContext(memoryDomain(), { kernel: {
    ...probe, eventStoreRoot: join(root, 'events'), eventArchiveRoot: join(root, 'archive'), walFile: join(root, 'wal.sqlite'),
  } }));
  await store.saveProject({
    id, name: id, mode: 'auto', repo: {}, revision: 0, counters: { eventSeq: 0 }, autoState,
    config: { maxRunningNodes: 1, maxNodes: 20, resourcePools: {}, ...config,
      auto: { idleCycleLimit: 10, maxCycles: 10, ...limits } },
  });
  for (const node of nodes) await store.saveNode(id, { ...node, projectId: id });
  const kernel = createKernel({ store });
  const auto = createAutoController({ store, kernel, dispatchOnce, orchestrator: { step, cancelProjectRuns } });
  t.after(async () => { auto.dispose(); kernel.dispose(); await store.close(); });
  return { auto, store, kernel, status: () => auto.statusOf(id) };
}

test('manual resume starts a clean window even when the prior pause was a user decision', async (t) => {
  const autoState = {
    status: 'paused', pauseReason: 'needUserDecision', lastPauseAt: 30, lastPlanSkip: 'need user decision: old',
    startedAt: 20, firstStartedAt: 10, cycles: 4, cyclesTotal: 12, lastCycleAt: 29,
    windowRestarts: [{ at: 20, reason: 'auto_start', cyclesBeforeReset: 8 }],
    pauseCounts: { errors: 1, needUserDecision: 2 }, blockedBy: [{ parentId: 'old' }],
    idleStreak: 2, errorStreak: 3, leadFailureStreak: 2, leadBackoffUntil: Date.now() + 60_000,
    lastLeadFailureAt: 22, lastLeadError: 'old', lastLeadErrorCode: 'old', lastLeadErrorDetail: {},
    lastLeadRetryable: true, lastCommitError: { code: 'old' }, throttledStreak: 3, lastThrottle: {},
    resumeAt: Date.now() + 60_000, quotaResumeAt: Date.now() + 60_000, quotaRemaining: 0, quotaLimit: 20,
  };
  const { auto, store, status } = await fixture(t, { autoState, limits: { maxCycles: 4, maxWallClockMs: 60_000 } });
  assert.equal(status().pauseReason, 'needUserDecision');
  const fresh = await auto.resume(id);
  for (const snapshot of [fresh, store.getProject(id).autoState]) {
    assert.equal(snapshot.status, 'running');
    assert.ok(snapshot.startedAt > 20);
    assert.equal(snapshot.firstStartedAt, 10);
    assert.equal(snapshot.cyclesTotal, 12);
    assert.deepEqual(snapshot.pauseCounts, autoState.pauseCounts);
    assert.deepEqual(snapshot.blockedBy, []);
    assert.deepEqual(snapshot.windowRestarts, [...autoState.windowRestarts,
      { at: snapshot.startedAt, reason: 'auto_resume', cyclesBeforeReset: 4 }]);
    for (const key of ['cycles', 'lastCycleAt', 'idleStreak', 'errorStreak', 'leadFailureStreak', 'leadBackoffUntil',
      'throttledStreak', 'resumeAt', 'quotaResumeAt']) assert.equal(snapshot[key], 0, key);
    for (const key of ['pauseReason', 'lastPauseAt', 'lastPlanSkip', 'lastCommitError', 'lastLeadFailureAt',
      'lastLeadError', 'lastLeadErrorCode', 'lastLeadErrorDetail', 'lastLeadRetryable', 'lastThrottle',
      'quotaRemaining', 'quotaLimit']) assert.equal(snapshot[key], null, key);
  }
  await auto.tick();
  assert.equal(status().cycles, 1);
  assert.equal(status().cyclesTotal, 13);
  assert.equal(status().pauseReason, null);
});

for (const reason of ['maxWallClock', 'maxCycles']) {
  test(`manual resume after ${reason} renews both limits and audits the prior pause`, async (t) => {
    const { auto, kernel, status } = await fixture(t, {
      autoState: { status: 'paused', pauseReason: reason, startedAt: 1, cycles: 2 },
      limits: { maxCycles: 2, maxWallClockMs: 60_000 },
    });
    const events = [];
    const unsubscribe = kernel.bus.subscribe({ types: ['auto/resumed'] }, (event) => events.push(event.data));
    t.after(unsubscribe);
    const fresh = await auto.resume(id);
    await auto.tick();
    assert.deepEqual(events, [{ fromReason: reason, at: fresh.startedAt }]);
    assert.equal(status().status, 'running');
    assert.equal(status().cycles, 1);
    assert.equal(status().cyclesTotal, 3);
  });
}

test('an actual idle breaker must count a full new streak on every manual restart', async (t) => {
  const { auto, status } = await fixture(t, { limits: { idleCycleLimit: 2, maxCycles: 3 } });
  for (const [index, action] of ['start', 'resume', 'start'].entries()) {
    const opened = await auto[action](id);
    assert.equal(opened.cycles, 0);
    assert.equal(opened.cyclesTotal, index * 2);
    assert.equal(opened.pauseCounts.noProgress ?? 0, index);
    await auto.tick();
    assert.equal(status().status, 'running');
    assert.equal(status().idleStreak, 1);
    await auto.tick();
    assert.equal(status().pauseReason, 'noProgress');
    assert.equal(status().cycles, 2);
  }
});

test('concurrent start/resume and repeat clicks while running do not refresh the budget or streak', async (t) => {
  const { auto, status } = await fixture(t, { limits: { maxCycles: 2 } });
  await Promise.all([auto.start(id), auto.resume(id), auto.start(id)]);
  await auto.tick();
  // Freeze Date across repeat start/resume clicks so live activeWallMs does not
  // flake across a 1ms wall-clock boundary while keeping the full deepEqual intact.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const before = status();
  assert.equal(before.windowRestarts.length, 1);
  assert.equal(before.cycles, 1);
  assert.equal(before.idleStreak, 1);
  await auto.start(id);
  await auto.resume(id);
  assert.deepEqual(status(), before);
  t.mock.timers.reset();
  await auto.tick();
  assert.equal(status().pauseReason, 'maxCycles');
});

test('a manual restart clears the in-flight-work planning cooldown', async (t) => {
  const { auto, status } = await fixture(t, {
    limits: { idleCycleLimit: 1 }, nodes: [{ id: 'ready', status: 'planned', timeboxMs: 100 }],
    config: { planning: { minGapMs: 0, debounceMs: 0 } },
  });
  await auto.start(id);
  await auto.tick();
  assert.equal(status().cycles, 1);
  await auto.tick();
  assert.match(status().lastPlanSkip, /cooldown/);
  await auto.stop(id);
  const fresh = await auto.start(id);
  assert.equal(fresh.lastPlanSkip, null);
  await auto.tick();
  assert.equal(status().cycles, 1);
  assert.equal(status().cyclesTotal, 2);
});

test('reload pauses a running legacy window and only recovers completed cycles from that window once', async (t) => {
  const { auto, store, status } = await fixture(t, {
    autoState: { status: 'running', startedAt: 23, cycles: 1, pauseCounts: { errors: 1 } },
  });
  for (const [key, generation, endedAt] of [['a', 23, 30], ['b', 23, 40], ['old', 10, 42], ['manual', null, 43], ['pending', 23, null]]) {
    await store.saveCycle(id, { id: key, projectId: id, trigger: generation ? 'auto' : 'manual', autoGeneration: generation, startedAt: 25, endedAt });
  }
  await auto.tick();
  assert.equal(status().pauseReason, 'hostRestarted');
  assert.equal(status().cycles, 2);
  assert.equal(status().cyclesTotal, 2);
  const fresh = await auto.start(id);
  assert.equal(fresh.firstStartedAt, 23);
  assert.equal(fresh.cyclesTotal, 2);
  assert.equal(fresh.cycles, 0);
  assert.deepEqual(fresh.pauseCounts, { errors: 1 });
  await auto.tick();
  assert.equal(status().cyclesTotal, 3);
});

test('legacy maxCycles resumes reused startedAt: reload counts only results after the last checkpoint', async (t) => {
  const { store, status } = await fixture(t, {
    autoState: { status: 'running', startedAt: 10, cycles: 0, lastCycleAt: 21, cyclesTotal: 9 },
  });
  for (const endedAt of [15, 20, 30]) {
    await store.saveCycle(id, { id: `cycle-${endedAt}`, projectId: id, autoGeneration: 10, trigger: 'auto', endedAt });
  }
  assert.equal(status().cycles, 1);
  assert.equal(status().cyclesTotal, 10);
  assert.equal(status().lastCycleAt, 30);
});

test('quota auto-retry uses the original clock and cycle limit, never a fresh window', async (t) => {
  const startedAt = Date.now() - 1000;
  const { auto, status } = await fixture(t, { limits: { maxCycles: 3 }, autoState: {
    status: 'paused', pauseReason: 'quota_backoff', startedAt, resumeAt: startedAt + 1, cycles: 2, cyclesTotal: 8,
    windowRestarts: [{ at: startedAt, reason: 'auto_start', cyclesBeforeReset: 6 }],
  } });
  await auto.tick();
  assert.equal(status().startedAt, startedAt);
  assert.equal(status().windowRestarts.length, 1);
  assert.equal(status().cycles, 3);
  assert.equal(status().cyclesTotal, 9);
  assert.equal(status().pauseReason, 'maxCycles');
});

test('an approval wait is not a new window; waking it must not approve proposals', async (t) => {
  const { auto, status, store } = await fixture(t, { nodes: [{ id: 'proposal', status: 'proposed' }] });
  await auto.start(id);
  await auto.tick();
  const waiting = status();
  assert.equal(waiting.pauseReason, 'awaitingConfirmation');
  await auto.resume(id);
  await auto.start(id);
  assert.deepEqual(status(), waiting);
  auto.notifyChange(id);
  await auto.tick();
  assert.equal(status().pauseReason, 'awaitingConfirmation');
  assert.equal(status().startedAt, waiting.startedAt);
  assert.equal(store.getNode(id, 'proposal').status, 'proposed');
});

for (const [reason, limits] of [['maxTokens', { maxTokens: 40 }], ['maxCost', { maxCostUsd: 2 }]]) {
  test(`manual restart cannot bypass ${reason}, even when the node cap could drain`, async (t) => {
    let dispatches = 0;
    const { auto, status, store } = await fixture(t, { limits, config: { maxNodes: 1 },
      nodes: [{ id: 'held', status: 'planned', usage: { totalTokens: 40 }, costUsd: 2,
        dispatchHold: { untilMs: Date.now() + 60_000 }, resourceWait: { code: 'NO_CAPACITY' } }],
      autoState: { status: 'paused', pauseReason: reason, cycles: 1 },
      dispatchOnce: async () => { dispatches++; return { started: 0 }; },
    });
    await auto.resume(id);
    await auto.tick();
    assert.equal(status().pauseReason, reason);
    assert.equal(dispatches, 0);
    assert.equal(status().cycles, 0);
    assert.equal(status().cyclesTotal, 1);
    assert.equal(store.getNode(id, 'held').resourceWait.code, 'NO_CAPACITY');
    assert.ok(store.getNode(id, 'held').dispatchHold.untilMs > Date.now());
  });
}

test('a restart waits for the prior project-wide cancellation', async (t) => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { auto, status } = await fixture(t, {
    cancelProjectRuns: async () => { entered.resolve(); await release.promise; },
  });
  await auto.start(id);
  await auto.tick();
  const stopping = auto.stop(id);
  await entered.promise;
  const restarting = auto.start(id);
  assert.equal(status().status, 'off');
  release.resolve();
  await Promise.all([stopping, restarting]);
  await auto.tick();
  assert.equal(status().cycles, 1);
  assert.equal(status().cyclesTotal, 2);
});

test('service restart waits for node cancellations after the scheduler has stopped', async (t) => {
  const { auto, store, status } = await fixture(t, { nodes: [{ id: 'old', status: 'running' }] });
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const actions = createNodeActions({ store, auto, runtime: {
    async cancel(pid, nodeId) {
      entered.resolve();
      await release.promise;
      return { node: { ...(store.getNode(pid, nodeId) ?? { id: nodeId }), status: 'cancelled' } };
    },
  } });
  const first = await actions.autoStart(id);
  const stop = actions.autoStop(id);
  await entered.promise;
  const restart = actions.autoResume(id);
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(status().status, 'off', 'old cancellation must not race a new generation');
  } finally {
    release.resolve();
    await Promise.all([stop, restart]);
  }
  assert.deepEqual((await stop).cancelled, ['old']);
  assert.ok((await restart).startedAt > first.startedAt);
});

test('a rejected window commit leaves the previous pause and ledger intact', async (t) => {
  const { auto, kernel, status } = await fixture(t, {
    autoState: { status: 'paused', pauseReason: 'errors', cycles: 3, errorStreak: 3 },
  });
  const before = status();
  t.mock.method(kernel.executor, 'commit', async () => ({ ok: false, code: 'refused', message: 'refused' }));
  await assert.rejects(auto.resume(id), /refused/);
  await auto.tick();
  assert.deepEqual(status(), before);
});

for (const phase of ['dispatch', 'result', 'error', 'watchdog']) {
  test(`late ${phase} after stop/start in the same millisecond cannot affect the next window`, async (t) => {
    const now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    let old = true;
    let cancellations = 0;
    let timeout;
    if (phase === 'watchdog') {
      const schedule = globalThis.setTimeout;
      t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
        if (old && ms === 54_321) timeout = fn;
        return schedule(fn, ms, ...args);
      });
    }
    const { auto, status } = await fixture(t, {
      limits: { cycleTimeoutMs: 54_321 },
      cancelProjectRuns: async () => { cancellations++; },
      dispatchOnce: async () => {
        if (phase !== 'dispatch' || !old) return { started: 0 };
        entered.resolve();
        await release.promise;
        return { started: 2 };
      },
      step: async () => {
        if (!old) return idle();
        entered.resolve();
        await release.promise;
        if (phase === 'error') throw new Error('insufficient_quota');
        return { ...idle(), cycle: { lead: { needUserDecision: true, note: 'obsolete' } } };
      },
    });
    const first = await auto.start(id);
    await entered.promise;
    const staleTick = auto.tick();
    await auto.stop(id);
    old = false;
    const next = await auto.start(id);
    if (phase === 'watchdog') timeout();
    release.resolve();
    const newTick = auto.tick();
    await Promise.all([staleTick, newTick]);
    assert.equal(cancellations, 1, 'only the explicit stop may cancel runs');
    assert.notEqual(first.startedAt, next.startedAt);
    assert.equal(status().cycles, 1);
    assert.equal(status().cyclesTotal, 1);
    assert.equal(status().dispatchStarted, 0);
    assert.equal(status().pauseReason, null);
    assert.equal(status().lastCommitError, null);
    assert.equal(status().status, 'running');
  });
}
