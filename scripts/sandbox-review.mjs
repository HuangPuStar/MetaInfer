#!/usr/bin/env node
/** Read-only operator helper. No writes, no acquire/release/exec, no SSH fallback. */
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { createSandboxBackend } from '../host/sandbox-backend.js';
import { cleanupCandidate } from '../host/sandbox-reconciliation.js';
import { isSandboxProfile } from '../host/sandbox-targets.js';

async function draft([action, projectId, nodeId, ...extra]) {
  const {DSH_HOME:home, METAINFER_LOCAL_BRIDGE_PROFILE:profile} = process.env;
  if (!home || !path.isAbsolute(home)) throw Error('Set DSH_HOME to the local DSH data directory.');
  if (action === 'admission' && projectId === undefined && isSandboxProfile(profile)) {
    const deny = () => { throw Error('Not a review operation.'); };
    const backend = createSandboxBackend({readNode:deny,commitBinding:deny});
    return backend.reviewAdmission(profile);
  }
  if (action !== 'cleanup' || !/^prj-[a-f0-9]{8}$/.test(projectId) || !/^n-\d{4,7}$/.test(nodeId) || extra.length) {
    throw Error('Use admission (on the configured local Bridge) or cleanup prj-xxxxxxxx n-0001.');
  }
  const file = path.join(home, 'storages', 'metainfer_research_lab_v2', 'nodes', `${projectId}__${nodeId}.json`);
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16 * 1024 ** 2) throw Error('Invalid node file.');
    const {record} = JSON.parse(await handle.readFile('utf8'));
    const candidate = record?.projectId === projectId && record?.id === nodeId && cleanupCandidate(record);
    if (!candidate) throw Error('No reviewable release proof for this owner. Keep the reservation.');
    return {candidate};
  } finally { await handle.close(); }
}

try {
  console.log(JSON.stringify({draftOnly:true, ...await draft(process.argv.slice(2))}, null, 2));
} catch (error) {
  // Node storage can contain prompts and commands: do not print malformed JSON or paths.
  console.error('Review unavailable:', error.code ?? (error instanceof SyntaxError ? 'invalid JSON' : error.message));
  process.exitCode = 1;
}
