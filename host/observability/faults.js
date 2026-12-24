/** Bounded, process-local diagnostics. Never retain or return raw exception
 * messages, command text, URLs, stack traces, tokens or filesystem paths. */
const buckets = new Map();
const MAX_KEYS = 128, DEDUP_MS = 60_000;
let logger, total = 0, evicted = 0, logFailures = 0;
const tag = (value, fallback) => typeof value === 'string' && /^[a-zA-Z0-9_.:/-]{1,100}$/.test(value) ? value : fallback;
export function installFaultLogger(value) {
  const ref = { value };
  logger = ref;
  return () => { if (logger === ref) logger = null; };
}
export function reportFault(scope, error, metadata = {}) {
  // This is also used from cleanup and Promise rejection handlers. Diagnostics
  // must not change their return values, unwind an owner lock or recurse.
  try {
    const operation = tag(scope, 'unknown');
    const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,57}$/.test(error.code) ? error.code
      : ['TypeError','RangeError','SyntaxError','AbortError','LabError','TimeoutError'].includes(error?.name) ? error.name : 'Error';
    const projectId = /^prj-[a-f0-9]{8}$/.test(metadata?.projectId) ? metadata.projectId : null;
    const nodeId = /^n-[0-9]{4,8}$/.test(metadata?.nodeId) ? metadata.nodeId : null;
    const attempt = Number.isSafeInteger(metadata.attempt) ? metadata.attempt : null;
    const key = JSON.stringify([operation, code, projectId, nodeId, attempt]);
    const now = Date.now();
    const item = buckets.get(key) ?? { operation, code, projectId, nodeId, attempt, firstAt: now, count: 0, loggedAt: null };
    item.count++; item.lastAt = now; total++;
    buckets.delete(key); buckets.set(key, item);
    if (buckets.size > MAX_KEYS) { buckets.delete(buckets.keys().next().value); evicted++; }
    if (item.loggedAt == null || now - item.loggedAt >= DEDUP_MS) {
      item.loggedAt = now;
      const summary = `MetaInfer ${operation}: ${code} (${item.count}) ${projectId ?? ''} ${nodeId ?? ''}`;
      if (typeof logger?.value?.warn === 'function') logger.value.warn(summary);
      else console.warn(summary);
    }
  } catch { logFailures++; }
}
export function faultSnapshot(limit = 12) {
  return { total, evicted, logFailures, recent: [...buckets.values()].reverse().slice(0, Math.min(MAX_KEYS, Math.max(0, limit)))
    .map(({loggedAt, ...row}) => row) };
}
