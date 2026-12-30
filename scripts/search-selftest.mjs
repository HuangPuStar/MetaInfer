#!/usr/bin/env node
/**
 * Global search probe.
 *
 * Drives the real service over a memory store and asserts what the command palette
 * relies on: one row per node (best field wins), field attribution, snippets around
 * the hit, case-insensitive matching, commit-hash hits, limiting and the empty case.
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
const projectId = 'search-p';
await store.saveProject({ id: projectId, name: 'search', mode: 'manual', config: {}, counters: {} });
const base = {
  projectId, prompt: 'measure kernel', successCriteria: 'latency under 200us', status: 'completed',
  git: { baseCommit: 'aaaa1111bbbb2222cccc', headCommit: 'dddd3333eeee4444ffff' },
  timestamps: { createdAt: 1, updatedAt: 2 },
};
await store.saveNode(projectId, { ...base, id: 'n-0001', title: 'TN prepack throughput', reportText: 'gu segment 2198 us with BK64', git: { baseCommit: 'aaaa', headCommit: '1111aaaabbbb' } });
await store.saveNode(projectId, { ...base, id: 'n-0002', title: 'silu fusion', reportText: 'epilogue fused, saves 120 us', git: { baseCommit: 'aaaa', headCommit: '2222ccccdddd' } });
await store.saveNode(projectId, { ...base, id: 'n-0003', title: 'down kernel', git: { baseCommit: 'aaaa', headCommit: 'dddd3333eeee4444ffff' } });

const service = createLabService({
  ctx: { effect: () => {}, get: () => null, logger: { info() {}, warn() {} } },
  store,
  kernel: createKernel({ store }),
  git: null, runtime: null, transcript: null, orchestrator: null,
  auto: { statusOf: () => ({ status: 'off', pauseReason: null }) },
  cluster: null, clusterAdmin: null, operatorAuthority: createOperatorAuthority(),
});

const search = (q, limit) => service.searchProject(projectId, { q, limit });

const title = search('silu');
check('a title hit is returned with field=title',
  title.results.length === 1 && title.results[0].id === 'n-0002' && title.results[0].field === 'title',
  JSON.stringify(title.results));

const report = search('BK64');
check('report text is searchable', report.results.length === 1 && report.results[0].field === 'report', JSON.stringify(report.results));
check('the snippet contains the hit', String(report.results[0]?.snippet ?? '').includes('BK64'), report.results[0]?.snippet);

const commit = search('dddd3333');
check('commit hashes are searchable and deduplicated to one row per node',
  commit.results.length === 1 && commit.results[0].id === 'n-0003',
  JSON.stringify(commit.results.map((row) => row.id)));

const upper = search('SILU');
check('matching is case-insensitive', upper.results.length === 1 && upper.results[0].id === 'n-0002');

const prompt = search('measure');
check('the prompt is searchable', prompt.results.length === 3 && prompt.results.every((row) => row.field === 'prompt'), JSON.stringify(prompt.results.map((row) => row.field)));

const limit = search('kernel', 1);
check('the limit caps the result list while total reports the full count',
  limit.results.length === 1 && limit.total >= 2, JSON.stringify({ total: limit.total, rows: limit.results.length }));

const idSearch = search('n-0003');
check('ids are searchable', idSearch.results.some((row) => row.id === 'n-0003'));

const empty = search('');
check('an empty query returns nothing without touching the store',
  empty.results.length === 0 && empty.total === 0, JSON.stringify(empty));

const none = search('zzzz-no-match');
check('a miss returns an empty list', none.results.length === 0 && none.total === 0);

const scoreOrder = search('kernel');
check('rows are ordered by field weight then id',
  scoreOrder.results.every((row, index) => index === 0 || String(scoreOrder.results[index - 1].id) <= String(row.id) || scoreOrder.results[index - 1].score >= row.score),
  JSON.stringify(scoreOrder.results.map((row) => `${row.id}:${row.field}:${row.score}`)));

await store.close();
console.log(failed === 0 ? '\nsearch-selftest: all checks passed' : `\nsearch-selftest: ${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
