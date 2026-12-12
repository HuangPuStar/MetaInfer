/**
 * Read-only exploration API for the question agent.
 *
 * Every action accepts batches and returns compact rows with explicit truncation
 * metadata, so the model can resolve a whole neighbourhood in one tool call
 * instead of one id per round trip.
 */
const MAX_IDS = 50;
const MAX_NODES = 80;
const MAX_REPORT = 2000;

const unique = (values) => [...new Set((Array.isArray(values) ? values : []).map(String).filter(Boolean))];

function summaryOf(node) {
  return { id: node.id, title: String(node.title ?? ''), status: node.status ?? null };
}

function detailOf(node, include) {
  const base = summaryOf(node);
  if (include !== 'report') return base;
  return {
    ...base,
    parents: Array.isArray(node.parentIds) && node.parentIds.length > 0 ? node.parentIds.map(String) : (node.parentId ? [String(node.parentId)] : []),
    headCommit: node.git?.headCommit ?? null,
    report: String(node.report?.summary ?? node.reportText ?? '').slice(0, MAX_REPORT),
    error: node.error?.message ?? null,
  };
}

function childIdsOf(store, projectId, nodeId) {
  return store.listNodes(projectId)
    .filter((child) => {
      const parents = Array.isArray(child.parentIds) && child.parentIds.length > 0 ? child.parentIds.map(String) : (child.parentId ? [String(child.parentId)] : []);
      return parents.includes(String(nodeId));
    })
    .map((child) => String(child.id));
}

function parentIdsOf(node) {
  return Array.isArray(node?.parentIds) && node.parentIds.length > 0 ? node.parentIds.map(String) : (node?.parentId ? [String(node.parentId)] : []);
}

function questionIndex(store, projectId) {
  const rows = store.listQuestions(projectId);
  const byId = new Map(rows.map((row) => [String(row.id), row]));
  const childrenOf = new Map();
  const parentOf = new Map();
  for (const row of rows) {
    const refs = Array.isArray(row.anchors?.refs) ? row.anchors.refs.map(String) : [];
    const parent = refs.find((ref) => byId.has(ref) && ref !== String(row.id));
    if (parent === undefined) continue;
    parentOf.set(String(row.id), parent);
    const list = childrenOf.get(parent) ?? [];
    list.push(String(row.id));
    childrenOf.set(parent, list);
  }
  return { byId, childrenOf, parentOf };
}

function questionNode(index, id, depth, budget) {
  const row = index.byId.get(String(id));
  if (row === undefined) return null;
  const node = {
    id: row.id,
    text: String(row.text ?? '').slice(0, 160),
    status: row.status,
    kind: row.kind ?? 'question',
    parent: index.parentOf.get(String(id)) ?? null,
    anchors: {
      nodes: (row.anchors?.nodes ?? []).map(String).slice(0, MAX_IDS),
      clusters: (row.anchors?.clusters ?? []).map(String).slice(0, MAX_IDS),
    },
    children: [],
  };
  budget.count += 1;
  if (depth > 1) {
    for (const childId of index.childrenOf.get(String(id)) ?? []) {
      if (budget.count >= budget.max) { budget.truncated = true; break; }
      const child = questionNode(index, childId, depth - 1, budget);
      if (child !== null) node.children.push(child);
    }
  }
  return node;
}

export function explore(store, projectId, args = {}) {
  const action = String(args.action ?? '');
  const ids = unique(args.ids ?? args.id ?? args.nodeIds).slice(0, MAX_IDS);
  const include = String(args.include ?? 'summary');
  const limit = Math.max(1, Math.min(50, Number.isFinite(Number(args.limit)) ? Number(args.limit) : 20));

  if (action === 'node_get') {
    const nodes = [];
    const missing = [];
    for (const id of ids) {
      const node = store.getNode(projectId, id);
      if (node === undefined) missing.push(id);
      else nodes.push(detailOf(node, include));
    }
    return { action, requested: ids.length, nodes, missing, truncated: ids.length >= MAX_IDS };
  }

  if (action === 'node_search') {
    const text = String(args.text ?? args.query ?? '').toLowerCase();
    const status = String(args.status ?? '');
    const tag = String(args.tag ?? '');
    const parentId = String(args.parentId ?? '');
    const all = store.listNodes(projectId).filter((node) => {
      if (status !== '' && node.status !== status) return false;
      if (text !== '' && !String(node.title ?? '').toLowerCase().includes(text)) return false;
      if (tag !== '' && !(Array.isArray(node.tags) ? node.tags : []).map(String).includes(tag)) return false;
      if (parentId !== '' && !parentIdsOf(node).includes(parentId)) return false;
      return true;
    });
    const cursor = Math.max(0, Number.isFinite(Number(args.cursor)) ? Number(args.cursor) : 0);
    const page = all.slice(cursor, cursor + limit).map(summaryOf);
    return {
      action, total: all.length, returned: page.length,
      nextCursor: cursor + page.length < all.length ? cursor + page.length : null,
      nodes: page,
    };
  }

  if (action === 'node_expand') {
    const depth = Math.max(1, Math.min(2, Number.isFinite(Number(args.depth)) ? Number(args.depth) : 1));
    const direction = String(args.direction ?? 'both');
    const seen = new Set(ids);
    const nodesById = new Map();
    const edges = [];
    for (const id of ids) {
      const node = store.getNode(projectId, id);
      if (node !== undefined) nodesById.set(id, node);
    }
    let frontier = [...ids];
    for (let level = 0; level < depth; level += 1) {
      const next = [];
      for (const id of frontier) {
        if (nodesById.size >= MAX_NODES) break;
        const node = nodesById.get(id) ?? store.getNode(projectId, id);
        const neighbours = [];
        if (direction !== 'down') {
          for (const parentId of parentIdsOf(node)) neighbours.push([parentId, id, 'up']);
        }
        if (direction !== 'up') {
          for (const childId of childIdsOf(store, projectId, id)) neighbours.push([id, childId, 'down']);
        }
        for (const [from, to, dir] of neighbours) {
          if (!seen.has(from)) {
            seen.add(from); next.push(from);
            const parent = store.getNode(projectId, from);
            if (parent !== undefined) nodesById.set(from, parent);
          }
          if (!seen.has(to)) {
            seen.add(to); next.push(to);
            const child = store.getNode(projectId, to);
            if (child !== undefined) nodesById.set(to, child);
          }
          edges.push({ from, to, direction: dir });
        }
      }
      frontier = next.slice(0, MAX_NODES);
    }
    const nodes = [...nodesById.values()].slice(0, MAX_NODES).map(summaryOf);
    return {
      action, depth, requestedEdges: edges.length,
      nodes, edges: edges.slice(0, MAX_NODES * 2),
      truncated: nodesById.size > MAX_NODES,
    };
  }

  if (action === 'cluster_get') {
    const clusterIds = unique(args.ids ?? args.id ?? args.clusterId ?? args.clusterIds).slice(0, MAX_IDS);
    const clusters = [];
    const missing = [];
    for (const id of clusterIds) {
      const row = store.getCollection(projectId, id);
      if (row === undefined) { missing.push(id); continue; }
      const members = Array.isArray(row.members) ? row.members : [];
      const nodeIds = members.filter((member) => member.type === 'node').map((member) => String(member.id));
      const childClusterIds = members.filter((member) => member.type === 'collection').map((member) => String(member.id));
      clusters.push({
        id: row.id, name: String(row.name ?? ''),
        nodeIds: nodeIds.slice(0, MAX_IDS), childClusterIds: childClusterIds.slice(0, MAX_IDS),
        nodeCount: nodeIds.length, clusterCount: childClusterIds.length,
        nodes: args.includeMembers === true
          ? nodeIds.slice(0, MAX_IDS).map((nodeId) => summaryOf(store.getNode(projectId, nodeId) ?? { id: nodeId, title: '' }))
          : undefined,
      });
    }
    return { action, clusters, missing, truncated: clusterIds.length >= MAX_IDS };
  }

  if (action === 'commit_get') {
    const commits = unique(args.commits ?? args.commit ?? args.ids).slice(0, MAX_IDS);
    const rows = [];
    for (const commit of commits) {
      const nodes = store.listNodes(projectId)
        .filter((node) => String(node.git?.headCommit ?? '') === commit)
        .slice(0, MAX_NODES)
        .map(summaryOf);
      rows.push({ commit, nodeCount: nodes.length, nodes });
    }
    return { action, commits: rows };
  }

  if (action === 'question_get') {
    const hierarchy = questionIndex(store, projectId);
    const questionIds = unique(args.ids ?? args.id ?? args.questionId ?? args.questionIds).slice(0, MAX_IDS);
    const questions = [];
    const missing = [];
    for (const id of questionIds) {
      const row = store.getQuestion(projectId, id);
      if (row === undefined) { missing.push(id); continue; }
      questions.push({
        id: row.id, text: String(row.text ?? '').slice(0, 200), status: row.status,
        kind: row.kind ?? 'question',
        anchors: {
          nodes: (row.anchors?.nodes ?? []).map(String).slice(0, MAX_IDS),
          clusters: (row.anchors?.clusters ?? []).map(String).slice(0, MAX_IDS),
          refs: (row.anchors?.refs ?? []).map(String).slice(0, MAX_IDS),
        },
        answer: row.answer?.text ? String(row.answer.text).slice(0, 600) : null,
        messages: (row.messages ?? []).slice(-6).map((message) => ({ role: message.role, text: String(message.text ?? '').slice(0, 400) })),
        parent: hierarchy.parentOf.get(String(id)) ?? null,
        children: (hierarchy.childrenOf.get(String(id)) ?? []).slice(0, MAX_IDS),
      });
    }
    return { action, questions, missing, truncated: questionIds.length >= MAX_IDS };
  }

  if (action === 'question_tree') {
    const hierarchy = questionIndex(store, projectId);
    const rootId = String(args.id ?? args.questionId ?? '');
    const depth = Math.max(1, Math.min(4, Number.isFinite(Number(args.depth)) ? Number(args.depth) : 3));
    const budget = { count: 0, max: Math.max(1, Math.min(80, Number.isFinite(Number(args.limit)) ? Number(args.limit) : 60)), truncated: false };
    if (rootId !== '') {
      const node = questionNode(hierarchy, rootId, depth, budget);
      if (node === null) return { action, error: 'question not found', id: rootId };
      return { action, depth, root: node, returned: budget.count, truncated: budget.truncated };
    }
    const roots = [];
    for (const [id] of hierarchy.byId) {
      if (hierarchy.parentOf.has(id)) continue;
      if (budget.count >= budget.max) { budget.truncated = true; break; }
      const node = questionNode(hierarchy, id, depth, budget);
      if (node !== null) roots.push(node);
    }
    return { action, depth, roots, returned: budget.count, truncated: budget.truncated };
  }

  if (action === 'question_search') {
    const status = String(args.status ?? '');
    const text = String(args.text ?? '').toLowerCase();
    const all = store.listQuestions(projectId).filter((row) => {
      if (status !== '' && row.status !== status) return false;
      if (text !== '' && !String(row.text ?? '').toLowerCase().includes(text)) return false;
      return true;
    });
    const cursor = Math.max(0, Number.isFinite(Number(args.cursor)) ? Number(args.cursor) : 0);
    const page = all.slice(cursor, cursor + limit).map((row) => ({ id: row.id, text: String(row.text ?? '').slice(0, 160), status: row.status }));
    return { action, total: all.length, returned: page.length, nextCursor: cursor + page.length < all.length ? cursor + page.length : null, questions: page };
  }

  return { action, error: 'unknown action' };
}
