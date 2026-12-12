/**
 * P1.2/S12 (wave16): events now live in three places and reads must span all of
 * them without loading a project's whole history:
 *
 *   1. legacy per-record JSON  (<dshHome>/storages/<domain>/events/*.json)
 *   2. cold zstd segments      (the existing archive format, immutable + sha256)
 *   3. the per-project SQLite  (new events, appended after the migration point)
 *
 * This self-test proves the boundaries: a verified segment replaces the legacy
 * files it covers, paging crosses JSON -> segment -> SQLite in one page, a
 * restart re-reads all three, and a bad checksum is a hard failure.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openStore } from '../host/store.js';
import { legacyEventKey } from '../host/legacy-events.js';
import { memoryDomain, storeContext } from './lib/memory-domain.mjs';

let failed = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${name} — ${error.message}`);
  }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metainfer-eventlog-'));
const archiveRoot = path.join(root, 'archive');
const legacyDir = path.join(root, 'events');
const storeRoot = path.join(root, 'store');
fs.mkdirSync(legacyDir, { recursive: true });
const config = {
  kernel: { eventArchiveSegment: 3, eventArchiveRoot: archiveRoot, legacyEventsDir: legacyDir, eventStoreRoot: storeRoot },
};
const projectId = 'archive-p';

/** Write the exact shape the old DSH per-record table left on disk. */
function writeLegacy(seq) {
  const record = { seq, projectId, at: 1_000 + seq, type: 'test/filler', causeId: `test/filler:${projectId}:${seq}`, data: { index: seq } };
  fs.writeFileSync(path.join(legacyDir, `${legacyEventKey(projectId, seq)}.json`), JSON.stringify({ version: 1, record }));
}
for (let seq = 1; seq <= 7; seq += 1) writeLegacy(seq);

const domain = memoryDomain();
const store = await openStore(storeContext(domain, config));
await store.saveProject({ id: projectId, revision: 0, counters: { eventSeq: 7 }, config: {}, createdAt: 0, updatedAt: 0 });

// Compaction is a maintenance step, never a boot step: it must be verified
// before it deletes anything. Stop after two segments so the tail past the last
// full segment stays on disk as legacy JSON — the mixed-source case.
await store.archiveEvents(projectId, { maxSegments: 2 });

check('all events survive the legacy -> segment move', () => {
  assert.deepEqual(store.listEvents(projectId).map((event) => event.seq), [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(fs.existsSync(path.join(legacyDir, `${legacyEventKey(projectId, 1)}.json`)), false, 'archived originals are gone');
  assert.equal(fs.existsSync(path.join(legacyDir, `${legacyEventKey(projectId, 7)}.json`)), true, 'the tail past the last full segment stays');
});
check('segments are immutable files with checksums', () => {
  const segments = fs.readdirSync(path.join(archiveRoot, projectId)).filter((name) => name.endsWith('.jsonl.zst'));
  assert.equal(segments.length, 2);
  for (const name of segments) {
    assert.ok(fs.statSync(path.join(archiveRoot, projectId, name)).size > 0);
    const sidecar = fs.readFileSync(path.join(archiveRoot, projectId, `${name}.sha256`), 'utf8').trim();
    assert.match(sidecar, /^[0-9a-f]{64}\s+/);
  }
});
check('listEvents reads across segment and legacy tail', () => {
  assert.deepEqual(store.listEvents(projectId, 4).map((event) => event.seq), [5, 6, 7]);
});
check('pageEvents spans the segment boundary', () => {
  const page = store.pageEvents(projectId, { after: 4, limit: 2 });
  assert.deepEqual(page.events.map((event) => event.seq), [5, 6]);
  assert.equal(page.total, 7);
  assert.equal(page.hasMore, true);
  const tail = store.pageEvents(projectId, { after: 5, limit: 100 });
  assert.deepEqual(tail.events.map((event) => event.seq), [6, 7]);
  assert.equal(tail.hasMore, false);
});

// New events go to the per-project SQLite store; reads must cross all three.
const project = store.getProject(projectId);
await store.appendEvent(project, 'test/filler', { index: 8 });
await store.appendEvent(project, 'test/filler', { index: 9 });
await store.saveProject(project);

check('pageEvents spans legacy tail and the new SQLite store', () => {
  assert.deepEqual(store.listEvents(projectId).map((event) => event.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  const page = store.pageEvents(projectId, { after: 6, limit: 2 });
  assert.deepEqual(page.events.map((event) => event.seq), [7, 8]);
  assert.equal(page.nextSeq, 8);
  assert.equal(page.total, 9);
  assert.equal(page.hasMore, true);
});

// Restart: a second store over the same directories reads files written by the
// first process without rescanning anything at open time.
const restarted = await openStore(storeContext(domain, config));
check('archived and new events survive a restart', () => {
  assert.deepEqual(restarted.listEvents(projectId).map((event) => event.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(restarted.pageEvents(projectId, { after: 8, limit: 10 }).events.map((event) => event.seq), [9]);
});
const project2 = restarted.getProject(projectId);
await restarted.appendEvent(project2, 'test/filler', { index: 10 });
await restarted.saveProject(project2);
check('appends after restart continue the same sequence', () => {
  assert.equal(restarted.pageEvents(projectId, { after: 9, limit: 10 }).events.at(-1).seq, 10);
});

// Corrupt a sidecar and prove the store refuses to pretend the segment is valid.
const firstSegment = fs.readdirSync(path.join(archiveRoot, projectId)).find((name) => name.endsWith('.jsonl.zst'));
fs.writeFileSync(path.join(archiveRoot, projectId, `${firstSegment}.sha256`), `${'0'.repeat(64)}  ${firstSegment}\n`);
const corrupt = await openStore(storeContext(domain, config));
check('a checksum mismatch is a hard read failure', () => {
  assert.throws(() => corrupt.listEvents(projectId), (error) => error.code === 'archive_checksum_mismatch');
});

fs.rmSync(root, { recursive: true, force: true });
console.log(failed === 0 ? '\neventlog-selftest: all checks passed' : `\neventlog-selftest: ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
