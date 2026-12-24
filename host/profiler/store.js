import { reportFault } from '../observability/faults.js';
/**
 * Trace store for the profiling viewer (issue #94).
 *
 * Owns everything the pure index in `trace.js` must not know about: reading the
 * file (plain JSON or gzip), enforcing the byte ceiling, minting ids, and the
 * small in-memory LRU that keeps the last few opened traces queryable.
 *
 * The store is intentionally file-read-only: it never writes into the user's
 * repository and never uploads a trace anywhere. A trace stays in Host memory
 * until it is closed or evicted.
 */
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { gunzip as gunzipCallback } from 'node:zlib';
import { TRACE_LIMITS, parseTraceDocument, traceSummary } from './trace.js';

const gunzipAsync = promisify(gunzipCallback);

// Enough for a meaningful A/B/C comparison of the same kernel family.
const MAX_TRACES = 8;
/** Total raw-bytes budget for opened traces (the parsed index is extra). */
const MAX_RAW_BYTES = 512 * 1024 * 1024;

function mintId(name, size, now) {
  const digest = createHash('sha1')
    .update(`${name}:${size}:${now}:${Math.random()}`)
    .digest('hex')
    .slice(0, 12);
  return `tr_${digest}`;
}

function looksGzip(buffer) {
  return buffer.length > 2 && buffer[0] === 0x1f && buffer[1] === 0x8b;
}

/** A POSIX tar header carries "ustar" at offset 257. */
function looksTar(buffer) {
  return Boolean(buffer) && buffer.length > 262 && buffer.subarray(257, 262).toString('latin1') === 'ustar';
}

/**
 * @param {object} [options]
 * @param {number} [options.maxTraces] in-memory traces kept before LRU eviction
 */
export function createProfilerStore(options = {}) {
  const maxTraces = Number.isFinite(options.maxTraces) ? Math.max(1, Math.trunc(options.maxTraces)) : MAX_TRACES;
  /** @type {Map<string, object>} traceId -> index, insertion order = LRU order */
  const traces = new Map();

  function touch(traceId) {
    const index = traces.get(traceId);
    if (!index) return null;
    // Refresh recency: Map preserves insertion order.
    traces.delete(traceId);
    traces.set(traceId, index);
    return index;
  }

  function estimatedBytesOf(index) {
    const raw = index && index.rawBytes instanceof Uint8Array ? index.rawBytes.byteLength : 0;
    const kernels = Array.isArray(index?.kernels) ? index.kernels.length : 0;
    const ops = Array.isArray(index?.ops) ? index.ops.length : 0;
    return raw + (kernels + ops) * 512;
  }

  function remember(index) {
    traces.set(index.traceId, index);
    while (traces.size > maxTraces) {
      const oldest = traces.keys().next().value;
      traces.delete(oldest);
    }
    let total = 0;
    for (const row of traces.values()) total += estimatedBytesOf(row);
    // Evict least-recently-used traces until the combined raw + index budget fits;
    // the newest trace always survives even when it alone is larger than the budget.
    while (total > MAX_RAW_BYTES && traces.size > 1) {
      const oldest = traces.keys().next().value;
      total -= estimatedBytesOf(traces.get(oldest));
      traces.delete(oldest);
    }
    return index;
  }

  async function decodeGzipBounded(bytes) {
    try {
      return await gunzipAsync(bytes, { maxOutputLength: TRACE_LIMITS.maxBytes });
    } catch (error) {
      if (error?.code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength/i.test(String(error?.message ?? ''))) {
        throw Object.assign(
          new Error(`decompressed trace exceeds the ${TRACE_LIMITS.maxBytes}-byte limit`),
          { code: 'trace_too_large' },
        );
      }
      throw Object.assign(new Error(`gzip decode failed: ${error?.message ?? error}`), { code: 'trace_invalid_gzip' });
    }
  }

  /**
   * Load a trace from an absolute path on the Host machine.
   * @param {string} filePath
   */
  async function openPath(filePath, meta = {}) {
    const rawPath = typeof filePath === 'string' ? filePath.trim() : '';
    if (!rawPath || !path.isAbsolute(rawPath)) {
      throw Object.assign(new Error('trace path must be absolute'), { code: 'bad_request' });
    }
    const resolved = path.resolve(rawPath);
    const lower = resolved.toLowerCase();
    if (!lower.endsWith('.json') && !lower.endsWith('.json.gz') && !lower.endsWith('.tar.gz')) {
      throw Object.assign(new Error('trace must be a .json or .json.gz file'), { code: 'bad_request' });
    }
    const info = await stat(resolved).catch(fault => { reportFault('profiler/store.info:114', fault); return null; });
    if (!info || !info.isFile()) {
      throw Object.assign(new Error(`trace file not found: ${resolved}`), { code: 'trace_not_found' });
    }
    if (info.size > TRACE_LIMITS.maxBytes) {
      throw Object.assign(
        new Error(`trace file is ${info.size} bytes; the limit is ${TRACE_LIMITS.maxBytes}`),
        { code: 'trace_too_large' },
      );
    }
    const bytes = await readFile(resolved);
    let body = bytes;
    if (looksGzip(bytes)) {
      body = await decodeGzipBounded(bytes);
    }
    // `.tar.gz` shows up in experiment worktrees; it cannot be indexed without
    // unpacking, so fail with a named code instead of a JSON parse error. The
    // listing still advertises it (extension-only scan) — opening is what fails.
    if (looksTar(body)) {
      throw Object.assign(new Error('trace is inside a tar archive; extract the .json first'), { code: 'trace_is_tarball' });
    }
    const text = body.toString('utf8');
    const now = Date.now();
    const traceId = mintId(path.basename(resolved), info.size, now);
    const index = parseTraceDocument(text, {
      traceId,
      name: path.basename(resolved),
      sourcePath: resolved,
    });
    // Keep the exact bytes: the Client hands them to the embedded Perfetto UI,
    // which parses the trace itself (issue #94 follow-up: standard viewer).
    index.rawBytes = bytes;
    // Provenance for the DAG → trace hop: which node (and which relative file)
    // produced this trace. Purely informational; the viewer never writes it back.
    index.nodeId = typeof meta.nodeId === 'string' && meta.nodeId ? meta.nodeId : null;
    index.projectId = typeof meta.projectId === 'string' && meta.projectId ? meta.projectId : null;
    index.relPath = typeof meta.relPath === 'string' && meta.relPath ? meta.relPath : null;
    return remember(index);
  }

  /**
   * Load a trace the Client sent inline (small files only; the JSON body is
   * already bounded by the Connection carrier).
   * @param {string} content raw JSON text
   * @param {string} name display name
   */
  function openContent(content, name) {
    if (typeof content !== 'string' || content.length === 0) {
      throw Object.assign(new Error('trace content is required'), { code: 'bad_request' });
    }
    if (Buffer.byteLength(content, 'utf8') > TRACE_LIMITS.maxBytes) {
      throw Object.assign(new Error('trace content is too large; open it by path instead'), { code: 'trace_too_large' });
    }
    const now = Date.now();
    const displayName = typeof name === 'string' && name.trim() !== '' ? name.trim().slice(0, 200) : 'uploaded-trace.json';
    const traceId = mintId(displayName, content.length, now);
    const index = parseTraceDocument(content, { traceId, name: displayName, sourcePath: null });
    index.rawBytes = Buffer.from(content, 'utf8');
    return remember(index);
  }

  async function openGzipBase64(contentBase64, name) {
    if (typeof contentBase64 !== 'string' || contentBase64.length === 0) {
      throw Object.assign(new Error('trace content is required'), { code: 'bad_request' });
    }
    const approxBytes = Math.ceil((contentBase64.length * 3) / 4);
    if (approxBytes > TRACE_LIMITS.maxBytes) {
      throw Object.assign(new Error('trace content is too large; open it by path instead'), { code: 'trace_too_large' });
    }
    const bytes = Buffer.from(contentBase64, 'base64');
    if (bytes.byteLength === 0) {
      throw Object.assign(new Error('trace content is required'), { code: 'bad_request' });
    }
    if (bytes.byteLength > TRACE_LIMITS.maxBytes) {
      throw Object.assign(new Error('trace content is too large; open it by path instead'), { code: 'trace_too_large' });
    }
    const body = looksGzip(bytes) ? await decodeGzipBounded(bytes) : bytes;
    if (looksTar(body)) {
      throw Object.assign(new Error('trace is inside a tar archive; extract the .json first'), { code: 'trace_is_tarball' });
    }
    const text = body.toString('utf8');
    const now = Date.now();
    const displayName = typeof name === 'string' && name.trim() !== '' ? name.trim().slice(0, 200) : 'uploaded-trace.json.gz';
    const traceId = mintId(displayName, bytes.byteLength, now);
    const index = parseTraceDocument(text, { traceId, name: displayName, sourcePath: null });
    index.rawBytes = bytes;
    return remember(index);
  }

  function get(traceId) {
    return typeof traceId === 'string' && traceId !== '' ? touch(traceId) : null;
  }

  function list() {
    return [...traces.values()]
      .map((index) => ({
        traceId: index.traceId,
        name: index.name,
        sourcePath: index.sourcePath,
        nodeId: index.nodeId ?? null,
        projectId: index.projectId ?? null,
        relPath: index.relPath ?? null,
        createdAt: index.createdAt,
        window: index.window,
        counts: index.counts,
      }))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  function summary(traceId) {
    const index = get(traceId);
    return index ? traceSummary(index) : null;
  }

  function close(traceId) {
    return traces.delete(traceId);
  }

  /** Raw trace bytes for the embedded Perfetto UI (read-only). */
  function bytes(traceId) {
    const index = get(traceId);
    if (!index || !(index.rawBytes instanceof Uint8Array)) return null;
    return { bytes: index.rawBytes, name: index.name };
  }

  return { openPath, openContent, openGzipBase64, get, list, summary, bytes, close };
}
