/**
 * Bounded exponential backoff & diagnostics tracker for remote orphan release
 * retries (Cluster / Fleet / OpenSandbox) under network partitions.
 *
 * Strictly fail-closed: this module NEVER authorizes releasing a remote lease
 * without a verified broker ACK. It prevents infinite 10-minute stalls or tight
 * retry storms while surfacing transient partition status to duty postmortems.
 */

const TRANSIENT_REMOTE_RE = /(econnrefused|econnreset|etimedout|eai_again|enotfound|enetunreach|ehostunreach|epipe|fetch failed|socket hang up|network|timed?\s*out|timeout|502|503|504|bad gateway|service unavailable|gateway timeout|temporarily unavailable|connection reset|partition)/i;
const PERMANENT_REMOTE_RE = /(401|403|unauthorized|forbidden|owner mismatch|cleanup_unresolved|invalid lease|policy denied)/i;

export function isTransientRemoteError(error) {
  const code = String(error?.code ?? '');
  const message = error instanceof Error ? error.message : String(error ?? '');
  const combined = `${code} ${message}`;
  if (PERMANENT_REMOTE_RE.test(combined)) return false;
  return TRANSIENT_REMOTE_RE.test(combined);
}

export function createRemoteOrphanTracker({ baseMs = 15_000, maxMs = 300_000, maxEntries = 128 } = {}) {
  const entries = new Map();

  function keyOf(projectId, nodeId) {
    return `${projectId}\u0000${nodeId}`;
  }

  function prune(now) {
    if (entries.size <= maxEntries) return;
    for (const [key, row] of entries) {
      if (row.lastAttemptAt < now - 3_600_000) entries.delete(key);
    }
    while (entries.size > maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      entries.delete(oldestKey);
    }
  }

  function shouldAttempt(projectId, nodeId, now = Date.now()) {
    const row = entries.get(keyOf(projectId, nodeId));
    if (!row) return true;
    // Engage backoff immediately on transient network/partition errors, or
    // after repeated consecutive failures, without blocking a single clean
    // `held` re-probe on the very next sweep.
    if (!row.transient && row.fails < 2) return true;
    return now >= row.nextAt;
  }

  function recordFailure(projectId, nodeId, error, now = Date.now()) {
    const key = keyOf(projectId, nodeId);
    const prior = entries.get(key);
    const fails = (prior?.fails ?? 0) + 1;
    const transient = isTransientRemoteError(error);
    const delayMs = transient
      ? Math.min(maxMs, baseMs * 2 ** Math.min(fails - 1, 5))
      : Math.min(maxMs * 2, baseMs * 2 ** Math.min(fails, 6));
    const row = {
      projectId,
      nodeId,
      fails,
      transient,
      firstFailedAt: prior?.firstFailedAt ?? now,
      lastAttemptAt: now,
      nextAt: now + delayMs,
      lastError: String(error?.message ?? error ?? 'remote_release_failed').slice(0, 300),
    };
    entries.set(key, row);
    prune(now);
    return row;
  }

  function clear(projectId, nodeId) {
    entries.delete(keyOf(projectId, nodeId));
  }

  function resetProject(projectId) {
    for (const [key, row] of entries) {
      if (row.projectId === projectId) entries.delete(key);
    }
  }

  function summary(projectId = null) {
    const rows = [];
    for (const row of entries.values()) {
      if (projectId !== null && row.projectId !== projectId) continue;
      rows.push({ ...row });
    }
    rows.sort((a, b) => a.firstFailedAt - b.firstFailedAt);
    return {
      count: rows.length,
      transientCount: rows.filter((r) => r.transient).length,
      oldestSince: rows[0]?.firstFailedAt ?? null,
      items: rows.slice(0, 10),
    };
  }

  return { shouldAttempt, recordFailure, clear, resetProject, summary };
}
