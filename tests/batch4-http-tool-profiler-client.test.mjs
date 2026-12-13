import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createProfilerStore } from '../host/profiler/store.js';
import { resolveNodeTracePath } from '../host/profiler/node-traces.js';
import { buildTraceIndex, kernelDetail, TRACE_LIMITS } from '../host/profiler/trace.js';
import { compareTraces } from '../host/profiler/compare.js';
import { registerPerfettoWeb } from '../host/profiler/perfetto-assets.js';
import { registerHttpRoutes } from '../host/http.js';
import { createOperatorAuthority } from '../host/operator-token.js';
import { AGENT_TOOL_PARAMETERS } from '../host/agent-tool.js';
import { openStore } from '../host/store.js';
import { createKernel } from '../host/kernel/instance.js';
import { createLabService } from '../host/lab-service.js';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

test('4-1. profiler store enforces absolute paths, extensions, bounded async gunzip, and gzip-base64 upload', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mi-b4-prof-'));
  try {
    const store = createProfilerStore();
    await assert.rejects(() => store.openPath('relative/trace.json'), (err) => err.code === 'bad_request');
    const txtGz = path.join(dir, 'bad.txt.gz');
    await writeFile(txtGz, gzipSync(Buffer.from('hello')));
    await assert.rejects(() => store.openPath(txtGz), (err) => err.code === 'bad_request');

    const sample = JSON.stringify({
      traceEvents: [
        { ph: 'X', cat: 'kernel', name: 'k_gemm', pid: 0, tid: 7, ts: 100, dur: 50, args: { device: 0, stream: 7 } },
      ],
    });
    const gzBytes = gzipSync(Buffer.from(sample, 'utf8'));
    const uploaded = await store.openGzipBase64(gzBytes.toString('base64'), 'upload.json.gz');
    assert.equal(uploaded.counts.kernels, 1);
    assert.equal(uploaded.name, 'upload.json.gz');

    // A highly-compressible payload (> 256 MiB zeros, ~260 KB compressed) must be
    // rejected with trace_too_large rather than OOMing or throwing ERR_STRING_TOO_LONG.
    const hugeZeros = Buffer.alloc(TRACE_LIMITS.maxBytes + 1024 * 1024, 0x20);
    const bombPath = path.join(dir, 'bomb.json.gz');
    await writeFile(bombPath, gzipSync(hugeZeros));
    await assert.rejects(() => store.openPath(bombPath), (err) => err.code === 'trace_too_large');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('4-2. resolveNodeTracePath blocks file and directory symlink escapes outside worktree', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mi-b4-wt-'));
  try {
    const wt = path.join(dir, 'wt');
    const outside = path.join(dir, 'outside');
    await mkdir(wt, { recursive: true });
    await mkdir(outside, { recursive: true });
    const secret = path.join(outside, 'secret.json.gz');
    await writeFile(secret, 'secret');
    await symlink(secret, path.join(wt, 'link.json.gz'));
    await symlink(outside, path.join(wt, 'escape-dir'));

    assert.throws(() => resolveNodeTracePath(wt, 'link.json.gz'), (err) => err.code === 'bad_request');
    assert.throws(() => resolveNodeTracePath(wt, 'escape-dir/nonexistent.json.gz'), (err) => err.code === 'bad_request');

    const legitimate = path.join(wt, 'ok.json.gz');
    await writeFile(legitimate, 'ok');
    assert.ok(resolveNodeTracePath(wt, 'ok.json.gz').endsWith('ok.json.gz'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('4-3. trace correlation bridges Kineto External id & cuda_runtime, clamps neighbour gapUs, supports string pid/tid, and compareTraces computes lazy aggregates', () => {
  const eventsA = [
    { ph: 'M', name: 'process_name', pid: 'rank0', args: { name: 'Worker 0' } },
    { ph: 'M', name: 'thread_name', pid: 'rank0', tid: 'main', args: { name: 'Main Thread' } },
    // Unrelated op whose External id happens to collide with CUPTI correlation=42.
    { ph: 'X', cat: 'cpu_op', name: 'aten::wrong_op', pid: 'rank0', tid: 'main', ts: 10, dur: 50, args: { 'External id': 42 } },
    // True launching op with External id=105 and cuda_runtime bridging correlation=42 -> External id=105.
    { ph: 'X', cat: 'cpu_op', name: 'aten::matmul', pid: 'rank0', tid: 'main', ts: 100, dur: 200, args: { 'External id': 105, 'Input Dims': [[16, 32], [32, 64]], 'Input type': ['BFloat16', 'BFloat16'] } },
    { ph: 'X', cat: 'cuda_runtime', name: 'cudaLaunchKernel', pid: 'rank0', tid: 'main', ts: 120, dur: 20, args: { correlation: 42, 'External id': 105 } },
    // Overlapping kernels on same lane to verify gapUs clamping on the oldest prev neighbour.
    { ph: 'X', cat: 'kernel', name: 'k_overlap_prev', pid: 0, tid: 7, ts: 500, dur: 300, args: { device: 0, stream: 7 } },
    { ph: 'X', cat: 'kernel', name: 'k_matmul', pid: 0, tid: 7, ts: 600, dur: 400, args: { correlation: 42, 'External id': 105, device: 0, stream: 7 } },
    // Second kernel carrying ONLY CUPTI correlation=42 (no External id on kernel): bridged via cuda_runtime.
    { ph: 'X', cat: 'kernel', name: 'k_matmul_bridge', pid: 0, tid: 7, ts: 1100, dur: 100, args: { correlation: 42, device: 0, stream: 7 } },
  ];
  const indexA = buildTraceIndex({ traceId: 'tr_a', name: 'a.json', events: eventsA });
  const detailMatmul = kernelDetail(indexA, 1);
  assert.equal(detailMatmul.launchOp?.name, 'aten::matmul');
  assert.equal(detailMatmul.neighbours.prev.length, 1);
  assert.equal(detailMatmul.neighbours.prev[0].gapUs, 0, 'oldest overlapping prev neighbour gapUs is clamped to 0');

  const detailBridge = kernelDetail(indexA, 2);
  assert.equal(detailBridge.launchOp?.name, 'aten::matmul');

  // Fresh index without ever calling traceSummary() or kernelDetail(): compareTraces must still compute aggregates.
  const indexFreshA = buildTraceIndex({ traceId: 'tr_fa', name: 'fa.json', events: eventsA });
  const indexFreshB = buildTraceIndex({
    traceId: 'tr_fb',
    name: 'fb.json',
    events: [
      { ph: 'X', cat: 'kernel', name: 'k_matmul', pid: 0, tid: 7, ts: 600, dur: 200, args: { device: 0, stream: 7 } },
    ],
  });
  const cmp = compareTraces([{ index: indexFreshA }, { index: indexFreshB }]);
  assert.equal(cmp.totals[0].totalKernelUs, 800);
  assert.equal(cmp.totals[1].totalKernelUs, 200);
  assert.ok(cmp.rows.some((row) => row.name === 'k_matmul' && row.deltaPct[1] === -50));
});

test('4-4. perfetto-assets handles query strings on root and blocks symlink escapes', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mi-b4-perf-'));
  try {
    const uiDir = path.join(dir, 'ui', 'v59.1');
    const outside = path.join(dir, 'outside');
    await mkdir(uiDir, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(uiDir, 'index.html'), '<html><head></head><body>ok</body></html>');
    await writeFile(path.join(outside, 'secret.txt'), 'secret');
    await symlink(path.join(outside, 'secret.txt'), path.join(uiDir, 'leak.txt'));

    let registered = null;
    registerPerfettoWeb({ register(route) { registered = route; return () => {}; } }, { uiRoot: path.join(dir, 'ui') });
    assert.ok(registered);

    const call = (url) => new Promise((resolve) => {
      const chunks = [];
      let status = 200;
      const headers = {};
      const res = {
        headersSent: false,
        writableEnded: false,
        writeHead(code, hdrs = {}) { status = code; Object.assign(headers, hdrs); this.headersSent = true; },
        write(chunk) { chunks.push(Buffer.from(chunk)); },
        end(chunk) {
          if (chunk) chunks.push(Buffer.from(chunk));
          this.writableEnded = true;
          resolve({ status, headers, body: Buffer.concat(chunks).toString('utf8') });
        },
        on() {},
      };
      registered.handler({ url }, res);
    });

    const rootWithQuery = await call('/metainfer/perfetto/?mode=embedded');
    assert.equal(rootWithQuery.status, 200);
    assert.ok(rootWithQuery.body.includes('/metainfer/perfetto/hook.js'));

    const symlinkLeak = await call('/metainfer/perfetto/leak.txt');
    assert.equal(symlinkLeak.status, 400);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('4-5. HTTP fixes: missing kernel param, copilot_retune, actor forwarding, nosniff download, internal path block, paginated getEvents cursor', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mi-b4-http-'));
  try {
    const wtRoot = path.join(dir, 'wt');
    const nodeWt = path.join(wtRoot, 'n-0001');
    await mkdir(path.join(nodeWt, '.dshex-run'), { recursive: true });
    await writeFile(path.join(nodeWt, 'result.json'), '{"ok":true}');
    await writeFile(path.join(nodeWt, '.dshex-run', 'manifest.json'), '{"sshKey":"/root/.ssh/id"}');

    const store = await openStore(storeContext(memoryDomain()));
    const kernel = createKernel({ store });
    const projectId = 'p-http';
    await store.saveProject({
      id: projectId,
      name: 'http test',
      revision: 0,
      counters: { eventSeq: 0, nextNodeSeq: 2, nodes: 1 },
      config: { maxNodes: 60, nodeTimeoutMinutes: 10, maxNodeTimeoutMinutes: 120 },
      repo: { path: dir, baseBranch: 'main', baseCommit: 'abc', worktreeRoot: wtRoot },
      createdAt: 0,
      updatedAt: 0,
    });
    kernel.load(projectId);
    await kernel.executor.commit(projectId, {
      actor: { kind: 'human', id: 'setup' },
      mutations: [
        { op: 'node.create', node: { id: 'n-0001', projectId, title: 'done', status: 'completed', timestamps: { createdAt: 1, completedAt: 2 } } },
        { op: 'event.record', type: 'test/e1', data: {} },
        { op: 'event.record', type: 'test/e2', data: {} },
        { op: 'event.record', type: 'test/e3', data: {} },
      ],
    });

    const authority = createOperatorAuthority();
    const service = createLabService({
      ctx: { effect: () => {}, get: () => null, logger: { info() {}, warn() {} } },
      store,
      kernel,
      git: null,
      runtime: null,
      transcript: null,
      orchestrator: null,
      auto: { statusOf: () => ({ status: 'off', pauseReason: null }) },
      cluster: null,
      clusterAdmin: null,
      operatorAuthority: authority,
    });

    // getEvents paginated cursor exposes page.nextSeq (< total) while next points at head.
    const page1 = await service.getEvents(projectId, 0, { limit: 2 });
    assert.equal(page1.page.hasMore, true);
    assert.ok(page1.page.nextSeq < page1.page.total);
    assert.equal(page1.next, page1.page.total);

    // resolveWorktreeFile blocks internal .dshex-run metadata files.
    await assert.rejects(
      () => service.resolveWorktreeFile(path.join(nodeWt, '.dshex-run', 'manifest.json')),
      (err) => err.code === 'forbidden_path',
    );
    const okFile = await service.resolveWorktreeFile(path.join(nodeWt, 'result.json'));
    assert.equal(okFile.name, 'result.json');

    const profiler = createProfilerStore();
    const traceIdx = profiler.openContent(JSON.stringify({
      traceEvents: [{ ph: 'X', cat: 'kernel', name: 'k0', pid: 0, tid: 7, ts: 100, dur: 50, args: { device: 0, stream: 7 } }],
    }), 't.json');

    let retunedProject = null;
    let capturedRetroActor = null;
    const wrappedService = new Proxy(service, {
      get(target, prop) {
        if (prop === 'retuneCopilotSessions') {
          return async (pid) => { retunedProject = pid; return { ok: true, retuned: 1 }; };
        }
        if (prop === 'generateRetrospective') {
          return async (pid, body, exec) => { capturedRetroActor = exec; return target.generateRetrospective(pid, body, exec); };
        }
        return target[prop];
      },
    });

    const routes = [];
    registerHttpRoutes({
      effect: () => {},
      connection: { fetch: { register(r) { routes.push(r); return () => {}; } } },
    }, wrappedService, { operatorAuthority: authority, profiler });

    const call = async (method, pathname, { search = '', body } = {}) => {
      const route = routes.find((r) => r.path === pathname && r.methods.includes(method));
      assert.ok(route);
      const headers = { accept: 'application/json', 'x-metainfer-operator': authority.token };
      if (body !== undefined) headers['content-type'] = 'application/json';
      return route.fetch(new Request('http://local' + pathname + search, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }));
    };

    // Missing kernel query param must NOT silently coerce to 0.
    const missingKernel = await (await call('GET', '/api/metainfer-research-lab/trace', {
      search: `?traceId=${traceIdx.traceId}&view=kernel`,
    })).json();
    assert.equal(missingKernel.ok, false);
    assert.equal(missingKernel.error.code, 'kernel_not_found');

    const missingTaskKernel = await (await call('POST', '/api/metainfer-research-lab/commands', {
      body: { type: 'trace.task', projectId, traceId: traceIdx.traceId, action: 'optimize' },
    })).json();
    assert.equal(missingTaskKernel.ok, false);
    assert.equal(missingTaskKernel.error.code, 'kernel_not_found');

    // project.copilot_retune works over POST /commands.
    const retuneRes = await (await call('POST', '/api/metainfer-research-lab/commands', {
      body: { type: 'project.copilot_retune', projectId },
    })).json();
    assert.equal(retuneRes.ok, true);
    assert.equal(retunedProject, projectId);

    // POST /retrospective forwards verified human actor (not null).
    const retroRes = await (await call('POST', '/api/metainfer-research-lab/retrospective', {
      body: { projectId, title: 'check' },
    })).json();
    assert.equal(retroRes.ok, true);
    assert.equal(capturedRetroActor?.kind, 'human');
    assert.equal(capturedRetroActor?.id, 'operator');

    // node.priority rejection is returned as top-level { ok: false } via okResult (not double-wrapped).
    const frozenPrio = await (await call('POST', '/api/metainfer-research-lab/commands', {
      body: { type: 'node.priority', projectId, nodeId: 'n-0001', priority: { class: 'p0' } },
    })).json();
    assert.equal(frozenPrio.ok, false);
    assert.equal(frozenPrio.error.code, 'priority_frozen');

    // GET /files/download sets x-content-type-options: nosniff.
    const dlRes = await call('GET', '/api/metainfer-research-lab/files/download', {
      search: `?path=${encodeURIComponent(path.join(nodeWt, 'result.json'))}`,
    });
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get('x-content-type-options'), 'nosniff');
    await dlRes.text();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('4-6. agent-tool schema deduplicates model and declares previously missing action properties', () => {
  const props = AGENT_TOOL_PARAMETERS.properties;
  assert.ok(Array.isArray(props.model?.anyOf));
  assert.ok(props.model.anyOf.some((s) => s.type === 'object'));
  assert.ok(props.model.anyOf.some((s) => s.type === 'string'));
  for (const field of ['from', 'direction', 'depth', 'disputeId', 'resolution', 'type', 'reasonCode', 'subject', 'parties', 'authority', 'after', 'status', 'by', 'sample', 'limits', 'ttlMs']) {
    assert.ok(props[field], `expected schema property "${field}"`);
  }
});

test('4-7. client applyChangeDelta normalizes priority, prunes removed edges, falls back on terminal/empty bumps; perfetto-hook pins origin', async () => {
  const clientSrc = await readFile(path.join(ROOT, 'client.js'), 'utf8');
  const start = clientSrc.indexOf('// #region apply-change-delta');
  const end = clientSrc.indexOf('// #endregion apply-change-delta');
  assert.ok(start > 0 && end > start);
  const applyChangeDelta = new Function(`${clientSrc.slice(start, end)}\nreturn applyChangeDelta;`)();

  const snap = {
    phase: 'ready',
    revision: 5,
    nodes: [
      { id: 'n1', status: 'planned', title: 'A', rev: 1, priority: { class: 'p2', score: 9 } },
      { id: 'n2', status: 'running', title: 'B', rev: 1, priority: { class: 'p1', score: 5 } },
    ],
    edges: [{ from: 'n1', to: 'n2' }],
  };

  // String priority in delta must preserve object structure instead of clobbering to string.
  const prioMerged = applyChangeDelta(snap, {
    revision: 6,
    changed: [{ id: 'n1', kind: 'updated', status: 'planned', rev: 2, title: 'A', priority: 'p0', updatedAt: 10 }],
    removed: [],
  });
  assert.deepEqual(prioMerged.nodes.find((n) => n.id === 'n1').priority, { class: 'p0', score: 9 });

  // Removed node prunes dangling edges.
  const removedMerged = applyChangeDelta(snap, { revision: 6, changed: [], removed: ['n2'] });
  assert.equal(removedMerged.edges.length, 0);

  // Terminal transition returns null to trigger full fetch for report/error/git/resources.
  assert.equal(applyChangeDelta(snap, {
    revision: 6,
    changed: [{ id: 'n2', kind: 'updated', status: 'completed', rev: 2, title: 'B', updatedAt: 12 }],
    removed: [],
  }), null);

  // Empty project-level bump returns null to trigger full fetch.
  assert.equal(applyChangeDelta(snap, { revision: 6, changed: [], removed: [] }), null);

  // perfetto-hook pins window.location.origin instead of '*'.
  const hookSrc = await readFile(path.join(ROOT, 'host/profiler/perfetto-hook.js'), 'utf8');
  assert.doesNotMatch(hookSrc, /postMessage\([^)]*'\*'\)/);
  assert.match(hookSrc, /event\.origin !== targetOrigin/);
});
