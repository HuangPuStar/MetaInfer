/**
 * Batch 3b regression suite covering:
 * - T1: host/git-engine.js command outcomes (timeout/truncation/exit codes),
 *       GPG isolation, and oversized artifact guard (untracked, tracked, staged index blob)
 * - T2: host/git-engine.js worktree ownership & symlinks, removeWorktree (--porcelain -z),
 *       remote cache verification, ensureRepoExcludes, arg/credential guards, non-ASCII conflicts
 * - T3: host/execution-log.js path containment (including dangling symlinks), tail recovery,
 *       concurrency & error recovery, streaming bounded read(after, options)
 * - T4: host/transcript.js stable sort + whole-seq grouping, pagination bounds,
 *       cross-page tool names, malformed content, unavailable surface
 * - T5: host/failure.js contracts, newest-first attempt attribution, cycle/AggregateError/BigInt
 *       safety, timeout candidate validation, invalid max normalization
 *
 * Test environments:
 * - Real Git tests operate strictly on local temp repos / local bare repos / file:// URLs.
 * - Subprocess double tests isolate timeout, truncation, unexpected exit codes, and SSH URL
 *   cache-path checks without contacting any external network or remote.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { createGitEngine, LabError } from '../host/git-engine.js';
import { createRuntime } from '../host/runtime.js';
import { openStore } from '../host/store.js';
import { createKernel } from '../host/kernel/instance.js';
import { ExecutionLog, executionLogPath } from '../host/execution-log.js';
import { createTranscriptReader } from '../host/transcript.js';
import { failureCode, failureDiagnostic, failureMessage, nodeFailureReason } from '../host/failure.js';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';

function realSubprocessCtx(interceptor = null) {
  return {
    subprocess: {
      spawn({ argv, cwd, env, stdio, signal }) {
        if (typeof interceptor === 'function') {
          const override = interceptor({ argv, cwd, env, stdio, signal });
          if (override) return override;
        }
        const child = spawn(argv[0], argv.slice(1), {
          cwd,
          env: env ?? process.env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const stdoutLimit = stdio?.stdout?.maxBytes ?? 2 * 1024 * 1024;
        const stderrLimit = stdio?.stderr?.maxBytes ?? 256 * 1024;
        let stdoutChunks = [];
        let stdoutBytes = 0;
        let stdoutLossy = false;
        let stderrChunks = [];
        let stderrBytes = 0;
        child.stdout?.on('data', (chunk) => {
          if (stdoutBytes + chunk.length > stdoutLimit) {
            const room = Math.max(0, stdoutLimit - stdoutBytes);
            if (room > 0) stdoutChunks.push(chunk.subarray(0, room));
            stdoutBytes = stdoutLimit;
            stdoutLossy = true;
          } else {
            stdoutChunks.push(chunk);
            stdoutBytes += chunk.length;
          }
        });
        child.stderr?.on('data', (chunk) => {
          if (stderrBytes + chunk.length <= stderrLimit) {
            stderrChunks.push(chunk);
            stderrBytes += chunk.length;
          }
        });
        const onAbort = () => {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        const done = new Promise((resolve) => {
          child.on('error', (err) => {
            signal?.removeEventListener('abort', onAbort);
            stderrChunks.push(Buffer.from(err.message));
            resolve({ exitCode: null });
          });
          child.on('close', (code) => {
            signal?.removeEventListener('abort', onAbort);
            resolve({ exitCode: code });
          });
        });
        return {
          done,
          collected: {
            stdout: {
              readFrom() {
                return { text: Buffer.concat(stdoutChunks).toString('utf8'), lossy: stdoutLossy };
              },
            },
            stderr: {
              readFrom() {
                return { text: Buffer.concat(stderrChunks).toString('utf8'), lossy: false };
              },
            },
          },
        };
      },
    },
  };
}

function fakeHandle({ exitCode = 0, stdout = '', stderr = '', lossy = false, triggerTimeout = false, signal = null } = {}) {
  const done = triggerTimeout
    ? new Promise((resolve) => {
      if (signal?.aborted) {
        resolve({ exitCode: null });
        return;
      }
      signal?.addEventListener('abort', () => resolve({ exitCode: null }), { once: true });
    })
    : Promise.resolve({ exitCode });
  return {
    done,
    collected: {
      stdout: { readFrom: () => ({ text: stdout, lossy }) },
      stderr: { readFrom: () => ({ text: stderr, lossy: false }) },
    },
  };
}

function gitSync(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
}

async function initTempRepo(root, name = 'repo', branch = 'main') {
  const dir = path.join(root, name);
  await mkdir(dir, { recursive: true });
  gitSync(dir, 'init', '-b', branch);
  gitSync(dir, 'config', '--local', 'user.name', 'Init User');
  gitSync(dir, 'config', '--local', 'user.email', 'init@example.com');
  await writeFile(path.join(dir, 'README.md'), 'hello\n', 'utf8');
  gitSync(dir, 'add', 'README.md');
  gitSync(dir, 'commit', '-m', 'initial commit');
  return dir;
}

// ============================================================================
// T1: GitEngine command outcomes, GPG isolation, oversized artifact guard
// ============================================================================

test('T1a (controlled double): timeout, truncation, and unexpected exit codes fail closed without unsafe fallbacks', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'metainfer-b3b-t1a-'));
  try {
    const plainDir = path.join(tmp, 'plain');
    await mkdir(plainDir, { recursive: true });

    // 1) validateRepo timeout -> git_timeout (504), NOT git_missing
    {
      const engine = createGitEngine({
        subprocess: {
          spawn({ argv, signal }) {
            if (argv.includes('--version')) return fakeHandle({ exitCode: 0, stdout: 'git version 2.43.0\n' });
            if (argv.includes('--show-toplevel')) {
              // Fast-abort by returning exitCode:null only when signal aborts is slow (20s),
              // so test timeout handling directly via an error after immediate abort OR via fake short timeout.
              // Even better: trigger real AbortController by overriding signal? No, runProcess owns AbortController;
              // wait: test via runGit with timeoutMs: 20 AND also test real timeout on validateRepo via helper.
              return fakeHandle({ triggerTimeout: true, signal });
            }
            return fakeHandle({ exitCode: 0 });
          },
        },
      });
      // Direct runGit timeout test (fast 30ms) + validateRepo/prepareLocal/hasCommit/ensureWorktree/listRefs
      const res = await engine.runGit(['rev-parse', '--show-toplevel'], { cwd: plainDir, timeoutMs: 30 });
      assert.equal(res.timedOut, true);
      assert.equal(res.code, null);
    }

    // 2) prepareRepo(local) when rev-parse --show-toplevel fails unexpectedly (exit 2) or .git already exists -> NEVER runs `git init`
    {
      const calls = [];
      const engine = createGitEngine({
        subprocess: {
          spawn({ argv }) {
            calls.push(argv);
            if (argv.includes('--version')) return fakeHandle({ exitCode: 0, stdout: 'git version 2.43.0\n' });
            if (argv.includes('--is-bare-repository')) return fakeHandle({ exitCode: 128, stderr: 'fatal: not a git repository' });
            if (argv.includes('--show-toplevel')) return fakeHandle({ exitCode: 2, stderr: 'fatal: unexpected io failure' });
            return fakeHandle({ exitCode: 0 });
          },
        },
      });
      await assert.rejects(() => engine.prepareRepo(plainDir), (err) => err instanceof LabError && err.code === 'git_failed');
      assert.equal(calls.some((a) => a.includes('init')), false, 'prepareLocal must not run git init on unexpected rev-parse exit');
    }

    // 2b) prepareRepo(local) when .git already exists (e.g. corrupt/dubious ownership) -> NEVER runs `git init`
    {
      const corruptDir = path.join(tmp, 'corrupt-dotgit');
      await mkdir(path.join(corruptDir, '.git'), { recursive: true });
      const calls = [];
      const engine = createGitEngine({
        subprocess: {
          spawn({ argv }) {
            calls.push(argv);
            if (argv.includes('--version')) return fakeHandle({ exitCode: 0, stdout: 'git version 2.43.0\n' });
            if (argv.includes('--is-bare-repository')) return fakeHandle({ exitCode: 128, stderr: 'fatal: dubious ownership' });
            if (argv.includes('--show-toplevel')) return fakeHandle({ exitCode: 128, stderr: 'fatal: dubious ownership' });
            return fakeHandle({ exitCode: 0 });
          },
        },
      });
      await assert.rejects(() => engine.prepareRepo(corruptDir), (err) => err instanceof LabError && err.code === 'git_failed');
      assert.equal(calls.some((a) => a.includes('init')), false, 'prepareLocal must not run git init when .git already exists');
    }

    // 3) hasCommit/ensureInitialCommit when rev-parse HEAD exits 128 -> NEVER runs git add / git commit
    {
      const calls = [];
      const engine = createGitEngine({
        subprocess: {
          spawn({ argv }) {
            calls.push(argv);
            if (argv.includes('--version')) return fakeHandle({ exitCode: 0, stdout: 'git version 2.43.0\n' });
            if (argv.includes('--is-bare-repository')) return fakeHandle({ exitCode: 0, stdout: 'false\n' });
            if (argv.includes('--show-toplevel')) return fakeHandle({ exitCode: 0, stdout: `${plainDir}\n` });
            if (argv.includes('HEAD') && argv.includes('--verify')) {
              return fakeHandle({ exitCode: 128, stderr: 'fatal: corrupt object database' });
            }
            return fakeHandle({ exitCode: 0 });
          },
        },
      });
      await assert.rejects(() => engine.prepareRepo(plainDir), (err) => err instanceof LabError && err.code === 'git_failed');
      assert.equal(calls.some((a) => a.includes('add') || a.includes('commit')), false, 'ensureInitialCommit must not add/commit when hasCommit fails');
    }

    // 4) listRefs throws on non-zero exit AND on truncated (lossy) output (never returns [] or partial refs)
    {
      const engineFail = createGitEngine({
        subprocess: {
          spawn() {
            return fakeHandle({ exitCode: 128, stderr: 'fatal: bad ref store' });
          },
        },
      });
      await assert.rejects(() => engineFail.listRefs(plainDir, 'refs/heads/'), (err) => err instanceof LabError && err.code === 'git_failed');

      const engineTrunc = createGitEngine({
        subprocess: {
          spawn() {
            return fakeHandle({ exitCode: 0, stdout: 'refs/heads/a\nrefs/heads/b\n', lossy: true });
          },
        },
      });
      await assert.rejects(
        () => engineTrunc.listRefs(plainDir, 'refs/heads/'),
        (err) => err instanceof LabError && err.code === 'git_output_truncated',
      );
    }

    // 5) finishMergeInWorktree throws on MERGE_HEAD exit 128, status failure, or empty HEAD
    {
      const engineMergeHeadErr = createGitEngine({
        subprocess: {
          spawn({ argv }) {
            if (argv.includes('--show-toplevel')) return fakeHandle({ exitCode: 0, stdout: `${plainDir}\n` });
            if (argv.includes('--diff-filter=U')) return fakeHandle({ exitCode: 0, stdout: '' });
            if (argv.includes('MERGE_HEAD')) return fakeHandle({ exitCode: 128, stderr: 'fatal: corrupt repo' });
            return fakeHandle({ exitCode: 0 });
          },
        },
      });
      await assert.rejects(
        () => engineMergeHeadErr.finishMergeInWorktree(plainDir, 'merge'),
        (err) => err instanceof LabError && err.code === 'git_failed',
      );

      const engineEmptyHead = createGitEngine({
        subprocess: {
          spawn({ argv }) {
            if (argv.includes('--show-toplevel')) return fakeHandle({ exitCode: 0, stdout: `${plainDir}\n` });
            if (argv.includes('--diff-filter=U')) return fakeHandle({ exitCode: 0, stdout: '' });
            if (argv.includes('MERGE_HEAD')) return fakeHandle({ exitCode: 1, stdout: '' });
            if (argv.includes('status')) return fakeHandle({ exitCode: 0, stdout: '' });
            if (argv.includes('HEAD^{commit}')) return fakeHandle({ exitCode: 0, stdout: '\n' });
            return fakeHandle({ exitCode: 0 });
          },
        },
      });
      await assert.rejects(
        () => engineEmptyHead.finishMergeInWorktree(plainDir, 'merge'),
        (err) => err instanceof LabError && err.code === 'git_failed',
      );
    }

    // 6) Real AbortController timeout path verified across validateRepo, prepareLocal, ensureWorktree, listRefs
    //    using fast setTimeout patch (only inside this isolated subtest, restored in finally) so we verify the
    //    exact production timeout -> git_timeout (504) branch without waiting 20-60s.
    {
      const origSetTimeout = globalThis.setTimeout;
      const calls = [];
      globalThis.setTimeout = (fn, ms, ...rest) => origSetTimeout(fn, Math.min(Number(ms) || 0, 25), ...rest);
      try {
        const timeoutEngine = createGitEngine({
          subprocess: {
            spawn({ argv, signal }) {
              calls.push(argv);
              if (argv.includes('--version')) return fakeHandle({ exitCode: 0, stdout: 'git version 2.43.0\n' });
              if (argv.includes('--is-bare-repository')) return fakeHandle({ exitCode: 128, stderr: 'fatal: not a git repository (or any of the parent directories): .git\n' });
              if (argv.includes('HEAD^{commit}')) return fakeHandle({ exitCode: 0, stdout: `${'a'.repeat(40)}\n` });
              if (argv.includes('prune')) return fakeHandle({ exitCode: 0 });
              return fakeHandle({ triggerTimeout: true, signal });
            },
          },
        });
        await assert.rejects(
          () => timeoutEngine.validateRepo(plainDir),
          (err) => err instanceof LabError && err.code === 'git_timeout' && err.status === 504,
        );
        calls.length = 0;
        await assert.rejects(
          () => timeoutEngine.prepareRepo(plainDir),
          (err) => err instanceof LabError && err.code === 'git_timeout' && err.status === 504,
        );
        assert.equal(calls.some((a) => a.includes('init')), false, 'prepareLocal must not git init after timeout');

        calls.length = 0;
        const wtMissing = path.join(tmp, 'wt-timeout');
        await assert.rejects(
          () => timeoutEngine.ensureWorktree(
            { repo: { path: plainDir } },
            { git: { worktreePath: wtMissing, branch: 'exp/timeout', baseCommit: 'HEAD' } },
          ),
          (err) => err instanceof LabError && err.code === 'git_timeout' && err.status === 504,
        );
        assert.equal(calls.some((a) => a.includes('show-ref')), false, 'ensureWorktree must not fall back to attach after timeout');
        assert.equal(calls.filter((a) => a.includes('worktree') && a.includes('add')).length, 1);

        await assert.rejects(
          () => timeoutEngine.listRefs(plainDir, 'refs/heads/'),
          (err) => err instanceof LabError && err.code === 'git_timeout' && err.status === 504,
        );
      } finally {
        globalThis.setTimeout = origSetTimeout;
      }
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('T1b (real Git): Host commits override GPG signing per-command without mutating repo config, and finishMergeInWorktree preserves clean MERGE_HEAD-absent idempotency', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'metainfer-b3b-t1b-'));
  try {
    const repo = await initTempRepo(tmp, 'gpg-repo');
    const engine = createGitEngine(realSubprocessCtx());

    // Enable mandatory GPG signing with a nonexistent gpg binary in repo-local config.
    gitSync(repo, 'config', '--local', 'commit.gpgsign', 'true');
    gitSync(repo, 'config', '--local', 'gpg.program', '/nonexistent/metainfer-gpg-check');

    // Clean repo without MERGE_HEAD (exit code 1): idempotent committed:false contract preserved.
    const cleanHead = gitSync(repo, 'rev-parse', 'HEAD').trim();
    const noopMerge = await engine.finishMergeInWorktree(repo, 'noop merge');
    assert.deepEqual(noopMerge, { head: cleanHead, conflicts: [], committed: false });

    // commitWorktree succeeds despite commit.gpgsign=true and does NOT alter repo config.
    await writeFile(path.join(repo, 'work.txt'), 'change 1\n', 'utf8');
    const committed = await engine.commitWorktree(
      { config: { git: { authorName: 'Lab Bot', authorEmail: 'lab@localhost' } } },
      { git: { worktreePath: repo } },
      'commit under gpgsign=true',
    );
    assert.equal(committed.committed, true);
    assert.notEqual(committed.head, cleanHead);
    assert.equal(gitSync(repo, 'config', '--local', '--get', 'commit.gpgsign').trim(), 'true');
    assert.equal(gitSync(repo, 'config', '--local', '--get', 'gpg.program').trim(), '/nonexistent/metainfer-gpg-check');

    // Create a second branch and perform a --no-commit merge, then finishMergeInWorktree under gpgsign=true.
    gitSync(repo, 'checkout', '-b', 'side', cleanHead);
    await writeFile(path.join(repo, 'side.txt'), 'side change\n', 'utf8');
    gitSync(repo, '-c', 'commit.gpgsign=false', 'add', 'side.txt');
    gitSync(repo, '-c', 'commit.gpgsign=false', 'commit', '-m', 'side commit');
    gitSync(repo, 'checkout', 'main');

    const step = await engine.mergeBranchIntoWorktree(repo, 'side');
    assert.equal(step.code, 0);
    assert.deepEqual(step.conflicts, []);
    const merged = await engine.finishMergeInWorktree(repo, 'merge side under gpgsign=true');
    assert.equal(merged.committed, true);
    assert.deepEqual(merged.conflicts, []);
    const parents = gitSync(repo, 'rev-list', '--parents', '-n', '1', merged.head).trim().split(' ');
    assert.equal(parents.length, 3, 'merge commit must have 2 parents');
    assert.equal(gitSync(repo, 'config', '--local', '--get', 'commit.gpgsign').trim(), 'true');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('T1c (real Git + controlled double): oversized guard checks untracked, modified tracked, and staged 2MiB index blob with 4-byte worktree file before git add -A, while allowing file symlinks and deletions', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'metainfer-b3b-t1c-'));
  try {
    const repo = await initTempRepo(tmp, 'size-repo');
    const engine = createGitEngine(realSubprocessCtx());
    const project = { config: { diskPolicy: { maxFileMb: 1 } } };
    const node = { git: { worktreePath: repo } };

    // 1) Staged 2 MiB blob in index + overwritten with 4 bytes in worktree!
    const headBefore = gitSync(repo, 'rev-parse', 'HEAD').trim();
    const bigPath = path.join(repo, 'staged-big.bin');
    await writeFile(bigPath, Buffer.alloc(2 * 1024 * 1024, 0x41));
    gitSync(repo, 'add', 'staged-big.bin');
    const stagedBlobBefore = gitSync(repo, 'rev-parse', ':staged-big.bin').trim();
    await writeFile(bigPath, 'tiny', 'utf8'); // 4 bytes in working tree!

    await assert.rejects(
      () => engine.commitWorktree(project, node, 'should reject staged 2MiB blob'),
      (err) => err instanceof LabError && err.code === 'artifact_too_large' && err.artifacts?.some((a) => a.path === 'staged-big.bin'),
    );
    // Verify HEAD AND existing staged index blob were NOT modified by git add -A!
    assert.equal(gitSync(repo, 'rev-parse', 'HEAD').trim(), headBefore);
    assert.equal(gitSync(repo, 'rev-parse', ':staged-big.bin').trim(), stagedBlobBefore, 'refusal must occur before git add -A so index stays unchanged');
    assert.equal(Number(gitSync(repo, 'cat-file', '-s', stagedBlobBefore).trim()), 2 * 1024 * 1024);

    // Clean up staged-big.bin from index and worktree.
    gitSync(repo, 'rm', '-f', 'staged-big.bin');

    // 2) Untracked 1.5 MiB file rejected before git add -A.
    const untrackedBig = path.join(repo, 'untracked-big.bin');
    await writeFile(untrackedBig, Buffer.alloc(Math.floor(1.5 * 1024 * 1024), 0x42));
    const listedUntracked = await engine.untrackedFiles(repo);
    assert.equal(listedUntracked.some((f) => f.path === 'untracked-big.bin' && f.size > 1024 * 1024), true);
    await assert.rejects(
      () => engine.commitWorktree(project, node, 'should reject untracked'),
      (err) => err instanceof LabError && err.code === 'artifact_too_large',
    );
    assert.equal(gitSync(repo, 'diff', '--cached', '--name-only').trim(), '', 'index must stay empty after refusal');
    await rm(untrackedBig, { force: true });

    // 3) Modified tracked file grown > 1 MiB rejected before git add -A.
    await writeFile(path.join(repo, 'README.md'), Buffer.alloc(Math.floor(1.5 * 1024 * 1024), 0x43));
    await assert.rejects(
      () => engine.commitWorktree(project, node, 'should reject modified tracked'),
      (err) => err instanceof LabError && err.code === 'artifact_too_large',
    );
    assert.equal(gitSync(repo, 'diff', '--cached', '--name-only').trim(), '');
    gitSync(repo, 'checkout', '--', 'README.md');

    // 4) File symlink pointing to an external 2 MiB file is ALLOWED (lstat never follows file symlinks),
    //    and deleting a tracked file is ALLOWED.
    const externalBig = path.join(tmp, 'external-2mb.bin');
    await writeFile(externalBig, Buffer.alloc(2 * 1024 * 1024, 0x44));
    await symlink(externalBig, path.join(repo, 'link-to-external.bin'));
    const untrackedWithLink = await engine.untrackedFiles(repo);
    assert.equal(untrackedWithLink.some((f) => f.path === 'link-to-external.bin'), false, 'untrackedFiles must not follow file symlink');
    await rm(path.join(repo, 'README.md'));
    const okCommit = await engine.commitWorktree(project, node, 'symlink and delete allowed');
    assert.equal(okCommit.committed, true);

    // 5) Non-ENOENT lstat failure (staged file inside unreadable directory -> real EACCES) fails closed (non-root check).
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const subDir = path.join(repo, 'locked-sub');
      await mkdir(subDir, { recursive: true });
      await writeFile(path.join(subDir, 'f.txt'), 'v1\n', 'utf8');
      gitSync(repo, 'add', 'locked-sub/f.txt');
      gitSync(repo, 'commit', '-m', 'add locked-sub/f.txt');
      await writeFile(path.join(subDir, 'f.txt'), 'v2\n', 'utf8');
      gitSync(repo, 'add', 'locked-sub/f.txt');
      await chmod(subDir, 0o000);
      try {
        await assert.rejects(
          () => engine.commitWorktree(project, node, 'should fail closed on EACCES'),
          (err) => err instanceof LabError && err.code === 'git_failed',
        );
      } finally {
        await chmod(subDir, 0o755);
      }
    }

    // 6) Controlled double: truncated ls-files fails closed BEFORE git add -A.
    const calls = [];
    const truncEngine = createGitEngine({
      subprocess: {
        spawn({ argv }) {
          calls.push(argv);
          if (argv.includes('--show-toplevel')) return fakeHandle({ exitCode: 0, stdout: `${repo}\n` });
          if (argv.includes('ls-files')) return fakeHandle({ exitCode: 0, stdout: 'a.txt\0', lossy: true });
          return fakeHandle({ exitCode: 0 });
        },
      },
    });
    await assert.rejects(
      () => truncEngine.commitWorktree(project, node, 'truncated ls-files'),
      (err) => err instanceof LabError && err.code === 'git_output_truncated',
    );
    assert.equal(calls.some((a) => a.includes('add')), false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// T2: Worktree ownership, removeWorktree, remote cache, excludes, args/creds, UTF-8 conflicts
// ============================================================================

test('T2a (real Git): ensureWorktree verifies common-dir, linked registration, non-main, and branch before writing identity to either repo', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'metainfer-b3b-t2a-'));
  try {
    const repoA = await initTempRepo(tmp, 'repo-a', 'main');
    const repoB = await initTempRepo(tmp, 'repo-b', 'exp');
    // Remove local user.name/email from BOTH repos so any write is immediately detectable.
    gitSync(repoA, 'config', '--local', '--unset', 'user.name');
    gitSync(repoA, 'config', '--local', '--unset', 'user.email');
    gitSync(repoB, 'config', '--local', '--unset', 'user.name');
    gitSync(repoB, 'config', '--local', '--unset', 'user.email');

    const baseCommitA = gitSync(repoA, 'rev-parse', 'HEAD').trim();
    const engine = createGitEngine(realSubprocessCtx());
    const projectA = { repo: { path: repoA } };

    const readLocalName = (dir) => {
      try { return gitSync(dir, 'config', '--local', '--get', 'user.name').trim(); } catch { return null; }
    };

    // 1) Completely independent repoB also on branch `exp` -> MUST fail and write NEITHER repo's config!
    await assert.rejects(
      () => engine.ensureWorktree(projectA, { git: { worktreePath: repoB, branch: 'exp', baseCommit: baseCommitA } }),
      (err) => err instanceof LabError && err.code === 'worktree_conflict',
    );
    assert.equal(readLocalName(repoA), null, 'repoA local config must not be mutated on conflict');
    assert.equal(readLocalName(repoB), null, 'repoB local config must not be mutated on conflict');

    // 2) Symlink pointing to repoA main checkout -> MUST fail and not mutate repoA!
    gitSync(repoA, 'checkout', '-b', 'exp');
    const linkToMain = path.join(tmp, 'link-to-main');
    await symlink(repoA, linkToMain);
    await assert.rejects(
      () => engine.ensureWorktree(projectA, { git: { worktreePath: linkToMain, branch: 'exp', baseCommit: baseCommitA } }),
      (err) => err instanceof LabError && err.code === 'worktree_conflict',
    );
    assert.equal(readLocalName(repoA), null, 'repoA local config must not be mutated when symlink points to main');
    gitSync(repoA, 'checkout', 'main');
    gitSync(repoA, 'branch', '-D', 'exp');

    // 3) Dangling symlink at worktreePath -> MUST fail with worktree_conflict!
    const danglingWt = path.join(tmp, 'dangling-wt');
    await symlink(path.join(tmp, 'does-not-exist'), danglingWt);
    await assert.rejects(
      () => engine.ensureWorktree(projectA, { git: { worktreePath: danglingWt, branch: 'exp/dangling', baseCommit: baseCommitA } }),
      (err) => err instanceof LabError && err.code === 'worktree_conflict',
    );

    // 4) Subdirectory inside repoA -> MUST fail with worktree_conflict!
    const subInA = path.join(repoA, 'subdir');
    await mkdir(subInA, { recursive: true });
    await assert.rejects(
      () => engine.ensureWorktree(projectA, { git: { worktreePath: subInA, branch: 'exp/sub', baseCommit: baseCommitA } }),
      (err) => err instanceof LabError && err.code === 'worktree_conflict',
    );

    // 5) Fresh create + reuse of valid linked worktree -> succeeds and writes identity!
    const validWt = path.join(tmp, 'wt-valid');
    const created = await engine.ensureWorktree(projectA, { git: { worktreePath: validWt, branch: 'exp/valid', baseCommit: baseCommitA } });
    assert.equal(created.reused, false);
    assert.equal(readLocalName(validWt), 'MetaInfer Research Lab');

    const reused = await engine.ensureWorktree(projectA, { git: { worktreePath: validWt, branch: 'exp/valid', baseCommit: baseCommitA } });
    assert.equal(reused.reused, true);

    // 6) Existing linked worktree on WRONG branch or detached HEAD -> rejected!
    await assert.rejects(
      () => engine.ensureWorktree(projectA, { git: { worktreePath: validWt, branch: 'exp/other', baseCommit: baseCommitA } }),
      (err) => err instanceof LabError && err.code === 'worktree_conflict',
    );
    gitSync(validWt, 'checkout', '--detach', baseCommitA);
    await assert.rejects(
      () => engine.ensureWorktree(projectA, { git: { worktreePath: validWt, branch: 'HEAD', baseCommit: baseCommitA } }),
      (err) => err instanceof LabError && err.code === 'worktree_conflict',
    );

    // 7) Fallback attach: remove worktree dir while branch `exp/valid` still exists -> re-attaches and verifies!
    gitSync(repoA, 'worktree', 'remove', '--force', '--', validWt);
    const attached = await engine.ensureWorktree(projectA, { git: { worktreePath: validWt, branch: 'exp/valid', baseCommit: baseCommitA } });
    assert.equal(attached.reused, false);
    assert.equal(gitSync(validWt, 'symbolic-ref', '--short', 'HEAD').trim(), 'exp/valid');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('T2b (real Git + controlled double): removeWorktree uses --porcelain -z for spaces/UTF-8/newlines, resolves realpath before .., refuses main, and distinguishes absence vs probe error', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'metainfer-b3b-t2b-'));
  try {
    const repo = await initTempRepo(tmp, 'main-repo');
    const engine = createGitEngine(realSubprocessCtx());

    // 1) Worktree path with spaces, Chinese UTF-8, AND an embedded newline!
    const weirdWt = path.join(tmp, 'wt 中文 space\nline2');
    gitSync(repo, 'worktree', 'add', '-b', 'exp/weird', '--', weirdWt, 'HEAD');
    assert.equal(fs.existsSync(weirdWt), true);
    assert.equal(await engine.removeWorktree(repo, weirdWt), true);
    assert.equal(fs.existsSync(weirdWt), false);

    // 2) Symlinked directory followed by `..`: realpath MUST resolve symlink before `..` collapses!
    //    Structure: tmp/real-container/sub/  and  tmp/real-container/target-wt (linked worktree)
    //               tmp/link-to-sub -> tmp/real-container/sub
    //    Caller passes: tmp/link-to-sub/../target-wt
    //    Lexical path.resolve would compute tmp/target-wt (WRONG!); OS realpath computes tmp/real-container/target-wt (RIGHT!).
    const realContainer = path.join(tmp, 'real-container');
    const realSub = path.join(realContainer, 'sub');
    const targetWt = path.join(realContainer, 'target-wt');
    await mkdir(realSub, { recursive: true });
    gitSync(repo, 'worktree', 'add', '-b', 'exp/symlink-dotdot', '--', targetWt, 'HEAD');
    const linkToSub = path.join(tmp, 'link-to-sub');
    await symlink(realSub, linkToSub);

    const viaSymlinkDotDot = `${linkToSub}/../target-wt`;
    assert.equal(await engine.removeWorktree(repo, viaSymlinkDotDot), true);
    assert.equal(fs.existsSync(targetWt), false);

    // 3) Main worktree (direct and via symlink) MUST be refused!
    const linkToMain = path.join(tmp, 'link-main');
    await symlink(repo, linkToMain);
    await assert.rejects(
      () => engine.removeWorktree(repo, repo),
      (err) => err instanceof LabError && err.code === 'worktree_conflict',
    );
    await assert.rejects(
      () => engine.removeWorktree(repo, linkToMain),
      (err) => err instanceof LabError && err.code === 'worktree_conflict',
    );
    assert.equal(fs.existsSync(repo), true);

    // 4) Genuinely absent path returns false.
    assert.equal(await engine.removeWorktree(repo, path.join(tmp, 'never-existed')), false);

    // 5) Controlled double: probe error or truncation throws instead of returning false!
    const errEngine = createGitEngine({
      subprocess: { spawn: () => fakeHandle({ exitCode: 128, stderr: 'fatal: broken worktree metadata' }) },
    });
    await assert.rejects(
      () => errEngine.removeWorktree(repo, path.join(tmp, 'any')),
      (err) => err instanceof LabError && err.code === 'git_failed',
    );
    const truncEngine = createGitEngine({
      subprocess: { spawn: () => fakeHandle({ exitCode: 0, stdout: `worktree ${repo}\0\0`, lossy: true }) },
    });
    await assert.rejects(
      () => truncEngine.removeWorktree(repo, path.join(tmp, 'any')),
      (err) => err instanceof LabError && err.code === 'git_output_truncated',
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('T2c (real Git with file:// bare repos): prepareRemote validates cache target on normal hit AND concurrent rename failure while cleaning only its own staging dir', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'metainfer-b3b-t2c-'));
  try {
    const srcA = await initTempRepo(tmp, 'src-a');
    const srcB = await initTempRepo(tmp, 'src-b');
    const bareA = path.join(tmp, 'bare-a.git');
    const bareB = path.join(tmp, 'bare-b.git');
    gitSync(tmp, 'clone', '--bare', srcA, bareA);
    gitSync(tmp, 'clone', '--bare', srcB, bareB);
    const urlA = pathToFileURL(bareA).href;
    const urlB = pathToFileURL(bareB).href;

    // 1) Normal clone + cache hit.
    const cacheRoot1 = path.join(tmp, 'cache-1');
    const engine1 = createGitEngine(realSubprocessCtx(), { reposRoot: cacheRoot1 });
    const first = await engine1.prepareRepo(urlA);
    assert.equal(first.prepared, 'remote-clone');
    assert.equal(first.remote, urlA);
    const second = await engine1.prepareRepo(urlA);
    assert.equal(second.prepared, 'remote-cache');
    assert.equal(second.repoRoot, first.repoRoot);

    // 2) Normal hit corrupted: cache target is a subdirectory of a parent git repo -> MUST throw remote_cache_invalid!
    const parentRepo = await initTempRepo(tmp, 'parent-cache-host');
    const cacheRootParent = path.join(parentRepo, 'nested-cache');
    const targetName = path.basename(first.repoRoot);
    await mkdir(path.join(cacheRootParent, targetName), { recursive: true });
    const engineParent = createGitEngine(realSubprocessCtx(), { reposRoot: cacheRootParent });
    await assert.rejects(
      () => engineParent.prepareRepo(urlA),
      (err) => err instanceof LabError && err.code === 'remote_cache_invalid',
    );

    // 3) Normal hit corrupted: cache target has WRONG origin URL -> MUST throw remote_cache_invalid!
    const cacheRootWrongOrigin = path.join(tmp, 'cache-wrong-origin');
    await mkdir(cacheRootWrongOrigin, { recursive: true });
    gitSync(cacheRootWrongOrigin, 'clone', urlB, path.join(cacheRootWrongOrigin, targetName));
    const engineWrong = createGitEngine(realSubprocessCtx(), { reposRoot: cacheRootWrongOrigin });
    await assert.rejects(
      () => engineWrong.prepareRepo(urlA),
      (err) => err instanceof LabError && err.code === 'remote_cache_invalid',
    );

    // 4) Normal hit corrupted: cache target is a symlink -> MUST throw remote_cache_invalid!
    const cacheRootSym = path.join(tmp, 'cache-sym');
    await mkdir(cacheRootSym, { recursive: true });
    await symlink(first.repoRoot, path.join(cacheRootSym, targetName));
    const engineSym = createGitEngine(realSubprocessCtx(), { reposRoot: cacheRootSym });
    await assert.rejects(
      () => engineSym.prepareRepo(urlA),
      (err) => err instanceof LabError && err.code === 'remote_cache_invalid',
    );

    // 5) Concurrent rename failure: winner places a VALID clone of urlA -> loser cleans ONLY its own staging
    //    (leaves unrelated `.tmp-other-job` untouched!) and returns prepared:'remote-cache'.
    const cacheRootRaceOk = path.join(tmp, 'cache-race-ok');
    await mkdir(cacheRootRaceOk, { recursive: true });
    const foreignStaging = path.join(cacheRootRaceOk, '.tmp-other-job');
    await mkdir(foreignStaging, { recursive: true });
    const engineRaceOk = createGitEngine(realSubprocessCtx(({ argv }) => {
      if (argv[1] === 'clone') {
        // Before rename happens, simulate a concurrent winner publishing target.
        const target = path.join(cacheRootRaceOk, targetName);
        if (!fs.existsSync(target)) {
          gitSync(cacheRootRaceOk, 'clone', '--', urlA, target);
        }
      }
      return null; // still let the real clone into staging run!
    }), { reposRoot: cacheRootRaceOk });
    const racedOk = await engineRaceOk.prepareRepo(urlA);
    assert.equal(racedOk.prepared, 'remote-cache');
    assert.equal(fs.existsSync(foreignStaging), true, 'must not delete unrelated staging dirs');
    const leftoverTmp = fs.readdirSync(cacheRootRaceOk).filter((n) => n.startsWith(`.tmp-${targetName}-`));
    assert.deepEqual(leftoverTmp, [], 'must clean up its own staging dir');

    // 6) Concurrent rename failure: something places a WRONG-ORIGIN repo at target -> loser cleans its own staging
    //    AND throws remote_cache_invalid!
    const cacheRootRaceBad = path.join(tmp, 'cache-race-bad');
    await mkdir(cacheRootRaceBad, { recursive: true });
    const engineRaceBad = createGitEngine(realSubprocessCtx(({ argv }) => {
      if (argv[1] === 'clone') {
        const target = path.join(cacheRootRaceBad, targetName);
        if (!fs.existsSync(target)) {
          gitSync(cacheRootRaceBad, 'clone', '--', urlB, target);
        }
      }
      return null;
    }), { reposRoot: cacheRootRaceBad });
    await assert.rejects(
      () => engineRaceBad.prepareRepo(urlA),
      (err) => err instanceof LabError && err.code === 'remote_cache_invalid',
    );
    const leftoverBad = fs.readdirSync(cacheRootRaceBad).filter((n) => n.startsWith(`.tmp-${targetName}-`));
    assert.deepEqual(leftoverBad, [], 'must clean up its own staging dir on failed verification');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('T2d (real Git): ensureRepoExcludes preserves bytes/CRLF, permissions, existing & dangling symlinks, idempotency, and fails cleanly on non-ENOENT errors with no temp leftovers', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'metainfer-b3b-t2d-'));
  try {
    const engine = createGitEngine(realSubprocessCtx());

    // 1) Existing CRLF content + custom mode 0o640 preserved, idempotent on 2nd call.
    const repo1 = await initTempRepo(tmp, 'excl-crlf');
    const excludePath1 = path.join(repo1, '.git', 'info', 'exclude');
    const initialBytes = '# custom header\r\nmy-secret/\r\n';
    await writeFile(excludePath1, initialBytes, 'utf8');
    await chmod(excludePath1, 0o640);

    assert.equal(await engine.ensureRepoExcludes(repo1), true);
    const updated1 = await readFile(excludePath1, 'utf8');
    assert.equal(updated1.startsWith(initialBytes), true, 'original CRLF bytes must be preserved verbatim');
    assert.equal(updated1.includes('*.pyc\r\n'), true, 'new lines follow existing CRLF');
    assert.equal((await stat(excludePath1)).mode & 0o777, 0o640, 'file mode must be preserved');
    // Second run is idempotent (returns false and leaves exact bytes).
    assert.equal(await engine.ensureRepoExcludes(repo1), false);
    assert.equal(await readFile(excludePath1, 'utf8'), updated1);

    // 2) Existing symlinked exclude file: symlink preserved, target updated with mode preserved.
    const repo2 = await initTempRepo(tmp, 'excl-symlink');
    const excludePath2 = path.join(repo2, '.git', 'info', 'exclude');
    const externalTarget = path.join(tmp, 'shared-exclude');
    await writeFile(externalTarget, '# shared\n', 'utf8');
    await chmod(externalTarget, 0o640);
    await rm(excludePath2, { force: true });
    await symlink(externalTarget, excludePath2);

    assert.equal(await engine.ensureRepoExcludes(repo2), true);
    assert.equal((await lstat(excludePath2)).isSymbolicLink(), true, 'symlink itself must remain a symlink');
    assert.equal(await readlink(excludePath2), externalTarget);
    const targetContent = await readFile(externalTarget, 'utf8');
    assert.equal(targetContent.startsWith('# shared\n'), true);
    assert.equal(targetContent.includes('*.pyc\n'), true);
    assert.equal((await stat(externalTarget)).mode & 0o777, 0o640);

    // 3) Dangling symlinked exclude file: symlink preserved AND dangling target created atomically.
    const repo3 = await initTempRepo(tmp, 'excl-dangling');
    const excludePath3 = path.join(repo3, '.git', 'info', 'exclude');
    const danglingTarget = path.join(tmp, 'dangling-exclude-target');
    await rm(excludePath3, { force: true });
    await symlink(danglingTarget, excludePath3);
    assert.equal(await engine.ensureRepoExcludes(repo3), true);
    assert.equal((await lstat(excludePath3)).isSymbolicLink(), true, 'dangling symlink must remain a symlink');
    assert.equal((await readFile(danglingTarget, 'utf8')).includes('*.pyc'), true);

    // 4) Non-ENOENT read error (EISDIR) throws without overwriting and leaves zero temp files.
    const repo4 = await initTempRepo(tmp, 'excl-eisdir');
    const excludePath4 = path.join(repo4, '.git', 'info', 'exclude');
    await rm(excludePath4, { force: true });
    await mkdir(excludePath4, { recursive: true });
    await assert.rejects(() => engine.ensureRepoExcludes(repo4), (err) => err?.code === 'EISDIR');
    assert.equal((await lstat(excludePath4)).isDirectory(), true);
    const infoFiles4 = fs.readdirSync(path.join(repo4, '.git', 'info'));
    assert.equal(infoFiles4.some((f) => f.includes('.exclude.tmp-')), false);

    // 5) Non-ENOENT read error (EACCES when non-root) throws without overwriting and leaves zero temp files.
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const repo5 = await initTempRepo(tmp, 'excl-eacces');
      const excludePath5 = path.join(repo5, '.git', 'info', 'exclude');
      await writeFile(excludePath5, '# keep-me\n', 'utf8');
      await chmod(excludePath5, 0o000);
      try {
        await assert.rejects(() => engine.ensureRepoExcludes(repo5), (err) => err?.code === 'EACCES');
      } finally {
        await chmod(excludePath5, 0o644);
      }
      assert.equal(await readFile(excludePath5, 'utf8'), '# keep-me\n', 'unreadable exclude must never be overwritten as empty');
      const infoFiles5 = fs.readdirSync(path.join(repo5, '.git', 'info'));
      assert.equal(infoFiles5.some((f) => f.includes('.exclude.tmp-')), false);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('T2e (real Git + controlled double): argument validation before side effects, URL credential rejection & redaction, local bare push, and UTF-8/space conflict paths', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'metainfer-b3b-t2e-'));
  try {
    // 1) Flag injection & unsafe args rejected BEFORE any subprocess is spawned.
    let spawnCount = 0;
    const guardEngine = createGitEngine({
      subprocess: {
        spawn() {
          spawnCount += 1;
          return fakeHandle({ exitCode: 0 });
        },
      },
    });
    await assert.rejects(() => guardEngine.resolveBranch(tmp, '--all'), (e) => e?.code === 'bad_branch');
    await assert.rejects(
      () => guardEngine.ensureWorktree({ repo: { path: tmp } }, { git: { worktreePath: path.join(tmp, 'w'), branch: '-b', baseCommit: 'HEAD' } }),
      (e) => e?.code === 'bad_branch',
    );
    await assert.rejects(
      () => guardEngine.ensureWorktree({ repo: { path: tmp } }, { git: { worktreePath: path.join(tmp, 'w'), branch: 'exp', baseCommit: '--detach' } }),
      (e) => e?.code === 'bad_request',
    );
    await assert.rejects(
      () => guardEngine.ensureWorktree({ repo: { path: tmp } }, { git: { worktreePath: '-weird', branch: 'exp', baseCommit: 'HEAD' } }),
      (e) => e?.code === 'bad_path',
    );
    await assert.rejects(() => guardEngine.mergeBranchIntoWorktree(tmp, '--abort'), (e) => e?.code === 'bad_branch');
    await assert.rejects(() => guardEngine.listRefs(tmp, '--format=%(refname)'), (e) => e?.code === 'bad_request');
    await assert.rejects(() => guardEngine.tagCommit(tmp, '-d', 'HEAD'), (e) => e?.code === 'bad_request');
    await assert.rejects(() => guardEngine.tagCommit(tmp, 'v1', '-f'), (e) => e?.code === 'bad_request');
    await assert.rejects(() => guardEngine.pushProject(tmp, 'origin', []), (e) => e?.code === 'bad_request');
    await assert.rejects(() => guardEngine.pushProject(tmp, 'origin', ['+refs/heads/main']), (e) => e?.code === 'bad_request');
    await assert.rejects(() => guardEngine.pushProject(tmp, 'origin', [':refs/heads/main']), (e) => e?.code === 'bad_request');
    await assert.rejects(() => guardEngine.pushProject(tmp, 'origin', ['--delete']), (e) => e?.code === 'bad_request');
    await assert.rejects(() => guardEngine.pushProject(tmp, '--mirror', ['refs/heads/main']), (e) => e?.code === 'bad_request');
    // Embedded credentials rejected for pushProject AND prepareRemote (HTTP token@, user:pass@, SSH u:p@, SCP u:p@host:repo).
    for (const badUrl of [
      'https://ghp_secretToken123@example.invalid/org/repo.git',
      'http://user:pass@example.invalid/org/repo.git',
      'ssh://git:supersecret@example.invalid/org/repo.git',
      'user:supersecret@example.invalid:org/repo.git',
    ]) {
      await assert.rejects(
        () => guardEngine.pushProject(tmp, badUrl, ['refs/heads/main']),
        (e) => e?.code === 'remote_credentials_rejected',
      );
    }
    assert.equal(spawnCount, 0, 'all invalid args and credential URLs must be rejected before spawning git');

    // prepareRemote rejects credentialed URLs before clone (only git --version may run).
    const credCalls = [];
    const credEngine = createGitEngine({
      subprocess: {
        spawn({ argv }) {
          credCalls.push(argv);
          if (argv.includes('--version')) return fakeHandle({ exitCode: 0, stdout: 'git version 2.43.0\n' });
          return fakeHandle({ exitCode: 0 });
        },
      },
      reposRoot: path.join(tmp, 'cred-cache'),
    });
    for (const badUrl of [
      'https://ghp_secretToken123@example.invalid/org/repo.git',
      'https://user:pass@example.invalid/org/repo.git',
      'ssh://git:supersecret@example.invalid/org/repo.git',
    ]) {
      await assert.rejects(
        () => credEngine.prepareRepo(badUrl),
        (e) => e?.code === 'remote_credentials_rejected',
      );
    }
    assert.equal(credCalls.some((a) => a.includes('clone')), false, 'must not spawn git clone for credentialed URLs');

    // Allowed ssh://git@host/org/repo.git (plain username without password) via controlled double:
    // verify clone receives URL and cache directory name contains NO username/credentials.
    let capturedStaging = null;
    const sshEngine = createGitEngine({
      subprocess: {
        spawn({ argv }) {
          if (argv.includes('--version')) return fakeHandle({ exitCode: 0, stdout: 'git version 2.43.0\n' });
          if (argv[1] === 'clone') {
            capturedStaging = argv[argv.length - 1];
            return fakeHandle({ exitCode: 128, stderr: 'fatal: simulated offline error for https://tok_leaked@example.invalid/repo.git' });
          }
          return fakeHandle({ exitCode: 0 });
        },
      },
      reposRoot: path.join(tmp, 'ssh-cache'),
    });
    await assert.rejects(
      () => sshEngine.prepareRepo('ssh://git@example.invalid/org/repo.git'),
      (e) => e?.code === 'remote_clone_failed' && !e.message.includes('tok_leaked') && e.message.includes('https://***@example.invalid'),
    );
    assert.ok(capturedStaging && !path.basename(capturedStaging).includes('git@'), 'cache staging name must not leak userinfo');

    // 2) Controlled double: pushProject redacts credentials from stdout and error messages.
    const redactPushEngine = createGitEngine({
      subprocess: {
        spawn() {
          return fakeHandle({ exitCode: 0, stdout: 'To https://secret_tok@example.invalid/repo.git\n' });
        },
      },
    });
    const pushedMock = await redactPushEngine.pushProject(tmp, 'origin', ['refs/heads/main']);
    assert.equal(pushedMock.stdout.includes('secret_tok'), false);
    assert.equal(pushedMock.stdout.includes('https://***@example.invalid'), true);

    // 3) Real Git: pushProject to a local bare repo with explicit ref succeeds.
    const repo = await initTempRepo(tmp, 'push-src');
    const bareDest = path.join(tmp, 'push-dest.git');
    gitSync(tmp, 'init', '--bare', bareDest);
    const realEngine = createGitEngine(realSubprocessCtx());
    const pushed = await realEngine.pushProject(repo, pathToFileURL(bareDest).href, ['refs/heads/main']);
    assert.deepEqual(pushed.refs, ['refs/heads/main']);
    assert.equal(gitSync(bareDest, 'rev-parse', 'refs/heads/main').trim(), gitSync(repo, 'rev-parse', 'HEAD').trim());

    // 4) Real Git: mergeBranchIntoWorktree returns exact unescaped UTF-8 + spaces conflict paths
    //    and preserves { code, stdout, stderr, conflicts } contract.
    const cRepo = await initTempRepo(tmp, 'conflict-utf8');
    const utf8Rel = '目录 中文/file with spaces.txt';
    await mkdir(path.join(cRepo, '目录 中文'), { recursive: true });
    await writeFile(path.join(cRepo, utf8Rel), 'base\n', 'utf8');
    gitSync(cRepo, 'add', utf8Rel);
    gitSync(cRepo, 'commit', '-m', 'base utf8 file');

    gitSync(cRepo, 'checkout', '-b', 'branch-b');
    await writeFile(path.join(cRepo, utf8Rel), 'from branch b\n', 'utf8');
    gitSync(cRepo, 'add', utf8Rel);
    gitSync(cRepo, 'commit', '-m', 'branch b change');

    gitSync(cRepo, 'checkout', 'main');
    await writeFile(path.join(cRepo, utf8Rel), 'from main\n', 'utf8');
    gitSync(cRepo, 'add', utf8Rel);
    gitSync(cRepo, 'commit', '-m', 'main change');

    const mergeRes = await realEngine.mergeBranchIntoWorktree(cRepo, 'branch-b');
    assert.notEqual(mergeRes.code, 0);
    assert.deepEqual(mergeRes.conflicts, [utf8Rel], 'conflict path must preserve exact UTF-8 and spaces without C-quoting');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// T3: ExecutionLog containment, crash tail recovery, concurrency, streaming read
// ============================================================================

test('T3a: executionLogPath & ExecutionLog reject traversal, both separators, and existing/dangling symlinks while allowing external explicit filePath', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'metainfer-b3b-t3a-'));
  const prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(tmp, 'dsh-home');
  try {
    // 1) Segment validation (both / and \, ., .., empty, NUL, spaces).
    for (const [p, n, r] of [
      ['../p', 'n', 'r'],
      ['p', 'a/b', 'r'],
      ['p', 'a\\b', 'r'],
      ['p', 'n', '..'],
      ['p', '.', 'r'],
      ['', 'n', 'r'],
      ['p', 'n', 'r\0x'],
    ]) {
      assert.throws(() => executionLogPath(p, n, r), (err) => err?.code === 'invalid_execution_log_path');
    }

    // 2) Valid managed path works.
    const okPath = executionLogPath('proj-1', 'node_2', 'run.3');
    assert.ok(okPath.startsWith(path.join(process.env.DSH_HOME, 'metainfer-research-lab', 'executions')));

    // 3) Existing directory symlink escaping log root -> rejected by executionLogPath AND ExecutionLog!
    const outsideDir = path.join(tmp, 'outside');
    await mkdir(outsideDir, { recursive: true });
    const execRoot = path.join(process.env.DSH_HOME, 'metainfer-research-lab', 'executions');
    await mkdir(path.join(execRoot, 'proj-esc'), { recursive: true });
    await symlink(outsideDir, path.join(execRoot, 'proj-esc', 'node-link'));
    assert.throws(
      () => executionLogPath('proj-esc', 'node-link', 'run1'),
      (err) => err?.code === 'invalid_execution_log_path',
    );
    const managedDirEscape = new ExecutionLog(path.join(execRoot, 'proj-esc', 'node-link', 'run1.jsonl'));
    await assert.rejects(() => managedDirEscape.init(), (err) => err?.code === 'invalid_execution_log_path');
    await assert.rejects(() => managedDirEscape.read(0), (err) => err?.code === 'invalid_execution_log_path');

    // 4) Existing file symlink AND DANGLING file symlink escaping log root -> rejected!
    await mkdir(path.join(execRoot, 'proj-file', 'node-1'), { recursive: true });
    const outsideExisting = path.join(outsideDir, 'target.jsonl');
    await writeFile(outsideExisting, '', 'utf8');
    await symlink(outsideExisting, path.join(execRoot, 'proj-file', 'node-1', 'existing-link.jsonl'));
    assert.throws(
      () => executionLogPath('proj-file', 'node-1', 'existing-link'),
      (err) => err?.code === 'invalid_execution_log_path',
    );

    const outsideDangling = path.join(outsideDir, 'never-created-outside.jsonl');
    await symlink(outsideDangling, path.join(execRoot, 'proj-file', 'node-1', 'dangling-link.jsonl'));
    assert.throws(
      () => executionLogPath('proj-file', 'node-1', 'dangling-link'),
      (err) => err?.code === 'invalid_execution_log_path',
    );
    const danglingLog = new ExecutionLog(path.join(execRoot, 'proj-file', 'node-1', 'dangling-link.jsonl'));
    await assert.rejects(() => danglingLog.append({ type: 'x' }), (err) => err?.code === 'invalid_execution_log_path');
    assert.equal(fs.existsSync(outsideDangling), false, 'dangling symlink must never create file outside root');

    // 5) External explicit filePath (e.g. lab-service.js:3732 or test fixture) works cleanly;
    //    explicit options.rootDir enforces containment on custom root.
    const externalPath = path.join(outsideDir, 'external-run.jsonl');
    const extLog = new ExecutionLog(externalPath);
    await extLog.append({ type: 'hello', v: 1 });
    assert.equal((await new ExecutionLog(externalPath).read(0)).events.length, 1);

    const restrictedLog = new ExecutionLog(externalPath, { rootDir: execRoot });
    await assert.rejects(() => restrictedLog.read(0), (err) => err?.code === 'invalid_execution_log_path');
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    await rm(tmp, { recursive: true, force: true });
  }
});

test('T3b: ExecutionLog crash tail recovery (incomplete vs complete non-newline), read-only read, and strict corruption errors', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'metainfer-b3b-t3b-'));
  try {
    // 1) Valid seq=7\n + incomplete trailing fragment: read() is read-only; init()+append() truncates ONLY fragment and writes seq=8.
    const partialPath = path.join(tmp, 'partial.jsonl');
    const rawWithPartial = '{"seq":7,"at":1000,"type":"ok","data":{"v":7}}\n{"seq":8,"type":';
    await writeFile(partialPath, rawWithPartial, 'utf8');

    const ro = await new ExecutionLog(partialPath).read(0);
    assert.equal(ro.events.length, 1);
    assert.equal(ro.events[0].seq, 7);
    assert.equal(ro.next, 7);
    assert.equal(await readFile(partialPath, 'utf8'), rawWithPartial, 'read() must be strictly read-only');

    const writer1 = new ExecutionLog(partialPath);
    await writer1.init();
    const rec8 = await writer1.append({ type: 'after_recover' });
    assert.equal(rec8.seq, 8);
    const after7 = await new ExecutionLog(partialPath).read(7);
    assert.deepEqual(after7.events.map((e) => e.seq), [8]);
    assert.equal(after7.next, 8);

    // 2) Complete valid final JSON line WITHOUT trailing \n: preserved & separated on init()+append() -> seq=8.
    const noNlPath = path.join(tmp, 'no-newline.jsonl');
    const rawNoNl = '{"seq":7,"at":1000,"type":"complete_no_nl","data":{"v":7}}';
    await writeFile(noNlPath, rawNoNl, 'utf8');
    const roNoNl = await new ExecutionLog(noNlPath).read(0);
    assert.deepEqual(roNoNl.events.map((e) => e.seq), [7]);
    assert.equal(await readFile(noNlPath, 'utf8'), rawNoNl, 'read() must not modify file');

    const writer2 = new ExecutionLog(noNlPath);
    await writer2.init();
    const nextRec = await writer2.append({ type: 'next' });
    assert.equal(nextRec.seq, 8);
    const all2 = await new ExecutionLog(noNlPath).read(0);
    assert.deepEqual(all2.events.map((e) => e.seq), [7, 8]);

    // 3) Middle corrupt line AND newline-terminated corrupt last line MUST throw execution_log_corrupt on BOTH init() and read()!
    const midCorrupt = path.join(tmp, 'mid-corrupt.jsonl');
    await writeFile(midCorrupt, '{"seq":1,"at":1,"type":"a","data":{}}\n{bad json\n{"seq":2,"at":2,"type":"b","data":{}}\n', 'utf8');
    await assert.rejects(() => new ExecutionLog(midCorrupt).read(0), (e) => e?.code === 'execution_log_corrupt');
    await assert.rejects(() => new ExecutionLog(midCorrupt).init(), (e) => e?.code === 'execution_log_corrupt');

    const termCorrupt = path.join(tmp, 'term-corrupt.jsonl');
    await writeFile(termCorrupt, '{"seq":1,"at":1,"type":"a","data":{}}\nNOT_JSON\n', 'utf8');
    await assert.rejects(() => new ExecutionLog(termCorrupt).read(0), (e) => e?.code === 'execution_log_corrupt');
    await assert.rejects(() => new ExecutionLog(termCorrupt).init(), (e) => e?.code === 'execution_log_corrupt');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('T3c: ExecutionLog serializes concurrent init/append without duplicate seqs, recovers after transient I/O error, and serializes BigInt/circular payloads', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'metainfer-b3b-t3c-'));
  try {
    // 1) Concurrent init + parallel append on pre-populated seq=5 log.
    const logPath = path.join(tmp, 'concurrent.jsonl');
    await writeFile(logPath, '{"seq":5,"at":1,"type":"seed","data":{}}\n', 'utf8');
    const log = new ExecutionLog(logPath);
    const [, r1, r2, r3] = await Promise.all([
      log.init(),
      log.append({ type: 'e1' }),
      log.append({ type: 'e2' }),
      log.append({ type: 'e3' }),
    ]);
    assert.deepEqual([r1.seq, r2.seq, r3.seq], [6, 7, 8]);

    // 2) BigInt and circular payloads serialize cleanly.
    const circ = { type: 'complex', big: 12345678901234567890n };
    circ.self = circ;
    const r4 = await log.append(circ);
    assert.equal(r4.seq, 9);
    const reread = await new ExecutionLog(logPath).read(8);
    assert.equal(reread.events.length, 1);
    assert.equal(reread.events[0].data.big, '12345678901234567890');
    assert.equal(reread.events[0].data.self, '[Circular]');

    // 3) Transient write error does not poison queue or skip seq (non-root check).
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      await chmod(logPath, 0o444);
      try {
        await assert.rejects(() => log.append({ type: 'fail_write' }), (e) => e?.code === 'EACCES');
      } finally {
        await chmod(logPath, 0o644);
      }
      const r5 = await log.append({ type: 'recovered_write' });
      assert.equal(r5.seq, 10, 'seq must not skip after failed append');
      await log.drain();
      const tail = await log.read(9);
      assert.deepEqual(tail.events.map((e) => e.seq), [10]);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('T3d: ExecutionLog bounded streaming read(after, {limit,maxBytes}) accounts UTF-8 bytes, advances on oversized single record, stops early on multi-MB log, preserves legacy unbounded read(after), and separates ENOENT vs EISDIR', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'metainfer-b3b-t3d-'));
  try {
    // 1) ENOENT preserves cursor without moving backwards; EISDIR throws.
    const missing = path.join(tmp, 'missing.jsonl');
    assert.deepEqual(await new ExecutionLog(missing).read(42), { events: [], next: 42, hasMore: false });
    const dirAsLog = path.join(tmp, 'is-a-dir');
    await mkdir(dirAsLog, { recursive: true });
    await assert.rejects(() => new ExecutionLog(dirAsLog).read(0), (e) => e?.code === 'EISDIR');

    // 2) UTF-8 multi-byte accounting + single oversized record advances `next` (never stalls).
    //    Lines 2 and 3 each have 12 Chinese chars: 65 JS code units each (130 <= 140),
    //    but 89 UTF-8 bytes each (178 > 140) — proving true UTF-8 byte accounting!
    const utf8Path = path.join(tmp, 'utf8-budget.jsonl');
    const lines = [
      JSON.stringify({ seq: 1, at: 1, type: 'big', data: { text: '中'.repeat(80) } }), // > 240 UTF-8 bytes
      JSON.stringify({ seq: 2, at: 2, type: 'small', data: { text: '中文'.repeat(6) } }), // 89 UTF-8 bytes, 65 chars
      JSON.stringify({ seq: 3, at: 3, type: 'small', data: { text: '测试'.repeat(6) } }), // 89 UTF-8 bytes, 65 chars
    ];
    await writeFile(utf8Path, `${lines.join('\n')}\n`, 'utf8');

    const log = new ExecutionLog(utf8Path);
    const p1 = await log.read(0, { maxBytes: 140 });
    assert.deepEqual(p1.events.map((e) => e.seq), [1]);
    assert.equal(p1.next, 1, 'must advance next on single oversized record');
    assert.equal(p1.hasMore, true);
    assert.equal(p1.oversized, true);

    const p2 = await log.read(p1.next, { maxBytes: 140 });
    assert.deepEqual(p2.events.map((e) => e.seq), [2]);
    assert.equal(p2.next, 2);
    assert.equal(p2.hasMore, true);

    const p3 = await log.read(p2.next, { maxBytes: 140 });
    assert.deepEqual(p3.events.map((e) => e.seq), [3]);
    assert.equal(p3.next, 3);
    assert.equal(p3.hasMore, false);

    // 3) Legacy call `new ExecutionLog(path).read(after)` WITHOUT init/options returns ALL events (lab-service.js:3732).
    const allLegacy = await new ExecutionLog(utf8Path).read(0);
    assert.deepEqual(allLegacy.events.map((e) => e.seq), [1, 2, 3]);
    assert.equal(allLegacy.hasMore, false);

    // 4) Multi-MB log (~4 MB) with a trailing corrupt marker near EOF:
    //    Bounded streaming `read(0, { limit: 3 })` MUST stop within the first 64 KiB chunk
    //    (proving it never reads the entire file into memory via readFile before slicing!).
    const hugePath = path.join(tmp, 'huge-streaming.jsonl');
    const pad = 'x'.repeat(900);
    const chunks = [];
    for (let i = 1; i <= 4200; i += 1) {
      chunks.push(`{"seq":${i},"at":1,"type":"tick","data":{"p":"${pad}"}}\n`);
    }
    // Deliberately put a `\n`-terminated corrupt line at byte ~4 MB: a full-file readFile+parse would
    // scan all 4 MB and throw execution_log_corrupt, whereas chunked streaming stops on line 4!
    chunks.push('CORRUPT_AT_4MB\n');
    await writeFile(hugePath, chunks.join(''), 'utf8');
    assert.ok((await stat(hugePath)).size > 3.5 * 1024 * 1024);

    const firstPage = await new ExecutionLog(hugePath).read(0, { limit: 3 });
    assert.deepEqual(firstPage.events.map((e) => e.seq), [1, 2, 3]);
    assert.equal(firstPage.next, 3);
    assert.equal(firstPage.hasMore, true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// T4: Transcript stable sort, whole-seq grouping, pagination bounds, edge shapes
// ============================================================================

test('T4: transcript reader sorts & groups same-seq events, keeps cursor monotonic, resolves cross-page tool names, and handles malformed/unavailable surfaces', async () => {
  function makeReader(node, readSurface) {
    return createTranscriptReader({
      ctx: { sessionQuery: readSurface ? { readSurface } : {} },
      store: { getNode: () => node },
    });
  }

  // 1) Out-of-order seq=[3, 1, 1, 2], limit=2, capturedThroughSeq=10:
  //    Page 1 gets BOTH seq=1 events (nextSeq=1, hasMore=true, does NOT adopt capturedThroughSeq=10);
  //    Page 2 gets seq=2 and seq=3 (nextSeq=10, hasMore=false, _truncated=null).
  {
    const reader = makeReader({ id: 'n1', status: 'completed', sessionId: 's1' }, async () => ({
      capturedThroughSeq: 10,
      events: [
        { seq: 3, time: 30, type: 'user/message', data: { content: 'third' } },
        { seq: 1, time: 10, type: 'user/message', data: { content: 'first-a' } },
        { seq: 1, time: 11, type: 'user/message', data: { content: 'first-b' } },
        { seq: 2, time: 20, type: 'user/message', data: { content: 'second' } },
      ],
    }));
    const p1 = await reader.read('p1', 'n1', 0, '2'); // string limit also tested!
    assert.deepEqual(p1.rows.map((r) => [r.seq, r.text]), [[1, 'first-a'], [1, 'first-b']]);
    assert.equal(p1.nextSeq, 1);
    assert.equal(p1.hasMore, true);
    assert.deepEqual(p1._truncated, { rows: { shown: 2, max: 2 } });

    const p2 = await reader.read('p1', 'n1', p1.nextSeq, 2);
    assert.deepEqual(p2.rows.map((r) => [r.seq, r.text]), [[2, 'second'], [3, 'third']]);
    assert.equal(p2.nextSeq, 10);
    assert.equal(p2.hasMore, false);
    assert.equal(p2._truncated, null);
  }

  // 2) Multi-row seq group left for next page when it doesn't fit, and single oversized group caps to maxRows
  //    with explicit truncatedInGroup while advancing nextSeq.
  {
    const reader = makeReader({ id: 'n2', status: 'running', sessionId: 's2' }, async () => ({
      capturedThroughSeq: 5,
      events: [
        { seq: 1, time: 1, type: 'user/message', data: { content: 'intro' } },
        {
          seq: 2,
          time: 2,
          type: 'assistant/message',
          data: {
            message: {
              content: [
                { type: 'reasoning', text: 'r1' },
                { type: 'text', text: 't1' },
                { type: 'text', text: 't2' },
              ],
            },
          },
        },
      ],
    }));
    const p1 = await reader.read('p1', 'n2', 0, 2);
    assert.deepEqual(p1.rows.map((r) => r.seq), [1]);
    assert.equal(p1.nextSeq, 1);
    assert.equal(p1.hasMore, true);
    assert.deepEqual(p1._truncated, { rows: { shown: 1, max: 2 } });

    const p2 = await reader.read('p1', 'n2', p1.nextSeq, 2);
    assert.equal(p2.rows.length, 2);
    assert.equal(p2.nextSeq, 5);
    assert.equal(p2.hasMore, false);
    assert.deepEqual(p2._truncated, { rows: { shown: 2, max: 2, truncatedInGroup: 1 } });
  }

  // 3) Exact page boundary + trailing non-renderable event does NOT falsely set hasMore=true,
  //    and cursor never moves backwards when capturedThroughSeq < after.
  {
    const reader = makeReader({ id: 'n3', status: 'completed', sessionId: 's3' }, async () => ({
      capturedThroughSeq: 2,
      events: [
        { seq: 1, time: 1, type: 'user/message', data: { content: 'a' } },
        { seq: 2, time: 2, type: 'user/message', data: { content: 'b' } },
        { seq: 3, time: 3, type: 'system/heartbeat', data: {} },
      ],
    }));
    const exact = await reader.read('p1', 'n3', 0, 2);
    assert.equal(exact.rows.length, 2);
    assert.equal(exact.hasMore, false);
    assert.equal(exact._truncated, null);
    assert.equal(exact.nextSeq, 3);

    const noBackwards = await reader.read('p1', 'n3', 99, 2);
    assert.equal(noBackwards.rows.length, 0);
    assert.equal(noBackwards.nextSeq, 99);
    assert.equal(noBackwards.hasMore, false);
  }

  // 4) Cross-page tool name resolution + toolCallId + plain-string & malformed content shapes.
  {
    const reader = makeReader({ id: 'n4', status: 'completed', sessionId: 's4' }, async () => ({
      capturedThroughSeq: 4,
      events: [
        {
          seq: 1,
          time: 1,
          type: 'assistant/message',
          data: { message: { content: [{ type: 'tool-call', id: 'call_42', name: 'bash_exec', arguments: { cmd: 'ls' } }] } },
        },
        {
          seq: 2,
          time: 2,
          type: 'tool/result',
          data: { message: { toolCallId: 'call_42', content: 'plain string output', isError: false } },
        },
        {
          seq: 3,
          time: 3,
          type: 'assistant/message',
          data: { message: { content: 'assistant plain string' } },
        },
        {
          seq: 4,
          time: 4,
          type: 'assistant/message',
          data: { message: { content: [null, 123, { type: 'text', text: 99 }, 'str-item', { type: 'text', text: 'ok-text' }] } },
        },
      ],
    }));
    const p2 = await reader.read('p1', 'n4', 1, 10);
    assert.equal(p2.rows[0].kind, 'tool-result');
    assert.equal(p2.rows[0].name, 'bash_exec', 'must resolve tool name from earlier seq <= after');
    assert.equal(p2.rows[0].toolCallId, 'call_42');
    assert.equal(p2.rows[0].text, 'plain string output');
    assert.equal(p2.rows[1].kind, 'assistant');
    assert.equal(p2.rows[1].text, 'assistant plain string');
    assert.deepEqual(p2.rows.slice(2).map((r) => r.text), ['str-item', 'ok-text']);
  }

  // 5) Missing sessionId preserves running state & consistent shape; missing/throwing readSurface marks unavailable:true.
  {
    const noSess = await makeReader({ id: 'n5', status: 'running', sessionId: null }, async () => ({ events: [] })).read('p1', 'n5', 7);
    assert.deepEqual(noSess, { rows: [], nextSeq: 7, running: true, hasMore: false, _truncated: null });

    const missingFn = await makeReader({ id: 'n6', status: 'running', sessionId: 's6' }, null).read('p1', 'n6', 4);
    assert.deepEqual(missingFn, { rows: [], nextSeq: 4, running: true, hasMore: false, _truncated: null, unavailable: true });

    const throwingFn = await makeReader({ id: 'n7', status: 'completed', sessionId: 's7' }, async () => {
      throw new Error('session store down');
    }).read('p1', 'n7', 4);
    assert.deepEqual(throwingFn, { rows: [], nextSeq: 4, running: false, hasMore: false, _truncated: null, unavailable: true });
  }
});

// ============================================================================
// T5: Failure attribution contracts, cycle/AggregateError/BigInt, bounds
// ============================================================================

test('T5: failure helpers preserve contracts, scan attempts newest-first without completed masking, handle cycles/AggregateError/BigInt, validate timeout candidates, and bound invalid max', () => {
  // 1) Existing contracts: Error.message stays raw (code separate in diagnostic), plain object renders `code: message`.
  const realErr = Object.assign(new Error('rate limited'), { code: 'E_RATE' });
  assert.equal(failureMessage(realErr), 'rate limited');
  assert.equal(failureCode(realErr), 'E_RATE');
  assert.equal(failureMessage({ code: 'E_PLAIN', message: 'bad payload' }), 'E_PLAIN: bad payload');
  assert.equal(nodeFailureReason({ error: { code: 'E_TOP', message: 'top wins' }, attempts: [{ error: 'older' }] }), 'E_TOP: top wins');

  // 2) Newest-first attempt scanning (error then stopReason on same attempt), completed never masks real failure.
  assert.equal(
    nodeFailureReason({
      attempts: [
        { attempt: 1, status: 'failed', error: 'first attempt oom' },
        { attempt: 2, status: 'failed', error: 'second attempt segfault', stopReason: 'error' },
      ],
    }),
    'second attempt segfault',
  );
  assert.equal(
    nodeFailureReason({
      attempts: [
        { attempt: 1, status: 'failed', error: 'real failure' },
        { attempt: 2, status: 'completed', stopReason: 'completed' },
      ],
    }),
    'real failure',
  );
  assert.equal(
    nodeFailureReason({
      attempts: [{ attempt: 1, status: 'failed', stopReason: 'completed' }],
      termination: { reason: 'host_shutdown' },
    }),
    'host_shutdown',
  );
  assert.equal(
    nodeFailureReason({
      sandboxGate: { blockers: ['gpu_pool_empty'] },
    }),
    'gpu_pool_empty',
  );

  // 3) Cause cycle, nested AggregateError, BigInt, circular & huge plain objects.
  const cycA = new Error('');
  const cycB = new Error('');
  cycA.cause = cycB;
  cycB.cause = cycA;
  assert.equal(failureMessage(cycA), 'unknown failure (no error detail was provided)');
  assert.equal(failureCode(cycA), null);

  const leafErr = Object.assign(new Error('leaf timeout'), { code: 'E_LEAF' });
  const nestedAgg = new AggregateError([new AggregateError([leafErr], ''), new Error('secondary')], '');
  assert.equal(failureMessage(nestedAgg), 'leaf timeout; secondary');
  assert.equal(failureCode(new Error('wrap', { cause: nestedAgg })), 'E_LEAF');

  assert.equal(failureMessage(98765432109876543210n), '98765432109876543210n');
  const circPlain = { tag: 'x', big: 7n, huge: 'a'.repeat(5000) };
  circPlain.self = circPlain;
  const renderedCirc = failureMessage(circPlain);
  assert.ok(renderedCirc.includes('"tag":"x"') && renderedCirc.includes('"big":"7n"') && renderedCirc.length <= 512);

  // 4) failureDiagnostic validates every timeoutMs candidate strictly as positive finite number.
  assert.equal(failureDiagnostic({ timeboxMs: 0, timeboxMinutes: 2 }, 'timeout', new Error('t')).timeoutMs, 120_000);
  assert.equal(failureDiagnostic({ timeboxMs: NaN, timeboxMinutes: -1, deadlineAt: 5000, timestamps: { startedAt: 0 } }, 'timeout', new Error('t')).timeoutMs, 5000);
  assert.equal('timeoutMs' in failureDiagnostic({ timeboxMs: true, timeboxMinutes: 0, deadlineAt: 100, timestamps: { startedAt: 200 } }, 'timeout', new Error('t')), false);

  // 5) Invalid max (0, -5, NaN, Infinity) returns bounded non-empty string; empty failure record has explicit fallback.
  for (const badMax of [0, -10, NaN, Infinity]) {
    const out = nodeFailureReason({ error: 'x'.repeat(300) }, badMax);
    assert.equal(out.length, 160);
  }
  assert.equal(nodeFailureReason({}), 'unknown failure (no error detail was provided)');

  // 6) Batch 3b-r1: empty-field placeholder object must NOT mask latest attempt failure,
  //    while non-empty custom structured fields remain preserved.
  assert.equal(
    failureMessage({ message: '', error: '', reason: '', code: '' }),
    'unknown failure (no error detail was provided)',
  );
  assert.equal(
    nodeFailureReason({
      error: { message: '', error: '', reason: '', code: '' },
      attempts: [{ attempt: 1, status: 'failed', error: 'OOM killed' }],
    }),
    'OOM killed',
  );
  assert.equal(
    failureMessage({ message: '', code: '', detail: 'disk full' }),
    '{"detail":"disk full"}',
  );
});

// ============================================================================
// Batch 3b-r1 targeted regressions (Findings 1–6 + extra compatibility items)
// ============================================================================

test('T6a (real Git, Finding 1 P0): removeWorktree never maps POSIX backslash to / and never lexically collapses missing/../ok or guesses on ambiguous errors', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'metainfer-b3b-r1-f1-'));
  try {
    const repo = await initTempRepo(tmp, 'main-repo');
    const removeCalls = [];
    const engine = createGitEngine(realSubprocessCtx(({ argv }) => {
      if (argv.includes('worktree') && argv.includes('remove')) removeCalls.push(argv);
      return null;
    }));

    // 1) Register linked worktree at tmp/work/x with an uncommitted marker file.
    const wtSlash = path.join(tmp, 'work', 'x');
    await mkdir(path.dirname(wtSlash), { recursive: true });
    gitSync(repo, 'worktree', 'add', '-b', 'exp/slash', '--', wtSlash, 'HEAD');
    const markerSlash = path.join(wtSlash, 'UNCOMMITTED_MARKER.txt');
    await writeFile(markerSlash, 'keep-slash\n', 'utf8');

    // Pass literal POSIX filename `tmp/work\x` (does NOT exist on disk).
    if (process.platform !== 'win32') {
      const backslashTarget = path.join(tmp, 'work\\x');
      assert.equal(await engine.removeWorktree(repo, backslashTarget), false);
      assert.equal(removeCalls.length, 0, 'must never issue git worktree remove for nonexistent POSIX backslash path');
      assert.equal(fs.existsSync(wtSlash), true, 'real work/x worktree must remain intact');
      assert.equal(await readFile(markerSlash, 'utf8'), 'keep-slash\n');
      assert.equal(gitSync(repo, 'worktree', 'list', '--porcelain', '-z').includes(`worktree ${wtSlash}\0`), true);
    }

    // 2) Register linked worktree at tmp/ok with an uncommitted marker file; pass tmp/missing/../ok.
    const wtOk = path.join(tmp, 'ok');
    gitSync(repo, 'worktree', 'add', '-b', 'exp/ok', '--', wtOk, 'HEAD');
    const markerOk = path.join(wtOk, 'UNCOMMITTED_MARKER.txt');
    await writeFile(markerOk, 'keep-ok\n', 'utf8');

    const missingDotDot = `${tmp}/missing/../ok`;
    assert.equal(await engine.removeWorktree(repo, missingDotDot), false);
    assert.equal(removeCalls.length, 0, 'must never issue git worktree remove for missing/../ok');
    assert.equal(fs.existsSync(wtOk), true, 'real tmp/ok worktree must remain intact');
    assert.equal(await readFile(markerOk, 'utf8'), 'keep-ok\n');
    assert.equal(gitSync(repo, 'worktree', 'list', '--porcelain', '-z').includes(`worktree ${wtOk}\0`), true);

    // 3) Ambiguous/unresolvable target error (ENOTDIR through regular file, or ELOOP symlink cycle)
    //    must throw worktree_conflict without falling back to raw string or calling remove.
    const regularFile = path.join(tmp, 'not-a-dir');
    await writeFile(regularFile, 'file', 'utf8');
    await assert.rejects(
      () => engine.removeWorktree(repo, `${regularFile}/../ok`),
      (err) => err instanceof LabError && err.code === 'worktree_conflict',
    );
    const loopA = path.join(tmp, 'loop-a');
    const loopB = path.join(tmp, 'loop-b');
    await symlink(loopB, loopA);
    await symlink(loopA, loopB);
    await assert.rejects(
      () => engine.removeWorktree(repo, loopA),
      (err) => err instanceof LabError && err.code === 'worktree_conflict',
    );
    assert.equal(removeCalls.length, 0);
    assert.equal(fs.existsSync(wtOk), true);

    // 4) Positive control: legitimate symlink+.. still removes the exact real linked worktree.
    const linkSub = path.join(tmp, 'link-to-work');
    await symlink(path.join(tmp, 'work'), linkSub);
    assert.equal(await engine.removeWorktree(repo, `${linkSub}/../ok`), true);
    assert.equal(fs.existsSync(wtOk), false);
    assert.equal(fs.existsSync(wtSlash), true, 'sibling worktree must stay intact');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('T6b (real Git, Finding 2 P1): commitWorktree inspects real cwd across symlink+.., and ensureRepoExcludes follows multi-hop symlinks + preserves raw non-UTF-8 bytes', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'metainfer-b3b-r1-f2-'));
  try {
    const engine = createGitEngine(realSubprocessCtx());

    // 1) commitWorktree with worktreePath = view/link/../linked where view/link -> parent/subdir
    //    and real parent/linked has an untracked 2 MiB file (maxFileMb=1).
    const repo = await initTempRepo(tmp, 'main-repo');
    const parent = path.join(tmp, 'parent');
    const subdir = path.join(parent, 'subdir');
    const linked = path.join(parent, 'linked');
    const view = path.join(tmp, 'view');
    await mkdir(subdir, { recursive: true });
    await mkdir(view, { recursive: true });
    gitSync(repo, 'worktree', 'add', '-b', 'exp/symlink-cwd', '--', linked, 'HEAD');
    const headBefore = gitSync(linked, 'rev-parse', 'HEAD').trim();
    await writeFile(path.join(linked, 'capture-2mb.bin'), Buffer.alloc(2 * 1024 * 1024, 0x55));
    await symlink(subdir, path.join(view, 'link'));

    const viaSymlinkCwd = `${view}/link/../linked`;
    const untrackedViaLink = await engine.untrackedFiles(viaSymlinkCwd);
    assert.equal(untrackedViaLink.some((f) => f.path === 'capture-2mb.bin' && f.size === 2 * 1024 * 1024), true);

    await assert.rejects(
      () => engine.commitWorktree(
        { config: { diskPolicy: { maxFileMb: 1 } } },
        { git: { worktreePath: viaSymlinkCwd } },
        'must refuse 2MiB via symlink cwd',
      ),
      (err) => err instanceof LabError && err.code === 'artifact_too_large',
    );
    assert.equal(gitSync(linked, 'rev-parse', 'HEAD').trim(), headBefore, 'HEAD must be unchanged on refusal');
    assert.equal(gitSync(linked, 'diff', '--cached', '--name-only').trim(), '', 'index must be unchanged on refusal');

    // 2) ensureRepoExcludes multi-hop symlink chain + raw non-UTF-8 bytes:
    //    .git/info/exclude -> viewEx/via/inner.link
    //    viewEx/via -> settings/real-sub
    //    settings/real-sub/inner.link -> ../actual   (resolves to settings/actual, NOT viewEx/actual!)
    const repoEx = await initTempRepo(tmp, 'excl-multihop');
    const viewEx = path.join(tmp, 'viewEx');
    const settingsDir = path.join(tmp, 'settings');
    const realSub = path.join(settingsDir, 'real-sub');
    await mkdir(viewEx, { recursive: true });
    await mkdir(realSub, { recursive: true });

    const realActual = path.join(settingsDir, 'actual');
    const bystanderActual = path.join(viewEx, 'actual');
    const rawNonUtf8Prefix = Buffer.from([0x23, 0x20, 0xff, 0x0d, 0x0a]); // `# <0xff>\r\n`
    const bystanderBytes = Buffer.from('# bystander must stay untouched\n');
    await writeFile(realActual, rawNonUtf8Prefix);
    await writeFile(bystanderActual, bystanderBytes);

    await symlink(realSub, path.join(viewEx, 'via'));
    await symlink('../actual', path.join(realSub, 'inner.link'));
    const excludeLink = path.join(repoEx, '.git', 'info', 'exclude');
    await rm(excludeLink, { force: true });
    await symlink(path.join(viewEx, 'via', 'inner.link'), excludeLink);

    assert.equal(await engine.ensureRepoExcludes(repoEx), true);
    // Real target received excludes AND preserved raw bytes 23 20 ff 0d 0a verbatim!
    const actualBytes = await readFile(realActual);
    assert.deepEqual(actualBytes.subarray(0, rawNonUtf8Prefix.length), rawNonUtf8Prefix, 'raw non-UTF-8 bytes must be preserved bit-for-bit');
    assert.equal(actualBytes.includes(Buffer.from('*.pyc\r\n')), true);
    // Bystander file has ZERO byte changes!
    assert.deepEqual(await readFile(bystanderActual), bystanderBytes, 'bystander view/actual must not be modified');
    // All symlinks remain intact!
    assert.equal((await lstat(excludeLink)).isSymbolicLink(), true);
    assert.equal((await lstat(path.join(viewEx, 'via'))).isSymbolicLink(), true);
    assert.equal((await lstat(path.join(realSub, 'inner.link'))).isSymbolicLink(), true);
    // Real Git actually reads the updated exclude file via the symlink chain!
    assert.equal(gitSync(repoEx, 'check-ignore', 'foo.pyc').trim(), 'foo.pyc');

    // 3) Dangling variant of the same multi-hop chain: settings/dangling-actual does not exist yet,
    //    bystander viewEx/dangling-actual exists -> creates settings/dangling-actual, bystander untouched.
    const repoExDangling = await initTempRepo(tmp, 'excl-multihop-dangling');
    const realDanglingActual = path.join(settingsDir, 'dangling-actual');
    const bystanderDangling = path.join(viewEx, 'dangling-actual');
    await writeFile(bystanderDangling, bystanderBytes);
    await symlink('../dangling-actual', path.join(realSub, 'dangling.link'));
    const excludeDanglingLink = path.join(repoExDangling, '.git', 'info', 'exclude');
    await rm(excludeDanglingLink, { force: true });
    await symlink(path.join(viewEx, 'via', 'dangling.link'), excludeDanglingLink);

    assert.equal(await engine.ensureRepoExcludes(repoExDangling), true);
    assert.equal(fs.existsSync(realDanglingActual), true);
    assert.deepEqual(await readFile(bystanderDangling), bystanderBytes);
    assert.equal((await lstat(excludeDanglingLink)).isSymbolicLink(), true);
    assert.equal(gitSync(repoExDangling, 'check-ignore', 'bar.pyc').trim(), 'bar.pyc');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('T6c (real Git + controlled double, Finding 3 P1 + extra): corrupted parent .git/config refuses local-init, truncated decision outputs fail closed, invalid HEAD/config-get errors rejected, ensureWorktree validates baseCommit, U+0001 rejected, local bare push with spaces succeeds', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'metainfer-b3b-r1-f3-'));
  try {
    const realEngine = createGitEngine(realSubprocessCtx());

    // 1) Real Git: corrupted parent `.git/config` + prepareRepo on subdirectory with files -> MUST refuse, NEVER git init!
    const badParent = await initTempRepo(tmp, 'corrupt-parent');
    const subDir = path.join(badParent, 'sub-app');
    await mkdir(subDir, { recursive: true });
    await writeFile(path.join(subDir, 'app.js'), 'console.log(1);\n', 'utf8');
    await writeFile(path.join(badParent, '.git', 'config'), '[core\n  broken = yes\n', 'utf8');

    await assert.rejects(
      () => realEngine.prepareRepo(subDir),
      (err) => err instanceof LabError && err.code === 'git_failed',
    );
    assert.equal(fs.existsSync(path.join(subDir, '.git')), false, 'must never run git init in subdir of corrupt parent repo');

    // Positive control: genuine plain directory still initializes cleanly.
    const plainOk = path.join(tmp, 'genuine-plain');
    await mkdir(plainOk, { recursive: true });
    const inited = await realEngine.prepareRepo(plainOk);
    assert.equal(inited.prepared, 'local-init');

    // 2) Controlled double: truncated `diff --cached` in ensureInitialCommit MUST NOT fall back to `add -A`!
    {
      const calls = [];
      const truncInitEngine = createGitEngine({
        subprocess: {
          spawn({ argv }) {
            calls.push(argv);
            if (argv.includes('--version')) return fakeHandle({ exitCode: 0, stdout: 'git version 2.43.0\n' });
            if (argv.includes('--is-bare-repository')) return fakeHandle({ exitCode: 0, stdout: 'false\n' });
            if (argv.includes('--show-toplevel')) return fakeHandle({ exitCode: 0, stdout: `${plainOk}\n` });
            if (argv.includes('HEAD') && argv.includes('--verify')) return fakeHandle({ exitCode: 1, stdout: '' }); // unborn
            if (argv.includes('status')) return fakeHandle({ exitCode: 0, stdout: '?? unrelated.txt\n' });
            if (argv.includes('--cached')) return fakeHandle({ exitCode: 0, stdout: '', lossy: true });
            return fakeHandle({ exitCode: 0 });
          },
        },
      });
      await assert.rejects(
        () => truncInitEngine.prepareRepo(plainOk),
        (err) => err instanceof LabError && err.code === 'git_output_truncated',
      );
      assert.equal(calls.some((a) => a.includes('add') || a.includes('commit')), false);
    }

    // 3) Controlled double: truncated `status --porcelain` in commitWorktree and finishMergeInWorktree throws git_output_truncated!
    {
      const truncCommitEngine = createGitEngine({
        subprocess: {
          spawn({ argv }) {
            if (argv.includes('--show-toplevel')) return fakeHandle({ exitCode: 0, stdout: `${plainOk}\n` });
            if (argv.includes('ls-files') || argv.includes('diff')) return fakeHandle({ exitCode: 0, stdout: '' });
            if (argv.includes('--verify') && argv.includes('HEAD')) return fakeHandle({ exitCode: 0, stdout: `${'a'.repeat(40)}\n` });
            if (argv.includes('add')) return fakeHandle({ exitCode: 0 });
            if (argv.includes('status')) return fakeHandle({ exitCode: 0, stdout: '', lossy: true });
            return fakeHandle({ exitCode: 0 });
          },
        },
      });
      await assert.rejects(
        () => truncCommitEngine.commitWorktree({}, { git: { worktreePath: plainOk } }, 'msg'),
        (err) => err instanceof LabError && err.code === 'git_output_truncated',
      );

      const truncMergeEngine = createGitEngine({
        subprocess: {
          spawn({ argv }) {
            if (argv.includes('--show-toplevel')) return fakeHandle({ exitCode: 0, stdout: `${plainOk}\n` });
            if (argv.includes('--diff-filter=U')) return fakeHandle({ exitCode: 0, stdout: '' });
            if (argv.includes('MERGE_HEAD')) return fakeHandle({ exitCode: 1, stdout: '' });
            if (argv.includes('status')) return fakeHandle({ exitCode: 0, stdout: '', lossy: true });
            return fakeHandle({ exitCode: 0 });
          },
        },
      });
      await assert.rejects(
        () => truncMergeEngine.finishMergeInWorktree(plainOk, 'msg'),
        (err) => err instanceof LabError && err.code === 'git_output_truncated',
      );
    }

    // 4) Controlled double: non-empty but invalid commit hash ('ok') rejected; 40-char SHA-1 and 64-char SHA-256 accepted!
    {
      const badHashEngine = createGitEngine({
        subprocess: {
          spawn({ argv }) {
            if (argv.includes('rev-parse')) return fakeHandle({ exitCode: 0, stdout: 'ok\n' });
            return fakeHandle({ exitCode: 0 });
          },
        },
      });
      await assert.rejects(() => badHashEngine.headOf(plainOk), (e) => e?.code === 'git_failed');
      await assert.rejects(() => badHashEngine.resolveBranch(plainOk, 'main'), (e) => e?.code === 'git_failed');

      const sha256 = 'f'.repeat(64);
      const sha256Engine = createGitEngine({
        subprocess: {
          spawn({ argv }) {
            if (argv.includes('rev-parse')) return fakeHandle({ exitCode: 0, stdout: `${sha256}\n` });
            return fakeHandle({ exitCode: 0 });
          },
        },
      });
      assert.equal(await sha256Engine.headOf(plainOk), sha256);
      assert.equal(await sha256Engine.resolveBranch(plainOk, 'main'), sha256);
    }

    // 5) Controlled double: `config --get user.name` returning exit 128 throws git_failed instead of blindly writing identity!
    {
      const calls = [];
      const cfgErrEngine = createGitEngine({
        subprocess: {
          spawn({ argv }) {
            calls.push(argv);
            if (argv.includes('--show-toplevel')) return fakeHandle({ exitCode: 0, stdout: `${plainOk}\n` });
            if (argv.includes('--diff-filter=U')) return fakeHandle({ exitCode: 0, stdout: '' });
            if (argv.includes('MERGE_HEAD')) return fakeHandle({ exitCode: 0, stdout: `${'b'.repeat(40)}\n` });
            if (argv.includes('status')) return fakeHandle({ exitCode: 0, stdout: 'M a.txt\n' });
            if (argv.includes('add')) return fakeHandle({ exitCode: 0 });
            if (argv.includes('config') && argv.includes('--get')) {
              return fakeHandle({ exitCode: 128, stderr: 'fatal: bad config line 1' });
            }
            return fakeHandle({ exitCode: 0 });
          },
        },
      });
      await assert.rejects(
        () => cfgErrEngine.finishMergeInWorktree(plainOk, 'merge'),
        (err) => err instanceof LabError && err.code === 'git_failed',
      );
      assert.equal(calls.some((a) => a.includes('commit')), false);
    }

    // 6) Real Git: ensureWorktree when branch already exists MUST reject invalid baseCommit ('not-a-known-commit')
    //    AND reject an unrelated valid commit, while allowing legitimate ancestor retry!
    const wtRepo = await initTempRepo(tmp, 'wt-base-check');
    const base1 = gitSync(wtRepo, 'rev-parse', 'HEAD').trim();
    gitSync(wtRepo, 'branch', 'exp/already', base1);
    // Create an unrelated commit on main that is NOT an ancestor of exp/already
    await writeFile(path.join(wtRepo, 'extra.txt'), 'more\n', 'utf8');
    gitSync(wtRepo, 'add', 'extra.txt');
    gitSync(wtRepo, 'commit', '-m', 'advance main');
    const unrelatedHead = gitSync(wtRepo, 'rev-parse', 'HEAD').trim();

    const wtBadBase = path.join(tmp, 'wt-bad-base');
    await assert.rejects(
      () => realEngine.ensureWorktree(
        { repo: { path: wtRepo } },
        { git: { worktreePath: wtBadBase, branch: 'exp/already', baseCommit: 'not-a-known-commit' } },
      ),
      (err) => err instanceof LabError && err.code === 'bad_request',
    );
    assert.equal(fs.existsSync(wtBadBase), false);

    const wtUnrelated = path.join(tmp, 'wt-unrelated');
    await assert.rejects(
      () => realEngine.ensureWorktree(
        { repo: { path: wtRepo } },
        { git: { worktreePath: wtUnrelated, branch: 'exp/already', baseCommit: unrelatedHead } },
      ),
      (err) => err instanceof LabError && err.code === 'worktree_conflict',
    );
    assert.equal(fs.existsSync(wtUnrelated), false);

    // Legitimate retry with actual ancestor `base1` attaches cleanly!
    const wtRetryOk = path.join(tmp, 'wt-retry-ok');
    const retryRes = await realEngine.ensureWorktree(
      { repo: { path: wtRepo } },
      { git: { worktreePath: wtRetryOk, branch: 'exp/already', baseCommit: base1 } },
    );
    assert.equal(retryRes.reused, false);
    assert.equal(gitSync(wtRetryOk, 'symbolic-ref', '--short', 'HEAD').trim(), 'exp/already');

    // 7) Extra compatibility: non-whitespace control char (U+0001) rejected with 0 spawns,
    //    AND local absolute bare repo path WITH spaces works in pushProject!
    let ctrlSpawns = 0;
    const ctrlEngine = createGitEngine({
      subprocess: { spawn: () => { ctrlSpawns += 1; return fakeHandle({ exitCode: 0 }); } },
    });
    await assert.rejects(() => ctrlEngine.listRefs(tmp, 'refs/heads/\x01bad'), (e) => e?.code === 'bad_request');
    await assert.rejects(() => ctrlEngine.resolveBranch(tmp, 'main\x01'), (e) => e?.code === 'bad_branch');
    await assert.rejects(() => ctrlEngine.tagCommit(tmp, 'v1\x01', 'HEAD'), (e) => e?.code === 'bad_request');
    await assert.rejects(() => ctrlEngine.pushProject(tmp, 'bad remote', ['refs/heads/main']), (e) => e?.code === 'bad_request');
    await assert.rejects(() => ctrlEngine.pushProject(tmp, '/tmp/bad\x01path.git', ['refs/heads/main']), (e) => e?.code === 'bad_request');
    assert.equal(ctrlSpawns, 0);

    const bareWithSpaces = path.join(tmp, 'local bare repo with spaces.git');
    gitSync(tmp, 'init', '--bare', bareWithSpaces);
    const pushSpaceRes = await realEngine.pushProject(wtRepo, bareWithSpaces, ['refs/heads/main']);
    assert.equal(pushSpaceRes.remote, bareWithSpaces);
    assert.equal(gitSync(bareWithSpaces, 'rev-parse', 'refs/heads/main').trim(), unrelatedHead);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('T6d (Finding 4 P1): ExecutionLog rejects dangling relative symlink via symlinked dir (view/../record.jsonl) BEFORE any mkdir/append/truncate side effects', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'metainfer-b3b-r1-f4-'));
  const prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(tmp, 'dsh-home');
  try {
    const execRoot = path.join(process.env.DSH_HOME, 'metainfer-research-lab', 'executions');
    const nodeDir = path.join(execRoot, 'p', 'n');
    const outsideOther = path.join(tmp, 'other');
    const outsideSub = path.join(outsideOther, 'sub');
    await mkdir(nodeDir, { recursive: true });
    await mkdir(outsideSub, { recursive: true });

    // Managed dir p/n has `view -> /tmp/.../other/sub` and dangling relative `run.jsonl -> view/../record.jsonl`!
    await symlink(outsideSub, path.join(nodeDir, 'view'));
    const runLink = path.join(nodeDir, 'run.jsonl');
    await symlink('view/../record.jsonl', runLink);
    const outsideRecord = path.join(outsideOther, 'record.jsonl');

    assert.throws(() => executionLogPath('p', 'n', 'run'), (e) => e?.code === 'invalid_execution_log_path');
    const log = new ExecutionLog(runLink);
    await assert.rejects(() => log.init(), (e) => e?.code === 'invalid_execution_log_path');
    await assert.rejects(() => log.append({ type: 'must-not-create' }), (e) => e?.code === 'invalid_execution_log_path');
    await assert.rejects(() => log.read(0), (e) => e?.code === 'invalid_execution_log_path');
    assert.equal(fs.existsSync(outsideRecord), false, 'first write must NEVER create record outside log root');

    // Direct raw path `.../p/n/view/../record.jsonl` also rejected before any write!
    const directViaView = new ExecutionLog(`${nodeDir}/view/../record.jsonl`);
    await assert.rejects(() => directViaView.append({ type: 'direct-escape' }), (e) => e?.code === 'invalid_execution_log_path');
    assert.equal(fs.existsSync(outsideRecord), false);

    // Dangling dir symlink `badview -> /tmp/.../other/nonexistent-sub` + `run2.jsonl -> badview/../record.jsonl` -> rejected!
    await symlink(path.join(outsideOther, 'nonexistent-sub'), path.join(nodeDir, 'badview'));
    await symlink('badview/../record.jsonl', path.join(nodeDir, 'run2.jsonl'));
    assert.throws(() => executionLogPath('p', 'n', 'run2'), (e) => e?.code === 'invalid_execution_log_path');
    await assert.rejects(() => new ExecutionLog(path.join(nodeDir, 'run2.jsonl')).append({ type: 'x' }), (e) => e?.code === 'invalid_execution_log_path');
    assert.equal(fs.existsSync(outsideRecord), false);
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    await rm(tmp, { recursive: true, force: true });
  }
});

test('T6e (Finding 5 P1): ExecutionLog preserves complete-but-invalid JSON tail with execution_log_corrupt, rejects non-integer/duplicate/out-of-order/overflow seqs, and keeps gapped logs compatible', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'metainfer-b3b-r1-f5-'));
  try {
    // 1) Valid seq=7\n followed by COMPLETE JSON with invalid shape `{"seq":"eight","type":"preserve"}` (NO trailing \n):
    //    BOTH read() and init()/append() must throw execution_log_corrupt and keep bytes 100% intact!
    const badTailPath = path.join(tmp, 'complete-invalid-tail.jsonl');
    const badTailRaw = '{"seq":7,"at":1000,"type":"ok","data":{}}\n{"seq":"eight","type":"preserve"}';
    await writeFile(badTailPath, badTailRaw, 'utf8');

    await assert.rejects(() => new ExecutionLog(badTailPath).read(0), (e) => e?.code === 'execution_log_corrupt');
    await assert.rejects(() => new ExecutionLog(badTailPath).init(), (e) => e?.code === 'execution_log_corrupt');
    await assert.rejects(() => new ExecutionLog(badTailPath).append({ type: 'x' }), (e) => e?.code === 'execution_log_corrupt');
    assert.equal(await readFile(badTailPath, 'utf8'), badTailRaw, 'complete-but-invalid JSON record must never be truncated or deleted');

    // 2) Fractional seq [1, 1.5, 2], out-of-order [3, 1, 2], duplicate [1, 2, 2, 3]:
    //    Bounded read, unbounded read, and init/append all diagnose execution_log_corrupt and protect file bytes!
    for (const [name, seqs, limit] of [
      ['fractional', [1, 1.5, 2], 1],
      ['out-of-order', [3, 1, 2], 1],
      ['duplicate', [1, 2, 2, 3], 2],
      ['zero-seq', [0, 1], 1],
    ]) {
      const p = path.join(tmp, `${name}.jsonl`);
      const content = `${seqs.map((s) => JSON.stringify({ seq: s, at: 1, type: 'e', data: {} })).join('\n')}\n`;
      await writeFile(p, content, 'utf8');
      await assert.rejects(() => new ExecutionLog(p).read(0), (e) => e?.code === 'execution_log_corrupt', `${name} unbounded read`);
      await assert.rejects(async () => {
        const log = new ExecutionLog(p);
        let cursor = 0;
        for (let guard = 0; guard < 10; guard += 1) {
          const page = await log.read(cursor, { limit });
          if (!page.hasMore) break;
          cursor = page.next;
        }
      }, (e) => e?.code === 'execution_log_corrupt', `${name} bounded pagination must diagnose rather than skip or loop`);
      await assert.rejects(() => new ExecutionLog(p).init(), (e) => e?.code === 'execution_log_corrupt', `${name} init`);
      assert.equal(await readFile(p, 'utf8'), content, `${name} original file bytes preserved`);
    }

    // 3) Overflow at Number.MAX_SAFE_INTEGER refuses duplicate seq on append.
    const maxPath = path.join(tmp, 'max-safe.jsonl');
    await writeFile(maxPath, `${JSON.stringify({ seq: Number.MAX_SAFE_INTEGER, at: 1, type: 'e', data: {} })}\n`, 'utf8');
    const maxLog = new ExecutionLog(maxPath);
    await maxLog.init();
    await assert.rejects(() => maxLog.append({ type: 'overflow' }), (e) => e?.code === 'execution_log_corrupt');

    // 4) Normal gapped log [1, 5, 10] remains fully compatible with unbounded read, paginated read, and append!
    const gappedPath = path.join(tmp, 'gapped.jsonl');
    await writeFile(
      gappedPath,
      [1, 5, 10].map((s) => JSON.stringify({ seq: s, at: 1, type: 'ok', data: { s } })).join('\n') + '\n',
      'utf8',
    );
    const gappedLog = new ExecutionLog(gappedPath);
    assert.deepEqual((await gappedLog.read(0)).events.map((e) => e.seq), [1, 5, 10]);
    const gp1 = await gappedLog.read(0, { limit: 1 });
    assert.deepEqual(gp1.events.map((e) => e.seq), [1]);
    assert.equal(gp1.next, 1);
    assert.equal(gp1.hasMore, true);
    const gp2 = await gappedLog.read(gp1.next, { limit: 1 });
    assert.deepEqual(gp2.events.map((e) => e.seq), [5]);
    assert.equal(gp2.next, 5);
    assert.equal(gp2.hasMore, true);
    const gp3 = await gappedLog.read(gp2.next, { limit: 1 });
    assert.deepEqual(gp3.events.map((e) => e.seq), [10]);
    assert.equal(gp3.next, 10);
    assert.equal(gp3.hasMore, false);
    const rec11 = await gappedLog.append({ type: 'next' });
    assert.equal(rec11.seq, 11);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('T6f (Finding 6 P1): transcript reader handles 180,000-block events in first/middle/later groups without stack overflow and ignores fractional seq=1.5', async () => {
  const hugeBlocks = Array.from({ length: 180_000 }, (_, i) => ({ type: 'text', text: `b${i}` }));
  function makeReader(events, capturedThroughSeq = 10) {
    return createTranscriptReader({
      ctx: { sessionQuery: { readSurface: async () => ({ capturedThroughSeq, events }) } },
      store: { getNode: () => ({ id: 'n-huge', status: 'completed', sessionId: 's-huge' }) },
    });
  }

  // 1) Huge 180,000-block event as the 1st group (seq=1), followed by seq=2, limit=2.
  {
    const reader = makeReader([
      { seq: 1, time: 1, type: 'assistant/message', data: { message: { content: hugeBlocks } } },
      { seq: 2, time: 2, type: 'user/message', data: { content: 'tail' } },
    ], 5);
    const p1 = await reader.read('p1', 'n-huge', 0, 2);
    assert.deepEqual(p1.rows.map((r) => r.text), ['b0', 'b1']);
    assert.equal(p1.nextSeq, 1);
    assert.equal(p1.hasMore, true);
    assert.deepEqual(p1._truncated, { rows: { shown: 2, max: 2, truncatedInGroup: 179_998 } });

    const p2 = await reader.read('p1', 'n-huge', p1.nextSeq, 2);
    assert.deepEqual(p2.rows.map((r) => r.text), ['tail']);
    assert.equal(p2.nextSeq, 5);
    assert.equal(p2.hasMore, false);
    assert.equal(p2._truncated, null);
  }

  // 2) Huge 180,000-block event as the 3rd group (seq=3): page 1 must NOT fail or allocate seq=3 rows!
  {
    const reader = makeReader([
      { seq: 1, time: 1, type: 'user/message', data: { content: 'one' } },
      { seq: 2, time: 2, type: 'user/message', data: { content: 'two' } },
      { seq: 3, time: 3, type: 'assistant/message', data: { message: { content: hugeBlocks } } },
    ], 3);
    const p1 = await reader.read('p1', 'n-huge', 0, 2);
    assert.deepEqual(p1.rows.map((r) => r.text), ['one', 'two']);
    assert.equal(p1.nextSeq, 2);
    assert.equal(p1.hasMore, true);

    const p2 = await reader.read('p1', 'n-huge', p1.nextSeq, 2);
    assert.deepEqual(p2.rows.map((r) => r.text), ['b0', 'b1']);
    assert.equal(p2.nextSeq, 3);
    assert.equal(p2.hasMore, false);
    assert.deepEqual(p2._truncated, { rows: { shown: 2, max: 2, truncatedInGroup: 179_998 } });
  }

  // 3) Huge 180,000-block event as the 2nd group (seq=2) when seq=1 takes 1 row of limit=2:
  //    Page 1 defers seq=2 cleanly in O(1); page 2 emits first 2 rows + exact truncatedInGroup.
  {
    const reader = makeReader([
      { seq: 1, time: 1, type: 'user/message', data: { content: 'one' } },
      { seq: 2, time: 2, type: 'assistant/message', data: { message: { content: hugeBlocks } } },
    ], 2);
    const p1 = await reader.read('p1', 'n-huge', 0, 2);
    assert.deepEqual(p1.rows.map((r) => r.text), ['one']);
    assert.equal(p1.nextSeq, 1);
    assert.equal(p1.hasMore, true);

    const p2 = await reader.read('p1', 'n-huge', p1.nextSeq, 2);
    assert.deepEqual(p2.rows.map((r) => r.text), ['b0', 'b1']);
    assert.equal(p2.nextSeq, 2);
    assert.equal(p2.hasMore, false);
    assert.deepEqual(p2._truncated, { rows: { shown: 2, max: 2, truncatedInGroup: 179_998 } });
  }

  // 4) Fractional seq=1.5 and non-positive seqs must never stall nextSeq pagination!
  {
    const reader = makeReader([
      { seq: 1, time: 1, type: 'user/message', data: { content: 'first' } },
      { seq: 1.5, time: 2, type: 'user/message', data: { content: 'fractional-invalid' } },
      { seq: 0, time: 0, type: 'user/message', data: { content: 'zero-invalid' } },
      { seq: 2, time: 3, type: 'user/message', data: { content: 'second' } },
    ], 2);
    const p1 = await reader.read('p1', 'n-huge', 0, 1);
    assert.deepEqual(p1.rows.map((r) => [r.seq, r.text]), [[1, 'first']]);
    assert.equal(p1.nextSeq, 1);
    assert.equal(p1.hasMore, true);

    const p2 = await reader.read('p1', 'n-huge', p1.nextSeq, 1);
    assert.deepEqual(p2.rows.map((r) => [r.seq, r.text]), [[2, 'second']]);
    assert.equal(p2.nextSeq, 2);
    assert.equal(p2.hasMore, false);
  }
});

// ============================================================================
// Batch 3b-r2 targeted regressions (P0 commitWorktree / strict paths + P1 JSON tail)
// ============================================================================

test('T7a (real Git, Batch 3b-r2 Issue 1 P0): invalid/empty paths never fall back to process.cwd(), swapped foreign symlink worktree and nested subdirs refuse commit with zero add/commit', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'metainfer-b3b-r2-i1-'));
  const origCwd = process.cwd();
  try {
    const writeCalls = [];
    const engine = createGitEngine(realSubprocessCtx(({ argv }) => {
      if (argv.some((a) => a === 'add' || a === 'commit' || a === 'tag' || a === 'push' || a === 'merge')) {
        writeCalls.push(argv);
      }
      return null;
    }));

    // Scenario 1: process.cwd() is an unrelated Git repo with untracked `my-file.txt`.
    // Calling commitWorktree (and other write entry points) with missing / null / '' / '   ' /
    // invalid-intermediate / non-directory paths MUST fail closed with zero git writes!
    const unrelatedRepo = await initTempRepo(tmp, 'unrelated-cwd-repo');
    const unrelatedFile = path.join(unrelatedRepo, 'my-file.txt');
    const unrelatedBytes = Buffer.from('do-not-commit-me\n');
    await writeFile(unrelatedFile, unrelatedBytes);
    const unrelatedHeadBefore = gitSync(unrelatedRepo, 'rev-parse', 'HEAD').trim();
    const projectRepo = await initTempRepo(tmp, 'project-repo');
    const projectBase = gitSync(projectRepo, 'rev-parse', 'HEAD').trim();
    const project = { repo: { path: projectRepo }, config: { diskPolicy: { maxFileMb: 1 } } };
    const regularFile = path.join(tmp, 'plain-file.txt');
    await writeFile(regularFile, 'not a dir\n', 'utf8');

    process.chdir(unrelatedRepo);
    try {
      for (const badNode of [
        null,
        {},
        { git: {} },
        { git: { worktreePath: undefined } },
        { git: { worktreePath: null } },
        { git: { worktreePath: '' } },
        { git: { worktreePath: '   ' } },
        { git: { worktreePath: `${tmp}/missing/../unrelated-cwd-repo` } },
        { git: { worktreePath: regularFile } },
      ]) {
        await assert.rejects(
          () => engine.commitWorktree(project, badNode, 'must not touch cwd'),
          (err) => err instanceof LabError && err.code === 'bad_path',
        );
      }
      // Other write entry points sharing strict path resolution must also refuse empty/null/undefined/non-dir.
      for (const badRoot of [undefined, null, '', '   ', regularFile]) {
        await assert.rejects(() => engine.ensureRepoExcludes(badRoot), (e) => e instanceof LabError && e.code === 'bad_path');
        await assert.rejects(() => engine.tagCommit(badRoot, 'v1', 'HEAD'), (e) => e instanceof LabError && e.code === 'bad_path');
        await assert.rejects(() => engine.pushProject(badRoot, 'origin', ['refs/heads/main']), (e) => e instanceof LabError && e.code === 'bad_path');
        await assert.rejects(() => engine.mergeBranchIntoWorktree(badRoot, 'main'), (e) => e instanceof LabError && e.code === 'bad_path');
        await assert.rejects(() => engine.finishMergeInWorktree(badRoot, 'merge'), (e) => e instanceof LabError && e.code === 'bad_path');
      }
    } finally {
      process.chdir(origCwd);
    }

    assert.equal(writeCalls.length, 0, 'invalid paths must never invoke git add/commit/tag/push/merge');
    assert.equal(gitSync(unrelatedRepo, 'rev-parse', 'HEAD').trim(), unrelatedHeadBefore);
    assert.equal(gitSync(unrelatedRepo, 'diff', '--cached', '--name-only').trim(), '');
    assert.deepEqual(await readFile(unrelatedFile), unrelatedBytes);
    assert.equal(gitSync(unrelatedRepo, 'status', '--porcelain').trim(), '?? my-file.txt');

    // Scenario 2: ensureWorktree creates a valid linked worktree on `exp` and commits once;
    // then the directory is moved away and replaced with a symlink to a foreign independent
    // repo also on `exp` with an untracked file -> commitWorktree MUST refuse with zero add/commit!
    const wtPath = path.join(tmp, 'wt-exp');
    const managedNode = { git: { worktreePath: wtPath, branch: 'exp', baseCommit: projectBase } };
    const ensured = await engine.ensureWorktree(project, managedNode);
    assert.equal(ensured.reused, false);
    await writeFile(path.join(wtPath, 'legit.txt'), 'legit work\n', 'utf8');
    const firstCommit = await engine.commitWorktree(project, managedNode, 'legit commit');
    assert.equal(firstCommit.committed, true);
    const projectWtHeadBeforeSwap = firstCommit.head;

    const foreignRepo = await initTempRepo(tmp, 'foreign-exp', 'exp');
    const foreignFile = path.join(foreignRepo, 'foreign-untracked.txt');
    const foreignBytes = Buffer.from('foreign secret\n');
    await writeFile(foreignFile, foreignBytes);
    const foreignHeadBefore = gitSync(foreignRepo, 'rev-parse', 'HEAD').trim();
    const projectHeadBefore = gitSync(projectRepo, 'rev-parse', 'HEAD').trim();

    const movedAway = path.join(tmp, 'wt-exp-moved');
    await rename(wtPath, movedAway);
    await symlink(foreignRepo, wtPath);

    writeCalls.length = 0;
    await assert.rejects(
      () => engine.commitWorktree(project, managedNode, 'must refuse swapped foreign symlink'),
      (err) => err instanceof LabError && err.code === 'worktree_conflict',
    );
    assert.equal(writeCalls.length, 0, 'must issue zero add/commit when worktree path was swapped to foreign repo');
    assert.equal(gitSync(foreignRepo, 'rev-parse', 'HEAD').trim(), foreignHeadBefore);
    assert.equal(gitSync(foreignRepo, 'diff', '--cached', '--name-only').trim(), '');
    assert.deepEqual(await readFile(foreignFile), foreignBytes);
    assert.equal(gitSync(foreignRepo, 'status', '--porcelain').trim(), '?? foreign-untracked.txt');
    assert.equal(gitSync(projectRepo, 'rev-parse', 'HEAD').trim(), projectHeadBefore);
    assert.equal(gitSync(movedAway, 'rev-parse', 'HEAD').trim(), projectWtHeadBeforeSwap);

    // Scenario 3: passing a nested subdirectory under a repo whose root has a 2 MiB file
    // MUST be refused BEFORE oversized scan or `git add -A`, both with and without project.repo.path!
    const nestedDir = path.join(projectRepo, 'nested');
    await mkdir(nestedDir, { recursive: true });
    const bigParentFile = path.join(projectRepo, 'my-file.txt');
    const bigBytes = Buffer.alloc(2 * 1024 * 1024, 0x77);
    await writeFile(bigParentFile, bigBytes);

    writeCalls.length = 0;
    await assert.rejects(
      () => engine.commitWorktree(
        { config: { diskPolicy: { maxFileMb: 1 } } },
        { git: { worktreePath: nestedDir } },
        'must refuse nested subdir (simplified context)',
      ),
      (err) => err instanceof LabError && err.code === 'worktree_conflict',
    );
    await assert.rejects(
      () => engine.commitWorktree(
        project,
        { git: { worktreePath: nestedDir, branch: 'main' } },
        'must refuse nested subdir (project context)',
      ),
      (err) => err instanceof LabError && err.code === 'worktree_conflict',
    );
    assert.equal(writeCalls.length, 0, 'nested subdirectory refusal must happen before any git add/commit');
    assert.equal(gitSync(projectRepo, 'rev-parse', 'HEAD').trim(), projectHeadBefore);
    assert.equal(gitSync(projectRepo, 'diff', '--cached', '--name-only').trim(), '');
    assert.equal((await stat(bigParentFile)).size, 2 * 1024 * 1024);
  } finally {
    process.chdir(origCwd);
    await rm(tmp, { recursive: true, force: true });
  }
});

test('T7b (Batch 3b-r2 Issue 2 P1): ExecutionLog rejects irreparable unterminated JSON corruption while preserving bytes, keeps genuine EOF prefixes recoverable, and rejects MAX_SAFE_INTEGER overflow before mutating tail', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'metainfer-b3b-r2-i2-'));
  try {
    const validLine7 = '{"seq":7,"at":1000,"type":"ok","data":{"v":7}}\n';

    // 1) Irreparable unterminated tails: illegal token, trailing garbage after closed object,
    //    bad number (08), bad literal (trX), bad escape (\q), trailing comma, non-object root.
    //    read(0), read(7), init(), and append() MUST ALL throw execution_log_corrupt AND preserve exact bytes!
    const corruptCases = [
      ['illegal-token', '{"seq":8,"type":INVALID}'],
      ['trailing-extra', '{"seq":8,"type":"complete"}extra'],
      ['leading-zero', '{"seq":8,"num":08'],
      ['bad-literal', '{"seq":8,"ok":trX'],
      ['bad-escape', '{"seq":8,"s":"a\\q'],
      ['trailing-comma', '{"seq":8,}'],
      ['non-object', 'INVALID'],
    ];
    for (const [name, badTail] of corruptCases) {
      const p = path.join(tmp, `corrupt-${name}.jsonl`);
      const raw = `${validLine7}${badTail}`;
      await writeFile(p, raw, 'utf8');

      await assert.rejects(() => new ExecutionLog(p).read(0), (e) => e?.code === 'execution_log_corrupt', `${name}: read(0)`);
      await assert.rejects(() => new ExecutionLog(p).read(7), (e) => e?.code === 'execution_log_corrupt', `${name}: read(7)`);
      await assert.rejects(() => new ExecutionLog(p).init(), (e) => e?.code === 'execution_log_corrupt', `${name}: init`);
      await assert.rejects(() => new ExecutionLog(p).append({ type: 'x' }), (e) => e?.code === 'execution_log_corrupt', `${name}: append`);
      assert.equal(await readFile(p, 'utf8'), raw, `${name}: original bytes must stay untouched`);
    }

    // 2) Positive controls: genuine RFC 8259 EOF truncated prefixes recover cleanly via init()+append()
    //    while read() stays read-only and preserves bytes!
    for (const [name, prefix] of [
      ['after-colon', '{"seq":8,"type":'],
      ['mid-string', '{"seq":8,"type":"hel'],
      ['mid-escape', '{"seq":8,"type":"hel\\u00'],
      ['mid-literal', '{"seq":8,"ok":tr'],
      ['mid-array', '{"seq":8,"data":[1,2'],
    ]) {
      const p = path.join(tmp, `prefix-${name}.jsonl`);
      const raw = `${validLine7}${prefix}`;
      await writeFile(p, raw, 'utf8');

      const ro = await new ExecutionLog(p).read(0);
      assert.deepEqual(ro.events.map((e) => e.seq), [7], `${name}: read ignores genuine EOF prefix`);
      assert.equal(await readFile(p, 'utf8'), raw, `${name}: read is read-only`);

      const writer = new ExecutionLog(p);
      await writer.init();
      const rec8 = await writer.append({ type: 'recovered' });
      assert.equal(rec8.seq, 8, `${name}: resumes at seq 8`);
      const reread = await new ExecutionLog(p).read(7);
      assert.deepEqual(reread.events.map((e) => e.seq), [8]);
    }

    // 3) seq = Number.MAX_SAFE_INTEGER WITHOUT trailing newline:
    //    direct append() AND init()+append() MUST throw execution_log_corrupt WITHOUT appending `\n` or mutating disk bytes!
    const maxNoNlPath = path.join(tmp, 'max-safe-no-nl.jsonl');
    const maxNoNlRaw = JSON.stringify({ seq: Number.MAX_SAFE_INTEGER, at: 1, type: 'last', data: {} });
    await writeFile(maxNoNlPath, maxNoNlRaw, 'utf8');

    await assert.rejects(() => new ExecutionLog(maxNoNlPath).append({ type: 'overflow' }), (e) => e?.code === 'execution_log_corrupt');
    assert.equal(await readFile(maxNoNlPath, 'utf8'), maxNoNlRaw, 'direct append() must not append \\n before overflow rejection');

    const logAfterInit = new ExecutionLog(maxNoNlPath);
    await logAfterInit.init();
    assert.equal(await readFile(maxNoNlPath, 'utf8'), maxNoNlRaw, 'init() must not mutate tail at MAX_SAFE_INTEGER');
    await assert.rejects(() => logAfterInit.append({ type: 'overflow2' }), (e) => e?.code === 'execution_log_corrupt');
    assert.equal(await readFile(maxNoNlPath, 'utf8'), maxNoNlRaw, 'init()+append() must leave exact bytes untouched');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// Batch 3b-r3 targeted regressions (P0 merge entry points + explicit bad repo)
// ============================================================================

test('T7c (real Git + real createRuntime, Batch 3b-r3 P0): mergeBranchIntoWorktree/finishMergeInWorktree reject subdirs, malformed project.repo rejects writes, and runtime.finishMerge/prepareMerge block swapped foreign symlink exp repo with zero writes', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'metainfer-b3b-r3-'));
  try {
    const writeCalls = [];
    const engine = createGitEngine(realSubprocessCtx(({ argv }) => {
      if (argv.some((a) => a === 'merge' || a === 'add' || a === 'commit')) {
        writeCalls.push(argv);
      }
      return null;
    }));

    // --- Part A: standalone 2-arg mergeBranchIntoWorktree & finishMergeInWorktree reject subdirs ---
    const subRepo = await initTempRepo(tmp, 'standalone-sub');
    const subBase = gitSync(subRepo, 'rev-parse', 'HEAD').trim();
    gitSync(subRepo, 'checkout', '-b', 'side');
    await writeFile(path.join(subRepo, 'side.txt'), 'side\n', 'utf8');
    gitSync(subRepo, 'add', 'side.txt');
    gitSync(subRepo, 'commit', '-m', 'side commit');
    gitSync(subRepo, 'checkout', 'main');

    const childDir = path.join(subRepo, 'child');
    await mkdir(childDir, { recursive: true });
    await writeFile(path.join(childDir, 'untouched.txt'), 'keep-child\n', 'utf8');
    const siblingBin = path.join(subRepo, 'sibling.bin');
    await writeFile(siblingBin, Buffer.alloc(2 * 1024 * 1024, 0x33));

    writeCalls.length = 0;
    await assert.rejects(
      () => engine.mergeBranchIntoWorktree(childDir, 'side'),
      (err) => err instanceof LabError && err.code === 'worktree_conflict',
    );
    await assert.rejects(
      () => engine.finishMergeInWorktree(childDir, 'must not commit from subdir'),
      (err) => err instanceof LabError && err.code === 'worktree_conflict',
    );
    assert.equal(writeCalls.length, 0, 'subdir merge/finishMerge must issue zero merge/add/commit');
    assert.equal(gitSync(subRepo, 'rev-parse', 'HEAD').trim(), subBase);
    assert.equal(gitSync(subRepo, 'diff', '--cached', '--name-only').trim(), '');
    assert.equal(fs.existsSync(path.join(subRepo, '.git', 'MERGE_HEAD')), false);
    assert.equal(gitSync(subRepo, 'status', '--porcelain').includes('?? sibling.bin'), true);
    assert.equal(gitSync(subRepo, 'status', '--porcelain').includes('?? child/'), true);

    // Positive control: standalone 2-arg on genuine repo root merges & commits cleanly, and clean no-MERGE_HEAD is idempotent.
    await rm(siblingBin, { force: true });
    await rm(childDir, { recursive: true, force: true });
    const okStep = await engine.mergeBranchIntoWorktree(subRepo, 'side');
    assert.equal(okStep.code, 0);
    assert.deepEqual(okStep.conflicts, []);
    const okFinish = await engine.finishMergeInWorktree(subRepo, 'standalone root merge');
    assert.equal(okFinish.committed, true);
    assert.equal(gitSync(subRepo, 'rev-list', '--parents', '-n', '1', okFinish.head).trim().split(' ').length, 3);
    const idempotent = await engine.finishMergeInWorktree(subRepo, 'idempotent clean');
    assert.deepEqual(idempotent, { head: okFinish.head, conflicts: [], committed: false });

    // --- Part B: explicit malformed project/repo context rejected BEFORE any write ---
    const foreignCheck = await initTempRepo(tmp, 'foreign-bad-project', 'exp');
    const foreignCheckHead = gitSync(foreignCheck, 'rev-parse', 'HEAD').trim();
    const foreignCheckFile = path.join(foreignCheck, 'my-file.txt');
    const foreignCheckBytes = Buffer.from('stay-untracked\n');
    await writeFile(foreignCheckFile, foreignCheckBytes);

    writeCalls.length = 0;
    for (const badProject of [
      { id: 'p', repo: { path: '' } },
      { repo: { path: '' } },
      { repo: { path: null } },
      { repo: { path: 123 } },
      { repo: null },
      { id: 'p' },
    ]) {
      const badNode = { git: { worktreePath: foreignCheck, branch: 'exp' } };
      await assert.rejects(
        () => engine.commitWorktree(badProject, badNode, 'must reject malformed project'),
        (err) => err instanceof LabError && err.code === 'bad_path',
      );
      await assert.rejects(
        () => engine.mergeBranchIntoWorktree(foreignCheck, 'exp', { project: badProject, node: badNode }),
        (err) => err instanceof LabError && err.code === 'bad_path',
      );
      await assert.rejects(
        () => engine.finishMergeInWorktree(foreignCheck, 'msg', { project: badProject, node: badNode }),
        (err) => err instanceof LabError && err.code === 'bad_path',
      );
    }
    assert.equal(writeCalls.length, 0);
    assert.equal(gitSync(foreignCheck, 'rev-parse', 'HEAD').trim(), foreignCheckHead);
    assert.equal(gitSync(foreignCheck, 'diff', '--cached', '--name-only').trim(), '');
    assert.deepEqual(await readFile(foreignCheckFile), foreignCheckBytes);

    // --- Part C: real createRuntime.finishMerge (no hostAdmission) & prepareMerge on swapped foreign exp symlink ---
    const projRepo = await initTempRepo(tmp, 'proj-repo', 'main');
    const projBase = gitSync(projRepo, 'rev-parse', 'HEAD').trim();
    gitSync(projRepo, 'checkout', '-b', 'exp/p1');
    await writeFile(path.join(projRepo, 'p1.txt'), 'from p1\n', 'utf8');
    gitSync(projRepo, 'add', 'p1.txt');
    gitSync(projRepo, 'commit', '-m', 'p1');
    const p1Sha = gitSync(projRepo, 'rev-parse', 'HEAD').trim();

    gitSync(projRepo, 'checkout', '-b', 'exp/p2', 'main');
    await writeFile(path.join(projRepo, 'p2.txt'), 'from p2\n', 'utf8');
    gitSync(projRepo, 'add', 'p2.txt');
    gitSync(projRepo, 'commit', '-m', 'p2');
    const p2Sha = gitSync(projRepo, 'rev-parse', 'HEAD').trim();
    gitSync(projRepo, 'checkout', 'main');

    const wtPath = path.join(tmp, 'wt-merge-exp');
    const projectObj = {
      id: 'p',
      name: 'proj',
      revision: 1,
      mode: 'manual',
      repo: { path: projRepo, baseBranch: 'main', baseCommit: projBase },
      config: { nodeTimeoutMinutes: 10 },
      counters: { eventSeq: 0, nextNodeSeq: 4, nodes: 3, cycles: 0 },
    };
    const mergeNode = {
      id: 'm',
      projectId: 'p',
      kind: 'merge',
      status: 'running',
      parentIds: ['p1', 'p2'],
      title: 'merge p1 + p2',
      prompt: 'merge',
      git: { worktreePath: wtPath, branch: 'exp/m', baseCommit: p1Sha },
      merge: { state: 'conflict', conflictFiles: [], missingParents: [] },
    };
    const ensured = await engine.ensureWorktree(projectObj, mergeNode);
    assert.equal(ensured.reused, false);

    // Build an independent foreign repo ALSO on branch `exp/m`, with its OWN active `--no-commit` merge
    // (real MERGE_HEAD open!) and an untracked `my-file.txt`.
    const foreignExp = await initTempRepo(tmp, 'foreign-exp-merge', 'exp/m');
    gitSync(foreignExp, 'checkout', '-b', 'foreign-other');
    await writeFile(path.join(foreignExp, 'foreign-other.txt'), 'other\n', 'utf8');
    gitSync(foreignExp, 'add', 'foreign-other.txt');
    gitSync(foreignExp, 'commit', '-m', 'foreign other');
    gitSync(foreignExp, 'checkout', 'exp/m');
    gitSync(foreignExp, 'merge', '--no-ff', '--no-commit', 'foreign-other');
    const foreignUntracked = path.join(foreignExp, 'my-file.txt');
    const foreignUntrackedBytes = Buffer.from('foreign-untracked-do-not-commit\n');
    await writeFile(foreignUntracked, foreignUntrackedBytes);

    const foreignHeadBefore = gitSync(foreignExp, 'rev-parse', 'HEAD').trim();
    const foreignParentsBefore = gitSync(foreignExp, 'rev-list', '--parents', '-n', '1', 'HEAD').trim();
    const foreignMergeHeadBefore = gitSync(foreignExp, 'rev-parse', 'MERGE_HEAD').trim();
    const foreignCachedBefore = gitSync(foreignExp, 'diff', '--cached', '--name-only');
    const foreignAttrPath = path.join(foreignExp, '.git', 'info', 'attributes');
    const foreignAttrExistedBefore = fs.existsSync(foreignAttrPath);

    // Move valid linked worktree away and place a symlink pointing to `foreignExp` at `wtPath`!
    const movedWt = path.join(tmp, 'wt-merge-exp-moved');
    await rename(wtPath, movedWt);
    await symlink(foreignExp, wtPath);

    // Build a real in-memory store + kernel + createRuntime (no hostAdmission) backed by real git engine.
    const makeRuntimeHarness = async (initialMergeStatus, customGit = engine, extraNodes = []) => {
      const store = await openStore(storeContext(memoryDomain(), { kernel: { hotEvents: 10_000 } }));
      const kernel = createKernel({ store });
      const nodes = [
        { id: 'p1', projectId: 'p', status: 'completed', kind: 'experiment', title: 'p1', prompt: 'p1', git: { branch: 'exp/p1', headCommit: p1Sha } },
        { id: 'p2', projectId: 'p', status: 'completed', kind: 'experiment', title: 'p2', prompt: 'p2', git: { branch: 'exp/p2', headCommit: p2Sha } },
        ...extraNodes,
        { ...mergeNode, status: initialMergeStatus },
      ];
      const boot = await kernel.executor.bootstrapProject('p', {
        id: 'p',
        name: 'proj',
        revision: 0,
        mode: 'manual',
        repo: { path: projRepo, baseBranch: 'main', baseCommit: projBase },
        config: { maxRunningNodes: 2, resourcePools: {}, nodeTimeoutMinutes: 10 },
        counters: { eventSeq: 0, nextNodeSeq: nodes.length + 1, nodes: 0, cycles: 0 },
        createdAt: 1,
        updatedAt: 1,
      }, {
        actor: { kind: 'system', id: 'test' },
        mutations: nodes.map((node) => ({ op: 'node.create', node })),
      });
      assert.equal(boot.ok, true, JSON.stringify(boot));
      kernel.load('p');
      store.setStrictWrites('throw');
      const rt = createRuntime({
        ctx: {
          agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'test-model' }) },
          agents: { get: () => undefined, async create() { return { agent: { id: 'anchor' }, async dispose() {} }; } },
          agentPresets: { async mount() {} },
          subagents: { async startActivation() { return { result: new Promise(() => {}), async dispose() {} }; } },
          sessionQuery: { async readSurface() { return { events: [] }; } },
        },
        store,
        kernel,
        git: customGit,
        onTerminated: () => {},
      });
      return { store, kernel, rt };
    };

    const finishHarness = await makeRuntimeHarness('running');
    const startSwappedHarness = await makeRuntimeHarness(
      'planned',
      { ...engine, async ensureWorktree() { return { worktreePath: wtPath, reused: true }; } },
    );

    try {
      // 1) Direct 3-arg managed merge/finishMerge reject swapped foreign symlink with zero writes.
      writeCalls.length = 0;
      await assert.rejects(
        () => engine.mergeBranchIntoWorktree(wtPath, 'exp/p2', { project: projectObj, node: mergeNode }),
        (err) => err instanceof LabError && err.code === 'worktree_conflict',
      );
      await assert.rejects(
        () => engine.finishMergeInWorktree(wtPath, 'managed finish', { project: projectObj, node: mergeNode }),
        (err) => err instanceof LabError && err.code === 'worktree_conflict',
      );

      // 2) Real createRuntime.finishMerge (no hostAdmission) rejects swapped foreign symlink BEFORE add/commit!
      await assert.rejects(
        () => finishHarness.rt.finishMerge('p', 'm', { summary: 'should refuse foreign repo' }),
        (err) => err instanceof LabError && err.code === 'worktree_conflict',
      );

      // 3) Real createRuntime.start (prepareMerge path) rejects swapped foreign symlink BEFORE writing union attributes or merging!
      await assert.rejects(
        () => startSwappedHarness.rt.start('p', 'm'),
        (err) => err instanceof LabError && err.code === 'worktree_conflict',
      );
      assert.equal(startSwappedHarness.store.getNode('p', 'm')?.status, 'failed');

      assert.equal(writeCalls.length, 0, 'all swapped foreign merge paths must issue zero merge/add/commit');
      assert.equal(gitSync(foreignExp, 'rev-parse', 'HEAD').trim(), foreignHeadBefore, 'foreign HEAD must stay unchanged');
      assert.equal(gitSync(foreignExp, 'rev-list', '--parents', '-n', '1', 'HEAD').trim(), foreignParentsBefore, 'foreign HEAD must remain unchanged (no merge commit)');
      assert.equal(gitSync(foreignExp, 'rev-parse', 'MERGE_HEAD').trim(), foreignMergeHeadBefore, 'foreign MERGE_HEAD must remain intact');
      assert.equal(gitSync(foreignExp, 'diff', '--cached', '--name-only'), foreignCachedBefore, 'foreign index must stay unchanged');
      assert.deepEqual(await readFile(foreignUntracked), foreignUntrackedBytes, 'foreign untracked file bytes must stay unchanged');
      assert.equal(gitSync(foreignExp, 'status', '--porcelain').includes('?? my-file.txt'), true);
      assert.equal(fs.existsSync(foreignAttrPath), foreignAttrExistedBefore, 'prepareMerge must not write union attributes to foreign repo');

      // Positive control 1: restore real linked worktree, verify prepareMerge commits each parent using the verified canonical path!
      await rm(wtPath, { force: true });
      await rename(movedWt, wtPath);
      const realWtPath = fs.realpathSync(wtPath);
      const aliasDir = path.join(tmp, 'wt-alias-dir');
      await symlink(tmp, aliasDir);
      const aliasedWtPath = path.join(aliasDir, 'wt-merge-exp');
      const recordedPrepareFinishCalls = [];
      const prepareSpyGit = {
        ...engine,
        async ensureWorktree(proj, n) {
          return engine.ensureWorktree(proj, { ...n, git: { ...n.git, worktreePath: realWtPath } });
        },
        async finishMergeInWorktree(targetWt, msg, ctxArg) {
          recordedPrepareFinishCalls.push({ targetWt, msg, hasContext: Boolean(ctxArg?.project && ctxArg?.node) });
          return engine.finishMergeInWorktree(targetWt, msg, ctxArg);
        },
      };
      const startOkStore = await openStore(storeContext(memoryDomain(), { kernel: { hotEvents: 10_000 } }));
      const startOkKernel = createKernel({ store: startOkStore });
      const bootOk = await startOkKernel.executor.bootstrapProject('p', {
        id: 'p',
        name: 'proj',
        revision: 0,
        mode: 'manual',
        repo: { path: projRepo, baseBranch: 'main', baseCommit: projBase },
        config: { maxRunningNodes: 2, resourcePools: {}, nodeTimeoutMinutes: 10 },
        counters: { eventSeq: 0, nextNodeSeq: 4, nodes: 0, cycles: 0 },
        createdAt: 1,
        updatedAt: 1,
      }, {
        actor: { kind: 'system', id: 'test' },
        mutations: [
          { op: 'node.create', node: { id: 'p1', projectId: 'p', status: 'completed', kind: 'experiment', title: 'p1', prompt: 'p1', git: { branch: 'exp/p1', headCommit: p1Sha } } },
          { op: 'node.create', node: { id: 'p2', projectId: 'p', status: 'completed', kind: 'experiment', title: 'p2', prompt: 'p2', git: { branch: 'exp/p2', headCommit: p2Sha } } },
          { op: 'node.create', node: { ...mergeNode, status: 'planned', git: { ...mergeNode.git, worktreePath: aliasedWtPath } } },
        ],
      });
      assert.equal(bootOk.ok, true, JSON.stringify(bootOk));
      startOkKernel.load('p');
      startOkStore.setStrictWrites('throw');
      const startOkRt = createRuntime({
        ctx: {
          agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'test-model' }) },
          agents: { get: () => undefined, async create() { return { agent: { id: 'anchor' }, async dispose() {} }; } },
          agentPresets: { async mount() {} },
          subagents: { async startActivation() { return { result: new Promise(() => {}), async dispose() {} }; } },
          sessionQuery: { async readSurface() { return { events: [] }; } },
        },
        store: startOkStore,
        kernel: startOkKernel,
        git: prepareSpyGit,
        onTerminated: () => {},
      });
      try {
        await startOkRt.start('p', 'm');
        assert.equal(recordedPrepareFinishCalls.length, 1);
        assert.equal(recordedPrepareFinishCalls[0].targetWt, realWtPath, 'prepareMerge per-parent finishMergeInWorktree must use verified canonical path');
        assert.equal(recordedPrepareFinishCalls[0].hasContext, true, 'prepareMerge per-parent finishMergeInWorktree must pass managed { project, node } context');
        const preparedNode = startOkStore.getNode('p', 'm');
        assert.equal(preparedNode?.merge?.state, 'clean');
        assert.deepEqual(preparedNode?.merge?.mergedParents, ['p2']);
      } finally {
        await startOkRt.dispose();
      }

      // Positive control 2: finishMerge via real createRuntime completes cleanly on the real linked worktree!
      const realFinished = await finishHarness.rt.finishMerge('p', 'm', { summary: 'legit managed merge' });
      assert.equal(realFinished.node.status, 'completed');
      assert.equal(realFinished.node.merge.state, 'committed');
      assert.equal(gitSync(wtPath, 'rev-list', '--parents', '-n', '1', realFinished.node.git.headCommit).trim().split(' ').length, 3);
    } finally {
      await finishHarness.rt.dispose();
      await startSwappedHarness.rt.dispose();
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
