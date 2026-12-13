/**
 * Explicit-cluster fleet execution must stay native/direct: the operator has to
 * mark each remote with the explicit `container.runtime: 'none'` value, the
 * lease's configured local card ids stay authoritative, and cleanup must be
 * provable for both NVIDIA and Hygon DCU hosts.
 */
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { normalizeClusterConfig, normalizeFleetConfig } from '../host/cluster/devices.js';
import { createClusterManager } from '../host/cluster/manager.js';
import { prepareRemoteRun } from '../host/remote-run.js';
import { createFleetVerifier, HYGON_SHOWPIDS_PARSER } from '../host/fleet-cleanup.js';

function fakeCluster(machines) {
  const fleet = normalizeFleetConfig({ enabled: true, placementMode: 'fleet', masterPort: 29600, machines });
  return {
    getFleetConfig: () => fleet,
    getFleetMachines: () => fleet.machines,
    getStatus: () => ({ clusterId: 'c-direct' }),
  };
}

async function prepareFixture(machine) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-direct-'));
  const wt = path.join(root, 'wt');
  const gitDir = path.join(root, 'repo.git');
  fs.mkdirSync(wt, { recursive: true });
  fs.mkdirSync(path.join(gitDir, 'info'), { recursive: true });
  fs.writeFileSync(path.join(gitDir, 'info', 'exclude'), '');
  const fakeSsh = path.join(root, 'fake-ssh.sh');
  fs.writeFileSync(fakeSsh, '#!/usr/bin/env bash\nset -euo pipefail\nCMD="${@: -1}"\nexec bash -c "$CMD"\n', { mode: 0o755 });
  const machineConfig = { ...machine, ssh: { host: '10.0.0.9', user: 'u', command: fakeSsh, ...(machine.ssh ?? {}) } };
  return { root, wt, gitDir, fakeSsh, machineConfig };
}

const leaseFor = (machineId, deviceIds) => ({
  leaseId: 'lease-direct1',
  expiresAt: Date.now() + 60_000,
  machines: [{ machineId, deviceIds }],
});

function parseHygonShowPids(text) {
  const program = [
    HYGON_SHOWPIDS_PARSER,
    'import json,sys',
    'try:',
    ' print(json.dumps(sorted(_hygon_parse(sys.argv[1]))))',
    'except ValueError:',
    ' sys.exit(9)',
  ].join('\n');
  try {
    return JSON.parse(execFileSync('python3', ['-I', '-B', '-c', program, text], { encoding: 'utf8' }).trim());
  } catch (error) {
    if (error.status === 9) return null;
    throw error;
  }
}

test('explicit cluster rejects a fleet machine that is not configured for native direct execution', async () => {
  const fixture = await prepareFixture({
    machineId: 'm-a',
    container: { runtime: 'docker', name: 'image:tag' },
    devices: [{ id: 'm-a:gpu5', localId: '5', model: 'Hygon K100_AI' }],
  });
  try {
    await assert.rejects(
      () => prepareRemoteRun({
        project: { id: 'p1', config: { executionMode: 'cluster' }, repo: { gitDir: fixture.gitDir } },
        node: { id: 'n1', git: { worktreePath: fixture.wt } },
        lease: leaseFor('m-a', ['m-a:gpu5']),
        cluster: fakeCluster([fixture.machineConfig]),
      }),
      (error) => error.code === 'cluster_native_required' && /显式 cluster/.test(error.message)
        && /none/.test(error.message) && /docker/.test(error.message),
      'cluster projects must refuse to launch a container, must ask the operator to set runtime=none, and use short Chinese errors',
    );
    assert.equal(fs.existsSync(path.join(fixture.wt, '.dshex-run')), false, 'rejection must happen before writing a bundle');
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('explicit cluster runs natively on operator-configured local card numbers and exports DCU visibility', async () => {
  const dcu = await prepareFixture({
    machineId: 'm-a',
    container: { runtime: 'none', env: { ROLE_TAG: 'alpha' } },
    devices: [{ id: 'm-a:gpu5', localId: '5', model: 'Hygon K100_AI' }],
  });
  const root = dcu.root;
  try {
    const machineB = {
      machineId: 'm-b',
      ssh: { host: '10.0.0.10', user: 'u', command: dcu.fakeSsh },
      container: { runtime: 'none', env: { ROLE_TAG: 'beta' } },
      devices: [{ id: 'gpu2', localId: '2', model: 'NVIDIA A100' }],
    };
    const cluster = fakeCluster([dcu.machineConfig, machineB]);
    const project = { id: 'p1', config: { executionMode: 'cluster' }, repo: { gitDir: dcu.gitDir } };
    const node = { id: 'n1', git: { worktreePath: dcu.wt } };
    const lease = {
      leaseId: 'lease-direct1',
      expiresAt: Date.now() + 60_000,
      machines: [
        { machineId: 'm-a', deviceIds: ['m-a:gpu5'] },
        { machineId: 'm-b', deviceIds: ['m-b:gpu2'] },
      ],
    };
    const { dir, manifest, prompt } = await prepareRemoteRun({ project, node, lease, cluster });
    assert.equal(manifest.nativeCluster, true);
    assert.equal(manifest.machines[0].cudaVisibleDevices, '5');
    assert.equal(manifest.machines[0].hipVisibleDevices, '5');
    assert.equal(manifest.machines[1].cudaVisibleDevices, '2');
    assert.equal(manifest.machines[1].hipVisibleDevices, '2');
    assert.match(prompt, /native direct/i);
    assert.doesNotMatch(prompt, /container (?:docker|podman|apptainer):/);

    const { stdout: outA } = await promisify(execFile)(process.execPath, [
      path.join(dir, 'runner.mjs'), 'remote', 'm-a',
      'echo "gpu=$CUDA_VISIBLE_DEVICES hip=$HIP_VISIBLE_DEVICES rocr=${ROCR_VISIBLE_DEVICES-<unset>} tag=$ROLE_TAG"',
    ], { encoding: 'utf8', env: { ...process.env, ROCR_VISIBLE_DEVICES: '0' } });
    assert.equal(outA.trim().split('\n').at(-1).trim(), 'gpu=5 hip=5 rocr=<unset> tag=alpha');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('explicit cluster refuses to overwrite operator visibility variables', async () => {
  for (const key of ['CUDA_VISIBLE_DEVICES', 'HIP_VISIBLE_DEVICES', 'ROCR_VISIBLE_DEVICES', 'HYGON_VISIBLE_DEVICES']) {
    const fixture = await prepareFixture({
      machineId: 'm-a',
      container: { runtime: 'none', env: { [key]: '9,9' } },
      devices: [{ id: 'm-a:gpu5', localId: '5', model: 'Hygon K100_AI' }],
    });
    try {
      await assert.rejects(
        () => prepareRemoteRun({
          project: { id: 'p1', config: { executionMode: 'cluster' }, repo: { gitDir: fixture.gitDir } },
          node: { id: 'n1', git: { worktreePath: fixture.wt } },
          lease: leaseFor('m-a', ['m-a:gpu5']),
          cluster: fakeCluster([fixture.machineConfig]),
        }),
        (error) => error.code === 'cluster_visibility_env_not_allowed' && /显式 cluster/.test(error.message)
          && error.message.includes(key),
      );
      assert.equal(fs.existsSync(path.join(fixture.wt, '.dshex-run')), false);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  }
});

test('explicit cluster requires leased devices to be configured by id instead of falling back to array/suffix values', async () => {
  const fixture = await prepareFixture({
    machineId: 'm-a',
    container: { runtime: 'none' },
    devices: [{ id: 'm-a:gpu5', localId: '5', model: 'Hygon K100_AI' }],
  });
  try {
    await assert.rejects(
      () => prepareRemoteRun({
        project: { id: 'p1', config: { executionMode: 'cluster' }, repo: { gitDir: fixture.gitDir } },
        node: { id: 'n1', git: { worktreePath: fixture.wt } },
        lease: leaseFor('m-a', ['m-a:gpu1']),
        cluster: fakeCluster([fixture.machineConfig]),
      }),
      (error) => error.code === 'cluster_native_device_unknown' && /显式 cluster/.test(error.message)
        && /m-a:gpu1/.test(error.message),
    );
    assert.equal(fs.existsSync(path.join(fixture.wt, '.dshex-run')), false);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('Hygon showpids parsing rejects empty or headerless output and requires complete device fields', () => {
  assert.equal(parseHygonShowPids(''), null, 'empty output is not proof of cleanup');
  assert.equal(parseHygonShowPids('  \n\t\n'), null);
  assert.equal(parseHygonShowPids('PID: 1\nHCU Index: [5]\n'), null, 'no listing header means no authority');
  assert.deepEqual(parseHygonShowPids('PIDs for KFD processes:\n'), [], 'an explicit empty listing is clean');
  assert.deepEqual(parseHygonShowPids(
    "PIDs for KFD processes:\nPID: 1\nPASID: 2\nHCU Node(Include CPU sort): ['9']\nHCU Index: ['1']\n",
  ), [1]);
  assert.deepEqual(parseHygonShowPids('PIDs for KFD processes:\nPID: 1\nPASID: 2\nHCU Index: []\n'), []);
  assert.equal(parseHygonShowPids('PIDs for KFD processes:\nPID: 1\nPASID: 2\n'), null,
    'a PID block without a device field is malformed');
});

test('Hygon SMI banners do not hide active devices; explicit no-process output is usable', () => {
  const smi = body => `==== System Management Interface ====\n=================\n${body}\n==================\n==== End of SMI Log ====\n`;
  assert.deepEqual(parseHygonShowPids(smi('No KFD PIDs currently running!')), []);
  assert.deepEqual(parseHygonShowPids(smi('PIDs for KFD processes:\nPID: 321\n\tHCU Index: [4]\n\tPCI BUS: [0]')), [4]);
  assert.equal(parseHygonShowPids(smi('No KFD PIDs currently running!\nPID: 123')), null);
  assert.equal(parseHygonShowPids(smi('')), null);
  assert.equal(parseHygonShowPids('PIDs for KFD processes:\nPID: 321\nHCU Index: '), null);
});

test('Hygon showpids table parsing needs a matching header and full column alignment', () => {
  assert.deepEqual(parseHygonShowPids('KFD process information:  PID  GPU(s)  VRAM USED\n10   5   0\n'), [5]);
  assert.deepEqual(parseHygonShowPids('KFD process information:  PID  GPU(s)  VRAM USED\n'), []);
  assert.equal(parseHygonShowPids('KFD process information:  PID  GPU(s)  VRAM USED\n10   5\n'), null,
    'short rows must not be read as a clean device list');
  assert.equal(parseHygonShowPids('10   5   0\n'), null, 'rows without a header are not authoritative');
  assert.equal(parseHygonShowPids('KFD process information: PID PROCESS NAME GPU(s) VRAM USED\n10 5 0 0\n'), null,
    'collapsed single-space columns are ambiguous and must fail closed');
});

test('legacy projects without executionMode keep their existing container fleet behavior', async () => {
  const fixture = await prepareFixture({
    machineId: 'm-a',
    container: { runtime: 'docker', name: 'image:tag' },
    devices: [{ id: 'm-a:gpu5', localId: '5', model: 'NVIDIA A100' }],
  });
  try {
    const { manifest } = await prepareRemoteRun({
      project: { id: 'p1', repo: { gitDir: fixture.gitDir } },
      node: { id: 'n1', git: { worktreePath: fixture.wt } },
      lease: leaseFor('m-a', ['m-a:gpu5']),
      cluster: fakeCluster([fixture.machineConfig]),
    });
    assert.equal(manifest.nativeCluster, undefined);
    assert.equal(manifest.machines[0].container.runtime, 'docker');
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

function verifierFixture(machine, lease) {
  const node = { remote: { leaseId: lease.leaseId }, lease: structuredClone(lease) };
  const calls = [];
  const cluster = {
    enabled: true,
    isReconfiguring: () => false,
    isBlocked: () => false,
    getFleetMachines: () => [machine],
  };
  const ctx = {
    subprocess: {
      spawn: ({ argv }) => {
        calls.push(argv);
        return {
          done: Promise.resolve({ exitCode: 0 }),
          collected: { stdout: { readFrom: () => ({ text: lease.leaseId }) } },
        };
      },
    },
  };
  return { ctx, cluster, node, calls, verifier: createFleetVerifier({ ctx, cluster, readNode: () => node }) };
}

test('fleet cleanup verifies Hygon DCU hosts with hy-smi while keeping the admin/lease checks', async () => {
  const lease = {
    leaseId: 'lease-dcu1',
    placement: 'fleet',
    projectId: 'p1',
    nodeId: 'n1',
    machines: [{ machineId: 'm-d', deviceIds: ['m-d:gpu5'] }],
  };
  const { verifier, calls } = verifierFixture({
    machineId: 'm-d',
    ssh: { host: '10.0.0.5', user: 'root' },
    devices: [{ id: 'm-d:gpu5', localId: '5', model: 'Hygon K100_AI' }],
  }, lease);
  assert.deepEqual(await verifier('p1', 'n1', lease), { verifiedClean: true, leaseId: 'lease-dcu1' });
  assert.equal(calls.length, 1);
  const remote = calls[0].at(-1);
  assert.match(remote, /hy-smi/);
  assert.match(remote, /--showpids/);
  assert.match(remote, /\.hyhal\/bin\/hy-smi/);
  assert.match(remote, /DSHEX_LEASE_ID=/);
  assert.match(remote, /geteuid/);
  assert.doesNotMatch(remote, /nvidia-smi/);
});

test('the generated DCU cleanup probe compares numeric indices with leased argv, without inspecting real processes', async () => {
  const lease = {leaseId:'lease-dcu1', placement:'fleet', projectId:'p1', nodeId:'n1',
    machines:[{machineId:'m-d',deviceIds:['m-d:gpu5']}]};
  const { verifier, calls } = verifierFixture({machineId:'m-d',ssh:{host:'machine',user:'root'},
    devices:[{id:'gpu5',localId:'5',model:'BW'}]},lease);
  await verifier('p1','n1',lease);
  const script = `import os,shlex,sys,subprocess,glob,shutil
from types import SimpleNamespace
argv=shlex.split(sys.argv[1]); listing=sys.argv[2]
os.geteuid=lambda:0
os.scandir=lambda path:[]
glob.glob=lambda pattern:[]
shutil.which=lambda exe:None
subprocess.run=lambda *a,**kw:SimpleNamespace(returncode=0,stdout=listing.encode(),stderr=b'')
sys.argv=['-c']+argv[5:]
exec(argv[4])`;
  const run = listing => execFileSync('python3',['-I','-B','-c',script,calls[0].at(-1),listing],{encoding:'utf8'}).trim();
  const listing = 'PIDs for KFD processes:\nPID: 123\nHCU Index: ';
  assert.throws(() => run(listing+'[1, 5]'), {status:3});
  assert.equal(run(listing+'[4]'),lease.leaseId);
  assert.throws(() => run(listing), {status:5});
});

test('native Fleet passes the registered inventory to launch and cleanup when no devices were configured', async t => {
  const f = await prepareFixture({machineId:'m-a',container:{runtime:'none'}});
  t.after(() => rm(f.root,{recursive:true,force:true}));
  fs.writeFileSync(f.fakeSsh, '#!/bin/sh\necho "5, GPU-01234567, A100, 4096"\n');
  const config = normalizeClusterConfig({enabled:true,role:'client',machineId:'test-host',claimDir:f.root,
    devices:[{id:'gpu0'}],fleet:{enabled:true,machines:[f.machineConfig]}});
  t.mock.method(globalThis,'fetch',async () => ({ok:true,json:async()=>({ok:true,data:{}})}));
  const cluster = createClusterManager({config});
  try {
    await cluster.start();
    const [machine] = cluster.getFleetMachines();
    assert.equal(machine.devices?.[0].localId,'5');
    assert.equal(machine.devices[0].id,'m-a:GPU-01234567');
    assert.equal(config.fleet.machines[0].devices,null, 'runtime inventory never overwrites operator configuration');
  } finally { await cluster.stop(); }
});

test('native Fleet rejects unknown, repeated and non-numeric DCU ordinals before writing a runner', async t => {
  const f = await prepareFixture({machineId:'m-a',container:{runtime:'none'}});
  t.after(() => rm(f.root,{recursive:true,force:true}));
  for (const ids of [['n/a'], ['5','5'],['all'],['-1'],['05']]) {
    const devices = ids.map((localId,i)=>({id:'card'+i,localId,model:'BW'}));
    await assert.rejects(prepareRemoteRun({project:{id:'p1',config:{executionMode:'cluster'},repo:{gitDir:f.gitDir}},
      node:{id:'n1',git:{worktreePath:f.wt}},lease:leaseFor('m-a',devices.map(d=>'m-a:'+d.id)),
      cluster:fakeCluster([{...f.machineConfig,devices}])}),{code:'cluster_native_device_invalid'});
  }
  assert.equal(fs.existsSync(path.join(f.wt,'.dshex-run')),false);
});

test('fleet cleanup treats a bare BW model as Hygon DCU and finds the DTK-located hy-smi', async () => {
  const lease = {
    leaseId: 'lease-bw1',
    placement: 'fleet',
    projectId: 'p1',
    nodeId: 'n1',
    machines: [{ machineId: 'm-bw', deviceIds: ['m-bw:gpu5'] }],
  };
  const { verifier, calls } = verifierFixture({
    machineId: 'm-bw',
    ssh: { host: '10.0.0.6', user: 'root' },
    labels: { accelerator: 'BW' },
    devices: [{ id: 'm-bw:gpu5', localId: '5', model: 'BW' }],
  }, lease);
  assert.deepEqual(await verifier('p1', 'n1', lease), { verifiedClean: true, leaseId: 'lease-bw1' });
  assert.equal(calls.length, 1);
  assert.match(calls[0].at(-1), /hy-smi/);
  assert.doesNotMatch(calls[0].at(-1), /nvidia-smi/);
});

test('fleet cleanup denies Hygon leases without a configured device id and localId before probing', async () => {
  const lease = {
    leaseId: 'lease-unmapped1',
    placement: 'fleet',
    projectId: 'p1',
    nodeId: 'n1',
    machines: [{ machineId: 'm-d', deviceIds: ['m-d:gpu5'] }],
  };
  const machines = [
    {
      machineId: 'm-d',
      ssh: { host: '10.0.0.5', user: 'root' },
      devices: [{ id: 'm-d:gpu7', localId: '7', model: 'Hygon K100_AI' }],
    },
    {
      machineId: 'm-d',
      ssh: { host: '10.0.0.5', user: 'root' },
      devices: [{ id: 'm-d:gpu5', model: 'Hygon K100_AI' }],
    },
  ];
  for (const machine of machines) {
    const { verifier, calls } = verifierFixture(machine, lease);
    assert.deepEqual(await verifier('p1', 'n1', lease), { verifiedClean: false });
    assert.equal(calls.length, 0, 'missing device/localId must never fall back to the lease suffix');
  }
});

test('fleet cleanup keeps the NVIDIA nvidia-smi verification path for NVIDIA hosts', async () => {
  const lease = {
    leaseId: 'lease-nv1',
    placement: 'fleet',
    projectId: 'p1',
    nodeId: 'n1',
    machines: [{ machineId: 'm-n', deviceIds: ['m-n:gpu5'] }],
  };
  const { verifier, calls } = verifierFixture({
    machineId: 'm-n',
    ssh: { host: '10.0.0.4', user: 'root' },
    devices: [{ id: 'm-n:gpu5', localId: '5', model: 'NVIDIA A100' }],
  }, lease);
  assert.deepEqual(await verifier('p1', 'n1', lease), { verifiedClean: true, leaseId: 'lease-nv1' });
  const remote = calls[0].at(-1);
  assert.match(remote, /nvidia-smi/);
  assert.doesNotMatch(remote, /hy-smi/);
});

test('fleet cleanup still denies before probing when the lease no longer matches the node', async () => {
  const lease = {
    leaseId: 'lease-stale1',
    placement: 'fleet',
    projectId: 'p1',
    nodeId: 'n1',
    machines: [{ machineId: 'm-d', deviceIds: ['m-d:gpu5'] }],
  };
  const { ctx, cluster, calls } = verifierFixture({
    machineId: 'm-d',
    ssh: { host: '10.0.0.5', user: 'root' },
    devices: [{ id: 'm-d:gpu5', localId: '5', model: 'Hygon K100_AI' }],
  }, lease);
  const staleNode = { remote: { leaseId: 'lease-other' }, lease };
  const verifier = createFleetVerifier({ ctx, cluster, readNode: () => staleNode });
  assert.deepEqual(await verifier('p1', 'n1', lease), { verifiedClean: false });
  assert.equal(calls.length, 0);
});
