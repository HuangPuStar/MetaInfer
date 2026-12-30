#!/usr/bin/env node
/**
 * Attributes (tags) and the namespace registry.
 *
 * The registry is the only hard rule: a key must be `prefix:name`, and the prefix
 * decides cardinality and what an unknown prefix does (observe/warn/reject). This
 * probe asserts the contract the UI and agents rely on.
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
const projectId = 'attr-p';
await store.saveProject({ id: projectId, name: 'attributes', mode: 'manual', config: {}, counters: {} });
await store.saveNode(projectId, { id: 'n-1', projectId, title: 'n1', prompt: 'p', status: 'completed', timestamps: { createdAt: 1, updatedAt: 1 } });

const service = createLabService({
  ctx: { effect: () => {}, get: () => null, logger: { info() {}, warn() {} } },
  store,
  kernel: createKernel({ store }),
  git: null, runtime: null, transcript: null, orchestrator: null,
  auto: { statusOf: () => ({ status: 'off', pauseReason: null }) },
  cluster: null, clusterAdmin: null, operatorAuthority: createOperatorAuthority(),
});

const namespaces = await service.namespaceList(projectId);
check('builtin namespaces are seeded (sys/user/agent)',
  ['sys', 'user', 'agent'].every((prefix) => namespaces.namespaces.some((row) => row.prefix === prefix)),
  JSON.stringify(namespaces.namespaces.map((row) => row.prefix)));

store.setStrictWrites('throw');
const walStart = store.walLatestSeq(projectId).seq;
const set = await service.attributeSet(projectId, { subjectType: 'node', subjectId: 'n-1', key: 'user:topic', value: 'tn' });
check('a multi-valued namespace stores a value', set.attribute?.values?.[0] === 'tn' || set.values?.[0] === 'tn', JSON.stringify(set));

const appended = await service.attributeSet(projectId, { subjectType: 'node', subjectId: 'n-1', key: 'user:topic', value: 'copy' });
const topic = (appended.values ?? appended.attribute?.values ?? []);
check('a multi-valued key accumulates values', topic.includes('tn') && topic.includes('copy'), JSON.stringify(topic));

const listed = await service.attributesOf(projectId, 'node', 'n-1');
check('attributes are listed per subject',
  listed.attributes.length === 1 && listed.attributes[0].key === 'user:topic' && listed.attributes[0].values.length === 2,
  JSON.stringify(listed.attributes));

let badKey = null;
try { await service.attributeSet(projectId, { subjectType: 'node', subjectId: 'n-1', key: 'noprefix', value: 'x' }); } catch (error) { badKey = error; }
check('a key without a prefix is rejected', badKey !== null && /prefix:name/.test(badKey.message ?? ''), String(badKey?.message));

let unknownPrefix = null;
try { await service.attributeSet(projectId, { subjectType: 'node', subjectId: 'n-1', key: 'unknown:thing', value: 'x' }); } catch (error) { unknownPrefix = error; }
check('an unregistered prefix is rejected by default', unknownPrefix !== null, String(unknownPrefix?.message ?? '(accepted)'));

const registered = await service.namespaceRegister(projectId, { prefix: 'topic', cardinality: 'multi', visibility: 'visible' });
check('a namespace can be registered', registered.namespace?.prefix === 'topic' || registered.prefix === 'topic', JSON.stringify(registered));

const withTopic = await service.attributeSet(projectId, { subjectType: 'node', subjectId: 'n-1', key: 'topic:kernel', value: 'fused' });
check('a registered prefix is accepted', (withTopic.values ?? []).includes('fused'), JSON.stringify(withTopic));

let reserved = null;
try { await service.namespaceRegister(projectId, { prefix: 'sys' }); } catch (error) { reserved = error; }
check('sys cannot be re-registered', reserved !== null, String(reserved?.message ?? '(accepted)'));

let single = null;
try {
  await service.namespaceRegister(projectId, { prefix: 'single', cardinality: 'single' });
  await service.attributeSet(projectId, { subjectType: 'node', subjectId: 'n-1', key: 'single:flag', values: ['a', 'b'] });
} catch (error) { single = error; }
check('a single-valued namespace rejects two values', single !== null && /single/.test(single.message ?? ''), String(single?.message));

await service.attributeRemove(projectId, { subjectType: 'node', subjectId: 'n-1', key: 'user:topic', value: 'tn' });
const afterRemove = await service.attributesOf(projectId, 'node', 'n-1');
const remaining = afterRemove.attributes.find((row) => row.key === 'user:topic');
check('removing one value keeps the others', remaining !== undefined && remaining.values.length === 1 && remaining.values[0] === 'copy', JSON.stringify(remaining));

await service.attributeRemove(projectId, { subjectType: 'node', subjectId: 'n-1', key: 'user:topic' });
check('removing the key drops the attribute', (await service.attributesOf(projectId, 'node', 'n-1')).attributes.every((row) => row.key !== 'user:topic'));

const walAfter = store.walLatestSeq(projectId).seq;
const kinds = store.walQuery({ projectId, fromSeq: walStart, limit: 100 }).entries.map((entry) => entry.kind);
check('attribute changes append to the WAL',
  walAfter > walStart && kinds.includes('attribute.set') && kinds.includes('attribute.removed'),
  JSON.stringify([...new Set(kinds)]));

const viaTool = await service.agentTool({ action: 'attribute_list', projectId, subjectType: 'node', subjectId: 'n-1' }, { kind: 'human', id: 'operator' });
check('agents can read attributes through the tool', viaTool?.attributes !== undefined, JSON.stringify(viaTool).slice(0, 100));

await store.close();
console.log(failed === 0 ? '\nattribute-selftest: all checks passed' : `\nattribute-selftest: ${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
