import test from 'node:test';
import assert from 'node:assert/strict';
import { createHostAdmission } from '../host/dispatch/host-admission.js';
import { createSandboxRuntime } from '../host/sandbox-runtime.js';
import { createSandboxBackend } from '../host/sandbox-backend.js';
import { getSandboxTarget, sha256, canonicalJson } from '../host/sandbox-targets.js';
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHostBudget } from '../host/dispatch/host-budget.js';
import { createHostBudgetWriter } from '../host/dispatch/host-budget-writer.js';
import { createDispatchEnvelope } from '../host/dispatch/envelope.js';
import { createBudgetBroker } from '../host/dispatch/budget-broker.js';
import { createLocalPoolBroker, createSandboxAdmissionBroker } from '../host/dispatch/brokers.js';
import { defaultRequestFor } from '../host/dispatch/deterministic-strategy.js';
import { createKernel } from '../host/kernel/instance.js';
import { openStore } from '../host/store.js';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';
const actor={kind:'system',id:'budget-joint-test'};
const local={profile:'dsh',driver:'dsh'},remote={profile:'remote',driver:'dsh',sandboxProfile:'pclab19'};
function deferred(){let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};}
async function fixture({max=1,gpu=4,needA={gpu:1},needB={gpu:1},writeGate=null}={}){
 const store=await openStore(storeContext(memoryDomain(),{kernel:{hotEvents:100000}})),kernel=createKernel({store});
 const nodes=[['a',local,needA],['b',remote,needB]].map(([id,execution,needs])=>({id,projectId:'p',rev:1,status:'planned',kind:'experiment',currentAttempt:0,sessionId:'s-'+id,attempts:[],execution,needs,timeboxMs:60000,timestamps:{createdAt:1}}));
 const boot=await kernel.executor.bootstrapProject('p',{id:'p',name:'joint-only',revision:0,mode:'manual',config:{maxRunningNodes:max,resourcePools:{gpu}},counters:{eventSeq:0,nextNodeSeq:3,nodes:0,cycles:0},createdAt:1,updatedAt:1},{actor,mutations:nodes.map(node=>({op:'node.create',node}))});assert.equal(boot.ok,true);kernel.load('p');store.setStrictWrites('throw');
 const readNode=(p,n)=>{const value=store.getNode(p,n);return value?structuredClone(value):null;};
 const writer=createHostBudgetWriter({store,kernel});
 const budget=createHostBudget({readProject:p=>store.getProject(p),readNodes:p=>store.listNodes(p),readNode,commitReservation:cmd=>writeGate?writeGate(cmd,writer):writer(cmd)});
 const limits=()=>({maxRunningNodes:max,resourcePools:{gpu}});
 const rawLocal=createLocalPoolBroker({limits}),rawRemote=createSandboxAdmissionBroker({limits,readNode});
 const wrap=raw=>createBudgetBroker({raw,budget,readNode});
 const brokers={local:wrap(rawLocal),remote:wrap(rawRemote)};
 const patch=async(id,set={},unset=[])=>{const n=readNode('p',id),next={...n,...structuredClone(set)};for(const k of unset)delete next[k];const r=await kernel.executor.commit('p',{actor,basis:n.rev,nodeId:id,expectedProjectRevision:store.getProject('p').revision,mutations:[{op:'node.put',nodeId:id,node:next}]});assert.equal(r.ok,true,JSON.stringify(r));};
 const req=id=>defaultRequestFor('p',readNode('p',id));
 return {store,kernel,readNode,budget,brokers,rawLocal,rawRemote,wrap,patch,req};
}
test('real shared budget and raw brokers deny two grants with maxRunningNodes one',async()=>{
 const f=await fixture();const [a,b]=await Promise.all([f.brokers.local.acquire(f.req('a')),f.brokers.remote.acquire(f.req('b'))]);
 assert.equal([a,b].filter(x=>x.status==='granted').length,1);assert.equal(f.budget.snapshot('p').slotsUsed,1);
 assert.equal(f.rawLocal.size+f.rawRemote.size,1);
});
test('real resource vector GPU3 plus GPU2 exceeds one common quota of four',async()=>{
 const f=await fixture({max:4,needA:{gpu:3},needB:{gpu:2}});assert.equal((await f.brokers.local.acquire(f.req('a'))).status,'granted');
 assert.equal((await f.brokers.remote.acquire(f.req('b'))).status,'queued');assert.equal(f.budget.snapshot('p').quotaUsed.gpu,3);
});
test('actual raw-release/durable-cleanup gap never admits another lane',async()=>{
 const f=await fixture();const r=await f.brokers.remote.acquire(f.req('b'));assert.equal(r.status,'granted');
 const lease=r.lease;
 await f.patch('b',{currentAttempt:1,sessionId:'new-b',admission:lease,claim:{leaseId:lease.leaseId,decisionId:'d'},sandbox:{backend:'opensandbox',profile:'pclab19',bindingId:'no-create',state:'noCapacity',verifiedClean:true,operations:{}}});
 assert.equal((await f.brokers.remote.release(lease.leaseId)).released,true);assert.equal(f.rawRemote.size,0);
 assert.equal(f.budget.snapshot('p').slotsUsed,1);assert.equal((await f.brokers.local.acquire(f.req('a'))).status,'queued');
 assert.equal((await f.brokers.remote.finalizeRelease(lease.leaseId)).released,false);
 await f.patch('b',{},['claim','admission']);assert.equal((await f.brokers.remote.finalizeRelease(lease.leaseId)).released,true);
 assert.equal(f.budget.snapshot('p').slotsUsed,0);assert.equal((await f.brokers.local.acquire(f.req('a'))).status,'granted');
});
test('a clear kernel CAS rejection after raw cleanup retains common quota',async()=>{
 const f=await fixture({writeGate:(cmd,writer)=>cmd.reservation===null?{ok:false,code:'stale'}:writer(cmd)});
 const r=await f.brokers.local.acquire(f.req('a'));assert.equal(r.status,'granted');assert.equal((await f.brokers.local.release(r.lease.leaseId)).released,true);
 assert.equal((await f.brokers.local.finalizeRelease(r.lease.leaseId)).released,false);assert.equal(f.budget.snapshot('p').slotsUsed,1);
 assert.equal((await f.brokers.remote.acquire(f.req('b'))).status,'queued');
});
test('external cluster promise holds real common quota before resolution',async()=>{
 const gate=deferred(),entered=deferred();let called=false;const f=await fixture();
 const raw={id:'cluster',async acquire(req){called=true;entered.resolve();await gate.promise;return {status:'granted',lease:{broker:'cluster',projectId:'p',nodeId:'a',leaseId:'cluster-one',resources:req.resources}};},verify:async()=>true,release:async()=>({released:true})};
 const cluster=f.wrap(raw),pending=cluster.acquire(f.req('a'));
 await entered.promise;assert.equal(called,true);
 assert.equal(f.readNode('p','a').hostBudgetReservation.effectStarted,true);assert.equal((await f.brokers.remote.acquire(f.req('b'))).status,'queued');
 gate.resolve();assert.equal((await pending).status,'granted');assert.equal(f.budget.snapshot('p').slotsUsed,1);
});
test('cold physical-clean but Unknown command still blocks both raw lanes',async()=>{
 const f=await fixture();await f.patch('a',{status:'cancelled',sandbox:{backend:'opensandbox',profile:'pclab19',bindingId:'old',state:'released',verifiedClean:true,operations:{exec:{state:'unknown'}}}});
 assert.notEqual((await f.brokers.remote.acquire(f.req('b'))).status,'granted');assert.equal(f.rawRemote.size,0);assert.equal(f.budget.snapshot('p').slotsUsed,1);
});

test('actual envelope finalizes common quota only after kernel queued cleanup',async()=>{
 const f=await fixture();const granted=await f.brokers.remote.acquire(f.req('b'));assert.equal(granted.status,'granted');
 const envelope=createDispatchEnvelope({projectId:'p',executor:f.kernel.executor,projection:f.kernel.projection,brokers:new Map([['sandbox-admission',f.brokers.remote]]),launcher:{async start(){
   await f.patch('b',{currentAttempt:1,sessionId:'begun-b',sandbox:{backend:'opensandbox',profile:'pclab19',bindingId:'known-no-cap',state:'noCapacity',verifiedClean:true,operations:{}}});
   return {node:f.readNode('p','b'),startOutcome:{status:'queued',code:'NO_CAPACITY',verifiedClean:true,retryable:true,attempt:1,sessionId:'begun-b'}};
 }}});
 const result=await envelope.submit(actor,{kind:'start',nodeId:'b',lease:granted.lease,basis:f.readNode('p','b').rev,reason:'inert queue'});
 assert.equal(result.startOutcome.status,'queued');assert.equal(f.readNode('p','b').claim,undefined);assert.equal(f.readNode('p','b').admission,undefined);
 assert.equal(f.budget.snapshot('p').slotsUsed,0);assert.equal((await f.brokers.local.acquire(f.req('a'))).status,'granted');
});

test('actual dispatch round uses post-reservation basis without changing raw lease bytes',async()=>{
 const {dispatchRound}=await import('../host/dispatch/round.js');const f=await fixture();const candidate=f.readNode('p','b');
 const envelope=createDispatchEnvelope({projectId:'p',executor:f.kernel.executor,projection:f.kernel.projection,brokers:new Map([['sandbox-admission',f.brokers.remote]]),launcher:{async start(){
  await f.patch('b',{status:'running',currentAttempt:1,sessionId:'round-b'});return {node:f.readNode('p','b'),startOutcome:{status:'started',attempt:1,sessionId:'round-b'}};
 }}});
 const result=await dispatchRound({projectId:'p',candidates:[candidate],requestFor:defaultRequestFor,brokerFor:()=>f.brokers.remote,submit:decision=>envelope.submit(actor,decision),maxStarts:1});
 assert.equal(result.started,1,JSON.stringify(result));assert.equal(f.readNode('p','b').status,'running');assert.equal(candidate.rev,1);
});

// Real cold adoption, raw lease, kernel and project budget; no Bridge/GPU.
function sandboxLane(f, backend) {
  const brokers = new Map([['sandbox-admission', f.brokers.remote]]);
  let lane;
  const admission = createHostAdmission({ ...f, brokersFor: async () => brokers, start: (...args) => lane.start(...args) });
  lane = createSandboxRuntime({ ...f, backend: { ...backend, isSandbox: () => true },
    admission: { ...admission, release: (pid, lease) => admission.release(pid, lease.nodeId, lease) },
    worker: { select() { throw Error('fixture stops after re-admission, before effects'); } } });
  return lane;
}
async function coldStart(f) {
  f.rawRemote = createSandboxAdmissionBroker({ readNode: f.readNode, limits: () => ({maxRunningNodes:1,resourcePools:{gpu:4}}) });
  f.brokers.remote = f.wrap(f.rawRemote);
  await f.brokers.remote.adopt(f.readNode('p', 'b').admission);
}

test('manual recheck of a cold preflight gate releases the expired permit before a fresh admission', async () => {
  const f = await fixture(); let ready = false, checks = 0;
  const backend = { async preflight() { checks++; return { ready, blockers: ['STOP'] }; } };
  const first = await sandboxLane(f, backend).start('p', 'b');
  assert.equal(first.startOutcome.code, 'PREFLIGHT_BLOCKED');
  const original = f.readNode('p','b');
  await f.patch('b', { admission: { ...original.admission, hardEndAt: 1 } }, ['resourceWait']);
  await coldStart(f);
  const lane = sandboxLane(f, backend), held = f.readNode('p','b');
  await lane.pumpLeases(); assert.equal(checks, 1);
  assert.equal((await lane.recheckPreflight('p','b')).startOutcome.code, 'PREFLIGHT_BLOCKED');
  assert.deepEqual(f.readNode('p','b'), held);
  ready = true;
  await lane.recheckPreflight('p','b');
  const after = f.readNode('p','b');
  assert.equal(checks, 4, 'manual recheck AND a new ordinary preflight');
  assert.equal(after.status, 'failed'); // fixture stops at model selection
  assert.notEqual(after.hostBudgetCleanup.leaseId, original.admission.leaseId);
  assert.equal(after.sandboxGate, undefined); assert.equal(after.sandbox, undefined);
  assert.equal(after.claim, undefined); assert.equal(f.rawRemote.size, 0); assert.equal(f.budget.snapshot('p').slotsUsed, 0);
});

test('recheck never clears a foreign hold or an already started effect', async () => {
  for (const scenario of ['foreign','started','race']) {
    const f = await fixture(); let changes = false;
    const lane = sandboxLane(f, { async preflight() {
      if (changes && scenario === 'race') await f.patch('b',{dispatchHold:{by:'operator'}});
      return { ready: changes };
    } });
    await lane.start('p','b'); const original = f.readNode('p','b'); changes = true;
    if (scenario === 'foreign') await f.patch('b',{dispatchHold:{by:'operator'}});
    if (scenario === 'started') await f.patch('b',{hostBudgetReservation:{ ...original.hostBudgetReservation,effectStarted:true }});
    assert.equal((await lane.recheckPreflight('p','b')).startOutcome.status,'held'); assert.equal(f.rawRemote.size,1);
    const n = f.readNode('p','b'); assert.deepEqual(n.sandboxGate,original.sandboxGate); assert.deepEqual(n.claim,original.claim);
    if (scenario !== 'started') assert.equal(n.dispatchHold.by, 'operator');
  }
});

function releasedBinding() {
  const t = getSandboxTarget('pclab19');
  const owner = { projectId:'p', nodeId:'b', attempt:1, sessionId:'session-b', bindingId:randomUUID(), profile:t.profile, targetIdentity:t.targetIdentity };
  const operations = {};
  for (const [action, createdAt] of [['acquire',1],['exec',3],['release',5]]) {
    const operationId = randomUUID(), request = { action, operationId, profile:owner.profile, bindingId:owner.bindingId };
    operations[operationId] = { ...owner, ...request, createdAt, finishedAt: createdAt + 1,
      requestHash:sha256(canonicalJson(request)), ...(action === 'exec' ? {state:'unknown',errorCode:'SANDBOX_CANCELLED'} : {state:'completed',result:{ok:true}}) };
  }
  return { ...owner, backend:'opensandbox', state:'released', verifiedClean:true, cancelRequested:false, operations,
    providerId:randomUUID(), containerId:'c'.repeat(64), managedId:'mi-'+owner.bindingId, gpuCount:1,
    renders:[t.devices[0].render], bdfs:[t.devices[0].bdf] };
}

test('only a separate exact resource review settles a cancelled attempt; unknown stays immutable', async () => {
  const f = await fixture(), {lease} = await f.brokers.remote.acquire(f.req('b'));
  const token = f.brokers.remote.tokenFor(lease.leaseId);
  const claim = {leaseId:lease.leaseId,broker:lease.broker,decisionId:'review-test'};
  await f.patch('b',{status:'running',admission:lease,claim,currentAttempt:1,sessionId:'session-b'});
  assert.equal((await f.budget.bind(token,{brokerId:lease.broker,leaseId:lease.leaseId,launchGeneration:lease.launchGeneration,attempt:1,sessionId:'session-b'})).ok,true);
  assert.equal((await f.budget.markExternal(token)).ok,true);
  const sandbox = releasedBinding();
  await f.patch('b',{status:'cancelled',sandbox,resourcesHeld:{gpu:1},termination:{verifiedClean:false},
    attempts:[{attempt:1,sessionId:'session-b',status:'cancelled',endedAt:10}],
    sandboxGate:{code:'sandbox_restart_held',profile:'pclab19',retryable:false,at:8,blockers:[]},
    dispatchHold:{by:'sandbox-runtime',reason:'sandbox_held',code:'CLEANUP_UNRESOLVED',untilMs:null}});
  await coldStart(f);
  const dir = await mkdtemp(path.join(os.tmpdir(),'mi-reviewed-'));
  const backend = createSandboxBackend({ readNode:f.readNode, commitBinding:assert.fail, cleanupDir:dir, transport:assert.fail });
  const sweep = () => sandboxLane(f, backend).sweepOrphanBindings(Date.now()+120000);
  await sweep(); assert.equal(f.budget.snapshot('p').slotsUsed,1); assert.equal(f.rawRemote.size,1);
  const { cleanupCandidate } = await import('../host/sandbox-reconciliation.js');
  const node = f.readNode('p','b'), candidate = cleanupCandidate(node);
  assert.ok(candidate);
  for (const change of [x=>Object.values(x.sandbox.operations)[1].action='acquire',
    x=>Object.values(x.sandbox.operations)[1].state='intent', x=>x.sandbox.cancelRequested=true,
    x=>Object.values(x.sandbox.operations)[2].requestHash='a'.repeat(64), x=>Object.values(x.sandbox.operations)[2].createdAt=2,
    x=>Object.values(x.sandbox.operations)[2].result.ok=false, x=>x.sandbox.sessionId='other',
    x=>x.hostBudgetReservation.bound.leaseId='other', x=>x.dispatchHold.by='operator']) {
    const altered=structuredClone(node); change(altered); assert.equal(cleanupCandidate(altered),null);
  }
  const file = path.join(dir,sandbox.bindingId+'.json');
  await writeFile(file,JSON.stringify({...candidate,proofSha256:'0'.repeat(64)}));
  await sweep(); assert.equal(f.budget.snapshot('p').slotsUsed,1);
  await writeFile(file,JSON.stringify(candidate)); await sweep();
  const after = f.readNode('p','b');
  assert.deepEqual(after.sandbox,sandbox); assert.equal(after.status,'cancelled'); assert.equal(after.report,undefined);
  assert.equal(after.sandboxGate,undefined); assert.equal(after.dispatchHold,undefined);
  assert.equal(after.claim,undefined); assert.equal(after.admission,undefined); assert.equal(after.hostBudgetReservation,undefined);
  assert.equal(f.rawRemote.size,0); assert.equal(f.budget.snapshot('p').slotsUsed,0);
  await sweep(); assert.deepEqual(f.readNode('p','b'),after);
  const drift = structuredClone(sandbox); Object.values(drift.operations)[1].requestHash = 'f'.repeat(64);
  await f.patch('b',{sandbox:drift}); assert.equal(f.budget.snapshot('p').slotsUsed,1);
  await f.patch('b',{sandbox});
  const {createRetryLifecycle} = await import('../host/runtime/retry-lifecycle.js');
  const lifecycle = createRetryLifecycle({...f,requireNode:f.readNode, requireProject:id=>f.store.getProject(id),
    start:f.readNode,needsSandbox:()=>true,lifetime:new AbortController()});
  const retried = await lifecycle.retry('p','b');
  assert.equal(retried.status, 'planned'); assert.equal(retried.sandbox,undefined);
  assert.equal(retried.sandboxCleanupReview,undefined);
  assert.deepEqual(retried.attempts.at(-1).sandbox,sandbox);
  assert.deepEqual(retried.attempts.at(-1).sandboxCleanupReview,candidate);
  assert.equal(f.budget.snapshot('p').slotsUsed,0);
});
