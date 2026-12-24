import { operationsUnresolved } from '../sandbox-reconciliation.js';
import { reportFault } from '../observability/faults.js';
/** A raw resource broker plus one project-wide Host reservation authority. */
import { isDeepStrictEqual } from 'node:util';
import { holdsResources, sandboxAdmissionBlock } from '../sandbox-state.js';
import { CLUSTER_NO_EXTERNAL_EFFECT } from '../cluster.js';
import { createClusterQueue } from './cluster-queue.js';
const clone=structuredClone;
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const held=reason=>({status:'contested',reason,retryable:false});
const ORPHAN_LEASE_TTL_MS=60_000;
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled']);

/**
 * Shared sandbox binding & operation ownership validator used by both the
 * dispatch envelope (queued cleanup, explicit release, owner checks) and the
 * Host budget broker (explicit release, finalize gate). Rejects any explicit
 * field that contradicts the expected project/node/profile/lease/generation/
 * attempt/session while keeping optional omitted fields compatible with legacy
 * fixtures.
 */
export function hasContradictorySandboxOwnership(node, expected = null) {
  const sbx = node?.sandbox;
  if (sbx === undefined || sbx === null) return false;
  if (!isPlainObject(sbx)) return true;
  const expectedProjectId = expected?.projectId ?? node?.projectId;
  const expectedNodeId = expected?.nodeId ?? node?.id;
  const expectedProfile = expected?.profile ?? node?.admission?.profile ?? node?.execution?.sandboxProfile;
  const expectedLeaseId = expected?.leaseId
    ?? node?.admission?.leaseId
    ?? node?.claim?.leaseId
    ?? node?.hostBudgetReservation?.bound?.leaseId;
  const expectedLaunchGeneration = expected?.launchGeneration
    ?? node?.admission?.launchGeneration
    ?? node?.hostBudgetReservation?.bound?.launchGeneration;
  const expectedAttempt = expected?.attempt !== undefined
    ? expected.attempt
    : (node?.currentAttempt ?? 0);
  const expectedSessionId = expected?.sessionId !== undefined
    ? (expected.sessionId ?? null)
    : (node?.sessionId ?? null);

  if (sbx.projectId !== undefined && expectedProjectId !== undefined && sbx.projectId !== expectedProjectId) return true;
  if (sbx.nodeId !== undefined && expectedNodeId !== undefined && sbx.nodeId !== expectedNodeId) return true;
  if (sbx.profile !== undefined && expectedProfile !== undefined && sbx.profile !== expectedProfile) return true;
  if (sbx.leaseId !== undefined && expectedLeaseId !== undefined && sbx.leaseId !== expectedLeaseId) return true;
  if (sbx.launchGeneration !== undefined && expectedLaunchGeneration !== undefined && sbx.launchGeneration !== expectedLaunchGeneration) return true;
  if (sbx.attempt !== undefined && expectedAttempt !== undefined && sbx.attempt !== expectedAttempt) return true;
  if (sbx.sessionId !== undefined && (sbx.sessionId ?? null) !== expectedSessionId) return true;

  const operations = sbx.operations;
  if (operations !== undefined) {
    if (operationsUnresolved(node)) return true;
    for (const op of Object.values(operations)) {
      if (!isPlainObject(op)) return true;
      if (op.bindingId !== undefined && sbx.bindingId !== undefined && op.bindingId !== sbx.bindingId) return true;
      if (op.projectId !== undefined && expectedProjectId !== undefined && op.projectId !== expectedProjectId) return true;
      if (op.nodeId !== undefined && expectedNodeId !== undefined && op.nodeId !== expectedNodeId) return true;
      if (op.profile !== undefined && expectedProfile !== undefined && op.profile !== expectedProfile) return true;
      if (op.leaseId !== undefined && expectedLeaseId !== undefined && op.leaseId !== expectedLeaseId) return true;
      if (op.launchGeneration !== undefined && expectedLaunchGeneration !== undefined && op.launchGeneration !== expectedLaunchGeneration) return true;
      if (op.attempt !== undefined && expectedAttempt !== undefined && op.attempt !== expectedAttempt) return true;
      if (op.sessionId !== undefined && (op.sessionId ?? null) !== expectedSessionId) return true;
    }
  }
  return false;
}

function hasDurableCleanupBlocker(node, expected = null) {
  if (!node || typeof node !== 'object') return true;
  if (node.status === 'running' || node.claim || node.admission || node.sandboxGate) return true;
  if (holdsResources(node) || sandboxAdmissionBlock(node)) return true;
  if (node.resourcesHeld !== undefined) return true;
  if (node.lease && !(node.lease.state === 'released' && node.lease.verifiedClean === true)) return true;
  if (node.termination?.verifiedClean === false) return true;
  if (node.sandbox?.cancelRequested === true) return true;
  if (node.dispatchHold?.reason === 'sandbox_held') return true;
  if (hasContradictorySandboxOwnership(node, expected)) return true;
  if (node.sandbox?.bindingId && (node.sandbox.verifiedClean !== true || !['released', 'noCapacity'].includes(node.sandbox.state))) {
    return true;
  }
  return false;
}

export function createBudgetBroker({raw,budget,readNode,readProject,onQueued,clock=Date.now,orphanLeaseTtlMs=ORPHAN_LEASE_TTL_MS}) {
  if (!raw?.id || !budget?.reserve || typeof readNode!=='function') throw Error('Budget broker requires raw broker, common budget and fresh node reader.');
  const links=new Map(),finished=new Map(),pendingExternal=new Map();
  const queue = raw.id === 'cluster' ? createClusterQueue({ raw, budget, readNode, readProject, onQueued,
    clock, links, sameOrigin, blocked: hasDurableCleanupBlocker }) : null;
  const fresh=link=>readNode(link.lease.projectId,link.lease.nodeId);
  const safeToSettle=n=>Boolean(n && n.status!=='running' && !n.claim && !n.admission && !holdsResources(n) && !sandboxAdmissionBlock(n));
  function expectedScopeOfLink(link) {
    return {
      projectId: link?.lease?.projectId,
      nodeId: link?.lease?.nodeId,
      leaseId: link?.lease?.leaseId,
      launchGeneration: link?.lease?.launchGeneration,
      profile: link?.lease?.profile,
    };
  }
  function cancelledBeforeStart(node, link) {
    const res = node?.hostBudgetReservation;
    return link.fromQueue === true && node?.status === 'cancelled' && !hasDurableCleanupBlocker(node)
      && !node.hostBudgetGate && !node.lease && res?.reservationId === link.token.reservationId
      && res.state === 'bound' && res.brokerId === 'cluster' && res.bound?.brokerId === 'cluster'
      && res.bound.leaseId === link.lease.leaseId && res.bound.attempt === undefined && res.bound.sessionId === undefined
      && (node.currentAttempt ?? 0) === link.token.baseAttempt && (node.sessionId ?? null) === link.token.baseSessionId;
  }
  function safeToSettleForExplicitRelease(node, link) {
    if (!safeToSettle(node) || hasDurableCleanupBlocker(node, expectedScopeOfLink(link))) return false;
    if (cancelledBeforeStart(node, link)) return true;
    const leaseId = link?.lease?.leaseId ?? null;
    const res = node.hostBudgetReservation;
    if (TERMINAL_STATUSES.has(node.status)) {
      if (res && res.reservationId !== link?.token?.reservationId) return false;
      if (res?.effectStarted === true) {
        const cleanup = node.hostBudgetCleanup;
        const localClean = cleanup?.verifiedClean === true
          && cleanup.attempt === (node.currentAttempt ?? 0)
          && cleanup.sessionId === node.sessionId;
        if (!(node.sandbox?.verifiedClean === true || node.termination?.verifiedClean === true || localClean)) {
          return false;
        }
      }
      return true;
    }
    if (node.status !== 'planned') return false;
    if (!res) return true;
    if (res.reservationId !== link?.token?.reservationId) return false;
    if (res.state !== 'bound') return false;
    if (res.effectStarted === true && raw.id !== 'cluster') return false;
    if (res.bound?.leaseId !== leaseId || res.bound?.brokerId !== raw.id) return false;
    if (res.bound?.attempt !== undefined || res.bound?.sessionId !== undefined) return false;
    if ((node.currentAttempt ?? 0) !== (res.baseAttempt ?? 0)) return false;
    if ((node.sessionId ?? null) !== (res.baseSessionId ?? null)) return false;
    return true;
  }
  async function finalizeRelease(leaseId) {
    const link=links.get(leaseId)??finished.get(leaseId);
    if (!link) return {released:false,held:true,reason:'unknown Host reservation owner'};
    if (!link.rawReleased) return {released:false,held:true,reason:'raw release is not confirmed'};
    const node=fresh(link);
    const scope = expectedScopeOfLink(link);
    if (!safeToSettle(node) || hasContradictorySandboxOwnership(node, scope)) {
      return {released:false,held:true,reason:'durable owner not yet clean'};
    }
    const cleanup=node.hostBudgetCleanup;
    const localClean=cleanup?.verifiedClean===true && cleanup.attempt===(node.currentAttempt??0) && cleanup.sessionId===node.sessionId;
    const res = node.hostBudgetReservation;
    const unstartedClusterConfirmed = raw.id === 'cluster'
      && link.rawReleased === true
      && !hasDurableCleanupBlocker(node, scope)
      && node.status === 'planned'
      && res?.reservationId === link.token?.reservationId
      && res?.state === 'bound'
      && res?.bound?.brokerId === 'cluster'
      && res?.bound?.leaseId === leaseId
      && res?.bound?.attempt === undefined
      && res?.bound?.sessionId === undefined
      && (node.currentAttempt ?? 0) === (res?.baseAttempt ?? 0)
      && (node.sessionId ?? null) === (res?.baseSessionId ?? null);
    const result=await budget.release(link.token,{
      kind:'verified-clean',
      reason:unstartedClusterConfirmed ? 'CLUSTER_UNSTARTED_LEASE_RELEASED' : 'RAW_RELEASED_AND_DURABLE_OWNER_CLEAN',
      attempt:node.currentAttempt??0,
      sessionId:node.sessionId,
      ...(localClean || cancelledBeforeStart(node, link) ? {verifiedClean:true}:{}),
      ...(unstartedClusterConfirmed?{clusterUnstartedLeaseReleased:true,leaseId}:{}),
    });
    if (result?.released!==true) return {released:false,held:true,reason:result?.code??'Host reservation cleanup unconfirmed'};
    links.delete(leaseId);finished.set(leaseId,link);
    if(finished.size>1024)finished.delete(finished.keys().next().value);
    return {released:true};
  }
  async function release(leaseId, options = null) {
    const requireCleanOwner = options?.requireCleanOwner === true;
    const link = links.get(leaseId);
    if (!link) {
      if (finished.has(leaseId)) {
        return requireCleanOwner
          ? { released: true, alreadyFinalized: true, hostBudgetReleased: true }
          : finalizeRelease(leaseId);
      }
      return { released: false, held: true, reason: 'unknown raw lease owner' };
    }
    if (requireCleanOwner && !safeToSettleForExplicitRelease(fresh(link), link)) {
      return { released: false, held: true, reason: 'lease owned by active, claimed, or uncleaned node' };
    }
    if (link.rawReleased) return { released: true, hostBudgetReleased: false };
    if (link.releasePromise) return link.releasePromise;
    // Mark `releasing = true` synchronously BEFORE the first await so no
    // concurrent verify/renew/shrink/start on any envelope sharing this broker
    // can launch an owner on a lease that is mid-release.
    link.releasing = true;
    const task = (async () => {
      try {
        const authority = await budget.verify(link.token);
        if (authority?.ok !== true) return { released: false, held: true, reason: 'Host owner changed before raw release' };
        if (requireCleanOwner && !safeToSettleForExplicitRelease(fresh(link), link)) {
          return { released: false, held: true, reason: 'lease owner became active before raw release' };
        }
        let result;
        try { result = await raw.release(leaseId); } catch (fault) { reportFault('dispatch/budget-broker.task:201', fault); return { released: false, held: true, reason: 'raw release outcome unknown' }; }
        if (['sandbox-admission', 'cluster'].includes(raw.id) && result?.released !== true) return { released: false, held: true, reason: result?.reason ?? 'sandbox cleanup unconfirmed' };
        if (result?.released === false) return { released: false, held: true, reason: 'raw broker retained lease' };
        link.rawReleased = true;
        // Do not free common quota here: the envelope/lifecycle still owns its kernel claim.
        return { released: true, hostBudgetReleased: false };
      } finally {
        if (!link.rawReleased) link.releasing = false;
        if (link.releasePromise === task) link.releasePromise = null;
      }
    })();
    link.releasePromise = task;
    return task;
  }
  function sameOrigin(a, b) {
    if (!a || !b) return false;
    if (b.enabled === false) return false;
    return a.managerId === b.managerId
      && a.coordinatorUrl === b.coordinatorUrl
      && a.clusterId === b.clusterId
      && a.instanceId === b.instanceId;
  }
  /**
   * Strict ownership predicate for retrying release+finalize of a ghost cluster
   * lease recovered during 503 reconciliation (`reclaimUnstarted: true`). Never
   * matches ordinary granted leases awaiting normal start, and disarms itself
   * immediately if the node starts, moves on, or acquires any durable blocker.
   */
  function canReclaimRecoveredUnstartedLink(link, node) {
    if (raw.id !== 'cluster' || link?.reclaimUnstarted !== true || link.reclaiming === true) return false;
    if (!node || typeof node !== 'object') {
      link.reclaimUnstarted = false;
      return false;
    }
    const res = node.hostBudgetReservation;
    const scope = expectedScopeOfLink(link);
    const stillSameUnstartedOwner = node.status === 'planned'
      && res?.reservationId === link.token?.reservationId
      && res?.brokerId === 'cluster'
      && res?.state === 'bound'
      && res?.bound?.brokerId === 'cluster'
      && res?.bound?.leaseId === link.lease?.leaseId
      && res?.bound?.attempt === undefined
      && res?.bound?.sessionId === undefined
      && (node.currentAttempt ?? 0) === (res?.baseAttempt ?? 0)
      && (node.sessionId ?? null) === (res?.baseSessionId ?? null)
      && !hasDurableCleanupBlocker(node, scope);
    if (!stillSameUnstartedOwner) {
      link.reclaimUnstarted = false;
      return false;
    }
    if (link.reclaimOrigin && typeof raw.currentOrigin === 'function') {
      const cur = raw.currentOrigin();
      if (!cur || !sameOrigin(link.reclaimOrigin, cur)) return false;
    }
    return true;
  }
  function canReleaseBindFailedHostBudget(link, node) {
    if (!node || typeof node !== 'object') return false;
    const res = node.hostBudgetReservation;
    const token = link?.token;
    if (!res || !token) return false;
    const scope = expectedScopeOfLink(link);
    return node.status === 'planned'
      && res.reservationId === token.reservationId
      && res.brokerId === raw.id
      && res.bound === null
      && !node.claim && !node.admission && !node.lease
      && node.resourcesHeld === undefined
      && !hasDurableCleanupBlocker(node, scope)
      && (node.currentAttempt ?? 0) === (token.baseAttempt ?? 0)
      && (node.sessionId ?? null) === (token.baseSessionId ?? null);
  }
  async function settleBindFailedLink(id, link) {
    if (!link || link.reclaiming === true) return false;
    const nodeBefore = fresh(link);
    const canReclaimRaw = !nodeBefore || (nodeBefore.status === 'planned' && !nodeBefore.claim && !nodeBefore.admission && !nodeBefore.lease);
    if (link.rawReleased !== true) {
      if (!canReclaimRaw) return false;
      if (link.reclaimOrigin && typeof raw.currentOrigin === 'function') {
        const cur = raw.currentOrigin();
        if (!cur || !sameOrigin(link.reclaimOrigin, cur)) return false;
      }
      link.reclaiming = true;
      try {
        const rawRel = await raw.release(id);
        const rawConfirmed = ['sandbox-admission', 'cluster'].includes(raw.id)
          ? rawRel?.released === true
          : rawRel?.released !== false;
        if (!rawConfirmed) {
          link.reclaimUnstarted = true;
          link.bindFailed = true;
          return false;
        }
        link.rawReleased = true;
      } catch (fault) {
        reportFault('dispatch/budget-broker.bind-rollback', fault);
        link.reclaimUnstarted = true;
        link.bindFailed = true;
        return false;
      } finally {
        link.reclaiming = false;
      }
    }
    // Raw release is positively confirmed. Only clear Host budget if the exact
    // same unstarted reservation still owns this node; never repeat raw.release.
    const nodeAfter = fresh(link);
    if (!canReleaseBindFailedHostBudget(link, nodeAfter)) {
      link.reclaimUnstarted = false;
      links.delete(id);
      return false;
    }
    link.reclaiming = true;
    try {
      const nodeNow = fresh(link);
      if (!canReleaseBindFailedHostBudget(link, nodeNow)) {
        link.reclaimUnstarted = false;
        links.delete(id);
        return false;
      }
      const proof = raw.id === 'cluster'
        ? {
          kind: 'verified-clean',
          reason: 'BIND_FAILED_CLUSTER_RAW_RELEASED',
          attempt: nodeNow.currentAttempt ?? 0,
          sessionId: nodeNow.sessionId,
          clusterUnstartedLeaseReleased: true,
          bindFailed: true,
          leaseId: id,
        }
        : {
          kind: 'no-effect',
          reason: 'BIND_FAILED_RAW_RELEASED',
          attempt: nodeNow.currentAttempt ?? 0,
          sessionId: nodeNow.sessionId,
          noEffectConfirmed: true,
        };
      const budgetRel = await budget.release(link.token, proof);
      if (budgetRel?.released === true) {
        link.reclaimUnstarted = false;
        links.delete(id);
        return true;
      }
      link.reclaimUnstarted = true;
      link.bindFailed = true;
      return false;
    } catch (fault) {
      reportFault('dispatch/budget-broker.bind-rollback-budget', fault);
      link.reclaimUnstarted = true;
      link.bindFailed = true;
      return false;
    } finally {
      link.reclaiming = false;
    }
  }
  async function tryReclaimRecoveredUnstartedLink(id, link) {
    if (!link || link.reclaiming === true) return false;
    if (!canReclaimRecoveredUnstartedLink(link, fresh(link))) return false;
    link.reclaiming = true;
    try {
      const rel = await release(id, { requireCleanOwner: true });
      if (rel?.released !== true) return false;
      const fin = await finalizeRelease(id);
      if (fin?.released !== true) return false;
      link.reclaimUnstarted = false;
      return true;
    } finally {
      link.reclaiming = false;
    }
  }
  async function reconcilePendingEntry(entry, { adoptForAcquire = false } = {}) {
    if (!entry || entry.reconciling || raw.id !== 'cluster' || typeof raw.reconcilePendingRequest !== 'function') {
      return { settled: false, recoveredGrant: null };
    }
    const token = entry.token;
    const nodeBefore = readNode(token.projectId, token.nodeId);
    const matchesPendingNode = (node) => Boolean(
      node
      && node.status === 'planned'
      && node.hostBudgetReservation?.reservationId === token.reservationId
      && node.hostBudgetReservation?.brokerId === 'cluster'
      && node.hostBudgetReservation?.state === 'external-pending'
      && node.hostBudgetReservation?.bound === null
      && !node.claim && !node.admission && !node.lease && node.resourcesHeld === undefined
      && !holdsResources(node) && !sandboxAdmissionBlock(node)
      && (node.currentAttempt ?? 0) === (token.baseAttempt ?? 0)
      && (node.sessionId ?? null) === (token.baseSessionId ?? null),
    );
    if (!matchesPendingNode(nodeBefore)) {
      if (!nodeBefore?.hostBudgetReservation || nodeBefore.hostBudgetReservation.reservationId !== token.reservationId) {
        pendingExternal.delete(token.reservationId);
      }
      return { settled: false, recoveredGrant: null };
    }
    entry.reconciling = true;
    try {
      const verdict = await raw.reconcilePendingRequest({
        requestId: token.requestId,
        projectId: token.projectId,
        nodeId: token.nodeId,
        origin: entry.origin,
        req: entry.req,
      });
      if (!matchesPendingNode(readNode(token.projectId, token.nodeId))) {
        return { settled: false, recoveredGrant: null };
      }
      if (verdict?.status === 'absent') {
        const released = await budget.release(token, {
          kind: 'no-effect',
          reason: 'CLUSTER_DRAINING_ABSENT_CONFIRMED',
          noEffectConfirmed: true,
        });
        if (released?.released === true) {
          pendingExternal.delete(token.reservationId);
          return { settled: true, recoveredGrant: null };
        }
        return { settled: false, recoveredGrant: null };
      }
      if (
        verdict?.status === 'granted'
        && verdict.lease?.broker === 'cluster'
        && verdict.lease.projectId === token.projectId
        && verdict.lease.nodeId === token.nodeId
        && typeof verdict.lease.leaseId === 'string' && verdict.lease.leaseId
      ) {
        const lease = clone(verdict.lease);
        // Only publish the recovered link into `links` AFTER `budget.bind`
        // confirms `state === 'bound'` so concurrent `releaseOrphans()` or
        // `HostAdmission.request()` scans during the bind await cannot observe
        // `external-pending` and permanently disarm `reclaimUnstarted`.
        const bound = await budget.bind(token, {
          brokerId: 'cluster',
          leaseId: lease.leaseId,
          ...(lease.launchGeneration ? { launchGeneration: lease.launchGeneration } : {}),
        });
        if (bound?.ok !== true) {
          return { settled: false, recoveredGrant: null };
        }
        const link = {
          token: clone(token),
          lease,
          rawReleased: false,
          acquiredAt: clock(),
          reclaimUnstarted: !adoptForAcquire,
          reclaimOrigin: !adoptForAcquire && entry.origin ? clone(entry.origin) : null,
          reclaiming: false,
        };
        links.set(lease.leaseId, link);
        pendingExternal.delete(token.reservationId);
        if (adoptForAcquire) {
          return {
            settled: true,
            recoveredGrant: { status: 'granted', lease: clone(lease), basis: readNode(token.projectId, token.nodeId)?.rev ?? 0 },
          };
        }
        const reclaimed = await tryReclaimRecoveredUnstartedLink(lease.leaseId, link);
        return { settled: reclaimed, attemptedLeaseId: lease.leaseId, recoveredGrant: null };
      }
      return { settled: false, recoveredGrant: null };
    } finally {
      entry.reconciling = false;
    }
  }
  async function acquire(req) {
    if (readProject && !isDeepStrictEqual(readProject(req.projectId)?.config?.devicePolicy ?? null, req.devicePolicy ?? null)) {
      return {status:'denied',code:'device_policy_changed',reason:'Refresh the project device policy.'};
    }
    if (raw.id === 'cluster' && req?.projectId && req?.nodeId) {
      const current = readNode(req.projectId, req.nodeId)?.hostBudgetReservation;
      if (queue.queuedFor(current)) return queue.resumeQueued(current, req);
      if (pendingExternal.size > 0) {
        const existingResId = current?.reservationId ?? null;
        const pendingEntry = existingResId ? pendingExternal.get(existingResId) : null;
        if (pendingEntry) {
          const rec = await reconcilePendingEntry(pendingEntry, { adoptForAcquire: true });
          if (rec.recoveredGrant) return rec.recoveredGrant;
        }
      }
      for (const [id, link] of [...links]) {
        if (link.reclaimUnstarted !== true || link.reclaiming === true || link.lease?.projectId !== req.projectId) continue;
        if (link.bindFailed === true) await settleBindFailedLink(id, link);
        else await tryReclaimRecoveredUnstartedLink(id, link);
      }
    }
    if (typeof raw.preflightAcquire === 'function') {
      const pre = raw.preflightAcquire(req);
      if (pre?.blocked === true) {
        return { status: pre.status ?? 'queued', code: pre.reason ?? null, reason: pre.reason ?? 'broker unavailable' };
      }
    }
    const reservation=await budget.reserve({...clone(req),brokerId:raw.id});
    if(reservation?.status!=='granted')return reservation?.status==='queued'||reservation?.status==='denied'
      // Preserve `code` as a first-class field: the old mapping moved it into
      // `reason` and dropped `code`, so downstream guards keying on `code`
      // (the STALE_NO_WRITE bounded retry) could never fire.
      ?{status:reservation.status,code:reservation.code??null,reason:reservation.reason??reservation.code??'Host budget unavailable'}:held(reservation?.code??'Host budget held');
    const token=clone(reservation.token);
    if(raw.id==='cluster'){
      const marker=await budget.markExternal(token);
      if(marker?.ok!==true)return held(marker?.code??'External admission intent unconfirmed');
    }
    const originBeforeRaw = raw.id === 'cluster' && typeof raw.currentOrigin === 'function' ? raw.currentOrigin() : null;
    let answer;
    let rawError = null;
    try{answer=await raw.acquire(clone(req));}catch(error){rawError = error;}
    if (rawError) {
      // Never synthesize CLUSTER_NO_EXTERNAL_EFFECT or clear Host budget on a
      // 503 or transport error. Only record the pinned original request for
      // later authenticated `/v1/status` reconciliation when the coordinator
      // returned a structured `503 coordinator-draining` response.
      if (
        raw.id === 'cluster'
        && rawError?.code === 'coordinator-draining'
        && rawError?.httpStatus === 503
        && typeof raw.reconcilePendingRequest === 'function'
      ) {
        pendingExternal.set(token.reservationId, {
          token: clone(token),
          req: clone(req),
          origin: originBeforeRaw,
          reconciling: false,
        });
      }
      return held('Raw acquisition outcome unknown; Host reservation retained');
    }
    if(answer?.status==='granted' && answer.lease?.broker===raw.id && answer.lease.projectId===req.projectId && answer.lease.nodeId===req.nodeId && typeof answer.lease.leaseId==='string'){
      const lease=clone(answer.lease),link={token,lease,rawReleased:false,acquiredAt:clock()};links.set(lease.leaseId,link);
      const bindPayload={brokerId:raw.id,leaseId:lease.leaseId,...(lease.launchGeneration?{launchGeneration:lease.launchGeneration}:{})};
      let bound=await budget.bind(token,bindPayload);
      if(bound?.ok!==true && bound?.code==='stale'){
        bound=await budget.bind(token,bindPayload);
      }
      if(bound?.ok!==true){
        // Raw lease was never handed to an envelope or worker; cleanly release
        // it and reclaim Host budget once raw release is positively confirmed.
        link.reclaimUnstarted=true;
        link.bindFailed=true;
        if(raw.id==='cluster' && originBeforeRaw) link.reclaimOrigin=originBeforeRaw;
        await settleBindFailedLink(lease.leaseId,link);
        return held(bound?.code??'Raw lease exists but Host binding is unconfirmed');
      }
      return {...answer,lease:clone(lease),basis:readNode(req.projectId,req.nodeId)?.rev??0};
    }
    if(['queued','denied','reserved','contested'].includes(answer?.status)){
      // Cluster queues/denials from an external coordinator are external state
      // and retain Host quota — EXCEPT when the local cluster facade proved via
      // the non-JSON module symbol `CLUSTER_NO_EXTERNAL_EFFECT` that zero
      // external HTTP request was sent (e.g. reconfiguration/disabled window).
      const clusterLocalNoEffect = raw.id === 'cluster' && answer?.[CLUSTER_NO_EXTERNAL_EFFECT] === true;
      if (raw.id === 'cluster' && !clusterLocalNoEffect) {
        if (answer.status === 'queued' && typeof raw.reconcilePendingRequest === 'function') {
          await queue.remember(req, token, originBeforeRaw, answer);
          return { ...answer, hostBudgetHeld: true, reservationId: token.reservationId };
        }
        return { ...answer, hostBudgetHeld: true };
      }
      const released=await budget.release(token,{
        kind:'no-effect',
        reason:clusterLocalNoEffect ? 'CLUSTER_NO_EXTERNAL_REQUEST' : (raw.id==='cluster'?'RAW_REJECTED_NO_EFFECT':'BEFORE_RAW'),
        noEffectConfirmed:true,
      });
      if(released?.released!==true)return held(released?.code??'Unspent Host reservation could not be released');
      return clusterLocalNoEffect
        ? { status: answer.status, code: answer.reason ?? null, reason: answer.reason ?? 'cluster unavailable' }
        : answer;
    }
    return held('Malformed raw outcome; Host reservation retained');
  }
  return {
    id:raw.id,acquire,release,finalizeRelease,
    ...(queue ? { restoreQueued: queue.restore, queuedFor: queue.queuedFor, resumeQueued: queue.resumeQueued, cancelQueued: queue.cancelQueued } : {}),
    async verify(lease,scope){
      const link=links.get(lease?.leaseId);
      if(!link||link.rawReleased||link.releasing||!isDeepStrictEqual(link.lease,lease))return false;
      const v=await budget.verify(link.token);
      if(link.rawReleased||link.releasing||v?.ok!==true)return false;
      const ok=Boolean(await raw.verify(lease,scope));
      return ok && !link.rawReleased && !link.releasing;
    },
    async adopt(lease){
      const node=readNode(lease?.projectId,lease?.nodeId),record=node?.hostBudgetReservation;
      if(!record || record.bound?.brokerId!==raw.id || record.bound?.leaseId!==lease?.leaseId)throw Error('Cold raw lease has no exact persistent Host reservation.');
      const a=await budget.adopt(record);if(a?.ok!==true)throw Error('Cold Host reservation remains held.');
      if(typeof raw.adopt!=='function')throw Error('Raw broker does not support cold lease adoption.');
      await raw.adopt(clone(lease));links.set(lease.leaseId,{token:clone(record),lease:clone(lease),rawReleased:false,acquiredAt:clock()});
    },
    async releaseOrphans(){
      const out=[];
      const attemptedReclaimIds = new Set();
      if (raw.id === 'cluster' && pendingExternal.size > 0) {
        for (const [resId, entry] of [...pendingExternal]) {
          const rec = await reconcilePendingEntry(entry, { adoptForAcquire: false });
          if (rec.attemptedLeaseId) attemptedReclaimIds.add(rec.attemptedLeaseId);
          if (rec.settled) out.push(resId);
        }
      }
      for(const [id,link]of [...links]){
        const node=fresh(link);
        if (node?.hostBudgetCleanup?.phase === 'cleanup-pending' || node?.cleanup?.verifiedClean === false) continue;
        if (link.reclaimUnstarted === true) {
          if (attemptedReclaimIds.has(id) || link.reclaiming === true) continue;
          if (link.bindFailed === true) {
            if (await settleBindFailedLink(id, link)) out.push(id);
            continue;
          }
          if (canReclaimRecoveredUnstartedLink(link, node)) {
            if (await tryReclaimRecoveredUnstartedLink(id, link)) out.push(id);
            continue;
          }
        }
        // A force-cleared dispatch can leave a raw local-pool lease whose node
        // never started and whose durable Host record is already gone: no lane
        // ever calls raw.release for it, so the local-pool broker keeps
        // counting the ghost lease and queues every candidate forever (#44).
        // Only settle it once the node is clearly not starting any more and the
        // link has had a full TTL to reach the start phase.
        const orphan=raw.id==='local-pool' && node && node.status!=='running'
          && !node.hostBudgetReservation && !node.claim && !node.admission
          && !holdsResources(node) && !sandboxAdmissionBlock(node)
          && clock()-(link.acquiredAt??clock())>orphanLeaseTtlMs;
        if(orphan){
          try{await raw.release(id);}catch (fault) { reportFault('dispatch/budget-broker.createBudgetBroker:507', fault);continue;}
          link.rawReleased=true;links.delete(id);out.push(id);continue;
        }
        if(!safeToSettle(node)||(!link.rawReleased&&!['completed','failed','cancelled'].includes(node.status)))continue;
        const r=await release(id);if(r.released===true && (await finalizeRelease(id)).released===true)out.push(id);
      }
      return out;
    },
    async settleNode(projectId,nodeId){
      const results=[];for(const [id,link]of [...links])if(link.lease.projectId===projectId&&link.lease.nodeId===nodeId){
        if(!safeToSettle(fresh(link))){results.push({released:false,held:true});continue;}
        const r=await release(id);results.push(r.released===true?await finalizeRelease(id):r);
      }return results;
    },
    canShrink(leaseId){
      const link=links.get(leaseId);
      return Boolean(link && !link.lease.devicePolicy && !link.rawReleased && !link.releasing && typeof raw.shrink==='function');
    },
    async shrink(leaseId, resources){
      const link=links.get(leaseId);
      if(!link || link.rawReleased || link.releasing)return {ok:false,code:'unknown_lease'};
      if(typeof raw.shrink!=='function')return {ok:false,code:'shrink_requires_readmission',reason:`broker ${raw.id} cannot shrink a live physical lease in place`};
      const res=await raw.shrink(leaseId, clone(resources));
      if(res?.ok!==true)return {ok:false,code:res?.code??'broker_shrink_failed',reason:res?.reason};
      link.token={...link.token,resources:clone(resources)};
      link.lease={...link.lease,resources:clone(res.lease?.resources??resources)};
      return {ok:true,lease:clone(link.lease)};
    },
    tokenFor(leaseId){const link=links.get(leaseId)??finished.get(leaseId);return link?clone(link.token):null;},
    snapshot(){return [...links.values()].filter(x=>!x.rawReleased).map(x=>clone(x.lease));},
    get size(){return [...links.values()].filter(x=>!x.rawReleased).length;},
    ...(typeof raw.renew==='function'?{async renew(leaseId,...args){
      const link=links.get(leaseId);
      if(!link || link.rawReleased || link.releasing || (await budget.verify(link.token))?.ok!==true)return {status:'lost',held:true,reason:'Host renewal owner unconfirmed'};
      try{return await raw.renew(leaseId,...args);}catch (fault) { reportFault('dispatch/budget-broker.createBudgetBroker:541', fault);return {status:'lost',held:true,reason:'raw renewal outcome unknown'};}
    }}:{}),
  };
}
