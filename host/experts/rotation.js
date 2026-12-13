/**
 * B23 rotation primitive. An expert that has owned the same branch for more
 * than N days is rotated deterministically to the next active expert. The
 * module is pure; the service persists the resulting assignment.
 */
import { branchIdOf as canonicalBranchIdOf } from './hierarchy.js';

export const DEFAULT_ROTATION_DAYS = 14;
export const DAY_MS = 24 * 60 * 60_000;

/** Walk parent links to the canonical branch root; cycles agree across all entry points. */
export function branchIdOf(node, nodes) {
  if (!node || typeof node.id !== 'string' || !node.id) return node?.id ?? null;
  let byId = nodes instanceof Map
    ? nodes
    : new Map((Array.isArray(nodes) ? nodes : []).filter((row) => row?.id).map((row) => [row.id, row]));
  if (!byId.has(node.id)) {
    byId = new Map(byId);
    byId.set(node.id, node);
  }
  return canonicalBranchIdOf(node.id, byId) ?? node.id;
}

/**
 * @param {{nodes?: Array<object>, experts?: Array<string>, rotations?: object,
 *          now?: number, maxDays?: number}} input
 * @returns {{due: Array<object>, assignments: Array<object>}}
 */
export function rotationPlan({ nodes = [], experts = [], rotations = {}, now = Date.now(), maxDays = DEFAULT_ROTATION_DAYS } = {}) {
  const list = Array.isArray(nodes) ? nodes : [];
  const byId = new Map(list.filter((row) => row?.id).map((row) => [row.id, row]));
  const active = [...new Set((Array.isArray(experts) ? experts : []).filter((id) => typeof id === 'string' && id))].sort();
  const windowMs = Math.max(1, Number(maxDays) || DEFAULT_ROTATION_DAYS) * DAY_MS;
  const byExpertBranch = new Map();
  for (const node of list) {
    const expertId = typeof node?.createdBy === 'string' ? node.createdBy : '';
    if (!expertId || !active.includes(expertId)) continue;
    const branchId = branchIdOf(node, byId) ?? node.id;
    const createdAt = Number(node?.expertAssignedAt ?? node?.timestamps?.createdAt);
    if (!Number.isFinite(createdAt)) continue;
    const key = `${expertId}\u0000${branchId}`;
    const previous = byExpertBranch.get(key);
    if (!previous) {
      byExpertBranch.set(key, { expertId, branchId, since: createdAt, nodeIds: [node.id] });
    } else {
      if (createdAt < previous.since) previous.since = createdAt;
      previous.nodeIds.push(node.id);
    }
  }
  const rotationMap = rotations && typeof rotations === 'object' ? rotations : {};
  const assignments = [...byExpertBranch.values()].map((row) => ({
    ...row,
    nodeIds: row.nodeIds.slice(0, 200),
    rotatedAt: Number(rotationMap[row.branchId]?.rotatedAt) || null,
  }));
  const rowsByBranch = new Map();
  for (const row of assignments) {
    if (!rowsByBranch.has(row.branchId)) rowsByBranch.set(row.branchId, []);
    rowsByBranch.get(row.branchId).push(row);
  }
  const due = [];
  for (const [branchId, rows] of rowsByBranch) {
    const record = rotationMap[branchId] ?? null;
    const lastRotation = Number(record?.rotatedAt);
    const hasRotation = Number.isFinite(lastRotation) && lastRotation > 0;
    const sortedRows = [...rows].sort((a, b) => (a.since - b.since) || String(a.expertId).localeCompare(String(b.expertId)));
    const recordOwner = (typeof record?.nextExpertId === 'string' && active.includes(record.nextExpertId))
      ? record.nextExpertId
      : ((typeof record?.expertId === 'string' && active.includes(record.expertId)) ? record.expertId : null);
    const primaryRow = (recordOwner ? sortedRows.find((row) => row.expertId === recordOwner) : null) ?? sortedRows[0];
    const current = recordOwner ?? primaryRow.expertId;
    const since = hasRotation ? lastRotation : primaryRow.since;
    if (now - since <= windowMs) continue;
    const candidates = active.filter((id) => id !== current);
    const currentIndex = Math.max(0, active.indexOf(current));
    const next = candidates[currentIndex % Math.max(1, candidates.length)] ?? null;
    if (!next) continue;
    const ownerRow = sortedRows.find((row) => row.expertId === current) ?? primaryRow;
    due.push({
      branchId,
      expertId: current,
      nextExpertId: next,
      since,
      nodeIds: ownerRow.nodeIds,
      ageMs: now - since,
      reason: `expert ${current} owned branch ${branchId} for more than ${Math.round(windowMs / DAY_MS)} days`,
    });
  }
  due.sort((left, right) => String(left.branchId).localeCompare(String(right.branchId)));
  return { due, assignments };
}
