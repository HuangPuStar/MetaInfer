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
