import { MODULE_ID } from "./utils.mjs";
import { PERF_CONFIG, perfStats, wrapPathMethod } from "./perf-patcher.mjs";

/**
 * Boundless Standard Scene Auto-Optimizer (Foundry VTT v14+).
 * Runs automatically on standard (non-Boundless) scenes with zero setup:
 *  1. Viewport frustum culling for dense tiles, lights, sounds, notes, doors, walls, and offscreen light meshes.
 *  2. Smart idle VRAM disposal of stale large textures (>= 1024x1024) from previous scenes.
 *  3. Quiet idle pre-warming of sibling level backgrounds on multi-level v14 scenes.
 */

let _autoInstalled = false;
let _controllerRef = null;
let _cullTimer = null;
let _cullRaf = null;
let _lightCullRaf = null;
let _vramTimer = null;
let _prewarmTimer = null;
let _prewarmGen = 0;
let _tilePrewarmTimer = null;
let _tilePrewarmGen = 0;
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

export function restoreAllStandardCulling() {
  const c = globalThis.canvas;
  if (!c) return;
  if (!_hasStandardCulling) return;
  _hasStandardCulling = false;
  for (const tile of c.tiles?.placeables ?? []) restoreStdCull(tile.mesh);
  for (const child of c.primary?.children ?? []) {
    if (child?._blStdCulled && typeof child.name === "string" && child.name.startsWith("empyrea-parallax-")) {
      restoreStdCull(child);
    }
  }
  for (const d of c.drawings?.placeables ?? []) restoreStdCull(d.shape);
  for (const tok of c.tokens?.placeables ?? []) restoreStdCull(tok.mesh);
  for (const al of c.lighting?.placeables ?? []) restoreStdCull(al.controls ?? al.controlIcon);
  for (const as of c.sounds?.placeables ?? []) restoreStdCull(as.controls ?? as.controlIcon);
  for (const note of c.notes?.placeables ?? []) restoreStdCull(note.controlIcon ?? note.controls);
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

export function syncStandardDepthMaskOnDemand() {
  const dm = globalThis.canvas?.masks?.depth;
  if (!dm || dm.destroyed) return false;
  if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfAutoCulling || !isStandardSceneActive()) {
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

export function updateStandardSceneCulling() {
  if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfAutoCulling) {
    restoreAllStandardCulling();
    return;
  }
  if (!isStandardSceneActive()) return;
  _hasStandardCulling = true;

  const c = globalThis.canvas;
  const pivot = c.stage?.pivot;
  const scale = Number(c.stage?.scale?.x) || 1;
  if (pivot && Number.isFinite(pivot.x) && Number.isFinite(pivot.y)) {
    _lastCullCam = { x: pivot.x, y: pivot.y, scale };
  }
  const vp = computeExpandedViewport(c.stage, c.app?.renderer?.screen, 0.45, 420);
  if (!vp) return;

  let culledTiles = 0;
  let culledAuxSprites = 0;
  let culledDrawings = 0;
  let culledTokenMeshes = 0;
  let culledLights = 0;
  let culledSounds = 0;

  // Tiles: only engage when scene has >= 12 tiles
  const tiles = c.tiles?.placeables ?? [];
  const tilesHi = Boolean(c.tiles?.highlightObjects);
  let tileInViewById = null;
  if (tiles.length >= 12) {
    tileInViewById = new Map();
    for (let i = 0; i < tiles.length; i++) {
      const t = tiles[i];
      const mesh = t.mesh;
      if (!mesh || mesh.destroyed) continue;
      if (tilesHi || t.controlled || t.hover || t.isPreview) {
        restoreStdCull(mesh);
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
    }
  } else {
    for (let i = 0; i < tiles.length; i++) restoreStdCull(tiles[i].mesh);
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

  // Drawings in PrimaryCanvasGroup: engage when scene has >= 4 drawings
  const drawings = c.drawings?.placeables ?? [];
  const drawingsHi = Boolean(c.drawings?.highlightObjects);
  if (drawings.length >= 4) {
    for (let i = 0; i < drawings.length; i++) {
      const d = drawings[i];
      const shape = d?.shape;
      if (!shape || shape.destroyed) continue;
      if (drawingsHi || d.controlled || d.hover || d.isPreview) {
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

  // Off-screen Token primary meshes (also skips expensive per-token mesh filters like CorpseHolesFilter)
  const tokens = c.tokens?.placeables ?? [];
  const tokensHi = Boolean(c.tokens?.highlightObjects);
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
        tokensHi ||
        tok.controlled ||
        tok.hover ||
        tok.isPreview ||
        tok.movementAnimationPromise ||
        (tok.animationContexts?.size > 0)
      ) {
        restoreStdCull(mesh);
        continue;
      }
      const w = Number(tok.w ?? tok.bounds?.width ?? 100) || 100;
      const h = Number(tok.h ?? tok.bounds?.height ?? 100) || 100;
      const x0 = Number(tok.bounds?.x ?? tok.x ?? tok.document?.x ?? 0);
      const y0 = Number(tok.bounds?.y ?? tok.y ?? tok.document?.y ?? 0);
      // Generous pad for 2x Dynamic Token Ring pop-out scale & shader padding
      const pad = Math.max(w, h) * 0.85;
      const inView = rectsIntersect(x0 - pad, y0 - pad, x0 + w + pad, y0 + h + pad, vp);
      if (applyStdCull(mesh, inView)) culledTokenMeshes++;
    }
  } else {
    for (let i = 0; i < tokens.length; i++) restoreStdCull(tokens[i]?.mesh);
  }

  // Light control icons
  const lights = c.lighting?.placeables ?? [];
  const lightsVisible = c.lighting?.objects?.visible !== false && c.lighting?.visible !== false;
  const lightsHi = Boolean(c.lighting?.highlightObjects);
  if (lightsVisible && lights.length >= 20) {
    for (let i = 0; i < lights.length; i++) {
      const al = lights[i];
      const icon = al.controls ?? al.controlIcon;
      if (!icon || icon.destroyed) continue;
      if (lightsHi || al.controlled || al.hover || al.isPreview) {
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

  // Sound control icons
  const sounds = c.sounds?.placeables ?? [];
  const soundsVisible = c.sounds?.objects?.visible !== false && c.sounds?.visible !== false;
  const soundsHi = Boolean(c.sounds?.highlightObjects);
  if (soundsVisible && sounds.length >= 20) {
    for (let i = 0; i < sounds.length; i++) {
      const as = sounds[i];
      const icon = as.controls ?? as.controlIcon;
      if (!icon || icon.destroyed) continue;
      if (soundsHi || as.controlled || as.hover || as.isPreview) {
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

  // Note control icons
  const notes = c.notes?.placeables ?? [];
  const notesVisible = c.notes?.visible !== false && c.notes?.objects?.visible !== false;
  const notesHi = Boolean(c.notes?.highlightObjects);
  if (notesVisible && notes.length >= 8) {
    for (let i = 0; i < notes.length; i++) {
      const n = notes[i];
      const icon = n.controlIcon ?? n.controls;
      if (!icon || icon.destroyed) continue;
      if (notesHi || n.controlled || n.hover || n.isPreview) {
        restoreStdCull(icon);
        continue;
      }
      const x = n.document?.x ?? 0;
      const y = n.document?.y ?? 0;
      applyStdCull(icon, x >= vp.minX && x <= vp.maxX && y >= vp.minY && y <= vp.maxY);
    }
  } else if (notesVisible) {
    for (let i = 0; i < notes.length; i++) restoreStdCull(notes[i].controlIcon ?? notes[i].controls);
  }

  // DoorControl icons
  let culledDoors = 0;
  const doors = c.controls?.doors?.children ?? [];
  if (doors.length >= 12) {
    for (let i = 0; i < doors.length; i++) {
      const d = doors[i];
      if (!d || d.destroyed) continue;
      const inView = d.x >= vp.minX && d.x <= vp.maxX && d.y >= vp.minY && d.y <= vp.maxY;
      if (applyStdCull(d, inView)) culledDoors++;
    }
  } else {
    for (let i = 0; i < doors.length; i++) restoreStdCull(doors[i]);
  }

  // WallsLayer frustum culling (tight margin so off-screen walls don't flood the walls layer)
  const walls = c.walls?.placeables ?? [];
  const wallsVisible = c.walls?.objects?.visible !== false && c.walls?.visible !== false;
  const wallsHi = Boolean(c.walls?.highlightObjects);
  if (wallsVisible && walls.length >= 60) {
    const wallVp = computeExpandedViewport(c.stage, c.app?.renderer?.screen, 0.08, 60) ?? vp;
    for (let i = 0; i < walls.length; i++) {
      const w = walls[i];
      if (!w || w.destroyed) continue;
      if (wallsHi || w.controlled || w.hover || w.isPreview) {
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

  const culledLightMeshes = updateStandardLightMeshCulling();
  syncStandardDepthMaskOnDemand();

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

let _lightAnimPatched = false;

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
      return wrapped(dt);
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

function scheduleStandardCulling(immediateFrame = false) {
  if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfAutoCulling) return;
  if (immediateFrame && typeof globalThis.requestAnimationFrame === "function") {
    if (_cullTimer) { clearTimeout(_cullTimer); _cullTimer = null; }
    if (_cullRaf !== null) return;
    _cullRaf = globalThis.requestAnimationFrame(() => {
      _cullRaf = null;
      updateStandardSceneCulling();
    });
    return;
  }
  if (_cullTimer || _cullRaf !== null) return;
  _cullTimer = setTimeout(() => {
    _cullTimer = null;
    updateStandardSceneCulling();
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
    if (bt) protectedBts.add(bt);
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

  const list = managed.slice();
  for (let i = 0; i < list.length; i++) {
    const bt = list[i];
    if (!bt || bt.destroyed || bt.isRenderTexture) continue;
    if (bt._boundlessManaged || protectedBts.has(bt)) continue;
    const w = bt.realWidth || bt.width || 0;
    const h = bt.realHeight || bt.height || 0;
    if (w * h < 1024 * 1024) continue;

    const rawUrl = bt.resource?.url;
    if (!rawUrl || typeof rawUrl !== "string") continue;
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
  const desiredTtl = profile === "low" ? 60_000 : (profile === "medium" ? 90_000 : 120_000);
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

function scheduleVramCleanup() {
  if (_vramTimer) clearTimeout(_vramTimer);
  _vramTimer = setTimeout(() => {
    _vramTimer = null;
    disposeStaleSceneVramTextures();
  }, 3000);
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

  const scene = globalThis.canvas?.scene;
  const levels = scene?.levels ? Array.from(scene.levels) : [];
  if (levels.length <= 1 || levels.length > 8) return;

  const activeLevelId = globalThis.canvas?.level?.id;
  const urls = [];
  for (const lvl of levels) {
    if (lvl.id === activeLevelId) continue;
    const src = lvl.background?.src;
    if (src && !/\.(webm|mp4|m4v|ogv|ogg|mov)(?:[?#]|$)/i.test(src)) urls.push(src);
  }
  if (!urls.length) return;

  _prewarmTimer = setTimeout(async () => {
    _prewarmTimer = null;
    const loadTex = globalThis.foundry?.canvas?.loadTexture;
    if (typeof loadTex !== "function") return;
    for (const src of urls) {
      if (gen !== _prewarmGen || !isStandardSceneActive() || !PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfIdleLevelPrewarm) {
        return;
      }
      if (globalThis.PIXI?.utils?.TextureCache?.[src]) continue;
      await new Promise((resolve) => {
        if (typeof globalThis.requestIdleCallback === "function") {
          globalThis.requestIdleCallback(() => resolve(), { timeout: 1200 });
        } else {
          setTimeout(resolve, 120);
        }
      });
      if (gen !== _prewarmGen || !isStandardSceneActive()) return;
      try {
        await loadTex(src);
        perfStats.standardLevelsPrewarmed++;
      } catch {}
    }
  }, 2200);
}

export function cancelAutoPerfTimers() {
  _prewarmGen++;
  _tilePrewarmGen++;
  _dsnWarmupGen++;
  if (_cullTimer) { clearTimeout(_cullTimer); _cullTimer = null; }
  if (_cullRaf !== null && typeof globalThis.cancelAnimationFrame === "function") {
    globalThis.cancelAnimationFrame(_cullRaf);
    _cullRaf = null;
  }
  if (_lightCullRaf !== null && typeof globalThis.cancelAnimationFrame === "function") {
    globalThis.cancelAnimationFrame(_lightCullRaf);
    _lightCullRaf = null;
  }
  if (_vramTimer) { clearTimeout(_vramTimer); _vramTimer = null; }
  if (_prewarmTimer) { clearTimeout(_prewarmTimer); _prewarmTimer = null; }
  if (_tilePrewarmTimer) { clearTimeout(_tilePrewarmTimer); _tilePrewarmTimer = null; }
  if (_dsnWarmupTimer) { clearTimeout(_dsnWarmupTimer); _dsnWarmupTimer = null; }
  if (_panCullTrailingTimer) { clearTimeout(_panCullTrailingTimer); _panCullTrailingTimer = null; }
  _lastCullCam = null;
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

export function scheduleStandardTileTexturePrewarm(initialDelayMs = 850) {
  if (_tilePrewarmTimer) { clearTimeout(_tilePrewarmTimer); _tilePrewarmTimer = null; }
  _tilePrewarmGen++;
  const gen = _tilePrewarmGen;

  if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfAutoCulling) return;
  if (!isStandardSceneActive()) return;

  const profile = _controllerRef?.texMgr?.effectiveProfile ?? _controllerRef?.texMgr?.vramProfile ?? _controllerRef?.vramProfile;
  if (profile === "low") return;
  const maxBytes = profile === "medium" ? 256 * 1024 * 1024 : 640 * 1024 * 1024;

  _tilePrewarmTimer = setTimeout(async () => {
    _tilePrewarmTimer = null;
    if (gen !== _tilePrewarmGen || !isStandardSceneActive() || !PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfAutoCulling) return;
    const renderer = globalThis.canvas?.app?.renderer;
    const texSys = renderer?.texture;
    if (!texSys || typeof texSys.bind !== "function") return;
    const queue = collectUnuploadedStaticTileBaseTextures(globalThis.canvas?.tiles?.placeables, maxBytes);
    if (!queue.length) return;

    for (let i = 0; i < queue.length; i++) {
      await waitIdleSlot(1200, 40);
      if (gen !== _tilePrewarmGen || !isStandardSceneActive() || !PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfAutoCulling) return;
      const item = queue[i];
      const bt = item.bt;
      if (!bt || bt.destroyed || !bt.valid) continue;
      if (bt._glTextures && Object.keys(bt._glTextures).length > 0) continue;
      try {
        texSys.bind(bt);
        perfStats.tileTexturesPrewarmed++;
      } catch {}
      // Give the GPU driver a brief breather after large (>= 2048px) texture uploads.
      if (item.w >= 2048 || item.h >= 2048) {
        await new Promise((r) => setTimeout(r, 32));
      }
    }
  }, initialDelayMs);
}

// ---------------------------------------------------------------------------
// 4. Quiet Idle Warmup for Dice So Nice 3D Geometries, Textures & Shaders
// ---------------------------------------------------------------------------

const DSN_WARMUP_DICE_TYPES = ["d20", "d6", "d8", "d10", "d12", "d4", "d100"];

function waitIdleSlot(timeoutMs = 1500, fallbackMs = 120) {
  return new Promise((resolve) => {
    if (typeof globalThis.requestIdleCallback === "function") {
      globalThis.requestIdleCallback(() => resolve(), { timeout: timeoutMs });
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

      await waitIdleSlot(1500, 120);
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

export function scheduleDiceSoNiceWarmup(initialDelayMs = 3500, retryOnMissingBox = true) {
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
      if (retryOnMissingBox) scheduleDiceSoNiceWarmup(3000, false);
      return;
    }
    runDiceSoNiceWarmupStep(gen).catch(() => {});
  }, initialDelayMs);
}

export function _resetDsnWarmupForTests() {
  _dsnWarmupGen++;
  if (_dsnWarmupTimer) { clearTimeout(_dsnWarmupTimer); _dsnWarmupTimer = null; }
  _dsnWarmedKeys.clear();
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

  if (globalThis.game?.settings?.get?.("core", "noCanvas")) return;

  Hooks.on("canvasReady", () => {
    syncTextureLoaderCacheTtl();
    patchLightSourceAnimate();
    updateStandardSceneCulling();
    scheduleStandardTileTexturePrewarm();
    scheduleVramCleanup();
    scheduleStandardLevelPrewarm();
    scheduleDiceSoNiceWarmup();
  });

  Hooks.on("diceSoNiceReady", () => {
    scheduleDiceSoNiceWarmup(1800, true);
  });

  Hooks.on("canvasPan", () => {
    if (!isStandardSceneActive()) return;
    markStandardDepthMaskDirty();
    scheduleStandardCullingOnPan();
  });

  Hooks.on("canvasResize", () => {
    if (!isStandardSceneActive()) return;
    markStandardDepthMaskDirty();
    scheduleStandardCulling(true);
  });

  for (const h of [
    "refreshToken", "createToken", "deleteToken",
    "visibilityRefresh", "sightRefresh",
    "createRegion", "updateRegion", "deleteRegion",
    "updateScene", "updateLevel"
  ]) {
    Hooks.on(h, (obj) => {
      if (h === "createToken" && obj?.object?.mesh) restoreStdCull(obj.object.mesh);
      markStandardDepthMaskDirty();
    });
  }

  Hooks.on("controlToken", (tok, controlled) => {
    if (controlled && tok?.mesh) restoreStdCull(tok.mesh);
  });

  for (const h of [
    "drawTile", "refreshTile", "createTile", "updateTile", "deleteTile",
    "createDrawing", "updateDrawing", "deleteDrawing", "controlDrawing",
    "createAmbientLight", "updateAmbientLight", "deleteAmbientLight",
    "createAmbientSound", "updateAmbientSound", "deleteAmbientSound",
    "createNote", "updateNote", "deleteNote",
    "createWall", "updateWall", "deleteWall",
    "controlTile",
    "controlAmbientLight",
    "controlAmbientSound",
    "controlNote",
    "controlWall",
    "highlightObjects",
    "activateWallsLayer", "activateLightingLayer", "activateSoundsLayer", "activateNotesLayer", "activateTilesLayer", "activateDrawingsLayer"
  ]) {
    Hooks.on(h, () => {
      if (isStandardSceneActive()) {
        markStandardDepthMaskDirty();
        scheduleStandardCulling(true);
      }
    });
  }

  for (const h of ["hoverTile", "hoverDrawing", "hoverToken", "hoverAmbientLight", "hoverAmbientSound", "hoverNote", "hoverWall"]) {
    Hooks.on(h, (obj, hovered) => {
      if (!hovered || !obj || obj.destroyed || !PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfAutoCulling || !isStandardSceneActive()) return;
      restoreStdCull(obj.mesh);
      restoreStdCull(obj.shape);
      restoreStdCull(obj.controls ?? obj.controlIcon);
      restoreStdCull(obj);
    });
  }

  Hooks.on("lightingRefresh", () => {
    if (isStandardSceneActive()) {
      markStandardDepthMaskDirty();
      scheduleLightMeshCulling();
    }
  });

  Hooks.on("updateToken", (doc, changes) => {
    if (!isStandardSceneActive()) return;
    markStandardDepthMaskDirty();
    if (changes && ("x" in changes || "y" in changes || "width" in changes || "height" in changes || "level" in changes || "hidden" in changes)) {
      restoreStdCull(doc?.object?.mesh);
      scheduleStandardCulling(false);
    }
    if ((globalThis.canvas?.effects?.lightSources?.size ?? 0) < 4 && (globalThis.canvas?.effects?.darknessSources?.size ?? 0) < 4) return;
    if (changes && ("light" in changes || ((doc?.object?.light?.active || doc?.light?.negative) && ("x" in changes || "y" in changes || "level" in changes)))) {
      scheduleLightMeshCulling();
    }
  });

  Hooks.on("canvasTearDown", () => {
    restoreStandardDepthMaskAutoRender();
    cancelAutoPerfTimers();
    _hasStandardCulling = false;
  });
}
