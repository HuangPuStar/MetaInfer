/** One admission request for manual, retry and deterministic dispatch. */
import { LabError } from '../git-engine.js';
import { validateExecutionDemand } from '../execution.js';
import { clusterDeviceMap } from './device-policy.js';
import { defaultRequestFor } from './deterministic-strategy.js';

export function isAutoGenerationCurrent(project, generation) {
  return generation == null || (project?.mode === 'auto' && project.autoState?.status !== 'off'
    && project.autoState?.status !== 'paused' && (project.autoState?.startedAt ?? 0) === generation);
}

export function requestForProject(project, node, cluster, { autoGeneration } = {}) {
  if (!project || !node || node.projectId !== project.id) throw new LabError('node_not_found', 'Unknown project/node scope.', 404);
  if (!isAutoGenerationCurrent(project, autoGeneration)) throw new LabError('auto_stopped', 'This auto run is no longer active.', 409);
  const config = project.config ?? {};
  validateExecutionDemand(config, node);
  const req = defaultRequestFor(project.id, node);
  const mode = config.executionMode ?? (req.sandboxProfile ? 'opensandbox' : cluster?.enabled || req.machines > 1 ? 'cluster' : 'local');
  req.walltimeMs ??= (config.nodeTimeoutMinutes ?? 60) * 60000;
  if (autoGeneration != null) req.autoGeneration = autoGeneration;
  req.executionMode = mode;
  if (config.devicePolicy) req.devicePolicy = structuredClone(config.devicePolicy);
  // The coordinator grants GPUs, not CPU tickets. CPU requests still go
  // through this project's shared Host budget; no zero-GPU cluster calls.
  req.brokerId = mode === 'opensandbox' ? 'sandbox-admission'
    : mode === 'cluster' && req.amount > 0 ? 'cluster' : 'local-pool';
  if (req.brokerId !== 'cluster') {
    req.placement = 'local';
    return req;
  }
  if (!cluster?.enabled) throw new LabError('cluster_unavailable', 'Cluster is not enabled. Local GPU fallback is disabled.', 409);
  const status = cluster.getStatus?.() ?? {};
  const placement = cluster.placementMode ?? status.fleet?.placementMode ?? 'local';
  const fleet = req.machines > 1 || node.placement === 'fleet' || placement === 'fleet'
    || (placement === 'auto' && !status.devices?.length);
  if (fleet && !(cluster.fleetEnabled ?? status.fleet?.enabled)) throw new LabError('fleet_unavailable', 'This request requires an enabled remote GPU fleet.', 409);
  if (fleet && node.execution?.driver && node.execution.driver !== 'dsh') throw new LabError('unsupported', 'Fleet nodes require the DSH driver.', 409);
  if (!fleet && config.executionMode === 'cluster' && Array.isArray(status.devices) && !status.devices.length) {
    throw new LabError('cluster_inventory_empty', 'No local GPUs registered with Cluster. Register devices or configure Fleet before starting.', 409);
  }
  if (req.devicePolicy) {
    if (fleet) throw new LabError('device_policy_unsupported', 'Pinned devices require local Cluster placement.', 409);
    if (!status.deviceSelection) throw new LabError('device_policy_unsupported', 'This coordinator has not advertised physical device selection.', 409);
    req.deviceMap = clusterDeviceMap(status, req.devicePolicy);
    if (req.deviceMap.length < req.amount) throw new LabError('device_unavailable', 'Requested physical cards are not registered on this machine.',409);
    req.allowedDeviceIds = req.deviceMap.map(row=>row.id);
  }
  req.placement = fleet ? 'fleet' : 'local';
  req.constraints = fleet ? config.placementPolicy?.spec ?? req.constraints : null;
  req.coordinatorPriority = config.clusterPriority ?? 0;
  return req;
}
