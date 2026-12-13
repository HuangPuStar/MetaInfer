/**
 * Cluster configuration normalization, fleet warnings, URL/release helpers,
 * and local GPU/DCU discovery (`nvidia-smi` + Hygon `hy-smi`).
 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { reportFault } from '../observability/faults.js';
import path from 'node:path';

export function isEquivalentLocalCoordinatorUrl(rawUrl, listen) {
  if (!rawUrl || !listen) return true;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:') return false;
    const port = parsed.port ? Number(parsed.port) : 80;
    if (port !== Number(listen.port)) return false;
    const host = parsed.hostname.toLowerCase();
    const listenHost = String(listen.host ?? '').toLowerCase();
    if (host === listenHost) return true;
    const localAliases = new Set(['127.0.0.1', 'localhost', '::1', '0.0.0.0', '::']);
    return localAliases.has(host) && localAliases.has(listenHost);
  } catch {
    return false;
  }
}

export function isConfirmedCoordinatorRelease(res) {
  return Boolean(
    res
    && typeof res === 'object'
    && !Array.isArray(res)
    && Object.hasOwn(res, 'status')
    && res.status === 'released'
    && !Object.keys(res).some((key) => !['status', 'already', 'granted'].includes(key))
    && (!Object.hasOwn(res, 'already') || typeof res.already === 'boolean')
    && (!Object.hasOwn(res, 'granted') || (Number.isInteger(res.granted) && res.granted >= 0)),
  );
}

const FLEET_DEFAULTS = {
  enabled: false,
  placementMode: 'local',
  masterPort: 29500,
  pathMap: [],
  machines: [],
};

export function cleanText(value, max = 400) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function cleanPairs(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, 32)
    .map((pair) => ({ from: cleanText(pair?.from, 1024), to: cleanText(pair?.to, 1024) }))
    .filter((pair) => pair.from && pair.to);
}

/** Remote GPU fleet (NFS + SSH + containers). */
export function normalizeFleetConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...FLEET_DEFAULTS };
  const machines = Array.isArray(raw.machines)
    ? raw.machines.slice(0, 64).map((machine, index) => {
        const ssh = machine?.ssh && typeof machine.ssh === 'object' ? machine.ssh : {};
        const container = machine?.container && typeof machine.container === 'object' ? machine.container : {};
        const devices = Array.isArray(machine?.devices)
          ? machine.devices.slice(0, 64).map((device, deviceIndex) => ({
              id: cleanText(device?.id, 120) || String(deviceIndex),
              model: cleanText(device?.model, 160) || 'GPU',
              memoryMiB: Number.isFinite(Number(device?.memoryMiB)) ? Number(device.memoryMiB) : 0,
              localId: cleanText(device?.localId, 120) || cleanText(device?.id, 120) || String(deviceIndex),
            }))
          : null;
        return {
          machineId: cleanText(machine?.machineId, 120) || `gpu-node-${index + 1}`,
          masterAddr: cleanText(machine?.masterAddr, 255) || null,
          ssh: {
            host: cleanText(ssh.host, 255),
            user: cleanText(ssh.user, 120) || 'root',
            port: Number.isInteger(Number(ssh.port)) ? Math.max(1, Math.min(65535, Number(ssh.port))) : 22,
            keyPath: cleanText(ssh.keyPath, 1024),
            options: Array.isArray(ssh.options)
              ? ssh.options.filter((item) => typeof item === 'string').slice(0, 20)
              : [],
            command: cleanText(ssh.command, 255) || 'ssh',
          },
          container: {
            runtime: ['docker', 'podman', 'apptainer', 'none'].includes(container.runtime)
              ? container.runtime
              : 'docker',
            name: cleanText(container.name, 255),
            workdir: cleanText(container.workdir, 1024),
            user: cleanText(container.user, 120),
            env: container.env && typeof container.env === 'object' && !Array.isArray(container.env)
              ? Object.fromEntries(Object.entries(container.env).slice(0, 32).map(([key, value]) => [cleanText(key, 120), String(value).slice(0, 500)]))
              : {},
          },
          devices,
          labels: machine?.labels && typeof machine.labels === 'object' && !Array.isArray(machine.labels)
            ? Object.fromEntries(
                Object.entries(machine.labels)
                  .slice(0, 32)
                  .map(([key, value]) => [cleanText(key, 80).toLowerCase(), cleanText(value, 160).toLowerCase()])
                  .filter(([key, value]) => key && value),
              )
            : {},
          pathMap: cleanPairs(machine?.pathMap),
        };
      })
    : [];
  return {
    enabled: raw.enabled === true,
    placementMode: ['local', 'fleet', 'auto'].includes(raw.placementMode) ? raw.placementMode : 'local',
    masterPort: Number.isInteger(Number(raw.masterPort))
      ? Math.max(1024, Math.min(65535, Number(raw.masterPort)))
      : 29500,
    pathMap: cleanPairs(raw.pathMap),
    machines,
  };
}

export function fleetWarnings(raw) {
  const fleet = normalizeFleetConfig(raw);
  const warnings = [];
  if (fleet.enabled && fleet.machines.length === 0) warnings.push('fleet.enabled is true but fleet.machines is empty');
  const seen = new Set();
  for (const machine of fleet.machines) {
    if (seen.has(machine.machineId)) warnings.push(`duplicate fleet machineId: ${machine.machineId}`);
    seen.add(machine.machineId);
    if (!machine.ssh.host) warnings.push(`fleet machine ${machine.machineId}: ssh.host is required`);
    if (machine.container.runtime !== 'none' && !machine.container.workdir) {
      warnings.push(`fleet machine ${machine.machineId}: container.workdir is required`);
    }
    if (Object.keys(machine.labels ?? {}).length === 0) {
      warnings.push(`fleet machine ${machine.machineId}: no labels (e.g. gpuModel/rack/interconnect) — label-based placement cannot target it; use an explicit machineId (IP or name) or add labels`);
    }
    if (machine.container.runtime !== 'none' && !machine.container.name) {
      warnings.push(`fleet machine ${machine.machineId}: container.name is required for ${machine.container.runtime}`);
    }
    if (Array.isArray(machine.devices)) {
      const seenDeviceIds = new Set();
      const seenLocalIds = new Set();
      for (const device of machine.devices) {
        if (seenDeviceIds.has(device.id)) {
          warnings.push(`fleet machine ${machine.machineId}: duplicate device id ${device.id}`);
        }
        seenDeviceIds.add(device.id);
        if (device.localId) {
          if (seenLocalIds.has(device.localId)) {
            warnings.push(`fleet machine ${machine.machineId}: duplicate device localId ${device.localId}`);
          }
          seenLocalIds.add(device.localId);
        }
      }
    }
  }
  return warnings;
}

const DEFAULTS = {
  enabled: false,
  role: 'both',
  instanceId: null,
  machineId: null,
  userId: 'default',
  url: null,
  listen: { host: '127.0.0.1', port: 8791 },
  token: '',
  heartbeatMs: 10_000,
  leaseTtlMs: 15 * 60 * 1000,
  requestTimeoutMs: 5_000,
  devices: null,
  priority: 0,
  allowAnyMachine: false,
  stateFile: null,
  clusterId: 'default',
  coordinatorId: null,
  dashboard: true,
  claimDir: null,
  allowMultipleCoordinators: false,
  fleet: { ...FLEET_DEFAULTS },
};

function asInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isInteger(number)) return fallback;
  return Math.max(min, Math.min(max, number));
}

export function normalizeClusterConfig(raw, { stateFile } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULTS, enabled: false };
  }
  const listen = raw.listen && typeof raw.listen === 'object' ? raw.listen : {};
  const devices = Array.isArray(raw.devices)
    ? raw.devices.slice(0, 64).map((device, index) => ({
        id: typeof device?.id === 'string' && device.id.trim() ? device.id.trim() : `gpu${index}`,
        model: typeof device?.model === 'string' ? device.model : 'GPU',
        memoryMiB: Number.isFinite(Number(device?.memoryMiB)) ? Number(device.memoryMiB) : 0,
      }))
    : null;
  return {
    ...DEFAULTS,
    ...raw,
    enabled: raw.enabled === true,
    role: ['coordinator', 'client', 'both'].includes(raw.role) ? raw.role : 'both',
    instanceId: typeof raw.instanceId === 'string' && raw.instanceId.trim() ? raw.instanceId.trim() : null,
    machineId: typeof raw.machineId === 'string' && raw.machineId.trim() ? raw.machineId.trim() : null,
    userId: typeof raw.userId === 'string' && raw.userId.trim() ? raw.userId.trim() : 'default',
    url: typeof raw.url === 'string' && raw.url.trim() ? raw.url.trim().replace(/\/$/, '') : null,
    listen: {
      host: typeof listen.host === 'string' ? listen.host : '127.0.0.1',
      port: asInt(listen.port, 8791, 1, 65535),
    },
    token: typeof raw.token === 'string' ? raw.token : '',
    heartbeatMs: asInt(raw.heartbeatMs, 10_000, 1_000, 120_000),
    leaseTtlMs: asInt(raw.leaseTtlMs, 900_000, 10_000, 24 * 60 * 60 * 1000),
    requestTimeoutMs: asInt(raw.requestTimeoutMs, 5_000, 500, 30_000),
    devices,
    priority: asInt(raw.priority, 0, 0, 100),
    allowAnyMachine: raw.allowAnyMachine === true,
    stateFile: stateFile ?? raw.stateFile ?? null,
    clusterId: typeof raw.clusterId === 'string' && raw.clusterId.trim() ? raw.clusterId.trim() : 'default',
    coordinatorId: typeof raw.coordinatorId === 'string' && raw.coordinatorId.trim() ? raw.coordinatorId.trim() : null,
    dashboard: raw.dashboard !== false,
    claimDir: typeof raw.claimDir === 'string' && raw.claimDir.trim() ? raw.claimDir.trim() : null,
    allowMultipleCoordinators: raw.allowMultipleCoordinators === true,
    fleet: normalizeFleetConfig(raw.fleet),
  };
}

export async function loadClusterConfig(filePath) {
  try {
    const textValue = await readFile(filePath, 'utf8');
    const raw = JSON.parse(textValue);
    return normalizeClusterConfig(raw, {
      stateFile: path.join(path.dirname(filePath), 'cluster-state.json'),
    });
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.name === 'SyntaxError')) {
      return { ...DEFAULTS, enabled: false, configError: error.code === 'ENOENT' ? null : 'invalid-json' };
    }
    return { ...DEFAULTS, enabled: false, configError: error instanceof Error ? error.message : String(error) };
  }
}

/** Run a best-effort command and return stdout (empty string on failure). */
function execText(command, args) {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: 5000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      resolve(error ? '' : String(stdout ?? ''));
    });
  });
}

/** Parse `hy-smi --showproductname/--showmemavailable/--showid` output. */
export function hySmiDevices(productText, memoryText, idText) {
  const models = new Map();
  for (const match of String(productText).matchAll(/(?:HCU|GPU)\[(\d+)\]\s*:\s*Card Series:\s*([^\n]+)/g)) {
    models.set(Number(match[1]), match[2].trim());
  }
  const memories = new Map();
  for (const match of String(memoryText).matchAll(/(?:HCU|GPU)\[(\d+)\]\s*:\s*Available memory size \(MiB\):\s*(\d+)/g)) {
    memories.set(Number(match[1]), Number(match[2]));
  }
  const ids = new Set();
  for (const text of [productText, memoryText, idText]) {
    for (const match of String(text).matchAll(/(?:HCU|GPU)\[(\d+)\]/g)) ids.add(Number(match[1]));
  }
  return [...ids]
    .sort((left, right) => left - right)
    .map((index) => ({
      index,
      model: models.get(index) ?? 'Hygon DCU',
      memoryMiB: memories.get(index) ?? 0,
    }));
}

/** Detect Hygon DCU devices through hy-smi; empty when the driver is absent. */
export async function detectHySmiDevices(machineId, run = execText) {
  if (process.platform === 'win32') return [];
  // A service PATH often omits vendor directories. Use one inventory only:
  // combining ordinals reported by two different tools can double-book a card.
  for (const bin of ['hy-smi', '/opt/hyhal/bin/hy-smi', 'rocm-smi', '/opt/rocm/bin/rocm-smi']) {
    const output = await Promise.all(['--showproductname','--showmemavailable','--showid'].map(flag => run(bin, [flag])));
    const devices = hySmiDevices(...output);
    if (devices.length) return devices.map(device => ({
      id: `${machineId}:${device.index}`, model: device.model, memoryMiB: device.memoryMiB,
    }));
  }
  return [];
}

/** Discover GPUs: explicit config, nvidia-smi, then Hygon hy-smi. */
export async function detectDevices(config, machineId) {
  if (Array.isArray(config.devices) && config.devices.length > 0) {
    return config.devices.map((device) => ({ ...device, id: `${machineId}:${device.id}` }));
  }
  const nvidia = await new Promise((resolve) => {
    execFile(
      process.platform === 'win32' ? 'nvidia-smi.exe' : 'nvidia-smi',
      ['--query-gpu=index,uuid,name,memory.total,pci.bus_id', '--format=csv,noheader,nounits'],
      { timeout: 5000, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error) return resolve([]);
        const devices = String(stdout)
          .split('\n')
          .map((line) => line.split(',').map((part) => part.trim()))
          .filter((parts) => parts.length >= 4)
          .map(([index, uuid, name, memory, pci]) => ({
            id: `${machineId}:${uuid || `gpu${index}`}`,
            model: name || 'GPU', memoryMiB: Number(memory) || 0, pci, uuid,
          }));
        resolve(devices);
      },
    );
  });
  // The display index returned by nvidia-smi need not be the Linux device
  // minor. Only trust a mapping independently confirmed by PCI and GPU UUID.
  if (nvidia.length > 0) return Promise.all(nvidia.map(async ({pci,uuid,...device}) => {
    const bus = pci?.toLowerCase().replace(/^0000(?=[0-9a-f]{4}:)/,'');
    if (!uuid || !/^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$/.test(bus ?? '')) return device;
    try {
      const info = await readFile(`/proc/driver/nvidia/gpus/${bus}/information`, 'utf8');
      const minor = info.match(/^Device Minor:\s*(\d+)\s*$/m);
      if (minor && info.match(/^GPU UUID:\s*(\S+)/m)?.[1] === uuid) device.physicalIndex = Number(minor[1]);
    } catch (error) { reportFault('cluster.nvidia-identity',error); }
    return device;
  }));
  return detectHySmiDevices(machineId);
}
