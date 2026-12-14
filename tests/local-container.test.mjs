import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeExecutionProfile,
  validateExecutionDemand,
  executionSnapshot,
  executionFingerprint,
  resolveExecutionProfile,
} from '../host/execution.js';
import { normalizeConfig } from '../host/lab/config.js';
import { containerCommand, containerRuntime } from '../host/dispatch/local-container.js';
import { deviceCommand } from '../host/dispatch/device-worker.js';

const IMAGE = 'vllm:0.21.0-ubuntu22.04-dtk2604-py3.10';
const PROFILE = normalizeExecutionProfile({
  driver: 'dsh',
  runner: 'container',
  containerImage: IMAGE,
});
const POLICY = { physicalDevices: [5] };
const DCU = { index: 5, kind: 'dcu', file: '/dev/dri/renderD133' };

test('container execution profiles require an image and only accept safe runtime options', () => {
  assert.deepEqual(PROFILE, { driver: 'dsh', runner: 'container', containerImage: IMAGE });
  assert.deepEqual(normalizeExecutionProfile({ driver: 'dsh', runner: 'bwrap' }), {
    driver: 'dsh',
    runner: 'bwrap',
  });
  assert.deepEqual(normalizeExecutionProfile({
    ...PROFILE,
    containerRuntime: 'podman',
    containerNetwork: 'none',
    containerShmSize: '16g',
  }), {
    ...PROFILE,
    containerRuntime: 'podman',
    containerNetwork: 'none',
    containerShmSize: '16g',
  });
  assert.equal(containerRuntime(PROFILE, {}), 'docker');
  assert.equal(containerRuntime({ ...PROFILE, containerRuntime: 'podman' }, {}), 'podman');

  assert.throws(() => normalizeExecutionProfile({ driver: 'dsh', runner: 'container' }), /containerImage/);
  assert.throws(() => normalizeExecutionProfile({ ...PROFILE, containerImage: 'bad image' }), /containerImage/);
  assert.throws(() => normalizeExecutionProfile({ ...PROFILE, containerImage: 'bad\nimage' }), /containerImage/);
  assert.throws(() => normalizeExecutionProfile({ ...PROFILE, containerRuntime: 'nerdctl' }), /containerRuntime/);
  assert.throws(() => normalizeExecutionProfile({ ...PROFILE, containerNetwork: 'bridge' }), /containerNetwork/);
  assert.throws(() => normalizeExecutionProfile({ ...PROFILE, containerShmSize: 'large' }), /containerShmSize/);
  assert.throws(() => normalizeExecutionProfile({ ...PROFILE, sandboxProfile: 'pclab27' }), /sandboxProfile/);
  assert.throws(() => normalizeExecutionProfile({ ...PROFILE, driver: 'codex' }), /driver dsh/);
  assert.throws(() => normalizeExecutionProfile({ driver: 'dsh', containerImage: IMAGE }), /runner container/);
});

test('container execution is part of the immutable execution fingerprint', () => {
  const snapshot = executionSnapshot({ profile: 'local-container', ...PROFILE });
  assert.equal(snapshot.profile, 'local-container');
  assert.equal(snapshot.runner, 'container');
  assert.equal(snapshot.containerImage, IMAGE);
  assert.match(executionFingerprint(snapshot), /^[a-f0-9]{64}$/);
  assert.notEqual(
    executionFingerprint(snapshot),
    executionFingerprint({ ...snapshot, containerImage: 'other:latest' }),
  );
});

test('container demand requires one pinned DSH experiment with a GPU', () => {
  const config = { executionMode: 'cluster', devicePolicy: POLICY };
  const node = { kind: 'experiment', needs: { gpu: 1 }, execution: PROFILE };
  assert.doesNotThrow(() => validateExecutionDemand(config, node));
  assert.doesNotThrow(() => validateExecutionDemand({ ...config, executionMode: 'local' }, node));
  assert.throws(() => validateExecutionDemand({ executionMode: 'cluster' }, node), /device policy/);
  assert.throws(() => validateExecutionDemand(config, { ...node, needs: { gpu: 0 } }), /at least one GPU/);
  assert.throws(() => validateExecutionDemand(config, { ...node, needs: { gpu: 2 } }), /match|device/);
  assert.throws(() => validateExecutionDemand(config, { ...node, kind: 'merge' }), /Container execution/);
  assert.throws(() => validateExecutionDemand(config, { ...node, execution: { ...PROFILE, driver: 'codex' } }), /driver/);
  assert.throws(() => validateExecutionDemand(config, { ...node, execution: { ...PROFILE, containerImage: '' } }), /containerImage/);
  assert.throws(
    () => validateExecutionDemand({ ...config, executionMode: 'opensandbox', executionSandboxProfile: 'pclab27' }, node),
    /selected project backend|execution_mode|sandbox|Container/,
  );
});

test('container argv exposes only the leased DCU nodes with container-local ordinals', () => {
  const argv = containerCommand('/data/metainfer-v2/worktree', [DCU], 'python3 -V', PROFILE, { name: 'metainfer-test' });
  assert.equal(argv[0], 'docker');
  assert.equal(argv[1], 'run');
  assert.ok(argv.includes('--rm'));
  assert.deepEqual(argv.filter((value, index) => argv[index - 1] === '--device'), [
    '/dev/kfd',
    '/dev/dri/renderD133',
  ]);
  assert.equal(argv[argv.indexOf('--network') + 1], 'none');
  assert.equal(argv[argv.indexOf('--volume') + 1], '/data/metainfer-v2/worktree:/workspace');
  assert.equal(argv[argv.indexOf('--env') + 1], 'HIP_VISIBLE_DEVICES=0');
  assert.equal(argv[argv.indexOf('--shm-size') + 1], '8g');
  assert.equal(argv[argv.indexOf('--entrypoint') + 1], '/bin/bash');
  assert.equal(argv.at(-1), 'python3 -V');
  assert.ok(!argv.includes('--privileged'));
  assert.ok(!argv.includes('--unshare-all'));
  assert.doesNotMatch(argv.join(' '), /renderD128|renderD129|renderD130|renderD131|renderD132|renderD134|renderD135/);
  const multi = containerCommand('/data/metainfer-v2/worktree', [DCU, { index: 6, kind: 'dcu', file: '/dev/dri/renderD134' }], 'true', PROFILE, { name: 'metainfer-multi' });
  assert.equal(multi[multi.indexOf('--env') + 1], 'HIP_VISIBLE_DEVICES=0,1');
  assert.deepEqual(deviceCommand('/data/metainfer-v2/worktree', [DCU], 'python3 -V', {
    execution: PROFILE,
    name: 'metainfer-test',
  }), argv);
});

test('container argv honours explicit runtime, network and shared memory options', () => {
  const profile = { ...PROFILE, containerRuntime: 'podman', containerNetwork: 'host', containerShmSize: '16g' };
  const argv = containerCommand('/data/worktree', [DCU], 'true', profile, { name: 'metainfer-test' });
  assert.equal(argv[0], 'podman');
  assert.equal(argv[argv.indexOf('--network') + 1], 'host');
  assert.equal(argv[argv.indexOf('--shm-size') + 1], '16g');
});

test('container command refuses ambiguous or unleased device mappings', () => {
  assert.throws(() => containerCommand('/data/worktree', [], 'true', PROFILE, { name: 'x' }), /leased device/);
  assert.throws(() => containerCommand('/data/worktree', [{ ...DCU, file: '/dev/dri/renderD132' }], 'true', PROFILE, { name: 'x' }), /mapping/);
  assert.throws(() => containerCommand('/data/worktree', [{ ...DCU, kind: 'nvidia' }], 'true', PROFILE, { name: 'x' }), /DCU/);
  assert.throws(() => containerCommand('/data/worktree:ro', [DCU], 'true', PROFILE, { name: 'x' }), /worktree path/);
  assert.throws(() => containerCommand('/data/worktree', [DCU], '', PROFILE, { name: 'x' }), /command/);
  assert.throws(() => containerCommand('/data/worktree', [DCU], 'true', PROFILE, { name: 'bad name' }), /name/);
});

test('project config accepts and resolves a named container profile', () => {
  const config = normalizeConfig({
    executionMode: 'cluster',
    devicePolicy: POLICY,
    execution: {
      defaultProfile: 'local-container',
      profiles: {
        'local-container': {
          driver: 'dsh',
          runner: 'container',
          containerImage: IMAGE,
          containerRuntime: 'docker',
          containerNetwork: 'none',
        },
      },
    },
  });
  assert.equal(config.execution.defaultProfile, 'local-container');
  assert.equal(config.execution.profiles['local-container'].runner, 'container');
  assert.equal(config.execution.profiles['local-container'].containerImage, IMAGE);
  const resolved = resolveExecutionProfile({ config }, { executionProfile: 'local-container' });
  assert.equal(resolved.profile, 'local-container');
  assert.equal(resolved.runner, 'container');
  assert.equal(resolved.containerImage, IMAGE);
  assert.doesNotThrow(() => validateExecutionDemand(config, {
    kind: 'experiment',
    needs: { gpu: 1 },
    execution: executionSnapshot(resolved),
  }));
});
