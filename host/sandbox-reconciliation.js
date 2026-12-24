/** Operator review is scoped to resources, never to a command's outcome. */
import { isDeepStrictEqual } from 'node:util';
import { canonicalJson, getSandboxTarget, isSandboxProfile, sha256 } from './sandbox-targets.js';

const uuid = s => typeof s === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(s);
const hash = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const text = s => typeof s === 'string' && s.length > 0;
const digest = value => sha256(canonicalJson(value));

// A released flag alone, a historical admission decision, or elapsed time is
// never proof. Require the Host's validated release RPC *after* the unknowns.
function releaseEvidence(node) {
  const b = node?.sandbox, last = node?.attempts?.at(-1);
  if (!b || !['failed','cancelled'].includes(node.status) || node.execution?.driver !== 'dsh'
    || b.backend !== 'opensandbox' || b.state !== 'released' || b.verifiedClean !== true || b.cancelRequested !== false
    || !isSandboxProfile(b.profile) || b.profile !== node.execution.sandboxProfile || !uuid(b.bindingId)
    || !text(b.projectId) || b.projectId !== node.projectId || !text(b.nodeId) || b.nodeId !== node.id
    || !Number.isSafeInteger(b.attempt) || b.attempt < 1 || b.attempt !== node.currentAttempt
    || !text(b.sessionId) || b.sessionId !== node.sessionId || last?.sessionId !== b.sessionId
    || (last.attempt ?? last.index) !== b.attempt || last.status !== node.status || !Number.isSafeInteger(last.endedAt)
    || !uuid(b.providerId) || !hash(b.containerId) || !text(b.managedId)
    || !b.operations || typeof b.operations !== 'object' || Array.isArray(b.operations)) return null;
  const t = getSandboxTarget(b.profile);
  if (b.targetIdentity !== t.targetIdentity || !Array.isArray(b.renders) || !Array.isArray(b.bdfs)
    || b.gpuCount !== b.renders.length || b.gpuCount !== b.bdfs.length || new Set(b.renders).size !== b.gpuCount
    || !b.renders.every((render, i) => t.devices.some(d => d.render === render && d.bdf === b.bdfs[i]))) return null;
  const ops = Object.entries(b.operations);
  if (ops.length > 512) return null;
  const unknown = [];
  let acquire, release;
  for (const [id, op] of ops) {
    if (!uuid(id) || op?.operationId !== id || !hash(op.requestHash)
      || !['projectId','nodeId','attempt','sessionId','bindingId','profile','targetIdentity'].every(k => op[k] === b[k])
      || !Number.isSafeInteger(op.createdAt) || !Number.isSafeInteger(op.finishedAt) || op.finishedAt < op.createdAt) return null;
    if (op.state === 'unknown' && ['exec','collect','status','read','write'].includes(op.action)) unknown.push(id);
    else if (op.state !== 'completed') return null;
    if (op.action === 'acquire') { if (acquire || op.result?.ok !== true) return null; acquire = op; }
    if (op.action === 'release') { if (release || op.result?.ok !== true) return null; release = op; }
  }
  if (!unknown.length || !acquire || !release || ops.some(([, op]) => op !== release && op.finishedAt > release.createdAt)
    || unknown.some(id => b.operations[id].createdAt < acquire.finishedAt)
    || release.requestHash !== digest({ action:'release', bindingId:b.bindingId, operationId:release.operationId, profile:b.profile })) return null;
  return { schemaVersion:1, kind:'sandbox-resource-release', profile:b.profile, targetIdentity:b.targetIdentity,
    projectId:b.projectId, nodeId:b.nodeId, attempt:b.attempt, sessionId:b.sessionId, bindingId:b.bindingId,
    releaseId:release.operationId, unknown:unknown.sort(), bindingSha256:digest(b) };
}

// Generated for review, never written to the operator directory by the Host.
export function cleanupCandidate(node) {
  const evidence = releaseEvidence(node);
  if (!evidence || node.lease || node.hostBudgetGate || node.sandboxCleanupReview) return null;
  const { admission:a, hostBudgetReservation:r, claim:c, dispatchHold:h, sandboxGate:g } = node;
  if (h && (h.by !== 'sandbox-runtime' || h.reason !== 'sandbox_held' || h.code !== 'CLEANUP_UNRESOLVED')) return null;
  if (g && (g.code !== 'sandbox_restart_held' || g.profile !== evidence.profile)) return null;
  // Old terminal attempts may have no logical owners at all. Partial or
  // contradictory ownership is not an invitation to manufacture a permit.
  if (a || r || c) {
    if (a?.broker !== 'sandbox-admission' || a.projectId !== node.projectId || a.nodeId !== node.id
      || a.profile !== evidence.profile || a.forAttempt !== evidence.attempt || !text(a.leaseId) || !text(a.launchGeneration)
      || c?.leaseId !== a.leaseId || c.broker !== a.broker || !text(c.decisionId)
      || r?.brokerId !== a.broker || !text(r.reservationId) || r.projectId !== node.projectId || r.nodeId !== node.id
      || r.executionFingerprint !== a.executionFingerprint || r.forAttempt !== a.forAttempt || r.effectStarted !== true
      || r.bound?.leaseId !== a.leaseId || r.bound.brokerId !== a.broker || r.bound.launchGeneration !== a.launchGeneration
      || r.bound.attempt !== evidence.attempt || r.bound.sessionId !== evidence.sessionId) return null;
  }
  return { ...evidence, proofSha256:digest({ evidence, admission:a, claim:c, reservation:r }) };
}

/** A committed review survives permit removal; a changed ledger invalidates it.
 * Only used for resource accounting on terminal attempts, never for execution. */
export function reviewedRelease(node) {
  const review = node?.sandboxCleanupReview;
  if (!review || !hash(review.proofSha256)) return false;
  const { proofSha256, ...record } = review;
  const evidence = releaseEvidence(node);
  if (!evidence || !isDeepStrictEqual(record, evidence)) return false;
  if (node.admission || node.claim) {
    const candidate = cleanupCandidate({ ...node, sandboxCleanupReview:undefined });
    return candidate?.proofSha256 === proofSha256;
  }
  return true;
}

export function operationsUnresolved(node) {
  const ops = node?.sandbox?.operations;
  if (ops === undefined) return false;
  if (!ops || typeof ops !== 'object' || Array.isArray(ops)) return true;
  return Object.values(ops).some(op => op?.state !== 'completed') && !reviewedRelease(node);
}
