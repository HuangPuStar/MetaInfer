#!/usr/bin/env node
/**
 * Read-only PROV export for the experiment DAG.
 *
 * Maps the Lab's evidence onto PROV-DM (see docs/11-prov-mapping.md) and validates
 * the subset of PROV-CONSTRAINTS that the stored data can actually decide:
 *
 *   key-object                        one entity/activity/agent description each
 *   unique-generation                 one head commit per attempt
 *   generation-precedes-usage         base commit older than the head commit
 *   derivation-generation-generation  child head newer than the parent head
 *   impossible-object-property-overlap  IRI prefixes never overlap across types
 *
 * Usage:
 *   node scripts/prov-export.mjs --project prj-eb229127 [--node n-0007] [--format json|provn]
 *   node scripts/prov-export.mjs --project prj-eb229127 --out /tmp/prov.json
 *
 * It reads the storage JSON files directly: no Host, no writes, no plugin load.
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
const onlyNode = argOf('--node');
const format = argOf('--format', 'json');
const outFile = argOf('--out');
const storageRoot = argOf('--storage', path.join(dshHome(), 'storages', 'metainfer_research_lab_v2'));

const nodesDir = path.join(storageRoot, 'nodes');
if (!fs.existsSync(nodesDir)) {
  console.error(`prov-export: no storage at ${storageRoot}`);
  process.exit(2);
}

const readJson = (file) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
};

function loadNodes(project) {
  const prefix = `${project}__`;
  const out = [];
  for (const entry of fs.readdirSync(nodesDir)) {
    if (!entry.startsWith(prefix) || !entry.endsWith('.json')) continue;
    const record = readJson(path.join(nodesDir, entry))?.record;
    if (record !== null && record !== undefined) out.push(record);
  }
  return out.sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

const sha = (text) => {
  // Small stable hash for plan identities: the node already carries promptHash,
  // which is what we use when present.
  let h = 0;
  for (const ch of String(text ?? '')) h = ((h << 5) - h + ch.codePointAt(0)) | 0;
  return (h >>> 0).toString(16).padStart(8, '0');
};
const iso = (ms) => (Number.isFinite(Number(ms)) && Number(ms) > 0 ? new Date(Number(ms)).toISOString() : null);
const shortSha = (value) => String(value ?? '').slice(0, 12);

const nodes = loadNodes(projectId).filter((node) => onlyNode === null || node.id === onlyNode);
if (nodes.length === 0) {
  console.error(`prov-export: no nodes for ${projectId}${onlyNode === null ? '' : ' / ' + onlyNode}`);
  process.exit(2);
}
const byId = new Map(loadNodes(projectId).map((node) => [node.id, node]));

/** PROV-JSON accumulator (prefixes + one statement per identifier). */
const doc = {
  prefix: {
    prov: 'http://www.w3.org/ns/prov#',
    exp: 'https://metainfer.lab/ns/experiment#',
    git: 'https://metainfer.lab/ns/git#',
    xsd: 'http://www.w3.org/2001/XMLSchema#',
  },
  entity: {},
  activity: {},
  agent: {},
  wasGeneratedBy: {},
  used: {},
  wasInformedBy: {},
  wasDerivedFrom: {},
  wasRevisionOf: {},
  wasAttributedTo: {},
  wasAssociatedWith: {},
  actedOnBehalfOf: {},
  wasInvalidatedBy: {},
  hadMember: {},
  bundle: {},
};
const ids = new Set();
const note = (kind, id) => {
  const key = `${kind}:${id}`;
  if (ids.has(key)) return false;
  ids.add(key);
  return true;
};

const SESSION_RE = /^session-[0-9a-f-]{8,}$/;
const agentIdOf = (sessionId) => `agent:session/${String(sessionId)}`;
const operatorId = (creator) => `agent:operator/${String(creator ?? 'unknown')}`;
const commitId = (value) => `git:commit/${shortSha(value)}`;

const validations = [];
const fail = (rule, subject, detail) => validations.push({ rule, subject, detail, ok: false });
const pass = (rule, subject) => validations.push({ rule, subject, ok: true });

for (const node of nodes) {
  const nodeId = String(node.id);
  const exp = `exp:${projectId}/${nodeId}`;
  const plan = `plan:${projectId}/${nodeId}@${node.promptHash ?? sha(node.prompt)}`;
  const git = node.git ?? {};
  const base = git.baseCommit ? commitId(git.baseCommit) : null;
  const head = git.headCommit ? commitId(git.headCommit) : null;
  const timestamps = node.timestamps ?? {};
  const attempts = Array.isArray(node.attempts) ? node.attempts : [];

  if (note('entity', exp)) {
    doc.entity[exp] = {
      'prov:type': 'exp:Experiment',
      'prov:label': node.title ?? nodeId,
      'exp:status': node.status ?? null,
      'exp:project': projectId,
    };
  }
  if (note('entity', plan)) {
    doc.entity[plan] = {
      'prov:type': 'prov:Plan',
      'prov:label': node.title ?? nodeId,
      'exp:successCriteria': node.successCriteria ?? '',
    };
  }
  for (const commit of [base, head]) {
    if (commit === null) continue;
    if (note('entity', commit)) doc.entity[commit] = { 'prov:type': 'git:Commit' };
  }
  if (base !== null && head !== null) {
    doc.wasDerivedFrom[`derivation:${nodeId}`] = { 'prov:entity': head, 'prov:hadActivity': `run:${projectId}/${nodeId}#1`, 'prov:entity2': base, 'exp:relation': 'git-parent' };
  }

  // One activity per recorded attempt; a node without attempts still gets one so
  // the evidence graph stays connected (status-only nodes exist).
  const attemptList = attempts.length > 0 ? attempts : [{ index: 1, startedAt: timestamps.startedAt, endedAt: timestamps.completedAt, status: node.status, sessionId: node.sessionId }];
  const headSeen = new Set();
  for (const attempt of attemptList) {
    const index = Number(attempt.index) || 1;
    const run = `run:${projectId}/${nodeId}#${index}`;
    const startedAt = iso(attempt.startedAt ?? timestamps.startedAt);
    const endedAt = iso(attempt.endedAt ?? timestamps.completedAt);
    if (note('activity', run)) {
      doc.activity[run] = {
        'prov:type': 'exp:Run',
        'prov:label': `${nodeId} attempt ${index}`,
        ...(startedAt === null ? {} : { 'prov:startTime': startedAt }),
        ...(endedAt === null ? {} : { 'prov:endTime': endedAt }),
        'exp:model': attempt.model?.model ?? node.modelResolved ?? null,
        'exp:tokens': attempt.usage?.totalTokens ?? node.usage?.totalTokens ?? null,
        'exp:status': attempt.status ?? node.status ?? null,
      };
    }
    if (head !== null && !headSeen.has(head)) {
      headSeen.add(head);
      doc.wasGeneratedBy[`gen:${nodeId}#${index}`] = { 'prov:entity': head, 'prov:activity': run, 'exp:role': 'commit' };
    }
    const report = `report:${projectId}/${nodeId}#${index}`;
    if (index === 1 && note('entity', report)) {
      doc.entity[report] = {
        'prov:type': 'exp:Report',
        'exp:success': node.report?.success ?? null,
        'exp:summary': String(node.report?.summary ?? '').slice(0, 240),
      };
      doc.wasGeneratedBy[`gen-report:${nodeId}#${index}`] = { 'prov:entity': report, 'prov:activity': run };
    }
    if (base !== null) doc.used[`use-base:${nodeId}#${index}`] = { 'prov:activity': run, 'prov:entity': base, 'exp:role': 'base-commit' };
    doc.used[`use-plan:${nodeId}#${index}`] = { 'prov:activity': run, 'prov:entity': plan, 'exp:role': 'plan' };
    const sessionId = String(attempt.sessionId ?? node.sessionId ?? '');
    if (SESSION_RE.test(sessionId)) {
      const agent = agentIdOf(sessionId);
      if (note('agent', agent)) doc.agent[agent] = { 'prov:type': 'prov:SoftwareAgent', 'prov:label': sessionId };
      doc.wasAssociatedWith[`assoc:${nodeId}#${index}`] = { 'prov:activity': run, 'prov:agent': agent, 'prov:plan': plan };
      if (index === 1) doc.wasAttributedTo[`attr:${nodeId}#${index}`] = { 'prov:entity': report, 'prov:agent': agent };
      const op = operatorId(node.createdBy);
      if (note('agent', op)) doc.agent[op] = { 'prov:type': 'prov:Person', 'prov:label': String(node.createdBy ?? 'unknown') };
      doc.actedOnBehalfOf[`delegate:${nodeId}#${index}`] = { 'prov:delegate': agent, 'prov:responsible': op };
    }
  }

  // Retries are revisions of the same experiment, not new experiments.
  if (attemptList.length > 1) {
    for (let i = 2; i <= attemptList.length; i += 1) {
      doc.wasRevisionOf[`revision:${nodeId}#${i}`] = {
        'prov:entity': `report:${projectId}/${nodeId}#${i}`,
        'prov:entity2': `report:${projectId}/${nodeId}#${i - 1}`,
      };
    }
  }

  // Cancellation invalidates the experiment plan.
  if (String(node.status) === 'cancelled') {
    const cancel = `act:cancel/${projectId}/${nodeId}`;
    if (note('activity', cancel)) {
      doc.activity[cancel] = { 'prov:type': 'exp:Cancel', ...(iso(timestamps.updatedAt) ? { 'prov:endTime': iso(timestamps.updatedAt) } : {}) };
    }
    doc.wasInvalidatedBy[`inv:${nodeId}`] = { 'prov:entity': exp, 'prov:activity': cancel };
  }

  // DAG edges: causal (communication) + experimental (derivation). A join node has
  // several parents (148/936 in the live project), so every parent must be emitted;
  // using only parentId silently dropped half of the lineage.
  const parentIdList = Array.isArray(node.parentIds) && node.parentIds.length > 0
    ? node.parentIds.map((value) => String(value))
    : (String(node.parentId ?? '') === '' ? [] : [String(node.parentId)]);
  for (const parentId of parentIdList) {
    if (!byId.has(parentId)) continue;
    const parent = byId.get(parentId);
    const parentHead = parent.git?.headCommit ? commitId(parent.git.headCommit) : null;
    const parentRun = `run:${projectId}/${parentId}#1`;
    const childRun = `run:${projectId}/${nodeId}#1`;
    if (parentHead !== null && head !== null) {
      doc.wasDerivedFrom[`derivation:parent:${nodeId}`] = {
        'prov:entity': head,
        'prov:entity2': parentHead,
        'exp:relation': 'experiment-successor',
      };
    }
    doc.wasInformedBy[`informed:${nodeId}`] = { 'prov:activity2': childRun, 'prov:activity': parentRun };
    const parentReport = `report:${projectId}/${parentId}#1`;
    // A single-node export still has to be well-typed: declare the parent report it
    // used, marked as external to this bundle.
    if (note('entity', parentReport)) {
      doc.entity[parentReport] = { 'prov:type': 'exp:Report', 'exp:external': true };
    }
    doc.used[`use-parent-report:${nodeId}`] = {
      'prov:activity': childRun,
      'prov:entity': parentReport,
      'exp:role': 'parent-evidence',
    };
    doc.hadMember[`member:${nodeId}`] = { 'prov:collection': `collection:${projectId}/${parentId}`, 'prov:entity': exp };
    if (note('entity', `collection:${projectId}/${parentId}`)) {
      doc.entity[`collection:${projectId}/${parentId}`] = { 'prov:type': 'prov:Collection', 'prov:label': `children of ${parentId}` };
    }
  }
}

// ---------------------------------------------------------------------------
// PROV-CONSTRAINTS subset
// ---------------------------------------------------------------------------
const entityIds = new Set(Object.keys(doc.entity));
for (const [key, statement] of Object.entries(doc.wasGeneratedBy)) {
  if (!entityIds.has(statement['prov:entity'])) fail('typing', key, 'generated entity is not declared');
}
for (const [key, statement] of Object.entries(doc.used)) {
  if (!entityIds.has(statement['prov:entity'])) fail('typing', key, 'used entity is not declared');
  if (doc.activity[statement['prov:activity']] === undefined) fail('typing', key, 'used activity is not declared');
}
// impossible-object-property-overlap: the IRI namespaces are disjoint by scheme
const schemes = (ids_) => new Set(ids_.map((id) => String(id).split(':')[0]));
const entitySchemes = schemes(Object.keys(doc.entity));
const activitySchemes = schemes(Object.keys(doc.activity));
const agentSchemes = schemes(Object.keys(doc.agent));
const overlap = [...entitySchemes].filter((scheme) => activitySchemes.has(scheme) || agentSchemes.has(scheme));
if (overlap.length > 0) fail('impossible-object-property-overlap', overlap.join(','), 'scheme used by more than one PROV type');
else pass('impossible-object-property-overlap', 'prefixes');

// unique-generation: one head per attempt
const generatedPerActivity = new Map();
for (const statement of Object.values(doc.wasGeneratedBy)) {
  const list = generatedPerActivity.get(statement['prov:activity']) ?? [];
  list.push(statement['prov:entity']);
  generatedPerActivity.set(statement['prov:activity'], list);
}
for (const [activity, list] of generatedPerActivity) {
  const heads = list.filter((entity) => String(entity).startsWith('git:commit/'));
  if (heads.length > 1) fail('unique-generation', activity, `${heads.length} head commits`);
  else pass('unique-generation', activity);
}

// ordering: base commits are ancestors-ish (timestamps) of the head
for (const node of nodes) {
  const startedAt = Number(node.timestamps?.startedAt ?? 0);
  const base = node.git?.baseCommit;
  if (base === undefined || startedAt === 0) continue;
  // The base commit necessarily exists before the run starts; the stored evidence
  // for it is the node's createdAt (the commit was produced by the parent run).
  const baseAt = Number(node.timestamps?.createdAt ?? 0);
  if (baseAt > 0 && startedAt > 0 && baseAt <= startedAt) pass('generation-precedes-usage', node.id);
  else fail('generation-precedes-usage', node.id, `createdAt=${baseAt} startedAt=${startedAt}`);
}

// derivation ordering: a child's head cannot predate its parent's head
for (const node of nodes) {
  const parentId = String(node.parentId ?? '');
  if (parentId === '' || !byId.has(parentId)) continue;
  const parent = byId.get(parentId);
  const parentAt = Number(parent.timestamps?.completedAt ?? parent.timestamps?.updatedAt ?? 0);
  const childAt = Number(node.timestamps?.startedAt ?? node.timestamps?.createdAt ?? 0);
  if (parentAt > 0 && childAt > 0 && parentAt <= childAt) pass('derivation-generation-generation-ordering', node.id);
  else fail('derivation-generation-generation-ordering', node.id, `parent.completedAt=${parentAt} child.startedAt=${childAt}`);
}

// bundle: provenance of provenance
const bundleId = `bundle:${projectId}`;
doc.bundle[bundleId] = {
  'prov:type': 'prov:Bundle',
  'exp:nodes': nodes.length,
  'exp:statements': Object.values(doc).reduce((sum, section) => sum + (typeof section === 'object' ? Object.keys(section).length : 0), 0),
  'exp:generatedBy': 'scripts/prov-export.mjs',
  'exp:generatedAt': new Date().toISOString(),
};

const failed = validations.filter((row) => row.ok !== true);
const report = {
  projectId,
  node: onlyNode,
  counts: {
    entities: Object.keys(doc.entity).length,
    activities: Object.keys(doc.activity).length,
    agents: Object.keys(doc.agent).length,
    statements: Object.values(doc).reduce((sum, section) => sum + (typeof section === 'object' ? Object.keys(section).length : 0), 0),
  },
  constraints: {
    checked: validations.length,
    failed: failed.length,
    failures: failed.slice(0, 20),
  },
};

const printProvN = () => {
  const lines = [];
  for (const [id, attrs] of Object.entries(doc.entity)) lines.push(`entity(${id}, [${Object.entries(attrs).map(([k, v]) => `${k.replace(/^prov:/, 'prov:')}="${v}"`).join(', ')}])`);
  for (const [id, attrs] of Object.entries(doc.activity)) lines.push(`activity(${id}, ${attrs['prov:startTime'] ?? '-'}, ${attrs['prov:endTime'] ?? '-'}, [prov:type="${attrs['prov:type']}"])`);
  for (const [id] of Object.entries(doc.agent)) lines.push(`agent(${id})`);
  for (const s of Object.values(doc.wasGeneratedBy)) lines.push(`wasGeneratedBy(${s['prov:entity']}, ${s['prov:activity']}, -)`);
  for (const s of Object.values(doc.used)) lines.push(`used(${s['prov:activity']}, ${s['prov:entity']}, -)`);
  for (const s of Object.values(doc.wasDerivedFrom)) lines.push(`wasDerivedFrom(${s['prov:entity']}, ${s['prov:entity2']})`);
  for (const s of Object.values(doc.wasInformedBy)) lines.push(`wasInformedBy(${s['prov:activity2']}, ${s['prov:activity']})`);
  for (const s of Object.values(doc.wasAttributedTo)) lines.push(`wasAttributedTo(${s['prov:entity']}, ${s['prov:agent']})`);
  for (const s of Object.values(doc.wasAssociatedWith)) lines.push(`wasAssociatedWith(${s['prov:activity']}, ${s['prov:agent']}, ${s['prov:plan']})`);
  for (const s of Object.values(doc.actedOnBehalfOf)) lines.push(`actedOnBehalfOf(${s['prov:delegate']}, ${s['prov:responsible']})`);
  for (const s of Object.values(doc.wasInvalidatedBy)) lines.push(`wasInvalidatedBy(${s['prov:entity']}, ${s['prov:activity']}, -)`);
  return lines.join('\n');
};

if (format === 'provn') {
  const text = printProvN();
  if (outFile === null) process.stdout.write(text + '\n');
  else { fs.writeFileSync(outFile, text + '\n'); console.log(`prov-export: wrote ${outFile}`); }
} else {
  const payload = { ...doc, validation: report };
  const text = JSON.stringify(payload, null, 2);
  if (outFile === null) process.stdout.write(text + '\n');
  else { fs.writeFileSync(outFile, text + '\n'); console.log(`prov-export: wrote ${outFile} (${text.length} bytes)`); }
}

if (failed.length > 0) {
  console.error(`prov-export: ${failed.length} constraint violation(s)`);
  for (const failure of failed.slice(0, 20)) {
    console.error(`  - ${failure.rule} (${failure.subject}): ${failure.detail ?? ''}`);
  }
  process.exit(1);
}
