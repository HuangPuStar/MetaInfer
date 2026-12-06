#!/usr/bin/env node
/**
 * Query-based node selection: status / kind / text / tag, alone and combined.
 * The same query powers the canvas "select by query" window and the agent tool.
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
const projectId = 'qry-p';
await store.saveProject({ id: projectId, name: 'query', mode: 'manual', config: {}, counters: {} });
const base = { projectId, prompt: 'p', needs: {}, timestamps: { createdAt: 1, updatedAt: 1 } };
await store.saveNode(projectId, { ...base, id: 'n-1', title: 'TN prepack', status: 'completed', reportText: 'gu 2198us' });
await store.saveNode(projectId, { ...base, id: 'n-2', title: 'silu fusion', status: 'failed', reportText: 'epilogue 120us' });
await store.saveNode(projectId, { ...base, id: 'n-3', title: 'down kernel', status: 'completed', reportText: 'down 1233us' });

const service = createLabService({
  ctx: { effect: () => {}, get: () => null, logger: { info() {}, warn() {} } },
  store,
  kernel: createKernel({ store }),
  git: null, runtime: null, transcript: null, orchestrator: null,
  auto: { statusOf: () => ({ status: 'off', pauseReason: null }) },
  cluster: null, clusterAdmin: null, operatorAuthority: createOperatorAuthority(),
});

store.setStrictWrites('throw');
await service.attributeSet(projectId, { subjectType: 'node', subjectId: 'n-1', key: 'user:topic', value: 'tn' });
await service.attributeSet(projectId, { subjectType: 'node', subjectId: 'n-2', key: 'user:topic', value: 'tn' });
await service.attributeSet(projectId, { subjectType: 'node', subjectId: 'n-3', key: 'user:area', value: 'down' });

const ids = (query) => service.queryNodes(projectId, query).ids;

check('an empty query returns every node', ids({}).length === 3, JSON.stringify(ids({})));
check('status filters', JSON.stringify(ids({ status: 'completed' })) === JSON.stringify(['n-1', 'n-3']), JSON.stringify(ids({ status: 'completed' })));
check('text scans the report body too', JSON.stringify(ids({ text: 'epilogue' })) === JSON.stringify(['n-2']), JSON.stringify(ids({ text: 'epilogue' })));
check('text is case-insensitive', ids({ text: 'SILU' }).length === 1);
check('a tag key matches', JSON.stringify(ids({ tag: 'user:topic' })) === JSON.stringify(['n-1', 'n-2']), JSON.stringify(ids({ tag: 'user:topic' })));
check('a tag key=value matches', JSON.stringify(ids({ tag: 'user:topic=tn' })) === JSON.stringify(['n-1', 'n-2']), JSON.stringify(ids({ tag: 'user:topic=tn' })));
check('a tag with a different value matches nothing', ids({ tag: 'user:topic=xx' }).length === 0);
check('status and tag combine', JSON.stringify(ids({ status: 'completed', tag: 'user:topic' })) === JSON.stringify(['n-1']), JSON.stringify(ids({ status: 'completed', tag: 'user:topic' })));
check('a miss is an empty list', ids({ text: 'zzz' }).length === 0);

const viaTool = await service.agentTool({ action: 'node_query', projectId, status: 'failed' }, { kind: 'human', id: 'operator' });
check('agents can run the same query', JSON.stringify(viaTool?.ids) === JSON.stringify(['n-2']), JSON.stringify(viaTool));

await store.close();
console.log(failed === 0 ? '\nnode-query-selftest: all checks passed' : `\nnode-query-selftest: ${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
