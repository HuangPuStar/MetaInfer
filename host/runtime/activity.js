/**
 * Runtime activity, usage normalization, path comparison, and stall-detection utilities.
 *
 * Extracted from host/runtime.js so telemetry/stall heuristics and pure helpers
 * stay decoupled from process lifecycle and kernel commit orchestration.
 */
import path from 'node:path';
import { reportFault } from '../observability/faults.js';

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function blocksText(blocks) {
  if (!Array.isArray(blocks)) return '';
  return blocks
    .map((block) => (block && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
}

/** Session events that mean a running turn is still making progress (K8/1.3). */
export const ACTIVITY_EVENT_TYPES = Object.freeze([
  'turn/start',
  'assistant/message',
  'tool/call',
  'tool/use',
  'tool/result',
  'reasoning/message',
  'step/start',
  'step/end',
]);

/** Minimum spacing between durable activity writes for one node, per turn. */
export const ACTIVITY_WRITE_INTERVAL_MS = 30_000;

/** True for assistant chunks, tool calls/results, reasoning and step boundaries. */
export function isTurnActivityEvent(event) {
  const type = typeof event?.type === 'string' ? event.type : '';
  if (!type || type === 'turn/end') return false;
  return ACTIVITY_EVENT_TYPES.includes(type)
    || type.startsWith('step/')
    || type.startsWith('tool/')
    || type.startsWith('assistant/')
    || type.startsWith('reasoning/');
}

/** The turn id is only used to let the first event of a new turn bypass throttle. */
export function turnIdOf(event) {
  const data = event?.data;
  return data?.turnId ?? data?.turn?.id ?? event?.turnId ?? null;
}

/**
 * A merge turn is one model turn of short tool calls, so silence is unambiguous:
 * the provider stream died. The watchdog ends the attempt instead of holding the
 * slot until the node deadline.
 */
export const MERGE_STALL_MS = 6 * 60_000;

/** @returns {boolean} true when a running merge attempt has been silent too long. */
export function mergeAttemptStalled({ kind, phase, lastActivityAt, now = Date.now(), stallMs = MERGE_STALL_MS }) {
  if (kind !== 'merge' || phase !== 'running') return false;
  const last = Number(lastActivityAt) || 0;
  return last > 0 && now - last >= Math.max(0, Number(stallMs) || 0);
}

/** Default silence threshold (15 min) for regular experiment workers. */
export const DEFAULT_EXPERIMENT_STALL_MS = 15 * 60_000;

/** Default window (10 min) for detecting repetitive no-progress ("fake-alive") livelocks. */
export const DEFAULT_LIVELOCK_WINDOW_MS = 10 * 60_000;

/** @returns {boolean} true when a non-merge running experiment attempt has been completely silent past its threshold. */
export function experimentAttemptStalled({ kind, phase, lastActivityAt, now = Date.now(), stallMs = DEFAULT_EXPERIMENT_STALL_MS }) {
  if (kind === 'merge' || phase !== 'running') return false;
  const threshold = Number(stallMs);
  if (!Number.isFinite(threshold) || threshold <= 0) return false;
  const last = Number(lastActivityAt) || 0;
  return last > 0 && now - last >= threshold;
}

function normalizeLivelockText(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/\b0x[0-9a-f]+\b/g, '<hex>')
    .replace(/\d+(?:\.\d+)?/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

/**
 * Compute a compact structural signature for a session activity event so
 * spinning progress bars, repeated identical commands, or repeated identical
 * errors collapse to the same signature while genuine multi-step progress
 * produces high diversity.
 */
export function activityEventSignature(event) {
  const type = typeof event?.type === 'string' ? event.type : 'event';
  const data = event?.data && typeof event.data === 'object' ? event.data : {};
  const tool = typeof data.name === 'string' ? data.name
    : (typeof data.toolName === 'string' ? data.toolName : '');
  const rawDetail = data.command
    ?? data.args?.command
    ?? data.input?.command
    ?? data.error
    ?? data.message
    ?? data.text
    ?? data.content
    ?? data.output
    ?? '';
  const detail = typeof rawDetail === 'string'
    ? normalizeLivelockText(rawDetail)
    : (Array.isArray(rawDetail) ? normalizeLivelockText(blocksText(rawDetail)) : '');
  return `${type}|${tool}|${detail}`;
}

/**
 * Sliding-window livelock ("fake-alive") detector for a running experiment node.
 * Resets immediately whenever real progress occurs (e.g. a new WIP git commit).
 */
export function createLivelockDetector({
  windowMs = DEFAULT_LIVELOCK_WINDOW_MS,
  minEvents = 12,
  maxWindowSize = 32,
  maxUniqueSignatures = 2,
  dominanceRatio = 0.85,
} = {}) {
  const events = [];
  let lastProgressAt = 0;

  function observe(event, now = Date.now()) {
    if (!Number.isFinite(windowMs) || windowMs <= 0) return;
    const sig = activityEventSignature(event);
    events.push({ at: now, sig });
    if (events.length > maxWindowSize) {
      events.splice(0, events.length - maxWindowSize);
    }
  }

  function markProgress(now = Date.now()) {
    lastProgressAt = now;
    events.length = 0;
  }

  function check(now = Date.now()) {
    if (!Number.isFinite(windowMs) || windowMs <= 0) return { livelocked: false };
    const cutoff = Math.max(lastProgressAt, now - windowMs * 2);
    while (events.length > 0 && events[0].at < cutoff) events.shift();
    if (events.length < minEvents) return { livelocked: false, count: events.length };
    const spanMs = events[events.length - 1].at - events[0].at;
    if (spanMs < windowMs) return { livelocked: false, count: events.length, spanMs };
    const counts = new Map();
    let maxCount = 0;
    let dominantSig = '';
    for (const row of events) {
      const next = (counts.get(row.sig) ?? 0) + 1;
      counts.set(row.sig, next);
      if (next > maxCount) {
        maxCount = next;
        dominantSig = row.sig;
      }
    }
    const ratio = maxCount / events.length;
    const livelocked = counts.size <= maxUniqueSignatures || ratio >= dominanceRatio;
    return {
      livelocked,
      count: events.length,
      unique: counts.size,
      ratio: Number(ratio.toFixed(2)),
      spanMs,
      dominantSig,
    };
  }

  return { observe, markProgress, check };
}

/** Compare filesystem paths across Windows slash/case normalisation. */
export function sameFsPath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return left === right;
  try {
    const a = path.resolve(left);
    const b = path.resolve(right);
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch (error) {
    reportFault('runtime.path-comparison', error);
    return false;
  }
}

/** Normalize external driver (e.g. Codex SDK) usage into the Lab token shape. */
export function externalUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const inputTokens = Number(usage.input_tokens ?? 0) || 0;
  const outputTokens = Number(usage.output_tokens ?? 0) || 0;
  const cacheReadTokens = Number(usage.cached_input_tokens ?? 0) || 0;
  const cacheWriteTokens = Number(usage.cache_write_input_tokens ?? 0) || 0;
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
  };
}
