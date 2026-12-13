import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as recoveryProbe from '../host/runtime/local-device-recovery.js';
import { deviceScopePattern } from '../host/dispatch/device-worker.js';
import { createHostRecovery } from '../host/runtime/host-recovery.js';
import { createHostAdmission } from '../host/dispatch/host-admission.js';
import { createHostBudget } from '../host/dispatch/host-budget.js';
import { createHostBudgetWriter } from '../host/dispatch/host-budget-writer.js';
import { createBudgetBroker } from '../host/dispatch/budget-broker.js';
import { createLocalPoolBroker } from '../host/dispatch/brokers.js';
import { createDeviceLedger, physicalOwners } from '../host/dispatch/physical-devices.js';
import { executionFingerprint } from '../host/execution.js';
import { createKernel } from '../host/kernel/instance.js';
import { openStore } from '../host/store.js';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';

const card = {index:4,kind:'dcu',bdf:'0000:85:00.0',file:'/dev/dri/renderD132',rdev:57988,hygon:true};
const devicePolicy = {physicalDevices:[4],allowedPhysicalDevices:[4]};
const config = {executionMode:'local',devicePolicy,resourcePools:{gpu:1}};
const execution = {driver:'dsh',profile:'dsh'};
const actor = {kind:'system',id:'device-recovery-test'};
const projectId = 'p', nodeId = 'n', sessionId = 'session-1', leaseId = 'local-abcdf123';
const resources = {gpu:1}, broker = 'local-pool', requestId = 'p:n:0';
const git = {worktreePath:'/test/owned',branch:'dshex/p/n'};
function snapshot() {
  return structuredClone({projectId,id:nodeId,status:'failed',rev:1,sessionId,currentAttempt:1,needs:resources,resourcesHeld:resources,
    execution,git,timestamps:{lastActivityAt:2000},attempts:[{attempt:1,index:1,sessionId,status:'failed',endedAt:2000}],
    lease:{projectId,nodeId,leaseId,broker,requestId,resources,physicalDevices:[4],devicePolicy,physicalInventory:[card],hardEndAt:9000000},
    claim:{leaseId,broker,decisionId:'dec-1'},cleanup:{verifiedClean:false,code:'HOST_CLEANUP_PENDING'},
    termination:{kind:'failure',verifiedClean:false,code:'HOST_CLEANUP_PENDING'},
    hostBudgetCleanup:{sessionId,attempt:1,verifiedClean:false,phase:'cleanup-pending'},
    hostBudgetReservation:{reservationId:'res-1',projectId,nodeId,brokerId:broker,requestId,resources,target:execution,
      executionFingerprint:executionFingerprint(execution),baseAttempt:0,forAttempt:1,baseSessionId:'s0',launchGeneration:'g1',createdAt:100,
      state:'external-pending',effectStarted:true,bound:{brokerId:broker,leaseId,attempt:1,sessionId}}});
}
async function fixture(t,opts={}) {
  const store = await openStore(storeContext(memoryDomain())), kernel = createKernel({store});
  t.after(async()=>{await kernel.dispose();await store.close?.();});
  const node = snapshot(); opts.change?.(node);
  const boot=await kernel.executor.bootstrapProject(projectId,{id:projectId,name:'p',mode:'manual',config,revision:0,
    counters:{eventSeq:0,nextNodeSeq:2,nodes:0,cycles:0},createdAt:1,updatedAt:1},{actor,mutations:[{op:'node.create',node}]});
  assert.equal(boot.ok,true,JSON.stringify(boot)); kernel.load(projectId); store.setStrictWrites('throw');
  const readNode=(p,n)=>store.getNode(p,n), read=()=>readNode(projectId,nodeId);
  const budget=createHostBudget({readProject:p=>store.getProject(p),readNodes:p=>store.listNodes(p),readNode,commitReservation:createHostBudgetWriter({store,kernel})});
  const ledger=createDeviceLedger({available:()=>true,inspect:()=>opts.card??card,readOwners:()=>[...physicalOwners(store),...(opts.others??[])]});
  const raw=createLocalPoolBroker({limits:()=>config,deviceLedger:ledger});
  const pool=createBudgetBroker({raw,budget,readNode});
  const hostAdmission=createHostAdmission({store,kernel,budget,deviceLedger:ledger,brokersFor:async()=>new Map([[broker,pool]]),
    drainDevice:async()=>({verifiedClean:true})});
  const calls=[];
  const ctx={get:()=>({list:()=>opts.jobs??[]}),subprocess:{spawn(spec){
    calls.push(spec); opts.onProbe?.();
    return {done:Promise.resolve({exitCode:opts.exit??0}),collected:{stdout:{readFrom:()=>({text:opts.reply??leaseId,truncated:!!opts.truncated})},stderr:{readFrom:()=>({text:''})}}};
  }}};
  const recovery=createHostRecovery({store,kernel,hostAdmission,ctx,active:new Map(),git:{verifyWorktree:async()=>opts.path??git.worktreePath},hostAutoUpgrade:async()=>{assert.fail('no replay on cold recovery');}});
  return {read,ledger,calls,budget,sweep:()=>recovery.sweepGhostAttempts(500000)};
}
test('cold local terminal receipt clears only the exact historical lease, releases quota and unblocks another project once',async t=>{
  const {read,sweep,ledger,budget,calls}=await fixture(t);
  const req={amount:1,devicePolicy};
  assert.equal(ledger.reserve(req,'other').reason,'physical_devices_busy');
  assert.deepEqual((await sweep()).map(x=>x.action),['terminal_released']);
  assert.equal(calls.length,1); assert.equal(calls[0].cwd,'/');
  const n=read(); assert.equal(n.status,'failed'); assert.equal(n.hostBudgetCleanup.verifiedClean,true);
  assert.equal(n.cleanup.deviceRecovery.leaseId,leaseId);assert.equal(n.termination.code,undefined);
  for(const field of ['claim','lease','hostBudgetReservation','resourcesHeld']) assert.equal(n[field],undefined);
  assert.equal(budget.snapshot(projectId).slotsUsed,0); assert.equal(ledger.reserve(req,'other').ok,true);
  assert.deepEqual(await sweep(),[]);assert.equal(calls.length,1);
});
test('a running attempt closed as failed by startup is also eligible for a fresh independent physical check',async t=>{
  const {read,sweep}=await fixture(t,{change(n){delete n.hostBudgetCleanup; n.termination={kind:'restart',verifiedClean:false,reconciledAfterRestart:true};}});
  assert.equal((await sweep()).length,1);assert.equal(read().status,'failed');
});
for(const [description,options] of Object.entries({
  'other durable owner':{others:[{projectId:'other',nodeId,leaseId:'other',physicalDevices:[4]}]},
  'duplicate lease id':{others:[{projectId:'other',nodeId,leaseId,physicalDevices:[4]}]},
  'PCI remapped':{card:{...card,bdf:'0000:86:00.0'}},
  'raw owner moved':{change:n=>{n.lease.projectId='other';}},
  'wrong receipt':{change:n=>{n.hostBudgetCleanup.attempt=0;}},
  'stale attempt':{change:n=>{n.attempts[0].sessionId='old';}},
  'wrong budget owner':{change:n=>{n.hostBudgetReservation.bound.sessionId='other';}},
  'changed execution':{change:n=>{n.hostBudgetReservation.executionFingerprint='other';}},
  'operator hold':{change:n=>{n.dispatchHold={reason:'human'};}},
  'remote ownership':{change:n=>{n.remote={mode:'fleet'};}},
  'live DSH job':{jobs:[{status:'running',owner:sessionId}]},
  'changed worktree':{path:'/unrelated'}, 'busy or unavailable probe':{exit:3}, 'truncated proof':{truncated:true}, 'different lease reply':{reply:'other'},
}))test(`cold lease stays held: ${description}`,async t=>{
  const f=await fixture(t,options);assert.deepEqual(await f.sweep(),[]);assert.equal(f.read().lease.leaseId,leaseId);assert.ok(f.read().hostBudgetReservation);
});
test('another physical claim appearing during the OS probe prevents release',async t=>{
  const others=[];
  const f=await fixture(t,{others,onProbe:()=>others.push({physicalDevices:[4]})});
  assert.deepEqual(await f.sweep(),[]);assert.equal(f.calls.length,1);assert.ok(f.read().lease);
});

test('DCU enumeration is not a claim only when PID, HCU and PCI agree on other devices',()=>{
  const py = recoveryProbe.LOCAL_DCU_CHECK;
  assert.equal(typeof py,'string');
  const result=spawnSync('python3',['-I','-B','-c',`${py}
ports={1:'0000:36:00.0',4:'0000:85:00.0'}
info="PIDs for KFD processes:\\nPID: 123\\nHCU Index: ['1']\\nPCI BUS: ['0000:36:00.0']"
assert idle(info,{4},{123},ports.get)
assert not idle(info,{1},{123},ports.get)
assert not idle(info,{4},{124},ports.get)
assert not idle(info.replace('36:00','85:00'),{4},{123},ports.get)
assert not idle(info.split('PCI BUS')[0],{4},{123},ports.get)
assert not idle('No KFD PIDs currently running!',{4},{123},ports.get)
assert idle('No KFD PIDs currently running!',{4},set(),ports.get)
assert not idle('',{4},set(),ports.get)`],{encoding:'utf8',timeout:3000});
  assert.equal(result.status,0,result.stderr);
});
test('new scope pattern is exclusive to the durable lease; legacy has to exclude all native scopes',()=>{
  const id='68a0f245-eb56-4bf5-8c3b-522ae64f257b';
  assert.equal(deviceScopePattern(id),`metainfer-${id}-*.scope`);
  assert.equal(deviceScopePattern(undefined),'metainfer-*.scope');
  assert.throws(()=>deviceScopePattern('*'));
});
