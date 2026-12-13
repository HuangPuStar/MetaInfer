/** Host-owned sandbox lifecycle. All durable writes cross the kernel; there is no local runner. */
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { sandboxAdmissionBlock } from './sandbox-state.js';
import { startActivation } from './subagent-compat.js';

const clone = value => structuredClone(value);
const keyOf = (projectId, nodeId) => JSON.stringify([projectId, nodeId]);
const uncertain = binding => Object.values(binding?.operations ?? {}).some(row => row?.state !== 'completed');
const SELF_CLEANUP_HOLD_CODES = new Set([
  'ADMISSION_RELEASE_UNCONFIRMED',
  'CLEANUP_UNRESOLVED',
  'CLEANUP_UNKNOWN',
  'NO_CLEANUP_PROOF',
]);
function isSelfCleanupHold(hold) {
  if (!hold || typeof hold !== 'object') return false;
  if (!SELF_CLEANUP_HOLD_CODES.has(hold.code)) return false;
  if (hold.reason !== undefined && hold.reason !== 'sandbox_held') return false;
  // Require explicit self-ownership (`by === 'sandbox-runtime'`), except for the
  // bare legacy shorthand `{ code: 'CLEANUP_UNRESOLVED' }` that carries neither
  // `by` nor `reason`. Any hold with a foreign `by` (e.g. 'operator') or a
  // `reason: 'sandbox_held'` without `by === 'sandbox-runtime'` stays preserved.
  if (hold.by !== undefined) return hold.by === 'sandbox-runtime';
  return hold.reason === undefined;
}
function check(value, message) {
  if (!value) { const error = new Error(message); error.code = 'SANDBOX_SCOPE'; throw error; }
}
async function boundedDispose(activation) {
  if (!activation?.dispose) return;
  let timer;
  try { await Promise.race([Promise.resolve().then(() => activation.dispose()), new Promise(resolve => { timer = setTimeout(resolve, 2000); })]); }
  catch { /* Remote release, not disposal, proves physical cleanup. */ }
  finally { clearTimeout(timer); }
}

export function createSandboxRuntime({ ctx, store, kernel, git, backend, admission, worker, onTerminated, clock = Date.now }) {
  check(kernel?.executor && store?.withProjectLock && store?.withWritePermit, 'Sandbox runtime requires the kernel and project lock.');
  const active = new Map();
  let disposed = false, ticking = false, pumping = false;
  // Orphan-binding release sweep (P4, j20r1n08): a terminal node whose cleanup
  // could not prove the container gone (bridge RPC error, CLEANUP_UNRESOLVED,
  // or a reload that dropped the in-memory entry) used to be forgotten with an
  // unclean binding — nothing ever re-drove the release, so the physical
  // container kept running on its GPU card for hours (E0 n-0064 executed 40
  // min past completion; E5 n-0086 kept running after the auto_stop cancel).
  // Release is idempotent and owner-CASed, so the Host can re-drive it from
  // the node's recorded binding alone.
  const orphanRelease = new Map(); // key -> { nextAt, fails, lastError }
  const ORPHAN_SCAN_MS = 30_000, ORPHAN_GRACE_MS = 60_000;
  let orphanScanAt = -Infinity;
  const isSandbox = node => Boolean(backend.isSandbox(node));
  function snapshot(projectId, nodeId) {
    const project = clone(store.getProject(projectId)), node = clone(store.getNode(projectId, nodeId));
    check(project && node && node.projectId === projectId && node.id === nodeId, 'Sandbox owner no longer exists.');
    return { project, node };
  }
  function own(entry, released = false) {
    const current = snapshot(entry.projectId, entry.nodeId), n = current.node;
    check(n.currentAttempt === entry.attempt && n.sessionId === entry.sessionId && n.anchorSessionId === entry.anchorSessionId
      && isDeepStrictEqual(n.execution, entry.execution)
      && (released ? n.admission === undefined && n.claim === undefined : isDeepStrictEqual(n.admission, entry.lease) && isDeepStrictEqual(n.claim, entry.claim))
      && isDeepStrictEqual(n.needs, entry.needs) && n.timeboxMs === entry.timeboxMs,
      'Sandbox attempt/session/admission owner changed.');
    if (entry.worktreePath !== undefined) check(n.git?.worktreePath === entry.worktreePath && n.git?.branch === entry.branch, 'Sandbox worktree owner changed.');
    if (entry.bindingId) check(n.sandbox?.bindingId === entry.bindingId, 'Sandbox binding owner changed.');
    return current;
  }
  function running(entry, enforceDeadline = true) {
    const current = own(entry);
    check(!entry.controller.signal.aborted && current.node.status === 'running', 'Sandbox attempt is no longer running.');
    if (enforceDeadline && entry.deadlineAt !== undefined) check(clock() < entry.deadlineAt, 'Sandbox fixed deadline elapsed.');
    return current;
  }
  async function change(entry, event, update) {
    const expectedStatus = own(entry).node.status, expectedPhase = entry.phase;
    return store.withProjectLock(entry.projectId, async () => {
      const { project, node } = own(entry), next = clone(node);
      check(node.status === expectedStatus && entry.phase === expectedPhase, 'Sandbox lifecycle changed while waiting for the project lock.');
      update(next, project);
      let mutations;
      if (next.status !== node.status) {
        // node.transition consumes claim and forbids running->planned; a clean queue must retain its envelope claim.
        mutations = [{ op: 'node.put', nodeId: node.id, node: next, eventType: event }];
      } else {
        const set = {}, unset = [];
        for (const field of new Set([...Object.keys(node), ...Object.keys(next)])) {
          if (['id', 'rev', 'claim'].includes(field) || isDeepStrictEqual(node[field], next[field])) continue;
          if (Object.hasOwn(next, field)) set[field] = next[field]; else unset.push(field);
        }
        check(!next.claim || isDeepStrictEqual(next.claim, node.claim), 'Runtime cannot replace a dispatch claim.');
        mutations = [...(node.claim && !next.claim ? [{ op: 'node.releaseClaim', nodeId: node.id, decisionId: node.claim.decisionId, reason: 'sandbox_clean' }] : []),
          { op: 'node.update', nodeId: node.id, set, unset, eventType: event }];
      }
      const result = await store.withWritePermit(() => kernel.executor.commitLocked(project.id, {
        actor: { kind: 'system', id: 'sandbox-runtime' }, causeId: `${node.id}-a${entry.attempt ?? 0}`,
        expectedProjectRevision: project.revision, basis: node.rev, mutations,
      }));
      check(result?.ok === true, result?.message ?? 'Sandbox lifecycle commit rejected.');
      return snapshot(entry.projectId, entry.nodeId);
    });
  }
  function response(entry, status, fields = {}) {
    return { node: clone(store.getNode(entry.projectId, entry.nodeId)), revision: store.getProject(entry.projectId)?.revision ?? null,
      startOutcome: { status, attempt: entry.attempt ?? 0, sessionId: entry.sessionId ?? null, ...(status === 'held' ? { retryable: false } : {}), ...fields } };
  }
  function forget(entry) { if (active.get(entry.key) === entry) active.delete(entry.key); }
  function endAttempt(node, status, stopReason) {
    node.attempts = (node.attempts ?? []).map(row => row.attempt === node.currentAttempt && row.sessionId === node.sessionId
      ? { ...row, status, stopReason, endedAt: clock() } : row);
    node.timestamps = { ...(node.timestamps ?? {}), completedAt: clock(), lastActivityAt: clock() };
  }
  async function hold(entry, code) {
    try {
      const current = own(entry).node;
      if (current.dispatchHold && !isSelfCleanupHold(current.dispatchHold)) return;
      await change(entry, 'node/sandbox_held', n => {
        if (n.dispatchHold && !isSelfCleanupHold(n.dispatchHold)) return;
        n.dispatchHold = { untilMs: null, reason: 'sandbox_held', by: 'sandbox-runtime', code };
      });
    } catch { /* A stale owner must not be touched. */ }
  }
  async function cleanup(entry) {
    if (entry.cleanup) return entry.cleanup;
    entry.cleanup = (async () => {
      let current;
      try {
        current = own(entry);
        const binding = current.node.sandbox;
        if (!binding || binding.attempt !== entry.attempt || binding.sessionId !== entry.sessionId) { await hold(entry, 'NO_CLEANUP_PROOF'); return; }
        entry.bindingId ??= binding.bindingId;
        const released = await backend.release(current.project, current.node);
        current = own(entry);
        if (released?.verifiedClean !== true || current.node.sandbox?.verifiedClean !== true
          || current.node.sandbox.bindingId !== entry.bindingId || uncertain(current.node.sandbox) || current.node.sandbox.cancelRequested === true) {
          await hold(entry, 'CLEANUP_UNRESOLVED'); return;
        }
        await change(entry, 'node/sandbox_physically_clean', n => {
          delete n.resourcesHeld; n.deadlineAt = null;
          if (isSelfCleanupHold(n.dispatchHold)) delete n.dispatchHold;
          delete n.sandboxGate;
          if (n.termination) n.termination.verifiedClean = true;
        });
        own(entry);
        const permit = await admission.release(entry.projectId, clone(entry.lease));
        own(entry);
        if (permit?.released !== true) { await hold(entry, 'ADMISSION_RELEASE_UNCONFIRMED'); return; }
        await change(entry, 'node/sandbox_released', n => { delete n.admission; delete n.claim; });
        own(entry, true);
        if (admission.finalize) {
          try { return await admission.finalize(entry.projectId, entry.nodeId, clone(entry.lease)); }
          catch { return { released: false, held: true }; } // The Host budget retains its reservation; never reconstruct a permit.
        }
      } catch { await hold(entry, 'CLEANUP_UNKNOWN'); }
    })();
    return entry.cleanup;
  }
  async function releaseHandles(entry) {
    const activation = entry.activation;
    entry.activation = null;
    await boundedDispose(activation);
    if (entry.anchor) {
      entry.anchor = null;
      try { await worker.releaseAnchor(clone(entry.anchorNode)); } catch { /* Only this attempt's Host handle is released. */ }
    }
  }
  async function terminateEntry(entry, kind, payload = {}) {
    if (entry.terminating) return entry.terminating;
    let current;
    try { current = own(entry); } catch { try { current = own(entry, true); } catch { /* A stale owner still disposes only its own handles below. */ } }
    if (current && !['planned', 'running'].includes(current.node.status)) return kind === 'dispose' ? entry.done ?? null : null;
    if (Number.isInteger(payload.expectedRevision)) check(snapshot(entry.projectId, entry.nodeId).project.revision === payload.expectedRevision, 'Cancellation revision changed.');
    const priorPhase = entry.phase;
    entry.terminating = (async () => {
      let accepted = false, stale = false;
      try {
        await change(entry, 'node/sandbox_terminated', (n, project) => {
          check(['planned', 'running'].includes(n.status), 'Sandbox attempt is already terminal.');
          if (Number.isInteger(payload.expectedRevision)) check(project.revision === payload.expectedRevision, 'Cancellation revision changed.');
          entry.phase = 'terminating';
          n.status = kind === 'cancel' ? 'cancelled' : 'failed';
          n.error = { code: payload.code ?? kind, message: String(payload.message ?? kind).slice(0, 2000) };
          n.termination = { kind, requestedAt: clock(), verifiedClean: false };
          if (n.sandbox?.attempt === entry.attempt && n.sandbox.sessionId === entry.sessionId) n.sandbox.cancelRequested = true;
          endAttempt(n, n.status, kind === 'cancel' ? 'cancelled' : kind);
        });
        accepted = true;
        entry.controller.abort();
        await releaseHandles(entry);
        await cleanup(entry);
        const node = store.getNode(entry.projectId, entry.nodeId);
        if (node?.currentAttempt === entry.attempt && node.sessionId === entry.sessionId) {
          try { onTerminated?.(entry.projectId, entry.nodeId, clone(node.termination)); } catch { /* advisory */ }
        }
      } catch (error) {
        try { own(entry); } catch { stale = true; }
        if (!accepted && !stale) { entry.phase = priorPhase; entry.terminating = null; }
        throw error;
      } finally {
        if (accepted || stale) { entry.controller.abort(); await releaseHandles(entry); forget(entry); }
      }
      return response(entry, 'held', { code: kind.toUpperCase() });
    })();
    return entry.terminating;
  }
  async function finish(entry, result, rejection) {
    if (entry.phase !== 'running') return;
    entry.phase = 'finishing';
    try {
      // A liveness status may have started just before this phase; wait for it to settle so a
      // transient intent is not mistaken for an unresolved effect (tick never starts a new one now).
      if (entry.heartbeat) { try { await entry.heartbeat; } catch { /* tick owns heartbeat failures */ } }
      running(entry);
      check(!rejection && result?.stopReason === 'completed', rejection?.message ?? 'Worker did not complete.');
      const report = clone(worker.normalize(result.structured));
      check(report, 'Worker did not return a valid structured report.');
      let current = running(entry);
      check(!uncertain(current.node.sandbox), 'Uncertain execution cannot be reported completed.');
      if (Object.values(current.node.sandbox.operations ?? {}).some(row => row.action === 'exec'
        && (row.result?.exitCode !== 0 || row.result?.success !== true || row.result?.truncated !== false))) report.success = false;
      const collected = await backend.collect(current.project, current.node, { signal: entry.controller.signal });
      current = running(entry);
      check(collected && Array.isArray(collected.files) && collected.truncated === false, 'Artifact collection is incomplete.');
      const branch = await git.branchOf(current.node.git.worktreePath);
      current = running(entry); check(branch === current.node.git.branch, 'Host branch changed before commit.');
      const commit = await git.commitWorktree(current.project, current.node, `sandbox(${current.node.id}): ${current.node.title ?? current.node.id}`);
      current = running(entry);
      const afterBranch = await git.branchOf(current.node.git.worktreePath);
      current = running(entry); check(afterBranch === current.node.git.branch, 'Host branch changed during commit.');
      const usage = await worker.usage(entry.sessionId);
      running(entry);
      await change(entry, 'node/completed', n => {
        running(entry);
        check(!uncertain(n.sandbox), 'Uncertain execution cannot be reported completed.');
        if (Object.values(n.sandbox.operations ?? {}).some(row => row.action === 'exec'
          && (row.result?.exitCode !== 0 || row.result?.success !== true || row.result?.truncated !== false))) report.success = false;
        n.status = 'completed'; n.report = clone(report); n.artifacts = clone(collected);
        n.git = { ...n.git, headCommit: commit.head }; n.usage = clone(usage);
        endAttempt(n, 'completed', result.stopReason);
      });
      await cleanup(entry);
      try { onTerminated?.(entry.projectId, entry.nodeId, null); } catch { /* advisory */ }
    } catch (error) {
      if (entry.phase !== 'terminating') {
        try {
          running(entry, false);
          if (clock() >= entry.deadlineAt) { await terminateEntry(entry, 'timeout'); return; }
          await change(entry, 'node/failed', n => { n.status = 'failed'; n.error = { code: 'SANDBOX_RUN_FAILED', message: String(error.message ?? error).slice(0, 2000) }; endAttempt(n, 'failed', result?.stopReason ?? 'failed'); });
          await cleanup(entry);
          try { onTerminated?.(entry.projectId, entry.nodeId, null); } catch { /* advisory */ }
        } catch { /* Stale completions cannot mutate or release a newer owner. */ }
      }
    } finally {
      if (entry.phase !== 'terminating') { await releaseHandles(entry); forget(entry); }
    }
  }
  async function start(projectId, nodeId, options = {}) {
    check(!disposed, 'Sandbox runtime is disposed.');
    const initial = snapshot(projectId, nodeId), n = initial.node;
    check(isSandbox(n) && n.execution?.driver === 'dsh', 'Node is not a supported sandbox worker.');
    check(n.kind !== 'merge' && !options.message && !options.continue && !options.resume, 'Sandbox merge and continuation are unsupported.');
    check(n.status === 'planned' && !active.has(keyOf(projectId, nodeId)), 'Sandbox node is not startable.');
    if (!options.lease) return admission.request(projectId, nodeId, options);
    const lease = clone(options.lease);
    check(lease.broker === 'sandbox-admission' && lease.projectId === projectId && lease.nodeId === nodeId
      && lease.profile === n.execution.sandboxProfile && lease.forAttempt === (n.currentAttempt ?? 0) + 1
      && typeof lease.launchGeneration === 'string' && isDeepStrictEqual(n.admission, lease)
      && n.claim?.leaseId === lease.leaseId && (!options.decisionId || n.claim.decisionId === options.decisionId), 'Sandbox admission scope is invalid.');
    check(await admission.verify(initial.project, n, lease, options.decisionId), 'Sandbox admission was not verified.');
    const entry = { key: keyOf(projectId, nodeId), projectId, nodeId, lease, execution: clone(n.execution),
      attempt: n.currentAttempt, sessionId: n.sessionId, anchorSessionId: n.anchorSessionId, claim: clone(n.claim), needs: clone(n.needs), timeboxMs: n.timeboxMs,
      controller: new AbortController(),
      phase: 'preflight', heartbeatAt: -Infinity, heartbeat: null, bindingId: null, anchor: null, activation: null };
    own(entry);
    check(!active.has(entry.key), 'Sandbox start is already in progress.');
    active.set(entry.key, entry);
    try {
      let preflight;
      try { preflight = await backend.preflight(lease.profile, { signal: entry.controller.signal }); }
      catch (error) { preflight = { ready: false, blockers: [String(error.code ?? 'SANDBOX_PREFLIGHT') + ': ' + String(error.message ?? error).slice(0, 1000)] }; }
      let current = own(entry);
      check(!entry.controller.signal.aborted && current.node.status === 'planned', 'Preflight owner was cancelled.');
      if (preflight?.ready !== true) {
        await change(entry, 'node/sandbox_gate', node => { node.sandboxGate = { profile: lease.profile, code: 'PREFLIGHT_BLOCKED', blockers: clone(preflight?.blockers ?? ['preflight not ready']), at: clock(), retryable: false }; });
        forget(entry); return response(entry, 'held', { code: 'PREFLIGHT_BLOCKED' });
      }
      check(!current.node.sandbox || (current.node.sandbox.verifiedClean === true && !uncertain(current.node.sandbox)), 'Existing sandbox ownership is unresolved.');
      const selection = await worker.select(current.project, current.node);
      current = own(entry); check(current.node.status === 'planned' && !entry.controller.signal.aborted, 'Model selection owner changed.');
      const timebox = current.node.timeboxMs ?? current.project.config?.nodeTimeoutMinutes * 60000;
      check(Number.isInteger(timebox) && timebox > 0 && timebox <= 7080000, 'Invalid fixed sandbox timebox.');
      const now = clock(), sessionId = randomUUID(), anchorSessionId = randomUUID();
      const deadlineAt = Math.min(now + timebox, Number.isFinite(lease.hardEndAt) ? lease.hardEndAt : Infinity);
      check(deadlineAt > now, 'Sandbox admission deadline elapsed.');
      await change(entry, 'node/started', node => {
        node.currentAttempt = (node.currentAttempt ?? 0) + 1;
        if (Object.hasOwn(node, 'attempt')) node.attempt = node.currentAttempt;
        node.sessionId = sessionId; node.anchorSessionId = anchorSessionId;
        node.status = 'running'; node.admission = clone(lease); node.modelResolved = clone(selection);
        node.resourcesHeld = Object.fromEntries(Object.entries(node.needs ?? {}).filter(([key]) => key !== 'machines'));
        node.deadlineAt = deadlineAt;
        node.timestamps = { ...(node.timestamps ?? {}), startedAt: now, lastActivityAt: now };
        node.attempts = [...(node.attempts ?? []), { attempt: node.currentAttempt, sessionId, anchorSessionId, startedAt: now, status: 'running' }];
        delete node.sandboxGate; delete node.dispatchHold; delete node.resourceWait; delete node.error; delete node.termination; delete node.report;
      });
      entry.attempt = lease.forAttempt; entry.sessionId = sessionId; entry.anchorSessionId = anchorSessionId;
      entry.deadlineAt = deadlineAt; entry.phase = 'preparing';
      current = running(entry);
      if (admission.beforeEffects) {
        const marker = await admission.beforeEffects(projectId, nodeId, clone(lease));
        current = running(entry);
        check(marker?.ok === true, 'Shared Host effect intent was not confirmed.');
      }
      const worktree = await git.ensureWorktree(current.project, current.node);
      running(entry);
      await change(entry, 'node/sandbox_worktree', node => { node.git = { ...node.git, worktreePath: worktree.worktreePath }; });
      current = running(entry); entry.worktreePath = current.node.git.worktreePath; entry.branch = current.node.git.branch;
      const prepared = await backend.prepare(current.project, current.node, { signal: entry.controller.signal });
      current = running(entry);
      check(prepared?.binding?.bindingId === current.node.sandbox?.bindingId && current.node.sandbox.attempt === entry.attempt
        && current.node.sandbox.sessionId === entry.sessionId && current.node.sandbox.profile === lease.profile, 'Prepare returned a stale binding.');
      entry.bindingId = current.node.sandbox.bindingId;
      if (prepared.status === 'queued') {
        check(current.node.sandbox.verifiedClean === true && !uncertain(current.node.sandbox), 'NO_CAPACITY lacks verified clean release.');
        await change(entry, 'node/sandbox_queued', node => {
          node.status = 'planned'; endAttempt(node, 'planned', 'no_capacity');
          delete node.resourcesHeld; node.deadlineAt = null;
          node.resourceWait = { backend: 'opensandbox', code: 'NO_CAPACITY', since: clock(), retryAfter: clock() + 5000 };
        });
        forget(entry); return response(entry, 'queued', { code: 'NO_CAPACITY', verifiedClean: true, retryable: true });
      }
      check(prepared.status === 'ready' && current.node.sandbox.state === 'ready' && current.node.sandbox.verifiedClean === false, 'Sandbox is not ready.');
      const anchor = await worker.anchor(current.project, current.node);
      entry.anchor = anchor; entry.anchorNode = clone(current.node);
      current = running(entry);
      const activation = await startActivation(ctx, {
        provider: 'spawn', label: `sandbox/${projectId}/${nodeId}`, delivery: 'caller', signal: entry.controller.signal, childId: entry.sessionId,
        request: { parent: anchor, cwd: current.node.git.worktreePath, agentPreset: 'lab-sandbox-worker-v2', agentOptions: worker.options(selection), outputSchema: worker.schema,
          prompt: [{ type: 'text', text: `${current.node.prompt ?? current.node.title ?? current.node.id}\n\n${prepared.prompt ?? ''}\nReturn the required structured report. Preserve failure: nonzero/truncated or uncertain execution is not success. Never replay an unknown operation.` }] },
      });
      entry.activation = activation;
      running(entry);
      entry.phase = 'running';
      entry.done = Promise.resolve(activation.result).then(result => finish(entry, result), error => finish(entry, undefined, error));
      entry.done.catch(() => {});
      return response(entry, 'started');
    } catch (error) {
      if (entry.terminating) {
        await releaseHandles(entry);
        return response(entry, 'held', { code: 'CANCELLED' });
      }
      try {
        const current = own(entry);
        if (current.node.status === 'running') {
          if (clock() >= entry.deadlineAt) return await terminateEntry(entry, 'timeout');
          await change(entry, 'node/failed', node => { node.status = 'failed'; node.error = { code: error.code ?? 'SANDBOX_START_FAILED', message: String(error.message ?? error).slice(0, 2000) }; endAttempt(node, 'failed', 'start_failed'); });
          await cleanup(entry);
          try { onTerminated?.(entry.projectId, entry.nodeId, null); } catch { /* advisory */ }
        } else await change(entry, 'node/sandbox_gate', node => { node.sandboxGate = { profile: lease.profile, code: 'START_BLOCKED', blockers: [String(error.message ?? error).slice(0, 1000)], at: clock(), retryable: false }; });
      } catch { /* Cancellation or replacement owns the durable state now. */ }
      await releaseHandles(entry); forget(entry);
      return response(entry, 'held', { code: error.code ?? 'SANDBOX_START_FAILED' });
    }
  }
  async function terminate(projectId, nodeId, kind, payload = {}) {
    check(['cancel', 'timeout', 'failure', 'resource_lost', 'dispose'].includes(kind), 'Sandbox preemption/continuation is unsupported.');
    const entry = active.get(keyOf(projectId, nodeId));
    if (!entry) return null;
    return terminateEntry(entry, kind, payload);
  }
  async function tick() {
    if (disposed || ticking) return;
    ticking = true;
    try {
      if (clock() - orphanScanAt >= ORPHAN_SCAN_MS) { orphanScanAt = clock(); await sweepOrphanBindings(clock()); }
      for (const entry of [...active.values()]) {
        if (!['preparing', 'running', 'finishing'].includes(entry.phase)) continue;
        let current;
        try { current = running(entry, false); } catch { continue; }
        if (clock() >= Math.min(entry.deadlineAt, Number.isFinite(current.node.deadlineAt) ? current.node.deadlineAt : entry.deadlineAt)) { await terminateEntry(entry, 'timeout'); continue; }
        if (entry.phase !== 'running' || entry.heartbeat || clock() - entry.heartbeatAt < 30000) continue;
        entry.heartbeatAt = clock();
        const beatCall = (async () => {
          try {
            const beat = await backend.heartbeat(current.project, current.node);
            running(entry);
            if (beat?.skipped === true && beat.reason === 'operation_in_progress') return;
            check(beat?.live === true, 'Sandbox heartbeat did not prove liveness.');
          } catch {
            try { running(entry, false); await terminateEntry(entry, clock() >= entry.deadlineAt ? 'timeout' : 'resource_lost'); } catch { /* stale */ }
          } finally {
            if (entry.heartbeat === beatCall) entry.heartbeat = null;
          }
        })();
        entry.heartbeat = beatCall;
        beatCall.catch(() => {});
      }
    } finally { ticking = false; }
  }
  async function pumpLeases() {
    if (disposed || pumping) return;
    pumping = true;
    try {
      for (const project of store.listProjects()) for (const node of store.listNodes(project.id)) {
        if (!isSandbox(node) || node.status !== 'planned' || node.claim || node.admission || node.resourceWait?.backend !== 'opensandbox'
          || node.resourceWait.retryAfter > clock() || sandboxAdmissionBlock(node) || active.has(keyOf(project.id, node.id))) continue;
        try { await start(project.id, node.id); } catch { /* No local fallback and no replay of a held attempt. */ }
      }
    } finally { pumping = false; }
  }
  async function sweepOrphanBindings(nowMs = clock()) {
    for (const project of store.listProjects()) {
      for (const stored of store.listNodes(project.id)) {
        if (!isSandbox(stored) || !['completed', 'failed', 'cancelled'].includes(stored.status)) continue;
        const binding = stored.sandbox;
        const physicallyClean = Boolean(
          binding
          && binding.state === 'released'
          && binding.verifiedClean === true
          && binding.cancelRequested !== true
          && !uncertain(binding),
        );
        const needsLogical = Boolean(
          stored.admission
          || stored.claim
          || stored.hostBudgetReservation
          || stored.resourcesHeld !== undefined
          || stored.sandboxGate
          || isSelfCleanupHold(stored.dispatchHold),
        );
        const key = keyOf(project.id, stored.id);
        if (physicallyClean && !needsLogical) {
          orphanRelease.delete(key);
          continue;
        }
        // A newer attempt owns the container only if it replaced the binding — which the
        // writer forbids while a binding is unclean — so a mismatch means another owner acts now.
        if (binding && (binding.attempt !== stored.currentAttempt || binding.sessionId !== stored.sessionId)) continue;
        if (active.has(key)) continue; // an in-flight cleanup already owns this attempt
        const terminalAt = Math.max(Number(stored.termination?.requestedAt ?? 0), Number(stored.timestamps?.completedAt ?? 0),
          Number(stored.timestamps?.updatedAt ?? 0), ...(stored.attempts ?? []).map(row => Number(row.endedAt ?? 0)));
        if (terminalAt !== 0 && nowMs - terminalAt < ORPHAN_GRACE_MS) continue;
        const backoff = orphanRelease.get(key);
        if (backoff && nowMs < backoff.nextAt) continue;
        try {
          // Stage 1: verify/drive physical sandbox release. Without durable
          // physical proof we MUST NOT clear logical admission or Host budget.
          if (!physicallyClean) {
            if (!binding) throw new Error('NO_CLEANUP_PROOF');
            const released = await backend.release(clone(project), clone(stored));
            if (released?.verifiedClean !== true) throw new Error(String(released?.code ?? 'SANDBOX_RELEASE_UNCONFIRMED'));
            await store.withProjectLock(project.id, async () => {
              const current = snapshot(project.id, stored.id), next = clone(current.node);
              if (!['completed', 'failed', 'cancelled'].includes(next.status) || active.has(key)
                || next.sandbox?.bindingId !== binding.bindingId || next.sandbox?.attempt !== binding.attempt
                || next.sandbox?.sessionId !== binding.sessionId) return;
              const proven = released.binding && released.binding.bindingId === binding.bindingId ? clone(released.binding) : clone(next.sandbox);
              if (uncertain(proven)) throw new Error('SANDBOX_OPERATIONS_UNCERTAIN');
              proven.state = 'released'; proven.verifiedClean = true; proven.cancelRequested = false;
              const set = { deadlineAt: null, sandbox: proven };
              const unset = ['resourcesHeld', 'sandboxGate'];
              if (isSelfCleanupHold(next.dispatchHold)) unset.push('dispatchHold');
              if (next.termination && next.termination.verifiedClean !== true) set.termination = { ...next.termination, verifiedClean: true };
              const result = await store.withWritePermit(() => kernel.executor.commitLocked(project.id, {
                actor: { kind: 'system', id: 'sandbox-runtime' }, causeId: `${stored.id}-a${next.currentAttempt ?? 0}`,
                expectedProjectRevision: current.project.revision, basis: next.rev,
                mutations: [{ op: 'node.update', nodeId: stored.id, set, unset, eventType: 'node/sandbox_physically_clean',
                  eventData: { reason: 'orphan binding release re-driven by the Host sweep', bindingId: binding.bindingId } }],
              }));
              if (result?.ok !== true) throw new Error(result?.message ?? 'Orphan cleanup commit rejected.');
            });
          }

          // Re-check durable physical proof before entering Stage 2 logical settlement.
          let currentSnap = snapshot(project.id, stored.id);
          let cur = currentSnap.node;
          if (!['completed', 'failed', 'cancelled'].includes(cur.status) || active.has(key)
            || cur.currentAttempt !== stored.currentAttempt || cur.sessionId !== stored.sessionId) continue;
          const provenPhysical = Boolean(
            cur.sandbox
            && cur.sandbox.state === 'released'
            && cur.sandbox.verifiedClean === true
            && cur.sandbox.cancelRequested !== true
            && !uncertain(cur.sandbox),
          );
          if (!provenPhysical) throw new Error('SANDBOX_PHYSICAL_PROOF_MISSING');

          // Stage 2a: before calling `admission.release`, clear any self-created
          // cleanup hold (`dispatchHold.reason === 'sandbox_held' && by === 'sandbox-runtime'`
          // from an earlier held release) once durable physical cleanliness is
          // proven — otherwise `sandboxAdmissionBlock` blocks `admission.release`
          // in a permanent loop. Non-cleanup holds and unknown operations stay intact.
          const selfCleanupHold = isSelfCleanupHold(cur.dispatchHold);
          if (selfCleanupHold || cur.resourcesHeld !== undefined || cur.sandboxGate) {
            await store.withProjectLock(project.id, async () => {
              const locked = snapshot(project.id, stored.id);
              const n = locked.node;
              if (!['completed', 'failed', 'cancelled'].includes(n.status) || active.has(key)
                || n.currentAttempt !== stored.currentAttempt || n.sessionId !== stored.sessionId
                || n.sandbox?.bindingId !== cur.sandbox.bindingId) return;
              if (!(n.sandbox?.state === 'released' && n.sandbox?.verifiedClean === true
                && n.sandbox?.cancelRequested !== true && !uncertain(n.sandbox))) {
                throw new Error('SANDBOX_PHYSICAL_PROOF_MISSING');
              }
              const unset = [];
              if (isSelfCleanupHold(n.dispatchHold)) unset.push('dispatchHold');
              if (n.resourcesHeld !== undefined) unset.push('resourcesHeld');
              if (n.sandboxGate !== undefined) unset.push('sandboxGate');
              if (unset.length === 0) return;
              const clearRes = await store.withWritePermit(() => kernel.executor.commitLocked(project.id, {
                actor: { kind: 'system', id: 'sandbox-runtime' }, causeId: `${stored.id}-a${n.currentAttempt ?? 0}`,
                expectedProjectRevision: locked.project.revision, basis: n.rev,
                mutations: [{ op: 'node.update', nodeId: stored.id, set: {}, unset, eventType: 'node/sandbox_hold_cleared',
                  eventData: { reason: 'physical cleanup verified; clearing prior cleanup hold before admission release', bindingId: n.sandbox.bindingId } }],
              }));
              if (clearRes?.ok !== true) throw new Error(clearRes?.message ?? 'Orphan cleanup-hold clear commit rejected.');
            });
            cur = snapshot(project.id, stored.id).node;
          }

          // Stage 2b: release raw admission permit and clear logical admission/claim fields.
          if (cur.admission || cur.claim) {
            if (cur.admission) {
              if (!admission?.release) throw new Error('ADMISSION_RELEASE_UNAVAILABLE');
              const permit = await admission.release(project.id, clone(cur.admission));
              if (permit?.released !== true) throw new Error(String(permit?.reason ?? 'ADMISSION_RELEASE_UNCONFIRMED'));
            }
            await store.withProjectLock(project.id, async () => {
              const locked = snapshot(project.id, stored.id);
              const n = locked.node;
              if (!['completed', 'failed', 'cancelled'].includes(n.status) || active.has(key)
                || n.currentAttempt !== stored.currentAttempt || n.sessionId !== stored.sessionId) return;
              const unset = [];
              if (n.admission !== undefined) unset.push('admission');
              const mutations = [
                ...(n.claim ? [{ op: 'node.releaseClaim', nodeId: stored.id, ...(n.claim.decisionId ? { decisionId: n.claim.decisionId } : {}), reason: 'sandbox_clean' }] : []),
                ...(unset.length > 0 ? [{ op: 'node.update', nodeId: stored.id, set: {}, unset, eventType: 'node/sandbox_released' }] : []),
              ];
              if (mutations.length === 0) return;
              const res = await store.withWritePermit(() => kernel.executor.commitLocked(project.id, {
                actor: { kind: 'system', id: 'sandbox-runtime' }, causeId: `${stored.id}-a${n.currentAttempt ?? 0}`,
                expectedProjectRevision: locked.project.revision, basis: n.rev,
                mutations,
              }));
              if (res?.ok !== true) throw new Error(res?.message ?? 'Orphan logical release commit rejected.');
            });
          }

          // Stage 2c: finalize remaining Host budget reservation (including cold-restart
          // recovery where admission/claim were already cleared before restart).
          cur = snapshot(project.id, stored.id).node;
          if (!['completed', 'failed', 'cancelled'].includes(cur.status) || active.has(key)
            || cur.currentAttempt !== stored.currentAttempt || cur.sessionId !== stored.sessionId) continue;
          if (cur.hostBudgetReservation) {
            if (!admission?.finalize) throw new Error('ADMISSION_FINALIZE_UNAVAILABLE');
            const final = await admission.finalize(project.id, stored.id);
            if (final?.released !== true) throw new Error(String(final?.reason ?? 'ADMISSION_FINALIZE_UNCONFIRMED'));
          }
          orphanRelease.delete(key);
        } catch (error) {
          const fails = (backoff?.fails ?? 0) + 1;
          orphanRelease.set(key, { nextAt: nowMs + Math.min(10 * 60_000, ORPHAN_SCAN_MS * 2 ** Math.min(fails, 5)), fails,
            lastError: String(error?.message ?? error).slice(0, 300) });
        }
      }
    }
    if (orphanRelease.size > 64) for (const [k, row] of orphanRelease) if (row.nextAt < nowMs - 3600_000) orphanRelease.delete(k);
  }
  async function dispose() {
    disposed = true;
    await Promise.all([...active.values()].map(entry => terminateEntry(entry, 'dispose').catch(() => {})));
  }
  return { isSandbox, has: (projectId, nodeId) => active.has(keyOf(projectId, nodeId)), start, terminate, tick, pumpLeases, dispose,
    sweepOrphanBindings, orphanBindings: () => [...orphanRelease].map(([key, row]) => ({ key, ...row })) };
}
