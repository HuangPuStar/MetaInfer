/**
 * Startup reconciliation and periodic overdue-node sweep.
 *
 * - Startup (`reconcileRunningNodes`, `reconcileRunningRuns`): no local Agent
 *   survives a plugin reload / host restart. For any project with candidate
 *   nodes/runs to reconcile, recover unconfirmed kernel redo events first
 *   (while leaving idle projects untouched at boot), then reconcile inside the
 *   project lock with CAS `basis` via `commitLocked`.
 * - Periodic (`sweepOverdueNodes`): runs every ~30s while the Host is live.
 *   Never declares remote OpenSandbox, cluster/fleet, or unconfirmed-side-effect
 *   nodes locally clean; re-checks owner identity (`attempt`/`session`/`lease`/
 *   `reservation`/`admission`) and deadline inside the project lock before
 *   failing a clearly local overdue node.
 */
import { isSandboxNode } from './gc.js';

function withLockIfAvailable(store, projectId, fn) {
  return typeof store?.withProjectLock === 'function'
    ? store.withProjectLock(projectId, fn)
    : fn();
}

function commitUnderLock(store, kernel, projectId, spec) {
  const locked = typeof store?.withProjectLock === 'function'
    || (typeof store?.isProjectLocked === 'function' && store.isProjectLocked(projectId) === true);
  if (locked && typeof kernel?.executor?.commitLocked === 'function') {
    return typeof store?.withWritePermit === 'function'
      ? store.withWritePermit(() => kernel.executor.commitLocked(projectId, spec))
      : kernel.executor.commitLocked(projectId, spec);
  }
  return kernel.executor.commit(projectId, spec);
}

function isStaleCommit(result) {
  return result?.code === 'stale' || result?.code === 'stale_basis' || result?.stale === true;
}

async function recoverProjectIfNeeded(kernel, projectId, recoveredProjects) {
  if (recoveredProjects.has(projectId)) return;
  recoveredProjects.add(projectId);
  if (typeof kernel?.executor?.recover !== 'function') return;
  const report = await kernel.executor.recover(projectId);
  if ((report?.redone ?? 0) > 0 || (report?.discarded ?? 0) > 0) {
    kernel.projection?.load?.(projectId);
  }
}

export function isClusterOrFleetNode(node) {
  if (!node || typeof node !== 'object') return false;
  return Boolean(
    node.remote?.mode
    || node.lease?.placement === 'fleet'
    || node.lease?.brokerId === 'cluster'
    || node.lease?.broker === 'cluster'
    || node.admission?.broker === 'cluster'
    || node.admission?.placement === 'fleet'
    || node.execution?.placement === 'fleet'
    || node.placement === 'fleet'
    || (Array.isArray(node.lease?.machines) && node.lease.machines.length > 0)
    || node.lease?.machineId
    || node.hostBudgetReservation?.bound?.brokerId === 'cluster'
    || node.hostBudgetReservation?.brokerId === 'cluster',
  );
}

export function hasUnconfirmedHostBudget(node) {
  if (!node || typeof node !== 'object') return false;
  return Boolean(
    node.hostBudgetGate
    || node.hostBudgetReservation?.state === 'external-pending'
    || node.hostBudgetReservation?.effectStarted === true,
  );
}

export function hasActiveLogicHold(node, now = Date.now()) {
  const hold = node?.dispatchHold;
  if (!hold || typeof hold !== 'object') return false;
  if (hold.reason === 'sandbox_held') return true;
  if (hold.untilMs === null || hold.untilMs === undefined) return true;
  const until = Number(hold.untilMs);
  return Number.isFinite(until) && until > now;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasUnresolvedSandboxOps(node) {
  const operations = node?.sandbox?.operations;
  if (operations === undefined) return false;
  if (!isPlainObject(operations)) return true;
  for (const op of Object.values(operations)) {
    if (!op || op.state !== 'completed') return true;
  }
  return false;
}

function isAlignedPhysicalClean(node) {
  const sb = node?.sandbox;
  if (!sb || sb.verifiedClean !== true || !['released', 'noCapacity'].includes(sb.state)) return false;
  // sandbox-state.js:32 blocks admission while cancelRequested is active.
  if (sb.cancelRequested === true) return false;
  if (hasUnresolvedSandboxOps(node)) return false;

  if (typeof sb.profile !== 'string' || sb.profile.length === 0) return false;
  const expectedProfile = node.execution?.sandboxProfile;
  if (node.execution && Object.hasOwn(node.execution, 'sandboxProfile') && expectedProfile !== sb.profile) return false;
  if (typeof expectedProfile === 'string' && expectedProfile.length > 0 && sb.profile !== expectedProfile) return false;
  if (typeof node.admission?.profile === 'string' && node.admission.profile.length > 0 && sb.profile !== node.admission.profile) return false;
  if (typeof node.hostBudgetReservation?.target?.sandboxProfile === 'string'
    && node.hostBudgetReservation.target.sandboxProfile.length > 0
    && sb.profile !== node.hostBudgetReservation.target.sandboxProfile) return false;
  if (typeof node.claim?.profile === 'string' && node.claim.profile.length > 0 && sb.profile !== node.claim.profile) return false;

  const hasAttempt = Number.isInteger(node.currentAttempt) && node.currentAttempt > 0;
  const hasSession = typeof node.sessionId === 'string' && node.sessionId.length > 0;
  const res = node.hostBudgetReservation;
  const hasLogicalOwnership = Boolean(res || node.claim || node.admission || node.lease);

  // Verify every present attempt field individually (never mask conflicts with `??`),
  // including real `admission.forAttempt` written by createSandboxAdmissionBroker.
  const attemptSources = [];
  if (hasAttempt) attemptSources.push(node.currentAttempt);
  if (res) {
    if (res.forAttempt !== undefined && res.forAttempt !== null) attemptSources.push(res.forAttempt);
    if (res.bound?.attempt !== undefined && res.bound?.attempt !== null) attemptSources.push(res.bound.attempt);
    if (res.attempt !== undefined && res.attempt !== null) attemptSources.push(res.attempt);
  }
  if (node.admission) {
    if (node.admission.forAttempt !== undefined && node.admission.forAttempt !== null) attemptSources.push(node.admission.forAttempt);
    if (node.admission.attempt !== undefined && node.admission.attempt !== null) attemptSources.push(node.admission.attempt);
  }
  if (node.claim) {
    if (node.claim.forAttempt !== undefined && node.claim.forAttempt !== null) attemptSources.push(node.claim.forAttempt);
    if (node.claim.attempt !== undefined && node.claim.attempt !== null) attemptSources.push(node.claim.attempt);
  }
  if (node.lease) {
    if (node.lease.forAttempt !== undefined && node.lease.forAttempt !== null) attemptSources.push(node.lease.forAttempt);
    if (node.lease.attempt !== undefined && node.lease.attempt !== null) attemptSources.push(node.lease.attempt);
  }
  const lastAttempt = Array.isArray(node.attempts) && node.attempts.length > 0
    ? node.attempts[node.attempts.length - 1]
    : null;
  if (lastAttempt) {
    const lastIdx = lastAttempt.attempt ?? lastAttempt.index;
    if (lastIdx !== undefined && lastIdx !== null) attemptSources.push(lastIdx);
  }

  if (hasAttempt || hasLogicalOwnership || attemptSources.length > 0) {
    if (!Number.isInteger(sb.attempt) || sb.attempt < 1) return false;
    for (const candidate of attemptSources) {
      if (!Number.isInteger(candidate) || candidate !== sb.attempt) return false;
    }
  }

  // Verify every present sessionId field individually (never mask conflicts with `??`).
  // Require explicit session proof on `sb.sessionId` (and owner-side session proof
  // when a reservation exists) so missing sessionIds on both sides cannot pass as clean.
  const ownerSessionSources = [];
  if (node.sessionId !== undefined && node.sessionId !== null) ownerSessionSources.push(node.sessionId);
  if (res) {
    if (res.bound?.sessionId !== undefined && res.bound?.sessionId !== null) ownerSessionSources.push(res.bound.sessionId);
    if (res.sessionId !== undefined && res.sessionId !== null) ownerSessionSources.push(res.sessionId);
  }
  const sessionSources = [...ownerSessionSources];
  if (node.admission?.sessionId !== undefined && node.admission?.sessionId !== null) sessionSources.push(node.admission.sessionId);
  if (node.claim?.sessionId !== undefined && node.claim?.sessionId !== null) sessionSources.push(node.claim.sessionId);
  if (node.lease?.sessionId !== undefined && node.lease?.sessionId !== null) sessionSources.push(node.lease.sessionId);
  if (lastAttempt?.sessionId !== undefined && lastAttempt?.sessionId !== null) sessionSources.push(lastAttempt.sessionId);

  if (hasSession || res || sessionSources.length > 0 || (hasAttempt && hasLogicalOwnership)) {
    if (typeof sb.sessionId !== 'string' || sb.sessionId.length === 0) return false;
    if ((res || (hasAttempt && hasLogicalOwnership)) && ownerSessionSources.length === 0) return false;
    for (const candidate of sessionSources) {
      if (typeof candidate !== 'string' || candidate.length === 0 || candidate !== sb.sessionId) return false;
    }
  }

  // Every present leaseId across lease / admission / claim / reservation.bound / sandbox must agree.
  const leaseIds = new Set();
  for (const candidate of [
    node.lease?.leaseId,
    node.lease?.id,
    node.admission?.leaseId,
    node.admission?.id,
    node.claim?.leaseId,
    res?.bound?.leaseId,
    sb.leaseId,
  ]) {
    if (candidate !== undefined && candidate !== null && candidate !== '') leaseIds.add(String(candidate));
  }
  if (leaseIds.size > 1) return false;

  // Compare raw admission/lease launchGeneration with `res.bound.launchGeneration`
  // (and `sb.launchGeneration` when present). NEVER compare against the top-level
  // `res.launchGeneration`: host-budget.js mints a separate UUID for the budget
  // token while brokers.js mints the raw lease launchGeneration stored in `res.bound`.
  const launchGens = new Set();
  for (const candidate of [
    node.admission?.launchGeneration,
    node.lease?.launchGeneration,
    res?.bound?.launchGeneration,
    sb.launchGeneration,
  ]) {
    if (candidate !== undefined && candidate !== null && candidate !== '') launchGens.add(String(candidate));
  }
  if (launchGens.size > 1) return false;

  // If both admission and reservation carry an executionFingerprint, they must match.
  if (typeof node.admission?.executionFingerprint === 'string' && node.admission.executionFingerprint.length > 0
    && typeof res?.executionFingerprint === 'string' && res.executionFingerprint.length > 0
    && node.admission.executionFingerprint !== res.executionFingerprint) {
    return false;
  }

  return true;
}

function classifyStartupNode(node, now = Date.now()) {
  if (!node || typeof node !== 'object') return { action: 'skip' };
  const remote = isSandboxNode(node);
  const fleet = !remote && isClusterOrFleetNode(node);
  const unconfirmedBudget = hasUnconfirmedHostBudget(node);
  const logicHold = hasActiveLogicHold(node, now);
  const blockedLogical = unconfirmedBudget || logicHold;

  if (fleet) {
    if (node.status === 'running') {
      return { action: 'reconcile_fleet', remote: false, fleet: true, blockedLogical };
    }
    // Never declare external cluster/fleet leases locally clean on non-running nodes.
    return { action: 'skip', remote: false, fleet: true, blockedLogical };
  }

  const rawOps = node.sandbox?.operations;
  const opsInvalid = rawOps !== undefined && !isPlainObject(rawOps);
  const opValues = isPlainObject(rawOps) ? Object.values(rawOps) : [];
  const unresolved = opsInvalid || opValues.some((row) => row?.state !== 'completed');
  const hasActiveOp = opValues.some((row) => row?.state === 'intent' || row?.state === 'inProgress');
  const physicalClean = isAlignedPhysicalClean(node);
  const pristine = node.status === 'planned'
    && (node.currentAttempt ?? 0) === 0
    && !(node.attempts?.length)
    && !node.sandbox
    && !node.admission
    && !node.claim
    && !node.resourcesHeld
    && !node.resourceWait
    && !node.hostBudgetReservation
    && !node.hostBudgetGate
    && !node.sandboxGate;
  if (remote && pristine) return { action: 'skip' };

  const hasRemoteLogicalOwnership = Boolean(
    node.sandboxGate
    || node.admission
    || node.claim
    || node.resourcesHeld
    || node.resourceWait
    || node.hostBudgetReservation,
  );
  const pendingRemote = remote && (
    !physicalClean
    || unresolved
    || hasActiveOp
    || (!blockedLogical && hasRemoteLogicalOwnership)
  );
  if (node.status !== 'running' && !pendingRemote) {
    if (remote || blockedLogical) return { action: 'skip', remote, blockedLogical };
    const localStale = Boolean(
      node.claim
      || node.admission
      || node.lease
      || node.resourcesHeld
      || node.hostBudgetReservation
      || node.resourceWait,
    );
    return { action: localStale ? 'clear_local' : 'skip', remote };
  }

  if (!remote && node.status === 'running' && blockedLogical) {
    return { action: 'reconcile_local_held', remote: false, blockedLogical: true };
  }

  // A previously held cold node bearing ANY persistent sandboxGate (such as
  // `sandbox_restart_held` or `START_BLOCKED`) with no active `intent`/`inProgress`
  // ops and no unended attempt stays untouched across restarts (idempotent, zero
  // duplicate events/WAL, original gate preserved).
  const lastAttempt = Array.isArray(node.attempts) ? node.attempts[node.attempts.length - 1] : null;
  const hasUnendedAttempt = Boolean(lastAttempt && !lastAttempt.endedAt);
  const hasPersistentSandboxGate = typeof node.sandboxGate?.code === 'string' && node.sandboxGate.code.length > 0;
  if (node.status !== 'running' && hasPersistentSandboxGate && !hasActiveOp && !hasUnendedAttempt) {
    return { action: 'skip', remote, blockedLogical };
  }
  return { action: 'reconcile', remote, unresolved, physicalClean, blockedLogical };
}

function hasExternalOrUnconfirmedOwnership(node, now = Date.now()) {
  if (isSandboxNode(node)) return true;
  if (isClusterOrFleetNode(node)) return true;
  if (hasUnconfirmedHostBudget(node)) return true;
  if (hasActiveLogicHold(node, now)) return true;
  if (hasUnresolvedSandboxOps(node)) return true;
  return false;
}

function ownerIdentityOf(node) {
  return {
    attempt: node?.currentAttempt ?? null,
    sessionId: node?.sessionId ?? null,
    leaseId: node?.lease?.leaseId ?? node?.lease?.id ?? node?.hostBudgetReservation?.bound?.leaseId ?? null,
    reservationId: node?.hostBudgetReservation?.reservationId ?? node?.hostBudgetReservation?.id ?? null,
    admissionId: node?.admission?.id ?? node?.admission?.leaseId ?? node?.admission?.generation ?? null,
  };
}

function sameOwnerIdentity(a, b) {
  return a.attempt === b.attempt
    && a.sessionId === b.sessionId
    && a.leaseId === b.leaseId
    && a.reservationId === b.reservationId
    && a.admissionId === b.admissionId;
}

function projectNeedsStartupRecovery(store, projectId, now = Date.now()) {
  const nodes = store.listNodes(projectId);
  if (nodes.some((node) => classifyStartupNode(node, now).action !== 'skip')) return true;
  if (typeof store.listRuns === 'function') {
    const runs = store.listRuns(projectId, Infinity);
    if (runs.some((run) => run?.status === 'running')) return true;
  }
  return false;
}

export async function reconcileRunningNodes({ store, kernel }) {
  if (!kernel?.executor) throw new Error('reconcile requires kernel.executor');
  const reconciled = [];
  const recoveredProjects = new Set();

  for (const project of store.listProjects()) {
    const scanNow = Date.now();
    if (!projectNeedsStartupRecovery(store, project.id, scanNow)) continue;

    // Recover any unconfirmed kernel redo tail for this active project (whether
    // triggered by a node or a running expert run) BEFORE reading/reconciling
    // its nodes; truly idle projects never touch eventStore or legacy files.
    await recoverProjectIfNeeded(kernel, project.id, recoveredProjects);

    const nodesAfterRecover = store.listNodes(project.id);
    for (const candidate of nodesAfterRecover) {
      if (classifyStartupNode(candidate, Date.now()).action === 'skip') continue;
      const expectedOwner = ownerIdentityOf(candidate);

      await withLockIfAvailable(store, project.id, async () => {
        const fresh = typeof store.getNode === 'function'
          ? store.getNode(project.id, candidate.id)
          : candidate;
        if (!fresh) return;
        if (!sameOwnerIdentity(ownerIdentityOf(fresh), expectedOwner)) return;
        const now = Date.now();
        const cls = classifyStartupNode(fresh, now);
        if (cls.action === 'skip') return;

        const node = structuredClone(fresh);

        if (cls.action === 'reconcile_fleet' || cls.action === 'reconcile_local_held') {
          const isFleet = cls.action === 'reconcile_fleet';
          node.deadlineAt = null;
          const lastAttempt = Array.isArray(node.attempts) ? node.attempts[node.attempts.length - 1] : null;
          if (lastAttempt && !lastAttempt.endedAt) {
            lastAttempt.endedAt = now;
            lastAttempt.status = 'failed';
            lastAttempt.stopReason = 'restart';
          }
          node.status = 'failed';
          node.error ??= {
            message: isFleet
              ? 'Host restarted while remote cluster/fleet lease was active; external cleanup is unconfirmed and ownership is preserved.'
              : 'Host restarted while external-effect budget or operator hold was active; ownership is preserved until reconciled.',
            at: now,
            stage: 'run',
          };
          node.termination = {
            ...(node.termination ?? {}),
            kind: node.termination?.kind ?? 'restart',
            requestedAt: node.termination?.requestedAt ?? now,
            killedAt: isFleet ? (node.termination?.killedAt ?? null) : (node.termination?.killedAt ?? null),
            killedPids: node.termination?.killedPids ?? [],
            killedJobs: node.termination?.killedJobs ?? [],
            gpuFreed: false,
            verifiedClean: false,
            leftover: [
              isFleet
                ? 'remote cluster/fleet lease requires explicit reconciliation; not locally verified clean'
                : 'host budget/effects unconfirmed or logical hold active; ownership preserved',
            ],
            proofScope: isFleet ? 'remote cluster/fleet cleanup unconfirmed' : 'host budget/hold unconfirmed',
            reconciledAfterRestart: true,
          };
          node.timestamps = { ...(node.timestamps ?? {}), completedAt: node.timestamps?.completedAt ?? now, lastActivityAt: now };

          const result = await commitUnderLock(store, kernel, project.id, {
            actor: { kind: 'system', id: 'reconcile' },
            causeId: `reconcile:${node.id}`,
            ...(Number.isInteger(fresh.rev) ? { basis: fresh.rev } : {}),
            mutations: [{
              op: 'node.put',
              nodeId: node.id,
              node,
              eventType: 'node/failed',
              eventData: {
                stage: 'run',
                message: node.error.message,
                restart: true,
                verifiedClean: false,
                ownershipHeld: true,
                ...(isFleet ? { remoteHeld: true } : { budgetHeld: true }),
              },
            }],
          });
          if (isStaleCommit(result)) return;
          if (result.ok !== true) throw new Error(result.message ?? `reconcile ${node.id} failed`);
          reconciled.push(`${project.id}/${node.id}`);
          return;
        }

        if (cls.action === 'clear_local') {
          const terminal = ['completed', 'failed', 'cancelled'].includes(node.status);
          const cleared = {
            claim: Boolean(node.claim),
            admission: Boolean(node.admission),
            lease: Boolean(node.lease),
            resourcesHeld: Boolean(node.resourcesHeld),
            reservation: Boolean(node.hostBudgetReservation),
          };
          delete node.claim;
          delete node.admission;
          delete node.lease;
          delete node.resourcesHeld;
          delete node.hostBudgetReservation;
          delete node.resourceWait;
          delete node.deadlineAt;
          node.timestamps = { ...(node.timestamps ?? {}), lastActivityAt: now };
          const result = await commitUnderLock(store, kernel, project.id, {
            actor: { kind: 'system', id: 'reconcile' },
            causeId: `reconcile-clear:${node.id}`,
            ...(Number.isInteger(fresh.rev) ? { basis: fresh.rev } : {}),
            mutations: [{
              op: 'node.put',
              nodeId: node.id,
              node,
              eventType: 'node/ownership_cleared',
              eventData: {
                reason: terminal ? 'terminal node still holds Host ownership' : 'no attempt survived the restart',
                terminal,
                cleared,
              },
            }],
          });
          if (isStaleCommit(result)) return;
          if (result.ok !== true) throw new Error(result.message ?? `reconcile clear ${node.id} failed`);
          reconciled.push(`${project.id}/${node.id}`);
          return;
        }

        const wasRunning = node.status === 'running';
        const wasCompleted = node.status === 'completed';
        // A local node whose worker died with the Host is not a task failure: the
        // worktree is intact and the task can simply run again. Requeue it instead
        // of marking it failed. Remote (sandbox) nodes keep the held path below,
        // because their cleanup needs an explicit reconciliation first.
        const requeued = wasRunning && !cls.remote && !cls.blockedLogical;
        const clean = !cls.remote || cls.physicalClean;
        const canReleaseLogical = clean && !cls.unresolved && !cls.blockedLogical;
        if (canReleaseLogical) {
          delete node.resourcesHeld;
          delete node.lease;
          delete node.resourceWait;
          delete node.admission;
          if (cls.remote) {
            delete node.claim;
            delete node.hostBudgetReservation;
          }
        } else if (clean && !cls.blockedLogical) {
          delete node.resourcesHeld;
          delete node.lease;
          delete node.resourceWait;
        }
        if (requeued) {
          delete node.claim;
          delete node.admission;
          delete node.hostBudgetReservation;
          delete node.resourcesHeld;
          delete node.resourceWait;
          delete node.sandboxGate;
        }
        node.deadlineAt = null;
        const lastAttempt = Array.isArray(node.attempts) ? node.attempts[node.attempts.length - 1] : null;
        if (lastAttempt && !lastAttempt.endedAt) {
          lastAttempt.endedAt = now;
          lastAttempt.status = 'failed';
          lastAttempt.stopReason = 'restart';
        }
        if (wasRunning) node.status = requeued ? 'planned' : 'failed';
        if (cls.remote && (!clean || cls.unresolved || cls.blockedLogical || node.sandboxGate)) {
          if (node.sandbox) {
            for (const row of Object.values(node.sandbox.operations ?? {})) {
              if (row?.state === 'intent' || row?.state === 'inProgress') {
                row.state = 'unknown';
                row.finishedAt = now;
                row.errorCode = 'HOST_RESTART';
              }
            }
          }
          if (!clean || cls.unresolved || node.sandboxGate) {
            node.sandboxGate ??= {
              profile: node.execution?.sandboxProfile ?? node.sandbox?.profile ?? null,
              code: 'sandbox_restart_held',
              blockers: ['No remote acquire/exec replay; exact binding/operation reconciliation is required.'],
              at: now,
              retryable: false,
            };
          }
        }
        if (requeued) {
          node.requeued = {
            at: now,
            previousAttempt: Number(node.currentAttempt) || (Array.isArray(node.attempts) ? node.attempts.length : 0),
            reason: 'host-restart',
          };
          delete node.error;
        } else if (!wasCompleted) {
          node.error ??= {
            message: cls.remote
              ? 'Host restarted; sandbox outcome/cleanup requires explicit reconciliation, not a local process proof.'
              : 'host restarted or plugin reloaded while this node was running; the node was marked failed',
            at: now,
            stage: 'run',
          };
        }
        node.termination = {
          ...(node.termination ?? {}),
          kind: node.termination?.kind ?? 'restart',
          requestedAt: node.termination?.requestedAt ?? now,
          killedAt: cls.remote ? (node.termination?.killedAt ?? null) : now,
          killedPids: node.termination?.killedPids ?? [],
          killedJobs: node.termination?.killedJobs ?? [],
          gpuFreed: canReleaseLogical,
          verifiedClean: clean && !cls.blockedLogical,
          leftover: cls.remote && (!clean || cls.unresolved || cls.blockedLogical)
            ? ['sandbox proof or logical hold preserved; unresolved ownership remains held']
            : [],
          ...(cls.remote
            ? {
                proofScope: canReleaseLogical ? 'existing exact remote physical cleanup only' : 'remote physical cleanup or logical hold unconfirmed',
                reconciledAfterRestart: true,
              }
            : {}),
        };
        node.timestamps = requeued
          ? { ...(node.timestamps ?? {}), runnableAt: now, lastActivityAt: now, startedAt: null, completedAt: null }
          : { ...(node.timestamps ?? {}), completedAt: node.timestamps?.completedAt ?? now, lastActivityAt: now };

        const eventType = requeued
          ? 'node/requeued'
          : (cls.remote && (node.sandboxGate || cls.blockedLogical)
            ? 'node/sandbox_reconcile_held'
            : (wasCompleted ? 'node/ownership_cleared' : 'node/failed'));
        const eventMessage = requeued
          ? 'host restarted while running; requeued for a new attempt'
          : (wasCompleted
            ? 'host restarted after completion; reconciled remote ownership without overwriting result'
            : node.error?.message);

        const result = await commitUnderLock(store, kernel, project.id, {
          actor: { kind: 'system', id: 'reconcile' },
          causeId: `reconcile:${node.id}`,
          ...(Number.isInteger(fresh.rev) ? { basis: fresh.rev } : {}),
          mutations: [{
            op: 'node.put',
            nodeId: node.id,
            node,
            eventType,
            eventData: {
              stage: 'run',
              message: eventMessage,
              restart: true,
              ...(requeued ? { requeued: true } : {}),
              ...(cls.remote ? { verifiedClean: clean && !cls.blockedLogical, admissionHeld: Boolean(node.sandboxGate || cls.blockedLogical) } : {}),
            },
          }],
        });
        if (isStaleCommit(result)) return;
        if (result.ok !== true) throw new Error(result.message ?? `reconcile ${node.id} failed`);
        reconciled.push(`${project.id}/${node.id}`);
      });
    }
  }
  return reconciled;
}

/**
 * Periodic deadline sweep (the store-driven counterpart of the runtime's
 * in-memory deadline map).
 *
 * Only sweeps clearly local overdue nodes whose owner identity (`attempt`,
 * `sessionId`, `leaseId`, `reservationId`, `admissionId`) and expired deadline
 * still match under the project lock. Remote OpenSandbox, cluster/fleet,
 * unconfirmed Host-budget side-effect, and active-hold nodes are never declared
 * locally clean here.
 */
export const TIMEOUT_SWEEP_GRACE_MS = 60_000;

export async function sweepOverdueNodes({ store, kernel, now = Date.now(), graceMs = TIMEOUT_SWEEP_GRACE_MS }) {
  if (!kernel?.executor) throw new Error('sweepOverdueNodes requires kernel.executor');
  const swept = [];
  for (const project of store.listProjects()) {
    const candidates = [];
    for (const stored of store.listNodes(project.id)) {
      if (stored.status !== 'running') continue;
      if (hasExternalOrUnconfirmedOwnership(stored, now)) continue;
      const deadlineAt = Number(stored.deadlineAt);
      if (!Number.isFinite(deadlineAt) || deadlineAt <= 0) continue;
      if (now < deadlineAt + graceMs) continue;
      candidates.push({ id: stored.id, owner: ownerIdentityOf(stored) });
    }
    for (const candidate of candidates) {
      await withLockIfAvailable(store, project.id, async () => {
        const fresh = typeof store.getNode === 'function'
          ? store.getNode(project.id, candidate.id)
          : null;
        if (!fresh || fresh.status !== 'running') return;
        if (hasExternalOrUnconfirmedOwnership(fresh, now)) return;
        const deadlineAt = Number(fresh.deadlineAt);
        if (!Number.isFinite(deadlineAt) || deadlineAt <= 0) return;
        if (now < deadlineAt + graceMs) return;
        if (!sameOwnerIdentity(ownerIdentityOf(fresh), candidate.owner)) return;

        const next = structuredClone(fresh);
        delete next.resourcesHeld;
        delete next.lease;
        delete next.resourceWait;
        delete next.claim;
        delete next.admission;
        delete next.hostBudgetReservation;
        next.deadlineAt = null;
        const lastAttempt = Array.isArray(next.attempts) ? next.attempts[next.attempts.length - 1] : null;
        if (lastAttempt && !lastAttempt.endedAt) {
          lastAttempt.endedAt = now;
          lastAttempt.status = 'failed';
          lastAttempt.stopReason = 'timeout';
        }
        next.status = 'failed';
        // `errorStage: 'timeout'` is the established marker for "killed
        // deterministically" — the advisor prompt treats it as retryable by design.
        next.errorStage = 'timeout';
        next.error = {
          message: `node stayed running ${Math.max(0, Math.round((now - deadlineAt) / 1000))}s past its deadline and was swept`,
          at: now,
          stage: 'timeout',
        };
        next.termination = {
          kind: 'timeout',
          requestedAt: deadlineAt,
          killedAt: now,
          killedPids: [],
          killedJobs: [],
          gpuFreed: true,
          verifiedClean: true,
          leftover: [],
        };
        next.timestamps = { ...(next.timestamps ?? {}), completedAt: now, lastActivityAt: now };

        const result = await commitUnderLock(store, kernel, project.id, {
          actor: { kind: 'system', id: 'deadline-sweep' },
          causeId: `sweep:${next.id}`,
          ...(Number.isInteger(fresh.rev) ? { basis: fresh.rev } : {}),
          mutations: [{
            op: 'node.put',
            nodeId: next.id,
            node: next,
            eventType: 'node/failed',
            eventData: { stage: 'timeout', message: next.error.message, swept: true },
          }],
        });
        if (isStaleCommit(result)) return;
        if (result.ok !== true) throw new Error(result.message ?? `deadline sweep ${next.id} failed`);
        swept.push(`${project.id}/${next.id}`);
      });
    }
  }
  return swept;
}

/**
 * Startup reconciliation for background expert runs. No advisor/scheduler/gc
 * activation survives a Host reload, so a run still marked running is stale and
 * must not keep showing as a live expert in the UI.
 */
export async function reconcileRunningRuns({ store, kernel }) {
  if (!kernel?.executor) throw new Error('reconcile requires kernel.executor');
  const reconciled = [];
  const recoveredProjects = new Set();

  for (const project of store.listProjects()) {
    if (!projectNeedsStartupRecovery(store, project.id, Date.now())) continue;

    await recoverProjectIfNeeded(kernel, project.id, recoveredProjects);

    await withLockIfAvailable(store, project.id, async () => {
      const freshRuns = store.listRuns(project.id, Infinity);
      const runningRuns = freshRuns.filter((run) => run?.status === 'running');
      if (runningRuns.length === 0) return;

      const now = Date.now();
      const mutations = [];
      const ids = [];
      for (const run of runningRuns) {
        const next = structuredClone(run);
        next.status = 'failed';
        next.stopReason = 'restart';
        next.endedAt = now;
        next.error = 'host restarted or plugin reloaded while this expert run was active';
        mutations.push({ op: 'run.put', run: next, eventType: 'expert/run_reconciled' });
        ids.push(`${project.id}/${next.id}`);
      }
      mutations.push({
        op: 'event.record',
        type: 'expert/runs_reconciled',
        data: { count: runningRuns.length },
      });
      const result = await commitUnderLock(store, kernel, project.id, {
        actor: { kind: 'system', id: 'reconcile' },
        causeId: `reconcile:runs:${project.id}`,
        mutations,
      });
      if (isStaleCommit(result)) return;
      if (result.ok !== true) throw new Error(result.message ?? 'run reconcile failed');
      reconciled.push(...ids);
    });
  }
  return reconciled;
}
