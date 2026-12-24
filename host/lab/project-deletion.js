import { reportFault } from '../observability/faults.js';
import path from 'node:path';
import { lstat, readlink, realpath, rmdir } from 'node:fs/promises';
import { LabError } from '../git-engine.js';
import { text } from './config.js';

export function createProjectDeletion({
  diffCache, requireProject, authorizeIrreversibleTool, store, git, auto, kernel,
  forgetProject = null,
  }) {


  function splitOsPath(rawPath, isWin = process.platform === 'win32') {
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

  function appendOsSegment(base, seg, isWin = process.platform === 'win32') {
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

  function splitPosixBytes(buf) {
    const isAbs = buf.length > 0 && buf[0] === 0x2f;
    const hadTrailingSep = buf.length > 0 && buf[buf.length - 1] === 0x2f;
    const segs = [];
    let start = 0;
    for (let i = 0; i <= buf.length; i += 1) {
      if (i === buf.length || buf[i] === 0x2f) {
        if (i > start) segs.push(buf.subarray(start, i));
        start = i + 1;
      }
    }
    return { isAbs, segs, hadTrailingSep };
  }

  function joinPosixBytes(segs) {
    if (segs.length === 0) return Buffer.from([0x2f]);
    let total = segs.length;
    for (const seg of segs) total += seg.length;
    const out = Buffer.allocUnsafe(total);
    let offset = 0;
    for (const seg of segs) {
      out[offset] = 0x2f;
      offset += 1;
      seg.copy(out, offset);
      offset += seg.length;
    }
    return out;
  }

  function segsEqual(a, b, isWin = process.platform === 'win32') {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (isWin ? a[i] !== b[i] : !a[i].equals(b[i])) return false;
    }
    return true;
  }

  function isSegsStrictlyInside(parentSegs, childSegs, isWin = process.platform === 'win32') {
    if (!Array.isArray(parentSegs) || !Array.isArray(childSegs)) return false;
    if (childSegs.length <= parentSegs.length) return false;
    for (let i = 0; i < parentSegs.length; i += 1) {
      if (isWin ? parentSegs[i] !== childSegs[i] : !parentSegs[i].equals(childSegs[i])) return false;
    }
    return true;
  }

  function canonicalSegsOf(resolvedPath, isWin = process.platform === 'win32') {
    if (!resolvedPath) return null;
    if (isWin) {
      const parsed = splitOsPath(resolvedPath.toLowerCase(), true);
      return parsed.root ? [parsed.root, ...parsed.segments] : null;
    }
    const { isAbs, segs } = splitPosixBytes(Buffer.from(resolvedPath, 'utf8'));
    return isAbs ? segs : null;
  }

  /**
   * Resolve a filesystem path strictly by OS component traversal, returning
   * an explicit status (`'empty' | 'ok' | 'missing' | 'ambiguous'`) together
   * with canonical segments and every traversed directory/symlink visited
   * along the way (before applying `..` or jumping to symlink targets).
   * - On POSIX, walks raw OS `Buffer` bytes (`0x2f`-only splitting, native
   *   `lstat(buf)` / `readlink(buf, 'buffer')`) so non-UTF-8 intermediate
   *   symlink hops (e.g. `bad<0xff>/../owned/n/..independent`) resolve exactly
   *   like the Linux kernel without conflating invalid bytes with `U+FFFD`.
   * - Never guesses on ambiguous paths (missing intermediate before `..`,
   *   `EACCES`, `ELOOP`, unpaired UTF-16 surrogates, non-dir intermediates).
   */
  async function resolveOsPathWithTrace(rawPath, { requireExistingDir = false, allowMissingTail = false } = {}) {
    if (rawPath === undefined || rawPath === null || (typeof rawPath === 'string' && !rawPath.trim())) {
      return { status: 'empty' };
    }
    if (typeof rawPath !== 'string' || rawPath.includes('\0') || !isLosslessUtf8String(rawPath)) {
      return { status: 'ambiguous' };
    }
    const isWin = process.platform === 'win32';
    if (!isWin) {
      const DOT = Buffer.from('.');
      const DOTDOT = Buffer.from('..');
      const { isAbs, segs, hadTrailingSep } = splitPosixBytes(Buffer.from(rawPath, 'utf8'));
      let currentSegs;
      if (isAbs) {
        currentSegs = [];
      } else {
        try {
          const cwdBuf = await realpath(process.cwd(), 'buffer');
          currentSegs = splitPosixBytes(cwdBuf).segs;
        } catch (fault) {
          reportFault('lab/project-deletion.resolveOsPathWithTrace:131', fault);
          return { status: 'ambiguous' };
        }
      }
      const traversedMap = new Map();
      const recordHop = (hopSegs) => {
        const buf = joinPosixBytes(hopSegs);
        const key = buf.toString('hex');
        if (!traversedMap.has(key)) traversedMap.set(key, { buf, segs: [...hopSegs] });
        return buf;
      };
      if (!isAbs) recordHop(currentSegs);
      const stack = [...segs].reverse();
      let hops = 0;
      let mustBeDir = requireExistingDir || hadTrailingSep;

      while (stack.length > 0) {
        const seg = stack.pop();
        if (!seg || seg.length === 0 || seg.equals(DOT)) continue;
        if (seg.equals(DOTDOT)) {
          if (currentSegs.length > 0) currentSegs.pop();
          continue;
        }
        const nextSegs = [...currentSegs, seg];
        const nextBuf = joinPosixBytes(nextSegs);
        let info;
        try {
          info = await lstat(nextBuf);
        } catch (error) {
          if (error?.code !== 'ENOENT') return { status: 'ambiguous' };
          if (!allowMissingTail || requireExistingDir) return { status: 'missing' };
          recordHop(nextSegs);
          const tailSegs = [...nextSegs];
          while (stack.length > 0) {
            const rem = stack.pop();
            if (!rem || rem.length === 0) continue;
            if (rem.equals(DOT) || rem.equals(DOTDOT)) return { status: 'ambiguous' };
            tailSegs.push(rem);
            recordHop(tailSegs);
          }
          const resolvedBuf = joinPosixBytes(tailSegs);
          return {
            status: 'ok',
            exists: false,
            resolvedBuf,
            resolvedText: decodeLosslessUtf8Path(resolvedBuf),
            segs: tailSegs,
            traversed: [...traversedMap.values()],
          };
        }
        if (info.isSymbolicLink()) {
          recordHop(nextSegs);
          hops += 1;
          if (hops > 40) return { status: 'ambiguous' };
          let linkBuf;
          try {
            linkBuf = await readlink(nextBuf, 'buffer');
          } catch (fault) {
            reportFault('lab/project-deletion.resolveOsPathWithTrace:188', fault);
            return { status: 'ambiguous' };
          }
          if (!Buffer.isBuffer(linkBuf) || linkBuf.includes(0)) return { status: 'ambiguous' };
          const parsedLink = splitPosixBytes(linkBuf);
          if (parsedLink.isAbs) currentSegs = [];
          if (parsedLink.hadTrailingSep && stack.length === 0) mustBeDir = true;
          for (let i = parsedLink.segs.length - 1; i >= 0; i -= 1) {
            stack.push(parsedLink.segs[i]);
          }
          continue;
        }
        if (!info.isDirectory() && stack.length > 0) return { status: 'ambiguous' };
        recordHop(nextSegs);
        currentSegs = nextSegs;
      }
      const resolvedBuf = joinPosixBytes(currentSegs);
      if (mustBeDir) {
        try {
          const finalInfo = await lstat(resolvedBuf);
          if (!finalInfo.isDirectory()) return { status: 'ambiguous' };
        } catch (error) {
          return { status: error?.code === 'ENOENT' ? 'missing' : 'ambiguous' };
        }
      }
      recordHop(currentSegs);
      return {
        status: 'ok',
        exists: true,
        resolvedBuf,
        resolvedText: decodeLosslessUtf8Path(resolvedBuf),
        segs: [...currentSegs],
        traversed: [...traversedMap.values()],
      };
    }

    // Windows branch
    const norm = (value) => value.toLowerCase();
    const { root, segments, hadTrailingSep } = splitOsPath(rawPath, true);
    let current;
    try {
      current = root || await realpath(process.cwd());
    } catch (fault) {
      reportFault('lab/project-deletion.resolveOsPathWithTrace:230', fault);
      return { status: 'ambiguous' };
    }
    const traversedMap = new Map();
    const recordWinHop = (hopPath) => {
      const normalized = norm(hopPath);
      if (!traversedMap.has(normalized)) {
        const parsed = splitOsPath(normalized, true);
        traversedMap.set(normalized, { buf: null, segs: [parsed.root, ...parsed.segments] });
      }
    };
    if (!root) recordWinHop(current);
    const stack = [...segments].reverse();
    let hops = 0;
    let mustBeDir = requireExistingDir || hadTrailingSep;

    while (stack.length > 0) {
      const seg = stack.pop();
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        current = path.win32.dirname(current);
        continue;
      }
      const next = appendOsSegment(current, seg, true);
      let info;
      try {
        info = await lstat(next);
      } catch (error) {
        if (error?.code !== 'ENOENT') return { status: 'ambiguous' };
        if (!allowMissingTail || requireExistingDir) return { status: 'missing' };
        recordWinHop(next);
        let tail = next;
        while (stack.length > 0) {
          const rem = stack.pop();
          if (!rem) continue;
          if (rem === '.' || rem === '..') return { status: 'ambiguous' };
          tail = appendOsSegment(tail, rem, true);
          recordWinHop(tail);
        }
        const resolvedText = norm(tail);
        const parsed = splitOsPath(resolvedText, true);
        return {
          status: 'ok',
          exists: false,
          resolvedBuf: null,
          resolvedText,
          segs: [parsed.root, ...parsed.segments],
          traversed: [...traversedMap.values()],
        };
      }
      if (info.isSymbolicLink()) {
        recordWinHop(next);
        hops += 1;
        if (hops > 40) return { status: 'ambiguous' };
        let linkTarget;
        try { linkTarget = await readlink(next); } catch (fault) { reportFault('lab/project-deletion.resolveOsPathWithTrace:285', fault); return { status: 'ambiguous' }; }
        if (!isLosslessUtf8String(linkTarget)) return { status: 'ambiguous' };
        const parsedLink = splitOsPath(linkTarget, true);
        if (parsedLink.root) current = parsedLink.root;
        if (parsedLink.hadTrailingSep && stack.length === 0) mustBeDir = true;
        for (let i = parsedLink.segments.length - 1; i >= 0; i -= 1) {
          stack.push(parsedLink.segments[i]);
        }
        continue;
      }
      if (!info.isDirectory() && stack.length > 0) return { status: 'ambiguous' };
      recordWinHop(next);
      current = next;
    }
    if (mustBeDir) {
      try {
        if (!(await lstat(current)).isDirectory()) return { status: 'ambiguous' };
      } catch (error) {
        return { status: error?.code === 'ENOENT' ? 'missing' : 'ambiguous' };
      }
    }
    const resolvedText = norm(current);
    recordWinHop(resolvedText);
    const parsed = splitOsPath(resolvedText, true);
    return {
      status: 'ok',
      exists: true,
      resolvedBuf: null,
      resolvedText,
      segs: [parsed.root, ...parsed.segments],
      traversed: [...traversedMap.values()],
    };
  }

  async function resolveOsPath(rawPath, opts = {}) {
    const res = await resolveOsPathWithTrace(rawPath, opts);
    return res.status === 'ok' && res.resolvedText !== null ? res.resolvedText : null;
  }

  /**
   * Strict component-by-component containment check on already-resolved OS
   * paths so directories like `..name` are recognized as ordinary children.
   */
  function isStrictlyInsideDir(parentDir, childPath) {
    if (!parentDir || !childPath) return false;
    const isWin = process.platform === 'win32';
    const parent = splitOsPath(parentDir, isWin);
    const child = splitOsPath(childPath, isWin);
    if (!parent.root || !child.root || parent.root !== child.root) return false;
    if (child.segments.length <= parent.segments.length) return false;
    for (let i = 0; i < parent.segments.length; i += 1) {
      if (child.segments[i] !== parent.segments[i]) return false;
    }
    return true;
  }

  async function deleteProject(projectId, options = {}) {
    // 1. Permission check BEFORE any recovery, auto.stop, or filesystem work.
    //    Pin the project generation epoch here so a concurrent delete + recreate
    //    (even with identical id, revision, createdAt, and paths) during
    //    `auto.stop` can never cause this request to delete the new generation.
    await authorizeIrreversibleTool(projectId, 'delete_project', options, options.exec ?? null);
    const initialEpoch = typeof store.projectEpochOf === 'function' ? store.projectEpochOf(projectId) : null;

    const assertSameGeneration = () => {
      if (initialEpoch !== null && store.projectEpochOf(projectId) !== initialEpoch) {
        throw new LabError('stale_basis', 'project generation changed during delete', 409);
      }
    };

    const withLock = (fn) => (typeof store.withProjectLock === 'function'
      ? store.withProjectLock(projectId, fn)
      : fn());

    // 2. Recover any pending redo tail under the project lock, then re-verify
    //    generation, authorization, and running state BEFORE calling auto.stop
    //    (which may commit events or await background runs and therefore must
    //    NOT run while this lock is held).
    await withLock(async () => {
      assertSameGeneration();
      await kernel.executor.ensureRecoveredLocked?.(projectId);
      assertSameGeneration();
      await authorizeIrreversibleTool(projectId, 'delete_project', options, options.exec ?? null);
      requireProject(projectId);
      if (store.listNodes(projectId, { includeArchived: true }).some((node) => node.status === 'running')) {
        throw new LabError('project_busy', 'cannot delete a project while a node is running', 409);
      }
    });

    // 3. Stop auto controller outside the project lock to prevent deadlock.
    try {
      await auto?.stop(projectId);
    } catch (fault) {
      reportFault('lab/project-deletion.deleteProject:377', fault);
      // auto may not be wired in tests
    }

    // 4. Final atomic lock phase: verify generation, re-recover, re-read
    //    project/nodes, re-check running state, re-verify latest authorization
    //    & revision, capture this generation's worktree targets, and execute
    //    kernel deletion conditional on BOTH expectedRevision and expectedEpoch.
    const removeWorktrees = options.removeWorktrees === true;
    const removeGitRefs = options.removeGitRefs === true;
    const removedPaths = new Set();
    let gitRefs = { deleted: [], kept: [], warnings: [] };
    let refCleanup = null;
    let capturedCleanup = null;
    await withLock(async () => {
      assertSameGeneration();
      await kernel.executor.ensureRecoveredLocked?.(projectId);
      assertSameGeneration();
      const freshProject = requireProject(projectId);
      const freshNodes = store.listNodes(projectId, { includeArchived: true });
      if (freshNodes.some(node => node.hostBudgetReservation || node.lease?.leaseId || node.admission
        || (node.sandbox?.bindingId && node.sandbox.verifiedClean !== true))) {
        throw new LabError('project_busy', 'Cancel queued work and reconcile outstanding leases before deleting this project.', 409);
      }
      if (freshNodes.some((node) => node.status === 'running')) {
        throw new LabError('project_busy', 'cannot delete a project while a node is running', 409);
      }
      const authorization = await authorizeIrreversibleTool(projectId, 'delete_project', options, options.exec ?? null);
      if (removeGitRefs) {
        try {
          if (freshProject.id !== projectId) throw new Error('项目标识与删除请求不匹配');
          if (!git?.prepareProjectRefCleanup) throw new Error('当前 Git 引擎不支持本地引用清理');
          refCleanup = await git.prepareProjectRefCleanup(freshProject, freshNodes, store);
          if (!refCleanup?.apply || !refCleanup?.abort) throw new Error('未能创建清理计划');
        } catch (error) {
          refCleanup = null;
          gitRefs.warnings.push(`Git 引用预检失败，已保留全部引用：${error.message ?? '未知错误'}`);
        }
        assertSameGeneration();
      }
      if (removeWorktrees && git?.removeWorktree) {
        const repoPath = typeof freshProject.repo?.path === 'string' && freshProject.repo.path.trim()
          ? freshProject.repo.path
          : null;
        const gitDir = typeof freshProject.repo?.gitDir === 'string' && freshProject.repo.gitDir.trim()
          ? freshProject.repo.gitDir
          : null;
        const worktreeRoot = typeof freshProject.repo?.worktreeRoot === 'string' && freshProject.repo.worktreeRoot.trim()
          ? freshProject.repo.worktreeRoot
          : null;
        const seenPaths = new Set();
        const worktreeTargets = [];
        for (const node of freshNodes) {
          const wtPath = typeof node.git?.worktreePath === 'string' && node.git.worktreePath.trim()
            ? node.git.worktreePath
            : null;
          if (!wtPath || seenPaths.has(wtPath)) continue;
          seenPaths.add(wtPath);
          const branch = typeof node.git?.branch === 'string' && node.git.branch.trim()
            ? node.git.branch.trim()
            : null;
          worktreeTargets.push({ worktreePath: wtPath, branch, expectedHead: node.git.headCommit ?? node.git.baseCommit });
        }
        capturedCleanup = { repoPath, gitDir, worktreeRoot, worktreeTargets };
      }
      const deleted = await kernel.executor.deleteProject(projectId, {
        actor: authorization.actor,
        expectedRevision: authorization.projectRevision,
        ...(initialEpoch !== null ? { expectedEpoch: initialEpoch } : {}),
      });
      if (deleted.ok !== true) {
        throw new LabError(
          deleted.code ?? 'commit_failed',
          deleted.message ?? 'delete failed',
          deleted.code === 'stale_basis' ? 409 : 500,
        );
      }
      diffCache.reset(projectId);
      auto?.forget?.(projectId);
      forgetProject?.(projectId);
    });

    // 5. Post-delete worktree cleanup ONLY after kernel confirmed deletion.
    //    - Require BOTH a real existing repoPath AND a real existing trusted
    //      worktreeRoot distinct from repoPath (never delete outside a trusted root).
    //    - Resolve every path strictly via OS component/symlink semantics (never
    //      lexical path.resolve collapsing `via/..`).
    //    - Verify registration, repository ownership, and expected branch via
    //      `git.verifyWorktree` when available, and pass that verified canonical
    //      path to `git.removeWorktree`.
    //    - Hold `store.acquireCleanupPath` across ownership recheck & actual Git
    //      removal so a concurrent same-path recreation cannot take over a path
    //      mid-delete and then get wiped, while different-path recreation stays
    //      non-blocking and deadlock-free.
    //    - Never run unconditional recursive `rm`; only `rmdir` an empty verified
    //      worktreeRoot.
    let worktreesRemoved = 0;
    let existingWorktrees = 0;
    if (removeWorktrees && capturedCleanup?.repoPath && capturedCleanup?.worktreeRoot && git?.removeWorktree) {
      const { repoPath, gitDir, worktreeRoot, worktreeTargets } = capturedCleanup;
      const realRepoPath = await resolveOsPath(repoPath, { requireExistingDir: true });
      const realWorktreeRoot = await resolveOsPath(worktreeRoot, { requireExistingDir: true });
      const ownGitDirTrace = gitDir ? await resolveOsPathWithTrace(gitDir, { allowMissingTail: true }) : { status: 'empty' };
      const ownGitDirAmbiguous = ownGitDirTrace.status !== 'empty' && ownGitDirTrace.status !== 'ok';
      const ownGitDirSegs = ownGitDirTrace.status === 'ok' ? ownGitDirTrace.segs : null;
      const isWin = process.platform === 'win32';
      const realWorktreeRootSegs = canonicalSegsOf(realWorktreeRoot, isWin);
      const rootTrusted = Boolean(
        realRepoPath
        && realWorktreeRoot
        && !ownGitDirAmbiguous
        && realWorktreeRoot !== realRepoPath
        && !isStrictlyInsideDir(realWorktreeRoot, realRepoPath)
        && !(ownGitDirSegs && realWorktreeRootSegs && (
          segsEqual(realWorktreeRootSegs, ownGitDirSegs, isWin)
          || isSegsStrictlyInside(realWorktreeRootSegs, ownGitDirSegs, isWin)
          || isSegsStrictlyInside(ownGitDirSegs, realWorktreeRootSegs, isWin)
        )),
      );

      if (rootTrusted) {
        const realRepoSegs = canonicalSegsOf(realRepoPath, isWin);
        const isOwnedByLiveProject = async (candidateReal, { candidateKind = 'worktree' } = {}) => {
          if (!candidateReal) return true;
          if (candidateReal === realRepoPath) return true;
          const candidateSegs = canonicalSegsOf(candidateReal, isWin);
          if (!candidateSegs) return true;
          const traversedConflicts = (trace) => Boolean(
            trace?.traversed?.some((hop) => (
              segsEqual(hop.segs, candidateSegs, isWin)
              || isSegsStrictlyInside(candidateSegs, hop.segs, isWin)
            )),
          );
          if (ownGitDirSegs && (
            traversedConflicts(ownGitDirTrace)
            || segsEqual(candidateSegs, ownGitDirSegs, isWin)
            || isSegsStrictlyInside(candidateSegs, ownGitDirSegs, isWin)
            || isSegsStrictlyInside(ownGitDirSegs, candidateSegs, isWin)
          )) {
            return true;
          }
          const repoConflicts = (trace, liveProjId) => {
            if (!trace || trace.status === 'empty') return false;
            if (trace.status !== 'ok') return true;
            if (traversedConflicts(trace)) return true;
            return Boolean(
              segsEqual(candidateSegs, trace.segs, isWin)
              || isSegsStrictlyInside(candidateSegs, trace.segs, isWin)
              || (liveProjId === projectId && realRepoSegs && segsEqual(trace.segs, realRepoSegs, isWin)),
            );
          };
          const gitDirConflicts = (trace, liveProjId) => {
            if (!trace || trace.status === 'empty') return false;
            if (trace.status !== 'ok') return true;
            if (traversedConflicts(trace)) return true;
            return Boolean(
              segsEqual(candidateSegs, trace.segs, isWin)
              || isSegsStrictlyInside(candidateSegs, trace.segs, isWin)
              || isSegsStrictlyInside(trace.segs, candidateSegs, isWin)
              || (liveProjId === projectId && ownGitDirSegs && segsEqual(trace.segs, ownGitDirSegs, isWin)),
            );
          };
          const rootConflicts = (trace, liveProjId) => {
            if (!trace || trace.status === 'empty') return false;
            if (trace.status !== 'ok') return true;
            if (traversedConflicts(trace)) return true;
            return Boolean(
              segsEqual(candidateSegs, trace.segs, isWin)
              || isSegsStrictlyInside(candidateSegs, trace.segs, isWin)
              || (candidateKind === 'root' && isSegsStrictlyInside(trace.segs, candidateSegs, isWin))
              || (liveProjId === projectId && isSegsStrictlyInside(trace.segs, candidateSegs, isWin)),
            );
          };
          const wtConflicts = (trace) => {
            if (!trace || trace.status === 'empty') return false;
            if (trace.status !== 'ok') return true;
            if (traversedConflicts(trace)) return true;
            return Boolean(
              segsEqual(candidateSegs, trace.segs, isWin)
              || isSegsStrictlyInside(candidateSegs, trace.segs, isWin)
              || isSegsStrictlyInside(trace.segs, candidateSegs, isWin),
            );
          };

          const liveProjects = typeof store.listProjects === 'function' ? store.listProjects() : [];
          for (const liveProject of liveProjects) {
            if (!liveProject?.id) continue;
            const liveRepoTrace = await resolveOsPathWithTrace(liveProject.repo?.path, { allowMissingTail: true });
            const liveGitDirTrace = await resolveOsPathWithTrace(liveProject.repo?.gitDir, { allowMissingTail: true });
            const liveRootTrace = await resolveOsPathWithTrace(liveProject.repo?.worktreeRoot, { allowMissingTail: true });
            if (repoConflicts(liveRepoTrace, liveProject.id)) return true;
            if (gitDirConflicts(liveGitDirTrace, liveProject.id)) return true;
            if (rootConflicts(liveRootTrace, liveProject.id)) return true;

            const liveNodes = typeof store.listNodes === 'function'
              ? store.listNodes(liveProject.id, { includeArchived: true })
              : [];
            for (const liveNode of liveNodes) {
              const liveWtTrace = await resolveOsPathWithTrace(liveNode?.git?.worktreePath, { allowMissingTail: true });
              if (wtConflicts(liveWtTrace)) return true;
            }

            // Also inspect any persisted unconfirmed redo tail (read-only, zero
            // project lock) so a recoverable claim from a crashed/faulted write
            // (including repo.gitDir, traversed symlinks/directories, and
            // raw-byte hops) is never deleted before the owning project recovers.
            if (typeof store.readEventsAfter === 'function') {
              let tailEvents;
              try {
                tailEvents = store.readEventsAfter(liveProject.id, liveProject.counters?.eventSeq ?? 0);
              } catch (fault) {
                reportFault('lab/project-deletion.isOwnedByLiveProject:586', fault);
                return true;
              }
              if (Array.isArray(tailEvents) && tailEvents.length > 0) {
                for (const event of tailEvents) {
                  for (const effect of event?.effects ?? []) {
                    if (!effect || typeof effect !== 'object') continue;
                    if (effect.op === 'node.put' || effect.op === 'node.merge') {
                      const rawWt = effect.op === 'node.put'
                        ? effect.node?.git?.worktreePath
                        : effect.set?.git?.worktreePath;
                      if (rawWt !== undefined && rawWt !== null && !(typeof rawWt === 'string' && !rawWt.trim())) {
                        const tailWtTrace = await resolveOsPathWithTrace(rawWt, { allowMissingTail: true });
                        if (wtConflicts(tailWtTrace)) return true;
                      }
                    } else if (effect.op === 'project.merge') {
                      const rawRepo = effect.set?.repo?.path;
                      if (rawRepo !== undefined && rawRepo !== null && !(typeof rawRepo === 'string' && !rawRepo.trim())) {
                        const tailRepoTrace = await resolveOsPathWithTrace(rawRepo, { allowMissingTail: true });
                        if (repoConflicts(tailRepoTrace, liveProject.id)) return true;
                      }
                      const rawGitDir = effect.set?.repo?.gitDir;
                      if (rawGitDir !== undefined && rawGitDir !== null && !(typeof rawGitDir === 'string' && !rawGitDir.trim())) {
                        const tailGitDirTrace = await resolveOsPathWithTrace(rawGitDir, { allowMissingTail: true });
                        if (gitDirConflicts(tailGitDirTrace, liveProject.id)) return true;
                      }
                      const rawRoot = effect.set?.repo?.worktreeRoot;
                      if (rawRoot !== undefined && rawRoot !== null && !(typeof rawRoot === 'string' && !rawRoot.trim())) {
                        const tailRootTrace = await resolveOsPathWithTrace(rawRoot, { allowMissingTail: true });
                        if (rootConflicts(tailRootTrace, liveProject.id)) return true;
                      }
                    }
                  }
                }
              }
            }
          }
          return false;
        };

        const verifyProjectCtx = { id: projectId, repo: { path: realRepoPath, worktreeRoot: realWorktreeRoot } };
        let allRemovedCleanly = true;

        for (const target of worktreeTargets) {
          const wtReal = await resolveOsPath(target.worktreePath, { requireExistingDir: true });
          if (wtReal) existingWorktrees += 1;
          if (!wtReal) {
            // If a planned node's worktree was simply never materialized on disk
            // (absent leaf strictly inside realWorktreeRoot), do not block
            // cleaning up the empty realWorktreeRoot via rmdir.
            const trace = await resolveOsPathWithTrace(target.worktreePath, { allowMissingTail: true });
            const missingInsideRoot = trace.status === 'ok'
              && trace.exists === false
              && typeof trace.resolvedText === 'string'
              && trace.resolvedText.length > 0
              && trace.resolvedText !== realRepoPath
              && isStrictlyInsideDir(realWorktreeRoot, trace.resolvedText);
            if (!missingInsideRoot) {
              allRemovedCleanly = false;
            }
            continue;
          }
          if (wtReal === realRepoPath || !isStrictlyInsideDir(realWorktreeRoot, wtReal)) {
            allRemovedCleanly = false;
            continue;
          }
          let verifiedPath = wtReal;
          if (typeof git.verifyWorktree === 'function') {
            try {
              const checked = await git.verifyWorktree(verifyProjectCtx, {
                git: { worktreePath: wtReal, ...(target.branch ? { branch: target.branch } : {}) },
              });
              const checkedReal = await resolveOsPath(checked, { requireExistingDir: true });
              if (!checkedReal || checkedReal === realRepoPath || !isStrictlyInsideDir(realWorktreeRoot, checkedReal)) {
                allRemovedCleanly = false;
                continue;
              }
              verifiedPath = checkedReal;
            } catch (fault) {
              reportFault('lab/project-deletion.deleteProject:648', fault);
              allRemovedCleanly = false;
              continue;
            }
          }
          const cleanupGuard = typeof store.tryAcquireCleanupPath === 'function'
            ? store.tryAcquireCleanupPath(verifiedPath, { kind: 'worktree' })
            : {
                ok: true,
                release: typeof store.acquireCleanupPath === 'function'
                  ? store.acquireCleanupPath(verifiedPath, { kind: 'worktree' })
                  : () => {},
              };
          if (!cleanupGuard.ok) {
            allRemovedCleanly = false;
            continue;
          }
          try {
            if (await isOwnedByLiveProject(verifiedPath, { candidateKind: 'worktree' })) {
              allRemovedCleanly = false;
              continue;
            }
            const removed = await git.removeWorktree(realRepoPath, verifiedPath, {
              expectedBranch: target.branch,
              ...(removeGitRefs ? { cleanOnly: true, expectedHead: target.expectedHead } : {}),
              beforeRemove: async (canonicalPath) => {
                if (removeGitRefs && !(await refCleanup?.canRemoveWorktree?.(target))) return false;
                const resolvedCanonical = await resolveOsPath(canonicalPath, { requireExistingDir: true });
                if (!resolvedCanonical || resolvedCanonical === realRepoPath || !isStrictlyInsideDir(realWorktreeRoot, resolvedCanonical)) {
                  return false;
                }
                if (typeof store.hasActivePathClaim === 'function'
                  && store.hasActivePathClaim(resolvedCanonical, { kind: 'worktree' })) {
                  return false;
                }
                return !(await isOwnedByLiveProject(resolvedCanonical, { candidateKind: 'worktree' }));
              },
            });
            if (removed) {
              worktreesRemoved += 1;
              removedPaths.add(target.worktreePath);
            } else allRemovedCleanly = false;
          } catch (fault) {
            reportFault('lab/project-deletion.deleteProject:690', fault);
            allRemovedCleanly = false;
            // Keep any branch whose checkout could not be safely removed.
          } finally {
            cleanupGuard.release();
          }
        }

        if (allRemovedCleanly) {
          const rootGuard = typeof store.tryAcquireCleanupPath === 'function'
            ? store.tryAcquireCleanupPath(realWorktreeRoot, { kind: 'root' })
            : {
                ok: true,
                release: typeof store.acquireCleanupPath === 'function'
                  ? store.acquireCleanupPath(realWorktreeRoot, { kind: 'root' })
                  : () => {},
              };
          if (rootGuard.ok) {
            try {
              if (!(await isOwnedByLiveProject(realWorktreeRoot, { candidateKind: 'root' }))) {
                await rmdir(realWorktreeRoot);
              }
            } catch (fault) {
              reportFault('lab/project-deletion.deleteProject:712', fault);
              // Ignore non-empty or already-absent worktree root; never recursive rm.
            } finally {
              rootGuard.release();
            }
          }
        }
      }
    }
    // Hold the id lock again only for ref cleanup: worktree deletion above must
    // stay outside it so a disjoint concurrent recreation cannot deadlock.
    if (refCleanup) {
      try {
        gitRefs = await withLock(() => refCleanup.apply(removedPaths));
      } catch (error) {
        gitRefs = refCleanup.abort(`Git 引用清理中止：${error.message ?? '未知错误'}`);
      }
    }
    if (removeGitRefs && existingWorktrees > worktreesRemoved) {
      gitRefs.warnings.push(`${existingWorktrees - worktreesRemoved} 个工作树未能安全移除，请检查未提交文件、分支归属和其他项目占用。`);
    }
    return { deleted: true, projectId, worktreesRemoved, removeWorktrees, removeGitRefs, gitRefs };
  }

  return { deleteProject };
}
