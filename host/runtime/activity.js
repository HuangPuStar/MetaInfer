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

/** @returns {boolean} true when a non-merge running experiment attempt has been completely silent past its threshold. */
export function experimentAttemptStalled({ kind, phase, lastActivityAt, now = Date.now(), stallMs = DEFAULT_EXPERIMENT_STALL_MS }) {
  if (kind === 'merge' || phase !== 'running') return false;
  const threshold = Number(stallMs);
  if (!Number.isFinite(threshold) || threshold <= 0) return false;
  const last = Number(lastActivityAt) || 0;
  return last > 0 && now - last >= threshold;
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
