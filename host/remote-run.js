import { reportFault } from './observability/faults.js';
/**
 * Remote fleet execution bundle (V6).
 *
 * The DSH host may have no GPUs; nodes still run their agent/worktree locally but
 * execute GPU workloads on leased remote machines over SSH inside containers.
 * The Host writes a per-node `.dshex-run/` bundle containing the lease manifest and
 * small runner scripts; `.dshex-run/` is git-excluded so it never enters commits.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function normalizePathText(value) {
  return String(value ?? '').trim().replace(/\\/g, '/');
}

function normalizeForMatch(value) {
  const normalized = normalizePathText(value).replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function mapPath(localPath, pathMaps) {
  const normalizedLocal = normalizePathText(localPath).replace(/\/+$/, '');
  const matchLocal = normalizeForMatch(normalizedLocal);
  for (const pair of pathMaps ?? []) {
    if (!pair?.from || !pair?.to) continue;
    const from = normalizeForMatch(pair.from);
    if (from === '' || !(matchLocal === from || matchLocal.startsWith(from + '/'))) continue;
    const rest = normalizedLocal.slice(normalizePathText(pair.from).replace(/\/+$/, '').length);
    return normalizePathText(pair.to).replace(/\/+$/, '') + rest;
  }
  return normalizedLocal;
}

function remotePathFor(machine, localWorktree, fleetPathMap) {
  return mapPath(localWorktree, [...(machine.pathMap ?? []), ...(fleetPathMap ?? [])]);
}

function isWindowsStylePath(value) {
  return /^[A-Za-z]:[\\/]/.test(String(value ?? '')) || /^\\\\/.test(String(value ?? ''));
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

const GPU_VISIBILITY_ENV = [
  'CUDA_VISIBLE_DEVICES',
  'HIP_VISIBLE_DEVICES',
  'ROCR_VISIBLE_DEVICES',
  'HYGON_VISIBLE_DEVICES',
  'NVIDIA_VISIBLE_DEVICES',
];

function configuredFleetDevice(machine, deviceId) {
  return (machine.devices ?? []).find(
    (device) => device.id === deviceId || `${machine.machineId}:${device.id}` === deviceId,
  );
}

function clusterConfigError(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  return error;
}

function validateNativeClusterMachine(machine, group) {
  const runtime = machine.container?.runtime;
  if (runtime !== 'none') {
    throw clusterConfigError(
      'cluster_native_required',
      `fleet.machines[].container.runtime 必须显式设为 "none"（机器 "${machine.machineId}" 为 ` +
      `${JSON.stringify(runtime ?? null)}）；显式 cluster 不会启动容器或回退宿主。`,
    );
  }
  const visibility = Object.keys(machine.container?.env ?? {})
    .filter((key) => GPU_VISIBILITY_ENV.includes(key));
  if (visibility.length > 0) {
    throw clusterConfigError(
      'cluster_visibility_env_not_allowed',
      `fleet.machines[].container.env 不允许覆盖可见卡变量（${visibility.join(', ')}，机器 ` +
      `"${machine.machineId}"）；显式 cluster 按租约 localId 生成。`,
    );
  }
  const seen = new Set();
  if (!group.deviceIds?.length) throw clusterConfigError('cluster_native_device_invalid', '所选机器没有已分配的计算卡。');
  for (const deviceId of group.deviceIds) {
    const known = configuredFleetDevice(machine, deviceId);
    if (!known) {
      throw clusterConfigError(
        'cluster_native_device_unknown',
        `租约设备 "${deviceId}" 未在 fleet.machines[].devices 中配置（机器 "${machine.machineId}"）；` +
        '显式 cluster 只使用已配置的 localId。',
      );
    }
    const localId = String(known.localId ?? '');
    if (!/^(?:0|[1-9]\d{0,3}|GPU-[a-fA-F0-9-]+)$/.test(localId) || seen.has(localId)) {
      throw clusterConfigError(
        'cluster_native_device_invalid',
        `设备 "${deviceId}" 没有可用的 localId（机器 "${machine.machineId}"）；` +
        '显式 cluster 只使用真实卡号。',
      );
    }
    seen.add(localId);
  }
}

function buildMachineEntry(machine, group, node, fleet, rank, masterAddr, nativeCluster) {
  const remoteWorktree = remotePathFor(machine, node.git.worktreePath, fleet.pathMap);
  const devices = (group.deviceIds ?? []).map((deviceId) => {
    const known = configuredFleetDevice(machine, deviceId);
    return {
      id: deviceId,
      localId: known?.localId ?? deviceId.split(':').pop(),
    };
  });
  const visibleDevices = devices.map((device) => device.localId).join(',');
  return {
    rank,
    machineId: machine.machineId,
    labels: machine.labels ?? {},
    ssh: machine.ssh,
    container: machine.container,
    remoteWorktree,
    devices,
    cudaVisibleDevices: visibleDevices,
    ...(nativeCluster ? { hipVisibleDevices: visibleDevices } : {}),
    masterAddr,
    masterPort: fleet.masterPort,
  };
}

const RUNNER_TEMPLATE = `
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(fs.readFileSync(path.join(here, 'manifest.json'), 'utf8'));

function quote(value) {
  return "'" + String(value).replace(/'/g, "'\\\\''") + "'";
}
const VALID_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
function sanitizeEnvMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [key, value] of Object.entries(raw)) {
    if (!VALID_ENV_KEY.test(key)) continue;
    out[key] = String(value);
  }
  return out;
}
function envPairs(machine, extra = {}) {
  const baseEnv = machine.container?.env !== undefined
    ? sanitizeEnvMap(machine.container.env)
    : sanitizeEnvMap(manifest.containerEnv);
  if (manifest.nativeCluster) {
    for (const key of ['CUDA_VISIBLE_DEVICES', 'HIP_VISIBLE_DEVICES', 'ROCR_VISIBLE_DEVICES', 'HYGON_VISIBLE_DEVICES', 'NVIDIA_VISIBLE_DEVICES']) {
      delete baseEnv[key];
    }
  }
  const pairs = {
    ...baseEnv,
    CUDA_VISIBLE_DEVICES: machine.cudaVisibleDevices,
    ...(manifest.nativeCluster
      ? {
          // Set HIP_VISIBLE_DEVICES without ROCR_VISIBLE_DEVICES: setting both
          // triggers ROCm/Hygon DTK two-stage double-filtering on non-zero cards.
          HIP_VISIBLE_DEVICES: machine.hipVisibleDevices ?? machine.cudaVisibleDevices,
        }
      : {}),
    DSHEX_LEASE_ID: manifest.leaseId,
    DSHEX_MACHINE_ID: machine.machineId,
    DSHEX_RANK: String(machine.rank),
    DSHEX_WORLD_SIZE: String(manifest.machines.length),
    DSHEX_GPUS: String(machine.devices.length),
    DSHEX_MASTER_ADDR: machine.masterAddr,
    DSHEX_MASTER_PORT: String(machine.masterPort),
    ...sanitizeEnvMap(extra),
  };
  return pairs;
}
function formatCommandString(commandArgs) {
  if (commandArgs.length === 1) return String(commandArgs[0]);
  return commandArgs.map((part) => quote(part)).join(' ');
}
function createMarkerFilter(marker) {
  const markerBuf = Buffer.from(marker, 'utf8');
  let seen = false;
  let pending = Buffer.alloc(0);
  const MAX_PRE_BUFFER = 65536;
  return {
    push(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (seen) {
        process.stdout.write(buf);
        return;
      }
      pending = Buffer.concat([pending, buf]);
      const idx = pending.indexOf(markerBuf);
      if (idx >= 0) {
        seen = true;
        const rest = pending.subarray(idx + markerBuf.length);
        pending = Buffer.alloc(0);
        if (rest.length > 0) process.stdout.write(rest);
      } else if (pending.length > MAX_PRE_BUFFER) {
        pending = pending.subarray(pending.length - markerBuf.length);
      }
    },
    flushOnExit(code) {
      if (!seen && pending.length > 0 && code !== 0) {
        process.stdout.write(pending);
      }
      pending = Buffer.alloc(0);
    },
  };
}
function remoteCommand(machine, commandString, extraEnv = {}, startMarker = null) {
  const pairs = envPairs(machine, extraEnv);
  const envFlags = Object.entries(pairs).flatMap(([key, value]) => ['-e', key + '=' + value]);
  const envPrefix = Object.entries(pairs).map(([key, value]) => key + '=' + quote(value)).join(' ');
  const gpuUnsetPrefix = manifest.nativeCluster && pairs.HIP_VISIBLE_DEVICES !== undefined && pairs.ROCR_VISIBLE_DEVICES === undefined
    ? 'unset ROCR_VISIBLE_DEVICES HYGON_VISIBLE_DEVICES; '
    : '';
  const gpuExportPrefix = gpuUnsetPrefix + ['CUDA_VISIBLE_DEVICES', 'HIP_VISIBLE_DEVICES', 'ROCR_VISIBLE_DEVICES', 'HYGON_VISIBLE_DEVICES', 'NVIDIA_VISIBLE_DEVICES']
    .filter((key) => Object.prototype.hasOwnProperty.call(pairs, key) && pairs[key] !== undefined)
    .map((key) => 'export ' + key + '=' + quote(pairs[key]))
    .join('; ');
  const postProfile = gpuExportPrefix ? gpuExportPrefix + '\\n' + commandString : commandString;
  const wrapped = startMarker ? 'printf %s ' + quote(startMarker) + '\\n' + postProfile : postProfile;
  const container = machine.container ?? {};
  if (container.runtime === 'docker' || container.runtime === 'podman') {
    return envPrefix + ' ' + container.runtime + ' exec ' + envFlags.map(quote).join(' ') +
      ' -w ' + quote(machine.remoteWorktree) +
      (container.user ? ' --user ' + quote(container.user) : '') +
      ' ' + quote(container.name) + ' bash -lc ' + quote(wrapped);
  }
  if (container.runtime === 'apptainer') {
    return 'cd ' + quote(machine.remoteWorktree) + ' && ' + envPrefix +
      ' apptainer exec --nv ' + quote(container.name) + ' bash -lc ' + quote(wrapped);
  }
  return 'cd ' + quote(machine.remoteWorktree) + ' && ' + envPrefix + ' bash -lc ' + quote(wrapped);
}
function sshArgs(machine, remote) {
  const ssh = machine.ssh ?? {};
  const args = [];
  if (ssh.port) args.push('-p', String(ssh.port));
  if (ssh.keyPath) args.push('-i', ssh.keyPath);
  for (const option of ssh.options ?? []) args.push(option);
  args.push((ssh.user || 'root') + '@' + ssh.host, remote);
  return args;
}
function findMachine(machineId) {
  return manifest.machines.find((machine) => machine.machineId === machineId);
}
function runRemote(machineId, commandArgs) {
  const machine = findMachine(machineId);
  if (!machine) {
    console.error('unknown leased machine: ' + machineId + '; leased: ' + manifest.machines.map((m) => m.machineId).join(', '));
    process.exit(2);
  }
  const commandString = formatCommandString(commandArgs);
  const marker = '__DSHEX_START_' + randomBytes(12).toString('hex') + '__';
  const remote = remoteCommand(machine, commandString, {}, marker);
  const ssh = machine.ssh ?? {};
  const child = spawn(ssh.command || 'ssh', sshArgs(machine, remote), { stdio: ['inherit', 'pipe', 'inherit'] });
  const filter = createMarkerFilter(marker);
  child.stdout.on('data', (chunk) => filter.push(chunk));
  child.on('close', (code, signal) => {
    const exitCode = code === null ? (signal ? 128 : 1) : code;
    filter.flushOnExit(exitCode);
    process.exit(exitCode);
  });
  child.on('error', (error) => {
    console.error(machine.machineId + ': ' + error.message);
    process.exit(1);
  });
}
function launchAll(commandArgs) {
  const commandString = formatCommandString(commandArgs);
  const children = manifest.machines.map((machine) => {
    const marker = '__DSHEX_START_' + randomBytes(12).toString('hex') + '__';
    const remote = remoteCommand(machine, commandString, {}, marker);
    const ssh = machine.ssh ?? {};
    const child = spawn(ssh.command || 'ssh', sshArgs(machine, remote), { stdio: ['inherit', 'pipe', 'inherit'] });
    const filter = createMarkerFilter(marker);
    child.stdout.on('data', (chunk) => filter.push(chunk));
    return { machine, child, filter, settled: false };
  });
  let pending = children.length;
  let exitCode = 0;
  if (pending === 0) process.exit(0);
  const finishOne = (item, code) => {
    if (item.settled) return;
    item.settled = true;
    item.filter.flushOnExit(code);
    if (code !== 0 && exitCode === 0) exitCode = code;
    pending -= 1;
    if (pending === 0) process.exit(exitCode);
  };
  for (const item of children) {
    item.child.on('close', (code, signal) => {
      finishOne(item, code === null ? (signal ? 128 : 1) : code);
    });
    item.child.on('error', (error) => {
      console.error(item.machine.machineId + ': ' + error.message);
      finishOne(item, 1);
    });
  }
}

const [mode, ...rest] = process.argv.slice(2);
if (mode === 'remote') {
  runRemote(rest[0], rest.slice(1));
} else if (mode === 'launch') {
  launchAll(rest);
} else {
  console.error('usage: runner.mjs remote <machineId> <command...> | runner.mjs launch <command...>');
  process.exit(2);
}
`;

const REMOTE_SH = `#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
exec node "$DIR/runner.mjs" remote "$@"
`;

const LAUNCH_SH = `#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
exec node "$DIR/runner.mjs" launch "$@"
`;

const REMOTE_PS1 = `$ErrorActionPreference = 'Stop'
$runner = Join-Path $PSScriptRoot 'runner.mjs'
& __NODE__ $runner remote @args
exit $LASTEXITCODE
`;

const LAUNCH_PS1 = `$ErrorActionPreference = 'Stop'
$runner = Join-Path $PSScriptRoot 'runner.mjs'
& __NODE__ $runner launch @args
exit $LASTEXITCODE
`;

const REMOTE_CMD = `@echo off
"__NODE__" "%~dp0runner.mjs" remote %*
`;

const LAUNCH_CMD = `@echo off
"__NODE__" "%~dp0runner.mjs" launch %*
`;

/**
 * Write the per-node remote run bundle.
 * @returns {Promise<{dir:string, manifest:object, prompt:string}>}
 */
export async function prepareRemoteRun({ project, node, lease, cluster }) {
  const fleet = cluster.getFleetConfig();
  const nativeCluster = project?.config?.executionMode === 'cluster';
  const machineConfigs = new Map((cluster.getFleetMachines() ?? []).map((machine) => [machine.machineId, machine]));
  const groups = Array.isArray(lease?.machines) && lease.machines.length > 0
    ? lease.machines
    : [{ machineId: lease?.machineId, deviceIds: lease?.deviceIds ?? [] }];
  const masterAddress = groups
    .map((group) => machineConfigs.get(group.machineId))
    .map((machine) => machine?.masterAddr || machine?.ssh?.host)
    .find(Boolean) ?? null;
  const machines = [];
  let rank = 0;
  for (const group of groups) {
    const machine = machineConfigs.get(group.machineId);
    if (!machine) {
      throw new Error(`fleet machine "${group.machineId}" is not configured on this DSH instance`);
    }
    if (nativeCluster) validateNativeClusterMachine(machine, group);
    machines.push(buildMachineEntry(machine, group, node, fleet, rank, masterAddress, nativeCluster));
    rank += 1;
  }
  if (process.platform === 'win32') {
    for (const machine of machines) {
      if (isWindowsStylePath(machine.remoteWorktree)) {
        throw new Error(
          `fleet_path_map_required: remote path "${machine.remoteWorktree}" is a local Windows path. ` +
          'Configure fleet.pathMap (or the machine pathMap) from the local worktree prefix to the ' +
          (nativeCluster
            ? 'POSIX/NFS path visible on the leased native host.'
            : 'POSIX/NFS path visible inside the Linux container.'),
        );
      }
    }
  }
  const dir = path.join(node.git.worktreePath, '.dshex-run');
  await mkdir(dir, { recursive: true });
  const containerEnv = Object.assign({}, ...machines.map((machine) => machine.container?.env ?? {}));
  const manifest = {
    version: 1,
    generatedAt: Date.now(),
    projectId: project.id,
    nodeId: node.id,
    leaseId: lease?.leaseId ?? null,
    leaseExpiresAt: lease?.expiresAt ?? null,
    clusterId: cluster.getStatus()?.clusterId ?? null,
    localWorktree: node.git.worktreePath,
    masterPort: fleet.masterPort,
    containerEnv,
    ...(nativeCluster ? { nativeCluster: true } : {}),
    hostPlatform: process.platform,
    nodePath: process.execPath,
    machines,
  };
  await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  await writeFile(path.join(dir, 'runner.mjs'), RUNNER_TEMPLATE, 'utf8');
  await writeFile(path.join(dir, 'remote.sh'), REMOTE_SH, { encoding: 'utf8', mode: 0o755 });
  await writeFile(path.join(dir, 'launch.sh'), LAUNCH_SH, { encoding: 'utf8', mode: 0o755 });
  await writeFile(path.join(dir, 'remote.ps1'), REMOTE_PS1.replace('__NODE__', psQuote(process.execPath)), 'utf8');
  await writeFile(path.join(dir, 'launch.ps1'), LAUNCH_PS1.replace('__NODE__', psQuote(process.execPath)), 'utf8');
  await writeFile(path.join(dir, 'remote.cmd'), REMOTE_CMD.replace('__NODE__', process.execPath).replace(/\n/g, '\r\n'), 'utf8');
  await writeFile(path.join(dir, 'launch.cmd'), LAUNCH_CMD.replace('__NODE__', process.execPath).replace(/\n/g, '\r\n'), 'utf8');
  const readme = [
    '# Remote fleet execution bundle',
    '',
    `Lease: ${lease?.leaseId ?? '(none)'} (expires ${lease?.expiresAt ? new Date(lease.expiresAt).toISOString() : 'unknown'})`,
    `Machines: ${machines.map((machine) => `${machine.machineId} (${machine.cudaVisibleDevices})`).join(', ')}`,
    ...(nativeCluster ? ['Execution: native direct on every leased host (container.runtime=none); do not start containers.'] : []),
    '',
    'Do NOT SSH to machines outside this lease. Use:',
    '  POSIX:     ./.dshex-run/remote.sh <machineId> <command...>',
    '             ./.dshex-run/launch.sh \'<command with $DSHEX_* variables>\'',
    '  PowerShell: .\\.dshex-run\\remote.ps1 <machineId> <command...>',
    '             .\\.dshex-run\\launch.ps1 \'<command with $DSHEX_* variables>\'',
    '  Any:       node .dshex-run/runner.mjs remote <machineId> <command...>',
    '             node .dshex-run/runner.mjs launch \'<command with $DSHEX_* variables>\'',
    '',
    nativeCluster
      ? 'Environment on every machine: CUDA_VISIBLE_DEVICES, HIP_VISIBLE_DEVICES, DSHEX_MACHINE_ID, DSHEX_RANK,'
      : 'Environment on every machine: CUDA_VISIBLE_DEVICES, DSHEX_MACHINE_ID, DSHEX_RANK,',
    'DSHEX_WORLD_SIZE, DSHEX_GPUS, DSHEX_MASTER_ADDR, DSHEX_MASTER_PORT.',
  ].join('\n');
  await writeFile(path.join(dir, 'README.md'), readme, 'utf8');
  // Keep the bundle out of git commits (shared repo exclude file is used by all worktrees).
  if (project?.repo?.gitDir) {
    const excludePath = path.join(project.repo.gitDir, 'info', 'exclude');
    try {
      await mkdir(path.dirname(excludePath), { recursive: true });
      let current = '';
      try {
        current = await readFile(excludePath, 'utf8');
      } catch (fault) {
        reportFault('remote-run.prepareRemoteRun:319', fault);
        current = '';
      }
      if (!current.split('\n').some((line) => line.trim() === '.dshex-run/')) {
        await writeFile(excludePath, `${current.replace(/\n$/, '')}\n.dshex-run/\n`, 'utf8');
      }
    } catch (fault) {
      reportFault('remote-run.prepareRemoteRun:325', fault);
      // info/exclude is best-effort; .dshex-run is also harmless if committed.
    }
  }
  const prompt = [
    '',
    '# Remote GPU execution (this node uses a remote fleet lease)',
    'This DSH host does not execute GPU work for this node. The leased machines are:',
    ...machines.map((machine) => {
      const labels = Object.keys(machine.labels ?? {}).length > 0
        ? ` [${Object.entries(machine.labels).map(([key, value]) => `${key}=${value}`).join(', ')}]`
        : '';
      const execution = nativeCluster
        ? 'native direct host (runtime=none)'
        : `container ${machine.container.runtime}:${machine.container.name}`;
      const visibility = nativeCluster
        ? `CUDA_VISIBLE_DEVICES=${machine.cudaVisibleDevices}, HIP_VISIBLE_DEVICES=${machine.hipVisibleDevices}`
        : `CUDA_VISIBLE_DEVICES=${machine.cudaVisibleDevices}`;
      return `- ${machine.machineId}${labels}: SSH ${machine.ssh.user}@${machine.ssh.host}, ${execution}, project dir ${machine.remoteWorktree}, ${visibility}`;
    }),
    '',
    ...(nativeCluster
      ? ['These leased machines are configured for native direct execution (container.runtime=none); run commands on the host, not in a container.']
      : []),
    nativeCluster
      ? 'Worktree files are on shared NFS storage, so the same paths are visible on every leased native host.'
      : 'Worktree files are on shared NFS storage, so the same paths are visible inside the containers.',
    'Use ONLY the generated wrappers (they contain the lease; do not ssh to other machines):',
    ...(process.platform === 'win32'
      ? [
          '- Single machine: `node .dshex-run/runner.mjs remote <machineId> <command...>`',
          '  or PowerShell: `.\\.dshex-run\\remote.ps1 <machineId> <command...>`',
          '- All machines concurrently: `node .dshex-run/runner.mjs launch \'<command using $DSHEX_* env>\'`',
          '  or PowerShell: `.\\.dshex-run\\launch.ps1 \'<command using $DSHEX_* env>\'`',
          '  (single quotes keep $DSHEX_* literal; the remote bash inside the container expands them)',
        ]
      : [
          '- Single machine: `./.dshex-run/remote.sh <machineId> <command...>`',
          '- All machines concurrently: `./.dshex-run/launch.sh \'<command using $DSHEX_* env>\'`',
        ]),
    '  Available env: DSHEX_MACHINE_ID, DSHEX_RANK, DSHEX_WORLD_SIZE, DSHEX_GPUS,',
    nativeCluster
      ? '  DSHEX_MASTER_ADDR, DSHEX_MASTER_PORT, CUDA_VISIBLE_DEVICES, HIP_VISIBLE_DEVICES.'
      : '  DSHEX_MASTER_ADDR, DSHEX_MASTER_PORT, CUDA_VISIBLE_DEVICES.',
    nativeCluster
      ? 'Example multi-machine torchrun (single quotes keep the variables for the remote host):'
      : 'Example multi-machine torchrun (single quotes keep the variables for the remote container):',
    ...(process.platform === 'win32'
      ? ['  node .dshex-run/runner.mjs launch \'torchrun --nnodes=$DSHEX_WORLD_SIZE --node_rank=$DSHEX_RANK --nproc_per_node=$DSHEX_GPUS --master_addr=$DSHEX_MASTER_ADDR --master_port=$DSHEX_MASTER_PORT train.py\'']
      : ['  ./.dshex-run/launch.sh \'torchrun --nnodes=$DSHEX_WORLD_SIZE --node_rank=$DSHEX_RANK --nproc_per_node=$DSHEX_GPUS --master_addr=$DSHEX_MASTER_ADDR --master_port=$DSHEX_MASTER_PORT train.py\'']),
    `The lease expires at ${lease?.expiresAt ? new Date(lease.expiresAt).toISOString() : 'unknown'}; the Host renews it while the node runs.`,
    'Do not run GPU commands on the local DSH host (it may have no GPU); do not start long-lived work after the lease ends.',
  ].join('\n');
  return { dir, manifest, prompt };
}
