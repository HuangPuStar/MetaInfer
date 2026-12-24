/**
 * Executor: the single writer of Lab state (design rule G1).
 *
 * `commit()` applies a list of mutations atomically for one project:
 *   1. idempotency lookup;
 *   2. load a deep-copied working set (never mutate records the store returns);
 *   3. staleness check against the caller's `basis` revision;
 *   4. run every reducer (any MutationError rejects the whole commit, nothing is written);
 *   5. persist events FIRST (each carries redo `effects` and commit markers),
 *      then node/project records, then the project counters;
 *   6. update the projection and publish to the bus.
 *
 * Crash safety: if the process dies between steps 5 and its end, `recover()`
 * finds events beyond the persisted `counters.eventSeq`, redoes complete
 * commits and discards the tail of an incomplete one (those events were never
 * acknowledged to anyone, so they are not history).
 *
 * Callers that already hold `store.withProjectLock` (legacy code during the
 * migration, WP P1.7) must use `commitLocked`; `commit` takes the lock itself.
 */
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  DEFAULT_TRANSITIONS,
  MutationError,
  applyMutation,
  createWorkingSet,
  redoEffect,
} from './mutations.js';
import { currentCause } from './trace.js';
import { actorKeyOf, bindActorKeyProject, ensureActorKey, isIssuedActorKey } from './actors.js';

/** Actor kinds accepted by the single writer. Chief is a hierarchy actor. */
export const ACTOR_KINDS = new Set(['human', 'expert', 'dispatcher', 'mcp', 'system', 'chief', 'legacy']);
const IDEMPOTENCY_LIMIT = 10_000;
const KNOWN_EFFECT_OPS = new Set(['node.put', 'node.merge', 'node.delete', 'run.put', 'cycle.put', 'project.merge']);

function recoveryError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Derive touched node ids strictly from actual node-mutating effects in their
 * original order (deduplicated). `event.record` carrying a `nodeId` does not
 * mutate any node record and is therefore excluded.
 */
function nodeIdsFromCommitEvents(events) {
  const seen = new Set();
  for (const event of events) {
    for (const effect of event?.effects ?? []) {
      if (!isPlainObject(effect)) continue;
      if (effect.op === 'node.put') {
        const id = effect.nodeId ?? effect.node?.id;
        if (typeof id === 'string' && id.length > 0) seen.add(id);
      } else if (effect.op === 'node.merge' || effect.op === 'node.delete') {
        if (typeof effect.nodeId === 'string' && effect.nodeId.length > 0) seen.add(effect.nodeId);
      }
    }
  }
  return [...seen];
}

function validateCommitMeta(event, projectId) {
  const commit = event?.commit;
  if (!isPlainObject(commit)) {
    throw recoveryError('recovery_corrupt', `malformed commit metadata on event #${event?.seq} in ${projectId}`);
  }
  if (typeof commit.id !== 'string' || commit.id.length === 0) {
    throw recoveryError('recovery_corrupt', `missing commit.id on event #${event?.seq} in ${projectId}`);
  }
  if (!Number.isSafeInteger(commit.size) || commit.size < 1) {
    throw recoveryError('recovery_corrupt', `invalid commit.size on event #${event?.seq} in ${projectId}`);
  }
  if (!Number.isSafeInteger(commit.index) || commit.index < 0 || commit.index >= commit.size) {
    throw recoveryError('recovery_corrupt', `invalid commit.index on event #${event?.seq} in ${projectId}`);
  }
  if (!Number.isSafeInteger(event.revision) || event.revision < 0) {
    throw recoveryError('recovery_corrupt', `invalid revision on commit event #${event?.seq} in ${projectId}`);
  }
  return commit;
}

function hasForeignRecordProjectId(value, projectId) {
  // Consistent legacy compatibility across store, commit, and recovery:
  // omitted / null / empty-string `projectId` on put records is allowed, while
  // any non-string or foreign non-empty `projectId` is rejected.
  if (value === undefined || value === null || value === '') return false;
  return typeof value !== 'string' || value !== projectId;
}

/**
 * Unified effect validator shared by BOTH commit preflight (before the first
 * `appendEvent`) and crash recovery (`recoverLocked`) so `commit()` can never
 * write a redo log that `recover()` refuses to replay.
 */
function validateCommitEffects(projectId, event, store, { phase = 'recover' } = {}) {
  const isCommit = phase === 'commit';
  const fail = (commitCode, recoveryCode, message) => {
    if (isCommit) throw new MutationError(commitCode, message);
    throw recoveryError(recoveryCode, message);
  };
  const label = event?.seq !== undefined ? `event #${event.seq}` : `event "${event?.type ?? 'unknown'}"`;
  if (event.effects !== undefined && !Array.isArray(event.effects)) {
    fail('invalid_mutation', 'recovery_corrupt', `non-array effects on ${label} in ${projectId}`);
  }
  const effects = event.effects ?? [];
  for (const effect of effects) {
    if (!isPlainObject(effect)) {
      fail('invalid_mutation', 'recovery_corrupt', `malformed effect on ${label} in ${projectId}`);
    }
    if (!KNOWN_EFFECT_OPS.has(effect.op)) {
      fail('invalid_mutation', 'recovery_unknown_effect', `unknown effect "${effect.op}" on ${label} in ${projectId}`);
    }
    if (effect.op === 'node.put') {
      if (!isPlainObject(effect.node) || typeof effect.node.id !== 'string' || effect.node.id.length === 0) {
        fail('invalid_mutation', 'recovery_corrupt', `node.put on ${label} requires node object with non-empty id`);
      }
      if (effect.nodeId !== undefined && effect.nodeId !== null) {
        if (typeof effect.nodeId !== 'string' || effect.nodeId.length === 0 || effect.nodeId !== effect.node.id) {
          fail('invalid_mutation', 'recovery_corrupt', `node.put nodeId (${String(effect.nodeId)}) contradicts node.id (${effect.node.id}) on ${label}`);
        }
      }
    } else if (effect.op === 'node.merge') {
      if (typeof effect.nodeId !== 'string' || effect.nodeId.length === 0) {
        fail('invalid_mutation', 'recovery_corrupt', `node.merge on ${label} requires non-empty nodeId`);
      }
      if (effect.set !== undefined) {
        if (!isPlainObject(effect.set)) {
          fail('invalid_mutation', 'recovery_corrupt', `node.merge.set on ${label} must be a plain object`);
        }
        if (Object.prototype.hasOwnProperty.call(effect.set, 'id') && effect.set.id !== effect.nodeId) {
          fail('protected_field', 'recovery_corrupt', `node.merge on ${label} cannot rewrite node id`);
        }
      }
      if (effect.unset !== undefined) {
        if (!Array.isArray(effect.unset)) {
          fail('invalid_mutation', 'recovery_corrupt', `node.merge.unset on ${label} must be an array`);
        }
        for (const key of effect.unset) {
          if (typeof key !== 'string' || key.length === 0) {
            fail('invalid_mutation', 'recovery_corrupt', `node.merge.unset on ${label} contains invalid field name`);
          }
          if (key === 'id' || key === 'projectId') {
            fail('protected_field', 'recovery_corrupt', `node.merge on ${label} cannot unset protected field "${key}"`);
          }
        }
      }
    } else if (effect.op === 'node.delete') {
      if (typeof effect.nodeId !== 'string' || effect.nodeId.length === 0) {
        fail('invalid_mutation', 'recovery_corrupt', `node.delete on ${label} requires non-empty nodeId`);
      }
    } else if (effect.op === 'run.put') {
      if (!isPlainObject(effect.run) || typeof effect.run.id !== 'string' || effect.run.id.length === 0) {
        fail('invalid_mutation', 'recovery_corrupt', `run.put on ${label} requires run object with non-empty id`);
      }
    } else if (effect.op === 'cycle.put') {
      if (!isPlainObject(effect.cycle) || typeof effect.cycle.id !== 'string' || effect.cycle.id.length === 0) {
        fail('invalid_mutation', 'recovery_corrupt', `cycle.put on ${label} requires cycle object with non-empty id`);
      }
    } else if (effect.op === 'project.merge') {
      if (effect.set !== undefined && !isPlainObject(effect.set)) {
        fail('invalid_mutation', 'recovery_corrupt', `project.merge.set on ${label} must be a plain object`);
      }
      if (effect.set && Object.prototype.hasOwnProperty.call(effect.set, 'id') && effect.set.id !== projectId) {
        fail('protected_field', 'recovery_ownership_conflict', `project.merge on ${label} targets ${String(effect.set.id)}, expected ${projectId}`);
      }
    }
  }
  // Run store ownership validation first so real stores emit their canonical
  // `storage_ownership_conflict` on cross-project writes / key conflicts.
  if (typeof store.validateEventEffects === 'function') {
    store.validateEventEffects(projectId, effects);
  }
  // Unified ownership & identity checks across both commit and recovery:
  // - `node.merge` may NEVER blank/null/rewrite `projectId` to anything other
  //   than `projectId` (even when store ownership ignores empty strings).
  // - `node.put`/`run.put`/`cycle.put` allow omitted/null/empty `projectId`
  //   consistently for legacy compatibility, and reject non-string or foreign ids.
  for (const effect of effects) {
    if (effect.op === 'node.merge' && effect.set && Object.prototype.hasOwnProperty.call(effect.set, 'projectId') && effect.set.projectId !== projectId) {
      fail('protected_field', 'recovery_ownership_conflict', `node.merge on ${label} cannot set projectId to ${String(effect.set.projectId)} (expected ${projectId})`);
    }
    if (effect.op === 'node.put' && hasForeignRecordProjectId(effect.node.projectId, projectId)) {
      fail('invalid_mutation', 'recovery_ownership_conflict', `node.put on ${label} targets project ${String(effect.node.projectId)}, expected ${projectId}`);
    }
    if (effect.op === 'run.put' && hasForeignRecordProjectId(effect.run.projectId, projectId)) {
      fail('invalid_mutation', 'recovery_ownership_conflict', `run.put on ${label} targets project ${String(effect.run.projectId)}, expected ${projectId}`);
    }
    if (effect.op === 'cycle.put' && hasForeignRecordProjectId(effect.cycle.projectId, projectId)) {
      fail('invalid_mutation', 'recovery_ownership_conflict', `cycle.put on ${label} targets project ${String(effect.cycle.projectId)}, expected ${projectId}`);
    }
  }
}

function collectMutationCleanupCandidates(project, mutations) {
  const candidates = [];
  if (typeof project?.repo?.path === 'string' && project.repo.path.trim()) {
    candidates.push({ path: project.repo.path, kind: 'repo' });
  }
  if (typeof project?.repo?.gitDir === 'string' && project.repo.gitDir.trim()) {
    candidates.push({ path: project.repo.gitDir, kind: 'gitDir' });
  }
  if (typeof project?.repo?.worktreeRoot === 'string' && project.repo.worktreeRoot.trim()) {
    candidates.push({ path: project.repo.worktreeRoot, kind: 'root' });
  }
  if (!Array.isArray(mutations)) return candidates;
  for (const mutation of mutations) {
    if (!isPlainObject(mutation)) continue;
    const nodeWt = mutation.node?.git?.worktreePath;
    if (typeof nodeWt === 'string' && nodeWt.trim()) {
      candidates.push({ path: nodeWt, kind: 'worktree' });
    }
    const setWt = mutation.set?.git?.worktreePath;
    if (typeof setWt === 'string' && setWt.trim()) {
      candidates.push({ path: setWt, kind: 'worktree' });
    }
    const setRepoPath = mutation.set?.repo?.path;
    if (typeof setRepoPath === 'string' && setRepoPath.trim()) {
      candidates.push({ path: setRepoPath, kind: 'repo' });
    }
    const setRepoGitDir = mutation.set?.repo?.gitDir;
    if (typeof setRepoGitDir === 'string' && setRepoGitDir.trim()) {
      candidates.push({ path: setRepoGitDir, kind: 'gitDir' });
    }
    const setWtRoot = mutation.set?.repo?.worktreeRoot;
    if (typeof setWtRoot === 'string' && setWtRoot.trim()) {
      candidates.push({ path: setWtRoot, kind: 'root' });
    }
  }
  return candidates;
}

function collectEffectPathCandidates(events) {
  const candidates = [];
  if (!Array.isArray(events)) return candidates;
  for (const event of events) {
    for (const effect of event?.effects ?? []) {
      if (!isPlainObject(effect)) continue;
      if (effect.op === 'node.put') {
        const wt = effect.node?.git?.worktreePath;
        if (typeof wt === 'string' && wt.trim()) candidates.push({ path: wt, kind: 'worktree' });
      } else if (effect.op === 'node.merge') {
        const wt = effect.set?.git?.worktreePath;
        if (typeof wt === 'string' && wt.trim()) candidates.push({ path: wt, kind: 'worktree' });
      } else if (effect.op === 'project.merge') {
        const repoPath = effect.set?.repo?.path;
        if (typeof repoPath === 'string' && repoPath.trim()) candidates.push({ path: repoPath, kind: 'repo' });
        const repoGitDir = effect.set?.repo?.gitDir;
        if (typeof repoGitDir === 'string' && repoGitDir.trim()) candidates.push({ path: repoGitDir, kind: 'gitDir' });
        const wtRoot = effect.set?.repo?.worktreeRoot;
        if (typeof wtRoot === 'string' && wtRoot.trim()) candidates.push({ path: wtRoot, kind: 'root' });
      }
    }
  }
  return candidates;
}

function collectRecoveryPathCandidates(working, nodes) {
  const candidates = [];
  if (typeof working?.repo?.path === 'string' && working.repo.path.trim()) {
    candidates.push({ path: working.repo.path, kind: 'repo' });
  }
  if (typeof working?.repo?.gitDir === 'string' && working.repo.gitDir.trim()) {
    candidates.push({ path: working.repo.gitDir, kind: 'gitDir' });
  }
  if (typeof working?.repo?.worktreeRoot === 'string' && working.repo.worktreeRoot.trim()) {
    candidates.push({ path: working.repo.worktreeRoot, kind: 'root' });
  }
  if (nodes instanceof Map) {
    for (const node of nodes.values()) {
      const wt = node?.git?.worktreePath;
      if (typeof wt === 'string' && wt.trim()) candidates.push({ path: wt, kind: 'worktree' });
    }
  }
  return candidates;
}

function normalizeActor(actor) {
  if (!actor || typeof actor !== 'object') throw new MutationError('invalid_commit', 'actor is required');
  if (!ACTOR_KINDS.has(actor.kind)) throw new MutationError('invalid_commit', `unknown actor kind ${actor.kind}`);
  if (typeof actor.id !== 'string' || !actor.id) throw new MutationError('invalid_commit', 'actor.id is required');
  // The display id is not normalized. The opaque key is the identity and is
  // preserved from the Host registration boundary; trusted inline system actors
  // get a Host-minted key. An unregistered key is a forged credential, not an
  // identity, and is rejected instead of being adopted.
  const supplied = actorKeyOf(actor);
  if (supplied && !isIssuedActorKey(supplied)) {
    throw new MutationError('caller_supplied_actor_key', 'actorKey is not in the Host registry; commits cannot adopt caller-supplied identities');
  }
  const actorKey = supplied ?? ensureActorKey(actor);
  return { kind: actor.kind, id: actor.id, actorKey };
}

/**
 * @param {object} deps
 * @param {object} deps.store ProjectStore from host/store.js
 * @param {() => number} [deps.clock]
 * @param {object} [deps.projection] receives `applyCommit(projectId, result)`
 * @param {object} [deps.bus] receives `publish(events)`
 * @param {object} [deps.transitions] status transition table override
 * @param {(error: unknown) => void} [deps.onError] reporter for post-commit hook failures
 */
export function createExecutor({ store, clock = Date.now, projection = null, bus = null, transitions = DEFAULT_TRANSITIONS, onError = () => {} }) {
  /** projectId -> Map(idempotencyKey -> immutable JSON snapshot); bounded, insertion-ordered. */
  const idempotency = new Map();
  /** Projects whose redo tail has been verified clean in this process. */
  const recoveredProjects = new Set();
  /** Projects whose recovered state landed on disk while projection reload failed. */
  const pendingProjectionRefresh = new Set();

  function rememberIdempotent(projectId, key, result) {
    if (typeof key !== 'string' || key.length === 0) return;
    let map = idempotency.get(projectId);
    if (!map) { map = new Map(); idempotency.set(projectId, map); }
    const snapshot = JSON.stringify(result);
    if (map.has(key)) map.delete(key);
    map.set(key, snapshot);
    if (map.size > IDEMPOTENCY_LIMIT) map.delete(map.keys().next().value);
  }

  function lookupIdempotent(projectId, key) {
    if (typeof key !== 'string' || key.length === 0) return null;
    const cached = idempotency.get(projectId)?.get(key);
    if (cached) return { ...JSON.parse(cached), replayed: true };
    if (typeof store.findIdempotency === 'function') {
      const persisted = store.findIdempotency(projectId, key);
      if (persisted && persisted.ok === true && Array.isArray(persisted.events)) {
        const reconstructed = {
          ok: true,
          commitId: persisted.commitId,
          revision: persisted.revision,
          events: persisted.events,
          nodeIds: nodeIdsFromCommitEvents(persisted.events),
        };
        rememberIdempotent(projectId, key, reconstructed);
        return { ...structuredClone(reconstructed), replayed: true };
      }
    }
    return null;
  }

  function reloadProjectionIfLoaded(projectId) {
    if (!projection) return;
    if (typeof projection.reloadIfLoaded === 'function') {
      projection.reloadIfLoaded(projectId);
      return;
    }
    if (typeof projection.isLoaded === 'function') {
      if (projection.isLoaded(projectId)) projection.load(projectId);
      return;
    }
    // Back-compat for minimal projection doubles that expose load() + revision()
    // without isLoaded(): probe whether loaded without implicitly loading.
    if (typeof projection.revision === 'function' && typeof projection.load === 'function') {
      let loaded = false;
      try {
        projection.revision(projectId);
        loaded = true;
      } catch {
        loaded = false;
      }
      if (loaded) projection.load(projectId);
    }
  }

  function reject(code, message, extra = {}) {
    return { ok: false, code, message, ...extra };
  }

  /**
   * Apply a commit while the caller holds the project lock (and write permit
   * under strictWrites). Lazily recovers an unrecovered project BEFORE reading
   * the authoritative project record, checking idempotency, or evaluating CAS.
   * @param {string} projectId
   * @param {object} spec
   * @param {{kind: string, id: string}} spec.actor
   * @param {Array<object>} spec.mutations
   * @param {number} [spec.basis] revision the caller based its decision on
   * @param {boolean} [spec.allowStale] skip the staleness check (system repairs only)
   * @param {string} [spec.idempotencyKey]
   * @param {string} [spec.causeId] id of the event/activation/intent that caused this commit
   * @param {string} [spec.activationId] expert/dispatcher activation that produced it
   * @param {Array<object>} [spec.evidence]
   */
  async function commitLocked(projectId, spec) {
    if (typeof store.withWritePermit === 'function') {
      return store.withWritePermit(() => commitLockedBody(projectId, spec));
    }
    return commitLockedBody(projectId, spec);
  }

  async function commitLockedBody(projectId, spec) {
    let actor;
    try {
      actor = normalizeActor(spec?.actor);
      bindActorKeyProject(actor.actorKey, projectId);
    } catch (error) {
      return reject(error.code, error.message);
    }
    if (!Array.isArray(spec.mutations) || spec.mutations.length === 0) {
      return reject('invalid_commit', 'mutations must be a non-empty array');
    }

    // Reject explicit outer mutation.nodeId contradicting inner mutation.node.id
    // before recovery, staleness, or reducer evaluation (while keeping
    // legitimately omitted outer nodeId compatible).
    for (const mutation of spec.mutations) {
      if ((mutation?.op === 'node.put' || mutation?.op === 'node.create')
        && mutation.nodeId !== undefined && mutation.nodeId !== null
        && typeof mutation.node?.id === 'string' && mutation.node.id.length > 0
        && mutation.nodeId !== mutation.node.id) {
        return reject(
          'invalid_mutation',
          `mutation.nodeId (${mutation.nodeId}) contradicts mutation.node.id (${mutation.node.id})`,
        );
      }
    }

    // Block commits that try to claim a worktree/repo path while an earlier
    // deletion is actively removing that same path (O(1) no-op when idle).
    if (typeof store.findActiveCleanupPath === 'function') {
      const cleanupCandidates = collectMutationCleanupCandidates(null, spec.mutations);
      const conflictPath = cleanupCandidates.length > 0 ? store.findActiveCleanupPath(cleanupCandidates) : null;
      if (conflictPath) {
        return reject('path_cleanup_in_progress', `worktree cleanup is currently in progress for ${conflictPath}`);
      }
    }

    if (!store.getProject(projectId)) return reject('not_found', `project ${projectId} does not exist`);

    if (!recoveredProjects.has(projectId) || pendingProjectionRefresh.has(projectId)) {
      await recoverLocked(projectId);
    }

    // Re-read the project AFTER recovery so revision, counters, idempotency,
    // basis, and reducers observe the recovered durable state.
    const stored = store.getProject(projectId);
    if (!stored) return reject('not_found', `project ${projectId} does not exist`);

    const replayed = lookupIdempotent(projectId, spec.idempotencyKey);
    if (replayed) return replayed;

    const ws = createWorkingSet(
      stored,
      (nodeId) => store.getNode(projectId, nodeId),
      typeof store.getRun === 'function' ? (runId) => store.getRun(projectId, runId) : null,
    );
    const baseRevision = stored.revision ?? 0;
    if (Number.isInteger(spec.expectedProjectRevision) && baseRevision !== spec.expectedProjectRevision) {
      return reject('stale_basis', `project revision changed since authorization (expected ${spec.expectedProjectRevision}, actual ${baseRevision})`, { revision: baseRevision });
    }

    if (Number.isFinite(spec.basis) && !spec.allowStale) {
      const conflicts = [];
      for (const mutation of spec.mutations) {
        const targetNodeId = mutation?.nodeId
          ?? ((mutation?.op === 'node.put' || mutation?.op === 'node.create') ? mutation?.node?.id : null);
        if (!targetNodeId) continue;
        const node = ws.getNode(targetNodeId);
        if (node && (node.rev ?? 0) > spec.basis) conflicts.push({ nodeId: node.id, rev: node.rev });
      }
      if (conflicts.length > 0) {
        return reject('stale', 'targets changed after the caller\'s basis revision', { stale: true, conflicts, revision: baseRevision });
      }
    }

    const now = clock();
    // The cause pointer travels with the mutation so a node can answer "what made
    // me" without scanning the event log (usability A1).
    const ctx = { actor, now, transitions, causeId: spec.causeId ?? null };
    const produced = [];
    try {
      for (const mutation of spec.mutations) produced.push(...applyMutation(ws, mutation, ctx));
    } catch (error) {
      if (error instanceof MutationError) return reject(error.code, error.message, error.detail ? { detail: error.detail } : {});
      throw error;
    }

    const revision = baseRevision + 1;
    const commitId = `cmt-${randomUUID().slice(0, 12)}`;
    const project = ws.project;
    project.revision = revision;
    const touchedNodeIds = ws.touchedNodeIds();
    for (const nodeId of touchedNodeIds) {
      const node = ws.peekNode(nodeId);
      if (node) node.rev = revision;
    }
    // A pure-record commit still produces an event so the revision bump is explained.
    const events = produced.length > 0 ? produced : [{ type: 'kernel/noop', data: {}, effects: [] }];

    // Pre-validate EVERY event's effects using the EXACT SAME rules recovery
    // uses BEFORE appending the first redo event so a commit can never write
    // events that recovery would refuse, and rejected multi-mutation batches
    // leave zero physical/confirmed events.
    try {
      for (const event of events) {
        validateCommitEffects(projectId, event, store, { phase: 'commit' });
      }
    } catch (error) {
      if (error instanceof MutationError) return reject(error.code, error.message, error.detail ? { detail: error.detail } : {});
      throw error;
    }

    // Bidirectional path guard: claim every repo/worktree path this commit
    // declares BEFORE emitting the first redo event so a concurrent
    // `deleteProject` either already owns the path (causing us to reject cleanly
    // with zero orphaned redo) OR observes our in-flight claim and skips removal.
    const commitPathCandidates = collectEffectPathCandidates(events);
    let pathClaim = null;
    if (commitPathCandidates.length > 0 && typeof store.acquirePathClaim === 'function') {
      pathClaim = store.acquirePathClaim(commitPathCandidates, { projectId });
      if (!pathClaim.ok) {
        return reject('path_cleanup_in_progress', `worktree cleanup is currently in progress for ${pathClaim.conflictPath}`);
      }
    }

    // Revoke the recovered marker AND arm pendingProjectionRefresh BEFORE the
    // very first append attempt so:
    //  - a crash where SQLite append landed before throwing forces recovery;
    //  - a crash where `saveProject` persisted before throwing (leaving an empty
    //    redo tail!) still refreshes any loaded projection before the next
    //    idempotency replay / CAS / delete / recover.
    const written = [];
    const hasIdempotencyKey = typeof spec.idempotencyKey === 'string' && spec.idempotencyKey.length > 0;
    try {
      recoveredProjects.delete(projectId);
      pendingProjectionRefresh.add(projectId);

      // 5a. events first: they are the redo log. Raw idempotencyKey is stored in
      // the private per-project SQLite index atomically with event #0 and never
      // leaked into public event payloads. Snapshot `data`, `effects`, and
      // `evidence` up front so mutating caller inputs after commit can never
      // pollute the in-memory idempotency cache, bus, or store records.
      const clonedEvidence = Array.isArray(spec.evidence) && spec.evidence.length > 0
        ? structuredClone(spec.evidence)
        : null;
      for (let index = 0; index < events.length; index += 1) {
        const event = events[index];
        const payload = {
          ...(event.nodeId ? { nodeId: event.nodeId } : {}),
          actor,
          causeId: spec.causeId ?? currentCause(),
          activationId: spec.activationId ?? null,
          basis: Number.isFinite(spec.basis) ? spec.basis : null,
          revision,
          commit: { id: commitId, index, size: events.length },
          data: structuredClone(event.data ?? {}),
          effects: (event.effects ?? []).map((effect) => (
            Array.isArray(effect?.unset) ? { ...effect, unset: [...effect.unset] } : effect
          )),
          ...(index === 0 && clonedEvidence ? { evidence: clonedEvidence } : {}),
        };
        const appendOptions = index === 0 && hasIdempotencyKey
          ? { idempotency: { key: spec.idempotencyKey, commitId, revision, size: events.length, nodeIds: touchedNodeIds } }
          : undefined;
        written.push(appendOptions
          ? await store.appendEvent(project, event.type, payload, appendOptions)
          : await store.appendEvent(project, event.type, payload));
      }
      // 5b. records. Deep-clone every persisted record so mutating returned
      // commit events or published bus events can never corrupt store memory.
      for (const event of events) {
        for (const effect of event.effects ?? []) {
          if (effect.op === 'run.put' && effect.run) await store.saveRun(projectId, structuredClone(effect.run));
          if (effect.op === 'cycle.put' && effect.cycle) await store.saveCycle(projectId, structuredClone(effect.cycle));
        }
      }
      for (const nodeId of touchedNodeIds) {
        if (ws.isDeleted(nodeId)) await store.deleteNode(projectId, nodeId, { revision });
        else await store.saveNode(projectId, structuredClone(ws.peekNode(nodeId)), { revision });
      }
      // 5c. project last: persisting counters.eventSeq acknowledges the commit.
      // `project` is already an exclusive deep copy from `createWorkingSet` with
      // zero references shared with `written` or caller inputs.
      await store.saveProject(project);
      recoveredProjects.add(projectId);
    } finally {
      pathClaim?.release?.();
    }

    // Every store record (`saveNode`/`saveRun`/`saveCycle`/`saveProject`) owns
    // an isolated clone; `projection.applyCommit` runs synchronously and clones
    // internally without mutating `written`; `rememberIdempotent` stores an
    // immutable JSON snapshot ONLY when an idempotencyKey is present; and `bus`
    // gets a fresh clone only when subscribers are attached (`bus.size !== 0`).
    const result = {
      ok: true,
      commitId,
      revision,
      events: written,
      nodeIds: [...touchedNodeIds],
    };
    if (hasIdempotencyKey) rememberIdempotent(projectId, spec.idempotencyKey, result);
    try {
      projection?.applyCommit(projectId, written);
      pendingProjectionRefresh.delete(projectId);
    } catch (error) {
      onError(error);
    }
    if (bus && (typeof bus.size !== 'number' || bus.size > 0)) {
      try {
        bus.publish(structuredClone(written));
      } catch (error) {
        onError(error);
      }
    }
    return result;
  }

  /**
   * Apply a commit, taking the project lock. The write permit makes the kernel
   * the only permitted writer when `kernel.strictWrites` is enabled: every store
   * mutation performed inside a commit inherits it.
   */
  function commit(projectId, spec) {
    return store.withProjectLock(projectId, () => (
      typeof store.withWritePermit === 'function'
        ? store.withWritePermit(() => commitLocked(projectId, spec))
        : commitLocked(projectId, spec)
    ));
  }

  /**
   * Ensure an unrecovered project's redo tail (or pending projection refresh)
   * has settled while the caller ALREADY holds `store.withProjectLock(projectId)`.
   * Hot path is O(1) with zero tail reads; slow path runs inside write permit
   * and propagates any recovery failure upward.
   */
  async function ensureRecoveredLocked(projectId) {
    if (typeof store.isProjectLocked === 'function' && store.isProjectLocked(projectId) !== true) {
      throw recoveryError('lock_required', `ensureRecoveredLocked(${projectId}) requires holding the project lock`);
    }
    if (!store.getProject(projectId)) return { redone: 0, discarded: 0 };
    if (recoveredProjects.has(projectId) && !pendingProjectionRefresh.has(projectId)) {
      return { redone: 0, discarded: 0 };
    }
    return typeof store.withWritePermit === 'function'
      ? store.withWritePermit(() => recoverLocked(projectId))
      : recoverLocked(projectId);
  }

  /**
   * On-demand recovery for callers that are about to inspect authoritative
   * durable state (e.g. before releasing a resource lease). Steady-state fast
   * path is O(1) with zero lock and zero tail scans; slow path acquires the
   * project lock & write permit, settles any redo tail + projection refresh,
   * and releases the lock before returning so external broker I/O never holds
   * the project lock.
   */
  async function ensureRecovered(projectId) {
    if (!store.getProject(projectId)) return { redone: 0, discarded: 0 };
    if (recoveredProjects.has(projectId) && !pendingProjectionRefresh.has(projectId)) {
      return { redone: 0, discarded: 0 };
    }
    if (typeof store.isProjectLocked === 'function' && store.isProjectLocked(projectId) === true) {
      return ensureRecoveredLocked(projectId);
    }
    return typeof store.withProjectLock === 'function'
      ? store.withProjectLock(projectId, () => ensureRecoveredLocked(projectId))
      : ensureRecoveredLocked(projectId);
  }

  function readDurableNode(projectId, nodeId) {
    if (typeof store.getNode !== 'function') return undefined;
    const node = store.getNode(projectId, nodeId);
    return node ? structuredClone(node) : undefined;
  }

  function listDurableNodes(projectId, { includeArchived = true } = {}) {
    if (typeof store.listNodes !== 'function') return [];
    const rows = store.listNodes(projectId, { includeArchived });
    return Array.isArray(rows) ? rows.map((row) => structuredClone(row)) : [];
  }

  function findDurableLeaseNodes(projectId, leaseId, { extraNodeIds = [], includeArchived = true } = {}) {
    if (typeof store.listNodes !== 'function') return [];
    const rows = store.listNodes(projectId, { includeArchived });
    if (!Array.isArray(rows) || rows.length === 0) return [];
    const extras = extraNodeIds.length > 0 ? new Set(extraNodeIds.filter(Boolean)) : null;
    const matched = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      if (
        (extras && extras.has(row.id))
        || (leaseId && (
          row.claim?.leaseId === leaseId
          || row.admission?.leaseId === leaseId
          || row.lease?.leaseId === leaseId
          || row.lease?.id === leaseId
          || row.hostBudgetReservation?.bound?.leaseId === leaseId
        ))
      ) {
        matched.push(structuredClone(row));
      }
    }
    return matched;
  }

  /**
   * Redo or discard events written after the last acknowledged commit.
   * Always scans the physical tail (never skipped by cached recovery flags).
   * Idempotent across retries, partial deletions, and partial record writes.
   * @returns {Promise<{redone: number, discarded: number}>}
   */
  async function recover(projectId) {
    return store.withProjectLock(projectId, () => (typeof store.withWritePermit === 'function'
      ? store.withWritePermit(() => recoverLocked(projectId))
      : recoverLocked(projectId)));
  }

  async function recoverLocked(projectId) {
    // Unmark first so any failure during recovery (even on a previously marked
    // project) blocks subsequent commits until recovery succeeds cleanly.
    recoveredProjects.delete(projectId);

    const project = store.getProject(projectId);
    if (!project) return { redone: 0, discarded: 0 };
    const acknowledged = project.counters?.eventSeq ?? 0;
    const readTail = typeof store.readEventsAfter === 'function'
      ? store.readEventsAfter
      : (typeof store.listEvents === 'function' ? store.listEvents : null);
    if (!readTail) {
      if (pendingProjectionRefresh.has(projectId)) {
        reloadProjectionIfLoaded(projectId);
        pendingProjectionRefresh.delete(projectId);
      }
      recoveredProjects.add(projectId);
      return { redone: 0, discarded: 0 };
    }
    const rawTail = readTail.call(store, projectId, acknowledged);
    if (!Array.isArray(rawTail)) {
      throw recoveryError('recovery_corrupt', `tail reader returned non-array for ${projectId}`);
    }

    // Validate raw physical tail rows without filtering out legacy/corrupt rows
    // first so no commit block can silently bridge across `commit: null`,
    // another commit, a seq gap, or corrupt metadata.
    const sorted = [...rawTail];
    for (const row of sorted) {
      if (!isPlainObject(row) || !Number.isSafeInteger(row.seq) || row.seq <= acknowledged) {
        throw recoveryError('recovery_corrupt', `invalid unconfirmed event row in ${projectId}: seq=${row?.seq}`);
      }
      if (typeof row.projectId === 'string' && row.projectId.length > 0 && row.projectId !== projectId) {
        throw recoveryError('recovery_ownership_conflict', `event #${row.seq} belongs to project ${row.projectId}, expected ${projectId}`);
      }
    }
    sorted.sort((a, b) => a.seq - b.seq);
    for (let index = 1; index < sorted.length; index += 1) {
      if (sorted[index].seq === sorted[index - 1].seq) {
        throw recoveryError('recovery_corrupt', `duplicate unconfirmed event seq #${sorted[index].seq} in ${projectId}`);
      }
    }

    if (sorted.length === 0) {
      if (pendingProjectionRefresh.has(projectId)) {
        reloadProjectionIfLoaded(projectId);
        pendingProjectionRefresh.delete(projectId);
      }
      recoveredProjects.add(projectId);
      return { redone: 0, discarded: 0 };
    }

    const baseRevision = Number.isSafeInteger(project.revision) && project.revision >= 0 ? project.revision : 0;

    // Preflight EVERY non-null commit row in the physical tail (both complete
    // blocks AND any to-be-discarded suffix) BEFORE deleting or writing anything
    // so malformed metadata, unknown effects, missing required fields, cross-
    // project ownership conflicts, or regressive revisions always fail closed
    // with zero storage side effects.
    for (const row of sorted) {
      if (row.commit === null || row.commit === undefined) continue;
      validateCommitMeta(row, projectId);
      if (row.revision <= baseRevision) {
        throw recoveryError(
          'recovery_corrupt',
          `regressive commit revision ${row.revision} on event #${row.seq} (confirmed revision ${baseRevision}) in ${projectId}`,
        );
      }
      validateCommitEffects(projectId, row, store);
    }

    // Parse physical-seq blocks:
    // - `commit === null || commit === undefined`: legacy/external non-commit row,
    //   always preserved untouched and never bridged across by a commit block.
    // - Valid complete block: contiguous slice of length `size` with identical
    //   `commit.id`, `commit.size`, `revision`, `index === 0..size-1`, and
    //   strictly adjacent physical `seq === firstSeq + index`.
    // - From the first incomplete commit onward, no later commit is redone; all
    //   remaining commit rows are collected for reverse-order deletion.
    const completeBlocks = [];
    const discardedEvents = [];
    const seenCommitIds = new Set();
    let truncated = false;
    let pos = 0;
    while (pos < sorted.length) {
      const first = sorted[pos];
      if (first.commit === null || first.commit === undefined) {
        pos += 1;
        continue;
      }
      const firstCommit = first.commit;
      if (truncated) {
        discardedEvents.push(first);
        pos += 1;
        continue;
      }
      const cid = firstCommit.id;
      const size = firstCommit.size;
      const rev = first.revision;
      const baseSeq = first.seq;
      let complete = firstCommit.index === 0 && !seenCommitIds.has(cid) && pos + size <= sorted.length;
      if (complete) {
        for (let k = 1; k < size; k += 1) {
          const row = sorted[pos + k];
          if (row.commit === null || row.commit === undefined) {
            complete = false;
            break;
          }
          const meta = row.commit;
          if (
            meta.id !== cid
            || meta.size !== size
            || meta.index !== k
            || row.revision !== rev
            || row.seq !== baseSeq + k
          ) {
            complete = false;
            break;
          }
        }
      }
      if (!complete) {
        truncated = true;
        discardedEvents.push(first);
        pos += 1;
        continue;
      }
      seenCommitIds.add(cid);
      completeBlocks.push({
        commitId: cid,
        revision: rev,
        events: sorted.slice(pos, pos + size),
      });
      pos += size;
    }

    // Enforce strictly increasing revision across consecutive complete blocks
    // and disallow regressive revisions in any discarded suffix after them.
    let expectedMinRev = baseRevision;
    for (const block of completeBlocks) {
      if (block.revision <= expectedMinRev) {
        throw recoveryError(
          'recovery_corrupt',
          `non-monotonic commit revision ${block.revision} after ${expectedMinRev} in ${projectId}`,
        );
      }
      expectedMinRev = block.revision;
    }
    for (const event of discardedEvents) {
      if (event.revision < expectedMinRev) {
        throw recoveryError(
          'recovery_corrupt',
          `regressive discarded commit revision ${event.revision} after ${expectedMinRev} in ${projectId}`,
        );
      }
    }

    if (completeBlocks.length === 0 && discardedEvents.length === 0) {
      if (pendingProjectionRefresh.has(projectId)) {
        reloadProjectionIfLoaded(projectId);
        pendingProjectionRefresh.delete(projectId);
      }
      recoveredProjects.add(projectId);
      return { redone: 0, discarded: 0 };
    }

    // Dry-run redo in memory BEFORE touching storage so any structural anomaly
    // fails closed without discarding or partially applying anything.
    const working = structuredClone(project);
    const nodes = new Map();
    const mutatedNodeIds = new Set();
    const runs = new Map();
    const cycles = new Map();
    const deleted = new Set();
    const target = {
      project: working,
      getNode(nodeId) {
        if (deleted.has(nodeId)) return undefined;
        if (!nodes.has(nodeId)) {
          const storedNode = store.getNode(projectId, nodeId);
          nodes.set(nodeId, storedNode ? structuredClone(storedNode) : undefined);
        }
        return nodes.get(nodeId);
      },
      putNode(node) {
        if (!isPlainObject(node) || typeof node.id !== 'string' || node.id.length === 0) {
          throw recoveryError('recovery_corrupt', `redo produced a node without a valid id in ${projectId}`);
        }
        deleted.delete(node.id);
        nodes.set(node.id, node);
        mutatedNodeIds.add(node.id);
      },
      deleteNode(nodeId) {
        nodes.delete(nodeId);
        deleted.add(nodeId);
        mutatedNodeIds.add(nodeId);
      },
      putRun(run) { runs.set(run.id, run); },
      putCycle(cycle) { cycles.set(cycle.id, cycle); },
    };

    let redone = 0;
    let lastSeq = acknowledged;
    let lastRevision = baseRevision;
    for (const block of completeBlocks) {
      for (const event of block.events) {
        for (const effect of event.effects ?? []) {
          redoEffect(target, effect, event.revision);
        }
        lastSeq = Math.max(lastSeq, event.seq);
        lastRevision = Math.max(lastRevision, event.revision ?? lastRevision);
        redone += 1;
      }
    }

    const discarded = discardedEvents.length;
    pendingProjectionRefresh.add(projectId);

    const recoveryCandidates = collectRecoveryPathCandidates(working, nodes);
    const recoveryClaim = recoveryCandidates.length > 0 && typeof store.acquirePathClaim === 'function'
      ? store.acquirePathClaim(recoveryCandidates, { projectId, allowDuringCleanup: true })
      : null;
    try {
      // Delete unconfirmed discarded suffix in REVERSE seq order so an
      // interruption mid-delete leaves the incomplete head intact and never lets
      // a subsequent complete block look promotable on retry.
      if (discarded > 0) {
        for (let index = discardedEvents.length - 1; index >= 0; index -= 1) {
          await store.deleteEventRecord?.(projectId, discardedEvents[index].seq);
        }
      }

      // Persist ONLY records whose current durable state differs, preventing
      // duplicate DAG WAL entries / change notifications on recovery retries.
      for (const nodeId of mutatedNodeIds) {
        if (deleted.has(nodeId)) {
          if (store.getNode(projectId, nodeId) !== undefined) {
            await store.deleteNode(projectId, nodeId, { revision: lastRevision });
          }
        } else {
          const node = nodes.get(nodeId);
          if (!node) continue;
          const existing = store.getNode(projectId, nodeId);
          if (!existing || !isDeepStrictEqual(existing, node)) {
            const nodeRev = Number.isInteger(node.rev) ? node.rev : lastRevision;
            await store.saveNode(projectId, structuredClone(node), { revision: nodeRev });
          }
        }
      }
      for (const run of runs.values()) {
        const existingRun = typeof store.getRun === 'function' ? store.getRun(projectId, run.id) : undefined;
        if (!existingRun || !isDeepStrictEqual(existingRun, run)) {
          await store.saveRun(projectId, structuredClone(run));
        }
      }
      const existingCycles = cycles.size > 0 && typeof store.getCycle !== 'function' && typeof store.listCycles === 'function'
        ? new Map((store.listCycles(projectId, Number.MAX_SAFE_INTEGER) ?? []).map((cycle) => [cycle.id, cycle]))
        : null;
      for (const cycle of cycles.values()) {
        const existingCycle = typeof store.getCycle === 'function'
          ? store.getCycle(projectId, cycle.id)
          : existingCycles?.get(cycle.id);
        if (!existingCycle || !isDeepStrictEqual(existingCycle, cycle)) {
          await store.saveCycle(projectId, structuredClone(cycle));
        }
      }

      working.counters = { ...(working.counters ?? {}), eventSeq: lastSeq };
      working.revision = lastRevision;
      if (redone > 0 || !isDeepStrictEqual(working, project)) {
        await store.saveProject(structuredClone(working));
      }

      reloadProjectionIfLoaded(projectId);
      pendingProjectionRefresh.delete(projectId);
      recoveredProjects.add(projectId);
      return { redone, discarded };
    } finally {
      recoveryClaim?.release?.();
    }
  }

  /**
   * Bootstrap a brand-new project through the same single-writer permit. The
   * project row must exist before a commit can load it; this method writes the
   * skeleton *inside the executor* and immediately commits its creation events,
   * so `strictWrites=throw` still sees exactly one writer.
   */
  async function bootstrapProject(projectId, project, spec) {
    const runLocked = async () => {
      try {
        const actor = normalizeActor(spec?.actor);
        bindActorKeyProject(actor.actorKey, projectId);
      } catch (error) {
        return reject(error.code, error.message);
      }
      if (store.getProject(projectId)) {
        return reject('already_exists', `project ${projectId} already exists`);
      }
      const cleanupCandidates = collectMutationCleanupCandidates(project, spec?.mutations);
      let bootClaim = null;
      if (cleanupCandidates.length > 0 && typeof store.acquirePathClaim === 'function') {
        bootClaim = store.acquirePathClaim(cleanupCandidates, { projectId });
        if (!bootClaim.ok) {
          return reject('path_cleanup_in_progress', `worktree cleanup is currently in progress for ${bootClaim.conflictPath}`);
        }
      } else if (cleanupCandidates.length > 0 && typeof store.findActiveCleanupPath === 'function') {
        const conflictPath = store.findActiveCleanupPath(cleanupCandidates);
        if (conflictPath) {
          return reject('path_cleanup_in_progress', `worktree cleanup is currently in progress for ${conflictPath}`);
        }
      }
      const skeleton = {
        ...project,
        id: projectId,
        revision: 0,
        counters: { ...(project.counters ?? {}), eventSeq: 0 },
        updatedAt: project.updatedAt ?? Date.now(),
        createdAt: project.createdAt ?? Date.now(),
      };
      const preserveEmptySkeleton = Array.isArray(spec?.mutations) && spec.mutations.length === 0;
      const rollbackSkeleton = async () => {
        if (preserveEmptySkeleton) return;
        recoveredProjects.delete(projectId);
        pendingProjectionRefresh.delete(projectId);
        if (typeof store.deleteProject === 'function') {
          try {
            await store.deleteProject(projectId);
          } catch {
            // Best-effort rollback of half-initialized revision: 0 skeleton.
          }
        }
      };
      try {
        await store.saveProject(skeleton);
        const result = await commitLocked(projectId, spec);
        if (result?.ok !== true) {
          await rollbackSkeleton();
        }
        return result;
      } catch (error) {
        await rollbackSkeleton();
        throw error;
      } finally {
        bootClaim?.release?.();
      }
    };
    const runWithPermit = () => (typeof store.withWritePermit === 'function'
      ? store.withWritePermit(runLocked)
      : runLocked());
    if (typeof store.isProjectLocked === 'function' && store.isProjectLocked(projectId) === true) {
      return runWithPermit();
    }
    return store.withProjectLock(projectId, runWithPermit);
  }

  /** Project deletion is a maintenance write; keep it on the executor too. */
  async function deleteProject(projectId, spec = {}) {
    const runLocked = async () => {
      let deletedActor;
      try {
        deletedActor = normalizeActor(spec.actor ?? { kind: 'system', id: 'service' });
      } catch (error) {
        return reject(error.code, error.message);
      }
      if (!store.getProject(projectId)) {
        return { ok: false, code: 'project_not_found', message: `unknown project: ${projectId}` };
      }
      // Settle any unrecovered redo tail (or pending projection refresh) under
      // the same project lock & write permit BEFORE comparing `expectedRevision`
      // or performing any destructive delete.
      if (!recoveredProjects.has(projectId) || pendingProjectionRefresh.has(projectId)) {
        await recoverLocked(projectId);
      }
      const current = store.getProject(projectId);
      if (!current) return { ok: false, code: 'project_not_found', message: `unknown project: ${projectId}` };
      if (Number.isInteger(spec.expectedEpoch) && typeof store.projectEpochOf === 'function') {
        const actualEpoch = store.projectEpochOf(projectId);
        if (actualEpoch !== spec.expectedEpoch) {
          return {
            ok: false,
            code: 'stale_basis',
            message: `project generation changed since authorization (expected epoch ${spec.expectedEpoch}, actual ${actualEpoch})`,
            epoch: actualEpoch,
          };
        }
      }
      if (Number.isInteger(spec.expectedRevision) && (current.revision ?? 0) !== spec.expectedRevision) {
        return {
          ok: false,
          code: 'stale_basis',
          message: `project revision changed since authorization (expected ${spec.expectedRevision}, actual ${current.revision ?? 0})`,
          revision: current.revision ?? 0,
        };
      }
      // Revoke recovered marker before delete so a failed delete never leaves
      // behind a stale recovered flag; only clear idempotency/projection caches
      // once deletion actually succeeds.
      recoveredProjects.delete(projectId);
      await store.deleteProject(projectId);
      bindActorKeyProject(deletedActor.actorKey, projectId);
      idempotency.delete(projectId);
      recoveredProjects.delete(projectId);
      pendingProjectionRefresh.delete(projectId);
      projection?.unload?.(projectId);
      return { ok: true, projectId, actor: deletedActor };
    };
    const runWithPermit = () => (typeof store.withWritePermit === 'function'
      ? store.withWritePermit(runLocked)
      : runLocked());
    if (typeof store.isProjectLocked === 'function' && store.isProjectLocked(projectId) === true) {
      return runWithPermit();
    }
    return store.withProjectLock(projectId, runWithPermit);
  }

  return {
    commit,
    commitLocked,
    bootstrapProject,
    deleteProject,
    recover,
    ensureRecoveredLocked,
    ensureRecovered,
    withProjectLock: (projectId, fn) => (typeof store.withProjectLock === 'function' ? store.withProjectLock(projectId, fn) : fn()),
    readDurableNode,
    listDurableNodes,
    findDurableLeaseNodes,
  };
}
