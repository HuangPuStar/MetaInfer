/**
 * Targeted tests for the 2026-11-26 fixes:
 *  - an undeclared/unknown resource key is rejected loudly instead of being
 *    accepted and then never gated (the "silently dropped pool key" report);
 *  - a project can forbid multi-parent merges.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../host/store.js';
import { createKernel } from '../host/kernel/instance.js';
import { createLabService, normalizeNeeds } from '../host/lab-service.js';
import { memoryDomain, storeContext } from '../scripts/lib/memory-domain.mjs';

const project = (pools) => ({ config: { resourcePools: pools } });

test('a declared custom pool key is accepted', () => {
  const checked = normalizeNeeds({ gpu: 2, d1pair: 1 }, project({ gpu: 8, d1pair: 1 }));
  assert.equal(checked.error, null);
  assert.deepEqual(checked.needs, { gpu: 2, d1pair: 1 });
});

test('an undeclared pool key is rejected and the available pools are listed', () => {
  const checked = normalizeNeeds({ gpu: 2, d1pair: 1 }, project({ gpu: 8 }));
  assert.match(String(checked.error ?? ''), /unknown resource: d1pair/);
  assert.match(String(checked.error ?? ''), /available: gpu/);
  assert.deepEqual(checked.needs, {});
});

test('requesting more than the pool holds is rejected', () => {
  const checked = normalizeNeeds({ gpu: 16 }, project({ gpu: 8 }));
  assert.match(String(checked.error ?? ''), /exceeds pool gpu=8/);
});

test('machines stays bounded and is never treated as a pool', () => {
  assert.equal(normalizeNeeds({ machines: 2 }, project({ gpu: 8 })).error, null);
  assert.match(String(normalizeNeeds({ machines: 9 }, project({ gpu: 8 })).error ?? ''), /1\.\.8/);
});

test('a config write on a pre-migration project does not hit the migration gate', async () => {
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  const projectId = 'legacy-config-p';
  // No config.migration key at all, as with projects created before the refactor.
  await store.saveProject({
    id: projectId, revision: 0, counters: { eventSeq: 0 },
    config: { maxRunningNodes: 4, maxNodes: 430, resourcePools: { gpu: 32 }, nodeTimeoutMinutes: 90 },
    createdAt: 0, updatedAt: 0,
  });
  kernel.load(projectId);
  const service = createLabService({
    ctx: { effect: () => {}, get: () => null, logger: { info() {}, warn() {} } },
    store, kernel, git: null, runtime: null, transcript: null, orchestrator: null, auto: null,
    cluster: null, clusterAdmin: null,
  });
  const result = await service.updateProject(projectId, { config: { maxNodes: 1024 } });
  assert.equal(result.ok !== false, true, JSON.stringify(result));
  assert.equal(store.getProject(projectId).config.maxNodes, 1024);
  assert.deepEqual(store.getProject(projectId).config.resourcePools, { gpu: 32 });
  await store.close();
});

test('mergePolicy.allowed=false rejects create_merge with an actionable error', async () => {
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  const projectId = 'needs-merge-policy-p';
  await store.saveProject({
    id: projectId, revision: 0, counters: { eventSeq: 0 },
    config: { maxRunningNodes: 2, resourcePools: { gpu: 4 }, maxNodes: 20, mergePolicy: { allowed: false } },
    createdAt: 0, updatedAt: 0,
  });
  kernel.load(projectId);
  const service = createLabService({
    ctx: { effect: () => {}, get: () => null, logger: { info() {}, warn() {} } },
    store, kernel, git: null, runtime: null, transcript: null, orchestrator: null,
    auto: null, cluster: null, clusterAdmin: null,
  });
  await assert.rejects(
    () => service.createMergeNode(projectId, { parentIds: ['n-0001', 'n-0002'] }),
    (error) => error?.code === 'merge_disabled' && /single-parent successor/.test(error.message),
  );
  await store.close();
});

test('needs.machines without a fleet inventory fails fast instead of parking', async () => {
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  const projectId = 'fleet-probe-p';
  await store.saveProject({
    id: projectId, revision: 0, counters: { eventSeq: 0 },
    config: { maxRunningNodes: 2, resourcePools: { gpu: 4 }, maxNodes: 20 },
    createdAt: 0, updatedAt: 0,
  });
  kernel.load(projectId);
  await store.saveNode(projectId, {
    id: 'n-0001', projectId, title: 'fleet node', status: 'planned',
    needs: { machines: 1 }, git: { worktreePath: '/nonexistent', branch: 'b', baseCommit: 'x' },
    timestamps: { createdAt: 1 },
  });
  const service = createLabService({
    ctx: { effect: () => {}, get: () => null, logger: { info() {}, warn() {} } },
    store, kernel, git: null, runtime: { start: async () => ({ started: true }) },
    transcript: null, orchestrator: null, auto: null,
    cluster: { getStatus: () => ({ enabled: false, fleet: { enabled: false, machines: [] } }) },
    clusterAdmin: null,
  });
  await assert.rejects(
    () => service.startNode(projectId, 'n-0001'),
    (error) => error?.code === 'fleet_unavailable' && /fleet inventory/.test(error.message),
  );
  await store.close();
});

test('config.models.roles is honored by update_project (flat alias and null delete work)', async () => {
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  const projectId = 'roles-save-p';
  await store.saveProject({
    id: projectId, revision: 0, counters: { eventSeq: 0 },
    config: { maxRunningNodes: 4, maxNodes: 60, resourcePools: { gpu: 1 }, nodeTimeoutMinutes: 10 },
    createdAt: 0, updatedAt: 0,
  });
  kernel.load(projectId);
  const service = createLabService({
    ctx: { effect: () => {}, get: () => null, logger: { info() {}, warn() {} } },
    store, kernel, git: null, runtime: null, transcript: null, orchestrator: null, auto: null,
    cluster: null, clusterAdmin: null,
  });
  await service.updateProject(projectId, { config: { models: { roles: { advisor: { reasoningEffort: 'low' }, worker: { provider: 'p', model: 'm', reasoningEffort: 'max' } } } } });
  const roles = store.getProject(projectId).config.models.roles;
  assert.deepEqual(roles.advisor, { reasoningEffort: 'low' });
  assert.deepEqual(roles.worker, { provider: 'p', model: 'm', reasoningEffort: 'max' });
  await service.updateProject(projectId, { config: { models: { roles: { worker: null } } } });
  assert.equal(store.getProject(projectId).config.models.roles.worker, undefined);
  await assert.rejects(
    () => service.updateProject(projectId, { config: { models: { roles: { bogus: { provider: 'p', model: 'm' } } } } }),
    (error) => error?.code === 'bad_request',
  );
  await store.close();
});

test('a merge gets its own short budget instead of inheriting a long parent', async () => {
  // 08's field data: joins were 38% of nodes at a 1.8% completion rate, each burning a
  // full 20-minute timebox. A join is a git operation with a model turn on top, so the
  // budget is capped by scheduling.mergeTimeboxMinutes regardless of the parents.
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  const projectId = 'merge-budget-p';
  await store.saveProject({
    id: projectId, revision: 0, counters: { eventSeq: 0 },
    config: { maxRunningNodes: 1, resourcePools: { gpu: 1 }, maxNodes: 20,
              nodeTimeoutMinutes: 20, maxNodeTimeoutMinutes: 60 },
    createdAt: 0, updatedAt: 0,
  });
  kernel.load(projectId);
  const service = createLabService({
    ctx: { effect: () => {}, get: () => null, logger: { info() {}, warn() {} } },
    store, kernel, git: null, runtime: null, transcript: null, orchestrator: null,
    auto: null, cluster: null, clusterAdmin: null,
  });
  const { createOrchestrator } = await import('../host/orchestrator.js');
  const orchestrator = createOrchestrator({
    ctx: { effect: () => {}, get: () => null, logger: { info() {}, warn() {} } },
    store, kernel, git: null, runtime: null, cluster: null,
  });
  const project = store.getProject(projectId);
  // a 60-minute parent still yields the 10-minute merge budget, not 60
  assert.equal(orchestrator.mergeTimeboxMinutes(project, [{ timeboxMs: 60 * 60000 }]), 10);
  // a parent shorter than the merge budget does not shrink it below the project default
  assert.equal(orchestrator.mergeTimeboxMinutes(project, [{ timeboxMs: 2 * 60000 }]), 10);
  // a project that asks for a longer merge gets it, still clamped by the schema
  await store.saveProject({ ...project, config: { ...project.config,
    scheduling: { mergeTimeboxMinutes: 30 } } });
  kernel.load(projectId);
  assert.equal(orchestrator.mergeTimeboxMinutes(store.getProject(projectId), [{ timeboxMs: 60 * 60000 }]), 30);
  // an explicit per-node value still wins at the call site, not here
  assert.equal(typeof service.createMergeNode, 'function');
  await store.close();
});
