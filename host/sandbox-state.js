/** Shared interpretation of physical ownership versus unresolved admission/results. */
import { isSandboxProfile } from './sandbox-targets.js';
import { reviewedRelease } from './sandbox-reconciliation.js';
export function sandboxProfileOf(node) {
  return node?.execution?.sandboxProfile ?? null;
}

function bindingOf(node) {
  return node?.sandbox?.backend === 'opensandbox' ? node.sandbox : null;
}

export function holdsResources(node) {
  if (node?.status === 'running') return true;
  const binding = bindingOf(node);
  if (binding) return binding.verifiedClean !== true;
  return false; // a logical admission/gate is not a physical allocation
}

function cleanPriorSandbox(node) {
  if (!node?.sandbox) return true;
  const binding = bindingOf(node);
  if (!binding || binding.profile !== sandboxProfileOf(node)) return false;
  if (binding.cancelRequested === true) return false;
  const currentAttempt = node.currentAttempt ?? 0;
  if (!Number.isInteger(binding.attempt) || binding.attempt > currentAttempt) return false;
  if (reviewedRelease(node)) return true;
  if (binding.verifiedClean !== true || !['released', 'noCapacity'].includes(binding.state)) return false;
  const operations = binding.operations ?? {};
  if (!operations || typeof operations !== 'object' || Array.isArray(operations)) return false;
  return Object.values(operations).every(op => op?.state === 'completed');
}

// Match an unused, committed reservation, not just a missing remote binding.
export function unusedSandboxPermit(node) {
  const a = node?.admission, r = node?.hostBudgetReservation;
  return node?.status === 'planned' && !node.lease && node.resourcesHeld === undefined && !node.hostBudgetGate
    && !node.dispatchHold && cleanPriorSandbox(node) && !node.termination && a?.broker === 'sandbox-admission'
    && a.projectId === node.projectId && a.nodeId === node.id && a.profile === sandboxProfileOf(node)
    && a.forAttempt === (node.currentAttempt ?? 0) + 1 && Boolean(a.leaseId) && Boolean(a.launchGeneration)
    && node.claim?.broker === a.broker && node.claim.leaseId === a.leaseId && Boolean(node.claim.decisionId)
    && r?.state === 'bound' && r.effectStarted === false && r.brokerId === a.broker && r.bound?.brokerId === a.broker
    && r.bound.leaseId === a.leaseId && r.bound.launchGeneration === a.launchGeneration
    && r.bound.attempt === undefined && r.bound.sessionId === undefined && r.forAttempt === a.forAttempt
    && r.baseAttempt === (node.currentAttempt ?? 0) && r.baseSessionId === (node.sessionId ?? null);
}

export function sandboxAdmissionBlock(node) {
  const binding = bindingOf(node);
  const profile = sandboxProfileOf(node);
  if (node?.execution && Object.hasOwn(node.execution, 'sandboxProfile') && !isSandboxProfile(node.execution.sandboxProfile)) return 'sandbox_target_invalid';
  if (profile === null && !binding && !node?.sandboxGate && node?.admission?.broker !== 'sandbox-admission') return null;
  if (binding && (profile === null || binding.profile !== profile)) return 'sandbox_identity_mismatch';
  if (profile !== null && node?.execution?.driver !== 'dsh') return 'sandbox_driver_mismatch';
  if (node?.sandboxGate) {
    const gate = node.sandboxGate;
    return gate.profile === profile && typeof gate.code === 'string' && gate.code.length > 0
      && Array.isArray(gate.blockers) && Number.isFinite(gate.at) && gate.retryable === false
      ? 'sandbox_gate:' + gate.code : 'sandbox_gate_invalid';
  }
  if (node?.dispatchHold?.reason === 'sandbox_held') return 'sandbox_held';
  if (binding?.cancelRequested === true) return 'sandbox_cancelling';
  // The newest completed release must never erase an older command Unknown.
  const operations = binding?.operations ?? {};
  if (!operations || typeof operations !== 'object' || Array.isArray(operations)) return 'sandbox_operation_unknown';
  if (binding && reviewedRelease(node)) return null;
  for (const operation of Object.values(operations)) {
    if (operation?.state !== 'completed') return operation?.state === 'intent' ? 'sandbox_operation_pending' : 'sandbox_operation_unknown';
  }
  if (binding && binding.verifiedClean !== true) return 'sandbox_cleanup_pending';
  const hasBindingForAdmission = Boolean(binding && (node.admission?.forAttempt === undefined || binding.attempt === undefined || binding.attempt >= node.admission.forAttempt));
  if (!hasBindingForAdmission && node?.admission?.broker === 'sandbox-admission') {
    // Only a positive, attempt- and lease-specific proof from this runtime
    // can release an unused permit. Missing bindings alone never suffice.
    const proof = node.hostBudgetCleanup;
    const noAcquire = (['failed', 'cancelled'].includes(node.status)
      || (proof?.rechecked === true && unusedSandboxPermit(node)))
      && proof?.verifiedClean === true && proof.phase === 'before-acquire'
      && proof.leaseId === node.admission.leaseId && Boolean(proof.leaseId)
      && proof.attempt === (node.currentAttempt ?? 0) && proof.sessionId === node.sessionId;
    if (!noAcquire) return 'sandbox_admission_pending';
  }
  return null;
}
