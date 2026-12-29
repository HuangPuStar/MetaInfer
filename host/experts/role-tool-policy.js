/**
 * Control-plane & GC tool surface lockdown.
 *
 * DSH child sessions inherit global host tools unless explicitly restricted via
 * `agent.ctx.tools.restrict` + `tools.guard` (same mechanism used by
 * `device-worker.js` and `sandbox-worker.js`). Control roles (`lab-branch`,
 * `lab-lead`, `lab-chief`, `lab-scheduler`, `lab-advisor`, `lab-expert`) must
 * only emit structured output (plus bounded read-only DAG queries), and
 * `lab-gc` must stay strictly read-only with a bounded call budget so none of
 * them can spin multi-turn shell/file sessions.
 */
import { reportFault } from '../observability/faults.js';

const DAG_READ_TOOLS = Object.freeze(['dag_map', 'dag_walk', 'dag_get', 'dag_query', 'ledger_read']);
const GC_READ_TOOLS = Object.freeze([
  'read', 'read_file', 'read_image', 'glob', 'grep', 'list_dir', 'ls', 'search', 'find_files',
  'fs_read', 'fs_list', 'fs_search',
]);

export const CONTROL_ROLE_POLICIES = Object.freeze({
  'lab-advisor': Object.freeze({ allow: Object.freeze([]), maxReadCalls: 0 }),
  'lab-expert': Object.freeze({ allow: Object.freeze([]), maxReadCalls: 0 }),
  'lab-scheduler': Object.freeze({ allow: Object.freeze([]), maxReadCalls: 0 }),
  'lab-branch': Object.freeze({ allow: DAG_READ_TOOLS, maxReadCalls: 4 }),
  'lab-lead': Object.freeze({ allow: DAG_READ_TOOLS, maxReadCalls: 4 }),
  'lab-chief': Object.freeze({ allow: DAG_READ_TOOLS, maxReadCalls: 4 }),
  'lab-gc': Object.freeze({ allow: GC_READ_TOOLS, maxReadCalls: 6 }),
});

const BUILTIN_OUTPUT_TOOLS = new Set(['structured_output', 'run_code']);
const installedContexts = new WeakMap();

export function presetIdOfAgent(agent) {
  return agent?.session?.header?.meta?.agentPreset
    ?? agent?.session?.header?.agentPreset
    ?? null;
}

export function applyControlRoleToolPolicy(agent) {
  const preset = presetIdOfAgent(agent);
  const policy = preset ? CONTROL_ROLE_POLICIES[preset] : null;
  if (!policy) return false;
  const tools = agent?.ctx?.tools;
  if (!tools || typeof tools.restrict !== 'function' || typeof tools.guard !== 'function') return false;

  const restrictAllow = [...policy.allow];
  const guardAllowed = new Set([...restrictAllow, ...BUILTIN_OUTPUT_TOOLS]);
  let readCalls = 0;

  const install = () => {
    tools.restrict({ allow: restrictAllow });
    tools.guard((call) => {
      const toolName = call?.name;
      if (!guardAllowed.has(toolName)) {
        return `Tool "${toolName}" is not permitted for read-only control preset "${preset}". Submit your answer directly through structured_output.`;
      }
      if (!BUILTIN_OUTPUT_TOOLS.has(toolName)) {
        if (readCalls >= policy.maxReadCalls) {
          return `Read-only tool budget (${policy.maxReadCalls}) exhausted for "${preset}". Submit your final answer through structured_output now.`;
        }
        readCalls += 1;
      }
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
