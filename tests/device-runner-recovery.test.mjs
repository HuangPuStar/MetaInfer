import assert from 'node:assert/strict';
import test from 'node:test';
import * as devices from '../host/cluster/devices.js';
import { createDeviceLedger } from '../host/dispatch/physical-devices.js';
import { createDeviceWorker, deviceCommand } from '../host/dispatch/device-worker.js';
import { requestForProject } from '../host/dispatch/project-request.js';
import { executionCapabilities } from '../host/execution.js';

const card = { index:5, kind:'dcu', file:'/dev/dri/renderD133', hygon:true, bdf:'0000:12:00.0', rdev:133 };
const execution = {driver:'dsh', runner:'container', containerImage:'testing:1'};
const devicePolicy = {physicalDevices:[5]};
const project = {id:'p',config:{executionMode:'local', devicePolicy}};
const node = {id:'n-0002',projectId:'p',status:'planned',execution,needs:{gpu:1}};

test('Hygon discovery tries fixed locations after PATH, and never mixes inventories', async () => {
  for (const [expected, label] of [['/opt/hyhal/bin/hy-smi','HCU'], ['/opt/rocm/bin/rocm-smi','GPU']]) {
    const called = [];
    const rows = await devices.detectHySmiDevices('test', async (bin,[arg]) => {
      called.push(bin);
      if (bin !== expected) return '';
      return arg === '--showproductname' ? `${label}[5] : Card Series: BW` : `${label}[5] : Available memory size (MiB): 1024`;
    });
    assert.equal(called[0], 'hy-smi'); assert.equal(called.at(-1), expected);
    assert.deepEqual(rows,[{id:'test:5',model:'BW',memoryMiB:1024}]);
  }
  assert.deepEqual(await devices.detectHySmiDevices('test', async () => ''), []);
});

test('native shell keeps driver and virtualenv paths without leaking unrelated Host settings', () => {
  const env = {PATH:'/custom/bin',VIRTUAL_ENV:'/custom',LD_LIBRARY_PATH:'/my/lib',SECRET:'unrelated',HIP_VISIBLE_DEVICES:'0'};
  const argv = deviceCommand('/work',[card],'true',{env});
  assert.ok(argv.includes('VIRTUAL_ENV=/custom'));
  for (const item of ['PATH=/custom/bin', 'ROCM_PATH=/opt/dtk','HYHAL_PATH=/opt/hyhal','LD_LIBRARY_PATH=/my/lib:']) {
    assert.ok(argv.some(v=>v.startsWith(item)), item);
  }
  assert.doesNotMatch(argv.join(' '),/unrelated|VISIBLE_DEVICES=0|bwrap|docker|podman/);
});

test('Local and Cluster both run directly: reject old explicit isolated requests instead of silently changing them', () => {
  const caps = executionCapabilities({DSH_HOME:''});
  assert.equal(caps.directDeviceExecution,true); assert.equal(caps.requiredPythonModules,true);
  const ledger = createDeviceLedger({inspect:()=>card});
  for (const mode of ['local','cluster']) {
    const p = {...project,config:{...project.config,executionMode:mode}};
    const cluster = {enabled:true,getStatus:()=>({machineId:'h',devices:[{id:'h:5'}],deviceSelection:true})};
    for(const old of [execution,{driver:'dsh',runner:'bwrap'}]) {
      assert.throws(()=>requestForProject(p,{...node,execution:old},cluster),{code:'execution_mode_mismatch'});
    }
    const req = requestForProject(p,{...node,execution:{driver:'dsh'}},cluster);
    assert.equal(req.runner,undefined);
    if(mode==='local') assert.equal(ledger.reserve(req,mode).ok,true);
    else assert.equal(ledger.claim({devicePolicy,physicalDevices:[5],leaseId:mode,broker:'cluster'}),true);
    ledger.release(mode);
  }
});

function containerFixture(runtime, { failVerify = false, rejected = false, autoRemoved = false } = {}) {
  let started,created,tool;
  const ready = new Promise(resolve => {started=resolve;});
  const calls=[];
  const live = {...node,execution:{...execution,containerRuntime:runtime},currentAttempt:2,status:'running',sessionId:'session',
    deadlineAt:Date.now()+60000,git:{worktreePath:process.cwd()},lease:{devicePolicy,physicalDevices:[5],leaseId:'lease'}};
  const worker = createDeviceWorker({ctx:{on(_,fn){created=fn;return ()=>{};},subprocess:{spawn({argv,signal,cwd}) {
    if (!cwd?.startsWith('/')) throw new TypeError('Missing subprocess cwd');
    calls.push({argv,signal});
    const done = argv[1] === 'run' ? new Promise((resolve,reject) => {
      if (rejected) reject(new Error('lost client'));
      else signal.addEventListener('abort',()=>resolve({exitCode:null}),{once:true});
      started();
    }) : Promise.resolve({exitCode: (argv[1]==='ps' && failVerify) || (argv[1]==='rm' && autoRemoved) ? 1 : 0});
    return {done,collected:{stdout:{readFrom:()=>({text:''})}}};
  }}},ledger:{verify:()=>true,inventoryFor:()=>[card]},git:{verifyWorktree:async()=>process.cwd()},readOwner:()=>({node:live,project:{id:'p',config:{devicePolicy}}})});
  const agent = {id:live.sessionId,session:{header:{agentPreset:'lab-device-worker'}},ctx:{effect(fn){fn();},
    tools:{restrict(){},guard(){},register(t){tool=t;},schemas(){return [tool];}}}};
  return {worker,live,ready,calls,async command(signal){await created({agent});return tool.execute({command:'true'},{agent,signal});}};
}

test('drain, client failure and call cancellation remove exactly the owned container, then verify absence',async()=>{
  for (const runtime of ['docker','podman']) for (const mode of ['drain','call','error']) {
    const f = containerFixture(runtime,{rejected:mode==='error',autoRemoved:mode==='call'});
    const abort = new AbortController();
    const work = mode==='call' ? f.command(abort.signal) : assert.rejects(f.worker.preflight(f.live,abort.signal));
    await f.ready;
    if(mode==='call') abort.abort();
    if(mode==='drain') await f.worker.drainDevice('session');
    await work;
    const [run,rm,ps] = f.calls;
    const name=run.argv[run.argv.indexOf('--name')+1];
    assert.match(name,/^metainfer-n-0002-2-/);
    assert.deepEqual(rm?.argv,[runtime,'rm','-f',name]); assert.equal(rm.signal.aborted,false);
    assert.equal(ps.argv[1],'ps');assert.ok(ps.argv.some(s=>s.includes(name)));
    assert.deepEqual(await f.worker.drainDevice('session'),{verifiedClean:true});
  }
});

test('no clean receipt if the daemon cannot confirm container absence',async()=>{
  const f=containerFixture('docker',{failVerify:true});
  const work=assert.rejects(f.worker.preflight(f.live,new AbortController().signal));
  await f.ready;
  await assert.rejects(f.worker.drainDevice('session'),{code:'device_isolation_unavailable'});await work;
  await assert.rejects(f.worker.drainDevice('session'),{code:'device_isolation_unavailable'});
});
