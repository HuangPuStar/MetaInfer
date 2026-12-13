/**
 * Batch 3c-1 regression suite (offline, isolated local temp directories only):
 * - T1a: Lazy idle-project recovery before first commit / commitLocked, zero idle
 *        boot reads, pageEvents isolation, hot-path zero tail scans, concurrent
 *        first writes, strictWrites=throw, append-failure recovery revocation.
 * - T1b: Physical-seq contiguous block validation, legacy commit:null & external
 *        seq gap preservation, reverse-order tail deletion interruption, hard
 *        fail-closed on corrupt/unknown/cross-project events, partial record write
 *        WAL deduplication, projection reload failure retry on empty tail.
 * - T1c: Kernel/projection loaded-state single source of truth, bootstrapProject &
 *        deleteProject actor checks across both permit branches, duplicate
 *        bootstrap refusal, delete failure vs delete success cache lifecycle.
 * - T1d: Durable per-project SQLite idempotency (501-event single commit, >500
 *        subsequent events, zero legacy reads, no raw key leak in public events,
 *        nodeIds derived strictly from node effects, caller-mutation isolation,
 *        cross-project & delete-recreate isolation, complete vs incomplete crash).
 * - T1e: Dispatch envelope replay & ownership protection (same-key cold restart
 *        with same lease vs cleared-claim new lease vs live owner vs forced replay).
 * - T2:  Context payload & snapshot correctness (12,000-node dagDepth parent-first
 *        & child-first, multi-parent/cycle/missing-parent, failure.js error
 *        semantics, currentAttempt, completedAt sort, whitespace brief fallback,
 *        now=0/startedAt=0, missing-field multibyte enforceByteBudget, per-machine
 *        deduplicated lease accounting in buildAdvisorSnapshot/buildSchedulerSnapshot).
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { openStore } from '../host/store.js';
import { createEventStore } from '../host/event-store.js';
import { legacyEventKey } from '../host/legacy-events.js';
import { createKernel } from '../host/kernel/instance.js';
import { createExecutor } from '../host/kernel/executor.js';
import { createRuntime } from '../host/runtime.js';
import { createLabService } from '../host/lab-service.js';
import { createAutoController } from '../host/auto.js';
import { createGitEngine } from '../host/git-engine.js';
import {
  createClusterAdmin,
  createClusterManager,
  createCoordinator,
  normalizeClusterConfig,
  CLUSTER_NO_EXTERNAL_EFFECT,
} from '../host/cluster.js';
import { createHostBudget } from '../host/dispatch/host-budget.js';
import { createHostBudgetWriter } from '../host/dispatch/host-budget-writer.js';
import { createBudgetBroker } from '../host/dispatch/budget-broker.js';
import { createLocalPoolBroker, createSandboxAdmissionBroker, createClusterBroker } from '../host/dispatch/brokers.js';
import { createSandboxRuntime } from '../host/sandbox-runtime.js';
import { createHostAdmission } from '../host/dispatch/host-admission.js';
import { createDispatchEnvelope } from '../host/dispatch/envelope.js';
import { dispatchRound } from '../host/dispatch/round.js';
import { defaultRequestFor } from '../host/dispatch/deterministic-strategy.js';
import {
  buildContextPayload,
  dagDepth,
  enforceByteBudget,
  payloadBytes,
  projectBrief,
} from '../host/context/payload.js';
import { buildAdvisorSnapshot, buildSchedulerSnapshot } from '../host/snapshot.js';
import { createJsonFileDomain } from '../scripts/lib/json-file-domain.mjs';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';

const HUMAN = Object.freeze({ kind: 'human', id: 'alice' });
const SYSTEM = Object.freeze({ kind: 'system', id: 'kernel' });
const DISPATCHER = Object.freeze({ kind: 'dispatcher', id: 'det' });

function makeKernelConfig(root, extra = {}) {
  return {
    kernel: {
      eventArchiveRoot: path.join(root, 'archive'),
      eventStoreRoot: path.join(root, 'store'),
      legacyEventsDir: path.join(root, 'events'),
      walFile: path.join(root, 'dag-wal.sqlite'),
      hotEvents: 10_000,
      ...extra,
    },
  };
}

function writeLegacyFile(dir, projectId, seq, overrides = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const record = {
    seq,
    projectId,
    at: 1_000 + seq,
    type: 'legacy/event',
    causeId: `legacy:${projectId}:${seq}`,
    commit: null,
    data: { seq },
    ...overrides,
  };
  fs.writeFileSync(
    path.join(dir, `${legacyEventKey(projectId, seq)}.json`),
    JSON.stringify({ version: 1, record }),
  );
}

async function withLegacyReadCounter(legacyDir, fn) {
  const original = fs.readFileSync;
  const reads = [];
  fs.readFileSync = (file, ...rest) => {
    const asText = String(file);
    if (asText.startsWith(legacyDir)) reads.push(path.basename(asText));
    return original.call(fs, file, ...rest);
  };
  try {
    return { result: await fn(), reads };
  } finally {
    fs.readFileSync = original;
  }
}

function nodeCreate(id, projectId = 'p', extra = {}) {
  return {
    op: 'node.create',
    node: {
      id,
      projectId,
      title: `title-${id}`,
      prompt: `prompt-${id}`,
      status: 'planned',
      ...extra,
    },
  };
}

function baseProject(id, extra = {}) {
  return {
    id,
    name: `proj-${id}`,
    revision: 0,
    mode: 'manual',
    config: { maxRunningNodes: 2, resourcePools: { gpu: 2 } },
    counters: { eventSeq: 0, nextNodeSeq: 1, nodes: 0, cycles: 0 },
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// T1a: Read/write boundaries, lazy idle recovery, hot-path zero tail scans,
//      concurrent first writes, strictWrites=throw, explicit commitLocked,
//      first-append-attempt revocation, failed recover blocks next commit
// ---------------------------------------------------------------------------
test('T1a. Lazy idle recovery preserves zero-read boot/pageEvents, re-reads stored before CAS, skips tail scan on hot path, handles concurrent first writes & strictWrites=throw', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1-t1a-'));
  try {
    const domain = memoryDomain();
    const config = makeKernelConfig(root);

    // Seed two idle projects with legacy files; p1 has an unconfirmed complete
    // redo commit in SQLite at seq 4..5 (revision 2) while project.counters.eventSeq=3.
    for (let s = 1; s <= 3; s += 1) {
      writeLegacyFile(config.kernel.legacyEventsDir, 'p1', s);
      writeLegacyFile(config.kernel.legacyEventsDir, 'p2', s);
    }

    const seedEs = createEventStore({ root: config.kernel.eventStoreRoot });
    seedEs.append('p1', {
      seq: 4,
      projectId: 'p1',
      at: 2004,
      type: 'node/created',
      nodeId: 'n-rec-1',
      actor: HUMAN,
      causeId: 'c-rec-1',
      revision: 2,
      commit: { id: 'cmt-unack', index: 0, size: 2 },
      data: {},
      effects: [{ op: 'node.put', node: { id: 'n-rec-1', projectId: 'p1', title: 'recovered-1', prompt: 'p', status: 'planned', rev: 2 } }],
    });
    seedEs.append('p1', {
      seq: 5,
      projectId: 'p1',
      at: 2005,
      type: 'node/created',
      nodeId: 'n-rec-2',
      actor: HUMAN,
      causeId: 'c-rec-1',
      revision: 2,
      commit: { id: 'cmt-unack', index: 1, size: 2 },
      data: {},
      effects: [{ op: 'node.put', node: { id: 'n-rec-2', projectId: 'p1', title: 'recovered-2', prompt: 'p', status: 'planned', rev: 2 } }],
    });
    seedEs.close();

    // Seed project records at rev=1, eventSeq=3 (before unconfirmed commit rev=2).
    const preStore = await openStore(storeContext(domain, config));
    await preStore.saveProject(baseProject('p1', { revision: 1, counters: { eventSeq: 3, nextNodeSeq: 1, nodes: 0, cycles: 0 } }));
    await preStore.saveProject(baseProject('p2', { revision: 1, counters: { eventSeq: 3, nextNodeSeq: 1, nodes: 0, cycles: 0 } }));
    await preStore.close();

    // Boot fresh store + kernel: idle boot & kernel.load read ZERO legacy files and leave p2 SQLite untouched.
    const { result: booted, reads: bootReads } = await withLegacyReadCounter(config.kernel.legacyEventsDir, async () => {
      const store = await openStore(storeContext(domain, config));
      const kernel = createKernel({ store });
      store.listProjects();
      kernel.load('p1');
      kernel.load('p2');
      return { store, kernel };
    });
    const { store, kernel } = booted;
    try {
      assert.deepEqual(bootReads, [], 'openStore + listProjects + kernel.load must read zero legacy files');
      assert.equal(fs.existsSync(path.join(config.kernel.eventStoreRoot, 'p2.sqlite')), false, 'p2 must not open SQLite at boot');

      // On-demand pageEvents reads ONLY requested p1 within confirmed watermark (1..3),
      // never triggers recovery/writes, and never reads sibling p2.
      const { result: page1, reads: pageReads } = await withLegacyReadCounter(config.kernel.legacyEventsDir, async () => (
        store.pageEvents('p1', { after: 0, limit: 10 })
      ));
      assert.deepEqual(page1.events.map((e) => e.seq), [1, 2, 3]);
      assert.equal(pageReads.filter((name) => name.startsWith('p2__')).length, 0, 'pageEvents(p1) must not touch sibling p2');
      assert.equal(store.getProject('p1').revision, 1, 'pageEvents must not trigger recovery');
      assert.equal(store.getNode('p1', 'n-rec-1'), undefined, 'unconfirmed tail must stay unapplied before first write');

      // Enable strictWrites=throw and spy on readEventsAfter to verify hot-path zero tail scans.
      store.setStrictWrites('throw');
      let tailScans = 0;
      const origReadAfter = store.readEventsAfter;
      const spiedStore = {
        ...store,
        readEventsAfter(pid, ack) {
          tailScans += 1;
          return origReadAfter(pid, ack);
        },
      };
      const spiedKernel = createKernel({ store: spiedStore });
      spiedKernel.load('p1');
      spiedKernel.load('p2');

      // Forged actorKey rejected BEFORE recovery (zero recovery scans or writes).
      const forged = await spiedKernel.executor.commit('p1', {
        actor: { kind: 'human', id: 'mallory', actorKey: 'ak_forged_not_registered' },
        mutations: [nodeCreate('n-bad', 'p1')],
      });
      assert.equal(forged.ok, false);
      assert.equal(forged.code, 'caller_supplied_actor_key');
      assert.equal(tailScans, 0, 'invalid actor must reject before scanning/recovering');
      assert.equal(store.getProject('p1').revision, 1);

      // Concurrent first writes on unrecovered p1:
      // - Call A passes stale expectedProjectRevision: 1 (must be evaluated AFTER
      //   lazy recovery advances p1 to revision 2, so Call A gets stale_basis!).
      // - Call B passes expectedProjectRevision: 2 (must succeed at revision 3!).
      const [resA, resB] = await Promise.all([
        spiedKernel.executor.commit('p1', {
          actor: HUMAN,
          expectedProjectRevision: 1,
          mutations: [nodeCreate('n-stale', 'p1')],
        }),
        spiedKernel.executor.commit('p1', {
          actor: HUMAN,
          expectedProjectRevision: 2,
          mutations: [nodeCreate('n-fresh', 'p1')],
        }),
      ]);
      assert.equal(resA.ok, false);
      assert.equal(resA.code, 'stale_basis', 'CAS must inspect re-read post-recovery revision, never stale pre-recovery stored');
      assert.equal(resA.revision, 2);
      assert.equal(resB.ok, true);
      assert.equal(resB.revision, 3);
      assert.equal(tailScans, 1, 'concurrent first writes recover the tail exactly once');
      assert.equal(store.getNode('p1', 'n-rec-1')?.title, 'recovered-1');
      assert.equal(store.getNode('p1', 'n-rec-2')?.title, 'recovered-2');
      assert.equal(store.getNode('p1', 'n-fresh')?.rev, 3);
      assert.equal(spiedKernel.projection.revision('p1'), 3);
      assert.deepEqual(spiedKernel.projection.checkConsistency('p1'), []);

      // Hot-path steady-state commits must NOT re-scan tail!
      const c2 = await spiedKernel.executor.commit('p1', { actor: HUMAN, mutations: [nodeCreate('n-hot-1', 'p1')] });
      const c3 = await spiedKernel.executor.commit('p1', { actor: HUMAN, mutations: [nodeCreate('n-hot-2', 'p1')] });
      assert.equal(c2.ok, true);
      assert.equal(c3.ok, true);
      assert.equal(tailScans, 1, 'hot-path commits on already-recovered project must do zero tail scans');

      // Explicit commitLocked on unrecovered p2 under strictWrites=throw also recovers lazily!
      const seedP2 = createEventStore({ root: config.kernel.eventStoreRoot });
      seedP2.append('p2', {
        seq: 4,
        projectId: 'p2',
        at: 3004,
        type: 'node/created',
        nodeId: 'p2-rec',
        actor: HUMAN,
        causeId: 'p2-rec',
        revision: 2,
        commit: { id: 'cmt-p2-rec', index: 0, size: 1 },
        data: {},
        effects: [{ op: 'node.put', node: { id: 'p2-rec', projectId: 'p2', title: 'p2-rec', prompt: 'p', status: 'planned', rev: 2 } }],
      });
      seedP2.close();
      const lockedRes = await store.withProjectLock('p2', () => spiedKernel.executor.commitLocked('p2', {
        actor: HUMAN,
        expectedProjectRevision: 2,
        mutations: [nodeCreate('p2-after', 'p2')],
      }));
      assert.equal(lockedRes.ok, true, JSON.stringify(lockedRes));
      assert.equal(lockedRes.revision, 3);
      assert.equal(store.getNode('p2', 'p2-rec')?.id, 'p2-rec');
      assert.deepEqual(spiedKernel.projection.checkConsistency('p2'), []);

      // Explicit recover() ALWAYS scans even on an already-marked project, AND
      // a recovery failure on an already-marked project blocks the next commit!
      let failTailRead = true;
      const flakyStore = {
        ...store,
        readEventsAfter(pid, ack) {
          tailScans += 1;
          if (failTailRead) throw new Error('simulated transient tail read failure');
          return origReadAfter(pid, ack);
        },
      };
      const flakyKernel = createKernel({ store: flakyStore });
      flakyKernel.load('p1');
      // First mark p1 recovered via normal recover with failTailRead=false:
      failTailRead = false;
      assert.deepEqual(await flakyKernel.executor.recover('p1'), { redone: 0, discarded: 0 });
      // Now fail an explicit recover on ALREADY-MARKED p1:
      failTailRead = true;
      await assert.rejects(() => flakyKernel.executor.recover('p1'), /simulated transient tail read failure/);
      // Subsequent commit MUST NOT bypass recovery while recovery is failing!
      await assert.rejects(
        () => flakyKernel.executor.commit('p1', { actor: HUMAN, mutations: [nodeCreate('n-blocked', 'p1')] }),
        /simulated transient tail read failure/,
      );
      assert.equal(store.getNode('p1', 'n-blocked'), undefined);
      // Once tail read heals, next commit recovers cleanly and succeeds!
      failTailRead = false;
      const healed = await flakyKernel.executor.commit('p1', { actor: HUMAN, mutations: [nodeCreate('n-healed', 'p1')] });
      assert.equal(healed.ok, true);
      assert.equal(store.getNode('p1', 'n-healed')?.id, 'n-healed');

      // First append attempt lands in SQLite BEFORE throwing (written.length === 0):
      // recovered status MUST already be revoked so next commit recovers that landed event!
      let throwAfterFirstAppend = false;
      const appendCrashStore = {
        ...store,
        async appendEvent(project, type, payload, options) {
          const ev = await store.appendEvent(project, type, payload, options);
          if (throwAfterFirstAppend) {
            throwAfterFirstAppend = false;
            throw new Error('simulated crash right after first SQLite append landed');
          }
          return ev;
        },
      };
      const crashKernel = createKernel({ store: appendCrashStore });
      crashKernel.load('p1');
      // Mark p1 recovered first via a clean commit:
      const preCrash = await crashKernel.executor.commit('p1', { actor: HUMAN, mutations: [nodeCreate('n-pre', 'p1')] });
      assert.equal(preCrash.ok, true);
      const revBeforeCrash = store.getProject('p1').revision;
      // Now arm fault and commit 2 mutations: 1st appendEvent writes to SQLite then throws (written.length===0!)
      throwAfterFirstAppend = true;
      await assert.rejects(
        () => crashKernel.executor.commit('p1', { actor: HUMAN, mutations: [nodeCreate('n-part-1', 'p1'), nodeCreate('n-part-2', 'p1')] }),
        /simulated crash right after first SQLite append landed/,
      );
      // Next commit MUST auto-recover (discarding the orphaned 1-of-2 event) instead of bypassing!
      const afterCrash = await crashKernel.executor.commit('p1', { actor: HUMAN, mutations: [nodeCreate('n-post', 'p1')] });
      assert.equal(afterCrash.ok, true);
      assert.equal(afterCrash.revision, revBeforeCrash + 1);
      assert.equal(store.getNode('p1', 'n-part-1'), undefined, 'incomplete 1-of-2 commit must have been discarded');
      assert.equal(store.getNode('p1', 'n-post')?.rev, revBeforeCrash + 1);
      assert.deepEqual(crashKernel.projection.checkConsistency('p1'), []);
      spiedKernel.dispose();
      flakyKernel.dispose();
      crashKernel.dispose();
    } finally {
      kernel.dispose();
      await store.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1b: Physical-seq block validation, legacy commit:null & external gaps,
//      reverse tail deletion interruption, non-discardable corruption/errors,
//      partial persistence WAL dedup, projection refresh failure retry
// ---------------------------------------------------------------------------
test('T1b. Recovery validates physical-seq blocks strictly, deletes suffix in reverse, fails closed on corruption/ownership, deduplicates WAL on retry, and retries projection refresh on empty tail', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1-t1b-'));
  try {
    // --- Sub-case 1: legacy commit:null between commit events is NOT bridged,
    //     external seq gap before complete block IS allowed, reverse deletion
    //     survives mid-delete interruption without promoting later complete block ---
    const root1 = path.join(root, 'sub1');
    const domain1 = memoryDomain();
    const cfg1 = makeKernelConfig(root1);
    const s1 = await openStore(storeContext(domain1, cfg1));
    const k1 = createKernel({ store: s1 });
    await k1.executor.bootstrapProject('p', baseProject('p'), { actor: SYSTEM, mutations: [nodeCreate('n-base', 'p')] });
    k1.load('p');
    const ackSeq = s1.getProject('p').counters.eventSeq; // 1
    const baseRev = s1.getProject('p').revision; // 1

    // Close store briefly to inject raw physical tail directly into SQLite:
    // - seq 2: external seq gap (missing!)
    // - seq 3..4: complete commit c-ok (rev=2, creates n-ok) AFTER external gap -> MUST redo!
    // - seq 5: commit:null legacy row -> MUST preserve untouched!
    // - seq 6: incomplete commit c-inc (index 0 of size 2)
    // - seq 7: commit:null legacy row interrupting c-inc -> MUST preserve untouched!
    // - seq 8: c-inc index 1 of size 2 -> MUST NOT bridge across seq 7, MUST discard!
    // - seq 9..10: complete commit c-after (index 0..1 of size 2) AFTER incomplete c-inc -> MUST discard!
    await s1.close();
    const rawEs1 = createEventStore({ root: cfg1.kernel.eventStoreRoot });
    rawEs1.append('p', {
      seq: ackSeq + 2, projectId: 'p', at: 5003, type: 'node/created', nodeId: 'n-ok',
      actor: HUMAN, causeId: 'ok', revision: baseRev + 1, commit: { id: 'c-ok', index: 0, size: 2 }, data: {},
      effects: [{ op: 'node.put', node: { id: 'n-ok', projectId: 'p', title: 'ok-1', prompt: 'p', status: 'planned', rev: baseRev + 1 } }],
    });
    rawEs1.append('p', {
      seq: ackSeq + 3, projectId: 'p', at: 5004, type: 'node/updated', nodeId: 'n-ok',
      actor: HUMAN, causeId: 'ok', revision: baseRev + 1, commit: { id: 'c-ok', index: 1, size: 2 }, data: {},
      effects: [{ op: 'node.merge', nodeId: 'n-ok', set: { title: 'ok-final' }, updatedAt: 5004 }],
    });
    rawEs1.append('p', {
      seq: ackSeq + 4, projectId: 'p', at: 5005, type: 'legacy/keep', causeId: 'leg-5', commit: null, data: { keep: 5 },
    });
    rawEs1.append('p', {
      seq: ackSeq + 5, projectId: 'p', at: 5006, type: 'node/created', nodeId: 'n-bridged',
      actor: HUMAN, causeId: 'inc', revision: baseRev + 2, commit: { id: 'c-inc', index: 0, size: 2 }, data: {},
      effects: [{ op: 'node.put', node: { id: 'n-bridged', projectId: 'p', title: 'must-not-redo', prompt: 'p', status: 'planned', rev: baseRev + 2 } }],
    });
    rawEs1.append('p', {
      seq: ackSeq + 6, projectId: 'p', at: 5007, type: 'legacy/keep', causeId: 'leg-7', commit: null, data: { keep: 7 },
    });
    rawEs1.append('p', {
      seq: ackSeq + 7, projectId: 'p', at: 5008, type: 'node/updated', nodeId: 'n-bridged',
      actor: HUMAN, causeId: 'inc', revision: baseRev + 2, commit: { id: 'c-inc', index: 1, size: 2 }, data: {},
      effects: [{ op: 'node.merge', nodeId: 'n-bridged', set: { title: 'bridged' }, updatedAt: 5008 }],
    });
    rawEs1.append('p', {
      seq: ackSeq + 8, projectId: 'p', at: 5009, type: 'node/created', nodeId: 'n-later',
      actor: HUMAN, causeId: 'later', revision: baseRev + 3, commit: { id: 'c-later', index: 0, size: 2 }, data: {},
      effects: [{ op: 'node.put', node: { id: 'n-later', projectId: 'p', title: 'must-discard', prompt: 'p', status: 'planned', rev: baseRev + 3 } }],
    });
    rawEs1.append('p', {
      seq: ackSeq + 9, projectId: 'p', at: 5010, type: 'node/updated', nodeId: 'n-later',
      actor: HUMAN, causeId: 'later', revision: baseRev + 3, commit: { id: 'c-later', index: 1, size: 2 }, data: {},
      effects: [{ op: 'node.merge', nodeId: 'n-later', set: { title: 'must-discard-2' }, updatedAt: 5010 }],
    });
    rawEs1.close();

    // Reopen and inject a mid-delete failure on the 2nd deleteEventRecord call!
    const s1b = await openStore(storeContext(domain1, cfg1));
    const deleteOrder = [];
    let deleteFailuresLeft = 1;
    const busEvents = [];
    const wrappedS1b = {
      ...s1b,
      async deleteEventRecord(pid, seq) {
        deleteOrder.push(seq);
        if (deleteOrder.length === 2 && deleteFailuresLeft > 0) {
          deleteFailuresLeft -= 1;
          throw new Error('simulated crash mid-suffix delete');
        }
        return s1b.deleteEventRecord(pid, seq);
      },
    };
    const k1b = createKernel({ store: wrappedS1b });
    k1b.load('p');
    k1b.bus.subscribe({ projectId: 'p' }, (ev) => busEvents.push(ev), 'audit');

    // Attempt 1 crashes after deleting seq 10 (highest discarded seq first!), leaving seq 9, 8, 6 intact:
    await assert.rejects(() => k1b.executor.recover('p'), /simulated crash mid-suffix delete/);
    assert.deepEqual(deleteOrder, [ackSeq + 9, ackSeq + 8], 'discarded suffix MUST delete in reverse seq order');
    assert.equal(s1b.getNode('p', 'n-later'), undefined, 'later complete block must never be promoted');

    // Attempt 2 completes recovery idempotently:
    const rep = await k1b.executor.recover('p');
    assert.deepEqual(rep, { redone: 2, discarded: 3 }, 'redoes c-ok (2), discards remaining seq 9, 8, 6 (3)');
    assert.equal(s1b.getNode('p', 'n-ok')?.title, 'ok-final');
    assert.equal(s1b.getNode('p', 'n-bridged'), undefined, 'commit interrupted by commit:null must NOT redo');
    assert.equal(s1b.getNode('p', 'n-later'), undefined, 'complete commit after incomplete commit must NOT redo');
    assert.equal(s1b.getProject('p').revision, baseRev + 1);
    assert.equal(s1b.getProject('p').counters.eventSeq, ackSeq + 3);
    // Both commit:null rows (seq 5 and seq 7) MUST still exist in physical store!
    const remainingTail = s1b.readEventsAfter('p', ackSeq + 3);
    assert.deepEqual(remainingTail.map((e) => ({ seq: e.seq, type: e.type, commit: e.commit })), [
      { seq: ackSeq + 4, type: 'legacy/keep', commit: null },
      { seq: ackSeq + 6, type: 'legacy/keep', commit: null },
    ], 'legacy commit:null rows must be preserved untouched');
    assert.deepEqual(k1b.projection.checkConsistency('p'), []);
    assert.equal(busEvents.length, 0, 'recovery must not publish duplicate bus events');
    // Re-running recover() is strictly idempotent:
    assert.deepEqual(await k1b.executor.recover('p'), { redone: 0, discarded: 0 });
    k1b.dispose();
    await s1b.close();

    // --- Sub-case 2: Non-discardable errors fail closed without destroying rows ---
    const root2 = path.join(root, 'sub2');
    const domain2 = memoryDomain();
    const cfg2 = makeKernelConfig(root2);
    const s2 = await openStore(storeContext(domain2, cfg2));
    const k2 = createKernel({ store: s2 });
    await k2.executor.bootstrapProject('p', baseProject('p'), { actor: SYSTEM, mutations: [nodeCreate('n0', 'p')] });
    await s2.close();

    const checkRefusal = async (label, injectFn, expectedCode) => {
      const subRoot = path.join(root, `refuse-${label}`);
      const dom = memoryDomain();
      const cfg = makeKernelConfig(subRoot);
      const st = await openStore(storeContext(dom, cfg));
      const kr = createKernel({ store: st });
      await kr.executor.bootstrapProject('p', baseProject('p'), { actor: SYSTEM, mutations: [nodeCreate('n0', 'p')] });
      await st.close();
      await injectFn(cfg.kernel.eventStoreRoot);
      const st2 = await openStore(storeContext(dom, cfg));
      const kr2 = createKernel({ store: st2 });
      try {
        await assert.rejects(
          () => kr2.executor.recover('p'),
          (err) => err?.code === expectedCode,
          `expected ${expectedCode} for ${label}`,
        );
        // Verify raw row was NOT silently deleted:
        const db = new DatabaseSync(path.join(cfg.kernel.eventStoreRoot, 'p.sqlite'));
        const cnt = db.prepare('SELECT COUNT(*) AS c FROM events WHERE seq = 2').get().c;
        db.close();
        assert.equal(cnt, 1, `${label}: corrupt/conflicting row must NOT be silently deleted`);
      } finally {
        kr2.dispose();
        await st2.close();
      }
    };

    await checkRefusal('parse-corrupt', (esRoot) => {
      const db = new DatabaseSync(path.join(esRoot, 'p.sqlite'));
      db.prepare('INSERT INTO events(seq, at, type, payload) VALUES(2, 100, ?, ?)').run('node/created', '{not-json');
      db.close();
    }, 'event_payload_corrupt');

    await checkRefusal('bad-commit-meta', (esRoot) => {
      const es = createEventStore({ root: esRoot });
      es.append('p', { seq: 2, projectId: 'p', at: 100, type: 'node/created', revision: 2, commit: 'not-an-object', effects: [] });
      es.close();
    }, 'recovery_corrupt');

    await checkRefusal('unknown-effect', (esRoot) => {
      const es = createEventStore({ root: esRoot });
      es.append('p', {
        seq: 2, projectId: 'p', at: 100, type: 'node/created', revision: 2,
        commit: { id: 'c-unk', index: 0, size: 1 },
        effects: [{ op: 'alien.mutate', payload: {} }],
      });
      es.close();
    }, 'recovery_unknown_effect');

    await checkRefusal('cross-project-effect', (esRoot) => {
      const es = createEventStore({ root: esRoot });
      es.append('p', {
        seq: 2, projectId: 'p', at: 100, type: 'node/created', revision: 2,
        commit: { id: 'c-xproj', index: 0, size: 1 },
        effects: [{ op: 'node.put', node: { id: 'n-x', projectId: 'FOREIGN', title: 'x', status: 'planned' } }],
      });
      es.close();
    }, 'storage_ownership_conflict');

    await checkRefusal('cross-project-event', (esRoot) => {
      const es = createEventStore({ root: esRoot });
      es.append('p', {
        seq: 2, projectId: 'FOREIGN', at: 100, type: 'node/created', revision: 2,
        commit: { id: 'c-xev', index: 0, size: 1 },
        effects: [],
      });
      es.close();
    }, 'recovery_ownership_conflict');

    // --- Sub-case 3: Partial node/run/cycle persistence, saveProject failure retry,
    //     WAL deduplication (no duplicate WAL for already-saved/already-deleted nodes),
    //     and projection reload failure retry even after tail becomes empty ---
    const root3 = path.join(root, 'sub3');
    const dom3 = memoryDomain();
    const cfg3 = makeKernelConfig(root3);
    const s3 = await openStore(storeContext(dom3, cfg3));
    const k3 = createKernel({ store: s3 });
    await k3.executor.bootstrapProject('p', baseProject('p'), {
      actor: SYSTEM,
      mutations: [nodeCreate('n-keep', 'p'), nodeCreate('n-del', 'p')],
    });
    k3.load('p');
    // Seed WAL baseline by reading latest seq:
    const walBeforeCrash = s3.walQuery({ projectId: 'p', limit: 200 }).entries.length;

    // Crash a multi-effect commit AFTER n-keep is saved & n-del is deleted & run is saved,
    // BEFORE n-new, cycle, and saveProject land!
    let failNodeSaveOnNew = true;
    let failSaveProjectOnce = true;
    let failProjectionLoadOnce = true;
    const faultStore = {
      ...s3,
      async saveNode(pid, node) {
        if (failNodeSaveOnNew && node.id === 'n-new') {
          failNodeSaveOnNew = false;
          throw new Error('simulated crash before n-new saveNode');
        }
        return s3.saveNode(pid, node);
      },
      async saveProject(project) {
        if (failSaveProjectOnce && project.revision === 2) {
          failSaveProjectOnce = false;
          throw new Error('simulated crash on saveProject during recover');
        }
        return s3.saveProject(project);
      },
    };
    const k3Fault = createKernel({ store: faultStore });
    k3Fault.load('p');
    const origProjLoad = k3Fault.projection.load;
    const origProjReloadIfLoaded = k3Fault.projection.reloadIfLoaded;
    k3Fault.projection.reloadIfLoaded = (pid) => {
      if (failProjectionLoadOnce && pid === 'p') {
        failProjectionLoadOnce = false;
        throw new Error('simulated transient projection reload error after saveProject');
      }
      return origProjReloadIfLoaded(pid);
    };
    k3Fault.projection.load = origProjLoad;

    await assert.rejects(
      () => k3Fault.executor.commit('p', {
        actor: SYSTEM,
        mutations: [
          { op: 'node.update', nodeId: 'n-keep', set: { title: 'updated-once' } },
          { op: 'node.delete', nodeId: 'n-del' },
          nodeCreate('n-new', 'p'),
          { op: 'run.put', run: { id: 'run-1', projectId: 'p', role: 'gc', status: 'completed' } },
          { op: 'cycle.put', cycle: { id: 'cyc-1', projectId: 'p', status: 'completed', trigger: 'manual' } },
        ],
      }),
      /simulated crash before n-new saveNode/,
    );
    // At this point n-keep (rev 2), n-del (deleted), run-1, and cyc-1 already landed on disk!
    assert.equal(s3.getNode('p', 'n-keep')?.title, 'updated-once');
    assert.equal(s3.getNode('p', 'n-del'), undefined);
    assert.equal(s3.getNode('p', 'n-new'), undefined);
    assert.equal(s3.getProject('p').revision, 1);

    const walCounts = (pid) => {
      const entries = s3.walQuery({ projectId: pid, limit: 500 }).entries;
      const byNode = new Map();
      for (const row of entries) {
        const key = `${row.nodeId}:${row.kind}`;
        byNode.set(key, (byNode.get(key) ?? 0) + 1);
      }
      return { total: entries.length, byNode };
    };
    const walMidCrash = walCounts('p');

    // Recover attempt 1: writes n-new, skips already-equal n-keep & already-deleted n-del,
    // then fails on saveProject!
    await assert.rejects(() => k3Fault.executor.recover('p'), /simulated crash on saveProject/);
    const walAfterSaveProjectFail = walCounts('p');
    assert.equal(
      walAfterSaveProjectFail.byNode.get('n-keep:node.updated') ?? 0,
      walMidCrash.byNode.get('n-keep:node.updated') ?? 0,
      'already-persisted same-version n-keep must NOT write a duplicate WAL entry',
    );
    assert.equal(
      walAfterSaveProjectFail.byNode.get('n-del:node.removed') ?? 0,
      walMidCrash.byNode.get('n-del:node.removed') ?? 0,
      'already-deleted n-del must NOT write a duplicate WAL entry',
    );
    assert.equal(
      (walAfterSaveProjectFail.byNode.get('n-new:node.created') ?? 0),
      1,
      'missing n-new writes exactly one WAL entry',
    );

    // Recover attempt 2: saveProject succeeds (tail is now EMPTY!), then projection reload fails!
    await assert.rejects(() => k3Fault.executor.recover('p'), /simulated transient projection reload error/);
    assert.equal(s3.getProject('p').revision, 2, 'saveProject succeeded');
    assert.deepEqual(s3.readEventsAfter('p', s3.getProject('p').counters.eventSeq), [], 'tail is now empty');
    assert.equal(k3Fault.projection.revision('p'), 1, 'projection is still stale after failed reload');

    // Retry via normal commit (even though tail is now empty!): pendingProjectionRefresh
    // MUST reload projection first before applying the new commit!
    const postReloadCommit = await k3Fault.executor.commit('p', {
      actor: HUMAN,
      expectedProjectRevision: 2,
      mutations: [nodeCreate('n-after-reload', 'p')],
    });
    assert.equal(postReloadCommit.ok, true);
    assert.equal(postReloadCommit.revision, 3);
    assert.equal(k3Fault.projection.revision('p'), 3);
    assert.equal(k3Fault.projection.getNode('p', 'n-keep')?.title, 'updated-once');
    assert.equal(k3Fault.projection.getNode('p', 'n-new')?.id, 'n-new');
    assert.equal(k3Fault.projection.getNode('p', 'n-del'), undefined);
    assert.equal(s3.getRun('p', 'run-1')?.id, 'run-1');
    assert.equal(s3.listCycles('p').some((c) => c.id === 'cyc-1'), true);
    assert.deepEqual(k3Fault.projection.checkConsistency('p'), []);
    // WAL still has zero duplicate entries for n-keep, n-del, or n-new across both retries!
    const walFinal = walCounts('p');
    assert.ok(walFinal.total >= walBeforeCrash);
    assert.equal(walFinal.byNode.get('n-keep:node.updated'), walMidCrash.byNode.get('n-keep:node.updated'));
    assert.equal(walFinal.byNode.get('n-del:node.removed'), walMidCrash.byNode.get('n-del:node.removed'));
    assert.equal(walFinal.byNode.get('n-new:node.created'), 1);

    k3Fault.dispose();
    k3.dispose();
    await s3.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1c: Loaded state single source of truth & bootstrap/delete lifecycle
// ---------------------------------------------------------------------------
test('T1c. Kernel/projection loaded state stays synced, bootstrap & delete validate actor in both permit modes, duplicate bootstrap refused, delete failure vs recreate handled cleanly', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1-t1c-'));
  try {
    const domain = memoryDomain();
    const cfg = makeKernelConfig(root);
    const store = await openStore(storeContext(domain, cfg));
    const kernel = createKernel({ store });
    try {
      // 1) Forged actorKey rejected on bootstrapProject BEFORE writing skeleton (both permit & non-permit stores).
      const forgedActor = { kind: 'human', id: 'eve', actorKey: 'ak_forged_999' };
      const badBootPermit = await kernel.executor.bootstrapProject('p-forged', baseProject('p-forged'), {
        actor: forgedActor,
        mutations: [nodeCreate('n1', 'p-forged')],
      });
      assert.equal(badBootPermit.ok, false);
      assert.equal(badBootPermit.code, 'caller_supplied_actor_key');
      assert.equal(store.getProject('p-forged'), undefined, 'forged bootstrap must write nothing');

      const noPermitStore = { ...store, withWritePermit: undefined };
      const noPermitExec = createExecutor({ store: noPermitStore });
      const badBootNoPermit = await noPermitExec.bootstrapProject('p-forged-2', baseProject('p-forged-2'), {
        actor: forgedActor,
        mutations: [nodeCreate('n1', 'p-forged-2')],
      });
      assert.equal(badBootNoPermit.ok, false);
      assert.equal(badBootNoPermit.code, 'caller_supplied_actor_key');
      assert.equal(store.getProject('p-forged-2'), undefined);

      // 2) Legitimate mutations:[] skeleton bootstrap stays compatible (event-seq-retry contract).
      const emptyBoot = await noPermitExec.bootstrapProject('p-empty', baseProject('p-empty'), {
        actor: SYSTEM,
        mutations: [],
      });
      assert.equal(emptyBoot.ok, false);
      assert.equal(emptyBoot.code, 'invalid_commit');
      assert.equal(store.getProject('p-empty')?.id, 'p-empty', 'skeleton preserved for mutations:[] compatibility');

      // 3) Normal bootstrap + duplicate bootstrap refusal (never resets existing/recovered project).
      const okBoot = await kernel.executor.bootstrapProject('p-life', baseProject('p-life'), {
        actor: HUMAN,
        mutations: [nodeCreate('n-root', 'p-life'), nodeCreate('n-child', 'p-life', { parentId: 'n-root' })],
      });
      assert.equal(okBoot.ok, true);
      const dupBoot = await kernel.executor.bootstrapProject('p-life', baseProject('p-life'), {
        actor: HUMAN,
        mutations: [nodeCreate('n-wipe', 'p-life')],
      });
      assert.equal(dupBoot.ok, false);
      assert.equal(dupBoot.code, 'already_exists');
      assert.equal(store.getProject('p-life')?.revision, 1, 'duplicate bootstrap must not reset revision');
      assert.equal(store.getNode('p-life', 'n-root')?.id, 'n-root');
      assert.equal(store.getNode('p-life', 'n-wipe'), undefined);

      // 4) Unloaded project stays unloaded across recover() and commit().
      assert.equal(kernel.isLoaded('p-life'), false);
      await kernel.executor.recover('p-life');
      assert.equal(kernel.isLoaded('p-life'), false, 'recover must not implicitly load projection');
      await kernel.executor.commit('p-life', { actor: HUMAN, mutations: [nodeCreate('n-unloaded', 'p-life')] });
      assert.equal(kernel.isLoaded('p-life'), false, 'commit must not implicitly load projection');

      // 5) Direct projection.unload(p) stays in sync with kernel.isLoaded(p) & kernel.load(p)!
      kernel.load('p-life');
      assert.equal(kernel.isLoaded('p-life'), true);
      kernel.projection.unload('p-life');
      assert.equal(kernel.isLoaded('p-life'), false, 'kernel.isLoaded must reflect direct projection.unload');
      const reloadedRev = kernel.load('p-life');
      assert.equal(reloadedRev, 2);
      assert.equal(kernel.isLoaded('p-life'), true);
      assert.deepEqual(kernel.projection.children('p-life', 'n-root').map((n) => n.id), ['n-child']);
      assert.equal(kernel.projection.listByStatus('p-life', 'planned').length, 3);

      // 6) Forged actorKey rejected on deleteProject BEFORE deleting (both permit & non-permit!).
      const badDel1 = await kernel.executor.deleteProject('p-life', { actor: forgedActor });
      assert.equal(badDel1.ok, false);
      assert.equal(badDel1.code, 'caller_supplied_actor_key');
      assert.equal(store.getProject('p-life')?.id, 'p-life', 'forged delete must not delete project');
      const badDel2 = await noPermitExec.deleteProject('p-life', { actor: forgedActor });
      assert.equal(badDel2.ok, false);
      assert.equal(badDel2.code, 'caller_supplied_actor_key');
      assert.equal(store.getProject('p-life')?.id, 'p-life');

      // 7) Failed deleteProject does NOT wipe idempotency/projection cache AND revokes recovered flag!
      const idempRes = await kernel.executor.commit('p-life', {
        actor: HUMAN,
        idempotencyKey: 'k-life',
        mutations: [nodeCreate('n-idemp', 'p-life')],
      });
      assert.equal(idempRes.ok, true);
      let failDeleteOnce = true;
      let tailScansAfterFailDel = 0;
      const origReadAfter = store.readEventsAfter;
      const failDelStore = {
        ...store,
        async deleteProject(pid) {
          if (failDeleteOnce) {
            failDeleteOnce = false;
            throw new Error('simulated deleteProject failure');
          }
          return store.deleteProject(pid);
        },
        readEventsAfter(pid, ack) {
          tailScansAfterFailDel += 1;
          return origReadAfter(pid, ack);
        },
      };
      const kDel = createKernel({ store: failDelStore });
      kDel.load('p-life');
      await kDel.executor.recover('p-life');
      tailScansAfterFailDel = 0;
      await assert.rejects(() => kDel.executor.deleteProject('p-life', { actor: SYSTEM }), /simulated deleteProject failure/);
      assert.equal(kDel.isLoaded('p-life'), true, 'failed delete must not unload surviving projection');
      // Next commit MUST re-check recovery because failed delete revoked recovered flag!
      const replayAfterFailDel = await kDel.executor.commit('p-life', {
        actor: HUMAN,
        idempotencyKey: 'k-life',
        mutations: [nodeCreate('n-idemp', 'p-life')],
      });
      assert.equal(tailScansAfterFailDel, 1, 'failed deleteProject must revoke recovered marker');
      assert.equal(replayAfterFailDel.replayed, true, 'surviving project retains idempotency until delete succeeds');

      // 8) Successful deleteProject clears projection & caches; recreating same projectId starts fresh!
      const deleted = await kDel.executor.deleteProject('p-life', { actor: SYSTEM });
      assert.equal(deleted.ok, true);
      assert.equal(kDel.isLoaded('p-life'), false);
      assert.equal(store.getProject('p-life'), undefined);

      const reboot = await kDel.executor.bootstrapProject('p-life', baseProject('p-life'), {
        actor: HUMAN,
        idempotencyKey: 'k-life',
        mutations: [nodeCreate('n-reborn', 'p-life')],
      });
      assert.equal(reboot.ok, true);
      assert.equal(reboot.replayed, undefined, 'recreated project must NOT replay deleted project idempotency');
      assert.equal(reboot.revision, 1);
      assert.equal(store.getNode('p-life', 'n-reborn')?.id, 'n-reborn');
      assert.equal(store.getNode('p-life', 'n-idemp'), undefined);
      kDel.dispose();
    } finally {
      kernel.dispose();
      await store.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1d: Durable cold-restart idempotency (501-event commit, >500 subsequent
//      events, zero legacy reads, no raw key leak, effect-only nodeIds,
//      caller mutation isolation, cross-project & crash recovery semantics)
// ---------------------------------------------------------------------------
test('T1d. Durable SQLite idempotency survives 501-event commit + >500 later events + cold restart with zero legacy reads, zero key leak, mutation isolation, and crash semantics', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1-t1d-'));
  try {
    const domain = memoryDomain();
    const cfg = makeKernelConfig(root);

    // Seed 3 legacy files so any accidental legacy scan is caught immediately!
    for (let s = 1; s <= 3; s += 1) writeLegacyFile(cfg.kernel.legacyEventsDir, 'pA', s);

    const s1 = await openStore(storeContext(domain, cfg));
    await s1.saveProject(baseProject('pA', { revision: 1, counters: { eventSeq: 3, nextNodeSeq: 1, nodes: 0, cycles: 0 } }));
    await s1.saveProject(baseProject('pB', { revision: 0, counters: { eventSeq: 0, nextNodeSeq: 1, nodes: 0, cycles: 0 } }));
    const k1 = createKernel({ store: s1 });
    k1.load('pA');
    k1.load('pB');

    // Single commit with 503 mutations:
    // - node.create n-real-1
    // - 500 event.record entries carrying nodeId:'n-event-only' (NOT node effects!)
    // - node.update n-real-1 (duplicate target -> must deduplicate!)
    // - node.create n-real-2
    const SECRET_KEY = 'secret-idemp-token-501';
    const bigMutations = [
      nodeCreate('n-real-1', 'pA'),
      ...Array.from({ length: 500 }, (_, i) => ({
        op: 'event.record',
        type: 'audit/ping',
        nodeId: `n-event-only-${i}`,
        data: { i },
      })),
      { op: 'node.update', nodeId: 'n-real-1', set: { title: 'updated-real-1' } },
      nodeCreate('n-real-2', 'pA'),
    ];
    const bigCommit = await k1.executor.commit('pA', {
      actor: HUMAN,
      idempotencyKey: SECRET_KEY,
      mutations: bigMutations,
    });
    assert.equal(bigCommit.ok, true);
    assert.equal(bigCommit.events.length, 503);
    assert.deepEqual(bigCommit.nodeIds, ['n-real-1', 'n-real-2'], 'nodeIds must derive from actual node effects in order, deduplicated, excluding event.record nodeId');

    // Verify raw idempotencyKey NEVER leaks into public event surfaces or events.payload!
    const serializedPublic = JSON.stringify([
      s1.pageEvents('pA', { after: 3, limit: 100 }).events,
      s1.recentEvents('pA', 10),
      s1.queryEvents('pA', { includeLegacy: false, limit: 100 }),
    ]);
    assert.equal(serializedPublic.includes(SECRET_KEY), false, 'raw idempotencyKey must NEVER leak into public events');

    // Mutate caller's returned object aggressively to verify cache isolation!
    bigCommit.nodeIds.push('POLLUTED');
    bigCommit.events[0].data.polluted = true;
    const memReplay = await k1.executor.commit('pA', {
      actor: HUMAN,
      idempotencyKey: SECRET_KEY,
      mutations: bigMutations,
    });
    assert.equal(memReplay.replayed, true);
    assert.deepEqual(memReplay.nodeIds, ['n-real-1', 'n-real-2'], 'caller mutation must not pollute in-memory replay');
    assert.equal(memReplay.events[0].data.polluted, undefined);
    // Mutate memReplay too before cold restart:
    memReplay.nodeIds.push('POLLUTED-2');

    // Write 520 subsequent events to push SECRET_KEY > 500 events back from head!
    const followUps = Array.from({ length: 520 }, (_, i) => ({
      op: 'event.record',
      type: 'audit/after',
      data: { i },
    }));
    const afterBig = await k1.executor.commit('pA', { actor: SYSTEM, mutations: followUps });
    assert.equal(afterBig.ok, true);

    // Same key in different project pB must NOT collide with pA!
    const pBCommit = await k1.executor.commit('pB', {
      actor: HUMAN,
      idempotencyKey: SECRET_KEY,
      mutations: [nodeCreate('n-b1', 'pB')],
    });
    assert.equal(pBCommit.ok, true);
    assert.equal(pBCommit.replayed, undefined);
    assert.deepEqual(pBCommit.nodeIds, ['n-b1']);

    // Complete-commit crash (5a landed, 5c failed) + Incomplete-commit crash (1 of 2 landed) on pB:
    let failPBCrash = true;
    const crashPBStore = {
      ...s1,
      async saveProject(proj) {
        if (failPBCrash && proj.id === 'pB') {
          failPBCrash = false;
          throw new Error('crash before saveProject on pB complete commit');
        }
        return s1.saveProject(proj);
      },
    };
    const kPB = createKernel({ store: crashPBStore });
    await assert.rejects(
      () => kPB.executor.commit('pB', {
        actor: HUMAN,
        idempotencyKey: 'k-complete-crash',
        mutations: [nodeCreate('n-pb-complete', 'pB')],
      }),
      /crash before saveProject/,
    );
    // Before recovery, unconfirmed complete block must NOT replay via findIdempotency!
    assert.equal(s1.findIdempotency('pB', 'k-complete-crash'), null, 'unconfirmed complete commit must not replay before watermark advances');

    kPB.dispose();
    k1.dispose();
    await s1.close();

    // --- Cold restart on same domain & disk root ---
    const s2 = await openStore(storeContext(domain, cfg));
    let findIdempCalls = 0;
    const origFindIdemp = s2.findIdempotency;
    const spiedS2 = {
      ...s2,
      findIdempotency(pid, key) {
        findIdempCalls += 1;
        return origFindIdemp(pid, key);
      },
    };
    const k2 = createKernel({ store: spiedS2 });
    k2.load('pA');
    k2.load('pB');
    try {
      // 1) Commit WITHOUT idempotencyKey does NOT look up history or read legacy files!
      const { result: noKeyRes, reads: noKeyLegacyReads } = await withLegacyReadCounter(cfg.kernel.legacyEventsDir, () => (
        k2.executor.commit('pA', { actor: HUMAN, mutations: [nodeCreate('n-nokey', 'pA')] })
      ));
      assert.equal(noKeyRes.ok, true);
      assert.equal(findIdempCalls, 0, 'commit without idempotencyKey must not call findIdempotency');
      assert.deepEqual(noKeyLegacyReads, [], 'must read zero legacy files');

      // 2) Cold-restart replay of 503-event commit pushed >500 events back: hits SQLite PK directly with ZERO legacy reads!
      const { result: coldReplay, reads: coldLegacyReads } = await withLegacyReadCounter(cfg.kernel.legacyEventsDir, () => (
        k2.executor.commit('pA', { actor: HUMAN, idempotencyKey: SECRET_KEY, mutations: bigMutations })
      ));
      assert.deepEqual(coldLegacyReads, [], 'cold-restart idempotency lookup must read zero legacy files');
      assert.equal(coldReplay.ok, true);
      assert.equal(coldReplay.replayed, true);
      assert.equal(coldReplay.commitId, bigCommit.commitId);
      assert.equal(coldReplay.revision, bigCommit.revision);
      assert.equal(coldReplay.events.length, 503);
      assert.deepEqual(coldReplay.nodeIds, ['n-real-1', 'n-real-2']);
      assert.equal(findIdempCalls, 1);

      // Mutate coldReplay and verify next replay is unpolluted:
      coldReplay.nodeIds.push('POLLUTED-COLD');
      const coldReplay2 = await k2.executor.commit('pA', { actor: HUMAN, idempotencyKey: SECRET_KEY, mutations: bigMutations });
      assert.deepEqual(coldReplay2.nodeIds, ['n-real-1', 'n-real-2']);

      // 3) Complete-crash commit on pB: cold-restart retry with same key triggers lazy
      //    recovery (redoing n-pb-complete) and then replays original commit!
      const completeCrashRetry = await k2.executor.commit('pB', {
        actor: HUMAN,
        idempotencyKey: 'k-complete-crash',
        mutations: [nodeCreate('n-pb-complete', 'pB')],
      });
      assert.equal(completeCrashRetry.ok, true);
      assert.equal(completeCrashRetry.replayed, true);
      assert.deepEqual(completeCrashRetry.nodeIds, ['n-pb-complete']);
      assert.equal(s2.getNode('pB', 'n-pb-complete')?.id, 'n-pb-complete');

      // 4) Incomplete-crash commit (1 of 2 events) on pB: crash mid-5a, then retry with
      //    same key -> recovery discards event #1 & invalidates idempotency_keys -> retry succeeds fresh!
      let appendsPB = 0;
      const incStore = {
        ...s2,
        async appendEvent(proj, type, payload, opts) {
          appendsPB += 1;
          if (appendsPB === 2) throw new Error('crash on 2nd event of incomplete commit');
          return s2.appendEvent(proj, type, payload, opts);
        },
      };
      const kInc = createKernel({ store: incStore });
      await assert.rejects(
        () => kInc.executor.commit('pB', {
          actor: HUMAN,
          idempotencyKey: 'k-incomplete-crash',
          mutations: [nodeCreate('n-inc-1', 'pB'), nodeCreate('n-inc-2', 'pB')],
        }),
        /crash on 2nd event/,
      );
      kInc.dispose();
      // Fresh kernel instance (simulating cold restart after incomplete crash):
      const kIncRetry = createKernel({ store: s2 });
      kIncRetry.load('pB');
      const freshAfterInc = await kIncRetry.executor.commit('pB', {
        actor: HUMAN,
        idempotencyKey: 'k-incomplete-crash',
        mutations: [nodeCreate('n-inc-1', 'pB'), nodeCreate('n-inc-2', 'pB')],
      });
      assert.equal(freshAfterInc.ok, true);
      assert.equal(freshAfterInc.replayed, undefined, 'discarded incomplete commit must NOT replay; retry must execute fresh');
      assert.deepEqual(freshAfterInc.nodeIds, ['n-inc-1', 'n-inc-2']);
      assert.equal(s2.getNode('pB', 'n-inc-1')?.id, 'n-inc-1');
      assert.equal(s2.getNode('pB', 'n-inc-2')?.id, 'n-inc-2');
      kIncRetry.dispose();
    } finally {
      k2.dispose();
      await s2.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1e: Dispatch envelope replay & ownership protection across cold restart
// ---------------------------------------------------------------------------
test('T1e. Dispatch envelope distinguishes legitimate new-lease decisions from same-decision replays, never double-launches, never touches live owners, and never leaks new leases', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1-t1e-'));
  try {
    const domain = memoryDomain();
    const cfg = makeKernelConfig(root);

    const makeFakeBroker = () => {
      let seq = 0;
      const liveLeases = new Map();
      const released = [];
      return {
        id: 'local-pool',
        liveLeases,
        released,
        issue(projectId, nodeId, requestId, forcedLeaseId = null) {
          seq += 1;
          const leaseId = forcedLeaseId ?? `lease-${seq}`;
          const lease = { leaseId, broker: 'local-pool', requestId, resources: { gpu: 1 }, grantedAt: 1000, hardEndAt: null };
          liveLeases.set(leaseId, { projectId, nodeId, lease });
          return lease;
        },
        async acquire(req) {
          return { status: 'granted', lease: this.issue(req.projectId, req.nodeId, req.requestId) };
        },
        async verify(lease, { projectId, nodeId }) {
          const rec = liveLeases.get(lease?.leaseId);
          return Boolean(rec && rec.projectId === projectId && rec.nodeId === nodeId);
        },
        async release(leaseId) {
          released.push(leaseId);
          liveLeases.delete(leaseId);
          return { released: true };
        },
      };
    };

    // Boot store + kernel + node n1 (planned, attempts: [] -> requestId 'p:n1:0').
    const s1 = await openStore(storeContext(domain, cfg));
    const k1 = createKernel({ store: s1 });
    await k1.executor.bootstrapProject('p', baseProject('p'), {
      actor: SYSTEM,
      mutations: [nodeCreate('n1', 'p', { needs: { gpu: 1 } })],
    });
    k1.load('p');

    const broker = makeFakeBroker();
    const brokers = new Map([['local-pool', broker]]);
    const launches = [];
    let failFirstLaunch = true;
    const launcher = {
      async start(projectId, nodeId, opts) {
        launches.push({ projectId, nodeId, decisionId: opts.decisionId, leaseId: opts.lease.leaseId });
        if (failFirstLaunch) {
          failFirstLaunch = false;
          throw new Error('simulated transient launch error before attempt increment');
        }
        return { startOutcome: { status: 'started' } };
      },
    };

    const env1 = createDispatchEnvelope({
      projectId: 'p',
      executor: k1.executor,
      projection: k1.projection,
      brokers,
      launcher,
      clock: () => 10_000,
    });

    // 1) Round 1 via real dispatchRound: acquires lease-1, commits claim with start:p:n1:0,
    //    launch throws -> envelope releases lease-1 and clears claim (attempts still 0!).
    const r1 = await dispatchRound({
      projectId: 'p',
      candidates: [k1.projection.getNode('p', 'n1')],
      requestFor: defaultRequestFor,
      brokerFor: () => broker,
      submit: (decision) => env1.submit(DISPATCHER, decision),
    });
    assert.equal(r1.started, 0);
    assert.equal(launches.length, 1);
    assert.equal(launches[0].leaseId, 'lease-1');
    assert.ok(broker.released.includes('lease-1'));
    assert.equal(k1.projection.getNode('p', 'n1')?.claim, undefined, 'claim cleared after launch failure');
    assert.equal(k1.projection.getNode('p', 'n1')?.status, 'planned');

    // Close and cold-restart store + kernel + brand-new envelope (empty usedLeases)!
    k1.dispose();
    await s1.close();

    const s2 = await openStore(storeContext(domain, cfg));
    const k2 = createKernel({ store: s2 });
    k2.load('p');
    try {
      const env2 = createDispatchEnvelope({
        projectId: 'p',
        executor: k2.executor,
        projection: k2.projection,
        brokers,
        launcher,
        clock: () => 1_000_000, // past backoff hold
      });

      // 2) Cold-restart duplicate of OLD decision (same idempotencyKey 'start:p:n1:0' AND same 'lease-1'):
      //    Must NOT launch again and must NOT release 'lease-1' (already belongs to replayed decision)!
      const reissuedOldLease = broker.issue('p', 'n1', 'p:n1:0', 'lease-1');
      const releasedBeforeDup = broker.released.length;
      const dupOld = await env2.submit(DISPATCHER, {
        kind: 'start',
        nodeId: 'n1',
        lease: reissuedOldLease,
        basis: k2.projection.getNode('p', 'n1').rev,
        reason: 'duplicate old decision replay',
        idempotencyKey: 'start:p:n1:0',
      });
      assert.equal(dupOld.ok, false);
      assert.equal(dupOld.code, 'idempotency_replayed');
      assert.equal(dupOld.replayed, true);
      assert.equal(launches.length, 1, 'same-decision replay after restart must NEVER launch a second time');
      assert.equal(broker.released.length, releasedBeforeDup, 'same-decision replay must not release the original lease');
      broker.liveLeases.delete('lease-1'); // clean up fake broker test entry

      // 3) Cold-restart LEGITIMATE retry with old claim already cleared + fresh NEW lease-2
      //    (same requestId 'p:n1:0' -> same idempotencyKey 'start:p:n1:0'!):
      //    Must acquire a REAL new claim with (dec-2, lease-2) and launch ONCE with lease-2!
      const r2 = await dispatchRound({
        projectId: 'p',
        candidates: [k2.projection.getNode('p', 'n1')],
        requestFor: defaultRequestFor,
        brokerFor: () => broker,
        submit: (decision) => env2.submit(DISPATCHER, decision),
      });
      assert.equal(r2.started, 1);
      assert.equal(launches.length, 2);
      const liveOwned = k2.projection.getNode('p', 'n1');
      assert.equal(liveOwned?.claim?.leaseId, launches[1].leaseId);
      assert.equal(liveOwned?.claim?.decisionId, launches[1].decisionId);
      assert.notEqual(launches[1].leaseId, 'lease-1');

      // 4) Competing decision with NEW lease-3 while lease-2 is STILL live owner:
      //    Must reject, release ONLY unused lease-3, NEVER launch, and keep lease-2 intact!
      const competingLease = broker.issue('p', 'n1', 'p:n1:0', 'lease-competing');
      const compRes = await env2.submit(DISPATCHER, {
        kind: 'start',
        nodeId: 'n1',
        lease: competingLease,
        basis: liveOwned.rev,
        reason: 'competing start',
        idempotencyKey: 'start:p:n1:0',
      });
      assert.equal(compRes.ok, false);
      assert.equal(launches.length, 2, 'competing start must not launch');
      assert.ok(broker.released.includes('lease-competing'), 'competing unused lease must be released');
      assert.equal(broker.liveLeases.has('lease-competing'), false, 'no leaked competing lease');
      assert.equal(broker.liveLeases.has(launches[1].leaseId), true, 'current owner lease must NOT be released');
      assert.equal(k2.projection.getNode('p', 'n1')?.claim?.leaseId, launches[1].leaseId, 'current owner claim must remain intact');

      // 5) Defensive envelope guard: even if an executor forces `replayed: true` on a
      //    DIFFERENT leaseId without updating node.claim, envelope refuses launch,
      //    releases ONLY the unused new lease, and leaves current owner untouched!
      await k2.executor.commit('p', {
        actor: SYSTEM,
        mutations: [{ op: 'node.releaseClaim', nodeId: 'n1', decisionId: liveOwned.claim.decisionId, reason: 'reset' }],
      });
      const forcedLease = broker.issue('p', 'n1', 'p:n1:0', 'lease-forced-new');
      const replayingExecutor = {
        async commit() {
          return {
            ok: true,
            replayed: true,
            commitId: 'cmt-old',
            revision: 1,
            events: [{
              effects: [{ op: 'node.merge', nodeId: 'n1', set: { claim: { decisionId: 'dec-ancient', leaseId: 'lease-ancient' } } }],
            }],
            nodeIds: ['n1'],
          };
        },
      };
      const envDef = createDispatchEnvelope({
        projectId: 'p',
        executor: replayingExecutor,
        projection: k2.projection,
        brokers,
        launcher,
        clock: () => 2_000_000,
      });
      const defRes = await envDef.submit(DISPATCHER, {
        kind: 'start',
        nodeId: 'n1',
        lease: forcedLease,
        basis: k2.projection.getNode('p', 'n1').rev,
        reason: 'forced replay mismatch',
        idempotencyKey: 'start:p:n1:0',
      });
      assert.equal(defRes.ok, false);
      assert.equal(defRes.code, 'idempotency_replayed');
      assert.equal(launches.length, 2, 'forced replay mismatch must NEVER call launcher.start');
      assert.ok(broker.released.includes('lease-forced-new'), 'unused new lease must be released on replay mismatch');
      assert.equal(broker.liveLeases.has('lease-forced-new'), false);
    } finally {
      k2.dispose();
      await s2.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1f: ensureRecoveredLocked + runtime.hostChange recovery boundary
// ---------------------------------------------------------------------------
test('T1f. ensureRecoveredLocked requires project lock, preserves stale explicit expectedRevision rejection, blocks hostChange on recovery failure, does zero hot-path scans, and avoids duplicate events/WAL on completion', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1-t1f-'));
  try {
    const domain = memoryDomain();
    const cfg = makeKernelConfig(root);
    const store = await openStore(storeContext(domain, cfg));
    const kernel = createKernel({ store });
    const boot = await kernel.executor.bootstrapProject('p', baseProject('p', {
      repo: { path: root },
    }), {
      actor: SYSTEM,
      mutations: [
        nodeCreate('n-run', 'p', {
          kind: 'experiment',
          execution: { profile: 'dsh', driver: 'dsh' },
          git: { worktreePath: path.join(root, 'wt-run'), branch: 'exp/run', baseCommit: 'base' },
          needs: { gpu: 2 },
          timeboxMs: 60_000,
          timestamps: { createdAt: 1 },
        }),
        nodeCreate('n-cancel', 'p', {
          kind: 'experiment',
          execution: { profile: 'dsh', driver: 'dsh' },
          git: { worktreePath: path.join(root, 'wt-cancel'), branch: 'exp/cancel', baseCommit: 'base' },
          needs: { gpu: 1 },
          timeboxMs: 60_000,
          timestamps: { createdAt: 2 },
        }),
      ],
    });
    assert.equal(boot.ok, true, JSON.stringify(boot));
    kernel.load('p');
    store.setStrictWrites('throw');

    // 1) Precondition check: calling ensureRecoveredLocked WITHOUT holding project lock throws lock_required!
    await assert.rejects(
      () => kernel.executor.ensureRecoveredLocked('p'),
      (err) => err?.code === 'lock_required',
      'ensureRecoveredLocked must require holding the project lock',
    );

    // Wire real HostBudget + HostAdmission + createRuntime with spies on readEventsAfter & saveProject.
    let tailScans = 0;
    let failTailOnce = false;
    let sawShrinkNodeSave = false;
    let failSaveProjectOnce = false;
    const origReadAfter = store.readEventsAfter.bind(store);
    const origSaveNode = store.saveNode.bind(store);
    const origSaveProject = store.saveProject.bind(store);
    store.readEventsAfter = (pid, ack) => {
      tailScans += 1;
      if (failTailOnce) {
        failTailOnce = false;
        throw new Error('simulated tail read failure blocking hostChange');
      }
      return origReadAfter(pid, ack);
    };
    store.saveNode = async (pid, node) => {
      const res = await origSaveNode(pid, node);
      if (pid === 'p' && node?.id === 'n-run' && Number(node?.needs?.gpu) === 1) sawShrinkNodeSave = true;
      return res;
    };
    store.saveProject = async (proj) => {
      if (sawShrinkNodeSave && failSaveProjectOnce && proj?.id === 'p') {
        failSaveProjectOnce = false;
        throw new Error('simulated saveProject failure during shrink');
      }
      return origSaveProject(proj);
    };

    const readNode = (pid, nid) => {
      const row = store.getNode(pid, nid);
      return row ? structuredClone(row) : null;
    };
    const writer = createHostBudgetWriter({ store, kernel });
    const budget = createHostBudget({
      readProject: (pid) => store.getProject(pid),
      readNodes: (pid) => store.listNodes(pid),
      readNode,
      commitReservation: writer,
    });
    const limits = () => ({
      maxRunningNodes: store.getProject('p')?.config?.maxRunningNodes ?? 2,
      resourcePools: store.getProject('p')?.config?.resourcePools ?? { gpu: 2 },
    });
    const localRaw = createLocalPoolBroker({ limits });
    const brokers = new Map([
      [localRaw.id, createBudgetBroker({ raw: localRaw, budget, readNode })],
    ]);
    let runtimeRef = null;
    const hostAdmission = createHostAdmission({
      store,
      kernel,
      budget,
      brokersFor: async () => brokers,
      start: (pid, nid, opts) => runtimeRef.start(pid, nid, opts),
    });

    const activations = new Map();
    const ctx = {
      agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'm1' }) },
      llm: {},
      get: () => null,
      agents: { get: () => undefined, async create() { return { agent: { id: 'anchor' }, async dispose() {} }; } },
      agentPresets: { async mount() {} },
      subagents: {
        async startActivation(spec) {
          let resolve;
          const result = new Promise((r) => { resolve = r; });
          activations.set(spec.childId, { resolve });
          return { result, async dispose() {} };
        },
      },
      sessionQuery: { async readSurface() { return { events: [] }; } },
    };
    const git = {
      async ensureWorktree(_p, n) { return { worktreePath: n.git.worktreePath, reused: true }; },
      async branchOf() { return 'exp/run'; },
      async commitWorktree() { return { committed: true, head: 'deadbeef' }; },
      async untrackedFiles() { return []; },
    };
    const runtime = createRuntime({ ctx, store, kernel, git, hostAdmission, onTerminated: () => {} });
    runtimeRef = runtime;
    const busEvents = [];
    const unsub = kernel.bus.subscribe({ projectId: 'p' }, (ev) => busEvents.push(ev), 't1f-audit');
    try {
      const started = await runtime.start('p', 'n-run');
      assert.equal(started.startOutcome.status, 'started');
      // Seed WAL baseline:
      store.walQuery({ projectId: 'p', limit: 200 });

      // 2) Hot-path check: while already recovered, hostChange (e.g. planned cancel or activity)
      //    must do ZERO tail scans!
      const scansBeforeHot = tailScans;
      await runtime.onSessionEvent({ id: started.node.sessionId }, { type: 'assistant/message', data: { turnId: 't1' } });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(tailScans, scansBeforeHot, 'hot-path hostChange must do zero tail scans');

      // 3) Induce shrink saveNode success + saveProject failure -> project.revision lags behind redo tail!
      const preRecoveryRev = store.getProject('p').revision;
      sawShrinkNodeSave = false;
      failSaveProjectOnce = true;
      await assert.rejects(() => runtime.shrinkNeeds('p', 'n-run', { gpu: 1 }), /simulated saveProject failure during shrink/);
      assert.equal(store.getProject('p').revision, preRecoveryRev, 'project.revision still unacked after saveProject failure');
      assert.deepEqual(store.getNode('p', 'n-run')?.needs, { gpu: 1 });

      const walBeforeRecovery = store.walQuery({ projectId: 'p', limit: 500 }).entries
        .filter((e) => e.nodeId === 'n-run' && e.kind === 'node.updated').length;

      // 4) Recovery failure blocks hostChange (must propagate error, must not mutate n-cancel)!
      failTailOnce = true;
      await assert.rejects(
        () => runtime.cancel('p', 'n-cancel', { expectedRevision: preRecoveryRev }),
        /simulated tail read failure blocking hostChange/,
      );
      assert.equal(store.getNode('p', 'n-cancel')?.status, 'planned', 'failed recovery must block hostChange mutation');

      // 5) Explicit stale expectedRevision on hostChange (planned cancel) STILL rejects with
      //    stale_basis AFTER ensureRecoveredLocked advances project.revision!
      await assert.rejects(
        () => runtime.cancel('p', 'n-cancel', { expectedRevision: preRecoveryRev }),
        (err) => err?.code === 'stale_basis',
        'explicit stale expectedRevision must still be rejected after recovery advances revision',
      );
      assert.equal(store.getProject('p').revision, preRecoveryRev + 1, 'recovery advanced project revision');
      assert.equal(store.getNode('p', 'n-cancel')?.status, 'planned', 'stale cancel must not mutate node');
      // Recovery did NOT emit a duplicate WAL entry for already-persisted shrunk n-run or duplicate node/needs_shrunk!
      const walAfterRecovery = store.walQuery({ projectId: 'p', limit: 500 }).entries
        .filter((e) => e.nodeId === 'n-run' && e.kind === 'node.updated').length;
      assert.equal(walAfterRecovery, walBeforeRecovery, 'recovery must not emit duplicate WAL entries for already-saved n-run');
      const shrinkEvents = store.listEvents('p').filter((e) => e.type === 'node/needs_shrunk');
      assert.equal(shrinkEvents.length, 1, 'exactly one node/needs_shrunk event in durable history');
      assert.equal(busEvents.filter((e) => e.type === 'node/needs_shrunk').length, 0, 'recovery must not publish duplicate bus events');

      // 6) Complete worker cleanly after recovery: zero extra tail scans, completed status, quota=0!
      const scansBeforeComplete = tailScans;
      activations.get(started.node.sessionId).resolve({
        stopReason: 'completed',
        structured: { summary: 'clean finish after shrink recovery', changes: [], metrics: [], reproduce: [], success: true, blockers: [], next: [], risks: [] },
        output: [{ type: 'text', text: 'clean finish after shrink recovery' }],
      });
      for (let i = 0; i < 100 && store.getNode('p', 'n-run')?.status === 'running'; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(store.getNode('p', 'n-run')?.status, 'completed');
      assert.equal(store.getNode('p', 'n-run')?.report?.summary, 'clean finish after shrink recovery');
      assert.equal(tailScans, scansBeforeComplete, 'completion on recovered project does zero extra tail scans');
      assert.equal(budget.snapshot('p').slotsUsed, 0);
      assert.equal(budget.snapshot('p').quotaUsed.gpu ?? 0, 0);
      assert.deepEqual(kernel.projection.checkConsistency('p'), []);
    } finally {
      unsub();
      await runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T2: Context payload & snapshot correctness
// ---------------------------------------------------------------------------
test('T2. Context dagDepth (12,000 both orders, multi-parent, cycles, missing parent), failure.js error semantics, currentAttempt/completedAt/now=0/startedAt=0, multibyte enforceByteBudget, and per-machine deduplicated leases', () => {
  // 1) 12,000-node chain in BOTH parent-first and child-first orders -> exact depth 11,999, no RangeError!
  const parentFirst = Array.from({ length: 12_000 }, (_, i) => ({
    id: `c-${i}`,
    parentIds: i === 0 ? [] : [`c-${i - 1}`],
  }));
  const childFirst = [...parentFirst].reverse();
  const pfRes = dagDepth(parentFirst);
  const cfRes = dagDepth(childFirst);
  assert.equal(pfRes.maxDepth, 11_999);
  assert.equal(pfRes.depth.get('c-0'), 0);
  assert.equal(pfRes.depth.get('c-11999'), 11_999);
  assert.equal(cfRes.maxDepth, 11_999);
  assert.equal(cfRes.depth.get('c-0'), 0);
  assert.equal(cfRes.depth.get('c-11999'), 11_999);

  // Multi-parent diamond, 2-cycle, self-loop, and missing parent:
  const mixed = [
    { id: 'r', parentIds: [] },
    { id: 'a', parentIds: ['r'] },
    { id: 'b', parentIds: ['r'] },
    { id: 'c', parentIds: ['b'] },
    { id: 'join', parentIds: ['a', 'c', 'missing-parent'] },
    { id: 'cyc1', parentIds: ['cyc2'] },
    { id: 'cyc2', parentIds: ['cyc1'] },
    { id: 'self', parentIds: ['self'] },
    { id: 'orphan', parentIds: ['ghost'] },
  ];
  const mixRes = dagDepth(mixed);
  assert.equal(mixRes.depth.get('join'), 3);
  assert.equal(mixRes.depth.get('orphan'), 0);
  assert.ok(Number.isFinite(mixRes.depth.get('cyc1')) && mixRes.depth.get('cyc1') >= 1);
  assert.ok(Number.isFinite(mixRes.depth.get('self')) && mixRes.depth.get('self') === 1);

  // 2) failure.js error extraction, currentAttempt, completedAt sort, whitespace brief fallback, now=0 & startedAt=0:
  const proj = {
    id: 'p-ctx',
    name: 'CtxProj',
    brief: 'Top-level project brief fallback',
    mode: 'auto',
    revision: 7,
    config: {
      brief: '   \t\n  ', // whitespace-only config.brief must fall back to project.brief
      maxRunningNodes: 2,
      resourcePools: { gpu: 2 },
      auto: { startedAt: 0 },
    },
    timestamps: { startedAt: 0 },
  };
  assert.equal(projectBrief(proj), 'Top-level project brief fallback');

  const nodes = [
    {
      id: 'n-run-zero',
      title: 'running at epoch 0',
      status: 'running',
      currentAttempt: 3,
      needs: { gpu: 1 },
      resourcesHeld: { gpu: 1 },
      timestamps: { startedAt: 0, lastActivityAt: 0 },
    },
    {
      id: 'n-fail-older',
      title: 'failed with object error',
      status: 'failed',
      currentAttempt: 2,
      error: { code: 'oom', message: 'CUDA out of memory on rank 0' },
      timestamps: { completedAt: 100 },
    },
    {
      id: 'n-fail-newer',
      title: 'failed with empty placeholder + attempt error',
      status: 'failed',
      attempts: [
        { index: 1, status: 'failed', error: 'stale attempt 1 error' },
        { index: 2, status: 'failed', error: { code: 'timeout', message: 'newest attempt 2 timed out' } },
      ],
      error: { message: '', code: '' },
      timestamps: { completedAt: 500 },
    },
    {
      id: 'n-proposed',
      title: 'proposal at t=0',
      status: 'proposed',
      parentId: 'n-run-zero',
      prompt: 'try bf16',
      timestamps: { createdAt: 0 },
    },
  ];

  // Validate with now = 0 (must NOT replace 0 with Date.now()!):
  const payloadAtZero = buildContextPayload({ project: proj, nodes, now: 0 });
  assert.equal(payloadAtZero.project.brief, 'Top-level project brief fallback');
  assert.equal(payloadAtZero.budget.elapsedMs, 0);
  assert.equal(payloadAtZero.running[0].elapsedMs, 0);
  assert.equal(payloadAtZero.running[0].lastActivityMs, 0);
  assert.equal(payloadAtZero.running[0].attempt, 3);
  assert.deepEqual(payloadAtZero.recentFailures.map((r) => r.id), ['n-fail-newer', 'n-fail-older'], 'sorted newest-first by timestamps.completedAt');
  assert.equal(payloadAtZero.recentFailures[0].error, 'timeout: newest attempt 2 timed out');
  assert.equal(payloadAtZero.recentFailures[0].attempts, 2);
  assert.equal(payloadAtZero.recentFailures[0].finishedAt, 500);
  assert.equal(payloadAtZero.recentFailures[1].error, 'oom: CUDA out of memory on rank 0');
  assert.equal(payloadAtZero.recentFailures[1].attempts, 2);
  assert.equal(payloadAtZero.recentFailures[1].finishedAt, 100);

  // Validate with now = 5000 and startedAt = 0:
  const payloadAt5s = buildContextPayload({ project: proj, nodes, now: 5_000 });
  assert.equal(payloadAt5s.budget.elapsedMs, 5_000);
  assert.equal(payloadAt5s.running[0].elapsedMs, 5_000);
  assert.equal(payloadAt5s.running[0].lastActivityMs, 5_000);

  // 3) enforceByteBudget on missing-fields payload + multibyte Chinese text over budget:
  const sparseChinese = {
    project: { id: '项目一', title: '中文标题'.repeat(40), brief: '这是一个很长的中文研究背景描述。'.repeat(60) },
    // Intentionally omit ledger, focus, running, recentFailures, index!
  };
  const originalSnapshot = JSON.stringify(sparseChinese);
  const trimmed = enforceByteBudget(sparseChinese, 320);
  assert.equal(JSON.stringify(sparseChinese), originalSnapshot, 'enforceByteBudget must never mutate original input');
  assert.ok(payloadBytes(trimmed) <= 320, `expected <= 320 UTF-8 bytes, got ${payloadBytes(trimmed)}`);
  assert.equal(Boolean(trimmed._truncated?.['project.brief'] || trimmed._truncated?.full), true, 'truncation marker must be present');

  // 4) buildAdvisorSnapshot & buildSchedulerSnapshot: per-machine lease deduplication
  //    (top-level deviceIds + machines[] never double-count; identical localIds across
  //    two machines never collide; now=0 & startedAt=0 honored everywhere).
  const storeView = {
    listNodes: () => nodes,
    getNode: (_pid, id) => nodes.find((n) => n.id === id) ?? null,
  };
  const clusterDouble = {
    enabled: true,
    mode: 'coordinator',
    getStatus: () => ({
      enabled: true,
      mode: 'coordinator',
      connected: true,
      machines: [
        { machineId: 'm1', online: true, labels: { rack: 'a' }, devices: [{ id: '0', localId: '0', model: 'HCU' }, { id: '1', localId: '1', model: 'HCU' }] },
        { machineId: 'm2', online: true, labels: { rack: 'b' }, devices: [{ id: '0', localId: '0', model: 'HCU' }, { id: '1', localId: '1', model: 'HCU' }] },
        { machineId: 'm3', online: true, labels: { rack: 'c' }, devices: [{ id: 'm3:0', localId: '0', model: 'HCU' }, { id: 'm3:1', localId: '1', model: 'HCU' }] },
      ],
      leases: [
        // Same device reported in BOTH top-level deviceIds and machines[] on m1 -> must count ONCE on m1, ZERO on m2!
        {
          leaseId: 'L-m1',
          projectId: 'p-ctx',
          nodeId: 'n-run-zero',
          machineId: 'm1',
          deviceIds: ['0'],
          machines: [{ machineId: 'm1', deviceIds: ['0'] }],
          expiresAt: 10_000,
        },
        // Multi-machine fleet lease with unprefixed top-level deviceIds + explicit machines[] + prefixed m3:0:
        {
          leaseId: 'L-fleet',
          projectId: 'p-other',
          nodeId: 'other',
          machineId: 'm2',
          deviceIds: ['1', 'm3:0'],
          machines: [
            { machineId: 'm2', deviceIds: ['1'] },
            { machineId: 'm3', deviceIds: ['m3:0'] },
          ],
          expiresAt: 20_000,
        },
      ],
      queue: [],
    }),
  };

  const advSnap = buildAdvisorSnapshot(storeView, proj, clusterDouble, { now: 0 });
  assert.equal(advSnap.pendingProposals[0].ageMs, 0, 'now=0 must keep proposal ageMs=0');
  const advByMachine = Object.fromEntries(advSnap.cluster.fleetMachines.map((m) => [m.machineId, m]));
  assert.equal(advByMachine.m1.freeGpus, 1, 'm1 leased only device 0 (not double-counted, not affected by m2/m3)');
  assert.equal(advByMachine.m2.freeGpus, 1, 'm2 leased only device 1 (NOT affected by m1 device 0)');
  assert.equal(advByMachine.m3.freeGpus, 1, 'm3 leased only m3:0 (deduplicated between top-level and machines[])');

  const schedSnap = buildSchedulerSnapshot(storeView, proj, clusterDouble, { now: 0 });
  const schedByMachine = Object.fromEntries(schedSnap.cluster.fleetMachines.map((m) => [m.machineId, m]));
  assert.equal(schedByMachine.m1.freeGpus, 1);
  assert.equal(schedByMachine.m2.freeGpus, 1);
  assert.equal(schedByMachine.m3.freeGpus, 1);
  assert.equal(schedSnap.cluster.leases[0].expiresInMs, 10_000);
  assert.equal(schedSnap.running[0].elapsedMs, 0, 'scheduler snapshot honors now=0 and startedAt=0');
  assert.equal(schedSnap.running[0].lastActivityMs, 0);
});

// ---------------------------------------------------------------------------
// T1g (Batch 3c-1-r1 #1): Dispatch envelope active-lease protection across ALL
// rejection paths (live claim/running replay on same & reopened envelope,
// stale basis, owner change during broker.verify, concurrent same-lease double
// submit, foreign-node misuse), while cleaning up unused competing leases.
// ---------------------------------------------------------------------------
test('T1g. Dispatch envelope never releases or finalizes an active owner lease across replay, stale, verify-race, concurrent submit, or foreign-node misuse', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r1-t1g-'));
  try {
    const domainFile = path.join(root, 'domain.json');
    const cfg = makeKernelConfig(root);

    const rawLocal = createLocalPoolBroker({
      limits: () => ({ maxRunningNodes: 1, resourcePools: { gpu: 1 } }),
      clock: () => 1_000,
    });
    const finalized = [];
    let verifyGate = null;
    const broker = {
      ...rawLocal,
      id: 'local-pool',
      async verify(lease, target) {
        if (verifyGate) {
          const gate = verifyGate;
          verifyGate = null;
          await gate();
        }
        return rawLocal.verify(lease, target);
      },
      async release(leaseId) {
        await rawLocal.release(leaseId);
        return { released: true };
      },
      async finalizeRelease(leaseId) {
        finalized.push(leaseId);
        return { released: true };
      },
    };
    const brokers = new Map([['local-pool', broker]]);

    const s1 = await openStore(storeContext(createJsonFileDomain(domainFile), cfg));
    const k1 = createKernel({ store: s1 });
    await k1.executor.bootstrapProject('p', baseProject('p', { config: { maxRunningNodes: 1, resourcePools: { gpu: 1 } } }), {
      actor: SYSTEM,
      mutations: [
        nodeCreate('n1', 'p', { needs: { gpu: 1 } }),
        nodeCreate('n2', 'p', { needs: { gpu: 1 } }),
      ],
    });
    k1.load('p');

    const launches = [];
    let transitionToRunning = false;
    const makeLauncher = (executor) => ({
      async start(projectId, nodeId, { lease, decisionId }) {
        launches.push({ nodeId, leaseId: lease.leaseId, decisionId });
        if (transitionToRunning) {
          await executor.commit(projectId, {
            actor: SYSTEM,
            mutations: [{
              op: 'node.transition',
              nodeId,
              to: 'running',
              set: { lease: structuredClone(lease) },
            }],
          });
        }
        return { startOutcome: { status: 'started' } };
      },
    });

    const env1 = createDispatchEnvelope({
      projectId: 'p',
      executor: k1.executor,
      projection: k1.projection,
      brokers,
      launcher: makeLauncher(k1.executor),
      clock: () => 2_000,
    });

    // 1) Active CLAIM replay: same envelope + reopened fresh envelope must keep sole GPU occupied!
    const g1 = await broker.acquire({ requestId: 'p:n1:0', projectId: 'p', nodeId: 'n1', resources: { gpu: 1 } });
    assert.equal(g1.status, 'granted');
    const n1Rev = k1.projection.getNode('p', 'n1').rev;
    const d1 = { kind: 'start', nodeId: 'n1', basis: n1Rev, reason: 'first start', lease: g1.lease, idempotencyKey: 'start:p:n1:0' };
    const start1 = await env1.submit(DISPATCHER, d1);
    assert.equal(start1.ok, true);
    assert.equal(launches.length, 1);
    assert.equal(k1.projection.getNode('p', 'n1').claim?.leaseId, g1.lease.leaseId);

    const replaySameClaim = await env1.submit(DISPATCHER, d1);
    assert.equal(replaySameClaim.ok, false);
    assert.equal(replaySameClaim.code, 'not_runnable');
    assert.equal(launches.length, 1);
    assert.equal(await rawLocal.verify(g1.lease, { projectId: 'p', nodeId: 'n1' }), true, 'live claim lease must stay valid after same-envelope replay');
    assert.deepEqual(finalized, []);
    assert.equal((await rawLocal.acquire({ requestId: 'p:n2:probe1', projectId: 'p', nodeId: 'n2', resources: { gpu: 1 } })).status, 'queued');

    // Reopen fresh store/kernel + fresh envelope (empty usedLeases) with SAME broker holding g1:
    k1.dispose();
    await s1.close();
    const s2 = await openStore(storeContext(createJsonFileDomain(domainFile), cfg));
    const k2 = createKernel({ store: s2 });
    k2.load('p');
    try {
      const env2 = createDispatchEnvelope({
        projectId: 'p',
        executor: k2.executor,
        projection: k2.projection,
        brokers,
        launcher: makeLauncher(k2.executor),
        clock: () => 3_000,
      });

      const replayColdClaim = await env2.submit(DISPATCHER, d1);
      assert.equal(replayColdClaim.ok, false);
      assert.equal(replayColdClaim.code, 'not_runnable');
      assert.equal(launches.length, 1);
      assert.equal(await rawLocal.verify(g1.lease, { projectId: 'p', nodeId: 'n1' }), true, 'live claim lease must stay valid after fresh-envelope replay');
      assert.deepEqual(finalized, []);
      assert.equal((await rawLocal.acquire({ requestId: 'p:n2:probe2', projectId: 'p', nodeId: 'n2', resources: { gpu: 1 } })).status, 'queued');

      // Foreign-node misuse on fresh envelope: n2 attempts to use n1's active claimed lease!
      const foreignClaimed = await env2.submit(DISPATCHER, {
        kind: 'start',
        nodeId: 'n2',
        basis: k2.projection.getNode('p', 'n2').rev,
        reason: 'foreign misuse',
        lease: g1.lease,
      });
      assert.equal(foreignClaimed.ok, false);
      assert.equal(foreignClaimed.code, 'lease_invalid');
      assert.equal(await rawLocal.verify(g1.lease, { projectId: 'p', nodeId: 'n1' }), true, 'foreign-node misuse must NOT release n1 active lease');
      assert.deepEqual(finalized, []);
      assert.equal((await rawLocal.acquire({ requestId: 'p:n2:probe3', projectId: 'p', nodeId: 'n2', resources: { gpu: 1 } })).status, 'queued');

      // 2) Transition n1 to real RUNNING with node.lease = g1.lease (claim cleared!):
      await k2.executor.commit('p', {
        actor: SYSTEM,
        mutations: [{ op: 'node.transition', nodeId: 'n1', to: 'running', set: { lease: structuredClone(g1.lease) } }],
      });
      assert.equal(k2.projection.getNode('p', 'n1').status, 'running');
      assert.equal(k2.projection.getNode('p', 'n1').claim, undefined);
      assert.equal(k2.projection.getNode('p', 'n1').lease?.leaseId, g1.lease.leaseId);

      // Replay against RUNNING node on same envelope AND brand-new envelope + foreign misuse on n2:
      const replayRunningSame = await env2.submit(DISPATCHER, d1);
      assert.equal(replayRunningSame.ok, false);
      assert.equal(replayRunningSame.code, 'not_runnable');
      assert.equal(await rawLocal.verify(g1.lease, { projectId: 'p', nodeId: 'n1' }), true);

      const env3 = createDispatchEnvelope({
        projectId: 'p',
        executor: k2.executor,
        projection: k2.projection,
        brokers,
        launcher: makeLauncher(k2.executor),
        clock: () => 4_000,
      });
      const replayRunningFresh = await env3.submit(DISPATCHER, d1);
      assert.equal(replayRunningFresh.ok, false);
      assert.equal(replayRunningFresh.code, 'not_runnable');
      assert.equal(await rawLocal.verify(g1.lease, { projectId: 'p', nodeId: 'n1' }), true, 'running lease must survive fresh-envelope replay');

      const foreignRunning = await env3.submit(DISPATCHER, {
        kind: 'start',
        nodeId: 'n2',
        basis: k2.projection.getNode('p', 'n2').rev,
        reason: 'foreign misuse while running',
        lease: g1.lease,
      });
      assert.equal(foreignRunning.ok, false);
      assert.equal(foreignRunning.code, 'lease_invalid');
      assert.equal(await rawLocal.verify(g1.lease, { projectId: 'p', nodeId: 'n1' }), true, 'running lease must survive foreign-node misuse');
      assert.deepEqual(finalized, []);
      assert.equal((await rawLocal.acquire({ requestId: 'p:n2:probe4', projectId: 'p', nodeId: 'n2', resources: { gpu: 1 } })).status, 'queued');

      // Stale basis with n1's active lease on n2 (stale before verify):
      await k2.executor.commit('p', {
        actor: HUMAN,
        mutations: [{ op: 'node.update', nodeId: 'n2', set: { title: 'bumped' } }],
      });
      const staleWithOwnedLease = await env3.submit(DISPATCHER, {
        kind: 'start',
        nodeId: 'n2',
        basis: 0,
        reason: 'stale with active owner lease',
        lease: g1.lease,
      });
      assert.equal(staleWithOwnedLease.ok, false);
      assert.equal(staleWithOwnedLease.code, 'stale');
      assert.equal(await rawLocal.verify(g1.lease, { projectId: 'p', nodeId: 'n1' }), true, 'stale rejection must not release another node active lease');
      assert.deepEqual(finalized, []);

      // 3) Finish n1 and release g1 cleanly -> legitimate new lease MUST succeed!
      await rawLocal.release(g1.lease.leaseId);
      await k2.executor.commit('p', {
        actor: SYSTEM,
        mutations: [{ op: 'node.transition', nodeId: 'n1', to: 'completed' }],
      });

      // Stale basis with an UNUSED fresh lease MUST still release & finalize per original contract:
      const gStaleUnused = await broker.acquire({ requestId: 'p:n2:stale', projectId: 'p', nodeId: 'n2', resources: { gpu: 1 } });
      assert.equal(gStaleUnused.status, 'granted');
      const staleUnusedRes = await env3.submit(DISPATCHER, {
        kind: 'start',
        nodeId: 'n2',
        basis: 0,
        reason: 'stale unused',
        lease: gStaleUnused.lease,
      });
      assert.equal(staleUnusedRes.ok, false);
      assert.equal(staleUnusedRes.code, 'stale');
      assert.equal(await rawLocal.verify(gStaleUnused.lease, { projectId: 'p', nodeId: 'n2' }), false, 'unused stale lease must still be released');
      assert.deepEqual(finalized, [gStaleUnused.lease.leaseId]);

      // 4) Concurrent same-lease double submit (paused at broker.verify) -> launches ONCE, lease preserved!
      const gConc = await broker.acquire({ requestId: 'p:n2:conc', projectId: 'p', nodeId: 'n2', resources: { gpu: 1 } });
      assert.equal(gConc.status, 'granted');
      let releaseVerifyA;
      let verifyAEntered;
      const verifyAEnteredP = new Promise((resolve) => { verifyAEntered = resolve; });
      const verifyAGateP = new Promise((resolve) => { releaseVerifyA = resolve; });
      verifyGate = async () => { verifyAEntered(); await verifyAGateP; };
      transitionToRunning = true;
      const n2Rev = k2.projection.getNode('p', 'n2').rev;
      const concDecision = { kind: 'start', nodeId: 'n2', basis: n2Rev, reason: 'concurrent', lease: gConc.lease, idempotencyKey: 'start:p:n2:0' };
      const pA = env3.submit(DISPATCHER, concDecision);
      await verifyAEnteredP;
      const pB = env3.submit(DISPATCHER, concDecision);
      const resB = await pB;
      assert.equal(resB.ok, false);
      assert.equal(resB.code, 'lease_reused');
      releaseVerifyA();
      const resA = await pA;
      assert.equal(resA.ok, true);
      assert.equal(launches.length, 2);
      assert.equal(await rawLocal.verify(gConc.lease, { projectId: 'p', nodeId: 'n2' }), true, 'concurrent duplicate must not release winner lease');
      assert.deepEqual(finalized, [gStaleUnused.lease.leaseId]);

      // 5) Owner change DURING broker.verify:
      //    5a) Same-lease winner claims n3 while env4 is paused in verify -> env4 MUST NOT release winner lease!
      //    5b) Different competing unused lease loses during verify -> competing lease MUST be released & finalized!
      await rawLocal.release(gConc.lease.leaseId);
      await k2.executor.commit('p', {
        actor: SYSTEM,
        mutations: [
          { op: 'node.transition', nodeId: 'n2', to: 'completed' },
          nodeCreate('n3', 'p', { needs: { gpu: 1 } }),
        ],
      });
      transitionToRunning = false;
      const gRaceSame = await broker.acquire({ requestId: 'p:n3:same', projectId: 'p', nodeId: 'n3', resources: { gpu: 1 } });
      assert.equal(gRaceSame.status, 'granted');
      let releaseVerifyRace;
      let raceEntered;
      const raceEnteredP = new Promise((resolve) => { raceEntered = resolve; });
      const raceGateP = new Promise((resolve) => { releaseVerifyRace = resolve; });
      verifyGate = async () => { raceEntered(); await raceGateP; };
      const env4 = createDispatchEnvelope({
        projectId: 'p',
        executor: k2.executor,
        projection: k2.projection,
        brokers,
        launcher: makeLauncher(k2.executor),
        clock: () => 5_000,
      });
      const n3Rev = k2.projection.getNode('p', 'n3').rev;
      const pSlowSame = env4.submit(DISPATCHER, { kind: 'start', nodeId: 'n3', basis: n3Rev, reason: 'slow', lease: gRaceSame.lease });
      await raceEnteredP;
      // Winner takes n3 with the SAME lease via another envelope while env4 is paused in verify:
      const envWinner = createDispatchEnvelope({
        projectId: 'p',
        executor: k2.executor,
        projection: k2.projection,
        brokers,
        launcher: makeLauncher(k2.executor),
        clock: () => 5_100,
      });
      const winRes = await envWinner.submit(DISPATCHER, { kind: 'start', nodeId: 'n3', basis: n3Rev, reason: 'winner', lease: gRaceSame.lease });
      assert.equal(winRes.ok, true);
      releaseVerifyRace();
      const slowRes = await pSlowSame;
      assert.equal(slowRes.ok, false);
      assert.equal(await rawLocal.verify(gRaceSame.lease, { projectId: 'p', nodeId: 'n3' }), true, 'verify-race loser must not release same-lease winner');
      assert.deepEqual(finalized, [gStaleUnused.lease.leaseId]);

      // 5b) Competing DIFFERENT unused lease (using a 2-slot broker) loses during verify -> MUST release & finalize!
      const rawTwo = createLocalPoolBroker({ limits: () => ({ maxRunningNodes: 2, resourcePools: { gpu: 2 } }), clock: () => 1_000 });
      const finalizedTwo = [];
      let verifyGateTwo = null;
      const brokerTwo = {
        ...rawTwo,
        id: 'local-pool',
        async verify(lease, target) {
          if (verifyGateTwo) {
            const g = verifyGateTwo;
            verifyGateTwo = null;
            await g();
          }
          return rawTwo.verify(lease, target);
        },
        async release(leaseId) {
          await rawTwo.release(leaseId);
          return { released: true };
        },
        async finalizeRelease(leaseId) {
          finalizedTwo.push(leaseId);
          return { released: true };
        },
      };
      const brokersTwo = new Map([['local-pool', brokerTwo]]);
      await k2.executor.commit('p', { actor: SYSTEM, mutations: [nodeCreate('n4', 'p', { needs: { gpu: 1 } })] });
      const gCompLose = await brokerTwo.acquire({ requestId: 'p:n4:lose', projectId: 'p', nodeId: 'n4', resources: { gpu: 1 } });
      const gCompWin = await brokerTwo.acquire({ requestId: 'p:n4:win', projectId: 'p', nodeId: 'n4', resources: { gpu: 1 } });
      assert.equal(gCompLose.status, 'granted');
      assert.equal(gCompWin.status, 'granted');
      let relComp;
      let entComp;
      const entCompP = new Promise((r) => { entComp = r; });
      const gateCompP = new Promise((r) => { relComp = r; });
      verifyGateTwo = async () => { entComp(); await gateCompP; };
      const envTwoA = createDispatchEnvelope({ projectId: 'p', executor: k2.executor, projection: k2.projection, brokers: brokersTwo, launcher: makeLauncher(k2.executor), clock: () => 6_000 });
      const envTwoB = createDispatchEnvelope({ projectId: 'p', executor: k2.executor, projection: k2.projection, brokers: brokersTwo, launcher: makeLauncher(k2.executor), clock: () => 6_000 });
      const n4Rev = k2.projection.getNode('p', 'n4').rev;
      const pCompLose = envTwoA.submit(DISPATCHER, { kind: 'start', nodeId: 'n4', basis: n4Rev, reason: 'lose', lease: gCompLose.lease });
      await entCompP;
      const compWinRes = await envTwoB.submit(DISPATCHER, { kind: 'start', nodeId: 'n4', basis: n4Rev, reason: 'win', lease: gCompWin.lease });
      assert.equal(compWinRes.ok, true);
      relComp();
      const compLoseRes = await pCompLose;
      assert.equal(compLoseRes.ok, false);
      assert.equal(await rawTwo.verify(gCompWin.lease, { projectId: 'p', nodeId: 'n4' }), true, 'winner lease stays valid');
      assert.equal(await rawTwo.verify(gCompLose.lease, { projectId: 'p', nodeId: 'n4' }), false, 'unused competing loser lease must be released');
      assert.deepEqual(finalizedTwo, [gCompLose.lease.leaseId]);
    } finally {
      k2.dispose();
      await s2.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1h (Batch 3c-1-r1 #2): deleteProject settles unrecovered redo tail inside
// the same lock/permit BEFORE CAS & deletion, rejects forged actors with zero
// recovery/deletion, refuses deletion on recovery error, and supports legal
// fresh-revision delete + same-id recreate.
// ---------------------------------------------------------------------------
test('T1h. deleteProject recovers unconfirmed tail before expectedRevision CAS, blocks forged actors & corrupt tails, and allows fresh-revision delete+recreate', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r1-t1h-'));
  try {
    const domainFile = path.join(root, 'domain.json');
    const cfg = makeKernelConfig(root);

    // 1) Seed project at rev=1, then run node.update rev=2 where redo + node.rev=2
    //    persist to real JSON domain & SQLite while saveProject throws!
    const s1 = await openStore(storeContext(createJsonFileDomain(domainFile), cfg));
    let blockSaveProject = false;
    const wrappedS1 = {
      ...s1,
      async saveProject(project) {
        if (blockSaveProject) throw new Error('simulated crash before saveProject');
        return s1.saveProject(project);
      },
    };
    const k1 = createKernel({ store: wrappedS1 });
    const boot = await k1.executor.bootstrapProject('p', baseProject('p'), {
      actor: SYSTEM,
      mutations: [nodeCreate('n1', 'p', { title: 'v1' })],
    });
    assert.equal(boot.ok, true);
    assert.equal(boot.revision, 1);

    blockSaveProject = true;
    await assert.rejects(
      () => k1.executor.commit('p', {
        actor: HUMAN,
        mutations: [{ op: 'node.update', nodeId: 'n1', set: { title: 'v2-unacked' } }],
      }),
      /simulated crash before saveProject/,
    );
    k1.dispose();
    await s1.close();

    // 2) Cold reopen with real JSON domain + same SQLite & walFile:
    const s2 = await openStore(storeContext(createJsonFileDomain(domainFile), cfg));
    const k2 = createKernel({ store: s2 });
    k2.load('p');
    try {
      assert.equal(s2.getProject('p').revision, 1, 'persisted project still at rev=1 before lazy recovery');
      assert.equal(s2.readEventsAfter('p', 1).length, 1, '1 unconfirmed redo event awaits recovery');

      // 2a) Forged actorKey -> rejected BEFORE recovery and BEFORE deletion!
      const forgedRes = await k2.executor.deleteProject('p', {
        actor: { kind: 'system', id: 'forged', actorKey: 'ak_forged_not_issued' },
        expectedRevision: 2,
      });
      assert.equal(forgedRes.ok, false);
      assert.equal(forgedRes.code, 'caller_supplied_actor_key');
      assert.equal(s2.getProject('p').revision, 1, 'forged actor must trigger ZERO recovery');
      assert.equal(s2.readEventsAfter('p', 1).length, 1, 'unconfirmed tail untouched after forged actor');

      // 2b) Legal system actor with stale expectedRevision=1 -> recovers rev=1->2, rejects stale_basis!
      const staleDel = await k2.executor.deleteProject('p', {
        actor: SYSTEM,
        expectedRevision: 1,
      });
      assert.equal(staleDel.ok, false);
      assert.equal(staleDel.code, 'stale_basis');
      assert.equal(staleDel.revision, 2);
      assert.equal(s2.getProject('p')?.revision, 2, 'project preserved and recovered to rev=2');
      assert.equal(s2.getNode('p', 'n1')?.title, 'v2-unacked');
      assert.equal(s2.getNode('p', 'n1')?.rev, 2);
      assert.equal(k2.projection.revision('p'), 2);
      assert.deepEqual(k2.projection.checkConsistency('p'), []);

      // 2c) Legal system actor with fresh expectedRevision=2 -> deletes cleanly, then recreate succeeds!
      const okDel = await k2.executor.deleteProject('p', {
        actor: SYSTEM,
        expectedRevision: 2,
      });
      assert.equal(okDel.ok, true);
      assert.equal(s2.getProject('p'), undefined);
      assert.equal(k2.isLoaded('p'), false);

      const recreated = await k2.executor.bootstrapProject('p', baseProject('p'), {
        actor: SYSTEM,
        mutations: [nodeCreate('n-fresh', 'p', { title: 'reborn' })],
      });
      assert.equal(recreated.ok, true);
      assert.equal(recreated.revision, 1);
      assert.equal(s2.getNode('p', 'n-fresh')?.title, 'reborn');
    } finally {
      k2.dispose();
      await s2.close();
    }

    // 3) Recovery failure on corrupt redo tail MUST block deleteProject without deleting anything!
    const corruptFile = path.join(root, 'corrupt-domain.json');
    const corruptCfg = makeKernelConfig(path.join(root, 'corrupt-cfg'));
    const sc1 = await openStore(storeContext(createJsonFileDomain(corruptFile), corruptCfg));
    const kc1 = createKernel({ store: sc1 });
    await kc1.executor.bootstrapProject('pc', baseProject('pc'), {
      actor: SYSTEM,
      mutations: [nodeCreate('n1', 'pc')],
    });
    kc1.dispose();
    await sc1.close();

    const rawEs = createEventStore({ root: corruptCfg.kernel.eventStoreRoot });
    rawEs.append('pc', {
      seq: 2, projectId: 'pc', at: 1000, type: 'bad/op', actor: SYSTEM, causeId: 'bad',
      revision: 2, commit: { id: 'c-bad', index: 0, size: 1 }, data: {},
      effects: [{ op: 'evil.unknown' }],
    });
    rawEs.close();

    const sc2 = await openStore(storeContext(createJsonFileDomain(corruptFile), corruptCfg));
    const kc2 = createKernel({ store: sc2 });
    try {
      await assert.rejects(
        () => kc2.executor.deleteProject('pc', { actor: SYSTEM, expectedRevision: 1 }),
        (err) => err?.code === 'recovery_unknown_effect',
      );
      assert.ok(sc2.getProject('pc'), 'failed recovery must NOT delete project');
      assert.equal(sc2.readEventsAfter('pc', 1).length, 1, 'corrupt tail must remain untouched');
    } finally {
      kc2.dispose();
      await sc2.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1i (Batch 3c-1-r1 #3): Complete side-effect-free redo preflight on BOTH
// complete & to-be-discarded commit rows, required-field & ghost-node guards,
// monotonic revision enforcement, SQLite physical seq vs payload.seq mismatch,
// and partial update+delete positive recovery.
// ---------------------------------------------------------------------------
test('T1i. Recovery preflights discarded suffix, rejects missing node/unset id/regressive revisions/physical-seq mismatch, and preserves partial update+delete recovery', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r1-t1i-'));
  try {
    const setupCase = async (name, seedTail) => {
      const dir = path.join(root, name);
      const domFile = path.join(dir, 'domain.json');
      const cfg = makeKernelConfig(dir);
      const s1 = await openStore(storeContext(createJsonFileDomain(domFile), cfg));
      const k1 = createKernel({ store: s1 });
      await k1.executor.bootstrapProject('p', baseProject('p'), {
        actor: SYSTEM,
        mutations: [nodeCreate('n1', 'p', { title: 'orig' })],
      });
      k1.dispose();
      await s1.close();
      if (seedTail) seedTail(cfg);
      const s2 = await openStore(storeContext(createJsonFileDomain(domFile), cfg));
      const k2 = createKernel({ store: s2 });
      k2.load('p');
      return { s2, k2, cfg };
    };

    // 1) Incomplete 1/2 followed by unknown op -> fails closed, ZERO rows deleted!
    {
      const { s2, k2 } = await setupCase('inc-then-unknown', (cfg) => {
        const es = createEventStore({ root: cfg.kernel.eventStoreRoot });
        es.append('p', {
          seq: 2, projectId: 'p', at: 10, type: 'node/created', nodeId: 'n2', actor: HUMAN, causeId: 'c1',
          revision: 2, commit: { id: 'c-inc', index: 0, size: 2 }, data: {},
          effects: [{ op: 'node.put', node: { id: 'n2', projectId: 'p', title: 'half', prompt: 'p', status: 'planned' } }],
        });
        es.append('p', {
          seq: 3, projectId: 'p', at: 11, type: 'bad/x', actor: HUMAN, causeId: 'c2',
          revision: 3, commit: { id: 'c-unk', index: 0, size: 1 }, data: {},
          effects: [{ op: 'bogus.op' }],
        });
        es.close();
      });
      try {
        await assert.rejects(() => k2.executor.recover('p'), (err) => err?.code === 'recovery_unknown_effect');
        assert.deepEqual(s2.readEventsAfter('p', 1).map((e) => e.seq), [2, 3], 'neither incomplete head nor unknown suffix may be deleted');
      } finally { k2.dispose(); await s2.close(); }
    }

    // 2) Incomplete 1/2 followed by cross-project run.put -> fails closed, ZERO rows deleted!
    {
      const { s2, k2 } = await setupCase('inc-then-xproj', (cfg) => {
        const es = createEventStore({ root: cfg.kernel.eventStoreRoot });
        es.append('p', {
          seq: 2, projectId: 'p', at: 10, type: 'node/created', nodeId: 'n2', actor: HUMAN, causeId: 'c1',
          revision: 2, commit: { id: 'c-inc', index: 0, size: 2 }, data: {},
          effects: [{ op: 'node.put', node: { id: 'n2', projectId: 'p', title: 'half', prompt: 'p', status: 'planned' } }],
        });
        es.append('p', {
          seq: 3, projectId: 'p', at: 11, type: 'run/saved', actor: SYSTEM, causeId: 'c2',
          revision: 3, commit: { id: 'c-xp', index: 0, size: 1 }, data: {},
          effects: [{ op: 'run.put', run: { id: 'r1', projectId: 'foreign-project' } }],
        });
        es.close();
      });
      try {
        await assert.rejects(() => k2.executor.recover('p'), (err) => err?.code === 'recovery_ownership_conflict' || err?.code === 'storage_ownership_conflict');
        assert.deepEqual(s2.readEventsAfter('p', 1).map((e) => e.seq), [2, 3]);
      } finally { k2.dispose(); await s2.close(); }
    }

    // 3) First to-be-discarded incomplete row ITSELF contains unknown op -> fails closed, NOT deleted!
    {
      const { s2, k2 } = await setupCase('first-inc-unknown', (cfg) => {
        const es = createEventStore({ root: cfg.kernel.eventStoreRoot });
        es.append('p', {
          seq: 2, projectId: 'p', at: 10, type: 'bad/x', actor: HUMAN, causeId: 'c1',
          revision: 2, commit: { id: 'c-inc-bad', index: 0, size: 2 }, data: {},
          effects: [{ op: 'bogus.first' }],
        });
        es.close();
      });
      try {
        await assert.rejects(() => k2.executor.recover('p'), (err) => err?.code === 'recovery_unknown_effect');
        assert.deepEqual(s2.readEventsAfter('p', 1).map((e) => e.seq), [2]);
      } finally { k2.dispose(); await s2.close(); }
    }

    // 4) Complete block with node.put missing `node` AND node.merge with unset:['id'] -> ZERO ghost nodes!
    for (const [caseName, badEffect] of [
      ['node-put-missing-node', { op: 'node.put', nodeId: 'n-ghost' }],
      ['node-merge-unset-id', { op: 'node.merge', nodeId: 'n1', unset: ['id'], set: {} }],
    ]) {
      const { s2, k2 } = await setupCase(caseName, (cfg) => {
        const es = createEventStore({ root: cfg.kernel.eventStoreRoot });
        es.append('p', {
          seq: 2, projectId: 'p', at: 10, type: 'node/bad', nodeId: 'n1', actor: HUMAN, causeId: 'c1',
          revision: 2, commit: { id: 'c-ghost', index: 0, size: 1 }, data: {},
          effects: [badEffect],
        });
        es.close();
      });
      try {
        await assert.rejects(() => k2.executor.recover('p'), (err) => err?.code === 'recovery_corrupt');
        assert.deepEqual(s2.listNodes('p').map((n) => n.id), ['n1']);
        assert.equal(s2.getNode('p', 'n1')?.id, 'n1');
        assert.equal(s2.getProject('p').revision, 1);
      } finally { k2.dispose(); await s2.close(); }
    }

    // 5) Regressive revision: confirmed rev=1 + tail rev=0, AND two consecutive complete blocks rev=3 then rev=2!
    {
      const { s2, k2 } = await setupCase('rev-regress-zero', (cfg) => {
        const es = createEventStore({ root: cfg.kernel.eventStoreRoot });
        es.append('p', {
          seq: 2, projectId: 'p', at: 10, type: 'node/updated', nodeId: 'n1', actor: HUMAN, causeId: 'c1',
          revision: 0, commit: { id: 'c-rev0', index: 0, size: 1 }, data: {},
          effects: [{ op: 'node.merge', nodeId: 'n1', set: { title: 'downgraded' } }],
        });
        es.close();
      });
      try {
        await assert.rejects(() => k2.executor.recover('p'), (err) => err?.code === 'recovery_corrupt');
        assert.equal(s2.getNode('p', 'n1').rev, 1);
        assert.equal(s2.getNode('p', 'n1').title, 'orig');
        assert.equal(s2.getProject('p').revision, 1);
      } finally { k2.dispose(); await s2.close(); }
    }
    {
      const { s2, k2 } = await setupCase('rev-regress-3-then-2', (cfg) => {
        const es = createEventStore({ root: cfg.kernel.eventStoreRoot });
        es.append('p', {
          seq: 2, projectId: 'p', at: 10, type: 'node/updated', nodeId: 'n1', actor: HUMAN, causeId: 'c1',
          revision: 3, commit: { id: 'c-rev3', index: 0, size: 1 }, data: {},
          effects: [{ op: 'node.merge', nodeId: 'n1', set: { title: 'newer-rev3' } }],
        });
        es.append('p', {
          seq: 3, projectId: 'p', at: 11, type: 'node/updated', nodeId: 'n1', actor: HUMAN, causeId: 'c2',
          revision: 2, commit: { id: 'c-rev2', index: 0, size: 1 }, data: {},
          effects: [{ op: 'node.merge', nodeId: 'n1', set: { title: 'older-rev2' } }],
        });
        es.close();
      });
      try {
        await assert.rejects(() => k2.executor.recover('p'), (err) => err?.code === 'recovery_corrupt');
        assert.equal(s2.getNode('p', 'n1').title, 'orig');
        assert.equal(s2.getProject('p').revision, 1);
      } finally { k2.dispose(); await s2.close(); }
    }

    // 6) SQLite physical seq=2 with tampered payload.seq=4 -> fails closed twice, physical seq=2 & seq=4 untouched!
    {
      const { s2, k2, cfg } = await setupCase('phys-seq-mismatch', (cfg) => {
        const es = createEventStore({ root: cfg.kernel.eventStoreRoot });
        es.append('p', {
          seq: 2, projectId: 'p', at: 10, type: 'node/updated', nodeId: 'n1', actor: HUMAN, causeId: 'c1',
          revision: 2, commit: { id: 'c-mismatch', index: 0, size: 2 }, data: {},
          effects: [{ op: 'node.merge', nodeId: 'n1', set: { title: 'x' } }],
        });
        es.append('p', {
          seq: 4, projectId: 'p', at: 12, type: 'legacy/keep', actor: HUMAN, causeId: 'leg4',
          commit: null, data: { keep: 4 },
        });
        es.close();
        const db = new DatabaseSync(path.join(cfg.kernel.eventStoreRoot, 'p.sqlite'));
        try {
          const row = db.prepare('SELECT payload FROM events WHERE seq = 2').get();
          const parsed = JSON.parse(row.payload);
          parsed.seq = 4;
          db.prepare('UPDATE events SET payload = ? WHERE seq = 2').run(JSON.stringify(parsed));
        } finally {
          db.close();
        }
      });
      try {
        await assert.rejects(() => k2.executor.recover('p'), (err) => err?.code === 'event_payload_corrupt');
        await assert.rejects(() => k2.executor.recover('p'), (err) => err?.code === 'event_payload_corrupt');
        const db = new DatabaseSync(path.join(cfg.kernel.eventStoreRoot, 'p.sqlite'));
        try {
          const seqs = db.prepare('SELECT seq FROM events ORDER BY seq ASC').all().map((r) => r.seq);
          assert.deepEqual(seqs, [1, 2, 4], 'physical rows 2 and 4 must NOT be deleted on seq mismatch');
        } finally {
          db.close();
        }
      } finally { k2.dispose(); await s2.close(); }
    }

    // 7) Positive case: partial persist of update+delete where deleteNode ALREADY landed before saveProject crash!
    //    Plus legal external seq gap (seq=1 -> seq=4..5, rev=2) still succeeds cleanly!
    {
      const dir = path.join(root, 'partial-update-delete');
      const domFile = path.join(dir, 'domain.json');
      const cfg = makeKernelConfig(dir);
      const s1 = await openStore(storeContext(createJsonFileDomain(domFile), cfg));
      let blockSaveProject = false;
      const wrappedS1 = {
        ...s1,
        async saveProject(project) {
          if (blockSaveProject) throw new Error('crash after deleteNode');
          return s1.saveProject(project);
        },
      };
      const k1 = createKernel({ store: wrappedS1 });
      await k1.executor.bootstrapProject('p', baseProject('p'), {
        actor: SYSTEM,
        mutations: [nodeCreate('n1', 'p', { title: 'orig' })],
      });
      blockSaveProject = true;
      await assert.rejects(
        () => k1.executor.commit('p', {
          actor: SYSTEM,
          mutations: [
            { op: 'node.update', nodeId: 'n1', set: { title: 'about-to-delete' } },
            { op: 'node.delete', nodeId: 'n1' },
          ],
        }),
        /crash after deleteNode/,
      );
      assert.equal(s1.getNode('p', 'n1'), undefined, 'deleteNode already landed before saveProject crashed');
      k1.dispose();
      await s1.close();

      const s2 = await openStore(storeContext(createJsonFileDomain(domFile), cfg));
      const k2 = createKernel({ store: s2 });
      k2.load('p');
      try {
        const rep = await k2.executor.recover('p');
        assert.deepEqual(rep, { redone: 2, discarded: 0 });
        assert.equal(s2.getNode('p', 'n1'), undefined);
        assert.equal(s2.getProject('p').revision, 2);
        assert.equal(k2.projection.revision('p'), 2);
        assert.deepEqual(k2.projection.checkConsistency('p'), []);
      } finally { k2.dispose(); await s2.close(); }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1j (Batch 3c-1-r1 #4): saveProject persists then throws BEFORE returning ->
// loaded projection stays synced on same-key replay & explicit empty-tail
// recover (both node.update and pure event.record), unloaded stays unloaded,
// ZERO duplicate events or WAL entries.
// ---------------------------------------------------------------------------
test('T1j. Post-write saveProject throw refreshes loaded projection on replay or empty-tail recover (node.update and event.record) without loading unloaded projects or duplicating WAL', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r1-t1j-'));
  try {
    const domainFile = path.join(root, 'domain.json');
    const cfg = makeKernelConfig(root);
    const s1 = await openStore(storeContext(createJsonFileDomain(domainFile), cfg));
    let throwAfterSaveProject = false;
    const wrappedS1 = {
      ...s1,
      async saveProject(project) {
        await s1.saveProject(project);
        if (throwAfterSaveProject) {
          throwAfterSaveProject = false;
          throw new Error('simulated post-write saveProject error');
        }
      },
    };
    const k1 = createKernel({ store: wrappedS1 });
    try {
      await k1.executor.bootstrapProject('p', baseProject('p'), {
        actor: SYSTEM,
        mutations: [nodeCreate('n1', 'p', { title: 'v1' })],
      });
      await k1.executor.bootstrapProject('p-unloaded', baseProject('p-unloaded'), {
        actor: SYSTEM,
        mutations: [nodeCreate('nu', 'p-unloaded', { title: 'u1' })],
      });
      k1.load('p');
      assert.equal(k1.projection.revision('p'), 1);
      assert.equal(k1.isLoaded('p-unloaded'), false);

      // 1) node.update where saveProject persists rev=2 then throws BEFORE returning:
      throwAfterSaveProject = true;
      await assert.rejects(
        () => k1.executor.commit('p', {
          actor: HUMAN,
          idempotencyKey: 'k-post-node',
          mutations: [{ op: 'node.update', nodeId: 'n1', set: { title: 'v2' } }],
        }),
        /simulated post-write saveProject error/,
      );
      assert.equal(s1.getProject('p').revision, 2);
      assert.equal(k1.projection.revision('p'), 1, 'projection lagged because applyCommit was interrupted');
      const walBeforeReplay = s1.walQuery({ projectId: 'p', limit: 200 }).entries.length;
      const eventsBeforeReplay = s1.listEvents('p', 0).length;

      const replayedNode = await k1.executor.commit('p', {
        actor: HUMAN,
        idempotencyKey: 'k-post-node',
        mutations: [{ op: 'node.update', nodeId: 'n1', set: { title: 'v2' } }],
      });
      assert.equal(replayedNode.ok, true);
      assert.equal(replayedNode.replayed, true);
      assert.equal(replayedNode.revision, 2);
      assert.equal(k1.projection.revision('p'), 2, 'loaded projection must sync to rev=2 before replay returns');
      assert.equal(k1.projection.getNode('p', 'n1')?.title, 'v2');
      assert.deepEqual(k1.projection.checkConsistency('p'), []);
      assert.equal(s1.walQuery({ projectId: 'p', limit: 200 }).entries.length, walBeforeReplay, 'zero duplicate WAL entries');
      assert.equal(s1.listEvents('p', 0).length, eventsBeforeReplay, 'zero duplicate events');

      // 2) Pure event.record where saveProject persists rev=3 then throws BEFORE returning:
      throwAfterSaveProject = true;
      await assert.rejects(
        () => k1.executor.commit('p', {
          actor: HUMAN,
          idempotencyKey: 'k-post-evrec',
          mutations: [{ op: 'event.record', type: 'audit/ping', data: { ping: 1 } }],
        }),
        /simulated post-write saveProject error/,
      );
      assert.equal(s1.getProject('p').revision, 3);
      assert.equal(k1.projection.revision('p'), 2);
      assert.ok(k1.projection.checkConsistency('p').some((d) => d.includes('project revision')), 'checkConsistency must detect revision drift');

      // Explicit empty-tail recover() MUST sync projection revision to 3!
      const rec = await k1.executor.recover('p');
      assert.deepEqual(rec, { redone: 0, discarded: 0 });
      assert.equal(k1.projection.revision('p'), 3, 'explicit recover on empty tail must sync pending projection refresh');
      assert.deepEqual(k1.projection.checkConsistency('p'), []);

      // 3) Unloaded project stays unloaded across post-write throw + replay + explicit recover:
      throwAfterSaveProject = true;
      await assert.rejects(
        () => k1.executor.commit('p-unloaded', {
          actor: HUMAN,
          idempotencyKey: 'k-unloaded-post',
          mutations: [{ op: 'node.update', nodeId: 'nu', set: { title: 'u2' } }],
        }),
        /simulated post-write saveProject error/,
      );
      const repUnloaded = await k1.executor.commit('p-unloaded', {
        actor: HUMAN,
        idempotencyKey: 'k-unloaded-post',
        mutations: [{ op: 'node.update', nodeId: 'nu', set: { title: 'u2' } }],
      });
      assert.equal(repUnloaded.replayed, true);
      assert.equal(k1.isLoaded('p-unloaded'), false, 'unloaded project must remain unloaded on replay');
      await k1.executor.recover('p-unloaded');
      assert.equal(k1.isLoaded('p-unloaded'), false, 'unloaded project must remain unloaded on recover');
    } finally {
      k1.dispose();
      await s1.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1k (Batch 3c-1-r1 #5): First commit return value mutation isolation across
// node.create, run.put, and cycle.put (store records, projection, bus, hot
// replay, and cold reopen from real createJsonFileDomain + walFile).
// ---------------------------------------------------------------------------
test('T1k. Mutating first commit return values for node.create, run.put, and cycle.put never pollutes store, projection, bus, or hot/cold replays', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r1-t1k-'));
  try {
    const domainFile = path.join(root, 'domain.json');
    const cfg = makeKernelConfig(root);
    const s1 = await openStore(storeContext(createJsonFileDomain(domainFile), cfg));
    const k1 = createKernel({ store: s1 });
    const busSeen = [];
    k1.bus.subscribe(null, (ev) => busSeen.push(structuredClone(ev)), 'iso-probe');
    await k1.executor.bootstrapProject('p', baseProject('p'), {
      actor: SYSTEM,
      mutations: [nodeCreate('seed', 'p')],
    });
    k1.load('p');

    const rNode = await k1.executor.commit('p', {
      actor: HUMAN,
      idempotencyKey: 'iso-node',
      mutations: [nodeCreate('n-iso', 'p', { title: 'clean-node' })],
    });
    const rRun = await k1.executor.commit('p', {
      actor: SYSTEM,
      idempotencyKey: 'iso-run',
      mutations: [{ op: 'run.put', run: { id: 'run-iso', projectId: 'p', role: 'gc', status: 'completed', startedAt: 10 } }],
    });
    const rCycle = await k1.executor.commit('p', {
      actor: SYSTEM,
      idempotencyKey: 'iso-cycle',
      mutations: [{ op: 'cycle.put', cycle: { id: 'cyc-iso', projectId: 'p', trigger: 'manual', startedAt: 20 } }],
    });

    // Mutate EVERY returned object aggressively right after first commit!
    rNode.events[0].effects[0].node.title = 'MUTATED-NODE';
    rNode.nodeIds.push('fake-node');
    rRun.events[0].effects[0].run.status = 'MUTATED-RUN';
    rCycle.events[0].effects[0].cycle.trigger = 'MUTATED-CYCLE';

    // Store records + list views + projection + hot replays must ALL keep original values!
    assert.equal(s1.getNode('p', 'n-iso')?.title, 'clean-node');
    assert.equal(s1.listNodes('p').find((n) => n.id === 'n-iso')?.title, 'clean-node');
    assert.equal(k1.projection.getNode('p', 'n-iso')?.title, 'clean-node');
    assert.equal(s1.getRun('p', 'run-iso')?.status, 'completed');
    assert.equal(s1.listRuns('p').find((r) => r.id === 'run-iso')?.status, 'completed');
    assert.equal(s1.getCycle('p', 'cyc-iso')?.trigger, 'manual');
    assert.equal(s1.listCycles('p').find((c) => c.id === 'cyc-iso')?.trigger, 'manual');

    const hotNode = await k1.executor.commit('p', { actor: HUMAN, idempotencyKey: 'iso-node', mutations: [nodeCreate('n-iso', 'p')] });
    const hotRun = await k1.executor.commit('p', { actor: SYSTEM, idempotencyKey: 'iso-run', mutations: [{ op: 'run.put', run: { id: 'run-iso' } }] });
    const hotCycle = await k1.executor.commit('p', { actor: SYSTEM, idempotencyKey: 'iso-cycle', mutations: [{ op: 'cycle.put', cycle: { id: 'cyc-iso' } }] });
    assert.equal(hotNode.replayed, true);
    assert.equal(hotNode.events[0].effects[0].node.title, 'clean-node');
    assert.deepEqual(hotNode.nodeIds, ['n-iso']);
    assert.equal(hotRun.events[0].effects[0].run.status, 'completed');
    assert.equal(hotCycle.events[0].effects[0].cycle.trigger, 'manual');

    // Bus received clean copies too:
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(busSeen.find((e) => e.effects?.[0]?.op === 'node.put' && e.nodeId === 'n-iso')?.effects[0].node.title, 'clean-node');

    k1.dispose();
    await s1.close();

    // Cold reopen with real JSON domain + same SQLite & walFile:
    const s2 = await openStore(storeContext(createJsonFileDomain(domainFile), cfg));
    const k2 = createKernel({ store: s2 });
    k2.load('p');
    try {
      assert.equal(s2.getNode('p', 'n-iso')?.title, 'clean-node');
      assert.equal(k2.projection.getNode('p', 'n-iso')?.title, 'clean-node');
      assert.equal(s2.getRun('p', 'run-iso')?.status, 'completed');
      assert.equal(s2.getCycle('p', 'cyc-iso')?.trigger, 'manual');
      const coldNode = await k2.executor.commit('p', { actor: HUMAN, idempotencyKey: 'iso-node', mutations: [nodeCreate('n-iso', 'p')] });
      assert.equal(coldNode.replayed, true);
      assert.equal(coldNode.events[0].effects[0].node.title, 'clean-node');
    } finally {
      k2.dispose();
      await s2.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1l (Batch 3c-1-r1 #6): Cycle dedup during recovery handles >50 cycles
// (oldest c0 outside default 50) via store.getCycle and listCycles fallback,
// verified with real createJsonFileDomain + isolated kernel.walFile cold reopen.
// ---------------------------------------------------------------------------
test('T1l. Recovery deduplicates persisted cycles beyond top 50 (c0 of 55) with zero extra saveCycle writes and persists cleanly across createJsonFileDomain + walFile cold reopen', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r1-t1l-'));
  try {
    const domainFile = path.join(root, 'domain.json');
    const cfg = makeKernelConfig(root);
    assert.equal(typeof cfg.kernel.walFile, 'string');

    const s1 = await openStore(storeContext(createJsonFileDomain(domainFile), cfg));
    let failSaveProject = false;
    let saveCycleCalls = 0;
    const wrappedS1 = {
      ...s1,
      async saveCycle(pid, cycle) {
        saveCycleCalls += 1;
        return s1.saveCycle(pid, cycle);
      },
      async saveProject(project) {
        if (failSaveProject) {
          failSaveProject = false;
          throw new Error('simulated crash after saveCycle');
        }
        return s1.saveProject(project);
      },
    };
    const k1 = createKernel({ store: wrappedS1 });
    await k1.executor.bootstrapProject('p', baseProject('p'), {
      actor: SYSTEM,
      mutations: [nodeCreate('n1', 'p', { title: 'wal-check' })],
    });
    k1.load('p');

    // Create 55 cycles (c0 has smallest startedAt -> sits at index 54, outside default listCycles limit=50!).
    const createMutations = [];
    for (let i = 0; i < 55; i += 1) {
      createMutations.push({
        op: 'cycle.put',
        cycle: { id: `c${i}`, projectId: 'p', trigger: 'seed', startedAt: 1_000 + i },
      });
    }
    const seeded = await k1.executor.commit('p', { actor: SYSTEM, mutations: createMutations });
    assert.equal(seeded.ok, true);
    assert.equal(s1.listCycles('p').length, 50, 'default listCycles still caps at 50');
    assert.equal(s1.listCycles('p').some((c) => c.id === 'c0'), false, 'c0 is genuinely outside default top 50');
    assert.equal(s1.getCycle('p', 'c0')?.trigger, 'seed');

    // Update oldest c0 with idempotencyKey; saveCycle succeeds, saveProject fails!
    saveCycleCalls = 0;
    failSaveProject = true;
    await assert.rejects(
      () => k1.executor.commit('p', {
        actor: SYSTEM,
        idempotencyKey: 'upd-c0',
        mutations: [{
          op: 'cycle.put',
          cycle: { id: 'c0', projectId: 'p', trigger: 'updated-oldest', startedAt: 1_000 },
        }],
      }),
      /simulated crash after saveCycle/,
    );
    assert.equal(saveCycleCalls, 1, 'c0 was persisted once before saveProject failed');
    assert.equal(s1.getCycle('p', 'c0')?.trigger, 'updated-oldest');

    // Same-key retry triggers recovery -> MUST NOT call saveCycle a second time!
    const retried = await k1.executor.commit('p', {
      actor: SYSTEM,
      idempotencyKey: 'upd-c0',
      mutations: [{
        op: 'cycle.put',
        cycle: { id: 'c0', projectId: 'p', trigger: 'updated-oldest', startedAt: 1_000 },
      }],
    });
    assert.equal(retried.ok, true);
    assert.equal(retried.replayed, true);
    assert.equal(saveCycleCalls, 1, 'recovery must deduplicate c0 via getCycle with ZERO redundant saveCycle');

    // Also verify fallback path when a minimal store omits getCycle (uses full listCycles):
    let fallbackSaveCycles = 0;
    let failFallbackSaveProj = true;
    const noGetCycleStore = {
      ...s1,
      getCycle: undefined,
      async saveCycle(pid, cycle) {
        fallbackSaveCycles += 1;
        return s1.saveCycle(pid, cycle);
      },
      async saveProject(project) {
        if (failFallbackSaveProj) {
          failFallbackSaveProj = false;
          throw new Error('fallback crash after saveCycle');
        }
        return s1.saveProject(project);
      },
    };
    const kFallback = createKernel({ store: noGetCycleStore });
    await assert.rejects(
      () => kFallback.executor.commit('p', {
        actor: SYSTEM,
        idempotencyKey: 'upd-c0-fallback',
        mutations: [{
          op: 'cycle.put',
          cycle: { id: 'c0', projectId: 'p', trigger: 'updated-fallback', startedAt: 1_000 },
        }],
      }),
      /fallback crash after saveCycle/,
    );
    assert.equal(fallbackSaveCycles, 1);
    const fbRetried = await kFallback.executor.commit('p', {
      actor: SYSTEM,
      idempotencyKey: 'upd-c0-fallback',
      mutations: [{
        op: 'cycle.put',
        cycle: { id: 'c0', projectId: 'p', trigger: 'updated-fallback', startedAt: 1_000 },
      }],
    });
    assert.equal(fbRetried.replayed, true);
    assert.equal(fallbackSaveCycles, 1, 'fallback without getCycle must still deduplicate c0 beyond top 50');

    // Verify isolated WAL file actually lives under `root` and survives cold reopen!
    assert.equal(fs.existsSync(cfg.kernel.walFile), true, 'isolated kernel.walFile must be created on disk');
    const walBeforeClose = s1.walQuery({ projectId: 'p', limit: 200 }).entries;
    assert.ok(walBeforeClose.length > 0);
    kFallback.dispose();
    k1.dispose();
    await s1.close();

    const s2 = await openStore(storeContext(createJsonFileDomain(domainFile), cfg));
    const k2 = createKernel({ store: s2 });
    k2.load('p');
    try {
      assert.equal(s2.getCycle('p', 'c0')?.trigger, 'updated-fallback');
      assert.equal(s2.listCycles('p', 100).length, 55);
      const walAfterReopen = s2.walQuery({ projectId: 'p', limit: 200 }).entries;
      assert.equal(walAfterReopen.length, walBeforeClose.length, 'WAL persisted cleanly across cold reopen on isolated walFile');
      const coldReplay = await k2.executor.commit('p', {
        actor: SYSTEM,
        idempotencyKey: 'upd-c0-fallback',
        mutations: [{ op: 'cycle.put', cycle: { id: 'c0', projectId: 'p', trigger: 'updated-fallback', startedAt: 1_000 } }],
      });
      assert.equal(coldReplay.replayed, true);
      assert.deepEqual(k2.projection.checkConsistency('p'), []);
    } finally {
      k2.dispose();
      await s2.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1m (Batch 3c-1-r2 #1): service.deleteProject recovers before running check,
// avoids auto.stop deadlock, re-checks running/auth/revision inside the final
// delete lock, cleans up worktrees ONLY after confirmed deletion without
// unconditional recursive rm, and never damages a recreated same-id project.
// ---------------------------------------------------------------------------
test('T1m. service.deleteProject protects running/unrecovered/unauthorized/failed/recreated projects with real createLabService + createAutoController + real Git worktrees', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r2-t1m-'));
  const fakeCtx = { effect: () => {}, get: () => null, logger: { info() {}, warn() {} } };
  const humanExec = { kind: 'human', id: 'human-op' };
  const agentExec = { kind: 'expert', id: 'advisor-1' };
  const markerBytes = Buffer.from('UNTRACKED-MARKER-BYTES-0123456789\n');

  const seedRunningCrash = async (label) => {
    const dir = path.join(root, label);
    const domFile = path.join(dir, 'domain.json');
    const cfg = makeKernelConfig(dir);
    const repoDir = path.join(dir, 'repo');
    const wtRoot = path.join(dir, 'worktrees');
    const wtNode = path.join(wtRoot, 'n1');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(wtNode, { recursive: true });
    const markerFile = path.join(wtNode, 'marker.bin');
    fs.writeFileSync(markerFile, markerBytes);

    const s1 = await openStore(storeContext(createJsonFileDomain(domFile), cfg));
    let failSaveNode = false;
    const wrappedS1 = {
      ...s1,
      async saveNode(pid, node) {
        if (failSaveNode) throw new Error('simulated crash before saveNode');
        return s1.saveNode(pid, node);
      },
    };
    const k1 = createKernel({ store: wrappedS1 });
    await k1.executor.bootstrapProject('p', baseProject('p', {
      repo: { path: repoDir, worktreeRoot: wtRoot },
    }), {
      actor: SYSTEM,
      mutations: [nodeCreate('n1', 'p', { git: { worktreePath: wtNode, branch: 'exp/n1' } })],
    });
    failSaveNode = true;
    await assert.rejects(
      () => k1.executor.commit('p', {
        actor: SYSTEM,
        mutations: [{ op: 'node.transition', nodeId: 'n1', to: 'running' }],
      }),
      /simulated crash before saveNode/,
    );
    k1.dispose();
    await s1.close();
    return { dir, domFile, cfg, repoDir, wtRoot, wtNode, markerFile };
  };

  try {
    // 1) No auto: unrecovered redo tail -> running. Must reject project_busy, ZERO git cleanup, marker byte-intact!
    {
      const env = await seedRunningCrash('no-auto-running');
      const s2 = await openStore(storeContext(createJsonFileDomain(env.domFile), env.cfg));
      const k2 = createKernel({ store: s2 });
      k2.load('p');
      const gitCalls = [];
      const gitStub = { async removeWorktree(repo, wt) { gitCalls.push({ repo, wt }); return false; } };
      const svc = createLabService({
        ctx: fakeCtx, store: s2, kernel: k2, git: gitStub,
        runtime: null, transcript: null, orchestrator: null, auto: null, cluster: null, clusterAdmin: null,
      });
      try {
        await assert.rejects(
          () => svc.deleteProject('p', { removeWorktrees: true, humanConfirmed: true, exec: humanExec }),
          (e) => e?.code === 'project_busy',
        );
        assert.equal(s2.getNode('p', 'n1')?.status, 'running');
        assert.ok(s2.getProject('p'), 'project must survive');
        assert.deepEqual(gitCalls, [], 'failed deleteProject must invoke ZERO git cleanup');
        assert.deepEqual(fs.readFileSync(env.markerFile), markerBytes, 'marker file must remain byte-intact');
      } finally { k2.dispose(); await s2.close(); }
    }

    // 2) Real createAutoController wired: unrecovered redo tail -> running.
    //    Must reject project_busy BEFORE auto.stop and MUST NOT delete the running project or marker!
    {
      const env = await seedRunningCrash('real-auto-running');
      const s2 = await openStore(storeContext(createJsonFileDomain(env.domFile), env.cfg));
      const k2 = createKernel({ store: s2 });
      k2.load('p');
      const auto = createAutoController({ store: s2, kernel: k2, orchestrator: null, cluster: null });
      const gitCalls = [];
      const gitStub = { async removeWorktree(repo, wt) { gitCalls.push({ repo, wt }); return false; } };
      const svc = createLabService({
        ctx: fakeCtx, store: s2, kernel: k2, git: gitStub,
        runtime: null, transcript: null, orchestrator: null, auto, cluster: null, clusterAdmin: null,
      });
      try {
        await assert.rejects(
          () => svc.deleteProject('p', { removeWorktrees: true, humanConfirmed: true, exec: humanExec }),
          (e) => e?.code === 'project_busy',
        );
        assert.equal(s2.getNode('p', 'n1')?.status, 'running');
        assert.ok(s2.getProject('p'), 'running project must NOT be deleted when real auto is wired');
        assert.deepEqual(gitCalls, []);
        assert.deepEqual(fs.readFileSync(env.markerFile), markerBytes);
      } finally { auto.dispose?.(); k2.dispose(); await s2.close(); }
    }

    // 3) Unauthorized caller on unrecovered project: rejects 403 BEFORE recovery, ZERO auto/git/fs side effects!
    {
      const env = await seedRunningCrash('unauth');
      const s2 = await openStore(storeContext(createJsonFileDomain(env.domFile), env.cfg));
      const k2 = createKernel({ store: s2 });
      const gitCalls = [];
      const autoStops = [];
      const svc = createLabService({
        ctx: fakeCtx, store: s2, kernel: k2,
        git: { async removeWorktree(repo, wt) { gitCalls.push({ repo, wt }); return true; } },
        runtime: null, transcript: null, orchestrator: null,
        auto: { async stop(pid) { autoStops.push(pid); } },
        cluster: null, clusterAdmin: null,
      });
      try {
        await assert.rejects(
          () => svc.deleteProject('p', { removeWorktrees: true, humanConfirmed: false, exec: agentExec }),
          (e) => e?.status === 403,
        );
        assert.equal(s2.getProject('p')?.revision, 1, 'unauthorized delete must trigger ZERO recovery');
        assert.equal(s2.readEventsAfter('p', 1).length, 1);
        assert.deepEqual(autoStops, []);
        assert.deepEqual(gitCalls, []);
        assert.deepEqual(fs.readFileSync(env.markerFile), markerBytes);
      } finally { k2.dispose(); await s2.close(); }
    }

    // 4) Concurrent node transition to running DURING real auto.stop (no deadlock across auto.stop)!
    {
      const dir = path.join(root, 'concurrent-running-during-stop');
      const domFile = path.join(dir, 'domain.json');
      const cfg = makeKernelConfig(dir);
      const repoDir = path.join(dir, 'repo');
      const wtRoot = path.join(dir, 'worktrees');
      const wtNode = path.join(wtRoot, 'n1');
      fs.mkdirSync(repoDir, { recursive: true });
      fs.mkdirSync(wtNode, { recursive: true });
      const markerFile = path.join(wtNode, 'marker.bin');
      fs.writeFileSync(markerFile, markerBytes);

      const s = await openStore(storeContext(createJsonFileDomain(domFile), cfg));
      const k = createKernel({ store: s });
      await k.executor.bootstrapProject('p', baseProject('p', { repo: { path: repoDir, worktreeRoot: wtRoot } }), {
        actor: SYSTEM,
        mutations: [nodeCreate('n1', 'p', { git: { worktreePath: wtNode, branch: 'exp/n1' } })],
      });
      k.load('p');
      const realAuto = createAutoController({ store: s, kernel: k, orchestrator: null, cluster: null });
      const wrappedAuto = {
        ...realAuto,
        async stop(pid) {
          // Real auto.stop writes `auto/stopped` via executor.commit (takes project lock!) — proves no deadlock!
          await realAuto.stop(pid);
          // Meanwhile a concurrent worker starts n1 while stop is finishing:
          await k.executor.commit(pid, {
            actor: SYSTEM,
            mutations: [{ op: 'node.transition', nodeId: 'n1', to: 'running' }],
          });
        },
      };
      const gitCalls = [];
      const svc = createLabService({
        ctx: fakeCtx, store: s, kernel: k,
        git: { async removeWorktree(repo, wt) { gitCalls.push({ repo, wt }); return true; } },
        runtime: null, transcript: null, orchestrator: null, auto: wrappedAuto, cluster: null, clusterAdmin: null,
      });
      try {
        await assert.rejects(
          () => svc.deleteProject('p', { removeWorktrees: true, humanConfirmed: true, exec: humanExec }),
          (e) => e?.code === 'project_busy',
        );
        assert.ok(s.getProject('p'), 'project must survive when node turned running during auto.stop');
        assert.equal(s.getNode('p', 'n1')?.status, 'running');
        assert.deepEqual(gitCalls, []);
        assert.deepEqual(fs.readFileSync(markerFile), markerBytes);
      } finally { realAuto.dispose?.(); k.dispose(); await s.close(); }
    }

    // 5) Recovery failure (`recovery_unknown_effect`) AND `store.deleteProject` / CAS failure -> ZERO git calls, marker intact!
    {
      const dir = path.join(root, 'recovery-and-store-fail');
      const domFile = path.join(dir, 'domain.json');
      const cfg = makeKernelConfig(dir);
      const repoDir = path.join(dir, 'repo');
      const wtRoot = path.join(dir, 'worktrees');
      const wtNode = path.join(wtRoot, 'n1');
      fs.mkdirSync(repoDir, { recursive: true });
      fs.mkdirSync(wtNode, { recursive: true });
      const markerFile = path.join(wtNode, 'marker.bin');
      fs.writeFileSync(markerFile, markerBytes);

      const s1 = await openStore(storeContext(createJsonFileDomain(domFile), cfg));
      const k1 = createKernel({ store: s1 });
      await k1.executor.bootstrapProject('p-bad', baseProject('p-bad', { repo: { path: repoDir, worktreeRoot: wtRoot } }), {
        actor: SYSTEM,
        mutations: [nodeCreate('n1', 'p-bad', { git: { worktreePath: wtNode } })],
      });
      await k1.executor.bootstrapProject('p-del-fail', baseProject('p-del-fail', { repo: { path: repoDir, worktreeRoot: wtRoot } }), {
        actor: SYSTEM,
        mutations: [nodeCreate('n1', 'p-del-fail', { git: { worktreePath: wtNode } })],
      });
      k1.dispose();
      await s1.close();

      const es = createEventStore({ root: cfg.kernel.eventStoreRoot });
      es.append('p-bad', {
        seq: 2, projectId: 'p-bad', at: 100, type: 'bad/x', actor: SYSTEM, causeId: 'b',
        revision: 2, commit: { id: 'cb', index: 0, size: 1 }, data: {}, effects: [{ op: 'bogus.op' }],
      });
      es.close();

      const s2 = await openStore(storeContext(createJsonFileDomain(domFile), cfg));
      const wrappedS2 = {
        ...s2,
        async deleteProject(pid) {
          if (pid === 'p-del-fail') throw new Error('simulated store.deleteProject boom');
          return s2.deleteProject(pid);
        },
      };
      const k2 = createKernel({ store: wrappedS2 });
      const gitCalls = [];
      const svc = createLabService({
        ctx: fakeCtx, store: wrappedS2, kernel: k2,
        git: { async removeWorktree(repo, wt) { gitCalls.push({ repo, wt }); return true; } },
        runtime: null, transcript: null, orchestrator: null, auto: null, cluster: null, clusterAdmin: null,
      });
      try {
        await assert.rejects(
          () => svc.deleteProject('p-bad', { removeWorktrees: true, humanConfirmed: true, exec: humanExec }),
          (e) => e?.code === 'recovery_unknown_effect',
        );
        await assert.rejects(
          () => svc.deleteProject('p-del-fail', { removeWorktrees: true, humanConfirmed: true, exec: humanExec }),
          /simulated store\.deleteProject boom/,
        );
        assert.ok(s2.getProject('p-bad'));
        assert.ok(s2.getProject('p-del-fail'));
        assert.deepEqual(gitCalls, []);
        assert.deepEqual(fs.readFileSync(markerFile), markerBytes);
      } finally { k2.dispose(); await s2.close(); }
    }

    // 6) Normal delete with removeWorktrees:true when git.removeWorktree returns false ->
    //    NEVER bypasses Git refusal via unconditional recursive rm! Marker stays byte-intact!
    {
      const dir = path.join(root, 'git-false-no-rm');
      const domFile = path.join(dir, 'domain.json');
      const cfg = makeKernelConfig(dir);
      const repoDir = path.join(dir, 'repo');
      const wtRoot = path.join(dir, 'worktrees');
      const wtNode = path.join(wtRoot, 'n1');
      fs.mkdirSync(repoDir, { recursive: true });
      fs.mkdirSync(wtNode, { recursive: true });
      const markerFile = path.join(wtNode, 'marker.bin');
      fs.writeFileSync(markerFile, markerBytes);

      const s = await openStore(storeContext(createJsonFileDomain(domFile), cfg));
      const k = createKernel({ store: s });
      await k.executor.bootstrapProject('p', baseProject('p', { repo: { path: repoDir, worktreeRoot: wtRoot } }), {
        actor: SYSTEM,
        mutations: [nodeCreate('n1', 'p', { git: { worktreePath: wtNode } })],
      });
      const gitCalls = [];
      const svc = createLabService({
        ctx: fakeCtx, store: s, kernel: k,
        git: { async removeWorktree(repo, wt) { gitCalls.push({ repo, wt }); return false; } },
        runtime: null, transcript: null, orchestrator: null, auto: null, cluster: null, clusterAdmin: null,
      });
      try {
        const res = await svc.deleteProject('p', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
        assert.equal(res.deleted, true);
        assert.equal(res.worktreesRemoved, 0);
        assert.equal(gitCalls.length, 1);
        assert.equal(s.getProject('p'), undefined);
        assert.deepEqual(fs.readFileSync(markerFile), markerBytes, 'git.removeWorktree=false must NEVER be bypassed by recursive rm');
      } finally { k.dispose(); await s.close(); }
    }

    // 7) Real Git linked worktrees:
    //    7a) removeWorktrees:false keeps worktree & files intact with ZERO git calls.
    //    7b) removeWorktrees:true cleans real linked worktree + empty worktreeRoot cleanly.
    //    7c) Concurrent same-id project recreation during git.removeWorktree does NOT deadlock and NEVER deletes Gen 2!
    {
      const dir = path.join(root, 'real-git-clean-and-recreate');
      const repoDir = path.join(dir, 'repo');
      fs.mkdirSync(repoDir, { recursive: true });
      execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
      fs.writeFileSync(path.join(repoDir, 'README.md'), 'hello\n');
      execFileSync('git', ['add', 'README.md'], { cwd: repoDir });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

      const gitEngine = createGitEngine({
        ...fakeCtx,
        subprocess: {
          spawn({ argv, cwd, env, signal }) {
            const child = spawn(argv[0], argv.slice(1), { cwd, env: env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'] });
            const out = [];
            const err = [];
            child.stdout?.on('data', (c) => out.push(c));
            child.stderr?.on('data', (c) => err.push(c));
            const onAbort = () => { try { child.kill('SIGKILL'); } catch { /* ignore */ } };
            signal?.addEventListener('abort', onAbort, { once: true });
            const done = new Promise((resolve) => {
              child.on('error', (e) => { signal?.removeEventListener('abort', onAbort); err.push(Buffer.from(e.message)); resolve({ exitCode: null }); });
              child.on('close', (code) => { signal?.removeEventListener('abort', onAbort); resolve({ exitCode: code }); });
            });
            return {
              done,
              collected: {
                stdout: { readFrom: () => ({ text: Buffer.concat(out).toString('utf8'), lossy: false }) },
                stderr: { readFrom: () => ({ text: Buffer.concat(err).toString('utf8'), lossy: false }) },
              },
            };
          },
        },
      });
      const domFile = path.join(dir, 'domain.json');
      const cfg = makeKernelConfig(dir);
      const s = await openStore(storeContext(createJsonFileDomain(domFile), cfg));
      const k = createKernel({ store: s });
      const realAuto = createAutoController({ store: s, kernel: k, orchestrator: null, cluster: null });

      const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
      const mkWt = (worktreePath, branch) => gitEngine.ensureWorktree(
        { repo: { path: repoDir } },
        { git: { worktreePath, branch, baseCommit: baseSha } },
      );

      // 7a) Keep worktrees (removeWorktrees: false):
      const wtKeepRoot = path.join(dir, 'wt-keep');
      const wtKeep = path.join(wtKeepRoot, 'n1');
      await mkWt(wtKeep, 'exp/keep');
      fs.writeFileSync(path.join(wtKeep, 'keep.txt'), 'stay');
      await k.executor.bootstrapProject('p-keep', baseProject('p-keep', { repo: { path: repoDir, worktreeRoot: wtKeepRoot } }), {
        actor: SYSTEM,
        mutations: [nodeCreate('n1', 'p-keep', { git: { worktreePath: wtKeep, branch: 'exp/keep' } })],
      });
      const keepGitCalls = [];
      const svcKeep = createLabService({
        ctx: fakeCtx, store: s, kernel: k,
        git: { async removeWorktree(r, w) { keepGitCalls.push(w); return gitEngine.removeWorktree(r, w); } },
        runtime: null, transcript: null, orchestrator: null, auto: realAuto, cluster: null, clusterAdmin: null,
      });
      const keepRes = await svcKeep.deleteProject('p-keep', { removeWorktrees: false, humanConfirmed: true, exec: humanExec });
      assert.equal(keepRes.deleted, true);
      assert.equal(keepRes.worktreesRemoved, 0);
      assert.deepEqual(keepGitCalls, []);
      assert.equal(fs.readFileSync(path.join(wtKeep, 'keep.txt'), 'utf8'), 'stay');

      // 7b) Normal delete with removeWorktrees: true on real linked worktree:
      const wtCleanRoot = path.join(dir, 'wt-clean');
      const wtClean = path.join(wtCleanRoot, 'n1');
      await mkWt(wtClean, 'exp/clean');
      await k.executor.bootstrapProject('p-clean', baseProject('p-clean', { repo: { path: repoDir, worktreeRoot: wtCleanRoot } }), {
        actor: SYSTEM,
        mutations: [nodeCreate('n1', 'p-clean', { git: { worktreePath: wtClean, branch: 'exp/clean' } })],
      });
      const svcClean = createLabService({
        ctx: fakeCtx, store: s, kernel: k, git: gitEngine,
        runtime: null, transcript: null, orchestrator: null, auto: realAuto, cluster: null, clusterAdmin: null,
      });
      const cleanRes = await svcClean.deleteProject('p-clean', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
      assert.equal(cleanRes.deleted, true);
      assert.equal(cleanRes.worktreesRemoved, 1);
      assert.equal(fs.existsSync(wtClean), false);
      assert.equal(fs.existsSync(wtCleanRoot), false, 'empty worktreeRoot removed cleanly via rmdir');

      // 7c) Same-id recreation DURING post-delete git.removeWorktree -> zero deadlock, Gen 2 untouched!
      const wtGenRoot = path.join(dir, 'wt-gen');
      const wt1 = path.join(wtGenRoot, 'n1');
      const wt2 = path.join(wtGenRoot, 'n2');
      await mkWt(wt1, 'exp/gen1-n1');
      await mkWt(wt2, 'exp/gen1-n2');
      await k.executor.bootstrapProject('p-gen', baseProject('p-gen', { repo: { path: repoDir, worktreeRoot: wtGenRoot } }), {
        actor: SYSTEM,
        mutations: [
          nodeCreate('n1', 'p-gen', { git: { worktreePath: wt1, branch: 'exp/gen1-n1' } }),
          nodeCreate('n2', 'p-gen', { git: { worktreePath: wt2, branch: 'exp/gen1-n2' } }),
        ],
      });
      const gen2Marker = path.join(wt2, 'gen2-marker.bin');
      const genCalls = [];
      const svcGen = createLabService({
        ctx: fakeCtx, store: s, kernel: k,
        git: {
          async removeWorktree(r, w) {
            genCalls.push(w);
            const removed = await gitEngine.removeWorktree(r, w);
            if (w === wt1) {
              // Concurrent caller recreates project 'p-gen' (Generation 2!) reusing wtGenRoot & wt2!
              fs.writeFileSync(gen2Marker, markerBytes);
              const reborn = await k.executor.bootstrapProject('p-gen', baseProject('p-gen', { repo: { path: repoDir, worktreeRoot: wtGenRoot } }), {
                actor: SYSTEM,
                mutations: [nodeCreate('n2', 'p-gen', { title: 'gen2-node', git: { worktreePath: wt2, branch: 'exp/gen1-n2' } })],
              });
              assert.equal(reborn.ok, true);
            }
            return removed;
          },
        },
        runtime: null, transcript: null, orchestrator: null, auto: realAuto, cluster: null, clusterAdmin: null,
      });
      try {
        const genRes = await svcGen.deleteProject('p-gen', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
        assert.equal(genRes.deleted, true);
        assert.equal(genRes.worktreesRemoved, 1, 'only Gen 1 wt1 removed; Gen 2 wt2 skipped');
        assert.deepEqual(genCalls, [wt1]);
        assert.equal(s.getNode('p-gen', 'n2')?.title, 'gen2-node');
        assert.deepEqual(fs.readFileSync(gen2Marker), markerBytes, 'recreated Gen 2 worktree must remain untouched');
      } finally { realAuto.dispose?.(); k.dispose(); await s.close(); }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1n (Batch 3c-1-r2 #2): Real createHostBudget + createHostBudgetWriter +
// createBudgetBroker(createLocalPoolBroker) single-slot/single-GPU stale start
// releases & finalizes its own unlaunched binding so another node gets granted,
// while active claim/running/foreign-node bindings remain strictly protected.
// ---------------------------------------------------------------------------
test('T1n. Dispatch envelope settles own unlaunched budget-broker binding on stale rejection while still protecting active and foreign bindings', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r2-t1n-'));
  try {
    const domainFile = path.join(root, 'domain.json');
    const cfg = makeKernelConfig(root);
    const store = await openStore(storeContext(createJsonFileDomain(domainFile), cfg));
    const kernel = createKernel({ store });
    await kernel.executor.bootstrapProject('p', baseProject('p', {
      config: { maxRunningNodes: 1, resourcePools: { gpu: 1 } },
    }), {
      actor: SYSTEM,
      mutations: [
        nodeCreate('n1', 'p', { needs: { gpu: 1 } }),
        nodeCreate('n2', 'p', { needs: { gpu: 1 } }),
      ],
    });
    kernel.load('p');

    try {
      const budget = createHostBudget({
        readProject: (pid) => store.getProject(pid),
        readNodes: (pid) => store.listNodes(pid),
        readNode: (pid, nid) => store.getNode(pid, nid),
        commitReservation: createHostBudgetWriter({ store, kernel }),
        clock: () => 1_000,
      });
      const rawLocal = createLocalPoolBroker({
        limits: () => ({ maxRunningNodes: 1, resourcePools: { gpu: 1 } }),
        clock: () => 1_000,
      });
      const budgetBroker = createBudgetBroker({
        raw: rawLocal,
        budget,
        readNode: (pid, nid) => store.getNode(pid, nid),
        clock: () => 1_000,
      });
      const releaseCalls = [];
      const finalizeCalls = [];
      const trackedBroker = {
        ...budgetBroker,
        async release(leaseId) {
          releaseCalls.push(leaseId);
          return budgetBroker.release(leaseId);
        },
        async finalizeRelease(leaseId) {
          finalizeCalls.push(leaseId);
          return budgetBroker.finalizeRelease(leaseId);
        },
      };
      const brokers = new Map([['local-pool', trackedBroker]]);
      const launches = [];
      const envelope = createDispatchEnvelope({
        projectId: 'p',
        executor: kernel.executor,
        projection: kernel.projection,
        brokers,
        launcher: {
          async start(pid, nid, { lease }) {
            launches.push({ pid, nid, leaseId: lease.leaseId });
            return { startOutcome: { status: 'started' } };
          },
        },
        clock: () => 2_000,
      });

      // 1) Acquire real budget-bound lease on n1 (state:'bound', effectStarted:false, no claim):
      const g1 = await trackedBroker.acquire({ requestId: 'p:n1:0', projectId: 'p', nodeId: 'n1', resources: { gpu: 1 } });
      assert.equal(g1.status, 'granted');
      assert.equal(store.getNode('p', 'n1').hostBudgetReservation?.state, 'bound');
      assert.equal(store.getNode('p', 'n1').hostBudgetReservation?.effectStarted, false);
      assert.equal(budget.snapshot('p').slotsUsed, 1);

      // 1a) Foreign-node misuse BEFORE claim: n2 submits n1's bound lease -> MUST NOT release n1's reservation!
      const foreignPreClaim = await envelope.submit(DISPATCHER, {
        kind: 'start',
        nodeId: 'n2',
        basis: kernel.projection.getNode('p', 'n2').rev,
        reason: 'foreign misuse of n1 bound lease',
        lease: g1.lease,
      });
      assert.equal(foreignPreClaim.ok, false);
      assert.equal(foreignPreClaim.code, 'lease_invalid');
      assert.deepEqual(releaseCalls, [], 'foreign node must NOT release n1 unlaunched budget binding');
      assert.equal(await rawLocal.verify(g1.lease, { projectId: 'p', nodeId: 'n1' }), true);
      assert.equal(budget.snapshot('p').slotsUsed, 1);

      // 1b) Legal node.update edits n1.title -> grant.basis becomes stale!
      const editRes = await kernel.executor.commit('p', {
        actor: HUMAN,
        mutations: [{ op: 'node.update', nodeId: 'n1', set: { title: 'edited-title' } }],
      });
      assert.equal(editRes.ok, true);
      assert.ok(kernel.projection.getNode('p', 'n1').rev > g1.basis);

      // Submit n1's own start decision with stale basis -> MUST reject stale, release AND finalize, freeing slot & GPU!
      const staleRes = await envelope.submit(DISPATCHER, {
        kind: 'start',
        nodeId: 'n1',
        basis: g1.basis,
        reason: 'normal stale start',
        lease: g1.lease,
        idempotencyKey: 'start:p:n1:0',
      });
      assert.equal(staleRes.ok, false);
      assert.equal(staleRes.code, 'stale');
      assert.equal(launches.length, 0);
      assert.deepEqual(releaseCalls, [g1.lease.leaseId]);
      assert.deepEqual(finalizeCalls, [g1.lease.leaseId]);
      assert.equal(await rawLocal.verify(g1.lease, { projectId: 'p', nodeId: 'n1' }), false);
      assert.equal(store.getNode('p', 'n1').hostBudgetReservation, undefined);
      assert.equal(budget.snapshot('p').slotsUsed, 0);
      assert.equal(budget.snapshot('p').quotaUsed.gpu ?? 0, 0);

      // 2) Immediately acquire for n2 -> MUST get granted (NOT queued/HOST_SLOTS)!
      const g2 = await trackedBroker.acquire({ requestId: 'p:n2:0', projectId: 'p', nodeId: 'n2', resources: { gpu: 1 } });
      assert.equal(g2.status, 'granted');
      const start2 = await envelope.submit(DISPATCHER, {
        kind: 'start',
        nodeId: 'n2',
        basis: g2.basis,
        reason: 'start n2',
        lease: g2.lease,
        idempotencyKey: 'start:p:n2:0',
      });
      assert.equal(start2.ok, true);
      assert.equal(launches.length, 1);

      // 3) Now n2 is LIVE (claimed, then running) -> replay & foreign misuse MUST NOT release or finalize!
      const relBefore = releaseCalls.length;
      const finBefore = finalizeCalls.length;
      const envFresh = createDispatchEnvelope({
        projectId: 'p',
        executor: kernel.executor,
        projection: kernel.projection,
        brokers,
        launcher: { async start() { launches.push({ unexpected: true }); } },
        clock: () => 3_000,
      });
      const dupClaimed = await envFresh.submit(DISPATCHER, {
        kind: 'start',
        nodeId: 'n2',
        basis: g2.basis,
        reason: 'replay active n2',
        lease: g2.lease,
        idempotencyKey: 'start:p:n2:0',
      });
      assert.equal(dupClaimed.ok, false);
      assert.equal(dupClaimed.code, 'not_runnable');
      assert.equal(releaseCalls.length, relBefore);
      assert.equal(finalizeCalls.length, finBefore);
      assert.equal(await rawLocal.verify(g2.lease, { projectId: 'p', nodeId: 'n2' }), true);
      assert.equal(budget.snapshot('p').slotsUsed, 1);
      assert.equal((await trackedBroker.acquire({ requestId: 'p:n1:wait', projectId: 'p', nodeId: 'n1', resources: { gpu: 1 } })).status, 'queued');

      // Transition n2 to running with lease -> replay still preserves slot & lease!
      await kernel.executor.commit('p', {
        actor: SYSTEM,
        mutations: [{ op: 'node.transition', nodeId: 'n2', to: 'running', set: { lease: structuredClone(g2.lease) } }],
      });
      const dupRunning = await envFresh.submit(DISPATCHER, {
        kind: 'start',
        nodeId: 'n2',
        basis: g2.basis,
        reason: 'replay running n2',
        lease: g2.lease,
        idempotencyKey: 'start:p:n2:0',
      });
      assert.equal(dupRunning.ok, false);
      assert.equal(dupRunning.code, 'not_runnable');
      assert.equal(releaseCalls.length, relBefore);
      assert.equal(finalizeCalls.length, finBefore);
      assert.equal(await rawLocal.verify(g2.lease, { projectId: 'p', nodeId: 'n2' }), true);
      assert.equal(budget.snapshot('p').slotsUsed, 1);
      assert.equal(launches.length, 1);
    } finally {
      kernel.dispose();
      await store.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1o (Batch 3c-1-r2 #3): Unified commit & recovery effect validation tested
// through REAL commit() + crash-reopen fault injection (not just hand-built rows).
// ---------------------------------------------------------------------------
test('T1o. Commit and recovery enforce unified effect rules: prohibited projectId mutations reject with zero events before append, while empty projectId on run/cycle recovers cleanly', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r2-t1o-'));
  try {
    const domainFile = path.join(root, 'domain.json');
    const cfg = makeKernelConfig(root);
    const s1 = await openStore(storeContext(createJsonFileDomain(domainFile), cfg));
    let failSaveProject = false;
    const wrappedS1 = {
      ...s1,
      async saveProject(project) {
        if (failSaveProject) {
          failSaveProject = false;
          throw new Error('simulated crash before saveProject');
        }
        return s1.saveProject(project);
      },
    };
    const k1 = createKernel({ store: wrappedS1 });
    await k1.executor.bootstrapProject('p', baseProject('p'), {
      actor: SYSTEM,
      mutations: [nodeCreate('n1', 'p', { title: 'v1' })],
    });
    k1.load('p');

    // 1) Prohibited identity mutations via REAL multi-mutation commit():
    //    MUST reject atomically BEFORE first appendEvent with ZERO physical/confirmed events!
    for (const [label, badMut] of [
      ['unset-projectId', { op: 'node.update', nodeId: 'n1', unset: ['projectId'] }],
      ['set-empty-projectId', { op: 'node.update', nodeId: 'n1', set: { projectId: '' } }],
      ['set-null-projectId', { op: 'node.update', nodeId: 'n1', set: { projectId: null } }],
    ]) {
      const res = await k1.executor.commit('p', {
        actor: HUMAN,
        mutations: [nodeCreate(`n-never-${label}`, 'p'), badMut],
      });
      assert.equal(res.ok, false, `${label} must be rejected at commit time`);
      assert.equal(res.code, 'protected_field', `${label} code`);
      assert.equal(s1.getNode('p', `n-never-${label}`), undefined, `${label}: earlier mutation in batch must not land`);
      assert.equal(s1.getProject('p').counters.eventSeq, 1, `${label}: eventSeq unchanged`);
      assert.deepEqual(s1.readEventsAfter('p', 1), [], `${label}: ZERO unconfirmed events written`);
    }

    // Foreign projectId on node.update still throws storage_ownership_conflict with ZERO events!
    await assert.rejects(
      () => k1.executor.commit('p', {
        actor: HUMAN,
        mutations: [nodeCreate('n-never-foreign', 'p'), { op: 'node.update', nodeId: 'n1', set: { projectId: 'other-p' } }],
      }),
      (e) => e?.code === 'storage_ownership_conflict',
    );
    assert.deepEqual(s1.readEventsAfter('p', 1), []);

    // 2) Legacy empty-string projectId on run.put + omitted projectId on cycle.put through REAL commit()
    //    followed by crash before saveProject -> cold reopen MUST recover cleanly (never permanent corrupt tail)!
    failSaveProject = true;
    await assert.rejects(
      () => k1.executor.commit('p', {
        actor: SYSTEM,
        mutations: [
          { op: 'run.put', run: { id: 'run-empty-pid', projectId: '', role: 'gc', status: 'completed', startedAt: 10 } },
          { op: 'cycle.put', cycle: { id: 'cyc-empty-pid', projectId: '', trigger: 'manual', startedAt: 20 } },
        ],
      }),
      /simulated crash before saveProject/,
    );
    k1.dispose();
    await s1.close();

    // Cold reopen: lazy recovery on next legal commit MUST succeed and advance seq cleanly!
    const s2 = await openStore(storeContext(createJsonFileDomain(domainFile), cfg));
    const k2 = createKernel({ store: s2 });
    k2.load('p');
    try {
      const next = await k2.executor.commit('p', {
        actor: HUMAN,
        mutations: [{ op: 'node.update', nodeId: 'n1', set: { title: 'after-empty-pid-recovery' } }],
      });
      assert.equal(next.ok, true);
      assert.equal(next.revision, 3);
      assert.equal(s2.getRun('p', 'run-empty-pid')?.status, 'completed');
      assert.equal(s2.getCycle('p', 'cyc-empty-pid')?.trigger, 'manual');
      assert.equal(s2.getNode('p', 'n1')?.title, 'after-empty-pid-recovery');
      assert.equal(s2.getProject('p').counters.eventSeq, 4);
      assert.deepEqual(k2.projection.checkConsistency('p'), []);
    } finally {
      k2.dispose();
      await s2.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1p (Batch 3c-1-r2 #4): Mutating caller input objects (event.record.data,
// eventData, evidence, unset) after commit NEVER pollutes in-memory hot
// idempotency replay, bus, public history, or cold reopen.
// ---------------------------------------------------------------------------
test('T1p. Mutating caller input data, eventData, evidence, or unset after commit never pollutes hot replay, bus, public history, or cold reopen', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r2-t1p-'));
  try {
    const domainFile = path.join(root, 'domain.json');
    const cfg = makeKernelConfig(root);
    const s1 = await openStore(storeContext(createJsonFileDomain(domainFile), cfg));
    const k1 = createKernel({ store: s1 });
    await k1.executor.bootstrapProject('p', baseProject('p'), {
      actor: SYSTEM,
      mutations: [nodeCreate('n1', 'p', { title: 'v1', summary: 'old-sum' })],
    });
    k1.load('p');

    const inputData = { nested: { msg: 'original' } };
    const inputEvidence = [{ value: 'ev' }];
    const r1 = await k1.executor.commit('p', {
      actor: HUMAN,
      idempotencyKey: 'k-input-evrec',
      evidence: inputEvidence,
      mutations: [{ op: 'event.record', type: 'audit/note', data: inputData }],
    });
    assert.equal(r1.ok, true);

    const inputEventData = { nested: { tag: 'v1-tag' } };
    const inputUnset = ['summary'];
    const r2 = await k1.executor.commit('p', {
      actor: HUMAN,
      idempotencyKey: 'k-input-evdata',
      mutations: [{ op: 'node.update', nodeId: 'n1', set: { title: 'v2' }, unset: inputUnset, eventData: inputEventData }],
    });
    assert.equal(r2.ok, true);

    // Mutate ONLY caller input objects — DO NOT touch return values r1 / r2!
    inputData.nested.msg = 'modified';
    inputEvidence[0].value = 'modified';
    inputEventData.nested.tag = 'modified';
    inputUnset.push('title');

    // First return values stay clean:
    assert.equal(r1.events[0].data.nested.msg, 'original');
    assert.equal(r1.events[0].evidence[0].value, 'ev');
    assert.equal(r2.events[0].data.nested.tag, 'v1-tag');
    assert.deepEqual(r2.events[0].effects[0].unset, ['summary']);

    // Hot in-memory idempotency replays stay clean:
    const hot1 = await k1.executor.commit('p', {
      actor: HUMAN,
      idempotencyKey: 'k-input-evrec',
      mutations: [{ op: 'event.record', type: 'audit/note', data: { ignored: true } }],
    });
    const hot2 = await k1.executor.commit('p', {
      actor: HUMAN,
      idempotencyKey: 'k-input-evdata',
      mutations: [{ op: 'node.update', nodeId: 'n1', set: { title: 'ignored' } }],
    });
    assert.equal(hot1.replayed, true);
    assert.equal(hot1.events[0].data.nested.msg, 'original');
    assert.equal(hot1.events[0].evidence[0].value, 'ev');
    assert.equal(hot2.replayed, true);
    assert.equal(hot2.events[0].data.nested.tag, 'v1-tag');
    assert.deepEqual(hot2.events[0].effects[0].unset, ['summary']);

    // Public confirmed history stays clean:
    const hist = s1.listEvents('p', 0);
    const ev1 = hist.find((e) => e.type === 'audit/note');
    const ev2 = hist.find((e) => e.seq === r2.events[0].seq);
    assert.equal(ev1.data.nested.msg, 'original');
    assert.equal(ev1.evidence[0].value, 'ev');
    assert.equal(ev2.data.nested.tag, 'v1-tag');
    assert.deepEqual(ev2.effects[0].unset, ['summary']);

    k1.dispose();
    await s1.close();

    // Cold reopen replay matches first & hot replays identically:
    const s2 = await openStore(storeContext(createJsonFileDomain(domainFile), cfg));
    const k2 = createKernel({ store: s2 });
    try {
      const cold1 = await k2.executor.commit('p', {
        actor: HUMAN,
        idempotencyKey: 'k-input-evrec',
        mutations: [{ op: 'event.record', type: 'audit/note', data: {} }],
      });
      const cold2 = await k2.executor.commit('p', {
        actor: HUMAN,
        idempotencyKey: 'k-input-evdata',
        mutations: [{ op: 'node.update', nodeId: 'n1', set: { title: 'ignored' } }],
      });
      assert.equal(cold1.replayed, true);
      assert.equal(cold1.events[0].data.nested.msg, 'original');
      assert.equal(cold1.events[0].evidence[0].value, 'ev');
      assert.equal(cold2.replayed, true);
      assert.equal(cold2.events[0].data.nested.tag, 'v1-tag');
      assert.deepEqual(cold2.events[0].effects[0].unset, ['summary']);
    } finally {
      k2.dispose();
      await s2.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Shared real subprocess Git ctx helper for Batch 3c-1-r3 Git tests
// ---------------------------------------------------------------------------
function makeRealGitEngine() {
  return createGitEngine({
    effect: () => {},
    get: () => null,
    logger: { info() {}, warn() {} },
    subprocess: {
      spawn({ argv, cwd, env, signal }) {
        const child = spawn(argv[0], argv.slice(1), { cwd, env: env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'] });
        const out = [];
        const err = [];
        child.stdout?.on('data', (c) => out.push(c));
        child.stderr?.on('data', (c) => err.push(c));
        const onAbort = () => { try { child.kill('SIGKILL'); } catch { /* ignore */ } };
        signal?.addEventListener('abort', onAbort, { once: true });
        const done = new Promise((resolve) => {
          child.on('error', (e) => { signal?.removeEventListener('abort', onAbort); err.push(Buffer.from(e.message)); resolve({ exitCode: null }); });
          child.on('close', (code) => { signal?.removeEventListener('abort', onAbort); resolve({ exitCode: code }); });
        });
        return {
          done,
          collected: {
            stdout: { readFrom: () => ({ text: Buffer.concat(out).toString('utf8'), lossy: false }) },
            stderr: { readFrom: () => ({ text: Buffer.concat(err).toString('utf8'), lossy: false }) },
          },
        };
      },
    },
  });
}

function initTempGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'init\n');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
}

// ---------------------------------------------------------------------------
// T1q (Batch 3c-1-r3 #1): Same-ID project recreation windows A & B:
// - Window A: delete + recreate with identical id/revision/createdAt/paths while
//   old deleteProject is awaiting auto.stop -> old request rejects stale_basis,
//   new generation records, worktree, and marker stay intact.
// - Window B: concurrent bootstrapProject on the SAME worktree path while
//   git.removeWorktree is paused on a deferred rejects `path_cleanup_in_progress`
//   (no deadlock, no takeover-then-wipe), while a DIFFERENT path recreates
//   concurrently without deadlock; belt-and-suspenders beforeRemove also protects.
// ---------------------------------------------------------------------------
test('T1q. service.deleteProject closes same-id recreation windows during auto.stop (epoch CAS) and during in-flight git.removeWorktree (active path barrier)', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r3-t1q-'));
  const fakeCtx = { effect: () => {}, get: () => null, logger: { info() {}, warn() {} } };
  const humanExec = { kind: 'human', id: 'human-op' };
  const markerGen2 = Buffer.from('GEN2-MARKER-MUST-SURVIVE\n');
  try {
    // --- Window A: concurrent delete + recreate with IDENTICAL id/rev/createdAt/paths during auto.stop ---
    {
      const dir = path.join(root, 'window-a');
      const repoDir = path.join(dir, 'repo');
      const baseSha = initTempGitRepo(repoDir);
      const gitEngine = makeRealGitEngine();
      const wtRoot = path.join(dir, 'wt-a');
      const wtPath = path.join(wtRoot, 'n1');
      await gitEngine.ensureWorktree({ repo: { path: repoDir } }, { git: { worktreePath: wtPath, branch: 'exp/a', baseCommit: baseSha } });

      const domFile = path.join(dir, 'domain.json');
      const cfg = makeKernelConfig(dir);
      const s = await openStore(storeContext(createJsonFileDomain(domFile), cfg));
      const k = createKernel({ store: s });
      const fixedCreatedAt = 123_456;
      await k.executor.bootstrapProject('p', baseProject('p', {
        createdAt: fixedCreatedAt,
        repo: { path: repoDir, worktreeRoot: wtRoot },
      }), {
        actor: SYSTEM,
        mutations: [nodeCreate('n1', 'p', { title: 'gen1', git: { worktreePath: wtPath, branch: 'exp/a' } })],
      });
      k.load('p');

      let autoEntered;
      let releaseAuto;
      const autoEnteredP = new Promise((r) => { autoEntered = r; });
      const autoGateP = new Promise((r) => { releaseAuto = r; });
      const gitCalls = [];
      const svc = createLabService({
        ctx: fakeCtx,
        store: s,
        kernel: k,
        git: {
          verifyWorktree: gitEngine.verifyWorktree,
          async removeWorktree(r, w, o) { gitCalls.push(w); return gitEngine.removeWorktree(r, w, o); },
        },
        runtime: null,
        transcript: null,
        orchestrator: null,
        auto: {
          async stop() {
            autoEntered();
            await autoGateP;
          },
        },
        cluster: null,
        clusterAdmin: null,
      });

      try {
        const oldDelP = svc.deleteProject('p', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
        await autoEnteredP;

        // Delete Gen 1 and recreate Gen 2 with IDENTICAL id, revision=1, createdAt, and paths!
        const directDel = await k.executor.deleteProject('p', { actor: SYSTEM });
        assert.equal(directDel.ok, true);
        const reborn = await k.executor.bootstrapProject('p', baseProject('p', {
          createdAt: fixedCreatedAt,
          repo: { path: repoDir, worktreeRoot: wtRoot },
        }), {
          actor: SYSTEM,
          mutations: [nodeCreate('n1', 'p', { title: 'gen2-identical-meta', git: { worktreePath: wtPath, branch: 'exp/a' } })],
        });
        assert.equal(reborn.ok, true);
        assert.equal(reborn.revision, 1);
        const markerFile = path.join(wtPath, 'gen2.marker');
        fs.writeFileSync(markerFile, markerGen2);

        releaseAuto();
        await assert.rejects(() => oldDelP, (e) => e?.code === 'stale_basis' && e?.status === 409);

        assert.equal(s.getProject('p')?.createdAt, fixedCreatedAt);
        assert.equal(s.getNode('p', 'n1')?.title, 'gen2-identical-meta');
        assert.deepEqual(gitCalls, [], 'old request must NOT invoke git.removeWorktree after generation change');
        assert.deepEqual(fs.readFileSync(markerFile), markerGen2);
      } finally { k.dispose(); await s.close(); }
    }

    // --- Window B: deferred pause inside git.removeWorktree BEFORE Git removes wtB ---
    {
      const dir = path.join(root, 'window-b');
      const repoDir = path.join(dir, 'repo');
      const baseSha = initTempGitRepo(repoDir);
      const gitEngine = makeRealGitEngine();
      const wtRoot = path.join(dir, 'wt-b');
      const wtSame = path.join(wtRoot, 'n1');
      const wtDiff = path.join(dir, 'wt-other', 'n-diff');
      await gitEngine.ensureWorktree({ repo: { path: repoDir } }, { git: { worktreePath: wtSame, branch: 'exp/b1', baseCommit: baseSha } });
      await gitEngine.ensureWorktree({ repo: { path: repoDir } }, { git: { worktreePath: wtDiff, branch: 'exp/b2', baseCommit: baseSha } });

      const domFile = path.join(dir, 'domain.json');
      const cfg = makeKernelConfig(dir);
      const s = await openStore(storeContext(createJsonFileDomain(domFile), cfg));
      const k = createKernel({ store: s });
      await k.executor.bootstrapProject('p', baseProject('p', {
        repo: { path: repoDir, worktreeRoot: wtRoot },
      }), {
        actor: SYSTEM,
        mutations: [nodeCreate('n1', 'p', { title: 'gen1', git: { worktreePath: wtSame, branch: 'exp/b1' } })],
      });
      k.load('p');

      let removeEntered;
      let releaseRemove;
      const removeEnteredP = new Promise((r) => { removeEntered = r; });
      const removeGateP = new Promise((r) => { releaseRemove = r; });

      const svc = createLabService({
        ctx: fakeCtx,
        store: s,
        kernel: k,
        git: {
          verifyWorktree: gitEngine.verifyWorktree,
          async removeWorktree(r, w, o) {
            removeEntered();
            await removeGateP;
            return gitEngine.removeWorktree(r, w, o);
          },
        },
        runtime: null,
        transcript: null,
        orchestrator: null,
        auto: null,
        cluster: null,
        clusterAdmin: null,
      });

      try {
        const delP = svc.deleteProject('p', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
        await removeEnteredP;

        // B1: Attempting to bootstrap a new project claiming the SAME worktree path `wtSame`
        //     while `git.removeWorktree` is in flight MUST fail closed without deadlock!
        const collideBoot = await k.executor.bootstrapProject('p', baseProject('p', {
          repo: { path: repoDir, worktreeRoot: wtRoot },
        }), {
          actor: SYSTEM,
          mutations: [nodeCreate('n1', 'p', { title: 'reborn-collide', git: { worktreePath: wtSame, branch: 'exp/b1' } })],
        });
        assert.equal(collideBoot.ok, false);
        assert.equal(collideBoot.code, 'path_cleanup_in_progress');
        assert.equal(s.getProject('p'), undefined, 'rejected bootstrap must leave zero skeleton');

        // B2: Concurrent bootstrap on a DIFFERENT worktree path MUST succeed with ZERO deadlock!
        const diffMarker = path.join(wtDiff, 'diff.marker');
        fs.writeFileSync(diffMarker, markerGen2);
        const diffBoot = await k.executor.bootstrapProject('p', baseProject('p', {
          repo: { path: repoDir, worktreeRoot: path.join(dir, 'wt-other') },
        }), {
          actor: SYSTEM,
          mutations: [nodeCreate('n-diff', 'p', { title: 'reborn-diff', git: { worktreePath: wtDiff, branch: 'exp/b2' } })],
        });
        assert.equal(diffBoot.ok, true);

        // Even after Gen 2 exists on wt-other, trying to attach a node to `wtSame` mid-cleanup rejects!
        const collideCommit = await k.executor.commit('p', {
          actor: SYSTEM,
          mutations: [nodeCreate('n-same-late', 'p', { git: { worktreePath: wtSame, branch: 'exp/b1' } })],
        });
        assert.equal(collideCommit.ok, false);
        assert.equal(collideCommit.code, 'path_cleanup_in_progress');

        // Release old removeWorktree -> because Gen 2 shares `repoDir` under same `p`, `beforeRemove`
        // safely protects against any collision; wtDiff and its marker stay 100% intact!
        releaseRemove();
        const delRes = await delP;
        assert.equal(delRes.deleted, true);
        assert.equal(s.getNode('p', 'n-diff')?.title, 'reborn-diff');
        assert.deepEqual(fs.readFileSync(diffMarker), markerGen2);

        // Once cleanup finishes, guard is released so attaching wtSame works again!
        if (!fs.existsSync(wtSame)) {
          await gitEngine.ensureWorktree({ repo: { path: repoDir } }, { git: { worktreePath: wtSame, branch: 'exp/b1-reborn', baseCommit: baseSha } });
        }
        const afterCleanup = await k.executor.commit('p', {
          actor: SYSTEM,
          mutations: [nodeCreate('n-after', 'p', { git: { worktreePath: wtSame, branch: 'exp/b1-reborn' } })],
        });
        assert.equal(afterCleanup.ok, true);
      } finally { k.dispose(); await s.close(); }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1r (Batch 3c-1-r3 #2): Real OS path boundary validation:
// - Symlink traversal `owned/via/../n` -> `other/n` (where `owned/via -> other/sub`)
//   must NOT touch `other/n` (both standalone and when live project `other` has a
//   running node on `other/n`).
// - Missing `worktreeRoot` must NOT remove worktrees outside a trusted root.
// - Node branch mismatch (`exp/p/n` vs actual `private/manual`) must NOT remove.
// - Real linked worktree inside trusted `worktreeRoot` on expected branch removes
//   cleanly without touching main repo.
// ---------------------------------------------------------------------------
test('T1r. service.deleteProject enforces OS symlink resolution, trusted worktreeRoot, expected branch, and live sibling project ownership before removing worktrees', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r3-t1r-'));
  const fakeCtx = { effect: () => {}, get: () => null, logger: { info() {}, warn() {} } };
  const humanExec = { kind: 'human', id: 'human-op' };
  const marker = Buffer.from('PROTECTED-WORKTREE-MARKER\n');
  try {
    const repoDir = path.join(root, 'repo');
    const baseSha = initTempGitRepo(repoDir);
    const gitEngine = makeRealGitEngine();

    // Create sibling project directory `other/` with real linked worktree `other/n` AND `other/sub`,
    // plus deleted project root `owned/` with symlink `owned/via -> other/sub`.
    const otherRoot = path.join(root, 'other');
    const otherWt = path.join(otherRoot, 'n');
    const otherSub = path.join(otherRoot, 'sub');
    fs.mkdirSync(otherSub, { recursive: true });
    await gitEngine.ensureWorktree({ repo: { path: repoDir } }, { git: { worktreePath: otherWt, branch: 'exp/other/n', baseCommit: baseSha } });
    const otherMarker = path.join(otherWt, 'untracked.marker');
    fs.writeFileSync(otherMarker, marker);

    const ownedRoot = path.join(root, 'owned');
    fs.mkdirSync(ownedRoot, { recursive: true });
    fs.symlinkSync(otherSub, path.join(ownedRoot, 'via'));
    // Must NOT use path.join(..., 'via', '..', 'n'), which lexically collapses `via/..`!
    const realpathNative = fs.realpathSync.native ?? fs.realpathSync;
    const symlinkEscapePath = `${ownedRoot}/via/../n`;
    assert.equal(realpathNative(symlinkEscapePath), realpathNative(otherWt), 'OS target of owned/via/../n must be other/n');
    assert.notEqual(path.resolve(symlinkEscapePath), realpathNative(otherWt), 'lexical path must differ from real OS target');

    // POSIX backslash counterexamples: real registered worktree `owned/x/n` must NEVER
    // be deleted by non-existent direct `owned/x\n` or symlink `owned/via-bs -> x\n`.
    const bsRealWt = path.join(ownedRoot, 'x', 'n');
    const bsMarker = path.join(bsRealWt, 'bs-protected.marker');
    let bsDirectPath = null;
    let bsLinkPath = null;
    if (process.platform !== 'win32') {
      await gitEngine.ensureWorktree({ repo: { path: repoDir } }, { git: { worktreePath: bsRealWt, branch: 'exp/p/bs-n', baseCommit: baseSha } });
      fs.writeFileSync(bsMarker, marker);
      bsDirectPath = `${ownedRoot}/x${String.fromCharCode(92)}n`;
      bsLinkPath = `${ownedRoot}/via-bs`;
      fs.symlinkSync(`x${String.fromCharCode(92)}n`, bsLinkPath);
      assert.equal(fs.existsSync(bsDirectPath), false, 'literal backslash path must not exist');
      assert.equal(fs.existsSync(bsLinkPath), false, 'symlink targeting literal backslash path must be dangling');
    }

    // Create outside worktree (for missing worktreeRoot test)
    const outsideWt = path.join(root, 'outside', 'wt');
    await gitEngine.ensureWorktree({ repo: { path: repoDir } }, { git: { worktreePath: outsideWt, branch: 'exp/outside', baseCommit: baseSha } });
    const outsideMarker = path.join(outsideWt, 'outside.marker');
    fs.writeFileSync(outsideMarker, marker);

    // Create wrong-branch worktree (actually checked out on `private/manual` while node claims `exp/p/n`)
    const wrongBranchRoot = path.join(root, 'wb-root');
    const wrongBranchWt = path.join(wrongBranchRoot, 'n1');
    await gitEngine.ensureWorktree({ repo: { path: repoDir } }, { git: { worktreePath: wrongBranchWt, branch: 'private/manual', baseCommit: baseSha } });
    const wrongBranchMarker = path.join(wrongBranchWt, 'manual.marker');
    fs.writeFileSync(wrongBranchMarker, marker);

    // Create valid linked worktree for positive control
    const goodRoot = path.join(root, 'good-root');
    const goodWt = path.join(goodRoot, 'n1');
    await gitEngine.ensureWorktree({ repo: { path: repoDir } }, { git: { worktreePath: goodWt, branch: 'exp/good/n1', baseCommit: baseSha } });

    const domFile = path.join(root, 'domain.json');
    const cfg = makeKernelConfig(root);
    const s = await openStore(storeContext(createJsonFileDomain(domFile), cfg));
    const k = createKernel({ store: s });

    // Live sibling project `other` with a RUNNING node pointing at `other/n`:
    await k.executor.bootstrapProject('other', baseProject('other', { repo: { path: repoDir, worktreeRoot: otherRoot } }), {
      actor: SYSTEM,
      mutations: [
        nodeCreate('n-other', 'other', { git: { worktreePath: otherWt, branch: 'exp/other/n' } }),
        { op: 'node.transition', nodeId: 'n-other', to: 'running' },
      ],
    });
    // Project 1: symlink escape `owned/via/../n` -> OS target `other/n`!
    await k.executor.bootstrapProject('p-sym', baseProject('p-sym', { repo: { path: repoDir, worktreeRoot: ownedRoot } }), {
      actor: SYSTEM,
      mutations: [nodeCreate('n1', 'p-sym', { git: { worktreePath: symlinkEscapePath, branch: 'exp/other/n' } })],
    });
    // Project 2: missing worktreeRoot pointing to `outside/wt`!
    await k.executor.bootstrapProject('p-noroot', baseProject('p-noroot', { repo: { path: repoDir } }), {
      actor: SYSTEM,
      mutations: [nodeCreate('n1', 'p-noroot', { git: { worktreePath: outsideWt, branch: 'exp/outside' } })],
    });
    // Project 3: wrong branch (`exp/p/n` vs actual `private/manual`)!
    await k.executor.bootstrapProject('p-wrongbranch', baseProject('p-wrongbranch', { repo: { path: repoDir, worktreeRoot: wrongBranchRoot } }), {
      actor: SYSTEM,
      mutations: [nodeCreate('n1', 'p-wrongbranch', { git: { worktreePath: wrongBranchWt, branch: 'exp/p/n' } })],
    });
    // Project 4: valid linked worktree positive control!
    await k.executor.bootstrapProject('p-good', baseProject('p-good', { repo: { path: repoDir, worktreeRoot: goodRoot } }), {
      actor: SYSTEM,
      mutations: [nodeCreate('n1', 'p-good', { git: { worktreePath: goodWt, branch: 'exp/good/n1' } })],
    });
    if (process.platform !== 'win32') {
      // Project 5a: POSIX literal backslash in direct worktreePath
      await k.executor.bootstrapProject('p-bs-direct', baseProject('p-bs-direct', { repo: { path: repoDir, worktreeRoot: ownedRoot } }), {
        actor: SYSTEM,
        mutations: [nodeCreate('n1', 'p-bs-direct', { git: { worktreePath: bsDirectPath, branch: 'exp/p/bs-n' } })],
      });
      // Project 5b: POSIX literal backslash in symlink target
      await k.executor.bootstrapProject('p-bs-link', baseProject('p-bs-link', { repo: { path: repoDir, worktreeRoot: ownedRoot } }), {
        actor: SYSTEM,
        mutations: [nodeCreate('n1', 'p-bs-link', { git: { worktreePath: bsLinkPath, branch: 'exp/p/bs-n' } })],
      });
    }

    const svc = createLabService({
      ctx: fakeCtx, store: s, kernel: k, git: gitEngine,
      runtime: null, transcript: null, orchestrator: null, auto: null, cluster: null, clusterAdmin: null,
    });

    try {
      // 1) Symlink escape MUST skip `other/n`, leaving live project `other`, marker, and Git registration intact!
      const symRes = await svc.deleteProject('p-sym', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
      assert.equal(symRes.deleted, true);
      assert.equal(symRes.worktreesRemoved, 0, 'symlink escape owned/via/../n must NOT remove other/n');
      assert.equal(fs.existsSync(otherWt), true);
      assert.deepEqual(fs.readFileSync(otherMarker), marker);
      assert.equal(s.getNode('other', 'n-other')?.status, 'running');

      // 2) Missing worktreeRoot MUST skip `outside/wt`!
      const noRootRes = await svc.deleteProject('p-noroot', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
      assert.equal(noRootRes.deleted, true);
      assert.equal(noRootRes.worktreesRemoved, 0, 'missing worktreeRoot must NOT remove outside worktree');
      assert.equal(fs.existsSync(outsideWt), true);
      assert.deepEqual(fs.readFileSync(outsideMarker), marker);

      // 3) Wrong branch (`exp/p/n` vs `private/manual`) MUST skip `wrongBranchWt`!
      const wbRes = await svc.deleteProject('p-wrongbranch', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
      assert.equal(wbRes.deleted, true);
      assert.equal(wbRes.worktreesRemoved, 0, 'mismatched branch private/manual must NOT be removed');
      assert.equal(fs.existsSync(wrongBranchWt), true);
      assert.deepEqual(fs.readFileSync(wrongBranchMarker), marker);

      // Verify all three protected worktrees are STILL registered in Git!
      const wtList = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repoDir, encoding: 'utf8' });
      assert.ok(wtList.includes(fs.realpathSync(otherWt)), 'other/n stays registered in git');
      assert.ok(wtList.includes(fs.realpathSync(outsideWt)), 'outside/wt stays registered in git');
      assert.ok(wtList.includes(fs.realpathSync(wrongBranchWt)), 'private/manual worktree stays registered in git');

      // 4) Positive control: valid linked worktree inside trusted `goodRoot` on `exp/good/n1` IS cleanly removed!
      const goodRes = await svc.deleteProject('p-good', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
      assert.equal(goodRes.deleted, true);
      assert.equal(goodRes.worktreesRemoved, 1);
      assert.equal(fs.existsSync(goodWt), false);
      assert.equal(fs.existsSync(goodRoot), false);
      assert.equal(fs.existsSync(path.join(repoDir, 'README.md')), true, 'main repo must stay intact');

      // 5) POSIX backslash direct path & symlink target MUST NOT touch real `owned/x/n`!
      if (process.platform !== 'win32') {
        const bsDirectRes = await svc.deleteProject('p-bs-direct', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
        assert.equal(bsDirectRes.deleted, true);
        assert.equal(bsDirectRes.worktreesRemoved, 0, 'direct POSIX backslash path must not delete owned/x/n');
        assert.equal(fs.existsSync(bsRealWt), true);
        assert.deepEqual(fs.readFileSync(bsMarker), marker);

        const bsLinkRes = await svc.deleteProject('p-bs-link', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
        assert.equal(bsLinkRes.deleted, true);
        assert.equal(bsLinkRes.worktreesRemoved, 0, 'symlink with POSIX backslash target must not delete owned/x/n');
        assert.equal(fs.existsSync(bsRealWt), true);
        assert.deepEqual(fs.readFileSync(bsMarker), marker);

        const wtListAfter = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repoDir, encoding: 'utf8' });
        assert.ok(wtListAfter.includes(fs.realpathSync(bsRealWt)), 'owned/x/n stays registered in git');
      }
    } finally { k.dispose(); await s.close(); }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1s (Batch 3c-1-r3 #3): Lease release in flight vs concurrent verify/start
// on BOTH single envelope AND two envelopes sharing the same budgetBroker.
// ---------------------------------------------------------------------------
test('T1s. Dispatch envelope & budget broker mutually exclude in-flight release/finalize against concurrent start on the same lease (single and dual envelopes) while other leases proceed', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r3-t1s-'));
  try {
    const runRace = async (label, useSecondEnvelope) => {
      const dir = path.join(root, label);
      const domFile = path.join(dir, 'domain.json');
      const cfg = makeKernelConfig(dir);
      const store = await openStore(storeContext(createJsonFileDomain(domFile), cfg));
      const kernel = createKernel({ store });
      await kernel.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: 1, resourcePools: { gpu: 1 } },
      }), {
        actor: SYSTEM,
        mutations: [
          nodeCreate('n1', 'p', { needs: { gpu: 1 } }),
          nodeCreate('n2', 'p', { needs: { gpu: 1 } }),
        ],
      });
      kernel.load('p');

      try {
        const budget = createHostBudget({
          readProject: (pid) => store.getProject(pid),
          readNodes: (pid) => store.listNodes(pid),
          readNode: (pid, nid) => store.getNode(pid, nid),
          commitReservation: createHostBudgetWriter({ store, kernel }),
          clock: () => 1_000,
        });
        const rawLocal = createLocalPoolBroker({
          limits: () => ({ maxRunningNodes: 1, resourcePools: { gpu: 1 } }),
          clock: () => 1_000,
        });
        let releaseGate = null;
        const wrappedRaw = {
          ...rawLocal,
          id: 'local-pool',
          async release(leaseId) {
            if (releaseGate) {
              const gate = releaseGate;
              releaseGate = null;
              await gate();
            }
            return rawLocal.release(leaseId);
          },
        };
        const budgetBroker = createBudgetBroker({
          raw: wrappedRaw,
          budget,
          readNode: (pid, nid) => store.getNode(pid, nid),
          clock: () => 1_000,
        });
        const brokers = new Map([['local-pool', budgetBroker]]);
        const launches = [];
        const makeLauncher = () => ({
          async start(pid, nid, { lease }) {
            launches.push({ pid, nid, leaseId: lease.leaseId });
            await kernel.executor.commit(pid, {
              actor: SYSTEM,
              mutations: [{
                op: 'node.transition',
                nodeId: nid,
                to: 'running',
                set: { currentAttempt: 1, sessionId: 'sess-1', lease: structuredClone(lease) },
              }],
            });
            const tok = budgetBroker.tokenFor(lease.leaseId);
            if (tok) {
              await budget.bind(tok, { brokerId: 'local-pool', leaseId: lease.leaseId, attempt: 1, sessionId: 'sess-1' });
              await budget.markExternal(tok);
            }
            return { startOutcome: { status: 'started' } };
          },
        });

        const env1 = createDispatchEnvelope({
          projectId: 'p', executor: kernel.executor, projection: kernel.projection, brokers, launcher: makeLauncher(), clock: () => 2_000,
        });
        const env2 = useSecondEnvelope
          ? createDispatchEnvelope({
              projectId: 'p', executor: kernel.executor, projection: kernel.projection, brokers, launcher: makeLauncher(), clock: () => 2_000,
            })
          : env1;

        const g1 = await budgetBroker.acquire({ requestId: 'p:n1:0', projectId: 'p', nodeId: 'n1', resources: { gpu: 1 } });
        assert.equal(g1.status, 'granted');

        let releaseEntered;
        let finishRawRelease;
        const releaseEnteredP = new Promise((r) => { releaseEntered = r; });
        const rawReleaseGateP = new Promise((r) => { finishRawRelease = r; });
        releaseGate = async () => { releaseEntered(); await rawReleaseGateP; };

        // 1) Stale start (basis=0) triggers broker.release(g1) and PAUSES inside raw.release:
        const staleP = env1.submit(DISPATCHER, {
          kind: 'start',
          nodeId: 'n1',
          basis: 0,
          reason: 'stale submit',
          lease: g1.lease,
          idempotencyKey: 'start:p:n1:stale',
        });
        await releaseEnteredP;

        // 2) While raw.release(g1) is mid-flight, valid start with SAME lease g1 and correct basis arrives:
        const raceStart = await env2.submit(DISPATCHER, {
          kind: 'start',
          nodeId: 'n1',
          basis: g1.basis,
          reason: 'valid start during release',
          lease: g1.lease,
          idempotencyKey: 'start:p:n1:valid',
        });
        assert.equal(raceStart.ok, false, `${label}: start during in-flight release MUST be rejected`);
        assert.equal(launches.length, 0, `${label}: MUST NEVER launch an owner whose lease is being released`);
        assert.equal(store.getNode('p', 'n1').status, 'planned');
        assert.equal(store.getNode('p', 'n1').hostBudgetReservation?.effectStarted, false);

        // 3) Release paused raw.release -> stale rejection settles cleanly to 0 slots & 0 GPUs!
        finishRawRelease();
        const staleRes = await staleP;
        assert.equal(staleRes.ok, false);
        assert.equal(staleRes.code, 'stale');
        assert.equal(await rawLocal.verify(g1.lease, { projectId: 'p', nodeId: 'n1' }), false);
        assert.equal(budget.snapshot('p').slotsUsed, 0);
        assert.equal(budget.snapshot('p').quotaUsed.gpu ?? 0, 0);

        // 4) Next node n2 immediately gets granted!
        const g2 = await budgetBroker.acquire({ requestId: 'p:n2:0', projectId: 'p', nodeId: 'n2', resources: { gpu: 1 } });
        assert.equal(g2.status, 'granted');
      } finally {
        kernel.dispose();
        await store.close();
      }
    };

    await runRace('single-envelope', false);
    await runRace('dual-envelopes', true);

    // Control: while lease L1 is paused in raw.release, unrelated lease L2 on a 2-slot broker proceeds unblocked!
    {
      const dir = path.join(root, 'unrelated-lease-unblocked');
      const domFile = path.join(dir, 'domain.json');
      const cfg = makeKernelConfig(dir);
      const store = await openStore(storeContext(createJsonFileDomain(domFile), cfg));
      const kernel = createKernel({ store });
      await kernel.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: 2, resourcePools: { gpu: 2 } },
      }), {
        actor: SYSTEM,
        mutations: [nodeCreate('n1', 'p', { needs: { gpu: 1 } }), nodeCreate('n2', 'p', { needs: { gpu: 1 } })],
      });
      kernel.load('p');
      try {
        const budget = createHostBudget({
          readProject: (pid) => store.getProject(pid),
          readNodes: (pid) => store.listNodes(pid),
          readNode: (pid, nid) => store.getNode(pid, nid),
          commitReservation: createHostBudgetWriter({ store, kernel }),
          clock: () => 1_000,
        });
        const rawLocal = createLocalPoolBroker({ limits: () => ({ maxRunningNodes: 2, resourcePools: { gpu: 2 } }), clock: () => 1_000 });
        let relEntered;
        let relRelease;
        const relEnteredP = new Promise((r) => { relEntered = r; });
        const relGateP = new Promise((r) => { relRelease = r; });
        const g1BrokerRaw = {
          ...rawLocal,
          id: 'local-pool',
          async release(leaseId) {
            relEntered();
            await relGateP;
            return rawLocal.release(leaseId);
          },
        };
        const budgetBroker = createBudgetBroker({ raw: g1BrokerRaw, budget, readNode: (pid, nid) => store.getNode(pid, nid), clock: () => 1_000 });
        const brokers = new Map([['local-pool', budgetBroker]]);
        const launched = [];
        const env = createDispatchEnvelope({
          projectId: 'p', executor: kernel.executor, projection: kernel.projection, brokers,
          launcher: { async start(pid, nid, { lease }) { launched.push({ nid, leaseId: lease.leaseId }); return { startOutcome: { status: 'started' } }; } },
          clock: () => 2_000,
        });
        const g1 = await budgetBroker.acquire({ requestId: 'p:n1:0', projectId: 'p', nodeId: 'n1', resources: { gpu: 1 } });
        const g2 = await budgetBroker.acquire({ requestId: 'p:n2:0', projectId: 'p', nodeId: 'n2', resources: { gpu: 1 } });
        assert.equal(g1.status, 'granted');
        assert.equal(g2.status, 'granted');
        const pStale = env.submit(DISPATCHER, { kind: 'start', nodeId: 'n1', basis: 0, reason: 'stale', lease: g1.lease });
        await relEnteredP;
        const n2Start = await env.submit(DISPATCHER, { kind: 'start', nodeId: 'n2', basis: g2.basis, reason: 'start n2', lease: g2.lease });
        assert.equal(n2Start.ok, true, 'unrelated lease L2 must proceed while L1 is releasing');
        assert.deepEqual(launched.map((x) => x.nid), ['n2']);
        relRelease();
        await pStale;
        assert.equal(budget.snapshot('p').slotsUsed, 1);
      } finally { kernel.dispose(); await store.close(); }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1t (Batch 3c-1-r3 #4): project.migration isolates ws.project.config from
// returned event effects for BOTH keyed and unkeyed commits.
// ---------------------------------------------------------------------------
test('T1t. Mutating first commit return value of project.migration never pollutes stored project config, projection, history, or hot/cold replays (keyed and unkeyed)', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r3-t1t-'));
  try {
    const domainFile = path.join(root, 'domain.json');
    const cfg = makeKernelConfig(root);
    const s1 = await openStore(storeContext(createJsonFileDomain(domainFile), cfg));
    const k1 = createKernel({ store: s1 });
    await k1.executor.bootstrapProject('p-keyed', baseProject('p-keyed', { config: { maxRunningNodes: 2, resourcePools: { gpu: 1 } } }), {
      actor: SYSTEM,
      mutations: [nodeCreate('n1', 'p-keyed')],
    });
    await k1.executor.bootstrapProject('p-unkeyed', baseProject('p-unkeyed', { config: { maxRunningNodes: 2, resourcePools: { gpu: 1 } } }), {
      actor: SYSTEM,
      mutations: [nodeCreate('n1', 'p-unkeyed')],
    });
    k1.load('p-keyed');
    k1.load('p-unkeyed');

    const migConfig = {
      maxRunningNodes: 2,
      resourcePools: { gpu: 1 },
      migration: { phase: 2, parity: { ok: true } },
    };

    const rKeyed = await k1.executor.commit('p-keyed', {
      actor: SYSTEM,
      idempotencyKey: 'mig-phase-2',
      mutations: [{ op: 'project.migration', config: migConfig }],
    });
    assert.equal(rKeyed.ok, true);
    rKeyed.events[0].effects[0].set.config.resourcePools.gpu = 999;

    const rUnkeyed = await k1.executor.commit('p-unkeyed', {
      actor: SYSTEM,
      mutations: [{ op: 'project.migration', config: migConfig }],
    });
    assert.equal(rUnkeyed.ok, true);
    rUnkeyed.events[0].effects[0].set.config.resourcePools.gpu = 888;

    // Also mutate caller input config object!
    migConfig.resourcePools.gpu = 777;

    assert.equal(s1.getProject('p-keyed').config.resourcePools.gpu, 1, 'keyed project.migration must isolate store.getProject');
    assert.equal(s1.getProject('p-unkeyed').config.resourcePools.gpu, 1, 'unkeyed project.migration must isolate store.getProject');
    assert.deepEqual(k1.projection.checkConsistency('p-keyed'), []);
    assert.deepEqual(k1.projection.checkConsistency('p-unkeyed'), []);
    assert.equal(s1.listEvents('p-keyed', 0).at(-1).effects[0].set.config.resourcePools.gpu, 1);
    assert.equal(s1.listEvents('p-unkeyed', 0).at(-1).effects[0].set.config.resourcePools.gpu, 1);

    const hotReplay = await k1.executor.commit('p-keyed', {
      actor: SYSTEM,
      idempotencyKey: 'mig-phase-2',
      mutations: [{ op: 'project.migration', config: { migration: { phase: 2, parity: { ok: true } } } }],
    });
    assert.equal(hotReplay.replayed, true);
    assert.equal(hotReplay.events[0].effects[0].set.config.resourcePools.gpu, 1);

    k1.dispose();
    await s1.close();

    const s2 = await openStore(storeContext(createJsonFileDomain(domainFile), cfg));
    const k2 = createKernel({ store: s2 });
    k2.load('p-keyed');
    k2.load('p-unkeyed');
    try {
      assert.equal(s2.getProject('p-keyed').config.resourcePools.gpu, 1);
      assert.equal(s2.getProject('p-unkeyed').config.resourcePools.gpu, 1);
      const coldReplay = await k2.executor.commit('p-keyed', {
        actor: SYSTEM,
        idempotencyKey: 'mig-phase-2',
        mutations: [{ op: 'project.migration', config: { migration: { phase: 2, parity: { ok: true } } } }],
      });
      assert.equal(coldReplay.replayed, true);
      assert.equal(coldReplay.events[0].effects[0].set.config.resourcePools.gpu, 1);
      assert.deepEqual(k2.projection.checkConsistency('p-keyed'), []);
      assert.deepEqual(k2.projection.checkConsistency('p-unkeyed'), []);
    } finally {
      k2.dispose();
      await s2.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1u (Batch 3c-1-r4 #2): Live project resources nested inside a candidate
// deleted worktree (independent repo.path, canonical symlink alias, `..name`
// child dir, nested worktreeRoot, archived node worktreePath) MUST be
// protected, while non-colliding shared upper repo and same-worktreeRoot
// distinct-worktree positive cases still remove cleanly.
// ---------------------------------------------------------------------------
test('T1u. service.deleteProject protects nested live repo.path, canonical alias, ..name dir, worktreeRoot, and archived nodes while keeping non-colliding shared repo/root clean', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r4-t1u-'));
  const fakeCtx = { effect: () => {}, get: () => null, logger: { info() {}, warn() {} } };
  const humanExec = { kind: 'human', id: 'human-op' };
  const noteBytes = Buffer.from('PERSONAL-NOTE-MUST-SURVIVE\n');
  try {
    const mainRepo = path.join(root, 'main-repo');
    const baseSha = initTempGitRepo(mainRepo);
    const gitEngine = makeRealGitEngine();

    // Case 1: `p1` owns `owned1/n`; inside `owned1/n/independent` sits an independent Git repo
    //         used as `q1.repo.path` (with `q1`'s own linked worktree outside & node `q1-n` running!).
    const owned1 = path.join(root, 'owned1');
    const wt1 = path.join(owned1, 'n');
    await gitEngine.ensureWorktree({ repo: { path: mainRepo } }, { git: { worktreePath: wt1, branch: 'exp/p1/n', baseCommit: baseSha } });
    const q1Repo = path.join(wt1, 'independent');
    const q1Sha = initTempGitRepo(q1Repo);
    const q1Note = path.join(q1Repo, 'personal-note');
    fs.writeFileSync(q1Note, noteBytes);
    const q1WtRoot = path.join(root, 'q1-external-wts');
    const q1Wt = path.join(q1WtRoot, 'q1-n');
    await gitEngine.ensureWorktree({ repo: { path: q1Repo } }, { git: { worktreePath: q1Wt, branch: 'exp/q1/n', baseCommit: q1Sha } });

    // Case 2: Canonical symlink alias pointing into `owned2/n/independent-alias`
    const owned2 = path.join(root, 'owned2');
    const wt2 = path.join(owned2, 'n');
    await gitEngine.ensureWorktree({ repo: { path: mainRepo } }, { git: { worktreePath: wt2, branch: 'exp/p2/n', baseCommit: baseSha } });
    const q2RealRepo = path.join(wt2, 'nested-repo');
    initTempGitRepo(q2RealRepo);
    const q2Note = path.join(q2RealRepo, 'alias-note');
    fs.writeFileSync(q2Note, noteBytes);
    const aliasParent = path.join(root, 'alias-parent');
    fs.symlinkSync(wt2, aliasParent);
    const q2AliasRepo = path.join(aliasParent, 'nested-repo');

    // Case 3: `..name` ordinary subdirectory inside `owned3/n` (`owned3/n/..name/repo`)
    const owned3 = path.join(root, 'owned3');
    const wt3 = path.join(owned3, 'n');
    await gitEngine.ensureWorktree({ repo: { path: mainRepo } }, { git: { worktreePath: wt3, branch: 'exp/p3/n', baseCommit: baseSha } });
    const q3DotDotRepo = path.join(wt3, '..name', 'repo');
    initTempGitRepo(q3DotDotRepo);
    const q3Note = path.join(q3DotDotRepo, 'dotdot-note');
    fs.writeFileSync(q3Note, noteBytes);

    // Case 4: Live project `q4` has `worktreeRoot` nested inside `owned4/n`
    const owned4 = path.join(root, 'owned4');
    const wt4 = path.join(owned4, 'n');
    await gitEngine.ensureWorktree({ repo: { path: mainRepo } }, { git: { worktreePath: wt4, branch: 'exp/p4/n', baseCommit: baseSha } });
    const q4NestedRoot = path.join(wt4, 'q4-wts');
    fs.mkdirSync(q4NestedRoot, { recursive: true });
    const q4Note = path.join(q4NestedRoot, 'root-note');
    fs.writeFileSync(q4Note, noteBytes);

    // Case 5: Live project `q5` has an ARCHIVED node pointing at `owned5/n`
    const owned5 = path.join(root, 'owned5');
    const wt5 = path.join(owned5, 'n');
    await gitEngine.ensureWorktree({ repo: { path: mainRepo } }, { git: { worktreePath: wt5, branch: 'exp/p5/n', baseCommit: baseSha } });
    const q5Note = path.join(wt5, 'archived-note');
    fs.writeFileSync(q5Note, noteBytes);

    // Positive control A: shared upper repo (`mainRepo/.worktrees/p-upper/n` vs live sibling `q-upper` on `mainRepo`)
    const upperRootP = path.join(mainRepo, '.worktrees', 'p-upper');
    const upperWtP = path.join(upperRootP, 'n');
    const upperRootQ = path.join(mainRepo, '.worktrees', 'q-upper');
    const upperWtQ = path.join(upperRootQ, 'n');
    await gitEngine.ensureWorktree({ repo: { path: mainRepo } }, { git: { worktreePath: upperWtP, branch: 'exp/p-upper/n', baseCommit: baseSha } });
    await gitEngine.ensureWorktree({ repo: { path: mainRepo } }, { git: { worktreePath: upperWtQ, branch: 'exp/q-upper/n', baseCommit: baseSha } });
    const upperQMarker = path.join(upperWtQ, 'q-upper.marker');
    fs.writeFileSync(upperQMarker, noteBytes);

    // Positive control B: same `worktreeRoot`, different worktrees (`sharedRoot/p-n` vs live `sharedRoot/q-n`)
    const sharedRoot = path.join(root, 'shared-wt-root');
    const sharedWtP = path.join(sharedRoot, 'p-n');
    const sharedWtQ = path.join(sharedRoot, 'q-n');
    await gitEngine.ensureWorktree({ repo: { path: mainRepo } }, { git: { worktreePath: sharedWtP, branch: 'exp/shared/p', baseCommit: baseSha } });
    await gitEngine.ensureWorktree({ repo: { path: mainRepo } }, { git: { worktreePath: sharedWtQ, branch: 'exp/shared/q', baseCommit: baseSha } });
    const sharedQMarker = path.join(sharedWtQ, 'q-shared.marker');
    fs.writeFileSync(sharedQMarker, noteBytes);

    const domFile = path.join(root, 'domain.json');
    const cfg = makeKernelConfig(root);
    const s = await openStore(storeContext(createJsonFileDomain(domFile), cfg));
    const k = createKernel({ store: s });

    // Seed all projects
    await k.executor.bootstrapProject('q1', baseProject('q1', { repo: { path: q1Repo, worktreeRoot: q1WtRoot } }), {
      actor: SYSTEM,
      mutations: [
        nodeCreate('q1-n', 'q1', { git: { worktreePath: q1Wt, branch: 'exp/q1/n' } }),
        { op: 'node.transition', nodeId: 'q1-n', to: 'running' },
      ],
    });
    await k.executor.bootstrapProject('p1', baseProject('p1', { repo: { path: mainRepo, worktreeRoot: owned1 } }), {
      actor: SYSTEM,
      mutations: [nodeCreate('n1', 'p1', { git: { worktreePath: wt1, branch: 'exp/p1/n' } })],
    });
    await k.executor.bootstrapProject('q2', baseProject('q2', { repo: { path: q2AliasRepo, worktreeRoot: path.join(root, 'q2-wts') } }), {
      actor: SYSTEM,
      mutations: [nodeCreate('q2-n', 'q2')],
    });
    await k.executor.bootstrapProject('p2', baseProject('p2', { repo: { path: mainRepo, worktreeRoot: owned2 } }), {
      actor: SYSTEM,
      mutations: [nodeCreate('n1', 'p2', { git: { worktreePath: wt2, branch: 'exp/p2/n' } })],
    });
    await k.executor.bootstrapProject('q3', baseProject('q3', { repo: { path: q3DotDotRepo, worktreeRoot: path.join(root, 'q3-wts') } }), {
      actor: SYSTEM,
      mutations: [nodeCreate('q3-n', 'q3')],
    });
    await k.executor.bootstrapProject('p3', baseProject('p3', { repo: { path: mainRepo, worktreeRoot: owned3 } }), {
      actor: SYSTEM,
      mutations: [nodeCreate('n1', 'p3', { git: { worktreePath: wt3, branch: 'exp/p3/n' } })],
    });
    await k.executor.bootstrapProject('q4', baseProject('q4', { repo: { path: mainRepo, worktreeRoot: q4NestedRoot } }), {
      actor: SYSTEM,
      mutations: [nodeCreate('q4-n', 'q4')],
    });
    await k.executor.bootstrapProject('p4', baseProject('p4', { repo: { path: mainRepo, worktreeRoot: owned4 } }), {
      actor: SYSTEM,
      mutations: [nodeCreate('n1', 'p4', { git: { worktreePath: wt4, branch: 'exp/p4/n' } })],
    });
    await k.executor.bootstrapProject('q5', baseProject('q5', { repo: { path: mainRepo, worktreeRoot: path.join(root, 'q5-wts') } }), {
      actor: SYSTEM,
      mutations: [nodeCreate('q5-arch', 'q5', { archivedAt: Date.now(), git: { worktreePath: wt5, branch: 'exp/p5/n' } })],
    });
    await k.executor.bootstrapProject('p5', baseProject('p5', { repo: { path: mainRepo, worktreeRoot: owned5 } }), {
      actor: SYSTEM,
      mutations: [nodeCreate('n1', 'p5', { git: { worktreePath: wt5, branch: 'exp/p5/n' } })],
    });
    await k.executor.bootstrapProject('q-upper', baseProject('q-upper', { repo: { path: mainRepo, worktreeRoot: upperRootQ } }), {
      actor: SYSTEM,
      mutations: [nodeCreate('qu-n', 'q-upper', { git: { worktreePath: upperWtQ, branch: 'exp/q-upper/n' } })],
    });
    await k.executor.bootstrapProject('p-upper', baseProject('p-upper', { repo: { path: mainRepo, worktreeRoot: upperRootP } }), {
      actor: SYSTEM,
      mutations: [nodeCreate('pu-n', 'p-upper', { git: { worktreePath: upperWtP, branch: 'exp/p-upper/n' } })],
    });
    await k.executor.bootstrapProject('q-shared', baseProject('q-shared', { repo: { path: mainRepo, worktreeRoot: sharedRoot } }), {
      actor: SYSTEM,
      mutations: [nodeCreate('qs-n', 'q-shared', { git: { worktreePath: sharedWtQ, branch: 'exp/shared/q' } })],
    });
    await k.executor.bootstrapProject('p-shared', baseProject('p-shared', { repo: { path: mainRepo, worktreeRoot: sharedRoot } }), {
      actor: SYSTEM,
      mutations: [nodeCreate('ps-n', 'p-shared', { git: { worktreePath: sharedWtP, branch: 'exp/shared/p' } })],
    });

    const svc = createLabService({
      ctx: fakeCtx, store: s, kernel: k, git: gitEngine,
      runtime: null, transcript: null, orchestrator: null, auto: null, cluster: null, clusterAdmin: null,
    });

    try {
      // Negative cases 1–5: ALL must skip removal (worktreesRemoved === 0) and keep nested live repos/notes intact!
      const r1 = await svc.deleteProject('p1', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
      assert.equal(r1.deleted, true);
      assert.equal(r1.worktreesRemoved, 0, 'nested live q1.repo.path must block removal of owned1/n');
      assert.equal(s.getNode('q1', 'q1-n')?.status, 'running');
      assert.equal(fs.existsSync(path.join(q1Repo, '.git')), true);
      assert.deepEqual(fs.readFileSync(q1Note), noteBytes);

      const r2 = await svc.deleteProject('p2', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
      assert.equal(r2.deleted, true);
      assert.equal(r2.worktreesRemoved, 0, 'canonical symlink alias to nested repo must block removal');
      assert.equal(fs.existsSync(path.join(q2RealRepo, '.git')), true);
      assert.deepEqual(fs.readFileSync(q2Note), noteBytes);

      const r3 = await svc.deleteProject('p3', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
      assert.equal(r3.deleted, true);
      assert.equal(r3.worktreesRemoved, 0, '..name subdirectory inside worktree must block removal');
      assert.equal(fs.existsSync(path.join(q3DotDotRepo, '.git')), true);
      assert.deepEqual(fs.readFileSync(q3Note), noteBytes);

      const r4 = await svc.deleteProject('p4', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
      assert.equal(r4.deleted, true);
      assert.equal(r4.worktreesRemoved, 0, 'nested live worktreeRoot must block removal');
      assert.deepEqual(fs.readFileSync(q4Note), noteBytes);

      const r5 = await svc.deleteProject('p5', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
      assert.equal(r5.deleted, true);
      assert.equal(r5.worktreesRemoved, 0, 'archived node on live project q5 must block removal');
      assert.deepEqual(fs.readFileSync(q5Note), noteBytes);

      // Positive control A: shared upper repo still cleanly removes p-upper's worktree
      const rUpper = await svc.deleteProject('p-upper', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
      assert.equal(rUpper.deleted, true);
      assert.equal(rUpper.worktreesRemoved, 1, 'shared upper repo must not block non-colliding worktree removal');
      assert.equal(fs.existsSync(upperWtP), false);
      assert.equal(fs.existsSync(path.join(mainRepo, '.git')), true);
      assert.deepEqual(fs.readFileSync(upperQMarker), noteBytes);

      // Positive control B: same worktreeRoot, distinct worktree still removes p-shared's worktree & keeps sharedRoot + q-shared
      const rShared = await svc.deleteProject('p-shared', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
      assert.equal(rShared.deleted, true);
      assert.equal(rShared.worktreesRemoved, 1, 'same worktreeRoot with different worktree must remove p-shared cleanly');
      assert.equal(fs.existsSync(sharedWtP), false);
      assert.equal(fs.existsSync(sharedRoot), true, 'shared worktreeRoot must remain for live q-shared');
      assert.deepEqual(fs.readFileSync(sharedQMarker), noteBytes);
    } finally { k.dispose(); await s.close(); }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1v (Batch 3c-1-r4 #3): Bidirectional path coordination:
// - Write-before-cleanup (q's commit paused before saveNode after complete redo)
//   causes p's deleteProject to safely skip wtP without deleting marker or deadlocking.
// - Faulted saveNode (q's in-flight guard exits leaving persisted redo tail) still
//   protects wtP2 during p2's deleteProject, and q recovers cleanly on retry.
// - Disjoint path deletion runs unblocked while q holds an active path claim.
// - After cleanup guard exits, q can bind & commit cleanly on retry.
// ---------------------------------------------------------------------------
test('T1v. Bidirectional path guard protects write-before-cleanup, faulted redo recovery, non-blocking disjoint paths, and post-guard retries', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r4-t1v-'));
  const fakeCtx = { effect: () => {}, get: () => null, logger: { info() {}, warn() {} } };
  const humanExec = { kind: 'human', id: 'human-op' };
  const marker = Buffer.from('WRITE-BEFORE-CLEANUP-MARKER\n');
  try {
    const repoDir = path.join(root, 'repo');
    const baseSha = initTempGitRepo(repoDir);
    const gitEngine = makeRealGitEngine();

    const wtRootP = path.join(root, 'wt-p');
    const wtP = path.join(wtRootP, 'n1');
    const wtRootP2 = path.join(root, 'wt-p2');
    const wtP2 = path.join(wtRootP2, 'n1');
    const wtRootDiff = path.join(root, 'wt-diff');
    const wtDiff = path.join(wtRootDiff, 'n1');
    const wtRootRetry = path.join(root, 'wt-retry');
    const wtRetry = path.join(wtRootRetry, 'n1');

    await gitEngine.ensureWorktree({ repo: { path: repoDir } }, { git: { worktreePath: wtP, branch: 'exp/p/n1', baseCommit: baseSha } });
    await gitEngine.ensureWorktree({ repo: { path: repoDir } }, { git: { worktreePath: wtP2, branch: 'exp/p2/n1', baseCommit: baseSha } });
    await gitEngine.ensureWorktree({ repo: { path: repoDir } }, { git: { worktreePath: wtDiff, branch: 'exp/diff/n1', baseCommit: baseSha } });
    await gitEngine.ensureWorktree({ repo: { path: repoDir } }, { git: { worktreePath: wtRetry, branch: 'exp/retry/n1', baseCommit: baseSha } });
    const markerP = path.join(wtP, 'p.marker');
    const markerP2 = path.join(wtP2, 'p2.marker');
    fs.writeFileSync(markerP, marker);
    fs.writeFileSync(markerP2, marker);

    const domFile = path.join(root, 'domain.json');
    const cfg = makeKernelConfig(root);
    const s = await openStore(storeContext(createJsonFileDomain(domFile), cfg));

    let saveNodeHook = null;
    const wrappedStore = new Proxy(s, {
      get(target, prop, receiver) {
        if (prop === 'saveNode') {
          return async (pid, node) => {
            if (saveNodeHook) await saveNodeHook(pid, node);
            return target.saveNode(pid, node);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const k = createKernel({ store: wrappedStore });

    await k.executor.bootstrapProject('p', baseProject('p', { repo: { path: repoDir, worktreeRoot: wtRootP } }), {
      actor: SYSTEM,
      mutations: [nodeCreate('n1', 'p', { git: { worktreePath: wtP, branch: 'exp/p/n1' } })],
    });
    await k.executor.bootstrapProject('p2', baseProject('p2', { repo: { path: repoDir, worktreeRoot: wtRootP2 } }), {
      actor: SYSTEM,
      mutations: [nodeCreate('n1', 'p2', { git: { worktreePath: wtP2, branch: 'exp/p2/n1' } })],
    });
    await k.executor.bootstrapProject('p-diff', baseProject('p-diff', { repo: { path: repoDir, worktreeRoot: wtRootDiff } }), {
      actor: SYSTEM,
      mutations: [nodeCreate('n1', 'p-diff', { git: { worktreePath: wtDiff, branch: 'exp/diff/n1' } })],
    });
    await k.executor.bootstrapProject('p-retry', baseProject('p-retry', { repo: { path: repoDir, worktreeRoot: wtRootRetry } }), {
      actor: SYSTEM,
      mutations: [nodeCreate('n1', 'p-retry', { git: { worktreePath: wtRetry, branch: 'exp/retry/n1' } })],
    });
    await k.executor.bootstrapProject('q', baseProject('q', { repo: { path: repoDir, worktreeRoot: path.join(root, 'wt-q') } }), {
      actor: SYSTEM,
      mutations: [
        nodeCreate('q1', 'q', { git: { worktreePath: null, branch: null } }),
        nodeCreate('q2', 'q', { git: { worktreePath: null, branch: null } }),
        nodeCreate('q3', 'q', { git: { worktreePath: null, branch: null } }),
      ],
    });
    k.load('q');

    let removeGate = null;
    const svc = createLabService({
      ctx: fakeCtx,
      store: wrappedStore,
      kernel: k,
      git: {
        verifyWorktree: gitEngine.verifyWorktree,
        async removeWorktree(r, w, o) {
          if (removeGate) await removeGate(w);
          return gitEngine.removeWorktree(r, w, o);
        },
      },
      runtime: null, transcript: null, orchestrator: null, auto: null, cluster: null, clusterAdmin: null,
    });

    try {
      // 1) Reverse order: q1 commits node.update pointing at wtP, paused right BEFORE saveNode
      //    (at which point readEventsAfter('q', 1) already has 1 complete redo event).
      let enteredSave;
      let releaseSave;
      const enteredSaveP = new Promise((r) => { enteredSave = r; });
      const releaseSaveP = new Promise((r) => { releaseSave = r; });
      saveNodeHook = async (pid, node) => {
        if (pid === 'q' && node?.id === 'q1') {
          enteredSave();
          await releaseSaveP;
        }
      };

      const qAckBefore = s.getProject('q').counters.eventSeq;
      const qBindP = k.executor.commit('q', {
        actor: SYSTEM,
        mutations: [{ op: 'node.update', nodeId: 'q1', set: { git: { worktreePath: wtP, branch: 'exp/p/n1' } } }],
      });
      await enteredSaveP;
      assert.equal(s.readEventsAfter('q', qAckBefore).length, 1, 'complete redo event must exist before saveNode');

      // While q1 is paused mid-write on wtP:
      // (a) Deleting p-diff on DISJOINT path wtDiff succeeds immediately without stalling!
      const diffDel = await svc.deleteProject('p-diff', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
      assert.equal(diffDel.deleted, true);
      assert.equal(diffDel.worktreesRemoved, 1, 'disjoint cleanup must not block behind q1 path claim');
      assert.equal(fs.existsSync(wtDiff), false);

      // (b) Deleting p on COLLIDING path wtP completes without deadlock and safely skips wtP!
      const pDel = await svc.deleteProject('p', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
      assert.equal(pDel.deleted, true);
      assert.equal(pDel.worktreesRemoved, 0, 'in-flight write claim must prevent p from deleting wtP');
      assert.equal(fs.existsSync(wtP), true);
      assert.deepEqual(fs.readFileSync(markerP), marker);

      // Resume q1's saveNode -> succeeds and wtP + marker + git registration remain intact!
      saveNodeHook = null;
      releaseSave();
      const qBindRes = await qBindP;
      assert.equal(qBindRes.ok, true);
      assert.equal(s.getNode('q', 'q1')?.git?.worktreePath, wtP);
      assert.equal(fs.existsSync(wtP), true);
      assert.deepEqual(fs.readFileSync(markerP), marker);

      // 2) Faulted saveNode: q2 writes complete redo event then saveNode THROWS (so q2's in-flight
      //    path guard exits!). p2's deleteProject runs BEFORE q recovers -> persisted redo tail MUST
      //    still protect wtP2, and q recovers cleanly on retry!
      saveNodeHook = async (pid, node) => {
        if (pid === 'q' && node?.id === 'q2') throw new Error('injected saveNode disk fault');
      };
      const qAckBeforeFault = s.getProject('q').counters.eventSeq;
      await assert.rejects(
        () => k.executor.commit('q', {
          actor: SYSTEM,
          mutations: [{ op: 'node.update', nodeId: 'q2', set: { git: { worktreePath: wtP2, branch: 'exp/p2/n1' } } }],
        }),
        /injected saveNode disk fault/,
      );
      saveNodeHook = null;
      assert.equal(s.getNode('q', 'q2')?.git?.worktreePath, null, 'failed saveNode left live node unupdated');
      assert.equal(s.readEventsAfter('q', qAckBeforeFault).length, 1, 'complete redo event remains on disk');

      const p2Del = await svc.deleteProject('p2', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
      assert.equal(p2Del.deleted, true);
      assert.equal(p2Del.worktreesRemoved, 0, 'persisted unrecovered redo tail must protect wtP2');
      assert.equal(fs.existsSync(wtP2), true);
      assert.deepEqual(fs.readFileSync(markerP2), marker);

      // Retry/recover q -> redo replays cleanly and wtP2 + marker remain intact!
      const rec = await k.executor.recover('q');
      assert.equal(rec.redone, 1);
      assert.equal(s.getNode('q', 'q2')?.git?.worktreePath, wtP2);
      assert.equal(fs.existsSync(wtP2), true);
      assert.deepEqual(fs.readFileSync(markerP2), marker);

      // 3) Forward order + guard exit retry: p-retry pauses inside removeWorktree(wtRetry);
      //    q3 attempting to bind wtRetry rejects with zero orphaned redo; once p-retry exits,
      //    recreating wtRetry and retrying q3 succeeds!
      let enteredRem;
      let releaseRem;
      const enteredRemP = new Promise((r) => { enteredRem = r; });
      const releaseRemP = new Promise((r) => { releaseRem = r; });
      removeGate = async (w) => {
        if (w === fs.realpathSync(wtRetry)) {
          enteredRem();
          await releaseRemP;
        }
      };
      const pRetryP = svc.deleteProject('p-retry', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
      await enteredRemP;
      const qAckBeforeBlock = s.getProject('q').counters.eventSeq;
      const blocked = await k.executor.commit('q', {
        actor: SYSTEM,
        mutations: [{ op: 'node.update', nodeId: 'q3', set: { git: { worktreePath: wtRetry, branch: 'exp/retry/n1' } } }],
      });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.code, 'path_cleanup_in_progress');
      assert.deepEqual(s.readEventsAfter('q', qAckBeforeBlock), [], 'rejected commit must leave zero orphaned redo');

      removeGate = null;
      releaseRem();
      const pRetryRes = await pRetryP;
      assert.equal(pRetryRes.deleted, true);
      assert.equal(pRetryRes.worktreesRemoved, 1);
      assert.equal(fs.existsSync(wtRetry), false);

      await gitEngine.ensureWorktree({ repo: { path: repoDir } }, { git: { worktreePath: wtRetry, branch: 'exp/retry/n1-reborn', baseCommit: baseSha } });
      const retried = await k.executor.commit('q', {
        actor: SYSTEM,
        mutations: [{ op: 'node.update', nodeId: 'q3', set: { git: { worktreePath: wtRetry, branch: 'exp/retry/n1-reborn' } } }],
      });
      assert.equal(retried.ok, true);
      assert.equal(s.getNode('q', 'q3')?.git?.worktreePath, wtRetry);
    } finally { k.dispose(); await s.close(); }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1w (Batch 3c-1-r4 #4): Explicit `{ kind: 'release' }` protection across
// single & dual envelopes sharing real `createBudgetBroker(createLocalPoolBroker)`:
// - Running node (bind + markExternal, effectStarted=true): rejected on BOTH
//   same & second envelope with ZERO raw.release / finalize; raw.verify stays true.
// - Paused AFTER claim persisted, BEFORE launcher first uses lease: rejected with
//   ZERO raw.release / finalize; launcher sees raw.verify === true & completes!
// - Paused AFTER broker.verify, BEFORE executor.commit(node.claim): rejected with
//   ZERO raw.release / finalize; original start completes normally!
// - Uncleaned terminal node with effectStarted=true and no verifiedClean proof:
//   rejected BEFORE raw.release!
// - Positive controls: post-cleanup authorized release succeeds; unused fresh lease
//   reclaims cleanly; unrelated lease starts in parallel while another release is
//   paused mid-raw.release..finalize; non-successful releases never return ok:true.
// ---------------------------------------------------------------------------
test('T1w. Explicit dispatch release enforces active/claimed/starting/uncleaned guards across shared-broker envelopes while preserving clean, unused, and parallel releases', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r4-t1w-'));
  try {
    const buildHarness = async (label, limits = { gpu: 1, slots: 1 }) => {
      const dir = path.join(root, label);
      const domFile = path.join(dir, 'domain.json');
      const cfg = makeKernelConfig(dir);
      const s = await openStore(storeContext(createJsonFileDomain(domFile), cfg));
      const k = createKernel({ store: s });
      await k.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: limits.slots, resourcePools: { gpu: limits.gpu } },
      }), {
        actor: SYSTEM,
        mutations: [
          nodeCreate('n1', 'p', { needs: { gpu: 1 } }),
          nodeCreate('n2', 'p', { needs: { gpu: 1 } }),
        ],
      });
      k.load('p');
      const readNode = (p, n) => s.getNode(p, n);
      const budget = createHostBudget({
        readNode,
        readProject: (p) => s.getProject(p),
        readNodes: (p) => s.listNodes(p),
        commitReservation: createHostBudgetWriter({ store: s, kernel: k }),
        clock: () => 1_000,
      });
      const rawLocal = createLocalPoolBroker({
        limits: () => ({ maxRunningNodes: limits.slots, resourcePools: { gpu: limits.gpu } }),
        clock: () => 1_000,
      });
      let rawReleaseCount = 0;
      let rawReleaseHook = null;
      const wrappedRaw = {
        ...rawLocal,
        id: 'local-pool',
        async release(leaseId) {
          rawReleaseCount += 1;
          if (rawReleaseHook) await rawReleaseHook(leaseId);
          return rawLocal.release(leaseId);
        },
      };
      const budgetBroker = createBudgetBroker({ raw: wrappedRaw, budget, readNode, clock: () => 1_000 });
      let finalizeCount = 0;
      const trackedBroker = {
        ...budgetBroker,
        async finalizeRelease(leaseId) {
          finalizeCount += 1;
          return budgetBroker.finalizeRelease(leaseId);
        },
      };
      const brokers = new Map([['local-pool', trackedBroker]]);
      return {
        s, k, budget, rawLocal, trackedBroker, brokers,
        getRawReleaseCount: () => rawReleaseCount,
        getFinalizeCount: () => finalizeCount,
        setRawReleaseHook: (fn) => { rawReleaseHook = fn; },
      };
    };

    const reqFor = (nodeId, id) => ({ requestId: id, projectId: 'p', nodeId, amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000 });
    const releaseDecision = (leaseId) => ({ kind: 'release', broker: 'local-pool', leaseId, reason: 'release unused' });

    // --- 1) Running node after bind + markExternal (effectStarted=true, slotsUsed=1) ---
    //        AND uncleaned terminal node, THEN post-cleanup authorized release ---
    {
      const h = await buildHarness('running-and-clean');
      try {
        const g1 = await h.trackedBroker.acquire(reqFor('n1', 'r-run'));
        assert.equal(g1.status, 'granted');
        const lease = g1.lease;
        const envA = createDispatchEnvelope({
          projectId: 'p', executor: h.k.executor, projection: h.k.projection, brokers: h.brokers,
          launcher: {
            async start(pid, nid, { lease: grantedLease }) {
              await h.k.executor.commit(pid, {
                actor: SYSTEM,
                mutations: [
                  { op: 'node.transition', nodeId: nid, to: 'running', set: { currentAttempt: 1, sessionId: 'sess-1', lease: grantedLease } },
                ],
              });
              const token = h.trackedBroker.tokenFor(grantedLease.leaseId);
              const bound = await h.budget.bind(token, { brokerId: 'local-pool', leaseId: grantedLease.leaseId, attempt: 1, sessionId: 'sess-1' });
              assert.equal(bound.ok, true);
              const marked = await h.budget.markExternal(token);
              assert.equal(marked.ok, true);
              return { status: 'started', attempt: 1, sessionId: 'sess-1' };
            },
          },
        });
        const envB = createDispatchEnvelope({
          projectId: 'p', executor: h.k.executor, projection: h.k.projection, brokers: h.brokers,
          launcher: { async start() { return { status: 'started' }; } },
        });
        const startRes = await envA.submit(DISPATCHER, {
          kind: 'start', nodeId: 'n1', lease, basis: h.s.getNode('p', 'n1').rev ?? 0, reason: 'start running',
        });
        assert.equal(startRes.ok, true);
        assert.equal(h.s.getNode('p', 'n1').status, 'running');
        assert.equal(h.s.getNode('p', 'n1').hostBudgetReservation?.effectStarted, true);
        assert.equal(h.budget.snapshot('p').slotsUsed, 1);

        // Both same envelope (envA) AND second envelope (envB) sharing the broker MUST reject with ZERO raw.release!
        for (const [tag, env] of [['same-envelope', envA], ['second-envelope', envB]]) {
          const relRes = await env.submit(DISPATCHER, releaseDecision(lease.leaseId));
          assert.equal(relRes.ok, false, `${tag}: running lease release must fail`);
          assert.equal(relRes.code, 'lease_active', `${tag}: expected lease_active`);
          assert.equal(h.getRawReleaseCount(), 0, `${tag}: raw.release must NOT be called`);
          assert.equal(h.getFinalizeCount(), 0, `${tag}: finalize must NOT be called`);
          assert.equal(await h.rawLocal.verify(lease, { projectId: 'p', nodeId: 'n1' }), true, `${tag}: raw.verify must remain true`);
          assert.equal(await h.trackedBroker.verify(lease, { projectId: 'p', nodeId: 'n1' }), true, `${tag}: broker.verify must remain true`);
          assert.equal(h.s.getNode('p', 'n1').status, 'running');
          assert.equal(h.s.getNode('p', 'n1').hostBudgetReservation?.effectStarted, true);
          assert.equal(h.budget.snapshot('p').slotsUsed, 1);
        }

        // Transition to terminal `failed` WITHOUT verifiedClean proof while effectStarted=true -> MUST still refuse before raw.release!
        await h.k.executor.commit('p', {
          actor: SYSTEM,
          mutations: [{ op: 'node.transition', nodeId: 'n1', to: 'failed', set: { lease: { ...lease, state: 'released', verifiedClean: true } } }],
        });
        const uncleanRel = await envB.submit(DISPATCHER, releaseDecision(lease.leaseId));
        assert.equal(uncleanRel.ok, false);
        assert.equal(h.getRawReleaseCount(), 0, 'uncleaned effectStarted terminal node must not drop raw lease');
        assert.equal(h.getFinalizeCount(), 0);
        assert.equal(await h.rawLocal.verify(lease, { projectId: 'p', nodeId: 'n1' }), true);

        // Record durable verifiedClean proof -> authorized explicit release MUST now succeed and free quota!
        await h.k.executor.commit('p', {
          actor: SYSTEM,
          mutations: [{
            op: 'node.update', nodeId: 'n1',
            set: { hostBudgetCleanup: { verifiedClean: true, attempt: 1, sessionId: 'sess-1' } },
          }],
        });
        const cleanRel = await envA.submit(DISPATCHER, releaseDecision(lease.leaseId));
        assert.equal(cleanRel.ok, true, 'post-cleanup authorized release must succeed');
        assert.equal(h.getRawReleaseCount(), 1);
        assert.equal(h.getFinalizeCount(), 1);
        assert.equal(h.budget.snapshot('p').slotsUsed, 0);
        assert.equal(h.s.getNode('p', 'n1').hostBudgetReservation, undefined);
      } finally { h.k.dispose(); await h.s.close(); }
    }

    // --- 2) Paused AFTER claim persisted, BEFORE launcher first uses lease ---
    {
      const h = await buildHarness('post-claim-pre-launcher');
      try {
        const g1 = await h.trackedBroker.acquire(reqFor('n1', 'r-claim'));
        assert.equal(g1.status, 'granted');
        const lease = g1.lease;
        let enteredLauncher;
        let releaseLauncher;
        const enteredLauncherP = new Promise((r) => { enteredLauncher = r; });
        const releaseLauncherP = new Promise((r) => { releaseLauncher = r; });
        let rawValidInLauncher = false;
        let brokerValidInLauncher = false;

        const envA = createDispatchEnvelope({
          projectId: 'p', executor: h.k.executor, projection: h.k.projection, brokers: h.brokers,
          launcher: {
            async start(pid, nid, { lease: grantedLease }) {
              enteredLauncher();
              await releaseLauncherP;
              rawValidInLauncher = await h.rawLocal.verify(grantedLease, { projectId: pid, nodeId: nid });
              brokerValidInLauncher = await h.trackedBroker.verify(grantedLease, { projectId: pid, nodeId: nid });
              await h.k.executor.commit(pid, {
                actor: SYSTEM,
                mutations: [{ op: 'node.transition', nodeId: nid, to: 'running', set: { currentAttempt: 1, sessionId: 's-claim', lease: grantedLease } }],
              });
              return { status: 'started', attempt: 1, sessionId: 's-claim' };
            },
          },
        });
        const envB = createDispatchEnvelope({
          projectId: 'p', executor: h.k.executor, projection: h.k.projection, brokers: h.brokers,
          launcher: { async start() { return { status: 'started' }; } },
        });

        const startP = envA.submit(DISPATCHER, {
          kind: 'start', nodeId: 'n1', lease, basis: h.s.getNode('p', 'n1').rev ?? 0, reason: 'start claim-pause',
        });
        await enteredLauncherP;
        assert.equal(h.s.getNode('p', 'n1').claim?.leaseId, lease.leaseId, 'claim must already be persisted');

        const relSame = await envA.submit(DISPATCHER, releaseDecision(lease.leaseId));
        const relOther = await envB.submit(DISPATCHER, releaseDecision(lease.leaseId));
        assert.equal(relSame.ok, false);
        assert.equal(relSame.code, 'lease_active');
        assert.equal(relOther.ok, false);
        assert.equal(relOther.code, 'lease_active');
        assert.equal(h.getRawReleaseCount(), 0);
        assert.equal(h.getFinalizeCount(), 0);

        releaseLauncher();
        const startRes = await startP;
        assert.equal(startRes.ok, true);
        assert.equal(rawValidInLauncher, true, 'launcher must still see raw.verify === true');
        assert.equal(brokerValidInLauncher, true, 'launcher must still see broker.verify === true');
        assert.equal(h.s.getNode('p', 'n1').status, 'running');
      } finally { h.k.dispose(); await h.s.close(); }
    }

    // --- 3) Paused AFTER broker.verify, BEFORE executor.commit(node.claim) ---
    {
      const h = await buildHarness('post-verify-pre-claim');
      try {
        const g1 = await h.trackedBroker.acquire(reqFor('n1', 'r-verify'));
        assert.equal(g1.status, 'granted');
        const lease = g1.lease;
        let enteredPreClaim;
        let releasePreClaim;
        const enteredPreClaimP = new Promise((r) => { enteredPreClaim = r; });
        const releasePreClaimP = new Promise((r) => { releasePreClaim = r; });
        let pausedOnce = false;
        const pausedExecutor = {
          ...h.k.executor,
          async commit(pid, spec) {
            if (!pausedOnce && spec.mutations?.some((m) => m.op === 'node.claim')) {
              pausedOnce = true;
              enteredPreClaim();
              await releasePreClaimP;
            }
            return h.k.executor.commit(pid, spec);
          },
        };
        let rawValidInLauncher = false;
        const envA = createDispatchEnvelope({
          projectId: 'p', executor: pausedExecutor, projection: h.k.projection, brokers: h.brokers,
          launcher: {
            async start(pid, nid, { lease: grantedLease }) {
              rawValidInLauncher = await h.rawLocal.verify(grantedLease, { projectId: pid, nodeId: nid });
              await h.k.executor.commit(pid, {
                actor: SYSTEM,
                mutations: [{ op: 'node.transition', nodeId: nid, to: 'running', set: { currentAttempt: 1, sessionId: 's-ver', lease: grantedLease } }],
              });
              return { status: 'started', attempt: 1, sessionId: 's-ver' };
            },
          },
        });
        const envB = createDispatchEnvelope({
          projectId: 'p', executor: h.k.executor, projection: h.k.projection, brokers: h.brokers,
          launcher: { async start() { return { status: 'started' }; } },
        });

        const startP = envA.submit(DISPATCHER, {
          kind: 'start', nodeId: 'n1', lease, basis: h.s.getNode('p', 'n1').rev ?? 0, reason: 'start verify-pause',
        });
        await enteredPreClaimP;
        assert.equal(h.s.getNode('p', 'n1').claim, undefined, 'claim not committed yet');

        const relSame = await envA.submit(DISPATCHER, releaseDecision(lease.leaseId));
        const relOther = await envB.submit(DISPATCHER, releaseDecision(lease.leaseId));
        assert.equal(relSame.ok, false);
        assert.equal(relSame.code, 'lease_active');
        assert.equal(relOther.ok, false);
        assert.equal(relOther.code, 'lease_active');
        assert.equal(h.getRawReleaseCount(), 0);
        assert.equal(h.getFinalizeCount(), 0);

        releasePreClaim();
        const startRes = await startP;
        assert.equal(startRes.ok, true);
        assert.equal(rawValidInLauncher, true, 'start must finish cleanly with valid raw lease');
        assert.equal(h.s.getNode('p', 'n1').status, 'running');
      } finally { h.k.dispose(); await h.s.close(); }
    }

    // --- 4) Positive controls: unused lease reclaim, parallel unrelated lease during paused release,
    //        and non-successful release (unknown / throwing raw.release) MUST NOT report ok:true ---
    {
      const h = await buildHarness('unused-parallel-and-errors', { gpu: 2, slots: 2 });
      try {
        const g1 = await h.trackedBroker.acquire(reqFor('n1', 'r-u1'));
        const g2 = await h.trackedBroker.acquire(reqFor('n2', 'r-u2'));
        assert.equal(g1.status, 'granted');
        assert.equal(g2.status, 'granted');
        assert.equal(h.budget.snapshot('p').slotsUsed, 2);

        const launched = [];
        const envA = createDispatchEnvelope({
          projectId: 'p', executor: h.k.executor, projection: h.k.projection, brokers: h.brokers,
          launcher: {
            async start(pid, nid) {
              launched.push(nid);
              return { status: 'started' };
            },
          },
        });
        const envB = createDispatchEnvelope({
          projectId: 'p', executor: h.k.executor, projection: h.k.projection, brokers: h.brokers,
          launcher: {
            async start(pid, nid) {
              launched.push(`B:${nid}`);
              return { status: 'started' };
            },
          },
        });

        // Pause explicit release of unused g1 inside raw.release:
        let enteredRel;
        let finishRel;
        const enteredRelP = new Promise((r) => { enteredRel = r; });
        const finishRelP = new Promise((r) => { finishRel = r; });
        h.setRawReleaseHook(async (id) => {
          if (id === g1.lease.leaseId) {
            enteredRel();
            await finishRelP;
          }
        });

        const relG1P = envA.submit(DISPATCHER, releaseDecision(g1.lease.leaseId));
        await enteredRelP;

        // While g1's explicit release is paused:
        // (a) Concurrent start on g1 from envB MUST reject without launching
        const blockedStart = await envB.submit(DISPATCHER, {
          kind: 'start', nodeId: 'n1', lease: g1.lease, basis: h.s.getNode('p', 'n1').rev ?? 0, reason: 'race g1',
        });
        assert.equal(blockedStart.ok, false);
        assert.equal(blockedStart.code, 'lease_invalid');
        // (b) Concurrent second release on g1 from envB MUST reject without calling raw.release again
        const dupRel = await envB.submit(DISPATCHER, releaseDecision(g1.lease.leaseId));
        assert.equal(dupRel.ok, false);
        assert.equal(dupRel.code, 'release_in_progress');
        assert.equal(h.getRawReleaseCount(), 1);
        // (c) Unrelated lease g2 MUST start cleanly in parallel!
        const okStartG2 = await envB.submit(DISPATCHER, {
          kind: 'start', nodeId: 'n2', lease: g2.lease, basis: h.s.getNode('p', 'n2').rev ?? 0, reason: 'parallel g2',
        });
        assert.equal(okStartG2.ok, true);
        assert.deepEqual(launched, ['B:n2']);

        // Finish g1 release -> unused fresh lease reclaimed cleanly, slotsUsed drops 2 -> 1!
        h.setRawReleaseHook(null);
        finishRel();
        const relG1Res = await relG1P;
        assert.equal(relG1Res.ok, true);
        assert.equal(h.budget.snapshot('p').slotsUsed, 1);

        // Non-successful release: unknown leaseId MUST return ok:false and NEVER emit dispatch/released!
        const beforeEvents = h.s.queryEvents('p', { types: ['dispatch/released'] }).length;
        const unknownRel = await envA.submit(DISPATCHER, releaseDecision('lease-does-not-exist'));
        assert.equal(unknownRel.ok, false);
        assert.equal(unknownRel.code, 'host_budget_held');
        assert.equal(h.s.queryEvents('p', { types: ['dispatch/released'] }).length, beforeEvents);

        // Non-successful release: throwing raw.release MUST return ok:false and NEVER emit dispatch/released!
        const g3 = await h.trackedBroker.acquire(reqFor('n1', 'r-u3'));
        assert.equal(g3.status, 'granted');
        h.setRawReleaseHook(async () => { throw new Error('raw release network error'); });
        const errRel = await envA.submit(DISPATCHER, releaseDecision(g3.lease.leaseId));
        assert.equal(errRel.ok, false);
        assert.equal(errRel.code, 'host_budget_held');
        assert.equal(h.s.queryEvents('p', { types: ['dispatch/released'] }).length, beforeEvents);
        // Retry once fault clears -> succeeds cleanly!
        h.setRawReleaseHook(null);
        const retryRel = await envA.submit(DISPATCHER, releaseDecision(g3.lease.leaseId));
        assert.equal(retryRel.ok, true);
      } finally { h.k.dispose(); await h.s.close(); }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1x (Batch 3c-1-r5 #1 & #2):
// 1) POSIX non-lossless UTF-8 symlink target (`[0x78, 0xff]`) and lone UTF-16
//    surrogate must NEVER decode to and delete real `owned/x\ufffd`, while
//    legitimate `U+FFFD` filenames still remove cleanly.
// 2) Live project paths that traverse symlinks or directories inside a
//    candidate deleted worktree (`owned/n/aliasQ`, `owned/n/../../sibling/q1`,
//    in-flight write claims, and persisted redo tails) protect that worktree,
//    without blocking non-colliding shared-ancestor / same-root deletions.
// ---------------------------------------------------------------------------
test('T1x. deleteProject rejects non-lossless UTF-8 targets (preserving valid U+FFFD) and protects traversed symlinks/directories in live, in-flight, and redo paths', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r5-t1x-'));
  const fakeCtx = { effect: () => {}, get: () => null, logger: { info() {}, warn() {} } };
  const humanExec = { kind: 'human', id: 'human-op' };
  const marker = Buffer.from('R5-PROTECTED-MARKER\n');
  try {
    const mainRepo = path.join(root, 'main-repo');
    const baseSha = initTempGitRepo(mainRepo);
    const gitEngine = makeRealGitEngine();

    const domFile = path.join(root, 'domain.json');
    const cfg = makeKernelConfig(root);
    const s = await openStore(storeContext(createJsonFileDomain(domFile), cfg));
    let saveNodeHook = null;
    const wrappedStore = new Proxy(s, {
      get(target, prop, receiver) {
        if (prop === 'saveNode') {
          return async (pid, node) => {
            if (saveNodeHook) await saveNodeHook(pid, node);
            return target.saveNode(pid, node);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const k = createKernel({ store: wrappedStore });
    const svc = createLabService({
      ctx: fakeCtx, store: wrappedStore, kernel: k, git: gitEngine,
      runtime: null, transcript: null, orchestrator: null, auto: null, cluster: null, clusterAdmin: null,
    });

    try {
      // --- Part 1: Lossless UTF-8 verification (POSIX) ---
      if (process.platform !== 'win32') {
        const ownedBad = path.join(root, 'owned-utf8-bad');
        const realFffdWt = path.join(ownedBad, `x${String.fromCharCode(0xfffd)}`);
        const fffdMarker = path.join(realFffdWt, 'fffd.marker');
        await gitEngine.ensureWorktree({ repo: { path: mainRepo } }, { git: { worktreePath: realFffdWt, branch: 'exp/p/fffd', baseCommit: baseSha } });
        fs.writeFileSync(fffdMarker, marker);

        const viaBad = path.join(ownedBad, 'via-bad-utf8');
        fs.symlinkSync(Buffer.from([0x78, 0xff]), viaBad);
        assert.equal(fs.existsSync(viaBad), false, 'raw [0x78, 0xff] symlink must not resolve to existing entry');

        await k.executor.bootstrapProject('p-bad-utf8', baseProject('p-bad-utf8', { repo: { path: mainRepo, worktreeRoot: ownedBad } }), {
          actor: SYSTEM,
          mutations: [nodeCreate('n1', 'p-bad-utf8', { git: { worktreePath: viaBad, branch: 'exp/p/fffd' } })],
        });
        const badRes = await svc.deleteProject('p-bad-utf8', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
        assert.equal(badRes.deleted, true);
        assert.equal(badRes.worktreesRemoved, 0, 'invalid UTF-8 symlink target must NOT delete owned/x\\ufffd');
        assert.equal(fs.existsSync(realFffdWt), true);
        assert.deepEqual(fs.readFileSync(fffdMarker), marker);

        // Lone UTF-16 surrogate in source string must also be rejected without matching x\ufffd!
        const loneSurrogatePath = `${ownedBad}/x\ud800`;
        await k.executor.bootstrapProject('p-lone-surr', baseProject('p-lone-surr', { repo: { path: mainRepo, worktreeRoot: ownedBad } }), {
          actor: SYSTEM,
          mutations: [nodeCreate('n1', 'p-lone-surr', { git: { worktreePath: loneSurrogatePath, branch: 'exp/p/fffd' } })],
        });
        const surrRes = await svc.deleteProject('p-lone-surr', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
        assert.equal(surrRes.deleted, true);
        assert.equal(surrRes.worktreesRemoved, 0, 'lone UTF-16 surrogate must NOT delete owned/x\\ufffd');
        assert.equal(fs.existsSync(realFffdWt), true);
        assert.deepEqual(fs.readFileSync(fffdMarker), marker);
        const wtListBad = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: mainRepo, encoding: 'utf8' });
        assert.ok(wtListBad.includes(fs.realpathSync(realFffdWt)), 'owned/x\\ufffd stays registered in git');

        // Positive control: genuine U+FFFD filename (valid UTF-8 bytes EF BF BD) removes cleanly!
        const ownedOk = path.join(root, 'owned-utf8-ok');
        const okFffdWt = path.join(ownedOk, `x${String.fromCharCode(0xfffd)}`);
        await gitEngine.ensureWorktree({ repo: { path: mainRepo } }, { git: { worktreePath: okFffdWt, branch: 'exp/p/fffd-ok', baseCommit: baseSha } });
        const viaOk = path.join(ownedOk, 'via-ok-utf8');
        fs.symlinkSync(`x${String.fromCharCode(0xfffd)}`, viaOk);
        await k.executor.bootstrapProject('p-ok-utf8', baseProject('p-ok-utf8', { repo: { path: mainRepo, worktreeRoot: ownedOk } }), {
          actor: SYSTEM,
          mutations: [nodeCreate('n1', 'p-ok-utf8', { git: { worktreePath: viaOk, branch: 'exp/p/fffd-ok' } })],
        });
        const okRes = await svc.deleteProject('p-ok-utf8', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
        assert.equal(okRes.deleted, true);
        assert.equal(okRes.worktreesRemoved, 1, 'legitimate U+FFFD target must still remove cleanly');
        assert.equal(fs.existsSync(okFffdWt), false);
      }

      // --- Part 2: Traversed symlink / directory dependencies ---
      // 2a) `owned1/n/aliasQ` -> external `q`'s real repo (running) AND `owned1b/n/aliasQWt` -> external `q`'s worktree
      const extQRepo = path.join(root, 'ext-q-repo');
      const extQSha = initTempGitRepo(extQRepo);
      const extQWt = path.join(root, 'ext-q-wts', 'q1');
      await gitEngine.ensureWorktree({ repo: { path: extQRepo } }, { git: { worktreePath: extQWt, branch: 'exp/q/ext', baseCommit: extQSha } });

      const owned1 = path.join(root, 'owned-trav-1');
      const wt1 = path.join(owned1, 'n');
      await gitEngine.ensureWorktree({ repo: { path: mainRepo } }, { git: { worktreePath: wt1, branch: 'exp/p/trav1', baseCommit: baseSha } });
      const aliasQRepo = path.join(wt1, 'aliasQ');
      fs.symlinkSync(extQRepo, aliasQRepo);

      const owned1b = path.join(root, 'owned-trav-1b');
      const wt1b = path.join(owned1b, 'n');
      await gitEngine.ensureWorktree({ repo: { path: mainRepo } }, { git: { worktreePath: wt1b, branch: 'exp/p/trav1b', baseCommit: baseSha } });
      const aliasQWt = path.join(wt1b, 'aliasQWt');
      fs.symlinkSync(extQWt, aliasQWt);

      await k.executor.bootstrapProject('q-alias', baseProject('q-alias', { repo: { path: aliasQRepo, worktreeRoot: path.join(root, 'ext-q-wts') } }), {
        actor: SYSTEM,
        mutations: [
          nodeCreate('q1', 'q-alias', { git: { worktreePath: aliasQWt, branch: 'exp/q/ext' } }),
          { op: 'node.transition', nodeId: 'q1', to: 'running' },
        ],
      });
      await k.executor.bootstrapProject('p-trav1', baseProject('p-trav1', { repo: { path: mainRepo, worktreeRoot: owned1 } }), {
        actor: SYSTEM,
        mutations: [nodeCreate('n1', 'p-trav1', { git: { worktreePath: wt1, branch: 'exp/p/trav1' } })],
      });
      await k.executor.bootstrapProject('p-trav1b', baseProject('p-trav1b', { repo: { path: mainRepo, worktreeRoot: owned1b } }), {
        actor: SYSTEM,
        mutations: [nodeCreate('n1', 'p-trav1b', { git: { worktreePath: wt1b, branch: 'exp/p/trav1b' } })],
      });

      const r1 = await svc.deleteProject('p-trav1', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
      assert.equal(r1.deleted, true);
      assert.equal(r1.worktreesRemoved, 0, 'worktree containing symlink aliasQ used by live q.repo.path must be preserved');
      assert.equal(fs.existsSync(aliasQRepo), true);
      assert.equal(s.getNode('q-alias', 'q1')?.status, 'running');

      const r1b = await svc.deleteProject('p-trav1b', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
      assert.equal(r1b.deleted, true);
      assert.equal(r1b.worktreesRemoved, 0, 'worktree containing symlink aliasQWt used by live q1.git.worktreePath must be preserved');
      assert.equal(fs.existsSync(aliasQWt), true);

      // 2b) Raw `owned2/n/../../sibling/q1` traversal dependency!
      const siblingWt = path.join(root, 'sibling', 'q1');
      await gitEngine.ensureWorktree({ repo: { path: mainRepo } }, { git: { worktreePath: siblingWt, branch: 'exp/sib/q1', baseCommit: baseSha } });
      const owned2 = path.join(root, 'owned-trav-2');
      const wt2 = path.join(owned2, 'n');
      await gitEngine.ensureWorktree({ repo: { path: mainRepo } }, { git: { worktreePath: wt2, branch: 'exp/p/trav2', baseCommit: baseSha } });
      const rawDotDotPath = `${wt2}/../../sibling/q1`;
      assert.equal(fs.existsSync(rawDotDotPath), true);

      await k.executor.bootstrapProject('q-dotdot-trav', baseProject('q-dotdot-trav', { repo: { path: mainRepo, worktreeRoot: path.join(root, 'sibling') } }), {
        actor: SYSTEM,
        mutations: [
          nodeCreate('q1', 'q-dotdot-trav', { git: { worktreePath: rawDotDotPath, branch: 'exp/sib/q1' } }),
          { op: 'node.transition', nodeId: 'q1', to: 'running' },
        ],
      });
      await k.executor.bootstrapProject('p-trav2', baseProject('p-trav2', { repo: { path: mainRepo, worktreeRoot: owned2 } }), {
        actor: SYSTEM,
        mutations: [nodeCreate('n1', 'p-trav2', { git: { worktreePath: wt2, branch: 'exp/p/trav2' } })],
      });
      const r2 = await svc.deleteProject('p-trav2', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
      assert.equal(r2.deleted, true);
      assert.equal(r2.worktreesRemoved, 0, 'raw owned2/n/../../sibling/q1 traversal must protect owned2/n');
      assert.equal(fs.existsSync(rawDotDotPath), true, 'raw traversal path must remain accessible');

      // 2c) In-flight write AND persisted redo declaring traversed path protect wt3 & wt4!
      const owned3 = path.join(root, 'owned-trav-3');
      const wt3 = path.join(owned3, 'n');
      await gitEngine.ensureWorktree({ repo: { path: mainRepo } }, { git: { worktreePath: wt3, branch: 'exp/p/trav3', baseCommit: baseSha } });
      const alias3 = path.join(wt3, 'aliasInflight');
      fs.symlinkSync(extQWt, alias3);

      const owned4 = path.join(root, 'owned-trav-4');
      const wt4 = path.join(owned4, 'n');
      await gitEngine.ensureWorktree({ repo: { path: mainRepo } }, { git: { worktreePath: wt4, branch: 'exp/p/trav4', baseCommit: baseSha } });
      const rawRedoDotDot = `${wt4}/../../sibling/q1`;

      await k.executor.bootstrapProject('q-dyn', baseProject('q-dyn', { repo: { path: mainRepo, worktreeRoot: path.join(root, 'wt-qdyn') } }), {
        actor: SYSTEM,
        mutations: [nodeCreate('n-inflight', 'q-dyn'), nodeCreate('n-redo', 'q-dyn')],
      });
      await k.executor.bootstrapProject('p-trav3', baseProject('p-trav3', { repo: { path: mainRepo, worktreeRoot: owned3 } }), {
        actor: SYSTEM,
        mutations: [nodeCreate('n1', 'p-trav3', { git: { worktreePath: wt3, branch: 'exp/p/trav3' } })],
      });
      await k.executor.bootstrapProject('p-trav4', baseProject('p-trav4', { repo: { path: mainRepo, worktreeRoot: owned4 } }), {
        actor: SYSTEM,
        mutations: [nodeCreate('n1', 'p-trav4', { git: { worktreePath: wt4, branch: 'exp/p/trav4' } })],
      });

      let hitSave;
      let resumeSave;
      const hitSaveP = new Promise((r) => { hitSave = r; });
      const resumeSaveP = new Promise((r) => { resumeSave = r; });
      saveNodeHook = async (pid, node) => {
        if (pid === 'q-dyn' && node?.id === 'n-inflight') {
          hitSave();
          await resumeSaveP;
        }
      };
      const inflightP = k.executor.commit('q-dyn', {
        actor: SYSTEM,
        mutations: [{ op: 'node.update', nodeId: 'n-inflight', set: { git: { worktreePath: alias3, branch: 'exp/q/ext' } } }],
      });
      await hitSaveP;
      const r3 = await svc.deleteProject('p-trav3', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
      assert.equal(r3.deleted, true);
      assert.equal(r3.worktreesRemoved, 0, 'in-flight write claiming traversed symlink must protect wt3');
      assert.equal(fs.existsSync(alias3), true);
      saveNodeHook = null;
      resumeSave();
      assert.equal((await inflightP).ok, true);

      // Faulted saveNode -> persisted redo with rawDotDotPath protects wt4!
      saveNodeHook = async (pid, node) => {
        if (pid === 'q-dyn' && node?.id === 'n-redo') throw new Error('injected redo fault');
      };
      await assert.rejects(
        () => k.executor.commit('q-dyn', {
          actor: SYSTEM,
          mutations: [{ op: 'node.update', nodeId: 'n-redo', set: { git: { worktreePath: rawRedoDotDot, branch: 'exp/sib/q1' } } }],
        }),
        /injected redo fault/,
      );
      saveNodeHook = null;
      const r4 = await svc.deleteProject('p-trav4', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
      assert.equal(r4.deleted, true);
      assert.equal(r4.worktreesRemoved, 0, 'persisted redo traversing wt4 must protect wt4');
      assert.equal(fs.existsSync(rawRedoDotDot), true);
      await k.executor.recover('q-dyn');
      assert.equal(s.getNode('q-dyn', 'n-redo')?.git?.worktreePath, rawRedoDotDot);

      // 2d) Positive control: shared ancestor / same root with distinct worktree STILL removes cleanly!
      const sharedRoot = path.join(root, 'owned-shared-ancestor');
      const sibP = path.join(sharedRoot, 'p-wt');
      const sibQ = path.join(sharedRoot, 'q-wt');
      await gitEngine.ensureWorktree({ repo: { path: mainRepo } }, { git: { worktreePath: sibP, branch: 'exp/sh/p', baseCommit: baseSha } });
      await gitEngine.ensureWorktree({ repo: { path: mainRepo } }, { git: { worktreePath: sibQ, branch: 'exp/sh/q', baseCommit: baseSha } });
      await k.executor.bootstrapProject('q-sh', baseProject('q-sh', { repo: { path: mainRepo, worktreeRoot: sharedRoot } }), {
        actor: SYSTEM,
        mutations: [nodeCreate('q1', 'q-sh', { git: { worktreePath: sibQ, branch: 'exp/sh/q' } })],
      });
      await k.executor.bootstrapProject('p-sh', baseProject('p-sh', { repo: { path: mainRepo, worktreeRoot: sharedRoot } }), {
        actor: SYSTEM,
        mutations: [nodeCreate('p1', 'p-sh', { git: { worktreePath: sibP, branch: 'exp/sh/p' } })],
      });
      const rSh = await svc.deleteProject('p-sh', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
      assert.equal(rSh.deleted, true);
      assert.equal(rSh.worktreesRemoved, 1, 'shared ancestor and same-root distinct worktree must not block removal');
      assert.equal(fs.existsSync(sibP), false);
      assert.equal(fs.existsSync(sibQ), true);
    } finally { k.dispose(); await s.close(); }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1y (Batch 3c-1-r5 #3): Complete claim redo (saveNode throws right before
// saving claimed node) MUST be recovered on demand BEFORE release checks in
// BOTH explicit release and stale start rejection (zero raw.release/finalize);
// persistent recovery error conservatively blocks release; steady-state does
// zero tail scans and unused bindings still release cleanly.
// ---------------------------------------------------------------------------
test('T1y. Release decisions recover unconfirmed claim redo before broker.release (explicit release, stale start, fault block, and steady-state zero-scan)', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r5-t1y-'));
  try {
    const buildRedoHarness = async (label, { persistentFault = false } = {}) => {
      const dir = path.join(root, label);
      const domFile = path.join(dir, 'domain.json');
      const cfg = makeKernelConfig(dir);
      const s = await openStore(storeContext(createJsonFileDomain(domFile), cfg));

      let failClaimSave = false;
      let readTailCalls = 0;
      const wrappedStore = new Proxy(s, {
        get(target, prop, receiver) {
          if (prop === 'saveNode') {
            return async (pid, node) => {
              if (failClaimSave && node?.claim) {
                if (!persistentFault) failClaimSave = false;
                throw new Error('injected claim saveNode fault');
              }
              return target.saveNode(pid, node);
            };
          }
          if (prop === 'readEventsAfter') {
            return (...args) => {
              readTailCalls += 1;
              return target.readEventsAfter(...args);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });

      const k = createKernel({ store: wrappedStore });
      await k.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30 },
      }), {
        actor: SYSTEM,
        mutations: [nodeCreate('n1', 'p', { needs: { gpu: 1 } })],
      });
      k.load('p');
      const readNode = (p, n) => wrappedStore.getNode(p, n);
      const budget = createHostBudget({
        readNode,
        readProject: (p) => wrappedStore.getProject(p),
        readNodes: (p) => wrappedStore.listNodes(p),
        commitReservation: createHostBudgetWriter({ store: wrappedStore, kernel: k }),
        clock: () => 1_000,
      });
      const rawLocal = createLocalPoolBroker({
        limits: () => ({ maxRunningNodes: 1, resourcePools: { gpu: 1 } }),
        clock: () => 1_000,
      });
      let rawReleaseCount = 0;
      let finalizeCount = 0;
      const wrappedRaw = {
        ...rawLocal,
        id: 'local-pool',
        async release(leaseId) {
          rawReleaseCount += 1;
          return rawLocal.release(leaseId);
        },
      };
      const budgetBroker = createBudgetBroker({ raw: wrappedRaw, budget, readNode, clock: () => 1_000 });
      const trackedBroker = {
        ...budgetBroker,
        async finalizeRelease(leaseId) {
          finalizeCount += 1;
          return budgetBroker.finalizeRelease(leaseId);
        },
      };
      const brokers = new Map([['local-pool', trackedBroker]]);
      const envA = createDispatchEnvelope({
        projectId: 'p', executor: k.executor, projection: k.projection, brokers,
        launcher: { async start() { return { status: 'started' }; } },
      });
      const envB = createDispatchEnvelope({
        projectId: 'p', executor: k.executor, projection: k.projection, brokers,
        launcher: { async start() { return { status: 'started' }; } },
      });

      const granted = await trackedBroker.acquire({
        requestId: `req-${label}`, projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000,
      });
      assert.equal(granted.status, 'granted');
      const ackBefore = s.getProject('p').counters.eventSeq;

      // Fault saveNode when saving the claimed node -> complete 2-event claim redo sits on disk!
      failClaimSave = true;
      await assert.rejects(
        () => envA.submit(DISPATCHER, {
          kind: 'start', nodeId: 'n1', lease: granted.lease, basis: s.getNode('p', 'n1').rev ?? 0, reason: 'claim redo crash',
        }),
        /injected claim saveNode fault/,
      );
      const tail = s.readEventsAfter('p', ackBefore);
      assert.equal(tail.length, 2, 'complete dispatch/claimed + intent/submitted redo block must sit in tail');
      assert.equal(s.getNode('p', 'n1').claim, undefined, 'store must not yet contain claim before recovery');
      assert.equal(k.projection.getNode('p', 'n1').claim, undefined, 'projection must not yet contain claim before recovery');

      return {
        s, k, budget, rawLocal, trackedBroker, envA, envB, lease: granted.lease,
        getRawReleaseCount: () => rawReleaseCount,
        getFinalizeCount: () => finalizeCount,
        getReadTailCalls: () => readTailCalls,
        resetReadTailCalls: () => { readTailCalls = 0; },
      };
    };

    // 1) Explicit release on envB recovers complete claim redo FIRST -> rejects lease_active, ZERO raw.release/finalize!
    {
      const h = await buildRedoHarness('explicit-release');
      try {
        const rel = await h.envB.submit(DISPATCHER, {
          kind: 'release', broker: 'local-pool', leaseId: h.lease.leaseId, reason: 'release unused',
        });
        assert.equal(rel.ok, false);
        assert.equal(rel.code, 'lease_active');
        assert.equal(h.getRawReleaseCount(), 0);
        assert.equal(h.getFinalizeCount(), 0);
        assert.equal(await h.rawLocal.verify(h.lease, { projectId: 'p', nodeId: 'n1' }), true);
        assert.equal(h.s.getNode('p', 'n1').claim?.leaseId, h.lease.leaseId, 'claim redo must be recovered');
        assert.equal(h.budget.snapshot('p').slotsUsed, 1);

        // Steady-state check: subsequent explicit release does ZERO tail scans!
        h.resetReadTailCalls();
        const rel2 = await h.envB.submit(DISPATCHER, {
          kind: 'release', broker: 'local-pool', leaseId: h.lease.leaseId, reason: 'steady-state check',
        });
        assert.equal(rel2.ok, false);
        assert.equal(rel2.code, 'lease_active');
        assert.equal(h.getReadTailCalls(), 0, 'steady-state release check must do zero tail scans');
      } finally { h.k.dispose(); await h.s.close(); }
    }

    // 2) Stale start (basis=0) on envB recovers complete claim redo FIRST -> ZERO raw.release/finalize!
    {
      const h = await buildRedoHarness('stale-start');
      try {
        const stale = await h.envB.submit(DISPATCHER, {
          kind: 'start', nodeId: 'n1', lease: h.lease, basis: 0, reason: 'stale start',
        });
        assert.equal(stale.ok, false);
        assert.equal(stale.code, 'stale');
        assert.equal(h.getRawReleaseCount(), 0);
        assert.equal(h.getFinalizeCount(), 0);
        assert.equal(await h.rawLocal.verify(h.lease, { projectId: 'p', nodeId: 'n1' }), true);
        assert.equal(h.s.getNode('p', 'n1').claim?.leaseId, h.lease.leaseId, 'claim redo must be recovered');
        assert.equal(h.budget.snapshot('p').slotsUsed, 1);
      } finally { h.k.dispose(); await h.s.close(); }
    }

    // 3) Persistent recovery failure conservatively blocks BOTH explicit release and stale start!
    {
      const h = await buildRedoHarness('persistent-recovery-error', { persistentFault: true });
      try {
        const rel = await h.envB.submit(DISPATCHER, {
          kind: 'release', broker: 'local-pool', leaseId: h.lease.leaseId, reason: 'blocked by recovery fault',
        });
        assert.equal(rel.ok, false);
        assert.equal(rel.code, 'host_budget_held');
        assert.equal(h.getRawReleaseCount(), 0);
        assert.equal(h.getFinalizeCount(), 0);
        assert.equal(await h.rawLocal.verify(h.lease, { projectId: 'p', nodeId: 'n1' }), true);

        const stale = await h.envB.submit(DISPATCHER, {
          kind: 'start', nodeId: 'n1', lease: h.lease, basis: 0, reason: 'stale blocked by recovery fault',
        });
        assert.equal(stale.ok, false);
        assert.equal(stale.code, 'host_budget_held');
        assert.equal(h.getRawReleaseCount(), 0);
        assert.equal(h.getFinalizeCount(), 0);
        assert.equal(await h.rawLocal.verify(h.lease, { projectId: 'p', nodeId: 'n1' }), true);
      } finally { h.k.dispose(); await h.s.close(); }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1z (Batch 3c-1-r5 #4):
// 4a) Archived claimed node (excluded from projection) + cross-project foreign
//     lease on stale start MUST NOT release active owner's lease.
// 4b) Launcher that already committed running+bind+markExternal before throw
//     or late queued MUST NOT drop raw lease or write backoff; concurrent A
//     verify + B clean fail/queued MUST check guard.ok (zero double finalize);
//     true clean unstarted fail/queued still recycles quota cleanly.
// 4c) Explicit release rejects contradictory durable blockers (`resourcesHeld`
//     or `termination.verifiedClean=false`) BEFORE raw.release, matching
//     `host-budget-writer.js`.
// ---------------------------------------------------------------------------
test('T1z. Envelope & budget-broker guard archived claims, foreign-project leases, started-then-throw/queued launchers, dual-start races, and contradictory cleanup blockers', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r5-t1z-'));
  try {
    const buildHarness = async (label, { secondProject = false } = {}) => {
      const dir = path.join(root, label);
      const domFile = path.join(dir, 'domain.json');
      const cfg = makeKernelConfig(dir);
      const s = await openStore(storeContext(createJsonFileDomain(domFile), cfg));
      const k = createKernel({ store: s });
      await k.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30 },
      }), {
        actor: SYSTEM,
        mutations: [nodeCreate('n1', 'p', { needs: { gpu: 1 } })],
      });
      k.load('p');
      if (secondProject) {
        await k.executor.bootstrapProject('q', baseProject('q', {
          config: { maxRunningNodes: 1, resourcePools: { gpu: 1 } },
        }), {
          actor: SYSTEM,
          mutations: [nodeCreate('q1', 'q', { needs: { gpu: 1 } })],
        });
        k.load('q');
      }
      const readNode = (p, n) => s.getNode(p, n);
      const budget = createHostBudget({
        readNode,
        readProject: (p) => s.getProject(p),
        readNodes: (p) => s.listNodes(p),
        commitReservation: createHostBudgetWriter({ store: s, kernel: k }),
        clock: () => 1_000,
      });
      const rawLocal = createLocalPoolBroker({
        limits: () => ({ maxRunningNodes: 1, resourcePools: { gpu: 1 } }),
        clock: () => 1_000,
      });
      let rawReleaseCount = 0;
      let finalizeCount = 0;
      let verifyHook = null;
      const wrappedRaw = {
        ...rawLocal,
        id: 'local-pool',
        async release(leaseId) {
          rawReleaseCount += 1;
          return rawLocal.release(leaseId);
        },
        async verify(lease, scope) {
          if (verifyHook) await verifyHook(lease, scope);
          return rawLocal.verify(lease, scope);
        },
      };
      const budgetBroker = createBudgetBroker({ raw: wrappedRaw, budget, readNode, clock: () => 1_000 });
      const trackedBroker = {
        ...budgetBroker,
        async finalizeRelease(leaseId) {
          finalizeCount += 1;
          return budgetBroker.finalizeRelease(leaseId);
        },
      };
      const brokers = new Map([['local-pool', trackedBroker]]);
      return {
        s, k, budget, rawLocal, trackedBroker, brokers,
        getRawReleaseCount: () => rawReleaseCount,
        getFinalizeCount: () => finalizeCount,
        setVerifyHook: (fn) => { verifyHook = fn; },
      };
    };

    const req = (projectId, nodeId, id) => ({
      requestId: id, projectId, nodeId, amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000,
    });

    // --- 4a-1: Archived claimed node (excluded from projection!) + stale start on envB ---
    {
      const h = await buildHarness('archived-claim');
      try {
        const g = await h.trackedBroker.acquire(req('p', 'n1', 'r-arch'));
        assert.equal(g.status, 'granted');
        let enteredLauncher;
        let resumeLauncher;
        const enteredLauncherP = new Promise((r) => { enteredLauncher = r; });
        const resumeLauncherP = new Promise((r) => { resumeLauncher = r; });
        let rawValidOnResume = false;
        const envA = createDispatchEnvelope({
          projectId: 'p', executor: h.k.executor, projection: h.k.projection, brokers: h.brokers,
          launcher: {
            async start(pid, nid, { lease }) {
              enteredLauncher();
              await resumeLauncherP;
              rawValidOnResume = await h.rawLocal.verify(lease, { projectId: pid, nodeId: nid });
              return { status: 'started' };
            },
          },
        });
        const envB = createDispatchEnvelope({
          projectId: 'p', executor: h.k.executor, projection: h.k.projection, brokers: h.brokers,
          launcher: { async start() { return { status: 'started' }; } },
        });
        const startP = envA.submit(DISPATCHER, {
          kind: 'start', nodeId: 'n1', lease: g.lease, basis: h.s.getNode('p', 'n1').rev ?? 0, reason: 'claim then archive',
        });
        await enteredLauncherP;

        // Legally defer + archive while planned & claimed -> projection hides n1, store keeps claim!
        const arch = await h.k.executor.commit('p', {
          actor: SYSTEM,
          mutations: [
            { op: 'node.setPriority', nodeId: 'n1', priority: { class: 'deferred' } },
            { op: 'node.archive', nodeId: 'n1' },
          ],
        });
        assert.equal(arch.ok, true);
        assert.equal(h.k.projection.getNode('p', 'n1'), undefined, 'projection excludes archived node');
        assert.equal(h.s.getNode('p', 'n1')?.claim?.leaseId, g.lease.leaseId, 'store preserves claim on archived node');

        // envB submits stale start -> hits not_found -> MUST NOT release archived claim's lease!
        const staleRes = await envB.submit(DISPATCHER, {
          kind: 'start', nodeId: 'n1', lease: g.lease, basis: 0, reason: 'stale on archived',
        });
        assert.equal(staleRes.ok, false);
        assert.equal(staleRes.code, 'not_found');
        assert.equal(h.getRawReleaseCount(), 0);
        assert.equal(h.getFinalizeCount(), 0);

        resumeLauncher();
        assert.equal((await startP).ok, true);
        assert.equal(rawValidOnResume, true, 'original launcher must still observe raw.verify === true');
      } finally { h.k.dispose(); await h.s.close(); }
    }

    // --- 4a-2: Cross-project shared broker: q's stale start MUST NOT release p's running lease ---
    {
      const h = await buildHarness('cross-project-stale', { secondProject: true });
      try {
        const g = await h.trackedBroker.acquire(req('p', 'n1', 'r-xproj'));
        assert.equal(g.status, 'granted');
        const envP = createDispatchEnvelope({
          projectId: 'p', executor: h.k.executor, projection: h.k.projection, brokers: h.brokers,
          launcher: {
            async start(pid, nid, { lease }) {
              await h.k.executor.commit(pid, {
                actor: SYSTEM,
                mutations: [{ op: 'node.transition', nodeId: nid, to: 'running', set: { currentAttempt: 1, sessionId: 'sp', lease } }],
              });
              return { status: 'started' };
            },
          },
        });
        const envQ = createDispatchEnvelope({
          projectId: 'q', executor: h.k.executor, projection: h.k.projection, brokers: h.brokers,
          launcher: { async start() { return { status: 'started' }; } },
        });
        assert.equal((await envP.submit(DISPATCHER, {
          kind: 'start', nodeId: 'n1', lease: g.lease, basis: h.s.getNode('p', 'n1').rev ?? 0, reason: 'p running',
        })).ok, true);
        const qStale = await envQ.submit(DISPATCHER, {
          kind: 'start', nodeId: 'q1', lease: g.lease, basis: 0, reason: 'foreign stale start',
        });
        assert.equal(qStale.ok, false);
        assert.equal(h.getRawReleaseCount(), 0);
        assert.equal(h.getFinalizeCount(), 0);
        assert.equal(await h.rawLocal.verify(g.lease, { projectId: 'p', nodeId: 'n1' }), true);
      } finally { h.k.dispose(); await h.s.close(); }
    }

    // --- 4b-1 & 4b-2: Launcher commits running+bind+markExternal, then THROWS or returns late QUEUED ---
    for (const mode of ['throw', 'queued']) {
      const h = await buildHarness(`started-then-${mode}`);
      try {
        const g = await h.trackedBroker.acquire(req('p', 'n1', `r-${mode}`));
        assert.equal(g.status, 'granted');
        const env = createDispatchEnvelope({
          projectId: 'p', executor: h.k.executor, projection: h.k.projection, brokers: h.brokers,
          launcher: {
            async start(pid, nid, { lease }) {
              await h.k.executor.commit(pid, {
                actor: SYSTEM,
                mutations: [{ op: 'node.transition', nodeId: nid, to: 'running', set: { currentAttempt: 1, sessionId: 's1', lease } }],
              });
              const tok = h.trackedBroker.tokenFor(lease.leaseId);
              assert.equal((await h.budget.bind(tok, { brokerId: 'local-pool', leaseId: lease.leaseId, attempt: 1, sessionId: 's1' })).ok, true);
              assert.equal((await h.budget.markExternal(tok)).ok, true);
              if (mode === 'throw') throw new Error('simulated lost start reply');
              return { startOutcome: { status: 'queued' } };
            },
          },
        });
        const res = await env.submit(DISPATCHER, {
          kind: 'start', nodeId: 'n1', lease: g.lease, basis: h.s.getNode('p', 'n1').rev ?? 0, reason: `start ${mode}`,
        });
        assert.equal(res.startOutcome?.status, 'held');
        assert.equal(h.getRawReleaseCount(), 0, `${mode}: must NOT release raw lease after running+effectStarted`);
        assert.equal(h.getFinalizeCount(), 0, `${mode}: must NOT call finalize`);
        assert.equal(await h.rawLocal.verify(g.lease, { projectId: 'p', nodeId: 'n1' }), true);
        const live = h.s.getNode('p', 'n1');
        assert.equal(live.status, 'running');
        assert.equal(live.hostBudgetReservation?.effectStarted, true);
        assert.equal(live.dispatchHold, undefined, `${mode}: must NOT write backoff hold onto running node`);
        assert.equal(live.dispatchFailures, undefined, `${mode}: must NOT increment dispatchFailures on running node`);
      } finally { h.k.dispose(); await h.s.close(); }
    }

    // --- 4b-3: Dual-envelope same-lease race: pause A in verify, B cleanly throws/queued, then resume A -> ZERO double finalize! ---
    for (const mode of ['throw', 'queued']) {
      const h = await buildHarness(`dual-verify-race-${mode}`);
      try {
        const g = await h.trackedBroker.acquire(req('p', 'n1', `r-dual-${mode}`));
        assert.equal(g.status, 'granted');
        let aEnteredVerify;
        let aResumeVerify;
        const aEnteredVerifyP = new Promise((r) => { aEnteredVerify = r; });
        const aResumeVerifyP = new Promise((r) => { aResumeVerify = r; });
        let verifyCount = 0;
        h.setVerifyHook(async () => {
          verifyCount += 1;
          if (verifyCount === 1) {
            aEnteredVerify();
            await aResumeVerifyP;
          }
        });
        const envA = createDispatchEnvelope({
          projectId: 'p', executor: h.k.executor, projection: h.k.projection, brokers: h.brokers,
          launcher: { async start() { return { status: 'started' }; } },
        });
        const envB = createDispatchEnvelope({
          projectId: 'p', executor: h.k.executor, projection: h.k.projection, brokers: h.brokers,
          launcher: {
            async start() {
              if (mode === 'throw') throw new Error('clean unstarted failure during A verify');
              return { startOutcome: { status: 'queued' } };
            },
          },
        });
        const basis = h.s.getNode('p', 'n1').rev ?? 0;
        const startAP = envA.submit(DISPATCHER, { kind: 'start', nodeId: 'n1', lease: g.lease, basis, reason: 'A start' });
        await aEnteredVerifyP;

        // B wins claim and enters launcher while A still holds `starting` -> guard.ok is false -> B must NOT release!
        const resB = await envB.submit(DISPATCHER, { kind: 'start', nodeId: 'n1', lease: g.lease, basis, reason: 'B start' });
        assert.equal(resB.startOutcome?.status, 'held');
        assert.equal(h.getRawReleaseCount(), 0, `${mode}: B must not call raw.release when transition guard failed`);
        assert.equal(h.getFinalizeCount(), 0, `${mode}: B must not call finalize when transition guard failed`);

        // Resume A -> A sees B's durable claim and does NOT call raw.release or finalize either!
        aResumeVerify();
        const resA = await startAP;
        assert.equal(resA.ok, false);
        assert.equal(h.getRawReleaseCount(), 0);
        assert.equal(h.getFinalizeCount(), 0);
        assert.equal(await h.rawLocal.verify(g.lease, { projectId: 'p', nodeId: 'n1' }), true);
      } finally { h.k.dispose(); await h.s.close(); }
    }

    // --- 4b-4: Positive control — genuine clean unstarted throw & queued STILL recycle quota cleanly ---
    for (const mode of ['throw', 'queued']) {
      const h = await buildHarness(`clean-unstarted-${mode}`);
      try {
        const g = await h.trackedBroker.acquire(req('p', 'n1', `r-clean-${mode}`));
        assert.equal(g.status, 'granted');
        const env = createDispatchEnvelope({
          projectId: 'p', executor: h.k.executor, projection: h.k.projection, brokers: h.brokers,
          launcher: {
            async start() {
              if (mode === 'throw') throw new Error('clean unstarted error');
              return { startOutcome: { status: 'queued' } };
            },
          },
        });
        const res = await env.submit(DISPATCHER, {
          kind: 'start', nodeId: 'n1', lease: g.lease, basis: h.s.getNode('p', 'n1').rev ?? 0, reason: `clean ${mode}`,
        });
        assert.equal(res.ok, mode === 'queued');
        assert.equal(h.getRawReleaseCount(), 1, `${mode}: clean unstarted failure must release raw once`);
        assert.equal(h.getFinalizeCount(), 1, `${mode}: clean unstarted failure must finalize once`);
        assert.equal(h.budget.snapshot('p').slotsUsed, 0);
        assert.equal(h.s.getNode('p', 'n1').claim, undefined);
      } finally { h.k.dispose(); await h.s.close(); }
    }

    // --- 4c: Explicit release rejects contradictory durable blockers BEFORE raw.release ---
    {
      const h = await buildHarness('contradictory-cleanup-blockers');
      try {
        const g = await h.trackedBroker.acquire(req('p', 'n1', 'r-blocker'));
        assert.equal(g.status, 'granted');
        const env = createDispatchEnvelope({
          projectId: 'p', executor: h.k.executor, projection: h.k.projection, brokers: h.brokers,
          launcher: {
            async start(pid, nid, { lease }) {
              await h.k.executor.commit(pid, {
                actor: SYSTEM,
                mutations: [{ op: 'node.transition', nodeId: nid, to: 'running', set: { currentAttempt: 1, sessionId: 'sb', lease } }],
              });
              const tok = h.trackedBroker.tokenFor(lease.leaseId);
              assert.equal((await h.budget.bind(tok, { brokerId: 'local-pool', leaseId: lease.leaseId, attempt: 1, sessionId: 'sb' })).ok, true);
              assert.equal((await h.budget.markExternal(tok)).ok, true);
              return { status: 'started' };
            },
          },
        });
        assert.equal((await env.submit(DISPATCHER, {
          kind: 'start', nodeId: 'n1', lease: g.lease, basis: h.s.getNode('p', 'n1').rev ?? 0, reason: 'start',
        })).ok, true);

        // Transition to failed, unset lease, set matching hostBudgetCleanup.verifiedClean=true,
        // BUT retain `resourcesHeld: { gpu: 1 }` -> MUST reject BEFORE raw.release!
        await h.k.executor.commit('p', {
          actor: SYSTEM,
          mutations: [
            { op: 'node.transition', nodeId: 'n1', to: 'failed' },
            {
              op: 'node.update', nodeId: 'n1',
              set: { hostBudgetCleanup: { verifiedClean: true, attempt: 1, sessionId: 'sb' }, resourcesHeld: { gpu: 1 } },
              unset: ['lease'],
            },
          ],
        });
        const rHeld = await env.submit(DISPATCHER, {
          kind: 'release', broker: 'local-pool', leaseId: g.lease.leaseId, reason: 'contradictory resourcesHeld',
        });
        assert.equal(rHeld.ok, false);
        assert.equal(rHeld.code, 'lease_active');
        assert.equal(h.getRawReleaseCount(), 0, 'resourcesHeld must reject before raw.release');
        assert.equal(h.getFinalizeCount(), 0);
        assert.equal(await h.rawLocal.verify(g.lease, { projectId: 'p', nodeId: 'n1' }), true);

        // Unset resourcesHeld, BUT set `termination: { verifiedClean: false }` -> MUST STILL reject BEFORE raw.release!
        await h.k.executor.commit('p', {
          actor: SYSTEM,
          mutations: [{
            op: 'node.update', nodeId: 'n1',
            set: { termination: { verifiedClean: false } },
            unset: ['resourcesHeld'],
          }],
        });
        const rTermFalse = await env.submit(DISPATCHER, {
          kind: 'release', broker: 'local-pool', leaseId: g.lease.leaseId, reason: 'contradictory termination.verifiedClean=false',
        });
        assert.equal(rTermFalse.ok, false);
        assert.equal(rTermFalse.code, 'lease_active');
        assert.equal(h.getRawReleaseCount(), 0, 'termination.verifiedClean=false must reject before raw.release');
        assert.equal(h.getFinalizeCount(), 0);
        assert.equal(await h.rawLocal.verify(g.lease, { projectId: 'p', nodeId: 'n1' }), true);

        // Clear termination.verifiedClean=false -> now truly clean -> authorized release succeeds!
        await h.k.executor.commit('p', {
          actor: SYSTEM,
          mutations: [{ op: 'node.update', nodeId: 'n1', unset: ['termination'] }],
        });
        const rClean = await env.submit(DISPATCHER, {
          kind: 'release', broker: 'local-pool', leaseId: g.lease.leaseId, reason: 'truly clean release',
        });
        assert.equal(rClean.ok, true);
        assert.equal(h.getRawReleaseCount(), 1);
        assert.equal(h.getFinalizeCount(), 1);
        assert.equal(h.budget.snapshot('p').slotsUsed, 0);
      } finally { h.k.dispose(); await h.s.close(); }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1aa (Batch 3c-1-r6 #1): POSIX non-UTF-8 intermediate symlink hops in live
// projects (`bad<0xff>/../owned/n/..independent` & `bad<0xff>/../owned/n`) MUST
// be resolved using raw OS bytes (protecting live repo, worktree, in-flight
// claims, and persisted redo tails), and genuinely ambiguous paths (`ELOOP`)
// MUST fail closed — while unconfigured fields & normal uncreated paths on
// live projects do NOT block unrelated deletions.
// ---------------------------------------------------------------------------
test('T1aa. deleteProject resolves POSIX raw-byte symlink hops for live/in-flight/redo protection and fails closed on ambiguous paths without blocking unconfigured or uncreated paths', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r6-t1aa-'));
  const fakeCtx = { effect: () => {}, get: () => null, logger: { info() {}, warn() {} } };
  const humanExec = { kind: 'human', id: 'human-op' };
  const noteBytes = Buffer.from('PERSONAL-NOTE-R6\n');
  try {
    const mainRepo = path.join(root, 'main-repo');
    const baseSha = initTempGitRepo(mainRepo);
    const gitEngine = makeRealGitEngine();

    const domFile = path.join(root, 'domain.json');
    const cfg = makeKernelConfig(root);
    const s = await openStore(storeContext(createJsonFileDomain(domFile), cfg));
    let saveNodeHook = null;
    const wrappedStore = new Proxy(s, {
      get(target, prop, receiver) {
        if (prop === 'saveNode') {
          return async (pid, node) => {
            if (saveNodeHook) await saveNodeHook(pid, node);
            return target.saveNode(pid, node);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const k = createKernel({ store: wrappedStore });
    const svc = createLabService({
      ctx: fakeCtx, store: wrappedStore, kernel: k, git: gitEngine,
      runtime: null, transcript: null, orchestrator: null, auto: null, cluster: null, clusterAdmin: null,
    });

    try {
      if (process.platform !== 'win32') {
        const badDir = Buffer.concat([Buffer.from(`${root}/bad`), Buffer.from([0xff])]);
        fs.mkdirSync(badDir);

        // 1) Exact repro: `q` running with pure ASCII symlink `q-alias -> bad<0xff>/../owned1/n/..independent`
        const owned1 = path.join(root, 'owned1');
        const wt1 = path.join(owned1, 'n');
        await gitEngine.ensureWorktree({ repo: { path: mainRepo } }, { git: { worktreePath: wt1, branch: 'exp/p1/n', baseCommit: baseSha } });
        const qRepo = path.join(wt1, '..independent');
        const qSha = initTempGitRepo(qRepo);
        const qNote = path.join(qRepo, 'personal-note');
        fs.writeFileSync(qNote, noteBytes);
        const qAlias = path.join(root, 'q-alias');
        fs.symlinkSync(Buffer.concat([badDir, Buffer.from('/../owned1/n/..independent')]), qAlias);
        assert.equal(fs.realpathSync.native(qAlias), fs.realpathSync(qRepo));
        assert.equal(execFileSync('git', ['-C', qAlias, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' }).trim(), 'true');

        const qExtWt = path.join(root, 'q-ext-wts', 'q1');
        await gitEngine.ensureWorktree({ repo: { path: qRepo } }, { git: { worktreePath: qExtWt, branch: 'exp/q1/n', baseCommit: qSha } });
        await k.executor.bootstrapProject('q-nonutf8-repo', baseProject('q-nonutf8-repo', {
          repo: { path: qAlias, worktreeRoot: path.join(root, 'q-ext-wts') },
        }), {
          actor: SYSTEM,
          mutations: [
            nodeCreate('q1', 'q-nonutf8-repo', { git: { worktreePath: qExtWt, branch: 'exp/q1/n' } }),
            { op: 'node.transition', nodeId: 'q1', to: 'running' },
          ],
        });
        await k.executor.bootstrapProject('p-nonutf8-repo', baseProject('p-nonutf8-repo', {
          repo: { path: mainRepo, worktreeRoot: owned1 },
        }), {
          actor: SYSTEM,
          mutations: [nodeCreate('n1', 'p-nonutf8-repo', { git: { worktreePath: wt1, branch: 'exp/p1/n' } })],
        });
        const r1 = await svc.deleteProject('p-nonutf8-repo', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
        assert.equal(r1.deleted, true);
        assert.equal(r1.worktreesRemoved, 0, 'non-UTF-8 symlink hop into owned1/n/..independent must block deletion');
        assert.equal(s.getNode('q-nonutf8-repo', 'q1')?.status, 'running');
        assert.equal(fs.existsSync(path.join(qRepo, '.git')), true);
        assert.deepEqual(fs.readFileSync(qNote), noteBytes);

        // 2) Live `q2` node `git.worktreePath` via `bad<0xff>/../owned2/n`
        const owned2 = path.join(root, 'owned2');
        const wt2 = path.join(owned2, 'n');
        await gitEngine.ensureWorktree({ repo: { path: mainRepo } }, { git: { worktreePath: wt2, branch: 'exp/p2/n', baseCommit: baseSha } });
        const wt2Marker = path.join(wt2, 'wt2.marker');
        fs.writeFileSync(wt2Marker, noteBytes);
        const q2WtAlias = path.join(root, 'q2-wt-alias');
        fs.symlinkSync(Buffer.concat([badDir, Buffer.from('/../owned2/n')]), q2WtAlias);
        assert.equal(fs.realpathSync.native(q2WtAlias), fs.realpathSync(wt2));

        await k.executor.bootstrapProject('q-nonutf8-wt', baseProject('q-nonutf8-wt', {
          repo: { path: mainRepo, worktreeRoot: path.join(root, 'q2-wts') },
        }), {
          actor: SYSTEM,
          mutations: [nodeCreate('q2', 'q-nonutf8-wt', { git: { worktreePath: q2WtAlias, branch: 'exp/p2/n' } })],
        });
        await k.executor.bootstrapProject('p-nonutf8-wt', baseProject('p-nonutf8-wt', {
          repo: { path: mainRepo, worktreeRoot: owned2 },
        }), {
          actor: SYSTEM,
          mutations: [nodeCreate('n1', 'p-nonutf8-wt', { git: { worktreePath: wt2, branch: 'exp/p2/n' } })],
        });
        const r2 = await svc.deleteProject('p-nonutf8-wt', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
        assert.equal(r2.deleted, true);
        assert.equal(r2.worktreesRemoved, 0, 'non-UTF-8 symlink hop in live node worktreePath must block deletion');
        assert.equal(fs.existsSync(wt2), true);
        assert.deepEqual(fs.readFileSync(wt2Marker), noteBytes);

        // 3) In-flight write AND faulted persisted redo using non-UTF-8 symlink hop
        const owned3 = path.join(root, 'owned3');
        const wt3 = path.join(owned3, 'n');
        await gitEngine.ensureWorktree({ repo: { path: mainRepo } }, { git: { worktreePath: wt3, branch: 'exp/p3/n', baseCommit: baseSha } });
        const q3Alias = path.join(root, 'q3-inflight-alias');
        fs.symlinkSync(Buffer.concat([badDir, Buffer.from('/../owned3/n')]), q3Alias);

        const owned4 = path.join(root, 'owned4');
        const wt4 = path.join(owned4, 'n');
        await gitEngine.ensureWorktree({ repo: { path: mainRepo } }, { git: { worktreePath: wt4, branch: 'exp/p4/n', baseCommit: baseSha } });
        const q4Alias = path.join(root, 'q4-redo-alias');
        fs.symlinkSync(Buffer.concat([badDir, Buffer.from('/../owned4/n')]), q4Alias);

        await k.executor.bootstrapProject('q-dyn-r6', baseProject('q-dyn-r6', {
          repo: { path: mainRepo, worktreeRoot: path.join(root, 'q-dyn-wts') },
        }), {
          actor: SYSTEM,
          mutations: [nodeCreate('n-in', 'q-dyn-r6'), nodeCreate('n-redo', 'q-dyn-r6')],
        });
        await k.executor.bootstrapProject('p3', baseProject('p3', { repo: { path: mainRepo, worktreeRoot: owned3 } }), {
          actor: SYSTEM,
          mutations: [nodeCreate('n1', 'p3', { git: { worktreePath: wt3, branch: 'exp/p3/n' } })],
        });
        await k.executor.bootstrapProject('p4', baseProject('p4', { repo: { path: mainRepo, worktreeRoot: owned4 } }), {
          actor: SYSTEM,
          mutations: [nodeCreate('n1', 'p4', { git: { worktreePath: wt4, branch: 'exp/p4/n' } })],
        });

        let hitSave;
        let releaseSave;
        const hitSaveP = new Promise((r) => { hitSave = r; });
        const releaseSaveP = new Promise((r) => { releaseSave = r; });
        saveNodeHook = async (pid, node) => {
          if (pid === 'q-dyn-r6' && node?.id === 'n-in') {
            hitSave();
            await releaseSaveP;
          }
        };
        const inP = k.executor.commit('q-dyn-r6', {
          actor: SYSTEM,
          mutations: [{ op: 'node.update', nodeId: 'n-in', set: { git: { worktreePath: q3Alias, branch: 'exp/p3/n' } } }],
        });
        await hitSaveP;
        const r3 = await svc.deleteProject('p3', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
        assert.equal(r3.deleted, true);
        assert.equal(r3.worktreesRemoved, 0, 'in-flight claim via non-UTF-8 hop must protect wt3');
        assert.equal(fs.existsSync(wt3), true);
        saveNodeHook = null;
        releaseSave();
        assert.equal((await inP).ok, true);

        saveNodeHook = async (pid, node) => {
          if (pid === 'q-dyn-r6' && node?.id === 'n-redo') throw new Error('injected fault');
        };
        await assert.rejects(
          () => k.executor.commit('q-dyn-r6', {
            actor: SYSTEM,
            mutations: [{ op: 'node.update', nodeId: 'n-redo', set: { git: { worktreePath: q4Alias, branch: 'exp/p4/n' } } }],
          }),
          /injected fault/,
        );
        saveNodeHook = null;
        const r4 = await svc.deleteProject('p4', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
        assert.equal(r4.deleted, true);
        assert.equal(r4.worktreesRemoved, 0, 'persisted redo via non-UTF-8 hop must protect wt4');
        assert.equal(fs.existsSync(wt4), true);
        await k.executor.recover('q-dyn-r6');
      }

      // 4) Unconfigured fields & normal uncreated paths on live projects MUST NOT act as global conflict!
      await k.executor.bootstrapProject('q-uncreated', baseProject('q-uncreated', {
        repo: { path: path.join(root, 'not-yet-created-repo'), worktreeRoot: path.join(root, 'not-yet-created-wts') },
      }), {
        actor: SYSTEM,
        mutations: [nodeCreate('qu1', 'q-uncreated', { git: { worktreePath: null, branch: null } })],
      });
      await k.executor.bootstrapProject('q-empty-fields', baseProject('q-empty-fields', {
        repo: { path: mainRepo },
      }), {
        actor: SYSTEM,
        mutations: [nodeCreate('qe1', 'q-empty-fields')],
      });
      const okRoot = path.join(root, 'owned-clean-ok');
      const okWt = path.join(okRoot, 'n');
      await gitEngine.ensureWorktree({ repo: { path: mainRepo } }, { git: { worktreePath: okWt, branch: 'exp/ok/n', baseCommit: baseSha } });
      await k.executor.bootstrapProject('p-clean-ok', baseProject('p-clean-ok', {
        repo: { path: mainRepo, worktreeRoot: okRoot },
      }), {
        actor: SYSTEM,
        mutations: [nodeCreate('n1', 'p-clean-ok', { git: { worktreePath: okWt, branch: 'exp/ok/n' } })],
      });
      const rOk = await svc.deleteProject('p-clean-ok', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
      assert.equal(rOk.deleted, true);
      assert.equal(rOk.worktreesRemoved, 1, 'unconfigured fields and normal uncreated paths must not block unrelated cleanup');
      assert.equal(fs.existsSync(okWt), false);

      // 5) Genuinely unprovable `ELOOP` symlink cycle on a live project MUST fail closed!
      if (process.platform !== 'win32') {
        const loopA = path.join(root, 'loop-a');
        const loopB = path.join(root, 'loop-b');
        fs.symlinkSync(loopB, loopA);
        fs.symlinkSync(loopA, loopB);
        await k.executor.bootstrapProject('q-eloop', baseProject('q-eloop', {
          repo: { path: loopA, worktreeRoot: path.join(root, 'q-eloop-wts') },
        }), {
          actor: SYSTEM,
          mutations: [nodeCreate('ql1', 'q-eloop')],
        });
        const ambRoot = path.join(root, 'owned-amb');
        const ambWt = path.join(ambRoot, 'n');
        await gitEngine.ensureWorktree({ repo: { path: mainRepo } }, { git: { worktreePath: ambWt, branch: 'exp/amb/n', baseCommit: baseSha } });
        await k.executor.bootstrapProject('p-amb', baseProject('p-amb', {
          repo: { path: mainRepo, worktreeRoot: ambRoot },
        }), {
          actor: SYSTEM,
          mutations: [nodeCreate('n1', 'p-amb', { git: { worktreePath: ambWt, branch: 'exp/amb/n' } })],
        });
        const rAmb = await svc.deleteProject('p-amb', { removeWorktrees: true, humanConfirmed: true, exec: humanExec });
        assert.equal(rAmb.deleted, true);
        assert.equal(rAmb.worktreesRemoved, 0, 'genuinely ambiguous ELOOP path on live project must fail closed');
        assert.equal(fs.existsSync(ambWt), true);
      }
    } finally { k.dispose(); await s.close(); }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1ab (Batch 3c-1-r6 #2): Real `index.js:270` sandbox NO_CAPACITY integration
// test (`store + kernel + createHostBudget/Writer + createBudgetBroker(createSandboxAdmissionBroker)
// + createHostAdmission + createSandboxRuntime`), plus uncleaned / changed-owner
// / late-queued negative controls.
// ---------------------------------------------------------------------------
test('T1ab. Real sandbox-runtime + Host budget/admission chain settles confirmed-clean NO_CAPACITY and retries to attempt 2 while holding uncleaned or changed-owner queues', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r6-t1ab-'));
  try {
    const buildRealSandboxChain = async (label, { prepareImpl }) => {
      const dir = path.join(root, label);
      const domFile = path.join(dir, 'domain.json');
      const cfg = makeKernelConfig(dir);
      let now = 10_000;
      const clock = () => now;
      const s = await openStore(storeContext(createJsonFileDomain(domFile), cfg));
      const k = createKernel({ store: s, clock });
      await k.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30 },
      }), {
        actor: SYSTEM,
        mutations: [
          nodeCreate('n1', 'p', {
            needs: { gpu: 1 },
            execution: { profile: 'remote', driver: 'dsh', sandboxProfile: 'pclab27' },
          }),
          nodeCreate('n2', 'p', {
            needs: { gpu: 1 },
            execution: { profile: 'remote', driver: 'dsh', sandboxProfile: 'pclab27' },
          }),
        ],
      });
      k.load('p');

      const readNode = (p, n) => s.getNode(p, n);
      const budget = createHostBudget({
        readNode,
        readProject: (p) => s.getProject(p),
        readNodes: (p) => s.listNodes(p),
        commitReservation: createHostBudgetWriter({ store: s, kernel: k }),
        clock,
      });
      const rawSandbox = createSandboxAdmissionBroker({
        limits: () => ({ maxRunningNodes: 1, resourcePools: { gpu: 1 } }),
        readNode,
        clock,
      });
      let rawReleaseCount = 0;
      let finalizeCount = 0;
      const wrappedRaw = {
        ...rawSandbox,
        id: 'sandbox-admission',
        async release(leaseId) {
          rawReleaseCount += 1;
          return rawSandbox.release(leaseId);
        },
      };
      const budgetBroker = createBudgetBroker({ raw: wrappedRaw, budget, readNode, clock });
      const trackedBroker = {
        ...budgetBroker,
        async finalizeRelease(leaseId) {
          finalizeCount += 1;
          return budgetBroker.finalizeRelease(leaseId);
        },
      };
      const brokers = new Map([['sandbox-admission', trackedBroker]]);

      let sandboxRuntime;
      const hostAdmission = createHostAdmission({
        store: s,
        kernel: k,
        budget,
        brokersFor: async () => brokers,
        start: (pid, nid, opts) => sandboxRuntime.start(pid, nid, opts),
        clock,
      });
      const sandboxAdmission = {
        request: hostAdmission.request,
        verify: hostAdmission.verify,
        beforeEffects: hostAdmission.beforeEffects,
        release: (pid, lease) => hostAdmission.release(pid, lease.nodeId, lease),
        finalize: (pid, nid) => hostAdmission.finalize(pid, nid),
      };
      const backend = {
        isSandbox(node) { return Boolean(node?.execution?.sandboxProfile); },
        async preflight() { return { ready: true, blockers: [] }; },
        async prepare(project, node, opts) {
          return prepareImpl({ store: s, kernel: k, project, node, opts, clock });
        },
        async release() { return { verifiedClean: true }; },
        async status() { return { state: 'released', verifiedClean: true }; },
      };
      sandboxRuntime = createSandboxRuntime({
        ctx: { logger: { info() {}, warn() {} } },
        store: s,
        kernel: k,
        git: {
          async ensureWorktree(project, node) {
            return { worktreePath: path.join(dir, 'wt', node.id), branch: `exp/${node.id}` };
          },
        },
        backend,
        admission: sandboxAdmission,
        worker: {
          select: () => ({ ok: true, provider: 'mock', model: 'mock-1' }),
          anchor: async () => ({ id: 'anchor-1' }),
          options: () => ({}),
          schema: {},
        },
        clock,
      });
      return {
        s, k, budget, rawSandbox, trackedBroker, hostAdmission, sandboxRuntime,
        advanceClock: (ms) => { now += ms; },
        getRawReleaseCount: () => rawReleaseCount,
        getFinalizeCount: () => finalizeCount,
      };
    };

    // 1) Positive integration: prepare writes confirmed-clean released opensandbox binding + returns queued ->
    //    NO_CAPACITY (retryable=true), slotsUsed=0, pumpLeases after +5100ms retries to attempt=2, and n2 can be granted!
    {
      let prepareCalls = 0;
      const h = await buildRealSandboxChain('clean-no-capacity', {
        async prepareImpl({ store, kernel, project, node, clock }) {
          prepareCalls += 1;
          const binding = {
            backend: 'opensandbox',
            bindingId: `sbx-${node.id}-att-${node.currentAttempt}`,
            profile: node.admission.profile,
            attempt: node.currentAttempt,
            sessionId: node.sessionId,
            state: 'released',
            verifiedClean: true,
            operations: {
              prepare: { id: `op-prep-${prepareCalls}`, action: 'prepare', state: 'completed', finishedAt: clock() },
            },
          };
          await store.withProjectLock(project.id, () => store.withWritePermit(() => kernel.executor.commitLocked(project.id, {
            actor: SYSTEM,
            mutations: [{ op: 'node.update', nodeId: node.id, set: { sandbox: binding }, eventType: 'node/sandbox_prepared' }],
          })));
          return { status: 'queued', binding };
        },
      });
      try {
        const res1 = await h.sandboxRuntime.start('p', 'n1');
        assert.equal(res1.startOutcome?.status, 'queued', JSON.stringify(res1));
        assert.equal(res1.startOutcome?.code, 'NO_CAPACITY');
        assert.equal(res1.startOutcome?.retryable, true);
        assert.equal(res1.startOutcome?.verifiedClean, true);
        assert.equal(h.getRawReleaseCount(), 1, 'confirmed-clean NO_CAPACITY must release admission lease');
        assert.equal(h.getFinalizeCount(), 1, 'confirmed-clean NO_CAPACITY must finalize Host budget');
        assert.equal(h.budget.snapshot('p').slotsUsed, 0, 'single slot must be freed after confirmed-clean NO_CAPACITY');
        const n1After1 = h.s.getNode('p', 'n1');
        assert.equal(n1After1.status, 'planned');
        assert.equal(n1After1.currentAttempt, 1);
        assert.equal(n1After1.claim, undefined);
        assert.equal(n1After1.admission, undefined);
        assert.equal(n1After1.hostBudgetReservation, undefined);
        assert.equal(n1After1.dispatchHold, undefined);
        assert.equal(n1After1.resourceWait?.backend, 'opensandbox');

        // Second node `n2` MUST now be grantable on the freed single slot/single GPU!
        const acqN2 = await h.trackedBroker.acquire({
          requestId: 'req-n2-after-n1-queued',
          projectId: 'p',
          nodeId: 'n2',
          amount: 1,
          resources: { gpu: 1 },
          sandboxProfile: 'pclab27',
          forAttempt: 1,
          execution: { profile: 'remote', driver: 'dsh', sandboxProfile: 'pclab27' },
          walltimeMs: 60_000,
        });
        assert.equal(acqN2.status, 'granted', 'n2 must be granted once n1 freed slot on NO_CAPACITY');
        // Release unused n2 lease so n1 can retry cleanly at +5100ms
        assert.equal((await h.trackedBroker.release(acqN2.lease.leaseId, { requireCleanOwner: true })).released, true);
        assert.equal((await h.trackedBroker.finalizeRelease(acqN2.lease.leaseId)).released, true);
        assert.equal(h.budget.snapshot('p').slotsUsed, 0);

        // Advance clock by +5100ms and pumpLeases -> n1 retries cleanly to attempt=2!
        h.advanceClock(5100);
        await h.sandboxRuntime.pumpLeases();
        assert.equal(prepareCalls, 2, 'pumpLeases after +5100ms must retry n1');
        assert.equal(h.s.getNode('p', 'n1').currentAttempt, 2, 'n1 must advance to attempt 2 on retry');
        assert.equal(h.budget.snapshot('p').slotsUsed, 0);
      } finally { await h.sandboxRuntime.dispose(); h.k.dispose(); await h.s.close(); }
    }

    // 2) Negative controls directly on envelope with real sandbox-admission + budgetBroker:
    //    uncleaned binding (verifiedClean=false / pending op / state='ready') and changed owner / late queued MUST stay held (0 release)!
    for (const badCase of ['uncleaned-binding', 'pending-op', 'still-ready', 'running-late-queued', 'wrong-attempt']) {
      const dir = path.join(root, `neg-${badCase}`);
      const domFile = path.join(dir, 'domain.json');
      const cfg = makeKernelConfig(dir);
      const s = await openStore(storeContext(createJsonFileDomain(domFile), cfg));
      const k = createKernel({ store: s });
      await k.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30 },
      }), {
        actor: SYSTEM,
        mutations: [nodeCreate('n1', 'p', {
          needs: { gpu: 1 },
          execution: { profile: 'remote', driver: 'dsh', sandboxProfile: 'pclab27' },
        })],
      });
      k.load('p');
      const readNode = (p, n) => s.getNode(p, n);
      const budget = createHostBudget({
        readNode,
        readProject: (p) => s.getProject(p),
        readNodes: (p) => s.listNodes(p),
        commitReservation: createHostBudgetWriter({ store: s, kernel: k }),
        clock: () => 1_000,
      });
      const rawSandbox = createSandboxAdmissionBroker({
        limits: () => ({ maxRunningNodes: 1, resourcePools: { gpu: 1 } }),
        readNode,
        clock: () => 1_000,
      });
      let rawRelCount = 0;
      let finCount = 0;
      const wrappedRaw = {
        ...rawSandbox,
        id: 'sandbox-admission',
        async release(id) { rawRelCount += 1; return rawSandbox.release(id); },
      };
      const bb = createBudgetBroker({ raw: wrappedRaw, budget, readNode, clock: () => 1_000 });
      const tracked = {
        ...bb,
        async finalizeRelease(id) { finCount += 1; return bb.finalizeRelease(id); },
      };
      try {
        const g = await tracked.acquire({
          requestId: `neg-${badCase}`,
          projectId: 'p',
          nodeId: 'n1',
          amount: 1,
          resources: { gpu: 1 },
          sandboxProfile: 'pclab27',
          forAttempt: 1,
          execution: { profile: 'remote', driver: 'dsh', sandboxProfile: 'pclab27' },
          walltimeMs: 60_000,
        });
        assert.equal(g.status, 'granted');
        const env = createDispatchEnvelope({
          projectId: 'p', executor: k.executor, projection: k.projection, brokers: new Map([['sandbox-admission', tracked]]),
          launcher: {
            async start(pid, nid, { lease }) {
              await k.executor.commit(pid, {
                actor: SYSTEM,
                mutations: [{ op: 'node.update', nodeId: nid, set: { currentAttempt: 1, sessionId: 's-neg' } }],
              });
              const tok = tracked.tokenFor(lease.leaseId);
              assert.equal((await budget.bind(tok, { brokerId: 'sandbox-admission', leaseId: lease.leaseId, launchGeneration: lease.launchGeneration, attempt: 1, sessionId: 's-neg' })).ok, true);
              assert.equal((await budget.markExternal(tok)).ok, true);
              const badSandbox = badCase === 'uncleaned-binding'
                ? { backend: 'opensandbox', bindingId: 'b1', profile: 'pclab27', attempt: 1, sessionId: 's-neg', state: 'released', verifiedClean: false, operations: {} }
                : badCase === 'pending-op'
                  ? { backend: 'opensandbox', bindingId: 'b1', profile: 'pclab27', attempt: 1, sessionId: 's-neg', state: 'released', verifiedClean: true, operations: { op1: { state: 'intent' } } }
                  : badCase === 'still-ready'
                    ? { backend: 'opensandbox', bindingId: 'b1', profile: 'pclab27', attempt: 1, sessionId: 's-neg', state: 'ready', verifiedClean: true, operations: {} }
                    : badCase === 'wrong-attempt'
                      ? { backend: 'opensandbox', bindingId: 'b1', profile: 'pclab27', attempt: 2, sessionId: 's-neg', state: 'released', verifiedClean: true, operations: {} }
                      : { backend: 'opensandbox', bindingId: 'b1', profile: 'pclab27', attempt: 1, sessionId: 's-neg', state: 'released', verifiedClean: true, operations: {} };
              if (badCase === 'running-late-queued') {
                await k.executor.commit(pid, {
                  actor: SYSTEM,
                  mutations: [{ op: 'node.transition', nodeId: nid, to: 'running', set: { sandbox: badSandbox } }],
                });
              } else {
                await k.executor.commit(pid, {
                  actor: SYSTEM,
                  mutations: [{ op: 'node.update', nodeId: nid, set: { sandbox: badSandbox } }],
                });
              }
              return { startOutcome: { status: 'queued', code: 'NO_CAPACITY', verifiedClean: true, retryable: true, attempt: 1, sessionId: 's-neg' } };
            },
          },
        });
        const res = await env.submit(DISPATCHER, {
          kind: 'start', nodeId: 'n1', lease: g.lease, basis: s.getNode('p', 'n1').rev ?? 0, reason: badCase,
        });
        assert.equal(res.startOutcome?.status, 'held', `${badCase}: must remain held`);
        assert.equal(res.startOutcome?.retryable, false, `${badCase}: must not be retryable`);
        assert.equal(rawRelCount, 0, `${badCase}: must NOT call raw.release`);
        assert.equal(finCount, 0, `${badCase}: must NOT call finalize`);
        assert.equal(budget.snapshot('p').slotsUsed, 1, `${badCase}: must retain Host quota`);
      } finally { k.dispose(); await s.close(); }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1ac (Batch 3c-1-r6 #3): Real `createBudgetBroker(createClusterBroker)` with
// in-memory coordinator stub: granted-but-unstarted external cluster leases
// settle cleanly on stale start, explicit release, and pre-worker throw/queued
// ONLY after coordinator confirms `{ status: 'released' }`, freeing quota for
// queued second node `n2` — while coordinator denial, pending unresolved intent,
// and started cluster workers stay strictly protected.
// ---------------------------------------------------------------------------
test('T1ac. Granted-but-unstarted cluster leases settle cleanly on stale/release/pre-worker failure once coordinator confirms release, while denials, unresolved intents, and started workers stay protected', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r6-t1ac-'));
  try {
    const buildClusterHarness = async (label, { releaseReply = () => ({ status: 'released', granted: 0 }), acquireReply = null } = {}) => {
      const dir = path.join(root, label);
      const domFile = path.join(dir, 'domain.json');
      const cfg = makeKernelConfig(dir);
      const s = await openStore(storeContext(createJsonFileDomain(domFile), cfg));
      const k = createKernel({ store: s });
      await k.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30 },
      }), {
        actor: SYSTEM,
        mutations: [
          nodeCreate('n1', 'p', { needs: { gpu: 1 } }),
          nodeCreate('n2', 'p', { needs: { gpu: 1 } }),
        ],
      });
      k.load('p');

      let leaseSeq = 0;
      const activeCoordLeases = new Map();
      const coordReleaseCalls = [];
      let currentReleaseReply = releaseReply;
      let currentAcquireReply = acquireReply;
      const fakeCluster = {
        async acquire(req) {
          if (currentAcquireReply) return currentAcquireReply(req);
          leaseSeq += 1;
          const leaseId = `cluster-lease-${leaseSeq}`;
          const lease = {
            leaseId,
            machines: [{ machineId: 'm1', deviceIds: ['g0'] }],
            hardEndAt: 61_000,
          };
          activeCoordLeases.set(leaseId, { req, lease });
          return { status: 'granted', lease };
        },
        async release(leaseId) {
          coordReleaseCalls.push(leaseId);
          const reply = await currentReleaseReply(leaseId);
          if (reply?.status === 'released') activeCoordLeases.delete(leaseId);
          return reply;
        },
        async renew(leaseId) {
          return activeCoordLeases.has(leaseId) ? { status: 'renewed' } : { status: 'lost' };
        },
      };

      const readNode = (p, n) => s.getNode(p, n);
      const budget = createHostBudget({
        readNode,
        readProject: (p) => s.getProject(p),
        readNodes: (p) => s.listNodes(p),
        commitReservation: createHostBudgetWriter({ store: s, kernel: k }),
        clock: () => 1_000,
      });
      const rawCluster = createClusterBroker({ cluster: fakeCluster, clock: () => 1_000 });
      const budgetBroker = createBudgetBroker({ raw: rawCluster, budget, readNode, clock: () => 1_000 });
      let finalizeCount = 0;
      const trackedBroker = {
        ...budgetBroker,
        async finalizeRelease(id) {
          finalizeCount += 1;
          return budgetBroker.finalizeRelease(id);
        },
      };
      const brokers = new Map([['cluster', trackedBroker]]);
      return {
        s, k, budget, rawCluster, trackedBroker, brokers, activeCoordLeases,
        getCoordReleaseCalls: () => [...coordReleaseCalls],
        getFinalizeCount: () => finalizeCount,
        setReleaseReply: (fn) => { currentReleaseReply = fn; },
        setAcquireReply: (fn) => { currentAcquireReply = fn; },
      };
    };

    const req = (nodeId, id) => ({
      requestId: id, projectId: 'p', nodeId, amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000,
    });

    // 1) Stale start after title edit -> releases coordinator lease, frees Host quota, second node n2 granted!
    {
      const h = await buildClusterHarness('stale-start-settled');
      try {
        const g1 = await h.trackedBroker.acquire(req('n1', 'c-stale-1'));
        assert.equal(g1.status, 'granted');
        assert.equal(h.s.getNode('p', 'n1').hostBudgetReservation?.effectStarted, true);
        assert.equal(h.budget.snapshot('p').slotsUsed, 1);
        assert.equal((await h.trackedBroker.acquire(req('n2', 'c-stale-n2-blocked'))).status, 'queued');

        // Advance n1 rev with a harmless title update, then submit start with old basis (zero launcher!)
        const oldBasis = g1.basis;
        await h.k.executor.commit('p', {
          actor: HUMAN,
          mutations: [{ op: 'node.update', nodeId: 'n1', set: { title: 'renamed before start' } }],
        });
        let launcherCalls = 0;
        const env = createDispatchEnvelope({
          projectId: 'p', executor: h.k.executor, projection: h.k.projection, brokers: h.brokers,
          launcher: { async start() { launcherCalls += 1; return { status: 'started' }; } },
        });
        const staleRes = await env.submit(DISPATCHER, {
          kind: 'start', nodeId: 'n1', lease: g1.lease, basis: oldBasis, reason: 'stale cluster start',
        });
        assert.equal(staleRes.ok, false);
        assert.equal(staleRes.code, 'stale');
        assert.equal(launcherCalls, 0);
        assert.deepEqual(h.getCoordReleaseCalls(), [g1.lease.leaseId]);
        assert.equal(h.getFinalizeCount(), 1);
        assert.equal(h.activeCoordLeases.size, 0);
        assert.equal(h.budget.snapshot('p').slotsUsed, 0);
        assert.equal(h.s.getNode('p', 'n1').hostBudgetReservation, undefined);

        // Queued second node `n2` can now be granted!
        const g2 = await h.trackedBroker.acquire(req('n2', 'c-stale-n2-ok'));
        assert.equal(g2.status, 'granted', 'n2 must be granted once unstarted cluster lease settled');
      } finally { h.k.dispose(); await h.s.close(); }
    }

    // 2) Explicit release AND clean pre-worker throw / queued on granted unstarted cluster lease -> all free quota for n2!
    for (const mode of ['explicit-release', 'preworker-throw', 'preworker-queued']) {
      const h = await buildClusterHarness(`cluster-${mode}`);
      try {
        const g1 = await h.trackedBroker.acquire(req('n1', `c-${mode}`));
        assert.equal(g1.status, 'granted');
        assert.equal(h.budget.snapshot('p').slotsUsed, 1);

        const env = createDispatchEnvelope({
          projectId: 'p', executor: h.k.executor, projection: h.k.projection, brokers: h.brokers,
          launcher: {
            async start() {
              if (mode === 'preworker-throw') throw new Error('pre-worker cluster start error');
              return { startOutcome: { status: 'queued' } };
            },
          },
        });
        if (mode === 'explicit-release') {
          const rel = await env.submit(DISPATCHER, {
            kind: 'release', broker: 'cluster', leaseId: g1.lease.leaseId, reason: 'release unused cluster grant',
          });
          assert.equal(rel.ok, true);
        } else {
          const res = await env.submit(DISPATCHER, {
            kind: 'start', nodeId: 'n1', lease: g1.lease, basis: h.s.getNode('p', 'n1').rev ?? 0, reason: mode,
          });
          assert.equal(res.ok, mode === 'preworker-queued');
        }
        assert.deepEqual(h.getCoordReleaseCalls(), [g1.lease.leaseId]);
        assert.equal(h.getFinalizeCount(), 1);
        assert.equal(h.budget.snapshot('p').slotsUsed, 0);
        assert.equal(h.s.getNode('p', 'n1').claim, undefined);
        assert.equal(h.s.getNode('p', 'n1').hostBudgetReservation, undefined);
        const g2 = await h.trackedBroker.acquire(req('n2', `c-${mode}-n2`));
        assert.equal(g2.status, 'granted', `${mode}: n2 must be granted after clean cluster settlement`);
      } finally { h.k.dispose(); await h.s.close(); }
    }

    // 3) Negative controls:
    //    (a) Coordinator denies/fails release -> Host quota & raw lease MUST stay held, n2 stays queued!
    //    (b) Pending unresolved external intent (cluster acquire returns queued, state='reserved') -> quota stays held!
    //    (c) Started cluster worker (running + bound.attempt=1 + lease) -> explicit release & throw/queued keep lease & quota!
    {
      const h = await buildClusterHarness('coordinator-denial', {
        releaseReply: () => ({ status: 'error', error: 'still-busy' }),
      });
      try {
        const g1 = await h.trackedBroker.acquire(req('n1', 'c-deny'));
        assert.equal(g1.status, 'granted');
        const oldBasis = g1.basis;
        await h.k.executor.commit('p', {
          actor: HUMAN,
          mutations: [{ op: 'node.update', nodeId: 'n1', set: { title: 'bump' } }],
        });
        const env = createDispatchEnvelope({
          projectId: 'p', executor: h.k.executor, projection: h.k.projection, brokers: h.brokers,
          launcher: { async start() { return { status: 'started' }; } },
        });
        const staleDenied = await env.submit(DISPATCHER, {
          kind: 'start', nodeId: 'n1', lease: g1.lease, basis: oldBasis, reason: 'stale denied',
        });
        assert.equal(staleDenied.ok, false);
        assert.equal(staleDenied.code, 'host_budget_held');
        assert.equal(h.getFinalizeCount(), 0, 'denied coordinator release must NOT call finalize');
        assert.equal(h.budget.snapshot('p').slotsUsed, 1);
        assert.equal(await h.rawCluster.verify(g1.lease, { projectId: 'p', nodeId: 'n1' }), true);
        assert.equal((await h.trackedBroker.acquire(req('n2', 'c-deny-n2'))).status, 'queued');

        const expDenied = await env.submit(DISPATCHER, {
          kind: 'release', broker: 'cluster', leaseId: g1.lease.leaseId, reason: 'explicit denied',
        });
        assert.equal(expDenied.ok, false);
        assert.equal(expDenied.code, 'host_budget_held');
        assert.equal(h.getFinalizeCount(), 0);
        assert.equal(h.budget.snapshot('p').slotsUsed, 1);
      } finally { h.k.dispose(); await h.s.close(); }
    }

    {
      const h = await buildClusterHarness('unresolved-external-intent', {
        acquireReply: async () => ({ status: 'queued', reason: 'cluster-busy' }),
      });
      try {
        const q1 = await h.trackedBroker.acquire(req('n1', 'c-unres'));
        assert.equal(q1.status, 'queued');
        assert.equal(q1.hostBudgetHeld, true);
        const resRecord = h.s.getNode('p', 'n1').hostBudgetReservation;
        assert.equal(resRecord?.state, 'external-pending');
        assert.equal(resRecord?.effectStarted, true);
        assert.equal(resRecord?.bound, null);
        // Even a direct proof claiming `clusterUnstartedLeaseReleased` must be rejected while state='external-pending'!
        const forgedRelease = await h.budget.release(resRecord, {
          kind: 'verified-clean',
          clusterUnstartedLeaseReleased: true,
          leaseId: 'forged-lease',
        });
        assert.equal(forgedRelease.released, false);
        assert.equal(h.budget.snapshot('p').slotsUsed, 1);
        assert.equal((await h.trackedBroker.acquire(req('n2', 'c-unres-n2'))).status, 'queued');
      } finally { h.k.dispose(); await h.s.close(); }
    }

    {
      const h = await buildClusterHarness('started-cluster-worker-protected');
      try {
        const g1 = await h.trackedBroker.acquire(req('n1', 'c-started'));
        assert.equal(g1.status, 'granted');
        const env = createDispatchEnvelope({
          projectId: 'p', executor: h.k.executor, projection: h.k.projection, brokers: h.brokers,
          launcher: {
            async start(pid, nid, { lease }) {
              await h.k.executor.commit(pid, {
                actor: SYSTEM,
                mutations: [{ op: 'node.transition', nodeId: nid, to: 'running', set: { currentAttempt: 1, sessionId: 'cs-1', lease } }],
              });
              const tok = h.trackedBroker.tokenFor(lease.leaseId);
              assert.equal((await h.budget.bind(tok, { brokerId: 'cluster', leaseId: lease.leaseId, attempt: 1, sessionId: 'cs-1' })).ok, true);
              throw new Error('late reply lost after cluster worker started');
            },
          },
        });
        const startRes = await env.submit(DISPATCHER, {
          kind: 'start', nodeId: 'n1', lease: g1.lease, basis: h.s.getNode('p', 'n1').rev ?? 0, reason: 'started throw',
        });
        assert.equal(startRes.startOutcome?.status, 'held');
        assert.deepEqual(h.getCoordReleaseCalls(), [], 'started cluster worker must NOT release coordinator lease');
        assert.equal(h.getFinalizeCount(), 0);
        assert.equal(h.budget.snapshot('p').slotsUsed, 1);
        assert.equal(h.s.getNode('p', 'n1').status, 'running');

        const expRes = await env.submit(DISPATCHER, {
          kind: 'release', broker: 'cluster', leaseId: g1.lease.leaseId, reason: 'cannot release running cluster worker',
        });
        assert.equal(expRes.ok, false);
        assert.equal(expRes.code, 'lease_active');
        assert.deepEqual(h.getCoordReleaseCalls(), []);
        assert.equal(h.budget.snapshot('p').slotsUsed, 1);
      } finally { h.k.dispose(); await h.s.close(); }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1ad (Batch 3c-1-r7 #1): `deleteProject` protects live, in-flight, and redo
// `repo.gitDir` (separate-git-dir, linked-worktree gitDir, POSIX raw-byte
// symlink hops, cleanup-before-write & write-before-cleanup timing) while
// still allowing non-colliding shared external main repo cleanup.
// ---------------------------------------------------------------------------
test('T1ad. deleteProject protects live, in-flight, and redo repo.gitDir (separate, linked, raw-byte hops) without blocking shared external main repo cleanup', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r7-t1ad-'));
  const prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(root, 'dsh-home');
  const git = makeRealGitEngine();
  const gitCmd = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const delOpts = { removeWorktrees: true, humanConfirmed: true, exec: { kind: 'human', id: 'op' } };
  const s = await openStore(storeContext(createJsonFileDomain(path.join(root, 'store.json')), makeKernelConfig(root)));
  const k = createKernel({ store: s });
  const svc = createLabService({
    ctx: { effect: () => {}, get: () => null, logger: { info() {}, warn() {} } },
    store: s,
    kernel: k,
    git,
  });
  try {
    const mainRepo = path.join(root, 'main');
    initTempGitRepo(mainRepo);

    // 1) Real Git: separate-git-dir inside W, linked-worktree repo inside W,
    //    independent external control, and shared external mainRepo sibling control.
    for (const mode of ['separate', 'linked', 'control', 'shared-main']) {
      const first = await svc.createProject({
        name: `first-${mode}`,
        brief: 'deleteProject gitDir guard test',
        initialPrompt: 'local offline git fixture',
        repoPath: mainRepo,
      });
      const p = first.project.id;
      await git.ensureWorktree(first.project, first.rootNode);
      const wt = first.rootNode.git.worktreePath;
      assert.equal(fs.existsSync(wt), true);

      let qRepoPath;
      if (mode === 'separate') {
        qRepoPath = path.join(root, `other-${mode}`);
        gitCmd(root, 'init', '-b', 'main', `--separate-git-dir=${path.join(wt, 'q-meta')}`, qRepoPath);
        fs.writeFileSync(path.join(qRepoPath, 'data.txt'), 'separate\n');
        gitCmd(qRepoPath, 'add', 'data.txt');
        gitCmd(qRepoPath, '-c', 'user.name=Tester', '-c', 'user.email=t@example.org', 'commit', '-m', 'data');
      } else if (mode === 'linked') {
        const baseQ = path.join(wt, 'qrepo');
        initTempGitRepo(baseQ);
        qRepoPath = path.join(root, `other-${mode}`);
        gitCmd(baseQ, 'worktree', 'add', '-b', 'active', qRepoPath);
      } else if (mode === 'control') {
        qRepoPath = path.join(root, `other-${mode}`);
        initTempGitRepo(qRepoPath);
      } else {
        qRepoPath = mainRepo;
      }

      const info = await git.validateRepo(qRepoPath);
      const second = await svc.createProject({
        name: `second-${mode}`,
        brief: 'live project q',
        initialPrompt: 'local offline git fixture q',
        repoPath: qRepoPath,
      });
      const q = second.project.id;
      const qWork = second.rootNode.git.worktreePath;
      await git.ensureWorktree(second.project, second.rootNode);
      assert.equal(second.project.repo.gitDir, info.gitDir);
      assert.equal((await k.executor.commit(q, {
        actor: SYSTEM,
        mutations: [{ op: 'node.transition', nodeId: second.rootNode.id, to: 'running' }],
      })).ok, true);
      assert.equal(gitCmd(qWork, 'rev-parse', 'HEAD'), info.baseCommit);

      const del = await svc.deleteProject(p, delOpts);
      assert.equal(del.deleted, true);
      if (mode === 'separate' || mode === 'linked') {
        assert.equal(del.worktreesRemoved, 0, `${mode}: must skip removing W while q.repo.gitDir is inside W`);
        assert.equal(fs.existsSync(info.gitDir), true, `${mode}: q.repo.gitDir must survive`);
        assert.equal(gitCmd(qWork, 'rev-parse', 'HEAD'), info.baseCommit, `${mode}: q git rev-parse HEAD must still work`);
      } else {
        assert.equal(del.worktreesRemoved, 1, `${mode}: non-colliding worktree must still be removed`);
        assert.equal(fs.existsSync(wt), false, `${mode}: W should be removed`);
        assert.equal(fs.existsSync(info.gitDir), true, `${mode}: external gitDir must survive`);
        assert.equal(gitCmd(qWork, 'rev-parse', 'HEAD'), info.baseCommit, `${mode}: q git rev-parse HEAD must still work`);
      }
      // Clean up running status so q does not interfere with later sub-cases.
      assert.equal((await k.executor.commit(q, {
        actor: SYSTEM,
        mutations: [{ op: 'node.transition', nodeId: second.rootNode.id, to: 'completed' }],
      })).ok, true);
      await svc.deleteProject(q, { removeWorktrees: false, humanConfirmed: true, exec: { kind: 'human', id: 'op' } });
    }

    // 2) Write-timing & POSIX raw-byte symlink hop on `repo.gitDir`:
    //    (a) Cleanup-before-write: active cleanup guard on W blocks bootstrap/commit claiming repo.gitDir inside W.
    //    (b) Write-before-cleanup: in-flight `acquirePathClaim` with raw-byte symlink hop to W/q-meta blocks deleteProject cleanup.
    //    (c) Faulted unconfirmed redo tail `project.merge` setting `repo.gitDir` via raw-byte symlink hop protects W.
    const rawParent = path.join(root, 'raw-gitdir');
    fs.mkdirSync(rawParent, { recursive: true });
    const badDirBuf = Buffer.concat([Buffer.from(rawParent, 'utf8'), Buffer.from([0x2f, 0x62, 0x61, 0x64, 0xff])]);
    fs.mkdirSync(badDirBuf);

    // (a) Cleanup-before-write rejection
    {
      const pClean = await svc.createProject({ name: 'p-cbw', brief: 'cleanup before write test', initialPrompt: 'local offline git fixture cbw', repoPath: mainRepo });
      await git.ensureWorktree(pClean.project, pClean.rootNode);
      const wt = pClean.rootNode.git.worktreePath;
      const guard = s.tryAcquireCleanupPath(wt, { kind: 'worktree' });
      assert.equal(guard.ok, true);
      try {
        const blockedBoot = await k.executor.bootstrapProject('q-cbw', baseProject('q-cbw', {
          repo: { path: mainRepo, gitDir: path.join(wt, 'q-meta-cbw'), worktreeRoot: path.join(root, 'wt-q-cbw') },
        }), { actor: SYSTEM, mutations: [{ op: 'event.record', type: 'project/created', data: {} }] });
        assert.equal(blockedBoot.ok, false);
        assert.equal(blockedBoot.code, 'path_cleanup_in_progress');
      } finally {
        guard.release();
      }
      const del = await svc.deleteProject(pClean.project.id, delOpts);
      assert.equal(del.worktreesRemoved, 1);
    }

    // (b) Write-before-cleanup via POSIX raw-byte symlink hop (`hop-in-flight -> bad<0xff>/../<rel(W)>/q-meta`)
    {
      const pWbc = await svc.createProject({ name: 'p-wbc', brief: 'write before cleanup test', initialPrompt: 'local offline git fixture wbc', repoPath: mainRepo });
      await git.ensureWorktree(pWbc.project, pWbc.rootNode);
      const wt = pWbc.rootNode.git.worktreePath;
      const realWt = fs.realpathSync(wt);
      const relToWt = path.relative(rawParent, realWt);
      const hopLink = path.join(rawParent, 'hop-in-flight');
      fs.symlinkSync(
        Buffer.concat([Buffer.from([0x62, 0x61, 0x64, 0xff]), Buffer.from(`/../${relToWt}/q-meta`, 'utf8')]),
        hopLink,
      );
      const claim = s.acquirePathClaim([{ path: hopLink, kind: 'gitDir' }], { projectId: 'q-wbc' });
      assert.equal(claim.ok, true);
      try {
        const del = await svc.deleteProject(pWbc.project.id, delOpts);
        assert.equal(del.deleted, true);
        assert.equal(del.worktreesRemoved, 0, 'in-flight raw-byte gitDir claim must block physical cleanup');
        assert.equal(fs.existsSync(wt), true);
      } finally {
        claim.release();
      }
    }

    // (c) Faulted unconfirmed redo tail `project.merge` setting `repo.gitDir` via raw-byte symlink hop
    {
      const pRedo = await svc.createProject({ name: 'p-redo', brief: 'redo tail gitDir test', initialPrompt: 'local offline git fixture redo', repoPath: mainRepo });
      await git.ensureWorktree(pRedo.project, pRedo.rootNode);
      const wt = pRedo.rootNode.git.worktreePath;
      const realWt = fs.realpathSync(wt);
      const relToWt = path.relative(rawParent, realWt);
      const redoLink = path.join(rawParent, 'hop-redo-gitdir');
      fs.symlinkSync(
        Buffer.concat([Buffer.from([0x62, 0x61, 0x64, 0xff]), Buffer.from(`/../${relToWt}/q-meta-redo`, 'utf8')]),
        redoLink,
      );
      const qHost = await svc.createProject({ name: 'q-redo-host', brief: 'redo host q', initialPrompt: 'local offline git fixture q host', repoPath: mainRepo });
      const qId = qHost.project.id;
      const qProj = structuredClone(s.getProject(qId));
      await s.withWritePermit(() => s.appendEvent(qProj, 'project/updated', {
        revision: (qProj.revision ?? 0) + 1,
        commit: { id: 'cmt-redo-gitdir', index: 0, size: 1 },
        effects: [{ op: 'project.merge', set: { repo: { ...qProj.repo, gitDir: redoLink } } }],
        data: {},
      }));
      assert.equal(s.readEventsAfter(qId, s.getProject(qId).counters?.eventSeq ?? 0).length, 1);
      const del = await svc.deleteProject(pRedo.project.id, delOpts);
      assert.equal(del.deleted, true);
      assert.equal(del.worktreesRemoved, 0, 'unconfirmed redo repo.gitDir via raw-byte hop must protect W');
      assert.equal(fs.existsSync(wt), true);
      const rec = await k.executor.recover(qId);
      assert.equal(rec.redone, 1);
      assert.equal(s.getProject(qId).repo.gitDir, redoLink);
    }
  } finally {
    k.dispose();
    await s.close();
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1ae (Batch 3c-1-r7 #2): Concurrent benign edits (e.g. setNodePriority)
// racing with post-release cleanup commit on BOTH real cluster (queued/throw)
// and real sandbox-runtime NO_CAPACITY chains converge cleanly without leaking
// slots, while real ownership/cleanliness changes stay protected and async
// `broker.adopt` rejections never leak unhandledRejection.
// ---------------------------------------------------------------------------
test('T1ae. Post-release cleanup serializes under project lock so concurrent priority edits converge cleanly while ownership changes, unconfirmed finalize, and async adopt rejections stay safe', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r7-t1ae-'));
  try {
    // 1) Real cluster queued & throw chains with concurrent `setNodePriority` during `raw.release`
    for (const mode of ['queued', 'throw']) {
      const dir = path.join(root, `cluster-${mode}`);
      const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'domain.json')), makeKernelConfig(dir)));
      const k = createKernel({ store: s });
      await k.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30 },
      }), {
        actor: SYSTEM,
        mutations: [
          nodeCreate('n1', 'p', { needs: { gpu: 1 } }),
          nodeCreate('n2', 'p', { needs: { gpu: 1 } }),
        ],
      });
      k.load('p');
      const activeCoordLeases = new Map();
      let releaseCount = 0;
      let finalizeCount = 0;
      let editPromise;
      const fakeCluster = {
        async acquire(req) {
          const leaseId = `cl-${mode}-${req.nodeId}`;
          const lease = { leaseId, machines: [{ machineId: 'm1', deviceIds: ['g0'] }], hardEndAt: 61_000 };
          activeCoordLeases.set(leaseId, lease);
          return { status: 'granted', lease };
        },
        async release(leaseId) {
          releaseCount += 1;
          const locked = Promise.withResolvers();
          editPromise = s.withProjectLock('p', async () => {
            locked.resolve();
            await new Promise((r) => setImmediate(r));
            return createLabService({ ctx: { logger: { info() {}, warn() {} } }, store: s, kernel: k })
              .setNodePriority('p', 'n1', { class: 'p1' });
          });
          await locked.promise;
          activeCoordLeases.delete(leaseId);
          return { status: 'released', granted: 0 };
        },
        async renew(leaseId) { return activeCoordLeases.has(leaseId) ? { status: 'renewed' } : { status: 'lost' }; },
      };
      const readNode = (p, n) => s.getNode(p, n);
      const budget = createHostBudget({
        readNode, readProject: (p) => s.getProject(p), readNodes: (p) => s.listNodes(p),
        commitReservation: createHostBudgetWriter({ store: s, kernel: k }), clock: () => 1_000,
      });
      const bb = createBudgetBroker({ raw: createClusterBroker({ cluster: fakeCluster, clock: () => 1_000 }), budget, readNode, clock: () => 1_000 });
      const tracked = { ...bb, async finalizeRelease(id) { finalizeCount += 1; return bb.finalizeRelease(id); } };
      try {
        const g = await tracked.acquire({ requestId: `req-${mode}`, projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000 });
        assert.equal(g.status, 'granted');
        const env = createDispatchEnvelope({
          projectId: 'p', executor: k.executor, projection: k.projection, brokers: new Map([['cluster', tracked]]),
          launcher: {
            async start() {
              if (mode === 'throw') throw new Error('worker not started');
              return { startOutcome: { status: 'queued' } };
            },
          },
        });
        const res = await env.submit(DISPATCHER, { kind: 'start', nodeId: 'n1', lease: g.lease, basis: g.basis, reason: mode });
        const editRes = await editPromise;
        assert.equal(editRes.ok, true);
        if (mode === 'throw') {
          assert.equal(res.ok, false);
          assert.equal(res.code, 'start_failed');
        } else {
          assert.equal(res.ok, true);
          assert.equal(res.startOutcome?.status, 'queued');
        }
        assert.equal(releaseCount, 1, `${mode}: must release coordinator exactly once`);
        assert.equal(finalizeCount, 1, `${mode}: must finalize Host budget`);
        assert.equal(activeCoordLeases.size, 0);
        const n1 = s.getNode('p', 'n1');
        assert.equal(n1.claim, undefined, `${mode}: claim must be cleared`);
        assert.equal(n1.hostBudgetReservation, undefined, `${mode}: Host reservation must be cleared`);
        assert.equal(n1.priority?.class, 'p1', `${mode}: concurrent priority edit must be preserved`);
        assert.equal(budget.snapshot('p').slotsUsed, 0);
        const g2 = await tracked.acquire({ requestId: `req-n2-${mode}`, projectId: 'p', nodeId: 'n2', amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000 });
        assert.equal(g2.status, 'granted', `${mode}: n2 must immediately be granted on freed slot`);
      } finally { k.dispose(); await s.close(); }
    }

    // 2) Real sandbox-runtime NO_CAPACITY chain with concurrent `setNodePriority` during `raw.release`
    {
      const dir = path.join(root, 'sandbox-priority-race');
      let now = 10_000;
      const clock = () => now;
      const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'domain.json')), makeKernelConfig(dir)));
      const k = createKernel({ store: s, clock });
      await k.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30 },
      }), {
        actor: SYSTEM,
        mutations: [
          nodeCreate('n1', 'p', { needs: { gpu: 1 }, execution: { profile: 'remote', driver: 'dsh', sandboxProfile: 'pclab27' } }),
        ],
      });
      k.load('p');
      const readNode = (p, n) => s.getNode(p, n);
      const budget = createHostBudget({
        readNode, readProject: (p) => s.getProject(p), readNodes: (p) => s.listNodes(p),
        commitReservation: createHostBudgetWriter({ store: s, kernel: k }), clock,
      });
      const rawSandbox = createSandboxAdmissionBroker({
        limits: () => ({ maxRunningNodes: 1, resourcePools: { gpu: 1 } }), readNode, clock,
      });
      let rawReleaseCount = 0;
      let finalizeCount = 0;
      let pendingEdit;
      const wrappedRaw = {
        ...rawSandbox,
        id: 'sandbox-admission',
        async release(leaseId) {
          rawReleaseCount += 1;
          if (rawReleaseCount === 1) {
            const entered = Promise.withResolvers();
            pendingEdit = s.withProjectLock('p', async () => {
              entered.resolve();
              await new Promise((r) => setImmediate(r));
              return createLabService({ ctx: { logger: { info() {}, warn() {} } }, store: s, kernel: k })
                .setNodePriority('p', 'n1', { class: 'p1' });
            });
            await entered.promise;
          }
          return rawSandbox.release(leaseId);
        },
      };
      const bb = createBudgetBroker({ raw: wrappedRaw, budget, readNode, clock });
      const tracked = { ...bb, async finalizeRelease(id) { finalizeCount += 1; return bb.finalizeRelease(id); } };
      let sandboxRuntime;
      const hostAdmission = createHostAdmission({
        store: s, kernel: k, budget,
        brokersFor: async () => new Map([['sandbox-admission', tracked]]),
        start: (pid, nid, opts) => sandboxRuntime.start(pid, nid, opts),
        clock,
      });
      let prepareCalls = 0;
      sandboxRuntime = createSandboxRuntime({
        ctx: { logger: { info() {}, warn() {} } },
        store: s,
        kernel: k,
        git: { async ensureWorktree(_, node) { return { worktreePath: path.join(dir, 'wt', node.id), branch: `exp/${node.id}` }; } },
        backend: {
          isSandbox: (n) => Boolean(n?.execution?.sandboxProfile),
          async preflight() { return { ready: true, blockers: [] }; },
          async prepare(project, node) {
            prepareCalls += 1;
            const binding = {
              backend: 'opensandbox', bindingId: `sbx-race-${node.currentAttempt}`,
              profile: node.admission.profile, attempt: node.currentAttempt, sessionId: node.sessionId,
              state: 'released', verifiedClean: true,
              operations: { prepare: { id: `op-${prepareCalls}`, bindingId: `sbx-race-${node.currentAttempt}`, action: 'prepare', state: 'completed', finishedAt: clock() } },
            };
            await s.withProjectLock(project.id, () => s.withWritePermit(() => k.executor.commitLocked(project.id, {
              actor: SYSTEM,
              mutations: [{ op: 'node.update', nodeId: node.id, set: { sandbox: binding }, eventType: 'node/sandbox_prepared' }],
            })));
            return { status: 'queued', binding };
          },
          async release() { return { verifiedClean: true }; },
          async status() { return { state: 'released', verifiedClean: true }; },
        },
        admission: {
          request: hostAdmission.request, verify: hostAdmission.verify, beforeEffects: hostAdmission.beforeEffects,
          release: (pid, lease) => hostAdmission.release(pid, lease.nodeId, lease),
          finalize: (pid, nid) => hostAdmission.finalize(pid, nid),
        },
        worker: { select: () => ({ ok: true, provider: 'mock', model: 'm1' }), anchor: async () => ({ id: 'a1' }), options: () => ({}), schema: {} },
        clock,
      });
      try {
        const res1 = await sandboxRuntime.start('p', 'n1');
        assert.equal((await pendingEdit).ok, true);
        assert.equal(res1.startOutcome?.status, 'queued');
        assert.equal(res1.startOutcome?.retryable, true);
        assert.equal(rawReleaseCount, 1);
        assert.equal(finalizeCount, 1);
        assert.equal(budget.snapshot('p').slotsUsed, 0);
        const n1 = s.getNode('p', 'n1');
        assert.equal(n1.priority?.class, 'p1', 'concurrent priority edit must be preserved');
        assert.equal(n1.claim, undefined);
        assert.equal(n1.admission, undefined);
        assert.equal(n1.hostBudgetReservation, undefined);

        now += 5100;
        await sandboxRuntime.pumpLeases();
        assert.equal(prepareCalls, 2, 'pumpLeases after +5100ms must retry to attempt 2');
        assert.equal(s.getNode('p', 'n1').currentAttempt, 2);
        assert.equal(budget.snapshot('p').slotsUsed, 0);
      } finally { await sandboxRuntime.dispose(); k.dispose(); await s.close(); }
    }

    // 3) Negative controls:
    //    (a) Concurrent proof invalidation (verifiedClean flips false) during raw.release + rejecting async `broker.adopt` ->
    //        must NOT commit cleanup, must NOT finalize, must NOT leak unhandledRejection.
    //    (b) Cluster throw where finalize returns held -> must return `start_unknown` (NOT `start_failed`) and NOT mark settled.
    //    (c) Cluster ownership change (cancelled during raw.release) -> must NOT commit cleanup or finalize.
    {
      const unhandled = [];
      const onUnhandled = (err) => unhandled.push(err);
      process.on('unhandledRejection', onUnhandled);
      const dir = path.join(root, 'neg-adopt-and-owner');
      const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'domain.json')), makeKernelConfig(dir)));
      const k = createKernel({ store: s });
      await k.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30 },
      }), {
        actor: SYSTEM,
        mutations: [
          nodeCreate('n1', 'p', { needs: { gpu: 1 }, execution: { profile: 'remote', driver: 'dsh', sandboxProfile: 'pclab27' } }),
          nodeCreate('n2', 'p', { needs: { gpu: 1 } }),
          nodeCreate('n3', 'p', { needs: { gpu: 1 } }),
        ],
      });
      k.load('p');
      try {
        // (a) Sandbox proof becomes unclean during raw.release + async broker.adopt rejects
        const readNode = (p, n) => s.getNode(p, n);
        const budget = createHostBudget({
          readNode, readProject: (p) => s.getProject(p), readNodes: (p) => s.listNodes(p),
          commitReservation: createHostBudgetWriter({ store: s, kernel: k }), clock: () => 1_000,
        });
        const rawSandbox = createSandboxAdmissionBroker({
          limits: () => ({ maxRunningNodes: 1, resourcePools: { gpu: 1 } }), readNode, clock: () => 1_000,
        });
        let finCount = 0;
        let adoptCalls = 0;
        const bb = createBudgetBroker({ raw: rawSandbox, budget, readNode, clock: () => 1_000 });
        const trackedSbx = {
          ...bb,
          async release(id, opts) {
            const r = await bb.release(id, opts);
            // Mutate sandbox to unclean right after raw.release returns!
            const cur = s.getNode('p', 'n1');
            await k.executor.commit('p', {
              actor: SYSTEM,
              mutations: [{ op: 'node.update', nodeId: 'n1', set: { sandbox: { ...cur.sandbox, verifiedClean: false } } }],
            });
            return r;
          },
          async adopt() {
            adoptCalls += 1;
            throw new Error('async adopt failed');
          },
          async finalizeRelease(id) { finCount += 1; return bb.finalizeRelease(id); },
        };
        const g1 = await trackedSbx.acquire({
          requestId: 'sbx-unclean-race', projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 },
          sandboxProfile: 'pclab27', forAttempt: 1, execution: { profile: 'remote', driver: 'dsh', sandboxProfile: 'pclab27' }, walltimeMs: 60_000,
        });
        assert.equal(g1.status, 'granted');
        const envSbx = createDispatchEnvelope({
          projectId: 'p', executor: k.executor, projection: k.projection, brokers: new Map([['sandbox-admission', trackedSbx]]),
          launcher: {
            async start(pid, nid, { lease }) {
              await k.executor.commit(pid, {
                actor: SYSTEM,
                mutations: [{ op: 'node.update', nodeId: nid, set: {
                  currentAttempt: 1, sessionId: 's-race',
                  sandbox: { backend: 'opensandbox', bindingId: 'b1', profile: 'pclab27', attempt: 1, sessionId: 's-race', state: 'released', verifiedClean: true, operations: {} },
                } }],
              });
              const tok = trackedSbx.tokenFor(lease.leaseId);
              assert.equal((await budget.bind(tok, { brokerId: 'sandbox-admission', leaseId: lease.leaseId, launchGeneration: lease.launchGeneration, attempt: 1, sessionId: 's-race' })).ok, true);
              assert.equal((await budget.markExternal(tok)).ok, true);
              return { startOutcome: { status: 'queued', code: 'NO_CAPACITY', verifiedClean: true, retryable: true, attempt: 1, sessionId: 's-race' } };
            },
          },
        });
        const sbxRes = await envSbx.submit(DISPATCHER, { kind: 'start', nodeId: 'n1', lease: g1.lease, basis: g1.basis, reason: 'unclean race' });
        await new Promise((r) => setImmediate(r));
        assert.equal(sbxRes.startOutcome?.status, 'held');
        assert.equal(sbxRes.startOutcome?.code, 'QUEUE_STATE_UNRESOLVED');
        assert.equal(adoptCalls, 1, 'must invoke async broker.adopt');
        assert.equal(finCount, 0, 'must NOT finalize when proof turned unclean');
        assert.ok(s.getNode('p', 'n1').claim, 'claim must stay intact');
        assert.equal(unhandled.length, 0, 'async broker.adopt rejection must be caught cleanly');
      } finally {
        process.off('unhandledRejection', onUnhandled);
        k.dispose();
        await s.close();
      }
    }

    // (b) Cluster throw where finalize returns held -> start_unknown (NOT start_failed) and NOT settled
    {
      const dir = path.join(root, 'neg-fin-held');
      const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'domain.json')), makeKernelConfig(dir)));
      const k = createKernel({ store: s });
      await k.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30 },
      }), { actor: SYSTEM, mutations: [nodeCreate('n2', 'p', { needs: { gpu: 1 } })] });
      k.load('p');
      const readNode = (p, n) => s.getNode(p, n);
      const budget = createHostBudget({
        readNode, readProject: (p) => s.getProject(p), readNodes: (p) => s.listNodes(p),
        commitReservation: createHostBudgetWriter({ store: s, kernel: k }), clock: () => 1_000,
      });
      try {
        let failFin = true;
        const fakeC = {
          async acquire(req) { return { status: 'granted', lease: { leaseId: `cl-${req.nodeId}`, machines: [{ machineId: 'm1', deviceIds: ['g0'] }], hardEndAt: 61_000 } }; },
          async release() { return { status: 'released', granted: 0 }; },
        };
        const rawC = createClusterBroker({ cluster: fakeC, clock: () => 1_000 });
        const bbC = createBudgetBroker({ raw: rawC, budget, readNode, clock: () => 1_000 });
        const trackedC = {
          ...bbC,
          async finalizeRelease(id) {
            if (failFin) return { released: false, held: true, reason: 'injected-finalize-held' };
            return bbC.finalizeRelease(id);
          },
        };
        const g2 = await trackedC.acquire({ requestId: 'c-fin-held', projectId: 'p', nodeId: 'n2', amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000 });
        assert.equal(g2.status, 'granted');
        const envC = createDispatchEnvelope({
          projectId: 'p', executor: k.executor, projection: k.projection, brokers: new Map([['cluster', trackedC]]),
          launcher: { async start() { throw new Error('pre-worker crash'); } },
        });
        const finHeldRes = await envC.submit(DISPATCHER, { kind: 'start', nodeId: 'n2', lease: g2.lease, basis: g2.basis, reason: 'fin-held' });
        assert.equal(finHeldRes.ok, false);
        assert.equal(finHeldRes.code, 'start_unknown', 'unconfirmed finalize must NOT report start_failed');
        assert.equal(finHeldRes.startOutcome?.code, 'HOST_BUDGET_RELEASE_UNCONFIRMED');
        assert.equal(budget.snapshot('p').slotsUsed, 1);
        // Once finalize succeeds, orphan sweep settles the held reservation!
        failFin = false;
        const swept = await trackedC.releaseOrphans();
        assert.deepEqual(swept, [g2.lease.leaseId]);
        assert.equal(budget.snapshot('p').slotsUsed, 0);
      } finally { k.dispose(); await s.close(); }
    }

    // (c) Cluster ownership change (cancelled while raw.release in flight) -> cleanup skipped, finalize=0
    {
      const dir = path.join(root, 'neg-owner-change');
      const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'domain.json')), makeKernelConfig(dir)));
      const k = createKernel({ store: s });
      await k.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30 },
      }), { actor: SYSTEM, mutations: [nodeCreate('n3', 'p', { needs: { gpu: 1 } })] });
      k.load('p');
      const readNode = (p, n) => s.getNode(p, n);
      const budget = createHostBudget({
        readNode, readProject: (p) => s.getProject(p), readNodes: (p) => s.listNodes(p),
        commitReservation: createHostBudgetWriter({ store: s, kernel: k }), clock: () => 1_000,
      });
      try {
        let cancelFin = 0;
        const rawC3 = createClusterBroker({
          cluster: {
            async acquire() { return { status: 'granted', lease: { leaseId: 'cl-n3', machines: [{ machineId: 'm1', deviceIds: ['g0'] }], hardEndAt: 61_000 } }; },
            async release() {
              await k.executor.commit('p', { actor: HUMAN, mutations: [{ op: 'node.transition', nodeId: 'n3', to: 'cancelled' }] });
              return { status: 'released', granted: 0 };
            },
          },
          clock: () => 1_000,
        });
        const bbC3 = createBudgetBroker({ raw: rawC3, budget, readNode, clock: () => 1_000 });
        const trackedC3 = { ...bbC3, async finalizeRelease(id) { cancelFin += 1; return bbC3.finalizeRelease(id); } };
        const g3 = await trackedC3.acquire({ requestId: 'c-owner-chg', projectId: 'p', nodeId: 'n3', amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000 });
        assert.equal(g3.status, 'granted');
        const envC3 = createDispatchEnvelope({
          projectId: 'p', executor: k.executor, projection: k.projection, brokers: new Map([['cluster', trackedC3]]),
          launcher: { async start() { throw new Error('pre-worker crash'); } },
        });
        const chgRes = await envC3.submit(DISPATCHER, { kind: 'start', nodeId: 'n3', lease: g3.lease, basis: g3.basis, reason: 'owner-chg' });
        assert.equal(chgRes.ok, false);
        assert.equal(chgRes.code, 'start_unknown');
        assert.equal(chgRes.startOutcome?.code, 'LAUNCH_IDENTITY_CHANGED');
        assert.equal(cancelFin, 0, 'changed owner must NOT finalize');
        assert.equal(s.getNode('p', 'n3').status, 'cancelled');
      } finally { k.dispose(); await s.close(); }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1af (Batch 3c-1-r7 #3): Cluster reconfiguration guards active/unstarted/
// in-flight leases (including disabling) AND pins every granted lease strictly
// to its issuing coordinator so neither a disabled no-op nor Coordinator B's
// `already: true` can forge release proof for Coordinator A.
// ---------------------------------------------------------------------------
test('T1af. Cluster reconfiguration guards active/unstarted/in-flight leases and pins lease release strictly to the issuing coordinator', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r7-t1af-'));
  const origFetch = globalThis.fetch;
  try {
    const buildAdminScenario = async (label, { failARelease = true, aReleaseReply = null, acquireGate = null } = {}) => {
      const dir = path.join(root, label);
      fs.mkdirSync(dir, { recursive: true });
      const configPath = path.join(dir, 'cluster.json');
      fs.writeFileSync(configPath, JSON.stringify({
        enabled: true, role: 'client', instanceId: 'pr1', machineId: 'm1',
        devices: [{ id: 'gpuFake' }], url: 'http://a.invalid', claimDir: dir,
      }));
      const activeA = new Map();
      const releaseCalls = [];
      let shouldFailA = failARelease;
      let customAReply = aReleaseReply;
      let leaseNum = 0;

      globalThis.fetch = async (url, opts) => {
        const parsed = new URL(url);
        const isA = parsed.hostname === 'a.invalid';
        let data = {};
        if (parsed.pathname === '/v1/acquire') {
          if (isA && acquireGate) {
            acquireGate.entered.resolve();
            await acquireGate.release.promise;
          }
          leaseNum += 1;
          const lease = { leaseId: `a-grant-${leaseNum}`, holderId: 'pr1', machineId: 'm1', deviceIds: ['gpuFake'] };
          if (isA) activeA.set(lease.leaseId, lease);
          data = { status: 'granted', lease };
        } else if (parsed.pathname === '/v1/status') {
          data = { leases: isA ? [...activeA.values()] : [] };
        } else if (parsed.pathname === '/v1/release') {
          const body = opts?.body ? JSON.parse(opts.body) : {};
          releaseCalls.push({ host: parsed.hostname, leaseId: body.leaseId });
          if (isA) {
            if (shouldFailA) throw new Error('transport temporarily unavailable');
            const had = activeA.delete(body.leaseId);
            data = customAReply ? customAReply(body.leaseId, had) : { status: 'released', already: !had };
          } else {
            data = { status: 'released', already: true };
          }
        }
        return { ok: true, json: async () => ({ ok: true, data }) };
      };

      const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'domain.json')), makeKernelConfig(dir)));
      const k = createKernel({ store: s });
      await k.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30 },
      }), {
        actor: SYSTEM,
        mutations: [
          nodeCreate('n1', 'p', { needs: { gpu: 1 } }),
          nodeCreate('n2', 'p', { needs: { gpu: 1 } }),
        ],
      });
      k.load('p');
      const readNode = (p, n) => s.getNode(p, n);
      const budget = createHostBudget({
        readNode, readProject: (p) => s.getProject(p), readNodes: (p) => s.listNodes(p),
        commitReservation: createHostBudgetWriter({ store: s, kernel: k }), clock: () => 1_000,
      });
      const admin = createClusterAdmin({ ctx: {}, store: s, configPath });
      await admin.boot();
      const raw = createClusterBroker({ cluster: admin.facade, clock: () => 1_000 });
      const broker = createBudgetBroker({ raw, budget, readNode, clock: () => 1_000 });
      const env = createDispatchEnvelope({
        projectId: 'p', executor: k.executor, projection: k.projection,
        brokers: new Map([['cluster', broker]]),
        launcher: { start() { throw new Error('unreachable'); } },
      });
      return {
        s, k, budget, admin, raw, broker, env, activeA, releaseCalls,
        setFailA: (v) => { shouldFailA = v; },
        setCustomAReply: (fn) => { customAReply = fn; },
      };
    };

    // 1) Normal reconfiguration (without force) MUST reject BOTH disabling AND switching to B while an unstarted lease exists!
    {
      const h = await buildAdminScenario('guard-non-force', { failARelease: true });
      try {
        const g = await h.broker.acquire({ requestId: 'r1', projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 100_000 });
        assert.equal(g.status, 'granted');
        assert.equal(h.admin.getConfigPayload().activeLeases, 1, 'unstarted cluster reservation must count as activeLease');
        await assert.rejects(() => h.admin.applyConfig({ enabled: false }), (e) => e?.code === 'cluster_busy');
        await assert.rejects(() => h.admin.applyConfig({ url: 'http://b.invalid' }), (e) => e?.code === 'cluster_busy');

        // Release fails while A is down -> stays held!
        const heldRes = await h.env.submit(DISPATCHER, { kind: 'release', broker: 'cluster', leaseId: g.lease.leaseId, reason: 'unused' });
        assert.equal(heldRes.ok, false);
        assert.equal(heldRes.code, 'host_budget_held');
        assert.equal(h.budget.snapshot('p').slotsUsed, 1);
        assert.equal(h.activeA.size, 1);

        // Once A recovers (including idempotent `{ status: 'released', already: true }` from A itself!), release settles and reconfig succeeds!
        h.setFailA(false);
        h.setCustomAReply(() => ({ status: 'released', already: true }));
        const okRes = await h.env.submit(DISPATCHER, { kind: 'release', broker: 'cluster', leaseId: g.lease.leaseId, reason: 'retry' });
        assert.equal(okRes.ok, true);
        assert.equal(h.budget.snapshot('p').slotsUsed, 0);
        assert.equal(h.activeA.size, 0);
        assert.equal(h.admin.getConfigPayload().activeLeases, 0);
        const disabled = await h.admin.applyConfig({ enabled: false });
        assert.equal(disabled.config.enabled, false);
      } finally { await h.admin.stop(); h.k.dispose(); await h.s.close(); }
    }

    // 2) Forced reconfiguration (`force: true`) to disabled OR Coordinator B MUST STILL route release ONLY to Coordinator A!
    for (const forceMode of ['disabled', 'switched']) {
      const h = await buildAdminScenario(`force-${forceMode}`, { failARelease: true });
      try {
        const g = await h.broker.acquire({ requestId: `rf-${forceMode}`, projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 100_000 });
        assert.equal(g.status, 'granted');
        await h.admin.applyConfig(forceMode === 'disabled' ? { enabled: false } : { url: 'http://b.invalid' }, { force: true });
        h.releaseCalls.length = 0;

        // While A is down, release hits A (never B, never disabled local no-op) and stays held!
        const heldRes = await h.env.submit(DISPATCHER, { kind: 'release', broker: 'cluster', leaseId: g.lease.leaseId, reason: 'unused' });
        assert.equal(heldRes.ok, false, `${forceMode}: must NOT accept disabled/B release while A is down`);
        assert.equal(heldRes.code, 'host_budget_held');
        assert.equal(h.budget.snapshot('p').slotsUsed, 1);
        assert.ok(h.s.getNode('p', 'n1').hostBudgetReservation);
        assert.equal(h.activeA.size, 1);
        assert.ok(h.releaseCalls.length >= 1 && h.releaseCalls.every((c) => c.host === 'a.invalid'), `${forceMode}: must only call a.invalid, got ${JSON.stringify(h.releaseCalls)}`);

        // When A recovers, retry still routes to A and settles cleanly!
        h.setFailA(false);
        const recoveredRes = await h.env.submit(DISPATCHER, { kind: 'release', broker: 'cluster', leaseId: g.lease.leaseId, reason: 'retry-after-recovery' });
        assert.equal(recoveredRes.ok, true);
        assert.equal(h.budget.snapshot('p').slotsUsed, 0);
        assert.equal(h.s.getNode('p', 'n1').hostBudgetReservation, undefined);
        assert.equal(h.activeA.size, 0);
        assert.ok(h.releaseCalls.every((c) => c.host === 'a.invalid'));
      } finally { await h.admin.stop(); h.k.dispose(); await h.s.close(); }
    }

    // 3) Interleaving reconfiguration with an IN-FLIGHT `acquire`:
    //    non-force reconfig throws `cluster_busy`; forced reconfig still pins the in-flight grant to Coordinator A!
    {
      const acquireGate = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
      const h = await buildAdminScenario('inflight-acquire-race', { failARelease: true, acquireGate });
      try {
        const pendingAcq = h.broker.acquire({ requestId: 'r-inflight', projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 100_000 });
        await acquireGate.entered.promise;
        assert.ok(h.admin.getConfigPayload().activeLeases >= 1, 'in-flight acquire must report activeLeases >= 1');
        await assert.rejects(() => h.admin.applyConfig({ enabled: false }), (e) => e?.code === 'cluster_busy');
        await assert.rejects(() => h.admin.applyConfig({ url: 'http://b.invalid' }), (e) => e?.code === 'cluster_busy');

        // Forced switch mid-acquire still leaves the in-flight grant pinned to Coordinator A!
        await h.admin.applyConfig({ url: 'http://b.invalid' }, { force: true });
        acquireGate.release.resolve();
        const g = await pendingAcq;
        assert.equal(g.status, 'granted');
        h.releaseCalls.length = 0;

        const heldRes = await h.env.submit(DISPATCHER, { kind: 'release', broker: 'cluster', leaseId: g.lease.leaseId, reason: 'inflight-origin' });
        assert.equal(heldRes.ok, false);
        assert.equal(heldRes.code, 'host_budget_held');
        assert.equal(h.activeA.size, 1);
        assert.ok(h.releaseCalls.every((c) => c.host === 'a.invalid'));

        h.setFailA(false);
        const okRes = await h.env.submit(DISPATCHER, { kind: 'release', broker: 'cluster', leaseId: g.lease.leaseId, reason: 'inflight-retry' });
        assert.equal(okRes.ok, true);
        assert.equal(h.activeA.size, 0);
        assert.equal(h.budget.snapshot('p').slotsUsed, 0);
      } finally { await h.admin.stop(); h.k.dispose(); await h.s.close(); }
    }

    // 4) Non-admin custom cluster facade swapped/disabled underneath `createClusterBroker`:
    //    broker verifies origin via `getStatus()` and refuses release when swapped or disabled!
    {
      let status = { enabled: true, managerId: 'mA', coordinatorUrl: 'http://a.invalid', clusterId: 'c1', instanceId: 'i1' };
      const customCluster = {
        getStatus: () => ({ ...status }),
        async acquire() { return { status: 'granted', lease: { leaseId: 'cust-1', machines: [{ machineId: 'm1', deviceIds: ['g0'] }] } }; },
        async release() { return { status: 'released', already: true }; },
      };
      const raw = createClusterBroker({ cluster: customCluster, clock: () => 1_000 });
      const g = await raw.acquire({ requestId: 'c1', projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000 });
      assert.equal(g.status, 'granted');
      // Switch to B -> refused!
      status = { ...status, managerId: 'mB', coordinatorUrl: 'http://b.invalid' };
      assert.equal((await raw.release('cust-1')).released, false);
      // Disabled -> refused!
      status = { ...status, enabled: false, managerId: 'mA', coordinatorUrl: 'http://a.invalid' };
      assert.equal((await raw.release('cust-1')).released, false);
      // Restore original A -> confirmed!
      status = { enabled: true, managerId: 'mA', coordinatorUrl: 'http://a.invalid', clusterId: 'c1', instanceId: 'i1' };
      assert.equal((await raw.release('cust-1')).released, true);
    }
  } finally {
    globalThis.fetch = origFetch;
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1ag (Batch 3c-1-r7 #4): Full budget chain rejects missing bound.brokerId
// and contradictory sandbox binding / operation ownership (`sandbox.projectId`,
// `sandbox.nodeId`, `op.bindingId`, `op.projectId`), while preserving legacy
// optional-field compatibility and conservative `brokerMatches` blocking.
// ---------------------------------------------------------------------------
test('T1ag. Sandbox envelope rejects missing bound.brokerId and contradictory binding/operation ownership while preserving optional-field compatibility and conservative brokerMatches blocking', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r7-t1ag-'));
  try {
    for (const scenario of ['missing-bound-broker', 'foreign-binding-scope', 'foreign-op-binding', 'foreign-op-scope', 'matching']) {
      const dir = path.join(root, scenario);
      const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'domain.json')), makeKernelConfig(dir)));
      const k = createKernel({ store: s });
      await k.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30 },
      }), {
        actor: SYSTEM,
        mutations: [nodeCreate('n1', 'p', {
          needs: { gpu: 1 },
          execution: { profile: 'remote', driver: 'dsh', sandboxProfile: 'pclab27' },
        })],
      });
      k.load('p');
      const readNode = (p, n) => s.getNode(p, n);
      const budget = createHostBudget({
        readNode, readProject: (p) => s.getProject(p), readNodes: (p) => s.listNodes(p),
        commitReservation: createHostBudgetWriter({ store: s, kernel: k }), clock: () => 1_000,
      });
      const rawSandbox = createSandboxAdmissionBroker({
        limits: () => ({ maxRunningNodes: 1, resourcePools: { gpu: 1 } }), readNode, clock: () => 1_000,
      });
      let rawRelCount = 0;
      let finCount = 0;
      const bb = createBudgetBroker({
        raw: { ...rawSandbox, id: 'sandbox-admission', async release(id) { rawRelCount += 1; return rawSandbox.release(id); } },
        budget, readNode, clock: () => 1_000,
      });
      const tracked = { ...bb, async finalizeRelease(id) { finCount += 1; return bb.finalizeRelease(id); } };
      try {
        const g = await tracked.acquire({
          requestId: `scope-${scenario}`, projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 },
          sandboxProfile: 'pclab27', forAttempt: 1, execution: { profile: 'remote', driver: 'dsh', sandboxProfile: 'pclab27' }, walltimeMs: 60_000,
        });
        assert.equal(g.status, 'granted');
        const env = createDispatchEnvelope({
          projectId: 'p', executor: k.executor, projection: k.projection, brokers: new Map([['sandbox-admission', tracked]]),
          launcher: {
            async start(pid, nid, { lease }) {
              await k.executor.commit(pid, {
                actor: SYSTEM,
                mutations: [{ op: 'node.update', nodeId: nid, set: { currentAttempt: 1, sessionId: 's-scope' } }],
              });
              const tok = tracked.tokenFor(lease.leaseId);
              assert.equal((await budget.bind(tok, {
                brokerId: 'sandbox-admission', leaseId: lease.leaseId, launchGeneration: lease.launchGeneration, attempt: 1, sessionId: 's-scope',
              })).ok, true);
              assert.equal((await budget.markExternal(tok)).ok, true);
              const sbx = {
                backend: 'opensandbox', bindingId: 'b1', profile: 'pclab27',
                attempt: 1, sessionId: 's-scope', state: 'released', verifiedClean: true,
                operations: { release: { state: 'completed', bindingId: 'b1', action: 'release' } },
              };
              if (scenario === 'missing-bound-broker') {
                const res = structuredClone(s.getNode(pid, nid).hostBudgetReservation);
                delete res.bound.brokerId;
                assert.equal((await k.executor.commit(pid, { actor: SYSTEM, mutations: [{ op: 'node.update', nodeId: nid, set: { hostBudgetReservation: res } }] })).ok, true);
              }
              if (scenario === 'foreign-binding-scope') {
                sbx.projectId = 'other';
                sbx.nodeId = 'otherNode';
              }
              if (scenario === 'foreign-op-binding') {
                sbx.operations = { release: { state: 'completed', bindingId: 'other-binding', action: 'release' } };
              }
              if (scenario === 'foreign-op-scope') {
                sbx.operations = { release: { state: 'completed', bindingId: 'b1', projectId: 'other', nodeId: 'n1', action: 'release' } };
              }
              assert.equal((await k.executor.commit(pid, { actor: SYSTEM, mutations: [{ op: 'node.update', nodeId: nid, set: { sandbox: sbx } }] })).ok, true);
              return { startOutcome: { status: 'queued', code: 'NO_CAPACITY', verifiedClean: true, retryable: true, attempt: 1, sessionId: 's-scope' } };
            },
          },
        });
        const res = await env.submit(DISPATCHER, { kind: 'start', nodeId: 'n1', lease: g.lease, basis: g.basis, reason: scenario });
        if (scenario === 'matching') {
          assert.equal(res.startOutcome?.status, 'queued', `${scenario}: valid clean binding must settle`);
          assert.equal(rawRelCount, 1);
          assert.equal(finCount, 1);
          assert.equal(budget.snapshot('p').slotsUsed, 0);
        } else {
          assert.equal(res.startOutcome?.status, 'held', `${scenario}: contradictory ownership must stay held`);
          assert.equal(res.startOutcome?.retryable, false);
          assert.equal(rawRelCount, 0, `${scenario}: must NOT release raw permit`);
          assert.equal(finCount, 0, `${scenario}: must NOT finalize Host budget`);
          assert.equal(budget.snapshot('p').slotsUsed, 1, `${scenario}: must retain Host quota`);
        }
      } finally { k.dispose(); await s.close(); }
    }

    // Conservative `brokerMatches` blocking check: a claim whose `broker` field
    // was omitted MUST still block explicit release on the same leaseId!
    {
      const dir = path.join(root, 'conservative-blocker');
      const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'domain.json')), makeKernelConfig(dir)));
      const k = createKernel({ store: s });
      await k.executor.bootstrapProject('p', baseProject('p'), {
        actor: SYSTEM,
        mutations: [nodeCreate('n1', 'p', { claim: { decisionId: 'd-legacy', leaseId: 'lease-legacy' } })],
      });
      k.load('p');
      let released = 0;
      const broker = { id: 'local-pool', async release() { released += 1; return { released: true }; } };
      try {
        const env = createDispatchEnvelope({
          projectId: 'p', executor: k.executor, projection: k.projection,
          brokers: new Map([['local-pool', broker]]),
          launcher: { start() { throw new Error('unreachable'); } },
        });
        const rel = await env.submit(DISPATCHER, { kind: 'release', broker: 'local-pool', leaseId: 'lease-legacy', reason: 'probe' });
        assert.equal(rel.ok, false);
        assert.equal(rel.code, 'lease_active', 'omitted claim.broker must still conservatively block explicit release');
        assert.equal(released, 0);
      } finally { k.dispose(); await s.close(); }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1ah (Batch 3c-1-r8 #1 & #3): Real `createRuntime + createHostAdmission +
// createClusterAdmin + createClusterBroker + createBudgetBroker` chain:
// - Leases released by coordinator A (`force-disabled`, `force-switched`, or
//   direct `releaseAllMine`/`release` on unchanged A) MUST fail `broker.verify`
//   and block start BEFORE any worker activation or external effect, cleanly
//   settling Host quota.
// - Acquires arriving during reconfiguration (`during-switch`, `during-disable`,
//   and mid-`markExternal` race) MUST NOT leak permanent `external-pending`
//   reservations, while an external coordinator JSON body cannot forge
//   no-effect settlement.
// ---------------------------------------------------------------------------
test('T1ah. Released cluster leases cannot launch workers after force reconfig or releaseAllMine, and reconfiguring-window acquires never leak external-pending reservations', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r8-t1ah-'));
  const origFetch = globalThis.fetch;
  try {
    const buildRuntimeClusterScenario = async (label, { failARelease = false, malformedOnce = false, holdFirstStatusA = false, externalFakeNoEffect = false } = {}) => {
      const dir = path.join(root, label);
      fs.mkdirSync(dir, { recursive: true });
      const configPath = path.join(dir, 'cluster.json');
      fs.writeFileSync(configPath, JSON.stringify({
        enabled: true, role: 'client', instanceId: 'pr1', machineId: 'm1',
        devices: [{ id: 'gpuFake' }], url: 'http://a.invalid', claimDir: dir,
      }));
      const activeA = new Map();
      const activeB = new Map();
      const releaseCalls = [];
      const acquireHosts = [];
      let playHold = false;
      let malformed = malformedOnce;
      let shouldFailA = failARelease;
      let seq = 0;
      const statusGate = Promise.withResolvers();
      const statusEntered = Promise.withResolvers();

      globalThis.fetch = async (url, opts) => {
        const parsed = new URL(url);
        const isA = parsed.hostname === 'a.invalid';
        let data = {};
        if (parsed.pathname === '/v1/status' && isA && playHold) {
          playHold = false;
          statusEntered.resolve();
          await statusGate.promise;
        }
        if (parsed.pathname === '/v1/acquire') {
          acquireHosts.push(parsed.hostname);
          if (externalFakeNoEffect) {
            data = { status: 'queued', reason: 'cluster-reconfiguring', localNoEffect: true };
          } else {
            seq += 1;
            const lease = { leaseId: `${isA ? 'a' : 'b'}-grant-${seq}`, holderId: 'pr1', machineId: 'm1', deviceIds: ['gpuFake'] };
            (isA ? activeA : activeB).set(lease.leaseId, lease);
            data = { status: 'granted', lease };
          }
        } else if (parsed.pathname === '/v1/status') {
          data = { leases: isA ? [...activeA.values()] : [...activeB.values()] };
        } else if (parsed.pathname === '/v1/release') {
          releaseCalls.push(parsed.hostname);
          const body = opts?.body ? JSON.parse(opts.body) : {};
          if (isA && shouldFailA) throw new Error('transport unavailable');
          if (malformed) {
            malformed = false;
            data = { status: 'released', held: true };
          } else {
            const had = (isA ? activeA : activeB).delete(body.leaseId);
            data = { status: 'released', already: !had };
          }
        }
        return { ok: true, json: async () => ({ ok: true, data }) };
      };

      const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'domain.json')), makeKernelConfig(dir)));
      const k = createKernel({ store: s });
      await k.executor.bootstrapProject('p', baseProject('p', {
        config: { executionMode: 'cluster', maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30 },
      }), {
        actor: SYSTEM,
        mutations: [
          nodeCreate('n1', 'p', {
            kind: 'experiment',
            execution: { profile: 'dsh', driver: 'dsh' },
            git: { worktreePath: path.join(dir, 'wt-n1'), branch: 'exp/n1', baseCommit: 'base' },
            timeboxMs: 60_000, needs: { gpu: 1 }, currentAttempt: 0, sessionId: 's0',
          }),
          nodeCreate('n2', 'p', {
            kind: 'experiment',
            execution: { profile: 'dsh', driver: 'dsh' },
            git: { worktreePath: path.join(dir, 'wt-n2'), branch: 'exp/n2', baseCommit: 'base' },
            timeboxMs: 60_000, needs: { gpu: 1 }, currentAttempt: 0, sessionId: 's0',
          }),
        ],
      });
      k.load('p');
      const readNode = (p, n) => s.getNode(p, n);
      const budget = createHostBudget({
        readNode, readProject: (p) => s.getProject(p), readNodes: (p) => s.listNodes(p),
        commitReservation: createHostBudgetWriter({ store: s, kernel: k }),
      });
      const admin = createClusterAdmin({ ctx: {}, store: s, configPath });
      await admin.boot();
      if (holdFirstStatusA) playHold = true;
      const raw = createClusterBroker({ cluster: admin.facade });
      const broker = createBudgetBroker({ raw, budget, readNode });
      const brokers = new Map([['cluster', broker]]);
      const activations = new Map();
      const ctx = {
        agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'test-model' }) },
        llm: {},
        get: () => null,
        agents: { get: () => undefined, async create() { return { agent: {}, async dispose() {} }; }, async resume() { return { agent: {}, async dispose() {} }; } },
        subagents: {
          async startActivation(spec) {
            const d = Promise.withResolvers();
            const settleCancel = () => d.resolve({ stopReason: 'cancelled', text: '' });
            spec?.signal?.addEventListener?.('abort', settleCancel, { once: true });
            const act = {
              result: d.promise,
              async dispose() { settleCancel(); },
            };
            activations.set(spec.childId, { spec, deferred: d, activation: act });
            return act;
          },
          async sendMessage() {},
        },
        sessionQuery: { async readSurface() { return { events: [] }; } },
      };
      const defaultGit = {
        async ensureWorktree() {},
        async branchOf() { return 'exp/n1'; },
        async commitWorktree() { return { head: 'h1', committed: true }; },
        async mergeBranchIntoWorktree() { return { code: 0, stdout: '', stderr: '', conflicts: [] }; },
        async finishMergeInWorktree() { return { head: 'm1', conflicts: [], committed: true }; },
        async runGit() { return { code: 0, stdout: '', stderr: '' }; },
      };
      let runtimeRef;
      const hostAdmission = createHostAdmission({ cluster: admin.facade,
        store: s, kernel: k, budget, brokersFor: async () => brokers,
        start: (pid, nid, opts) => runtimeRef.start(pid, nid, opts),
      });
      runtimeRef = createRuntime({ ctx, store: s, git: defaultGit, kernel: k, hostAdmission, cluster: admin.facade, onTerminated: () => {} });
      return {
        s, k, budget, admin, raw, broker, brokers, runtimeRef, activations,
        activeA, activeB, releaseCalls, acquireHosts, statusGate, statusEntered,
        setFailA: (v) => { shouldFailA = v; },
      };
    };

    // 1) Item #1: force-disabled, force-switched, and unchanged-after-releaseAllMine/release MUST fail verify and start BEFORE any worker activation!
    for (const mode of ['force-disabled', 'force-switched', 'unchanged-releaseAllMine', 'unchanged-direct-release', 'unchanged-live']) {
      const h = await buildRuntimeClusterScenario(`verify-${mode}`);
      try {
        const g = await h.broker.acquire({ requestId: `r-${mode}`, projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 100_000 });
        assert.equal(g.status, 'granted');
        if (mode === 'force-disabled') {
          await h.admin.applyConfig({ enabled: false }, { force: true });
        } else if (mode === 'force-switched') {
          await h.admin.applyConfig({ url: 'http://b.invalid' }, { force: true });
        } else if (mode === 'unchanged-releaseAllMine') {
          const sweep = await h.admin.facade.releaseAllMine();
          assert.equal(sweep.ok, true);
          assert.deepEqual(sweep.releasedLeaseIds, [g.lease.leaseId]);
        } else if (mode === 'unchanged-direct-release') {
          const rel = await h.admin.facade.release(g.lease.leaseId);
          assert.equal(rel.status, 'released');
        }

        const verified = await h.broker.verify(g.lease, { projectId: 'p', nodeId: 'n1' });
        const env = createDispatchEnvelope({
          projectId: 'p', executor: h.k.executor, projection: h.k.projection, brokers: h.brokers,
          launcher: { start: (pid, nid, opts) => h.runtimeRef.start(pid, nid, opts) },
        });
        const startRes = await env.submit(DISPATCHER, {
          kind: 'start', nodeId: 'n1', lease: g.lease, basis: g.basis, reason: mode,
        });
        const n1 = h.s.getNode('p', 'n1');
        if (mode === 'unchanged-live') {
          assert.equal(verified, true);
          assert.equal(h.activations.size, 1);
          assert.equal(n1.status, 'running');
          assert.equal(h.activeA.size, 1);
        } else {
          assert.equal(verified, false, `${mode}: released/reconfigured lease must fail broker.verify`);
          assert.equal(startRes.ok, false, `${mode}: start must be rejected`);
          assert.equal(startRes.code, 'lease_invalid', `${mode}: must reject with lease_invalid before launching`);
          assert.equal(h.activations.size, 0, `${mode}: zero worker activations allowed outside lease`);
          assert.equal(n1.status, 'planned', `${mode}: node must remain planned`);
          assert.equal(n1.lease, undefined);
          assert.equal(n1.hostBudgetReservation, undefined, `${mode}: confirmed released Host reservation must settle`);
          assert.equal(h.budget.snapshot('p').slotsUsed, 0);
          assert.equal(h.activeA.size, 0);
        }
      } finally { await h.runtimeRef.dispose(); await h.admin.stop(); h.k.dispose(); await h.s.close(); }
    }

    // 2) Item #3: `during-switch` and `during-disable` via real `runtime.start` -> zero stuck `external-pending`, full recovery after reconfig!
    for (const mode of ['during-switch', 'during-disable']) {
      const h = await buildRuntimeClusterScenario(mode, { holdFirstStatusA: true });
      try {
        const applyPromise = h.admin.applyConfig(mode === 'during-switch' ? { url: 'http://b.invalid' } : { enabled: false });
        await h.statusEntered.promise;
        const duringRes = await h.runtimeRef.start('p', 'n1');
        assert.equal(h.acquireHosts.length, 0, `${mode}: must send zero HTTP /v1/acquire while reconfiguring`);
        assert.equal(h.s.getNode('p', 'n1').hostBudgetReservation, undefined, `${mode}: must NOT leave external-pending reservation`);
        assert.equal(h.budget.snapshot('p').slotsUsed, 0);
        assert.equal(duringRes.startOutcome?.code, 'cluster-reconfiguring');

        h.statusGate.resolve();
        await applyPromise;

        if (mode === 'during-switch') {
          // After switching to B, n1 recovers cleanly and launches on Coordinator B!
          const retryN1 = await h.runtimeRef.start('p', 'n1');
          assert.equal(retryN1.startOutcome?.status, 'started');
          assert.deepEqual(h.acquireHosts, ['b.invalid']);
          assert.equal(h.s.getNode('p', 'n1').status, 'running');
          assert.equal(h.activeB.size, 1);
          assert.equal(h.activations.size, 1);
          // n2 now queues on genuine single-slot capacity (not a leaked reservation)
          const startN2 = await h.runtimeRef.start('p', 'n2');
          assert.equal(startN2.startOutcome?.code, 'HOST_SLOTS');
        } else {
          // After disabling cluster, retry returns cluster-disabled without leaking external-pending, and non-force applyConfig succeeds!
          await assert.rejects(() => h.runtimeRef.start('p', 'n1'), { code: 'cluster_unavailable' });
          assert.equal(h.s.getNode('p', 'n1').hostBudgetReservation, undefined);
          assert.equal(h.budget.snapshot('p').slotsUsed, 0);
          assert.equal(h.admin.getConfigPayload().activeLeases, 0);
          const nextApply = await h.admin.applyConfig({ enabled: false });
          assert.equal(nextApply.config.enabled, false);
        }
      } finally { await h.runtimeRef.dispose(); await h.admin.stop(); h.k.dispose(); await h.s.close(); }
    }

    // 3) Item #3 micro-race: `applyConfig(force)` enters `reconfiguring` AFTER `preflightAcquire` passed & `markExternal` already wrote `external-pending`!
    {
      const h = await buildRuntimeClusterScenario('mid-markExternal-race', { holdFirstStatusA: true });
      let applyPromise;
      let didRace = false;
      const racingBudget = {
        ...h.budget,
        async markExternal(tok) {
          const res = await h.budget.markExternal(tok);
          if (!didRace) {
            didRace = true;
            // Non-force applyConfig sees the just-written external-pending reservation and rejects with cluster_busy:
            await assert.rejects(() => h.admin.applyConfig({ url: 'http://b.invalid' }), (e) => e?.code === 'cluster_busy');
            // Forced reconfig enters reconfiguring while our acquire is about to hit raw.acquire:
            applyPromise = h.admin.applyConfig({ url: 'http://b.invalid' }, { force: true });
            await h.statusEntered.promise;
          }
          return res;
        },
      };
      const racingBroker = createBudgetBroker({ raw: h.raw, budget: racingBudget, readNode: (p, n) => h.s.getNode(p, n) });
      try {
        const res = await racingBroker.acquire({ requestId: 'race-mark', projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000 });
        assert.equal(res.status, 'queued');
        assert.equal(res.code, 'cluster-reconfiguring');
        assert.equal(res.hostBudgetHeld, undefined, 'local no-effect must release external-pending immediately');
        assert.equal(h.s.getNode('p', 'n1').hostBudgetReservation, undefined);
        assert.equal(h.budget.snapshot('p').slotsUsed, 0);
        h.statusGate.resolve();
        await applyPromise;
        // Subsequent acquire on Coordinator B succeeds cleanly!
        const okB = await racingBroker.acquire({ requestId: 'after-race-b', projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000 });
        assert.equal(okB.status, 'granted');
        assert.deepEqual(h.acquireHosts, ['b.invalid']);
      } finally { await h.runtimeRef.dispose(); await h.admin.stop(); h.k.dispose(); await h.s.close(); }
    }

    // 4) Security negative control: external HTTP coordinator returning JSON `{ status: 'queued', reason: 'cluster-reconfiguring', localNoEffect: true }`
    //    CANNOT forge `CLUSTER_NO_EXTERNAL_EFFECT` and MUST keep `external-pending` held!
    {
      const h = await buildRuntimeClusterScenario('forged-json-no-effect', { externalFakeNoEffect: true });
      try {
        const res = await h.broker.acquire({ requestId: 'forged-json', projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000 });
        assert.equal(res.status, 'queued');
        assert.equal(res.hostBudgetHeld, true, 'external HTTP JSON response must NEVER forge local no-effect');
        assert.equal(h.s.getNode('p', 'n1').hostBudgetReservation?.state, 'external-pending');
        assert.equal(h.budget.snapshot('p').slotsUsed, 1);
      } finally { await h.runtimeRef.dispose(); await h.admin.stop(); h.k.dispose(); await h.s.close(); }
    }
  } finally {
    globalThis.fetch = origFetch;
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1ai (Batch 3c-1-r8 #2): Local embedded `both`/`coordinator` mode preserves
// retryable release path on transient release failure during `applyConfig(force)`
// (refusing to tear down the live embedded coordinator until releases confirm),
// while cleanly completing `applyConfig(force)` + Host settlement when healthy.
// ---------------------------------------------------------------------------
test('T1ai. Embedded local both/coordinator refuses forced teardown while owned lease release fails, allows retry after recovery, and settles cleanly when healthy', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r8-t1ai-'));
  const origFetch = globalThis.fetch;
  const pickFreePort = async () => {
    const probe = net.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    return port;
  };
  try {
    // 1) Transient release failure during `applyConfig({ enabled: false }, { force: true })` on local `both` coordinator:
    //    must refuse teardown (`cluster_busy`), keep embedded coordinator alive, allow retry after recovery, then disable cleanly!
    {
      const dir = path.join(root, 'both-fault-recover');
      fs.mkdirSync(dir, { recursive: true });
      const port = await pickFreePort();
      const configPath = path.join(dir, 'cluster.json');
      fs.writeFileSync(configPath, JSON.stringify({
        enabled: true, role: 'both', instanceId: 'i-both-1', machineId: 'm1', userId: 'u1', token: 'tok-local',
        devices: [{ id: 'g0', model: 'fake', memoryMiB: 1024 }],
        listen: { host: '127.0.0.1', port }, claimDir: dir, stateFile: path.join(dir, 'state.json'),
        heartbeatMs: 10_000, leaseTtlMs: 120_000,
      }));
      let failRelease = false;
      let releaseAttempts = 0;
      globalThis.fetch = async (...args) => {
        const url = new URL(typeof args[0] === 'string' ? args[0] : args[0].url);
        if (url.hostname !== '127.0.0.1') throw new Error('local loopback only');
        if (url.pathname === '/v1/release') {
          releaseAttempts += 1;
          if (failRelease) throw new Error('temporary local release transport failure');
        }
        return origFetch(...args);
      };
      const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'domain.json')), makeKernelConfig(dir)));
      const k = createKernel({ store: s });
      await k.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30 },
      }), { actor: SYSTEM, mutations: [nodeCreate('n1', 'p', { needs: { gpu: 1 } })] });
      k.load('p');
      const readNode = (p, n) => s.getNode(p, n);
      const budget = createHostBudget({
        readNode, readProject: (p) => s.getProject(p), readNodes: (p) => s.listNodes(p),
        commitReservation: createHostBudgetWriter({ store: s, kernel: k }), clock: () => 1_000,
      });
      const admin = createClusterAdmin({ ctx: {}, store: s, configPath, logger: { info() {}, warn() {} } });
      try {
        await admin.boot();
        const raw = createClusterBroker({ cluster: admin.facade, clock: () => 1_000 });
        const broker = createBudgetBroker({ raw, budget, readNode, clock: () => 1_000 });
        const env = createDispatchEnvelope({
          projectId: 'p', executor: k.executor, projection: k.projection,
          brokers: new Map([['cluster', broker]]), launcher: { start() { throw new Error('unused'); } },
        });
        const g = await broker.acquire({ requestId: 'r-both-1', projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 120_000 });
        assert.equal(g.status, 'granted');
        assert.equal(budget.snapshot('p').slotsUsed, 1);

        // Inject transient release failure; forced disable MUST refuse tearing down embedded coordinator!
        failRelease = true;
        await assert.rejects(
          () => admin.applyConfig({ enabled: false }, { force: true }),
          (e) => e?.code === 'cluster_busy',
        );
        assert.equal(admin.facade.enabled, true, 'embedded coordinator must remain enabled/alive');
        assert.equal(releaseAttempts, 1, 'sweep should attempt release once without double-calling');
        assert.equal(budget.snapshot('p').slotsUsed, 1);

        // Recover transport -> retry via envelope reaches STILL-ALIVE embedded coordinator and settles cleanly!
        failRelease = false;
        const retryRes = await env.submit(DISPATCHER, { kind: 'release', broker: 'cluster', leaseId: g.lease.leaseId, reason: 'retry-after-fault' });
        assert.equal(retryRes.ok, true);
        assert.equal(releaseAttempts, 2, 'retry must actually reach local embedded coordinator /v1/release');
        assert.equal(budget.snapshot('p').slotsUsed, 0);
        assert.equal(s.getNode('p', 'n1').hostBudgetReservation, undefined);
        assert.equal(admin.getConfigPayload().activeLeases, 0);

        // Now disabling succeeds cleanly!
        const disabled = await admin.applyConfig({ enabled: false });
        assert.equal(disabled.config.enabled, false);
      } finally { await admin.stop(); k.dispose(); await s.close(); }
    }

    // 2) Positive control on local `both` coordinator (healthy): `applyConfig({ enabled: false }, { force: true })`
    //    confirms release on the embedded coordinator before stopping, invalidates `verify`, and lets Host settle cleanly!
    {
      const dir = path.join(root, 'both-healthy-force');
      fs.mkdirSync(dir, { recursive: true });
      const port = await pickFreePort();
      const configPath = path.join(dir, 'cluster.json');
      fs.writeFileSync(configPath, JSON.stringify({
        enabled: true, role: 'both', instanceId: 'i-both-2', machineId: 'm1', userId: 'u1', token: 'tok-local',
        devices: [{ id: 'g0', model: 'fake', memoryMiB: 1024 }],
        listen: { host: '127.0.0.1', port }, claimDir: dir, stateFile: path.join(dir, 'state.json'),
        heartbeatMs: 10_000, leaseTtlMs: 120_000,
      }));
      globalThis.fetch = async (...args) => {
        const url = new URL(typeof args[0] === 'string' ? args[0] : args[0].url);
        if (url.hostname !== '127.0.0.1') throw new Error('local loopback only');
        return origFetch(...args);
      };
      const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'domain.json')), makeKernelConfig(dir)));
      const k = createKernel({ store: s });
      await k.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30 },
      }), { actor: SYSTEM, mutations: [nodeCreate('n1', 'p', { needs: { gpu: 1 } })] });
      k.load('p');
      const readNode = (p, n) => s.getNode(p, n);
      const budget = createHostBudget({
        readNode, readProject: (p) => s.getProject(p), readNodes: (p) => s.listNodes(p),
        commitReservation: createHostBudgetWriter({ store: s, kernel: k }), clock: () => 1_000,
      });
      const admin = createClusterAdmin({ ctx: {}, store: s, configPath, logger: { info() {}, warn() {} } });
      try {
        await admin.boot();
        const raw = createClusterBroker({ cluster: admin.facade, clock: () => 1_000 });
        const broker = createBudgetBroker({ raw, budget, readNode, clock: () => 1_000 });
        const env = createDispatchEnvelope({
          projectId: 'p', executor: k.executor, projection: k.projection,
          brokers: new Map([['cluster', broker]]), launcher: { start() { throw new Error('must not launch'); } },
        });
        const g = await broker.acquire({ requestId: 'r-both-2', projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 120_000 });
        assert.equal(g.status, 'granted');
        const disabled = await admin.applyConfig({ enabled: false }, { force: true });
        assert.equal(disabled.config.enabled, false);
        assert.equal(await broker.verify(g.lease, { projectId: 'p', nodeId: 'n1' }), false);
        // Rejecting stale/invalid start settles the already-confirmed-released Host reservation cleanly!
        const startRes = await env.submit(DISPATCHER, { kind: 'start', nodeId: 'n1', lease: g.lease, basis: g.basis, reason: 'post-force-disable' });
        assert.equal(startRes.ok, false);
        assert.equal(startRes.code, 'lease_invalid');
        assert.equal(budget.snapshot('p').slotsUsed, 0);
        assert.equal(s.getNode('p', 'n1').hostBudgetReservation, undefined);
      } finally { await admin.stop(); k.dispose(); await s.close(); }
    }
  } finally {
    globalThis.fetch = origFetch;
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1aj (Batch 3c-1-r8 #4): Unified sandbox binding & operation ownership
// validation enforced on BOTH explicit `dispatch.release` AND `budget-broker`
// `finalizeRelease` gate across binding leaseId/launchGeneration and operation
// attempt/session/leaseId/launchGeneration, while allowing matching & omitted
// optional-field positive controls.
// ---------------------------------------------------------------------------
test('T1aj. Explicit dispatch.release and budget-broker finalizeRelease reject contradictory sandbox binding/operation leaseId, launchGeneration, attempt, and sessionId while allowing matching clean bindings', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r8-t1aj-'));
  try {
    // 1) Explicit `dispatch.release` across all 6 contradictory mutations + 2 positive controls (`clean-omitted`, `clean-explicit`)
    for (const mode of ['clean-omitted', 'clean-explicit', 'bindingLease', 'bindingGeneration', 'opAttempt', 'opSession', 'opLease', 'opGeneration']) {
      const dir = path.join(root, `explicit-${mode}`);
      const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'domain.json')), makeKernelConfig(dir)));
      const k = createKernel({ store: s });
      await k.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30 },
      }), {
        actor: SYSTEM,
        mutations: [nodeCreate('n1', 'p', {
          needs: { gpu: 1 },
          execution: { profile: 'remote', driver: 'dsh', sandboxProfile: 'pclab27' },
        })],
      });
      k.load('p');
      const readNode = (p, n) => s.getNode(p, n);
      const budget = createHostBudget({
        readNode, readProject: (p) => s.getProject(p), readNodes: (p) => s.listNodes(p),
        commitReservation: createHostBudgetWriter({ store: s, kernel: k }), clock: () => 1_000,
      });
      const raw = createSandboxAdmissionBroker({
        limits: () => ({ maxRunningNodes: 1, resourcePools: { gpu: 1 } }), readNode, clock: () => 1_000,
      });
      let rawReleases = 0;
      const bb = createBudgetBroker({
        raw: { ...raw, id: raw.id, async release(id) { rawReleases += 1; return raw.release(id); } },
        budget, readNode, clock: () => 1_000,
      });
      try {
        const g = await bb.acquire({
          requestId: `exp-${mode}`, projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 },
          sandboxProfile: 'pclab27', forAttempt: 1, execution: { profile: 'remote', driver: 'dsh', sandboxProfile: 'pclab27' }, walltimeMs: 60_000,
        });
        assert.equal(g.status, 'granted');
        const bind = {
          backend: 'opensandbox', bindingId: 'b1', projectId: 'p', nodeId: 'n1',
          profile: 'pclab27', attempt: 0, sessionId: null, state: 'released', verifiedClean: true,
          operations: { op: { state: 'completed', bindingId: 'b1', action: 'release' } },
        };
        if (mode === 'clean-explicit') {
          bind.leaseId = g.lease.leaseId;
          bind.launchGeneration = g.lease.launchGeneration;
          bind.operations.op.attempt = 0;
          bind.operations.op.sessionId = null;
          bind.operations.op.leaseId = g.lease.leaseId;
          bind.operations.op.launchGeneration = g.lease.launchGeneration;
        }
        if (mode === 'bindingLease') bind.leaseId = 'foreign';
        if (mode === 'bindingGeneration') bind.launchGeneration = 'foreign';
        if (mode === 'opAttempt') bind.operations.op.attempt = 9;
        if (mode === 'opSession') bind.operations.op.sessionId = 'foreign';
        if (mode === 'opLease') bind.operations.op.leaseId = 'foreign';
        if (mode === 'opGeneration') bind.operations.op.launchGeneration = 'foreign';
        assert.equal((await k.executor.commit('p', { actor: SYSTEM, mutations: [{ op: 'node.update', nodeId: 'n1', set: { sandbox: bind } }] })).ok, true);

        const env = createDispatchEnvelope({
          projectId: 'p', executor: k.executor, projection: k.projection,
          brokers: new Map([[bb.id, bb]]), launcher: { start() { throw new Error('unused'); } },
        });
        const rel = await env.submit(DISPATCHER, { kind: 'release', broker: 'sandbox-admission', leaseId: g.lease.leaseId, reason: mode });
        if (mode.startsWith('clean-')) {
          assert.equal(rel.ok, true, `${mode}: clean explicit release must succeed`);
          assert.equal(rawReleases, 1);
          assert.equal(budget.snapshot('p').slotsUsed, 0);
          assert.equal(s.getNode('p', 'n1').hostBudgetReservation, undefined);
        } else {
          assert.equal(rel.ok, false, `${mode}: contradictory sandbox binding/op must block explicit release`);
          assert.equal(rel.code, 'lease_active');
          assert.equal(rawReleases, 0, `${mode}: must NOT call raw.release`);
          assert.equal(budget.snapshot('p').slotsUsed, 1, `${mode}: must retain Host quota`);
          assert.ok(s.getNode('p', 'n1').hostBudgetReservation, `${mode}: must retain Host reservation`);
        }
      } finally { k.dispose(); await s.close(); }
    }

    // 2) Direct `budget-broker.finalizeRelease` gate: even if `raw.release` already ran cleanly,
    //    injecting contradictory sandbox ownership BEFORE `finalizeRelease` MUST keep Host budget held!
    for (const mode of ['bindingLease', 'bindingGeneration', 'opAttempt', 'opSession', 'opLease', 'opGeneration']) {
      const dir = path.join(root, `finalize-${mode}`);
      const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'domain.json')), makeKernelConfig(dir)));
      const k = createKernel({ store: s });
      await k.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30 },
      }), {
        actor: SYSTEM,
        mutations: [nodeCreate('n1', 'p', {
          needs: { gpu: 1 },
          execution: { profile: 'remote', driver: 'dsh', sandboxProfile: 'pclab27' },
        })],
      });
      k.load('p');
      const readNode = (p, n) => s.getNode(p, n);
      const budget = createHostBudget({
        readNode, readProject: (p) => s.getProject(p), readNodes: (p) => s.listNodes(p),
        commitReservation: createHostBudgetWriter({ store: s, kernel: k }), clock: () => 1_000,
      });
      const raw = createSandboxAdmissionBroker({
        limits: () => ({ maxRunningNodes: 1, resourcePools: { gpu: 1 } }), readNode, clock: () => 1_000,
      });
      const bb = createBudgetBroker({ raw, budget, readNode, clock: () => 1_000 });
      try {
        const g = await bb.acquire({
          requestId: `fin-${mode}`, projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 },
          sandboxProfile: 'pclab27', forAttempt: 1, execution: { profile: 'remote', driver: 'dsh', sandboxProfile: 'pclab27' }, walltimeMs: 60_000,
        });
        assert.equal(g.status, 'granted');
        assert.equal((await bb.release(g.lease.leaseId)).released, true);
        const bind = {
          backend: 'opensandbox', bindingId: 'b1', projectId: 'p', nodeId: 'n1',
          profile: 'pclab27', attempt: 0, sessionId: null, state: 'released', verifiedClean: true,
          operations: { op: { state: 'completed', bindingId: 'b1', action: 'release' } },
        };
        if (mode === 'bindingLease') bind.leaseId = 'foreign';
        if (mode === 'bindingGeneration') bind.launchGeneration = 'foreign';
        if (mode === 'opAttempt') bind.operations.op.attempt = 9;
        if (mode === 'opSession') bind.operations.op.sessionId = 'foreign';
        if (mode === 'opLease') bind.operations.op.leaseId = 'foreign';
        if (mode === 'opGeneration') bind.operations.op.launchGeneration = 'foreign';
        assert.equal((await k.executor.commit('p', { actor: SYSTEM, mutations: [{ op: 'node.update', nodeId: 'n1', set: { sandbox: bind } }] })).ok, true);

        const fin = await bb.finalizeRelease(g.lease.leaseId);
        assert.equal(fin.released, false, `${mode}: finalizeRelease must refuse contradictory sandbox ownership`);
        assert.equal(fin.held, true);
        assert.equal(budget.snapshot('p').slotsUsed, 1);
        assert.ok(s.getNode('p', 'n1').hostBudgetReservation);
      } finally { k.dispose(); await s.close(); }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1ak (Batch 3c-1-r9 #1): Mutual exclusion between cluster reconfig / bulk
// release and preparing or running bound cluster workloads, PLUS defense-in-depth
// pre-activation verification and running-worker tick termination when cluster
// becomes disabled/invalidated. Covers: before-submit, during-prepare,
// out-of-band release during prepare, live running, running tick after disable,
// and normal no-reconfig control.
// ---------------------------------------------------------------------------
test('T1ak. Cluster reconfig and releaseAllMine reject preparing/running workloads while preserving unstarted switches, pre-activation checks, and disabled-cluster tick termination', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r9-t1ak-'));
  const origFetch = globalThis.fetch;
  try {
    const buildHarness = async (label, { pauseEnsureWorktree = false } = {}) => {
      const dir = path.join(root, label);
      fs.mkdirSync(dir, { recursive: true });
      const configPath = path.join(dir, 'cluster.json');
      fs.writeFileSync(configPath, JSON.stringify({
        enabled: true, role: 'client', instanceId: 'pr-r9', machineId: 'm1',
        devices: [{ id: 'gpuFake' }], url: 'http://a.invalid', claimDir: dir, heartbeatMs: 60_000,
      }));
      const activeA = new Map();
      const activeB = new Map();
      let seq = 0;
      globalThis.fetch = async (url, opts) => {
        const parsed = new URL(url);
        const isA = parsed.hostname === 'a.invalid';
        let data = {};
        if (parsed.pathname === '/v1/acquire') {
          seq += 1;
          const lease = { leaseId: `${isA ? 'a' : 'b'}-lease-${seq}`, holderId: 'pr-r9', machineId: 'm1', deviceIds: ['gpuFake'] };
          (isA ? activeA : activeB).set(lease.leaseId, lease);
          data = { status: 'granted', lease };
        } else if (parsed.pathname === '/v1/status') {
          data = { leases: isA ? [...activeA.values()] : [...activeB.values()] };
        } else if (parsed.pathname === '/v1/renew') {
          const body = opts?.body ? JSON.parse(opts.body) : {};
          const map = isA ? activeA : activeB;
          const existing = map.get(body.leaseId);
          data = existing ? { status: 'renewed', lease: existing } : { status: 'lost', reason: 'missing' };
        } else if (parsed.pathname === '/v1/release') {
          const body = opts?.body ? JSON.parse(opts.body) : {};
          const had = (isA ? activeA : activeB).delete(body.leaseId);
          data = { status: 'released', already: !had };
        }
        return { ok: true, json: async () => ({ ok: true, data }) };
      };

      const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'domain.json')), makeKernelConfig(dir)));
      const k = createKernel({ store: s });
      await k.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30 },
      }), {
        actor: SYSTEM,
        mutations: [
          nodeCreate('n1', 'p', {
            kind: 'experiment',
            execution: { profile: 'dsh', driver: 'dsh' },
            git: { worktreePath: path.join(dir, 'wt-n1'), branch: 'exp/n1', baseCommit: 'base' },
            timeboxMs: 60_000, needs: { gpu: 1 }, currentAttempt: 0, sessionId: 's0',
          }),
        ],
      });
      k.load('p');
      const readNode = (p, n) => s.getNode(p, n);
      const budget = createHostBudget({
        readNode, readProject: (p) => s.getProject(p), readNodes: (p) => s.listNodes(p),
        commitReservation: createHostBudgetWriter({ store: s, kernel: k }),
      });
      const admin = createClusterAdmin({ ctx: {}, store: s, configPath });
      await admin.boot();
      const raw = createClusterBroker({ cluster: admin.facade });
      const broker = createBudgetBroker({ raw, budget, readNode });
      const brokers = new Map([['cluster', broker]]);
      const activations = [];
      let disposedCount = 0;
      const ctx = {
        agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'test-model' }) },
        llm: {},
        get: () => null,
        agents: { get: () => undefined, async create() { return { agent: {}, async dispose() {} }; }, async resume() { return { agent: {}, async dispose() {} }; } },
        subagents: {
          async startActivation(spec) {
            const d = Promise.withResolvers();
            const settleCancel = () => d.resolve({ stopReason: 'cancelled', text: '' });
            spec?.signal?.addEventListener?.('abort', settleCancel, { once: true });
            const act = {
              result: d.promise,
              async dispose() { disposedCount += 1; settleCancel(); },
            };
            activations.push({ spec, deferred: d, activation: act });
            return act;
          },
          async sendMessage() {},
        },
        sessionQuery: { async readSurface() { return { events: [] }; } },
      };
      const worktreeEntered = Promise.withResolvers();
      const worktreeRelease = Promise.withResolvers();
      let holdWorktree = pauseEnsureWorktree;
      const gitStub = {
        async ensureWorktree() {
          if (holdWorktree) {
            holdWorktree = false;
            worktreeEntered.resolve();
            await worktreeRelease.promise;
          }
        },
        async branchOf() { return 'exp/n1'; },
        async commitWorktree() { return { head: 'h1', committed: true }; },
        async mergeBranchIntoWorktree() { return { code: 0, stdout: '', stderr: '', conflicts: [] }; },
        async finishMergeInWorktree() { return { head: 'm1', conflicts: [], committed: true }; },
        async runGit() { return { code: 0, stdout: '', stderr: '' }; },
      };
      let runtimeRef;
      const hostAdmission = createHostAdmission({
        store: s, kernel: k, budget, brokersFor: async () => brokers,
        start: (pid, nid, opts) => runtimeRef.start(pid, nid, opts),
      });
      runtimeRef = createRuntime({ ctx, store: s, git: gitStub, kernel: k, hostAdmission, cluster: admin.facade, onTerminated: () => {} });
      const env = createDispatchEnvelope({
        projectId: 'p', executor: k.executor, projection: k.projection, brokers,
        launcher: { start: (pid, nid, opts) => runtimeRef.start(pid, nid, opts) },
      });
      return {
        s, k, budget, admin, broker, env, runtime: runtimeRef, activeA, activeB, activations,
        worktreeEntered, worktreeRelease, getDisposedCount: () => disposedCount,
        async close() { await runtimeRef.dispose(); await admin.stop(); k.dispose(); await s.close(); },
      };
    };

    // 1) Reconfig BEFORE submit: unstarted planned lease CAN still be force-switched / disabled / swept cleanly.
    for (const mode of ['force-disable', 'force-switch', 'releaseAllMine']) {
      const h = await buildHarness(`before-submit-${mode}`);
      try {
        const g = await h.broker.acquire({ requestId: `bs-${mode}`, projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000 });
        assert.equal(g.status, 'granted');
        if (mode === 'force-disable') {
          await h.admin.applyConfig({ enabled: false }, { force: true });
        } else if (mode === 'force-switch') {
          await h.admin.applyConfig({ url: 'http://b.invalid' }, { force: true });
        } else {
          const sweep = await h.admin.facade.releaseAllMine();
          assert.equal(sweep.ok, true);
        }
        assert.equal(h.activeA.size, 0);
        const res = await h.env.submit(DISPATCHER, { kind: 'start', nodeId: 'n1', lease: g.lease, basis: g.basis, reason: mode });
        assert.equal(res.ok, false);
        assert.equal(res.code, 'lease_invalid');
        assert.equal(h.activations.length, 0);
        assert.equal(h.budget.snapshot('p').slotsUsed, 0);
        assert.equal(h.s.getNode('p', 'n1').hostBudgetReservation, undefined);
      } finally { await h.close(); }
    }

    // 2) During prepare (paused in ensureWorktree AFTER beforeEffects, BEFORE startActivation):
    //    force disable, force switch, AND releaseAllMine MUST ALL reject with cluster_busy without releasing A's lease.
    {
      const h = await buildHarness('during-prepare', { pauseEnsureWorktree: true });
      try {
        const g = await h.broker.acquire({ requestId: 'prep-1', projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000 });
        assert.equal(g.status, 'granted');
        const startPromise = h.env.submit(DISPATCHER, { kind: 'start', nodeId: 'n1', lease: g.lease, basis: g.basis, reason: 'during-prepare' });
        await h.worktreeEntered.promise;
        assert.equal(h.activations.length, 0, 'beforeEffects done, worker activation still 0');
        assert.equal(h.s.getNode('p', 'n1').status, 'running');

        // All three bulk/reconfig actions MUST refuse with cluster_busy and keep A's lease intact!
        await assert.rejects(() => h.admin.applyConfig({ enabled: false }, { force: true }), (e) => e?.code === 'cluster_busy');
        await assert.rejects(() => h.admin.applyConfig({ url: 'http://b.invalid' }, { force: true }), (e) => e?.code === 'cluster_busy');
        const sweep = await h.admin.facade.releaseAllMine();
        assert.equal(sweep.ok, false);
        assert.equal(sweep.code, 'cluster_busy');
        assert.equal(sweep.released, 0);
        assert.equal(h.activeA.size, 1, 'coordinator A lease must stay held while preparing');
        assert.equal(await h.broker.verify(g.lease, { projectId: 'p', nodeId: 'n1' }), true);

        // Resume prepare -> worker starts legitimately on its still-owned lease, finishes cleanly, then disable succeeds!
        h.worktreeRelease.resolve();
        const startRes = await startPromise;
        assert.equal(startRes.ok, true);
        assert.equal(startRes.startOutcome.status, 'started');
        assert.equal(h.activations.length, 1);
        h.activations[0].deferred.resolve({ stopReason: 'completed', structured: { summary: 'done', success: true }, output: [{ type: 'text', text: 'done' }] });
        for (let i = 0; i < 60 && h.budget.snapshot('p').slotsUsed !== 0; i += 1) await new Promise((r) => setTimeout(r, 15));
        assert.equal(h.s.getNode('p', 'n1').status, 'completed');
        assert.equal(h.budget.snapshot('p').slotsUsed, 0);
        assert.equal(h.activeA.size, 0);
        const disabled = await h.admin.applyConfig({ enabled: false });
        assert.equal(disabled.config.enabled, false);
      } finally { await h.close(); }
    }

    // 3) Out-of-band lease invalidation during prepare (defense-in-depth):
    //    even if the lease is released directly via facade.release while paused in ensureWorktree,
    //    pre-activation verify MUST abort before calling startActivation (0 activations) and clean up Host budget!
    {
      const h = await buildHarness('during-prepare-oob-release', { pauseEnsureWorktree: true });
      try {
        const g = await h.broker.acquire({ requestId: 'prep-oob', projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000 });
        assert.equal(g.status, 'granted');
        const startPromise = h.env.submit(DISPATCHER, { kind: 'start', nodeId: 'n1', lease: g.lease, basis: g.basis, reason: 'oob-release' });
        await h.worktreeEntered.promise;
        const directRel = await h.admin.facade.release(g.lease.leaseId);
        assert.equal(directRel.status, 'released');
        assert.equal(h.activeA.size, 0);
        assert.equal(await h.broker.verify(g.lease, { projectId: 'p', nodeId: 'n1' }), false);

        h.worktreeRelease.resolve();
        const startRes = await startPromise;
        assert.equal(h.activations.length, 0, 'MUST NOT call startActivation after out-of-band lease loss');
        assert.equal(startRes.startOutcome.status, 'held');
        assert.equal(startRes.startOutcome.code, 'HOST_PERMIT_LOST');
        assert.equal(h.s.getNode('p', 'n1').status, 'failed');
        assert.equal(h.budget.snapshot('p').slotsUsed, 0);
        assert.equal(h.s.getNode('p', 'n1').hostBudgetReservation, undefined);
      } finally { await h.close(); }
    }

    // 4) Live running worker: force disable, force switch, AND releaseAllMine MUST ALL reject with cluster_busy;
    //    AND if an out-of-band release/disable invalidates the lease, runtime.tick() terminates the running worker immediately!
    {
      const h = await buildHarness('live-running');
      try {
        const g = await h.broker.acquire({ requestId: 'live-1', projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000 });
        assert.equal(g.status, 'granted');
        const startRes = await h.env.submit(DISPATCHER, { kind: 'start', nodeId: 'n1', lease: g.lease, basis: g.basis, reason: 'live-running' });
        assert.equal(startRes.ok, true);
        assert.equal(startRes.startOutcome.status, 'started');
        assert.equal(h.activations.length, 1);
        assert.equal(h.s.getNode('p', 'n1').status, 'running');

        await assert.rejects(() => h.admin.applyConfig({ enabled: false }, { force: true }), (e) => e?.code === 'cluster_busy');
        await assert.rejects(() => h.admin.applyConfig({ url: 'http://b.invalid' }, { force: true }), (e) => e?.code === 'cluster_busy');
        const sweep = await h.admin.facade.releaseAllMine();
        assert.equal(sweep.ok, false);
        assert.equal(sweep.code, 'cluster_busy');
        assert.equal(h.activeA.size, 1, 'live worker lease must remain held on A');

        // Simulate out-of-band lease invalidation -> runtime.tick() MUST NOT skip renewal check and MUST terminate worker immediately!
        const directRel = await h.admin.facade.release(g.lease.leaseId);
        assert.equal(directRel.status, 'released');
        await h.runtime.tick();
        for (let i = 0; i < 60 && h.s.getNode('p', 'n1').status === 'running'; i += 1) await new Promise((r) => setTimeout(r, 15));
        assert.equal(h.s.getNode('p', 'n1').status, 'failed', 'running worker with invalidated cluster lease must terminate on tick');
        assert.ok(h.getDisposedCount() >= 1, 'worker activation must be disposed');
        assert.equal(h.budget.snapshot('p').slotsUsed, 0);
        assert.equal(h.s.getNode('p', 'n1').hostBudgetReservation, undefined);

        // Now disabling succeeds cleanly!
        const disabled = await h.admin.applyConfig({ enabled: false });
        assert.equal(disabled.config.enabled, false);
      } finally { await h.close(); }
    }

    // 5) Defense-in-depth: running worker when cluster.enabled flips false directly (e.g. stub/direct toggle) ->
    //    runtime.tick() MUST still run renewLeases and terminate the running worker instead of returning early!
    {
      const dir = path.join(root, 'live-disabled-tick');
      fs.mkdirSync(dir, { recursive: true });
      const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'domain.json')), makeKernelConfig(dir)));
      const k = createKernel({ store: s });
      await k.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30 },
      }), {
        actor: SYSTEM,
        mutations: [
          nodeCreate('n1', 'p', {
            kind: 'experiment',
            execution: { profile: 'dsh', driver: 'dsh' },
            git: { worktreePath: path.join(dir, 'wt-n1'), branch: 'exp/n1', baseCommit: 'base' },
            timeboxMs: 60_000, needs: { gpu: 1 }, currentAttempt: 0, sessionId: 's0',
          }),
        ],
      });
      k.load('p');
      const readNode = (p, n) => s.getNode(p, n);
      const budget = createHostBudget({
        readNode, readProject: (p) => s.getProject(p), readNodes: (p) => s.listNodes(p),
        commitReservation: createHostBudgetWriter({ store: s, kernel: k }),
      });
      let stubEnabled = true;
      const stubCluster = {
        get enabled() { return stubEnabled; },
        mode: 'client',
        heartbeatMs: 60_000,
        async acquire() { return { status: 'granted', lease: { leaseId: 'stub-l1', holderId: 'h1', machineId: 'm1', deviceIds: ['g0'] } }; },
        async verify() { return stubEnabled; },
        async renew() { return stubEnabled ? { status: 'renewed', lease: { leaseId: 'stub-l1' } } : { status: 'lost', reason: 'disabled' }; },
        async release() { return { status: 'released', already: true }; },
        getStatus() { return { enabled: stubEnabled, mode: 'client', managerId: 'stub-mgr', coordinatorUrl: 'http://a.invalid', clusterId: 'c1', instanceId: 'i1' }; },
      };
      const raw = createClusterBroker({ cluster: stubCluster });
      const broker = createBudgetBroker({ raw, budget, readNode });
      const brokers = new Map([['cluster', broker]]);
      let stubDisposed = 0;
      const ctx = {
        agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'test-model' }) },
        llm: {},
        get: () => null,
        agents: { get: () => undefined, async create() { return { agent: {}, async dispose() {} }; }, async resume() { return { agent: {}, async dispose() {} }; } },
        subagents: {
          async startActivation(spec) {
            const d = Promise.withResolvers();
            const settleCancel = () => d.resolve({ stopReason: 'cancelled', text: '' });
            spec?.signal?.addEventListener?.('abort', settleCancel, { once: true });
            return { result: d.promise, async dispose() { stubDisposed += 1; settleCancel(); } };
          },
          async sendMessage() {},
        },
        sessionQuery: { async readSurface() { return { events: [] }; } },
      };
      const gitStub = {
        async ensureWorktree() {}, async branchOf() { return 'exp/n1'; },
        async commitWorktree() { return { head: 'h1', committed: true }; },
      };
      let runtimeRef;
      const hostAdmission = createHostAdmission({
        store: s, kernel: k, budget, brokersFor: async () => brokers,
        start: (pid, nid, opts) => runtimeRef.start(pid, nid, opts),
      });
      runtimeRef = createRuntime({ ctx, store: s, git: gitStub, kernel: k, hostAdmission, cluster: stubCluster, onTerminated: () => {} });
      const env = createDispatchEnvelope({
        projectId: 'p', executor: k.executor, projection: k.projection, brokers,
        launcher: { start: (pid, nid, opts) => runtimeRef.start(pid, nid, opts) },
      });
      try {
        const g = await broker.acquire({ requestId: 'stub-r1', projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000 });
        assert.equal(g.status, 'granted');
        const st = await env.submit(DISPATCHER, { kind: 'start', nodeId: 'n1', lease: g.lease, basis: g.basis, reason: 'stub-live' });
        assert.equal(st.ok, true);
        assert.equal(s.getNode('p', 'n1').status, 'running');
        // Flip cluster.enabled=false directly and tick immediately (long before 60s heartbeatMs!)
        stubEnabled = false;
        await runtimeRef.tick();
        for (let i = 0; i < 60 && s.getNode('p', 'n1').status === 'running'; i += 1) await new Promise((r) => setTimeout(r, 15));
        assert.equal(s.getNode('p', 'n1').status, 'failed', 'renewLeases must not early-return when cluster.enabled=false');
        assert.ok(stubDisposed >= 1, 'worker activation must be disposed on disabled-cluster tick');
        // Because the stub never confirmed external release before disabling, Host budget stays conservatively held.
        assert.equal(budget.snapshot('p').slotsUsed, 1);
      } finally { await runtimeRef.dispose(); k.dispose(); await s.close(); }
    }

    // 6) Normal no-reconfig positive control: prepare + run + finish completes cleanly.
    {
      const h = await buildHarness('normal-no-reconfig');
      try {
        const g = await h.broker.acquire({ requestId: 'ok-1', projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000 });
        assert.equal(g.status, 'granted');
        const st = await h.env.submit(DISPATCHER, { kind: 'start', nodeId: 'n1', lease: g.lease, basis: g.basis, reason: 'normal' });
        assert.equal(st.ok, true);
        assert.equal(st.startOutcome.status, 'started');
        assert.equal(h.activations.length, 1);
        h.activations[0].deferred.resolve({ stopReason: 'completed', structured: { summary: 'ok', success: true }, output: [{ type: 'text', text: 'ok' }] });
        for (let i = 0; i < 60 && h.budget.snapshot('p').slotsUsed !== 0; i += 1) await new Promise((r) => setTimeout(r, 15));
        assert.equal(h.s.getNode('p', 'n1').status, 'completed');
        assert.equal(h.budget.snapshot('p').slotsUsed, 0);
        assert.equal(h.activeA.size, 0);
      } finally { await h.close(); }
    }
  } finally {
    globalThis.fetch = origFetch;
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1al (Batch 3c-1-r9 #2): In-flight acquire response racing forced disable/switch.
// - Embedded local `both` coordinator MUST reject forced teardown (`cluster_busy`)
//   while an acquire is in flight, preventing lost confirmation & leaked Host slots.
// - Independent remote `client` mode preserves origin-pinned retry AND released-lease
//   tombstones so late responses never clobber confirmed releases.
// ---------------------------------------------------------------------------
test('T1al. Embedded both refuses forced stop during in-flight acquire while remote client preserves release tombstones and origin-pinned retry', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r9-t1al-'));
  const origFetch = globalThis.fetch;
  const pickFreePort = async () => {
    const probe = net.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    return port;
  };
  try {
    // 1) Real local loopback embedded `both` coordinator: pause AFTER coordinator returns /v1/acquire grant, BEFORE manager receives it.
    for (const postSettleAction of ['force-disable-then-settle', 'explicit-release-then-disable']) {
      const dir = path.join(root, `embedded-${postSettleAction}`);
      fs.mkdirSync(dir, { recursive: true });
      const port = await pickFreePort();
      const configPath = path.join(dir, 'cluster.json');
      fs.writeFileSync(configPath, JSON.stringify({
        enabled: true, role: 'both', instanceId: 'i-inflight', machineId: 'm1', userId: 'u1', token: 'tok-inf',
        devices: [{ id: 'g0', model: 'fake', memoryMiB: 1024 }],
        listen: { host: '127.0.0.1', port }, claimDir: dir, stateFile: path.join(dir, 'state.json'),
        heartbeatMs: 10_000, leaseTtlMs: 120_000,
      }));
      const acquireResponseHeld = Promise.withResolvers();
      const acquireResponseRelease = Promise.withResolvers();
      let holdNextAcquire = false;
      globalThis.fetch = async (...args) => {
        const url = new URL(typeof args[0] === 'string' ? args[0] : args[0].url);
        if (url.hostname !== '127.0.0.1') throw new Error('local loopback only');
        const response = await origFetch(...args);
        if (url.pathname === '/v1/acquire' && holdNextAcquire) {
          holdNextAcquire = false;
          acquireResponseHeld.resolve();
          await acquireResponseRelease.promise;
        }
        return response;
      };
      const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'domain.json')), makeKernelConfig(dir)));
      const k = createKernel({ store: s });
      await k.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30 },
      }), { actor: SYSTEM, mutations: [nodeCreate('n1', 'p', { needs: { gpu: 1 } })] });
      k.load('p');
      const readNode = (p, n) => s.getNode(p, n);
      const budget = createHostBudget({
        readNode, readProject: (p) => s.getProject(p), readNodes: (p) => s.listNodes(p),
        commitReservation: createHostBudgetWriter({ store: s, kernel: k }), clock: () => 1_000,
      });
      const admin = createClusterAdmin({ ctx: {}, store: s, configPath, logger: { info() {}, warn() {} } });
      try {
        await admin.boot();
        const raw = createClusterBroker({ cluster: admin.facade, clock: () => 1_000 });
        const broker = createBudgetBroker({ raw, budget, readNode, clock: () => 1_000 });
        const env = createDispatchEnvelope({
          projectId: 'p', executor: k.executor, projection: k.projection,
          brokers: new Map([['cluster', broker]]), launcher: { start() { throw new Error('must not launch'); } },
        });
        holdNextAcquire = true;
        const acquirePromise = broker.acquire({ requestId: 'r-inf', projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 120_000 });
        await acquireResponseHeld.promise;

        // While /v1/acquire response is still in flight on embedded `both`, BOTH force disable and releaseAllMine MUST refuse!
        await assert.rejects(
          () => admin.applyConfig({ enabled: false }, { force: true }),
          (e) => e?.code === 'cluster_busy',
        );
        const sweep = await admin.facade.releaseAllMine();
        assert.equal(sweep.ok, false);
        assert.equal(sweep.code, 'cluster_busy');
        assert.equal(admin.facade.enabled, true, 'embedded coordinator must remain alive while acquire is in flight');

        // Resume paused /v1/acquire response -> lease binds cleanly.
        acquireResponseRelease.resolve();
        const granted = await acquirePromise;
        assert.equal(granted.status, 'granted');
        assert.equal(budget.snapshot('p').slotsUsed, 1);

        if (postSettleAction === 'force-disable-then-settle') {
          // Now that acquire settled (node still planned/unstarted), force disable succeeds and releases the lease cleanly!
          const disabled = await admin.applyConfig({ enabled: false }, { force: true });
          assert.equal(disabled.config.enabled, false);
          assert.equal(await broker.verify(granted.lease, { projectId: 'p', nodeId: 'n1' }), false);
          const rel = await env.submit(DISPATCHER, { kind: 'release', broker: 'cluster', leaseId: granted.lease.leaseId, reason: 'post-force-disable' });
          assert.equal(rel.ok, true);
          assert.equal(budget.snapshot('p').slotsUsed, 0);
          assert.equal(s.getNode('p', 'n1').hostBudgetReservation, undefined);
        } else {
          // Explicit release reaches the still-alive embedded coordinator, settles cleanly, then regular disable succeeds!
          const rel = await env.submit(DISPATCHER, { kind: 'release', broker: 'cluster', leaseId: granted.lease.leaseId, reason: 'explicit' });
          assert.equal(rel.ok, true);
          assert.equal(budget.snapshot('p').slotsUsed, 0);
          assert.equal(s.getNode('p', 'n1').hostBudgetReservation, undefined);
          const disabled = await admin.applyConfig({ enabled: false });
          assert.equal(disabled.config.enabled, false);
        }
      } finally { await admin.stop(); k.dispose(); await s.close(); }
    }

    // 2) Independent remote `client` mode with in-flight acquire racing `applyConfig({ url: B }, { force: true })`:
    //    (a) granted BEFORE sweep -> releaseAllMine sweeps it, tombstone prevents late reply from setting releasedByOrigin=false.
    //    (b) granted AFTER sweep -> late reply routes explicit release back to pinned remote origin A and settles cleanly.
    for (const timing of ['granted-before-sweep', 'granted-after-sweep']) {
      const dir = path.join(root, `client-${timing}`);
      fs.mkdirSync(dir, { recursive: true });
      const configPath = path.join(dir, 'cluster.json');
      fs.writeFileSync(configPath, JSON.stringify({
        enabled: true, role: 'client', instanceId: 'c-inf', machineId: 'm1',
        devices: [{ id: 'g0' }], url: 'http://a.invalid', claimDir: dir,
      }));
      const activeA = new Map();
      const acquireEntered = Promise.withResolvers();
      const acquireGate = Promise.withResolvers();
      const releaseHosts = [];
      let seq = 0;
      globalThis.fetch = async (url, opts) => {
        const parsed = new URL(url);
        const isA = parsed.hostname === 'a.invalid';
        let data = {};
        if (parsed.pathname === '/v1/acquire') {
          if (timing === 'granted-before-sweep') {
            seq += 1;
            const lease = { leaseId: `a-inf-${seq}`, holderId: 'c-inf', machineId: 'm1', deviceIds: ['g0'] };
            activeA.set(lease.leaseId, lease);
            acquireEntered.resolve();
            await acquireGate.promise;
            data = { status: 'granted', lease };
          } else {
            acquireEntered.resolve();
            await acquireGate.promise;
            seq += 1;
            const lease = { leaseId: `a-late-${seq}`, holderId: 'c-inf', machineId: 'm1', deviceIds: ['g0'] };
            activeA.set(lease.leaseId, lease);
            data = { status: 'granted', lease };
          }
        } else if (parsed.pathname === '/v1/status') {
          data = { leases: isA ? [...activeA.values()] : [] };
        } else if (parsed.pathname === '/v1/release') {
          releaseHosts.push(parsed.hostname);
          const body = opts?.body ? JSON.parse(opts.body) : {};
          const had = isA ? activeA.delete(body.leaseId) : false;
          data = { status: 'released', already: !had };
        }
        return { ok: true, json: async () => ({ ok: true, data }) };
      };
      const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'domain.json')), makeKernelConfig(dir)));
      const k = createKernel({ store: s });
      await k.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30 },
      }), { actor: SYSTEM, mutations: [nodeCreate('n1', 'p', { needs: { gpu: 1 } })] });
      k.load('p');
      const readNode = (p, n) => s.getNode(p, n);
      const budget = createHostBudget({
        readNode, readProject: (p) => s.getProject(p), readNodes: (p) => s.listNodes(p),
        commitReservation: createHostBudgetWriter({ store: s, kernel: k }), clock: () => 1_000,
      });
      const admin = createClusterAdmin({ ctx: {}, store: s, configPath });
      try {
        await admin.boot();
        const raw = createClusterBroker({ cluster: admin.facade, clock: () => 1_000 });
        const broker = createBudgetBroker({ raw, budget, readNode, clock: () => 1_000 });
        const env = createDispatchEnvelope({
          projectId: 'p', executor: k.executor, projection: k.projection,
          brokers: new Map([['cluster', broker]]), launcher: { start() { throw new Error('must not launch'); } },
        });
        const acqPromise = broker.acquire({ requestId: `rc-${timing}`, projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000 });
        await acquireEntered.promise;
        await admin.applyConfig({ url: 'http://b.invalid' }, { force: true });
        acquireGate.resolve();
        const granted = await acqPromise;
        assert.equal(granted.status, 'granted');
        assert.equal(await broker.verify(granted.lease, { projectId: 'p', nodeId: 'n1' }), false);

        const rel = await env.submit(DISPATCHER, { kind: 'release', broker: 'cluster', leaseId: granted.lease.leaseId, reason: timing });
        assert.equal(rel.ok, true, `${timing}: client release must settle cleanly`);
        assert.equal(activeA.size, 0, `${timing}: remote coordinator A must have 0 leases`);
        assert.equal(budget.snapshot('p').slotsUsed, 0);
        assert.equal(s.getNode('p', 'n1').hostBudgetReservation, undefined);
        assert.ok(releaseHosts.every((h) => h === 'a.invalid'), `${timing}: release must never hit coordinator B`);
      } finally { await admin.stop(); k.dispose(); await s.close(); }
    }
  } finally {
    globalThis.fetch = origFetch;
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1am (Batch 3c-1-r9 #3): External HTTP `{ status: 'granted', lease: null }`
// MUST NOT synthesize `CLUSTER_NO_EXTERNAL_EFFECT` or clear `external-pending`.
// Only genuinely local short-circuits (disabled/reconfiguring before HTTP) may
// release unspent Host budget.
// ---------------------------------------------------------------------------
test('T1am. External HTTP grant with null or missing lease retains external-pending while normal grant and local disabled/reconfiguring short-circuits work cleanly', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r9-t1am-'));
  const origFetch = globalThis.fetch;
  try {
    // 1) Real `Response.json` external responses: `null-lease`, `missing-lease`, `queued`, and `normal-grant`.
    for (const mode of ['null-lease', 'missing-lease', 'queued', 'normal-grant']) {
      const dir = path.join(root, `ext-${mode}`);
      fs.mkdirSync(dir, { recursive: true });
      const configPath = path.join(dir, 'cluster.json');
      fs.writeFileSync(configPath, JSON.stringify({
        enabled: true, role: 'client', instanceId: 'c-null', machineId: 'm1',
        devices: [{ id: 'g0' }], url: 'http://a.invalid', claimDir: dir,
      }));
      let externalAcquireHits = 0;
      const externalLeases = new Map();
      globalThis.fetch = async (url, opts) => {
        const parsed = new URL(url);
        if (parsed.pathname === '/v1/acquire') {
          externalAcquireHits += 1;
          if (mode === 'null-lease') {
            externalLeases.set('ext-ghost-1', { leaseId: 'ext-ghost-1' });
            return Response.json({ ok: true, data: { status: 'granted', lease: null } });
          }
          if (mode === 'missing-lease') {
            externalLeases.set('ext-ghost-2', { leaseId: 'ext-ghost-2' });
            return Response.json({ ok: true, data: { status: 'granted' } });
          }
          if (mode === 'queued') {
            return Response.json({ ok: true, data: { status: 'queued', reason: 'capacity' } });
          }
          const lease = { leaseId: 'ext-real-1', holderId: 'c-null', machineId: 'm1', deviceIds: ['g0'] };
          externalLeases.set(lease.leaseId, lease);
          return Response.json({ ok: true, data: { status: 'granted', lease } });
        }
        if (parsed.pathname === '/v1/status') {
          return Response.json({ ok: true, data: { leases: [...externalLeases.values()] } });
        }
        if (parsed.pathname === '/v1/release') {
          const body = opts?.body ? JSON.parse(opts.body) : {};
          const had = externalLeases.delete(body.leaseId);
          return Response.json({ ok: true, data: { status: 'released', already: !had } });
        }
        return Response.json({ ok: true, data: {} });
      };
      const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'domain.json')), makeKernelConfig(dir)));
      const k = createKernel({ store: s });
      await k.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30 },
      }), { actor: SYSTEM, mutations: [nodeCreate('n1', 'p', { needs: { gpu: 1 } })] });
      k.load('p');
      const readNode = (p, n) => s.getNode(p, n);
      const budget = createHostBudget({
        readNode, readProject: (p) => s.getProject(p), readNodes: (p) => s.listNodes(p),
        commitReservation: createHostBudgetWriter({ store: s, kernel: k }), clock: () => 1_000,
      });
      const admin = createClusterAdmin({ ctx: {}, store: s, configPath });
      try {
        await admin.boot();
        const raw = createClusterBroker({ cluster: admin.facade, clock: () => 1_000 });
        const broker = createBudgetBroker({ raw, budget, readNode, clock: () => 1_000 });
        const res = await broker.acquire({ requestId: `m-${mode}`, projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000 });
        assert.equal(externalAcquireHits, 1, `${mode}: must have issued 1 real HTTP acquire`);
        if (mode === 'normal-grant') {
          assert.equal(res.status, 'granted');
          assert.equal(res.lease.leaseId, 'ext-real-1');
          assert.equal(s.getNode('p', 'n1').hostBudgetReservation.state, 'bound');
          assert.equal(budget.snapshot('p').slotsUsed, 1);
          assert.equal((await broker.release('ext-real-1')).released, true);
          assert.equal((await broker.finalizeRelease('ext-real-1')).released, true);
          assert.equal(budget.snapshot('p').slotsUsed, 0);
        } else {
          assert.equal(res.hostBudgetHeld, true, `${mode}: external HTTP response must retain hostBudgetHeld=true`);
          assert.notEqual(res.reason, 'cluster-disabled', `${mode}: must never misclassify HTTP response as local cluster-disabled`);
          assert.equal(s.getNode('p', 'n1').hostBudgetReservation?.state, 'external-pending', `${mode}: must retain external-pending reservation`);
          assert.equal(budget.snapshot('p').slotsUsed, 1, `${mode}: must retain Host slot`);
        }
      } finally { await admin.stop(); k.dispose(); await s.close(); }
    }

    // 2) Local disabled admin AND bare disabled manager AND mid-markExternal local disabled race:
    //    zero HTTP requests sent -> releases Host reservation cleanly without leaking external-pending!
    for (const localMode of ['disabled-preflight', 'disabled-mid-markExternal', 'reconfiguring-preflight']) {
      const dir = path.join(root, `local-${localMode}`);
      fs.mkdirSync(dir, { recursive: true });
      const configPath = path.join(dir, 'cluster.json');
      fs.writeFileSync(configPath, JSON.stringify({
        enabled: localMode !== 'disabled-preflight',
        role: 'client', instanceId: 'c-loc', machineId: 'm1',
        devices: [{ id: 'g0' }], url: 'http://a.invalid', claimDir: dir,
      }));
      let httpAcquireCalls = 0;
      const statusGate = Promise.withResolvers();
      const statusEntered = Promise.withResolvers();
      let holdStatus = false;
      globalThis.fetch = async (url) => {
        const parsed = new URL(url);
        if (parsed.pathname === '/v1/status' && holdStatus) {
          holdStatus = false;
          statusEntered.resolve();
          await statusGate.promise;
        }
        if (parsed.pathname === '/v1/acquire') {
          httpAcquireCalls += 1;
          throw new Error('must not issue HTTP acquire during local short-circuit');
        }
        return Response.json({ ok: true, data: { leases: [] } });
      };
      const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'domain.json')), makeKernelConfig(dir)));
      const k = createKernel({ store: s });
      await k.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30 },
      }), { actor: SYSTEM, mutations: [nodeCreate('n1', 'p', { needs: { gpu: 1 } })] });
      k.load('p');
      const readNode = (p, n) => s.getNode(p, n);
      const baseBudget = createHostBudget({
        readNode, readProject: (p) => s.getProject(p), readNodes: (p) => s.listNodes(p),
        commitReservation: createHostBudgetWriter({ store: s, kernel: k }), clock: () => 1_000,
      });
      const admin = createClusterAdmin({ ctx: {}, store: s, configPath });
      try {
        await admin.boot();
        if (localMode === 'disabled-preflight') {
          const raw = createClusterBroker({ cluster: admin.facade, clock: () => 1_000 });
          const broker = createBudgetBroker({ raw, budget: baseBudget, readNode, clock: () => 1_000 });
          const res = await broker.acquire({ requestId: 'ld-1', projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000 });
          assert.equal(res.status, 'denied');
          assert.equal(res.reason, 'cluster-disabled');
        } else if (localMode === 'disabled-mid-markExternal') {
          const markDone = Promise.withResolvers();
          const allowRaw = Promise.withResolvers();
          const budget = {
            ...baseBudget,
            async markExternal(tok) {
              const r = await baseBudget.markExternal(tok);
              markDone.resolve();
              await allowRaw.promise;
              return r;
            },
          };
          const raw = createClusterBroker({ cluster: admin.facade, clock: () => 1_000 });
          const broker = createBudgetBroker({ raw, budget, readNode, clock: () => 1_000 });
          const acqPromise = broker.acquire({ requestId: 'ld-2', projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000 });
          await markDone.promise;
          await admin.applyConfig({ enabled: false }, { force: true });
          allowRaw.resolve();
          const res = await acqPromise;
          assert.equal(res.status, 'denied');
          assert.equal(res.reason, 'cluster-disabled');
        } else {
          holdStatus = true;
          const reconfigP = admin.applyConfig({ enabled: false });
          await statusEntered.promise;
          const raw = createClusterBroker({ cluster: admin.facade, clock: () => 1_000 });
          const broker = createBudgetBroker({ raw, budget: baseBudget, readNode, clock: () => 1_000 });
          const res = await broker.acquire({ requestId: 'ld-3', projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000 });
          assert.equal(res.status, 'queued');
          assert.equal(res.reason, 'cluster-reconfiguring');
          statusGate.resolve();
          await reconfigP;
        }
        assert.equal(httpAcquireCalls, 0, `${localMode}: zero HTTP acquire requests must be sent`);
        assert.equal(baseBudget.snapshot('p').slotsUsed, 0, `${localMode}: must not leak Host slot`);
        assert.equal(s.getNode('p', 'n1').hostBudgetReservation, undefined, `${localMode}: must not leave external-pending`);
      } finally { await admin.stop(); k.dispose(); await s.close(); }
    }

    // 3) Bare disabled `createClusterManager` also stamps CLUSTER_NO_EXTERNAL_EFFECT locally before any HTTP call
    //    (preserving direct non-admin broker usage without allowing external JSON `lease: null` to forge it).
    {
      let bareHttpCalls = 0;
      globalThis.fetch = async () => { bareHttpCalls += 1; throw new Error('disabled manager must not fetch'); };
      const bareDisabled = createClusterManager({
        ctx: {},
        config: { enabled: false, role: 'both', listen: { host: '127.0.0.1', port: 0 }, clusterId: 'default' },
        logger: { info() {}, warn() {} },
      });
      const raw = createClusterBroker({ cluster: bareDisabled, clock: () => 1_000 });
      const rawAns = await raw.acquire({ requestId: 'bare-dis', projectId: 'p', nodeId: 'n1', amount: 1, walltimeMs: 60_000 });
      assert.equal(rawAns.status, 'denied');
      assert.equal(rawAns.reason, 'cluster-disabled');
      assert.equal(rawAns[CLUSTER_NO_EXTERNAL_EFFECT], true);
      assert.equal(bareHttpCalls, 0);
    }
  } finally {
    globalThis.fetch = origFetch;
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1an (Batch 3c-1-r9 #4): Idle misconfigured embedded `both` coordinator
// preserves config repair & disable when embedded state, in-flight acquires,
// tracked owners, and durable store ownership ALL prove zero occupancy, while
// failing closed when stateFile holds live leases, corrupt JSON, or durable
// store ownership exists (even when in-memory activeLeases is 0).
// ---------------------------------------------------------------------------
test('T1an. Idle misconfigured embedded both coordinator allows config repair and disable while failing closed on persisted leases, corrupt state, or durable store ownership', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r9-t1an-'));
  const origFetch = globalThis.fetch;
  const pickFreePort = async () => {
    const probe = net.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    return port;
  };
  try {
    globalThis.fetch = async (...args) => {
      const url = new URL(typeof args[0] === 'string' ? args[0] : args[0].url);
      if (url.hostname !== '127.0.0.1') throw new Error('local loopback only');
      return origFetch(...args);
    };

    // 1) Idle `both` booted with empty token -> HTTP /v1/status fails 401, activeLeases=0,
    //    local coordinator + store prove zero occupancy -> BOTH repair (set token) AND disable succeed!
    for (const action of ['repair-token', 'disable-regular', 'disable-force']) {
      const dir = path.join(root, `idle-${action}`);
      fs.mkdirSync(dir, { recursive: true });
      const port = await pickFreePort();
      const configPath = path.join(dir, 'cluster.json');
      fs.writeFileSync(configPath, JSON.stringify({
        enabled: true, role: 'both', instanceId: `i-rep-${action}`, machineId: 'm1', userId: 'u1', token: '',
        devices: [{ id: 'g0', model: 'fake', memoryMiB: 1024 }],
        listen: { host: '127.0.0.1', port }, claimDir: dir, stateFile: path.join(dir, 'state.json'),
        heartbeatMs: 10_000, leaseTtlMs: 120_000,
      }));
      const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'domain.json')), makeKernelConfig(dir)));
      const admin = createClusterAdmin({ ctx: {}, store: s, configPath, logger: { info() {}, warn() {} } });
      try {
        await admin.boot();
        assert.equal(admin.getConfigPayload().activeLeases, 0);
        assert.equal(admin.getConfigPayload().status.connected, false, 'empty token must fail initial HTTP self-auth');
        if (action === 'repair-token') {
          const repaired = await admin.applyConfig({ token: 'repaired-secret' });
          assert.equal(repaired.status.enabled, true);
          assert.equal(repaired.status.connected, true, 'repaired token must authenticate cleanly against embedded coordinator');
        } else {
          const disabled = await admin.applyConfig({ enabled: false }, { force: action === 'disable-force' });
          assert.equal(disabled.config.enabled, false);
          assert.equal(admin.facade.enabled, false);
        }
      } finally { await admin.stop(); await s.close(); }
    }

    // 2) Negative controls (must fail closed with 409 cluster_busy even when activeLeases === 0 in memory!):
    //    (a) stateFile already holds a live lease (e.g. external client or pre-restart lease)
    //    (b) stateFile is corrupt JSON (stateLoadedCleanly === false)
    //    (c) durable store node still holds a cluster hostBudgetReservation
    for (const badCase of ['persisted-lease', 'corrupt-state', 'durable-store-reservation']) {
      const dir = path.join(root, `failclosed-${badCase}`);
      fs.mkdirSync(dir, { recursive: true });
      const port = await pickFreePort();
      const stateFile = path.join(dir, 'state.json');
      const configPath = path.join(dir, 'cluster.json');
      if (badCase === 'persisted-lease') {
        fs.writeFileSync(stateFile, JSON.stringify({
          version: 1,
          clusterId: 'default',
          machines: {},
          leases: {
            'ext-lease-9': {
              leaseId: 'ext-lease-9', holderId: 'other-client', machineId: 'm1', deviceIds: ['g0'],
              expiresAt: Date.now() + 300_000,
            },
          },
          queue: [],
          usage: {},
        }));
      } else if (badCase === 'corrupt-state') {
        fs.writeFileSync(stateFile, '{corrupt json!!!');
      }
      fs.writeFileSync(configPath, JSON.stringify({
        enabled: true, role: 'both', instanceId: `i-bad-${badCase}`, machineId: 'm1', userId: 'u1', token: '',
        devices: [{ id: 'g0', model: 'fake', memoryMiB: 1024 }],
        listen: { host: '127.0.0.1', port }, claimDir: dir, stateFile,
        heartbeatMs: 10_000, leaseTtlMs: 120_000,
      }));
      const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'domain.json')), makeKernelConfig(dir)));
      const k = createKernel({ store: s });
      if (badCase === 'durable-store-reservation') {
        await k.executor.bootstrapProject('p', baseProject('p', {
          config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30 },
        }), {
          actor: SYSTEM,
          mutations: [nodeCreate('n1', 'p', {
            needs: { gpu: 1 },
            hostBudgetReservation: {
              reservationId: 'res-orphan-1', projectId: 'p', nodeId: 'n1', brokerId: 'cluster',
              state: 'external-pending', effectStarted: true, resources: { gpu: 1 },
            },
          })],
        });
      }
      const admin = createClusterAdmin({ ctx: {}, store: s, configPath, logger: { info() {}, warn() {} } });
      try {
        await admin.boot();
        if (badCase === 'persisted-lease') {
          assert.equal(admin.getConfigPayload().activeLeases, 1, 'persisted-lease: embedded coordinator must report persisted external lease');
        } else if (badCase === 'corrupt-state') {
          assert.equal(admin.getConfigPayload().activeLeases, 0, 'corrupt-state: in-memory activeLeases is 0 yet repair must still fail closed');
        }
        await assert.rejects(
          () => admin.applyConfig({ token: 'attempt-repair' }),
          (e) => e?.code === 'cluster_busy',
          `${badCase}: regular applyConfig must fail closed`,
        );
        await assert.rejects(
          () => admin.applyConfig({ enabled: false }, { force: true }),
          (e) => e?.code === 'cluster_busy',
          `${badCase}: forced disable must ALSO fail closed`,
        );
        assert.equal(admin.facade.enabled, true);
      } finally { await admin.stop(); k.dispose(); await s.close(); }
    }

    // 3) Idle embedded `both` that failed to bind its listen port (`server === null`, `everAttemptedAcquire === false`, empty store)
    //    can be repaired to a free port or disabled cleanly.
    {
      const dir = path.join(root, 'failed-bind-repair');
      fs.mkdirSync(dir, { recursive: true });
      const occupied = net.createServer((socket) => socket.destroy());
      await new Promise((resolve) => occupied.listen(0, '127.0.0.1', resolve));
      const busyPort = occupied.address().port;
      const freePort = await pickFreePort();
      const configPath = path.join(dir, 'cluster.json');
      fs.writeFileSync(configPath, JSON.stringify({
        enabled: true, role: 'both', instanceId: 'i-bind-fail', machineId: 'm1', userId: 'u1', token: 'tok-bind',
        devices: [{ id: 'g0', model: 'fake', memoryMiB: 1024 }],
        listen: { host: '127.0.0.1', port: busyPort }, claimDir: dir, stateFile: path.join(dir, 'state.json'),
        heartbeatMs: 10_000, leaseTtlMs: 120_000,
      }));
      const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'domain.json')), makeKernelConfig(dir)));
      const admin = createClusterAdmin({ ctx: {}, store: s, configPath, logger: { info() {}, warn() {} } });
      try {
        await admin.boot();
        assert.equal(admin.getConfigPayload().activeLeases, 0);
        const repaired = await admin.applyConfig({ listen: { host: '127.0.0.1', port: freePort } });
        assert.equal(repaired.status.enabled, true);
        assert.equal(repaired.status.connected, true);
      } finally {
        await admin.stop();
        await s.close();
        await new Promise((resolve) => occupied.close(resolve));
      }
    }
  } finally {
    globalThis.fetch = origFetch;
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1ao (Batch 3c-1-r10 #1): `activation.dispose()` throwing after settled
// `completed` or `failed` Host attempts MUST NOT leak `clusterLeaseHold` or
// leave stale entries in `active`/`deadlines`, MUST let cluster reconfig,
// `releaseAllMine`, `runtime.dispose()`, and node rescheduling succeed, while
// an unconfirmed cancel whose `dispose()` throws MUST retain durable physical
// occupancy and continue blocking reconfig/bulk release.
// ---------------------------------------------------------------------------
test('T1ao. activation.dispose() rejections on settled completed/failed attempts release local cluster holds and allow reschedule/reconfig while unconfirmed cancel retains occupancy', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r10-t1ao-'));
  const origFetch = globalThis.fetch;
  try {
    const buildDisposeHarness = async (label, { throwOnDispose = false } = {}) => {
      const dir = path.join(root, label);
      fs.mkdirSync(dir, { recursive: true });
      const configPath = path.join(dir, 'cluster.json');
      fs.writeFileSync(configPath, JSON.stringify({
        enabled: true, role: 'client', instanceId: `pr-disp-${label}`, machineId: 'm1',
        devices: [{ id: 'gpuFake' }], url: 'http://a.invalid', claimDir: dir, heartbeatMs: 60_000,
      }));
      const activeA = new Map();
      let seq = 0;
      globalThis.fetch = async (url, opts) => {
        const parsed = new URL(url);
        let data = {};
        if (parsed.pathname === '/v1/acquire') {
          seq += 1;
          const lease = { leaseId: `a-disp-${seq}`, holderId: `pr-disp-${label}`, machineId: 'm1', deviceIds: ['gpuFake'] };
          activeA.set(lease.leaseId, lease);
          data = { status: 'granted', lease };
        } else if (parsed.pathname === '/v1/status') {
          data = { leases: [...activeA.values()] };
        } else if (parsed.pathname === '/v1/release') {
          const body = opts?.body ? JSON.parse(opts.body) : {};
          const had = activeA.delete(body.leaseId);
          data = { status: 'released', already: !had };
        }
        return Response.json({ ok: true, data });
      };
      const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'domain.json')), makeKernelConfig(dir)));
      const k = createKernel({ store: s });
      await k.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30, routing: { autoRetry: false, autoUpgrade: false } },
      }), {
        actor: SYSTEM,
        mutations: [
          nodeCreate('n1', 'p', {
            kind: 'experiment',
            execution: { profile: 'dsh', driver: 'dsh' },
            git: { worktreePath: path.join(dir, 'wt-n1'), branch: 'exp/n1', baseCommit: 'base' },
            timeboxMs: 60_000, needs: { gpu: 1 }, currentAttempt: 0, sessionId: 's0',
          }),
        ],
      });
      k.load('p');
      const readNode = (p, n) => s.getNode(p, n);
      const budget = createHostBudget({
        readNode, readProject: (p) => s.getProject(p), readNodes: (p) => s.listNodes(p),
        commitReservation: createHostBudgetWriter({ store: s, kernel: k }),
      });
      const admin = createClusterAdmin({ ctx: {}, store: s, configPath });
      await admin.boot();
      const raw = createClusterBroker({ cluster: admin.facade });
      const broker = createBudgetBroker({ raw, budget, readNode });
      const brokers = new Map([['cluster', broker]]);
      const activations = [];
      let disposeRejects = throwOnDispose;
      const ctx = {
        agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'test-model' }) },
        llm: {},
        get: () => null,
        agents: { get: () => undefined, async create() { return { agent: {}, async dispose() {} }; }, async resume() { return { agent: {}, async dispose() {} }; } },
        subagents: {
          async startActivation(spec) {
            const d = Promise.withResolvers();
            const act = {
              result: d.promise,
              async dispose() {
                if (disposeRejects) throw new Error('simulated activation.dispose transport failure');
                d.resolve({ stopReason: 'cancelled', text: '' });
              },
            };
            activations.push({ spec, deferred: d, activation: act });
            return act;
          },
          async sendMessage() {},
        },
        sessionQuery: { async readSurface() { return { events: [] }; } },
      };
      const gitStub = {
        async ensureWorktree() {},
        async branchOf() { return 'exp/n1'; },
        async commitWorktree() { return { head: 'h1', committed: true }; },
      };
      let runtimeRef;
      const hostAdmission = createHostAdmission({ cluster: admin.facade,
        store: s, kernel: k, budget, brokersFor: async () => brokers,
        start: (pid, nid, opts) => runtimeRef.start(pid, nid, opts),
      });
      runtimeRef = createRuntime({ ctx, store: s, git: gitStub, kernel: k, hostAdmission, cluster: admin.facade, onTerminated: () => {} });
      const env = createDispatchEnvelope({
        projectId: 'p', executor: k.executor, projection: k.projection, brokers,
        launcher: { start: (pid, nid, opts) => runtimeRef.start(pid, nid, opts) },
      });
      return {
        s, k, budget, admin, broker, env, runtime: runtimeRef, activeA, activations,
        setDisposeRejects: (v) => { disposeRejects = v; },
        async close() { await runtimeRef.dispose(); await admin.stop(); k.dispose(); await s.close(); },
      };
    };

    // 1) Settled completed/failed attempts where `activation.dispose()` throws + normal dispose control:
    for (const mode of ['completed-dispose-throws', 'failed-dispose-throws', 'completed-dispose-ok']) {
      const h = await buildDisposeHarness(mode, { throwOnDispose: mode !== 'completed-dispose-ok' });
      try {
        const g1 = await h.broker.acquire({ requestId: `${mode}-1`, projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000 });
        assert.equal(g1.status, 'granted');
        const st1 = await h.env.submit(DISPATCHER, { kind: 'start', nodeId: 'n1', lease: g1.lease, basis: g1.basis, reason: mode });
        assert.equal(st1.ok, true);
        assert.equal(st1.startOutcome.status, 'started');
        assert.equal(h.activations.length, 1);

        if (mode.startsWith('completed')) {
          h.activations[0].deferred.resolve({ stopReason: 'completed', structured: { summary: 'ok', success: true }, output: [{ type: 'text', text: 'ok' }] });
        } else {
          h.activations[0].deferred.resolve({ stopReason: 'error', output: [] });
        }
        const expectedStatus = mode.startsWith('completed') ? 'completed' : 'failed';
        for (let i = 0; i < 80 && (h.s.getNode('p', 'n1').status !== expectedStatus || h.budget.snapshot('p').slotsUsed !== 0); i += 1) {
          await new Promise((r) => setTimeout(r, 15));
        }
        // Allow post-terminal `finally` cleanup to finish running.
        await new Promise((r) => setTimeout(r, 40));

        assert.equal(h.s.getNode('p', 'n1').status, expectedStatus);
        assert.equal(h.activeA.size, 0, `${mode}: coordinator lease must be 0`);
        assert.equal(h.budget.snapshot('p').slotsUsed, 0, `${mode}: Host slotsUsed must be 0`);
        assert.equal(h.admin.getConfigPayload().activeLeases, 0, `${mode}: activeLeases must be 0`);

        // Bulk release sweep MUST succeed (not stuck in cluster_busy)!
        const sweep = await h.admin.facade.releaseAllMine();
        assert.equal(sweep.ok, true, `${mode}: releaseAllMine must not stay stuck in cluster_busy`);

        // Rescheduling/retrying the exact same node MUST succeed without HOST_ALREADY_ACTIVE!
        h.setDisposeRejects(false);
        const retryRes = await h.runtime.retry('p', 'n1');
        assert.equal(retryRes.startOutcome?.status, 'started', `${mode}: retry/reschedule must start attempt 2 cleanly`);
        assert.equal(h.activations.length, 2);
        h.activations[1].deferred.resolve({ stopReason: 'completed', structured: { summary: 'ok2', success: true }, output: [{ type: 'text', text: 'ok2' }] });
        for (let i = 0; i < 80 && h.budget.snapshot('p').slotsUsed !== 0; i += 1) await new Promise((r) => setTimeout(r, 15));
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(h.s.getNode('p', 'n1').status, 'completed');
        assert.equal(h.s.getNode('p', 'n1').currentAttempt, 2);

        // Cluster reconfiguration AND runtime.dispose() MUST both succeed cleanly!
        const disabled = await h.admin.applyConfig({ enabled: false });
        assert.equal(disabled.config.enabled, false);
        await h.runtime.dispose();
      } finally {
        h.setDisposeRejects(false);
        await h.close();
      }
    }

    // 2) Negative control: cancelling a RUNNING attempt when `activation.dispose()` throws BEFORE terminal cleanup
    //    MUST preserve durable running status, physical lease, and Host reservation (still blocking reconfig/sweep)!
    {
      const h = await buildDisposeHarness('cancel-dispose-throws', { throwOnDispose: true });
      try {
        const g = await h.broker.acquire({ requestId: 'cancel-throw', projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000 });
        assert.equal(g.status, 'granted');
        const st = await h.env.submit(DISPATCHER, { kind: 'start', nodeId: 'n1', lease: g.lease, basis: g.basis, reason: 'cancel-throw' });
        assert.equal(st.ok, true);
        assert.equal(h.s.getNode('p', 'n1').status, 'running');

        const cancelRes = await h.runtime.cancel('p', 'n1');
        assert.equal(cancelRes.startOutcome?.status, 'held');
        assert.equal(h.s.getNode('p', 'n1').status, 'running', 'unconfirmed dispose must NOT clear durable running state');
        assert.equal(h.activeA.size, 1, 'unconfirmed dispose must NOT release physical lease');
        assert.equal(h.budget.snapshot('p').slotsUsed, 1, 'unconfirmed dispose must retain Host quota');
        await assert.rejects(() => h.admin.applyConfig({ enabled: false }, { force: true }), (e) => e?.code === 'cluster_busy');
        const sweep = await h.admin.facade.releaseAllMine();
        assert.equal(sweep.ok, false);
        assert.equal(sweep.code, 'cluster_busy');
      } finally {
        h.setDisposeRejects(false);
        await h.close();
      }
    }
  } finally {
    globalThis.fetch = origFetch;
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1ap (Batch 3c-1-r10 #2): Embedded idle proof distinguishes "never listened"
// from "state genuinely read & empty" and rejects malformed state shapes
// (top-level array, `leases: false`, `queue: {}`, `machines: []`) and occupied
// or corrupt state files even under port conflicts, keeping state files intact.
// ---------------------------------------------------------------------------
test('T1ap. Embedded idle proof rejects occupied/corrupt/malformed state files under both port conflict and normal boot without overwriting them, while allowing ENOENT/empty port repair', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r10-t1ap-'));
  const origFetch = globalThis.fetch;
  const pickFreePort = async () => {
    const probe = net.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    return port;
  };
  try {
    globalThis.fetch = async (...args) => {
      const url = new URL(typeof args[0] === 'string' ? args[0] : args[0].url);
      if (url.hostname !== '127.0.0.1') throw new Error('local loopback only');
      return origFetch(...args);
    };

    const occupied = net.createServer((socket) => socket.destroy());
    await new Promise((resolve) => occupied.listen(0, '127.0.0.1', resolve));
    const busyPort = occupied.address().port;
    try {
      // 1) Port-conflict positive controls: ENOENT & valid-empty state allow port repair & disable.
      for (const emptyKind of ['enoent', 'valid-empty']) {
        const dir = path.join(root, `port-ok-${emptyKind}`);
        fs.mkdirSync(dir, { recursive: true });
        const stateFile = path.join(dir, 'state.json');
        const configPath = path.join(dir, 'cluster.json');
        if (emptyKind === 'valid-empty') {
          fs.writeFileSync(stateFile, JSON.stringify({ version: 1, clusterId: 'default', machines: {}, leases: {}, queue: [], usage: {} }));
        }
        const freePort = await pickFreePort();
        fs.writeFileSync(configPath, JSON.stringify({
          enabled: true, role: 'both', instanceId: `i-ok-${emptyKind}`, machineId: 'm1', userId: 'u1', token: 'tok-ok',
          devices: [{ id: 'g0', model: 'fake', memoryMiB: 1024 }],
          listen: { host: '127.0.0.1', port: busyPort }, claimDir: dir, stateFile,
          heartbeatMs: 10_000, leaseTtlMs: 120_000,
        }));
        const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'domain.json')), makeKernelConfig(dir)));
        const admin = createClusterAdmin({ ctx: {}, store: s, configPath, logger: { info() {}, warn() {} } });
        try {
          await admin.boot();
          const repaired = await admin.applyConfig({ listen: { host: '127.0.0.1', port: freePort } });
          assert.equal(repaired.status.enabled, true, `${emptyKind}: port repair must succeed`);
          assert.equal(repaired.status.connected, true);
          const disabled = await admin.applyConfig({ enabled: false });
          assert.equal(disabled.config.enabled, false);
        } finally { await admin.stop(); await s.close(); }
      }

      // 2) Negative controls across occupied port AND free port (both empty token and valid token):
      //    persisted lease, corrupt JSON, top-level array, leases:false, queue:{}, machines:[]
      //    MUST ALL fail closed (`cluster_busy`) and leave stateFile byte-for-byte intact!
      const badPayloads = [
        ['persisted-lease', JSON.stringify({ version: 1, clusterId: 'default', machines: {}, leases: { 'ext-1': { leaseId: 'ext-1', holderId: 'other', machineId: 'm1', deviceIds: ['g0'], expiresAt: Date.now() + 300_000 } }, queue: [], usage: {} })],
        ['corrupt-json', '{corrupt json!'],
        ['top-array', '[{"leaseId":"x"}]'],
        ['leases-false', JSON.stringify({ version: 1, clusterId: 'default', machines: {}, leases: false, queue: [], usage: {} })],
        ['queue-object', JSON.stringify({ version: 1, clusterId: 'default', machines: {}, leases: {}, queue: { q1: { requestId: 'q1' } }, usage: {} })],
        ['machines-array', JSON.stringify({ version: 1, clusterId: 'default', machines: [], leases: {}, queue: [], usage: {} })],
      ];
      for (const bindMode of ['port-occupied', 'port-free-empty-token', 'port-free-valid-token']) {
        for (const [kind, payload] of badPayloads) {
          const dir = path.join(root, `bad-${bindMode}-${kind}`);
          fs.mkdirSync(dir, { recursive: true });
          const stateFile = path.join(dir, 'state.json');
          const configPath = path.join(dir, 'cluster.json');
          fs.writeFileSync(stateFile, payload, 'utf8');
          const listenPort = bindMode === 'port-occupied' ? busyPort : await pickFreePort();
          const freeRepairPort = await pickFreePort();
          fs.writeFileSync(configPath, JSON.stringify({
            enabled: true, role: 'both', instanceId: `i-bad-${bindMode}-${kind}`, machineId: 'm1', userId: 'u1',
            token: bindMode === 'port-free-valid-token' ? 'tok-valid' : '',
            devices: [{ id: 'g0', model: 'fake', memoryMiB: 1024 }],
            listen: { host: '127.0.0.1', port: listenPort }, claimDir: dir, stateFile,
            heartbeatMs: 10_000, leaseTtlMs: 120_000,
          }));
          const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'domain.json')), makeKernelConfig(dir)));
          const admin = createClusterAdmin({ ctx: {}, store: s, configPath, logger: { info() {}, warn() {} } });
          try {
            await admin.boot();
            const afterBoot = fs.readFileSync(stateFile, 'utf8');
            if (bindMode === 'port-free-valid-token' && kind === 'persisted-lease') {
              assert.equal(JSON.parse(afterBoot).leases?.['ext-1']?.leaseId, 'ext-1', 'valid-token boot must preserve persisted ext-1 lease');
            } else {
              assert.equal(afterBoot, payload, `${bindMode}/${kind}: boot must leave state file byte-for-byte unchanged`);
            }
            await assert.rejects(
              () => admin.applyConfig({ enabled: false }),
              (e) => e?.code === 'cluster_busy',
              `${bindMode}/${kind}: regular disable must fail closed`,
            );
            await assert.rejects(
              () => admin.applyConfig({ enabled: false }, { force: true }),
              (e) => e?.code === 'cluster_busy',
              `${bindMode}/${kind}: forced disable must fail closed`,
            );
            await assert.rejects(
              () => admin.applyConfig({ token: 'fixed-tok', listen: { host: '127.0.0.1', port: freeRepairPort } }),
              (e) => e?.code === 'cluster_busy',
              `${bindMode}/${kind}: repair must fail closed`,
            );
            assert.equal(admin.facade.enabled, true);
            assert.equal(fs.readFileSync(stateFile, 'utf8'), afterBoot, `${bindMode}/${kind}: rejected applyConfig must leave state file untouched`);
          } finally { await admin.stop(); await s.close(); }
        }
      }
    } finally {
      await new Promise((resolve) => occupied.close(resolve));
    }
  } finally {
    globalThis.fetch = origFetch;
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1aq (Batch 3c-1-r10 #3): Embedded coordinator multi-client occupancy guard:
// - Real loopback `both` + independent `client` holding a lease: `activeLeases`
//   counts external occupancy, regular AND forced `applyConfig({ enabled: false })`
//   reject with `cluster_busy`, external client's lease is NEVER released and
//   continues renewing, and disable succeeds cleanly once external client releases.
// - Queued-only external request (`state.queue` non-empty, 0 granted leases)
//   also blocks embedded shutdown.
// - Mid-sweep TOCTOU race: shutdown drain rejects concurrent `/v1/acquire`
//   from external client with 503 (`coordinator-draining`) so no lease can be
//   granted between final check and server close; aborted reconfig cancels drain.
// ---------------------------------------------------------------------------
test('T1aq. Embedded coordinator protects external client leases and queue across regular/forced reconfig and blocks mid-shutdown acquires via drain', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r10-t1aq-'));
  const origFetch = globalThis.fetch;
  const pickFreePort = async () => {
    const probe = net.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    return port;
  };
  try {
    // 1) Real loopback two-instance test: `both` coordinator + independent `client` with active lease, then release -> disable.
    {
      const dir = path.join(root, 'two-instances');
      fs.mkdirSync(dir, { recursive: true });
      const port = await pickFreePort();
      const coordCfgPath = path.join(dir, 'coord-cluster.json');
      const clientCfgPath = path.join(dir, 'client-cluster.json');
      fs.writeFileSync(coordCfgPath, JSON.stringify({
        enabled: true, role: 'both', instanceId: 'inst-coord', machineId: 'm-coord', userId: 'u1', token: 'tok-mc',
        devices: [{ id: 'g0', model: 'fake', memoryMiB: 1024 }],
        listen: { host: '127.0.0.1', port }, claimDir: path.join(dir, 'claims-coord'), stateFile: path.join(dir, 'state.json'),
        heartbeatMs: 10_000, leaseTtlMs: 120_000,
      }));
      fs.writeFileSync(clientCfgPath, JSON.stringify({
        enabled: true, role: 'client', instanceId: 'inst-client', machineId: 'm-client', userId: 'u2', token: 'tok-mc',
        devices: [{ id: 'g0', model: 'fake', memoryMiB: 1024 }],
        url: `http://127.0.0.1:${port}`, claimDir: path.join(dir, 'claims-client'),
        heartbeatMs: 10_000, leaseTtlMs: 120_000,
      }));
      globalThis.fetch = async (...args) => {
        const url = new URL(typeof args[0] === 'string' ? args[0] : args[0].url);
        if (url.hostname !== '127.0.0.1') throw new Error('local loopback only');
        return origFetch(...args);
      };
      const sCoord = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'coord-domain.json')), makeKernelConfig(path.join(dir, 'coord-k'))));
      const sClient = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'client-domain.json')), makeKernelConfig(path.join(dir, 'client-k'))));
      const coordAdmin = createClusterAdmin({ ctx: {}, store: sCoord, configPath: coordCfgPath, logger: { info() {}, warn() {} } });
      const clientAdmin = createClusterAdmin({ ctx: {}, store: sClient, configPath: clientCfgPath, logger: { info() {}, warn() {} } });
      try {
        await coordAdmin.boot();
        await clientAdmin.boot();

        const acq = await clientAdmin.facade.acquire({
          requestId: 'mc-req-1', projectId: 'p2', nodeId: 'n2', amount: 1, machines: 1, placement: 'local', ttlMs: 120_000,
        });
        assert.equal(acq.status, 'granted');
        assert.ok(acq.lease?.leaseId);

        // Embedded coordinator MUST report activeLeases=1 and refuse BOTH regular & forced disable without touching client's lease!
        assert.equal(coordAdmin.getConfigPayload().activeLeases, 1);
        await assert.rejects(() => coordAdmin.applyConfig({ enabled: false }), (e) => e?.code === 'cluster_busy');
        await assert.rejects(() => coordAdmin.applyConfig({ enabled: false }, { force: true }), (e) => e?.code === 'cluster_busy');
        assert.equal(coordAdmin.facade.enabled, true);

        // Client's lease MUST still be live and renewable on the still-running embedded coordinator!
        const renewed = await clientAdmin.facade.renew(acq.lease.leaseId, 120_000);
        assert.equal(renewed.status, 'renewed');

        // Once external client releases its lease, coordinator activeLeases drops to 0 and disable succeeds!
        const rel = await clientAdmin.facade.release(acq.lease.leaseId);
        assert.equal(rel.status, 'released');
        assert.equal(coordAdmin.getConfigPayload().activeLeases, 0);
        const disabled = await coordAdmin.applyConfig({ enabled: false });
        assert.equal(disabled.config.enabled, false);
        assert.equal(coordAdmin.facade.enabled, false);
      } finally {
        await clientAdmin.stop();
        await coordAdmin.stop();
        await sClient.close();
        await sCoord.close();
      }
    }

    // 2) Queued-only occupancy (`state.queue` non-empty, 0 granted leases) MUST also block embedded shutdown!
    {
      const dir = path.join(root, 'queued-only');
      fs.mkdirSync(dir, { recursive: true });
      const port = await pickFreePort();
      const coordCfgPath = path.join(dir, 'coord-cluster.json');
      const clientCfgPath = path.join(dir, 'client-cluster.json');
      fs.writeFileSync(coordCfgPath, JSON.stringify({
        enabled: true, role: 'both', instanceId: 'inst-q-coord', machineId: 'm-coord', userId: 'u1', token: 'tok-q',
        devices: [{ id: 'g0', model: 'fake', memoryMiB: 1024 }],
        listen: { host: '127.0.0.1', port }, claimDir: path.join(dir, 'claims-coord'), stateFile: path.join(dir, 'state.json'),
        heartbeatMs: 10_000, leaseTtlMs: 120_000,
      }));
      fs.writeFileSync(clientCfgPath, JSON.stringify({
        enabled: true, role: 'client', instanceId: 'inst-q-client', machineId: 'm-client', userId: 'u2', token: 'tok-q',
        devices: [{ id: 'g0', model: 'fake', memoryMiB: 1024 }],
        url: `http://127.0.0.1:${port}`, claimDir: path.join(dir, 'claims-client'),
        heartbeatMs: 10_000, leaseTtlMs: 120_000,
      }));
      globalThis.fetch = async (...args) => {
        const url = new URL(typeof args[0] === 'string' ? args[0] : args[0].url);
        if (url.hostname !== '127.0.0.1') throw new Error('local loopback only');
        return origFetch(...args);
      };
      const sCoord = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'coord-domain.json')), makeKernelConfig(path.join(dir, 'coord-k'))));
      const sClient = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'client-domain.json')), makeKernelConfig(path.join(dir, 'client-k'))));
      const coordAdmin = createClusterAdmin({ ctx: {}, store: sCoord, configPath: coordCfgPath, logger: { info() {}, warn() {} } });
      const clientAdmin = createClusterAdmin({ ctx: {}, store: sClient, configPath: clientCfgPath, logger: { info() {}, warn() {} } });
      try {
        await coordAdmin.boot();
        await clientAdmin.boot();
        // Ask for 2 GPUs when machine only has 1 -> queued with 0 granted leases.
        const queued = await clientAdmin.facade.acquire({
          requestId: 'mc-q-1', projectId: 'p2', nodeId: 'n2', amount: 2, machines: 1, placement: 'local', ttlMs: 120_000,
        });
        assert.equal(queued.status, 'queued');
        const st = await coordAdmin.facade.refreshStatus();
        assert.equal(st.leases.length, 0);
        assert.equal(st.queue.length, 1);
        assert.equal(coordAdmin.getConfigPayload().activeLeases, 1);

        await assert.rejects(() => coordAdmin.applyConfig({ enabled: false }), (e) => e?.code === 'cluster_busy');
        await assert.rejects(() => coordAdmin.applyConfig({ enabled: false }, { force: true }), (e) => e?.code === 'cluster_busy');
        assert.equal(coordAdmin.facade.enabled, true);
        const stAfter = await coordAdmin.facade.refreshStatus();
        assert.equal(stAfter.queue.length, 1, 'queued external request must remain intact');
      } finally {
        await clientAdmin.stop();
        await coordAdmin.stop();
        await sClient.close();
        await sCoord.close();
      }
    }

    // 3) Mid-sweep TOCTOU race: shutdown drain rejects concurrent external `/v1/acquire` with 503
    //    between `applyConfig` sweep and `old.stop()`, preventing post-check lease grants.
    {
      const dir = path.join(root, 'shutdown-drain-toctou');
      fs.mkdirSync(dir, { recursive: true });
      const port = await pickFreePort();
      const coordCfgPath = path.join(dir, 'coord-cluster.json');
      const clientCfgPath = path.join(dir, 'client-cluster.json');
      fs.writeFileSync(coordCfgPath, JSON.stringify({
        enabled: true, role: 'both', instanceId: 'inst-dr-coord', machineId: 'm-coord', userId: 'u1', token: 'tok-dr',
        devices: [{ id: 'g0', model: 'fake', memoryMiB: 1024 }],
        listen: { host: '127.0.0.1', port }, claimDir: path.join(dir, 'claims-coord'), stateFile: path.join(dir, 'state.json'),
        heartbeatMs: 10_000, leaseTtlMs: 120_000,
      }));
      fs.writeFileSync(clientCfgPath, JSON.stringify({
        enabled: true, role: 'client', instanceId: 'inst-dr-client', machineId: 'm-client', userId: 'u2', token: 'tok-dr',
        devices: [{ id: 'g0', model: 'fake', memoryMiB: 1024 }],
        url: `http://127.0.0.1:${port}`, claimDir: path.join(dir, 'claims-client'),
        heartbeatMs: 10_000, leaseTtlMs: 120_000,
      }));
      let holdNextStatus = false;
      const statusPaused = Promise.withResolvers();
      const statusResume = Promise.withResolvers();
      globalThis.fetch = async (...args) => {
        const url = new URL(typeof args[0] === 'string' ? args[0] : args[0].url);
        if (url.hostname !== '127.0.0.1') throw new Error('local loopback only');
        if (url.pathname === '/v1/status' && holdNextStatus) {
          holdNextStatus = false;
          statusPaused.resolve();
          await statusResume.promise;
        }
        return origFetch(...args);
      };
      const sCoord = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'coord-domain.json')), makeKernelConfig(path.join(dir, 'coord-k'))));
      const sClient = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'client-domain.json')), makeKernelConfig(path.join(dir, 'client-k'))));
      const coordAdmin = createClusterAdmin({ ctx: {}, store: sCoord, configPath: coordCfgPath, logger: { info() {}, warn() {} } });
      const clientAdmin = createClusterAdmin({ ctx: {}, store: sClient, configPath: clientCfgPath, logger: { info() {}, warn() {} } });
      try {
        await coordAdmin.boot();
        await clientAdmin.boot();

        // Pause `coordAdmin.applyConfig` mid-sweep (after beginEmbeddedShutdownDrain, before old.stop()).
        holdNextStatus = true;
        const disablePromise = coordAdmin.applyConfig({ enabled: false });
        await statusPaused.promise;

        // Concurrent external `/v1/acquire` MUST be rejected with 503 coordinator-draining (never granted!).
        await assert.rejects(
          () => clientAdmin.facade.acquire({
            requestId: 'mc-race-1', projectId: 'p2', nodeId: 'n2', amount: 1, machines: 1, placement: 'local', ttlMs: 120_000,
          }),
          /coordinator-draining|503/,
        );

        statusResume.resolve();
        const disabled = await disablePromise;
        assert.equal(disabled.config.enabled, false);
        assert.equal(coordAdmin.facade.enabled, false);
      } finally {
        statusResume.resolve();
        await clientAdmin.stop();
        await coordAdmin.stop();
        await sClient.close();
        await sCoord.close();
      }
    }

    // 4) Aborted embedded reconfig MUST cancel shutdown drain so subsequent external acquires succeed normally!
    {
      const dir = path.join(root, 'drain-cancel-on-abort');
      fs.mkdirSync(dir, { recursive: true });
      const port = await pickFreePort();
      const coordCfgPath = path.join(dir, 'coord-cluster.json');
      const clientCfgPath = path.join(dir, 'client-cluster.json');
      fs.writeFileSync(coordCfgPath, JSON.stringify({
        enabled: true, role: 'both', instanceId: 'inst-dc-coord', machineId: 'm-coord', userId: 'u1', token: 'tok-dc',
        devices: [{ id: 'g0', model: 'fake', memoryMiB: 1024 }],
        listen: { host: '127.0.0.1', port }, claimDir: path.join(dir, 'claims-coord'), stateFile: path.join(dir, 'state.json'),
        heartbeatMs: 10_000, leaseTtlMs: 120_000,
      }));
      fs.writeFileSync(clientCfgPath, JSON.stringify({
        enabled: true, role: 'client', instanceId: 'inst-dc-client', machineId: 'm-client', userId: 'u2', token: 'tok-dc',
        devices: [{ id: 'g0', model: 'fake', memoryMiB: 1024 }],
        url: `http://127.0.0.1:${port}`, claimDir: path.join(dir, 'claims-client'),
        heartbeatMs: 10_000, leaseTtlMs: 120_000,
      }));
      let failRelease = false;
      globalThis.fetch = async (...args) => {
        const url = new URL(typeof args[0] === 'string' ? args[0] : args[0].url);
        if (url.hostname !== '127.0.0.1') throw new Error('local loopback only');
        if (url.pathname === '/v1/release' && failRelease) throw new Error('transient release fault');
        return origFetch(...args);
      };
      const sCoord = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'coord-domain.json')), makeKernelConfig(path.join(dir, 'coord-k'))));
      const sClient = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'client-domain.json')), makeKernelConfig(path.join(dir, 'client-k'))));
      const coordAdmin = createClusterAdmin({ ctx: {}, store: sCoord, configPath: coordCfgPath, logger: { info() {}, warn() {} } });
      const clientAdmin = createClusterAdmin({ ctx: {}, store: sClient, configPath: clientCfgPath, logger: { info() {}, warn() {} } });
      try {
        await coordAdmin.boot();
        await clientAdmin.boot();
        const selfLease = await coordAdmin.facade.acquire({
          requestId: 'dc-self', projectId: 'p1', nodeId: 'n1', amount: 1, machines: 1, placement: 'local', ttlMs: 120_000,
        });
        assert.equal(selfLease.status, 'granted');
        failRelease = true;
        await assert.rejects(() => coordAdmin.applyConfig({ enabled: false }, { force: true }), (e) => e?.code === 'cluster_busy');
        failRelease = false;
        // Release self lease, then verify external client can acquire again (draining was properly cancelled!).
        assert.equal((await coordAdmin.facade.release(selfLease.lease.leaseId)).status, 'released');
        const extGrant = await clientAdmin.facade.acquire({
          requestId: 'dc-ext', projectId: 'p2', nodeId: 'n2', amount: 1, machines: 1, placement: 'local', ttlMs: 120_000,
        });
        assert.equal(extGrant.status, 'granted', 'drain must be cancelled after aborted reconfig so external clients can acquire');
        assert.equal((await clientAdmin.facade.release(extGrant.lease.leaseId)).status, 'released');
      } finally {
        await clientAdmin.stop();
        await coordAdmin.stop();
        await sClient.close();
        await sCoord.close();
      }
    }
  } finally {
    globalThis.fetch = origFetch;
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1ar (Batch 3c-1-r11 #1 — P0): A failed-bind / non-serving / unlocked
// coordinator MUST NEVER reap, dispatch, or persist its stale snapshot over
// another live coordinator's state file during read queries (`getConfigPayload`)
// or reconfiguration, while truly empty unlocked port-conflict repair works.
// ---------------------------------------------------------------------------
test('T1ar. Failed-bind embedded coordinator never overwrites another live coordinator state on read queries or reconfig while unlocked empty port repair stays allowed', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r11-t1ar-'));
  const origFetch = globalThis.fetch;
  const pickFreePort = async () => {
    const probe = net.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    return port;
  };
  try {
    globalThis.fetch = async (...args) => {
      const url = new URL(typeof args[0] === 'string' ? args[0] : args[0].url);
      if (url.hostname !== '127.0.0.1') throw new Error('local loopback only');
      return origFetch(...args);
    };
    const occupied = net.createServer((socket) => socket.destroy());
    await new Promise((resolve) => occupied.listen(0, '127.0.0.1', resolve));
    const busyPort = occupied.address().port;
    try {
      const dir = path.join(root, 'dual-instance');
      fs.mkdirSync(dir, { recursive: true });
      const stateFile = path.join(dir, 'shared-state.json');
      // Seed stateFile with an already-EXPIRED lease so stale reapExpired would wipe disk if invoked!
      fs.writeFileSync(stateFile, JSON.stringify({
        version: 1,
        clusterId: 'default',
        machines: {},
        leases: {
          'expired-old': {
            leaseId: 'expired-old', holderId: 'dead-holder', machineId: 'm-old', deviceIds: ['g0'],
            grantedAt: Date.now() - 120_000, expiresAt: Date.now() - 60_000,
          },
        },
        queue: [],
        usage: {},
      }));

      const portB = await pickFreePort();
      const portRepair = await pickFreePort();
      const cfgA = path.join(dir, 'a-cluster.json');
      const cfgB = path.join(dir, 'b-cluster.json');
      fs.writeFileSync(cfgA, JSON.stringify({
        enabled: true, role: 'both', instanceId: 'inst-a', machineId: 'm-a', userId: 'u1', token: 'tok-ab',
        devices: [{ id: 'g0', model: 'fake', memoryMiB: 1024 }],
        listen: { host: '127.0.0.1', port: busyPort }, claimDir: path.join(dir, 'claims-a'), stateFile,
        heartbeatMs: 10_000, leaseTtlMs: 120_000,
      }));
      fs.writeFileSync(cfgB, JSON.stringify({
        enabled: true, role: 'both', instanceId: 'inst-b', machineId: 'm-b', userId: 'u2', token: 'tok-ab',
        devices: [{ id: 'g0', model: 'fake', memoryMiB: 1024 }],
        listen: { host: '127.0.0.1', port: portB }, claimDir: path.join(dir, 'claims-b'), stateFile,
        heartbeatMs: 10_000, leaseTtlMs: 120_000,
      }));
      const sA = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'a-domain.json')), makeKernelConfig(path.join(dir, 'ak'))));
      const sB = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'b-domain.json')), makeKernelConfig(path.join(dir, 'bk'))));
      const adminA = createClusterAdmin({ ctx: {}, store: sA, configPath: cfgA, logger: { info() {}, warn() {} } });
      const adminB = createClusterAdmin({ ctx: {}, store: sB, configPath: cfgB, logger: { info() {}, warn() {} } });
      try {
        // 1) A boots -> loads expired-old -> fails to bind busyPort -> releases state lock.
        await adminA.boot();
        // 2) B boots on SAME stateFile & free portB -> takes state lock -> acquires live lease L-B.
        await adminB.boot();
        const grantB = await adminB.facade.acquire({
          requestId: 'req-b-live', projectId: 'pb', nodeId: 'nb', amount: 1, machines: 1, placement: 'local', ttlMs: 120_000,
        });
        assert.equal(grantB.status, 'granted');
        const leaseBId = grantB.lease.leaseId;
        // Wait briefly for B's async persist to flush to disk.
        for (let i = 0; i < 40; i += 1) {
          const onDisk = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
          if (onDisk.leases?.[leaseBId]) break;
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.ok(JSON.parse(fs.readFileSync(stateFile, 'utf8')).leases?.[leaseBId], 'B live lease must be on disk');

        // 3) Read-only query on failed-bind A MUST NOT reap/persist or wipe B's live lease on disk!
        const payloadA = adminA.getConfigPayload();
        assert.equal(payloadA.activeLeases, 0);
        await new Promise((r) => setTimeout(r, 50));
        const diskAfterRead = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        assert.ok(diskAfterRead.leases?.[leaseBId], 'A.getConfigPayload() MUST NOT overwrite B live lease on disk');
        assert.equal((await adminB.facade.refreshStatus()).leases.some((l) => l.leaseId === leaseBId), true);

        // 4) Reconfig / disable / port-repair on A while B holds lock & live lease MUST fail closed and keep B intact!
        await assert.rejects(() => adminA.applyConfig({ enabled: false }), (e) => e?.code === 'cluster_busy');
        await assert.rejects(() => adminA.applyConfig({ enabled: false }, { force: true }), (e) => e?.code === 'cluster_busy');
        await assert.rejects(() => adminA.applyConfig({ listen: { host: '127.0.0.1', port: portRepair } }), (e) => e?.code === 'cluster_busy');
        assert.ok(JSON.parse(fs.readFileSync(stateFile, 'utf8')).leases?.[leaseBId], 'failed A reconfig MUST NOT touch B stateFile');

        // 5) Positive control: once B releases L-B and stops (unlocking stateFile) and no persisted leases remain on disk,
        //    an unlocked empty port-conflict instance can repair its port cleanly!
        assert.equal((await adminB.facade.release(leaseBId)).status, 'released');
        await adminB.stop();
        // Because `expired-old` is still in `stateFile` (never reaped by B's 2s timer), unlocked A stays conservative until stateFile is empty.
        await assert.rejects(() => adminA.applyConfig({ listen: { host: '127.0.0.1', port: portRepair } }), (e) => e?.code === 'cluster_busy');
        // With a truly empty, unlocked stateFile, port-conflict repair succeeds cleanly.
        fs.writeFileSync(stateFile, JSON.stringify({ version: 1, clusterId: 'default', machines: {}, leases: {}, queue: [], usage: {} }));
        const repaired = await adminA.applyConfig({ listen: { host: '127.0.0.1', port: portRepair } });
        assert.equal(repaired.status.enabled, true);
        assert.equal(repaired.status.connected, true);
      } finally {
        await adminA.stop();
        await adminB.stop();
        await sA.close();
        await sB.close();
      }
    } finally {
      await new Promise((resolve) => occupied.close(resolve));
    }
  } finally {
    globalThis.fetch = origFetch;
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1as (Batch 3c-1-r11 #2 — P1): Corrupt or malformed stateFile MUST fail
// coordinator start closed (never serve or grant on an empty ledger, never
// claim released, never overwrite disk), while valid occupied state queues
// properly and ENOENT grants normally.
// ---------------------------------------------------------------------------
test('T1as. Malformed or corrupt cluster state refuses to start coordinator or grant leases on an empty ledger while valid occupied state queues and ENOENT grants', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r11-t1as-'));
  const origFetch = globalThis.fetch;
  const pickFreePort = async () => {
    const probe = net.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    return port;
  };
  try {
    globalThis.fetch = async (...args) => {
      const url = new URL(typeof args[0] === 'string' ? args[0] : args[0].url);
      if (url.hostname !== '127.0.0.1') throw new Error('local loopback only');
      return origFetch(...args);
    };
    const liveLeaseRecord = {
      'existing-external': {
        leaseId: 'existing-external', requestId: 'req-ext', holderId: 'ext-holder',
        machineId: 'owner', deviceIds: ['owner:gpu0'],
        grantedAt: Date.now() - 1000, expiresAt: Date.now() + 300_000,
      },
    };
    const cases = [
      ['malformed-queue-object', JSON.stringify({
        version: 1, clusterId: 'default', machines: {}, leases: liveLeaseRecord, queue: { broken: true }, usage: {},
      })],
      ['corrupt-json', '{not valid json!!!'],
      ['valid-occupied', JSON.stringify({
        version: 1, clusterId: 'default', machines: {}, leases: liveLeaseRecord, queue: [], usage: {},
      })],
      ['enoent-empty', null],
    ];
    for (const [kind, diskPayload] of cases) {
      const dir = path.join(root, kind);
      fs.mkdirSync(dir, { recursive: true });
      const port = await pickFreePort();
      const stateFile = path.join(dir, 'state.json');
      const configPath = path.join(dir, 'cluster.json');
      if (diskPayload !== null) fs.writeFileSync(stateFile, diskPayload, 'utf8');
      fs.writeFileSync(configPath, JSON.stringify({
        enabled: true, role: 'both', instanceId: `inst-${kind}`, machineId: 'owner', userId: 'u1', token: 'tok-m',
        devices: [{ id: 'gpu0', model: 'fake', memoryMiB: 1024 }],
        listen: { host: '127.0.0.1', port }, claimDir: dir, stateFile,
        heartbeatMs: 10_000, leaseTtlMs: 120_000,
      }));
      const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'domain.json')), makeKernelConfig(dir)));
      const admin = createClusterAdmin({ ctx: {}, store: s, configPath, logger: { info() {}, warn() {} } });
      try {
        await admin.boot();
        const st = admin.getConfigPayload().status;
        if (kind === 'malformed-queue-object' || kind === 'corrupt-json') {
          assert.equal(st.blocked, true, `${kind}: manager must report blocked=true`);
          assert.equal(st.connected, false, `${kind}: manager must not appear connected`);
          // Local acquire MUST fail closed (never grant owner:gpu0 on empty ledger!)
          await assert.rejects(
            () => admin.facade.acquire({ requestId: `r-${kind}`, projectId: 'p', nodeId: 'n1', amount: 1, machines: 1, placement: 'local', ttlMs: 60_000 }),
            /corrupt-cluster-state/,
          );
          // Local release MUST NOT falsely confirm `{ status: 'released', already: true }`!
          const rel = await admin.facade.release('existing-external');
          assert.equal(rel.status, 'error', `${kind}: release must fail closed, never report released`);
          // External HTTP acquire MUST fail (HTTP coordinator was never started on untrusted state)!
          await assert.rejects(
            () => origFetch(`http://127.0.0.1:${port}/v1/acquire`, {
              method: 'POST',
              headers: { authorization: 'Bearer tok-m', 'content-type': 'application/json' },
              body: JSON.stringify({ requestId: `ext-${kind}`, holderId: 'ext2', machineId: 'owner', amount: 1, clusterId: 'default' }),
            }),
          );
          // Disk file MUST remain byte-for-byte intact!
          assert.equal(fs.readFileSync(stateFile, 'utf8'), diskPayload, `${kind}: stateFile must stay untouched`);
        } else if (kind === 'valid-occupied') {
          assert.equal(st.blocked, false);
          assert.equal(st.connected, true);
          const acq = await admin.facade.acquire({
            requestId: 'r-valid-occ', projectId: 'p', nodeId: 'n1', amount: 1, machines: 1, placement: 'local', ttlMs: 60_000,
          });
          assert.equal(acq.status, 'queued', 'valid occupied state must queue, never double-grant owner:gpu0');
        } else {
          assert.equal(st.blocked, false);
          assert.equal(st.connected, true);
          const acq = await admin.facade.acquire({
            requestId: 'r-enoent', projectId: 'p', nodeId: 'n1', amount: 1, machines: 1, placement: 'local', ttlMs: 60_000,
          });
          assert.equal(acq.status, 'granted', 'ENOENT empty state must grant normally');
          assert.equal((await admin.facade.release(acq.lease.leaseId)).status, 'released');
        }
      } finally { await admin.stop(); await s.close(); }
    }
  } finally {
    globalThis.fetch = origFetch;
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1at (Batch 3c-1-r11 #3 — P1): Explicit `url` alias (`localhost` vs
// `listen: 127.0.0.1`) MUST NOT bypass embedded coordinator occupancy counting
// or shutdown protection (both regular and force) for external leases or queue,
// while pure client mode and post-release shutdown work cleanly.
// ---------------------------------------------------------------------------
test('T1at. Embedded coordinator with localhost URL alias still protects external client leases and queue across regular/forced reconfig', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r11-t1at-'));
  const origFetch = globalThis.fetch;
  const pickFreePort = async () => {
    const probe = net.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    return port;
  };
  try {
    globalThis.fetch = async (...args) => {
      const url = new URL(typeof args[0] === 'string' ? args[0] : args[0].url);
      if (!['127.0.0.1', 'localhost'].includes(url.hostname)) throw new Error('local loopback only');
      return origFetch(...args);
    };

    // 1) Active external lease + `both` configured with `listen: 127.0.0.1:<port>` and `url: http://localhost:<port>`
    {
      const dir = path.join(root, 'alias-lease');
      fs.mkdirSync(dir, { recursive: true });
      const port = await pickFreePort();
      const coordCfgPath = path.join(dir, 'coord.json');
      const clientCfgPath = path.join(dir, 'client.json');
      fs.writeFileSync(coordCfgPath, JSON.stringify({
        enabled: true, role: 'both', instanceId: 'alias-coord', machineId: 'm-coord', userId: 'u1', token: 'tok-al',
        devices: [{ id: 'g0', model: 'fake', memoryMiB: 1024 }],
        listen: { host: '127.0.0.1', port },
        url: `http://localhost:${port}`,
        claimDir: path.join(dir, 'claims-coord'), stateFile: path.join(dir, 'state.json'),
        heartbeatMs: 10_000, leaseTtlMs: 120_000,
      }));
      fs.writeFileSync(clientCfgPath, JSON.stringify({
        enabled: true, role: 'client', instanceId: 'alias-client', machineId: 'm-client', userId: 'u2', token: 'tok-al',
        devices: [{ id: 'g0', model: 'fake', memoryMiB: 1024 }],
        url: `http://127.0.0.1:${port}`, claimDir: path.join(dir, 'claims-client'),
        heartbeatMs: 10_000, leaseTtlMs: 120_000,
      }));
      const sCoord = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'cd.json')), makeKernelConfig(path.join(dir, 'ck'))));
      const sClient = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'cld.json')), makeKernelConfig(path.join(dir, 'clk'))));
      const coordAdmin = createClusterAdmin({ ctx: {}, store: sCoord, configPath: coordCfgPath, logger: { info() {}, warn() {} } });
      const clientAdmin = createClusterAdmin({ ctx: {}, store: sClient, configPath: clientCfgPath, logger: { info() {}, warn() {} } });
      try {
        await coordAdmin.boot();
        await clientAdmin.boot();
        const acq = await clientAdmin.facade.acquire({
          requestId: 'al-req-1', projectId: 'p2', nodeId: 'n2', amount: 1, machines: 1, placement: 'local', ttlMs: 120_000,
        });
        assert.equal(acq.status, 'granted');
        assert.equal(coordAdmin.getConfigPayload().activeLeases, 1, 'alias URL must still report activeLeases=1');
        await assert.rejects(() => coordAdmin.applyConfig({ enabled: false }), (e) => e?.code === 'cluster_busy');
        await assert.rejects(() => coordAdmin.applyConfig({ enabled: false }, { force: true }), (e) => e?.code === 'cluster_busy');
        assert.equal((await clientAdmin.facade.renew(acq.lease.leaseId, 120_000)).status, 'renewed');

        // Release -> activeLeases drops to 0 -> both client disable (pure client control) and coordinator disable succeed!
        assert.equal((await clientAdmin.facade.release(acq.lease.leaseId)).status, 'released');
        assert.equal(coordAdmin.getConfigPayload().activeLeases, 0);
        const clientDisabled = await clientAdmin.applyConfig({ enabled: false });
        assert.equal(clientDisabled.config.enabled, false);
        const coordDisabled = await coordAdmin.applyConfig({ enabled: false });
        assert.equal(coordDisabled.config.enabled, false);
      } finally {
        await clientAdmin.stop();
        await coordAdmin.stop();
        await sClient.close();
        await sCoord.close();
      }
    }

    // 2) Queued-only external request under `url: localhost` alias also blocks shutdown!
    {
      const dir = path.join(root, 'alias-queue');
      fs.mkdirSync(dir, { recursive: true });
      const port = await pickFreePort();
      const coordCfgPath = path.join(dir, 'coord.json');
      const clientCfgPath = path.join(dir, 'client.json');
      fs.writeFileSync(coordCfgPath, JSON.stringify({
        enabled: true, role: 'both', instanceId: 'alias-q-coord', machineId: 'm-coord', userId: 'u1', token: 'tok-aq',
        devices: [{ id: 'g0', model: 'fake', memoryMiB: 1024 }],
        listen: { host: '127.0.0.1', port },
        url: `http://localhost:${port}`,
        claimDir: path.join(dir, 'claims-coord'), stateFile: path.join(dir, 'state.json'),
        heartbeatMs: 10_000, leaseTtlMs: 120_000,
      }));
      fs.writeFileSync(clientCfgPath, JSON.stringify({
        enabled: true, role: 'client', instanceId: 'alias-q-client', machineId: 'm-client', userId: 'u2', token: 'tok-aq',
        devices: [{ id: 'g0', model: 'fake', memoryMiB: 1024 }],
        url: `http://127.0.0.1:${port}`, claimDir: path.join(dir, 'claims-client'),
        heartbeatMs: 10_000, leaseTtlMs: 120_000,
      }));
      const sCoord = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'cd.json')), makeKernelConfig(path.join(dir, 'ck'))));
      const sClient = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'cld.json')), makeKernelConfig(path.join(dir, 'clk'))));
      const coordAdmin = createClusterAdmin({ ctx: {}, store: sCoord, configPath: coordCfgPath, logger: { info() {}, warn() {} } });
      const clientAdmin = createClusterAdmin({ ctx: {}, store: sClient, configPath: clientCfgPath, logger: { info() {}, warn() {} } });
      try {
        await coordAdmin.boot();
        await clientAdmin.boot();
        const queued = await clientAdmin.facade.acquire({
          requestId: 'al-q-1', projectId: 'p2', nodeId: 'n2', amount: 2, machines: 1, placement: 'local', ttlMs: 120_000,
        });
        assert.equal(queued.status, 'queued');
        assert.equal(coordAdmin.getConfigPayload().activeLeases, 1);
        await assert.rejects(() => coordAdmin.applyConfig({ enabled: false }), (e) => e?.code === 'cluster_busy');
        await assert.rejects(() => coordAdmin.applyConfig({ enabled: false }, { force: true }), (e) => e?.code === 'cluster_busy');
      } finally {
        await clientAdmin.stop();
        await coordAdmin.stop();
        await sClient.close();
        await sCoord.close();
      }
    }
  } finally {
    globalThis.fetch = origFetch;
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1au (Batch 3c-1-r11 #4 — P1): Full HostAdmission + HostBudget + BudgetBroker
// + ClusterBroker + Kernel client recovery after real `503 coordinator-draining`
// during coordinator hot-reload, while preserving conservative holds on general
// network errors, malformed replies, still-draining states, and spoofed 503s.
// ---------------------------------------------------------------------------
test('T1au. Client budget chain retains external-pending on 503 coordinator-draining and converges cleanly after authenticated non-draining status proof while staying conservative on faults/spoofs', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r11-t1au-'));
  const origFetch = globalThis.fetch;
  const pickFreePort = async () => {
    const probe = net.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    return port;
  };
  try {
    // 1) Real loopback `both` hot-reloading `heartbeatMs` + full HostAdmission/budget/broker/kernel client!
    {
      const dir = path.join(root, 'hot-reload-drain-recover');
      fs.mkdirSync(dir, { recursive: true });
      const port = await pickFreePort();
      const coordCfgPath = path.join(dir, 'coord.json');
      const clientCfgPath = path.join(dir, 'client.json');
      fs.writeFileSync(coordCfgPath, JSON.stringify({
        enabled: true, role: 'both', instanceId: 'dr-coord', machineId: 'm-coord', userId: 'u1', token: 'tok-drain',
        devices: [{ id: 'g0', model: 'fake', memoryMiB: 1024 }],
        listen: { host: '127.0.0.1', port }, claimDir: path.join(dir, 'claims-coord'), stateFile: path.join(dir, 'state.json'),
        heartbeatMs: 10_000, leaseTtlMs: 120_000,
      }));
      fs.writeFileSync(clientCfgPath, JSON.stringify({
        enabled: true, role: 'client', instanceId: 'dr-client', machineId: 'm-client', userId: 'u2', token: 'tok-drain',
        devices: [{ id: 'g0', model: 'fake', memoryMiB: 1024 }],
        url: `http://127.0.0.1:${port}`, claimDir: path.join(dir, 'claims-client'),
        heartbeatMs: 10_000, leaseTtlMs: 120_000,
      }));
      let holdNextCoordStatus = false;
      const statusPaused = Promise.withResolvers();
      const statusResume = Promise.withResolvers();
      let acquireHits = 0;
      globalThis.fetch = async (...args) => {
        const url = new URL(typeof args[0] === 'string' ? args[0] : args[0].url);
        if (url.hostname !== '127.0.0.1') throw new Error('local loopback only');
        if (url.pathname === '/v1/status' && holdNextCoordStatus) {
          holdNextCoordStatus = false;
          statusPaused.resolve();
          await statusResume.promise;
        }
        if (url.pathname === '/v1/acquire') acquireHits += 1;
        return origFetch(...args);
      };

      const sCoord = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'cd.json')), makeKernelConfig(path.join(dir, 'ck'))));
      const sClient = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'cld.json')), makeKernelConfig(path.join(dir, 'clk'))));
      const kClient = createKernel({ store: sClient });
      await kClient.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30 },
      }), {
        actor: SYSTEM,
        mutations: [nodeCreate('n1', 'p', { needs: { gpu: 1 }, timeboxMs: 60_000 })],
      });
      kClient.load('p');
      const readNode = (p, n) => sClient.getNode(p, n);
      const budget = createHostBudget({
        readNode, readProject: (p) => sClient.getProject(p), readNodes: (p) => sClient.listNodes(p),
        commitReservation: createHostBudgetWriter({ store: sClient, kernel: kClient }),
      });
      const coordAdmin = createClusterAdmin({ ctx: {}, store: sCoord, configPath: coordCfgPath, logger: { info() {}, warn() {} } });
      const clientAdmin = createClusterAdmin({ ctx: {}, store: sClient, configPath: clientCfgPath, logger: { info() {}, warn() {} } });
      try {
        await coordAdmin.boot();
        await clientAdmin.boot();
        const raw = createClusterBroker({ cluster: clientAdmin.facade });
        const broker = createBudgetBroker({ raw, budget, readNode });
        const brokers = new Map([['cluster', broker]]);
        const launched = [];
        const hostAdmission = createHostAdmission({ cluster: clientAdmin.facade,
          store: sClient, kernel: kClient, budget, brokersFor: async () => brokers,
          start: async (pid, nid, opts) => {
            launched.push({ pid, nid, leaseId: opts.lease?.leaseId });
            return { startOutcome: { status: 'started', attempt: 1, sessionId: 's-ok' } };
          },
        });

        // Start coordinator hot-reload (`heartbeatMs` change) and pause right after beginShutdownDrain!
        holdNextCoordStatus = true;
        const reloadPromise = coordAdmin.applyConfig({ heartbeatMs: 12_000 });
        await statusPaused.promise;

        // 1) Client requests via HostAdmission while coordinator is draining -> receives real 503.
        //    MUST hold external-pending conservatively (NOT clear on 503 alone!).
        const duringDrain = await hostAdmission.request('p', 'n1');
        assert.equal(duringDrain.startOutcome.status, 'held');
        assert.equal(acquireHits, 1);
        assert.equal(launched.length, 0);
        assert.equal(budget.snapshot('p').slotsUsed, 1, '503 alone must retain external-pending');
        assert.equal(sClient.getNode('p', 'n1').hostBudgetReservation?.state, 'external-pending');

        // 2) Retrying WHILE STILL DRAINING must see `draining: true`, stay held, and issue ZERO 2nd /v1/acquire!
        assert.deepEqual(await broker.releaseOrphans(), []);
        const retryStillDraining = await hostAdmission.request('p', 'n1');
        assert.equal(retryStillDraining.startOutcome.status, 'held');
        assert.equal(acquireHits, 1, 'must not send 2nd acquire while coordinator is still draining');
        assert.equal(budget.snapshot('p').slotsUsed, 1);

        // 3) Let coordinator finish hot-reload -> new coordinator is healthy, draining=false, 0 leases, 0 queue!
        statusResume.resolve();
        const reloaded = await reloadPromise;
        assert.equal(reloaded.config.heartbeatMs, 12_000);
        const coordSt = await coordAdmin.facade.refreshStatus();
        assert.equal(coordSt.draining, false);
        assert.equal(coordSt.leases.length, 0);
        assert.equal(coordSt.queue.length, 0);

        // 4) Client retries via HostAdmission -> authenticated non-draining status confirms absent,
        //    clears external-pending, issues 2nd /v1/acquire, gets granted & launches cleanly!
        const recovered = await hostAdmission.request('p', 'n1');
        assert.equal(recovered.startOutcome.status, 'started', `expected started after drain recovery, got ${JSON.stringify(recovered.startOutcome)}`);
        assert.equal(acquireHits, 2, 'must issue 2nd /v1/acquire after authenticated absent proof');
        assert.equal(launched.length, 1);
        assert.ok(launched[0].leaseId);
        assert.equal((await coordAdmin.facade.refreshStatus()).leases.length, 1);

        // Clean up launched lease via release to verify end-to-end zero leaks.
        await kClient.executor.commit('p', {
          actor: SYSTEM,
          mutations: [{ op: 'node.releaseClaim', nodeId: 'n1', reason: 'test-cleanup' }],
        });
        assert.equal((await broker.release(launched[0].leaseId)).released, true);
        assert.equal((await broker.finalizeRelease(launched[0].leaseId)).released, true);
        assert.equal(budget.snapshot('p').slotsUsed, 0);
        assert.equal((await coordAdmin.facade.refreshStatus()).leases.length, 0);
      } finally {
        statusResume.resolve();
        await clientAdmin.stop();
        await coordAdmin.stop();
        kClient.dispose();
        await sClient.close();
        await sCoord.close();
      }
    }

    // 2) Negative controls & spoofed-503 safety:
    //    (a) general network failure -> never reconciles away external-pending
    //    (b) malformed 200 `{ status: 'granted', lease: null }` -> never reconciles away external-pending
    //    (c) spoofed 503 where server secretly granted an untracked lease -> `/v1/status` detects it and keeps held
    //    (d) spoofed 503 where server granted the exact requestId -> recovers, binds, and releases ghost lease cleanly
    for (const faultMode of ['network-error', 'malformed-null-lease', 'spoof-503-untracked-grant', 'spoof-503-exact-requestId-grant']) {
      const dir = path.join(root, `neg-${faultMode}`);
      fs.mkdirSync(dir, { recursive: true });
      const configPath = path.join(dir, 'client.json');
      fs.writeFileSync(configPath, JSON.stringify({
        enabled: true, role: 'client', instanceId: `c-${faultMode}`, machineId: 'm1', userId: 'u1', token: 'tok-neg',
        devices: [{ id: 'g0' }], url: 'http://a.invalid', claimDir: dir,
      }));
      const serverLeases = new Map();
      let releaseCount = 0;
      globalThis.fetch = async (url, opts) => {
        const parsed = new URL(url);
        if (parsed.pathname === '/v1/acquire') {
          const body = opts?.body ? JSON.parse(opts.body) : {};
          if (faultMode === 'network-error') throw new Error('ECONNREFUSED');
          if (faultMode === 'malformed-null-lease') {
            return Response.json({ ok: true, data: { status: 'granted', lease: null } });
          }
          if (faultMode === 'spoof-503-untracked-grant') {
            serverLeases.set('ghost-untracked', { leaseId: 'ghost-untracked', holderId: `c-${faultMode}`, machineId: 'm1', deviceIds: ['g0'] });
            return Response.json({ ok: false, error: { code: 'coordinator-draining' } }, { status: 503 });
          }
          serverLeases.set('ghost-exact', {
            leaseId: 'ghost-exact', requestId: body.requestId, holderId: `c-${faultMode}`,
            projectId: body.projectId, nodeId: body.nodeId, machineId: 'm1', deviceIds: ['g0'],
          });
          return Response.json({ ok: false, error: { code: 'coordinator-draining' } }, { status: 503 });
        }
        if (parsed.pathname === '/v1/status') {
          return Response.json({
            ok: true,
            data: { coordinator: true, draining: false, clusterId: 'default', leases: [...serverLeases.values()], queue: [] },
          });
        }
        if (parsed.pathname === '/v1/release') {
          releaseCount += 1;
          const body = opts?.body ? JSON.parse(opts.body) : {};
          const had = serverLeases.delete(body.leaseId);
          return Response.json({ ok: true, data: { status: 'released', already: !had } });
        }
        return Response.json({ ok: true, data: {} });
      };
      const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'd.json')), makeKernelConfig(dir)));
      const k = createKernel({ store: s });
      await k.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30 },
      }), { actor: SYSTEM, mutations: [nodeCreate('n1', 'p', { needs: { gpu: 1 } })] });
      k.load('p');
      const readNode = (p, n) => s.getNode(p, n);
      const budget = createHostBudget({
        readNode, readProject: (p) => s.getProject(p), readNodes: (p) => s.listNodes(p),
        commitReservation: createHostBudgetWriter({ store: s, kernel: k }),
      });
      const admin = createClusterAdmin({ ctx: {}, store: s, configPath });
      try {
        await admin.boot();
        const raw = createClusterBroker({ cluster: admin.facade });
        const broker = createBudgetBroker({ raw, budget, readNode });
        const first = await broker.acquire({ requestId: `r-${faultMode}`, projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000 });
        assert.notEqual(first.status, 'granted');
        assert.equal(budget.snapshot('p').slotsUsed, 1);
        assert.equal(s.getNode('p', 'n1').hostBudgetReservation?.state, 'external-pending');

        const swept = await broker.releaseOrphans();
        if (faultMode === 'spoof-503-exact-requestId-grant') {
          // Exact requestId match found on server -> safely binds & releases ghost lease so neither server nor Host leaks!
          assert.equal(swept.length, 1);
          assert.equal(releaseCount, 1);
          assert.equal(serverLeases.size, 0);
          assert.equal(budget.snapshot('p').slotsUsed, 0);
          assert.equal(s.getNode('p', 'n1').hostBudgetReservation, undefined);
        } else {
          // General network fault, malformed null lease, or spoofed 503 with untracked lease MUST all stay held!
          assert.deepEqual(swept, [], `${faultMode}: must NOT clear external-pending`);
          assert.equal(budget.snapshot('p').slotsUsed, 1, `${faultMode}: Host slot must stay conservatively held`);
          assert.equal(s.getNode('p', 'n1').hostBudgetReservation?.state, 'external-pending');
        }
      } finally { await admin.stop(); k.dispose(); await s.close(); }
    }
  } finally {
    globalThis.fetch = origFetch;
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1av (Batch 3c-1-r12 #1 — P0): Single-writer atomic state lock (`link` +
// synchronous in-process lockOwnerId + atomic `.reclaim` mutex) prevents
// concurrent same-process, same-coordinatorId, and multi-process double
// writers on one `stateFile`, allows clean sequential takeover after `close()`
// and dead-PID stale lock reclamation, and fails closed on live/corrupt locks.
// ---------------------------------------------------------------------------
test('T1av. Atomic coordinator state lock blocks concurrent same-process, shared-coordinatorId, and multi-process double writers while preserving clean takeover and stale dead-PID recovery', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r12-t1av-'));
  const origFetch = globalThis.fetch;
  const pickFreePort = async () => {
    const probe = net.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    return port;
  };
  const postJson = async (url, token, body) => {
    const res = await origFetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  try {
    // 1) Same-process CONCURRENT `start()` on the same stateFile (different ports & coordinatorIds):
    //    strictly ONE coordinator wins, grants `same:gpu0`, and closing the loser never harms the winner.
    {
      const dir = path.join(root, 'concurrent-inproc');
      fs.mkdirSync(dir, { recursive: true });
      const stateFile = path.join(dir, 'state.json');
      const [p1, p2] = [await pickFreePort(), await pickFreePort()];
      const c1 = createCoordinator({
        config: normalizeClusterConfig({ enabled: true, role: 'coordinator', clusterId: 'default', coordinatorId: 'coord-1', token: 'tok-l1', listen: { host: '127.0.0.1', port: p1 }, stateFile }, { stateFile }),
        stateFile,
      });
      const c2 = createCoordinator({
        config: normalizeClusterConfig({ enabled: true, role: 'coordinator', clusterId: 'default', coordinatorId: 'coord-2', token: 'tok-l1', listen: { host: '127.0.0.1', port: p2 }, stateFile }, { stateFile }),
        stateFile,
      });
      try {
        const [r1, r2] = await Promise.all([c1.start(), c2.start()]);
        const winners = [
          { r: r1, c: c1, port: p1 },
          { r: r2, c: c2, port: p2 },
        ].filter((x) => x.r.ok);
        const losers = [
          { r: r1, c: c1, port: p1 },
          { r: r2, c: c2, port: p2 },
        ].filter((x) => !x.r.ok);
        assert.equal(winners.length, 1, `strictly 1 concurrent coordinator must win: ${JSON.stringify([r1, r2])}`);
        assert.equal(losers.length, 1);
        assert.match(String(losers[0].r.error), /coordinator-already-running/);
        assert.equal(winners[0].c.hasWriteAuthority, true);
        assert.equal(losers[0].c.hasWriteAuthority, false);

        // Loser must not even listen or grant; closing loser must leave winner's lock intact.
        await assert.rejects(() => origFetch(`http://127.0.0.1:${losers[0].port}/health`));
        await losers[0].c.close();
        assert.equal(fs.existsSync(`${stateFile}.lock`), true, 'loser close must NOT remove winner lock file');
        assert.equal(winners[0].c.hasWriteAuthority, true);

        const reg = await postJson(`http://127.0.0.1:${winners[0].port}/v1/register`, 'tok-l1', {
          instanceId: 'inst-1', machineId: 'same', clusterId: 'default',
          devices: [{ id: 'same:gpu0', localId: '0', model: 'fake', memoryMiB: 1024 }],
        });
        assert.equal(reg.status, 200);
        const acq = await postJson(`http://127.0.0.1:${winners[0].port}/v1/acquire`, 'tok-l1', {
          requestId: 'w-req-1', holderId: 'inst-1', machineId: 'same', projectId: 'p', nodeId: 'n1', amount: 1, clusterId: 'default',
        });
        assert.equal(acq.json?.data?.status, 'granted');
      } finally {
        await c1.close();
        await c2.close();
      }
    }

    // 2) Same-process SERIAL start with the EXACT SAME configurable `coordinatorId` + sequential takeover after `close()`:
    {
      const dir = path.join(root, 'shared-coord-id');
      fs.mkdirSync(dir, { recursive: true });
      const stateFile = path.join(dir, 'state.json');
      const [p1, p2, p3] = [await pickFreePort(), await pickFreePort(), await pickFreePort()];
      const c1 = createCoordinator({
        config: normalizeClusterConfig({ enabled: true, role: 'coordinator', clusterId: 'default', coordinatorId: 'shared-id', token: 'tok-l2', listen: { host: '127.0.0.1', port: p1 }, stateFile }, { stateFile }),
        stateFile,
      });
      const c2 = createCoordinator({
        config: normalizeClusterConfig({ enabled: true, role: 'coordinator', clusterId: 'default', coordinatorId: 'shared-id', token: 'tok-l2', listen: { host: '127.0.0.1', port: p2 }, stateFile }, { stateFile }),
        stateFile,
      });
      const c3 = createCoordinator({
        config: normalizeClusterConfig({ enabled: true, role: 'coordinator', clusterId: 'default', coordinatorId: 'shared-id', token: 'tok-l2', listen: { host: '127.0.0.1', port: p3 }, stateFile }, { stateFile }),
        stateFile,
      });
      try {
        assert.equal((await c1.start()).ok, true);
        assert.notEqual(c1.lockOwnerId, c2.lockOwnerId, 'each coordinator instance must have a unique lockOwnerId');
        // Register + acquire `same:gpu0` on c1 so stateFile persists a live lease.
        await postJson(`http://127.0.0.1:${p1}/v1/register`, 'tok-l2', {
          instanceId: 'inst-a', machineId: 'same', clusterId: 'default',
          devices: [{ id: 'same:gpu0', localId: '0', model: 'fake', memoryMiB: 1024 }],
        });
        const acq1 = await postJson(`http://127.0.0.1:${p1}/v1/acquire`, 'tok-l2', {
          requestId: 's-req-1', holderId: 'inst-a', machineId: 'same', projectId: 'p', nodeId: 'n1', amount: 1, clusterId: 'default',
        });
        assert.equal(acq1.json?.data?.status, 'granted');

        // Second coordinator with IDENTICAL explicit coordinatorId MUST be rejected!
        const r2 = await c2.start();
        assert.equal(r2.ok, false);
        assert.match(String(r2.error), /coordinator-already-running/);
        assert.equal(c2.hasWriteAuthority, false);

        // Sequential takeover: close c1 -> flushes state & releases lock -> c3 takes over and preserves the persisted lease (queues, no double-grant!).
        await c1.close();
        assert.equal(fs.existsSync(`${stateFile}.lock`), false, 'c1.close() must release its lock cleanly');
        const r3 = await c3.start();
        assert.equal(r3.ok, true, `c3 takeover after close must succeed: ${JSON.stringify(r3)}`);
        // Calling c1.close() again must NOT disturb c3's lock!
        await c1.close();
        assert.equal(fs.existsSync(`${stateFile}.lock`), true, 'repeat c1.close() must not delete c3 lock');
        await postJson(`http://127.0.0.1:${p3}/v1/register`, 'tok-l2', {
          instanceId: 'inst-b', machineId: 'same', clusterId: 'default',
          devices: [{ id: 'same:gpu0', localId: '0', model: 'fake', memoryMiB: 1024 }],
        });
        const acq3 = await postJson(`http://127.0.0.1:${p3}/v1/acquire`, 'tok-l2', {
          requestId: 's-req-2', holderId: 'inst-b', machineId: 'same', projectId: 'p', nodeId: 'n2', amount: 1, clusterId: 'default',
        });
        assert.equal(acq3.json?.data?.status, 'queued', 'successor must preserve flushed lease and never double-grant same:gpu0');
      } finally {
        await c1.close();
        await c2.close();
        await c3.close();
      }
    }

    // 3) Stale dead-PID lock (including stale dead-PID `.reclaim`) is cleanly reclaimed;
    //    live-PID foreign lock and corrupt/unreadable lock fail closed.
    {
      const dir = path.join(root, 'stale-and-foreign-locks');
      fs.mkdirSync(dir, { recursive: true });
      const stateFile = path.join(dir, 'state.json');
      const lockFile = `${stateFile}.lock`;
      const reclaimFile = `${lockFile}.reclaim`;

      // (a) Corrupt lock fails closed
      fs.writeFileSync(lockFile, '{corrupt-lock', 'utf8');
      const pBad = await pickFreePort();
      const cCorrupt = createCoordinator({
        config: normalizeClusterConfig({ enabled: true, role: 'coordinator', clusterId: 'default', token: 'tok-l3', listen: { host: '127.0.0.1', port: pBad }, stateFile }, { stateFile }),
        stateFile,
      });
      const rCorrupt = await cCorrupt.start();
      assert.equal(rCorrupt.ok, false);
      assert.match(String(rCorrupt.error), /coordinator-already-running/);
      await cCorrupt.close();

      // (b) Live-PID foreign lock fails closed
      fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, lockOwnerId: 'foreign-live-owner', coordinatorId: 'other', url: 'http://127.0.0.1:1', at: Date.now() }));
      const cLive = createCoordinator({
        config: normalizeClusterConfig({ enabled: true, role: 'coordinator', clusterId: 'default', token: 'tok-l3', listen: { host: '127.0.0.1', port: pBad }, stateFile }, { stateFile }),
        stateFile,
      });
      const rLive = await cLive.start();
      assert.equal(rLive.ok, false);
      assert.match(String(rLive.error), /coordinator-already-running/);
      await cLive.close();

      // (c) Dead-PID stale lock + dead-PID stale `.reclaim` -> reclaimed cleanly!
      fs.writeFileSync(lockFile, JSON.stringify({ pid: 999_999_991, lockOwnerId: 'dead-owner', coordinatorId: 'dead', url: 'http://127.0.0.1:1', at: 1 }));
      fs.writeFileSync(reclaimFile, JSON.stringify({ pid: 999_999_992, lockOwnerId: 'dead-reclaimer', at: 1 }));
      const pOk = await pickFreePort();
      const cDead = createCoordinator({
        config: normalizeClusterConfig({ enabled: true, role: 'coordinator', clusterId: 'default', token: 'tok-l3', listen: { host: '127.0.0.1', port: pOk }, stateFile }, { stateFile }),
        stateFile,
      });
      try {
        const rDead = await cDead.start();
        assert.equal(rDead.ok, true, `dead-PID stale lock must be reclaimed: ${JSON.stringify(rDead)}`);
        assert.equal(fs.existsSync(reclaimFile), false, 'reclaim mutex file must be cleaned up');
      } finally {
        await cDead.close();
      }
    }

    // 4) Real 2-process concurrent race against the exact same `stateFile`:
    //    strictly 1 OS process wins the atomic lock; the other fails closed with `coordinator-already-running`.
    {
      const dir = path.join(root, 'two-process-race');
      fs.mkdirSync(dir, { recursive: true });
      const stateFile = path.join(dir, 'state.json');
      const [p1, p2] = [await pickFreePort(), await pickFreePort()];
      const clusterModuleUrl = new URL('../host/cluster.js', import.meta.url).href;
      const childScript = `
        import { createCoordinator, normalizeClusterConfig } from ${JSON.stringify(clusterModuleUrl)};
        const port = Number(process.env.TEST_PORT);
        const stateFile = process.env.TEST_STATE;
        const coord = createCoordinator({
          config: normalizeClusterConfig({
            enabled: true, role: 'coordinator', clusterId: 'default',
            coordinatorId: 'same-across-procs', token: 'tok-proc',
            listen: { host: '127.0.0.1', port }, stateFile,
          }, { stateFile }),
          stateFile,
        });
        const res = await coord.start();
        if (res.ok) await new Promise((r) => setTimeout(r, 250));
        await coord.close();
        process.stdout.write(JSON.stringify({ ok: res.ok, error: res.error ?? null }) + '\\n');
      `;
      const runChild = (port) => new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
          env: { ...process.env, TEST_PORT: String(port), TEST_STATE: stateFile },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        let err = '';
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { err += d; });
        child.on('error', reject);
        child.on('close', (code) => {
          if (code !== 0) reject(new Error(`child exited ${code}: ${err}`));
          else resolve(JSON.parse(out.trim().split('\n').pop()));
        });
      });
      const [m1, m2] = await Promise.all([runChild(p1), runChild(p2)]);
      const wins = [m1, m2].filter((m) => m.ok);
      const fails = [m1, m2].filter((m) => !m.ok);
      assert.equal(wins.length, 1, `strictly 1 OS process must win lock race: ${JSON.stringify([m1, m2])}`);
      assert.equal(fails.length, 1);
      assert.match(String(fails[0].error), /coordinator-already-running/);
      const leftoverTmp = fs.readdirSync(dir).filter((f) => f.endsWith('.tmp') || f.endsWith('.reclaim') || f.endsWith('.lock'));
      assert.deepEqual(leftoverTmp, [], 'no lock/tmp/reclaim files should leak after both processes close');
    }
  } finally {
    globalThis.fetch = origFetch;
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1aw (Batch 3c-1-r12 #2 — P0): Failed-boot embedded instance B (same
// `both` config & `instanceId`, under either lock conflict OR port conflict)
// is completely isolated from live instance A: ZERO HTTP calls to A across
// `boot()`, `releaseAllMine()`, `acquire()`, `release()`, `renew()`,
// `refreshStatus()`, and `applyConfig()`, while A's held lease stays live and
// renewable, pure `client` works normally, and unlocked empty port repair stays
// allowed.
// ---------------------------------------------------------------------------
test('T1aw. Failed-boot embedded instance never sweeps or calls live coordinator on same port/instanceId across boot, facade, or reconfig while pure client and empty port repair still work', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r12-t1aw-'));
  const origFetch = globalThis.fetch;
  const pickFreePort = async () => {
    const probe = net.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    return port;
  };
  try {
    // 1) Same stateFile + same port + identical fixed instanceId (lock conflict):
    {
      const dir = path.join(root, 'same-state-and-port');
      fs.mkdirSync(dir, { recursive: true });
      const port = await pickFreePort();
      const stateFile = path.join(dir, 'shared-state.json');
      const cfgA = path.join(dir, 'a.json');
      const cfgB = path.join(dir, 'b.json');
      const sharedCfg = {
        enabled: true, role: 'both', instanceId: 'fixed-inst-1', machineId: 'm1', userId: 'u1', token: 'tok-iso',
        devices: [{ id: 'gpu0', model: 'fake', memoryMiB: 1024 }],
        listen: { host: '127.0.0.1', port }, claimDir: dir, stateFile,
        heartbeatMs: 60_000, leaseTtlMs: 120_000,
      };
      fs.writeFileSync(cfgA, JSON.stringify(sharedCfg));
      fs.writeFileSync(cfgB, JSON.stringify(sharedCfg));

      const sA = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'ad.json')), makeKernelConfig(path.join(dir, 'ak'))));
      const sB = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'bd.json')), makeKernelConfig(path.join(dir, 'bk'))));
      const adminA = createClusterAdmin({ ctx: {}, store: sA, configPath: cfgA, logger: { info() {}, warn() {} } });
      const adminB = createClusterAdmin({ ctx: {}, store: sB, configPath: cfgB, logger: { info() {}, warn() {} } });
      let recordTraffic = false;
      const recordedHits = [];
      globalThis.fetch = async (...args) => {
        const url = new URL(typeof args[0] === 'string' ? args[0] : args[0].url);
        if (url.hostname !== '127.0.0.1') throw new Error('local loopback only');
        if (recordTraffic) recordedHits.push(`${args[1]?.method ?? 'GET'} ${url.pathname}`);
        return origFetch(...args);
      };
      try {
        await adminA.boot();
        const acqA = await adminA.facade.acquire({
          requestId: 'a-live-1', projectId: 'p', nodeId: 'n1', amount: 1, machines: 1, placement: 'local', ttlMs: 120_000,
        });
        assert.equal(acqA.status, 'granted');
        const leaseIdA = acqA.lease.leaseId;
        const holdA = adminA.facade.holdLease(leaseIdA);
        assert.equal(holdA.ok, true);

        // Start recording EVERY HTTP call while B boots and exercises every facade/admin method!
        recordTraffic = true;
        await adminB.boot();
        const stB = adminB.getConfigPayload().status;
        assert.equal(stB.blocked, true, 'B must be blocked after lock conflict');
        assert.equal(stB.connected, false);
        assert.match(String(stB.error), /coordinator-already-running/);
        assert.equal(adminB.facade.isBlocked(), true);

        const sweepB = await adminB.facade.releaseAllMine();
        assert.equal(sweepB.ok, false);
        assert.equal(sweepB.blocked, true);

        await assert.rejects(() => adminB.facade.acquire({
          requestId: 'b-try', projectId: 'p', nodeId: 'n2', amount: 1, machines: 1, placement: 'local', ttlMs: 60_000,
        }), /coordinator-already-running/);
        assert.equal((await adminB.facade.release(leaseIdA)).status, 'error');
        assert.equal((await adminB.facade.renew(leaseIdA, 60_000)).status, 'lost');
        await assert.rejects(() => adminB.facade.refreshStatus(), /coordinator-already-running/);
        await assert.rejects(() => adminB.applyConfig({ enabled: false }), (e) => e?.code === 'cluster_busy');
        await assert.rejects(() => adminB.applyConfig({ enabled: false }, { force: true }), (e) => e?.code === 'cluster_busy');

        assert.deepEqual(recordedHits, [], `failed-boot B MUST make ZERO HTTP calls to A, saw: ${JSON.stringify(recordedHits)}`);
        recordTraffic = false;

        // A's lease MUST still be live, count === 1, and renew cleanly!
        const aStatus = await adminA.facade.refreshStatus();
        assert.equal(aStatus.leases.length, 1);
        assert.equal(aStatus.leases[0].leaseId, leaseIdA);
        assert.equal((await adminA.facade.renew(leaseIdA, 120_000)).status, 'renewed');
        holdA.release();
        assert.equal((await adminA.facade.release(leaseIdA)).status, 'released');
      } finally {
        recordTraffic = false;
        await adminB.stop();
        await adminA.stop();
        await sB.close();
        await sA.close();
      }
    }

    // 2) Different empty stateFile + SAME port + identical fixed instanceId (EADDRINUSE):
    //    B makes ZERO HTTP calls to A, yet unlocked empty B can still repair its port cleanly!
    //    Plus pure `client` control continues to talk to A normally.
    {
      const dir = path.join(root, 'port-conflict-plus-client');
      fs.mkdirSync(dir, { recursive: true });
      const [portA, freePortB] = [await pickFreePort(), await pickFreePort()];
      const cfgA = path.join(dir, 'a.json');
      const cfgB = path.join(dir, 'b.json');
      const cfgClient = path.join(dir, 'c.json');
      fs.writeFileSync(cfgA, JSON.stringify({
        enabled: true, role: 'both', instanceId: 'fixed-inst-2', machineId: 'm1', userId: 'u1', token: 'tok-p2',
        devices: [{ id: 'gpu0', model: 'fake', memoryMiB: 1024 }],
        listen: { host: '127.0.0.1', port: portA }, claimDir: path.join(dir, 'ca'), stateFile: path.join(dir, 'state-a.json'),
        heartbeatMs: 60_000, leaseTtlMs: 120_000,
      }));
      fs.writeFileSync(cfgB, JSON.stringify({
        enabled: true, role: 'both', instanceId: 'fixed-inst-2', machineId: 'm2', userId: 'u1', token: 'tok-p2',
        devices: [{ id: 'gpu0', model: 'fake', memoryMiB: 1024 }],
        listen: { host: '127.0.0.1', port: portA }, claimDir: path.join(dir, 'cb'), stateFile: path.join(dir, 'state-b.json'),
        heartbeatMs: 60_000, leaseTtlMs: 120_000,
      }));
      fs.writeFileSync(cfgClient, JSON.stringify({
        enabled: true, role: 'client', instanceId: 'pure-client-1', machineId: 'm-client', userId: 'u2', token: 'tok-p2',
        devices: [{ id: 'gpu0', model: 'fake', memoryMiB: 1024 }],
        url: `http://127.0.0.1:${portA}`, claimDir: path.join(dir, 'cc'),
        heartbeatMs: 60_000, leaseTtlMs: 120_000,
      }));

      const sA = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'ad.json')), makeKernelConfig(path.join(dir, 'ak'))));
      const sB = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'bd.json')), makeKernelConfig(path.join(dir, 'bk'))));
      const sC = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'cd.json')), makeKernelConfig(path.join(dir, 'ck'))));
      const adminA = createClusterAdmin({ ctx: {}, store: sA, configPath: cfgA, logger: { info() {}, warn() {} } });
      const adminB = createClusterAdmin({ ctx: {}, store: sB, configPath: cfgB, logger: { info() {}, warn() {} } });
      const adminC = createClusterAdmin({ ctx: {}, store: sC, configPath: cfgClient, logger: { info() {}, warn() {} } });
      let recordPortAHits = false;
      const portAHits = [];
      globalThis.fetch = async (...args) => {
        const url = new URL(typeof args[0] === 'string' ? args[0] : args[0].url);
        if (url.hostname !== '127.0.0.1') throw new Error('local loopback only');
        if (recordPortAHits && Number(url.port) === portA) portAHits.push(`${args[1]?.method ?? 'GET'} ${url.pathname}`);
        return origFetch(...args);
      };
      try {
        await adminA.boot();
        const acqA = await adminA.facade.acquire({
          requestId: 'a-port-1', projectId: 'p', nodeId: 'n1', amount: 1, machines: 1, placement: 'local', ttlMs: 120_000,
        });
        assert.equal(acqA.status, 'granted');

        recordPortAHits = true;
        await adminB.boot();
        assert.equal(adminB.getConfigPayload().status.blocked, true);
        assert.equal((await adminB.facade.releaseAllMine()).blocked, true);
        // Idle unlocked empty port-conflict B repairs cleanly to freePortB with ZERO HTTP traffic to portA!
        const repairedB = await adminB.applyConfig({ listen: { host: '127.0.0.1', port: freePortB } });
        assert.equal(repairedB.status.enabled, true);
        assert.equal(repairedB.status.connected, true);
        assert.deepEqual(portAHits, [], `port-conflict B must make ZERO HTTP calls to A, saw: ${JSON.stringify(portAHits)}`);
        recordPortAHits = false;

        // A's lease is untouched, and pure client C works normally against A.
        assert.equal((await adminA.facade.refreshStatus()).leases.length, 1);
        await adminC.boot();
        const acqC = await adminC.facade.acquire({
          requestId: 'c-1', projectId: 'pc', nodeId: 'nc', amount: 1, machines: 1, placement: 'local', ttlMs: 120_000,
        });
        assert.equal(acqC.status, 'granted');
        assert.equal((await adminC.facade.release(acqC.lease.leaseId)).status, 'released');
        assert.equal((await adminA.facade.release(acqA.lease.leaseId)).status, 'released');
      } finally {
        recordPortAHits = false;
        await adminC.stop();
        await adminB.stop();
        await adminA.stop();
        await sC.close();
        await sB.close();
        await sA.close();
      }
    }
  } finally {
    globalThis.fetch = origFetch;
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1ax (Batch 3c-1-r12 #3 — P1): Nested coordinator state validation rejects
// missing/empty/non-array/mismatched `lease.deviceIds` vs `lease.machines`,
// plus null/invalid nested `leases`, `queue`, and `machines` entries without
// overwriting disk or granting GPUs; valid legacy, valid full, and ENOENT
// controls work normally.
// ---------------------------------------------------------------------------
test('T1ax. Coordinator rejects nested malformed leases/queue/machines state files fail-closed while preserving valid legacy, valid full, and ENOENT controls', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r12-t1ax-'));
  const origFetch = globalThis.fetch;
  const pickFreePort = async () => {
    const probe = net.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    return port;
  };
  try {
    globalThis.fetch = async (...args) => {
      const url = new URL(typeof args[0] === 'string' ? args[0] : args[0].url);
      if (url.hostname !== '127.0.0.1') throw new Error('local loopback only');
      return origFetch(...args);
    };
    const future = Date.now() + 300_000;
    const malformedCases = [
      ['missing-deviceIds', {
        version: 1, clusterId: 'default', machines: {}, queue: [], usage: {},
        leases: { l1: { leaseId: 'l1', holderId: 'ext', machineId: 'owner', machines: [{ machineId: 'owner', deviceIds: ['owner:gpu0'] }], expiresAt: future } },
      }],
      ['empty-deviceIds', {
        version: 1, clusterId: 'default', machines: {}, queue: [], usage: {},
        leases: { l1: { leaseId: 'l1', holderId: 'ext', machineId: 'owner', deviceIds: [], machines: [{ machineId: 'owner', deviceIds: ['owner:gpu0'] }], expiresAt: future } },
      }],
      ['string-deviceIds', {
        version: 1, clusterId: 'default', machines: {}, queue: [], usage: {},
        leases: { l1: { leaseId: 'l1', holderId: 'ext', machineId: 'owner', deviceIds: 'owner:gpu0', machines: [{ machineId: 'owner', deviceIds: ['owner:gpu0'] }], expiresAt: future } },
      }],
      ['mismatched-machines-vs-deviceIds', {
        version: 1, clusterId: 'default', machines: {}, queue: [], usage: {},
        leases: { l1: { leaseId: 'l1', holderId: 'ext', machineId: 'owner', deviceIds: ['owner:gpu1'], machines: [{ machineId: 'owner', deviceIds: ['owner:gpu0'] }], expiresAt: future } },
      }],
      ['null-lease-entry', {
        version: 1, clusterId: 'default', machines: {}, queue: [], usage: {},
        leases: { bad: null },
      }],
      ['null-queue-entry', {
        version: 1, clusterId: 'default', machines: {}, leases: {}, usage: {},
        queue: [null],
      }],
      ['null-machine-entry', {
        version: 1, clusterId: 'default', leases: {}, queue: [], usage: {},
        machines: { owner: null },
      }],
      ['machine-missing-devices', {
        version: 1, clusterId: 'default', leases: {}, queue: [], usage: {},
        machines: { owner: { machineId: 'owner' } },
      }],
    ];

    for (const [label, obj] of malformedCases) {
      const dir = path.join(root, `bad-${label}`);
      fs.mkdirSync(dir, { recursive: true });
      const port = await pickFreePort();
      const stateFile = path.join(dir, 'state.json');
      const configPath = path.join(dir, 'cluster.json');
      const rawText = JSON.stringify(obj);
      fs.writeFileSync(stateFile, rawText, 'utf8');
      fs.writeFileSync(configPath, JSON.stringify({
        enabled: true, role: 'both', instanceId: `inst-${label}`, machineId: 'owner', userId: 'u1', token: 'tok-n',
        devices: [{ id: 'gpu0', model: 'fake', memoryMiB: 1024 }],
        listen: { host: '127.0.0.1', port }, claimDir: dir, stateFile,
        heartbeatMs: 60_000, leaseTtlMs: 120_000,
      }));
      const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'd.json')), makeKernelConfig(dir)));
      const admin = createClusterAdmin({ ctx: {}, store: s, configPath, logger: { info() {}, warn() {} } });
      try {
        await admin.boot();
        const st = admin.getConfigPayload().status;
        assert.equal(st.blocked, true, `${label}: must fail closed with blocked=true`);
        assert.equal(st.connected, false);
        await assert.rejects(
          () => admin.facade.acquire({ requestId: `r-${label}`, projectId: 'p', nodeId: 'n1', amount: 1, machines: 1, placement: 'local', ttlMs: 60_000 }),
          /corrupt-cluster-state/,
          `${label}: acquire must reject fail-closed`,
        );
        await assert.rejects(() => origFetch(`http://127.0.0.1:${port}/health`), `${label}: HTTP server must not start`);
        await assert.rejects(() => admin.applyConfig({ enabled: false }), (e) => e?.code === 'cluster_busy');
        await assert.rejects(() => admin.applyConfig({ enabled: false }, { force: true }), (e) => e?.code === 'cluster_busy');
        assert.equal(fs.readFileSync(stateFile, 'utf8'), rawText, `${label}: disk state must stay byte-for-byte unchanged`);
      } finally { await admin.stop(); await s.close(); }
    }

    // Positive controls: valid legacy lease (no `machines`), valid full lease (matching `machines`), and ENOENT
    const validControls = [
      ['valid-legacy', JSON.stringify({
        version: 1, clusterId: 'default', machines: {}, queue: [], usage: {},
        leases: { l1: { leaseId: 'l1', requestId: 'req-leg', holderId: 'ext', machineId: 'owner', deviceIds: ['owner:gpu0'], expiresAt: future } },
      }), 'queued'],
      ['valid-full', JSON.stringify({
        version: 1, clusterId: 'default', machines: {}, queue: [], usage: {},
        leases: {
          l1: {
            leaseId: 'l1', requestId: 'req-full', holderId: 'ext', machineId: 'owner',
            deviceIds: ['owner:gpu0'], machines: [{ machineId: 'owner', deviceIds: ['owner:gpu0'] }],
            expiresAt: future,
          },
        },
      }), 'queued'],
      ['enoent', null, 'granted'],
    ];
    for (const [label, payload, expectedStatus] of validControls) {
      const dir = path.join(root, `ok-${label}`);
      fs.mkdirSync(dir, { recursive: true });
      const port = await pickFreePort();
      const stateFile = path.join(dir, 'state.json');
      const configPath = path.join(dir, 'cluster.json');
      if (payload !== null) fs.writeFileSync(stateFile, payload, 'utf8');
      fs.writeFileSync(configPath, JSON.stringify({
        enabled: true, role: 'both', instanceId: `inst-${label}`, machineId: 'owner', userId: 'u1', token: 'tok-ok',
        devices: [{ id: 'gpu0', model: 'fake', memoryMiB: 1024 }],
        listen: { host: '127.0.0.1', port }, claimDir: dir, stateFile,
        heartbeatMs: 60_000, leaseTtlMs: 120_000,
      }));
      const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'd.json')), makeKernelConfig(dir)));
      const admin = createClusterAdmin({ ctx: {}, store: s, configPath, logger: { info() {}, warn() {} } });
      try {
        await admin.boot();
        assert.equal(admin.getConfigPayload().status.blocked, false);
        assert.equal(admin.getConfigPayload().status.connected, true);
        const acq = await admin.facade.acquire({
          requestId: `r-ok-${label}`, projectId: 'p', nodeId: 'n1', amount: 1, machines: 1, placement: 'local', ttlMs: 60_000,
        });
        assert.equal(acq.status, expectedStatus, `${label}: expected ${expectedStatus}`);
        if (acq.status === 'granted') {
          assert.equal((await admin.facade.release(acq.lease.leaseId)).status, 'released');
        }
      } finally { await admin.stop(); await s.close(); }
    }
  } finally {
    globalThis.fetch = origFetch;
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1ay (Batch 3c-1-r12 #4 — P1): Blocked embedded cluster (e.g. corrupt JSON)
// fails locally via `preflightAcquire()` AND via unforgeable local Symbol
// unwind in the mid-`markExternal` race with ZERO HTTP `/v1/acquire`, leaving
// `slotsUsed === 0` and `hostBudgetReservation === undefined`, so fixing
// `stateFile` to valid empty JSON allows BOTH regular & forced `applyConfig`
// immediately; bare throw & remote-JSON non-bypass controls stay intact.
// ---------------------------------------------------------------------------
test('T1ay. Blocked embedded cluster fails locally without leaking external-pending across preflight and mid-markExternal races so state repair unblocks reconfig immediately', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r12-t1ay-'));
  const origFetch = globalThis.fetch;
  const pickFreePort = async () => {
    const probe = net.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    return port;
  };
  try {
    for (const repairMode of ['regular-reconfig', 'force-disable']) {
      const dir = path.join(root, repairMode);
      fs.mkdirSync(dir, { recursive: true });
      const port = await pickFreePort();
      const stateFile = path.join(dir, 'state.json');
      const configPath = path.join(dir, 'cluster.json');
      fs.writeFileSync(stateFile, '{corrupt json!!!', 'utf8');
      fs.writeFileSync(configPath, JSON.stringify({
        enabled: true, role: 'both', instanceId: `inst-${repairMode}`, machineId: 'owner', userId: 'u1', token: 'tok-blk',
        devices: [{ id: 'gpu0', model: 'fake', memoryMiB: 1024 }],
        listen: { host: '127.0.0.1', port }, claimDir: dir, stateFile,
        heartbeatMs: 60_000, leaseTtlMs: 120_000,
      }));
      let acquireHttpHits = 0;
      globalThis.fetch = async (...args) => {
        const url = new URL(typeof args[0] === 'string' ? args[0] : args[0].url);
        if (url.hostname !== '127.0.0.1') throw new Error('local loopback only');
        if (url.pathname === '/v1/acquire') acquireHttpHits += 1;
        return origFetch(...args);
      };
      const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'd.json')), makeKernelConfig(dir)));
      const k = createKernel({ store: s });
      await k.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30 },
      }), { actor: SYSTEM, mutations: [nodeCreate('n1', 'p', { needs: { gpu: 1 }, timeboxMs: 60_000 })] });
      k.load('p');
      const readNode = (p, n) => s.getNode(p, n);
      const budget = createHostBudget({
        readNode, readProject: (p) => s.getProject(p), readNodes: (p) => s.listNodes(p),
        commitReservation: createHostBudgetWriter({ store: s, kernel: k }),
      });
      const admin = createClusterAdmin({ ctx: {}, store: s, configPath, logger: { info() {}, warn() {} } });
      try {
        await admin.boot();
        assert.equal(admin.getConfigPayload().status.blocked, true);
        assert.equal(admin.facade.isBlocked(), true);

        const raw = createClusterBroker({ cluster: admin.facade });
        const broker = createBudgetBroker({ raw, budget, readNode });
        const brokers = new Map([['cluster', broker]]);
        const hostAdmission = createHostAdmission({
          store: s, kernel: k, budget, brokersFor: async () => brokers,
          start: async () => { throw new Error('must not start'); },
        });

        // 1) Normal `HostAdmission.request` path -> blocked in `preflightAcquire()`, 0 HTTP, 0 slots, no reservation!
        const res1 = await hostAdmission.request('p', 'n1');
        assert.equal(res1.startOutcome.status, 'held');
        assert.equal(acquireHttpHits, 0);
        assert.equal(budget.snapshot('p').slotsUsed, 0);
        assert.equal(s.getNode('p', 'n1').hostBudgetReservation, undefined);

        // 2) Mid-`markExternal` race path: bypass preflight so `budget.reserve` + `budget.markExternal`
        //    succeed before `raw.acquire` invokes blocked `admin.facade.acquire` -> MUST unwind via
        //    unforgeable `CLUSTER_NO_EXTERNAL_EFFECT` Symbol!
        const rawBypassPreflight = { ...raw, preflightAcquire: () => null };
        const raceBroker = createBudgetBroker({ raw: rawBypassPreflight, budget, readNode });
        const raceAns = await raceBroker.acquire({ requestId: 'race-blk', projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000 });
        assert.equal(raceAns.status, 'denied');
        assert.equal(acquireHttpHits, 0);
        assert.equal(budget.snapshot('p').slotsUsed, 0, 'mid-markExternal blocked acquire must unwind external-pending');
        assert.equal(s.getNode('p', 'n1').hostBudgetReservation, undefined);

        // 3) Bare `admin.facade.acquire` still rejects with /corrupt-cluster-state/ (T1as contract preserved).
        await assert.rejects(
          () => admin.facade.acquire({ requestId: 'bare-blk', projectId: 'p', nodeId: 'n1', amount: 1, machines: 1, placement: 'local', ttlMs: 60_000 }),
          /corrupt-cluster-state/,
        );

        // 4) Repair `stateFile` on disk to valid empty JSON -> BOTH regular and force `applyConfig` succeed immediately!
        fs.writeFileSync(stateFile, JSON.stringify({ version: 1, clusterId: 'default', machines: {}, leases: {}, queue: [], usage: {} }));
        if (repairMode === 'regular-reconfig') {
          const applied = await admin.applyConfig({ heartbeatMs: 11_000 });
          assert.equal(applied.status.enabled, true);
          assert.equal(applied.status.blocked, false);
          assert.equal(applied.status.connected, true);
          assert.equal(applied.config.heartbeatMs, 11_000);
        } else {
          const disabled = await admin.applyConfig({ enabled: false }, { force: true });
          assert.equal(disabled.config.enabled, false);
          assert.equal(admin.facade.enabled, false);
        }
      } finally { await admin.stop(); k.dispose(); await s.close(); }
    }

    // 5) Remote-JSON non-bypass control: remote HTTP returning `{ status: 'denied', reason: 'corrupt-cluster-state' }`
    //    or HTTP 503 with matching text (WITHOUT the module Symbol) MUST STILL hold `external-pending`!
    for (const remoteCase of ['remote-json-denied', 'remote-503-text']) {
      const dir = path.join(root, `neg-${remoteCase}`);
      fs.mkdirSync(dir, { recursive: true });
      const configPath = path.join(dir, 'client.json');
      fs.writeFileSync(configPath, JSON.stringify({
        enabled: true, role: 'client', instanceId: `c-${remoteCase}`, machineId: 'm1', userId: 'u1', token: 'tok-rem',
        devices: [{ id: 'g0' }], url: 'http://a.invalid', claimDir: dir,
      }));
      globalThis.fetch = async (url) => {
        const parsed = new URL(url);
        if (parsed.pathname === '/v1/acquire') {
          if (remoteCase === 'remote-json-denied') {
            return Response.json({ ok: true, data: { status: 'denied', reason: 'corrupt-cluster-state' } });
          }
          return Response.json({ ok: false, error: { code: 'corrupt-cluster-state' } }, { status: 503 });
        }
        return Response.json({ ok: true, data: {} });
      };
      const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'd.json')), makeKernelConfig(dir)));
      const k = createKernel({ store: s });
      await k.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30 },
      }), { actor: SYSTEM, mutations: [nodeCreate('n1', 'p', { needs: { gpu: 1 } })] });
      k.load('p');
      const readNode = (p, n) => s.getNode(p, n);
      const budget = createHostBudget({
        readNode, readProject: (p) => s.getProject(p), readNodes: (p) => s.listNodes(p),
        commitReservation: createHostBudgetWriter({ store: s, kernel: k }),
      });
      const admin = createClusterAdmin({ ctx: {}, store: s, configPath });
      try {
        await admin.boot();
        const raw = createClusterBroker({ cluster: admin.facade });
        const broker = createBudgetBroker({ raw, budget, readNode });
        const ans = await broker.acquire({ requestId: `r-${remoteCase}`, projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000 });
        assert.notEqual(ans.status, 'granted');
        assert.equal(budget.snapshot('p').slotsUsed, 1, `${remoteCase}: remote reply MUST retain external-pending`);
        assert.equal(s.getNode('p', 'n1').hostBudgetReservation?.state, 'external-pending');
      } finally { await admin.stop(); k.dispose(); await s.close(); }
    }
  } finally {
    globalThis.fetch = origFetch;
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1az (Batch 3c-1-r12 #5 — P1): `reconcilePendingRequest` validates EVERY
// entry in BOTH `snap.leases` and `snap.queue` BEFORE any decision or side
// effect (`adoptLeaseOrigin` / `granted.set`), failing closed (`unknown`) on
// incomplete lease/queue entries and lease+queue conflicts without premature
// registration or release; healthy `absent` and unique exact match controls
// converge cleanly.
// ---------------------------------------------------------------------------
test('T1az. Pending-request reconciliation rejects incomplete lease/queue entries and lease+queue conflicts without premature registration while healthy absent and exact-match controls settle', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r12-t1az-'));
  const origFetch = globalThis.fetch;
  try {
    const dir = path.join(root, 'reconcile-validation');
    fs.mkdirSync(dir, { recursive: true });
    const configPath = path.join(dir, 'client.json');
    const instId = 'c-t1az';
    fs.writeFileSync(configPath, JSON.stringify({
      enabled: true, role: 'client', instanceId: instId, machineId: 'm1', userId: 'u1', token: 'tok-az',
      devices: [{ id: 'g0' }], url: 'http://a.invalid', claimDir: dir,
    }));

    const serverLeases = new Map();
    let statusPayloadFactory = null;
    let releaseCalls = 0;
    let capturedReqId = null;
    globalThis.fetch = async (url, opts) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/v1/acquire') {
        const body = opts?.body ? JSON.parse(opts.body) : {};
        capturedReqId = body.requestId;
        serverLeases.set('ghost-az', {
          leaseId: 'ghost-az', requestId: body.requestId, holderId: instId,
          projectId: body.projectId, nodeId: body.nodeId, machineId: 'm1', deviceIds: ['g0'],
        });
        return Response.json({ ok: false, error: { code: 'coordinator-draining' } }, { status: 503 });
      }
      if (parsed.pathname === '/v1/status') {
        return Response.json({ ok: true, data: statusPayloadFactory() });
      }
      if (parsed.pathname === '/v1/release') {
        releaseCalls += 1;
        const body = opts?.body ? JSON.parse(opts.body) : {};
        const had = serverLeases.delete(body.leaseId);
        return Response.json({ ok: true, data: { status: 'released', already: !had } });
      }
      return Response.json({ ok: true, data: {} });
    };

    const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'd.json')), makeKernelConfig(dir)));
    const k = createKernel({ store: s });
    await k.executor.bootstrapProject('p', baseProject('p', {
      config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30 },
    }), { actor: SYSTEM, mutations: [nodeCreate('n1', 'p', { needs: { gpu: 1 } })] });
    k.load('p');
    const readNode = (p, n) => s.getNode(p, n);
    const budget = createHostBudget({
      readNode, readProject: (p) => s.getProject(p), readNodes: (p) => s.listNodes(p),
      commitReservation: createHostBudgetWriter({ store: s, kernel: k }),
    });
    const admin = createClusterAdmin({ ctx: {}, store: s, configPath });
    try {
      await admin.boot();
      const raw = createClusterBroker({ cluster: admin.facade });
      const broker = createBudgetBroker({ raw, budget, readNode });

      const acq = await broker.acquire({ requestId: 'req-az-1', projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000 });
      assert.notEqual(acq.status, 'granted');
      assert.equal(budget.snapshot('p').slotsUsed, 1);
      assert.equal(serverLeases.size, 1);

      const exactLease = serverLeases.get('ghost-az');
      const badSnapshots = [
        ['incomplete-lease-only-id', () => ({ coordinator: true, draining: false, clusterId: 'default', leases: [{ leaseId: 'ghost-az' }], queue: [] })],
        ['incomplete-holder-lease', () => ({ coordinator: true, draining: false, clusterId: 'default', leases: [{ leaseId: 'ghost-az', holderId: instId, requestId: 'other-req' }], queue: [] })],
        ['incomplete-queue-entry', () => ({ coordinator: true, draining: false, clusterId: 'default', leases: [], queue: [{ requestId: 'q-missing-holder' }] })],
        ['lease-and-queue-conflict', () => ({
          coordinator: true, draining: false, clusterId: 'default',
          leases: [exactLease],
          queue: [{ requestId: capturedReqId, holderId: instId, projectId: 'p', nodeId: 'n1' }],
        })],
        ['exact-lease-plus-malformed-queue', () => ({
          coordinator: true, draining: false, clusterId: 'default',
          leases: [exactLease],
          queue: [{ requestId: 'q-incomplete' }],
        })],
      ];

      for (const [label, factory] of badSnapshots) {
        statusPayloadFactory = factory;
        const swept = await broker.releaseOrphans();
        assert.deepEqual(swept, [], `${label}: must fail closed and return []`);
        assert.equal(releaseCalls, 0, `${label}: must issue 0 release calls`);
        assert.equal(broker.snapshot().length, 0, `${label}: must not prematurely register lease in broker`);
        assert.equal(admin.facade.leaseOriginOf('ghost-az'), null, `${label}: must not prematurely adoptLeaseOrigin`);
        assert.equal(budget.snapshot('p').slotsUsed, 1, `${label}: must keep slotsUsed === 1`);
        assert.equal(s.getNode('p', 'n1').hostBudgetReservation?.state, 'external-pending');
        assert.equal(serverLeases.size, 1, `${label}: coordinator must retain 1 lease`);
      }

      // Healthy control 1: unique exact match with clean empty queue -> settles cleanly!
      statusPayloadFactory = () => ({ coordinator: true, draining: false, clusterId: 'default', leases: [exactLease], queue: [] });
      const recovered = await broker.releaseOrphans();
      assert.equal(recovered.length, 1);
      assert.equal(releaseCalls, 1);
      assert.equal(serverLeases.size, 0);
      assert.equal(budget.snapshot('p').slotsUsed, 0);
      assert.equal(s.getNode('p', 'n1').hostBudgetReservation, undefined);
    } finally { await admin.stop(); k.dispose(); await s.close(); }

    // Healthy control 2: clean `absent` proof clears external-pending and drops slotsUsed to 0.
    {
      const dir2 = path.join(root, 'absent-control');
      fs.mkdirSync(dir2, { recursive: true });
      const cfg2 = path.join(dir2, 'client.json');
      fs.writeFileSync(cfg2, JSON.stringify({
        enabled: true, role: 'client', instanceId: 'c-az-absent', machineId: 'm1', userId: 'u1', token: 'tok-az',
        devices: [{ id: 'g0' }], url: 'http://a.invalid', claimDir: dir2,
      }));
      globalThis.fetch = async (url) => {
        const parsed = new URL(url);
        if (parsed.pathname === '/v1/acquire') {
          return Response.json({ ok: false, error: { code: 'coordinator-draining' } }, { status: 503 });
        }
        if (parsed.pathname === '/v1/status') {
          return Response.json({ ok: true, data: { coordinator: true, draining: false, clusterId: 'default', leases: [], queue: [] } });
        }
        return Response.json({ ok: true, data: {} });
      };
      const s2 = await openStore(storeContext(createJsonFileDomain(path.join(dir2, 'd.json')), makeKernelConfig(dir2)));
      const k2 = createKernel({ store: s2 });
      await k2.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30 },
      }), { actor: SYSTEM, mutations: [nodeCreate('n1', 'p', { needs: { gpu: 1 } })] });
      k2.load('p');
      const readNode = (p, n) => s2.getNode(p, n);
      const budget = createHostBudget({
        readNode, readProject: (p) => s2.getProject(p), readNodes: (p) => s2.listNodes(p),
        commitReservation: createHostBudgetWriter({ store: s2, kernel: k2 }),
      });
      const admin2 = createClusterAdmin({ ctx: {}, store: s2, configPath: cfg2 });
      try {
        await admin2.boot();
        const raw = createClusterBroker({ cluster: admin2.facade });
        const broker = createBudgetBroker({ raw, budget, readNode });
        await broker.acquire({ requestId: 'req-az-abs', projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000 });
        assert.equal(budget.snapshot('p').slotsUsed, 1);
        const swept = await broker.releaseOrphans();
        assert.equal(swept.length, 1);
        assert.equal(budget.snapshot('p').slotsUsed, 0);
        assert.equal(s2.getNode('p', 'n1').hostBudgetReservation, undefined);
      } finally { await admin2.stop(); k2.dispose(); await s2.close(); }
    }
  } finally {
    globalThis.fetch = origFetch;
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1ba (Batch 3c-1-r12 #6 — P1): Transient `/v1/release` failure after 503
// ghost-lease recovery (leaving `planned + bound`) retries cleanly via
// `pumpLeases()`, `releaseOrphans()`, `HostAdmission.request()`, and direct
// `broker.acquire()` once transport recovers; negative controls prove owner
// changes/starts refuse reclaim and ordinary granted-awaiting-start `bound`
// leases are NEVER reclaimed by `pumpLeases()` or `releaseOrphans()`.
// ---------------------------------------------------------------------------
test('T1ba. Transient release failure after 503 ghost-lease recovery retries cleanly via pumpLeases, releaseOrphans, and acquire while protecting started/changed owners and ordinary bound leases', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r12-t1ba-'));
  const origFetch = globalThis.fetch;
  try {
    const buildRetryHarness = async (label, { extraNodes = [] } = {}) => {
      const dir = path.join(root, label);
      fs.mkdirSync(dir, { recursive: true });
      const configPath = path.join(dir, 'client.json');
      const instId = `c-ba-${label}`;
      fs.writeFileSync(configPath, JSON.stringify({
        enabled: true, role: 'client', instanceId: instId, machineId: 'm1', userId: 'u1', token: 'tok-ba',
        devices: [{ id: 'g0' }], url: 'http://a.invalid', claimDir: dir,
      }));
      const serverLeases = new Map();
      let seq = 0;
      let spoof503AfterGrant = false;
      let failRelease = false;
      let releaseAttempts = 0;
      globalThis.fetch = async (url, opts) => {
        const parsed = new URL(url);
        const body = opts?.body ? JSON.parse(opts.body) : {};
        if (parsed.pathname === '/v1/acquire') {
          seq += 1;
          const lease = {
            leaseId: `lease-ba-${seq}`, requestId: body.requestId, holderId: instId,
            projectId: body.projectId, nodeId: body.nodeId, machineId: 'm1', deviceIds: ['g0'],
          };
          serverLeases.set(lease.leaseId, lease);
          if (spoof503AfterGrant) {
            return Response.json({ ok: false, error: { code: 'coordinator-draining' } }, { status: 503 });
          }
          return Response.json({ ok: true, data: { status: 'granted', lease } });
        }
        if (parsed.pathname === '/v1/status') {
          return Response.json({
            ok: true,
            data: { coordinator: true, draining: false, clusterId: 'default', leases: [...serverLeases.values()], queue: [] },
          });
        }
        if (parsed.pathname === '/v1/release') {
          releaseAttempts += 1;
          if (failRelease) return Response.json({ ok: false, error: { code: 'transient-error' } }, { status: 500 });
          const had = serverLeases.delete(body.leaseId);
          return Response.json({ ok: true, data: { status: 'released', already: !had } });
        }
        return Response.json({ ok: true, data: {} });
      };
      const s = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'd.json')), makeKernelConfig(dir)));
      const k = createKernel({ store: s });
      await k.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30 },
      }), {
        actor: SYSTEM,
        mutations: [
          nodeCreate('n1', 'p', { needs: { gpu: 1 }, timeboxMs: 60_000 }),
          ...extraNodes.map((nid) => nodeCreate(nid, 'p', { needs: { gpu: 1 }, timeboxMs: 60_000 })),
        ],
      });
      k.load('p');
      const readNode = (p, n) => s.getNode(p, n);
      const budget = createHostBudget({
        readNode, readProject: (p) => s.getProject(p), readNodes: (p) => s.listNodes(p),
        commitReservation: createHostBudgetWriter({ store: s, kernel: k }),
      });
      const admin = createClusterAdmin({ ctx: {}, store: s, configPath });
      await admin.boot();
      const raw = createClusterBroker({ cluster: admin.facade });
      const broker = createBudgetBroker({ raw, budget, readNode });
      const brokers = new Map([['cluster', broker]]);
      const launched = [];
      const hostAdmission = createHostAdmission({ cluster: admin.facade,
        store: s, kernel: k, budget, brokersFor: async () => brokers,
        start: async (pid, nid, opts) => {
          launched.push({ pid, nid, leaseId: opts.lease?.leaseId });
          return { startOutcome: { status: 'started', attempt: 1, sessionId: `sess-${nid}` } };
        },
      });
      return {
        s, k, budget, admin, raw, broker, brokers, hostAdmission, serverLeases, launched,
        setSpoof503: (v) => { spoof503AfterGrant = v; },
        setFailRelease: (v) => { failRelease = v; },
        getReleaseAttempts: () => releaseAttempts,
        resetReleaseAttempts: () => { releaseAttempts = 0; },
        async close() { await admin.stop(); k.dispose(); await s.close(); },
      };
    };

    // 1) Recovery via `pumpLeases()`, followed by clean `HostAdmission.request()` launch:
    {
      const h = await buildRetryHarness('pump-leases');
      try {
        h.setSpoof503(true);
        const r1 = await h.hostAdmission.request('p', 'n1');
        assert.equal(r1.startOutcome.status, 'held');
        assert.equal(h.serverLeases.size, 1);
        assert.equal(h.budget.snapshot('p').slotsUsed, 1);
        assert.equal(h.s.getNode('p', 'n1').hostBudgetReservation?.state, 'external-pending');

        // 1st reconcile finds the ghost lease, binds it (`planned + bound`), and `/v1/release` fails transiently!
        h.setFailRelease(true);
        assert.deepEqual(await h.broker.releaseOrphans(), []);
        assert.equal(h.getReleaseAttempts(), 1);
        assert.equal(h.s.getNode('p', 'n1').hostBudgetReservation?.state, 'bound');
        assert.equal(h.s.getNode('p', 'n1').hostBudgetReservation?.bound?.attempt, undefined);
        assert.equal(h.budget.snapshot('p').slotsUsed, 1);
        assert.equal(h.serverLeases.size, 1);

        // Transport recovers -> `pumpLeases()` retries release + finalize and clears BOTH Host slot & coordinator lease!
        h.setFailRelease(false);
        h.setSpoof503(false);
        await h.hostAdmission.pumpLeases();
        assert.equal(h.getReleaseAttempts(), 2);
        assert.equal(h.serverLeases.size, 0, 'coordinator ghost lease must be released on retry');
        assert.equal(h.budget.snapshot('p').slotsUsed, 0, 'Host slot must return to 0');
        assert.equal(h.s.getNode('p', 'n1').hostBudgetReservation, undefined);

        // Subsequent request succeeds and launches cleanly!
        const r2 = await h.hostAdmission.request('p', 'n1');
        assert.equal(r2.startOutcome.status, 'started');
        assert.equal(h.launched.length, 1);
        assert.equal(h.serverLeases.size, 1);
      } finally { await h.close(); }
    }

    // 2) Recovery via direct `broker.acquire()` for a sibling node `n2` in the same project:
    {
      const h = await buildRetryHarness('direct-acquire-sibling', { extraNodes: ['n2'] });
      try {
        h.setSpoof503(true);
        await h.broker.acquire({ requestId: 'ba-sib-1', projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000 });
        h.setFailRelease(true);
        assert.deepEqual(await h.broker.releaseOrphans(), []);
        assert.equal(h.s.getNode('p', 'n1').hostBudgetReservation?.state, 'bound');
        assert.equal(h.budget.snapshot('p').slotsUsed, 1);

        // Transport recovers -> direct `broker.acquire` for n2 reclaims n1's ghost lease and grants n2!
        h.setFailRelease(false);
        h.setSpoof503(false);
        const g2 = await h.broker.acquire({ requestId: 'ba-sib-2', projectId: 'p', nodeId: 'n2', amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000 });
        assert.equal(g2.status, 'granted');
        assert.equal(h.s.getNode('p', 'n1').hostBudgetReservation, undefined);
        assert.equal(h.serverLeases.size, 1);
        assert.equal([...h.serverLeases.keys()][0], g2.lease.leaseId);
      } finally { await h.close(); }
    }

    // 3) Negative control 1: if node acquires a claim / starts before retry, reclaim MUST refuse & disarm!
    {
      const h = await buildRetryHarness('owner-started-neg');
      try {
        h.setSpoof503(true);
        await h.broker.acquire({ requestId: 'ba-own-1', projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000 });
        h.setFailRelease(true);
        assert.deepEqual(await h.broker.releaseOrphans(), []);
        const ghostLeaseId = [...h.serverLeases.keys()][0];
        assert.equal(h.s.getNode('p', 'n1').hostBudgetReservation?.state, 'bound');

        // Owner changes: node acquires a durable claim on the lease (simulating launch progression).
        const curNode = h.s.getNode('p', 'n1');
        await h.k.executor.commit('p', {
          actor: SYSTEM,
          mutations: [{
            op: 'node.claim', nodeId: 'n1', basis: curNode.rev ?? 0,
            claim: { decisionId: 'dec-1', broker: 'cluster', leaseId: ghostLeaseId, at: Date.now() },
          }],
        });

        h.setFailRelease(false);
        h.resetReleaseAttempts();
        await h.hostAdmission.pumpLeases();
        assert.deepEqual(await h.broker.releaseOrphans(), []);
        assert.equal(h.getReleaseAttempts(), 0, 'claimed/started owner must NEVER be reclaimed');
        assert.equal(h.budget.snapshot('p').slotsUsed, 1);
        assert.equal(h.serverLeases.size, 1);
      } finally { await h.close(); }
    }

    // 4) Negative control 2: an ORDINARY granted-awaiting-start `bound` lease (NOT recovered from 503)
    //    MUST NEVER be reclaimed by `pumpLeases()` or `releaseOrphans()`, and still launches cleanly!
    {
      const h = await buildRetryHarness('ordinary-bound-neg');
      try {
        h.setSpoof503(false);
        const granted = await h.broker.acquire({ requestId: 'ba-ord-1', projectId: 'p', nodeId: 'n1', amount: 1, resources: { gpu: 1 }, walltimeMs: 60_000 });
        assert.equal(granted.status, 'granted');
        assert.equal(h.s.getNode('p', 'n1').status, 'planned');
        assert.equal(h.s.getNode('p', 'n1').hostBudgetReservation?.state, 'bound');
        assert.equal(h.s.getNode('p', 'n1').hostBudgetReservation?.bound?.attempt, undefined);
        assert.equal(h.budget.snapshot('p').slotsUsed, 1);
        assert.equal(h.serverLeases.size, 1);

        // Neither `pumpLeases()` nor `releaseOrphans()` may touch this ordinary granted `bound` lease!
        await h.hostAdmission.pumpLeases();
        assert.deepEqual(await h.broker.releaseOrphans(), []);
        assert.equal(h.getReleaseAttempts(), 0, 'ordinary granted bound lease must NEVER be reclaimed');
        assert.equal(h.budget.snapshot('p').slotsUsed, 1);
        assert.equal(h.serverLeases.size, 1);

        // Normal dispatch envelope launch proceeds cleanly using the untouched lease!
        const env = createDispatchEnvelope({
          projectId: 'p', executor: h.k.executor, projection: h.k.projection, brokers: h.brokers,
          launcher: {
            start: async (pid, nid, opts) => {
              h.launched.push({ pid, nid, leaseId: opts.lease?.leaseId });
              return { startOutcome: { status: 'started', attempt: 1, sessionId: 's-ord' } };
            },
          },
        });
        const sub = await env.submit(DISPATCHER, {
          kind: 'start', nodeId: 'n1', lease: granted.lease, basis: h.s.getNode('p', 'n1').rev ?? 0, reason: 'ordinary-start',
        });
        assert.equal(sub.ok, true);
        assert.equal(sub.startOutcome.status, 'started');
        assert.equal(h.launched.length, 1);
      } finally { await h.close(); }
    }
  } finally {
    globalThis.fetch = origFetch;
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1bb (Batch 3c-1-r13 #1 — P0): Cross-process stale-lock reclamation uses
// kernel-enforced mutual exclusion (no path-based unlink TOCTOU double-grant),
// and lost-authority coordinators immediately refuse HTTP writes & disk persist
// without touching foreign locks.
// ---------------------------------------------------------------------------
test('T1bb. Cross-process stale-lock reclamation prevents double writers under paused unlink interleaving and enforces lost-authority fencing', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r13-t1bb-'));
  const origFetch = globalThis.fetch;
  const pickFreePort = async () => {
    const probe = net.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    return port;
  };
  const postJson = async (url, token, body) => {
    const res = await origFetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  try {
    // 1) Real 2-process interleaved stale `.lock` + `.lock.reclaim` takeover:
    //    B pauses right BEFORE unlinking the stale `.reclaim` file while A attempts `start()`.
    //    A MUST be rejected immediately (never reaches unlink or serving), and ONLY B wins & grants `same:gpu0`.
    {
      const dir = path.join(root, 'two-proc-stale-reclaim');
      fs.mkdirSync(dir, { recursive: true });
      const stateFile = path.join(dir, 'ledger.json');
      const stale = JSON.stringify({ pid: 2147483647, coordinatorId: 'dead', lockOwnerId: 'abandoned' });
      fs.writeFileSync(`${stateFile}.lock`, stale, 'utf8');
      fs.writeFileSync(`${stateFile}.lock.reclaim`, stale, 'utf8');
      const clusterModuleUrl = new URL('../host/cluster.js', import.meta.url).href;
      const workerFile = path.join(dir, 'reclaim-worker.mjs');
      fs.writeFileSync(workerFile, `
        import fs from 'node:fs/promises';
        import { syncBuiltinESMExports } from 'node:module';
        import net from 'node:net';
        import path from 'node:path';
        import { once } from 'node:events';
        const [name, stateFile] = process.argv.slice(2);
        const lock = stateFile + '.lock';
        const origUnlink = fs.unlink;
        let paused = false;
        fs.unlink = async (p, ...args) => {
          if (!paused && p === (name === 'B' ? lock + '.reclaim' : lock)) {
            paused = true;
            process.send({ name, phase: 'before-unlink', file: path.basename(p) });
            await once(process, 'message');
          }
          return origUnlink.call(fs, p, ...args);
        };
        syncBuiltinESMExports();
        const getPort = async () => {
          const s = net.createServer();
          await new Promise((r) => s.listen(0, '127.0.0.1', r));
          const { port } = s.address();
          await new Promise((r) => s.close(r));
          return port;
        };
        const { createCoordinator, normalizeClusterConfig } = await import(${JSON.stringify(clusterModuleUrl)});
        const port = await getPort();
        const coord = createCoordinator({
          config: normalizeClusterConfig({
            enabled: true, role: 'both', listen: { host: '127.0.0.1', port },
            token: 'loopback-only', machineId: 'm', instanceId: name, coordinatorId: name,
          }, { stateFile }),
          stateFile,
        });
        const r = await coord.start();
        process.send({ name, phase: 'start', ...r, writeAuthority: coord.hasWriteAuthority });
        process.on('message', async (msg) => {
          if (msg === 'stop') { await coord.close(); process.disconnect(); return; }
          if (msg === 'check') {
            await coord.persist();
            process.send({ name, phase: 'check', write: coord.hasWriteAuthority, leases: coord.status().leases.map((x) => x.leaseId) });
          }
        });
      `, 'utf8');

      const kids = [];
      const launch = (name) => {
        const kid = spawn(process.execPath, [workerFile, name, stateFile], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
        kids.push(kid);
        return kid;
      };
      const recv = (kid) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('ipc timeout')), 5000);
        kid.once('message', (m) => { clearTimeout(timer); resolve(m); });
        kid.once('exit', (code) => { clearTimeout(timer); reject(new Error(`unexpected exit ${code}`)); });
      });
      try {
        const kidB = launch('B');
        const bp = await recv(kidB);
        assert.equal(bp.phase, 'before-unlink');
        assert.equal(bp.file, 'ledger.json.lock.reclaim');

        const kidA = launch('A');
        const ap = await recv(kidA);
        assert.equal(ap.phase, 'start', `A must immediately fail closed instead of reaching unlink: ${JSON.stringify(ap)}`);
        assert.equal(ap.ok, false);
        assert.match(String(ap.error), /coordinator-already-running/);
        assert.equal(ap.writeAuthority, false);

        const bStartPromise = recv(kidB);
        kidB.send('resume');
        const bStart = await bStartPromise;
        assert.equal(bStart.phase, 'start');
        assert.equal(bStart.ok, true);
        assert.equal(bStart.writeAuthority, true);

        const reg = await postJson(`${bStart.url}/v1/register`, 'loopback-only', {
          machineId: 'same', instanceId: 'B', devices: [{ id: 'same:gpu0', localId: '0', model: 'fake', memoryMiB: 1024 }],
        });
        assert.equal(reg.status, 200);
        const acq = await postJson(`${bStart.url}/v1/acquire`, 'loopback-only', {
          machineId: 'same', holderId: 'B', projectId: 'p', nodeId: 'nB', requestId: 'rB', amount: 1, ttlMs: 120_000,
        });
        assert.equal(acq.status, 200);
        assert.equal(acq.json?.data?.status, 'granted');

        const chkP = recv(kidB);
        kidB.send('check');
        const chk = await chkP;
        assert.equal(chk.write, true);
        assert.deepEqual(chk.leases, [acq.json.data.lease.leaseId]);
        assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(stateFile, 'utf8')).leases), [acq.json.data.lease.leaseId]);
        assert.equal(JSON.parse(fs.readFileSync(`${stateFile}.lock`, 'utf8')).coordinatorId, 'B');
        assert.equal(fs.existsSync(`${stateFile}.lock.reclaim`), false);
      } finally {
        for (const kid of kids) {
          if (kid.connected) {
            const exited = new Promise((r) => kid.once('exit', r));
            kid.send('stop');
            await Promise.race([exited, new Promise((r) => setTimeout(() => { kid.kill(); r(); }, 1500))]);
          }
        }
      }
    }

    // 2) Lost-authority fencing + normal sequential takeover control:
    {
      const dir = path.join(root, 'lost-authority-fence');
      fs.mkdirSync(dir, { recursive: true });
      const stateFile = path.join(dir, 'ledger.json');
      const [p1, p2] = [await pickFreePort(), await pickFreePort()];
      const a = createCoordinator({
        config: normalizeClusterConfig({ enabled: true, role: 'coordinator', clusterId: 'C', coordinatorId: 'a', token: 'tok-f', listen: { host: '127.0.0.1', port: p1 }, stateFile }, { stateFile }),
        stateFile,
      });
      const b = createCoordinator({
        config: normalizeClusterConfig({ enabled: true, role: 'coordinator', clusterId: 'C', coordinatorId: 'b', token: 'tok-f', listen: { host: '127.0.0.1', port: p2 }, stateFile }, { stateFile }),
        stateFile,
      });
      try {
        const s1 = await a.start();
        assert.equal(s1.ok, true);
        assert.equal(a.hasWriteAuthority, true);
        await postJson(`${s1.url}/v1/register`, 'tok-f', { machineId: 'same', instanceId: 'ia', clusterId: 'C', devices: [{ id: 'same:gpu0' }] });
        const g1 = await postJson(`${s1.url}/v1/acquire`, 'tok-f', { machineId: 'same', holderId: 'ia', projectId: 'p', nodeId: 'n1', requestId: 'r1', amount: 1, clusterId: 'C', ttlMs: 120_000 });
        assert.equal(g1.json?.data?.status, 'granted');
        await a.persist();
        const diskBeforeTamper = fs.readFileSync(stateFile, 'utf8');

        // Simulate external lock loss (foreign lock replaces on-disk lock file).
        const foreignLock = JSON.stringify({ pid: process.pid, lockOwnerId: 'external-owner', coordinatorId: 'ext', url: 'http://127.0.0.1:1', at: Date.now() });
        fs.writeFileSync(`${stateFile}.lock`, foreignLock, 'utf8');
        assert.equal(a.hasWriteAuthority, false, 'coordinator must immediately lose write authority when lock file no longer matches');

        const lostReg = await postJson(`${s1.url}/v1/register`, 'tok-f', { machineId: 'same', instanceId: 'ia2', clusterId: 'C', devices: [{ id: 'same:gpu0' }] });
        assert.equal(lostReg.status, 503);
        assert.equal(lostReg.json?.error?.code, 'coordinator-lost-authority');
        const lostAcq = await postJson(`${s1.url}/v1/acquire`, 'tok-f', { machineId: 'same', holderId: 'ia2', projectId: 'p', nodeId: 'n2', requestId: 'r2', amount: 1, clusterId: 'C', ttlMs: 120_000 });
        assert.equal(lostAcq.status, 503);
        assert.equal(lostAcq.json?.error?.code, 'coordinator-lost-authority');
        await a.persist();
        assert.equal(fs.readFileSync(stateFile, 'utf8'), diskBeforeTamper, 'lost-authority persist must not touch disk');

        // Closing lost-authority A must NOT delete the foreign lock file!
        await a.close();
        assert.equal(fs.readFileSync(`${stateFile}.lock`, 'utf8'), foreignLock, 'lost-authority close must not delete foreign lock');

        // Clean takeover control once foreign lock is cleared: B starts cleanly and preserves g1 (queues same:gpu0)!
        fs.unlinkSync(`${stateFile}.lock`);
        const s2 = await b.start();
        assert.equal(s2.ok, true);
        await postJson(`${s2.url}/v1/register`, 'tok-f', { machineId: 'same', instanceId: 'ib', clusterId: 'C', devices: [{ id: 'same:gpu0' }] });
        const g2 = await postJson(`${s2.url}/v1/acquire`, 'tok-f', { machineId: 'same', holderId: 'ib', projectId: 'p', nodeId: 'n2', requestId: 'r2', amount: 1, clusterId: 'C', ttlMs: 120_000 });
        assert.equal(g2.json?.data?.status, 'queued', 'clean successor must preserve persisted lease');
      } finally {
        await a.close();
        await b.close();
      }
    }
  } finally {
    globalThis.fetch = origFetch;
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1bc (Batch 3c-1-r13 #2 — P0): Serialized per-instance `start()`/`close()`:
// repeating `start()` on a live coordinator never releases its lock or lets a
// second writer start; retrying `start()` after an earlier failed bind reloads
// fresh state under the new lock (never overwriting a successor's lease); and
// `start()` after `close()` rejects cleanly.
// ---------------------------------------------------------------------------
test('T1bc. Serialized coordinator start/close protects live lock on repeat start, reloads fresh disk state on retry after failed bind, and rejects restart after close', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r13-t1bc-'));
  const origFetch = globalThis.fetch;
  const pickFreePort = async () => {
    const probe = net.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    return port;
  };
  const book = async (srv, token, clusterId, who) => {
    const call = async (route, body) => (await (await origFetch(`${srv.url}/v1/${route}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })).json()).data;
    await call('register', { machineId: 'same', instanceId: who, clusterId, devices: [{ id: 'same:gpu0' }] });
    return call('acquire', { machineId: 'same', holderId: who, projectId: 'p', nodeId: `n-${who}`, requestId: `r-${who}`, amount: 1, clusterId, ttlMs: 120_000 });
  };
  try {
    // 1) Repeat `start()` (both sequential and concurrent) on an already-serving coordinator MUST NOT release its lock!
    {
      const dir = path.join(root, 'repeat-start');
      fs.mkdirSync(dir, { recursive: true });
      const stateFile = path.join(dir, 'ledger.json');
      const [pA, pB] = [await pickFreePort(), await pickFreePort()];
      const a = createCoordinator({
        config: normalizeClusterConfig({ enabled: true, role: 'both', clusterId: 'C', coordinatorId: 'a', token: 'tok-rep', listen: { host: '127.0.0.1', port: pA }, stateFile }, { stateFile }),
        stateFile,
      });
      const b = createCoordinator({
        config: normalizeClusterConfig({ enabled: true, role: 'both', clusterId: 'C', coordinatorId: 'b', token: 'tok-rep', listen: { host: '127.0.0.1', port: pB }, stateFile }, { stateFile }),
        stateFile,
      });
      try {
        const [first, parallelRepeat] = await Promise.all([a.start(), a.start()]);
        assert.equal(first.ok, true);
        assert.equal(parallelRepeat.ok, true);
        assert.equal(parallelRepeat.alreadyRunning, true);
        const seqRepeat = await a.start();
        assert.equal(seqRepeat.ok, true);
        assert.equal(seqRepeat.alreadyRunning, true);
        assert.equal(a.hasWriteAuthority, true);

        const bStart = await b.start();
        assert.equal(bStart.ok, false);
        assert.match(String(bStart.error), /coordinator-already-running/);
        assert.equal(b.hasWriteAuthority, false);

        const gA = await book(first, 'tok-rep', 'C', 'a');
        assert.equal(gA.status, 'granted');
        await a.persist();
        assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(stateFile, 'utf8')).leases), [gA.lease.leaseId]);
        assert.equal(JSON.parse(fs.readFileSync(`${stateFile}.lock`, 'utf8')).coordinatorId, 'a');

        await a.close();
        const afterClose = await a.start();
        assert.equal(afterClose.ok, false);
        assert.equal(afterClose.error, 'coordinator-closed');
      } finally {
        await a.close();
        await b.close();
      }
    }

    // 2) Retry after failed bind (`EADDRINUSE`) MUST reload fresh state under the new lock (same-instance retry AND new-instance control):
    for (const mode of ['retry-same-instance', 'new-instance-control']) {
      const dir = path.join(root, mode);
      fs.mkdirSync(dir, { recursive: true });
      const stateFile = path.join(dir, 'ledger.json');
      const busy = net.createServer();
      await new Promise((r) => busy.listen(0, '127.0.0.1', r));
      const oldPort = busy.address().port;
      const newPort = await pickFreePort();
      const makeCoord = (name, port) => createCoordinator({
        config: normalizeClusterConfig({ enabled: true, role: 'both', clusterId: 'C', coordinatorId: name, token: 'tok-r2', listen: { host: '127.0.0.1', port }, stateFile }, { stateFile }),
        stateFile,
      });
      const a = makeCoord('a', oldPort);
      const b = makeCoord('b', newPort);
      const target = mode === 'retry-same-instance' ? a : makeCoord('a2', oldPort);
      try {
        const firstFail = await a.start();
        assert.equal(firstFail.ok, false);
        assert.match(String(firstFail.error), /EADDRINUSE/);

        const bStart = await b.start();
        assert.equal(bStart.ok, true);
        const gB = await book(bStart, 'tok-r2', 'C', 'b');
        assert.equal(gB.status, 'granted');
        await b.close();
        const beforeLeases = Object.keys(JSON.parse(fs.readFileSync(stateFile, 'utf8')).leases);
        assert.deepEqual(beforeLeases, [gB.lease.leaseId]);

        await new Promise((r) => busy.close(r));
        const retriedStart = await target.start();
        assert.equal(retriedStart.ok, true, `${mode}: retry after port freed must succeed`);
        const gAfter = await book(retriedStart, 'tok-r2', 'C', 'a');
        assert.equal(gAfter.status, 'queued', `${mode}: retried coordinator must reload B's lease and queue, never double-grant`);
        await target.persist();
        assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(stateFile, 'utf8')).leases), [gB.lease.leaseId]);
      } finally {
        if (busy.listening) await new Promise((r) => busy.close(r));
        await a.close();
        await b.close();
        await target.close();
      }
    }
  } finally {
    globalThis.fetch = origFetch;
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1bd (Batch 3c-1-r13 #3 — P0): Failed-boot manager `stop()` MUST NOT remove
// another live manager's machine-claim file (even with identical `pid` and
// `instanceId`), while normal `stop()` of the owning manager removes its own
// claim cleanly and allows takeover.
// ---------------------------------------------------------------------------
test('T1bd. Failed-boot cluster manager stop() preserves live machine-claim file against competing processes while owner stop() removes it cleanly', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r13-t1bd-'));
  const origFetch = globalThis.fetch;
  const pickFreePort = async () => {
    const probe = net.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    return port;
  };
  try {
    globalThis.fetch = async (...args) => {
      const url = new URL(typeof args[0] === 'string' ? args[0] : args[0].url);
      if (url.hostname !== '127.0.0.1') throw new Error('local loopback only');
      return origFetch(...args);
    };
    const [portA, portC] = [await pickFreePort(), await pickFreePort()];
    const cfgPath = path.join(root, 'config.json');
    const cfgCPath = path.join(root, 'c.json');
    const sharedOpts = {
      enabled: true, role: 'both', instanceId: 'test-owner', machineId: 'owner', userId: 'owner',
      devices: [{ id: 'gpu0', model: 'fake', memoryMiB: 1024 }],
      listen: { host: '127.0.0.1', port: portA }, claimDir: root, stateFile: path.join(root, 'state.json'),
      heartbeatMs: 120_000, leaseTtlMs: 120_000, token: 'tok-claim',
    };
    fs.writeFileSync(cfgPath, JSON.stringify(sharedOpts));
    fs.writeFileSync(cfgCPath, JSON.stringify({
      ...sharedOpts, instanceId: 'other-instance', listen: { host: '127.0.0.1', port: portC },
      stateFile: path.join(root, 'c-state.json'),
    }));

    const clusterModuleUrl = new URL('../host/cluster.js', import.meta.url).href;
    const probeChild = () => new Promise((resolve, reject) => {
      const childScript = `
        import { createClusterAdmin } from ${JSON.stringify(clusterModuleUrl)};
        const admin = createClusterAdmin({ ctx: {}, store: { listProjects() { return []; }, listNodes() { return []; } }, configPath: process.env.TEST_CFG, logger: { info() {}, warn() {} } });
        try {
          await admin.boot();
          const res = await admin.facade.acquire({ requestId: 'r-c', projectId: 'p', nodeId: 'n-c', amount: 1, machines: 1, placement: 'local' })
            .catch((e) => ({ status: e.message }));
          process.stdout.write(JSON.stringify({ blocked: admin.facade.isBlocked(), status: res.status, devices: res.lease?.deviceIds ?? null }) + '\\n');
        } finally {
          await admin.stop();
        }
      `;
      const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
        env: { ...process.env, TEST_CFG: cfgCPath },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) reject(new Error(`child exited ${code}: ${err}`));
        else resolve(JSON.parse(out.trim().split('\n').pop()));
      });
    });

    const emptyStore = { listProjects() { return []; }, listNodes() { return []; } };
    const adminA = createClusterAdmin({ ctx: {}, store: emptyStore, configPath: cfgPath, logger: { info() {}, warn() {} } });
    const adminB = createClusterAdmin({ ctx: {}, store: emptyStore, configPath: cfgPath, logger: { info() {}, warn() {} } });
    const claimPath = path.join(root, 'machine-claim-owner.json');
    try {
      await adminA.boot();
      const gA = await adminA.facade.acquire({ requestId: 'r-a', projectId: 'p', nodeId: 'n-a', amount: 1, machines: 1, placement: 'local' });
      assert.equal(gA.status, 'granted');
      const holdA = adminA.facade.holdLease(gA.lease.leaseId);
      assert.equal(holdA.ok, true);

      await adminB.boot();
      assert.equal(adminB.facade.isBlocked(), true);
      const claimBefore = JSON.parse(fs.readFileSync(claimPath, 'utf8'));
      assert.equal(claimBefore.instanceId, 'test-owner');
      assert.equal(claimBefore.managerId, adminA.getConfigPayload().status.managerId);

      // Before B.stop(): competing process C MUST be blocked by machine claim.
      const beforeRes = await probeChild();
      assert.equal(beforeRes.blocked, true);
      assert.match(String(beforeRes.status), /machine-claimed-by-other-coordinator/);

      // B.stop() MUST NOT delete A's machine-claim file!
      await adminB.stop();
      assert.equal(fs.existsSync(claimPath), true, 'failed-boot B.stop() must NOT remove A machine-claim file');
      assert.equal(JSON.parse(fs.readFileSync(claimPath, 'utf8')).managerId, claimBefore.managerId);

      // After B.stop(): competing process C MUST STILL be blocked, and A renews cleanly!
      const afterBRes = await probeChild();
      assert.equal(afterBRes.blocked, true);
      assert.match(String(afterBRes.status), /machine-claimed-by-other-coordinator/);
      assert.equal((await adminA.facade.renew(gA.lease.leaseId)).status, 'renewed');

      // Normal A.stop() control: removes A's claim cleanly so C can now take over!
      holdA.release();
      await adminA.stop();
      assert.equal(fs.existsSync(claimPath), false, 'owner A.stop() must remove its own claim file');
      const afterARes = await probeChild();
      assert.equal(afterARes.blocked, false);
      assert.equal(afterARes.status, 'granted');
      assert.deepEqual(afterARes.devices, ['owner:gpu0']);
    } finally {
      await adminB.stop();
      await adminA.stop();
    }
  } finally {
    globalThis.fetch = origFetch;
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1be (Batch 3c-1-r13 #4 — P1): Concurrent `releaseOrphans()` or
// `HostAdmission.request()` overlapping `budget.bind` (`node/host_budget_bound`)
// during 503 ghost-lease recovery MUST NOT prematurely disarm `reclaimUnstarted`;
// once bind completes, the ghost lease settles in exactly one `/v1/release` and
// drops `slotsUsed` to 0.
// ---------------------------------------------------------------------------
test('T1be. Concurrent releaseOrphans or HostAdmission.request during 503 ghost-lease bind never disarms reclaimUnstarted and settles in one release', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r13-t1be-'));
  const origFetch = globalThis.fetch;
  const pickFreePort = async () => {
    const probe = net.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    return port;
  };
  try {
    for (const mode of ['overlap', 'admission', 'control']) {
      const dir = path.join(root, mode);
      fs.mkdirSync(dir, { recursive: true });
      const port = await pickFreePort();
      const sCoord = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'cd.json')), makeKernelConfig(path.join(dir, 'ck'))));
      const sClient = await openStore(storeContext(createJsonFileDomain(path.join(dir, 'cld.json')), makeKernelConfig(path.join(dir, 'clk'))));
      const k = createKernel({ store: sClient });
      await k.executor.bootstrapProject('p', baseProject('p', {
        config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 30 },
      }), { actor: SYSTEM, mutations: [nodeCreate('n1', 'p', { needs: { gpu: 1 }, timeboxMs: 60_000 })] });
      k.load('p');
      const readNode = (p, n) => sClient.getNode(p, n);
      const entered = Promise.withResolvers();
      const resume = Promise.withResolvers();
      let phase = 'initial';
      const baseWriter = createHostBudgetWriter({ store: sClient, kernel: k });
      const budget = createHostBudget({
        readProject: (p) => sClient.getProject(p),
        readNodes: (p) => sClient.listNodes(p),
        readNode,
        commitReservation: async (arg) => {
          if (arg.event === 'node/host_budget_bound' && phase === 'sweep' && mode !== 'control') {
            entered.resolve();
            await resume.promise;
          }
          return baseWriter(arg);
        },
      });
      const coordCfg = path.join(dir, 'coord.json');
      const clientCfg = path.join(dir, 'client.json');
      fs.writeFileSync(coordCfg, JSON.stringify({
        enabled: true, role: 'both', instanceId: `coord-${mode}`, machineId: 'm-coord', userId: 'u1', token: 'tok-ov',
        devices: [{ id: 'g0', model: 'fake', memoryMiB: 1024 }],
        listen: { host: '127.0.0.1', port }, claimDir: path.join(dir, 'cc'), stateFile: path.join(dir, 'state.json'),
        heartbeatMs: 120_000, leaseTtlMs: 120_000,
      }));
      fs.writeFileSync(clientCfg, JSON.stringify({
        enabled: true, role: 'client', instanceId: `client-${mode}`, machineId: 'm-client', userId: 'u2', token: 'tok-ov',
        devices: [{ id: 'g0', model: 'fake', memoryMiB: 1024 }],
        url: `http://127.0.0.1:${port}`, claimDir: path.join(dir, 'clc'),
        heartbeatMs: 120_000, leaseTtlMs: 120_000,
      }));

      let acquireCount = 0;
      let releaseCalls = 0;
      globalThis.fetch = async (...args) => {
        const u = new URL(typeof args[0] === 'string' ? args[0] : args[0].url);
        assert.equal(u.hostname, '127.0.0.1');
        if (u.pathname === '/v1/release') releaseCalls += 1;
        const response = await origFetch(...args);
        if (u.pathname === '/v1/acquire') {
          acquireCount += 1;
          if (acquireCount === 1) {
            const real = await response.clone().json();
            assert.equal(real.data?.status, 'granted');
            return Response.json({ ok: false, error: { code: 'coordinator-draining' } }, { status: 503 });
          }
        }
        return response;
      };

      const coordAdmin = createClusterAdmin({ ctx: {}, store: sCoord, configPath: coordCfg, logger: { info() {}, warn() {} } });
      const clientAdmin = createClusterAdmin({ ctx: {}, store: sClient, configPath: clientCfg, logger: { info() {}, warn() {} } });
      try {
        await coordAdmin.boot();
        await clientAdmin.boot();
        const raw = createClusterBroker({ cluster: clientAdmin.facade });
        const broker = createBudgetBroker({ raw, budget, readNode });
        const brokers = new Map([['cluster', broker]]);
        const launched = [];
        const admission = createHostAdmission({ cluster: clientAdmin.facade,
          store: sClient, kernel: k, budget, brokersFor: async () => brokers,
          start: async (pid, nid, opts) => {
            launched.push({ pid, nid, leaseId: opts.lease?.leaseId });
            return { startOutcome: { status: 'started', attempt: 1, sessionId: 's-ok' } };
          },
        });

        const first = await admission.request('p', 'n1');
        assert.equal(first.startOutcome.status, 'held');
        assert.equal(budget.snapshot('p').slotsUsed, 1);
        assert.equal(readNode('p', 'n1').hostBudgetReservation?.state, 'external-pending');
        assert.equal((await coordAdmin.facade.refreshStatus()).leases.length, 1);

        phase = 'sweep';
        const firstSweep = broker.releaseOrphans();
        if (mode !== 'control') {
          await entered.promise;
          if (mode === 'overlap') {
            assert.deepEqual(await broker.releaseOrphans(), []);
          } else {
            const par = await admission.request('p', 'n1');
            assert.equal(par.startOutcome.status, 'held');
            assert.equal(par.startOutcome.code, 'EXISTING_RESERVATION');
          }
          resume.resolve();
        }
        const swept = await firstSweep;
        phase = 'normal';

        assert.equal(swept.length, 1, `${mode}: first sweep must settle ghost lease cleanly`);
        assert.equal(releaseCalls, 1, `${mode}: must issue exactly 1 /v1/release`);
        assert.equal(budget.snapshot('p').slotsUsed, 0, `${mode}: slotsUsed must drop to 0`);
        assert.equal(readNode('p', 'n1').hostBudgetReservation, undefined);
        assert.equal((await coordAdmin.facade.refreshStatus()).leases.length, 0);

        // Subsequent request launches cleanly with fresh lease!
        const next = await admission.request('p', 'n1');
        assert.equal(next.startOutcome.status, 'started');
        assert.equal(launched.length, 1);
      } finally {
        resume.resolve();
        await clientAdmin.stop();
        await coordAdmin.stop();
        k.dispose();
        await sClient.close();
        await sCoord.close();
      }
    }
  } finally {
    globalThis.fetch = origFetch;
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T1bf (Batch 3c-1-r13 #5 — P1): Persisted queue entries with malformed
// scheduler constraints (e.g. `prefer: [null]`, non-array `gpuModels` /
// `machineLabels` values, non-object `constraints`, invalid `placement`) MUST
// fail coordinator startup closed without swallowing errors, altering disk, or
// throwing `uncaughtException` on the reaper timer; valid legacy constraints
// still start and schedule normally.
// ---------------------------------------------------------------------------
test('T1bf. Coordinator rejects malformed persisted queue constraints fail-closed on boot without uncaughtException while valid legacy queue constraints schedule cleanly', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3c1r13-t1bf-'));
  const pickFreePort = async () => {
    const probe = net.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    return port;
  };
  const baseMachine = () => ({
    m: { machineId: 'm', lastHeartbeatAt: Date.now(), devices: [{ id: 'm:gpu0', model: 'fake' }] },
  });
  try {
    const badQueueEntries = [
      ['prefer-null-entry', { requestId: 'q1', holderId: 'other', projectId: 'p', nodeId: 'n', amount: 1, machines: 1, placement: 'fleet', enqueuedAt: Date.now(), constraints: { require: { gpuModels: [] }, prefer: [null] } }],
      ['require-gpuModels-string', { requestId: 'q2', holderId: 'other', projectId: 'p', nodeId: 'n', amount: 1, machines: 1, placement: 'fleet', enqueuedAt: Date.now(), constraints: { require: { gpuModels: 'a100' }, prefer: [] } }],
      ['require-labels-non-array', { requestId: 'q3', holderId: 'other', projectId: 'p', nodeId: 'n', amount: 1, machines: 1, placement: 'fleet', enqueuedAt: Date.now(), constraints: { require: { machineLabels: { zone: 'us-east' } } } }],
      ['prefer-rule-bad-gpuModels', { requestId: 'q4', holderId: 'other', projectId: 'p', nodeId: 'n', amount: 1, machines: 1, placement: 'fleet', enqueuedAt: Date.now(), constraints: { prefer: [{ gpuModels: 42 }] } }],
      ['constraints-string', { requestId: 'q5', holderId: 'other', projectId: 'p', nodeId: 'n', amount: 1, machines: 1, placement: 'fleet', enqueuedAt: Date.now(), constraints: 'bad' }],
      ['invalid-placement', { requestId: 'q6', holderId: 'other', projectId: 'p', nodeId: 'n', amount: 1, machines: 1, placement: 'mars', enqueuedAt: Date.now() }],
      ['amount-boolean', { requestId: 'q7', holderId: 'other', projectId: 'p', nodeId: 'n', amount: true, machines: 1, placement: 'fleet', enqueuedAt: Date.now() }],
    ];

    for (const [label, record] of badQueueEntries) {
      const dir = path.join(root, `bad-${label}`);
      fs.mkdirSync(dir, { recursive: true });
      const stateFile = path.join(dir, 'ledger.json');
      const saved = JSON.stringify({ version: 1, clusterId: 'default', machines: baseMachine(), leases: {}, queue: [record], usage: {} });
      fs.writeFileSync(stateFile, saved, 'utf8');
      const port = await pickFreePort();
      const coord = createCoordinator({
        config: normalizeClusterConfig({ enabled: true, role: 'coordinator', listen: { host: '127.0.0.1', port }, token: 'local', stateFile }, { stateFile }),
        stateFile,
      });
      try {
        const startRes = await coord.start();
        assert.equal(startRes.ok, false, `${label}: malformed queue must fail coordinator start closed`);
        assert.match(String(startRes.error), /corrupt-cluster-state/);
        assert.equal(fs.readFileSync(stateFile, 'utf8'), saved, `${label}: disk state must stay byte-for-byte unchanged`);
      } finally {
        await coord.close();
      }
    }

    // Positive controls: valid legacy partial constraints (matching bad-queue.mjs control + prefer rule omitting gpuModels)
    const validQueueEntries = [
      ['legacy-empty-prefer', { requestId: 'ok1', holderId: 'other', projectId: 'p', nodeId: 'n', amount: 1, machines: 1, placement: 'fleet', enqueuedAt: Date.now(), constraints: { require: { gpuModels: [] }, prefer: [] } }],
      ['legacy-prefer-no-gpuModels', { requestId: 'ok2', holderId: 'other', projectId: 'p', nodeId: 'n', amount: 1, machines: 1, placement: 'fleet', enqueuedAt: Date.now(), constraints: { prefer: [{ machineIds: ['m'] }] } }],
    ];
    for (const [label, record] of validQueueEntries) {
      const dir = path.join(root, `ok-${label}`);
      fs.mkdirSync(dir, { recursive: true });
      const stateFile = path.join(dir, 'ledger.json');
      const saved = JSON.stringify({ version: 1, clusterId: 'default', machines: baseMachine(), leases: {}, queue: [record], usage: {} });
      fs.writeFileSync(stateFile, saved, 'utf8');
      const port = await pickFreePort();
      const coord = createCoordinator({
        config: normalizeClusterConfig({ enabled: true, role: 'coordinator', listen: { host: '127.0.0.1', port }, token: 'local', stateFile }, { stateFile }),
        stateFile,
      });
      try {
        const startRes = await coord.start();
        assert.equal(startRes.ok, true, `${label}: valid legacy queue constraints must start cleanly`);
        // Trigger dispatch via authenticated register heartbeat (avoids waiting 2s for timer!) and verify lease granted cleanly.
        const regRes = await fetch(`http://127.0.0.1:${port}/v1/register`, {
          method: 'POST',
          headers: { authorization: 'Bearer local', 'content-type': 'application/json' },
          body: JSON.stringify({ machineId: 'm', instanceId: 'i1', clusterId: 'default', devices: [{ id: 'm:gpu0', model: 'fake' }] }),
        });
        assert.equal(regRes.status, 200);
        assert.equal(coord.status().leases.length, 1, `${label}: queued request must be dispatched and granted cleanly`);
      } finally {
        await coord.close();
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
