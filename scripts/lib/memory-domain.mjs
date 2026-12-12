import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * In-memory stand-in for the DSH storageDomain facility, shared by offline
 * self-tests and the simulator. Values are stored by reference, like a cache-
 * backed domain might do; kernel code must therefore never mutate records it
 * reads (the executor deep-copies its working set).
 *
 * `failAfterPuts` lets crash tests stop writes after N successful puts.
 */
export function memoryDomain({ failAfterPuts = Infinity } = {}) {
  const tables = new Map();
  let puts = 0;
  const domain = {
    table(name) {
      if (!tables.has(name)) tables.set(name, new Map());
      const data = tables.get(name);
      return {
        get: (key) => data.get(key),
        entries: () => data.entries(),
        keys: () => data.keys(),
        get size() { return data.size; },
        put: async (key, value) => {
          if (puts >= domain.failAfterPuts) throw new Error('simulated crash: storage write refused');
          puts += 1;
          data.set(key, value);
        },
        delete: async (key) => data.delete(key),
      };
    },
    close: async () => {},
    failAfterPuts,
    get puts() { return puts; },
  };
  return domain;
}

/**
 * Minimal Cordis-like ctx exposing only `storageDomain`, enough for openStore().
 *
 * The DAG WAL defaults to a file under DSH_HOME; a probe that forgot to override
 * it would append its synthetic nodes to the operator's real log (which is how the
 * production log once started at seq 67). Every probe therefore gets its own
 * throwaway WAL file unless it passes an explicit `kernel.walFile`.
 */
export function storeContext(domain, config = {}) {
  const kernel = {
    walFile: config?.kernel?.walFile ?? defaultProbeWalFile(),
    // Wave15: the event archive root is per storeContext() unless a caller asks for
    // a stable one (restart tests). Wave9's hotEvents=1_000 made fixtures archive.
    eventArchiveRoot: config?.kernel?.eventArchiveRoot ?? defaultProbeArchiveRoot(),
    // Wave16: events moved out of the DSH domain into a per-project SQLite store
    // and an on-demand reader for the old per-record JSON files. Probes must not
    // touch the operator's real event store. The root is per DOMAIN (not per
    // store context): closing and reopening a store against the same domain is
    // exactly the production "restart" case and must find yesterday's events.
    eventStoreRoot: config?.kernel?.eventStoreRoot ?? path.join(probeRootFor(domain), 'eventstore'),
    legacyEventsDir: config?.kernel?.legacyEventsDir ?? path.join(probeRootFor(domain), 'legacy-events', 'absent'),
    ...(config?.kernel ?? {}),
  };
  return { storageDomain: { open: async () => domain }, config: { ...config, kernel } };
}

let probeDirSeq = 0;
/** One throwaway event root per memory domain (stable across store reopenings). */
const probeRoots = new WeakMap();
function probeRootFor(domain) {
  let root = probeRoots.get(domain);
  if (!root) {
    probeDirSeq += 1;
    root = path.join(os.tmpdir(), `mirl-probe-events-${process.pid}-${probeDirSeq}`);
    fs.mkdirSync(path.join(root, 'eventstore'), { recursive: true });
    probeRoots.set(domain, root);
    process.once('exit', () => {
      try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
    });
  }
  return root;
}
/** One throwaway directory per store context, removed at exit. */
function defaultProbeDir(name, { empty = false } = {}) {
  probeDirSeq += 1;
  const dir = path.join(os.tmpdir(), `mirl-probe-${name}-${process.pid}-${probeDirSeq}`);
  if (empty) {
    // A legacy dir that does not exist: no probe reads the operator's history.
    return path.join(dir, 'absent');
  }
  fs.mkdirSync(dir, { recursive: true });
  process.once('exit', () => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  });
  return dir;
}

/** One WAL file per probe process, removed at exit. */
function defaultProbeWalFile() {
  const dir = path.join(os.tmpdir(), 'mirl-probe-wal-' + process.pid);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'wal.sqlite');
  process.once('exit', () => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  });
  return file;
}

let probeArchiveSeq = 0;
/**
 * One throwaway event-archive root per storeContext() call, removed at exit.
 * Since wave9 the default hotEvents is 1_000, so fixtures that append more
 * events auto-archive to disk; without per-fixture isolation every setup() in
 * one process (and every rerun sharing DSH_HOME) cold-reads the previous
 * fixture's segments — which poisoned the kernel selftests with counts like
 * 5_006 instead of 1. Callers that want a stable root pass kernel.eventArchiveRoot.
 */
function defaultProbeArchiveRoot() {
  const base = path.join(os.tmpdir(), 'mirl-probe-archives-' + process.pid);
  fs.mkdirSync(base, { recursive: true });
  const dir = path.join(base, 'a' + (++probeArchiveSeq));
  fs.mkdirSync(dir, { recursive: true });
  if (probeArchiveSeq === 1) process.once('exit', () => {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* best effort */ }
  });
  return dir;
}
