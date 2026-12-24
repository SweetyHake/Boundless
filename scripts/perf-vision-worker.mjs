import { MODULE_ID } from "./utils.mjs";
import {
  PERF_CONFIG,
  perfStats,
  wrapPathMethod
} from "./perf-patcher.mjs";

/**
 * Off-main-thread `ClockwiseSweepPolygon` Web Worker manager for smooth 144Hz
 * token movement (WASD & drag-drop) on dense wall scenes (Foundry VTT v14+).
 *
 * Guarantees:
 *  - Exact Foundry v14 sweep math via `./vision-sweep-core.mjs` (bitwise parity).
 *  - Only intercepts `PointVisionSource` unconstrained circular LOS sweeps during
 *    token movement animations (plus prefetched final cell endpoints).
 *  - Synchronous calls (`testCollision`, doors, teleports, `light`/`sound`/`darkness`,
 *    limited-angle cones, custom `CanvasEdges#getEdges` mods) always run synchronously.
 *  - Automatic fallback to main-thread sweep if Web Workers are unavailable or throw.
 */

const MIN_EDGES_FOR_WORKER = 80;
const LIVE_MIN_DISPATCH_MS = 13; // ~72 Hz smooth fog/vision updates during motion (every 2nd frame at 144Hz)

let _worker = null;
let _workerFailed = false;
let _workerInstalled = false;
let _reqSeq = 1;
let _syncedSig = "";
let _applyingTokenId = null;
let _applyingEntry = null;

/** @type {WeakSet<object>} animation contexts for which destination prefetch was already dispatched */
const _prefetchedContexts = new WeakSet();
/** @type {Map<string, { live: object|null, prefetch: object|null, inFlightLive: boolean, pendingLive: object|null, lastLiveDispatchMs: number, lastFinishedMs: number, lastPrefetchKey: string }>} */
const _tokenSlots = new Map();

export function clearActiveWorkerApply() {
  _applyingTokenId = null;
  _applyingEntry = null;
}

function getTokenSlot(tokenId) {
  let slot = _tokenSlots.get(tokenId);
  if (!slot) {
    slot = {
      live: null,
      prefetch: null,
      inFlightLive: false,
      pendingLive: null,
      lastLiveDispatchMs: 0,
      lastFinishedMs: 0,
      lastPrefetchKey: ""
    };
    _tokenSlots.set(tokenId, slot);
  }
  return slot;
}

function parseWallHeightBound(val, fallback) {
  if (val === null || val === undefined || val === "") return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function isEmpyreaMapsScene(scene) {
  if (!scene) return false;
  const own = scene.flags?.["empyrea-api"];
  if (own && typeof own === "object" && (own.engine || own.publicId || own.isEmpyreaMap === true)) return true;
  const mapsFlag = scene.flags?.["empyrea-maps"];
  if (mapsFlag && typeof mapsFlag === "object" && (mapsFlag.engine || mapsFlag.publicId || mapsFlag.autoLevelByElevation)) return true;
  return false;
}

function getActiveWallHeightProvider(scene) {
  const mods = globalThis.game?.modules;
  if (!mods) return null;
  if (mods.get?.("niks-wall-height")?.active) return "nwh";
  if (mods.get?.("wall-height")?.active) return "wh";
  if (mods.get?.("empyrea-api")?.active && isEmpyreaMapsScene(scene)) {
    try {
      if (globalThis.game?.settings?.get?.("empyrea-api", "wallHeight") === false) return null;
    } catch {}
    return "empyrea";
  }
  return null;
}

function readEdgeWallHeight(edge, provider) {
  if (!provider || edge?.type !== "wall") return null;
  const doc = edge.object?.document ?? edge.object;
  if (!doc || doc.documentName !== "Wall") return null;
  const flags = provider === "nwh"
    ? doc.flags?.["niks-wall-height"]
    : (provider === "wh"
      ? doc.flags?.["wall-height"]
      : (doc.flags?.["empyrea-api"]?.wallHeight ?? doc.flags?.["niks-wall-height"]));
  if (!flags || typeof flags !== "object") return null;
  const bottom = parseWallHeightBound(flags.bottom, -Infinity);
  const top = parseWallHeightBound(flags.top, Infinity);
  if ((bottom === -Infinity && top === Infinity) || top < bottom) return null;
  return { bottom, top };
}

function hasActiveSurfaceRegionsOnScene(scene, level = null) {
  if (typeof scene?.getSurfaces === "function") {
    try {
      const list = scene.getSurfaces({ level: level?.id, exposure: true });
      return Boolean(list && list.length > 0);
    } catch {}
  }
  const regions = scene?.regions ?? globalThis.canvas?.regions?.placeables;
  if (!regions) return false;
  for (const r of regions) {
    if (r?.active === false) continue;
    const behaviors = r?.behaviors ?? r?.document?.behaviors;
    if (!behaviors) continue;
    for (const b of behaviors) {
      if (b && !b.disabled && b.type === "defineSurface") return true;
    }
  }
  return false;
}

export function buildVisionConfigSig(config, externalRadius, priority, useThreshold, elevation = null) {
  const wallMode = config?.edgeTypes?.wall === false ? 0 : 1;
  const edm = config?.edgeDirectionMode ?? 0;
  const qElev = Number.isFinite(elevation) ? Math.round(elevation * 8) : "u";
  return `${config?.type || "sight"}|${wallMode}|${edm}|${priority ?? 0}|${Math.round((externalRadius ?? 0) * 10)}|${useThreshold ? 1 : 0}|e${qElev}`;
}

export function serializeLevelEdgesForWorker(scene, level) {
  if (!scene || !level?.edges) return null;
  const levelEdges = level.edges;
  if (!(levelEdges instanceof Map)) return null;
  if (typeof scene.initializeEdges === "function") scene.initializeEdges();
  if (typeof levelEdges.identifyIntersections === "function") levelEdges.identifyIntersections();

  const levelId = level.id;
  const whProvider = getActiveWallHeightProvider(scene);
  const edges = [];
  for (const e of levelEdges.values()) {
    if (!e || !e.a || !e.b) continue;
    const rawInters = e.intersections?.[levelId];
    let intersections = null;
    if (rawInters && rawInters.length) {
      intersections = new Array(rawInters.length);
      for (let i = 0; i < rawInters.length; i++) {
        const x = rawInters[i];
        intersections[i] = {
          edgeId: x.edge?.id,
          pt: { x: x.intersection.x, y: x.intersection.y }
        };
      }
    }
    const eb = e.bounds;
    const wh = whProvider ? readEdgeWallHeight(e, whProvider) : null;
    const item = {
      id: e.id,
      a: { x: e.a.x, y: e.a.y },
      b: { x: e.b.x, y: e.b.y },
      bounds: eb ? { left: eb.left, right: eb.right, top: eb.top, bottom: eb.bottom } : null,
      type: e.type,
      direction: e.direction ?? 0,
      sight: e.sight ?? 0,
      light: e.light ?? 0,
      darkness: e.darkness ?? 0,
      move: e.move ?? 0,
      sound: e.sound ?? 0,
      priority: e.priority ?? 0,
      threshold: e.threshold ? { ...e.threshold } : null,
      intersections
    };
    if (wh) {
      item.whBottom = wh.bottom;
      item.whTop = wh.top;
    }
    edges.push(item);
  }

  const d = scene.dimensions;
  const sr = d.sceneRect;
  const r = d.rect;
  return {
    sceneId: scene.id,
    levelId,
    maxR: d.maxR,
    width: d.width,
    height: d.height,
    sceneRect: { x: sr.x, y: sr.y, width: sr.width, height: sr.height },
    rect: { x: r.x, y: r.y, width: r.width, height: r.height },
    edges
  };
}

let _vdoorCacheKey = "";
let _vdoorCacheVal = false;

export function hasShowstopperVerticalSightDoor(scene, level = null, geomVer = null) {
  const ssMod = globalThis.game?.modules?.get?.("showstopper");
  if (!ssMod?.active) return false;
  if (ssMod.api?.doorLighting?.isEnabled?.() === false) return false;
  if (!scene) return false;
  const levelId = level?.id ?? null;
  const cacheKey = geomVer != null ? `${scene.id ?? ""}|${levelId ?? ""}|${geomVer}` : null;
  if (cacheKey && cacheKey === _vdoorCacheKey) return _vdoorCacheVal;
  let found = false;
  const checkWallDoc = (doc) => {
    if (!doc) return false;
    const door = Number(doc.door ?? 0);
    if (!(door > 0)) return false;
    const sight = doc.sight ?? 0;
    if (sight === 0) return false;
    const animType = doc.animation?.type;
    if (animType !== "ascend" && animType !== "descend") return false;
    if (levelId && doc.levels?.size > 0 && !doc.levels.has(levelId)) return false;
    return true;
  };
  const walls = scene.walls;
  if (walls && typeof walls[Symbol.iterator] === "function") {
    for (const w of walls) {
      if (checkWallDoc(w)) { found = true; break; }
    }
  }
  if (!found && level?.edges instanceof Map) {
    for (const e of level.edges.values()) {
      const doc = e?.object?.document ?? e?.object;
      if (doc && checkWallDoc(doc)) { found = true; break; }
    }
  }
  if (cacheKey) {
    _vdoorCacheKey = cacheKey;
    _vdoorCacheVal = found;
  }
  return found;
}

function canUseWorkerForLevel(scene, level, geomVer = null) {
  if (_workerFailed || typeof globalThis.Worker !== "function") return false;
  if (!scene || !level?.edges || !(level.edges instanceof Map)) return false;
  if (level.edges.size < MIN_EDGES_FOR_WORKER) return false;
  if (hasActiveSurfaceRegionsOnScene(scene, level)) return false;
  if (hasShowstopperVerticalSightDoor(scene, level, geomVer)) return false;
  if (globalThis.game?.modules?.get?.("levels")?.active) return false;
  const nativeGetEdges = globalThis.foundry?.canvas?.geometry?.edges?.CanvasEdges?.prototype?.getEdges;
  if (nativeGetEdges && level.edges.getEdges !== nativeGetEdges) return false;
  return true;
}

function isTokenVisionEligibleForWorker(token) {
  if (!token || token.destroyed || !token.id) return false;
  const vis = token.vision;
  if (!vis || !vis.active) return false;
  const data = vis.data;
  if (!data || data.disabled || vis.suppressed) return false;
  if (data.walls === false) return false;
  if ((data.angle ?? 360) !== 360) return false;
  if (vis.blinded?.darkness) return false;
  const CSP = globalThis.foundry?.canvas?.geometry?.ClockwiseSweepPolygon;
  if (CSP && typeof vis._getPolygonBackend === "function" && vis._getPolygonBackend() !== CSP) return false;
  return true;
}

function ensureWorker() {
  if (_worker || _workerFailed) return _worker;
  if (typeof globalThis.Worker !== "function") {
    _workerFailed = true;
    return null;
  }
  try {
    const url = new URL("./vision-worker.mjs", import.meta.url);
    const w = new Worker(url, { type: "module" });
    w.onmessage = handleWorkerMessage;
    w.onerror = (err) => {
      console.warn(`${MODULE_ID} | Vision Worker error, falling back to synchronous sweep:`, err?.message || err);
      _workerFailed = true;
      terminateWorker();
    };
    _worker = w;
    return w;
  } catch (err) {
    console.warn(`${MODULE_ID} | Failed to initialize Vision Worker:`, err?.message || err);
    _workerFailed = true;
    return null;
  }
}

function terminateWorker() {
  clearActiveWorkerApply();
  _tokenSlots.clear();
  _syncedSig = "";
  if (_worker) {
    try { _worker.terminate(); } catch {}
    _worker = null;
  }
}

function syncWorkerEdgesIfNeeded(scene, level, geomVer) {
  const w = ensureWorker();
  if (!w) return false;
  const sig = `${scene.id}|${level.id}|${geomVer}`;
  if (_syncedSig === sig) return true;
  const payload = serializeLevelEdgesForWorker(scene, level);
  if (!payload) return false;
  w.postMessage({ type: "sync", geomVer, ...payload });
  _syncedSig = sig;
  perfStats.visionWorkerSyncs++;
  return true;
}

function handleWorkerMessage(event) {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;
  const slot = _tokenSlots.get(msg.tokenId);
  if (!slot) return;

  if (msg.slot === "live") {
    slot.inFlightLive = false;
  }

  if (msg.type === "result" && msg.points instanceof Float64Array) {
    const entry = {
      sceneId: msg.sceneId,
      levelId: msg.levelId,
      geomVer: msg.geomVer,
      originX: msg.originX,
      originY: msg.originY,
      sig: msg.sig,
      points: msg.points,
      // Mark stale if animation already finished before this mid-animation result returned;
      // fresh live results are picked up synchronously inside the next Token#_onAnimationUpdate ticker frame
      // so vision, darkVisionOutline, and RenderFlags stay 100% atomic with zero single-frame flicker.
      applied: msg.slot === "live" && slot.lastFinishedMs > slot.lastLiveDispatchMs
    };
    if (msg.slot === "prefetch") {
      slot.prefetch = entry;
    } else {
      slot.live = entry;
    }
  }

  // Only re-dispatch coalesced live position if the cadence window has elapsed and animation is still active
  if (msg.slot === "live" && slot.pendingLive) {
    const next = slot.pendingLive;
    slot.pendingLive = null;
    const now = performance.now();
    if (slot.lastFinishedMs <= slot.lastLiveDispatchMs && (now - slot.lastLiveDispatchMs) >= LIVE_MIN_DISPATCH_MS) {
      dispatchWorkerCompute(next.tokenId, "live", next.scene, next.level, next.geomVer, next.origin, next.config, next.sig);
    }
  }
}

function dispatchWorkerCompute(tokenId, slotName, scene, level, geomVer, origin, config, sig) {
  if (!syncWorkerEdgesIfNeeded(scene, level, geomVer)) return false;
  const slot = getTokenSlot(tokenId);
  if (slotName === "live") {
    if (slot.inFlightLive) {
      slot.pendingLive = { tokenId, scene, level, geomVer, origin, config, sig };
      return true;
    }
    const now = performance.now();
    if ((now - slot.lastLiveDispatchMs) < LIVE_MIN_DISPATCH_MS) {
      slot.pendingLive = { tokenId, scene, level, geomVer, origin, config, sig };
      return true;
    }
    slot.inFlightLive = true;
    slot.lastLiveDispatchMs = now;
  }
  _worker.postMessage({
    type: "compute",
    reqId: _reqSeq++,
    tokenId,
    slot: slotName,
    sceneId: scene.id,
    levelId: level.id,
    geomVer,
    origin: Number.isFinite(origin.elevation)
      ? { x: Math.round(origin.x), y: Math.round(origin.y), elevation: origin.elevation }
      : { x: Math.round(origin.x), y: Math.round(origin.y) },
    config: {
      type: "sight",
      priority: config.priority ?? 0,
      externalRadius: config.externalRadius ?? 0,
      useThreshold: true,
      edgeDirectionMode: config.edgeDirectionMode ?? 0,
      edgeTypes: { wall: config.edgeTypes?.wall !== false }
    },
    sig
  });
  perfStats.visionWorkerDispatched++;
  return true;
}

/**
 * Called from `perf-cpu.mjs` inside `Token#initializeSources` during active token movement animation.
 *
 * Returns:
 *  - `"defer"`: worker is computing this mid-animation frame off-thread (skip sync sweep now)
 *  - `"ready"`: a fresh worker polygon already matches this exact point (let sync path hit 0.02ms cache)
 *  - `"sync"`: not eligible for worker; run standard synchronous `initializeSources()`
 */
export function coordinateAnimatedVisionWithWorker(token, animCtx, geomVer) {
  if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception) return "sync";
  if (!isTokenVisionEligibleForWorker(token)) return "sync";

  const vis = token.vision;
  const level = vis.level ?? globalThis.canvas?.level;
  const scene = level?.parent ?? globalThis.canvas?.scene;
  if (!canUseWorkerForLevel(scene, level)) return "sync";

  const context = animCtx?.context;
  const changed = animCtx?.changed;
  if (!context || !changed) return "sync";
  if (
    ("elevation" in changed) ||
    ("level" in changed) ||
    ("width" in changed) ||
    ("height" in changed) ||
    ("depth" in changed) ||
    ("rotation" in changed && token.hasLimitedSourceAngle)
  ) {
    return "sync";
  }

  const elev = Number.isFinite(vis.elevation)
    ? vis.elevation
    : (Number.isFinite(token.document?.elevation) ? token.document.elevation : 0);
  const config = {
    type: "sight",
    priority: vis.data.priority ?? 0,
    externalRadius: vis.data.externalRadius ?? 0,
    edgeDirectionMode: 0,
    edgeTypes: { wall: vis.data.walls !== false }
  };
  const sig = buildVisionConfigSig(config, config.externalRadius, config.priority, true, elev);
  const slot = getTokenSlot(token.id);

  // Speculatively prefetch the final cell endpoint once per animation context (`context.to`)
  // so when the token arrives at the destination cell, its LOS polygon is already waiting in cache!
  const to = context.to;
  let destOrigin = null;
  if (to && (Number.isFinite(to.x) || Number.isFinite(to.y))) {
    const from = context.from;
    const destX = Number.isFinite(to.x) ? to.x : (Number.isFinite(from?.x) ? from.x : (token.document?.x ?? token.x ?? 0));
    const destY = Number.isFinite(to.y) ? to.y : (Number.isFinite(from?.y) ? from.y : (token.document?.y ?? token.y ?? 0));
    const centerOffX = (Number(token.w) || 0) * 0.5;
    const centerOffY = (Number(token.h) || 0) * 0.5;
    destOrigin = { x: Math.round(destX + centerOffX), y: Math.round(destY + centerOffY), elevation: elev };
    if (!_prefetchedContexts.has(context)) {
      _prefetchedContexts.add(context);
      const prefKey = `${scene.id}|${level.id}|${geomVer}|${destOrigin.x},${destOrigin.y}|${sig}`;
      if (slot.lastPrefetchKey !== prefKey) {
        slot.lastPrefetchKey = prefKey;
        dispatchWorkerCompute(token.id, "prefetch", scene, level, geomVer, destOrigin, config, sig);
      }
    }
  }

  const rawCur = token.getCenterPoint?.() ?? {
    x: (token.document?.x ?? token.x ?? 0) + (Number(token.w) || 0) * 0.5,
    y: (token.document?.y ?? token.y ?? 0) + (Number(token.h) || 0) * 0.5
  };
  const curOrigin = { x: rawCur.x, y: rawCur.y, elevation: elev };
  const rx = Math.round(curOrigin.x);
  const ry = Math.round(curOrigin.y);

  const isEnd = !(context.duration > 0) || context.time >= context.duration;
  const isStart = !(context.time > 0);
  const matchesEntry = (e, maxDist = 2) => Boolean(
    e &&
    e.sceneId === scene.id &&
    e.levelId === level.id &&
    e.geomVer === geomVer &&
    e.sig === sig &&
    Math.hypot(e.originX - rx, e.originY - ry) <= maxDist
  );

  // If any PointDarknessSource exists on the scene, stay synchronous so PointVisionSource#initialize
  // immediately updates `#updateBlindedState()` as the token enters/leaves darkness mid-movement.
  const hasDarkness = (globalThis.canvas?.effects?.darknessSources?.size || 0) > 0;
  if (hasDarkness) return "sync";

  // Start frame of chained WASD step: avoid synchronous 3-4ms wall sweeps when continuing
  // near the existing vision origin (only run sync sweep on teleports > 64px or cold start).
  if (isStart && !isEnd) {
    const vx = Number(vis.x ?? vis.data?.x);
    const vy = Number(vis.y ?? vis.data?.y);
    const hasExistingLos = vis.los?.points?.length >= 6;
    const distFromVis = (Number.isFinite(vx) && Number.isFinite(vy)) ? Math.hypot(vx - rx, vy - ry) : Infinity;
    if (hasExistingLos && distFromVis <= 2) {
      return "defer";
    }
    if (matchesEntry(slot.prefetch, 0.5) || matchesEntry(slot.live, 0.5)) {
      return "ready";
    }
    if (hasExistingLos && distFromVis <= 64) {
      const live = slot.live;
      if (live && !live.applied && matchesEntry(live, 24)) {
        live.applied = true;
        _applyingTokenId = token.id;
        _applyingEntry = live;
        return "ready";
      }
      if (dispatchWorkerCompute(token.id, "live", scene, level, geomVer, curOrigin, config, sig)) {
        return "defer";
      }
    }
    return "sync";
  }

  // Final frame of animation step: require exact origin match (<= 0.5px) so final LOS
  // near thin/one-way walls or door corners always matches vanilla ClockwiseSweepPolygon.
  if (isEnd) {
    slot.pendingLive = null;
    slot.lastFinishedMs = performance.now();
    if (slot.live) slot.live.applied = true;
    if (matchesEntry(slot.prefetch, 0.5) || matchesEntry(slot.live, 0.5)) {
      return "ready";
    }
    return "sync";
  }

  // Mid-animation frame:
  // 1) Predict ~4ms ahead along current motion vector so the off-thread polygon lands within ~1-2px
  //    of the token's actual coordinates when applied on the next ticker frame.
  let liveTarget = curOrigin;
  if (destOrigin && context.duration > 0) {
    const remMs = Math.max(1, context.duration - context.time);
    const frac = Math.min(1, 4 / remMs);
    liveTarget = {
      x: curOrigin.x + (destOrigin.x - curOrigin.x) * frac,
      y: curOrigin.y + (destOrigin.y - curOrigin.y) * frac,
      elevation: elev
    };
  }
  if (!dispatchWorkerCompute(token.id, "live", scene, level, geomVer, liveTarget, config, sig)) {
    return "sync";
  }

  // 2) If a fresh off-thread live polygon is ready and close to current position, apply it RIGHT NOW
  //    inside Token#_onAnimationUpdate (PIXI Ticker priority 24, strictly before RenderFlags & render).
  const live = slot.live;
  if (live && !live.applied && matchesEntry(live, 24)) {
    live.applied = true;
    _applyingTokenId = token.id;
    _applyingEntry = live;
    return "ready";
  }

  return "defer";
}

function isDefaultUnboundedBBox(poly) {
  const bb = poly?.config?.boundingBox;
  if (!bb) return true;
  const dims = poly?.scene?.dimensions;
  const base = poly?.useInnerBounds ? dims?.sceneRect : dims?.rect;
  if (!base) return true;
  const x = Math.floor(base.x) - 1;
  const y = Math.floor(base.y) - 1;
  const w = Math.ceil(base.width) + 2;
  const h = Math.ceil(base.height) + 2;
  return bb.left === x && bb.top === y && bb.right === (x + w) && bb.bottom === (y + h);
}

function serializeResolvedEdgeTypes(poly) {
  const resolved = poly?._edgeTypes;
  if (resolved && typeof resolved === "object") {
    const fmt = (e) => (e ? `${e.mode ?? 0}:${e.priority ?? ""}` : "n");
    return `r|ib${fmt(resolved.innerBounds)}|ob${fmt(resolved.outerBounds)}|w${fmt(resolved.wall)}|s${fmt(resolved.source)}|u${poly.useInnerBounds ? 1 : 0}`;
  }
  const et = poly?.config?.edgeTypes;
  const srcEt = et?.source;
  const srcSig = srcEt === false
    ? "0"
    : (srcEt && typeof srcEt === "object" ? `${srcEt.mode ?? 1}:${srcEt.priority ?? ""}` : "1");
  const wallEt = et?.wall;
  const wallSig = wallEt === false
    ? "0"
    : (wallEt && typeof wallEt === "object" ? `${wallEt.mode ?? 1}:${wallEt.priority ?? ""}` : "1");
  return `c|w${wallSig}|d${et?.darkness === false ? 0 : 1}|l${et?.light === false ? 0 : 1}|ib${et?.innerBounds ? 1 : 0}|ob${et?.outerBounds === false ? 0 : 1}|s${srcSig}|u${poly?.useInnerBounds || poly?.config?.useInnerBounds ? 1 : 0}|id${poly?.config?.includeDarkness === false ? 0 : 1}`;
}

function findMatchingWorkerResult(poly) {
  const cfg = poly?.config;
  if (!cfg || cfg.type !== "sight") return null;
  if (cfg.hasLimitedAngle || cfg.hasLimitedRadius || (cfg.boundaryShapes && cfg.boundaryShapes.length > 0)) return null;
  if (hasActiveSurfaceRegionsOnScene(poly.scene, poly.level)) return null;
  if (!isDefaultUnboundedBBox(poly)) return null;
  if (cfg.includeDarkness === false || cfg.useInnerBounds) return null;
  const resolved = poly._edgeTypes;
  if (resolved) {
    if (resolved.wall?.mode !== 1 || resolved.wall?.priority !== -Infinity) return null;
    if (resolved.source?.mode !== 1 || resolved.source?.priority !== (cfg.priority ?? 0)) return null;
    const sr = poly.scene?.dimensions?.sceneRect;
    const ox0 = poly.origin?.x;
    const oy0 = poly.origin?.y;
    if (sr && Number.isFinite(ox0) && Number.isFinite(oy0)) {
      const insideScene = ox0 >= sr.x && ox0 <= (sr.x + sr.width) && oy0 >= sr.y && oy0 <= (sr.y + sr.height);
      const expectInner = insideScene ? 2 : 0;
      const expectOuter = insideScene ? 0 : 2;
      if (resolved.innerBounds?.mode !== expectInner || resolved.outerBounds?.mode !== expectOuter) return null;
    }
  } else {
    const et = cfg.edgeTypes;
    if (
      et?.wall === false ||
      (et?.wall && typeof et.wall === "object" && et.wall.mode !== 1) ||
      et?.darkness === false ||
      et?.light === false ||
      et?.source === false ||
      (et?.source && typeof et.source === "object" && (et.source.mode === 0 || (et.source.priority !== undefined && et.source.priority !== (cfg.priority ?? 0)))) ||
      et?.innerBounds !== undefined ||
      et?.outerBounds !== undefined
    ) {
      return null;
    }
  }

  const src = cfg.source;
  const tok = src?.object;
  if (!tok?.id) return null;

  const sceneId = poly.scene?.id;
  const levelId = poly.level?.id;
  if (hasShowstopperVerticalSightDoor(poly.scene, poly.level)) return null;
  const sig = buildVisionConfigSig(cfg, cfg.externalRadius, cfg.priority, Boolean(cfg.useThreshold), poly.origin?.elevation);

  // Fast path 1: currently applying a fresh live worker result for this exact token
  if (_applyingTokenId === tok.id && _applyingEntry) {
    const e = _applyingEntry;
    if (e.sceneId === sceneId && e.levelId === levelId && e.sig === sig) {
      return e;
    }
  }

  // Fast path 2: exact coordinate match from prefetched or live worker cache
  const slot = _tokenSlots.get(tok.id);
  if (!slot) return null;
  const ox = poly.origin?.x;
  const oy = poly.origin?.y;
  for (const cand of [slot.prefetch, slot.live]) {
    if (
      cand &&
      cand.sceneId === sceneId &&
      cand.levelId === levelId &&
      cand.sig === sig &&
      Math.abs(cand.originX - ox) <= 0.5 &&
      Math.abs(cand.originY - oy) <= 0.5
    ) {
      return cand;
    }
  }
  return null;
}

function pointInPolygonFlat(pts, x, y) {
  let inside = false;
  for (let i = 0, j = pts.length - 2; i < pts.length; j = i, i += 2) {
    const xi = pts[i];
    const yi = pts[i + 1];
    const xj = pts[j];
    const yj = pts[j + 1];
    if (((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)) {
      inside = !inside;
    }
  }
  return inside;
}

const SYNC_SWEEP_CACHE_MAX = 64;
const _syncSweepCache = new Map();
let _syncSweepGeomVer = -1;

export function buildSyncSweepCacheKey(poly, geomVer) {
  const cfg = poly?.config;
  if (!cfg || cfg.type !== "sight") return null;
  if (cfg.hasLimitedAngle || (cfg.boundaryShapes && cfg.boundaryShapes.length > 0)) return null;
  if (globalThis.game?.modules?.get?.("levels")?.active) return null;
  const nativeGetEdges = globalThis.foundry?.canvas?.geometry?.edges?.CanvasEdges?.prototype?.getEdges;
  if (nativeGetEdges && poly.level?.edges && poly.level.edges.getEdges !== nativeGetEdges) return null;
  if (hasActiveSurfaceRegionsOnScene(poly.scene, poly.level)) return null;
  if (hasShowstopperVerticalSightDoor(poly.scene, poly.level, geomVer)) return null;
  const et = cfg.edgeTypes;
  const resolved = poly._edgeTypes;
  if (resolved ? resolved.wall?.mode === 0 : et?.wall === false) return null;
  const ox = poly.origin?.x;
  const oy = poly.origin?.y;
  if (!Number.isFinite(ox) || !Number.isFinite(oy)) return null;
  const sceneId = poly.scene?.id;
  const levelId = poly.level?.id;
  if (!sceneId || !levelId) return null;
  const srcId = cfg.source?.object?.id ?? "";
  const bb = cfg.boundingBox;
  const bbSig = (bb && !isDefaultUnboundedBBox(poly))
    ? `|bb${Math.round(bb.left)},${Math.round(bb.top)},${Math.round(bb.right)},${Math.round(bb.bottom)}`
    : "";
  const etSig = serializeResolvedEdgeTypes(poly);
  const limR = cfg.hasLimitedRadius ? Math.round((Number(cfg.radius) || 0) * 4) : -1;
  const sig = buildVisionConfigSig(cfg, cfg.externalRadius, cfg.priority, Boolean(cfg.useThreshold), poly.origin?.elevation);
  return `${sceneId}|${levelId}|${geomVer}|${srcId}|${sig}|et:${etSig}|r${limR}${bbSig}|${Math.round(ox * 16)},${Math.round(oy * 16)}`;
}

export function installVisionWorkerPatch(getGeomVer) {
  if (_workerInstalled) return true;
  const CSP = globalThis.foundry?.canvas?.geometry?.ClockwiseSweepPolygon;
  if (!CSP?.prototype?._compute) return false;

  const reg = wrapPathMethod("foundry.canvas.geometry.ClockwiseSweepPolygon.prototype._compute", function (wrapped) {
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception || globalThis.CONFIG?.debug?.polygons) return wrapped();
    const curGeomVer = getGeomVer();
    const hit = findMatchingWorkerResult(this);
    if (hit && hit.geomVer === curGeomVer) {
      // Never mutate `this.origin`: Foundry's `applyConstraint(Circle(x, y, radius))` checks strict
      // `constraint.x === this.origin.x && constraint.y === this.origin.y` to set `poly.config.radius`.
      // Also avoid `this.contains()` because `this.bounds` is still undefined inside `_compute()`.
      if (this.origin && !pointInPolygonFlat(hit.points, this.origin.x, this.origin.y)) {
        return wrapped();
      }
      this.points = Array.from(hit.points);
      this.rays = [];
      this.vertices?.clear?.();
      this.edges?.clear?.();
      perfStats.visionWorkerHits++;
      return;
    }

    // Short-lived exact-origin cache for repeated synchronous sight sweeps on dense scenes
    // (e.g. vision-5e invoking ClockwiseSweepPolygon._compute twice for the same origin in 1 frame).
    if (_syncSweepGeomVer !== curGeomVer) {
      _syncSweepCache.clear();
      _syncSweepGeomVer = curGeomVer;
    }
    const syncKey = buildSyncSweepCacheKey(this, curGeomVer);
    if (syncKey) {
      const cachedPts = _syncSweepCache.get(syncKey);
      if (cachedPts && (!this.origin || pointInPolygonFlat(cachedPts, this.origin.x, this.origin.y))) {
        _syncSweepCache.delete(syncKey);
        _syncSweepCache.set(syncKey, cachedPts);
        this.points = Array.from(cachedPts);
        this.rays = [];
        this.vertices?.clear?.();
        this.edges?.clear?.();
        perfStats.syncSweepCacheHits++;
        return;
      }
    }

    const res = wrapped();
    if (syncKey && (this.level?.edges?.size ?? 0) >= MIN_EDGES_FOR_WORKER && this.points?.length >= 6) {
      if (_syncSweepCache.size >= SYNC_SWEEP_CACHE_MAX) {
        _syncSweepCache.delete(_syncSweepCache.keys().next().value);
      }
      _syncSweepCache.set(syncKey, Float64Array.from(this.points));
    }
    return res;
  }, { key: "cpu:visionWorkerCompute", type: "MIXED", perfMode: "FAST" });

  if (reg) {
    _workerInstalled = true;
    return true;
  }
  return false;
}

let _prewarmTimer = null;

export function prewarmVisionWorkerForCanvas(getGeomVer) {
  if (_prewarmTimer !== null) {
    clearTimeout(_prewarmTimer);
    _prewarmTimer = null;
  }
  const run = () => {
    _prewarmTimer = null;
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception) return;
    if (!globalThis.canvas?.ready) return;
    const scene = globalThis.canvas.scene;
    const level = globalThis.canvas.level;
    if (!canUseWorkerForLevel(scene, level)) return;
    syncWorkerEdgesIfNeeded(scene, level, getGeomVer());
  };
  _prewarmTimer = setTimeout(() => {
    if (typeof globalThis.requestIdleCallback === "function") {
      globalThis.requestIdleCallback(run, { timeout: 500 });
    } else {
      run();
    }
  }, 350);
}

export function invalidateVisionWorkerState() {
  _syncedSig = "";
  _vdoorCacheKey = "";
  _vdoorCacheVal = false;
  _syncSweepCache.clear();
  _syncSweepGeomVer = -1;
  clearActiveWorkerApply();
  for (const slot of _tokenSlots.values()) {
    slot.live = null;
    slot.prefetch = null;
    slot.pendingLive = null;
    slot.lastPrefetchKey = "";
  }
}

export function teardownVisionWorker() {
  if (_prewarmTimer !== null) {
    clearTimeout(_prewarmTimer);
    _prewarmTimer = null;
  }
  terminateWorker();
}

export function _resetVisionWorkerForTests() {
  teardownVisionWorker();
  _workerInstalled = false;
  _workerFailed = false;
  _syncSweepCache.clear();
  _syncSweepGeomVer = -1;
}
