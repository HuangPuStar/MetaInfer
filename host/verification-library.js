/**
 * Global verification-point library.
 *
 * This is deliberately outside the per-project DSH domain: a verification point
 * learned from one checkout must remain available to other targets, projects and
 * future audits. It stores concrete reusable points (vpt-*), their revisions and
 * the per-project library chat. High-level issue patterns (chk-*) stay in
 * host/formal-patterns.js as versioned seed knowledge.
 *
 * The file is user-inspectable JSON at
 *   <DSH_HOME>/storages/metainfer_research_lab_library/library.json
 * with an append-only mutation log next to it. Git export can be layered on
 * later without changing the point ids or the target link records.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { dshHome } from './store.js';

const POINT_KINDS = ['risk', 'property', 'assumption', 'coverage', 'fidelity'];
const LEVELS = ['low', 'medium', 'high'];
const CONTENT_FIELDS = ['title', 'category', 'kind', 'description', 'evidence', 'obligation', 'appliesWhen', 'notAppliesWhen', 'severity', 'confidence', 'patternId', 'patternTitle', 'references'];

const clip = (value, max) => String(value ?? '').slice(0, max);
const normalize = (value) => String(value ?? '').trim().toLowerCase();

function cleanReferences(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 20).map((row) => ({
    title: clip(row?.title ?? row?.name ?? '', 300),
    url: clip(row?.url ?? '', 1000),
  })).filter((row) => row.title !== '' || row.url !== '').slice(0, 10);
}

function cleanSource(value) {
  if (value === null || value === undefined || typeof value !== 'object') return null;
  return {
    projectId: clip(value.projectId ?? '', 80) || null,
    targetId: clip(value.targetId ?? '', 80) || null,
    nodeId: clip(value.nodeId ?? '', 80) || null,
    commit: clip(value.commit ?? '', 80) || null,
    path: clip(value.path ?? '', 500) || null,
    at: Number.isFinite(Number(value.at)) ? Number(value.at) : null,
  };
}

function pointSnapshot(point) {
  return {
    revision: point.revision - 1,
    title: point.title,
    category: point.category,
    kind: point.kind,
    description: point.description,
    evidence: point.evidence,
    obligation: point.obligation,
    appliesWhen: point.appliesWhen,
    notAppliesWhen: point.notAppliesWhen,
    severity: point.severity,
    confidence: point.confidence,
    patternId: point.patternId,
    patternTitle: point.patternTitle,
    references: point.references,
    updatedAt: point.updatedAt,
  };
}

function defaultPath() {
  return path.join(dshHome(), 'storages', 'metainfer_research_lab_library', 'library.json');
}

export function createVerificationLibrary({ file = defaultPath(), eventsFile = null, now = Date.now } = {}) {
  const filePath = file;
  const eventPath = eventsFile ?? path.join(path.dirname(filePath), 'library-events.jsonl');
  let data = null;
  let loading = null;
  let writeChain = Promise.resolve();

  async function load() {
    if (data !== null) return data;
    if (loading !== null) return loading;
    loading = (async () => {
      try {
        const raw = await fsp.readFile(filePath, 'utf8');
        const parsed = JSON.parse(raw);
        data = {
          version: 1,
          points: Array.isArray(parsed?.points) ? parsed.points : [],
          chats: parsed?.chats !== null && typeof parsed?.chats === 'object' ? parsed.chats : {},
        };
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
        data = { version: 1, points: [], chats: {} };
        await persist();
      }
      return data;
    })();
    try { return await loading; } finally { loading = null; }
  }

  async function persist() {
    if (data === null) return;
    const dir = path.dirname(filePath);
    await fsp.mkdir(dir, { recursive: true });
    const temp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    await fsp.writeFile(temp, JSON.stringify(data, null, 2) + '\n', 'utf8');
    await fsp.rename(temp, filePath);
  }

  async function log(event) {
    try {
      await fsp.mkdir(path.dirname(eventPath), { recursive: true });
      await fsp.appendFile(eventPath, JSON.stringify({ at: now(), ...event }) + '\n', 'utf8');
    } catch { /* the library is the source of truth; the log is best effort */ }
  }

  function queue(task) {
    const run = writeChain.then(task, task);
    writeChain = run.catch(() => {});
    return run;
  }

  function findPointIn(db, id) {
    return db.points.find((point) => point.id === id);
  }

  function toPoint(input, { by = 'agent', source = null } = {}) {
    const timestamp = now();
    return {
      id: `vpt-${randomUUID().replace(/-/g, '').slice(0, 8)}`,
      title: clip(input.title, 300),
      category: clip(input.category ?? 'general', 80),
      kind: POINT_KINDS.includes(input.kind) ? input.kind : 'risk',
      description: clip(input.description ?? '', 4000),
      evidence: clip(input.evidence ?? '', 6000),
      obligation: clip(input.obligation ?? '', 4000),
      appliesWhen: clip(input.appliesWhen ?? '', 2000),
      notAppliesWhen: clip(input.notAppliesWhen ?? '', 2000),
      severity: LEVELS.includes(input.severity) ? input.severity : 'medium',
      confidence: LEVELS.includes(input.confidence) ? input.confidence : 'medium',
      patternId: input.patternId ? clip(input.patternId, 80) : null,
      patternTitle: clip(input.patternTitle ?? '', 300),
      references: cleanReferences(input.references),
      source: cleanSource(source ?? input.source),
      status: 'draft',
      revision: 1,
      createdBy: by,
      updatedBy: by,
      createdAt: timestamp,
      updatedAt: timestamp,
      history: [],
    };
  }

  function scorePoint(point, query) {
    const text = normalize(query);
    if (text === '') return 1;
    const tokens = text.split(/[\s,;|/，。；、]+/).filter((token) => token.length > 0);
    const title = normalize(point.title);
    const body = normalize([point.description, point.evidence, point.obligation, point.category, point.kind,
      point.appliesWhen, point.notAppliesWhen, point.source?.nodeId, point.source?.targetId].join(' '));
    let score = 0;
    for (const token of tokens) {
      if (title.includes(token)) score += 5;
      if (body.includes(token)) score += 2;
    }
    if (score === 0 && text.length >= 2 && body.includes(text)) score += 2;
    return score;
  }

  const api = {
    file: filePath,
    eventFile: eventPath,
    async listPoints() {
      const db = await load();
      return [...db.points].sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
    },
    async searchPoints(query = '', { limit = 20, status = '', kind = '' } = {}) {
      const db = await load();
      const rows = db.points
        .filter((point) => (status === '' || point.status === status))
        .filter((point) => (kind === '' || point.kind === kind))
        .map((point) => ({ point, score: scorePoint(point, query) }))
        .filter((row) => query.trim() === '' || row.score > 0)
        .sort((a, b) => b.score - a.score || (Number(b.point.updatedAt) || 0) - (Number(a.point.updatedAt) || 0));
      return rows.slice(0, Math.max(1, Math.min(100, Number(limit) || 20))).map((row) => row.point);
    },
    async getPoint(id) {
      const db = await load();
      return findPointIn(db, String(id ?? ''));
    },
    async findPointByTitle(title) {
      const db = await load();
      const wanted = normalize(title);
      if (wanted === '') return undefined;
      return db.points.find((point) => normalize(point.title) === wanted);
    },
    async createPoint(input = {}, options = {}) {
      return queue(async () => {
        const db = await load();
        const title = clip(input.title, 300).trim();
        if (title === '') throw new Error('point title is required');
        const duplicate = db.points.find((point) => normalize(point.title) === normalize(title));
        if (duplicate !== undefined) {
          const error = new Error('a verification point with this title already exists');
          error.code = 'point_duplicate';
          error.pointId = duplicate.id;
          throw error;
        }
        const source = options.source ?? input.source ?? null;
        const point = toPoint({ ...input, title }, { by: options.by ?? input.by ?? 'agent', source });
        db.points.push(point);
        await persist();
        await log({ kind: 'point.created', pointId: point.id, by: point.createdBy, source: point.source, title: point.title });
        return point;
      });
    },
    async updatePoint(id, patch = {}, options = {}) {
      return queue(async () => {
        const db = await load();
        const point = findPointIn(db, String(id ?? ''));
        if (point === undefined) {
          const error = new Error('verification point not found');
          error.code = 'point_not_found';
          throw error;
        }
        const by = options.by ?? 'agent';
        if (by === 'agent' && point.status !== 'draft') {
          const error = new Error('only draft verification points can be updated by the agent; ask the human to move it back to draft');
          error.code = 'point_not_draft';
          throw error;
        }
        const next = { ...point };
        let changed = false;
        for (const field of CONTENT_FIELDS) {
          if (patch[field] === undefined) continue;
          let value;
          if (field === 'references') value = cleanReferences(patch[field]);
          else if (field === 'kind') value = POINT_KINDS.includes(patch[field]) ? patch[field] : point.kind;
          else if (field === 'severity' || field === 'confidence') value = LEVELS.includes(patch[field]) ? patch[field] : point[field];
          else value = clip(patch[field], field === 'title' ? 300 : (field === 'evidence' ? 6000 : 4000));
          if (JSON.stringify(value) !== JSON.stringify(point[field])) { next[field] = value; changed = true; }
        }
        if (!changed) return point;
        next.history = [...(Array.isArray(point.history) ? point.history : []), pointSnapshot(point)].slice(-10);
        next.revision = (Number(point.revision) || 1) + 1;
        next.updatedAt = now();
        next.updatedBy = by;
        next.status = 'draft';
        if (by === 'human') next.updatedBy = 'human';
        db.points = db.points.map((row) => (row.id === point.id ? next : row));
        await persist();
        await log({ kind: 'point.updated', pointId: point.id, by, revision: next.revision });
        return next;
      });
    },
    async reviewPoint(id, decision, { by = 'human', note = '' } = {}) {
      return queue(async () => {
        const db = await load();
        const point = findPointIn(db, String(id ?? ''));
        if (point === undefined) {
          const error = new Error('verification point not found');
          error.code = 'point_not_found';
          throw error;
        }
        if (!['draft', 'published', 'deprecated'].includes(decision)) {
          const error = new Error('decision must be draft, published or deprecated');
          error.code = 'bad_request';
          throw error;
        }
        const timestamp = now();
        const next = {
          ...point,
          status: decision,
          reviewedBy: by,
          reviewedAt: timestamp,
          reviewNote: clip(note, 2000),
          updatedAt: timestamp,
        };
        db.points = db.points.map((row) => (row.id === point.id ? next : row));
        await persist();
        await log({ kind: 'point.reviewed', pointId: point.id, decision, by });
        return next;
      });
    },
    async getChat(projectId) {
      const db = await load();
      const chat = db.chats[String(projectId ?? '')];
      if (chat !== undefined) return chat;
      return { projectId: String(projectId ?? ''), sessionId: '', sourceTargetId: null, messages: [], pending: null };
    },
    async saveChat(projectId, chat) {
      return queue(async () => {
        const db = await load();
        db.chats[String(projectId ?? '')] = {
          projectId: String(projectId ?? ''),
          sessionId: typeof chat?.sessionId === 'string' ? chat.sessionId : '',
          sourceTargetId: chat?.sourceTargetId ? String(chat.sourceTargetId) : null,
          messages: Array.isArray(chat?.messages) ? chat.messages.slice(-120) : [],
          pending: chat?.pending ?? null,
          updatedAt: now(),
        };
        await persist();
        return db.chats[String(projectId ?? '')];
      });
    },
  };
  return api;
}

let shared = null;

/** Shared instance used by the Host; tests inject a temp one instead. */
export function getVerificationLibrary() {
  if (shared === null) shared = createVerificationLibrary();
  return shared;
}
