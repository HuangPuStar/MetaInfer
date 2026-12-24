
export function createEventPagination({ archive, legacyEvents, eventStore, legacyGapWarned, getProject, ctx }) {


  /**
   * Per-project event source boundaries (wave16).
   *
   * [1 .. segTo]      archived segments (written before wave16)
   * (segTo .. legacyTo] legacy per-record JSON files still on disk
   * (legacyTo .. total] this project's SQLite event store
   *
   * `legacyTo` is the sequence number the pre-wave16 log ended at. It is
   * persisted in the store's meta table before the first new row, so a crash can
   * never move the boundary. For a project that has no store file yet, nothing
   * has been written since the migration, so the whole confirmed range is legacy.
   */
  function eventBounds(projectId) {
    const project = getProject(projectId);
    const total = Number.isInteger(project?.counters?.eventSeq) ? project.counters.eventSeq : 0;
    const stored = eventStore.legacyConfirm(projectId);
    let legacyTo;
    if (stored === null) {
      const storedMin = typeof eventStore.minSeq === 'function'
        ? eventStore.minSeq(projectId)
        : eventStore.maxSeq(projectId);
      legacyTo = storedMin > 0 ? Math.min(total, Math.max(0, storedMin - 1)) : total;
    } else {
      legacyTo = Math.min(stored, total);
    }
    return { total, legacyTo };
  }

  function segmentEnd(projectId) {
    const descriptors = archive.listSegmentsSync(projectId);
    return { descriptors, segTo: descriptors.length ? descriptors[descriptors.length - 1].to : 0 };
  }

  function warnLegacyGap(projectId, missing) {
    if (missing.length === 0) return;
    const key = `${projectId}:${missing[0]}`;
    if (legacyGapWarned.has(key)) return;
    legacyGapWarned.add(key);
    ctx.logger?.warn?.(`[metainfer-lab] legacy event gap in ${projectId}: missing seq ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ` (+${missing.length - 5})` : ''}`);
  }

  /**
   * Read one inclusive seq range across all three sources. External reads are
   * always clamped to `Math.min(toSeq, total)` (the confirmed watermark); only
   * crash recovery (`readEventsAfter`) passes `allowUnconfirmed: true`.
   */
  function readEventRange(projectId, fromSeq, toSeq, { allowUnconfirmed = false } = {}) {
    const out = [];
    const { total, legacyTo } = eventBounds(projectId);
    const effectiveTo = allowUnconfirmed ? toSeq : Math.min(toSeq, total);
    if (effectiveTo < fromSeq) return out;
    const { descriptors, segTo } = segmentEnd(projectId);
    if (fromSeq <= segTo) {
      for (const descriptor of descriptors) {
        if (descriptor.to < fromSeq) continue;
        if (descriptor.from > effectiveTo) break;
        const events = archive.readSegmentSync(descriptor);
        for (const event of events) {
          if (event.seq >= fromSeq && event.seq <= effectiveTo) out.push(event);
        }
      }
    }
    let legacyBoundary = legacyTo;
    if (allowUnconfirmed) {
      const storedLegacy = eventStore.legacyConfirm(projectId);
      if (storedLegacy !== null) {
        legacyBoundary = storedLegacy;
      } else {
        const storedMin = typeof eventStore.minSeq === 'function'
          ? eventStore.minSeq(projectId)
          : eventStore.maxSeq(projectId);
        legacyBoundary = storedMin > 0 ? Math.max(0, storedMin - 1) : effectiveTo;
      }
    }
    const legacyFrom = Math.max(fromSeq, segTo + 1);
    const legacyUpper = Math.min(legacyBoundary, effectiveTo);
    if (legacyFrom <= legacyUpper) {
      if (legacyEvents.enabled()) {
        const { events, missing } = legacyEvents.readRange(projectId, legacyFrom, legacyUpper);
        warnLegacyGap(projectId, missing);
        for (const event of events) if (event.seq >= fromSeq && event.seq <= effectiveTo) out.push(event);
      } else {
        warnLegacyGap(projectId, [legacyFrom]);
      }
    }
    const storeFrom = Math.max(fromSeq, legacyBoundary + 1);
    if (storeFrom <= effectiveTo) {
      for (const event of eventStore.read(projectId, { after: storeFrom - 1, to: effectiveTo })) out.push(event);
    }
    out.sort((a, b) => (a?.seq ?? 0) - (b?.seq ?? 0));
    return out;
  }

  /** Last `limit` events, ascending. Bounded: reads at most `limit` records. */
  function recentEvents(projectId, limit = 40) {
    const { total } = eventBounds(projectId);
    const size = Math.max(1, Math.min(5_000, Number.isFinite(limit) ? Math.trunc(limit) : 40));
    if (total <= 0) return [];
    return readEventRange(projectId, Math.max(1, total - size + 1), total);
  }

  /**
   * One event page: O(log n + page), and — unlike wave9 — it does not load a
   * project's whole history to answer it.
   *
   * Source-boundary invariants:
   * - Never enters SQLite while unscanned legacy seqs remain (`cursor < legacyTo`);
   *   a legacy gap returns an underfilled page with a strictly advancing cursor.
   * - Probes SQLite with `remaining + 1` rows so a tail hole in SQLite terminates
   *   cleanly with `hasMore: false, nextSeq: null`.
   * @returns {{events: object[], nextSeq: number|null, total: number, hasMore: boolean}}
   */
  function pageEvents(projectId, { after = 0, limit = 100 } = {}) {
    const size = Math.max(1, Math.min(1_000, Number.isFinite(limit) ? Math.trunc(limit) : 100));
    const { total, legacyTo } = eventBounds(projectId);
    const start = Math.max(0, Number.isFinite(after) ? Math.trunc(after) : 0);
    if (start >= total) return { events: [], nextSeq: null, total, hasMore: false };
    const { descriptors, segTo } = segmentEnd(projectId);
    const segCap = Math.min(segTo, total);
    const page = [];
    let cursor = start;
    let exhaustedSqlite = false;

    // 1. Archived segments ([1 .. min(segTo, total)]).
    if (cursor < segCap) {
      for (const descriptor of descriptors) {
        if (page.length >= size) break;
        if (descriptor.to <= cursor) continue;
        if (descriptor.from > total) break;
        for (const event of archive.readSegmentSync(descriptor)) {
          if (event.seq <= cursor || event.seq > total) continue;
          page.push({ ...event });
          cursor = event.seq;
          if (page.length >= size) break;
        }
      }
      if (page.length < size && cursor < segCap) cursor = segCap;
    }

    // 2. Legacy per-record JSON ((segCap .. legacyTo]). Only the page's bounded
    //    slot window is read; a missing file warns and advances cursor so we
    //    neither loop infinitely nor jump prematurely into SQLite.
    if (page.length < size && cursor < legacyTo) {
      const from = Math.max(cursor, segCap) + 1;
      if (legacyEvents.enabled()) {
        const to = Math.min(legacyTo, from + (size - page.length) - 1);
        if (from <= to) {
          const { events, missing } = legacyEvents.readRange(projectId, from, to);
          warnLegacyGap(projectId, missing);
          for (const event of events) {
            if (event.seq <= cursor || event.seq > total) continue;
            page.push({ ...event });
            cursor = event.seq;
            if (page.length >= size) break;
          }
          if (cursor < to) cursor = to;
        }
      } else {
        // The counter says those events exist but their directory is absent:
        // warn once and advance past legacyTo so SQLite events remain reachable.
        warnLegacyGap(projectId, [from]);
        cursor = legacyTo;
      }
    }

    // 3. The project's event store ((legacyTo .. total]). Only entered once the
    //    entire legacy range has been scanned (`cursor >= legacyTo`).
    if (page.length < size && cursor >= legacyTo && cursor < total) {
      const remaining = size - page.length;
      const events = eventStore.read(projectId, {
        after: Math.max(cursor, legacyTo),
        to: total,
        limit: remaining + 1,
      });
      const moreInSqlite = events.length > remaining;
      const slice = moreInSqlite ? events.slice(0, remaining) : events;
      for (const event of slice) {
        if (event.seq <= cursor || event.seq > total) continue;
        page.push({ ...event });
        cursor = event.seq;
      }
      if (!moreInSqlite) {
        exhaustedSqlite = true;
        cursor = total;
      }
    }

    const hasMore = !exhaustedSqlite && cursor < total;
    return { events: page, nextSeq: hasMore ? cursor : null, total, hasMore };
  }

  /** @returns {Array<object>} events with seq > after, ascending (all of them). */
  function listEvents(projectId, after = 0) {
    const { total } = eventBounds(projectId);
    const start = Math.max(0, Number.isFinite(after) ? Math.trunc(after) : 0);
    if (start >= total) return [];
    return readEventRange(projectId, start + 1, total);
  }

  /**
   * Crash-recovery-only "unconfirmed tail" read: events the physical log holds
   * beyond `acknowledged`, re-read from the same sources recovery always used.
   */
  function readEventsAfter(projectId, acknowledged) {
    // Crash recovery reads the PHYSICAL tail, which may extend past the
    // acknowledged watermark (`counters.eventSeq`): those are exactly the events
    // an interrupted commit left behind. Capping at the watermark would hide the
    // very rows recovery must discard (the wave16 kernel regression).
    const { total, legacyTo } = eventBounds(projectId);
    const { segTo } = segmentEnd(projectId);
    const physical = Math.max(total, legacyTo, segTo, eventStore.maxSeq(projectId));
    if (acknowledged >= physical) return [];
    return readEventRange(projectId, acknowledged + 1, physical, { allowUnconfirmed: true });
  }

  /**
   * Indexed event query for paths that used to filter the whole log:
   * type/time-window lookups (observer escalation dedupe) and type lookups
   * (expert rollback, retrospectives). Bounded strictly by the confirmed
   * watermark (`toSeq: total`); legacy range is scanned only when `includeLegacy`
   * is requested.
   */
  function queryEvents(projectId, options = {}) {
    const { types = null, typePrefix = null, sinceAt = 0, nodeId = null, code = null, toSeq = null, limit = 500, order = 'asc', includeLegacy = false } = options;
    const { total, legacyTo } = eventBounds(projectId);
    const effectiveTo = Number.isFinite(toSeq) ? Math.min(total, Math.trunc(toSeq)) : total;
    if (effectiveTo <= 0) return [];
    const size = Math.max(1, Math.min(5_000, Number.isFinite(limit) ? Math.trunc(limit) : 500));
    let rows = eventStore.query(projectId, { types, typePrefix, sinceAt, nodeId, code, toSeq: effectiveTo, limit: size, order });
    const matches = (event) => {
      if (Array.isArray(types) && types.length > 0 && !types.includes(event.type)) return false;
      if (typeof typePrefix === 'string' && typePrefix.length > 0 && !String(event.type ?? '').startsWith(typePrefix)) return false;
      if (sinceAt > 0 && Number(event.at) < sinceAt) return false;
      if (nodeId && event.nodeId !== nodeId) return false;
      if (code && (event.data?.code ?? event.code) !== code) return false;
      return true;
    };
    // Skip the file-by-file legacy scan when the caller's window starts after
    // the migration point: no legacy record can match (wave16 perf guard).
    const legacyAt = eventStore.legacyConfirmAt(projectId);
    const legacyReachable = includeLegacy && (sinceAt <= 0 || legacyAt === null || Number(legacyAt) >= Number(sinceAt));
    if (legacyReachable) {
      const legacyCap = Math.min(legacyTo, effectiveTo);
      if (legacyCap > 0) {
        const legacyMatches = readEventRange(projectId, 1, legacyCap).filter(matches);
        rows = [...legacyMatches, ...rows].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
        if (order === 'desc') rows.reverse();
        rows = rows.slice(0, size);
      }
    }
    return rows;
  }

  /**
   * Exact cause lookup for explain_node's out-of-window fallback. Indexed in the
   * project store and bounded by `min(maxSeq, confirmedWatermark)`; also scans
   * archived cold segments even when the raw legacy directory is absent.
   */
  function findEventByCause(projectId, causeId, { maxSeq = null } = {}) {
    const { total, legacyTo } = eventBounds(projectId);
    const effectiveMax = Number.isFinite(maxSeq) ? Math.min(total, Math.trunc(maxSeq)) : total;
    if (effectiveMax <= 0) return null;
    const hit = eventStore.findByCause(projectId, causeId, { maxSeq: effectiveMax });
    if (hit) return hit;
    const { segTo } = segmentEnd(projectId);
    const scanCap = legacyEvents.enabled()
      ? Math.min(legacyTo, effectiveMax)
      : Math.min(segTo, legacyTo, effectiveMax);
    if (scanCap <= 0) return null;
    for (const event of readEventRange(projectId, 1, scanCap)) {
      if (event?.seq > effectiveMax) continue;
      if (event?.causeId === causeId) return event;
      if (event?.data?.causeId === causeId) return event;
    }
    return null;
  }

  /**
   * Confirmed events with `seq > afterSeq` (bounded by `counters.eventSeq`).
   * Long-poll and ledger readers use this so an unconfirmed commit tail is never
   * exposed to a client.
   */
  function readConfirmedEvents(projectId, afterSeq = 0) {
    const { total } = eventBounds(projectId);
    if (!Number.isFinite(afterSeq) || afterSeq >= total) return [];
    return readEventRange(projectId, Math.max(1, Math.trunc(afterSeq) + 1), total);
  }

  /**
   * Optional maintenance: compact the legacy per-record log of one project into
   * the same zstd segments the archive already uses. Kept OFF the boot path
   * (wave16 removed the startup drain): until it runs, history is read on demand
   * from the JSON files. Once compacted, the same read path serves it from far
   * fewer files.
   */
  async function archiveEvents(projectId, { maxSegments = Infinity } = {}) {
    if (!legacyEvents.enabled()) return { archived: 0, segments: (await archive.listSegments(projectId)).length };
    const { legacyTo } = eventBounds(projectId);
    const { segTo } = segmentEnd(projectId);
    let from = segTo + 1;
    let archived = 0;
    let segments = 0;
    while (from <= legacyTo && segments < maxSegments) {
      const to = Math.min(legacyTo, from + archive.segmentSize - 1);
      const { events, missing } = legacyEvents.readRange(projectId, from, to);
      if (missing.length > 0) {
        // A gap would break segment contiguity; leave the originals in place and
        // report instead of writing a segment that pretends the range is whole.
        throw Object.assign(new Error(`legacy event gap in ${projectId}: ${missing.slice(0, 5).join(', ')}`), { code: 'legacy_event_gap' });
      }
      const descriptor = await archive.writeSegment(projectId, events);
      // Verify by reading the segment back before deleting anything: a verified
      // archive is the only thing that may remove the original records.
      const readBack = archive.readSegmentSync(descriptor);
      if (readBack.length !== events.length || readBack[0]?.seq !== from || readBack[readBack.length - 1]?.seq !== to) {
        throw Object.assign(new Error(`segment verification failed for ${projectId} ${from}-${to}`), { code: 'archive_verify_failed' });
      }
      for (const event of events) legacyEvents.deleteOne(projectId, event.seq);
      archived += events.length;
      segments += 1;
      from = to + 1;
    }
    return { archived, segments: (await archive.listSegments(projectId)).length };
  }

  /** Compact every project's legacy log (explicit maintenance CLI only). */
  async function drainEvents(projectId) {
    const result = await archiveEvents(projectId);
    return result.archived ?? 0;
  }

  return {
  eventBounds, segmentEnd, recentEvents, pageEvents, listEvents, readEventsAfter,
  queryEvents, findEventByCause, readConfirmedEvents, archiveEvents, drainEvents,
  };
}
