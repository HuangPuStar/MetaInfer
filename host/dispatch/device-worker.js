/** A scoped execution tool for an allowlisted DSH worker. Visibility variables
 * alone are not device isolation: create an empty /dev and bind selected nodes
 * only. Never fall back to the ordinary Host shell on setup failure. */
import { realpath } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { checkLeaseSelection } from './device-policy.js';
import { requireDeviceRunner } from './physical-devices.js';
import { containerCommand } from './local-container.js';
import { reportFault } from '../observability/faults.js';
export const DEVICE_PRESET = 'lab-device-worker';
const TOOL = 'metainfer_device_exec';
const allowed = new Set([TOOL, 'structured_output', 'run_code']);
function check(ok, message) { if (!ok) throw Object.assign(new Error(message), { code:'device_isolation_unavailable' }); }
export function deviceCommand(worktree, inventory, command, options = {}) {
  if (options.execution?.runner === 'container') {
    return containerCommand(worktree, inventory, command, options.execution, { name: options.name });
  }
  const argv = [requireDeviceRunner(), '--unshare-all', '--new-session', '--die-with-parent', '--cap-drop', 'ALL', '--clearenv',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/dev/shm', '--tmpfs', '/tmp', '--dir', '/run', '--dir', '/home',
    '--ro-bind','/usr','/usr','--ro-bind','/bin','/bin','--ro-bind','/lib','/lib','--ro-bind-try','/lib64','/lib64',
    '--ro-bind-try','/etc/ld.so.cache','/etc/ld.so.cache','--ro-bind-try','/opt/rocm','/opt/rocm',
    '--ro-bind-try','/opt/hyhal','/opt/hyhal','--ro-bind-try','/opt/dtk','/opt/dtk',
    '--bind',worktree,'/workspace','--chdir','/workspace','--setenv','HOME','/home','--setenv','LANG','C.UTF-8',
    '--setenv','PATH','/usr/local/bin:/usr/bin:/bin:/opt/rocm/bin:/opt/dtk/bin:/opt/hyhal/bin'];
  const kind = inventory[0]?.kind;
  const bind = file => argv.push('--dev-bind',file,file);
  if (inventory.length) {
    argv.push('--ro-bind','/sys','/sys');
    if (kind === 'dcu') { argv.push('--dir','/dev/dri'); bind('/dev/kfd'); }
    else if (kind === 'nvidia') { bind('/dev/nvidiactl'); bind('/dev/nvidia-uvm'); }
    else check(false,'Unsupported accelerator type.');
    for (const row of inventory) {
      check(row.kind === kind && Number.isSafeInteger(row.index) && row.index >= 0 && row.index <= 1023, 'Invalid card identity.');
      const name = kind === 'dcu' ? `/dev/dri/renderD${128 + row.index}` : `/dev/nvidia${row.index}`;
      check(name === row.file,'Device mapping changed.'); bind(name);
    }
  }
  // Do not double-filter by host ordinal: isolated runtimes may renumber to 0.
  return [...argv,'--','/bin/bash','--noprofile','--norc','-c',command];
}
export function createDeviceWorker({ctx, git, ledger, readOwner}) {
  const sessions = new Map();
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
    check(tools?.guard && tools.restrict && tools.register && !sessions.has(sid), 'Scoped device tools unavailable.');
    const controller = new AbortController();
    const state = { controller, active:null, failed:false };
    const current = () => {
      const next = readOwner(sid);
      check(!controller.signal.aborted && sessions.get(sid) === state && next?.node?.sessionId === sid && next.node.status === 'running'
        && next.node.id === node.id && next.project.id === project.id && next.node.currentAttempt === node.currentAttempt
        && next.node.lease?.leaseId === lease.leaseId && next.node.deadlineAt > Date.now()
        && ledger.verify(lease) && checkLeaseSelection(next.project.config,next.node,lease), 'No live physical-device owner.');
      return next;
    };
    async function execute(args, call) {
      check(call.agent === agent && typeof args.command === 'string' && args.command.trim() && !args.command.includes('\0'), 'Invalid device worker call.');
      const owner = current();
      const cwd = await git.verifyWorktree(owner.project,owner.node);
      check(cwd && cwd === await realpath(cwd) && cwd === node.git.worktreePath, 'Worktree identity changed.');
      const live = current();
      const timeout = Math.min(args.timeoutMs ?? 120000, live.node.deadlineAt - Date.now(), 600000);
      check(timeout > 0, 'Deadline elapsed.');
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeout), ...(call.signal ? [call.signal] : [])]);
      const execution = owner.node.execution ?? null;
      const containerName = execution?.runner === 'container'
        ? `metainfer-${owner.node.id}-${owner.node.currentAttempt ?? 0}-${randomUUID().slice(0, 8)}`
        : null;
      const handle = ctx.subprocess.spawn({argv:deviceCommand(cwd,ledger.inventoryFor(lease),args.command,{execution,name:containerName}),cwd,graceMs:1000,signal,
        stdio:{stdin:'ignore',stdout:{maxBytes:131072},stderr:{maxBytes:32768}}});
      let status;
      try { status = await handle.done; }
      catch (error) { state.failed = true; throw error; }
      const stdout = handle.collected.stdout?.readFrom(0), stderr = handle.collected.stderr?.readFrom(0);
      const truncated = !!(stdout?.lossy || stderr?.lossy || stdout?.truncated || stderr?.truncated);
      const result = { ok:status.exitCode === 0 && !truncated && !signal.aborted, exitCode:status.exitCode ?? null,
        truncated, stdout:stdout?.text ?? '', stderr:stderr?.text ?? '', physicalDevices:lease.physicalDevices };
      if (result.exitCode !== 0 && /bwrap:|docker:|podman:/.test(result.stderr)) reportFault('device.worker.launch',{code:'isolation_failed'},lease);
      return { result:JSON.stringify(result) };
    }
    sessions.set(sid,state);
    agent.ctx.effect(() => {
      tools.restrict({allow:[]});
      tools.guard(call => allowed.has(call.name) && call.agent === agent && !controller.signal.aborted ? undefined : 'Only device-restricted execution and the final report are available.');
      tools.register({ name:TOOL, description:'Run a command in the isolated /workspace (local container or bwrap). Only leased devices are exposed. Use for files as well. Check ok, exitCode and truncated.',
        parameters:{type:'object',properties:{command:{type:'string',minLength:1,maxLength:65536},timeoutMs:{type:'integer',minimum:1000,maximum:600000}},required:['command'],additionalProperties:false},
        output:{schema:{type:'object',properties:{result:{type:'string'}},required:['result'],additionalProperties:false},render:(_,value)=>[{type:'text',text:value.result}]},
        timeoutMs:610000,
        async execute(args,call) {
          check(!state.active && !state.failed, 'A device operation is active or unresolved.');
          const work = execute(args,call); state.active = work;
          try { return await work; }
          catch (error) { reportFault('device.worker.execute',error,lease); throw error; }
          finally { state.active = null; }
        },
      });
      const names = tools.schemas(agent).map(t=>t.name);
      check(names.includes(TOOL) && names.every(name => allowed.has(name)), 'Unexpected tool on device worker.');
      return () => { controller.abort(); if (!state.active && !state.failed) sessions.delete(sid); };
    });
  });
  async function drainDevice(sid) {
    const state = sessions.get(sid);
    if (!state) return {verifiedClean:true};
    state.controller.abort();
    if (state.active) {
      try { await state.active; } catch (error) { reportFault('device.worker.drain',error); }
    }
    check(!state.failed && !state.active,'Device subprocess exit could not be verified.');
    sessions.delete(sid);
    return {verifiedClean:true};
  }
  return { drainDevice, async dispose() { off(); await Promise.all([...sessions.keys()].map(drainDevice)); } };
}
