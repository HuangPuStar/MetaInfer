#!/usr/bin/env node
/**
 * Collections (clusters) probe.
 *
 * A collection is a named, nestable set: identity + membership, plus an optional
 * query for dynamic collections. This probe drives the real service and asserts:
 *
 *  - create with initial members, list with counts, get with resolved members;
 *  - add/remove batches, idempotent membership (set semantics);
 *  - nesting works and a cycle is rejected;
 *  - dynamic collections keep no membership rows;
 *  - deletion removes the collection and its membership rows;
 *  - every mutation appends a WAL entry.
 */
import assert from 'node:assert/strict';
import { openStore } from '../host/store.js';
import { createKernel } from '../host/kernel/instance.js';
import { createLabService } from '../host/lab-service.js';
import { createOperatorAuthority } from '../host/operator-token.js';
import { memoryDomain, storeContext } from './lib/memory-domain.mjs';

let failed = 0;
function asToolOk(result) {
  if (result === null || result === undefined) return false;
  if (result.ok === false) return false;
  if (result.ok === true) return result.data?.collections !== undefined ? true : (result.data !== undefined ? true : true);
  return result.collections !== undefined || result.name !== undefined;
}
function check(name, condition, detail = '') {
  if (condition) console.log(`ok   ${name}`);
  else { failed += 1; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
}

const domain = memoryDomain();
const store = await openStore(storeContext(domain));
const projectId = 'col-p';
await store.saveProject({ id: projectId, name: 'collections', mode: 'manual', config: {}, counters: {} });
const base = { projectId, prompt: 'p', status: 'completed', timestamps: { createdAt: 1, updatedAt: 2 } };
for (const id of ['n-1', 'n-2', 'n-3']) await store.saveNode(projectId, { ...base, id, title: id });

const service = createLabService({
  ctx: { effect: () => {}, get: () => null, logger: { info() {}, warn() {} } },
  store,
  kernel: createKernel({ store }),
  git: null, runtime: null, transcript: null, orchestrator: null,
  auto: { statusOf: () => ({ status: 'off', pauseReason: null }) },
  cluster: null, clusterAdmin: null, operatorAuthority: createOperatorAuthority(),
});

store.setStrictWrites('throw');
const walBefore = store.walLatestSeq(projectId).seq;
const alpha = await service.createCollection(projectId, { name: 'TN optimization', nodeIds: ['n-1', 'n-2'] });
check('a collection is created with its initial members',
  alpha.id?.startsWith('col-') && alpha.memberCount === 2 && alpha.nodeCount === 2, JSON.stringify(alpha));

const listed = await service.listCollections(projectId);
check('collections are listed with counts',
  listed.collections.length === 1 && listed.collections[0].memberCount === 2, JSON.stringify(listed.collections.map((row) => row.name)));

const added = await service.addCollectionMembers(projectId, alpha.id, { nodeIds: ['n-3', 'n-1'] });
check('adding members is a set operation (n-1 is not duplicated)',
  added.memberCount === 3 && added.members.filter((member) => member.id === 'n-1').length === 1,
  JSON.stringify(added.members));

const removed = await service.removeCollectionMembers(projectId, alpha.id, { nodeIds: ['n-3'] });
check('members can be removed', removed.memberCount === 2 && removed.members.every((member) => member.id !== 'n-3'));

const beta = await service.createCollection(projectId, { name: '200us reachability', collectionIds: [alpha.id] });
check('a collection can contain a collection',
  beta.collectionCount === 1 && beta.members.some((member) => member.type === 'collection' && member.id === alpha.id),
  JSON.stringify(beta.members));

let cycleError = null;
try {
  await service.addCollectionMembers(projectId, alpha.id, { collectionIds: [beta.id] });
} catch (error) {
  cycleError = error;
}
check('a collection cycle is rejected', cycleError !== null && /cycle/i.test(cycleError.message ?? ''), String(cycleError?.message));

const dynamic = await service.createCollection(projectId, {
  name: 'all completed',
  kind: 'dynamic',
  query: { kind: 'node', status: 'completed' },
});
check('a dynamic collection stores its query and no members',
  dynamic.kind === 'dynamic' && dynamic.memberCount === 0 && dynamic.query?.status === 'completed', JSON.stringify(dynamic));

const walAfter = store.walLatestSeq(projectId).seq;
check('every collection change appends to the WAL', walAfter > walBefore, `${walBefore} -> ${walAfter}`);
const walKinds = store.walQuery({ projectId, fromSeq: walBefore, limit: 100 }).entries.map((entry) => entry.kind);
check('the WAL records created/member.added/member.removed kinds',
  walKinds.includes('collection.created') && walKinds.includes('collection.member.added') && walKinds.includes('collection.member.removed'),
  JSON.stringify([...new Set(walKinds)]));

const single = await service.getCollection(projectId, beta.id);
check('getCollection resolves members', single.id === beta.id && single.members.length === 1);

await service.deleteCollection(projectId, alpha.id);
const afterDelete = await service.listCollections(projectId);
check('deleting a collection removes it from the list',
  afterDelete.collections.every((row) => row.id !== alpha.id), JSON.stringify(afterDelete.collections.map((row) => row.id)));
check('deleting a collection removes its membership rows',
  store.listCollectionMembers(projectId, alpha.id).length === 0);

// --- through the agent tool surface ------------------------------------------
const viaTool = await service.agentTool({ action: 'collection_list', projectId }, { kind: 'human', id: 'operator' });
check('agents can list collections', asToolOk(viaTool) && viaTool.collections.length >= 1, JSON.stringify(viaTool).slice(0, 120));
const createdByTool = await service.agentTool({ action: 'collection_create', projectId, name: 'agent made', nodeIds: ['n-1'] }, { kind: 'human', id: 'operator' });
check('agents can create a collection', asToolOk(createdByTool) && createdByTool.name === 'agent made', JSON.stringify(createdByTool).slice(0, 120));

// Nested integrity: depth, dynamic rejection, and detaching on delete.
{
  const deep = [];
  let parent = null;
  for (let index = 0; index < 8; index += 1) {
    const row = await service.createCollection(projectId, { name: `depth-${index}` });
    if (parent !== null) await service.addCollectionMembers(projectId, parent, { collectionIds: [row.id] });
    deep.push(row.id);
    parent = row.id;
  }
  let tooDeep = null;
  try {
    const leaf = await service.createCollection(projectId, { name: 'depth-9' });
    await service.addCollectionMembers(projectId, deep[7], { collectionIds: [leaf.id] });
  } catch (error) { tooDeep = error; }
  check('nesting deeper than 8 is rejected', tooDeep !== null && /too deep/.test(tooDeep.message ?? ''), String(tooDeep?.message));

  const dyn = await service.createCollection(projectId, { name: 'dynamic parent', kind: 'dynamic', query: { status: 'completed' } });
  let dynamicRejected = null;
  try { await service.addCollectionMembers(projectId, dyn.id, { collectionIds: [deep[0]] }); } catch (error) { dynamicRejected = error; }
  check('dynamic collections cannot take membership', dynamicRejected !== null, String(dynamicRejected?.message));

  const parentRow = await service.createCollection(projectId, { name: 'parent of child' });
  const childRow = await service.createCollection(projectId, { name: 'child to delete' });
  await service.addCollectionMembers(projectId, parentRow.id, { collectionIds: [childRow.id] });
  await service.deleteCollection(projectId, childRow.id);
  const parentAfter = await service.getCollection(projectId, parentRow.id);
  check('deleting a child detaches it from its parent',
    parentAfter.members.every((member) => !(member.type === 'collection' && member.id === childRow.id)),
    JSON.stringify(parentAfter.members));
}

await store.close();
console.log(failed === 0 ? '\ncollection-selftest: all checks passed' : `\ncollection-selftest: ${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
