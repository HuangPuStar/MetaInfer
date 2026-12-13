/**
 * Official Codex SDK driver.
 *
 * The SDK wraps the local `codex` CLI and exposes streamed thread/turn/item
 * events, structured output, usage, and resumable thread ids.
 */
import { Codex } from '@openai/codex-sdk';

const VALID_SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access']);
const CODEX_AUTH_EXACT = new Set([
  'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_ORG_ID', 'OPENAI_PROJECT',
  'CODEX_API_KEY', 'CODEX_HOME',
]);
const CODEX_SAFE_EXACT = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TMPDIR', 'TEMP', 'TMP', 'TERM', 'PWD',
  'LD_LIBRARY_PATH', 'LIBRARY_PATH', 'CPATH', 'C_INCLUDE_PATH', 'CPLUS_INCLUDE_PATH', 'PKG_CONFIG_PATH',
  'VIRTUAL_ENV', 'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
]);
const CODEX_SAFE_PREFIXES = [
  'LC_', 'XDG_', 'SSL_', 'ROCM', 'HIP', 'HSA', 'DTK', 'CUDA', 'NCCL',
  'CONDA', 'PYTHON', 'PIP', 'TORCH_', 'TRITON_', 'OMP_', 'MKL_', 'OPENBLAS_', 'CODEX_',
];
const CODEX_SECRET_RE = /(?:^|_)(?:API_KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|CREDENTIALS|PRIVATE_KEY|SECRET_KEY|ACCESS_KEY)(?:$|_)|^(?:AWS_|DEEPSEEK_|TENCENT_|ANTHROPIC_|GEMINI_|GOOGLE_API_|DSH_|GITHUB_|GITLAB_|NPM_TOKEN|HF_TOKEN|METAINFER_)/i;

export function buildCodexEnv(sourceEnv = process.env) {
  const out = {};
  for (const [key, value] of Object.entries(sourceEnv ?? {})) {
    if (typeof value !== 'string') continue;
    if (CODEX_AUTH_EXACT.has(key) || (key.startsWith('CODEX_') && !/^CODEX_.*(?:DSH|METAINFER)/i.test(key))) {
      out[key] = value;
      continue;
    }
    if (CODEX_SECRET_RE.test(key)) continue;
    if (CODEX_SAFE_EXACT.has(key) || CODEX_SAFE_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      out[key] = value;
    }
  }
  return out;
}

function resolveCodexSandboxMode({ sandboxMode, projectSandboxMode, project, needs }) {
  const explicit = typeof sandboxMode === 'string' ? sandboxMode.trim() : '';
  if (VALID_SANDBOX_MODES.has(explicit)) return explicit;
  const fromProject = typeof projectSandboxMode === 'string' && projectSandboxMode.trim()
    ? projectSandboxMode.trim()
    : (typeof project?.config?.workerSandboxMode === 'string' ? project.config.workerSandboxMode.trim() : '');
  if (VALID_SANDBOX_MODES.has(fromProject)) return fromProject;
  if (explicit === 'auto' || fromProject === 'auto') {
    const gpu = Number(needs?.gpu ?? 0);
    const machines = Number(needs?.machines ?? 0);
    return gpu > 0 || machines > 1 ? 'danger-full-access' : 'workspace-write';
  }
  return 'danger-full-access';
}

function parseReport(text) {
  if (typeof text !== 'string') return null;
  const candidates = [];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match;
  while ((match = fenced.exec(text)) !== null) candidates.push(match[1].trim());
  candidates.push(text.trim());
  for (const candidate of candidates.reverse()) {
    try {
      const value = JSON.parse(candidate);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch {
      continue; // Try another candidate; no valid report fails the attempt.
    }
  }
  return null;
}

function abortError(reason) {
  if (reason instanceof Error) return reason;
  const error = new Error(typeof reason === 'string' && reason ? reason : 'Codex execution aborted');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

/**
 * Run one Codex turn in a local worktree.
 * @param {object} options task, cwd, model, signal, event sink.
 * @returns {Promise<{threadId: string|null, finalResponse: string, report: object|null, usage: object|null}>}
 */
export async function runCodexExecution({
  cwd,
  prompt,
  outputSchema,
  model,
  reasoningEffort,
  codexPath,
  sandboxMode,
  projectSandboxMode,
  project,
  needs,
  env,
  signal,
  onEvent,
  threadId,
  codexClient,
}) {
  if (signal?.aborted) throw abortError(signal.reason);
  const codex = codexClient ?? new Codex({
    ...(codexPath ? { codexPathOverride: codexPath } : {}),
    env: buildCodexEnv(env ?? process.env),
  });
  const threadOptions = {
    workingDirectory: cwd,
    sandboxMode: resolveCodexSandboxMode({ sandboxMode, projectSandboxMode, project, needs }),
    approvalPolicy: 'never',
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { modelReasoningEffort: reasoningEffort } : {}),
  };
  const thread = threadId ? codex.resumeThread(threadId, threadOptions) : codex.startThread(threadOptions);
  const streamed = await thread.runStreamed(prompt, {
    ...(outputSchema ? { outputSchema } : {}),
    ...(signal ? { signal } : {}),
  });
  let finalResponse = '';
  let usage = null;
  let turnCompleted = false;
  for await (const event of streamed.events) {
    if (event?.usage) usage = event.usage;
    if (signal?.aborted) {
      const err = abortError(signal.reason);
      if (usage && !err.usage) err.usage = usage;
      throw err;
    }
    if (typeof onEvent === 'function') await onEvent(event);
    if (event?.type === 'item.completed' && event.item?.type === 'agent_message') {
      finalResponse = event.item.text || finalResponse;
    } else if (event?.type === 'turn.completed') {
      turnCompleted = true;
      usage = event.usage ?? usage;
    } else if (event?.type === 'turn.failed' || event?.type === 'error') {
      const err = new Error(event.error?.message || event.message || 'Codex turn failed');
      if (usage) err.usage = usage;
      throw err;
    }
  }
  if (signal?.aborted) {
    const err = abortError(signal.reason);
    if (usage && !err.usage) err.usage = usage;
    throw err;
  }
  if (!turnCompleted) {
    const err = new Error('Codex stream ended without turn.completed');
    if (usage) err.usage = usage;
    throw err;
  }
  return {
    threadId: thread.id ?? null,
    finalResponse,
    report: parseReport(finalResponse),
    usage,
  };
}
