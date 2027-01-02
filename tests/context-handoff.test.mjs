import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BRANCH_BYTES_LIMIT,
  BRANCH_NODE_LIMIT,
  branchCanBeDead,
  buildBranchReport,
  buildHierarchyReview,
  normalizeBranchOutput,
  validateEvidencePointers,
  validateHierarchyReview,
} from '../host/experts/hierarchy.js';
import { createLabService } from '../host/lab-service.js';
import { createRetryLifecycle } from '../host/runtime/retry-lifecycle.js';
import { leadPromptParts, roleTimeoutMs, roleTimeoutSource } from '../host/experts/planning.js';
import { normalizeConfig } from '../host/lab/config.js';
import { captureAttemptRecovery, formatPreviousAttemptContext } from '../host/runtime/retry-context.js';
import { autonomyOptions } from '../host/autonomy.js';
import { createAutoController } from '../host/auto.js';
import { recoveryNodeCreator } from '../host/experts/recovery-node.js';
import { createBranches } from '../host/experts/branches.js';

test('branch report prioritizes current events, keeps raw metrics/criteria/failure in focusNodes, and obeys 20 KB + 3x compression', () => {
  const now = 1_700_000_000_000;
  const longSummary = `Latency improved to 88.10 ms after the tile change. ${'Verified detail. '.repeat(8)}`;
  const nodes = Array.from({ length: 50 }, (_, index) => ({
    id: `n-${String(index).padStart(4, '0')}`,
    parentId: index === 0 ? null : `n-${String(index - 1).padStart(4, '0')}`,
    title: `experiment ${index}`,
    prompt: `Implement detailed kernel optimization variant ${index}. `.repeat(10),
    status: index % 7 === 1 ? 'failed' : 'completed',
    successCriteria: index === 0 ? 'Correctness passes and latency < 90 ms' : 'complete',
    ...(index % 7 === 1 ? { error: { code: 'timeout', message: 'worker killed after 600s' } } : {}),
    report: {
      summary: index === 0 ? longSummary : `Measured variant ${index} across S1..S4: latency ${(100 + index).toFixed(1)} ms.`,
      success: index % 5 !== 0 || index === 0,
      metrics: index === 0
        ? [{ name: 'latency_ms', value: '88.10', unit: 'ms' }, { name: 'throughput', value: '1234', unit: 'tok/s' }]
        : [{ name: 'latency_ms', value: String(100 + index), unit: 'ms' }],
      changes: ['tile 128'],
      next: ['verify batch 64'],
      risks: ['only batch 1 measured'],
    },
    timestamps: { createdAt: index + 1, completedAt: (index + 1) * 100, updatedAt: (index + 1) * 100 },
  }));

  // Both current events are older than the newest 15-node frontier and must
  // still be selected in focusNodes and placed first in evidence priority.
  const report = buildBranchReport({
    branchId: 'n-0000',
    nodes,
    eventNodeIds: ['n-0000', 'n-0001'],
    now,
  });

  assert.ok(report.nodeCount <= BRANCH_NODE_LIMIT);
  assert.ok(report.outputBytes <= BRANCH_BYTES_LIMIT, `outputBytes=${report.outputBytes} must stay <= ${BRANCH_BYTES_LIMIT}`);
  assert.deepEqual(report.eventNodeIds, ['n-0000', 'n-0001']);

  const eventNode = report.focusNodes.find((node) => node.id === 'n-0000');
  assert.equal(eventNode.currentEvent, true);
  assert.equal(eventNode.successCriteria, 'Correctness passes and latency < 90 ms');
  assert.deepEqual(eventNode.report.metrics.map((metric) => metric.name), ['latency_ms', 'throughput']);
  assert.equal(eventNode.report.metrics[0].value, '88.10');
  assert.deepEqual(eventNode.report.changes, ['tile 128']);

  const failedNode = report.focusNodes.find((node) => node.id === 'n-0001');
  assert.match(failedNode.failureReason, /timeout/);
  assert.match(failedNode.failureReason, /worker killed after 600s/);

  // executionFailures must be ordered newest-first so truncation drops oldest failures, not newest.
  assert.ok(report.executionFailures.length >= 2);
  assert.equal(report.executionFailures[0].nodeId, 'n-0043', 'newest execution failure must be first');

  const eventEvidence = report.evidence.find((pointer) => pointer.nodeId === 'n-0000');
  assert.equal(eventEvidence.field, 'report.summary');
  assert.match(eventEvidence.quote, /Latency improved to 88\.10 ms/);
  const failureEvidence = report.evidence.find((pointer) => pointer.nodeId === 'n-0001');
  assert.equal(failureEvidence.field, 'failureReason');
  assert.match(failureEvidence.quote, /timeout/);
  assert.deepEqual(validateEvidencePointers(report.evidence, nodes), []);

  // Realistic 50-node hierarchy review must pass 3x compression validation!
  const review = buildHierarchyReview({ project: { id: 'p-50', config: {} }, nodes, now });
  assert.deepEqual(validateHierarchyReview(review, nodes), []);
  assert.ok(review.reports[0].outputBytes <= BRANCH_BYTES_LIMIT);
});

test('Lead prompt receives Host focusNodes raw metrics/criteria, incumbentBest, and deduplicated do-not-retry block (no context_read bloat)', () => {
  const summary = 'Latency is 88.10 ms with the new tile.';
  const nodes = [{
    id: 'root',
    parentId: null,
    title: 'root experiment',
    status: 'completed',
    successCriteria: 'latency < 90 ms',
    report: {
      summary,
      success: true,
      metrics: [{ name: 'latency_ms', value: '88.10', unit: 'ms' }],
      changes: ['tile 128'],
      next: ['verify batch 64'],
      risks: ['small-batch only'],
    },
    timestamps: { createdAt: 1, completedAt: 2 },
  }];
  const report = buildBranchReport({ branchId: 'root', nodes, eventNodeIds: ['root'] });
  const project = {
    id: 'p-context',
    autoState: { strategy: 'autonomous', autonomy: { goalPolicy: 'optimize', bestNodeId: 'root' } },
    config: { maxRunningNodes: 4, resourcePools: {}, advisor: {} },
  };
  const review = { branchCount: 1, activeBranchCount: 1, groupedTeams: [], escalations: {} };
  const branchRun = {
    branchId: 'root',
    status: 'completed',
    events: [{ eventKey: 'root:completed:2', nodeId: 'root', status: 'completed' }],
    report,
    output: {
      branchId: 'root',
      health: 'healthy',
      escalate: false,
      reasonCodes: [],
      verified: [{ nodeId: 'root', hypothesis: 'tile improves latency', confidence: 0.9 }],
      ruledOut: [],
      candidates: [],
      evidence: [{ nodeId: 'root', field: 'report.summary', quote: summary }],
    },
  };
  const { text } = leadPromptParts(
    project,
    review,
    [branchRun],
    [],
    {
      incumbentBest: { id: 'root', headCommit: 'abc', title: 'root experiment', summary, metrics: [{ name: 'latency_ms', value: '88.10', unit: 'ms' }] },
      resources: { pools: {}, free: {}, held: {}, maxRunningNodes: 4, runningCount: 0, freeSlots: 4 },
    },
  );
  assert.match(text, /evidenceSnapshot/);
  assert.match(text, /focusNodes/);
  assert.match(text, /latency_ms/);
  assert.match(text, /88\.10/);
  assert.match(text, /latency < 90 ms/);
  assert.match(text, /Incumbent best verified node/);
  assert.match(text, /Optimize-mode depth over fragmentation/);
  assert.match(text, /no external tool calls/);
  assert.doesNotMatch(text, /context_read/);
});

test('older disproved findings stay in Lead do-not-retry once; normalizeBranchOutput blocks false death, clears escalate and hallucinated doNotRetryNodeIds', () => {
  const now = 1_700_000_000_000;
  const nodes = Array.from({ length: 30 }, (_, index) => ({
    id: `n-${String(index).padStart(4, '0')}`,
    parentId: index === 0 ? null : `n-${String(index - 1).padStart(4, '0')}`,
    title: index === 0 ? 'old negative single-pass' : `experiment ${index}`,
    prompt: `experiment prompt ${index} `.repeat(8),
    status: index === 29 ? 'failed' : 'completed',
    successCriteria: index === 0 ? 'latency < 60 ms and latency-v2 valid' : 'complete',
    ...(index === 29 ? { error: { code: 'ETIMEDOUT', message: 'worker stream disconnected' }, termination: { kind: 'timeout' } } : {}),
    report: index === 0
      ? {
          summary: 'Single-pass failed: 0.703 ms is slower than 0.671 ms two-pass.',
          success: false,
          metrics: [{ name: 'single_pass_ms', value: '0.703', unit: 'ms' }],
          blockers: ['single pass requires 16 MiB on-chip row retention'],
          risks: ['grid barrier skew'],
        }
      : { summary: `summary ${index}`, success: true, metrics: [{ name: 'ms', value: String(index), unit: 'ms' }] },
    timestamps: { createdAt: index + 1, completedAt: (index + 1) * 100, updatedAt: (index + 1) * 100 },
  }));

  // Triggered strictly by the latest execution failure (n-0029), even though an
  // older scientific refutation (n-0000) exists in branch history.
  const report = buildBranchReport({ branchId: 'n-0000', nodes, eventNodeIds: ['n-0029'], now });
  assert.deepEqual(report.doNotRetryNodeIds, ['n-0000']);
  assert.equal(report.ruledOut.length, 1);
  assert.equal(report.ruledOut[0].nodeId, 'n-0000');
  assert.equal(report.ruledOut[0].doNotRetry, true);
  assert.equal(report.ruledOut[0].successCriteria, 'latency < 60 ms and latency-v2 valid');
  assert.deepEqual(report.ruledOut[0].failedConditions, ['single pass requires 16 MiB on-chip row retention', 'grid barrier skew']);
  assert.deepEqual(report.ruledOut[0].metrics, [{ name: 'single_pass_ms', value: '0.703', unit: 'ms' }]);
  assert.equal(report.executionFailures.length, 1);
  assert.equal(report.executionFailures[0].nodeId, 'n-0029');
  assert.equal(report.health, 'watch');
  assert.equal(branchCanBeDead(report), false, 'mixed branch triggered purely by execution failure must not become dead');

  const pollutedOutput = {
    branchId: 'n-0000',
    health: 'dead',
    escalate: true,
    reasonCodes: ['branch_death'],
    ruledOut: [{ nodeId: 'n-0000' }, { nodeId: 'n-0029', reason: 'wrongly put failed execution in ruledOut' }],
    doNotRetryNodeIds: ['n-0000', 'n-0029'],
    executionFailures: [],
    candidates: [],
    evidence: [],
  };
  const normalized = normalizeBranchOutput(pollutedOutput, report);
  assert.equal(normalized.health, 'watch');
  assert.equal(normalized.escalate, false, 'escalate must clear when blocked branch_death was the only reason');
  assert.deepEqual(normalized.reasonCodes, []);
  assert.deepEqual(normalized.ruledOut.map((row) => row.nodeId), ['n-0000']);
  assert.deepEqual(normalized.doNotRetryNodeIds, ['n-0000']);
  assert.deepEqual(normalized.executionFailures.map((row) => row.nodeId), ['n-0029']);

  // Execution-only branch with hallucinated doNotRetryNodeIds
  const execOnlyReport = buildBranchReport({
    branchId: 'f',
    nodes: [{ id: 'f', title: 'failed worker', status: 'failed', error: { code: 'ETIMEDOUT', message: 'stream disconnected' }, timestamps: { createdAt: 1 } }],
  });
  const cleanedExecOnly = normalizeBranchOutput({
    branchId: 'f', health: 'dead', escalate: true, reasonCodes: ['branch_death'],
    ruledOut: [{ nodeId: 'f' }], doNotRetryNodeIds: ['f'], executionFailures: [], candidates: [], evidence: [],
  }, execOnlyReport);
  assert.equal(cleanedExecOnly.health, 'watch');
  assert.equal(cleanedExecOnly.escalate, false);
  assert.deepEqual(cleanedExecOnly.ruledOut, []);
  assert.equal(cleanedExecOnly.doNotRetryNodeIds, undefined, 'hallucinated doNotRetryNodeIds must be stripped when ruledOut is empty');
  assert.deepEqual(cleanedExecOnly.executionFailures.map((row) => row.nodeId), ['f']);
  assert.deepEqual(cleanedExecOnly.reasonCodes, []);

  // Healthy active branch must never be declared dead even if model tries
  const activeReport = buildBranchReport({
    branchId: 'a',
    nodes: [
      { id: 'a', title: 'refuted', status: 'completed', report: { success: false, summary: 'refuted' }, timestamps: { createdAt: 1 } },
      { id: 'b', parentId: 'a', title: 'still running', status: 'running', timestamps: { createdAt: 2 } },
    ],
  });
  assert.equal(activeReport.health, 'healthy');
  assert.equal(branchCanBeDead(activeReport), false);
  const cleanedActive = normalizeBranchOutput({
    branchId: 'a', health: 'dead', escalate: true, reasonCodes: ['branch_death'],
    ruledOut: [], executionFailures: [], candidates: [], evidence: [],
  }, activeReport);
  assert.equal(cleanedActive.health, 'healthy');
  assert.equal(cleanedActive.escalate, false);

  const leadRun = {
    branchId: 'n-0000',
    status: 'completed',
    events: [{ eventKey: 'n-0029:failed:3000', nodeId: 'n-0029', status: 'failed' }],
    report,
    output: normalized,
  };
  const { text, stats } = leadPromptParts(
    { id: 'p-neg', config: { maxRunningNodes: 4, resourcePools: {}, advisor: {} } },
    { branchCount: 1, activeBranchCount: 1, groupedTeams: [], escalations: {} },
    [leadRun], [],
    { resources: { pools: {}, free: {}, held: {}, maxRunningNodes: 4, runningCount: 0, freeSlots: 4 } },
  );
  assert.equal(stats.doNotRetryCount, 1);
  const section = text.split('# Authoritative do-not-retry findings')[1]?.split('\n# Branch reports')[0] ?? '';
  assert.match(section, /n-0000/);
  assert.match(section, /latency < 60 ms and latency-v2 valid/);
  assert.match(section, /single pass requires 16 MiB on-chip row retention/);
  assert.match(section, /0\.703/);
  assert.doesNotMatch(section, /n-0029/);
  // Ensure ruledOut detail is NOT duplicated inside # Branch reports
  const branchSection = text.split('# Branch reports')[1]?.split('\n# Pending branch-report')[0] ?? '';
  assert.doesNotMatch(branchSection, /single pass requires 16 MiB on-chip row retention/);
});

test('autoJoin prevents single-sibling cascade (#21), folds completed subsets on >=2 new siblings, ignores unsafe merges, and createMergeNode rejects redundant parents', async () => {
  const baseNodes = [
    { id: 'root', title: 'Root', status: 'completed', git: { baseCommit: 'base', headCommit: 'root' }, timestamps: { createdAt: 1 } },
    { id: 'a', parentId: 'root', title: 'Opt A', status: 'completed', git: { baseCommit: 'root', headCommit: 'h-a' }, report: { success: true }, timestamps: { createdAt: 2 } },
    { id: 'b', parentId: 'root', title: 'Opt B', status: 'completed', git: { baseCommit: 'root', headCommit: 'h-b' }, report: { success: true }, timestamps: { createdAt: 3 } },
    { id: 'c', parentId: 'root', title: 'Opt C', status: 'completed', git: { baseCommit: 'root', headCommit: 'h-c' }, report: { success: true }, timestamps: { createdAt: 4 } },
    { id: 'm-ab', kind: 'merge', title: 'Join AB', status: 'completed', parentIds: ['a', 'b'], parentId: 'a', git: { baseCommit: 'root', headCommit: 'h-mab' }, report: { success: true }, timestamps: { createdAt: 5 } },
  ];
  const project = { id: 'p-join', config: { scheduling: { autoJoin: true, maxActiveJoins: 1 } }, repo: { path: '/tmp/repo' } };
  const joins = [];
  let currentNodes = [...baseNodes];
  const service = createLabService({
    ctx: { effect: () => {}, get: () => null, logger: { info() {}, warn() {} } },
    store: { getProject: () => project, listNodes: () => currentNodes },
    kernel: null,
    git: {},
    runtime: null,
    transcript: null,
    orchestrator: {
      createMergeNode: async (id, input) => {
        joins.push({ id, input });
        return { ok: true, node: { id: 'm-next' } };
      },
    },
    auto: { statusOf: () => ({ status: 'off' }) },
    cluster: null,
    clusterAdmin: null,
  });

  // Only 1 new unmerged sibling (c) -> must NOT cascade a serial merge.
  const singleSkip = await service.autoJoinCompleted('p-join');
  assert.equal(singleSkip.ok, true);
  assert.deepEqual(singleSkip.created, []);
  assert.equal(joins.length, 0);

  // Once a 2nd unmerged sibling (d) completes -> folds {a,b} into m-ab and merges [c, d, m-ab].
  currentNodes = [
    ...baseNodes,
    { id: 'd', parentId: 'root', title: 'Opt D', status: 'completed', git: { baseCommit: 'root', headCommit: 'h-d' }, report: { success: true }, timestamps: { createdAt: 6 } },
  ];
  const joined = await service.autoJoinCompleted('p-join');
  assert.equal(joined.ok, true);
  assert.equal(joins.length, 1);
  assert.deepEqual(joins[0].input.parentIds, ['c', 'd', 'm-ab']);
  assert.match(joins[0].input.title, /Join AB/);
  assert.doesNotMatch(joins[0].input.title, /Opt A/);

  // If previous merge of {a,b} FAILED, do not drag {a,b} into the fresh join of {c,d}.
  joins.length = 0;
  currentNodes = [
    ...baseNodes.slice(0, 4),
    { id: 'm-ab-fail', kind: 'merge', title: 'Failed AB', status: 'failed', parentIds: ['a', 'b'], parentId: 'a', git: { baseCommit: 'root', headCommit: null }, timestamps: { createdAt: 5 } },
    { id: 'd', parentId: 'root', title: 'Opt D', status: 'completed', git: { baseCommit: 'root', headCommit: 'h-d' }, report: { success: true }, timestamps: { createdAt: 6 } },
  ];
  const joinedAfterFail = await service.autoJoinCompleted('p-join');
  assert.equal(joinedAfterFail.ok, true);
  assert.equal(joins.length, 1);
  assert.deepEqual(joins[0].input.parentIds, ['c', 'd']);

  // Direct createMergeNode rejects redundant parent list containing both m-ab and its already-merged parent a.
  const branches = createBranches({
    requireProject: () => ({ id: 'p-join', config: { maxNodes: 20, resourcePools: {} }, repo: { path: '/tmp/repo' } }),
    commitMutations: async () => ({ ok: true }),
    normalizeNeeds: () => ({ needs: {} }),
    sealParent: async () => {},
    createChild: async () => {},
    ctx: {},
    store: {
      withProjectLock: async (_id, fn) => fn(),
      listNodes: () => baseNodes,
    },
    git: {},
    kernel: null,
  });
  await assert.rejects(
    () => branches.createMergeNode('p-join', { parentIds: ['m-ab', 'a'] }),
    (err) => err?.code === 'merge_duplicate' && /redundantly includes/i.test(err.message),
  );

  // Automatic retry refuses reopening a completed node.
  const lifecycle = createRetryLifecycle({
    store: { withProjectLock: async (_id, fn) => fn() },
    kernel: { executor: { ensureRecoveredLocked: async () => {} } },
    requireProject: () => ({ id: 'p-retry', config: {}, mode: 'auto', autoState: { startedAt: 1 } }),
    requireNode: () => ({ id: 'n-1', kind: 'experiment', status: 'completed', currentAttempt: 1, attempts: [{ attempt: 1, autoGeneration: 1 }], sessionId: 's1' }),
    start: async () => {},
    needsSandbox: () => false,
    lifetime: { signal: { aborted: false, addEventListener() {} } },
  });
  await assert.rejects(
    () => lifecycle.retry('p-retry', 'n-1', { automatic: true, autoGeneration: 1 }),
    (error) => error?.code === 'node_not_retryable' && /cannot reopen a completed node/i.test(error.message),
  );
});

test('recoveryNodeCreator blocks semantically duplicate alternative against completed refuted node', async () => {
  const nodes = [
    {
      id: 'n-0001', status: 'completed', title: 'Two-pass LayerNorm baseline',
      prompt: 'Benchmark two-pass LayerNorm baseline on BW1000',
      git: { headCommit: 'a'.repeat(40), baseCommit: '0'.repeat(40) },
      report: { success: true, summary: '0.671 ms baseline' },
      timestamps: { createdAt: 1, completedAt: 2 },
    },
    {
      id: 'n-0002', parentId: 'n-0001', status: 'completed', title: 'Single-pass LayerNorm LDS row retention',
      prompt: 'Implement single-pass LayerNorm kernel caching full row in LDS shared memory on BW1000',
      git: { headCommit: 'b'.repeat(40), baseCommit: 'a'.repeat(40) },
      report: { success: false, summary: '0.703 ms slower than 0.671 ms' },
      timestamps: { createdAt: 3, completedAt: 4 },
    },
  ];
  const project = {
    id: 'p-rec',
    revision: 1,
    mode: 'auto',
    repo: { path: '/tmp/repo', baseCommit: '0'.repeat(40) },
    config: { resourcePools: { gpu: 1 }, maxNodes: 20 },
    autoState: { strategy: 'autonomous', status: 'running', startedAt: 10, autonomy: { recoveries: 1, maxRecoveries: 12 } },
  };
  const createRecoveryNode = recoveryNodeCreator({
    store: { withProjectLock: async (_id, fn) => fn(), listNodes: () => nodes },
    kernel: { executor: { ensureRecoveredLocked: async () => {} } },
    git: {},
    requireProject: () => project,
    normalizeNeeds: (needs) => ({ needs: needs ?? {} }),
    createChild: async () => { throw new Error('must not create duplicate recovery'); },
  });
  await assert.rejects(
    () => createRecoveryNode('p-rec', {
      generation: 10,
      attempt: 1,
      sourceId: 'n-0002',
      kind: 'alternative',
      title: 'Single-pass LayerNorm LDS row retention',
      prompt: 'Implement single-pass LayerNorm kernel caching full row in LDS shared memory on BW1000',
      isCurrent: () => true,
    }),
    (err) => err?.code === 'duplicate_recovery',
  );
});

test('execution failure is not reported as scientific ruledOut or branch death', () => {
  const nodes = [{
    id: 'f-1',
    parentId: null,
    title: 'timed out run',
    status: 'failed',
    error: { code: 'ETIMEDOUT', message: 'stream disconnected before completion' },
    termination: { kind: 'timeout' },
    timestamps: { createdAt: 1, updatedAt: 2 },
  }, {
    id: 'c-1',
    parentId: 'f-1',
    title: 'successful run',
    status: 'completed',
    report: { summary: 'verified', success: true, metrics: [{ name: 'ms', value: '10', unit: 'ms' }] },
    timestamps: { createdAt: 3, completedAt: 4 },
  }];
  const report = buildBranchReport({ branchId: 'f-1', nodes });
  assert.equal(report.health, 'watch');
  assert.equal(report.escalate, false);
  assert.deepEqual(report.ruledOut, []);
  assert.equal(report.executionFailures.length, 1);
  assert.equal(report.executionFailures[0].nodeId, 'f-1');
  assert.equal(report.executionFailures[0].outcome, 'execution_failure');
  assert.match(report.executionFailures[0].reason, /ETIMEDOUT/);
  assert.match(report.executionFailures[0].reason, /stream disconnected/);
  assert.equal(report.evidence[0].nodeId, 'f-1');
  assert.equal(report.evidence[0].field, 'failureReason');
});

test('previous attempt diagnostics survive retry clearing and render into the next Worker context', () => {
  const node = {
    id: 'n-1',
    status: 'failed',
    currentAttempt: 1,
    git: { headCommit: 'checkpoint-1', baseCommit: 'base-1' },
    error: { code: 'run_timeout', message: 'node exceeded its 10 minute deadline' },
    termination: { kind: 'timeout' },
    attempts: [{
      index: 1,
      attempt: 1,
      status: 'failed',
      stopReason: 'timeout',
      startedAt: 1_000,
      endedAt: 601_000,
      error: 'node exceeded its 10 minute deadline',
      model: { provider: 'deepseek', model: 'deepseek-v4.1-flash' },
    }],
  };
  captureAttemptRecovery(node);
  assert.equal(node.attempts[0].recovery.errorCode, 'run_timeout');
  assert.equal(node.attempts[0].recovery.stopReason, 'timeout');
  assert.match(node.attempts[0].recovery.error, /deadline/);

  node.status = 'planned';
  node.report = null;
  delete node.error;
  delete node.termination;
  node.currentAttempt = 2;
  node.attempts.push({ index: 2, attempt: 2, status: 'running', startedAt: 602_000 });
  const context = formatPreviousAttemptContext(node);
  assert.match(context, /# Previous attempts on this node/);
  assert.match(context, /Attempt 1/);
  assert.match(context, /stopReason=timeout/);
  assert.match(context, /errorCode=run_timeout/);
  assert.match(context, /deadline/);
  assert.match(context, /headCommit=checkpoint-1/);
  assert.match(context, /does NOT by itself prove the research hypothesis is false/i);
});

test('scheduler/recovery timeouts, optimize defaults, and deterministic scheduler fast-path work as intended', async (t) => {
  assert.equal(roleTimeoutMs({}, 'scheduler'), 180_000);
  assert.equal(roleTimeoutMs({}, 'recovery'), 360_000);
  const configured = { config: { advisor: { roleTimeouts: { scheduler: 300, recovery: 420 } } } };
  assert.equal(roleTimeoutMs(configured, 'scheduler'), 300_000);
  assert.equal(roleTimeoutMs(configured, 'recovery'), 420_000);
  assert.equal(roleTimeoutSource(configured, 'recovery'), 'config.advisor.roleTimeouts');
  const normalized = normalizeConfig({ advisor: { roleTimeouts: { scheduler: 300, recovery: 420 } } });
  assert.equal(normalized.advisor.roleTimeouts.scheduler, 300);
  assert.equal(normalized.advisor.roleTimeouts.recovery, 420);

  // Default normalized config populates advisor.timeoutSeconds=180; recovery must still keep its 360s floor.
  assert.equal(roleTimeoutMs({ config: normalizeConfig({}) }, 'recovery'), 360_000);
  assert.equal(roleTimeoutMs({ config: normalizeConfig({ advisor: { timeoutSeconds: 600 } }) }, 'recovery'), 600_000);
  assert.equal(roleTimeoutMs({ config: normalizeConfig({ advisor: { roleTimeouts: { recovery: 120 } } }) }, 'recovery'), 120_000);

  // Optimize mode defaults maxRecoveries to 12 (stop stays 6)
  assert.equal(autonomyOptions({ goal: 'opt', goalPolicy: 'optimize' }, {}).maxRecoveries, 12);
  assert.equal(autonomyOptions({ goal: 'stop', goalPolicy: 'stop' }, {}).maxRecoveries, 6);

  const { openStore } = await import('../host/store.js');
  const { createKernel } = await import('../host/kernel/instance.js');
  const { createOrchestrator } = await import('../host/orchestrator.js');
  const { memoryDomain, storeContext } = await import('../scripts/lib/memory-domain.mjs');
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  t.after(async () => { kernel.dispose(); await store.close(); });
  const projectId = 'p-scheduler-fastpath';
  await store.saveProject({
    id: projectId, name: projectId, brief: 'scheduler fast-path and timeout record',
    mode: 'auto', autoState: { status: 'running', startedAt: 1, strategy: 'standard' },
    repo: {}, revision: 0, counters: { eventSeq: 0, nextNodeSeq: 2, nodes: 1 },
    config: {
      maxRunningNodes: 2, maxNodes: 10, resourcePools: { gpu: 1 }, executionMode: 'local', expertsMode: 'hierarchy',
      migration: { phase: 2 },
      advisor: { maxProposalsPerPass: 3, maxProposalsPerReviewer: 3, acceptMode: 'auto', timeoutSeconds: 60, reviewers: [], roleTimeouts: { scheduler: 300 } },
    },
  });
  kernel.load(projectId);
  await kernel.executor.commit(projectId, {
    actor: { kind: 'human', id: 'test' },
    mutations: [{
      op: 'node.create',
      node: {
        id: 'n-0001', title: 'planned root', prompt: 'run this', status: 'planned',
        needs: { gpu: 1 },
        git: { baseCommit: 'b'.repeat(40) }, timestamps: { createdAt: 1 },
      },
    }],
  });
  let llmCalls = 0;
  const startedIds = [];
  const ctx = {
    agents: {
      get: () => ({ id: 'ctrl' }),
      create: async () => ({ agent: { id: 'ctrl' }, dispose: async () => {} }),
      resume: async () => ({ agent: { id: 'ctrl' }, dispose: async () => {} }),
    },
    agentPresets: { mount: async () => {} },
    subagents: {
      startActivation: async () => {
        llmCalls += 1;
        return {
          result: Promise.resolve({ stopReason: 'timeout' }),
          dispose: async () => {},
        };
      },
    },
    sessionQuery: { readSurface: async () => ({ events: [] }) },
    llm: null,
  };
  const orch = createOrchestrator({
    ctx, store, kernel, cluster: null,
    git: { commitWorktree: async () => ({ head: 'a'.repeat(40) }), tagCommit: async () => {} },
    runtime: {
      start: async (_pid, nid) => {
        startedIds.push(nid);
        return { startOutcome: { status: 'started', attempt: 1, sessionId: 's1' } };
      },
    },
  });
  t.after(() => orch.dispose());

  // 1. Auto trigger with 1 planned node -> deterministic fast-path, 0 LLM calls!
  const autoRes = await orch.step(projectId, 'auto');
  assert.equal(llmCalls, 0, 'trivial single-node auto scheduler must skip LLM call');
  assert.equal(autoRes.cycle.schedulerFastPath, true);
  assert.deepEqual(startedIds, ['n-0001']);

  // 2. Manual trigger still calls LLM scheduler and distinguishes child_timeout from role_timeout!
  await orch.step(projectId, 'manual');
  assert.equal(llmCalls, 1);
  const run = store.listRuns(projectId, 20).find((row) => row.role === 'scheduler');
  assert.ok(run, 'scheduler run must be recorded');
  assert.equal(run.timeoutMs, 300_000);
  assert.equal(run.timeoutSource, 'config.advisor.roleTimeouts');
  assert.equal(run.exitStopReason, 'timeout');
  assert.equal(run.abortSource, 'child_timeout');
  assert.equal(run.timedOut, true);
  assert.equal(run.errorCode, 'run_timeout');
});

test('optimize mode drains planned work before goalCheck and delegates goalCheck alternative to Lead without consuming recoveries', async (t) => {
  const { openStore } = await import('../host/store.js');
  const { createKernel } = await import('../host/kernel/instance.js');
  const { memoryDomain, storeContext } = await import('../scripts/lib/memory-domain.mjs');
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  t.after(async () => { kernel.dispose(); await store.close(); });
  const projectId = 'p-opt-order';
  await store.saveProject({
    id: projectId, name: projectId, brief: 'optimize kernel', mode: 'manual', revision: 1,
    repo: { path: '/tmp/repo', worktreeRoot: '/tmp/wt', baseCommit: '0'.repeat(40), baseBranch: 'main' },
    counters: { nodes: 2, nextNodeSeq: 3, eventSeq: 0 },
    config: normalizeConfig({ executionMode: 'local', resourcePools: { gpu: 2 }, maxNodes: 20, auto: { maxWallClockMs: 4 * 3600_000 } }),
  });
  await store.saveNode(projectId, {
    id: 'n-0001', projectId, rev: 1, status: 'completed', title: 'baseline', prompt: 'run baseline',
    git: { headCommit: '1'.repeat(40), baseCommit: '0'.repeat(40) },
    report: { success: true, summary: '1.2x', metrics: [{ name: 'speedup', value: '1.2', unit: 'x' }] },
    timestamps: { createdAt: 1, completedAt: 2 },
  });
  await store.saveNode(projectId, {
    id: 'n-0002', projectId, rev: 1, status: 'planned', title: 'queued next', prompt: 'run next',
    git: { baseCommit: '1'.repeat(40) },
    timestamps: { createdAt: 3 },
  });
  kernel.load(projectId);

  const order = [];
  const auto = createAutoController({
    store,
    kernel,
    cluster: null,
    dispatchOnce: async () => {
      order.push('drain');
      return { started: 1, skipped: [] };
    },
    orchestrator: {
      step: async () => ({ created: [], started: [], errors: [], cycle: { id: 'c1' } }),
      autonomousReview: async (_pid, ctx) => {
        order.push(`review:${ctx.reason}:${ctx.timeoutMs}`);
        return { action: 'alternative', sourceId: ctx.sourceId, title: 'try winograd', prompt: 'implement winograd kernel', reason: 'try winograd', runId: 'rev-1' };
      },
      createRecoveryNode: async () => { throw new Error('goalCheck alternative in optimize mode must delegate to Lead, not consume recoveries'); },
      cancelProjectRuns: async () => {},
    },
  });
  t.after(() => auto.dispose());

  await auto.start(projectId, { strategy: 'autonomous', autonomy: { goal: 'maximize speedup', goalPolicy: 'optimize' } });
  await auto.tick();
  assert.equal(order[0], 'drain', 'optimize mode must drain planned queue BEFORE running goalCheck');
  assert.ok(order.some((x) => x.startsWith('review:goalCheck:360000')), `expected 360000ms recovery timeout in ${JSON.stringify(order)}`);
  const st = auto.statusOf(projectId);
  assert.equal(st.autonomy.recoveries, 0, 'delegated goalCheck alternative must not burn recovery quota');
  assert.equal(st.autonomy.maxRecoveries, 12);
  assert.match(st.autonomy.lastDecision, /winograd/);
});

test('runRole captures live session events via session/disposed (0 readSurface calls), merges fallback to 1 readSurface call, decouples non-budget usage_timeout, and records recovery timeoutSource', async (t) => {
  const { openStore } = await import('../host/store.js');
  const { createKernel } = await import('../host/kernel/instance.js');
  const { createOrchestrator } = await import('../host/orchestrator.js');
  const { memoryDomain, storeContext } = await import('../scripts/lib/memory-domain.mjs');

  async function makeHarness(sub, { maxTokens = 0, readSurface, emitLiveSession = false } = {}) {
    const store = await openStore(storeContext(memoryDomain()));
    const kernel = createKernel({ store });
    sub.after(async () => { kernel.dispose(); await store.close(); });
    const projectId = 'p-live-usage';
    const generation = Date.now() - 1000;
    await store.saveProject({
      id: projectId, name: projectId, brief: 'optimize kernel',
      mode: 'auto',
      autoState: {
        status: 'running', strategy: 'autonomous', startedAt: generation,
        autonomy: { goal: 'speedup > 2x', goalPolicy: 'optimize', maxRecoveries: 12 },
      },
      repo: { path: '/tmp/repo', worktreeRoot: '/tmp/wt', baseCommit: '0'.repeat(40), baseBranch: 'main' },
      counters: { nodes: 1, nextNodeSeq: 2, eventSeq: 0 },
      config: normalizeConfig({
        executionMode: 'local', resourcePools: { gpu: 2 }, maxNodes: 10,
        auto: { maxTokens, maxCostUsd: 0, maxWallClockMs: 3600_000 },
      }),
    });
    await store.saveNode(projectId, {
      id: 'n-0001', projectId, rev: 1, status: 'completed', title: 'baseline', prompt: 'run baseline',
      git: { headCommit: '1'.repeat(40), baseCommit: '0'.repeat(40) },
      report: { success: true, summary: '2.5x verified', metrics: [{ name: 'speedup', value: '2.5', unit: 'x' }] },
      timestamps: { createdAt: 1, completedAt: 2 },
    });
    kernel.load(projectId);

    const listeners = new Map();
    let readSurfaceCalls = 0;
    const ctx = {
      on(eventName, fn) {
        if (!listeners.has(eventName)) listeners.set(eventName, new Set());
        listeners.get(eventName).add(fn);
        return () => listeners.get(eventName)?.delete(fn);
      },
      agents: {
        get: () => ({ id: 'ctrl' }),
        create: async () => ({ agent: { id: 'ctrl' }, dispose: async () => {} }),
        resume: async () => ({ agent: { id: 'ctrl' }, dispose: async () => {} }),
      },
      agentPresets: { mount: async () => {} },
      subagents: {
        startActivation: async (spec) => {
          const sid = spec.childId;
          if (emitLiveSession) {
            const fakeSession = {
              id: sid,
              snapshotEvents: () => [
                { type: 'user/message', data: {} },
                { type: 'assistant/message', data: { usage: { inputTokens: 1200, outputTokens: 350, totalTokens: 1550, cacheReadTokens: 800 } } },
                { type: 'turn/end', data: {} },
              ],
            };
            for (const fn of listeners.get('session/disposed') ?? []) fn(fakeSession);
          }
          return {
            result: Promise.resolve({
              stopReason: 'completed',
              structured: {
                action: 'achieved', sourceId: 'n-0001', scope: 'internal',
                title: '', prompt: '', reason: '2.5x exceeds 2x goal', evidence: 'metric:0',
              },
            }),
            dispose: async () => {},
          };
        },
      },
      sessionQuery: {
        readSurface: async (sid) => {
          readSurfaceCalls += 1;
          if (readSurface) return readSurface(sid);
          return {
            events: [
              { type: 'assistant/message', data: { usage: { inputTokens: 500, outputTokens: 125, totalTokens: 625 } } },
              { type: 'turn/end', data: {} },
            ],
          };
        },
      },
      llm: null,
    };
    const orch = createOrchestrator({ ctx, store, kernel, cluster: null, git: {}, runtime: {} });
    sub.after(() => orch.dispose());
    return {
      orch, store, projectId, generation,
      get readSurfaceCalls() { return readSurfaceCalls; },
    };
  }

  // 1) Live session capture via session/disposed: 0 readSurface calls (even if readSurface hangs forever!) + exact timeoutSource='role-default'
  await t.test('live session/disposed capture avoids readSurface completely and records recovery timeoutSource', async (sub) => {
    const h = await makeHarness(sub, {
      emitLiveSession: true,
      readSurface: () => new Promise(() => {}),
    });
    const decision = await h.orch.autonomousReview(h.projectId, {
      generation: h.generation, reason: 'goalCheck', sourceId: 'n-0001', attempt: 1, isCurrent: () => true,
    });
    assert.equal(decision.action, 'achieved');
    assert.equal(h.readSurfaceCalls, 0, 'live session capture must not hit readSurface at all');
    const run = h.store.listRuns(h.projectId, 10)[0];
    assert.equal(run.status, 'completed');
    assert.equal(run.usageSource, 'live_session');
    assert.equal(run.usage.inputTokens, 1200);
    assert.equal(run.usage.outputTokens, 350);
    assert.equal(run.usage.totalTokens, 1550);
    assert.equal(run.timeoutMs, 360_000);
    assert.equal(run.timeoutSource, 'role-default');
  });

  // 2) Cold fallback calls readSurface AT MOST ONCE (merged sessionUsage + sessionFailure)
  await t.test('cold fallback reads readSurface only once per role run', async (sub) => {
    const h = await makeHarness(sub, { emitLiveSession: false });
    const decision = await h.orch.autonomousReview(h.projectId, {
      generation: h.generation, reason: 'goalCheck', sourceId: 'n-0001', attempt: 1, isCurrent: () => true,
    });
    assert.equal(decision.action, 'achieved');
    assert.equal(h.readSurfaceCalls, 1, 'fallback must call readSurface once, not twice');
    const run = h.store.listRuns(h.projectId, 10)[0];
    assert.equal(run.usageSource, 'read_surface');
    assert.equal(run.usage.totalTokens, 625);
  });

  // 3) Without spend budget, readSurface timeout on a completed role does NOT fail or pause the run
  await t.test('non-spend-capped project survives readSurface timeout without discarding completed decision', async (sub) => {
    sub.mock.timers.enable({ apis: ['setTimeout'] });
    const h = await makeHarness(sub, {
      maxTokens: 0,
      emitLiveSession: false,
      readSurface: () => new Promise(() => {}),
    });
    const pending = h.orch.autonomousReview(h.projectId, {
      generation: h.generation, reason: 'goalCheck', sourceId: 'n-0001', attempt: 1, isCurrent: () => true,
    });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    sub.mock.timers.tick(25_000);
    const decision = await pending;
    assert.equal(decision.action, 'achieved', 'completed role verdict must survive non-budget usage timeout');
    const run = h.store.listRuns(h.projectId, 10)[0];
    assert.equal(run.status, 'completed');
    assert.equal(run.unsettledBilling, undefined);
    assert.equal(run.usageUnavailable, true);
    assert.equal(run.usageUnsettledReason, 'usage_timeout');
    assert.equal(run.usageSource, 'unavailable');
  });

  // 4) With spend budget (maxTokens > 0), readSurface timeout STILL fails closed with autonomous_review_unsettled
  await t.test('spend-capped project still fails closed on readSurface timeout', async (sub) => {
    sub.mock.timers.enable({ apis: ['setTimeout'] });
    const h = await makeHarness(sub, {
      maxTokens: 1000,
      emitLiveSession: false,
      readSurface: () => new Promise(() => {}),
    });
    const pending = h.orch.autonomousReview(h.projectId, {
      generation: h.generation, reason: 'goalCheck', sourceId: 'n-0001', attempt: 1, isCurrent: () => true,
    });
    const settled = assert.rejects(pending, { code: 'autonomous_review_unsettled' });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    sub.mock.timers.tick(25_000);
    await settled;
    const run = h.store.listRuns(h.projectId, 10)[0];
    assert.equal(run.status, 'failed');
    assert.equal(run.unsettledBilling, true);
    assert.equal(run.unsettledReason, 'usage_timeout');
  });
});

test('P0/P1 improvements: 260-step worker cap, lab-intake tool lockdown + verbatim auto-repair, watchdog backoff & paused conclusion, late convergence, and round-robin GPU selection', async (t) => {
  // 1) Worker step cap raised to 260 (soft 208, hard 260)
  const { DEFAULT_MAX_WORKER_STEPS, resolveWorkerStepLimits } = await import('../host/runtime/worker-guards.js');
  assert.equal(DEFAULT_MAX_WORKER_STEPS, 260);
  assert.deepEqual(resolveWorkerStepLimits({ config: {} }), { enabled: true, softSteps: 208, hardSteps: 260 });

  // 2) lab-intake tool lockdown via role-tool-policy (blocks bash & non-intake metainfer_lab actions using DSH call.arguments)
  const { applyControlRoleToolPolicy, CONTROL_ROLE_POLICIES } = await import('../host/experts/role-tool-policy.js');
  assert.equal(CONTROL_ROLE_POLICIES['lab-intake']?.kind, 'intake_only');
  let restrictedSpec = null;
  let guardFn = null;
  const fakeIntakeAgent = {
    session: { header: { agentPreset: 'lab-intake' } },
    ctx: {
      tools: {
        get: (name) => name === 'metainfer_lab',
        restrict: (spec) => { restrictedSpec = spec; },
        guard: (fn) => { guardFn = fn; },
      },
      on: () => () => {},
    },
  };
  assert.equal(applyControlRoleToolPolicy(fakeIntakeAgent), true);
  assert.deepEqual(restrictedSpec, { allow: ['metainfer_lab'] });
  assert.ok(typeof guardFn({ name: 'bash', arguments: { command: 'ls' } }) === 'string', 'bash must be blocked in lab-intake');
  assert.ok(typeof guardFn({ name: 'metainfer_lab', arguments: { action: 'create_project' } }) === 'string', 'non-intake action must be blocked');
  assert.ok(typeof guardFn({ name: 'metainfer_lab', arguments: '{"action":"delete_project"}' }) === 'string', 'JSON-stringified non-intake action must be blocked');
  assert.ok(typeof guardFn({ name: 'metainfer_lab', arguments: {} }) === 'string', 'missing action must be blocked');
  assert.equal(guardFn({ name: 'metainfer_lab', arguments: { action: 'intake_patch', intakeId: 'i1', values: {} } }), undefined);
  assert.equal(guardFn({ name: 'metainfer_lab', arguments: '{"action":"intake_ready","intakeId":"i1"}' }), undefined);

  // 3) createIntake verbatim auto-repair fixes over-copied Section 1..4 into exact Section 1 slice with 0 rejections
  const { createIntake } = await import('../host/lab/intake.js');
  const intake = createIntake({ createProject: async () => ({}), startNode: async () => ({}), chatTextOf: () => '', ctx: {} });
  const startedIntake = intake.startIntake({
    schema: {
      version: 1,
      fields: [
        { id: 'name', path: 'name', type: 'text', label: 'Project Name', required: true },
        { id: 'brief', path: 'brief', type: 'textarea', label: 'Project Brief', help: 'Copy the complete user task message verbatim without summarizing.', required: true },
        { id: 'initialPrompt', path: 'initialPrompt', type: 'textarea', label: 'Initial Prompt', help: 'Copy Section 1 (from "## 1." up to before "## 2.") verbatim from the user task message without summarizing.', required: true },
      ],
    },
  });
  const fullTaskMsg = [
    '# Task Title',
    '## 1. Goal and HIP Requirements',
    'Define ModelNew with custom HIP kernel.',
    '',
    '## 2. Hardware Rules',
    'Use only assigned GPU.',
  ].join('\n');
  // Multi-turn intake: greeting (turn 1) -> full task (turn 2) -> short confirmation (turn 3)
  // must resolve brief & initialPrompt to the actual task message, never clobbering with greeting/confirmation.
  const draftState = intake.readIntake(startedIntake.intakeId);
  draftState.messages.push({ role: 'user', text: '帮我新建一个项目', at: 1 });
  draftState.messages.push({ role: 'user', text: fullTaskMsg, at: 2 });
  draftState.messages.push({ role: 'user', text: '确认，请标记就绪', at: 3 });
  const patched = intake.patchIntake(startedIntake.intakeId, {
    name: 'kb_l3_p021',
    brief: 'summarized brief',
    initialPrompt: fullTaskMsg, // model accidentally copied Section 1 + Section 2!
  });
  assert.deepEqual(patched.rejected, [], 'verbatim auto-repair must not emit rejected entries');
  assert.equal(patched.values.brief, fullTaskMsg);
  assert.equal(patched.values.initialPrompt, '## 1. Goal and HIP Requirements\nDefine ModelNew with custom HIP kernel.');
  assert.deepEqual(patched.autoNormalized?.sort(), ['brief', 'initialPrompt']);

  // 4) Worker prompt rules include shared delivery protection, numerical generalization & steady-state verification
  const { WORKER_RULES } = await import('../host/prompts.js');
  assert.match(WORKER_RULES, /Shared delivery protection/);
  assert.match(WORKER_RULES, /Numerical-generalization & repeated-invocation steady-state gate/);
  assert.match(WORKER_RULES, /peaked.*scale_up.*scale_down.*negate/s);

  // 5) Lead & Branch prompts enforce anti-anchoring dual-track in early phase, anti-fragmentation,
  //    untuned-prototype distinction, and late-phase convergence window when <=25% wall left
  const optProj = {
    id: 'p-conv', mode: 'auto',
    autoState: { strategy: 'autonomous', autonomy: { goal: 'speedup', goalPolicy: 'optimize' } },
    config: { resourcePools: { gpu: 2 }, maxRunningNodes: 4, gpuMode: 'on_demand', advisor: { timeoutSeconds: 90 } },
  };
  const { branchPrompt } = await import('../host/experts/planning.js');
  const brText = branchPrompt(optProj, [], { branchId: 'n-0001' });
  assert.match(brText, /Prototype vs fundamental refutation/);

  const earlyLead = leadPromptParts(
    optProj,
    { branchCount: 1, activeBranchCount: 1, groupedTeams: 1, escalations: {} },
    [], [],
    { wallBudget: { remainingRatio: 0.75, remainingMinutes: 180 } },
  ).text;
  assert.match(earlyLead, /Multi-GPU anti-anchoring dual-track utilization/);
  assert.match(earlyLead, /REQUIRED in first 60% budget/);
  assert.match(earlyLead, /No premature algorithmic-family lock-out/);
  assert.doesNotMatch(earlyLead, /LATE-PHASE CONVERGENCE WINDOW/);

  const lateLead = leadPromptParts(
    optProj,
    { branchCount: 1, activeBranchCount: 1, groupedTeams: 1, escalations: {} },
    [], [],
    { wallBudget: { remainingRatio: 0.18, remainingMinutes: 43 } },
  ).text;
  assert.match(lateLead, /LATE-PHASE CONVERGENCE WINDOW/);
  assert.doesNotMatch(lateLead, /Multi-GPU anti-anchoring dual-track utilization/);

  // 6) autoJoinCompleted is disabled by default in autonomous optimize mode; when explicitly
  //    opted in (`scheduling.autoJoin: true`), still skips speculative joins in late window (<=20% left)
  const { openStore } = await import('../host/store.js');
  const { createKernel } = await import('../host/kernel/instance.js');
  const { memoryDomain, storeContext } = await import('../scripts/lib/memory-domain.mjs');
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  t.after(async () => { kernel.dispose(); await store.close(); });
  const now = Date.now();
  await store.saveProject({
    id: 'p-late-join', name: 'p-late-join', brief: 'opt', mode: 'auto', revision: 1,
    autoState: {
      status: 'running', strategy: 'autonomous',
      startedAt: now - 30 * 60_000, // early window (87.5% left)
      autonomy: { goal: 'opt', goalPolicy: 'optimize' },
    },
    repo: { path: '/tmp/repo', worktreeRoot: '/tmp/wt', baseCommit: '0'.repeat(40) },
    counters: { nodes: 3, nextNodeSeq: 4, eventSeq: 0 },
    config: normalizeConfig({ executionMode: 'local', auto: { maxWallClockMs: 240 * 60_000 } }),
  });
  for (const [id, commit] of [['n-0002', '2'.repeat(40)], ['n-0003', '3'.repeat(40)]]) {
    await store.saveNode('p-late-join', {
      id, projectId: 'p-late-join', rev: 1, parentId: 'n-0001', status: 'completed',
      title: id, prompt: 'run', git: { baseCommit: '0'.repeat(40), headCommit: commit },
      report: { success: true, summary: 'ok' }, timestamps: { createdAt: 1, completedAt: 2 },
    });
  }
  kernel.load('p-late-join');
  let mergeCreates = 0;
  const svc = createLabService({
    ctx: { agents: {}, agentPresets: {}, sessionQuery: {} },
    store, kernel, git: {},
    orchestrator: { createMergeNode: async () => { mergeCreates += 1; return { id: 'm-1' }; } },
  });
  const defaultOptJoinRes = await svc.autoJoinCompleted('p-late-join');
  assert.equal(defaultOptJoinRes.skipped, 'optimize_auto_join_disabled', 'mechanical autoJoin must be disabled by default in autonomous optimize mode');
  assert.equal(mergeCreates, 0);

  // Explicit opt-in (`scheduling.autoJoin: true`) in late window still enforces late_convergence_window
  const pLate = store.getProject('p-late-join');
  await store.saveProject({
    ...pLate,
    autoState: { ...pLate.autoState, startedAt: now - 210 * 60_000 },
    config: normalizeConfig({ executionMode: 'local', auto: { maxWallClockMs: 240 * 60_000 }, scheduling: { autoJoin: true } }),
  });
  const lateJoinRes = await svc.autoJoinCompleted('p-late-join');
  assert.equal(lateJoinRes.skipped, 'late_convergence_window');
  assert.equal(mergeCreates, 0);

  // Active-window wall budget must exclude paused/quota-backoff downtime (same as auto.js)
  const { windowWallBudgetOf } = await import('../host/experts/planning.js');
  const pausedThenResumed = {
    config: { auto: { maxWallClockMs: 240 * 60_000 } },
    autoState: {
      status: 'running',
      startedAt: now - 220 * 60_000, // 220m ago on wall clock, but 160m were paused!
      windowWallTracked: true,
      windowActiveWallMs: 50 * 60_000,
      segmentStartedAt: now - 10 * 60_000,
    },
  };
  const activeBudget = windowWallBudgetOf(pausedThenResumed, now);
  assert.equal(activeBudget.remainingMinutes, 180, 'paused downtime must not be counted against active wall budget');
  assert.equal(activeBudget.remainingRatio, 0.75);

  // 7) Watchdog adaptive healthy backoff (10m -> 20m -> 30m) + terminal paused conclusion (no zombie polling!)
  const { createWatchdogManager } = await import('../host/lab/watchdog.js');
  const wdProjectId = 'p-wd-opt';
  await store.saveProject({
    id: wdProjectId, name: 'WD Opt', brief: 'opt', mode: 'auto', revision: 1,
    repo: { path: '/tmp/repo', worktreeRoot: '/tmp/wt', baseCommit: '0'.repeat(40) },
    counters: { nodes: 1, nextNodeSeq: 2, eventSeq: 5 },
    config: normalizeConfig({ executionMode: 'local', resourcePools: { gpu: 2 }, auto: { maxWallClockMs: 240 * 60_000 } }),
  });
  await store.saveNode(wdProjectId, {
    id: 'n-run', projectId: wdProjectId, rev: 1, status: 'running', title: 'active', prompt: 'opt',
    git: { baseCommit: '0'.repeat(40) }, timestamps: { createdAt: now - 60_000, startedAt: now - 60_000 },
  });
  kernel.load(wdProjectId);
  let autoStateView = { status: 'running', strategy: 'autonomous', startedAt: now, pauseReason: null, lastPauseAt: null, autonomy: { goal: 'opt', goalPolicy: 'optimize', bestNodeId: null } };
  const wdMessages = [];
  let createdWdSid = null;
  const fakeAgent = {
    id: 'wd-sess-1', status: 'idle', inbox: { nextTurn: [], nextStep: [] },
    session: { id: 'wd-sess-1', seq: 0, eventAt: () => null },
    model: { select() {} },
    followup(msg) { wdMessages.push(msg); },
  };
  const wdCtx = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'max' }) },
    agentPresets: { async mount() {} },
    agents: {
      get: (id) => (id && id === createdWdSid ? fakeAgent : null),
      create: async ({ sessionId }) => {
        createdWdSid = sessionId;
        fakeAgent.id = sessionId;
        fakeAgent.session.id = sessionId;
        return { agent: fakeAgent };
      },
      resume: async ({ resumeSessionId }) => {
        createdWdSid = resumeSessionId;
        return { agent: fakeAgent };
      },
    },
  };
  const wdMgr = createWatchdogManager({
    ctx: wdCtx, store, kernel,
    auto: { statusOf: () => autoStateView, wallBudgetStatus: () => ({ configured: true, maxWallClockMs: 240 * 60_000, elapsedWallMs: 30 * 60_000, remainingWallMs: 210 * 60_000, remainingRatio: 0.875 }) },
    requireProject: (pid) => store.getProject(pid),
    commitProjectFields: async (pid, fields) => {
      const p = store.getProject(pid);
      await store.saveProject({ ...p, ...fields });
    },
    observerSnapshot: () => ({ stalled: [], starving: [] }),
    waitForEvents: async () => ({ events: [], next: 5, cursor: 5, timedOut: true }),
    tickIntervalMs: 0,
  });
  t.after(() => wdMgr.dispose());
  await wdMgr.startWatchdog(wdProjectId, { enabled: true, wrapUpMinutes: 5 });
  const tStart = Date.now();
  // First scheduled check at +10m01s fires and embeds inline snapshot with no-tool hint
  await wdMgr.tick(tStart + 10 * 60_000 + 1_000);
  assert.equal(wdMessages.length, 2);
  assert.match(wdMessages[1].content[0].text, /请勿调用 watchdog_wait/);
  // Simulate Watchdog's own assistant reply 3s later — must NOT reset backoff!
  fakeAgent.session.seq = 2;
  fakeAgent.session.eventAt = () => ({ type: 'assistant/message', time: tStart + 10 * 60_000 + 4_000 });
  // +20m (only 10m after 1st check): backed off to 20m interval, so MUST stay silent!
  await wdMgr.tick(tStart + 20 * 60_000 + 5_000);
  assert.equal(wdMessages.length, 2, 'healthy routine watchdog check must back off to 20m');
  // +30m05s (20m after 1st check): fires 2nd scheduled check!
  await wdMgr.tick(tStart + 30 * 60_000 + 5_000);
  assert.equal(wdMessages.length, 3);

  // Terminal pause (goalPlateau): notifies once. Must NOT stop while a node is still running
  // or when only Host's own wd-* wakeup message is recorded; once nodes finish and Watchdog
  // completes its turn without calling auto_resume, Host stops watchdog cleanly!
  const tPause = tStart + 35 * 60_000;
  autoStateView = { ...autoStateView, status: 'paused', pauseReason: 'goalPlateau', lastPauseAt: tPause };
  await wdMgr.tick(tPause);
  assert.equal(wdMessages.length, 4, 'paused state wakes watchdog once');
  assert.match(wdMessages[3].content[0].text, /切勿在暂停态直接休眠空转/);
  // Simulate Host's own wd-* user/message stamped 1s later — must NOT falsely count as concluded turn!
  fakeAgent.session.seq = 3;
  fakeAgent.session.eventAt = () => ({ type: 'user/message', time: tPause + 1_000, data: { message: { source: { rpcId: 'wd-test-1' } } } });
  await wdMgr.tick(tPause + 5_000);
  assert.equal(store.getProject(wdProjectId).watchdog.enabled, true, 'Host own wd-* prompt must not trigger paused_concluded');
  // Even after Watchdog replies, while n-run is still running, Watchdog stays enabled
  fakeAgent.session.seq = 4;
  fakeAgent.session.eventAt = () => ({ type: 'turn/end', time: tPause + 8_000 });
  await wdMgr.tick(tPause + 10_000);
  assert.equal(store.getProject(wdProjectId).watchdog.enabled, true, 'running node must prevent premature paused_concluded');
  // Once n-run completes, Host gives Watchdog one post-drain wakeup to inspect the finished result;
  // after Watchdog concludes THAT settled turn without auto_resume, Host stops Watchdog cleanly!
  await store.saveNode(wdProjectId, {
    ...store.getNode(wdProjectId, 'n-run'),
    status: 'completed',
    timestamps: { createdAt: now - 60_000, startedAt: now - 60_000, completedAt: tPause + 12_000 },
  });
  await wdMgr.tick(tPause + 15_000);
  assert.equal(wdMessages.length, 5, 'post-drain wakeup must let Watchdog inspect newly completed node');
  assert.equal(store.getProject(wdProjectId).watchdog.enabled, true, 'must not close before post-drain turn finishes');
  fakeAgent.session.seq = 5;
  fakeAgent.session.eventAt = () => ({ type: 'turn/end', time: tPause + 18_000, data: { reason: { kind: 'completed' } } });
  await wdMgr.tick(tPause + 20_000);
  assert.equal(store.getProject(wdProjectId).watchdog.enabled, false, 'terminal pause concluded without auto_resume must disable watchdog instead of zombie-polling');
  assert.equal(store.getProject(wdProjectId).watchdog.lastStopReason, 'paused_concluded');
  // Further ticks do not send any more watchdog prompts
  await wdMgr.tick(tPause + 20 * 60_000);
  assert.equal(wdMessages.length, 5);

  // 8) Round-robin local GPU selection balances sequential single-GPU jobs per project (isolated across projects)
  const { createGpuJobLeaseManager } = await import('../host/runtime/gpu-job-lease.js');
  const leaseMgr = createGpuJobLeaseManager({ store: { listNodes: () => [], listProjects: () => [] } });
  const twoGpuProj = { id: 'p-rr', config: { executionMode: 'local', resourcePools: { gpu: 2 }, devicePolicy: { allowedPhysicalDevices: [6, 7] } } };
  const otherProj = { id: 'p-other', config: { executionMode: 'local', resourcePools: { gpu: 2 }, devicePolicy: { allowedPhysicalDevices: [0, 1] } } };
  const dev1 = await leaseMgr.acquireLocal(twoGpuProj, 1, { projectId: 'p-rr', nodeId: 'n-1', jobId: 'j-1' }, 0);
  leaseMgr.releaseBusyDevices(dev1, 'j-1');
  // Interleaved job on another project must not skew p-rr's round-robin cursor
  const otherDev = await leaseMgr.acquireLocal(otherProj, 1, { projectId: 'p-other', nodeId: 'n-x', jobId: 'j-x' }, 0);
  leaseMgr.releaseBusyDevices(otherDev, 'j-x');
  const dev2 = await leaseMgr.acquireLocal(twoGpuProj, 1, { projectId: 'p-rr', nodeId: 'n-1', jobId: 'j-2' }, 0);
  leaseMgr.releaseBusyDevices(dev2, 'j-2');
  const dev3 = await leaseMgr.acquireLocal(twoGpuProj, 1, { projectId: 'p-rr', nodeId: 'n-1', jobId: 'j-3' }, 0);
  leaseMgr.releaseBusyDevices(dev3, 'j-3');
  assert.deepEqual(dev1, ['6']);
  assert.deepEqual(otherDev, ['0']);
  assert.deepEqual(dev2, ['7'], 'second sequential single-GPU job should round-robin to card 7 even with interleaved project');
  assert.deepEqual(dev3, ['6'], 'third sequential single-GPU job wraps back to card 6');
});

test('Arch-4 improvements: suppress routine conflict/low_confidence Chief escalations in optimize mode and trigger immediate planning on failed parallel sibling', async (t) => {
  // 1) Triggers: under autonomous goalPolicy=optimize, routine variant `conflict`, `low_confidence`,
  //    and `new_direction` are suppressed from waking L2 Chief, while real anomalies (`branch_death`,
  //    `budget_shift`, `ledger_conflict`) still fire; under goalPolicy=stop all triggers stay active.
  const { evaluateEscalationTriggers, OPTIMIZE_SUPPRESSED_ESCALATION_CODES } = await import('../host/experts/triggers.js');
  assert.deepEqual([...OPTIMIZE_SUPPRESSED_ESCALATION_CODES].sort(), ['conflict', 'low_confidence', 'new_direction']);
  const variantNodes = [
    { id: 'n-1', hypothesis: 'mmac_conv', variant: 'bk16', confidence: 0.45 },
    { id: 'n-2', hypothesis: 'mmac_conv', variant: 'bk32', confidence: 0.5 },
  ];
  const optTriggers = evaluateEscalationTriggers({
    nodes: variantNodes,
    knownHypotheses: ['direct_fma'],
    project: { autoState: { strategy: 'autonomous', autonomy: { goalPolicy: 'optimize' } } },
  });
  assert.deepEqual(optTriggers.map((x) => x.code), [], 'optimize mode must suppress routine conflict/low_confidence/new_direction noise');

  const stopTriggers = evaluateEscalationTriggers({
    nodes: variantNodes,
    knownHypotheses: ['direct_fma'],
    project: { autoState: { strategy: 'autonomous', autonomy: { goalPolicy: 'stop' } } },
  });
  const stopCodes = new Set(stopTriggers.map((x) => x.code));
  assert.equal(stopCodes.has('conflict'), true);
  assert.equal(stopCodes.has('low_confidence'), true);
  assert.equal(stopCodes.has('new_direction'), true);

  const emergencyOpt = evaluateEscalationTriggers({
    nodes: [{ id: 'n-dead', branchDead: true }],
    budget: { usedPct: 90 },
    ledger: [{ target: 'n-1', value: 'a' }, { target: 'n-1', value: 'b' }],
    project: { autoState: { strategy: 'autonomous', autonomy: { goalPolicy: 'optimize' } } },
  });
  const emCodes = new Set(emergencyOpt.map((x) => x.code));
  assert.equal(emCodes.has('branch_death'), true);
  assert.equal(emCodes.has('budget_shift'), true);
  assert.equal(emCodes.has('ledger_conflict'), true);

  // 2) Auto controller: when one parallel worker fails while a sibling is still running,
  //    autonomous mode immediately plans (instead of stranding GPU #2 idle until the sibling finishes).
  const { openStore } = await import('../host/store.js');
  const { createKernel } = await import('../host/kernel/instance.js');
  const { createAutoController } = await import('../host/auto.js');
  const { memoryDomain, storeContext } = await import('../scripts/lib/memory-domain.mjs');
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  t.after(async () => { kernel.dispose(); await store.close(); });

  const pid = 'p-failed-sibling';
  const now = Date.now();
  await store.saveProject({
    id: pid, name: pid, brief: 'opt', mode: 'manual', revision: 1,
    repo: { path: '/tmp/repo', worktreeRoot: '/tmp/wt', baseCommit: '0'.repeat(40) },
    counters: { nodes: 3, nextNodeSeq: 4, eventSeq: 0 },
    config: normalizeConfig({
      executionMode: 'local', gpuMode: 'on_demand',
      resourcePools: { gpu: 2 }, maxRunningNodes: 2, maxNodes: 10,
      auto: { maxWallClockMs: 240 * 60_000, maxCycles: 10 },
    }),
  });
  await store.saveNode(pid, {
    id: 'n-0001', projectId: pid, rev: 1, status: 'completed', title: 'root', prompt: 'root',
    git: { baseCommit: '0'.repeat(40), headCommit: '1'.repeat(40) },
    review: { reviewedHeadCommit: '1'.repeat(40) },
    report: { success: true, summary: 'baseline' }, timestamps: { createdAt: now - 120_000, completedAt: now - 60_000 },
  });
  await store.saveNode(pid, {
    id: 'n-0002', projectId: pid, rev: 1, parentId: 'n-0001', status: 'running', title: 'track A', prompt: 'track A',
    git: { baseCommit: '1'.repeat(40) }, timestamps: { createdAt: now - 50_000, startedAt: now - 50_000 },
  });
  await store.saveNode(pid, {
    id: 'n-0003', projectId: pid, rev: 1, parentId: 'n-0001', status: 'failed', title: 'track B crashed', prompt: 'track B',
    git: { baseCommit: '1'.repeat(40) }, error: { code: 'worker_step_limit', message: 'step limit' },
    timestamps: { createdAt: now - 50_000, startedAt: now - 50_000, completedAt: now - 5_000 },
  });
  kernel.load(pid);

  let stepCalls = 0;
  const auto = createAutoController({
    store, kernel, cluster: null,
    dispatchOnce: async () => ({ started: 0, startedNodeIds: [], skipped: [] }),
    orchestrator: {
      step: async () => {
        stepCalls += 1;
        // Simulate L0 marking n-0003 reviewed and L1 spawning replacement n-0004
        const p = store.getProject(pid);
        await store.saveProject({
          ...p,
          branchReviews: [{ branchId: 'n-0001', eventKey: 'n-0003:failed:none', nodeId: 'n-0003', at: Date.now() }],
        });
        return { created: ['n-0004'], started: [], errors: [], cycle: { id: 'c1', createdNodeIds: ['n-0004'] } };
      },
      autonomousReview: async () => ({ action: 'continue', sourceId: '', reason: 'ok', runId: 'r1' }),
      cancelProjectRuns: async () => {},
    },
    intervalMs: 60_000,
  });
  t.after(() => auto.dispose());
  await auto.start(pid, {
    strategy: 'autonomous',
    autonomy: { goal: 'maximize speedup', goalPolicy: 'optimize', maxRecoveries: 6 },
  });
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(stepCalls, 1, 'unreviewed failed sibling while another worker is running must trigger immediate L0+L1 planning to refill idle GPU');

  // 3) Free-form LLM reasonCodes (e.g. `baseline_verified`, `no_optimization_attempted_yet`)
  //    must be stripped by filterEscalationCodes & normalizeBranchOutput so they never create
  //    spurious pendingHighReview / L2 Chief / Watchdog wakeups.
  const { filterEscalationCodes, OPTIMIZE_ALLOWED_ESCALATION_CODES } = await import('../host/experts/triggers.js');
  assert.deepEqual(
    filterEscalationCodes(['baseline_verified', 'no_optimization_attempted_yet', 'new_direction', 'conflict', 'low_confidence'], { autonomousOptimize: true }),
    [],
  );
  assert.deepEqual(
    filterEscalationCodes(['baseline_verified', 'budget_shift', 'branch_death'], { autonomousOptimize: true, allowBranchDeath: false }),
    ['budget_shift'],
  );
  assert.deepEqual(
    filterEscalationCodes(['baseline_verified', 'low_confidence', 'budget_shift'], { autonomousOptimize: false }),
    ['low_confidence', 'budget_shift'],
  );
  assert.equal(OPTIMIZE_ALLOWED_ESCALATION_CODES.has('branch_death'), true);

  const normalizedInvented = normalizeBranchOutput({
    branchId: 'n-0001',
    health: 'healthy',
    verified: [],
    ruledOut: [],
    candidates: [],
    escalate: false,
    reasonCodes: ['baseline_verified', 'no_optimization_attempted_yet'],
    evidence: [],
  }, { branchId: 'n-0001', health: 'healthy', ruledOut: [], executionFailures: [] });
  assert.deepEqual(normalizedInvented.reasonCodes, []);
  assert.equal(normalizedInvented.escalate, false);

  const normalizedInventedEscalate = normalizeBranchOutput({
    branchId: 'n-0001',
    health: 'healthy',
    verified: [],
    ruledOut: [],
    candidates: [],
    escalate: true,
    reasonCodes: ['baseline_verified'],
    evidence: [],
  }, { branchId: 'n-0001', health: 'healthy', ruledOut: [], executionFailures: [] });
  assert.deepEqual(normalizedInventedEscalate.reasonCodes, []);
  assert.equal(normalizedInventedEscalate.escalate, false);

  // 4) Running nodes must still be allowed to run on-demand gpu_job_run while auto is
  //    paused (e.g. pauseReason: 'maxCycles'), while new-node dispatch remains blocked
  //    and real stop / revocation / budget / wall-clock exhaustion still rejects.
  const {
    isAutoGenerationCurrent,
    isAutoGenerationAliveForRunningNode,
    registerAutoBootId,
    revokeAutoGeneration,
    unregisterAutoBootId,
  } = await import('../host/dispatch/project-request.js');
  const bootId = 'boot-test-live-running-gpu';
  registerAutoBootId(bootId);
  t.after(() => unregisterAutoBootId(bootId));
  const gen = now - 60_000;
  const pausedMaxCyclesProj = {
    id: 'p-paused-mc',
    mode: 'auto',
    config: { auto: { maxCycles: 2, maxWallClockMs: 12 * 60_000 } },
    counters: { tokensUsed: 0, costUsd: 0 },
    autoState: {
      status: 'paused',
      pauseReason: 'maxCycles',
      strategy: 'autonomous',
      startedAt: gen,
      bootId,
      cycles: 2,
      windowWallTracked: true,
      windowActiveWallMs: 3 * 60_000,
      autonomy: { goalPolicy: 'optimize', goalReached: false },
    },
  };
  assert.equal(isAutoGenerationCurrent(pausedMaxCyclesProj, gen, now), false, 'new node dispatch must still stay blocked on maxCycles pause');
  assert.equal(isAutoGenerationAliveForRunningNode(pausedMaxCyclesProj, gen, now), true, 'already-running worker gpu_job_run must NOT fail with auto_stopped on maxCycles pause');

  // Wall-clock exhaustion MUST still reject running-node GPU jobs
  const wallExhaustedProj = {
    ...pausedMaxCyclesProj,
    autoState: { ...pausedMaxCyclesProj.autoState, windowActiveWallMs: 12 * 60_000 },
  };
  assert.equal(isAutoGenerationAliveForRunningNode(wallExhaustedProj, gen, now), false);

  // Explicit auto.stop / revocation MUST immediately reject running-node GPU jobs
  revokeAutoGeneration('p-paused-mc', gen);
  assert.equal(isAutoGenerationAliveForRunningNode(pausedMaxCyclesProj, gen, now), false);

  // 5) Two-tier late convergence (10%..25% exploit focus vs <=10% final wrap-up vs <2m deadline imminent)
  //    and autonomy dead-tail guard (<2m remaining must not spawn doomed recovery nodes).
  const optProj = {
    id: 'p-conv-2tier', mode: 'auto',
    autoState: { strategy: 'autonomous', autonomy: { goal: 'speedup', goalPolicy: 'optimize' } },
    config: { resourcePools: { gpu: 2 }, maxRunningNodes: 4, gpuMode: 'on_demand', advisor: { timeoutSeconds: 90 } },
  };
  const exploitLateLead = leadPromptParts(
    optProj,
    { branchCount: 1, activeBranchCount: 1, groupedTeams: 1, escalations: {} },
    [], [],
    { wallBudget: { maxWallClockMs: 240 * 60_000, remainingWallMs: 45 * 60_000, remainingRatio: 0.188, remainingMinutes: 45 } },
  ).text;
  assert.match(exploitLateLead, /LATE-PHASE CONVERGENCE WINDOW/);
  assert.match(exploitLateLead, /DO NOT freeze into delivery-only sign-off yet/);

  const finalWrapLead = leadPromptParts(
    optProj,
    { branchCount: 1, activeBranchCount: 1, groupedTeams: 1, escalations: {} },
    [], [],
    { wallBudget: { maxWallClockMs: 240 * 60_000, remainingWallMs: 12 * 60_000, remainingRatio: 0.05, remainingMinutes: 12 } },
  ).text;
  assert.match(finalWrapLead, /FINAL WRAP-UP/);

  const imminentLead = leadPromptParts(
    optProj,
    { branchCount: 1, activeBranchCount: 1, groupedTeams: 1, escalations: {} },
    [], [],
    { wallBudget: { maxWallClockMs: 25 * 60_000, remainingWallMs: 45_000, remainingRatio: 0.03, remainingMinutes: 1 } },
  ).text;
  assert.match(imminentLead, /DEADLINE IMMINENT/);

  const { createAutonomyDriver } = await import('../host/autonomy.js');
  let reviewCalls = 0;
  let pausedReason = null;
  const driver = createAutonomyDriver({
    store,
    orchestrator: {
      autonomousReview: async () => { reviewCalls += 1; return { action: 'alternative', sourceId: 'n-0001', title: 'x', prompt: 'run something long' }; },
      createRecoveryNode: async () => { throw new Error('must not create doomed node when <2m left'); },
    },
    saveEvent: async () => {},
    pause: async (_pid, code) => { pausedReason = code; },
    ensureBudget: async () => false,
    handleProviderBackoff: async () => false,
    wallBudgetOf: () => ({ configured: true, maxWallClockMs: 25 * 60_000, remainingWallMs: 9_000, remainingRatio: 0.006 }),
  });
  const pidDeadTail = 'p-dead-tail-guard';
  await store.saveProject({
    id: pidDeadTail, name: pidDeadTail, brief: 'opt', mode: 'auto', revision: 1,
    repo: { path: '/tmp/repo', worktreeRoot: '/tmp/wt', baseCommit: '0'.repeat(40) },
    counters: { nodes: 1, nextNodeSeq: 2, eventSeq: 0 },
    config: normalizeConfig({ executionMode: 'local', auto: { maxWallClockMs: 25 * 60_000, maxCycles: 20 } }),
    autoState: {
      status: 'running', strategy: 'autonomous', startedAt: now - 24 * 60_000,
      bootId, cycles: 2, windowWallTracked: true, windowActiveWallMs: 24 * 60_000,
      autonomy: { goal: 'opt', goalPolicy: 'optimize', maxRecoveries: 6, recoveries: 0, goalReached: true },
    },
  });
  await store.saveNode(pidDeadTail, {
    id: 'n-0001', projectId: pidDeadTail, rev: 1, status: 'completed', title: 'root', prompt: 'root',
    git: { baseCommit: '0'.repeat(40), headCommit: '1'.repeat(40) },
    report: { success: true, summary: 'ok' }, timestamps: { createdAt: now - 120_000, completedAt: now - 20_000 },
  });
  await store.saveNode(pidDeadTail, {
    id: 'n-0002', projectId: pidDeadTail, rev: 1, parentId: 'n-0001', status: 'completed', title: 'failed child', prompt: 'try',
    git: { baseCommit: '1'.repeat(40), headCommit: '2'.repeat(40) },
    report: { success: false, summary: 'did not beat baseline' }, timestamps: { createdAt: now - 19_000, completedAt: now - 5_000 },
  });
  const stDeadTail = {
    status: 'running', startedAt: now - 24 * 60_000,
    autonomy: { goal: 'opt', goalPolicy: 'optimize', maxRecoveries: 6, recoveries: 0, goalReached: true, retryAt: 0 },
  };
  const handled = await driver.intervene(pidDeadTail, stDeadTail, () => true, 'failed', 'sibling failed');
  assert.equal(handled, true);
  assert.equal(reviewCalls, 0, 'must not call autonomousReview or spawn doomed node when <2m wall clock remains');
  assert.equal(pausedReason, 'goalReached');
});

test('P1-05: effective wall-clock budget enforces min(windowRemaining, totalRemaining) across auto_resume generations', async (t) => {
  const { effectiveWallBudgetOf, registerAutoBootId, unregisterAutoBootId } = await import('../host/dispatch/project-request.js');
  const { windowWallBudgetOf } = await import('../host/experts/planning.js');
  const { createAutoController } = await import('../host/auto.js');
  const { createAutonomyDriver } = await import('../host/autonomy.js');
  const { openStore } = await import('../host/store.js');
  const { createKernel } = await import('../host/kernel/instance.js');
  const { memoryDomain, storeContext } = await import('../scripts/lib/memory-domain.mjs');

  const now = Date.now();
  const FOUR_H = 4 * 60 * 60_000; // 14,400,000 ms
  const baseCfg = normalizeConfig({
    executionMode: 'local',
    gpuMode: 'on_demand',
    resourcePools: { gpu: 2 },
    maxRunningNodes: 4,
    auto: {
      maxWallClockMs: FOUR_H,
      maxTotalWallClockMs: FOUR_H,
      maxCycles: 20,
    },
    scheduling: { autoJoin: true },
  });

  // Exact GPT-6.3 Astra ultra audit reproduction:
  // 4h total budget has 90s remaining; after auto_resume the new window has run 60s
  // (cumulative activeWallMs carried forward = 14,250s, windowActiveWallMs = 0, segmentStartedAt = now - 60s).
  const preResumeProj = {
    id: 'p-p105-pre',
    mode: 'auto',
    config: baseCfg,
    autoState: {
      status: 'running',
      strategy: 'autonomous',
      startedAt: now - 14_310_000,
      windowWallTracked: true,
      activeWallMs: 0,
      windowActiveWallMs: 0,
      segmentStartedAt: now - 14_310_000,
      autonomy: { goal: 'speedup', goalPolicy: 'optimize' },
    },
  };
  const postResumeProj = {
    id: 'p-p105-post',
    mode: 'auto',
    config: baseCfg,
    autoState: {
      status: 'running',
      strategy: 'autonomous',
      startedAt: now - 60_000,
      windowWallTracked: true,
      activeWallMs: 14_250_000,
      windowActiveWallMs: 0,
      segmentStartedAt: now - 60_000,
      autonomy: { goal: 'speedup', goalPolicy: 'optimize' },
    },
  };

  // 1) Pre-resume and post-resume BOTH compute 90s remaining (NEVER 14,340s!).
  const preBudget = windowWallBudgetOf(preResumeProj, now);
  const postBudget = windowWallBudgetOf(postResumeProj, now);
  assert.equal(preBudget.remainingWallMs, 90_000);
  assert.equal(postBudget.remainingWallMs, 90_000, 'post-resume must deduct cumulative activeWallMs against maxTotalWallClockMs');
  assert.equal(postBudget.limitingBudget, 'total');
  assert.equal(postBudget.windowRemainingWallMs, 14_340_000);
  assert.equal(postBudget.totalRemainingWallMs, 90_000);

  // 2) Lead prompt after auto_resume triggers DEADLINE IMMINENT and suppresses dual-track exploration!
  const postLeadText = leadPromptParts(
    postResumeProj,
    { branchCount: 1, activeBranchCount: 1, groupedTeams: 1, escalations: {} },
    [], [],
    { wallBudget: postBudget },
  ).text;
  assert.match(postLeadText, /DEADLINE IMMINENT/);
  assert.doesNotMatch(postLeadText, /Multi-GPU anti-anchoring dual-track utilization/);
  assert.doesNotMatch(postLeadText, /REQUIRED in first 60% budget/);

  // 3) Split convergence tiers (10%..25% exploit focus vs <=10% final wrap-up) also respect cumulative total budget after auto_resume!
  const postExploitProj = {
    ...postResumeProj,
    autoState: {
      ...postResumeProj.autoState,
      activeWallMs: 11_400_000, // 190m prior + 5m new window = 195m used -> 45m left (18.75%)
      segmentStartedAt: now - 5 * 60_000,
      startedAt: now - 5 * 60_000,
    },
  };
  const postExploitBudget = windowWallBudgetOf(postExploitProj, now);
  assert.equal(postExploitBudget.limitingBudget, 'total');
  assert.equal(postExploitBudget.remainingMinutes, 45);
  const exploitLead = leadPromptParts(
    postExploitProj,
    { branchCount: 1, activeBranchCount: 1, groupedTeams: 1, escalations: {} },
    [], [],
    { wallBudget: postExploitBudget },
  ).text;
  assert.match(exploitLead, /LATE-PHASE CONVERGENCE WINDOW/);
  assert.match(exploitLead, /DO NOT freeze into delivery-only sign-off yet/);
  assert.doesNotMatch(exploitLead, /Multi-GPU anti-anchoring dual-track utilization/);

  const postFinalWrapProj = {
    ...postResumeProj,
    autoState: {
      ...postResumeProj.autoState,
      activeWallMs: 13_200_000, // 220m prior + 5m new window = 225m used -> 15m left (6.25%)
      segmentStartedAt: now - 5 * 60_000,
      startedAt: now - 5 * 60_000,
    },
  };
  const postFinalBudget = windowWallBudgetOf(postFinalWrapProj, now);
  assert.equal(postFinalBudget.limitingBudget, 'total');
  assert.equal(postFinalBudget.remainingMinutes, 15);
  const finalWrapLead = leadPromptParts(
    postFinalWrapProj,
    { branchCount: 1, activeBranchCount: 1, groupedTeams: 1, escalations: {} },
    [], [],
    { wallBudget: postFinalBudget },
  ).text;
  assert.match(finalWrapLead, /FINAL WRAP-UP/);

  // 4) Only maxTotalWallClockMs configured (either maxWallClockMs omitted/0 or default 72h) still works!
  const totalOnlyProj = {
    ...postResumeProj,
    config: { ...postResumeProj.config, auto: { maxWallClockMs: 0, maxTotalWallClockMs: FOUR_H } },
  };
  assert.equal(effectiveWallBudgetOf(totalOnlyProj, totalOnlyProj.autoState, now).remainingWallMs, 90_000);
  assert.equal(windowWallBudgetOf(totalOnlyProj, now).remainingWallMs, 90_000);
  const default72hWith4hTotalProj = {
    ...postResumeProj,
    config: normalizeConfig({ executionMode: 'local', auto: { maxTotalWallClockMs: FOUR_H } }),
  };
  assert.equal(windowWallBudgetOf(default72hWith4hTotalProj, now).limitingBudget, 'total');
  assert.equal(windowWallBudgetOf(default72hWith4hTotalProj, now).remainingWallMs, 90_000);

  // 5) Real cross-generation auto_resume end-to-end: auto.wallBudgetStatus, autonomy <2m dead-tail guard,
  //    autoJoinCompleted late_convergence_window, and Watchdog wallBudget view ALL observe 90s remaining!
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  t.after(async () => { kernel.dispose(); await store.close(); });
  const bootId = 'boot-p105-e2e';
  registerAutoBootId(bootId);
  t.after(() => unregisterAutoBootId(bootId));

  const pid = 'p-p105-e2e';
  await store.saveProject({
    id: pid,
    name: pid,
    brief: 'optimize',
    mode: 'auto',
    revision: 1,
    repo: { path: '/tmp/repo', worktreeRoot: '/tmp/wt', baseCommit: '0'.repeat(40) },
    counters: { nodes: 3, nextNodeSeq: 4, eventSeq: 0 },
    config: baseCfg,
    // Persisted paused Gen 1 state after spending 14,250s out of 14,400s total wall clock.
    autoState: {
      status: 'paused',
      pauseReason: 'maxCycles',
      strategy: 'autonomous',
      startedAt: now - 14_300_000,
      firstStartedAt: now - 14_300_000,
      activeWallMs: 14_250_000,
      windowActiveWallMs: 14_250_000,
      windowWallTracked: true,
      segmentStartedAt: null,
      cycles: 20,
      cyclesTotal: 20,
      autonomy: { goal: 'optimize', goalPolicy: 'optimize', maxRecoveries: 6, recoveries: 0, extraPhases: 0, phase: 1, resumeOnRestart: true, goalReached: false },
    },
  });
  await store.saveNode(pid, {
    id: 'n-0001', projectId: pid, rev: 1, status: 'completed', title: 'root', prompt: 'root',
    git: { baseCommit: '0'.repeat(40), headCommit: '1'.repeat(40) },
    report: { success: true, summary: 'ok' }, timestamps: { createdAt: now - 200_000, completedAt: now - 100_000 },
  });
  await store.saveNode(pid, {
    id: 'n-0002', projectId: pid, rev: 1, parentId: 'n-0001', status: 'completed', title: 'branch A', prompt: 'a',
    git: { baseCommit: '1'.repeat(40), headCommit: '2'.repeat(40) },
    report: { success: true, summary: 'ok' }, timestamps: { createdAt: now - 90_000, completedAt: now - 50_000 },
  });
  await store.saveNode(pid, {
    id: 'n-0003', projectId: pid, rev: 1, parentId: 'n-0001', status: 'completed', title: 'branch B failed', prompt: 'b',
    git: { baseCommit: '1'.repeat(40), headCommit: '3'.repeat(40) },
    report: { success: false, summary: 'regressed' }, timestamps: { createdAt: now - 80_000, completedAt: now - 40_000 },
  });
  kernel.load(pid);

  let reviewCalls = 0;
  let recoveryNodeCreates = 0;
  const auto = createAutoController({
    store,
    kernel,
    dispatchOnce: async () => ({ started: 0, startedNodeIds: [], skipped: [] }),
    orchestrator: {
      step: async () => ({ created: [], started: [], errors: [], cycle: { id: 'c1' } }),
      autonomousReview: async () => { reviewCalls += 1; return { action: 'alternative', sourceId: 'n-0003', title: 'bad', prompt: 'bad' }; },
      createRecoveryNode: async () => { recoveryNodeCreates += 1; throw new Error('must not create recovery node with <2m total left'); },
      cancelProjectRuns: async () => {},
    },
    intervalMs: 60_000,
  });
  t.after(() => auto.dispose());

  // Execute REAL auto.resume() -> resets windowActiveWallMs to 0 while retaining activeWallMs = 14,250,000!
  await auto.resume(pid);
  const resumedProj = store.getProject(pid);
  assert.equal(resumedProj.autoState.strategy, 'autonomous', 'resumed run must remain in autonomous strategy');
  assert.equal(resumedProj.autoState.activeWallMs, 14_250_000, 'auto_resume must carry forward cumulative activeWallMs');
  assert.equal(resumedProj.autoState.windowActiveWallMs, 0, 'auto_resume resets per-window counter');
  const resumedStart = resumedProj.autoState.startedAt;
  const tPlus60s = resumedStart + 60_000;

  // auto.wallBudgetStatus at +60s into Gen 2 must report 90s remaining (NOT 14,340s)!
  const liveAutoBudget = auto.wallBudgetStatus(pid, tPlus60s);
  assert.equal(liveAutoBudget.configured, true);
  assert.equal(liveAutoBudget.limitingBudget, 'total');
  assert.equal(liveAutoBudget.remainingWallMs, 90_000);
  assert.equal(liveAutoBudget.windowRemainingWallMs, 14_340_000);
  assert.equal(liveAutoBudget.totalRemainingWallMs, 90_000);

  // Also verify Watchdog buildWallBudgetView sees 90s remaining & inWrapUpWindow=true after auto_resume!
  const { createWatchdogManager } = await import('../host/lab/watchdog.js');
  const wdCheckMgr = createWatchdogManager({
    ctx: { agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' }) } },
    store,
    kernel,
    auto,
    requireProject: (p) => store.getProject(p),
    commitProjectFields: async () => {},
    observerSnapshot: () => ({}),
    waitForEvents: async () => ({ events: [], next: 0, cursor: 0, timedOut: true }),
    tickIntervalMs: 0,
  });
  t.after(() => wdCheckMgr.dispose());
  // Temporarily shift auto state's activeWallMs by +60s to simulate 60s elapsed at Date.now() for watchdog.getWatchdog()
  const wdViewNow = wdCheckMgr.getWatchdog(pid);
  assert.equal(wdViewNow.wallBudget.configured, true);
  assert.equal(wdViewNow.wallBudget.limitingBudget, 'total');
  assert.equal(wdViewNow.wallBudget.inWrapUpWindow, true, 'Watchdog wrap-up window must trigger from cumulative total remaining after auto_resume');
  assert.ok(wdViewNow.wallBudget.remainingWallMs <= 150_000, 'Watchdog must see <=150s cumulative total remaining, never 14,400s');

  // Stop background auto controller timer before invoking standalone autonomy driver with simulated tPlus60s clock.
  auto.dispose();

  // windowWallBudgetOf on persisted post-resume project at +60s also reports 90s remaining!
  const persistedBudget = windowWallBudgetOf(resumedProj, tPlus60s);
  assert.equal(persistedBudget.remainingWallMs, 90_000);
  assert.equal(persistedBudget.limitingBudget, 'total');

  // autonomy.intervene using effective wallBudget blocks recovery node creation and pauses with maxTotalWallClock!
  let pausedCode = null;
  let driverReviewCalls = 0;
  const p105Driver = createAutonomyDriver({
    store,
    orchestrator: {
      autonomousReview: async () => { driverReviewCalls += 1; return { action: 'alternative', sourceId: 'n-0003', title: 'x', prompt: 'x' }; },
      createRecoveryNode: async () => { recoveryNodeCreates += 1; throw new Error('must not spawn doomed node'); },
    },
    saveEvent: async () => {},
    pause: async (_pid, code) => { pausedCode = code; },
    ensureBudget: async () => false,
    handleProviderBackoff: async () => false,
    wallBudgetOf: (proj, st) => effectiveWallBudgetOf(proj, st, tPlus60s, { requireStarted: false }) ?? { configured: false },
  });
  // Bind persisted autoState bootId so isAutonomousRunCurrent passes cleanly.
  await store.saveProject({
    ...resumedProj,
    autoState: { ...resumedProj.autoState, bootId },
  });
  const stGen2 = {
    ...store.getProject(pid).autoState,
    autonomy: { goal: 'optimize', goalPolicy: 'optimize', maxRecoveries: 6, recoveries: 0, goalReached: false, retryAt: 0 },
  };
  const handledPostResume = await p105Driver.intervene(pid, stGen2, () => true, 'failed', 'branch B failed');
  assert.equal(handledPostResume, true);
  assert.equal(driverReviewCalls, 0, '<2m dead-tail guard must block autonomousReview after auto_resume when cumulative total <= 90s');
  assert.equal(recoveryNodeCreates, 0);
  assert.equal(pausedCode, 'maxTotalWallClock');

  // autoJoinCompleted with autoJoin=true also respects cumulative total budget after auto_resume!
  await store.saveNode(pid, {
    id: 'n-0004', projectId: pid, rev: 1, parentId: 'n-0001', status: 'completed', title: 'branch C', prompt: 'c',
    git: { baseCommit: '1'.repeat(40), headCommit: '4'.repeat(40) },
    report: { success: true, summary: 'ok' }, timestamps: { createdAt: now - 70_000, completedAt: now - 30_000 },
  });
  let mergeCreates = 0;
  const svc = createLabService({
    ctx: { agents: {}, agentPresets: {}, sessionQuery: {} },
    store, kernel, git: {},
    orchestrator: { createMergeNode: async () => { mergeCreates += 1; return { id: 'm-1' }; } },
  });
  // Wait — advance persisted segmentStartedAt by -60s relative to Date.now() so default now=Date.now() sees 90s left!
  const pCur = store.getProject(pid);
  await store.saveProject({
    ...pCur,
    autoState: { ...pCur.autoState, segmentStartedAt: Date.now() - 60_000 },
  });
  const joinRes = await svc.autoJoinCompleted(pid);
  assert.equal(joinRes.skipped, 'late_convergence_window', 'autoJoin must honor cumulative total budget after auto_resume');
  assert.equal(mergeCreates, 0);
});

test('P2-2 & P2-3: short per-window cap never shadows total <2m dead-tail protection, and wrapUp/deadlineImminent suppress dual-track & parallel explore', async (t) => {
  const { createAutonomyDriver } = await import('../host/autonomy.js');
  const { openStore } = await import('../host/store.js');
  const { createKernel } = await import('../host/kernel/instance.js');
  const { memoryDomain, storeContext } = await import('../scripts/lib/memory-domain.mjs');
  const { registerAutoBootId, unregisterAutoBootId } = await import('../host/dispatch/project-request.js');

  const now = Date.now();
  const optTwoGpuProj = {
    id: 'p-p22-p23',
    mode: 'auto',
    autoState: { strategy: 'autonomous', autonomy: { goal: 'speedup', goalPolicy: 'optimize' } },
    config: { resourcePools: { gpu: 2 }, maxRunningNodes: 4, gpuMode: 'on_demand', advisor: { timeoutSeconds: 90 } },
  };

  // P2-2: Window cap is 5m (< 10m floor, 60s left) while cumulative total cap is 4h (>= 10m floor, 90s left).
  //       effectiveWallBudgetOf picks the shorter 60s window as `limitingBudget: 'window'`, so `maxWallClockMs = 5m`!
  //       Independent window/total evaluation MUST STILL trigger DEADLINE IMMINENT and block new recovery nodes!
  const shadowedBudget = {
    configured: true,
    limitingBudget: 'window',
    maxWallClockMs: 5 * 60_000,
    remainingWallMs: 60_000,
    remainingRatio: 0.20,
    remainingMinutes: 1,
    windowMaxWallClockMs: 5 * 60_000,
    windowRemainingWallMs: 60_000,
    windowRemainingRatio: 0.20,
    totalMaxWallClockMs: 4 * 60 * 60_000,
    totalRemainingWallMs: 90_000,
    totalRemainingRatio: 90_000 / (4 * 60 * 60_000),
  };
  const shadowedLead = leadPromptParts(
    optTwoGpuProj,
    { branchCount: 1, activeBranchCount: 1, groupedTeams: 1, escalations: {} },
    [], [],
    { wallBudget: shadowedBudget },
  ).text;
  assert.match(shadowedLead, /DEADLINE IMMINENT/, '4h total budget with 90s remaining must trigger DEADLINE IMMINENT even when a 5m window is shorter');
  assert.doesNotMatch(shadowedLead, /Multi-GPU anti-anchoring dual-track utilization/);
  assert.doesNotMatch(shadowedLead, /Parallel exploration in on_demand GPU mode/);

  // Autonomy driver must also refuse to open a doomed recovery node and pause with `maxTotalWallClock`!
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  t.after(async () => { kernel.dispose(); await store.close(); });
  const bootId = 'boot-p22-shadow';
  registerAutoBootId(bootId);
  t.after(() => unregisterAutoBootId(bootId));

  await store.saveProject({
    id: optTwoGpuProj.id,
    name: optTwoGpuProj.id,
    brief: 'opt',
    mode: 'auto',
    revision: 1,
    repo: { path: '/tmp/repo', worktreeRoot: '/tmp/wt', baseCommit: '0'.repeat(40) },
    counters: { nodes: 2, nextNodeSeq: 3, eventSeq: 0 },
    config: normalizeConfig({ executionMode: 'local', auto: { maxWallClockMs: 5 * 60_000, maxTotalWallClockMs: 4 * 60 * 60_000, maxCycles: 20 } }),
    autoState: {
      status: 'running',
      strategy: 'autonomous',
      startedAt: now - 4 * 60_000,
      bootId,
      cycles: 2,
      autonomy: { goal: 'opt', goalPolicy: 'optimize', maxRecoveries: 6, recoveries: 0, goalReached: false },
    },
  });
  await store.saveNode(optTwoGpuProj.id, {
    id: 'n-0001', projectId: optTwoGpuProj.id, rev: 1, status: 'completed', title: 'root', prompt: 'root',
    git: { baseCommit: '0'.repeat(40), headCommit: '1'.repeat(40) },
    report: { success: true, summary: 'ok' }, timestamps: { createdAt: now - 120_000, completedAt: now - 20_000 },
  });
  await store.saveNode(optTwoGpuProj.id, {
    id: 'n-0002', projectId: optTwoGpuProj.id, rev: 1, parentId: 'n-0001', status: 'completed', title: 'child failed', prompt: 'try',
    git: { baseCommit: '1'.repeat(40), headCommit: '2'.repeat(40) },
    report: { success: false, summary: 'regressed' }, timestamps: { createdAt: now - 19_000, completedAt: now - 5_000 },
  });
  let reviewCalls = 0;
  let pausedCode = null;
  const driver = createAutonomyDriver({
    store,
    orchestrator: {
      autonomousReview: async () => { reviewCalls += 1; return { action: 'alternative', sourceId: 'n-0002', title: 'x', prompt: 'x' }; },
      createRecoveryNode: async () => { throw new Error('must not create recovery node when total budget < 2m'); },
    },
    saveEvent: async () => {},
    pause: async (_pid, code) => { pausedCode = code; },
    ensureBudget: async () => false,
    handleProviderBackoff: async () => false,
    wallBudgetOf: () => shadowedBudget,
  });
  const st = {
    ...store.getProject(optTwoGpuProj.id).autoState,
    autonomy: { goal: 'opt', goalPolicy: 'optimize', maxRecoveries: 6, recoveries: 0, goalReached: false, retryAt: 0 },
  };
  const handled = await driver.intervene(optTwoGpuProj.id, st, () => true, 'failed', 'child failed');
  assert.equal(handled, true);
  assert.equal(reviewCalls, 0, 'short 5m window must NOT shadow 4h total budget <2m dead-tail guard');
  assert.equal(pausedCode, 'maxTotalWallClock');

  // P2-3: watchdogGuidance.wrapUp=true while remainingRatio=0.75 (>25%) MUST emit FINAL WRAP-UP
  //       and suppress BOTH Multi-GPU dual-track AND on_demand parallel exploration instructions!
  const wrapUpEarlyProj = {
    ...optTwoGpuProj,
    autoState: {
      strategy: 'autonomous',
      autonomy: {
        goal: 'speedup',
        goalPolicy: 'optimize',
        watchdogGuidance: { wrapUp: true, text: 'Stop exploring and wrap up incumbentBest now.', updatedAt: now },
      },
    },
  };
  const wrapUpEarlyLead = leadPromptParts(
    wrapUpEarlyProj,
    { branchCount: 1, activeBranchCount: 1, groupedTeams: 1, escalations: {} },
    [], [],
    {
      wallBudget: {
        configured: true,
        maxWallClockMs: 240 * 60_000,
        remainingWallMs: 180 * 60_000,
        remainingRatio: 0.75,
        remainingMinutes: 180,
      },
    },
  ).text;
  assert.match(wrapUpEarlyLead, /FINAL WRAP-UP/);
  assert.doesNotMatch(wrapUpEarlyLead, /Multi-GPU anti-anchoring dual-track utilization/, 'finalWrapUp must suppress mandatory dual-track exploration');
  assert.doesNotMatch(wrapUpEarlyLead, /Parallel exploration in on_demand GPU mode/, 'finalWrapUp must suppress on_demand parallel exploration');
});

test('Audit P1-08, P2-06, P2-07: shared final wrap-up policy in autonomy, consistent window vs total budget display in Lead prompt, and in-lock <2m budget guard in recoveryNodeCreator', async (t) => {
  const { createAutonomyDriver } = await import('../host/autonomy.js');
  const { openStore } = await import('../host/store.js');
  const { createKernel } = await import('../host/kernel/instance.js');
  const { memoryDomain, storeContext } = await import('../scripts/lib/memory-domain.mjs');
  const { registerAutoBootId, unregisterAutoBootId, effectiveWallBudgetOf } = await import('../host/dispatch/project-request.js');

  const now = Date.now();

  // --- P2-06: Lead prompt displays effective % AND both window & total when they diverge ---
  const divProj = {
    id: 'p-p206',
    mode: 'auto',
    autoState: { strategy: 'autonomous', autonomy: { goal: 'speedup', goalPolicy: 'optimize' } },
    config: { resourcePools: { gpu: 2 }, maxRunningNodes: 4, gpuMode: 'on_demand' },
  };
  const lateConvDiverged = {
    configured: true,
    limitingBudget: 'total',
    maxWallClockMs: 240 * 60_000,
    remainingWallMs: 48 * 60_000,
    remainingRatio: 0.20,
    remainingMinutes: 48,
    windowMaxWallClockMs: 60 * 60_000,
    windowRemainingWallMs: 58 * 60_000,
    windowRemainingRatio: 58 / 60,
    totalMaxWallClockMs: 240 * 60_000,
    totalRemainingWallMs: 48 * 60_000,
    totalRemainingRatio: 0.20,
  };
  const lateText = leadPromptParts(
    divProj,
    { branchCount: 1, activeBranchCount: 1, groupedTeams: 1, escalations: {} },
    [], [],
    { wallBudget: lateConvDiverged },
  ).text;
  assert.match(lateText, /LATE-PHASE CONVERGENCE WINDOW \(effective 48 min \/ 20% \(window 58 min \/ 97%, total 48 min \/ 20%\) wall budget left\)/);

  const finalDiverged = {
    ...lateConvDiverged,
    remainingWallMs: 19 * 60_000,
    remainingRatio: 19 / 240,
    remainingMinutes: 19,
    totalRemainingWallMs: 19 * 60_000,
    totalRemainingRatio: 19 / 240,
  };
  const finalText = leadPromptParts(
    divProj,
    { branchCount: 1, activeBranchCount: 1, groupedTeams: 1, escalations: {} },
    [], [],
    { wallBudget: finalDiverged },
  ).text;
  assert.match(finalText, /FINAL WRAP-UP \(effective 19 min \/ 8% \(window 58 min \/ 97%, total 19 min \/ 8%\)\)/);

  // --- P1-08: Autonomy shares finalWrapUp policy: blocks optimize nudges & `alternative` branches while allowing focused `verify` ---
  const store = await openStore(storeContext(memoryDomain()));
  const kernel = createKernel({ store });
  t.after(async () => { kernel.dispose(); await store.close(); });
  const bootId = 'boot-p108-p207';
  registerAutoBootId(bootId);
  t.after(() => unregisterAutoBootId(bootId));

  const pid = 'p-p108';
  await store.saveProject({
    id: pid,
    name: pid,
    brief: 'opt',
    mode: 'auto',
    revision: 1,
    repo: { path: '/tmp/repo', worktreeRoot: '/tmp/wt', baseCommit: '0'.repeat(40) },
    counters: { nodes: 2, nextNodeSeq: 3, eventSeq: 0 },
    config: normalizeConfig({ executionMode: 'local', auto: { maxWallClockMs: 4 * 60 * 60_000, maxTotalWallClockMs: 4 * 60 * 60_000, maxCycles: 20 } }),
    autoState: {
      status: 'running',
      strategy: 'autonomous',
      startedAt: now - 30 * 60_000,
      bootId,
      cycles: 4,
      autonomy: {
        goal: 'opt',
        goalPolicy: 'optimize',
        maxRecoveries: 6,
        recoveries: 0,
        goalReached: false,
        watchdogGuidance: { wrapUp: true, text: 'Enter final wrap-up now', updatedAt: now },
      },
    },
  });
  await store.saveNode(pid, {
    id: 'n-0001', projectId: pid, rev: 1, status: 'completed', title: 'incumbent', prompt: 'opt',
    git: { baseCommit: '0'.repeat(40), headCommit: '1'.repeat(40) },
    report: { success: true, summary: '2.5x verified' }, timestamps: { createdAt: now - 20_000, completedAt: now - 10_000 },
  });
  await store.saveNode(pid, {
    id: 'n-0002', projectId: pid, rev: 1, parentId: 'n-0001', status: 'completed', title: 'regressed', prompt: 'opt',
    git: { baseCommit: '1'.repeat(40), headCommit: '2'.repeat(40) },
    report: { success: false, summary: 'regressed' }, timestamps: { createdAt: now - 9_000, completedAt: now - 5_000 },
  });

  let reviewDecision = { action: 'alternative', sourceId: 'n-0002', title: 'new exploration branch', prompt: 'explore wild new algorithm', reason: 'explore' };
  let recoveryCalls = [];
  let paused = [];
  let nudges = [];
  const wrapUpBudget = {
    configured: true,
    maxWallClockMs: 4 * 60 * 60_000,
    remainingWallMs: 180 * 60_000,
    remainingRatio: 0.75,
    remainingMinutes: 180,
  };
  const driver = createAutonomyDriver({
    store,
    orchestrator: {
      autonomousReview: async () => reviewDecision,
      createRecoveryNode: async (_pid, spec) => {
        recoveryCalls.push(spec);
        return { node: { id: 'n-rec-verify', title: spec.title } };
      },
    },
    saveEvent: async (_pid, type, data) => { if (type === 'auto/optimize_nudge') nudges.push(data); },
    pause: async (_pid, code, note) => { paused.push({ code, note }); },
    ensureBudget: async () => false,
    handleProviderBackoff: async () => false,
    wallBudgetOf: () => wrapUpBudget,
  });

  // 1) During wrapUp, `alternative` decision MUST be blocked (never spawning new exploration branch!)
  const stAlt = {
    ...store.getProject(pid).autoState,
    autonomy: { ...store.getProject(pid).autoState.autonomy, incumbentBest: { nodeId: 'n-0001' }, retryAt: 0 },
  };
  await driver.intervene(pid, stAlt, () => true, 'failed', 'regressed');
  assert.equal(recoveryCalls.length, 0, 'P1-08: finalWrapUp must block autonomous recovery from creating alternative exploration branches');
  assert.equal(paused[paused.length - 1]?.code, 'goalPlateau');

  // 2) During wrapUp, `noProgress` with incumbentBest MUST NOT emit optimize nudges!
  paused = [];
  const stNudge = {
    ...store.getProject(pid).autoState,
    autonomy: { ...store.getProject(pid).autoState.autonomy, goalReached: true, incumbentBest: { nodeId: 'n-0001' }, retryAt: 0 },
  };
  await driver.intervene(pid, stNudge, () => true, 'noProgress', 'plateau');
  assert.equal(nudges.length, 0, 'P1-08: finalWrapUp must suppress new optimize exploration nudges');
  assert.equal(paused[paused.length - 1]?.code, 'goalReached');

  // 3) During wrapUp, focused `verify` IS STILL ALLOWED!
  paused = [];
  reviewDecision = { action: 'verify', sourceId: 'n-0001', title: 'Final verification on incumbent', prompt: 'Run full correctness & latency suite on n-0001', reason: 'verify before delivery' };
  const stVerify = {
    ...store.getProject(pid).autoState,
    autonomy: { ...store.getProject(pid).autoState.autonomy, retryAt: 0 },
  };
  await driver.intervene(pid, stVerify, () => true, 'failed', 'verify incumbent', store.getNode(pid, 'n-0001'));
  assert.equal(recoveryCalls.length, 1, 'P1-08: finalWrapUp must still permit focused verify recovery');
  assert.equal(recoveryCalls[0].kind, 'verify');

  // --- P2-07: recoveryNodeCreator re-checks <2m total budget INSIDE project lock ---
  const pid207 = 'p-p207';
  const fourHoursMs = 4 * 60 * 60_000;
  await store.saveProject({
    id: pid207,
    name: pid207,
    brief: 'opt',
    mode: 'auto',
    revision: 1,
    repo: { path: '/tmp/repo', worktreeRoot: '/tmp/wt', baseCommit: '0'.repeat(40) },
    counters: { nodes: 1, nextNodeSeq: 2, eventSeq: 0 },
    config: normalizeConfig({ executionMode: 'local', auto: { maxWallClockMs: fourHoursMs, maxTotalWallClockMs: fourHoursMs } }),
    autoState: {
      status: 'running',
      strategy: 'autonomous',
      startedAt: now - 60_000,
      segmentStartedAt: now - 60_000,
      activeWallMs: fourHoursMs - 150_000, // +60s elapsed -> 90s (<2m) remaining!
      windowActiveWallMs: 0,
      bootId,
      autonomy: { goal: 'opt', goalPolicy: 'optimize', maxRecoveries: 6, recoveries: 0 },
    },
  });
  await store.saveNode(pid207, {
    id: 'n-0001', projectId: pid207, rev: 1, status: 'completed', title: 'base', prompt: 'opt',
    git: { baseCommit: '0'.repeat(40), headCommit: '1'.repeat(40) },
    report: { success: true, summary: 'ok' }, timestamps: { createdAt: now - 50_000, completedAt: now - 10_000 },
  });
  const createRec207 = recoveryNodeCreator({
    store,
    kernel: { executor: { ensureRecoveredLocked: async () => {} } },
    git: {},
    requireProject: (id) => store.getProject(id),
    normalizeNeeds: (needs) => ({ needs: needs ?? {} }),
    createChild: async () => { throw new Error('P2-07: must not create recovery child when in-lock budget < 2m'); },
  });
  await assert.rejects(
    () => createRec207(pid207, {
      generation: store.getProject(pid207).autoState.startedAt,
      attempt: 1,
      sourceId: 'n-0001',
      kind: 'alternative',
      title: 'Late recovery',
      prompt: 'Implement tiled HIP kernel and run kb-eval',
      isCurrent: () => true,
    }),
    (err) => err?.code === 'wall_budget_imminent',
    'P2-07: recoveryNodeCreator must re-check cumulative wall budget inside project lock and reject with wall_budget_imminent',
  );

  // And autonomy.intervene handles wall_budget_imminent cleanly by pausing with maxTotalWallClock!
  let p207Pause = null;
  const driver207 = createAutonomyDriver({
    store,
    orchestrator: {
      autonomousReview: async () => ({ action: 'verify', sourceId: 'n-0001', title: 'Verify', prompt: 'Run full benchmark suite on n-0001', reason: 'verify' }),
      createRecoveryNode: (id, spec) => createRec207(id, spec),
    },
    saveEvent: async () => {},
    pause: async (_pid, code) => { p207Pause = code; },
    ensureBudget: async () => false,
    handleProviderBackoff: async () => false,
    // Simulate pre-lock stale budget showing 5 minutes left while real in-lock store has only 90s left!
    wallBudgetOf: () => ({ configured: true, maxWallClockMs: fourHoursMs, remainingWallMs: 5 * 60_000, remainingRatio: 0.02, totalMaxWallClockMs: fourHoursMs, totalRemainingWallMs: 5 * 60_000 }),
  });
  const st207 = { ...store.getProject(pid207).autoState, autonomy: { ...store.getProject(pid207).autoState.autonomy, retryAt: 0 } };
  await driver207.intervene(pid207, st207, () => true, 'noProgress', 'verify', store.getNode(pid207, 'n-0001'));
  assert.equal(p207Pause, 'maxTotalWallClock', 'autonomy.intervene must pause cleanly with maxTotalWallClock on in-lock wall_budget_imminent');

  // H9: Async git.resolveBranch crossing the 2-minute wall-budget threshold MUST STILL reject with wall_budget_imminent!
  const pidH9 = 'p-h9-git-drift';
  const h9Now = Date.now();
  await store.saveProject({
    id: pidH9,
    name: pidH9,
    brief: 'opt',
    mode: 'auto',
    revision: 1,
    repo: { path: '/tmp/repo-h9', worktreeRoot: '/tmp/wt-h9', baseBranch: 'main', baseCommit: '' },
    config: { resourcePools: { gpu: 1 }, maxNodes: 50, auto: { maxWallClockMs: fourHoursMs, maxTotalWallClockMs: fourHoursMs } },
    autoState: {
      strategy: 'autonomous',
      status: 'running',
      startedAt: h9Now - 60_000,
      segmentStartedAt: h9Now - 60_000,
      windowWallTracked: true,
      // Initially 2m + 80ms left (passes entry check!), crosses < 2m during async git.resolveBranch!
      activeWallMs: fourHoursMs - 180_080,
      autonomy: { goal: 'opt', goalPolicy: 'optimize', recoveries: 1, maxRecoveries: 6 },
    },
  });
  await store.saveNode(pidH9, {
    id: 'n-fail-h9',
    projectId: pidH9,
    rev: 1,
    status: 'failed',
    title: 'Failed node with baseCommit only',
    prompt: 'opt',
    git: { baseCommit: '2'.repeat(40), headCommit: null },
    timestamps: { createdAt: h9Now - 50_000, completedAt: h9Now - 10_000 },
  });
  let h9CreateChildCalled = false;
  const createRecH9 = recoveryNodeCreator({
    store,
    kernel: { executor: { ensureRecoveredLocked: async () => {} } },
    git: {
      resolveBranch: async (_repoPath, ref) => {
        await new Promise((r) => setTimeout(r, 120));
        return ref;
      },
    },
    requireProject: (id) => store.getProject(id),
    normalizeNeeds: (needs) => ({ needs: needs ?? {} }),
    createChild: async () => {
      h9CreateChildCalled = true;
      throw new Error('H9: createChild must not run after async git prep crossed < 2m threshold');
    },
  });
  await assert.rejects(
    () => createRecH9(pidH9, {
      generation: store.getProject(pidH9).autoState.startedAt,
      attempt: 1,
      sourceId: 'n-fail-h9',
      kind: 'alternative',
      title: 'Recovery after git prep crosses 2m',
      prompt: 'Implement tiled HIP kernel and run kb-eval',
      isCurrent: () => true,
    }),
    (err) => err?.code === 'wall_budget_imminent',
    'H9: recoveryNodeCreator must re-check < 2m wall budget after async git.resolveBranch()',
  );
  assert.equal(h9CreateChildCalled, false);
});
