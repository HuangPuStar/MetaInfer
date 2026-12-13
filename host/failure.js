import { reportFault } from './observability/faults.js';
/**
 * Failure attribution shared by runtime, reconcile and hierarchy compression.
 *
 * A durable failed node must carry a human-readable reason, including when an
 * external driver throws a non-Error (or nothing at all) and when a legacy node
 * only has its error on an attempt or execution log.
 */

const UNKNOWN_FAILURE = 'unknown failure (no error detail was provided)';
const MAX_ERROR_DEPTH = 8;
const MAX_JSON_FALLBACK_CHARS = 512;
const NON_FAILURE_STOP_REASONS = new Set(['completed', 'done', 'success', 'ok', 'end_turn', 'stop']);

function trimmedString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function positiveFinite(value) {
  const n = finiteNumber(value);
  return n !== null && n > 0 ? n : null;
}

function safeJsonFallback(value, maxChars = MAX_JSON_FALLBACK_CHARS) {
  const serializeSafe = (val, ancestors, depth) => {
    if (val === null || val === undefined) return val;
    if (typeof val === 'bigint') return `${val.toString()}n`;
    if (typeof val === 'string') {
      return val.length > maxChars ? `${val.slice(0, Math.max(1, maxChars - 1))}…` : val;
    }
    if (typeof val !== 'object') return val;
    if (ancestors.has(val)) return '[Circular]';
    if (depth >= MAX_ERROR_DEPTH) return '[MaxDepth]';
    ancestors.add(val);
    try {
      if (Array.isArray(val)) {
        return val.slice(0, 20).map((entry) => serializeSafe(entry, ancestors, depth + 1));
      }
      const out = {};
      for (const [k, v] of Object.entries(val).slice(0, 30)) {
        out[k] = serializeSafe(v, ancestors, depth + 1);
      }
      return out;
    } finally {
      ancestors.delete(val);
    }
  };
  try {
    const rendered = JSON.stringify(serializeSafe(value, new Set(), 0));
    if (typeof rendered !== 'string' || rendered === '{}' || rendered === '[]') return '';
    if (rendered.length > maxChars) return `${rendered.slice(0, Math.max(1, maxChars - 1))}…`;
    return rendered;
  } catch (error) {
    reportFault('failure.serialize',error);
    return '';
  }
}

function extractMessage(error, seen, depth) {
  if (depth > MAX_ERROR_DEPTH || error === null || error === undefined) return '';
  if (typeof error === 'string') return error.trim();
  if (typeof error === 'bigint') return `${error.toString()}n`;
  if (typeof error !== 'object') return '';
  if (seen.has(error)) return '';
  seen.add(error);

  const code = trimmedString(error.code);
  const message = trimmedString(error.message);

  // Preserve exact contract for Error instances: return message directly without
  // duplicating `code` prefix (durable diagnostics carry `code` separately).
  if (error instanceof Error) {
    if (message) return message;
    if (Array.isArray(error.errors) && error.errors.length > 0) {
      const parts = [];
      for (const child of error.errors) {
        const part = extractMessage(child, seen, depth + 1);
        if (part) parts.push(part);
        if (parts.length >= 3) break;
      }
      if (parts.length > 0) {
        const joined = parts.join('; ');
        return code && !joined.startsWith(`${code}:`) ? `${code}: ${joined}` : joined;
      }
    }
    for (const nested of [error.cause, error.reason, error.error, error.stderr]) {
      const detail = extractMessage(nested, seen, depth + 1);
      if (detail) return code && !detail.startsWith(`${code}:`) ? `${code}: ${detail}` : detail;
    }
    if (code) return code;
    // Exclude already-inspected structural Error fields (like an enumerable
    // `cause` cycle) so empty Errors with no detail fall back to UNKNOWN_FAILURE
    // while custom enumerable fields on an Error still render if present.
    const extra = {};
    for (const [k, v] of Object.entries(error)) {
      if (k === 'cause' || k === 'errors' || k === 'reason' || k === 'error' || k === 'stderr') continue;
      extra[k] = v;
    }
    return safeJsonFallback(extra);
  }

  // Plain / structured error object: preserve `code: message` contract.
  if (code && message) return `${code}: ${message}`;
  if (message) return message;
  if (Array.isArray(error.errors) && error.errors.length > 0) {
    const parts = [];
    for (const child of error.errors) {
      const part = extractMessage(child, seen, depth + 1);
      if (part) parts.push(part);
      if (parts.length >= 3) break;
    }
    if (parts.length > 0) {
      const joined = parts.join('; ');
      return code && !joined.startsWith(`${code}:`) ? `${code}: ${joined}` : joined;
    }
  }
  for (const nested of [error.cause, error.reason, error.error, error.stderr]) {
    const detail = extractMessage(nested, seen, depth + 1);
    if (detail) return code && !detail.startsWith(`${code}:`) ? `${code}: ${detail}` : detail;
  }
  if (code) return code;
  // Strip already-inspected empty structural error placeholder fields
  // (e.g. `{ message: '', error: '', reason: '', code: '' }`) so blank envelopes
  // do not mask a real failure recorded on an attempt or termination record,
  // while preserving non-empty custom structured fields.
  const extra = {};
  for (const [k, v] of Object.entries(error)) {
    if (
      (k === 'message' || k === 'code' || k === 'cause' || k === 'reason' || k === 'error' || k === 'stderr' || k === 'errors')
      && (v === '' || v === null || v === undefined || (Array.isArray(v) && v.length === 0) || (typeof v === 'string' && !v.trim()))
    ) {
      continue;
    }
    extra[k] = v;
  }
  return safeJsonFallback(extra);
}

/**
 * Render one thrown/recorded error as a non-empty reason.
 * @param {unknown} error
 * @returns {string}
 */
export function failureMessage(error) {
  const rendered = extractMessage(error, new WeakSet(), 0);
  return rendered || UNKNOWN_FAILURE;
}

function extractCode(error, seen, depth) {
  if (depth > MAX_ERROR_DEPTH || !error || typeof error !== 'object') return null;
  if (seen.has(error)) return null;
  seen.add(error);
  const direct = trimmedString(error.code);
  if (direct) return direct;
  if (error.cause !== undefined) {
    const fromCause = extractCode(error.cause, seen, depth + 1);
    if (fromCause) return fromCause;
  }
  if (Array.isArray(error.errors)) {
    for (const child of error.errors) {
      const fromChild = extractCode(child, seen, depth + 1);
      if (fromChild) return fromChild;
    }
  }
  return null;
}

/**
 * Extract an error code when the thrown value (or its cause chain) carries one.
 * @param {unknown} error
 * @returns {string|null}
 */
export function failureCode(error) {
  return extractCode(error, new WeakSet(), 0);
}

/**
 * Build the durable `node.error` record for a failed node.
 * @param {{timeboxMs?: number, timeboxMinutes?: number, deadlineAt?: number, timestamps?: {startedAt?: number}}} node
 * @param {'start'|'run'|'timeout'|'commit'} stage
 * @param {unknown} error
 */
export function failureDiagnostic(node, stage, error) {
  let timeoutMs = null;
  if (stage === 'timeout') {
    const fromTimeboxMs = positiveFinite(node?.timeboxMs);
    const mins = positiveFinite(node?.timeboxMinutes);
    const fromMinutes = mins !== null ? positiveFinite(mins * 60_000) : null;
    const deadline = finiteNumber(node?.deadlineAt);
    const started = finiteNumber(node?.timestamps?.startedAt);
    const fromBounds = deadline !== null && started !== null && started >= 0 ? positiveFinite(deadline - started) : null;
    timeoutMs = fromTimeboxMs ?? fromMinutes ?? fromBounds;
  }
  const code = failureCode(error);
  return {
    message: failureMessage(error),
    at: Date.now(),
    stage,
    role: stage === 'start' ? 'dispatcher' : 'worker',
    ...(code ? { code } : {}),
    ...(timeoutMs !== null ? { timeoutMs } : {}),
  };
}

function normalizeMax(max) {
  const parsed = Number(max);
  return Number.isFinite(parsed) && parsed > 0 ? Math.max(1, Math.trunc(parsed)) : 160;
}

function attemptFailureCandidate(attempt) {
  if (!attempt || typeof attempt !== 'object') return null;
  if (attempt.error !== null && attempt.error !== undefined) {
    const reason = extractMessage(attempt.error, new WeakSet(), 0);
    if (reason) return reason;
  }
  // Only fall back to attempt.stopReason when the attempt did NOT finish normally,
  // preventing `completed`/`done` from masking a real failure recorded elsewhere.
  if (attempt.status !== 'completed') {
    const stop = trimmedString(attempt.stopReason);
    if (stop && !NON_FAILURE_STOP_REASONS.has(stop.toLowerCase())) return stop;
  }
  return null;
}

/**
 * Resolve the reason a terminal node is failed/cancelled, tolerating the
 * shapes seen in old records: `error` object, `error` string, newest-first
 * attempt error/stopReason, execution-driver error, sandbox gate blockers, or
 * a termination record with no message.
 * @param {object} node
 * @param {number} max
 * @returns {string}
 */
export function nodeFailureReason(node, max = 160) {
  const bound = normalizeMax(max);
  const direct = node?.error;
  if (direct !== null && direct !== undefined) {
    const reason = extractMessage(direct, new WeakSet(), 0);
    if (reason) return reason.slice(0, bound);
  }
  const execReason = node?.executionRun?.error !== null && node?.executionRun?.error !== undefined
    ? extractMessage(node.executionRun.error, new WeakSet(), 0)
    : '';
  if (execReason) return execReason.slice(0, bound);

  // Scan attempts newest-first so a retried node reports its latest attempt's
  // actual failure rather than a stale failure from attempt 1.
  if (Array.isArray(node?.attempts)) {
    for (let i = node.attempts.length - 1; i >= 0; i -= 1) {
      const attemptReason = attemptFailureCandidate(node.attempts[i]);
      if (attemptReason) return attemptReason.slice(0, bound);
    }
  }

  const tailCandidates = [
    node?.report?.error,
    node?.lastError,
    node?.termination?.message,
    node?.termination?.reason,
    Array.isArray(node?.sandboxGate?.blockers) ? node.sandboxGate.blockers[0] : undefined,
  ];
  for (const candidate of tailCandidates) {
    if (candidate === null || candidate === undefined) continue;
    const reason = extractMessage(candidate, new WeakSet(), 0);
    if (reason) return reason.slice(0, bound);
  }
  const kind = trimmedString(node?.termination?.kind);
  if (kind) return `terminated: ${kind}`.slice(0, bound);
  return UNKNOWN_FAILURE.slice(0, bound);
}
