/**
 * Official Codex SDK driver.
 *
 * The SDK wraps the local `codex` CLI and exposes streamed thread/turn/item
 * events, structured output, usage, and resumable thread ids.
 */
import { Codex } from '@openai/codex-sdk';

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
  signal,
  onEvent,
  threadId,
  codexClient,
}) {
  if (signal?.aborted) throw abortError(signal.reason);
  const codex = codexClient ?? new Codex(codexPath ? { codexPathOverride: codexPath } : undefined);
  const threadOptions = {
    workingDirectory: cwd,
    sandboxMode: typeof sandboxMode === 'string' && sandboxMode.trim() ? sandboxMode.trim() : 'danger-full-access',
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
    if (signal?.aborted) throw abortError(signal.reason);
    if (typeof onEvent === 'function') await onEvent(event);
    if (event?.type === 'item.completed' && event.item?.type === 'agent_message') {
      finalResponse = event.item.text || finalResponse;
    } else if (event?.type === 'turn.completed') {
      turnCompleted = true;
      usage = event.usage ?? usage;
    } else if (event?.type === 'turn.failed' || event?.type === 'error') {
      throw new Error(event.error?.message || event.message || 'Codex turn failed');
    }
  }
  if (signal?.aborted) throw abortError(signal.reason);
  if (!turnCompleted) {
    throw new Error('Codex stream ended without turn.completed');
  }
  return {
    threadId: thread.id ?? null,
    finalResponse,
    report: parseReport(finalResponse),
    usage,
  };
}
