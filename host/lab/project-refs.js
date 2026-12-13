/** Opt-in project deletion: Git reads and CAS writes use the Host's GitEngine only. */
import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';

const PROJECT = /^prj-[0-9a-f]{8}$/;
const NODE = /^n-(?:[0-9]{4}|[1-9][0-9]{4,})$/;
const HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const digest = text => createHash('sha256').update(text).digest('hex');
const validNode = id => typeof id === 'string' && NODE.test(id) && id !== 'n-0000' && Number.isSafeInteger(Number(id.slice(2)));
const validHash = oid => typeof oid === 'string' && HASH.test(oid) && !/^0+$/.test(oid);
const branchName = (id, node) => `dshex/${id}/${node}`;

// Persist a creation receipt in Git's own reflog, NOT in a user-editable project
// setting. The branch fallback (attach an existing ref) never gets this stamp.
// Only the creation subprocess receives this identity; commit authors are unchanged.
export function refCreationEnv(ref, oid, generation = '') {
  const token = digest(JSON.stringify([ref, oid, generation]));
  return { GIT_COMMITTER_NAME: 'MetaInfer Research Lab', GIT_COMMITTER_EMAIL: `metainfer+${token}@localhost` };
}

export function managedBranchEnv(project, node, branch, base) {
  if (!PROJECT.test(project?.id) || !validNode(node?.id) || node.projectId !== project.id
    || branch !== branchName(project.id, node.id) || !project.controllerSessionId) return null;
  return refCreationEnv(`refs/heads/${branch}`, base, project.controllerSessionId);
}

export function managedTagEnv(tag, head) {
  const [prefix, projectId, nodeId, ...rest] = tag.split('/');
  if (prefix !== 'dshex-sealed' || rest.length || !PROJECT.test(projectId) || !validNode(nodeId) || !validHash(head)) return null;
  return refCreationEnv(`refs/tags/${tag}`, head);
}

function protect(set, name) {
  if (!name) return;
  for (const prefix of ['', 'refs/', 'refs/heads/', 'refs/tags/']) set.add(`${prefix}${name}`.toLowerCase());
}

// Treat live records AND unacknowledged redo as claims. Across repositories a
// false positive costs only a retained ref; guessing that two paths differ risks data loss.
function protectedByStore(store, projectId, epoch, deleted) {
  if (store.projectEpochOf(projectId) !== epoch || (deleted && store.getProject(projectId))) {
    throw new Error('项目已重建或代际发生变化');
  }
  const names = new Set();
  const repo = r => { protect(names, r?.baseBranch); protect(names, r?.defaultBranch); };
  const node = n => {
    protect(names, n?.git?.branch); protect(names, n?.git?.baseBranch);
    protect(names, n?.git?.tag); protect(names, n?.git?.sealTag);
  };
  for (const p of store.listProjects()) {
    if (p.id === projectId) {
      if (deleted) throw new Error('项目已重建');
      continue;
    }
    repo(p.repo);
    for (const n of store.listNodes(p.id, { includeArchived: true })) node(n);
    for (const event of store.readEventsAfter(p.id, p.counters?.eventSeq ?? 0)) {
      for (const effect of event.effects ?? []) {
        if (effect.op === 'project.merge') repo(effect.set?.repo);
        if (effect.op === 'node.put') node(effect.node);
        if (effect.op === 'node.merge') node(effect.set);
      }
    }
  }
  return names;
}

const LOG_FORMAT = '--format=%H%x00%ge%x00%gD%x00%gs';

// %gD with --date=unix works with the files-based reflog in Git 2.34.
// The timestamp is the ref update time, NOT the underlying commit's date.
function reflogRows(text) {
  if (!text || text.includes('\ufffd')) return [];
  return text.split(/\r?\n/).reverse().map(line => {
    const [oid, email, selector, action, ...rest] = line.split('\0');
    const at = Number(selector?.match(/@\{(\d+)\}$/)?.[1]);
    if (!validHash(oid) || !Number.isSafeInteger(at) || at <= 0 || action === undefined || rest.length) {
      throw new Error('无法可靠读取 Git 引用历史');
    }
    return { oid, email, at, action };
  });
}

// A persisted node name is not evidence of a launch. Require a complete chain
// of acknowledged Host node.put events from the *same* execution attempts.
// This is read only during preflight, before the kernel removes the journal.
function legacyLifecycle(store, id, record, log) {
  const reject = () => { throw new Error('缺少与旧版分支创建时间及提交记录吻合的 Host 执行证据'); };
  if (!['completed', 'failed', 'cancelled'].includes(record.status) || !record.persistedHead
    || !record.session || !Number.isSafeInteger(record.attempt) || record.attempt < 1 || record.attempt > 256
    || typeof store.queryEvents !== 'function') reject();
  const events = store.queryEvents(id, {
    types: ['node/started', 'node/completed', 'node/failed', 'node/cancelled', 'node/sandbox_queued'],
    nodeId: record.nodeId, includeLegacy: true, limit: 513, order: 'asc',
  });
  if (!Array.isArray(events) || events.length !== record.attempt * 2) reject();
  const windows = [];
  let first, last;
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i];
    const effect = event.effects?.find(e => e.op === 'node.put' && e.nodeId === record.nodeId);
    const node = effect?.node;
    const attempt = node?.attempts?.at(-1);
    const index = Math.floor(i / 2) + 1;
    if (event.projectId !== id || event.nodeId !== record.nodeId || event.actor?.kind !== 'system'
      || !['host-runtime', 'sandbox-runtime'].includes(event.actor.id) || !Number.isSafeInteger(event.at)
      || !Number.isSafeInteger(event.seq) || (i && event.seq <= events[i - 1].seq)
      || node?.id !== record.nodeId || node.projectId !== id || node.timestamps?.createdAt !== record.created
      || node.git?.branch !== branchName(id, record.nodeId) || node.git.baseCommit !== record.base
      || node.git.worktreePath !== record.worktree || node.currentAttempt !== index
      || (attempt?.index ?? attempt?.attempt) !== index || !node.sessionId || attempt.sessionId !== node.sessionId
      || !Number.isSafeInteger(attempt.startedAt) || attempt.startedAt < record.created) reject();
    if (i % 2 === 0) {
      if (event.type !== 'node/started' || node.status !== 'running' || attempt.endedAt || event.at < attempt.startedAt) reject();
      first = node;
    } else {
      const end = event.type === 'node/sandbox_queued' ? 'planned' : event.type.slice('node/'.length);
      if (end === 'started' || node.status !== end || attempt.status !== end || first.sessionId !== node.sessionId
        || first.attempts.at(-1).startedAt !== attempt.startedAt || event.actor.id !== events[i - 1].actor.id
        || !Number.isSafeInteger(attempt.endedAt) || attempt.endedAt < events[i - 1].at || attempt.endedAt > event.at) reject();
      windows.push({ start: Math.floor(events[i - 1].at / 1000), end: Math.floor(attempt.endedAt / 1000) });
      last = node;
    }
  }
  if (last.status !== record.status || last.sessionId !== record.session || last.git.headCommit !== record.oid
    || log[0].at < windows[0].start || log[0].at > Math.min(windows[0].end, windows[0].start + 60)
    || log.some(row => !windows.some(w => row.at >= w.start && row.at <= w.end))) reject();
}

/**
 * Capture only present, provably owned direct refs under the authorized project
 * lock. The returned closure cannot be given a ref, repo or OID by the caller.
 * No ref is mutated until AFTER successful kernel deletion and worktree cleanup.
 */
export async function planProjectRefs(project, nodes, { store, runGit, resolveDir, normalize, listWorktrees, verifyWorktree, statDir = stat }) {
  const id = project.id;
  const repo = { ...project.repo };
  const report = { deleted: [], kept: [], warnings: [] };
  const candidates = new Map();
  const keep = (ref, reason) => {
    candidates.delete(ref);
    report.kept.push(ref);
    report.warnings.push(`${ref}：${reason}`);
  };
  const generation = project.controllerSessionId;
  if (typeof id !== 'string' || !PROJECT.test(id) || typeof repo.baseBranch !== 'string' || !repo.baseBranch.trim() || !validHash(repo.baseCommit)
    || ![repo.path, repo.gitDir, repo.worktreeRoot].every(v => typeof v === 'string' && path.isAbsolute(v))
    || typeof generation !== 'string' || !generation || !Number.isSafeInteger(project.createdAt)) throw new Error('缺少可信的项目或仓库记录');
  const epoch = store.projectEpochOf(id);
  if (!Number.isSafeInteger(epoch)) throw new Error('无法验证项目代际');
  const root = await resolveDir(repo.path);
  const gitDir = await resolveDir(repo.gitDir);
  const same = (a, b) => normalize(a) === normalize(b);
  const branchPrefix = `refs/heads/dshex/${id}/`;
  const tagPrefix = `refs/tags/dshex-sealed/${id}/`;
  const expected = new Map();
  for (const n of nodes) {
    if (n.projectId !== id || !validNode(n.id) || n.git?.branch !== branchName(id, n.id)
      || !validHash(n.git.baseCommit) || !Number.isSafeInteger(n.timestamps?.createdAt)
      || n.git.worktreePath !== path.join(repo.worktreeRoot, n.id)) continue;
    const branch = `${branchPrefix}${n.id}`;
    const tag = `${tagPrefix}${n.id}`;
    const common = { nodeId: n.id, base: n.git.baseCommit, worktree: n.git.worktreePath,
      created: Math.max(project.createdAt, n.timestamps.createdAt), branch,
      status: n.status, session: n.sessionId, attempt: n.currentAttempt, persistedHead: validHash(n.git.headCommit) };
    const head = n.git.headCommit ?? n.git.baseCommit;
    if (validHash(head)) expected.set(branch, { ...common, oid: head, tag: false });
    if (validHash(n.git.headCommit) && Number.isSafeInteger(n.timestamps.sealedAt)
      && n.timestamps.sealedAt >= common.created) expected.set(tag, { ...common, oid: head, tag: true });
  }

  async function git(args, { probe = false, optional = false, worktree = null } = {}) {
    const cwd = worktree ?? root;
    const command = ['-C', cwd, '--no-replace-objects', '-c', 'core.hooksPath=/dev/null'];
    if (!probe && !worktree) command.push(`--git-dir=${gitDir}`, `--work-tree=${root}`);
    const out = await runGit([...command, ...args], { cwd, env: { LC_ALL: 'C', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' } });
    if (out.timedOut || out.truncated || out.stderr?.trim() || (out.code !== 0 && !(optional && out.code === 1))) {
      throw new Error(`Git ${args[0]} 未能安全完成（${out.timedOut ? 'timeout' : out.truncated ? 'truncated' : out.code ?? 'unknown'}）`);
    }
    return out.stdout.replace(/\r?\n$/, '');
  }

  async function identity() {
    if (['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_OBJECT_DIRECTORY'].some(k => process.env[k])) {
      throw new Error('Git 仓库环境被重定向');
    }
    const paths = (await git(['rev-parse', '--show-toplevel', '--absolute-git-dir', '--path-format=absolute', '--git-common-dir'], { probe: true })).split(/\r?\n/);
    if (paths.length !== 3 || !paths.every(p => path.isAbsolute(p) && !p.includes('\ufffd'))
      || !same(await resolveDir(paths[0]), root) || !same(await resolveDir(paths[1]), gitDir)
      || !same(await resolveDir(repo.path), root) || !same(await resolveDir(repo.gitDir), gitDir)) throw new Error('仓库路径与持久化记录不匹配');
    const common = await resolveDir(paths[2]);
    const fingerprints = await Promise.all([root, gitDir, common].map(async p => {
      const info = await stat(p, { bigint: true });
      if (!info.isDirectory() || !info.ino) throw new Error('无法识别 Git 目录');
      return `${info.dev}:${info.ino}`;
    }));
    return { common, key: JSON.stringify([root, gitDir, common, ...fingerprints]) };
  }

  const pinned = await identity();
  async function inventory(deleted) {
    if ((await identity()).key !== pinned.key) throw new Error('仓库在清理期间发生变化');
    const names = protectedByStore(store, id, epoch + Number(deleted), deleted);
    protect(names, repo.baseBranch); protect(names, repo.defaultBranch);
    protect(names, await git(['config', '--get', 'init.defaultBranch'], { optional: true }));
    const worktrees = await listWorktrees(root);
    if (!worktrees.length || worktrees.some(w => !w.path || (!w.branch && !w.detached))) throw new Error('无法确认工作树占用情况');
    const output = await git(['for-each-ref', '--format=%(refname)%00%(objectname)%00%(objecttype)%00%(symref)%00%(upstream)%00%(if)%(worktreepath)%(then)busy%(end)']);
    const refs = new Map();
    for (const line of output.split(/\r?\n/).filter(Boolean)) {
      const fields = line.split('\0');
      const [name, oid, type, symref, upstream, busy] = fields;
      if (fields.length !== 6 || !name.startsWith('refs/') || !validHash(oid) || name.includes('\ufffd')) throw new Error('引用清单不完整');
      if (symref) protect(names, symref);
      if (upstream) protect(names, upstream);
      if (name.startsWith('refs/remotes/') && name.endsWith('/HEAD')) {
        const prefix = name.slice(0, -4);
        if (symref.startsWith(prefix)) protect(names, symref.slice(prefix.length));
      }
      if (name.startsWith(branchPrefix) || name.startsWith(tagPrefix)) refs.set(name, { name, oid, type, symref, upstream, busy });
    }
    return { refs, worktrees, names };
  }

  const readLog = (ref, worktree = null) => git(['reflog', 'show', '--date=unix', LOG_FORMAT, ref, '--'], { worktree });

  // Before stamps existed, an old project could also attach an already existing
  // branch. Require independent evidence from *both* Git reflogs, the real linked
  // checkout, the object graph, and the Host journal. Never infer ownership from
  // a matching prefix, a worktree path, a seal event or the final OID alone.
  async function legacyTreeProof(record, log) {
    const reject = () => { throw new Error('旧分支缺少与本项目工作树和提交链一致的创建证据'); };
    if (typeof verifyWorktree !== 'function' || typeof store.worktreeRootFor !== 'function'
      || !same(store.worktreeRootFor(id), repo.worktreeRoot) || !log[0].email
      || log[0].email.startsWith('metainfer+') || log[0].action !== `branch: Created from ${record.base}`) reject();
    const tree = await resolveDir(record.worktree);
    const expected = path.join(await resolveDir(repo.worktreeRoot), record.nodeId);
    if (!same(tree, expected) || !same(tree, record.worktree)) reject();
    const managed = await verifyWorktree({ id, repo }, { id: record.nodeId, projectId: id,
      git: { branch: branchName(id, record.nodeId), worktreePath: tree } });
    if (!same(managed, tree)) reject();
    const dir = await statDir(tree, { bigint: true });
    if (!dir.isDirectory() || !dir.ino) reject();
    const head = reflogRows(await readLog('HEAD', tree));
    if (!head.length || head[0].oid !== record.base || head[0].email !== log[0].email
      || head[0].at < log[0].at || head[0].at > log[0].at + 5
      || !['', 'reset: moving to HEAD'].includes(head[0].action) || head.at(-1).oid !== record.oid) reject();
    const commits = rows => rows.filter((row, i) => i && !(row.action === 'reset: moving to HEAD' && row.oid === rows[i - 1].oid));
    const chain = commits(log);
    if (JSON.stringify(commits(head)) !== JSON.stringify(chain)) reject();
    if (chain.length) {
      const history = await git(['log', '--first-parent', `--max-count=${chain.length}`, '--format=%H%x00%P%x00%ct%x00%s', record.oid, '--']);
      const rows = history.split(/\r?\n/).reverse();
      if (rows.length !== chain.length) reject();
      for (const [i, row] of rows.entries()) {
        const [oid, parents, time, subject, ...extra] = row.split('\0');
        if (extra.length || oid !== chain[i].oid || parents?.split(' ')[0] !== (chain[i - 1]?.oid ?? record.base)
          || !Number.isSafeInteger(Number(time)) || Math.abs(Number(time) - chain[i].at) > 2
          || subject !== chain[i].action.replace(/^commit(?: \(merge\))?: /, '')) reject();
      }
    } else if (record.oid !== record.base || record.status !== 'completed') reject();
    return digest(`${dir.dev}:${dir.ino}:${JSON.stringify(head)}`);
  }

  async function prove(ref, snapshot, after, initial = null) {
    const row = snapshot.refs.get(ref);
    const record = expected.get(ref);
    if (!record) throw new Error('无匹配的持久化节点或封存记录');
    if (!row || row.oid !== record.oid || row.type !== 'commit' || row.symref || row.upstream) throw new Error('引用已变化、为间接引用或已关联上游');
    if (snapshot.names.has(ref.toLowerCase())) throw new Error('默认分支、基线、别名或其他项目仍在使用');
    const users = snapshot.worktrees.filter(w => w.branch?.toLowerCase() === ref.toLowerCase());
    let checkout = null;
    if (users.length || row.busy) {
      if (after || record.tag || users.length !== 1 || users[0].isMain || users[0].prunable || users[0].locked
        || users[0].branch !== ref || users[0].head !== row.oid || !same(await resolveDir(users[0].path), await resolveDir(record.worktree))) {
        throw new Error('分支正在其他工作树中使用，或工作树状态不明');
      }
      checkout = record.worktree;
    }
    const log = reflogRows(await readLog(ref));
    const base = record.tag ? record.oid : record.base;
    const marker = refCreationEnv(ref, base, record.tag ? '' : generation);
    const stamped = log[0]?.email === marker.GIT_COMMITTER_EMAIL;
    // Old sealParent swallowed tag failures but ALWAYS persisted node/sealed.
    // A lightweight tag without a receipt has no reliable creation evidence.
    if (record.tag && (!stamped || log.length !== 1)) throw new Error('旧版封存事件无法证明建签成功，或标签已改写');
    if (!log.length || log[0].at < Math.floor(record.created / 1000) || log[0].oid !== base || log.at(-1).oid !== row.oid) {
      throw new Error('引用创建时间、基线或最终提交与持久化记录不匹配');
    }
    for (let i = 1; i < log.length; i += 1) {
      const { oid, at, action } = log[i];
      if (at < log[i - 1].at) throw new Error('引用时间顺序异常');
      if (action === 'reset: moving to HEAD' && log[i - 1].oid === oid) continue;
      const subject = action.match(/^commit(?: \(merge\))?: (?:dshex|sandbox|wip)\((n-\d+)\): /);
      if (subject?.[1] !== record.nodeId) throw new Error('分支包含非本节点提交或手动移动记录');
    }
    const signature = digest(JSON.stringify(log));
    if (initial && (initial.oid !== row.oid || initial.signature !== signature)) throw new Error('预检后引用发生变化');
    let legacy = null;
    if (!stamped) {
      if (after) {
        // The Host journal and worktree have already been removed. Only consume
        // the exact preflight proof checked a second time just before removal.
        if (!initial?.legacy || !initial.checked) throw new Error('旧分支的工作树移除凭据不完整');
        legacy = initial.legacy;
      } else {
        if (!checkout) throw new Error('旧分支没有本项目已注册的原工作树');
        if (!initial) legacyLifecycle(store, id, record, log);
        legacy = await legacyTreeProof(record, log);
        if (initial && initial.legacy !== legacy) throw new Error('预检后受管工作树身份或 HEAD 发生变化');
      }
    }
    return { oid: row.oid, checkout, signature, legacy };
  }

  const before = await inventory(false);
  for (const ref of before.refs.keys()) {
    try { candidates.set(ref, await prove(ref, before, false)); }
    catch (error) { keep(ref, error.message); }
  }

  // The tag API knows only a ref and a commit. Require the paired branch's
  // controller-session stamp as independent evidence of this project generation.
  for (const ref of candidates.keys()) {
    const record = expected.get(ref);
    if (record.tag && !candidates.has(record.branch)) keep(ref, '无法确认封存标签对应分支的项目代际');
  }

  async function apply(removedPaths) {
    if (!candidates.size) return report;
    const guard = store.tryAcquireCleanupPath(pinned.common, { kind: 'worktree' });
    if (!guard?.ok) throw new Error('Git 目录存在并发写入，未清理引用');
    try {
      const deletedBranches = new Set();
      const ordered = [...candidates].sort(([a], [b]) => Number(expected.get(a).tag) - Number(expected.get(b).tag));
      for (const [ref, initial] of ordered) {
        try {
          const record = expected.get(ref);
          if (record.tag && !deletedBranches.has(record.branch)) throw new Error('关联分支未删除，保留封存标签');
          if (initial.checkout && (!initial.checked || !removedPaths.has(initial.checkout))) throw new Error('本次未能安全移除原工作树');
          const current = await inventory(true);
          await prove(ref, current, true, initial);
          if ((await identity()).key !== pinned.key) throw new Error('仓库身份发生变化');
          const latest = await listWorktrees(root);
          if (!latest.length || latest.some(w => !w.path || (!w.branch && !w.detached) || w.branch?.toLowerCase() === ref.toLowerCase())
            || store.hasActivePathClaim(pinned.common, { kind: 'worktree' })
            || protectedByStore(store, id, epoch + 1, true).has(ref.toLowerCase())) throw new Error('工作树或项目所有权发生变化');
          // Always name one direct local ref, and pass its original raw OID as
          // the compare-and-swap guard. No branch -D, wildcard or remote command.
          await git(['update-ref', '--no-deref', '-d', ref, initial.oid]);
          candidates.delete(ref);
          if (!record.tag) deletedBranches.add(ref);
          report.deleted.push(ref);
        } catch (error) { keep(ref, error.message); }
      }
    } finally { guard.release(); }
    return report;
  }
  function abort(reason) {
    for (const ref of candidates.keys()) keep(ref, reason);
    if (!report.warnings.length) report.warnings.push(reason);
    return report;
  }
  async function canRemoveWorktree(target) {
    const ref = `refs/heads/${target.branch}`;
    const initial = candidates.get(ref);
    if (!initial?.checkout || initial.checkout !== target.worktreePath || initial.oid !== target.expectedHead) return false;
    try {
      const latest = await prove(ref, await inventory(true), false, initial);
      if (latest.checkout !== initial.checkout || (await identity()).key !== pinned.key
        || protectedByStore(store, id, epoch + 1, true).has(ref.toLowerCase())) throw new Error('原工作树或项目归属已改变');
      initial.checked = true;
      return true;
    } catch (error) {
      keep(ref, error.message);
      return false;
    }
  }
  return { apply, abort, canRemoveWorktree };
}
