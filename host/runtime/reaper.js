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

export function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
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
  } catch {
    return true;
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
  let entries;
  try {
    entries = await readdir('/proc');
  } catch {
    return [];
  }
  const prefix = worktreePath.endsWith(path.sep) ? worktreePath : worktreePath + path.sep;
  const found = [];
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    try {
      const cwd = await readlink(`/proc/${name}/cwd`);
      if (cwd === worktreePath || cwd.startsWith(prefix)) found.push(pid);
    } catch {
      // process vanished or /proc entry unreadable
    }
  }
  return found;
}

/** Terminate known PIDs with a cheap platform-appropriate sequence. */
export async function terminatePids(pids) {
  if (pids.length === 0) return;
  if (process.platform === 'win32') {
    for (const pid of pids) {
      try { process.kill(pid); } catch { /* already gone or access denied */ }
    }
    return;
  }
  for (const pid of pids) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
  }
  await sleep(400);
  for (const pid of pids) {
    if (!isAlive(pid)) continue;
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
}

export async function killSessionJobs(ctx, sessionId) {
  const jobs = ctx?.get?.('jobs');
  if (!jobs || typeof jobs.list !== 'function') return [];
  let list = [];
  try {
    list = jobs.list(sessionId) ?? [];
  } catch {
    return [];
  }
  const killed = [];
  for (const job of list) {
    const id = job?.id ?? job?.jobId;
    if (id === undefined || id === null) continue;
    try {
      jobs.kill(id, sessionId, 'node terminated');
      killed.push(String(id));
    } catch {
      // Job may have settled between list and kill.
    }
  }
  return killed;
}

export async function reapWorktree(worktreePath) {
  const reaper = reaperPlatform();
  const pids = await scanWorktreePids(worktreePath);
  await terminatePids(pids);
  if (pids.length > 0) {
    // SIGKILL is asynchronous. Poll briefly instead of declaring a leftover
    // that disappears a few seconds later (observed with a killed sglang
    // process tree in the cancel path).
    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (pids.every((pid) => !isAlive(pid))) break;
      await sleep(150);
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
  } catch {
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
  if (!ctx?.get?.('subprocess')) return { gpuFreed: true, leftover: [] };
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
  if (!holders) return { gpuFreed: true, leftover: [] };
  const remaining = holders.filter((pid) => pids.includes(pid));
  return {
    gpuFreed: remaining.length === 0,
    leftover: remaining.map((pid) => `pid ${pid} still holds GPU memory`),
  };
}

export async function cleanupNodeRuntime(ctx, node) {
  const killedJobs = await killSessionJobs(ctx, node.sessionId);
  const reaped = await reapWorktree(node.git?.worktreePath);
  const gpu = await checkGpu(ctx, reaped.killedPids);
  const leftover = [...reaped.leftover, ...gpu.leftover];
  return {
    at: Date.now(),
    killedJobs,
    killedPids: reaped.killedPids,
    gpuFreed: gpu.gpuFreed,
    verifiedClean: leftover.length === 0,
    leftover,
    reaper: reaped.reaper,
    reaperSupported: reaped.reaperSupported,
    reaperNote: reaped.reaperNote,
  };
}
