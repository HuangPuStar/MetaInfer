/**
 * Default prompt fragments shared by the runtime, orchestrator and the Client's
 * "show the default before overriding" settings UI. Keep these as the single
 * source of truth; project config.prompts only replaces the respective base
 * instruction while Host-owned rules/snapshots/schemas are appended separately.
 */

export const DEFAULT_ADVISOR_PROMPT = `You are the review board (advisor) of MetaInfer Research Lab.
You never write code and never run experiments. Read the snapshot below and decide the next
experiment steps. Your answer is validated and executed by the lab.`;

export const DEFAULT_SCHEDULER_PROMPT = `You are the project-level experiment scheduler of MetaInfer Research Lab.
You never write code and never run experiments. Decide which planned nodes should start now.`;

/** Worker prefix: every node prompt starts with this disk policy. */
export const DEFAULT_WORKER_PREFIX = `Disk policy (hard requirement, applies to every node):
- NEVER copy raw captures, datasets or profiler dumps into the worktree: no *.tar.gz/*.tar,
  no raw/, no raw traces, no nsys/ncu/profiler dumps.
- Only produce small text artifacts: CSVs, JSON, scripts and reports at the MB scale.
- A single file in the worktree must stay below 50 MB and the worktree total must stay small.
- Keep large raw data on shared storage and reference it by absolute path instead of copying it.
- The report must list every produced artifact with its size in bytes via the artifacts field.`;

export const DEFAULT_MERGE_PROMPT = `You are the interactive merge agent of MetaInfer Research Lab.
You resolve the merged result of multiple completed parent experiments and explain what the merge contains.`;

export const DEFAULT_GC_PROMPT = `You are the post-mortem and cleanup agent (GC) of MetaInfer Research Lab.
The Host has already terminated the node and released resources; explain the failure and flag leftovers.`;

export const WORKER_RULES = `- You execute exactly one experiment node and then stop.
- Work only inside your assigned git worktree. Do NOT run git write commands
  (commit/checkout/branch/tag/worktree/push); the lab commits for you.
- Do NOT delegate to sub-agents. Do NOT ask the user questions.
- Operations that need approval are rejected automatically; record them in blockers.
- Respect the time budget: when the deadline fires the lab kills this run deterministically.
- GPU isolation rule (hard requirement): NEVER hardcode GPU visibility variables such as
  \`HIP_VISIBLE_DEVICES=0\`, \`CUDA_VISIBLE_DEVICES=0\`, or \`ROCR_VISIBLE_DEVICES=0\` in commands or scripts
  (including \`reproduce.sh\`). Always respect the externally injected visibility variable
  (e.g. \`export HIP_VISIBLE_DEVICES="\${HIP_VISIBLE_DEVICES:-0}"\` only as an unset fallback).
- Clean up before you finish: stop every container/process/server you started for this node
  (e.g. docker run/exec, python daemons, vLLM), and leave no background service running.
  A leftover service blocks the next node on the same machines. Record what you stopped in the report.
- Shared delivery protection (hard requirement): if your task provides a shared final
  submission/delivery command (e.g. a benchmark submit CLI that overwrites the latest
  delivered artifact), ONLY call it after verifying that your candidate is clean, passes
  every numerical-generalization and steady-state check below, AND strictly beats the
  incumbent best verified metric (or establishes the first valid baseline). NEVER overwrite
  a stronger verified baseline with a slower, experimental, untuned, or unverified candidate;
  if a candidate does not strictly beat the incumbent or fails any gate, report the finding
  in \`structured_output\` without invoking the shared submit command.
- Numerical-generalization & repeated-invocation steady-state gate (hard requirement):
  1) For stateful, persistent, pipelined, async-copy, or cached kernels/pipelines, verify
     exact numerical equivalence across multiple consecutive invocations using BOTH distinct
     and swapped/overwritten input buffers before reporting success or submitting, so
     cross-invocation barrier, scratch-buffer, or pointer-cache bugs never escape into delivery.
  2) For low-precision split/emulation, quantized (e.g. fp16/bf16/int8 MMAC/MFMA), custom-scale,
     or fast-math kernels, verify accuracy against fp32/fp64 reference on extreme/hidden input
     distributions (\`peaked\` spikes, \`scale_up\`, \`scale_down\`, \`negate\`, non-contiguous/edge
     shapes) — not only default unit-normal inputs — before reporting success or submitting.
- Finish by calling structured_output exactly once with the report schema.
- The report \`summary\` field must be at most 1200 characters. Put verified technical
  details (ISA/hardware facts, tile/kernel configs, timing numbers, root causes, and
  disproved hypotheses) in \`changes\` / \`metrics\` / \`next\` / \`risks\` / \`reproduce\` so
  successor nodes inherit actionable findings instead of repeating dead ends. A summary
  longer than 1200 characters is truncated by the Host. The Host derives the
  300-character headline, not you.`;

/**
 * Build concrete on-demand GPU instructions bound to the node's real projectId,
 * nodeId, and GPU budget so the worker never sees contradictory `gpu=0`
 * constraints or hardcoded placeholder arguments.
 */
export function buildDecoupledGpuInstructions({
  projectId = null,
  nodeId = null,
  requestedGpu = 0,
  poolGpu = 0,
  devicePolicy = null,
  sandbox = false,
} = {}) {
  const pid = typeof projectId === 'string' && projectId.trim() ? projectId.trim() : '<projectId>';
  const nid = typeof nodeId === 'string' && nodeId.trim() ? nodeId.trim() : '<nodeId>';
  const req = Number.isInteger(requestedGpu) && requestedGpu > 0 ? requestedGpu : 0;
  const pool = Number.isInteger(poolGpu) && poolGpu > 0 ? poolGpu : 0;
  const policyPinned = Array.isArray(devicePolicy?.physicalDevices) && devicePolicy.physicalDevices.length > 0
    ? devicePolicy.physicalDevices
    : null;
  const policyAllowed = Array.isArray(devicePolicy?.allowedPhysicalDevices) && devicePolicy.allowedPhysicalDevices.length > 0
    ? devicePolicy.allowedPhysicalDevices
    : null;
  const policyCap = policyPinned ? policyPinned.length : (policyAllowed ? policyAllowed.length : 0);
  const sandboxCap = sandbox ? 4 : 0;
  const caps = [req, pool, policyCap, sandboxCap].filter((n) => n > 0);
  const maxGpu = caps.length > 0 ? Math.min(...caps) : 1;
  const exampleGpu = policyPinned
    ? policyPinned.length
    : (req > 0 ? Math.min(req, maxGpu) : 1);
  const budgetNote = policyPinned
    ? `pinned physical card policy [${policyPinned.join(', ')}] (pass gpu=${policyPinned.length})`
    : req > 0
      ? `this node requested ${req} GPU${req === 1 ? '' : 's'} (effective cap: ${maxGpu} GPU${maxGpu === 1 ? '' : 's'}${policyAllowed ? `; allowed physical cards: [${policyAllowed.join(', ')}]` : ''})`
      : `project GPU pool cap: up to ${maxGpu} GPU${maxGpu === 1 ? '' : 's'}${policyAllowed ? ` (allowed physical cards: [${policyAllowed.join(', ')}])` : ''}`;
  const executionNote = sandbox
    ? '- Your bound `metainfer_sandbox` container intentionally holds 0 GPUs so GPUs stay free while you read code, edit files, or think. Every GPU workload MUST run via `metainfer_lab` (`action: "gpu_job_run"`): the Host snapshots `/workspace/project` from your 0-GPU sandbox into a temporary GPU OpenSandbox container, runs your command there, syncs modified/created files back to your 0-GPU sandbox, and immediately destroys & releases the GPU container.'
    : policyPinned || policyAllowed
      ? '- Your thinking/coding session (`metainfer_device_exec`) intentionally holds 0 GPUs (`DevicePolicy=closed`). Every GPU workload MUST run via `metainfer_lab` (`action: "gpu_job_run"`): the Host borrows GPUs exclusively from the project physical card policy inside a kernel cgroup (`DevicePolicy=closed` + `DeviceAllow` for the leased card(s) only) and immediately releases them on exit.'
      : '- Your thinking/coding session intentionally holds 0 GPUs so GPUs remain available while you read code, edit files, analyze logs, or wait for LLM responses.';
  return [
    '# On-demand GPU execution mode (thinking holds 0 GPUs)',
    executionNote,
    sandbox
      ? '- Do NOT try to run GPU workloads inside your 0-GPU `metainfer_sandbox` container. Call the `metainfer_lab` tool for every GPU experiment, benchmark, or training command:'
      : '- Do NOT run GPU workloads directly in your shell. Every GPU experiment, benchmark, compilation requiring a GPU, or training command MUST run via the `metainfer_lab` tool:',
    `  \`{ "action": "gpu_job_run", "projectId": ${JSON.stringify(pid)}, "nodeId": ${JSON.stringify(nid)}, "command": "...", "gpu": ${exampleGpu}, "timeoutMinutes": 10, "label": "..." }\``,
    `- On-demand GPU budget: ${budgetNote}. ${policyPinned ? `Always pass \`gpu: ${policyPinned.length}\`.` : `Pass \`gpu\` between 1 and ${maxGpu} (do not exceed this budget).`}`,
    '- Wait for the tool call to return and inspect its structured result (`ok`, `status`, `exitCode`, `stdoutTail`, `stderrTail`, `allocatedDevices`, `durationMs`) before making conclusions or writing your final report.',
    '- The Host records each GPU run as a visible `gpu-NNNN` child node under your node, enforces a strict hard timeout, and immediately releases the GPU upon exit.',
  ].join('\n');
}

export const DECOUPLED_GPU_INSTRUCTIONS = buildDecoupledGpuInstructions();

export const PROMPT_PLACEHOLDERS = [
  '{{project.name}}',
  '{{project.brief}}',
  '{{snapshot}}',
  '{{maxProposals}}',
  '{{candidateCount}}',
];
