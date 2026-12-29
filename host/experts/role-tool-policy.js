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

const DAG_READ_ACTIONS = Object.freeze(['dag_map', 'dag_walk', 'dag_get', 'dag_query', 'ledger_read']);
const DAG_READ_SET = new Set(DAG_READ_ACTIONS);
const GC_READ_TOOLS = Object.freeze([
  'read', 'read_file', 'read_image', 'glob', 'grep', 'list_dir', 'ls', 'search', 'find_files',
  'fs_read', 'fs_list', 'fs_search',
]);
const GC_READ_SET = new Set(GC_READ_TOOLS);

export const CONTROL_ROLE_POLICIES = Object.freeze({
  'lab-advisor': Object.freeze({ kind: 'output_only', globalAllow: Object.freeze([]), maxReadCalls: 0 }),
  'lab-expert': Object.freeze({ kind: 'output_only', globalAllow: Object.freeze([]), maxReadCalls: 0 }),
  'lab-scheduler': Object.freeze({ kind: 'output_only', globalAllow: Object.freeze([]), maxReadCalls: 0 }),
  'lab-branch': Object.freeze({ kind: 'dag_read', globalAllow: Object.freeze(['metainfer_lab']), maxReadCalls: 4 }),
  'lab-lead': Object.freeze({ kind: 'dag_read', globalAllow: Object.freeze(['metainfer_lab']), maxReadCalls: 4 }),
  'lab-chief': Object.freeze({ kind: 'dag_read', globalAllow: Object.freeze(['metainfer_lab']), maxReadCalls: 4 }),
  'lab-gc': Object.freeze({ kind: 'gc_read', globalAllow: Object.freeze([]), maxReadCalls: 6 }),
});

const BUILTIN_OUTPUT_TOOLS = new Set(['structured_output', 'run_code']);
const installedContexts = new WeakMap();

export function presetIdOfAgent(agent) {
  return agent?.session?.header?.meta?.agentPreset
    ?? agent?.session?.header?.agentPreset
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

export function applyControlRoleToolPolicy(agent) {
  const preset = presetIdOfAgent(agent);
  const policy = preset ? CONTROL_ROLE_POLICIES[preset] : null;
  if (!policy) return false;
  const tools = agent?.ctx?.tools;
  if (!tools || typeof tools.restrict !== 'function' || typeof tools.guard !== 'function') return false;

  let readCalls = 0;

  const install = () => {
    restrictGlobalTools(tools, policy.globalAllow);
    tools.guard((call) => {
      const toolName = call?.name;
      if (BUILTIN_OUTPUT_TOOLS.has(toolName)) return undefined;

      if (policy.kind === 'dag_read') {
        if (toolName === 'metainfer_lab') {
          const args = call?.args ?? call?.input ?? null;
          const action = args && typeof args === 'object' ? args.action : null;
          if (!DAG_READ_SET.has(action)) {
            return `Action "${action ?? ''}" on metainfer_lab is not permitted for read-only control preset "${preset}". Use only read-only DAG queries (${DAG_READ_ACTIONS.join(', ')}) or submit via structured_output.`;
          }
        } else if (!DAG_READ_SET.has(toolName)) {
          return `Tool "${toolName}" is not permitted for read-only control preset "${preset}". Submit your answer directly through structured_output.`;
        }
      } else if (policy.kind === 'gc_read') {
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
