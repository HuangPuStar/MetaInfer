/**
 * Batch 3d regression suite:
 * - host/models.js: per-llm isolated bounded caches, costOfUsage NaN/negative
 *   clamping, undefined profileId allowlist guard
 * - host/lab/disk-safety.js + host/lab-service.js: server-side human actor gate
 *   on agentTool disk_prune (model cannot self-authorize with humanConfirmed:true),
 *   symlink/path-traversal protection on disk_prune, `..name` file inside worktreeRoot,
 *   and host/lab/state-projection.js re-exports
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildModelCatalog,
  costOfUsage,
  isModelInAllowlist,
  validateModelSelection,
} from '../host/models.js';
import {
  createLabService,
  leanStateNode,
  slimStateNode,
} from '../host/lab-service.js';
import { verifySafePruneSource } from '../host/lab/disk-safety.js';
import { openStore } from '../host/store.js';
import { createKernel } from '../host/kernel/instance.js';
import { createJsonFileDomain } from '../scripts/lib/json-file-domain.mjs';
import { storeContext } from '../scripts/lib/memory-domain.mjs';

test('3d-1. models.js isolates caches per ctx.llm, clamps NaN/negative usage in costOfUsage, and rejects undefined profileId allowlist match', async () => {
  const project = {
    id: 'p-models',
    config: {
      modelOptions: [
        { id: 'fast', provider: 'p1', model: 'm1', pricePerMTokIn: 2, pricePerMTokOut: 8 },
      ],
      models: { allowed: [undefined, 'p1/m1'] },
      routing: {},
    },
  };

  assert.equal(isModelInAllowlist(project, { provider: 'p2', model: 'other' }), false, 'undefined profileId must never match undefined allowlist entry');
  assert.equal(isModelInAllowlist(project, { provider: 'p1', model: 'm1' }), true);

  assert.deepEqual(
    costOfUsage(project, { profileId: 'fast' }, { inputTokens: -1000, outputTokens: Number.NaN, cacheReadTokens: Number.POSITIVE_INFINITY }),
    { usd: 0, priced: true },
  );
  assert.deepEqual(
    costOfUsage(project, { profileId: 'fast' }, { inputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 0 }),
    { usd: 6, priced: true },
  );

  // Two distinct ctx.llm instances MUST NOT share capability or provider catalog caches!
  const llmA = {
    listProviders: () => [{ id: 'prov-a', name: 'Provider A' }],
    listModels: async () => [{ id: 'shared-model', name: 'Model A' }],
    resolveModelInfo: async () => ({ name: 'A', reasoning: { efforts: [{ id: 'low' }], defaultEffort: 'low' } }),
  };
  const llmB = {
    listProviders: () => [{ id: 'prov-a', name: 'Provider A' }],
    listModels: async () => [{ id: 'shared-model', name: 'Model B' }],
    resolveModelInfo: async () => ({ name: 'B', reasoning: { efforts: [{ id: 'high' }], defaultEffort: 'high' } }),
  };

  const catA = await buildModelCatalog({ llm: llmA }, { ...project, config: { ...project.config, models: {} } });
  const catB = await buildModelCatalog({ llm: llmB }, { ...project, config: { ...project.config, models: {} } });
  assert.equal(catA.providers[0].models[0].name, 'Model A');
  assert.equal(catB.providers[0].models[0].name, 'Model B');

  const valA = await validateModelSelection({ llm: llmA }, { ...project, config: { ...project.config, models: {} } }, { provider: 'prov-a', model: 'shared-model', reasoningEffort: 'low' });
  const valB = await validateModelSelection({ llm: llmB }, { ...project, config: { ...project.config, models: {} } }, { provider: 'prov-a', model: 'shared-model', reasoningEffort: 'high' });
  assert.equal(valA.capabilities.name, 'A');
  assert.equal(valB.capabilities.name, 'B');
});

test('3d-2. disk_prune enforces server-side human actor verification, rejects symlink/escape sources, and resolveWorktreeFile allows ..dots.txt inside worktreeRoot', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mirl-3d-service-'));
  try {
    const wtRoot = path.join(root, 'worktrees');
    const nodeWt = path.join(wtRoot, 'n1');
    const outsideFile = path.join(root, 'secret.txt');
    fs.mkdirSync(nodeWt, { recursive: true });
    fs.writeFileSync(outsideFile, 'outside-secret', 'utf8');
    const regularFile = path.join(nodeWt, 'data.bin');
    fs.writeFileSync(regularFile, 'ok', 'utf8');
    const dotsFile = path.join(nodeWt, '..dots.txt');
    fs.writeFileSync(dotsFile, 'inside-dots', 'utf8');
    const symEscape = path.join(nodeWt, 'escape.link');
    fs.symlinkSync(outsideFile, symEscape);

    assert.equal((await verifySafePruneSource({ worktreeRoot: wtRoot, candidatePath: regularFile })).ok, true);
    assert.equal((await verifySafePruneSource({ worktreeRoot: wtRoot, candidatePath: symEscape })).ok, false, 'symlink must be refused');
    assert.equal((await verifySafePruneSource({ worktreeRoot: wtRoot, candidatePath: outsideFile })).ok, false, 'outside file must be refused');

    // Full service test for agentTool disk_prune + resolveWorktreeFile
    const store = await openStore(storeContext(createJsonFileDomain(path.join(root, 'db.json')), {
      kernel: {
        walFile: path.join(root, 'wal.sqlite'),
        eventArchiveRoot: path.join(root, 'archive'),
        eventStoreRoot: path.join(root, 'events'),
        legacyEventsDir: path.join(root, 'legacy'),
      },
    }));
    const kernel = createKernel({ store });
    try {
      const boot = await kernel.executor.bootstrapProject('p1', {
        id: 'p1', name: 'p1', brief: 'test', revision: 0, mode: 'manual',
        repo: { path: root, gitDir: path.join(root, '.git'), baseBranch: 'main', baseCommit: 'abc', worktreeRoot: wtRoot },
        config: { maxRunningNodes: 1, resourcePools: {} },
        counters: { eventSeq: 0, nodes: 1, nextNodeSeq: 2, cycles: 0 },
        createdAt: 1, updatedAt: 1,
      }, {
        actor: { kind: 'system', id: 'test' },
        mutations: [{
          op: 'node.create',
          node: {
            id: 'n1', projectId: 'p1', title: 'n1', prompt: 'long enough prompt', status: 'completed',
            git: { worktreePath: nodeWt, branch: 'b1', baseCommit: 'abc' },
          },
        }],
      });
      assert.equal(boot.ok, true);
      const service = createLabService({
        ctx: {},
        store,
        kernel,
        git: { async untrackedFiles() { return []; } },
      });

      // Model/expert execution passing humanConfirmed: true MUST be rejected!
      const expertExec = { agent: { session: { id: 'sess-expert', agentPreset: 'lab-advisor' } } };
      await assert.rejects(
        () => service.agentTool({ action: 'disk_prune', projectId: 'p1', humanConfirmed: true }, expertExec),
        (err) => err?.code === 'human_confirmation_required' && err?.status === 403,
        'expert/agent actor MUST NOT authorize disk_prune via model boolean humanConfirmed:true',
      );

      // Dry-run preview IS allowed for expert execution
      const preview = await service.agentTool({ action: 'disk_prune', projectId: 'p1', dryRun: true }, expertExec);
      assert.equal(preview.ok, true);
      assert.equal(preview.dryRun, true);

      // Server-authenticated human operator execution IS allowed with humanConfirmed: true
      const humanExec = { kind: 'human', id: 'alice' };
      const allowed = await service.agentTool({ action: 'disk_prune', projectId: 'p1', humanConfirmed: true }, humanExec);
      assert.equal(allowed.ok, true);
      assert.equal(allowed.dryRun, false);

      // resolveWorktreeFile accepts `..dots.txt` inside worktreeRoot, rejects outside file!
      const resolvedDots = await service.resolveWorktreeFile(dotsFile);
      assert.equal(resolvedDots.name, '..dots.txt');
      await assert.rejects(() => service.resolveWorktreeFile(outsideFile), (err) => err?.code === 'file_not_found');
      await assert.rejects(() => service.resolveWorktreeFile(symEscape), (err) => err?.code === 'file_not_found');

      // Modularized state projection exports stay identical
      assert.equal(typeof slimStateNode, 'function');
      assert.equal(typeof leanStateNode, 'function');
      const slim = slimStateNode({ id: 'n1', status: 'failed', error: null, executionRun: { error: 'boom' } });
      assert.equal(slim.error.message, 'boom');
    } finally {
      kernel.dispose();
      await store.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
