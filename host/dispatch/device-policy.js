/** Device identifiers here are physical Linux ordinals, never container ordinals
 * or positions in a filtered discovery array. Null means the old unrestricted behavior. */
import { isDeepStrictEqual } from 'node:util';
import { LabError } from '../git-engine.js';

function invalid(message) { throw new LabError('device_policy_invalid', message, 400); }
export function normalizeDevicePolicy(raw) {
  if (raw == null) return null;
  const fields = ['allowedPhysicalDevices', 'physicalDevices'];
  if (typeof raw !== 'object' || Array.isArray(raw) || !Object.keys(raw).length || Object.keys(raw).some(k => !fields.includes(k))) {
    invalid('Expected allowedPhysicalDevices and/or physicalDevices. Use null to clear device policy.');
  }
  const policy = {};
  for (const key of fields) {
    if (!Object.hasOwn(raw, key)) continue;
    const ids = raw[key];
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 64 || new Set(ids).size !== ids.length
        || [...ids].some(id => !Number.isSafeInteger(id) || id < 0 || id > 1023)) {
      invalid(`${key} requires 1–64 distinct physical card numbers (0–1023).`);
    }
    policy[key] = [...ids].sort((a,b) => a-b);
  }
  if (policy.physicalDevices && policy.allowedPhysicalDevices && policy.physicalDevices.some(id => !policy.allowedPhysicalDevices.includes(id))) {
    invalid('Pinned cards must be a subset of the project allowlist.');
  }
  return policy;
}
export function candidates(policy) { return policy?.physicalDevices ?? policy?.allowedPhysicalDevices ?? []; }
export function validatePolicyDemand(config, node) {
  const p = normalizeDevicePolicy(config?.devicePolicy);
  if (!p) return;
  const gpu = node.needs?.gpu ?? 0;
  const requestedGpu = node.requestedGpu ?? 0;
  const effectiveGpu = Math.max(gpu, requestedGpu);
  if (!config.executionMode) invalid('Choose an execution mode in a new project before setting physical cards.');
  if (node.execution?.driver !== 'dsh') invalid('Device-restricted workers require the DSH driver.');
  if (node.needs?.machines > 1) invalid('Physical card numbers require a single machine.');
  if (effectiveGpu > 0 && p.physicalDevices && effectiveGpu !== p.physicalDevices.length) invalid('GPU demand must match the number of pinned cards.');
  if (effectiveGpu > candidates(p).length) invalid('GPU demand exceeds the physical allowlist.');
}
export function selectionMatches(policy, assigned, count) {
  if (!policy || !Array.isArray(assigned) || assigned.length !== count || new Set(assigned).size !== count) return false;
  const permitted = candidates(policy);
  return (!count || !policy.physicalDevices || count === permitted.length) && assigned.every(id => permitted.includes(id));
}
export function checkLeaseSelection(config, node, lease) {
  const p = config?.devicePolicy ?? null;
  if (!isDeepStrictEqual(p, lease?.devicePolicy ?? null)) return false;
  if (!p) return true;
  if (lease.broker === 'sandbox-admission') return config.executionMode === 'opensandbox';
  return selectionMatches(p, lease.physicalDevices, node.needs?.gpu ?? 0);
}

/** Resolve a filtered coordinator inventory by identity, not by array position.
 * Unknown or ambiguous identities cannot be sent to the broker. */
export function clusterDeviceMap(status, policy) {
  const prefix = `${status.machineId}:`;
  const allowed = candidates(policy), result = [];
  for (const dev of status.devices ?? []) {
    if (typeof dev.id !== 'string' || !dev.id.startsWith(prefix)) continue;
    const local = dev.id.slice(prefix.length);
    const explicit = /^(?:gpu)?(0|[1-9][0-9]*)$/.exec(local)?.[1];
    const id = dev.physicalIndex ?? (explicit != null ? Number(explicit) : undefined);
    if (!allowed.includes(id)) continue;
    if (explicit != null && Number(explicit) !== id) invalid('Conflicting coordinator device identifiers.');
    if (result.some(row => row.index === id || row.id === dev.id)) invalid('Ambiguous cluster inventory.');
    result.push({ index:id, id:dev.id });
  }
  return result;
}
