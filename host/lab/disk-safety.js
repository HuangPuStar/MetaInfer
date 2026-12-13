/**
 * Server-side authorization and path-confinement helpers for destructive
 * worktree disk cleanup (`disk_prune`).
 */
import { lstat, realpath } from 'node:fs/promises';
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
