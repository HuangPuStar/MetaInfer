/**
 * Control-plane & GC tool surface lockdown.
 *
 * DSH child sessions inherit global host tools unless explicitly restricted via
 * `agent.ctx.tools.restrict` + `tools.guard` (same mechanism used by
 * `device-worker.js` and `sandbox-worker.js`).
 *
 * Important DSH `ToolsService.restrict()` contract:
 *   - `restrict({ allow })` ONLY masks inherited global/ancestor tools; it
 *     throws an unknown-global-tool error if `allow` names any tool absent from
 *     the inherited global registry (including scope-local preset tools).
 *   - Scope-local registrations (`structured_output` on all control roles, and
 *     `read`/`read_image`/`glob`/`grep` mounted by `preset-lab-gc`'s own
 *     read-only fs plugins) remain visible automatically under `{ allow: [] }`.
 */
import { reportFault } from '../observability/faults.js';

const GC_READ_TOOLS = Object.freeze([
  'read', 'read_file', 'read_image', 'glob', 'grep', 'list_dir', 'ls', 'search', 'find_files',
  'fs_read', 'fs_list', 'fs_search',
]);
const GC_READ_SET = new Set(GC_READ_TOOLS);
const INTAKE_ALLOWED_ACTIONS = new Set(['intake_read', 'intake_patch', 'intake_ready']);

/**
 * Global delegation / interactive-question tools forbidden inside autonomous
 * worker and merge presets (`lab-worker`, `lab-merge`). Workers must execute
 * directly without spawning unaccounted subagents or blocking on user prompts.
 */
export const WORKER_DENIED_TOOLS = Object.freeze([
  'subagent',
  'spawn_subagent',
  'fork_subagent',
  'list_subagent_models',
  'list_agents',
  'wait_agent',
  'send_message',
  'interrupt_agent',
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
  'ask_user_question',
]);
const WORKER_DENY_SET = new Set(WORKER_DENIED_TOOLS);

/**
 * Per-preset tool and step boundaries.
 *
 * - `output_only` presets (`lab-advisor`, `lab-expert`, `lab-scheduler`,
 *   `lab-branch`, `lab-lead`, `lab-chief`) receive their bounded snapshots in
 *   the activation prompt and must submit directly via `structured_output`.
 *   They inherit zero global tools (not even the large `metainfer_lab` schema)
 *   and are hard-capped at `maxSteps` via `agent/pre-step`.
 * - `gc_read` (`lab-gc`) strips all inherited global tools while retaining
 *   only its preset-scoped read-only filesystem tools, capped on both read
 *   tool calls and total steps.
 * - `worker_deny` (`lab-worker`, `lab-merge`) keeps normal coding/shell/lab
 *   tools while stripping and guarding against subagent-delegation, team-task,
 *   and interactive ask-user tools.
 */
export const CONTROL_ROLE_POLICIES = Object.freeze({
  'lab-advisor': Object.freeze({ kind: 'output_only', globalAllow: Object.freeze([]), maxReadCalls: 0, maxSteps: 4 }),
  'lab-expert': Object.freeze({ kind: 'output_only', globalAllow: Object.freeze([]), maxReadCalls: 0, maxSteps: 4 }),
  'lab-scheduler': Object.freeze({ kind: 'output_only', globalAllow: Object.freeze([]), maxReadCalls: 0, maxSteps: 4 }),
  'lab-branch': Object.freeze({ kind: 'output_only', globalAllow: Object.freeze([]), maxReadCalls: 0, maxSteps: 4 }),
  'lab-lead': Object.freeze({ kind: 'output_only', globalAllow: Object.freeze([]), maxReadCalls: 0, maxSteps: 4 }),
  'lab-chief': Object.freeze({ kind: 'output_only', globalAllow: Object.freeze([]), maxReadCalls: 0, maxSteps: 4 }),
  'lab-gc': Object.freeze({ kind: 'gc_read', globalAllow: Object.freeze([]), maxReadCalls: 4, maxSteps: 6 }),
  'lab-intake': Object.freeze({ kind: 'intake_only', globalAllow: Object.freeze(['metainfer_lab']), maxSteps: 8 }),
  'lab-worker': Object.freeze({ kind: 'worker_deny', deny: WORKER_DENIED_TOOLS }),
  'lab-merge': Object.freeze({ kind: 'worker_deny', deny: WORKER_DENIED_TOOLS }),
});

const BUILTIN_OUTPUT_TOOLS = new Set(['structured_output', 'run_code']);
const installedContexts = new WeakMap();

export function presetIdOfAgent(agent) {
  return agent?.session?.header?.meta?.agentPreset
    ?? agent?.session?.header?.agentPreset
    ?? agent?.ctx?.get?.('agentPresets')?.composedPreset?.(agent.ctx)
    ?? null;
}

function restrictGlobalTools(tools, desired) {
  if (!Array.isArray(desired) || desired.length === 0) {
    tools.restrict({ allow: [] });
    return;
  }
  let candidate = [...desired];
  if (typeof tools.get === 'function') {
    candidate = candidate.filter((name) => {
      try { return Boolean(tools.get(name)); } catch { return false; }
    });
  }
  try {
    tools.restrict({ allow: candidate });
  } catch (error) {
    if (candidate.length > 0 && /unknown global tool/i.test(String(error?.message ?? error))) {
      tools.restrict({ allow: [] });
      return;
    }
    throw error;
  }
}

function denyGlobalTools(tools, desired) {
  if (!Array.isArray(desired) || desired.length === 0) return;
  let candidate = [...desired];
  if (typeof tools.get === 'function') {
    candidate = candidate.filter((name) => {
      try { return Boolean(tools.get(name)); } catch { return false; }
    });
  }
  if (candidate.length === 0) return;
  try {
    tools.restrict({ deny: candidate });
  } catch (error) {
    if (!/unknown global tool/i.test(String(error?.message ?? error))) throw error;
    for (const name of candidate) {
      try {
        tools.restrict({ deny: [name] });
      } catch (singleError) {
        if (!/unknown global tool/i.test(String(singleError?.message ?? singleError))) throw singleError;
      }
    }
  }
}

function parseToolCallArgs(call) {
  const raw = call?.arguments ?? call?.args ?? call?.input ?? null;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      return {};
    }
  }
  return null;
}

export function applyControlRoleToolPolicy(agent) {
  const preset = presetIdOfAgent(agent);
  const policy = preset ? CONTROL_ROLE_POLICIES[preset] : null;
  if (!policy) return false;
  const tools = agent?.ctx?.tools;
  if (!tools || typeof tools.restrict !== 'function' || typeof tools.guard !== 'function') return false;

  let readCalls = 0;

  const install = () => {
    if (policy.kind === 'worker_deny') {
      denyGlobalTools(tools, policy.deny);
      tools.guard((call) => {
        const toolName = call?.name;
        if (WORKER_DENY_SET.has(toolName)) {
          return `Tool "${toolName}" is disabled for worker preset "${preset}". Execute this node directly without delegating to subagents or asking the user.`;
        }
        return undefined;
      });
      return;
    }

    if (policy.kind === 'intake_only') {
      restrictGlobalTools(tools, policy.globalAllow);
      tools.guard((call) => {
        const toolName = call?.name;
        if (toolName !== 'metainfer_lab') {
          return `Tool "${toolName}" is disabled during intake ("${preset}"). Use only metainfer_lab with actions intake_read, intake_patch, or intake_ready.`;
        }
        const parsedArgs = parseToolCallArgs(call);
        if (parsedArgs !== null) {
          const action = typeof parsedArgs.action === 'string' ? parsedArgs.action.trim() : '';
          if (!INTAKE_ALLOWED_ACTIONS.has(action)) {
            return `Action "${action || '(missing)'}" on metainfer_lab is not permitted during intake ("${preset}"). Use only intake_read, intake_patch, or intake_ready.`;
          }
        }
        return undefined;
      });
      if (typeof agent.ctx?.on === 'function' && Number.isInteger(policy.maxSteps) && policy.maxSteps > 0) {
        agent.ctx.on('agent/pre-step', async (payload, next) => {
          if (payload?.agent && payload.agent !== agent) return next();
          const step = Number(payload?.step ?? 0);
          if (step > policy.maxSteps) return { kind: 'reject' };
          return next();
        });
      }
      return;
    }

    restrictGlobalTools(tools, policy.globalAllow);
    tools.guard((call) => {
      const toolName = call?.name;
      if (BUILTIN_OUTPUT_TOOLS.has(toolName)) return undefined;

      if (policy.kind === 'gc_read') {
        if (!GC_READ_SET.has(toolName)) {
          return `Tool "${toolName}" is not permitted for read-only control preset "${preset}". Submit your answer directly through structured_output.`;
        }
      } else {
        return `Tool "${toolName}" is not permitted for read-only control preset "${preset}". Submit your answer directly through structured_output.`;
      }

      if (readCalls >= policy.maxReadCalls) {
        return `Read-only tool budget (${policy.maxReadCalls}) exhausted for "${preset}". Submit your final answer through structured_output now.`;
      }
      readCalls += 1;
      return undefined;
    });
    if (typeof agent.ctx?.on === 'function' && Number.isInteger(policy.maxSteps) && policy.maxSteps > 0) {
      agent.ctx.on('agent/pre-step', async (payload, next) => {
        if (payload?.agent && payload.agent !== agent) return next();
        const step = Number(payload?.step ?? 0);
        if (step > policy.maxSteps) return { kind: 'reject' };
        return next();
      });
    }
  };

  if (typeof agent.ctx?.effect === 'function') {
    agent.ctx.effect(() => { install(); });
  } else {
    install();
  }
  return true;
}

/**
 * Install the `agent/created` tool boundary once per Cordis context, using
 * reference counting so multiple subsystems sharing `ctx` (`index.js`,
 * `orchestrator.js`, `gc.js`) can dispose independently without tearing down
 * the listener while another consumer is still active.
 */
export function installControlRoleToolPolicy({ ctx }) {
  if (!ctx || typeof ctx.on !== 'function') return () => {};
  let entry = installedContexts.get(ctx);
  if (!entry) {
    const off = ctx.on('agent/created', ({ agent }) => {
      try {
        applyControlRoleToolPolicy(agent);
      } catch (fault) {
        reportFault('experts.role-tool-policy', fault);
      }
    });
    entry = { count: 0, off };
    installedContexts.set(ctx, entry);
  }
  entry.count += 1;
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    const live = installedContexts.get(ctx);
    if (live !== entry) return;
    live.count -= 1;
    if (live.count > 0) return;
    installedContexts.delete(ctx);
    try {
      if (typeof live.off === 'function') live.off();
    } catch (fault) {
      reportFault('experts.role-tool-policy:dispose', fault);
    }
  };
}
