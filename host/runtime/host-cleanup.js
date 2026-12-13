/** Shared physical proof for Host worker exit and the retrying cleanup sweep. */
import { cleanupNodeRuntime } from './reaper.js';
import { lifecycleFault } from './attempt-lifecycle.js';

export async function verifyHostCleanup({ ctx, hostAdmission, node, lease, owner, previous, remoteStarted = true }) {
  const denied = (code, message) => ({ ...previous, at: Date.now(), verifiedClean: false, code, leftover: [message] });
  try {
    owner();
    const device = await hostAdmission.drainDevice?.(node.sessionId);
    owner();
    if ((lease?.devicePolicy || device !== undefined) && device?.verifiedClean !== true) {
      return denied('DEVICE_DRAIN_PENDING', 'Physical device worker has not confirmed exit.');
    }
    const proof = await cleanupNodeRuntime(ctx, node, previous);
    owner();
    if (!proof.verifiedClean) return proof;
    // A local SSH process dying does not mean that a remote GPU has stopped.
    if (remoteStarted && (lease?.placement === 'fleet' || node.remote?.mode === 'fleet')) {
      if (!lease?.leaseId || (node.remote?.leaseId && node.remote.leaseId !== lease.leaseId)) {
        return denied('REMOTE_SCOPE_UNKNOWN', 'Remote lease identity is ambiguous.');
      }
      if (!node.remote && ['failed', 'cancelled'].includes(node.status) && typeof hostAdmission?.confirmRemoteCleanup !== 'function') {
        proof.remoteLeaseId = lease.leaseId;
        return proof;
      }
      const remote = await hostAdmission.confirmRemoteCleanup?.(node.projectId, node.id, structuredClone(lease));
      owner();
      if (remote?.verifiedClean !== true || remote.leaseId !== lease.leaseId) {
        return denied('REMOTE_RELEASE_PENDING', 'Remote cleanup has not been proved for this lease.');
      }
      proof.remoteLeaseId = lease.leaseId;
    }
    return proof;
  } catch (error) {
    lifecycleFault('verify-host-cleanup', error, node);
    return denied('HOST_CLEANUP_PENDING', 'Host cleanup verification failed.');
  }
}
