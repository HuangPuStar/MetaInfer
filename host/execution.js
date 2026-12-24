/**
 * Provider-neutral execution profile selection and driver registry.
 *
 * A profile names a local execution runtime and its defaults:
 *   dsh            — DSH local worker (existing behavior)
 *   codex          — official local Codex SDK
 * Future profiles can add Claude, ACP, etc. without changing node semantics.
 */
import { candidates, validatePolicyDemand } from './dispatch/device-policy.js';
import { reportFault } from './observability/faults.js';
import { LabError } from './git-engine.js';
import { runCodexExecution } from './execution-codex.js';
import { createHash } from 'node:crypto';
import { getSandboxTarget, isSandboxProfile } from './sandbox-targets.js';
import { readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_EXECUTION_PROFILE = 'dsh';
export const DEFAULT_EXECUTION_PROFILES = {
  dsh: { driver: 'dsh' },
  codex: { driver: 'codex' },
  'codex-strong': { driver: 'codex', reasoningEffort: 'high' },
};

/**
 * Site-bound sandbox default. A Host that runs on a machine with a reviewed
 * sandbox site can make "sandboxed, on THIS site" the default for every new
 * node, instead of the local-execution default. Driven by an explicit env var
 * (not by sniffing the host) so tests and dev machines keep the old default.
 */
export const SITE_SANDBOX_ENV = 'METAINFER_DEFAULT_SANDBOX';
const CODEX_SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access']);
const CONTAINER_RUNNERS = new Set(['docker', 'podman']);
const CONTAINER_NETWORKS = new Set(['none', 'host']);
const CONTAINER_IMAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,511}$/;
const CONTAINER_SHM_RE = /^[1-9][0-9]{0,3}[mg]$/i;
const siteFileCache = { path: null, stamp: '', value: null };
export function siteDefaultSandboxProfile(env = process.env) {
  const raw = typeof env?.[SITE_SANDBOX_ENV] === 'string' ? env[SITE_SANDBOX_ENV].trim() : '';
  if (raw && isSandboxProfile(raw)) return raw;
  // File fallback so a running Host can be re-bound without restarting it:
  // <DSH_HOME>/metainfer-research-lab/site.json = {"defaultSandbox":"pclab27"}
  try {
    const home = env && Object.hasOwn(env, 'DSH_HOME')
      ? env.DSH_HOME
      : path.join(os.homedir(), '.dsh');
    if (!home || typeof home !== 'string') return null;
    const file = path.join(home, 'metainfer-research-lab', 'site.json');
    const info = statSync(file);
    const stamp = `${info.mtimeMs}:${info.size}`;
    if (siteFileCache.path !== file || siteFileCache.stamp !== stamp) {
      const value = JSON.parse(readFileSync(file, 'utf8'));
      siteFileCache.path = file; siteFileCache.stamp = stamp;
      siteFileCache.value = typeof value?.defaultSandbox === 'string' && isSandboxProfile(value.defaultSandbox) ? value.defaultSandbox : null;
    }
    return siteFileCache.value;
  } catch (error) {
    if (error.code !== 'ENOENT') reportFault('execution.site-default',error);
    return null;
  }
}

export const PROJECT_MODES = Object.freeze(['local', 'cluster', 'opensandbox']);
// Both reviewed bridges cap each acquisition at 4 and a fixed TTL of 7200s,
// including a two-minute cleanup margin. Pool size is a separate constraint.
export const SANDBOX_MAX_GPUS = 4;
export const SANDBOX_MAX_MINUTES = 118;
export function executionCapabilities(env = process.env) {
  const sandboxProfile = siteDefaultSandboxProfile(env);
  return {
    defaultMode: sandboxProfile ? 'opensandbox' : 'local', sandboxProfile,
    devicePolicy: true, directDeviceExecution: true, requiredPythonModules: true, onDemandGpu: true,
    sandboxDeviceSelection: Boolean(sandboxProfile && getSandboxTarget(sandboxProfile).deviceSelection),
    sandboxMaxPerNode: SANDBOX_MAX_GPUS, sandboxMaxMinutes: SANDBOX_MAX_MINUTES,
    sandboxPool: sandboxProfile ? getSandboxTarget(sandboxProfile).devices.length : 0,
  };
}

/** Mode is fixed at creation. Legacy projects retain their per-node routing. */
export function configureProjectMode(config, requested, previous, env = process.env) {
  if (requested === undefined && previous?.executionMode === undefined) return;
  const mode = requested === undefined ? previous.executionMode : requested;
  if (!PROJECT_MODES.includes(mode)) throw new LabError('bad_request', 'config.executionMode must be local, cluster or opensandbox', 400);
  if (previous && mode !== previous.executionMode) throw new LabError('execution_mode_fixed', 'Execution mode is fixed at project creation; create a new project to change it.', 409);
  config.executionMode = mode;
  if (mode !== 'opensandbox') return;
  const profile = previous?.executionSandboxProfile ?? config.execution?.profiles?.[config.execution?.defaultProfile]?.sandboxProfile ?? siteDefaultSandboxProfile(env);
  if (!isSandboxProfile(profile)) throw new LabError('sandbox_unavailable', 'OpenSandbox requires a configured and reviewed site. Local fallback is disabled.', 409);
  config.executionSandboxProfile = profile;
  const capacity = getSandboxTarget(profile).devices.length;
  if ((config.resourcePools?.gpu ?? 0) > capacity) throw new LabError('bad_request', `OpenSandbox ${profile} has ${capacity} GPUs in its pool`, 400);
  if (config.nodeTimeoutMinutes > SANDBOX_MAX_MINUTES) throw new LabError('bad_request', `OpenSandbox allows at most ${SANDBOX_MAX_MINUTES} minutes per node`, 400);
  config.maxNodeTimeoutMinutes = Math.min(config.maxNodeTimeoutMinutes, SANDBOX_MAX_MINUTES);
}

/**
 * Single source of truth for whether a node can execute with decoupled
 * on-demand GPU jobs (thinking worker holds 0 GPUs and borrows GPUs via
 * `gpu_job_run`). Supported for DSH single-machine experiments across
 * `local`, `cluster`, and `opensandbox` — both with and without
 * `devicePolicy` (kernel cgroup / container isolation). Read-only sandbox
 * mode, legacy local container runner, merge workers (`lab-merge` lacks
 * `gpu_job_run`), `gpu_job` children, and non-DSH drivers (e.g. Codex) do
 * not support on-demand mode.
 */
export function supportsOnDemandGpu(config, execution = null, kind = 'experiment') {
  if (config?.gpuMode !== 'on_demand') return false;
  if (config?.workerSandboxMode === 'read-only') return false;
  if (execution?.runner === 'container') return false;
  if (kind === 'merge' || kind === 'gpu_job') return false;
  const driver = execution?.driver ?? 'dsh';
  if (driver !== 'dsh') return false;
  return true;
}

export function validateExecutionDemand(config, node, { checkPools = false } = {}) {
  if (node?.kind === 'gpu_job') return;
  validatePolicyDemand(config, node);
  const mode = config?.executionMode;
  const profile = node.execution?.sandboxProfile;
  if (mode !== undefined && (!PROJECT_MODES.includes(mode) || (mode === 'opensandbox'
    ? !profile || profile !== config.executionSandboxProfile : profile !== undefined))) {
    throw new LabError('execution_mode_mismatch', 'Node execution does not match the selected project backend.', 409);
  }
  const gpu = node.needs?.gpu ?? 0, machines = node.needs?.machines ?? 1;
  const requestedGpu = node.requestedGpu ?? 0;
  if (!Number.isSafeInteger(gpu) || gpu < 0 || !Number.isSafeInteger(requestedGpu) || requestedGpu < 0
    || !Number.isSafeInteger(machines) || machines < 1 || machines > 8 || (machines > 1 && machines > gpu)) {
    throw new LabError('bad_request', 'Invalid GPU request: multiple machines require at least one GPU per machine.', 400);
  }
  if (node.cpuOnly === true && (gpu > 0 || requestedGpu > 0)) {
    throw new LabError('bad_request', 'CPU-only nodes cannot request GPU resources.', 400);
  }
  if (config?.gpuMode === 'on_demand' && config?.workerSandboxMode === 'read-only'
    && Math.max(gpu, requestedGpu) > 0 && (node.execution?.driver ?? 'dsh') === 'dsh'
    && node.kind !== 'merge' && node.kind !== 'gpu_job') {
    throw new LabError(
      'bad_request',
      'on_demand GPU jobs are disabled when workerSandboxMode is read-only; switch workerSandboxMode, use node_lifetime, or create a CPU-only node.',
      400,
    );
  }
  const onDemandCapable = supportsOnDemandGpu(config, node.execution, node.kind ?? 'experiment');
  if (onDemandCapable && machines > 1) {
    throw new LabError('bad_request', 'on_demand GPU mode supports single-machine nodes only; use node_lifetime for multi-machine/Fleet jobs.', 400);
  }
  if (mode === 'local' && machines > 1) throw new LabError('bad_request', 'Local execution cannot span multiple machines.', 400);
  if (node.execution?.requiredPythonModules && !config?.devicePolicy) {
    throw new LabError('bad_request', 'requiredPythonModules requires a devicePolicy for native execution.', 400);
  }
  if (node.execution?.runner === 'container') {
    if (node.execution.driver !== 'dsh' || node.execution.sandboxProfile !== undefined || node.kind === 'merge') {
      throw new LabError('bad_request', 'Container execution requires a DSH experiment without a sandbox target.', 400);
    }
    if (machines !== 1 || gpu < 1) {
      throw new LabError('bad_request', 'Container execution requires exactly one machine and at least one GPU.', 400);
    }
    if (!config?.devicePolicy) {
      throw new LabError('device_policy_invalid', 'Container execution requires a pinned physical device policy.', 400);
    }
    if (typeof node.execution.containerImage !== 'string' || !node.execution.containerImage) {
      throw new LabError('bad_request', 'Container execution requires containerImage.', 400);
    }
  }
  // Do not silently reinterpret a saved isolation requirement as permission
  // to run arbitrary code directly on the host.
  if (mode === 'local' || mode === 'cluster') {
    if (node.execution?.runner || node.execution?.containerImage) {
      throw new LabError('execution_mode_mismatch', 'Local 与 Cluster 直接使用机器资源。请移除旧运行器和镜像设置；需要隔离请另建 OpenSandbox 项目。', 409);
    }
    if (config.devicePolicy && ['read-only','workspace-write'].includes(config.workerSandboxMode)) {
      throw new LabError('execution_mode_mismatch', '指定物理卡需要在机器上直接执行，不能覆盖已配置的文件沙箱。请检查项目运行权限。', 409);
    }
  }
  const pools = config?.resourcePools && typeof config.resourcePools === 'object' ? config.resourcePools : null;
  if (pools) {
    const enforceMissingPool = checkPools === true || !config?.devicePolicy;
    const effectiveGpu = Math.max(gpu, requestedGpu);
    if (effectiveGpu > 0) {
      if (Object.hasOwn(pools, 'gpu')) {
        if (effectiveGpu > Number(pools.gpu ?? 0)) {
          throw new LabError('resource_not_available', `needs gpu=${effectiveGpu} exceeds pool gpu=${Number(pools.gpu ?? 0)}`, 400);
        }
      } else if (enforceMissingPool) {
        throw new LabError('resource_not_available', `unknown resource: gpu (available: ${Object.keys(pools).join(', ') || 'none'})`, 400);
      }
    }
    for (const [key, rawAmount] of Object.entries(node.needs ?? {})) {
      if (key === 'gpu' || key === 'machines') continue;
      const amount = Number(rawAmount ?? 0);
      if (!Number.isSafeInteger(amount) || amount < 0) {
        throw new LabError('bad_request', `resource ${key} must be a non-negative integer`, 400);
      }
      if (amount === 0) continue;
      if (Object.hasOwn(pools, key)) {
        if (amount > Number(pools[key] ?? 0)) {
          throw new LabError('resource_not_available', `needs ${key}=${amount} exceeds pool ${key}=${Number(pools[key] ?? 0)}`, 400);
        }
      } else if (enforceMissingPool) {
        throw new LabError('resource_not_available', `unknown resource: ${key} (available: ${Object.keys(pools).join(', ') || 'none'})`, 400);
      }
    }
  }
  if (profile !== undefined) {
    const effectiveGpu = Math.max(gpu, requestedGpu);
    if (config?.devicePolicy && effectiveGpu > 0) {
      const target = getSandboxTarget(profile);
      if (!target.deviceSelection) throw new LabError('device_policy_unsupported', 'The configured OpenSandbox bridge accepts counts only; refusing to substitute devices.', 409);
      if (!candidates(config.devicePolicy).every(i => target.devices.some(d => d.render === `/dev/dri/renderD${128 + i}`))) {
        throw new LabError('device_policy_invalid', 'Requested cards are outside this sandbox site.',400);
      }
    }
    const ms = node.timeboxMs ?? (config?.nodeTimeoutMinutes ?? 60) * 60000;
    if (!isSandboxProfile(profile) || node.execution.driver !== 'dsh' || node.kind === 'merge' || machines !== 1 || effectiveGpu > SANDBOX_MAX_GPUS
      || !Number.isSafeInteger(ms) || ms <= 0 || ms > SANDBOX_MAX_MINUTES * 60000) {
      throw new LabError('SANDBOX_INPUT', `OpenSandbox requires a single-machine DSH experiment (0–${SANDBOX_MAX_GPUS} GPUs, ≤${SANDBOX_MAX_MINUTES} minutes).`, 400);
    }
  }
}

export const EXECUTION_DRIVERS = {
  codex: runCodexExecution,
};

function profileName(value, field) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(name)) {
    throw new LabError('bad_request', `${field} must be a profile name`, 400);
  }
  return name;
}

/**
 * Validate one execution profile record.
 * @param {object} raw profile author input.
 * @returns {{driver: string, model?: string, reasoningEffort?: string, codexPath?: string, sandboxMode?: string}}
 */
export function normalizeExecutionProfile(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new LabError('bad_request', 'execution profile must be an object', 400);
  }
  if (Object.hasOwn(raw, 'backend')) throw new LabError('bad_request', 'legacy execution.backend is not supported', 400);
  const driver = typeof raw.driver === 'string' ? raw.driver.trim() : 'dsh';
  if (Object.hasOwn(raw, 'sandboxProfile') && (driver !== 'dsh' || !isSandboxProfile(raw.sandboxProfile))) {
    throw new LabError('bad_request', 'sandboxProfile must name an approved target with driver dsh', 400);
  }
  if (!['dsh', ...Object.keys(EXECUTION_DRIVERS)].includes(driver)) {
    throw new LabError('bad_request', `unknown execution driver: ${driver}`, 400);
  }
  const model = typeof raw.model === 'string' ? raw.model.trim() : '';
  const reasoningEffort = typeof raw.reasoningEffort === 'string' ? raw.reasoningEffort.trim() : '';
  const codexPath = typeof raw.codexPath === 'string' ? raw.codexPath.trim() : '';
  const sandboxMode = typeof raw.sandboxMode === 'string' ? raw.sandboxMode.trim() : '';
  const runner = typeof raw.runner === 'string' ? raw.runner.trim() : '';
  const containerImage = typeof raw.containerImage === 'string' ? raw.containerImage.trim() : '';
  const containerRuntime = typeof raw.containerRuntime === 'string' ? raw.containerRuntime.trim() : '';
  const containerNetwork = typeof raw.containerNetwork === 'string' ? raw.containerNetwork.trim() : '';
  const containerShmSize = typeof raw.containerShmSize === 'string' ? raw.containerShmSize.trim() : '';
  if (model.length > 256) throw new LabError('bad_request', 'execution model is too long', 400);
  if (codexPath.length > 4096) throw new LabError('bad_request', 'execution codexPath is too long', 400);
  if (reasoningEffort.length > 64) throw new LabError('bad_request', 'execution reasoningEffort is too long', 400);
  if (Object.hasOwn(raw, 'sandboxMode') && raw.sandboxMode !== undefined) {
    if (driver !== 'codex' || !CODEX_SANDBOX_MODES.has(sandboxMode)) {
      throw new LabError('bad_request', 'sandboxMode must be read-only, workspace-write, or danger-full-access for codex driver', 400);
    }
  }
  const modules = raw.requiredPythonModules;
  if (modules !== undefined && (driver !== 'dsh' || raw.sandboxProfile !== undefined || !Array.isArray(modules)
    || modules.length < 1 || modules.length > 16 || new Set(modules).size !== modules.length
    || [...modules].some(name => typeof name !== 'string' || !/^[a-zA-Z_][a-zA-Z_0-9]{0,63}$/.test(name)))) {
    throw new LabError('bad_request', 'requiredPythonModules must list 1–16 distinct Python module names for a device-restricted DSH runner.', 400);
  }
  if (runner && !['bwrap', 'container'].includes(runner)) {
    throw new LabError('bad_request', 'execution runner must be bwrap or container', 400);
  }
  if (runner === 'container') {
    if (driver !== 'dsh') throw new LabError('bad_request', 'container execution requires driver dsh', 400);
    if (Object.hasOwn(raw, 'sandboxProfile') && raw.sandboxProfile !== undefined) {
      throw new LabError('bad_request', 'container execution cannot name a sandboxProfile', 400);
    }
    if (!containerImage) throw new LabError('bad_request', 'container execution requires containerImage', 400);
  } else if (containerImage || containerRuntime || containerNetwork || containerShmSize) {
    throw new LabError('bad_request', 'container options require execution runner container', 400);
  }
  if (containerImage && !CONTAINER_IMAGE_RE.test(containerImage)) {
    throw new LabError('bad_request', 'containerImage is not a valid image reference', 400);
  }
  if (containerRuntime && !CONTAINER_RUNNERS.has(containerRuntime)) {
    throw new LabError('bad_request', 'containerRuntime must be docker or podman', 400);
  }
  if (containerNetwork && !CONTAINER_NETWORKS.has(containerNetwork)) {
    throw new LabError('bad_request', 'containerNetwork must be none or host', 400);
  }
  if (containerShmSize && !CONTAINER_SHM_RE.test(containerShmSize)) {
    throw new LabError('bad_request', 'containerShmSize must be a size such as 8g', 400);
  }
  return {
    driver,
    ...(Object.hasOwn(raw, 'sandboxProfile') ? { sandboxProfile: raw.sandboxProfile } : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(codexPath ? { codexPath } : {}),
    ...(sandboxMode ? { sandboxMode } : {}),
    ...(runner ? { runner } : {}),
    ...(modules ? { requiredPythonModules: [...modules] } : {}),
    ...(containerImage ? { containerImage } : {}),
    ...(containerRuntime ? { containerRuntime } : {}),
    ...(containerNetwork ? { containerNetwork } : {}),
    ...(containerShmSize ? { containerShmSize } : {}),
  };
}

/**
 * Resolve a node's profile with strict precedence:
 *   1. Explicit `executionProfile` (subject to sandbox non-escape check)
 *   2. Isolated sandbox inheritance (`inheritExecution.sandboxProfile`)
 *   3. Project `taskTypes[taskType]` mapping
 *   4. Non-sandbox parent inheritance (`inheritExecution.profile`)
 *   5. Project `execution.defaultProfile`
 *   6. Site-bound sandbox default (`METAINFER_DEFAULT_SANDBOX` / `site.json`)
 *   7. Built-in `DEFAULT_EXECUTION_PROFILE` (`dsh`)
 *
 * @param {object} project project record.
 * @param {{executionProfile?: string, taskType?: string, inheritExecution?: object, fallbackToDefault?: boolean, env?: object}} input requested selection.
 */
export function resolveExecutionProfile(project, input = {}) {
  const mode = project?.config?.executionMode;
  if (mode === 'opensandbox') {
    const target = project.config.executionSandboxProfile;
    if (!isSandboxProfile(target)) throw new LabError('sandbox_unavailable', 'No approved OpenSandbox site is pinned to the project.', 409);
    const taskType = typeof input.taskType === 'string' ? input.taskType.trim().slice(0, 64) : '';
    const mappedRaw = taskType ? project.config.execution?.taskTypes?.[taskType] : undefined;
    const mapped = typeof mappedRaw === 'string' && mappedRaw.trim() ? mappedRaw.trim() : '';
    const requested = input.executionProfile || mapped || input.inheritExecution?.profile || project.config.execution?.defaultProfile || target;
    const configured = project.config.execution?.profiles?.[requested];
    const invalidInherit = Boolean(input.inheritExecution && input.inheritExecution.sandboxProfile !== target);
    const matchesTarget = requested === target
      ? (!configured || (configured.driver === 'dsh' && configured.sandboxProfile === target))
      : Boolean(configured && configured.driver === 'dsh' && configured.sandboxProfile === target);
    if (invalidInherit || !matchesTarget) {
      if (!invalidInherit && input.fallbackToDefault === true && input.executionProfile && !configured && !isSandboxProfile(requested)) {
        const mappedCfg = mapped ? project.config.execution?.profiles?.[mapped] : null;
        const defaultName = project.config.execution?.defaultProfile;
        const defaultCfg = defaultName ? project.config.execution?.profiles?.[defaultName] : null;
        const fallbackName = (mappedCfg?.driver === 'dsh' && mappedCfg?.sandboxProfile === target ? mapped : null)
          || (defaultCfg?.driver === 'dsh' && defaultCfg?.sandboxProfile === target ? defaultName : null)
          || target;
        const fallbackCfg = project.config.execution?.profiles?.[fallbackName];
        return {
          ...(fallbackCfg && fallbackCfg.driver === 'dsh' && fallbackCfg.sandboxProfile === target ? fallbackCfg : {}),
          profile: fallbackName,
          requestedProfile: requested,
          profileFallback: true,
          taskType,
          driver: 'dsh',
          sandboxProfile: target,
        };
      }
      throw new LabError('execution_mode_mismatch', 'This project cannot change its OpenSandbox target or use local execution.', 409);
    }
    return { ...configured, profile: requested, requestedProfile: requested, profileFallback: false,
      taskType, driver: 'dsh', sandboxProfile: target };
  }
  // Explicit Local / Cluster opts out of the site-wide default even when a
  // suggested execution profile is missing. Never override an isolated parent.
  const resolved = resolveProfile(project, input, mode === undefined);
  if (mode !== undefined && (!PROJECT_MODES.includes(mode) || resolved.sandboxProfile !== undefined)) {
    throw new LabError('execution_mode_mismatch', 'Use an execution profile matching the project backend.', 409);
  }
  return resolved;
}

function resolveProfile(project, input, useSiteDefault) {
  const execution = project?.config?.execution ?? {};
  if (['backend', 'profile', 'driver', 'sandboxProfile'].some((key) => Object.hasOwn(execution, key))) {
    throw new LabError('bad_request', 'execution must use named profiles; legacy or wrong-level sandbox selection is not supported', 400);
  }
  const profiles = execution.profiles && typeof execution.profiles === 'object'
    ? execution.profiles
    : DEFAULT_EXECUTION_PROFILES;
  const env = input.env ?? process.env;
  const taskType = typeof input.taskType === 'string' && input.taskType.trim()
    ? input.taskType.trim().slice(0, 64)
    : '';
  const mappedRaw = taskType ? execution.taskTypes?.[taskType] : undefined;
  const mapped = typeof mappedRaw === 'string' && mappedRaw.trim() ? mappedRaw.trim() : '';
  const inherited = input.inheritExecution && typeof input.inheritExecution === 'object' ? input.inheritExecution : null;
  const isolatedParent = inherited?.sandboxProfile !== undefined;
  if (isolatedParent) normalizeExecutionProfile(inherited);
  const inheritedProfile = !isolatedParent && typeof inherited?.profile === 'string' && inherited.profile.trim()
    ? profileName(inherited.profile, 'inherited execution profile')
    : '';
  const hasValidInherited = Boolean(inheritedProfile && profiles[inheritedProfile]);
  const projectDefault = typeof execution.defaultProfile === 'string' && execution.defaultProfile.trim()
    ? execution.defaultProfile.trim()
    : '';
  const hasValidProjectDefault = Boolean(projectDefault && profiles[projectDefault]);
  const explicitProfile = input.executionProfile !== undefined && input.executionProfile !== null && input.executionProfile !== '';

  const siteDefault = useSiteDefault && !explicitProfile && !isolatedParent && !mapped && !inheritedProfile && !projectDefault
    ? siteDefaultSandboxProfile(env)
    : null;
  if (siteDefault) {
    return { profile: siteDefault, requestedProfile: siteDefault, profileFallback: false, taskType, driver: 'dsh', sandboxProfile: siteDefault };
  }

  const requested = explicitProfile
    ? profileName(input.executionProfile, 'executionProfile')
    : (isolatedParent ? profileName(inherited.profile, 'inherited execution profile')
      : (mapped
        || inheritedProfile
        || projectDefault
        || DEFAULT_EXECUTION_PROFILE));

  if (!profiles[requested]) {
    // Inheritance-by-target: a child of a sandboxed node may name the parent's
    // approved target even when the project has no profile record for it. The
    // root may have been seeded from the site default (METAINFER_DEFAULT_SANDBOX)
    // which is not in execution.profiles; without this the hierarchy can review
    // such a project but never create its children. Only the exact inherited
    // target is accepted here -- a different target still falls through to the
    // "cannot change target" check below.
    if (isolatedParent && requested === inherited.sandboxProfile && isSandboxProfile(requested)) {
      return {
        profile: requested,
        requestedProfile: requested,
        profileFallback: false,
        taskType,
        driver: 'dsh',
        sandboxProfile: requested,
      };
    }
    if (input.fallbackToDefault !== true || isolatedParent) {
      throw new LabError('bad_request', `unknown execution profile: ${requested}`, 400);
    }
    // A suggestion that names a profile this project does not define ("default"
    // and "auto" are the usual ones) must not discard the proposal that carried
    // it: selection metadata is not the experiment. Fall back across *valid*
    // configured tiers (valid taskType -> valid inherited -> valid project
    // default -> site default -> built-in default) so a deleted/stale name never
    // masks a valid lower tier or the site default.
    if (mapped && profiles[mapped]) {
      const fallback = normalizeExecutionProfile(profiles[mapped]);
      return { profile: mapped, requestedProfile: requested, profileFallback: true, taskType, ...fallback };
    }
    if (hasValidInherited) {
      const fallback = normalizeExecutionProfile(profiles[inheritedProfile]);
      return { profile: inheritedProfile, requestedProfile: requested, profileFallback: true, taskType, ...fallback };
    }
    if (hasValidProjectDefault) {
      const fallback = normalizeExecutionProfile(profiles[projectDefault]);
      return { profile: projectDefault, requestedProfile: requested, profileFallback: true, taskType, ...fallback };
    }
    const fallbackSite = useSiteDefault ? siteDefaultSandboxProfile(env) : null;
    if (fallbackSite) {
      return {
        profile: fallbackSite,
        requestedProfile: requested,
        profileFallback: true,
        taskType,
        driver: 'dsh',
        sandboxProfile: fallbackSite,
      };
    }
    const fallbackName = profiles[DEFAULT_EXECUTION_PROFILE]
      ? DEFAULT_EXECUTION_PROFILE
      : (Object.keys(profiles)[0] ?? DEFAULT_EXECUTION_PROFILE);
    const fallbackRaw = profiles[fallbackName] ?? DEFAULT_EXECUTION_PROFILES[DEFAULT_EXECUTION_PROFILE];
    const fallback = normalizeExecutionProfile(fallbackRaw);
    return {
      profile: fallbackName,
      requestedProfile: requested,
      profileFallback: true,
      taskType,
      ...fallback,
    };
  }
  const profile = normalizeExecutionProfile(profiles[requested]);
  if (isolatedParent && profile.sandboxProfile !== inherited.sandboxProfile) {
    throw new LabError('bad_request', 'sandbox inheritance cannot fall back to local execution or change target', 400);
  }
  return {
    profile: requested,
    requestedProfile: requested,
    profileFallback: false,
    taskType,
    ...profile,
  };
}

/** Whether this execution is the existing in-process DSH worker. */
export function isDshExecution(execution) {
  return !execution || execution.driver === 'dsh' || execution.driver === undefined;
}

/** Only immutable launch policy fields cross creation/edit/inheritance seams. */
export function executionSnapshot(execution) {
  return { profile: profileName(execution?.profile ?? DEFAULT_EXECUTION_PROFILE, 'execution profile'), ...normalizeExecutionProfile(execution) };
}

export function executionFingerprint(execution) {
  return createHash('sha256').update(JSON.stringify(executionSnapshot(execution))).digest('hex');
}
