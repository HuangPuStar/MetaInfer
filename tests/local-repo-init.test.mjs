import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createGitEngine } from '../host/git-engine.js';
import { createProjects } from '../host/lab/projects.js';

// Real Git, isolated home/cache/worktrees and an in-memory project store. No
// service activation, credentials, external remotes or running projects.
async function fixture(t, { missingGit = false, beforeGit } = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'metainfer-local-init-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'local project');
  await mkdir(dir);
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'empty-config') };
  const calls = [];
  const subprocess = { spawn({ argv, cwd, env: overrides }) {
    calls.push(argv);
    if (missingGit) throw new Error('spawn git ENOENT');
    if (argv.includes('clone') && !argv.includes(pathToFileURL(dir).href)) throw new Error('no external remotes');
    beforeGit?.(argv, dir);
    const child = spawnSync(argv[0], argv.slice(1), { cwd, env: { ...env, ...overrides }, encoding: 'utf8' });
    if (child.error) throw child.error;
    const stream = (text) => ({ readFrom: () => ({ text, lossy: false }) });
    return { collected: { stdout: stream(child.stdout), stderr: stream(child.stderr) }, done: Promise.resolve({ exitCode: child.status }) };
  } };
  const git = createGitEngine({ subprocess }, { reposRoot: path.join(root, 'cache') });
  const run = (...args) => {
    const result = spawnSync('git', args, { cwd: dir, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  let project;
  let nodes;
  const projects = createProjects({
    requireProject: () => project,
    store: { worktreeRootFor: (id) => path.join(root, 'worktrees', id), listNodes: () => nodes },
    git,
    kernel: { executor: { bootstrapProject: async (_id, value, { mutations }) => {
      project = value;
      nodes = mutations.filter((m) => m.op === 'node.create').map((m) => m.node);
      return { ok: true };
    } } },
  });
  const create = (overrides) => projects.createProject({
    name: 'Temporary project', brief: 'Only temporary data', repoPath: dir,
    initialPrompt: 'Check the project code in the first worktree.', ...overrides,
  });
  const preview = (repoPath = dir) => projects.prepareRepo({ repoPath, preview: true });
  const put = async (name, content) => {
    const filename = path.join(dir, name);
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, content);
  };
  return { root, dir, git, run, calls, put, create, preview, projects };
}

test('plain-directory preview and strict validation are read-only, including on invalid project input', async (t) => {
  const { dir, preview, create, projects, put, calls } = await fixture(t);
  await put('main.py', 'print(42)\n');
  await assert.rejects(projects.validateRepo(dir), { code: 'not_git' });
  const info = await preview();
  assert.equal(info.needsInit, true);
  assert.equal(info.initialized, false);
  assert.equal(info.prepared, 'local-init');
  assert.equal(info.baseCommit, null);
  assert.deepEqual(info.branches, ['main']);
  assert.equal(info.defaultBranch, 'main');
  await assert.rejects(create({ initialPrompt: 'short' }), { code: 'bad_request' });
  await assert.rejects(create({ baseBranch: '--bad' }), { code: 'bad_branch' });
  assert.deepEqual(await readdir(dir), ['main.py']);
  assert.equal(calls.some((a) => a.includes('init') || a.includes('clone')), false);
});

test('direct create makes a usable baseline, with only vetted source in the root worktree', async (t) => {
  const { root, dir, create, run, put, git, calls } = await fixture(t);
  await put('.gitignore', 'ignored.py\n');
  await put('src/学习 [1].py', 'print(42)\n');
  await put('README.md', 'baseline\n');
  await put('ignored.py', 'ignored');
  await put('.env', 'FAKE=do-not-include');
  await put('.ssh/key.py', 'not for git');
  await put('credentials.json', '{}');
  await put('src/secrets.py', 'placeholder');
  await put('src/settings.py', 'API_KEY = "synthetic-value"\n');
  await put('notes.md', '-----BEGIN PRIVATE KEY-----\nplaceholder\n');
  await put('raw/trace.txt', 'generated');
  await put('node_modules/example/script.js', 'generated');
  await put('data.bin', 'not source');
  await put('binary.py', Buffer.from([0, 12, 255]));
  await put('oversize.txt', Buffer.alloc(2 * 1024 * 1024, 97));
  await put('nested/file.py', '# nested git');
  run('init', '--quiet', 'nested');
  if (process.platform !== 'win32') {
    await writeFile(path.join(root, 'external.py'), 'not a project file');
    await symlink(path.join(root, 'external.py'), path.join(dir, 'link.py'));
  }
  const { project, rootNode, skippedFiles } = await create();
  assert.equal(project.repo.path, dir);
  assert.equal(project.repo.baseBranch, 'main');
  assert.equal(project.repo.baseCommit, run('rev-parse', 'HEAD'));
  assert.equal(rootNode.git.baseCommit, project.repo.baseCommit);
  assert.equal(run('log', '-1', '--format=%an <%ae>'), 'MetaInfer Research Lab <metainfer@localhost>');
  assert.deepEqual(run('ls-tree', '-rz', '--name-only', 'HEAD').split('\0').filter(Boolean), ['.gitignore', 'README.md', 'src/学习 [1].py']);
  assert.ok(skippedFiles >= 12);
  assert.equal(calls.some((a) => a.includes('add') && a.includes('-A')), false);
  const { worktreePath } = await git.ensureWorktree(project, rootNode);
  assert.equal(await readFile(path.join(worktreePath, 'src/学习 [1].py'), 'utf8'), 'print(42)\n');
  assert.equal(existsSync(path.join(worktreePath, '.env')), false);
  assert.equal(await readFile(path.join(dir, '.env'), 'utf8'), 'FAKE=do-not-include');
  assert.equal(await readFile(path.join(dir, 'nested/file.py'), 'utf8'), '# nested git');
});

test('empty local directory supports a requested branch, real worktree and repeat creation', async (t) => {
  const { create, run, git } = await fixture(t);
  const { project, rootNode } = await create({ baseBranch: 'trunk' });
  assert.equal(project.repo.baseBranch, 'trunk');
  assert.equal(run('ls-tree', 'HEAD'), '');
  const result = await git.ensureWorktree(project, rootNode);
  assert.equal(await git.headOf(result.worktreePath), project.repo.baseCommit);
  const again = await create();
  assert.equal(again.project.repo.baseCommit, project.repo.baseCommit);
  assert.equal(run('rev-list', '--count', 'HEAD'), '1');
});

test('unborn repository preview preserves its branch; prepare creates a filtered initial commit only once', async (t) => {
  const { dir, run, preview, put, projects, create } = await fixture(t);
  run('init', '-q', '-b', 'research');
  await put('main.js', 'console.log(1);\n');
  await put('token.txt', 'fake value');
  const before = await readFile(path.join(dir, '.git', 'info', 'exclude'));
  const info = await preview();
  assert.equal(info.defaultBranch, 'research');
  assert.equal(info.needsInit, true);
  assert.equal(info.baseCommit, null);
  await assert.rejects(create({ baseBranch: 'other' }), { code: 'bad_branch' });
  assert.equal(existsSync(path.join(dir, '.git', 'index')), false);
  assert.deepEqual(await readFile(path.join(dir, '.git', 'info', 'exclude')), before);
  const prepared = await projects.prepareRepo({ repoPath: dir });
  assert.equal(prepared.initialized, true);
  assert.equal(prepared.skippedFiles, 1);
  assert.equal(run('ls-tree', '-r', '--name-only', 'HEAD'), 'main.js');
  assert.equal((await create()).project.repo.baseCommit, prepared.baseCommit);
  assert.equal(run('rev-list', '--count', 'HEAD'), '1');
});

test('unborn existing staged files are never committed, replaced, or discarded', async (t) => {
  const { dir, run, put, preview, create, projects } = await fixture(t);
  run('init', '-q');
  await put('app.py', 'staged\n');
  run('add', '--', 'app.py');
  await put('app.py', 'not staged\n');
  const index = path.join(dir, '.git', 'index');
  const bytes = await readFile(index);
  for (const action of [preview, create, () => projects.prepareRepo({ repoPath: dir })]) {
    await assert.rejects(action(), { code: 'repo_index_not_empty' });
    assert.deepEqual(await readFile(index), bytes);
  }
  assert.equal(run('show', ':app.py'), 'staged');
  assert.equal(await readFile(path.join(dir, 'app.py'), 'utf8'), 'not staged\n');
  assert.equal(run('for-each-ref'), '');
});

test('committed repositories retain HEAD, index, work files and local excludes; subdirectories are rejected', async (t) => {
  const { dir, run, put, create, preview, projects } = await fixture(t);
  run('init', '-q', '-b', 'original');
  run('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '--allow-empty', '-qm', 'test seed');
  const head = run('rev-parse', 'HEAD');
  await put('src/app.py', 'staged\n');
  run('add', '--', 'src/app.py');
  await put('src/app.py', 'unstaged\n');
  const metadata = async () => Promise.all(['index', 'config', 'info/exclude'].map((file) => readFile(path.join(dir, '.git', file))));
  const before = await metadata();
  for (const inspect of [() => projects.validateRepo(dir), preview, () => projects.prepareRepo({ repoPath: dir })]) {
    assert.equal((await inspect()).baseCommit, head);
    assert.deepEqual(await metadata(), before);
  }
  assert.equal((await create()).project.repo.baseCommit, head);
  const sub = path.join(dir, 'src');
  for (const action of [() => preview(sub), () => create({ repoPath: sub }), () => projects.validateRepo(sub)]) {
    await assert.rejects(action(), { code: 'repo_not_root' });
  }
  assert.equal(existsSync(path.join(sub, '.git')), false);
  assert.deepEqual(await metadata(), before);
  assert.equal(run('rev-parse', 'HEAD'), head);
  assert.equal(run('show', ':src/app.py'), 'staged');
  assert.equal(await readFile(path.join(dir, 'src/app.py'), 'utf8'), 'unstaged\n');
});

test('invalid, missing and corrupt paths are not created or repaired', async (t) => {
  const { dir, put, create, preview } = await fixture(t);
  const missing = path.join(dir, 'absent');
  await put('app.py', 'print(42)');
  for (const [repoPath, code] of [['relative', 'bad_path'], [missing, 'repo_not_found'], [path.join(dir, 'app.py'), 'bad_path']]) {
    await assert.rejects(preview(repoPath), { code });
    await assert.rejects(create({ repoPath }), { code });
  }
  assert.equal(existsSync(missing), false);
  await mkdir(path.join(dir, '.git'));
  await assert.rejects(create(), { code: 'git_failed' });
  assert.deepEqual(await readdir(path.join(dir, '.git')), []);
});

test('URL preview and direct create never clone or init; an explicit prepare still supports remote URLs', async (t) => {
  const { root, dir, run, create, preview, projects, calls } = await fixture(t);
  run('init', '-q', '-b', 'remote');
  run('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '--allow-empty', '-qm', 'remote seed');
  const url = pathToFileURL(dir).href;
  for (const repoPath of [url, 'https://example.invalid/repo.git', 'git@example.invalid:user/repo.git']) {
    await assert.rejects(preview(repoPath), { code: 'bad_path' });
    await assert.rejects(create({ repoPath }), { code: 'bad_path' });
  }
  assert.equal(calls.some((a) => a.includes('clone') || a.includes('init')), false);
  assert.equal(existsSync(path.join(root, 'cache')), false);
  const result = await projects.prepareRepo({ repoPath: url });
  assert.equal(result.prepared, 'remote-clone');
  assert.equal(result.baseCommit, run('rev-parse', 'HEAD'));
});

test('unborn HEAD with existing history, intent-to-add or an index lock is not overwritten', async (t) => {
  const { dir, run, put, preview, create } = await fixture(t);
  run('init', '-q', '-b', 'original');
  await put('.git/index.lock', 'other writer');
  await assert.rejects(create(), { code: 'repo_init_failed' });
  assert.equal(await readFile(path.join(dir, '.git/index.lock'), 'utf8'), 'other writer');
  await rm(path.join(dir, '.git/index.lock'));
  await put('new.py', 'pass\n');
  run('add', '-N', '--', 'new.py');
  await assert.rejects(preview(), { code: 'repo_index_not_empty' });
  await assert.rejects(create(), { code: 'repo_index_not_empty' });
  run('add', '--', 'new.py');
  run('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'existing history');
  const head = run('rev-parse', 'HEAD');
  run('switch', '--orphan', 'other');
  await assert.rejects(preview(), { code: 'no_commits' });
  await assert.rejects(create(), { code: 'no_commits' });
  assert.equal(run('for-each-ref', '--format=%(objectname)'), head);
});

test('an edit between inspection and staging never publishes changed bytes or a partial index', async (t) => {
  const { dir, run, put, create } = await fixture(t, { beforeGit(argv, repo) {
    if (argv.includes('add')) writeFileSync(path.join(repo, 'main.py'), 'changed = True\n');
  } });
  await put('main.py', 'initial = True\n');
  await assert.rejects(create(), { code: 'repo_init_failed' });
  assert.equal(run('for-each-ref'), '');
  assert.deepEqual((await readdir(path.join(dir, '.git'))).filter((f) => /^(index|metainfer-index)/.test(f)), []);
  assert.equal(await readFile(path.join(dir, 'main.py'), 'utf8'), 'changed = True\n');
});

test('hidden directories, private configuration, malformed nested Git roots and connection strings stay out of the baseline', async (t) => {
  const { run, put, create } = await fixture(t);
  await put('pkg/__init__.py', '');
  await put('pkg/mod.py', 'print(42)\n');
  await put('example.py', 'db = "postgres://name:example@db.invalid/data"\n');
  await put('service-account.txt', 'private data');
  await put('config.local.js', 'export default {};');
  await put('nested/.git/placeholder', 'corrupt');
  await put('nested/source.py', 'unrelated tree');
  await create();
  assert.deepEqual(run('ls-tree', '-r', '--name-only', 'HEAD').split('\n'), ['pkg/__init__.py', 'pkg/mod.py']);
});

test('missing Git gives installation and PATH guidance without attempting installation', async (t) => {
  const { dir, create, preview, calls } = await fixture(t, { missingGit: true });
  for (const action of [preview, create]) {
    await assert.rejects(action(), (e) => e.code === 'git_missing' && /安装|install/i.test(e.message) && /PATH/.test(e.message));
  }
  assert.equal(calls.every((a) => a.includes('--version')), true);
  assert.deepEqual(await readdir(dir), []);
});
