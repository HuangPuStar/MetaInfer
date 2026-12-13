/**
 * Shared secret, URL credential, and diagnostic redaction helpers for
 * non-operator model tools, MCP surfaces, WAL projections, and HTTP errors.
 * Never mutates stored records or breaks operator Settings keepSecret flows.
 */

const SECRET_KEY_RE = /^(?:actorKey|secret|apiKey|api_key|accessToken|access_token|token|password|passwd|privateKey|private_key|authorization|x-metainfer-operator)$/i;
const SENSITIVE_QUERY_RE = /([?&](?:access_token|token|key|secret|api_key|apikey|password|passwd|sig|signature|auth)=)[^&#\s"'`]+/gi;
const AUTH_SCHEME_RE = /\b((?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{6,}/gi;
const KEY_VALUE_SECRET_RE = /(^|[\s,;({\[\`])((?:(?:[a-z0-9][a-z0-9_-]*[_-])?(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|refresh[_-]?token|bearer[_-]?token|bot[_-]?token|webhook[_-]?secret|client[_-]?secret|private[_-]?key|secret[_-]?key|secret|password|passwd)|(?:hf|github|gitlab|slack|openai|anthropic|dashscope|google|gemini|operator)[_-]token|token|authorization|x-metainfer-operator)\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|`[^`\n]*`|[^\s,;}\])"'`]+)/gi;
const RAW_TOKEN_RE = /\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g;
const URL_USERINFO_RE = /(\b[a-z][a-z0-9+.-]*:\/\/)([^/\s:@"'`]+):([^/\s@"'`]+)@/gi;
const STACK_LINE_RE = /\n\s*at\s+[^\n]+/g;

export function sanitizeWebhookUrl(url) {
  if (typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) {
      parsed.username = '***';
      parsed.password = '***';
    }
    for (const key of [...parsed.searchParams.keys()]) {
      if (/token|key|secret|auth|sig|pass/i.test(key)) {
        parsed.searchParams.set(key, '[REDACTED]');
      }
    }
    // Redact long opaque path tokens (e.g. Feishu /hook/<uuid> or Slack /services/T.../B.../xxx)
    const segments = parsed.pathname.split('/');
    const redactedSegments = segments.map((seg, idx) => {
      if (idx > 0 && seg.length >= 20 && /^[A-Za-z0-9_-]+$/.test(seg)) {
        return '[REDACTED]';
      }
      return seg;
    });
    parsed.pathname = redactedSegments.join('/');
    return parsed.toString();
  } catch {
    return redactSensitiveText(trimmed);
  }
}

export function redactSensitiveText(input, { stripStacks = false, maxChars = 4000 } = {}) {
  if (typeof input !== 'string') return input;
  let out = input
    .replace(URL_USERINFO_RE, '$1***:***@')
    .replace(SENSITIVE_QUERY_RE, '$1[REDACTED]')
    .replace(AUTH_SCHEME_RE, '$1[REDACTED]')
    .replace(KEY_VALUE_SECRET_RE, '$1$2[REDACTED]')
    .replace(RAW_TOKEN_RE, '[REDACTED]');
  if (stripStacks) {
    out = out.replace(STACK_LINE_RE, '');
  }
  if (maxChars > 0 && out.length > maxChars) {
    out = out.slice(0, maxChars) + '…';
  }
  return out;
}

export function sanitizeNotificationsForModel(notifications) {
  if (!notifications || typeof notifications !== 'object') return notifications;
  const webhooks = Array.isArray(notifications.webhooks)
    ? notifications.webhooks.map((hook) => {
      if (!hook || typeof hook !== 'object') return hook;
      const copy = { ...hook };
      const hadSecret = Boolean(copy.secret) || copy.hasSecret === true;
      delete copy.secret;
      if (hadSecret) copy.hasSecret = true;
      if (typeof copy.url === 'string') copy.url = sanitizeWebhookUrl(copy.url);
      return copy;
    })
    : notifications.webhooks;
  return { ...notifications, ...(webhooks !== undefined ? { webhooks } : {}) };
}

export function sanitizeConfigForModel(config) {
  if (!config || typeof config !== 'object') return config;
  const copy = { ...config };
  if (copy.notifications) {
    copy.notifications = sanitizeNotificationsForModel(copy.notifications);
  }
  return copy;
}

export function sanitizeProjectForModel(project) {
  if (!project || typeof project !== 'object') return project;
  const copy = { ...project };
  if (copy.config) copy.config = sanitizeConfigForModel(copy.config);
  return copy;
}

/**
 * Deeply sanitize arbitrary tool/MCP/WAL payloads before returning them to
 * non-operator agents or MCP clients. Strips `actorKey` and secret fields,
 * redacts webhook URLs, and scrubs embedded tokens from strings.
 * Preserves shared non-cyclic references while safely breaking true cycles.
 */
export function sanitizePayloadForModel(value, ancestors = new Set(), memo = new WeakMap()) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactSensitiveText(value, { maxChars: 0 });
  if (typeof value !== 'object') return value;
  if (ancestors.has(value)) return null;
  if (memo.has(value)) return memo.get(value);
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const out = value.map((item) => sanitizePayloadForModel(item, ancestors, memo));
      memo.set(value, out);
      return out;
    }
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      if (key === 'actorKey') continue;
      if (key === 'notifications' && val && typeof val === 'object') {
        out[key] = sanitizeNotificationsForModel(val);
        continue;
      }
      if (SECRET_KEY_RE.test(key)) {
        if (key === 'secret' && val) out.hasSecret = true;
        continue;
      }
      if (key === 'url' && typeof val === 'string' && /webhook|hook|bot\/send|oapi\.dingtalk|open\.feishu|qyapi\.weixin|hooks\.slack/i.test(val)) {
        out[key] = sanitizeWebhookUrl(val);
        continue;
      }
      out[key] = sanitizePayloadForModel(val, ancestors, memo);
    }
    memo.set(value, out);
    return out;
  } finally {
    ancestors.delete(value);
  }
}
