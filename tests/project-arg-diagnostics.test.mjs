import test from 'node:test';
import assert from 'node:assert/strict';
import {
  looksLikeProjectLabel,
  rankProjectCandidates,
  projectArgumentDiagnostics,
} from '../host/kernel/errors.js';

const PROJECTS = [
  { id: 'prj-0140a8b2', name: '08 实验 3 专家组数据采集 MetaInfer 4 卡 K100 j20r1n08' },
  { id: 'prj-2b35f970', name: 'E6d' },
  { id: 'prj-c9197e03', name: 'E5d' },
];

test('a missing projectId says which argument to send, not "unknown project: undefined"', () => {
  const diagnostic = projectArgumentDiagnostics(undefined, PROJECTS);
  assert.equal(diagnostic.code, 'project_not_found');
  assert.match(diagnostic.message, /missing required argument projectId \(got undefined\)/);
  assert.match(diagnostic.message, /camelCase/);
  assert.match(diagnostic.message, /prj-0140a8b2/);
});

test('a non-string projectId is echoed instead of rendered as [object Object]', () => {
  const diagnostic = projectArgumentDiagnostics({ id: 'E0' }, PROJECTS);
  assert.match(diagnostic.message, /got \{"id":"E0"\}/);
});

test('a display label is rejected with the label hint and recent ids', () => {
  const diagnostic = projectArgumentDiagnostics('E0', PROJECTS);
  assert.match(diagnostic.message, /unknown project: E0/);
  assert.match(diagnostic.message, /display label/);
  assert.match(diagnostic.message, /recent ids: prj-0140a8b2/);
  assert.doesNotMatch(diagnostic.message, /did you mean prj-c9197e03/);
});

test('a near-miss id gets a suggestion', () => {
  const diagnostic = projectArgumentDiagnostics('prj-0140a8b', PROJECTS);
  assert.match(diagnostic.message, /did you mean prj-0140a8b2/);
});

test('an exact project name suggests its id', () => {
  const diagnostic = projectArgumentDiagnostics('E5d', PROJECTS);
  assert.match(diagnostic.message, /did you mean prj-c9197e03 \("E5d"\)/);
});

test('an unknown id with no candidates stays 404 and lists recent ids', () => {
  const diagnostic = projectArgumentDiagnostics('prj-deadbeef', PROJECTS);
  assert.equal(diagnostic.status, 404);
  assert.match(diagnostic.message, /^unknown project: prj-deadbeef; recent ids: prj-/);
  assert.equal(looksLikeProjectLabel('E0'), true);
  assert.equal(looksLikeProjectLabel('prj-0140a8b2'), false);
  assert.deepEqual(rankProjectCandidates('zzz', PROJECTS), []);
});

test('a display label never gets a token-matched candidate', () => {
  const projects = [
    { id: 'prj-84b6c677', name: 'abl-E0-gqa' },
    { id: 'prj-0140a8b2', name: '08 实验 3 专家组数据采集' },
  ];
  const diagnostic = projectArgumentDiagnostics('E0', projects);
  assert.match(diagnostic.message, /unknown project: E0/);
  assert.match(diagnostic.message, /display label/);
  assert.doesNotMatch(diagnostic.message, /did you mean/);
  assert.match(diagnostic.message, /recent ids: prj-/);
});
