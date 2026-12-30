/**
 * Command/environment safety checks and detached process-group runner for
 * on-demand `gpu_job` child executions.
 */
import { execFile, spawn } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { redactSensitiveText } from '../redaction.js';
import { closeScope as closeDshScope } from '../dispatch/device-worker.js';

const SYSTEMD_SCOPE_RE = /^metainfer-[a-zA-Z0-9_.:-]{1,128}\.scope$/;

export const DEFAULT_GPU_JOB_GRACE_MS = 400;
export const DEFAULT_GPU_JOB_KILL_WAIT_MS = 10_000;
export const DEFAULT_GPU_JOB_SETTLE_WAIT_MS = 15_000;
export const DEFAULT_SCOPE_CLOSE_TIMEOUT_MS = 15_000;
const MIN_KILL_WAIT_MS = 500;
const MAX_KILL_WAIT_MS = 120_000;

/**
 * Resolve the post-SIGKILL process-exit wait timeout (default 10s).
 * GPU/DCU drivers such as Hygon BW1000 KFD can take ~2.5s+ to tear down
 * device contexts and VRAM page tables after SIGKILL; operators may also tune
 * this via METAINFER_KILL_WAIT_MS or METAINFER_GPU_JOB_KILL_WAIT_MS.
 */
export function resolveKillWaitMs(overrideMs = null, env = process.env) {
  const candidates = [
    overrideMs,
    env?.METAINFER_GPU_JOB_KILL_WAIT_MS,
    env?.METAINFER_KILL_WAIT_MS,
  ];
  for (const raw of candidates) {
    if (raw === null || raw === undefined || raw === '') continue;
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.max(MIN_KILL_WAIT_MS, Math.min(MAX_KILL_WAIT_MS, Math.round(parsed)));
    }
  }
  return DEFAULT_GPU_JOB_KILL_WAIT_MS;
}

/**
 * Settlement wait budget for parent/cancel callers: always exceeds
 * `graceMs + killWaitMs` so KFD teardown + commit never race a shorter timer.
 */
export function settleWaitMsFor(killWaitMs = resolveKillWaitMs()) {
  const safeKill = Number.isFinite(Number(killWaitMs)) && Number(killWaitMs) > 0
    ? Number(killWaitMs)
    : DEFAULT_GPU_JOB_KILL_WAIT_MS;
  return Math.max(DEFAULT_GPU_JOB_SETTLE_WAIT_MS, Math.round(safeKill) + 5_000);
}

const HARDCODED_GPU_RE = /(?:^|[\s;&|(`])(?:export\s+)?(?:HIP_VISIBLE_DEVICES|CUDA_VISIBLE_DEVICES|ROCR_VISIBLE_DEVICES)\s*=\s*["']?[0-9][0-9,\s]*["']?(?=$|[\s;&|)`])/m;
const SAFE_FALLBACK_RE = /(?:HIP_VISIBLE_DEVICES|CUDA_VISIBLE_DEVICES|ROCR_VISIBLE_DEVICES)\s*=\s*["']?\$\{(?:HIP_VISIBLE_DEVICES|CUDA_VISIBLE_DEVICES|ROCR_VISIBLE_DEVICES):-?[^}]+\}["']?/;
const SCRUB_ENV_KEYS = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY']);
const SAFE_ENV_EXACT = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TMPDIR', 'TEMP', 'TMP', 'TERM', 'PWD',
  'LD_LIBRARY_PATH', 'LIBRARY_PATH', 'CPATH', 'C_INCLUDE_PATH', 'CPLUS_INCLUDE_PATH', 'PKG_CONFIG_PATH',
  'VIRTUAL_ENV', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
  // Build / compiler toolchain & GPU compilation targets (needed for HIP/CUDA/C++ extension builds)
  'CC', 'CXX', 'CPP', 'AR', 'LD', 'NM', 'RANLIB',
  'CFLAGS', 'CXXFLAGS', 'CPPFLAGS', 'LDFLAGS',
  'NVCC', 'HIPCC', 'MAX_JOBS', 'MAKEFLAGS', 'NINJA_STATUS',
  'USE_ROCM', 'USE_CUDA', 'PYTORCH_ROCM_ARCH', 'AMDGPU_TARGETS', 'GPU_TARGETS', 'HCC_AMDGPU_TARGET',
  'ROCM_PATH', 'HYHAL_PATH',
]);
const SAFE_ENV_PREFIXES = [
  'LC_', 'ROCM', 'HIP', 'HSA', 'DTK', 'CUDA', 'NCCL', 'CONDA', 'PYTHON', 'PIP',
  'HF_', 'TORCH_', 'TRITON_', 'OMP_', 'MKL_', 'OPENBLAS_', 'METAINFER_',
  'CMAKE_', 'NINJA_', 'AMD_', 'HCC_', 'HYHAL_', 'PYTORCH_', 'CCACHE_',
];
const SECRET_ENV_RE = /(?:^|_)(?:API_KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|CREDENTIALS|PRIVATE_KEY|SECRET_KEY|ACCESS_KEY)(?:$|_)|^(?:AWS_|OPENAI_|DEEPSEEK_|TENCENT_|ANTHROPIC_|GEMINI_|GOOGLE_API_|DSH_|GITHUB_|GITLAB_|NPM_TOKEN)/i;

/**
 * Detect raw hardcoded GPU visibility overrides (e.g. `HIP_VISIBLE_DEVICES=0`)
 * while allowing safe env-preserving fallbacks (`${HIP_VISIBLE_DEVICES:-0}`).
 */
export function detectHardcodedGpuVisibility(text) {
  const raw = String(text ?? '');
  if (!raw) return null;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (SAFE_FALLBACK_RE.test(trimmed)) continue;
    const m = HARDCODED_GPU_RE.exec(trimmed);
    if (m) return m[0].trim();
  }
  return null;
}

/** Also scan any local .sh script directly referenced in the command. */
export async function scanCommandAndScripts(worktreePath, command) {
  const direct = detectHardcodedGpuVisibility(command);
  if (direct) return { source: 'command', match: direct };
  if (!worktreePath) return null;
  const scriptRefs = [...String(command).matchAll(/(?:bash|sh|\.\/)[\s]*([A-Za-z0-9_./-]+\.sh)\b/g)];
  const checked = new Set();
  for (const m of scriptRefs) {
    const rel = m[1].replace(/^\.\//, '');
    if (checked.has(rel) || rel.includes('..') || path.isAbsolute(rel)) continue;
    checked.add(rel);
    try {
      const content = await readFile(path.join(worktreePath, rel), 'utf8');
      const hit = detectHardcodedGpuVisibility(content);
      if (hit) return { source: rel, match: hit };
    } catch { /* ignore unreadable/missing script; bash will report normally */ }
  }
  return null;
}

export async function readHostBootId() {
  if (process.platform !== 'linux') return null;
  try {
    const raw = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
    return raw || null;
  } catch {
    return null;
  }
}

function isDeadProcState(state) {
  return state === 'Z' || state === 'X' || state === 'x';
}

function parseProcStat(raw) {
  if (typeof raw !== 'string') return null;
  const closeIdx = raw.lastIndexOf(')');
  if (closeIdx < 0) return null;
  const fields = raw.slice(closeIdx + 2).trim().split(/\s+/);
  // After `(comm) `, index 0=state(3), 1=ppid(4), 2=pgrp(5), ..., 19=starttime(22)
  const state = fields[0] ?? null;
  const pgrp = Number(fields[2]);
  const startTime = fields[19] ?? null;
  if (!state || !startTime || !/^\d+$/.test(startTime)) return null;
  return {
    state,
    pgrp: Number.isInteger(pgrp) ? pgrp : null,
    startTime,
  };
}

export async function readProcStatInfo(pid) {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const parsed = parseProcStat(await readFile(`/proc/${pid}/stat`, 'utf8'));
    return parsed ? { pid, ...parsed } : null;
  } catch {
    return null;
  }
}

export async function captureProcessIdentity(pid, jobId, gpuNodeId = null) {
  if (!Number.isInteger(pid) || pid <= 0 || !jobId) return null;
  const [bootId, statInfo] = await Promise.all([readHostBootId(), readProcStatInfo(pid)]);
  if (!bootId || !statInfo?.startTime) return null;
  return {
    pid,
    pgid: pid,
    bootId,
    startTime: statInfo.startTime,
    jobId,
    ...(gpuNodeId ? { gpuNodeId } : {}),
  };
}

/**
 * Read-only crash-recovery verification of whether a persisted GPU job's
 * process tree has positively exited. NEVER sends signals or kills a PID.
 * Fails closed (`verifiedExited: false`) on missing identity, PID/starttime
 * match, matching `METAINFER_GPU_JOB_ID`, or unreadable procfs.
 */
export async function verifyPersistedGpuJobExited(identity) {
  if (!identity || typeof identity !== 'object') {
    return { verifiedExited: false, reason: 'missing_process_identity' };
  }
  const { pid, pgid, bootId, startTime, jobId } = identity;
  if (!Number.isInteger(pid) || pid <= 0 || typeof bootId !== 'string' || !bootId
    || typeof startTime !== 'string' || !startTime || typeof jobId !== 'string' || !jobId) {
    return { verifiedExited: false, reason: 'incomplete_process_identity' };
  }
  const currentBootId = await readHostBootId();
  if (!currentBootId) {
    return { verifiedExited: false, reason: 'boot_id_unavailable' };
  }
  if (currentBootId !== bootId) {
    return { verifiedExited: true, reason: 'host_rebooted' };
  }
  // Same boot: first check if the exact original leader `(pid, startTime)` is still alive
  const leaderStat = await readProcStatInfo(pid);
  if (leaderStat && leaderStat.startTime === startTime && !isDeadProcState(leaderStat.state)) {
    return { verifiedExited: false, reason: 'leader_still_alive' };
  }
  // Scan /proc read-only for any descendant carrying our unique jobId env marker
  // or unreadable process in the same pgrp / owned by our uid.
  let entries;
  try {
    entries = await readdir('/proc');
  } catch {
    return { verifiedExited: false, reason: 'proc_unavailable' };
  }
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  const needle = `METAINFER_GPU_JOB_ID=${jobId}`;
  const targetPgrp = Number.isInteger(pgid) && pgid > 0 ? pgid : pid;
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const p = Number(name);
    if (p === process.pid) continue;
    let pStat = null;
    try {
      const envBuf = await readFile(`/proc/${p}/environ`);
      if (envBuf.includes(needle)) {
        return { verifiedExited: false, reason: 'job_descendant_alive' };
      }
      continue;
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ESRCH') continue;
      // Unreadable environ: fail closed if same pgrp (and non-zombie) or same uid!
      pStat = await readProcStatInfo(p);
      if (pStat && pStat.pgrp === targetPgrp && !isDeadProcState(pStat.state)) {
        return { verifiedExited: false, reason: 'proc_environ_unreadable_same_pgrp' };
      }
      if (myUid !== null) {
        try {
          const st = await stat(`/proc/${p}`);
          if (st.uid === myUid) {
            return { verifiedExited: false, reason: 'proc_environ_unreadable_same_uid' };
          }
        } catch (stErr) {
          if (stErr?.code !== 'ENOENT' && stErr?.code !== 'ESRCH') {
            return { verifiedExited: false, reason: 'proc_stat_unreadable' };
          }
        }
      }
    }
  }
  return { verifiedExited: true, reason: 'verified_exited' };
}

function procEntryHasLiveThreadSync(pid, procRoot) {
  let tids;
  try {
    tids = readdirSync(`${procRoot}/${pid}/task`);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ESRCH') return false;
    // Fail closed if task dir exists but cannot be inspected.
    return true;
  }
  for (const tid of tids) {
    if (!/^\d+$/.test(tid)) continue;
    try {
      const parsed = parseProcStat(readFileSync(`${procRoot}/${pid}/task/${tid}/stat`, 'utf8'));
      if (!parsed || !isDeadProcState(parsed.state)) return true;
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ESRCH') continue;
      return true;
    }
  }
  return false;
}

/**
 * Determine whether any non-zombie process (or live thread) remains in process
 * group `-pid`.
 *
 * On Linux, `kill(-pid, 0)` still succeeds when only exited `Z` (zombie) or
 * `X` (dead) children await reaping by a parent; those hold no memory, file
 * descriptors, or GPU/KFD contexts and cannot be killed by SIGKILL. Inspecting
 * `/proc/<p>/stat` (and `/proc/<p>/task` when leader is `Z`) filters out pure
 * zombies while remaining fail-closed if `/proc` is unavailable or `EPERM`.
 */
export function processGroupAlive(
  pid,
  { platform = process.platform, procRoot = '/proc', killFn = (target, sig) => process.kill(target, sig) } = {},
) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    killFn(-pid, 0);
  } catch (err) {
    if (err?.code === 'EPERM') return true;
    return false;
  }
  if (platform !== 'linux') return true;
  let entries;
  try {
    entries = readdirSync(procRoot);
  } catch {
    return true; // Fail closed when /proc cannot be read.
  }
  let matchedAny = false;
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    let parsed;
    try {
      parsed = parseProcStat(readFileSync(`${procRoot}/${name}/stat`, 'utf8'));
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ESRCH') continue;
      return true; // Fail closed if an entry in /proc cannot be inspected.
    }
    if (!parsed || parsed.pgrp !== pid) continue;
    matchedAny = true;
    if (!isDeadProcState(parsed.state)) return true;
    if (procEntryHasLiveThreadSync(name, procRoot)) return true;
  }
  if (matchedAny) return false;
  // Re-probe if no /proc member matched (process group may have exited mid-scan).
  try {
    killFn(-pid, 0);
    return true; // Still signaled but invisible in /proc -> fail closed.
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export async function ensureProcessGroupDead(
  pid,
  {
    graceMs = DEFAULT_GPU_JOB_GRACE_MS,
    killWaitMs = resolveKillWaitMs(),
    pollMs = 25,
    isAliveFn = processGroupAlive,
    signalFn = (targetPid, sig) => process.kill(-targetPid, sig),
  } = {},
) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  if (!isAliveFn(pid)) return true;
  const safePollMs = Math.max(5, Number(pollMs) || 25);
  const graceDeadline = Date.now() + Math.max(0, graceMs);
  while (Date.now() < graceDeadline) {
    if (!isAliveFn(pid)) return true;
    await new Promise((r) => setTimeout(r, safePollMs));
  }
  if (!isAliveFn(pid)) return true;
  try { signalFn(pid, 'SIGKILL'); } catch { /* already gone */ }
  let lastKillAt = Date.now();
  const killDeadline = lastKillAt + Math.max(0, killWaitMs);
  while (Date.now() < killDeadline) {
    if (!isAliveFn(pid)) return true;
    const now = Date.now();
    if (now - lastKillAt >= 1_000) {
      try { signalFn(pid, 'SIGKILL'); } catch { /* already gone */ }
      lastKillAt = now;
    }
    await new Promise((r) => setTimeout(r, Math.min(safePollMs, Math.max(1, killDeadline - now))));
  }
  if (isAliveFn(pid)) {
    try { signalFn(pid, 'SIGKILL'); } catch { /* already gone */ }
    await new Promise((r) => setTimeout(r, safePollMs));
  }
  return !isAliveFn(pid);
}

export function isSafeChildEnvKey(key) {
  if (!key || SCRUB_ENV_KEYS.has(key) || SECRET_ENV_RE.test(key)) return false;
  if (SAFE_ENV_EXACT.has(key)) return true;
  return SAFE_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));
}

export function buildChildEnv(deviceCsv, jobId, nodeId, gpuNodeId = null, baseEnv = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    if (value !== undefined && isSafeChildEnvKey(key)) env[key] = value;
  }
  // Never set both HIP_VISIBLE_DEVICES and ROCR_VISIBLE_DEVICES to the same
  // physical ordinal: ROCm / Hygon DTK filters ROCR first (renumbering visible
  // devices to 0..k-1) and then applies HIP_VISIBLE_DEVICES a second time,
  // causing non-zero ordinals (e.g. card 5) to fail with hipErrorNoDevice.
  delete env.ROCR_VISIBLE_DEVICES;
  delete env.HYGON_VISIBLE_DEVICES;
  env.HIP_VISIBLE_DEVICES = deviceCsv;
  env.CUDA_VISIBLE_DEVICES = deviceCsv;
  env.METAINFER_ALLOCATED_GPUS = deviceCsv;
  env.METAINFER_GPU_JOB_ID = jobId;
  env.METAINFER_NODE_ID = nodeId;
  if (gpuNodeId) env.METAINFER_GPU_NODE_ID = gpuNodeId;
  return env;
}

export function pathWithin(rootPath, candidatePath) {
  const rel = path.relative(rootPath, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function scrubJobText(text, maxChars = 4000) {
  const raw = typeof text === 'string' ? text : '';
  if (!raw) return '';
  const scrubbed = redactSensitiveText(raw, { maxChars: 0 });
  return scrubbed.length > maxChars ? scrubbed.slice(-maxChars) : scrubbed;
}

export function scrubJobSummary(text, maxChars = 1000) {
  const raw = typeof text === 'string' ? text : '';
  if (!raw) return '';
  return redactSensitiveText(raw, { maxChars });
}

export function execSystemctl(args, timeoutMs = DEFAULT_SCOPE_CLOSE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    execFile(
      '/usr/bin/systemctl',
      ['--no-ask-password', ...args],
      { cwd: '/', timeout: timeoutMs, maxBuffer: 4096, encoding: 'utf8' },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : '',
          error: error ? (error.message || String(error)) : null,
        });
      },
    );
  });
}

/**
 * Read-only cold-recovery check for whether a cgroup `gpu_job` systemd scope is
 * positively inactive. NEVER runs `systemctl stop` or sends signals.
 */
export async function isSystemdScopeInactive(scope, { runSystemctl = execSystemctl } = {}) {
  if (typeof scope !== 'string' || !SYSTEMD_SCOPE_RE.test(scope)) {
    return { inactive: false, reason: 'invalid_scope_name' };
  }
  if (process.platform !== 'linux') {
    return { inactive: false, reason: 'non_linux_platform' };
  }
  const res = await runSystemctl(['show', '--property=ActiveState', '--value', scope], 5_000);
  if (!res?.ok) {
    return { inactive: false, reason: 'systemctl_show_failed' };
  }
  const state = String(res.stdout ?? '').trim();
  if (state === 'inactive') {
    return { inactive: true, state, reason: 'scope_inactive' };
  }
  return { inactive: false, state, reason: `scope_state_${state || 'unknown'}` };
}

/**
 * Stop (if still active) and positively verify that a cgroup `gpu_job` systemd
 * scope is completely `inactive` before releasing its physical GPU lease.
 */
export async function closeSystemdScope(scope, { subprocess = null, runSystemctl = execSystemctl, timeoutMs = DEFAULT_SCOPE_CLOSE_TIMEOUT_MS } = {}) {
  if (typeof scope !== 'string' || !SYSTEMD_SCOPE_RE.test(scope)) {
    return { closed: false, error: 'Invalid systemd scope identity.' };
  }
  if (subprocess && typeof subprocess.spawn === 'function') {
    try {
      await closeDshScope(subprocess, scope, { timeoutMs });
      return { closed: true, error: null };
    } catch (err) {
      return { closed: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
  if (process.platform !== 'linux') {
    return { closed: false, error: 'Systemd cgroup scope verification requires Linux.' };
  }
  const showProp = async (prop) => {
    const res = await runSystemctl(['show', `--property=${prop}`, '--value', scope], timeoutMs);
    if (!res?.ok) throw new Error(res?.error || `systemctl show ${prop} failed`);
    return String(res.stdout ?? '').trim();
  };
  try {
    if ((await showProp('ActiveState')) === 'inactive') return { closed: true, error: null };
    await runSystemctl(['stop', scope], timeoutMs);
    const state = await showProp('ActiveState');
    if (state === 'inactive') return { closed: true, error: null };
    if (state === 'failed') {
      const tasks = await showProp('TasksCurrent');
      if (tasks === '' || tasks === '0' || tasks === '[not set]') {
        await runSystemctl(['reset-failed', scope], timeoutMs);
        if ((await showProp('ActiveState')) === 'inactive') return { closed: true, error: null };
      }
    }
    return { closed: false, error: `Systemd cgroup scope ${scope} remained in state "${state || 'unknown'}"` };
  } catch (err) {
    return { closed: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Spawn one deterministic command inside a detached process group (or inside a
 * kernel cgroup `systemd-run --scope` when `argv` is provided) and enforce
 * strict timeout + SIGTERM/SIGKILL verification on exit.
 */
export function launchGpuSubprocess({
  command,
  cwd,
  env,
  argv = null,
  timeoutMs,
  maxCapture = 32_768,
  onSpawn = null,
  onActivity = null,
  onKillControl = null,
}) {
  let stdout = '';
  let stderr = '';
  let exitCode = null;
  let timedOut = false;
  let aborted = false;
  let leaseLost = false;
  let killTriggeredAt = 0;
  let childPid = null;
  let lastOutputTouchAt = 0;

  const done = new Promise((resolve) => {
    const useExplicitArgv = Array.isArray(argv) && argv.length > 0;
    const child = useExplicitArgv
      ? spawn(argv[0], argv.slice(1), {
          cwd,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      : spawn('bash', ['--noprofile', '--norc', '-c', command], {
          cwd,
          env,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
    childPid = child.pid ?? null;
    if (childPid && typeof onSpawn === 'function') {
      try { onSpawn(childPid); } catch { /* ignore */ }
    }
    const notifyOutputActivity = () => {
      const now = Date.now();
      if (now - lastOutputTouchAt < 15_000) return;
      lastOutputTouchAt = now;
      try { onActivity?.(); } catch { /* ignore */ }
    };
    const appendTail = (cur, chunk) => {
      notifyOutputActivity();
      const next = cur + chunk.toString('utf8');
      return next.length > maxCapture ? next.slice(-maxCapture) : next;
    };
    child.stdout?.on('data', (chunk) => { stdout = appendTail(stdout, chunk); });
    child.stderr?.on('data', (chunk) => { stderr = appendTail(stderr, chunk); });

    let killTimer = null;
    let forceTimer = null;
    let settled = false;
    const killGroup = (sig) => {
      try { if (child.pid) process.kill(-child.pid, sig); } catch { /* already gone */ }
      try { child.kill(sig); } catch { /* already gone */ }
    };
    const triggerKill = (reason) => {
      if (settled) return;
      if (reason === 'timeout') timedOut = true;
      else if (reason === 'lease_lost') leaseLost = true;
      else aborted = true;
      if (!killTriggeredAt) killTriggeredAt = Date.now();
      killGroup('SIGTERM');
      if (!forceTimer) {
        forceTimer = setTimeout(() => killGroup('SIGKILL'), 400);
        forceTimer.unref?.();
      }
    };
    if (typeof onKillControl === 'function') {
      onKillControl(triggerKill);
    }
    killTimer = setTimeout(() => triggerKill('timeout'), timeoutMs);
    killTimer.unref?.();

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      clearTimeout(forceTimer);
      exitCode = typeof code === 'number' ? code : (timedOut ? 124 : aborted ? 130 : 1);
      resolve({
        childPid,
        exitCode,
        stdout,
        stderr,
        timedOut,
        aborted,
        leaseLost,
        killTriggeredAt,
      });
    };
    child.on('error', (err) => {
      stderr = appendTail(stderr, Buffer.from(`\nspawn error: ${err.message}`));
      finish(1);
    });
    child.on('close', (code) => { finish(code); });
  });

  return { done };
}
