import { MODULE_ID, hasTokenPermissionLazy, hasPlayerOwnerLazy } from "./utils.mjs";
import {
  PERF_CONFIG,
  perfStats,
  isAgPerfCoreActive,
  isEmpyreaApiActive,
  wrapFoundryMethod,
  wrapPathMethod
} from "./perf-patcher.mjs";
import {
  coordinateAnimatedVisionWithWorker,
  clearActiveWorkerApply,
  installVisionWorkerPatch,
  invalidateVisionWorkerState,
  prewarmVisionWorkerForCanvas,
  teardownVisionWorker
} from "./perf-vision-worker.mjs";

/**
 * Boundless CPU & Perception Optimizer (Foundry VTT v14+).
 * Focused, proven CPU-pipeline optimizations active on all scenes:
 *  1. FogManager#commit trailing throttle (with movement-loss guard & sync flush on save/teardown).
 *  2. CanvasOcclusionMask trailing throttle + PerceptionManager occlusion visibility guard.
 *  3. Adaptive drag-pipeline coalescing (with sync flush before drop/waypoint) + measureMovementPath memoization.
 *  4. Exact-points geometry cache on PointEffectSource#_updateGeometry (skips redundant re-triangulation).
 *  5. TextEditor.enrichHTML LRU cache (non-rollData).
 *
 * Automatically yields overlapping CPU patches when `ag-perf-core` is active.
 */

let _cpuInstalled = false;
let _enrichObserver = null;
let _panDeferrer = null;

export function setEnrichObserver(fn) {
  _enrichObserver = typeof fn === "function" ? fn : null;
}

export function createPanHoverDeferrer({
  isEnabled = () => Boolean(PERF_CONFIG.perfEnabled && PERF_CONFIG.perfCpuPerception && PERF_CONFIG.perfPanDeferHover),
  restoreDelayMs = 150,
  getView = () => globalThis.canvas?.app?.view ?? null,
  isCanvasReady = () => Boolean(globalThis.canvas?.ready),
  triggerEmulateMove = () => globalThis.foundry?.canvas?.interaction?.MouseInteractionManager?.emulateMoveEvent?.(),
  onDefer = () => { perfStats.panHoverDeferred++; }
} = {}) {
  let moving = false;
  let leftDown = false;
  let timerId = null;
  let view = null;

  const finish = (refreshHover = true) => {
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
    const wasMoving = moving;
    const prevView = view;
    moving = false;
    view = null;
    if (wasMoving && refreshHover && isCanvasReady() && getView() === prevView) {
      try { triggerEmulateMove(); } catch {}
    }
  };

  return {
    onPan() {
      if (!isEnabled() || !isCanvasReady() || leftDown) return;
      if (!moving) {
        moving = true;
        view = getView();
      }
      if (timerId !== null) clearTimeout(timerId);
      timerId = setTimeout(() => finish(true), restoreDelayMs);
    },
    onPointerDown(event) {
      if (event?.button === 0) leftDown = true;
      finish(true);
    },
    onPointerUp(event) {
      if (event?.button === 0) leftDown = false;
    },
    onPointerCancel() {
      leftDown = false;
      finish(true);
    },
    onBlur() {
      leftDown = false;
      finish(true);
    },
    onTearDown() {
      finish(false);
    },
    shouldDefer() {
      if (!moving || leftDown || !isEnabled()) return false;
      onDefer();
      return true;
    },
    isMoving: () => moving,
    finish
  };
}

function installPanDeferHover() {
  if (_panDeferrer) return;
  const deferrer = createPanHoverDeferrer();
  const reg = wrapFoundryMethod("MouseInteractionManager", "emulateMoveEvent", function (wrapped, ...args) {
    if (deferrer.shouldDefer()) return;
    return wrapped(...args);
  }, { key: "cpu:panDeferHover", type: "MIXED", staticOnly: true });
  if (!reg) return;
  _panDeferrer = deferrer;

  Hooks.on("canvasPan", (_canvas, pos) => {
    deferrer.onPan();
    if (!_deferredOffscreenVisTokens.size) {
      _lastOffscreenPanX = NaN;
      return;
    }
    const px = Number(pos?.x ?? globalThis.canvas?.stage?.pivot?.x);
    const py = Number(pos?.y ?? globalThis.canvas?.stage?.pivot?.y);
    const ps = Number(pos?.scale ?? globalThis.canvas?.stage?.scale?.x);
    if (
      Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(ps) &&
      Number.isFinite(_lastOffscreenPanX) &&
      Math.abs(px - _lastOffscreenPanX) < 120 &&
      Math.abs(py - _lastOffscreenPanY) < 120 &&
      Math.abs(ps - _lastOffscreenPanScale) < 0.03
    ) {
      return;
    }
    _lastOffscreenPanX = px;
    _lastOffscreenPanY = py;
    _lastOffscreenPanScale = ps;
    flushDeferredOffscreenTokenVisibility(true);
  });
  Hooks.on("canvasTearDown", () => deferrer.onTearDown());
  if (typeof globalThis.window?.addEventListener === "function") {
    window.addEventListener("pointerdown", (e) => deferrer.onPointerDown(e), { capture: true, passive: true });
    window.addEventListener("pointerup", (e) => deferrer.onPointerUp(e), { capture: true, passive: true });
    window.addEventListener("pointercancel", () => deferrer.onPointerCancel(), { capture: true, passive: true });
    window.addEventListener("blur", () => deferrer.onBlur());
  }
}

let _exploredVer = 0;
let _geometryVer = 1;
let _edgeVer = 0;
let _globalGeomVer = 1;
let _spatialGeomVer = 0;
const SPATIAL_GEO_LOG_MAX = 64;
/** @type {Array<{ ver: number, minX: number, minY: number, maxX: number, maxY: number }>} */
const _spatialGeoLog = [];
const EDGE_INC_MAX_DIRTY = 96;
/** @type {WeakMap<object, { initialized: boolean, fullRebuild: boolean, levelId: string, expectedSize: number, coords: Map<object, { ax: number, ay: number, bx: number, by: number, type: unknown }>, added: Set<object>, removed: Set<object> }>} */
let _edgeIncState = new WeakMap();
let _activeIdentifyEdges = null;
let _suppressEdgeSpatialLogDepth = 0;
let _perceptionVer = 0;
let _lastDynamicEdgeMutationMs = -Infinity;
const DYNAMIC_EDGE_SYNC_WINDOW_MS = 250;

export function syncEdgeCoordMutations(ce, st) {
  if (!ce || !st || !st.initialized || st.fullRebuild || !st.coords) return false;
  if (typeof ce.size === "number" && ce.size !== st.expectedSize) return false;
  let dirtyCount = st.added.size + st.removed.size;
  if (dirtyCount > EDGE_INC_MAX_DIRTY) return false;

  const isMapCoords = typeof st.coords.size === "number";
  let matchedCoords = 0;
  const newlyAdded = [];
  const mutated = [];

  for (const e of ce.values()) {
    if (!e || !e.a || !e.b) continue;
    const snap = st.coords.get(e);
    if (!snap) {
      if (!st.added.has(e)) {
        newlyAdded.push(e);
        dirtyCount++;
      }
    } else {
      matchedCoords++;
      if (
        e.a.x !== snap.ax ||
        e.a.y !== snap.ay ||
        e.b.x !== snap.bx ||
        e.b.y !== snap.by ||
        (snap.type !== undefined && e.type !== snap.type)
      ) {
        mutated.push({ e, snap });
        if (!st.removed.has(e)) dirtyCount++;
        if (!st.added.has(e)) dirtyCount++;
      }
    }
    if (dirtyCount > EDGE_INC_MAX_DIRTY) {
      if (mutated.length > 0 || newlyAdded.length > 0) {
        notifyDynamicEdgeMutation(performance.now(), null);
      }
      return false;
    }
  }

  // Detect silent edge replacement or deletion bypassing CanvasEdges.set/delete (same Map size, different object)
  if (isMapCoords) {
    let removedFromCoords = 0;
    for (const rem of st.removed) {
      if (!st.added.has(rem) && st.coords.has(rem)) removedFromCoords++;
    }
    if ((matchedCoords + removedFromCoords) !== st.coords.size) {
      notifyDynamicEdgeMutation(performance.now(), null);
      return false;
    }
  }

  for (let i = 0; i < newlyAdded.length; i++) {
    const e = newlyAdded[i];
    st.added.add(e);
    notifyDynamicEdgeMutation(performance.now(), e);
  }
  for (let i = 0; i < mutated.length; i++) {
    const { e, snap } = mutated[i];
    st.removed.add(e);
    st.added.add(e);
    recordSpatialGeometryMutation(snap.ax, snap.ay, snap.bx, snap.by);
    notifyDynamicEdgeMutation(performance.now(), e);
  }
  return true;
}

function recordEdgeCoordSnapshots(edgesIterable, coords) {
  for (const e of edgesIterable) {
    if (!e || !e.a || !e.b) continue;
    const prev = coords.get(e);
    if (prev) {
      prev.ax = e.a.x;
      prev.ay = e.a.y;
      prev.bx = e.b.x;
      prev.by = e.b.y;
      prev.type = e.type;
    } else {
      coords.set(e, { ax: e.a.x, ay: e.a.y, bx: e.b.x, by: e.b.y, type: e.type });
    }
  }
}

export function applyIncrementalEdgeIntersections(edgesIterable, levelId, added, removed) {
  const removeRefs = (targetEdge) => {
    const list = targetEdge?.intersections?.[levelId];
    if (list?.length) {
      for (let i = 0; i < list.length; i++) {
        const other = list[i]?.edge;
        const otherList = other?.intersections?.[levelId];
        if (!otherList?.length) continue;
        let write = 0;
        for (let j = 0; j < otherList.length; j++) {
          if (otherList[j]?.edge !== targetEdge) otherList[write++] = otherList[j];
        }
        if (write === 0) delete other.intersections[levelId];
        else otherList.length = write;
      }
    }
    if (targetEdge?.intersections) delete targetEdge.intersections[levelId];
  };

  if (removed?.size) {
    for (const oldEdge of removed) removeRefs(oldEdge);
  }
  if (!added?.size) return;

  const addedArr = [];
  const addedIdx = new Map();
  for (const newEdge of added) {
    if (!newEdge || !newEdge.a || !newEdge.b) continue;
    removeRefs(newEdge);
    addedIdx.set(newEdge, addedArr.length);
    addedArr.push(newEdge);
  }
  if (!addedArr.length) return;

  // Materialize single-use iterators (e.g. Map.prototype.values()) once so every added edge scans all edges
  const allEdges = Array.isArray(edgesIterable) ? edgesIterable : Array.from(edgesIterable);
  const allLen = allEdges.length;
  for (let i = 0; i < addedArr.length; i++) {
    const e1 = addedArr[i];
    const x0 = e1.a.x < e1.b.x ? e1.a.x : e1.b.x;
    const x1 = e1.a.x < e1.b.x ? e1.b.x : e1.a.x;
    const y0 = e1.a.y < e1.b.y ? e1.a.y : e1.b.y;
    const y1 = e1.a.y < e1.b.y ? e1.b.y : e1.a.y;
    for (let j = 0; j < allLen; j++) {
      const other = allEdges[j];
      if (!other || other === e1 || !other.a || !other.b) continue;
      const otherIdx = addedIdx.get(other);
      if (otherIdx !== undefined && otherIdx <= i) continue;
      const ox0 = other.a.x < other.b.x ? other.a.x : other.b.x;
      const ox1 = other.a.x < other.b.x ? other.b.x : other.a.x;
      if (ox0 > x1 || ox1 < x0) continue;
      const oy0 = other.a.y < other.b.y ? other.a.y : other.b.y;
      const oy1 = other.a.y < other.b.y ? other.b.y : other.a.y;
      if (oy0 > y1 || oy1 < y0) continue;
      e1.recordIntersections(other, levelId);
    }
  }
}

function hasActiveSurfaceRegions(c) {
  const scene = c?.scene;
  if (typeof scene?.getSurfaces === "function") {
    try {
      const list = scene.getSurfaces({ level: c?.level?.id, exposure: true });
      return Boolean(list && list.length > 0);
    } catch {}
  }
  const regs = scene?.regions ?? c?.regions?.placeables;
  if (!regs) return false;
  for (const r of regs) {
    if (r?.active === false) continue;
    const behaviors = r?.behaviors ?? r?.document?.behaviors;
    if (!behaviors) continue;
    for (const b of behaviors) {
      if (b && !b.disabled && b.type === "defineSurface") return true;
    }
  }
  return false;
}

export function recordGlobalGeometryMutation() {
  _globalGeomVer++;
  _spatialGeoLog.length = 0;
}

export function recordSpatialGeometryMutation(minX, minY, maxX, maxY) {
  if (
    !Number.isFinite(minX) ||
    !Number.isFinite(minY) ||
    !Number.isFinite(maxX) ||
    !Number.isFinite(maxY)
  ) {
    recordGlobalGeometryMutation();
    return;
  }
  _spatialGeomVer++;
  _spatialGeoLog.push({
    ver: _spatialGeomVer,
    minX: Math.min(minX, maxX),
    minY: Math.min(minY, maxY),
    maxX: Math.max(minX, maxX),
    maxY: Math.max(minY, maxY)
  });
  if (_spatialGeoLog.length > SPATIAL_GEO_LOG_MAX) {
    _spatialGeoLog.shift();
  }
}

export function doesCircleIntersectAnySpatialChangeSince(sinceVer, cx, cy, radius) {
  if (_spatialGeomVer <= sinceVer) return false;
  if (!_spatialGeoLog.length || _spatialGeoLog[0].ver > sinceVer + 1) return true;
  const r2 = radius * radius;
  for (let i = _spatialGeoLog.length - 1; i >= 0; i--) {
    const e = _spatialGeoLog[i];
    if (e.ver <= sinceVer) break;
    const closestX = cx < e.minX ? e.minX : (cx > e.maxX ? e.maxX : cx);
    const closestY = cy < e.minY ? e.minY : (cy > e.maxY ? e.maxY : cy);
    const dx = cx - closestX;
    const dy = cy - closestY;
    if ((dx * dx + dy * dy) <= r2) return true;
  }
  return false;
}

export function isDynamicEdgeAnimating(now = performance.now()) {
  return (now - _lastDynamicEdgeMutationMs) < DYNAMIC_EDGE_SYNC_WINDOW_MS;
}

export function notifyDynamicEdgeMutation(now = performance.now(), edge = null, { skipSpatialLog = false } = {}) {
  _edgeVer++;
  if (!skipSpatialLog) {
    if (edge?.a && edge?.b) {
      recordSpatialGeometryMutation(edge.a.x, edge.a.y, edge.b.x, edge.b.y);
    } else {
      recordGlobalGeometryMutation();
    }
  }
  _lastDynamicEdgeMutationMs = now;
  if (_cellVisCache.size) _cellVisCache.clear();
  _lightSrcGlobalSig = "";
  invalidateVisionWorkerState();
}
const _enrichCache = new Map();
let _enrichGen = 0;
const _fogGuardSnap = new Map();
const _visPointsCache = new WeakMap();
const _cellVisCache = new Map();
const _cellFogCache = new Map();
const _animSourceState = new WeakMap();
const _animFlushTimers = new Set();
let _animUpdateCtx = null;

function clearEnrichCache() {
  _enrichGen++;
  _enrichCache.clear();
}
let _measureCaches = new WeakMap();

let _visGuardToken = null;
let _visGuardWasVisible = false;

const _dragQ = { last: 0, pending: null, timerId: null, rafId: null };
let _dragRecalcMs = 0;
let _dragRulerMs = 0;

// ---------------------------------------------------------------------------
// Helpers (exported for unit tests)
// ---------------------------------------------------------------------------

export function buildMeasureCacheKey(waypoints, options) {
  let opts = "";
  for (const [k, v] of Object.entries(options ?? {})) {
    if (typeof v === "function" || (v !== null && typeof v === "object")) return null;
    opts += `${k}=${String(v)};`;
  }
  const exact = waypoints.length <= 12;
  let exactKey = "";
  let h1 = waypoints.length | 0;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < waypoints.length; i++) {
    const w = waypoints[i];
    if (!Number.isFinite(w?.x) || !Number.isFinite(w?.y)) return null;
    if (w.terrain != null || w.cost != null) return null;
    const qx = Math.round(w.x * 16) | 0;
    const qy = Math.round(w.y * 16) | 0;
    const elevUndef = w.elevation === undefined;
    const elevNull = w.elevation === null;
    const qElev = (elevUndef || elevNull) ? 0 : (Math.round(w.elevation * 8) | 0);
    const flags = (w.checkpoint ? 1 : 0) | (w.explicit ? 2 : 0) | (w.snapped ? 4 : 0) | (w.intermediate ? 8 : 0);
    if (exact) {
      const eStr = elevUndef ? "u" : (elevNull ? "n" : String(qElev));
      exactKey += `${qx},${qy},${eStr},${w.action ?? ""},${w.level ?? ""},${w.width ?? ""},${w.height ?? ""},${w.depth ?? ""},${w.shape ?? ""},${flags};`;
    } else {
      h1 = (Math.imul(h1, 33) ^ qx) | 0;
      h2 = (Math.imul(h2, 31) ^ qy) | 0;
      h2 = (Math.imul(h2, 31) ^ (elevUndef ? 0x55aa55aa : (elevNull ? 0x33cc33cc : qElev))) | 0;
      if (w.action) {
        for (let c = 0; c < w.action.length; c++) {
          h1 = (Math.imul(h1, 31) ^ w.action.charCodeAt(c)) | 0;
        }
      }
      if (w.level) {
        for (let c = 0; c < w.level.length; c++) {
          h2 = (Math.imul(h2, 31) ^ w.level.charCodeAt(c)) | 0;
        }
      }
      if (w.width != null) h1 = (Math.imul(h1, 17) ^ Math.round(w.width * 16)) | 0;
      if (w.height != null) h2 = (Math.imul(h2, 17) ^ Math.round(w.height * 16)) | 0;
      if (w.depth != null) h1 = (Math.imul(h1, 13) ^ Math.round(w.depth * 16)) | 0;
      if (w.shape != null) h2 = (Math.imul(h2, 13) ^ (w.shape | 0)) | 0;
      h1 = (h1 + flags) | 0;
    }
  }
  if (exact) return `E:${exactKey}|${opts}`;
  const first = waypoints[0];
  const last = waypoints[waypoints.length - 1];
  return `${h1},${h2},${Math.round(first.x * 16)},${Math.round(first.y * 16)},${Math.round(last.x * 16)},${Math.round(last.y * 16)}|${opts}`;
}

export function cloneMeasureResult(r) {
  if (!r || typeof r !== "object") return r;
  const out = { ...r };
  if (Array.isArray(r.spaces)) out.spaces = r.spaces.map((o) => (o && typeof o === "object" ? { ...o } : o));
  if (Array.isArray(r.waypoints)) {
    out.waypoints = r.waypoints.map((o) => (o && typeof o === "object" ? { ...o, forward: null, backward: null } : o));
  }
  if (Array.isArray(r.segments)) {
    out.segments = r.segments.map((seg, i) => {
      if (!seg || typeof seg !== "object") return seg;
      const copy = { ...seg };
      if (Array.isArray(out.waypoints)) {
        const fromWp = out.waypoints[i];
        const toWp = out.waypoints[i + 1];
        if (fromWp && typeof fromWp === "object") {
          copy.from = fromWp;
          fromWp.forward = copy;
        }
        if (toWp && typeof toWp === "object") {
          copy.to = toWp;
          toWp.backward = copy;
        }
      }
      return copy;
    });
  }
  return out;
}

export function safeValuesEqual(a, b, depth = 0) {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || depth > 3) return false;
  if (a instanceof Number || b instanceof Number) {
    return (a instanceof Number && b instanceof Number) && Object.is(a.valueOf(), b.valueOf());
  }
  if (a instanceof Date || b instanceof Date) {
    return (a instanceof Date && b instanceof Date) && Object.is(a.getTime(), b.getTime());
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!safeValuesEqual(a[i], b[i], depth + 1)) return false;
    return true;
  }
  const pa = Object.getPrototypeOf(a);
  const pb = Object.getPrototypeOf(b);
  if (pa !== pb || (pa !== Object.prototype && pa !== null)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) {
    const k = ka[i];
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!safeValuesEqual(a[k], b[k], depth + 1)) return false;
  }
  return true;
}

function makeTickerThrottle(methodName, getMs, statKeys, opts = {}) {
  const st = { last: 0, timerId: null, lastSelf: null, lastArgs: null, dirty: false, inTrailing: false };
  const wrapper = function (wrapped, ...args) {
    const ms = getMs();
    if (!ms) return wrapped(...args);
    if (st.inTrailing) {
      st.last = performance.now();
      st.dirty = false;
      const result = wrapped(...args);
      opts.onRun?.();
      return result;
    }
    const now = performance.now();
    const elapsed = now - st.last;
    if ((elapsed >= ms) || opts.force?.()) {
      st.last = now;
      st.dirty = false;
      st.lastSelf = null;
      st.lastArgs = null;
      if (st.timerId !== null) {
        clearTimeout(st.timerId);
        st.timerId = null;
      }
      perfStats[statKeys.run]++;
      const result = wrapped(...args);
      opts.onRun?.();
      return result;
    }
    perfStats[statKeys.skip]++;
    st.dirty = true;
    st.lastSelf = this;
    st.lastArgs = args;
    if (st.timerId === null) {
      const delay = Math.max(1, Math.ceil(ms - elapsed));
      st.timerId = setTimeout(() => {
        st.timerId = null;
        const self = st.lastSelf;
        const args2 = st.lastArgs;
        st.lastSelf = null;
        st.lastArgs = null;
        if (!self || self.destroyed || !globalThis.canvas?.ready || typeof self[methodName] !== "function") return;
        st.dirty = false;
        perfStats[statKeys.trail]++;
        st.inTrailing = true;
        try {
          self[methodName](...(args2 ?? []));
        } catch (err) {
          console.error(`${MODULE_ID} | throttle trailing error:`, err);
        } finally {
          st.inTrailing = false;
        }
      }, delay);
    }
  };
  return {
    wrapper,
    flush: (targetSelf) => {
      if (st.timerId !== null) { clearTimeout(st.timerId); st.timerId = null; }
      const self = targetSelf || st.lastSelf;
      const args2 = st.lastArgs;
      st.lastSelf = null;
      st.lastArgs = null;
      st.dirty = false;
      if (self && !self.destroyed && typeof self[methodName] === "function") {
        st.inTrailing = true;
        try {
          self[methodName](...(args2 ?? []));
          return true;
        } finally {
          st.inTrailing = false;
        }
      }
      return false;
    },
    flushIfDirty: (guardFn = null) => {
      if (!st.dirty) return false;
      if (st.timerId !== null) { clearTimeout(st.timerId); st.timerId = null; }
      const self = st.lastSelf;
      const args2 = st.lastArgs;
      st.lastSelf = null;
      st.lastArgs = null;
      st.dirty = false;
      if (!self || self.destroyed || typeof self[methodName] !== "function") return false;
      if (guardFn && !guardFn(self)) return false;
      perfStats[statKeys.trail]++;
      st.inTrailing = true;
      try {
        self[methodName](...(args2 ?? []));
        return true;
      } catch (err) {
        console.error(`${MODULE_ID} | throttle flush error:`, err);
        return false;
      } finally {
        st.inTrailing = false;
      }
    },
    reset: () => {
      if (st.timerId !== null) { clearTimeout(st.timerId); st.timerId = null; }
      st.last = 0;
      st.dirty = false;
      st.inTrailing = false;
      st.lastSelf = null;
      st.lastArgs = null;
    },
    isDirty: () => st.dirty
  };
}

// ---------------------------------------------------------------------------
// 1. Fog Commit & Occlusion Throttling + Occlusion Visibility Guard
// ---------------------------------------------------------------------------

function hasAnimatingVisionSource() {
  for (const vs of globalThis.canvas?.effects?.visionSources ?? []) {
    if (!vs?.active || vs.isPreview) continue;
    const obj = vs.object;
    if (obj && (obj.movementAnimationPromise || obj.animationContexts?.size > 0)) return true;
  }
  return false;
}

function fogVisionMovedFar() {
  const gridSz = Number(globalThis.canvas?.grid?.size) || 0;
  const px = gridSz > 0 ? Math.max(28, Math.round(gridSz * 0.3)) : 30;
  for (const vs of canvas.effects?.visionSources ?? []) {
    if (!vs.active || vs.isPreview) continue;
    const id = vs.sourceId ?? vs.uuid;
    const x = vs.data?.x ?? vs.x;
    const y = vs.data?.y ?? vs.y;
    const r = vs.radius ?? vs.data?.radius ?? 0;
    const rot = vs.data?.rotation ?? vs.rotation ?? 0;
    const ang = vs.data?.angle ?? 360;
    const elev = vs.elevation ?? vs.data?.elevation ?? 0;
    const lvl = vs.level?.id ?? vs.data?.level ?? "";
    const prev = _fogGuardSnap.get(id);
    if (prev === undefined) return true;
    const dx = x - prev.x;
    const dy = y - prev.y;
    if ((dx * dx + dy * dy) >= px * px || r !== prev.r || elev !== prev.elev || lvl !== prev.lvl || ang !== prev.ang) return true;
    if (ang < 360) {
      const dRot = Math.abs((((rot - prev.rot) % 360) + 540) % 360 - 180);
      if (dRot >= 10) return true;
    }
  }
  return false;
}

function fogSnapshot() {
  _fogGuardSnap.clear();
  _exploredVer++;
  for (const vs of canvas.effects?.visionSources ?? []) {
    if (!vs.active || vs.isPreview) continue;
    _fogGuardSnap.set(vs.sourceId ?? vs.uuid, {
      x: vs.data?.x ?? vs.x,
      y: vs.data?.y ?? vs.y,
      r: vs.radius ?? vs.data?.radius ?? 0,
      rot: vs.data?.rotation ?? vs.rotation ?? 0,
      ang: vs.data?.angle ?? 360,
      elev: vs.elevation ?? vs.data?.elevation ?? 0,
      lvl: vs.level?.id ?? vs.data?.level ?? ""
    });
  }
}

const _fogThrottle = makeTickerThrottle(
  "commit",
  () => {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfFogOcclusionThrottle) return 0;
    return hasAnimatingVisionSource() ? 18 : 33;
  },
  { run: "fogCommitted", skip: "fogSkipped", trail: "fogTrailing" },
  {
    force: () => {
      const vis = globalThis.canvas?.visibility?.vision;
      if (vis?.sight?.shared?.visible || vis?.light?.mask?.shared?.visible) return true;
      if (fogVisionMovedFar()) {
        perfStats.fogGuardCommitted++;
        return true;
      }
      return false;
    },
    onRun: fogSnapshot
  }
);

const _occMaskThrottle = makeTickerThrottle(
  "_updateOcclusionMask",
  () => {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfFogOcclusionThrottle) return 0;
    return hasActiveTokenMoveAnimation() ? 65 : 33;
  },
  { run: "occlusionRun", skip: "occlusionSkipped", trail: "occlusionTrailing" }
);

const _occObjThrottle = makeTickerThrottle(
  "_updateOccludedObjects",
  () => {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfFogOcclusionThrottle) return 0;
    return hasActiveTokenMoveAnimation() ? 65 : 33;
  },
  { run: "occObjRun", skip: "occObjSkipped", trail: "occObjTrailing" }
);

const _soundsThrottle = makeTickerThrottle(
  "refresh",
  () => {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfFogOcclusionThrottle) return 0;
    const sounds = globalThis.canvas?.sounds?.placeables;
    if (!sounds || sounds.length < 2) return 0;
    return hasActiveTokenMoveAnimation() ? 40 : 0;
  },
  { run: "occObjRun", skip: "animPerceptionSkipped", trail: "occObjTrailing" }
);

let _lastAnimPercUpdateMs = 0;
const ANIM_PERCEPTION_UPDATE_MIN_MS = 45;

export function isPureAnimOcclusionSoundFlags(flags) {
  if (!flags || typeof flags !== "object") return false;
  let hasTarget = false;
  for (const k in flags) {
    if (!flags[k]) continue;
    if (k === "refreshSounds" || k === "refreshOcclusionMask" || k === "refreshOcclusionStates") {
      hasTarget = true;
    } else {
      return false;
    }
  }
  return hasTarget;
}

export function shouldThrottleAnimPerceptionUpdate(flags, ctx, now = performance.now()) {
  if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfFogOcclusionThrottle) return false;
  if (!ctx || !ctx.context || !ctx.changed) return false;
  if (!isPureAnimOcclusionSoundFlags(flags)) return false;
  const { changed, context } = ctx;
  if (
    !(context.duration > 0) ||
    !(context.time > 0) ||
    context.time >= context.duration ||
    ("elevation" in changed) ||
    ("level" in changed) ||
    ("width" in changed) ||
    ("height" in changed) ||
    ("depth" in changed)
  ) {
    return false;
  }
  if (_lastAnimPercUpdateMs > 0 && (now - _lastAnimPercUpdateMs) < ANIM_PERCEPTION_UPDATE_MIN_MS) {
    return true;
  }
  _lastAnimPercUpdateMs = now;
  return false;
}

let _animPercTrailingTimer = null;
let _animPercTrailingFlags = null;

function scheduleAnimPercTrailingFlush(flags) {
  if (!flags) return;
  if (!_animPercTrailingFlags) _animPercTrailingFlags = {};
  for (const k in flags) {
    if (flags[k]) _animPercTrailingFlags[k] = true;
  }
  if (_animPercTrailingTimer !== null) return;
  _animPercTrailingTimer = setTimeout(() => {
    _animPercTrailingTimer = null;
    const pending = _animPercTrailingFlags;
    _animPercTrailingFlags = null;
    if (pending && globalThis.canvas?.ready && globalThis.canvas?.perception?.update) {
      try { globalThis.canvas.perception.update(pending); } catch {}
    }
  }, ANIM_PERCEPTION_UPDATE_MIN_MS + 10);
}

function patchFogAndOcclusion() {
  const regFog = wrapFoundryMethod("FogManager", "commit", _fogThrottle.wrapper, {
    key: "cpu:fogCommitThrottle",
    type: "MIXED"
  });

  const regSave = wrapFoundryMethod("FogManager", "save", function (wrapped, ...args) {
    if (PERF_CONFIG.perfEnabled && PERF_CONFIG.perfFogOcclusionThrottle && _fogThrottle.isDirty()) {
      try {
        if (_fogThrottle.flush(this)) perfStats.fogSaveFlushed++;
      } catch {}
    }
    const invalidateExploredCache = () => {
      _exploredVer++;
      if (_cellFogCache.size) _cellFogCache.clear();
    };
    const res = wrapped(...args);
    if (res && typeof res.then === "function") {
      return res.then((val) => {
        invalidateExploredCache();
        return val;
      }, (err) => {
        invalidateExploredCache();
        throw err;
      });
    }
    invalidateExploredCache();
    return res;
  }, { key: "cpu:fogSaveFlush", type: "WRAPPER" });

  wrapFoundryMethod("FogManager", "reset", function (wrapped, ...args) {
    _fogThrottle.reset();
    _fogGuardSnap.clear();
    const invalidateExploredCache = () => {
      _exploredVer++;
      if (_cellFogCache.size) _cellFogCache.clear();
    };
    invalidateExploredCache();
    const res = wrapped(...args);
    if (res && typeof res.then === "function") {
      return res.then((val) => {
        invalidateExploredCache();
        return val;
      }, (err) => {
        invalidateExploredCache();
        throw err;
      });
    }
    invalidateExploredCache();
    return res;
  }, { key: "cpu:fogResetInvalidate", type: "WRAPPER" });

  const regOcc1 = wrapFoundryMethod("CanvasOcclusionMask", "_updateOcclusionMask", _occMaskThrottle.wrapper, {
    key: "cpu:occMaskThrottle",
    type: "MIXED"
  });
  const regOcc2 = wrapFoundryMethod("CanvasOcclusionMask", "_updateOccludedObjects", _occObjThrottle.wrapper, {
    key: "cpu:occObjThrottle",
    type: "MIXED"
  });

  wrapFoundryMethod("SoundsLayer", "refresh", function (wrapped, ...args) {
    if (args.length > 0 && args[0] && (args[0].force || args[0].fade === false)) {
      return wrapped(...args);
    }
    return _soundsThrottle.wrapper.call(this, wrapped, ...args);
  }, {
    key: "cpu:soundsAnimRefreshThrottle",
    type: "MIXED"
  });

  const regPerc = wrapFoundryMethod("PerceptionManager", "update", function (wrapped, flags, ...rest) {
    if (
      PERF_CONFIG.perfEnabled &&
      PERF_CONFIG.perfFogOcclusionThrottle &&
      _visGuardToken &&
      flags &&
      flags.refreshOcclusion === true &&
      Object.keys(flags).length === 1 &&
      _visGuardToken.visible === _visGuardWasVisible
    ) {
      perfStats.occlusionGuardSkipped++;
      return;
    }
    if (shouldThrottleAnimPerceptionUpdate(flags, _animUpdateCtx)) {
      perfStats.animPerceptionSkipped++;
      scheduleAnimPercTrailingFlush(flags);
      return;
    }
    if (flags && _animPercTrailingFlags) {
      for (const k in flags) {
        if (flags[k]) delete _animPercTrailingFlags[k];
      }
    }
    const animTok = _animUpdateCtx?.token;
    if (animTok && (animTok.emitsLight || animTok.light?.active)) {
      animTok._blHadLight = true;
    }
    if (
      PERF_CONFIG.perfEnabled &&
      PERF_CONFIG.perfCpuPerception &&
      flags?.refreshLighting &&
      !flags.initializeLightSources &&
      !flags.refreshLightSources &&
      !flags.initializeVisionModes &&
      animTok &&
      !animTok.emitsLight &&
      !animTok.light?.active &&
      !animTok._blHadLight &&
      _animUpdateCtx.context?.duration > 0 &&
      _animUpdateCtx.context?.time > 0 &&
      _animUpdateCtx.context.time < _animUpdateCtx.context.duration
    ) {
      const nextFlags = { ...flags, refreshLighting: false };
      return wrapped(nextFlags, ...rest);
    }
    if (animTok && !animTok.emitsLight && !animTok.light?.active && flags?.refreshLighting) {
      animTok._blHadLight = false;
    }
    return wrapped(flags, ...rest);
  }, { key: "cpu:occlusionGuard", type: "MIXED", priority: 10, perfMode: "FAST" });

  const regVis = wrapFoundryMethod("Token", "_refreshVisibility", function (wrapped) {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfFogOcclusionThrottle) return wrapped();
    const prevToken = _visGuardToken;
    const prevWasVisible = _visGuardWasVisible;
    _visGuardToken = this;
    _visGuardWasVisible = this.visible;
    try { return wrapped(); }
    finally {
      _visGuardToken = prevToken;
      _visGuardWasVisible = prevWasVisible;
    }
  }, { key: "cpu:visibilityGuard", type: "WRAPPER", perfMode: "FAST" });

  return [Boolean(regFog), Boolean(regSave), Boolean(regOcc1), Boolean(regOcc2), Boolean(regPerc), Boolean(regVis)];
}

// ---------------------------------------------------------------------------
// 2. Drag Pipeline Coalescing + Measure Memoization
// ---------------------------------------------------------------------------

function getDragWindowMs(ctxCount = 1) {
  if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfDragCoalesce) return 0;
  const combined = _dragRecalcMs + _dragRulerMs;
  if (ctxCount >= 2) {
    return Math.max(24, Math.min(55, combined * 2.5));
  }
  if (combined >= 1.5) {
    return Math.min(48, combined * 2.2);
  }
  // Sub-frame coalescing: coalesce 500-1000Hz pointer storms to 1 recalc per animation frame.
  return 8;
}

function clearDragPending() {
  if (_dragQ.timerId !== null) {
    clearTimeout(_dragQ.timerId);
    _dragQ.timerId = null;
  }
  if (_dragQ.rafId !== null && typeof globalThis.cancelAnimationFrame === "function") {
    globalThis.cancelAnimationFrame(_dragQ.rafId);
    _dragQ.rafId = null;
  }
  _dragQ.pending = null;
}

let _flushingDragDest = false;
let _activeMoveDestRef = null;
let _moveCalledDest = false;
let _dragMoveBoundary = null;

function flushDragDestination(forceSync = false, overrideEvent = null) {
  if (forceSync) {
    if (_dragQ.timerId !== null) {
      clearTimeout(_dragQ.timerId);
      _dragQ.timerId = null;
    }
    if (_dragQ.rafId !== null && typeof globalThis.cancelAnimationFrame === "function") {
      globalThis.cancelAnimationFrame(_dragQ.rafId);
      _dragQ.rafId = null;
    }
  }
  const pending = _dragQ.pending;
  if (!pending) return;
  _dragQ.pending = null;
  _dragQ.last = performance.now();
  const { token, point, snap, options } = pending;
  if (!token || token.destroyed || !globalThis.canvas?.ready) return;
  if (token.layer?._draggedToken && token.layer._draggedToken !== token) return;
  if (!token.mouseInteractionManager?.interactionData?.contexts) return;
  const ovDest = overrideEvent?.interactionData?.destination;
  const finalPoint = (Number.isFinite(ovDest?.x) && Number.isFinite(ovDest?.y)) ? { x: ovDest.x, y: ovDest.y } : point;
  const finalSnap = overrideEvent ? !overrideEvent.shiftKey : snap;
  const finalOpts = options ? { ...options, snap: finalSnap } : { snap: finalSnap };
  perfStats.dragDestFlushed++;
  const t0 = performance.now();
  _flushingDragDest = true;
  try { token._updateDragDestination(finalPoint, finalOpts); }
  catch (err) { console.error(`${MODULE_ID} | drag flush error:`, err); }
  finally { _flushingDragDest = false; }
  _dragRecalcMs = performance.now() - t0;
}

export function patchDragAndMovement() {
  // Track native `_onDragLeftMove` calls via a non-conflicting WRAPPER so we:
  //  1. Coalesce ONLY core pointer-move `_updateDragDestination(event.interactionData.destination, ...)`,
  //     never throttling programmatic calls (e.g. Showstopper drag-attack `plan.center`).
  //  2. Cancel any stale queued drag timer if a MIXED drag-move module (e.g. Showstopper target lock)
  //     intercepted `_onDragLeftMove` without invoking core `_updateDragDestination`.
  wrapFoundryMethod("Token", "_onDragLeftMove", function (wrapped, event, ...rest) {
    const prevDestRef = _activeMoveDestRef;
    const prevCalled = _moveCalledDest;
    _activeMoveDestRef = event?.interactionData?.destination ?? null;
    _moveCalledDest = false;
    try {
      return wrapped(event, ...rest);
    } finally {
      if (!_moveCalledDest && _dragQ.pending && _dragQ.pending.token === this) {
        clearDragPending();
      }
      _activeMoveDestRef = prevDestRef;
      _moveCalledDest = prevCalled;
    }
  }, { key: "cpu:dragMoveTrack", type: "WRAPPER", perfMode: "FAST" });

  // Coalesce `_updateDragDestination` rather than `_onDragLeftMove` so edge-panning
  // and third-party drag hooks (e.g. Showstopper drag-attack) always run without conflict.
  const okMove = wrapFoundryMethod("Token", "_updateDragDestination", function (wrapped, point, options = {}) {
    const isNativeMoveCall = Boolean(_activeMoveDestRef && point === _activeMoveDestRef);
    if (isNativeMoveCall) _moveCalledDest = true;

    if (
      _flushingDragDest ||
      !isNativeMoveCall ||
      !PERF_CONFIG.perfEnabled ||
      !PERF_CONFIG.perfDragCoalesce ||
      !Number.isFinite(point?.x) ||
      !Number.isFinite(point?.y)
    ) {
      // Programmatic `_updateDragDestination` (e.g. Showstopper approach cell) supersedes any pending timer.
      if (!_flushingDragDest && _dragQ.pending && _dragQ.pending.token === this) {
        clearDragPending();
      }
      return wrapped(point, options);
    }

    const ctxObj = this.mouseInteractionManager?.interactionData?.contexts;
    const ctxCount = ctxObj ? Object.keys(ctxObj).length : 1;
    const ms = getDragWindowMs(ctxCount);
    const now = performance.now();
    const elapsed = now - _dragQ.last;
    if (ms === 0 || elapsed >= ms) {
      _dragQ.last = now;
      clearDragPending();
      perfStats.dragDestRun++;
      const t0 = performance.now();
      const res = wrapped(point, options);
      const cost = performance.now() - t0;
      _dragRecalcMs = _dragRecalcMs > 0 ? (_dragRecalcMs * 0.55 + cost * 0.45) : cost;
      return res;
    }

    _dragQ.pending = {
      token: this,
      point: { x: point.x, y: point.y },
      snap: Boolean(options?.snap),
      options: options && typeof options === "object" ? { ...options } : null
    };
    perfStats.dragDestSkipped++;
    if (_dragQ.timerId === null && _dragQ.rafId === null) {
      const remaining = ms - elapsed;
      if (ms <= 16 && typeof globalThis.requestAnimationFrame === "function") {
        _dragQ.rafId = globalThis.requestAnimationFrame(() => {
          _dragQ.rafId = null;
          flushDragDestination(false);
        });
      } else {
        const delay = Math.max(1, Math.ceil(remaining));
        _dragQ.timerId = setTimeout(() => {
          _dragQ.timerId = null;
          flushDragDestination(false);
        }, delay);
      }
    }
  }, { key: "cpu:dragDestCoalesce", type: "MIXED" });

  // Track async TokenRuler refresh cost during active drags so coalescing accounts for Graphics + PreciseText uploads.
  wrapFoundryMethod("Token", "_refreshRuler", function (wrapped, ...args) {
    const isDragging = Boolean(
      PERF_CONFIG.perfEnabled &&
      PERF_CONFIG.perfDragCoalesce &&
      (this.layer?._draggedToken || this.mouseInteractionManager?.interactionData?.contexts)
    );
    if (!isDragging) return wrapped(...args);
    const t0 = performance.now();
    try {
      return wrapped(...args);
    } finally {
      const cost = performance.now() - t0;
      _dragRulerMs = _dragRulerMs > 0 ? (_dragRulerMs * 0.65 + cost * 0.35) : cost;
    }
  }, { key: "cpu:dragRulerMeasure", type: "WRAPPER", perfMode: "FAST" });

  // Use LISTENER for pre-flush/cleanup hooks so Boundless always runs BEFORE any
  // WRAPPER/MIXED module (e.g. Showstopper, multi-token-edit) with zero conflict risk.
  const okDrop = wrapFoundryMethod("Token", "_onDragLeftDrop", function (event) {
    flushDragDestination(true, event);
  }, { key: "cpu:dragDropFlush", type: "LISTENER" });

  const okWaypoint = wrapFoundryMethod("Token", "_addDragWaypoint", function () {
    flushDragDestination(true);
  }, { key: "cpu:dragWaypointFlush", type: "LISTENER" });

  const okDragClick = wrapFoundryMethod("Token", "_onDragClickLeft", function (event) {
    flushDragDestination(true, event);
  }, { key: "cpu:dragClickFlush", type: "LISTENER" });

  // Skip full PIXI scene-tree hitTest during 500-1000Hz pointermove storms while actively dragging a token
  // (MouseInteractionManager receives globalpointermove on stage; pointerdown/pointerup/drop stay untouched).
  wrapPathMethod("PIXI.EventBoundary.prototype.mapPointerMove", function (wrapped, from) {
    const stage = globalThis.canvas?.stage;
    if (
      PERF_CONFIG.perfEnabled &&
      PERF_CONFIG.perfDragCoalesce &&
      stage &&
      this?.rootTarget === stage &&
      globalThis.canvas?.tokens?._draggedToken
    ) {
      const prevBoundary = _dragMoveBoundary;
      _dragMoveBoundary = this;
      try {
        return wrapped(from);
      } finally {
        _dragMoveBoundary = prevBoundary;
      }
    }
    return wrapped(from);
  }, { key: "cpu:dragMapPointerMoveTrack", type: "WRAPPER", perfMode: "FAST" });

  wrapPathMethod("PIXI.EventBoundary.prototype.hitTest", function (wrapped, x, y) {
    const stage = globalThis.canvas?.stage;
    if (_dragMoveBoundary === this && stage && this?.rootTarget === stage) {
      return stage;
    }
    return wrapped(x, y);
  }, { key: "cpu:dragSkipHitTest", type: "MIXED", perfMode: "FAST" });

  const okRemoveWp = wrapFoundryMethod("Token", "_removeDragWaypoint", function () {
    flushDragDestination(true);
  }, { key: "cpu:dragRemoveWpFlush", type: "LISTENER" });

  const okElev = wrapFoundryMethod("Token", "_changeDragElevation", function () {
    flushDragDestination(true);
  }, { key: "cpu:dragElevFlush", type: "LISTENER" });

  const okFinal = wrapFoundryMethod("Token", "_finalizeDragLeft", function () {
    clearDragPending();
    _dragRecalcMs = 0;
    _dragRulerMs = 0;
  }, { key: "cpu:dragFinalizeCleanup", type: "LISTENER" });

  const okMeasure = wrapFoundryMethod("Token", "measureMovementPath", function (wrapped, waypoints, options = {}) {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfDragCoalesce || !Array.isArray(waypoints) || waypoints.length < 2) {
      return wrapped(waypoints, options);
    }
    const baseKey = buildMeasureCacheKey(waypoints, options);
    if (baseKey === null) return wrapped(waypoints, options);
    const dragAct = globalThis.canvas?.tokens?._dragMovementAction ?? "";
    const docAct = this.document?.movementAction ?? "";
    const key = `${baseKey}|da:${dragAct}|ma:${docAct}|fv:${_exploredVer}`;
    let cache = _measureCaches.get(this);
    if (!cache) {
      cache = new Map();
      _measureCaches.set(this, cache);
    }
    const hit = cache.get(key);
    if (hit !== undefined) {
      perfStats.measureHits++;
      return cloneMeasureResult(hit);
    }
    perfStats.measureRuns++;
    const res = wrapped(waypoints, options);
    if (cache.size >= 4) cache.delete(cache.keys().next().value);
    cache.set(key, cloneMeasureResult(res));
    return res;
  }, { key: "cpu:measurePathCache", type: "MIXED" });

  return [Boolean(okMove), Boolean(okDrop), Boolean(okWaypoint), Boolean(okDragClick), Boolean(okRemoveWp), Boolean(okElev), Boolean(okFinal), Boolean(okMeasure)];
}

// ---------------------------------------------------------------------------
// 3. Exact-Points Source Geometry Cache + TextEditor.enrichHTML LRU Cache
// ---------------------------------------------------------------------------

const _enrichAllowedKeys = new Set([
  "secrets", "documents", "links", "embeds", "rolls", "custom", "relativeTo", "_embedDepth", "async"
]);

export function patchGeometryAndEnrichCaches() {
  // Skip redundant PolygonMesher triangulation when a source's polygon, origin, radius, and soft-edge offset are unchanged.
  const exactGeomCacheWrapper = function (wrapped) {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception) {
      this.__blGeomKey = null;
      return wrapped();
    }
    const shape = this._visualShape ?? this.shape;
    const pts = shape?.points;
    const origin = shape?.origin;
    const radius = shape?.config?.radius ?? 0;
    if (!pts || pts.length < 6 || !origin || !Number.isFinite(radius) || !(radius > 0)) {
      this.__blGeomKey = null;
      return wrapped();
    }
    const gridSize = globalThis.canvas?.scene?._source?.grid?.size ?? 100;
    const offset = this._flags?.renderSoftEdges
      ? (this.constructor?.EDGE_OFFSET ?? 0) * (gridSize / 100)
      : 0;
    const gKey = `${origin.x}|${origin.y}|${radius}|${offset}|${pts.length}`;
    if (this._geometry && !this._geometry.destroyed && this.__blGeomKey === gKey && this.__blGeomPts?.length === pts.length) {
      const prev = this.__blGeomPts;
      let same = true;
      for (let i = 0; i < pts.length; i++) {
        if (Math.abs(prev[i] - pts[i]) > 1e-4) { same = false; break; }
      }
      if (same) {
        perfStats.geomCacheHits++;
        return;
      }
    }
    const res = wrapped();
    if (this._geometry && !this._geometry.destroyed) {
      this.__blGeomKey = gKey;
      if (!this.__blGeomPts || this.__blGeomPts.length !== pts.length) {
        this.__blGeomPts = new Float64Array(pts.length);
      }
      this.__blGeomPts.set(pts);
    } else {
      this.__blGeomKey = null;
    }
    return res;
  };

  const okGeoms = ["PointLightSource", "PointDarknessSource", "PointVisionSource"].map((cls) =>
    Boolean(wrapFoundryMethod(cls, "_updateGeometry", exactGeomCacheWrapper, {
      key: `cpu:geomCache:${cls}`,
      type: "MIXED"
    }))
  );

  const okEnrich = wrapFoundryMethod("TextEditor", "enrichHTML", function (wrapped, content, options = {}) {
    const observe = _enrichObserver;
    const tStart = observe ? performance.now() : 0;
    const wrapObserved = (result) => {
      if (!observe) return result;
      if (result?.then) {
        return result.finally(() => {
          try { observe(tStart, performance.now()); } catch {}
        });
      }
      try { observe(tStart, performance.now()); } catch {}
      return result;
    };

    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfEnrichCache || options?.rollData || typeof content !== "string") {
      return wrapObserved(wrapped(content, options));
    }
    const o = options ?? {};
    if (o.relativeTo && !o.relativeTo.uuid) return wrapObserved(wrapped(content, options));
    // Never cache ANY inline roll syntax (`[[...]]`, including `[[/r ...]]`, `[[/roll ...]]`, `[[/gmroll ...]]`, `[[/check ...]]`, `[[lookup ...]]`)
    if (o.rolls !== false && content.includes("[[")) return wrapObserved(wrapped(content, options));
    // Never cache custom enrichers (`&Reference`, `@Check`, `@Damage`, `@Save`, `@Heal`, `@Lookup`, `@MidiTokenName`, etc.)
    // Only `@UUID[...]` and `@Compendium[...]` links are safe to cache across actor/token updates.
    if (o.custom !== false && (content.includes("[[") || /&reference\[/i.test(content) || /(?:^|[^\w])@(?!UUID\b|Compendium\b)[A-Za-z]/.test(content))) {
      return wrapObserved(wrapped(content, options));
    }
    if (o.embeds !== false && content.includes("@Embed[")) return wrapObserved(wrapped(content, options));
    for (const k in o) {
      if (!_enrichAllowedKeys.has(k)) return wrapObserved(wrapped(content, options));
    }
    const b = (v, def) => ((v ?? def) ? 1 : 0);
    const key = `${content}|s${b(o.secrets, false)}|d${b(o.documents, true)}`
      + `|l${b(o.links, true)}|e${b(o.embeds, true)}|r${b(o.rolls, true)}`
      + `|c${b(o.custom, true)}|${o.relativeTo?.uuid ?? ""}|${o._embedDepth ?? 0}`;
    const hit = _enrichCache.get(key);
    if (hit !== undefined) {
      perfStats.enrichHits++;
      if (_enrichCache.size > 1) { _enrichCache.delete(key); _enrichCache.set(key, hit); }
      return wrapObserved(Promise.resolve(hit));
    }
    perfStats.enrichMisses++;
    const gen = _enrichGen;
    const res = wrapped(content, options);
    const store = (val) => {
      if (gen !== _enrichGen) return;
      if (_enrichCache.size >= 800) _enrichCache.delete(_enrichCache.keys().next().value);
      _enrichCache.set(key, val);
    };
    if (res?.then) res.then(store, () => {});
    else store(res);
    return wrapObserved(res);
  }, { key: "cpu:enrichCache", type: "MIXED", staticOnly: true });

  return [...okGeoms, Boolean(okEnrich)];
}

// ---------------------------------------------------------------------------
// 4. Movement & Visibility Perception Optimizers
//    - TokenDocument#getVisibilityTestPoints geometry-versioned cache
//    - RenderFlags#set dedup + CanvasVisibility#restrictVisibility exact diff
//    - Token#_onAnimationUpdate adaptive initializeSources throttle (~30-45 Hz)
//    - Cell visibility cache (O3) + static light sweep skip (P8)
// ---------------------------------------------------------------------------

export function buildVisTestPointsKey(doc, geomVer) {
  if (!doc) return null;
  const x = doc.x;
  const y = doc.y;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const obj = doc.object;
  const ox = (obj && Number.isFinite(obj.x)) ? obj.x : x;
  const oy = (obj && Number.isFinite(obj.y)) ? obj.y : y;
  return `${geomVer}|${x}|${y}|${ox}|${oy}|${doc.elevation ?? 0}|${doc.width ?? 1}|${doc.height ?? 1}|${doc.depth ?? 1}|${doc.shape ?? 0}|${doc.level ?? ""}`;
}

function isPlainEmptyData(data) {
  if (data === undefined || data === null) return true;
  if (typeof data !== "object") return false;
  for (const _ in data) return false;
  return true;
}

export function createVisTestPointsWrapper(getGeomVer = () => _geometryVer) {
  return function (wrapped, data) {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception || !isPlainEmptyData(data)) {
      return wrapped(data);
    }
    const scene = globalThis.canvas?.scene;
    if (scene && this.parent && this.parent !== scene) {
      return wrapped(data);
    }
    const key = buildVisTestPointsKey(this, getGeomVer());
    if (!key) return wrapped(data);
    const cached = _visPointsCache.get(this);
    if (cached && cached.key === key) {
      perfStats.visPointsHits++;
      const pts = cached.points;
      const out = new Array(pts.length);
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        out[i] = { x: p.x, y: p.y, elevation: p.elevation };
      }
      return out;
    }
    perfStats.visPointsMisses++;
    const res = wrapped(data);
    if (Array.isArray(res)) {
      const snap = new Array(res.length);
      for (let i = 0; i < res.length; i++) {
        const p = res[i];
        snap[i] = { x: p.x, y: p.y, elevation: p.elevation };
      }
      _visPointsCache.set(this, { key, points: snap });
    }
    return res;
  };
}

function patchVisTestPointsCache() {
  return Boolean(wrapFoundryMethod("TokenDocument", "getVisibilityTestPoints", createVisTestPointsWrapper(), {
    key: "cpu:visTestPointsCache",
    type: "MIXED",
    perfMode: "FAST"
  }));
}

function rectInRange(b, s) {
  if (!b) return true;
  const nx = Math.max(b.x, Math.min(s.x, b.x + b.width));
  const ny = Math.max(b.y, Math.min(s.y, b.y + b.height));
  const dx = s.x - nx;
  const dy = s.y - ny;
  return (dx * dx + dy * dy) <= s.r * s.r;
}

export function collectBroadPhaseRanges() {
  if (globalThis.canvas?.environment?.globalLightSource?.active) return null;
  const sources = [];
  const lights = [];
  let sawUnboundedLightPerception = false;
  for (const vs of globalThis.canvas?.effects?.visionSources ?? []) {
    if (!vs.active) continue;
    let maxR = vs.data?.radius ?? vs.radius ?? 0;
    const modes = vs.object?.document?.detectionModes;
    if (modes) {
      const entries = Array.isArray(modes)
        ? modes.map((m) => [m?.id ?? "", m])
        : Object.entries(modes);
      for (const [key, m] of entries) {
        if (!m || m.enabled === false) continue;
        const modeId = m.id || key;
        // Vanilla Foundry v14 represents unlimited detection range with `range: null` (treated as Infinity)
        const range = m.range === null ? Infinity : (m.range ?? 0);
        if (range === Infinity) {
          if (modeId === "lightPerception" || (modeId === "basicSight" && maxR > 0)) {
            sawUnboundedLightPerception = true;
            continue;
          }
          return null;
        }
        if (range > 0 && typeof vs.object?.getLightRadius === "function") {
          const px = vs.object.getLightRadius(range);
          if (px > maxR) maxR = px;
        }
      }
    }
    sources.push({ x: vs.data?.x ?? vs.x ?? 0, y: vs.data?.y ?? vs.y ?? 0, r: maxR });
  }
  for (const ls of globalThis.canvas?.effects?.lightSources ?? []) {
    if (!ls.active) continue;
    const r = ls.data?.radius ?? ls.radius ?? 0;
    const x = ls.data?.x ?? ls.x ?? 0;
    const y = ls.data?.y ?? ls.y ?? 0;
    if (ls.data?.vision) sources.push({ x, y, r });
    if (sawUnboundedLightPerception) lights.push({ x, y, r });
  }
  return { sources, lights };
}

const _deferredOffscreenVisTokens = new Map();
let _deferredOffscreenVisTimer = null;
let _lastOffscreenPanX = NaN;
let _lastOffscreenPanY = NaN;
let _lastOffscreenPanScale = NaN;
let _lastRestrictVisMs = 0;
let _lastRestrictVisActive = null;
let _deferredRestrictVisTimer = null;
const ANIM_RESTRICT_VIS_MIN_MS = 100;
const ANIM_RESTRICT_VIS_DENSE_MS = 140;

export function shouldThrottleAnimRestrictVisibility(vis, now = performance.now()) {
  if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception) return false;
  if (isDynamicEdgeAnimating(now)) return false;
  if (!hasActiveTokenMoveAnimation()) return false;
  const curActive = Boolean(vis?.visible);
  if (_lastRestrictVisActive !== curActive) return false;
  const tokCount = globalThis.canvas?.tokens?.placeables?.length ?? 0;
  const minMs = tokCount >= 40 ? ANIM_RESTRICT_VIS_DENSE_MS : ANIM_RESTRICT_VIS_MIN_MS;
  return _lastRestrictVisMs > 0 && (now - _lastRestrictVisMs) < minMs;
}

function scheduleDeferredRestrictVisFlush(delayMs = 65) {
  if (_deferredRestrictVisTimer !== null) clearTimeout(_deferredRestrictVisTimer);
  _deferredRestrictVisTimer = setTimeout(() => {
    _deferredRestrictVisTimer = null;
    if (!globalThis.canvas?.ready || !globalThis.canvas.visibility?.initialized) return;
    _lastRestrictVisMs = 0;
    try {
      globalThis.canvas.visibility.restrictVisibility();
    } catch {}
  }, delayMs);
}

const OFFSCREEN_VIS_FLUSH_BATCH = 4;
const OFFSCREEN_VIS_PAN_BATCH = 5;
const ONSCREEN_MOVING_VIS_IMMEDIATE_CAP = 6;
const ONSCREEN_MOVING_VIS_RAF_BATCH = 6;
const _deferredOnScreenVisTokens = new Set();
let _deferredOnScreenVisRaf = null;

function flushDeferredOnScreenTokenVisibility() {
  _deferredOnScreenVisRaf = null;
  if (!_deferredOnScreenVisTokens.size) return 0;
  if (!globalThis.canvas?.ready) {
    _deferredOnScreenVisTokens.clear();
    return 0;
  }
  let flushed = 0;
  for (const t of Array.from(_deferredOnScreenVisTokens)) {
    _deferredOnScreenVisTokens.delete(t);
    if (!t || t.destroyed || typeof t.renderFlags?.set !== "function") continue;
    t.renderFlags.set({ refreshVisibility: true });
    flushed++;
    if (flushed >= ONSCREEN_MOVING_VIS_RAF_BATCH) break;
  }
  if (_deferredOnScreenVisTokens.size && typeof globalThis.requestAnimationFrame === "function") {
    _deferredOnScreenVisRaf = globalThis.requestAnimationFrame(flushDeferredOnScreenTokenVisibility);
  }
  return flushed;
}

function scheduleDeferredOnScreenVisFlush() {
  if (_deferredOnScreenVisRaf !== null) return;
  if (typeof globalThis.requestAnimationFrame !== "function") return;
  _deferredOnScreenVisRaf = globalThis.requestAnimationFrame(flushDeferredOnScreenTokenVisibility);
}

export function flushDeferredOffscreenTokenVisibility(onlyVisibleInViewport = false) {
  if (!_deferredOffscreenVisTokens.size) {
    if (_deferredOffscreenVisTimer !== null) {
      clearTimeout(_deferredOffscreenVisTimer);
      _deferredOffscreenVisTimer = null;
    }
    return 0;
  }
  if (!globalThis.canvas?.ready) {
    _deferredOffscreenVisTokens.clear();
    if (_deferredOffscreenVisTimer !== null) {
      clearTimeout(_deferredOffscreenVisTimer);
      _deferredOffscreenVisTimer = null;
    }
    return 0;
  }
  const vp = onlyVisibleInViewport ? getOffscreenAnimViewportRect(360) : null;
  let flushed = 0;
  for (const [t, savedFlags] of Array.from(_deferredOffscreenVisTokens.entries())) {
    if (!t || t.destroyed || typeof t.renderFlags?.set !== "function") {
      _deferredOffscreenVisTokens.delete(t);
      continue;
    }
    if (vp) {
      const tx = Number(t.x ?? t.document?.x ?? 0);
      const ty = Number(t.y ?? t.document?.y ?? 0);
      const tw = Number(t.w ?? t.bounds?.width ?? 100) || 100;
      const th = Number(t.h ?? t.bounds?.height ?? 100) || 100;
      const pad = Math.max(tw, th);
      if (tx + tw + pad < vp.minX || tx - pad > vp.maxX || ty + th + pad < vp.minY || ty - pad > vp.maxY) {
        continue;
      }
    }
    _deferredOffscreenVisTokens.delete(t);
    t.renderFlags.set(savedFlags || { refreshVisibility: true });
    flushed++;
    const limit = onlyVisibleInViewport ? OFFSCREEN_VIS_PAN_BATCH : OFFSCREEN_VIS_FLUSH_BATCH;
    if (flushed >= limit) {
      break;
    }
  }
  if (!_deferredOffscreenVisTokens.size && _deferredOffscreenVisTimer !== null) {
    clearTimeout(_deferredOffscreenVisTimer);
    _deferredOffscreenVisTimer = null;
  } else if (_deferredOffscreenVisTokens.size) {
    scheduleDeferredOffscreenVisFlush(onlyVisibleInViewport && flushed >= OFFSCREEN_VIS_PAN_BATCH ? 16 : (onlyVisibleInViewport ? 180 : 16));
  }
  return flushed;
}

export function flushAllDeferredTokenVisibilitySync() {
  if (!_deferredOffscreenVisTokens.size && !_deferredOnScreenVisTokens.size) return 0;
  if (_deferredOffscreenVisTimer !== null) {
    clearTimeout(_deferredOffscreenVisTimer);
    _deferredOffscreenVisTimer = null;
  }
  if (_deferredOnScreenVisRaf !== null && typeof globalThis.cancelAnimationFrame === "function") {
    globalThis.cancelAnimationFrame(_deferredOnScreenVisRaf);
    _deferredOnScreenVisRaf = null;
  }
  if (!globalThis.canvas?.ready) {
    _deferredOffscreenVisTokens.clear();
    _deferredOnScreenVisTokens.clear();
    return 0;
  }
  const entries = Array.from(_deferredOffscreenVisTokens.entries());
  _deferredOffscreenVisTokens.clear();
  const onScreen = Array.from(_deferredOnScreenVisTokens);
  _deferredOnScreenVisTokens.clear();

  const seen = new Set();
  let flushed = 0;

  const syncToken = (t, savedFlags) => {
    if (!t || t.destroyed || seen.has(t)) return;
    seen.add(t);
    let needVis = Boolean(savedFlags?.refreshVisibility);
    let rest = null;
    if (savedFlags) {
      for (const k in savedFlags) {
        if (k === "refreshVisibility" || !savedFlags[k]) continue;
        if (!rest) rest = {};
        rest[k] = true;
      }
    }
    if (needVis) {
      try {
        if (typeof t._refreshVisibility === "function") {
          t._refreshVisibility();
          t.renderFlags?.delete?.("refreshVisibility");
        } else {
          if (!rest) rest = {};
          rest.refreshVisibility = true;
        }
      } catch {
        if (!rest) rest = {};
        rest.refreshVisibility = true;
      }
    }
    if (rest && typeof t.renderFlags?.set === "function") {
      try { t.renderFlags.set(rest); } catch {}
    }
    flushed++;
  };

  for (let i = 0; i < entries.length; i++) {
    syncToken(entries[i][0], entries[i][1] || { refreshVisibility: true });
  }
  for (let i = 0; i < onScreen.length; i++) {
    syncToken(onScreen[i], { refreshVisibility: true });
  }
  return flushed;
}

function scheduleDeferredOffscreenVisFlush(delayMs = 180) {
  if (_deferredOffscreenVisTimer !== null) clearTimeout(_deferredOffscreenVisTimer);
  _deferredOffscreenVisTimer = setTimeout(() => {
    _deferredOffscreenVisTimer = null;
    if (hasActiveTokenMoveAnimation()) {
      scheduleDeferredOffscreenVisFlush(160);
      return;
    }
    flushDeferredOffscreenTokenVisibility(false);
  }, delayMs);
}

function hasActiveTokenMoveAnimation() {
  const anims = globalThis.foundry?.canvas?.animation?.CanvasAnimation?.animations;
  if (!anims || typeof anims !== "object") return false;
  for (const k in anims) {
    if (k.startsWith("Token.")) return true;
  }
  return false;
}

const OFFSCREEN_DEFERRABLE_FLAGS = new Set([
  "refreshVisibility",
  "refreshState",
  "refreshTarget",
  "refreshNameplate",
  "refreshBorder"
]);

function detachEmptyRenderFlagsObject(obj, rf) {
  if (rf && rf.size === 0) {
    globalThis.canvas?.pendingRenderFlags?.[rf.priority]?.delete?.(obj);
    rf.constructor?.OBJECTS?.delete?.(obj);
  }
}

export function pruneUnchangedTokenVisibility() {
  const tokens = globalThis.canvas?.tokens?.placeables;
  const vis = globalThis.canvas?.visibility;
  let skipped = 0;

  // Skip Note5e refreshVisibility storm when the Notes toggle/layer is hidden
  const notesLayer = globalThis.canvas?.notes;
  const notesVisible = Boolean(
    notesLayer?.active ||
    notesLayer?.objects?.visible ||
    globalThis.game?.settings?.get?.("core", "notesDisplayToggle")
  );
  if (!notesVisible && notesLayer?.placeables?.length) {
    const notes = notesLayer.placeables;
    for (let i = 0; i < notes.length; i++) {
      const n = notes[i];
      const rf = n?.renderFlags;
      if (rf && rf.size === 1 && rf.has("refreshVisibility")) {
        rf.delete("refreshVisibility");
        detachEmptyRenderFlagsObject(n, rf);
        skipped++;
      }
    }
  }

  if (!tokens?.length) {
    if (skipped > 0) perfStats.visibilityDiffSkipped += skipped;
    return skipped;
  }

  const useBroadPhase = Boolean(
    vis?.tokenVision &&
    (!globalThis.game?.user?.isGM || globalThis.canvas?.effects?.visionSources?.some?.((s) => s.active))
  );
  let ranges = null;
  if (useBroadPhase) {
    try { ranges = collectBroadPhaseRanges(); } catch { ranges = null; }
  }
  const anyIn = (b, list) => {
    for (let i = 0; i < list.length; i++) if (rectInRange(b, list[i])) return true;
    return false;
  };

  // During active token movement animations OR on dense token scenes (>= 24 tokens, e.g. on controlToken),
  // defer refreshVisibility for far off-screen tokens so vision-5e + 18 refreshToken hooks run immediately
  // for on-screen tokens and chunk-flush off-screen tokens (14/frame) without a 50-80ms selection freeze.
  const isTokenMoving = Boolean(_animUpdateCtx) || hasActiveTokenMoveAnimation();
  const offscreenVp = (isTokenMoving || tokens.length >= 24) ? getOffscreenAnimViewportRect(320) : null;
  let deferredOffscreen = 0;
  let immediateOnScreenVis = 0;
  let deferredOnScreen = 0;

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t || t.destroyed || !t.mesh || t.mesh.destroyed) continue;
    const rf = t.renderFlags;
    if (!rf || !rf.has("refreshVisibility")) continue;
    const onlyVis = rf.size === 1;
    let onlyDeferrable = onlyVis;
    if (!onlyDeferrable && rf.size <= OFFSCREEN_DEFERRABLE_FLAGS.size) {
      onlyDeferrable = true;
      for (const flag of rf) {
        if (!OFFSCREEN_DEFERRABLE_FLAGS.has(flag)) {
          onlyDeferrable = false;
          break;
        }
      }
    }
    if (!onlyDeferrable) continue;

    // Fast path 0: far off-screen non-priority token during active movement or dense-scene controlToken
    if (
      offscreenVp &&
      !t.controlled &&
      !t.hover &&
      !t.isPreview &&
      !t.vision?.active &&
      !(t.targeted?.size > 0)
    ) {
      const tx = Number(t.x ?? t.document?.x ?? 0);
      const ty = Number(t.y ?? t.document?.y ?? 0);
      const tw = Number(t.w ?? t.bounds?.width ?? 100) || 100;
      const th = Number(t.h ?? t.bounds?.height ?? 100) || 100;
      const pad = Math.max(tw, th);
      if (tx + tw + pad < offscreenVp.minX || tx - pad > offscreenVp.maxX || ty + th + pad < offscreenVp.minY || ty - pad > offscreenVp.maxY) {
        const saved = _deferredOffscreenVisTokens.get(t) || {};
        for (const flag of Array.from(rf)) {
          saved[flag] = true;
          rf.delete(flag);
        }
        detachEmptyRenderFlagsObject(t, rf);
        _deferredOffscreenVisTokens.set(t, saved);
        deferredOffscreen++;
        skipped++;
        continue;
      }
    }

    if (!onlyVis) continue;

    // Fast path 1: already hidden token outside all vision & light ranges
    if (
      ranges &&
      !t.visible &&
      !t.controlled &&
      !t.document?.hidden &&
      !t.isPreview &&
      t._preview?._previewType !== "config" &&
      !t.vision?.active &&
      !t.detectionFilter &&
      !t._detectionFilter &&
      !(t._detectionLevel > 0) &&
      !t.mesh.visible &&
      !anyIn(t.bounds, ranges.sources) &&
      (!ranges.lights.length || !anyIn(t.bounds, ranges.lights))
    ) {
      rf.delete("refreshVisibility");
      detachEmptyRenderFlagsObject(t, rf);
      skipped++;
      continue;
    }

    // vision-5e tracks imprecise detection in `_detectionLevel`/`_detectionFilter` and its `isVisible`
    // getter runs expensive multi-sense raycasts; calling it here would double-pay on state changes.
    if ("_detectionLevel" in t || "_detectionFilter" in t) {
      if (
        isTokenMoving &&
        !t.controlled &&
        !t.hover &&
        !t.isPreview &&
        !t.vision?.active &&
        !(t.targeted?.size > 0) &&
        typeof globalThis.requestAnimationFrame === "function"
      ) {
        if (immediateOnScreenVis >= ONSCREEN_MOVING_VIS_IMMEDIATE_CAP) {
          rf.delete("refreshVisibility");
          detachEmptyRenderFlagsObject(t, rf);
          _deferredOnScreenVisTokens.add(t);
          deferredOnScreen++;
          skipped++;
        } else {
          immediateOnScreenVis++;
        }
      }
      continue;
    }

    // Fast path 2: exact diff check — skip full Token._applyRenderFlags + refreshToken hook storm when nothing changed
    const prevVis = t.visible;
    const prevFilter = t.detectionFilter;
    let nextVis;
    try {
      nextVis = t.isVisible;
    } catch {
      continue;
    }
    if (
      nextVis === prevVis &&
      t.detectionFilter === prevFilter &&
      t.mesh.visible === Boolean(nextVis && t.renderable)
    ) {
      rf.delete("refreshVisibility");
      detachEmptyRenderFlagsObject(t, rf);
      skipped++;
    }
  }
  if (deferredOffscreen > 0) {
    perfStats.offscreenVisDeferred += deferredOffscreen;
    scheduleDeferredOffscreenVisFlush(160);
  }
  if (deferredOnScreen > 0) {
    scheduleDeferredOnScreenVisFlush();
  }
  if (skipped > 0) perfStats.visibilityDiffSkipped += skipped;
  return skipped;
}

function clearAnimFlushTimers() {
  for (const id of _animFlushTimers) clearTimeout(id);
  _animFlushTimers.clear();
  if (_deferredOffscreenVisTimer !== null) {
    clearTimeout(_deferredOffscreenVisTimer);
    _deferredOffscreenVisTimer = null;
  }
  _deferredOffscreenVisTokens.clear();
  if (_deferredOnScreenVisRaf !== null && typeof globalThis.cancelAnimationFrame === "function") {
    globalThis.cancelAnimationFrame(_deferredOnScreenVisRaf);
    _deferredOnScreenVisRaf = null;
  }
  _deferredOnScreenVisTokens.clear();
  _lastOffscreenPanX = NaN;
  _lastOffscreenPanY = NaN;
  _lastOffscreenPanScale = NaN;
  _lastAnimPercUpdateMs = 0;
  if (_deferredRestrictVisTimer !== null) {
    clearTimeout(_deferredRestrictVisTimer);
    _deferredRestrictVisTimer = null;
  }
  _lastRestrictVisMs = 0;
  _lastRestrictVisActive = null;
  _wheResetGen++;
  for (const tid of _wheTrailingTimers) clearTimeout(tid);
  _wheTrailingTimers.clear();
}

export function shouldThrottleAnimInitializeSources(token, ctx, state, now) {
  if (!ctx || ctx.token !== token) return false;
  const { changed, context } = ctx;
  if (!changed || !context) return false;
  // Never skip teleport/elevation/level/size/depth changes or cone rotation
  if (
    ("elevation" in changed) ||
    ("level" in changed) ||
    ("width" in changed) ||
    ("height" in changed) ||
    ("depth" in changed) ||
    (("rotation" in changed) && token.hasLimitedSourceAngle)
  ) {
    return false;
  }
  if (!(context.duration > 0)) return false;
  if (context.time >= context.duration) return false;
  if (!state || state.lastMs <= 0) return false;
  const x = token.document?.x ?? token.x ?? 0;
  const y = token.document?.y ?? token.y ?? 0;
  const dx = x - state.lastX;
  const dy = y - state.lastY;
  // Deduplicate chained WASD step boundary: end of cell N just computed sources at (x, y),
  // and 1 frame later start of cell N+1 (`time === 0`) fires at the exact same position.
  if (!(context.time > 0)) {
    return (dx * dx + dy * dy) < 9 && (now - state.lastMs) < 120;
  }
  // Live scene adaptive budget: instead of a cliff at 150 walls, stay 100% synchronous
  // whenever real `initializeSources()` cost is under 2.2ms (including heavy scenes where
  // the Vision Worker already offloaded sweeps), and ramp smoothly from 16ms (~60Hz) when heavy.
  const wallCount = Number(globalThis.canvas?.walls?.placeables?.length) || 0;
  const gridSz = Number(globalThis.canvas?.grid?.size) || 0;
  if (wallCount > 0) {
    const cost = Number(state.lastCostMs) || 0;
    if (cost < 2.2) return false;
    const maxDist = gridSz > 0 ? Math.max(20, Math.min(28, gridSz * 0.25)) : 24;
    if ((dx * dx + dy * dy) >= maxDist * maxDist) return false;
    const windowMs = Math.min(56, Math.max(16, (cost - 1.5) * 14));
    return (now - state.lastMs) < windowMs;
  }
  const isHeavySweep = state.lastCostMs >= 2.2;
  const maxDist = (isHeavySweep && gridSz > 0) ? Math.max(45, Math.min(120, gridSz * 0.72)) : 45;
  if ((dx * dx + dy * dy) >= maxDist * maxDist) return false;
  const windowMs = isHeavySweep
    ? Math.min(72, Math.max(36, state.lastCostMs * 16))
    : Math.max(22, Math.min(35, state.lastCostMs * 12));
  return (now - state.lastMs) < windowMs;
}

const _offscreenAnimLastMs = new WeakMap();
const _offscreenAnimVp = { minX: 0, maxX: 0, minY: 0, maxY: 0 };

function getOffscreenAnimViewportRect(padWorld = 360) {
  const stage = globalThis.canvas?.stage;
  const scr = globalThis.canvas?.app?.renderer?.screen;
  if (!stage?.worldTransform || !scr) return null;
  const wt = stage.worldTransform;
  const a = Number.isFinite(wt.a) ? wt.a : 1;
  const b = Number.isFinite(wt.b) ? wt.b : 0;
  const c = Number.isFinite(wt.c) ? wt.c : 0;
  const d = Number.isFinite(wt.d) ? wt.d : 1;
  const tx = Number.isFinite(wt.tx) ? wt.tx : 0;
  const ty = Number.isFinite(wt.ty) ? wt.ty : 0;
  if (b === 0 && c === 0) {
    if (Math.abs(a) < 1e-6 || Math.abs(d) < 1e-6) return null;
    const wx0 = (scr.x - tx) / a;
    const wx1 = (scr.x + scr.width - tx) / a;
    const wy0 = (scr.y - ty) / d;
    const wy1 = (scr.y + scr.height - ty) / d;
    _offscreenAnimVp.minX = (wx0 < wx1 ? wx0 : wx1) - padWorld;
    _offscreenAnimVp.maxX = (wx0 > wx1 ? wx0 : wx1) + padWorld;
    _offscreenAnimVp.minY = (wy0 < wy1 ? wy0 : wy1) - padWorld;
    _offscreenAnimVp.maxY = (wy0 > wy1 ? wy0 : wy1) + padWorld;
    return _offscreenAnimVp;
  }
  const det = a * d - b * c;
  if (Math.abs(det) < 1e-6) return null;
  const invDet = 1 / det;
  const dx0 = scr.x - tx, dx1 = scr.x + scr.width - tx;
  const dy0 = scr.y - ty, dy1 = scr.y + scr.height - ty;
  const x00 = (d * dx0 - c * dy0) * invDet, y00 = (-b * dx0 + a * dy0) * invDet;
  const x10 = (d * dx1 - c * dy0) * invDet, y10 = (-b * dx1 + a * dy0) * invDet;
  const x01 = (d * dx0 - c * dy1) * invDet, y01 = (-b * dx0 + a * dy1) * invDet;
  const x11 = (d * dx1 - c * dy1) * invDet, y11 = (-b * dx1 + a * dy1) * invDet;
  _offscreenAnimVp.minX = Math.min(x00, x10, x01, x11) - padWorld;
  _offscreenAnimVp.maxX = Math.max(x00, x10, x01, x11) + padWorld;
  _offscreenAnimVp.minY = Math.min(y00, y10, y01, y11) - padWorld;
  _offscreenAnimVp.maxY = Math.max(y00, y10, y01, y11) + padWorld;
  return _offscreenAnimVp;
}

export function shouldThrottleOffscreenTokenAnim(token, changed, context, vp, lastRunMs, now) {
  if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception || !PERF_CONFIG.perfAutoCulling) return false;
  if (!token || !changed || !context || !vp) return false;
  // Always run start, finish, teleports, controlled/hovered/preview tokens, or active vision sources
  if (!(context.duration > 0) || !(context.time > 0) || context.time >= context.duration) return false;
  if (token.controlled || token.hover || token.isPreview || token.vision?.active) return false;
  if (token.document?.attachments?.regions?.size > 0) return false;
  if (globalThis.canvas?.fog?.sharedExploration) return false;
  if (
    ("elevation" in changed) ||
    ("level" in changed) ||
    ("width" in changed) ||
    ("height" in changed) ||
    ("depth" in changed) ||
    ("hidden" in changed)
  ) {
    return false;
  }
  const w = Number(token.w ?? token.bounds?.width ?? 100) || 100;
  const h = Number(token.h ?? token.bounds?.height ?? 100) || 100;
  const lightR = Math.max(0, Number(token.light?.radius) || 0);
  const pad = Math.max(w, h) * 0.85 + lightR;

  const curX = Number(token.x ?? token.document?.x ?? 0);
  const curY = Number(token.y ?? token.document?.y ?? 0);
  if (curX + w + pad >= vp.minX && curX - pad <= vp.maxX && curY + h + pad >= vp.minY && curY - pad <= vp.maxY) {
    return false;
  }
  if ("x" in changed || "y" in changed) {
    const nx = Number("x" in changed ? changed.x : curX);
    const ny = Number("y" in changed ? changed.y : curY);
    if (nx + w + pad >= vp.minX && nx - pad <= vp.maxX && ny + h + pad >= vp.minY && ny - pad <= vp.maxY) {
      return false;
    }
  }
  return lastRunMs > 0 && (now - lastRunMs) < 95;
}

function patchAnimVisionThrottle() {
  const okAnim = wrapFoundryMethod("Token", "_onAnimationUpdate", function (wrapped, changed, context) {
    if (PERF_CONFIG.perfEnabled && PERF_CONFIG.perfCpuPerception && PERF_CONFIG.perfAutoCulling) {
      const vp = getOffscreenAnimViewportRect(360);
      const now = performance.now();
      const lastRunMs = _offscreenAnimLastMs.get(this) || 0;
      if (shouldThrottleOffscreenTokenAnim(this, changed, context, vp, lastRunMs, now)) {
        perfStats.offscreenTokenAnimSkipped++;
        return;
      }
      _offscreenAnimLastMs.set(this, now);
    }
    const prev = _animUpdateCtx;
    _animUpdateCtx = { token: this, changed, context };
    try {
      return wrapped(changed, context);
    } finally {
      _animUpdateCtx = prev;
    }
  }, { key: "cpu:animVisionTrack", type: "MIXED", perfMode: "FAST" });

  const okInit = wrapFoundryMethod("Token", "initializeSources", function (wrapped, ...args) {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception) {
      return wrapped(...args);
    }
    const ctx = _animUpdateCtx;
    const isAnimCall = Boolean(ctx && ctx.token === this);
    let state = _animSourceState.get(this);

    if (isAnimCall) {
      const dynamicEdgesLive = isDynamicEdgeAnimating();
      const workerGeomVer = _geometryVer + _edgeVer * 1000003;
      const workerAction = dynamicEdgesLive
        ? "sync"
        : coordinateAnimatedVisionWithWorker(this, ctx, workerGeomVer);
      if (workerAction === "defer") {
        // Keep token light and vision strictly in lockstep (do not advance light shadows
        // ahead of the deferred vision polygon, which caused double wall shadows mid-walk).
        perfStats.animSourcesSkipped++;
        return;
      }
      if (workerAction === "sync" && !dynamicEdgesLive) {
        const now = performance.now();
        if (shouldThrottleAnimInitializeSources(this, ctx, state, now)) {
          perfStats.animSourcesSkipped++;
          if (state && !state.timerId) {
            const targetWin = state.lastCostMs >= 2.2
              ? Math.min(56, Math.max(16, (state.lastCostMs - 1.5) * 14))
              : Math.max(16, Math.min(28, state.lastCostMs * 10));
            const delay = Math.max(18, Math.min(68, Math.ceil(targetWin) + 8));
            const tok = this;
            const tid = setTimeout(() => {
              _animFlushTimers.delete(tid);
              const cur = _animSourceState.get(tok);
              if (!cur || cur.timerId !== tid) return;
              cur.timerId = null;
              if (!cur.deferred || tok.destroyed || !globalThis.canvas?.ready) return;
              cur.deferred = false;
              perfStats.animSourcesFlushed++;
              const tFlush0 = performance.now();
              try { tok.initializeSources(); } catch {}
              const flushCost = performance.now() - tFlush0;
              cur.lastMs = performance.now();
              cur.lastX = tok.document?.x ?? tok.x ?? 0;
              cur.lastY = tok.document?.y ?? tok.y ?? 0;
              cur.lastCostMs = cur.lastCostMs > 0 ? (cur.lastCostMs * 0.6 + flushCost * 0.4) : flushCost;
            }, delay);
            state.timerId = tid;
            state.deferred = true;
            _animFlushTimers.add(tid);
          } else if (state) {
            state.deferred = true;
          }
          return;
        }
      }
    }

    if (state) {
      state.deferred = false;
      if (state.timerId) {
        clearTimeout(state.timerId);
        _animFlushTimers.delete(state.timerId);
        state.timerId = null;
      }
    }

    const t0 = isAnimCall ? performance.now() : 0;
    let res;
    try {
      res = wrapped(...args);
    } finally {
      if (isAnimCall) clearActiveWorkerApply();
    }
    if (isAnimCall) {
      const cost = performance.now() - t0;
      perfStats.animSourcesRun++;
      if (!state) {
        state = { lastMs: 0, lastX: 0, lastY: 0, lastCostMs: 0, timerId: null, deferred: false };
        _animSourceState.set(this, state);
      }
      state.lastMs = performance.now();
      state.lastX = this.document?.x ?? this.x ?? 0;
      state.lastY = this.document?.y ?? this.y ?? 0;
      state.lastCostMs = state.lastCostMs > 0 ? (state.lastCostMs * 0.6 + cost * 0.4) : cost;
    }
    return res;
  }, { key: "cpu:animVisionThrottle", type: "MIXED", perfMode: "FAST" });

  return [Boolean(okAnim), Boolean(okInit)];
}

let _tokenStateSnap = new WeakMap();

function isPureRefreshStateFlags(flags) {
  if (!flags || typeof flags !== "object" || !flags.refreshState) return false;
  for (const k in flags) {
    if (k !== "refreshState" && flags[k]) return false;
  }
  return true;
}

function isPureRefreshVisibilityFlags(flags) {
  if (!flags || typeof flags !== "object" || !flags.refreshVisibility) return false;
  for (const k in flags) {
    if (k !== "refreshVisibility" && flags[k]) return false;
  }
  return true;
}

let _inRestrictVisibility = false;
let _restrictVisOffscreenVp = null;
let _restrictVisNotesHidden = false;
let _restrictVisDeferred = 0;
let _restrictVisSkipped = 0;
let _thirdPartyHookFiltersInstalled = false;
let _wheResetGen = 0;
const _wheTrailingTimers = new Set();

export function wrapWallsHaveEarsCallback(hook, origFn) {
  let pendingSelf = null;
  let pendingArgs = null;
  let lastRunMs = 0;
  let lastGen = _wheResetGen;
  let trailingTimer = null;
  const gated = function (...args) {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception) {
      return origFn.apply(this, args);
    }
    const soundsLen =
      (globalThis.canvas?.sounds?.placeables?.length ?? 0) +
      (globalThis.canvas?.sounds?.sources?.size ?? 0) +
      (globalThis.canvas?.effects?.soundSources?.size ?? 0);
    if (soundsLen <= 0) return;

    if (lastGen !== _wheResetGen) {
      lastGen = _wheResetGen;
      lastRunMs = 0;
      trailingTimer = null;
      pendingSelf = null;
      pendingArgs = null;
    }

    if (hook === "refreshToken") {
      const token = args[0];
      const flags = args[1];
      if (flags && typeof flags === "object" && !flags.refreshPosition && !flags.refreshElevation) {
        return;
      }
      if (
        token &&
        !token.controlled &&
        !token.isOwner &&
        !(token.document && globalThis.game?.user && hasTokenPermissionLazy(token.document, globalThis.game.user, "OBSERVER"))
      ) {
        return;
      }
      if (hasActiveTokenMoveAnimation()) {
        const now = performance.now();
        if (lastRunMs > 0 && (now - lastRunMs) < 65) {
          pendingSelf = this;
          pendingArgs = args;
          if (trailingTimer === null) {
            const genAtSchedule = _wheResetGen;
            trailingTimer = setTimeout(() => {
              _wheTrailingTimers.delete(trailingTimer);
              trailingTimer = null;
              if (genAtSchedule !== _wheResetGen) {
                pendingSelf = null;
                pendingArgs = null;
                return;
              }
              lastRunMs = performance.now();
              const self = pendingSelf;
              const lastArgs = pendingArgs;
              pendingSelf = null;
              pendingArgs = null;
              if (lastArgs && !lastArgs[0]?.destroyed) {
                try { origFn.apply(self, lastArgs); } catch {}
              }
            }, 70);
            _wheTrailingTimers.add(trailingTimer);
          }
          return;
        }
        lastRunMs = now;
      }
    } else if (hook === "refreshWall") {
      const flags = args[1];
      if (flags && typeof flags === "object" && !flags.refreshState && !flags.refreshLine) {
        return;
      }
    }

    return origFn.apply(this, args);
  };
  gated._blWheWrapped = true;
  return gated;
}

export function installThirdPartyHookFilters() {
  if (_thirdPartyHookFiltersInstalled) return false;
  const targetPath = globalThis.foundry?.helpers?.Hooks?.on
    ? "foundry.helpers.Hooks.on"
    : (globalThis.Hooks?.on ? "Hooks.on" : null);
  if (!targetPath) return false;
  const ok = wrapPathMethod(targetPath, function (wrapped, hook, fn, ...rest) {
    if (
      (hook === "refreshToken" || hook === "refreshWall") &&
      typeof fn === "function" &&
      !fn._blWheWrapped &&
      String(fn).includes("WHEFramework")
    ) {
      return wrapped(hook, wrapWallsHaveEarsCallback(hook, fn), ...rest);
    }
    return wrapped(hook, fn, ...rest);
  }, { key: "cpu:thirdPartyHookFilters", type: "WRAPPER", perfMode: "FAST" });
  if (ok) _thirdPartyHookFiltersInstalled = true;
  return Boolean(ok);
}

export function applyDedupedTokenStateFlags(layer, flags) {
  const placeables = layer?.placeables;
  if (!placeables?.length) return 0;
  const layerActive = Boolean(layer.active);
  const highlight = Boolean(layer.highlightObjects);
  const offscreenVp = placeables.length >= 24 ? getOffscreenAnimViewportRect(320) : null;
  let skipped = 0;
  let deferredOffscreen = 0;

  for (let i = 0; i < placeables.length; i++) {
    const t = placeables[i];
    if (!t || t.destroyed || !t.renderFlags) continue;

    const doc = t.document;
    const isPriority = Boolean(
      t.controlled ||
      t.hover ||
      t.isPreview ||
      (t.targeted?.size > 0) ||
      t.movementAnimationPromise ||
      (t.animationContexts?.size > 0)
    );

    // On dense scenes (>= 24 tokens), defer far off-screen non-priority tokens BEFORE checking
    // `refreshVisibility` (which `Token._onControl` sets alongside `refreshState` on all 140 tokens)
    // so the very first token selection never spikes 100+ off-screen Token._applyRenderFlags in 1 frame.
    if (!isPriority && offscreenVp && !t.vision?.active && t.mesh && !t.mesh.destroyed) {
      const tx = Number(t.x ?? doc?.x ?? 0);
      const ty = Number(t.y ?? doc?.y ?? 0);
      const tw = Number(t.w ?? t.bounds?.width ?? 100) || 100;
      const th = Number(t.h ?? t.bounds?.height ?? 100) || 100;
      const pad = Math.max(tw, th);
      if (tx + tw + pad < offscreenVp.minX || tx - pad > offscreenVp.maxX || ty + th + pad < offscreenVp.minY || ty - pad > offscreenVp.maxY) {
        const saved = _deferredOffscreenVisTokens.get(t) || {};
        saved.refreshState = true;
        if (t.renderFlags.has?.("refreshVisibility")) {
          saved.refreshVisibility = true;
          t.renderFlags.delete?.("refreshVisibility");
          detachEmptyRenderFlagsObject(t, t.renderFlags);
        }
        _deferredOffscreenVisTokens.set(t, saved);
        _tokenStateSnap.delete(t);
        deferredOffscreen++;
        skipped++;
        continue;
      }
    }

    const isDynamic = Boolean(isPriority || t.renderFlags.has?.("refreshVisibility"));

    if (isDynamic || !t.mesh || t.mesh.destroyed) {
      _tokenStateSnap.delete(t);
      t.renderFlags.set(flags);
      continue;
    }

    // Read cached `t.visible` instead of invoking `t.isVisible` (which mutates `t.detectionFilter = null`
    // and breaks vision-5e imprecise detection / silhouette filters), and avoid touching `t.actor` / `doc.hasPlayerOwner`
    // / `t.isOwner` on lazy ActorDelta tokens so pressing Alt never materializes unlinked synthetic actors.
    const vis = Boolean(t.visible);
    const det = t.detectionFilter ?? t._detectionFilter ?? null;
    const detLvl = t._detectionLevel ?? null;
    const meshVis = Boolean(t.mesh.visible);
    const meshAlpha = t.mesh.alpha ?? 1;
    const zIndex = t.zIndex ?? 0;
    const hidden = Boolean(doc?.hidden);
    const isSecret = Boolean(doc?.isSecret);
    const isLazy = Boolean(doc?.isLazyDelta);
    const hasActor = isLazy ? Boolean(doc.baseActor) : Boolean(t.actor);
    const disp = doc?.disposition ?? 0;
    const alpha = doc?.alpha ?? 1;
    const alphaObj = t.alpha ?? 1;
    const locked = Boolean(doc?.locked);
    const hasPlayerOwner = isLazy ? hasPlayerOwnerLazy(doc) : Boolean(doc?.hasPlayerOwner);
    const dispName = doc?.displayName ?? 0;
    const dispBars = doc?.displayBars ?? 0;
    const level = doc?.level ?? "";
    const canvasLevelId = globalThis.canvas?.level?.id ?? "";
    const sort = doc?.sort ?? 0;
    const interactable = Boolean(t.isInteractable);
    const rulerVis = Boolean(t.ruler?.isVisible);
    const isOwner = isLazy
      ? Boolean(globalThis.game?.user?.isGM || hasTokenPermissionLazy(doc, globalThis.game?.user, "OWNER"))
      : Boolean(t.isOwner);

    const prev = _tokenStateSnap.get(t);
    if (
      prev &&
      prev.vis === vis &&
      prev.det === det &&
      prev.detLvl === detLvl &&
      prev.meshVis === meshVis &&
      prev.meshAlpha === meshAlpha &&
      prev.zIndex === zIndex &&
      prev.hidden === hidden &&
      prev.isSecret === isSecret &&
      prev.hasActor === hasActor &&
      prev.disp === disp &&
      prev.alpha === alpha &&
      prev.alphaObj === alphaObj &&
      prev.locked === locked &&
      prev.hasPlayerOwner === hasPlayerOwner &&
      prev.dispName === dispName &&
      prev.dispBars === dispBars &&
      prev.level === level &&
      prev.canvasLevelId === canvasLevelId &&
      prev.sort === sort &&
      prev.interactable === interactable &&
      prev.rulerVis === rulerVis &&
      prev.isOwner === isOwner &&
      prev.layerActive === layerActive &&
      prev.highlight === highlight
    ) {
      skipped++;
      continue;
    }

    if (prev) {
      prev.vis = vis;
      prev.det = det;
      prev.detLvl = detLvl;
      prev.meshVis = meshVis;
      prev.meshAlpha = meshAlpha;
      prev.zIndex = zIndex;
      prev.hidden = hidden;
      prev.isSecret = isSecret;
      prev.hasActor = hasActor;
      prev.disp = disp;
      prev.alpha = alpha;
      prev.alphaObj = alphaObj;
      prev.locked = locked;
      prev.hasPlayerOwner = hasPlayerOwner;
      prev.dispName = dispName;
      prev.dispBars = dispBars;
      prev.level = level;
      prev.canvasLevelId = canvasLevelId;
      prev.sort = sort;
      prev.interactable = interactable;
      prev.rulerVis = rulerVis;
      prev.isOwner = isOwner;
      prev.layerActive = layerActive;
      prev.highlight = highlight;
    } else {
      _tokenStateSnap.set(t, {
        vis, det, detLvl, meshVis, meshAlpha, zIndex, hidden, isSecret, hasActor, disp, alpha, alphaObj, locked, hasPlayerOwner, dispName, dispBars, level, canvasLevelId, sort, interactable, rulerVis, isOwner, layerActive, highlight
      });
    }

    t.renderFlags.set(flags);
  }

  if (deferredOffscreen > 0) {
    perfStats.offscreenVisDeferred += deferredOffscreen;
    scheduleDeferredOffscreenVisFlush(160);
  }
  if (skipped > 0) perfStats.tokenStateBroadcastSkipped += skipped;
  return skipped;
}

export function resetTokenStateSnapForTests() {
  _tokenStateSnap = new WeakMap();
}

function patchRenderFlagsAndVisibilityDiff() {
  const okRF = wrapFoundryMethod("RenderFlags", "set", function (wrapped, changes) {
    if (PERF_CONFIG.perfEnabled && PERF_CONFIG.perfCpuPerception && changes && typeof changes === "object") {
      // Pre-filter off-screen tokens and hidden notes BEFORE RenderFlags.set adds them to the tick queue
      // during CanvasVisibility#restrictVisibility(), preventing ~1500 empty Token.applyRenderFlags calls.
      if (_inRestrictVisibility && isPureRefreshVisibilityFlags(changes)) {
        const obj = this.object;
        if (obj) {
          if (_restrictVisNotesHidden && obj.layer === globalThis.canvas?.notes) {
            _restrictVisSkipped++;
            return;
          }
          if (
            _restrictVisOffscreenVp &&
            obj.layer === globalThis.canvas?.tokens &&
            !obj.destroyed &&
            !obj.controlled &&
            !obj.hover &&
            !obj.isPreview &&
            !obj.vision?.active &&
            !(obj.targeted?.size > 0)
          ) {
            const tx = Number(obj.x ?? obj.document?.x ?? 0);
            const ty = Number(obj.y ?? obj.document?.y ?? 0);
            const tw = Number(obj.w ?? obj.bounds?.width ?? 100) || 100;
            const th = Number(obj.h ?? obj.bounds?.height ?? 100) || 100;
            const pad = Math.max(tw, th);
            const vp = _restrictVisOffscreenVp;
            if (tx + tw + pad < vp.minX || tx - pad > vp.maxX || ty + th + pad < vp.minY || ty - pad > vp.maxY) {
              const saved = _deferredOffscreenVisTokens.get(obj) || {};
              saved.refreshVisibility = true;
              _deferredOffscreenVisTokens.set(obj, saved);
              _restrictVisDeferred++;
              _restrictVisSkipped++;
              return;
            }
          }
        }
      }

      let allPresent = true;
      const flagsCfg = this.flags;
      const pendingQueue = globalThis.canvas?.pendingRenderFlags?.[this.priority];
      const objectQueued = !pendingQueue || !this.object || pendingQueue.has(this.object);
      if (!objectQueued) {
        allPresent = false;
      } else {
        for (const k in changes) {
          if (!changes[k]) continue;
          const cfg = flagsCfg?.[k];
          if (!this.has(k) || (cfg && (cfg.reset?.length || cfg.propagate?.length))) {
            allPresent = false;
            break;
          }
        }
      }
      if (allPresent) {
        perfStats.flagsDeduped++;
        return;
      }
    }
    return wrapped(changes);
  }, { key: "cpu:renderFlagsDedup", type: "MIXED", perfMode: "FAST" });

  const okRV = wrapFoundryMethod("CanvasVisibility", "restrictVisibility", function (wrapped, ...args) {
    _perceptionVer++;
    if (_cellVisCache.size > 0) _cellVisCache.clear();
    if (args.length === 0 && shouldThrottleAnimRestrictVisibility(this)) {
      const tokCount = globalThis.canvas?.tokens?.placeables?.length ?? 0;
      scheduleDeferredRestrictVisFlush(tokCount >= 40 ? 145 : 105);
      return;
    }
    if (_deferredRestrictVisTimer !== null) {
      clearTimeout(_deferredRestrictVisTimer);
      _deferredRestrictVisTimer = null;
    }
    _lastRestrictVisMs = performance.now();
    _lastRestrictVisActive = Boolean(this?.visible);

    const enablePreFilter = Boolean(PERF_CONFIG.perfEnabled && PERF_CONFIG.perfCpuPerception);
    let res;
    if (enablePreFilter) {
      const notesLayer = globalThis.canvas?.notes;
      _restrictVisNotesHidden = Boolean(
        notesLayer?.placeables?.length &&
        !(
          notesLayer.active ||
          notesLayer.objects?.visible ||
          globalThis.game?.settings?.get?.("core", "notesDisplayToggle")
        )
      );
      const tokLen = globalThis.canvas?.tokens?.placeables?.length ?? 0;
      const isMoving = Boolean(_animUpdateCtx) || hasActiveTokenMoveAnimation();
      _restrictVisOffscreenVp = (isMoving || tokLen >= 24) ? getOffscreenAnimViewportRect(320) : null;
      _restrictVisDeferred = 0;
      _restrictVisSkipped = 0;
      _inRestrictVisibility = true;
      try {
        res = wrapped(...args);
      } finally {
        _inRestrictVisibility = false;
        _restrictVisOffscreenVp = null;
        _restrictVisNotesHidden = false;
        if (_restrictVisDeferred > 0) {
          perfStats.offscreenVisDeferred += _restrictVisDeferred;
          scheduleDeferredOffscreenVisFlush(160);
        }
        if (_restrictVisSkipped > 0) {
          perfStats.visibilityDiffSkipped += _restrictVisSkipped;
        }
      }
      pruneUnchangedTokenVisibility();
    } else {
      res = wrapped(...args);
    }
    return res;
  }, { key: "cpu:restrictVisibilityDiff", type: "MIXED", perfMode: "FAST" });

  const okSetAll = wrapFoundryMethod("PlaceablesLayer", "setAllRenderFlags", function (wrapped, flags) {
    if (
      PERF_CONFIG.perfEnabled &&
      PERF_CONFIG.perfCpuPerception &&
      this === globalThis.canvas?.tokens &&
      isPureRefreshStateFlags(flags)
    ) {
      applyDedupedTokenStateFlags(this, flags);
      return;
    }
    return wrapped(flags);
  }, { key: "cpu:tokenStateBroadcastDedup", type: "MIXED", perfMode: "FAST" });

  // Skip expensive multi-sense raycasts for far off-screen DoorControls while tokens are animating
  // OR when the door is already frustum-culled by auto-culling on dense door scenes (refreshed on pan-in).
  // For on-screen doors during continuous token movement animation, throttle repeated visibility
  // raycasts to ~30Hz (32ms) per door; when movement finishes, full exact evaluation runs immediately.
  const DOOR_VIS_ANIM_TTL_MS = 32;
  let _doorVisAnimCache = new WeakMap();
  const okDoorVis = wrapPathMethod("foundry.canvas.containers.DoorControl.prototype.isVisible", function (wrapped) {
    if (
      PERF_CONFIG.perfEnabled &&
      PERF_CONFIG.perfCpuPerception &&
      PERF_CONFIG.perfAutoCulling &&
      !globalThis.canvas?.walls?.active
    ) {
      if (this._blStdCulled && (globalThis.canvas?.controls?.doors?.children?.length ?? 0) >= 24) {
        return Boolean(this.visible);
      }
      if (hasActiveTokenMoveAnimation()) {
        const vp = getOffscreenAnimViewportRect(360);
        if (vp) {
          const dx = Number(this.x ?? this.center?.x);
          const dy = Number(this.y ?? this.center?.y);
          if (Number.isFinite(dx) && Number.isFinite(dy) && (dx < vp.minX || dx > vp.maxX || dy < vp.minY || dy > vp.maxY)) {
            return Boolean(this.visible);
          }
        }
        const now = performance.now();
        const sig = `${_geometryVer}|${_edgeVer}|${this.wall?.document?.ds ?? 0}`;
        const cached = _doorVisAnimCache.get(this);
        if (cached && cached.sig === sig && (now - cached.at) < DOOR_VIS_ANIM_TTL_MS) {
          perfStats.doorVisAnimSkipped++;
          return cached.val;
        }
        const res = wrapped();
        _doorVisAnimCache.set(this, { sig, at: now, val: res });
        return res;
      }
    }
    return wrapped();
  }, { key: "cpu:offscreenDoorVisSkip", type: "MIXED", perfMode: "FAST" });

  return [Boolean(okRF), Boolean(okRV), Boolean(okSetAll), Boolean(okDoorVis)];
}

export function patchCellVisibilityAndSweeps() {
  const okCellVis = wrapFoundryMethod("CanvasVisibility", "testVisibility", function (wrapped, points, options = {}) {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception || options?.object) {
      return wrapped(points, options);
    }
    const arr = Array.isArray(points) ? points : [points];
    if (arr.length !== 1) return wrapped(points, options);
    const p = arr[0];
    if (!Number.isFinite(p?.x) || !Number.isFinite(p?.y)) return wrapped(points, options);
    const level = globalThis.canvas?.level;
    const elev = p.elevation ?? level?.elevation?.base ?? 0;
    if (!Number.isFinite(elev)) return wrapped(points, options);
    const key = `${p.x.toFixed(1)},${p.y.toFixed(1)},${elev.toFixed(1)}|l${level?.id ?? ""}|t${options?.tolerance ?? 2}|v${_perceptionVer}`;
    const hit = _cellVisCache.get(key);
    if (hit !== undefined) {
      perfStats.cellVisHits++;
      return hit;
    }
    perfStats.cellVisMisses++;
    const res = wrapped(points, options);
    if (_cellVisCache.size >= 4000) _cellVisCache.delete(_cellVisCache.keys().next().value);
    _cellVisCache.set(key, res);
    return res;
  }, { key: "cpu:cellVisibilityCache", type: "MIXED", perfMode: "FAST" });

  const okCellFog = wrapFoundryMethod("FogManager", "isPointExplored", function (wrapped, point) {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception || !Number.isFinite(point?.x) || !Number.isFinite(point?.y)) {
      return wrapped(point);
    }
    const key = `${point.x.toFixed(1)},${point.y.toFixed(1)}|e${_exploredVer}`;
    const hit = _cellFogCache.get(key);
    if (hit !== undefined) {
      perfStats.cellFogHits++;
      return hit;
    }
    perfStats.cellFogMisses++;
    const res = wrapped(point);
    if (_cellFogCache.size >= 4000) _cellFogCache.delete(_cellFogCache.keys().next().value);
    _cellFogCache.set(key, res);
    return res;
  }, { key: "cpu:cellFogCache", type: "MIXED", perfMode: "FAST" });

  const staticSweepWrapper = function (wrapped, data = {}, options = {}) {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception) {
      return wrapped(data, options);
    }
    // Always run full initialize for PointDarknessSource and log both old and new AABB
    // so priority-0 lights interacting with darkness always recompute even without CanvasEdges changes.
    // Suppress per-edge spatial log spam while the darkness polygon inserts its ~32-64 circular edges
    // into CanvasEdges so `_spatialGeoLog` never overflows and forces all unrelated lights to recompute.
    const c = globalThis.canvas;
    const isDarknessSrc = this.isDarkness === true || this.constructor?.name === "PointDarknessSource";
    if (isDarknessSrc) {
      const hasLights = (c?.effects?.lightSources?.size || 0) > 0;
      const prevB = this.__blDarkBounds;
      if (hasLights && prevB) recordSpatialGeometryMutation(prevB[0], prevB[1], prevB[2], prevB[3]);
      let res;
      _suppressEdgeSpatialLogDepth++;
      try {
        res = wrapped(data, options);
      } finally {
        _suppressEdgeSpatialLogDepth--;
      }
      const r = Math.max(
        Number(this._visualShape?.config?.radius) || 0,
        (Number(this.radius) || 0) + (Number(this._padding) || 0),
        Number(this.data?.externalRadius) || 0,
        Number(this.data?.dim) || 0,
        Number(this.data?.bright) || 0
      );
      if (Number.isFinite(this.x) && Number.isFinite(this.y) && r > 0) {
        this.__blDarkBounds = [this.x - r, this.y - r, this.x + r, this.y + r];
        if (hasLights) recordSpatialGeometryMutation(this.x - r, this.y - r, this.x + r, this.y + r);
      } else {
        delete this.__blDarkBounds;
        if (hasLights && (prevB || this.active)) recordGlobalGeometryMutation();
      }
      return res;
    }
    let dataSame = true;
    if (data && typeof data === "object") {
      for (const k in data) {
        if (!safeValuesEqual(this.data?.[k], data[k])) {
          dataSame = false;
          break;
        }
      }
    }
    const occSet = c?.masks?.occlusion?.occludedSurfaces;
    let occSurfacesSig = "0";
    if (occSet?.size) {
      const ids = [];
      for (const s of occSet) ids.push(s?.key ?? s?.region?.id ?? s?.id ?? "?");
      occSurfacesSig = `${occSet.size}:${ids.join(",")}`;
    }
    const darkLvl = c?.environment?.darknessLevel ?? "";
    const curRadius = Math.max(Number(this.radius) || 0, Number(this.data?.externalRadius) || 0);
    const hasSurfRegs = hasActiveSurfaceRegions(c);
    const makeLightStateSig = (rad) => (
      `${JSON.stringify(this.suppression ?? "")}|${this.suppressed ? 1 : 0}|${this.active ? 1 : 0}|${this.data?.disabled ? 1 : 0}|${darkLvl}|${occSurfacesSig}|${hasSurfRegs ? 1 : 0}|${this.level?.id ?? ""}|${this.elevation ?? this.data?.elevation ?? ""}|${this.data?.priority ?? 0}|${this.x ?? ""}|${this.y ?? ""}|${rad}|${this.data?.bright ?? ""}|${this.data?.dim ?? ""}|${this.data?.angle ?? ""}|${this.data?.rotation ?? ""}|${this.data?.walls === false ? 0 : 1}`
    );
    const stateSig = makeLightStateSig(curRadius);
    const verSig = `${_geometryVer}|${_edgeVer}|${stateSig}`;
    if (!options?.reset && this.shape && dataSame && !hasSurfRegs) {
      if (
        this.__blSweepVer === verSig &&
        this.__blSweepGlobalVer === _globalGeomVer &&
        this.__blSweepSpatialVer === _spatialGeomVer
      ) {
        perfStats.sweepSkipped++;
        return this;
      }
      // Spatial fast-path for bounded PointLightSources: if only walls/edges outside this light's
      // radius changed since its last sweep, its polygon is mathematically invariant.
      if (
        this.requiresEdges !== true &&
        this.__blSweepStateSig === stateSig &&
        this.__blSweepGlobalVer === _globalGeomVer &&
        this.data?.walls !== false
      ) {
        if (
          Number.isFinite(this.x) &&
          Number.isFinite(this.y) &&
          curRadius > 0 &&
          !doesCircleIntersectAnySpatialChangeSince(this.__blSweepSpatialVer ?? -1, this.x, this.y, curRadius + 8)
        ) {
          this.__blSweepSpatialVer = _spatialGeomVer;
          this.__blSweepVer = verSig;
          perfStats.sweepSkipped++;
          return this;
        }
      }
    }
    const hadEdges = this.requiresEdges === true;
    const prevX = this.x;
    const prevY = this.y;
    const prevR = curRadius;
    if (hadEdges && (!dataSame || options?.reset)) {
      _edgeVer++;
      if (Number.isFinite(prevX) && Number.isFinite(prevY) && prevR > 0) {
        recordSpatialGeometryMutation(prevX - prevR, prevY - prevR, prevX + prevR, prevY + prevR);
      } else {
        recordGlobalGeometryMutation();
      }
    }
    const res = wrapped(data, options);
    const newR = Math.max(Number(this.radius) || 0, Number(this.data?.externalRadius) || 0);
    if ((hadEdges || this.requiresEdges === true) && (!dataSame || options?.reset)) {
      if (Number.isFinite(this.x) && Number.isFinite(this.y) && newR > 0) {
        if (this.x !== prevX || this.y !== prevY || newR !== prevR || !hadEdges) {
          _edgeVer++;
          recordSpatialGeometryMutation(this.x - newR, this.y - newR, this.x + newR, this.y + newR);
        }
      } else if (!hadEdges) {
        _edgeVer++;
        recordGlobalGeometryMutation();
      }
    }
    const postStateSig = makeLightStateSig(newR);
    this.__blSweepVer = `${_geometryVer}|${_edgeVer}|${postStateSig}`;
    this.__blSweepGlobalVer = _globalGeomVer;
    this.__blSweepSpatialVer = _spatialGeomVer;
    this.__blSweepStateSig = postStateSig;
    return res;
  };

  const okLightSweep = wrapFoundryMethod("PointLightSource", "initialize", staticSweepWrapper, {
    key: "cpu:skipIdenticalLightSweep",
    type: "MIXED",
    perfMode: "FAST"
  });
  const okDarkSweep = wrapFoundryMethod("PointDarknessSource", "initialize", staticSweepWrapper, {
    key: "cpu:skipIdenticalDarknessSweep",
    type: "MIXED",
    perfMode: "FAST"
  });
  if (typeof globalThis.foundry?.canvas?.sources?.PointDarknessSource?.prototype?._destroy === "function") {
    wrapPathMethod("foundry.canvas.sources.PointDarknessSource.prototype._destroy", function (wrapped, ...args) {
      if (PERF_CONFIG.perfEnabled && PERF_CONFIG.perfCpuPerception) {
        const prevB = this.__blDarkBounds;
        if (prevB) {
          recordSpatialGeometryMutation(prevB[0], prevB[1], prevB[2], prevB[3]);
          delete this.__blDarkBounds;
        } else if ((globalThis.canvas?.effects?.lightSources?.size || 0) > 0) {
          recordGlobalGeometryMutation();
        }
        _suppressEdgeSpatialLogDepth++;
        try {
          return wrapped(...args);
        } finally {
          _suppressEdgeSpatialLogDepth--;
        }
      }
      return wrapped(...args);
    }, { key: "cpu:trackDarknessDestroy", type: "WRAPPER", perfMode: "FAST" });
  }

  // Track direct runtime mutations to `CanvasEdges` (e.g. doors opening/closing, Showstopper animations)
  // so the off-thread vision worker, light/visibility caches, and incremental intersection updates stay in sync.
  // Foundry v14 `CanvasEdges#set(id, edge)` internally calls `this.delete(id)` first; suppress our duplicate
  // delete hook for that exact re-entrant `(this, id)` so each `set` emits a single dynamic mutation and at most
  // 1-2 spatial log entries instead of 3.
  let _inCanvasEdgesSetTarget = null;
  let _inCanvasEdgesSetId = undefined;
  const ceProto = globalThis.foundry?.canvas?.geometry?.edges?.CanvasEdges?.prototype;
  const EdgeCls = globalThis.foundry?.canvas?.geometry?.edges?.Edge;
  if (typeof ceProto?.set === "function") {
    wrapPathMethod("foundry.canvas.geometry.edges.CanvasEdges.prototype.set", function (wrapped, id, edge) {
      const prevEdge = typeof this?.get === "function" ? this.get(id) : null;
      const sizeBefore = typeof this?.size === "number" ? this.size : 0;
      const stBefore = _edgeIncState.get(this);
      const expectedBefore = stBefore ? stBefore.expectedSize : 0;
      const outerTarget = _inCanvasEdgesSetTarget;
      const outerId = _inCanvasEdgesSetId;
      _inCanvasEdgesSetTarget = this;
      _inCanvasEdgesSetId = id;
      let res;
      let threw = false;
      try {
        res = wrapped(id, edge);
      } catch (err) {
        threw = true;
        // If inner `this.delete(id)` already removed `prevEdge` before `set` threw, still record the deletion.
        if (prevEdge && (typeof this?.has !== "function" || !this.has(id))) {
          const stErr = _edgeIncState.get(this);
          if (stErr && stErr.initialized && !stErr.fullRebuild) {
            if (stErr === stBefore && typeof this?.size === "number") {
              stErr.expectedSize = Math.max(0, expectedBefore + (this.size - sizeBefore));
            }
            stErr.added.delete(prevEdge);
            stErr.removed.add(prevEdge);
            if ((stErr.added.size + stErr.removed.size) > EDGE_INC_MAX_DIRTY) {
              stErr.fullRebuild = true;
              stErr.added.clear();
              stErr.removed.clear();
            }
          }
          if (PERF_CONFIG.perfEnabled && PERF_CONFIG.perfCpuPerception && globalThis.canvas?.ready && this.level?.parent === globalThis.canvas.scene) {
            notifyDynamicEdgeMutation(performance.now(), prevEdge, { skipSpatialLog: _suppressEdgeSpatialLogDepth > 0 });
          }
        }
        throw err;
      } finally {
        _inCanvasEdgesSetTarget = outerTarget;
        _inCanvasEdgesSetId = outerId;
      }
      if (!threw) {
        const st = _edgeIncState.get(this);
        if (st && st.initialized && !st.fullRebuild) {
          if (st === stBefore && typeof this?.size === "number") {
            st.expectedSize = expectedBefore + (this.size - sizeBefore);
          }
          if (prevEdge) {
            st.removed.add(prevEdge);
            st.added.delete(prevEdge);
          }
          if (edge) st.added.add(edge);
          if ((st.added.size + st.removed.size) > EDGE_INC_MAX_DIRTY) {
            st.fullRebuild = true;
            st.added.clear();
            st.removed.clear();
          }
        }
        if (PERF_CONFIG.perfEnabled && PERF_CONFIG.perfCpuPerception && globalThis.canvas?.ready && this.level?.parent === globalThis.canvas.scene) {
          const skipSpatialLog = _suppressEdgeSpatialLogDepth > 0;
          if (!skipSpatialLog && prevEdge) {
            const prevSnap = stBefore?.coords?.get?.(prevEdge);
            const px1 = prevSnap ? prevSnap.ax : prevEdge.a?.x;
            const py1 = prevSnap ? prevSnap.ay : prevEdge.a?.y;
            const px2 = prevSnap ? prevSnap.bx : prevEdge.b?.x;
            const py2 = prevSnap ? prevSnap.by : prevEdge.b?.y;
            const sameGeom = Boolean(
              edge?.a && edge?.b &&
              px1 === edge.a.x && py1 === edge.a.y &&
              px2 === edge.b.x && py2 === edge.b.y
            );
            if (!sameGeom && Number.isFinite(px1) && Number.isFinite(py1) && Number.isFinite(px2) && Number.isFinite(py2)) {
              recordSpatialGeometryMutation(px1, py1, px2, py2);
            }
          }
          notifyDynamicEdgeMutation(performance.now(), edge, { skipSpatialLog });
        }
      }
      return res;
    }, { key: "cpu:trackCanvasEdgesSet", type: "WRAPPER", perfMode: "FAST" });
  }

  if (typeof ceProto?.delete === "function") {
    wrapPathMethod("foundry.canvas.geometry.edges.CanvasEdges.prototype.delete", function (wrapped, id) {
      if (this === _inCanvasEdgesSetTarget && id === _inCanvasEdgesSetId) {
        return wrapped(id);
      }
      const prevEdge = typeof this?.get === "function" ? this.get(id) : null;
      const sizeBefore = typeof this?.size === "number" ? this.size : 0;
      const stBefore = _edgeIncState.get(this);
      const expectedBefore = stBefore ? stBefore.expectedSize : 0;
      const res = wrapped(id);
      if (res) {
        const st = _edgeIncState.get(this);
        if (st && st.initialized && !st.fullRebuild && prevEdge) {
          if (st === stBefore && typeof this?.size === "number") {
            st.expectedSize = Math.max(0, expectedBefore + (this.size - sizeBefore));
          }
          st.added.delete(prevEdge);
          st.removed.add(prevEdge);
          if ((st.added.size + st.removed.size) > EDGE_INC_MAX_DIRTY) {
            st.fullRebuild = true;
            st.added.clear();
            st.removed.clear();
          }
        }
        if (PERF_CONFIG.perfEnabled && PERF_CONFIG.perfCpuPerception && globalThis.canvas?.ready && this.level?.parent === globalThis.canvas.scene) {
          notifyDynamicEdgeMutation(performance.now(), prevEdge, { skipSpatialLog: _suppressEdgeSpatialLogDepth > 0 });
        }
      }
      return res;
    }, { key: "cpu:trackCanvasEdgesDelete", type: "WRAPPER", perfMode: "FAST" });
  }

  if (typeof ceProto?.clear === "function") {
    wrapPathMethod("foundry.canvas.geometry.edges.CanvasEdges.prototype.clear", function (wrapped) {
      const hadEntries = typeof this?.size === "number" ? this.size > 0 : true;
      _edgeIncState.delete(this);
      const res = wrapped();
      if (hadEntries && PERF_CONFIG.perfEnabled && PERF_CONFIG.perfCpuPerception && globalThis.canvas?.ready && this.level?.parent === globalThis.canvas.scene) {
        notifyDynamicEdgeMutation(performance.now(), null, { skipSpatialLog: _suppressEdgeSpatialLogDepth > 0 });
      }
      return res;
    }, { key: "cpu:trackCanvasEdgesClear", type: "WRAPPER", perfMode: "FAST" });
  }

  if (typeof ceProto?.identifyIntersections === "function" && typeof EdgeCls?.identifyEdgeIntersections === "function") {
    wrapPathMethod("foundry.canvas.geometry.edges.CanvasEdges.prototype.identifyIntersections", function (wrapped) {
      const prev = _activeIdentifyEdges;
      _activeIdentifyEdges = this;
      try {
        return wrapped();
      } finally {
        _activeIdentifyEdges = prev;
      }
    }, { key: "cpu:trackCanvasEdgesIdentify", type: "WRAPPER", perfMode: "FAST" });

    wrapPathMethod("foundry.canvas.geometry.edges.Edge.identifyEdgeIntersections", function (wrapped, edges, levelId) {
      const ce = _activeIdentifyEdges;
      if (PERF_CONFIG.perfEnabled && PERF_CONFIG.perfCpuPerception && ce) {
        const st = _edgeIncState.get(ce);
        if (
          st &&
          st.initialized &&
          !st.fullRebuild &&
          st.levelId === levelId &&
          syncEdgeCoordMutations(ce, st)
        ) {
          applyIncrementalEdgeIntersections(ce.values(), levelId, st.added, st.removed);
          for (const rem of st.removed) {
            if (!st.added.has(rem)) st.coords.delete(rem);
          }
          recordEdgeCoordSnapshots(st.added, st.coords);
          st.expectedSize = ce.size;
          st.added.clear();
          st.removed.clear();
          return;
        }
        const res = wrapped(edges, levelId);
        const coords = new Map();
        recordEdgeCoordSnapshots(ce.values(), coords);
        _edgeIncState.set(ce, {
          initialized: true,
          fullRebuild: false,
          levelId,
          expectedSize: ce.size,
          coords,
          added: new Set(),
          removed: new Set()
        });
        return res;
      }
      return wrapped(edges, levelId);
    }, { key: "cpu:incrementalEdgeIntersections", type: "MIXED", perfMode: "FAST" });
  }

  // Skip redundant full-scene `refreshLightSources()` + `LightingLayer#refreshFields()` (core FIXME)
  // when a vision-only token moves without touching any light/darkness source, geometry, darkness, or visionMode.
  const captureLightSrcState = (src) => {
    const d = src.data;
    const anim = d?.animation;
    return {
      updateId: src.updateId,
      active: src.active,
      suppressed: src.suppressed,
      x: src.x,
      y: src.y,
      r: src.radius,
      ratio: src.ratio,
      elev: src.elevation ?? d?.elevation,
      lvl: src.level?.id ?? d?.level ?? "",
      angle: d?.angle,
      rotation: d?.rotation,
      priority: d?.priority,
      vision: Boolean(d?.vision),
      negative: Boolean(d?.negative),
      color: d?.color?.valueOf?.() ?? d?.color ?? "",
      alpha: d?.alpha,
      luminosity: d?.luminosity,
      attenuation: d?.attenuation,
      contrast: d?.contrast,
      saturation: d?.saturation,
      shadows: d?.shadows,
      coloration: d?.coloration,
      animType: anim?.type ?? "",
      animSpeed: anim?.speed,
      animIntensity: anim?.intensity,
      animReverse: Boolean(anim?.reverse)
    };
  };
  const lightSrcStateChanged = (prev, cur) => (
    !prev ||
    prev.updateId !== cur.updateId ||
    prev.active !== cur.active ||
    prev.suppressed !== cur.suppressed ||
    prev.x !== cur.x ||
    prev.y !== cur.y ||
    prev.r !== cur.r ||
    prev.ratio !== cur.ratio ||
    prev.elev !== cur.elev ||
    prev.lvl !== cur.lvl ||
    prev.angle !== cur.angle ||
    prev.rotation !== cur.rotation ||
    prev.priority !== cur.priority ||
    prev.vision !== cur.vision ||
    prev.negative !== cur.negative ||
    prev.color !== cur.color ||
    prev.alpha !== cur.alpha ||
    prev.luminosity !== cur.luminosity ||
    prev.attenuation !== cur.attenuation ||
    prev.contrast !== cur.contrast ||
    prev.saturation !== cur.saturation ||
    prev.shadows !== cur.shadows ||
    prev.coloration !== cur.coloration ||
    prev.animType !== cur.animType ||
    prev.animSpeed !== cur.animSpeed ||
    prev.animIntensity !== cur.animIntensity ||
    prev.animReverse !== cur.animReverse
  );
  const okLightRefresh = wrapFoundryMethod("EffectsCanvasGroup", "refreshLightSources", function (wrapped) {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception) {
      _lightSrcGlobalSig = "";
      _lightSrcPrevCount = -1;
      return wrapped();
    }
    const c = globalThis.canvas;
    const lightingActive = Boolean(c?.lighting?.active || c?.lighting?.highlightObjects);
    const vmSrc = c?.visibility?.visionModeData?.source;
    const visModeId = vmSrc?.visionMode?.id ?? "";
    const vmColor = vmSrc?.visionModeOverrides?.colorRGB ? vmSrc.visionModeOverrides.colorRGB.join(",") : "";
    const colBg = c?.colors?.ambientDaylight?.valueOf?.() ?? "";
    const colDk = c?.colors?.ambientDarkness?.valueOf?.() ?? "";
    const globalSig = `${c?.scene?.id ?? ""}|${c?.level?.id ?? ""}|${_geometryVer}|${_edgeVer}|${c?.environment?.darknessLevel ?? ""}|${visModeId}|${vmColor}|${colBg}|${colDk}|${c?.visibility?.visible ? 1 : 0}`;
    if (globalSig !== _lightSrcGlobalSig) {
      _lightSrcStateCache = new WeakMap();
      _lightSrcGlobalSig = globalSig;
      const res = wrapped();
      let count = 0;
      if (typeof this.allSources === "function") {
        for (const src of this.allSources()) {
          if (!src) continue;
          count++;
          _lightSrcStateCache.set(src, captureLightSrcState(src));
        }
      }
      _lightSrcPrevCount = count;
      _lightingFieldsDirty = false;
      return res;
    }

    let anyRefreshed = false;
    let count = 0;
    if (typeof this.allSources === "function") {
      for (const src of this.allSources()) {
        if (!src) continue;
        count++;
        const prev = _lightSrcStateCache.get(src);
        const cur = captureLightSrcState(src);
        if (lightSrcStateChanged(prev, cur)) {
          src.refresh?.();
          _lightSrcStateCache.set(src, cur);
          anyRefreshed = true;
        }
      }
    }
    if (count !== _lightSrcPrevCount) {
      _lightSrcPrevCount = count;
      anyRefreshed = true;
    }

    if (anyRefreshed) {
      if (lightingActive) {
        c?.lighting?.refreshFields?.();
        _lightingFieldsDirty = false;
      } else {
        _lightingFieldsDirty = true;
      }
    } else {
      perfStats.lightSourcesRefreshSkipped++;
      if (lightingActive && _lightingFieldsDirty) {
        c?.lighting?.refreshFields?.();
        _lightingFieldsDirty = false;
      }
    }
  }, { key: "cpu:skipUnchangedLightSourcesRefresh", type: "MIXED", perfMode: "FAST" });

  return [Boolean(okCellVis), Boolean(okCellFog), Boolean(okLightSweep), Boolean(okDarkSweep), Boolean(okLightRefresh)];
}

let _lightSrcStateCache = new WeakMap();
let _lightSrcGlobalSig = "";
let _lightSrcPrevCount = -1;
let _lightingFieldsDirty = false;

// ---------------------------------------------------------------------------
// Lifecycle Installer
// ---------------------------------------------------------------------------

let _fogExploredTarget = null;
const _onFogExplored = () => {
  _exploredVer++;
};

function bindFogExploredListener() {
  if (_fogExploredTarget && _fogExploredTarget !== globalThis.canvas?.fog) {
    try { _fogExploredTarget.removeEventListener("explored", _onFogExplored); } catch {}
    _fogExploredTarget = null;
  }
  const fog = globalThis.canvas?.fog;
  if (fog && typeof fog.addEventListener === "function" && _fogExploredTarget !== fog) {
    fog.addEventListener("explored", _onFogExplored);
    _fogExploredTarget = fog;
  }
}

export function invalidateCpuGeometry() {
  _geometryVer++;
  recordGlobalGeometryMutation();
}

export function resetCpuCaches({ flushPending = false } = {}) {
  if (flushPending && globalThis.canvas?.ready) {
    _fogThrottle.flushIfDirty(() => Boolean(globalThis.canvas?.visibility?.vision));
    _occMaskThrottle.flushIfDirty();
    _occObjThrottle.flushIfDirty();
    _soundsThrottle.flushIfDirty();
  }
  if (flushPending && (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception)) {
    flushAllDeferredSceneTokenResets();
  }
  _exploredVer++;
  _geometryVer++;
  _edgeVer++;
  recordGlobalGeometryMutation();
  _perceptionVer++;
  _lastDynamicEdgeMutationMs = -Infinity;
  clearEnrichCache();
  _cellVisCache.clear();
  _cellFogCache.clear();
  _tokenStateSnap = new WeakMap();
  _lightSrcStateCache = new WeakMap();
  _lightSrcGlobalSig = "";
  _lightSrcPrevCount = -1;
  _lightingFieldsDirty = false;
  _controlVisionDirty = false;
  clearAnimFlushTimers();
  if (_deferredOffscreenVisTimer !== null) {
    clearTimeout(_deferredOffscreenVisTimer);
    _deferredOffscreenVisTimer = null;
  }
  _deferredOffscreenVisTokens.clear();
  if (_deferredOnScreenVisRaf !== null && typeof globalThis.cancelAnimationFrame === "function") {
    globalThis.cancelAnimationFrame(_deferredOnScreenVisRaf);
    _deferredOnScreenVisRaf = null;
  }
  _deferredOnScreenVisTokens.clear();
  if (_deferredRestrictVisTimer !== null) {
    clearTimeout(_deferredRestrictVisTimer);
    _deferredRestrictVisTimer = null;
  }
  _lastRestrictVisMs = 0;
  _lastRestrictVisActive = null;
  _measureCaches = new WeakMap();
  _fogGuardSnap.clear();
  _dragQ.last = 0;
  _dragRecalcMs = 0;
  _dragRulerMs = 0;
  clearDragPending();
  _fogThrottle.reset();
  _occMaskThrottle.reset();
  _occObjThrottle.reset();
  _soundsThrottle.reset();
  _panDeferrer?.finish(false);
  _itemFormulaCacheGen++;
}

let _healthEstimatePatched = false;
let _fxMasterPatched = false;
const _fxIdleState = { cleanedSceneId: null, dirty: true, lastWarnMs: 0 };

/**
 * Sanitize destroyed PIXI Graphics / DisplayObject refs on FXMaster's GlobalEffectsCompositor.
 * In FXMaster 8.5.1, `detachLayer()` removes `_sceneClipMask` from its parent without clearing the
 * reference; after `canvasTearDown` destroys the graphics (`_geometry = null`), `#_e()` calls
 * `_sceneClipMask.clear()` without checking `.destroyed`, throwing `Cannot read properties of null
 * (reading 'clear')` on every frame at priority -24.5 and permanently stalling `PIXI.Ticker`.
 */
export function sanitizeFxMasterCompositor(comp) {
  if (!comp || typeof comp !== "object") return 0;
  let fixed = 0;
  const gfxKeys = ["_sceneClipMask", "_filterPassSceneClipMask"];
  for (let i = 0; i < gfxKeys.length; i++) {
    const k = gfxKeys[i];
    const g = comp[k];
    if (g && (g.destroyed || g._geometry === null || g.geometry === null)) {
      comp[k] = null;
      fixed++;
    }
  }
  const dispKeys = [
    "_displaySprite",
    "_displayContainer",
    "_aboveDarknessDisplaySprite",
    "_aboveDarknessDisplayContainer"
  ];
  for (let i = 0; i < dispKeys.length; i++) {
    const k = dispKeys[i];
    const d = comp[k];
    if (d && d.destroyed) {
      comp[k] = null;
      fixed++;
    }
  }
  return fixed;
}

function hasLiveFxMasterEffects() {
  const pe = globalThis.canvas?.particleeffects;
  if (
    pe &&
    (
      (pe.particleEffects?.size > 0) ||
      (pe.regionEffects?.size > 0) ||
      (pe.stackEntries?.size > 0) ||
      (pe._dyingSceneEffects?.size > 0)
    )
  ) {
    return true;
  }
  const fe = globalThis.canvas?.filtereffects;
  if (
    fe &&
    (
      (fe.stackEntries?.size > 0) ||
      (fe.regionMasks?.size > 0)
    )
  ) {
    return true;
  }
  return false;
}

export function invalidateFxMasterIdleCache() {
  _fxIdleState.cleanedSceneId = null;
  _fxIdleState.dirty = true;
}

export function patchFxMaster() {
  if (_fxMasterPatched) return true;
  if (!globalThis.game?.modules?.get?.("fxmaster")?.active) return false;
  const compProto = globalThis.CONFIG?.fxmaster?.GlobalEffectsCompositor?.prototype;
  if (!compProto || typeof compProto.renderFrame !== "function") return false;

  const regRender = wrapPathMethod(
    "CONFIG.fxmaster.GlobalEffectsCompositor.prototype.renderFrame",
    function (wrapped, ...args) {
      if (!PERF_CONFIG.perfEnabled) {
        return wrapped(...args);
      }
      const fixed = sanitizeFxMasterCompositor(this);
      if (fixed > 0) perfStats.fxmasterCrashPrevented += fixed;

      const scene = globalThis.canvas?.scene;
      const sceneId = scene?.id ?? null;
      if (
        PERF_CONFIG.perfCpuPerception &&
        sceneId &&
        !this._primaryFrame &&
        !_fxIdleState.dirty &&
        _fxIdleState.cleanedSceneId === sceneId &&
        !hasLiveFxMasterEffects()
      ) {
        perfStats.fxmasterSkipped++;
        return;
      }

      let emptyRows = false;
      if (
        PERF_CONFIG.perfCpuPerception &&
        sceneId &&
        !this._primaryFrame &&
        !hasLiveFxMasterEffects() &&
        typeof this._collectRenderableRows === "function"
      ) {
        try {
          const rows = this._collectRenderableRows(scene);
          emptyRows = Array.isArray(rows) && rows.length === 0;
        } catch {}
      }

      const res = wrapped(...args);
      if (sceneId && !this._primaryFrame) {
        _fxIdleState.dirty = false;
        _fxIdleState.cleanedSceneId = emptyRows ? sceneId : null;
      }
      return res;
    },
    { key: "cpu:fxmasterRenderGuard", type: "MIXED", perfMode: "FAST" }
  );

  let regDetach = null;
  if (typeof compProto.detachLayer === "function") {
    regDetach = wrapPathMethod(
      "CONFIG.fxmaster.GlobalEffectsCompositor.prototype.detachLayer",
      function (wrapped, ...args) {
        invalidateFxMasterIdleCache();
        try {
          return wrapped(...args);
        } finally {
          const fixed = sanitizeFxMasterCompositor(this);
          if (fixed > 0) perfStats.fxmasterCrashPrevented += fixed;
        }
      },
      { key: "cpu:fxmasterDetachGuard", type: "WRAPPER", perfMode: "FAST" }
    );
  }

  let regStack = null;
  if (typeof globalThis.CONFIG?.Canvas?.layers?.fxstack?.layerClass?.prototype?._animate === "function") {
    regStack = wrapPathMethod(
      "CONFIG.Canvas.layers.fxstack.layerClass.prototype._animate",
      function (wrapped, ...args) {
        if (!PERF_CONFIG.perfEnabled) return wrapped(...args);
        try {
          return wrapped(...args);
        } catch (err) {
          const comp = globalThis.CONFIG?.fxmaster?.getGlobalEffectsCompositor?.();
          sanitizeFxMasterCompositor(comp);
          invalidateFxMasterIdleCache();
          perfStats.fxmasterCrashPrevented++;
          const now = performance.now();
          if (now - _fxIdleState.lastWarnMs > 5000) {
            _fxIdleState.lastWarnMs = now;
            console.warn(`${MODULE_ID} | Prevented FXMaster ticker crash:`, err?.message || err);
          }
        }
      },
      { key: "cpu:fxmasterStackAnimateGuard", type: "MIXED", perfMode: "FAST" }
    );
  }

  let regParticles = null;
  if (typeof globalThis.CONFIG?.Canvas?.layers?.particleeffects?.layerClass?.prototype?._animate === "function") {
    regParticles = wrapPathMethod(
      "CONFIG.Canvas.layers.particleeffects.layerClass.prototype._animate",
      function (wrapped, ...args) {
        if (
          PERF_CONFIG.perfEnabled &&
          PERF_CONFIG.perfCpuPerception &&
          !this._tearingDown &&
          !(this.particleEffects?.size > 0) &&
          !(this.regionEffects?.size > 0) &&
          !(this.stackEntries?.size > 0) &&
          !(this._dyingSceneEffects?.size > 0) &&
          !(this._pendingRegionRefreshIds?.size > 0) &&
          !this._pendingRegionRefreshAll
        ) {
          perfStats.fxmasterSkipped++;
          return;
        }
        return wrapped(...args);
      },
      { key: "cpu:fxmasterParticlesIdleSkip", type: "MIXED", perfMode: "FAST" }
    );
  }

  let regFilters = null;
  if (typeof globalThis.CONFIG?.Canvas?.layers?.filtereffects?.layerClass?.prototype?._animate === "function") {
    regFilters = wrapPathMethod(
      "CONFIG.Canvas.layers.filtereffects.layerClass.prototype._animate",
      function (wrapped, ...args) {
        if (
          PERF_CONFIG.perfEnabled &&
          PERF_CONFIG.perfCpuPerception &&
          !this._tearingDown &&
          !(this.stackEntries?.size > 0) &&
          !(this.regionMasks?.size > 0) &&
          !(this._pendingRegionRefreshIds?.size > 0) &&
          !this._pendingRegionRefreshAll
        ) {
          perfStats.fxmasterSkipped++;
          return;
        }
        return wrapped(...args);
      },
      { key: "cpu:fxmasterFiltersIdleSkip", type: "MIXED", perfMode: "FAST" }
    );
  }

  _fxMasterPatched = Boolean(regRender || regDetach || regStack || regParticles || regFilters);
  if (_fxMasterPatched && typeof globalThis.Hooks?.on === "function") {
    for (const h of [
      "canvasInit",
      "canvasReady",
      "canvasTearDown",
      "updateScene",
      "createRegion",
      "updateRegion",
      "deleteRegion",
      "createRegionBehavior",
      "updateRegionBehavior",
      "deleteRegionBehavior",
      "updateSetting",
      "fxmaster.updateWeather",
      "fxmaster.switchWeather",
      "fxmaster.updateFilters",
      "fxmaster.updateParticleEffects"
    ]) {
      Hooks.on(h, invalidateFxMasterIdleCache);
    }
  }
  return _fxMasterPatched;
}

export function _resetFxMasterPatchForTests() {
  _fxMasterPatched = false;
  invalidateFxMasterIdleCache();
}

/**
 * Short-circuit Health Estimate's per-refreshToken work when an estimate is not shown.
 * In Health Estimate's `_handleOverlay`, `token.isVisible` runs before `hovered`, causing
 * full visibility raycasts for every token on every `refreshToken` frame during movement.
 * `showCondition` also allocates `[...game.combats]` even when `!hovered && display !== "always"`.
 */
export function patchHealthEstimate() {
  if (_healthEstimatePatched) return true;
  const he = globalThis.game?.healthEstimate;
  if (!he || !globalThis.game?.modules?.get?.("healthEstimate")?.active) return false;
  const proto = he.constructor?.prototype;
  if (!proto || typeof proto._handleOverlay !== "function") return false;

  const regOverlay = wrapPathMethod(
    "game.healthEstimate.constructor.prototype._handleOverlay",
    function (wrapped, token, hovered) {
      if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception) {
        return wrapped(token, hovered);
      }
      if (!hovered && this.settings?.display !== "always") {
        const estimate = token?.id ? this._cache?.[token.id] : null;
        if (estimate) {
          if (estimate.visible) estimate.visible = false;
          if (globalThis.game?.Levels3DPreview?._active) {
            const token3d = globalThis.game.Levels3DPreview.tokens?.[token.id];
            if (token3d?.healthEstimate) token3d.healthEstimate.visible = false;
          }
        }
        perfStats.healthEstimateSkipped++;
        return;
      }
      return wrapped(token, hovered);
    },
    { key: "cpu:healthEstimateOverlay", type: "MIXED", perfMode: "FAST" }
  );

  let regShow = null;
  if (typeof proto.showCondition === "function") {
    regShow = wrapPathMethod(
      "game.healthEstimate.constructor.prototype.showCondition",
      function (wrapped, hovered) {
        if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception) {
          return wrapped(hovered);
        }
        const display = this.settings?.display;
        if (display === "disabled") return false;
        if (display !== "always" && !hovered) return false;
        if (!this.combatOnly) return true;
        return wrapped(hovered);
      },
      { key: "cpu:healthEstimateShowCondition", type: "MIXED", perfMode: "FAST" }
    );
  }

  _healthEstimatePatched = Boolean(regOverlay || regShow);
  return _healthEstimatePatched;
}

export function _resetHealthEstimatePatchForTests() {
  _healthEstimatePatched = false;
}

// ---------------------------------------------------------------------------
// 7. Actor / Roll / Intl Micro-Caches (yields to empyrea-api when active)
// ---------------------------------------------------------------------------

const INT_FORMULA_RE = /^\d+$/;
const MAX_NUMBER_FORMAT_CACHE = 128;
const MAX_LIST_FORMAT_CACHE = 32;
const _finalPhaseRollData = new WeakMap();

function isSimpleRollDataOptions(options) {
  if (options === undefined || options === null) return true;
  if (typeof options !== "object") return false;
  for (const key in options) {
    if (key !== "deterministic") return false;
  }
  return true;
}

function buildNumberFormatKey(locales, options) {
  let locKey = "";
  if (typeof locales === "string") {
    locKey = locales;
  } else if (Array.isArray(locales)) {
    for (let i = 0; i < locales.length; i++) {
      if (typeof locales[i] !== "string") return null;
    }
    locKey = locales.join(",");
  } else if (locales !== undefined) {
    return null;
  }
  if (options === undefined) return locKey;
  if (options === null || typeof options !== "object" || Object.getPrototypeOf(options) !== Object.prototype) {
    return null;
  }
  const keys = Object.keys(options);
  if (keys.length === 0) return locKey;
  keys.sort();
  let optKey = "";
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const v = options[k];
    const t = typeof v;
    if (v !== undefined && v !== null && t !== "string" && t !== "number" && t !== "boolean") return null;
    if (v !== undefined) optKey += `|${JSON.stringify(k)}=${t}:${JSON.stringify(v)}`;
  }
  return `${locKey}${optKey}`;
}

let _origIntlNumberFormat = null;
let _blIntlNumberFormat = null;

function installIntlNumberFormatCache() {
  const OrigNumberFormat = globalThis.Intl?.NumberFormat;
  if (typeof OrigNumberFormat !== "function" || OrigNumberFormat._empyreaCached || OrigNumberFormat._blCached) return;
  const cache = new Map();
  const CachedNumberFormat = function NumberFormat(locales, options) {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception) {
      return new OrigNumberFormat(locales, options);
    }
    const key = buildNumberFormatKey(locales, options);
    if (key !== null) {
      let inst = cache.get(key);
      if (inst) return inst;
      inst = new OrigNumberFormat(locales, options);
      if (cache.size >= MAX_NUMBER_FORMAT_CACHE) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(key, inst);
      return inst;
    }
    return new OrigNumberFormat(locales, options);
  };
  CachedNumberFormat.prototype = OrigNumberFormat.prototype;
  if (typeof OrigNumberFormat.supportedLocalesOf === "function") {
    CachedNumberFormat.supportedLocalesOf = OrigNumberFormat.supportedLocalesOf.bind(OrigNumberFormat);
  }
  CachedNumberFormat._blCached = true;
  _origIntlNumberFormat = OrigNumberFormat;
  _blIntlNumberFormat = CachedNumberFormat;
  globalThis.Intl.NumberFormat = CachedNumberFormat;
}

function restoreIntlNumberFormatCache() {
  if (_blIntlNumberFormat && _origIntlNumberFormat && globalThis.Intl?.NumberFormat === _blIntlNumberFormat) {
    globalThis.Intl.NumberFormat = _origIntlNumberFormat;
  }
  _blIntlNumberFormat = null;
  _origIntlNumberFormat = null;
}

let _actorMicroCachesPatched = false;
const _startupBootMicroCacheHandles = [];

function registerActorAndRollMicroCacheWrappers(keyPrefix) {
  installIntlNumberFormatCache();
  let any = false;
  const handles = [];

  if (typeof globalThis.foundry?.helpers?.Localization?.prototype?.getListFormatter === "function") {
    const listCache = new Map();
    const h = wrapPathMethod(
      "foundry.helpers.Localization.prototype.getListFormatter",
      function (wrapped, opts = {}) {
        if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception) return wrapped(opts);
        const { style = "long", type = "conjunction" } = opts || {};
        const key = `${String(this?.lang ?? "")}|${style}|${type}`;
        let fmt = listCache.get(key);
        if (fmt) return fmt;
        fmt = wrapped({ style, type });
        if (fmt) {
          if (listCache.size >= MAX_LIST_FORMAT_CACHE) {
            const oldest = listCache.keys().next().value;
            if (oldest !== undefined) listCache.delete(oldest);
          }
          listCache.set(key, fmt);
        }
        return fmt;
      },
      { key: `${keyPrefix}listFormatterCache`, type: "MIXED", perfMode: "FAST" }
    );
    if (h) {
      handles.push(h);
      any = true;
    }
  }

  if (
    typeof globalThis.foundry?.dice?.Roll?.parse === "function" &&
    typeof globalThis.foundry?.dice?.terms?.NumericTerm === "function"
  ) {
    const NumericTerm = globalThis.foundry.dice.terms.NumericTerm;
    const h = wrapPathMethod(
      "foundry.dice.Roll.parse",
      function (wrapped, formula, data) {
        if (PERF_CONFIG.perfEnabled && PERF_CONFIG.perfCpuPerception && typeof formula === "string") {
          if (formula.length === 0) {
            perfStats.rollParseFastHits++;
            return [];
          }
          if (formula.length <= 15 && INT_FORMULA_RE.test(formula)) {
            perfStats.rollParseFastHits++;
            return [new NumericTerm({ number: Number(formula), options: { flavor: null } })];
          }
        }
        return wrapped(formula, data);
      },
      { key: `${keyPrefix}rollParseFastPath`, type: "MIXED", perfMode: "FAST" }
    );
    if (h) {
      handles.push(h);
      any = true;
    }
  }

  const cloneRollDataSafe = (val, seen = new WeakMap()) => {
    if (!val || typeof val !== "object") return val;
    if (seen.has(val)) return seen.get(val);
    const proto = Object.getPrototypeOf(val);
    if (proto === Object.prototype || proto === null) {
      const out = proto === null ? Object.create(null) : {};
      seen.set(val, out);
      const keys = Object.keys(val);
      const allNames = Object.getOwnPropertyNames(val);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        out[k] = cloneRollDataSafe(val[k], seen);
      }
      if (allNames.length > keys.length) {
        for (let i = 0; i < allNames.length; i++) {
          const k = allNames[i];
          const desc = Object.getOwnPropertyDescriptor(val, k);
          if (!desc || desc.enumerable) continue;
          if ("get" in desc || "set" in desc) {
            if (typeof desc.set === "function") {
              // Isolate per-clone writes so closure-bound setters (e.g. DAE's `data._tokenUuid = uuid`)
              // cannot mutate the shared cached object and poison subsequent clones.
              let hasLocal = false;
              let localVal;
              const origGet = desc.get;
              Object.defineProperty(out, k, {
                configurable: desc.configurable,
                enumerable: desc.enumerable,
                get: origGet ? function () { return hasLocal ? localVal : origGet.call(this); } : undefined,
                set(v) {
                  hasLocal = true;
                  localVal = v;
                }
              });
            } else {
              Object.defineProperty(out, k, desc);
            }
          } else {
            Object.defineProperty(out, k, { ...desc, value: cloneRollDataSafe(desc.value, seen) });
          }
        }
      }
      return out;
    }
    if (proto === Array.prototype) {
      const arr = new Array(val.length);
      seen.set(val, arr);
      for (let i = 0; i < val.length; i++) arr[i] = cloneRollDataSafe(val[i], seen);
      return arr;
    }
    // Strictly match plain Set/Map prototypes only: Foundry's `Collection` extends `Map` with a
    // value-only `[Symbol.iterator]`, so `val instanceof Map` + `for (const [k, v] of val)` throws TypeError!
    if (proto === Set.prototype) {
      const s = new Set();
      seen.set(val, s);
      for (const item of Set.prototype.values.call(val)) s.add(cloneRollDataSafe(item, seen));
      return s;
    }
    if (proto === Map.prototype) {
      const m = new Map();
      seen.set(val, m);
      for (const [k, v] of Map.prototype.entries.call(val)) m.set(k, cloneRollDataSafe(v, seen));
      return m;
    }
    return val;
  };
  const invalidateFinalRollDataForActor = (actor) => {
    const entry = actor ? _finalPhaseRollData.get(actor) : null;
    if (entry) {
      entry.det = null;
      entry.raw = null;
    }
  };

  const actorProto = globalThis.CONFIG?.Actor?.documentClass?.prototype;
  if (typeof actorProto?.applyActiveEffects === "function" && typeof actorProto?.getRollData === "function") {
    const hApply = wrapPathMethod(
      "CONFIG.Actor.documentClass.prototype.applyActiveEffects",
      function (wrapped, phase, ...args) {
        if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception || phase !== "final") {
          return wrapped(phase, ...args);
        }
        let entry = _finalPhaseRollData.get(this);
        if (!entry) {
          entry = { depth: 0, det: null, raw: null };
          _finalPhaseRollData.set(this, entry);
        }
        entry.depth++;
        try {
          return wrapped(phase, ...args);
        } finally {
          entry.depth--;
          if (entry.depth <= 0) _finalPhaseRollData.delete(this);
        }
      },
      { key: `${keyPrefix}actorApplyFinalScope`, type: "WRAPPER", perfMode: "FAST" }
    );
    const hRollData = wrapPathMethod(
      "CONFIG.Actor.documentClass.prototype.getRollData",
      function (wrapped, options, ...rest) {
        if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception) return wrapped(options, ...rest);
        const entry = rest.length === 0 ? _finalPhaseRollData.get(this) : undefined;
        if (!entry || entry.depth <= 0 || !isSimpleRollDataOptions(options)) {
          return wrapped(options, ...rest);
        }
        const slot = options?.deterministic ? "det" : "raw";
        let cached = entry[slot];
        if (!cached) {
          cached = wrapped(options);
          if (cached && typeof cached === "object") entry[slot] = cached;
          else return cached;
        } else {
          perfStats.actorRollDataHits++;
        }
        return cloneRollDataSafe(cached);
      },
      { key: `${keyPrefix}actorFinalRollDataCache`, type: "MIXED", perfMode: "FAST", ignoreConflictsWith: ["dae"] }
    );
    if (typeof actorProto._prepareSpellcasting === "function") {
      const hSpell = wrapPathMethod(
        "CONFIG.Actor.documentClass.prototype._prepareSpellcasting",
        function (wrapped, ...args) {
          try {
            return wrapped(...args);
          } finally {
            invalidateFinalRollDataForActor(this);
          }
        },
        { key: `${keyPrefix}actorFinalRollDataInvalidateSpellcasting`, type: "WRAPPER", perfMode: "FAST" }
      );
      if (hSpell) handles.push(hSpell);
    }
    const baseActorProto = globalThis.foundry?.documents?.Actor?.prototype;
    if (
      typeof baseActorProto?.applyActiveEffects === "function" &&
      baseActorProto !== actorProto &&
      baseActorProto.applyActiveEffects !== actorProto.applyActiveEffects
    ) {
      const hSuperApply = wrapPathMethod(
        "foundry.documents.Actor.prototype.applyActiveEffects",
        function (wrapped, phase, ...args) {
          try {
            return wrapped(phase, ...args);
          } finally {
            if (phase === "final") invalidateFinalRollDataForActor(this);
          }
        },
        { key: `${keyPrefix}actorFinalRollDataInvalidateSuperApply`, type: "WRAPPER", perfMode: "FAST" }
      );
      if (hSuperApply) handles.push(hSuperApply);
    }
    const aeCls = globalThis.CONFIG?.ActiveEffect?.documentClass;
    if (typeof aeCls?.applyChange === "function") {
      const hInvalidateV14 = wrapPathMethod(
        "CONFIG.ActiveEffect.documentClass.applyChange",
        function (wrapped, doc, ...rest) {
          try {
            return wrapped(doc, ...rest);
          } finally {
            invalidateFinalRollDataForActor(doc);
            if (doc?.parent) invalidateFinalRollDataForActor(doc.parent);
          }
        },
        { key: `${keyPrefix}actorFinalRollDataInvalidateApplyChange`, type: "WRAPPER", perfMode: "FAST" }
      );
      if (hInvalidateV14) handles.push(hInvalidateV14);
    }
    const baseAeCls = globalThis.foundry?.documents?.ActiveEffect;
    if (
      typeof baseAeCls?.applyChange === "function" &&
      baseAeCls !== aeCls &&
      baseAeCls.applyChange !== aeCls?.applyChange
    ) {
      const hInvalidateBaseV14 = wrapPathMethod(
        "foundry.documents.ActiveEffect.applyChange",
        function (wrapped, doc, ...rest) {
          try {
            return wrapped(doc, ...rest);
          } finally {
            invalidateFinalRollDataForActor(doc);
            if (doc?.parent) invalidateFinalRollDataForActor(doc.parent);
          }
        },
        { key: `${keyPrefix}actorFinalRollDataInvalidateBaseApplyChange`, type: "WRAPPER", perfMode: "FAST" }
      );
      if (hInvalidateBaseV14) handles.push(hInvalidateBaseV14);
    }
    const aeProto = aeCls?.prototype;
    if (typeof aeProto?.apply === "function") {
      const hInvalidate = wrapPathMethod(
        "CONFIG.ActiveEffect.documentClass.prototype.apply",
        function (wrapped, actor, ...rest) {
          try {
            return wrapped(actor, ...rest);
          } finally {
            invalidateFinalRollDataForActor(actor);
          }
        },
        { key: `${keyPrefix}actorFinalRollDataInvalidate`, type: "WRAPPER", perfMode: "FAST" }
      );
      if (hInvalidate) handles.push(hInvalidate);
    }
    if (hApply) handles.push(hApply);
    if (hRollData) handles.push(hRollData);
    if (hApply && hRollData) any = true;
  }

  return { any, handles };
}

export function patchActorAndRollMicroCaches() {
  if (_actorMicroCachesPatched) return true;
  if (isAgPerfCoreActive() || isEmpyreaApiActive()) return false;

  const { any } = registerActorAndRollMicroCacheWrappers("cpu:");
  _actorMicroCachesPatched = any;
  return any;
}

/**
 * Install safe micro-caches and compatibility warning dedup during `init`, BEFORE
 * `Game#initializeDocuments()` prepares all world Actors/Items.
 * When `empyrea-api` is active (which installs its own `actorPerfCache` only during `setup`),
 * register temporary `cpu:boot:*` slots for the `init -> initializeDocuments` window and tear
 * them down automatically in `finally` right after `Game#initializeDocuments()` returns (BEFORE
 * `Hooks.callAll("setup")`), guaranteeing zero libWrapper conflicts regardless of module order.
 */
export function installStartupBootMicroCaches() {
  patchCompatibilityWarningDedup();
  if (isAgPerfCoreActive()) return false;
  installIntlNumberFormatCache();
  if (!isEmpyreaApiActive()) {
    return patchActorAndRollMicroCaches();
  }
  if (_startupBootMicroCacheHandles.length > 0) return true;
  const { any, handles } = registerActorAndRollMicroCacheWrappers("cpu:boot:");
  for (let i = 0; i < handles.length; i++) _startupBootMicroCacheHandles.push(handles[i]);
  const initDocsPath = typeof globalThis.foundry?.Game?.prototype?.initializeDocuments === "function"
    ? "foundry.Game.prototype.initializeDocuments"
    : (typeof globalThis.Game?.prototype?.initializeDocuments === "function" ? "Game.prototype.initializeDocuments" : null);
  if (initDocsPath) {
    const hScope = wrapPathMethod(
      initDocsPath,
      function (wrapped, ...args) {
        let isAsync = false;
        try {
          const result = wrapped(...args);
          if (result && typeof result.then === "function") {
            isAsync = true;
            if (typeof result.finally === "function") {
              return result.finally(() => {
                teardownStartupBootMicroCaches();
              });
            }
            return Promise.resolve(result).finally(() => {
              teardownStartupBootMicroCaches();
            });
          }
          return result;
        } finally {
          if (!isAsync) teardownStartupBootMicroCaches();
        }
      },
      { key: "cpu:boot:initDocsScope", type: "WRAPPER", perfMode: "FAST" }
    );
    if (hScope) _startupBootMicroCacheHandles.push(hScope);
  }
  return any;
}

export function teardownStartupBootMicroCaches() {
  let removed = 0;
  while (_startupBootMicroCacheHandles.length > 0) {
    const h = _startupBootMicroCacheHandles.pop();
    try {
      if (h?.unregister?.()) removed++;
    } catch {}
  }
  if (isEmpyreaApiActive()) {
    restoreIntlNumberFormatCache();
  }
  return removed;
}

export function _resetActorMicroCachesForTests() {
  teardownStartupBootMicroCaches();
  restoreIntlNumberFormatCache();
  _actorMicroCachesPatched = false;
}

let _compatWarnPatched = false;
const _seenCompatWarnings = new Set();

export function patchCompatibilityWarningDedup() {
  if (_compatWarnPatched) return true;
  if (typeof globalThis.foundry?.utils?.logCompatibilityWarning !== "function") return false;
  const desc = Object.getOwnPropertyDescriptor(globalThis.foundry.utils, "logCompatibilityWarning");
  if (desc && !desc.configurable) return false;
  const h = wrapPathMethod(
    "foundry.utils.logCompatibilityWarning",
    function (wrapped, message, options = {}) {
      if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception) {
        return wrapped(message, options);
      }
      const errMode = globalThis.CONST?.COMPATIBILITY_MODES?.ERROR ?? 2;
      const effMode = options?.mode ?? globalThis.CONFIG?.compatibility?.mode;
      if (effMode === errMode) {
        return wrapped(message, options);
      }
      const key = `${String(message)}|${options?.since ?? ""}|${options?.until ?? ""}`;
      if (_seenCompatWarnings.has(key)) {
        perfStats.compatWarningsDeduped++;
        return;
      }
      if (_seenCompatWarnings.size >= 256) {
        _seenCompatWarnings.delete(_seenCompatWarnings.values().next().value);
      }
      _seenCompatWarnings.add(key);
      return wrapped(message, options);
    },
    { key: "cpu:compatWarnDedup", type: "MIXED", perfMode: "FAST" }
  );
  if (h) _compatWarnPatched = true;
  return Boolean(h);
}

export function _resetCompatWarnDedupForTests() {
  _compatWarnPatched = false;
  _seenCompatWarnings.clear();
}

// ---------------------------------------------------------------------------
// 7. Deferred Startup prepareDerivedData for Unattached World Items (F5 boost)
// ---------------------------------------------------------------------------

let _deferredItemPatched = false;
let _startupDeferWindowOpen = false;
const _deferredWorldItems = new Set();
let _deferredFlushScheduled = false;
let _deferredFallbackTimer = null;

export function ensureItemDerivedPrepared(item) {
  if (!item || !item._blDeferredDerived) return false;
  item._blDeferredDerived = false;
  _deferredWorldItems.delete(item);
  if (item._blFlushingDeferred) return false;
  item._blFlushingDeferred = true;
  try {
    if (typeof item.prepareDerivedData === "function") {
      item.prepareDerivedData();
      perfStats.startupItemsFlushed++;
    }
    return true;
  } catch {
    return false;
  } finally {
    item._blFlushingDeferred = false;
  }
}

export function flushDeferredWorldItemsSync() {
  _startupDeferWindowOpen = false;
  if (_deferredFallbackTimer) {
    clearTimeout(_deferredFallbackTimer);
    _deferredFallbackTimer = null;
  }
  _deferredFlushScheduled = false;
  for (const item of Array.from(_deferredWorldItems)) {
    ensureItemDerivedPrepared(item);
  }
  _deferredWorldItems.clear();
}

function scheduleDeferredWorldItemFlush(initialDelayMs = 120) {
  if (_deferredFlushScheduled || !_deferredWorldItems.size) return;
  _deferredFlushScheduled = true;

  const runChunk = () => {
    if (!_deferredWorldItems.size) {
      _deferredFlushScheduled = false;
      return;
    }
    const t0 = performance.now();
    const budgetMs = 6;
    for (const item of _deferredWorldItems) {
      ensureItemDerivedPrepared(item);
      if ((performance.now() - t0) >= budgetMs) break;
    }
    if (_deferredWorldItems.size > 0) {
      if (typeof globalThis.requestIdleCallback === "function") {
        globalThis.requestIdleCallback(() => runChunk(), { timeout: 250 });
      } else {
        setTimeout(runChunk, 16);
      }
    } else {
      _deferredFlushScheduled = false;
    }
  };

  setTimeout(() => {
    if (typeof globalThis.requestIdleCallback === "function") {
      globalThis.requestIdleCallback(() => runChunk(), { timeout: 300 });
    } else {
      runChunk();
    }
  }, Math.max(0, initialDelayMs));
}

export function installDeferredStartupItemDerived() {
  if (_deferredItemPatched) return true;
  const itemProto = globalThis.CONFIG?.Item?.documentClass?.prototype;
  if (typeof itemProto?.prepareDerivedData !== "function") return false;

  _startupDeferWindowOpen = !globalThis.game?.ready;

  const hDer = wrapPathMethod(
    "CONFIG.Item.documentClass.prototype.prepareDerivedData",
    function (wrapped, ...args) {
      if (
        _startupDeferWindowOpen &&
        !this._blFlushingDeferred &&
        PERF_CONFIG.perfEnabled &&
        PERF_CONFIG.perfCpuPerception &&
        !this.parent &&
        !this.pack
      ) {
        this._blDeferredDerived = true;
        _deferredWorldItems.add(this);
        perfStats.startupItemsDeferred++;
        return;
      }
      if (this._blDeferredDerived) {
        this._blDeferredDerived = false;
        _deferredWorldItems.delete(this);
      }
      return wrapped(...args);
    },
    { key: "cpu:deferredWorldItemDerived", type: "MIXED", perfMode: "FAST" }
  );
  if (!hDer) return false;
  _deferredItemPatched = true;

  if (typeof itemProto.getRollData === "function") {
    wrapPathMethod(
      "CONFIG.Item.documentClass.prototype.getRollData",
      function (wrapped, ...args) {
        if (this._blDeferredDerived) ensureItemDerivedPrepared(this);
        return wrapped(...args);
      },
      { key: "cpu:deferredWorldItemRollData", type: "WRAPPER", perfMode: "FAST" }
    );
  }

  // Ensure deferred world items finish prepareDerivedData BEFORE any DocumentSheetV2 builds render context
  if (typeof globalThis.foundry?.applications?.api?.DocumentSheetV2?.prototype?._prepareContext === "function") {
    wrapPathMethod(
      "foundry.applications.api.DocumentSheetV2.prototype._prepareContext",
      function () {
        if (this.document?._blDeferredDerived) ensureItemDerivedPrepared(this.document);
      },
      { key: "cpu:deferredWorldItemSheetContext", type: "LISTENER", perfMode: "FAST" }
    );
  }

  if (typeof globalThis.Hooks?.once === "function") {
    Hooks.once("ready", () => {
      _startupDeferWindowOpen = false;
      if (!_deferredWorldItems.size) return;
      if (globalThis.game?.settings?.get?.("core", "noCanvas")) {
        scheduleDeferredWorldItemFlush(60);
      } else {
        Hooks.once("canvasReady", () => {
          if (_deferredFallbackTimer) { clearTimeout(_deferredFallbackTimer); _deferredFallbackTimer = null; }
          scheduleDeferredWorldItemFlush(120);
        });
        _deferredFallbackTimer = setTimeout(() => {
          _deferredFallbackTimer = null;
          scheduleDeferredWorldItemFlush(0);
        }, 3000);
      }
    });
    Hooks.on("renderApplicationV2", (app) => {
      if (app?.document?._blDeferredDerived) ensureItemDerivedPrepared(app.document);
    });
  }

  return true;
}

export function _resetDeferredStartupItemsForTests() {
  _deferredItemPatched = false;
  _startupDeferWindowOpen = false;
  _deferredFlushScheduled = false;
  if (_deferredFallbackTimer) {
    clearTimeout(_deferredFallbackTimer);
    _deferredFallbackTimer = null;
  }
  _deferredWorldItems.clear();
}

// ---------------------------------------------------------------------------
// 7b. Fast Zero-Copy Edge Cloning & Direct Scan for ClockwiseSweepPolygon
// ---------------------------------------------------------------------------

/** @type {WeakMap<object, Function>} prototype -> monomorphic in-object SweepEdge constructor */
const _sweepEdgeCtors = new WeakMap();

function cloneEdgeIntersections(intersections) {
  if (!intersections || typeof intersections !== "object") return {};
  const out = {};
  for (const k in intersections) {
    if (!Object.prototype.hasOwnProperty.call(intersections, k)) continue;
    const arr = intersections[k];
    out[k] = Array.isArray(arr) ? arr.slice() : arr;
  }
  return out;
}

function getSweepEdgeCtor(proto) {
  let Ctor = _sweepEdgeCtors.get(proto);
  if (!Ctor) {
    Ctor = function SweepEdge(e) {
      this.a = e.a;
      this.b = e.b;
      this.type = e.type;
      this.id = e.id;
      this.object = e.object;
      this.direction = e.direction;
      this.light = e.light;
      this.darkness = e.darkness;
      this.move = e.move;
      this.sight = e.sight;
      this.sound = e.sound;
      this.threshold = e.threshold;
      this.priority = e.priority;
      this.nw = e.nw;
      this.se = e.se;
      this.bounds = e.bounds;
      this.intersections = cloneEdgeIntersections(e.intersections);
      this.vertexA = undefined;
      this.vertexB = undefined;
    };
    Ctor.prototype = proto;
    _sweepEdgeCtors.set(proto, Ctor);
  }
  return Ctor;
}

/**
 * Shallow-clone a Foundry v14 `Edge` for single-sweep `ClockwiseSweepPolygon` use.
 * Uses a monomorphic V8 constructor (`in-object` properties, avoiding `Object.create`
 * backing-store deopts) while skipping `new PIXI.Point`, `new PIXI.Rectangle`, and
 * `Object.entries(intersections).reduce`. Only `vertexA`/`vertexB` are mutated.
 */
export function fastCloneEdgeForSweep(e, cachedEdgeProto = null) {
  const proto = Object.getPrototypeOf(e);
  const Ctor = getSweepEdgeCtor(cachedEdgeProto && proto === cachedEdgeProto ? cachedEdgeProto : proto);
  return new Ctor(e);
}

export function fastIdentifySweepEdges(poly, edgeProto = null, nativeGetEdges = null) {
  const levelEdges = poly?.level?.edges;
  const bb = poly?.config?.boundingBox;
  const edgeTypes = poly?._edgeTypes;
  const edges = poly?.edges;
  if (!levelEdges || !bb || !edgeTypes || !edges) return false;

  const sceneRect = poly.scene?.dimensions?.sceneRect;
  const canDirectScan = Boolean(
    sceneRect &&
    levelEdges instanceof Map &&
    typeof levelEdges.identifyIntersections === "function" &&
    typeof poly.scene?.initializeEdges === "function" &&
    (!nativeGetEdges || levelEdges.getEdges === nativeGetEdges) &&
    bb.left <= sceneRect.left && bb.right >= sceneRect.right &&
    bb.top <= sceneRect.top && bb.bottom >= sceneRect.bottom
  );

  if (canDirectScan) {
    poly.scene.initializeEdges();
    if (levelEdges.size) levelEdges.identifyIntersections();
    const useInner = Boolean(poly.useInnerBounds);
    const bbL = bb.left;
    const bbR = bb.right;
    const bbT = bb.top;
    const bbB = bb.bottom;
    for (const edge of levelEdges.values()) {
      const et = edge.type;
      if (et === "innerBounds") {
        if (useInner) edges.add(fastCloneEdgeForSweep(edge, edgeProto));
        continue;
      }
      if (et === "outerBounds") {
        if (!useInner) edges.add(fastCloneEdgeForSweep(edge, edgeProto));
        continue;
      }
      const eb = edge.bounds;
      if (eb && (eb.right < bbL || eb.left > bbR || eb.bottom < bbT || eb.top > bbB)) continue;
      if (poly._testEdgeInclusion(edge, edgeTypes)) {
        edges.add(fastCloneEdgeForSweep(edge, edgeProto));
      }
    }
    perfStats.fastSweepEdgesRuns++;
    return true;
  }

  if (typeof levelEdges.getEdges !== "function") return false;
  const matchedEdges = levelEdges.getEdges(bb, {
    includeOuterBounds: !poly.useInnerBounds,
    includeInnerBounds: Boolean(poly.useInnerBounds),
    collisionTest: (edge) => poly._testEdgeInclusion(edge, edgeTypes)
  });
  for (const edge of matchedEdges) {
    edges.add(fastCloneEdgeForSweep(edge, edgeProto));
  }
  perfStats.fastSweepEdgesRuns++;
  return true;
}

export function fastIdentifySweepVertices(poly, PV, orient2dFast) {
  const edgeMap = new Map();
  const vertices = poly.vertices;
  const origin = poly.origin;
  const type = poly.config.type;
  for (const edge of poly.edges) {
    edgeMap.set(edge.id, edge);
    const ax = edge.a.x;
    const ay = edge.a.y;
    const ak = PV.getKey(ax, ay);
    let vA = vertices.get(ak);
    if (!vA) {
      vA = new PV(ax, ay);
      vertices.set(ak, vA);
    }
    const bx = edge.b.x;
    const by = edge.b.y;
    const bk = PV.getKey(bx, by);
    let vB = vertices.get(bk);
    if (!vB) {
      vB = new PV(bx, by);
      vertices.set(bk, vB);
    }
    const o = orient2dFast(origin, vA, vB);
    if (o > 0) {
      edge.vertexA = vB;
      edge.vertexB = vA;
      vB.attachEdge(edge, -1, type);
      vA.attachEdge(edge, 1, type);
    } else {
      edge.vertexA = vA;
      edge.vertexB = vB;
      if (o !== 0) {
        vA.attachEdge(edge, -1, type);
        vB.attachEdge(edge, 1, type);
      }
    }
  }
  poly._identifyIntersections(edgeMap);
}

function patchFastClockwiseSweep() {
  const CSP = globalThis.foundry?.canvas?.geometry?.ClockwiseSweepPolygon;
  const EdgeCls = globalThis.foundry?.canvas?.geometry?.edges?.Edge;
  const CanvasEdgesCls = globalThis.foundry?.canvas?.geometry?.edges?.CanvasEdges;
  const PV = globalThis.foundry?.canvas?.geometry?.edges?.PolygonVertex;
  const orient2dFast = globalThis.foundry?.utils?.orient2dFast;
  if (!CSP?.prototype || !EdgeCls?.prototype || !PV || typeof orient2dFast !== "function") return [false, false];

  const edgeProto = EdgeCls.prototype;
  const nativeGetEdges = CanvasEdgesCls?.prototype?.getEdges ?? null;
  // Pre-warm the monomorphic V8 constructor for Edge.prototype
  getSweepEdgeCtor(edgeProto);

  const okEdges = wrapPathMethod("foundry.canvas.geometry.ClockwiseSweepPolygon.prototype._identifyEdges", function (wrapped) {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception) return wrapped();
    if (!fastIdentifySweepEdges(this, edgeProto, nativeGetEdges)) return wrapped();
  }, { key: "cpu:fastSweepIdentifyEdges", type: "MIXED", perfMode: "FAST" });

  const okVerts = wrapPathMethod("foundry.canvas.geometry.ClockwiseSweepPolygon.prototype._identifyVertices", function (wrapped) {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception) return wrapped();
    fastIdentifySweepVertices(this, PV, orient2dFast);
  }, { key: "cpu:fastSweepIdentifyVertices", type: "MIXED", perfMode: "FAST" });

  return [Boolean(okEdges), Boolean(okVerts)];
}

const SCOPED_SCENE_RESET_COLLECTIONS = new Set([
  "tokens",
  "walls",
  "tiles",
  "lights",
  "sounds",
  "notes",
  "drawings",
  "templates"
]);
const SCOPED_SCENE_CREATE_DELETE_COLLECTIONS = new Set([
  "tokens",
  "lights",
  "sounds",
  "notes",
  "drawings",
  "templates"
]);
/** @type {WeakMap<object, { collection: string, ids: string[] | null, ts: number }>} */
const _pendingScopedSceneResets = new WeakMap();

function hasTokenAttachedRegion(scene, batch) {
  if (!scene?.regions?.size || !batch?.length) return false;
  const batchIds = new Set();
  for (let i = 0; i < batch.length; i++) {
    const item = batch[i];
    const id = typeof item === "string" ? item : item?._id;
    if (typeof id === "string" && id) batchIds.add(id);
  }
  if (batchIds.size === 0) return true;
  for (const reg of scene.regions) {
    const srcTok = reg?._source?.attachment?.token;
    const liveTok = reg?.attachment?.token;
    const liveTokId = typeof liveTok === "string" ? liveTok : liveTok?.id;
    if ((srcTok && batchIds.has(srcTok)) || (liveTokId && batchIds.has(liveTokId))) {
      return true;
    }
  }
  return false;
}

export function runScopedSceneReset(scene, wrapped) {
  const entry = scene ? _pendingScopedSceneResets.get(scene) : null;
  if (!entry) return wrapped();
  _pendingScopedSceneResets.delete(scene);
  if (
    !PERF_CONFIG.perfEnabled ||
    !PERF_CONFIG.perfCpuPerception ||
    !scene.dimensions ||
    (performance.now() - entry.ts) > 1000
  ) {
    return wrapped();
  }
  const coll = scene[entry.collection];
  if (!coll || typeof coll.get !== "function") return wrapped();
  const baseSceneProto = globalThis.foundry?.documents?.Scene?.prototype;
  const hasCustomBaseData = typeof scene.prepareBaseData === "function"
    && (!baseSceneProto || scene.prepareBaseData !== baseSceneProto.prepareBaseData);
  const hasCustomDerivedData = typeof scene.prepareDerivedData === "function"
    && (!baseSceneProto || scene.prepareDerivedData !== baseSceneProto.prepareDerivedData);
  if (hasCustomBaseData) scene.prepareBaseData();
  if (entry.collection === "tokens" && "_availableLevels" in scene) {
    scene._availableLevels = null;
  }
  if (entry.ids) {
    for (let i = 0; i < entry.ids.length; i++) {
      const doc = coll.get(entry.ids[i]);
      if (!doc) continue;
      // Match vanilla Scene#reset() -> this._initialize({ sceneReset: true }) so derived fields reset
      // cleanly back to `_source` while unlinked TokenDocument's ActorDelta skips redundant re-init.
      if (typeof doc._initialize === "function") {
        doc._initialize({ sceneReset: true });
      } else if (typeof doc.reset === "function") {
        doc.reset();
      } else if (typeof doc._safePrepareData === "function") {
        doc._safePrepareData();
      }
    }
  }
  if (hasCustomDerivedData) scene.prepareDerivedData();
  perfStats.sceneResetsScoped++;
}

export function patchSceneScopedReset() {
  const SceneCls = globalThis.CONFIG?.Scene?.documentClass ?? globalThis.foundry?.documents?.Scene;
  if (!SceneCls?.prototype?.reset || !SceneCls?.prototype?._dispatchDescendantDocumentEvents) return false;
  const basePath = globalThis.CONFIG?.Scene?.documentClass
    ? "CONFIG.Scene.documentClass.prototype"
    : "foundry.documents.Scene.prototype";

  const okDispatch = wrapPathMethod(
    `${basePath}._dispatchDescendantDocumentEvents`,
    function (wrapped, event, collection, args, parent) {
      if (PERF_CONFIG.perfEnabled && PERF_CONFIG.perfCpuPerception) {
        if (parent && parent !== this) {
          _pendingScopedSceneResets.delete(this);
        } else if (event === "preUpdate" && SCOPED_SCENE_RESET_COLLECTIONS.has(collection)) {
          const updates = Array.isArray(args?.[0]) ? args[0] : null;
          const attachedRegion = collection === "tokens" && hasTokenAttachedRegion(this, updates);
          if (!attachedRegion && updates?.length && updates.length <= 24) {
            const ids = [];
            for (let i = 0; i < updates.length; i++) {
              const id = updates[i]?._id;
              if (typeof id === "string" && id) ids.push(id);
            }
            if (ids.length === updates.length) {
              const entry = { collection, ids, ts: performance.now() };
              _pendingScopedSceneResets.set(this, entry);
              queueMicrotask(() => {
                if (_pendingScopedSceneResets.get(this) === entry) _pendingScopedSceneResets.delete(this);
              });
            }
          }
        } else if ((event === "preCreate" || event === "preDelete") && SCOPED_SCENE_CREATE_DELETE_COLLECTIONS.has(collection)) {
          const batch = Array.isArray(args?.[0]) ? args[0] : null;
          // If creating/deleting tokens referenced by a token-attached Region, let vanilla Scene#reset() re-bind RegionDocument.attachment.token
          const hasAttachedRegion = collection === "tokens" && hasTokenAttachedRegion(this, batch);
          if (!hasAttachedRegion && batch?.length && batch.length <= 24) {
            const entry = { collection, ids: null, ts: performance.now() };
            _pendingScopedSceneResets.set(this, entry);
            queueMicrotask(() => {
              if (_pendingScopedSceneResets.get(this) === entry) _pendingScopedSceneResets.delete(this);
            });
          }
        } else if (event === "onUpdate" || event === "onCreate" || event === "onDelete") {
          _pendingScopedSceneResets.delete(this);
        }
      }
      return wrapped(event, collection, args, parent);
    },
    { key: "cpu:sceneScopedResetDispatch", type: "WRAPPER", perfMode: "FAST" }
  );

  if (typeof SceneCls.prototype.updateSource === "function") {
    wrapPathMethod(
      `${basePath}.updateSource`,
      function (wrapped, changes, options) {
        _pendingScopedSceneResets.delete(this);
        return wrapped(changes, options);
      },
      { key: "cpu:sceneScopedResetUpdateSourceClear", type: "WRAPPER", perfMode: "FAST" }
    );
  }

  const okReset = wrapPathMethod(
    `${basePath}.reset`,
    function (wrapped) {
      return runScopedSceneReset(this, wrapped);
    },
    { key: "cpu:sceneScopedReset", type: "MIXED", perfMode: "FAST" }
  );

  return Boolean(okDispatch && okReset);
}

let _controlVisionDepth = 0;
let _controlVisionTarget = null;
let _controlVisionDirty = false;
let _controlVisionScheduled = false;

export function isUnchangedActiveVisionSource(token) {
  if (!token || token.destroyed) return false;
  const v = token.vision;
  if (!v || !v.active || v.attached === false || v.object !== token) return false;
  if (typeof token._isVisionSource === "function" && !token._isVisionSource()) return false;
  const doc = token.document;
  const docLevel = doc?.level;
  if (docLevel && v.level?.id && v.level.id !== docLevel) return false;
  if (docLevel && v.data?.level && v.data.level !== docLevel) return false;
  const origin = typeof doc?.getVisionOrigin === "function"
    ? doc.getVisionOrigin()
    : (typeof token.getCenterPoint === "function" ? token.getCenterPoint() : token.center);
  if (origin && (Math.abs(v.x - origin.x) > 0.5 || Math.abs(v.y - origin.y) > 0.5)) return false;
  const elev = Number(origin?.elevation ?? doc?.elevation ?? 0);
  if (Number.isFinite(v.elevation) && Math.abs(v.elevation - elev) > 1e-3) return false;
  if (Number.isFinite(v.data?.rotation) && Number.isFinite(doc?.rotation) && Math.abs(v.data.rotation - doc.rotation) > 1e-3) return false;
  if (v.data?.disabled) return false;
  if (v.data && "preview" in v.data && Boolean(v.data.preview) !== Boolean(token.isPreview)) return false;
  if (typeof token.sightRange === "number" && typeof v.data?.radius === "number") {
    if (token.sightRange !== v.data.radius && Math.abs(token.sightRange - v.data.radius) > 1e-3) return false;
  }
  if (typeof token.lightPerceptionRange === "number" && typeof v.data?.lightRadius === "number") {
    if (token.lightPerceptionRange !== v.data.lightRadius && Math.abs(token.lightPerceptionRange - v.data.lightRadius) > 1e-3) return false;
  }
  if (typeof token.externalRadius === "number" && typeof v.data?.externalRadius === "number") {
    if (Math.abs(token.externalRadius - v.data.externalRadius) > 1e-3) return false;
  }
  if (typeof token._getVisionBlindedStates === "function") {
    const curBlinded = token._getVisionBlindedStates();
    if (curBlinded && typeof curBlinded === "object") {
      const prevBlinded = v.blinded;
      for (const k of Object.keys(curBlinded)) {
        if (Boolean(curBlinded[k]) !== Boolean(prevBlinded?.[k])) return false;
      }
    }
  }
  const sight = doc?.sight;
  if (sight) {
    if (sight.visionMode && v.visionMode?.id && v.visionMode.id !== sight.visionMode) return false;
    if (sight.visionMode && v.data?.visionMode && v.data.visionMode !== sight.visionMode) return false;
    if (Number.isFinite(sight.angle) && Number.isFinite(v.data?.angle) && Math.abs(v.data.angle - sight.angle) > 1e-3) return false;
    if (Number.isFinite(sight.contrast) && Number.isFinite(v.data?.contrast) && Math.abs(v.data.contrast - sight.contrast) > 1e-3) return false;
    if (Number.isFinite(sight.saturation) && Number.isFinite(v.data?.saturation) && Math.abs(v.data.saturation - sight.saturation) > 1e-3) return false;
    if (Number.isFinite(sight.brightness) && Number.isFinite(v.data?.brightness) && Math.abs(v.data.brightness - sight.brightness) > 1e-3) return false;
    if (Number.isFinite(sight.attenuation) && Number.isFinite(v.data?.attenuation) && Math.abs(v.data.attenuation - sight.attenuation) > 1e-3) return false;
    if ("color" in sight && v.data && "color" in v.data) {
      const normColor = (c) => {
        if (c == null) return null;
        if (typeof c === "number") return c;
        if (typeof c === "object" && typeof c.valueOf === "function") {
          const v0 = c.valueOf();
          if (typeof v0 === "number" && Number.isFinite(v0)) return v0;
        }
        return String(c);
      };
      if (normColor(sight.color) !== normColor(v.data.color)) return false;
    }
    if (
      typeof token.sightRange !== "number" &&
      sight.range !== undefined &&
      typeof v.data?.radius === "number"
    ) {
      const expectedPx = typeof token.getLightRadius === "function"
        ? token.getLightRadius(sight.range)
        : Number(sight.range);
      if (Number.isFinite(expectedPx) && Math.abs(expectedPx - v.data.radius) > 1e-3) return false;
    }
  }
  if (v.data?.detectionModes !== undefined && doc?.detectionModes !== undefined) {
    const a = v.data.detectionModes;
    const b = doc.detectionModes;
    if (a !== b) {
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) {
        if (a[i]?.id !== b[i]?.id || a[i]?.range !== b[i]?.range || Boolean(a[i]?.enabled) !== Boolean(b[i]?.enabled)) {
          return false;
        }
      }
    }
  }
  return true;
}

export function flushCoalescedControlVision() {
  _controlVisionScheduled = false;
  if (!_controlVisionDirty) return;
  _controlVisionDirty = false;
  const c = globalThis.canvas;
  if (!c?.ready) return;
  const tokens = c.tokens?.placeables;
  if (!tokens?.length) return;
  let anyChanged = false;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok || tok.destroyed) continue;
    if (typeof tok._isVisionSource === "function") {
      const want = Boolean(tok._isVisionSource());
      if (!tok.vision && !want) continue;
      if (want && isUnchangedActiveVisionSource(tok)) continue;
    } else if (!tok.vision && !tok.hasSight) {
      continue;
    }
    try {
      tok.initializeVisionSource();
      anyChanged = true;
    } catch {}
  }
  if (anyChanged) {
    try { c.perception?.update?.({ refreshVision: true, refreshSounds: true }); } catch {}
  }
}

export function patchControlVisionCoalesce() {
  const TokenCls = globalThis.CONFIG?.Token?.objectClass ?? globalThis.foundry?.canvas?.placeables?.Token;
  if (
    !TokenCls?.prototype?._onControl ||
    !TokenCls?.prototype?._onRelease ||
    !TokenCls?.prototype?.initializeVisionSource
  ) {
    return false;
  }
  const basePath = globalThis.CONFIG?.Token?.objectClass
    ? "CONFIG.Token.objectClass.prototype"
    : "foundry.canvas.placeables.Token.prototype";

  const okControl = wrapPathMethod(`${basePath}._onControl`, function (wrapped, ...args) {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception) return wrapped(...args);
    const prevTarget = _controlVisionTarget;
    _controlVisionDepth++;
    _controlVisionTarget = this;
    try {
      return wrapped(...args);
    } finally {
      _controlVisionDepth--;
      _controlVisionTarget = prevTarget;
    }
  }, { key: "cpu:controlVisionOnControl", type: "WRAPPER", perfMode: "FAST" });

  const okRelease = wrapPathMethod(`${basePath}._onRelease`, function (wrapped, ...args) {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception) return wrapped(...args);
    const prevTarget = _controlVisionTarget;
    _controlVisionDepth++;
    _controlVisionTarget = this;
    try {
      return wrapped(...args);
    } finally {
      _controlVisionDepth--;
      _controlVisionTarget = prevTarget;
    }
  }, { key: "cpu:controlVisionOnRelease", type: "WRAPPER", perfMode: "FAST" });

  const okInit = wrapPathMethod(`${basePath}.initializeVisionSource`, function (wrapped, opts) {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception || _controlVisionDepth <= 0 || opts?.deleted) {
      return wrapped(opts);
    }
    if (typeof this._isVisionSource === "function" && !this._isVisionSource()) {
      // No existing vision source and shouldn't be one -> true O(1) no-op without scheduling a microtask sweep
      if (!this.vision) {
        perfStats.controlVisionCoalesced++;
        return;
      }
      // Deactivating a stale vision source is O(1) (no polygon sweep); run synchronously so
      // `controlToken` hooks and immediate callers never observe stale active visionSources.
      return wrapped(opts);
    }
    if (this === _controlVisionTarget) {
      if (isUnchangedActiveVisionSource(this)) {
        perfStats.controlVisionCoalesced++;
        return;
      }
      return wrapped(opts);
    }
    _controlVisionDirty = true;
    perfStats.controlVisionCoalesced++;
    if (!_controlVisionScheduled) {
      _controlVisionScheduled = true;
      queueMicrotask(flushCoalescedControlVision);
    }
  }, { key: "cpu:controlVisionInit", type: "MIXED", perfMode: "FAST" });

  return Boolean(okControl && okRelease && okInit);
}

let _actorPrepareDepth = 0;

function hasOpenDocApps(doc) {
  const apps = doc?.apps;
  if (!apps || typeof apps !== "object") return false;
  for (const k in apps) {
    if (Object.prototype.hasOwnProperty.call(apps, k)) return true;
  }
  return false;
}

function isInactiveDeferrableTokenDoc(td, { checkApps = false } = {}) {
  const scene = td?.parent;
  const activeScene = globalThis.canvas?.ready ? globalThis.canvas?.scene : null;
  const inInactiveScene = Boolean(
    scene &&
    scene.documentName === "Scene" &&
    activeScene &&
    scene !== activeScene &&
    td.id &&
    scene.tokens?.get?.(td.id) === td
  );
  if (!inInactiveScene) return false;
  // Never defer tokens actively participating in any combat so CombatTracker stays fresh
  const combats = globalThis.game?.combats;
  if (combats) {
    for (const cb of combats) {
      for (const cbt of cb?.combatants ?? []) {
        if (cbt?.tokenId === td.id && (!cbt.sceneId || cbt.sceneId === scene.id)) {
          return false;
        }
      }
    }
  }
  if (checkApps) {
    if (hasOpenDocApps(td)) return false;
    if (!td.isLazyDelta && hasOpenDocApps(td.delta?.syntheticActor)) return false;
  }
  return true;
}

function flushSingleDeferredBaseActorSync(td) {
  if (!td || !td._blDeferredBaseActorUpdate) return;
  td._blDeferredBaseActorUpdate = false;
  if (!td.isLinked && !td.isLazyDelta && td.delta) {
    try { td.delta.updateSyntheticActor?.(); } catch {}
    const cols = td.delta.collections;
    if (cols && typeof cols === "object") {
      for (const col of Object.values(cols)) {
        try { col?.initialize?.({ full: true }); } catch {}
      }
    }
  }
}

export function flushDeferredSceneTokenResets(scene) {
  const tokens = scene?.tokens;
  if (!tokens) return 0;
  let flushed = 0;
  for (const td of tokens) {
    if (!td || (!td._blDeferredActorReset && !td._blDeferredBaseActorUpdate)) continue;
    td._blDeferredActorReset = false;
    try {
      flushSingleDeferredBaseActorSync(td);
      td.reset();
      flushed++;
    } catch {}
  }
  return flushed;
}

export function flushAllDeferredSceneTokenResets() {
  const scenes = globalThis.game?.scenes;
  if (!scenes) return 0;
  let total = 0;
  for (const sc of scenes) {
    total += flushDeferredSceneTokenResets(sc);
  }
  return total;
}

export function patchInactiveTokenResetGuard() {
  const ActorCls = globalThis.CONFIG?.Actor?.documentClass ?? globalThis.foundry?.documents?.Actor;
  const TokenDocCls = globalThis.CONFIG?.Token?.documentClass ?? globalThis.foundry?.documents?.TokenDocument;
  if (!ActorCls?.prototype?.prepareData || !TokenDocCls?.prototype?.reset) return false;

  const actorPath = globalThis.CONFIG?.Actor?.documentClass
    ? "CONFIG.Actor.documentClass.prototype"
    : "foundry.documents.Actor.prototype";
  const tokenDocPath = globalThis.CONFIG?.Token?.documentClass
    ? "CONFIG.Token.documentClass.prototype"
    : "foundry.documents.TokenDocument.prototype";
  const baseTokenDocCls = globalThis.foundry?.documents?.TokenDocument ?? TokenDocCls;

  const okActor = wrapPathMethod(`${actorPath}.prepareData`, function (wrapped, ...args) {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception) return wrapped(...args);
    _actorPrepareDepth++;
    try {
      return wrapped(...args);
    } finally {
      _actorPrepareDepth--;
    }
  }, { key: "cpu:inactiveTokenResetActorPrep", type: "WRAPPER", perfMode: "FAST" });

  const okTokenReset = wrapPathMethod(`${tokenDocPath}.reset`, function (wrapped, ...args) {
    if (PERF_CONFIG.perfEnabled && PERF_CONFIG.perfCpuPerception && _actorPrepareDepth > 0) {
      if (isInactiveDeferrableTokenDoc(this, { checkApps: true })) {
        this._blDeferredActorReset = true;
        perfStats.inactiveTokenResetsSkipped++;
        return;
      }
    }
    if (this?._blDeferredActorReset) this._blDeferredActorReset = false;
    if (this?._blDeferredBaseActorUpdate) flushSingleDeferredBaseActorSync(this);
    return wrapped(...args);
  }, { key: "cpu:inactiveTokenResetGuard", type: "MIXED", perfMode: "FAST" });

  if (typeof TokenDocCls.prototype._onUpdateBaseActor === "function") {
    wrapPathMethod(`${tokenDocPath}._onUpdateBaseActor`, function (wrapped, update, options) {
      if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception) {
        return wrapped(update, options);
      }
      // Do not materialize an uninitialized lazy ActorDelta just to sync a base-actor change;
      // when materialized later, apply() will read the updated baseActor source directly.
      if (!this.isLinked && this.isLazyDelta) {
        if (isInactiveDeferrableTokenDoc(this, { checkApps: true })) {
          this._blDeferredActorReset = true;
          perfStats.inactiveTokenResetsSkipped++;
          return;
        }
        return this._onRelatedUpdate?.(update, options);
      }
      if (isInactiveDeferrableTokenDoc(this, { checkApps: true })) {
        this._blDeferredBaseActorUpdate = true;
        this._blDeferredActorReset = true;
        perfStats.inactiveTokenResetsSkipped++;
        return;
      }
      return wrapped(update, options);
    }, { key: "cpu:inactiveTokenBaseActorUpdateGuard", type: "MIXED", perfMode: "FAST" });

    // Ensure direct reads of `inactiveScene.tokens.get(id).actor` (e.g. macros, fromUuid, sheet open)
    // immediately flush any deferred base-actor sync so callers never observe stale synthetic actor data.
    // Also short-circuit ephemeral pre-create unlinked tokens with an empty delta to `this.baseActor`
    // so preCreateToken hooks do not pay 45ms per token to materialize a throwaway ActorDelta.
    const actorGetterPath = Object.getOwnPropertyDescriptor(TokenDocCls.prototype, "actor")?.get
      ? `${tokenDocPath}.actor`
      : (Object.getOwnPropertyDescriptor(globalThis.foundry?.documents?.TokenDocument?.prototype ?? {}, "actor")?.get
        ? "foundry.documents.TokenDocument.prototype.actor"
        : null);
    if (actorGetterPath) {
      wrapPathMethod(actorGetterPath, function (wrapped) {
        const preventDelta = Boolean(TokenDocCls._preventActorDeltaAccess || baseTokenDocCls._preventActorDeltaAccess);
        if (PERF_CONFIG.perfEnabled && PERF_CONFIG.perfCpuPerception && !this.isLinked) {
          if (_skipLazyDeltaPrepDoc === this) {
            _skipLazyDeltaPrepDoc = null;
            return null;
          }
          if (preventDelta) {
            const ownDelta = Object.getOwnPropertyDescriptor(this, "delta");
            if (ownDelta && ("value" in ownDelta) && isLazySyntheticActorDelta(ownDelta.value)) {
              return null;
            }
          } else if (_inEphemeralPrepDoc === this && isEphemeralPreCreateTokenDoc(this, { allowNameImg: true })) {
            const base = this.baseActor;
            if (base) {
              perfStats.actorDeltaPreparesSkipped++;
              return base;
            }
          }
        }
        if (!preventDelta && (this?._blDeferredBaseActorUpdate || this?._blDeferredActorReset)) {
          const hadReset = Boolean(this._blDeferredActorReset);
          const hadBase = Boolean(this._blDeferredBaseActorUpdate);
          this._blDeferredActorReset = false;
          if (hadBase) flushSingleDeferredBaseActorSync(this);
          if (hadReset || hadBase) {
            try { this.reset?.(); } catch {}
          }
        }
        return wrapped();
      }, { key: "cpu:inactiveTokenActorGetterFlush", type: "MIXED", perfMode: "FAST" });
    }
  }

  if (typeof TokenDocCls.prototype.prepareEmbeddedDocuments === "function") {
    wrapPathMethod(`${tokenDocPath}.prepareEmbeddedDocuments`, function (wrapped, ...args) {
      const res = wrapped(...args);
      // Preserve vanilla `TokenDocument#prepareEmbeddedDocuments` order: run `applyActiveEffects("initial")`
      // (e.g. dnd5e `tokenSizeSync`) BEFORE `prepareDerivedData()` and `applyActiveEffects("final")`
      // on ephemeral pre-create tokens using `baseActor`, without materializing `ActorDelta`.
      if (
        _inEphemeralPrepDoc === this &&
        this.isLazyDelta &&
        PERF_CONFIG.perfEnabled &&
        PERF_CONFIG.perfCpuPerception &&
        typeof this.applyActiveEffects === "function" &&
        this.baseActor?.tokenActiveEffectChanges?.initial?.length
      ) {
        _skipLazyDeltaPrepDoc = null;
        this.applyActiveEffects("initial");
      }
      return res;
    }, { key: "cpu:ephemeralTokenPrepInitialEffects", type: "WRAPPER", perfMode: "FAST" });
  }

  if (typeof TokenDocCls.prototype.prepareData === "function") {
    wrapPathMethod(`${tokenDocPath}.prepareData`, function (wrapped, ...args) {
      if (PERF_CONFIG.perfEnabled && PERF_CONFIG.perfCpuPerception && isEphemeralPreCreateTokenDoc(this, { allowNameImg: true })) {
        const prevSkip = _skipLazyDeltaPrepDoc;
        const prevPrep = _inEphemeralPrepDoc;
        const wasLazyDelta = Boolean(this.isLazyDelta);
        if (wasLazyDelta) _skipLazyDeltaPrepDoc = this;
        _inEphemeralPrepDoc = this;
        try {
          const res = wrapped(...args);
          if (!this._source?.name && this._source?.delta?.name) {
            this.name = this._source.delta.name;
          }
          // Fallback only if TokenDocCls lacked prepareEmbeddedDocuments (e.g. lightweight test stub)
          if (
            wasLazyDelta &&
            typeof TokenDocCls.prototype.prepareEmbeddedDocuments !== "function" &&
            typeof this.applyActiveEffects === "function" &&
            this.baseActor?.tokenActiveEffectChanges?.initial?.length
          ) {
            _skipLazyDeltaPrepDoc = null;
            this.applyActiveEffects("initial");
          }
          return res;
        } finally {
          _skipLazyDeltaPrepDoc = prevSkip;
          _inEphemeralPrepDoc = prevPrep;
        }
      }
      return wrapped(...args);
    }, { key: "cpu:ephemeralTokenPrepLazyGuard", type: "WRAPPER", perfMode: "FAST" });
  }

  return Boolean(okActor && okTokenReset);
}

export function isEmptyDeltaSource(delta, { allowNameImg = false } = {}) {
  if (delta == null) return true;
  if (typeof delta !== "object" || Array.isArray(delta)) return false;
  for (const k of Object.keys(delta)) {
    if (k === "_id" || k === "_stats") continue;
    if (allowNameImg && (k === "name" || k === "img")) continue;
    const v = delta[k];
    if (v == null || v === "") continue;
    if (Array.isArray(v) && v.length === 0) continue;
    if (typeof v === "object" && !Array.isArray(v) && isEmptyDeltaSource(v)) continue;
    return false;
  }
  return true;
}

function isLazySyntheticActorDelta(delta) {
  return Boolean(delta && typeof Object.getOwnPropertyDescriptor(delta, "syntheticActor")?.get === "function");
}

export function isEphemeralPreCreateTokenDoc(doc, { allowNameImg = false } = {}) {
  if (!doc || doc.id || doc.isLinked) return false;
  if (doc.parent?.documentName !== "Scene") return false;
  if (doc._object?.isPreview) return false;
  if (!doc.isLazyDelta) {
    // Allow tokens whose ActorDelta was touched (e.g. `token.delta?.img`) without materializing syntheticActor
    const ownDelta = Object.getOwnPropertyDescriptor(doc, "delta");
    if (!ownDelta || !("value" in ownDelta) || !isLazySyntheticActorDelta(ownDelta.value)) return false;
  }
  return isEmptyDeltaSource(doc._source?.delta, { allowNameImg });
}

let _inUpdateSyntheticActorDepth = 0;
let _suppressTempActorPrepareDepth = 0;
let _activeSyntheticTarget = null;
let _inLazyDeltaInit = null;
let _skipLazyDeltaPrepDoc = null;
let _inEphemeralPrepDoc = null;
let _inTokenDragCloneDepth = 0;
let _activeDragCloneSource = null;
/** @type {WeakMap<object, { skipped: boolean }>} */
const _deferredDeltaPrepareState = new WeakMap();
/** @type {WeakMap<object, object>} */
const _skipDeltaCommitSync = new WeakMap();

/**
 * Eliminates the 150-550ms synchronous freeze when starting a mouse drag (`Token#_initializeDragLeft`)
 * on unlinked tokens with large ActorDeltas (e.g. 60-130 items):
 * Foundry's `BaseToken#clone()` eagerly evaluates `clone.delta` -> `ActorDelta#apply()`, cloning and
 * preparing the entire synthetic Actor just to display a transient read-only drag preview sprite.
 * We reuse the already-prepared `syntheticActor` on the drag-preview clone with Copy-on-Write protection
 * (any mutation to `clone.delta` materializes an isolated synthetic Actor before modifying).
 */
export function patchDragCloneSyntheticActorReuse() {
  const TokenDocCls = globalThis.CONFIG?.Token?.documentClass ?? globalThis.foundry?.documents?.TokenDocument;
  const ActorDeltaCls = globalThis.CONFIG?.ActorDelta?.documentClass ?? globalThis.foundry?.documents?.ActorDelta;
  if (
    !TokenDocCls?.prototype?.clone ||
    !ActorDeltaCls?.prototype?._createSyntheticActor
  ) {
    return false;
  }

  const tokenDocPath = globalThis.CONFIG?.Token?.documentClass
    ? "CONFIG.Token.documentClass.prototype"
    : "foundry.documents.TokenDocument.prototype";
  const deltaPath = globalThis.CONFIG?.ActorDelta?.documentClass
    ? "CONFIG.ActorDelta.documentClass.prototype"
    : "foundry.documents.ActorDelta.prototype";

  const okInitDrag = wrapFoundryMethod("Token", "_initializeDragLeft", function (wrapped, event) {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception) return wrapped(event);
    _inTokenDragCloneDepth++;
    try {
      return wrapped(event);
    } finally {
      _inTokenDragCloneDepth--;
    }
  }, { key: "cpu:dragCloneTrackInit", type: "WRAPPER", perfMode: "FAST" });

  const okClone = wrapPathMethod(`${tokenDocPath}.clone`, function (wrapped, data, context) {
    if (
      PERF_CONFIG.perfEnabled &&
      PERF_CONFIG.perfCpuPerception &&
      _inTokenDragCloneDepth > 0 &&
      !this?.actorLink &&
      !context?.save &&
      (!data || (typeof data === "object" && Object.keys(data).length === 0))
    ) {
      let srcActor = null;
      if (!this.isLazyDelta) {
        const ownDelta = Object.getOwnPropertyDescriptor(this, "delta");
        srcActor = ownDelta && ("value" in ownDelta) ? (ownDelta.value?.syntheticActor ?? null) : null;
      } else if (this.baseActor && isEmptyDeltaSource(this._source?.delta, { allowNameImg: false })) {
        srcActor = this.baseActor;
      }
      if (srcActor) {
        const prev = _activeDragCloneSource;
        _activeDragCloneSource = { srcDoc: this, srcActor };
        try {
          return wrapped(data, context);
        } finally {
          _activeDragCloneSource = prev;
        }
      }
    }
    return wrapped(data, context);
  }, { key: "cpu:dragCloneDocTrack", type: "WRAPPER", perfMode: "FAST" });

  const createDragPreviewActorProxy = (srcActor, deltaDoc, previewTokenDoc) => new Proxy(srcActor, {
    get(target, prop) {
      if (prop === "token") return previewTokenDoc;
      if (prop === "parent") return deltaDoc;
      if (prop === "isToken") return true;
      if (prop === "constructor") return Reflect.get(target, prop, target);
      const val = Reflect.get(target, prop, target);
      return typeof val === "function" ? val.bind(target) : val;
    }
  });

  const okCreateSyn = wrapPathMethod(`${deltaPath}._createSyntheticActor`, function (wrapped, ...args) {
    const src = _activeDragCloneSource;
    if (
      src &&
      PERF_CONFIG.perfEnabled &&
      PERF_CONFIG.perfCpuPerception &&
      !this?._blSharedDragActorMaterializing &&
      this?.parent &&
      this.parent !== src.srcDoc &&
      this.parent.id === src.srcDoc.id &&
      !this.parent.actorLink &&
      src.srcActor
    ) {
      const proxyActor = createDragPreviewActorProxy(src.srcActor, this, this.parent);
      Object.defineProperty(this, "syntheticActor", { value: proxyActor, configurable: true });
      this._blSharedDragActor = true;
      perfStats.dragCloneDeltaReused++;
      return;
    }
    return wrapped(...args);
  }, { key: "cpu:dragCloneReuseSynActor", type: "MIXED", perfMode: "FAST" });

  const ensureOwnSynActor = (delta) => {
    if (!delta?._blSharedDragActor) return;
    delta._blSharedDragActor = false;
    delta._blSharedDragActorMaterializing = true;
    try {
      delta._createSyntheticActor({ reinitializeCollections: true });
    } finally {
      delta._blSharedDragActorMaterializing = false;
    }
  };

  if (typeof ActorDeltaCls.prototype.updateSource === "function") {
    wrapPathMethod(`${deltaPath}.updateSource`, function (wrapped, ...args) {
      if (this?._blSharedDragActor) ensureOwnSynActor(this);
      return wrapped(...args);
    }, { key: "cpu:dragCloneCowUpdateSource", type: "WRAPPER", priority: 50, perfMode: "FAST" });
  }
  if (typeof ActorDeltaCls.prototype.updateSyntheticActor === "function") {
    wrapPathMethod(`${deltaPath}.updateSyntheticActor`, function (wrapped, ...args) {
      if (this?._blSharedDragActor) ensureOwnSynActor(this);
      return wrapped(...args);
    }, { key: "cpu:dragCloneCowUpdateSyn", type: "WRAPPER", priority: 50, perfMode: "FAST" });
  }

  return Boolean(okInitDrag && okClone && okCreateSyn);
}

export function patchActorDeltaSinglePrepare() {
  const ActorDeltaCls = globalThis.CONFIG?.ActorDelta?.documentClass ?? globalThis.foundry?.documents?.ActorDelta;
  const ActorCls = globalThis.CONFIG?.Actor?.documentClass ?? globalThis.foundry?.documents?.Actor;
  if (
    !ActorDeltaCls?.prototype?.updateSource ||
    !ActorDeltaCls?.prototype?.updateSyntheticActor ||
    !ActorDeltaCls?.prototype?.apply ||
    !ActorCls?.prototype?.prepareData
  ) {
    return false;
  }

  const deltaPath = globalThis.CONFIG?.ActorDelta?.documentClass
    ? "CONFIG.ActorDelta.documentClass.prototype"
    : "foundry.documents.ActorDelta.prototype";
  const actorPath = globalThis.CONFIG?.Actor?.documentClass
    ? "CONFIG.Actor.documentClass.prototype"
    : "foundry.documents.Actor.prototype";

  const okUpdateSource = wrapPathMethod(`${deltaPath}.updateSource`, function (wrapped, changes, options) {
    const syn = isLazySyntheticActorDelta(this) ? null : this?.syntheticActor;
    if (
      !PERF_CONFIG.perfEnabled ||
      !PERF_CONFIG.perfCpuPerception ||
      options?.dryRun ||
      !syn ||
      !this?.parent?.baseActor ||
      _deferredDeltaPrepareState.has(syn)
    ) {
      return wrapped(changes, options);
    }
    const canSkipCommitSync = Boolean(
      !this.parent?.isLinked &&
      options?.recursive !== false &&
      options?.diff !== false &&
      isSafeResourceOnlyActorChanges(syn, changes) &&
      !hasResourceSensitiveEffects(syn)
    );
    const state = { skipped: false };
    _deferredDeltaPrepareState.set(syn, state);
    if (canSkipCommitSync) _skipDeltaCommitSync.set(this, syn);
    try {
      return wrapped(changes, options);
    } finally {
      if (canSkipCommitSync) _skipDeltaCommitSync.delete(this);
      _deferredDeltaPrepareState.delete(syn);
      if (state.skipped && this.syntheticActor === syn && !syn.destroyed) {
        if (typeof syn._safePrepareData === "function") syn._safePrepareData();
        else syn.prepareData?.();
      }
    }
  }, { key: "cpu:actorDeltaUpdateSourceCoalesce", type: "WRAPPER", perfMode: "FAST" });

  const okUpdateSynthetic = wrapPathMethod(`${deltaPath}.updateSyntheticActor`, function (wrapped, ...args) {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception) return wrapped(...args);
    // ActorDelta#updateSource already applied safe resource changes directly to `this.syntheticActor`;
    // skip the redundant full `apply() + updateSource(fullObj)` triggered by ActorDeltaField._updateCommit.
    if (!this?.parent?.isLinked && !isLazySyntheticActorDelta(this) && _skipDeltaCommitSync.get(this) === this?.syntheticActor) {
      _skipDeltaCommitSync.delete(this);
      perfStats.actorDeltaPreparesSkipped++;
      return;
    }
    _inUpdateSyntheticActorDepth++;
    try {
      return wrapped(...args);
    } finally {
      _inUpdateSyntheticActorDepth--;
    }
  }, { key: "cpu:actorDeltaUpdateSynthetic", type: "MIXED", perfMode: "FAST" });

  if (typeof ActorDeltaCls.prototype._createSyntheticActor === "function") {
    wrapPathMethod(`${deltaPath}._createSyntheticActor`, function (wrapped, options) {
      const td = this?.parent;
      if (
        PERF_CONFIG.perfEnabled &&
        PERF_CONFIG.perfCpuPerception &&
        td &&
        !td.id &&
        !td.isLinked &&
        td.parent?.documentName === "Scene" &&
        !td._object?.isPreview &&
        isEmptyDeltaSource(this._source)
      ) {
        let materialized = false;
        Object.defineProperty(this, "syntheticActor", {
          configurable: true,
          get: () => {
            if (_inLazyDeltaInit === this) {
              return {
                id: td.actorId,
                type: td.baseActor?.type ?? this._source?.type,
                getEmbeddedCollection() { return null; }
              };
            }
            if (materialized) return undefined;
            materialized = true;
            try {
              wrapped({ ...(options ?? {}), reinitializeCollections: true });
            } catch (err) {
              materialized = false;
              throw err;
            }
            return this.syntheticActor;
          }
        });
        perfStats.actorDeltaPreparesSkipped++;
        return;
      }
      return wrapped(options);
    }, { key: "cpu:actorDeltaLazyPreCreateSynthetic", type: "MIXED", perfMode: "FAST" });
  }

  if (typeof ActorDeltaCls.prototype._initialize === "function") {
    wrapPathMethod(`${deltaPath}._initialize`, function (wrapped, ...args) {
      if (
        PERF_CONFIG.perfEnabled &&
        PERF_CONFIG.perfCpuPerception &&
        isLazySyntheticActorDelta(this) &&
        isEmptyDeltaSource(this._source)
      ) {
        const prev = _inLazyDeltaInit;
        _inLazyDeltaInit = this;
        try {
          return wrapped(...args);
        } finally {
          _inLazyDeltaInit = prev;
        }
      }
      return wrapped(...args);
    }, { key: "cpu:actorDeltaLazyInitGuard", type: "WRAPPER", perfMode: "FAST" });
  }

  const EmbDeltaCls = globalThis.foundry?.abstract?.EmbeddedCollectionDelta;
  if (typeof EmbDeltaCls?.prototype?.initialize === "function") {
    wrapPathMethod("foundry.abstract.EmbeddedCollectionDelta.prototype.initialize", function (wrapped, options) {
      if (
        PERF_CONFIG.perfEnabled &&
        PERF_CONFIG.perfCpuPerception &&
        this?._source?.length === 0 &&
        this.size === 0 &&
        isLazySyntheticActorDelta(this.model) &&
        isEmptyDeltaSource(this.model._source)
      ) {
        this._initialized = true;
        return;
      }
      return wrapped(options);
    }, { key: "cpu:actorDeltaLazyCollectionInit", type: "MIXED", perfMode: "FAST" });
  }

  const okApply = wrapPathMethod(`${deltaPath}.apply`, function (wrapped, ...args) {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception || _inUpdateSyntheticActorDepth <= 0) {
      return wrapped(...args);
    }
    const prevTarget = _activeSyntheticTarget;
    _activeSyntheticTarget = this?.syntheticActor ?? null;
    _suppressTempActorPrepareDepth++;
    try {
      return wrapped(...args);
    } finally {
      _suppressTempActorPrepareDepth--;
      _activeSyntheticTarget = prevTarget;
    }
  }, { key: "cpu:actorDeltaApplySkipTempPrep", type: "WRAPPER", perfMode: "FAST" });

  const okActorPrep = wrapPathMethod(`${actorPath}.prepareData`, function (wrapped, ...args) {
    if (PERF_CONFIG.perfEnabled && PERF_CONFIG.perfCpuPerception) {
      if (_suppressTempActorPrepareDepth > 0 && this !== _activeSyntheticTarget) {
        perfStats.actorDeltaPreparesSkipped++;
        return;
      }
      const deferred = _deferredDeltaPrepareState.get(this);
      if (deferred) {
        deferred.skipped = true;
        perfStats.actorDeltaPreparesSkipped++;
        return;
      }
    }
    return wrapped(...args);
  }, { key: "cpu:actorDeltaSinglePrepare", type: "MIXED", perfMode: "FAST" });

  return Boolean(okUpdateSource && okUpdateSynthetic && okApply && okActorPrep);
}

const FAST_RESOURCE_CURRENCY_KEYS = new Set(["pp", "gp", "ep", "sp", "cp"]);
const FAST_RESOURCE_SKIP_SAFE_TYPES = new Set([
  "weapon", "equipment", "consumable", "tool", "loot", "container", "backpack", "spell", "feat", "race", "background"
]);
const FAST_RESOURCE_SAFE_STATUSES = new Set([
  "blinded", "bloodied", "charmed", "concentrating", "deafened", "dead", "dodging",
  "frightened", "grappled", "hiding", "incapacitated", "invisible",
  "marked", "paralyzed", "petrified", "poisoned", "prone", "restrained",
  "silenced", "sleeping", "stable", "stunned", "surprised", "unconscious",
  "bleeding", "burning", "cursed", "burrowing", "ethereal", "flying", "hovering"
]);
const SAFE_NO_ITEM_EFFECT_CHANGE_TYPES = new Set(["add", "multiply", "override", "upgrade", "downgrade"]);
const SAFE_ADVANTAGE_CHANGE_KEYS = new Set(["attack", "check", "save", "skill", "tool", "concentration", "initiative"]);
const SAFE_DAE_BOILERPLATE_KEYS = new Set(["stackable", "showIcon", "autoCreated"]);
const SAFE_MIDI_BOILERPLATE_KEYS = new Set(["conditionRules"]);
const SAFE_ROLL_MODE_KEY_RE = /^system\.rolls\.(?:attack|ability\.check|ability\.save|skill|concentration|death)\.mode$/;
const SAFE_ABILITY_SAVE_ROLL_KEY_RE = /^system\.abilities\.(?:str|dex|con|int|wis|cha)\.save\.roll\.(?:fail|mode)$/;
const SAFE_MIDI_ROLL_CHANGE_KEY_RE = /^flags\.midi-qol\.(?:grants|advantage|disadvantage)\./;
/** @type {WeakMap<object, { ts: number, itemsCount: number, identifiedItems: any, sourcedItems: any, dirtyItemIds?: Set<string> | null, itemsInitSkipped?: boolean }>} */
const _pendingFastResourceActorReset = new WeakMap();
/** @type {Map<object, { identifiedItems: any, sourcedItems: any, dirtyItemIds?: Set<string> | null, itemsInitSkipped?: boolean }>} */
const _activeFastResourceActors = new Map();

function isForcedReplacementOperator(val) {
  const FR = globalThis.foundry?.data?.operators?.ForcedReplacement;
  return Boolean(FR && val instanceof FR);
}

function isSafeStatTrackerValue(val, depth = 0) {
  if (depth > 8) return false;
  if (val == null) return true;
  const t = typeof val;
  if (t === "boolean" || t === "string") return true;
  if (t === "number") return Number.isFinite(val);
  if (t !== "object") return false;
  if (isForcedReplacementOperator(val)) {
    const DFO = globalThis.foundry?.data?.operators?.DataFieldOperator;
    const inner = typeof DFO?.get === "function" ? DFO.get(val) : undefined;
    return inner !== undefined && isSafeStatTrackerValue(inner, depth + 1);
  }
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) {
      if (!isSafeStatTrackerValue(val[i], depth + 1)) return false;
    }
    return true;
  }
  const proto = Object.getPrototypeOf(val);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const k of Object.keys(val)) {
    if (k.includes("-=") || k.includes("==")) return false;
    if (!isSafeStatTrackerValue(val[k], depth + 1)) return false;
  }
  return true;
}

function isPlainObj(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const DataFieldOp = globalThis.foundry?.data?.operators?.DataFieldOperator;
  if (DataFieldOp && v instanceof DataFieldOp) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function getChangePathValue(obj, flatPath) {
  if (Object.prototype.hasOwnProperty.call(obj, flatPath)) return obj[flatPath];
  const parts = flatPath.split(".");
  let cur = obj;
  for (let i = 0; i < parts.length; i++) {
    if (!cur || typeof cur !== "object" || !Object.prototype.hasOwnProperty.call(cur, parts[i])) {
      return undefined;
    }
    cur = cur[parts[i]];
  }
  return cur;
}

function collectFlattenedChangeKeys(obj, prefix = "", out = []) {
  for (const k of Object.keys(obj)) {
    const full = prefix ? `${prefix}.${k}` : k;
    const val = obj[k];
    if (isPlainObj(val)) {
      const subKeys = Object.keys(val);
      if (subKeys.length === 0) out.push(full);
      else collectFlattenedChangeKeys(val, full, out);
    } else {
      out.push(full);
    }
  }
  return out;
}

export function isSafeResourceOnlyActorChanges(actor, changes) {
  if (!actor || !isPlainObj(changes)) return false;
  const flatKeys = collectFlattenedChangeKeys(changes);
  if (flatKeys.length === 0 || flatKeys.length > 32) return false;

  let touchesHpValue = false;
  let nextHpVal;
  let resourceKeyCount = 0;
  for (let i = 0; i < flatKeys.length; i++) {
    const k = flatKeys[i];
    if (k === "_id" || k === "_stats" || k.startsWith("_stats.")) continue;
    const val = getChangePathValue(changes, k);
    // ActorDelta#updateSource injects unchanged `name` and `type` into actorChanges
    if (k === "name") {
      if (typeof val === "string" && val === actor.name) continue;
      return false;
    }
    if (k === "type") {
      if (typeof val === "string" && val === actor.type) continue;
      return false;
    }
    if (k === "system.attributes.hp.value") {
      if (typeof val !== "number" || !Number.isFinite(val)) return false;
      touchesHpValue = true;
      nextHpVal = val;
      resourceKeyCount++;
      continue;
    }
    if (k === "system.attributes.hp.temp" || k === "system.details.xp.value") {
      if (typeof val !== "number" || !Number.isFinite(val)) return false;
      resourceKeyCount++;
      continue;
    }
    if (k === "system.attributes.inspiration") {
      if (typeof val !== "boolean") return false;
      resourceKeyCount++;
      continue;
    }
    if (/^system\.spells\.(spell[0-9]|pact)\.value$/.test(k)) {
      if (typeof val !== "number" || !Number.isFinite(val)) return false;
      resourceKeyCount++;
      continue;
    }
    if (k.startsWith("system.currency.") && FAST_RESOURCE_CURRENCY_KEYS.has(k.slice("system.currency.".length))) {
      if (typeof val !== "number" || !Number.isFinite(val)) return false;
      resourceKeyCount++;
      continue;
    }
    if (k === "system.favorites") {
      if (!Array.isArray(val)) return false;
      resourceKeyCount++;
      continue;
    }
    if (k === "flags.showstopper.statTracker" || k.startsWith("flags.showstopper.statTracker.")) {
      if (k.includes("-=") || k.includes("==")) return false;
      if (!isSafeStatTrackerValue(val)) return false;
      resourceKeyCount++;
      continue;
    }
    return false;
  }

  if (resourceKeyCount === 0) return false;

  if (touchesHpValue) {
    const hp = actor.system?.attributes?.hp;
    const prevHp = Number(hp?.value);
    if (!Number.isFinite(prevHp) || !Number.isFinite(nextHpVal)) return false;
    // Never shortcut when crossing 0 HP (dead/unconscious/concentration edge cases).
    // 50% HP (bloodied) is safe here because hasResourceSensitiveEffects() and
    // hasResourceSensitiveItemFormulas() already guard bloodied-dependent effects/items.
    if (prevHp <= 0 || nextHpVal <= 0) return false;
  }
  return true;
}

function hasNonEmptyFlagObject(obj) {
  if (!obj || typeof obj !== "object") return false;
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (v == null || v === false || v === "" || v === "none") continue;
    if (Array.isArray(v) && v.length === 0) continue;
    if (typeof v === "object" && !Array.isArray(v) && !hasNonEmptyFlagObject(v)) continue;
    return true;
  }
  return false;
}

function hasNonEmptyConditionValue(cond) {
  if (!cond) return false;
  if (typeof cond === "string") {
    const s = cond.trim();
    return s.length > 0 && s !== "{}" && s !== "[]";
  }
  // dnd5e v6 Filter stores its condition tree in private `#definition` (Object.keys is always [])
  if (typeof cond.some === "function" && !Array.isArray(cond)) {
    try {
      return Boolean(cond.some((f) => Boolean(f && typeof f === "object" && (f.k || f.o || Object.keys(f).length > 0))));
    } catch {
      return true;
    }
  }
  if (Array.isArray(cond)) return cond.length > 0;
  if (typeof cond.size === "number") return cond.size > 0;
  if (typeof cond === "object") {
    for (const k of Object.keys(cond)) {
      if (hasNonEmptyConditionValue(cond[k])) return true;
    }
  }
  return false;
}

function hasEffectConditions(eff) {
  if (!eff || typeof eff !== "object") return false;
  if (
    hasNonEmptyConditionValue(eff.system?.conditions) ||
    hasNonEmptyConditionValue(eff.system?.condition) ||
    hasNonEmptyConditionValue(eff.conditions) ||
    hasNonEmptyConditionValue(eff.condition)
  ) {
    return true;
  }
  const direct = eff.changes;
  if (Array.isArray(direct)) {
    for (let i = 0; i < direct.length; i++) {
      if (hasNonEmptyConditionValue(direct[i]?.conditions) || hasNonEmptyConditionValue(direct[i]?.condition)) {
        return true;
      }
    }
  }
  const sysCh = eff.system?.changes;
  if (Array.isArray(sysCh) && sysCh !== direct) {
    for (let i = 0; i < sysCh.length; i++) {
      if (hasNonEmptyConditionValue(sysCh[i]?.conditions) || hasNonEmptyConditionValue(sysCh[i]?.condition)) {
        return true;
      }
    }
  }
  return false;
}

function hasActiveDaeFlags(daeFlags) {
  if (!daeFlags || typeof daeFlags !== "object") return false;
  for (const k of Object.keys(daeFlags)) {
    const v = daeFlags[k];
    if (v == null || v === false || v === "" || v === "none") continue;
    if (Array.isArray(v) && v.length === 0) continue;
    if (SAFE_DAE_BOILERPLATE_KEYS.has(k)) {
      if (k === "stackable" && typeof v === "string") continue;
      if ((k === "showIcon" || k === "autoCreated") && typeof v === "boolean") continue;
    }
    if (typeof v === "object" && !Array.isArray(v) && !hasNonEmptyFlagObject(v)) continue;
    return true;
  }
  return false;
}

function hasActiveMidiFlags(midiFlags) {
  if (!midiFlags || typeof midiFlags !== "object") return false;
  for (const k of Object.keys(midiFlags)) {
    const v = midiFlags[k];
    if (v == null || v === false || v === "" || v === "none") continue;
    if (Array.isArray(v) && v.length === 0) continue;
    if (SAFE_MIDI_BOILERPLATE_KEYS.has(k) && typeof v === "boolean") continue;
    if (typeof v === "object" && !Array.isArray(v) && !hasNonEmptyFlagObject(v)) continue;
    return true;
  }
  return false;
}

function isSimpleFiniteNumberValue(val) {
  if (typeof val === "number") return Number.isFinite(val);
  if (typeof val === "string") {
    const s = val.trim();
    if (!s || s.includes("@")) return false;
    const n = Number(s);
    return Number.isFinite(n);
  }
  return false;
}

function isSimpleBooleanValue(val) {
  if (typeof val === "boolean") return true;
  if (typeof val === "string") {
    const s = val.trim().toLowerCase();
    return s === "true" || s === "false";
  }
  return false;
}

function isSafeNoItemImpactEffectChange(ch) {
  if (!ch || typeof ch !== "object") return false;
  if (hasNonEmptyConditionValue(ch.conditions) || hasNonEmptyConditionValue(ch.condition)) return false;
  const key = typeof ch.key === "string" ? ch.key : "";
  if (!key) return false;
  const type = ch.type;
  if (type === "dnd5e.advantage") {
    return SAFE_ADVANTAGE_CHANGE_KEYS.has(key) && isSimpleFiniteNumberValue(ch.value);
  }
  const modeOk = typeof type === "string"
    ? SAFE_NO_ITEM_EFFECT_CHANGE_TYPES.has(type)
    : (typeof ch.mode === "number" && ch.mode >= 1 && ch.mode <= 5);
  if (key.startsWith("system.attributes.movement.") || key === "system.attributes.ac.bonus" || SAFE_ROLL_MODE_KEY_RE.test(key)) {
    return modeOk && isSimpleFiniteNumberValue(ch.value);
  }
  if (SAFE_ABILITY_SAVE_ROLL_KEY_RE.test(key)) {
    if (!modeOk) return false;
    return key.endsWith(".fail") ? isSimpleBooleanValue(ch.value) : isSimpleFiniteNumberValue(ch.value);
  }
  if (SAFE_MIDI_ROLL_CHANGE_KEY_RE.test(key)) {
    const midiModeOk = typeof type === "string"
      ? (type === "custom" || SAFE_NO_ITEM_EFFECT_CHANGE_TYPES.has(type))
      : (typeof ch.mode === "number" && ch.mode >= 0 && ch.mode <= 5);
    const valOk = typeof ch.value === "boolean" || typeof ch.value === "number" || typeof ch.value === "string";
    return midiModeOk && valOk;
  }
  return false;
}

export function isSafeLocalItemUpdateChanges(item, change) {
  if (!item || !isPlainObj(change)) return false;
  if (!FAST_RESOURCE_SKIP_SAFE_TYPES.has(item.type)) return false;
  if (hasConditionalOrResourceSensitiveEffect(item)) return false;
  const flatKeys = collectFlattenedChangeKeys(change);
  if (flatKeys.length === 0 || flatKeys.length > 32) return false;
  let safeKeyCount = 0;
  for (let i = 0; i < flatKeys.length; i++) {
    const k = flatKeys[i];
    if (k === "_id" || k === "_stats" || k.startsWith("_stats.")) continue;
    if (k.includes("-=") || k.includes("==")) return false;
    const val = getChangePathValue(change, k);
    if (k === "system.uses.spent" || k === "system.quantity") {
      if (typeof val !== "number" || !Number.isFinite(val)) return false;
      safeKeyCount++;
      continue;
    }
    if (k === "flags.dnd5e.last" || k.startsWith("flags.dnd5e.last.")) {
      if (!isSafeStatTrackerValue(val)) return false;
      safeKeyCount++;
      continue;
    }
    if (k === "flags.showstopper.statTracker" || k.startsWith("flags.showstopper.statTracker.")) {
      if (!isSafeStatTrackerValue(val)) return false;
      safeKeyCount++;
      continue;
    }
    if (k === "flags.sgeh-2024-ru.lastAttackMode") {
      if (val !== null && typeof val !== "string") return false;
      safeKeyCount++;
      continue;
    }
    return false;
  }
  return safeKeyCount > 0;
}

export function isSafeNoItemImpactEffectData(eff) {
  if (!eff || typeof eff !== "object") return false;
  if (eff.type && eff.type !== "base" && eff.type !== "condition") return false;
  if (hasEffectConditions(eff)) return false;
  const directChanges = Array.isArray(eff.changes) ? eff.changes : [];
  const sysChanges = Array.isArray(eff.system?.changes) && eff.system.changes !== eff.changes
    ? eff.system.changes
    : [];
  const changeCount = directChanges.length + sysChanges.length;
  for (let i = 0; i < directChanges.length; i++) {
    if (!isSafeNoItemImpactEffectChange(directChanges[i])) return false;
  }
  for (let i = 0; i < sysChanges.length; i++) {
    if (!isSafeNoItemImpactEffectChange(sysChanges[i])) return false;
  }
  const flags = eff.flags;
  if (flags && typeof flags === "object") {
    if (
      hasActiveDaeFlags(flags.dae) ||
      hasActiveMidiFlags(flags["midi-qol"]) ||
      hasNonEmptyFlagObject(flags.cat) ||
      hasNonEmptyFlagObject(flags.auraeffects) ||
      hasNonEmptyFlagObject(flags["chris-premades"]) ||
      hasNonEmptyFlagObject(flags["custom-dnd5e"]) ||
      hasNonEmptyFlagObject(flags["dnd5e-spellpoints"]) ||
      hasNonEmptyFlagObject(flags["mana-system"])
    ) {
      return false;
    }
    const dndFlags = flags.dnd5e;
    if (dndFlags) {
      if (hasNonEmptyFlagObject(dndFlags.enchantment)) return false;
      const riders = dndFlags.riders;
      if (riders && ((riders.effect?.length > 0) || (riders.activity?.length > 0))) return false;
    }
  }
  const rawStatuses = eff.statuses;
  let statusCount = 0;
  if (rawStatuses) {
    for (const st of rawStatuses) {
      if (typeof st !== "string" || !FAST_RESOURCE_SAFE_STATUSES.has(st)) return false;
      statusCount++;
    }
  }
  return statusCount > 0 || changeCount > 0;
}

function hasConditionalOrResourceSensitiveEffect(item) {
  const effs = item?.effects;
  if (!effs || !(effs.size > 0)) return false;
  for (const e of effs) {
    if (!e || e.disabled) continue;
    if (hasEffectConditions(e)) return true;
    const directChanges = e.changes;
    const sysChanges = e.system?.changes;
    if (hasResourceSensitiveChangesList(directChanges)) return true;
    if (sysChanges && sysChanges !== directChanges && hasResourceSensitiveChangesList(sysChanges)) return true;
  }
  return false;
}

const RESOURCE_ITEM_FORMULA_RE = /@(?:attributes\.hp\b|attributes\.ac\b|spells\.|currency\.|details\.xp\b|attributes\.inspiration\b|statuses\b)|\bbloodied\b/;
let _itemFormulaCacheGen = 0;
/** @type {WeakMap<object, { gen: number, sensitive: boolean }>} */
const _itemFormulaSensitivityCache = new WeakMap();

function valueHasResourceFormula(val, depth = 0) {
  if (val == null || depth > 10) return false;
  if (typeof val === "string") {
    return (val.includes("@") || val.includes("bloodied")) && RESOURCE_ITEM_FORMULA_RE.test(val);
  }
  if (typeof val !== "object") return false;
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) {
      if (valueHasResourceFormula(val[i], depth + 1)) return true;
    }
    return false;
  }
  const proto = Object.getPrototypeOf(val);
  if (proto !== Object.prototype && proto !== null) {
    if (typeof val.values === "function" && !(val instanceof Set)) {
      let count = 0;
      for (const entry of val.values()) {
        if (++count > 32) return true;
        if (valueHasResourceFormula(entry?._source ?? entry, depth + 1)) return true;
      }
      return false;
    }
    if (val._source && typeof val._source === "object" && val._source !== val) {
      return valueHasResourceFormula(val._source, depth + 1);
    }
    return false;
  }
  for (const k of Object.keys(val)) {
    if (k === "description" || k === "chatFlavor" || k === "img" || k === "identifier") continue;
    if (valueHasResourceFormula(val[k], depth + 1)) return true;
  }
  return false;
}

export function hasResourceSensitiveItemFormulas(item) {
  const srcSys = item?._source?.system ?? item?.system;
  if (!srcSys || typeof srcSys !== "object") return false;
  const cached = _itemFormulaSensitivityCache.get(item);
  if (cached && cached.gen === _itemFormulaCacheGen) return cached.sensitive;
  const sensitive = valueHasResourceFormula(srcSys, 0);
  _itemFormulaSensitivityCache.set(item, { gen: _itemFormulaCacheGen, sensitive });
  return sensitive;
}

function hasMutatingArmorBonus(item) {
  const armor = item?.system?.armor;
  const srcArmor = item?._source?.system?.armor;
  if (!armor && !srcArmor) return false;
  // dnd5e EquipmentData#prepareFinalData mutates `armor.value += magicalBonus` in-place;
  // skipping `_initialize()` leaves the mutated value so `prepareArmorClass` adds `magicalBonus` twice.
  if (armor?.magicalBonus || srcArmor?.magicalBonus) return true;
  if (
    armor &&
    srcArmor &&
    srcArmor.value != null &&
    armor.value != null &&
    armor.value !== srcArmor.value
  ) {
    return true;
  }
  return false;
}

export function isSkippableResourceItem(item) {
  return Boolean(
    item &&
    FAST_RESOURCE_SKIP_SAFE_TYPES.has(item.type) &&
    !hasMutatingArmorBonus(item) &&
    !hasConditionalOrResourceSensitiveEffect(item) &&
    !hasResourceSensitiveItemFormulas(item)
  );
}

function hasResourceSensitiveChangeValue(val, depth = 0) {
  if (val == null || depth > 6) return false;
  if (typeof val === "string") {
    return (
      val.includes("attributes.hp") || val.includes("attributes.ac") || val.includes("spells.") || val.includes("bloodied") ||
      val.includes("currency.") || val.includes("details.xp") || val.includes("attributes.inspiration") ||
      val.includes("statuses")
    );
  }
  if (typeof val !== "object") return false;
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) {
      if (hasResourceSensitiveChangeValue(val[i], depth + 1)) return true;
    }
    return false;
  }
  const keys = Object.keys(val);
  for (let i = 0; i < keys.length; i++) {
    if (hasResourceSensitiveChangeValue(val[keys[i]], depth + 1)) return true;
  }
  return false;
}

function hasResourceSensitiveChangesList(changes) {
  if (!Array.isArray(changes)) return false;
  for (let i = 0; i < changes.length; i++) {
    const ch = changes[i];
    if (hasNonEmptyConditionValue(ch?.conditions) || hasNonEmptyConditionValue(ch?.condition)) {
      return true;
    }
    const key = String(ch?.key ?? "");
    if (
      key.includes(".hp.value") || key.includes(".hp.temp") || key.includes(".currency.") ||
      (key.includes(".spells.") && key.endsWith(".value")) || key.includes(".xp.value") || key.includes(".inspiration") ||
      hasResourceSensitiveChangeValue(ch?.value)
    ) {
      return true;
    }
  }
  return false;
}

export function hasResourceSensitiveEffects(actor) {
  const iter = typeof actor?.allApplicableEffects === "function"
    ? actor.allApplicableEffects()
    : (actor?.effects ?? []);
  for (const eff of iter) {
    if (!eff || eff.disabled) continue;
    if (hasEffectConditions(eff)) return true;
    const directChanges = eff.changes;
    const sysChanges = eff.system?.changes;
    if (hasResourceSensitiveChangesList(directChanges)) return true;
    if (sysChanges && sysChanges !== directChanges && hasResourceSensitiveChangesList(sysChanges)) return true;
  }
  return false;
}

export function patchActorFastResourceReset() {
  const ActorCls = globalThis.CONFIG?.Actor?.documentClass ?? globalThis.foundry?.documents?.Actor;
  const ItemCls = globalThis.CONFIG?.Item?.documentClass ?? globalThis.foundry?.documents?.Item;
  const EmbCollCls = globalThis.foundry?.abstract?.EmbeddedCollection;
  if (
    !ActorCls?.prototype?.updateSource ||
    !ActorCls?.prototype?.reset ||
    !ActorCls?.prototype?.prepareEmbeddedDocuments ||
    !ItemCls?.prototype?._safePrepareData ||
    !EmbCollCls?.prototype?.initialize
  ) {
    return false;
  }

  const actorPath = globalThis.CONFIG?.Actor?.documentClass
    ? "CONFIG.Actor.documentClass.prototype"
    : "foundry.documents.Actor.prototype";
  const itemPath = globalThis.CONFIG?.Item?.documentClass
    ? "CONFIG.Item.documentClass.prototype"
    : "foundry.documents.Item.prototype";

  const okUpd = wrapPathMethod(`${actorPath}.updateSource`, function (wrapped, changes, options) {
    if (
      PERF_CONFIG.perfEnabled &&
      PERF_CONFIG.perfCpuPerception &&
      !options?.dryRun &&
      options?.recursive !== false &&
      this?.items?.size >= 8 &&
      this.items._initialized === true &&
      this.identifiedItems &&
      isSafeResourceOnlyActorChanges(this, changes) &&
      !hasResourceSensitiveEffects(this)
    ) {
      const saved = {
        ts: performance.now(),
        itemsCount: this.items.size,
        identifiedItems: this.identifiedItems,
        sourcedItems: this.sourcedItems,
        itemsInitSkipped: false
      };
      _pendingFastResourceActorReset.set(this, saved);
      _activeFastResourceActors.set(this, saved);
      let res;
      let threw = false;
      try {
        res = wrapped(changes, options);
        return res;
      } catch (err) {
        threw = true;
        throw err;
      } finally {
        _activeFastResourceActors.delete(this);
        // Clear pending entry on validation throw or no-op updateSource (empty diff `{}` -> _updateCommit never ran)
        if (!saved.itemsInitSkipped && (threw || (res && typeof res === "object" && Object.keys(res).length === 0))) {
          if (_pendingFastResourceActorReset.get(this) === saved) {
            _pendingFastResourceActorReset.delete(this);
          }
        }
      }
    }
    if (this) _pendingFastResourceActorReset.delete(this);
    return wrapped(changes, options);
  }, { key: "cpu:actorFastResourceUpdateSource", type: "WRAPPER", perfMode: "FAST" });

  const activateFastResourcePass = (actor, fn) => {
    // Already inside an active fast-resource updateSource pass on the call stack (e.g. linked Actor's
    // _updateCommit -> _initialize -> _safePrepareData): consume pending and run fn() without double-initializing!
    if (actor && _activeFastResourceActors.has(actor)) {
      _pendingFastResourceActorReset.delete(actor);
      return fn();
    }
    const pending = actor ? _pendingFastResourceActorReset.get(actor) : null;
    if (pending) _pendingFastResourceActorReset.delete(actor);
    const eligible = Boolean(
      pending &&
      PERF_CONFIG.perfEnabled &&
      PERF_CONFIG.perfCpuPerception &&
      (pending.itemsInitSkipped || (performance.now() - pending.ts) <= 25) &&
      actor.items?.size === pending.itemsCount &&
      actor.items._initialized === true &&
      actor.items._source?.length === actor.items.size
    );
    if (!eligible) {
      // If item._initialize() was already skipped during an earlier updateSource pass, re-initialize
      // items before falling back to full prepare so non-idempotent mutations (e.g. armor.value += bonus) never double-apply.
      if (pending?.itemsInitSkipped && actor?.items && typeof actor.items.initialize === "function") {
        try { actor.items.initialize(); } catch {}
      }
      return fn();
    }
    _activeFastResourceActors.set(actor, {
      identifiedItems: pending.identifiedItems ?? actor.identifiedItems,
      sourcedItems: pending.sourcedItems ?? actor.sourcedItems,
      dirtyItemIds: pending.dirtyItemIds ?? null,
      itemsInitSkipped: pending.itemsInitSkipped
    });
    try {
      return fn();
    } finally {
      _activeFastResourceActors.delete(actor);
    }
  };

  const okReset = wrapPathMethod(`${actorPath}.reset`, function (wrapped, ...args) {
    return activateFastResourcePass(this, () => wrapped(...args));
  }, { key: "cpu:actorFastResourceReset", type: "WRAPPER", perfMode: "FAST" });

  const okPrepData = wrapPathMethod(`${actorPath}.prepareData`, function (wrapped, ...args) {
    return activateFastResourcePass(this, () => wrapped(...args));
  }, { key: "cpu:actorFastResourcePrepareData", type: "WRAPPER", perfMode: "FAST" });

  const okEmbInit = wrapPathMethod("foundry.abstract.EmbeddedCollection.prototype.initialize", function (wrapped, options) {
    if (
      this?.name === "items" &&
      this._initialized === true &&
      this.model &&
      _activeFastResourceActors.has(this.model) &&
      this._source?.length === this.size
    ) {
      const activeSaved = _activeFastResourceActors.get(this.model);
      const dirtyItemIds = activeSaved?.dirtyItemIds;
      // Only re-initialize items that will NOT be skipped in `_safePrepareData` (e.g. classes/subclasses, dirty items, or items with active transfer effects)
      for (const doc of this.values()) {
        if (!doc) continue;
        if (dirtyItemIds?.has(doc.id) || !isSkippableResourceItem(doc)) {
          if (typeof doc._initialize === "function") doc._initialize(options);
        } else if (activeSaved) {
          activeSaved.itemsInitSkipped = true;
        }
      }
      return;
    }
    return wrapped(options);
  }, { key: "cpu:actorFastResourceSkipItemInit", type: "MIXED", perfMode: "FAST" });

  const okPrepEmb = wrapPathMethod(`${actorPath}.prepareEmbeddedDocuments`, function (wrapped, ...args) {
    const saved = this ? _activeFastResourceActors.get(this) : null;
    if (saved) {
      if (saved.identifiedItems) this.identifiedItems = saved.identifiedItems;
      if (saved.sourcedItems) this.sourcedItems = saved.sourcedItems;
    }
    return wrapped(...args);
  }, { key: "cpu:actorFastResourceRestoreIndexes", type: "WRAPPER", perfMode: "FAST" });

  const okItemPrep = wrapPathMethod(`${itemPath}._safePrepareData`, function (wrapped, ...args) {
    const activeSaved = this?.parent ? _activeFastResourceActors.get(this.parent) : null;
    if (activeSaved && !activeSaved.dirtyItemIds?.has(this.id) && isSkippableResourceItem(this)) {
      perfStats.actorItemsPrepSkipped++;
      return;
    }
    return wrapped(...args);
  }, { key: "cpu:actorFastResourceSkipItemPrep", type: "MIXED", perfMode: "FAST" });

  if (typeof ItemCls.prototype.prepareFinalAttributes === "function") {
    wrapPathMethod(`${itemPath}.prepareFinalAttributes`, function (wrapped, ...args) {
      const activeSaved = this?.parent ? _activeFastResourceActors.get(this.parent) : null;
      if (activeSaved && !activeSaved.dirtyItemIds?.has(this.id) && isSkippableResourceItem(this)) {
        // Replay O(1) actor/class side-effect counters reset during Actor#reset() / ClassData#prepareBaseData()
        if (this.system?.attuned && this.parent.system?.attributes?.attunement) {
          this.parent.system.attributes.attunement.value += 1;
        }
        if (this.type === "spell" && this.system?.classIdentifier && this.system?.countsPrepared) {
          const sourceClass = this.parent.spellcastingClasses?.[this.system.classIdentifier];
          const sourceSubclass = sourceClass?.subclass;
          if (sourceClass?.system?.spellcasting?.preparation) sourceClass.system.spellcasting.preparation.value++;
          if (sourceSubclass?.system?.spellcasting?.preparation) sourceSubclass.system.spellcasting.preparation.value++;
        }
        return;
      }
      return wrapped(...args);
    }, { key: "cpu:actorFastResourceSkipItemFinal", type: "MIXED", perfMode: "FAST" });
  }

  const markSafeStatusEffectDispatch = (targetActor, event, collection, args, parent, expectedParent) => {
    if (!targetActor || !PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception) return;
    if (parent && parent !== expectedParent) {
      _pendingFastResourceActorReset.delete(targetActor);
      return;
    }
    if (collection === "items") {
      const opts = args?.[1];
      if (
        event === "preUpdate" &&
        !opts?.restoreDelta &&
        opts?.recursive !== false &&
        opts?.diff !== false &&
        targetActor.items?.size >= 8 &&
        targetActor.items._initialized === true &&
        targetActor.identifiedItems &&
        !hasResourceSensitiveEffects(targetActor)
      ) {
        const batch = Array.isArray(args?.[0]) ? args[0] : null;
        let allSafe = Boolean(batch?.length && batch.length <= 8);
        const dirtyItemIds = allSafe ? new Set() : null;
        if (allSafe) {
          for (let i = 0; i < batch.length; i++) {
            const ch = batch[i];
            const id = ch?._id;
            const item = id ? targetActor.items.get?.(id) : null;
            if (!isSafeLocalItemUpdateChanges(item, ch)) {
              allSafe = false;
              break;
            }
            dirtyItemIds.add(id);
            if (getChangePathValue(ch, "system.quantity") !== undefined) {
              let cid = item.system?.container;
              let hops = 0;
              while (cid && !dirtyItemIds.has(cid) && hops++ < 16) {
                dirtyItemIds.add(cid);
                cid = targetActor.items.get?.(cid)?.system?.container;
              }
            }
          }
        }
        if (allSafe && dirtyItemIds.size > 0) {
          _pendingFastResourceActorReset.set(targetActor, {
            ts: performance.now(),
            itemsCount: targetActor.items.size,
            identifiedItems: targetActor.identifiedItems,
            sourcedItems: targetActor.sourcedItems,
            dirtyItemIds
          });
        } else {
          _pendingFastResourceActorReset.delete(targetActor);
        }
      } else {
        _pendingFastResourceActorReset.delete(targetActor);
      }
      return;
    }
    if (collection !== "effects") {
      _pendingFastResourceActorReset.delete(targetActor);
      return;
    }
    if (
      (event === "preCreate" || event === "preDelete") &&
      targetActor.items?.size >= 8 &&
      targetActor.items._initialized === true &&
      targetActor.identifiedItems &&
      !hasResourceSensitiveEffects(targetActor)
    ) {
      const batch = Array.isArray(args?.[0]) ? args[0] : null;
      let allSafe = Boolean(batch?.length && batch.length <= 8);
      if (allSafe) {
        if (event === "preCreate") {
          for (let i = 0; i < batch.length; i++) {
            if (!isSafeNoItemImpactEffectData(batch[i])) {
              allSafe = false;
              break;
            }
          }
        } else {
          for (let i = 0; i < batch.length; i++) {
            const eff = targetActor.effects?.get?.(batch[i]);
            if (!isSafeNoItemImpactEffectData(eff)) {
              allSafe = false;
              break;
            }
          }
        }
      }
      if (allSafe) {
        _pendingFastResourceActorReset.set(targetActor, {
          ts: performance.now(),
          itemsCount: targetActor.items.size,
          identifiedItems: targetActor.identifiedItems,
          sourcedItems: targetActor.sourcedItems
        });
      } else {
        _pendingFastResourceActorReset.delete(targetActor);
      }
    } else if (event === "onCreate" || event === "onDelete" || event === "onUpdate" || event === "preUpdate") {
      _pendingFastResourceActorReset.delete(targetActor);
    }
  };

  if (typeof ActorCls.prototype._dispatchDescendantDocumentEvents === "function") {
    wrapPathMethod(`${actorPath}._dispatchDescendantDocumentEvents`, function (wrapped, event, collection, args, parent) {
      markSafeStatusEffectDispatch(this, event, collection, args, parent, this);
      return wrapped(event, collection, args, parent);
    }, { key: "cpu:actorFastStatusEffectDispatch", type: "WRAPPER", perfMode: "FAST" });
  }

  const ActorDeltaCls = globalThis.CONFIG?.ActorDelta?.documentClass ?? globalThis.foundry?.documents?.ActorDelta;
  if (typeof ActorDeltaCls?.prototype?._dispatchDescendantDocumentEvents === "function") {
    const deltaPath = globalThis.CONFIG?.ActorDelta?.documentClass
      ? "CONFIG.ActorDelta.documentClass.prototype"
      : "foundry.documents.ActorDelta.prototype";
    wrapPathMethod(`${deltaPath}._dispatchDescendantDocumentEvents`, function (wrapped, event, collection, args, parent) {
      if (!isLazySyntheticActorDelta(this) && this?.syntheticActor) {
        markSafeStatusEffectDispatch(this.syntheticActor, event, collection, args, parent, this);
      }
      return wrapped(event, collection, args, parent);
    }, { key: "cpu:actorDeltaFastStatusEffectDispatch", type: "WRAPPER", perfMode: "FAST" });
  }

  return Boolean(okUpd && okReset && okPrepData && okEmbInit && okPrepEmb && okItemPrep);
}

export function installCpuPerfEngine() {
  teardownStartupBootMicroCaches();
  if (_cpuInstalled) return;
  _cpuInstalled = true;

  // Deduplicate repeated deprecation stack captures (e.g. midi-qol TokenDocument#document) even on noCanvas clients.
  patchCompatibilityWarningDedup();

  // Keep item formula sensitivity cache invalidation active on noCanvas clients too (perf-sheets consumes it).
  if (typeof globalThis.Hooks?.on === "function") {
    for (const h of ["createItem", "updateItem", "deleteItem"]) {
      Hooks.on(h, () => { _itemFormulaCacheGen++; });
    }
  }

  if (globalThis.game?.settings?.get?.("core", "noCanvas")) return;
  installPanDeferHover();
  patchVisTestPointsCache();
  patchAnimVisionThrottle();
  if (!patchHealthEstimate() && typeof globalThis.Hooks?.once === "function") {
    Hooks.once("ready", () => { patchHealthEstimate(); });
  }
  if (!patchFxMaster() && typeof globalThis.Hooks?.once === "function") {
    Hooks.once("ready", () => { patchFxMaster(); });
  }
  if (!isEmpyreaApiActive() && !isAgPerfCoreActive()) {
    if (!patchActorAndRollMicroCaches() && typeof globalThis.Hooks?.once === "function") {
      Hooks.once("ready", () => { patchActorAndRollMicroCaches(); });
    }
  }
  for (const h of ["createWall", "updateWall", "deleteWall"]) {
    Hooks.on(h, (doc, changes) => {
      _geometryVer++;
      if (h === "updateWall" && changes && ("c" in changes)) {
        recordGlobalGeometryMutation();
      } else if (Array.isArray(doc?.c) && doc.c.length >= 4) {
        recordSpatialGeometryMutation(doc.c[0], doc.c[1], doc.c[2], doc.c[3]);
      } else {
        recordGlobalGeometryMutation();
      }
      invalidateVisionWorkerState();
    });
  }
  for (const h of ["createRegion", "updateRegion", "deleteRegion", "createRegionBehavior", "updateRegionBehavior", "deleteRegionBehavior", "updateScene", "updateLevel"]) {
    Hooks.on(h, () => {
      _geometryVer++;
      recordGlobalGeometryMutation();
      invalidateVisionWorkerState();
    });
  }
  if (isAgPerfCoreActive()) {
    console.info(`${MODULE_ID} | AG Perf Core detected; yielding overlapping CPU perception patches.`);
    return;
  }

  patchFogAndOcclusion();
  patchDragAndMovement();
  patchGeometryAndEnrichCaches();
  patchRenderFlagsAndVisibilityDiff();
  patchCellVisibilityAndSweeps();
  patchFastClockwiseSweep();
  patchSceneScopedReset();
  patchControlVisionCoalesce();
  patchInactiveTokenResetGuard();
  patchActorDeltaSinglePrepare();
  patchDragCloneSyntheticActorReuse();
  patchActorFastResourceReset();
  installVisionWorkerPatch(() => _geometryVer + _edgeVer * 1000003);

  Hooks.on("canvasInit", (c) => {
    flushDeferredSceneTokenResets(c?.scene);
  });
  Hooks.on("canvasReady", () => {
    resetCpuCaches();
    bindFogExploredListener();
    prewarmVisionWorkerForCanvas(() => _geometryVer + _edgeVer * 1000003);
  });
  Hooks.on("canvasTearDown", () => {
    _fogThrottle.flushIfDirty(() => Boolean(globalThis.canvas?.visibility?.vision && !globalThis.canvas.visibility.vision.destroyed));
    if (_fogExploredTarget) {
      try { _fogExploredTarget.removeEventListener("explored", _onFogExplored); } catch {}
      _fogExploredTarget = null;
    }
    resetCpuCaches();
    teardownVisionWorker();
  });

  for (const h of ["updateScene", "updateLevel", "createLevel", "deleteLevel"]) {
    Hooks.on(h, () => { _exploredVer++; });
  }
  for (const h of ["createAmbientLight", "updateAmbientLight", "deleteAmbientLight", "activateLightingLayer", "highlightObjects"]) {
    Hooks.on(h, (doc, changes) => {
      _lightSrcGlobalSig = "";
      if (
        (h === "deleteAmbientLight" && doc?.config?.negative) ||
        (h === "updateAmbientLight" && (doc?.config?.negative || (changes?.config && "negative" in changes.config)))
      ) {
        const dim = Number(doc?.config?.dim) || 0;
        const bright = Number(doc?.config?.bright) || 0;
        const r = Math.max(dim, bright) * (globalThis.canvas?.dimensions?.distancePixels || 20);
        if (Number.isFinite(doc?.x) && Number.isFinite(doc?.y) && r > 0) {
          recordSpatialGeometryMutation(doc.x - r, doc.y - r, doc.x + r, doc.y + r);
        } else {
          recordGlobalGeometryMutation();
        }
      }
      if (_lightingFieldsDirty && (globalThis.canvas?.lighting?.active || globalThis.canvas?.lighting?.highlightObjects)) {
        _lightingFieldsDirty = false;
        try { globalThis.canvas?.lighting?.refreshFields?.(); } catch {}
      }
    });
  }
  for (const h of ["createToken", "deleteToken", "createActiveEffect", "updateActiveEffect", "deleteActiveEffect"]) {
    Hooks.on(h, () => { _lightSrcGlobalSig = ""; });
  }
  Hooks.on("updateToken", (_doc, changes) => {
    if (changes && ("light" in changes)) _lightSrcGlobalSig = "";
  });
  for (const h of ["createWall", "updateWall", "deleteWall", "updateScene", "updateLevel", "createRegion", "updateRegion", "deleteRegion", "createRegionBehavior", "updateRegionBehavior", "deleteRegionBehavior", "createToken", "updateToken", "deleteToken", "controlToken", "sightRefresh", "visibilityRefresh", "updateActor", "createItem", "updateItem", "deleteItem", "updateActiveEffect", "createActiveEffect", "deleteActiveEffect", "updateCombat", "combatTurn", "updateSetting"]) {
    Hooks.on(h, () => { _measureCaches = new WeakMap(); });
  }
  Hooks.on("updateSetting", (setting) => {
    clearEnrichCache();
    if (
      setting?.key === "empyrea-api.wallHeight" ||
      setting?.key?.startsWith?.("niks-wall-height.") ||
      setting?.key?.startsWith?.("wall-height.") ||
      setting?.key?.startsWith?.("showstopper.")
    ) {
      _geometryVer++;
      recordGlobalGeometryMutation();
      invalidateVisionWorkerState();
    }
    if (setting?.key === "core.notesDisplayToggle" && setting?.value) {
      for (const n of globalThis.canvas?.notes?.placeables ?? []) {
        if (n && !n.destroyed) n.renderFlags?.set?.({ refreshVisibility: true });
      }
    }
  });
  Hooks.on("activateNotesLayer", () => {
    for (const n of globalThis.canvas?.notes?.placeables ?? []) {
      if (n && !n.destroyed) n.renderFlags?.set?.({ refreshVisibility: true });
    }
  });
  Hooks.on("updateActor", (doc, changes) => {
    if (!changes) return;
    if ("name" in changes || "img" in changes || "ownership" in changes) {
      clearEnrichCache();
      return;
    }
    if ("system" in changes && !isSafeResourceOnlyActorChanges(doc, changes)) {
      clearEnrichCache();
    }
  });
  Hooks.on("updateToken", (_doc, changes) => {
    if (changes && (
      "name" in changes ||
      "displayName" in changes ||
      "disposition" in changes ||
      "hidden" in changes ||
      "actorId" in changes ||
      "actorLink" in changes ||
      "ownership" in changes
    )) {
      clearEnrichCache();
    }
  });
  for (const h of ["createActor", "deleteActor", "createItem", "updateItem", "deleteItem", "createActiveEffect", "updateActiveEffect", "deleteActiveEffect", "createJournalEntry", "updateJournalEntry", "deleteJournalEntry", "createJournalEntryPage", "updateJournalEntryPage", "deleteJournalEntryPage", "createScene", "updateScene", "deleteScene", "createToken", "deleteToken", "createMacro", "updateMacro", "deleteMacro", "createRollTable", "updateRollTable", "deleteRollTable", "createCards", "updateCards", "deleteCards", "createPlaylist", "updatePlaylist", "deletePlaylist", "createFolder", "updateFolder", "deleteFolder", "updateUser"]) {
    Hooks.on(h, () => { clearEnrichCache(); });
  }
}
