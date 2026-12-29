import { reportFault } from './observability/faults.js';
/**
 * GitEngine (M1): every Git command goes through `ctx.subprocess.spawn`.
 * The Host plugin runs unsandboxed by design (documented trust boundary); the
 * worker agents never run git write commands.
 */
import { createHash, randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { constants as fsConstants } from 'node:fs';
import { isIP } from 'node:net';
import { chmod, lstat, mkdir, open, readFile, readlink, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { dshHome } from './store.js';
import { inspectUnmergedConflicts } from './runtime/merge.js';
import { managedBranchEnv, managedTagEnv, planProjectRefs } from './lab/project-refs.js';
import { isCloudMetadataIp, isPrivateOrReservedIp, validateWebhookUrl } from './notifier.js';
import { extractGitLockPath, isGitInfraError, reclaimStaleGitLock } from './git-lock-recovery.js';

/** Structured business error carrying a stable code for HTTP envelopes. */
export class LabError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'LabError';
    this.code = code;
    this.status = status;
  }
}

const IS_WIN = process.platform === 'win32';
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const COMMIT_HASH_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const MAX_SYMLINK_HOPS = 40;

/**
 * Compare canonical paths without trimming significant whitespace/newlines.
 * NEVER rewrite `\\` to `/` on POSIX where backslash is a literal filename character.
 */
function normalizePathForCompare(value) {
  let normalized = String(value ?? '');
  if (IS_WIN) {
    normalized = normalized.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  } else {
    normalized = normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
  }
  return normalized;
}

/** Strip ONLY the single trailing line terminator emitted by line-oriented Git commands. */
function stripTrailingEol(value) {
  return String(value ?? '').replace(/\r?\n$/, '');
}

function assertCommitHash(raw, label) {
  const sha = String(raw ?? '').trim();
  if (!COMMIT_HASH_RE.test(sha)) {
    throw new LabError('git_failed', `git ${label} returned invalid commit hash: ${redactUrl(sha) || '(empty)'}`, 422);
  }
  return sha;
}

const GIT_LIMITS = {
  stdoutBytes: 2 * 1024 * 1024,
  stderrBytes: 256 * 1024,
  graceMs: 2000,
};

/** Automatic Git installation runs outside the short-lived command budget. */
const GIT_INSTALL_TIMEOUT_MS = 15 * 60_000;
const GIT_DOWNLOAD_URL = 'https://git-scm.com/downloads';
const GIT_IDENTITY = Object.freeze({ name: 'MetaInfer Research Lab', email: 'metainfer@localhost' });
const REPOS_SUBDIR = ['metainfer-research-lab', 'repos'];

// Automatic bootstrap is narrower than an explicit user commit. Limit it to
// small source/text files; never treat arbitrary data or local config as code.
const INITIAL_SOURCE = /\.(?:py|pyi|js|jsx|cjs|mjs|ts|tsx|c|h|cc|cpp|cxx|hpp|cu|cuh|rs|go|java|kt|scala|cs|swift|m|mm|r|jl|rb|php|sh|bash|ps1|sql|html|css|scss|vue|svelte|md|rst|txt)$/i;
const INITIAL_MANIFEST = /^(?:\.gitignore|Makefile|Dockerfile|LICENSE|README|package\.json|tsconfig\.json|pyproject\.toml|Cargo\.toml|go\.mod)$/i;
const INITIAL_SKIP_DIR = /^(?:node_modules|venv|__pycache__|vendor|build|dist|target|out|cache|logs?|artifacts?|checkpoints?|raw|profile|profiler|traces)$/i;
const SENSITIVE_PATH = /(?:^|[._-])(?:env|secrets?|credentials?|passwords?|passwd|tokens?|private|local|service[_-]?accounts?|api[_-]?keys?|access[_-]?keys?|id_(?:rsa|dsa|ed25519|ecdsa)|keys?|pem|p12|pfx)(?:[._-]|$)/i;
const SENSITIVE_TEXT = [
  /-----BEGIN [^-\n]*PRIVATE KEY-----/i,
  /(?:password|passwd|secret|token|api[_-]?key|access[_-]?key(?:[_-]?id)?|private[_-]?key)["']?\s*[:=]\s*["'`]?[^\s"'`]{3,}/i,
  /\b[a-z][a-z0-9+.-]{0,31}:\/\/[^\s/]+@/i,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-)[\w-]{12,}|\bBearer\s+[\w.-]{8,}/i,
];
const INITIAL_MAX_FILE_BYTES = 1024 * 1024;

function assertProjectDirectory(repoRoot) {
  if (repoRoot === path.parse(repoRoot).root || normalizePathForCompare(repoRoot) === normalizePathForCompare(homedir())) {
    throw new LabError('bad_path', '请选用独立项目目录，不能在文件系统根目录或用户主目录中自动初始化 Git。', 400);
  }
}

async function isInitialSource(repoRoot, relative, allowedDirs) {
  if (CONTROL_CHAR_RE.test(relative) || relative.includes('\ufffd')) return false;
  const parts = relative.split('/');
  const file = parts.pop();
  if (!file || (file.startsWith('.') && file !== '.gitignore') || SENSITIVE_PATH.test(file)) return false;
  if (!INITIAL_SOURCE.test(file) && !INITIAL_MANIFEST.test(file)) return false;
  let directory = repoRoot;
  for (const part of parts) {
    if (!part || part.startsWith('.') || INITIAL_SKIP_DIR.test(part) || SENSITIVE_PATH.test(part)) return false;
    directory = path.join(directory, part);
    // `ls-files --others` can descend into another repo if its .git is
    // malformed. Do not harvest it or traverse a directory symlink.
    if (!allowedDirs.has(directory)) {
      let allowed = false;
      if ((await lstat(directory)).isDirectory()) {
        try { await lstat(path.join(directory, '.git')); } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          allowed = true;
        }
      }
      allowedDirs.set(directory, allowed);
    }
    if (!allowedDirs.get(directory)) return false;
  }
  return true;
}

/** Installer executables, kept here so every host reports the same command. */
function gitInstallSpec(platform) {
  if (platform === 'win32') {
    return {
      manager: 'winget',
      command: 'winget install --id Git.Git -e --source winget',
      argv: [
        'winget', 'install', '--id', 'Git.Git', '--exact', '--source', 'winget',
        '--silent', '--disable-interactivity',
        '--accept-package-agreements', '--accept-source-agreements',
      ],
    };
  }
  if (platform === 'darwin') {
    return { manager: 'brew', command: 'brew install git', argv: ['brew', 'install', 'git'] };
  }
  if (platform === 'linux') {
    // `-n` fails instead of prompting; a password-protected sudo cannot run here.
    return { manager: 'apt-get', command: 'sudo apt-get install -y git', argv: ['sudo', '-n', 'apt-get', 'install', '-y', 'git'] };
  }
  return null;
}

/** Well-known Git locations for shells whose PATH the Host process did not inherit. */
const GIT_CANDIDATES = Object.freeze({
  win32: [
    'C:\\Program Files\\Git\\cmd\\git.exe',
    'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
    path.join(homedir(), 'AppData', 'Local', 'Programs', 'Git', 'cmd', 'git.exe'),
  ],
  darwin: ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git'],
  linux: ['/usr/bin/git', '/usr/local/bin/git', '/bin/git', path.join(homedir(), '.local', 'bin', 'git')],
});

/** @returns {string} last non-empty stderr/stdout line, for compact messages. */
function lastLine(text) {
  const lines = String(text ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
  return lines.length > 0 ? lines[lines.length - 1] : '';
}

/** @returns {boolean} whether the input is a remote repository URL. */
function isRemoteUrl(value) {
  return /^(https?:\/\/|ssh:\/\/|git:\/\/|file:\/\/|git@[^:/\s]+:)/i.test(value);
}

/** Strip credentials from anything echoed back to the browser. */
function redactUrl(text) {
  return String(text ?? '')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s]+@/gi, '$1***@')
    .replace(/(^|[\s'"(])[^\s/:@]+:[^\s/@]+@([^:/\s]+:)/gi, '$1***@$2');
}

/**
 * Reject embedded credentials in remote URLs:
 * - HTTP(S): reject ANY embedded userinfo (both `user:pass@` and single `token@`).
 * - Other schemes (`ssh://`, `git://`, `file://`): allow plain usernames like
 *   `ssh://git@host/repo.git`, but reject embedded passwords (`user:pass@`).
 * - SCP-style (`user:pass@host:repo.git`): reject embedded passwords.
 */
function assertNoUrlCredentials(url) {
  if (typeof url !== 'string' || !url.trim() || CONTROL_CHAR_RE.test(url) || url.startsWith('-')) {
    throw new LabError('remote_invalid', 'invalid repository URL', 400);
  }
  if (
    /^https?:\/\/[^\s/]*@/i.test(url)
    || /^[a-z][a-z0-9+.-]*:\/\/[^\s/@]*:[^\s/]*@/i.test(url)
    || /^[^\s/:@]+:[^\s/@]*@[^:/\s]+:/i.test(url)
  ) {
    throw new LabError(
      'remote_credentials_rejected',
      'the repository URL must not embed credentials; configure Git credentials locally instead',
      400,
    );
  }
}

function assertSafeGitArg(value, label, code = 'bad_request', { allowWhitespace = false } = {}) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new LabError(code, `${label} is required`, 400);
  }
  if (CONTROL_CHAR_RE.test(value)) {
    throw new LabError(code, `invalid ${label}: control characters are not allowed`, 400);
  }
  const trimmed = value.trim();
  if (trimmed.startsWith('-')) {
    throw new LabError(code, `invalid ${label}: must not start with '-'`, 400);
  }
  if (!allowWhitespace && /\s/.test(trimmed)) {
    throw new LabError(code, `invalid ${label}: whitespace is not allowed`, 400);
  }
  return trimmed;
}

function assertSafeBranch(value, label = 'branch', code = 'bad_branch') {
  const trimmed = assertSafeGitArg(value, label, code);
  if (trimmed.includes('..') || trimmed.includes('@{') || /[~^:\\*?[]/.test(trimmed) || trimmed.endsWith('/') || trimmed.endsWith('.lock') || trimmed === '@') {
    throw new LabError(code, `invalid ${label}: ${trimmed}`, 400);
  }
  return trimmed;
}

function assertSafeCommit(value, label = 'commit', code = 'bad_request') {
  return assertSafeGitArg(value, label, code);
}

function assertSafePushRef(value) {
  const ref = assertSafeGitArg(value, 'push ref', 'bad_request');
  if (ref.startsWith('+') || ref.startsWith(':')) {
    throw new LabError('bad_request', `unsafe push refspec rejected: ${ref}`, 400);
  }
  const parts = ref.split(':');
  if (parts.length > 2) {
    throw new LabError('bad_request', `invalid push refspec: ${ref}`, 400);
  }
  for (const part of parts) {
    if (!part || part.startsWith('+') || part.startsWith('-')) {
      throw new LabError('bad_request', `unsafe push refspec rejected: ${ref}`, 400);
    }
    assertSafeBranch(part, 'push ref', 'bad_request');
  }
  return ref;
}

function assertSafePushRemote(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new LabError('bad_request', 'remote is required', 400);
  }
  if (CONTROL_CHAR_RE.test(value)) {
    throw new LabError('bad_request', 'invalid remote: control characters are not allowed', 400);
  }
  if (value.startsWith('-') || value.trim().startsWith('-')) {
    throw new LabError('bad_request', "invalid remote: must not start with '-'", 400);
  }
  // Distinguish local absolute filesystem paths (which may legitimately contain
  // spaces, e.g. `/tmp/my bare repo.git`) from Git remote names and remote URLs.
  if (path.isAbsolute(value)) {
    return value;
  }
  const remote = assertSafeGitArg(value, 'remote', 'bad_request');
  if (isRemoteUrl(remote) || /^[^\s/:@]+:[^\s/@]*@[^:/\s]+:/i.test(remote)) {
    assertNoUrlCredentials(remote);
  }
  return remote;
}

function assertSafeWorktreePath(value) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.includes('\0')) {
    throw new LabError('bad_path', 'node.git.worktreePath is required', 400);
  }
  if (value.startsWith('-')) {
    throw new LabError('bad_path', "invalid node.git.worktreePath: must not start with '-'", 400);
  }
  return value;
}

/**
 * Distinguish a completely omitted project context (backward-compatible
 * standalone repo-root calls like `{ config: { diskPolicy } }`) from an
 * explicit project/repo context (`project.repo` present or `project.id` set).
 * Any explicit project context with a missing, empty, or non-string
 * `project.repo.path` is rejected before any Git write instead of silently
 * downgrading to standalone mode.
 */
function extractManagedRepoPath(project) {
  if (project === null || project === undefined) {
    return { managed: false, repoPath: null };
  }
  if (typeof project !== 'object') {
    throw new LabError('bad_path', 'project must be an object when provided', 400);
  }
  const hasRepoField = Object.prototype.hasOwnProperty.call(project, 'repo') && project.repo !== undefined;
  const hasProjectIdentity = typeof project.id === 'string' && project.id.trim().length > 0;
  if (!hasRepoField && !hasProjectIdentity) {
    return { managed: false, repoPath: null };
  }
  const rawPath = project.repo?.path;
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0 || rawPath.includes('\0')) {
    throw new LabError('bad_path', 'project.repo.path must be a non-empty path string', 400);
  }
  return { managed: true, repoPath: rawPath };
}

function splitOsPath(rawPath, isWin = IS_WIN) {
  if (isWin) {
    const parsed = path.win32.parse(rawPath);
    const root = parsed.root;
    const rest = root ? rawPath.slice(root.length) : rawPath;
    const hadTrailingSep = /[\\/]+$/.test(rest);
    const segments = rest.split(/[\\/]+/).filter(Boolean);
    return { root, segments, hadTrailingSep };
  }
  const isAbs = rawPath.startsWith('/');
  const root = isAbs ? '/' : '';
  const rest = isAbs ? rawPath.slice(1) : rawPath;
  const hadTrailingSep = rest.endsWith('/');
  // POSIX: ONLY '/' separates components; '\\' is a literal filename character.
  const segments = rest.split('/').filter(Boolean);
  return { root, segments, hadTrailingSep };
}

function appendSegment(base, seg, isWin = IS_WIN) {
  if (isWin) return path.win32.join(base, seg);
  return base === '/' ? `/${seg}` : `${base}/${seg}`;
}

function isLosslessUtf8String(str) {
  return typeof str === 'string' && Buffer.from(str, 'utf8').toString('utf8') === str;
}

function decodeLosslessUtf8Path(rawBuf) {
  if (!Buffer.isBuffer(rawBuf) || rawBuf.includes(0)) return null;
  const text = rawBuf.toString('utf8');
  return Buffer.from(text, 'utf8').equals(rawBuf) ? text : null;
}

/**
 * Exact OS component-by-component path resolver:
 * - Resolves every symlink component BEFORE applying any following `..`
 *   (matching kernel `path_lookupat` semantics, never lexically collapsing `..`).
 * - Never treats `\\` as a separator on POSIX.
 * - Rejects non-lossless UTF-8 bytes in symlink targets or unpaired UTF-16
 *   surrogates in source paths (preserving legitimate U+FFFD filenames).
 * - On `ENOENT`, NEVER falls back to `path.resolve` over missing intermediate
 *   components (so `tmp/missing/../ok` reports `invalidIntermediate: true` and
 *   cannot match `tmp/ok`).
 * - Propagates non-ENOENT errors (`EACCES`, `ENOTDIR`, `ELOOP`, ...) instead
 *   of guessing.
 */
async function resolvePathByComponents(rawPath, { allowMissingLeaf = false, allowMissingTail = false } = {}) {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.trim().length === 0 || rawPath.includes('\0') || !isLosslessUtf8String(rawPath)) {
    throw new LabError('bad_path', 'path must be a non-empty lossless UTF-8 string without NUL', 400);
  }
  const input = rawPath;
  const { root, segments, hadTrailingSep } = splitOsPath(input, IS_WIN);
  let current = root || (await realpath(process.cwd()));
  const stack = [...segments].reverse();
  let hops = 0;

  while (stack.length > 0) {
    const seg = stack.pop();
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      current = IS_WIN ? path.win32.dirname(current) : path.posix.dirname(current);
      continue;
    }
    const nextPath = appendSegment(current, seg, IS_WIN);
    let info;
    try {
      info = await lstat(nextPath);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      const remaining = [];
      while (stack.length > 0) {
        const rem = stack.pop();
        if (rem) remaining.push(rem);
      }
      if (remaining.length === 0) {
        if (allowMissingLeaf || allowMissingTail) {
          return { resolvedPath: nextPath, exists: false, invalidIntermediate: false, linfo: null };
        }
        throw error;
      }
      if (!allowMissingTail) {
        return { resolvedPath: null, exists: false, invalidIntermediate: true, linfo: null };
      }
      for (const rem of remaining) {
        if (rem === '.' || rem === '..') {
          return { resolvedPath: null, exists: false, invalidIntermediate: true, linfo: null };
        }
      }
      let tailPath = nextPath;
      for (const rem of remaining) {
        tailPath = appendSegment(tailPath, rem, IS_WIN);
      }
      return { resolvedPath: tailPath, exists: false, invalidIntermediate: false, linfo: null };
    }

    if (info.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) {
        const loopErr = new Error(`too many symbolic links resolving ${input}`);
        loopErr.code = 'ELOOP';
        throw loopErr;
      }
      const linkTarget = IS_WIN
        ? await readlink(nextPath)
        : decodeLosslessUtf8Path(await readlink(nextPath, 'buffer'));
      if (linkTarget === null || !isLosslessUtf8String(linkTarget)) {
        throw new LabError('bad_path', `symlink target at ${nextPath} is not lossless UTF-8`, 400);
      }
      const parsedLink = splitOsPath(linkTarget, IS_WIN);
      if (parsedLink.root) {
        current = parsedLink.root;
      }
      for (let i = parsedLink.segments.length - 1; i >= 0; i -= 1) {
        stack.push(parsedLink.segments[i]);
      }
      continue;
    }

    if (!info.isDirectory()) {
      if (stack.length > 0 || hadTrailingSep) {
        const err = new Error(`not a directory: ${nextPath}`);
        err.code = 'ENOTDIR';
        throw err;
      }
      return { resolvedPath: nextPath, exists: true, invalidIntermediate: false, linfo: info };
    }

    current = nextPath;
  }

  const finalInfo = await lstat(current);
  return { resolvedPath: current, exists: true, invalidIntermediate: false, linfo: finalInfo };
}

/**
 * Resolve an existing filesystem path strictly: NEVER returns null, NEVER
 * falls back to `process.cwd()` on empty/null/undefined input, and rejects
 * missing intermediates or non-directories when `requireDirectory` is true.
 */
async function resolveExistingPathStrict(targetPath, { requireDirectory = false } = {}) {
  const res = await resolvePathByComponents(targetPath, { allowMissingLeaf: false, allowMissingTail: false });
  if (!res || !res.exists || res.invalidIntermediate || !res.resolvedPath) {
    throw new LabError('bad_path', `path does not exist or has missing intermediate component: ${targetPath}`, 400);
  }
  if (requireDirectory && !res.linfo?.isDirectory()) {
    throw new LabError('bad_path', `path must be a directory: ${targetPath}`, 400);
  }
  return res.resolvedPath;
}

/**
 * Parse `git worktree list --porcelain -z` without line-splitting or path
 * trimming so paths with spaces, quotes, UTF-8, or embedded newlines stay exact.
 */
function parseWorktreeListPorcelainZ(stdout) {
  const tokens = String(stdout ?? '').split('\u0000');
  const entries = [];
  let current = null;
  for (const token of tokens) {
    if (token === '') {
      if (current && current.path) {
        entries.push({ ...current, isMain: entries.length === 0 });
      }
      current = null;
      continue;
    }
    if (token.startsWith('worktree ')) {
      if (current && current.path) {
        entries.push({ ...current, isMain: entries.length === 0 });
      }
      current = { path: token.slice('worktree '.length), head: null, branch: null, bare: false, detached: false, prunable: false };
    } else if (current) {
      if (token.startsWith('HEAD ')) current.head = token.slice('HEAD '.length);
      else if (token.startsWith('branch ')) current.branch = token.slice('branch '.length);
      else if (token === 'bare') current.bare = true;
      else if (token === 'detached') current.detached = true;
      else if (token === 'locked' || token.startsWith('locked ')) current.locked = true;
      else if (token === 'prunable' || token.startsWith('prunable ')) current.prunable = true;
    }
  }
  if (current && current.path) {
    entries.push({ ...current, isMain: entries.length === 0 });
  }
  return entries;
}

/**
 * Fallback parser for `git worktree list --porcelain` on Git < 2.36 (e.g.
 * Ubuntu 22.04 Git 2.34.1) which does not support `-z` on `worktree list`.
 * Does not trim trailing spaces on `worktree <path>` lines.
 */
function parseWorktreeListPorcelainLines(stdout) {
  const lines = String(stdout ?? '').split('\n');
  const entries = [];
  let current = null;
  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      if (current && current.path) {
        entries.push({ ...current, isMain: entries.length === 0 });
      }
      current = null;
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (current && current.path) {
        entries.push({ ...current, isMain: entries.length === 0 });
      }
      current = { path: line.slice('worktree '.length), head: null, branch: null, bare: false, detached: false, prunable: false };
    } else if (current) {
      if (line.startsWith('HEAD ')) current.head = line.slice('HEAD '.length);
      else if (line.startsWith('branch ')) current.branch = line.slice('branch '.length);
      else if (line === 'bare') current.bare = true;
      else if (line === 'detached') current.detached = true;
      else if (line === 'locked' || line.startsWith('locked ')) current.locked = true;
      else if (line === 'prunable' || line.startsWith('prunable ')) current.prunable = true;
    }
  }
  if (current && current.path) {
    entries.push({ ...current, isMain: entries.length === 0 });
  }
  return entries;
}

/** A readable, collision-resistant cache directory name for one remote URL. */
function cacheDirName(url) {
  const digest = createHash('sha256').update(url).digest('hex').slice(0, 12);
  const readable = url
    .replace(/^[a-z][a-z0-9+.-]*:\/\/(?:[^/\s]+@)?/i, '')
    .replace(/^[^\s/:@]+@/, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'repo';
  return `${readable}-${digest}`;
}


/**
 * Create the GitEngine bound to one Host context.
 * @param ctx Cordis context with `subprocess` injected.
 * @param {{platform?: string, reposRoot?: string, gitExecutable?: string}} [options]
 *   test seams: the platform decides the installer, the cache root keeps tests
 *   out of the real DSH home, and the executable lets a test hide Git.
 */
export function createGitEngine(ctx, options = {}) {
  const platform = options.platform ?? process.platform;
  const reposRoot = options.reposRoot ?? path.join(dshHome(), ...REPOS_SUBDIR);
  let gitExecutable = options.gitExecutable ?? 'git';

  /**
   * Run one process with a bounded deadline and collected output.
   * @param {string[]} argv executable and arguments.
   * @param {{cwd: string, timeoutMs?: number, env?: NodeJS.ProcessEnv}} options
   * @returns {Promise<{code: number|null, stdout: string, stderr: string, timedOut: boolean, truncated: boolean}>}
   */
  async function runProcess(argv, options) {
    const cwd = options?.cwd ?? process.cwd();
    const timeoutMs = options?.timeoutMs ?? 20_000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`command timeout after ${timeoutMs}ms`)), timeoutMs);
    try {
      let handle;
      try {
        handle = ctx.subprocess.spawn({
          argv,
          cwd,
          // DSH's subprocess provider merges explicit overrides with its
          // scrubbed parent env. Passing process.env here would undo that scrub.
          ...(options?.env ? { env: { ...options.env } } : {}),
          stdio: {
            stdin: 'ignore',
            stdout: { maxBytes: GIT_LIMITS.stdoutBytes },
            stderr: { maxBytes: GIT_LIMITS.stderrBytes },
          },
          graceMs: GIT_LIMITS.graceMs,
          signal: controller.signal,
        });
      } catch (spawnError) {
        // Some Hosts throw synchronously for a missing executable ("spawn git
        // ENOENT") instead of rejecting the done promise. Report it as a normal
        // failed process so detection can fall through to the install paths and
        // the caller gets an actionable git_missing instead of a raw ENOENT.
        return {
          code: null,
          stdout: '',
          stderr: spawnError instanceof Error ? spawnError.message : String(spawnError),
          timedOut: false,
          truncated: false,
        };
      }
      let outcome;
      try {
        outcome = await handle.done;
      } catch (error) {
        return {
          code: null,
          stdout: '',
          stderr: error instanceof Error ? error.message : String(error),
          timedOut: controller.signal.aborted,
          truncated: false,
        };
      }
      const stdoutRead = handle.collected.stdout?.readFrom(0);
      const stdout = stdoutRead?.text ?? '';
      const stderr = handle.collected.stderr?.readFrom(0).text ?? '';
      return {
        code: outcome.exitCode,
        stdout,
        stderr,
        timedOut: controller.signal.aborted,
        truncated: Boolean(stdoutRead?.lossy),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Run git with a bounded deadline and collected output.
   * @param {string[]} args git arguments (without the leading "git").
   * @param {{cwd: string, timeoutMs?: number, env?: NodeJS.ProcessEnv}} options
   * @returns {Promise<{code: number|null, stdout: string, stderr: string, timedOut: boolean, truncated: boolean}>}
   */
  async function runGit(args, options) {
    // Resolve Git lazily on the first call. A Host can start before Git is on
    // PATH (e.g. a user-local install under ~/.local/bin that only the
    // candidate probe finds). Worktree creation and post-restart cleanup call
    // runGit directly; if no earlier gitInfo/prepareRepo call happened to
    // probe first, they used to fail with git_missing and leave interrupted
    // nodes holding their Host budget/ownership indefinitely.
    if (gitExecutable === 'git') await detectGit();
    const res = await runProcess([gitExecutable, ...args], options);
    if (res && res.code !== 0 && !res.timedOut) {
      const lockPath = extractGitLockPath(res.stderr);
      if (lockPath) {
        const dashC = Array.isArray(args) && args[0] === '-C' && typeof args[1] === 'string' ? args[1] : null;
        const repoOrWorktreePath = dashC || options?.cwd || null;
        if (repoOrWorktreePath) {
          const reclaimed = await reclaimStaleGitLock({ lockPath, repoOrWorktreePath }).catch(() => ({ reclaimed: false }));
          if (reclaimed?.reclaimed) {
            return runProcess([gitExecutable, ...args], options);
          }
        }
      }
    }
    return res;
  }

  function assertGitResult(result, label, {
    allowNonZero = false,
    allowTruncated = false,
    code = 'git_failed',
    status = 422,
  } = {}) {
    if (result.timedOut) {
      throw new LabError('git_timeout', `git ${label} timed out`, 504);
    }
    if (result.code === null) {
      throw new LabError(
        'git_missing',
        `Git is not available to the DSH process (${redactUrl(result.stderr.trim()) || 'spawn failed'}); install Git or start DSH from a shell where "git" is on PATH`,
        422,
      );
    }
    if (!allowTruncated && result.truncated) {
      throw new LabError('git_output_truncated', `git ${label} output exceeded limit and was truncated`, 422);
    }
    if (!allowNonZero && result.code !== 0) {
      const effectiveCode = code === 'git_failed' && isGitInfraError(result.stderr) ? 'git_infra_error' : code;
      throw new LabError(effectiveCode, redactUrl(result.stderr.trim()) || `git ${label} failed`, status);
    }
    return result;
  }

  async function gitText(args, options) {
    const result = await runGit(args, options);
    assertGitResult(result, args[0] === '-C' ? (args[2] ?? 'git') : (args[0] ?? 'git'));
    return result.stdout.trim();
  }

  /**
   * Read the version of one executable, or null when it cannot run.
   * @param {string} executable
   * @returns {Promise<string|null>}
   */
  async function versionOf(executable) {
    const result = await runProcess([executable, '--version'], { cwd: tmpdir(), timeoutMs: 10_000 });
    if (result.timedOut || result.code !== 0) return null;
    const match = /git version\s+(\S+)/i.exec(result.stdout.trim());
    return match ? match[1] : (result.stdout.trim() || 'unknown');
  }

  /**
   * Locate Git: PATH first, then the well-known install locations. The Host
   * process may have started before Git was installed, so every call re-probes.
   * @returns {Promise<string|null>} version when Git is usable.
   */
  async function detectGit() {
    const direct = await versionOf(gitExecutable);
    if (direct !== null) return direct;
    for (const candidate of GIT_CANDIDATES[platform] ?? []) {
      const version = await versionOf(candidate);
      if (version !== null) {
        gitExecutable = candidate;
        return version;
      }
    }
    return null;
  }

  /** @returns {Promise<string>} Git version, or a `git_missing` LabError. */
  async function requireGit() {
    const version = await detectGit();
    if (version === null) {
      throw new LabError('git_missing', '未找到 Git。请先在运行 MetaInfer 的机器上安装 Git，并确认 PATH 中可执行 git --version 后重试。', 422);
    }
    return version;
  }

  /**
   * Host facts for the wizard: whether Git is usable and how to install it.
   * @returns {Promise<object>}
   */
  async function gitInfo() {
    const version = await detectGit();
    const spec = gitInstallSpec(platform);
    return {
      available: version !== null,
      version,
      platform,
      manager: spec === null ? null : spec.manager,
      installCommand: spec === null ? null : spec.command,
      downloadUrl: GIT_DOWNLOAD_URL,
    };
  }

  async function gitPathText(args, options) {
    const result = await runGit(args, options);
    assertGitResult(result, args[0] === '-C' ? (args[2] ?? 'git') : (args[0] ?? 'git'));
    return stripTrailingEol(result.stdout);
  }

  async function readOptionalGitConfig(args, cwd, label, timeoutMs = 30_000) {
    const res = await runGit(args, { cwd, timeoutMs });
    assertGitResult(res, label, { allowNonZero: true });
    if (res.code === 0) return res.stdout.trim();
    if (res.code === 1) return '';
    throw new LabError('git_failed', redactUrl(res.stderr.trim()) || `git ${label} failed (exit ${res.code})`, 422);
  }

  async function gitCommonDirOf(repoPath) {
    const realRepo = await resolveExistingPathStrict(repoPath);
    const raw = await gitPathText(['-C', realRepo, 'rev-parse', '--git-common-dir'], { cwd: realRepo });
    const abs = path.isAbsolute(raw) ? raw : path.join(realRepo, raw);
    return resolveExistingPathStrict(abs);
  }

  let worktreeListSupportsZ = null;

  async function listWorktrees(repoRoot) {
    if (worktreeListSupportsZ !== false) {
      const probe = await runGit(['-C', repoRoot, 'worktree', 'list', '--porcelain', '-z'], { cwd: repoRoot, env: { LC_ALL: 'C' } });
      if (probe.code === 0) {
        assertGitResult(probe, 'worktree list', { allowTruncated: false });
        worktreeListSupportsZ = true;
        return parseWorktreeListPorcelainZ(probe.stdout);
      }
      if (!/unknown (?:switch|option)[^a-zA-Z0-9]*z/i.test(String(probe.stderr ?? ''))) {
        assertGitResult(probe, 'worktree list', { allowTruncated: false });
      }
      worktreeListSupportsZ = false;
    }
    const fallback = await runGit(['-C', repoRoot, 'worktree', 'list', '--porcelain'], { cwd: repoRoot });
    assertGitResult(fallback, 'worktree list', { allowTruncated: false });
    return parseWorktreeListPorcelainLines(fallback.stdout);
  }

  /**
   * Return the facts the wizard needs for an already prepared repository.
   * @param {string} repoRoot absolute repository root.
   * @param {object} [extra] caller-specific fields (`prepared`, `remote`, ...).
   * @returns {Promise<object>}
   */
  async function describeRepo(repoRoot, extra = {}) {
    const bare = await gitText(['-C', repoRoot, 'rev-parse', '--is-bare-repository'], { cwd: repoRoot });
    if (bare === 'true') throw new LabError('bare', 'bare repositories are not supported', 422);

    const gitDir = await gitPathText(['-C', repoRoot, 'rev-parse', '--absolute-git-dir'], { cwd: repoRoot });

    const branchOut = await gitText(
      ['-C', repoRoot, 'for-each-ref', '--format=%(refname:short)', '--', 'refs/heads'],
      { cwd: repoRoot },
    );
    const branches = branchOut.split('\n').map((line) => line.trim()).filter(Boolean);

    let defaultBranch;
    const sym = await runGit(['-C', repoRoot, 'symbolic-ref', '--short', 'HEAD'], { cwd: repoRoot });
    assertGitResult(sym, 'symbolic-ref', { allowNonZero: true });
    if (sym.code === 0 && sym.stdout.trim()) {
      defaultBranch = sym.stdout.trim();
    } else {
      defaultBranch = branches[0];
    }
    if (!defaultBranch) throw new LabError('no_commits', 'repository has no branch to start from', 422);

    // `--quiet` makes an unborn HEAD a plain non-zero exit; without it Git
    // prints "fatal: Needed a single revision", which is not a usable message.
    const head = await runGit(['-C', repoRoot, 'rev-parse', '--quiet', '--verify', `${defaultBranch}^{commit}`], { cwd: repoRoot });
    assertGitResult(head, 'rev-parse HEAD', { allowNonZero: true });
    if (head.code !== 0) throw new LabError('no_commits', 'repository has no commits yet', 422);
    const baseCommit = assertCommitHash(head.stdout, 'rev-parse HEAD');
    const status = await runGit(['-C', repoRoot, '--no-optional-locks', 'status', '--porcelain'], { cwd: repoRoot });
    assertGitResult(status, 'status', { allowTruncated: false });

    return {
      repoRoot,
      gitDir,
      branches,
      defaultBranch,
      baseCommit,
      dirty: status.stdout.trim().length > 0,
      ...extra,
    };
  }

  /**
   * Validate a repository path and return the info needed by the wizard.
   * Read-only: it never initialises or clones anything.
   * @param {unknown} rawPath absolute path supplied by the user.
   * @returns {Promise<object>} repository facts.
   */
  async function validateRepo(rawPath) {
    const candidate = typeof rawPath === 'string' ? rawPath.trim() : '';
    if (!candidate) throw new LabError('bad_path', 'repoPath is required', 400);
    if (!path.isAbsolute(candidate)) throw new LabError('bad_path', 'repoPath must be an absolute path', 400);
    if (/[\0\r\n]/.test(candidate)) throw new LabError('bad_path', 'invalid repoPath', 400);
    await requireGit();

    return prepareLocal(candidate, { preview: true, strict: true });
  }

  /** @returns {Promise<boolean>} whether HEAD resolves to a valid commit hash. */
  async function hasCommit(repoRoot) {
    const head = await runGit(['-C', repoRoot, 'rev-parse', '--quiet', '--verify', 'HEAD'], { cwd: repoRoot });
    assertGitResult(head, 'rev-parse HEAD', { allowNonZero: true });
    if (head.code === 0) {
      assertCommitHash(head.stdout, 'rev-parse HEAD');
      return true;
    }
    if (head.code === 1) return false;
    throw new LabError('git_failed', redactUrl(head.stderr.trim()) || `git rev-parse HEAD failed (exit ${head.code})`, 422);
  }

  async function assertEmptyIndex(repoRoot) {
    // Includes intent-to-add entries, which `diff --cached` can miss.
    const staged = await runGit(['-C', repoRoot, 'ls-files', '--cached', '-z'], { cwd: repoRoot });
    assertGitResult(staged, 'ls-files --cached', { code: 'repo_init_failed' });
    if (staged.stdout) {
      throw new LabError('repo_index_not_empty', '仓库还没有提交，但暂存区已有文件。请先自行提交或取消暂存，再创建项目。', 409);
    }
  }

  function pendingRepo(repoRoot, defaultBranch, prepared) {
    return {
      repoRoot, gitDir: path.join(repoRoot, '.git'), prepared, remote: null,
      needsInit: true, initialized: false, branches: [defaultBranch], defaultBranch, baseCommit: null, dirty: false,
    };
  }

  // Git handles .gitignore, global excludes and embedded repositories. Never
  // recursively add a directory, follow file symlinks, or submit a pathspec glob.
  async function initialSources(repoRoot) {
    const listed = await runGit(['-C', repoRoot, 'ls-files', '--others', '--exclude-standard', '-z'], { cwd: repoRoot, timeoutMs: 60_000 });
    assertGitResult(listed, 'ls-files --others', { code: 'repo_init_failed' });
    const paths = listed.stdout.split('\0').filter(Boolean);
    const sources = new Map();
    const allowedDirs = new Map();
    const format = await gitText(['-C', repoRoot, 'rev-parse', '--show-object-format'], { cwd: repoRoot });
    for (const relative of paths) {
      if (!await isInitialSource(repoRoot, relative, allowedDirs)) continue;
      const file = path.join(repoRoot, relative);
      const info = await lstat(file);
      if (!info.isFile() || info.size > INITIAL_MAX_FILE_BYTES) continue;
      const contents = await readFile(file);
      const text = decodeLosslessUtf8Path(contents);
      if (contents.length > INITIAL_MAX_FILE_BYTES || text === null || SENSITIVE_TEXT.some((pattern) => pattern.test(text))) continue;
      // Check the exact bytes Git staged below, not just the pathname we saw.
      const sha = createHash(format).update(`blob ${contents.length}\0`).update(contents).digest('hex');
      sources.set(relative, sha);
    }
    return { sources, skippedFiles: paths.length - sources.size };
  }

  /** Publish only a vetted initial tree. Do not let `git commit` consume a
   * user's index or accidentally append to a concurrently created branch. */
  async function ensureInitialCommit(repoRoot, { preview = false, baseBranch, includeSource = false, allowBranchSwitch = false } = {}) {
    if (await hasCommit(repoRoot)) return { initialized: false, skippedFiles: 0 };
    if (includeSource) assertProjectDirectory(repoRoot);
    await assertEmptyIndex(repoRoot);
    const cwd = { cwd: repoRoot };
    const refs = await gitText(['-C', repoRoot, 'for-each-ref', '--count=1', '--format=%(refname)'], cwd);
    const ref = await gitText(['-C', repoRoot, 'symbolic-ref', 'HEAD'], cwd);
    if (refs || !ref.startsWith('refs/heads/')) {
      throw new LabError('no_commits', '当前分支没有提交，但仓库已有其他引用。请切换到已有提交的分支后重试。', 422);
    }
    let branch = assertSafeBranch(ref.slice('refs/heads/'.length));
    let targetRef = ref;
    if (baseBranch && branch !== baseBranch) {
      if (!allowBranchSwitch) throw new LabError('bad_branch', `仓库尚无提交，请使用当前分支 ${branch}。`, 422);
      const wanted = assertSafeBranch(baseBranch, 'baseBranch', 'bad_branch');
      if (!preview) {
        const sym = await runGit(['-C', repoRoot, 'symbolic-ref', 'HEAD', `refs/heads/${wanted}`], cwd);
        assertGitResult(sym, 'symbolic-ref HEAD', { code: 'bad_branch' });
      }
      branch = wanted;
      targetRef = `refs/heads/${wanted}`;
    }
    const gitDir = path.join(repoRoot, '.git');
    if (!(await lstat(gitDir)).isDirectory()) {
      throw new LabError('repo_init_failed', '仅支持为普通本地仓库自动创建首次提交。请先手动提交后重试。', 422);
    }
    if (preview) return pendingRepo(repoRoot, branch, 'existing');

    // Lock the real index before rechecking it. All staging uses a fresh index
    // so failures cannot leave the user's files partially staged.
    const index = path.join(gitDir, 'index');
    const tempIndex = path.join(gitDir, `metainfer-index-${randomUUID()}`);
    const pathspec = `${tempIndex}.paths`;
    const lock = await open(`${index}.lock`, 'wx').catch((error) => {
      throw new LabError('repo_init_failed', `无法锁定 Git 暂存区（${error.code}）。请检查目录权限或等待其他 Git 操作完成。`, 409);
    });
    try {
      await assertEmptyIndex(repoRoot);
      const { sources, skippedFiles } = includeSource ? await initialSources(repoRoot) : { sources: new Map(), skippedFiles: 0 };
      const cmd = ['-C', repoRoot, '-c', `core.hooksPath=${tempIndex}.no-hooks`];
      const opts = { cwd: repoRoot, env: { GIT_INDEX_FILE: tempIndex }, timeoutMs: 120_000 };
      if (sources.size) {
        await writeFile(pathspec, [...sources.keys()].join('\0') + '\0', { flag: 'wx', mode: 0o600 });
        await gitText([...cmd, '-c', 'core.autocrlf=false', '--literal-pathspecs', 'add', `--pathspec-from-file=${pathspec}`, '--pathspec-file-nul'], opts);
        const staged = await runGit([...cmd, 'ls-files', '--stage', '-z'], opts);
        assertGitResult(staged, 'ls-files --stage', { code: 'repo_init_failed' });
        const entries = staged.stdout.split('\0').filter(Boolean);
        if (entries.length !== sources.size || entries.some((entry) => {
          const match = /^100(?:644|755) ([0-9a-f]+) 0\t(.+)$/.exec(entry);
          return !match || sources.get(match[2]) !== match[1];
        })) throw new LabError('repo_init_failed', '文件在准备期间发生变化或被 Git 过滤器转换，未创建提交。请检查后重试。', 409);
      } else {
        await gitText([...cmd, 'read-tree', '--empty'], opts);
      }
      const identity = [];
      for (const key of ['name', 'email']) {
        const value = await readOptionalGitConfig(['-C', repoRoot, 'config', '--local', '--get', `user.${key}`], repoRoot, `config user.${key}`);
        identity.push('-c', `user.${key}=${value || GIT_IDENTITY[key]}`);
      }
      const tree = assertCommitHash(await gitText([...cmd, 'write-tree'], opts), 'write-tree');
      const commit = assertCommitHash(await gitText([
        ...cmd, ...identity, '-c', 'commit.gpgsign=false', 'commit-tree', tree, '-m', 'Initialize MetaInfer project',
      ], opts), 'commit-tree');
      // The all-zero expected object ID permits creation only, never overwrite.
      await gitText([...cmd, 'update-ref', '--no-deref', targetRef, commit, '0'.repeat(commit.length)], opts);
      await rename(tempIndex, index);
      return { initialized: true, skippedFiles };
    } finally {
      await lock.close();
      await Promise.all([`${index}.lock`, tempIndex, pathspec].map((file) => rm(file, { force: true })));
    }
  }

  /** Inspect or bootstrap a local directory; only explicit non-preview preparation writes. */
  async function prepareLocal(candidate, { preview = false, strict = false, baseBranch, createIfMissing = false, allowNestedRepo = false } = {}) {
    if (/[\0\r\n]/.test(candidate)) throw new LabError('bad_path', 'invalid repoPath', 400);
    let info = null;
    try { info = await stat(candidate); } catch (err) {
      if (err?.code === 'ENOENT') info = null;
      else throw new LabError('bad_path', err?.message || `cannot access directory: ${candidate}`, 400);
    }
    if (info === null) {
      if (strict || createIfMissing !== true) {
        throw new LabError('repo_not_found', `directory not found: ${candidate}`, 404);
      }
      const targetDir = path.resolve(candidate);
      assertProjectDirectory(targetDir);
      if (allowNestedRepo !== true) {
        // Walk up to the nearest existing ancestor so we never create a stray
        // empty directory inside a parent Git repo before rejecting it.
        let anc = path.dirname(targetDir);
        while (anc && anc !== path.dirname(anc)) {
          try {
            const st = await stat(anc);
            if (st.isDirectory()) break;
          } catch { /* keep walking up */ }
          anc = path.dirname(anc);
        }
        if (anc) {
          const ancTop = await runGit(['-C', anc, 'rev-parse', '--show-toplevel'], { cwd: anc });
          if (ancTop.code === 0 && ancTop.stdout.trim()) {
            throw new LabError(
              'repo_not_root',
              `${candidate} is inside existing repository ${stripTrailingEol(ancTop.stdout)}; select the repository root or enable allowNestedRepo`,
              422,
            );
          }
        }
      }
      const branch = assertSafeBranch(baseBranch || 'main', 'baseBranch', 'bad_branch');
      const checked = await runGit(['check-ref-format', '--branch', branch], { cwd: tmpdir() });
      assertGitResult(checked, 'check-ref-format', { code: 'bad_branch' });
      if (preview) {
        return { ...pendingRepo(targetDir, branch, 'local-create'), needsMkdir: true };
      }
      await mkdir(targetDir, { recursive: true });
      info = await stat(targetDir);
    }
    if (!info.isDirectory()) throw new LabError('bad_path', 'repoPath must be a directory', 400);

    const repoRoot = await resolveExistingPathStrict(candidate, { requireDirectory: true });
    const redirect = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_NAMESPACE']
      .find((key) => process.env[key] !== undefined);
    if (redirect) throw new LabError('bad_path', `请先清除宿主进程的 ${redirect}，避免操作到其他仓库。`, 400);
    const probeEnv = { LC_ALL: 'C', LANG: 'C' };
    const bare = await runGit(['-C', repoRoot, 'rev-parse', '--is-bare-repository'], { cwd: repoRoot, env: probeEnv });
    assertGitResult(bare, 'rev-parse --is-bare-repository', { allowNonZero: true });
    if (bare.code === 0 && bare.stdout.trim() === 'true') {
      throw new LabError('bare', 'bare repositories are not supported', 422);
    }
    const bareNotRepo = bare.code === 128 && /not a git repository/i.test(bare.stderr);
    if (bare.code !== 0 && !bareNotRepo) {
      throw new LabError('git_failed', redactUrl(bare.stderr.trim()) || `git rev-parse --is-bare-repository failed (exit ${bare.code})`, 422);
    }

    const top = await runGit(['-C', repoRoot, 'rev-parse', '--show-toplevel'], { cwd: repoRoot, env: probeEnv });
    assertGitResult(top, 'rev-parse --show-toplevel', { allowNonZero: true });
    let prepared = 'existing';
    if (top.code === 0) {
      const topPath = stripTrailingEol(top.stdout);
      const resolvedTop = normalizePathForCompare(await resolveExistingPathStrict(topPath));
      if (resolvedTop !== normalizePathForCompare(repoRoot)) {
        if (strict || allowNestedRepo !== true) {
          throw new LabError(
            'repo_not_root',
            `${candidate} is a subdirectory of the repository at ${topPath}; select the repository root`,
            422,
          );
        }
        assertProjectDirectory(repoRoot);
        const branch = assertSafeBranch(baseBranch || 'main', 'baseBranch', 'bad_branch');
        const checked = await runGit(['check-ref-format', '--branch', branch], { cwd: repoRoot });
        assertGitResult(checked, 'check-ref-format', { code: 'bad_branch' });
        if (preview) return pendingRepo(repoRoot, branch, 'local-init');
        const init = await runGit(['init', '--template=', `--initial-branch=${branch}`, '--', repoRoot], { cwd: repoRoot, timeoutMs: 60_000 });
        assertGitResult(init, 'init', { code: 'repo_init_failed', allowTruncated: true });
        await ensureLocalRepoIdentity(repoRoot);
        prepared = 'local-init';
      }
    } else {
      // Exit 128 is a generic fatal code (e.g. corrupt parent `.git/config`,
      // dubious ownership, permission errors). Only run `git init` when Git
      // explicitly diagnoses "not a git repository" on both probes AND `.git`
      // does not exist in `candidate` (propagating any non-ENOENT lstat error).
      let hasDotGit = false;
      try {
        await lstat(path.join(repoRoot, '.git'));
        hasDotGit = true;
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          throw new LabError('git_failed', `cannot inspect .git in ${candidate}: ${err?.message || err?.code}`, 422);
        }
      }
      const topNotRepo = top.code === 128 && /not a git repository/i.test(top.stderr);
      if (hasDotGit || !topNotRepo || !bareNotRepo) {
        throw new LabError('git_failed', redactUrl(top.stderr.trim()) || `git rev-parse --show-toplevel failed (exit ${top.code})`, 422);
      }
      if (strict) throw new LabError('not_git', 'not a git repository', 422);
      assertProjectDirectory(repoRoot);
      const branch = assertSafeBranch(baseBranch || 'main', 'baseBranch');
      const checked = await runGit(['check-ref-format', '--branch', branch], { cwd: repoRoot });
      assertGitResult(checked, 'check-ref-format', { code: 'bad_branch' });
      if (preview) return pendingRepo(repoRoot, branch, 'local-init');
      const init = await runGit(['init', '--template=', `--initial-branch=${branch}`, '--', repoRoot], { cwd: repoRoot, timeoutMs: 60_000 });
      assertGitResult(init, 'init', { code: 'repo_init_failed', allowTruncated: true });
      await ensureLocalRepoIdentity(repoRoot);
      prepared = 'local-init';
    }
    if (strict) return describeRepo(repoRoot, { prepared });
    const initial = await ensureInitialCommit(repoRoot, { preview, baseBranch, includeSource: true, allowBranchSwitch: createIfMissing === true });
    if (initial.needsInit) return initial;
    return describeRepo(repoRoot, { prepared, ...initial, needsInit: false, remote: null });
  }

  /**
   * Verify a managed cache target is itself the exact root of a non-bare Git
   * repository cloned from `expectedUrl` (never a symlink, parent repo subdir, or foreign repo).
   */
  async function verifyCachedRemoteRepo(target, expectedUrl) {
    let linfo;
    try { linfo = await lstat(target); } catch {
      throw new LabError('remote_cache_invalid', `cached clone directory is missing: ${target}`, 409);
    }
    if (linfo.isSymbolicLink() || !linfo.isDirectory()) {
      throw new LabError('remote_cache_invalid', `cached clone is not a real directory: ${target}`, 409);
    }
    const bare = await runGit(['-C', target, 'rev-parse', '--is-bare-repository'], { cwd: target });
    assertGitResult(bare, 'rev-parse --is-bare-repository', { allowNonZero: true });
    if (bare.code !== 0 || bare.stdout.trim() === 'true') {
      throw new LabError('remote_cache_invalid', `cached clone is not a valid non-bare git repository: ${target}`, 409);
    }
    const top = await runGit(['-C', target, 'rev-parse', '--show-toplevel'], { cwd: target });
    assertGitResult(top, 'rev-parse --show-toplevel', { allowNonZero: true });
    if (top.code !== 0) {
      throw new LabError('remote_cache_invalid', `cached clone is not a git repository: ${target}`, 409);
    }
    const realTarget = normalizePathForCompare(await resolveExistingPathStrict(target));
    const realTop = normalizePathForCompare(await resolveExistingPathStrict(stripTrailingEol(top.stdout)));
    if (realTop !== realTarget) {
      throw new LabError('remote_cache_invalid', `cached clone resolves to parent repository instead of ${target}`, 409);
    }
    const origin = await runGit(['-C', target, 'config', '--local', '--get', 'remote.origin.url'], { cwd: target });
    assertGitResult(origin, 'config remote.origin.url', { allowNonZero: true });
    if (origin.code !== 0 || origin.stdout.trim() !== expectedUrl) {
      throw new LabError('remote_cache_invalid', `cached clone origin does not match requested repository: ${target}`, 409);
    }
  }

  /**
   * Clone a remote URL into the managed cache (or reuse an existing clone).
   * @param {string} url http(s), ssh, git or file URL.
   * @returns {Promise<object>}
   */
  async function assertSafeRemoteCloneUrl(url) {
    const trimmed = String(url ?? '').trim();
    if (!/^https?:\/\//i.test(trimmed)) return;
    const allowPrivate = process.env.METAINFER_ALLOW_PRIVATE_GIT_REMOTES === '1';
    const checked = validateWebhookUrl(trimmed, { allowPrivateNetwork: allowPrivate });
    if (!checked.ok) {
      throw new LabError('remote_url_blocked', `remote repository URL blocked: ${checked.reason}`, 400);
    }
    if (isIP(checked.hostname) === 0) {
      let addrs = null;
      try {
        addrs = await dnsLookup(checked.hostname, { all: true, verbatim: true });
      } catch {
        addrs = null;
      }
      if (Array.isArray(addrs)) {
        for (const entry of addrs) {
          if (!entry?.address) continue;
          if (isCloudMetadataIp(entry.address)) {
            throw new LabError('remote_url_blocked', `remote repository DNS resolved to forbidden metadata IP (${entry.address})`, 400);
          }
          if (!allowPrivate && isPrivateOrReservedIp(entry.address)) {
            throw new LabError('remote_url_blocked', `remote repository DNS resolved to private/loopback IP (${entry.address})`, 400);
          }
        }
      }
    }
  }

  async function prepareRemote(url) {
    assertNoUrlCredentials(url);
    await assertSafeRemoteCloneUrl(url);
    const target = path.join(reposRoot, cacheDirName(url));
    await mkdir(reposRoot, { recursive: true });

    let presentLstat = null;
    try { presentLstat = await lstat(target); } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    if (presentLstat !== null) {
      await verifyCachedRemoteRepo(target, url);
      const { initialized } = await ensureInitialCommit(target);
      return describeRepo(target, { prepared: 'remote-cache', remote: redactUrl(url), initialized });
    }

    // Clone into a unique staging directory and publish it with an atomic
    // rename: a concurrent request for the same URL must never delete the
    // winner's cache directory, and only removes its own staging copy.
    const staging = path.join(reposRoot, `.tmp-${cacheDirName(url)}-${randomUUID()}`);
    const clone = await runGit(['clone', '-c', 'core.hooksPath=/dev/null', '--', url, staging], { cwd: reposRoot, timeoutMs: 300_000 });
    if (clone.timedOut || clone.code !== 0) {
      await rm(staging, { recursive: true, force: true }).catch(fault => reportFault('git-engine.prepareRemote:956', fault));
      if (clone.timedOut) throw new LabError('git_timeout', 'git clone timed out', 504);
      if (clone.code === null) assertGitResult(clone, 'clone');
      throw new LabError(
        'remote_clone_failed',
        redactUrl(clone.stderr.trim() || `git clone ${url} failed`),
        422,
      );
    }
    await ensureLocalRepoIdentity(staging);
    let prepared = 'remote-clone';
    try {
      await rename(staging, target);
    } catch (error) {
      // Another request may have published first: drop ONLY our staging copy
      // and verify the existing target is a valid clone of the exact same URL.
      await rm(staging, { recursive: true, force: true }).catch(fault => reportFault('git-engine.prepareRemote:971', fault));
      let existsNow = false;
      try { await lstat(target); existsNow = true; } catch (fault) { reportFault('git-engine.prepareRemote:973', fault); existsNow = false; }
      if (!existsNow) throw error;
      await verifyCachedRemoteRepo(target, url);
      prepared = 'remote-cache';
    }
    const { initialized } = await ensureInitialCommit(target);
    return describeRepo(target, { prepared, remote: redactUrl(url), initialized });
  }

  /**
   * Accept a repository exactly as a user picked it: an existing local
   * directory (initialised when needed) or a remote URL (cloned and cached).
   * @param {unknown} input string path/URL or `{repoPath|path|url}`.
   * @returns {Promise<object>} repository facts plus `prepared`/`initialized`.
   */
  async function prepareRepo(input) {
    let candidate = '';
    if (typeof input === 'string') candidate = input.trim();
    else if (input !== null && typeof input === 'object') {
      for (const key of ['repoPath', 'path', 'url']) {
        const value = input[key];
        if (typeof value === 'string' && value.trim() !== '') { candidate = value.trim(); break; }
      }
    }
    if (!candidate) throw new LabError('bad_path', 'repoPath is required', 400);
    await requireGit();

    if (input?.preview !== undefined && typeof input.preview !== 'boolean') {
      throw new LabError('bad_request', 'preview must be a boolean', 400);
    }
    const preview = input?.preview === true;
    if (isRemoteUrl(candidate)) {
      if (preview || input?.localOnly) throw new LabError('bad_path', '请提供本地目录的绝对路径。远端仓库需先显式克隆。', 400);
      return prepareRemote(candidate);
    }
    if (!path.isAbsolute(candidate)) {
      // `github.com/owner/repo` is a common half-typed URL, not a local path.
      if (/^[^\s/\\]+(\.[^\s/\\]+)+[/\\]/.test(candidate)) {
        throw new LabError('remote_invalid', 'use https://, ssh:// or git@host:owner/repo for a remote repository', 400);
      }
      throw new LabError('bad_path', 'repoPath must be an absolute path', 400);
    }
    return prepareLocal(candidate, { preview, baseBranch: input?.baseBranch, createIfMissing: input?.createIfMissing === true, allowNestedRepo: input?.allowNestedRepo === true });
  }

  /**
   * Install Git through the platform package manager. Requires explicit
   * consent in the request body; the Host never installs software silently.
   * @param {{confirmed?: boolean}} input
   * @returns {Promise<{installed: boolean, alreadyPresent: boolean, version: string}>}
   */
  async function installGit(input) {
    const confirmed = input !== null && typeof input === 'object' ? input.confirmed === true : false;
    if (!confirmed) {
      throw new LabError('git_install_unconfirmed', 'Git installation requires explicit confirmation', 400);
    }
    const current = await detectGit();
    if (current !== null) return { installed: true, alreadyPresent: true, version: current };

    const spec = gitInstallSpec(platform);
    if (spec === null) {
      throw new LabError(
        'git_install_unsupported',
        `automatic Git installation is not supported on ${platform}; install Git from ${GIT_DOWNLOAD_URL}`,
        501,
      );
    }
    const result = await runProcess(spec.argv, { cwd: tmpdir(), timeoutMs: GIT_INSTALL_TIMEOUT_MS });
    if (result.timedOut) {
      throw new LabError('git_install_failed', `${spec.manager} timed out while installing Git`, 504);
    }
    if (result.code !== 0) {
      const detail = lastLine(result.stderr || result.stdout);
      if (result.code === null || /not found|ENOENT|not recognized|command not found/i.test(detail)) {
        throw new LabError(
          'git_install_unsupported',
          `${spec.manager} is not available${detail ? `: ${detail}` : ''}; install Git from ${GIT_DOWNLOAD_URL}`,
          501,
        );
      }
      throw new LabError(
        'git_install_failed',
        `${spec.manager} exited with code ${result.code}${detail ? `: ${detail}` : ''}`,
        502,
      );
    }
    const version = await detectGit();
    if (version === null) {
      throw new LabError('git_install_failed', 'Git was installed but is not reachable from the Host process; restart DSH and retry', 502);
    }
    return { installed: true, alreadyPresent: false, version };
  }

  /**
   * Resolve one branch name to its commit inside a validated repository.
   * @param {string} repoRoot absolute repository root.
   * @param {string} branch branch name.
   * @returns {Promise<string>} commit hash.
   */
  async function resolveBranch(repoRoot, branch) {
    const cleanBranch = assertSafeBranch(branch, 'baseBranch', 'bad_branch');
    const realRepo = await resolveExistingPathStrict(repoRoot, { requireDirectory: true });
    const commit = await runGit(['-C', realRepo, 'rev-parse', '--verify', `${cleanBranch}^{commit}`], { cwd: realRepo });
    assertGitResult(commit, 'rev-parse', { allowNonZero: true });
    if (commit.code !== 0) throw new LabError('bad_branch', `unknown branch: ${branch}`, 422);
    return assertCommitHash(commit.stdout, 'rev-parse');
  }

  /**
   * Verify `worktreePath` is an existing, registered, non-main linked worktree
   * belonging to `projectRepoPath` (same git-common-dir) and, when
   * `expectedBranch` is provided, checked out on `expectedBranch`. Throws
   * `worktree_conflict` before any config or commit mutation.
   */
  async function verifyRegisteredLinkedWorktree(projectRepoPath, worktreePath, expectedBranch = null) {
    const realProjectRepo = await resolveExistingPathStrict(projectRepoPath, { requireDirectory: true });
    const projCommon = normalizePathForCompare(await gitCommonDirOf(realProjectRepo));
    const projMainTop = normalizePathForCompare(
      await resolveExistingPathStrict(
        await gitPathText(['-C', realProjectRepo, 'rev-parse', '--show-toplevel'], { cwd: realProjectRepo }),
        { requireDirectory: true },
      ),
    );
    const wtRealPath = await resolveExistingPathStrict(worktreePath, { requireDirectory: true });
    const wtReal = normalizePathForCompare(wtRealPath);
    if (wtReal === projMainTop) {
      throw new LabError('worktree_conflict', `worktreePath points to the main repository checkout: ${worktreePath}`, 409);
    }
    const topRes = await runGit(['-C', wtRealPath, 'rev-parse', '--show-toplevel'], { cwd: wtRealPath });
    assertGitResult(topRes, 'rev-parse --show-toplevel', { allowNonZero: true });
    const topRaw = stripTrailingEol(topRes.stdout);
    if (topRes.code !== 0 || !topRaw) {
      throw new LabError('worktree_conflict', `existing directory is not a git worktree: ${worktreePath}`, 409);
    }
    const wtTop = normalizePathForCompare(await resolveExistingPathStrict(topRaw, { requireDirectory: true }));
    if (wtTop !== wtReal) {
      throw new LabError('worktree_conflict', `existing directory is a subdirectory inside another repository: ${worktreePath}`, 409);
    }
    const wtCommon = normalizePathForCompare(await gitCommonDirOf(wtRealPath));
    if (wtCommon !== projCommon) {
      throw new LabError('worktree_conflict', `existing worktree belongs to a different repository: ${worktreePath}`, 409);
    }
    const entries = await listWorktrees(realProjectRepo);
    let matchedLinked = false;
    for (const entry of entries) {
      if (entry.isMain) continue;
      const entryRes = await resolvePathByComponents(entry.path, { allowMissingLeaf: true });
      if (entryRes.invalidIntermediate || !entryRes.resolvedPath) continue;
      if (normalizePathForCompare(entryRes.resolvedPath) === wtReal) {
        matchedLinked = true;
        break;
      }
    }
    if (!matchedLinked) {
      throw new LabError('worktree_conflict', `directory is not a registered linked worktree of ${projectRepoPath}: ${worktreePath}`, 409);
    }
    if (expectedBranch !== null) {
      const symRes = await runGit(['-C', wtRealPath, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: wtRealPath });
      assertGitResult(symRes, 'symbolic-ref HEAD', { allowNonZero: true });
      const branch = symRes.code === 0 ? stripTrailingEol(symRes.stdout) : '';
      if (symRes.code !== 0 || branch !== expectedBranch) {
        throw new LabError(
          'worktree_conflict',
          `existing worktree is on "${branch || 'detached HEAD'}", expected "${expectedBranch}"`,
          409,
        );
      }
    }
    return wtRealPath;
  }

  /**
   * Create (or reuse) the per-node worktree and branch.
   * @param {object} project project record.
   * @param {object} node node record (planned or running).
   * @returns {Promise<{worktreePath: string, reused: boolean}>}
   */
  async function ensureWorktree(project, node) {
    const worktreePath = assertSafeWorktreePath(node?.git?.worktreePath);
    const branch = assertSafeBranch(node?.git?.branch, 'node.git.branch', 'bad_branch');
    const baseCommit = assertSafeCommit(node?.git?.baseCommit, 'node.git.baseCommit', 'bad_request');
    const rawRepoPath = project?.repo?.path;
    if (typeof rawRepoPath !== 'string' || !rawRepoPath.trim()) {
      throw new LabError('bad_path', 'project.repo.path is required', 400);
    }
    const repoPath = await resolveExistingPathStrict(rawRepoPath, { requireDirectory: true });

    let existingLstat = null;
    try {
      existingLstat = await lstat(worktreePath);
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        throw new LabError('worktree_conflict', error?.message || `cannot access worktreePath: ${worktreePath}`, 409);
      }
    }

    if (existingLstat !== null) {
      let existingStat;
      try {
        existingStat = await stat(worktreePath);
      } catch {
        throw new LabError('worktree_conflict', `worktreePath is a dangling symlink or inaccessible entry: ${worktreePath}`, 409);
      }
      if (!existingStat.isDirectory()) {
        throw new LabError('worktree_conflict', `worktreePath exists and is not a directory: ${worktreePath}`, 409);
      }
      await verifyRegisteredLinkedWorktree(repoPath, worktreePath, branch);
      await ensureWorktreeIdentity(worktreePath, repoPath);
      return { worktreePath, reused: true };
    }

    // Validate `baseCommit` explicitly BEFORE creating or falling back to attach,
    // so an invalid/unknown baseline never silently attaches an existing branch.
    const baseRes = await runGit(
      ['-C', repoPath, 'rev-parse', '--quiet', '--verify', `${baseCommit}^{commit}`],
      { cwd: repoPath },
    );
    assertGitResult(baseRes, 'rev-parse baseCommit', { allowNonZero: true });
    if (baseRes.code === 1) {
      throw new LabError('bad_request', `unknown baseCommit: ${baseCommit}`, 422);
    }
    if (baseRes.code !== 0) {
      throw new LabError('git_failed', redactUrl(baseRes.stderr.trim()) || `git rev-parse baseCommit failed (exit ${baseRes.code})`, 422);
    }
    const resolvedBase = assertCommitHash(baseRes.stdout, 'rev-parse baseCommit');

    await mkdir(path.dirname(worktreePath), { recursive: true });
    // The worktree may have been deleted to reclaim disk while its git
    // registration survived. Prune stale registrations before adding it back.
    const prune = await runGit(['-C', repoPath, 'worktree', 'prune'], { cwd: repoPath, timeoutMs: 60_000 });
    assertGitResult(prune, 'worktree prune', { allowTruncated: true });

    const creationEnv = managedBranchEnv(project, node, branch, resolvedBase);
    const add = await runGit(
      ['-C', repoPath, ...(creationEnv ? ['-c', 'core.logAllRefUpdates=true'] : []), 'worktree', 'add', '-b', branch, '--', worktreePath, resolvedBase],
      { cwd: repoPath, timeoutMs: 60_000, ...(creationEnv ? { env: creationEnv } : {}) },
    );
    assertGitResult(add, 'worktree add', { allowNonZero: true, allowTruncated: true });
    if (add.code !== 0) {
      // Only fall back to attaching an existing branch if that branch genuinely
      // exists AND descends from the validated `resolvedBase` (legitimate retry).
      const refCheck = await runGit(['-C', repoPath, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: repoPath });
      assertGitResult(refCheck, 'show-ref', { allowNonZero: true });
      if (refCheck.code !== 0 && refCheck.code !== 1) {
        throw new LabError('git_failed', redactUrl(refCheck.stderr.trim()) || `git show-ref failed (exit ${refCheck.code})`, 422);
      }
      if (refCheck.code !== 0) {
        throw new LabError('worktree_failed', redactUrl(add.stderr.trim()) || 'git worktree add failed', 422);
      }
      const ancestor = await runGit(
        ['-C', repoPath, 'merge-base', '--is-ancestor', resolvedBase, `refs/heads/${branch}`],
        { cwd: repoPath },
      );
      assertGitResult(ancestor, 'merge-base --is-ancestor', { allowNonZero: true });
      if (ancestor.code === 1) {
        throw new LabError(
          'worktree_conflict',
          `existing branch "${branch}" does not descend from requested baseCommit ${resolvedBase}`,
          409,
        );
      }
      if (ancestor.code !== 0) {
        throw new LabError('git_failed', redactUrl(ancestor.stderr.trim()) || `git merge-base failed (exit ${ancestor.code})`, 422);
      }
      const attach = await runGit(
        ['-C', repoPath, 'worktree', 'add', '--', worktreePath, branch],
        { cwd: repoPath, timeoutMs: 60_000 },
      );
      assertGitResult(attach, 'worktree add', { code: 'worktree_failed', allowTruncated: true });
    }
    await verifyRegisteredLinkedWorktree(repoPath, worktreePath, branch);
    await ensureWorktreeIdentity(worktreePath, repoPath);
    return { worktreePath, reused: false };
  }

  const repoConfigLocks = new Map();
  const configuredRepoIdentities = new Set();

  async function withRepoConfigLock(lockKey, fn) {
    const key = normalizePathForCompare(lockKey);
    const prev = repoConfigLocks.get(key) ?? Promise.resolve();
    let release;
    const next = new Promise((resolve) => { release = resolve; });
    const chain = prev.then(() => next);
    repoConfigLocks.set(key, chain);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (repoConfigLocks.get(key) === chain) repoConfigLocks.delete(key);
    }
  }

  async function runGitConfigWriteWithRetry(args, cwd, label) {
    let lastRes = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      lastRes = await runGit(args, { cwd, timeoutMs: 30_000 });
      if (lastRes.code === 0) return lastRes;
      if (attempt < 3 && /could not lock config file/i.test(lastRes.stderr || '')) {
        await new Promise((r) => setTimeout(r, 40 * (attempt + 1)));
        continue;
      }
      break;
    }
    assertGitResult(lastRes, label);
    return lastRes;
  }

  /**
   * Seed the lab identity ONCE inside a newly initialized or cloned repository
   * (serialized per git-common-dir with lock-contention retry so concurrent
   * launches never collide on `.git/config.lock`).
   */
  async function ensureLocalRepoIdentity(repoPath) {
    const commonDir = await gitCommonDirOf(repoPath);
    const commonKey = normalizePathForCompare(commonDir);
    return withRepoConfigLock(commonKey, async () => {
      const existing = await readOptionalGitConfig(['-C', repoPath, 'config', '--local', '--get', 'user.name'], repoPath, 'config user.name');
      if (existing === '') {
        await runGitConfigWriteWithRetry(['-C', repoPath, 'config', '--local', 'user.name', GIT_IDENTITY.name], repoPath, 'config user.name');
      }
      const existingEmail = await readOptionalGitConfig(['-C', repoPath, 'config', '--local', '--get', 'user.email'], repoPath, 'config user.email');
      if (existingEmail === '') {
        await runGitConfigWriteWithRetry(['-C', repoPath, 'config', '--local', 'user.email', GIT_IDENTITY.email], repoPath, 'config user.email');
      }
      configuredRepoIdentities.add(commonKey);
    });
  }

  /**
   * Ensure a verified linked worktree resolves a local committer identity
   * (required for bare sandbox containers with no HOME) WITHOUT concurrent
   * `.git/config.lock` collisions or repeated writes on every launch:
   * - Serializes per git-common-dir and retries transient external config locks.
   * - If `extensions.worktreeConfig=true` is already active, writes ONLY to the
   *   worktree's isolated `config.worktree` file (never touching `.git/config`).
   * - Otherwise verifies/seeds local identity ONCE per git-common-dir and caches
   *   completion so subsequent worktree launches do zero `.git/config` writes.
   */
  async function ensureWorktreeIdentity(worktreePath, repoPath = null) {
    const commonDir = await gitCommonDirOf(repoPath || worktreePath);
    const commonKey = normalizePathForCompare(commonDir);
    const wtCfgEnabled = await readOptionalGitConfig(
      ['-C', worktreePath, 'config', '--bool', '--get', 'extensions.worktreeConfig'],
      worktreePath,
      'config extensions.worktreeConfig',
    );
    if (wtCfgEnabled === 'true') {
      const existingLocalName = await readOptionalGitConfig(['-C', worktreePath, 'config', '--local', '--get', 'user.name'], worktreePath, 'config user.name');
      const existingWtName = await readOptionalGitConfig(['-C', worktreePath, 'config', '--worktree', '--get', 'user.name'], worktreePath, 'config --worktree user.name');
      if (existingLocalName === '' && existingWtName === '') {
        await runGitConfigWriteWithRetry(['-C', worktreePath, 'config', '--worktree', 'user.name', GIT_IDENTITY.name], worktreePath, 'config --worktree user.name');
      }
      const existingLocalEmail = await readOptionalGitConfig(['-C', worktreePath, 'config', '--local', '--get', 'user.email'], worktreePath, 'config user.email');
      const existingWtEmail = await readOptionalGitConfig(['-C', worktreePath, 'config', '--worktree', '--get', 'user.email'], worktreePath, 'config --worktree user.email');
      if (existingLocalEmail === '' && existingWtEmail === '') {
        await runGitConfigWriteWithRetry(['-C', worktreePath, 'config', '--worktree', 'user.email', GIT_IDENTITY.email], worktreePath, 'config --worktree user.email');
      }
      return;
    }
    if (configuredRepoIdentities.has(commonKey)) return;
    return withRepoConfigLock(commonKey, async () => {
      if (configuredRepoIdentities.has(commonKey)) return;
      const existing = await readOptionalGitConfig(['-C', worktreePath, 'config', '--local', '--get', 'user.name'], worktreePath, 'config user.name');
      if (existing === '') {
        await runGitConfigWriteWithRetry(['-C', worktreePath, 'config', '--local', 'user.name', GIT_IDENTITY.name], worktreePath, 'config user.name');
      }
      const existingEmail = await readOptionalGitConfig(['-C', worktreePath, 'config', '--local', '--get', 'user.email'], worktreePath, 'config user.email');
      if (existingEmail === '') {
        await runGitConfigWriteWithRetry(['-C', worktreePath, 'config', '--local', 'user.email', GIT_IDENTITY.email], worktreePath, 'config user.email');
      }
      configuredRepoIdentities.add(commonKey);
    });
  }

  /** Hard cap for one file inside a worktree before the Host refuses to commit. */
  const DEFAULT_MAX_ARTIFACT_MB = 100;
  const REPO_EXCLUDE_PATTERNS = Object.freeze([
    '# MetaInfer default: keep raw captures/artifacts out of git history',
    'profile/',
    'raw/',
    '*.tar.gz',
    '*.tar',
    '*.tgz',
    '*.trace',
    '*.nsys-rep',
    '*.ncu-rep',
    '*.qdrep',
    'profiler/',
    'traces/',
    // Build/test byproducts that workers regenerate on every run; tracking them
    // makes every later merge collide on binary artifacts (the wave5 report's
    // __pycache__/*.pyc and *.so conflicts).
    '__pycache__/',
    '*.pyc',
    '*.pyo',
    '*.so',
    '*.o',
    '*.out',
  ]);

  /** Untracked (not ignored) regular files inside a worktree with their byte sizes (never follows symlinks). */
  async function untrackedFiles(worktreePath) {
    if (typeof worktreePath !== 'string' || worktreePath.trim().length === 0 || worktreePath.includes('\0')) {
      return [];
    }
    let realWt;
    try {
      realWt = await resolveExistingPathStrict(worktreePath, { requireDirectory: true });
    } catch (fault) {
      reportFault('git-engine.untrackedFiles:1300', fault);
      return [];
    }
    const listed = await runGit(['-C', realWt, 'ls-files', '--others', '--exclude-standard', '-z'], { cwd: realWt, timeoutMs: 60_000 });
    if (listed.timedOut || listed.code !== 0 || listed.truncated) return [];
    const paths = listed.stdout.split('\u0000').filter(Boolean);
    const out = [];
    for (const relative of paths) {
      try {
        const info = await lstat(path.join(realWt, relative));
        if (info.isFile()) out.push({ path: relative, size: Number(info.size) || 0 });
      } catch (fault) { reportFault('git-engine.untrackedFiles:1311', fault); /* vanished */ }
    }
    return out;
  }

  /**
   * Inspect BOTH worktree files (untracked + modified tracked, via lstat on the
   * canonical realpath cwd so symlink+`..` paths never diverge from Git's real
   * working tree and file symlinks never follow external targets) AND
   * already-staged index blobs (via `cat-file -s`). Fails closed on non-zero
   * git exit, timeout, output truncation, or non-ENOENT lstat errors — strictly
   * before `git add -A`.
   */
  async function findOversizedCommitArtifacts(worktreePath, limitBytes) {
    const realCwd = await resolveExistingPathStrict(worktreePath, { requireDirectory: true });
    const byPath = new Map();
    const recordOversized = (rel, size, source) => {
      const prev = byPath.get(rel);
      if (!prev || size > prev.size) {
        byPath.set(rel, { path: rel, size, source });
      }
    };

    const inspectWorktreePaths = async (paths, source) => {
      for (const relative of paths) {
        let info;
        try {
          info = await lstat(path.join(realCwd, relative));
        } catch (error) {
          if (error?.code === 'ENOENT') continue; // deleted or vanished
          throw new LabError('git_failed', `cannot stat worktree path ${relative}: ${error?.message || error?.code}`, 422);
        }
        // Never follow file symlinks to inspect external targets.
        if (info.isSymbolicLink() || !info.isFile()) continue;
        const size = Number(info.size) || 0;
        if (size > limitBytes) recordOversized(relative, size, source);
      }
    };

    // 1. Untracked worktree files (fail-closed on git failure or truncation).
    const untrackedRes = await runGit(
      ['-C', realCwd, 'ls-files', '--others', '--exclude-standard', '-z'],
      { cwd: realCwd, timeoutMs: 60_000 },
    );
    assertGitResult(untrackedRes, 'ls-files', { allowTruncated: false });
    await inspectWorktreePaths(untrackedRes.stdout.split('\u0000').filter(Boolean), 'untracked');

    // 2. Modified tracked worktree files (working tree vs index and vs HEAD).
    const wtDiff = await runGit(
      ['-C', realCwd, 'diff', '--name-only', '--diff-filter=d', '-z'],
      { cwd: realCwd, timeoutMs: 60_000 },
    );
    assertGitResult(wtDiff, 'diff', { allowTruncated: false });
    const wtPaths = new Set(wtDiff.stdout.split('\u0000').filter(Boolean));
    const headExists = await hasCommit(realCwd);
    if (headExists) {
      const headDiff = await runGit(
        ['-C', realCwd, 'diff', '--name-only', '--diff-filter=d', '-z', 'HEAD'],
        { cwd: realCwd, timeoutMs: 60_000 },
      );
      assertGitResult(headDiff, 'diff HEAD', { allowTruncated: false });
      for (const p of headDiff.stdout.split('\u0000').filter(Boolean)) wtPaths.add(p);
    }
    await inspectWorktreePaths([...wtPaths], 'worktree');

    // 3. Staged index blobs (checked directly by blob SHA size via `cat-file -s`).
    const stagedEntries = [];
    if (headExists) {
      const cachedRaw = await runGit(
        ['-C', realCwd, '-c', 'diff.renames=false', 'diff', '--cached', '--raw', '--no-abbrev', '--no-renames', '-z'],
        { cwd: realCwd, timeoutMs: 60_000 },
      );
      assertGitResult(cachedRaw, 'diff --cached', { allowTruncated: false });
      const parts = cachedRaw.stdout.split('\u0000');
      for (let i = 0; i + 1 < parts.length; i += 2) {
        const meta = parts[i];
        const rel = parts[i + 1];
        if (!meta || !rel) continue;
        // Format: `:oldMode newMode oldSha newSha status`
        const match = /^:\d+\s+(\d+)\s+[0-9a-f]+\s+([0-9a-f]+)\s+(\S+)$/.exec(meta);
        if (!match) continue;
        const [, newMode, newSha, status] = match;
        if (status === 'D') continue;
        if (newMode !== '100644' && newMode !== '100755') continue; // skip symlinks (120000) and submodules (160000)
        if (/^0+$/.test(newSha)) continue;
        stagedEntries.push({ path: rel, sha: newSha });
      }
    } else {
      const stageList = await runGit(
        ['-C', realCwd, 'ls-files', '--stage', '-z'],
        { cwd: realCwd, timeoutMs: 60_000 },
      );
      assertGitResult(stageList, 'ls-files --stage', { allowTruncated: false });
      for (const entry of stageList.stdout.split('\u0000').filter(Boolean)) {
        const tab = entry.indexOf('\t');
        if (tab < 0) continue;
        const meta = entry.slice(0, tab).trim().split(/\s+/);
        const rel = entry.slice(tab + 1);
        const [mode, sha] = meta;
        if ((mode === '100644' || mode === '100755') && sha && !/^0+$/.test(sha)) {
          stagedEntries.push({ path: rel, sha });
        }
      }
    }

    await inspectWorktreePaths(stagedEntries.map((entry) => entry.path), 'worktree');

    for (const entry of stagedEntries) {
      const sizeRes = await runGit(['-C', realCwd, 'cat-file', '-s', entry.sha], { cwd: realCwd, timeoutMs: 30_000 });
      assertGitResult(sizeRes, 'cat-file -s');
      const blobBytes = Number(sizeRes.stdout.trim());
      if (!Number.isFinite(blobBytes)) {
        throw new LabError('git_failed', `invalid blob size for staged path ${entry.path}`, 422);
      }
      if (blobBytes > limitBytes) {
        recordOversized(entry.path, blobBytes, 'index');
      }
    }

    return [...byPath.values()];
  }

  /**
   * Resolve a symlink chain (including multi-hop directory symlinks + `..` and
   * dangling final targets) using exact OS component semantics without replacing
   * any symlink itself.
   */
  async function resolveExcludeTarget(rawTarget) {
    const resolved = await resolvePathByComponents(rawTarget, { allowMissingLeaf: true, allowMissingTail: true });
    if (resolved.invalidIntermediate || !resolved.resolvedPath) {
      const err = new Error(`cannot resolve exclude target through missing intermediate component: ${rawTarget}`);
      err.code = 'ENOENT';
      throw err;
    }
    return {
      writeTarget: resolved.resolvedPath,
      existed: resolved.exists,
      fileMode: resolved.exists && resolved.linfo ? (resolved.linfo.mode & 0o777) : null,
    };
  }

  /**
   * Install the default ignore patterns in the repository's local exclude file
   * (.git/info/exclude). Unlike .gitignore this is never committed and applies to
   * every worktree of the repository. Preserves exact raw bytes (including
   * non-UTF-8 bytes and CRLF), permissions, and OS symlink semantics; never
   * treats non-ENOENT read errors as empty.
   */
  async function ensureRepoExcludes(repoRoot) {
    const realRepoRoot = await resolveExistingPathStrict(repoRoot, { requireDirectory: true });
    const gitPath = await runGit(['-C', realRepoRoot, 'rev-parse', '--git-path', 'info/exclude'], { cwd: realRepoRoot });
    assertGitResult(gitPath, 'rev-parse --git-path info/exclude');
    const relative = stripTrailingEol(gitPath.stdout);
    if (!relative) return false;
    const rawTarget = path.isAbsolute(relative) ? relative : path.join(realRepoRoot, relative);
    const { writeTarget, existed: initialExisted, fileMode } = await resolveExcludeTarget(rawTarget);
    let existed = initialExisted;

    let currentBuf = Buffer.alloc(0);
    if (existed) {
      try {
        currentBuf = await readFile(writeTarget);
      } catch (error) {
        if (error?.code === 'ENOENT') {
          currentBuf = Buffer.alloc(0);
          existed = false;
        } else {
          throw error;
        }
      }
    }

    // Match ASCII exclude patterns over latin1 (bijective byte-to-codepoint map)
    // so non-UTF-8 bytes in the existing file are preserved verbatim in `currentBuf`.
    const currentText = currentBuf.toString('latin1');
    const existingLines = new Set(currentText.split(/\r?\n/).map((row) => row.trim()));
    const missing = REPO_EXCLUDE_PATTERNS.filter((line) => !existingLines.has(line));
    if (missing.length === 0) return false;

    const eol = currentBuf.includes(Buffer.from('\r\n')) ? '\r\n' : '\n';
    const needsSep = currentBuf.length > 0 && currentBuf[currentBuf.length - 1] !== 0x0a;
    const appendBuf = Buffer.from(`${needsSep ? eol : ''}${missing.join(eol)}${eol}`, 'utf8');
    const nextBuf = Buffer.concat([currentBuf, appendBuf]);

    await mkdir(path.dirname(writeTarget), { recursive: true });
    const tmpPath = path.join(path.dirname(writeTarget), `.exclude.tmp-${process.pid}-${randomUUID()}`);
    try {
      await writeFile(tmpPath, nextBuf);
      if (fileMode !== null) {
        await chmod(tmpPath, fileMode);
      }
      await rename(tmpPath, writeTarget);
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(fault => reportFault('git-engine.ensureRepoExcludes:1504', fault));
      throw error;
    }
    return true;
  }

  /**
   * Read-only target verifier shared by `commitWorktree`, `mergeBranchIntoWorktree`,
   * `finishMergeInWorktree`, and `verifyWorktree`:
   * - Always resolves `worktreePath` to a real existing directory and verifies
   *   it IS the exact Git repository top-level (never a nested subdirectory).
   * - When a managed project context is supplied (or has explicit `repo`/`id`),
   *   verifies same `git-common-dir`, registered non-main linked worktree, real
   *   top-level, and expected branch BEFORE any Git write.
   * - Returns the verified canonical real directory path.
   */
  async function resolveVerifiedWorktreeRoot(worktreePath, context = null, { requireManaged = false } = {}) {
    if (typeof worktreePath !== 'string' || worktreePath.trim().length === 0 || worktreePath.includes('\0')) {
      throw new LabError('bad_path', 'worktreePath is required', 400);
    }
    const { managed, repoPath } = extractManagedRepoPath(context?.project);
    if (requireManaged && !managed) {
      throw new LabError('bad_path', 'project.repo.path is required for managed worktree verification', 400);
    }
    const rawBranch = context?.branch !== undefined ? context.branch : context?.node?.git?.branch;
    let expectedBranch = null;
    if (rawBranch !== undefined && rawBranch !== null) {
      expectedBranch = assertSafeBranch(rawBranch, 'node.git.branch', 'bad_branch');
    } else if (requireManaged) {
      throw new LabError('bad_branch', 'node.git.branch is required for managed worktree verification', 400);
    }

    const cwd = await resolveExistingPathStrict(worktreePath, { requireDirectory: true });
    if (managed) {
      return await verifyRegisteredLinkedWorktree(repoPath, cwd, expectedBranch);
    }

    const topRes = await runGit(['-C', cwd, 'rev-parse', '--show-toplevel'], { cwd });
    assertGitResult(topRes, 'rev-parse --show-toplevel', { allowNonZero: true });
    const topRaw = stripTrailingEol(topRes.stdout);
    if (topRes.code !== 0 || !topRaw) {
      throw new LabError('worktree_conflict', `worktreePath is not a git repository: ${worktreePath}`, 409);
    }
    const resolvedTop = normalizePathForCompare(await resolveExistingPathStrict(topRaw, { requireDirectory: true }));
    if (resolvedTop !== normalizePathForCompare(cwd)) {
      throw new LabError(
        'worktree_conflict',
        `worktreePath is a subdirectory inside ${topRaw}; refusing to operate outside worktree root`,
        409,
      );
    }
    if (expectedBranch !== null) {
      const symRes = await runGit(['-C', cwd, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd });
      assertGitResult(symRes, 'symbolic-ref HEAD', { allowNonZero: true });
      const actualBranch = symRes.code === 0 ? stripTrailingEol(symRes.stdout) : '';
      if (symRes.code !== 0 || actualBranch !== expectedBranch) {
        throw new LabError(
          'worktree_conflict',
          `worktree is on "${actualBranch || 'detached HEAD'}", expected "${expectedBranch}"`,
          409,
        );
      }
    }
    return cwd;
  }

  /**
   * Read-only ownership verification for a managed project/node linked worktree.
   * @returns {Promise<string>} verified canonical real directory path.
   */
  async function verifyWorktree(project, node) {
    return resolveVerifiedWorktreeRoot(node?.git?.worktreePath, { project, node }, { requireManaged: true });
  }

  /**
   * Stage everything and commit when the worktree is dirty.
   * @param {object} project project record (commit identity config).
   * @param {object} node node record.
   * @param {string} message commit message.
   * @returns {Promise<{committed: boolean, head: string}>}
   */
  async function assertWorktreeArtifactSizes(cwd, project) {
    const maxFileMb = Number(project?.config?.diskPolicy?.maxFileMb ?? DEFAULT_MAX_ARTIFACT_MB);
    if (!Number.isFinite(maxFileMb) || maxFileMb <= 0) return;
    const oversized = await findOversizedCommitArtifacts(cwd, maxFileMb * 1024 * 1024);
    if (oversized.length > 0) {
      const sample = oversized.slice(0, 5).map((file) => `${file.path} (${(file.size / (1024 * 1024)).toFixed(1)} MB)`).join(', ');
      const error = new LabError(
        'artifact_too_large',
        `refusing to commit: ${oversized.length} file(s) exceed ${maxFileMb} MB (${sample}); move them out of the worktree (keep only MB-scale artifacts) and retry`,
        422,
      );
      error.artifacts = oversized.slice(0, 50);
      throw error;
    }
  }

  async function commitWorktree(project, node, message) {
    const cwd = await resolveVerifiedWorktreeRoot(node?.git?.worktreePath, { project, node });

    // Guard: a worker that dropped or staged a huge capture into the worktree
    // must not have it committed into project history (checked BEFORE git add -A
    // so HEAD and the existing index remain unchanged on refusal).
    await assertWorktreeArtifactSizes(cwd, project);
    const noHooks = ['-c', 'core.hooksPath=/dev/null'];
    const add = await runGit(['-C', cwd, ...noHooks, 'add', '-A'], { cwd, timeoutMs: 30_000 });
    assertGitResult(add, 'add', { allowTruncated: true });

    const status = await runGit(['-C', cwd, ...noHooks, 'status', '--porcelain'], { cwd });
    assertGitResult(status, 'status', { allowTruncated: false });
    const head = await runGit(['-C', cwd, ...noHooks, 'rev-parse', '--verify', 'HEAD^{commit}'], { cwd });
    assertGitResult(head, 'rev-parse HEAD');
    if (status.stdout.trim() === '') {
      const sha = assertCommitHash(head.stdout, 'rev-parse HEAD');
      return { committed: false, head: sha };
    }

    const identity = project?.config?.git ?? {};
    const authorName = identity.authorName || 'MetaInfer Research Lab';
    const authorEmail = identity.authorEmail || 'metainfer@localhost';
    const commit = await runGit(
      ['-C', cwd, ...noHooks, '-c', `user.name=${authorName}`, '-c', `user.email=${authorEmail}`, '-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', message],
      { cwd, timeoutMs: 60_000 },
    );
    assertGitResult(commit, 'commit', { code: 'commit_failed', allowTruncated: true });
    const nextHead = await runGit(['-C', cwd, 'rev-parse', '--verify', 'HEAD^{commit}'], { cwd });
    assertGitResult(nextHead, 'rev-parse HEAD');
    const nextSha = assertCommitHash(nextHead.stdout, 'rev-parse HEAD');
    return { committed: true, head: nextSha };
  }

  /** @returns {Promise<string>} current worktree HEAD. */
  async function headOf(worktreePath) {
    const cwd = await resolveExistingPathStrict(worktreePath, { requireDirectory: true });
    const raw = await gitText(['-C', cwd, 'rev-parse', 'HEAD'], { cwd });
    return assertCommitHash(raw, 'rev-parse HEAD');
  }

  /** @returns {Promise<string>} current worktree branch name. */
  async function branchOf(worktreePath) {
    const cwd = await resolveExistingPathStrict(worktreePath, { requireDirectory: true });
    return gitText(['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { cwd });
  }

  /**
   * Start a --no-commit merge inside a worktree. Does not throw on ordinary
   * merge conflicts: the caller decides whether the agent should resolve them.
   * @param {string} worktreePath
   * @param {string} branch
   * @param {{project?: object, node?: object, branch?: string}|null} [context]
   * @returns {Promise<{code:number, stdout:string, stderr:string, conflicts:string[]}>}
   */
  async function mergeBranchIntoWorktree(worktreePath, branch, context = null) {
    const cleanBranch = assertSafeBranch(branch, 'branch', 'bad_branch');
    const cwd = await resolveVerifiedWorktreeRoot(worktreePath, context);
    const ref = cleanBranch.startsWith('refs/') ? cleanBranch : `refs/heads/${cleanBranch}`;
    const result = await runGit(
      ['-C', cwd, 'merge', '--no-ff', '--no-commit', ref],
      { cwd, timeoutMs: 120_000 },
    );
    assertGitResult(result, 'merge', { allowNonZero: true, allowTruncated: true });
    const unmerged = await runGit(
      ['-C', cwd, 'diff', '--name-only', '--diff-filter=U', '-z'],
      { cwd, timeoutMs: 30_000 },
    );
    assertGitResult(unmerged, 'diff --diff-filter=U', { allowTruncated: false });
    return {
      code: result.code,
      stdout: result.stdout.trim(),
      stderr: result.stderr.trim(),
      conflicts: unmerged.stdout.split('\u0000').filter(Boolean),
    };
  }

  /**
   * Commit a prepared merge after the human/merge-agent resolved conflicts.
   * @param {string} worktreePath
   * @param {string} message
   * @param {{project?: object, node?: object, branch?: string}|null} [context]
   * @returns {Promise<{head:string, conflicts:string[], committed:boolean}>}
   */
  async function finishMergeInWorktree(worktreePath, message, context = null) {
    const cwd = await resolveVerifiedWorktreeRoot(worktreePath, context);
    const inspection = await inspectUnmergedConflicts({ runGit }, cwd);
    if (!inspection.ok || inspection.unresolved.length > 0) {
      throw new LabError('merge_conflicts', `unresolved conflict paths: ${inspection.unresolved.join(', ')}`, 409);
    }
    const mergeHead = await runGit(['-C', cwd, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'], {
      cwd,
      timeoutMs: 30_000,
    });
    assertGitResult(mergeHead, 'rev-parse MERGE_HEAD', { allowNonZero: true });
    if (mergeHead.code !== 0 && mergeHead.code !== 1) {
      throw new LabError('git_failed', redactUrl(mergeHead.stderr.trim()) || 'git rev-parse MERGE_HEAD failed', 422);
    }
    const status = await runGit(['-C', cwd, 'status', '--porcelain'], { cwd, timeoutMs: 30_000 });
    assertGitResult(status, 'status', { allowTruncated: false });
    const dirty = status.stdout.trim().length > 0;
    if (inspection.resolvedPaths.length === 0 && mergeHead.code !== 0 && !dirty) {
      const head = assertCommitHash(
        await gitText(['-C', cwd, 'rev-parse', '--verify', 'HEAD^{commit}'], { cwd, timeoutMs: 30_000 }),
        'rev-parse HEAD',
      );
      return { head, conflicts: [], committed: false };
    }
    // Enforce the same diskPolicy.maxFileMb cap as commitWorktree BEFORE staging
    // so oversized files never enter the index or project history via merge.
    await assertWorktreeArtifactSizes(cwd, context?.project);
    if (inspection.resolvedPaths.length > 0) {
      // The merge agent is forbidden from running git write commands. It resolves
      // text conflict markers by editing files; after `inspectUnmergedConflicts`
      // verifies positive resolution evidence (non-binary, both stages present,
      // zero conflict markers), the Host stages them here.
      const add = await runGit(['-C', cwd, 'add', '--', ...inspection.resolvedPaths], {
        cwd,
        timeoutMs: 120_000,
      });
      assertGitResult(add, 'add', { allowTruncated: true });
    }
    const add = await runGit(['-C', cwd, 'add', '-A'], { cwd, timeoutMs: 120_000 });
    assertGitResult(add, 'add', { allowTruncated: true });
    // Same identity fallback as commitWorktree: a Host started without HOME has
    // no git user configured, and plain `git commit` dies with "Committer
    // identity unknown" — every merge attempt then failed on attempt 1 (the
    // j20r1n08 report's #6).
    const identity = [];
    const userName = await runGit(['-C', cwd, 'config', '--get', 'user.name'], { cwd, timeoutMs: 30_000 });
    assertGitResult(userName, 'config user.name', { allowNonZero: true });
    if (userName.code !== 0 && userName.code !== 1) {
      throw new LabError('git_failed', redactUrl(userName.stderr.trim()) || `git config user.name failed (exit ${userName.code})`, 422);
    }
    if (userName.code !== 0 || userName.stdout.trim() === '') identity.push('-c', `user.name=${GIT_IDENTITY.name}`);
    const userEmail = await runGit(['-C', cwd, 'config', '--get', 'user.email'], { cwd, timeoutMs: 30_000 });
    assertGitResult(userEmail, 'config user.email', { allowNonZero: true });
    if (userEmail.code !== 0 && userEmail.code !== 1) {
      throw new LabError('git_failed', redactUrl(userEmail.stderr.trim()) || `git config user.email failed (exit ${userEmail.code})`, 422);
    }
    if (userEmail.code !== 0 || userEmail.stdout.trim() === '') identity.push('-c', `user.email=${GIT_IDENTITY.email}`);
    const commit = await runGit(
      ['-C', cwd, ...identity, '-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', String(message || 'dshex: merge')],
      { cwd, timeoutMs: 120_000 },
    );
    assertGitResult(commit, 'commit', { allowTruncated: true });
    const head = assertCommitHash(
      await gitText(['-C', cwd, 'rev-parse', '--verify', 'HEAD^{commit}'], { cwd, timeoutMs: 30_000 }),
      'rev-parse HEAD',
    );
    return { head, conflicts: [], committed: true };
  }

  /** List refnames under a prefix (e.g. refs/tags/dshex-sealed/<projectId>/). */
  async function listRefs(repoRoot, prefix) {
    const cleanPrefix = assertSafeGitArg(prefix, 'ref prefix', 'bad_request');
    const realRepo = await resolveExistingPathStrict(repoRoot, { requireDirectory: true });
    const result = await runGit(
      ['-C', realRepo, 'for-each-ref', '--format=%(refname)', '--', cleanPrefix],
      { cwd: realRepo, timeoutMs: 60_000 },
    );
    assertGitResult(result, 'for-each-ref', { allowTruncated: false });
    return result.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  }

  /**
   * Push explicit validated refs to a remote (refuses empty ref list, force `+`,
   * delete `:`, flag injection `-`, and embedded URL credentials).
   * @returns {Promise<{remote:string, refs:string[], stdout:string}>}
   */
  async function pushProject(repoRoot, remote, refs) {
    const target = assertSafePushRemote(remote || 'origin');
    if (!Array.isArray(refs) || refs.length === 0) {
      throw new LabError('bad_request', 'pushProject requires at least one explicit ref', 400);
    }
    const list = refs.map((ref) => assertSafePushRef(ref));
    const realRepo = await resolveExistingPathStrict(repoRoot, { requireDirectory: true });
    const result = await runGit(
      ['-C', realRepo, 'push', '--', target, ...list],
      { cwd: realRepo, timeoutMs: 300_000 },
    );
    assertGitResult(result, 'push', { code: 'git_push_failed', allowTruncated: true });
    return { remote: redactUrl(target), refs: list, stdout: redactUrl(result.stdout.trim()) };
  }

  /**
   * Remove one managed non-main worktree directory. Branches and tags are kept
   * by default so the experiment history remains inspectable.
   * @param {string} repoRoot repository root.
   * @param {string} worktreePath worktree directory.
   * @returns {Promise<boolean>} whether a worktree was removed (false when genuinely absent).
   */
  async function removeWorktree(repoRoot, worktreePath, options = null) {
    if (typeof worktreePath !== 'string' || worktreePath.trim().length === 0 || worktreePath.includes('\0')) {
      throw new LabError('bad_path', 'worktreePath is required', 400);
    }
    const realRepo = await resolveExistingPathStrict(repoRoot, { requireDirectory: true });
    const entries = await listWorktrees(realRepo);
    let targetRes;
    try {
      targetRes = await resolvePathByComponents(worktreePath, { allowMissingLeaf: true, allowMissingTail: false });
    } catch (error) {
      throw new LabError('worktree_conflict', `cannot resolve worktreePath ${worktreePath}: ${error?.message || error?.code}`, 409);
    }
    if (targetRes.invalidIntermediate || !targetRes.resolvedPath) {
      return false;
    }
    const targetReal = normalizePathForCompare(targetRes.resolvedPath);
    let matched = null;
    let matchedRealPath = null;
    for (const entry of entries) {
      let entryRes;
      try {
        entryRes = await resolvePathByComponents(entry.path, { allowMissingLeaf: true, allowMissingTail: false });
      } catch (error) {
        throw new LabError('worktree_conflict', `cannot resolve registered worktree ${entry.path}: ${error?.message || error?.code}`, 409);
      }
      if (entryRes.invalidIntermediate || !entryRes.resolvedPath) continue;
      if (normalizePathForCompare(entryRes.resolvedPath) === targetReal) {
        matched = entry;
        matchedRealPath = entryRes.resolvedPath;
        break;
      }
    }
    if (!matched) return false;
    if (matched.isMain) {
      throw new LabError('worktree_conflict', `refusing to remove main worktree: ${worktreePath}`, 409);
    }
    let dirExists = false;
    try {
      dirExists = (await lstat(matchedRealPath)).isDirectory();
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        throw new LabError('worktree_conflict', `cannot inspect worktree ${worktreePath}: ${error?.message || error?.code}`, 409);
      }
      dirExists = false;
    }
    if (!dirExists) {
      // Directory is already absent (prunable worktree registration). Never
      // spawn git with a missing cwd (which surfaces as misleading `git_missing`);
      // verify metadata from porcelain listing and prune cleanly from `realRepo`.
      if (typeof options?.expectedBranch === 'string' && options.expectedBranch.trim().length > 0) {
        if (matched.branch !== `refs/heads/${options.expectedBranch.trim()}`) {
          return false;
        }
      }
      if (options?.cleanOnly === true) {
        if (!options.expectedBranch || matched.branch !== `refs/heads/${options.expectedBranch}`
          || !COMMIT_HASH_RE.test(options.expectedHead ?? '') || matched.head !== options.expectedHead) {
          return false;
        }
      }
      if (typeof options?.beforeRemove === 'function') {
        const allowed = await options.beforeRemove(matchedRealPath);
        if (allowed !== true) return false;
      }
      const prune = await runGit(['-C', realRepo, 'worktree', 'prune'], { cwd: realRepo, timeoutMs: 60_000 });
      assertGitResult(prune, 'worktree prune', { allowTruncated: true });
      return true;
    }
    if (typeof options?.expectedBranch === 'string' && options.expectedBranch.trim().length > 0) {
      const symRes = await runGit(['-C', matchedRealPath, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: matchedRealPath });
      assertGitResult(symRes, 'symbolic-ref HEAD', { allowNonZero: true });
      const actualBranch = symRes.code === 0 ? stripTrailingEol(symRes.stdout) : '';
      if (symRes.code !== 0 || actualBranch !== options.expectedBranch) {
        return false;
      }
    }
    if (options?.cleanOnly === true) {
      const status = await runGit(['-C', matchedRealPath, 'status', '--porcelain', '-z', '--untracked-files=all', '--ignored'], {
        cwd: matchedRealPath, env: { GIT_OPTIONAL_LOCKS: '0' },
      });
      assertGitResult(status, 'status');
      if (status.stdout || status.stderr || !options.expectedBranch || matched.branch !== `refs/heads/${options.expectedBranch}`
        || !COMMIT_HASH_RE.test(options.expectedHead ?? '') || matched.head !== options.expectedHead
        || await headOf(matchedRealPath) !== options.expectedHead || await branchOf(matchedRealPath) !== options.expectedBranch) return false;
    }
    if (typeof options?.beforeRemove === 'function') {
      const allowed = await options.beforeRemove(matchedRealPath);
      if (allowed !== true) return false;
    }
    const remove = await runGit(['-C', realRepo, 'worktree', 'remove', ...(options?.cleanOnly ? [] : ['--force']), '--', matched.path], {
      cwd: realRepo,
      timeoutMs: 60_000,
    });
    assertGitResult(remove, 'worktree remove', { allowTruncated: true });
    return true;
  }

  /** Create a lightweight seal without ever taking over an existing managed tag. */
  async function tagCommit(repoRoot, tagName, commit) {
    const cleanTag = assertSafeBranch(tagName, 'tagName', 'bad_request');
    const cleanCommit = assertSafeCommit(commit, 'commit', 'bad_request');
    const realRepo = await resolveExistingPathStrict(repoRoot, { requireDirectory: true });
    // A colliding user tag must not be overwritten or stamped as ours.
    const creationEnv = managedTagEnv(cleanTag, cleanCommit);
    const flags = creationEnv ? ['--create-reflog'] : cleanTag.startsWith('dshex-sealed/') ? [] : ['-f'];
    const result = await runGit(['-C', realRepo, 'tag', ...flags, '--', cleanTag, cleanCommit], {
      cwd: realRepo, timeoutMs: 30_000, ...(creationEnv ? { env: creationEnv } : {}),
    });
    assertGitResult(result, 'tag', { allowTruncated: true });
  }

  /**
   * Deliver a winning experiment commit back into the primary repository
   * (creating a clean delivery branch and optionally applying to the main
   * workdir with a METAINFER_DELIVERY.md manifest, never overwriting dirty
   * uncommitted human edits unless force=true).
   */
  async function deliverBranchToMain(repoRoot, {
    sourceCommit,
    targetBranch = 'main',
    deliveryBranchName = 'metainfer/deliver',
    applyToWorkdir = true,
    force = false,
    summaryMarkdown = null,
    project = null,
  } = {}) {
    const realRepo = await resolveExistingPathStrict(repoRoot, { requireDirectory: true });
    const cleanCommit = assertSafeCommit(sourceCommit, 'sourceCommit', 'bad_request');
    const cleanTarget = assertSafeBranch(targetBranch || 'main', 'targetBranch', 'bad_branch');
    const cleanDelivery = assertSafeBranch(deliveryBranchName || 'metainfer/deliver', 'deliveryBranchName', 'bad_branch');
    if (!cleanDelivery.startsWith('metainfer/')) {
      throw new LabError('bad_branch', 'deliveryBranchName must start with "metainfer/"', 400);
    }
    if (cleanDelivery === cleanTarget) {
      throw new LabError('bad_branch', 'deliveryBranchName must differ from targetBranch', 400);
    }

    const noHooks = ['-c', 'core.hooksPath=/dev/null'];

    // Verify commit exists before mutating any refs
    const verify = await runGit(['-C', realRepo, ...noHooks, 'rev-parse', '--verify', `${cleanCommit}^{commit}`], { cwd: realRepo });
    assertGitResult(verify, 'rev-parse sourceCommit', { code: 'bad_request' });

    let appliedToMain = false;
    let finalCommit = cleanCommit;
    let warning = null;

    const willWriteManifest = typeof summaryMarkdown === 'string' && summaryMarkdown.trim().length > 0;
    const manifestPath = path.join(realRepo, 'METAINFER_DELIVERY.md');
    const isOverwriteProtectionError = (text) => /would be overwritten|untracked working tree files|ignored.*overwritten|overwritten by (merge|checkout)/i.test(String(text ?? ''));

    // Check dirty working tree, target ref, manifest collisions, and ignored-file
    // collisions BEFORE mutating any branch ref or working tree file.
    if (applyToWorkdir) {
      const status = await runGit(['-C', realRepo, ...noHooks, '--no-optional-locks', 'status', '--porcelain'], { cwd: realRepo });
      assertGitResult(status, 'status', { allowTruncated: false });
      const dirty = status.stdout.trim().length > 0;
      if (dirty && !force) {
        warning = 'Main working tree has uncommitted changes; skipped delivery without modifying branches or working tree.';
        return {
          repoRoot: realRepo,
          sourceCommit: cleanCommit,
          deliveryBranch: cleanDelivery,
          targetBranch: cleanTarget,
          appliedToMain: false,
          branchUpdated: false,
          skipped: true,
          finalCommit: cleanCommit,
          warning,
        };
      }
      const targetRefCheck = await runGit(
        ['-C', realRepo, ...noHooks, 'show-ref', '--verify', '--quiet', '--', `refs/heads/${cleanTarget}`],
        { cwd: realRepo, timeoutMs: 30_000 },
      );
      if (targetRefCheck.code !== 0) {
        throw new LabError('bad_branch', `target branch "${cleanTarget}" does not exist locally (refs/heads/${cleanTarget} not found)`, 409);
      }
      // Guard pre-existing METAINFER_DELIVERY.md before mutating refs/workdir:
      // never delete a user directory or overwrite an untracked/ignored local file.
      if (willWriteManifest) {
        let preExisting = null;
        try {
          preExisting = await lstat(manifestPath);
        } catch (err) {
          if (err?.code !== 'ENOENT') throw err;
        }
        if (preExisting) {
          if (preExisting.isDirectory()) {
            throw new LabError(
              'deliver_manifest_collision',
              'METAINFER_DELIVERY.md already exists as a directory in the main working tree; refusing to delete user directory.',
              409,
            );
          }
          const trackedManifest = await runGit(
            ['-C', realRepo, ...noHooks, 'ls-files', '--error-unmatch', '--', 'METAINFER_DELIVERY.md'],
            { cwd: realRepo, timeoutMs: 30_000 },
          );
          if (trackedManifest.code !== 0 && !force) {
            throw new LabError(
              'deliver_manifest_collision',
              'Untracked or ignored METAINFER_DELIVERY.md already exists in the main working tree; refusing to overwrite existing local file.',
              409,
            );
          }
        }
      }
      // Guard ignored untracked local files against being overwritten by files
      // tracked in the winning commit (or target branch checkout).
      if (!force) {
        const ignoredRes = await runGit(
          ['-C', realRepo, ...noHooks, 'ls-files', '--others', '--ignored', '--exclude-standard', '-z'],
          { cwd: realRepo, timeoutMs: 30_000 },
        );
        const ignoredFiles = ignoredRes.code === 0 && ignoredRes.stdout
          ? ignoredRes.stdout.split('\0').filter(Boolean)
          : [];
        if (ignoredFiles.length > 0) {
          const [winnerTree, headTree] = await Promise.all([
            runGit(['-C', realRepo, ...noHooks, 'ls-tree', '-r', '--name-only', '-z', cleanCommit], { cwd: realRepo, timeoutMs: 30_000 }),
            runGit(['-C', realRepo, ...noHooks, 'ls-tree', '-r', '--name-only', '-z', 'HEAD'], { cwd: realRepo, timeoutMs: 30_000 }),
          ]);
          const trackedInWinner = new Set(winnerTree.code === 0 && winnerTree.stdout ? winnerTree.stdout.split('\0').filter(Boolean) : []);
          const trackedInHead = new Set(headTree.code === 0 && headTree.stdout ? headTree.stdout.split('\0').filter(Boolean) : []);
          const collisions = [];
          for (const rel of ignoredFiles) {
            if (trackedInWinner.has(rel) && !trackedInHead.has(rel)) {
              collisions.push(rel);
              continue;
            }
            for (const target of trackedInWinner) {
              if (trackedInHead.has(target)) continue;
              if (rel.startsWith(`${target}/`) || target.startsWith(`${rel}/`)) {
                collisions.push(rel);
                break;
              }
            }
          }
          if (collisions.length > 0) {
            throw new LabError(
              'deliver_ignored_collision',
              `Refusing to overwrite ignored local file(s) tracked by delivery: ${collisions.slice(0, 5).join(', ')}`,
              409,
            );
          }
        }
      }
    }

    // Update the local delivery branch pointer safely (never touches remotes)
    const upd = await runGit(['-C', realRepo, ...noHooks, 'branch', '-f', '--', cleanDelivery, cleanCommit], { cwd: realRepo, timeoutMs: 30_000 });
    assertGitResult(upd, 'branch -f delivery', { allowTruncated: true });

    if (applyToWorkdir) {
      const curBranch = await runGit(['-C', realRepo, ...noHooks, 'symbolic-ref', '--short', 'HEAD'], { cwd: realRepo });
      let checkoutBlocked = false;
      const ignoreGuardFlag = force ? [] : ['--no-overwrite-ignore'];
      if (curBranch.code !== 0 || curBranch.stdout.trim() !== cleanTarget) {
        const co = await runGit(['-C', realRepo, ...noHooks, 'checkout', ...ignoreGuardFlag, cleanTarget], { cwd: realRepo, timeoutMs: 60_000 });
        if (co.code !== 0) {
          if (/already checked out|already used by worktree/i.test(co.stderr)) {
            warning = `Target branch "${cleanTarget}" is already checked out in another worktree; created clean delivery branch "${cleanDelivery}" without modifying main working tree.`;
            checkoutBlocked = true;
          } else {
            assertGitResult(co, 'checkout targetBranch', { allowTruncated: true });
          }
        }
      }
      if (!checkoutBlocked) {
        const identity = [
          ...noHooks,
          '-c', `user.name=${project?.config?.git?.authorName || GIT_IDENTITY.name}`,
          '-c', `user.email=${project?.config?.git?.authorEmail || GIT_IDENTITY.email}`,
          '-c', 'commit.gpgsign=false',
        ];
        // Try fast-forward first with --no-overwrite-ignore; if protection triggered,
        // abort immediately instead of falling back to an unprotected merge.
        const ff = await runGit(['-C', realRepo, ...identity, 'merge', ...ignoreGuardFlag, '--ff-only', cleanCommit], { cwd: realRepo, timeoutMs: 60_000 });
        if (ff.code !== 0) {
          if (!force && isOverwriteProtectionError(ff.stderr)) {
            throw new LabError(
              'deliver_ignored_collision',
              redactUrl(ff.stderr.trim()) || 'refused to overwrite local untracked or ignored files during merge',
              409,
            );
          }
          const mergeRes = await runGit(
            ['-C', realRepo, ...identity, 'merge', ...ignoreGuardFlag, '--no-edit', '-X', 'theirs', cleanCommit],
            { cwd: realRepo, timeoutMs: 60_000 },
          );
          if (mergeRes.code !== 0) {
            await runGit(['-C', realRepo, ...noHooks, 'merge', '--abort'], { cwd: realRepo, timeoutMs: 30_000 });
            if (!force && isOverwriteProtectionError(mergeRes.stderr)) {
              throw new LabError(
                'deliver_ignored_collision',
                redactUrl(mergeRes.stderr.trim()) || 'refused to overwrite local untracked or ignored files during merge',
                409,
              );
            }
            throw new LabError('deliver_merge_failed', redactUrl(mergeRes.stderr.trim()) || 'failed to merge winning branch into target branch', 409);
          }
        }
        if (willWriteManifest) {
          // Guard against a malicious/broken worker committing a symlink or directory
          // at METAINFER_DELIVERY.md: never follow symlinks into arbitrary Host paths
          // and never recursively delete a directory at the manifest path.
          try {
            const existing = await lstat(manifestPath);
            if (existing.isDirectory()) {
              throw new LabError(
                'deliver_manifest_collision',
                'METAINFER_DELIVERY.md exists as a directory; refusing to recursively delete directory.',
                409,
              );
            }
            if (existing.isSymbolicLink() || !existing.isFile()) {
              await rm(manifestPath, { recursive: false, force: true });
            }
          } catch (err) {
            if (err?.code !== 'ENOENT') throw err;
          }
          const tmpManifest = path.join(realRepo, `.metainfer-delivery-${process.pid}-${randomUUID()}.tmp`);
          const openFlags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0);
          let fh = null;
          try {
            fh = await open(tmpManifest, openFlags, 0o644);
            await fh.writeFile(summaryMarkdown, 'utf8');
            await fh.close();
            fh = null;
            await rename(tmpManifest, manifestPath);
          } catch (err) {
            if (fh) await fh.close().catch(() => {});
            await rm(tmpManifest, { force: true }).catch(() => {});
            throw err;
          }
          const addRes = await runGit(['-C', realRepo, ...noHooks, 'add', '-f', '--', 'METAINFER_DELIVERY.md'], { cwd: realRepo, timeoutMs: 30_000 });
          assertGitResult(addRes, 'add METAINFER_DELIVERY.md', { allowTruncated: true });
          const commitRes = await runGit(
            ['-C', realRepo, ...identity, 'commit', '--no-verify', '-m', `metainfer(deliver): materialize winning result (${cleanCommit.slice(0, 8)})`, '--only', '--', 'METAINFER_DELIVERY.md'],
            { cwd: realRepo, timeoutMs: 60_000 },
          );
          if (commitRes.code !== 0 && !/nothing to commit/i.test(commitRes.stdout + commitRes.stderr)) {
            assertGitResult(commitRes, 'commit METAINFER_DELIVERY.md', { allowTruncated: true });
          }
        }
        const head = await runGit(['-C', realRepo, ...noHooks, 'rev-parse', 'HEAD'], { cwd: realRepo });
        if (head.code === 0) finalCommit = head.stdout.trim();
        appliedToMain = true;
      }
    }

    return {
      repoRoot: realRepo,
      sourceCommit: cleanCommit,
      deliveryBranch: cleanDelivery,
      targetBranch: cleanTarget,
      appliedToMain,
      branchUpdated: true,
      skipped: false,
      finalCommit,
      warning,
    };
  }

  async function prepareProjectRefCleanup(project, nodes, store) {
    return planProjectRefs(project, nodes, {
      store, runGit, listWorktrees, verifyWorktree, normalize: normalizePathForCompare,
      resolveDir: value => resolveExistingPathStrict(value, { requireDirectory: true }),
    });
  }

  return {
    runGit,
    prepareProjectRefCleanup,
    validateRepo,
    prepareRepo,
    gitInfo,
    installGit,
    resolveBranch,
    ensureWorktree,
    verifyWorktree,
    removeWorktree,
    untrackedFiles,
    ensureRepoExcludes,
    mergeBranchIntoWorktree,
    finishMergeInWorktree,
    listRefs,
    pushProject,
    commitWorktree,
    headOf,
    branchOf,
    tagCommit,
    deliverBranchToMain,
  };
}
