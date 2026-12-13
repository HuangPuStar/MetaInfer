import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createAutoController } from '../host/auto.js';
import { createBudgetBroker } from '../host/dispatch/budget-broker.js';
import { createLocalPoolBroker } from '../host/dispatch/brokers.js';
import { createDispatchOnce } from '../host/dispatch/dispatch-once.js';
import { createHostAdmission } from '../host/dispatch/host-admission.js';
import { createHostBudget } from '../host/dispatch/host-budget.js';
import { createHostBudgetWriter } from '../host/dispatch/host-budget-writer.js';
import { createDeviceLedger } from '../host/dispatch/physical-devices.js';
import { requestForProject } from '../host/dispatch/project-request.js';
import { createKernel } from '../host/kernel/instance.js';
import { openStore } from '../host/store.js';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';

const actor = { kind: 'system', id: 'device-wait-test' };
const busy = 'physical_devices_busy';
const legacy = (now, autoGeneration = null) => ({ backend: 'host-budget', code: busy,
  since: now - 60_000, retryAfter: now + 5_000, autoGeneration });

const probe = storeContext(memoryDomain()).config.kernel;
let serial = 0;

// Real kernel, budget, local broker and device ledger; no GPU, worker or site I/O.
async function fixture(t, { owner = true, seed, cpu = false, maxNodes = 10, busySlots = false, extra = 0 } = {}) {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const dir = join(probe.eventStoreRoot, String(++serial));
  const store = await openStore(storeContext(memoryDomain(), { kernel: {
    ...probe, eventStoreRoot: join(dir, 'events'), eventArchiveRoot: join(dir, 'archive'), walFile: join(dir, 'wal.sqlite'),
  } }));
  const kernel = createKernel({ store });
  const config = { executionMode: 'local', devicePolicy: { physicalDevices: [4] }, resourcePools: { gpu: 1 },
    maxRunningNodes: 2, maxNodes, auto: { idleCycleLimit: 1 } };
  const node = (id, gpu) => ({ id, projectId: 'p', status: 'planned', kind: 'experiment', rev: 1,
    needs: { gpu }, execution: { driver: 'dsh', profile: 'dsh' }, currentAttempt: 0, sessionId: id,
    priority: { class: gpu ? 'p0' : 'p2' }, timeboxMs: 1, timestamps: { createdAt: now } });
  const root = node('root', 1);
  if (seed) root.resourceWait = seed(now);
  const nodes = cpu ? [root, node('cpu', 0)] : [root];
  for (let i=0;i<extra;i++) nodes.push(node(`extra-${i}`,1));
  if (busySlots) {
    config.maxRunningNodes = 1;
    nodes.push({ ...node('victim',0), status:'running', timestamps:{startedAt:now-700000} });
  }
  const old = { ...node('old', 1), projectId: 'other', status: 'failed' };
  if (owner) old.lease = { leaseId: 'persisted', broker: 'local-pool', physicalDevices: [4] };
  for (const [id, rows] of [['p', nodes], ['other', [old]]]) {
    const result = await kernel.executor.bootstrapProject(id, { id, name: id, revision: 0, mode: 'manual', config,
      counters: { eventSeq: 0 }, createdAt: now, updatedAt: now },
    { actor, mutations: rows.map(node => ({ op: 'node.create', node })) });
    assert.equal(result.ok, true, JSON.stringify(result));
    kernel.load(id);
  }
  store.setStrictWrites('throw');
  const readNode = (p, n) => structuredClone(store.getNode(p, n));
  const readProject = p => store.getProject(p);
  const patch = async (p, n, set, unset = []) => {
    const r = await kernel.executor.commit(p, { actor, mutations: [
      { op: 'node.update', nodeId: n, basis: readNode(p, n).rev, set, unset },
    ] });
    assert.equal(r.ok, true, JSON.stringify(r));
  };
  let missing = false;
  const ledger = createDeviceLedger({ available() { if (missing) throw Error("missing"); }, inspect: index => ({ index, kind: 'nvidia', rdev: index }),
    readOwners: () => store.listNodes('other').flatMap(n => n.lease ? [n.lease] : []) });
  const calls = { budget: [], launches: [], dispatch: 0, steps: 0 };
  const writer = createHostBudgetWriter({ store, kernel });
  const budget = createHostBudget({ readNode, readProject, readNodes: p => store.listNodes(p),
    commitReservation: command => { calls.budget.push(command.event); return writer(command); } });
  const raw = createLocalPoolBroker({ limits: () => config, deviceLedger: ledger });
  const broker = createBudgetBroker({ raw, budget, readNode, readProject });
  const brokers = new Map([[broker.id, broker]]);
  const start = async (p, n, { lease }) => {
    const row = { ...readNode(p, n), status: 'running', lease, currentAttempt: 1, sessionId: `running-${n}` };
    delete row.resourceWait;
    const r = await kernel.executor.commit(p, { actor, basis: row.rev, nodeId: n, mutations: [{ op: 'node.put', nodeId: n, node: row }] });
    assert.equal(r.ok, true, JSON.stringify(r));
    calls.launches.push(n);
    return { node: readNode(p, n), startOutcome: { status: 'started', attempt: 1, sessionId: `running-${n}` } };
  };
  const hostAdmission = createHostAdmission({ store, kernel, budget, brokersFor: async () => brokers, start, deviceLedger: ledger });
  const dispatchOnce = (projectId, options = {}) => {
    calls.dispatch++;
    return createDispatchOnce({ ...kernel, projectId, brokers, launcher: { start, preempt: async () => { calls.preempted=true; } }, hostAdmission,
      autoGeneration: options.autoGeneration, requestFor: (pid, n) => requestForProject(readProject(pid), n, null, options) })
      .run({ maxStarts: options.maxStarts, config, maxRunningNodes: config.maxRunningNodes });
  };
  const auto = createAutoController({ store, kernel, dispatchOnce, orchestrator: {
    async step() { calls.steps++; return { created: [], started: [], errors: [] }; },
  } });
  t.after(() => { auto.dispose(); return store.close(); });
  return { calls, auto, ledger, patch, hostAdmission, dispatchOnce, now,
    loseDevice: () => { missing = true; },
    wait: () => readNode('p', 'root').resourceWait, revision: () => readProject('p').revision,
    pump: () => hostAdmission.pumpLeases(), request: options => hostAdmission.request('p', 'root', options),
    unlock: () => patch('other', 'old', {}, ['lease']),
    startAuto: async () => { await auto.start('p'); await auto.tick(); return auto.statusOf('p').startedAt; } };
}

test('legacy manual wait: auto, direct auto request and pump respect the deadline without a breaker or empty model pass', async t => {
  const f = await fixture(t, { seed: legacy, maxNodes: 1 });
  const before = f.wait();
  const autoGeneration = await f.startAuto();
  assert.equal(f.auto.statusOf('p').status, 'running', 'a waiting root must not trip the node cap');
  const rev = f.revision();
  for (let i = 0; i < 5; i++) {
    await f.pump(); await f.auto.tick();
    await f.request({ autoGeneration });
    await f.dispatchOnce('p', { autoGeneration });
  }
  assert.deepEqual(f.calls.budget, []);
  assert.equal(f.revision(), rev);
  assert.deepEqual(f.wait(), before);
  assert.equal(f.calls.steps, 0);
  const status = f.auto.statusOf('p');
  assert.equal(status.status, 'running');
  assert.equal(status.lastPlanSkip, busy);
  assert.equal(status.cycles + status.idleStreak + status.errorStreak, 0);
});

test('first auto dispatch records a physical wait without reserving; a confirmed unlock wakes before the deadline', async t => {
  const f = await fixture(t);
  const generation = await f.startAuto();
  assert.equal(f.wait()?.code, busy);
  assert.equal(f.wait().autoGeneration, generation);
  assert.equal(f.wait().since, f.now);
  assert.equal(f.wait().retryAfter, f.now + 5_000);
  const rev = f.revision();
  for (let i = 0; i < 4; i++) { await f.auto.tick(); await f.pump(); }
  assert.deepEqual(f.calls.budget, []);
  assert.equal(f.revision(), rev);
  assert.equal(f.calls.steps, 0);
  await f.unlock();
  await f.pump();
  assert.deepEqual(f.calls.launches, [], 'auto-owned waits must honor scheduler class budgets');
  await f.auto.tick();
  assert.deepEqual(f.calls.launches, ['root']);
  assert.equal(f.wait(), undefined);
});

test('persistent conflict grows to a bounded delay, keeps since, and produces no reserve/release churn even when due', async t => {
  const f = await fixture(t, { seed: legacy });
  const since = f.wait().since;
  for (const delay of [10, 20, 40, 80, 160, 300, 300]) {
    t.mock.timers.setTime(f.wait().retryAfter);
    const rev = f.revision();
    await f.pump();
    assert.equal(f.wait().retryAfter - Date.now(), delay * 1_000);
    assert.equal(f.wait().since, since);
    assert.equal(f.revision(), rev + 1);
    await f.pump();
    assert.equal(f.revision(), rev + 1);
  }
  assert.deepEqual(f.calls.budget, []);
  await f.unlock();
  await f.pump();
  assert.deepEqual(f.calls.launches, ['root']);
});

test('an in-memory lease cannot defeat backoff; concurrent due retries share one attempt and manual start is immediate', async t => {
  const f = await fixture(t, { owner: false });
  assert.ok(f.ledger.reserve({ amount: 1, devicePolicy: { physicalDevices: [4] } }, 'memory').ok);
  const autoGeneration = await f.startAuto();
  assert.equal(f.wait()?.code, busy);
  const rev = f.revision();
  await f.auto.tick(); await f.pump();
  assert.equal(f.revision(), rev);
  assert.equal(f.calls.steps, 0);
  t.mock.timers.setTime(f.wait().retryAfter);
  await Promise.all([f.pump(), f.dispatchOnce('p', { autoGeneration }), f.auto.tick()]);
  assert.equal(f.wait().retryAfter - Date.now(), 10_000);
  assert.equal(f.calls.budget.length, 4, 'one reserve and release each for two real attempts');
  f.ledger.release('memory');
  await f.pump();
  assert.deepEqual(f.calls.launches, []);
  assert.equal((await f.request()).startOutcome.status, 'started');
  assert.deepEqual(f.calls.launches, ['root']);
});

test('a stopped generation cannot retry; a new generation replaces its stale wait and starts at the base delay', async t => {
  const f = await fixture(t);
  const first = await f.startAuto();
  await f.auto.stop('p');
  const rev = f.revision();
  t.mock.timers.tick(5_000);
  await f.pump();
  assert.equal(f.revision(), rev);
  const second = await f.startAuto();
  assert.notEqual(first, second);
  assert.equal(f.wait()?.autoGeneration, second);
  assert.equal(f.wait().retryAfter - Date.now(), 5_000);
  assert.equal(f.wait().since, Date.now());
  await f.unlock(); await f.auto.tick();
  assert.deepEqual(f.calls.launches, ['root']);
});

test('a waiting p0 does not preempt or block CPU backfill, and a changed wait code resets the delay', async t => {
  const f = await fixture(t, { seed: legacy, cpu: true });
  await f.startAuto();
  assert.deepEqual(f.calls.launches, ['cpu']);
  assert.equal(f.wait().retryAfter, f.now + 5_000);
  await f.patch('p', 'root', { resourceWait: { ...f.wait(), code: 'HOST_QUOTA' } });
  assert.equal((await f.request()).startOutcome.code, busy);
  assert.equal(f.wait().since, f.now);
  assert.equal(f.wait().retryAfter, f.now + 5_000);
});

test('auto dispatch cannot take over a manual wait or stop maintaining the project', async t => {
  const f=await fixture(t,{seed:legacy});
  await f.startAuto();
  const count=f.calls.dispatch;
  await f.auto.tick(); assert.ok(f.calls.dispatch>count);
  t.mock.timers.setTime(f.wait().retryAfter);
  await f.auto.tick(); assert.equal(f.wait().autoGeneration,null);
  await f.auto.stop('p'); await f.unlock(); await f.pump();
  assert.deepEqual(f.calls.launches,['root']);
});
test('a p0 cannot preempt a CPU task to obtain a card held by another project',async t=>{
  const f=await fixture(t,{busySlots:true});
  const result=await f.dispatchOnce('p');
  assert.equal(result.preempted,undefined);assert.ok(!f.calls.preempted);
});
test('partial dispatch at the node cap keeps the existing queue alive',async t=>{
  const f=await fixture(t,{extra:16,maxNodes:17});
  await f.startAuto();assert.equal(f.auto.statusOf('p').status,'running');
  await f.unlock();await f.auto.tick();assert.equal(f.calls.launches.length,1);
});
test('on unlock an unavailable card replaces the busy reason instead of racing the budget each tick',async t=>{
  const f=await fixture(t);await f.startAuto();
  await f.unlock(); f.loseDevice(); await f.auto.tick();
  assert.equal(f.wait().code,'physical_devices_unavailable');
  const writes=f.calls.budget.length;
  await f.auto.tick();await f.pump();assert.equal(f.calls.budget.length,writes);
});
