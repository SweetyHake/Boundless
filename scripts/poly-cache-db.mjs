const DB_NAME = "boundless-light-poly-cache";
const DB_VERSION = 1;
const STORE_NAME = "levels";
const MAX_LEVEL_RECORDS = 64;

let _dbPromise = null;
let _openDb = null;

function getIndexedDB() {
  try {
    return typeof globalThis !== "undefined" ? (globalThis.indexedDB ?? null) : null;
  } catch {
    return null;
  }
}

export function makePolyCacheRecordKey(worldId, sceneId, levelId) {
  return `${worldId || "world"}::${sceneId || ""}::${levelId || ""}`;
}

export function isPolyCacheDBSupported() {
  return Boolean(getIndexedDB());
}

export function resetPolyCacheDBConnection() {
  if (_openDb) {
    try { _openDb.close(); } catch {}
    _openDb = null;
  }
  _dbPromise = null;
}

function handleDbTxError(err) {
  const name = err?.name || "";
  if (name === "InvalidStateError" || name === "NotFoundError" || name === "AbortError") {
    resetPolyCacheDBConnection();
  }
}

function openPolyCacheDB() {
  const idb = getIndexedDB();
  if (!idb) return Promise.resolve(null);
  if (_dbPromise) return _dbPromise;

  const p = new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return false;
      settled = true;
      resolve(val);
      return true;
    };
    try {
      const req = idb.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        try {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            const store = db.createObjectStore(STORE_NAME, { keyPath: "key" });
            store.createIndex("updatedAt", "updatedAt", { unique: false });
          }
        } catch {
          try { req.transaction?.abort(); } catch {}
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        if (_dbPromise !== p) {
          try { db.close(); } catch {}
          finish(null);
          return;
        }
        if (!finish(db)) {
          try { db.close(); } catch {}
          return;
        }
        _openDb = db;
        const drop = () => {
          if (_openDb === db) _openDb = null;
          if (_dbPromise === p) _dbPromise = null;
        };
        db.onversionchange = () => {
          try { db.close(); } catch {}
          drop();
        };
        db.onclose = drop;
        db.onabort = drop;
      };
      req.onerror = (ev) => {
        try { ev?.preventDefault?.(); } catch {}
        if (_dbPromise === p) _dbPromise = null;
        finish(null);
      };
      req.onblocked = () => {
        if (_dbPromise === p) _dbPromise = null;
        finish(null);
      };
    } catch {
      if (_dbPromise === p) _dbPromise = null;
      finish(null);
    }
  });
  _dbPromise = p;
  return p;
}

/**
 * Load cached light shadow polygons for the given levels from IndexedDB.
 * Returns a Map<lightId, { sig: string, offsets: Float32Array | null, hasNearbyWall: boolean }>.
 */
export async function loadLevelPolysFromDB(worldId, sceneId, levelIds) {
  const out = new Map();
  if (!sceneId || !Array.isArray(levelIds) || !levelIds.length) return out;
  const db = await openPolyCacheDB();
  if (!db) return out;

  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve(out);
    };
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const store = tx.objectStore(STORE_NAME);
      let pending = levelIds.length;
      const doneOne = () => {
        if (--pending <= 0) finish();
      };
      for (const levelId of levelIds) {
        const key = makePolyCacheRecordKey(worldId, sceneId, levelId);
        const req = store.get(key);
        req.onsuccess = () => {
          try {
            const rec = req.result;
            if (rec && Array.isArray(rec.entries)) {
              for (const row of rec.entries) {
                if (!Array.isArray(row) || row.length < 4) continue;
                const [lightId, sig, rawOffsets, hasNearbyWall] = row;
                if (typeof lightId !== "string" || typeof sig !== "string") continue;
                let offsets = null;
                if (rawOffsets !== null && rawOffsets !== undefined) {
                  if (rawOffsets instanceof Float32Array) {
                    offsets = rawOffsets;
                  } else if (Array.isArray(rawOffsets)) {
                    offsets = Float32Array.from(rawOffsets);
                  } else if (ArrayBuffer.isView(rawOffsets) && rawOffsets.BYTES_PER_ELEMENT === 4 && !(rawOffsets instanceof Int32Array) && !(rawOffsets instanceof Uint32Array)) {
                    const len = Math.floor(rawOffsets.byteLength / 4);
                    if (len > 0) {
                      if ((rawOffsets.byteOffset & 3) === 0) {
                        offsets = new Float32Array(rawOffsets.buffer, rawOffsets.byteOffset, len);
                      } else {
                        const copy = rawOffsets.buffer.slice(rawOffsets.byteOffset, rawOffsets.byteOffset + len * 4);
                        offsets = new Float32Array(copy);
                      }
                    }
                  } else {
                    continue;
                  }
                  if (!offsets || offsets.length < 6 || (offsets.length & 1) !== 0) continue;
                  let allFinite = true;
                  for (let oi = 0; oi < offsets.length; oi++) {
                    if (!Number.isFinite(offsets[oi])) { allFinite = false; break; }
                  }
                  if (!allFinite) continue;
                }
                out.set(lightId, { sig, offsets, hasNearbyWall: Boolean(hasNearbyWall) });
              }
            }
          } catch {}
          finally {
            doneOne();
          }
        };
        req.onerror = (ev) => {
          try { ev?.preventDefault?.(); } catch {}
          doneOne();
        };
      }
      tx.oncomplete = finish;
      tx.onerror = (ev) => {
        const err = ev?.target?.error || tx.error;
        handleDbTxError(err);
        try { ev?.preventDefault?.(); } catch {}
        finish();
      };
      tx.onabort = (ev) => {
        const err = ev?.target?.error || tx.error;
        handleDbTxError(err);
        finish();
      };
    } catch (err) {
      handleDbTxError(err);
      finish();
    }
  });
}

let _globalClearGen = 0;
const _clearGenByScene = new Map();

function getSceneClearGen(sceneId) {
  return `${_globalClearGen}:${_clearGenByScene.get(sceneId) || 0}`;
}

/**
 * Persist computed light shadow polygons per level to IndexedDB and prune old records beyond MAX_LEVEL_RECORDS.
 * `entriesByLevel` is Map<levelId, Array<[lightId, sig, Float32Array | null, boolean]>>.
 */
export async function saveLevelPolysToDB(worldId, sceneId, entriesByLevel, { maxRecords = MAX_LEVEL_RECORDS } = {}) {
  if (!sceneId || !(entriesByLevel instanceof Map) || !entriesByLevel.size) return false;
  const startGen = getSceneClearGen(sceneId);
  const isStale = () => getSceneClearGen(sceneId) !== startGen;
  const db = await openPolyCacheDB();
  if (!db || isStale()) return false;

  const now = Date.now();
  const writeOnce = (targetDb) => new Promise((resolve) => {
    if (isStale()) { resolve({ saved: false, quotaHit: false }); return; }
    let quotaHit = false;
    let settled = false;
    let tx = null;
    const done = (res) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    try {
      tx = targetDb.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      for (const [levelId, entries] of entriesByLevel) {
        if (!levelId || !Array.isArray(entries) || !entries.length) continue;
        store.put({
          key: makePolyCacheRecordKey(worldId, sceneId, levelId),
          worldId: worldId || "world",
          sceneId,
          levelId,
          updatedAt: now,
          entries
        });
      }
      tx.oncomplete = () => done({ saved: true, quotaHit: false });
      tx.onerror = (ev) => {
        const err = ev?.target?.error || tx.error;
        try { ev?.preventDefault?.(); } catch {}
        if (err?.name === "QuotaExceededError") {
          quotaHit = true;
        } else {
          handleDbTxError(err);
        }
        try {
          tx.abort?.();
        } catch {
          done({ saved: false, quotaHit });
        }
      };
      tx.onabort = (ev) => {
        const err = ev?.target?.error || tx.error;
        if (err?.name === "QuotaExceededError") quotaHit = true;
        else if (!quotaHit && err) handleDbTxError(err);
        done({ saved: false, quotaHit });
      };
    } catch (err) {
      try { tx?.abort?.(); } catch {}
      if (err?.name === "QuotaExceededError") quotaHit = true;
      else handleDbTxError(err);
      done({ saved: false, quotaHit });
    }
  });

  let { saved, quotaHit } = await writeOnce(db);

  if (quotaHit && !isStale()) {
    const freshDb = await openPolyCacheDB();
    if (freshDb && !isStale()) {
      const evicted = await _pruneRecords(freshDb, (total) => (total > 0 ? Math.max(1, Math.ceil(total / 2)) : 0));
      if (evicted > 0 && !isStale()) {
        const retryDb = await openPolyCacheDB();
        if (retryDb && !isStale()) {
          const retry = await writeOnce(retryDb);
          saved = retry.saved;
        }
      }
    }
  } else if (saved && maxRecords > 0 && !isStale()) {
    const freshDb = await openPolyCacheDB();
    if (freshDb && !isStale()) await _pruneRecords(freshDb, (total) => total - maxRecords);
  }
  return saved;
}

function _pruneRecords(db, calcToDelete) {
  return new Promise((resolve) => {
    let deleted = 0;
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const countReq = store.count();
      countReq.onsuccess = () => {
        try {
          const toDelete = calcToDelete(countReq.result || 0);
          if (toDelete <= 0) return;
          const idx = store.index("updatedAt");
          const cursorReq = typeof idx.openKeyCursor === "function" ? idx.openKeyCursor() : idx.openCursor();
          cursorReq.onsuccess = () => {
            try {
              const cursor = cursorReq.result;
              if (!cursor || deleted >= toDelete) return;
              // W3C IndexedDB: cursor.delete() on a key-only cursor always throws InvalidStateError
              store.delete(cursor.primaryKey);
              deleted++;
              cursor.continue();
            } catch {}
          };
          cursorReq.onerror = (ev) => { try { ev?.preventDefault?.(); } catch {} };
        } catch {}
      };
      countReq.onerror = (ev) => { try { ev?.preventDefault?.(); } catch {} };
      tx.oncomplete = () => resolve(deleted);
      tx.onerror = (ev) => {
        const err = ev?.target?.error || tx.error;
        try { ev?.preventDefault?.(); } catch {}
        handleDbTxError(err);
        resolve(0);
      };
      tx.onabort = (ev) => {
        const err = ev?.target?.error || tx.error;
        if (err) handleDbTxError(err);
        resolve(0);
      };
    } catch (err) {
      handleDbTxError(err);
      resolve(0);
    }
  });
}

function bumpClearGen(sceneId) {
  if (sceneId) {
    _clearGenByScene.set(sceneId, (_clearGenByScene.get(sceneId) || 0) + 1);
  } else {
    _globalClearGen++;
  }
}

/**
 * Clear all persisted light polygon cache entries from IndexedDB (or only those matching `sceneId`, optionally scoped by `worldId`).
 */
export async function clearPolyCacheDB(sceneId = null, worldId = null) {
  bumpClearGen(sceneId);
  const db = await openPolyCacheDB();
  if (!db) return false;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      if (!sceneId && !worldId) {
        store.clear();
      } else if (typeof store.openKeyCursor === "function") {
        const cursorReq = store.openKeyCursor();
        cursorReq.onsuccess = () => {
          try {
            const cursor = cursorReq.result;
            if (!cursor) return;
            const parts = String(cursor.primaryKey || "").split("::");
            const worldMatch = !worldId || parts[0] === worldId;
            const sceneMatch = !sceneId || parts[1] === sceneId;
            if (sceneMatch && worldMatch) store.delete(cursor.primaryKey);
            cursor.continue();
          } catch {}
        };
        cursorReq.onerror = (ev) => { try { ev?.preventDefault?.(); } catch {} };
      } else {
        const cursorReq = store.openCursor();
        cursorReq.onsuccess = () => {
          try {
            const cursor = cursorReq.result;
            if (!cursor) return;
            const v = cursor.value;
            const sceneMatch = !sceneId || v?.sceneId === sceneId;
            const worldMatch = !worldId || v?.worldId === worldId;
            if (sceneMatch && worldMatch) cursor.delete();
            cursor.continue();
          } catch {}
        };
        cursorReq.onerror = (ev) => { try { ev?.preventDefault?.(); } catch {} };
      }
      tx.oncomplete = () => { bumpClearGen(sceneId); resolve(true); };
      tx.onerror = (ev) => {
        const err = ev?.target?.error || tx.error;
        try { ev?.preventDefault?.(); } catch {}
        handleDbTxError(err);
        resolve(false);
      };
      tx.onabort = (ev) => {
        const err = ev?.target?.error || tx.error;
        handleDbTxError(err);
        resolve(false);
      };
    } catch (err) {
      handleDbTxError(err);
      resolve(false);
    }
  });
}
