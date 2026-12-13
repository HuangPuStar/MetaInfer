/** Source-only regression cases for the DSH test harness. No child process, repository or device writes. */
import assert from 'node:assert/strict';
import { test } from './dsh/cases.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLabService } from '../host/lab-service.js';
import { managedBranchEnv, managedTagEnv, planProjectRefs } from '../host/lab/project-refs.js';

const root = fileURLToPath(new URL('../host', import.meta.url));
const gitDir = path.join(root, 'lab'); // read-only directory identity; all Git replies below are synthetic
const id = 'prj-abcdef12', nodeId = 'n-0001', branch = `dshex/${id}/${nodeId}`, tag = `dshex-sealed/${id}/${nodeId}`;
const headRef = `refs/heads/${branch}`, sealRef = `refs/tags/${tag}`;
const base = 'a'.repeat(40), tip = 'b'.repeat(40);
const tree = path.join(root, 'worktrees', id, nodeId);

function fixture() {
  const project = { id, controllerSessionId: 'session-1', createdAt: 1000,
    repo: { path: root, gitDir, baseBranch: 'main', baseCommit: base, worktreeRoot: path.dirname(tree) } };
  const node = { id: nodeId, projectId: id, archivedAt: 3000, timestamps: { createdAt: 1000, sealedAt: 2000 },
    git: { branch, worktreePath: tree, baseCommit: base, headCommit: tip } };
  const rows = new Map([[headRef, [tip, 'commit', '', '', '']], [sealRef, [tip, 'commit', '', '', '']]]);
  const receipts = new Map([[headRef, managedBranchEnv(project, node, branch, base).GIT_COMMITTER_EMAIL],
    [sealRef, managedTagEnv(tag, tip).GIT_COMMITTER_EMAIL]]);
  const state = { epoch: 0, other: [], tail: [], locked: false, conflict: false, reject: false, writes: [],
    checkouts: [{ isMain: true, path: root, head: base, branch: 'refs/heads/main' }] };
  const store = {
    projectEpochOf: () => state.epoch,
    getProject: () => state.epoch === 0 || state.recreated ? project : undefined,
    listProjects: () => [...(state.epoch === 0 ? [project] : []), ...state.other],
    listNodes: () => [], readEventsAfter: () => state.tail,
    worktreeRootFor: () => path.dirname(tree),
    queryEvents: () => { assert.equal(state.epoch, 0); return state.events ?? []; },
    tryAcquireCleanupPath: () => { state.locked = !state.conflict; return { ok: state.locked, release: () => { state.locked = false; } }; },
    hasActivePathClaim: () => state.conflict,
  };
  const output = (stdout, code = 0) => ({ code, stdout, stderr: '', truncated: false, timedOut: false });
  const runGit = async args => {
    if (args.includes('rev-parse')) return output(`${root}\n${gitDir}\n${gitDir}\n`);
    if (args.includes('config')) return output('', 1);
    if (args.includes('for-each-ref')) return output([...rows].map(([ref, fields]) => [ref, ...fields].join('\0')).join('\n'));
    if (args.includes('reflog')) {
      const ref = args.at(-2);
      const action = state.manual ? 'reset: moving to backup' : `commit: dshex(${nodeId}): completed`;
      if (state.legacy) {
        if (ref === sealRef) return output('');
        const head = ref === 'HEAD';
        const reason = head ? 'reset: moving to HEAD' : `branch: Created from ${state.origin ?? base}`;
        const first = head && state.foreign ? 'outsider' : 'worker';
        return output(`${tip}\0worker\0${ref}@{2}\0${action}\n${base}\0${first}\0${ref}@{1}\0${reason}\n`);
      }
      return output(`${ref === headRef ? `${tip}\0worker\0${ref}@{2}\0${action}\n` : ''}${ref === headRef ? base : tip}\0${receipts.get(ref)}\0${ref}@{1}\0created\n`);
    }
    if (args.includes('log')) return output(`${tip}\0${state.parent ?? base}\0${2}\0dshex(${nodeId}): completed\n`);
    if (args.includes('update-ref')) {
      assert.equal(state.epoch, 1);
      assert.equal(state.locked, true);
      state.writes.push(args.slice(args.indexOf('update-ref')));
      return output('', state.reject ? 1 : 0);
    }
    throw new Error('unexpected Git operation');
  };
  const plan = () => planProjectRefs(project, [node], { store, runGit, normalize: p => p, resolveDir: async p => p,
    verifyWorktree: async () => tree, statDir: async () => ({ isDirectory: () => true, dev: 1, ino: state.inode ?? 2 }),
    listWorktrees: async () => state.checkouts });
  return { project, node, rows, receipts, state, plan };
}

function legacyFixture() {
  const f = fixture();
  const { node, state } = f;
  state.legacy = true;
  state.checkouts.push({ path: tree, branch: headRef, head: tip });
  Object.assign(node, { status: 'completed', sessionId: 's1', currentAttempt: 1 });
  const attempt = { index: 1, sessionId: node.sessionId, startedAt: 1100 };
  state.events = ['started', 'completed'].map((phase, i) => ({
    projectId: id, nodeId, actor: { kind: 'system', id: 'host-runtime' },
    seq: i + 1, at: i ? 2300 : 1101, type: `node/${phase}`,
    effects: [{ op: 'node.put', nodeId, node: { ...node,
      git: { ...node.git, headCommit: i ? tip : null }, status: i ? phase : 'running',
      attempts: [i ? { ...attempt, endedAt: 2200, status: phase } : { ...attempt }],
    } }],
  }));
  return f;
}

test('legacy branch needs matching registered tree, paired Host events, both reflogs and object history; no unproven seal', async () => {
  for (const scenario of ['valid', 'no-start', 'wrong-time', 'wrong-base', 'foreign-tree', 'rewritten', 'changed-tree', 'changed-ref']) {
    const { state, rows, plan } = legacyFixture();
    if (scenario === 'no-start') state.events.shift();
    if (scenario === 'wrong-time') state.events[0].at = 2100;
    if (scenario === 'wrong-base') state.origin = 'c'.repeat(40);
    if (scenario === 'foreign-tree') state.foreign = true;
    if (scenario === 'rewritten') state.parent = 'c'.repeat(40);
    const captured = await plan();
    state.epoch = 1;
    if (scenario === 'changed-tree') state.inode = 3;
    if (scenario === 'changed-ref') rows.get(headRef)[0] = 'c'.repeat(40);
    const allowed = await captured.canRemoveWorktree({ worktreePath: tree, branch, expectedHead: tip });
    assert.equal(allowed, scenario === 'valid', scenario);
    if (allowed) state.checkouts.pop();
    const result = await captured.apply(new Set(allowed ? [tree] : []));
    assert.deepEqual(result.deleted, allowed ? [headRef] : [], scenario);
    assert.ok(result.kept.includes(sealRef), scenario);
    assert.ok(result.warnings.length > 0, scenario);
    assert.equal(state.writes.length, allowed ? 1 : 0, scenario);
  }
});

test('authorization, explicit opt-in and kernel commit must precede cleanup', async () => {
  const calls = [];
  const project = { id, revision: 1 };
  const opts = { humanConfirmed: true, exec: { kind: 'human', id: 'operator' } };
  const store = { getProject: () => project, listNodes: () => [], projectEpochOf: () => 0,
    withProjectLock: async (_id, fn) => fn() };
  let fail = false;
  const kernel = { executor: { async deleteProject() { calls.push('kernel'); return { ok: !fail }; } } };
  const git = { async prepareProjectRefCleanup() {
    calls.push('preflight');
    return { abort: () => assert.fail('unexpected abort'), apply: async () => {
      calls.push('cleanup'); return { deleted: [headRef], kept: [], warnings: [] };
    } };
  } };
  const service = createLabService({ ctx: {}, store, git, kernel });
  await assert.rejects(service.deleteProject(id, { removeGitRefs: true }));
  assert.deepEqual(calls, []);
  for (const flag of [{}, { removeWorktrees: true }, { removeWorktrees: true, removeGitRefs: 'true' }]) {
    const res = await service.deleteProject(id, { ...opts, ...flag });
    assert.deepEqual(res.gitRefs, { deleted: [], kept: [], warnings: [] });
    assert.deepEqual(calls.splice(0), ['kernel']);
  }
  const both = { ...opts, removeWorktrees: true, removeGitRefs: true };
  fail = true;
  await assert.rejects(service.deleteProject(id, both));
  assert.deepEqual(calls.splice(0), ['preflight', 'kernel']);
  fail = false;
  const res = await service.deleteProject(id, both);
  assert.deepEqual(res.gitRefs.deleted, [headRef]);
  assert.deepEqual(calls, ['preflight', 'kernel', 'cleanup']);
});

test('only exact archived node branch + seal, never remote or another project; CAS uses persisted OID', async () => {
  const f = fixture();
  f.rows.set(`refs/remotes/origin/${branch}`, [tip, 'commit', '', '', '']);
  f.rows.set(`refs/heads/dshex/${id}0/${nodeId}`, [tip, 'commit', '', '', '']);
  f.rows.set(`${headRef}-extra`, [tip, 'commit', '', '', '']);
  f.state.checkouts.push({ path: tree, branch: headRef, head: tip });
  const plan = await f.plan();
  assert.deepEqual(f.state.writes, []);
  f.state.epoch = 1;
  assert.equal(await plan.canRemoveWorktree({ branch, expectedHead: tip, worktreePath: tree }), true);
  f.state.checkouts.pop();
  const report = await plan.apply(new Set([tree]));
  assert.deepEqual(report.deleted, [headRef, sealRef]);
  assert.deepEqual(report.kept, [`${headRef}-extra`]);
  assert.equal(report.warnings.length, 1);
  assert.deepEqual(f.state.writes, [headRef, sealRef].map(ref => ['update-ref', '--no-deref', '-d', ref, tip]));
  assert.equal(f.state.locked, false);
});

test('no guessing: retain unmarked, shifted, protected, symbolic, attached or unconfirmed refs', async () => {
  for (const scenario of ['unstamped', 'manual', 'base', 'default', 'symref', 'shifted', 'checkout', 'failed-remove', 'redo', 'recreated', 'cas']) {
    const f = fixture();
    f.rows.delete(sealRef);
    if (scenario === 'manual') f.state.manual = true;
    if (scenario === 'unstamped') f.receipts.clear();
    if (scenario === 'base') f.project.repo.baseBranch = branch;
    if (scenario === 'default') f.rows.set('refs/remotes/origin/HEAD', [tip, 'commit', `refs/remotes/origin/${branch}`, '', '']);
    if (scenario === 'symref') f.rows.get(headRef)[2] = 'refs/heads/main';
    if (scenario === 'failed-remove') f.state.checkouts.push({ path: tree, branch: headRef, head: tip });
    const plan = await f.plan();
    f.state.epoch = 1;
    if (scenario === 'failed-remove') f.state.checkouts.pop();
    if (scenario === 'checkout') f.state.checkouts.push({ path: root, branch: headRef, head: tip });
    if (scenario === 'shifted') f.rows.get(headRef)[0] = 'c'.repeat(40);
    if (scenario === 'redo') {
      f.state.other.push({ id: 'prj-87654321' });
      f.state.tail = [{ effects: [{ op: 'project.merge', set: { repo: { baseBranch: branch } } }] }];
    }
    if (scenario === 'recreated') f.state.recreated = true;
    if (scenario === 'cas') f.state.reject = true;
    const report = await plan.apply(new Set());
    assert.deepEqual(report.deleted, [], scenario);
    assert.deepEqual(report.kept, [headRef], scenario);
    assert.ok(report.warnings.length, scenario);
    assert.equal(f.state.writes.length, scenario === 'cas' ? 1 : 0, scenario);
    assert.equal(f.state.locked, false);
  }
});
