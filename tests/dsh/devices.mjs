/** These tests are mounted by the isolated DSH Host, never by a worker. */
import assert from 'node:assert/strict';
import { test } from './cases.mjs';
import { normalizeDevicePolicy, selectionMatches, checkLeaseSelection } from '../../host/dispatch/device-policy.js';
import { createDeviceLedger } from '../../host/dispatch/physical-devices.js';
import { createDeviceWorker, deviceCommand } from '../../host/dispatch/device-worker.js';
import { requestForProject } from '../../host/dispatch/project-request.js';
import { createClusterBroker, createLocalPoolBroker } from '../../host/dispatch/brokers.js';
import { nextFreeDevices, validAllowedDeviceIds } from '../../host/cluster/state-validation.js';
import { createFleetVerifier } from '../../host/fleet-cleanup.js';
import { faultSnapshot, reportFault } from '../../host/observability/faults.js';

const selection = { allowedPhysicalDevices:[4,5], physicalDevices:[5] };
const node = {id:'n-test',projectId:'test',needs:{gpu:1},execution:{profile:'dsh',driver:'dsh'}};
const project = {id:'test',config:{executionMode:'local',devicePolicy:selection}};
const makeLedger = () => createDeviceLedger({ available:()=>true, inspect:index=>({index,kind:'dcu',rdev:index,file:`/dev/dri/renderD${128+index}`}) });
const limits = () => ({maxRunningNodes:4,resourcePools:{gpu:6}});
const status = { enabled:true,deviceSelection:true,instanceId:'holder',machineId:'worker',devices:[{id:'worker:3'},{id:'worker:5'}] };
const cluster = {enabled:true,placementMode:'local',getStatus:()=>status};
const clusterProject = {...project,config:{...project.config,executionMode:'cluster'}};
const req = requestForProject(clusterProject,node,cluster);

test('policy rejects malformed, duplicate, empty and contradicting lists', () => {
  for (const raw of [{}, [], {other:true}, {physicalDevices:[]}, {physicalDevices:['5']}, {physicalDevices:[5,5]}, {physicalDevices:[-1]},
    {allowedPhysicalDevices:[4],physicalDevices:[5]}]) assert.throws(()=>normalizeDevicePolicy(raw),{code:'device_policy_invalid'});
  assert.equal(normalizeDevicePolicy(null),null);
  assert.deepEqual(normalizeDevicePolicy({allowedPhysicalDevices:[5,4],physicalDevices:[5]}),selection);
  assert.ok(selectionMatches(selection,[5],1));assert.ok(!selectionMatches(selection,[4],1));
});
test('manual and scheduled grants retain the same physical restrictions',async()=>{
  const ledger=makeLedger(), local=createLocalPoolBroker({limits,deviceLedger:ledger});
  const request=requestForProject(project,node,cluster);
  assert.equal(request.brokerId,'local-pool');
  const {lease}=await local.acquire(request);
  assert.deepEqual(lease.physicalDevices,[5]); assert.ok(ledger.verify(lease));
  assert.ok(checkLeaseSelection(project.config,node,lease));
  assert.ok(!checkLeaseSelection(project.config,node,{...lease,physicalDevices:[4]}));
  const other=createLocalPoolBroker({limits,deviceLedger:ledger});
  const second={...request,projectId:'other',requestId:'another'};
  assert.equal((await other.acquire(second)).status,'queued');
  await local.release(lease.leaseId);
  assert.equal(ledger.verify(lease),false);
  assert.equal((await other.acquire(second)).status,'granted');
});
test('allowlist allocates only free members and refuses unknown hardware',async()=>{
  const ledger=makeLedger(),broker=createLocalPoolBroker({limits,deviceLedger:ledger});
  const request={ ...req,devicePolicy:{allowedPhysicalDevices:[4,5]} };
  assert.deepEqual((await broker.acquire(request)).lease.physicalDevices,[4]);
  assert.deepEqual((await broker.acquire({...request, requestId:'r2'})).lease.physicalDevices,[5]);
  assert.equal((await broker.acquire({...request,requestId:'r3'})).status,'queued');
  const empty=createLocalPoolBroker({limits});
  assert.equal((await empty.acquire(request)).status,'denied');
});
test('coordinator filters grants and replayed requests against the same explicit identity set',()=>{
  const state={machines:{worker:{devices:status.devices}},leases:{}};
  assert.deepEqual(req.allowedDeviceIds,['worker:5']);
  assert.ok(validAllowedDeviceIds(req.allowedDeviceIds,{...req,machineId:'worker'}));
  assert.ok(!validAllowedDeviceIds(['other:5'],{...req,machineId:'worker'}));
  assert.deepEqual(nextFreeDevices(state,'worker',1,req.allowedDeviceIds),['worker:5']);
  state.leases.busy={deviceIds:['worker:5']};
  assert.equal(nextFreeDevices(state,'worker',1,req.allowedDeviceIds),null);
});
test('verified local-placement grant uses physical IDs, never inventory offsets',async()=>{
  let ids=['worker:5'];
  const broker=createClusterBroker({cluster:{...cluster,async acquire(args) {
    assert.deepEqual(args.allowedDeviceIds,['worker:5']);
    return {status:'granted',lease:{requestId:args.requestId,holderId:'holder',machineId:'worker',leaseId:'lease-test',
      nodeId:node.id,projectId:project.id,deviceIds:ids,grantedAt:1000,expiresAt:3000}};
  }},clock:()=>1100});
  assert.deepEqual((await broker.acquire(req)).lease.physicalDevices,[5]);
  ids=['worker:3']; await assert.rejects(broker.acquire(req), {code:'device_grant_mismatch'});
});
test('no downgrade to unpinned, remote, count-only or alternate execution',()=>{
  assert.throws(()=>requestForProject(clusterProject,node,{...cluster,getStatus:()=>({...status,deviceSelection:false})}));
  assert.throws(()=>requestForProject(clusterProject,node,{...cluster,placementMode:'fleet',fleetEnabled:true}));
  assert.throws(()=>requestForProject(project,{...node,needs:{gpu:2}},cluster));
  assert.throws(()=>requestForProject(project,{...node,execution:{driver:'codex'}},cluster));
  assert.throws(()=>requestForProject({id:'test',config:{...project.config,executionMode:'opensandbox',executionSandboxProfile:'pclab27'}},
    {...node,execution:{...node.execution,sandboxProfile:'pclab27'}},cluster),{code:'device_policy_unsupported'});
});
test('CPU-only restricted workers get no accelerator bind',()=>{
  const cmd=deviceCommand('/workspace',[],'true');
  assert.ok(!cmd.some(arg=>arg.startsWith('--property=DeviceAllow=')));
  assert.ok(cmd.includes('--property=DevicePolicy=closed'));assert.ok(cmd.includes('CUDA_VISIBLE_DEVICES='));
  assert.doesNotMatch(cmd.join(' '),/bwrap|--unshare|docker|podman/);
  assert.throws(()=>deviceCommand('/workspace',[{index:5,kind:'dcu',file:'/dev/dri/renderD132'}],'true'));
});
test('Fleet recovery refuses an unconfirmed or wrong-owner receipt',async()=>{
  const proof=createFleetVerifier({ctx:{},cluster,readNode:()=>null});
  assert.equal((await proof('p','n',{leaseId:'lease-x',placement:'fleet',projectId:'p',nodeId:'n',machines:[{}]})).verifiedClean,false);
});
test('scoped device worker refuses unrelated tools, changed owners and post-drain requests',async()=>{
  const ledger=makeLedger();
  const raw = createLocalPoolBroker({limits,deviceLedger:ledger});
  const {lease} = await raw.acquire(requestForProject(project,node,cluster));
  const current = {...node,status:'running',lease,sessionId:'worker',currentAttempt:1,deadlineAt:Date.now()+60000};
  let created, guard, tool, disposed;
  const agent = { id:'worker', session:{header:{meta:{agentPreset:'lab-device-worker'}}}, ctx:{
    tools:{restrict(mask){assert.deepEqual(mask,{allow:[]});},guard(fn){guard=fn;},register(t){tool=t;},schemas(){return [tool];}},
    effect(fn){disposed=fn();},
  }};
  const worker = createDeviceWorker({ctx:{on(_,fn){created=fn;return () => { created=null; };}},ledger,
    readOwner:()=>({project,node:structuredClone(current)}),git:{verifyWorktree:()=>assert.fail('unowned call reached worktree')}});
  await created({agent});
  assert.equal(tool.name,'metainfer_device_exec');
  assert.ok(guard({agent,name:'bash'}));assert.equal(guard({agent,name:tool.name}),undefined);
  current.currentAttempt++;
  await assert.rejects(tool.execute({command:'true'},{agent}),{code:'device_isolation_unavailable'});
  current.currentAttempt--;
  await worker.drainDevice(agent.id);
  assert.ok(guard({agent,name:tool.name})); disposed(); await worker.dispose();
});
test('fault counters are bounded, deduplicated and never disclose command arguments',()=>{
  const before=faultSnapshot().total;
  for(let i=0;i<2;i++) reportFault('test.injected',Object.assign(new Error('token=sensitive-data'),{code:'SYNTHETIC_ERROR'}),{projectId:'test',nodeId:'n-test',text:'sensitive-data'});
  const snapshot=faultSnapshot();assert.equal(snapshot.total,before+2);assert.equal(snapshot.recent[0].count,2);
  assert.ok(!JSON.stringify(snapshot).includes('sensitive-data'));
});
