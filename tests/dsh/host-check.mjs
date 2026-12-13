// DSH-only integration checks. No production entry point imports this module.
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, realpath, readFile, writeFile } from 'node:fs/promises';
import { Script } from 'node:vm';

export const name = 'metainfer-dsh-check';
export const inject = ['metainferLab', 'tools', 'subprocess', 'profileContext', 'agentPresets'];
export function apply(ctx) {
  const exit = ctx.get('appExit');
  assert.equal(ctx.profileContext.name, 'headless');
  assert.equal(typeof exit, 'function');
  assert.equal(ctx.profileContext.home, process.env.METAINFER_CHECK_ROOT);
  void runChecks(ctx).then(() => exit(0), error => { console.error('DSH_CHECK FAILED', error); exit(1); });
}
async function runChecks(ctx) {
  await ctx.get('loader')?.await();
  const root = process.env.METAINFER_CHECK_ROOT;
  assert.match(root, /^\/tmp\/metainfer-dsh-check\.[A-Za-z0-9]{8}$/);
  assert.equal(await realpath(root), root);
  assert.equal(ctx.profileContext.name, 'headless');
  assert.equal(ctx.profileContext.home, root);
  assert.equal(process.env.DSH_HOME, root);
  assert.equal(process.env.METAINFER_LOCAL_BRIDGE_PROFILE, undefined);
  if (process.env.METAINFER_CHECK_SITE_PATCH === '1') {
    const { reviewPatch } = await import('./site-patch.mjs');
    await reviewPatch(ctx,root);
  }
  const service = ctx.metainferLab;
  const initial = await service.health();
  assert.equal(initial.version, '0.13.0');
  assert.equal(initial.executionModes.clusterEnabled, false);
  assert.equal(initial.executionModes.sandboxPool, 6);
  assert.equal(initial.executionModes.sandboxMaxPerNode, 4);
  assert.equal(initial.executionModes.devicePolicy, true);
  assert.equal(initial.executionModes.sandboxDeviceSelection, false);
  const preset = await ctx.agentPresets.resolve('lab-device-worker');
  assert.ok(preset && !preset.broken);
  assert.equal(initial.projects, 0);
  assert.equal((await service.getCluster()).enabled, false);
  const tool = ctx.tools.get('metainfer_lab');
  assert.ok(tool?.execute);
  assert.equal(initial.executionModes.defaultMode, 'opensandbox');
  const { createGitEngine } = await import('../../host/git-engine.js');
  const { requestForProject, isAutoGenerationCurrent } = await import('../../host/dispatch/project-request.js');
  const { resolveExecutionProfile } = await import('../../host/execution.js');
  const { formatLocalLeaseConstraint } = await import('../../host/runtime/merge.js');
  const git = createGitEngine(ctx);
  const repoPath = path.join(root, 'source');
  await mkdir(repoPath);
  async function run(...args) {
    const out = await git.runGit(['-C', repoPath, ...args], { cwd: repoPath, timeoutMs: 10000 });
    assert.equal(out.code, 0, `${args[0]}: ${out.stderr}`);
    return out.stdout.trim();
  }
  await run('init', '-b', 'main');
  await run('config', 'user.name', 'DSH test');
  await run('config', 'user.email', 'test@localhost');
  await run('commit', '-m', 'seed', '--allow-empty');
  const input = { name: 'DSH test', repoPath, brief: 'Isolated Host registration and routing', initialPrompt: 'Do not start this node. No compute tests.' };
  // Requests are constructed only, never submitted to an execution backend.
  const cluster = { enabled: true, fleetEnabled: true, placementMode: 'fleet', getStatus: () => ({ devices: [] }) };
  let fixture;
  for (const [mode, broker] of [['local','local-pool'], ['cluster','cluster'], ['opensandbox','sandbox-admission']]) {
    const { project, rootNode } = await service.createProject({ ...input, config: { executionMode: mode, resourcePools: {gpu: 6}, clusterPriority: 37 }, needs: { gpu: 1 } });
    assert.equal(project.config.executionMode, mode);
    assert.equal(rootNode.execution.sandboxProfile ?? null, mode === 'opensandbox' ? 'pclab27' : null);
    assert.equal(resolveExecutionProfile(project, { inheritExecution: rootNode.execution }).sandboxProfile, rootNode.execution.sandboxProfile);
    const req = requestForProject(project, rootNode, cluster);
    assert.equal(req.brokerId, broker);
    if (mode === 'cluster') {
      assert.equal(req.placement, 'fleet'); assert.equal(req.coordinatorPriority, 37);
      assert.throws(() => requestForProject(project, rootNode, { enabled: false }), /not enabled/);
    }
    if (mode === 'local') fixture = { project, rootNode };
    if (mode === 'opensandbox') {
      await assert.rejects(service.updateNode(project.id, rootNode.id, { needs: { gpu: 5 } }), /OpenSandbox/);
      await assert.rejects(service.updateNode(project.id, rootNode.id, { timeboxMinutes: 119 }), /118/);
    }
    const page = await service.agentTool({ action: 'nodes_page', projectId: project.id, limit: 1 });
    assert.equal(page.hasMore, false); assert.equal(page.nextCursor, null);
    await assert.rejects(service.updateProject(project.id, { config: { executionMode: 'other' } }));
    await service.updateProject(project.id, { config: { maxRunningNodes: 2 } });
    assert.equal((await service.getState(project.id)).project.config.executionMode, mode);
    const tail = await service.getEvents(project.id, 0, { limit: 1, tail: true });
    assert.equal(tail.events.at(-1).seq, tail.next);
    const replay = await service.getReplay(project.id, { limit: 1 });
    assert.equal(replay.eventHasMore, true);
  }
  assert.equal(isAutoGenerationCurrent({mode:'manual'}, 123), false);
  assert.equal(isAutoGenerationCurrent({mode:'manual'}, null), true);
  assert.match(formatLocalLeaseConstraint({lease:{machineId:'test',deviceIds:['test:5']}}), /CUDA_VISIBLE_DEVICES=5 /);
  await assert.rejects(service.createProject({ ...input, config: { executionMode:'opensandbox', resourcePools:{gpu:6} }, needs:{gpu:6} }), /OpenSandbox/);
  await assert.rejects(service.createProject({ ...input, config: { executionMode:'local', resourcePools:{gpu:2} }, needs:{gpu:2,machines:2} }), /multiple machines/);
  const policy = {allowedPhysicalDevices:[5],physicalDevices:[5]};
  const pinned = await service.createProject({...input,config:{executionMode:'local',resourcePools:{gpu:2},devicePolicy:policy},needs:{gpu:1}});
  assert.deepEqual(pinned.project.config.devicePolicy,policy);
  await assert.rejects(service.updateNode(pinned.project.id,pinned.rootNode.id,{needs:{gpu:2}}), {code:'device_policy_invalid'});
  await assert.rejects(service.updateProject(pinned.project.id,{config:{devicePolicy:{physicalDevices:[5,5]}}}),{code:'device_policy_invalid'});
  assert.deepEqual((await service.updateProject(pinned.project.id,{config:{maxRunningNodes:2}})).project.config.devicePolicy,policy);
  assert.equal((await service.updateProject(pinned.project.id,{config:{devicePolicy:null}})).project.config.devicePolicy,null);
  assert.equal((await service.health()).projects,4);
  const draft = await service.startIntake({ schema: { fields: Object.entries(input).map(([id, value]) => ({
    id, type: 'text', path: id, required: true, default: value,
  })) } });
  const confirmed = await service.confirmIntake(draft.intakeId, { start: false,
    config: { executionMode: 'local', resourcePools: { gpu: 0 } }, needs: { gpu: 0 } });
  assert.equal(confirmed.started, false);
  assert.equal(confirmed.project.config.executionMode, 'local');
  assert.equal(confirmed.project.config.resourcePools.gpu, 0);
  assert.equal(confirmed.rootNode.execution.sandboxProfile, undefined);
  await assert.rejects(service.updateProject(confirmed.project.id, {config:{executionMode:'cluster'}}), /fixed at project creation/);
  const legacy = await service.createProject(input);
  assert.equal(legacy.rootNode.execution.sandboxProfile, 'pclab27');
  // A zero-GPU preflight in this empty DSH home must stop before there is a
  // transport, agent, worktree or binding. The route cannot fall back to Local.
  assert.equal(legacy.rootNode.needs?.gpu ?? 0, 0);
  assert.ok(!ctx.tools.get('ssh_exec'));
  const guarded = await service.startNode(legacy.project.id, legacy.rootNode.id);
  assert.equal(guarded.startOutcome.code, 'PREFLIGHT_BLOCKED');
  assert.equal(guarded.node.sandbox, undefined);
  assert.equal(guarded.node.resourceWait.backend, 'opensandbox-guard');
  const explicit = await service.createProject({ ...input, config: {executionMode: 'local', execution: {defaultProfile:'dsh'}} });
  const patched = await service.updateProject(explicit.project.id, {config:{maxNodes:20}});
  assert.equal(patched.project.config.execution.defaultProfile, 'dsh');
  const { createLabService } = await import('../../host/lab-service.js');
  const parent = fixture.rootNode, sample = fixture.project;
  const child = { ...parent, id:'n-0002', parentId:parent.id, status:'failed', currentAttempt:1,
    error:{code:'SANDBOX_INPUT',message:'fixture'},timestamps:{completedAt:1234} };
  const dag = createLabService({ ctx, git, store: {getProject: () => sample, listNodes: () => [parent, child], countNodes: () => 2} });
  const read = (action, rest = {}) => dag.agentTool({ action, projectId: sample.id, ...rest });
  const compact = await read('nodes_page', {limit:2});
  assert.deepEqual(compact.nodes[1].parentIds, [parent.id]); assert.equal(compact.hasMore, false);
  const walk = await read('dag_walk', {from:child.id,direction:'ancestors',depth:1});
  assert.equal(walk.direction,'up'); assert.equal(walk.nodes.length,2);
  assert.equal((await read('dag_query', {filter:{status:'failed'}})).nodes.length,1);
  const failed = (await read('status_facts')).recentFailures[0];
  assert.equal(failed.errorCode,'SANDBOX_INPUT'); assert.equal(failed.attempts,1); assert.equal(failed.finishedAt,1234);
  console.log('DSH_CHECK routing, wizard intake, caps, DAG, metadata, pagination and validation OK');

  // A new repository under our own ephemeral DSH home only. Simulate the
  // committed deletion epoch without any call to a live project's delete API.
  const { project, rootNode } = structuredClone(fixture);
  assert.equal(await realpath(project.repo.path), repoPath);
  assert.ok(rootNode.git.worktreePath.startsWith(`${root}/`));
  await git.ensureWorktree(project, rootNode);
  // Opt-in: check the private Linux device namespace, not a training job.
  // No other ordinal is probed, bound or opened. The default suite stays CPU only.
  if (process.env.METAINFER_CHECK_CARD5 === '1') {
    const { createDeviceLedger } = await import('../../host/dispatch/physical-devices.js');
    const { deviceCommand } = await import('../../host/dispatch/device-worker.js');
    const ledger = createDeviceLedger();
    const request = requestForProject(pinned.project,pinned.rootNode,cluster);
    const allocation = ledger.reserve(request,'check-5');
    assert.equal(allocation.ok,true);
    assert.deepEqual(allocation.fields.physicalDevices,[5]);
    const device = allocation.fields.physicalInventory[0];
    assert.equal(device.file,'/dev/dri/renderD133'); assert.equal(device.bdf,'0000:b5:00.0');
    const argv = deviceCommand(rootNode.git.worktreePath,[device],
      `python3 -I -B -c 'import os,stat; assert os.listdir("/dev/dri")==["renderD133"]; assert stat.S_ISCHR(os.stat("/dev/dri/renderD133").st_mode); print("only-renderD133")'`);
    assert.deepEqual(argv.filter(s=>s.startsWith('/dev/dri/render')), [device.file,device.file]);
    const probe = ctx.subprocess.spawn({argv,cwd:rootNode.git.worktreePath,graceMs:1000,signal:AbortSignal.timeout(10000),
      stdio:{stdin:'ignore',stdout:{maxBytes:1024},stderr:{maxBytes:1024}}});
    const result=await probe.done;
    assert.equal(result.exitCode,0,probe.collected.stderr.readFrom(0).text);
    assert.equal(probe.collected.stdout.readFrom(0).text.trim(),'only-renderD133');
    ledger.release('check-5');
    console.log('DSH_CHECK physical 5 namespace: only renderD133; no computation');
  }
  const seal = `dshex-sealed/${project.id}/${rootNode.id}`;
  await writeFile(path.join(rootNode.git.worktreePath, 'result.txt'), 'fixture\n', {flag:'wx'});
  const committed = await git.commitWorktree(project, rootNode, `dshex(${rootNode.id}): check project cleanup`);
  assert.ok(committed.committed);
  rootNode.git.headCommit = committed.head;
  assert.notEqual(committed.head, await run('rev-parse', 'HEAD'));
  await git.tagCommit(repoPath, seal, rootNode.git.headCommit);
  rootNode.timestamps.sealedAt = Date.now();
  await run('tag', 'keep-me');
  await run('branch', 'unrelated');
  let epoch = 0;
  const store = { projectEpochOf: () => epoch, getProject: () => epoch ? null : project,
    listProjects: () => epoch ? [] : [project], tryAcquireCleanupPath: () => ({ok:true,release(){}}), hasActivePathClaim: () => false };
  const plan = await git.prepareProjectRefCleanup(project, [rootNode], store);
  epoch++;
  const target = {worktreePath:rootNode.git.worktreePath, branch:rootNode.git.branch, expectedHead:rootNode.git.headCommit};
  assert.ok(await plan.canRemoveWorktree(target));
  assert.ok(await git.removeWorktree(repoPath, target.worktreePath, { cleanOnly:true, expectedBranch:target.branch, expectedHead:target.expectedHead }));
  const result = await plan.apply(new Set([target.worktreePath]));
  assert.deepEqual(result.warnings, []);
  assert.equal(result.deleted.length, 2);
  assert.deepEqual((await run('for-each-ref','--format=%(refname)')).split('\n'), ['refs/heads/main','refs/heads/unrelated','refs/tags/keep-me']);
  console.log('DSH_CHECK isolated git worktree, branch and tag cleanup OK');
  const client = await readFile(new URL('../../client.js', import.meta.url), 'utf8');
  new Script(client, {filename:'client.js'}); // Parse only; no mock browser or UI.
  for (const lang of ['en','zh']) JSON.parse(await readFile(new URL(`../../locale/${lang}.json`,import.meta.url),'utf8'));
  // Exercise only pure input validators inside the DSH test host, no fake UI.
  const validators = await Promise.all(['device-policy','execution-choice'].map(name=>readFile(new URL(`../../client-src/${name}.js`,import.meta.url),'utf8')));
  const rules = new Script(validators.join('\n')+'\n;({readDevicePolicy,deviceDemandIssue})').runInNewContext({}, {timeout:1000});
  const physical = {executionMode:'local',allowedPhysicalDevicesInput:'4，5',physicalDevicesInput:'5',nodeGpu:1};
  assert.equal(JSON.stringify(rules.readDevicePolicy(physical,initial.executionModes).policy),JSON.stringify({allowedPhysicalDevices:[4,5],physicalDevices:[5]}));
  assert.equal(rules.readDevicePolicy({...physical,physicalDevicesInput:'5,5'},initial.executionModes).issue,'device.invalid');
  assert.equal(rules.readDevicePolicy({...physical,physicalDevicesInput:'6'},initial.executionModes).issue,'device.subset');
  assert.equal(rules.readDevicePolicy({...physical,executionMode:'opensandbox'},initial.executionModes).issue,'device.sandboxUnsupported');
  assert.equal(rules.deviceDemandIssue({physicalDevices:[5]},2,1),'device.count');
  console.log('DSH_CHECK UI policy validation and capabilities OK');
  assert.equal((await service.health()).writes.unpermitted, 0);
  // In-process only. No `node --test` or additional child plugin host.
  const { cases } = await import('./cases.mjs');
  await import('../project-refs.test.mjs');
  await import('../cluster-queue-resume.test.mjs');
  await import('../sandbox-runtime/lifecycle.test.mjs');
  await import('./lifecycle-core.mjs');
  await import('./devices.mjs');
  assert.ok(cases.length >= 65);
  for (const {name, run} of cases) {
    const cleanup = [];
    try { await run({ after(fn) { cleanup.push(fn); } }); }
    catch (error) { console.error(`DSH_CHECK ${name}`); throw error; }
    finally { for (const fn of cleanup.reverse()) await fn(); }
  }
  console.log('DSH_CHECK in-process regressions passed:', cases.length);
  console.log('DSH_CHECK PASS');
}
