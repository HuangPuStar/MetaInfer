// #region Host API client
/** Error carrying the Host error-envelope code (or a transport code). */
class LabRequestError extends Error {
  constructor(code, message, status, nextStep) {
    super(typeof message === 'string' && message.length > 0 ? message : code);
    this.name = 'LabRequestError';
    this.code = typeof code === 'string' ? code : 'request_failed';
    this.status = typeof status === 'number' ? status : 0;
    this.nextStep = typeof nextStep === 'string' && nextStep.trim() !== '' ? nextStep.trim() : '';
  }
}

/** Abort errors are control flow, never user-visible failures. */
function isAbortError(error) {
  return Boolean(error) && (error.name === 'AbortError' || error.code === 'ABORT_ERR');
}

/** Compatibility state is memory-only and never authorizes a request. */
function operatorToken() {
  const token = typeof globalThis === 'undefined' ? '' : globalThis[OPERATOR_TOKEN_GLOBAL];
  return typeof token === 'string' ? token.trim() : '';
}

let operatorCredentialPromise = null;
let operatorCredentialReady = false;

/** Only explicit operator errors imply a credential failure, not all 403s. */
function operatorCredentialIssueOf(error) {
  return ['actor_required', 'operator_required', 'operator_invalid', 'operator_unavailable', 'operator_browser_required'].includes(error?.code);
}

function nextStepOf(error) {
  return typeof error?.nextStep === 'string' && error.nextStep.trim() !== ''
    ? error.nextStep.trim()
    : '';
}

function operatorLocation() {
  try {
    return globalThis.location ?? (globalThis.window && globalThis.window.location) ?? null;
  } catch (error) {
    reportClientFault('operator.location', error);
    return null;
  }
}

/** The only reload path is a deliberate user click. */
function reloadOperatorPage() {
  const location = operatorLocation();
  if (location === null || typeof location.reload !== 'function') return;
  try { location.reload(); } catch (error) { reportClientFault('operator.reload', error); }
}

function emitOperatorCredentialEvent(type) {
  const target = globalThis.window && typeof globalThis.window.dispatchEvent === 'function'
    ? globalThis.window
    : (typeof globalThis.dispatchEvent === 'function' ? globalThis : null);
  const Ctor = (globalThis.window && globalThis.window.CustomEvent) || globalThis.CustomEvent;
  if (target === null || typeof Ctor !== 'function') return;
  try { target.dispatchEvent(new Ctor(type)); } catch (error) { reportClientFault('operator.credentialEvent', error); }
}

function setOperatorCredential(credential) {
  for (const target of new Set([globalThis, globalThis.window])) {
    if (!target) continue;
    if (credential === null) {
      delete target[OPERATOR_TOKEN_GLOBAL];
      delete target[OPERATOR_ISSUED_AT_GLOBAL];
    } else {
      target[OPERATOR_TOKEN_GLOBAL] = credential.token;
      target[OPERATOR_ISSUED_AT_GLOBAL] = credential.issuedAt;
    }
  }
}

function noteOperatorCredentialFailure() {
  operatorCredentialReady = false;
  setOperatorCredential(null);
  emitOperatorCredentialEvent(OPERATOR_ISSUE_EVENT);
}

/** Share only a pending fetch. Every later protected request revalidates. */
function acquireOperatorCredential(t) {
  if (operatorCredentialPromise !== null) return operatorCredentialPromise;
  operatorCredentialPromise = Promise.resolve().then(async () => {
    const response = await fetch(ROUTES.operatorCredential, {
      method: 'GET',
      headers: { accept: 'application/json', 'x-metainfer-bootstrap': '1' },
      cache: 'no-store',
    });
    const payload = await response?.json();
    const credential = payload?.data;
    if (!response?.ok || payload?.ok !== true || typeof credential?.token !== 'string' || credential.token.trim() === '' || !Number.isFinite(credential.issuedAt)) {
      throw new LabRequestError('operator_unavailable', operatorCredentialMessage(t), response?.status);
    }
    setOperatorCredential(credential);
    operatorCredentialReady = true;
    emitOperatorCredentialEvent(OPERATOR_READY_EVENT);
    return credential.token;
  }).catch((error) => {
    noteOperatorCredentialFailure();
    throw new LabRequestError('operator_unavailable', operatorCredentialMessage(t), Number(error?.status) || 0);
  }).finally(() => { operatorCredentialPromise = null; });
  return operatorCredentialPromise;
}

/** Mounted permission controls react immediately, without a parent poll. */
function useOperatorCredential(t) {
  const [ready, setReady] = React.useState(() => operatorCredentialReady && operatorToken() !== '');
  React.useEffect(() => {
    const target = globalThis.window;
    const onReady = () => setReady(true);
    const onIssue = () => setReady(false);
    target?.addEventListener(OPERATOR_READY_EVENT, onReady);
    target?.addEventListener(OPERATOR_ISSUE_EVENT, onIssue);
    setReady(operatorCredentialReady && operatorToken() !== '');
    void acquireOperatorCredential(t).catch(error => reportClientFault('operator.credentialBootstrap', error));
    return () => {
      target?.removeEventListener(OPERATOR_READY_EVENT, onReady);
      target?.removeEventListener(OPERATOR_ISSUE_EVENT, onIssue);
    };
  }, [t]);
  return ready;
}

function operatorCredentialMessage(t) {
  return t('ws.operator.missing') + ' ' + t('ws.operator.nextStep');
}

/**
 * Header-whitelisting proxies (such as the Mothership workbench relay) drop
 * custom request headers but forward `accept` verbatim, so the operator
 * credential also rides as an accept media-type parameter. The explicit header
 * remains the primary channel; the credential never enters storage or a URL.
 */
function withOperatorAccept(accept, token) {
  if (typeof token !== 'string' || token === '') return accept;
  return accept + '; metainfer-operator=' + token;
}

/** Turn a thrown value into one localized, actionable, sanitized line. */
function describeError(error, t) {
  return formatClientError(error, t);
}

/**
 * Fetch one JSON envelope. Host responses are `{ok:true,data}` or
 * `{ok:false,error:{code,message,nextStep}}`; a flat `{ok:true,...}` body
 * is tolerated.
 * @param path relative route including its query string.
 * @param options `{method, body, signal}`.
 * @param t locale-bound translator.
 */

async function requestJson(path, options, t) {
  const settings = options === null || options === undefined ? {} : options;
  const init = {
    method: typeof settings.method === 'string' ? settings.method.toUpperCase() : 'GET',
    headers: { accept: 'application/json' },
  };
  if (settings.signal) init.signal = settings.signal;
  if (settings.body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(settings.body);
  }
  // Read-only routes remain usable when bootstrap is unavailable. Dashboard
  // GET can create/update server state, so it is a protected operation too.
  const protectedRequest = !['GET', 'HEAD', 'OPTIONS'].includes(init.method)
    || (init.method === 'GET' && path.split('?')[0] === ROUTES.dashboard);
  if (settings.signal?.aborted) settings.signal.throwIfAborted();
  if (protectedRequest) {
    const token = await acquireOperatorCredential(t);
    init.headers['x-metainfer-operator'] = token;
    init.headers['accept'] = withOperatorAccept(init.headers['accept'], token);
    // One caller cancelling must not cancel the shared bootstrap, but must
    // never allow that caller's protected operation to proceed afterwards.
    if (settings.signal?.aborted) settings.signal.throwIfAborted();
  }
  const response = await fetch(path, init);
  let payload = null;
  try {
    payload = await response?.json();
  } catch (error) {
    payload = null;
  }
  const envelopeError = payload !== null && typeof payload === 'object' && payload?.ok === false
    ? (payload?.error !== null && typeof payload?.error === 'object' ? payload?.error : {})
    : null;
  if (response?.status === 401 || response?.status === 403) {
    const code = envelopeError && typeof envelopeError.code === 'string' && envelopeError.code
      ? envelopeError.code
      : 'unauthorized';
    const message = envelopeError && typeof envelopeError.message === 'string' && envelopeError.message
      ? envelopeError.message
      : t('error.unauthorized');
    const nextStep = nextStepOf(envelopeError);
    if (operatorCredentialIssueOf({ code })) noteOperatorCredentialFailure();
    throw new LabRequestError(code, message, response?.status, nextStep);
  }
  if (!response?.ok && envelopeError === null) {
    throw new LabRequestError('http_' + response?.status, t('error.http', { status: response?.status }), response?.status);
  }
  if (payload === null || typeof payload !== 'object') {
    throw new LabRequestError('bad_body', t('error.unknown'), response?.status);
  }
  if (envelopeError !== null) {
    const code = typeof envelopeError.code === 'string' && envelopeError.code ? envelopeError.code : 'command_failed';
    const message = typeof envelopeError.message === 'string' && envelopeError.message
      ? envelopeError.message
      : t('error.unknown');
    const nextStep = nextStepOf(envelopeError);
    if (operatorCredentialIssueOf({ code })) noteOperatorCredentialFailure();
    throw new LabRequestError(code, message, response?.status, nextStep);
  }
  if (payload?.data !== undefined) return payload?.data;
  const flat = {};
  for (const key of Object.keys(payload)) if (key !== 'ok') flat[key] = payload[key];
  return flat;
}

/**
 * Replay is a bounded API: its first page caps nodes/events, so a client
 * that fetches once silently drops the tail. Follow `nextNodeCursor` and
 * `nextSeq` until both streams are exhausted, then merge by identity.
 */
async function fetchReplayAll(projectId, signal, t, options = {}) {
  const nodeLimit = Number.isFinite(options.nodeLimit) ? Math.max(1, Math.min(5000, Math.trunc(options.nodeLimit))) : 2000;
  const eventLimit = Number.isFinite(options.limit) ? Math.max(1, Math.min(5000, Math.trunc(options.limit))) : 2000;
  const maxPages = Number.isFinite(options.maxPages) ? Math.max(1, Math.trunc(options.maxPages)) : 50;
  const nodes = new Map();
  const edges = new Map();
  const events = new Map();
  let cursor = null;
  let afterSeq = 0;
  let revision = 0;
  let project = null;
  let startAt = Infinity;
  let endAt = -Infinity;
  let pages = 0;
  let nodesDone = false;
  let eventsDone = false;
  let truncated = null;
  while (pages < maxPages) {
    let url = ROUTES.replay + '?projectId=' + encodeURIComponent(projectId)
      + '&limit=' + encodeURIComponent(String(eventLimit))
      + '&nodeLimit=' + encodeURIComponent(String(nodeLimit))
      + '&afterSeq=' + encodeURIComponent(String(afterSeq));
    if (cursor) url += '&nodeCursor=' + encodeURIComponent(cursor);
    const data = await requestJson(url, { signal }, t);
    pages += 1;
    project = data?.project ?? project;
    revision = Math.max(revision, Number(data?.revision) || 0);
    const pageStart = Number(data?.startAt);
    const pageEnd = Number(data?.endAt);
    if (Number.isFinite(pageStart)) startAt = Math.min(startAt, pageStart);
    if (Number.isFinite(pageEnd)) endAt = Math.max(endAt, pageEnd);
    // Nodes and events have independent cursors. Never restart the node
    // stream at page one just because more event pages are available.
    if (!nodesDone) {
      for (const node of Array.isArray(data?.nodes) ? data.nodes : []) {
        if (node && typeof node.id === 'string') nodes.set(node.id, node);
      }
      for (const edge of Array.isArray(data?.edges) ? data.edges : []) {
        if (!edge || typeof edge.from !== 'string' || typeof edge.to !== 'string') continue;
        edges.set(edge.from + '\u0000' + edge.to, edge);
      }
      cursor = typeof data?.nextNodeCursor === 'string' && data.nextNodeCursor ? data.nextNodeCursor : null;
      nodesDone = cursor === null;
    }
    if (!eventsDone) {
      const pageEvents = Array.isArray(data?.events) ? data.events : [];
      let lastSeq = afterSeq;
      for (const event of pageEvents) {
        if (!event || !Number.isFinite(Number(event.seq))) continue;
        events.set(Number(event.seq), event);
        lastSeq = Math.max(lastSeq, Number(event.seq));
      }
      // The store may cap or underfill a page. Only the Host knows whether
      // another page exists. Keep an older-Host fallback for linked upgrades.
      const more = typeof data?.eventHasMore === 'boolean'
        ? data.eventHasMore
        : pageEvents.length >= Math.min(eventLimit, 1000);
      const nextSeq = Math.max(lastSeq, Number(data?.nextSeq) || 0);
      if (more && nextSeq <= afterSeq) {
        truncated = { pages, nodes: !nodesDone, events: true };
        break;
      }
      afterSeq = nextSeq;
      eventsDone = !more;
    }
    if (nodesDone && eventsDone) break;
    if (pages === maxPages) truncated = { pages, nodes: !nodesDone, events: !eventsDone };
  }
  return {
    projectId,
    project,
    startAt: Number.isFinite(startAt) ? startAt : 0,
    endAt: Number.isFinite(endAt) ? endAt : 0,
    nodes: [...nodes.values()],
    edges: [...edges.values()],
    events: [...events.values()].sort((a, b) => Number(a.seq) - Number(b.seq)),
    revision,
    nextSeq: afterSeq,
    nextNodeCursor: cursor,
    _truncated: truncated,
  };
}

function utf8BytesOf(value) {
  try {
    const text = JSON.stringify(value) ?? '';
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length;
    if (typeof Buffer !== 'undefined') return Buffer.byteLength(text, 'utf8');
    return text.length;
  } catch (error) {
    reportClientFault('payload.byteCount', error);
    return 0;
  }
}

/** Typed Host calls; query strings are always URL-encoded. */
const api = {
  health(signal, t) {
    return requestJson(ROUTES.health, { signal }, t);
  },
  inspectRepo(repoPath, signal, t) {
    return requestJson(ROUTES.repo + '?path=' + encodeURIComponent(repoPath), { signal }, t);
  },
  /** Local checks are read-only. Only an explicit remote request may clone. */
  prepareRepo(repoPath, signal, t, options = {}) {
    const preview = /^(?:[a-z]:[\\/]|[\\/])/i.test(repoPath);
    const body = {
      repoPath,
      ...(preview ? { preview: true } : {}),
      ...(options?.createIfMissing === true ? { createIfMissing: true } : {}),
      ...(options?.allowNestedRepo === true ? { allowNestedRepo: true } : {}),
    };
    return requestJson(ROUTES.repoPrepare, { method: 'POST', body, signal }, t);
  },
  gitStatus(signal, t) {
    return requestJson(ROUTES.git, { signal }, t);
  },
  /** Installing software always needs an explicit confirmation flag. */
  installGit(signal, t) {
    return requestJson(ROUTES.gitInstall, { method: 'POST', body: { confirmed: true }, signal }, t);
  },
  listProjects(signal, t) {
    return requestJson(ROUTES.projects, { signal }, t);
  },
  createProject(body, signal, t) {
    return requestJson(ROUTES.projects, { method: 'POST', body, signal }, t);
  },
  fetchState(projectId, revision, signal, t, cursor, limit) {
    let path = ROUTES.state + '?projectId=' + encodeURIComponent(projectId);
    if (typeof revision === 'number' && Number.isFinite(revision)) path += '&revision=' + encodeURIComponent(String(revision));
    if (typeof cursor === 'string' && cursor) path += '&cursor=' + encodeURIComponent(cursor);
    if (typeof limit === 'number' && Number.isFinite(limit)) path += '&limit=' + encodeURIComponent(String(limit));
    return requestJson(path, { signal }, t);
  },
  async fetchStateAll(projectId, revision, signal, t, options = {}) {
    const first = await this.fetchState(projectId, revision, signal, t, null, 1000);
    if (first === null || typeof first !== 'object' || first.unchanged === true || !first.nextCursor) return first;
    const maxBytes = Number.isFinite(options.maxBytes) ? Math.max(0, Number(options.maxBytes)) : 5 * 1024 * 1024;
    const maxPages = Number.isFinite(options.maxPages) ? Math.max(1, Math.trunc(options.maxPages)) : 20;
    const nodes = Array.isArray(first.nodes) ? first.nodes.slice() : [];
    const edges = Array.isArray(first.edges) ? first.edges.slice() : [];
    let cursor = first.nextCursor;
    let pages = 1;
    let loadedBytes = utf8BytesOf(first);
    let truncation = null;
    const totalNodes = Number(first?._truncated?.nodes?.total) || nodes.length;
    while (cursor && pages < maxPages) {
      const page = await this.fetchState(projectId, null, signal, t, cursor, 1000);
      if (page === null || typeof page !== 'object' || page.unchanged === true) break;
      const pageBytes = utf8BytesOf(page);
      if (loadedBytes + pageBytes > maxBytes) {
        truncation = {
          reason: 'byteBudget',
          bytes: { loaded: loadedBytes, max: maxBytes, nextPage: pageBytes },
          nodes: { shown: nodes.length, total: totalNodes },
          cursor,
        };
        break;
      }
      if (Array.isArray(page.nodes)) nodes.push(...page.nodes);
      if (Array.isArray(page.edges)) edges.push(...page.edges);
      loadedBytes += pageBytes;
      cursor = page.nextCursor ?? null;
      pages += 1;
    }
    if (cursor && truncation === null) {
      truncation = {
        reason: pages >= maxPages ? 'pageLimit' : 'more',
        bytes: { loaded: loadedBytes, max: maxBytes, nextPage: null },
        nodes: { shown: nodes.length, total: totalNodes },
        cursor,
      };
    }
    const seen = new Set();
    const uniqueEdges = edges.filter((edge) => {
      const key = `${edge.from}->${edge.to}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return { ...first, nodes, edges: uniqueEdges, nextCursor: cursor, _truncated: truncation };
  },
  fetchFacts(projectId, signal, t) {
    return requestJson(ROUTES.facts + '?projectId=' + encodeURIComponent(projectId), { signal }, t);
  },
  fetchMetrics(projectId, signal, t) {
    return requestJson(ROUTES.metrics + '?projectId=' + encodeURIComponent(projectId), { signal }, t);
  },
  fetchExperts(projectId, signal, t) {
    return requestJson(ROUTES.experts + '?projectId=' + encodeURIComponent(projectId), { signal }, t);
  },
  fetchCopilot(projectId, signal, t) {
    return requestJson(ROUTES.copilot + '?projectId=' + encodeURIComponent(projectId), { signal }, t);
  },
  fetchIntents(projectId, signal, t, limit = 100, kind = null) {
    let path = ROUTES.intents + '?projectId=' + encodeURIComponent(projectId) + '&limit=' + encodeURIComponent(String(limit));
    if (typeof kind === 'string' && kind) path += '&kind=' + encodeURIComponent(kind);
    return requestJson(path, { signal }, t);
  },
  fetchDisputes(projectId, signal, t, status = null) {
    let path = ROUTES.disputes + '?projectId=' + encodeURIComponent(projectId);
    if (typeof status === 'string' && status) path += '&status=' + encodeURIComponent(status);
    return requestJson(path, { signal }, t);
  },
  fetchDisputeClasses(projectId, signal, t) {
    return requestJson(ROUTES.disputeClasses, { signal }, t);
  },
  fetchObserver(projectId, signal, t) {
    return requestJson(ROUTES.observer + '?projectId=' + encodeURIComponent(projectId), { signal }, t);
  },
  waitForEvents(projectId, signal, t, after = null, timeoutMs = 60000) {
    let path = ROUTES.eventsWait + '?projectId=' + encodeURIComponent(projectId) + '&timeoutMs=' + encodeURIComponent(String(timeoutMs));
    if (after !== null && after !== undefined) path += '&after=' + encodeURIComponent(String(after));
    return requestJson(path, { signal }, t);
  },
  fetchRotations(projectId, signal, t) {
    return requestJson(ROUTES.rotations + '?projectId=' + encodeURIComponent(projectId), { signal }, t);
  },
  rotateExpert(projectId, signal, t, body = {}) {
    return requestJson(ROUTES.rotations, { method: 'POST', body: { projectId, ...body }, signal }, t);
  },
  arbitrateDispute(projectId, signal, t, body = {}) {
    return requestJson(ROUTES.arbitrate, { method: 'POST', body: { projectId, ...body }, signal }, t);
  },
  fetchBudgets(projectId, signal, t) {
    return requestJson(ROUTES.budgets + '?projectId=' + encodeURIComponent(projectId), { signal }, t);
  },
  fetchReviews(projectId, signal, t) {
    return requestJson(ROUTES.reviews + '?projectId=' + encodeURIComponent(projectId), { signal }, t);
  },
  fetchRetrospectives(projectId, signal, t) {
    return requestJson(ROUTES.retrospective + '?projectId=' + encodeURIComponent(projectId), { signal }, t);
  },
  generateRetrospective(projectId, signal, t, title = null) {
    return requestJson(ROUTES.retrospective, { method: 'POST', body: { projectId, title }, signal }, t);
  },
  fetchNode(projectId, nodeId, signal, t) {
    return requestJson(ROUTES.node + '?projectId=' + encodeURIComponent(projectId) + '&nodeId=' + encodeURIComponent(nodeId), { signal }, t);
  },
  fetchExplain(projectId, nodeId, signal, t) {
    // The cause chain often spans more than the Host default window (500
    // events): a busy project fills that in minutes and every cause then
    // renders "older than the event window". Ask for a wide window; the Host
    // still bounds it and reports truncation honestly.
    return requestJson(ROUTES.explain + '?projectId=' + encodeURIComponent(projectId) + '&nodeId=' + encodeURIComponent(nodeId) + '&window=50000', { signal }, t);
  },
  fetchChanges(projectId, revision, signal, t) {
    return requestJson('api/metainfer-research-lab/changes?projectId=' + encodeURIComponent(projectId) + '&revision=' + encodeURIComponent(String(revision)), { signal }, t);
  },
  fetchEvents(projectId, after, signal, t, limit, tail = false) {
    // `after` is exclusive; page.nextSeq is the last scanned event, not
    // the first unseen one. Only the initial view requests a recent tail.
    const afterParam = Number.isFinite(after) && after > 0 ? after : 0;
    const limitParam = Number.isFinite(Number(limit)) && Number(limit) > 0
      ? '&limit=' + encodeURIComponent(String(Math.trunc(Number(limit))))
      : '';
    return requestJson(
      ROUTES.events + '?projectId=' + encodeURIComponent(projectId) + '&after=' + encodeURIComponent(String(afterParam)) + limitParam + (tail ? '&tail=1' : ''),
      { signal },
      t,
    );
  },
  fetchRuns(projectId, signal, t) {
    return requestJson(ROUTES.runs + '?projectId=' + encodeURIComponent(projectId), { signal }, t);
  },
  fetchModels(projectId, signal, t) {
    const qs = projectId ? '?projectId=' + encodeURIComponent(projectId) : '';
    return requestJson(ROUTES.models + qs, { signal }, t);
  },
  fetchCluster(projectId, signal, t) {
    return requestJson(ROUTES.cluster + '?projectId=' + encodeURIComponent(projectId), { signal }, t);
  },
  fetchClusterConfig(signal, t) {
    return requestJson(ROUTES.clusterConfig, { signal }, t);
  },
  /** Issue #94: opened-trace inventory (no traceId) or one trace summary. */
  fetchTraces(signal, t) {
    return requestJson(ROUTES.trace, { signal }, t);
  },
  fetchTrace(traceId, view, params, t) {
    const search = new URLSearchParams({ traceId, view });
    const extra = asObject(params);
    for (const key of Object.keys(extra)) {
      const value = extra[key];
      if (value === undefined || value === null || value === '') continue;
      search.set(key, String(value));
    }
    return requestJson(ROUTES.trace + '?' + search.toString(), {}, t);
  },
  openTrace(payload, t) {
    return requestJson(ROUTES.commands, { method: 'POST', body: Object.assign({ type: 'trace.open' }, asObject(payload)) }, t);
  },
  /** Trace files a DAG node produced (read-only; the Host scans the worktree). */
  fetchTraceCandidates(projectId, nodeId, t, signal) {
    const search = new URLSearchParams({ view: 'candidates', projectId, nodeId });
    return requestJson(ROUTES.trace + '?' + search.toString(), { signal }, t);
  },
  /** Nodes that actually produced traces (cached Host scan; refresh=1 bypasses the cache). */
  fetchTraceNodes(projectId, t, refresh = false, signal) {
    const search = new URLSearchParams({ view: 'nodes', projectId });
    if (refresh === true) search.set('refresh', '1');
    return requestJson(ROUTES.trace + '?' + search.toString(), { signal }, t);
  },
  /** Multi-trace comparison aligned by kernel name; first id is the baseline. */
  fetchTraceCompare(traceIds, t) {
    const search = new URLSearchParams({ view: 'compare', traceIds: traceIds.join(',') });
    return requestJson(ROUTES.trace + '?' + search.toString(), {}, t);
  },
  fetchChat(projectId, signal, t) {
    return requestJson(ROUTES.chat + '?projectId=' + encodeURIComponent(projectId), { signal }, t);
  },
  /** Raw trace bytes for the embedded Perfetto UI (same-origin cookie read). */
  fetchTraceBytes(traceId, t) {
    const headers = { accept: 'application/json' };
    const operator = operatorToken();
    if (operator !== '') {
      headers['x-metainfer-operator'] = operator;
      headers['accept'] = withOperatorAccept(headers['accept'], operator);
    }
    return fetch(ROUTES.trace + '?traceId=' + encodeURIComponent(traceId) + '&view=bytes', { headers }).then(async (response) => {
      if (!response || response.ok === false) {
        throw new LabRequestError('trace_bytes_unavailable', t('ws.trace.perfetto.unavailable'), response?.status);
      }
      const disposition = typeof response.headers?.get === 'function' ? String(response.headers.get('content-disposition') || '') : '';
      const buffer = await response.arrayBuffer();
      if (disposition === '' && buffer && buffer.byteLength > 0 && buffer.byteLength < 65536) {
        try {
          const decoded = new TextDecoder().decode(buffer);
          if (decoded.trimStart().startsWith('{')) {
            const payload = JSON.parse(decoded);
            if (payload && payload.ok === false && payload.error) {
              throw new LabRequestError(
                firstString(payload.error.code, 'trace_bytes_unavailable'),
                sanitizeErrorDetail(firstString(payload.error.message, t('ws.trace.perfetto.unavailable'))),
                response?.status,
              );
            }
          }
        } catch (parseErr) {
          reportClientFault('payload.parse', parseErr);
          if (parseErr instanceof LabRequestError) throw parseErr;
        }
      }
      return buffer;
    });
  },
  traceBytesUrl(traceId) {
    return ROUTES.trace + '?traceId=' + encodeURIComponent(traceId) + '&view=bytes';
  },
  fetchRun(projectId, runId, signal, t) {
    return requestJson(
      ROUTES.runs + '?projectId=' + encodeURIComponent(projectId) + '&runId=' + encodeURIComponent(runId),
      { signal },
      t,
    );
  },
  command(body, signal, t) {
    return requestJson(ROUTES.commands, { method: 'POST', body, signal }, t);
  },
  fetchReplay(projectId, signal, t) {
    return requestJson(ROUTES.replay + '?projectId=' + encodeURIComponent(projectId), { signal }, t);
  },
  fetchReplayAll(projectId, signal, t, options) {
    return fetchReplayAll(projectId, signal, t, options);
  },
  /** Query-based node selection. */
  fetchNodeQuery(projectId, query, signal, t) {
    const search = new URLSearchParams({ projectId });
    for (const key of ['status', 'kind', 'text', 'tag']) {
      if (typeof query?.[key] === 'string' && query[key] !== '') search.set(key, query[key]);
    }
    return requestJson(ROUTES.nodeQuery + '?' + search.toString(), { signal }, t);
  },
  /** Saved slices (views) of a project. */
  fetchSlices(projectId, signal, t) {
    return requestJson(ROUTES.slices + '?projectId=' + encodeURIComponent(projectId), { signal }, t);
  },
  /** Questions of a project (optionally filtered by status). */
  fetchQuestions(projectId, status, signal, t) {
    const search = new URLSearchParams({ projectId });
    if (typeof status === 'string' && status !== '') search.set('status', status);
    return requestJson(ROUTES.questions + '?' + search.toString(), { signal }, t);
  },
  /** One question (thread + status) for the live thread window. */
  fetchQuestion(projectId, questionId, signal, t) {
    const search = new URLSearchParams({ projectId, questionId });
    return requestJson(ROUTES.questions + '?' + search.toString(), { signal }, t);
  },
  /** Attributes (tags) of one subject. */
  fetchAttributes(projectId, subjectType, subjectId, signal, t) {
    const search = new URLSearchParams({ projectId, subjectType, subjectId });
    return requestJson(ROUTES.attributes + '?' + search.toString(), { signal }, t);
  },
  /** Collections (clusters) of a project. */
  fetchCollections(projectId, signal, t) {
    return requestJson(ROUTES.collections + '?projectId=' + encodeURIComponent(projectId), { signal }, t);
  },
  /** Newest WAL sequence for a project (one row, descending). */
  fetchWalLatest(projectId, signal, t) {
    const search = new URLSearchParams({ projectId, limit: '1', order: 'desc' });
    return requestJson(ROUTES.wal + '?' + search.toString(), { signal }, t);
  },
  /** Global search across a project's records. */
  fetchSearch(projectId, query, signal, t) {
    const search = new URLSearchParams({ projectId, q: String(query ?? '') });
    return requestJson(ROUTES.search + '?' + search.toString(), { signal }, t);
  },
  /** Project-scoped bookmarks. */
  fetchFavorites(projectId, signal, t) {
    return requestJson(ROUTES.favorites + '?projectId=' + encodeURIComponent(projectId), { signal }, t);
  },
  /** DAG write-ahead log: cursor/range read. */
  fetchWal(projectId, query = {}, t) {
    const search = new URLSearchParams({ projectId });
    for (const key of ['fromSeq', 'toSeq', 'limit']) {
      const value = query[key];
      if (value !== undefined && value !== null && String(value) !== '' && Number.isFinite(Number(value))) {
        search.set(key, String(value));
      }
    }
    if (typeof query.nodeId === 'string' && query.nodeId !== '') search.set('nodeId', query.nodeId);
    if (Array.isArray(query.kinds) && query.kinds.length > 0) search.set('kinds', query.kinds.join(','));
    if (typeof query.cursor === 'string' && query.cursor !== '') search.set('cursor', query.cursor);
    if (query.order === 'desc') search.set('order', 'desc');
    return requestJson(ROUTES.wal + '?' + search.toString(), {}, t);
  },
  fetchDashboard(projectId, signal, t) {
    return requestJson(ROUTES.dashboard + '?projectId=' + encodeURIComponent(projectId), { signal }, t);
  },
  saveDashboard(projectId, spec, signal, t) {
    return requestJson(ROUTES.dashboard, { method: 'POST', body: { projectId, spec }, signal }, t);
  },
  refreshDashboard(projectId, signal, t) {
    return requestJson(ROUTES.dashboardRefresh, { method: 'POST', body: { projectId }, signal }, t);
  },
  chatDashboard(projectId, text, signal, t) {
    return requestJson(ROUTES.dashboardChat, { method: 'POST', body: { projectId, text }, signal }, t);
  },
  saveDashboardLayout(projectId, layouts, signal, t) {
    return requestJson(ROUTES.dashboardLayout, { method: 'POST', body: { projectId, layouts }, signal }, t);
  },
  fetchExecution(projectId, nodeId, after, signal, t) {
    const cursor = Number.isFinite(Number(after)) ? Math.max(0, Math.trunc(Number(after))) : 0;
    return requestJson(
      ROUTES.execution + '?projectId=' + encodeURIComponent(projectId)
        + '&nodeId=' + encodeURIComponent(nodeId)
        + '&after=' + encodeURIComponent(String(cursor)),
      { signal },
      t,
    );
  },


};
// #endregion
