/**
 * Best-effort fallbacks still leave a breadcrumb without dumping prompts,
 * credentials, project identifiers, input text, paths, stacks or server bodies.
 * Scopes are static strings at call sites. Retain only a bounded time cache.
 */
const clientFaultTimes = new Map();
const clientFaultTypes = new Set([
  'AbortError', 'Error', 'LabRequestError', 'NetworkError', 'NotAllowedError',
  'QuotaExceededError', 'RangeError', 'SecurityError', 'SyntaxError', 'TypeError',
]);
function reportClientFault(scope, error) {
  if (isAbortError(error)) return;
  const type = clientFaultTypes.has(error?.name) ? error.name : 'Error';
  const id = `${scope}:${type}`;
  const now = Date.now();
  if (now - (clientFaultTimes.get(id) ?? -Infinity) < 60000) return;
  clientFaultTimes.set(id, now);
  if (clientFaultTimes.size > 128) clientFaultTimes.delete(clientFaultTimes.keys().next().value);
  globalThis.console?.warn?.('[MetaInfer]', scope, type);
}
