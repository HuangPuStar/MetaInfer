/**
 * Strictly confined stale `.git/*.lock` recovery and Git infrastructure fault
 * classification (Screenshot 3).
 *
 * Never touches corrupted object stores, refs, or read-only mounts. Only
 * unlinks a regular non-symlink `.lock` file strictly inside the real `.git`
 * directory when BOTH:
 *   1. its mtime is older than `staleMs` (default 2 minutes); AND
 *   2. no live `git` process currently references that repository/gitDir
 *      (fail-closed if process inspection is unavailable).
 */
import { lstat, readdir, readFile, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';

const SAFE_LOCK_BASENAMES = new Set([
  'index.lock',
  'shallow.lock',
  'packed-refs.lock',
  'HEAD.lock',
  'config.lock',
]);

const LOCK_ERROR_RE = /Unable to create '([^']+\.lock)': File exists/i;
const GIT_INFRA_ERROR_RE = /(read-only file system|stale file handle|input\/output error|corrupt loose object|object file .* is empty|bad object|invalid object|unable to read tree|not a git repository|cannot lock ref.*read-only|no space left on device)/i;

export function extractGitLockPath(stderr) {
  const match = LOCK_ERROR_RE.exec(String(stderr ?? ''));
  return match ? match[1] : null;
}

export function isGitInfraError(stderr) {
  return GIT_INFRA_ERROR_RE.test(String(stderr ?? ''));
}

function isStrictSubpath(parentReal, childReal) {
  const rel = path.relative(parentReal, childReal);
  return Boolean(rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Inspect Linux `/proc` to verify whether any live `git` process is currently
 * executing against `targetPaths` (via cwd or cmdline). Fails closed (`true`)
 * on non-Linux or unreadable `/proc`.
 */
export async function defaultHasLiveGitProcess(targetPaths) {
  if (process.platform !== 'linux') return true;
  const needles = [...new Set((targetPaths ?? []).filter((p) => typeof p === 'string' && p.length > 0))];
  if (needles.length === 0) return true;
  let pids;
  try {
    pids = await readdir('/proc');
  } catch {
    return true;
  }
  for (const name of pids) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const raw = await readFile(`/proc/${name}/cmdline`);
      if (!raw || raw.length === 0) continue;
      const parts = raw.toString('utf8').split('\0').filter(Boolean);
      if (parts.length === 0) continue;
      const exeBase = path.basename(parts[0]).toLowerCase();
      if (exeBase !== 'git' && exeBase !== 'git-receive-pack' && exeBase !== 'git-upload-pack') continue;
      const joined = parts.join(' ');
      if (needles.some((needle) => joined.includes(needle))) return true;
      try {
        const cwd = await realpath(`/proc/${name}/cwd`);
        if (needles.some((needle) => cwd === needle || isStrictSubpath(needle, cwd))) return true;
      } catch { /* process exited or inaccessible cwd */ }
    } catch { /* process exited */ }
  }
  return false;
}

/**
 * Resolve `.git` real directory for a repo or linked worktree (`gitdir: ...`).
 */
export async function resolveGitDir(repoOrWorktreePath) {
  if (!repoOrWorktreePath) return null;
  const dotGit = path.join(repoOrWorktreePath, '.git');
  try {
    const info = await lstat(dotGit);
    if (info.isSymbolicLink()) return null;
    if (info.isDirectory()) return await realpath(dotGit);
    if (info.isFile()) {
      const text = await readFile(dotGit, 'utf8');
      const match = /^gitdir:\s*(.+)$/m.exec(text);
      if (!match) return null;
      const target = path.resolve(repoOrWorktreePath, match[1].trim());
      return await realpath(target);
    }
    return null;
  } catch {
    return null;
  }
}

export async function reclaimStaleGitLock({
  lockPath,
  repoOrWorktreePath,
  staleMs = 120_000,
  now = Date.now(),
  hasLiveGitProcess = defaultHasLiveGitProcess,
} = {}) {
  if (typeof lockPath !== 'string' || !lockPath.endsWith('.lock') || !repoOrWorktreePath) {
    return { reclaimed: false, reason: 'invalid_args' };
  }
  const baseName = path.basename(lockPath);
  if (!SAFE_LOCK_BASENAMES.has(baseName)) {
    return { reclaimed: false, reason: 'unsafe_lock_name' };
  }
  const gitDir = await resolveGitDir(repoOrWorktreePath);
  if (!gitDir) return { reclaimed: false, reason: 'git_dir_unresolvable' };

  // Also allow parent common `.git` dir when `repoOrWorktreePath` is a linked worktree.
  const allowedDirs = [gitDir];
  try {
    const commonDirRaw = await readFile(path.join(gitDir, 'commondir'), 'utf8');
    const commonDir = await realpath(path.resolve(gitDir, commonDirRaw.trim()));
    if (commonDir && !allowedDirs.includes(commonDir)) allowedDirs.push(commonDir);
  } catch { /* regular repo without commondir */ }

  const resolvedLockPath = path.isAbsolute(lockPath)
    ? lockPath
    : path.resolve(repoOrWorktreePath, lockPath);

  let linfo;
  try {
    linfo = await lstat(resolvedLockPath);
  } catch {
    return { reclaimed: false, reason: 'missing' };
  }
  if (linfo.isSymbolicLink() || !linfo.isFile()) {
    return { reclaimed: false, reason: 'not_regular_file' };
  }
  let lockReal;
  try {
    lockReal = await realpath(resolvedLockPath);
  } catch {
    return { reclaimed: false, reason: 'unresolvable_lock' };
  }
  if (!allowedDirs.some((dir) => isStrictSubpath(dir, lockReal))) {
    return { reclaimed: false, reason: 'outside_git_dir' };
  }
  const ageMs = now - linfo.mtimeMs;
  if (!Number.isFinite(ageMs) || ageMs < staleMs) {
    return { reclaimed: false, reason: 'lock_not_stale', ageMs };
  }
  let repoReal = null;
  try { repoReal = await realpath(repoOrWorktreePath); } catch { /* ignore */ }
  const live = await hasLiveGitProcess([...allowedDirs, ...(repoReal ? [repoReal] : [])]);
  if (live) {
    return { reclaimed: false, reason: 'live_git_process' };
  }
  try {
    await unlink(lockReal);
    return { reclaimed: true, lockPath: lockReal, ageMs };
  } catch (error) {
    return { reclaimed: false, reason: error?.code ?? 'unlink_failed' };
  }
}
