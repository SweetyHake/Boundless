import { MODULE_ID, escapeHtml } from "./utils.mjs";
import { registerWrapper } from "./wrapper.mjs";

export const ARCHIVE_PREFIX = "boundless-archive-";
export const SETTING_AUTO_CONFIG = "worldOptimizerConfig";
export const SETTING_ACTIVITY_MAP = "worldOptimizerActivity";

const DAY_MS = 86_400_000;
const AUTO_PACK_COOLDOWN_MS = 12 * 3_600_000;
const ARCHIVABLE_TYPE_SET = new Set(["Scene", "Actor", "Item", "JournalEntry", "RollTable"]);
const UUID_REF_RE = /(?:@UUID\[|@Embed\[|data-uuid=["'])((?:Scene|Actor|Item|JournalEntry|RollTable)\.[A-Za-z0-9]{16})(?=[.\]"'\s|#]|$)/g;

let _worldDataRevision = 0;

export function getWorldDataRevision() {
  return _worldDataRevision;
}

export function markWorldDataDirty() {
  _worldDataRevision++;
  return _worldDataRevision;
}

export const WORLD_OPTIMIZER_CATEGORIES = Object.freeze([
  {
    type: "Scene",
    collectionKey: "scenes",
    i18nCore: "DOCUMENT.Scenes",
    i18nFallback: "BOUNDLESS.WorldOptimizer.CatScenes",
    icon: "fa-map",
    archivable: true
  },
  {
    type: "Actor",
    collectionKey: "actors",
    i18nCore: "DOCUMENT.Actors",
    i18nFallback: "BOUNDLESS.WorldOptimizer.CatActors",
    icon: "fa-user",
    archivable: true
  },
  {
    type: "Item",
    collectionKey: "items",
    i18nCore: "DOCUMENT.Items",
    i18nFallback: "BOUNDLESS.WorldOptimizer.CatItems",
    icon: "fa-suitcase",
    archivable: true
  },
  {
    type: "JournalEntry",
    collectionKey: "journal",
    i18nCore: "DOCUMENT.JournalEntries",
    i18nFallback: "BOUNDLESS.WorldOptimizer.CatJournals",
    icon: "fa-book-open",
    archivable: true
  },
  {
    type: "RollTable",
    collectionKey: "tables",
    i18nCore: "DOCUMENT.RollTables",
    i18nFallback: "BOUNDLESS.WorldOptimizer.CatTables",
    icon: "fa-th-list",
    archivable: true
  },
  {
    type: "ChatMessage",
    collectionKey: "messages",
    i18nCore: "SIDEBAR.TabChat",
    i18nFallback: "BOUNDLESS.WorldOptimizer.CatChat",
    icon: "fa-comments",
    archivable: false
  }
]);

export const DEFAULT_AUTOMATION_CONFIG = Object.freeze({
  autoPackMode: "off", // "off" | "notify" | "auto"
  autoPackDays: 14,
  autoUnpackEnabled: true,
  cascadeSceneDeps: true,
  autoPackChatKeep: 0,
  autoPackTypes: Object.freeze({
    Scene: true,
    Actor: true,
    Item: true,
    JournalEntry: true,
    RollTable: true
  }),
  lastAutoPackAt: 0,
  lastAutoPackBatch: null
});

export function loc(key, fallback = "") {
  const i18n = globalThis.game?.i18n;
  if (i18n?.has?.(key)) return i18n.localize(key);
  return fallback || key;
}

export function locFmt(key, data = {}, fallback = "") {
  const i18n = globalThis.game?.i18n;
  if (i18n?.has?.(key)) return i18n.format(key, data);
  return fallback || key;
}

export function localizeCategoryLabel(def) {
  const i18n = globalThis.game?.i18n;
  if (def.i18nCore && i18n?.has?.(def.i18nCore)) return i18n.localize(def.i18nCore);
  return loc(def.i18nFallback, def.type);
}

export function getArchivePackName(docType) {
  return `${ARCHIVE_PREFIX}${String(docType || "").toLowerCase()}`;
}

export function getArchivePackCollectionId(docType) {
  return `world.${getArchivePackName(docType)}`;
}

export function getCategoryDef(docType) {
  return WORLD_OPTIMIZER_CATEGORIES.find((c) => c.type === docType) ?? null;
}

export function formatByteSize(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  const unitMb = loc("BOUNDLESS.WorldOptimizer.UnitMB", "MB");
  const unitKb = loc("BOUNDLESS.WorldOptimizer.UnitKB", "KB");
  const unitB = loc("BOUNDLESS.WorldOptimizer.UnitB", "B");
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} ${unitMb}`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} ${unitKb}`;
  return `${Math.round(n)} ${unitB}`;
}

function getDocSource(doc) {
  return doc?._source ?? (typeof doc?.toObject === "function" ? doc.toObject() : doc);
}

export function estimateDocumentBytes(doc) {
  try {
    return JSON.stringify(getDocSource(doc)).length;
  } catch {
    return 0;
  }
}

export function getFolderPathNames(doc) {
  const path = [];
  let folder = doc?.folder ?? null;
  const guard = new Set();
  while (folder && !guard.has(folder)) {
    guard.add(folder);
    if (folder.name) path.unshift(String(folder.name));
    folder = folder.folder ?? null;
  }
  return path;
}

// ---------------------------------------------------------------------------
// World settings helpers (automation config & activity timestamps)
// ---------------------------------------------------------------------------

export function getAutomationConfig(gameObj = globalThis.game) {
  let raw = null;
  try {
    raw = gameObj?.settings?.get?.(MODULE_ID, SETTING_AUTO_CONFIG);
  } catch {}
  const mergedTypes = {
    ...DEFAULT_AUTOMATION_CONFIG.autoPackTypes,
    ...(raw?.autoPackTypes && typeof raw.autoPackTypes === "object" ? raw.autoPackTypes : {})
  };
  const mode = raw?.autoPackMode === "notify" || raw?.autoPackMode === "auto" ? raw.autoPackMode : "off";
  const days = Math.max(1, Math.min(365, Math.round(Number(raw?.autoPackDays ?? DEFAULT_AUTOMATION_CONFIG.autoPackDays) || 14)));
  const chatKeep = Math.max(0, Math.min(500, Math.round(Number(raw?.autoPackChatKeep ?? 0) || 0)));
  return {
    autoPackMode: mode,
    autoPackDays: days,
    autoUnpackEnabled: raw?.autoUnpackEnabled !== false,
    cascadeSceneDeps: raw?.cascadeSceneDeps !== false,
    autoPackChatKeep: chatKeep,
    autoPackTypes: mergedTypes,
    lastAutoPackAt: Number(raw?.lastAutoPackAt || 0) || 0,
    lastAutoPackBatch: raw?.lastAutoPackBatch && typeof raw.lastAutoPackBatch === "object" ? raw.lastAutoPackBatch : null
  };
}

export async function saveAutomationConfig(patch, gameObj = globalThis.game) {
  const cur = getAutomationConfig(gameObj);
  const next = {
    ...cur,
    ...(patch || {}),
    autoPackTypes: {
      ...cur.autoPackTypes,
      ...(patch?.autoPackTypes || {})
    }
  };
  if (gameObj?.settings?.set && gameObj?.user?.isGM) {
    await gameObj.settings.set(MODULE_ID, SETTING_AUTO_CONFIG, next);
  }
  return next;
}

export function getActivityMap(gameObj = globalThis.game) {
  try {
    const raw = gameObj?.settings?.get?.(MODULE_ID, SETTING_ACTIVITY_MAP);
    return raw && typeof raw === "object" ? { ...raw } : {};
  } catch {
    return {};
  }
}

let _pendingActivity = null;
let _activityFlushTimer = null;

export function recordDocumentActivity(uuid, ts = Date.now()) {
  if (!uuid || typeof uuid !== "string") return;
  if (!globalThis.game?.user?.isGM) return;
  if (!_pendingActivity) _pendingActivity = new Map();
  const prev = _pendingActivity.get(uuid) || 0;
  if (ts > prev) _pendingActivity.set(uuid, ts);

  if (!_activityFlushTimer) {
    _activityFlushTimer = setTimeout(async () => {
      _activityFlushTimer = null;
      const batch = _pendingActivity;
      _pendingActivity = null;
      if (!batch?.size || !globalThis.game?.user?.isGM || !globalThis.game?.settings?.set) return;
      try {
        const cur = getActivityMap();
        let changed = false;
        for (const [k, v] of batch.entries()) {
          if ((cur[k] || 0) < v) {
            cur[k] = v;
            changed = true;
          }
        }
        // Cap map size to prevent bloat on ancient worlds
        const keys = Object.keys(cur);
        if (keys.length > 4000) {
          keys.sort((a, b) => (cur[a] || 0) - (cur[b] || 0));
          for (let i = 0; i < keys.length - 3500; i++) delete cur[keys[i]];
          changed = true;
        }
        if (changed) {
          await globalThis.game.settings.set(MODULE_ID, SETTING_ACTIVITY_MAP, cur);
        }
      } catch {}
    }, 8000);
  }
}

export function getDocumentLastActiveMs(docType, doc, activityMap = null) {
  const uuid = doc?.uuid || (doc?.id ? `${docType}.${doc.id}` : "");
  const tracked = Number((activityMap && uuid ? activityMap[uuid] : 0) || 0);
  const modified = Number(doc?._stats?.modifiedTime ?? doc?._source?._stats?.modifiedTime ?? 0);
  const created = Number(doc?._stats?.createdTime ?? doc?._source?._stats?.createdTime ?? 0);
  return Math.max(tracked, modified, created, 0);
}

export function isDocumentPinned(doc) {
  return Boolean(doc?.flags?.[MODULE_ID]?.keepInWorld ?? doc?._source?.flags?.[MODULE_ID]?.keepInWorld);
}

export async function toggleDocumentPin(docType, docId) {
  const def = getCategoryDef(docType);
  if (!def) return false;
  const doc = globalThis.game?.[def.collectionKey]?.get?.(docId);
  if (!doc) return false;
  const next = !isDocumentPinned(doc);
  if (typeof doc.setFlag === "function") {
    if (next) await doc.setFlag(MODULE_ID, "keepInWorld", true);
    else if (typeof doc.unsetFlag === "function") await doc.unsetFlag(MODULE_ID, "keepInWorld");
    else await doc.setFlag(MODULE_ID, "keepInWorld", false);
  } else if (typeof doc.update === "function") {
    await doc.update({ [`flags.${MODULE_ID}.keepInWorld`]: next });
  }
  markWorldDataDirty();
  return next;
}

// ---------------------------------------------------------------------------
// Smart Dependency & Protection Graph
// ---------------------------------------------------------------------------

function addToMapSet(map, key, val) {
  if (!key || !val) return;
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(val);
}

const BARE_UUID_REF_RE = /(?<![A-Za-z0-9_.])((?:Scene|Actor|Item|JournalEntry|RollTable)\.[A-Za-z0-9]{16})(?=[."'\s,\]})\\]|$)/g;

function scanUuidRefsFromSource(sourceObj, ownerKey, refsMap, byteSizes = null, { includeBareUuids = false } = {}) {
  if (!sourceObj || typeof sourceObj !== "object") return;
  let raw = "";
  try {
    raw = JSON.stringify(sourceObj);
  } catch {
    return;
  }
  if (byteSizes && ownerKey) byteSizes.set(ownerKey, raw.length);
  if (!raw) return;
  const hasRichRef = raw.indexOf("@UUID[") !== -1 || raw.indexOf("@Embed[") !== -1 || raw.indexOf("data-uuid=") !== -1;
  if (hasRichRef) {
    UUID_REF_RE.lastIndex = 0;
    let m;
    while ((m = UUID_REF_RE.exec(raw)) !== null) {
      const targetKey = m[1];
      if (targetKey === ownerKey) continue;
      addToMapSet(refsMap, targetKey, ownerKey);
    }
  }
  if (includeBareUuids) {
    BARE_UUID_REF_RE.lastIndex = 0;
    let m;
    while ((m = BARE_UUID_REF_RE.exec(raw)) !== null) {
      const targetKey = m[1];
      if (targetKey === ownerKey) continue;
      addToMapSet(refsMap, targetKey, ownerKey);
    }
  }
}

export function buildWorldReferenceGraph(gameObj = globalThis.game, canvasObj = globalThis.canvas) {
  const activeSceneIds = new Set();
  const navSceneIds = new Set();
  const combatSceneIds = new Set();

  const playerActorIds = new Set();
  const combatActorIds = new Set();
  const actorSceneMap = new Map(); // actorId -> Set<sceneId>
  const journalSceneMap = new Map(); // journalId -> Set<sceneId>
  const uuidRefs = new Map(); // "Type.id" -> Set<"OwnerType.ownerId">
  const byteSizes = new Map(); // "Type.id" -> serialized JSON length

  if (canvasObj?.scene?.id) activeSceneIds.add(canvasObj.scene.id);
  for (const tok of canvasObj?.tokens?.placeables ?? []) {
    const aid = tok?.actor?.id ?? tok?.document?.actorId;
    const sid = canvasObj?.scene?.id || "__canvas__";
    if (aid) addToMapSet(actorSceneMap, aid, sid);
  }

  for (const combat of gameObj?.combats ?? []) {
    const cSid = combat?.scene?.id ?? (typeof combat?.scene === "string" ? combat.scene : null);
    if (cSid) combatSceneIds.add(cSid);
    for (const c of combat?.combatants ?? []) {
      const aid = c?.actorId ?? c?.actor?.id;
      if (aid) combatActorIds.add(aid);
    }
  }

  for (const u of gameObj?.users ?? []) {
    const cid = u?.character?.id ?? (typeof u?.character === "string" ? u.character : null);
    if (cid) playerActorIds.add(cid);
  }

  for (const scene of gameObj?.scenes ?? []) {
    if (!scene?.id) continue;
    if (scene.active || scene.isView) activeSceneIds.add(scene.id);
    if (scene.navigation) navSceneIds.add(scene.id);

    const tokens = scene.tokens ?? scene._source?.tokens ?? [];
    for (const td of tokens) {
      const aid = td?.actorId ?? td?.actor?.id;
      if (aid) addToMapSet(actorSceneMap, aid, scene.id);
    }

    const notes = scene.notes ?? scene._source?.notes ?? [];
    for (const note of notes) {
      const jid = note?.entryId ?? note?.entry?.id;
      if (jid) addToMapSet(journalSceneMap, jid, scene.id);
    }

    const sJournal = scene.journal?.id ?? (typeof scene.journal === "string" ? scene.journal : null) ?? scene._source?.journal;
    if (sJournal) addToMapSet(journalSceneMap, sJournal, scene.id);

    scanUuidRefsFromSource(getDocSource(scene), `Scene.${scene.id}`, uuidRefs, byteSizes, { includeBareUuids: true });
  }

  for (const macro of gameObj?.macros ?? []) {
    if (!macro?.id) continue;
    scanUuidRefsFromSource(getDocSource(macro), `Macro.${macro.id}`, uuidRefs, byteSizes, { includeBareUuids: true });
  }

  for (const actor of gameObj?.actors ?? []) {
    if (!actor?.id) continue;
    if (actor.hasPlayerOwner || actor.type === "character") {
      playerActorIds.add(actor.id);
    }
    // Include bare DocumentUUIDField references (SummonActivity, CastActivity, TransformActivity, Advancement, ActiveEffect.origin)
    scanUuidRefsFromSource(getDocSource(actor), `Actor.${actor.id}`, uuidRefs, byteSizes, { includeBareUuids: true });
  }

  for (const item of gameObj?.items ?? []) {
    if (!item?.id) continue;
    scanUuidRefsFromSource(getDocSource(item), `Item.${item.id}`, uuidRefs, byteSizes, { includeBareUuids: true });
  }

  for (const journal of gameObj?.journal ?? []) {
    if (!journal?.id) continue;
    scanUuidRefsFromSource(getDocSource(journal), `JournalEntry.${journal.id}`, uuidRefs, byteSizes, { includeBareUuids: true });
  }

  for (const table of gameObj?.tables ?? []) {
    if (!table?.id) continue;
    const ownerKey = `RollTable.${table.id}`;
    scanUuidRefsFromSource(getDocSource(table), ownerKey, uuidRefs, byteSizes, { includeBareUuids: true });

    const results = table.results ?? table._source?.results ?? [];
    for (const r of results) {
      const docUuid = r?.documentUuid ?? r?._source?.documentUuid;
      if (typeof docUuid === "string" && docUuid.includes(".")) {
        const parts = docUuid.split(".");
        if (ARCHIVABLE_TYPE_SET.has(parts[0]) && parts[1]) {
          const tKey = `${parts[0]}.${parts[1]}`;
          if (tKey !== ownerKey) addToMapSet(uuidRefs, tKey, ownerKey);
        }
      }
      const col = r?.documentCollection ?? r?._source?.documentCollection;
      const did = r?.documentId ?? r?._source?.documentId;
      if (ARCHIVABLE_TYPE_SET.has(col) && did) {
        const tKey = `${col}.${did}`;
        if (tKey !== ownerKey) addToMapSet(uuidRefs, tKey, ownerKey);
      }
    }
  }

  return {
    activeSceneIds,
    navSceneIds,
    combatSceneIds,
    playerActorIds,
    combatActorIds,
    actorSceneMap,
    journalSceneMap,
    uuidRefs,
    byteSizes
  };
}

export function isSceneProtected(scene, canvasObj = globalThis.canvas, graph = null) {
  if (!scene) return true;
  if (scene.active || scene.isView) return true;
  if (canvasObj?.scene?.id && scene.id === canvasObj.scene.id) return true;
  if (scene.navigation) return true;
  if (isDocumentPinned(scene)) return true;
  if (graph?.activeSceneIds?.has(scene.id)) return true;
  if (graph?.navSceneIds?.has(scene.id)) return true;
  if (graph?.combatSceneIds?.has(scene.id)) return true;
  if (graph?.uuidRefs?.has(`Scene.${scene.id}`)) return true;
  return false;
}

export function getProtectionReason(docType, doc, graph, canvasObj = globalThis.canvas) {
  if (!doc) return { code: "active", labelKey: "BOUNDLESS.WorldOptimizer.ReasonActive" };
  if (isDocumentPinned(doc)) {
    return { code: "pinned", labelKey: "BOUNDLESS.WorldOptimizer.ReasonPinned" };
  }

  if (docType === "Scene") {
    if (doc.active || doc.isView || canvasObj?.scene?.id === doc.id || graph?.activeSceneIds?.has(doc.id)) {
      return { code: "active", labelKey: "BOUNDLESS.WorldOptimizer.ReasonActive" };
    }
    if (graph?.combatSceneIds?.has(doc.id)) {
      return { code: "combat", labelKey: "BOUNDLESS.WorldOptimizer.ReasonCombat" };
    }
    if (doc.navigation || graph?.navSceneIds?.has(doc.id)) {
      return { code: "navigation", labelKey: "BOUNDLESS.WorldOptimizer.ReasonNavigation" };
    }
    if (graph?.uuidRefs?.has(`Scene.${doc.id}`)) {
      return { code: "referenced", labelKey: "BOUNDLESS.WorldOptimizer.ReasonReferenced" };
    }
    return null;
  }

  if (docType === "Actor") {
    if (doc.hasPlayerOwner || doc.type === "character" || graph?.playerActorIds?.has(doc.id)) {
      return { code: "player", labelKey: "BOUNDLESS.WorldOptimizer.ReasonPlayer" };
    }
    if (graph?.combatActorIds?.has(doc.id)) {
      return { code: "combat", labelKey: "BOUNDLESS.WorldOptimizer.ReasonCombat" };
    }
    if (graph?.actorSceneMap?.has(doc.id)) {
      return { code: "onScene", labelKey: "BOUNDLESS.WorldOptimizer.ReasonOnScene" };
    }
    if (graph?.uuidRefs?.has(`Actor.${doc.id}`)) {
      return { code: "referenced", labelKey: "BOUNDLESS.WorldOptimizer.ReasonReferenced" };
    }
    return null;
  }

  if (docType === "JournalEntry") {
    if (graph?.journalSceneMap?.has(doc.id)) {
      return { code: "onScene", labelKey: "BOUNDLESS.WorldOptimizer.ReasonOnScene" };
    }
    if (graph?.uuidRefs?.has(`JournalEntry.${doc.id}`)) {
      return { code: "referenced", labelKey: "BOUNDLESS.WorldOptimizer.ReasonReferenced" };
    }
    return null;
  }

  if (docType === "Item" || docType === "RollTable") {
    if (graph?.uuidRefs?.has(`${docType}.${doc.id}`)) {
      return { code: "referenced", labelKey: "BOUNDLESS.WorldOptimizer.ReasonReferenced" };
    }
    return null;
  }

  return null;
}

export function collectProtectedActorSets(gameObj = globalThis.game, canvasObj = globalThis.canvas) {
  const g = buildWorldReferenceGraph(gameObj, canvasObj);
  const activeSceneActorIds = new Set(g.actorSceneMap.keys());
  return {
    activeSceneActorIds,
    combatActorIds: g.combatActorIds,
    playerCharIds: g.playerActorIds,
    graph: g
  };
}

export function isActorProtected(actor, sets) {
  if (!actor) return true;
  if (sets?.graph) return Boolean(getProtectionReason("Actor", actor, sets.graph));
  if (actor.hasPlayerOwner || actor.type === "character" || isDocumentPinned(actor)) return true;
  if (sets?.activeSceneActorIds?.has(actor.id)) return true;
  if (sets?.combatActorIds?.has(actor.id)) return true;
  if (sets?.playerCharIds?.has(actor.id)) return true;
  return false;
}

export function analyzeWorldDocuments(gameObj = globalThis.game, canvasObj = globalThis.canvas, { now = Date.now(), config = null } = {}) {
  const cfg = config || getAutomationConfig(gameObj);
  const activityMap = getActivityMap(gameObj);
  const graph = buildWorldReferenceGraph(gameObj, canvasObj);
  const categories = [];
  let totalBytes = 0;
  let archivableBytes = 0;
  let staleBytes = 0;
  let staleCount = 0;
  let totalDocs = 0;

  for (const def of WORLD_OPTIMIZER_CATEGORIES) {
    const col = gameObj?.[def.collectionKey];
    const items = col ? Array.from(col) : [];
    const nameCounts = new Map();
    for (let i = 0; i < items.length; i++) {
      const norm = String(items[i]?.name ?? "").trim().toLowerCase();
      if (norm) nameCounts.set(norm, (nameCounts.get(norm) || 0) + 1);
    }

    let catBytes = 0;
    let catArchBytes = 0;
    let catArchCount = 0;
    let catStaleCount = 0;
    let catStaleBytes = 0;
    const entries = [];

    for (let i = 0; i < items.length; i++) {
      const doc = items[i];
      if (!doc?.id) continue;
      const cachedBytes = graph.byteSizes?.get(`${def.type}.${doc.id}`);
      const bytes = cachedBytes !== undefined ? cachedBytes : estimateDocumentBytes(doc);
      catBytes += bytes;

      const pinned = def.archivable ? isDocumentPinned(doc) : false;
      const reason = def.archivable ? getProtectionReason(def.type, doc, graph, canvasObj) : null;
      const isProtected = Boolean(reason);

      const lastActiveAt = def.archivable ? getDocumentLastActiveMs(def.type, doc, activityMap) : 0;
      const idleDays = lastActiveAt > 0 ? Math.max(0, Math.floor((now - lastActiveAt) / DAY_MS)) : null;
      const isStale = Boolean(def.archivable && !isProtected && idleDays !== null && idleDays >= cfg.autoPackDays);

      if (def.archivable && !isProtected) {
        catArchBytes += bytes;
        catArchCount++;
        if (isStale) {
          catStaleCount++;
          catStaleBytes += bytes;
        }
      }

      if (def.archivable) {
        const name = String(doc.name || doc.id);
        const norm = String(doc.name ?? "").trim().toLowerCase();
        const folderPath = getFolderPathNames(doc);
        const folderText = folderPath.length ? folderPath.join(" / ") : "";
        entries.push({
          id: doc.id,
          name,
          img: doc.img || doc.thumb || "",
          bytes,
          protected: isProtected,
          pinned,
          reasonCode: reason?.code || null,
          reasonLabelKey: reason?.labelKey || null,
          lastActiveAt,
          idleDays,
          isStale,
          isDuplicate: Boolean(norm && (nameCounts.get(norm) || 0) > 1),
          folderPath,
          folderText,
          searchText: folderText ? `${name}\n${folderText}`.toLowerCase() : name.toLowerCase()
        });
      }
    }

    entries.sort((a, b) => b.bytes - a.bytes);
    totalBytes += catBytes;
    archivableBytes += catArchBytes;
    staleBytes += catStaleBytes;
    staleCount += catStaleCount;
    totalDocs += items.length;

    categories.push({
      type: def.type,
      collectionKey: def.collectionKey,
      label: localizeCategoryLabel(def),
      icon: def.icon,
      archivable: def.archivable,
      count: items.length,
      totalBytes: catBytes,
      archivableCount: catArchCount,
      archivableBytes: catArchBytes,
      staleCount: catStaleCount,
      staleBytes: catStaleBytes,
      entries
    });
  }

  for (const cat of categories) {
    cat.sharePct = totalBytes > 0 ? Math.max(cat.totalBytes > 0 ? 2 : 0, Math.round((cat.totalBytes / totalBytes) * 100)) : 0;
  }

  return {
    totalBytes,
    archivableBytes,
    staleBytes,
    staleCount,
    totalDocs,
    graph,
    categories
  };
}

export function recomputeReportStaleness(report, config = null) {
  if (!report?.categories) return report;
  const days = Math.max(1, Number(config?.autoPackDays ?? DEFAULT_AUTOMATION_CONFIG.autoPackDays) || 14);
  let totalArchBytes = 0;
  let totalStaleBytes = 0;
  let totalStaleCount = 0;

  for (const cat of report.categories) {
    if (!cat.archivable) continue;
    let archCount = 0;
    let archBytes = 0;
    let staleCount = 0;
    let staleBytes = 0;
    for (const e of cat.entries) {
      e.isStale = Boolean(!e.protected && e.idleDays !== null && e.idleDays >= days);
      if (!e.protected) {
        archCount++;
        archBytes += e.bytes;
        if (e.isStale) {
          staleCount++;
          staleBytes += e.bytes;
        }
      }
    }
    cat.archivableCount = archCount;
    cat.archivableBytes = archBytes;
    cat.staleCount = staleCount;
    cat.staleBytes = staleBytes;
    totalArchBytes += archBytes;
    totalStaleBytes += staleBytes;
    totalStaleCount += staleCount;
  }

  report.archivableBytes = totalArchBytes;
  report.staleBytes = totalStaleBytes;
  report.staleCount = totalStaleCount;
  return report;
}

export function updateReportEntryPin(report, docType, docId, { gameObj = globalThis.game, canvasObj = globalThis.canvas, config = null } = {}) {
  const cat = report?.categories?.find((c) => c.type === docType);
  const entry = cat?.entries?.find((e) => e.id === docId);
  const def = getCategoryDef(docType);
  if (!cat || !entry || !def) return null;

  const doc = gameObj?.[def.collectionKey]?.get?.(docId);
  if (!doc) return null;

  const pinned = isDocumentPinned(doc);
  const reason = getProtectionReason(docType, doc, report.graph, canvasObj);
  entry.pinned = pinned;
  entry.protected = Boolean(reason);
  entry.reasonCode = reason?.code || null;
  entry.reasonLabelKey = reason?.labelKey || null;

  recomputeReportStaleness(report, config || getAutomationConfig(gameObj));
  return entry;
}

// ---------------------------------------------------------------------------
// Archive Index Cache (powers instant @UUID resolution & auto-unpack)
// ---------------------------------------------------------------------------

const _archiveIndexCache = new Map(); // docType -> Map<id, { id, name, img, packId }>
let _archiveIndexWarming = null;

export function getArchiveIndexEntry(docType, id) {
  return _archiveIndexCache.get(docType)?.get(id) ?? null;
}

export function clearArchiveIndexCache() {
  _archiveIndexCache.clear();
}

export function userCanViewArchivedEntry(docOrEntry, user = globalThis.game?.user) {
  if (!user || user.isGM) return true;
  if (user.isBanned) return false;
  if (!docOrEntry || typeof docOrEntry !== "object") return false;
  // Mirror Foundry v14 BaseItem#getUserLevel: embedded Items ignore their own ownership field and inherit parent's level
  if (docOrEntry.documentName === "Item" && docOrEntry.parent) {
    return userCanViewArchivedEntry(docOrEntry.parent, user);
  }
  // Mirror Foundry v14 Scene embedded documents (they do NOT inherit Scene ownership, except MeasuredTemplate)
  if (docOrEntry.parent) {
    const dn = docOrEntry.documentName;
    if (dn === "Tile" || dn === "Wall" || dn === "AmbientLight" || dn === "AmbientSound") {
      return false;
    }
    if (dn === "MeasuredTemplate") {
      const authorId = docOrEntry._source?.author ?? (typeof docOrEntry.author === "string" ? docOrEntry.author : docOrEntry.author?.id);
      if (authorId && authorId === user.id) return true;
      return userCanViewArchivedEntry(docOrEntry.parent, user);
    }
    if (dn === "Note" || dn === "Drawing") {
      const authorId = docOrEntry._source?.author ?? (typeof docOrEntry.author === "string" ? docOrEntry.author : docOrEntry.author?.id);
      return Boolean(authorId && authorId === user.id);
    }
    if (dn === "Token") {
      if (docOrEntry.actor) return userCanViewArchivedEntry(docOrEntry.actor, user);
      const actorId = docOrEntry._source?.actorId ?? docOrEntry.actorId;
      return !actorId;
    }
  }
  const inPack = Boolean(docOrEntry.inCompendium || docOrEntry.pack);
  if (!inPack && typeof docOrEntry.testUserPermission === "function") {
    try { return Boolean(docOrEntry.testUserPermission(user, "LIMITED")); } catch { return false; }
  }
  const own = docOrEntry._source?.ownership ?? docOrEntry.ownership;
  if (!own || typeof own !== "object") {
    return docOrEntry.parent ? userCanViewArchivedEntry(docOrEntry.parent, user) : false;
  }
  const uid = user.id;
  const hasUserOwn = Boolean(uid && Object.prototype.hasOwnProperty.call(own, uid) && own[uid] !== undefined && own[uid] !== null);
  const lvl = hasUserOwn ? own[uid] : own.default;
  // Mirror Foundry v14 BaseRegion#getUserLevel: Region INHERIT (-1) resolves to NONE (0), NOT Scene ownership
  if (Number(lvl) === -1 && docOrEntry.parent && docOrEntry.documentName !== "Region") {
    return userCanViewArchivedEntry(docOrEntry.parent, user);
  }
  return Number(lvl) >= 1;
}

export async function refreshArchiveIndexCache(docType = null, gameObj = globalThis.game) {
  const types = docType ? [docType] : Array.from(ARCHIVABLE_TYPE_SET);
  await Promise.all(types.map(async (t) => {
    const colId = getArchivePackCollectionId(t);
    const pack = gameObj?.packs?.get?.(colId);
    const map = new Map();
    if (pack) {
      try {
        const index = await pack.getIndex({ fields: ["name", "img", "thumb", "ownership"] });
        for (const e of index) {
          if (!e?._id) continue;
          map.set(e._id, {
            id: e._id,
            name: String(e.name || e._id),
            img: e.img || e.thumb || "",
            ownership: e.ownership ?? null,
            packId: colId
          });
        }
      } catch {}
    }
    _archiveIndexCache.set(t, map);
  }));
  return _archiveIndexCache;
}

export function warmArchiveIndexCache(gameObj = globalThis.game) {
  if (_archiveIndexWarming) return _archiveIndexWarming;
  _archiveIndexWarming = refreshArchiveIndexCache(null, gameObj)
    .catch(() => {})
    .finally(() => { _archiveIndexWarming = null; });
  return _archiveIndexWarming;
}

export async function analyzeArchivePacks(gameObj = globalThis.game) {
  const archivableDefs = WORLD_OPTIMIZER_CATEGORIES.filter((def) => def.archivable);
  const categories = await Promise.all(archivableDefs.map(async (def) => {
    const colId = getArchivePackCollectionId(def.type);
    const pack = gameObj?.packs?.get?.(colId) ?? null;
    const entries = [];
    const cacheMap = new Map();
    if (pack) {
      try {
        const index = await pack.getIndex({ fields: ["name", "img", "thumb", "folder", "ownership"] });
        for (const e of index) {
          if (!e?._id) continue;
          const name = String(e.name || e._id);
          const item = {
            id: e._id,
            name,
            img: e.img || e.thumb || "",
            ownership: e.ownership ?? null,
            packId: colId,
            searchText: name.toLowerCase()
          };
          entries.push(item);
          cacheMap.set(e._id, item);
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
      } catch {}
    }
    _archiveIndexCache.set(def.type, cacheMap);
    return {
      type: def.type,
      collectionKey: def.collectionKey,
      label: localizeCategoryLabel(def),
      icon: def.icon,
      packId: colId,
      exists: Boolean(pack),
      count: entries.length,
      entries
    };
  }));

  let totalArchived = 0;
  for (const cat of categories) totalArchived += cat.count;

  return { totalArchived, categories };
}

// ---------------------------------------------------------------------------
// Compendium Archive & Cascade Restore
// ---------------------------------------------------------------------------

function getDocumentClass(docType) {
  return globalThis.CONFIG?.[docType]?.documentClass
    ?? globalThis.foundry?.documents?.[docType]
    ?? globalThis[docType]
    ?? null;
}

async function ensureArchiveCompendium(docType) {
  const name = getArchivePackName(docType);
  const colId = getArchivePackCollectionId(docType);
  let pack = globalThis.game?.packs?.get?.(colId);
  if (pack) return pack;

  const def = getCategoryDef(docType);
  const catLabel = def ? localizeCategoryLabel(def) : docType;
  const archivePrefix = loc("BOUNDLESS.WorldOptimizer.ArchivePackPrefix", "Boundless Archive");
  const label = `${archivePrefix} ${catLabel}`;

  const CC = globalThis.foundry?.documents?.collections?.CompendiumCollection ?? globalThis.CompendiumCollection;
  if (!CC?.createCompendium) {
    throw new Error("CompendiumCollection.createCompendium is unavailable.");
  }
  pack = await CC.createCompendium({
    type: docType,
    label,
    name,
    packageType: "world",
    ownership: { PLAYER: "NONE", ASSISTANT: "OWNER" }
  });
  return pack;
}

async function ensureFolderPathInTarget(docType, folderPath, pack = null, cache = new Map()) {
  if (!Array.isArray(folderPath) || !folderPath.length) return null;
  const FolderCls = getDocumentClass("Folder");
  if (!FolderCls?.create) return null;

  let parentId = null;
  let pathKey = "";
  const existingFolders = pack
    ? Array.from(pack.folders ?? [])
    : Array.from(globalThis.game?.folders ?? []).filter((f) => f.type === docType);

  for (let i = 0; i < folderPath.length; i++) {
    const seg = String(folderPath[i] || "").trim();
    if (!seg) continue;
    pathKey = pathKey ? `${pathKey}/${seg}` : seg;
    if (cache.has(pathKey)) {
      parentId = cache.get(pathKey);
      continue;
    }
    const found = existingFolders.find((f) =>
      f.name === seg && (f.folder?.id ?? f.folder ?? null) === parentId
    );
    if (found) {
      parentId = found.id;
      cache.set(pathKey, parentId);
      continue;
    }
    try {
      const created = await FolderCls.create(
        { name: seg, type: docType, folder: parentId },
        pack ? { pack: pack.collection } : {}
      );
      if (created?.id) {
        parentId = created.id;
        existingFolders.push(created);
        cache.set(pathKey, parentId);
      }
    } catch {
      return parentId;
    }
  }
  return parentId;
}

function collectSceneDirectDeps(sceneObj) {
  const actorIds = new Set();
  const journalIds = new Set();
  for (const td of sceneObj?.tokens ?? []) {
    const aid = td?.actorId ?? td?.actor?.id;
    if (aid) actorIds.add(aid);
  }
  for (const note of sceneObj?.notes ?? []) {
    const jid = note?.entryId ?? note?.entry?.id;
    if (jid) journalIds.add(jid);
  }
  const sj = sceneObj?.journal?.id ?? (typeof sceneObj?.journal === "string" ? sceneObj.journal : null);
  if (sj) journalIds.add(sj);
  return {
    Actor: Array.from(actorIds),
    JournalEntry: Array.from(journalIds)
  };
}

export function findExclusiveSceneDependencies(sceneIds, gameObj = globalThis.game, canvasObj = globalThis.canvas, prebuiltGraph = null) {
  const targetScenes = new Set(sceneIds || []);
  if (!targetScenes.size) return { Actor: [], JournalEntry: [] };
  const graph = prebuiltGraph || buildWorldReferenceGraph(gameObj, canvasObj);

  const exclusiveActors = [];
  for (const [actorId, sSet] of graph.actorSceneMap.entries()) {
    if (!sSet.size) continue;
    let onlyInTargets = true;
    for (const sid of sSet) {
      if (!targetScenes.has(sid)) {
        onlyInTargets = false;
        break;
      }
    }
    if (!onlyInTargets) continue;
    const actor = gameObj?.actors?.get?.(actorId);
    if (!actor) continue;
    if (isDocumentPinned(actor)) continue;
    if (actor.hasPlayerOwner || actor.type === "character" || graph.playerActorIds.has(actorId)) continue;
    if (graph.combatActorIds.has(actorId)) continue;
    if (graph.uuidRefs.has(`Actor.${actorId}`)) continue;
    exclusiveActors.push(actorId);
  }

  const exclusiveJournals = [];
  for (const [journalId, sSet] of graph.journalSceneMap.entries()) {
    if (!sSet.size) continue;
    let onlyInTargets = true;
    for (const sid of sSet) {
      if (!targetScenes.has(sid)) {
        onlyInTargets = false;
        break;
      }
    }
    if (!onlyInTargets) continue;
    const journal = gameObj?.journal?.get?.(journalId);
    if (!journal) continue;
    if (isDocumentPinned(journal)) continue;
    if (graph.uuidRefs.has(`JournalEntry.${journalId}`)) continue;
    exclusiveJournals.push(journalId);
  }

  return { Actor: exclusiveActors, JournalEntry: exclusiveJournals };
}

export async function archiveDocumentsToCompendium(docType, docIds, { onProgress, cascadeSceneDeps = false } = {}) {
  const def = WORLD_OPTIMIZER_CATEGORIES.find((c) => c.type === docType && c.archivable);
  if (!def) throw new Error(`Unsupported archive document type: ${docType}`);
  const col = globalThis.game?.[def.collectionKey];
  const DocCls = getDocumentClass(docType);
  if (!col || !DocCls) throw new Error(`Collection or Document class unavailable for ${docType}`);

  const uniqueIds = Array.from(new Set(docIds || []));
  const graph = buildWorldReferenceGraph(globalThis.game, globalThis.canvas);
  const docs = [];
  const skippedIds = [];
  for (const id of uniqueIds) {
    const doc = col.get?.(id);
    if (!doc) continue;
    if (getProtectionReason(docType, doc, graph, globalThis.canvas)) {
      skippedIds.push(id);
      continue;
    }
    docs.push(doc);
  }
  if (!docs.length) {
    return {
      archivedIds: [],
      skippedIds,
      freedBytes: 0,
      cascaded: { Actor: [], JournalEntry: [] },
      packCollection: getArchivePackCollectionId(docType)
    };
  }

  // Compute exclusive scene deps before removing the scenes from world
  const preCascadeDeps = (docType === "Scene" && cascadeSceneDeps)
    ? findExclusiveSceneDependencies(docs.map((d) => d.id), globalThis.game, globalThis.canvas, graph)
    : { Actor: [], JournalEntry: [] };

  const pack = await ensureArchiveCompendium(docType);
  const wasLocked = Boolean(pack.locked);
  if (wasLocked && typeof pack.configure === "function") {
    await pack.configure({ locked: false });
  }

  const verifiedIds = [];
  let freedBytes = 0;
  try {
    const existingIndex = await pack.getIndex();
    const existingPackIds = new Set(Array.from(existingIndex).map((e) => e._id));
    const folderCache = new Map();
    const chunkSize = 25;

    for (let offset = 0; offset < docs.length; offset += chunkSize) {
      const slice = docs.slice(offset, offset + chunkSize);
      const toCreate = [];
      const toUpdate = [];
      const bytesById = new Map();

      for (const doc of slice) {
        bytesById.set(doc.id, estimateDocumentBytes(doc));
        const obj = typeof doc.toObject === "function" ? doc.toObject() : structuredClone(doc._source);
        const folderPath = getFolderPathNames(doc);
        const targetFolderId = await ensureFolderPathInTarget(docType, folderPath, pack, folderCache);
        obj.folder = targetFolderId;
        obj.flags = obj.flags && typeof obj.flags === "object" ? { ...obj.flags } : {};
        const modFlags = {
          ...(obj.flags[MODULE_ID] && typeof obj.flags[MODULE_ID] === "object" ? obj.flags[MODULE_ID] : {}),
          archiveFolderPath: folderPath,
          archivedAt: Date.now()
        };
        if (docType === "Scene") {
          const deps = collectSceneDirectDeps(obj);
          if (deps.Actor.length || deps.JournalEntry.length) {
            modFlags.archiveDeps = deps;
          }
        }
        obj.flags[MODULE_ID] = modFlags;
        if (existingPackIds.has(doc.id)) toUpdate.push(obj);
        else toCreate.push(obj);
      }

      if (toCreate.length) {
        await DocCls.createDocuments(toCreate, { pack: pack.collection, keepId: true });
      }

      const updatedFailedIds = new Set();
      if (toUpdate.length) {
        try {
          if (typeof DocCls.updateDocuments === "function") {
            await DocCls.updateDocuments(toUpdate, { pack: pack.collection, diff: false, recursive: false });
          } else {
            await DocCls.deleteDocuments(toUpdate.map((o) => o._id), { pack: pack.collection });
            await DocCls.createDocuments(toUpdate, { pack: pack.collection, keepId: true });
          }
        } catch (err) {
          console.error(`${MODULE_ID} | Failed to refresh existing archived ${docType} documents:`, err);
          for (const o of toUpdate) updatedFailedIds.add(o._id);
        }
      }

      const freshIndex = await pack.getIndex();
      const confirmedSet = new Set(Array.from(freshIndex).map((e) => e._id));
      const batchVerified = [];
      for (const doc of slice) {
        if (confirmedSet.has(doc.id) && !updatedFailedIds.has(doc.id)) {
          batchVerified.push(doc.id);
          verifiedIds.push(doc.id);
          existingPackIds.add(doc.id);
          freedBytes += bytesById.get(doc.id) || 0;
        } else {
          skippedIds.push(doc.id);
        }
      }

      if (batchVerified.length) {
        await DocCls.deleteDocuments(batchVerified);
      }
      onProgress?.(Math.min(docs.length, offset + slice.length), docs.length);
    }
  } finally {
    if (wasLocked && typeof pack.configure === "function") {
      try { await pack.configure({ locked: true }); } catch {}
    }
  }

  await refreshArchiveIndexCache(docType);
  if (verifiedIds.length) markWorldDataDirty();

  const cascaded = { Actor: [], JournalEntry: [] };
  if (docType === "Scene" && cascadeSceneDeps && verifiedIds.length) {
    if (preCascadeDeps.Actor.length) {
      const aRes = await archiveDocumentsToCompendium("Actor", preCascadeDeps.Actor, { cascadeSceneDeps: false });
      cascaded.Actor = aRes.archivedIds;
      freedBytes += aRes.freedBytes;
    }
    if (preCascadeDeps.JournalEntry.length) {
      const jRes = await archiveDocumentsToCompendium("JournalEntry", preCascadeDeps.JournalEntry, { cascadeSceneDeps: false });
      cascaded.JournalEntry = jRes.archivedIds;
      freedBytes += jRes.freedBytes;
    }
  }

  return {
    archivedIds: verifiedIds,
    skippedIds,
    freedBytes,
    cascaded,
    packCollection: pack.collection
  };
}

export async function restoreDocumentsFromArchive(docType, docIds, { onProgress, cascadeSceneDeps = true } = {}) {
  const def = WORLD_OPTIMIZER_CATEGORIES.find((c) => c.type === docType && c.archivable);
  if (!def) throw new Error(`Unsupported restore document type: ${docType}`);
  const col = globalThis.game?.[def.collectionKey];
  const DocCls = getDocumentClass(docType);
  const pack = globalThis.game?.packs?.get?.(getArchivePackCollectionId(docType));
  if (!col || !DocCls || !pack) {
    return { restoredIds: [], skippedIds: Array.from(docIds || []), cascadedRestored: { Actor: [], JournalEntry: [] } };
  }

  const uniqueIds = Array.from(new Set(docIds || []));
  if (!uniqueIds.length) {
    return { restoredIds: [], skippedIds: [], cascadedRestored: { Actor: [], JournalEntry: [] } };
  }

  const wasLocked = Boolean(pack.locked);
  if (wasLocked && typeof pack.configure === "function") {
    await pack.configure({ locked: false });
  }

  const restoredIds = [];
  const skippedIds = [];
  const cascadedRestored = { Actor: [], JournalEntry: [] };
  try {
    const folderCache = new Map();
    const chunkSize = 20;

    for (let offset = 0; offset < uniqueIds.length; offset += chunkSize) {
      const slice = uniqueIds.slice(offset, offset + chunkSize);
      const loadedObjs = [];
      const fetchedDocs = await Promise.all(slice.map((id) => pack.getDocument(id)));
      for (let i = 0; i < slice.length; i++) {
        const id = slice[i];
        const doc = fetchedDocs[i];
        if (!doc) {
          skippedIds.push(id);
          continue;
        }
        const obj = typeof doc.toObject === "function" ? doc.toObject() : structuredClone(doc._source);
        loadedObjs.push({ id, obj });
      }

      // If restoring Scenes, auto-restore any missing Actor / JournalEntry deps from archive first!
      if (docType === "Scene" && cascadeSceneDeps && loadedObjs.length) {
        const missingActorIds = new Set();
        const missingJournalIds = new Set();
        const worldActors = globalThis.game?.actors;
        const worldJournals = globalThis.game?.journal;

        for (const { obj } of loadedObjs) {
          const direct = collectSceneDirectDeps(obj);
          const saved = obj.flags?.[MODULE_ID]?.archiveDeps;
          for (const aid of [...direct.Actor, ...(Array.isArray(saved?.Actor) ? saved.Actor : [])]) {
            if (aid && !worldActors?.has?.(aid)) missingActorIds.add(aid);
          }
          for (const jid of [...direct.JournalEntry, ...(Array.isArray(saved?.JournalEntry) ? saved.JournalEntry : [])]) {
            if (jid && !worldJournals?.has?.(jid)) missingJournalIds.add(jid);
          }
        }

        if (missingActorIds.size && globalThis.game?.packs?.get?.(getArchivePackCollectionId("Actor"))) {
          const aRes = await restoreDocumentsFromArchive("Actor", Array.from(missingActorIds), { cascadeSceneDeps: false });
          cascadedRestored.Actor.push(...aRes.restoredIds);
        }
        if (missingJournalIds.size && globalThis.game?.packs?.get?.(getArchivePackCollectionId("JournalEntry"))) {
          const jRes = await restoreDocumentsFromArchive("JournalEntry", Array.from(missingJournalIds), { cascadeSceneDeps: false });
          cascadedRestored.JournalEntry.push(...jRes.restoredIds);
        }
      }

      const keepIdBatch = [];
      const newIdBatch = [];
      const sourceIdForNew = [];

      for (const { id, obj } of loadedObjs) {
        const folderPath = Array.isArray(obj.flags?.[MODULE_ID]?.archiveFolderPath)
          ? obj.flags[MODULE_ID].archiveFolderPath
          : [];
        const targetFolderId = await ensureFolderPathInTarget(docType, folderPath, null, folderCache);
        obj.folder = targetFolderId;
        if (obj.flags?.[MODULE_ID]) {
          delete obj.flags[MODULE_ID].archiveFolderPath;
          delete obj.flags[MODULE_ID].archivedAt;
          delete obj.flags[MODULE_ID].archiveDeps;
          if (!Object.keys(obj.flags[MODULE_ID]).length) delete obj.flags[MODULE_ID];
        }
        if (col.has?.(id)) {
          delete obj._id;
          newIdBatch.push(obj);
          sourceIdForNew.push(id);
        } else {
          keepIdBatch.push(obj);
        }
      }

      const packIdsToDelete = [];
      if (keepIdBatch.length) {
        const created = await DocCls.createDocuments(keepIdBatch, { keepId: true });
        for (const c of created ?? []) {
          if (c?.id && col.has?.(c.id)) {
            restoredIds.push(c.id);
            packIdsToDelete.push(c.id);
            recordDocumentActivity(`${docType}.${c.id}`);
          }
        }
      }
      if (newIdBatch.length) {
        const created = await DocCls.createDocuments(newIdBatch);
        for (let i = 0; i < (created?.length ?? 0); i++) {
          if (created[i]?.id) {
            restoredIds.push(created[i].id);
            recordDocumentActivity(`${docType}.${created[i].id}`);
            if (sourceIdForNew[i]) packIdsToDelete.push(sourceIdForNew[i]);
          }
        }
      }

      if (packIdsToDelete.length) {
        await DocCls.deleteDocuments(packIdsToDelete, { pack: pack.collection });
      }
      onProgress?.(Math.min(uniqueIds.length, offset + slice.length), uniqueIds.length);
    }
  } finally {
    if (wasLocked && typeof pack.configure === "function") {
      try { await pack.configure({ locked: true }); } catch {}
    }
  }

  await refreshArchiveIndexCache(docType);
  if (restoredIds.length || cascadedRestored.Actor.length || cascadedRestored.JournalEntry.length) {
    markWorldDataDirty();
  }
  return { restoredIds, skippedIds, cascadedRestored };
}

export async function pruneOldChatMessages(keepLatest = 30) {
  const keep = Math.max(0, Math.round(Number(keepLatest) || 0));
  const messages = globalThis.game?.messages;
  const ChatCls = getDocumentClass("ChatMessage");
  if (!messages || !ChatCls) return { deleted: 0, kept: 0 };

  const all = Array.from(messages).sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
  if (all.length <= keep) return { deleted: 0, kept: all.length };

  const oldIds = all.slice(0, all.length - keep).map((m) => m.id).filter(Boolean);
  if (!oldIds.length) return { deleted: 0, kept: all.length };

  await ChatCls.deleteDocuments(oldIds);
  markWorldDataDirty();
  return { deleted: oldIds.length, kept: all.length - oldIds.length };
}

// ---------------------------------------------------------------------------
// Auto-Pack Planning, Execution & Undo
// ---------------------------------------------------------------------------

export function planAutoArchive(report, config = null, gameObj = globalThis.game, canvasObj = globalThis.canvas) {
  const cfg = config || getAutomationConfig(gameObj);
  const byType = { Scene: [], Actor: [], Item: [], JournalEntry: [], RollTable: [] };
  let totalCount = 0;
  let totalBytes = 0;

  for (const cat of report?.categories ?? []) {
    if (!cat.archivable || !cfg.autoPackTypes?.[cat.type]) continue;
    for (const e of cat.entries) {
      if (e.protected || !e.isStale) continue;
      byType[cat.type].push(e.id);
      totalCount++;
      totalBytes += e.bytes;
    }
  }

  // Include exclusive Actor/JournalEntry deps of stale scenes in the preview estimate
  if (cfg.cascadeSceneDeps && byType.Scene.length) {
    const extra = findExclusiveSceneDependencies(byType.Scene, gameObj, canvasObj, report?.graph ?? null);
    const actorCat = report?.categories?.find((c) => c.type === "Actor");
    const journalCat = report?.categories?.find((c) => c.type === "JournalEntry");
    const actorMap = actorCat?.entries?.length ? new Map(actorCat.entries.map((e) => [e.id, e])) : null;
    const journalMap = journalCat?.entries?.length ? new Map(journalCat.entries.map((e) => [e.id, e])) : null;
    const existingActors = new Set(byType.Actor);
    const existingJournals = new Set(byType.JournalEntry);

    for (const aid of extra.Actor) {
      if (existingActors.has(aid)) continue;
      const entry = actorMap?.get(aid);
      if (entry) {
        totalCount++;
        totalBytes += entry.bytes;
      }
    }
    for (const jid of extra.JournalEntry) {
      if (existingJournals.has(jid)) continue;
      const entry = journalMap?.get(jid);
      if (entry) {
        totalCount++;
        totalBytes += entry.bytes;
      }
    }
  }

  return { byType, totalCount, totalBytes };
}

let _autoArchiveRunning = false;

export async function runAutoArchive({ force = false, onProgress } = {}) {
  if (_autoArchiveRunning) return { skipped: true, reason: "busy" };
  if (!globalThis.game?.user?.isGM) return { skipped: true, reason: "not-gm" };

  const cfg = getAutomationConfig();
  const now = Date.now();
  if (!force) {
    if (cfg.autoPackMode !== "auto") return { skipped: true, reason: "mode" };
    if (cfg.lastAutoPackAt && (now - cfg.lastAutoPackAt) < AUTO_PACK_COOLDOWN_MS) {
      return { skipped: true, reason: "cooldown" };
    }
  }

  _autoArchiveRunning = true;
  try {
    const report = analyzeWorldDocuments(globalThis.game, globalThis.canvas, { now, config: cfg });
    const plan = planAutoArchive(report, cfg);
    const order = ["Scene", "Actor", "Item", "JournalEntry", "RollTable"];
    const movedByType = {};
    let totalMoved = 0;
    let totalFreed = 0;
    const grandTotal = order.reduce((acc, t) => acc + (plan.byType[t]?.length || 0), 0);
    let completedBefore = 0;

    for (const type of order) {
      const ids = plan.byType[type] || [];
      if (!ids.length) continue;
      const baseDone = completedBefore;
      const res = await archiveDocumentsToCompendium(type, ids, {
        onProgress: onProgress ? (done) => onProgress(baseDone + done, grandTotal) : undefined,
        cascadeSceneDeps: type === "Scene" && cfg.cascadeSceneDeps
      });
      completedBefore += ids.length;
      if (res.archivedIds.length) {
        movedByType[type] = [...(movedByType[type] || []), ...res.archivedIds];
        totalMoved += res.archivedIds.length;
      }
      if (res.cascaded?.Actor?.length) {
        movedByType.Actor = [...(movedByType.Actor || []), ...res.cascaded.Actor];
        totalMoved += res.cascaded.Actor.length;
      }
      if (res.cascaded?.JournalEntry?.length) {
        movedByType.JournalEntry = [...(movedByType.JournalEntry || []), ...res.cascaded.JournalEntry];
        totalMoved += res.cascaded.JournalEntry.length;
      }
      totalFreed += res.freedBytes;
    }

    let chatDeleted = 0;
    if (cfg.autoPackChatKeep > 0) {
      const cRes = await pruneOldChatMessages(cfg.autoPackChatKeep);
      chatDeleted = cRes.deleted;
    }

    const patch = { lastAutoPackAt: now };
    if (totalMoved > 0) {
      patch.lastAutoPackBatch = {
        at: now,
        count: totalMoved,
        freedBytes: totalFreed,
        items: movedByType
      };
    }
    await saveAutomationConfig(patch);

    return {
      skipped: false,
      totalMoved,
      totalFreed,
      chatDeleted,
      movedByType
    };
  } finally {
    _autoArchiveRunning = false;
  }
}

export async function undoLastAutoArchive({ onProgress } = {}) {
  if (!globalThis.game?.user?.isGM) return { restoredCount: 0 };
  const cfg = getAutomationConfig();
  const batch = cfg.lastAutoPackBatch;
  if (!batch?.items) return { restoredCount: 0 };

  let restoredCount = 0;
  // Restore dependencies first, then scenes
  const order = ["Actor", "JournalEntry", "Item", "RollTable", "Scene"];
  const grandTotal = order.reduce((acc, t) => acc + (Array.isArray(batch.items[t]) ? batch.items[t].length : 0), 0);
  let completedBefore = 0;
  for (const type of order) {
    const ids = Array.isArray(batch.items[type]) ? batch.items[type] : [];
    if (!ids.length) continue;
    const baseDone = completedBefore;
    const res = await restoreDocumentsFromArchive(type, ids, {
      onProgress: onProgress ? (done) => onProgress(baseDone + done, grandTotal) : undefined,
      cascadeSceneDeps: type === "Scene"
    });
    completedBefore += ids.length;
    restoredCount += res.restoredIds.length;
  }

  await saveAutomationConfig({ lastAutoPackBatch: null });
  return { restoredCount };
}

// ---------------------------------------------------------------------------
// Transparent Auto-Unpack Engine (UUID links, Embeds, Click Interception)
// ---------------------------------------------------------------------------

export function parseWorldArchiveUuid(uuid) {
  if (typeof uuid !== "string" || !uuid || uuid.startsWith("Compendium.")) return null;
  const parts = uuid.split(".");
  if (parts.length < 2) return null;
  const [docType, id] = parts;
  if (!ARCHIVABLE_TYPE_SET.has(docType) || !id) return null;
  const embedded = parts.length > 2 ? parts.slice(2) : null;
  return { docType, id, embedded };
}

function clampOwnershipToReadOnly(own) {
  if (!own || typeof own !== "object") return own;
  const maxLvl = globalThis.CONST?.DOCUMENT_OWNERSHIP_LEVELS?.OBSERVER ?? 2;
  const out = {};
  for (const [k, v] of Object.entries(own)) {
    const n = Number(v);
    out[k] = Number.isFinite(n) && n > maxLvl ? maxLvl : v;
  }
  return out;
}

function clampObjectTreeReadOnly(obj) {
  if (!obj || typeof obj !== "object") return obj;
  if (obj.ownership && typeof obj.ownership === "object") {
    obj.ownership = clampOwnershipToReadOnly(obj.ownership);
  }
  for (const key of ["pages", "items", "effects", "regions"]) {
    const arr = obj[key];
    if (!Array.isArray(arr)) continue;
    for (let i = 0; i < arr.length; i++) {
      if (arr[i] && typeof arr[i] === "object") clampObjectTreeReadOnly(arr[i]);
    }
  }
  if (Array.isArray(obj.tokens)) {
    for (let i = 0; i < obj.tokens.length; i++) {
      const delta = obj.tokens[i]?.delta;
      if (delta && typeof delta === "object") clampObjectTreeReadOnly(delta);
    }
  }
  return obj;
}

function createDetachedArchivedDoc(docType, sourceDoc, { readOnly = true } = {}) {
  const DocCls = getDocumentClass(docType);
  if (typeof DocCls !== "function" || typeof sourceDoc?.toObject !== "function") return null;
  try {
    const data = sourceDoc.toObject();
    if (readOnly) clampObjectTreeReadOnly(data);
    // Use `fromSource(data, { strict: false })` matching Foundry's ClientDatabaseBackend so legacy/non-strict
    // fields in archived documents never throw DataModelValidationError and fall back to pack-bound docs.
    if (typeof DocCls.fromSource === "function") {
      return DocCls.fromSource(data, { strict: false });
    }
    return new DocCls(data, { strict: false });
  } catch {
    return null;
  }
}

const _inFlightUnpacks = new Map(); // "${docType}.${id}" -> Promise<restoreResult>

function resolveWorldArchiveUuid(rawUuid, relativeTo = null) {
  if (!rawUuid || typeof rawUuid !== "string") return null;
  let uuid = rawUuid;
  if (rawUuid.startsWith(".") && relativeTo && typeof globalThis.foundry?.utils?.parseUuid === "function") {
    try {
      const res = globalThis.foundry.utils.parseUuid(rawUuid, { relative: relativeTo });
      if (res?.uuid) uuid = res.uuid;
    } catch {}
  }
  const parsed = parseWorldArchiveUuid(uuid);
  return parsed ? { uuid, parsed } : null;
}

function resolveEmbeddedFromDoc(rootDoc, embedded) {
  if (!rootDoc || !Array.isArray(embedded) || embedded.length < 2 || (embedded.length % 2) !== 0) {
    return null;
  }
  let cur = rootDoc;
  for (let i = 0; i < embedded.length; i += 2) {
    const embName = embedded[i];
    const embId = embedded[i + 1];
    if (!cur || !embName || !embId) return null;
    let next = null;
    if (typeof cur.getEmbeddedDocument === "function") {
      try { next = cur.getEmbeddedDocument(embName, embId) ?? null; } catch { next = null; }
    }
    if (!next && embName === "JournalEntryPage") {
      next = cur.pages?.get?.(embId) ?? null;
    }
    if (!next) return null;
    cur = next;
  }
  return cur;
}

export async function openOrUnpackArchivedUuid(uuid, { gameObj = globalThis.game, forceUnpack = false, hash = null } = {}) {
  const parsed = parseWorldArchiveUuid(uuid);
  if (!parsed) return null;
  const { docType, id, embedded } = parsed;
  const def = getCategoryDef(docType);
  if (!def) return null;

  // Already in world? Let Foundry handle normally
  const existing = gameObj?.[def.collectionKey]?.get?.(id);
  if (existing) return existing;

  const packId = getArchivePackCollectionId(docType);
  const pack = gameObj?.packs?.get?.(packId);
  if (!pack) return null;

  const cfg = getAutomationConfig(gameObj);
  let targetDoc = null;

  let isDetachedReadOnly = false;
  if (gameObj?.user?.isGM && (forceUnpack || cfg.autoUnpackEnabled)) {
    const unpackKey = `${docType}.${id}`;
    let unpackProm = _inFlightUnpacks.get(unpackKey);
    const isInitiator = !unpackProm;
    if (!unpackProm) {
      unpackProm = restoreDocumentsFromArchive(docType, [id], { cascadeSceneDeps: true })
        .finally(() => {
          if (_inFlightUnpacks.get(unpackKey) === unpackProm) _inFlightUnpacks.delete(unpackKey);
        });
      _inFlightUnpacks.set(unpackKey, unpackProm);
    }
    const res = await unpackProm;
    const restoredId = res?.restoredIds?.[0] ?? id;
    targetDoc = gameObj[def.collectionKey]?.get?.(restoredId) ?? null;
    if (isInitiator && res?.restoredIds?.length && targetDoc) {
      const depsCount = (res.cascadedRestored?.Actor?.length || 0) + (res.cascadedRestored?.JournalEntry?.length || 0);
      const msg = depsCount > 0
        ? locFmt("BOUNDLESS.WorldOptimizer.AutoUnpackedWithDeps", { name: targetDoc.name, deps: depsCount })
        : locFmt("BOUNDLESS.WorldOptimizer.AutoUnpacked", { name: targetDoc.name });
      globalThis.ui?.notifications?.info?.(msg);
    }
  } else {
    targetDoc = await pack.getDocument(id);
    if (!targetDoc) return null;
    const isJournalPage = docType === "JournalEntry" && embedded?.length === 2 && embedded[0] === "JournalEntryPage";
    if (isJournalPage) {
      const page = resolveEmbeddedFromDoc(targetDoc, embedded);
      if (!page || !userCanViewArchivedEntry(page, gameObj?.user)) return null;
    } else if (embedded?.length) {
      const embDoc = resolveEmbeddedFromDoc(targetDoc, embedded);
      if (!embDoc || !userCanViewArchivedEntry(embDoc, gameObj?.user)) return null;
    } else if (!userCanViewArchivedEntry(targetDoc, gameObj?.user)) {
      return null;
    }
    // In Foundry v14, archive packs default to PLAYER: NONE so GM-only secrets stay hidden in the sidebar.
    // Because Document#getUserLevel returns compendium-level NONE for any inCompendium doc, instantiate a
    // detached client-side copy (pack: null) with ownership clamped to <= OBSERVER so DocumentSheetV2#isVisible
    // matches doc ownership while isEditable / canUserModify stay strictly false (no save/create errors).
    if (!gameObj?.user?.isGM && targetDoc.pack) {
      const detached = createDetachedArchivedDoc(docType, targetDoc, { readOnly: true });
      if (detached) {
        targetDoc = detached;
        isDetachedReadOnly = true;
      }
    }
  }

  if (!targetDoc) return null;

  if (docType === "Scene" && !embedded?.length) {
    if (typeof targetDoc.view === "function" && !targetDoc.pack && !isDetachedReadOnly) {
      await targetDoc.view();
    } else {
      targetDoc.sheet?.render?.(isDetachedReadOnly ? { force: true, editable: false } : true);
    }
    return targetDoc;
  }

  if (docType === "JournalEntry" && embedded?.length === 2 && embedded[0] === "JournalEntryPage") {
    targetDoc.sheet?.render?.({
      force: true,
      ...(isDetachedReadOnly ? { editable: false } : {}),
      pageId: embedded[1],
      ...(hash ? { anchor: hash } : {})
    });
    return targetDoc;
  }

  if (embedded?.length) {
    const embDoc = resolveEmbeddedFromDoc(targetDoc, embedded);
    if (!embDoc) return null;
    if (isDetachedReadOnly && typeof embDoc.getUserLevel === "function") {
      // Clamp detached embedded docs without an ownership field (e.g. player-authored Note/Drawing or actorless Token)
      // to OBSERVER (2) so DocumentSheetV2#isEditable stays false and cannot submit against a missing parent Scene.
      const origGetLevel = embDoc.getUserLevel;
      const maxLvl = globalThis.CONST?.DOCUMENT_OWNERSHIP_LEVELS?.OBSERVER ?? 2;
      try {
        Object.defineProperty(embDoc, "getUserLevel", {
          value: (u) => Math.min(maxLvl, origGetLevel.call(embDoc, u)),
          configurable: true
        });
      } catch {}
    }
    embDoc.sheet?.render?.(isDetachedReadOnly ? { force: true, editable: false } : true);
    return embDoc;
  }

  targetDoc.sheet?.render?.(isDetachedReadOnly ? { force: true, editable: false } : true);
  return targetDoc;
}

let _unpackInstalled = false;

export function installAutoUnpackEngine() {
  if (_unpackInstalled) return;
  _unpackInstalled = true;

  // 1. Live @UUID content links for archived world docs (strictly via libWrapper)
  if (globalThis.foundry?.applications?.ux?.TextEditor?.implementation?._createContentLink) {
    registerWrapper(
      "foundry.applications.ux.TextEditor.implementation._createContentLink",
      async function (wrapped, match, options = {}) {
        const el = await wrapped(match, options);
        try {
          if (!el || !el.classList?.contains?.("broken")) return el;
          const [type, target, hash, name] = match.slice(1, 5);
          if (type !== "UUID" || !target) return el;
          const resolved = resolveWorldArchiveUuid(target, options.relativeTo);
          if (!resolved) return el;
          const { uuid: resolvedUuid, parsed } = resolved;

          if (!_archiveIndexCache.has(parsed.docType)) {
            await refreshArchiveIndexCache(parsed.docType);
          }
          const entry = getArchiveIndexEntry(parsed.docType, parsed.id);
          if (!entry) return el;
          let embDoc = null;
          if (parsed.embedded?.length) {
            if ((parsed.embedded.length % 2) !== 0) return el;
            const pack = globalThis.game?.packs?.get?.(entry.packId);
            const doc = await pack?.getDocument?.(parsed.id);
            embDoc = resolveEmbeddedFromDoc(doc, parsed.embedded);
            if (!embDoc || !userCanViewArchivedEntry(embDoc, globalThis.game?.user)) return el;
          } else if (!userCanViewArchivedEntry(entry, globalThis.game?.user)) {
            return el;
          }

          el.classList.remove("broken");
          el.draggable = true;
          if (typeof el.setAttribute === "function") el.setAttribute("draggable", "true");
          el.dataset.link = "";
          el.dataset.uuid = resolvedUuid;
          const targetType = parsed.embedded?.length >= 2 ? parsed.embedded[parsed.embedded.length - 2] : parsed.docType;
          if (parsed.embedded?.length >= 2) {
            el.dataset.type = targetType;
            el.dataset.id = parsed.embedded[parsed.embedded.length - 1];
          } else {
            el.dataset.type = parsed.docType;
            el.dataset.id = parsed.id;
          }
          el.dataset.pack = entry.packId;
          el.dataset.boundlessArchived = "true";
          if (hash) el.dataset.hash = hash;

          const iconCls = globalThis.CONFIG?.[targetType]?.sidebarIcon
            || globalThis.CONFIG?.[parsed.docType]?.sidebarIcon
            || "fa-solid fa-box-archive";
          // Never expose a hidden parent document title when linking an embedded child (JournalEntryPage, Note, Drawing, etc.)
          const label = name || embDoc?.name || (parsed.embedded?.length ? resolvedUuid : (entry.name || resolvedUuid));
          el.innerHTML = `<i class="${escapeHtml(iconCls)}" inert></i>${escapeHtml(label)}`;
        } catch {}
        return el;
      },
      { key: "wopt:createContentLink", type: "WRAPPER" }
    );
  }

  // 2. Live @Embed blocks for archived world docs (strictly via libWrapper)
  if (globalThis.foundry?.applications?.ux?.TextEditor?.implementation?._embedContent) {
    registerWrapper(
      "foundry.applications.ux.TextEditor.implementation._embedContent",
      async function (wrapped, match, options = {}) {
        const el = await wrapped(match, options);
        try {
          if (!el || !el.classList?.contains?.("broken")) return el;
          const TE = globalThis.foundry.applications.ux.TextEditor.implementation;
          const { label } = match.groups || {};
          const config = TE._parseEmbedConfig?.(match.groups?.config, { relative: options.relativeTo });
          const resolved = resolveWorldArchiveUuid(config?.uuid, options.relativeTo);
          if (!resolved) return el;
          const { parsed } = resolved;

          if (!_archiveIndexCache.has(parsed.docType)) {
            await refreshArchiveIndexCache(parsed.docType);
          }
          const entry = getArchiveIndexEntry(parsed.docType, parsed.id);
          if (!entry) return el;
          if (!parsed.embedded?.length && !userCanViewArchivedEntry(entry, globalThis.game?.user)) return el;

          const pack = globalThis.game?.packs?.get?.(entry.packId);
          const doc = await pack?.getDocument?.(parsed.id);
          if (!doc) return el;
          const packTargetDoc = parsed.embedded?.length ? resolveEmbeddedFromDoc(doc, parsed.embedded) : doc;
          if (!packTargetDoc || !userCanViewArchivedEntry(packTargetDoc, globalThis.game?.user)) return el;

          // Instantiate detached world-UUID copy so <cite> emits the original world UUID (handled by our click
          // interceptor), then set <document-embed uuid="..."> to the cached compendium UUID so Foundry's
          // HTMLDocumentEmbedElement#connectedCallback resolves fromUuid() cleanly and runs onEmbed(), and stamp
          // data-pack on internal world-UUID links so TextEditor.#onDragContentLink never throws on null.
          const detached = createDetachedArchivedDoc(parsed.docType, doc, { readOnly: !globalThis.game?.user?.isGM });
          const rootTarget = detached ?? doc;
          const targetDoc = parsed.embedded?.length ? resolveEmbeddedFromDoc(rootTarget, parsed.embedded) : rootTarget;
          if (!targetDoc?.toEmbed) return el;
          const embed = await targetDoc.toEmbed({ label, ...config }, options);
          if (!embed) return el;
          if (packTargetDoc?.uuid && typeof embed.setAttribute === "function") {
            embed.setAttribute("uuid", packTargetDoc.uuid);
          }
          if (typeof embed.querySelectorAll === "function") {
            for (const a of embed.querySelectorAll("a[data-link][data-uuid]")) {
              const linkParsed = parseWorldArchiveUuid(a.dataset?.uuid);
              if (linkParsed && linkParsed.docType === parsed.docType && linkParsed.id === parsed.id) {
                if (!a.dataset.pack) a.dataset.pack = entry.packId;
                a.dataset.boundlessArchived = "true";
              }
            }
          }
          return embed;
        } catch {}
        return el;
      },
      { key: "wopt:embedContent", type: "WRAPPER" }
    );
  }

  // 3. Transparent click capture for archived world @UUID links
  if (globalThis.document?.addEventListener) {
    globalThis.document.addEventListener("click", (event) => {
      const link = event.target?.closest?.("a[data-link][data-uuid]");
      if (!link) return;
      const uuid = link.dataset.uuid;
      const parsed = parseWorldArchiveUuid(uuid);
      if (!parsed) return;
      const def = getCategoryDef(parsed.docType);
      if (!def || globalThis.game?.[def.collectionKey]?.has?.(parsed.id)) return;

      const isArchived = link.dataset.boundlessArchived === "true" || Boolean(getArchiveIndexEntry(parsed.docType, parsed.id));
      if (!isArchived) return;

      event.preventDefault();
      event.stopImmediatePropagation();
      openOrUnpackArchivedUuid(uuid, { hash: link.dataset.hash || null }).catch((err) => {
        console.error(`${MODULE_ID} | Auto-unpack failed for ${uuid}:`, err);
      });
    }, true);
  }
}

// ---------------------------------------------------------------------------
// Activity Tracker & Ready Auto-Pack Scheduler
// ---------------------------------------------------------------------------

let _activityInstalled = false;

export function installActivityTracker() {
  if (_activityInstalled) return;
  _activityInstalled = true;

  Hooks.on("canvasReady", (c) => {
    markWorldDataDirty();
    if (!globalThis.game?.user?.isGM || !c?.scene?.id) return;
    const now = Date.now();
    recordDocumentActivity(`Scene.${c.scene.id}`, now);
    for (const td of c.scene.tokens ?? []) {
      if (td?.actorId) recordDocumentActivity(`Actor.${td.actorId}`, now);
    }
    for (const note of c.scene.notes ?? []) {
      if (note?.entryId) recordDocumentActivity(`JournalEntry.${note.entryId}`, now);
    }
  });

  for (const [hook, type] of [
    ["updateScene", "Scene"],
    ["updateActor", "Actor"],
    ["updateItem", "Item"],
    ["updateJournalEntry", "JournalEntry"],
    ["updateRollTable", "RollTable"]
  ]) {
    Hooks.on(hook, (doc) => {
      if (!doc?.pack) markWorldDataDirty();
      if (!globalThis.game?.user?.isGM || !doc?.id || doc.pack) return;
      recordDocumentActivity(`${type}.${doc.id}`);
    });
  }

  for (const dirtyHook of [
    "createScene", "deleteScene",
    "createActor", "deleteActor",
    "createItem", "deleteItem",
    "createJournalEntry", "deleteJournalEntry",
    "createRollTable", "deleteRollTable",
    "createChatMessage", "deleteChatMessage",
    "createCombat", "updateCombat", "deleteCombat",
    "createCombatant", "deleteCombatant",
    "deleteToken", "updateUser"
  ]) {
    Hooks.on(dirtyHook, (doc) => {
      if (!doc?.pack) markWorldDataDirty();
    });
  }

  Hooks.on("createToken", (doc) => {
    markWorldDataDirty();
    if (!globalThis.game?.user?.isGM || !doc?.actorId) return;
    recordDocumentActivity(`Actor.${doc.actorId}`);
  });

  Hooks.on("renderApplicationV2", (app) => {
    if (!globalThis.game?.user?.isGM) return;
    const doc = app?.document;
    if (!doc?.id || doc.pack || !ARCHIVABLE_TYPE_SET.has(doc.documentName)) return;
    recordDocumentActivity(`${doc.documentName}.${doc.id}`);
  });
}

let _autoCheckScheduled = false;

export function scheduleAutoArchiveCheck() {
  if (_autoCheckScheduled) return;
  _autoCheckScheduled = true;

  // Warm archive index cache for all users (GM + players) so @UUID links stay alive
  setTimeout(() => {
    warmArchiveIndexCache();
  }, 1500);

  // Run auto-archive or notification check only on the active GM after startup settles
  setTimeout(async () => {
    try {
      const g = globalThis.game;
      if (!g?.user?.isGM) return;
      const activeGM = g.users?.activeGM;
      if (activeGM && activeGM.id !== g.user.id) return;

      const cfg = getAutomationConfig(g);
      if (cfg.autoPackMode === "off") return;

      const now = Date.now();
      if (cfg.lastAutoPackAt && (now - cfg.lastAutoPackAt) < AUTO_PACK_COOLDOWN_MS) return;

      const report = analyzeWorldDocuments(g, globalThis.canvas, { now, config: cfg });
      const plan = planAutoArchive(report, cfg, g, globalThis.canvas);
      if (!plan.totalCount) return;

      if (cfg.autoPackMode === "notify") {
        if (plan.totalBytes >= 512 * 1024 || plan.totalCount >= 10) {
          globalThis.ui?.notifications?.info?.(
            locFmt("BOUNDLESS.WorldOptimizer.AutoNotifyReady", {
              count: plan.totalCount,
              size: formatByteSize(plan.totalBytes)
            })
          );
          await saveAutomationConfig({ lastAutoPackAt: now }, g);
        }
        return;
      }

      if (cfg.autoPackMode === "auto") {
        const res = await runAutoArchive({ force: false });
        if (!res.skipped && res.totalMoved > 0) {
          globalThis.ui?.notifications?.info?.(
            locFmt("BOUNDLESS.WorldOptimizer.AutoPackDone", {
              count: res.totalMoved,
              size: formatByteSize(res.totalFreed)
            })
          );
        }
      }
    } catch (err) {
      console.warn(`${MODULE_ID} | Auto-archive check failed:`, err);
    }
  }, 15000);
}
