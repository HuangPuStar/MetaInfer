#!/usr/bin/env node
/**
 * Questions probe.
 *
 * A question is anchored (nodes and/or other questions), carries the baseline it was
 * asked against, and is answered asynchronously. When an answer arrives it carries the
 * evidence the agent consulted, so the human can follow the read set.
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

const answerRuns = [];
let autoAnswer = false;
const domain = memoryDomain();
const store = await openStore(storeContext(domain));
const projectId = 'q-p';
await store.saveProject({ id: projectId, name: 'questions', mode: 'manual', config: {}, counters: {} });
const base = { projectId, prompt: 'p', status: 'completed', timestamps: { createdAt: 1, updatedAt: 2 } };
for (const id of ['n-1', 'n-2']) await store.saveNode(projectId, { ...base, id, title: id });
await store.saveNode(projectId, { ...base, id: 'n-3', title: 'child of n-1', parentId: 'n-1' });
await store.saveNode(projectId, { ...base, id: 'n-4', title: 'commit node', git: { headCommit: 'abc123' } });

const service = createLabService({
  ctx: { effect: () => {}, get: () => null, logger: { info() {}, warn() {} } },
  store,
  kernel: createKernel({ store }),
  git: null, runtime: null, transcript: null, orchestrator: null,
  auto: { statusOf: () => ({ status: 'off', pauseReason: null }) },
  cluster: null, clusterAdmin: null, operatorAuthority: createOperatorAuthority(),
  orchestrator: {
    async answerQuestionNow(projectId, questionId) {
      answerRuns.push(questionId);
      if (!autoAnswer) return null;
      const current = store.getQuestion(projectId, questionId);
      const messages = [...(Array.isArray(current?.messages) ? current.messages : []), { role: 'agent', text: 'auto answer', at: Date.now(), by: 'agent:advisor' }];
      const next = { ...current, messages, status: 'answered', answer: { text: 'auto answer', evidence: [] } };
      await store.withWritePermit(() => store.saveQuestion(projectId, next));
      return next;
    },
  },
});

store.setStrictWrites('throw');
const walStart = store.walLatestSeq(projectId).seq;
const first = await service.questionAsk(projectId, {
  text: 'why did n-1 switch to TN layout?',
  nodeIds: ['n-1', 'n-2'],
  priority: -500,
  by: 'human:operator',
});
check('a question stores its anchors, priority and baseline',
  first.id?.startsWith('q-') && first.anchors?.nodes?.length === 2 && first.priority === -500 && first.status === 'open' && first.baseline !== undefined,
  JSON.stringify(first));

let badAnchor = null;
try { await service.questionAsk(projectId, { text: 'x', nodeIds: ['nope'] }); } catch (error) { badAnchor = error; }
check('a question cannot anchor to a missing node', badAnchor !== null && /node not found/.test(badAnchor.message ?? ''), String(badAnchor?.message));

const second = await service.questionAsk(projectId, {
  text: 'does the same hold for n-2?',
  nodeIds: ['n-2'],
  refs: [first.id],
  by: 'human:operator',
});
check('a question can reference another question',
  second.anchors?.refs?.includes(first.id), JSON.stringify(second.anchors));

// Clusters are first-class question anchors.
const cluster = await service.createCollection(projectId, { name: 'TN candidates', by: 'human:operator' });
{
  const { explore } = await import('../host/question-explore.js');
  const clusters = explore(store, projectId, { action: 'cluster_get', ids: [cluster.id], includeMembers: true });
  check('cluster_get batches clusters and can include member summaries',
    clusters.clusters[0]?.id === cluster.id && Array.isArray(clusters.clusters[0]?.nodes),
    JSON.stringify(clusters).slice(0, 160));
}

const clustered = await service.questionAsk(projectId, {
  text: 'should the TN cluster be the new baseline?',
  nodeIds: ['n-1'],
  clusterIds: [cluster.id],
  by: 'human:operator',
});
check('a question can anchor to a cluster',
  clustered.anchors?.clusters?.includes(cluster.id), JSON.stringify(clustered.anchors));

let badCluster = null;
try { await service.questionAsk(projectId, { text: 'x', clusterIds: ['col-nope'] }); } catch (error) { badCluster = error; }
check('a question cannot anchor to a missing cluster', badCluster !== null && /cluster not found/.test(badCluster.message ?? ''), String(badCluster?.message));

let badRef = null;
try { await service.questionAsk(projectId, { text: 'x', refs: ['q-nope'] }); } catch (error) { badRef = error; }
check('a question cannot reference a missing question', badRef !== null, String(badRef?.message));

// A meta question becomes the parent of the selected conversations.
const metaParent = await service.questionAsk(projectId, { text: 'parent over two', nodeIds: ['n-1'] });
const attached = await service.questionAttach(projectId, metaParent.id, { childIds: [second.id, clustered.id] });
const reloadedSecond = await service.questionList(projectId, {});
const secondRow = reloadedSecond.questions.find((row) => row.id === second.id);
check('attaching children points their refs at the new parent',
  secondRow?.anchors?.refs?.includes(metaParent.id) === true, JSON.stringify(secondRow?.anchors));
const again = await service.questionAttach(projectId, metaParent.id, { childIds: [second.id] });
check('attaching the same child twice is idempotent',
  again.children?.[0]?.anchors?.refs?.filter((ref) => ref === metaParent.id)?.length === 1,
  JSON.stringify(again.children?.[0]?.anchors));
let cycleError = null;
try { await service.questionAttach(projectId, second.id, { childIds: [metaParent.id] }); } catch (error) { cycleError = error; }
check('attaching cannot create a cycle', cycleError !== null && /cycle/.test(cycleError.message ?? ''), String(cycleError?.message));
{
  const { explore } = await import('../host/question-explore.js');
  const parent = explore(store, projectId, { action: 'question_get', ids: [metaParent.id] }).questions[0];
  check('question_get exposes children and parent',
    parent.children.includes(clustered.id) && parent.parent === null && !parent.children.includes(second.id),
    JSON.stringify(parent).slice(0, 500));
  const tree = explore(store, projectId, { action: 'question_tree', id: metaParent.id, depth: 2 });
  check('question_tree returns the conversation hierarchy below the parent',
    tree.root.children.length === 1 && tree.root.children[0].id === clustered.id
    && Array.isArray(tree.root.children[0].anchors.nodes),
    JSON.stringify(tree).slice(0, 600));
  const all = explore(store, projectId, { action: 'question_tree', depth: 2 });
  check('question_tree without an id returns roots', Array.isArray(all.roots) && all.roots.some((row) => row.id === metaParent.id), JSON.stringify(all.roots.map((row) => row.id)));
}

// Prompt preview and one-shot overrides.
const preview = await service.questionPreview(projectId, { text: 'what changed?', nodeIds: ['n-1'] });
check('the preview is the compact turn prompt, not node contents',
  typeof preview.prompt === 'string' && preview.prompt.includes('what changed?') && preview.prompt.includes('n-1')
  && preview.prompt.includes('Operator message') && !preview.prompt.includes('strided access')
  && typeof preview.system === 'string' && preview.system.includes('lab_explore'),
  String(preview.prompt).slice(0, 160));
const messageOverridden = await service.questionMessage(projectId, second.id, { text: 'second turn', promptOverride: 'SECOND CUSTOM' });
check('a message can override its next prompt', messageOverridden.promptOverride === 'SECOND CUSTOM', String(messageOverridden.promptOverride));

// The turn prompt is small: ids and the operator text, no node bodies.
{
  const { buildQuestionTurnPrompt, QUESTION_SYSTEM_PROMPT } = await import('../host/answer-prompt.js');
  const turn = buildQuestionTurnPrompt(projectId, { id: 'q-x', anchors: { nodes: ['n-1', 'n-2'], clusters: [], refs: [] } }, 'why did it fail?');
  check('the turn prompt carries ids and the message only',
    turn.includes('n-1') && turn.includes('why did it fail?') && !turn.includes('report') && turn.split('\n').length < 12,
    String(turn).slice(0, 120));
  check('the system prompt teaches the exploration tool', QUESTION_SYSTEM_PROMPT.includes('lab_explore'));
}

// Batch exploration API: several ids and whole neighbourhoods per call.
{
  const { explore } = await import('../host/question-explore.js');
  const two = explore(store, projectId, { action: 'node_get', ids: ['n-1', 'n-2', 'missing'], include: 'report' });
  check('node_get batches ids and reports the missing ones',
    two.nodes.length === 2 && two.missing.includes('missing') && two.nodes[0].id !== undefined,
    JSON.stringify(two).slice(0, 160));
  const search = explore(store, projectId, { action: 'node_search', limit: 1 });
  check('node_search paginates with a cursor',
    search.total >= 2 && search.returned === 1 && search.nextCursor === 1, JSON.stringify(search));
  const page2 = explore(store, projectId, { action: 'node_search', limit: 1, cursor: 1 });
  check('the cursor continues the page', page2.nodes[0]?.id !== search.nodes[0]?.id, JSON.stringify(page2));
  const many = explore(store, projectId, { action: 'node_get', ids: Array.from({ length: 60 }, (_, index) => 'n-' + index) });
  check('batches are capped at 50 ids', many.truncated === true, String(many.requested));
  const expanded = explore(store, projectId, { action: 'node_expand', ids: ['n-1'], depth: 1 });
  check('node_expand returns the neighbourhood in one call',
    expanded.nodes.some((node) => node.id === 'n-3') && expanded.edges.some((edge) => edge.from === 'n-1' && edge.to === 'n-3'),
    JSON.stringify(expanded).slice(0, 200));
  const commits = explore(store, projectId, { action: 'commit_get', commits: ['abc123'] });
  check('commit_get batches commits', commits.commits[0]?.nodes?.some((node) => node.id === 'n-4') === true, JSON.stringify(commits));
  const questionsBatch = explore(store, projectId, { action: 'question_get', ids: [first.id, second.id] });
  check('question_get batches questions', questionsBatch.questions.length === 2, JSON.stringify(questionsBatch).slice(0, 160));
}

// Every conversation has a stable, unique id (observability).
{
  const ids = store.listQuestions(projectId).map((row) => String(row.id));
  check('question ids are unique and prefixed',
    ids.length > 0 && ids.every((id) => id.startsWith('q-')) && new Set(ids).size === ids.length,
    JSON.stringify(ids.slice(0, 4)));
  const clusterIds = store.listCollections(projectId).map((row) => String(row.id));
  check('cluster ids are unique and prefixed',
    clusterIds.every((id) => id.startsWith('col-')) && new Set(clusterIds).size === clusterIds.length,
    JSON.stringify(clusterIds));
}

const open = await service.questionList(projectId, { status: 'open' });
check('open questions are listed', open.questions.length === 4, String(open.questions.length));

const answered = await service.questionAnswer(projectId, first.id, {
  text: 'n-1 switched to TN because the NT layout read the h matrix with a strided access pattern.',
  evidence: [{ kind: 'node', ref: 'n-1' }, { kind: 'commit', ref: 'db3dd975' }],
  by: 'agent:expert:matrixcore',
});
check('answering moves the question to answered and keeps the evidence',
  answered.status === 'answered' && answered.answer?.evidence?.length === 2 && answered.answer?.by === 'agent:expert:matrixcore',
  JSON.stringify(answered.answer));

const openAfter = await service.questionList(projectId, { status: 'open' });
check('answered questions leave the open list', openAfter.questions.length === 3 && openAfter.questions.some((row) => row.id === second.id), JSON.stringify(openAfter.questions.map((row) => row.id)));

let emptyAnswer = null;
try { await service.questionAnswer(projectId, second.id, { text: '   ' }); } catch (error) { emptyAnswer = error; }
check('an empty answer is rejected', emptyAnswer !== null, String(emptyAnswer?.message));

const resolved = await service.questionResolve(projectId, first.id, { by: 'human:operator' });
check('a question can be resolved', resolved.status === 'resolved' && resolved.resolvedBy === 'human:operator');

const walKinds = store.walQuery({ projectId, fromSeq: walStart, limit: 100 }).entries.map((entry) => entry.kind);
check('the WAL records question lifecycle',
  ['question.created', 'question.answered', 'question.updated'].every((kind) => walKinds.includes(kind)),
  JSON.stringify([...new Set(walKinds)]));

const viaTool = await service.agentTool({ action: 'question_list', projectId }, { kind: 'human', id: 'operator' });
check('agents can list questions through the tool', Array.isArray(viaTool?.questions), JSON.stringify(viaTool).slice(0, 100));

// --- a question is a thread with its own agent -------------------------------
const threaded = await service.questionAsk(projectId, { text: 'first', nodeIds: ['n-1'], by: 'human:operator' });
check('a question starts a thread with its own agent id',
  threaded.messages?.length === 1 && threaded.messages[0].role === 'human' && String(threaded.agentId ?? '').startsWith('qagent-'),
  JSON.stringify(threaded.messages));
const followUp = await service.questionMessage(projectId, threaded.id, { text: 'why?', by: 'human:operator' });
check('a follow-up appends a human message', followUp.messages.length === 2 && followUp.status === 'open', JSON.stringify(followUp.messages));
const replied = await service.questionAnswer(projectId, threaded.id, { text: 'because', evidence: [{ kind: 'node', ref: 'n-1' }], by: 'agent:expert:matrixcore' });
check('an answer appends an agent message to the thread',
  replied.messages.length === 3 && replied.messages[2].role === 'agent' && replied.answer?.text === 'because',
  JSON.stringify(replied.messages.map((row) => row.role)));

// --- the background answer pass is kicked on ask and on follow-up -------------
{
  autoAnswer = true;
  await service.questionAsk(projectId, { text: 'will you answer?', nodeIds: ['n-1'] });
  await new Promise((resolve) => setTimeout(resolve, 60));
  check('asking a question starts an answer run', answerRuns.length >= 1, String(answerRuns.length));
  const lastId = answerRuns[answerRuns.length - 1];
  await service.questionMessage(projectId, lastId, { text: 'and then?' });
  await new Promise((resolve) => setTimeout(resolve, 60));
  check('a follow-up starts another answer run', answerRuns.filter((id) => id === lastId).length === 2, JSON.stringify(answerRuns));
}

// --- ideas are questions of a different kind ---------------------------------
const idea = await service.questionAsk(projectId, { text: 'try split-K for the down projection', kind: 'idea', by: 'human:operator' });
check('an idea needs no anchors and keeps its kind', idea.kind === 'idea' && idea.anchors.nodes.length === 0, JSON.stringify(idea.anchors));
const ideas = await service.questionList(projectId, { kind: 'idea' });
check('ideas can be listed separately', ideas.questions.length === 1 && ideas.questions[0].id === idea.id);
const questionsOnly = await service.questionList(projectId, { kind: 'question' });
check('plain questions exclude ideas', questionsOnly.questions.every((row) => (row.kind ?? 'question') === 'question'));

// --- the expert chain, end to end through the agent tool ----------------------
const asked = await service.questionAsk(projectId, { text: 'which layout is faster?', nodeIds: ['n-1'], by: 'human:operator' });
const answeredByTool = await service.agentTool(
  { action: 'question_answer', projectId, questionId: asked.id, text: 'TN is faster on this shape.', evidence: [{ kind: 'node', ref: 'n-1' }] },
  { kind: 'human', id: 'agent:expert:matrixcore' },
);
check('an agent session answers a question through the tool',
  answeredByTool?.status === 'answered' && answeredByTool.answer?.evidence?.length === 1,
  JSON.stringify(answeredByTool).slice(0, 140));

await store.close();
console.log(failed === 0 ? '\nquestion-selftest: all checks passed' : `\nquestion-selftest: ${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
