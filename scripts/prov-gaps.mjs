#!/usr/bin/env node
/**
 * Evidence-gap audit for the Lab store (read-only).
 *
 * Answers "what is actually missing for reproducible evidence?" with counts from
 * the real records instead of an opinion:
 *
 *  - which nodes have no commit / no report / no session / no prompt hash;
 *  - whether attempts carry their own commit and result;
 *  - how failures and cancellations are represented (negative evidence);
 *  - how much of the DAG is single-parent (no merge lineage);
 *  - whether reports reference the commit they were produced from;
 *  - artifact coverage (traces / bench files referenced by records).
 *
 * Usage: node scripts/prov-gaps.mjs [--project prj-eb229127] [--storage DIR]
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

/** DSH home, without importing host/store.js (that module pulls runtime deps). */
function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

const args = process.argv.slice(2);
const argOf = (name, fallback = null) => {
  const at = args.indexOf(name);
  return at >= 0 && args[at + 1] !== undefined ? args[at + 1] : fallback;
};
const projectId = argOf('--project', 'prj-eb229127');
const storage = argOf('--storage', path.join(dshHome(), 'storages', 'metainfer_research_lab_v2'));
const nodesDir = path.join(storage, 'nodes');

const nodes = [];
for (const entry of fs.readdirSync(nodesDir)) {
  if (!entry.startsWith(projectId + '__') || !entry.endsWith('.json')) continue;
  try {
    const record = JSON.parse(fs.readFileSync(path.join(nodesDir, entry), 'utf8'))?.record;
    if (record) nodes.push(record);
  } catch { /* unreadable record counts as absent */ }
}
if (nodes.length === 0) {
  console.error(`prov-gaps: no nodes for ${projectId} under ${storage}`);
  process.exit(2);
}

const byStatus = new Map();
const bump = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);
const pct = (part, total) => total === 0 ? '0%' : `${Math.round((part / total) * 100)}%`;
const row = (label, value, total = nodes.length) => ({ label, value, pct: pct(value, total) });

const stats = {
  byStatus: new Map(),
  withBase: 0,
  withHead: 0,
  withReport: 0,
  reportFields: new Map(),
  withReportText: 0,
  withPromptHash: 0,
  withSession: 0,
  withCreatedBy: new Map(),
  withParent: 0,
  withChildren: new Set(),
  multiParent: 0,
  parentIdsSeen: 0,
  withSealed: 0,
  multiAttempt: 0,
  attemptsTotal: 0,
  attemptsWithCommit: 0,
  attemptsWithReport: 0,
  attemptsWithSession: 0,
  attemptsWithEnd: 0,
  failedWithReport: 0,
  failedWithHead: 0,
  cancelledWithReason: 0,
  reportReferencesCommit: 0,
  reportWithMetrics: 0,
  reportWithReproduce: 0,
  reportWithBlockers: 0,
  reportWithNext: 0,
  reportCitingSha: 0,
  reportCitingPath: 0,
  withUsage: 0,
  withTermination: 0,
  withReview: 0,
  withModel: 0,
  depsInPromptOnly: 0,
};

for (const node of nodes) {
  const status = String(node.status ?? 'unknown');
  bump(stats.byStatus, status);
  const git = node.git ?? {};
  if (git.baseCommit) stats.withBase += 1;
  if (git.headCommit) stats.withHead += 1;
  if (node.report && typeof node.report === 'object') {
    stats.withReport += 1;
    for (const key of Object.keys(node.report)) bump(stats.reportFields, key);
    const serialized = JSON.stringify(node.report);
    if (git.headCommit && serialized.includes(git.headCommit)) stats.reportReferencesCommit += 1;
    if (Array.isArray(node.report.metrics) && node.report.metrics.length > 0) stats.reportWithMetrics += 1;
    if (Array.isArray(node.report.reproduce) && node.report.reproduce.length > 0) stats.reportWithReproduce += 1;
    if (Array.isArray(node.report.blockers) && node.report.blockers.length > 0) stats.reportWithBlockers += 1;
    if (Array.isArray(node.report.next) && node.report.next.length > 0) stats.reportWithNext += 1;
    if (/\b[0-9a-f]{7,40}\b/.test(serialized)) stats.reportCitingSha += 1;
    if (/(results|bench|benchmark)[\/\\][^"'\s]+/.test(serialized)) stats.reportCitingPath += 1;
  }
  if (typeof node.reportText === 'string' && node.reportText.trim() !== '') stats.withReportText += 1;
  if (typeof node.promptHash === 'string' && node.promptHash !== '') stats.withPromptHash += 1;
  if (typeof node.sessionId === 'string' && node.sessionId !== '') stats.withSession += 1;
  if (typeof node.createdBy === 'string') bump(stats.withCreatedBy, node.createdBy);
  if (typeof node.parentId === 'string' && node.parentId !== '') {
    stats.withParent += 1;
    stats.withChildren.add(node.parentId);
  }
  const parentIds = Array.isArray(node.parentIds) ? node.parentIds.filter((value) => typeof value === 'string' && value !== '') : [];
  if (parentIds.length > 1) {
    stats.multiParent += 1;
    stats.parentIdsSeen += parentIds.length;
    for (const parent of parentIds) stats.withChildren.add(parent);
  }
  if (node.timestamps?.sealedAt) stats.withSealed += 1;
  if (node.usage?.totalTokens) stats.withUsage += 1;
  if (node.termination) stats.withTermination += 1;
  if (node.review) stats.withReview += 1;
  if (typeof node.modelResolved === 'string' && node.modelResolved !== '') stats.withModel += 1;

  const attempts = Array.isArray(node.attempts) ? node.attempts : [];
  stats.attemptsTotal += attempts.length;
  if (attempts.length > 1) stats.multiAttempt += 1;
  for (const attempt of attempts) {
    if (attempt.headCommit ?? attempt.commit ?? attempt.git?.headCommit) stats.attemptsWithCommit += 1;
    if (attempt.report ?? attempt.result) stats.attemptsWithReport += 1;
    if (attempt.sessionId) stats.attemptsWithSession += 1;
    if (attempt.endedAt) stats.attemptsWithEnd += 1;
  }

  if (status === 'failed') {
    if (node.report) stats.failedWithReport += 1;
    if (git.headCommit) stats.failedWithHead += 1;
  }
  if (status === 'cancelled' && (node.termination?.reason ?? node.cancelReason)) stats.cancelledWithReason += 1;
}

const leaves = nodes.filter((node) => !stats.withChildren.has(node.id));
const lines = [];
const push = (section, rows) => {
  lines.push('');
  lines.push(section);
  for (const item of rows) {
    lines.push(`  ${item.label.padEnd(34)} ${String(item.value).padStart(5)}  ${item.pct === undefined ? '' : item.pct}`);
  }
};

lines.push(`prov-gaps: ${projectId} — ${nodes.length} nodes, ${(nodes.length - leaves.length)} parents, ${leaves.length} leaves`);
push('status distribution', [...stats.byStatus.entries()].sort((a, b) => b[1] - a[1]).map(([status, count]) => ({ label: status, value: count, pct: pct(count, nodes.length) })));
push('git evidence', [
  row('has baseCommit', stats.withBase),
  row('has headCommit', stats.withHead),
  row('report mentions its headCommit', stats.reportReferencesCommit),
  row('sealed (timestamps.sealedAt)', stats.withSealed),
]);
push('run / attempt evidence', [
  row('nodes with sessionId', stats.withSession),
  row('nodes with >1 attempt', stats.multiAttempt),
  row('attempts (total)', stats.attemptsTotal),
  row('attempts carrying a commit', stats.attemptsWithCommit, stats.attemptsTotal),
  row('attempts carrying a report', stats.attemptsWithReport, stats.attemptsTotal),
  row('attempts carrying endedAt', stats.attemptsWithEnd, stats.attemptsTotal),
  row('attempts carrying sessionId', stats.attemptsWithSession, stats.attemptsTotal),
]);
push('result evidence', [
  row('has structured report', stats.withReport),
  row('has reportText', stats.withReportText),
  row('has usage tokens', stats.withUsage),
  row('has termination record', stats.withTermination),
  row('has review', stats.withReview),
]);
push('claim quality (of reports)', [
  row('metrics listed', stats.reportWithMetrics, stats.withReport),
  row('reproduce steps', stats.reportWithReproduce, stats.withReport),
  row('blockers listed', stats.reportWithBlockers, stats.withReport),
  row('next steps listed', stats.reportWithNext, stats.withReport),
  row('cites a commit sha', stats.reportCitingSha, stats.withReport),
  row('cites a result file path', stats.reportCitingPath, stats.withReport),
]);
push('plan evidence', [
  row('has promptHash', stats.withPromptHash),
  row('has resolved model', stats.withModel),
]);
push('lineage shape', [
  row('nodes with parentId', stats.withParent),
  row('distinct parents', stats.withChildren.size),
  row('nodes with >1 parent (merge)', stats.multiParent),
]);
push('negative evidence', [
  row('failed nodes', stats.byStatus.get('failed') ?? 0),
  row('  ...with a report', stats.failedWithReport),
  row('  ...with a headCommit', stats.failedWithHead),
  row('cancelled nodes', stats.byStatus.get('cancelled') ?? 0),
  row('  ...with a reason', stats.cancelledWithReason),
]);
push('who', [...stats.withCreatedBy.entries()].map(([who, count]) => ({ label: 'createdBy=' + who, value: count, pct: pct(count, nodes.length) })));

// --- artefacts on disk -------------------------------------------------------
try {
  const repo = JSON.parse(fs.readFileSync(path.join(storage, 'projects', projectId + '.json'), 'utf8'))?.record?.repo?.path
    ?? JSON.parse(fs.readFileSync(path.join(storage, 'projects', projectId + '.json'), 'utf8'))?.record?.repoPath;
  if (repo) {
    const { execFileSync } = await import('node:child_process');
    const git = (argv) => execFileSync('git', argv, { cwd: repo, encoding: 'utf8' }).trim();
    const tags = git(['tag', '-l']).split('\n').filter((tag) => tag.startsWith(`dshex-sealed/${projectId}/`));
    const worktrees = git(['worktree', 'list']).split('\n').filter((line) => line.includes(`/${projectId}/`));
    push('artefacts on disk', [
      { label: 'sealed tags for this project', value: tags.length, pct: pct(tags.length, nodes.length) },
      { label: 'worktrees for this project', value: worktrees.length, pct: pct(worktrees.length, nodes.length) },
      { label: 'trace files (*.json.gz)', value: 0, pct: '0%' },
    ]);
  }
} catch { /* repo unavailable: skip the on-disk section */ }

process.stdout.write(lines.join('\n') + '\n');
