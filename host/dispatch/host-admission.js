import { operationsUnresolved } from '../sandbox-reconciliation.js';
import { reportFault } from '../observability/faults.js';
/** Common manual/dispatch admission: logical Host budget, never physical GPU truth. */
import { isDeepStrictEqual as equal } from 'node:util';
import { createDispatchEnvelope } from './envelope.js';
import { requestForProject, isAutoGenerationCurrent } from './project-request.js';
import { sandboxAdmissionBlock } from '../sandbox-state.js';
import { isRunnableNode } from '../kernel/runnable.js';
import { checkLeaseSelection } from './device-policy.js';
import { comparePriority, isDispatchableClass } from '../kernel/priority.js';
import { physicalBlockers, physicalOwners } from './physical-devices.js';
import { isPreEffectRestartGate } from '../runtime/local-device-recovery.js';
const copy=structuredClone;
const WAIT_BASE_MS=5_000, DEVICE_WAIT_MAX_MS=300_000;
const DEVICE_BUSY='physical_devices_busy', DEVICE_UNAVAILABLE='physical_devices_unavailable';
const deviceWaitCode = code => code===DEVICE_BUSY || code===DEVICE_UNAVAILABLE;

// Manual waits survive auto switches. A new auto window must not inherit an
// old generation's cooldown, and an unknown (e.g. in-memory) owner is not a
// positive unlock signal. Share one lazy durable-owner snapshot per pass.
export function isDeviceWait(node, generation) {
 const w=node.resourceWait;
 return w?.backend==='host-budget' && deviceWaitCode(w.code) && (w.autoGeneration==null || w.autoGeneration===generation);
}
export function deviceWaitFilter(store, project, generation, now) {
 let owners;
 return node=>isDeviceWait(node,generation) && node.resourceWait.retryAfter>now
   && (!node.resourceWait.durableBlocker || physicalBlockers(store,project,node,()=>owners??=physicalOwners(store)).length>0);
}

export function createHostAdmission({store,kernel,budget,brokersFor,start,cluster,deviceLedger,preflightDevice,drainDevice,confirmRemoteCleanup,clock=Date.now}) {
 const inflight=new Set(),effects=new Set();let pumping=false;
 const EFFECTS_LIMIT=2048;
 function pruneEffects(){
  if(effects.size<=EFFECTS_LIMIT)return;
  const live=new Set();
  try{
   for(const pr of store.listProjects()){
    for(const node of store.listNodes(pr.id,{includeArchived:true})){
     const rid=node?.hostBudgetReservation?.reservationId;
     if(rid)live.add(rid);
    }
   }
  }catch{return;}
  for(const id of effects){
   if(!live.has(id))effects.delete(id);
  }
 }
 const key=(p,n)=>p+'\0'+n;
 const read=(p,n)=>{const value=store.getNode(p,n);return value?copy(value):null;};
 const project=p=>{const value=store.getProject(p);return value?copy(value):null;};
 const outcome=(p,n,code)=>({node:read(p,n),revision:project(p)?.revision,startOutcome:{status:'held',retryable:false,code}});
 function brokerIdFor(req){ return req.brokerId; }
 async function wait(p,n,code,req,answer){
  await store.withProjectLock(p,async()=>{
   const node=read(p,n),pr=project(p);
   if(!node||node.status!=='planned'||node.claim||node.admission||sandboxAdmissionBlock(node)
     || !isAutoGenerationCurrent(pr, req.autoGeneration)) return;
   const res=node.hostBudgetReservation;
   const queued=answer.hostBudgetHeld===true && Boolean(answer.reservationId);
   if (queued) {
    if (res?.brokerId!=='cluster' || res.reservationId!==answer.reservationId || res.requestId!==req.requestId
      || res.state!=='external-pending' || res.bound!==null) return;
    if (node.resourceWait?.backend==='cluster' && node.resourceWait.requestId===req.requestId
      && (node.resourceWait.autoGeneration??null)===(req.autoGeneration??null)) return;
   } else if (res || answer.hostBudgetHeld) return;
   const now=clock(),previous=node.resourceWait,device=!queued && deviceWaitCode(code);
   const priorDevice=deviceWaitCode(previous?.code);
   const continuing=device && previous?.code===code && isDeviceWait(node,req.autoGeneration);
   const backoffMs=continuing ? Math.min(DEVICE_WAIT_MAX_MS,2*Math.max(WAIT_BASE_MS,Number(previous.backoffMs)||0)) : WAIT_BASE_MS;
   const resourceWait={backend:queued?'cluster':'host-budget',code:queued?'CLUSTER_QUEUED':code,
    since:(device || priorDevice) && !continuing ? now : previous?.since??now,
    retryAfter:now+backoffMs,
    // A manual wait is not cancelled just because auto also tried it.
    autoGeneration:priorDevice && previous.autoGeneration==null && !queued ? null : req.autoGeneration??null,
    ...(device?{backoffMs,durableBlocker:answer.durableBlocker===true}:{}),
    ...(queued?{requestId:req.requestId,position:answer.position??null,reason:answer.reason??'waiting-for-gpu'}: {})};
   await store.withWritePermit(()=>kernel.executor.commitLocked(p,{actor:{kind:'system',id:'host-admission'},expectedProjectRevision:pr.revision,
    mutations:[{op:'node.update',nodeId:n,basis:node.rev??0,set:{resourceWait},eventType:queued?'node/resource_wait':'node/host_budget_wait'}]}));
  });
 }
 const localDevice=(broker,req)=>broker.id==='local-pool' && req.amount>0 && req.devicePolicy;
 const physicalPolicyBroker=(broker,req)=>(broker.id==='local-pool' || broker.id==='cluster') && req.amount>0 && req.devicePolicy;
 function acquire(broker,req,node,pr){
  // A durable conflict can rule out a grant; absence of one never grants a
  // device. The real broker still verifies inventory, quota and live leases.
  if(physicalPolicyBroker(broker,req) && physicalBlockers(store,pr,node).length){
   return {status:'queued',code:DEVICE_BUSY,reason:DEVICE_BUSY,durableBlocker:true};
  }
  return broker.acquire(req);
 }
 function physicallyBlocked(p,node){
  const pr=store.getProject(p);
  return ['local','cluster'].includes(pr?.config?.executionMode) && physicalBlockers(store,pr,node).length>0;
 }
 function deferredDevices(p,generation,now){
  return deviceWaitFilter(store,store.getProject(p),generation,now);
 }
 async function acquireForDispatch(broker,req){
  if(!localDevice(broker,req))return broker.acquire(req);
  const {projectId:p,nodeId:n,autoGeneration:generation}=req,id=key(p,n);
  if(inflight.has(id))return {status:'contested',reason:'ADMISSION_IN_PROGRESS'};
  const node=read(p,n),pr=project(p);
  if(node?.status!=='planned'||!isAutoGenerationCurrent(pr,generation))return {status:'denied',reason:'START_REVOKED'};
  if(generation!=null && deviceWaitFilter(store,pr,generation,clock())(node)){
   return {status:'queued',reason:DEVICE_BUSY,retryAfter:node.resourceWait.retryAfter};
  }
  inflight.add(id);
  try{
   const answer=await acquire(broker,req,node,pr),code=answer.code??answer.reason;
   if((answer.status==='queued' && (code===DEVICE_BUSY || deviceWaitCode(node.resourceWait?.code)))
     || (code===DEVICE_UNAVAILABLE && deviceWaitCode(node.resourceWait?.code))){
    await wait(p,n,code??'HOST_QUOTA',req,answer);
    return {...answer,retryAfter:read(p,n)?.resourceWait?.retryAfter};
   }
   return answer;
  }finally{inflight.delete(id);}
 }
 async function request(p,n,opts={},resume=null,retryWait=null){
  const id=key(p,n);if(inflight.has(id))return outcome(p,n,'ADMISSION_IN_PROGRESS');inflight.add(id);
  try{
   const node=read(p,n);if(!node||node.status!=='planned')return outcome(p,n,'NODE_NOT_PLANNED');
   if(retryWait && !equal(node.resourceWait,retryWait))return outcome(p,n,'START_REVOKED');
   kernel.load(p); // Idempotent: projects created after apply are not yet projected.
   const brokers=await brokersFor(p);
   const req=requestForProject(project(p),node,cluster,opts),broker=brokers.get(brokerIdFor(req));
   if(!broker)return outcome(p,n,'BROKER_UNAVAILABLE');
   if(!resume && req.autoGeneration!=null && deferredDevices(p,req.autoGeneration,clock())(node))return outcome(p,n,DEVICE_BUSY);
   // A clean reservation can belong to another lane after a conservative CAS hold.
   for (const candidate of brokers.values()) await candidate.releaseOrphans?.();
   if (!isAutoGenerationCurrent(project(p),req.autoGeneration) || read(p,n)?.status!=='planned') return outcome(p,n,'START_REVOKED');
   if (resume && (broker.id!=='cluster' || !broker.resumeQueued)) return outcome(p,n,'CLUSTER_QUEUE_UNAVAILABLE');
   let answer=resume ? await broker.resumeQueued(resume,req) : await acquire(broker,req,node,store.getProject(p));
   // STALE_NO_WRITE is a benign transient race: the reservation CAS saw a stale
   // basis with a fresh no-write proof (a concurrent committer won). Retrying
   // immediately is safe — the reservation was provably absent. One bounded
   // retry covers the terminal-event backfill racing a manual startNode (the
   // wave6 wake-chain regression), and the outcome is marked retryable either
   // way so callers can self-heal. NOTE: `code` is the enum and `reason` is
   // human text — the priority must be `code ?? reason`; reading `reason`
   // first returns prose and the guard never fires (verified 0/20 by j20r1n08).
   const answerCode=()=>answer.code??answer.reason;
   if (!resume && answer.status==='queued' && !answer.hostBudgetHeld && answerCode()==='STALE_NO_WRITE'){
    await new Promise((resolve)=>setTimeout(resolve,50));
    if (!isAutoGenerationCurrent(project(p),req.autoGeneration) || read(p,n)?.status!=='planned') return outcome(p,n,'START_REVOKED');
    answer=await broker.acquire(req);
   }
   if(answer.status!=='granted'){
    if(!resume && (answer.status==='queued' || (answerCode()===DEVICE_UNAVAILABLE && deviceWaitCode(node.resourceWait?.code))))await wait(p,n,answer.code??answer.reason??'HOST_QUOTA',req,answer);
    const code=answer.code??answer.reason??'HOST_BUDGET_HELD';
    const out=outcome(p,n,code);
    if (answer.status==='queued' && answer.hostBudgetHeld && broker.queuedFor?.(out.node?.hostBudgetReservation)) {
     out.startOutcome={status:'queued',code:'CLUSTER_QUEUED',position:answer.position??null,retryable:true};
    }
    if(answerCode()==='STALE_NO_WRITE'||code==='STALE_NO_WRITE')out.startOutcome.retryable=true;
    return out;
   }
   // reserve/bind write Node revisions. Never submit the pre-acquire basis.
   const fresh=read(p,n);
   const envelope=createDispatchEnvelope({projectId:p,executor:kernel.executor,projection:kernel.projection,brokers,clock,launcher:{start:(pid,nid,granted)=>start(pid,nid,{...opts,...granted})}});
   const result=await envelope.submit({kind:'system',id:'host-admission'}, {kind:'start',nodeId:n,lease:answer.lease,basis:fresh?.rev??0,reason:'common Host admission'});
   return {node:read(p,n),revision:project(p)?.revision,startOutcome:result.startOutcome??{status:'held',retryable:false,code:result.code??'ADMISSION_UNCONFIRMED'}};
  }finally{inflight.delete(id);}
 }
 async function owner(p,n,lease){
  const initialNode=read(p,n);
  const initialBrokerId=lease?.broker??initialNode?.hostBudgetReservation?.bound?.brokerId;
  const brokers=await brokersFor(p);
  const node=read(p,n);
  const record=node?.hostBudgetReservation;
  const broker=brokers.get(lease?.broker??record?.bound?.brokerId??initialBrokerId);
  const id=lease?.leaseId??record?.bound?.leaseId,token=broker?.tokenFor?.(id);
  if(!node||!record||!broker||!token||token.reservationId!==record.reservationId||record.bound?.leaseId!==id||record.bound?.brokerId!==broker.id)return null;
  const raw=lease??broker.snapshot?.().find(x=>x.leaseId===id);
  if(raw&&(raw.projectId!==p||raw.nodeId!==n))return null;
  return {node,record,broker,token,id,raw};
 }
 async function verify(pr,snapshot,lease,decisionId){
  const own=await owner(pr?.id,snapshot?.id,lease);if(!own)return false;
  const {node,record,broker,token}=own;
  if(node.currentAttempt!==snapshot.currentAttempt||node.sessionId!==snapshot.sessionId||!equal(node.execution,snapshot.execution))return false;
  if(node.status==='planned'){
   if((node.currentAttempt??0)!==token.baseAttempt||node.claim?.decisionId!==decisionId||node.claim?.leaseId!==lease.leaseId||node.claim?.broker!==broker.id)return false;
  }else if(node.status==='running'){
   if(node.currentAttempt!==token.forAttempt||record.bound?.attempt!==node.currentAttempt||record.bound.sessionId!==node.sessionId)return false;
  }else return false;
  if (!checkLeaseSelection(project(node.projectId)?.config,node,lease)) return false;
  if (await broker.verify(lease,{projectId:node.projectId,nodeId:node.id})!==true) return false;
  if (lease.devicePolicy) return deviceLedger?.claim(lease) === true;
  if (lease.broker === 'cluster' && deviceLedger?.hasLocalConflict?.(lease, cluster?.getStatus?.())) return false;
  return true;
 }
 async function beforeEffects(p,n,lease){
  const own=await owner(p,n,lease);if(!own)return {ok:false,held:true,code:'HOST_OWNER_UNCONFIRMED'};
  const {node,record,broker,token}=own,id=token.reservationId;
  if (!checkLeaseSelection(project(p)?.config,node,lease)
    || (lease.devicePolicy && deviceLedger?.claim(lease)!==true)
    || (!lease.devicePolicy && lease.broker === 'cluster' && deviceLedger?.hasLocalConflict?.(lease, cluster?.getStatus?.()))) {
    return {ok:false,held:true,code:'DEVICE_LEASE_UNCONFIRMED'};
  }
  const knownRaw=broker.snapshot?.().find(row=>row.leaseId===lease?.leaseId);
   const block=sandboxAdmissionBlock(node);
   const ownPending=block==='sandbox_admission_pending' && equal(node.admission,lease)
     && node.claim?.leaseId===lease?.leaseId && node.claim?.broker===broker.id;
   if(effects.has(id)||node.status!=='running'||node.currentAttempt!==token.forAttempt
     || !knownRaw || !equal(knownRaw,lease) || (block && !ownPending))return {ok:false,held:true,code:'HOST_EFFECT_FENCED'};
  pruneEffects();effects.add(id);const attempt=node.currentAttempt,sessionId=node.sessionId;
  const bound=await budget.bind(token,{brokerId:broker.id,leaseId:lease.leaseId,...(lease.launchGeneration?{launchGeneration:lease.launchGeneration}:{}),attempt,sessionId});
  let current=read(p,n);if(bound?.ok!==true||current?.status!=='running'||current.currentAttempt!==attempt||current.sessionId!==sessionId||await broker.verify(lease,{projectId:p,nodeId:n})!==true)return {ok:false,held:true,code:'HOST_BIND_UNCONFIRMED'};
  if(current.hostBudgetReservation?.effectStarted!==true){const marker=await budget.markExternal(token);if(marker?.ok!==true)return {ok:false,held:true,code:'HOST_EFFECT_UNCONFIRMED'};}
  current=read(p,n);
  if(current?.status!=='running'||current.currentAttempt!==attempt||current.sessionId!==sessionId||(await budget.verify(token))?.ok!==true)return {ok:false,held:true,code:'HOST_EFFECT_OWNER_CHANGED'};
  return {ok:true,node:current};
 }
 function matchesExpectedOwner(node, expectedOwner){
  if(!expectedOwner || typeof expectedOwner!=='object')return true;
  if(!node)return false;
  if(expectedOwner.expectedStatus!==undefined && node.status!==expectedOwner.expectedStatus)return false;
  if(expectedOwner.expectedAttempt!==undefined && (node.currentAttempt??0)!==expectedOwner.expectedAttempt)return false;
  if(expectedOwner.expectedSessionId!==undefined && (node.sessionId??null)!==expectedOwner.expectedSessionId)return false;
  if(expectedOwner.expectedReservationId!==undefined && (node.hostBudgetReservation?.reservationId??null)!==expectedOwner.expectedReservationId)return false;
  if(expectedOwner.expectedEffectStarted!==undefined && Boolean(node.hostBudgetReservation?.effectStarted)!==expectedOwner.expectedEffectStarted)return false;
  if(expectedOwner.expectedLeaseId!==undefined){
   const curLeaseId=node.lease?.leaseId??node.admission?.leaseId??node.hostBudgetReservation?.bound?.leaseId??null;
   if(curLeaseId!==expectedOwner.expectedLeaseId)return false;
  }
  return true;
 }
 // null: live local broker (normal release); false: ambiguous; function: a
 // recheckable, release-only cold owner. Never adopt it as a runnable lease.
 async function coldDeviceGuard(node){
  const {lease,hostBudgetReservation:record,projectId:p,id:n}=node;
  if(lease?.broker!=='local-pool'||lease.projectId!==p||lease.nodeId!==n||!lease.leaseId)return false;
  const broker=(await brokersFor(p)).get('local-pool');
  if(!broker?.tokenFor)return false;
  const token=broker.tokenFor(lease.leaseId);
  if(token)return record && token.reservationId===record.reservationId ? null : false;
  if(!record)return false;
  const normRes=r=>r&&typeof r==='object'?Object.fromEntries(Object.entries(r).filter(([,v])=>v!==0)):r;
  const preEffect = isPreEffectRestartGate(node);
  const preEffectBoundMatches = (record.bound?.attempt===undefined && record.bound?.sessionId===undefined)
    || (record.bound?.attempt===node.currentAttempt && record.bound?.sessionId===node.sessionId);
  const stateMatches = preEffect
    ? (record.state==='bound' && record.effectStarted===false && preEffectBoundMatches)
    : (record.state==='external-pending' && record.effectStarted===true
      && record.bound?.attempt===node.currentAttempt && record.bound?.sessionId===node.sessionId
      && record.bound?.launchGeneration===lease.launchGeneration);
  if(record.brokerId!=='local-pool'||record.projectId!==p||record.nodeId!==n
    ||record.requestId!==lease.requestId||record.forAttempt!==node.currentAttempt
    ||!stateMatches||!equal(normRes(record.resources),normRes(lease.resources))||!equal(normRes(node.resourcesHeld),normRes(lease.resources))
    ||record.bound?.brokerId!==lease.broker||record.bound.leaseId!==lease.leaseId
    ||effects.has(record.reservationId))return false;
  const verified=await budget.verify(record);
  if(!verified?.ok||verified.state!==record.state||!equal(verified.bound,record.bound))return false;
  const cpuOnlyLease = Array.isArray(lease.physicalDevices) && lease.physicalDevices.length===0 && (lease.resources?.gpu??0)===0;
  return ()=>{
   const pr=store.getProject(p),current=store.getNode(p,n);
   const modeOk = cpuOnlyLease
     ? (!pr?.config?.executionMode || pr.config.executionMode==='local' || pr.config.executionMode==='cluster')
     : pr?.config?.executionMode==='local';
   return modeOk && !broker.tokenFor(lease.leaseId) && !effects.has(record.reservationId)
     && equal(current?.hostBudgetReservation,record) && equal(current.lease,lease) && equal(normRes(current.resourcesHeld),normRes(lease.resources))
     && checkLeaseSelection(pr.config,current,lease) && deviceLedger?.exclusiveColdOwner(lease)===true;
  };
 }
 async function renew(p,n,lease,ttlMs){
  const own=await owner(p,n,lease);
  if(!own)return {status:'lost',held:true,reason:'unknown Host raw owner'};
  if(typeof own.broker.renew!=='function')return {status:'lost',reason:'broker renew unsupported'};
  return own.broker.renew(own.id,ttlMs);
 }
 async function release(p,n,lease,expectedOwner){
  const own=await owner(p,n,lease);
  if(!own)return {released:false,held:true,reason:'unknown Host raw owner'};
  const current=read(p,n),rec=current?.hostBudgetReservation;
  if(!current||!rec||rec.reservationId!==own.token.reservationId
    ||rec.bound?.leaseId!==own.id||rec.bound?.brokerId!==own.broker.id
    ||!matchesExpectedOwner(current,expectedOwner)){
   return {released:false,held:true,reason:'Host owner changed before release'};
  }
  return own.broker.release(own.id);
 }
 async function finalize(p,n){
  const node=read(p,n),record=node?.hostBudgetReservation;if(!record)return {released:true,alreadyReleased:true};
  const own=await owner(p,n);
  if (own) {
   const result = await own.broker.finalizeRelease(own.id);
   if (result?.released === true) effects.delete(record.reservationId);
   return result;
  }
  // Cold restart recovery: if physical/host cleanup is durably verified AND
  // admission/claim/lease/resourcesHeld are already cleared (only the durable
  // reservation remains), finalize directly via budget.release without ever
  // bypassing physical cleanup proof.
  const physicalClean = node.sandbox?.verifiedClean === true && node.sandbox?.state === 'released'
    && node.sandbox?.cancelRequested !== true && !operationsUnresolved(node);
  const hostClean = node.hostBudgetCleanup?.verifiedClean === true
    && node.hostBudgetCleanup.attempt === (node.currentAttempt ?? 0)
    && node.hostBudgetCleanup.sessionId === node.sessionId;
  if((physicalClean || hostClean) && !node.admission && !node.claim && !node.lease
    && node.resourcesHeld === undefined && !sandboxAdmissionBlock(node)) {
   const res = await budget.release(record, { kind: 'verified-clean', reason: 'RESTART_DURABLE_CLEAN_FINALIZE', attempt: node.currentAttempt ?? 0, sessionId: node.sessionId, verifiedClean: true });
   if (res?.released === true) effects.delete(record.reservationId);
   return res?.released === true ? { released: true } : { released: false, held: true, reason: res?.code ?? 'Host reservation cleanup unconfirmed' };
  }
  return {released:false,held:true,reason:'unknown final Host owner'};
 }
 async function canShrink(p,n){
  const node=read(p,n);
  if(!node || node.status!=='running')return {ok:false,code:'node_not_running',reason:'node is not running'};
  const brokerId=node.admission?.broker??node.lease?.broker??node.hostBudgetReservation?.bound?.brokerId??node.hostBudgetReservation?.brokerId??null;
  if(brokerId==='cluster' || brokerId==='sandbox-admission'){
   return {ok:false,code:'shrink_requires_readmission',reason:`broker ${brokerId} holds a physical lease that cannot shrink in place; requeue to re-admit`};
  }
  if(!node.hostBudgetReservation)return {ok:true};
  const own=await owner(p,n);
  if(!own)return {ok:false,code:'host_budget_held',reason:'live Host admission owner is unconfirmed'};
  if(typeof own.broker.canShrink==='function' && !own.broker.canShrink(own.id)){
   return {ok:false,code:'shrink_requires_readmission',reason:`broker ${own.broker.id} cannot shrink a live lease in place`};
  }
  return {ok:true};
 }
 async function shrink(p,n,resources,expectedOwner){
  const node=read(p,n);
  if(!matchesExpectedOwner(node, expectedOwner))return { ok: false, code: 'host_budget_held', reason: 'Host owner changed before broker shrink' };
  if(!node?.hostBudgetReservation)return {ok:true};
  const own = await owner(p, n);
  if(!own || !matchesExpectedOwner(own.node, expectedOwner))return { ok: false, code: 'host_budget_held', reason: 'Host broker owner unconfirmed during shrink' };
  if(typeof own.broker.shrink !== 'function')return { ok: false, code: 'shrink_requires_readmission', reason: `broker ${own.broker.id} cannot shrink in place` };
  const brokerRes = await own.broker.shrink(own.id, resources);
  if(brokerRes?.ok !== true)return { ok: false, code: brokerRes?.code ?? 'shrink_broker_failed', reason: brokerRes?.reason ?? 'broker shrink failed' };
  const after = read(p, n);
  if(!matchesExpectedOwner(after, expectedOwner))return { ok: false, code: 'host_budget_held', reason: 'Host owner changed during broker shrink' };
  const res = typeof budget?.shrink === 'function' ? budget.shrink(p, n, resources) : { ok: true };
  if(res?.ok !== true)return { ok: false, code: res?.code ?? 'shrink_budget_failed', reason: res?.reason ?? 'Host budget mirror shrink failed' };
  return { ok: true, lease: brokerRes.lease ?? null };
 }
 async function cancelQueued(p,n,{autoOnly=false}={}) {
  const record=read(p,n)?.hostBudgetReservation;
  const held={released:false,held:true,reason:'CLUSTER_TICKET_NOT_FOUND'};
  if (record?.brokerId!=='cluster' || record.projectId!==p || record.nodeId!==n) return held;
  const broker=(await brokersFor(p)).get('cluster');
  if (!broker?.cancelQueued) return held;
  if (record.queueReceipt && !broker.queuedFor?.(record)) {
   await broker.restoreQueued?.(record);
  }
  if (autoOnly) {
   const info=broker.queuedFor?.(record);
   if (info?.autoGeneration==null || isAutoGenerationCurrent(project(p),info.autoGeneration)) return held;
  }
  return broker.cancelQueued(record,{autoOnly});
 }
 async function pumpLeases(){
  if(pumping)return;
  pumping=true;
  try {
   const now=clock();
   for (const pr of store.listProjects()) {
    const pending=store.listNodes(pr.id,{includeArchived:true}).filter(node=>{
     const res=node.hostBudgetReservation;
     return ['planned','cancelled'].includes(node.status) && res?.brokerId==='cluster'
       && ((res.state==='external-pending' && res.bound===null)
         || (res.state==='bound' && res.bound?.brokerId==='cluster' && res.bound.attempt===undefined && res.bound.sessionId===undefined));
    });
    if (pending.length) {
     try {
      const broker=(await brokersFor(pr.id)).get('cluster');
      for (const node of pending) {
        if (node.hostBudgetReservation.queueReceipt && !broker?.queuedFor?.(node.hostBudgetReservation)) {
          await broker?.restoreQueued?.(node.hostBudgetReservation);
        }
      }
      await broker?.releaseOrphans?.(); // 503 recovery; never consumes ordinary queue receipts
      for (const node of pending.sort(comparePriority)) {
       const scope=node.hostBudgetReservation;
       const info=broker?.queuedFor?.(scope);
       if (!info) continue; // no positive receipt: never replay an unknown acquisition
       if (info.cancelled || node.status==='cancelled' || Boolean(node.archivedAt)
         || !isDispatchableClass(node.priority ?? {})
         || !isAutoGenerationCurrent(project(pr.id),info.autoGeneration)) {
        await broker.cancelQueued(scope);
       } else if (isRunnableNode(node,now)) {
        await request(pr.id,node.id,{autoGeneration:info.autoGeneration},scope).catch(fault => reportFault('dispatch/host-admission.pumpLeases:247', fault));
       }
      }
     } catch (fault) { reportFault('dispatch/host-admission.pumpLeases:250', fault); /* conservative: keep held until next tick */ }
    }
    const deferred=deviceWaitFilter(store,pr,pr.autoState?.startedAt??0,now);
    const candidates=store.listNodes(pr.id).filter(node=>
     isRunnableNode(node,now)&&node.resourceWait?.backend==='host-budget'
     &&isAutoGenerationCurrent(pr,node.resourceWait.autoGeneration)
     &&!node.hostBudgetReservation&&!node.claim&&!node.admission&&!sandboxAdmissionBlock(node)
     // Auto-owned waits must go through dispatchOnce (priority, caps, and reservations).
     &&(deviceWaitCode(node.resourceWait.code) ? node.resourceWait.autoGeneration==null && !deferred(node) : !(node.resourceWait.retryAfter>now))
    ).sort(comparePriority);
    for (const node of candidates) {
     await request(pr.id,node.id,{autoGeneration:node.resourceWait.autoGeneration},null,node.resourceWait).catch(fault => reportFault('dispatch/host-admission.pumpLeases:258', fault));
    }
   }
  } finally {pumping=false;}
 }
 return {request,acquireForDispatch,deferredDevices,physicallyBlocked,coldDeviceGuard,verify,preflightDevice,drainDevice,confirmRemoteCleanup,beforeEffects,renew,release,finalize,canShrink,shrink,pumpLeases,cancelQueued,brokerIdFor};
}
