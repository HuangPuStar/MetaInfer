import assert from 'node:assert/strict';
import { hideInternalModePresets, INTERNAL_MODE_PRESET_IDS } from '../host/mode-visibility.js';

const visible = ['standard', 'ptc', 'minimal', 'cordis'];
const roster = {
  presets: [
    ...visible.map((id) => ({ id, name: id })),
    ...INTERNAL_MODE_PRESET_IDS.map((id) => ({ id, name: id, description: 'internal role preset' })),
    { id: 'user-extra', name: 'extra' },
  ],
};
const service = {
  async remoteExportList() {
    return { presets: roster.presets.map((preset) => ({ ...preset })) };
  },
};

const restore = hideInternalModePresets(service);
const filtered = await service.remoteExportList();
assert.deepEqual(filtered.presets.map((preset) => preset.id), [...visible, 'user-extra']);
assert.equal(filtered.presets.some((preset) => preset.id.startsWith('lab-')), false);

// Installing twice must not stack wrappers or hide anything twice.
const restoreAgain = hideInternalModePresets(service);
const filteredAgain = await service.remoteExportList();
assert.deepEqual(filteredAgain.presets.map((preset) => preset.id), filtered.presets.map((preset) => preset.id));
restoreAgain();

restore();
const restored = await service.remoteExportList();
assert.equal(restored.presets.length, roster.presets.length);

console.log(`mode-visibility-selftest: ${roster.presets.length - filtered.presets.length} internal presets hidden; roster restored`);
