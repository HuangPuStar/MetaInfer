import { reportFault } from '../observability/faults.js';
/**
 * One dispatch round, shared by the long-running DeterministicStrategy and by
 * the synchronous `dispatchOnce` fast path.
 *
 * A round is pure orchestration over three injected seams: the candidate list
 * (already ordered), a broker per request, and `submit` (the safety envelope).
 * Keeping the loop here means the fast path and the event-driven strategy cannot
 * diverge in lease handling or backfill behaviour.
 */

/**
 * @param {object} deps
 * @param {string} deps.projectId
 * @param {Array<object>} deps.candidates ordered runnable nodes
 * @param {(projectId: string, node: object) => object} deps.requestFor
 * @param {(request: object) => object|undefined} deps.brokerFor
 * @param {(broker: object, request: object) => Promise<object>} [deps.acquire] Host admission, if wired
 * @param {(decision: object) => Promise<{ok: boolean, code?: string}>} deps.submit
 * @param {number} [deps.maxStarts]
 * @param {() => boolean} [deps.shouldStop]
 * @param {Map<string, object>} [deps.lastOutcome]
 * @param {(node: object, ordinal: number) => string} [deps.reasonFor]
 */
export async function dispatchRound({
  projectId,
  candidates,
  requestFor,
  brokerFor,
  acquire = (broker, request) => broker.acquire(request),
  submit,
  maxStarts = 32,
  shouldStop = () => false,
  lastOutcome = null,
  reasonFor = defaultReasonFor,
}) {
  let started = 0;
  const startedNodeIds = [];
  const skipped = [];
  // Highest-ranked candidate that a capacity gate refused in this round. A
  // lower-ranked node must never take the slot that frees up a moment later
  // inside the same round: that is how a p0 join starves behind p2 experiment
  // nodes forever (wave31 m2: p0 waited 17 minutes while p2 nodes started).
  let capacityHeld = null;
  for (const node of candidates) {
    if (started >= maxStarts) break;
    if (shouldStop()) break;
    let request;
    try { request = requestFor(projectId, node); }
    catch (error) {
      if (error.code === 'auto_stopped') break;
      skipped.push({ nodeId: node.id, status: 'denied', code: error.code ?? 'invalid_request', message: error.message });
      continue;
    }
    const broker = brokerFor(request);
    if (!broker) {
      skipped.push({ nodeId: node.id, status: 'no_broker' });
      continue;
    }
    let result;
    try {
      result = await acquire(broker, request);
    } catch (error) {
      const outcome = { status: 'error', message: String(error?.message ?? error) };
      lastOutcome?.set(node.id, outcome);
      skipped.push({ nodeId: node.id, ...outcome });
      continue;
    }
    lastOutcome?.set(node.id, { status: result.status, reason: result.reason ?? null, startAt: result.startAt ?? null });
    if (result.status !== 'granted') {
      // A running-slot cap is a global statement: if it is reached, no other
      // candidate can start right now. Continuing the round only lets a
      // lower-ranked node consume a slot that frees *between* two attempts,
      // which is exactly how a p0 join starves behind p2 experiments (wave31).
      // Stop here; the next round sees the free slot and starts the head.
      if (result.status === 'queued' && (result.code === 'HOST_SLOTS' || /maxRunningNodes=\d+ reached/.test(String(result.reason ?? '')))) {
        skipped.push({ nodeId: node.id, status: result.status, reason: result.reason ?? null, position: result.position ?? null });
        capacityHeld = capacityHeld ?? node;
        break;
      }
      // A timed wait is not eligible for this round's second chance.
      if (!capacityHeld && result.status === 'queued' && result.retryAfter == null) capacityHeld = node;
      skipped.push({ nodeId: node.id, status: result.status, reason: result.reason ?? null, position: result.position ?? null });
      continue;
    }
    const decision = await submit({
      kind: 'start',
      nodeId: node.id,
      lease: result.lease,
      basis: Number.isSafeInteger(result.basis) ? result.basis : node.rev ?? 0,
      reason: reasonFor(node, started + 1),
      idempotencyKey: `start:${request.requestId}`,
    });
    if (decision.startOutcome && decision.startOutcome.status !== 'started') {
      skipped.push({ nodeId: node.id, status: decision.startOutcome.status, reason: decision.startOutcome.code ?? decision.code });
    } else if (decision.ok) {
      started += 1;
      startedNodeIds.push(node.id);
    } else {
      skipped.push({ nodeId: node.id, status: 'rejected', code: decision.code ?? null, message: decision.message ?? null });
    }
  }
  // Second chance for the held-back head: by the time the loop reached the
  // lower-ranked candidates the slot may have been released, so one of them
  // consumed it. Re-acquiring here keeps dispatch ordered without giving up
  // backfill for slots that were free all along.
  if (capacityHeld && started > 0 && started < maxStarts && !startedNodeIds.includes(capacityHeld.id)) {
    let request;
    try { request = requestFor(projectId, capacityHeld); }
    catch (fault) { reportFault('dispatch/round.dispatchRound:106', fault); return { started, startedNodeIds, skipped }; }
    const broker = brokerFor(request);
    if (broker) {
      let retry = null;
      try {
        retry = await acquire(broker, request);
      } catch (error) {
        retry = { status: 'error', message: String(error?.message ?? error) };
      }
      lastOutcome?.set(capacityHeld.id, { status: retry?.status ?? 'error', reason: retry?.reason ?? null, startAt: retry?.startAt ?? null });
      if (retry?.status === 'granted') {
        const decision = await submit({
          kind: 'start',
          nodeId: capacityHeld.id,
          lease: retry.lease,
          basis: Number.isSafeInteger(retry.basis) ? retry.basis : capacityHeld.rev ?? 0,
          reason: reasonFor(capacityHeld, started + 1),
          idempotencyKey: `start:${request.requestId}`,
        });
        if (decision.startOutcome && decision.startOutcome.status !== 'started') {
          skipped.push({ nodeId: capacityHeld.id, status: decision.startOutcome.status, reason: decision.startOutcome.code ?? decision.code });
        } else if (decision.ok) {
          started += 1;
          startedNodeIds.push(capacityHeld.id);
        } else {
          skipped.push({ nodeId: capacityHeld.id, status: 'rejected', code: decision.code ?? null, message: decision.message ?? null });
        }
      }
    }
  }
  return { started, startedNodeIds, skipped };
}

/** Default explanation written into `dispatch/started`'s cause chain. */
export function defaultReasonFor(node, ordinal) {
  return `deterministic: class=${node.priority?.class ?? 'p2'} rank=${ordinal}`;
}
