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

/**
 * Localized, sanitized client error catalog and startOutcome notice formatter.
 *
 * Design invariants:
 * - The primary error line is ALWAYS strictly in the active UI language
 *   (plain cause + recommended next step + `[STABLE_CODE]`) — never spliced
 *   with raw English/machine details or untranslated Host `nextStep` strings.
 * - Sanitized diagnostic text (credentials, tokens, webhook secrets, stack
 *   traces, and raw Host paths scrubbed) is kept separately in `diagnostic` for
 *   optional expandable inspection (`LabErrorAlert`).
 * - Raw error codes are validated as short identifiers only so arbitrary
 *   untrusted strings never render inside `[...]`.
 */

const VALID_ERROR_CODE_RE = /^[A-Za-z][A-Za-z0-9_.-]{1,47}$/;

const KNOWN_ERROR_KEYS = Object.freeze({
  human_confirmation_required: 'error.code.human_confirmation_required',
  claim_evidence_required: 'error.code.claim_evidence_required',
  chief_confirmation_required: 'error.code.chief_confirmation_required',
  appeal_window_required: 'error.code.appeal_window_required',
  needs_required: 'error.code.needs_required',
  needs_increase_requires_readmission: 'error.code.needs_increase_requires_readmission',
  stale_basis: 'error.code.stale_basis',
  conflict: 'error.code.conflict',
  already_running: 'error.code.already_running',
  node_not_editable: 'error.code.node_not_editable',
  node_not_startable: 'error.code.node_not_startable',
  node_not_retryable: 'error.code.node_not_retryable',
  node_not_cancellable: 'error.code.node_not_cancellable',
  node_not_dispatchable: 'error.code.node_not_dispatchable',
  node_sealed: 'error.code.node_sealed',
  node_deadline_elapsed: 'error.code.node_deadline_elapsed',
  priority_frozen: 'error.code.priority_frozen',
  project_busy: 'error.code.project_busy',
  bad_request: 'error.code.bad_request',
  invalid_needs: 'error.code.invalid_needs',
  resource_not_available: 'error.code.resource_not_available',
  gpu_busy: 'error.code.gpu_busy',
  gpu_pool_insufficient: 'error.code.gpu_pool_insufficient',
  gpu_job_aborted: 'error.code.gpu_job_aborted',
  gpu_job_timeout: 'error.code.gpu_job_timeout',
  gpu_job_failed: 'error.code.gpu_job_failed',
  gpu_lease_lost: 'error.code.gpu_lease_lost',
  gpu_job_unsupported_in_sandbox: 'error.code.gpu_job_unsupported_in_sandbox',
  hardcoded_gpu_device: 'error.code.hardcoded_gpu_device',
  sigkill_survived: 'error.code.sigkill_survived',
  cluster_release_unconfirmed: 'error.code.cluster_release_unconfirmed',
  restart_cluster_release_unconfirmed: 'error.code.restart_cluster_release_unconfirmed',
  sandbox_release_unconfirmed: 'error.code.sandbox_release_unconfirmed',
  restart_sandbox_release_unconfirmed: 'error.code.restart_sandbox_release_unconfirmed',
  gpu_job_child_unsettled: 'error.code.gpu_job_child_unsettled',
  cluster_unavailable: 'error.code.cluster_unavailable',
  cluster_busy: 'error.code.cluster_busy',
  cluster_config_invalid: 'error.code.cluster_config_invalid',
  cluster_inventory_empty: 'error.code.cluster_inventory_empty',
  cluster_lease_invalid: 'error.code.cluster_lease_invalid',
  cluster_lease_expired: 'error.code.cluster_lease_expired',
  fleet_unavailable: 'error.code.fleet_unavailable',
  fleet_path_map_required: 'error.code.fleet_path_map_required',
  execution_mode_mismatch: 'error.code.execution_mode_mismatch',
  execution_mode_fixed: 'error.code.execution_mode_fixed',
  execution_in_use: 'error.code.execution_in_use',
  device_policy_invalid: 'error.code.device_policy_invalid',
  device_policy_unsupported: 'error.code.device_policy_unsupported',
  device_unavailable: 'error.code.device_unavailable',
  sandbox_unavailable: 'error.code.sandbox_unavailable',
  sandbox_held: 'error.code.sandbox_held',
  sandbox_not_supported: 'error.code.sandbox_not_supported',
  sandbox_input: 'error.code.sandbox_input',
  max_nodes: 'error.code.max_nodes',
  max_deferred_reached: 'error.code.max_deferred_reached',
  merge_disabled: 'error.code.merge_disabled',
  merge_conflicts: 'error.code.merge_conflicts',
  merge_incomplete: 'error.code.merge_incomplete',
  merge_prepare_failed: 'error.code.merge_prepare_failed',
  deliver_manifest_collision: 'error.code.deliver_manifest_collision',
  deliver_ignored_collision: 'error.code.deliver_ignored_collision',
  cleanup_unconfirmed: 'error.code.cleanup_unconfirmed',
  cleanup_in_progress: 'error.code.cleanup_in_progress',
  host_budget_held: 'error.code.host_budget_held',
  host_budget_permit: 'error.code.host_budget_permit',
  host_deadline: 'error.code.host_deadline',
  auto_stopped: 'error.code.auto_stopped',
  auto_budget_exhausted: 'error.code.auto_budget_exhausted',
  budget_exhausted: 'error.code.budget_exhausted',
  provider_rate_limited: 'error.code.provider_rate_limited',
  provider_quota_exhausted: 'error.code.provider_quota_exhausted',
  provider_auth_failed: 'error.code.provider_auth_failed',
  provider_unavailable: 'error.code.provider_unavailable',
  model_not_allowed: 'error.code.model_not_allowed',
  model_profile_unknown: 'error.code.model_profile_unknown',
  model_unresolved: 'error.code.model_unresolved',
  no_upgrade: 'error.code.no_upgrade',
  unknown_command: 'error.code.unknown_command',
  runtime_disposed: 'error.code.runtime_disposed',
  artifact_too_large: 'error.code.artifact_too_large',
  nothing_to_push: 'error.code.nothing_to_push',
  git_push_failed: 'error.code.git_push_failed',
  git_missing: 'error.code.git_missing',
  invalid_repo: 'error.code.invalid_repo',
  not_found: 'error.code.not_found',
  node_not_found: 'error.code.node_not_found',
  project_not_found: 'error.code.project_not_found',
  unauthorized: 'error.code.unauthorized',
  forbidden: 'error.code.forbidden',
  forbidden_action: 'error.code.forbidden_action',
  unsupported: 'error.code.unsupported',
  invalid_state: 'error.code.invalid_state',
  bad_state: 'error.code.bad_state',
  persist_failed: 'error.code.persist_failed',
  network_error: 'error.code.network_error',
  host_stop_unconfirmed: 'error.outcome.host_stop_unconfirmed',
  host_effects_unconfirmed: 'error.outcome.host_effects_unconfirmed',
  host_cleanup_unconfirmed: 'error.outcome.host_cleanup_unconfirmed',
  host_already_active: 'error.outcome.host_already_active',
  host_permit_lost: 'error.outcome.host_permit_lost',
  preflight_blocked: 'error.outcome.preflight_blocked',
  cluster_queued: 'error.outcome.cluster_queued',
  admission_in_progress: 'error.outcome.admission_in_progress',
  gpu_job_stop_unconfirmed: 'error.outcome.gpu_job_stop_unconfirmed',
});

const ERROR_CATALOG = KNOWN_ERROR_KEYS;

/**
 * Scrub secrets, JSON/env key-value credentials, webhook URL tokens & paths,
 * stack traces, and raw Host filesystem paths from diagnostic strings.
 */
function sanitizeErrorDetail(raw, maxLen = 260) {
  if (raw === null || raw === undefined) return '';
  let text = String(raw);
  if (text.trim() === '') return '';
  // Drop stack trace lines before collapsing whitespace.
  const lines = text.split(/\r?\n/);
  const keptLines = [];
  for (const line of lines) {
    if (/^\s*at\s+(?:[^\s(]+\s*\(|file:\/\/\/|\/|[A-Za-z]:\\)/.test(line)) break;
    keptLines.push(line);
  }
  text = keptLines.join(' ').trim();
  if (text === '') return '';
  // Redact auth headers & bearer/basic tokens
  text = text.replace(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [REDACTED]');
  // Redact common provider / VCS / webhook API tokens & JWTs
  text = text.replace(/\b(?:sk|pk|rk|ghp|gho|ghu|ghs|glpat|xox[baprs])-[A-Za-z0-9._-]{8,}\b/gi, '[REDACTED]');
  text = text.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]');
  // Redact embedded URL credentials: scheme://user:pass@host
  text = text.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1[REDACTED]@');
  // Redact webhook path credentials (Slack /services/T/B/SECRET, Discord /webhooks/ID/SECRET, Feishu /hook/SECRET)
  text = text.replace(/(\/services\/[^/\s?#]+\/[^/\s?#]+\/)[^/\s?#"'`,;)\]}]+/gi, '$1[REDACTED]');
  text = text.replace(/(\/webhooks?\/[^/\s?#]+\/)[^/\s?#"'`,;)\]}]+/gi, '$1[REDACTED]');
  text = text.replace(/(\/(?:open-apis\/bot\/v\d+\/|bot\/v\d+\/)?hooks?\/)[^/\s?#"'`,;)\]}]+/gi, '$1[REDACTED]');
  // Redact secret query parameters (?key=..., ?token=..., &api_key=..., &secret=...)
  text = text.replace(/([?&](?:key|token|access_token|api_?key|secret|password|passwd|sig|signature|auth|webhook_key)=)[^&\s#"'`,;)\]}]+/gi, '$1[REDACTED]');
  // Redact JSON quoted keys and prefixed env/key=value secret assignments
  text = text.replace(
    /(["']?[A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|webhook[_-]?secret|secret|password|passwd|token|credential)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}\])]+)/gi,
    '$1[REDACTED]',
  );
  // Redact raw Host absolute paths (POSIX and Windows)
  text = text.replace(/(?:file:\/\/\/[A-Za-z0-9._/@:%+-]+)|(?:(?<![A-Za-z0-9_:])\/(?:home|root|data|var|tmp|etc|opt|srv|usr|mnt|Users|private)\/[^\s"'`,;)\]]+)/g, '<path>');
  text = text.replace(/\b[A-Za-z]:\\(?:[^\s"'`,;)\]]+\\?)+/g, '<path>');
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length > maxLen) return text.slice(0, Math.max(0, maxLen - 1)).trimEnd() + '…';
  return text;
}

function normalizedErrorCodeOf(error) {
  if (!error || typeof error !== 'object') return '';
  const code = typeof error.code === 'string' ? error.code.trim() : '';
  return VALID_ERROR_CODE_RE.test(code) ? code : '';
}

function stableCodeTagOf(code) {
  const clean = typeof code === 'string' && VALID_ERROR_CODE_RE.test(code.trim()) ? code.trim() : '';
  return clean !== '' ? clean.toUpperCase() : '';
}

function matchErrorPattern(rawMessage) {
  const text = String(rawMessage ?? '');
  if (text === '') return null;
  if (/needs\s+must\s+be\s+an\s+array\s+of\s*\{\s*key\s*,\s*amount\s*\}/i.test(text)) {
    return { key: 'error.catalog.invalid_needs_wire', code: 'INVALID_NEEDS' };
  }
  if (/failed to fetch|networkerror|load failed|fetch failed|econnrefused|err_connection_refused/i.test(text)) {
    return { key: 'error.code.network_error', code: 'NETWORK_ERROR' };
  }
  return null;
}

function lookupErrorCatalogKey(code) {
  if (!code) return '';
  const lower = code.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(ERROR_CATALOG, code)) return ERROR_CATALOG[code];
  if (Object.prototype.hasOwnProperty.call(ERROR_CATALOG, lower)) return ERROR_CATALOG[lower];
  return '';
}

function safeTranslate(t, key, params) {
  if (typeof t !== 'function' || !key) return '';
  const value = params ? t(key, params) : t(key);
  return typeof value === 'string' && value !== '' && value !== key ? value : '';
}

/**
 * Resolve any error into structured `{ headline, code, diagnostic }`:
 * - `headline`: pure target-language cause + recommended action + `[STABLE_CODE]`
 *   (NEVER mixes raw English/machine details into the primary line).
 * - `code`: validated short stable code (e.g. `GPU_BUSY`, `INVALID_NEEDS`,
 *   `BUDGET_EXHAUSTED`, `CLIENT_ERROR`).
 * - `diagnostic`: sanitized technical detail (secrets/paths/stacks stripped)
 *   for optional expandable inspection.
 */
function formatClientErrorParts(error, t) {
  if (error === null || error === undefined) {
    const fallback = safeTranslate(t, 'error.unknown') || 'Request failed';
    return { headline: fallback + ' [UNKNOWN_ERROR]', code: 'UNKNOWN_ERROR', diagnostic: '' };
  }
  if (typeof operatorCredentialIssueOf === 'function' && operatorCredentialIssueOf(error)) {
    const rawCode = normalizedErrorCodeOf(error);
    const code = stableCodeTagOf(rawCode) || 'OPERATOR_CREDENTIAL_REQUIRED';
    const base = typeof operatorCredentialMessage === 'function'
      ? operatorCredentialMessage(t)
      : (safeTranslate(t, 'ws.operator.missing') || 'Operator credential unavailable');
    return {
      headline: base + ' [' + code + ']',
      code,
      diagnostic: sanitizeErrorDetail(typeof error?.message === 'string' ? error.message : ''),
    };
  }

  const isObj = typeof error === 'object';
  const rawCode = isObj ? normalizedErrorCodeOf(error) : '';
  const rawMessage = isObj ? (typeof error.message === 'string' ? error.message : '') : String(error);
  const rawNextStep = typeof nextStepOf === 'function'
    ? nextStepOf(error)
    : (isObj && typeof error.nextStep === 'string' ? error.nextStep.trim() : '');
  const cleanDetail = sanitizeErrorDetail(rawMessage);
  const cleanNextStep = sanitizeErrorDetail(rawNextStep);
  const diagnostic = [cleanDetail, cleanNextStep && cleanNextStep !== cleanDetail ? cleanNextStep : '']
    .filter(Boolean)
    .join(' | ');

  // 1. Known wire / transport patterns (always emit a stable code even when raw error lacked one)
  const pattern = matchErrorPattern(rawMessage);
  if (pattern !== null) {
    const localized = safeTranslate(t, pattern.key) || safeTranslate(t, 'error.unknown') || 'Request failed';
    return {
      headline: localized + ' [' + pattern.code + ']',
      code: pattern.code,
      diagnostic,
    };
  }

  // 2. Known Host/runtime/provider/outcome code catalog
  const catalogKey = lookupErrorCatalogKey(rawCode);
  if (catalogKey !== '') {
    const code = stableCodeTagOf(rawCode);
    const localized = safeTranslate(t, catalogKey) || safeTranslate(t, 'error.unknown') || 'Request failed';
    return {
      headline: localized + (code ? ' [' + code + ']' : ''),
      code: code || 'UNKNOWN_ERROR',
      diagnostic,
    };
  }

  // 3. Transport TypeError
  if (isObj && error.name === 'TypeError') {
    const localized = safeTranslate(t, 'error.code.network_error') || safeTranslate(t, 'error.network') || 'Could not reach the Host service';
    return {
      headline: localized + ' [NETWORK_ERROR]',
      code: 'NETWORK_ERROR',
      diagnostic,
    };
  }

  // 4. Unknown or unmapped code: stay strictly in target language + [STABLE_CODE],
  // keeping sanitized raw text only in `diagnostic` (no cross-language splicing).
  const stableCode = stableCodeTagOf(rawCode) || 'CLIENT_ERROR';
  const fallback = safeTranslate(t, 'error.catalog.unknown_actionable')
    || safeTranslate(t, 'error.unknown')
    || 'Request failed';
  return {
    headline: fallback + ' [' + stableCode + ']',
    code: stableCode,
    diagnostic,
  };
}

/** Format any client error into pure target-language guidance + `[STABLE_CODE]`. */
function formatClientError(error, t) {
  return formatClientErrorParts(error, t).headline;
}

/**
 * Translate a Host command response's `startOutcome` (`held` / `queued`) into
 * pure target-language UI feedback + `[STABLE_CODE]`, keeping sanitized raw
 * machine reason only in `diagnostic`.
 */
function formatStartOutcomeNotice(outcome, action, t) {
  if (!outcome || typeof outcome !== 'object') {
    return { blocked: false, severity: 'ok', text: '', code: '', diagnostic: '' };
  }
  const status = typeof outcome.status === 'string' ? outcome.status.trim().toLowerCase() : '';
  const rawCode = typeof outcome.code === 'string' && VALID_ERROR_CODE_RE.test(outcome.code.trim())
    ? outcome.code.trim()
    : '';
  const rawDetail = typeof outcome.message === 'string' && outcome.message.trim() !== ''
    ? outcome.message
    : (typeof outcome.reason === 'string' ? outcome.reason : '');
  const diagnostic = sanitizeErrorDetail(rawDetail);

  if (status === 'held') {
    const key = lookupErrorCatalogKey(rawCode) || (action === 'node.cancel'
      ? 'error.outcome.host_stop_unconfirmed'
      : 'error.outcome.held_generic');
    const code = stableCodeTagOf(rawCode) || (action === 'node.cancel' ? 'HOST_STOP_UNCONFIRMED' : 'ACTION_HELD');
    const localized = safeTranslate(t, key) || safeTranslate(t, 'error.outcome.held_generic') || 'Action held pending Host verification';
    return {
      blocked: true,
      severity: 'warn',
      code,
      text: localized + ' [' + code + ']',
      diagnostic,
    };
  }

  if (status === 'queued') {
    const pos = Number.isSafeInteger(outcome.position) && outcome.position > 0 ? outcome.position : null;
    const code = stableCodeTagOf(rawCode) || 'CLUSTER_QUEUED';
    const base = pos !== null
      ? (safeTranslate(t, 'error.outcome.queued_position', { position: String(pos) }) || safeTranslate(t, 'error.outcome.cluster_queued'))
      : safeTranslate(t, 'error.outcome.cluster_queued');
    return {
      blocked: false,
      severity: 'info',
      code,
      text: (base || 'Queued waiting for resources') + ' [' + code + ']',
      diagnostic,
    };
  }

  return { blocked: false, severity: 'ok', text: '', code: stableCodeTagOf(rawCode), diagnostic };
}

/**
 * Reusable alert block showing pure localized error copy with an optional
 * collapsed `<details>` diagnostic drawer (secrets/paths/stacks scrubbed).
 */
function LabErrorAlert({ headline, diagnostic = '', className = 'rl-error-text', onDismiss = null, t }) {
  const text = typeof headline === 'string' ? headline.trim() : '';
  const diag = sanitizeErrorDetail(diagnostic);
  if (text === '') return null;
  return h(
    'div',
    { className, role: 'alert' },
    h('span', null, text),
    diag !== '' && diag !== text
      ? h(
          'details',
          { className: 'rl-error-diagnostic', 'data-testid': 'error-diagnostic' },
          h('summary', null, safeTranslate(t, 'error.diagnostic.toggle') || 'Details'),
          h('code', { className: 'rl-mono' }, diag),
        )
      : null,
    typeof onDismiss === 'function'
      ? h(LabButton, { label: safeTranslate(t, 'ws.action.dismiss') || '✕', variant: 'ghost', onClick: onDismiss })
      : null,
  );
}
