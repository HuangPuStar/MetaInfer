import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// Exercise only the source's pure view model. No DSH factory, UI or browser mock.
const source = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const client = unit => source('client-src/' + unit + '.js');
const dictionaries = ['zh', 'en'].map(lang => JSON.parse(source('locale/' + lang + '.json')).keys);
const [zh, en] = dictionaries.map(keys => (key, values = {}) => {
  assert.ok(Object.hasOwn(keys, key), `missing translation ${key}`);
  return keys[key].replace(/\{(\w+)\}/g, (_, name) => {
    assert.ok(Object.hasOwn(values, name), `missing ${name} for ${key}`);
    return values[name];
  });
});
const now = 1_800_000_000_000;
const owner = { projectName: '16-minimax_m2_5-w8a8', projectId: 'prj-a1b2c3d4', nodeId: 'n-0002', physicalDevices: [4], status: 'failed' };
const wait = { code: 'physical_devices_busy', nodeId: 'n-0001', since: now - 65 * 60000, retryAfter: now + 10000, physicalDevices: [4], owners: [owner], waitingCount: 1, runningCount: 0 };
const model = () => new Function(client('node-model') + '\n' + client('device-policy') + '\n' + client('hooks') +
  '\nreturn { deviceWaitView, projectIdentity, withDeviceWait, queueDeviceWait };')();

test('list, workspace and queue display the Host wait, including accessible project identity', () => {
  const row = client('projects').split('function ProjectRow(')[1];
  assert.ok(row.includes('deviceWaitView(') && row.includes('h(DeviceWaitNotice,'));
  assert.match(row, /'aria-label': [^\n]*identity[^\n]*wait/);
  assert.match(row, /'aria-label': [^\n]*landing.delete[^\n]*identity/);
  assert.ok(row.includes('rl-project-id'));
  assert.ok(client('workspace-toolbar').includes('rl-project-id'));
  assert.ok(client('workspace').includes('h(WorkspaceDeviceWait,'));
  const device = client('device-policy');
  assert.ok(device.includes("role: 'status'") && device.includes("'aria-live': 'off'"));
  assert.ok(client('styles').split('\n').some(line => line.includes('.rl-device-wait {') && line.includes('overflow-wrap: anywhere')));
  assert.ok(client('observability').includes('queueDeviceWait(rowWhy,'));
});

test('same-name projects stay distinguishable; show actual owner, not a running or retry claim', () => {
  const { deviceWaitView, projectIdentity } = model();
  const text = deviceWaitView(wait, zh, now).text;
  assert.ok(text.includes(`等待 GPU 4 · 已等 65 分钟 · 被 ${owner.projectName}（${owner.projectId}）占用`));
  assert.match(text, /n-0002.*已失败/);
  assert.doesNotMatch(text, /运行中|重试|自动释放/);
  assert.equal(projectIdentity(owner.projectName, 'prj-eeeeeeee', zh), owner.projectName + '（prj-eeeeeeee）');
  assert.equal(projectIdentity('', owner.projectId, zh), owner.projectId);
  const english = deviceWaitView(wait, en, now).text;
  assert.ok(english.includes(`Waiting for GPU 4 · Waited 65 min · Held by ${owner.projectName} (${owner.projectId})`));
  assert.match(english, /n-0002.*failed/);
  assert.doesNotMatch(english, /[\u4e00-\u9fff]/);
});

test('no false waits or fabricated time; missing owner degrades to a localized message', () => {
  const { deviceWaitView } = model();
  for (const value of [undefined, null, {}, { ...wait, code: 'capacity_full' }, { ...wait, waitingCount: 0 }]) {
    assert.equal(deviceWaitView(value, zh, now), null);
  }
  const fresh = { ...wait, since: now - 59999, owners: [] };
  assert.match(deviceWaitView(fresh, zh, now).text, /不足 1 分钟 · 占用项目未知/);
  assert.match(deviceWaitView(fresh, zh, now + 1).text, /已等 1 分钟/);
  assert.match(deviceWaitView({ ...fresh, owners: undefined }, en, now).text, /Holding project unknown/);
  for (const since of [0, now + 60000, NaN, null, 'bogus']) {
    const bad = { ...wait, since, owners: [null, {}, { ...owner, physicalDevices: [3] }] };
    assert.match(deviceWaitView(bad, zh, now).text, /等待 GPU 4 · 等待时长未知 · 占用项目未知/);
  }
});

test('multiple candidate cards, distinct holders and concurrent nodes are not a project-wide stop', () => {
  const { deviceWaitView } = model();
  const other = { ...owner, status: 'running', projectId: 'prj-aaaaaaaa', physicalDevices: [0, 9] };
  const mixed = { ...wait, physicalDevices: [0, 4], gpuCount: 1, owners: [owner, other], waitingCount: 2, runningCount: 3 };
  const text = deviceWaitView(mixed, zh, now).text;
  assert.match(text, /等待 GPU 0、4 中的 1 张/);
  assert.ok(text.includes(`GPU 4 被 ${owner.projectName}（${owner.projectId}）占用`));
  assert.ok(text.includes(`GPU 0 被 ${other.projectName}（${other.projectId}）占用`));
  assert.match(text, /n-0001/);
  assert.match(text, /2 个节点等卡/);
  assert.match(text, /3 个节点运行中/);
  assert.doesNotMatch(text, /GPU 9|已暂停|已停机/);
  assert.match(deviceWaitView({ ...mixed, gpuCount: 2 }, en, now).text, /Waiting for GPUs 0, 4 · Waited 65 min/);
});

test('unchanged and node deltas update independent lease changes; null clears, absent preserves legacy state', () => {
  const { withDeviceWait } = model();
  const snapshot = { project: { name: 'P' }, nodes: [], revision: 1 };
  assert.equal(withDeviceWait(snapshot, { deviceWait: null }), snapshot);
  const waiting = withDeviceWait(snapshot, { changed: [{ id: wait.nodeId }], deviceWait: wait });
  assert.equal(waiting.project.deviceWait, wait);
  assert.equal(waiting.nodes, snapshot.nodes);
  assert.equal(withDeviceWait(waiting, { unchanged: true }), waiting);
  assert.equal(withDeviceWait(waiting, { unchanged: true, deviceWait: structuredClone(wait) }), waiting);
  const released = withDeviceWait(waiting, { unchanged: true, deviceWait: null });
  assert.equal(released.project.deviceWait ?? null, null);
  assert.equal(waiting.project.deviceWait, wait);
  const hook = client('hooks');
  assert.ok(hook.includes('withDeviceWait(previous, delta)') && hook.includes('withDeviceWait(merged, delta)'));
});

test('queue localizes physical device reasons and never borrows owners from a different node', () => {
  const { queueDeviceWait } = model();
  const why = { code: wait.code, physicalDevices: [4], gpuCount: 1, since: wait.since, message: 'opaque reason' };
  assert.match(queueDeviceWait(why, wait.nodeId, wait, zh, now), /等待 GPU 4 · 已等 65 分钟 · 被 .*prj-a1b2c3d4/);
  const other = queueDeviceWait(why, 'n-9999', wait, en, now);
  assert.match(other, /Waiting for GPU 4 · Waited 65 min/);
  assert.doesNotMatch(other, /prj-a1b2c3d4|opaque reason/);
  assert.equal(queueDeviceWait({ code: 'ready' }, 'n-9999', wait, en, now), null);
  const unavailable = queueDeviceWait({ ...why, code: 'physical_devices_unavailable' }, wait.nodeId, wait, zh, now);
  assert.match(unavailable, /GPU 4 不可用/);
  assert.doesNotMatch(unavailable, /占用|prj-/);
});

test('only one visible list refresh per minute while waiting, no per-row or extra workspace requests', () => {
  const list = client('hooks').split('function useProjectWorkspace(')[0];
  assert.ok(list.includes('60000') && list.includes('deviceWait') && list.includes('visibilitychange'));
  assert.ok(list.includes('clearTimeout(') && list.includes('removeEventListener('));
  assert.ok(!client('projects').includes('api.listProjects('));
  assert.ok(!client('device-policy').includes('api.'));
});
