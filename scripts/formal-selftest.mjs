#!/usr/bin/env node
/**
 * Formal review workbench probe.
 *
 * The workbench is asynchronous: a human selects a node checkout, an AI job
 * drafts the model/spec or explains a selection, and the human approves. This
 * probe drives the service with a stubbed orchestrator (the real DSH agent is
 * exercised by the runtime, not here) and checks the persistence, background
 * job state, target/spec/messages and the prompt builders.
 */
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openStore } from '../host/store.js';
import { createKernel } from '../host/kernel/instance.js';
import { createLabService } from '../host/lab-service.js';
import { createOperatorAuthority } from '../host/operator-token.js';
import { buildFormalDraftPrompt, buildFormalExplainPrompt } from '../host/formal-prompt.js';
import { buildLibraryChatPrompt } from '../host/library-prompt.js';
import { searchFormalPatterns } from '../host/formal-patterns.js';
import { createVerificationLibrary } from '../host/verification-library.js';
import { memoryDomain, storeContext } from './lib/memory-domain.mjs';

let failed = 0;
function check(name, condition, detail = '') {
  if (condition) console.log(`ok   ${name}`);
  else { failed += 1; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const domain = memoryDomain();
const store = await openStore(storeContext(domain));
const projectId = 'formal-p';
await store.saveProject({ id: projectId, name: 'formal', mode: 'manual', config: {}, counters: {} });
const worktree = await mkdtemp(path.join(os.tmpdir(), 'formal-wt-'));
await writeFile(path.join(worktree, 'kernel.cu'), 'extern "C" __global__ void k(float* out) { out[0] = 1.0f; }\n');
await writeFile(path.join(worktree, 'kernel.ptx'), '.visible .entry k() { ret; }\n');
const base = { projectId, prompt: 'p', status: 'completed', timestamps: { createdAt: 1, updatedAt: 2 } };
await store.saveNode(projectId, { ...base, id: 'n-1', title: 'kernel node', git: { headCommit: 'c0ffee12', branch: 'b', worktreePath: worktree } });

const runs = [];
const library = createVerificationLibrary({ file: path.join(await mkdtemp(path.join(os.tmpdir(), 'formal-lib-')), 'library.json') });
const service = createLabService({
  ctx: { effect: () => {}, get: () => null, logger: { info() {}, warn() {} } },
  store,
  kernel: createKernel({ store }),
  git: null, runtime: null, transcript: null,
  auto: { statusOf: () => ({ status: 'off', pauseReason: null }) },
  cluster: null, clusterAdmin: null, operatorAuthority: createOperatorAuthority(), library,
  orchestrator: {
    async formalDraft(projectId2, targetId) {
      runs.push(['draft', projectId2, targetId]);
      const current = store.getFormal(projectId2, targetId);
      await store.withWritePermit(() => store.saveFormal(projectId2, {
        ...current,
        model: { text: 'model text', author: 'agent', revision: 1, at: Date.now(), rationale: 'stub' },
        spec: { text: 'spec text', author: 'agent', revision: 1, at: Date.now(), rationale: 'stub' },
        status: 'reviewing', updatedAt: Date.now(),
      }));
      return { reply: 'draft ready' };
    },
    async formalExplain(projectId2, targetId, payload) {
      runs.push(['explain', payload.mode, payload.pane ?? null]);
      return { reply: `explain:${payload.mode}` };
    },
    async libraryChat(projectId2, payload) {
      runs.push(['libraryChat', payload.text ?? '', payload.sourceTargetId ?? '']);
      const sourceTargetId = String(payload.sourceTargetId ?? '');
      await library.createPoint({
        title: 'chat-mined point', category: 'numerical', kind: 'property',
        description: 'from chat', evidence: 'kernel.ptx line 1', obligation: 'prove tolerance',
        severity: 'medium', confidence: 'medium',
      }, { by: 'agent', source: { projectId: projectId2, targetId: sourceTargetId || null, nodeId: 'n-1', commit: 'c0ffee12', at: Date.now() } });
      return { reply: 'library chat reply' };
    },
  },
});

const files = await service.formalFiles(projectId, 'n-1');
check('files lists source and disassembly candidates', files.available === true && files.files.some((file) => file.path === 'kernel.cu') && files.files.some((file) => file.path === 'kernel.ptx'), JSON.stringify(files.files));
const created = await service.formalCreate(projectId, { nodeId: 'n-1', title: 'review', requirement: 'check the kernel', sourcePath: 'kernel.cu', disasmPath: 'kernel.ptx' });
const targetId = created.target.id;
check('a human can select a node checkout as an async target',
  targetId.startsWith('ft-') && created.target.status === 'draft' && created.target.commit === 'c0ffee12'
  && created.target.source.text.includes('__global__') && created.target.disasm.text.includes('.entry'), JSON.stringify(created.target).slice(0, 200));
check('formals are listed', service.formalList(projectId).targets.some((row) => row.id === targetId));
const legacyTarget = await service.formalCreate(projectId, { nodeId: 'n-1', title: 'legacy target', sourceText: 'legacy source' });
const legacyTargetId = legacyTarget.target.id;
await store.saveFormal(projectId, {
  ...store.getFormal(projectId, legacyTargetId),
  checkpoints: [{
    id: 'ckp-legacy1', title: 'legacy race checkpoint', category: 'concurrency', kind: 'risk',
    description: 'legacy', evidence: 'kernel.ptx line 7', suggestedObligation: 'prove no race',
    severity: 'high', confidence: 'medium', status: 'proposed', by: 'agent', at: 1,
    patternId: 'chk-race', patternTitle: 'race', references: [],
  }],
});

check('approval refuses drafts that do not exist yet', await service.formalReview(projectId, targetId, { decision: 'approved' }).then(() => false).catch((error) => /drafts/.test(error.message)));

const draftStart = await service.formalDraft(projectId, targetId);
check('the AI draft starts in the background', draftStart.target.pending?.kind === 'draft', JSON.stringify(draftStart.target.pending));
await sleep(30);
let afterDraft = await service.formalGet(projectId, targetId);
check('the stub agent submitted a model and a spec',
  afterDraft.pending === null && afterDraft.model.text === 'model text' && afterDraft.spec.text === 'spec text' && afterDraft.status === 'reviewing',
  JSON.stringify({ pending: afterDraft.pending, status: afterDraft.status }));
check('the draft reply is recorded in the target thread', afterDraft.messages.some((message) => message.role === 'agent' && /draft ready/.test(message.text)));

const explained = await service.formalExplain(projectId, targetId, { mode: 'explain', pane: 'disasm', selection: '.entry k()', question: 'what does this do?' });
check('explain starts with the human selection', explained.target.pending?.kind === 'explain', JSON.stringify(explained.target.pending));
await sleep(30);
afterDraft = await service.formalGet(projectId, targetId);
check('the explanation is stored with the selected pane',
  afterDraft.messages.some((message) => message.role === 'agent' && message.text === 'explain:explain')
  && afterDraft.messages.some((message) => message.role === 'human' && message.pane === 'disasm' && message.selection === '.entry k()'),
  JSON.stringify(afterDraft.messages.slice(-3)));

await service.formalUpdate(projectId, targetId, { specText: 'spec revised', modelText: 'model revised' });
const reviewed = await service.formalReview(projectId, targetId, { decision: 'approved', note: 'looks faithful' });
check('a human approval is recorded on the revision', reviewed.target.status === 'approved' && reviewed.target.reviews.at(-1).decision === 'approved' && reviewed.target.reviews.at(-1).note === 'looks faithful');
const revised = await service.formalUpdate(projectId, targetId, { specText: 'spec revised again' });
check('editing an approved draft marks it for review again', revised.target.status === 'reviewing');

const target = store.getFormal(projectId, targetId);
const draftPrompt = buildFormalDraftPrompt(target);
const explainPrompt = buildFormalExplainPrompt(target, { pane: 'model', selection: 'model text', question: 'why?' });
check('the draft prompt names the target and the node', draftPrompt.includes(targetId) && draftPrompt.includes('n-1') && draftPrompt.includes('kernel node'));
check('the explain prompt carries the selection and the target', explainPrompt.includes('------------') && explainPrompt.includes('why?') && explainPrompt.includes('model text'));

// Disassembly snapshot from a file, and source pasted without a worktree.
await store.saveNode(projectId, { ...base, id: 'n-2', title: 'no worktree', git: { headCommit: 'deadbeef' } });
const noFiles = await service.formalFiles(projectId, 'n-2');
check('a node without a worktree reports it instead of failing', noFiles.available === false && noFiles.files.length === 0);
const pasted = await service.formalCreate(projectId, { nodeId: 'n-2', sourceText: 'source pasted by the human', disasmText: 'asm pasted by the human' });
check('source and disassembly can be supplied without a worktree', pasted.target.source.text.includes('pasted') && pasted.target.disasm.text.includes('pasted'));

// Global verification library: a point is linked to a target, not owned by it.
{
  const patterns = searchFormalPatterns('race barrier', 5);
  check('the pattern library returns high-level issues with citations',
    patterns.length > 0 && patterns[0].id.startsWith('chk-') && Array.isArray(patterns[0].references) && patterns[0].checkQuestion.length > 10,
    JSON.stringify(patterns.slice(0, 1)));
  const listedPatterns = service.formalPatterns(projectId, { query: 'floating tolerance', limit: 3 });
  check('the seed pattern search is still available', listedPatterns.patterns.some((row) => row.id === 'chk-fp-tolerance'));

  const legacy = await service.formalGet(projectId, legacyTargetId);
  const migrated = legacy.checkpoints.find((row) => row.id === 'ckp-legacy1');
  const migratedPoint = migrated?.pointId ? await library.getPoint(migrated.pointId) : undefined;
  check('a legacy target-local checkpoint is migrated into the global library and becomes a link',
    migratedPoint?.title === 'legacy race checkpoint' && migrated?.pointId?.startsWith('vpt-') && migrated?.pointRevision === 1,
    JSON.stringify(migrated));

  const point = await library.createPoint({
    title: 'check async copy visibility', category: 'concurrency', kind: 'property',
    description: 'async copy needs a wait/fence', evidence: 'kernel.ptx line 2',
    obligation: 'prove the consumer waits for the copy', severity: 'high', confidence: 'medium',
    patternId: 'chk-sync', patternTitle: 'sync', references: [{ title: 'TensorLean', url: 'https://arxiv.org/abs/2612.05654' }],
  }, { by: 'agent', source: { projectId, targetId, nodeId: 'n-1', commit: 'c0ffee12', at: Date.now() } });
  const linked = await service.formalLinkPoint(projectId, targetId, { pointId: point.id });
  const link = linked.target.checkpoints.find((row) => row.pointId === point.id);
  check('targets link to a pinned library point rather than owning the point',
    link !== undefined && link.pointId === point.id && link.pointRevision === point.revision && link.status === 'proposed',
    JSON.stringify(link));
  check('duplicate links are refused', await service.formalLinkPoint(projectId, targetId, { pointId: point.id }).then(() => false).catch((error) => /already linked/.test(error.message)));
  const accepted = await service.formalCheckpointReview(projectId, targetId, { checkpointId: link.id, status: 'accepted', note: 'worth checking' });
  check('the human triage decision is stored on the link', accepted.target.checkpoints.find((row) => row.id === link.id)?.status === 'accepted');
  const draftPrompt = buildFormalDraftPrompt(store.getFormal(projectId, targetId));
  check('accepted library links are included in the AI draft prompt', draftPrompt.includes('Accepted checkpoints') && draftPrompt.includes('check async copy visibility'));

  const listed = await service.libraryListPoints(projectId, { query: 'visibility' });
  check('the global library lists the point with usage from target links',
    listed.points.some((row) => row.id === point.id && row.usageCount >= 1), JSON.stringify(listed.points.slice(0, 1)));
  const published = await service.libraryReviewPoint(projectId, point.id, { decision: 'published', note: 'curated' });
  check('a human can publish a library draft', published.point.status === 'published');

  const nextPoint = await library.updatePoint(point.id, { description: 'async copy needs wait/fence/mbarrier' }, { by: 'human' });
  const hovered = await service.formalGet(projectId, targetId);
  const staleLink = hovered.checkpoints.find((row) => row.pointId === point.id);
  check('editing a library point marks existing target links stale', nextPoint.revision > point.revision && staleLink?.stale === true);
  const refreshed = await service.formalLinkPoint(projectId, targetId, { pointId: point.id, refresh: true });
  check('a stale link can be refreshed to the current library revision',
    refreshed.target.checkpoints.find((row) => row.pointId === point.id)?.stale === false
    && refreshed.target.checkpoints.find((row) => row.pointId === point.id)?.pointRevision === nextPoint.revision);
}

// Library workbench chat: a project-scoped conversation that drafts global points.
{
  const chatStart = await service.libraryChatSend(projectId, { text: '查找并补充异步拷贝验证点', sourceTargetId: targetId });
  check('library chat starts in the background and records the source target',
    chatStart.chat.pending?.kind === 'chat' && chatStart.chat.sourceTargetId === targetId
    && chatStart.chat.messages.some((message) => message.role === 'human'));
  await sleep(30);
  const after = await service.libraryChatGet(projectId);
  check('library chat records the reply and clears pending',
    after.chat.pending === null && after.chat.messages.some((message) => message.role === 'agent' && message.text === 'library chat reply'),
    JSON.stringify(after.chat).slice(0, 300));
  const chatPoints = await service.libraryListPoints(projectId, { query: 'chat-mined' });
  check('the chat agent wrote a draft vpt into the global library',
    chatPoints.points.some((row) => row.title === 'chat-mined point' && row.status === 'draft' && row.source?.targetId === targetId));
  const prompt = buildLibraryChatPrompt({ project: { id: projectId, name: 'formal' }, text: 'find sync points', sourceTargetId: targetId });
  check('the library prompt separates the global library from source context',
    prompt.includes('global Verification Library Workbench') && prompt.includes('context/provenance only') && prompt.includes('search_points') && prompt.includes(targetId));
}

if (failed > 0) {
  for (const line of process.stdout.write('')) void line;
  console.error(`formal-selftest: ${failed} failed`);
  process.exit(1);
}
console.log('formal-selftest: all checks passed');
