#!/usr/bin/env node
/** Deterministic DSH client assembly. No import, evaluation or rendering of plugin code. */
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const source = new URL('../client-src/', import.meta.url);
const destination = new URL('../client.js', import.meta.url);
const args = process.argv.slice(2);
if (args.length > 1 || args.some(arg => arg !== '--check')) throw new Error('Usage: node scripts/build-client.mjs [--check]');

// Sections share the DSH lazy factory's lexical scope. The explicit order keeps
// boot-time constants and table initialization stable across OS/filesystem order.
const units = [
  'constants', '@locale', 'styles', 'diagnostics', 'error-catalog', 'api', 'node-model', 'gpu-job-view', 'navigation',
  'model-catalog', 'cluster-config', 'data-normalization', 'dag-layout', 'hooks',
  'controls', 'onboarding', 'projects', 'device-policy', 'execution-choice',
  'project-wizard', 'project-intake', 'sessions', 'dashboard', 'history', 'tabs',
  'windows', 'workspace', 'copilot', 'workspace-toolbar', 'dag-scene', 'dag-canvas',
  'node-card', 'node-inspector', 'node-reports', 'fleet', 'cluster-settings',
  'cluster-status', 'merge', 'dialogs', 'resource-editor', 'settings-model', 'settings',
  'migration', 'runs', 'successors', 'activity-log', 'profiler', 'observability',
  'experts', 'reviews', 'page', 'trajectory', 'registration',
];
if (new Set(units).size !== units.length) throw new Error('Duplicate client unit');
const included = new Set(['entry.js', ...units.map(name => name + '.js')]);
for (const file of await readdir(source)) {
  if (file.endsWith('.js') && !included.has(file)) throw new Error(`Unlisted source unit: ${file}`);
}

async function read(file) {
  return (await readFile(new URL(file, source), 'utf8')).replace(/\r\n/g, '\n');
}
async function dictionary() {
  const [zh, en] = await Promise.all(['zh', 'en'].map(async lang => {
    const { keys } = JSON.parse(await read(`../locale/${lang}.json`));
    if (!keys || typeof keys !== 'object' || Array.isArray(keys)) throw new Error(`Invalid ${lang} dictionary`);
    return keys;
  }));
  const keys = Object.keys(zh).sort();
  if (JSON.stringify(keys) !== JSON.stringify(Object.keys(en).sort())) throw new Error('Locale key sets differ');
  const literal = values => '{\n' + keys.map(key => `  ${JSON.stringify(key)}: ${JSON.stringify(values[key])},`).join('\n') + '\n}';
  return [
    '// #region locale-generated — source of truth: locale/{en,zh}.json; run npm run locale:sync',
    `const zh = ${literal(zh)};`, '', `const en = ${literal(en)};`, '', '// #endregion locale-generated',
  ].join('\n');
}
const template = await read('entry.js');
const marker = '    // @metainfer-body';
if (template.split(marker).length !== 2) throw new Error('Expected exactly one body marker in client-src/entry.js');
const sections = await Promise.all(units.map(async name => {
  const text = name === '@locale' ? await dictionary() : (await read(`${name}.js`)).trimEnd();
  return text.split('\n').map(line => line ? '    ' + line : '').join('\n');
}));
const banner = '// Generated from client-src/ and locale/ by node scripts/build-client.mjs. Do not edit this bundle directly.\n';
const bundle = banner + template.replace(marker, () => sections.join('\n\n'));
const current = await readFile(destination, 'utf8').catch(error => {
  if (error.code === 'ENOENT') return null;
  throw error;
});
if (current !== bundle) {
  if (args.includes('--check')) throw new Error(`${fileURLToPath(destination)} is stale. Run node scripts/build-client.mjs`);
  await writeFile(destination, bundle, 'utf8');
}
console.log(`MetaInfer DSH Client: ${current === bundle ? 'up to date' : 'assembled'}, ${units.length - 1} source units and 2 locales.`);
