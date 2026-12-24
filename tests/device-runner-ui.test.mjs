import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createIntake } from '../host/lab/intake.js';
import { normalizeConfig } from '../host/lab/config.js';
import { resolveExecutionProfile, validateExecutionDemand } from '../host/execution.js';

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8');
let factory;
const window = { __METAINFER_TEST__: true, __ModuleLoader__: { load: entry => { factory = entry.factory; } } };
runInNewContext(source, { window, URL, URLSearchParams, console });
const { __testing: ui, __components: components } = factory(id => { assert.equal(id, 'react'); return React; });
const t = key => key;
const caps = { devicePolicy: true, directDeviceExecution: true, requiredPythonModules: true,
  clusterPlacementMode: 'local', sandboxProfile: 'pclab19' };
const profile = { driver: 'dsh', requiredPythonModules: ['torch', 'tilelang'] };
const selection = { executionMode: 'local', gpuCapacity: 1, nodeGpu: 1,
  allowedPhysicalDevicesInput: '5，4', physicalDevicesInput: '4', requiredPythonModules: 'torch, tilelang' };
const plain = value => JSON.parse(JSON.stringify(value));
const render = (name, props) => renderToStaticMarkup(React.createElement(components[name], { t, ...props }));

test('manual wizard and intake explain direct execution; no image, runner or mount controls', () => {
  for (const defaultMode of ['local', 'cluster']) {
    for (const name of ['CreateProjectWizard', 'IntakeModal']) {
      const html = render(name, { capabilities: { ...caps, defaultMode } });
      assert.ok(html.includes('device.direct'));
      assert.ok(html.includes('device.allowed') && html.includes('device.exact'));
      assert.doesNotMatch(html, /device\.runner|containerImage|containerRuntime|containerNetwork|containerShmSize|bwrap|hostPath|volumes|docker.sock|privileged/);
    }
    const fields = render('DevicePolicyFields', { values: { ...selection, executionMode: defaultMode }, capabilities: caps });
    assert.ok(fields.includes('device.requiredPythonModules'));
  }
  const sandbox = render('DevicePolicyFields', { values: { executionMode:'opensandbox' }, capabilities: caps });
  assert.doesNotMatch(sandbox, /device\.direct|device\.requiredPythonModules/);
});

test('the native dependency profile reaches Host validation for both direct modes with no runner', () => {
  for (const executionMode of ['local', 'cluster']) {
    const { policy, execution, issue } = ui.readDevicePolicy({ ...selection, executionMode }, caps);
    assert.ok(!issue, issue);
    assert.deepEqual(plain(policy), { allowedPhysicalDevices: [4, 5], physicalDevices: [4] });
    assert.deepEqual(plain(execution), { defaultProfile: 'dsh', profiles: { dsh: profile } });
    const config = normalizeConfig({ executionMode, devicePolicy: plain(policy), execution: plain(execution) });
    const resolved = resolveExecutionProfile({ config });
    assert.deepEqual(resolved.requiredPythonModules, profile.requiredPythonModules);
    validateExecutionDemand(config, { execution: resolved, needs: { gpu: 1 } });
  }
  const bare = ui.readDevicePolicy({ ...selection, requiredPythonModules: '' }, caps);
  assert.ok(!bare.issue && bare.policy && !bare.execution);
});

test('refuse lost capabilities, multi-machine placement and invalid preflight requests', () => {
  for (const change of [{ executionMode: 'opensandbox' }, { physicalDevicesInput: '', allowedPhysicalDevicesInput: '' },
    { machines: 2 }, { nodeGpu: 2 }, { requiredPythonModules: 'torch,torch' }, { requiredPythonModules: 'x;id' },
    { requiredPythonModules: 'torch,' }, { requiredPythonModules: Array.from({length: 17}, (_, i) => 'x' + i).join(',') }]) {
    assert.ok(ui.readDevicePolicy({ ...selection, ...change }, caps).issue, JSON.stringify(change));
  }
  for (const capability of ['devicePolicy', 'directDeviceExecution', 'requiredPythonModules']) {
    assert.ok(ui.readDevicePolicy(selection, { ...caps, [capability]: false }).issue);
  }
  assert.ok(ui.readDevicePolicy({ ...selection, executionMode: 'cluster' }, { ...caps, clusterPlacementMode: 'fleet' }).issue);
  assert.equal(ui.readDevicePolicy({ executionMode: 'opensandbox', nodeGpu: 0 }, caps).execution, undefined);
});

test('settings preserve unrelated profiles, omit unchanged config and detect stale edits', () => {
  const project = { executionModes: caps, config: { executionMode: 'local', devicePolicy: { physicalDevices: [4] },
    resourcePools: { gpu: 1 }, execution: { defaultProfile: 'custom', profiles: {
      custom: { ...profile, model: 'model-a' }, extra: { driver: 'codex' },
    } } } };
  const draft = ui.settingsDraftOf(project, {});
  assert.equal(draft.requiredPythonModules, 'torch, tilelang');
  assert.ok(!Object.hasOwn(draft, 'runner') && !Object.hasOwn(draft, 'containerImage'));
  const save = () => ui.settingsConfigFromDraft(draft, project, {}, t);
  assert.equal(save().execution, undefined);
  draft.requiredPythonModules = 'torch';
  const patch = plain(save());
  assert.deepEqual(patch.execution.profiles.custom, { driver: 'dsh', model: 'model-a', requiredPythonModules: ['torch'] });
  assert.equal(patch.execution.profiles.extra, undefined);
  draft.requiredPythonModules = '';
  assert.deepEqual(plain(save().execution.profiles.custom), { driver: 'dsh', model: 'model-a' });
  project.config.execution.profiles.custom.requiredPythonModules = ['other'];
  assert.throws(save, /device.changed/);
});

test('intake only forwards human-confirmed native dependencies, never an assistant-selected runtime', async () => {
  let payload;
  const intake = createIntake({ ctx: {}, createProject: async input => { payload = input; return { project: { id: 'p' } }; } });
  const { intakeId } = intake.startIntake({ schema: { fields: [
    { id: 'name', path: 'name', type: 'text', default: 'test' },
    { id: 'image', path: 'config.execution.profiles.dsh.containerImage', default: 'unconfirmed' },
    { id: 'runner', path: 'config.execution.profiles.dsh.runner', default: 'container' },
  ] } });
  const execution = { defaultProfile: 'dsh', profiles: { dsh: profile } };
  const config = { executionMode: 'local', resourcePools: { gpu: 1 }, devicePolicy: { physicalDevices: [4] }, execution };
  await intake.confirmIntake(intakeId, { config, needs: { gpu: 1 } });
  assert.deepEqual(payload.config.execution, execution);
  await intake.confirmIntake(intakeId, { config: { executionMode: 'opensandbox' }, needs: { gpu: 1 } });
  assert.equal(payload.config.execution, undefined);
  await intake.confirmIntake(intakeId);
  assert.equal(payload.config.execution, undefined);
  for (const injected of [{ runner: 'bwrap' }, { runner: 'container', containerImage: 'other' }, { volumes: ['/'] },
    { requiredPythonModules: ['x;id'] }]) {
    const invalid = { ...config, execution: { ...execution, profiles: { dsh: { ...profile, ...injected } } } };
    await assert.rejects(intake.confirmIntake(intakeId, { config: invalid, needs: { gpu: 1 } }), { code: 'bad_request' });
  }
  await assert.rejects(intake.confirmIntake(intakeId, { config: { ...config, executionMode: 'opensandbox' } }), {code:'bad_request'});
});

test('editing only supported sandbox device IDs never touches its existing named target', () => {
  const project = { executionModes: { ...caps, sandboxDeviceSelection: true }, config: { executionMode: 'opensandbox',
    execution: { defaultProfile: 'site', profiles: { site: { driver: 'dsh', sandboxProfile: 'pclab19' } } }, resourcePools: { gpu: 1 } } };
  const draft = ui.settingsDraftOf(project, {});
  draft.physicalDevicesInput = '4';
  const patch = ui.settingsConfigFromDraft(draft, project, {}, t);
  assert.deepEqual(plain(patch.devicePolicy), { physicalDevices: [4] });
  assert.equal(patch.execution, undefined);
});

// Exercise the same lexical units as the generated client without exposing
// cluster configuration functions to the page or starting a real coordinator.
const fleetSources = await Promise.all(['node-model', 'data-normalization', 'controls', 'cluster-config', 'fleet']
  .map(unit => readFile(new URL(`../client-src/${unit}.js`, import.meta.url), 'utf8')));
const fleetUi = runInNewContext(fleetSources.join('\n') + `\n;({
  newMachine: (...args) => newFleetMachineDraft(...args), FleetEditor, fleetConfigOf, fleetDraftOf,
  fleetConfigFromDraft, clusterConfigPayloadOf, clusterConfigDraftOf, clusterConfigPatchOf,
})`, { React, h: React.createElement });

test('Fleet adds direct machines without reusing a legacy key or requiring container fields', () => {
  const draft = fleetUi.fleetDraftOf(fleetUi.fleetConfigOf({ machines: [
    { machineId: 'gpu-node-1' }, { machineId: 'gpu-node-3' }, { machineId: 'existing' },
  ] }));
  const next = fleetUi.newMachine(draft.machines, 2);
  assert.equal(next.containerRuntime, 'none');
  assert.ok(!draft.machines.some(m => m.key === next.key || m.machineId === next.machineId));
  next.sshHost = 'worker.example';
  const fleet = { ...draft, machines: [next] };
  const html = renderToStaticMarkup(React.createElement(fleetUi.FleetEditor, { fleet, open: true, t }));
  assert.ok(html.includes('ws.clusterConfig.fleet.direct'));
  assert.doesNotMatch(html, /fleet\.container\.(name|workdir|user)/);
  const saved = fleetUi.fleetConfigFromDraft(fleet, t).fleet.machines[0];
  assert.deepEqual(plain(saved.container), { runtime: 'none', env: {} });
  const payload = fleetUi.clusterConfigPayloadOf({ config: { fleet: { machines: [saved] } } });
  assert.equal(fleetUi.clusterConfigPatchOf(fleetUi.clusterConfigDraftOf(payload), payload, t).patch.fleet, undefined);
});

test('Fleet preserves explicit and legacy runtimes until the operator selects direct execution', () => {
  for (const runtime of ['docker', 'podman', 'apptainer', undefined]) {
    const container = { name: 'legacy', workdir: '/workspace', user: 'lab', env: { LANG: 'C' }, ...(runtime ? {runtime} : {}) };
    const fleet = fleetUi.fleetDraftOf(fleetUi.fleetConfigOf({ machines: [{ machineId: 'gpu-node-1', container }] }));
    const row = fleet.machines[0];
    assert.equal(row.containerRuntime, runtime ?? 'docker');
    const html = renderToStaticMarkup(React.createElement(fleetUi.FleetEditor, { fleet, open: true, t }));
    assert.ok(html.includes('ws.clusterConfig.fleet.legacyHint'));
    assert.ok(html.includes('fleet.container.name') && html.includes('fleet.container.workdir'));
    assert.deepEqual(plain(fleetUi.fleetConfigFromDraft(fleet, t).fleet.machines[0].container), { ...container, runtime: runtime ?? 'docker' });
    row.containerRuntime = 'none';
    assert.deepEqual(plain(fleetUi.fleetConfigFromDraft(fleet, t).fleet.machines[0].container), { runtime: 'none', env: { LANG:'C' } });
  }
  assert.equal(fleetUi.fleetConfigOf({ machines: [{}] }).machines[0].container.runtime, 'docker');
});

test('direct execution and Lead decision pauses have dedicated explanations in both languages', async () => {
  const key = ui.autoPauseLabelKeyOf('needUserDecision');
  assert.equal(key, 'ws.auto.pause.needUserDecision');
  for (const lang of ['zh', 'en']) {
    const { keys } = JSON.parse(await readFile(new URL(`../locale/${lang}.json`, import.meta.url), 'utf8'));
    assert.ok(keys[key]);
    assert.notEqual(keys[key], keys['ws.auto.pause.noProgress']);
    assert.match(keys['device.direct'], /GPU/);
    assert.match(keys['device.direct'], /无需镜像|no image/i);
    assert.equal(keys['device.runner'], undefined);
  }
});
