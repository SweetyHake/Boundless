import { MODULE_ID } from "./utils.mjs";
import {
  PERF_CONFIG,
  perfStats,
  isPrimePerfActive,
  wrapFoundryMethod,
  wrapPathMethod
} from "./perf-patcher.mjs";

/**
 * Boundless GPU Render Optimizer (Foundry VTT v14 / PIXI 7).
 * Focused, proven rendering optimizations active on all scenes:
 *  1. Batched sprite rendering for WallsLayer (replaces 2 PIXI.Graphics/wall with a shared atlas).
 *  2. Batched sprite bg/border for ControlIcon & DoorControl + pre-blurred shadow sprite for D&D 5e map pins.
 *  3. Token UI layer render batching with built-in viewport frustum culling.
 *  4. Token 3-slice resource bars & status effect background sprite batching.
 *  5. Configurable lighting effects filter resolution scaling & optional UI backdrop blur toggle.
 *
 * Automatically yields overlapping GPU patches when `fvtt-perf-optim` (Prime Performance) is active.
 */

let _gpuInstalled = false;
let _uiAtlas = null;

// ---------------------------------------------------------------------------
// 1. Shared Pre-baked UI Atlas (Wall endpoints, ControlIcon/DoorControl, MapPin shadow, 3-slice bars)
// ---------------------------------------------------------------------------

function getUiAtlas() {
  if (_uiAtlas && _uiAtlas.base && !_uiAtlas.base.destroyed) return _uiAtlas;
  if (typeof document === "undefined" || !globalThis.PIXI) return null;

  const canvasEl = document.createElement("canvas");
  canvasEl.width = 512;
  canvasEl.height = 384;
  const ctx = canvasEl.getContext("2d");
  if (!ctx) return null;

  ctx.clearRect(0, 0, 512, 384);

  // (A1) Wall Endpoint circle (normal cr = 3*lw -> outer 3.5*lw, inner 2.5*lw => 20/28 = 5/7) at (24, 0, 64, 64)
  ctx.save();
  ctx.translate(56, 32);
  ctx.beginPath();
  ctx.arc(0, 0, 28, 0, Math.PI * 2);
  ctx.fillStyle = "rgba(0,0,0,1)";
  ctx.fill();
  ctx.beginPath();
  ctx.arc(0, 0, 20, 0, Math.PI * 2);
  ctx.fillStyle = "rgba(255,255,255,1)";
  ctx.fill();
  ctx.restore();

  // (A2) Wall Endpoint circle (hover cr = 4*lw -> outer 4.5*lw, inner 3.5*lw => 21/27 = 7/9) at (24, 304, 64, 64)
  ctx.save();
  ctx.translate(56, 336);
  ctx.beginPath();
  ctx.arc(0, 0, 27, 0, Math.PI * 2);
  ctx.fillStyle = "rgba(0,0,0,1)";
  ctx.fill();
  ctx.beginPath();
  ctx.arc(0, 0, 21, 0, Math.PI * 2);
  ctx.fillStyle = "rgba(255,255,255,1)";
  ctx.fill();
  ctx.restore();

  const roundedRectPath = (x, y, w, h, r) => {
    const rr = Math.min(r, w * 0.5, h * 0.5);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  };

  // (B) ControlIcon Background at (104, 0, 92, 92) — 2x of 46x46 canvas (3px pad + 40x40 rect, r=5)
  roundedRectPath(110, 6, 80, 80, 10);
  ctx.fillStyle = "rgba(255,255,255,1)";
  ctx.fill();

  // (C) ControlIcon Border at (204, 0, 92, 92) — 2x of Foundry ControlIcon._refresh
  roundedRectPath(209, 5, 82, 82, 11);
  ctx.lineWidth = 4;
  ctx.strokeStyle = "rgba(0,0,0,1)";
  ctx.stroke();
  ctx.lineWidth = 2;
  ctx.strokeStyle = "rgba(255,255,255,1)";
  ctx.stroke();

  // (D) DoorControl Background at (304, 0, 92, 92) — 2x of 46x46 canvas (1px pad + 44x44 rect, r=5)
  roundedRectPath(306, 2, 88, 88, 10);
  ctx.fillStyle = "rgba(255,255,255,1)";
  ctx.fill();

  // (E) DoorControl Border at (404, 0, 92, 92) — 2x of Foundry DoorControl.draw (44x44, r=5, lw=1*s)
  roundedRectPath(406, 2, 88, 88, 10);
  ctx.lineWidth = 2;
  ctx.strokeStyle = "rgba(255,255,255,1)";
  ctx.stroke();

  // (F) Soft blurred drop-shadow circle at (0, 104, 128, 128) (replaces per-pin PIXI.BlurFilter(16) FBO pass on D&D 5e MapLocation pins)
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 104, 128, 128);
  ctx.clip();
  try { ctx.filter = "blur(7px)"; } catch {}
  ctx.fillStyle = "rgba(255,255,255,0.65)";
  ctx.beginPath();
  ctx.arc(64, 168, 30, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // (G) 3-slice Token Resource Bar Background capsule at (0, 240, 48, 18) — 2x of 9*s height
  ctx.save();
  roundedRectPath(1, 241, 46, 16, 6);
  ctx.fillStyle = "rgba(0,0,0,0.5)";
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = "rgba(0,0,0,1)";
  ctx.stroke();
  ctx.restore();

  // (H) 3-slice Token Resource Bar Fill capsule at (64, 240, 48, 18) + stroke overlay at (128, 240, 48, 18)
  ctx.save();
  roundedRectPath(65, 241, 46, 16, 4);
  ctx.fillStyle = "rgba(255,255,255,1)";
  ctx.fill();
  ctx.restore();

  ctx.save();
  roundedRectPath(129, 241, 46, 16, 4);
  ctx.lineWidth = 2;
  ctx.strokeStyle = "rgba(0,0,0,1)";
  ctx.stroke();
  ctx.restore();

  // (I) Status Effect Icon Background tile at (0, 272, 38, 38) — 2x of 19x19
  ctx.save();
  roundedRectPath(1, 273, 36, 36, 4);
  ctx.fillStyle = "rgba(0,0,0,0.40)";
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = "rgba(0,0,0,1)";
  ctx.stroke();
  ctx.restore();

  const base = PIXI.BaseTexture.from(canvasEl, {
    scaleMode: PIXI.SCALE_MODES.LINEAR,
    mipmap: PIXI.MIPMAP_MODES.OFF
  });

  _uiAtlas = {
    base,
    wallDot: new PIXI.Texture(base, new PIXI.Rectangle(24, 0, 64, 64)),
    wallDotHover: new PIXI.Texture(base, new PIXI.Rectangle(24, 304, 64, 64)),
    iconBg: new PIXI.Texture(base, new PIXI.Rectangle(104, 0, 92, 92)),
    iconBorder: new PIXI.Texture(base, new PIXI.Rectangle(204, 0, 92, 92)),
    doorBg: new PIXI.Texture(base, new PIXI.Rectangle(304, 0, 92, 92)),
    doorBorder: new PIXI.Texture(base, new PIXI.Rectangle(404, 0, 92, 92)),
    softShadowCircle: new PIXI.Texture(base, new PIXI.Rectangle(0, 104, 128, 128)),
    barBgL: new PIXI.Texture(base, new PIXI.Rectangle(0, 240, 8, 18)),
    barBgM: new PIXI.Texture(base, new PIXI.Rectangle(12, 240, 24, 18)),
    barBgR: new PIXI.Texture(base, new PIXI.Rectangle(40, 240, 8, 18)),
    barFillL: new PIXI.Texture(base, new PIXI.Rectangle(64, 240, 8, 18)),
    barFillM: new PIXI.Texture(base, new PIXI.Rectangle(76, 240, 24, 18)),
    barFillR: new PIXI.Texture(base, new PIXI.Rectangle(104, 240, 8, 18)),
    barStrokeL: new PIXI.Texture(base, new PIXI.Rectangle(128, 240, 8, 18)),
    barStrokeM: new PIXI.Texture(base, new PIXI.Rectangle(140, 240, 24, 18)),
    barStrokeR: new PIXI.Texture(base, new PIXI.Rectangle(168, 240, 8, 18)),
    effectBg: new PIXI.Texture(base, new PIXI.Rectangle(0, 272, 38, 38))
  };
  return _uiAtlas;
}

// ---------------------------------------------------------------------------
// 2. Wall Graphics -> Batched Sprites
// ---------------------------------------------------------------------------

function makeLineHitPolygon(x0, y0, x1, y1, halfWidth) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len = Math.hypot(dx, dy);
  if (len < 1e-4) {
    return new PIXI.Rectangle(x0 - halfWidth, y0 - halfWidth, halfWidth * 2, halfWidth * 2);
  }
  const nx = (-dy / len) * halfWidth;
  const ny = (dx / len) * halfWidth;
  return new PIXI.Polygon([
    x0 + nx, y0 + ny,
    x1 + nx, y1 + ny,
    x1 - nx, y1 - ny,
    x0 - nx, y0 - ny
  ]);
}

function makeEndpointsHitArea(x0, y0, x1, y1, r) {
  const r2 = r * r;
  return {
    contains(x, y) {
      const dx0 = x - x0;
      const dy0 = y - y0;
      if (dx0 * dx0 + dy0 * dy0 <= r2) return true;
      const dx1 = x - x1;
      const dy1 = y - y1;
      return dx1 * dx1 + dy1 * dy1 <= r2;
    }
  };
}

function getWallLineWidth() {
  return 2 * (globalThis.canvas?.dimensions?.uiScale || 1);
}

function patchWallSprites() {
  const okLine = wrapFoundryMethod("Wall", "_refreshLine", function (wrapped) {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfWallSprites) {
      if (this._blLineBg) this._blLineBg.visible = false;
      if (this._blLineSprite) this._blLineSprite.visible = false;
      if (this.line) this.line.hitArea = null;
      return wrapped();
    }
    if (!globalThis.PIXI?.Texture?.WHITE || !this.line || this.line.destroyed) return wrapped();

    const c = this.document?.c;
    if (!c || c.length < 4) return wrapped();
    const wc = this._getWallColor();
    const lw = getWallLineWidth();

    if (this.line.geometry?.graphicsData?.length) this.line.clear();
    let bg = this._blLineBg;
    if (!bg || bg.destroyed) {
      bg = new PIXI.Sprite(PIXI.Texture.WHITE);
      bg.anchor.set(0, 0.5);
      bg.eventMode = "none";
      bg.tint = 0x000000;
      this._blLineBg = bg;
      this.line.addChild(bg);
    } else if (bg.parent !== this.line) {
      this.line.addChild(bg);
    }
    let sp = this._blLineSprite;
    if (!sp || sp.destroyed) {
      sp = new PIXI.Sprite(PIXI.Texture.WHITE);
      sp.anchor.set(0, 0.5);
      sp.eventMode = "none";
      this._blLineSprite = sp;
      this.line.addChild(sp);
    } else if (sp.parent !== this.line) {
      this.line.addChild(sp);
    }

    const dx = c[2] - c[0];
    const dy = c[3] - c[1];
    const len = Math.hypot(dx, dy);
    const vis = len > 0.1;
    const rot = Math.atan2(dy, dx);
    bg.visible = vis;
    bg.position.set(c[0], c[1]);
    bg.rotation = rot;
    bg.width = len;
    bg.height = lw * 3;
    sp.visible = vis;
    sp.position.set(c[0], c[1]);
    sp.rotation = rot;
    sp.width = len;
    sp.height = lw;
    sp.tint = wc;

    const hitPad = Math.max(6, lw * 2);
    const hitChanged = !this.line.hitArea ||
      this._blHitX0 !== c[0] || this._blHitY0 !== c[1] ||
      this._blHitX1 !== c[2] || this._blHitY1 !== c[3] ||
      this._blHitPad !== hitPad;
    if (hitChanged) {
      this._blHitX0 = c[0]; this._blHitY0 = c[1];
      this._blHitX1 = c[2]; this._blHitY1 = c[3];
      this._blHitPad = hitPad;
      this.line.hitArea = makeLineHitPolygon(c[0], c[1], c[2], c[3], hitPad);
    }
    if (this.doorControl) this.doorControl.reposition();
    if (hitChanged) {
      globalThis.foundry?.canvas?.interaction?.MouseInteractionManager?.emulateMoveEvent?.();
    }

    if (this.directionIcon) {
      this.directionIcon.position.set((c[0] + c[2]) * 0.5, (c[1] + c[3]) * 0.5);
      this.directionIcon.tint = wc;
    }
    perfStats.wallSpritesUpdated++;
  }, { key: "gpu:wallRefreshLine", type: "MIXED" });

  const okEnd = wrapFoundryMethod("Wall", "_refreshEndpoints", function (wrapped) {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfWallSprites) {
      if (this._blEndA) this._blEndA.visible = false;
      if (this._blEndB) this._blEndB.visible = false;
      if (this.endpoints) this.endpoints.hitArea = null;
      return wrapped();
    }
    const atlas = getUiAtlas();
    if (!atlas || !this.endpoints || this.endpoints.destroyed) return wrapped();

    const c = this.coords || this.document?.c;
    if (!c || c.length < 4) return wrapped();
    const wc = this._getWallColor();
    const lw = getWallLineWidth();
    const isLarge = Boolean(this.hover || this.layer?.highlightObjects);
    const cr = isLarge ? lw * 4 : lw * 3;
    const dotTex = isLarge ? atlas.wallDotHover : atlas.wallDot;
    const dia = (cr + lw * 0.5) * 2 * (32 / (isLarge ? 27 : 28));

    if (this.endpoints.geometry?.graphicsData?.length) this.endpoints.clear();
    if (!this._blEndA || this._blEndA.destroyed) {
      this._blEndA = new PIXI.Sprite(dotTex);
      this._blEndA.anchor.set(0.5);
      this._blEndA.eventMode = "none";
      this.endpoints.addChild(this._blEndA);
    } else {
      if (this._blEndA.parent !== this.endpoints) this.endpoints.addChild(this._blEndA);
      if (this._blEndA.texture !== dotTex) this._blEndA.texture = dotTex;
    }
    if (!this._blEndB || this._blEndB.destroyed) {
      this._blEndB = new PIXI.Sprite(dotTex);
      this._blEndB.anchor.set(0.5);
      this._blEndB.eventMode = "none";
      this.endpoints.addChild(this._blEndB);
    } else {
      if (this._blEndB.parent !== this.endpoints) this.endpoints.addChild(this._blEndB);
      if (this._blEndB.texture !== dotTex) this._blEndB.texture = dotTex;
    }

    this._blEndA.visible = true;
    this._blEndA.position.set(c[0], c[1]);
    this._blEndA.width = this._blEndA.height = dia;
    this._blEndA.tint = wc;

    this._blEndB.visible = true;
    this._blEndB.position.set(c[2], c[3]);
    this._blEndB.width = this._blEndB.height = dia;
    this._blEndB.tint = wc;

    const endR = cr + lw;
    if (!this.endpoints.hitArea || this._blEndX0 !== c[0] || this._blEndY0 !== c[1] || this._blEndX1 !== c[2] || this._blEndY1 !== c[3] || this._blEndR !== endR) {
      this._blEndX0 = c[0]; this._blEndY0 = c[1];
      this._blEndX1 = c[2]; this._blEndY1 = c[3];
      this._blEndR = endR;
      this.endpoints.hitArea = makeEndpointsHitArea(c[0], c[1], c[2], c[3], endR);
    }
  }, { key: "gpu:wallRefreshEndpoints", type: "MIXED" });

  return [Boolean(okLine), Boolean(okEnd)];
}

export function isBatchableWall(w) {
  if (!w || w.destroyed || w._mask || (w.filters && w.filters.length)) return false;
  const line = w.line;
  const endpoints = w.endpoints;
  if (!line || line.destroyed || line._mask || (line.filters && line.filters.length)) return false;
  if (line.geometry?.graphicsData?.length) return false;
  if (!endpoints || endpoints.destroyed || endpoints._mask || (endpoints.filters && endpoints.filters.length)) return false;
  if (endpoints.geometry?.graphicsData?.length) return false;

  const wKids = w.children;
  if (wKids) {
    for (let i = 0; i < wKids.length; i++) {
      const c = wKids[i];
      if (!c || c.destroyed || !c.visible || !c.renderable || c.worldAlpha <= 0) continue;
      if (c !== line && c !== endpoints && c !== w.directionIcon) return false;
    }
  }
  const lKids = line.children;
  if (lKids) {
    for (let i = 0; i < lKids.length; i++) {
      const c = lKids[i];
      if (!c || c.destroyed || !c.visible || !c.renderable || c.worldAlpha <= 0) continue;
      if (c !== w._blLineBg && c !== w._blLineSprite) return false;
    }
  }
  const eKids = endpoints.children;
  if (eKids) {
    for (let i = 0; i < eKids.length; i++) {
      const c = eKids[i];
      if (!c || c.destroyed || !c.visible || !c.renderable || c.worldAlpha <= 0) continue;
      if (c !== w._blEndA && c !== w._blEndB) return false;
    }
  }
  return Boolean(w._blLineBg || w._blLineSprite || w._blEndA || w._blEndB);
}

function renderBatchedWallPasses(renderer, walls) {
  const n = walls.length;
  if (n === 0) return;

  // Pass 1: black outlines (PIXI.Texture.WHITE)
  for (let i = 0; i < n; i++) {
    const w = walls[i];
    const line = w.line;
    if (line.visible && line.renderable && line.worldAlpha > 0) {
      renderChildSafe(w._blLineBg, renderer);
    }
  }
  // Pass 2: colored wall strokes (PIXI.Texture.WHITE)
  for (let i = 0; i < n; i++) {
    const w = walls[i];
    const line = w.line;
    if (line.visible && line.renderable && line.worldAlpha > 0) {
      renderChildSafe(w._blLineSprite, renderer);
    }
  }
  // Pass 3: endpoint dots (shared UI atlas texture)
  for (let i = 0; i < n; i++) {
    const w = walls[i];
    const ep = w.endpoints;
    if (ep.visible && ep.renderable && ep.worldAlpha > 0) {
      renderChildSafe(w._blEndA, renderer);
      renderChildSafe(w._blEndB, renderer);
    }
  }
  // Pass 4: optional one-way wall direction icons
  for (let i = 0; i < n; i++) {
    renderChildSafe(walls[i].directionIcon, renderer);
  }
}

let _wallsBatcherHandle = null;
let _wallsBatcherObjects = null;

function detachWallsBatcher() {
  if (_wallsBatcherHandle) {
    _wallsBatcherHandle.unregister();
    _wallsBatcherHandle = null;
  }
  _wallsBatcherObjects = null;
}

export function attachWallsBatcher() {
  const objects = globalThis.canvas?.walls?.objects;
  if (!objects) return false;
  if (_wallsBatcherObjects === objects && _wallsBatcherHandle?.isActive?.()) return true;
  detachWallsBatcher();

  const batchWalls = [];

  const handle = wrapPathMethod("canvas.walls.objects.render", function (wrapped, renderer) {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfWallSprites || isPrimePerfActive()) {
      return wrapped(renderer);
    }
    if (!this.visible || this.worldAlpha <= 0 || !this.renderable) return;
    if (this._mask || (this.filters && this.filters.length) || this.cullable) {
      return wrapped(renderer);
    }

    const kids = this.children;
    const count = kids.length;
    if (count < 16) return wrapped(renderer);
    if (this.sortableChildren && this.sortDirty) this.sortChildren();

    const wallsHi = Boolean(globalThis.canvas?.walls?.highlightObjects);
    const vp = (!wallsHi && PERF_CONFIG.perfAutoCulling && isMainScreenRender(renderer))
      ? getStageViewportWorldRect(140)
      : null;

    batchWalls.length = 0;
    for (let i = 0; i < count; i++) {
      const w = kids[i];
      if (!w || w.destroyed || !w.visible || !w.renderable || w.worldAlpha <= 0) continue;

      if (vp && !w.controlled && !w.hover && !w.isPreview) {
        const c = w.document?.c;
        if (c && c.length >= 4) {
          const minX = c[0] < c[2] ? c[0] : c[2];
          const maxX = c[0] > c[2] ? c[0] : c[2];
          const minY = c[1] < c[3] ? c[1] : c[3];
          const maxY = c[1] > c[3] ? c[1] : c[3];
          if (maxX < vp.minX || minX > vp.maxX || maxY < vp.minY || minY > vp.maxY) {
            perfStats.wallsCulledRender++;
            continue;
          }
        }
      }

      if (isBatchableWall(w)) {
        batchWalls.push(w);
      } else {
        if (batchWalls.length > 0) {
          renderBatchedWallPasses(renderer, batchWalls);
          batchWalls.length = 0;
        }
        w.render(renderer);
      }
    }

    if (batchWalls.length > 0) {
      renderBatchedWallPasses(renderer, batchWalls);
      batchWalls.length = 0;
    }
    perfStats.wallsBatchedFrames++;
  }, { key: "gpu:wallsBatcher", type: "MIXED", perfMode: "FAST" });

  if (handle) {
    _wallsBatcherHandle = handle;
    _wallsBatcherObjects = objects;
    return true;
  }
  return false;
}

export function hasRenderableSequencerContent(node, depth = 0) {
  if (!node || depth > 8 || node.destroyed || !node.visible || !node.renderable || node.worldAlpha <= 0) {
    return false;
  }
  if (node.geometry?.graphicsData?.length > 0) return true;
  if (node.texture !== undefined && node.texture !== null) return true;
  if (node.shader) return true;
  const kids = node.children;
  if (Array.isArray(kids) && kids.length > 0) {
    for (let i = 0; i < kids.length; i++) {
      if (hasRenderableSequencerContent(kids[i], depth + 1)) return true;
    }
  }
  return false;
}

let _seqEmptyPatched = false;
export function patchSequencerEmptyLayer() {
  if (_seqEmptyPatched) return true;
  const layerCls = globalThis.CONFIG?.Canvas?.layers?.sequencerInterfaceLayer?.layerClass;
  if (!layerCls?.prototype?.render) return false;
  const reg = wrapPathMethod(
    "CONFIG.Canvas.layers.sequencerInterfaceLayer.layerClass.prototype.render",
    function (wrapped, renderer) {
      if (PERF_CONFIG.perfEnabled && !hasRenderableSequencerContent(this)) {
        perfStats.sequencerEmptySkipped++;
        return;
      }
      return wrapped(renderer);
    },
    { key: "gpu:sequencerEmptySkip", type: "MIXED", perfMode: "FAST" }
  );
  if (!reg) return false;
  _seqEmptyPatched = true;
  return true;
}

export function _resetSequencerPatchForTests() {
  _seqEmptyPatched = false;
}

let _cursorCullerHandle = null;
let _cursorCullerTarget = null;

function detachCursorCuller() {
  if (_cursorCullerHandle) {
    _cursorCullerHandle.unregister();
    _cursorCullerHandle = null;
  }
  _cursorCullerTarget = null;
}

export function attachCursorCuller() {
  const cursors = globalThis.canvas?.controls?.cursors;
  if (!cursors) return false;
  if (_cursorCullerTarget === cursors && _cursorCullerHandle?.isActive?.()) return true;
  detachCursorCuller();

  const handle = wrapPathMethod("canvas.controls.cursors.render", function (wrapped, renderer) {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfAutoCulling || !isMainScreenRender(renderer)) {
      return wrapped(renderer);
    }
    if (!this.visible || this.worldAlpha <= 0 || !this.renderable) return;
    if (this._mask || (this.filters && this.filters.length) || this.cullable) {
      return wrapped(renderer);
    }
    const kids = this.children;
    if (!kids || kids.length === 0) return;
    const screen = renderer?.screen;
    if (!screen || !Number.isFinite(screen.width) || !Number.isFinite(screen.height)) {
      return wrapped(renderer);
    }
    const pad = 220;
    const minX = -pad;
    const minY = -pad;
    const maxX = screen.width + pad;
    const maxY = screen.height + pad;
    if (this.sortableChildren && this.sortDirty) this.sortChildren();

    for (let i = 0; i < kids.length; i++) {
      const cur = kids[i];
      if (!cur || cur.destroyed || !cur.visible || !cur.renderable || cur.worldAlpha <= 0) continue;
      // Cursor#updateTransform writes screen-space coordinates into `cur.position` (`cur.x`, `cur.y`).
      const cx = Number(cur.x);
      const cy = Number(cur.y);
      if (Number.isFinite(cx) && Number.isFinite(cy) && (cx < minX || cx > maxX || cy < minY || cy > maxY)) {
        perfStats.cursorsCulledRender++;
        continue;
      }
      cur.render(renderer);
    }
  }, { key: "gpu:cursorCuller", type: "MIXED", perfMode: "FAST" });

  if (handle) {
    _cursorCullerHandle = handle;
    _cursorCullerTarget = cursors;
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 3. ControlIcon, DoorControl & D&D 5e MapLocation Pin Shadow Sprites
// ---------------------------------------------------------------------------

function syncGraphicsChildTint(gfx, sprite) {
  if (!gfx || !sprite || sprite.destroyed) return;
  sprite.tint = gfx.tint;
}

function patchControlIcons() {
  const ControlIconCls = globalThis.foundry?.canvas?.containers?.ControlIcon ?? globalThis.ControlIcon;
  const okRefresh = wrapFoundryMethod("ControlIcon", "_refresh", function (wrapped) {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfControlIconCache || isPrimePerfActive()) {
      if (this._blBgSprite) this._blBgSprite.visible = false;
      if (this._blBorderSprite) this._blBorderSprite.visible = false;
      return wrapped();
    }
    const atlas = getUiAtlas();
    if (!atlas || !this.bg || !this.border) return wrapped();

    wrapped();

    const s = globalThis.canvas?.dimensions?.uiScale || 1;
    const size = this.size || 0;
    const isExactStandard = (!ControlIconCls || this.constructor === ControlIconCls)
      && Math.abs(size - 40 * s) <= 0.5
      && this.bg.geometry?.graphicsData?.length === 1
      && (globalThis.PIXI?.SHAPES?.RREC === undefined || this.bg.geometry.graphicsData[0]?.shape?.type === PIXI.SHAPES.RREC);
    if (!isExactStandard) {
      if (this._blBgSprite) this._blBgSprite.visible = false;
      if (this._blBorderSprite) this._blBorderSprite.visible = false;
      return;
    }

    const pad = 3 * s;
    const spSize = 46 * s;

    this.bg.clear();
    let bgSp = this._blBgSprite;
    if (!bgSp || bgSp.destroyed) {
      bgSp = new PIXI.Sprite(atlas.iconBg);
      bgSp.eventMode = "none";
      this._blBgSprite = bgSp;
      this.bg.addChild(bgSp);
    } else if (bgSp.parent !== this.bg) {
      this.bg.addChild(bgSp);
    }
    bgSp.visible = true;
    bgSp.position.set(-pad, -pad);
    bgSp.width = spSize;
    bgSp.height = spSize;
    bgSp.tint = this.bg.tint;

    this.border.clear();
    let bdSp = this._blBorderSprite;
    if (!bdSp || bdSp.destroyed) {
      bdSp = new PIXI.Sprite(atlas.iconBorder);
      bdSp.eventMode = "none";
      this._blBorderSprite = bdSp;
      this.border.addChild(bdSp);
    } else if (bdSp.parent !== this.border) {
      this.border.addChild(bdSp);
    }
    bdSp.visible = true;
    bdSp.position.set(-pad, -pad);
    bdSp.width = spSize;
    bdSp.height = spSize;
    bdSp.tint = this.border.tint;

    perfStats.controlIconsBatched++;
  }, { key: "gpu:controlIconRefresh", type: "WRAPPER" });

  const okRender = wrapFoundryMethod("ControlIcon", "render", function () {
    if (this._blBgSprite?.visible) syncGraphicsChildTint(this.bg, this._blBgSprite);
    if (this._blBorderSprite?.visible) syncGraphicsChildTint(this.border, this._blBorderSprite);
  }, { key: "gpu:controlIconTintSync", type: "LISTENER", perfMode: "FAST" });

  const okClear = wrapFoundryMethod("ControlIcon", "_clear", function () {
    if (this._blBgSprite) this._blBgSprite.visible = false;
    if (this._blBorderSprite) this._blBorderSprite.visible = false;
    if (this._blShadowSp) this._blShadowSp.visible = false;
  }, { key: "gpu:controlIconClear", type: "LISTENER" });

  return [Boolean(okRefresh), Boolean(okRender), Boolean(okClear)];
}

function patchDoorControls() {
  const okDraw = wrapFoundryMethod("DoorControl", "draw", async function (wrapped, ...args) {
    const res = await wrapped(...args);
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfControlIconCache || isPrimePerfActive()) {
      if (this._blDoorBg) this._blDoorBg.visible = false;
      if (this._blDoorBorder) this._blDoorBorder.visible = false;
      return res;
    }
    const atlas = getUiAtlas();
    if (!atlas || !this.bg || !this.border || this.destroyed) return res;

    const s = globalThis.canvas?.dimensions?.uiScale || 1;
    const x = -3 * s;
    const y = -3 * s;
    const sz = 46 * s;

    this.bg.clear();
    let bgSp = this._blDoorBg;
    if (!bgSp || bgSp.destroyed) {
      bgSp = new PIXI.Sprite(atlas.doorBg);
      bgSp.eventMode = "none";
      this._blDoorBg = bgSp;
      this.bg.addChild(bgSp);
    } else if (bgSp.parent !== this.bg) {
      this.bg.addChild(bgSp);
    }
    bgSp.visible = true;
    bgSp.position.set(x, y);
    bgSp.width = sz;
    bgSp.height = sz;
    bgSp.tint = 0x000000;

    this.border.clear();
    let bdSp = this._blDoorBorder;
    if (!bdSp || bdSp.destroyed) {
      bdSp = new PIXI.Sprite(atlas.doorBorder);
      bdSp.eventMode = "none";
      this._blDoorBorder = bdSp;
      this.border.addChild(bdSp);
    } else if (bdSp.parent !== this.border) {
      this.border.addChild(bdSp);
    }
    bdSp.visible = true;
    bdSp.position.set(x, y);
    bdSp.width = sz;
    bdSp.height = sz;
    bdSp.tint = 0xFF5500;
    bdSp.alpha = 0.8;

    perfStats.controlIconsBatched++;
    return res;
  }, { key: "gpu:doorControlDraw", type: "WRAPPER" });

  return Boolean(okDraw);
}

let _mapLocPatched = false;
function patchDnd5eMapLocationIcons() {
  if (_mapLocPatched) return true;
  const MapLoc = globalThis.dnd5e?.canvas?.MapLocationControlIcon;
  if (!MapLoc?.prototype?._refresh) return false;

  // Minimal shadow-only optimization: removes per-pin PIXI.BlurFilter(16) FBO pass
  // while leaving all pin geometry (extrude, bg, border, text) untouched by dnd5e.
  const reg = wrapPathMethod("dnd5e.canvas.MapLocationControlIcon.prototype._refresh", function (wrapped) {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfControlIconCache || isPrimePerfActive()) {
      if (this._blShadowSp) this._blShadowSp.visible = false;
      if (this.shadow && this._blOrigShadowFilters !== undefined) {
        this.shadow.filters = this._blOrigShadowFilters;
      }
      return wrapped();
    }
    const atlas = getUiAtlas();
    if (!atlas || !this.shadow) return wrapped();

    wrapped();

    const r = this.radius || (this.size || 40) / 2;
    const style = this.style || {};
    if (this._blOrigShadowFilters === undefined) {
      this._blOrigShadowFilters = this.shadow.filters;
    }
    this.shadow.filters = null;
    this.shadow.clear();
    let shSp = this._blShadowSp;
    if (!shSp || shSp.destroyed) {
      shSp = new PIXI.Sprite(atlas.softShadowCircle);
      shSp.anchor.set(0.5);
      shSp.eventMode = "none";
      this._blShadowSp = shSp;
      this.shadow.addChild(shSp);
    } else if (shSp.parent !== this.shadow) {
      this.shadow.addChild(shSp);
    }
    shSp.visible = true;
    shSp.position.set(r + 8, r + 8);
    shSp.width = shSp.height = (r + 10) * (128 / 30);
    shSp.tint = style.shadowColor ?? 0x000000;
    perfStats.controlIconsBatched++;
  }, { key: "gpu:dnd5eMapLocationShadow", type: "WRAPPER" });

  if (!reg) return false;
  _mapLocPatched = true;
  return true;
}

// ---------------------------------------------------------------------------
// 4. Token UI Render Batching + Viewport Frustum Culling
// ---------------------------------------------------------------------------

const _vpWorldRect = { minX: 0, maxX: 0, minY: 0, maxY: 0 };

function getStageViewportWorldRect(padWorld = 240) {
  const stage = globalThis.canvas?.stage;
  const renderer = globalThis.canvas?.app?.renderer;
  if (!stage?.worldTransform || !renderer?.screen) return null;
  const wt = stage.worldTransform;
  const a = Number.isFinite(wt.a) ? wt.a : 1;
  const b = Number.isFinite(wt.b) ? wt.b : 0;
  const c = Number.isFinite(wt.c) ? wt.c : 0;
  const d = Number.isFinite(wt.d) ? wt.d : 1;
  const tx = Number.isFinite(wt.tx) ? wt.tx : 0;
  const ty = Number.isFinite(wt.ty) ? wt.ty : 0;
  const scr = renderer.screen;
  const sx0 = scr.x, sx1 = scr.x + scr.width;
  const sy0 = scr.y, sy1 = scr.y + scr.height;

  if (b === 0 && c === 0) {
    if (Math.abs(a) < 1e-6 || Math.abs(d) < 1e-6) return null;
    const invA = 1 / a;
    const invD = 1 / d;
    const wx0 = (sx0 - tx) * invA;
    const wx1 = (sx1 - tx) * invA;
    const wy0 = (sy0 - ty) * invD;
    const wy1 = (sy1 - ty) * invD;
    _vpWorldRect.minX = (wx0 < wx1 ? wx0 : wx1) - padWorld;
    _vpWorldRect.maxX = (wx0 > wx1 ? wx0 : wx1) + padWorld;
    _vpWorldRect.minY = (wy0 < wy1 ? wy0 : wy1) - padWorld;
    _vpWorldRect.maxY = (wy0 > wy1 ? wy0 : wy1) + padWorld;
    return _vpWorldRect;
  }

  const det = a * d - b * c;
  if (Math.abs(det) < 1e-6) return null;
  const invDet = 1 / det;
  const dx0 = sx0 - tx, dx1 = sx1 - tx;
  const dy0 = sy0 - ty, dy1 = sy1 - ty;
  const x00 = (d * dx0 - c * dy0) * invDet, y00 = (-b * dx0 + a * dy0) * invDet;
  const x10 = (d * dx1 - c * dy0) * invDet, y10 = (-b * dx1 + a * dy0) * invDet;
  const x01 = (d * dx0 - c * dy1) * invDet, y01 = (-b * dx0 + a * dy1) * invDet;
  const x11 = (d * dx1 - c * dy1) * invDet, y11 = (-b * dx1 + a * dy1) * invDet;
  _vpWorldRect.minX = Math.min(x00, x10, x01, x11) - padWorld;
  _vpWorldRect.maxX = Math.max(x00, x10, x01, x11) + padWorld;
  _vpWorldRect.minY = Math.min(y00, y10, y01, y11) - padWorld;
  _vpWorldRect.maxY = Math.max(y00, y10, y01, y11) + padWorld;
  return _vpWorldRect;
}

function renderChildSafe(child, renderer) {
  if (!child || child.destroyed || !child.visible || !child.renderable || child.worldAlpha <= 0) return;
  child.render(renderer);
}

export function isStandardTokenChild(t, c) {
  return (
    c === t.turnMarker ||
    c === t.border ||
    c === t.voidMesh ||
    c === t.detectionFilterMesh ||
    c === t.bars ||
    c === t.effects ||
    c === t.targetArrows ||
    c === t.targetPips ||
    c === t.nameplate ||
    c === t.tooltip ||
    c === t.levelIndicator
  );
}

const TP_TURN = 1 << 0;
const TP_BORDER_LOW = 1 << 1;
const TP_VOID = 1 << 2;
const TP_DET = 1 << 3;
const TP_BARS = 1 << 4;
const TP_FX_LOW = 1 << 5;
const TP_TARGETS = 1 << 6;
const TP_NAME = 1 << 7;
const TP_TOOLTIP = 1 << 8;
const TP_LVL = 1 << 9;
const TP_CUSTOM = 1 << 10;
const TP_BORDER_HI = 1 << 11;
const TP_FX_HI = 1 << 12;

function isChildRenderable(c) {
  return Boolean(c && !c.destroyed && c.visible && c.renderable && c.worldAlpha > 0);
}

function renderBatchedTokenPasses(renderer, visibleTokens, passMask) {
  const n = visibleTokens.length;
  if (n === 0 || passMask === 0) return;

  if (passMask & TP_TURN) {
    for (let i = 0; i < n; i++) renderChildSafe(visibleTokens[i].turnMarker, renderer);
  }
  if (passMask & TP_BORDER_LOW) {
    for (let i = 0; i < n; i++) {
      const b = visibleTokens[i].border;
      if (b && (b.zIndex ?? 0) <= 0) renderChildSafe(b, renderer);
    }
  }
  if (passMask & TP_VOID) {
    for (let i = 0; i < n; i++) renderChildSafe(visibleTokens[i].voidMesh, renderer);
  }
  if (passMask & TP_DET) {
    for (let i = 0; i < n; i++) renderChildSafe(visibleTokens[i].detectionFilterMesh, renderer);
  }
  if (passMask & TP_BARS) {
    for (let i = 0; i < n; i++) renderChildSafe(visibleTokens[i].bars, renderer);
  }
  if (passMask & TP_FX_LOW) {
    for (let i = 0; i < n; i++) {
      const t = visibleTokens[i];
      const e = t.effects;
      const bZ = t.border?.zIndex ?? 0;
      if (e && !((e.zIndex ?? 0) > bZ && (e.zIndex ?? 0) > 0)) renderChildSafe(e, renderer);
    }
  }
  if (passMask & TP_TARGETS) {
    for (let i = 0; i < n; i++) {
      const t = visibleTokens[i];
      renderChildSafe(t.targetArrows, renderer);
      renderChildSafe(t.targetPips, renderer);
    }
  }
  if (passMask & TP_NAME) {
    for (let i = 0; i < n; i++) renderChildSafe(visibleTokens[i].nameplate, renderer);
  }
  if (passMask & TP_TOOLTIP) {
    for (let i = 0; i < n; i++) renderChildSafe(visibleTokens[i].tooltip, renderer);
  }
  if (passMask & TP_LVL) {
    for (let i = 0; i < n; i++) renderChildSafe(visibleTokens[i].levelIndicator, renderer);
  }
  if (passMask & TP_CUSTOM) {
    for (let i = 0; i < n; i++) {
      const t = visibleTokens[i];
      const tKids = t.children;
      for (let j = 0; j < tKids.length; j++) {
        const c = tKids[j];
        if (isStandardTokenChild(t, c)) continue;
        renderChildSafe(c, renderer);
      }
    }
  }
  if (passMask & TP_BORDER_HI) {
    for (let i = 0; i < n; i++) {
      const b = visibleTokens[i].border;
      if (b && (b.zIndex ?? 0) > 0) renderChildSafe(b, renderer);
    }
  }
  if (passMask & TP_FX_HI) {
    for (let i = 0; i < n; i++) {
      const t = visibleTokens[i];
      const e = t.effects;
      const bZ = t.border?.zIndex ?? 0;
      if (e && (e.zIndex ?? 0) > bZ && (e.zIndex ?? 0) > 0) renderChildSafe(e, renderer);
    }
  }
}

export function isMainScreenRender(renderer) {
  if (!renderer || renderer.renderingToScreen === false || renderer.projection?.transform) return false;
  const fs = renderer.filter?.defaultFilterStack;
  if (fs && fs.length > 1) {
    if (fs[0]?.renderTexture) return false;
    for (let i = 1; i < fs.length; i++) {
      if (fs[i]?.transform) return false;
    }
    return true;
  }
  return !renderer.renderTexture?.current;
}

let _tokenBatcherHandle = null;
let _tokenBatcherObjects = null;

export function detachTokenUiBatcher() {
  if (_tokenBatcherHandle) {
    _tokenBatcherHandle.unregister();
    _tokenBatcherHandle = null;
  }
  _tokenBatcherObjects = null;
}

export function attachTokenUiBatcher() {
  const objects = globalThis.canvas?.tokens?.objects;
  if (!objects) return;
  if (_tokenBatcherObjects === objects && _tokenBatcherHandle?.isActive?.()) return;
  detachTokenUiBatcher();

  const batchTokens = [];

  const handle = wrapPathMethod("canvas.tokens.objects.render", function (wrapped, renderer) {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfTokenUiBatching || isPrimePerfActive()) {
      return wrapped(renderer);
    }
    if (!this.visible || this.worldAlpha <= 0 || !this.renderable) return;
    if (this._mask || (this.filters && this.filters.length) || this.cullable) {
      return wrapped(renderer);
    }

    const kids = this.children;
    const count = kids.length;
    if (count < 4) return wrapped(renderer);
    if (this.sortableChildren && this.sortDirty) this.sortChildren();

    const vp = (PERF_CONFIG.perfAutoCulling && isMainScreenRender(renderer)) ? getStageViewportWorldRect(260) : null;
    batchTokens.length = 0;
    let passMask = 0;

    for (let i = 0; i < count; i++) {
      const tok = kids[i];
      if (!tok || tok.destroyed || !tok.visible || !tok.renderable || tok.worldAlpha <= 0) continue;
      if (tok.sortableChildren && tok.sortDirty) tok.sortChildren();

      let hasCustom = false;
      let hasCustomOrderSensitive = false;
      const tKids = tok.children;
      if (tKids.length > 0) {
        const barsIdx = tok.bars ? tKids.indexOf(tok.bars) : -1;
        const borderZ = tok.border?.zIndex ?? 0;
        for (let j = 0; j < tKids.length; j++) {
          const c = tKids[j];
          if (!c || c.destroyed || !c.visible || !c.renderable || c.worldAlpha <= 0) continue;
          if (!isStandardTokenChild(tok, c)) {
            hasCustom = true;
            const cz = c.zIndex ?? 0;
            if (cz < 0 || cz > borderZ || (barsIdx >= 0 && j < barsIdx)) {
              hasCustomOrderSensitive = true;
              break;
            }
          }
        }
      }

      if (vp && !tok.controlled && !tok.hover && !tok.isPreview) {
        const hasLargeExtension = hasCustom || Boolean(
          tok.turnMarker?.visible ||
          tok._mask ||
          (tok.filters && tok.filters.length) ||
          tok.detectionFilter != null ||
          (tok._detectionLevel !== undefined && tok._detectionLevel < 2)
        );
        if (!hasLargeExtension) {
          const tx = tok.x ?? tok.document?.x ?? 0;
          const ty = tok.y ?? tok.document?.y ?? 0;
          const tw = tok.w || 100;
          const th = tok.h || 100;
          if (tx + tw < vp.minX || tx > vp.maxX || ty + th < vp.minY || ty > vp.maxY) {
            perfStats.tokenCulledUi++;
            continue;
          }
        }
      }

      if (
        tok._mask ||
        (tok.filters && tok.filters.length) ||
        !tok.bars ||
        tok.detectionFilter != null ||
        (tok._detectionLevel !== undefined && tok._detectionLevel < 2) ||
        hasCustomOrderSensitive
      ) {
        if (batchTokens.length > 0) {
          renderBatchedTokenPasses(renderer, batchTokens, passMask);
          batchTokens.length = 0;
          passMask = 0;
        }
        tok.render(renderer);
      } else {
        // Preserve vanilla Z-isolation of Token#voidMesh (ERASE) in both directions:
        // flush the current batch if either the incoming token OR an earlier token in the batch
        // has a renderable voidMesh and their expanded bounds overlap.
        const tokHasVoid = isChildRenderable(tok.voidMesh);
        if (batchTokens.length > 0 && (tokHasVoid || (passMask & TP_VOID) !== 0)) {
          const tx = tok.x ?? tok.document?.x ?? 0;
          const ty = tok.y ?? tok.document?.y ?? 0;
          const tw = tok.w || 100;
          const th = tok.h || 100;
          const texScale = Math.max(
            1,
            Math.abs(Number(tok.document?.texture?.scaleX) || 1),
            Math.abs(Number(tok.document?.texture?.scaleY) || 1),
            tok.document?.ring?.enabled ? (Number(tok.document?.ring?.subject?.scale) || 1) : 1
          );
          const tPad = Math.max(tw, th) * Math.max(0.6, (texScale - 0.5) * 0.75);
          const ax0 = tx - tPad;
          const ay0 = ty - tPad;
          const ax1 = tx + tw + tPad;
          const ay1 = ty + th + tPad;
          let overlapsBatch = false;
          for (let bIdx = 0; bIdx < batchTokens.length; bIdx++) {
            const prev = batchTokens[bIdx];
            if (!tokHasVoid && !isChildRenderable(prev.voidMesh)) continue;
            const px = prev.x ?? prev.document?.x ?? 0;
            const py = prev.y ?? prev.document?.y ?? 0;
            const pw = prev.w || 100;
            const ph = prev.h || 100;
            const pScale = !tokHasVoid ? Math.max(
              1,
              Math.abs(Number(prev.document?.texture?.scaleX) || 1),
              Math.abs(Number(prev.document?.texture?.scaleY) || 1),
              prev.document?.ring?.enabled ? (Number(prev.document?.ring?.subject?.scale) || 1) : 1
            ) : 1;
            const pPad = Math.max(pw, ph) * (tokHasVoid ? 0.45 : Math.max(0.6, (pScale - 0.5) * 0.75));
            if (ax0 < px + pw + pPad && ax1 > px - pPad && ay0 < py + ph + pPad && ay1 > py - pPad) {
              overlapsBatch = true;
              break;
            }
          }
          if (overlapsBatch) {
            renderBatchedTokenPasses(renderer, batchTokens, passMask);
            batchTokens.length = 0;
            passMask = 0;
          }
        }
        batchTokens.push(tok);
        if (isChildRenderable(tok.turnMarker)) passMask |= TP_TURN;
        const b = tok.border;
        const bZ = b?.zIndex ?? 0;
        if (isChildRenderable(b)) passMask |= (bZ > 0 ? TP_BORDER_HI : TP_BORDER_LOW);
        if (isChildRenderable(tok.voidMesh)) passMask |= TP_VOID;
        if (isChildRenderable(tok.detectionFilterMesh)) passMask |= TP_DET;
        if (isChildRenderable(tok.bars)) passMask |= TP_BARS;
        const e = tok.effects;
        if (isChildRenderable(e)) {
          const eZ = e.zIndex ?? 0;
          passMask |= ((eZ > bZ && eZ > 0) ? TP_FX_HI : TP_FX_LOW);
        }
        if (isChildRenderable(tok.targetArrows) || isChildRenderable(tok.targetPips)) passMask |= TP_TARGETS;
        if (isChildRenderable(tok.nameplate)) passMask |= TP_NAME;
        if (isChildRenderable(tok.tooltip)) passMask |= TP_TOOLTIP;
        if (isChildRenderable(tok.levelIndicator)) passMask |= TP_LVL;
        if (hasCustom) passMask |= TP_CUSTOM;
      }
    }

    if (batchTokens.length > 0) {
      renderBatchedTokenPasses(renderer, batchTokens, passMask);
      batchTokens.length = 0;
    }
    perfStats.tokenBatchedFrames++;
  }, { key: "gpu:tokenUiBatcher", type: "MIXED", perfMode: "FAST" });

  if (handle) {
    _tokenBatcherHandle = handle;
    _tokenBatcherObjects = objects;
  }
}

// ---------------------------------------------------------------------------
// 5. Token 3-Slice Resource Bars & Status Effect Background Sprites
// ---------------------------------------------------------------------------

function layoutBar3Slice(sprites, x, y, w, h, tint = 0xffffff, visible = true) {
  const [l, m, r] = sprites;
  if (!visible || w <= 0.5 || h <= 0.5) {
    l.visible = m.visible = r.visible = false;
    return;
  }
  const capW = Math.min(w * 0.5, h * (8 / 18));
  const midW = Math.max(0, w - capW * 2);
  l.visible = true;
  l.position.set(x, y);
  l.width = capW;
  l.height = h;
  l.tint = tint;
  if (midW > 0.25) {
    m.visible = true;
    m.position.set(x + capW, y);
    m.width = midW;
    m.height = h;
    m.tint = tint;
  } else {
    m.visible = false;
  }
  r.visible = true;
  r.position.set(x + w - capW, y);
  r.width = capW;
  r.height = h;
  r.tint = tint;
}

function hideBar3SliceSprites(bar) {
  const g = bar?._blBarSprites;
  if (!g) return;
  for (let i = 0; i < g.all.length; i++) g.all[i].visible = false;
}

function ensureBar3SliceSprites(bar, atlas) {
  if (bar._blBarSprites && !bar._blBarSprites.all[0].destroyed) {
    const all = bar._blBarSprites.all;
    if (all[0].parent !== bar) {
      for (let i = 0; i < all.length; i++) {
        if (!all[i].destroyed && all[i].parent !== bar) bar.addChild(all[i]);
      }
    }
    return bar._blBarSprites;
  }
  const make = (tex) => {
    const sp = new PIXI.Sprite(tex);
    sp.eventMode = "none";
    bar.addChild(sp);
    return sp;
  };
  const bg = [make(atlas.barBgL), make(atlas.barBgM), make(atlas.barBgR)];
  const fill = [make(atlas.barFillL), make(atlas.barFillM), make(atlas.barFillR)];
  const stroke = [make(atlas.barStrokeL), make(atlas.barStrokeM), make(atlas.barStrokeR)];
  bar._blBarSprites = { bg, fill, stroke, all: [...bg, ...fill, ...stroke] };
  return bar._blBarSprites;
}

function drawBatched3SliceBar(tok, number, bar, pct, colorVal) {
  if ((tok.document?.height ?? 1) >= 2) return false;
  const atlas = getUiAtlas();
  if (!atlas || !bar || bar.destroyed) return false;
  if (bar.geometry?.graphicsData?.length) bar.clear();
  const size = tok.document?.getSize?.() ?? { width: tok.w || 100, height: tok.h || 100 };
  const s = globalThis.canvas?.dimensions?.uiScale || 1;
  const bw = size.width;
  const bh = 8 * s;
  const halfS = 0.5 * s;
  const totalH = bh + s;
  const g = ensureBar3SliceSprites(bar, atlas);
  layoutBar3Slice(g.bg, -halfS, -halfS, bw + s, totalH, 0xffffff, true);
  const fillRaw = pct * bw;
  const showFill = fillRaw > 0.5;
  layoutBar3Slice(g.fill, -halfS, -halfS, fillRaw + s, totalH, colorVal, showFill);
  layoutBar3Slice(g.stroke, -halfS, -halfS, fillRaw + s, totalH, 0xffffff, showFill);
  bar.position.set(0, number === 0 ? size.height - bh : 0);
  perfStats.tokenBarsCached++;
  return true;
}

function isBarbrawlActive() {
  return Boolean(globalThis.game?.modules?.get?.("barbrawl")?.active);
}

let _hpBarsPatched = false;
function patchDnd5eHpBars() {
  if (_hpBarsPatched || isBarbrawlActive()) return true;
  if (typeof globalThis.dnd5e?.documents?.Actor5e?.getHPColor !== "function") return false;
  const targetPath = globalThis.dnd5e?.canvas?.Token5e?.prototype?._drawHPBar
    ? "dnd5e.canvas.Token5e.prototype._drawHPBar"
    : (globalThis.CONFIG?.Token?.objectClass?.prototype?._drawHPBar ? "CONFIG.Token.objectClass.prototype._drawHPBar" : null);
  if (!targetPath) return false;
  const reg = wrapPathMethod(targetPath, function (wrapped, number, bar, data, ...rest) {
    const hp = this.actor?.system?.attributes?.hp;
    const rawMax = Number(hp?.max) || 0;
    const effMax = Number(hp?.effectiveMax ?? hp?.max) || 0;
    const hasTemp = Boolean(hp && ((Number(hp.temp) || 0) > 0 || (Number(hp.tempmax) || 0) !== 0 || (rawMax > 0 && effMax !== rawMax)));
    const Actor5e = globalThis.dnd5e?.documents?.Actor5e;
    if (
      !PERF_CONFIG.perfEnabled ||
      !PERF_CONFIG.perfTokenUiBatching ||
      isPrimePerfActive() ||
      isBarbrawlActive() ||
      hasTemp ||
      !bar || bar.destroyed ||
      (bar !== this.bars?.bar1 && bar !== this.bars?.bar2) ||
      !hp || !(effMax > 0) ||
      typeof Actor5e?.getHPColor !== "function"
    ) {
      hideBar3SliceSprites(bar);
      return wrapped(number, bar, data, ...rest);
    }
    const val = Math.max(0, Math.min(effMax, Number(hp.value) || 0));
    const pct = val / effMax;
    const rawCol = Actor5e.getHPColor(val, effMax);
    if (rawCol == null) {
      hideBar3SliceSprites(bar);
      return wrapped(number, bar, data, ...rest);
    }
    const colorVal = typeof rawCol === "number" ? rawCol : rawCol.valueOf();
    if (!Number.isFinite(colorVal) || !drawBatched3SliceBar(this, number, bar, pct, colorVal)) {
      hideBar3SliceSprites(bar);
      return wrapped(number, bar, data, ...rest);
    }
  }, { key: "gpu:dnd5eHpBar", type: "MIXED" });
  if (!reg) return false;
  _hpBarsPatched = true;
  return true;
}

function patchTokenUiSprites() {
  const okDrawBar = isBarbrawlActive()
    ? false
    : wrapFoundryMethod("Token", "_drawBar", function (wrapped, number, bar, data, ...rest) {
        if (
          !PERF_CONFIG.perfEnabled ||
          !PERF_CONFIG.perfTokenUiBatching ||
          isPrimePerfActive() ||
          isBarbrawlActive() ||
          !bar || bar.destroyed ||
          (bar !== this.bars?.bar1 && bar !== this.bars?.bar2) ||
          !data || !Number.isFinite(Number(data.max)) || Number(data.max) <= 0
        ) {
          hideBar3SliceSprites(bar);
          return wrapped(number, bar, data, ...rest);
        }
        if (data.attribute === "attributes.hp" && typeof this._drawHPBar === "function") {
          hideBar3SliceSprites(bar);
          return wrapped(number, bar, data, ...rest);
        }
        const max = Number(data.max);
        const val = Math.max(0, Math.min(max, Number(data.value) || 0));
        const pct = val / max;
        const colors = typeof this._getBarColors === "function" ? this._getBarColors(number, data) : null;
        const ColorCls = globalThis.foundry?.utils?.Color;
        let colorVal = number === 0 ? 0x00ff00 : 0x80b3ff;
        if (colors?.empty !== undefined && colors?.full !== undefined && ColorCls?.mix) {
          colorVal = ColorCls.mix(colors.empty, colors.full, pct).valueOf();
        }
        if (!drawBatched3SliceBar(this, number, bar, pct, colorVal)) {
          hideBar3SliceSprites(bar);
          return wrapped(number, bar, data, ...rest);
        }
      }, { key: "gpu:tokenDrawBar", type: "MIXED" });

  patchDnd5eHpBars();

  const hideFxBgSprites = (bg) => {
    const arr = bg?._blFxBgSprites;
    if (!arr) return;
    for (let i = 0; i < arr.length; i++) arr[i].visible = false;
  };

  const okDrawFx = wrapFoundryMethod("Token", "_drawEffects", function () {
    if (this.effects) hideFxBgSprites(this.effects.bg);
  }, { key: "gpu:tokenDrawEffects", type: "LISTENER" });

  const okRefFx = wrapFoundryMethod("Token", "_refreshEffects", function (wrapped, ...args) {
    if (this.effects) hideFxBgSprites(this.effects.bg);
    const res = wrapped(...args);
    const fx = this.effects;
    const bg = fx?.bg;
    if (
      PERF_CONFIG.perfEnabled &&
      PERF_CONFIG.perfTokenUiBatching &&
      !isPrimePerfActive() &&
      fx && !fx.destroyed &&
      bg && !bg.destroyed &&
      !this.isPreview &&
      !fx.filters?.length &&
      !bg.filters?.length &&
      !bg.customDnd5eBgParams
    ) {
      const kids = fx.children;
      const statusIcons = [];
      let allStandard = true;
      for (let i = 0; i < kids.length; i++) {
        const ch = kids[i];
        if (ch === bg || ch === fx.overlay) continue;
        if (
          ch instanceof PIXI.Sprite &&
          !ch.children?.length &&
          !ch.filters?.length &&
          !ch.customDnd5eBaseScale &&
          (ch.anchor?.x ?? 0) === 0 &&
          (ch.anchor?.y ?? 0) === 0 &&
          (!ch.eventMode || ch.eventMode === "none" || ch.eventMode === "passive" || ch.eventMode === "auto")
        ) {
          statusIcons.push(ch);
        } else {
          allStandard = false;
          break;
        }
      }
      let bgIsStandardRRect = allStandard && statusIcons.length >= 1;
      if (bgIsStandardRRect) {
        const gData = bg.geometry?.graphicsData;
        if (!Array.isArray(gData) || gData.length !== statusIcons.length) {
          bgIsStandardRRect = false;
        } else {
          const rrecType = globalThis.PIXI?.SHAPES?.RREC;
          for (let i = 0; i < gData.length; i++) {
            const gd = gData[i];
            if ((rrecType !== undefined && gd?.shape?.type !== rrecType) || gd?.fillStyle?.color !== 0x000000) {
              bgIsStandardRRect = false;
              break;
            }
          }
        }
      }
      if (bgIsStandardRRect) {
        const atlas = getUiAtlas();
        if (atlas?.effectBg) {
          const s = globalThis.canvas?.dimensions?.uiScale || 1;
          bg.clear();
          let pool = bg._blFxBgSprites;
          if (!pool) pool = bg._blFxBgSprites = [];
          for (let i = 0; i < statusIcons.length; i++) {
            const ic = statusIcons[i];
            let sp = pool[i];
            if (!sp || sp.destroyed) {
              sp = new PIXI.Sprite(atlas.effectBg);
              sp.eventMode = "none";
              bg.addChild(sp);
              pool[i] = sp;
            } else if (sp.parent !== bg) {
              bg.addChild(sp);
            }
            const sz = Math.max(1, (ic.width || (20 * s)) - s);
            sp.visible = true;
            sp.position.set((ic.x || 0) + 0.5 * s, (ic.y || 0) + 0.5 * s);
            sp.width = sz;
            sp.height = sz;
          }
          for (let i = statusIcons.length; i < pool.length; i++) {
            if (pool[i] && !pool[i].destroyed) pool[i].visible = false;
          }
          perfStats.tokenEffectsCached++;
        }
      }
    }
    return res;
  }, { key: "gpu:tokenRefreshEffects", type: "WRAPPER" });

  return [Boolean(okDrawBar), Boolean(okDrawFx), Boolean(okRefFx)];
}

export function refreshTokenBars() {
  const placeables = globalThis.canvas?.tokens?.placeables;
  if (!placeables?.length) return;
  for (let i = 0; i < placeables.length; i++) {
    const tok = placeables[i];
    if (!tok || tok.destroyed) continue;
    if (tok.bars && !tok.bars.destroyed) {
      if (typeof tok.drawBars === "function") {
        try { tok.drawBars(); } catch {}
      } else {
        hideBar3SliceSprites(tok.bars.bar1);
        hideBar3SliceSprites(tok.bars.bar2);
      }
    }
    if (tok.effects && !tok.effects.destroyed && typeof tok._refreshEffects === "function") {
      if (tok.effects.children?.length > 1 || tok.effects.bg?._blFxBgSprites?.length) {
        try { tok._refreshEffects(); } catch {}
      }
    }
  }
}

export function clearTokenUiBitmapCaches() {
  const placeables = globalThis.canvas?.tokens?.placeables;
  if (!placeables) return;
  for (const tok of placeables) {
    if (!tok || tok.destroyed) continue;
    if (tok.bars && !tok.bars.destroyed) {
      if (tok.bars.cacheAsBitmap) tok.bars.cacheAsBitmap = false;
      if (tok.bars.bar1 && !tok.bars.bar1.destroyed) {
        if (tok.bars.bar1.cacheAsBitmap) tok.bars.bar1.cacheAsBitmap = false;
        hideBar3SliceSprites(tok.bars.bar1);
      }
      if (tok.bars.bar2 && !tok.bars.bar2.destroyed) {
        if (tok.bars.bar2.cacheAsBitmap) tok.bars.bar2.cacheAsBitmap = false;
        hideBar3SliceSprites(tok.bars.bar2);
      }
    }
    if (tok.effects && !tok.effects.destroyed) {
      if (tok.effects.cacheAsBitmap) tok.effects.cacheAsBitmap = false;
      const arr = tok.effects.bg?._blFxBgSprites;
      if (arr) {
        for (let i = 0; i < arr.length; i++) {
          if (arr[i] && !arr[i].destroyed) arr[i].visible = false;
        }
      }
    }
  }
  refreshTokenBars();
}

// ---------------------------------------------------------------------------
// 6. Lighting Effects Filter Render Scale & AppV2 Backdrop Blur
// ---------------------------------------------------------------------------

const LIGHTING_SCALE_PRESETS = {
  full: { illumination: 1.0, coloration: 1.0, darkness: 1.0 },
  balanced: { illumination: 0.55, coloration: 0.85, darkness: 0.55 },
  performance: { illumination: 0.4, coloration: 0.65, darkness: 0.45 }
};

export function resolveLightingScalePreset(mode, perfMode = 2) {
  if (mode === "full" || mode === "balanced" || mode === "performance") {
    return LIGHTING_SCALE_PRESETS[mode];
  }
  if (perfMode <= 0) return LIGHTING_SCALE_PRESETS.performance;
  if (perfMode === 1) return LIGHTING_SCALE_PRESETS.balanced;
  return LIGHTING_SCALE_PRESETS.full;
}

const _origFilterResDescs = new WeakMap();

export function restoreFilterResolution(filter) {
  if (!filter) return false;
  const saved = _origFilterResDescs.get(filter);
  if (!saved) {
    delete filter._blResMult;
    delete filter._blResSig;
    return false;
  }
  try {
    if (saved.hadOwn && saved.desc) {
      Object.defineProperty(filter, "resolution", saved.desc);
    } else {
      delete filter.resolution;
    }
  } catch {}
  _origFilterResDescs.delete(filter);
  delete filter._blResMult;
  delete filter._blResSig;
  return true;
}

function syncRenderTextureHiDpiCap(rt, capToOne, ownerMask = null) {
  const renderer = globalThis.canvas?.app?.renderer;
  const baseTex = rt?.baseTexture;
  if (!rt || !baseTex || rt.destroyed || baseTex.destroyed || !renderer) return;
  const rendererRes = Number(renderer.resolution) || 1;
  const screen = renderer.screen;
  const sw = screen?.width;
  const sh = screen?.height;

  if (capToOne && rendererRes > 1) {
    if ((rt.resolution || rendererRes) > 1) {
      if (rt._blOrigRes === undefined) rt._blOrigRes = rendererRes;
      try {
        baseTex.setResolution?.(1);
        if (Number.isFinite(sw) && Number.isFinite(sh) && sw > 0 && sh > 0) {
          rt.resize?.(sw, sh, true);
        }
        if (ownerMask && !ownerMask.destroyed) ownerMask.renderDirty = true;
      } catch {}
    }
    return;
  }

  if (rt._blOrigRes !== undefined) {
    const restoreRes = rendererRes > 0 ? rendererRes : rt._blOrigRes;
    delete rt._blOrigRes;
    try {
      baseTex.setResolution?.(restoreRes);
      if (Number.isFinite(sw) && Number.isFinite(sh) && sw > 0 && sh > 0) {
        rt.resize?.(sw, sh, true);
      }
      if (ownerMask && !ownerMask.destroyed) ownerMask.renderDirty = true;
    } catch {}
  }
}

let _lastLightingScaleFastSig = "";
let _lastLightingScaleEffects = null;

export function applyLightingRenderScale(force = false) {
  if (isPrimePerfActive()) return;
  if (!globalThis.canvas?.ready) return;
  if (globalThis.Boundless?._mounting) return;
  const effects = globalThis.canvas?.effects;
  if (!effects) return;

  const mode = PERF_CONFIG.perfEnabled ? PERF_CONFIG.perfLightingScale : "full";
  const perfMode = globalThis.canvas?.performance?.mode ?? 2;
  const rendererRes = Number(globalThis.canvas?.app?.renderer?.resolution) || 1;
  const aaMode = PERF_CONFIG.perfEnabled ? PERF_CONFIG.perfAntiAliasing : "smaa";
  const illumUid = effects.illumination?.renderTexture?.baseTexture?.uid ?? 0;
  const visUid = globalThis.canvas?.masks?.vision?.renderTexture?.baseTexture?.uid ?? 0;
  const darkCount = effects.darkness?.children?.length ?? 0;
  const tokCount = globalThis.canvas?.tokens?.placeables?.length ?? 0;
  const stageFilterCount = globalThis.canvas?.stage?.filters?.length ?? 0;
  const boundlessActive = Boolean(globalThis.Boundless?.active);
  const fastSig = `${globalThis.canvas?.scene?.id ?? ""}|${mode}|${perfMode}|${rendererRes}|${aaMode}|${illumUid}|${visUid}|${darkCount}|${tokCount}|${stageFilterCount}|${boundlessActive ? 1 : 0}`;
  if (!force && effects === _lastLightingScaleEffects && fastSig === _lastLightingScaleFastSig) return;
  _lastLightingScaleEffects = effects;
  _lastLightingScaleFastSig = fastSig;

  const preset = resolveLightingScalePreset(mode, perfMode);
  const capHiDpi = mode === "auto";

  const applyOne = (layer, mult, maxRes = 0) => {
    const filter = layer?.filter;
    if (!filter || filter.destroyed) return;
    if (globalThis.Boundless?._patchedFilters?.has?.(filter)) {
      if (!PERF_CONFIG.perfEnabled) return;
      globalThis.Boundless._uncapFilterResolution?.(filter);
    }
    try {
      const boundlessCap = (mode !== "full" && Number(filter._blBoundlessMaxRes) > 0)
        ? Number(filter._blBoundlessMaxRes)
        : 0;
      const effectiveMaxRes = boundlessCap > 0
        ? (maxRes > 0 ? Math.min(maxRes, boundlessCap) : boundlessCap)
        : maxRes;
      const needsHiDpiCap = effectiveMaxRes > 0 && rendererRes > effectiveMaxRes;
      if (mult >= 0.999 && !needsHiDpiCap) {
        restoreFilterResolution(filter);
        return;
      }
      const sig = `${mult}:${effectiveMaxRes}:${boundlessCap}`;
      if (filter._blResSig === sig && _origFilterResDescs.has(filter)) return;
      if (!_origFilterResDescs.has(filter)) {
        const hadOwn = Object.prototype.hasOwnProperty.call(filter, "resolution");
        const desc = hadOwn ? Object.getOwnPropertyDescriptor(filter, "resolution") : null;
        _origFilterResDescs.set(filter, { hadOwn, desc });
      }
      Object.defineProperty(filter, "resolution", {
        configurable: true,
        enumerable: true,
        get() {
          const rt = globalThis.canvas?.app?.renderer?.renderTexture?.current;
          const base = (rt && !rt.destroyed && rt.baseTexture)
            ? rt.resolution
            : (globalThis.canvas?.app?.renderer?.resolution || 1);
          const effBase = boundlessCap > 0 ? Math.min(base, boundlessCap) : base;
          const scaled = effBase * mult;
          const effective = effectiveMaxRes > 0 ? Math.min(scaled, effectiveMaxRes) : scaled;
          return Math.max(0.25, Math.round(effective * 1000) / 1000);
        },
        set() {}
      });
      filter._blResMult = mult;
      filter._blResSig = sig;
    } catch {}
  };
  const maxRes = capHiDpi ? 1.0 : 0;
  // Never downscale `effects.background.lighting`: AdaptiveBackgroundShader samples and redraws
  // `canvas.primary.renderTexture` (map + tokens) inside lights with contrast/saturation/coloration,
  // so capping it below native renderer resolution pixelates tokens and map art under those lights.
  applyOne(effects.illumination, preset.illumination, maxRes);
  applyOne(effects.coloration, preset.coloration, maxRes);
  applyOne(effects.darkness, preset.darkness, maxRes);
  for (const f of globalThis.canvas?.visibility?.filters ?? []) {
    applyOne({ filter: f }, preset.illumination, maxRes);
  }
  const visionMask = globalThis.canvas?.masks?.vision;
  for (const f of visionMask?.filters ?? []) {
    applyOne({ filter: f }, preset.illumination, maxRes);
  }
  const occlusionMask = globalThis.canvas?.masks?.occlusion;
  const depthMask = globalThis.canvas?.masks?.depth;
  syncRenderTextureHiDpiCap(
    effects.illumination?.renderTexture,
    mode !== "full",
    effects.illumination?.darknessLevelMeshes ?? effects.illumination
  );
  syncRenderTextureHiDpiCap(visionMask?.renderTexture, mode !== "full", visionMask);
  syncRenderTextureHiDpiCap(occlusionMask?.renderTexture, mode !== "full", occlusionMask);
  syncRenderTextureHiDpiCap(depthMask?.renderTexture, mode !== "full", depthMask);
  syncStageAntiAliasing(rendererRes);
  syncHiDpiStageFilters(mode);

  // Skip empty full-screen CanvasDarknessEffects FBO clear + VoidFilter blit on scenes with 0 darkness sources
  if (effects.darkness && !effects.darkness.destroyed) {
    const syncDarkVis = () => {
      if (!effects.darkness || effects.darkness.destroyed) return;
      if (PERF_CONFIG.perfEnabled) {
        const hasDarkChildren = (effects.darkness.children?.length ?? 0) > 0;
        const hasCustomFilters = (effects.darkness.filters?.length ?? 0) > 1;
        effects.darkness.visible = hasDarkChildren || hasCustomFilters;
      } else {
        effects.darkness.visible = true;
      }
    };
    if (!effects.darkness._blDarkVisBound && typeof effects.darkness.on === "function") {
      effects.darkness._blDarkVisBound = true;
      effects.darkness.on("childAdded", syncDarkVis);
      effects.darkness.on("childRemoved", syncDarkVis);
    }
    syncDarkVis();
  }
}

let _stageFxaaFilter = null;

export function resolveAntiAliasingMode(
  setting = PERF_CONFIG.perfAntiAliasing,
  rendererRes = Number(globalThis.canvas?.app?.renderer?.resolution) || 1,
  perfEnabled = PERF_CONFIG.perfEnabled
) {
  if (!perfEnabled) return "smaa";
  if (setting === "smaa" || setting === "fxaa") return setting;
  return Number(rendererRes) >= 2 ? "fxaa" : "smaa";
}

function removeBoundlessFxaaFilter(stage) {
  const filters = stage?.filters;
  if (!Array.isArray(filters) || !filters.length) return;
  let hasFxaa = false;
  for (let i = 0; i < filters.length; i++) {
    if (filters[i]?._blFxaa) { hasFxaa = true; break; }
  }
  if (!hasFxaa) return;
  const next = filters.filter(f => !f?._blFxaa);
  stage.filters = next.length ? next : null;
}

export function disposeStageFxaaFilter() {
  const stage = globalThis.canvas?.stage;
  if (stage) removeBoundlessFxaaFilter(stage);
  if (_stageFxaaFilter) {
    try {
      if (!_stageFxaaFilter.destroyed) _stageFxaaFilter.destroy?.();
    } catch {}
    _stageFxaaFilter = null;
  }
}

export function syncStageAntiAliasing(
  rendererRes = Number(globalThis.canvas?.app?.renderer?.resolution) || 1
) {
  if (globalThis.Boundless?._mounting) return "smaa";
  const c = globalThis.canvas;
  const stage = c?.stage;
  if (!stage || stage.destroyed) return "smaa";

  const mode = resolveAntiAliasingMode(PERF_CONFIG.perfAntiAliasing, rendererRes, PERF_CONFIG.perfEnabled);
  const filters = Array.isArray(stage.filters) ? stage.filters : [];
  const smaa = filters.find(f => f?.constructor?.name === "SMAAFilter");

  const restoreSmaa = () => {
    removeBoundlessFxaaFilter(stage);
    if (smaa && !smaa.destroyed && smaa._blOrigEnabled !== undefined) {
      smaa.enabled = smaa._blOrigEnabled;
      delete smaa._blOrigEnabled;
    }
  };

  if (mode === "smaa") {
    restoreSmaa();
    return "smaa";
  }

  // In "auto" mode, only replace an actually active SMAAFilter; never add FXAA when AA is off (Low/Med performance).
  if (PERF_CONFIG.perfAntiAliasing === "auto") {
    const smaaWasActive = Boolean(smaa && !smaa.destroyed && (smaa._blOrigEnabled !== undefined ? smaa._blOrigEnabled : smaa.enabled));
    if (!smaaWasActive) {
      restoreSmaa();
      return "smaa";
    }
  }

  // mode === "fxaa": replace heavy 3-pass SMAAFilter with single-pass PIXI.FXAAFilter
  const FxaaCls = globalThis.PIXI?.FXAAFilter;
  if (typeof FxaaCls !== "function") {
    restoreSmaa();
    return "smaa";
  }

  if (smaa && !smaa.destroyed) {
    if (smaa._blOrigEnabled === undefined) smaa._blOrigEnabled = Boolean(smaa.enabled);
    smaa.enabled = false;
  }

  if (!_stageFxaaFilter || _stageFxaaFilter.destroyed || !(_stageFxaaFilter instanceof FxaaCls)) {
    try {
      if (_stageFxaaFilter && !_stageFxaaFilter.destroyed) _stageFxaaFilter.destroy?.();
    } catch {}
    _stageFxaaFilter = new FxaaCls();
    _stageFxaaFilter._blFxaa = true;
  }
  _stageFxaaFilter.enabled = true;

  const current = Array.isArray(stage.filters) ? stage.filters : [];
  if (!current.includes(_stageFxaaFilter)) {
    const cleaned = current.filter(f => !f?._blFxaa);
    stage.filters = [...cleaned, _stageFxaaFilter];
  }
  return "fxaa";
}

let _interfaceVoidPatched = false;

export function hasVisibleTokenVoidMesh(tokens = globalThis.canvas?.tokens?.placeables) {
  const checkList = (list) => {
    if (!list?.length) return false;
    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      if (!t || t.destroyed || !t.visible || !t.renderable) continue;
      const vm = t.voidMesh;
      if (vm && !vm.destroyed && vm.visible && vm.renderable) return true;
    }
    return false;
  };
  if (checkList(tokens)) return true;
  if (tokens === globalThis.canvas?.tokens?.placeables) {
    const previews = globalThis.canvas?.tokens?.preview?.children;
    if (checkList(previews)) return true;
    const configPreviews = globalThis.canvas?.tokens?._configPreview?.children;
    if (checkList(configPreviews)) return true;
  }
  return false;
}

export function patchInterfaceVoidFilter() {
  if (_interfaceVoidPatched) return true;
  const handle = wrapPathMethod(
    "foundry.canvas.groups.InterfaceCanvasGroup.prototype.render",
    function (wrapped, renderer) {
      if (!PERF_CONFIG.perfEnabled || globalThis.Boundless?.active || globalThis.Boundless?._mounting) {
        return wrapped(renderer);
      }
      const filters = this.filters;
      const singleVoid = filters?.length === 1 && filters[0]?.constructor?.name === "VoidFilter" && filters[0].enabled;
      if (singleVoid && !hasVisibleTokenVoidMesh()) {
        const vf = filters[0];
        vf.enabled = false;
        perfStats.interfaceVoidFilterSkipped++;
        try {
          return wrapped(renderer);
        } finally {
          vf.enabled = true;
        }
      }
      return wrapped(renderer);
    },
    { type: "WRAPPER", key: "gpu:interfaceVoidFilterBypass", perfMode: "FAST" }
  );
  if (handle) {
    _interfaceVoidPatched = true;
    return true;
  }
  return false;
}

export function _resetInterfaceVoidPatchForTests() {
  _interfaceVoidPatched = false;
  _emptyEffectPassesPatched = false;
}

let _emptyEffectPassesPatched = false;

export function canBypassEmptyBgLighting(lighting) {
  if (!lighting || lighting.destroyed || !lighting.visible || !lighting.renderable) return false;
  const kids = lighting.children;
  if (kids?.length) {
    for (let i = 0; i < kids.length; i++) {
      const c = kids[i];
      if (c && !c.destroyed && c.visible && c.renderable && c.alpha > 0) return false;
    }
  }
  const filters = lighting.filters;
  if (!filters || filters.length !== 1) return false;
  const f = filters[0];
  if (!f || !f.enabled || (lighting.filter && f !== lighting.filter)) return false;
  return (f.uniforms?.contrast ?? 0) === 0;
}

export function canBypassEmptyColoration(coloration) {
  if (!coloration || coloration.destroyed || !coloration.visible || !coloration.renderable) return false;
  const kids = coloration.children;
  if (kids?.length) {
    for (let i = 0; i < kids.length; i++) {
      const c = kids[i];
      if (!c || c.destroyed || !c.visible || !c.renderable || c.alpha <= 0) continue;
      // CanvasColorationEffects keeps a single `#background` LegacyGraphics with zIndex === -Infinity
      if (c.zIndex === -Infinity) continue;
      return false;
    }
  }
  const filters = coloration.filters;
  if (!filters || filters.length !== 1) return false;
  const f = filters[0];
  if (!f || !f.enabled || (coloration.filter && f !== coloration.filter)) return false;
  if ((f.uniforms?.contrast ?? 0) !== 0) return false;
  const rc = f.uniforms?.replacementColor;
  if (rc && (rc[0] !== 0 || rc[1] !== 0 || rc[2] !== 0)) return false;
  return true;
}

export function canBypassEmptyWeather(weather) {
  if (!weather || weather.destroyed || !weather.visible || !weather.renderable) return false;
  if (weather.effects?.size > 0) return false;
  if (weather.weatherEffects?.children?.length > 0) return false;
  if (weather.filters?.some?.(f => f?.enabled)) return false;
  const kids = weather.children;
  if (kids?.length) {
    for (let i = 0; i < kids.length; i++) {
      const c = kids[i];
      if (!c || c === weather.weatherEffects || c === weather.suppression || c.destroyed) continue;
      if (!c.visible || !c.renderable) continue;
      // Only skip provably empty plain containers; never hide leaf PIXI objects (Sprite, Mesh, Graphics, QuadMesh)
      const isLeafOrNonEmpty = !Array.isArray(c.children) || c.children.length > 0 || Boolean(c.isSprite || c.geometry || c._geometry || c.texture);
      if (isLeafOrNonEmpty) return false;
    }
  }
  return true;
}

export function patchEmptyEffectPassesBypass() {
  if (_emptyEffectPassesPatched) return true;
  let patched = 0;
  if (typeof globalThis.foundry?.canvas?.layers?.CanvasBackgroundAlterationEffects?.prototype?.render === "function") {
    const h = wrapPathMethod(
      "foundry.canvas.layers.CanvasBackgroundAlterationEffects.prototype.render",
      function (wrapped, renderer) {
        if (!PERF_CONFIG.perfEnabled || globalThis.Boundless?.active || globalThis.Boundless?._mounting) {
          return wrapped(renderer);
        }
        const lighting = this.lighting;
        if (canBypassEmptyBgLighting(lighting)) {
          lighting.visible = false;
          try {
            return wrapped(renderer);
          } finally {
            lighting.visible = true;
          }
        }
        return wrapped(renderer);
      },
      { type: "WRAPPER", key: "gpu:emptyBgLightingBypass", perfMode: "FAST" }
    );
    if (h) patched++;
  }
  if (typeof globalThis.foundry?.canvas?.layers?.CanvasColorationEffects?.prototype?.render === "function") {
    const h = wrapPathMethod(
      "foundry.canvas.layers.CanvasColorationEffects.prototype.render",
      function (wrapped, renderer) {
        if (
          PERF_CONFIG.perfEnabled &&
          !globalThis.Boundless?.active &&
          !globalThis.Boundless?._mounting &&
          canBypassEmptyColoration(this)
        ) {
          return;
        }
        return wrapped(renderer);
      },
      { type: "MIXED", key: "gpu:emptyColorationBypass", perfMode: "FAST" }
    );
    if (h) patched++;
  }
  if (typeof globalThis.foundry?.canvas?.layers?.WeatherEffects?.prototype?.render === "function") {
    const h = wrapPathMethod(
      "foundry.canvas.layers.WeatherEffects.prototype.render",
      function (wrapped, renderer) {
        if (
          PERF_CONFIG.perfEnabled &&
          !globalThis.Boundless?.active &&
          !globalThis.Boundless?._mounting &&
          canBypassEmptyWeather(this)
        ) {
          return;
        }
        return wrapped(renderer);
      },
      { type: "MIXED", key: "gpu:emptyWeatherBypass", perfMode: "FAST" }
    );
    if (h) patched++;
  }
  if (patched > 0) _emptyEffectPassesPatched = true;
  return patched > 0;
}

function syncHiDpiStageFilters(mode) {
  if (globalThis.Boundless?.active || globalThis.Boundless?._mounting) return;
  const c = globalThis.canvas;
  if (!c) return;

  // When `patchInterfaceVoidFilter` is active, it dynamically bypasses VoidFilter per frame whenever
  // zero visible tokens/previews have a voidMesh; avoid statically disabling `ifVoid.enabled` here so
  // dragging a preview token onto an empty scene activates VoidFilter immediately on that very frame.
  const ifVoid = c.interface?.filters?.find?.(f => f?.constructor?.name === "VoidFilter");
  if (ifVoid && !ifVoid.destroyed) {
    if (_interfaceVoidPatched) {
      if (ifVoid._blOrigEnabled !== undefined) {
        ifVoid.enabled = ifVoid._blOrigEnabled;
        delete ifVoid._blOrigEnabled;
      }
      return;
    }
    const hasTokens = Boolean(
      (c.tokens?.placeables?.length || 0) > 0
      || (c.tokens?.objects?.children?.length || 0) > 0
      || (c.tokens?.preview?.children?.length || 0) > 0
      || (c.tokens?._configPreview?.children?.length || 0) > 0
      || (c.scene?.tokens?.size || 0) > 0
    );
    const disableVoid = Boolean(PERF_CONFIG.perfEnabled && mode !== "full" && !hasTokens);
    if (disableVoid) {
      if (ifVoid._blOrigEnabled === undefined) ifVoid._blOrigEnabled = Boolean(ifVoid.enabled);
      ifVoid.enabled = false;
    } else if (ifVoid._blOrigEnabled !== undefined) {
      ifVoid.enabled = ifVoid._blOrigEnabled;
      delete ifVoid._blOrigEnabled;
    }
  }
}

export function applyDisableUiBlur() {
  if (typeof document === "undefined" || !document.body) return;
  const blurOff = Boolean(PERF_CONFIG.perfEnabled && PERF_CONFIG.perfDisableUiBlur);
  document.body.classList.toggle("boundless-no-blur", blurOff);
  document.body.classList.toggle("boundless-ui-perf", Boolean(PERF_CONFIG.perfEnabled));
}

// ---------------------------------------------------------------------------
// 7. Lossless Off-Screen, Fog/Tab Culling & Adaptive Video Texture Budget
// ---------------------------------------------------------------------------

const _culledVideos = new Set();
let _videoCullTimer = null;
let _videoCullLastRun = 0;

// Adaptive video upload throttling (screen-size LOD, per-frame stagger budget, active decoder cap)
const VIDEO_FRAME_WINDOW_MS = 6;
const VIDEO_UPLOAD_BUDGET_PER_FRAME = 2;
const VIDEO_CANPLAY_WINDOW_MS = 10;
const VIDEO_CANPLAY_PER_FRAME = 2;
const VIDEO_CANPLAY_BUDGET_MS = 2.5;
const MIN_VISIBLE_VIDEO_TOKEN_PX = 36;
const MAX_ACTIVE_VIDEO_TOKENS = 6;
const MAX_ACTIVE_SMALL_VIDEO_TOKENS = 4;

// Shared video-token decoder pool (deduplicates identical .webm tokens into 1-3 phase-staggered decoders)
const VIDEO_POOL_MAX_PHASES = 3;
const VIDEO_POOL_MIN_PER_PHASE = 3;
const VIDEO_POOL_LINGER_MS = 2000;

/** @type {Set<object>} */
const _videoPoolEntries = new Set();
/** @type {WeakMap<HTMLVideoElement, object>} */
const _videoPoolByElement = new WeakMap();
/** @type {Set<object>} */
const _videoPoolDrawingTokens = new Set();
/** @type {Set<object>} */
const _videoPoolClaimedTokens = new Set();
/** @type {Set<object>} */
const _videoPoolDrawingTiles = new Set();
let _videoPoolPatched = false;
let _videoPoolPruneTimer = null;

function isExternalVideoPoolActive() {
  return Boolean(globalThis.game?.modules?.get?.("burn-video-tokens")?.active);
}

function isMultipleRingsActive() {
  return Boolean(globalThis.game?.modules?.get?.("multiple-rings")?.active);
}

function getCachedTextureVideoSource(src) {
  if (!src) return null;
  const getter = globalThis.foundry?.canvas?.getTexture ?? globalThis.getTexture;
  if (typeof getter !== "function") return null;
  try {
    return getter(src)?.baseTexture?.resource?.source ?? null;
  } catch {
    return null;
  }
}

function normalizeVideoPathForMatch(raw) {
  if (typeof raw !== "string" || !raw) return "";
  let s = raw.trim().split(/[?#]/)[0];
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = new URL(s).pathname;
  } catch {}
  try { s = decodeURIComponent(s); } catch {}
  return s.replace(/^\/+/, "");
}

function isVideoSourceUsedByMultipleRings(source) {
  if (!source || !isMultipleRingsActive()) return false;
  const sourcePaths = [];
  for (const candidate of [source.getAttribute?.("src"), source.currentSrc, source.src]) {
    const norm = normalizeVideoPathForMatch(candidate);
    if (norm && !sourcePaths.includes(norm)) sourcePaths.push(norm);
  }
  const matchesSrc = (p) => {
    if (!p || typeof p !== "string") return false;
    if (getCachedTextureVideoSource(p) === source) return true;
    if (!sourcePaths.length) return false;
    const norm = normalizeVideoPathForMatch(p);
    if (!norm) return false;
    for (let i = 0; i < sourcePaths.length; i++) {
      if (sourcePaths[i] === norm) return true;
    }
    return false;
  };
  const checkDoc = (doc) => {
    if (!doc || !doc.ring?.enabled) return false;
    const mrSrc = doc.flags?.["multiple-rings"]?.subjectVideo ?? doc._source?.flags?.["multiple-rings"]?.subjectVideo;
    if (matchesSrc(mrSrc)) return true;
    if (matchesSrc(doc.ring?.subject?.texture)) return true;
    if (matchesSrc(doc.texture?.src)) return true;
    return false;
  };
  for (const tok of _videoPoolDrawingTokens) {
    if (checkDoc(tok?.document)) return true;
  }
  const placeables = globalThis.canvas?.tokens?.placeables;
  if (placeables?.length) {
    for (let i = 0; i < placeables.length; i++) {
      if (checkDoc(placeables[i]?.document)) return true;
    }
  }
  const sceneTokens = globalThis.canvas?.scene?.tokens;
  if (sceneTokens && typeof sceneTokens[Symbol.iterator] === "function") {
    for (const doc of sceneTokens) {
      if (checkDoc(doc)) return true;
    }
  }
  return false;
}

function findDrawingTokenForVideoSource(source) {
  if (!source) return null;
  // multiple-rings clones ring subject videos asynchronously and destroys the `<video>` element
  // directly in `releaseVideoTexture`; never hand out a shared pool BaseTexture for any source used by a ring token.
  const mrActive = isMultipleRingsActive();
  if (mrActive && isVideoSourceUsedByMultipleRings(source)) return null;
  for (const tile of _videoPoolDrawingTiles) {
    if (getCachedTextureVideoSource(tile?.document?.texture?.src) === source) return null;
  }
  let firstMatch = null;
  let unclaimedMatch = null;
  let expectedSync = null;
  for (const tok of _videoPoolDrawingTokens) {
    if (!tok || tok.destroyed || tok.isPreview || tok._original) continue;
    if (mrActive && tok.document?.ring?.enabled) continue;
    const src = tok.document?.texture?.src;
    const ringSrc = (!mrActive && tok.document?.ring?.enabled) ? tok.document?.ring?.subject?.texture : null;
    if (getCachedTextureVideoSource(src) === source || (ringSrc && getCachedTextureVideoSource(ringSrc) === source)) {
      const tokSync = tok.document?.getFlag?.("core", "randomizeVideo") === false;
      if (expectedSync === null) {
        expectedSync = tokSync;
      } else if (tokSync !== expectedSync) {
        return null;
      }
      if (!firstMatch) firstMatch = tok;
      if (!unclaimedMatch && !_videoPoolClaimedTokens.has(tok)) unclaimedMatch = tok;
    }
  }
  const chosen = unclaimedMatch ?? firstMatch;
  if (chosen) _videoPoolClaimedTokens.add(chosen);
  return chosen;
}

function countLivePoolHolders(entry) {
  let count = entry.waiting || 0;
  const base = entry.base;
  if (!base) return count;
  const seen = new Set();
  const check = (tok) => {
    if (!tok || tok.destroyed || seen.has(tok)) return;
    if (tok.texture?.baseTexture === base || tok.mesh?.texture?.baseTexture === base || tok.ring?.subjectTexture?.baseTexture === base) {
      seen.add(tok);
      count++;
    }
  };
  const placeables = globalThis.canvas?.tokens?.placeables;
  if (placeables?.length) {
    for (let i = 0; i < placeables.length; i++) check(placeables[i]);
  }
  for (const tok of _videoPoolDrawingTokens) check(tok);
  for (const tok of entry.holders) {
    if (!tok || tok.destroyed) {
      entry.holders.delete(tok);
      continue;
    }
    check(tok);
  }
  return count;
}

function destroyPoolEntry(entry) {
  if (!entry) return;
  entry.destroyed = true;
  _videoPoolEntries.delete(entry);
  if (entry.video) {
    _videoPoolByElement.delete(entry.video);
    _culledVideos.delete(entry.video);
    try {
      entry.video.pause?.();
      entry.video.src = "";
      entry.video.load?.();
    } catch {}
  }
  if (entry.base && !entry.base.destroyed) {
    try {
      const origDestroy = entry.origBaseDestroy;
      if (typeof origDestroy === "function") {
        entry.base.destroy = origDestroy;
        origDestroy.call(entry.base);
      } else {
        entry.base.destroy?.();
      }
    } catch {}
  }
  entry.holders.clear();
  perfStats.videoPoolEntries = _videoPoolEntries.size;
}

export function pruneSharedVideoPool(force = false) {
  if (force && _videoPoolPruneTimer !== null) {
    clearTimeout(_videoPoolPruneTimer);
    _videoPoolPruneTimer = null;
  }
  const now = performance.now();
  let needsRecheck = false;
  for (const entry of Array.from(_videoPoolEntries)) {
    if (force) {
      destroyPoolEntry(entry);
      continue;
    }
    if (!entry.base && entry.waiting > 0) continue;
    const live = countLivePoolHolders(entry);
    if (live > 0) {
      entry.emptySince = null;
      continue;
    }
    if (entry.emptySince === null) entry.emptySince = now;
    if ((now - entry.emptySince) >= VIDEO_POOL_LINGER_MS) {
      destroyPoolEntry(entry);
    } else {
      needsRecheck = true;
    }
  }
  perfStats.videoPoolEntries = _videoPoolEntries.size;
  if (needsRecheck && !force) scheduleSharedVideoPoolPrune(VIDEO_POOL_LINGER_MS + 100);
}

function scheduleSharedVideoPoolPrune(delayMs = VIDEO_POOL_LINGER_MS + 100) {
  if (_videoPoolPruneTimer !== null) return;
  _videoPoolPruneTimer = setTimeout(() => {
    _videoPoolPruneTimer = null;
    pruneSharedVideoPool(false);
  }, Math.max(50, delayMs));
}

export function pickOrCreateSharedVideoEntry(source, sync, maxPhases = VIDEO_POOL_MAX_PHASES) {
  const kind = sync ? "sync" : "free";
  const group = [];
  let totalHolders = 1;
  for (const e of _videoPoolEntries) {
    if (e.source === source && e.kind === kind && !e.failed && !(e.base?.destroyed)) {
      const h = countLivePoolHolders(e);
      e._cachedHolders = h;
      group.push(e);
      totalHolders += h;
    }
  }
  const finiteDur = Number.isFinite(source?.duration) && source.duration > 0;
  const targetPhases = (sync || !finiteDur)
    ? 1
    : Math.max(1, Math.min(maxPhases, Math.floor(totalHolders / VIDEO_POOL_MIN_PER_PHASE) || 1));

  let best = null;
  for (let phase = 0; phase < targetPhases; phase++) {
    const existing = group.find(e => e.phase === phase);
    if (!existing) {
      const fresh = {
        source,
        src: source?.getAttribute?.("src") || source?.currentSrc || source?.src || "",
        srcs: new Set(),
        kind,
        phase,
        maxPhases,
        base: null,
        origBaseDestroy: null,
        video: null,
        loading: null,
        waiting: 0,
        started: false,
        failed: false,
        emptySince: null,
        holders: new Set()
      };
      _videoPoolEntries.add(fresh);
      perfStats.videoPoolEntries = _videoPoolEntries.size;
      return { entry: fresh, reused: false };
    }
    if (!best || (existing._cachedHolders < best._cachedHolders)) best = existing;
  }
  return { entry: best, reused: true };
}

function computeSharedPhaseOffset(entry) {
  const dur = Number(entry?.video?.duration);
  if (!Number.isFinite(dur) || dur <= 0) return 0;
  if (entry.kind === "sync") return 0;
  let anchor = null;
  for (const e of _videoPoolEntries) {
    if (e !== entry && e.video && e.source === entry.source && e.kind === "free" && e.started) {
      anchor = e;
      break;
    }
  }
  if (!anchor) return Math.random() * dur;
  const step = dur / Math.max(1, entry.maxPhases || VIDEO_POOL_MAX_PHASES);
  const raw = (Number(anchor.video.currentTime) || 0) + (entry.phase - anchor.phase) * step;
  return ((raw % dur) + dur) % dur;
}

export async function acquireSharedVideoTexture(source, token, createCopy) {
  const sync = token?.document?.getFlag?.("core", "randomizeVideo") === false;
  const { entry, reused } = pickOrCreateSharedVideoEntry(source, sync);
  const tokSrc = token?.document?.texture?.src || (token?.document?.ring?.enabled ? token?.document?.ring?.subject?.texture : "");
  if (tokSrc) {
    entry.srcs?.add?.(tokSrc);
    if (!entry.src) entry.src = tokSrc;
  }
  entry.waiting++;
  entry.emptySince = null;
  if (token) entry.holders.add(token);
  try {
    if (!entry.loading) {
      entry.loading = (async () => {
        try {
          const tex = await createCopy();
          const base = tex?.baseTexture;
          if (!base || base.destroyed) throw new Error("Empty BaseTexture from cloneTexture");
          const vid = base.resource?.source;
          // If the pool entry was torn down (e.g. scene switch) while `createCopy()` was in flight,
          // dispose the freshly created video & BaseTexture immediately so they never leak.
          if (entry.destroyed) {
            if (vid) {
              try {
                vid.pause?.();
                vid.src = "";
                vid.load?.();
              } catch {}
            }
            try { tex.destroy?.(true); } catch {
              try { base.destroy?.(); } catch {}
            }
            return;
          }
          entry.base = base;
          entry.video = vid ?? null;
          if (vid) {
            vid.loop = true;
            _videoPoolByElement.set(vid, entry);
          }
          // Intercept per-token `baseTexture.destroy()` called by Foundry's `Token#_destroy()`
          // so destroying one goblin does not tear down the shared video for sibling tokens.
          entry.origBaseDestroy = base.destroy;
          base.destroy = function () {
            scheduleSharedVideoPoolPrune();
          };
          // Discard the wrapper PIXI.Texture without destroying the shared BaseTexture
          if (typeof tex.destroy === "function") tex.destroy(false);
        } catch (err) {
          entry.failed = true;
          _videoPoolEntries.delete(entry);
          perfStats.videoPoolEntries = _videoPoolEntries.size;
          throw err;
        }
      })();
    }
    await entry.loading;
    if (entry.destroyed || !entry.base || entry.base.destroyed) {
      if (token?.destroyed) throw ABORT_DESTROYED_VIDEO_TOKEN;
      return createCopy();
    }
    if (reused) perfStats.videoPoolSharedHits++;
    const TexCtor = globalThis.PIXI?.Texture;
    return TexCtor ? new TexCtor(entry.base) : { baseTexture: entry.base };
  } finally {
    entry.waiting = Math.max(0, entry.waiting - 1);
  }
}

const ABORT_DESTROYED_VIDEO_TOKEN = Symbol("blDestroyedVideoToken");

export function patchSharedVideoTokenPool() {
  if (_videoPoolPatched) return true;
  if (isExternalVideoPoolActive()) return false;
  const okTok = wrapPathMethod(
    "foundry.canvas.placeables.Token.prototype._draw",
    async function (wrapped, ...args) {
      if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfVideoCulling || isExternalVideoPoolActive()) {
        return wrapped(...args);
      }
      _videoPoolDrawingTokens.add(this);
      try {
        return await wrapped(...args);
      } catch (err) {
        if (err === ABORT_DESTROYED_VIDEO_TOKEN && this.destroyed) return;
        throw err;
      } finally {
        _videoPoolDrawingTokens.delete(this);
        _videoPoolClaimedTokens.delete(this);
        if (this.destroyed) scheduleSharedVideoPoolPrune(200);
      }
    },
    { type: "WRAPPER", key: "gpu:videoPoolTokenDraw", perfMode: "FAST" }
  );
  wrapPathMethod(
    "foundry.canvas.placeables.Tile.prototype._draw",
    async function (wrapped, ...args) {
      _videoPoolDrawingTiles.add(this);
      try {
        return await wrapped(...args);
      } finally {
        _videoPoolDrawingTiles.delete(this);
      }
    },
    { type: "WRAPPER", key: "gpu:videoPoolTileDraw", perfMode: "FAST" }
  );
  const okClone = wrapPathMethod(
    "foundry.helpers.media.VideoHelper.prototype.cloneTexture",
    async function (wrapped, source) {
      if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfVideoCulling || isExternalVideoPoolActive()) {
        return wrapped(source);
      }
      const tok = findDrawingTokenForVideoSource(source);
      if (!tok) return wrapped(source);
      return acquireSharedVideoTexture(source, tok, () => wrapped(source));
    },
    { type: "MIXED", key: "gpu:videoPoolCloneTexture", perfMode: "FAST" }
  );
  wrapPathMethod(
    "foundry.helpers.media.VideoHelper.prototype.play",
    async function (wrapped, video, options = {}) {
      const entry = video ? _videoPoolByElement.get(video) : null;
      if (!entry || !PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfVideoCulling || isExternalVideoPoolActive()) {
        return wrapped(video, options);
      }
      const playing = options?.playing !== false;
      const loop = options?.loop !== false;
      if (!playing) {
        if (!entry.destroyed && countLivePoolHolders(entry) > 1) {
          scheduleSharedVideoPoolPrune();
          return;
        }
        return wrapped(video, options);
      }
      if (entry.started && loop) {
        // Subsequent tokens sharing this already-playing phase must not seek/jump the shared video
        if (options?.volume !== undefined && video.volume !== options.volume) video.volume = options.volume;
        const wasCulled = _culledVideos.delete(video);
        if (wasCulled) scheduleVideoCullingSync(100);
        if (video.paused && !video.ended && !globalThis.document?.hidden) {
          return Promise.resolve(video.play?.()).catch(() => {});
        }
        return;
      }
      const nextOpts = { ...options };
      if (loop) {
        nextOpts.offset = computeSharedPhaseOffset(entry);
      }
      // Do not mark entry.started while VideoHelper is gesture-locked, so #onFirstGesture re-applies the phase offset.
      if (!this?.locked) entry.started = true;
      return wrapped(video, nextOpts);
    },
    { type: "MIXED", key: "gpu:videoPoolPlay", perfMode: "FAST" }
  );
  if (typeof globalThis.foundry?.helpers?.media?.VideoHelper?.prototype?.stop === "function") {
    wrapPathMethod(
      "foundry.helpers.media.VideoHelper.prototype.stop",
      function (wrapped, video, ...args) {
        const entry = video ? _videoPoolByElement.get(video) : null;
        if (
          entry &&
          !entry.destroyed &&
          PERF_CONFIG.perfEnabled &&
          PERF_CONFIG.perfVideoCulling &&
          !isExternalVideoPoolActive() &&
          countLivePoolHolders(entry) > 1
        ) {
          scheduleSharedVideoPoolPrune();
          return;
        }
        return wrapped(video, ...args);
      },
      { type: "MIXED", key: "gpu:videoPoolStop", perfMode: "FAST" }
    );
  }
  if (okTok && okClone) {
    _videoPoolPatched = true;
    return true;
  }
  return false;
}

export function _resetVideoPoolForTests() {
  pruneSharedVideoPool(true);
  _videoPoolDrawingTokens.clear();
  _videoPoolClaimedTokens.clear();
  _videoPoolDrawingTiles.clear();
  _videoPoolPatched = false;
}

// ---------------------------------------------------------------------------
// 5b. Video Thumbnail LRU Cache + In-Flight Dedup (CombatTracker 20x video tokens)
// ---------------------------------------------------------------------------

const VIDEO_THUMB_CACHE_MAX = 256;
const _videoThumbCache = new Map();
const _videoThumbInFlight = new Map();
let _videoThumbPatched = false;

function buildVideoThumbKey(src, options) {
  if (typeof src !== "string" || !src) return null;
  if (!options || typeof options !== "object") return `${src}|default`;
  const parts = [src];
  const keys = Object.keys(options).sort();
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const v = options[k];
    if (typeof v === "function" || (v && typeof v === "object")) return null;
    parts.push(`${k}=${String(v)}`);
  }
  return parts.join("|");
}

function findLoadedVideoForSrc(src) {
  for (const entry of _videoPoolEntries) {
    const v = entry?.video;
    if (
      v &&
      v.readyState >= 2 &&
      v.videoWidth > 0 &&
      v.videoHeight > 0 &&
      (entry.srcs?.has?.(src) || entry.src === src || entry.source?.getAttribute?.("src") === src || entry.source?.src === src)
    ) {
      return v;
    }
  }
  const tokens = globalThis.canvas?.tokens?.placeables;
  const getVid = globalThis.game?.video?.getVideoSource;
  if (typeof getVid === "function") {
    if (tokens?.length) {
      for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i];
        if (!tok || tok.destroyed || tok.document?.texture?.src !== src) continue;
        const v = getVid.call(globalThis.game.video, tok.mesh?.texture);
        if (v && v.readyState >= 2 && v.videoWidth > 0 && v.videoHeight > 0) {
          return v;
        }
      }
    }
    const tiles = globalThis.canvas?.tiles?.placeables;
    if (tiles?.length) {
      for (let i = 0; i < tiles.length; i++) {
        const tile = tiles[i];
        if (!tile || tile.destroyed || tile.document?.texture?.src !== src) continue;
        const v = getVid.call(globalThis.game.video, tile.mesh?.texture);
        if (v && v.readyState >= 2 && v.videoWidth > 0 && v.videoHeight > 0) {
          return v;
        }
      }
    }
  }
  return null;
}

function captureVideoElementThumbnail(video, options = {}) {
  const doc = globalThis.document;
  if (!doc || typeof doc.createElement !== "function") return null;
  const vw = Number(video?.videoWidth) || 0;
  const vh = Number(video?.videoHeight) || 0;
  if (vw <= 0 || vh <= 0) return null;

  const rawW = Number(options.width);
  const rawH = Number(options.height);
  const targetW = Math.max(1, Math.round(Number.isFinite(rawW) && rawW > 0 ? rawW : vw));
  const targetH = Math.max(1, Math.round(Number.isFinite(rawH) && rawH > 0 ? rawH : vh));
  const format = typeof options.format === "string" && options.format ? options.format : "image/webp";
  const quality = Number.isFinite(Number(options.quality)) ? Number(options.quality) : 0.8;
  const tx = Number(options.tx) || 0;
  const ty = Number(options.ty) || 0;
  const center = options.center !== false;

  const canvas = doc.createElement("canvas");
  canvas.width = targetW;
  canvas.height = targetH;
  try {
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    // Exact parity with Foundry v14 ImageHelper.compositeCanvasTexture (cover scale + pre-scale translate)
    const currentRatio = vw / vh;
    const targetRatio = targetW / targetH;
    const s = currentRatio > targetRatio ? (targetH / vh) : (targetW / vw);
    const dw = vw * s;
    const dh = vh * s;
    const dx = center ? (targetW - dw) * 0.5 : (tx * s);
    const dy = center ? (targetH - dh) * 0.5 : (ty * s);
    ctx.drawImage(video, dx, dy, dw, dh);
    const dataUrl = canvas.toDataURL(format, quality);
    return (typeof dataUrl === "string" && dataUrl.startsWith("data:image/")) ? dataUrl : null;
  } catch {
    return null;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export function patchVideoThumbnailCache() {
  if (_videoThumbPatched) return true;
  const ok = wrapPathMethod(
    "foundry.helpers.media.VideoHelper.prototype.createThumbnail",
    function (wrapped, src, options = {}) {
      if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfVideoCulling || globalThis.game?.settings?.get?.("core", "noCanvas")) {
        return wrapped(src, options);
      }
      const key = buildVideoThumbKey(src, options);
      if (!key) return wrapped(src, options);

      const cached = _videoThumbCache.get(key);
      if (cached !== undefined) {
        // Refresh LRU order & mirror vanilla VideoHelper#thumbs cache
        _videoThumbCache.delete(key);
        _videoThumbCache.set(key, cached);
        this?.thumbs?.set?.(src, cached);
        perfStats.videoThumbCacheHits++;
        return Promise.resolve(cached);
      }

      const inflight = _videoThumbInFlight.get(key);
      if (inflight) {
        perfStats.videoThumbCacheHits++;
        return inflight.then((result) => {
          if (typeof result === "string" && result.length > 0) this?.thumbs?.set?.(src, result);
          return result;
        });
      }

      const helper = this;
      const promise = (async () => {
        // Fast path: capture a frame directly from an already-decoded <video> element on canvas/pool
        // (~0.2ms, zero network request, zero duplicate <video> decode, zero loadTexture errors).
        const loadedVideo = findLoadedVideoForSrc(src);
        if (loadedVideo) {
          const fastThumb = captureVideoElementThumbnail(loadedVideo, options);
          if (fastThumb) return fastThumb;
        }
        return await wrapped(src, options);
      })().then((result) => {
        _videoThumbInFlight.delete(key);
        if (typeof result === "string" && result.length > 0) {
          if (_videoThumbCache.size >= VIDEO_THUMB_CACHE_MAX) {
            _videoThumbCache.delete(_videoThumbCache.keys().next().value);
          }
          _videoThumbCache.set(key, result);
          helper?.thumbs?.set?.(src, result);
        }
        return result;
      }, (err) => {
        _videoThumbInFlight.delete(key);
        throw err;
      });

      _videoThumbInFlight.set(key, promise);
      return promise;
    },
    { type: "MIXED", key: "gpu:videoThumbnailCache", perfMode: "FAST" }
  );
  if (ok) _videoThumbPatched = true;
  return Boolean(ok);
}

export function _resetVideoThumbCacheForTests() {
  _videoThumbCache.clear();
  _videoThumbInFlight.clear();
  _videoThumbPatched = false;
}

/** @type {WeakMap<HTMLVideoElement, { minIntervalMs: number, screenPx: number, protected: boolean }>} */
let _videoLodMeta = new WeakMap();
/** @type {WeakMap<object, number>} VideoResource -> last upload timestamp (ms) */
let _videoLastUploadAt = new WeakMap();
/** @type {WeakMap<object, { mode: string, val: number }>} VideoResource -> last uploaded decoded video frame stamp */
let _videoLastFrameStamp = new WeakMap();
/** @type {Set<object>} Deferred VideoResource instances waiting for next animation frame */
const _deferredVideoUpdates = new Set();
let _deferredVideoRafId = null;
let _videoBudgetWindowStart = -Infinity;
let _videoBudgetUsed = 0;
let _videoUploadPatched = false;
let _videoCanPlayPatched = false;
let _videoVisibilityBound = false;
const _deferredCanPlayQueue = [];
const _deferredCanPlaySet = new Set();
let _canPlayRafId = null;
let _canPlayWindowStart = -Infinity;
let _canPlayBudgetUsed = 0;
let _canPlayElapsedMs = 0;
let _flushingCanPlayQueue = false;

export function resolveVideoMinIntervalMs(screenPx) {
  if (!Number.isFinite(screenPx) || screenPx >= 120) return 0;
  if (screenPx >= 75) return 62;   // ~12-15 fps at medium zoom (-50% uploads)
  if (screenPx >= 42) return 95;   // ~8-10 fps at distant zoom (-65% uploads)
  return 180;                      // ~5 fps at world overview (-80% uploads)
}

function clearDeferredVideoQueue() {
  _deferredVideoUpdates.clear();
  if (_deferredVideoRafId !== null && typeof globalThis.cancelAnimationFrame === "function") {
    globalThis.cancelAnimationFrame(_deferredVideoRafId);
  }
  _deferredVideoRafId = null;
  _videoBudgetUsed = 0;
  _videoBudgetWindowStart = -Infinity;
}

function flushDeferredVideoUpdates() {
  _deferredVideoRafId = null;
  if (!_deferredVideoUpdates.size) return;
  if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfVideoCulling) {
    _deferredVideoUpdates.clear();
    return;
  }
  const now = performance.now();
  // Start a fresh frame budget window for this rAF flush
  _videoBudgetWindowStart = now;
  _videoBudgetUsed = 0;
  const batch = Array.from(_deferredVideoUpdates);
  _deferredVideoUpdates.clear();
  let processed = 0;
  for (let i = 0; i < batch.length; i++) {
    const res = batch[i];
    if (!res || res.destroyed) continue;
    const src = res.source;
    if (!src || src.paused || src.ended) continue;
    if (processed > 0 && (performance.now() - now) >= 4.0) {
      for (let j = i; j < batch.length; j++) {
        if (batch[j] && !batch[j].destroyed) _deferredVideoUpdates.add(batch[j]);
      }
      scheduleDeferredVideoFlush();
      break;
    }
    try {
      res.update?.();
      processed++;
    } catch {}
  }
}

function scheduleDeferredVideoFlush() {
  if (_deferredVideoRafId !== null) return;
  if (typeof globalThis.requestAnimationFrame !== "function") return;
  _deferredVideoRafId = globalThis.requestAnimationFrame(flushDeferredVideoUpdates);
}

export function shouldAllowVideoResourceUpdate(resource, now = performance.now()) {
  if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfVideoCulling) return "allow";
  if (!resource || resource.destroyed) return "allow";
  // Never block initial frame upload (`!valid`) or seeked updates while paused.
  if (resource.valid === false) return "allow";
  const src = resource.source;
  if (!src || src.tagName !== "VIDEO" || src.paused || src.ended) return "allow";

  // Only govern scene token/tile videos tracked by syncVideoTextureCulling
  // (leaves Sequencer FX, scene backgrounds, and UI videos completely untouched).
  const meta = _videoLodMeta.get(src);
  if (!meta || meta.protected) return "allow";

  // 0. Off-screen pending pause or unchanged decoded video frame (prevents re-uploading the same
  // 24-30fps frame 5x/sec at 144Hz, saving gl.texImage2D stalls with zero visual frame loss).
  // Note: Chromium interpolates `video.currentTime` smoothly every 6.94ms between decoded frames,
  // so `getVideoPlaybackQuality().totalVideoFrames` MUST take precedence over `currentTime`.
  if (meta.screenPx <= 0) {
    perfStats.videoUpdatesThrottled++;
    return "skip";
  }
  let stampMode = "";
  let stampVal = -1;
  if (!src.seeking && (src.readyState === undefined || src.readyState >= 2)) {
    const rawQf = src.getVideoPlaybackQuality?.()?.totalVideoFrames;
    if (typeof rawQf === "number" && Number.isFinite(rawQf) && rawQf > 0) {
      stampMode = "qf";
      stampVal = rawQf;
    } else {
      const rawCt = src.currentTime;
      if (typeof rawCt === "number" && Number.isFinite(rawCt) && rawCt > 0) {
        stampMode = "ct";
        stampVal = rawCt;
      }
    }
    if (stampMode) {
      const prevStamp = _videoLastFrameStamp.get(resource);
      if (prevStamp && prevStamp.mode === stampMode && prevStamp.val === stampVal) {
        perfStats.videoUpdatesThrottled++;
        return "skip";
      }
    }
  }

  // 1. Screen-size adaptive FPS LOD
  const lastAt = _videoLastUploadAt.get(resource) ?? -Infinity;
  if (meta.minIntervalMs > 0 && (now - lastAt) < meta.minIntervalMs) {
    perfStats.videoUpdatesThrottled++;
    return "skip";
  }

  // 2. Per-frame upload budget (staggers coincident 24fps updates across adjacent frames)
  if ((now - _videoBudgetWindowStart) >= VIDEO_FRAME_WINDOW_MS) {
    _videoBudgetWindowStart = now;
    _videoBudgetUsed = 0;
  }
  const maxDim = Math.max(Number(src.videoWidth) || 0, Number(src.videoHeight) || 0);
  const weight = maxDim >= 1024 ? 2 : 1;
  if (_videoBudgetUsed > 0 && (_videoBudgetUsed + weight) > VIDEO_UPLOAD_BUDGET_PER_FRAME) {
    _deferredVideoUpdates.add(resource);
    scheduleDeferredVideoFlush();
    perfStats.videoUpdatesDeferred++;
    return "defer";
  }

  _videoBudgetUsed += weight;
  _videoLastUploadAt.set(resource, now);
  if (stampMode) {
    const prevStamp = _videoLastFrameStamp.get(resource);
    if (prevStamp) {
      prevStamp.mode = stampMode;
      prevStamp.val = stampVal;
    } else {
      _videoLastFrameStamp.set(resource, { mode: stampMode, val: stampVal });
    }
  }
  perfStats.videoUpdatesRun++;
  return "allow";
}

function patchVideoResourceUpdates() {
  if (_videoUploadPatched) return;
  const proto = globalThis.PIXI?.VideoResource?.prototype;
  if (!proto || typeof proto.update !== "function") return;
  const reg = wrapPathMethod("PIXI.VideoResource.prototype.update", function (wrapped, ...args) {
    const decision = shouldAllowVideoResourceUpdate(this);
    if (decision !== "allow") return;
    return wrapped(...args);
  }, { key: "gpu:videoResourceBudget", type: "MIXED", perfMode: "FAST" });
  if (reg) _videoUploadPatched = true;
}

function isProtectedSceneVideo(src) {
  if (!src) return false;
  const primary = globalThis.canvas?.primary;
  if (!primary) return false;
  for (const layerObj of [primary.background, primary.foreground]) {
    if (!layerObj) continue;
    if (layerObj.texture?.baseTexture?.resource?.source === src) return true;
    if (layerObj.mesh?.texture?.baseTexture?.resource?.source === src) return true;
  }
  return false;
}

function clearDeferredCanPlayQueue({ preserveUnfinished = false } = {}) {
  if (_canPlayRafId !== null && typeof globalThis.cancelAnimationFrame === "function") {
    globalThis.cancelAnimationFrame(_canPlayRafId);
  }
  _canPlayRafId = null;
  const remaining = [];
  let syncFlushed = 0;
  for (let i = 0; i < _deferredCanPlayQueue.length; i++) {
    const entry = _deferredCanPlayQueue[i];
    const res = entry?.resource;
    if (!res || res.destroyed) continue;
    const src = res.source;
    const ready = typeof src?.readyState === "number" ? src.readyState >= 2 : true;
    // Already-valid video resources don't need a synchronous re-upload burst on teardown;
    // just settle any pending load promise so TextureLoader never hangs.
    if (res.valid && typeof res._resolve === "function") {
      try {
        const resolve = res._resolve;
        res._resolve = null;
        res._reject = null;
        resolve(res);
      } catch {}
      continue;
    }
    if (preserveUnfinished && ready && syncFlushed >= 1 && typeof globalThis.requestAnimationFrame === "function") {
      remaining.push(entry);
      continue;
    }
    if (ready && typeof entry.wrapped === "function") {
      try {
        _flushingCanPlayQueue = true;
        entry.wrapped();
        syncFlushed++;
        continue;
      } catch {} finally {
        _flushingCanPlayQueue = false;
      }
    }
    // Video not yet buffered: re-attach original canplay listeners so cached VideoResource
    // can still finish initializing if reused on the next scene/level.
    if (src && typeof src.addEventListener === "function" && typeof res._onCanPlay === "function") {
      try {
        src.addEventListener("canplay", res._onCanPlay);
        src.addEventListener("canplaythrough", res._onCanPlay);
      } catch {}
    }
    if (typeof res._resolve === "function") {
      try {
        const resolve = res._resolve;
        res._resolve = null;
        res._reject = null;
        resolve(res);
      } catch {}
    }
  }
  _deferredCanPlayQueue.length = 0;
  _deferredCanPlaySet.clear();
  for (let i = 0; i < remaining.length; i++) {
    _deferredCanPlayQueue.push(remaining[i]);
    _deferredCanPlaySet.add(remaining[i].resource);
  }
  _canPlayBudgetUsed = syncFlushed;
  _canPlayElapsedMs = 0;
  _canPlayWindowStart = remaining.length ? performance.now() : -Infinity;
  _flushingCanPlayQueue = false;
  if (remaining.length && typeof globalThis.requestAnimationFrame === "function") {
    _canPlayRafId = globalThis.requestAnimationFrame(flushDeferredCanPlayQueue);
  }
}

function flushDeferredCanPlayQueue() {
  _canPlayRafId = null;
  if (!_deferredCanPlayQueue.length) return;
  const limit = (PERF_CONFIG.perfEnabled && PERF_CONFIG.perfVideoCulling)
    ? VIDEO_CANPLAY_PER_FRAME
    : _deferredCanPlayQueue.length;
  let processed = 0;
  const tStart = performance.now();
  _flushingCanPlayQueue = true;
  try {
    while (_deferredCanPlayQueue.length && processed < limit) {
      if (processed > 0 && (performance.now() - tStart) >= VIDEO_CANPLAY_BUDGET_MS) break;
      const entry = _deferredCanPlayQueue.shift();
      if (!entry) continue;
      _deferredCanPlaySet.delete(entry.resource);
      if (!entry.resource || entry.resource.destroyed) continue;
      try {
        entry.wrapped();
      } catch {}
      processed++;
    }
  } finally {
    _flushingCanPlayQueue = false;
    _canPlayWindowStart = performance.now();
    _canPlayBudgetUsed = processed;
    _canPlayElapsedMs = Math.max(0, _canPlayWindowStart - tStart);
  }
  if (_deferredCanPlayQueue.length) {
    if (typeof globalThis.requestAnimationFrame === "function") {
      _canPlayRafId = globalThis.requestAnimationFrame(flushDeferredCanPlayQueue);
    } else {
      flushDeferredCanPlayQueue();
    }
  } else if (globalThis.canvas?.ready) {
    scheduleVideoCullingSync(16);
  }
}

export function patchVideoCanPlayStagger() {
  if (_videoCanPlayPatched) return true;
  const proto = globalThis.PIXI?.VideoResource?.prototype;
  if (!proto || typeof proto._onCanPlay !== "function") return false;
  const reg = wrapPathMethod("PIXI.VideoResource.prototype._onCanPlay", function (wrapped, ...args) {
    if (
      !PERF_CONFIG.perfEnabled ||
      !PERF_CONFIG.perfVideoCulling ||
      _flushingCanPlayQueue ||
      !this ||
      this.destroyed ||
      globalThis.document?.hidden ||
      globalThis.canvas?.loading ||
      typeof globalThis.requestAnimationFrame !== "function" ||
      isProtectedSceneVideo(this.source)
    ) {
      return wrapped(...args);
    }
    const now = performance.now();
    if (_deferredCanPlayQueue.length === 0 && (now - _canPlayWindowStart) >= VIDEO_CANPLAY_WINDOW_MS) {
      _canPlayWindowStart = now;
      _canPlayBudgetUsed = 0;
      _canPlayElapsedMs = 0;
    }
    if (_deferredCanPlayQueue.length === 0 && _canPlayBudgetUsed < VIDEO_CANPLAY_PER_FRAME && _canPlayElapsedMs < VIDEO_CANPLAY_BUDGET_MS) {
      _canPlayBudgetUsed++;
      const t0 = performance.now();
      try {
        return wrapped(...args);
      } finally {
        const after = performance.now();
        _canPlayElapsedMs += Math.max(0, after - t0);
        // Anchor window end after synchronous upload so a slow (>10ms) first upload
        // never resets the per-frame budget and lets a burst of 15 videos pile up in the same frame!
        _canPlayWindowStart = after;
      }
    }
    // Detach listeners now so the browser does not re-fire canplay/canplaythrough while queued
    const src = this.source;
    if (src && typeof src.removeEventListener === "function") {
      try {
        src.removeEventListener("canplay", this._onCanPlay);
        src.removeEventListener("canplaythrough", this._onCanPlay);
      } catch {}
    }
    if (!_deferredCanPlaySet.has(this)) {
      _deferredCanPlaySet.add(this);
      _deferredCanPlayQueue.push({ resource: this, wrapped: () => wrapped(...args) });
      perfStats.videoCanPlayDeferred++;
      if (_canPlayRafId === null) {
        _canPlayRafId = globalThis.requestAnimationFrame(flushDeferredCanPlayQueue);
      }
    }
  }, { key: "gpu:videoCanPlayStagger", type: "MIXED", perfMode: "FAST" });
  if (reg) _videoCanPlayPatched = true;
  return Boolean(reg);
}

export function _resetVideoBudgetStateForTests() {
  clearDeferredVideoQueue();
  clearDeferredCanPlayQueue();
  _videoCanPlayPatched = false;
  _videoLodMeta = new WeakMap();
  _videoLastUploadAt = new WeakMap();
  _videoLastFrameStamp = new WeakMap();
}

function extractVideoSources(obj) {
  const out = [];
  const pushTex = (tex) => {
    const src = tex?.baseTexture?.resource?.source;
    if (src && src.tagName === "VIDEO" && !out.includes(src)) out.push(src);
  };
  pushTex(obj?.mesh?.texture);
  pushTex(obj?.texture);
  pushTex(obj?.ring?.subject?.texture);
  pushTex(obj?.ring?.subjectTexture);
  return out;
}

function isObjectVisibleInViewport(obj, vp, isToken = false) {
  if (!obj || obj.destroyed || !obj.visible || obj.worldAlpha <= 0) {
    return false;
  }
  if (obj.document?.hidden && !globalThis.game?.user?.isGM) {
    return false;
  }
  const isPriorityToken = isToken && (obj.controlled || obj.hover || obj.isPreview);
  if (!isPriorityToken) {
    const mesh = obj.mesh;
    if (mesh) {
      if (mesh.visible === false || mesh.renderable === false) return false;
      if (typeof mesh.worldAlpha === "number" && mesh.worldAlpha <= 0) return false;
    }
  }
  if (isPriorityToken) return true;
  if (!vp) return true;

  const w = Number(obj.w ?? obj.document?.width ?? obj.bounds?.width ?? 100) || 100;
  const h = Number(obj.h ?? obj.document?.height ?? obj.bounds?.height ?? 100) || 100;
  let x0, y0, x1, y1;
  if (obj.bounds && Number.isFinite(obj.bounds.x) && Number.isFinite(obj.bounds.y)) {
    x0 = obj.bounds.x;
    y0 = obj.bounds.y;
    x1 = x0 + (Number.isFinite(obj.bounds.width) ? obj.bounds.width : w);
    y1 = y0 + (Number.isFinite(obj.bounds.height) ? obj.bounds.height : h);
  } else {
    x0 = Number(obj.x ?? obj.document?.x ?? 0);
    y0 = Number(obj.y ?? obj.document?.y ?? 0);
    x1 = x0 + w;
    y1 = y0 + h;
  }
  // Account for Dynamic Token Ring pop-out scale (up to 2x around center)
  const pad = isToken ? Math.max(w, h) * 0.75 : 0;
  return !(x1 + pad < vp.minX || x0 - pad > vp.maxX || y1 + pad < vp.minY || y0 - pad > vp.maxY);
}

export function restoreCulledVideos() {
  if (_videoCullTimer !== null) {
    clearTimeout(_videoCullTimer);
    _videoCullTimer = null;
  }
  clearDeferredVideoQueue();
  for (const video of _culledVideos) {
    try {
      if (video.paused && !video.ended) {
        Promise.resolve(video.play?.()).catch(() => {});
        perfStats.videoResumed++;
      }
    } catch {}
  }
  _culledVideos.clear();
}

function getCameraViewportWorldRect(padWorld = 320) {
  const stage = globalThis.canvas?.stage;
  const scr = globalThis.canvas?.app?.renderer?.screen;
  const sx = Math.abs(Number(stage?.scale?.x) || 0);
  const sy = Math.abs(Number(stage?.scale?.y) || 0);
  const px = Number(stage?.pivot?.x);
  const py = Number(stage?.pivot?.y);
  if (scr && sx > 1e-6 && sy > 1e-6 && Number.isFinite(px) && Number.isFinite(py)) {
    const halfW = (scr.width * 0.5) / sx;
    const halfH = (scr.height * 0.5) / sy;
    return {
      minX: px - halfW - padWorld,
      maxX: px + halfW + padWorld,
      minY: py - halfH - padWorld,
      maxY: py + halfH + padWorld
    };
  }
  return getStageViewportWorldRect(padWorld);
}

export function syncVideoTextureCulling(viewportOverride = undefined) {
  if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfVideoCulling) {
    if (_culledVideos.size) restoreCulledVideos();
    else clearDeferredVideoQueue();
    return { paused: 0, resumed: 0, tracked: 0 };
  }
  const c = globalThis.canvas;
  if (!c?.ready) return { paused: 0, resumed: 0, tracked: 0 };

  const vp = viewportOverride !== undefined ? viewportOverride : getCameraViewportWorldRect(320);
  const tabHidden = Boolean(globalThis.document?.hidden);
  const stageScale = Math.max(
    Math.abs(Number(c.stage?.scale?.x) || 0),
    Math.abs(Number(c.stage?.scale?.y) || 0)
  ) || 1;

  // Never cull scene-level background/foreground videos
  const protectedVideos = new Set();
  for (const layerObj of [c.primary?.background, c.primary?.foreground]) {
    for (const v of extractVideoSources(layerObj)) {
      protectedVideos.add(v);
      _videoLodMeta.set(v, { minIntervalMs: 0, screenPx: Infinity, protected: true });
    }
  }

  const vpCenterX = vp ? (vp.minX + vp.maxX) * 0.5 : 0;
  const vpCenterY = vp ? (vp.minY + vp.maxY) * 0.5 : 0;

  // HTMLVideoElement -> { inView, screenPx, priority, distSq, isToken }
  const ownership = new Map();
  const visitPlaceables = (list, isToken) => {
    if (!list?.length) return;
    for (let i = 0; i < list.length; i++) {
      const obj = list[i];
      const vids = extractVideoSources(obj);
      if (!vids.length) continue;
      const inView = !tabHidden && isObjectVisibleInViewport(obj, vp, isToken);
      const isPriority = Boolean(isToken && (obj.controlled || obj.hover || obj.isPreview));
      let screenPx = 0;
      let distSq = Infinity;
      if (inView) {
        const w = Number(obj.w ?? obj.document?.width ?? obj.bounds?.width ?? 100) || 100;
        const h = Number(obj.h ?? obj.document?.height ?? obj.bounds?.height ?? 100) || 100;
        const cx = Number(obj.bounds?.x ?? obj.x ?? obj.document?.x ?? 0) + w * 0.5;
        const cy = Number(obj.bounds?.y ?? obj.y ?? obj.document?.y ?? 0) + h * 0.5;
        const dx = cx - vpCenterX;
        const dy = cy - vpCenterY;
        distSq = Number.isFinite(dx) && Number.isFinite(dy) ? (dx * dx + dy * dy) : 0;
        if (isToken && (obj.hover || obj.isPreview)) {
          screenPx = Infinity;
        } else {
          const ringBoost = (isToken && obj.document?.ring?.enabled)
            ? Math.min(1.4, Math.max(1, Number(obj.document?.ring?.subject?.scale) || 1))
            : 1;
          screenPx = Math.max(w, h) * stageScale * ringBoost;
        }
      }
      for (let j = 0; j < vids.length; j++) {
        const v = vids[j];
        if (protectedVideos.has(v)) continue;
        // Never pause unmuted audible video tiles/tokens when panning off-screen, to avoid cutting or desyncing audio
        if (v && v.muted === false && Number(v.volume) > 0) {
          _videoLodMeta.set(v, { minIntervalMs: 0, screenPx: Infinity, protected: true });
          if (_culledVideos.delete(v) && v.paused && !v.ended) {
            try {
              Promise.resolve(v.play?.()).catch(() => {});
              perfStats.videoResumed++;
            } catch {}
          }
          continue;
        }
        const prev = ownership.get(v);
        if (!prev) {
          ownership.set(v, { inView, screenPx, priority: isPriority, distSq, isToken });
        } else {
          prev.inView = Boolean(prev.inView || inView);
          prev.priority = Boolean(prev.priority || isPriority);
          if (!isToken) prev.isToken = false; // Shared with a tile -> treat as tile
          if (inView) {
            if (screenPx > prev.screenPx) prev.screenPx = screenPx;
            if (distSq < prev.distSq) prev.distSq = distSq;
          }
        }
      }
    }
  };

  visitPlaceables(c.tokens?.placeables, true);
  visitPlaceables(c.tokens?.preview?.children, true);
  visitPlaceables(c.tokens?._configPreview?.children, true);
  visitPlaceables(c.tiles?.placeables, false);
  visitPlaceables(c.tiles?.preview?.children, false);
  visitPlaceables(c.tiles?._configPreview?.children, false);

  // Enforce concurrent active video-token budget so distant/dense scenes do not saturate the HW video decoder
  const tokenCandidates = [];
  let smallCandidateCount = 0;
  for (const [video, info] of ownership.entries()) {
    if (!info.inView || !info.isToken || info.priority) continue;
    if (info.screenPx < MIN_VISIBLE_VIDEO_TOKEN_PX) {
      info.budgetCulled = true;
      continue;
    }
    if (info.screenPx < 72) smallCandidateCount++;
    tokenCandidates.push([video, info]);
  }
  const activeBudget = (tokenCandidates.length > MAX_ACTIVE_SMALL_VIDEO_TOKENS && smallCandidateCount === tokenCandidates.length)
    ? MAX_ACTIVE_SMALL_VIDEO_TOKENS
    : MAX_ACTIVE_VIDEO_TOKENS;
  if (tokenCandidates.length > activeBudget) {
    tokenCandidates.sort((a, b) => {
      const bucketA = Math.floor(a[1].screenPx / 32);
      const bucketB = Math.floor(b[1].screenPx / 32);
      if (bucketB !== bucketA) return bucketB - bucketA;
      return a[1].distSq - b[1].distSq;
    });
    for (let i = activeBudget; i < tokenCandidates.length; i++) {
      tokenCandidates[i][1].budgetCulled = true;
    }
  }

  let paused = 0;
  let resumed = 0;
  for (const [video, info] of ownership.entries()) {
    const shouldPlay = Boolean(info.inView && !info.budgetCulled);
    if (shouldPlay) {
      const maxPx = info.screenPx ?? Infinity;
      _videoLodMeta.set(video, {
        minIntervalMs: resolveVideoMinIntervalMs(maxPx),
        screenPx: maxPx,
        protected: false
      });
      if (_culledVideos.has(video)) {
        _culledVideos.delete(video);
        try {
          if (video.paused && !video.ended) {
            Promise.resolve(video.play?.()).catch(() => {});
            perfStats.videoResumed++;
            resumed++;
          }
        } catch {}
      }
    } else {
      _videoLodMeta.set(video, { minIntervalMs: 0, screenPx: 0, protected: false });
      if (!video.paused && !video.ended) {
        try {
          video.pause?.();
          _culledVideos.add(video);
          perfStats.videoPaused++;
          if (info.budgetCulled) perfStats.videoBudgetPaused++;
          paused++;
        } catch {}
      }
    }
  }

  // Drop stale references to videos whose tokens/tiles were removed
  for (const video of Array.from(_culledVideos)) {
    if (!ownership.has(video)) _culledVideos.delete(video);
  }

  return { paused, resumed, tracked: ownership.size };
}

function scheduleVideoCullingSync(delayMs = 80, trailingDebounce = false) {
  if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfVideoCulling) return;
  if (trailingDebounce) {
    if (_videoCullTimer !== null) {
      clearTimeout(_videoCullTimer);
      _videoCullTimer = null;
    }
    _videoCullTimer = setTimeout(() => {
      _videoCullTimer = null;
      _videoCullLastRun = performance.now();
      syncVideoTextureCulling();
    }, Math.max(16, delayMs));
    return;
  }
  if (_videoCullTimer !== null) return;
  const now = performance.now();
  const wait = Math.max(16, delayMs - Math.max(0, now - _videoCullLastRun));
  _videoCullTimer = setTimeout(() => {
    _videoCullTimer = null;
    _videoCullLastRun = performance.now();
    syncVideoTextureCulling();
  }, wait);
}

// ---------------------------------------------------------------------------
// Lifecycle Installer
// ---------------------------------------------------------------------------

export function installGpuPerfEngine() {
  if (_gpuInstalled) return;
  _gpuInstalled = true;

  applyDisableUiBlur();
  if (globalThis.game?.settings?.get?.("core", "noCanvas")) return;

  const primeActive = isPrimePerfActive();
  if (primeActive) {
    console.info(`${MODULE_ID} | Prime Performance (fvtt-perf-optim) detected; yielding overlapping GPU patches to avoid double-wrapping.`);
  } else {
    patchWallSprites();
    patchControlIcons();
    patchDoorControls();
    patchDnd5eMapLocationIcons();
    patchTokenUiSprites();
  }

  patchVideoResourceUpdates();
  patchVideoCanPlayStagger();
  patchSharedVideoTokenPool();
  if (!_videoVisibilityBound && typeof globalThis.document?.addEventListener === "function") {
    _videoVisibilityBound = true;
    globalThis.document.addEventListener("visibilitychange", () => {
      // rAF pauses on background tabs; flush queued video canplay callbacks so TextureLoader
      // does not hit its stall timeout while the user is switched to another tab.
      if (globalThis.document?.hidden && _deferredCanPlayQueue.length > 0) {
        clearDeferredCanPlayQueue();
      }
      syncVideoTextureCulling();
    });
  }

  Hooks.once("ready", () => {
    patchVideoResourceUpdates();
    patchVideoCanPlayStagger();
    patchSharedVideoTokenPool();
    patchVideoThumbnailCache();
    patchSequencerEmptyLayer();
    if (!isPrimePerfActive()) {
      patchDnd5eMapLocationIcons();
      patchDnd5eHpBars();
    }
  });

  Hooks.on("canvasReady", () => {
    patchSequencerEmptyLayer();
    attachCursorCuller();
    if (!isPrimePerfActive()) {
      patchDnd5eMapLocationIcons();
      patchDnd5eHpBars();
      patchInterfaceVoidFilter();
      patchEmptyEffectPassesBypass();
      attachTokenUiBatcher();
      attachWallsBatcher();
      applyLightingRenderScale(true);
    } else {
      syncStageAntiAliasing();
    }
    applyDisableUiBlur();
    scheduleVideoCullingSync(16);
    setTimeout(() => syncVideoTextureCulling(), 300);
  });

  Hooks.on("canvasPan", () => {
    scheduleVideoCullingSync(180, true);
  });
  Hooks.on("hoverToken", () => scheduleVideoCullingSync(16));
  Hooks.on("controlToken", () => scheduleVideoCullingSync(16));
  Hooks.on("visibilityRefresh", () => scheduleVideoCullingSync(120));
  Hooks.on("refreshToken", () => scheduleVideoCullingSync(150));
  Hooks.on("updateToken", () => scheduleVideoCullingSync(100));
  Hooks.on("createToken", () => {
    if (!isPrimePerfActive()) applyLightingRenderScale();
    scheduleVideoCullingSync(200);
  });
  Hooks.on("deleteToken", () => {
    if (!isPrimePerfActive()) applyLightingRenderScale();
    scheduleSharedVideoPoolPrune(200);
    scheduleVideoCullingSync(100);
  });
  Hooks.on("destroyToken", () => scheduleSharedVideoPoolPrune(200));
  Hooks.on("updateTile", () => scheduleVideoCullingSync(120));

  Hooks.on("canvasTearDown", () => {
    _lastLightingScaleFastSig = "";
    _lastLightingScaleEffects = null;
    detachTokenUiBatcher();
    detachWallsBatcher();
    detachCursorCuller();
    restoreCulledVideos();
    clearDeferredCanPlayQueue({ preserveUnfinished: true });
    pruneSharedVideoPool(true);
    disposeStageFxaaFilter();
  });

  Hooks.on("lightingRefresh", () => {
    if (!isPrimePerfActive()) applyLightingRenderScale();
  });

  Hooks.on("canvasResize", () => {
    if (!isPrimePerfActive()) applyLightingRenderScale(true);
  });

  applyDisableUiBlur();
}

let _lastSpriteIconsSig = null;
let _lastTokenBarsSig = null;

export function refreshGpuPerfSettings() {
  applyDisableUiBlur();
  if ((!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfVideoCulling) && _deferredCanPlayQueue.length) {
    flushDeferredCanPlayQueue();
  }
  syncVideoTextureCulling();
  if (isPrimePerfActive()) {
    syncStageAntiAliasing();
    return;
  }
  applyLightingRenderScale(true);
  const tokenBarsSig = `${PERF_CONFIG.perfEnabled ? 1 : 0}:${PERF_CONFIG.perfTokenUiBatching ? 1 : 0}`;
  if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfTokenUiBatching) {
    clearTokenUiBitmapCaches();
    _lastTokenBarsSig = tokenBarsSig;
  } else if (tokenBarsSig !== _lastTokenBarsSig) {
    _lastTokenBarsSig = tokenBarsSig;
    refreshTokenBars();
  }
  const spriteIconsSig = `${PERF_CONFIG.perfEnabled ? 1 : 0}:${PERF_CONFIG.perfWallSprites ? 1 : 0}:${PERF_CONFIG.perfControlIconCache ? 1 : 0}`;
  if (spriteIconsSig === _lastSpriteIconsSig) return;
  _lastSpriteIconsSig = spriteIconsSig;
  const walls = globalThis.canvas?.walls?.placeables;
  if (walls?.length) {
    for (const w of walls) {
      w.renderFlags?.set?.({ refreshLine: true, refreshEndpoints: true });
    }
  }
  const notes = globalThis.canvas?.notes?.placeables;
  if (notes?.length) {
    for (const n of notes) {
      if (n.controlIcon && !n.controlIcon.destroyed) {
        try { n.controlIcon._refresh?.(); } catch {}
      }
    }
  }
  // Avoid touching `canvas.templates.placeables` which triggers Foundry v14's `Scene#templates` deprecation warning.
  const templates = globalThis.canvas?.templates?.objects?.children;
  if (templates?.length) {
    for (const tpl of templates) {
      if (tpl.controlIcon && !tpl.controlIcon.destroyed) {
        try { tpl.controlIcon._refresh?.(); } catch {}
      }
    }
  }
  const doors = globalThis.canvas?.controls?.doors?.children;
  if (doors?.length) {
    for (const d of doors) {
      if (d && !d.destroyed && typeof d.draw === "function") {
        try { Promise.resolve(d.draw()).catch(() => {}); } catch {}
      }
    }
  }
  const sounds = globalThis.canvas?.sounds?.placeables;
  if (sounds?.length) {
    for (const s of sounds) {
      if (s.controlIcon && !s.controlIcon.destroyed) {
        try { s.controlIcon._refresh?.(); } catch {}
      }
    }
  }
  const lights = globalThis.canvas?.lighting?.placeables;
  if (lights?.length) {
    for (const l of lights) {
      if (l.controlIcon && !l.controlIcon.destroyed) {
        try { l.controlIcon._refresh?.(); } catch {}
      }
    }
  }
}
