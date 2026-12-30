/** Run in the actual machine worktree, not a private root or container. A
 * transient process group limits GPU device access and owns child cleanup. */
import { realpath } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { checkLeaseSelection } from './device-policy.js';
import { requireDeviceRunner } from './physical-devices.js';
import { deviceProbe, checkProbe } from './device-preflight.js';
import { containerCommand, removeOwnedContainer } from './local-container.js';
import { reportFault } from '../observability/faults.js';
import { supportsOnDemandGpu } from '../execution.js';
export const DEVICE_PRESET = 'lab-device-worker';
const TOOL = 'metainfer_device_exec';
const allowed = new Set([TOOL, 'structured_output', 'run_code']);
const ALLOWED_EXTRA_ENV_KEYS = new Set([
  'METAINFER_GPU_JOB_ID',
  'METAINFER_NODE_ID',
  'METAINFER_GPU_NODE_ID',
  'METAINFER_ALLOCATED_GPUS',
]);
function check(ok, message) { if (!ok) throw Object.assign(new Error(message), { code:'device_isolation_unavailable' }); }
export function deviceScopePattern(id) {
  if (id === undefined) return 'metainfer-*.scope'; // legacy: require every worker scope to be gone
  check(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id), 'Invalid device scope identity.');
  return `metainfer-${id}-*.scope`;
}
const scopeName = id => deviceScopePattern(id).replace('*',randomUUID());
export function deviceCommand(worktree, inventory, command, options = {}) {
  // Keep the old explicitly isolated profile readable for legacy sessions.
  // Never downgrade an isolated profile to a native shell (or vice versa).
  if (options.execution?.runner === 'container' && options.mode == null) {
    return containerCommand(worktree, inventory, command, options.execution, {
      name: options.name,
      ...(options.owner ? { owner: options.owner } : {}),
    });
  }
  check(!options.execution?.runner && !options.execution?.sandboxProfile && ['local','cluster'].includes(options.mode ?? 'local'),
    'Local 和 Cluster 只允许在机器上直接执行，请检查项目执行模式。');
  const kind = inventory[0]?.kind;
  check(!inventory.length || kind === 'dcu' || kind === 'nvidia', 'Unsupported accelerator type.');
  const devices = kind === 'dcu' ? ['/dev/kfd'] : kind === 'nvidia' ? ['/dev/nvidiactl','/dev/nvidia-uvm'] : [];
  for (const row of inventory) {
    check(row.kind === kind && Boolean(row.hygon) === Boolean(inventory[0].hygon)
      && Number.isSafeInteger(row.index) && row.index >= 0 && row.index <= 1023, 'Invalid card identity.');
    const name = kind === 'dcu' ? `/dev/dri/renderD${128 + row.index}` : `/dev/nvidia${row.index}`;
    check(name === row.file && !devices.includes(name), 'Device mapping changed or duplicated.');
    devices.push(name);
  }
  // Only pass runtime paths, not DSH credentials or inherited device masks.
  // DTK enumerates allowed render nodes itself: another HIP/ROCR filter using
  // physical indices would mistakenly hide the selected (renumbered) GPU.
  const env = options.env ?? process.env;
  const ids = inventory.map(row => row.index).join(',');
  const paths = [env.PATH, '/usr/local/bin:/usr/bin:/bin:/opt/rocm/bin:/opt/dtk/bin:/opt/hyhal/bin'];
  const vars = { PATH:paths.filter(Boolean).join(':'), LANG:'C.UTF-8', METAINFER_PHYSICAL_DEVICES:ids };
  for (const key of [
    'HOME', 'VIRTUAL_ENV', 'CONDA_PREFIX', 'ROCM_PATH', 'HYHAL_PATH', 'LD_LIBRARY_PATH',
    'CC', 'CXX', 'CFLAGS', 'CXXFLAGS', 'CPPFLAGS', 'LDFLAGS', 'HIPCC', 'NVCC',
    'MAX_JOBS', 'PYTORCH_ROCM_ARCH', 'AMDGPU_TARGETS', 'GPU_TARGETS', 'HCC_AMDGPU_TARGET',
  ]) {
    if (env[key]) vars[key] = env[key];
  }
  if (inventory[0]?.hygon) {
    vars.ROCM_PATH ??= '/opt/dtk';
    vars.HYHAL_PATH ??= '/opt/hyhal';
    vars.LD_LIBRARY_PATH = [vars.LD_LIBRARY_PATH, `${vars.ROCM_PATH}/hip/lib`, `${vars.ROCM_PATH}/llvm/lib`,
      `${vars.ROCM_PATH}/lib`, `${vars.HYHAL_PATH}/lib`, `${vars.HYHAL_PATH}/lib64`, '/opt/rocm/lib'].filter(Boolean).join(':');
  }
  if (options.extraEnv && typeof options.extraEnv === 'object') {
    for (const [key, value] of Object.entries(options.extraEnv)) {
      if (!ALLOWED_EXTRA_ENV_KEYS.has(key)) continue;
      if (typeof value === 'string' && value.length > 0 && !value.includes('\0')) {
        vars[key] = value;
      }
    }
  }
  if (!inventory.length) Object.assign(vars, {CUDA_VISIBLE_DEVICES:'',HIP_VISIBLE_DEVICES:'',ROCR_VISIBLE_DEVICES:''});
  return [requireDeviceRunner(),'--scope','--quiet','--no-ask-password',`--unit=${options.scope ?? scopeName()}`,
    '--property=DevicePolicy=closed', ...devices.map(file => `--property=DeviceAllow=${file} rw`),
    '--','/usr/bin/env','-i',...Object.entries(vars).map(([key,value]) => `${key}=${value}`),
    '/bin/bash','--noprofile','--norc','-c',command];
}

// A shell can exit before its children. Query only the random unit created by
// this call, and never release its lease on a missing/ambiguous exit receipt.
export async function closeScope(subprocess, scope, { timeoutMs = 15_000 } = {}) {
  const safeTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Math.round(Number(timeoutMs)) : 15_000;
  const signal = AbortSignal.timeout(safeTimeout);
  // DSH validates cwd even for absolute executables. Cleanup must also work
  // after a worktree has disappeared or has become inaccessible.
  const run = args => subprocess.spawn({argv:['/usr/bin/systemctl','--no-ask-password',...args,scope],cwd:'/',signal,graceMs:500,
    stdio:{stdin:'ignore',stdout:{maxBytes:1024},stderr:{maxBytes:1024}}});
  async function showProp(prop) {
    const handle = run(['show', `--property=${prop}`, '--value']);
    const result = await handle.done, out = handle.collected.stdout?.readFrom(0);
    check(!signal.aborted && result.exitCode === 0 && out && !out.lossy && !out.truncated, 'Cannot verify native process group.');
    return out.text.trim();
  }
  async function inactive() {
    return (await showProp('ActiveState')) === 'inactive';
  }
  if (await inactive()) return;
  await run(['stop']).done;
  const state = await showProp('ActiveState');
  if (state === 'inactive') return;
  if (state === 'failed') {
    const tasks = await showProp('TasksCurrent');
    if (tasks === '' || tasks === '0' || tasks === '[not set]') {
      await run(['reset-failed']).done;
      check(await inactive(), 'Native device process group is still active.');
      return;
    }
  }
  check(false, 'Native device process group is still active.');
}
export function createDeviceWorker({ctx, git, ledger, readOwner}) {
  const sessions = new Map();
  async function removePending(state) {
    const pending = state.pending;
    if (!pending) return;
    pending.removing ??= pending.scope ? closeScope(ctx.subprocess, pending.scope)
      : removeOwnedContainer(ctx.subprocess, pending.runtime, pending.name);
    try {
      await pending.removing;
      state.pending = null;
      state.failed = false;
    } catch (error) {
      pending.removing = null;
      state.failed = true;
      reportFault('device.worker.cleanup', error);
      check(false,'无法确认设备进程已退出，保留设备租约。请检查运行机器上的进程组。');
    }
  }
  function openScope(node) {
    const sid = node.sessionId, lease = node.lease;
    check(sid && lease?.devicePolicy && !sessions.has(sid), 'No exclusive physical-device scope.');
    const controller = new AbortController();
    const state = { controller, active:null, failed:false };
    const current = () => {
      const next = readOwner(sid);
      check(!controller.signal.aborted && sessions.get(sid) === state && next?.node?.sessionId === sid && next.node.status === 'running'
        && next.node.id === node.id && next.project.id === node.projectId && next.node.currentAttempt === node.currentAttempt
        && next.node.lease?.leaseId === lease.leaseId && next.node.deadlineAt > Date.now()
        && ledger.verify(lease) && checkLeaseSelection(next.project.config,next.node,lease), 'No live physical-device owner.');
      return next;
    };
    async function execute(args, call) {
      check(typeof args.command === 'string' && args.command.trim() && !args.command.includes('\0'), 'Invalid device worker call.');
      const owner = current();
      const cwd = await git.verifyWorktree(owner.project,owner.node);
      check(cwd && cwd === await realpath(cwd) && cwd === node.git.worktreePath, 'Worktree identity changed.');
      const live = current();
      const timeout = Math.min(args.timeoutMs ?? 120000, live.node.deadlineAt - Date.now(), 600000);
      check(timeout > 0, 'Deadline elapsed.');
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeout), ...(call.signal ? [call.signal] : [])]);
      const execution = live.node.execution ?? null;
      const containerName = execution?.runner === 'container'
        ? `metainfer-${live.node.id}-${live.node.currentAttempt ?? 0}-${randomUUID()}`
        : null;
      const scope = containerName ? null : scopeName(lease.deviceScopeId);
      const containerOwner = containerName ? {
        projectId: live.project.id,
        nodeId: live.node.id,
        attempt: live.node.currentAttempt,
        sessionId: live.node.sessionId,
        leaseId: lease.leaseId,
      } : null;
      const argv = deviceCommand(cwd,ledger.inventoryFor(lease),args.command,
        {execution, mode:live.project.config.executionMode, name:containerName, owner:containerOwner, scope});
      signal.throwIfAborted();
      const handle = ctx.subprocess.spawn({argv,cwd,graceMs:1000,signal,
        stdio:{stdin:'ignore',stdout:{maxBytes:131072},stderr:{maxBytes:32768}}});
      let status;
      try { status = await handle.done; }
      catch (error) { state.failed = true; throw error; }
      finally {
        // Killing the Docker/Podman client does not necessarily stop the
        // daemon-side container. Do not let drain or a second call pass first.
        if (scope || signal.aborted || status?.exitCode == null || status.exitCode >= 125 || status.signal) {
          state.pending = scope ? {scope} : {runtime:argv[0], name:containerName};
          await removePending(state);
        }
      }
      const stdout = handle.collected.stdout?.readFrom(0), stderr = handle.collected.stderr?.readFrom(0);
      const truncated = !!(stdout?.lossy || stderr?.lossy || stdout?.truncated || stderr?.truncated);
      const result = { ok:status.exitCode === 0 && !truncated && !signal.aborted, exitCode:status.exitCode ?? null,
        truncated, stdout:stdout?.text ?? '', stderr:stderr?.text ?? '', physicalDevices:lease.physicalDevices };
      if (result.exitCode !== 0 && /systemd-run:|docker:|podman:/.test(result.stderr)) reportFault('device.worker.launch',{code:'isolation_failed'},lease);
      return {result, aborted:signal.aborted};
    }
    sessions.set(sid,state);
    return {state,controller,current,execute};
  }
  async function preflight(node, signal) {
    const inventory = ledger.inventoryFor(node.lease);
    const hygon = inventory.some(row => row.hygon);
    const modules = node.execution?.requiredPythonModules ?? [];
    if (!hygon && !modules.length) return;
    const {state,current,execute} = openScope(node);
    try {
      state.active = execute({command:deviceProbe(hygon,modules),timeoutMs:30000},{signal});
      const {result,aborted} = await state.active;
      current();
      checkProbe({...result,aborted},inventory,modules);
    } finally {
      state.active = null;
      if (!state.failed && sessions.get(node.sessionId) === state) sessions.delete(node.sessionId);
    }
  }
  const off = ctx.on('agent/created', async ({agent}) => {
    const preset = agent?.session?.header?.meta?.agentPreset ?? agent?.session?.header?.agentPreset;
    const sid = agent.id;
    const {node,project} = readOwner(sid) ?? {};
    if (preset !== DEVICE_PRESET && !node) return;
    check(preset === DEVICE_PRESET, 'A physical-device owner must use the restricted preset.');
    const lease = node?.lease;
    check(node?.sessionId === sid && node.status === 'running' && lease?.devicePolicy && ledger.verify(lease)
      && checkLeaseSelection(project.config,node,lease), 'No matching physical-device lease.');
    const tools = agent.ctx?.tools;
    check(tools?.guard && tools.restrict && tools.register, 'Scoped device tools unavailable.');
    const {state,controller,execute} = openScope(node);
    const onDemandEnabled = supportsOnDemandGpu(project?.config, node?.execution, node?.kind ?? 'experiment')
      && node?.cpuOnly !== true
      && (lease?.physicalDevices?.length ?? 0) === 0;
    const sessionAllowed = onDemandEnabled ? new Set([...allowed, 'metainfer_lab']) : allowed;
    agent.ctx.effect(() => {
      tools.restrict({ allow: onDemandEnabled ? ['metainfer_lab'] : [] });
      tools.guard(call => {
        if (!sessionAllowed.has(call.name) || call.agent !== agent || controller.signal.aborted) {
          return 'Only device-restricted execution and the final report are available.';
        }
        if (call.name === 'metainfer_lab') {
          const args = call.args ?? call.input ?? null;
          if (args && typeof args === 'object' && args.action !== 'gpu_job_run') {
            return 'Only gpu_job_run is permitted on an on-demand device worker.';
          }
        }
        return undefined;
      });
      tools.register({ name:TOOL, description:'Run directly in the node worktree using only the leased GPUs. Use this tool for files as well. Check ok, exitCode and truncated.',
        parameters:{type:'object',properties:{command:{type:'string',minLength:1,maxLength:65536},timeoutMs:{type:'integer',minimum:1000,maximum:600000}},required:['command'],additionalProperties:false},
        output:{schema:{type:'object',properties:{result:{type:'string'}},required:['result'],additionalProperties:false},render:(_,value)=>[{type:'text',text:value.result}]},
        timeoutMs:610000,
        async execute(args,call) {
          check(call.agent === agent && !state.active && !state.failed, 'Invalid, active or unresolved device operation.');
          const work = execute(args,call); state.active = work;
          try { return {result:JSON.stringify((await work).result)}; }
          catch (error) { reportFault('device.worker.execute',error,lease); throw error; }
          finally { state.active = null; }
        },
      });
      const names = tools.schemas(agent).map(t=>t.name);
      check(names.includes(TOOL) && names.every(name => sessionAllowed.has(name)), 'Unexpected tool on device worker.');
      return () => { controller.abort(); if (!state.active && !state.failed) sessions.delete(sid); };
    });
  });
  async function drainDevice(sid) {
    const state = sessions.get(sid);
    if (!state) return {verifiedClean:true};
    state.controller.abort();
    if (state.active) {
      try { await state.active; } catch (error) { reportFault('device.worker.drain',error); }
    } else if (state.pending) {
      await removePending(state);
    }
    check(!state.failed && !state.active && !state.pending,'Device subprocess exit could not be verified.');
    sessions.delete(sid);
    return {verifiedClean:true};
  }
  return { preflight, drainDevice, async dispose() { off(); await Promise.all([...sessions.keys()].map(drainDevice)); } };
}
