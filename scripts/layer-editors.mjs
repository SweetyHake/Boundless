import {
  MODULE_ID,
  getEffectiveScale,
  getExistingSheet,
  isSheetActiveOrRendering,
  makeVirtualId,
  attachVirtualCollectionProxy
} from "./utils.mjs";
import {
  computeTileRotatedAABB,
  virtualLightToDocData,
  virtualSoundToDocData,
  virtualTileToDocData,
  serializeLightDoc,
  serializeSoundDoc,
  serializeTileDoc
} from "./spatial-codec.mjs";
import { registerSceneEmbeddedHandler } from "./scene-embedded-dispatcher.mjs";
import { registerWrapper } from "./wrapper.mjs";

const LIGHT_STREAM_MIN_SCALE = 0.22;
const SOUND_STREAM_MIN_SCALE = 0.18;
const TILE_STREAM_MIN_SCALE = 0.18;
const MAX_LIGHTS_IN_VIEW = 260;
const MAX_SOUNDS_IN_VIEW = 200;
const MAX_TILES_IN_VIEW = 160;
const MAX_MACRO_MARKERS = 1500;
const LAYER_MOUNT_BUDGET_MS = 2.5;
const LAYER_SYNC_MOUNTS_PER_PASS = 4;

function drawShapeDataOutline(gfx, shape, lineColor = 0xEEEEEE, lineAlpha = 0.4) {
  if (!gfx || !shape) return;
  const s = canvas.dimensions?.uiScale || 1;
  gfx.lineStyle(2 * s, lineColor, lineAlpha);
  if (Array.isArray(shape.polygons) && shape.polygons.length > 0) {
    for (const poly of shape.polygons) gfx.drawShape(poly);
  } else if (typeof shape.radius === "number" && shape.radius > 0) {
    gfx.drawCircle(shape.x || 0, shape.y || 0, shape.radius);
  } else if (typeof shape.type === "number") {
    gfx.drawShape(shape);
  }
}

function destroyPlaceableEntry(layer, entry, byKey, byId, { closeSheet = false } = {}) {
  if (!entry) return;
  if (byKey.get(entry.key) === entry) byKey.delete(entry.key);
  if (byId.get(entry.id) === entry) byId.delete(entry.id);
  const sheet = getExistingSheet(entry.doc);
  if (closeSheet && sheet) {
    try { sheet.close(); } catch {}
  }
  const obj = entry.placeable;
  if (!obj) return;
  try {
    if (obj.controlled) obj.release({ broadcast: false });
  } catch {}
  try {
    layer?.quadtree?.remove?.(obj);
  } catch {}
  try {
    obj.parent?.removeChild?.(obj);
    if (!obj.destroyed) obj.destroy({ children: true });
  } catch {}
}

function syncOpenSheetPreview(sheet, patch) {
  if (!sheet?.rendered) return;
  try {
    if (sheet._preview && typeof sheet._previewChanges === "function") sheet._previewChanges(patch);
    else sheet._preview?.updateSource?.(patch);
    sheet.render(false);
  } catch {}
}

/**
 * Generic virtual placeable editor engine shared by AmbientLight, AmbientSound, and Tile layers.
 * Each concrete layer provides a small adapter object with only its Foundry document differences.
 */
class VirtualPlaceableLayerEditor {
  constructor(owner, adapter) {
    this.owner = owner;
    this.adapter = adapter;
    this.active = false;
    this.byKey = new Map();
    this.byId = new Map();
    this.macroGfx = null;
    this.lastKey = "";
    this.gen = 0;
    this.lastNeededKeys = null;
  }

  get controller() {
    return this.owner.controller;
  }

  get canvasLayer() {
    return canvas?.[this.adapter.canvasLayerKey] || null;
  }

  get editsRev() {
    return this.controller?.[this.adapter.editsRevProp] || 0;
  }

  get editsMap() {
    return this.controller?.[this.adapter.editsMapProp] || null;
  }

  mountMacroGfx() {
    const layer = this.canvasLayer;
    if (!layer || !this.adapter.macroColor) return;
    this.macroGfx = new PIXI.Graphics();
    this.macroGfx.name = this.adapter.macroGfxName;
    this.macroGfx.eventMode = "none";
    this.macroGfx.zIndex = -10;
    this.macroGfx.visible = false;
    layer.sortableChildren = true;
    layer.addChildAt(this.macroGfx, 0);
  }

  destroyMacroGfx() {
    if (!this.macroGfx) return;
    try { this.macroGfx.parent?.removeChild(this.macroGfx); } catch {}
    if (!this.macroGfx.destroyed) {
      try { this.macroGfx.destroy(); } catch {}
    }
    this.macroGfx = null;
  }

  activate() {
    if (!this.controller?.active || !game.user?.isGM) return;
    this.active = true;
    this.lastKey = "";
    this.sync(true);
  }

  deactivate() {
    this.active = false;
    this.lastKey = "";
    this.clear();
    if (this.macroGfx) {
      this.macroGfx.clear();
      this.macroGfx.visible = false;
    }
    this.adapter.onDeactivate?.(this);
  }

  clear({ keepProtected = false } = {}) {
    this.gen++;
    this.owner._purgeMountQueue(this.adapter.kind);
    const keptKeys = keepProtected ? new Set() : null;
    const curLid = canvas?.level?.id;
    const lvlEdits = curLid ? this.editsMap?.get?.(curLid) : null;
    for (const entry of Array.from(this.byKey.values())) {
      if (keepProtected && entry.levelId === curLid && lvlEdits?.get(entry.key) !== null) {
        const sheet = getExistingSheet(entry.doc);
        if (entry.placeable?.controlled || isSheetActiveOrRendering(sheet, entry.placeable)) {
          keptKeys.add(entry.key);
          continue;
        }
      }
      this.adapter.beforeDestroyEntry?.(this, entry);
      destroyPlaceableEntry(this.canvasLayer, entry, this.byKey, this.byId, { closeSheet: true });
    }
    if (!keepProtected) {
      this.lastNeededKeys = null;
      this.byKey.clear();
      this.byId.clear();
    } else {
      this.lastNeededKeys = keptKeys;
    }
  }

  _drawMacroMarkers(points, scale) {
    if (!this.macroGfx) return;
    const g = this.macroGfx;
    g.clear();
    g.visible = true;
    const total = points.length >> 1;
    if (total <= 0) return;
    const r = Math.max(this.adapter.macroMinR, Math.min(180, this.adapter.macroScaleFactor / Math.max(0.01, scale)));
    const step = total > MAX_MACRO_MARKERS ? Math.ceil(total / MAX_MACRO_MARKERS) : 1;
    g.lineStyle(Math.max(2, r * 0.2), 0x000000, 0.8);
    g.beginFill(this.adapter.macroColor, 0.85);
    for (let i = 0; i < total; i += step) g.drawCircle(points[i * 2], points[i * 2 + 1], r);
    g.endFill();
  }

  _syncProtectedInMacro(lid, layer, level, curRev) {
    if (!this.byKey.size) return;
    const lvlEdits = this.editsMap?.get?.(lid);
    for (const entry of Array.from(this.byKey.values())) {
      if (entry.levelId !== lid) {
        this.adapter.beforeDestroyEntry?.(this, entry);
        destroyPlaceableEntry(this.canvasLayer, entry, this.byKey, this.byId, { closeSheet: true });
        continue;
      }
      if (lvlEdits?.get(entry.key) === null) {
        this.adapter.beforeDestroyEntry?.(this, entry);
        destroyPlaceableEntry(this.canvasLayer, entry, this.byKey, this.byId, { closeSheet: true });
        continue;
      }
      if (entry.editsRev === curRev) continue;
      const item = this.adapter.resolveEntryItem(this.controller, lid, layer, level, entry);
      if (!item) {
        this.adapter.beforeDestroyEntry?.(this, entry);
        destroyPlaceableEntry(this.canvasLayer, entry, this.byKey, this.byId, { closeSheet: true });
        continue;
      }
      const nextSig = JSON.stringify(item);
      if (entry.sig === nextSig) {
        entry.editsRev = curRev;
        continue;
      }
      this._refreshExistingEntry(entry, item, nextSig, curRev, this.gen);
    }
  }

  _refreshExistingEntry(entry, item, nextSig, curRev, gen) {
    const sheet = getExistingSheet(entry.doc);
    if (sheet?.rendered) {
      this.adapter.updateLiveRenderedEntry(this, entry, item, nextSig, curRev, gen, sheet);
    } else {
      this.adapter.beforeDestroyEntry?.(this, entry);
      destroyPlaceableEntry(this.canvasLayer, entry, this.byKey, this.byId, {
        closeSheet: isSheetActiveOrRendering(sheet, entry.placeable)
      });
      if (this.lastNeededKeys?.has(this.adapter.getItemKey(item))) {
        this.mountNative(item, gen, curRev);
      }
    }
  }

  async mountNative(item, gen, editsRev = this.editsRev) {
    const layerObj = this.canvasLayer;
    const itemKey = this.adapter.getItemKey(item);
    if (!this.active || gen !== this.gen || !layerObj?.objects || !canvas.scene) return;
    if (this.byKey.has(itemKey)) return;

    if (this.adapter.preMountAsync) {
      const ok = await this.adapter.preMountAsync(this, item, gen, editsRev);
      if (!ok || !this.active || gen !== this.gen || !this.canvasLayer?.objects || !canvas.scene) return;
      if (this.byKey.has(itemKey)) return;
    }

    const id = makeVirtualId(this.adapter.idPrefix, item.levelId, itemKey);
    const DocCls = CONFIG[this.adapter.docName]?.documentClass;
    if (!DocCls) return;

    let doc;
    try {
      const data = { _id: id, ...this.adapter.toDocData(item) };
      doc = new DocCls(data, { parent: canvas.scene });
    } catch (err) {
      console.warn(`${MODULE_ID} | Failed to construct virtual ${this.adapter.docName}Document ${itemKey}:`, err);
      return;
    }

    doc[this.adapter.docTagProp] = item;
    attachVirtualCollectionProxy(doc, id, canvas.scene[this.adapter.sceneCollectionKey]);
    doc.update = async (data = {}) => (await this.commitUpdates([{ ...data, _id: id }]))[0] || doc;
    doc.delete = async () => (await this.commitDeletes([id]))[0] || doc;

    const placeable = layerObj.createObject(doc);
    this.adapter.patchPlaceable(this, placeable, item);

    const entry = {
      id,
      key: itemKey,
      levelId: item.levelId,
      editsRev,
      sig: JSON.stringify(item),
      placeable,
      doc,
      ...(this.adapter.extraEntryFields?.(item) || {})
    };
    this.byKey.set(itemKey, entry);
    this.byId.set(id, entry);

    layerObj.objects.addChild(placeable);
    placeable.renderFlags.clear();
    let drawFailed = false;
    try { await placeable.draw(); } catch { drawFailed = true; }

    if (drawFailed || !this.active || gen !== this.gen || this.byId.get(id) !== entry || placeable.destroyed) {
      this.adapter.onAbortedMount?.(this, entry, item, id);
      destroyPlaceableEntry(layerObj, entry, this.byKey, this.byId);
      return;
    }

    placeable.renderFlags.set({ refresh: true });
    placeable.applyRenderFlags();
    this.adapter.afterMount?.(this, entry);
    placeable._updateQuadtree?.();
  }

  sync(force = false, vp = null) {
    const layerObj = this.canvasLayer;
    if (!this.active || !this.controller?.active || !layerObj) return;
    if (force) this.lastKey = "";

    const curVp = vp || this.controller.getViewportWorldRect(0.2);
    const layer = this.owner._getViewedLayer();
    if (!this.adapter.hasLayerData(layer)) {
      this.clear();
      if (this.macroGfx) { this.macroGfx.clear(); this.macroGfx.visible = false; }
      return;
    }

    const { simGrid, simSectorPx, spec, level } = layer;
    const lid = level.id;
    const pad = this.adapter.padPx;
    const qStep = Math.max(this.adapter.qStepMin, Math.round(this.adapter.qStepScale / Math.max(0.01, curVp.scale)));
    const qx0 = Math.floor(curVp.x0 / qStep);
    const qy0 = Math.floor(curVp.y0 / qStep);
    const qx1 = Math.floor(curVp.x1 / qStep);
    const qy1 = Math.floor(curVp.y1 / qStep);
    const inZoom = getEffectiveScale(curVp.scale) >= this.adapter.minScale;
    const curRev = this.editsRev;
    const key = `${lid}:${qx0}_${qy0}_${qx1}_${qy1}:q${qStep}:${inZoom ? 1 : 0}:r${curRev}`;
    if (key === this.lastKey) return;
    this.lastKey = key;

    const sx0 = Math.max(0, Math.floor((curVp.x0 - pad) / simSectorPx));
    const sy0 = Math.max(0, Math.floor((curVp.y0 - pad) / simSectorPx));
    const sx1 = Math.min(simGrid - 1, Math.floor((curVp.x1 + pad) / simSectorPx));
    const sy1 = Math.min(simGrid - 1, Math.floor((curVp.y1 + pad) / simSectorPx));
    const lvlEdits = this.editsMap?.get?.(lid);

    // Macro fast-path when zoomed out
    if (!inZoom) {
      this.clear({ keepProtected: true });
      this._syncProtectedInMacro(lid, layer, level, curRev);
      if (this.macroGfx && this.adapter.collectMacroPoints) {
        const pts = this.adapter.collectMacroPoints(this.controller, lid, spec, level, curVp, pad, sx0, sy0, sx1, sy1, lvlEdits);
        this._drawMacroMarkers(pts, curVp.scale);
      }
      return;
    }

    const items = this.adapter.collectViewportItems(this.controller, lid, spec, level, curVp, pad, sx0, sy0, sx1, sy1, lvlEdits);
    if (items.length > this.adapter.maxInView && this.macroGfx) {
      this.clear({ keepProtected: true });
      this._syncProtectedInMacro(lid, layer, level, curRev);
      const pts = [];
      for (let i = 0; i < items.length; i++) pts.push(items[i].x, items[i].y);
      this._drawMacroMarkers(pts, curVp.scale);
      return;
    }

    if (this.macroGfx) { this.macroGfx.clear(); this.macroGfx.visible = false; }

    const needed = new Map();
    for (let i = 0; i < items.length; i++) {
      needed.set(this.adapter.getItemKey(items[i]), items[i]);
    }
    this.lastNeededKeys = new Set(needed.keys());

    for (const entry of Array.from(this.byKey.values())) {
      const wrongLevel = entry.levelId !== lid;
      const isExplicitDel = !wrongLevel && lvlEdits?.get(entry.key) === null;
      const resolved = (!wrongLevel && !needed.has(entry.key) && !isExplicitDel)
        ? this.adapter.resolveEntryItem(this.controller, lid, layer, level, entry)
        : null;
      const isDeleted = !wrongLevel && (isExplicitDel || (!needed.has(entry.key) && !resolved));
      const sheet = getExistingSheet(entry.doc);
      if (wrongLevel || isDeleted) {
        this.adapter.beforeDestroyEntry?.(this, entry);
        destroyPlaceableEntry(layerObj, entry, this.byKey, this.byId, { closeSheet: true });
      } else if (!needed.has(entry.key)) {
        if (!entry.placeable?.controlled && !isSheetActiveOrRendering(sheet, entry.placeable)) {
          this.adapter.beforeDestroyEntry?.(this, entry);
          destroyPlaceableEntry(layerObj, entry, this.byKey, this.byId);
        } else if (resolved) {
          needed.set(entry.key, resolved);
          this.lastNeededKeys.add(entry.key);
        }
      }
    }

    const gen = this.gen;
    const tMountStart = performance.now();
    let syncMounted = 0;
    for (const it of needed.values()) {
      const k = this.adapter.getItemKey(it);
      const existing = this.byKey.get(k);
      if (!existing) {
        if (syncMounted < LAYER_SYNC_MOUNTS_PER_PASS && (syncMounted === 0 || (performance.now() - tMountStart) < LAYER_MOUNT_BUDGET_MS)) {
          this.mountNative(it, gen, curRev);
          syncMounted++;
        } else {
          this.owner._enqueueMount(this.adapter.kind, k, it, gen, curRev);
        }
        continue;
      }
      if (existing.editsRev === curRev) continue;
      const nextSig = JSON.stringify(it);
      if (existing.sig === nextSig) {
        existing.editsRev = curRev;
        continue;
      }
      this._refreshExistingEntry(existing, it, nextSig, curRev, gen);
    }
  }

  async commitUpdates(updates) {
    const scene = canvas.scene;
    if (!scene || !updates.length) return [];
    const flagUpdate = {};
    const docs = [];
    const pendingEntries = [];
    const promoteEntries = [];

    for (const u of updates) {
      const id = u._id ?? u.id;
      const entry = this.byId.get(id);
      if (!entry) continue;
      const prevSource = foundry.utils.deepClone(entry.doc._source ?? entry.doc.toObject?.() ?? {});
      const prevMeta = this.adapter.capturePreUpdateMeta?.(entry) ?? null;
      const patch = foundry.utils.deepClone(u);
      delete patch._id;
      delete patch.id;
      const diff = entry.doc.updateSource(patch);
      if (this.adapter.shouldPromoteToNative?.(entry)) {
        const nativeObj = typeof entry.doc.toObject === "function"
          ? entry.doc.toObject()
          : foundry.utils.deepClone(entry.doc._source ?? {});
        delete nativeObj._id;
        flagUpdate[`flags.${MODULE_ID}.${this.adapter.editsFlagKey}.${entry.levelId}.${entry.key}`] = null;
        promoteEntries.push({ entry, prevSource, nativeObj });
        continue;
      }
      const nextState = this.adapter.serializeUpdatedDoc(entry);
      const replaceOp = foundry.data?.operators?.ForcedReplacement?.create;
      flagUpdate[`flags.${MODULE_ID}.${this.adapter.editsFlagKey}.${entry.levelId}.${entry.key}`] =
        typeof replaceOp === "function" ? replaceOp(nextState) : nextState;
      pendingEntries.push({ entry, prevSource, prevMeta, diff, nextState });
      docs.push(entry.doc);
    }

    if (!Object.keys(flagUpdate).length) return docs;

    let createdNative = [];
    if (promoteEntries.length) {
      try {
        createdNative = await scene.createEmbeddedDocuments(
          this.adapter.docName,
          promoteEntries.map((p) => p.nativeObj)
        );
      } catch (err) {
        for (const { entry, prevSource } of [...pendingEntries, ...promoteEntries]) {
          try { entry.doc.updateSource(prevSource); } catch {}
        }
        throw err;
      }
      if (Array.isArray(createdNative)) docs.push(...createdNative);
    }

    const releaseEcho = this.controller._markLocalEditEcho?.(this.adapter.editsFlagKey);
    try {
      await scene.update(flagUpdate);
    } catch (err) {
      for (const { entry, prevSource } of [...pendingEntries, ...promoteEntries]) {
        try { entry.doc.updateSource(prevSource); } catch {}
      }
      if (createdNative?.length) {
        try { await scene.deleteEmbeddedDocuments(this.adapter.docName, createdNative.map((d) => d.id)); } catch {}
      }
      throw err;
    } finally {
      releaseEcho?.();
    }

    const viewedLayer = this.owner._getViewedLayer?.();
    for (const { entry } of promoteEntries) {
      this.controller[this.adapter.setEditLocalMethod](entry.levelId, entry.key, null);
      this.adapter.beforeDestroyEntry?.(this, entry);
      destroyPlaceableEntry(this.canvasLayer, entry, this.byKey, this.byId, { closeSheet: true });
    }
    for (const { entry, prevMeta, diff, nextState } of pendingEntries) {
      this.controller[this.adapter.setEditLocalMethod](entry.levelId, entry.key, nextState);
      entry.editsRev = this.editsRev;
      if (viewedLayer && viewedLayer.level?.id === entry.levelId) {
        const resolved = this.adapter.resolveEntryItem(this.controller, entry.levelId, viewedLayer, viewedLayer.level, entry);
        if (resolved) entry.sig = JSON.stringify(resolved);
      }
      const sheet = getExistingSheet(entry.doc);
      if (sheet?.rendered && diff && !foundry.utils.isEmpty(diff)) {
        syncOpenSheetPreview(sheet, diff);
      }
      this.adapter.afterLocalUpdate?.(this, entry, prevMeta);
    }
    if (this.controller?.active && canvas.scene === scene) {
      this.controller[this.adapter.applyLocalMethod]();
    }
    return docs;
  }

  async commitDeletes(ids) {
    const scene = canvas.scene;
    if (!scene || !ids.length) return [];
    const flagUpdate = {};
    const deletedEntries = [];
    const docs = [];

    for (const id of ids) {
      const entry = this.byId.get(id);
      if (!entry) continue;
      flagUpdate[`flags.${MODULE_ID}.${this.adapter.editsFlagKey}.${entry.levelId}.${entry.key}`] = null;
      deletedEntries.push(entry);
      docs.push(entry.doc);
    }

    if (!Object.keys(flagUpdate).length) return docs;

    const releaseEcho = this.controller._markLocalEditEcho?.(this.adapter.editsFlagKey);
    try {
      await scene.update(flagUpdate);
    } finally {
      releaseEcho?.();
    }

    for (const entry of deletedEntries) {
      this.controller[this.adapter.setEditLocalMethod](entry.levelId, entry.key, null);
      this.adapter.beforeDestroyEntry?.(this, entry);
      destroyPlaceableEntry(this.canvasLayer, entry, this.byKey, this.byId, { closeSheet: true });
    }
    if (this.controller?.active && canvas.scene === scene) {
      this.controller[this.adapter.applyLocalMethod]();
    }
    return docs;
  }
}

// ============================================================================
// Concrete Thin Adapters (Light, Sound, Tile)
// ============================================================================

function collectSectorItems(controller, lid, spec, level, curVp, pad, sx0, sy0, sx1, sy1, lvlEdits, sectorProp, resolveMethod, keyProp) {
  const items = [];
  const seenKeys = new Set();
  for (let sy = sy0; sy <= sy1; sy++) {
    for (let sx = sx0; sx <= sx1; sx++) {
      const sk = `${sx}_${sy}`;
      const list = spec.sectors[sk]?.[sectorProp];
      if (!list?.length) continue;
      for (let i = 0; i < list.length; i++) {
        const item = controller[resolveMethod](lid, sk, i, list[i], level);
        if (!item) continue;
        seenKeys.add(item[keyProp]);
        if (item.x < curVp.x0 - pad || item.x > curVp.x1 + pad || item.y < curVp.y0 - pad || item.y > curVp.y1 + pad) continue;
        items.push(item);
      }
    }
  }
  if (lvlEdits?.size) {
    for (const [eKey, ov] of lvlEdits) {
      if (!ov || seenKeys.has(eKey)) continue;
      const parts = eKey.split(":");
      if (parts.length !== 3) continue;
      const [sk, , idxStr] = parts;
      const idx = Number(idxStr);
      const raw = spec.sectors[sk]?.[sectorProp]?.[idx] ?? null;
      const item = controller[resolveMethod](lid, sk, idx, raw, level);
      if (!item) continue;
      if (item.x < curVp.x0 - pad || item.x > curVp.x1 + pad || item.y < curVp.y0 - pad || item.y > curVp.y1 + pad) continue;
      items.push(item);
    }
  }
  return items;
}

function collectSectorMacroPoints(controller, lid, spec, level, curVp, pad, sx0, sy0, sx1, sy1, lvlEdits, sectorProp, resolveMethod, keyProp) {
  const pts = [];
  const minX = curVp.x0 - pad, maxX = curVp.x1 + pad, minY = curVp.y0 - pad, maxY = curVp.y1 + pad;
  if (!lvlEdits?.size) {
    for (let sy = sy0; sy <= sy1; sy++) {
      for (let sx = sx0; sx <= sx1; sx++) {
        const list = spec.sectors[`${sx}_${sy}`]?.[sectorProp];
        if (!list?.length) continue;
        for (let i = 0; i < list.length; i++) {
          const raw = list[i];
          if (!raw) continue;
          const rx = raw[0], ry = raw[1];
          if (rx < minX || rx > maxX || ry < minY || ry > maxY) continue;
          pts.push(rx, ry);
        }
      }
    }
    return pts;
  }
  const items = collectSectorItems(controller, lid, spec, level, curVp, pad, sx0, sy0, sx1, sy1, lvlEdits, sectorProp, resolveMethod, keyProp);
  for (let i = 0; i < items.length; i++) pts.push(items[i].x, items[i].y);
  return pts;
}

const LIGHT_ADAPTER = {
  kind: "light",
  docName: "AmbientLight",
  canvasLayerKey: "lighting",
  sceneCollectionKey: "lights",
  idPrefix: "ml",
  docTagProp: "_mmVirtualLight",
  editsFlagKey: "lightEdits",
  editsMapProp: "lightEdits",
  editsRevProp: "lightEditsRev",
  setEditLocalMethod: "setVirtualLightEditLocal",
  applyLocalMethod: "applyVirtualLightChangesLocal",
  minScale: LIGHT_STREAM_MIN_SCALE,
  maxInView: MAX_LIGHTS_IN_VIEW,
  padPx: 400,
  qStepMin: 300,
  qStepScale: 80,
  macroColor: 0xffcc44,
  macroMinR: 12,
  macroScaleFactor: 6,
  macroGfxName: "BoundlessVirtualLightsMacro",
  hasLayerData: (layer) => Boolean(layer?.spec?.sectors),
  getItemKey: (item) => item.lKey,
  extraEntryFields: (item) => ({ sk: item.sk, idx: item.idx }),
  toDocData: (item) => virtualLightToDocData(item, item.levelId),
  resolveEntryItem: (ctrl, lid, layer, level, entry) => {
    const raw = layer.spec.sectors?.[entry.sk]?.l?.[entry.idx] ?? null;
    const ov = ctrl.lightEdits?.get(lid)?.get(entry.key);
    if (ov === null || (!raw && ov === undefined)) return null;
    return ctrl.resolveVirtualLight(lid, entry.sk, entry.idx, raw, level);
  },
  collectViewportItems: (ctrl, lid, spec, level, curVp, pad, sx0, sy0, sx1, sy1, lvlEdits) =>
    collectSectorItems(ctrl, lid, spec, level, curVp, pad, sx0, sy0, sx1, sy1, lvlEdits, "l", "resolveVirtualLight", "lKey"),
  collectMacroPoints: (ctrl, lid, spec, level, curVp, pad, sx0, sy0, sx1, sy1, lvlEdits) =>
    collectSectorMacroPoints(ctrl, lid, spec, level, curVp, pad, sx0, sy0, sx1, sy1, lvlEdits, "l", "resolveVirtualLight", "lKey"),
  patchPlaceable: (_ed, placeable) => {
    const patch = (obj) => {
      Object.defineProperty(obj, "isFilteredOut", { value: false, configurable: true });
      obj.initializeLightSource = () => {};
      obj._refreshField = function () {
        if (!this.field) return;
        this.field.clear();
        drawShapeDataOutline(this.field, this.document?.shape, 0xEEEEEE, 0.4);
      };
      obj.clone = function () {
        const cloned = Object.getPrototypeOf(this).clone.call(this);
        if (cloned) patch(cloned);
        return cloned;
      };
    };
    patch(placeable);
  },
  updateLiveRenderedEntry: (_ed, entry, item, nextSig, curRev, _gen, sheet) => {
    const prevAngle = entry.doc.config?.angle ?? 360;
    const patch = virtualLightToDocData(item, item.levelId, { includeDefaults: true });
    // Allow explicitly resetting coloration back to null
    if (item.coloration == null) patch.config.coloration = null;
    entry.doc.updateSource(patch);
    entry.sig = nextSig;
    entry.editsRev = curRev;
    const shapeChanged = (prevAngle >= 360) !== ((item.angle ?? 360) >= 360);
    if (entry.placeable && !entry.placeable.destroyed) {
      Promise.resolve(shapeChanged ? entry.placeable.draw() : null).then(() => {
        if (!entry.placeable.destroyed) {
          entry.placeable.renderFlags.set({ refresh: true });
          entry.placeable.applyRenderFlags();
          entry.placeable._updateQuadtree?.();
        }
      }).catch(() => {});
    }
    syncOpenSheetPreview(sheet, patch);
  },
  capturePreUpdateMeta: (entry) => ({ prevAngle: entry.doc.config?.angle ?? 360 }),
  shouldPromoteToNative: (entry) => Boolean(entry.doc.config?.negative || entry.doc.vision || (entry.doc.config?.priority ?? 0) > 0),
  serializeUpdatedDoc: (entry) => {
    const s = serializeLightDoc(entry.doc, { defaultElev: entry.doc.elevation ?? 0 });
    const origGid = entry.doc._mmVirtualLight?.gid;
    if (origGid && !s.gid) s.gid = origGid;
    s.x = Math.round(s.x);
    s.y = Math.round(s.y);
    return s;
  },
  afterLocalUpdate: (_ed, entry, prevMeta) => {
    const nextAngle = entry.doc.config?.angle ?? 360;
    const shapeChanged = ((prevMeta?.prevAngle ?? 360) >= 360) !== (nextAngle >= 360);
    if (entry.placeable && !entry.placeable.destroyed) {
      Promise.resolve(shapeChanged ? entry.placeable.draw() : null).then(() => {
        if (!entry.placeable.destroyed) {
          entry.placeable.renderFlags.set({ refresh: true });
          entry.placeable.applyRenderFlags();
          entry.placeable._updateQuadtree?.();
        }
      }).catch(() => {});
    }
  }
};

const SOUND_ADAPTER = {
  kind: "sound",
  docName: "AmbientSound",
  canvasLayerKey: "sounds",
  sceneCollectionKey: "sounds",
  idPrefix: "ms",
  docTagProp: "_mmVirtualSound",
  editsFlagKey: "soundEdits",
  editsMapProp: "soundEdits",
  editsRevProp: "soundEditsRev",
  setEditLocalMethod: "setVirtualSoundEditLocal",
  applyLocalMethod: "applyVirtualSoundChangesLocal",
  minScale: SOUND_STREAM_MIN_SCALE,
  maxInView: MAX_SOUNDS_IN_VIEW,
  padPx: 400,
  qStepMin: 300,
  qStepScale: 80,
  macroColor: 0x66ccff,
  macroMinR: 14,
  macroScaleFactor: 7,
  macroGfxName: "BoundlessVirtualSoundsMacro",
  hasLayerData: (layer) => Boolean(layer?.spec?.sectors),
  getItemKey: (item) => item.sKey,
  extraEntryFields: (item) => ({ sk: item.sk, idx: item.idx }),
  toDocData: (item) => virtualSoundToDocData(item, item.levelId),
  resolveEntryItem: (ctrl, lid, layer, level, entry) => {
    const raw = layer.spec.sectors?.[entry.sk]?.s?.[entry.idx] ?? null;
    const ov = ctrl.soundEdits?.get(lid)?.get(entry.key);
    if (ov === null || (!raw && ov === undefined)) return null;
    return ctrl.resolveVirtualSound(lid, entry.sk, entry.idx, raw, level);
  },
  collectViewportItems: (ctrl, lid, spec, level, curVp, pad, sx0, sy0, sx1, sy1, lvlEdits) =>
    collectSectorItems(ctrl, lid, spec, level, curVp, pad, sx0, sy0, sx1, sy1, lvlEdits, "s", "resolveVirtualSound", "sKey"),
  collectMacroPoints: (ctrl, lid, spec, level, curVp, pad, sx0, sy0, sx1, sy1, lvlEdits) =>
    collectSectorMacroPoints(ctrl, lid, spec, level, curVp, pad, sx0, sy0, sx1, sy1, lvlEdits, "s", "resolveVirtualSound", "sKey"),
  patchPlaceable: (ed, placeable, item) => {
    const soundSourceKey = `${item.levelId}::${item.sk}_${item.idx}`;
    const audioStreamer = ed.controller.audioStreamer;
    const patch = (obj) => {
      Object.defineProperty(obj, "isFilteredOut", { value: false, configurable: true });
      obj.initializeSoundSource = () => {};
      obj._refreshField = function () {
        if (!this.field) return;
        this.field.clear();
        const liveSrc = !this.isPreview ? audioStreamer?.activeSources?.get(soundSourceKey) : null;
        if (liveSrc?.shape) drawShapeDataOutline(this.field, liveSrc.shape, 0x66ccff, 0.45);
        else drawShapeDataOutline(this.field, this.document?.shape, 0x66ccff, 0.4);
      };
      obj.clone = function () {
        const cloned = Object.getPrototypeOf(this).clone.call(this);
        if (cloned) patch(cloned);
        return cloned;
      };
    };
    patch(placeable);
  },
  updateLiveRenderedEntry: (_ed, entry, item, nextSig, curRev, _gen, sheet) => {
    const patch = virtualSoundToDocData(item, item.levelId, { includeDefaults: true });
    entry.doc.updateSource(patch);
    entry.sig = nextSig;
    entry.editsRev = curRev;
    if (entry.placeable && !entry.placeable.destroyed) {
      entry.placeable.renderFlags.set({ refresh: true });
      entry.placeable.applyRenderFlags();
      entry.placeable._updateQuadtree?.();
    }
    syncOpenSheetPreview(sheet, patch);
  },
  serializeUpdatedDoc: (entry) => {
    const s = serializeSoundDoc(entry.doc, { defaultElev: entry.doc.elevation ?? 0 });
    const origGid = entry.doc._mmVirtualSound?.gid;
    if (origGid && !s.gid) s.gid = origGid;
    s.x = Math.round(s.x);
    s.y = Math.round(s.y);
    return s;
  },
  afterLocalUpdate: (_ed, entry) => {
    if (entry.placeable && !entry.placeable.destroyed) {
      entry.placeable.renderFlags.set({ refresh: true });
      entry.placeable.applyRenderFlags();
      entry.placeable._updateQuadtree?.();
    }
  }
};

function cleanupLeakedTileMesh(placeable) {
  if (!placeable?.mesh) return;
  try {
    if (canvas?.primary?.tiles?.get?.(placeable.objectId)?.object === placeable) {
      canvas.primary.removeTile(placeable);
    }
  } catch {}
}

function setRawVirtualTileVisible(controller, fullId, visible) {
  const vt = controller?.activeVirtualTiles?.get(fullId);
  if (vt?.mesh && !vt.mesh.destroyed) vt.mesh.visible = visible;
}

const TILE_ADAPTER = {
  kind: "tile",
  docName: "Tile",
  canvasLayerKey: "tiles",
  sceneCollectionKey: "tiles",
  idPrefix: "mt",
  docTagProp: "_mmVirtualTile",
  editsFlagKey: "tileEdits",
  editsMapProp: "tileEdits",
  editsRevProp: "tileEditsRev",
  setEditLocalMethod: "setVirtualTileEditLocal",
  applyLocalMethod: "applyVirtualTileChangesLocal",
  minScale: TILE_STREAM_MIN_SCALE,
  maxInView: MAX_TILES_IN_VIEW,
  padPx: 300,
  qStepMin: 200,
  qStepScale: 60,
  macroColor: 0,
  hasLayerData: (layer) => Boolean(layer?.spec?.tiles?.length),
  getItemKey: (item) => item.tKey,
  extraEntryFields: (item) => ({ tid: item.tid, fullId: `${item.levelId}::${item.tid}` }),
  toDocData: (item) => virtualTileToDocData(item, item.levelId),
  onDeactivate: (ed) => {
    ed.controller?.setVirtualTilesVisible?.(true);
  },
  beforeDestroyEntry: (ed, entry) => {
    setRawVirtualTileVisible(ed.controller, entry.fullId, true);
  },
  afterMount: (ed, entry) => {
    setRawVirtualTileVisible(ed.controller, entry.fullId, false);
  },
  onAbortedMount: (ed, entry, item, id) => {
    if (ed.byKey.get(item.tKey) === entry) setRawVirtualTileVisible(ed.controller, entry.fullId, true);
    cleanupLeakedTileMesh(entry.placeable);
    const livePlaceable = ed.byId.get(id)?.placeable;
    if (livePlaceable && livePlaceable !== entry.placeable && !livePlaceable.destroyed) {
      livePlaceable.renderFlags?.set?.({ redraw: true });
    }
  },
  preMountAsync: async (ed, item, gen, editsRev) => {
    if (!item.src || typeof foundry.canvas?.loadTexture !== "function") return true;
    try { await foundry.canvas.loadTexture(item.src, { fallback: "icons/svg/hazard.svg" }); } catch {}
    if (!ed.active || gen !== ed.gen || ed.editsRev !== editsRev) return false;
    if (ed.owner._getViewedLayer()?.level?.id !== item.levelId) return false;
    if (ed.lastNeededKeys && !ed.lastNeededKeys.has(item.tKey)) return false;
    return true;
  },
  resolveEntryItem: (ctrl, lid, layer, level, entry) => {
    const raw = layer.spec?.tiles?.[entry.tid];
    if (!raw || ctrl.tileEdits?.get(lid)?.get(entry.key) === null) return null;
    return ctrl.resolveVirtualTile(lid, entry.tid, raw, level);
  },
  collectViewportItems: (ctrl, lid, spec, level, curVp, pad, sx0, sy0, sx1, sy1, lvlEdits) => {
    const specTiles = spec.tiles || [];
    const tids = new Set();
    if (lvlEdits?.size) {
      for (const [tKey, ov] of lvlEdits) {
        if (!ov || !tKey.startsWith("t:")) continue;
        const tid = Number(tKey.slice(2));
        if (Number.isInteger(tid) && specTiles[tid]) tids.add(tid);
      }
    }
    if (spec.sectors) {
      for (let sy = sy0; sy <= sy1; sy++) {
        for (let sx = sx0; sx <= sx1; sx++) {
          const list = spec.sectors[`${sx}_${sy}`]?.t;
          if (list) for (const tid of list) tids.add(tid);
        }
      }
    } else {
      for (let tid = 0; tid < specTiles.length; tid++) tids.add(tid);
    }
    const items = [];
    for (const tid of tids) {
      const item = ctrl.resolveVirtualTile(lid, tid, specTiles[tid], level);
      if (!item || !item.src) continue;
      const aabb = computeTileRotatedAABB(item);
      if (aabb.maxX < curVp.x0 - pad || aabb.minX > curVp.x1 + pad || aabb.maxY < curVp.y0 - pad || aabb.minY > curVp.y1 + pad) continue;
      items.push(item);
      if (items.length >= MAX_TILES_IN_VIEW) break;
    }
    return items;
  },
  patchPlaceable: (_ed, placeable) => {
    Object.defineProperty(placeable, "isFilteredOut", { value: false, configurable: true });
  },
  updateLiveRenderedEntry: (ed, entry, item, nextSig, curRev, gen, sheet) => {
    const prevSrc = entry.doc.texture?.src || "";
    const patch = virtualTileToDocData(item, item.levelId, { includeDefaults: true });
    entry.doc.updateSource(patch);
    entry.sig = nextSig;
    entry.editsRev = curRev;
    const srcChanged = (item.src || "") !== prevSrc;
    if (entry.placeable && !entry.placeable.destroyed) {
      const targetSrc = item.src;
      (async () => {
        if (srcChanged) {
          if (targetSrc && typeof foundry.canvas?.loadTexture === "function") {
            try { await foundry.canvas.loadTexture(targetSrc, { fallback: "icons/svg/hazard.svg" }); } catch {}
          }
          if (gen !== ed.gen || entry.placeable.destroyed || entry.doc.texture?.src !== targetSrc) return;
          await entry.placeable.draw();
        }
        if (entry.placeable.destroyed) {
          cleanupLeakedTileMesh(entry.placeable);
        } else if (gen === ed.gen) {
          entry.placeable.renderFlags.set({ refresh: true });
          entry.placeable.applyRenderFlags();
          entry.placeable._updateQuadtree?.();
          if (srcChanged && sheet?.rendered && sheet._preview?.object && !sheet._preview.object.destroyed && sheet._preview.texture?.src === entry.doc.texture?.src) {
            sheet._preview.object.renderFlags?.set?.({ redraw: true });
          }
        }
      })().catch(() => {
        if (entry.placeable?.destroyed) cleanupLeakedTileMesh(entry.placeable);
      });
    }
    syncOpenSheetPreview(sheet, patch);
  },
  capturePreUpdateMeta: (entry) => ({ prevSrc: entry.doc.texture?.src || "" }),
  serializeUpdatedDoc: (entry) => {
    const s = serializeTileDoc(entry.doc, { defaultElev: entry.doc.elevation ?? 0 });
    const origGid = entry.doc._mmVirtualTile?.gid;
    if (origGid && !s.gid) s.gid = origGid;
    s.x = Math.round(s.x);
    s.y = Math.round(s.y);
    return s;
  },
  afterLocalUpdate: (ed, entry, prevMeta) => {
    const srcChanged = (entry.doc.texture?.src || "") !== (prevMeta?.prevSrc || "");
    if (!entry.placeable || entry.placeable.destroyed) return;
    const gen = ed.gen;
    (async () => {
      if (srcChanged) {
        const targetSrc = entry.doc.texture?.src;
        if (targetSrc && typeof foundry.canvas?.loadTexture === "function") {
          try { await foundry.canvas.loadTexture(targetSrc, { fallback: "icons/svg/hazard.svg" }); } catch {}
        }
        if (gen !== ed.gen || entry.placeable.destroyed) return;
        await entry.placeable.draw();
      }
      if (entry.placeable.destroyed) {
        cleanupLeakedTileMesh(entry.placeable);
      } else {
        entry.placeable.renderFlags.set({ refresh: true });
        entry.placeable.applyRenderFlags();
        entry.placeable._updateQuadtree?.();
      }
    })().catch(() => {
      if (entry.placeable?.destroyed) cleanupLeakedTileMesh(entry.placeable);
    });
  }
};

// ============================================================================
// Facade preserving 100% of VirtualLayerEditors public surface
// ============================================================================

export class VirtualLayerEditors {
  controller = null;
  _patches = null;
  _mountQueue = [];
  _mountQueuedKeys = new Set();
  _mountRafId = null;

  constructor(controller) {
    this.controller = controller;
    this._light = new VirtualPlaceableLayerEditor(this, LIGHT_ADAPTER);
    this._sound = new VirtualPlaceableLayerEditor(this, SOUND_ADAPTER);
    this._tile = new VirtualPlaceableLayerEditor(this, TILE_ADAPTER);
    this._editorsByKind = { light: this._light, sound: this._sound, tile: this._tile };
  }

  get lightActive() { return this._light.active; }
  set lightActive(v) { this._light.active = Boolean(v); }
  get soundActive() { return this._sound.active; }
  set soundActive(v) { this._sound.active = Boolean(v); }
  get tileActive() { return this._tile.active; }
  set tileActive(v) { this._tile.active = Boolean(v); }

  get lightsByKey() { return this._light.byKey; }
  get lightsById() { return this._light.byId; }
  get lightMacroGfx() { return this._light.macroGfx; }
  get soundsByKey() { return this._sound.byKey; }
  get soundsById() { return this._sound.byId; }
  get soundMacroGfx() { return this._sound.macroGfx; }
  get tilesByKey() { return this._tile.byKey; }
  get tilesById() { return this._tile.byId; }

  get _lightGen() { return this._light.gen; }
  set _lightGen(v) { this._light.gen = v; }
  get _soundGen() { return this._sound.gen; }
  set _soundGen(v) { this._sound.gen = v; }
  get _tileGen() { return this._tile.gen; }
  set _tileGen(v) { this._tile.gen = v; }

  get _lastLightNeededKeys() { return this._light.lastNeededKeys; }
  set _lastLightNeededKeys(v) { this._light.lastNeededKeys = v; }
  get _lastSoundNeededKeys() { return this._sound.lastNeededKeys; }
  set _lastSoundNeededKeys(v) { this._sound.lastNeededKeys = v; }
  get _lastTileNeededKeys() { return this._tile.lastNeededKeys; }
  set _lastTileNeededKeys(v) { this._tile.lastNeededKeys = v; }

  _enqueueMount(kind, key, item, gen, editsRev) {
    const qk = `${kind}:${key}`;
    if (this._mountQueuedKeys.has(qk)) {
      for (let i = 0; i < this._mountQueue.length; i++) {
        if (this._mountQueue[i].qk === qk) {
          this._mountQueue[i].item = item;
          this._mountQueue[i].gen = gen;
          this._mountQueue[i].editsRev = editsRev;
          break;
        }
      }
      return;
    }
    this._mountQueuedKeys.add(qk);
    this._mountQueue.push({ kind, key, qk, item, gen, editsRev });
    if (this._mountRafId === null) {
      const sched = typeof requestAnimationFrame === "function" ? requestAnimationFrame : (fn => setTimeout(fn, 16));
      this._mountRafId = sched(() => this._pumpMountQueue());
    }
  }

  _purgeMountQueue(kind = null) {
    if (!kind) {
      this._mountQueue = [];
      this._mountQueuedKeys.clear();
      if (this._mountRafId !== null) {
        if (typeof cancelAnimationFrame === "function") {
          try { cancelAnimationFrame(this._mountRafId); } catch {}
        } else {
          clearTimeout(this._mountRafId);
        }
        this._mountRafId = null;
      }
      return;
    }
    if (!this._mountQueue.length) return;
    const kept = [];
    for (let i = 0; i < this._mountQueue.length; i++) {
      const job = this._mountQueue[i];
      if (job.kind === kind) this._mountQueuedKeys.delete(job.qk);
      else kept.push(job);
    }
    this._mountQueue = kept;
  }

  _pumpMountQueue() {
    this._mountRafId = null;
    if (!this.controller?.active || !this._mountQueue.length) return;
    const t0 = performance.now();
    let mounted = 0;
    while (this._mountQueue.length > 0 && mounted < 6 && (mounted === 0 || (performance.now() - t0) < LAYER_MOUNT_BUDGET_MS)) {
      const job = this._mountQueue.shift();
      this._mountQueuedKeys.delete(job.qk);
      const ed = this._editorsByKind[job.kind];
      if (!ed || !ed.active || job.gen !== ed.gen || ed.byKey.has(job.key)) continue;
      if (ed.lastNeededKeys && !ed.lastNeededKeys.has(job.key)) continue;
      if (job.editsRev !== ed.editsRev) continue;
      const mountMethod = job.kind === "light" ? "_mountNativeLight" : (job.kind === "sound" ? "_mountNativeSound" : "_mountNativeTile");
      this[mountMethod](job.item, job.gen, job.editsRev);
      mounted++;
    }
    if (this._mountQueue.length > 0 && this._mountRafId === null) {
      const sched = typeof requestAnimationFrame === "function" ? requestAnimationFrame : (fn => setTimeout(fn, 16));
      this._mountRafId = sched(() => this._pumpMountQueue());
    }
  }

  _mountNativeLight(item, gen, editsRev) { return this._light.mountNative(item, gen, editsRev); }
  _mountNativeSound(item, gen, editsRev) { return this._sound.mountNative(item, gen, editsRev); }
  _mountNativeTile(item, gen, editsRev) { return this._tile.mountNative(item, gen, editsRev); }

  mount() {
    this.unmount();
    if (!game.user?.isGM || !canvas?.scene) return;

    this._light.mountMacroGfx();
    this._sound.mountMacroGfx();
    this._installPatches();

    if (canvas.lighting?.active) this.activateLighting();
    if (canvas.sounds?.active) this.activateSounds();
    if (canvas.tiles?.active) this.activateTiles();
  }

  _installPatches() {
    if (this._patches || !canvas?.scene) return;
    const scene = canvas.scene;
    const state = { active: true };
    const layerPatches = [];
    const sceneUnregisters = [];

    const wrapTargetByKind = {
      light: "foundry.canvas.layers.LightingLayer.prototype.get",
      sound: "foundry.canvas.layers.SoundsLayer.prototype.get",
      tile: "foundry.canvas.layers.TilesLayer.prototype.get"
    };

    for (const ed of [this._light, this._sound, this._tile]) {
      const layerObj = ed.canvasLayer;
      const targetPath = wrapTargetByKind[ed.adapter.kind];
      if (layerObj && targetPath) {
        const handle = registerWrapper(
          targetPath,
          function (wrapped, id) {
            if (state.active && this === layerObj) {
              const virt = ed.byId.get(id)?.placeable;
              if (virt) return virt;
            }
            return wrapped(id);
          },
          { key: `boundless:layerEditorGet:${ed.adapter.kind}`, type: "MIXED" }
        );
        if (handle) layerPatches.push(handle);
      }
      sceneUnregisters.push(registerSceneEmbeddedHandler(scene, ed.adapter.docName, {
        onUpdate: async (updates) => {
          if (!state.active || !ed.byId.size) return null;
          const remaining = [];
          const virtUpdates = [];
          for (const u of updates) {
            const id = u?._id ?? u?.id;
            if (id && ed.byId.has(id)) virtUpdates.push(u);
            else remaining.push(u);
          }
          if (!virtUpdates.length) return null;
          const handled = await ed.commitUpdates(virtUpdates);
          return { handled, remaining };
        },
        onDelete: async (ids) => {
          if (!state.active || !ed.byId.size) return null;
          const remaining = [];
          const virtIds = [];
          for (const id of ids) {
            if (ed.byId.has(id)) virtIds.push(id);
            else remaining.push(id);
          }
          if (!virtIds.length) return null;
          const handled = await ed.commitDeletes(virtIds);
          return { handled, remaining };
        }
      }));
    }

    this._patches = { state, layerPatches, sceneUnregisters };
  }

  _removePatches() {
    if (!this._patches) return;
    const { state, layerPatches, sceneUnregisters } = this._patches;
    state.active = false;
    try {
      for (const unreg of sceneUnregisters) unreg?.();
      for (const h of layerPatches) h?.unregister?.();
    } catch {}
    this._patches = null;
  }

  _getViewedLayer() {
    const lid = canvas.level?.id;
    return lid ? this.controller?.levelLayers?.get(lid) || null : null;
  }

  activateLighting() { this._light.activate(); }
  deactivateLighting() { this._light.deactivate(); }
  syncLighting(force = false, vp = null) { this._light.sync(force, vp); }
  _clearLights(opts) { return this._light.clear(opts); }

  activateSounds() { this._sound.activate(); }
  deactivateSounds() { this._sound.deactivate(); }
  syncSounds(force = false, vp = null) { this._sound.sync(force, vp); }
  _clearSounds(opts) { return this._sound.clear(opts); }

  activateTiles() { this._tile.activate(); }
  deactivateTiles() { this._tile.deactivate(); }
  syncTiles(force = false, vp = null) { this._tile.sync(force, vp); }
  _clearTiles(opts) { return this._tile.clear(opts); }

  syncViewport(force = false, vp = null) {
    if (this._light.active) this._light.sync(force, vp);
    if (this._sound.active) this._sound.sync(force, vp);
    if (this._tile.active) this._tile.sync(force, vp);
  }

  unmount() {
    this._purgeMountQueue();
    this.deactivateLighting();
    this.deactivateSounds();
    this.deactivateTiles();
    this._removePatches();
    this._light.destroyMacroGfx();
    this._sound.destroyMacroGfx();
  }
}

export function registerLayerEditorControls(controller) {
  Hooks.on("activateLightingLayer", () => {
    if (!controller.active || controller._mounting) return;
    if (!controller.layerEditors._patches) controller.layerEditors.mount();
    controller.layerEditors.activateLighting();
  });
  Hooks.on("deactivateLightingLayer", () => controller.layerEditors.deactivateLighting());

  Hooks.on("activateSoundsLayer", () => {
    if (!controller.active || controller._mounting) return;
    if (!controller.layerEditors._patches) controller.layerEditors.mount();
    controller.layerEditors.activateSounds();
  });
  Hooks.on("deactivateSoundsLayer", () => controller.layerEditors.deactivateSounds());

  Hooks.on("activateTilesLayer", () => {
    if (!controller.active || controller._mounting) return;
    if (!controller.layerEditors._patches) controller.layerEditors.mount();
    controller.layerEditors.activateTiles();
  });
  Hooks.on("deactivateTilesLayer", () => controller.layerEditors.deactivateTiles());
}
