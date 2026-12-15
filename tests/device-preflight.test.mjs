import test from 'node:test';
import assert from 'node:assert/strict';
import { createDeviceWorker, deviceCommand } from '../host/dispatch/device-worker.js';
import { normalizeExecutionProfile, executionFingerprint, validateExecutionDemand } from '../host/execution.js';

const dcu = { index:4, kind:'dcu', file:'/dev/dri/renderD132', bdf:'0000:85:00.0', hygon:true };
const other = { ...dcu, index:6, file:'/dev/dri/renderD134', bdf:'0000:86:00.0' };
const profile = { driver:'dsh', requiredPythonModules:['torch','tilelang','deep_gemm'] };

test('native execution scopes the process to the leased devices without a container or a filesystem sandbox', () => {
  const argv = deviceCommand('/work tree', [dcu, other], 'echo $HOME');
  assert.equal(argv[0], '/usr/bin/systemd-run');
  assert.ok(argv.includes('--scope') && argv.includes('--property=DevicePolicy=closed'));
  const paths = ['/dev/kfd', dcu.file, other.file];
  assert.deepEqual(argv.filter(v => v.startsWith('--property=DeviceAllow=')), paths.map(p => `--property=DeviceAllow=${p} rw`));
  assert.doesNotMatch(argv.join(' '), /bwrap|--dev-bind|--unshare|--ro-bind|docker|podman|\/workspace|\/etc\/passwd|renderD133/);
  assert.ok(argv.includes('METAINFER_PHYSICAL_DEVICES=4,6'));
  assert.ok(argv.includes('/bin/bash'));
  assert.equal(argv.at(-1), 'echo $HOME');
  for (const rows of [[dcu,dcu], [dcu,{...other,hygon:false}], [{...dcu,file:'/dev/dri/renderD133'}]]) {
    assert.throws(() => deviceCommand('/workspace', rows, 'true'), {code:'device_isolation_unavailable'});
  }
  for (const rows of [[], [{...dcu,hygon:false}], [{kind:'nvidia',index:0,file:'/dev/nvidia0'}]]) {
    assert.equal(deviceCommand('/work',rows,'true')[0],'/usr/bin/systemd-run');
  }
  assert.ok(deviceCommand('/work',[],'true').includes('CUDA_VISIBLE_DEVICES='));
});

test('offline dependencies are explicit, validated and fingerprinted, not inferred from the prompt', () => {
  assert.deepEqual(normalizeExecutionProfile(profile), profile);
  assert.notEqual(executionFingerprint(profile), executionFingerprint({...profile, requiredPythonModules:['torch']}));
  for (const value of [null,'torch',[],['x;id'],['../x'],['torch','torch'],[1],Array.from({length:17},(_,i)=>`m${i}`)]) {
    assert.throws(() => normalizeExecutionProfile({...profile,requiredPythonModules:value}),/requiredPythonModules/);
  }
  const execution = {driver:'dsh',requiredPythonModules:['torch']};
  assert.throws(() => validateExecutionDemand({executionMode:'local'}, {execution, needs:{gpu:1}}),/devicePolicy/);
  assert.throws(() => normalizeExecutionProfile({...execution,sandboxProfile:'pclab19'}),/requiredPythonModules/);
});

function fixture({execution={driver:'dsh'}, exitCode=0, stdout='["0000:85:00.0"]', finish, truncated=false, states=['inactive']}={}) {
  const devicePolicy = {physicalDevices:[4]};
  const lease = {devicePolicy,leaseId:'lease',physicalDevices:[4]};
  const project = {id:'p',config:{executionMode:'local',devicePolicy}};
  const node = {id:'n-0001',projectId:'p',sessionId:'worker',currentAttempt:1,execution,status:'running',lease,
    deadlineAt:Date.now()+60000,needs:{gpu:1},git:{worktreePath:process.cwd()}};
  const calls=[], cleanup=[];
  const worker = createDeviceWorker({ctx:{on:()=>()=>{},subprocess:{spawn(options){
    if (options.argv[0] === '/usr/bin/systemctl') {
      cleanup.push(options);
      // Like the DSH provider, reject omitted cwd before launching anything.
      if (!options.cwd?.startsWith('/')) throw new TypeError('Missing subprocess cwd');
      const text = options.argv.includes('show') ? states.shift() : '';
      return {done:Promise.resolve({exitCode:text == null ? 1 : 0}),collected:{stdout:{readFrom:()=>({text})}}};
    }
    calls.push(options);
    return {done:Promise.resolve().then(async()=>{await finish?.(node,options);return {exitCode};}),
      collected:{stdout:{readFrom:()=>({text:stdout,truncated})}}};
  }}},ledger:{verify:()=>true,inventoryFor:()=>[dcu]},git:{verifyWorktree:async()=>process.cwd()},readOwner:()=>({node,project})});
  return {calls,cleanup,worker,run:()=>worker.preflight(structuredClone(node),new AbortController().signal)};
}

test('device cleanup uses explicit cwd and only accepts a confirmed inactive scope, even on recheck', async () => {
  const f=fixture({states:['active',null,'inactive']});
  await assert.rejects(f.run(), /无法确认设备进程已退出/);
  assert.equal(f.cleanup.length,3);
  const unit=f.calls[0].argv.find(v=>v.startsWith('--unit=')).slice('--unit='.length);
  assert.deepEqual(await f.worker.drainDevice('worker'),{verifiedClean:true});
  assert.deepEqual(f.cleanup.map(o=>o.argv[2]),['show','stop','show','show']);
  assert.ok(f.cleanup.every(o=>o.cwd==='/' && o.argv.at(-1)===unit && !o.signal.aborted));
});

test('worker preflight probes inside the leased runner and rejects missing, wrong or truncated HIP evidence', async () => {
  const good=fixture();await good.run();
  assert.equal(good.calls.length,1);assert.equal(good.calls[0].argv[0],'/usr/bin/systemd-run');
  assert.match(good.calls[0].argv.at(-1),/hipDeviceGetPCIBusId/);
  for (const options of [{stdout:'[]'}, {stdout:'["0000:86:00.0"]'}, {truncated:true}, {exitCode:100}, {finish:n=>{n.currentAttempt++;}}]) {
    const bad=fixture(options);await assert.rejects(bad.run(), {code:'device_isolation_unavailable'});
    assert.equal(bad.calls.length,1);assert.equal((await bad.worker.drainDevice('worker')).verifiedClean,true);
  }
  const missing=fixture({execution:profile,exitCode:42,stdout:'["deep_gemm"]'});
  await assert.rejects(missing.run(),/deep_gemm/);assert.equal(missing.calls[0].argv[0],'/usr/bin/systemd-run');
});

test('cancellation drains a pending preflight before confirming release', async () => {
  let started;const ready=new Promise(resolve=>{started=resolve;});
  const f=fixture({finish:(_,options)=>new Promise(resolve=>{options.signal.addEventListener('abort',resolve,{once:true});started();})});
  const failed=assert.rejects(f.run(),{code:'device_isolation_unavailable'});await ready;
  assert.deepEqual(await f.worker.drainDevice('worker'),{verifiedClean:true});await failed;
});
