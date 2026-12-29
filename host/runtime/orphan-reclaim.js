/**
 * Strict ownership-verified cold cleanup for expired MetaInfer-managed local
 * device scopes / containers (C1).
 *
 * Unlike read-only `local-device-recovery.js`, this helper may stop a leftover
 * systemd scope or container ONLY when cryptographic/UUID ownership labels
 * match a terminal, expired node AND no active DSH job owns the session.
 * Callers MUST still run `inspectLocalDevice` afterwards to prove
 * `verifiedClean === true` before releasing any lease.
 */
import { deviceScopePattern } from '../dispatch/device-worker.js';
import { containerOwnershipLabels } from '../dispatch/local-container.js';
import { reportFault } from '../observability/faults.js';

const UUID_RE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const SAFE_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;

/** Pure ownership descriptor check; returns null unless every required identity is valid. */
export function ownedOrphanTargetOf(node) {
  if (!node || !['failed', 'cancelled', 'completed'].includes(node.status)) return null;
  if (node.remote || node.sandbox || node.sandboxGate || node.dispatchHold) return null;
  const lease = node.lease;
  if (!lease || lease.broker !== 'local-pool' || typeof lease.leaseId !== 'string' || !/^local-[0-9a-f]{8}$/.test(lease.leaseId)) {
    return null;
  }
  const projectId = node.projectId;
  const nodeId = node.id;
  const sessionId = node.sessionId;
  const attempt = node.currentAttempt;
  if (!SAFE_ID_RE.test(String(projectId ?? '')) || !SAFE_ID_RE.test(String(nodeId ?? ''))
    || !SAFE_ID_RE.test(String(sessionId ?? '')) || !Number.isSafeInteger(attempt) || attempt < 1) {
    return null;
  }
  const scopeId = typeof lease.deviceScopeId === 'string' && UUID_RE.test(lease.deviceScopeId)
    ? lease.deviceScopeId
    : null;
  return {
    projectId,
    nodeId,
    sessionId,
    attempt,
    leaseId: lease.leaseId,
    scopePattern: scopeId ? deviceScopePattern(scopeId) : null,
    containerLabels: containerOwnershipLabels({
      projectId,
      nodeId,
      attempt,
      sessionId,
      leaseId: lease.leaseId,
    }),
  };
}

async function runQuick(subprocess, argv, timeoutMs = 15_000) {
  if (typeof subprocess?.spawn !== 'function') return { exitCode: -1, stdout: '', stderr: '' };
  const signal = AbortSignal.timeout(timeoutMs);
  const handle = subprocess.spawn({
    argv,
    cwd: '/',
    signal,
    graceMs: 500,
    stdio: { stdin: 'ignore', stdout: { maxBytes: 8192 }, stderr: { maxBytes: 4096 } },
  });
  const done = await handle.done;
  const stdout = handle.collected?.stdout?.readFrom?.(0)?.text ?? '';
  const stderr = handle.collected?.stderr?.readFrom?.(0)?.text ?? '';
  return { exitCode: done?.exitCode ?? -1, stdout, stderr };
}

/**
 * Stop only exact owned MetaInfer systemd scopes and labeled containers for a
 * terminal node. Never kills arbitrary PIDs or external containers.
 */
export async function reclaimOwnedOrphanRuntime(ctx, node) {
  const target = ownedOrphanTargetOf(node);
  if (!target || process.platform !== 'linux') {
    return { attempted: false, stoppedScopes: [], stoppedContainers: [] };
  }
  const jobs = ctx?.get?.('jobs');
  if (jobs?.list?.(target.sessionId)?.some((job) => job.owner === target.sessionId && ['running', 'stopping'].includes(job.status))) {
    return { attempted: false, stoppedScopes: [], stoppedContainers: [], skipped: 'active_job' };
  }
  const subprocess = ctx?.subprocess;
  if (typeof subprocess?.spawn !== 'function') {
    return { attempted: false, stoppedScopes: [], stoppedContainers: [] };
  }

  const stoppedScopes = [];
  const stoppedContainers = [];

  // 1) Stop exact UUID-scoped systemd units (`metainfer-<uuid>-*.scope`).
  if (target.scopePattern) {
    try {
      const list = await runQuick(subprocess, [
        '/usr/bin/systemctl', '--system', 'list-units', '--all', '--plain', '--full', '--no-pager', '--no-legend', target.scopePattern,
      ]);
      if (list.exitCode === 0) {
        const units = list.stdout
          .split('\n')
          .map((line) => line.trim().split(/\s+/)[0])
          .filter((unit) => unit && /^metainfer-[a-f0-9-]+\.scope$/.test(unit));
        for (const unit of units) {
          const stopRes = await runQuick(subprocess, ['/usr/bin/systemctl', '--no-ask-password', 'stop', unit]);
          await runQuick(subprocess, ['/usr/bin/systemctl', '--no-ask-password', 'reset-failed', unit]).catch(() => {});
          if (stopRes.exitCode === 0) stoppedScopes.push(unit);
        }
      }
    } catch (fault) {
      reportFault('runtime.orphan-reclaim:scope', fault, { nodeId: target.nodeId, leaseId: target.leaseId });
    }
  }

  // 2) Remove ONLY containers carrying all 6 exact MetaInfer ownership labels
  // (skipped for native non-container executions to avoid wasted docker/podman spawns).
  const checkContainers = !node.execution || node.execution.runner === 'container';
  if (checkContainers) {
    const preferredRuntime = node.execution?.containerRuntime === 'podman' ? 'podman' : 'docker';
    const bins = preferredRuntime === 'podman'
      ? ['/usr/bin/podman', '/usr/bin/docker']
      : ['/usr/bin/docker', '/usr/bin/podman'];
    const labelFilters = target.containerLabels.flatMap((label) => ['--filter', `label=${label}`]);
    for (const bin of bins) {
      try {
        const ps = await runQuick(subprocess, [bin, 'ps', '-aq', ...labelFilters]);
        if (ps.exitCode !== 0) continue;
        const ids = ps.stdout
          .split('\n')
          .map((id) => id.trim())
          .filter((id) => /^[a-f0-9]{12,64}$/i.test(id));
        for (const id of ids) {
          const rm = await runQuick(subprocess, [bin, 'rm', '-f', id]);
          if (rm.exitCode === 0) stoppedContainers.push(`${bin.split('/').pop()}:${id}`);
        }
        break;
      } catch (fault) {
        reportFault('runtime.orphan-reclaim:container', fault, { bin, nodeId: target.nodeId });
      }
    }
  }

  return {
    attempted: true,
    stoppedScopes,
    stoppedContainers,
    target: { leaseId: target.leaseId, scopePattern: target.scopePattern },
  };
}
