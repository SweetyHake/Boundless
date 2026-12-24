import { MODULE_ID, hasTokenPermissionLazy, hasPlayerOwnerLazy } from "./utils.mjs";
import { registerFoundryWrapper } from "./wrapper.mjs";

const SOCKET_NAME = `module.${MODULE_ID}`;
const CHUNK_WORLD_PX = 5000; // 50x50 cells per chunk
const CHUNK_TEX_PX = 256;    // ~5.12 px per cell -> 12.5x sharper than Foundry's 4096px global fog limit
const FOG_STORAGE_PREFIX = "boundless.fog";
const FOG_SAVE_DEBOUNCE_MS = 2200;
const BRUSH_FLAG_FLUSH_MS = 400; // Coalesce GM fog brush flag updates (~2.5/s max instead of spamming LevelDB)
const BRUSH_MAX_RADIUS_PX = 2000;

function getFogModes() {
  return globalThis.CONST?.FOG_EXPLORATION_MODES || { DISABLED: 0, INDIVIDUAL: 1, SHARED: 2 };
}

function getSceneFogMode(scene) {
  const modes = getFogModes();
  const mode = scene?.fog?.mode;
  if (typeof mode === "number") return mode;
  return scene?.fog?.exploration ? modes.INDIVIDUAL : modes.DISABLED;
}

function encodeCanvas(canvasEl) {
  let url = canvasEl.toDataURL("image/webp", 0.8);
  if (!url.startsWith("data:image/webp")) {
    url = canvasEl.toDataURL("image/png");
  }
  return url;
}

function isCanvasEmpty(ctx) {
  const data = ctx.getImageData(0, 0, CHUNK_TEX_PX, CHUNK_TEX_PX).data;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 0) return false;
  }
  return true;
}

function cloneCanvas(srcCanvas) {
  const copy = document.createElement("canvas");
  copy.width = CHUNK_TEX_PX;
  copy.height = CHUNK_TEX_PX;
  const ctx = copy.getContext("2d", { alpha: true });
  ctx.drawImage(srcCanvas, 0, 0);
  return { canvas: copy, ctx };
}

export class ChunkedFogManager {
  enabled = false;
  mode = 0; // CONST.FOG_EXPLORATION_MODES
  sceneId = null;
  levelId = null;
  container = null;

  // "cx_cy" -> { key, cx, cy, canvas, ctx, sharedCanvas, sharedCtx, hasPrivate, texture, sprite }
  chunks = new Map();

  _saveTimer = null;
  _localCacheTimer = null;
  _localCacheDirty = false;
  _storageKey = null;
  _dirtyShared = new Set();
  _dirtyPrivate = new Set();
  _lastPolySigs = new Map();
  _sharedFogVisionSources = new Map();
  _savingSharedByLevel = new Map();
  _fogGen = 0;
  _chunkLoadSeq = new Map();
  _pendingChunkLoads = new Map();
  _remoteRevealQueues = new Map();
  _lastHandledResetAt = 0;
  _seenBrushIds = new Set();

  // Saved libWrapper handles & sprite visibility for clean unmount restoration
  _patches = null;
  _lastLocalResetAt = 0;

  // Pending GM brush broadcast queue (driven by Showstopper BoundlessFogBrush or public API)
  _brushPendingStrokes = [];
  _brushFlushTimer = null;

  _buildStorageKey(sceneId, levelId, scope) {
    const worldId = game.world?.id || "world";
    const userId = scope === "shared" ? "shared" : (game.user?.id || "user");
    return `${FOG_STORAGE_PREFIX}.v2.${worldId}.${sceneId}.${levelId || "default"}.${userId}`;
  }

  _shouldEnable(scene) {
    if (!scene?.tokenVision || !canvas?.visibility?.explored) return false;
    const cfg = scene.flags?.[MODULE_ID] || {};
    if (cfg.chunkedFog === false) return false;
    const mode = getSceneFogMode(scene);
    return mode > getFogModes().DISABLED;
  }

  get isSharedMode() {
    return this.mode === getFogModes().SHARED;
  }

  mount(scene) {
    this.unmount();
    if (!this._shouldEnable(scene)) {
      this._refreshControlsUI();
      return;
    }

    this.enabled = true;
    this._localCacheDirty = false;
    this._fogGen++;
    this._chunkLoadSeq.clear();
    this._pendingChunkLoads.clear();
    this.mode = getSceneFogMode(scene);
    this.sceneId = scene.id;
    this.levelId = canvas.level?.id || "default";
    this._lastHandledResetAt = Number(scene?.flags?.[MODULE_ID]?.fogResetAt?.[this.levelId]) || 0;
    this._seenBrushIds.clear();
    const initBrushId = scene?.flags?.[MODULE_ID]?.fogBrush?.id;
    if (initBrushId) this._markBrushSeen(initBrushId);
    this._storageKey = this._buildStorageKey(
      this.sceneId,
      this.levelId,
      this.isSharedMode && !game.user?.isGM ? "shared" : "private"
    );

    this.container = new PIXI.Container();
    this.container.name = "BoundlessChunkedFog";
    this.container.eventMode = "none";
    canvas.visibility.explored.addChildAt(this.container, 0);

    this._installNativePatches();
    this._loadPersistedFog(scene);
    this.updateViewportCulling();
    this.revealFromActiveVision({ broadcast: this.isSharedMode && !game.user?.isGM });
    this._refreshControlsUI();
  }

  _incSavingShared(levelId, gen = this._fogGen) {
    if (!levelId) return;
    const key = `${levelId}::${gen}`;
    this._savingSharedByLevel.set(key, (this._savingSharedByLevel.get(key) || 0) + 1);
  }

  _decSavingShared(levelId, gen = this._fogGen) {
    if (!levelId) return;
    const key = `${levelId}::${gen}`;
    const next = (this._savingSharedByLevel.get(key) || 1) - 1;
    if (next <= 0) this._savingSharedByLevel.delete(key);
    else this._savingSharedByLevel.set(key, next);
  }

  _isSavingShared(levelId, gen = this._fogGen) {
    if (!levelId) return false;
    return (this._savingSharedByLevel.get(`${levelId}::${gen}`) || 0) > 0;
  }

  _refreshControlsUI() {
    try {
      if (ui?.controls?.rendered) ui.controls.render({ reset: true });
    } catch {}
  }

  _hideCoreFogSprite() {
    const sprite = canvas?.fog?.sprite;
    if (sprite && !sprite.destroyed) {
      sprite.visible = false;
    }
  }

  _emitExploredEvent(fogObj = globalThis.canvas?.fog) {
    try {
      if (typeof fogObj?.dispatchEvent === "function" && typeof Event === "function") {
        fogObj.dispatchEvent(new Event("explored"));
      }
    } catch {}
  }

  _installNativePatches() {
    if (this._patches || !canvas?.fog || !canvas?.visibility) return;

    const fog = canvas.fog;
    const vis = canvas.visibility;
    const origSpriteVisible = fog.sprite?.visible ?? true;
    const handles = [];
    const self = this;

    this._hideCoreFogSprite();

    const addWrap = (clsName, method, fn, type = "MIXED") => {
      const h = registerFoundryWrapper(clsName, method, fn, {
        key: `chunkedFog:${clsName}:${method}`,
        type,
        priority: 20,
        perfMode: "FAST"
      });
      if (h) handles.push(h);
    };

    // Prevent Foundry from wasting GPU/CPU extracting a blurry 4096px global RenderTexture
    addWrap("FogManager", "commit", function (wrapped) {
      if (!self.enabled || this !== globalThis.canvas?.fog) return wrapped();
      self._hideCoreFogSprite();
      const changed = self.revealFromActiveVision({ emitExplored: false });
      if (changed) self._emitExploredEvent(this);
    });

    addWrap("FogManager", "save", async function (wrapped, options) {
      if (!self.enabled || this !== globalThis.canvas?.fog) return wrapped(options);
      await self.saveNow();
    });

    addWrap("FogManager", "load", async function (wrapped, ...args) {
      // Short-circuit redundant 4096px FogManager#load (e.g. tab resume in SHARED mode) once mounted
      if (self.enabled && this === globalThis.canvas?.fog && this.exploration) {
        self._hideCoreFogSprite();
        return this.sprite?.texture ?? null;
      }
      const res = await wrapped(...args);
      if (self.enabled && this === globalThis.canvas?.fog) self._hideCoreFogSprite();
      return res;
    });

    addWrap("FogManager", "isPointExplored", function (wrapped, point) {
      if (!self.enabled || this !== globalThis.canvas?.fog) return wrapped(point);
      return self.isPointExplored(point);
    });

    addWrap("FogManager", "reset", async function (wrapped) {
      if (self.enabled && this === globalThis.canvas?.fog) {
        self._lastLocalResetAt = Date.now();
        await self.reset({ broadcast: true, persist: true, allLevels: true });
      }
      return wrapped();
    }, "WRAPPER");

    // Server-initiated fog reset broadcasts hit FogManager#_handleReset on all clients
    addWrap("FogManager", "_handleReset", async function (wrapped, ...args) {
      if (self.enabled && this === globalThis.canvas?.fog) {
        // Avoid double reset on the same client that just initiated fog.reset()
        if ((Date.now() - self._lastLocalResetAt) > 1500) {
          await self.reset({ broadcast: false, persist: false, clearOwnFlags: !game.user?.isGM });
        }
      }
      return wrapped(...args);
    }, "WRAPPER");

    addWrap("CanvasVisibility", "resetExploration", function (wrapped, ...args) {
      const res = wrapped(...args);
      if (self.enabled && this === globalThis.canvas?.visibility && self.container && !self.container.destroyed && this.explored) {
        if (self.container.parent !== this.explored) {
          this.explored.addChildAt(self.container, 0);
        }
        self._hideCoreFogSprite();
      }
      return res;
    }, "WRAPPER");

    // Re-initialize unattached shared FoW sources whenever doors/walls/edges trigger CanvasVisibility#initializeSources
    addWrap("CanvasVisibility", "initializeSources", function (wrapped, ...args) {
      const res = wrapped(...args);
      if (self.enabled && this === globalThis.canvas?.visibility && self._sharedFogVisionSources.size) {
        for (const entry of self._sharedFogVisionSources.values()) entry.version = -1;
      }
      return res;
    }, "WRAPPER");

    this._patches = { fog, origSpriteVisible, handles };
  }

  _removeNativePatches() {
    if (!this._patches) return;
    const { fog, origSpriteVisible, handles } = this._patches;

    try {
      for (const h of handles ?? []) {
        try { h.unregister?.(); } catch {}
      }
      if (fog?.sprite && !fog.sprite.destroyed) {
        fog.sprite.visible = origSpriteVisible;
      }
    } catch {}
    this._patches = null;
  }

  _getOrCreateChunk(cx, cy) {
    const key = `${cx}_${cy}`;
    let entry = this.chunks.get(key);
    if (entry) return entry;

    const c = document.createElement("canvas");
    c.width = CHUNK_TEX_PX;
    c.height = CHUNK_TEX_PX;
    const ctx = c.getContext("2d", { alpha: true, willReadFrequently: true });
    ctx.clearRect(0, 0, CHUNK_TEX_PX, CHUNK_TEX_PX);

    const texture = PIXI.Texture.from(c, {
      mipmap: PIXI.MIPMAP_MODES.OFF,
      scaleMode: PIXI.SCALE_MODES.LINEAR,
      wrapMode: PIXI.WRAP_MODES.CLAMP
    });

    const sprite = new PIXI.Sprite(texture);
    sprite.position.set(cx * CHUNK_WORLD_PX, cy * CHUNK_WORLD_PX);
    sprite.width = CHUNK_WORLD_PX;
    sprite.height = CHUNK_WORLD_PX;
    sprite.tint = 0xFF0000; // Foundry VisibilityFilter reads red channel as explored mask
    sprite.eventMode = "none";
    this.container?.addChild(sprite);

    entry = {
      key,
      cx,
      cy,
      canvas: c,
      ctx,
      sharedCanvas: null, // Copy-on-write shared buffer for GM in SHARED mode when private exploration diverges
      sharedCtx: null,
      privateCanvas: null, // Dedicated GM-private layer so shared resets/replaces can cleanly recomposite
      privateCtx: null,
      hasPrivate: false,
      encodedUrl: null,
      texture,
      sprite
    };
    this.chunks.set(key, entry);
    this._chunksRev = (this._chunksRev || 0) + 1;
    return entry;
  }

  _ensureSharedCopy(chunk) {
    if (chunk.sharedCanvas) return;
    const cloned = cloneCanvas(chunk.canvas);
    chunk.sharedCanvas = cloned.canvas;
    chunk.sharedCtx = cloned.ctx;
    chunk.hasPrivate = true;
  }

  _ensurePrivateCopy(chunk) {
    this._ensureSharedCopy(chunk);
    if (chunk.privateCanvas) return;
    const pCanvas = document.createElement("canvas");
    pCanvas.width = CHUNK_TEX_PX;
    pCanvas.height = CHUNK_TEX_PX;
    const pCtx = pCanvas.getContext("2d", { alpha: true, willReadFrequently: true });
    pCtx.clearRect(0, 0, CHUNK_TEX_PX, CHUNK_TEX_PX);
    chunk.privateCanvas = pCanvas;
    chunk.privateCtx = pCtx;
    chunk.hasPrivate = true;
  }

  _recompositeChunk(chunk) {
    if (!chunk?.ctx || !chunk.sharedCanvas) return;
    chunk.ctx.clearRect(0, 0, CHUNK_TEX_PX, CHUNK_TEX_PX);
    chunk.ctx.drawImage(chunk.sharedCanvas, 0, 0);
    if (chunk.privateCanvas) {
      chunk.ctx.drawImage(chunk.privateCanvas, 0, 0);
    }
    chunk._alphaCache = null;
  }

  _drawPolygonToCtx(ctx, pts, ox, oy) {
    const scale = CHUNK_TEX_PX / CHUNK_WORLD_PX;
    ctx.save();
    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = "#ffffff";
    ctx.beginPath();
    ctx.moveTo((pts[0] - ox) * scale, (pts[1] - oy) * scale);
    for (let i = 2; i < pts.length; i += 2) {
      ctx.lineTo((pts[i] - ox) * scale, (pts[i + 1] - oy) * scale);
    }
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  _drawCircleToCtx(ctx, x, y, radiusPx, ox, oy, erase) {
    const scale = CHUNK_TEX_PX / CHUNK_WORLD_PX;
    const cx = (x - ox) * scale;
    const cy = (y - oy) * scale;
    const r = Math.max(1.5, radiusPx * scale);
    ctx.save();
    ctx.globalCompositeOperation = erase ? "destination-out" : "source-over";
    ctx.fillStyle = "#ffffff";
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  _applyPolygons(polygons, { target = "shared", markDirty = true, maxChunks = Infinity, emitExplored = true } = {}) {
    if (!this.enabled || !this.container || !Array.isArray(polygons) || !polygons.length) return false;
    const touched = new Set();
    const scene = game.scenes?.get?.(this.sceneId) ?? (canvas?.scene?.id === this.sceneId ? canvas.scene : null);
    const pad = Math.max(0, Number(scene?.padding) || 0);
    const totalW = Number(canvas?.dimensions?.width) || Number(scene?.dimensions?.width) || ((scene?.width || 100000) * (1 + pad * 2));
    const totalH = Number(canvas?.dimensions?.height) || Number(scene?.dimensions?.height) || ((scene?.height || 100000) * (1 + pad * 2));
    const maxCx = Math.max(0, Math.ceil(totalW / CHUNK_WORLD_PX));
    const maxCy = Math.max(0, Math.ceil(totalH / CHUNK_WORLD_PX));

    const polyCap = Math.min(polygons.length, 256);
    for (let pi = 0; pi < polyCap; pi++) {
      const pts = polygons[pi];
      if (!Array.isArray(pts) || pts.length < 6 || pts.length > 4096) continue;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      let valid = true;
      for (let i = 0; i < pts.length; i += 2) {
        const px = pts[i], py = pts[i + 1];
        if (!Number.isFinite(px) || !Number.isFinite(py)) { valid = false; break; }
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
      }
      if (!valid || !Number.isFinite(minX)) continue;

      const rawCx0 = Math.floor(minX / CHUNK_WORLD_PX);
      const rawCy0 = Math.floor(minY / CHUNK_WORLD_PX);
      const rawCx1 = Math.floor(maxX / CHUNK_WORLD_PX);
      const rawCy1 = Math.floor(maxY / CHUNK_WORLD_PX);
      if (rawCx1 < 0 || rawCy1 < 0 || rawCx0 > maxCx || rawCy0 > maxCy) continue;
      const cx0 = Math.max(0, Math.min(maxCx, rawCx0));
      const cy0 = Math.max(0, Math.min(maxCy, rawCy0));
      const cx1 = Math.max(0, Math.min(maxCx, rawCx1));
      const cy1 = Math.max(0, Math.min(maxCy, rawCy1));

      let hitCap = false;
      for (let cy = cy0; cy <= cy1 && !hitCap; cy++) {
        for (let cx = cx0; cx <= cx1; cx++) {
          const ck = `${cx}_${cy}`;
          const existingChunk = this.chunks.get(ck);
          if ((!existingChunk || !touched.has(existingChunk)) && touched.size >= maxChunks) {
            hitCap = true;
            break;
          }
          const chunk = existingChunk || this._getOrCreateChunk(cx, cy);
          const ox = cx * CHUNK_WORLD_PX;
          const oy = cy * CHUNK_WORLD_PX;

          if (this.isSharedMode && game.user?.isGM && target === "private") {
            // Keep GM-only exploration out of sharedCanvas so players never inherit GM-only peeks
            this._ensurePrivateCopy(chunk);
            this._drawPolygonToCtx(chunk.privateCtx, pts, ox, oy);
            this._drawPolygonToCtx(chunk.ctx, pts, ox, oy);
            if (markDirty) this._dirtyPrivate.add(chunk.key);
          } else {
            this._drawPolygonToCtx(chunk.ctx, pts, ox, oy);
            if (chunk.sharedCtx) {
              this._drawPolygonToCtx(chunk.sharedCtx, pts, ox, oy);
            }
            if (markDirty) {
              if (this.isSharedMode) this._dirtyShared.add(chunk.key);
              else this._dirtyPrivate.add(chunk.key);
            }
          }
          touched.add(chunk);
        }
      }
    }

    if (touched.size > 0) {
      for (const chunk of touched) {
        chunk.encodedUrl = null;
        chunk._alphaCache = null;
        chunk.texture.baseTexture.update();
      }
      this._localCacheDirty = true;
      this.updateViewportCulling();
      if (emitExplored) this._emitExploredEvent();
      if (markDirty || this._dirtyPrivate.size > 0) this._scheduleSave();
      return true;
    }
    return false;
  }

  _applyBrushStrokes(strokes, { markDirty = true } = {}) {
    if (!this.enabled || !this.container || !Array.isArray(strokes) || !strokes.length) return false;
    const touched = new Set();
    const scene = game.scenes?.get?.(this.sceneId) ?? (canvas?.scene?.id === this.sceneId ? canvas.scene : null);
    const pad = Math.max(0, Number(scene?.padding) || 0);
    const totalW = Number(canvas?.dimensions?.width) || Number(scene?.dimensions?.width) || ((scene?.width || 100000) * (1 + pad * 2));
    const totalH = Number(canvas?.dimensions?.height) || Number(scene?.dimensions?.height) || ((scene?.height || 100000) * (1 + pad * 2));
    const maxCx = Math.max(0, Math.ceil(totalW / CHUNK_WORLD_PX));
    const maxCy = Math.max(0, Math.ceil(totalH / CHUNK_WORLD_PX));

    for (const stroke of strokes) {
      if (!Array.isArray(stroke)) continue;
      const [x, y, rawRadiusPx, erase] = stroke;
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(rawRadiusPx)) continue;
      const radiusPx = Math.max(1, Math.min(BRUSH_MAX_RADIUS_PX * 2, rawRadiusPx));
      const rawCx0 = Math.floor((x - radiusPx) / CHUNK_WORLD_PX);
      const rawCy0 = Math.floor((y - radiusPx) / CHUNK_WORLD_PX);
      const rawCx1 = Math.floor((x + radiusPx) / CHUNK_WORLD_PX);
      const rawCy1 = Math.floor((y + radiusPx) / CHUNK_WORLD_PX);
      if (rawCx1 < 0 || rawCy1 < 0 || rawCx0 > maxCx || rawCy0 > maxCy) continue;
      const cx0 = Math.max(0, Math.min(maxCx, rawCx0));
      const cy0 = Math.max(0, Math.min(maxCy, rawCy0));
      const cx1 = Math.max(0, Math.min(maxCx, rawCx1));
      const cy1 = Math.max(0, Math.min(maxCy, rawCy1));

      for (let cy = cy0; cy <= cy1; cy++) {
        for (let cx = cx0; cx <= cx1; cx++) {
          const key = `${cx}_${cy}`;
          // Do not create brand-new empty chunks when erasing unexplored void
          if (erase && !this.chunks.has(key)) continue;
          const chunk = this._getOrCreateChunk(cx, cy);
          const ox = cx * CHUNK_WORLD_PX;
          const oy = cy * CHUNK_WORLD_PX;

          this._drawCircleToCtx(chunk.ctx, x, y, radiusPx, ox, oy, Boolean(erase));
          if (chunk.sharedCtx) {
            this._drawCircleToCtx(chunk.sharedCtx, x, y, radiusPx, ox, oy, Boolean(erase));
          }
          // In SHARED mode, only erase strokes touch GM's privateCanvas; shared reveal strokes stay strictly in sharedCanvas
          if (chunk.privateCtx && (erase || !this.isSharedMode)) {
            this._drawCircleToCtx(chunk.privateCtx, x, y, radiusPx, ox, oy, Boolean(erase));
          }
          touched.add(chunk);
          if (markDirty) {
            if (this.isSharedMode) {
              this._dirtyShared.add(chunk.key);
              if (erase && chunk.hasPrivate) this._dirtyPrivate.add(chunk.key);
            } else {
              this._dirtyPrivate.add(chunk.key);
            }
          } else if (erase && this.isSharedMode && game.user?.isGM && chunk.hasPrivate) {
            // Another GM erased fog across a chunk where this GM holds personal private fog: persist the private erase
            this._dirtyPrivate.add(chunk.key);
          }
        }
      }
    }

    if (touched.size > 0) {
      for (const chunk of touched) {
        chunk.encodedUrl = null;
        chunk._alphaCache = null;
        chunk.texture.baseTexture.update();
      }
      this._localCacheDirty = true;
      this.updateViewportCulling();
      this._emitExploredEvent();
      if (markDirty || this._dirtyPrivate.size > 0) this._scheduleSave();
      return true;
    }
    return false;
  }

  _polygonSignature(pts) {
    const n = pts.length;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i < n; i += 2) {
      const x = pts[i], y = pts[i + 1];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const q = (idx) => {
      const k = (idx & ~1);
      return `${Math.round(pts[k] / 4)},${Math.round(pts[k + 1] / 4)}`;
    };
    const s1 = (n * 1) >> 3;
    const s2 = (n * 2) >> 3;
    const s3 = (n * 3) >> 3;
    const s4 = (n * 4) >> 3;
    const s5 = (n * 5) >> 3;
    const s6 = (n * 6) >> 3;
    const s7 = (n * 7) >> 3;
    return `${n}|${Math.round(minX / 4)},${Math.round(minY / 4)},${Math.round(maxX / 4)},${Math.round(maxY / 4)}|${q(0)}:${q(s1)}:${q(s2)}:${q(s3)}:${q(s4)}:${q(s5)}:${q(s6)}:${q(s7)}`;
  }

  revealFromActiveVision({ broadcast = true, emitExplored = true } = {}) {
    if (!this.enabled || !this.container) return false;
    const visionList = [];
    const seenVisIds = new Set();
    for (const vs of canvas?.effects?.visionSources ?? []) {
      if (!vs || vs.isPreview) continue;
      visionList.push(vs);
      if (vs.sourceId) seenVisIds.add(vs.sourceId);
    }
    // Support Foundry v14 SHARED fog exploration when GM moves a player-owned token without controlling it
    // (For GM, Foundry destroys tok.vision on uncontrolled tokens and maintains separate _createSharedFogVisionSource instances.)
    if (this.isSharedMode && game.user?.isGM) {
      const keepSharedIds = new Set();
      for (const tok of canvas?.tokens?.placeables ?? []) {
        if (!tok || tok.destroyed || tok.isPreview) continue;
        const canExplore = typeof tok._isFogExplorationSource === "function"
          ? tok._isFogExplorationSource()
          : Boolean(!tok.document?.hidden && hasPlayerOwnerLazy(tok.document));
        if (!canExplore) continue;
        // If this token already has an active vision source in visionList, reuse it and skip creating a duplicate
        const liveVs = tok.vision;
        if (liveVs?.active && !liveVs.isBlinded && !liveVs.isPreview) {
          if (!liveVs.sourceId || !seenVisIds.has(liveVs.sourceId)) {
            visionList.push(liveVs);
            if (liveVs.sourceId) seenVisIds.add(liveVs.sourceId);
          }
          continue;
        }
        if (typeof tok._createSharedFogVisionSource !== "function") continue;
        keepSharedIds.add(tok.id);
        let entry = this._sharedFogVisionSources.get(tok.id);
        if (!entry || entry.source?.destroyed) {
          const source = tok._createSharedFogVisionSource();
          if (!source) continue;
          source._blSharedFog = true;
          entry = { source, version: -1 };
          this._sharedFogVisionSources.set(tok.id, entry);
        }
        const source = entry.source;
        const ver = tok._visionSourceVersion;
        if (entry.version !== ver) {
          try {
            const data = tok._getVisionSourceData?.();
            const blindedStates = tok._getVisionBlindedStates?.();
            if (blindedStates && source.blinded) {
              for (const state in blindedStates) source.blinded[state] = blindedStates[state];
            }
            if (data) source.initialize(data);
            entry.version = ver;
          } catch {}
        }
        // Unattached shared fog sources have `source.active === false` (not attached to canvas.effects.visionSources);
        // match vanilla CanvasVisibility##refreshSharedExploration which checks !isBlinded && !isPreview.
        if (!source.isBlinded && !source.isPreview && !source.data?.disabled && !source.suppressed) {
          const sharedSid = `${source.sourceId || tok.id}:shared`;
          if (!seenVisIds.has(sharedSid)) {
            visionList.push(source);
            seenVisIds.add(sharedSid);
          }
        }
      }
      for (const [tokenId, entry] of this._sharedFogVisionSources) {
        if (keepSharedIds.has(tokenId)) continue;
        try { entry.source?.destroy?.(); } catch {}
        this._sharedFogVisionSources.delete(tokenId);
      }
    } else if (this._sharedFogVisionSources.size) {
      this._clearSharedFogVisionSources();
    }
    const hasVision = visionList.length > 0;
    const hasLights = Boolean(canvas?.effects?.lightSources?.size);
    if (!hasVision && !hasLights) return false;

    const skipBulkGmPrivate = Boolean(game.user?.isGM && (canvas.tokens?.controlled?.length || 0) > 6);
    const sharedPolys = [];
    const privatePolys = [];

    const pushPoly = (sid, poly, isPlayerOwned) => {
      const pts = poly?.points;
      if (!pts || pts.length < 6) return;
      const sig = this._polygonSignature(pts);
      if (this._lastPolySigs.get(sid) === sig) return;
      this._lastPolySigs.set(sid, sig);

      const rounded = new Array(pts.length);
      for (let i = 0; i < pts.length; i++) rounded[i] = Math.round(pts[i]);

      if (this.isSharedMode) {
        if (isPlayerOwned) sharedPolys.push(rounded);
        else privatePolys.push(rounded);
      } else {
        privatePolys.push(rounded);
      }
    };

    const globalLightSrc = canvas.environment?.globalLightSource ?? null;
    const glDark = globalLightSrc?.data?.darkness;
    const curDarkness = canvas.environment?.darknessLevel ?? 0;
    const hasGlobalLight = globalLightSrc
      ? Boolean(globalLightSrc.active && (!glDark || (curDarkness >= (glDark.min ?? 0) && curDarkness <= (glDark.max ?? 1))))
      : !canvas.environment;
    const activeDarkness = [];
    let minDarknessPriority = Infinity;
    for (const ds of canvas.effects?.darknessSources ?? []) {
      if (!ds?.active || ds.isPreview) continue;
      const dsLevelId = ds.level?.id ?? ds.data?.level ?? ds.object?.document?.level;
      if (dsLevelId && dsLevelId !== this.levelId) continue;
      if (ds.shape?.points?.length >= 6) {
        activeDarkness.push(ds);
        const dp = Number(ds.data?.priority ?? ds.priority ?? 0) || 0;
        if (dp < minDarknessPriority) minDarknessPriority = dp;
      }
    }
    const activePointLights = [];
    const glPriority = Number(globalLightSrc?.data?.priority ?? globalLightSrc?.priority ?? 0) || 0;
    if (!hasGlobalLight || activeDarkness.length > 0) {
      for (const ls of canvas.effects?.lightSources ?? []) {
        if (!ls?.active || ls.isPreview || ls === globalLightSrc || ls.data?.vision) continue;
        const lsLevelId = ls.level?.id ?? ls.data?.level ?? ls.object?.document?.level;
        if (lsLevelId && lsLevelId !== this.levelId) continue;
        if (ls.shape?.points?.length < 6) continue;
        if (hasGlobalLight) {
          // On globally lit scenes, only collect point lights whose priority penetrates at least one darkness source
          const lsPriority = Number(ls.data?.priority ?? ls.priority ?? 0) || 0;
          if (!(lsPriority > minDarknessPriority && lsPriority > glPriority)) continue;
        }
        activePointLights.push(ls);
      }
    }

    const subtractDarknessMasks = (polys, effectivePriority = 0) => {
      if (!activeDarkness.length || !polys.length) return polys;
      const scale = globalThis.CONST?.CLIPPER_SCALING_FACTOR ?? 100;
      const ClipperLib = globalThis.ClipperLib;
      const fromClipper = globalThis.PIXI?.Polygon?.fromClipperPoints;
      if (!ClipperLib?.Clipper || typeof fromClipper !== "function") return polys;
      let cur = polys;
      for (let di = 0; di < activeDarkness.length; di++) {
        const ds = activeDarkness[di];
        // Match Foundry v14 priority rules: higher-priority vision (e.g. Devil's Sight / Truesight)
        // or light (e.g. Daylight / Sunbeam) penetrates lower-priority magical darkness.
        const dsPriority = Number(ds.data?.priority ?? ds.priority ?? 0) || 0;
        if (dsPriority < effectivePriority) continue;
        const dPoly = ds.shape;
        const db = dPoly.bounds ?? dPoly.getBounds?.();
        const dPts = typeof dPoly.toClipperPoints === "function" ? dPoly.toClipperPoints({ scalingFactor: scale }) : null;
        if (!dPts?.length) continue;
        const next = [];
        for (let pi = 0; pi < cur.length; pi++) {
          const p = cur[pi];
          const pb = p.bounds ?? p.getBounds?.();
          if (pb && db && (pb.right < db.left || pb.left > db.right || pb.bottom < db.top || pb.top > db.bottom)) {
            next.push(p);
            continue;
          }
          if (typeof p.toClipperPoints !== "function") {
            next.push(p);
            continue;
          }
          try {
            const c = new ClipperLib.Clipper();
            c.AddPath(p.toClipperPoints({ scalingFactor: scale }), ClipperLib.PolyType.ptSubject, true);
            c.AddPath(dPts, ClipperLib.PolyType.ptClip, true);
            const sol = new ClipperLib.Paths();
            c.Execute(ClipperLib.ClipType.ctDifference, sol, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero);
            for (let si = 0; si < sol.length; si++) {
              const outP = fromClipper(sol[si], { scalingFactor: scale });
              if (outP?.points?.length >= 6) next.push(outP);
            }
          } catch {
            next.push(p);
          }
        }
        cur = next;
        if (!cur.length) break;
      }
      return cur;
    };

    const intersectLightMask = (maskPoly, lightPoly) => {
      const mb = maskPoly.bounds ?? maskPoly.getBounds?.();
      const lb = lightPoly.bounds ?? lightPoly.getBounds?.();
      if (mb && lb && (mb.right < lb.left || mb.left > lb.right || mb.bottom < lb.top || mb.top > lb.bottom)) {
        return [];
      }
      const scale = globalThis.CONST?.CLIPPER_SCALING_FACTOR ?? 100;
      if (typeof maskPoly.intersectClipper === "function" && typeof lightPoly.toClipperPoints === "function" && typeof globalThis.PIXI?.Polygon?.fromClipperPoints === "function") {
        try {
          const solution = maskPoly.intersectClipper(lightPoly.toClipperPoints({ scalingFactor: scale }), { scalingFactor: scale });
          if (!solution?.length) return [];
          const out = [];
          for (let i = 0; i < solution.length; i++) {
            const p = globalThis.PIXI.Polygon.fromClipperPoints(solution[i], { scalingFactor: scale });
            if (p?.points?.length >= 6) out.push(p);
          }
          return out;
        } catch {}
      }
      if (typeof maskPoly.intersectPolygon === "function") {
        try {
          const p = maskPoly.intersectPolygon(lightPoly);
          return p?.points?.length >= 6 ? [p] : [];
        } catch {}
      }
      return [];
    };

    for (let vi = 0; vi < visionList.length; vi++) {
      const vs = visionList[vi];
      if (!vs || (!vs.active && !vs._blSharedFog) || vs.isBlinded || vs.isPreview) continue;
      // In Foundry v14 multi-level scenes, visionSources contains tokens from all visible levels; only burn the viewed level's fog
      const vsLevelId = vs.level?.id ?? vs.data?.level ?? vs.object?.document?.level;
      if (vsLevelId && vsLevelId !== this.levelId) continue;
      const isPlayerOwned = !game.user?.isGM || Boolean(vs._blSharedFog) || (!vs.object?.document?.hidden && hasPlayerOwnerLazy(vs.object?.document));
      if (skipBulkGmPrivate && !isPlayerOwned) continue;

      const baseSid = vs.sourceId || vs.object?.id || "v";
      const sid = vs._blSharedFog ? `${baseSid}:shared` : baseSid;
      const hasShapeProp = vs.shape !== undefined || vs.data?.radius !== undefined;
      if (hasShapeProp) {
        // Strictly match vanilla CanvasVisibility#refreshVisibility: burn radius-bounded `vs.shape`
        // (when radius > 0) and `vs.light` ONLY where illuminated (global light or active lightSources),
        // subtracting active magical darkness sources so darkness never reveals fog through `vs.light`.
        const rad = Number(vs.data?.radius ?? vs.radius ?? 0);
        if (rad > 0 && vs.shape?.points?.length >= 6) {
          pushPoly(`${sid}:shape`, vs.shape, isPlayerOwned);
        }
        const lightRad = vs.lightRadius !== undefined ? Number(vs.lightRadius) : 1;
        const vsPriority = Number(vs.data?.priority ?? vs.priority ?? 0) || 0;
        if (lightRad > 0 && vs.light?.points?.length >= 6) {
          if (hasGlobalLight) {
            const litPolys = subtractDarknessMasks([vs.light], Math.max(vsPriority, glPriority));
            for (let pi = 0; pi < litPolys.length; pi++) {
              pushPoly(litPolys.length === 1 ? `${sid}:light` : `${sid}:light:${pi}`, litPolys[pi], isPlayerOwned);
            }
            // High-priority point lights (e.g. Daylight / Sunbeam) penetrate lower-priority magical darkness even under Global Light
            for (let li = 0; li < activePointLights.length; li++) {
              const ls = activePointLights[li];
              const lsPriority = Number(ls.data?.priority ?? ls.priority ?? 0) || 0;
              const pieces = subtractDarknessMasks(intersectLightMask(vs.light, ls.shape), Math.max(vsPriority, lsPriority));
              const lsKey = ls.sourceId || ls.object?.id || li;
              for (let pi = 0; pi < pieces.length; pi++) {
                pushPoly(`${sid}:light:hi:${lsKey}:${pi}`, pieces[pi], isPlayerOwned);
              }
            }
          } else if (activePointLights.length > 0) {
            for (let li = 0; li < activePointLights.length; li++) {
              const ls = activePointLights[li];
              const lsPriority = Number(ls.data?.priority ?? ls.priority ?? 0) || 0;
              const pieces = subtractDarknessMasks(intersectLightMask(vs.light, ls.shape), Math.max(vsPriority, lsPriority));
              const lsKey = ls.sourceId || ls.object?.id || li;
              for (let pi = 0; pi < pieces.length; pi++) {
                pushPoly(`${sid}:light:${lsKey}:${pi}`, pieces[pi], isPlayerOwned);
              }
            }
          }
        }
      } else if (vs.los?.points?.length >= 6) {
        // Fallback for lightweight unit-test mocks supplying only `los`
        pushPoly(sid, vs.los, isPlayerOwned);
      }
    }

    // Match vanilla Foundry: light sources with `data.vision === true` also reveal fog of war
    for (const ls of canvas.effects?.lightSources ?? []) {
      if (!ls?.active || !ls.data?.vision || ls.isPreview) continue;
      const lsLevelId = ls.level?.id ?? ls.data?.level ?? ls.object?.document?.level;
      if (lsLevelId && lsLevelId !== this.levelId) continue;
      const sid = `ls:${ls.sourceId || ls.object?.id || "l"}`;
      if (ls.shape?.points?.length >= 6) {
        pushPoly(sid, ls.shape, true);
      }
    }

    let changed = false;
    if (sharedPolys.length) {
      this._applyPolygons(sharedPolys, { target: "shared", markDirty: true, emitExplored: false });
      changed = true;
      if (broadcast && this.isSharedMode) {
        game.socket?.emit(SOCKET_NAME, {
          type: "fogReveal",
          sceneId: this.sceneId,
          levelId: this.levelId,
          senderId: game.user?.id,
          polygons: sharedPolys
        });
      }
    }

    if (privatePolys.length) {
      this._applyPolygons(privatePolys, { target: "private", markDirty: true, emitExplored: false });
      changed = true;
    }
    if (changed && emitExplored) this._emitExploredEvent();
    return changed;
  }

  _getChunkAlphaCache(chunk) {
    if (chunk._alphaCache) return chunk._alphaCache;
    if (!chunk?.ctx || typeof chunk.ctx.getImageData !== "function") return null;
    try {
      const imgData = chunk.ctx.getImageData(0, 0, CHUNK_TEX_PX, CHUNK_TEX_PX).data;
      if (!imgData || imgData.length < CHUNK_TEX_PX * CHUNK_TEX_PX * 4) return null;
      const alpha = new Uint8Array(CHUNK_TEX_PX * CHUNK_TEX_PX);
      for (let i = 0, j = 3; i < alpha.length; i++, j += 4) {
        alpha[i] = imgData[j];
      }
      chunk._alphaCache = alpha;
      return alpha;
    } catch {
      return null;
    }
  }

  isPointExplored(point) {
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return false;
    if (!canvas?.scene?.tokenVision) return true;
    if (!this.enabled || getSceneFogMode(canvas?.scene) === getFogModes().DISABLED) return false;

    const scale = CHUNK_TEX_PX / CHUNK_WORLD_PX;
    const gpx = Math.floor(point.x * scale);
    const gpy = Math.floor(point.y * scale);
    const cx = Math.floor(gpx / CHUNK_TEX_PX);
    const cy = Math.floor(gpy / CHUNK_TEX_PX);
    const px = gpx - cx * CHUNK_TEX_PX;
    const py = gpy - cy * CHUNK_TEX_PX;

    // Fast interior path: all 3x3 neighborhood pixels lie inside the same chunk
    if (px > 0 && px < CHUNK_TEX_PX - 1 && py > 0 && py < CHUNK_TEX_PX - 1) {
      const chunk = this.chunks.get(`${cx}_${cy}`);
      if (!chunk) return false;
      const alpha = this._getChunkAlphaCache(chunk);
      if (alpha) {
        for (let y = py - 1; y <= py + 1; y++) {
          const row = y * CHUNK_TEX_PX;
          for (let x = px - 1; x <= px + 1; x++) {
            if (alpha[row + x] > 0) return true;
          }
        }
        return false;
      }
      const pixels = chunk.ctx.getImageData(px, py, 1, 1).data;
      return pixels[3] > 0;
    }

    // Boundary path: sample 3x3 neighborhood seamlessly across adjacent chunk edges (no 1px seam)
    let lastKey = "";
    let lastChunk = null;
    let lastAlpha = null;
    for (let dy = -1; dy <= 1; dy++) {
      const gy = gpy + dy;
      const ncy = Math.floor(gy / CHUNK_TEX_PX);
      const ny = gy - ncy * CHUNK_TEX_PX;
      for (let dx = -1; dx <= 1; dx++) {
        const gx = gpx + dx;
        const ncx = Math.floor(gx / CHUNK_TEX_PX);
        const nx = gx - ncx * CHUNK_TEX_PX;
        const key = `${ncx}_${ncy}`;
        if (key !== lastKey) {
          lastKey = key;
          lastChunk = this.chunks.get(key) ?? null;
          lastAlpha = lastChunk ? this._getChunkAlphaCache(lastChunk) : null;
        }
        if (!lastChunk) continue;
        if (lastAlpha) {
          if (lastAlpha[ny * CHUNK_TEX_PX + nx] > 0) return true;
        } else if (lastChunk.ctx?.getImageData) {
          if (lastChunk.ctx.getImageData(nx, ny, 1, 1).data[3] > 0) return true;
        }
      }
    }
    return false;
  }

  updateViewportCulling(vp = null) {
    if (!this.enabled || !this.chunks.size) return;
    if (!vp) {
      const scale = canvas.stage?.scale?.x || 1;
      const pivot = canvas.stage?.pivot;
      const [sw, sh] = canvas.screenDimensions || [1920, 1080];
      if (!pivot) return;
      const w = (sw / scale) * 0.65;
      const h = (sh / scale) * 0.65;
      vp = { x0: pivot.x - w, y0: pivot.y - h, x1: pivot.x + w, y1: pivot.y + h };
    }
    const cx0 = Math.floor(vp.x0 / CHUNK_WORLD_PX);
    const cy0 = Math.floor(vp.y0 / CHUNK_WORLD_PX);
    const cx1 = Math.floor(vp.x1 / CHUNK_WORLD_PX);
    const cy1 = Math.floor(vp.y1 / CHUNK_WORLD_PX);
    const rev = this._chunksRev || 0;
    const n = this.chunks.size;
    if (cx0 === this._lastCullCx0 && cy0 === this._lastCullCy0 && cx1 === this._lastCullCx1 && cy1 === this._lastCullCy1 && rev === this._lastCullRev && n === this._lastCullSize) {
      return;
    }
    this._lastCullCx0 = cx0;
    this._lastCullCy0 = cy0;
    this._lastCullCx1 = cx1;
    this._lastCullCy1 = cy1;
    this._lastCullRev = rev;
    this._lastCullSize = n;
    for (const chunk of this.chunks.values()) {
      chunk.sprite.visible = !(chunk.cx < cx0 || chunk.cx > cx1 || chunk.cy < cy0 || chunk.cy > cy1);
    }
  }

  // ===== Socket & Scene Flag Sync =====

  _isAuthorizedFogSender(senderId, targetScene, targetLevelId = null) {
    if (!targetScene) return false;
    if (!game.users?.get) return true;
    if (!senderId) return false;
    const sender = game.users.get(senderId);
    if (!sender || sender.active === false) return false;
    if (sender.isGM) return true;
    const hasSceneAccess = Boolean(
      targetScene.active
      || targetScene.navigation
      || targetScene.testUserPermission?.(sender, "LIMITED")
      || targetScene.tokens?.some?.(t => {
        if (!hasTokenPermissionLazy(t, sender, "OBSERVER")) return false;
        if (targetLevelId && t.level && t.level !== targetLevelId) return false;
        return true;
      })
    );
    return hasSceneAccess;
  }

  _filterReasonablePolygons(polygons, targetScene = null) {
    const dimW = Number(globalThis.canvas?.dimensions?.width) || 0;
    const dimH = Number(globalThis.canvas?.dimensions?.height) || 0;
    const tPad = Math.max(0, Number(targetScene?.padding) || 0);
    const sceneW = Number(targetScene?.dimensions?.width) || ((Number(targetScene?.width) || 0) * (1 + tPad * 2));
    const sceneH = Number(targetScene?.dimensions?.height) || ((Number(targetScene?.height) || 0) * (1 + tPad * 2));
    const MAX_SPAN = Math.max(12000, dimW, dimH, sceneW, sceneH);
    const out = [];
    const cap = Math.min(polygons.length, 64);
    for (let i = 0; i < cap; i++) {
      const pts = polygons[i];
      if (!Array.isArray(pts) || pts.length < 6) continue;
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      let valid = true;
      for (let j = 0; j < pts.length; j += 2) {
        const x = pts[j], y = pts[j + 1];
        if (!Number.isFinite(x) || !Number.isFinite(y)) { valid = false; break; }
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      if (!valid || (maxX - minX) > MAX_SPAN || (maxY - minY) > MAX_SPAN) continue;
      out.push(pts);
    }
    return out;
  }

  handleSocketMessage(payload, socketSenderId) {
    if (!payload || typeof payload !== "object") return false;
    if (typeof socketSenderId !== "string" || !socketSenderId) return false;
    if (socketSenderId === game.user?.id) return false;

    // On activeGM, persist SHARED-mode exploration sent from players on a different scene/level
    // even while the GM is currently viewing another level or scene.
    if (
      payload.type === "fogReveal" &&
      Array.isArray(payload.polygons) &&
      payload.sceneId &&
      (payload.sceneId !== this.sceneId || (payload.levelId && payload.levelId !== this.levelId))
    ) {
      if (game.users?.activeGM?.id === game.user?.id) {
        this._persistRemoteSharedReveal(payload, socketSenderId).catch(() => {});
        return true;
      }
      return false;
    }

    if (!this.enabled) return false;
    if (payload.sceneId !== this.sceneId) return false;
    if (typeof payload.levelId !== "string" || payload.levelId !== this.levelId) return false;

    if (payload.type === "fogReveal") {
      if (!this.isSharedMode || !Array.isArray(payload.polygons)) return true;
      const curScene = game.scenes?.get?.(this.sceneId) ?? canvas?.scene;
      if (!this._isAuthorizedFogSender(socketSenderId, curScene, this.levelId)) return true;
      const safePolys = this._filterReasonablePolygons(payload.polygons, curScene);
      if (!safePolys.length) return true;
      // Only activeGM needs to mark shared chunks dirty for DB persistence
      const isAuthoritativeGM = game.users?.activeGM?.id === game.user?.id;
      this._applyPolygons(safePolys, { target: "shared", markDirty: isAuthoritativeGM, maxChunks: 64 });
      return true;
    }

    // Never trust client-spoofable socket messages for GM-only fogBrush or fogReset;
    // those propagate strictly via server-authorized Scene document flags (`onSceneFogBrushChanged` / `onSceneFogResetChanged`).
    if (payload.type === "fogBrush" || payload.type === "fogReset") {
      return true;
    }

    return false;
  }

  _persistRemoteSharedReveal(payload, socketSenderId) {
    const sceneId = payload?.sceneId;
    if (!sceneId || !Array.isArray(payload.polygons) || !payload.polygons.length) return Promise.resolve();
    if (typeof socketSenderId !== "string" || !socketSenderId) return Promise.resolve();
    const targetScene = game.scenes?.get?.(sceneId);
    if (
      !targetScene ||
      !targetScene.tokenVision ||
      targetScene.flags?.[MODULE_ID]?.chunkedFog === false ||
      getSceneFogMode(targetScene) !== getFogModes().SHARED
    ) return Promise.resolve();
    let targetLevelId;
    if (payload.levelId != null) {
      if (
        typeof payload.levelId !== "string" ||
        !payload.levelId ||
        payload.levelId.startsWith("-=") ||
        !/^[A-Za-z0-9_-]+$/.test(payload.levelId)
      ) return Promise.resolve();
      if (targetScene.levels?.size) {
        if (!targetScene.levels.has(payload.levelId)) return Promise.resolve();
      } else if (payload.levelId !== "default") {
        return Promise.resolve();
      }
      targetLevelId = payload.levelId;
    } else {
      targetLevelId = (typeof targetScene.initialLevel === "string" ? targetScene.initialLevel : targetScene.initialLevel?.id)
        || targetScene.firstLevel?.id
        || "default";
    }
    if (!this._isAuthorizedFogSender(socketSenderId, targetScene, targetLevelId)) return Promise.resolve();
    const safePolys = this._filterReasonablePolygons(payload.polygons, targetScene);
    if (!safePolys.length) return Promise.resolve();
    const queueKey = `${sceneId}::${targetLevelId}`;

    let q = this._remoteRevealQueues.get(queueKey);
    if (!q) {
      q = { polygons: [], running: null };
      this._remoteRevealQueues.set(queueKey, q);
    }
    for (const pts of safePolys) {
      if (q.polygons.length >= 512) break;
      q.polygons.push(pts);
    }
    if (!q.running) {
      const run = async () => {
        try {
          await this._drainRemoteSharedRevealQueue(queueKey, sceneId, targetLevelId);
        } catch (err) {
          console.warn(`${MODULE_ID} | Failed to persist remote shared fog reveal:`, err);
        } finally {
          const cur = this._remoteRevealQueues.get(queueKey);
          if (cur) {
            cur.running = null;
            if (!cur.polygons.length) {
              this._remoteRevealQueues.delete(queueKey);
            } else {
              cur.running = run();
            }
          }
        }
      };
      q.running = run();
    }
    return q.running;
  }

  async _drainRemoteSharedRevealQueue(queueKey, sceneId, targetLevelId) {
    const MAX_REMOTE_CHUNKS_PER_BATCH = 64;
    while (true) {
      const q = this._remoteRevealQueues.get(queueKey);
      if (!q || !q.polygons.length) break;
      const batchPolys = q.polygons.splice(0, 64);

      const targetScene = game.scenes?.get?.(sceneId);
      if (
        !targetScene ||
        !targetScene.tokenVision ||
        targetScene.flags?.[MODULE_ID]?.chunkedFog === false ||
        getSceneFogMode(targetScene) !== getFogModes().SHARED
      ) {
        q.polygons.length = 0;
        break;
      }
      const resetAtBefore = Number(targetScene.flags?.[MODULE_ID]?.fogResetAt?.[targetLevelId]) || 0;
      // If activeGM switched to this exact (sceneId, targetLevelId), apply locally instead of racing with stale flags
      if (this.enabled && this.sceneId === sceneId && this.levelId === targetLevelId) {
        this._applyPolygons(batchPolys.slice(0, 64), { target: "shared", markDirty: true, maxChunks: MAX_REMOTE_CHUNKS_PER_BATCH });
        continue;
      }
      const existingMap = targetScene.flags?.[MODULE_ID]?.sharedFog?.[targetLevelId] || {};
      const pad = Math.max(0, Number(targetScene.padding) || 0);
      const totalW = Number(targetScene.dimensions?.width) || ((targetScene.width || 100000) * (1 + pad * 2));
      const totalH = Number(targetScene.dimensions?.height) || ((targetScene.height || 100000) * (1 + pad * 2));
      const maxCx = Math.max(0, Math.ceil(totalW / CHUNK_WORLD_PX));
      const maxCy = Math.max(0, Math.ceil(totalH / CHUNK_WORLD_PX));

      const polysByChunk = new Map();
      const polyLim = Math.min(batchPolys.length, 64);
      for (let pi = 0; pi < polyLim; pi++) {
        const pts = batchPolys[pi];
        if (!Array.isArray(pts) || pts.length < 6 || pts.length > 4096) continue;
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        let valid = true;
        for (let i = 0; i < pts.length; i += 2) {
          const px = pts[i], py = pts[i + 1];
          if (!Number.isFinite(px) || !Number.isFinite(py)) { valid = false; break; }
          if (px < minX) minX = px;
          if (px > maxX) maxX = px;
          if (py < minY) minY = py;
          if (py > maxY) maxY = py;
        }
        if (!valid || !Number.isFinite(minX)) continue;
        const rawCx0 = Math.floor(minX / CHUNK_WORLD_PX);
        const rawCy0 = Math.floor(minY / CHUNK_WORLD_PX);
        const rawCx1 = Math.floor(maxX / CHUNK_WORLD_PX);
        const rawCy1 = Math.floor(maxY / CHUNK_WORLD_PX);
        if (rawCx1 < 0 || rawCy1 < 0 || rawCx0 > maxCx || rawCy0 > maxCy) continue;
        const cx0 = Math.max(0, Math.min(maxCx, rawCx0));
        const cy0 = Math.max(0, Math.min(maxCy, rawCy0));
        const cx1 = Math.max(0, Math.min(maxCx, rawCx1));
        const cy1 = Math.max(0, Math.min(maxCy, rawCy1));
        let hitCap = false;
        for (let cy = cy0; cy <= cy1 && !hitCap; cy++) {
          for (let cx = cx0; cx <= cx1; cx++) {
            const ck = `${cx}_${cy}`;
            if (!polysByChunk.has(ck) && polysByChunk.size >= MAX_REMOTE_CHUNKS_PER_BATCH) {
              hitCap = true;
              break;
            }
            let arr = polysByChunk.get(ck);
            if (!arr) { arr = []; polysByChunk.set(ck, arr); }
            arr.push(pts);
          }
        }
      }
      if (!polysByChunk.size) continue;

      const scale = CHUNK_TEX_PX / CHUNK_WORLD_PX;
      const update = {};
      let aborted = false;
      for (const [ck, polys] of polysByChunk) {
        const [cx, cy] = ck.split("_").map(Number);
        const c = document.createElement("canvas");
        c.width = CHUNK_TEX_PX;
        c.height = CHUNK_TEX_PX;
        const ctx = c.getContext("2d", { alpha: true });
        const prevUrl = existingMap[ck];
        if (typeof prevUrl === "string" && prevUrl.startsWith("data:image/")) {
          await new Promise((resolve) => {
            const img = new Image();
            img.onload = () => { try { ctx.drawImage(img, 0, 0, CHUNK_TEX_PX, CHUNK_TEX_PX); } catch {} resolve(); };
            img.onerror = resolve;
            img.src = prevUrl;
          });
        }
        // Re-check reset & mode after async image decode so cleared fog can NEVER be resurrected
        const resetAtNow = Number(targetScene.flags?.[MODULE_ID]?.fogResetAt?.[targetLevelId]) || 0;
        if (resetAtNow > resetAtBefore || getSceneFogMode(targetScene) !== getFogModes().SHARED) {
          aborted = true;
          break;
        }
        const ox = cx * CHUNK_WORLD_PX;
        const oy = cy * CHUNK_WORLD_PX;
        ctx.save();
        ctx.fillStyle = "#ffffff";
        ctx.globalCompositeOperation = "source-over";
        for (const pts of polys) {
          ctx.beginPath();
          ctx.moveTo((pts[0] - ox) * scale, (pts[1] - oy) * scale);
          for (let i = 2; i < pts.length; i += 2) {
            ctx.lineTo((pts[i] - ox) * scale, (pts[i + 1] - oy) * scale);
          }
          ctx.closePath();
          ctx.fill();
        }
        ctx.restore();
        update[`flags.${MODULE_ID}.sharedFog.${targetLevelId}.${ck}`] = encodeCanvas(c);
      }
      if (aborted) {
        q.polygons.length = 0;
        break;
      }
      // Final check: if GM switched to this level while decoding, route through live local chunks instead of clobbering
      if (this.enabled && this.sceneId === sceneId && this.levelId === targetLevelId) {
        this._applyPolygons(batchPolys.slice(0, 64), { target: "shared", markDirty: true, maxChunks: MAX_REMOTE_CHUNKS_PER_BATCH });
        continue;
      }
      if (Object.keys(update).length) {
        try {
          await targetScene.update(update);
        } catch (err) {
          console.warn(`${MODULE_ID} | Failed to update remote shared fog:`, err);
        }
      }
    }
  }

  onSceneFogFlagsChanged(scene, sharedFogChanges, userId = null) {
    if (!this.enabled || !this.isSharedMode) return;
    if (this._isSavingShared(this.levelId, this._fogGen) && (!userId || userId === game.user?.id)) return;
    if (sharedFogChanges === null) {
      this._clearAllSharedChunksLocal();
      return;
    }
    if (!sharedFogChanges || typeof sharedFogChanges !== "object") return;
    if (`-=${this.levelId}` in sharedFogChanges || sharedFogChanges[this.levelId] === null) {
      this._clearAllSharedChunksLocal();
      return;
    }
    const levelPatch = sharedFogChanges[this.levelId];
    if (!levelPatch || typeof levelPatch !== "object") return;
    const fromOtherGM = Boolean(game.user?.isGM && userId && userId !== game.user.id);
    if (fromOtherGM && this._dirtyShared.size > 0) {
      // Preserve locally painted dirty chunks by merging instead of blindly clobbering another GM's concurrent edits
      const cleanPatch = {};
      const dirtyPatch = {};
      for (const [k, v] of Object.entries(levelPatch)) {
        const ck = k.startsWith("-=") ? k.slice(2) : k;
        if (this._dirtyShared.has(ck) && !k.startsWith("-=") && v !== null) {
          dirtyPatch[k] = v;
        } else {
          cleanPatch[k] = v;
        }
      }
      if (Object.keys(cleanPatch).length) {
        this._mergeChunkMap(cleanPatch, { intoShared: true, replace: true, reapplyVision: false });
      }
      if (Object.keys(dirtyPatch).length) {
        this._mergeChunkMap(dirtyPatch, { intoShared: true, replace: false, reapplyVision: false });
      }
      return;
    }
    // Always replace with authoritative GM sharedFog so fogBrush erasures take effect cleanly;
    // for non-GM clients, re-apply current active vision on top after decode so live steps don't snap back.
    this._mergeChunkMap(levelPatch, { intoShared: true, replace: true, reapplyVision: !game.user?.isGM });
  }

  onSceneFogResetChanged(scene, fogResetAtChanges) {
    if (!this.enabled || !fogResetAtChanges || typeof fogResetAtChanges !== "object") return;
    const nextResetAt = Number(fogResetAtChanges[this.levelId]) || 0;
    if (nextResetAt > this._lastHandledResetAt) {
      this._lastHandledResetAt = nextResetAt;
      this.reset({ broadcast: false, persist: false, allLevels: false, clearOwnFlags: true });
    }
  }

  _markBrushSeen(id) {
    if (!id) return;
    this._seenBrushIds.add(id);
    while (this._seenBrushIds.size > 64) {
      const oldest = this._seenBrushIds.values().next().value;
      this._seenBrushIds.delete(oldest);
    }
  }

  onSceneFogBrushChanged(scene, brushPayload) {
    if (!this.enabled || !brushPayload || typeof brushPayload !== "object") return;
    if (!brushPayload.id || this._seenBrushIds.has(brushPayload.id)) return;
    this._markBrushSeen(brushPayload.id);
    const fullBrush = scene?.flags?.[MODULE_ID]?.fogBrush;
    const levelId = brushPayload.levelId ?? fullBrush?.levelId;
    const strokes = Array.isArray(brushPayload.strokes) ? brushPayload.strokes : fullBrush?.strokes;
    if (levelId && levelId !== this.levelId) return;
    if (!Array.isArray(strokes) || !strokes.length) return;
    const shouldPersist = !this.isSharedMode;
    this._applyBrushStrokes(strokes, { markDirty: shouldPersist });
    if (!shouldPersist) this._scheduleLocalCacheSave();
  }

  _clearAllSharedChunksLocal() {
    this._fogGen++;
    this._chunkLoadSeq.clear();
    this._pendingChunkLoads.clear();
    for (const [key, chunk] of Array.from(this.chunks.entries())) {
      if (chunk.hasPrivate && chunk.sharedCtx) {
        chunk.sharedCtx.clearRect(0, 0, CHUNK_TEX_PX, CHUNK_TEX_PX);
        this._recompositeChunk(chunk);
        chunk.encodedUrl = null;
        chunk._alphaCache = null;
        chunk.texture.baseTexture.update();
      } else {
        this._destroyChunkEntry(chunk);
        this.chunks.delete(key);
      }
    }
  }

  _destroyChunkEntry(chunk) {
    if (!chunk) return;
    try { chunk.sprite?.parent?.removeChild(chunk.sprite); } catch {}
    if (chunk.sprite && !chunk.sprite.destroyed) {
      try { chunk.sprite.destroy(); } catch {}
    }
    if (chunk.texture && !chunk.texture.destroyed) {
      try { chunk.texture.destroy(true); } catch {}
    }
    if (chunk.canvas) { chunk.canvas.width = 0; chunk.canvas.height = 0; }
    if (chunk.sharedCanvas) { chunk.sharedCanvas.width = 0; chunk.sharedCanvas.height = 0; }
    if (chunk.privateCanvas) { chunk.privateCanvas.width = 0; chunk.privateCanvas.height = 0; }
  }

  // ===== Persistence (Server Flags + Fast Local Cache) =====

  _scheduleSave() {
    if (this._saveTimer !== null) clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.saveNow();
    }, FOG_SAVE_DEBOUNCE_MS);
  }

  _scheduleLocalCacheSave(delayMs = 1500) {
    this._localCacheDirty = true;
    if (this._localCacheTimer !== null) return;
    this._localCacheTimer = setTimeout(() => {
      this._localCacheTimer = null;
      if (this.enabled) this._saveLocalCacheOnly();
    }, delayMs);
  }

  _saveLocalCacheOnly() {
    // In SHARED mode, authoritative fog lives in scene flags; never pollute private localStorage cache or waste quota
    if (this.isSharedMode || !this._storageKey || this._pendingChunkLoads.size > 0) return;
    try {
      const scene = game.scenes?.get?.(this.sceneId) ?? (canvas?.scene?.id === this.sceneId ? canvas.scene : null);
      const resetId = scene?.flags?.[MODULE_ID]?.fogResetId?.[this.levelId] || "";
      const chunks = {};
      for (const [key, chunk] of this.chunks) {
        if (!chunk.encodedUrl) chunk.encodedUrl = encodeCanvas(chunk.canvas);
        chunks[key] = chunk.encodedUrl;
      }
      localStorage.setItem(this._storageKey, JSON.stringify({ savedAt: Date.now(), resetId, chunks }));
      this._localCacheDirty = false;
    } catch (err) {
      // Remove stale cache key on QuotaExceededError so outdated fog never resurfaces
      if (err?.name === "QuotaExceededError") {
        try { localStorage.removeItem(this._storageKey); } catch {}
      }
    }
  }

  async saveNow() {
    if (!this.enabled || (!this._dirtyShared.size && !this._dirtyPrivate.size)) return;
    // Capture scene/level/chunks synchronously BEFORE any await so unmount()/mount() cannot race or corrupt another level!
    const sceneId = this.sceneId;
    const levelId = this.levelId;
    const isSharedMode = this.isSharedMode;
    const scene = game.scenes?.get?.(sceneId) ?? (canvas?.scene?.id === sceneId ? canvas.scene : null);
    if (!scene || !sceneId || !levelId) return;

    const sharedKeys = [];
    for (const key of Array.from(this._dirtyShared)) {
      if ((this._pendingChunkLoads.get(key) || 0) > 0) continue;
      sharedKeys.push(key);
      this._dirtyShared.delete(key);
    }
    const privateKeys = [];
    for (const key of Array.from(this._dirtyPrivate)) {
      if ((this._pendingChunkLoads.get(key) || 0) > 0) continue;
      privateKeys.push(key);
      this._dirtyPrivate.delete(key);
    }
    if (!sharedKeys.length && !privateKeys.length) return;

    // 1. Pre-encode both server payloads synchronously while chunks are still live
    const emptyToPrune = new Set();
    let sharedUpdate = null;
    if (isSharedMode && sharedKeys.length && game.user?.isGM) {
      const update = {};
      for (const key of sharedKeys) {
        const chunk = this.chunks.get(key);
        if (!chunk) {
          update[`flags.${MODULE_ID}.sharedFog.${levelId}.-=${key}`] = null;
          continue;
        }
        const srcCanvas = chunk.sharedCanvas || chunk.canvas;
        const srcCtx = chunk.sharedCtx || chunk.ctx;
        if (isCanvasEmpty(srcCtx)) {
          update[`flags.${MODULE_ID}.sharedFog.${levelId}.-=${key}`] = null;
          if (!chunk.hasPrivate || (chunk.privateCtx && isCanvasEmpty(chunk.privateCtx))) emptyToPrune.add(key);
        } else {
          const url = (srcCanvas === chunk.canvas && chunk.encodedUrl)
            ? chunk.encodedUrl
            : encodeCanvas(srcCanvas);
          if (srcCanvas === chunk.canvas) chunk.encodedUrl = url;
          update[`flags.${MODULE_ID}.sharedFog.${levelId}.${key}`] = url;
        }
      }
      if (Object.keys(update).length) sharedUpdate = update;
    }

    let privateUpdate = null;
    if (privateKeys.length && game.user) {
      const update = {};
      for (const key of privateKeys) {
        const chunk = this.chunks.get(key);
        if (!chunk) {
          update[`flags.${MODULE_ID}.fog.${sceneId}.${levelId}.-=${key}`] = null;
          continue;
        }
        const privCanvas = (isSharedMode && chunk.privateCanvas) ? chunk.privateCanvas : chunk.canvas;
        const privCtx = (isSharedMode && chunk.privateCtx) ? chunk.privateCtx : chunk.ctx;
        if (isCanvasEmpty(privCtx)) {
          update[`flags.${MODULE_ID}.fog.${sceneId}.${levelId}.-=${key}`] = null;
          if (!isSharedMode || !chunk.sharedCtx || isCanvasEmpty(chunk.sharedCtx)) emptyToPrune.add(key);
        } else {
          const url = (privCanvas === chunk.canvas && chunk.encodedUrl)
            ? chunk.encodedUrl
            : encodeCanvas(privCanvas);
          if (privCanvas === chunk.canvas) chunk.encodedUrl = url;
          update[`flags.${MODULE_ID}.fog.${sceneId}.${levelId}.${key}`] = url;
        }
      }
      if (Object.keys(update).length) {
        update[`flags.${MODULE_ID}.fogMeta.${sceneId}.${levelId}`] = {
          resetId: scene?.flags?.[MODULE_ID]?.fogResetId?.[levelId] || "",
          savedAt: Date.now()
        };
        privateUpdate = update;
      }
    }

    for (const key of emptyToPrune) {
      const chunk = this.chunks.get(key);
      if (chunk && isCanvasEmpty(chunk.ctx)) {
        this._destroyChunkEntry(chunk);
        this.chunks.delete(key);
      }
    }

    // 2. Fast local cache update (after pruning empty chunks so they don't persist in localStorage)
    this._saveLocalCacheOnly();

    // 3. Persist to server asynchronously with per-mount-generation re-entrancy guard & retry-on-failure requeue
    if (sharedUpdate) {
      const saveGen = this._fogGen;
      this._incSavingShared(levelId, saveGen);
      try {
        await scene.update(sharedUpdate);
      } catch (err) {
        console.warn(`${MODULE_ID} | Failed to persist shared chunked fog:`, err);
        if (this.enabled && this.sceneId === sceneId && this.levelId === levelId) {
          for (const key of sharedKeys) this._dirtyShared.add(key);
          this._scheduleSave();
        }
      } finally {
        this._decSavingShared(levelId, saveGen);
      }
    }

    if (privateUpdate && game.user) {
      try {
        await game.user.update(privateUpdate);
      } catch (err) {
        console.warn(`${MODULE_ID} | Failed to persist personal chunked fog:`, err);
        if (this.enabled && this.sceneId === sceneId && this.levelId === levelId) {
          for (const key of privateKeys) this._dirtyPrivate.add(key);
          this._scheduleSave();
        }
      }
    }
  }

  _mergeChunkMap(mapObj, { intoShared = false, intoPrivate = false, replace = false, reapplyVision = false } = {}) {
    if (!mapObj || typeof mapObj !== "object") return;
    const mountSceneId = this.sceneId;
    const mountLevelId = this.levelId;
    const gen = this._fogGen;
    let anyDeleted = false;

    for (const [rawKey, dataUrl] of Object.entries(mapObj)) {
      const isDeletion = rawKey.startsWith("-=") || dataUrl === null;
      const key = rawKey.startsWith("-=") ? rawKey.slice(2) : rawKey;
      const [cxStr, cyStr] = key.split("_");
      const cx = Number(cxStr), cy = Number(cyStr);
      if (!Number.isInteger(cx) || !Number.isInteger(cy)) continue;

      const seqKey = `${intoPrivate ? "priv" : "shared"}:${key}`;
      const seq = (this._chunkLoadSeq.get(seqKey) || 0) + 1;
      this._chunkLoadSeq.set(seqKey, seq);

      if (isDeletion) {
        const existing = this.chunks.get(key);
        if (!existing) continue;
        anyDeleted = true;
        if (intoShared && existing.hasPrivate && existing.sharedCtx) {
          existing.sharedCtx.clearRect(0, 0, CHUNK_TEX_PX, CHUNK_TEX_PX);
          this._recompositeChunk(existing);
          existing.encodedUrl = null;
          existing._alphaCache = null;
          existing.texture.baseTexture.update();
        } else {
          this._destroyChunkEntry(existing);
          this.chunks.delete(key);
        }
        this._localCacheDirty = true;
        continue;
      }

      if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/")) continue;

      this._pendingChunkLoads.set(key, (this._pendingChunkLoads.get(key) || 0) + 1);
      let settled = false;
      const finishPending = () => {
        if (settled) return;
        settled = true;
        if (gen !== this._fogGen) return;
        const rem = (this._pendingChunkLoads.get(key) || 1) - 1;
        if (rem <= 0) {
          this._pendingChunkLoads.delete(key);
          if (this.enabled && (this._dirtyShared.has(key) || this._dirtyPrivate.has(key))) {
            this._scheduleSave();
          }
        } else {
          this._pendingChunkLoads.set(key, rem);
        }
      };

      const img = new Image();
      img.onload = () => {
        if (
          !this.enabled ||
          !this.container ||
          gen !== this._fogGen ||
          this._chunkLoadSeq.get(seqKey) !== seq ||
          this.sceneId !== mountSceneId ||
          this.levelId !== mountLevelId
        ) {
          finishPending();
          return;
        }
        const existedBefore = this.chunks.has(key);
        const chunk = this._getOrCreateChunk(cx, cy);
        let canPreserveEncodedUrl = false;
        if (intoPrivate && this.isSharedMode && game.user?.isGM) {
          this._ensurePrivateCopy(chunk);
          if (replace) chunk.privateCtx.clearRect(0, 0, CHUNK_TEX_PX, CHUNK_TEX_PX);
          chunk.privateCtx.drawImage(img, 0, 0, CHUNK_TEX_PX, CHUNK_TEX_PX);
          this._recompositeChunk(chunk);
        } else {
          if (replace) {
            if (intoShared && chunk.sharedCtx) {
              chunk.sharedCtx.clearRect(0, 0, CHUNK_TEX_PX, CHUNK_TEX_PX);
              chunk.sharedCtx.drawImage(img, 0, 0, CHUNK_TEX_PX, CHUNK_TEX_PX);
              if (chunk.hasPrivate && chunk.privateCanvas) {
                this._recompositeChunk(chunk);
              } else {
                chunk.ctx.clearRect(0, 0, CHUNK_TEX_PX, CHUNK_TEX_PX);
                chunk.ctx.drawImage(img, 0, 0, CHUNK_TEX_PX, CHUNK_TEX_PX);
                canPreserveEncodedUrl = true;
              }
            } else {
              chunk.ctx.clearRect(0, 0, CHUNK_TEX_PX, CHUNK_TEX_PX);
              chunk.ctx.drawImage(img, 0, 0, CHUNK_TEX_PX, CHUNK_TEX_PX);
              canPreserveEncodedUrl = true;
            }
          } else {
            chunk.ctx.drawImage(img, 0, 0, CHUNK_TEX_PX, CHUNK_TEX_PX);
            if (intoShared && chunk.sharedCtx) {
              chunk.sharedCtx.drawImage(img, 0, 0, CHUNK_TEX_PX, CHUNK_TEX_PX);
            }
            if (!existedBefore) canPreserveEncodedUrl = true;
          }
        }
        chunk.encodedUrl = canPreserveEncodedUrl ? dataUrl : null;
        chunk._alphaCache = null;
        chunk.texture.baseTexture.update();
        this.updateViewportCulling();
        this._emitExploredEvent();
        finishPending();
        if (reapplyVision && this.enabled && this._fogGen === gen && this.sceneId === mountSceneId && this.levelId === mountLevelId) {
          this._lastPolySigs.clear();
          this.revealFromActiveVision({ broadcast: false });
        }
      };
      img.onerror = finishPending;
      img.src = dataUrl;
    }
    if (anyDeleted && reapplyVision && this.enabled && this._fogGen === gen && this.sceneId === mountSceneId && this.levelId === mountLevelId) {
      this._lastPolySigs.clear();
      this.revealFromActiveVision({ broadcast: false });
    }
  }

  _loadPersistedFog(scene) {
    const sharedFromScene = scene?.flags?.[MODULE_ID]?.sharedFog?.[this.levelId];
    let personalFromUser = game.user?.flags?.[MODULE_ID]?.fog?.[this.sceneId]?.[this.levelId];
    const resetAt = Number(scene?.flags?.[MODULE_ID]?.fogResetAt?.[this.levelId]) || 0;
    const sceneResetId = scene?.flags?.[MODULE_ID]?.fogResetId?.[this.levelId] || "";

    // Discard stale user-flag exploration written before the latest GM fog reset (e.g. Assistant GM or in-flight race).
    // Prefer exact sceneResetId comparison (immune to GM vs player clock skew); missing fogMeta on a reset scene is treated as stale.
    if (personalFromUser && (sceneResetId || resetAt > 0)) {
      const meta = game.user?.flags?.[MODULE_ID]?.fogMeta?.[this.sceneId]?.[this.levelId];
      const isStale = sceneResetId
        ? (!meta || meta.resetId !== sceneResetId)
        : (resetAt > 0 && (Number(meta?.savedAt) || 0) < resetAt);
      if (isStale) {
        personalFromUser = null;
        game.user?.update?.({
          [`flags.${MODULE_ID}.fog.${this.sceneId}.-=${this.levelId}`]: null,
          [`flags.${MODULE_ID}.fogMeta.${this.sceneId}.-=${this.levelId}`]: null
        })?.catch?.(() => {});
      }
    }

    if (this.isSharedMode) {
      if (sharedFromScene) {
        this._mergeChunkMap(sharedFromScene, { intoShared: true });
      }
      if (game.user?.isGM && personalFromUser) {
        this._mergeChunkMap(personalFromUser, { intoPrivate: true });
      }
    } else {
      if (personalFromUser) {
        this._mergeChunkMap(personalFromUser, { intoPrivate: true });
      }
      // Fallback to localStorage cache if user flags were not saved yet (respecting GM fogResetId / fogResetAt)
      if (!personalFromUser && this._storageKey) {
        try {
          const raw = localStorage.getItem(this._storageKey);
          if (raw) {
            const parsed = JSON.parse(raw);
            const isWrapped = parsed && typeof parsed === "object" && "chunks" in parsed && typeof parsed.chunks === "object";
            const savedAt = isWrapped ? (Number(parsed.savedAt) || 0) : 0;
            const cachedResetId = isWrapped ? (parsed.resetId || "") : "";
            const chunkMap = isWrapped ? parsed.chunks : parsed;
            const cacheStale = sceneResetId
              ? (cachedResetId !== sceneResetId)
              : (resetAt > 0 && savedAt < resetAt);
            if (cacheStale) {
              localStorage.removeItem(this._storageKey);
            } else if (chunkMap) {
              this._mergeChunkMap(chunkMap, { intoPrivate: true });
            }
          }
        } catch {}
      }
    }
  }

  async reset({ broadcast = true, persist = true, allLevels = false, clearOwnFlags = false } = {}) {
    if (this._saveTimer !== null) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    if (this._localCacheTimer !== null) {
      clearTimeout(this._localCacheTimer);
      this._localCacheTimer = null;
    }
    if (this._brushFlushTimer !== null) {
      clearTimeout(this._brushFlushTimer);
      this._brushFlushTimer = null;
    }
    this._brushPendingStrokes = [];
    this._fogGen++;
    this._chunkLoadSeq.clear();
    this._pendingChunkLoads.clear();
    this._dirtyShared.clear();
    this._dirtyPrivate.clear();
    this._localCacheDirty = false;
    this._lastPolySigs.clear();
    if (this.sceneId) {
      if (allLevels) {
        const prefix = `${this.sceneId}::`;
        for (const qk of Array.from(this._remoteRevealQueues.keys())) {
          if (qk.startsWith(prefix)) this._remoteRevealQueues.delete(qk);
        }
      } else if (this.levelId) {
        this._remoteRevealQueues.delete(`${this.sceneId}::${this.levelId}`);
      }
    }

    for (const chunk of this.chunks.values()) {
      this._destroyChunkEntry(chunk);
    }
    this.chunks.clear();
    this._chunksRev = (this._chunksRev || 0) + 1;
    this._lastCullRev = -1;
    this._lastCullSize = -1;
    this._emitExploredEvent();

    if (this._storageKey) {
      try { localStorage.removeItem(this._storageKey); } catch {}
    }

    const sceneId = this.sceneId;
    const levelId = this.levelId;
    if (clearOwnFlags && sceneId) {
      const userFog = game.user?.flags?.[MODULE_ID]?.fog?.[sceneId];
      const userMeta = game.user?.flags?.[MODULE_ID]?.fogMeta?.[sceneId];
      if (allLevels) {
        if (userFog || userMeta) {
          try {
            await game.user.update({
              [`flags.${MODULE_ID}.fog.-=${sceneId}`]: null,
              [`flags.${MODULE_ID}.fogMeta.-=${sceneId}`]: null
            });
          } catch {}
        }
      } else if (levelId && (userFog?.[levelId] || userMeta?.[levelId])) {
        try {
          await game.user.update({
            [`flags.${MODULE_ID}.fog.${sceneId}.-=${levelId}`]: null,
            [`flags.${MODULE_ID}.fogMeta.${sceneId}.-=${levelId}`]: null
          });
        } catch {}
      }
    }
    if (persist && sceneId && levelId) {
      const scene = game.scenes?.get?.(sceneId) ?? (canvas?.scene?.id === sceneId ? canvas.scene : null);
      const targetLevelIds = new Set([levelId]);
      if (allLevels && scene) {
        for (const lvl of scene.levels || []) {
          if (lvl?.id) targetLevelIds.add(lvl.id);
        }
        const sharedMap = scene.flags?.[MODULE_ID]?.sharedFog;
        if (sharedMap && typeof sharedMap === "object") {
          for (const lid of Object.keys(sharedMap)) targetLevelIds.add(lid);
        }
      }
      if (game.user?.isGM && scene) {
        const resetAt = Date.now();
        this._lastHandledResetAt = resetAt;
        const scenePatch = {};
        for (const lid of targetLevelIds) {
          scenePatch[`flags.${MODULE_ID}.fogResetAt.${lid}`] = resetAt;
          scenePatch[`flags.${MODULE_ID}.fogResetId.${lid}`] = foundry.utils.randomID();
          if (scene.flags?.[MODULE_ID]?.sharedFog?.[lid]) {
            scenePatch[`flags.${MODULE_ID}.sharedFog.-=${lid}`] = null;
          }
        }
        const resetGen = this._fogGen;
        this._incSavingShared(levelId, resetGen);
        try {
          await scene.update(scenePatch);
        } catch (err) {
          console.warn(`${MODULE_ID} | Failed to clear shared fog flags:`, err);
        } finally {
          this._decSavingShared(levelId, resetGen);
        }
      }
      if (game.user?.isGM && game.users) {
        // Clear per-user INDIVIDUAL / GM-private fog flags across all users (online & offline) so F5 never revives reset fog
        const updates = [];
        for (const u of game.users) {
          const uFog = u?.flags?.[MODULE_ID]?.fog?.[sceneId];
          if (!uFog) continue;
          const patch = { _id: u.id };
          let any = false;
          if (allLevels) {
            patch[`flags.${MODULE_ID}.fog.-=${sceneId}`] = null;
            patch[`flags.${MODULE_ID}.fogMeta.-=${sceneId}`] = null;
            any = true;
          } else if (uFog[levelId]) {
            patch[`flags.${MODULE_ID}.fog.${sceneId}.-=${levelId}`] = null;
            patch[`flags.${MODULE_ID}.fogMeta.${sceneId}.-=${levelId}`] = null;
            any = true;
          }
          if (any) updates.push(patch);
        }
        if (updates.length) {
          try {
            if (typeof User?.updateDocuments === "function") {
              await User.updateDocuments(updates);
            } else {
              for (const patch of updates) {
                const u = game.users.get?.(patch._id);
                if (!u) continue;
                const { _id, ...rest } = patch;
                await u.update(rest);
              }
            }
          } catch (err) {
            // Assistant GM may be denied updating other users; clear own flags and rely on fogResetId guard on clients
            console.warn(`${MODULE_ID} | Failed to clear user fog flags:`, err);
            if (game.user?.flags?.[MODULE_ID]?.fog?.[sceneId]) {
              try {
                const ownPatch = allLevels
                  ? { [`flags.${MODULE_ID}.fog.-=${sceneId}`]: null, [`flags.${MODULE_ID}.fogMeta.-=${sceneId}`]: null }
                  : { [`flags.${MODULE_ID}.fog.${sceneId}.-=${levelId}`]: null, [`flags.${MODULE_ID}.fogMeta.${sceneId}.-=${levelId}`]: null };
                await game.user.update(ownPatch);
              } catch {}
            }
          }
        }
      } else if (game.user?.flags?.[MODULE_ID]?.fog?.[sceneId]?.[levelId]) {
        try {
          await game.user.update({
            [`flags.${MODULE_ID}.fog.${sceneId}.-=${levelId}`]: null,
            [`flags.${MODULE_ID}.fogMeta.${sceneId}.-=${levelId}`]: null
          });
        } catch (err) {
          console.warn(`${MODULE_ID} | Failed to clear user fog flags:`, err);
        }
      }
    }

    if (this.enabled && this.sceneId === sceneId && this.levelId === levelId) {
      this.revealFromActiveVision({ broadcast: this.isSharedMode && !game.user?.isGM });
    }
  }

  // ===== Public GM Fog Brush API (UI tool lives in Showstopper integration) =====

  brushStamp(x, y, radiusPx = 600, { erase = false, broadcast = true } = {}) {
    if (!this.enabled || !game.user?.isGM) return false;
    const stroke = [Math.round(x), Math.round(y), Math.round(radiusPx), erase ? 1 : 0];
    this._applyBrushStrokes([stroke], { markDirty: true });
    if (broadcast) {
      this._queueBrushStrokeBroadcast(stroke);
    }
    return true;
  }

  applyBrushStrokes(strokes, { markDirty = true, broadcast = false } = {}) {
    if (!this.enabled || !Array.isArray(strokes) || !strokes.length) return false;
    this._applyBrushStrokes(strokes, { markDirty });
    if (broadcast && game.user?.isGM) {
      for (let i = 0; i < strokes.length; i++) {
        this._queueBrushStrokeBroadcast(strokes[i]);
      }
    }
    return true;
  }

  flushBrushBroadcast() {
    this._flushBrushBroadcast();
  }

  _queueBrushStrokeBroadcast(stroke) {
    this._brushPendingStrokes.push(stroke);
    if (this._brushFlushTimer !== null) return;
    this._brushFlushTimer = setTimeout(() => {
      this._flushBrushBroadcast();
    }, BRUSH_FLAG_FLUSH_MS);
  }

  _flushBrushBroadcast() {
    if (this._brushFlushTimer !== null) {
      clearTimeout(this._brushFlushTimer);
      this._brushFlushTimer = null;
    }
    if (!this._brushPendingStrokes.length || !this.sceneId || !game.user?.isGM) return;
    const scene = game.scenes?.get?.(this.sceneId) ?? (canvas?.scene?.id === this.sceneId ? canvas.scene : null);
    if (!scene) {
      this._brushPendingStrokes = [];
      return;
    }
    const strokes = this._brushPendingStrokes.splice(0);
    const id = foundry.utils.randomID();
    this._markBrushSeen(id);
    scene.update({
      [`flags.${MODULE_ID}.fogBrush`]: {
        id,
        levelId: this.levelId,
        strokes
      }
    }).catch(err => {
      console.warn(`${MODULE_ID} | Failed to broadcast GM fog brush via scene flags:`, err);
    });
  }

  unmount() {
    this._flushBrushBroadcast();

    if (this.enabled) {
      // Flush server save (which also updates localStorage once) or local cache only if chunks actually changed
      if (this._dirtyShared.size || this._dirtyPrivate.size) {
        this.saveNow().catch(() => {});
      } else if (this._localCacheDirty || this._localCacheTimer !== null) {
        this._saveLocalCacheOnly();
      }
    }
    this._localCacheDirty = false;

    if (this._saveTimer !== null) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    if (this._localCacheTimer !== null) {
      clearTimeout(this._localCacheTimer);
      this._localCacheTimer = null;
    }

    this._removeNativePatches();

    this._fogGen++;
    this._chunkLoadSeq.clear();
    this._pendingChunkLoads.clear();
    this._seenBrushIds.clear();
    this.enabled = false;
    this.mode = 0;
    this._dirtyShared.clear();
    this._dirtyPrivate.clear();
    this._localCacheDirty = false;
    this._lastPolySigs.clear();
    this._clearSharedFogVisionSources();
    if (this.sceneId && this.levelId) {
      this._remoteRevealQueues.delete(`${this.sceneId}::${this.levelId}`);
    }

    for (const chunk of this.chunks.values()) {
      this._destroyChunkEntry(chunk);
    }
    this.chunks.clear();
    this._chunksRev = (this._chunksRev || 0) + 1;
    this._lastCullRev = -1;
    this._lastCullSize = -1;

    if (this.container) {
      try { this.container.parent?.removeChild(this.container); } catch {}
      if (!this.container.destroyed) {
        try { this.container.destroy({ children: true }); } catch {}
      }
      this.container = null;
    }

    this.sceneId = null;
    this.levelId = null;
    this._storageKey = null;
  }

  _clearSharedFogVisionSources() {
    for (const entry of this._sharedFogVisionSources.values()) {
      try { entry.source?.destroy?.(); } catch {}
    }
    this._sharedFogVisionSources.clear();
  }
}
