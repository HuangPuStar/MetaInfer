import test from 'node:test';
import assert from 'node:assert/strict';
import { createGcRunner, GC_SCHEMA } from '../host/gc.js';

// bug #27 (reported by 08): every node termination spawned a role=gc subagent
// without provider/model, so each postmortem failed in 1-8s with
// "gc stopped: error" and nobody noticed, because the breaker only counts
// planning roles. The activation request must carry the resolved selection.
function fixture({ result = { stopReason: 'completed', output: { cause: 'done', leftovers: [], cleanupRequested: false, recommendation: 'none', summary: 'ok' } } } = {}) {
  const project = { id: 'p', name: 'gc', revision: 3, repo: { path: '/repos/p' }, config: { models: { default: { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'low' } } } };
  const node = { id: 'n-0001', projectId: 'p', status: 'failed', kind: 'experiment', title: 't', termination: { cause: 'timeout' } };
  const runs = [];
  const store = { getProject: () => structuredClone(project), getNode: () => structuredClone(node) };
  const kernel = { executor: { commit: async (_p, cmd) => { runs.push(...(cmd.mutations ?? [])); return { ok: true, revision: 4 }; } } };
  const orchestrator = { ensureController: async () => ({ id: 'controller' }) };
  const seen = [];
  const start = async (_ctx, spec) => {
    seen.push(spec);
    return { result: Promise.resolve(result), dispose: async () => {} };
  };
  const runner = createGcRunner({ ctx: {}, store, orchestrator, kernel, start });
  return { runner, seen, runs };
}

test('the gc subagent is spawned with an explicit provider/model (bug #27)', async () => {
  const f = fixture();
  await f.runner.run('p', 'n-0001', { cause: 'timeout' });
  assert.equal(f.seen.length, 1);
  const req = f.seen[0].request;
  assert.equal(req.agentPreset, 'lab-gc');
  assert.deepEqual(req.agentOptions, { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'low' });
  assert.deepEqual(req.outputSchema, GC_SCHEMA);
  const run = f.runs.find((m) => m.op === 'run.put');
  assert.deepEqual(run.run.model, { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'low', source: 'project-default' },
    'the run record must name the model it actually used, in the same shape as worker runs');
  assert.equal(run.run.role, 'gc');
});

test('a failed gc run still records the model it attempted', async () => {
  const f = fixture({ result: { stopReason: 'error' } });
  await f.runner.run('p', 'n-0001', { cause: 'timeout' });
  const put = f.runs.find((m) => m.op === 'run.put');
  assert.equal(put.run.model.model, 'deepseek-v4.1-flash');
});
