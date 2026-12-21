import { MODULE_ID } from "./utils.mjs";
import {
  PERF_CONFIG,
  perfStats,
  isAgPerfCoreActive,
  wrapFoundryMethod,
  wrapPathMethod
} from "./perf-patcher.mjs";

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

  Hooks.on("canvasPan", () => deferrer.onPan());
  Hooks.on("canvasTearDown", () => deferrer.onTearDown());
  if (typeof globalThis.window?.addEventListener === "function") {
    window.addEventListener("pointerdown", (e) => deferrer.onPointerDown(e), { capture: true, passive: true });
    window.addEventListener("pointerup", (e) => deferrer.onPointerUp(e), { capture: true, passive: true });
    window.addEventListener("pointercancel", () => deferrer.onPointerCancel(), { capture: true, passive: true });
    window.addEventListener("blur", () => deferrer.onBlur());
  }
}

let _exploredVer = 0;
const _enrichCache = new Map();
let _enrichGen = 0;
const _fogGuardSnap = new Map();

function clearEnrichCache() {
  _enrichGen++;
  _enrichCache.clear();
}
let _measureCaches = new WeakMap();

let _visGuardToken = null;
let _visGuardWasVisible = false;

const _dragQ = { last: 0, pending: null, timerId: null };
let _dragRecalcMs = 0;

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
        if (!self || !globalThis.canvas?.ready || typeof self[methodName] !== "function") return;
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
      if (self && typeof self[methodName] === "function") {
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
      if (!self || typeof self[methodName] !== "function") return false;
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

function fogVisionMovedFar() {
  const px = 100;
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
  () => (PERF_CONFIG.perfEnabled && PERF_CONFIG.perfFogOcclusionThrottle) ? 50 : 0,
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
  () => (PERF_CONFIG.perfEnabled && PERF_CONFIG.perfFogOcclusionThrottle) ? 33 : 0,
  { run: "occlusionRun", skip: "occlusionSkipped", trail: "occlusionTrailing" }
);

const _occObjThrottle = makeTickerThrottle(
  "_updateOccludedObjects",
  () => (PERF_CONFIG.perfEnabled && PERF_CONFIG.perfFogOcclusionThrottle) ? 33 : 0,
  { run: "occObjRun", skip: "occObjSkipped", trail: "occObjTrailing" }
);

function patchFogAndOcclusion() {
  const regFog = wrapFoundryMethod("FogManager", "commit", _fogThrottle.wrapper, {
    key: "cpu:fogCommitThrottle",
    type: "MIXED"
  });

  const regSave = wrapFoundryMethod("FogManager", "save", function () {
    if (PERF_CONFIG.perfEnabled && PERF_CONFIG.perfFogOcclusionThrottle && _fogThrottle.isDirty()) {
      try {
        if (_fogThrottle.flush(this)) perfStats.fogSaveFlushed++;
      } catch {}
    }
  }, { key: "cpu:fogSaveFlush", type: "LISTENER" });

  const regOcc1 = wrapFoundryMethod("CanvasOcclusionMask", "_updateOcclusionMask", _occMaskThrottle.wrapper, {
    key: "cpu:occMaskThrottle",
    type: "MIXED"
  });
  const regOcc2 = wrapFoundryMethod("CanvasOcclusionMask", "_updateOccludedObjects", _occObjThrottle.wrapper, {
    key: "cpu:occObjThrottle",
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

function getDragWindowMs() {
  if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfDragCoalesce) return 0;
  if (_dragRecalcMs < 2.5) return 0;
  return Math.min(50, _dragRecalcMs * 2);
}

function clearDragPending() {
  if (_dragQ.timerId !== null) {
    clearTimeout(_dragQ.timerId);
    _dragQ.timerId = null;
  }
  _dragQ.pending = null;
}

let _flushingDragDest = false;
let _activeMoveDestRef = null;
let _moveCalledDest = false;

function flushDragDestination(forceSync = false, overrideEvent = null) {
  if (_dragQ.timerId !== null && forceSync) {
    clearTimeout(_dragQ.timerId);
    _dragQ.timerId = null;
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

function patchDragAndMovement() {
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

    const ms = getDragWindowMs();
    const now = performance.now();
    const elapsed = now - _dragQ.last;
    if (ms === 0 || elapsed >= ms) {
      _dragQ.last = now;
      clearDragPending();
      perfStats.dragDestRun++;
      const t0 = performance.now();
      const res = wrapped(point, options);
      _dragRecalcMs = performance.now() - t0;
      return res;
    }

    _dragQ.pending = {
      token: this,
      point: { x: point.x, y: point.y },
      snap: Boolean(options?.snap),
      options: options && typeof options === "object" ? { ...options } : null
    };
    perfStats.dragDestSkipped++;
    if (_dragQ.timerId === null) {
      const delay = Math.max(1, Math.ceil(ms - elapsed));
      _dragQ.timerId = setTimeout(() => {
        _dragQ.timerId = null;
        flushDragDestination(false);
      }, delay);
    }
  }, { key: "cpu:dragDestCoalesce", type: "MIXED" });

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

  const okRemoveWp = wrapFoundryMethod("Token", "_removeDragWaypoint", function () {
    flushDragDestination(true);
  }, { key: "cpu:dragRemoveWpFlush", type: "LISTENER" });

  const okElev = wrapFoundryMethod("Token", "_changeDragElevation", function () {
    flushDragDestination(true);
  }, { key: "cpu:dragElevFlush", type: "LISTENER" });

  const okFinal = wrapFoundryMethod("Token", "_finalizeDragLeft", function () {
    clearDragPending();
    _dragRecalcMs = 0;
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

function patchGeometryAndEnrichCaches() {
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
    if (o.rolls !== false && /\[\[(?!\/)/.test(content)) return wrapObserved(wrapped(content, options));
    if (o.custom !== false && o.relativeTo && (content.includes("[[") || content.includes("&Reference"))) return wrapObserved(wrapped(content, options));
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
  // No-op hook retained for Boundless callers; source geometry cache validates exact polygon coordinates directly.
}

export function resetCpuCaches({ flushPending = false } = {}) {
  if (flushPending && globalThis.canvas?.ready) {
    _fogThrottle.flushIfDirty(() => Boolean(globalThis.canvas?.visibility?.vision));
    _occMaskThrottle.flushIfDirty();
    _occObjThrottle.flushIfDirty();
  }
  _exploredVer++;
  clearEnrichCache();
  _measureCaches = new WeakMap();
  _fogGuardSnap.clear();
  _dragQ.last = 0;
  clearDragPending();
  _fogThrottle.reset();
  _occMaskThrottle.reset();
  _occObjThrottle.reset();
  _panDeferrer?.finish(false);
}

let _healthEstimatePatched = false;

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
      if (!hovered) {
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

export function installCpuPerfEngine() {
  if (_cpuInstalled) return;
  _cpuInstalled = true;

  if (globalThis.game?.settings?.get?.("core", "noCanvas")) return;
  installPanDeferHover();
  if (!patchHealthEstimate() && typeof globalThis.Hooks?.once === "function") {
    Hooks.once("ready", () => { patchHealthEstimate(); });
  }
  if (isAgPerfCoreActive()) {
    console.info(`${MODULE_ID} | AG Perf Core detected; yielding overlapping CPU perception patches.`);
    return;
  }

  patchFogAndOcclusion();
  patchDragAndMovement();
  patchGeometryAndEnrichCaches();

  Hooks.on("canvasReady", () => {
    resetCpuCaches();
    bindFogExploredListener();
  });
  Hooks.on("canvasTearDown", () => {
    _fogThrottle.flushIfDirty(() => Boolean(globalThis.canvas?.visibility?.vision && !globalThis.canvas.visibility.vision.destroyed));
    if (_fogExploredTarget) {
      try { _fogExploredTarget.removeEventListener("explored", _onFogExplored); } catch {}
      _fogExploredTarget = null;
    }
    resetCpuCaches();
  });

  for (const h of ["updateScene", "updateLevel", "createLevel", "deleteLevel"]) {
    Hooks.on(h, () => { _exploredVer++; });
  }
  for (const h of ["createWall", "updateWall", "deleteWall", "updateScene", "updateLevel", "createRegion", "updateRegion", "deleteRegion", "createRegionBehavior", "updateRegionBehavior", "deleteRegionBehavior", "createToken", "updateToken", "deleteToken", "controlToken", "sightRefresh", "visibilityRefresh", "updateActor", "updateActiveEffect", "createActiveEffect", "deleteActiveEffect", "updateSetting"]) {
    Hooks.on(h, () => { _measureCaches = new WeakMap(); });
  }
  Hooks.on("updateActor", (_doc, changes) => {
    if (changes && ("name" in changes || "img" in changes || "ownership" in changes)) {
      clearEnrichCache();
    }
  });
  for (const h of ["createActor", "deleteActor", "createItem", "updateItem", "deleteItem", "createActiveEffect", "updateActiveEffect", "deleteActiveEffect", "createJournalEntry", "updateJournalEntry", "deleteJournalEntry", "createJournalEntryPage", "updateJournalEntryPage", "deleteJournalEntryPage", "createScene", "updateScene", "deleteScene", "createMacro", "updateMacro", "deleteMacro", "createRollTable", "updateRollTable", "deleteRollTable", "updateUser"]) {
    Hooks.on(h, () => { clearEnrichCache(); });
  }
}
