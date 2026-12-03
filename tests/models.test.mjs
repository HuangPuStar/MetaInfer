/**
 * Unit tests for the Lab model catalog (`GET /models`).
 *
 * Regression: `providerCatalog()` called `ctx.llm.listModels(provider.name)`
 * with the provider DISPLAY name (e.g. "腾讯云 Token Plan", "DeepSeek"), while
 * the DSH `llm` service keys its adapter registry by provider ROUTE ID
 * ("tencent-token-plan", "deepseek-official"). The lookup threw NO_ADAPTER,
 * the inner catch turned that into an empty list, and `GET /models` advertised
 * `providers[].models = []` for every provider — so the Lab UI model pickers
 * had no model choices and a provider's models could not be selected.
 *
 * Run with: `node --test tests/`.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildModelCatalog, resolveModelSelection } from '../host/models.js';

const DEFAULT_SELECTION = {
  provider: 'tencent-token-plan',
  model: 'deepseek/deepseek-flash',
  reasoningEffort: 'max',
};

function projectWithRoles(models) {
  return {
    id: 'prj-test',
    config: { modelOptions: [], models, routing: {} },
  };
}

function fakeCtx(seen) {
  return {
    agentDefaultModel: { currentSelection: () => ({ ...DEFAULT_SELECTION }) },
    llm: {
      listProviders: () => [
        { id: 'deepseek-official', name: 'DeepSeek' },
        { id: 'tencent-token-plan', name: '腾讯云 Token Plan' },
      ],
      // Only a route id resolves; a display name is an unknown adapter (like
      // the real LlmRuntime, which looks the route up in its adapter map).
      listModels: async (provider) => {
        seen.push(provider);
        if (provider !== 'tencent-token-plan') return [];
        return [{ id: 'deepseek/deepseek-flash', name: 'DeepSeek-V4.1-Flash' }];
      },
      resolveModelInfo: async (provider, model) => ({
        provider,
        id: model,
        name: 'DeepSeek-V4.1-Flash',
        context: { contextWindow: 1000000 },
        reasoning: { efforts: [{ id: 'max' }], defaultEffort: 'max' },
      }),
    },
  };
}

test('provider catalog queries listModels by route id, not display name', async () => {
  const seen = [];
  const catalog = await buildModelCatalog(fakeCtx(seen), projectWithRoles({ roles: {} }));

  assert.deepEqual([...seen].sort(), ['deepseek-official', 'tencent-token-plan']);

  const tokenPlan = catalog.providers.find((provider) => provider.id === 'tencent-token-plan');
  assert.ok(tokenPlan, 'tencent-token-plan must be listed');
  assert.equal(tokenPlan.name, '腾讯云 Token Plan');
  assert.deepEqual(tokenPlan.models, [
    { id: 'deepseek/deepseek-flash', name: 'DeepSeek-V4.1-Flash', efforts: ['max'], defaultEffort: 'max' },
  ]);

  // A provider with no credential/models still keeps its identity and offers no
  // choices — but the catalog must have asked it by route id too.
  const deepseek = catalog.providers.find((provider) => provider.id === 'deepseek-official');
  assert.equal(deepseek.name, 'DeepSeek');
  assert.deepEqual(deepseek.models, []);
});

test('project role models resolve to the pinned provider for every lab role', () => {
  const role = { ...DEFAULT_SELECTION };
  const project = projectWithRoles({
    roles: { worker: role, advisor: role, scheduler: role, controller: role, merge: role, gc: role },
  });
  const ctx = fakeCtx([]);

  for (const name of ['worker', 'advisor', 'scheduler', 'controller', 'merge', 'gc']) {
    const selection = resolveModelSelection(ctx, project, null, name);
    assert.equal(selection.provider, 'tencent-token-plan', `${name} provider`);
    assert.equal(selection.model, 'deepseek/deepseek-flash', `${name} model`);
    assert.equal(selection.reasoningEffort, 'max', `${name} effort`);
    assert.equal(selection.source, 'project-role', `${name} source`);
  }
});

test('the project default thinking effort applies when a role does not pin one', () => {
  const project = projectWithRoles({ defaultEffort: 'max', roles: {} });
  const ctx = fakeCtx([]);
  const selection = resolveModelSelection(ctx, project, null, 'worker');
  assert.equal(selection.reasoningEffort, 'max');
  assert.equal(selection.effortSource, 'project-default');
});

test('an explicit role effort wins over the project default', () => {
  const role = { provider: 'tencent-token-plan', model: 'deepseek/deepseek-flash', reasoningEffort: 'low' };
  const project = projectWithRoles({ defaultEffort: 'max', roles: { worker: role } });
  const selection = resolveModelSelection(fakeCtx([]), project, null, 'worker');
  assert.equal(selection.reasoningEffort, 'low');
  assert.equal(selection.effortSource, undefined);
});

test('a project default unsupported by the model degrades instead of failing', async () => {
  const { validateModelSelection } = await import('../host/models.js');
  const ctx = fakeCtx([]);
  // A distinct model id: the capability cache is keyed by provider/model.
  ctx.agentDefaultModel = { currentSelection: () => ({ ...DEFAULT_SELECTION, model: 'deepseek/effort-probe' }) };
  ctx.llm.resolveModelInfo = async (provider, model) => ({
    provider,
    id: model,
    capabilities: {},
    reasoning: { efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'high' },
  });
  const project = projectWithRoles({ defaultEffort: 'max', roles: {} });
  const selection = resolveModelSelection(ctx, project, null, 'worker');
  const checked = await validateModelSelection(ctx, project, selection);
  assert.equal(checked.reasoningEffort, 'high');
  assert.equal(checked.effortFallbackFrom, 'max');
});

test('an unsupported LOW default downgrades to the nearest weaker gear, never to max', async () => {
  const { validateModelSelection } = await import('../host/models.js');
  const ctx = fakeCtx([]);
  ctx.agentDefaultModel = { currentSelection: () => ({ ...DEFAULT_SELECTION, model: 'deepseek/effort-downgrade-probe' }) };
  ctx.llm.resolveModelInfo = async (provider, model) => ({
    provider,
    id: model,
    capabilities: {},
    // The wave9 report's exact shape: the model skips low/medium entirely.
    reasoning: { efforts: [{ id: 'off' }, { id: 'high' }, { id: 'max' }], defaultEffort: 'high' },
  });
  const project = projectWithRoles({ defaultEffort: 'low', roles: {} });
  const selection = resolveModelSelection(ctx, project, null, 'worker');
  const checked = await validateModelSelection(ctx, project, selection);
  assert.equal(checked.reasoningEffort, 'off', `low must downgrade to off, not upgrade to max: ${JSON.stringify(checked)}`);
  assert.equal(checked.effortFallbackFrom, 'low');
});

test('an unsupported MEDIUM default downgrades to low when low is supported', async () => {
  const { validateModelSelection } = await import('../host/models.js');
  const ctx = fakeCtx([]);
  ctx.agentDefaultModel = { currentSelection: () => ({ ...DEFAULT_SELECTION, model: 'deepseek/effort-downgrade-probe-2' }) };
  ctx.llm.resolveModelInfo = async (provider, model) => ({
    provider,
    id: model,
    capabilities: {},
    reasoning: { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'max' }], defaultEffort: 'low' },
  });
  const project = projectWithRoles({ defaultEffort: 'medium', roles: {} });
  const selection = resolveModelSelection(ctx, project, null, 'worker');
  const checked = await validateModelSelection(ctx, project, selection);
  assert.equal(checked.reasoningEffort, 'low', `medium must downgrade to low: ${JSON.stringify(checked)}`);
  assert.equal(checked.effortFallbackFrom, 'medium');
});

test('a role can pin only the thinking effort and keep the inherited model', () => {
  const project = projectWithRoles({ roles: { worker: { reasoningEffort: 'low' }, scheduler: { reasoningEffort: 'max' } } });
  const ctx = fakeCtx([]);
  const worker = resolveModelSelection(ctx, project, null, 'worker');
  assert.equal(worker.reasoningEffort, 'low', 'worker effort');
  assert.equal(worker.provider, DEFAULT_SELECTION.provider, 'worker inherits provider');
  assert.equal(worker.model, DEFAULT_SELECTION.model, 'worker inherits model');
  assert.equal(worker.source, 'project-role');
  const scheduler = resolveModelSelection(ctx, project, null, 'scheduler');
  assert.equal(scheduler.reasoningEffort, 'max', 'scheduler keeps its own gear');
  const advisor = resolveModelSelection(ctx, project, null, 'advisor');
  assert.equal(advisor.reasoningEffort, 'max', 'advisor falls back to the project default');
});
