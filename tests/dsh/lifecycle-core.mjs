/** Only imported by the isolated DSH Host driver. All backends and workers here
 * are inert; no physical tools, device probes, real processes or Git calls. */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from './cases.mjs';
import { createRuntime } from '../../host/runtime.js';
import { closeAttempt, openAttempt, scopeOf, sameOwner, settleAttempt, stopStatus } from '../../host/runtime/attempt-lifecycle.js';
import { verifyHostCleanup } from '../../host/runtime/host-cleanup.js';
import { killSessionJobs } from '../../host/runtime/reaper.js';
import { createHostRecovery } from '../../host/runtime/host-recovery.js';
import { createRetryLifecycle } from '../../host/runtime/retry-lifecycle.js';

const claim = { leaseId: 'mock-lease', decisionId: 'd1', broker: 'local-pool' };
const lease = { projectId: 'p', nodeId: 'n', leaseId: claim.leaseId, broker: 'local-pool', forAttempt: 1 };
const planned = () => ({ id: 'n', projectId: 'p', currentAttempt: 0, rev: 1, status: 'planned', title: 'fixture', prompt: 'no worker',
  claim: structuredClone(claim), needs: {}, execution: { driver: 'dsh' }, sessionId: 'before', git: { branch: 'fixture' }, timeboxMs: 60000 });
const input = { project: { id: 'p', config: {}, mode: 'auto', autoState: { status:'running', startedAt: 10 } },
  lease: { ...lease, hardEndAt: 5000 }, selection: { provider: 'fake', model: 'inert' }, sessionId: 's1', anchorSessionId: 'a1', now: 1000, autoGeneration: 10 };

test('runtime cannot construct a no-admission bypass', () => {
  assert.throws(() => createRuntime({ kernel: { executor: {} }, store: {} }), { code: 'host_admission_required' });
});

test('shared attempt generation, bounded deadline, terminal close and stop reasons', () => {
  const n = planned();
  assert.equal(openAttempt(n, input), 5000);
  assert.equal(n.currentAttempt, 1);
  assert.equal(n.attempts[0].autoGeneration, 10);
  assert.equal(sameOwner({ ...n, sessionId: 'replacement' }, scopeOf(n)), false);
  closeAttempt(n, 'cancelled', 'preempted', 4200);
  closeAttempt(n, 'failed', 'timeout', 5100);
  assert.equal(n.attempts[0].endedAt, 4200);
  assert.equal(n.attempts[0].stopReason, 'preempted');
  for (const kind of ['cancel','preempted','requeue','dispose']) assert.equal(stopStatus(kind), 'cancelled');
  for (const kind of ['timeout','failure','resource_lost']) assert.equal(stopStatus(kind), 'failed');
  assert.throws(() => openAttempt(planned(), { ...input, autoGeneration: 9 }), { code: 'auto_stopped' });
  assert.throws(() => openAttempt(planned(), { ...input, now: 5001 }), { code: 'host_deadline' });
});

for (const fault of ['unconfirmed-physical', 'contradictory-ack', 'finalize', 'none']) {
  test(`physical cleanup before raw release before kernel before quota: ${fault}`, async () => {
    const events = [];
    const result = await settleAttempt({ projectId: 'p', nodeId: 'n' }, {
      own() {}, physical() { events.push('physical'); return { verifiedClean: fault !== 'unconfirmed-physical' }; },
      release() { events.push('release'); return { released: true, held: fault === 'contradictory-ack' }; },
      commit({ clean }) { events.push(clean ? 'commit' : 'hold'); },
      finalize() { events.push('finalize'); return { released: fault !== 'finalize' }; },
    });
    assert.equal(result.released, fault === 'none');
    assert.deepEqual(events, fault === 'unconfirmed-physical' ? ['physical', 'hold'] :
      fault === 'contradictory-ack' ? ['physical', 'release', 'hold'] : ['physical', 'release', 'commit', 'finalize']);
  });
}

test('late lease ACK cannot clear a new owner or invoke finalize', async () => {
  let fresh = true;
  await assert.rejects(settleAttempt({}, { own() { if (!fresh) throw new Error('stale'); },
    physical: () => ({ verifiedClean: true }), release() { fresh = false; return {released:true}; },
    commit: () => assert.fail('late ACK committed'), finalize: () => assert.fail('late ACK finalized'),
  }), /stale/);
});

test('remote cleanup requires positive, lease-bound evidence; local silence never suffices', async () => {
  const node = planned();
  const args = { ctx: {}, node, owner() {}, lease: { ...lease, placement: 'fleet' } };
  for (const reply of [undefined, {verifiedClean:true}, {verifiedClean:false,leaseId:'mock-lease'}, {verifiedClean:true,leaseId:'other'}]) {
    assert.equal((await verifyHostCleanup({ ...args, hostAdmission: { confirmRemoteCleanup: () => reply } })).verifiedClean, false);
  }
  const valid = await verifyHostCleanup({ ...args, hostAdmission: { confirmRemoteCleanup: () => ({ verifiedClean: true, leaseId: 'mock-lease' }) } });
  assert.equal(valid.verifiedClean, true); assert.equal(valid.remoteLeaseId, 'mock-lease');
});

test('DSH job reaper never cancels unowned, finished or foreign jobs', async () => {
  let live = true;
  const calls = [];
  const jobs = { list: () => [{id:'one',owner:'ours',status:live ? 'running' : 'cancelled'},
    {id:'two',owner:'theirs',status:'running'}, {id:'three',status:'running'}, {id:'four',owner:'ours',status:'completed'}],
    kill(id, owner) { calls.push([id, owner]); live=false; return 'requested'; } };
  assert.deepEqual(await killSessionJobs({get: () => jobs}, 'ours'), ['one']);
  assert.deepEqual(calls, [['one','ours']]);
});

test('cold Cluster ghost never clears ownership based on local process absence', async () => {
  const p = input.project;
  const n = { ...planned(), status: 'running', lease: { ...lease, broker: 'cluster' }, timestamps: {startedAt:1} };
  const store = {listProjects: () => [p], listNodes: () => [n]};
  const recovery = createHostRecovery({store, active:new Map(), hostAdmission:{ release(){assert.fail('must not release');} }});
  assert.deepEqual(await recovery.sweepGhostAttempts(1e9), []);
  assert.equal(await recovery.cancelGhost(n), false);
  assert.equal(n.status, 'running');
});

test('stopped and stale automatic retries never request another grant', async () => {
  const n = { ...planned(), status:'failed', claim:undefined, error:{code:'stream_disconnected'} };
  const p = { ...input.project, mode: 'manual' };
  const life = createRetryLifecycle({ store: { getNode: () => n, getProject: () => p, withProjectLock: (_id, fn) => fn() },
    kernel:{executor:{}}, requireNode:() => n, requireProject:() => p, lifetime:new AbortController(), needsSandbox:() => false,
    start() { assert.fail('unexpected start'); } });
  await life.hostAutoUpgrade({projectId:'p',nodeId:'n',owner:scopeOf(n),autoGeneration:10}, 'run');
  await assert.rejects(life.retry('p','n',{autoGeneration:10}), {code:'auto_stopped'});
  await assert.rejects(life.retry('p','n',{retryOwner:scopeOf({...n, sessionId:'stale'})}), {code:'stale_basis'});
});

/** Host lane fixture: optional isolated worktree path & verifier; no real processes or Git calls. */
function hostFixture({ worktreePath = null, verifyWorktree = null } = {}) {
  const project = { id:'p', revision:1, config:{routing:{autoRetry:false},nodeTimeoutMinutes:1}, mode:'manual' };
  const baseNode = planned();
  let node = {
    ...baseNode,
    git: { ...baseNode.git, ...(worktreePath ? { worktreePath } : {}) },
    hostBudgetReservation:{reservationId:'r1',brokerId:'local-pool',bound:{leaseId:lease.leaseId}},
  };
  const calls = [];
  const store = { getNode:()=>node, getProject:()=>project, listProjects:()=>[project], listNodes:()=>[node],
    withProjectLock:(_id,fn)=>fn(), withWritePermit:fn=>fn() };
  const kernel = { executor: { commitLocked(_pid, spec) {
    assert.equal(spec.basis,node.rev);
    for (const m of spec.mutations) { if (m.op === 'node.put') node = structuredClone(m.node); calls.push(m.eventType); }
    node.rev = ++project.revision; return {ok:true, revision:node.rev};
  } } };
  const proof = { verifiedClean: false };
  const admission = { request:()=>assert.fail('no second acquire'),verify:()=>true,beforeEffects:()=>({ok:true}),
    drainDevice() {calls.push('drain');return proof;}, release() { calls.push('release'); return {released:true}; },
    finalize() {calls.push('finalize');delete node.hostBudgetReservation;return {released:true};} };
  let spec;
  const ctx = { agentDefaultModel:{currentSelection:()=>({provider:'fake',model:'inert'})},llm:{},
    agents:{get:()=>null,create:async()=>({agent:{},dispose(){}})},
    subagents:{ async startActivation(request) { spec = request; return {result:new Promise(()=>{}),dispose(){calls.push('dispose');}}; } } };
  const git = { async ensureWorktree(){}, ...(verifyWorktree ? { verifyWorktree } : {}) };
  const runtime = createRuntime({ctx,store,kernel,git,hostAdmission:admission});
  return { runtime,calls,proof,get node(){return node;},get spec(){return spec;},
    start:()=>runtime.start('p','n',{decisionId:'d1',lease:{ ...lease, devicePolicy:{physicalDevices:[5]},deviceIds:['fixture:5'] }}) };
}

test('device-restricted worker exits into cleanup-pending; confirmed sweep settles exactly once', async t => {
  const worktreePath = await mkdtemp(join(tmpdir(), 'dsh-lifecycle-wt-'));
  t.after(() => rm(worktreePath, { recursive: true, force: true }));
  const f = hostFixture({
    worktreePath,
    verifyWorktree: async (_project, current) => (current?.git?.worktreePath === worktreePath ? worktreePath : null),
  });
  t.after(() => f.runtime.dispose());
  assert.equal((await f.start()).startOutcome.status,'started');
  assert.equal(f.spec.request.agentPreset, 'lab-device-worker');
  assert.match(f.spec.request.prompt[0].text, /metainfer_device_exec/);
  assert.doesNotMatch(f.spec.request.prompt[0].text, /CUDA_VISIBLE_DEVICES=/);
  const cancelled = await f.runtime.cancel('p','n');
  assert.equal(cancelled.startOutcome.status,'held');
  assert.equal(f.node.hostBudgetCleanup.phase,'cleanup-pending');
  assert.equal(f.calls.filter(c=>c==='release').length,0);
  await assert.rejects(f.runtime.retry('p','n'), {code:'host_budget_held'});
  f.proof.verifiedClean = true;
  const later = Date.now()+180000;
  assert.equal((await f.runtime.sweepGhostAttempts(later))[0]?.action,'terminal_released');
  assert.equal(f.node.hostBudgetCleanup.verifiedClean,true); assert.equal(f.node.claim,undefined);
  assert.equal(f.node.lease,undefined); assert.equal(f.node.hostBudgetReservation,undefined);
  assert.deepEqual(await f.runtime.sweepGhostAttempts(later+180000),[]);
  assert.equal(f.calls.filter(c=>c==='release').length,1);assert.equal(f.calls.filter(c=>c==='finalize').length,1);
});

test('device-restricted worker without verified worktree stays held across sweeps', async t => {
  const f = hostFixture(); t.after(() => f.runtime.dispose());
  assert.equal((await f.start()).startOutcome.status,'started');
  const cancelled = await f.runtime.cancel('p','n');
  assert.equal(cancelled.startOutcome.status,'held');
  assert.equal(f.node.hostBudgetCleanup.phase,'cleanup-pending');
  f.proof.verifiedClean = true;
  const later = Date.now()+180000;
  assert.deepEqual(await f.runtime.sweepGhostAttempts(later),[]);
  assert.equal(f.node.hostBudgetCleanup.phase,'cleanup-pending');
  assert.ok(f.node.claim); assert.ok(f.node.lease); assert.ok(f.node.hostBudgetReservation);
  assert.equal(f.calls.filter(c=>c==='release').length,0);assert.equal(f.calls.filter(c=>c==='finalize').length,0);
});

test('concurrent preemption and cancel retain the first winner and finalize only once', async t => {
  const f = hostFixture(); t.after(() => f.runtime.dispose());
  f.proof.verifiedClean=true;
  await f.start();
  await Promise.all([f.runtime.preempt('p','n',{forNodeId:'n2'}), f.runtime.cancel('p','n')]);
  assert.equal(f.node.status,'cancelled'); assert.equal(f.node.termination.kind,'preempted');
  assert.equal(f.node.preemption.forNodeId,'n2'); assert.equal(f.node.preemption.appeal.status,'open');
  assert.equal(f.calls.filter(c=>c==='release').length,1);assert.equal(f.calls.filter(c=>c==='finalize').length,1);
});
