/**
 * Deterministic process & accelerator cleanup for terminated/finished nodes.
 *
 * Keeps OS-level process reaping (/proc scan, SIGTERM/SIGKILL) and compute
 * device accounting (NVIDIA nvidia-smi, Hygon DCU hy-smi, AMD rocm-smi)
 * isolated from node state machine orchestration.
 */
import { readFile, readdir, readlink } from 'node:fs/promises';
import path from 'node:path';
import { sleep } from './activity.js';
import { resolveKillWaitMs } from './gpu-job-exec.js';
import { reportFault } from '../observability/faults.js';

export function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    reportFault('runtime.pid-probe', error);
    return true; // Permission or transport failure is not proof of exit.
  }
}

/**
 * A zombie still answers `kill(pid, 0)` but holds no CPU, memory, or GPU
 * context; reporting it as a leftover would turn a clean reap into a false
 * alarm. Missing /proc entry means the process is already gone.
 */
export async function isZombie(pid) {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    const stateIndex = stat.lastIndexOf(')') + 2;
    return stat.slice(stateIndex, stateIndex + 1) === 'Z';
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return true;
    reportFault('runtime.zombie-probe', error);
    return false;
  }
}

/**
 * Process-reaper platform fact. Linux uses /proc; macOS has no /proc and the
 * Windows process model exposes no stable per-process cwd API through Node, so
 * those platforms rely on DSH session-job cancellation (job objects on Windows)
 * plus this best-effort scan. Never pretend a reaper ran when it could not.
 */
export function reaperPlatform() {
  if (process.platform === 'linux') return { kind: 'proc', supported: true, note: null };
  if (process.platform === 'darwin') return { kind: 'best-effort', supported: false, note: 'macOS has no /proc; worktree-cwd process reaping is best-effort; DSH job cancellation remains the primary cleanup path.' };
  if (process.platform === 'win32') return { kind: 'unsupported', supported: false, note: 'Windows has no /proc cwd scan; the lab relies on DSH session-job cancellation (job objects) for process-tree cleanup. GPU verification still runs.' };
  return { kind: 'unsupported', supported: false, note: `Process-cwd reaping is unsupported on ${process.platform}; DSH job cancellation remains the primary cleanup path.` };
}

/**
 * @returns {Promise<number[]>} processes whose cwd is inside the worktree.
 * Linux only; other platforms return [] and report their reaper fact separately.
 */
export async function scanWorktreePids(worktreePath) {
  if (process.platform !== 'linux' || typeof worktreePath !== 'string' || !worktreePath) return [];
  const entries = await readdir('/proc'); // A failed scan must not mean an empty tree.
  const prefix = worktreePath.endsWith(path.sep) ? worktreePath : worktreePath + path.sep;
  const found = [];
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    try {
      const cwd = await readlink(`/proc/${name}/cwd`);
      if (cwd === worktreePath || cwd.startsWith(prefix)) found.push(pid);
    } catch (error) {
      // Other users' processes may be inaccessible. Never signal an unverified PID.
      if (!['ESRCH', 'ENOENT', 'EACCES', 'EPERM'].includes(error.code)) reportFault('runtime.pid-cwd', error);
    }
  }
  return found;
}

/** Terminate known PIDs with a cheap platform-appropriate sequence. */
export async function terminatePids(pids) {
  if (pids.length === 0) return;
  if (process.platform === 'win32') {
    for (const pid of pids) {
      try { process.kill(pid); } catch (error) { if (error.code !== 'ESRCH') reportFault('runtime.kill', error); }
    }
    return;
  }
  for (const pid of pids) {
    try { process.kill(pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') reportFault('runtime.kill', error); }
  }
  await sleep(400);
  for (const pid of pids) {
    if (!isAlive(pid)) continue;
    try { process.kill(pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') reportFault('runtime.kill', error); }
  }
}

export async function killSessionJobs(ctx, sessionId, { killWaitMs = resolveKillWaitMs(), pollMs = 100 } = {}) {
  const jobs = ctx?.get?.('jobs');
  if (!jobs || typeof jobs.list !== 'function') return [];
  // DSH also returns unowned jobs to a scoped list(). Never cancel them.
  if (!sessionId) throw new Error('Missing job owner');
  const owned = () => jobs.list(sessionId).filter(job => job.owner === sessionId && ['running', 'stopping'].includes(job.status));
  const killed = [];
  for (const job of owned()) {
    try {
      if (jobs.kill(job.id, sessionId, 'node terminated') === 'requested') killed.push(String(job.id));
    } catch (error) {
      reportFault('runtime.kill-job', error);
    }
  }
  // kill() only requests cancellation. A stopping GPU producer (e.g. KFD
  // VRAM teardown) can take several seconds before its process exits.
  const safePollMs = Math.max(10, Number(pollMs) || 100);
  const deadline = Date.now() + Math.max(0, killWaitMs);
  while (owned().length && Date.now() < deadline) {
    await sleep(Math.min(safePollMs, Math.max(1, deadline - Date.now())));
  }
  if (owned().length) throw new Error('DSH job cancellation not yet confirmed');
  return killed;
}

export async function reapWorktree(worktreePath, { killWaitMs = resolveKillWaitMs(), pollMs = 150 } = {}) {
  const reaper = reaperPlatform();
  const pids = await scanWorktreePids(worktreePath);
  await terminatePids(pids);
  if (pids.length > 0) {
    // SIGKILL is asynchronous; GPU/KFD teardown can take several seconds.
    // Poll until every PID has exited or become a zombie instead of declaring
    // a false leftover prematurely.
    const safePollMs = Math.max(15, Number(pollMs) || 150);
    const deadline = Date.now() + Math.max(0, killWaitMs);
    while (Date.now() < deadline) {
      let anyLive = false;
      for (const pid of pids) {
        if (isAlive(pid) && !(await isZombie(pid))) {
          anyLive = true;
          break;
        }
      }
      if (!anyLive) break;
      await sleep(Math.min(safePollMs, Math.max(1, deadline - Date.now())));
    }
  }
  const leftover = [];
  for (const pid of pids) {
    if (!isAlive(pid)) continue;
    if (await isZombie(pid)) continue;
    leftover.push(`pid ${pid} still alive`);
  }
  return {
    killedPids: pids,
    leftover,
    reaper: reaper.kind,
    reaperSupported: reaper.supported,
    reaperNote: reaper.note,
  };
}

async function runProbeCommand(ctx, argv, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`${argv[0]} timeout`)), timeoutMs);
  timer.unref?.();
  try {
    const handle = ctx.subprocess.spawn({
      argv,
      cwd: process.cwd(),
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: 64 * 1024 },
        stderr: { maxBytes: 16 * 1024 },
      },
      graceMs: 1000,
      signal: controller.signal,
    });
    const exit = await handle.done;
    const text = handle.collected.stdout?.readFrom(0).text ?? '';
    return { ok: exit?.exitCode === 0, text };
  } catch (error) {
    // Probing several vendor tools: absent executables are normal. The
    // absence of a successful probe is a hold, not evidence of cleanup.
    if (error?.code !== 'ENOENT') reportFault('runtime.gpu-probe', error);
    return { ok: false, text: '' };
  } finally {
    clearTimeout(timer);
  }
}

function parseNvidiaHolders(text) {
  return String(text ?? '')
    .split('\n')
    .map((line) => line.split(',')[0].trim())
    .filter((value) => /^\d+$/.test(value))
    .map(Number);
}

function parseSmiPidTable(text) {
  const pids = new Set();
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // hy-smi --showpids / rocm-smi --showpids formats:
    // "12345  python3  1  ..." or "PID 12345 ..." or table columns containing numeric PID
    const leading = /^(\d+)\s+/.exec(trimmed);
    if (leading) {
      pids.add(Number(leading[1]));
      continue;
    }
    const kv = /\bPID\b[^\d]{1,8}(\d+)\b/i.exec(trimmed);
    if (kv) pids.add(Number(kv[1]));
  }
  return [...pids];
}

/**
 * Best-effort GPU/DCU accounting: which of `pids` still own a compute context.
 * Supports NVIDIA (`nvidia-smi`), Hygon DCU (`hy-smi` / `/opt/hyhal/bin/hy-smi`),
 * and AMD ROCm (`rocm-smi`).
 */
export async function checkGpu(ctx, pids) {
  if (!Array.isArray(pids) || pids.length === 0) return { gpuFreed: true, leftover: [] };
  if (!ctx?.get?.('subprocess')) return { gpuFreed: null, leftover: ['GPU accounting unavailable'] };
  const nvidiaSmi = process.platform === 'win32' ? 'nvidia-smi.exe' : 'nvidia-smi';
  const nvidia = await runProbeCommand(ctx, [nvidiaSmi, '--query-compute-apps=pid,used_memory', '--format=csv,noheader']);
  let holders = null;
  if (nvidia.ok) {
    holders = parseNvidiaHolders(nvidia.text);
  } else if (process.platform === 'linux') {
    for (const bin of ['hy-smi', '/opt/hyhal/bin/hy-smi', 'rocm-smi', '/opt/rocm/bin/rocm-smi']) {
      const probe = await runProbeCommand(ctx, [bin, '--showpids']);
      if (probe.ok) {
        holders = parseSmiPidTable(probe.text);
        break;
      }
    }
  }
  if (!holders) return { gpuFreed: null, leftover: ['Unable to verify GPU process cleanup'] };
  const remaining = holders.filter((pid) => pids.includes(pid));
  return {
    gpuFreed: remaining.length === 0,
    leftover: remaining.map((pid) => `pid ${pid} still holds GPU memory`),
  };
}

export async function cleanupNodeRuntime(ctx, node, previous = null) {
  let killedJobs = [], jobsVerified = true;
  try { killedJobs = await killSessionJobs(ctx, node.sessionId); }
  catch (error) { jobsVerified = false; reportFault('runtime.job-cleanup', error); }
  const reaped = await reapWorktree(node.git?.worktreePath);
  const needsGpu = Number(node.resourcesHeld?.gpu ?? node.needs?.gpu ?? 0) > 0;
  // Recheck previous PIDs for GPU ownership only. Never signal a saved PID:
  // it may have been recycled, or no longer be in this managed worktree.
  const observed = [...new Set([...(previous?.killedPids ?? []), ...reaped.killedPids])];
  const gpu = !needsGpu ? { gpuFreed: true, leftover: [] }
    : !reaped.reaperSupported ? { gpuFreed: null, leftover: ['GPU process cleanup unsupported on this Host'] }
      : await checkGpu(ctx, observed);
  const leftover = [...reaped.leftover, ...gpu.leftover];
  if (!jobsVerified) leftover.push('DSH jobs not confirmed stopped');
  return {
    at: Date.now(),
    killedJobs,
    killedPids: observed,
    gpuFreed: gpu.gpuFreed,
    verifiedClean: leftover.length === 0,
    leftover,
    reaper: reaped.reaper,
    reaperSupported: reaped.reaperSupported,
    reaperNote: reaped.reaperNote,
  };
}
