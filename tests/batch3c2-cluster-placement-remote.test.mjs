/**
 * Batch 3c-2 regression suite:
 * - Modularized host/cluster/{state-validation,devices,dashboard-html}.js + XSS hardening
 * - host/remote-run.js per-machine env isolation, shell-key validation, single-arg launch,
 *   prefixed device id resolution, and signal/error child exit handling
 * - host/placement.js token-boundary matching (node-1 vs node-10, short label values, CJK)
 * - host/coordinator/gang-planner.js nested require constraints, excludeMachineLabels /
 *   excludeGpuModels, exact fitsEmpty capacity matching, and overdue lease clamping
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import * as cluster from '../host/cluster.js';
import { renderDashboardHtml } from '../host/cluster/dashboard-html.js';
import { hySmiDevices, normalizeFleetConfig } from '../host/cluster/devices.js';
import { validateCoordinatorStateShape, validateQueueConstraints } from '../host/cluster/state-validation.js';
import { prepareRemoteRun } from '../host/remote-run.js';
import { compilePlacementPolicy } from '../host/placement.js';
import { planSchedule, validatePlan } from '../host/coordinator/gang-planner.js';

test('3c2-1. Modular host/cluster submodules preserve all public exports and harden dashboard HTML against XSS', () => {
  for (const name of ['detectDevices', 'fleetWarnings', 'loadClusterConfig', 'normalizeClusterConfig', 'normalizeFleetConfig', 'createCoordinator', 'createClusterManager', 'createClusterAdmin']) {
    assert.equal(typeof cluster[name], 'function', `cluster.${name} must stay exported`);
  }
  assert.equal(typeof validateCoordinatorStateShape, 'function');
  assert.equal(typeof validateQueueConstraints, 'function');
  const parsedHy = hySmiDevices(
    'HCU[5]: Card Series: Hygon K100_AI\n',
    'HCU[5]: Available memory size (MiB): 65536\n',
    'HCU[5]: Device ID: 0x6210\n',
  );
  assert.deepEqual(parsedHy, [{ index: 5, model: 'Hygon K100_AI', memoryMiB: 65536 }]);

  const html = renderDashboardHtml({
    clusterId: 'c1</title><script>alert(1)</script>',
    coordinatorId: 'coord</script><img src=x onerror=alert(2)>',
    url: 'http://127.0.0.1:8791/?a=1&b=2',
  });
  assert.equal(html.includes('</title><script>alert(1)'), false, 'title must escape HTML tags');
  assert.equal(html.includes('coord</script>'), false, 'inline JSON must escape </script> breakouts');
  assert.ok(html.includes('&lt;/title&gt;&lt;script&gt;'));
  assert.ok(html.includes('\\u003c/script\\u003e'));
});

test('3c2-2. prepareRemoteRun isolates per-machine container.env, protects lease GPU vars, strips unsafe env keys, and executes single-arg launch scripts cleanly', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c2-remote-'));
  try {
    const wt = path.join(root, 'wt');
    const gitDir = path.join(root, 'repo.git');
    fs.mkdirSync(wt, { recursive: true });
    fs.mkdirSync(gitDir, { recursive: true });

    // Local stub `ssh` that runs the final remote command locally via `bash -lc`!
    const fakeSsh = path.join(root, 'fake-ssh.sh');
    fs.writeFileSync(fakeSsh, '#!/usr/bin/env bash\nset -euo pipefail\nCMD="${@: -1}"\nexec bash -lc "$CMD"\n', { mode: 0o755 });

    const fleet = normalizeFleetConfig({
      enabled: true,
      placementMode: 'fleet',
      masterPort: 29600,
      machines: [
        {
          machineId: 'm-a',
          ssh: { host: '10.0.0.1', user: 'u', command: fakeSsh },
          container: {
            runtime: 'none',
            env: {
              ROLE_TAG: 'alpha',
              CUDA_VISIBLE_DEVICES: '9,9,9', // MUST NOT override lease GPU!
              'BAD;KEY': 'pwned',            // MUST be stripped!
            },
          },
          devices: [{ id: 'm-a:gpu5', localId: '5', model: 'HCU' }],
        },
        {
          machineId: 'm-b',
          ssh: { host: '10.0.0.2', user: 'u', command: fakeSsh },
          container: {
            runtime: 'none',
            env: { ROLE_TAG: 'beta' },
          },
          devices: [{ id: 'gpu2', localId: '2', model: 'HCU' }],
        },
      ],
    });
    const fakeCluster = {
      getFleetConfig: () => fleet,
      getFleetMachines: () => fleet.machines,
      getStatus: () => ({ clusterId: 'c-rem' }),
    };
    const { dir, manifest } = await prepareRemoteRun({
      project: { id: 'p1', repo: { gitDir } },
      node: { id: 'n1', git: { worktreePath: wt } },
      lease: {
        leaseId: 'lease-r1',
        expiresAt: Date.now() + 60_000,
        machines: [
          { machineId: 'm-a', deviceIds: ['m-a:gpu5'] },
          { machineId: 'm-b', deviceIds: ['m-b:gpu2'] },
        ],
      },
      cluster: fakeCluster,
    });

    assert.equal(manifest.machines[0].cudaVisibleDevices, '5', 'prefixed device.id must resolve localId');
    assert.equal(manifest.machines[1].cudaVisibleDevices, '2', 'unprefixed device.id must resolve localId');
    assert.ok(fs.readFileSync(path.join(gitDir, 'info', 'exclude'), 'utf8').includes('.dshex-run/'));

    const outA = execFileSync(process.execPath, [
      path.join(dir, 'runner.mjs'), 'remote', 'm-a',
      'echo "rank=$DSHEX_RANK gpu=$CUDA_VISIBLE_DEVICES tag=$ROLE_TAG"',
    ], { encoding: 'utf8' }).trim();
    assert.equal(outA, 'rank=0 gpu=5 tag=alpha', 'm-a must keep alpha env and leased GPU 5');

    const outB = execFileSync(process.execPath, [
      path.join(dir, 'runner.mjs'), 'remote', 'm-b',
      'echo "rank=$DSHEX_RANK gpu=$CUDA_VISIBLE_DEVICES tag=$ROLE_TAG"',
    ], { encoding: 'utf8' }).trim();
    assert.equal(outB, 'rank=1 gpu=2 tag=beta', 'm-b must keep beta env and leased GPU 2');

    // Launch across both machines with a single shell command string containing $DSHEX_* variables
    const launchOut = execFileSync(process.execPath, [
      path.join(dir, 'runner.mjs'), 'launch',
      'echo "$DSHEX_MACHINE_ID:$DSHEX_RANK/$DSHEX_WORLD_SIZE:$CUDA_VISIBLE_DEVICES:$ROLE_TAG"',
    ], { encoding: 'utf8' }).trim().split('\n').sort();
    assert.deepEqual(launchOut, ['m-a:0/2:5:alpha', 'm-b:1/2:2:beta']);

    // Multi-arg argv form preserves spaces in arguments
    const argvOut = execFileSync(process.execPath, [
      path.join(dir, 'runner.mjs'), 'remote', 'm-a',
      'printf', '[%s]', 'hello world',
    ], { encoding: 'utf8' });
    assert.equal(argvOut, '[hello world]');

    // Signal termination returns non-zero (not 0!)
    assert.throws(() => execFileSync(process.execPath, [
      path.join(dir, 'runner.mjs'), 'launch', 'kill -TERM $$',
    ], { stdio: 'pipe' }), 'signal-killed child must exit non-zero');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('3c2-3. compilePlacementPolicy uses token boundaries so node-1 does not match node-10 and short labels require explicit key=value', () => {
  const catalog = {
    machines: [
      { machineId: 'node-1', labels: { rack: 'a', tier: '1', interconnect: 'nvlink' }, devices: [{ model: 'NVIDIA A100 80G' }] },
      { machineId: 'node-10', labels: { rack: 'b', tier: '2', interconnect: 'pcie' }, devices: [{ model: 'NVIDIA H100 80G' }] },
    ],
  };

  const only10 = compilePlacementPolicy('必须使用 node-10', catalog);
  assert.deepEqual(only10.spec.require.machineIds, ['node-10'], 'node-1 must NOT false-match node-10');

  const proseA = compilePlacementPolicy('prefer a100', catalog);
  assert.equal(proseA.spec.prefer.some((r) => r.machineLabels?.rack?.includes('a')), false, 'short label "a" must not false-match inside "a100"');
  assert.equal(proseA.spec.prefer.some((r) => r.gpuModels?.includes('a100')), true);

  const explicitShort = compilePlacementPolicy('必须 rack=a', catalog);
  assert.deepEqual(explicitShort.spec.require.machineLabels, { rack: ['a'] });

  const cjkAdjacent = compilePlacementPolicy('必须使用A100', catalog);
  assert.ok(cjkAdjacent.spec.require.gpuModels.includes('a100'));

  const negBoundary = compilePlacementPolicy('must not use H100', catalog);
  assert.ok(negBoundary.spec.require.excludeGpuModels.includes('h100'));
  assert.equal(negBoundary.spec.require.gpuModels.length, 0);
});

test('3c2-4. gang-planner honors nested require constraints, excludeMachineLabels/excludeGpuModels, exact fitsEmpty, and overdue lease clamping', () => {
  const mkMachine = (machineId, gpus, labels = {}, model = 'A100') => ({
    machineId,
    labels,
    devices: Array.from({ length: gpus }, (_, i) => ({ id: `g${i}`, model })),
  });

  // 1) Nested `constraints.require` + excludeMachineLabels + excludeGpuModels
  const machines = [
    mkMachine('m1', 4, { zone: 'bad', rack: 'r1' }, 'H100'),
    mkMachine('m2', 4, { zone: 'ok', rack: 'r2' }, 'A100'),
    mkMachine('m3', 4, { zone: 'ok', rack: 'r3' }, 'L40'),
  ];
  const nestedPlan = planSchedule({
    now: 1000,
    machines,
    leases: [],
    queue: [{
      requestId: 'q-nested',
      amount: 2,
      walltimeMs: 60_000,
      constraints: {
        require: {
          excludeMachineLabels: { zone: ['bad'] },
          excludeGpuModels: ['l40'],
        },
      },
    }],
  });
  assert.equal(nestedPlan.grants.length, 1);
  assert.equal(nestedPlan.grants[0].allocation[0].machineId, 'm2');
  assert.deepEqual(validatePlan({ now: 1000, machines, leases: [], queue: [{ requestId: 'q-nested', amount: 2, walltimeMs: 60_000 }] }, nestedPlan), []);

  // 2) Exact fitsEmpty: shape [2, 2] on [4, 1] MUST report exceeds-cluster-capacity
  const asym = [mkMachine('big', 4), mkMachine('tiny', 1)];
  const impossible = planSchedule({
    now: 0,
    machines: asym,
    leases: [],
    queue: [{ requestId: 'q-2x2', shapes: [{ machines: 2, gpusPerMachine: 2 }], walltimeMs: 60_000 }],
  });
  assert.equal(impossible.grants.length, 0);
  assert.equal(impossible.waiting[0].reason, 'exceeds-cluster-capacity');

  // 3) Overdue lease (hardEndAt < now) clamped consistently in planSchedule and validatePlan
  const overdueInput = {
    now: 10_000,
    machines: [mkMachine('m1', 1)],
    leases: [{ leaseId: 'old', machines: [{ machineId: 'm1', deviceIds: ['g0'] }], hardEndAt: 5_000 }],
    queue: [{ requestId: 'q-after', amount: 1, walltimeMs: 10_000 }],
  };
  const overduePlan = planSchedule(overdueInput);
  assert.equal(overduePlan.grants.length, 1);
  assert.deepEqual(validatePlan(overdueInput, overduePlan), []);
});
