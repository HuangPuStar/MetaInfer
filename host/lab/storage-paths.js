import { reportFault } from '../observability/faults.js';
import fs from 'node:fs';
import path from 'node:path';

export function createStoragePaths({ activeCleanupPaths, activeClaimPaths, activeAmbiguousClaims }) {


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

  /**
   * Synchronous OS component-by-component path resolution returning explicit
   * status (`'empty' | 'ok' | 'ambiguous'`) plus canonical byte-segments and
   * every traversed directory/symlink visited along the way.
   * On POSIX, walks raw OS `Buffer` bytes (`0x2f`-only splitting, native
   * `lstatSync(buf)` / `readlinkSync(buf, 'buffer')`) so non-UTF-8 intermediate
   * hops resolve identically to Linux kernel lookup without conflating raw
   * bytes with `U+FFFD`.
   */
  function resolveCleanupPathWithTraceSync(rawPath) {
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
          currentSegs = splitPosixBytes(fs.realpathSync(process.cwd(), 'buffer')).segs;
        } catch (fault) {
          reportFault('lab/storage-paths.resolveCleanupPathWithTraceSync:113', fault);
          return { status: 'ambiguous' };
        }
      }
      const traversedMap = new Map();
      const recordHop = (hopSegs) => {
        const buf = joinPosixBytes(hopSegs);
        const key = buf.toString('hex');
        if (!traversedMap.has(key)) {
          traversedMap.set(key, { key, segs: [...hopSegs], label: decodeLosslessUtf8Path(buf) ?? rawPath });
        }
        return { key, buf };
      };
      if (!isAbs) recordHop(currentSegs);
      const stack = [...segs].reverse();
      let hops = 0;
      let mustBeDir = hadTrailingSep;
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
          info = fs.lstatSync(nextBuf);
        } catch (error) {
          if (error?.code !== 'ENOENT') return { status: 'ambiguous' };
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
            key: resolvedBuf.toString('hex'),
            segs: tailSegs,
            label: decodeLosslessUtf8Path(resolvedBuf) ?? rawPath,
            resolvedText: decodeLosslessUtf8Path(resolvedBuf),
            traversed: [...traversedMap.values()],
          };
        }
        if (info.isSymbolicLink()) {
          recordHop(nextSegs);
          hops += 1;
          if (hops > 40) return { status: 'ambiguous' };
          let linkBuf;
          try {
            linkBuf = fs.readlinkSync(nextBuf, 'buffer');
          } catch (fault) {
            reportFault('lab/storage-paths.resolveCleanupPathWithTraceSync:170', fault);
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
          if (!fs.lstatSync(resolvedBuf).isDirectory()) return { status: 'ambiguous' };
        } catch (fault) {
          reportFault('lab/storage-paths.resolveCleanupPathWithTraceSync:190', fault);
          return { status: 'ambiguous' };
        }
      }
      recordHop(currentSegs);
      return {
        status: 'ok',
        key: resolvedBuf.toString('hex'),
        segs: [...currentSegs],
        label: decodeLosslessUtf8Path(resolvedBuf) ?? rawPath,
        resolvedText: decodeLosslessUtf8Path(resolvedBuf),
        traversed: [...traversedMap.values()],
      };
    }

    // Windows branch
    const norm = (value) => value.toLowerCase();
    const { root, segments, hadTrailingSep } = splitOsPath(rawPath, true);
    let current;
    try {
      current = root || fs.realpathSync(process.cwd());
    } catch (fault) {
      reportFault('lab/storage-paths.resolveCleanupPathWithTraceSync:211', fault);
      return { status: 'ambiguous' };
    }
    const traversedMap = new Map();
    const recordWinHop = (hopPath) => {
      const key = norm(hopPath);
      if (!traversedMap.has(key)) {
        const parsed = splitOsPath(key, true);
        traversedMap.set(key, { key, segs: [parsed.root, ...parsed.segments], label: key });
      }
    };
    if (!root) recordWinHop(current);
    const stack = [...segments].reverse();
    let hops = 0;
    let mustBeDir = hadTrailingSep;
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
        info = fs.lstatSync(next);
      } catch (error) {
        if (error?.code !== 'ENOENT') return { status: 'ambiguous' };
        recordWinHop(next);
        let tail = next;
        while (stack.length > 0) {
          const rem = stack.pop();
          if (!rem) continue;
          if (rem === '.' || rem === '..') return { status: 'ambiguous' };
          tail = appendOsSegment(tail, rem, true);
          recordWinHop(tail);
        }
        const key = norm(tail);
        const parsed = splitOsPath(key, true);
        return {
          status: 'ok',
          key,
          segs: [parsed.root, ...parsed.segments],
          label: key,
          resolvedText: key,
          traversed: [...traversedMap.values()],
        };
      }
      if (info.isSymbolicLink()) {
        recordWinHop(next);
        hops += 1;
        if (hops > 40) return { status: 'ambiguous' };
        let target;
        try { target = fs.readlinkSync(next); } catch (fault) { reportFault('lab/storage-paths.resolveCleanupPathWithTraceSync:264', fault); return { status: 'ambiguous' }; }
        if (!isLosslessUtf8String(target)) return { status: 'ambiguous' };
        const parsedLink = splitOsPath(target, true);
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
        if (!fs.lstatSync(current).isDirectory()) return { status: 'ambiguous' };
      } catch (fault) {
        reportFault('lab/storage-paths.resolveCleanupPathWithTraceSync:281', fault);
        return { status: 'ambiguous' };
      }
    }
    const key = norm(current);
    recordWinHop(key);
    const parsed = splitOsPath(key, true);
    return {
      status: 'ok',
      key,
      segs: [parsed.root, ...parsed.segments],
      label: key,
      resolvedText: key,
      traversed: [...traversedMap.values()],
    };
  }

  function claimSegsCollideWithCleanup(claimSegs, claimKind, cleanupSegs, cleanupEntry) {
    const isWin = process.platform === 'win32';
    if (segsEqual(claimSegs, cleanupSegs, isWin)) return true;
    if (claimKind === 'traverse') {
      // A traversed intermediate directory/symlink depends on `cleanupSegs`
      // only when that traversed component is `cleanupSegs` itself or strictly
      // inside `cleanupSegs` (never when it is merely a shared ancestor).
      return isSegsStrictlyInside(cleanupSegs, claimSegs, isWin);
    }
    if (claimKind === 'repo') {
      // Only collide when the claimed repo itself sits inside the directory
      // being removed; never block sibling projects sharing an upper repo.
      return isSegsStrictlyInside(cleanupSegs, claimSegs, isWin);
    }
    if (claimKind === 'gitDir') {
      // Collide whenever a live/in-flight repo.gitDir sits inside the directory
      // being removed OR encloses it (never remove inside another repo's gitDir),
      // while allowing sibling projects sharing an external gitDir outside it.
      return isSegsStrictlyInside(cleanupSegs, claimSegs, isWin) || isSegsStrictlyInside(claimSegs, cleanupSegs, isWin);
    }
    if (claimKind === 'root') {
      if (cleanupEntry.rootCount > 0 && (isSegsStrictlyInside(cleanupSegs, claimSegs, isWin) || isSegsStrictlyInside(claimSegs, cleanupSegs, isWin))) {
        return true;
      }
      return isSegsStrictlyInside(cleanupSegs, claimSegs, isWin);
    }
    return isSegsStrictlyInside(cleanupSegs, claimSegs, isWin) || isSegsStrictlyInside(claimSegs, cleanupSegs, isWin);
  }

  function findConflictingActiveClaim(cleanupSegs, cleanupKind) {
    if (activeAmbiguousClaims > 0) return '<ambiguous_claim>';
    if (activeClaimPaths.size === 0 || !cleanupSegs) return null;
    const cleanupEntry = cleanupKind === 'root'
      ? { worktreeCount: 0, rootCount: 1 }
      : { worktreeCount: 1, rootCount: 0 };
    for (const tokens of activeClaimPaths.values()) {
      for (const token of tokens) {
        if (claimSegsCollideWithCleanup(token.segs, token.kind, cleanupSegs, cleanupEntry)) {
          return token.label;
        }
      }
    }
    return null;
  }

  function hasActivePathClaim(rawPath, { kind = 'worktree' } = {}) {
    if (activeAmbiguousClaims > 0) return true;
    if (activeClaimPaths.size === 0) return false;
    const trace = resolveCleanupPathWithTraceSync(rawPath);
    if (trace.status !== 'ok') return trace.status === 'ambiguous';
    return findConflictingActiveClaim(trace.segs, kind) !== null;
  }

  function addCleanupEntry(trace, kind) {
    let entry = activeCleanupPaths.get(trace.key);
    if (!entry) {
      entry = { label: trace.label, segs: trace.segs, count: 0, worktreeCount: 0, rootCount: 0 };
      activeCleanupPaths.set(trace.key, entry);
    }
    entry.count += 1;
    if (kind === 'root') entry.rootCount += 1;
    else entry.worktreeCount += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const cur = activeCleanupPaths.get(trace.key);
      if (!cur) return;
      cur.count = Math.max(0, cur.count - 1);
      if (kind === 'root') cur.rootCount = Math.max(0, cur.rootCount - 1);
      else cur.worktreeCount = Math.max(0, cur.worktreeCount - 1);
      if (cur.count === 0) activeCleanupPaths.delete(trace.key);
    };
  }

  /**
   * Synchronously try to register an active post-delete cleanup guard on
   * `rawPath`. Fails closed (without registering a guard) if an in-flight
   * kernel write/recovery currently holds a conflicting or ambiguous claim.
   */
  function tryAcquireCleanupPath(rawPath, { kind = 'worktree' } = {}) {
    const trace = resolveCleanupPathWithTraceSync(rawPath);
    if (trace.status !== 'ok' || trace.resolvedText === null) {
      return { ok: false, reason: 'invalid_path', conflictPath: null, release: () => {} };
    }
    const conflictPath = findConflictingActiveClaim(trace.segs, kind);
    if (conflictPath) {
      return { ok: false, reason: 'claim_in_progress', conflictPath, release: () => {} };
    }
    return { ok: true, reason: null, conflictPath: null, release: addCleanupEntry(trace, kind) };
  }

  /**
   * Register an active post-delete cleanup guard on `rawPath` for the duration
   * of `git.removeWorktree` or `rmdir(worktreeRoot)`. Returns an idempotent
   * release callback.
   */
  function acquireCleanupPath(rawPath, { kind = 'worktree' } = {}) {
    const trace = resolveCleanupPathWithTraceSync(rawPath);
    if (trace.status !== 'ok' || trace.resolvedText === null) return () => {};
    return addCleanupEntry(trace, kind);
  }

  /**
   * Return the conflicting active cleanup path if any candidate path (or any
   * intermediate directory/symlink traversed by it) collides with an in-flight
   * post-delete cleanup — or if the candidate path is ambiguous while a cleanup
   * is active; returns `null` in O(1) when idle.
   */
  function findActiveCleanupPath(candidates = []) {
    if (activeCleanupPaths.size === 0 || !Array.isArray(candidates) || candidates.length === 0) return null;
    for (const item of candidates) {
      const rawPath = typeof item === 'string' ? item : item?.path;
      const candidateKind = typeof item === 'string' ? 'worktree' : (item?.kind ?? 'worktree');
      const trace = resolveCleanupPathWithTraceSync(rawPath);
      if (trace.status === 'empty') continue;
      if (trace.status !== 'ok') {
        return activeCleanupPaths.values().next().value?.label ?? '<active_cleanup>';
      }
      for (const entry of activeCleanupPaths.values()) {
        if (claimSegsCollideWithCleanup(trace.segs, candidateKind, entry.segs, entry)) {
          return entry.label;
        }
        for (const hop of trace.traversed) {
          if (claimSegsCollideWithCleanup(hop.segs, 'traverse', entry.segs, entry)) {
            return entry.label;
          }
        }
      }
    }
    return null;
  }

  /**
   * Synchronously claim candidate paths (and all traversed intermediate
   * directories/symlinks) BEFORE a kernel write/bootstrap/recovery emits any
   * durable skeleton or redo event. Rejects immediately if a conflicting
   * post-delete cleanup is already in flight (unless `allowDuringCleanup` is
   * set for replaying an already-persisted redo tail).
   */
  function acquirePathClaim(candidates = [], { projectId = null, allowDuringCleanup = false } = {}) {
    if (!Array.isArray(candidates) || candidates.length === 0) {
      return { ok: true, conflictPath: null, release: () => {} };
    }
    const resolvedItems = [];
    let hasAmbiguous = false;
    for (const item of candidates) {
      const rawPath = typeof item === 'string' ? item : item?.path;
      const kind = typeof item === 'string' ? 'worktree' : (item?.kind ?? 'worktree');
      const trace = resolveCleanupPathWithTraceSync(rawPath);
      if (trace.status === 'empty') continue;
      if (trace.status !== 'ok') {
        if (!allowDuringCleanup && activeCleanupPaths.size > 0) {
          const conflictPath = activeCleanupPaths.values().next().value?.label ?? '<active_cleanup>';
          return { ok: false, conflictPath, release: () => {} };
        }
        hasAmbiguous = true;
        continue;
      }
      if (!allowDuringCleanup && activeCleanupPaths.size > 0) {
        for (const entry of activeCleanupPaths.values()) {
          if (claimSegsCollideWithCleanup(trace.segs, kind, entry.segs, entry)) {
            return { ok: false, conflictPath: entry.label, release: () => {} };
          }
          for (const hop of trace.traversed) {
            if (claimSegsCollideWithCleanup(hop.segs, 'traverse', entry.segs, entry)) {
              return { ok: false, conflictPath: entry.label, release: () => {} };
            }
          }
        }
      }
      resolvedItems.push({ key: trace.key, segs: trace.segs, label: trace.label, kind });
      for (const hop of trace.traversed) {
        resolvedItems.push({ key: hop.key, segs: hop.segs, label: hop.label, kind: 'traverse' });
      }
    }
    if (resolvedItems.length === 0 && !hasAmbiguous) {
      return { ok: true, conflictPath: null, release: () => {} };
    }
    const registrations = [];
    for (const { key, segs, label, kind } of resolvedItems) {
      let set = activeClaimPaths.get(key);
      if (!set) {
        set = new Set();
        activeClaimPaths.set(key, set);
      }
      const token = { kind, projectId, segs, label };
      set.add(token);
      registrations.push([key, token]);
    }
    if (hasAmbiguous) activeAmbiguousClaims += 1;
    let released = false;
    return {
      ok: true,
      conflictPath: null,
      release: () => {
        if (released) return;
        released = true;
        if (hasAmbiguous) activeAmbiguousClaims = Math.max(0, activeAmbiguousClaims - 1);
        for (const [key, token] of registrations) {
          const set = activeClaimPaths.get(key);
          if (!set) continue;
          set.delete(token);
          if (set.size === 0) activeClaimPaths.delete(key);
        }
      },
    };
  }

  return { hasActivePathClaim, tryAcquireCleanupPath, acquireCleanupPath, findActiveCleanupPath, acquirePathClaim };
}
