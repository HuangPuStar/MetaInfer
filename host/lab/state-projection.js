/**
 * Bounded state-index projections (`leanStateNode` / `slimStateNode`) used by
 * HTTP state indexing and large-DAG snapshots.
 */
import { nodeFailureReason } from '../failure.js';

export const STATE_PROMPT_CHARS = 400;

/** A large-DAG index row: no prompt/report bodies, git, attempts or review. */
export function leanStateNode(node) {
  const prompt = typeof node?.prompt === 'string' ? node.prompt : '';
  const report = node?.report && typeof node.report === 'object' ? node.report : null;
  const summary = report && typeof report.summary === 'string' ? report.summary : '';
  const reportText = typeof node?.reportText === 'string' ? node.reportText : '';
  return {
    id: node?.id ?? null,
    status: node?.status ?? null,
    title: typeof node?.title === 'string' ? node.title.slice(0, 200) : '',
    parentId: typeof node?.parentId === 'string' ? node.parentId : null,
    priority: { class: node?.priority?.class ?? null },
    timestamps: {
      createdAt: Number.isFinite(Number(node?.timestamps?.createdAt)) ? Number(node.timestamps.createdAt) : null,
      updatedAt: Number.isFinite(Number(node?.timestamps?.updatedAt)) ? Number(node.timestamps.updatedAt) : null,
    },
    reportChars: summary.length || reportText.length,
    promptChars: prompt.length,
  };
}

/** Exported for the scale test: the state-index projection of one node. */
export function slimStateNode(node, options = {}) {
  if (options.lean === true) return leanStateNode(node);
  const out = { ...node };
  // A terminal failure must have a readable reason on every projection. Old
  // records may only carry executionRun/attempt errors, or `error: null`.
  if (node.status === 'failed' && (!out.error || typeof out.error !== 'object' || typeof out.error.message !== 'string' || !out.error.message.trim())) {
    out.error = {
      ...(node.error && typeof node.error === 'object' ? node.error : {}),
      message: nodeFailureReason(node, 500),
      at: Number(node.error?.at) || Date.now(),
      stage: typeof node.error?.stage === 'string' ? node.error.stage : 'run',
      role: typeof node.error?.role === 'string' ? node.error.role : 'worker',
    };
  }
  const prompt = typeof node.prompt === 'string' ? node.prompt : null;
  if (prompt !== null) {
    out.prompt = prompt.slice(0, STATE_PROMPT_CHARS);
    out.promptChars = prompt.length;
    out.promptComplete = prompt.length <= STATE_PROMPT_CHARS;
  }
  const report = node.report && typeof node.report === 'object' ? node.report : null;
  const summary = report && typeof report.summary === 'string' ? report.summary : '';
  const reportText = typeof node.reportText === 'string' ? node.reportText : '';
  delete out.reportText;
  if (report !== null) {
    const headline = (typeof report.headline === 'string' && report.headline.trim())
      ? report.headline.trim().slice(0, 300)
      : summary.split('\n')[0].slice(0, 300);
    out.report = { ...report, summary: headline, headline, summaryChars: summary.length };
  }
  out.reportChars = summary.length || reportText.length;
  out.reportAvailable = Boolean(summary || reportText);
  return out;
}
