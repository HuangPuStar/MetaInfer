// #region layered DAG layout (no graph library; see docs/03-ui-spec §6.1)
function nodeTimeOf(node) {
  return numberOr(nodeTimestampsOf(node).createdAt, 0);
}

/**
 * Recency used by the task list: a finished node is ordered by its
 * completion time, an active/planned node by its last activity or creation.
 * The task list shows the newest task first.
 */
function nodeRecencyOf(node) {
  const timestamps = nodeTimestampsOf(node);
  const completedAt = finiteNumber(timestamps.completedAt);
  if (completedAt !== null && completedAt > 0) return completedAt;
  const lastActivityAt = finiteNumber(timestamps.lastActivityAt);
  if (lastActivityAt !== null && lastActivityAt > 0) return lastActivityAt;
  return numberOr(timestamps.createdAt, 0);
}

/** Stable ordering helper: creation time, then the original list order. */
function creationOrder(leftNode, leftOrder, rightNode, rightOrder) {
  const leftAt = nodeTimeOf(leftNode);
  const rightAt = nodeTimeOf(rightNode);
  if (leftAt !== rightAt) return leftAt - rightAt;
  return leftOrder - rightOrder;
}

/**
 * Layered layout: depth = parent depth + 1, one layer per column, one card per
 * row cell, each layer vertically centred. Returns card positions plus canvas
 * bounds. Single-parent MVP: the first edge into a node wins.
 */
function computeLayout(nodes, edges) {
  if (nodes.length === 0) return { positions: new Map(), width: 0, height: 0, depth: 0 };
  const recordById = new Map();
  const orderById = new Map();
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index];
    const id = nodeIdOf(node);
    if (!id) continue;
    recordById.set(id, node);
    orderById.set(id, index);
  }
  const parentOf = new Map();
  const childrenOf = new Map();
  const addChild = (parentId, childId) => {
    const existing = childrenOf.get(parentId);
    if (existing === undefined) childrenOf.set(parentId, [childId]);
    else existing.push(childId);
  };
  for (const edge of edges) {
    if (!recordById.has(edge.from) || !recordById.has(edge.to) || edge.from === edge.to) continue;
    if (parentOf.has(edge.to)) continue;
    parentOf.set(edge.to, edge.from);
    addChild(edge.from, edge.to);
  }
  for (const id of recordById.keys()) {
    if (parentOf.has(id)) continue;
    const parent = nodeParentIdOf(recordById.get(id));
    if (parent && parent !== id && recordById.has(parent)) {
      parentOf.set(id, parent);
      addChild(parent, id);
    }
  }
  const depth = new Map();
  const roots = [];
  for (const id of recordById.keys()) if (!parentOf.has(id)) roots.push(id);
  roots.sort((left, right) => creationOrder(recordById.get(left), orderById.get(left), recordById.get(right), orderById.get(right)));
  const queue = roots.map((id) => ({ id, depth: 0 }));
  let guard = 0;
  while (queue.length > 0 && guard < 10000) {
    guard += 1;
    const current = queue.shift();
    if (depth.has(current.id)) continue;
    depth.set(current.id, current.depth);
    const children = (childrenOf.get(current.id) || []).slice().sort((left, right) =>
      creationOrder(recordById.get(left), orderById.get(left), recordById.get(right), orderById.get(right)));
    for (const child of children) if (!depth.has(child)) queue.push({ id: child, depth: current.depth + 1 });
  }
  for (const id of recordById.keys()) if (!depth.has(id)) depth.set(id, 0);
  let maxDepth = 0;
  for (const value of depth.values()) if (value > maxDepth) maxDepth = value;
  const layers = [];
  for (let index = 0; index <= maxDepth; index += 1) layers.push([]);
  for (const id of recordById.keys()) layers[depth.get(id)].push(id);
  for (const layer of layers) {
    layer.sort((left, right) => creationOrder(recordById.get(left), orderById.get(left), recordById.get(right), orderById.get(right)));
  }
  const positions = new Map();
  const columnWidth = NODE_W + GAP_X;
  const rowHeight = NODE_H + GAP_Y;
  let maxRows = 1;
  for (const layer of layers) if (layer.length > maxRows) maxRows = layer.length;
  for (let column = 0; column < layers.length; column += 1) {
    const layer = layers[column];
    const top = CANVAS_PAD + ((maxRows - layer.length) / 2) * rowHeight;
    for (let rowIndex = 0; rowIndex < layer.length; rowIndex += 1) {
      positions.set(layer[rowIndex], {
        x: CANVAS_PAD + column * columnWidth,
        y: top + rowIndex * rowHeight,
      });
    }
  }
  return {
    positions,
    width: CANVAS_PAD * 2 + layers.length * columnWidth - GAP_X,
    height: CANVAS_PAD * 2 + maxRows * rowHeight - GAP_Y,
    depth: maxDepth,
  };
}

/** Bezier edge from the right edge of the parent card to the left edge of the child. */
function edgePath(from, to) {
  const x1 = from.x + NODE_W;
  const y1 = from.y + NODE_H / 2;
  const x2 = to.x;
  const y2 = to.y + NODE_H / 2;
  const bend = Math.max(36, Math.abs(x2 - x1) * 0.5);
  return 'M ' + x1 + ' ' + y1 + ' C ' + (x1 + bend) + ' ' + y1 + ', ' + (x2 - bend) + ' ' + y2 + ', ' + x2 + ' ' + y2;
}

/** Ids on the selected node's ancestor/descendant paths (used for dimming). */
function relatedNodeIds(selectedId, edges) {
  const related = new Set();
  if (selectedId === null) return related;
  const parentOf = new Map();
  const childrenOf = new Map();
  for (const edge of edges) {
    parentOf.set(edge.to, edge.from);
    const existing = childrenOf.get(edge.from);
    if (existing === undefined) childrenOf.set(edge.from, [edge.to]);
    else existing.push(edge.to);
  }
  let cursor = parentOf.get(selectedId);
  let guard = 0;
  while (cursor !== undefined && guard < 10000) {
    guard += 1;
    related.add(cursor);
    cursor = parentOf.get(cursor);
  }
  const stack = (childrenOf.get(selectedId) || []).slice();
  guard = 0;
  while (stack.length > 0 && guard < 10000) {
    guard += 1;
    const id = stack.pop();
    if (related.has(id)) continue;
    related.add(id);
    for (const child of childrenOf.get(id) || []) stack.push(child);
  }
  return related;
}
/** Minimal markdown → React renderer for the in-app lineage preview: escape
 * everything, then re-introduce headings, bold, code, lists and paragraphs.
 * No raw HTML is ever injected. */
function renderMarkdownBlocks(text) {
  const lines = String(text ?? '').split('\n');
  const blocks = [];
  let paragraph = [];
  const flush = () => {
    if (paragraph.length === 0) return;
    const text = paragraph.join(' ');
    blocks.push({ type: 'p', text });
    paragraph = [];
  };
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading !== null) { flush(); blocks.push({ type: 'h', level: heading[1].length, text: heading[2] }); continue; }
    if (/^\s*[-*]\s+/.test(line)) { flush(); blocks.push({ type: 'li', text: line.replace(/^\s*[-*]\s+/, '') }); continue; }
    if (/^\s*\d+\.\s+/.test(line)) { flush(); blocks.push({ type: 'li', text: line.replace(/^\s*\d+\.\s+/, ''), ordered: true }); continue; }
    if (line.trim() === '') { flush(); continue; }
    paragraph.push(line.trim());
  }
  flush();
  const inline = (text) => {
    const parts = [];
    let rest = text;
    let key = 0;
    const pushText = (value) => { if (value !== '') parts.push(value); };
    while (rest !== '') {
      const bold = rest.indexOf('**');
      const code = rest.indexOf('`');
      const cut = [bold, code].filter((value) => value >= 0).sort((a, b) => a - b)[0];
      if (cut === undefined) { pushText(rest); break; }
      pushText(rest.slice(0, cut));
      const marker = cut === bold ? '**' : '`';
      const end = rest.indexOf(marker, cut + marker.length);
      if (end < 0) { pushText(rest.slice(cut)); break; }
      const content = rest.slice(cut + marker.length, end);
      key += 1;
      parts.push(marker === '**'
        ? h('strong', { key: 'b' + key }, content)
        : h('code', { key: 'c' + key }, content));
      rest = rest.slice(end + marker.length);
    }
    return parts;
  };
  return blocks.map((block, index) => {
    if (block.type === 'h') {
      const Tag = 'h' + Math.min(4, block.level + 1);
      return h(Tag, { key: 'md-' + index, className: 'rl-md-h' }, inline(block.text));
    }
    if (block.type === 'li') return h('div', { key: 'md-' + index, className: 'rl-md-li' }, (block.ordered ? '' : '• ') , inline(block.text));
    return h('p', { key: 'md-' + index, className: 'rl-md-p' }, inline(block.text));
  });
}

/** Build a focused markdown report for the lineage line of one node:
 * every ancestor (root first), the node itself, then its first-level
 * children, each with the key fields an operator scans for. */
function buildLineageReport(project, selectedId, nodes, edges, t) {
  const nodeById = new Map();
  for (const node of asArray(nodes)) nodeById.set(nodeIdOf(node), node);
  const root = nodeById.get(selectedId);
  if (root === undefined) return null;
  const parentOf = new Map();
  const childrenOf = new Map();
  for (const edge of asArray(edges)) {
    const up = parentOf.get(edge.to);
    if (up === undefined) parentOf.set(edge.to, [edge.from]);
    else if (!up.includes(edge.from)) up.push(edge.from);
    const list = childrenOf.get(edge.from);
    if (list === undefined) childrenOf.set(edge.from, [edge.to]);
    else list.push(edge.to);
  }
  // Collect every ancestor chain (multi-parent merge nodes get all of
  // them), root-first per chain, and record the chain each ancestor is on.
  // Every direct parent of the selected node gets a chain label (P1, P2, ...).
  // BFS upward from each; an ancestor that is itself a merge node walks ALL
  // of its parents too, inheriting the same chain label. Depth 1 = direct
  // parent, 2 = grandparent, and so on.
  const ancestors = [];
  const seen = new Set();
  const directParents = [...new Set([...(parentOf.get(selectedId) ?? [])])];
  directParents.forEach((parentId, chainIndex) => {
    const label = 'P' + (chainIndex + 1);
    const queue = [{ id: parentId, depth: 1 }];
    const seenChain = new Set();
    let guard = 0;
    while (queue.length > 0 && guard < 10000) {
      guard += 1;
      const step = queue.shift();
      if (seenChain.has(step.id + ':' + step.depth)) continue;
      seenChain.add(step.id + ':' + step.depth);
      const node = nodeById.get(step.id);
      if (node === undefined) continue;
      if (!seen.has(step.id)) {
        seen.add(step.id);
        ancestors.push({ node, chain: label, depth: step.depth });
      }
      for (const parent of parentOf.get(step.id) ?? []) {
        if (!seenChain.has(parent + ':' + (step.depth + 1))) queue.push({ id: parent, depth: step.depth + 1 });
      }
    }
  });
  ancestors.sort((a, b) => b.depth - a.depth || String(nodeIdOf(a.node)).localeCompare(String(nodeIdOf(b.node))));
  const children = (childrenOf.get(selectedId) ?? [])
    .map((id) => nodeById.get(id))
    .filter((node) => node !== undefined);
  const row = (node, role) => {
    const id = nodeIdOf(node);
    const status = nodeStatusOf(node);
    const title = firstString(asObject(node).title);
    const timebox = finiteNumber(asObject(node).timeboxMinutes);
    const report = nodeReportTextOf(node);
    const summary = firstString(asObject(asObject(node).report).summary);
    const error = firstString(asObject(node).error?.message ?? asObject(node).error);
    const record = asObject(node);
    // 运行结果: attempt count, wall duration, head commit, token usage.
    const attempts = Array.isArray(record.attempts) ? record.attempts.length : (Number(record.currentAttempt) || 0);
    const startedAt = finiteNumber(record.timestamps?.startedAt);
    const completedAt = finiteNumber(record.timestamps?.completedAt);
    const durationMs = startedAt !== null && completedAt !== null ? Math.max(0, completedAt - startedAt) : null;
    const usage = asObject(record.usage);
    const totalTokens = finiteNumber(usage.totalTokens);
    const headCommit = firstString(record.git?.headCommit).slice(0, 12);
    return { id, role, status, title, timebox, summary, report, error, attempts, durationMs, totalTokens, headCommit };
  };
  const lines = [];
  lines.push('# ' + t('ws.lineage.title', { id: selectedId }));
  lines.push('');
  lines.push('- ' + t('ws.lineage.project') + ': ' + firstString(asObject(project).name, selectedId));
  lines.push('- ' + t('ws.lineage.createdAt') + ': ' + new Date().toISOString());
  lines.push('- ' + t('ws.lineage.counts', { ancestors: ancestors.length, children: children.length }));
  lines.push('');
  const section = (label, rows) => {
    if (rows.length === 0) return;
    lines.push('## ' + label);
    lines.push('');
    for (const entry of rows) {
      const chainLabel = entry.chain !== undefined && entry.chain !== '' ? ' [' + entry.chain + ']' : '';
      lines.push('### ' + entry.id + ' · ' + entry.title + ' (' + entry.status + ')' + chainLabel);
      const facts = [];
      if (entry.attempts > 0) facts.push(t('ws.lineage.attempts') + ' ' + entry.attempts);
      if (entry.durationMs !== null) facts.push(t('ws.lineage.duration') + ' ' + Math.round(entry.durationMs / 60000) + ' min');
      if (entry.totalTokens !== null && entry.totalTokens > 0) facts.push(t('ws.lineage.tokens') + ' ' + entry.totalTokens);
      if (entry.headCommit !== '') facts.push('HEAD ' + entry.headCommit);
      if (facts.length > 0) lines.push('- ' + t('ws.lineage.result') + ': ' + facts.join(' · '));
      if (entry.timebox !== null) lines.push('- ' + t('ws.lineage.timebox') + ': ' + entry.timebox + ' min');
      if (entry.summary !== '') lines.push('- ' + t('ws.lineage.summary') + ': ' + entry.summary);
      if (entry.error !== '') lines.push('- ' + t('ws.lineage.error') + ': ' + entry.error);
      if (entry.report !== '') {
        lines.push('');
        lines.push(entry.report.length > 4000 ? entry.report.slice(0, 4000) + '\n…' : entry.report);
      }
      lines.push('');
    }
  };
  section(t('ws.lineage.ancestors'), ancestors.map((entry) => ({ ...row(entry.node, 'ancestor'), chain: entry.chain })));
  section(t('ws.lineage.self'), [row(root, 'self')]);
  section(t('ws.lineage.children'), children.map((node) => row(node, 'child')));
  return {
    id: selectedId,
    fileName: 'lineage-' + selectedId + '.md',
    text: lines.join('\n'),
    count: ancestors.length + 1 + children.length,
    counts: { ancestors: ancestors.length, children: children.length },
  };
}

// #endregion
