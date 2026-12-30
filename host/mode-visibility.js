/**
 * Hide the lab's internal agent presets from the user-facing "mode" picker.
 *
 * The Host mounts these presets itself for worker/advisor/scheduler/... roles
 * (`ctx.agentPresets.mount(ctx, 'lab-*')`), and session restore resolves them
 * by id through the registry; both paths read the registry definitions and do
 * not depend on the client roster. The Web mode selector, however, lists every
 * preset returned by the `agentPresets/list` Remote (the registry's
 * `remoteExportList`), so ordinary users would see all 15 lab presets as if
 * they were hand-pickable modes.
 *
 * This module wraps only that Remote export: the definitions stay registered
 * and mountable, while the roster shown to browsers drops the lab ids. The
 * wrapper is idempotent and can be removed by the disposer returned from time
 * of installation.
 */

/** Preset ids declared by presets.patch.yml; never meant for manual picking. */
export const INTERNAL_MODE_PRESET_IDS = Object.freeze([
  'lab-worker',
  'lab-device-worker',
  'lab-sandbox-worker-v2',
  'lab-advisor',
  'lab-expert',
  'lab-scheduler',
  'lab-branch',
  'lab-lead',
  'lab-chief',
  'lab-controller',
  'lab-gc',
  'lab-intake',
  'lab-chat',
  'lab-merge',
  'lab-dashboard',
  'lab-watchdog',
]);

/**
 * Wrap `agentPresets.remoteExportList` so its roster omits the lab presets.
 * @param {object} agentPresets the AgentPresetRegistry service instance.
 * @param {readonly string[]} [ids] preset ids to hide.
 * @returns {() => void} disposer restoring the original method when unchanged.
 */
export function hideInternalModePresets(agentPresets, ids = INTERNAL_MODE_PRESET_IDS) {
  if (!agentPresets || typeof agentPresets.remoteExportList !== 'function') return () => {};
  if (agentPresets.__metainferHiddenModes === true) return () => {};
  const original = agentPresets.remoteExportList;
  const hidden = new Set(ids);
  const wrapped = async function remoteExportList(...args) {
    const roster = await original.apply(this, args);
    if (!roster || !Array.isArray(roster.presets)) return roster;
    return {
      ...roster,
      presets: roster.presets.filter((preset) => !hidden.has(preset?.id)),
    };
  };
  wrapped.__metainferHiddenModes = true;
  agentPresets.remoteExportList = wrapped;
  agentPresets.__metainferHiddenModes = true;
  return () => {
    // A Cordis traceable proxy returns a fresh wrapper on every method read, so
    // compare the idempotence marker instead of the function identity.
    if (agentPresets.__metainferHiddenModes === true) {
      agentPresets.remoteExportList = original;
      delete agentPresets.__metainferHiddenModes;
    }
  };
}
