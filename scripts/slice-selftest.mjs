#!/usr/bin/env node
/**
 * Slices probe: saved views (selection / filter / future pins) are opaque query JSON
 * with a name, and every mutation is in the WAL.
 */
import assert from 'node:assert/strict';
import { openStore } from '../host/store.js';
import { createKernel } from '../host/kernel/instance.js';
import { createLabService } from '../host/lab-service.js';
import { createOperatorAuthority } from '../host/operator-token.js';
import { memoryDomain, storeContext } from './lib/memory-domain.mjs';

let failed = 0;
function check(name, condition, detail = '') {
  if (condition) console.log(`ok   ${name}`);
  else { failed += 1; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
}

const domain = memoryDomain();
const store = await openStore(storeContext(domain));
const projectId = 'slice-p';
await store.saveProject({ id: projectId, name: 'slices', mode: 'manual', config: {}, counters: {} });
const service = createLabService({
  ctx: { effect: () => {}, get: () => null, logger: { info() {}, warn() {} } },
  store,
  kernel: createKernel({ store }),
  git: null, runtime: null, transcript: null, orchestrator: null,
  auto: { statusOf: () => ({ status: 'off', pauseReason: null }) },
  cluster: null, clusterAdmin: null, operatorAuthority: createOperatorAuthority(),
});

// The Host runs with kernel.strictWrites=throw: every browsing write must travel
// through the kernel permit, exactly like a DAG commit.
store.setStrictWrites('throw');
const walStart = store.walLatestSeq(projectId).seq;
const created = await service.sliceCreate(projectId, {
  name: 'night run',
  query: { nodeIds: ['n-1', 'n-2'] },
  pins: { 'n-1': { x: 120, y: 340 } },
});
check('a slice stores its query and pins',
  created.id?.startsWith('sl-') && created.query?.nodeIds?.length === 2 && created.pins?.['n-1']?.x === 120,
  JSON.stringify(created.pins));

const listed = await service.sliceList(projectId);
check('slices are listed', listed.slices.length === 1 && listed.slices[0].name === 'night run');

const updated = await service.sliceUpdate(projectId, created.id, { name: 'night run v2', query: { status: 'failed' } });
check('a slice can be renamed and requery', updated.name === 'night run v2' && updated.query.status === 'failed');

let missing = null;
try { await service.sliceUpdate(projectId, 'sl-nope', { name: 'x' }); } catch (error) { missing = error; }
check('updating a missing slice is a 404', missing !== null && missing.status === 404, String(missing?.status));

await service.sliceDelete(projectId, created.id);
check('deleting a slice removes it', (await service.sliceList(projectId)).slices.length === 0);

const kinds = store.walQuery({ projectId, fromSeq: walStart, limit: 50 }).entries.map((entry) => entry.kind);
check('slice changes append to the WAL',
  ['slice.created', 'slice.updated', 'slice.deleted'].every((kind) => kinds.includes(kind)), JSON.stringify([...new Set(kinds)]));

const viaTool = await service.agentTool({ action: 'slice_list', projectId }, { kind: 'human', id: 'operator' });
check('agents can list slices', Array.isArray(viaTool?.slices), JSON.stringify(viaTool).slice(0, 90));

await store.close();
console.log(failed === 0 ? '\nslice-selftest: all checks passed' : `\nslice-selftest: ${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
