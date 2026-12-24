import { reportFault } from './observability/faults.js';
/**
 * Durable, append-only event log for one external execution run.
 *
 * The log is the source of truth for the node trace UI; it survives a plugin
 * reload even though the process that produced the events may not.
 */
import fs from 'node:fs';
import { appendFile, mkdir, open, truncate } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const SAFE_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;
const READ_CHUNK_BYTES = 64 * 1024;
const MAX_SYMLINK_HOPS = 40;
const IS_WIN = process.platform === 'win32';

function rootDir() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(home, 'metainfer-research-lab', 'executions');
}

function pathError(message) {
  const error = new Error(message);
  error.code = 'invalid_execution_log_path';
  return error;
}

function corruptError(message) {
  const error = new Error(message);
  error.code = 'execution_log_corrupt';
  return error;
}

function assertSafeSegment(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw pathError(`execution log ${label} must be a non-empty string`);
  }
  if (value === '.' || value === '..' || value.includes('/') || value.includes('\\') || value.includes('\0') || !SAFE_SEGMENT_RE.test(value)) {
    throw pathError(`invalid execution log ${label}: ${value}`);
  }
}

function splitOsPath(rawPath, isWin = IS_WIN) {
  if (isWin) {
    const parsed = path.win32.parse(rawPath);
    const root = parsed.root;
    const rest = root ? rawPath.slice(root.length) : rawPath;
    const segments = rest.split(/[\\/]+/).filter(Boolean);
    return { root, segments };
  }
  const isAbs = rawPath.startsWith('/');
  const root = isAbs ? '/' : '';
  const rest = isAbs ? rawPath.slice(1) : rawPath;
  // POSIX: only '/' separates components; '\\' is literal.
  const segments = rest.split('/').filter(Boolean);
  return { root, segments };
}

function appendSegment(base, seg, isWin = IS_WIN) {
  if (isWin) return path.win32.join(base, seg);
  return base === '/' ? `/${seg}` : `${base}/${seg}`;
}

/**
 * Exact OS component-by-component synchronous path resolver.
 * Resolves every symlink (including multi-hop and dangling symlinks such as
 * `run.jsonl -> view/../record.jsonl` where `view -> /outside/sub`) BEFORE
 * applying any following `..`, and rejects unresolvable `..` traversal through
 * nonexistent components or symlink loops.
 */
function resolvePathByComponentsSync(targetPath) {
  const input = String(targetPath ?? '');
  const { root, segments } = splitOsPath(input, IS_WIN);
  let current = root || fs.realpathSync(process.cwd());
  const stack = [...segments].reverse();
  let hops = 0;

  while (stack.length > 0) {
    const seg = stack.pop();
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      current = IS_WIN ? path.win32.dirname(current) : path.posix.dirname(current);
      continue;
    }
    const nextPath = appendSegment(current, seg, IS_WIN);
    let info;
    try {
      info = fs.lstatSync(nextPath);
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        throw pathError(`cannot validate execution log path ${targetPath}: ${error?.message || error?.code}`);
      }
      const remaining = [];
      while (stack.length > 0) {
        const rem = stack.pop();
        if (rem) remaining.push(rem);
      }
      for (const rem of remaining) {
        if (rem === '.' || rem === '..') {
          throw pathError(`execution log path traverses '${rem}' through missing component: ${targetPath}`);
        }
      }
      let tailPath = nextPath;
      for (const rem of remaining) {
        tailPath = appendSegment(tailPath, rem, IS_WIN);
      }
      return tailPath;
    }

    if (info.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) {
        throw pathError(`execution log path has excessive symlink indirection: ${targetPath}`);
      }
      const linkTarget = fs.readlinkSync(nextPath);
      const parsedLink = splitOsPath(linkTarget, IS_WIN);
      if (parsedLink.root) {
        current = parsedLink.root;
      }
      for (let i = parsedLink.segments.length - 1; i >= 0; i -= 1) {
        stack.push(parsedLink.segments[i]);
      }
      continue;
    }

    if (!info.isDirectory() && stack.length > 0) {
      throw pathError(`execution log path traverses through non-directory ${nextPath}`);
    }
    current = nextPath;
  }

  return current;
}

function isWithinRoot(base, candidate) {
  const rel = path.relative(base, candidate);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function assertContainedInRoot(rootPath, candidatePath) {
  // Resolve component-by-component on the RAW paths (never calling path.resolve
  // before symlink resolution, which would lexically collapse `symlink/..`).
  const realRoot = resolvePathByComponentsSync(rootPath);
  const realCandidate = resolvePathByComponentsSync(candidatePath);
  if (!isWithinRoot(realRoot, realCandidate)) {
    throw pathError(`execution log path escapes log root: ${candidatePath}`);
  }
}

/**
 * Compute and validate the managed execution-log path under `rootDir()`.
 * Rejects path traversal (both `/` and `\`), `.`/`..`, control chars, and any
 * existing/dangling/multi-hop symlink chain resolving outside `rootDir()`.
 */
export function executionLogPath(projectId, nodeId, runId) {
  assertSafeSegment(projectId, 'projectId');
  assertSafeSegment(nodeId, 'nodeId');
  assertSafeSegment(runId, 'runId');
  const root = rootDir();
  const candidate = path.join(root, projectId, nodeId, `${runId}.jsonl`);
  assertContainedInRoot(root, candidate);
  return candidate;
}

function safeJsonLine(record) {
  const serializeSafe = (val, ancestors) => {
    if (val === null || val === undefined) return val;
    if (typeof val === 'bigint') return val.toString();
    if (typeof val !== 'object') return val;
    if (ancestors.has(val)) return '[Circular]';
    ancestors.add(val);
    try {
      if (Array.isArray(val)) return val.map((item) => serializeSafe(item, ancestors));
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        out[k] = serializeSafe(v, ancestors);
      }
      return out;
    } finally {
      ancestors.delete(val);
    }
  };
  try {
    return `${JSON.stringify(record, (_key, v) => (typeof v === 'bigint' ? v.toString() : v))}\n`;
  } catch (fault) {
    reportFault('execution-log.safeJsonLine:185', fault);
    return `${JSON.stringify(serializeSafe(record, new Set()))}\n`;
  }
}

function validateRecordShape(parsed, lineNumber) {
  if (
    !parsed
    || typeof parsed !== 'object'
    || Array.isArray(parsed)
    || typeof parsed.seq !== 'number'
    || !Number.isSafeInteger(parsed.seq)
    || parsed.seq < 1
  ) {
    throw corruptError(`invalid execution log record shape or non-positive-safe-integer seq at line ${lineNumber}`);
  }
  return parsed;
}

function parseJsonRecord(rawText, lineNumber) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw corruptError(`corrupt execution log record at line ${lineNumber}`);
  }
  return validateRecordShape(parsed, lineNumber);
}

/**
 * Strict iterative RFC 8259 JSON-object prefix recognizer.
 * Returns `true` ONLY when `rawText` is a genuinely incomplete prefix of a
 * syntactically valid JSON object (`{ ... }`) truncated at EOF — NEVER for
 * illegal tokens (`{"seq":8,"type":INVALID}`), invalid escapes/numbers,
 * trailing commas, or trailing garbage after a closed object
 * (`{"seq":8,"type":"complete"}extra`).
 */
function isValidJsonObjectPrefix(rawText) {
  const s = String(rawText ?? '');
  const len = s.length;
  let i = 0;

  const skipWs = () => {
    while (i < len) {
      const ch = s.charCodeAt(i);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0d) i += 1;
      else break;
    }
  };

  const scanString = () => {
    i += 1; // opening '"'
    while (i < len) {
      const ch = s.charCodeAt(i);
      if (ch === 0x22) {
        i += 1;
        return 'ok';
      }
      if (ch < 0x20) return 'invalid';
      if (ch === 0x5c) {
        i += 1;
        if (i >= len) return 'eof';
        const esc = s[i];
        if (
          esc === '"' || esc === '\\' || esc === '/' || esc === 'b'
          || esc === 'f' || esc === 'n' || esc === 'r' || esc === 't'
        ) {
          i += 1;
          continue;
        }
        if (esc === 'u') {
          i += 1;
          for (let h = 0; h < 4; h += 1) {
            if (i >= len) return 'eof';
            const hc = s.charCodeAt(i);
            const isHex = (hc >= 0x30 && hc <= 0x39)
              || (hc >= 0x41 && hc <= 0x46)
              || (hc >= 0x61 && hc <= 0x66);
            if (!isHex) return 'invalid';
            i += 1;
          }
          continue;
        }
        return 'invalid';
      }
      i += 1;
    }
    return 'eof';
  };

  const scanLiteral = (word) => {
    for (let k = 0; k < word.length; k += 1) {
      if (i >= len) return 'eof';
      if (s[i] !== word[k]) return 'invalid';
      i += 1;
    }
    return 'ok';
  };

  const scanNumber = () => {
    if (s[i] === '-') {
      i += 1;
      if (i >= len) return 'eof';
    }
    const first = s.charCodeAt(i);
    if (first === 0x30) {
      i += 1;
      if (i < len && s.charCodeAt(i) >= 0x30 && s.charCodeAt(i) <= 0x39) {
        return 'invalid'; // leading zero before digit (e.g. 08)
      }
    } else if (first >= 0x31 && first <= 0x39) {
      i += 1;
      while (i < len && s.charCodeAt(i) >= 0x30 && s.charCodeAt(i) <= 0x39) i += 1;
    } else {
      return 'invalid';
    }
    if (i < len && s[i] === '.') {
      i += 1;
      if (i >= len) return 'eof';
      const d = s.charCodeAt(i);
      if (d < 0x30 || d > 0x39) return 'invalid';
      while (i < len && s.charCodeAt(i) >= 0x30 && s.charCodeAt(i) <= 0x39) i += 1;
    }
    if (i < len && (s[i] === 'e' || s[i] === 'E')) {
      i += 1;
      if (i >= len) return 'eof';
      if (s[i] === '+' || s[i] === '-') {
        i += 1;
        if (i >= len) return 'eof';
      }
      const d = s.charCodeAt(i);
      if (d < 0x30 || d > 0x39) return 'invalid';
      while (i < len && s.charCodeAt(i) >= 0x30 && s.charCodeAt(i) <= 0x39) i += 1;
    }
    return 'ok';
  };

  const containers = [];
  let state = 'ROOT';

  const afterValueState = () => {
    if (containers.length === 0) return 'DONE';
    return containers[containers.length - 1] === '{' ? 'OBJ_AFTER_VALUE' : 'ARR_AFTER_VALUE';
  };

  while (true) {
    skipWs();
    if (i >= len) {
      // Genuine EOF truncation ONLY if an object was opened and remains unclosed.
      return containers.length > 0;
    }
    const ch = s[i];

    if (state === 'ROOT') {
      if (ch !== '{') return false;
      i += 1;
      containers.push('{');
      state = 'OBJ_FIRST_KEY';
      continue;
    }

    if (state === 'DONE') {
      // Non-whitespace after a closed top-level object (e.g. `{"seq":8}extra`)
      // is irreparable trailing corruption, NOT an incomplete EOF write.
      return false;
    }

    if (state === 'OBJ_FIRST_KEY' || state === 'OBJ_KEY') {
      if (state === 'OBJ_FIRST_KEY' && ch === '}') {
        i += 1;
        containers.pop();
        state = afterValueState();
        continue;
      }
      if (ch !== '"') return false;
      const r = scanString();
      if (r === 'eof') return true;
      if (r === 'invalid') return false;
      state = 'OBJ_COLON';
      continue;
    }

    if (state === 'OBJ_COLON') {
      if (ch !== ':') return false;
      i += 1;
      state = 'OBJ_VALUE';
      continue;
    }

    if (state === 'OBJ_AFTER_VALUE') {
      if (ch === ',') {
        i += 1;
        state = 'OBJ_KEY';
        continue;
      }
      if (ch === '}') {
        i += 1;
        containers.pop();
        state = afterValueState();
        continue;
      }
      return false;
    }

    if (state === 'ARR_AFTER_VALUE') {
      if (ch === ',') {
        i += 1;
        state = 'ARR_VALUE';
        continue;
      }
      if (ch === ']') {
        i += 1;
        containers.pop();
        state = afterValueState();
        continue;
      }
      return false;
    }

    if (state === 'OBJ_VALUE' || state === 'ARR_FIRST_VALUE' || state === 'ARR_VALUE') {
      if (state === 'ARR_FIRST_VALUE' && ch === ']') {
        i += 1;
        containers.pop();
        state = afterValueState();
        continue;
      }
      if (ch === '{') {
        i += 1;
        containers.push('{');
        state = 'OBJ_FIRST_KEY';
        continue;
      }
      if (ch === '[') {
        i += 1;
        containers.push('[');
        state = 'ARR_FIRST_VALUE';
        continue;
      }
      if (ch === '"') {
        const r = scanString();
        if (r === 'eof') return true;
        if (r === 'invalid') return false;
        state = afterValueState();
        continue;
      }
      if (ch === 't') {
        const r = scanLiteral('true');
        if (r === 'eof') return true;
        if (r === 'invalid') return false;
        state = afterValueState();
        continue;
      }
      if (ch === 'f') {
        const r = scanLiteral('false');
        if (r === 'eof') return true;
        if (r === 'invalid') return false;
        state = afterValueState();
        continue;
      }
      if (ch === 'n') {
        const r = scanLiteral('null');
        if (r === 'eof') return true;
        if (r === 'invalid') return false;
        state = afterValueState();
        continue;
      }
      if (ch === '-' || (ch >= '0' && ch <= '9')) {
        const r = scanNumber();
        if (r === 'eof') return true;
        if (r === 'invalid') return false;
        state = afterValueState();
        continue;
      }
      return false;
    }

    return false;
  }
}

/**
 * Classify an un-terminated EOF trailing chunk:
 * - Complete parseable JSON with valid shape -> `{ kind: 'complete', record }`.
 * - Complete parseable JSON with invalid shape -> throws `execution_log_corrupt`.
 * - Unparseable text that IS a strict RFC 8259 JSON-object EOF prefix
 *   (e.g. `{"seq":8,"type":`) -> `{ kind: 'incomplete', record: null }`.
 * - Unparseable text with irreparable syntax corruption (illegal token like
 *   `{"seq":8,"type":INVALID}`, trailing garbage after `}`, etc.) -> throws
 *   `execution_log_corrupt` WITHOUT deleting or modifying disk bytes!
 */
function classifyUnterminatedTail(rawText, lineNumber) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (fault) {
    reportFault('execution-log.classifyUnterminatedTail:479', fault);
    if (isValidJsonObjectPrefix(rawText)) {
      return { kind: 'incomplete', record: null };
    }
    throw corruptError(`corrupt unterminated execution log record at line ${lineNumber}`);
  }
  return { kind: 'complete', record: validateRecordShape(parsed, lineNumber) };
}

function assertStrictlyMonotonicSeq(rec, prevSeq, lineNumber) {
  if (rec.seq <= prevSeq) {
    throw corruptError(
      `non-monotonic execution log seq ${rec.seq} after ${prevSeq} at line ${lineNumber}`,
    );
  }
}

function normalizeCursor(after) {
  const n = Number(after);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(n));
}

function normalizePositiveLimit(value) {
  if (value === undefined || value === null) return Infinity;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return Infinity;
  return Math.max(1, Math.trunc(n));
}

export class ExecutionLog {
  /**
   * @param {string} filePath
   * @param {{rootDir?: string}} [options]
   *   Managed paths under `rootDir()` automatically enforce root containment
   *   (including multi-hop/dangling symlinks) before any filesystem side effect;
   *   external explicit paths (e.g. `lab-service.js:3732` or tests) remain
   *   compatible unless `options.rootDir` is provided.
   */
  constructor(filePath, options = {}) {
    if (typeof filePath !== 'string' || filePath.trim().length === 0 || filePath.includes('\0')) {
      throw pathError('execution log filePath must be a non-empty path without NUL');
    }
    this.filePath = filePath;
    this.seq = 0;
    this._initialized = false;
    this._queue = Promise.resolve();
    const managedRoot = path.resolve(rootDir());
    const explicitRoot = typeof options?.rootDir === 'string' && options.rootDir.trim()
      ? path.resolve(options.rootDir)
      : null;
    this._enforcedRoot = explicitRoot
      ?? (isWithinRoot(managedRoot, path.resolve(filePath)) ? managedRoot : null);
  }

  _assertPathSafe() {
    if (this._enforcedRoot) {
      assertContainedInRoot(this._enforcedRoot, this.filePath);
    }
  }

  _enqueue(task) {
    // Run serially even if an earlier write failed so one transient I/O failure
    // never permanently poisons subsequent append()/drain()/read() calls.
    const run = this._queue.then(task, task);
    this._queue = run.then(() => undefined, () => undefined);
    return run;
  }

  /**
   * Inspect an existing log file for write continuation:
   * - Validates path containment BEFORE any `mkdir`/`open`/`truncate`/`appendFile`.
   * - Validates every newline-terminated line and strict positive-safe-integer monotonic `seq`.
   * - For a final line lacking `\n`:
   *   - Complete valid record: preserves it and appends `\n`.
   *   - Complete JSON with invalid shape or non-monotonic seq: throws `execution_log_corrupt`
   *     WITHOUT modifying disk bytes!
   *   - Incomplete JSON syntax fragment (crash mid-append): truncates ONLY that fragment.
   * - Sets `this.seq` to the highest valid seq so reloads continue monotonically.
   */
  async _prepareForWrite({ requireNextSeq = false } = {}) {
    if (this._initialized) return;
    this._assertPathSafe();
    await mkdir(path.dirname(this.filePath), { recursive: true });
    this._assertPathSafe();

    let fh = null;
    let fileLastSeq = 0;
    let lastNewlineEnd = 0;
    let trailingChunk = Buffer.alloc(0);
    let lineNumber = 0;
    let fileExists = true;

    try {
      try {
        fh = await open(this.filePath, 'r');
      } catch (error) {
        if (error?.code === 'ENOENT') {
          fileExists = false;
        } else {
          throw error;
        }
      }

      if (fileExists && fh) {
        const buf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
        let offset = 0;
        let carry = Buffer.alloc(0);
        while (true) {
          const { bytesRead } = await fh.read(buf, 0, buf.length, offset);
          if (bytesRead === 0) break;
          offset += bytesRead;
          const chunk = carry.length > 0
            ? Buffer.concat([carry, buf.subarray(0, bytesRead)])
            : Buffer.from(buf.subarray(0, bytesRead));
          let pos = 0;
          while (true) {
            const nl = chunk.indexOf(0x0a, pos);
            if (nl < 0) break;
            lineNumber += 1;
            const lineBuf = chunk.subarray(pos, nl);
            const raw = lineBuf.toString('utf8').replace(/\r$/, '');
            if (raw.trim().length > 0) {
              const rec = parseJsonRecord(raw, lineNumber);
              assertStrictlyMonotonicSeq(rec, fileLastSeq, lineNumber);
              fileLastSeq = rec.seq;
            }
            pos = nl + 1;
            lastNewlineEnd = offset - (chunk.length - pos);
          }
          carry = pos < chunk.length ? Buffer.from(chunk.subarray(pos)) : Buffer.alloc(0);
        }
        trailingChunk = carry;
      }
    } finally {
      if (fh) await fh.close();
    }

    // Decide tail action and verify seq continuation capacity BEFORE any disk
    // mutation (`appendFile` or `truncate`), so an un-appendable log (such as
    // `seq = MAX_SAFE_INTEGER` without trailing newline) never mutates bytes.
    let tailAction = null;
    if (fileExists && trailingChunk.length > 0) {
      const rawTail = trailingChunk.toString('utf8').replace(/\r$/, '');
      if (rawTail.trim().length === 0) {
        tailAction = 'truncate';
      } else {
        const tailInfo = classifyUnterminatedTail(rawTail, lineNumber + 1);
        if (tailInfo.kind === 'complete') {
          assertStrictlyMonotonicSeq(tailInfo.record, fileLastSeq, lineNumber + 1);
          fileLastSeq = tailInfo.record.seq;
          tailAction = 'append_newline';
        } else {
          tailAction = 'truncate';
        }
      }
    }

    const nextBaseSeq = Math.max(this.seq, fileLastSeq);
    const seqExhausted = !Number.isSafeInteger(nextBaseSeq) || nextBaseSeq >= Number.MAX_SAFE_INTEGER;
    if (requireNextSeq && seqExhausted) {
      throw corruptError(`execution log seq overflow at ${nextBaseSeq}`);
    }

    if (!seqExhausted && tailAction === 'append_newline') {
      this._assertPathSafe();
      await appendFile(this.filePath, '\n', 'utf8');
    } else if (!seqExhausted && tailAction === 'truncate') {
      this._assertPathSafe();
      await truncate(this.filePath, lastNewlineEnd);
    }

    this.seq = nextBaseSeq;
    this._initialized = true;
  }

  init() {
    return this._enqueue(() => this._prepareForWrite({ requireNextSeq: false }));
  }

  append(event) {
    return this._enqueue(async () => {
      await this._prepareForWrite({ requireNextSeq: true });
      this._assertPathSafe();
      if (!Number.isSafeInteger(this.seq) || this.seq >= Number.MAX_SAFE_INTEGER) {
        throw corruptError(`execution log seq overflow at ${this.seq}`);
      }
      const nextSeq = this.seq + 1;
      const record = {
        seq: nextSeq,
        at: Date.now(),
        type: typeof event?.type === 'string' ? event.type : 'event',
        data: event ?? null,
      };
      const line = safeJsonLine(record);
      try {
        await appendFile(this.filePath, line, 'utf8');
      } catch (error) {
        this._initialized = false;
        throw error;
      }
      this.seq = nextSeq;
      return record;
    });
  }

  drain() {
    return this._queue;
  }

  /**
   * Read-only streaming scan (never modifies disk).
   * - `read(after)` with no options returns ALL events with `seq > after`
   *   (preserving full compatibility with `lab-service.js:3732` and gapped logs).
   * - `read(after, { limit, maxBytes })` streams in 64 KiB chunks and stops as
   *   soon as `limit` or UTF-8 `maxBytes` is reached, without reading the whole
   *   file into memory.
   * - Enforces positive-safe-integer strictly monotonic `seq` so duplicate,
   *   out-of-order, or fractional seqs never silently drop rows or stall cursors.
   */
  async read(after = 0, options = undefined) {
    await this._queue;
    this._assertPathSafe();
    const cursor = normalizeCursor(after);
    const maxEvents = normalizePositiveLimit(options?.limit);
    const maxBytes = normalizePositiveLimit(options?.maxBytes);

    let fh = null;
    try {
      try {
        fh = await open(this.filePath, 'r');
      } catch (error) {
        if (error?.code === 'ENOENT') {
          return { events: [], next: cursor, hasMore: false };
        }
        throw error;
      }

      const events = [];
      let next = cursor;
      let prevSeq = 0;
      let bytesUsed = 0;
      let hasMore = false;
      let oversized = false;
      let stopReading = false;
      let lineNumber = 0;

      const considerRecord = (rec, rawBytes, lineNo) => {
        // Validate strict monotonic ordering BEFORE cursor/limit early exit so
        // duplicate or out-of-order seqs are diagnosed rather than silently skipped.
        assertStrictlyMonotonicSeq(rec, prevSeq, lineNo);
        prevSeq = rec.seq;
        if (!(rec.seq > cursor)) return;
        if (events.length >= maxEvents) {
          hasMore = true;
          stopReading = true;
          return;
        }
        if (events.length > 0 && bytesUsed + rawBytes > maxBytes) {
          hasMore = true;
          stopReading = true;
          return;
        }
        if (events.length === 0 && rawBytes > maxBytes) {
          events.push(rec);
          next = rec.seq;
          bytesUsed += rawBytes;
          oversized = true;
          return;
        }
        if (oversized) {
          hasMore = true;
          stopReading = true;
          return;
        }
        events.push(rec);
        next = rec.seq;
        bytesUsed += rawBytes;
      };

      const buf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
      let offset = 0;
      let carry = Buffer.alloc(0);

      while (!stopReading) {
        const { bytesRead } = await fh.read(buf, 0, buf.length, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
        const chunk = carry.length > 0
          ? Buffer.concat([carry, buf.subarray(0, bytesRead)])
          : Buffer.from(buf.subarray(0, bytesRead));
        let pos = 0;
        while (!stopReading) {
          const nl = chunk.indexOf(0x0a, pos);
          if (nl < 0) break;
          lineNumber += 1;
          const lineBuf = chunk.subarray(pos, nl);
          const rawBytes = (nl - pos) + 1;
          pos = nl + 1;
          const raw = lineBuf.toString('utf8').replace(/\r$/, '');
          if (raw.trim().length === 0) continue;
          const rec = parseJsonRecord(raw, lineNumber);
          considerRecord(rec, rawBytes, lineNumber);
        }
        carry = !stopReading && pos < chunk.length ? Buffer.from(chunk.subarray(pos)) : Buffer.alloc(0);
      }

      // Handle an un-terminated EOF trailing line strictly read-only:
      // - Complete valid record -> emitted.
      // - Complete JSON with invalid shape / non-monotonic seq -> throws `execution_log_corrupt`.
      // - Incomplete JSON syntax fragment -> ignored without modifying disk.
      if (!stopReading && carry.length > 0) {
        const raw = carry.toString('utf8').replace(/\r$/, '');
        if (raw.trim().length > 0) {
          const tailInfo = classifyUnterminatedTail(raw, lineNumber + 1);
          if (tailInfo.kind === 'complete') {
            considerRecord(tailInfo.record, carry.length, lineNumber + 1);
          }
        }
      }

      return {
        events,
        next,
        hasMore,
        ...(oversized ? { oversized: true } : {}),
      };
    } finally {
      if (fh) await fh.close();
    }
  }
}
