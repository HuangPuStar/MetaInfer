
export function createRecordMigration({
  isUnambiguousLegacyKeyPair, recordStorageKey, decodeStorageKey, existing, tables,
  pendingLegacyCleanup, recordStorageConflict, ctx,
  }) {


  /**
   * Resolve exact `(projectId, recordId)` ownership for a stored record key
   * strictly from the key structure and intrinsic record metadata.
   * - `v2` (`k2_<hexP>_<hexR>`) and `legacy_unique` keys decode unambiguously in O(1).
   * - `legacy_ambiguous` keys (multiple or overlapping `__`, e.g. `p___orphan`)
   *   require decisive intrinsic evidence from `value.projectId` and/or `value.id`;
   *   we NEVER guess ownership from currently-existing sibling projects (deleting
   *   one candidate project must never assign an unproven record to another).
   */
  function storageConflictError(tableName, key, reason) {
    const error = new Error(`storage ownership conflict (${tableName}:${key}): ${reason}`);
    error.code = 'storage_ownership_conflict';
    return error;
  }

  function trackPendingLegacyCleanup(tableName, legacyKey, projectId, recordId, error) {
    let tableMap = pendingLegacyCleanup.get(tableName);
    if (!tableMap) {
      tableMap = new Map();
      pendingLegacyCleanup.set(tableName, tableMap);
    }
    tableMap.set(legacyKey, {
      table: tableName,
      key: legacyKey,
      projectId,
      recordId,
      at: Date.now(),
      error: error?.message ?? String(error),
    });
    ctx.logger?.warn?.(`[metainfer-lab] deferred legacy key cleanup (${tableName}:${legacyKey}): ${error?.message ?? error}`);
  }

  function clearPendingLegacyCleanup(tableName, legacyKey) {
    const tableMap = pendingLegacyCleanup.get(tableName);
    if (!tableMap) return;
    tableMap.delete(legacyKey);
    if (tableMap.size === 0) pendingLegacyCleanup.delete(tableName);
  }

  function resolveRecordOwnership(key, value) {
    const decoded = decodeStorageKey(key);
    if (decoded.format === 'v2' || decoded.format === 'legacy_unique') {
      if (typeof value?.projectId === 'string' && value.projectId.length > 0 && value.projectId !== decoded.projectId) {
        return { status: 'conflict', reason: `record projectId=${value.projectId} contradicts key owner=${decoded.projectId}` };
      }
      if (typeof value?.id === 'string' && value.id.length > 0 && value.id !== decoded.recordId) {
        return { status: 'conflict', reason: `record id=${value.id} contradicts key recordId=${decoded.recordId}` };
      }
      return { status: 'resolved', format: decoded.format, projectId: decoded.projectId, recordId: decoded.recordId };
    }
    if (decoded.format !== 'legacy_ambiguous') {
      return { status: 'conflict', reason: `malformed storage key: ${key}` };
    }

    let candidates = decoded.splits;
    if (typeof value?.projectId === 'string' && value.projectId.length > 0) {
      candidates = candidates.filter((c) => c.projectId === value.projectId);
      if (candidates.length === 0) {
        return { status: 'conflict', reason: `legacy key ${key} has no split matching value.projectId=${value.projectId}` };
      }
    }
    if (typeof value?.id === 'string' && value.id.length > 0) {
      candidates = candidates.filter((c) => c.recordId === value.id);
      if (candidates.length === 0) {
        return { status: 'conflict', reason: `legacy key ${key} has no split matching value.id=${value.id}` };
      }
    }
    if (candidates.length === 1) {
      return { status: 'resolved', format: 'legacy_ambiguous', projectId: candidates[0].projectId, recordId: candidates[0].recordId };
    }
    return { status: 'ambiguous', reason: `legacy key ${key} has multiple plausible splits without decisive ownership metadata`, splits: candidates };
  }

  function assertIncomingRecordOwnership(tableName, canonicalKey, projectId, recordId, record) {
    if (record?.projectId !== undefined && record?.projectId !== null && record?.projectId !== '' && record.projectId !== projectId) {
      const reason = `incoming record projectId=${record.projectId} contradicts target projectId=${projectId}`;
      recordStorageConflict(tableName, canonicalKey, reason);
      throw storageConflictError(tableName, canonicalKey, reason);
    }
    if (record?.id !== undefined && record?.id !== null && record?.id !== '' && record.id !== recordId) {
      const reason = `incoming record id=${record.id} contradicts target recordId=${recordId}`;
      recordStorageConflict(tableName, canonicalKey, reason);
      throw storageConflictError(tableName, canonicalKey, reason);
    }
  }

  function assertCanonicalKeyUnconflicted(tableName, canonicalKey, projectId, recordId) {
    const existing = tables[tableName].get(canonicalKey);
    if (existing === undefined) return;
    // `canonicalKey` was produced by `recordStorageKey(projectId, recordId)`
    // and is already bijectively bound to `(projectId, recordId)`, so checking
    // intrinsic metadata directly avoids O(key.length) re-decoding on hot paths.
    if (typeof existing?.projectId === 'string' && existing.projectId.length > 0 && existing.projectId !== projectId) {
      const reason = `record projectId=${existing.projectId} contradicts key owner=${projectId}`;
      recordStorageConflict(tableName, canonicalKey, reason);
      throw storageConflictError(tableName, canonicalKey, reason);
    }
    if (typeof existing?.id === 'string' && existing.id.length > 0 && existing.id !== recordId) {
      const reason = `record id=${existing.id} contradicts key recordId=${recordId}`;
      recordStorageConflict(tableName, canonicalKey, reason);
      throw storageConflictError(tableName, canonicalKey, reason);
    }
  }

  function readTableRecord(tableName, projectId, recordId) {
    const tbl = tables[tableName];
    const isPlainLegacy = isUnambiguousLegacyKeyPair(projectId, recordId);
    const canonical = isPlainLegacy ? `${projectId}__${recordId}` : recordStorageKey(projectId, recordId);
    const direct = tbl.get(canonical);
    if (direct !== undefined) {
      if (typeof direct?.projectId === 'string' && direct.projectId.length > 0 && direct.projectId !== projectId) {
        recordStorageConflict(tableName, canonical, `record projectId=${direct.projectId} contradicts key owner=${projectId}`);
        return undefined;
      }
      if (typeof direct?.id === 'string' && direct.id.length > 0 && direct.id !== recordId) {
        recordStorageConflict(tableName, canonical, `record id=${direct.id} contradicts key recordId=${recordId}`);
        return undefined;
      }
      return direct;
    }
    if (isPlainLegacy) return undefined;
    const legacy = `${projectId}__${recordId}`;
    const legacyVal = tbl.get(legacy);
    if (legacyVal === undefined) return undefined;
    const check = resolveRecordOwnership(legacy, legacyVal);
    if (check.status === 'resolved' && check.projectId === projectId && check.recordId === recordId) {
      return legacyVal;
    }
    if (check.status === 'ambiguous' || check.status === 'conflict') {
      recordStorageConflict(tableName, legacy, check.reason);
    }
    return undefined;
  }

  function resolvedLegacyKeyIfOwned(tableName, projectId, recordId) {
    if (isUnambiguousLegacyKeyPair(projectId, recordId)) return null;
    const legacy = `${projectId}__${recordId}`;
    const legacyVal = tables[tableName].get(legacy);
    if (legacyVal === undefined) return null;
    const check = resolveRecordOwnership(legacy, legacyVal);
    if (check.status === 'resolved' && check.projectId === projectId && check.recordId === recordId) {
      return legacy;
    }
    if (check.status === 'ambiguous' || check.status === 'conflict') {
      recordStorageConflict(tableName, legacy, check.reason);
    }
    return null;
  }

  /**
   * Single authoritative commit point for migrated writes (`nodes`, `runs`, `cycles`):
   * 1. Refuse to overwrite any conflicting bytes stored at `key`.
   * 2. Commit `tables[tableName].put(key, record)` — because readers & indexers
   *    strictly prefer `v2` (`k2_*`) over superseded legacy keys, once `put`
   *    succeeds the write IS durably committed on disk.
   * 3. Remove any superseded owned `legacyKey` best-effort; if legacy deletion
   *    fails transiently, record it for retryable cleanup WITHOUT rolling back
   *    the already-committed `put` (eliminating disk/index/projection/WAL drift).
   */
  function putRecordWithMigration(tableName, projectId, recordId, key, record) {
    assertIncomingRecordOwnership(tableName, key, projectId, recordId, record);
    assertCanonicalKeyUnconflicted(tableName, key, projectId, recordId);
    const legacyKey = resolvedLegacyKeyIfOwned(tableName, projectId, recordId);
    const putRes = tables[tableName].put(key, record);
    if (!legacyKey) return putRes;
    const cleanupLegacy = () => {
      try {
        const delRes = tables[tableName].delete(legacyKey);
        if (delRes && typeof delRes.then === 'function') {
          return delRes.then(
            () => { clearPendingLegacyCleanup(tableName, legacyKey); },
            (err) => { trackPendingLegacyCleanup(tableName, legacyKey, projectId, recordId, err); },
          );
        }
        clearPendingLegacyCleanup(tableName, legacyKey);
      } catch (err) {
        trackPendingLegacyCleanup(tableName, legacyKey, projectId, recordId, err);
      }
      return undefined;
    };
    if (putRes && typeof putRes.then === 'function') {
      return putRes.then(async (res) => {
        await cleanupLegacy();
        return res;
      });
    }
    const maybeAsyncCleanup = cleanupLegacy();
    if (maybeAsyncCleanup && typeof maybeAsyncCleanup.then === 'function') {
      return maybeAsyncCleanup.then(() => putRes);
    }
    return putRes;
  }

  /**
   * Dual-key safe delete for `nodes`:
   * 1. Refuse to delete any conflicting bytes stored at `key`.
   * 2. Always delete any superseded owned `legacyKey` BEFORE deleting `key` (`v2`)
   *    so a partial failure can NEVER resurrect an older legacy copy on disk.
   */
  function deleteNodeWithMigration(projectId, nodeId, key) {
    assertCanonicalKeyUnconflicted('nodes', key, projectId, nodeId);
    const legacyKey = resolvedLegacyKeyIfOwned('nodes', projectId, nodeId);
    if (!legacyKey) {
      return tables.nodes.delete(key);
    }
    const hasCanonical = tables.nodes.get(key) !== undefined;
    const legacyDel = tables.nodes.delete(legacyKey);
    if (!hasCanonical) {
      // Single-legacy-key record: deleting the proven legacy key IS the commit
      // point; never issue a spurious delete on a non-existent v2 key that could
      // reject after the real record is already gone.
      if (legacyDel && typeof legacyDel.then === 'function') {
        return legacyDel.then((lRes) => {
          clearPendingLegacyCleanup('nodes', legacyKey);
          return lRes;
        });
      }
      clearPendingLegacyCleanup('nodes', legacyKey);
      return legacyDel;
    }
    // Dual-key record: delete superseded legacyKey BEFORE canonical v2 key so
    // a partial delete failure can never resurrect an older legacy copy.
    if (legacyDel && typeof legacyDel.then === 'function') {
      return legacyDel.then(async (lRes) => {
        clearPendingLegacyCleanup('nodes', legacyKey);
        const kRes = await tables.nodes.delete(key);
        return kRes || lRes;
      });
    }
    clearPendingLegacyCleanup('nodes', legacyKey);
    const kRes = tables.nodes.delete(key);
    if (kRes && typeof kRes.then === 'function') {
      return kRes.then((res) => res || legacyDel);
    }
    return kRes || legacyDel;
  }

  async function flushPendingLegacyCleanup(tableName = null) {
    const targets = tableName ? [tableName] : [...pendingLegacyCleanup.keys()];
    for (const tblName of targets) {
      const tableMap = pendingLegacyCleanup.get(tblName);
      if (!tableMap) continue;
      for (const [legacyKey, info] of [...tableMap.entries()]) {
        const canonical = recordStorageKey(info.projectId, info.recordId);
        if (canonical === legacyKey) {
          clearPendingLegacyCleanup(tblName, legacyKey);
          continue;
        }
        if (tables[tblName].get(canonical) === undefined) continue;
        const ownedLegacy = resolvedLegacyKeyIfOwned(tblName, info.projectId, info.recordId);
        if (ownedLegacy !== legacyKey) {
          clearPendingLegacyCleanup(tblName, legacyKey);
          continue;
        }
        try {
          await tables[tblName].delete(legacyKey);
          clearPendingLegacyCleanup(tblName, legacyKey);
        } catch (err) {
          trackPendingLegacyCleanup(tblName, legacyKey, info.projectId, info.recordId, err);
        }
      }
    }
  }

  return {
  clearPendingLegacyCleanup, resolveRecordOwnership, assertIncomingRecordOwnership,
  assertCanonicalKeyUnconflicted, readTableRecord, putRecordWithMigration,
  deleteNodeWithMigration, flushPendingLegacyCleanup,
  };
}
