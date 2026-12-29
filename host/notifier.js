/**
 * Proactive lifecycle notification dispatcher (Feishu, DingTalk, WeCom, Slack, Generic Webhook).
 *
 * Fires non-blocking alerts when a long-running MetaInfer lab pauses, needs human
 * decision, trips a breaker, hits a time/token budget, stall-kills a node, or
 * delivers final artifacts to the main repository.
 */
import { createHmac } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { reportFault } from './observability/faults.js';
import { redactSensitiveText, sanitizeWebhookUrl } from './redaction.js';

const METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.com',
  'instance-data',
  'instance-data.ec2.internal',
  '169.254.169.254',
  '169.254.170.2',
  '100.100.100.200',
  'fd00:ec2::254',
]);

const AWS_IMDSV2_IPV6 = 0xfd000ec2000000000000000000000254n;

function stripIpDecoration(rawIp) {
  const raw = String(rawIp ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  const pct = raw.indexOf('%');
  return pct >= 0 ? raw.slice(0, pct) : raw;
}

function parseIpv4Octets(ip) {
  const parts = String(ip ?? '').split('.');
  if (parts.length !== 4) return null;
  const nums = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums;
}

function hextetsToIpv4(hi, lo) {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

/**
 * Parse any valid IPv6 literal (compressed, full, mixed IPv4-tail, with or
 * without brackets / zone ID) into 8 canonical 16-bit hextets and a 128-bit BigInt.
 * Returns null for any malformed input.
 */
function parseIpv6(rawIp) {
  const clean = stripIpDecoration(rawIp);
  if (!clean || !clean.includes(':')) return null;
  const dblParts = clean.split('::');
  if (dblParts.length > 2) return null;

  const parseHalf = (segment, allowIpv4Tail) => {
    if (!segment) return [];
    const tokens = segment.split(':');
    const out = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (!tok) return null;
      if (tok.includes('.')) {
        if (!allowIpv4Tail || i !== tokens.length - 1) return null;
        const octets = parseIpv4Octets(tok);
        if (!octets) return null;
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };

  let hextets;
  if (dblParts.length === 1) {
    const groups = parseHalf(dblParts[0], true);
    if (!groups || groups.length !== 8) return null;
    hextets = groups;
  } else {
    const left = parseHalf(dblParts[0], false);
    const right = parseHalf(dblParts[1], true);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    hextets = [...left, ...Array(missing).fill(0), ...right];
  }

  let value = 0n;
  for (const h of hextets) value = (value << 16n) | BigInt(h);
  return { hextets, value };
}

/**
 * Extract all embedded IPv4 addresses carried inside IPv6 transition/translation
 * prefixes (::/96, ::ffff:0:0/96, ::ffff:0:0:0/96, 64:ff9b::/96, 64:ff9b:1::/48,
 * 2002::/16 6to4, and 2001:0::/32 Teredo).
 */
function extractEmbeddedIpv4s(hextets) {
  const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets;
  const out = [];
  // ::/96 (deprecated IPv4-compatible IPv6)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    out.push(hextetsToIpv4(h6, h7));
  }
  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
    out.push(hextetsToIpv4(h6, h7));
  }
  // ::ffff:0:0:0/96 (RFC 2765 SIIT IPv4-translated)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) {
    out.push(hextetsToIpv4(h6, h7));
  }
  // 64:ff9b::/96 (RFC 6052 Well-Known NAT64)
  if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    out.push(hextetsToIpv4(h6, h7));
  }
  // 64:ff9b:1::/48 (RFC 8215 Local-Use NAT64)
  if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0x0001) {
    out.push(hextetsToIpv4(h6, h7));
  }
  // 2002::/16 (RFC 3056 6to4)
  if (h0 === 0x2002) {
    out.push(hextetsToIpv4(h1, h2));
  }
  // 2001:0::/32 (RFC 4380 Teredo: server IPv4 in h2..h3, XOR-obfuscated client IPv4 in h6..h7)
  if (h0 === 0x2001 && h1 === 0x0000) {
    out.push(hextetsToIpv4(h2, h3));
    out.push(hextetsToIpv4(h6 ^ 0xffff, h7 ^ 0xffff));
  }
  return out;
}

export function isCloudMetadataIp(rawIp) {
  const ip = stripIpDecoration(rawIp);
  if (!ip) return false;
  const v4 = parseIpv4Octets(ip);
  if (v4) {
    const canonical = v4.join('.');
    return canonical === '169.254.169.254' || canonical === '169.254.170.2' || canonical === '100.100.100.200';
  }
  const v6 = parseIpv6(ip);
  if (v6) {
    if (v6.value === AWS_IMDSV2_IPV6) return true;
    for (const embedded of extractEmbeddedIpv4s(v6.hextets)) {
      if (isCloudMetadataIp(embedded)) return true;
    }
    return false;
  }
  return false;
}

export function isPrivateOrReservedIp(rawIp) {
  const ip = stripIpDecoration(rawIp);
  if (!ip) return true;
  if (isCloudMetadataIp(ip)) return true;
  const octets = parseIpv4Octets(ip);
  if (octets) {
    const [a, b, c] = octets;
    if (a === 0) return true;                          // 0.0.0.0/8 unspecified
    if (a === 10) return true;                         // 10.0.0.0/8 RFC1918
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a === 127) return true;                        // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true;           // 169.254.0.0/16 link-local
    if (a === 172 && b >= 16 && b <= 31) return true;  // 172.16.0.0/12 RFC1918
    if (a === 192 && b === 0 && c === 0) return true;  // 192.0.0.0/24 IETF protocol assignments
    if (a === 192 && b === 168) return true;           // 192.168.0.0/16 RFC1918
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
    if (a >= 224) return true;                         // 224.0.0.0/3 multicast / reserved / broadcast
    return false;
  }
  const v6 = parseIpv6(ip);
  if (v6) {
    const { hextets, value } = v6;
    const [h0, h1, h2, h3, h4, h5] = hextets;
    // ::/128, ::1/128, and ::/96 (deprecated IPv4-compatible IPv6)
    if ((value >> 32n) === 0n) return true;
    // ::ffff:0:0/96 (IPv4-mapped) — recursively verify embedded IPv4
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
      return isPrivateOrReservedIp(hextetsToIpv4(hextets[6], hextets[7]));
    }
    // ::ffff:0:0:0/96 (IPv4-translated SIIT)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) return true;
    // 64:ff9b::/96 (NAT64 WKP) and 64:ff9b:1::/48 (NAT64 Local-Use)
    if (h0 === 0x0064 && h1 === 0xff9b && ((h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) || h2 === 0x0001)) return true;
    // 100::/64 (discard-only)
    if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true;
    // fc00::/7 (ULA, including fd00:ec2::254 AWS IMDSv2)
    if ((h0 & 0xfe00) === 0xfc00) return true;
    // fe80::/10 (link-local)
    if ((h0 & 0xffc0) === 0xfe80) return true;
    // fec0::/10 (deprecated site-local)
    if ((h0 & 0xffc0) === 0xfec0) return true;
    // ff00::/8 (multicast)
    if ((h0 & 0xff00) === 0xff00) return true;
    // 2001:db8::/32 (documentation)
    if (h0 === 0x2001 && h1 === 0x0db8) return true;
    // 2001:0::/32 (Teredo tunneling)
    if (h0 === 0x2001 && h1 === 0x0000) return true;
    // 2002::/16 (6to4) — extract embedded IPv4 and check recursively
    if (h0 === 0x2002) {
      return isPrivateOrReservedIp(hextetsToIpv4(h1, h2));
    }
    return false;
  }
  // Unparseable or malformed IP literal: fail closed.
  return true;
}

/**
 * Validate a webhook URL against SSRF vectors:
 * - Only http:// and https:// schemes are allowed.
 * - Cloud metadata IPs/hostnames are ALWAYS blocked (even with allowPrivateNetwork).
 * - Loopback, link-local, RFC1918, ULA, IPv6 transition/reserved prefixes, and
 *   local hostnames are blocked unless `allowPrivateNetwork` is explicitly enabled.
 */
export function validateWebhookUrl(rawUrl, { allowPrivateNetwork = false } = {}) {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) return { ok: false, reason: 'webhook URL is required' };
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'webhook URL is not a valid URL' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'webhook URL must use http:// or https://' };
  }
  const rawHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  const hostname = stripIpDecoration(rawHost);
  if (!hostname) return { ok: false, reason: 'webhook URL is missing a hostname' };
  if (METADATA_HOSTS.has(hostname) || isCloudMetadataIp(hostname)) {
    return { ok: false, reason: `cloud metadata endpoint is forbidden (${hostname})` };
  }
  const looksLikeIpLiteral = isIP(hostname) !== 0 || hostname.includes(':') || /^[\d.]+$/.test(hostname);
  if (!allowPrivateNetwork) {
    if (
      hostname === 'localhost'
      || hostname.endsWith('.localhost')
      || hostname === 'ip6-localhost'
      || hostname === 'ip6-loopback'
      || hostname.endsWith('.local')
      || hostname.endsWith('.internal')
    ) {
      return { ok: false, reason: `private/local webhook host is blocked (${hostname}); set allowPrivateNetwork or METAINFER_ALLOW_PRIVATE_WEBHOOKS=1 to opt in` };
    }
    if (looksLikeIpLiteral && isPrivateOrReservedIp(hostname)) {
      return { ok: false, reason: `private/loopback webhook IP is blocked (${hostname}); set allowPrivateNetwork or METAINFER_ALLOW_PRIVATE_WEBHOOKS=1 to opt in` };
    }
  } else if (looksLikeIpLiteral && parseIpv4Octets(hostname) === null && parseIpv6(hostname) === null) {
    return { ok: false, reason: `malformed webhook IP literal (${hostname})` };
  }
  return { ok: true, url: parsed.toString(), hostname };
}

/**
 * Perform an HTTP/HTTPS POST request pinned directly to a pre-validated IP
 * address via a custom `lookup` callback, eliminating DNS-rebinding TOCTOU.
 */
function pinnedHttpPost(urlString, { headers, body, pinnedAddress, pinnedFamily, signal }) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlString);
    const isHttps = parsed.protocol === 'https:';
    const transport = isHttps ? https : http;
    const hostname = stripIpDecoration(parsed.hostname);
    const bodyBuf = Buffer.from(typeof body === 'string' ? body : String(body ?? ''), 'utf8');
    const reqHeaders = {
      ...headers,
      host: parsed.host,
      'content-length': String(bodyBuf.byteLength),
    };
    const options = {
      protocol: parsed.protocol,
      hostname,
      port: parsed.port ? Number(parsed.port) : (isHttps ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: 'POST',
      headers: reqHeaders,
      agent: false,
      signal,
      lookup: (_host, lookupOpts, cb) => {
        const callback = typeof lookupOpts === 'function' ? lookupOpts : cb;
        if (lookupOpts && typeof lookupOpts === 'object' && lookupOpts.all) {
          callback(null, [{ address: pinnedAddress, family: pinnedFamily }]);
        } else {
          callback(null, pinnedAddress, pinnedFamily);
        }
      },
      ...(isHttps && isIP(hostname) === 0 ? { servername: hostname } : {}),
    };
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(value);
    };
    const req = transport.request(options, (res) => {
      const status = Number(res.statusCode ?? 0);
      res.resume();
      if (status >= 300 && status < 400) {
        res.destroy();
        finish(new Error(`webhook redirect refused (HTTP ${status})`));
        return;
      }
      res.on('end', () => finish(null, { ok: status >= 200 && status < 300, status }));
      res.on('error', (err) => finish(err));
    });
    req.on('error', (err) => finish(err));
    req.end(bodyBuf);
  });
}

const DEFAULT_EVENTS = Object.freeze([
  'auto/paused',
  'auto/waiting',
  'auto/wait_timeout',
  'auto/stopped',
  'node/stalled',
  'project/delivered',
  'appeal/opened',
  'notifications/test',
]);

const REASON_LABELS = Object.freeze({
  needUserDecision: '🟡 需要人工决策',
  maxWallClock: '⏰ 单窗口时间预算已到',
  maxTotalWallClock: '⏰ 项目累计总时间预算已到',
  maxTokens: '💰 Token 预算已达上限',
  maxCost: '💰 费用预算已达上限',
  maxCycles: '🔁 规划轮次已达上限',
  errors: '🔴 自动挡连续错误熔断暂停',
  noProgress: '🟠 自动挡无新进展暂停',
  deadlock: '🔴 分支全部阻塞死锁暂停',
  quota_backoff: '⏳ 模型配额耗尽等待重置',
  maxNodes: '📊 节点数已达上限',
  maxDeferred: '📊 搁置节点数已达上限',
  hostRestarted: '🔄 服务重启后保持暂停等待确认',
  goalReached: '✅ 目标已达成',
  goalInfeasible: '⛔ 目标已证伪不可达（优雅停机）',
  goalPlateau: '📉 收益进入平台期（优雅停机）',
  waitTimeout: '⏳ 资源/设备等待超时告警',
  recoveryBlocked: '🛑 自动恢复受阻，需人工介入',
  recoveryExhausted: '🟠 自动恢复次数已用完',
});

export function detectWebhookKind(url, configuredKind = 'auto') {
  if (configuredKind && configuredKind !== 'auto') return configuredKind;
  const u = String(url ?? '').toLowerCase();
  if (u.includes('open.feishu.cn') || u.includes('open.larksuite.com')) return 'feishu';
  if (u.includes('oapi.dingtalk.com')) return 'dingtalk';
  if (u.includes('qyapi.weixin.qq.com')) return 'wecom';
  if (u.includes('hooks.slack.com')) return 'slack';
  return 'generic';
}

export function formatNotificationMessage(project, eventType, detail = {}) {
  const projectName = project?.name || project?.id || 'MetaInfer';
  const projectId = project?.id || '';
  const reason = detail?.reason ? (REASON_LABELS[detail.reason] || detail.reason) : '';
  let title = `[MetaInfer] ${projectName}`;
  const lines = [`项目：${projectName} (${projectId})`];

  if (eventType === 'auto/paused') {
    title = `[MetaInfer] ${projectName} — ${reason || '自动挡已暂停'}`;
    lines.push(`事件：自动挡暂停（${detail?.reason || 'unknown'}）`);
    if (detail?.note) lines.push(`说明：${String(detail.note).slice(0, 600)}`);
    if (Number.isFinite(detail?.activeWallMs) && detail.activeWallMs > 0) {
      lines.push(`累计运行：${Math.round(detail.activeWallMs / 60_000)} 分钟`);
    }
  } else if (eventType === 'auto/waiting') {
    title = `[MetaInfer] ${projectName} — 🟡 等待人工确认提案`;
    lines.push(`事件：自动挡等待人工审批（${detail?.reason || 'awaitingConfirmation'}）`);
    if (detail?.note) lines.push(`说明：${String(detail.note).slice(0, 600)}`);
  } else if (eventType === 'auto/wait_timeout') {
    title = `[MetaInfer] ${projectName} — ⏳ 资源/设备等待超时告警`;
    lines.push(`事件：全权限自动等待资源超时（${detail?.reason || 'waitTimeout'}）`);
    if (detail?.note) lines.push(`说明：${String(detail.note).slice(0, 600)}`);
  } else if (eventType === 'auto/stopped') {
    title = `[MetaInfer] ${projectName} — ⏹ 自动挡运行已结束/停止`;
    lines.push('事件：自动挡已停止运行');
    if (Number.isFinite(detail?.activeWallMs) && detail.activeWallMs > 0) {
      lines.push(`累计运行：${Math.round(detail.activeWallMs / 60_000)} 分钟`);
    }
  } else if (eventType === 'node/stalled') {
    title = `[MetaInfer] ${projectName} — ⚠️ 节点失活卡死已强杀释放 GPU`;
    lines.push(`节点：${detail?.nodeId || 'unknown'}`);
    if (detail?.message) lines.push(`详情：${String(detail.message).slice(0, 600)}`);
  } else if (eventType === 'project/delivered') {
    title = `[MetaInfer] ${projectName} — 📦 实验成果已交付`;
    lines.push(`胜出节点：${detail?.nodeId || ''} (${detail?.nodeTitle || ''})`);
    lines.push(`交付分支：${detail?.deliveryBranch || ''} · 合入主目录：${detail?.appliedToMain ? '是' : '否'}`);
    if (detail?.warning) lines.push(`提示：${detail.warning}`);
  } else if (eventType === 'appeal/opened') {
    title = `[MetaInfer] ${projectName} — 🛑 高危操作等待人工裁决`;
    if (detail?.note) lines.push(`说明：${String(detail.note).slice(0, 600)}`);
  } else if (eventType === 'notifications/test') {
    title = `[MetaInfer] ${projectName} — ✅ Webhook 通知连通性测试`;
    lines.push('这是一条来自 MetaInfer Research Lab 的测试通知，配置已生效。');
  } else {
    title = `[MetaInfer] ${projectName} — ${eventType}`;
    if (detail?.note || detail?.message) lines.push(`详情：${String(detail.note || detail.message).slice(0, 600)}`);
  }

  lines.push(`时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`);
  return { title, text: lines.join('\n') };
}

export function buildWebhookRequest(webhook, payload) {
  const kind = detectWebhookKind(webhook.url, webhook.kind);
  let url = webhook.url;
  const headers = { 'content-type': 'application/json; charset=utf-8' };
  let body;

  if (kind === 'feishu') {
    const timestamp = String(Math.floor(Date.now() / 1000));
    body = {
      msg_type: 'interactive',
      card: {
        header: { title: { tag: 'plain_text', content: payload.title } },
        elements: [{ tag: 'markdown', content: payload.text }],
      },
    };
    if (webhook.secret) {
      const sign = createHmac('sha256', `${timestamp}\n${webhook.secret}`).update('').digest('base64');
      body.timestamp = timestamp;
      body.sign = sign;
    }
  } else if (kind === 'dingtalk') {
    if (webhook.secret) {
      const ts = String(Date.now());
      const sign = encodeURIComponent(
        createHmac('sha256', webhook.secret).update(`${ts}\n${webhook.secret}`).digest('base64'),
      );
      url += (url.includes('?') ? '&' : '?') + `timestamp=${ts}&sign=${sign}`;
    }
    body = { msgtype: 'markdown', markdown: { title: payload.title, text: `### ${payload.title}\n\n${payload.text.replace(/\n/g, '\n\n')}` } };
  } else if (kind === 'wecom') {
    body = { msgtype: 'markdown', markdown: { content: `### ${payload.title}\n${payload.text}` } };
  } else if (kind === 'slack') {
    body = { text: `*${payload.title}*\n${payload.text}` };
  } else {
    body = {
      source: 'metainfer-research-lab',
      event: payload.eventType,
      projectId: payload.projectId,
      projectName: payload.projectName,
      title: payload.title,
      text: payload.text,
      detail: payload.detail,
      timestamp: Date.now(),
    };
  }
  return { url, kind, headers, body: JSON.stringify(body) };
}

export function createNotifier({ logger = null, fetchImpl = globalThis.fetch, lookupImpl = dnsLookup, env = process.env, allowPrivateNetwork = undefined } = {}) {
  const lastSent = new Map(); // dedupKey -> epoch ms

  function isPrivateAllowed(project, wh = null) {
    return Boolean(
      allowPrivateNetwork === true
      || env?.METAINFER_ALLOW_PRIVATE_WEBHOOKS === '1'
      || project?.config?.notifications?.allowPrivateNetwork === true
      || wh?.allowPrivateNetwork === true,
    );
  }

  function envWebhooks() {
    const raw = String(env?.METAINFER_WEBHOOK_URL ?? '').trim();
    if (!raw) return [];
    const kind = String(env?.METAINFER_WEBHOOK_KIND ?? 'auto').trim() || 'auto';
    const secret = String(env?.METAINFER_WEBHOOK_SECRET ?? '').trim() || undefined;
    const allowPriv = allowPrivateNetwork === true || env?.METAINFER_ALLOW_PRIVATE_WEBHOOKS === '1';
    return raw
      .split(',')
      .map((u) => u.trim())
      .filter((u) => validateWebhookUrl(u, { allowPrivateNetwork: allowPriv }).ok)
      .map((url) => ({
        url,
        kind,
        ...(secret ? { secret } : {}),
      }));
  }

  function targetsFor(project, eventType, { force = false } = {}) {
    const cfg = project?.config?.notifications;
    const out = [];
    if (cfg && cfg.enabled !== false && Array.isArray(cfg.webhooks)) {
      const allowed = Array.isArray(cfg.events) && cfg.events.length > 0 ? cfg.events : DEFAULT_EVENTS;
      if (force || allowed.includes(eventType) || allowed.includes('*')) {
        for (const row of cfg.webhooks) {
          if (row && typeof row.url === 'string') {
            const checked = validateWebhookUrl(row.url, { allowPrivateNetwork: isPrivateAllowed(project, row) });
            if (checked.ok) {
              out.push({ ...row, url: row.url.trim() });
            }
          }
        }
      }
    }
    if (force || DEFAULT_EVENTS.includes(eventType)) {
      for (const row of envWebhooks()) {
        if (!out.some((x) => x.url === row.url)) out.push(row);
      }
    }
    return out;
  }

  async function dispatch(project, eventType, detail = {}, { force = false } = {}) {
    const targets = targetsFor(project, eventType, { force });
    if (targets.length === 0) return { sent: 0, skipped: 'no_webhooks', results: [] };
    const cooldownMs = force ? 0 : Math.max(0, Number(project?.config?.notifications?.cooldownMs ?? 300_000));
    const dedupKey = `${project?.id ?? ''}:${eventType}:${detail?.reason ?? detail?.nodeId ?? ''}`;
    const now = Date.now();
    if (cooldownMs > 0 && now - (lastSent.get(dedupKey) ?? 0) < cooldownMs) {
      return { sent: 0, skipped: 'cooldown', results: [] };
    }
    lastSent.set(dedupKey, now);
    if (lastSent.size > 512) {
      for (const [k, ts] of lastSent) if (now - ts > 3_600_000) lastSent.delete(k);
    }

    const formatted = formatNotificationMessage(project, eventType, detail);
    const payload = {
      eventType,
      projectId: project?.id ?? null,
      projectName: project?.name ?? null,
      title: formatted.title,
      text: formatted.text,
      detail,
    };

    const results = [];
    for (const wh of targets) {
      const req = buildWebhookRequest(wh, payload);
      try {
        if (typeof fetchImpl !== 'function') throw new Error('fetch is unavailable');
        const privAllowed = isPrivateAllowed(project, wh);
        const checked = validateWebhookUrl(req.url, { allowPrivateNetwork: privAllowed });
        if (!checked.ok) throw new Error(checked.reason);
        const usePinnedTransport = fetchImpl === globalThis.fetch;
        let pinnedAddress = null;
        let pinnedFamily = 0;
        if (usePinnedTransport) {
          const literalFamily = isIP(checked.hostname);
          if (literalFamily !== 0) {
            if (isCloudMetadataIp(checked.hostname)) {
              throw new Error(`webhook IP is forbidden metadata endpoint (${checked.hostname})`);
            }
            if (!privAllowed && isPrivateOrReservedIp(checked.hostname)) {
              throw new Error(`webhook IP is private/reserved (${checked.hostname})`);
            }
            pinnedAddress = checked.hostname;
            pinnedFamily = literalFamily;
          } else {
            const addrs = await lookupImpl(checked.hostname, { all: true, verbatim: true });
            if (!Array.isArray(addrs) || addrs.length === 0) {
              throw new Error(`webhook DNS lookup returned no addresses (${checked.hostname})`);
            }
            for (const entry of addrs) {
              if (!entry || typeof entry.address !== 'string' || !entry.address) {
                throw new Error('webhook DNS lookup returned invalid address record');
              }
              if (isCloudMetadataIp(entry.address)) {
                throw new Error(`webhook DNS resolved to forbidden metadata IP (${entry.address})`);
              }
              if (!privAllowed && isPrivateOrReservedIp(entry.address)) {
                throw new Error(`webhook DNS resolved to private/loopback IP (${entry.address})`);
              }
            }
            pinnedAddress = addrs[0].address;
            pinnedFamily = addrs[0].family || isIP(pinnedAddress);
          }
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error('webhook timeout')), 8_000);
        timer.unref?.();
        let res;
        try {
          res = usePinnedTransport
            ? await pinnedHttpPost(req.url, {
                headers: req.headers,
                body: req.body,
                pinnedAddress,
                pinnedFamily,
                signal: controller.signal,
              })
            : await fetchImpl(req.url, {
                method: 'POST',
                headers: req.headers,
                body: req.body,
                redirect: 'error',
                signal: controller.signal,
              });
        } finally {
          clearTimeout(timer);
        }
        results.push({ url: sanitizeWebhookUrl(wh.url), kind: req.kind, ok: res.ok, status: res.status });
      } catch (error) {
        reportFault('notifier.webhook', error);
        const safeUrl = sanitizeWebhookUrl(wh.url);
        const safeErr = redactSensitiveText(error?.message ?? String(error), { stripStacks: true });
        logger?.warn?.(`[metainfer-notifier] webhook ${safeUrl} failed: ${safeErr}`);
        results.push({ url: safeUrl, kind: req.kind, ok: false, error: safeErr });
      }
    }
    return { sent: results.filter((r) => r.ok).length, total: results.length, results };
  }

  function notify(project, eventType, detail = {}) {
    Promise.resolve()
      .then(() => dispatch(project, eventType, detail, { force: false }))
      .catch((fault) => reportFault('notifier.notify', fault));
  }

  return {
    notify,
    dispatch,
    sendTest: (project, detail = {}) => dispatch(project, 'notifications/test', detail, { force: true }),
    hasTargets: (project) => targetsFor(project, 'notifications/test', { force: true }).length > 0,
  };
}
