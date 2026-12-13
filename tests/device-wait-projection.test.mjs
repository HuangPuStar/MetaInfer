import test from 'node:test';
import assert from 'node:assert/strict';
import * as devices from '../host/dispatch/physical-devices.js';
import {createProjects} from '../host/lab/projects.js';
import {buildStatusFacts} from '../host/observability/status.js';

function fixture() {
  const project = {id:'new',name:'B16',config:{executionMode:'local',devicePolicy:{physicalDevices:[4]},resourcePools:{gpu:1}},revision:3};
  const old = {id:'old',name:'B16'};
  const waiting = {id:'n1',projectId:'new',status:'planned',needs:{gpu:1},resourceWait:{backend:'host-budget',code:'physical_devices_busy',since:100,retryAfter:5000}};
  const owner = {id:'n1',projectId:'old',status:'failed',lease:{leaseId:'old-lease',physicalDevices:[4],physicalInventory:[{rdev:57988}],requestId:'private'}};
  const rows = {new:[waiting],old:[owner]};
  const store = {listProjects:()=>[project,old],listNodes:id=>rows[id],countArchived:()=>0,changesSince:()=>({unchanged:true,revision:3})};
  return {project,owner,waiting,store,rows,service:createProjects({requireProject:()=>project,store})};
}
test('same names: list, state and unchanged delta show cross-project wait without raw leases, stale owners or extra events',async()=>{
  const {project,service,owner,rows,waiting}=fixture();
  const expected={nodeId:'n1',code:'physical_devices_busy',since:100,retryAfter:5000,physicalDevices:[4],gpuCount:1,
    owners:[{projectId:'old',projectName:'B16',nodeId:'n1',status:'failed',physicalDevices:[4]}],waitingCount:1,runningCount:0};
  const list=await service.listProjects();
  assert.deepEqual(list[0].deviceWait,expected); assert.ok(!('deviceWait' in list[1]));
  assert.deepEqual((await service.getState('new')).project.deviceWait,expected);
  assert.deepEqual(service.changesSince('new',3).deviceWait,expected);
  assert.ok(!project.deviceWait);
  rows.new.push({...waiting,id:'n2',resourceWait:{...waiting.resourceWait,since:200}},{id:'n3',status:'running'});
  assert.deepEqual(service.changesSince('new',3).deviceWait,{...expected,waitingCount:2,runningCount:1});
  delete owner.lease;
  assert.deepEqual(service.changesSince('new',3).deviceWait.owners,[]);
  rows.new.length=1; waiting.status='cancelled';
  assert.equal(service.changesSince('new',3).deviceWait,null);
});
test('candidate set blocks only if too few devices remain; unresolved sandbox also counts',()=>{
  const {store,project,waiting,rows}=fixture();
  project.config.devicePolicy={allowedPhysicalDevices:[4,5]};
  assert.deepEqual(devices.physicalBlockers(store,project,waiting),[]);
  rows.old.push({id:'sb',status:'failed',sandbox:{renders:['renderD133'],verifiedClean:false}});
  assert.deepEqual(devices.physicalBlockers(store,project,waiting).map(b=>b.physicalDevices),[[4],[5]]);
  rows.old[1].sandbox.verifiedClean=true;
  assert.deepEqual(devices.physicalBlockers(store,project,waiting),[]);
});
test('queue facts distinguish locally free capacity from physical admission',()=>{
  const {project,waiting}=fixture();
  const facts=buildStatusFacts({project,nodes:[waiting],now:20000});
  const why=facts.queueRows[0].why;
  assert.equal(why.code,'physical_devices_busy'); assert.deepEqual(why.physicalDevices,[4]);
  assert.equal(why.since,100); assert.equal(why.gpuCount,1); assert.equal(why.retryAt,5000);
  assert.deepEqual(facts.nextToStart[0].why,why);
});
