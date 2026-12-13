/** DSH Host regression fixtures: no hardware, HTTP, worker or Agent launches. */
import { test } from './dsh/cases.mjs';
import assert from 'node:assert/strict';
import { createHostAdmission } from '../host/dispatch/host-admission.js';
import { createBudgetBroker } from '../host/dispatch/budget-broker.js';
import { createClusterBroker } from '../host/dispatch/brokers.js';
import { createHostBudget } from '../host/dispatch/host-budget.js';
import { createHostBudgetWriter } from '../host/dispatch/host-budget-writer.js';
import { requestForProject } from '../host/dispatch/project-request.js';
import { createKernel } from '../host/kernel/instance.js';
import { openStore } from '../host/store.js';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';

const actor = { kind: 'system', id: 'cluster-queue-fixture' };
const clock = () => 1000;
async function fixture(t, { auto = false, onQueued } = {}) {
  const base = process.env.METAINFER_CHECK_ROOT;
  const dir = base ? `${base}/queue-${crypto.randomUUID()}` : null;
  const paths = dir ? { walFile: `${dir}/wal.sqlite`, eventArchiveRoot: `${dir}/archives`,
    eventStoreRoot: `${dir}/events`, legacyEventsDir: `${dir}/no-legacy` } : {};
  const store = await openStore(storeContext(memoryDomain(), { kernel: { hotEvents: 10000, ...paths } }));
  const kernel = createKernel({ store, clock });
  t.after(async () => { kernel.dispose(); await store.close(); });
  const node = { id: 'n', projectId: 'p', status: 'planned', currentAttempt: 0, sessionId: 'base',
    needs: { gpu: 1 }, execution: { driver: 'dsh', profile: 'dsh' }, timeboxMs: 60000, timestamps: { createdAt: 1 } };
  const seeded = await kernel.executor.bootstrapProject('p', {
    id: 'p', name: 'queue-only', revision: 0, mode: auto ? 'auto' : 'manual', autoState: { status: auto ? 'running' : 'off', startedAt: 123 },
    counters: { eventSeq: 0, nextNodeSeq: 2, nodes: 0, cycles: 0 }, createdAt: 1, updatedAt: 1,
    config: { executionMode: 'cluster', nodeTimeoutMinutes: 1, maxRunningNodes: 1, resourcePools: { gpu: 1 } },
  }, { actor, mutations: [{ op: 'node.create', node }] });
  assert.equal(seeded.ok, true);
  kernel.load('p');
  store.setStrictWrites('throw');
  const readNode = (p = 'p', n = 'n') => structuredClone(store.getNode(p, n));
  const readProject = (p = 'p') => store.getProject(p);
  const budget = createHostBudget({ clock, readProject, readNode, readNodes: p => store.listNodes(p),
    commitReservation: createHostBudgetWriter({ store, kernel }) });
  const calls = { acquire: 0, status: 0, release: [], cancel: [], start: [] };
  const remote = { coordinator: true, coordinatorId:'coordinator', draining: false, clusterId: 'c', leases: [], queue: [] };
  const origin = { enabled: true, coordinatorId:'coordinator', clusterId: 'c', managerId: 'mgr', coordinatorUrl: 'https://inert.invalid',
    machineId: 'm', instanceId: 'holder', devices: [{ id: 'm:fake' }] };
  const cluster = {
    enabled: true,
    getStatus: () => origin,
    async acquire(req) {
      calls.acquire++;
      remote.queue.push({ holderId: 'holder', requestId: req.requestId, projectId: 'p', nodeId: 'n', queueTicket: 'qt', position: 1 });
      return { status: 'queued', queueTicket: 'qt', position: 1 };
    },
    async refreshStatus() { calls.status++; return structuredClone(remote); },
    async cancelQueued({ origin: ignored, ...receipt }) {
      calls.cancel.push(receipt);
      if (remote.leases.length) return { status: 'unknown' };
      remote.queue = [];
      return { status: 'cancelled', ...receipt };
    },
    async release(id) { calls.release.push(id); remote.leases = []; return { status: 'released' }; },
  };
  const raw = createClusterBroker({ cluster, clock });
  const broker = createBudgetBroker({ raw, budget, readNode, readProject, clock, onQueued });
  const all = new Map([['cluster', broker]]);
  const admission = createHostAdmission({ store, kernel, cluster, budget, brokersFor: async () => all, clock,
    start: async (p, n, opts) => {
      calls.start.push({ p, n, opts, verified: await admission.verify(readProject(), readNode(), opts.lease, opts.decisionId) });
      return { startOutcome: { status: 'started', attempt: 1, sessionId: 'inert' } };
    } });
  function promote() {
    const [row] = remote.queue.splice(0, 1);
    remote.leases.push({ ...row, machineId: 'm', deviceIds: ['m:fake'], leaseId: 'lease', placement: 'local',
      grantedAt: 900, expiresAt: 121000 });
  }
  async function change(op) {
    const result = await kernel.executor.commit('p', { actor, mutations: [op] });
    assert.equal(result.ok, true, JSON.stringify(result));
  }
  const stop = () => change({ op: 'project.update', set: { mode: 'manual', autoState: { status: 'off', startedAt: 123 } } });
  const cancel = () => change({ op: 'node.put', node: { ...readNode(), status: 'cancelled' } });
  const request = () => admission.request('p', 'n', auto ? { autoGeneration: 123 } : {});
  const submit = () => broker.acquire(requestForProject(readProject(), readNode(), cluster, auto ? { autoGeneration: 123 } : {}));
  const restart = () => {
    origin.managerId = 'after-restart';
    const fresh = { ...cluster };
    const budget2 = createHostBudget({clock,readProject,readNode,readNodes:p=>store.listNodes(p),commitReservation:createHostBudgetWriter({store,kernel})});
    const raw2 = createClusterBroker({cluster:fresh,clock});
    const broker2 = createBudgetBroker({raw:raw2,budget:budget2,readNode,readProject,clock});
    const resumed = createHostAdmission({store,kernel,cluster:fresh,budget:budget2,clock,brokersFor:async()=>new Map([['cluster',broker2]]),
      start:async (p,n,opts) => {
        calls.start.push({p,n,opts,verified:await resumed.verify(readProject(),readNode(),opts.lease,opts.decisionId)});
        return {startOutcome:{status:'started',attempt:1,sessionId:'inert'}};
      }});
    return resumed;
  };
  return { calls, remote, origin, cluster, broker, budget, admission, readNode, request, promote, stop, cancel, submit, restart };
}

for (const fault of ['none','changed-coordinator','ticket-mismatch','stopped']) {
  test(`cold receipt reconciliation: ${fault}`, async t => {
    const f = await fixture(t, {auto:true});
    await f.request();
    assert.equal(f.readNode().hostBudgetReservation.queueReceipt.ticket, 'qt');
    const resumed = f.restart();
    if (fault === 'changed-coordinator') f.remote.coordinatorId = 'replacement';
    if (fault === 'ticket-mismatch') f.remote.queue[0].queueTicket = 'other';
    if (fault === 'stopped') await f.stop();
    else f.promote();
    await resumed.pumpLeases();
    assert.equal(f.calls.start.length, fault === 'none' ? 1 : 0);
    if (fault === 'none') assert.equal(f.calls.start[0].verified, true);
    if (fault === 'stopped') assert.equal(f.readNode().hostBudgetReservation, undefined);
    assert.equal(f.calls.acquire,1);
  });
}

test('manual queued -> fresh status -> bound claim, exactly one acquire and launch', async t => {
  const f = await fixture(t);
  assert.equal((await f.request()).startOutcome.status, 'queued');
  assert.equal(f.readNode().resourceWait.backend, 'cluster');
  assert.equal(f.readNode().hostBudgetReservation.state, 'external-pending');
  await f.admission.pumpLeases();
  assert.equal(f.budget.snapshot('p').slotsUsed, 1);
  assert.equal(f.calls.start.length, 0);
  f.promote();
  await f.broker.releaseOrphans();
  assert.equal(f.calls.release.length, 0, 'sweep cannot reclaim a grant meant for launch');
  await Promise.all([f.admission.pumpLeases(), f.admission.pumpLeases(), f.request()]);
  assert.equal(f.calls.acquire, 1);
  assert.equal(f.calls.start.length, 1);
  assert.equal(f.calls.start[0].verified, true);
  assert.equal(f.readNode().hostBudgetReservation.bound.leaseId, 'lease');
  assert.equal(f.readNode().claim.decisionId, f.calls.start[0].opts.decisionId);
});

test('auto broker receipt recovers without a manual wait row and preserves its generation', async t => {
  let queued;
  const f = await fixture(t, { auto: true, onQueued: input => { queued = input; } });
  await f.submit();
  assert.equal(queued.req.autoGeneration, 123);
  assert.equal(queued.token.reservationId, f.readNode().hostBudgetReservation.reservationId);
  f.promote();
  await f.admission.pumpLeases();
  assert.equal(f.calls.start[0].opts.lease.autoGeneration, 123);
  assert.equal(f.calls.start[0].verified, true);
  assert.equal(f.calls.acquire, 1);
});

test('cancel ungranted ticket only on exact remote acknowledgement; no second acquire', async t => {
  const f = await fixture(t);
  await f.request();
  await f.cancel();
  const cancel = f.cluster.cancelQueued;
  f.cluster.cancelQueued = async ({ origin, ...r }) => ({ status: 'cancelled', ...r, requestId: 'wrong' });
  assert.equal((await f.admission.cancelQueued('p', 'n')).released, false);
  assert.equal(f.budget.snapshot('p').slotsUsed, 1);
  f.cluster.cancelQueued = cancel;
  await f.admission.pumpLeases();
  assert.equal(f.calls.cancel.length, 1);
  assert.equal(f.budget.snapshot('p').slotsUsed, 0);
  assert.equal(f.calls.start.length, 0);
  assert.equal(f.calls.acquire, 1);
});

test('stop races promotion and an uncertain release: never launch, retain quota until confirmed', async t => {
  const f = await fixture(t, { auto: true });
  await f.submit();
  f.promote();
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const status = f.cluster.refreshStatus;
  f.cluster.refreshStatus = async () => { entered.resolve(); await resume.promise; return status(); };
  const release = f.cluster.release;
  f.cluster.release = async () => ({ status: 'pending' });
  const poll = f.admission.pumpLeases();
  await entered.promise;
  await f.stop();
  await f.admission.cancelQueued('p', 'n', { autoOnly: true });
  resume.resolve();
  await poll;
  assert.equal(f.calls.start.length, 0);
  assert.equal(f.budget.snapshot('p').slotsUsed, 1);
  f.cluster.release = release;
  await f.admission.pumpLeases();
  assert.deepEqual(f.calls.release, ['lease']);
  assert.equal(f.budget.snapshot('p').slotsUsed, 0);
  assert.equal(f.calls.start.length, 0);
  assert.equal(f.calls.acquire, 1);
});

for (const [name, corrupt] of [
  ['absent', f => { f.remote.leases = []; }],
  ['wrong holder', f => { f.remote.leases[0].holderId = 'other'; }],
  ['wrong ticket', f => { f.remote.leases[0].queueTicket = 'other'; }],
  ['wrong machine', f => { f.remote.leases[0].machineId = 'elsewhere'; }],
  ['wrong shape', f => { f.remote.leases[0].deviceIds = []; }],
  ['other manager', f => { f.origin.managerId = 'replacement'; }],
  ['draining', f => { f.remote.draining = true; }],
  ['ambiguous', f => { f.remote.queue.push({ ...f.remote.leases[0] }); }],
  ['malformed', f => { f.remote.queue.push(null); }],
  ['transport', f => { f.cluster.refreshStatus = async () => { throw Error('lost'); }; }],
]) test(`normal ticket: ${name} cannot launch or free quota`, async t => {
  const f = await fixture(t);
  await f.request(); f.promote(); corrupt(f);
  await f.admission.pumpLeases(); await f.request();
  assert.equal(f.calls.acquire, 1);
  assert.equal(f.calls.start.length, 0);
  assert.equal(f.calls.release.length, 0);
  assert.equal(f.budget.snapshot('p').slotsUsed, 1);
  assert.equal(f.readNode().hostBudgetReservation.state, 'external-pending');
});

test('a lost original acquire reply cannot be inferred to be a queue receipt', async t => {
  const f = await fixture(t);
  const original = f.cluster.acquire;
  f.cluster.acquire = async req => { await original(req); throw Error('lost response'); };
  await f.request(); f.promote(); await f.admission.pumpLeases(); await f.request();
  assert.equal(f.calls.acquire, 1);
  assert.equal(f.calls.status, 0);
  assert.equal(f.calls.start.length, 0);
  assert.equal(f.budget.snapshot('p').slotsUsed, 1);
});
