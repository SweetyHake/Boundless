import { MODULE_ID } from "./utils.mjs";
import { PERF_CONFIG, perfStats, wrapPathMethod } from "./perf-patcher.mjs";
import { isTokenHiddenByShowstopper } from "./module-compat.mjs";
import { flushAllDeferredTokenVisibilitySync } from "./perf-cpu.mjs";

/**
 * Boundless Standard Scene Auto-Optimizer (Foundry VTT v14+).
 * Runs automatically on standard (non-Boundless) scenes with zero setup:
 *  1. Viewport frustum culling for dense tiles, lights, sounds, notes, doors, walls, and offscreen light meshes.
 *  2. Smart idle VRAM disposal of stale large textures (>= 1024x1024) from previous scenes.
 *  3. Quiet idle pre-warming of sibling level backgrounds on multi-level v14 scenes.
 */

const CULL_TILES = 1 << 0;
const CULL_DRAWINGS = 1 << 1;
const CULL_TOKENS = 1 << 2;
const CULL_LIGHTS = 1 << 3;
const CULL_SOUNDS = 1 << 4;
const CULL_NOTES = 1 << 5;
const CULL_DOORS = 1 << 6;
const CULL_WALLS = 1 << 7;
const CULL_LIGHT_MESHES = 1 << 8;
const CULL_ALL = (1 << 9) - 1;

let _autoInstalled = false;
let _controllerRef = null;
let _cullTimer = null;
let _cullRaf = null;
let _pendingCullMask = 0;
let _lightCullRaf = null;
let _vramTimer = null;
let _prewarmTimer = null;
let _prewarmGen = 0;
let _tilePrewarmTimer = null;
let _tilePrewarmFollowupTimer = null;
let _pinnedTexKeepAliveTimer = null;
let _tilePrewarmGen = 0;
const _pinnedSceneBaseTextures = new Set();
let _shaderPrewarmTimer = null;
let _shaderPrewarmGen = 0;
let _dsnWarmupTimer = null;
let _dsnWarmupGen = 0;
const _dsnWarmedKeys = new Set();
let _hasStandardCulling = false;
let _lastCullCam = null;
let _panCullTrailingTimer = null;
let _origTextureCacheTtl = null;
let _appliedTextureCacheTtl = null;

function isStandardSceneActive() {
  if (!globalThis.canvas?.ready || !globalThis.canvas?.scene) return false;
  if (_controllerRef?.active || _controllerRef?._mounting) return false;
  const lvlCfg = globalThis.canvas.level?.flags?.[MODULE_ID];
  if (lvlCfg?.enabled === true) return false;
  if (globalThis.canvas.scene.flags?.[MODULE_ID]?.enabled && lvlCfg?.enabled !== false) return false;
  return true;
}

// ---------------------------------------------------------------------------
// 1. Viewport Frustum Culling for Standard Scenes
// ---------------------------------------------------------------------------

export function computeExpandedViewport(stage, screen, marginFactor = 0.45, minPadPx = 420) {
  if (!stage?.worldTransform || !screen) return null;
  const wt = stage.worldTransform;
  const a = wt.a ?? 1;
  const b = wt.b ?? 0;
  const c = wt.c ?? 0;
  const d = wt.d ?? 1;
  const tx = wt.tx ?? 0;
  const ty = wt.ty ?? 0;
  const det = a * d - b * c;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-10) return null;

  const invDet = 1 / det;
  const sx0 = screen.x ?? 0;
  const sy0 = screen.y ?? 0;
  const sx1 = sx0 + (screen.width ?? 0);
  const sy1 = sy0 + (screen.height ?? 0);

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  const corners = [
    [sx0, sy0],
    [sx1, sy0],
    [sx0, sy1],
    [sx1, sy1]
  ];
  for (let i = 0; i < 4; i++) {
    const dx = corners[i][0] - tx;
    const dy = corners[i][1] - ty;
    const wx = (d * dx - c * dy) * invDet;
    const wy = (-b * dx + a * dy) * invDet;
    if (wx < minX) minX = wx;
    if (wx > maxX) maxX = wx;
    if (wy < minY) minY = wy;
    if (wy > maxY) maxY = wy;
  }
  if (!Number.isFinite(minX) || !Number.isFinite(maxX) || !Number.isFinite(minY) || !Number.isFinite(maxY)) return null;

  const padX = Math.max(minPadPx, (maxX - minX) * marginFactor);
  const padY = Math.max(minPadPx, (maxY - minY) * marginFactor);
  return {
    minX: minX - padX,
    maxX: maxX + padX,
    minY: minY - padY,
    maxY: maxY + padY
  };
}

export function rectsIntersect(ax0, ay0, ax1, ay1, vp) {
  return ax1 >= vp.minX && ax0 <= vp.maxX && ay1 >= vp.minY && ay0 <= vp.maxY;
}

const applyStdCull = (obj, inView) => {
  if (!obj || obj.destroyed) return false;
  if (!inView) {
    if (obj.renderable) {
      obj.renderable = false;
      obj._blStdCulled = true;
    }
    return true;
  }
  if (obj._blStdCulled) {
    obj.renderable = true;
    obj._blStdCulled = false;
  }
  return false;
};

const restoreStdCull = (obj) => {
  if (obj && !obj.destroyed && obj._blStdCulled) {
    obj.renderable = true;
    obj._blStdCulled = false;
  }
};

// Foundry v14's Token#_refreshVisibility sets `this.mesh.visible = this.visible && this.renderable`.
// While a token is frustum-culled offscreen (`renderable = false`), any visibility refresh clears
// `mesh.visible` to `false`; restore it when un-culling unless Foundry or Showstopper hides the token.
const syncUnculledTokenMeshVisibility = (tok, wasTokCulled) => {
  if (!wasTokCulled || !tok || tok.destroyed) return;
  const mesh = tok.mesh;
  if (mesh && !mesh.destroyed && mesh.visible === false && tok.visible !== false && !isTokenHiddenByShowstopper(tok)) {
    mesh.visible = true;
  }
};

const restoreTokenStdCull = (tok) => {
  if (!tok || tok.destroyed) return;
  const wasTokCulled = Boolean(tok._blStdCulled || tok.mesh?._blStdCulled);
  restoreStdCull(tok.mesh);
  restoreStdCull(tok);
  syncUnculledTokenMeshVisibility(tok, wasTokCulled);
};

const applyTokenStdCull = (tok, inView) => {
  if (!tok || tok.destroyed) return false;
  const mesh = tok.mesh;
  const wasTokCulled = Boolean(tok._blStdCulled || mesh?._blStdCulled);
  const culledMesh = applyStdCull(mesh, inView);
  applyStdCull(tok, inView);
  if (inView) syncUnculledTokenMeshVisibility(tok, wasTokCulled);
  return culledMesh;
};

export function restoreAllStandardCulling() {
  const c = globalThis.canvas;
  if (!c) return;
  if (!_hasStandardCulling) return;
  _hasStandardCulling = false;
  for (const tile of c.tiles?.placeables ?? []) {
    restoreStdCull(tile.mesh);
    restoreStdCull(tile);
  }
  for (const child of c.primary?.children ?? []) {
    if (child?._blStdCulled && typeof child.name === "string" && child.name.startsWith("empyrea-parallax-")) {
      restoreStdCull(child);
    }
  }
  for (const d of c.drawings?.placeables ?? []) restoreStdCull(d.shape);
  for (const tok of c.tokens?.placeables ?? []) {
    restoreTokenStdCull(tok);
  }
  for (const al of c.lighting?.placeables ?? []) restoreStdCull(al.controls ?? al.controlIcon);
  for (const as of c.sounds?.placeables ?? []) restoreStdCull(as.controls ?? as.controlIcon);
  restoreStdCull(c.notes?.objects);
  for (const note of c.notes?.placeables ?? []) {
    restoreStdCull(note.controlIcon ?? note.controls);
    restoreStdCull(note);
  }
  for (const door of c.controls?.doors?.children ?? []) restoreStdCull(door);
  for (const wall of c.walls?.placeables ?? []) restoreStdCull(wall);
  for (const ls of c.effects?.lightSources ?? []) {
    if (ls) ls._blStdCulled = false;
    restoreStdCull(ls.layers?.background?.mesh);
    restoreStdCull(ls.layers?.illumination?.mesh);
    restoreStdCull(ls.layers?.coloration?.mesh);
  }
  for (const ds of c.effects?.darknessSources ?? []) {
    if (ds) ds._blStdCulled = false;
    restoreStdCull(ds.layers?.darkness?.mesh);
  }
  restoreStandardDepthMaskAutoRender();
}

let _activeDoorAnims = 0;
let _doorAnimPatched = false;
let _stdSelectionCompatPatched = false;

function hasLivingMapTileAnimation(doc) {
  if (!doc || !globalThis.game?.modules?.get?.("burn-living-map")?.active) return false;
  const f = doc.flags?.["burn-living-map"];
  if (!f || typeof f !== "object") return false;
  for (const k of Object.keys(f)) {
    const v = f[k];
    if (v === true || (typeof v === "number" && v > 0) || (typeof v === "string" && v.length > 0 && v !== "none" && v !== "0")) {
      return true;
    }
    if (Array.isArray(v) && v.length > 0) {
      return true;
    }
    if (v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length > 0) {
      return true;
    }
  }
  return false;
}

function isEmpyreaRoofTile(doc) {
  if (!doc) return false;
  if (hasTileOcclusion(doc)) return true;
  const f = doc.flags?.["empyrea-api"];
  return Boolean(f && (f.roofFogReveal === true || f.roof === true));
}

const VIDEO_FILE_EXT_RE = /\.(?:webm|mp4|m4v|ogg|ogv)(?:$|[?#])/i;

function isVideoAssetPath(src) {
  if (typeof src !== "string" || !src) return false;
  const hasExt = globalThis.foundry?.helpers?.media?.VideoHelper?.hasVideoExtension;
  if (typeof hasExt === "function") {
    try { return Boolean(hasExt(src)); } catch {}
  }
  return VIDEO_FILE_EXT_RE.test(src);
}

function hasAnimatedDepthTileOnScene() {
  const c = globalThis.canvas;
  if (!c) return false;
  const blmActive = Boolean(globalThis.game?.modules?.get?.("burn-living-map")?.active);
  if (blmActive && Number(c.scene?.flags?.["burn-living-map"]?.clouds) > 0) {
    return true;
  }
  const tiles = c.tiles?.placeables;
  if (!Array.isArray(tiles) || !tiles.length) return false;
  for (let i = 0; i < tiles.length; i++) {
    const t = tiles[i];
    const doc = t?.document;
    if (!doc || doc.hidden) continue;
    const isDepth = Boolean(doc.restrictions?.light || doc.restrictions?.weather || hasTileOcclusion(doc));
    if (!isDepth) continue;
    const src = t.mesh?.texture?.baseTexture?.resource?.source;
    if (t.mesh?.isVideo || src?.tagName === "VIDEO" || isVideoAssetPath(doc.texture?.src)) return true;
    if (blmActive && hasLivingMapTileAnimation(doc)) return true;
  }
  return false;
}

export function syncStandardDepthMaskOnDemand() {
  const dm = globalThis.canvas?.masks?.depth;
  if (!dm || dm.destroyed) return false;
  if (
    !PERF_CONFIG.perfEnabled ||
    !PERF_CONFIG.perfAutoCulling ||
    !isStandardSceneActive() ||
    _activeDoorAnims > 0 ||
    hasAnimatedDepthTileOnScene()
  ) {
    restoreStandardDepthMaskAutoRender();
    return false;
  }
  if (dm._blStdOrigAutoRender === undefined) {
    dm._blStdOrigAutoRender = Boolean(dm.autoRender);
  }
  if (dm.autoRender !== false) {
    dm.autoRender = false;
    dm.renderDirty = true;
  }
  return true;
}

function hasTileOcclusion(doc) {
  const occ = doc?.occlusion;
  if (!occ) return false;
  if (occ.modes && typeof occ.modes.size === "number") return occ.modes.size > 0;
  if (Array.isArray(occ.modes)) return occ.modes.length > 0;
  return Boolean(occ.mode);
}

export function patchDoorMeshDepthMaskAutoRender() {
  if (_doorAnimPatched) return true;
  if (typeof globalThis.foundry?.canvas?.containers?.DoorMesh?.prototype?.animate !== "function") {
    return false;
  }
  const handle = wrapPathMethod(
    "foundry.canvas.containers.DoorMesh.prototype.animate",
    async function (wrapped, ...args) {
      const dm = globalThis.canvas?.masks?.depth;
      const shouldSuspend = Boolean(
        PERF_CONFIG.perfEnabled &&
        PERF_CONFIG.perfAutoCulling &&
        isStandardSceneActive() &&
        dm &&
        !dm.destroyed
      );
      if (shouldSuspend) {
        _activeDoorAnims++;
        if (dm._blStdOrigAutoRender !== undefined) {
          dm.autoRender = true;
          dm.renderDirty = true;
        }
      }
      try {
        return await wrapped(...args);
      } finally {
        if (shouldSuspend && dm === globalThis.canvas?.masks?.depth) {
          _activeDoorAnims = Math.max(0, _activeDoorAnims - 1);
          if (_activeDoorAnims === 0) {
            syncStandardDepthMaskOnDemand();
            markStandardDepthMaskDirty();
          }
        }
      }
    },
    { type: "WRAPPER", key: "auto:doorMeshDepthAutoRender", perfMode: "FAST" }
  );
  if (typeof globalThis.foundry?.canvas?.animation?.CanvasAnimation?.animate === "function") {
    wrapPathMethod(
      "foundry.canvas.animation.CanvasAnimation.animate",
      async function (wrapped, attributes, options) {
        let animatesDepthTile = false;
        if (
          PERF_CONFIG.perfEnabled &&
          PERF_CONFIG.perfAutoCulling &&
          isStandardSceneActive() &&
          Array.isArray(attributes)
        ) {
          for (let i = 0; i < attributes.length; i++) {
            const p = attributes[i]?.parent;
            if (!p) continue;
            const doc = p.object?.document ?? p.document;
            if (doc?.documentName === "Tile" && (hasTileOcclusion(doc) || doc.restrictions?.light || doc.restrictions?.weather)) {
              animatesDepthTile = true;
              break;
            }
          }
        }
        const dm = animatesDepthTile ? globalThis.canvas?.masks?.depth : null;
        const shouldSuspend = Boolean(dm && !dm.destroyed);
        if (shouldSuspend) {
          _activeDoorAnims++;
          if (dm._blStdOrigAutoRender !== undefined) {
            dm.autoRender = true;
            dm.renderDirty = true;
          }
        }
        try {
          return await wrapped(attributes, options);
        } finally {
          if (shouldSuspend && dm === globalThis.canvas?.masks?.depth) {
            _activeDoorAnims = Math.max(0, _activeDoorAnims - 1);
            if (_activeDoorAnims === 0) {
              syncStandardDepthMaskOnDemand();
              markStandardDepthMaskDirty();
            }
          }
        }
      },
      { type: "WRAPPER", key: "auto:tileCanvasAnimDepthAutoRender", perfMode: "FAST" }
    );
  }
  if (typeof globalThis.foundry?.canvas?.containers?.DoorMesh?.prototype?.refresh === "function") {
    wrapPathMethod(
      "foundry.canvas.containers.DoorMesh.prototype.refresh",
      function () {
        // Modules like Showstopper door-peek update DoorMesh via `mesh.refresh()` without `DoorMesh#animate`
        markStandardDepthMaskDirty();
      },
      { type: "LISTENER", key: "auto:doorMeshRefreshDepthDirty", perfMode: "FAST" }
    );
  }
  const depthMaskPath = typeof globalThis.foundry?.canvas?.layers?.CanvasDepthMask?.prototype?._update === "function"
    ? "foundry.canvas.layers.CanvasDepthMask.prototype._update"
    : (typeof globalThis.foundry?.canvas?.layers?.masks?.CanvasDepthMask?.prototype?._update === "function"
      ? "foundry.canvas.layers.masks.CanvasDepthMask.prototype._update"
      : null);
  if (depthMaskPath) {
    wrapPathMethod(
      depthMaskPath,
      function (wrapped, ...args) {
        const wasElevationDirty = Boolean(this?._elevationDirty);
        const res = wrapped(...args);
        if (wasElevationDirty && this?._blStdOrigAutoRender !== undefined) {
          this.renderDirty = true;
        }
        return res;
      },
      { type: "WRAPPER", key: "auto:depthMaskElevationDirtySync", perfMode: "FAST" }
    );
  }
  if (handle) {
    _doorAnimPatched = true;
    return true;
  }
  return false;
}

function withStandardCulledPlaceablesRestored(layer, fn) {
  if (!PERF_CONFIG.perfEnabled) {
    return fn();
  }
  const isTokenLayer = layer === globalThis.canvas?.tokens || layer?.documentName === "Token";
  if (!PERF_CONFIG.perfAutoCulling || !_hasStandardCulling || !isStandardSceneActive()) {
    if (isTokenLayer && PERF_CONFIG.perfCpuPerception) flushAllDeferredTokenVisibilitySync();
    return fn();
  }
  const list = layer?.placeables;
  if (!Array.isArray(list) || !list.length) {
    if (isTokenLayer && PERF_CONFIG.perfCpuPerception) flushAllDeferredTokenVisibilitySync();
    return fn();
  }
  const restored = [];
  for (let i = 0; i < list.length; i++) {
    const p = list[i];
    if (!p || p.destroyed || !p._blStdCulled) continue;
    p.renderable = true;
    restored.push(p);
  }
  if (isTokenLayer && PERF_CONFIG.perfCpuPerception) flushAllDeferredTokenVisibilitySync();
  if (!restored.length) return fn();
  try {
    return fn();
  } finally {
    for (let i = 0; i < restored.length; i++) {
      const p = restored[i];
      if (!p || p.destroyed) continue;
      if (p.controlled || p.hover || p.isPreview || (p.targeted?.size > 0)) {
        const isToken = p.layer === globalThis.canvas?.tokens || p.document?.documentName === "Token";
        if (isToken) restoreTokenStdCull(p);
        else {
          if (p.mesh) restoreStdCull(p.mesh);
          restoreStdCull(p);
        }
      } else if (p._blStdCulled) {
        p.renderable = false;
      }
    }
  }
}

export function patchStandardCullingSelectionCompat() {
  if (_stdSelectionCompatPatched) return true;
  const targets = [
    ["foundry.canvas.layers.PlaceablesLayer.prototype.controlAll", "auto:stdCullControlAll", 0],
    ["foundry.canvas.layers.PlaceablesLayer.prototype.selectObjects", "auto:stdCullSelectObjects", 0],
    ["foundry.canvas.layers.PlaceablesLayer.prototype._onSelectAllKey", "auto:stdCullSelectAllKey", 50],
    ["foundry.canvas.layers.TokenLayer.prototype.targetObjects", "auto:stdCullTargetObjects", 0]
  ];
  let any = false;
  for (const [path, key, priority] of targets) {
    const h = wrapPathMethod(path, function (wrapped, ...args) {
      return withStandardCulledPlaceablesRestored(this, () => wrapped(...args));
    }, { type: "WRAPPER", key, priority, perfMode: "FAST" });
    if (h) any = true;
  }
  if (any) _stdSelectionCompatPatched = true;
  return any;
}

export function restoreStandardDepthMaskAutoRender() {
  const dm = globalThis.canvas?.masks?.depth;
  if (!dm || dm.destroyed || dm._blStdOrigAutoRender === undefined) return false;
  dm.autoRender = dm._blStdOrigAutoRender;
  dm.renderDirty = true;
  delete dm._blStdOrigAutoRender;
  return true;
}

export function markStandardDepthMaskDirty() {
  const dm = globalThis.canvas?.masks?.depth;
  if (!dm || dm.destroyed || dm._blStdOrigAutoRender === undefined) return false;
  if (!isStandardSceneActive()) return false;
  dm.renderDirty = true;
  perfStats.depthMaskMarkedDirty++;
  return true;
}

export function updateStandardSceneCulling(layerMask = CULL_ALL) {
  if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfAutoCulling) {
    restoreAllStandardCulling();
    return;
  }
  if (!isStandardSceneActive()) return;
  _hasStandardCulling = true;

  const mask = (typeof layerMask === "number" && layerMask > 0) ? layerMask : CULL_ALL;
  const c = globalThis.canvas;
  if (mask === CULL_ALL) {
    const pivot = c.stage?.pivot;
    const scale = Number(c.stage?.scale?.x) || 1;
    if (pivot && Number.isFinite(pivot.x) && Number.isFinite(pivot.y)) {
      _lastCullCam = { x: pivot.x, y: pivot.y, scale };
    }
  }
  const vp = computeExpandedViewport(c.stage, c.app?.renderer?.screen, 0.45, 420);
  if (!vp) return;

  let culledTiles = perfStats.autoCulledTiles;
  let culledAuxSprites = perfStats.autoCulledAuxSprites;
  let culledDrawings = perfStats.autoCulledDrawings;
  let culledTokenMeshes = perfStats.autoCulledTokenMeshes;
  let culledLights = perfStats.autoCulledLights;
  let culledSounds = perfStats.autoCulledSounds;
  let culledDoors = perfStats.autoCulledDoors;
  let culledLightMeshes = perfStats.autoCulledLightMeshes;

  let tileDepthDirty = false;
  if (mask & CULL_TILES) {
    culledTiles = 0;
    culledAuxSprites = 0;
    // Tiles: only engage when scene has >= 12 tiles
    const tiles = c.tiles?.placeables ?? [];
    let tileInViewById = null;
    const isDepthTile = (tile) => Boolean(
      tile?.document?.restrictions?.light ||
      tile?.document?.restrictions?.weather ||
      hasTileOcclusion(tile?.document)
    );
    // empyrea-api roofFogReveal reads `!tile.mesh.renderable` as roof occlusion; keep occluded roof meshes
    // unculled while empyrea-api is active so off-screen roofs are never carved out of FoW/vision.
    const empyreaApiActive = Boolean(globalThis.game?.modules?.get?.("empyrea-api")?.active);
    if (tiles.length >= 12) {
      tileInViewById = new Map();
      for (let i = 0; i < tiles.length; i++) {
        const t = tiles[i];
        const mesh = t.mesh;
        if (!mesh || mesh.destroyed) continue;
        const wasMeshCulled = Boolean(mesh._blStdCulled);
        if (
          t.controlled ||
          t.hover ||
          t.isPreview ||
          (empyreaApiActive && isEmpyreaRoofTile(t.document)) ||
          hasLivingMapTileAnimation(t.document)
        ) {
          restoreStdCull(mesh);
          restoreStdCull(t);
          if (wasMeshCulled && isDepthTile(t)) tileDepthDirty = true;
          if (t.id) tileInViewById.set(t.id, true);
          continue;
        }
        const cb = mesh.canvasBounds;
        let inView;
        if (cb && Number.isFinite(cb.x) && Number.isFinite(cb.y) && cb.width > 0 && cb.height > 0) {
          inView = rectsIntersect(cb.x, cb.y, cb.x + cb.width, cb.y + cb.height, vp);
        } else {
          const doc = t.document;
          const rawW = Number(doc.width) || 0;
          const rawH = Number(doc.height) || 0;
          const absW = Math.abs(rawW);
          const absH = Math.abs(rawH);
          const scaleX = Math.max(1, Math.abs(Number(doc.texture?.scaleX) || 1));
          const scaleY = Math.max(1, Math.abs(Number(doc.texture?.scaleY) || 1));
          const x0 = rawW >= 0 ? (doc.x ?? 0) : (doc.x ?? 0) + rawW;
          const y0 = rawH >= 0 ? (doc.y ?? 0) : (doc.y ?? 0) + rawH;
          const cx = x0 + absW * 0.5;
          const cy = y0 + absH * 0.5;
          const halfW = absW * scaleX * 0.5;
          const halfH = absH * scaleY * 0.5;
          const diagPad = doc.rotation ? Math.max(halfW, halfH) : 0;
          inView = rectsIntersect(cx - halfW - diagPad, cy - halfH - diagPad, cx + halfW + diagPad, cy + halfH + diagPad, vp);
        }
        if (t.id) tileInViewById.set(t.id, inView);
        if (applyStdCull(mesh, inView)) culledTiles++;
        else if (wasMeshCulled && inView && isDepthTile(t)) tileDepthDirty = true;
        applyStdCull(t, inView);
      }
    } else {
      for (let i = 0; i < tiles.length; i++) {
        const wasMeshCulled = Boolean(tiles[i]?.mesh?._blStdCulled);
        restoreStdCull(tiles[i].mesh);
        restoreStdCull(tiles[i]);
        if (wasMeshCulled && isDepthTile(tiles[i])) tileDepthDirty = true;
      }
    }

    // Sync culling for Empyrea parallax auxiliary shadow/under sprites attached directly to PrimaryCanvasGroup
    const primaryChildren = c.primary?.children;
    if (primaryChildren?.length) {
      for (let i = 0; i < primaryChildren.length; i++) {
        const ch = primaryChildren[i];
        const name = ch?.name;
        if (typeof name !== "string" || !name.startsWith("empyrea-parallax-")) continue;
        if (!tileInViewById) {
          restoreStdCull(ch);
          continue;
        }
        const sep = name.indexOf(":");
        if (sep === -1) continue;
        const tid = name.slice(sep + 1);
        const inView = tileInViewById.get(tid);
        if (inView === undefined) continue;
        if (applyStdCull(ch, inView)) culledAuxSprites++;
      }
    }
  }

  // Drawings in PrimaryCanvasGroup: engage when scene has >= 4 drawings
  if (mask & CULL_DRAWINGS) {
    culledDrawings = 0;
    const drawings = c.drawings?.placeables ?? [];
    if (drawings.length >= 4) {
      for (let i = 0; i < drawings.length; i++) {
        const d = drawings[i];
        const shape = d?.shape;
        if (!shape || shape.destroyed) continue;
        if (d.controlled || d.hover || d.isPreview) {
          restoreStdCull(shape);
          continue;
        }
        const b = shape.canvasBounds ?? d.bounds;
        let inView;
        if (b && Number.isFinite(b.x) && Number.isFinite(b.y) && b.width > 0 && b.height > 0) {
          inView = rectsIntersect(b.x, b.y, b.x + b.width, b.y + b.height, vp);
        } else {
          const doc = d.document;
          const dx = Number(doc?.x ?? d.x ?? 0);
          const dy = Number(doc?.y ?? d.y ?? 0);
          const dw = Math.abs(Number(doc?.shape?.width ?? d.w ?? 100) || 100);
          const dh = Math.abs(Number(doc?.shape?.height ?? d.h ?? 100) || 100);
          const diagPad = doc?.rotation ? Math.max(dw, dh) * 0.5 : 0;
          inView = rectsIntersect(dx - diagPad, dy - diagPad, dx + dw + diagPad, dy + dh + diagPad, vp);
        }
        if (applyStdCull(shape, inView)) culledDrawings++;
      }
    } else {
      for (let i = 0; i < drawings.length; i++) restoreStdCull(drawings[i]?.shape);
    }
  }

  // Off-screen Token primary meshes & Token containers (highlightObjects never needs off-screen tokens)
  if (mask & CULL_TOKENS) {
    culledTokenMeshes = 0;
    const tokens = c.tokens?.placeables ?? [];
    let shouldCullTokens = tokens.length >= 4;
    if (!shouldCullTokens) {
      for (let i = 0; i < tokens.length; i++) {
        if (tokens[i]?.mesh?.filters?.length) { shouldCullTokens = true; break; }
      }
    }
    if (shouldCullTokens) {
      for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i];
        const mesh = tok?.mesh;
        if (!mesh || mesh.destroyed) continue;
        if (
          tok.controlled ||
          tok.hover ||
          tok.isPreview ||
          tok.movementAnimationPromise ||
          (tok.animationContexts?.size > 0) ||
          (tok.targeted?.size > 0)
        ) {
          restoreTokenStdCull(tok);
          continue;
        }
        const w = Number(tok.w ?? tok.bounds?.width ?? 100) || 100;
        const h = Number(tok.h ?? tok.bounds?.height ?? 100) || 100;
        const x0 = Number(tok.bounds?.x ?? tok.x ?? tok.document?.x ?? 0);
        const y0 = Number(tok.bounds?.y ?? tok.y ?? tok.document?.y ?? 0);
        // Scale-aware pad for oversized boss art (scaleX/Y > 2.7x), Dynamic Token Ring pop-outs & shader padding
        const sx = Math.abs(Number(tok.document?.texture?.scaleX) || 1);
        const sy = Math.abs(Number(tok.document?.texture?.scaleY) || 1);
        const ringScale = Math.abs(Number(tok.document?.ring?.subject?.scale ?? tok.ring?.subject?.scale) || 1);
        const maxScale = Math.max(1, sx, sy, ringScale);
        const pad = Math.max(w, h) * Math.max(0.85, (maxScale - 1) * 0.6 + 0.5);
        const inView = rectsIntersect(x0 - pad, y0 - pad, x0 + w + pad, y0 + h + pad, vp);
        if (applyTokenStdCull(tok, inView)) culledTokenMeshes++;
      }
    } else {
      for (let i = 0; i < tokens.length; i++) {
        restoreTokenStdCull(tokens[i]);
      }
    }
  }

  // Light control icons (only iterate when lighting layer is active or highlighted)
  if (mask & CULL_LIGHTS) {
    culledLights = 0;
    const lights = c.lighting?.placeables ?? [];
    const lightsVisible = Boolean(c.lighting?.active || c.lighting?.highlightObjects) && c.lighting?.objects?.visible !== false && c.lighting?.visible !== false;
    if (lightsVisible && lights.length >= 20) {
      for (let i = 0; i < lights.length; i++) {
        const al = lights[i];
        const icon = al.controls ?? al.controlIcon;
        if (!icon || icon.destroyed) continue;
        if (al.controlled || al.hover || al.isPreview) {
          restoreStdCull(icon);
          continue;
        }
        const x = al.document?.x ?? 0;
        const y = al.document?.y ?? 0;
        const r = al.radius || 0;
        const inView = (x + r >= vp.minX) && (x - r <= vp.maxX) && (y + r >= vp.minY) && (y - r <= vp.maxY);
        if (applyStdCull(icon, inView)) culledLights++;
      }
    } else if (lightsVisible) {
      for (let i = 0; i < lights.length; i++) restoreStdCull(lights[i].controls ?? lights[i].controlIcon);
    }
  }

  // Sound control icons (only iterate when sounds layer is active or highlighted)
  if (mask & CULL_SOUNDS) {
    culledSounds = 0;
    const sounds = c.sounds?.placeables ?? [];
    const soundsVisible = Boolean(c.sounds?.active || c.sounds?.highlightObjects) && c.sounds?.objects?.visible !== false && c.sounds?.visible !== false;
    if (soundsVisible && sounds.length >= 20) {
      for (let i = 0; i < sounds.length; i++) {
        const as = sounds[i];
        const icon = as.controls ?? as.controlIcon;
        if (!icon || icon.destroyed) continue;
        if (as.controlled || as.hover || as.isPreview) {
          restoreStdCull(icon);
          continue;
        }
        const x = as.document?.x ?? 0;
        const y = as.document?.y ?? 0;
        const r = as.radius || 0;
        const inView = (x + r >= vp.minX) && (x - r <= vp.maxX) && (y + r >= vp.minY) && (y - r <= vp.maxY);
        if (applyStdCull(icon, inView)) culledSounds++;
      }
    } else if (soundsVisible) {
      for (let i = 0; i < sounds.length; i++) restoreStdCull(sounds[i].controls ?? sounds[i].controlIcon);
    }
  }

  // Note containers & control icons (cull whole Note + skip hidden NotesLayer objects subtree)
  if (mask & CULL_NOTES) {
    const notes = c.notes?.placeables ?? [];
    const notesToggleOn = Boolean(globalThis.game?.settings?.get?.("core", "notesDisplayToggle"));
    const notesVisible = Boolean(c.notes?.active || c.notes?.highlightObjects || notesToggleOn) && c.notes?.visible !== false && c.notes?.objects?.visible !== false;
    if (!notesVisible && notes.length >= 8) {
      applyStdCull(c.notes?.objects, false);
    } else {
      restoreStdCull(c.notes?.objects);
      if (notesVisible && notes.length >= 8) {
        for (let i = 0; i < notes.length; i++) {
          const n = notes[i];
          const icon = n.controlIcon ?? n.controls;
          if (n.controlled || n.hover || n.isPreview) {
            restoreStdCull(icon);
            restoreStdCull(n);
            continue;
          }
          const x = n.document?.x ?? 0;
          const y = n.document?.y ?? 0;
          const inView = x >= vp.minX && x <= vp.maxX && y >= vp.minY && y <= vp.maxY;
          if (icon && !icon.destroyed) applyStdCull(icon, inView);
          applyStdCull(n, inView);
        }
      } else if (notesVisible) {
        for (let i = 0; i < notes.length; i++) {
          restoreStdCull(notes[i].controlIcon ?? notes[i].controls);
          restoreStdCull(notes[i]);
        }
      }
    }
  }

  // DoorControl icons
  if (mask & CULL_DOORS) {
    culledDoors = 0;
    const doors = c.controls?.doors?.children ?? [];
    if (doors.length >= 12) {
      for (let i = 0; i < doors.length; i++) {
        const d = doors[i];
        if (!d || d.destroyed) continue;
        const wasCulled = Boolean(d._blStdCulled);
        const inView = d.x >= vp.minX && d.x <= vp.maxX && d.y >= vp.minY && d.y <= vp.maxY;
        if (applyStdCull(d, inView)) culledDoors++;
        else if (wasCulled) {
          try { d.visible = d.isVisible; } catch {}
        }
      }
    } else {
      for (let i = 0; i < doors.length; i++) {
        const d = doors[i];
        const wasCulled = Boolean(d?._blStdCulled);
        restoreStdCull(d);
        if (wasCulled && d && !d.destroyed) {
          try { d.visible = d.isVisible; } catch {}
        }
      }
    }
  }

  // WallsLayer frustum culling (only when WallsLayer is actually active/highlighted; skips 2000+ walls on token pan)
  if (mask & CULL_WALLS) {
    const walls = c.walls?.placeables ?? [];
    const wallsVisible = Boolean(c.walls?.active || c.walls?.highlightObjects) && c.walls?.objects?.visible !== false && c.walls?.visible !== false;
    if (wallsVisible && walls.length >= 60) {
      // Margin must exceed shouldRunPanStandardCulling's 140px pan threshold at all zooms to prevent wall edge pop-in.
      const wallVp = computeExpandedViewport(c.stage, c.app?.renderer?.screen, 0.15, 220) ?? vp;
      for (let i = 0; i < walls.length; i++) {
        const w = walls[i];
        if (!w || w.destroyed) continue;
        if (w.controlled || w.hover || w.isPreview) {
          restoreStdCull(w);
          continue;
        }
        const coords = w.document?.c;
        if (!coords || coords.length < 4) continue;
        const minX = coords[0] < coords[2] ? coords[0] : coords[2];
        const maxX = coords[0] > coords[2] ? coords[0] : coords[2];
        const minY = coords[1] < coords[3] ? coords[1] : coords[3];
        const maxY = coords[1] > coords[3] ? coords[1] : coords[3];
        applyStdCull(w, rectsIntersect(minX, minY, maxX, maxY, wallVp));
      }
    } else if (wallsVisible) {
      for (let i = 0; i < walls.length; i++) restoreStdCull(walls[i]);
    }
  }

  if (mask & CULL_LIGHT_MESHES) {
    culledLightMeshes = updateStandardLightMeshCulling();
  }
  if (mask & (CULL_TILES | CULL_WALLS)) {
    syncStandardDepthMaskOnDemand();
  }
  if (tileDepthDirty) markStandardDepthMaskDirty();

  perfStats.autoCulledTiles = culledTiles;
  perfStats.autoCulledAuxSprites = culledAuxSprites;
  perfStats.autoCulledDrawings = culledDrawings;
  perfStats.autoCulledTokenMeshes = culledTokenMeshes;
  perfStats.autoCulledLights = culledLights;
  perfStats.autoCulledLightMeshes = culledLightMeshes;
  perfStats.autoCulledDoors = culledDoors;
  perfStats.autoCulledSounds = culledSounds;
}

export function updateStandardLightMeshCulling(vp = null) {
  if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfAutoCulling) return 0;
  if (!isStandardSceneActive()) return 0;
  const c = globalThis.canvas;
  // Radius `r` of every light/darkness source is added to its AABB, so a tighter 0.25/280px margin
  // safely prevents pop-in while culling far more off-screen animated lights at medium zoom levels.
  const bounds = vp ?? computeExpandedViewport(c.stage, c.app?.renderer?.screen, 0.25, 280);
  if (!bounds) return 0;
  _hasStandardCulling = true;

  let culledLightMeshes = 0;
  const lightSources = c.effects?.lightSources;
  const globalLs = c.environment?.globalLightSource;
  if (lightSources) {
    const cullLs = lightSources.size >= 4;
    for (const ls of lightSources) {
      if (!ls || ls === globalLs || ls.isPreview) continue;
      const bg = ls.layers?.background?.mesh;
      const il = ls.layers?.illumination?.mesh;
      const co = ls.layers?.coloration?.mesh;
      const animating = Boolean(ls.object?.movementAnimationPromise || ls.object?.animationContexts?.size > 0);
      if (!cullLs || animating) {
        ls._blStdCulled = false;
        restoreStdCull(bg);
        restoreStdCull(il);
        restoreStdCull(co);
        continue;
      }
      const r = ls.radius ?? ls.data?.radius;
      if (!Number.isFinite(r) || r <= 0) {
        ls._blStdCulled = false;
        restoreStdCull(bg);
        restoreStdCull(il);
        restoreStdCull(co);
        continue;
      }
      const lx = ls.x ?? ls.data?.x;
      const ly = ls.y ?? ls.data?.y;
      if (!Number.isFinite(lx) || !Number.isFinite(ly)) continue;
      const inView = (lx + r >= bounds.minX) && (lx - r <= bounds.maxX) && (ly + r >= bounds.minY) && (ly - r <= bounds.maxY);
      ls._blStdCulled = !inView;
      applyStdCull(bg, inView);
      applyStdCull(il, inView);
      applyStdCull(co, inView);
      if (!inView) culledLightMeshes++;
    }
  }
  const darkSources = c.effects?.darknessSources;
  if (darkSources) {
    const cullDs = darkSources.size >= 4;
    for (const ds of darkSources) {
      if (!ds || ds.isPreview) continue;
      const dk = ds.layers?.darkness?.mesh;
      if (!dk || dk.destroyed) continue;
      const animating = Boolean(ds.object?.movementAnimationPromise || ds.object?.animationContexts?.size > 0);
      if (!cullDs || animating) {
        ds._blStdCulled = false;
        restoreStdCull(dk);
        continue;
      }
      const r = ds._visualShape?.config?.radius ?? ((ds.radius ?? ds.data?.radius ?? 0) + (ds._padding ?? 0));
      if (!Number.isFinite(r) || r <= 0) {
        ds._blStdCulled = false;
        restoreStdCull(dk);
        continue;
      }
      const lx = ds.x ?? ds.data?.x;
      const ly = ds.y ?? ds.data?.y;
      if (!Number.isFinite(lx) || !Number.isFinite(ly)) continue;
      const inView = (lx + r >= bounds.minX) && (lx - r <= bounds.maxX) && (ly + r >= bounds.minY) && (ly - r <= bounds.maxY);
      ds._blStdCulled = !inView;
      if (applyStdCull(dk, inView)) culledLightMeshes++;
    }
  }
  perfStats.autoCulledLightMeshes = culledLightMeshes;
  return culledLightMeshes;
}

const LIGHT_ANIM_MIN_INTERVAL_MS = 15.5; // ~60 Hz light shader animation cap on 144/240 Hz monitors
let _lightAnimPatched = false;
let _culledTransformPatched = false;

export function shouldStepLightAnimation(source, dt, now = performance.now(), minIntervalMs = LIGHT_ANIM_MIN_INTERVAL_MS) {
  if (!source || source.isPreview || !PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfAutoCulling) {
    return { run: true, dt };
  }
  const numDt = Number(dt) || 0;
  // Explicit dt <= 0 uniform resync (e.g. after ls.refresh() during animated doors): pass straight through without consuming accumulated dt.
  if (numDt <= 0) {
    if (source.updateId !== undefined) source._blLightAnimLastUid = source.updateId;
    return { run: true, dt: 0 };
  }
  // If the source was just re-initialized/refreshed (updateId changed), immediately run animate so shader uniforms (e.g. torch ratio) never stay reset.
  const uid = source.updateId;
  const uidChanged = uid !== undefined && source._blLightAnimLastUid !== undefined && source._blLightAnimLastUid !== uid;
  if (uid !== undefined) source._blLightAnimLastUid = uid;
  // PIXI Ticker passes `deltaTime` in 60-FPS frame units (~1.0 at 60Hz, ~0.42 at 144Hz),
  // whereas legacy callers/tests may pass milliseconds directly (>= 4ms). Convert PIXI frame units to ms
  // so 60Hz monitors (even with 15.0–15.4ms rAF jitter, dt >= 0.88) never drop every other frame.
  const dtMs = (numDt > 0 && numDt < 4) ? (numDt * (1000 / 60)) : numDt;
  const isSixtyHzOrSlower = (numDt > 0 && numDt < 4) ? (numDt >= 0.88) : (dtMs >= minIntervalMs);
  if (isSixtyHzOrSlower || uidChanged) {
    const acc = (source._blLightAnimAccDt || 0) + numDt;
    source._blLightAnimAccDt = 0;
    source._blLightAnimLastAt = now;
    return { run: true, dt: acc };
  }
  const lastAt = source._blLightAnimLastAt;
  const acc = (source._blLightAnimAccDt || 0) + numDt;
  if (lastAt === undefined || (now - lastAt) >= minIntervalMs) {
    source._blLightAnimAccDt = 0;
    source._blLightAnimLastAt = now;
    return { run: true, dt: acc };
  }
  source._blLightAnimAccDt = acc;
  return { run: false, dt: 0 };
}

export function patchLightSourceAnimate() {
  if (_lightAnimPatched) return true;
  if (typeof globalThis.foundry?.canvas?.sources?.RenderedEffectSource?.prototype?.animate !== "function") {
    return false;
  }
  const handle = wrapPathMethod(
    "foundry.canvas.sources.RenderedEffectSource.prototype.animate",
    function (wrapped, dt) {
      if (PERF_CONFIG.perfEnabled && PERF_CONFIG.perfAutoCulling && this._blStdCulled && !this.isPreview) {
        perfStats.autoCulledLightAnims++;
        return;
      }
      const step = shouldStepLightAnimation(this, dt, performance.now());
      if (!step.run) {
        perfStats.autoThrottledLightAnims++;
        return;
      }
      return wrapped(step.dt);
    },
    { type: "MIXED", key: "auto:cullLightAnimate", perfMode: "FAST" }
  );
  if (handle) {
    _lightAnimPatched = true;
    return true;
  }
  return false;
}

export function _resetLightAnimatePatchForTests() {
  _lightAnimPatched = false;
}

export function patchCulledUpdateTransform() {
  if (_culledTransformPatched) return true;
  const targets = [
    ["foundry.canvas.placeables.Token.prototype.updateTransform", "auto:skipCulledTokenTransform"],
    ["foundry.canvas.placeables.Tile.prototype.updateTransform", "auto:skipCulledTileTransform"],
    ["foundry.canvas.placeables.Note.prototype.updateTransform", "auto:skipCulledNoteTransform"],
    ["foundry.canvas.placeables.Wall.prototype.updateTransform", "auto:skipCulledWallTransform"],
    ["foundry.canvas.containers.DoorControl.prototype.updateTransform", "auto:skipCulledDoorTransform"]
  ];
  let installed = 0;
  for (const [path, key] of targets) {
    const h = wrapPathMethod(
      path,
      function (wrapped) {
        if (this._blStdCulled && PERF_CONFIG.perfEnabled && PERF_CONFIG.perfAutoCulling) {
          perfStats.autoCulledTransformsSkipped++;
          return;
        }
        return wrapped();
      },
      { type: "MIXED", key, perfMode: "FAST" }
    );
    if (h) installed++;
  }
  const psmHandle = wrapPathMethod(
    "foundry.canvas.primary.PrimarySpriteMesh.prototype.updateTransform",
    function (wrapped) {
      if (
        this._blStdCulled &&
        (!this.children || this.children.length === 0) &&
        !this._hoverFadeState?.fading &&
        !this._hoverFadeState?.hovered &&
        PERF_CONFIG.perfEnabled &&
        PERF_CONFIG.perfAutoCulling
      ) {
        perfStats.autoCulledTransformsSkipped++;
        return;
      }
      return wrapped();
    },
    { type: "MIXED", key: "auto:skipCulledPrimarySpriteTransform", perfMode: "FAST" }
  );
  if (psmHandle) installed++;
  if (installed > 0) {
    _culledTransformPatched = true;
    return true;
  }
  return false;
}

export function _resetCulledTransformPatchForTests() {
  _culledTransformPatched = false;
}

export function shouldRunPanStandardCulling(stage, lastCam, minMovePx = 140, minScaleDelta = 0.06) {
  if (!lastCam) return true;
  const px = Number(stage?.pivot?.x);
  const py = Number(stage?.pivot?.y);
  const sc = Number(stage?.scale?.x) || 1;
  if (!Number.isFinite(px) || !Number.isFinite(py)) return true;
  const dx = px - lastCam.x;
  const dy = py - lastCam.y;
  if ((dx * dx + dy * dy) >= minMovePx * minMovePx) return true;
  const prevSc = lastCam.scale > 0 ? lastCam.scale : 1;
  return Math.abs(sc - prevSc) / prevSc >= minScaleDelta;
}

function scheduleStandardCullingOnPan() {
  if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfAutoCulling) return;
  const stage = globalThis.canvas?.stage;
  if (shouldRunPanStandardCulling(stage, _lastCullCam)) {
    if (_panCullTrailingTimer) { clearTimeout(_panCullTrailingTimer); _panCullTrailingTimer = null; }
    scheduleStandardCulling(true);
    return;
  }
  if (_panCullTrailingTimer) clearTimeout(_panCullTrailingTimer);
  _panCullTrailingTimer = setTimeout(() => {
    _panCullTrailingTimer = null;
    if (isStandardSceneActive()) scheduleStandardCulling(false);
  }, 140);
}

function scheduleStandardCulling(immediateFrame = false, layerMask = CULL_ALL) {
  if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfAutoCulling) return;
  _pendingCullMask |= (typeof layerMask === "number" && layerMask > 0) ? layerMask : CULL_ALL;
  if (immediateFrame && typeof globalThis.requestAnimationFrame === "function") {
    if (_cullTimer) { clearTimeout(_cullTimer); _cullTimer = null; }
    if (_cullRaf !== null) return;
    _cullRaf = globalThis.requestAnimationFrame(() => {
      _cullRaf = null;
      const runMask = _pendingCullMask || CULL_ALL;
      _pendingCullMask = 0;
      updateStandardSceneCulling(runMask);
    });
    return;
  }
  if (_cullTimer || _cullRaf !== null) return;
  _cullTimer = setTimeout(() => {
    _cullTimer = null;
    const runMask = _pendingCullMask || CULL_ALL;
    _pendingCullMask = 0;
    updateStandardSceneCulling(runMask);
  }, 16);
}

function scheduleLightMeshCulling() {
  if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfAutoCulling) return;
  if (_cullRaf !== null) return;
  if (typeof globalThis.requestAnimationFrame === "function") {
    if (_lightCullRaf !== null) return;
    _lightCullRaf = globalThis.requestAnimationFrame(() => {
      _lightCullRaf = null;
      updateStandardLightMeshCulling();
    });
    return;
  }
  updateStandardLightMeshCulling();
}

// ---------------------------------------------------------------------------
// 2. Smart Cross-Scene Idle VRAM Cleanup
// ---------------------------------------------------------------------------

export function normalizeAssetKey(url) {
  if (typeof url !== "string" || !url) return "";
  let clean = url.split("?")[0].split("#")[0];
  const origin = globalThis.location?.origin;
  if (origin && clean.startsWith(origin)) {
    clean = clean.slice(origin.length);
  }
  let routePrefix = "";
  try {
    const rawRoute = globalThis.foundry?.utils?.getRoute?.("") ?? globalThis.ROUTE_PREFIX ?? "";
    if (typeof rawRoute === "string") routePrefix = rawRoute.replace(/^\/+|\/+$/g, "");
  } catch {}
  clean = clean.replace(/^\/+/, "");
  if (routePrefix && (clean === routePrefix || clean.startsWith(`${routePrefix}/`))) {
    clean = clean.slice(routePrefix.length).replace(/^\/+/, "");
  }
  try {
    return decodeURIComponent(clean);
  } catch {
    return clean;
  }
}

export function collectSceneActiveAssetUrls(scene) {
  const used = new Set();
  const add = (src) => {
    const norm = normalizeAssetKey(src);
    if (norm) used.add(norm);
  };
  if (!scene) return used;

  const srcBg = scene._source ? scene._source.background?.src : scene.background?.src;
  const srcFg = scene._source ? (scene._source.foreground?.src ?? scene._source.foreground) : (scene.foreground?.src ?? scene.foreground);
  add(srcBg);
  add(srcFg);
  add(scene._source?.fog?.overlay ?? scene.fog?.overlay);

  if (scene.levels) {
    for (const lvl of scene.levels) {
      add(lvl.background?.src);
      add(lvl.foreground?.src ?? lvl.foreground);
      add(lvl.fog?.overlay);
      add(lvl.fog?.src);
    }
  }
  for (const w of scene.walls ?? []) add(w.animation?.texture);
  for (const t of scene.tiles ?? []) add(t.texture?.src);
  for (const tok of scene.tokens ?? []) {
    add(tok.texture?.src);
    add(tok.ring?.subject?.texture);
    add(tok.turnMarker?.src);
  }
  for (const d of scene.drawings ?? []) add(d.texture);
  const templates = scene._source ? scene._source.templates : scene.templates;
  for (const tpl of templates ?? []) add(tpl?.texture);
  for (const reg of scene.regions ?? []) add(reg.texture?.src ?? reg.texture);
  for (const n of scene.notes ?? []) add(n.texture?.src);
  add(globalThis.CONFIG?.Combat?.settings?.turnMarker?.src);
  return used;
}

export function disposeStaleSceneVramTextures() {
  if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfVramCleanup) return { disposed: 0, bytes: 0 };
  if (!isStandardSceneActive()) return { disposed: 0, bytes: 0 };
  const renderer = globalThis.canvas?.app?.renderer;
  const scene = globalThis.canvas?.scene;
  const managed = renderer?.texture?.managedTextures;
  if (!scene || !Array.isArray(managed) || managed.length === 0) return { disposed: 0, bytes: 0 };

  const activeUrls = collectSceneActiveAssetUrls(scene);
  const protectedBts = new Set();
  const protectTex = (t) => {
    const bt = t?.baseTexture ?? (t?.realWidth !== undefined ? t : null);
    if (!bt || protectedBts.has(bt)) return;
    protectedBts.add(bt);
    const layered = bt.__empyreaLayered;
    if (layered && typeof layered === "object") {
      if (layered.layerTextures && typeof layered.layerTextures.values === "function") {
        for (const lt of layered.layerTextures.values()) protectTex(lt);
      }
      protectTex(layered.postMaskTex);
      protectTex(layered.scratchTexture);
      protectTex(layered.ringTextures?.base);
      protectTex(layered.ringTextures?.top);
    }
  };
  const protectUniforms = (u) => {
    if (!u || typeof u !== "object") return;
    for (const k in u) {
      const v = u[k];
      if (v && typeof v === "object" && (v.baseTexture !== undefined || v.realWidth !== undefined)) {
        protectTex(v);
      }
    }
  };
  const walkDisplayTree = (node, depth = 0) => {
    if (!node || depth > 8) return;
    protectTex(node.texture);
    protectUniforms(node.shader?.uniforms);
    if (node.mask && typeof node.mask === "object") {
      protectTex(node.mask.texture);
      if (node.mask.maskObject) protectTex(node.mask.maskObject.texture);
    }
    const filters = node.filters;
    if (Array.isArray(filters)) {
      for (let i = 0; i < filters.length; i++) protectUniforms(filters[i]?.uniforms);
    }
    const kids = node.children;
    if (Array.isArray(kids)) {
      for (let i = 0; i < kids.length; i++) walkDisplayTree(kids[i], depth + 1);
    }
  };
  protectTex(globalThis.CONFIG?.Token?.ring?.ringClass?.baseTexture);
  protectTex(globalThis.CONFIG?.Token?.ring?.spritesheet?.baseTexture);
  const c = globalThis.canvas;
  protectTex(c?.primary?.background?.texture);
  protectTex(c?.primary?.foreground?.texture);
  protectTex(c?.fog?.sprite?.texture);
  for (const lt of c?.primary?.levelTextures ?? []) protectTex(lt?.texture);
  walkDisplayTree(c?.primary);
  walkDisplayTree(c?.weather);
  walkDisplayTree(c?.effects);
  walkDisplayTree(c?.interface);
  walkDisplayTree(c?.controls);
  walkDisplayTree(c?.environment);
  walkDisplayTree(c?.overlay);
  for (const t of c?.tiles?.placeables ?? []) protectTex(t?.mesh?.texture);
  for (const tok of c?.tokens?.placeables ?? []) {
    protectTex(tok?.mesh?.texture);
    protectTex(tok?.ring?.subjectTexture);
    protectTex(tok?.turnMarker?.mesh?.texture);
  }
  for (const d of c?.drawings?.placeables ?? []) protectTex(d?.shape?.texture);
  for (const reg of c?.regions?.placeables ?? []) protectTex(reg?.mesh?.texture ?? reg?.texture);
  protectTex(c?.visibility?.visibilityOverlay?.texture);

  // Protect any BaseTexture shared by multiple named textures in PIXI.utils.TextureCache (spritesheets / atlases)
  const texCache = globalThis.PIXI?.utils?.TextureCache;
  if (texCache) {
    const btRefCount = new Map();
    for (const k of Object.keys(texCache)) {
      const bt = texCache[k]?.baseTexture;
      if (!bt) continue;
      const n = (btRefCount.get(bt) || 0) + 1;
      btRefCount.set(bt, n);
      if (n >= 2) protectedBts.add(bt);
    }
  }

  let disposed = 0;
  let bytes = 0;

  const BaseRenderTexture = globalThis.PIXI?.BaseRenderTexture;
  const list = managed.slice();
  for (let i = 0; i < list.length; i++) {
    const bt = list[i];
    if (!bt || bt.destroyed || bt.isRenderTexture || bt.framebuffer) continue;
    if (BaseRenderTexture && bt instanceof BaseRenderTexture) continue;
    if (bt._boundlessManaged || bt.__empyreaLayered || bt.__empyreaLayeredAsset || protectedBts.has(bt)) continue;
    const w = bt.realWidth || bt.width || 0;
    const h = bt.realHeight || bt.height || 0;
    if (w * h < 1024 * 1024) continue;

    const rawUrl = (typeof bt.resource?.src === "string" && bt.resource.src)
      || (typeof bt.resource?.url === "string" && bt.resource.url)
      || "";
    if (!rawUrl) continue;
    if (/\.(webm|mp4|m4v|ogg|ogv|mov|ktx2|dds|basis)(?:[?#]|$)/i.test(rawUrl)) continue;
    if (bt.resource?.constructor?.name?.includes?.("Compressed")) continue;

    const norm = normalizeAssetKey(rawUrl);
    if (!norm || activeUrls.has(norm)) continue;

    try {
      bt.dispose();
      const est = Math.round(w * h * 4 * (bt.mipmap ? 1.33 : 1));
      disposed++;
      bytes += est;
    } catch {}
  }

  if (disposed > 0) {
    perfStats.vramTexturesDisposed += disposed;
    perfStats.vramBytesFreed += bytes;
    console.info(`${MODULE_ID} | Freed ${disposed} stale scene texture(s) from VRAM (~${(bytes / (1024 * 1024)).toFixed(1)} MB).`);
  }
  return { disposed, bytes };
}

// ---------------------------------------------------------------------------
// 2b. TextureLoader Cache TTL Tuning (prevents 15-min multi-GB map retention)
// ---------------------------------------------------------------------------

export function syncTextureLoaderCacheTtl() {
  syncTextureLoaderWorkerMode();
  const TL = globalThis.foundry?.canvas?.TextureLoader ?? globalThis.TextureLoader;
  if (!TL || typeof TL.CACHE_TTL !== "number") return null;
  const desc = Object.getOwnPropertyDescriptor(TL, "CACHE_TTL");
  if (desc && desc.writable === false && !desc.set) return TL.CACHE_TTL;

  if (_origTextureCacheTtl === null) {
    _origTextureCacheTtl = TL.CACHE_TTL;
  }

  if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfVramCleanup) {
    if (_appliedTextureCacheTtl !== null && TL.CACHE_TTL === _appliedTextureCacheTtl) {
      TL.CACHE_TTL = _origTextureCacheTtl;
    }
    _appliedTextureCacheTtl = null;
    return TL.CACHE_TTL;
  }

  const profile = _controllerRef?.texMgr?.effectiveProfile ?? _controllerRef?.texMgr?.vramProfile ?? _controllerRef?.vramProfile;
  const desiredTtl = profile === "low" ? 60_000 : ((profile === "balanced" || profile === "medium") ? 90_000 : 120_000);
  // Respect any stricter (shorter) TTL already configured by another module or user script.
  const currentIsOurs = _appliedTextureCacheTtl !== null && TL.CACHE_TTL === _appliedTextureCacheTtl;
  if (!currentIsOurs && TL.CACHE_TTL > 0 && TL.CACHE_TTL < desiredTtl) {
    return TL.CACHE_TTL;
  }
  if (TL.CACHE_TTL !== desiredTtl) {
    TL.CACHE_TTL = desiredTtl;
  }
  _appliedTextureCacheTtl = desiredTtl;
  return TL.CACHE_TTL;
}

export function _resetTextureCacheTtlForTests() {
  _origTextureCacheTtl = null;
  _appliedTextureCacheTtl = null;
}

function scheduleVramCleanup(delayMs = 3000) {
  if (_vramTimer) clearTimeout(_vramTimer);
  _vramTimer = setTimeout(() => {
    _vramTimer = null;
    if (isCanvasBusyForWarmup(null, 1500)) {
      scheduleVramCleanup(2500);
      return;
    }
    disposeStaleSceneVramTextures();
  }, delayMs);
}

// ---------------------------------------------------------------------------
// 3. Quiet Idle Pre-warming of Sibling Levels on Standard Multi-Level Scenes
// ---------------------------------------------------------------------------

function scheduleStandardLevelPrewarm() {
  if (_prewarmTimer) clearTimeout(_prewarmTimer);
  _prewarmGen++;
  const gen = _prewarmGen;

  if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfIdleLevelPrewarm) return;
  if (!isStandardSceneActive()) return;

  const profile = _controllerRef?.texMgr?.effectiveProfile ?? _controllerRef?.texMgr?.vramProfile ?? _controllerRef?.vramProfile;
  if (profile === "low") return;
  const maxBytes = (profile === "balanced" || profile === "medium") ? 512 * 1024 * 1024 : 1536 * 1024 * 1024;

  const scene = globalThis.canvas?.scene;
  const levels = scene?.levels ? Array.from(scene.levels) : [];
  if (levels.length <= 1 || levels.length > 8) return;

  const activeLevelId = globalThis.canvas?.level?.id;
  const siblingLevelIds = new Set();
  const seenUrls = new Set();
  const urls = [];
  const pushUrl = (src) => {
    if (typeof src !== "string" || !src || seenUrls.has(src)) return;
    if (/\.(webm|mp4|m4v|ogv|ogg|mov)(?:[?#]|$)/i.test(src)) return;
    seenUrls.add(src);
    urls.push(src);
  };
  for (const lvl of levels) {
    if (!lvl || lvl.id === activeLevelId) continue;
    siblingLevelIds.add(lvl.id);
    pushUrl(lvl.background?.src);
    pushUrl(lvl.foreground?.src ?? lvl.foreground);
  }
  for (const tile of scene.tiles ?? []) {
    if (!tile || tile.hidden) continue;
    const tLevels = tile.levels;
    let onSibling = false;
    if (tLevels && typeof tLevels.has === "function" && tLevels.size > 0) {
      if (activeLevelId && tLevels.has(activeLevelId)) continue;
      for (const lid of siblingLevelIds) {
        if (tLevels.has(lid)) { onSibling = true; break; }
      }
    } else if (tile.level && tile.level !== activeLevelId && siblingLevelIds.has(tile.level)) {
      onSibling = true;
    }
    if (onSibling) pushUrl(tile.texture?.src);
  }
  if (!urls.length) return;

  _prewarmTimer = setTimeout(async () => {
    _prewarmTimer = null;
    const loadTex = globalThis.foundry?.canvas?.loadTexture;
    if (typeof loadTex !== "function") return;
    let accBytes = 0;
    for (const bt of _pinnedSceneBaseTextures) {
      if (!bt || bt.destroyed) continue;
      const bw = bt.realWidth || bt.width || 0;
      const bh = bt.realHeight || bt.height || 0;
      accBytes += bw * bh * 4 * (bt.mipmap ? 1.33 : 1);
    }
    for (const src of urls) {
      if (gen !== _prewarmGen || !isStandardSceneActive() || !PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfIdleLevelPrewarm) {
        return;
      }
      if (accBytes >= maxBytes) return;
      const cached = globalThis.PIXI?.utils?.TextureCache?.[src];
      const cachedBt = cached?.baseTexture;
      if (cachedBt && !cachedBt.destroyed && cachedBt._glTextures && Object.keys(cachedBt._glTextures).length > 0) {
        if (!_pinnedSceneBaseTextures.has(cachedBt)) {
          const cw = cachedBt.realWidth || cachedBt.width || 0;
          const ch = cachedBt.realHeight || cachedBt.height || 0;
          accBytes += cw * ch * 4 * (cachedBt.mipmap ? 1.33 : 1);
          _pinnedSceneBaseTextures.add(cachedBt);
          ensurePinnedTextureKeepAlive();
        }
        continue;
      }
      await new Promise((resolve) => {
        if (typeof globalThis.requestIdleCallback === "function") {
          globalThis.requestIdleCallback(() => resolve(), { timeout: 1200 });
        } else {
          setTimeout(resolve, 120);
        }
      });
      if (gen !== _prewarmGen || !isStandardSceneActive()) return;
      if (isCanvasBusyForWarmup(null, 800)) {
        await new Promise((r) => setTimeout(r, 400));
        if (gen !== _prewarmGen || !isStandardSceneActive()) return;
        if (isCanvasBusyForWarmup(null, 800)) continue;
      }
      try {
        const tex = cached && !cached.destroyed ? cached : await loadTex(src);
        if (gen !== _prewarmGen || !isStandardSceneActive()) return;
        perfStats.standardLevelsPrewarmed++;
        const bt = tex?.baseTexture;
        if (bt && !bt.destroyed && bt.valid) {
          const bw = bt.realWidth || bt.width || 0;
          const bh = bt.realHeight || bt.height || 0;
          const estBytes = bw * bh * 4 * (bt.mipmap ? 1.33 : 1);
          if (accBytes + estBytes <= maxBytes) {
            accBytes += estBytes;
            const renderer = globalThis.canvas?.app?.renderer;
            const texSys = renderer?.texture;
            if (texSys && typeof texSys.bind === "function" && (!bt._glTextures || Object.keys(bt._glTextures).length === 0)) {
              texSys.bind(bt);
              if (typeof renderer?.textureGC?.count === "number") bt.touched = renderer.textureGC.count;
              perfStats.tileTexturesPrewarmed++;
            }
            _pinnedSceneBaseTextures.add(bt);
            ensurePinnedTextureKeepAlive();
          }
        }
      } catch {}
    }
  }, 2200);
}

export function cancelAutoPerfTimers() {
  _prewarmGen++;
  _tilePrewarmGen++;
  _shaderPrewarmGen++;
  _dsnWarmupGen++;
  if (_cullTimer) { clearTimeout(_cullTimer); _cullTimer = null; }
  if (_cullRaf !== null && typeof globalThis.cancelAnimationFrame === "function") {
    globalThis.cancelAnimationFrame(_cullRaf);
    _cullRaf = null;
  }
  _pendingCullMask = 0;
  if (_lightCullRaf !== null && typeof globalThis.cancelAnimationFrame === "function") {
    globalThis.cancelAnimationFrame(_lightCullRaf);
    _lightCullRaf = null;
  }
  if (_vramTimer) { clearTimeout(_vramTimer); _vramTimer = null; }
  if (_prewarmTimer) { clearTimeout(_prewarmTimer); _prewarmTimer = null; }
  if (_tilePrewarmTimer) { clearTimeout(_tilePrewarmTimer); _tilePrewarmTimer = null; }
  if (_tilePrewarmFollowupTimer) { clearTimeout(_tilePrewarmFollowupTimer); _tilePrewarmFollowupTimer = null; }
  if (_pinnedTexKeepAliveTimer) { clearInterval(_pinnedTexKeepAliveTimer); _pinnedTexKeepAliveTimer = null; }
  _pinnedSceneBaseTextures.clear();
  if (_shaderPrewarmTimer) { clearTimeout(_shaderPrewarmTimer); _shaderPrewarmTimer = null; }
  if (_dsnWarmupTimer) { clearTimeout(_dsnWarmupTimer); _dsnWarmupTimer = null; }
  if (_panCullTrailingTimer) { clearTimeout(_panCullTrailingTimer); _panCullTrailingTimer = null; }
  _lastCullCam = null;
}

// ---------------------------------------------------------------------------
// 3c. Quiet Idle 1x1 GPU Shader Pre-warming for Vision & Effects Pipelines
// ---------------------------------------------------------------------------

export function collectUncompiledVisionShaders() {
  const queue = [];
  const seenProgs = new Set();
  const isCompiled = (prog) => Boolean(prog?.glPrograms && Object.keys(prog.glPrograms).length > 0);
  const addShader = (shader, owned = false) => {
    const prog = shader?.program;
    if (!prog || seenProgs.has(prog) || isCompiled(prog)) return;
    seenProgs.add(prog);
    queue.push({ shader, owned });
  };
  const addShaderClass = (cls) => {
    if (!cls || typeof cls.create !== "function") return;
    if (cls._program && (seenProgs.has(cls._program) || isCompiled(cls._program))) return;
    try {
      const sh = cls.create();
      if (sh?.program) addShader(sh, true);
    } catch {}
  };

  // 1. Core PointVisionSource shaders (compiled lazily on GM's first token selection -> 350-500ms ANGLE D3D11 stall)
  const pvsLayers = globalThis.foundry?.canvas?.sources?.PointVisionSource?._layers;
  if (pvsLayers && typeof pvsLayers === "object") {
    for (const layer of Object.values(pvsLayers)) {
      if (layer?.defaultShader) addShaderClass(layer.defaultShader);
    }
  }
  const coreShaders = globalThis.foundry?.canvas?.rendering?.shaders;
  if (coreShaders) {
    for (const name of ["BackgroundVisionShader", "IlluminationVisionShader", "ColorationVisionShader"]) {
      if (coreShaders[name]) addShaderClass(coreShaders[name]);
    }
  }
  for (const mode of Object.values(globalThis.CONFIG?.Canvas?.visionModes ?? {})) {
    if (mode?.lighting?.background?.shader) addShaderClass(mode.lighting.background.shader);
    if (mode?.lighting?.illumination?.shader) addShaderClass(mode.lighting.illumination.shader);
    if (mode?.lighting?.coloration?.shader) addShaderClass(mode.lighting.coloration.shader);
    if (mode?.vision?.shader) addShaderClass(mode.vision.shader);
  }

  // 2. Existing custom effect mesh shaders (e.g. empyrea-api darkLos*).
  // NEVER bind live `PIXI.Filter` instances (VisibilityFilter, AlphaBlurFilter, VisualEffectsMaskingFilter)
  // outside `FilterSystem.applyFilter`: calling `renderer.shader.bind(filter)` before its first filter pass
  // injects `uniforms.globals` before `filterGlobals`/`uSampler` and caches a broken uniform sync with
  // `outputFrame = (0,0,0,0)`, permanently blanking Fog of War / VisibilityFilter until reload!
  // Also never bind live `node.shader` objects directly — wrap uncompiled mesh programs in a disposable PIXI.Shader.
  const c = globalThis.canvas;
  const PixiShader = globalThis.PIXI?.Shader;
  const PixiFilter = globalThis.PIXI?.Filter;
  const visitNode = (node, depth = 0) => {
    if (!node || node.destroyed || depth > 3) return;
    const sh = node.shader;
    if (sh?.program && !(PixiFilter && sh instanceof PixiFilter)) {
      if (typeof PixiShader === "function") {
        try {
          addShader(new PixiShader(sh.program), true);
        } catch {}
      }
    }
    if (Array.isArray(node.children)) {
      for (let i = 0; i < node.children.length; i++) visitNode(node.children[i], depth + 1);
    }
  };
  visitNode(c?.effects);
  visitNode(c?.visibility);
  visitNode(c?.masks?.vision);

  // 3. Prewarm animated light & darkness shaders that were culled off-screen at canvasReady
  //    so panning into a new district never hits a 100-200ms synchronous GLSL compile stall.
  if (typeof PixiShader === "function") {
    const addLightMeshProg = (mesh) => {
      const sh = mesh?.shader;
      if (!sh?.program || (PixiFilter && sh instanceof PixiFilter)) return;
      try { addShader(new PixiShader(sh.program), true); } catch {}
    };
    for (const ls of c?.effects?.lightSources ?? []) {
      if (!ls?.layers) continue;
      addLightMeshProg(ls.layers.background?.mesh);
      addLightMeshProg(ls.layers.illumination?.mesh);
      addLightMeshProg(ls.layers.coloration?.mesh);
    }
    for (const ds of c?.effects?.darknessSources ?? []) {
      if (!ds?.layers) continue;
      addLightMeshProg(ds.layers.darkness?.mesh);
    }
  }
  return queue;
}

export function scheduleVisionShaderPrewarm(initialDelayMs = 200) {
  if (_shaderPrewarmTimer) { clearTimeout(_shaderPrewarmTimer); _shaderPrewarmTimer = null; }
  _shaderPrewarmGen++;
  const gen = _shaderPrewarmGen;

  if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfAutoCulling) return;
  if (!globalThis.canvas?.ready) return;

  _shaderPrewarmTimer = setTimeout(async () => {
    _shaderPrewarmTimer = null;
    if (gen !== _shaderPrewarmGen || !globalThis.canvas?.ready || !PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfAutoCulling) return;
    const renderer = globalThis.canvas?.app?.renderer;
    const PIXI_NS = globalThis.PIXI;
    if (!renderer?.shader?.bind || !renderer?.renderTexture?.bind || !renderer?.geometry?.bind || !PIXI_NS?.RenderTexture || !PIXI_NS?.Geometry) {
      return;
    }
    if (renderer.gl?.isContextLost?.()) return;

    const queue = collectUncompiledVisionShaders();
    if (!queue.length) return;

    let rt = null;
    let geom = null;
    try {
      rt = PIXI_NS.RenderTexture.create({ width: 1, height: 1, resolution: 1 });
      geom = new PIXI_NS.Geometry()
        .addAttribute("aVertexPosition", [0, 0, 1, 0, 0, 1], 2)
        .addAttribute("aTextureCoord", [0, 0, 1, 0, 0, 1], 2)
        .addAttribute("aDepthValue", [0, 0, 0], 1);

      for (let i = 0; i < queue.length; i++) {
        await waitIdleSlot(800, 24);
        if (gen !== _shaderPrewarmGen || !globalThis.canvas?.ready || !PERF_CONFIG.perfEnabled || renderer.gl?.isContextLost?.()) break;
        if (isCanvasBusyForWarmup(null, 800)) {
          await new Promise((r) => setTimeout(r, 400));
          if (gen !== _shaderPrewarmGen || !globalThis.canvas?.ready || !PERF_CONFIG.perfEnabled || renderer.gl?.isContextLost?.()) break;
          if (isCanvasBusyForWarmup(null, 800)) continue;
        }
        const { shader } = queue[i];
        const prog = shader?.program;
        if (!prog || (prog.glPrograms && Object.keys(prog.glPrograms).length > 0)) continue;
        try {
          renderer.renderTexture.bind(rt);
          try { renderer.texture?.bind?.(null, 0); } catch {}
          try { if (PIXI_NS.State?.for2d) renderer.state?.set?.(PIXI_NS.State.for2d()); } catch {}
          renderer.shader.bind(shader);
          renderer.geometry.bind(geom, shader);
          renderer.geometry.draw(PIXI_NS.DRAW_MODES?.TRIANGLES ?? 4, 3, 0);
          perfStats.visionShadersPrewarmed++;
        } catch {
          // Fallback: binding alone still triggers gl.compileShader + gl.linkProgram in WebGL
          try {
            renderer.shader.bind(shader);
            perfStats.visionShadersPrewarmed++;
          } catch {}
        } finally {
          try { renderer.geometry.reset?.(); } catch {}
          try { renderer.shader.reset?.(); } catch {}
          try { renderer.renderTexture.bind(null); } catch {}
        }
        // Yield briefly between shader compilations so idle frames stay responsive
        await new Promise((r) => setTimeout(r, 16));
      }
    } finally {
      try { renderer.geometry.reset?.(); } catch {}
      try { renderer.shader.reset?.(); } catch {}
      try { renderer.renderTexture.bind(null); } catch {}
      try {
        if (geom?.buffers) {
          for (let bi = 0; bi < geom.buffers.length; bi++) {
            try { geom.buffers[bi]?.destroy?.(); } catch {}
          }
        }
        if (typeof geom?.destroy === "function") geom.destroy();
        else geom?.dispose?.();
      } catch {}
      try { rt?.destroy?.(true); } catch {}
    }
  }, initialDelayMs);
}

// ---------------------------------------------------------------------------
// 3b. Quiet Idle GPU Upload Pre-warming for Culled Static Tile Textures
// ---------------------------------------------------------------------------

export function collectUnuploadedStaticTileBaseTextures(tiles, maxBytesBudget = 512 * 1024 * 1024) {
  if (!Array.isArray(tiles) || !tiles.length) return [];
  const seen = new Set();
  const candidates = [];
  for (let i = 0; i < tiles.length; i++) {
    const bt = tiles[i]?.mesh?.texture?.baseTexture;
    if (!bt || bt.destroyed || !bt.valid || seen.has(bt)) continue;
    const srcEl = bt.resource?.source;
    if (srcEl && srcEl.tagName === "VIDEO") continue;
    const glMap = bt._glTextures;
    if (glMap && Object.keys(glMap).length > 0) continue;
    const w = bt.realWidth || bt.width || 0;
    const h = bt.realHeight || bt.height || 0;
    if (w <= 0 || h <= 0) continue;
    seen.add(bt);
    const estBytes = Math.round(w * h * 4 * (bt.mipmap ? 1.33 : 1));
    candidates.push({ bt, w, h, estBytes });
  }
  // Upload largest textures first (4K-5K map layers) since they cause the worst mid-pan texImage2D stalls.
  candidates.sort((a, b) => b.estBytes - a.estBytes);
  const selected = [];
  let accBytes = 0;
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    if (accBytes + c.estBytes > maxBytesBudget) continue;
    accBytes += c.estBytes;
    selected.push(c);
  }
  return selected;
}

export function collectSceneStaticBaseTextures(canvasObj, maxBytesBudget = 512 * 1024 * 1024) {
  if (!canvasObj) return [];
  const seen = new Set();
  const candidates = [];
  const consider = (tex) => {
    const bt = tex?.baseTexture;
    if (!bt || bt.destroyed || !bt.valid || seen.has(bt)) return;
    const srcEl = bt.resource?.source;
    if (srcEl && srcEl.tagName === "VIDEO") return;
    const w = bt.realWidth || bt.width || 0;
    const h = bt.realHeight || bt.height || 0;
    if (w <= 0 || h <= 0) return;
    seen.add(bt);
    const estBytes = Math.round(w * h * 4 * (bt.mipmap ? 1.33 : 1));
    candidates.push({ bt, w, h, estBytes });
  };

  const tiles = canvasObj.tiles?.placeables;
  if (Array.isArray(tiles)) {
    for (let i = 0; i < tiles.length; i++) consider(tiles[i]?.mesh?.texture);
  }
  const primaryChildren = canvasObj.primary?.children;
  if (Array.isArray(primaryChildren)) {
    for (let i = 0; i < primaryChildren.length; i++) consider(primaryChildren[i]?.texture);
  }
  const tokens = canvasObj.tokens?.placeables;
  if (Array.isArray(tokens)) {
    for (let i = 0; i < tokens.length; i++) {
      consider(tokens[i]?.mesh?.texture);
      consider(tokens[i]?.ring?.subjectTexture);
    }
  }

  candidates.sort((a, b) => b.estBytes - a.estBytes);
  const selected = [];
  let accBytes = 0;
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    if (accBytes + c.estBytes > maxBytesBudget) continue;
    accBytes += c.estBytes;
    selected.push(c);
  }
  return selected;
}

export function touchPinnedSceneTextures(renderer = globalThis.canvas?.app?.renderer) {
  const gc = renderer?.textureGC;
  if (!gc || typeof gc.count !== "number" || !_pinnedSceneBaseTextures.size) return 0;
  const count = gc.count;
  let touched = 0;
  for (const bt of Array.from(_pinnedSceneBaseTextures)) {
    if (!bt || bt.destroyed) {
      _pinnedSceneBaseTextures.delete(bt);
      continue;
    }
    if (bt._glTextures && Object.keys(bt._glTextures).length > 0) {
      bt.touched = count;
      touched++;
    }
  }
  return touched;
}

export function _pinSceneBaseTextureForTests(bt) {
  if (bt) _pinnedSceneBaseTextures.add(bt);
}

export function _getPinnedSceneTextureCountForTests() {
  return _pinnedSceneBaseTextures.size;
}

function ensurePinnedTextureKeepAlive() {
  if (_pinnedTexKeepAliveTimer) return;
  // PixiJS TextureGCSystem defaults to maxIdle=3600 frames (only 25s at 144Hz!),
  // which evicts culled off-screen tile textures and causes 60-200ms mid-pan re-uploads.
  // Refreshing `bt.touched` every 12s keeps current-scene static textures resident until canvasTearDown.
  _pinnedTexKeepAliveTimer = setInterval(() => {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfAutoCulling || !isStandardSceneActive()) {
      clearInterval(_pinnedTexKeepAliveTimer);
      _pinnedTexKeepAliveTimer = null;
      _pinnedSceneBaseTextures.clear();
      return;
    }
    touchPinnedSceneTextures();
  }, 12000);
}

async function runStaticTexturePrewarmPass(gen, maxBytes) {
  if (gen !== _tilePrewarmGen || !isStandardSceneActive() || !PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfAutoCulling) return;
  const c = globalThis.canvas;
  const renderer = c?.app?.renderer;
  const texSys = renderer?.texture;
  if (!texSys || typeof texSys.bind !== "function") return;

  const sceneStatic = collectSceneStaticBaseTextures(c, maxBytes);
  const toUpload = [];
  for (let i = 0; i < sceneStatic.length; i++) {
    const item = sceneStatic[i];
    _pinnedSceneBaseTextures.add(item.bt);
    const glMap = item.bt._glTextures;
    if (!glMap || Object.keys(glMap).length === 0) {
      toUpload.push(item);
    }
  }
  if (_pinnedSceneBaseTextures.size) {
    touchPinnedSceneTextures(renderer);
    ensurePinnedTextureKeepAlive();
  }
  if (!toUpload.length) return;

  let smallBatch = 0;
  for (let i = 0; i < toUpload.length; i++) {
    const item = toUpload[i];
    const isLarge = item.w >= 1024 || item.h >= 1024;
    if (isLarge || smallBatch === 0) {
      if (typeof globalThis.requestAnimationFrame === "function") {
        await new Promise((r) => globalThis.requestAnimationFrame(r));
      } else {
        await waitIdleSlot(120, 16);
      }
      if (gen !== _tilePrewarmGen || !isStandardSceneActive() || !PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfAutoCulling) return;
    }
    const bt = item.bt;
    if (!bt || bt.destroyed || !bt.valid) continue;
    if (bt._glTextures && Object.keys(bt._glTextures).length > 0) continue;
    if (isCanvasBusyForWarmup(null, 800)) {
      await new Promise((r) => setTimeout(r, 400));
      if (gen !== _tilePrewarmGen || !isStandardSceneActive() || !PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfAutoCulling) return;
      if (isCanvasBusyForWarmup(null, 800)) continue;
    }
    try {
      texSys.bind(bt);
      if (typeof renderer?.textureGC?.count === "number") bt.touched = renderer.textureGC.count;
      perfStats.tileTexturesPrewarmed++;
    } catch {}
    if (isLarge) {
      smallBatch = 0;
      if (item.w >= 2048 || item.h >= 2048) {
        await new Promise((r) => setTimeout(r, 16));
      }
    } else {
      smallBatch = (smallBatch + 1) % 2;
    }
  }
}

export function scheduleStandardTileTexturePrewarm(initialDelayMs = 80) {
  if (_tilePrewarmTimer) { clearTimeout(_tilePrewarmTimer); _tilePrewarmTimer = null; }
  if (_tilePrewarmFollowupTimer) { clearTimeout(_tilePrewarmFollowupTimer); _tilePrewarmFollowupTimer = null; }
  _tilePrewarmGen++;
  const gen = _tilePrewarmGen;

  if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfAutoCulling) return;
  if (!isStandardSceneActive()) return;

  const profile = _controllerRef?.texMgr?.effectiveProfile ?? _controllerRef?.texMgr?.vramProfile ?? _controllerRef?.vramProfile;
  if (profile === "low") return;
  const maxBytes = (profile === "balanced" || profile === "medium") ? 512 * 1024 * 1024 : 1536 * 1024 * 1024;

  _tilePrewarmTimer = setTimeout(async () => {
    _tilePrewarmTimer = null;
    await runStaticTexturePrewarmPass(gen, maxBytes);
    // Second quiet sweep catches late-loading remote/parallax textures that became valid after initialDelayMs.
    if (gen !== _tilePrewarmGen || !isStandardSceneActive() || !PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfAutoCulling) return;
    _tilePrewarmFollowupTimer = setTimeout(() => {
      _tilePrewarmFollowupTimer = null;
      runStaticTexturePrewarmPass(gen, maxBytes);
    }, 3000);
  }, initialDelayMs);
}

// ---------------------------------------------------------------------------
// 4. Quiet Idle Warmup for Dice So Nice 3D Geometries, Textures & Shaders
// ---------------------------------------------------------------------------

const DSN_WARMUP_DICE_TYPES = ["d20", "d6", "d8", "d10", "d12", "d4", "d100"];
let _lastCanvasActivityMs = 0;

function markCanvasActivityForWarmup() {
  _lastCanvasActivityMs = performance.now();
}

function isCanvasBusyForWarmup(box, quietMs = 2500) {
  if (box?.rolling || box?._preparingThrow || box?.running) return true;
  if (globalThis.Boundless?.isActivelyMoving?.()) return true;
  const anims = globalThis.foundry?.canvas?.animation?.CanvasAnimation?.animations;
  if (anims && typeof anims === "object") {
    for (const _ in anims) return true;
  }
  if (_lastCanvasActivityMs > 0 && (performance.now() - _lastCanvasActivityMs) < quietMs) {
    return true;
  }
  return false;
}

function waitIdleSlot(timeoutMs = 1500, fallbackMs = 120) {
  return new Promise((resolve) => {
    if (typeof globalThis.requestIdleCallback === "function") {
      if (timeoutMs > 0) {
        globalThis.requestIdleCallback(() => resolve(), { timeout: timeoutMs });
      } else {
        // Non-forcing idle slot: wait for genuinely idle frame time so 144Hz motion never drops frames
        const check = () => {
          globalThis.requestIdleCallback((deadline) => {
            if (!deadline || typeof deadline.timeRemaining !== "function" || deadline.timeRemaining() >= 8) {
              resolve();
            } else {
              setTimeout(check, Math.max(80, fallbackMs));
            }
          });
        };
        check();
      }
    } else {
      setTimeout(resolve, fallbackMs);
    }
  });
}

function collectDsnAppearances(box) {
  const out = [];
  const seen = new Set();
  const pushApp = (app) => {
    if (!app || typeof app !== "object" || !app.global) return;
    let sig;
    try { sig = JSON.stringify(app); } catch { return; }
    if (seen.has(sig)) return;
    seen.add(sig);
    out.push({ app, sig });
  };

  pushApp(box?.config?.appearance);
  const users = globalThis.game?.users;
  if (users) {
    const selfUser = globalThis.game?.user;
    if (selfUser) pushApp(selfUser.getFlag?.("dice-so-nice", "appearance"));
    for (const u of users) {
      if (out.length >= 6) break;
      if (!u || !u.active || u === selfUser) continue;
      pushApp(u.getFlag?.("dice-so-nice", "appearance"));
    }
  }
  if (!out.length) out.push({ app: { global: {} }, sig: "{\"global\":{}}" });
  return out;
}

export async function runDiceSoNiceWarmupStep(gen = _dsnWarmupGen, delayBetweenMs = 90) {
  if (!PERF_CONFIG.perfEnabled) return 0;
  const d3d = globalThis.game?.dice3d;
  if (!d3d || (typeof d3d.isEnabled === "function" && !d3d.isEnabled())) return 0;
  const box = d3d.box;
  const factory = box?.dicefactory;
  const diceScene = box?.diceScene;
  const renderer = diceScene?.renderer ?? box?.renderer;
  const scopedCache = renderer?.scopedTextureCache;
  if (!factory || typeof factory.create !== "function" || typeof factory.getAppearanceForDice !== "function" || !scopedCache) {
    return 0;
  }

  const appearances = collectDsnAppearances(box);
  if (!appearances.length) return 0;

  let warmed = 0;
  const scene = diceScene?.scene ?? box?.scene ?? null;
  const camera = diceScene?.camera ?? box?.camera ?? null;
  let pipelineWarmed = false;

  for (let aIdx = 0; aIdx < appearances.length; aIdx++) {
    const { app, sig } = appearances[aIdx];
    let compiledThisSkin = false;
    for (let i = 0; i < DSN_WARMUP_DICE_TYPES.length; i++) {
      if (gen !== _dsnWarmupGen || !PERF_CONFIG.perfEnabled) return warmed;
      const dieType = DSN_WARMUP_DICE_TYPES[i];
      const cacheKey = `${sig}::${dieType}`;
      if (_dsnWarmedKeys.has(cacheKey)) continue;

      if (delayBetweenMs > 0) {
        await waitIdleSlot(0, 120);
        let busyRetries = 0;
        while (gen === _dsnWarmupGen && PERF_CONFIG.perfEnabled && isCanvasBusyForWarmup(box)) {
          if (++busyRetries > 4) {
            scheduleDiceSoNiceWarmup(8000, false);
            return warmed;
          }
          await new Promise((r) => setTimeout(r, 1200));
        }
      } else {
        await waitIdleSlot(1500, 120);
      }
      if (gen !== _dsnWarmupGen || !PERF_CONFIG.perfEnabled) return warmed;
      if (box.rolling || box._preparingThrow) {
        if (delayBetweenMs > 0) await new Promise((r) => setTimeout(r, 400));
        if (gen !== _dsnWarmupGen || box.rolling || box._preparingThrow) continue;
      }

      try {
        const resolvedApp = factory.getAppearanceForDice(app, dieType);
        if (!resolvedApp) continue;
        const mesh = await factory.create(scopedCache, dieType, resolvedApp);
        _dsnWarmedKeys.add(cacheKey);
        if (mesh) {
          warmed++;
          perfStats.dsnDiceWarmed++;
          const shadows = Boolean(factory.shadows);
          mesh.castShadow = shadows;
          mesh.receiveShadow = shadows;
          if (!compiledThisSkin && renderer && camera && scene) {
            compiledThisSkin = true;
            if (typeof renderer.compileAsync === "function") {
              await renderer.compileAsync(mesh, camera, scene).catch(() => {});
            } else if (typeof renderer.compile === "function") {
              renderer.compile(mesh, camera, scene);
            }
          }
          if (!pipelineWarmed && !box.isVisible && !box.rolling && !box.running && renderer && camera && scene) {
            pipelineWarmed = true;
            try {
              if (typeof diceScene?.render === "function") {
                diceScene.render();
              } else if (typeof renderer.render === "function") {
                renderer.render(scene, camera);
              }
              renderer.clear?.();
            } catch {}
          }
        }
      } catch {
        _dsnWarmedKeys.add(cacheKey);
      }

      if (delayBetweenMs > 0) {
        await new Promise((r) => setTimeout(r, delayBetweenMs));
      }
    }
  }
  return warmed;
}

export function scheduleDiceSoNiceWarmup(initialDelayMs = 8000, retryOnMissingBox = true) {
  if (_dsnWarmupTimer) { clearTimeout(_dsnWarmupTimer); _dsnWarmupTimer = null; }
  _dsnWarmupGen++;
  const gen = _dsnWarmupGen;
  if (!PERF_CONFIG.perfEnabled) return;
  const profile = _controllerRef?.texMgr?.effectiveProfile ?? _controllerRef?.texMgr?.vramProfile ?? _controllerRef?.vramProfile;
  if (profile === "low") return;
  const hasDsn = Boolean(globalThis.game?.dice3d || globalThis.game?.modules?.get?.("dice-so-nice")?.active);
  if (!hasDsn) return;

  _dsnWarmupTimer = setTimeout(() => {
    _dsnWarmupTimer = null;
    if (gen !== _dsnWarmupGen || !PERF_CONFIG.perfEnabled) return;
    const box = globalThis.game?.dice3d?.box;
    const scopedCache = (box?.diceScene?.renderer ?? box?.renderer)?.scopedTextureCache;
    if (!box || !scopedCache) {
      if (retryOnMissingBox) scheduleDiceSoNiceWarmup(5000, false);
      return;
    }
    if (isCanvasBusyForWarmup(box)) {
      scheduleDiceSoNiceWarmup(5000, false);
      return;
    }
    runDiceSoNiceWarmupStep(gen).catch(() => {});
  }, initialDelayMs);
}

export function _resetDsnWarmupForTests() {
  _dsnWarmupGen++;
  _lastCanvasActivityMs = 0;
  if (_dsnWarmupTimer) { clearTimeout(_dsnWarmupTimer); _dsnWarmupTimer = null; }
  _dsnWarmedKeys.clear();
}

// ---------------------------------------------------------------------------
// 2c. TextureLoader Concurrency Cap, WorkerManager Bypass & Stall Recovery
// ---------------------------------------------------------------------------

const DEFAULT_TEXTURE_LOAD_CONCURRENCY = 12;
const TEXTURE_LOAD_STALL_TIMEOUT_MS = 30_000;
const TEXTURE_LOAD_RETRY_TIMEOUT_MS = 30_000;
const TEXTURE_LOAD_MAX_WAIT_MULTIPLIER = 4;
const TEXTURE_LOAD_MAX_CONCURRENT_RETRIES = 2;
let _textureLoadPatched = false;
let _origPixiPreferWorkers = null;
let _lastTextureProgressAt = 0;
let _activeStallRetries = 0;
const _stallRetryWaiters = [];

function releaseStallRetrySlot(maxConcurrentRetries) {
  _activeStallRetries = Math.max(0, _activeStallRetries - 1);
  while (_stallRetryWaiters.length > 0 && _activeStallRetries < maxConcurrentRetries) {
    const wake = _stallRetryWaiters.shift();
    if (typeof wake === "function" && wake()) break;
  }
}

function isDistinctTextureAsset(lateAsset, winnerAsset) {
  if (!lateAsset || lateAsset === winnerAsset) return false;
  const lateBase = lateAsset.baseTexture ?? lateAsset;
  const winnerBase = winnerAsset?.baseTexture ?? winnerAsset;
  if (lateBase && winnerBase && lateBase === winnerBase) return false;
  return true;
}

function disposeSupersededRetryAsset(bustSrc, lateAsset, winnerAsset, capturedPromiseEntries = null) {
  if (!lateAsset) {
    evictStalledPixiPromiseCache(bustSrc);
    return;
  }
  if (!isDistinctTextureAsset(lateAsset, winnerAsset)) return;
  const assets = globalThis.PIXI?.Assets;
  const pc = assets?.loader?.promiseCache;
  const lateBase = lateAsset.baseTexture ?? null;
  const hadBase = Boolean(lateBase);
  const isDisposed = () => Boolean(
    lateAsset.destroyed === true ||
    lateBase?.destroyed === true ||
    (hadBase && !lateAsset.baseTexture)
  );
  const restored = [];
  const restoreCapturedPromises = () => {
    if (!pc || typeof pc !== "object" || !Array.isArray(capturedPromiseEntries)) return;
    for (let i = 0; i < capturedPromiseEntries.length; i++) {
      const [key, entry] = capturedPromiseEntries[i];
      if (key && !(key in pc)) {
        try {
          pc[key] = entry;
          restored.push([key, entry]);
        } catch {}
      }
    }
  };
  const cleanupPromiseCache = () => {
    if (pc && typeof pc === "object" && restored.length > 0) {
      for (let i = 0; i < restored.length; i++) {
        const [key, entry] = restored[i];
        if (pc[key] === entry) {
          try { delete pc[key]; } catch {}
        }
      }
      restored.length = 0;
    } else if (!capturedPromiseEntries) {
      evictStalledPixiPromiseCache(bustSrc);
    }
  };
  const fallbackDispose = () => {
    try {
      const cache = assets?.cache;
      if (typeof cache?.remove === "function") {
        if (typeof cache.has !== "function" || cache.has(bustSrc)) {
          cache.remove(bustSrc);
        }
        const baseHref = globalThis.location?.href;
        if (baseHref) {
          const abs = new URL(bustSrc, baseHref).href;
          if (abs && abs !== bustSrc && (typeof cache.has !== "function" || cache.has(abs))) {
            cache.remove(abs);
          }
        }
      }
    } catch {}
    try { lateAsset.destroy?.(true); } catch {}
  };
  const finishCleanup = () => {
    if (!isDisposed()) fallbackDispose();
    cleanupPromiseCache();
  };
  // Temporarily restore captured loader.promiseCache entries for PIXI.Assets.unload:
  // PixiJS v7 Loader#unload looks up promiseCache[toAbsolute(src)] to invoke parser.unload(asset).
  if (typeof assets?.unload === "function") {
    try {
      restoreCapturedPromises();
      const unloadRes = assets.unload(bustSrc);
      if (unloadRes && typeof unloadRes.then === "function") {
        unloadRes.then(finishCleanup, () => {
          fallbackDispose();
          cleanupPromiseCache();
        });
      } else {
        finishCleanup();
      }
      return;
    } catch {
      // Fall through to manual cache eviction + destroy
    }
  }
  fallbackDispose();
  cleanupPromiseCache();
}

function findPixiLoadTexturesParser() {
  const parsers = globalThis.PIXI?.Assets?.loader?.parsers;
  if (!Array.isArray(parsers)) return null;
  for (let i = 0; i < parsers.length; i++) {
    const p = parsers[i];
    if (p && p.name === "loadTextures" && p.config && typeof p.config === "object") {
      return p;
    }
  }
  return null;
}

/**
 * PixiJS v7's internal WorkerManager (`preferWorkers: true`) uses a LIFO queue (`queue.pop()`),
 * has no `worker.onerror` recovery (permanently leaking crashed/stalled workers until pool=0),
 * and has no fetch timeout — which can deadlock scene texture loading on WebView2/Chromium.
 * Main-thread `fetch() + createImageBitmap(blob)` still decodes off-thread in Chromium's native
 * image decode pool with identical frame time and zero worker-pool deadlocks.
 */
export function syncTextureLoaderWorkerMode() {
  const parser = findPixiLoadTexturesParser();
  if (!parser) return null;
  if (_origPixiPreferWorkers === null && "preferWorkers" in parser.config) {
    _origPixiPreferWorkers = Boolean(parser.config.preferWorkers);
  }
  if (!PERF_CONFIG.perfEnabled) {
    if (_origPixiPreferWorkers !== null) {
      parser.config.preferWorkers = _origPixiPreferWorkers;
    }
    return parser.config.preferWorkers;
  }
  if (parser.config.preferWorkers !== false) {
    parser.config.preferWorkers = false;
  }
  return parser.config.preferWorkers;
}

function evictStalledPixiPromiseCache(src) {
  const pc = globalThis.PIXI?.Assets?.loader?.promiseCache;
  if (!pc || typeof pc !== "object" || !src) return null;
  let captured = null;
  const take = (key) => {
    if (!key || !(key in pc)) return;
    const entry = pc[key];
    try { delete pc[key]; } catch {}
    if (entry !== undefined) {
      if (!captured) captured = [];
      captured.push([key, entry]);
    }
  };
  take(src);
  try {
    const baseHref = globalThis.location?.href;
    if (baseHref) {
      const abs = new URL(src, baseHref).href;
      if (abs && abs !== src) take(abs);
    }
  } catch {}
  return captured;
}

export function resolveTextureLoadOptions(sources, options) {
  if (!PERF_CONFIG.perfEnabled) return options;
  syncTextureLoaderWorkerMode();
  if (options && Number(options.maxConcurrent) > 0) return options;
  let count = 0;
  if (Array.isArray(sources)) count = sources.length;
  else if (sources && typeof sources.size === "number") count = sources.size;
  if (count < 16) return options;
  return { ...(options && typeof options === "object" ? options : {}), maxConcurrent: DEFAULT_TEXTURE_LOAD_CONCURRENCY };
}

function createActivityAwareTimeout(startedAt, idleMs, maxTotalMs, isSettled) {
  let timer = null;
  let cancelled = false;
  const cancel = () => {
    cancelled = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const promise = new Promise((resolve) => {
    const scheduleCheck = (delayMs) => {
      timer = setTimeout(() => {
        timer = null;
        if (cancelled || isSettled()) return;
        const now = performance.now();
        const elapsed = now - startedAt;
        const sinceProgress = _lastTextureProgressAt > startedAt
          ? (now - _lastTextureProgressAt)
          : elapsed;
        if (elapsed >= maxTotalMs || sinceProgress >= idleMs) {
          resolve(true);
          return;
        }
        const nextDelay = Math.max(1, Math.min(idleMs - sinceProgress, maxTotalMs - elapsed));
        scheduleCheck(nextDelay);
      }, delayMs);
    };
    scheduleCheck(idleMs);
  });
  return { promise, cancel };
}

export function patchTextureLoaderConcurrency({
  stallTimeoutMs = TEXTURE_LOAD_STALL_TIMEOUT_MS,
  retryTimeoutMs = TEXTURE_LOAD_RETRY_TIMEOUT_MS,
  maxConcurrentRetries = TEXTURE_LOAD_MAX_CONCURRENT_RETRIES
} = {}) {
  syncTextureLoaderWorkerMode();
  if (_textureLoadPatched) return false;
  const TL = globalThis.foundry?.canvas?.TextureLoader;
  if (!TL?.prototype?.load) return false;

  const okLoad = wrapPathMethod("foundry.canvas.TextureLoader.prototype.load", function (wrapped, sources, options) {
    return wrapped(sources, resolveTextureLoadOptions(sources, options));
  }, { key: "auto:textureLoadConcurrency", type: "WRAPPER", perfMode: "FAST" });

  if (typeof TL.prototype.loadTexture === "function") {
    wrapPathMethod("foundry.canvas.TextureLoader.prototype.loadTexture", function (wrapped, src) {
      if (!PERF_CONFIG.perfEnabled || !src || typeof src !== "string" || src.startsWith("data:") || src.startsWith("blob:")) {
        return wrapped(src);
      }
      syncTextureLoaderWorkerMode();
      const startedAt = performance.now();
      const maxWaitMs = Math.max(stallTimeoutMs, stallTimeoutMs * TEXTURE_LOAD_MAX_WAIT_MULTIPLIER);
      const primary = Promise.resolve().then(() => wrapped(src));
      let primarySettled = false;
      let primaryAsset = null;
      const stallWait = createActivityAwareTimeout(startedAt, stallTimeoutMs, maxWaitMs, () => primarySettled);
      primary.then((val) => {
        primarySettled = true;
        primaryAsset = val || null;
        stallWait.cancel();
        if (val) _lastTextureProgressAt = performance.now();
      }, () => {
        primarySettled = true;
        stallWait.cancel();
      });
      const timeoutSentinel = Symbol("texStall");
      const raced = Promise.race([
        primary,
        stallWait.promise.then(() => timeoutSentinel)
      ]);
      return raced.finally(stallWait.cancel).then(async (res) => {
        if (res !== timeoutSentinel) return res;
        // Suppress late unhandled rejections from the stalled original promise
        primary.catch(() => {});

        const retryMaxWaitMs = Math.max(retryTimeoutMs, retryTimeoutMs * 2);
        if (primaryAsset) {
          _lastTextureProgressAt = performance.now();
          return primaryAsset;
        }
        // Cap concurrent cache-bust retries so slow networks never double in-flight bandwidth (N -> 2N),
        // while queueing excess stalled textures so they retry once a slot frees up instead of starving.
        if (_activeStallRetries < maxConcurrentRetries) {
          _activeStallRetries++;
        } else {
          const waitOutcome = await new Promise((resolve) => {
            let waitDone = false;
            const removeWaiter = () => {
              const idx = _stallRetryWaiters.indexOf(tryAcquireSlot);
              if (idx !== -1) _stallRetryWaiters.splice(idx, 1);
            };
            const finishWait = (outcome) => {
              if (waitDone) return false;
              waitDone = true;
              removeWaiter();
              extendedWait.cancel();
              resolve(outcome);
              return true;
            };
            const extendedWait = createActivityAwareTimeout(
              performance.now(),
              retryTimeoutMs,
              retryMaxWaitMs,
              () => waitDone
            );
            const tryAcquireSlot = () => {
              if (waitDone || primaryAsset || _activeStallRetries >= maxConcurrentRetries) return false;
              _activeStallRetries++;
              if (!finishWait({ type: "slot" })) {
                _activeStallRetries = Math.max(0, _activeStallRetries - 1);
                return false;
              }
              return true;
            };
            if (maxConcurrentRetries > 0) {
              _stallRetryWaiters.push(tryAcquireSlot);
            }
            primary.then(
              (val) => {
                if (val) finishWait({ type: "primary", asset: val });
                else if (maxConcurrentRetries <= 0) finishWait({ type: "primary", asset: null });
              },
              () => {
                if (maxConcurrentRetries <= 0) finishWait({ type: "primary", asset: null });
              }
            );
            extendedWait.promise.then(() => finishWait({ type: "timeout", asset: null }));
          });
          if (waitOutcome.type !== "slot") {
            if (waitOutcome.asset) _lastTextureProgressAt = performance.now();
            return waitOutcome.asset;
          }
          if (primaryAsset) {
            releaseStallRetrySlot(maxConcurrentRetries);
            _lastTextureProgressAt = performance.now();
            return primaryAsset;
          }
        }

        let bustSrc = null;
        let retryWait = null;
        try {
          // Evict the hung promise from PIXI.Assets.loader.promiseCache so subsequent requests do not re-await it
          evictStalledPixiPromiseCache(src);
          syncTextureLoaderWorkerMode();
          console.warn(`${MODULE_ID} | TextureLoader stalled >${Math.round(performance.now() - startedAt)}ms, retrying with cache-bust: ${src}`);
          const bustFn = globalThis.foundry?.utils?.getCacheBustURL;
          const candidate = typeof bustFn === "function" ? bustFn(src) : null;
          bustSrc = (typeof candidate === "string" && candidate)
            ? candidate
            : `${src}${src.includes("?") ? "&" : "?"}bl=${Date.now()}`;

          const retryProm = Promise.resolve().then(() => wrapped(bustSrc));
          retryProm.catch(() => {});
          // Race the still-running primary load against the cache-bust retry:
          // - First truthy asset wins immediately (never discard a finishing primary).
          // - A quick null/error from retry never aborts a still-running primary.
          // - If both fail/resolve null, settle immediately without waiting out retryTimeoutMs.
          let raceDone = false;
          let primaryDone = primarySettled;
          let retryDone = false;
          retryWait = createActivityAwareTimeout(performance.now(), retryTimeoutMs, retryMaxWaitMs, () => raceDone);
          const winner = await new Promise((resolve) => {
            const finish = (outcome) => {
              if (raceDone) return;
              raceDone = true;
              retryWait?.cancel();
              resolve(outcome);
            };
            primary.then(
              (val) => {
                primaryDone = true;
                if (val) finish({ source: "primary", asset: val });
                else if (retryDone) finish({ source: "failed", asset: null });
              },
              () => {
                primaryDone = true;
                if (retryDone) finish({ source: "failed", asset: null });
              }
            );
            retryProm.then(
              (val) => {
                retryDone = true;
                if (val) finish({ source: "retry", asset: val });
                else if (primaryDone) finish({ source: "failed", asset: null });
              },
              () => {
                retryDone = true;
                if (primaryDone) finish({ source: "failed", asset: null });
              }
            );
            retryWait.promise.then(() => finish({ source: "timeout", asset: null }));
          });
          if (winner.source === "primary" && winner.asset) {
            _lastTextureProgressAt = performance.now();
            const capturedBustPromise = bustSrc !== src ? evictStalledPixiPromiseCache(bustSrc) : null;
            if (bustSrc !== src) {
              retryProm.then((lateAsset) => {
                disposeSupersededRetryAsset(bustSrc, lateAsset, winner.asset, capturedBustPromise);
              }, () => {
                evictStalledPixiPromiseCache(bustSrc);
              });
            }
            return winner.asset;
          }
          const retryRes = winner.source === "retry" ? winner.asset : null;
          if (retryRes) {
            _lastTextureProgressAt = performance.now();
            const getPixiCacheKeys = (url) => {
              const keys = [url];
              try {
                const baseHref = globalThis.location?.href;
                if (baseHref) {
                  const abs = new URL(url, baseHref).href;
                  if (abs && abs !== url) keys.push(abs);
                }
              } catch {}
              return keys;
            };
            let pixiAsset = retryRes;
            if (bustSrc !== src && typeof globalThis.PIXI?.Assets?.cache?.set === "function") {
              try {
                // PIXI.Assets.cache must store PIXI.Texture (or Spritesheet), never a bare BaseTexture,
                // otherwise TextureLoader#getCache (`!asset?.baseTexture?.valid`) treats it as a cache miss.
                const cache = globalThis.PIXI.Assets.cache;
                let bustCached = null;
                for (const k of getPixiCacheKeys(bustSrc)) {
                  bustCached = cache.get?.(k) ?? null;
                  if (bustCached) break;
                }
                const BaseTexCls = globalThis.PIXI?.BaseTexture;
                const TexCls = globalThis.PIXI?.Texture;
                pixiAsset = bustCached
                  ?? (BaseTexCls && TexCls && (retryRes instanceof BaseTexCls) ? new TexCls(retryRes) : retryRes);
                for (const k of getPixiCacheKeys(src)) {
                  cache.set(k, pixiAsset);
                }
              } catch {}
            }
            if (typeof this?.setCache === "function") {
              try { this.setCache(src, retryRes); } catch {}
            }
            const retryAlive = () => Boolean(
              retryRes &&
              retryRes.destroyed !== true &&
              retryRes.baseTexture?.destroyed !== true
            );
            const pixiAlive = () => Boolean(
              pixiAsset &&
              pixiAsset.destroyed !== true &&
              pixiAsset.baseTexture?.destroyed !== true
            );
            primary.then((latePrimary) => {
              if (!isDistinctTextureAsset(latePrimary, retryRes)) return;
              const lateBase = latePrimary.baseTexture ?? latePrimary;
              const matchesLate = (candidate) => {
                if (!candidate) return false;
                if (candidate === latePrimary) return true;
                const candBase = candidate.baseTexture ?? candidate;
                return Boolean(lateBase && candBase === lateBase);
              };
              const pixiCache = globalThis.PIXI?.Assets?.cache;
              const staleWrappers = new Set();
              if (pixiCache && typeof pixiCache.get === "function") {
                try {
                  for (const k of getPixiCacheKeys(src)) {
                    const cur = pixiCache.get(k);
                    if (!matchesLate(cur)) continue;
                    if (cur !== latePrimary) staleWrappers.add(cur);
                    if (pixiAlive() && typeof pixiCache.set === "function") {
                      pixiCache.set(k, pixiAsset);
                    } else if (typeof pixiCache.remove === "function") {
                      pixiCache.remove(k);
                    }
                  }
                } catch {}
              }
              if (typeof this?.setCache === "function") {
                try {
                  const hasGetter = typeof this.getCache === "function";
                  const curTl = hasGetter ? this.getCache(src) : null;
                  if ((!hasGetter || matchesLate(curTl)) && retryAlive()) {
                    this.setCache(src, retryRes);
                  }
                } catch {}
              }
              let destroyedBaseViaWrapper = false;
              for (const wrapper of staleWrappers) {
                try {
                  if (typeof wrapper.destroy === "function") {
                    wrapper.destroy(!destroyedBaseViaWrapper);
                    destroyedBaseViaWrapper = true;
                  }
                } catch {}
              }
              if (latePrimary.destroyed !== true && (latePrimary === lateBase || lateBase?.destroyed !== true)) {
                try { latePrimary.destroy?.(true); } catch {}
              }
            }, () => {});
          } else if (winner.source === "timeout" && bustSrc !== src) {
            const capturedBustPromise = evictStalledPixiPromiseCache(bustSrc);
            retryProm.then((lateAsset) => {
              disposeSupersededRetryAsset(bustSrc, lateAsset, null, capturedBustPromise);
            }, () => {
              evictStalledPixiPromiseCache(bustSrc);
            });
          } else {
            evictStalledPixiPromiseCache(bustSrc);
          }
          return retryRes ?? null;
        } catch {
          if (bustSrc) evictStalledPixiPromiseCache(bustSrc);
          return null;
        } finally {
          retryWait?.cancel();
          releaseStallRetrySlot(maxConcurrentRetries);
        }
      });
    }, { key: "auto:textureLoadStallGuard", type: "WRAPPER", perfMode: "FAST" });
  }

  if (okLoad) _textureLoadPatched = true;
  return Boolean(okLoad);
}

export function _resetTextureLoaderPatchForTests() {
  _textureLoadPatched = false;
  _origPixiPreferWorkers = null;
  _lastTextureProgressAt = 0;
  _activeStallRetries = 0;
  _stallRetryWaiters.length = 0;
}

// ---------------------------------------------------------------------------
// Lifecycle Installer
// ---------------------------------------------------------------------------

export function installAutoPerfEngine(controller) {
  if (_autoInstalled) return;
  _autoInstalled = true;
  _controllerRef = controller;
  if (controller) {
    controller._restoreStandardCulling = restoreAllStandardCulling;
    controller._runStandardAutoPerf = () => {
      updateStandardSceneCulling();
      scheduleVramCleanup();
      scheduleStandardLevelPrewarm();
    };
  }

  syncTextureLoaderCacheTtl();
  patchTextureLoaderConcurrency();

  if (globalThis.game?.settings?.get?.("core", "noCanvas")) return;

  Hooks.on("canvasReady", () => {
    _activeDoorAnims = 0;
    syncTextureLoaderCacheTtl();
    patchLightSourceAnimate();
    patchCulledUpdateTransform();
    patchDoorMeshDepthMaskAutoRender();
    patchStandardCullingSelectionCompat();
    updateStandardSceneCulling();
    scheduleVisionShaderPrewarm();
    scheduleStandardTileTexturePrewarm();
    scheduleVramCleanup();
    scheduleStandardLevelPrewarm();
    scheduleDiceSoNiceWarmup();
  });

  Hooks.on("diceSoNiceReady", () => {
    scheduleDiceSoNiceWarmup(6000, true);
  });

  Hooks.on("canvasPan", () => {
    markCanvasActivityForWarmup();
    if (!isStandardSceneActive()) return;
    markStandardDepthMaskDirty();
    scheduleStandardCullingOnPan();
  });

  Hooks.on("canvasResize", () => {
    if (!isStandardSceneActive()) return;
    markStandardDepthMaskDirty();
    scheduleStandardCulling(true);
  });

  // CanvasDepthMask in Foundry v14 only renders depth-bearing PrimaryOccludableObjects (tiles/roofs, doors, regions),
  // never tokens, sight, visibility, or lights — keep it dirty strictly on geometry/tile/region/scene/level mutations.
  Hooks.on("createToken", (obj) => {
    if (obj?.object?.mesh) restoreStdCull(obj.object.mesh);
  });

  for (const h of [
    "createRegion", "updateRegion", "deleteRegion",
    "updateScene", "updateLevel"
  ]) {
    Hooks.on(h, () => {
      if (h === "updateScene" || h === "updateLevel") syncStandardDepthMaskOnDemand();
      markStandardDepthMaskDirty();
    });
  }

  Hooks.on("controlToken", (tok, controlled) => {
    markCanvasActivityForWarmup();
    if (controlled && tok) {
      restoreTokenStdCull(tok);
    }
  });

  const hookLayerMask = [
    ["drawTile", CULL_TILES, true],
    ["refreshTile", CULL_TILES, true],
    ["createTile", CULL_TILES, true],
    ["updateTile", CULL_TILES, true],
    ["deleteTile", CULL_TILES, true],
    ["controlTile", CULL_TILES, false],
    ["activateTilesLayer", CULL_TILES, false],
    ["createDrawing", CULL_DRAWINGS, false],
    ["updateDrawing", CULL_DRAWINGS, false],
    ["deleteDrawing", CULL_DRAWINGS, false],
    ["controlDrawing", CULL_DRAWINGS, false],
    ["activateDrawingsLayer", CULL_DRAWINGS, false],
    ["createAmbientLight", CULL_LIGHTS | CULL_LIGHT_MESHES, false],
    ["updateAmbientLight", CULL_LIGHTS | CULL_LIGHT_MESHES, false],
    ["deleteAmbientLight", CULL_LIGHTS | CULL_LIGHT_MESHES, false],
    ["controlAmbientLight", CULL_LIGHTS, false],
    ["activateLightingLayer", CULL_LIGHTS, false],
    ["createAmbientSound", CULL_SOUNDS, false],
    ["updateAmbientSound", CULL_SOUNDS, false],
    ["deleteAmbientSound", CULL_SOUNDS, false],
    ["controlAmbientSound", CULL_SOUNDS, false],
    ["activateSoundsLayer", CULL_SOUNDS, false],
    ["createNote", CULL_NOTES, false],
    ["updateNote", CULL_NOTES, false],
    ["deleteNote", CULL_NOTES, false],
    ["controlNote", CULL_NOTES, false],
    ["activateNotesLayer", CULL_NOTES, false],
    ["createWall", CULL_WALLS | CULL_DOORS, true],
    ["updateWall", CULL_WALLS | CULL_DOORS, true],
    ["deleteWall", CULL_WALLS | CULL_DOORS, true],
    ["controlWall", CULL_WALLS, false],
    ["activateWallsLayer", CULL_WALLS, false],
    ["highlightObjects", CULL_ALL, false]
  ];
  for (const [h, mask, affectsDepth] of hookLayerMask) {
    Hooks.on(h, () => {
      if (isStandardSceneActive()) {
        if (affectsDepth) markStandardDepthMaskDirty();
        scheduleStandardCulling(true, mask);
      }
    });
  }

  for (const h of ["hoverTile", "hoverDrawing", "hoverToken", "hoverAmbientLight", "hoverAmbientSound", "hoverNote", "hoverWall"]) {
    Hooks.on(h, (obj, hovered) => {
      if (!hovered || !obj || obj.destroyed || !PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfAutoCulling || !isStandardSceneActive()) return;
      if (h === "hoverToken") {
        restoreTokenStdCull(obj);
        return;
      }
      restoreStdCull(obj.mesh);
      restoreStdCull(obj.shape);
      restoreStdCull(obj.controls ?? obj.controlIcon);
      restoreStdCull(obj);
    });
  }

  Hooks.on("updateSetting", (setting) => {
    if (setting?.key === "core.notesDisplayToggle" && isStandardSceneActive()) {
      scheduleStandardCulling(true, CULL_NOTES);
    }
  });

  Hooks.on("lightingRefresh", () => {
    if (isStandardSceneActive()) {
      scheduleLightMeshCulling();
    }
  });

  Hooks.on("updateToken", (doc, changes) => {
    markCanvasActivityForWarmup();
    if (!isStandardSceneActive()) return;
    if (changes && ("x" in changes || "y" in changes || "width" in changes || "height" in changes || "level" in changes || "hidden" in changes)) {
      restoreTokenStdCull(doc?.object);
      // Avoid running full-scene 2000-wall culling every 16ms during batch token movement animations;
      // moved tokens were already un-culled synchronously above.
      const anims = globalThis.foundry?.canvas?.animation?.CanvasAnimation?.animations;
      let hasTokenAnim = false;
      if (anims && typeof anims === "object") {
        for (const k in anims) {
          if (k.startsWith("Token.")) { hasTokenAnim = true; break; }
        }
      }
      if (!hasTokenAnim) {
        scheduleStandardCulling(false, CULL_TOKENS);
      } else if (!_panCullTrailingTimer) {
        _panCullTrailingTimer = setTimeout(() => {
          _panCullTrailingTimer = null;
          if (isStandardSceneActive()) scheduleStandardCulling(false, CULL_TOKENS);
        }, 180);
      }
    }
    if ((globalThis.canvas?.effects?.lightSources?.size ?? 0) < 4 && (globalThis.canvas?.effects?.darknessSources?.size ?? 0) < 4) return;
    if (changes && ("light" in changes || ((doc?.object?.light?.active || doc?.light?.negative) && ("x" in changes || "y" in changes || "level" in changes)))) {
      scheduleLightMeshCulling();
    }
  });

  Hooks.on("canvasTearDown", () => {
    _activeDoorAnims = 0;
    restoreStandardDepthMaskAutoRender();
    cancelAutoPerfTimers();
    _hasStandardCulling = false;
  });
}
