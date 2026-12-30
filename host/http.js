import { reportFault } from './observability/faults.js';
/**
 * M1 HTTP routes for the Host half.
 *
 * Exact paths below /api on `ctx.connection.fetch`; the Connection carrier only
 * admits authenticated owner peers. The Client half is the only intended caller
 * and uses relative URLs so mount prefixes keep working.
 *
 * Every well-formed request answers HTTP 200 with `{ok:true,data}` or
 * `{ok:false,error:{code,message}}`; the envelope, not the status code, carries
 * business results. Malformed JSON also answers the envelope so the UI can show
 * one consistent error path.
 */
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { publicView } from './kernel/actors.js';
import { redactSensitiveText } from './redaction.js';
import { kernelDetail, queryKernels, queryTimeline } from './profiler/trace.js';
import { compareTraces } from './profiler/compare.js';
import { actionCatalog, buildActionPrompt, buildNodeTask } from './profiler/prompts.js';
import { actorForSession } from './kernel/policy.js';

const PREFIX = '/api/metainfer-research-lab';

/**
 * One explicit policy for every HTTP method+path pair. This table is the
 * reviewable inventory: `read-only` routes never mint an actor,
 * `operator-token` routes require the Host-issued signed browser credential,
 * `owner-bootstrap` returns a current credential only to the admitted browser Peer,
 * and `refused` routes are registered only to return a named refusal.
 *
 * The registration wrapper below checks every pair at apply time, so a new
 * route cannot silently appear without a decision here.
 */
export const ROUTE_POLICY = Object.freeze([
  Object.freeze({ method: 'GET', path: `${PREFIX}/health`, policy: 'read-only' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/operator/credential`, policy: 'owner-bootstrap' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/projects`, policy: 'read-only' }),
  Object.freeze({ method: 'POST', path: `${PREFIX}/projects`, policy: 'operator-token' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/repo`, policy: 'read-only' }),
  Object.freeze({ method: 'POST', path: `${PREFIX}/repo/prepare`, policy: 'operator-token' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/git`, policy: 'read-only' }),
  Object.freeze({ method: 'POST', path: `${PREFIX}/git/install`, policy: 'operator-token' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/state`, policy: 'read-only' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/status`, policy: 'read-only' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/metrics`, policy: 'read-only' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/intents`, policy: 'read-only' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/experts`, policy: 'read-only' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/observer`, policy: 'read-only' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/events/wait`, policy: 'read-only' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/observe`, policy: 'read-only' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/rotations`, policy: 'read-only' }),
  Object.freeze({ method: 'POST', path: `${PREFIX}/rotations`, policy: 'operator-token' }),
  Object.freeze({ method: 'POST', path: `${PREFIX}/arbitrate`, policy: 'operator-token' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/disputes/classes`, policy: 'read-only' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/disputes`, policy: 'read-only' }),
  Object.freeze({ method: 'POST', path: `${PREFIX}/disputes`, policy: 'operator-token' }),
  Object.freeze({ method: 'POST', path: `${PREFIX}/disputes/resolve`, policy: 'operator-token' }),
  Object.freeze({ method: 'POST', path: `${PREFIX}/disputes/reopen`, policy: 'operator-token' }),
  Object.freeze({ method: 'POST', path: `${PREFIX}/disputes/sweep`, policy: 'refused', reason: 'scheduler-only', message: 'dispute timeout sweep is scheduler-only; the HTTP surface does not accept a caller clock', nextStep: 'let the scheduler sweep overdue disputes; use the dispute table to inspect pending rows' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/budgets`, policy: 'read-only' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/reviews`, policy: 'read-only' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/retrospective`, policy: 'read-only' }),
  Object.freeze({ method: 'POST', path: `${PREFIX}/retrospective`, policy: 'operator-token' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/node`, policy: 'read-only' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/explain`, policy: 'read-only' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/changes`, policy: 'read-only' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/events`, policy: 'read-only' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/cluster/config`, policy: 'read-only' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/cluster`, policy: 'read-only' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/models`, policy: 'read-only' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/chat`, policy: 'read-only' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/copilot`, policy: 'read-only' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/intake`, policy: 'read-only' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/runs`, policy: 'read-only' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/transcript`, policy: 'read-only' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/files/info`, policy: 'read-only' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/files/download`, policy: 'read-only' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/replay`, policy: 'read-only' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/dashboard`, policy: 'operator-token' }),
  Object.freeze({ method: 'POST', path: `${PREFIX}/dashboard`, policy: 'operator-token' }),
  Object.freeze({ method: 'POST', path: `${PREFIX}/dashboard/refresh`, policy: 'operator-token' }),
  Object.freeze({ method: 'POST', path: `${PREFIX}/dashboard/chat`, policy: 'operator-token' }),
  Object.freeze({ method: 'POST', path: `${PREFIX}/dashboard/layout`, policy: 'operator-token' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/execution`, policy: 'read-only' }),
  Object.freeze({ method: 'POST', path: `${PREFIX}/preemption/appeal`, policy: 'operator-token' }),
  Object.freeze({ method: 'POST', path: `${PREFIX}/migration/advance`, policy: 'operator-token' }),
  Object.freeze({ method: 'POST', path: `${PREFIX}/commands`, policy: 'operator-token' }),
  // Issue #94: the profiling viewer reads one opened trace. Mutations (open,
  // close, node creation) stay on POST /commands so this stays a pure read.
  Object.freeze({ method: 'GET', path: `${PREFIX}/trace`, policy: 'read-only' }),
  // DAG write-ahead log: cursor/range reads for schedulers and dashboards.
  Object.freeze({ method: 'GET', path: `${PREFIX}/wal`, policy: 'read-only' }),
  // Project-scoped bookmarks: read here, mutate through POST /commands.
  Object.freeze({ method: 'GET', path: `${PREFIX}/favorites`, policy: 'read-only' }),
  // Global search: titles, prompts, criteria, report text, commit hashes.
  Object.freeze({ method: 'GET', path: `${PREFIX}/search`, policy: 'read-only' }),
  // Collections (clusters): list/read here, mutate through POST /commands.
  Object.freeze({ method: 'GET', path: `${PREFIX}/collections`, policy: 'read-only' }),
  // Attributes (tags) and the namespace registry.
  Object.freeze({ method: 'GET', path: `${PREFIX}/attributes`, policy: 'read-only' }),
  Object.freeze({ method: 'GET', path: `${PREFIX}/namespaces`, policy: 'read-only' }),
  // Questions: list/read here, ask/answer through POST /commands (or the agent tool).
  Object.freeze({ method: 'GET', path: `${PREFIX}/questions`, policy: 'read-only' }),
  // Slices: saved views (selection/filter/pins).
  Object.freeze({ method: 'GET', path: `${PREFIX}/slices`, policy: 'read-only' }),
  // Query-based node selection (status/text/tag/kind -> ids).
  Object.freeze({ method: 'GET', path: `${PREFIX}/node-query`, policy: 'read-only' }),
]);

const ROUTE_POLICY_BY_KEY = new Map(ROUTE_POLICY.map((row) => [`${row.method} ${row.path}`, row]));
if (ROUTE_POLICY.length !== 63 || ROUTE_POLICY_BY_KEY.size !== ROUTE_POLICY.length) {
  throw new Error(`HTTP route policy must contain exactly ${ROUTE_POLICY.length} unique method+path pairs`);
}

/** Backwards-compatible dispute subset, still expressed relative to PREFIX. */
export const DISPUTE_ROUTE_POLICY = Object.freeze(
  ROUTE_POLICY
    .filter((row) => row.path.includes('/disputes') || row.path.endsWith('/arbitrate'))
    .map((row) => Object.freeze({ ...row, path: row.path.slice(PREFIX.length) })),
);

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
};

function json(payload) {
  return new Response(JSON.stringify(payload), { status: 200, headers: JSON_HEADERS });
}

function ok(data) {
  return json({ ok: true, data: publicView(data) });
}

function okResult(result) {
  if (result && result.ok === false) {
    const error = new Error(result.error?.message ?? 'request rejected');
    error.code = result.error?.code ?? 'rejected';
    throw error;
  }
  return ok(result);
}

function fail(error) {
  const code = typeof error?.code === 'string' ? error.code : 'internal_error';
  const rawMessage = typeof error?.message === 'string' ? error.message : String(error);
  const message = redactSensitiveText(rawMessage, { stripStacks: true });
  const nextStep = typeof error?.nextStep === 'string' && error.nextStep.trim()
    ? redactSensitiveText(error.nextStep.trim(), { stripStacks: true })
    : undefined;
  return json({ ok: false, error: publicView({ code, message, ...(nextStep ? { nextStep } : {}) }) });
}

function parseKernelIndex(raw) {
  if (raw === null || raw === undefined) return NaN;
  if (typeof raw === 'string' && raw.trim() === '') return NaN;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : NaN;
}

function query(request) {
  return new URL(request.url, 'http://localhost').searchParams;
}

/**
 * The browser operator token is a Host-issued credential carried in a header,
 * never in the JSON body or the URL. An absent or forged token stays an absent
 * actor, so the service still applies its default-deny path.
 *
 * Header-whitelisting proxies (such as the Mothership workbench relay) drop
 * custom request headers but forward `accept` verbatim, so the credential also
 * rides as an `accept` media-type parameter. The explicit header stays the
 * primary channel and keeps direct requests unchanged.
 */
function operatorTokenOf(request) {
  const header = request.headers.get('x-metainfer-operator');
  if (typeof header === 'string' && header !== '') return header;
  const accept = request.headers.get('accept');
  if (typeof accept !== 'string') return null;
  const match = accept.match(/(?:^|[;,\s])metainfer-operator=("?)([^";,\s]+)\1/i);
  return match ? match[2] : null;
}

function operatorActor(request, service) {
  if (typeof service?.verifyOperatorToken !== 'function') return null;
  const verdict = service.verifyOperatorToken(operatorTokenOf(request));
  if (verdict?.ok !== true) return null;
  return actorForSession({ sessionId: 'operator', kind: 'human' });
}

/**
 * HTTP JSON is data, never an identity. Drop actor-shaped fields recursively
 * so no route can accidentally forward a body-supplied human actor. The only
 * human actor on this surface comes from the verified operator token.
 */
const BODY_ACTOR_KEYS = new Set(['actor', 'actorKey', 'actorId']);
function stripBodyActors(value) {
  if (Array.isArray(value)) return value.map((entry) => stripBodyActors(entry));
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    if (BODY_ACTOR_KEYS.has(key)) continue;
    out[key] = stripBodyActors(entry);
  }
  return out;
}

// Bootstrap uses the documented Connection admission API, not a caller-supplied
// owner flag. API /connect peers are owners too but are not the browser Peer.
function bootstrapResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...JSON_HEADERS, pragma: 'no-cache', 'x-content-type-options': 'nosniff' },
  });
}

function bootstrapFailure(code, status) {
  return bootstrapResponse({ ok: false, error: { code, message: 'operator credential requires the authenticated browser connection' } }, status);
}

function browserBootstrapRefusal(request, connection) {
  // The x-metainfer-bootstrap marker cannot be required here: the Mothership
  // workbench relay forwards only a fixed header whitelist (accept,
  // content-type, range, if-none-match, if-modified-since plus the DSH
  // cookie), so the marker never reaches the Host. The owner admission below
  // is the authoritative check.
  try {
    if (typeof connection?.admit !== 'function' || !connection.browserPeer) {
      return bootstrapFailure('operator_unavailable', 503);
    }
    const admission = connection.admit(request);
    if (admission?.peer !== connection.browserPeer || admission.peer?.principal?.kind !== 'owner') {
      return bootstrapFailure('operator_browser_required', admission?.rejection === 401 ? 401 : 403);
    }
    return null;
  } catch (fault) {
    reportFault('http.browserBootstrapRefusal:201', fault);
    return bootstrapFailure('operator_unavailable', 503);
  }
}

function operatorRequired() {
  return json({
    ok: false,
    error: publicView({
      code: 'actor_required',
      message: 'this route requires the Host-issued operator token',
      nextStep: 'acquire the current operator credential through the authenticated browser connection, then repeat the operation manually',
    }),
  });
}

function refusedRoute(entry) {
  return json({
    ok: false,
    error: publicView({
      code: 'forbidden_action',
      message: entry?.message ?? `route is refused: ${entry?.reason ?? 'not exposed over HTTP'}`,
      ...(entry?.nextStep ? { nextStep: entry.nextStep } : {}),
    }),
  });
}

const MIME_BY_EXT = {
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.zip': 'application/zip',
  '.log': 'text/plain; charset=utf-8',
};

function mimeOf(name) {
  return MIME_BY_EXT[path.extname(name).toLowerCase()] ?? 'application/octet-stream';
}

async function readJsonBody(request) {
  try {
    const value = await request.json();
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('body must be a JSON object');
    }
    return stripBodyActors(value);
  } catch (error) {
    const wrapped = new Error(error instanceof Error ? error.message : 'invalid JSON body');
    wrapped.code = 'bad_request';
    throw wrapped;
  }
}

/**
 * Register the M1 routes and return one sync disposer.
 * @param ctx Cordis context with `connection` injected.
 * @param service the `metainferLab` Host service.
 */
export function registerHttpRoutes(ctx, service, { operatorAuthority = null, profiler = null } = {}) {
  const disposers = [];
  const requireProfiler = () => {
    if (!profiler) {
      throw Object.assign(new Error('the profiling trace store is not available on this Host'), { code: 'unavailable' });
    }
    return profiler;
  };
  const requireTrace = (traceId) => {
    const index = requireProfiler().get(traceId);
    if (!index) throw Object.assign(new Error(`unknown or evicted trace: ${traceId ?? ''}`), { code: 'trace_not_found' });
    return index;
  };

  const route = (path, methods, handler) => {
    for (const method of methods) {
      if (!ROUTE_POLICY_BY_KEY.has(`${method} ${path}`)) {
        throw new Error(`HTTP route ${method} ${path} has no policy row`);
      }
    }
    disposers.push(
      ctx.connection.fetch.register({
        path,
        methods,
        requestBody: 'buffered',
        fetch: async (request) => {
          try {
            const method = String(request.method ?? 'GET').toUpperCase();
            const entry = ROUTE_POLICY_BY_KEY.get(`${method} ${path}`);
            if (!entry) return fail(Object.assign(new Error(`HTTP route ${method} ${path} has no policy row`), { code: 'forbidden_action' }));
            if (entry.policy === 'refused') return refusedRoute(entry);
            if (entry.policy === 'owner-bootstrap') {
              const rejection = browserBootstrapRefusal(request, ctx.connection);
              if (rejection) return rejection;
            }
            let actor = null;
            if (entry.policy === 'operator-token') {
              actor = operatorActor(request, service);
              if (!actor) return operatorRequired();
            }
            return await handler(request, actor);
          } catch (error) {
            return fail(error);
          }
        },
      }),
    );
  };

  route(`${PREFIX}/health`, ['GET'], async () => ok(await service.health()));

  route(`${PREFIX}/operator/credential`, ['GET'], async () => {
    if (typeof operatorAuthority?.token !== 'string' || !operatorAuthority.token
      || !Number.isFinite(operatorAuthority.issuedAt)) {
      return bootstrapFailure('operator_unavailable', 503);
    }
    return bootstrapResponse({ ok: true, data: { token: operatorAuthority.token, issuedAt: operatorAuthority.issuedAt } });
  });

  route(`${PREFIX}/projects`, ['GET', 'POST'], async (request) => {
    if (request.method === 'GET') {
      const projects = await service.listProjects();
      return ok({ projects, count: projects.length });
    }
    const body = await readJsonBody(request);
    const result = await service.createProject(body);
    return ok(result);
  });

  route(`${PREFIX}/repo`, ['GET'], async (request) => {
    const repoPath = query(request).get('path');
    return ok(await service.validateRepo(repoPath));
  });

  // The wizard validates and prepares in one click: the service initialises a
  // plain directory or clones a URL, so the user never runs git by hand.
  route(`${PREFIX}/repo/prepare`, ['POST'], async (request) => {
    const body = await readJsonBody(request);
    return ok(await service.prepareRepo(body));
  });

  route(`${PREFIX}/git`, ['GET'], async () => ok(await service.gitStatus()));

  route(`${PREFIX}/git/install`, ['POST'], async (request) => {
    const body = await readJsonBody(request);
    return ok(await service.installGit(body));
  });

  route(`${PREFIX}/state`, ['GET'], async (request) => {
    const params = query(request);
    const projectId = params.get('projectId');
    const revision = params.get('revision');
    const limit = Number(params.get('limit'));
    const cursor = params.get('cursor');
    const leanParam = params.get('lean');
    return ok(await service.getState(projectId, revision, {
      // HTTP never returns unslim full records: `full` would bypass the byte
      // budget S11 relies on. Internal callers still use the service directly.
      // Every HTTP list is bounded; the client follows `nextCursor`. Above
      // 2,000 nodes the service defaults to the lean index projection; `lean=1`
      // or `lean=0` can override that default explicitly.
      limit: Number.isFinite(limit) && limit > 0 ? Math.min(5000, Math.trunc(limit)) : 1000,
      cursor: cursor || null,
      http: true,
      lean: leanParam === null ? undefined : !/^(0|false|no)$/i.test(leanParam),
    }));
  });

  route(`${PREFIX}/status`, ['GET'], async (request) => {
    const params = query(request);
    return ok(await service.statusFacts(params.get('projectId')));
  });

  route(`${PREFIX}/metrics`, ['GET'], async (request) => {
    const params = query(request);
    return ok(await service.metricsFor(params.get('projectId')));
  });

  route(`${PREFIX}/intents`, ['GET'], async (request) => {
    const params = query(request);
    const limit = params.get('limit');
    return ok(service.listIntents(params.get('projectId'), {
      limit: limit === null ? 100 : Number(limit),
      kind: params.get('kind') ?? null,
    }));
  });

  route(`${PREFIX}/experts`, ['GET'], async (request) => {
    const params = query(request);
    return ok(service.listExperts(params.get('projectId')));
  });

  route(`${PREFIX}/observer`, ['GET'], async (request) => {
    const params = query(request);
    return ok(service.observerSnapshot(params.get('projectId')));
  });

  route(`${PREFIX}/events/wait`, ['GET'], async (request) => {
    const params = query(request);
    const parseOptNum = (raw, fallback) => {
      if (raw === null || raw.trim() === '') return fallback;
      const n = Number(raw);
      return Number.isFinite(n) ? n : fallback;
    };
    return ok(await service.waitForEvents(params.get('projectId'), {
      after: parseOptNum(params.get('after'), null),
      timeoutMs: parseOptNum(params.get('timeoutMs'), undefined),
      pollMs: parseOptNum(params.get('pollMs'), undefined),
      signal: request.signal,
    }));
  });

  route(`${PREFIX}/observe`, ['GET'], async (request) => {
    const params = query(request);
    return ok(service.observe(params.get('projectId')));
  });

  route(`${PREFIX}/rotations`, ['GET', 'POST'], async (request, actor) => {
    if (request.method === 'GET') {
      const params = query(request);
      return ok(service.rotationStatus(params.get('projectId')));
    }
    const body = await readJsonBody(request);
    return okResult(await service.rotateExpert(body.projectId, body, actor));
  });

  route(`${PREFIX}/arbitrate`, ['POST'], async (request, actor) => {
    const body = await readJsonBody(request);
    return okResult(await service.arbitrate(body.projectId, body, actor));
  });

  route(`${PREFIX}/disputes/classes`, ['GET'], async () => ok(service.disputeClasses()));

  route(`${PREFIX}/disputes`, ['GET', 'POST'], async (request, actor) => {
    const params = query(request);
    if (request.method === 'GET') {
      return ok(service.listDisputes(params.get('projectId'), {
        limit: params.get('limit') === null ? 200 : Number(params.get('limit')),
        status: params.get('status') ?? null,
      }));
    }
    const body = await readJsonBody(request);
    return okResult(await service.openDispute(body.projectId, body, actor));
  });

  route(`${PREFIX}/disputes/resolve`, ['POST'], async (request, actor) => {
    const body = await readJsonBody(request);
    // Same limited-write gate as the `arbitrate` tool. The operator token is
    // the only HTTP credential that maps to a human actor; a forged body is
    // stripped before this handler and never becomes an actor.
    return okResult(await service.arbitrate(body.projectId, body, actor));
  });

  route(`${PREFIX}/disputes/reopen`, ['POST'], async (request, actor) => {
    const body = await readJsonBody(request);
    return okResult(await service.reopenDispute(body.projectId, body.disputeId, body, actor));
  });

  // Timeout adjudication is a scheduler action. Refuse it on HTTP instead of
  // allowing a caller-supplied clock to decide when a pending dispute expires.
  route(`${PREFIX}/disputes/sweep`, ['POST'], async () => json({
    ok: false,
    error: publicView({
      code: 'forbidden_action',
      message: 'dispute timeout sweep is scheduler-only; the HTTP surface does not accept a caller clock',
      nextStep: 'let the scheduler sweep overdue disputes; use the dispute table to inspect pending rows',
    }),
  }));

  route(`${PREFIX}/budgets`, ['GET'], async (request) => {
    const params = query(request);
    return ok(service.classBudgetReport(params.get('projectId')));
  });

  route(`${PREFIX}/reviews`, ['GET'], async (request) => {
    const params = query(request);
    const result = service.reviewClaimsAction(params.get('projectId'));
    // `reviewClaimsAction` returns a rejection envelope for a missing
    // orchestrator; lift it to the HTTP error envelope so the UI's normal
    // error path shows the reason instead of an empty claim list.
    if (result?.ok === false) {
      const error = new Error(result.error?.message ?? 'review claims unavailable');
      error.code = result.error?.code ?? 'unavailable';
      throw error;
    }
    return ok(result);
  });

  route(`${PREFIX}/retrospective`, ['GET', 'POST'], async (request, actor) => {
    const params = query(request);
    if (request.method === 'GET') {
      return ok(service.listRetrospectives(params.get('projectId'), {
        limit: params.get('limit') === null ? 20 : Number(params.get('limit')),
      }));
    }
    const body = await readJsonBody(request);
    return ok(await service.generateRetrospective(body.projectId, body, actor));
  });

  route(`${PREFIX}/node`, ['GET'], async (request) => {
    const params = query(request);
    return ok(await service.getNode(params.get('projectId'), params.get('nodeId')));
  });

  route(`${PREFIX}/explain`, ['GET'], async (request) => {
    const params = query(request);
    const window = params.get('window');
    return ok(service.explainNode(params.get('projectId'), params.get('nodeId'), {
      window: window !== null && Number.isFinite(Number(window)) ? Number(window) : undefined,
    }));
  });

  route(`${PREFIX}/changes`, ['GET'], async (request) => {
    const params = query(request);
    return ok(service.changesSince(params.get('projectId'), params.get('revision') ?? 0));
  });

  route(`${PREFIX}/events`, ['GET'], async (request) => {
    const params = query(request);
    const limit = params.get('limit');
    return ok(await service.getEvents(
      params.get('projectId'),
      params.get('after') ?? 0,
      { limit: limit === null ? 1000 : Number(limit), tail: params.get('tail') === '1' },
    ));
  });

  route(`${PREFIX}/cluster/config`, ['GET'], async () => ok(await service.getClusterConfig()));

  route(`${PREFIX}/cluster`, ['GET'], async (request) => {
    const params = query(request);
    return ok(await service.getCluster(params.get('projectId')));
  });

  route(`${PREFIX}/models`, ['GET'], async (request) => {
    const params = query(request);
    return ok(await service.getModels(params.get('projectId')));
  });

  route(`${PREFIX}/chat`, ['GET'], async (request) => {
    const params = query(request);
    return ok(await service.getChat(params.get('projectId')));
  });

  route(`${PREFIX}/copilot`, ['GET'], async (request) => {
    const params = query(request);
    return ok(await service.getCopilot(params.get('projectId')));
  });

  route(`${PREFIX}/intake`, ['GET'], async (request) => {
    const params = query(request);
    return ok(await service.readIntake(params.get('intakeId')));
  });

  route(`${PREFIX}/runs`, ['GET'], async (request) => {
    const params = query(request);
    const projectId = params.get('projectId');
    const runIdValue = params.get('runId');
    if (runIdValue) return ok(await service.getRun(projectId, runIdValue));
    const limit = Number(params.get('limit'));
    const cursor = params.get('cursor');
    return ok(await service.listRunsPage(projectId, {
      limit: Number.isFinite(limit) && limit > 0 ? Math.min(500, Math.trunc(limit)) : 50,
      cursor: typeof cursor === 'string' && cursor ? cursor : null,
    }));
  });

  route(`${PREFIX}/transcript`, ['GET'], async (request) => {
    const params = query(request);
    const limit = Number(params.get('limit'));
    return ok(await service.getTranscript(
      params.get('projectId'),
      params.get('nodeId'),
      params.get('afterSeq') ?? 0,
      Number.isFinite(limit) && limit > 0 ? Math.min(1000, Math.trunc(limit)) : 200,
    ));
  });

  route(`${PREFIX}/files/info`, ['GET'], async (request) => {
    const file = await service.resolveWorktreeFile(query(request).get('path'));
    return ok({ managed: true, name: file.name, size: file.size, projectId: file.projectId });
  });

  route(`${PREFIX}/files/download`, ['GET'], async (request) => {
    const requested = query(request).get('path');
    const file = await service.resolveWorktreeFile(requested);
    const encoded = encodeURIComponent(file.name);
    const ascii = file.name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    return new Response(Readable.toWeb(createReadStream(file.path)), {
      status: 200,
      headers: {
        'content-type': mimeOf(file.name),
        'content-length': String(file.size),
        'content-disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`,
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
      },
    });
  });

  route(`${PREFIX}/replay`, ['GET'], async (request) => {
    const params = query(request);
    const limit = Number(params.get('limit'));
    const nodeLimit = Number(params.get('nodeLimit'));
    const afterSeq = Number(params.get('afterSeq'));
    const nodeCursor = params.get('nodeCursor');
    return ok(await service.getReplay(params.get('projectId'), {
      limit: Number.isFinite(limit) && limit > 0 ? Math.min(5000, Math.trunc(limit)) : 2000,
      nodeLimit: Number.isFinite(nodeLimit) && nodeLimit > 0 ? Math.min(5000, Math.trunc(nodeLimit)) : 2000,
      afterSeq: Number.isFinite(afterSeq) ? Math.max(0, Math.trunc(afterSeq)) : 0,
      nodeCursor: typeof nodeCursor === 'string' && nodeCursor ? nodeCursor : null,
    }));
  });

  route(`${PREFIX}/dashboard`, ['GET', 'POST'], async (request, actor) => {
    const params = query(request);
    if (request.method === 'GET') return ok(await service.getDashboard(params.get('projectId'), actor));
    const body = await readJsonBody(request);
    return ok(await service.updateDashboard(body.projectId, body));
  });

  route(`${PREFIX}/dashboard/refresh`, ['POST'], async (request) => {
    const body = await readJsonBody(request);
    return ok(await service.refreshDashboard(body.projectId, { force: true }));
  });

  route(`${PREFIX}/dashboard/chat`, ['POST'], async (request) => {
    const body = await readJsonBody(request);
    return ok(await service.chatDashboard(body.projectId, body.text));
  });

  route(`${PREFIX}/dashboard/layout`, ['POST'], async (request) => {
    const body = await readJsonBody(request);
    return ok(await service.updateDashboardLayout(body.projectId, body.layouts));
  });

  route(`${PREFIX}/execution`, ['GET'], async (request) => {
    const params = query(request);
    return ok(await service.getExecutionEvents(
      params.get('projectId'),
      params.get('nodeId'),
      params.get('after') ?? 0,
    ));
  });

  route(`${PREFIX}/preemption/appeal`, ['POST'], async (request, actor) => {
    const body = await readJsonBody(request);
    // The body is data only; the verified operator actor is the only identity
    // forwarded to the runtime. stripBodyActors already removed body.actor.
    return ok(await service.appealPreemption(body.projectId, body.nodeId, body, actor));
  });

  route(`${PREFIX}/migration/advance`, ['POST'], async (request, actor) => {
    const body = await readJsonBody(request);
    // Same service result shape as the agent-tool action. The route is
    // operator-token policy: phase 2/3 may not be switched by a model session.
    return okResult(await service.advanceMigration(body.projectId, body, null, actor));
  });

  // Issue #94: read one opened profiling trace. Opening/closing and node
  // materialisation stay on POST /commands, so this route cannot mutate state.
  route(`${PREFIX}/node-query`, ['GET'], async (request) => {
    const params = query(request);
    return ok(service.queryNodes(params.get('projectId'), {
      status: params.get('status') ?? '',
      kind: params.get('kind') ?? '',
      text: params.get('text') ?? '',
      tag: params.get('tag') ?? '',
    }));
  });

  route(`${PREFIX}/slices`, ['GET'], async (request) => {
    const params = query(request);
    return ok(service.sliceList(params.get('projectId')));
  });

  route(`${PREFIX}/questions`, ['GET'], async (request) => {
    const params = query(request);
    const questionId = params.get('questionId');
    if (questionId !== null && questionId !== '') {
      return ok(service.questionGet(params.get('projectId'), questionId));
    }
    return ok(service.questionList(params.get('projectId'), {
      status: params.get('status') ?? '',
      kind: params.get('kind') ?? '',
    }));
  });

  route(`${PREFIX}/attributes`, ['GET'], async (request) => {
    const params = query(request);
    return ok(service.attributesOf(params.get('projectId'), params.get('subjectType') ?? 'node', params.get('subjectId') ?? ''));
  });

  route(`${PREFIX}/namespaces`, ['GET'], async (request) => {
    const params = query(request);
    return ok(service.namespaceList(params.get('projectId')));
  });

  route(`${PREFIX}/collections`, ['GET'], async (request) => {
    const params = query(request);
    const collectionId = params.get('collectionId');
    if (collectionId !== null && collectionId !== '') {
      return ok(service.getCollection(params.get('projectId'), collectionId));
    }
    return ok(service.listCollections(params.get('projectId')));
  });

  route(`${PREFIX}/search`, ['GET'], async (request) => {
    const params = query(request);
    return ok(service.searchProject(params.get('projectId'), {
      q: params.get('q') ?? '',
      limit: params.get('limit') === null ? undefined : Number(params.get('limit')),
    }));
  });

  route(`${PREFIX}/favorites`, ['GET'], async (request) => {
    const params = query(request);
    return ok(service.favoritesOf(params.get('projectId')));
  });

  // DAG WAL: append-only change log with a monotonic seq. `fromSeq` is exclusive
  // (pass the last seq you applied), `toSeq` inclusive; `cursor`/`limit` page it.
  route(`${PREFIX}/wal`, ['GET'], async (request) => {
    const params = query(request);
    const numberOrUndefined = (value) => (value === null || value === '' ? undefined : Number(value));
    return ok(service.walQuery({
      projectId: params.get('projectId'),
      fromSeq: numberOrUndefined(params.get('fromSeq')),
      toSeq: numberOrUndefined(params.get('toSeq')),
      nodeId: params.get('nodeId') ?? undefined,
      kinds: params.get('kinds') === null ? undefined : params.get('kinds'),
      limit: numberOrUndefined(params.get('limit')),
      cursor: params.get('cursor') ?? undefined,
      order: params.get('order') === 'desc' ? 'desc' : 'asc',
    }));
  });

  route(`${PREFIX}/trace`, ['GET'], async (request) => {
    const params = query(request);
    const numberOrUndefined = (value) => (value === null || value.trim() === '' ? undefined : Number(value));
    const traceId = params.get('traceId');
    const view = params.get('view') ?? 'summary';
    // DAG → trace hop: enumerate the trace files a node's worktree produced, so
    // the inspector can offer one click per file instead of asking for a path.
    // Which nodes have traces at all: one cached Host pass so the picker can
    // show only nodes that actually have something to open.
    if (view === 'nodes') {
      const projectId = params.get('projectId');
      const limit = numberOrUndefined(params.get('limit'));
      const refresh = params.get('refresh') === '1';
      return ok(await service.nodeTraceIndex(projectId, { limit, refresh }));
    }
    if (view === 'candidates') {
      const projectId = params.get('projectId');
      const nodeId = params.get('nodeId');
      return ok(await service.nodeTraceCandidates(projectId, nodeId));
    }
    // Multi-trace comparison, aligned by kernel name; first id is the baseline.
    if (view === 'compare') {
      const ids = String(params.get('traceIds') ?? '')
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean);
      if (ids.length < 2) {
        throw Object.assign(new Error('compare needs at least two traceIds'), { code: 'bad_request' });
      }
      const entries = ids.map((id) => {
        const index = requireTrace(id);
        return { index, nodeId: index.nodeId ?? null };
      });
      return ok(compareTraces(entries));
    }
    if (!traceId) return ok({ traces: profiler ? profiler.list() : [] });
    const index = requireTrace(traceId);
    if (view === 'bytes') {
      // Raw trace bytes may come from a Host file opened via trace.open: require
      // the Host-issued operator credential before returning raw bytes.
      if (!operatorActor(request, service)) return operatorRequired();
      const payload = requireProfiler().bytes(traceId);
      if (!payload) {
        throw Object.assign(new Error(`trace bytes are unavailable: ${traceId}`), { code: 'trace_not_found' });
      }
      const safeName = String(payload.name ?? 'trace.json').replace(/[^\w.-]+/g, '_');
      return new Response(payload.bytes, {
        status: 200,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'content-disposition': `inline; filename="${safeName}"`,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        },
      });
    }
    if (view === 'summary') return ok(profiler.summary(traceId));
    if (view === 'kernels') {
      return ok(queryKernels(index, {
        sort: params.get('sort') ?? undefined,
        direction: params.get('direction') ?? undefined,
        query: params.get('q') ?? undefined,
        limit: numberOrUndefined(params.get('limit')),
        offset: numberOrUndefined(params.get('offset')),
      }));
    }
    if (view === 'kernel' || view === 'prompt') {
      const detail = kernelDetail(index, parseKernelIndex(params.get('kernel')));
      if (!detail) {
        throw Object.assign(new Error(`unknown kernel index: ${params.get('kernel') ?? ''}`), { code: 'kernel_not_found' });
      }
      if (view === 'prompt') {
        return ok({
          prompt: buildActionPrompt(detail, params.get('action') ?? 'explain', {
            question: params.get('question') ?? '',
          }),
        });
      }
      return ok({ detail, actions: actionCatalog() });
    }
    if (view === 'timeline') {
      return ok(queryTimeline(index, {
        from: numberOrUndefined(params.get('from')),
        to: numberOrUndefined(params.get('to')),
        lane: params.get('lane') ?? undefined,
        lanes: numberOrUndefined(params.get('lanes')),
        limit: numberOrUndefined(params.get('limit')),
      }));
    }
    throw Object.assign(new Error(`unknown trace view: ${view}`), { code: 'bad_request' });
  });

  route(`${PREFIX}/commands`, ['POST'], async (request, actor) => {
    const body = await readJsonBody(request);
    const type = body.type;
    if (type === 'slice.create') {
      return ok(await service.sliceCreate(body.projectId, body));
    }
    if (type === 'slice.update') {
      return ok(await service.sliceUpdate(body.projectId, body.sliceId, body));
    }
    if (type === 'slice.delete') {
      return ok(await service.sliceDelete(body.projectId, body.sliceId));
    }
    if (type === 'question.ask') {
      return ok(await service.questionAsk(body.projectId, body));
    }
    if (type === 'question.preview') {
      return ok(await service.questionPreview(body.projectId, body));
    }
    if (type === 'question.attach') {
      return ok(await service.questionAttach(body.projectId, body.parentId ?? body.questionId, body));
    }
    if (type === 'question.message') {
      return ok(await service.questionMessage(body.projectId, body.questionId, body));
    }
    if (type === 'question.answer') {
      return ok(await service.questionAnswer(body.projectId, body.questionId, body));
    }
    if (type === 'question.resolve') {
      return ok(await service.questionResolve(body.projectId, body.questionId, body));
    }
    if (type === 'formal.list') {
      return ok(await service.formalList(body.projectId, body));
    }
    if (type === 'formal.get') {
      return ok(await service.formalGet(body.projectId, body.targetId ?? body.id));
    }
    if (type === 'formal.files') {
      return ok(await service.formalFiles(body.projectId, body.nodeId));
    }
    if (type === 'formal.create') {
      return ok(await service.formalCreate(body.projectId, body));
    }
    if (type === 'formal.update') {
      return ok(await service.formalUpdate(body.projectId, body.targetId ?? body.id, body));
    }
    if (type === 'formal.review') {
      return ok(await service.formalReview(body.projectId, body.targetId ?? body.id, body));
    }
    if (type === 'formal.draft') {
      return ok(await service.formalDraft(body.projectId, body.targetId ?? body.id));
    }
    if (type === 'formal.explain') {
      return ok(await service.formalExplain(body.projectId, body.targetId ?? body.id, body));
    }
    if (type === 'formal.ask') {
      return ok(await service.formalAsk(body.projectId, body.targetId ?? body.id, body.text ?? body.question));
    }
    if (type === 'library.list') {
      return ok(await service.libraryListPoints(body.projectId, body));
    }
    if (type === 'library.get') {
      return ok(await service.libraryGetPoint(body.projectId, body.pointId ?? body.id));
    }
    if (type === 'library.review') {
      return ok(await service.libraryReviewPoint(body.projectId, body.pointId ?? body.id, body));
    }
    if (type === 'library.chat.get') {
      return ok(await service.libraryChatGet(body.projectId));
    }
    if (type === 'library.chat.send') {
      return ok(await service.libraryChatSend(body.projectId, body));
    }
    if (type === 'formal.patterns') {
      return ok(await service.formalPatterns(body.projectId, body));
    }
    if (type === 'formal.link') {
      return ok(await service.formalLinkPoint(body.projectId, body.targetId ?? body.id, body));
    }
    if (type === 'formal.checkpoint.review') {
      return ok(await service.formalCheckpointReview(body.projectId, body.targetId ?? body.id, body));
    }
    if (type === 'attribute.set') {
      return ok(await service.attributeSet(body.projectId, body));
    }
    if (type === 'attribute.remove') {
      return ok(await service.attributeRemove(body.projectId, body));
    }
    if (type === 'namespace.register') {
      return ok(await service.namespaceRegister(body.projectId, body));
    }
    if (type === 'collection.create') {
      return ok(await service.createCollection(body.projectId, body));
    }
    if (type === 'collection.rename') {
      return ok(await service.renameCollection(body.projectId, body.collectionId, body));
    }
    if (type === 'collection.add') {
      return ok(await service.addCollectionMembers(body.projectId, body.collectionId, body));
    }
    if (type === 'collection.remove') {
      return ok(await service.removeCollectionMembers(body.projectId, body.collectionId, body));
    }
    if (type === 'collection.delete') {
      return ok(await service.deleteCollection(body.projectId, body.collectionId));
    }
    if (type === 'favorite.add') {
      return ok(await service.addFavorite(body.projectId, body));
    }
    if (type === 'favorite.remove') {
      return ok(await service.removeFavorite(body.projectId, body));
    }
    if (type === 'node.priority') {
      return okResult(await service.setNodePriority(body.projectId, body.nodeId, body.priority ?? body, actor));
    }
    if (type === 'node.edit') {
      const result = await service.updateNode(body.projectId, body.nodeId, body, actor);
      return ok(result);
    }
    if (type === 'project.update') {
      const result = await service.updateProject(body.projectId, body);
      return ok(result);
    }
    if (type === 'node.retry') {
      return ok(await service.retryNode(body.projectId, body.nodeId, body));
    }
    if (type === 'node.escalate') {
      return ok(await service.escalateNode(body.projectId, body.nodeId, body));
    }
    if (type === 'project.delete') {
      return ok(await service.deleteProject(body.projectId, {
        removeWorktrees: body.removeWorktrees === true,
        removeGitRefs: body.removeGitRefs === true,
        exec: actor,
        claim: body.claim,
        chiefConfirmed: body.chiefConfirmed === true,
        humanConfirmed: body.humanConfirmed === true,
      }));
    }
    if (type === 'node.start') {
      return ok(await service.startNode(body.projectId, body.nodeId));
    }
    if (type === 'node.cancel') {
      return ok(await service.cancelNode(body.projectId, body.nodeId, {
        exec: actor,
        claim: body.claim,
        chiefConfirmed: body.chiefConfirmed === true,
        humanConfirmed: body.humanConfirmed === true,
      }));
    }
    if (type === 'node.message') {
      return ok(await service.messageNode(body.projectId, body.nodeId, body.text));
    }
    if (type === 'node.files') {
      return ok(await service.ensureNodeWorktree(body.projectId, body.nodeId));
    }
    if (type === 'cluster.config') {
      return ok(await service.updateClusterConfig(body));
    }
    if (type === 'trace.open') {
      const store = requireProfiler();
      // Three ways in: a node-relative path (the DAG hop), an absolute Host path
      // (power users), or inline content (the file picker).
      if (typeof body.relPath === 'string' && body.relPath.trim() !== '') {
        const resolved = service.resolveNodeTrace(body.projectId, body.nodeId, body.relPath);
        const index = await store.openPath(resolved.absolute, {
          nodeId: resolved.node.id,
          projectId: body.projectId,
          relPath: resolved.relPath,
        });
        return ok(store.summary(index.traceId));
      }
      const index = typeof body.path === 'string' && body.path.trim() !== ''
        ? await store.openPath(body.path)
        : (body.encoding === 'gzip-base64'
          ? await store.openGzipBase64(body.contentBase64, body.name)
          : store.openContent(body.content, body.name));
      return ok(store.summary(index.traceId));
    }
    if (type === 'trace.close') {
      const store = requireProfiler();
      return ok({ closed: store.close(body.traceId) === true });
    }
    if (type === 'trace.task') {
      const index = requireTrace(body.traceId);
      const detail = kernelDetail(index, parseKernelIndex(body.kernelIndex));
      if (!detail) {
        throw Object.assign(new Error(`unknown kernel index: ${body.kernelIndex ?? ''}`), { code: 'kernel_not_found' });
      }
      const action = typeof body.action === 'string' ? body.action : '';
      const task = buildNodeTask(detail, action);
      return ok(await service.createTraceTask(body.projectId, {
        title: task.title,
        prompt: task.prompt,
        timeboxMinutes: body.timeboxMinutes,
        traceId: index.traceId,
        kernelIndex: detail.kernel.index,
        action,
      }));
    }
    if (type === 'project.chat') {
      return ok(await service.projectChat(body.projectId, body.text));
    }
    if (type === 'project.chat_clear') {
      return ok(await service.clearProjectChat(body.projectId));
    }
    if (type === 'project.copilot') {
      return ok(await service.openCopilot(body.projectId, {
        sessionId: body.sessionId,
        create: body.create === true,
        title: body.title,
      }));
    }
    if (type === 'project.copilot_retune') {
      return ok(await service.retuneCopilotSessions(body.projectId));
    }
    if (type === 'project.intake_start') {
      return ok(await service.startIntake({ schema: body.schema }));
    }
    if (type === 'project.intake_message') {
      return ok(await service.messageIntake(body.intakeId, body.text));
    }
    if (type === 'project.intake_confirm') {
      return ok(await service.confirmIntake(body.intakeId, {
        start: body.start === true,
        config: body.config,
        needs: body.needs,
        ...(body.cpuOnly !== undefined ? { cpuOnly: body.cpuOnly } : {}),
        ...(body.timeboxMinutes !== undefined ? { timeboxMinutes: body.timeboxMinutes } : {}),
        createIfMissing: body.createIfMissing === true,
        allowNestedRepo: body.allowNestedRepo === true,
      }));
    }
    if (type === 'project.intake_discard') {
      return ok(await service.discardIntake(body.intakeId));
    }
    if (type === 'project.intake_get') {
      return ok(await service.readIntake(body.intakeId));
    }
    if (type === 'project.compile_placement') {
      return ok(await service.compilePlacementPolicyForProject(body.projectId, body.text));
    }
    if (type === 'migration.advance') {
      return okResult(await service.advanceMigration(body.projectId, body, null, actor));
    }
    if (type === 'node.merge') {
      return ok(await service.createMergeNode(body.projectId, body));
    }
    if (type === 'project.push') {
      return ok(await service.pushProject(body.projectId, body));
    }
    if (type === 'project.deliver') {
      return ok(await service.deliverToMain(body.projectId, body));
    }
    if (type === 'node.gpu_job') {
      return ok(await service.runGpuJob(body.projectId, body.nodeId, {
        command: body.command,
        ...(body.cwd !== undefined ? { cwd: body.cwd } : {}),
        ...(body.gpu !== undefined ? { gpu: body.gpu } : {}),
        ...(body.timeoutMinutes !== undefined ? { timeoutMinutes: body.timeoutMinutes } : {}),
        ...(body.queueWaitMs !== undefined ? { queueWaitMs: body.queueWaitMs } : {}),
        ...(body.label !== undefined ? { label: body.label } : {}),
      }));
    }
    if (type === 'notifications.test') {
      return ok(await service.testNotification(body.projectId, body));
    }
    if (type === 'node.finish_merge') {
      return ok(await service.finishMerge(body.projectId, body.nodeId, body));
    }
    if (type === 'node.successor') {
      return ok(await service.createSuccessor(body.projectId, body.nodeId, body));
    }
    if (type === 'node.approve') {
      return ok(await service.approveProposal(body.projectId, body.nodeId));
    }
    if (type === 'node.reject') {
      return ok(await service.rejectProposal(body.projectId, body.nodeId));
    }
    if (type === 'auto.start') {
      return ok(await service.autoStart(body.projectId, {
        strategy: body.strategy,
        autonomy: body.autonomy,
        ...(body.watchdog !== undefined ? { watchdog: body.watchdog } : {}),
      }));
    }
    if (type === 'auto.stop') {
      return ok(await service.autoStop(body.projectId));
    }
    if (type === 'auto.resume') {
      return ok(await service.autoResume(body.projectId));
    }
    if (type === 'watchdog.get') {
      return ok(await service.getWatchdog(body.projectId));
    }
    if (type === 'watchdog.start') {
      return ok(await service.startWatchdog(body.projectId, body.watchdog ?? {
        ...(body.model !== undefined ? { model: body.model } : {}),
        ...(body.wrapUpMinutes !== undefined ? { wrapUpMinutes: body.wrapUpMinutes } : {}),
      }));
    }
    if (type === 'watchdog.stop') {
      return ok(await service.stopWatchdog(body.projectId, { reason: 'operator_stopped' }));
    }
    if (type === 'watchdog.update_model') {
      return ok(await service.updateWatchdogModel(body.projectId, body.model ?? null));
    }
    if (type === 'watchdog.guidance') {
      return ok(await service.setWatchdogGuidance(body.projectId, {
        guidance: body.guidance,
        wrapUp: body.wrapUp,
      }));
    }
    const expertExec = actor ? { kind: actor.kind, id: actor.id } : null;
    if (type === 'expert_hire') {
      return ok(await service.hireExpert(body.projectId, body, expertExec));
    }
    if (type === 'expert_invite') {
      return ok(await service.inviteExpert(body.projectId, body, expertExec));
    }
    if (type === 'expert_update') {
      return ok(await service.updateExpert(body.projectId, body, expertExec));
    }
    if (type === 'expert_rollback') {
      return ok(await service.rollbackExpert(body.projectId, body, expertExec));
    }
    if (type === 'expert_drain') {
      return ok(await service.drainExpert(body.projectId, body, expertExec));
    }
    if (type === 'expert_fire') {
      return ok(await service.fireExpert(body.projectId, body, expertExec));
    }
    if (type === 'expert_create') {
      return ok(await service.createExpert(body.projectId, body, expertExec));
    }
    if (type === 'expert_delete') {
      return ok(await service.deleteExpert(body.projectId, body, expertExec));
    }
    const error = new Error(`unknown command: ${String(type)}`);
    error.code = 'unknown_command';
    throw error;
  });

  return () => {
    for (const dispose of disposers) {
      try {
        const pending = dispose();
        if (pending && typeof pending.catch === 'function') pending.catch(fault => reportFault('http.registerHttpRoutes:960', fault));
      } catch (fault) {
        reportFault('http.registerHttpRoutes:961', fault);
        // Route removal during teardown is best-effort.
      }
    }
  };
}
