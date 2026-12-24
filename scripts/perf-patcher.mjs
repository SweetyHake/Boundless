import { MODULE_ID } from "./utils.mjs";
import {
  activePatches,
  resolveFoundryClass,
  resolveTargetPath,
  registerWrapper,
  registerFoundryWrapper,
  unregisterWrapper,
  ignoreWrapperConflicts,
  hasActiveWrapper
} from "./wrapper.mjs";

/**
 * Shared performance configuration, live stats registry, and wrapper helpers
 * for the Boundless Performance Engine (Foundry VTT v14+).
 *
 * All Foundry/system/module method wrapping delegates strictly to `./wrapper.mjs`
 * (`libWrapper.register`) without monkey-patch fallbacks.
 */

export {
  activePatches,
  resolveFoundryClass,
  resolveTargetPath,
  registerWrapper,
  registerFoundryWrapper,
  unregisterWrapper,
  ignoreWrapperConflicts,
  hasActiveWrapper
};

const DIRECT_WRAPPED = new WeakMap();

export const PERF_CONFIG = {
  // Master switch
  perfEnabled: true,

  // GPU Render Engine
  perfTokenUiBatching: true,
  perfWallSprites: true,
  perfControlIconCache: true,
  perfLightingScale: "auto", // "auto" | "full" | "balanced" | "performance"
  perfAntiAliasing: "auto", // "auto" | "smaa" | "fxaa"
  perfDisableUiBlur: false,
  perfVideoCulling: true,

  // CPU & Perception Engine
  perfCpuPerception: true,
  perfDragCoalesce: true,
  perfFogOcclusionThrottle: true,
  perfEnrichCache: true,
  perfPanDeferHover: true,

  // Sheet & Chat & UI Engine
  perfSheetRenderMerge: true,
  perfSheetDeferMinimized: true,
  perfLazyChat: true,
  perfLazyChatKeep: 30,
  perfLazyChatLoadOnScroll: true,
  perfDragResize: true,

  // Asset Upload Optimizer
  perfWebpUpload: false,
  perfWebpQuality: 90,
  perfWebpMinSizeKb: 100,
  perfWebpMaxDimension: 0,

  // Standard Scene Auto-Optimizer
  perfAutoCulling: true,
  perfVramCleanup: true,
  perfIdleLevelPrewarm: true
};

export const perfStats = {
  // GPU
  tokenBatchedFrames: 0,
  tokenCulledUi: 0,
  tokenBarsCached: 0,
  tokenEffectsCached: 0,
  wallSpritesUpdated: 0,
  wallsBatchedFrames: 0,
  wallsCulledRender: 0,
  cursorsCulledRender: 0,
  sequencerEmptySkipped: 0,
  controlIconsBatched: 0,
  videoPaused: 0,
  videoResumed: 0,
  videoBudgetPaused: 0,
  videoPoolSharedHits: 0,
  videoPoolEntries: 0,
  videoUpdatesRun: 0,
  videoUpdatesThrottled: 0,
  videoUpdatesDeferred: 0,
  videoCanPlayDeferred: 0,
  videoThumbCacheHits: 0,
  interfaceVoidFilterSkipped: 0,

  // CPU
  fogCommitted: 0,
  fogSkipped: 0,
  fogTrailing: 0,
  fogGuardCommitted: 0,
  fogSaveFlushed: 0,
  occlusionRun: 0,
  occlusionSkipped: 0,
  occlusionTrailing: 0,
  occObjRun: 0,
  occObjSkipped: 0,
  occObjTrailing: 0,
  occlusionGuardSkipped: 0,
  animPerceptionSkipped: 0,
  flagsDeduped: 0,
  visPointsHits: 0,
  visPointsMisses: 0,
  visibilityDiffSkipped: 0,
  tokenStateBroadcastSkipped: 0,
  animSourcesRun: 0,
  animSourcesSkipped: 0,
  animSourcesFlushed: 0,
  offscreenTokenAnimSkipped: 0,
  offscreenVisDeferred: 0,
  sweepSkipped: 0,
  lightSourcesRefreshSkipped: 0,
  fastSweepEdgesRuns: 0,
  actorItemsPrepSkipped: 0,
  visionWorkerSyncs: 0,
  visionWorkerDispatched: 0,
  visionWorkerHits: 0,
  syncSweepCacheHits: 0,
  doorVisAnimSkipped: 0,
  cellVisHits: 0,
  cellVisMisses: 0,
  cellFogHits: 0,
  cellFogMisses: 0,
  geomCacheHits: 0,
  enrichHits: 0,
  enrichMisses: 0,
  dragDestRun: 0,
  dragDestSkipped: 0,
  dragDestFlushed: 0,
  measureHits: 0,
  measureRuns: 0,
  panHoverDeferred: 0,
  healthEstimateSkipped: 0,
  fxmasterSkipped: 0,
  fxmasterCrashPrevented: 0,
  rollParseFastHits: 0,
  actorRollDataHits: 0,
  compatWarningsDeduped: 0,
  startupItemsDeferred: 0,
  startupItemsFlushed: 0,
  sceneResetsScoped: 0,
  controlVisionCoalesced: 0,
  inactiveTokenResetsSkipped: 0,
  actorDeltaPreparesSkipped: 0,
  dragCloneDeltaReused: 0,

  // UI & Sheets & Chat & Uploads
  sheetRendersMerged: 0,
  sheetRendersDeferred: 0,
  sheetHiddenTabsDeferred: 0,
  closedSheetsReleased: 0,
  uiWidgetRendersMerged: 0,
  chatMessagesUnloaded: 0,
  chatMessagesRestored: 0,
  webpUploadsConverted: 0,
  webpBytesSaved: 0,

  // Auto-optimizer (standard scenes)
  autoCulledTiles: 0,
  autoCulledDrawings: 0,
  autoCulledTokenMeshes: 0,
  autoCulledLights: 0,
  autoCulledLightMeshes: 0,
  autoCulledLightAnims: 0,
  autoThrottledLightAnims: 0,
  autoCulledTransformsSkipped: 0,
  autoCulledDoors: 0,
  autoCulledSounds: 0,
  autoCulledAuxSprites: 0,
  vramTexturesDisposed: 0,
  vramBytesFreed: 0,
  standardLevelsPrewarmed: 0,
  tileTexturesPrewarmed: 0,
  visionShadersPrewarmed: 0,
  dsnDiceWarmed: 0,
  depthMaskMarkedDirty: 0
};

export function resetPerfStats() {
  for (const k of Object.keys(perfStats)) perfStats[k] = 0;
}

export function isPrimePerfActive() {
  return Boolean(globalThis.game?.modules?.get?.("fvtt-perf-optim")?.active);
}

export function isAgPerfCoreActive() {
  return Boolean(globalThis.game?.modules?.get?.("ag-perf-core")?.active);
}

export function isEmpyreaApiActive() {
  return Boolean(globalThis.game?.modules?.get?.("empyrea-api")?.active);
}

export function isAgPerfCoreIdleFpsActive() {
  if (!isAgPerfCoreActive()) return false;
  try {
    return Boolean(globalThis.game?.settings?.get?.("ag-perf-core", "idleFpsLimiter"));
  } catch {
    return false;
  }
}

export function isChatlogPruneActive() {
  if (!globalThis.game?.modules?.get?.("chatlog-prune")?.active) return false;
  try {
    return globalThis.game?.settings?.get?.("chatlog-prune", "enabled") !== false;
  } catch {
    return true;
  }
}

function makeDirectWrapper(prev, wrapperFn) {
  // Async wrappers may invoke `wrapped()` after an `await`, where shared `curThis` would already be restored
  if (wrapperFn?.constructor?.name === "AsyncFunction") {
    return function (...args) {
      return wrapperFn.call(this, prev.bind(this), ...args);
    };
  }
  let curThis;
  const boundWrapped = function (a, b, c, d) {
    switch (arguments.length) {
      case 0: return prev.call(curThis);
      case 1: return prev.call(curThis, a);
      case 2: return prev.call(curThis, a, b);
      case 3: return prev.call(curThis, a, b, c);
      case 4: return prev.call(curThis, a, b, c, d);
      default: return prev.apply(curThis, arguments);
    }
  };
  return function (a, b, c, d) {
    const prevThis = curThis;
    curThis = this;
    try {
      switch (arguments.length) {
        case 0: return wrapperFn.call(this, boundWrapped);
        case 1: return wrapperFn.call(this, boundWrapped, a);
        case 2: return wrapperFn.call(this, boundWrapped, a, b);
        case 3: return wrapperFn.call(this, boundWrapped, a, b, c);
        case 4: return wrapperFn.call(this, boundWrapped, a, b, c, d);
        default: {
          const arr = new Array(arguments.length + 1);
          arr[0] = boundWrapped;
          for (let i = 0; i < arguments.length; i++) arr[i + 1] = arguments[i];
          return wrapperFn.apply(this, arr);
        }
      }
    } finally {
      curThis = prevThis;
    }
  };
}

/**
 * Safely wrap a prototype or static method on a Foundry class strictly via `libWrapper`.
 * @param {string} className
 * @param {string} method
 * @param {Function} wrapperFn  Receives `(wrapped, ...args)` with `this` bound.
 * @param {{ type?: "MIXED"|"WRAPPER"|"LISTENER", key?: string, priority?: number, perfMode?: "AUTO"|"FAST"|"NORMAL", staticOnly?: boolean, protoOnly?: boolean, ignoreConflictsWith?: string|string[] }} [opts]
 * @returns {{ original: Function, fullPath: string, key: string, type: string, viaLibWrapper: true, unregister: () => boolean } | null}
 */
export function wrapFoundryMethod(className, method, wrapperFn, opts = {}) {
  return registerFoundryWrapper(className, method, wrapperFn, opts);
}

/**
 * @deprecated Retained only for legacy unit-test compatibility. Production code
 * must use `registerWrapper` / `registerFoundryWrapper` (`libWrapper`) exclusively.
 */
export function wrapTargetMethod(targetObj, method, label, wrapperFn) {
  if (!targetObj || typeof targetObj[method] !== "function") return null;
  let wrappedSet = DIRECT_WRAPPED.get(targetObj);
  if (!wrappedSet) {
    wrappedSet = new Set();
    DIRECT_WRAPPED.set(targetObj, wrappedSet);
  }
  const dedupKey = label ? `${method}::${label}` : method;
  if (wrappedSet.has(dedupKey)) return { original: targetObj[method], fullPath: label };
  wrappedSet.add(dedupKey);

  const prev = targetObj[method];
  targetObj[method] = makeDirectWrapper(prev, wrapperFn);
  activePatches.set(label, { via: "direct", active: true });
  return { original: prev, fullPath: label };
}

/**
 * Safely wrap any globally reachable Foundry/system/module method path strictly via `libWrapper`.
 * @param {string} fullPath
 * @param {Function} wrapperFn
 * @param {{ type?: "MIXED"|"WRAPPER"|"LISTENER", key?: string, priority?: number, perfMode?: "AUTO"|"FAST"|"NORMAL", ignoreConflictsWith?: string|string[] }} [opts]
 * @returns {{ fullPath: string, key: string, type: string, viaLibWrapper: true, unregister: () => boolean } | null}
 */
export function wrapPathMethod(fullPath, wrapperFn, opts = {}) {
  return registerWrapper(fullPath, wrapperFn, opts);
}

export function unregisterPathMethod(fullPath, slotKey) {
  return unregisterWrapper(fullPath, slotKey);
}

export function getPerfStatus() {
  return {
    enabled: PERF_CONFIG.perfEnabled,
    conflicts: {
      primePerformance: isPrimePerfActive(),
      agPerfCore: isAgPerfCoreActive(),
      chatlogPrune: isChatlogPruneActive()
    },
    config: { ...PERF_CONFIG },
    patches: Object.fromEntries(activePatches.entries()),
    stats: { ...perfStats }
  };
}
