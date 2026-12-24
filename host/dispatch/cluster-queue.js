import { reportFault } from '../observability/faults.js';
/**
 * Only a successful, explicit `queued` reply enters this lane. An unbound
 * external-pending reservation by itself is NOT a ticket (transport errors,
 * older Hosts, and the 503 recovery protocol have different proof rules).
 * Poll the original coordinator; never issue another acquire for a ticket.
 */
import { isDeepStrictEqual as equal } from 'node:util';
import { isRunnableNode } from '../kernel/runnable.js';
import { isAutoGenerationCurrent } from './project-request.js';

const held = reason => ({ status: 'contested', held: true, released: false, reason, retryable: false });
const copy = structuredClone;

export function createClusterQueue({ raw, budget, readNode, readProject, onQueued, clock, blocked, links, sameOrigin }) {
  const waiting = new Map(); // reservationId -> positive queue receipt; never inferred on cold boot
  function lookup(scope) {
    const item = waiting.get(scope?.reservationId);
    return item && ['requestId', 'projectId', 'nodeId'].every(k => item.token[k] === scope[k]) ? item : null;
  }
  function queuedFor(scope) {
    const item = lookup(scope);
    return item ? { autoGeneration: item.req.autoGeneration ?? null, cancelled: item.cancelled } : null;
  }
  function owner(item) {
    const { token, lease } = item;
    const node = readNode(token.projectId, token.nodeId);
    const res = node?.hostBudgetReservation;
    if (!res || !['planned', 'cancelled'].includes(node.status) || node.projectId !== token.projectId
      || node.id !== token.nodeId || blocked(node) || node.hostBudgetGate || node.lease
      || (node.currentAttempt ?? 0) !== token.baseAttempt || (node.sessionId ?? null) !== token.baseSessionId
      || res.brokerId !== 'cluster' || res.effectStarted !== true
      || !Object.keys(token).every(k => equal(token[k], res[k]))) return null;
    if (res.state === 'external-pending' && res.bound === null) return node;
    // Cancellation may have won while the exact grant was being bound. Never
    // take over a lease that a started/claimed worker may already be using.
    if (item.bound && res.state === 'bound' && res.bound?.brokerId === 'cluster'
      && res.bound.leaseId === lease?.leaseId && res.bound.attempt === undefined
      && res.bound.sessionId === undefined) return node;
    return null;
  }
  function stopped(item, node) {
    return item.cancelled || node.status === 'cancelled'
      || (item.req.autoGeneration != null && readProject
        && !isAutoGenerationCurrent(readProject(item.token.projectId), item.req.autoGeneration));
  }
  function pinned(item) {
    return item.origin?.managerId && sameOrigin(item.origin, raw.currentOrigin?.());
  }
  function sameRequest(a, b) {
    return ['requestId', 'projectId', 'nodeId', 'resources', 'amount', 'machines', 'shapes', 'placement',
      'constraints', 'walltimeMs', 'autoGeneration', 'devicePolicy', 'deviceMap', 'allowedDeviceIds'].every(k => equal(a?.[k] ?? null, b?.[k] ?? null));
  }
  async function remember(req, token, origin, answer) {
    const item = { req: copy(req), token: copy(token), origin: copy(origin), ticket: answer.queueTicket ?? null,
      cancelled: false, busy: true, released: false, bound: false, lease: null };
    waiting.set(token.reservationId, item);
    try {
      if (item.ticket && origin?.coordinatorId && budget.recordQueue) {
        const ack = await budget.recordQueue(token, { ticket:item.ticket, origin:item.origin, req:item.req });
        if (!ack?.ok) reportFault('cluster.ticket.persist',{code:ack?.code},token);
      }
      // The public wait row is for display/control; never use it as authority
      // to launch or release a remote request.
      await onQueued?.({ req: copy(req), token: copy(token), answer: copy(answer) });
    } catch (fault) { reportFault('dispatch/cluster-queue.remember:61', fault); /* A lost display write must not lose the actual ticket. */ }
    finally { item.busy = false; }
    const node = owner(item);
    if (node && stopped(item, node)) await cancelQueued(token);
  }
  // A saved receipt allows a poll, never a launch by itself. Re-establish
  // manager identity only for the same endpoint, coordinator, machine, holder,
  // node and reservation; poll() must still prove the exact ticket remotely.
  async function restore(record) {
    if (queuedFor(record) || record?.state !== 'external-pending' || record.bound !== null) return false;
    const receipt = record.queueReceipt;
    if (!receipt || typeof receipt.ticket !== 'string' || !receipt.ticket || !receipt.req || !receipt.origin?.coordinatorId) return false;
    const origin = raw.currentOrigin?.();
    if (!origin?.enabled || !origin.managerId || !['coordinatorId','coordinatorUrl','clusterId','instanceId','machineId']
      .every(k => origin[k] && origin[k] === receipt.origin[k])) return false;
    if (!['projectId','nodeId','requestId'].every(k => receipt.req[k] === record[k])) return false;
    const recovered = await budget.adopt(record);
    if (!recovered.ok || !recovered.token || queuedFor(record)) return false;
    const item = { token:recovered.token, req:copy(receipt.req), origin, ticket:receipt.ticket,
      cancelled:false, busy:false, released:false, bound:false, lease:null };
    if (!owner(item) || !raw.restoreTicket?.(item)) return false;
    waiting.set(record.reservationId,item);
    return true;
  }
  async function settle(item, scope) {
    const { token } = item;
    if (!item.released) {
      const result = item.lease ? await raw.release(item.lease.leaseId, {
        queuedOwner: { origin: item.origin, lease: item.lease },
      }) : await raw.cancelQueued?.(scope);
      if (result?.released !== true) return held('CLUSTER_CANCEL_UNCONFIRMED');
      item.released = true; // retry a stale *local* CAS without another release
    }
    const node = owner(item);
    if (!node || !pinned(item)) return held('CLUSTER_QUEUE_OWNER_CHANGED');
    const result = await budget.release(token, {
      ...(item.lease ? { kind: 'verified-clean', verifiedClean: true } : { kind: 'no-effect', noEffectConfirmed: true }),
      reason: item.lease ? 'CLUSTER_UNSTARTED_GRANT_RELEASED' : 'CLUSTER_TICKET_CANCELLED',
      attempt: node.currentAttempt ?? 0, sessionId: node.sessionId });
    if (result?.released !== true) return held('CLUSTER_QUOTA_RELEASE_UNCONFIRMED');
    waiting.delete(token.reservationId);
    return { status: 'cancelled', released: true };
  }
  async function poll(item, req) {
    if (!item || item.busy) return held('CLUSTER_QUEUE_UNAVAILABLE');
    item.busy = true;
    const { token, origin } = item;
    const scope = { projectId: token.projectId, nodeId: token.nodeId, requestId: token.requestId,
      origin, req: item.req, queued: true, queueTicket: item.ticket };
    try {
      let node = owner(item);
      if (!node || !pinned(item)) return held('CLUSTER_QUEUE_OWNER_CHANGED');
      if (stopped(item, node)) item.cancelled = true;
      if (!item.cancelled && (!isRunnableNode(node, clock()) || !sameRequest(item.req, req))) {
        return held('CLUSTER_QUEUE_REQUEST_CHANGED');
      }
      if (item.cancelled && (item.released || item.lease)) return await settle(item, scope);
      const verdict = await raw.reconcilePendingRequest(scope);
      node = owner(item);
      if (!node || !pinned(item)) return held('CLUSTER_QUEUE_OWNER_CHANGED');
      if (stopped(item, node)) item.cancelled = true;
      if (verdict?.status === 'queued') {
        if (item.cancelled) return await settle(item, scope);
        return { status: 'queued', hostBudgetHeld: true, position: verdict.position, queueDepth: verdict.queueDepth };
      }
      // A lost cancellation ACK can be retried with the same ticket. The
      // coordinator requires a matching receipt; absence alone never frees quota.
      if (verdict?.status === 'absent' && item.cancelled && item.ticket) return await settle(item, scope);
      const lease = verdict?.lease;
      if (verdict?.status !== 'granted' || lease?.broker !== 'cluster' || !lease.leaseId
        || lease.projectId !== token.projectId || lease.nodeId !== token.nodeId || lease.requestId !== token.requestId
        || lease.holderId !== origin.instanceId || (lease.queueTicket ?? null) !== item.ticket
        || links.has(lease.leaseId) || (item.lease && item.lease.leaseId !== lease.leaseId)) {
        return held('CLUSTER_QUEUE_UNCONFIRMED');
      }
      item.lease = copy(lease);
      if (item.cancelled) return await settle(item, scope);
      if (!isRunnableNode(node, clock()) || lease.expiresAt <= clock() || (lease.hardEndAt != null && lease.hardEndAt <= clock())) {
        return held('CLUSTER_QUEUE_NOT_LIVE');
      }
      const bound = await budget.bind(token, { brokerId: 'cluster', leaseId: lease.leaseId,
        ...(lease.launchGeneration ? { launchGeneration: lease.launchGeneration } : {}) });
      if (bound?.ok !== true) return held('CLUSTER_QUEUE_BIND_UNCONFIRMED');
      item.bound = true;
      node = owner(item);
      if (!node || !pinned(item) || node.hostBudgetReservation.state !== 'bound') return held('CLUSTER_QUEUE_OWNER_CHANGED');
      if (stopped(item, node) || !isRunnableNode(node, clock())) {
        item.cancelled = true;
        return await settle(item, scope);
      }
      links.set(lease.leaseId, { token: copy(token), lease: copy(lease), rawReleased: false,
        acquiredAt: clock(), fromQueue: true });
      waiting.delete(token.reservationId);
      return { status: 'granted', lease: copy(lease), basis: node.rev ?? 0 };
    } catch (fault) { reportFault('dispatch/cluster-queue.poll:136', fault); return held('CLUSTER_QUEUE_UNCONFIRMED'); }
    finally { item.busy = false; }
  }
  async function cancelQueued(scope, { autoOnly = false } = {}) {
    const item = lookup(scope);
    if (!item || (autoOnly && item.req.autoGeneration == null)) return held('CLUSTER_TICKET_NOT_FOUND');
    item.cancelled = true; // set before any await; an in-flight status/bind observes this fence
    return poll(item, null);
  }
  async function resumeQueued(scope, req) {
    const result = await poll(lookup(scope), req);
    return result.status === 'cancelled' ? held('CLUSTER_QUEUE_CANCELLED') : result;
  }
  return { remember, restore, queuedFor, cancelQueued, resumeQueued };
}
