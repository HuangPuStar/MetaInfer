/**
 * Provider-neutral execution profile selection and driver registry.
 *
 * A profile names a local execution runtime and its defaults:
 *   dsh            — DSH local worker (existing behavior)
 *   codex          — official local Codex SDK
 * Future profiles can add Claude, ACP, etc. without changing node semantics.
 */
import { LabError } from './git-engine.js';
import { runCodexExecution } from './execution-codex.js';
import { createHash } from 'node:crypto';
import { isSandboxProfile } from './sandbox-targets.js';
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
  } catch { return null; }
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
  if (model.length > 256) throw new LabError('bad_request', 'execution model is too long', 400);
  if (codexPath.length > 4096) throw new LabError('bad_request', 'execution codexPath is too long', 400);
  if (reasoningEffort.length > 64) throw new LabError('bad_request', 'execution reasoningEffort is too long', 400);
  if (Object.hasOwn(raw, 'sandboxMode') && raw.sandboxMode !== undefined) {
    if (driver !== 'codex' || !CODEX_SANDBOX_MODES.has(sandboxMode)) {
      throw new LabError('bad_request', 'sandboxMode must be read-only, workspace-write, or danger-full-access for codex driver', 400);
    }
  }
  return {
    driver,
    ...(Object.hasOwn(raw, 'sandboxProfile') ? { sandboxProfile: raw.sandboxProfile } : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(codexPath ? { codexPath } : {}),
    ...(sandboxMode ? { sandboxMode } : {}),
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

  const siteDefault = !explicitProfile && !isolatedParent && !mapped && !inheritedProfile && !projectDefault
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
    const fallbackSite = siteDefaultSandboxProfile(env);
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
