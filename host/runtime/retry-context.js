/**
 * Preserve the diagnostics of an earlier attempt on the same node and render
 * them into the next Worker's launch prompt.
 *
 * A retry clears node.error/report so the node does not look terminal, but the
 * previous attempt is not a DAG ancestor. Without this handoff a fresh Worker
 * only sees the task and ancestors and can repeat the failed approach. The
 * attempt rows are durable; capture a bounded recovery snapshot before those
 * fields are cleared and include it in the next prompt.
 */
import { nodeFailureReason } from '../failure.js';

export const RETRY_CONTEXT_MAX_CHARS = 12_000;
const RETRY_REPORT_ITEMS = 24;

function text(value, max = 2_000) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function list(value, maxItems = RETRY_REPORT_ITEMS, maxChars = 1_200) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => typeof item === 'string' && item.trim())
    .slice(0, maxItems)
    .map((item) => item.trim().slice(0, maxChars));
}

function compactReport(report) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) return null;
  const metrics = Array.isArray(report.metrics)
    ? report.metrics
      .filter((metric) => metric && typeof metric.name === 'string' && metric.name.trim())
      .slice(0, RETRY_REPORT_ITEMS)
      .map((metric) => ({
        name: metric.name.trim().slice(0, 120),
        value: String(metric.value ?? '').trim().slice(0, 200),
        ...(metric.unit ? { unit: String(metric.unit).trim().slice(0, 40) } : {}),
      }))
    : [];
  const compact = {
    summary: text(report.summary, 1_200),
    success: report.success === true,
  };
  if (metrics.length > 0) compact.metrics = metrics;
  for (const key of ['changes', 'next', 'risks', 'blockers']) {
    const values = list(report[key]);
    if (values.length > 0) compact[key] = values;
  }
  return compact;
}

/**
 * Capture the current terminal fields onto the last attempt row. Idempotent:
 * an existing recovery snapshot is returned unchanged so openAttempt cannot
 * overwrite a richer snapshot taken by retry() before it cleared node fields.
 */
export function captureAttemptRecovery(node) {
  if (!node || !Array.isArray(node.attempts) || node.attempts.length === 0) return null;
  const last = node.attempts[node.attempts.length - 1];
  if (!last || typeof last !== 'object') return null;
  if (last.recovery && typeof last.recovery === 'object') return last.recovery;
  const failed = node.status === 'failed' || node.status === 'cancelled';
  const previousError = typeof last.error === 'string' && last.error.trim() ? last.error.trim() : null;
  const error = failed || node.error
    ? nodeFailureReason(node, 1_200)
    : previousError;
  const recovery = {
    capturedAt: Date.now(),
    status: node.status ?? last.status ?? null,
    stopReason: node.termination?.kind ?? last.stopReason ?? null,
    errorCode: node.error?.code ?? last.errorCode ?? null,
    error: error || null,
    report: compactReport(node.report),
    git: {
      headCommit: node.git?.headCommit ?? null,
      baseCommit: node.git?.baseCommit ?? null,
    },
  };
  last.recovery = recovery;
  if (recovery.errorCode && !last.errorCode) last.errorCode = recovery.errorCode;
  if (recovery.error && !last.error) last.error = recovery.error;
  if (recovery.stopReason && !last.stopReason) last.stopReason = recovery.stopReason;
  return recovery;
}

function attemptIndex(row) {
  return Number(row?.index ?? row?.attempt ?? 0) || 0;
}

function oneLine(value, max = 1_200) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * Format previous attempts newest-first. The prompt is deliberately explicit
 * that an execution failure is not scientific evidence against the hypothesis.
 */
export function formatPreviousAttemptContext(node, { maxChars = RETRY_CONTEXT_MAX_CHARS } = {}) {
  if (!node || !Array.isArray(node.attempts) || node.attempts.length === 0) return '';
  const currentAttempt = Number(node.currentAttempt ?? 0) || null;
  const previous = node.attempts.filter((row) => {
    if (!row || typeof row !== 'object') return false;
    const index = attemptIndex(row);
    if (currentAttempt !== null && index === currentAttempt) return false;
    return Boolean(row.status || row.stopReason || row.error || row.recovery);
  });
  if (previous.length === 0) return '';

  const lines = [
    '# Previous attempts on this node (in-place retry context)',
    'These diagnostics are from earlier attempts of the SAME node, not from ancestor nodes. Use them to avoid repeating failed or cancelled work and to locate any saved checkpoint. An execution failure (timeout, provider error, resource failure, tool error, or cancellation) does NOT by itself prove the research hypothesis is false; inspect the evidence and current worktree before changing direction.',
    '',
  ];
  const recent = previous.slice(-6).reverse();
  if (previous.length > recent.length) {
    lines.push(`(${previous.length - recent.length} older attempt(s) omitted; showing the most recent ${recent.length}.)`, '');
  }
  for (const row of recent) {
    const recovery = row.recovery && typeof row.recovery === 'object' ? row.recovery : {};
    const index = attemptIndex(row) || '?';
    const status = recovery.status ?? row.status ?? 'unknown';
    const stopReason = recovery.stopReason ?? row.stopReason ?? null;
    const errorCode = recovery.errorCode ?? row.errorCode ?? null;
    const model = row.model
      ? `${row.model.provider ?? '?'}/${row.model.model ?? '?'}${row.model.reasoningEffort ? ` (${row.model.reasoningEffort})` : ''}`
      : null;
    const startedAt = Number(row.startedAt ?? 0);
    const endedAt = Number(row.endedAt ?? 0);
    const duration = startedAt > 0 && endedAt >= startedAt ? ` duration=${Math.max(0, Math.round((endedAt - startedAt) / 1000))}s` : '';
    const parts = [
      `- Attempt ${index}: status=${status}`,
      stopReason ? `stopReason=${stopReason}` : null,
      errorCode ? `errorCode=${errorCode}` : null,
      model ? `model=${model}` : null,
    ].filter(Boolean);
    lines.push(`${parts.join(', ')}${duration}`);
    const error = recovery.error ?? row.error ?? null;
    if (error) lines.push(`  Failure/error: ${oneLine(error, 2_000)}`);
    const report = recovery.report && typeof recovery.report === 'object' ? recovery.report : null;
    if (report) {
      if (report.summary) lines.push(`  Report summary: ${oneLine(report.summary, 1_200)}`);
      if (Array.isArray(report.metrics) && report.metrics.length > 0) {
        lines.push(`  Metrics: ${report.metrics.map((metric) => `${metric.name}=${metric.value}${metric.unit ? ` ${metric.unit}` : ''}`).join('; ').slice(0, 2_000)}`);
      }
      if (Array.isArray(report.risks) && report.risks.length > 0) lines.push(`  Risks: ${report.risks.join(' | ').slice(0, 2_000)}`);
      if (Array.isArray(report.blockers) && report.blockers.length > 0) lines.push(`  Blockers: ${report.blockers.join(' | ').slice(0, 2_000)}`);
      if (Array.isArray(report.next) && report.next.length > 0) lines.push(`  Next: ${report.next.join(' | ').slice(0, 1_200)}`);
    }
    const head = recovery.git?.headCommit ?? null;
    const base = recovery.git?.baseCommit ?? null;
    if (head || base) lines.push(`  Git checkpoint: headCommit=${head ?? 'n/a'} baseCommit=${base ?? 'n/a'}`);
  }
  const rendered = lines.join('\n');
  if (rendered.length <= maxChars) return rendered;
  return `${rendered.slice(0, Math.max(0, maxChars - 40))}\n… [retry context truncated]`;
}
