import { reportFault } from './observability/faults.js';
/**
 * Transcript reader: converts one node session's model-visible surface into flat
 * rows for the UI drawer. Reads through `ctx.sessionQuery.readSurface`, which is
 * live-preferred and works for ended sessions too.
 */
import { LabError } from './git-engine.js';

function textOf(blocks) {
  if (typeof blocks === 'string') return blocks.trim();
  if (!Array.isArray(blocks)) return '';
  const parts = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    if (typeof block === 'string') {
      if (block.trim()) parts.push(block);
    } else if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string' && block.text) {
      parts.push(block.text);
    }
  }
  return parts.join('\n').trim();
}

/**
 * Lazily inspect whether one event produces at least one renderable row in O(1)
 * without allocating any row objects (safe for 180k+ block events on later pages).
 */
function hasRenderableRow(event) {
  const data = event?.data && typeof event.data === 'object' ? event.data : {};
  if (event.type === 'user/message') {
    return textOf(data.content).length > 0;
  }
  if (event.type === 'assistant/message') {
    const content = data.message?.content;
    if (typeof content === 'string') return content.trim().length > 0;
    if (Array.isArray(content)) {
      for (let i = 0; i < content.length; i += 1) {
        const block = content[i];
        if (typeof block === 'string') {
          if (block.trim()) return true;
          continue;
        }
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && typeof block.text === 'string' && block.text) return true;
        if (block.type === 'reasoning' && typeof block.text === 'string' && block.text) return true;
        if (block.type === 'tool-call') return true;
      }
    }
    return false;
  }
  if (event.type === 'tool/result') {
    return true;
  }
  return false;
}

/**
 * Append rendered rows of `event` into `dest` up to `cap`, counting any excess
 * rows in the returned `overflow` count without allocating row objects beyond
 * `cap` and without ever using variadic `push(...arr)` spread.
 *
 * When `stopOnOverflow` is true, stops scanning as soon as the first overflow
 * row is observed (used when checking if a subsequent group fits remaining page
 * budget).
 */
function collectEventRowsBounded(event, toolNamesById, dest, cap, stopOnOverflow) {
  const seq = event.seq;
  const at = event?.time;
  const data = event?.data && typeof event.data === 'object' ? event.data : {};
  let overflow = 0;

  const emit = (makeRow) => {
    if (dest.length < cap) {
      dest.push(makeRow());
      return true;
    }
    overflow += 1;
    return !stopOnOverflow;
  };

  if (event.type === 'user/message') {
    const text = textOf(data.content);
    if (text) emit(() => ({ seq, at, kind: 'user', text }));
  } else if (event.type === 'assistant/message') {
    const content = data.message?.content;
    if (typeof content === 'string') {
      const trimmed = content.trim();
      if (trimmed) emit(() => ({ seq, at, kind: 'assistant', text: trimmed }));
    } else if (Array.isArray(content)) {
      for (let i = 0; i < content.length; i += 1) {
        const block = content[i];
        if (typeof block === 'string') {
          const trimmed = block.trim();
          if (trimmed && !emit(() => ({ seq, at, kind: 'assistant', text: trimmed }))) break;
          continue;
        }
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && typeof block.text === 'string' && block.text) {
          if (!emit(() => ({ seq, at, kind: 'assistant', text: block.text }))) break;
        } else if (block.type === 'reasoning' && typeof block.text === 'string' && block.text) {
          if (!emit(() => ({ seq, at, kind: 'reasoning', text: block.text }))) break;
        } else if (block.type === 'tool-call') {
          const keepGoing = emit(() => {
            const callId = typeof block.id === 'string' && block.id
              ? block.id
              : (typeof block.toolCallId === 'string' && block.toolCallId ? block.toolCallId : undefined);
            return {
              seq,
              at,
              kind: 'tool',
              ...(callId ? { toolCallId: callId } : {}),
              name: block.name,
              args: block.arguments,
            };
          });
          if (!keepGoing) break;
        }
      }
    }
  } else if (event.type === 'tool/result') {
    emit(() => {
      const msg = data.message && typeof data.message === 'object' ? data.message : {};
      const callId = typeof msg.toolCallId === 'string' && msg.toolCallId ? msg.toolCallId : undefined;
      const resolvedName = (typeof msg.toolName === 'string' && msg.toolName)
        || (typeof msg.name === 'string' && msg.name)
        || (callId ? toolNamesById.get(callId) : undefined);
      return {
        seq,
        at,
        kind: 'tool-result',
        name: resolvedName,
        ...(callId ? { toolCallId: callId } : {}),
        text: textOf(msg.content),
        error: Boolean(msg.isError),
      };
    });
  }

  return overflow;
}

/**
 * @param {{ctx: object, store: object}} deps
 */
export function createTranscriptReader({ ctx, store }) {
  /**
   * @param {string} projectId
   * @param {string} nodeId
   * @param {number|string|undefined} afterSeq
   * @param {number|string} [limit] maximum rows per call (hard bound, S11)
   * @returns {Promise<{rows: object[], nextSeq: number, running: boolean, hasMore: boolean, _truncated: object|null, unavailable?: boolean}>}
   */
  async function read(projectId, nodeId, afterSeq, limit = 200) {
    const node = store.getNode(projectId, nodeId);
    if (!node) throw new LabError('node_not_found', `unknown node: ${nodeId}`, 404);
    const parsedAfter = Number(afterSeq);
    const after = Number.isFinite(parsedAfter) && parsedAfter > 0
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(parsedAfter))
      : 0;
    const running = node.status === 'running';
    if (!node.sessionId) {
      return { rows: [], nextSeq: after, running, hasMore: false, _truncated: null };
    }
    if (typeof ctx?.sessionQuery?.readSurface !== 'function') {
      return { rows: [], nextSeq: after, running, hasMore: false, _truncated: null, unavailable: true };
    }

    let snapshot;
    try {
      snapshot = await ctx.sessionQuery.readSurface(node.sessionId);
    } catch (fault) {
      reportFault('transcript.read:170', fault);
      return { rows: [], nextSeq: after, running, hasMore: false, _truncated: null, unavailable: true };
    }

    const events = Array.isArray(snapshot?.events) ? snapshot.events : [];
    const parsedLimit = Number(limit);
    const maxRows = Math.max(1, Math.min(1000, Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.trunc(parsedLimit) : 200));

    // Pre-scan ALL events (including seq <= after) so cross-page tool/result
    // rows still resolve the matching tool name from an earlier tool-call.
    // Accept ONLY positive safe integer `seq` so fractional seqs like 1.5 can
    // never trap pagination cursors.
    const toolNamesById = new Map();
    const candidates = [];
    for (let origIdx = 0; origIdx < events.length; origIdx += 1) {
      const event = events[origIdx];
      if (!event || typeof event !== 'object') continue;
      if (event.type === 'assistant/message') {
        const content = event.data?.message?.content;
        if (Array.isArray(content)) {
          for (let j = 0; j < content.length; j += 1) {
            const block = content[j];
            if (!block || typeof block !== 'object' || block.type !== 'tool-call') continue;
            const callId = typeof block.id === 'string' && block.id
              ? block.id
              : (typeof block.toolCallId === 'string' && block.toolCallId ? block.toolCallId : '');
            if (callId && typeof block.name === 'string' && block.name) {
              toolNamesById.set(callId, block.name);
            }
          }
        }
      }
      const seq = event.seq;
      if (typeof seq === 'number' && Number.isSafeInteger(seq) && seq > after) {
        candidates.push({ event, seq, time: Number.isFinite(event.time) ? event.time : 0, origIdx });
      }
    }

    // Stable sort BEFORE grouping and paginating so out-of-order input events
    // never get skipped when advancing `nextSeq`.
    candidates.sort((a, b) => (a.seq - b.seq) || (a.time - b.time) || (a.origIdx - b.origIdx));

    // Lazily process one `seq` group at a time with strictly bounded allocation:
    // never construct rows for subsequent pages and never spread huge arrays
    // onto the call stack.
    const rows = [];
    let lastEmittedSeq = after;
    let hasMore = false;
    let truncatedInGroup = 0;
    let pageFull = false;

    let idx = 0;
    while (idx < candidates.length) {
      const groupSeq = candidates[idx].seq;
      let groupEnd = idx + 1;
      while (groupEnd < candidates.length && candidates[groupEnd].seq === groupSeq) {
        groupEnd += 1;
      }

      if (pageFull) {
        // Only check whether any later group contains at least one renderable row.
        let foundRenderable = false;
        for (let k = idx; k < groupEnd; k += 1) {
          if (hasRenderableRow(candidates[k].event)) {
            foundRenderable = true;
            break;
          }
        }
        if (foundRenderable) {
          hasMore = true;
          break;
        }
        idx = groupEnd;
        continue;
      }

      const isFirstGroup = rows.length === 0;
      const budget = isFirstGroup ? maxRows : (maxRows - rows.length);
      const stopOnOverflow = !isFirstGroup;
      const groupRows = [];
      let groupOverflow = 0;

      for (let k = idx; k < groupEnd; k += 1) {
        groupOverflow += collectEventRowsBounded(
          candidates[k].event,
          toolNamesById,
          groupRows,
          budget,
          stopOnOverflow,
        );
        if (stopOnOverflow && groupOverflow > 0) break;
      }

      if (groupRows.length === 0 && groupOverflow === 0) {
        idx = groupEnd;
        continue;
      }

      if (!isFirstGroup && groupOverflow > 0) {
        // Whole group does not fit in remaining budget: leave it for next page.
        hasMore = true;
        break;
      }

      for (let r = 0; r < groupRows.length; r += 1) {
        rows.push(groupRows[r]);
      }
      lastEmittedSeq = groupSeq;
      if (isFirstGroup && groupOverflow > 0) {
        truncatedInGroup = groupOverflow;
        pageFull = true;
      } else if (rows.length >= maxRows) {
        pageFull = true;
      }

      idx = groupEnd;
    }

    // Only adopt `capturedThroughSeq` (and trailing non-renderable candidate seqs)
    // on the final page; cursor must never move backwards.
    let nextSeq;
    if (hasMore) {
      nextSeq = Math.max(after, lastEmittedSeq);
    } else {
      const highestCandidateSeq = candidates.length > 0 ? candidates[candidates.length - 1].seq : after;
      const captured = typeof snapshot?.capturedThroughSeq === 'number' && Number.isSafeInteger(snapshot.capturedThroughSeq)
        ? snapshot.capturedThroughSeq
        : after;
      nextSeq = Math.max(after, lastEmittedSeq, highestCandidateSeq, captured);
    }

    const truncated = (hasMore || truncatedInGroup > 0)
      ? {
        rows: {
          shown: rows.length,
          max: maxRows,
          ...(truncatedInGroup > 0 ? { truncatedInGroup } : {}),
        },
      }
      : null;

    return {
      rows,
      nextSeq,
      running,
      hasMore,
      _truncated: truncated,
    };
  }

  return { read };
}
