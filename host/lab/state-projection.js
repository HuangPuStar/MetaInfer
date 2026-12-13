/**
 * Bounded state-index projections (`leanStateNode` / `slimStateNode`) used by
 * HTTP state indexing and large-DAG snapshots.
 */
import { nodeFailureReason } from '../failure.js';

export const STATE_PROMPT_CHARS = 400;

function leanSessionIdOf(node) {
  if (typeof node?.sessionId === 'string' && node.sessionId !== '') return node.sessionId;
  const attempts = Array.isArray(node?.attempts) ? node.attempts : [];
  for (let index = attempts.length - 1; index >= 0; index -= 1) {
    const attempt = attempts[index];
    if (!attempt || typeof attempt !== 'object') continue;
    if (typeof attempt.sessionId === 'string' && attempt.sessionId !== '') return attempt.sessionId;
    if (typeof attempt.anchorSessionId === 'string' && attempt.anchorSessionId !== '') return attempt.anchorSessionId;
  }
  return '';
}

function finiteTimestamp(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function compactGpuJobView(gpuJob) {
  if (!gpuJob || typeof gpuJob !== 'object') return null;
  const hasLogs = (typeof gpuJob.stdoutTail === 'string' && gpuJob.stdoutTail.length > 0)
    || (typeof gpuJob.stderrTail === 'string' && gpuJob.stderrTail.length > 0);
  return {
    jobId: typeof gpuJob.jobId === 'string' ? gpuJob.jobId : null,
    parentNodeId: typeof gpuJob.parentNodeId === 'string' ? gpuJob.parentNodeId : null,
    label: typeof gpuJob.label === 'string' ? gpuJob.label.slice(0, 120) : '',
    status: typeof gpuJob.status === 'string' ? gpuJob.status.slice(0, 48) : null,
    gpu: Number.isSafeInteger(gpuJob.gpu) ? gpuJob.gpu : 0,
    allocatedDevices: Array.isArray(gpuJob.allocatedDevices) ? gpuJob.allocatedDevices.slice(0, 16) : [],
    broker: typeof gpuJob.broker === 'string' ? gpuJob.broker : null,
    ...(typeof gpuJob.isolation === 'string' && gpuJob.isolation ? { isolation: gpuJob.isolation.slice(0, 24) } : {}),
    command: typeof gpuJob.command === 'string' ? gpuJob.command.slice(0, 200) : '',
    exitCode: typeof gpuJob.exitCode === 'number' ? gpuJob.exitCode : null,
    durationMs: Number.isFinite(gpuJob.durationMs) ? gpuJob.durationMs : null,
    timedOut: gpuJob.timedOut === true,
    aborted: gpuJob.aborted === true || gpuJob.abortedByNode === true,
    abortedByNode: gpuJob.abortedByNode === true,
    leaseLost: gpuJob.leaseLost === true,
    killSurvived: gpuJob.killSurvived === true,
    releaseUnconfirmed: gpuJob.releaseUnconfirmed === true,
    ...(hasLogs ? { logsAvailable: true } : {}),
  };
}

/** A large-DAG index row: no prompt/report bodies, git, attempts or review. */
export function leanStateNode(node) {
  const prompt = typeof node?.prompt === 'string' ? node.prompt : '';
  const report = node?.report && typeof node.report === 'object' ? node.report : null;
  const summary = report && typeof report.summary === 'string' ? report.summary : '';
  const reportText = typeof node?.reportText === 'string' ? node.reportText : '';
  const kind = typeof node?.kind === 'string' && node.kind !== '' ? node.kind : null;
  const hasSealedAt = finiteTimestamp(node?.timestamps?.sealedAt) !== null;
  const sealed = typeof node?.sealed === 'boolean'
    ? node.sealed
    : (hasSealedAt || (typeof node?.git?.tag === 'string' && node.git.tag !== '') ? true : null);
  const isLeaf = typeof node?.isLeaf === 'boolean' ? node.isLeaf : null;
  const queued = Boolean(node?.resourceWait && typeof node.resourceWait === 'object' && Object.keys(node.resourceWait).length > 0);
  const sessionId = leanSessionIdOf(node);
  const pendingHighReview = node?.pendingHighReview && typeof node.pendingHighReview === 'object'
    ? { deadlineAt: finiteTimestamp(node.pendingHighReview.deadlineAt) }
    : null;
  const reportSuccess = typeof report?.success === 'boolean' ? report.success : null;
  const requestedGpu = Number.isSafeInteger(node?.requestedGpu) && node.requestedGpu > 0 ? node.requestedGpu : null;
  const gpuJob = kind === 'gpu_job' ? compactGpuJobView(node?.gpuJob) : null;
  const heldGpu = Number.isSafeInteger(Number(node?.resourcesHeld?.gpu)) && Number(node?.resourcesHeld?.gpu) > 0
    ? Number(node.resourcesHeld.gpu)
    : 0;
  const rawTermination = node?.termination && typeof node.termination === 'object' ? node.termination : null;
  const compactTermination = rawTermination && (rawTermination.verifiedClean === false || kind === 'gpu_job')
    ? {
        verifiedClean: rawTermination.verifiedClean === true,
        ...(typeof rawTermination.reason === 'string' && rawTermination.reason !== ''
          ? { reason: rawTermination.reason.slice(0, 120) }
          : {}),
      }
    : null;
  const rawErrorCode = typeof node?.error?.code === 'string' && node.error.code.trim() !== ''
    ? node.error.code.trim().slice(0, 64)
    : '';
  return {
    id: node?.id ?? null,
    status: node?.status ?? null,
    title: typeof node?.title === 'string' ? node.title.slice(0, 200) : '',
    parentId: typeof node?.parentId === 'string' ? node.parentId : null,
    priority: { class: node?.priority?.class ?? null },
    timestamps: {
      createdAt: finiteTimestamp(node?.timestamps?.createdAt),
      updatedAt: finiteTimestamp(node?.timestamps?.updatedAt),
    },
    reportChars: summary.length || reportText.length,
    promptChars: prompt.length,
    ...(reportSuccess !== null ? { report: { success: reportSuccess } } : {}),
    ...(kind !== null ? { kind } : {}),
    ...(sealed !== null ? { sealed } : {}),
    ...(isLeaf !== null ? { isLeaf } : {}),
    ...(queued ? { queued: true } : {}),
    ...(node?.cpuOnly === true ? { cpuOnly: true } : {}),
    ...(requestedGpu !== null ? { requestedGpu } : {}),
    ...(heldGpu > 0 ? { resourcesHeld: { gpu: heldGpu } } : {}),
    ...(compactTermination !== null ? { termination: compactTermination } : {}),
    ...(rawErrorCode !== '' ? { error: { code: rawErrorCode } } : {}),
    ...(gpuJob !== null ? { gpuJob } : {}),
    ...(sessionId !== '' ? { sessionId } : {}),
    ...(pendingHighReview !== null ? { pendingHighReview } : {}),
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
