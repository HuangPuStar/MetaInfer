/**
 * Merge-node git inspection and prompt helpers.
 *
 * Extracted from host/runtime.js so git worktree merge probing, conflict
 * resolution checks, and merge-worker prompt construction remain cohesive and
 * independently testable.
 */
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readFile, readlink, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_MERGE_PROMPT } from '../prompts.js';
import { reportFault } from '../observability/faults.js';

const MAX_CONFLICT_INSPECT_BYTES = 8 * 1024 * 1024;
const MAX_COMMITTED_TEXT_BYTES = 64 * 1024 * 1024;
const MAX_SMALL_MARKER_TEXT_BYTES = 1024 * 1024;

/**
 * Bounded regular-file read (refuses symlinks, non-regular files, and files
 * exceeding `maxBytes`). Returns `{ ok: true, buffer }` or `{ ok: false, reason, code }`.
 */
async function readBoundedRegularFile(filePath, maxBytes = MAX_CONFLICT_INSPECT_BYTES) {
  let info;
  try {
    info = await lstat(filePath);
  } catch (error) {
    return { ok: false, code: error?.code ?? 'stat_failed', reason: 'file unreadable or missing' };
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    return { ok: false, code: 'non_regular_file', reason: 'path is not a regular file' };
  }
  if (info.size > maxBytes) {
    return { ok: false, code: 'file_too_large', reason: `file exceeds inspection limit (${info.size} > ${maxBytes})` };
  }
  let handle;
  try {
    handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const statAfter = await handle.stat();
    if (!statAfter.isFile() || statAfter.size > maxBytes) {
      return { ok: false, code: 'file_too_large', reason: 'file changed or exceeds inspection limit' };
    }
    const buffer = Buffer.alloc(statAfter.size);
    let offset = 0;
    while (offset < statAfter.size) {
      const { bytesRead } = await handle.read(buffer, offset, statAfter.size - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return { ok: true, buffer: offset === buffer.length ? buffer : buffer.subarray(0, offset) };
  } catch (error) {
    return { ok: false, code: error?.code ?? 'read_failed', reason: 'file read failed' };
  } finally {
    await handle?.close().catch(error => reportFault('runtime.merge-cleanup', error));
  }
}

/**
 * Parse `git ls-files -u -z` output strictly into `{ ok, byPath }`.
 * Format per NUL-terminated entry: `<mode> <oid> <stage>\t<path>`.
 * Rejects truncated/incomplete trailing entries without a NUL terminator.
 */
function parseUnmergedStages(stdout) {
  const raw = String(stdout ?? '');
  const byPath = new Map();
  if (raw === '') return { ok: true, byPath };
  if (!raw.endsWith('\0')) return { ok: false, byPath };
  const entries = raw.slice(0, -1).split('\0');
  for (const entry of entries) {
    if (!entry) return { ok: false, byPath };
    const tab = entry.indexOf('\t');
    if (tab <= 0) return { ok: false, byPath };
    const meta = entry.slice(0, tab).trim().split(/\s+/);
    const filePath = entry.slice(tab + 1);
    const mode = meta[0];
    const oid = meta[1];
    const stage = Number(meta[2]);
    if (!filePath || !mode || !oid || !Number.isInteger(stage)) return { ok: false, byPath };
    if (!byPath.has(filePath)) byPath.set(filePath, new Map());
    byPath.get(filePath).set(stage, { oid, mode });
  }
  return { ok: true, byPath };
}

const REGULAR_GIT_MODES = new Set(['100644', '100755']);
const REQUIRED_MERGE_ATTRS = ['merge', 'binary', 'conflict-marker-size'];

function isUnsupportedGitOption(res) {
  return Boolean(res && res.code !== 0 && /unknown option|usage:/i.test(String(res.stderr ?? '')));
}

function parseConflictMarkerSize(rawValue) {
  if (rawValue === undefined || rawValue === 'unspecified' || rawValue === 'unset') {
    return { ok: true, size: 7 };
  }
  if (typeof rawValue === 'string' && /^[1-9]\d*$/.test(rawValue)) {
    const parsed = Number(rawValue);
    if (Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 1024) {
      return { ok: true, size: parsed };
    }
  }
  return { ok: false, size: null };
}

async function inspectPathAttributesChunks(git, gitPrefix, paths, extraFlags = [], options = {}) {
  if (!Array.isArray(paths) || paths.length === 0) return { ok: true, unsupportedOption: false, attrs: new Map() };
  const attrs = new Map();
  const CHUNK_SIZE = 200;
  for (let i = 0; i < paths.length; i += CHUNK_SIZE) {
    const chunk = paths.slice(i, i + CHUNK_SIZE);
    const res = await git.runGit(
      [...gitPrefix, 'check-attr', ...extraFlags, '-z', ...REQUIRED_MERGE_ATTRS, '--', ...chunk],
      { timeoutMs: 30_000, ...options },
    );
    if (!res || res.code !== 0 || res.truncated === true) {
      const unsupportedOption = isUnsupportedGitOption(res);
      return { ok: false, unsupportedOption, attrs: new Map() };
    }
    const raw = String(res.stdout ?? '');
    if (!raw || !raw.endsWith('\0')) {
      return { ok: false, unsupportedOption: false, attrs: new Map() };
    }
    const tokens = raw.slice(0, -1).split('\0');
    if (tokens.length % 3 !== 0) {
      return { ok: false, unsupportedOption: false, attrs: new Map() };
    }
    for (let idx = 0; idx < tokens.length; idx += 3) {
      const filePath = tokens[idx];
      const attrName = tokens[idx + 1];
      const value = tokens[idx + 2];
      if (!filePath || !attrName || typeof value !== 'string' || value.length === 0) {
        return { ok: false, unsupportedOption: false, attrs: new Map() };
      }
      if (!attrs.has(filePath)) attrs.set(filePath, {});
      attrs.get(filePath)[attrName] = value;
    }
    for (const requestedPath of chunk) {
      const record = attrs.get(requestedPath);
      if (!record || !REQUIRED_MERGE_ATTRS.every((key) => typeof record[key] === 'string' && record[key].length > 0)) {
        return { ok: false, unsupportedOption: false, attrs: new Map() };
      }
    }
  }
  return { ok: true, unsupportedOption: false, attrs };
}

async function inspectPathAttributes(git, worktreePath, paths) {
  return inspectPathAttributesChunks(git, ['-C', worktreePath], paths, [], { cwd: worktreePath });
}

/**
 * Strictly parse `git diff --raw --no-renames --abbrev=40 -z <base>..<head>` output.
 * Each entry is `:<srcMode> <dstMode> <srcOid> <dstOid> <status>\0<path>\0`.
 * Fails closed on missing trailing NUL, odd token count, or malformed header/path.
 */
function parseDiffRaw(stdout) {
  const raw = String(stdout ?? '');
  if (raw === '') return { ok: true, entries: [] };
  if (!raw.endsWith('\0')) {
    return { ok: false, entries: [], reason: 'incomplete git diff --raw output (missing trailing NUL)' };
  }
  const tokens = raw.slice(0, -1).split('\0');
  if (tokens.length % 2 !== 0) {
    return { ok: false, entries: [], reason: 'incomplete git diff --raw output (odd token count)' };
  }
  const entries = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const header = tokens[i];
    const filePath = tokens[i + 1];
    if (!header || !header.startsWith(':') || !filePath) {
      return { ok: false, entries: [], reason: 'malformed git diff --raw entry' };
    }
    const parts = header.slice(1).trim().split(/\s+/);
    if (parts.length < 5) {
      return { ok: false, entries: [], reason: 'truncated git diff --raw metadata' };
    }
    entries.push({
      srcMode: parts[0],
      dstMode: parts[1],
      srcOid: parts[2],
      dstOid: parts[3],
      status: parts[4],
      path: filePath,
    });
  }
  return { ok: true, entries };
}

async function readDefaultMergeDriver(git, worktreePath) {
  const res = await git.runGit(
    ['-C', worktreePath, 'config', '--get', 'merge.default'],
    { cwd: worktreePath, timeoutMs: 30_000 },
  );
  if (!res) return { ok: false, driver: null };
  if (res.code === 1) return { ok: true, driver: 'text' };
  if (res.code !== 0) return { ok: false, driver: null };
  return { ok: true, driver: String(res.stdout ?? '').trim() || 'text' };
}

function canInferResolutionFromTextMarkers(pathAttrs, defaultMergeDriver = 'text') {
  if (!pathAttrs || typeof pathAttrs !== 'object') return { ok: false, markerSize: null };
  if (pathAttrs.binary === 'set') return { ok: false, markerSize: null };
  const mergeAttr = pathAttrs.merge ?? 'unspecified';
  if (mergeAttr === 'unset') return { ok: false, markerSize: null };
  if (mergeAttr === 'unspecified') {
    if (defaultMergeDriver !== 'text') return { ok: false, markerSize: null };
  } else if (mergeAttr !== 'set' && mergeAttr !== 'text') {
    // Non-text merge drivers (e.g. `merge=binary`, `merge=ours`, custom driver)
    // do not guarantee standard conflict markers.
    return { ok: false, markerSize: null };
  }
  const sizeCheck = parseConflictMarkerSize(pathAttrs['conflict-marker-size']);
  if (!sizeCheck.ok) return { ok: false, markerSize: null };
  return { ok: true, markerSize: sizeCheck.size };
}

/**
 * Check whether two index stage blobs are treated as binary by Git.
 * `git diff --numstat <oid2> <oid3>` prints `-\t-\t` whenever either blob is binary.
 */
async function stageBlobsAreBinary(git, worktreePath, oid2, oid3) {
  if (!oid2 || !oid3 || typeof git?.runGit !== 'function') return true;
  const numstat = await git.runGit(
    ['-C', worktreePath, 'diff', '--numstat', oid2, oid3],
    { cwd: worktreePath, timeoutMs: 30_000 },
  );
  if (!numstat || numstat.code !== 0) return true;
  const line = String(numstat.stdout ?? '').trim();
  return /^-\t-\t/.test(line);
}

/**
 * Unified conflict-resolution evidence validator shared by both automatic
 * conflict reconciliation (`mergeResolutionOf`) and explicit/host merge commit
 * (`git-engine.js:finishMergeInWorktree`).
 *
 * Only a pure-text both-modified regular-file conflict (stages 2 and 3 both
 * present with regular file modes, path Git attributes confirm standard text
 * merge markers with a recognized `conflict-marker-size`, blobs and working
 * tree file are non-binary bounded regular files with zero conflict markers at
 * the path's configured marker size) has positive evidence of unstaged
 * resolution. Binary/custom-driver conflicts (`merge=binary`, `binary`,
 * `-merge`, `merge.default!=text`), unrecognized `conflict-marker-size`,
 * modify/delete conflicts, unreadable/non-regular files, and git query failures
 * stay strictly unresolved.
 */
export async function inspectUnmergedConflicts(git, worktreePath) {
  if (typeof worktreePath !== 'string' || !worktreePath || typeof git?.runGit !== 'function') {
    return { ok: false, paths: [], resolvedPaths: [], unresolved: ['<invalid-worktree>'] };
  }
  const lsFiles = await git.runGit(['-C', worktreePath, 'ls-files', '-u', '-z'], { cwd: worktreePath, timeoutMs: 30_000 });
  if (!lsFiles || lsFiles.code !== 0 || lsFiles.truncated === true) {
    return { ok: false, paths: [], resolvedPaths: [], unresolved: ['<git-ls-files-failed>'] };
  }
  const parsedStages = parseUnmergedStages(lsFiles.stdout);
  if (!parsedStages.ok) {
    return { ok: false, paths: [], resolvedPaths: [], unresolved: ['<git-ls-files-incomplete>'] };
  }
  const stagesByPath = parsedStages.byPath;
  const diffU = await git.runGit(['-C', worktreePath, 'diff', '--name-only', '-z', '--diff-filter=U'], { cwd: worktreePath, timeoutMs: 30_000 });
  if (!diffU || diffU.code !== 0 || diffU.truncated === true) {
    return { ok: false, paths: [], resolvedPaths: [], unresolved: ['<git-diff-u-failed>'] };
  }
  const rawDiffU = String(diffU.stdout ?? '');
  if (rawDiffU !== '' && !rawDiffU.endsWith('\0')) {
    return { ok: false, paths: [], resolvedPaths: [], unresolved: ['<git-diff-u-incomplete>'] };
  }
  const diffPaths = rawDiffU === '' ? [] : rawDiffU.slice(0, -1).split('\0').filter(Boolean);
  const allPaths = [...new Set([...stagesByPath.keys(), ...diffPaths])];
  if (allPaths.length === 0) {
    return { ok: true, paths: [], resolvedPaths: [], unresolved: [] };
  }
  const attrCheck = await inspectPathAttributes(git, worktreePath, allPaths);
  if (!attrCheck.ok) {
    return { ok: false, paths: allPaths, resolvedPaths: [], unresolved: ['<git-check-attr-failed>'] };
  }
  const defaultDriverCheck = await readDefaultMergeDriver(git, worktreePath);
  if (!defaultDriverCheck.ok) {
    return { ok: false, paths: allPaths, resolvedPaths: [], unresolved: ['<git-merge-default-failed>'] };
  }
  const resolvedPaths = [];
  const unresolved = [];
  for (const relative of allPaths) {
    const stages = stagesByPath.get(relative);
    const stage2 = stages?.get(2);
    const stage3 = stages?.get(3);
    // Modify/delete, add/delete, symlink/submodule, or missing stage metadata:
    // Git never wrote text conflict markers, so marker absence cannot prove resolution.
    if (!stage2 || !stage3 || !REGULAR_GIT_MODES.has(stage2.mode) || !REGULAR_GIT_MODES.has(stage3.mode)) {
      unresolved.push(relative);
      continue;
    }
    const textPolicy = canInferResolutionFromTextMarkers(attrCheck.attrs.get(relative), defaultDriverCheck.driver);
    if (!textPolicy.ok) {
      unresolved.push(relative);
      continue;
    }
    // Binary conflict on either side: Git never wrote text conflict markers.
    if (await stageBlobsAreBinary(git, worktreePath, stage2.oid, stage3.oid)) {
      unresolved.push(relative);
      continue;
    }
    const read = await readBoundedRegularFile(path.join(worktreePath, relative));
    if (!read.ok || read.buffer.includes(0)) {
      unresolved.push(relative);
      continue;
    }
    const text = read.buffer.toString('utf8');
    if (hasConflictMarkers(text, textPolicy.markerSize)) {
      unresolved.push(relative);
      continue;
    }
    resolvedPaths.push(relative);
  }
  return { ok: true, paths: allPaths, resolvedPaths, unresolved };
}

const INHERITED_ATTR_START = '# metainfer-inherited-attributes:start';
const INHERITED_ATTR_END = '# metainfer-inherited-attributes:end';
const MANAGED_ATTR_START = '# metainfer-union-merge-rules:start';
const MANAGED_ATTR_END = '# metainfer-union-merge-rules:end';

function stripManagedBlock(content, startMarker, endMarker) {
  const raw = String(content ?? '');
  if (!raw) return '';
  const lines = raw.split(/\r?\n/);
  const out = [];
  let inBlock = false;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!inBlock && trimmed === startMarker) {
      let hasEnd = false;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (lines[j].trim() === endMarker) {
          hasEnd = true;
          break;
        }
      }
      if (hasEnd) {
        inBlock = true;
        continue;
      }
    }
    if (inBlock) {
      if (trimmed === endMarker) inBlock = false;
      continue;
    }
    out.push(lines[i]);
  }
  return out.join('\n').replace(/^\n+/, '').replace(/\s*$/, '');
}

function buildManagedUnionAttributes(baseContent, rules) {
  const cleanRules = rules.map((rule) => String(rule ?? '').trim()).filter(Boolean);
  const block = [MANAGED_ATTR_START, ...cleanRules, MANAGED_ATTR_END].join('\n');
  const raw = String(baseContent ?? '');
  const startIdx = raw.indexOf(MANAGED_ATTR_START);
  const endIdx = startIdx >= 0 ? raw.indexOf(MANAGED_ATTR_END, startIdx) : -1;
  let prefix = raw;
  let suffix = '';
  if (startIdx >= 0 && endIdx >= 0) {
    prefix = raw.slice(0, startIdx);
    suffix = raw.slice(endIdx + MANAGED_ATTR_END.length);
  }
  const normalizedPrefix = prefix.replace(/\s*$/, '');
  const normalizedSuffix = suffix.replace(/^\s*/, '');
  const parts = [];
  if (normalizedPrefix) parts.push(normalizedPrefix);
  if (normalizedSuffix) parts.push(normalizedSuffix);
  if (cleanRules.length > 0) parts.push(block);
  return parts.length > 0 ? `${parts.join('\n')}\n` : '';
}

function buildLinkedWorktreeAttributes({ existing, inheritedText, rules }) {
  const cleanRules = rules.map((rule) => String(rule ?? '').trim()).filter(Boolean);
  const withoutInherited = stripManagedBlock(existing, INHERITED_ATTR_START, INHERITED_ATTR_END);
  const localLines = stripManagedBlock(withoutInherited, MANAGED_ATTR_START, MANAGED_ATTR_END);
  const inheritedBody = String(inheritedText ?? '').replace(/\r?\n$/, '');
  const parts = [];
  if (inheritedBody.length > 0) {
    parts.push([INHERITED_ATTR_START, inheritedBody, INHERITED_ATTR_END].join('\n'));
  }
  if (localLines) {
    parts.push(localLines);
  }
  if (cleanRules.length > 0) {
    parts.push([MANAGED_ATTR_START, ...cleanRules, MANAGED_ATTR_END].join('\n'));
  }
  return parts.length > 0 ? `${parts.join('\n')}\n` : '';
}

function arraysEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

async function readOptionalFile(filePath) {
  try {
    const [bytes, info] = await Promise.all([readFile(filePath), stat(filePath)]);
    return { exists: true, bytes, mode: info.mode & 0o777 };
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, bytes: Buffer.alloc(0), mode: null };
    throw error;
  }
}

function parsePlatformRoot(p, isWin32) {
  if (!isWin32) {
    if (p.startsWith('/')) {
      return { kind: 'absolute', root: '/', rest: p.slice(1) };
    }
    return { kind: 'relative', root: '', rest: p };
  }
  // Extended-length UNC: \\?\UNC\server\share[\...]
  const extUncMatch = /^\\\\\?\\UNC\\([^\\/]+)\\([^\\/]+)(?:[\\/](.*))?$/i.exec(p);
  if (extUncMatch) {
    return {
      kind: 'absolute',
      root: `\\\\?\\UNC\\${extUncMatch[1]}\\${extUncMatch[2]}\\`,
      rest: extUncMatch[3] ?? '',
    };
  }
  // Extended-length drive: \\?\C:\[...]
  const extDriveMatch = /^\\\\\?\\([A-Za-z]:)[\\/](.*)$/.exec(p);
  if (extDriveMatch) {
    return {
      kind: 'absolute',
      root: `\\\\?\\${extDriveMatch[1]}\\`,
      rest: extDriveMatch[2],
    };
  }
  // Standard UNC: \\server\share[\...] or //server/share[/...]
  const uncMatch = /^(?:\\\\|\/\/)([^\\/]+)[\\/]([^\\/]+)(?:[\\/](.*))?$/.exec(p);
  if (uncMatch) {
    if (uncMatch[1] === '?' || uncMatch[1] === '.') {
      return { kind: 'invalid', root: '', rest: '' };
    }
    return {
      kind: 'absolute',
      root: `\\\\${uncMatch[1]}\\${uncMatch[2]}\\`,
      rest: uncMatch[3] ?? '',
    };
  }
  // Reject malformed device/UNC prefixes such as `\\?\` or `\\server` without share.
  if (p.startsWith('\\\\') || p.startsWith('//')) {
    return { kind: 'invalid', root: '', rest: '' };
  }
  // Drive absolute: C:\[...] or C:/[...]
  const driveAbsMatch = /^([A-Za-z]:)[\\/](.*)$/.exec(p);
  if (driveAbsMatch) {
    return {
      kind: 'absolute',
      root: `${driveAbsMatch[1]}\\`,
      rest: driveAbsMatch[2],
    };
  }
  // Ambiguous drive-relative path (C:rel\path) -> fail closed.
  if (/^[A-Za-z]:/.test(p)) {
    return { kind: 'invalid', root: '', rest: '' };
  }
  // Volume-relative rooted path (\foo or /foo): anchored to current volume root.
  if (p.startsWith('\\') || p.startsWith('/')) {
    return { kind: 'volume_relative', root: '', rest: p.slice(1) };
  }
  return { kind: 'relative', root: '', rest: p };
}

function splitPlatformComponents(rest, isWin32) {
  if (!rest) return [];
  const parts = isWin32
    ? rest.split(/[\\/]+/).filter((seg) => seg.length > 0)
    : rest.split('/').filter((seg) => seg.length > 0);
  const hasTrailingSep = isWin32 ? (rest.endsWith('\\') || rest.endsWith('/')) : rest.endsWith('/');
  if (hasTrailingSep) parts.push('.');
  return parts;
}

function ascendPlatformParent(cur, curRoot, pathImpl) {
  const sep = pathImpl.sep;
  const normalizedCur = cur.endsWith(sep) ? cur : `${cur}${sep}`;
  if (normalizedCur === curRoot) return curRoot;
  const parent = pathImpl.dirname(cur);
  const normalizedParent = parent.endsWith(sep) ? parent : `${parent}${sep}`;
  if (normalizedParent === curRoot || normalizedParent.length < curRoot.length) {
    return curRoot;
  }
  return parent;
}

/**
 * Resolve the real write/lock target for a Git config path using OS-native
 * `realpath` for existing targets and strict cross-platform component-by-component
 * symlink traversal (never lexically collapsing `..` across unresolved symlinks,
 * and preserving POSIX `/`, Windows drive roots `C:\`, UNC roots `\\server\share\`,
 * and extended-length roots `\\?\C:\` / `\\?\UNC\server\share\`) for creatable
 * missing-leaf targets.
 *
 * Matches Git's `resolve_symlink` in lockfile.c so atomic rename updates the
 * real target file in place while preserving symlinks, and `<target>.lock`
 * matches native `git config` locking. Fails closed on symlink loops,
 * non-regular targets, trailing separators, ambiguous drive-relative paths, or
 * missing intermediate directories.
 */
export async function resolveConfigWriteTarget(configPath, options = {}) {
  if (typeof configPath !== 'string' || configPath === '') {
    return { ok: false, error: new Error('empty config path') };
  }
  const maxDepth = Number.isInteger(options?.maxDepth) && options.maxDepth > 0 ? options.maxDepth : 40;
  const pathImpl = options?.pathImpl ?? path;
  const sep = pathImpl.sep;
  const isWin32 = sep === '\\';
  const realpathFn = options?.fsOps?.realpath ?? realpath;
  const lstatFn = options?.fsOps?.lstat ?? lstat;
  const readlinkFn = options?.fsOps?.readlink ?? readlink;
  const cwdFn = typeof options?.cwd === 'function' ? options.cwd : () => process.cwd();

  // Reject invalid Windows-style root syntax (e.g. drive-relative `C:foo`, bare `\\server`)
  // up front before touching the filesystem.
  const initialParsed = parsePlatformRoot(configPath, isWin32);
  if (initialParsed.kind === 'invalid') {
    return { ok: false, error: new Error(`unsupported config path: ${configPath}`) };
  }

  // Fast, authoritative path for existing targets: let the OS kernel resolve
  // every directory symlink, file symlink, chained symlink, and `..` component.
  try {
    const resolved = await realpathFn(configPath);
    const info = await lstatFn(resolved);
    if (!info.isFile()) {
      return { ok: false, error: new Error(`config target is not a regular file: ${resolved}`) };
    }
    return { ok: true, targetPath: resolved };
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      return { ok: false, error };
    }
  }

  // Fallback for creatable targets (`ENOENT` on the final leaf only): walk
  // strictly component-by-component from the platform root, keeping `cur`
  // completely free of symlinks so `..` always ascends the real resolved parent.
  let curRoot;
  let cur;
  if (initialParsed.kind === 'absolute') {
    curRoot = initialParsed.root;
    cur = curRoot;
  } else {
    let realCwd;
    try {
      realCwd = await realpathFn(cwdFn());
    } catch (error) {
      return { ok: false, error };
    }
    const cwdParsed = parsePlatformRoot(realCwd, isWin32);
    if (cwdParsed.kind !== 'absolute') {
      return { ok: false, error: new Error(`non-absolute working directory: ${realCwd}`) };
    }
    curRoot = cwdParsed.root;
    if (initialParsed.kind === 'volume_relative') {
      cur = curRoot;
    } else {
      const cwdParts = splitPlatformComponents(cwdParsed.rest, isWin32).filter((seg) => seg !== '.');
      cur = cwdParts.length > 0 ? `${curRoot}${cwdParts.join(sep)}` : curRoot;
    }
  }

  const queue = splitPlatformComponents(initialParsed.rest, isWin32);
  let symlinkCount = 0;

  while (queue.length > 0) {
    const part = queue.shift();
    if (part === '.') continue;
    if (part === '..') {
      cur = ascendPlatformParent(cur, curRoot, pathImpl);
      continue;
    }
    const candidate = cur.endsWith(sep) ? `${cur}${part}` : `${cur}${sep}${part}`;
    let info;
    try {
      info = await lstatFn(candidate);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        if (queue.length === 0) {
          return { ok: true, targetPath: candidate };
        }
        return { ok: false, error };
      }
      return { ok: false, error };
    }
    if (info.isSymbolicLink()) {
      symlinkCount += 1;
      if (symlinkCount > maxDepth) {
        return { ok: false, error: new Error(`symlink loop resolving ${configPath}`) };
      }
      let linkTarget;
      try {
        linkTarget = await readlinkFn(candidate);
      } catch (error) {
        return { ok: false, error };
      }
      if (!linkTarget) {
        return { ok: false, error: new Error(`empty symlink target: ${candidate}`) };
      }
      const targetParsed = parsePlatformRoot(linkTarget, isWin32);
      if (targetParsed.kind === 'invalid') {
        return { ok: false, error: new Error(`unsupported symlink target: ${linkTarget}`) };
      }
      if (targetParsed.kind === 'absolute') {
        curRoot = targetParsed.root;
        cur = curRoot;
      } else if (targetParsed.kind === 'volume_relative') {
        cur = curRoot;
      }
      queue.unshift(...splitPlatformComponents(targetParsed.rest, isWin32));
      continue;
    }
    if (queue.length > 0) {
      if (!info.isDirectory()) {
        return { ok: false, error: new Error(`not a directory: ${candidate}`) };
      }
      cur = candidate;
      continue;
    }
    if (!info.isFile()) {
      return { ok: false, error: new Error(`config target is not a regular file: ${candidate}`) };
    }
    return { ok: true, targetPath: candidate };
  }
  return { ok: false, error: new Error(`config target resolves to a directory: ${cur}`) };
}

function computeMainWorktreePlan({
  alreadyEnabled,
  commonWtValues,
  commonBare,
  mainWtValues,
  mainBare,
}) {
  if (commonBare?.invalid || mainBare?.invalid) {
    return { invalid: true, needsWrite: false, worktreeOp: 'keep', bareOp: 'keep' };
  }
  const commonBareTrue = commonBare?.defined === true && commonBare.value === true;
  const mainBareDefined = mainBare?.defined === true;
  const mainBareTrue = mainBareDefined && mainBare.value === true;
  let worktreeOp = 'keep';
  let bareOp = 'keep';
  if (!alreadyEnabled) {
    // Extensions were OFF: main's active baseline is `commonConfigPath`.
    // Align `$GIT_COMMON_DIR/config.worktree`'s `core.worktree` and `core.bare`
    // to match `common`'s effective baseline so stale inactive values cannot
    // take over once `extensions.worktreeConfig = true` is flipped on.
    if (commonWtValues.length > 0) {
      if (!arraysEqual(mainWtValues, commonWtValues)) worktreeOp = 'replace';
    } else if (mainWtValues.length > 0) {
      worktreeOp = 'unset';
    }
    if (commonBareTrue) {
      if (!mainBareTrue) bareOp = 'set_true';
    } else if (mainBareTrue) {
      bareOp = 'unset';
    }
  } else {
    // Extensions were ALREADY ON: `$GIT_COMMON_DIR/config.worktree` is already
    // live for main. Preserve existing main definitions (including explicit
    // `core.bare = false`); only copy residual common keys that main does not
    // already define.
    if (commonWtValues.length > 0 && mainWtValues.length === 0) {
      worktreeOp = 'replace';
    }
    if (commonBareTrue && !mainBareDefined) {
      bareOp = 'set_true';
    }
  }
  return {
    invalid: false,
    needsWrite: worktreeOp !== 'keep' || bareOp !== 'keep',
    worktreeOp,
    bareOp,
  };
}

async function writeLockBytes(lockHandle, bytes, lockPath) {
  await lockHandle.truncate(0);
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesWritten } = await lockHandle.write(bytes, offset, bytes.length - offset, offset);
    if (bytesWritten <= 0) throw new Error(`short write to ${lockPath}`);
    offset += bytesWritten;
  }
  await lockHandle.sync();
}

async function acquireConfigLock(lockPath, { maxAttempts = 40, baseDelayMs = 15 } = {}) {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return await open(
        lockPath,
        constants.O_CREAT | constants.O_EXCL | constants.O_RDWR,
        0o600,
      );
    } catch (error) {
      if (error?.code !== 'EEXIST') return null;
      if (attempt + 1 >= maxAttempts) return null;
      await new Promise((resolve) => setTimeout(resolve, baseDelayMs));
    }
  }
  return null;
}

/**
 * Union driver for append-only conflict files, scoped strictly to this worktree.
 *
 * In a main checkout (`gitDir === commonDir`), Git reads `$GIT_DIR/info/attributes`
 * natively without changing `.git/config`.
 *
 * In a linked worktree (`gitDir !== commonDir`), Git ignores the worktree's private
 * `$GIT_DIR/info/attributes` and reads `$GIT_COMMON_DIR/info/attributes` instead.
 * Writing into the common dir would pollute the main tree and sibling worktrees, so
 * we first migrate common/main config under Git's standard lock files
 * (`$GIT_COMMON_DIR/config.lock` and, when touching or activating main's
 * `config.worktree`, `$GIT_COMMON_DIR/config.worktree.lock` in fixed order) using
 * staged replacements + atomic renames. Only after `extensions.worktreeConfig` is
 * confirmed enabled with zero residual main-only keys do we materialize
 * `$GIT_DIR/info/attributes` (inheriting the current effective `core.attributesfile`
 * verbatim in original order) and bind ONLY this worktree's `config.worktree`
 * `core.attributesfile` to it.
 */
export async function ensureUnionMergeAttributes(
  git,
  worktreePath,
  rules = ['NOTES.md merge=union', 'results/* merge=union'],
  options = {},
) {
  if (typeof worktreePath !== 'string' || worktreePath === '') return;
  const renameFile = typeof options?.renameFile === 'function' ? options.renameFile : rename;
  try {
    const gitDirRes = await git.runGit(['-C', worktreePath, 'rev-parse', '--git-dir'], { cwd: worktreePath, timeoutMs: 30_000 });
    const rawGitDir = String(gitDirRes?.stdout ?? '').trim();
    if (!gitDirRes || gitDirRes.code !== 0 || rawGitDir === '') return;
    // Linked worktrees return an absolute path, the main checkout a relative
    // one — resolve against the worktree so we never write into the wrong
    // repository's info/attributes.
    const gitDir = path.resolve(worktreePath, rawGitDir);
    const commonDirRes = await git.runGit(['-C', worktreePath, 'rev-parse', '--git-common-dir'], { cwd: worktreePath, timeoutMs: 30_000 });
    const rawCommonDir = commonDirRes?.code === 0 ? String(commonDirRes.stdout ?? '').trim() : '';
    const commonDir = rawCommonDir ? path.resolve(worktreePath, rawCommonDir) : gitDir;
    const isLinkedWorktree = gitDir !== commonDir;

    const infoDir = path.join(gitDir, 'info');
    const attrPath = path.join(infoDir, 'attributes');

    if (!isLinkedWorktree) {
      await mkdir(infoDir, { recursive: true });
      let existing = '';
      try { existing = await readFile(attrPath, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; existing = ''; }
      const existingLines = existing.split(/\r?\n/).map((line) => line.trim());
      const missing = rules.filter((rule) => !existingLines.includes(String(rule ?? '').trim()));
      if (missing.length > 0) {
        await writeFile(attrPath, existing + (existing !== '' && !existing.endsWith('\n') ? '\n' : '') + missing.join('\n') + '\n');
      }
      return;
    }

    // Phase 1: Ensure `extensions.worktreeConfig` is enabled AND no main-only
    // keys (`core.worktree`, effective `core.bare = true` including valueless
    // shorthand) remain in `$GIT_COMMON_DIR/config` BEFORE creating/updating
    // `$GIT_DIR/info/attributes` or calling `git config --worktree`.
    const commonConfigPath = path.join(commonDir, 'config');
    const mainWorktreeConfigPath = path.join(commonDir, 'config.worktree');
    const gitConfig = (args) => git.runGit(['config', ...args], { cwd: worktreePath, timeoutMs: 30_000 });
    const getAllValues = async (file, key) => {
      const res = await gitConfig(['--file', file, '--get-all', key]);
      if (!res || res.code !== 0) return [];
      return String(res.stdout ?? '').split(/\r?\n/).filter((line) => line.length > 0);
    };
    const readBoolState = async (file, key) => {
      const res = await gitConfig(['--file', file, '--bool', '--get', key]);
      if (!res) return { defined: false, value: null, invalid: true };
      if (res.code === 0) {
        const raw = String(res.stdout ?? '').trim();
        if (raw === 'true') return { defined: true, value: true, invalid: false };
        if (raw === 'false') return { defined: true, value: false, invalid: false };
        return { defined: true, value: null, invalid: true };
      }
      if (res.code === 1) return { defined: false, value: null, invalid: false };
      return { defined: true, value: null, invalid: true };
    };
    const readExtEnabled = async (file = commonConfigPath) => {
      const state = await readBoolState(file, 'extensions.worktreeConfig');
      return { enabled: state.defined && state.value === true, invalid: state.invalid };
    };
    const readBareState = (file = commonConfigPath) => readBoolState(file, 'core.bare');
    const readCommonState = async (file = commonConfigPath) => {
      const commonWtValues = await getAllValues(file, 'core.worktree');
      const commonBare = await readBareState(file);
      const commonBareTrue = !commonBare.invalid && commonBare.defined && commonBare.value === true;
      const keysToMigrate = [];
      if (commonWtValues.length > 0) keysToMigrate.push({ key: 'core.worktree', values: commonWtValues });
      if (commonBareTrue) keysToMigrate.push({ key: 'core.bare' });
      return { commonWtValues, commonBare, keysToMigrate };
    };
    const readMainState = async (targetPath) => {
      const fileState = await readOptionalFile(targetPath);
      if (!fileState.exists) {
        return {
          ...fileState,
          mainWtValues: [],
          mainBare: { defined: false, value: null, invalid: false },
        };
      }
      const mainWtValues = await getAllValues(targetPath, 'core.worktree');
      const mainBare = await readBareState(targetPath);
      return { ...fileState, mainWtValues, mainBare };
    };

    const initialExt = await readExtEnabled(commonConfigPath);
    const initialCommon = await readCommonState(commonConfigPath);
    if (initialExt.invalid || initialCommon.commonBare.invalid) return;
    let worktreeConfigEnabled = initialExt.enabled;
    if (!worktreeConfigEnabled || initialCommon.keysToMigrate.length > 0) {
      // Resolve symlink targets (matching Git's `resolve_symlink` in lockfile.c)
      // so we lock `<realTarget>.lock`, stage in `<realTarget>`'s directory, and
      // rename onto `<realTarget>` without ever replacing a symlink with a
      // regular file. Only locks created by THIS call are unlinked on failure.
      const resolvedCommon = await resolveConfigWriteTarget(commonConfigPath);
      if (!resolvedCommon.ok) return;
      const commonTargetPath = resolvedCommon.targetPath;
      const commonLockPath = `${commonTargetPath}.lock`;
      let commonLockHandle = await acquireConfigLock(commonLockPath);
      if (!commonLockHandle) return;
      let commonLockCommitted = false;
      let mainTargetPath = null;
      let mainLockPath = null;
      let mainLockHandle = null;
      let mainLockAcquired = false;
      let mainLockCommitted = false;
      let stagedCommonFile = null;
      let stagedMainFile = null;
      try {
        // Re-verify symlink target and re-read common config AFTER acquiring
        // `<commonTarget>.lock` so concurrent external edits are preserved.
        const recheckCommon = await resolveConfigWriteTarget(commonConfigPath);
        if (!recheckCommon.ok || recheckCommon.targetPath !== commonTargetPath) return;

        const rawCommonConfig = await readFile(commonTargetPath);
        const origMode = (await stat(commonTargetPath)).mode & 0o777;
        const freshExt = await readExtEnabled(commonTargetPath);
        const commonState = await readCommonState(commonTargetPath);
        if (freshExt.invalid || commonState.commonBare.invalid) return;
        const alreadyEnabled = freshExt.enabled;

        if (alreadyEnabled && commonState.keysToMigrate.length === 0) {
          worktreeConfigEnabled = true;
        } else {
          const resolvedMain = await resolveConfigWriteTarget(mainWorktreeConfigPath);
          if (!resolvedMain.ok || resolvedMain.targetPath === commonTargetPath) return;
          mainTargetPath = resolvedMain.targetPath;
          mainLockPath = `${mainTargetPath}.lock`;

          let mainState = await readMainState(mainTargetPath);
          let mainPlan = computeMainWorktreePlan({
            alreadyEnabled,
            ...commonState,
            ...mainState,
          });
          if (mainPlan.invalid) return;
          if (!alreadyEnabled || mainPlan.needsWrite) {
            mainLockHandle = await acquireConfigLock(mainLockPath);
            if (!mainLockHandle) return;
            mainLockAcquired = true;
            // Re-verify symlink target and re-read main's `config.worktree`
            // AFTER acquiring its lock so external operator writes committed
            // before our lock are preserved verbatim.
            const recheckMain = await resolveConfigWriteTarget(mainWorktreeConfigPath);
            if (!recheckMain.ok || recheckMain.targetPath !== mainTargetPath) return;
            mainState = await readMainState(mainTargetPath);
            mainPlan = computeMainWorktreePlan({
              alreadyEnabled,
              ...commonState,
              ...mainState,
            });
            if (mainPlan.invalid) return;
          }

          // Step 1: Stage any required main `config.worktree` update in a
          // sibling temp file in the real target's directory.
          const mainOrigMode = mainState.mode ?? origMode;
          if (mainPlan.needsWrite) {
            stagedMainFile = path.join(
              path.dirname(mainTargetPath),
              `${path.basename(mainTargetPath)}.metainfer-stage-${process.pid}-${randomBytes(6).toString('hex')}`,
            );
            await writeFile(stagedMainFile, mainState.bytes, { mode: mainOrigMode });
            if (mainPlan.worktreeOp === 'unset') {
              const unsetRes = await gitConfig(['--file', stagedMainFile, '--unset-all', 'core.worktree']);
              if (!unsetRes || unsetRes.code !== 0) return;
            } else if (mainPlan.worktreeOp === 'replace') {
              if (mainState.mainWtValues.length > 0) {
                const unsetRes = await gitConfig(['--file', stagedMainFile, '--unset-all', 'core.worktree']);
                if (!unsetRes || unsetRes.code !== 0) return;
              }
              for (let i = 0; i < commonState.commonWtValues.length; i += 1) {
                const flag = i === 0 ? [] : ['--add'];
                const writeRes = await gitConfig(['--file', stagedMainFile, ...flag, 'core.worktree', commonState.commonWtValues[i]]);
                if (!writeRes || writeRes.code !== 0) return;
              }
            }
            if (mainPlan.bareOp === 'unset') {
              const unsetRes = await gitConfig(['--file', stagedMainFile, '--unset-all', 'core.bare']);
              if (!unsetRes || unsetRes.code !== 0) return;
            } else if (mainPlan.bareOp === 'set_true') {
              if (mainState.mainBare.defined) {
                const unsetRes = await gitConfig(['--file', stagedMainFile, '--unset-all', 'core.bare']);
                if (!unsetRes || unsetRes.code !== 0) return;
              }
              const writeRes = await gitConfig(['--file', stagedMainFile, 'core.bare', 'true']);
              if (!writeRes || writeRes.code !== 0) return;
            }
            // Verify staged main `config.worktree` matches expected effective baseline.
            if (mainPlan.worktreeOp === 'unset') {
              if ((await getAllValues(stagedMainFile, 'core.worktree')).length > 0) return;
            } else if (mainPlan.worktreeOp === 'replace') {
              if (!arraysEqual(await getAllValues(stagedMainFile, 'core.worktree'), commonState.commonWtValues)) return;
            }
            if (mainPlan.bareOp === 'unset') {
              const stagedMainBare = await readBareState(stagedMainFile);
              if (stagedMainBare.invalid || stagedMainBare.value === true) return;
            } else if (mainPlan.bareOp === 'set_true') {
              const stagedMainBare = await readBareState(stagedMainFile);
              if (stagedMainBare.invalid || !stagedMainBare.defined || stagedMainBare.value !== true) return;
            }
          }

          // Step 2: Prepare the complete replacement common config in a staging
          // file in the real target's directory. Any failure in Step 1 or Step 2
          // leaves BOTH real config files completely untouched (0 bytes modified).
          stagedCommonFile = path.join(
            path.dirname(commonTargetPath),
            `${path.basename(commonTargetPath)}.metainfer-stage-${process.pid}-${randomBytes(6).toString('hex')}`,
          );
          await writeFile(stagedCommonFile, rawCommonConfig, { mode: origMode });
          if (!alreadyEnabled) {
            const enableRes = await gitConfig(['--file', stagedCommonFile, 'extensions.worktreeConfig', 'true']);
            if (!enableRes || enableRes.code !== 0) return;
          }
          for (const entry of commonState.keysToMigrate) {
            const unsetRes = await gitConfig(['--file', stagedCommonFile, '--unset-all', entry.key]);
            if (!unsetRes || unsetRes.code !== 0) return;
          }
          // Sanity-check staged common config before atomic commit.
          const stagedExt = await readExtEnabled(stagedCommonFile);
          const stagedCommon = await readCommonState(stagedCommonFile);
          if (stagedExt.invalid || !stagedExt.enabled || stagedCommon.commonBare.invalid || stagedCommon.keysToMigrate.length > 0) {
            return;
          }

          // Step 3: Commit atomically via our held lock files onto the resolved
          // real target paths (preserving symlinks on `.git/config` and
          // `.git/config.worktree`), main's `config.worktree` first so main is
          // aligned before `config` enables `extensions.worktreeConfig` or
          // removes common keys.
          if (mainPlan.needsWrite) {
            const finalMainBytes = await readFile(stagedMainFile);
            await writeLockBytes(mainLockHandle, finalMainBytes, mainLockPath);
            await mainLockHandle.close();
            mainLockHandle = null;
            await chmod(mainLockPath, mainOrigMode).catch(error => reportFault('runtime.merge-cleanup', error));
            await renameFile(mainLockPath, mainTargetPath);
            mainLockCommitted = true;
          }
          const finalCommonBytes = await readFile(stagedCommonFile);
          await writeLockBytes(commonLockHandle, finalCommonBytes, commonLockPath);
          await commonLockHandle.close();
          commonLockHandle = null;
          await chmod(commonLockPath, origMode).catch(error => reportFault('runtime.merge-cleanup', error));
          await renameFile(commonLockPath, commonTargetPath);
          commonLockCommitted = true;
          worktreeConfigEnabled = true;
        }
      } finally {
        if (stagedMainFile) await rm(stagedMainFile, { force: true }).catch(error => reportFault('runtime.merge-cleanup', error));
        if (stagedCommonFile) await rm(stagedCommonFile, { force: true }).catch(error => reportFault('runtime.merge-cleanup', error));
        if (mainLockHandle) await mainLockHandle.close().catch(error => reportFault('runtime.merge-cleanup', error));
        if (mainLockAcquired && !mainLockCommitted && mainLockPath) await unlink(mainLockPath).catch(error => reportFault('runtime.merge-cleanup', error));
        if (commonLockHandle) await commonLockHandle.close().catch(error => reportFault('runtime.merge-cleanup', error));
        if (!commonLockCommitted) await unlink(commonLockPath).catch(error => reportFault('runtime.merge-cleanup', error));
      }
    }

    if (!worktreeConfigEnabled) return;
    const postExt = await readExtEnabled(commonConfigPath);
    const postCommon = await readCommonState(commonConfigPath);
    if (postExt.invalid || !postExt.enabled || postCommon.commonBare.invalid || postCommon.keysToMigrate.length > 0) return;

    // Phase 2: Materialize `$GIT_DIR/info/attributes` and bind ONLY this
    // worktree's `core.attributesfile`. Whenever this worktree is not yet bound
    // to `attrPath`, always rebuild the inherited block fresh from the current
    // effective `core.attributesfile` (or default XDG global attributes file)
    // in exact original rule order.
    const currentWtAttrRes = await git.runGit(
      ['-C', worktreePath, 'config', '--worktree', '--path', '--get', 'core.attributesfile'],
      { cwd: worktreePath, timeoutMs: 30_000 },
    );
    const currentWtAttrRaw = currentWtAttrRes?.code === 0 ? String(currentWtAttrRes.stdout ?? '').trim() : '';
    const currentWtAttr = currentWtAttrRaw ? path.resolve(worktreePath, currentWtAttrRaw) : '';
    const alreadyBound = currentWtAttr === attrPath;

    let existing = '';
    try { existing = await readFile(attrPath, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; existing = ''; }

    let nextAttrContent;
    if (!alreadyBound) {
      const prevAttrRes = await git.runGit(
        ['-C', worktreePath, 'config', '--path', '--get', 'core.attributesfile'],
        { cwd: worktreePath, timeoutMs: 30_000 },
      );
      const prevAttrRaw = prevAttrRes?.code === 0 ? String(prevAttrRes.stdout ?? '').trim() : '';
      const defaultGlobalAttr = process.env.XDG_CONFIG_HOME
        ? path.join(process.env.XDG_CONFIG_HOME, 'git', 'attributes')
        : path.join(os.homedir(), '.config', 'git', 'attributes');
      const prevAttrPath = prevAttrRes?.code === 0
        ? (prevAttrRaw ? path.resolve(worktreePath, prevAttrRaw) : '')
        : defaultGlobalAttr;
      let inheritedText = '';
      if (prevAttrPath && prevAttrPath !== attrPath) {
        try {
          inheritedText = await readFile(prevAttrPath, 'utf8');
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          inheritedText = '';
        }
      }
      nextAttrContent = buildLinkedWorktreeAttributes({ existing, inheritedText, rules });
    } else {
      nextAttrContent = buildManagedUnionAttributes(existing, rules);
    }

    await mkdir(infoDir, { recursive: true });
    if (nextAttrContent !== existing) {
      await writeFile(attrPath, nextAttrContent);
    }
    if (!alreadyBound) {
      await git.runGit(
        ['-C', worktreePath, 'config', '--worktree', 'core.attributesfile', attrPath],
        { cwd: worktreePath, timeoutMs: 30_000 },
      );
    }
  } catch (error) { reportFault('runtime.merge-attributes', error); }

}

function isBoundaryMarkerLine(line, ch, minSize) {
  let count = 0;
  while (count < line.length && line.charCodeAt(count) === ch) count += 1;
  return count >= minSize && (count === line.length || line.charCodeAt(count) === 32);
}

function isDividerMarkerLine(line, minSize) {
  if (line.length < minSize) return false;
  for (let i = 0; i < line.length; i += 1) {
    if (line.charCodeAt(i) !== 61) return false;
  }
  return true;
}

/**
 * Detect genuine Git merge conflict markers at the path's effective
 * `conflict-marker-size` (default 7; supports explicit positive integers < 7
 * such as 3 as well as > 7 such as 12) without rejecting valid Markdown Setext
 * underlines (standalone `=======` lines).
 */
export function hasConflictMarkers(text, markerSize = 7) {
  if (typeof text !== 'string' || !text) return false;
  const size = Number.isSafeInteger(markerSize) && markerSize >= 1 ? markerSize : 7;
  const lines = text.split(/\r?\n/);
  let sawOpen = false;
  let sawMid = false;
  for (const line of lines) {
    if (isBoundaryMarkerLine(line, 60, size)) { // '<'
      if (size >= 3) return true;
      sawOpen = true;
      sawMid = false;
      continue;
    }
    if (sawOpen && isDividerMarkerLine(line, size)) { // '='
      sawMid = true;
      continue;
    }
    if (isBoundaryMarkerLine(line, 62, size)) { // '>'
      if (size >= 3 || (sawOpen && sawMid)) return true;
    }
  }
  return false;
}

/**
 * Verify that every required frozen parent commit for a merge node is an
 * ancestor of `headRef`. Fails closed when any parent lacks a frozen
 * `headCommit` or is not reachable from `headRef`.
 */
export async function verifyMergeParents(git, store, node, {
  headRef = 'HEAD',
  ignoreMissingParents = false,
  requireAtLeastOne = false,
} = {}) {
  const worktree = node?.git?.worktreePath;
  if (typeof worktree !== 'string' || worktree === '') {
    return { ok: false, firstParentHead: null, reason: 'missing worktree' };
  }
  const parentIds = Array.isArray(node?.parentIds) ? node.parentIds : [];
  const deferred = ignoreMissingParents && Array.isArray(node?.merge?.missingParents)
    ? new Set(node.merge.missingParents)
    : new Set();
  const requiredIds = [];
  for (const id of parentIds) {
    if (!deferred.has(id) && !requiredIds.includes(id)) requiredIds.push(id);
  }
  if (ignoreMissingParents && node?.merge?.conflictedParent && !requiredIds.includes(node.merge.conflictedParent)) {
    requiredIds.push(node.merge.conflictedParent);
  }
  if (requireAtLeastOne && requiredIds.length === 0) {
    return { ok: false, firstParentHead: null, reason: 'merge node has no frozen parents to verify' };
  }
  const preparedList = Array.isArray(node?.merge?.prepared) ? node.merge.prepared : [];
  let firstParentHead = null;
  for (const parentId of requiredIds) {
    let parentHead = null;
    if (typeof store?.getNode === 'function') {
      const parent = store.getNode(node.projectId, parentId);
      parentHead = parent?.git?.headCommit ?? null;
    } else {
      const entry = preparedList.find((row) => row?.parentId === parentId);
      parentHead = entry?.headCommit ?? null;
    }
    if (typeof parentHead !== 'string' || !parentHead.trim()) {
      return { ok: false, firstParentHead, reason: `parent ${parentId} has no frozen headCommit` };
    }
    const sha = parentHead.trim();
    if (firstParentHead === null) firstParentHead = sha;
    const anc = await git.runGit(
      ['-C', worktree, 'merge-base', '--is-ancestor', sha, headRef],
      { cwd: worktree, timeoutMs: 30_000 },
    );
    if (!anc || anc.code !== 0) {
      return { ok: false, firstParentHead, reason: `parent ${parentId} (${sha}) not an ancestor of ${headRef}` };
    }
  }
  return { ok: true, firstParentHead };
}

/**
 * Verify files changed in committed tree `baseRef..headRef` have no lingering
 * conflict markers. Inspects the committed tree entries and blobs at `headRef`
 * directly (never working-tree files), so:
 *  - true deletions (`000000`/`D`), symlinks (`120000`), and gitlinks (`160000`)
 *    are recognized by tree mode instead of failing working-tree stat checks,
 *  - binary blobs of any size (e.g. 9 MiB+) are classified via Git's binary
 *    check without reading huge payloads into JS memory,
 *  - paths hidden by sparse-checkout are still inspected at `headRef`,
 *  - `.gitattributes` are evaluated strictly from `headRef` (`--source=<headRef>`,
 *    with a temporary `GIT_INDEX_FILE` populated via `read-tree <headRef>` on
 *    older Git < 2.40 so staged/working-tree `.gitattributes` never interfere).
 */
export async function verifyCommittedFilesNoConflictMarkers(git, worktree, baseRef, headRef = 'HEAD') {
  if (typeof worktree !== 'string' || !worktree || typeof baseRef !== 'string' || !baseRef.trim()) {
    return { ok: false, reason: 'missing baseRef for merge verification' };
  }
  const cleanBase = baseRef.trim();
  const cleanHead = typeof headRef === 'string' && headRef.trim() ? headRef.trim() : 'HEAD';
  if (cleanBase.startsWith('-') || cleanHead.startsWith('-')) {
    return { ok: false, reason: 'invalid git ref for merge verification' };
  }
  const raw = await git.runGit(
    ['-C', worktree, 'diff', '--raw', '--no-renames', '--abbrev=40', '--diff-filter=d', '-z', `${cleanBase}..${cleanHead}`],
    { cwd: worktree, timeoutMs: 30_000 },
  );
  if (!raw || raw.code !== 0) {
    return { ok: false, reason: `cannot verify diff ${cleanBase}..${cleanHead}` };
  }
  if (raw.truncated === true) {
    return { ok: false, reason: `diff ${cleanBase}..${cleanHead} output truncated; cannot verify all committed files` };
  }
  const parsedRaw = parseDiffRaw(raw.stdout);
  if (!parsedRaw.ok) {
    return { ok: false, reason: parsedRaw.reason };
  }
  const regularEntries = [];
  for (const entry of parsedRaw.entries) {
    if (entry.dstMode === '000000' || entry.status === 'D') continue;
    if (entry.dstMode === '120000' || entry.dstMode === '160000') continue;
    if (!REGULAR_GIT_MODES.has(entry.dstMode)) {
      return { ok: false, reason: `unsupported committed tree mode ${entry.dstMode} for ${entry.path}` };
    }
    regularEntries.push(entry);
  }
  if (regularEntries.length === 0) return { ok: true };

  let tmpIndexDir = null;
  let tempIndexCtx = null;
  const ensureTempIndexContext = async () => {
    if (tempIndexCtx) return tempIndexCtx;
    const gitDirRes = await git.runGit(['-C', worktree, 'rev-parse', '--git-dir'], { cwd: worktree, timeoutMs: 30_000 });
    const rawGitDir = String(gitDirRes?.stdout ?? '').trim();
    if (!gitDirRes || gitDirRes.code !== 0 || !rawGitDir) {
      return { ok: false, reason: 'cannot resolve git-dir for committed attribute fallback' };
    }
    const gitDir = path.resolve(worktree, rawGitDir);
    tmpIndexDir = await mkdtemp(path.join(os.tmpdir(), 'mirl-git-attr-'));
    const tmpIndex = path.join(tmpIndexDir, 'index');
    const env = { GIT_INDEX_FILE: tmpIndex };
    const readTree = await git.runGit(
      [`--git-dir=${gitDir}`, 'read-tree', cleanHead],
      { cwd: tmpIndexDir, timeoutMs: 30_000, env },
    );
    if (!readTree || readTree.code !== 0) {
      return { ok: false, reason: `cannot read tree ${cleanHead} into temporary index` };
    }
    tempIndexCtx = {
      ok: true,
      gitDir,
      cwd: tmpIndexDir,
      env,
      grepPrefix: [`--git-dir=${gitDir}`, '--literal-pathspecs'],
      grepOpts: { cwd: tmpIndexDir, timeoutMs: 30_000, env },
    };
    return tempIndexCtx;
  };

  try {
    const paths = regularEntries.map((entry) => entry.path);
    let attrResult = await inspectPathAttributesChunks(
      git,
      ['-C', worktree],
      paths,
      [`--source=${cleanHead}`],
      { cwd: worktree },
    );
    let grepPrefix = ['-C', worktree, `--attr-source=${cleanHead}`, '--literal-pathspecs'];
    let grepOpts = { cwd: worktree, timeoutMs: 30_000 };
    let useTempIndexForGrep = false;

    if (!attrResult.ok) {
      if (!attrResult.unsupportedOption) {
        return { ok: false, reason: 'cannot inspect git attributes for committed merge files' };
      }
      // Fallback for older Git (< 2.40) without `check-attr --source`:
      // materialize a temporary index strictly from `cleanHead` so staged or
      // working-tree `.gitattributes` never alter attribute or grep evaluation.
      const fallback = await ensureTempIndexContext();
      if (!fallback.ok) return { ok: false, reason: fallback.reason };
      attrResult = await inspectPathAttributesChunks(
        git,
        [`--git-dir=${fallback.gitDir}`],
        paths,
        ['--cached'],
        { cwd: fallback.cwd, env: fallback.env },
      );
      if (!attrResult.ok) {
        return { ok: false, reason: 'cannot inspect git attributes from committed index' };
      }
      grepPrefix = fallback.grepPrefix;
      grepOpts = fallback.grepOpts;
      useTempIndexForGrep = true;
    }

    const runTreeGrep = async (grepArgs) => {
      if (!useTempIndexForGrep) {
        const direct = await git.runGit([...grepPrefix, ...grepArgs], grepOpts);
        if (direct && (direct.code === 0 || direct.code === 1)) return direct;
        if (!isUnsupportedGitOption(direct)) return direct;
        // Git 2.40 supports `check-attr --source` (2.40) without global
        // `--attr-source` (2.41): fall back cleanly to the target-SHA temp index.
        const fallback = await ensureTempIndexContext();
        if (!fallback.ok) return null;
        grepPrefix = fallback.grepPrefix;
        grepOpts = fallback.grepOpts;
        useTempIndexForGrep = true;
      }
      return git.runGit([...grepPrefix, ...grepArgs], grepOpts);
    };

    for (const entry of regularEntries) {
      const pathAttrs = attrResult.attrs.get(entry.path);
      if (!pathAttrs) {
        return { ok: false, reason: `missing git attributes for committed file ${entry.path}` };
      }
      if (pathAttrs.binary === 'set' || pathAttrs.merge === 'binary' || pathAttrs.merge === 'unset') {
        continue;
      }
      const sizeCheck = parseConflictMarkerSize(pathAttrs['conflict-marker-size']);
      if (!sizeCheck.ok) {
        return { ok: false, reason: `unrecognized conflict-marker-size for ${entry.path}` };
      }
      const sizeRes = await git.runGit(
        ['-C', worktree, 'cat-file', '-s', entry.dstOid],
        { cwd: worktree, timeoutMs: 30_000 },
      );
      if (!sizeRes || sizeRes.code !== 0) {
        return { ok: false, reason: `cannot stat committed blob for ${entry.path}` };
      }
      const blobBytes = Number(String(sizeRes.stdout ?? '').trim());
      if (!Number.isSafeInteger(blobBytes) || blobBytes < 0) {
        return { ok: false, reason: `invalid committed blob size for ${entry.path}` };
      }
      if (blobBytes === 0) continue;

      // Classify binary blobs directly in Git (NUL check on first 8000 bytes,
      // scoped strictly to `cleanHead`) before applying any text size cap.
      const textProbe = await runTreeGrep(['grep', '-I', '-q', '-e', '', cleanHead, '--', entry.path]);
      if (!textProbe || (textProbe.code !== 0 && textProbe.code !== 1)) {
        return { ok: false, reason: `cannot classify committed blob for ${entry.path}` };
      }
      if (textProbe.code === 1) continue; // binary blob of any size

      if (sizeCheck.size >= 3) {
        if (blobBytes > MAX_COMMITTED_TEXT_BYTES) {
          return { ok: false, reason: `committed text file ${entry.path} exceeds bounded inspection limit (${blobBytes} > ${MAX_COMMITTED_TEXT_BYTES})` };
        }
        const openPat = `${'<'.repeat(sizeCheck.size)}<*`;
        const closePat = `${'>'.repeat(sizeCheck.size)}>*`;
        const pattern = `^${openPat}( |\r?$)|^${closePat}( |\r?$)`;
        const scan = await runTreeGrep(
          ['-c', 'grep.patternType=extended', 'grep', '-I', '-q', '-E', '-e', pattern, cleanHead, '--', entry.path],
        );
        if (!scan || (scan.code !== 0 && scan.code !== 1)) {
          return { ok: false, reason: `cannot scan committed file ${entry.path} for conflict markers` };
        }
        if (scan.code === 0) {
          return { ok: false, reason: `conflict markers remain in ${entry.path}` };
        }
      } else {
        if (blobBytes > MAX_SMALL_MARKER_TEXT_BYTES) {
          return { ok: false, reason: `committed text file ${entry.path} exceeds bounded inspection limit for conflict-marker-size=${sizeCheck.size}` };
        }
        const blobRes = await git.runGit(
          ['-C', worktree, 'cat-file', 'blob', entry.dstOid],
          { cwd: worktree, timeoutMs: 30_000 },
        );
        if (!blobRes || blobRes.code !== 0 || blobRes.truncated === true) {
          return { ok: false, reason: `cannot read committed blob for ${entry.path}` };
        }
        if (hasConflictMarkers(blobRes.stdout, sizeCheck.size)) {
          return { ok: false, reason: `conflict markers remain in ${entry.path}` };
        }
      }
    }
    return { ok: true };
  } finally {
    if (tmpIndexDir) {
      await rm(tmpIndexDir, { recursive: true, force: true }).catch(error => reportFault('runtime.merge-cleanup', error));
    }
  }
}

/**
 * Is the worktree's HEAD already a valid merge commit for this node?
 * Requires positive evidence on:
 *  - expected branch (`node.git.branch`),
 *  - no open `MERGE_HEAD`, no unmerged index entries (`--diff-filter=U`),
 *  - clean working tree (`status --porcelain` empty so unstaged edits are not lost),
 *  - no deferred `missingParents` and every parent in `parentIds` has a frozen
 *    `headCommit` that is an ancestor of `HEAD`,
 *  - no conflict markers present in files touched between `baseCommit` and `HEAD`.
 */
export async function probeMergeCommit(git, store, node) {
  const worktree = node?.git?.worktreePath;
  if (typeof worktree !== 'string' || worktree === '') return { valid: false, reason: 'missing worktree' };
  try {
    if (node?.git?.branch && typeof git.branchOf === 'function') {
      const currentBranch = await git.branchOf(worktree);
      if (currentBranch !== node.git.branch) {
        return { valid: false, reason: `branch mismatch: ${currentBranch} != ${node.git.branch}` };
      }
    }
    const mergeHead = await git.runGit(['-C', worktree, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: worktree, timeoutMs: 30_000 });
    if (mergeHead.code === 0) return { valid: false, reason: 'MERGE_HEAD open' };
    const headResult = await git.runGit(['-C', worktree, 'rev-parse', 'HEAD'], { cwd: worktree, timeoutMs: 30_000 });
    if (headResult.code !== 0) return { valid: false, reason: 'HEAD unreadable' };
    const head = headResult.stdout.trim();
    if (!head) return { valid: false, reason: 'empty HEAD' };
    const unmerged = await git.runGit(['-C', worktree, 'diff', '--name-only', '--diff-filter=U'], { cwd: worktree, timeoutMs: 30_000 });
    if (unmerged.code !== 0 || unmerged.truncated === true || unmerged.stdout.trim() !== '') return { valid: false, head, reason: 'unmerged files' };
    const status = await git.runGit(['-C', worktree, 'status', '--porcelain'], { cwd: worktree, timeoutMs: 30_000 });
    if (status.code !== 0 || status.truncated === true || status.stdout.trim() !== '') return { valid: false, head, reason: 'dirty working tree' };
    if (Array.isArray(node.merge?.missingParents) && node.merge.missingParents.length > 0) {
      return { valid: false, head, reason: `missing parents not yet merged: ${node.merge.missingParents.join(', ')}` };
    }
    const parentCheck = await verifyMergeParents(git, store, node, { headRef: 'HEAD' });
    if (!parentCheck.ok) return { valid: false, head, reason: parentCheck.reason };
    const parentIds = Array.isArray(node.parentIds) ? node.parentIds : [];
    const baseRef = typeof node.git?.baseCommit === 'string' && node.git.baseCommit.trim()
      ? node.git.baseCommit.trim()
      : parentCheck.firstParentHead;
    if (parentIds.length > 0 && !baseRef) {
      return { valid: false, head, reason: 'missing baseCommit for merge verification' };
    }
    if (baseRef) {
      const cleanCheck = await verifyCommittedFilesNoConflictMarkers(git, worktree, baseRef, 'HEAD');
      if (!cleanCheck.ok) return { valid: false, head, reason: cleanCheck.reason };
    }
    return { valid: true, head };
  } catch (error) {
    return { valid: false, reason: String(error instanceof Error ? error.message : error) };
  }
}

/**
 * Merge-conflict reconciliation: inspect whether the merge worker has edited
 * conflict markers away and left the worktree ready for the Host to commit.
 * Shares `inspectUnmergedConflicts` with `finishMergeInWorktree` so binary,
 * non-text-driver, unrecognized marker-size, and modify/delete conflicts stay
 * unresolved. When `MERGE_HEAD` is absent (for example after `git merge --abort`),
 * requires positive ancestry proof for every non-deferred frozen parent and
 * clean committed files before reporting resolved.
 */
export async function mergeResolutionOf(git, node, store = null) {
  if (node.kind !== 'merge' || node.merge?.state !== 'conflict') return null;
  const worktree = node.git?.worktreePath;
  if (typeof worktree !== 'string' || worktree === '') return null;
  try {
    const inspection = await inspectUnmergedConflicts(git, worktree);
    if (!inspection.ok) return { resolved: false, conflicts: inspection.unresolved };
    if (inspection.unresolved.length > 0) return { resolved: false, conflicts: inspection.unresolved };
    const mergeHead = await git.runGit?.(['-C', worktree, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: worktree, timeoutMs: 30_000 }) ?? null;
    if (mergeHead === null) return { resolved: false, conflicts: [] };
    if (inspection.resolvedPaths.length > 0) {
      if (mergeHead.code !== 0) return { resolved: false, conflicts: [] };
      return { resolved: true, needsCommit: true };
    }
    if (mergeHead.code === 0) {
      return { resolved: true, needsCommit: true };
    }
    const parentCheck = await verifyMergeParents(git, store, node, {
      headRef: 'HEAD',
      ignoreMissingParents: true,
      requireAtLeastOne: true,
    });
    if (!parentCheck.ok) {
      return { resolved: false, conflicts: [], reason: parentCheck.reason };
    }
    const baseRef = typeof node.git?.baseCommit === 'string' && node.git.baseCommit.trim()
      ? node.git.baseCommit.trim()
      : parentCheck.firstParentHead;
    if (baseRef) {
      const cleanCheck = await verifyCommittedFilesNoConflictMarkers(git, worktree, baseRef, 'HEAD');
      if (!cleanCheck.ok) {
        return { resolved: false, conflicts: [], reason: cleanCheck.reason };
      }
    }
    return { resolved: true, needsCommit: false };
  } catch (error) {
    reportFault('runtime.merge-resolution', error);
    return null;
  }
}

export function formatLocalLeaseConstraint(node) {
  const lease = node?.lease;
  if (!lease || lease.devicePolicy || lease.placement === 'fleet') return '';
  const devices = Array.isArray(lease.deviceIds) ? lease.deviceIds.filter((id) => id !== null && id !== undefined && String(id) !== '') : [];
  if (devices.length === 0) return '';
  const prefix = lease.machineId ? `${lease.machineId}:` : '';
  const list = devices.map(id => {
    const raw = String(id);
    const local = prefix && raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
    return local.replace(/^gpu(\d+)$/, '$1');
  }).join(',');
  return `- Local accelerator lease: ONLY use leased device index(es) [${list}] (e.g. set CUDA_VISIBLE_DEVICES=${list} for NVIDIA or ROCR_VISIBLE_DEVICES=${list} alone for ROCm/DCU; never touch other devices).`;
}

export function buildMergePrompt(store, project, node, selection, remotePrompt = '', external = false) {
  const parents = (node.parentIds ?? [])
    .map((id) => store.getNode(project.id, id))
    .filter(Boolean)
    .map((parent) => ({
      id: parent.id,
      title: parent.title,
      branch: parent.git?.branch ?? null,
      headCommit: parent.git?.headCommit ?? null,
      report: parent.report?.summary ?? null,
    }));
  const state = node.merge?.state ?? 'pending';
  const custom = project.config?.prompts?.merge;
  const localLeaseLine = formatLocalLeaseConstraint(node);
  return [
    custom && custom.trim() ? custom.trim() : DEFAULT_MERGE_PROMPT,
    `Worktree: ${node.lease?.devicePolicy && node.execution?.runner === 'container' && project.config?.executionMode == null ? '/workspace' : node.git.worktreePath} (branch ${node.git.branch}). Work only inside it.`,
    external
      ? `Execution profile: ${node.execution?.profile ?? 'external'} (driver ${node.execution?.driver ?? 'unknown'}${node.execution?.model ? `, model ${node.execution.model}` : ''})`
      : `Model for this attempt: ${selection?.provider ?? 'default'}/${selection?.model ?? 'default'}${selection?.reasoningEffort ? ` (reasoning effort: ${selection.reasoningEffort})` : ''}`,
    `Parents merged into this worktree: ${JSON.stringify(parents, null, 2)}`,
    `Merge state: ${state}. Conflict files: ${JSON.stringify(node.merge?.conflictFiles ?? [])}.`,
    state === 'conflict'
      ? 'Resolve every conflict marker in the listed files. Keep the best evidence from both parents, then explain your resolution.'
      : 'The merge applied cleanly. Review the merged tree (and run a cheap check if useful), then summarize what the merge now contains.',
    'Do NOT run git commit/merge/checkout/branch/push: the Host commits the merge when the human clicks 完成合并.',
    'Read-only git commands (status/diff/log) are fine. Work only inside the worktree, do not delegate, do not ask questions.',
    'The human can send follow-up instructions in this conversation; answer concisely.',
    ...(localLeaseLine ? [localLeaseLine] : []),
    remotePrompt,
  ].join('\n');
}
