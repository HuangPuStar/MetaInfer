/**
 * Server-side authorization and path-confinement helpers for destructive
 * worktree disk cleanup (`disk_prune`).
 */
import { lstat, readdir, realpath, rm, statfs } from 'node:fs/promises';
import path from 'node:path';
import { LabError } from '../git-engine.js';

/** Non-JSON Symbol used to pass server-resolved tool execution context into `diskPrune`. */
export const DISK_PRUNE_EXEC = Symbol('metainfer.diskPrune.exec');

/**
 * Enforce that non-dry-run `disk_prune` carries explicit confirmation AND,
 * whenever invoked through an agent tool execution, resolves to an
 * authenticated human operator (never trusting a model-supplied boolean).
 */
export function assertDiskPruneAuthorized({ input, hasExec, actor }) {
  if (input?.dryRun === true) return;
  if (input?.humanConfirmed !== true) {
    throw new LabError(
      'human_confirmation_required',
      'disk_prune moves files out of worktrees; pass humanConfirmed:true (or dryRun:true to preview)',
      403,
    );
  }
  if (hasExec && actor?.kind !== 'human') {
    throw new LabError(
      'human_confirmation_required',
      'disk_prune requires an authenticated human operator; model-supplied humanConfirmed cannot authorize moving files',
      403,
    );
  }
}

function isStrictSubpath(parentReal, childPath) {
  const rel = path.relative(parentReal, childPath);
  return Boolean(rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Verify a candidate duplicate file resides strictly inside the project's
 * real worktree root and is a regular non-symlink file before moving it.
 */
export async function verifySafePruneSource({ worktreeRoot, candidatePath }) {
  if (!worktreeRoot || !candidatePath) {
    return { ok: false, error: 'missing worktree root or source path' };
  }
  let rootReal;
  try {
    rootReal = await realpath(worktreeRoot);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  let linfo;
  try {
    linfo = await lstat(candidatePath);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (linfo.isSymbolicLink() || !linfo.isFile()) {
    return { ok: false, error: 'refusing to move symlink or non-regular file' };
  }
  let sourceReal;
  try {
    sourceReal = await realpath(candidatePath);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (!isStrictSubpath(rootReal, sourceReal)) {
    return { ok: false, error: 'source path escapes managed worktree root' };
  }
  return { ok: true, sourceReal };
}

/**
 * Strictly regenerable cache directories eligible for automatic Host-only
 * slimming inside settled, non-best terminal worktrees when disk headroom drops
 * below threshold. Source files, `.git`, reports, and checkpoints are never touched.
 */
export const SAFE_TERMINAL_CACHE_DIRS = Object.freeze([
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  'torch_extensions',
  '.triton',
  '.tilelang_cache',
]);

async function dirSizeBytes(dirPath, depth = 0) {
  if (depth > 8) return 0;
  let total = 0;
  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      total += await dirSizeBytes(full, depth + 1);
    } else if (entry.isFile()) {
      try {
        const info = await lstat(full);
        if (!info.isSymbolicLink()) total += info.size;
      } catch { /* ignore vanished file */ }
    }
  }
  return total;
}

/**
 * Host-only deterministic cache slimming for terminal worktrees under disk
 * pressure (C2). Never requires humanConfirmed because it is strictly internal
 * to the Host controller (never exposed to model tools), stays strictly inside
 * `realpath(worktreeRoot)`, skips symlinks, skips active/best nodes, and removes
 * only `SAFE_TERMINAL_CACHE_DIRS`.
 */
export async function autoPruneTerminalCaches({
  worktreeRoot,
  nodes = [],
  bestNodeId = null,
  minFreeBytes = 2 * 1024 * 1024 * 1024,
  statfsFn = statfs,
} = {}) {
  if (!worktreeRoot || !Array.isArray(nodes) || nodes.length === 0) {
    return { ran: false, freedBytes: 0, prunedDirs: [] };
  }
  let rootReal;
  try {
    rootReal = await realpath(worktreeRoot);
  } catch {
    return { ran: false, freedBytes: 0, prunedDirs: [] };
  }
  if (Number.isFinite(minFreeBytes) && minFreeBytes > 0 && typeof statfsFn === 'function') {
    try {
      const fsInfo = await statfsFn(rootReal);
      const freeBytes = Number(fsInfo?.bavail ?? 0) * Number(fsInfo?.bsize ?? 0);
      if (Number.isFinite(freeBytes) && freeBytes >= minFreeBytes) {
        return { ran: false, freeBytes, freedBytes: 0, prunedDirs: [] };
      }
    } catch {
      return { ran: false, freedBytes: 0, prunedDirs: [] };
    }
  }

  const cacheSet = new Set(SAFE_TERMINAL_CACHE_DIRS);
  const candidates = nodes
    .filter((node) => node
      && node.kind !== 'gpu_job'
      && node.id !== bestNodeId
      && ['completed', 'failed', 'cancelled'].includes(node.status)
      && typeof node.git?.worktreePath === 'string'
      && node.git.worktreePath.trim())
    .sort((a, b) => (a.timestamps?.completedAt ?? a.timestamps?.createdAt ?? 0)
      - (b.timestamps?.completedAt ?? b.timestamps?.createdAt ?? 0));

  let freedBytes = 0;
  const prunedDirs = [];

  for (const node of candidates) {
    let wtReal;
    try {
      wtReal = await realpath(node.git.worktreePath);
    } catch {
      continue;
    }
    if (!isStrictSubpath(rootReal, wtReal)) continue;
    const queue = [{ dir: wtReal, depth: 0 }];
    while (queue.length > 0) {
      const { dir, depth } = queue.shift();
      if (depth > 3) continue;
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.name === '.git' || entry.isSymbolicLink() || !entry.isDirectory()) continue;
        const child = path.join(dir, entry.name);
        let childReal;
        try {
          childReal = await realpath(child);
        } catch {
          continue;
        }
        if (!isStrictSubpath(wtReal, childReal)) continue;
        if (cacheSet.has(entry.name)) {
          const bytes = await dirSizeBytes(childReal);
          try {
            await rm(childReal, { recursive: true, force: true });
            freedBytes += bytes;
            prunedDirs.push(path.relative(rootReal, childReal));
          } catch { /* ignore busy cache dir */ }
        } else {
          queue.push({ dir: childReal, depth: depth + 1 });
        }
      }
    }
  }

  return { ran: true, freedBytes, prunedDirs };
}

/** Default opt-in large non-cache artifact patterns (never matches source code or .git). */
export const DEFAULT_PRUNE_ARTIFACT_PATTERNS = Object.freeze([
  '*.ckpt', '*.pt', '*.pth', '*.safetensors', '*.bin', '*.log', '*.o', '*.so', '*.a', 'build/', 'dist/',
]);

const PROTECTED_SOURCE_EXT = new Set([
  '.py', '.pyi', '.cu', '.cuh', '.hip', '.c', '.cc', '.cpp', '.cxx', '.h', '.hpp',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.rs', '.go', '.sh', '.bash',
  '.md', '.txt', '.json', '.yml', '.yaml', '.toml', '.ini', '.cfg', '.cmake',
]);
const PROTECTED_FILENAMES = new Set(['makefile', 'cmakelists.txt', 'dockerfile', 'license', 'readme', 'readme.md', '.gitignore']);

function matchesArtifactPattern(name, isDir, patterns) {
  const lower = name.toLowerCase();
  if (!isDir) {
    if (PROTECTED_FILENAMES.has(lower)) return false;
    const ext = path.extname(lower);
    if (ext && PROTECTED_SOURCE_EXT.has(ext)) return false;
  }
  for (const raw of patterns) {
    const pat = String(raw ?? '').trim().toLowerCase();
    if (!pat) continue;
    if (pat.endsWith('/')) {
      if (isDir && lower === pat.slice(0, -1)) return true;
      continue;
    }
    if (pat.startsWith('*.')) {
      if (!isDir && lower.endsWith(pat.slice(1))) return true;
    } else if (lower === pat) {
      return true;
    }
  }
  return false;
}

/**
 * Explicitly opt-in Host-only large non-cache artifact pruning for settled
 * terminal worktrees when disk headroom remains below `minFreeBytes` after
 * cache slimming. Strictly refuses source files, symlinks, `.git`, active
 * nodes, `bestNodeId`, and the `keepRecentNodes` most recent completed nodes.
 */
export async function autoPruneTerminalArtifacts({
  worktreeRoot,
  nodes = [],
  bestNodeId = null,
  minFreeBytes = 2 * 1024 * 1024 * 1024,
  policy = null,
  statfsFn = statfs,
} = {}) {
  if (!policy || policy.enabled !== true || !worktreeRoot || !Array.isArray(nodes) || nodes.length === 0) {
    return { ran: false, freedBytes: 0, prunedPaths: [] };
  }
  let rootReal;
  try {
    rootReal = await realpath(worktreeRoot);
  } catch {
    return { ran: false, freedBytes: 0, prunedPaths: [] };
  }
  let freeBytes = null;
  if (Number.isFinite(minFreeBytes) && minFreeBytes > 0 && typeof statfsFn === 'function') {
    try {
      const fsInfo = await statfsFn(rootReal);
      freeBytes = Number(fsInfo?.bavail ?? 0) * Number(fsInfo?.bsize ?? 0);
      if (Number.isFinite(freeBytes) && freeBytes >= minFreeBytes) {
        return { ran: false, freeBytes, freedBytes: 0, prunedPaths: [] };
      }
    } catch {
      return { ran: false, freedBytes: 0, prunedPaths: [] };
    }
  }

  const keepRecent = Number.isSafeInteger(policy.keepRecentNodes) && policy.keepRecentNodes >= 0 ? policy.keepRecentNodes : 2;
  const minFileBytes = Number.isFinite(Number(policy.minFileBytes)) && Number(policy.minFileBytes) >= 0
    ? Number(policy.minFileBytes)
    : 50 * 1024 * 1024;
  const patterns = Array.isArray(policy.includePatterns) && policy.includePatterns.length > 0
    ? policy.includePatterns
    : DEFAULT_PRUNE_ARTIFACT_PATTERNS;

  const terminal = nodes
    .filter((node) => node && node.kind !== 'gpu_job'
      && ['completed', 'failed', 'cancelled'].includes(node.status)
      && typeof node.git?.worktreePath === 'string' && node.git.worktreePath.trim());
  const protectedIds = new Set(bestNodeId ? [bestNodeId] : []);
  const recentCompleted = terminal
    .filter((n) => n.status === 'completed')
    .sort((a, b) => (b.timestamps?.completedAt ?? b.timestamps?.createdAt ?? 0)
      - (a.timestamps?.completedAt ?? a.timestamps?.createdAt ?? 0))
    .slice(0, keepRecent);
  for (const n of recentCompleted) protectedIds.add(n.id);

  const candidates = terminal
    .filter((n) => !protectedIds.has(n.id))
    .sort((a, b) => (a.timestamps?.completedAt ?? a.timestamps?.createdAt ?? 0)
      - (b.timestamps?.completedAt ?? b.timestamps?.createdAt ?? 0));

  let freedBytes = 0;
  const prunedPaths = [];
  const needToFree = Number.isFinite(freeBytes) && Number.isFinite(minFreeBytes)
    ? Math.max(0, minFreeBytes - freeBytes)
    : Infinity;

  for (const node of candidates) {
    if (freedBytes >= needToFree) break;
    let wtReal;
    try {
      wtReal = await realpath(node.git.worktreePath);
    } catch {
      continue;
    }
    if (!isStrictSubpath(rootReal, wtReal)) continue;
    const queue = [{ dir: wtReal, depth: 0 }];
    while (queue.length > 0 && freedBytes < needToFree) {
      const { dir, depth } = queue.shift();
      if (depth > 4) continue;
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (freedBytes >= needToFree) break;
        if (entry.name === '.git' || entry.isSymbolicLink()) continue;
        const child = path.join(dir, entry.name);
        let childReal;
        try {
          childReal = await realpath(child);
        } catch {
          continue;
        }
        if (!isStrictSubpath(wtReal, childReal)) continue;
        if (entry.isDirectory()) {
          if (matchesArtifactPattern(entry.name, true, patterns)) {
            const bytes = await dirSizeBytes(childReal);
            if (bytes >= minFileBytes) {
              try {
                await rm(childReal, { recursive: true, force: true });
                freedBytes += bytes;
                prunedPaths.push(path.relative(rootReal, childReal));
              } catch { /* ignore busy dir */ }
            }
          } else {
            queue.push({ dir: childReal, depth: depth + 1 });
          }
        } else if (entry.isFile() && matchesArtifactPattern(entry.name, false, patterns)) {
          try {
            const info = await lstat(childReal);
            if (!info.isSymbolicLink() && info.isFile() && info.size >= minFileBytes) {
              await rm(childReal, { force: true });
              freedBytes += info.size;
              prunedPaths.push(path.relative(rootReal, childReal));
            }
          } catch { /* ignore vanished file */ }
        }
      }
    }
  }

  return { ran: true, freedBytes, prunedPaths };
}
