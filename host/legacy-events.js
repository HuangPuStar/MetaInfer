import { reportFault } from './observability/faults.js';
/**
 * Legacy per-record event log reader (wave16 event laziness).
 *
 * Before wave16 the plugin declared `events` as a DSH per-record table, so every
 * event lived in `<dshHome>/storages/metainfer_research_lab_v2/events/` as one
 * JSON file: `<projectId>__e<8-digit seq>.json`, content `{version, record}`.
 * DSH no longer loads that directory (the table is not declared any more), but
 * the files are still the only copy of the pre-migration history. This module
 * reads them ON DEMAND — a page of N events reads N files, never the directory.
 *
 * Rules that matter:
 * - Bounded reads: callers ask for a seq range; we never list-and-filter the
 *   directory. (Listing 93k files per page is what made boot slow in the first
 *   place; the same mistake on the read path is just as bad.)
 * - A read failure is NOT an empty history. `ENOENT` means "this record is not
 *   here" (the caller decides whether that is a gap); transient descriptors
 *   (`EMFILE`, `ENFILE`, `EBUSY`, `EAGAIN`) are retried and then thrown; other
 *   errors propagate. Nothing is ever silently skipped.
 * - Synchronous on purpose: the store's event API is synchronous (bus long-poll,
 *   page handlers and tests all call it without await). Sequential file reads
 *   are inherently bounded, which is exactly the concurrency limit the DSH
 *   loader lacked.
 */
import fs from 'node:fs';
import path from 'node:path';

const TRANSIENT_CODES = new Set(['EMFILE', 'ENFILE', 'EBUSY', 'EAGAIN']);
const RETRY_DELAYS_MS = [20, 60, 150];
const PROJECT_ID_RE = /^[a-zA-Z0-9_-]+$/;

function legacyError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function assertValidProjectId(projectId) {
  if (typeof projectId !== 'string' || !PROJECT_ID_RE.test(projectId)) {
    throw legacyError('invalid_project_id', `invalid project id for legacy events: ${projectId}`);
  }
}

function assertValidSeq(seq) {
  if (!Number.isSafeInteger(seq) || seq < 1) {
    throw legacyError('invalid_seq', `legacy event seq must be a positive safe integer: ${seq}`);
  }
}

/** Block the current thread briefly (retry backoff in a sync reader). */
function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch (fault) {
    reportFault('legacy-events.sleepSync:53', fault);
    /* SharedArrayBuffer unavailable: skip the delay rather than spin */
  }
}

/** `<projectId>__e<8 digit seq>` — the exact key the old table used. */
export function legacyEventKey(projectId, seq) {
  assertValidProjectId(projectId);
  assertValidSeq(seq);
  return `${projectId}__e${String(seq).padStart(8, '0')}`;
}

export function createLegacyEvents({ dir = null, logger = null } = {}) {
  function statWithRetry(target) {
    let lastError = null;
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        return fs.statSync(target);
      } catch (error) {
        if (error?.code === 'ENOENT') return null;
        lastError = error;
        if (!TRANSIENT_CODES.has(error?.code) || attempt === RETRY_DELAYS_MS.length) break;
        sleepSync(RETRY_DELAYS_MS[attempt]);
      }
    }
    throw legacyError('legacy_event_unreadable', `cannot stat legacy path ${target}: ${lastError?.code ?? lastError?.message ?? 'unknown'}`);
  }

  /**
   * Returns `false` ONLY when `dir` is explicitly unconfigured or genuinely absent (`ENOENT`).
   * Regular files at `dir`, `ENOTDIR`, `EIO`, `EACCES`, and exhausted transient errors throw
   * `legacy_event_unreadable` so callers never silently treat existing history as a gap.
   */
  function enabled() {
    if (!dir) return false;
    const stat = statWithRetry(dir);
    if (stat === null) return false;
    if (!stat.isDirectory()) {
      throw legacyError('legacy_event_unreadable', `legacy events path is not a directory: ${dir}`);
    }
    return true;
  }

  function fileFor(projectId, seq) {
    assertValidProjectId(projectId);
    assertValidSeq(seq);
    if (!dir) return null;
    return path.join(dir, `${legacyEventKey(projectId, seq)}.json`);
  }

  function readText(file) {
    let lastError = null;
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        return fs.readFileSync(file, 'utf8');
      } catch (error) {
        if (error?.code === 'ENOENT') return null;
        lastError = error;
        if (!TRANSIENT_CODES.has(error?.code) || attempt === RETRY_DELAYS_MS.length) break;
        sleepSync(RETRY_DELAYS_MS[attempt]);
      }
    }
    throw legacyError('legacy_event_unreadable', `cannot read legacy event ${file}: ${lastError?.code ?? lastError?.message ?? 'unknown'}`);
  }

  function parse(text, file, seq) {
    let doc;
    try {
      doc = JSON.parse(text);
    } catch (error) {
      throw legacyError('legacy_event_corrupt', `invalid JSON in ${file}: ${error.message}`);
    }
    const record = doc && typeof doc === 'object' && doc.record && typeof doc.record === 'object' ? doc.record : doc;
    if (!record || !Number.isSafeInteger(record.seq)) {
      throw legacyError('legacy_event_corrupt', `legacy event ${file} has no integer seq`);
    }
    if (record.seq !== seq) {
      throw legacyError('legacy_event_corrupt', `legacy event ${file} says seq ${record.seq}, expected ${seq}`);
    }
    return record;
  }

  /**
   * Read `[from, to]` inclusive. Missing records are reported, never invented.
   * Validates `projectId` and safe-integer bounds before any file operation.
   * @returns {{events: object[], missing: number[]}}
   */
  function readRange(projectId, from, to) {
    assertValidProjectId(projectId);
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) {
      throw legacyError('invalid_seq_range', `legacy event range must use safe integers: [${from}, ${to}]`);
    }
    const events = [];
    const missing = [];
    if (to < from) return { events, missing };
    assertValidSeq(from);
    assertValidSeq(to);
    if (!enabled()) return { events, missing };
    for (let seq = from; seq <= to; seq += 1) {
      const file = fileFor(projectId, seq);
      const text = readText(file);
      if (text === null) {
        missing.push(seq);
        continue;
      }
      events.push(parse(text, file, seq));
    }
    return { events, missing };
  }

  function readOne(projectId, seq) {
    assertValidProjectId(projectId);
    assertValidSeq(seq);
    if (!enabled()) return null;
    const file = fileFor(projectId, seq);
    const text = readText(file);
    if (text === null) return null;
    return parse(text, file, seq);
  }

  function has(projectId, seq) {
    assertValidProjectId(projectId);
    assertValidSeq(seq);
    if (!enabled()) return false;
    const file = fileFor(projectId, seq);
    if (!file) return false;
    return statWithRetry(file) !== null;
  }

  function deleteOne(projectId, seq) {
    assertValidProjectId(projectId);
    assertValidSeq(seq);
    const file = fileFor(projectId, seq);
    if (!file) return false;
    try {
      fs.unlinkSync(file);
      return true;
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
      throw legacyError('legacy_event_delete_failed', `cannot delete ${file}: ${error.message}`);
    }
  }

  /** Every legacy seq on disk for one project (maintenance/compaction only). */
  function listSeqs(projectId) {
    assertValidProjectId(projectId);
    if (!enabled()) return [];
    const prefix = `${projectId}__e`;
    const re = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\d+)\\.json$`);
    const seqs = [];
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw legacyError('legacy_event_list_failed', `cannot list ${dir}: ${error.message}`);
    }
    for (const name of names) {
      const match = re.exec(name);
      if (match) {
        const seq = Number(match[1]);
        if (Number.isSafeInteger(seq) && seq >= 1) seqs.push(seq);
      }
    }
    seqs.sort((a, b) => a - b);
    return seqs;
  }

  function deleteProject(projectId) {
    assertValidProjectId(projectId);
    if (!enabled()) return 0;
    let removed = 0;
    for (const seq of listSeqs(projectId)) {
      if (deleteOne(projectId, seq)) removed += 1;
    }
    return removed;
  }

  return { dir, enabled, fileFor, readRange, readOne, has, deleteOne, listSeqs, deleteProject };
}
