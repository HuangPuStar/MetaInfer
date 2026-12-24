// A DSH Host owns its event loop; node:test's non-isolated runner may wait
// for beforeExit, but DSH only exits once its one-shot driver finishes.
export const cases = [];
export const test = process.env.METAINFER_CHECK_ROOT
  ? (name, run) => cases.push({ name, run })
  : (await import('node:test')).test;
