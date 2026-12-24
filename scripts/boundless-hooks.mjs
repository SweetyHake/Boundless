import { installLazyTokenLayerPatch } from "./token-streamer.mjs";
import { installGlobalSelectionPatches } from "./boundless-selection.mjs";
import { PERF_CONFIG } from "./perf-patcher.mjs";
import { installGpuPerfEngine, refreshGpuPerfSettings } from "./perf-gpu.mjs";
import { installCpuPerfEngine, installThirdPartyHookFilters, resetCpuCaches, installDeferredStartupItemDerived, flushDeferredWorldItemsSync, installStartupBootMicroCaches, teardownStartupBootMicroCaches } from "./perf-cpu.mjs";
import { installAutoPerfEngine, updateStandardSceneCulling, restoreAllStandardCulling, cancelAutoPerfTimers, syncTextureLoaderCacheTtl } from "./perf-auto.mjs";
import { installSheetPerfEngine, refreshSheetPerfSettings } from "./perf-sheets.mjs";
import { installLazyChatEngine, refreshLazyChatSettings } from "./perf-chat.mjs";
import { installUiPerfEngine, refreshUiPerfSettings } from "./perf-ui.mjs";
import { installWebpUploadEngine } from "./perf-webp-upload.mjs";
import {
  installWorldOptimizerUi,
  openWorldOptimizer,
  installAutoUnpackEngine,
  installActivityTracker,
  scheduleAutoArchiveCheck,
  SETTING_AUTO_CONFIG,
  SETTING_ACTIVITY_MAP,
  DEFAULT_AUTOMATION_CONFIG
} from "./world-optimizer.mjs";
import { MAX_LOS_RADIUS_PX } from "./boundless-lighting.mjs";
import { MODULE_ID } from "./utils.mjs";
import { registerWrapper } from "./wrapper.mjs";

let losPatchInstalled = false;
export function installLosHorizonPatch() {
  if (losPatchInstalled) return;
  const PVS = foundry.canvas?.sources?.PointVisionSource;
  if (!PVS?.prototype?._getPolygonConfiguration) return;
  const reg = registerWrapper(
    "foundry.canvas.sources.PointVisionSource.prototype._getPolygonConfiguration",
    function (wrapped, ...args) {
      const cfg = wrapped(...args);
      const megaCfg = globalThis.canvas?.scene?.flags?.[MODULE_ID];
      const lvlCfg = globalThis.canvas?.level?.flags?.[MODULE_ID];
      const activeForLevel = (globalThis.canvas?.ready && !globalThis.Boundless?._mounting)
        ? Boolean(globalThis.Boundless?.active)
        : Boolean(
            globalThis.Boundless?.active
            || lvlCfg?.enabled === true
            || (megaCfg?.enabled && lvlCfg?.enabled !== false)
          );
      if (activeForLevel) {
        const gridScaledMaxLos = Math.max(MAX_LOS_RADIUS_PX, Math.round(45 * (globalThis.canvas?.grid?.size || 100)));
        const maxLos = lvlCfg?.maxLosPx || megaCfg?.maxLosPx || gridScaledMaxLos;
        if (cfg.radius > maxLos) cfg.radius = maxLos;
      }
      return cfg;
    },
    { key: "core:losHorizon", type: "WRAPPER" }
  );
  if (reg) losPatchInstalled = true;
}

export function installBulkSelectionPatch(controller) {
  installGlobalSelectionPatches(controller, PERF_CONFIG);
}

/**
 * Prevent Foundry v14's `PrimaryCanvasGroup#_onMouseMove` (`#updateHoveredObjects`) from triggering
 * synchronous `gl.readPixels()` alpha-map extraction (`TextureLoader.getTextureAlphaData`, 10-30ms GPU stalls)
 * on every Boundless pyramid tile / static prop (which all carry a default `_hoverFadeState` class field even when `hoverFade = false`)
 * and while the camera is actively zooming/panning.
 */
let hoverFadeHitTestPatchInstalled = false;
let _inHoverFadeHitTest = false;
export function installHoverFadeHitTestPatch(controller) {
  if (hoverFadeHitTestPatchInstalled) return;
  const PCG = foundry.canvas?.groups?.PrimaryCanvasGroup;
  const PSM = foundry.canvas?.primary?.PrimarySpriteMesh;
  if (!PCG?.prototype?._onMouseMove || !PSM?.prototype?.containsCanvasPoint) return;

  let _hasActiveHoverFade = false;
  const regMove = registerWrapper(
    "foundry.canvas.groups.PrimaryCanvasGroup.prototype._onMouseMove",
    function (wrapped, currentPos, hasMouseMoved, ...rest) {
      if (!controller?.active && !PERF_CONFIG.perfEnabled) {
        return wrapped(currentPos, hasMouseMoved, ...rest);
      }
      // Fast O(1) early-exit when no hoverFade is currently active and pointer is either outside visible/explored
      // area or no elevated hoverFade objects exist above baseElev (avoids quadtree queries on every 1000Hz pointermove!)
      if (!_hasActiveHoverFade && !canvas.activeLayer?.hover) {
        if (!(canvas.mousePositionVisible || canvas.mousePositionExplored)) return;
        if (currentPos && Number.isFinite(currentPos.x) && Number.isFinite(currentPos.y)) {
          const objs = this.objects;
          const baseElev = Number.isFinite(canvas.level?.elevation?.base)
            ? canvas.level.elevation.base
            : (Number.isFinite(canvas.level?.elevation?.bottom) ? canvas.level.elevation.bottom : 0);
          let anyElevatedCandidate = false;
          if (objs?.length) {
            for (let i = 0; i < objs.length; i++) {
              const o = objs[i];
              if (!o || o.destroyed || !o.visible || !o.renderable || !o.hoverFade) continue;
              if ((o.elevation ?? 0) > baseElev) {
                const cb = o.canvasBounds;
                if (!cb || (currentPos.x >= cb.x && currentPos.x <= cb.x + cb.width && currentPos.y >= cb.y && currentPos.y <= cb.y + cb.height)) {
                  anyElevatedCandidate = true;
                  break;
                }
              }
            }
          }
          if (!anyElevatedCandidate) return;
        }
      }
      _inHoverFadeHitTest = true;
      try {
        const res = wrapped(currentPos, hasMouseMoved, ...rest);
        let active = false;
        const objs = this.objects;
        if (objs?.length) {
          for (let i = 0; i < objs.length; i++) {
            const hfs = objs[i]?._hoverFadeState;
            if (hfs && (hfs.hovered || hfs.fading || hfs.faded || hfs.occlusion > 0)) {
              active = true;
              break;
            }
          }
        }
        _hasActiveHoverFade = active;
        return res;
      } finally {
        _inHoverFadeHitTest = false;
      }
    },
    { key: "core:hoverFadeMouseMove", type: "MIXED", perfMode: "FAST" }
  );

  const regContains = registerWrapper(
    "foundry.canvas.primary.PrimarySpriteMesh.prototype.containsCanvasPoint",
    function (wrapped, ...args) {
      if (_inHoverFadeHitTest) {
        if (controller?.active && this._boundlessMesh) {
          if (!this.hoverFade && !this.occlusionMode) return false;
          if (this._boundlessTile && !this.hoverFade) return false;
          if (controller.isActivelyMoving()) return false;
        } else if (PERF_CONFIG.perfEnabled) {
          // On standard scenes, skip synchronous gl.readPixels() alpha-map stall only for non-hoverFade, non-occludable
          // scene background meshes (SORT_LAYERS.SCENE), preserving opaque native tiles that block hoverFade to lower roofs.
          const sceneSortLayer = PCG.SORT_LAYERS?.SCENE ?? 0;
          const baseElev = Number.isFinite(canvas?.level?.elevation?.base)
            ? canvas.level.elevation.base
            : (Number.isFinite(canvas?.level?.elevation?.bottom) ? canvas.level.elevation.bottom : 0);
          const hoverObj = canvas?.activeLayer?.hover;
          const hoverElev = Number(hoverObj?.document?.elevation ?? hoverObj?.elevation);
          const hoverBelowBase = Number.isFinite(hoverElev) && hoverElev < baseElev;
          if (!hoverBelowBase && !this.hoverFade && !this.occlusionMode && (this.sortLayer ?? 0) <= sceneSortLayer && (this.elevation ?? 0) <= baseElev) return false;
        }
      }
      return wrapped(...args);
    },
    { key: "core:hoverFadeContainsPoint", type: "MIXED", perfMode: "FAST" }
  );

  if (regMove && regContains) {
    hoverFadeHitTestPatchInstalled = true;
  } else {
    regMove?.unregister?.();
    regContains?.unregister?.();
  }
}

export function syncPerfConfigFromSettings() {
  if (!game.settings?.get) return;
  const read = (k, def) => {
    try { return game.settings.get(MODULE_ID, k); } catch { return def; }
  };
  const master = Boolean(read("perfEnabled", true));
  const tokUi = Boolean(read("perfTokenUiBatching", true));
  const wallsIcons = Boolean(read("perfWallSprites", true));
  const cpu = Boolean(read("perfCpuPerception", true));
  const auto = Boolean(read("perfAutoCulling", true));

  PERF_CONFIG.perfEnabled = master;
  PERF_CONFIG.perfTokenUiBatching = tokUi;
  PERF_CONFIG.perfWallSprites = wallsIcons;
  PERF_CONFIG.perfControlIconCache = wallsIcons;
  PERF_CONFIG.perfLightingScale = String(read("perfLightingScale", "auto") || "auto");
  PERF_CONFIG.perfAntiAliasing = String(read("perfAntiAliasing", "auto") || "auto");
  PERF_CONFIG.perfDisableUiBlur = Boolean(read("perfDisableUiBlur", false));
  PERF_CONFIG.perfCpuPerception = cpu;
  PERF_CONFIG.perfDragCoalesce = cpu;
  PERF_CONFIG.perfFogOcclusionThrottle = cpu;
  PERF_CONFIG.perfEnrichCache = cpu;
  PERF_CONFIG.perfPanDeferHover = cpu;
  PERF_CONFIG.perfSheetRenderMerge = Boolean(read("perfSheetRenderMerge", true));
  PERF_CONFIG.perfLazyChat = Boolean(read("perfLazyChat", true));
  PERF_CONFIG.perfDragResize = Boolean(read("perfDragResize", true));
  PERF_CONFIG.perfWebpUpload = Boolean(read("perfWebpUpload", false));
  PERF_CONFIG.perfAutoCulling = auto;
  PERF_CONFIG.perfVramCleanup = auto;
  PERF_CONFIG.perfIdleLevelPrewarm = auto;
}

export function registerBoundlessHooks(controller) {
  Hooks.once("init", () => {
    if (game.settings?.register) {
      const onPerfChange = () => {
        syncPerfConfigFromSettings();
        if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfCpuPerception) {
          flushDeferredWorldItemsSync();
        }
        resetCpuCaches({ flushPending: true });
        refreshGpuPerfSettings();
        refreshSheetPerfSettings();
        refreshLazyChatSettings();
        refreshUiPerfSettings();
        syncTextureLoaderCacheTtl();
        if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfIdleLevelPrewarm) {
          controller._cancelIdleLevelPrewarm?.();
        }
        if (PERF_CONFIG.perfEnabled && PERF_CONFIG.perfAutoCulling) {
          updateStandardSceneCulling();
        } else {
          cancelAutoPerfTimers();
          restoreAllStandardCulling();
        }
      };

      game.settings.register(MODULE_ID, "perfEnabled", {
        name: "BOUNDLESS.Perf.Enabled",
        hint: "BOUNDLESS.Perf.EnabledHint",
        scope: "client",
        config: true,
        type: Boolean,
        default: true,
        onChange: onPerfChange
      });
      game.settings.register(MODULE_ID, "perfTokenUiBatching", {
        name: "BOUNDLESS.Perf.TokenUi",
        hint: "BOUNDLESS.Perf.TokenUiHint",
        scope: "client",
        config: true,
        type: Boolean,
        default: true,
        onChange: onPerfChange
      });
      game.settings.register(MODULE_ID, "perfWallSprites", {
        name: "BOUNDLESS.Perf.WallsAndIcons",
        hint: "BOUNDLESS.Perf.WallsAndIconsHint",
        scope: "client",
        config: true,
        type: Boolean,
        default: true,
        onChange: onPerfChange
      });
      game.settings.register(MODULE_ID, "perfLightingScale", {
        name: "BOUNDLESS.Perf.LightingScale",
        hint: "BOUNDLESS.Perf.LightingScaleHint",
        scope: "client",
        config: true,
        type: String,
        choices: {
          auto: "BOUNDLESS.Perf.LightingScaleAuto",
          full: "BOUNDLESS.Perf.LightingScaleFull",
          balanced: "BOUNDLESS.Perf.LightingScaleBalanced",
          performance: "BOUNDLESS.Perf.LightingScalePerformance"
        },
        default: "auto",
        onChange: onPerfChange
      });
      game.settings.register(MODULE_ID, "perfAntiAliasing", {
        name: "BOUNDLESS.Perf.AntiAliasing",
        hint: "BOUNDLESS.Perf.AntiAliasingHint",
        scope: "client",
        config: true,
        type: String,
        choices: {
          auto: "BOUNDLESS.Perf.AntiAliasingAuto",
          smaa: "BOUNDLESS.Perf.AntiAliasingSmaa",
          fxaa: "BOUNDLESS.Perf.AntiAliasingFxaa"
        },
        default: "auto",
        onChange: onPerfChange
      });
      game.settings.register(MODULE_ID, "perfCpuPerception", {
        name: "BOUNDLESS.Perf.CpuPerception",
        hint: "BOUNDLESS.Perf.CpuPerceptionHint",
        scope: "client",
        config: true,
        type: Boolean,
        default: true,
        onChange: onPerfChange
      });
      game.settings.register(MODULE_ID, "perfAutoCulling", {
        name: "BOUNDLESS.Perf.AutoScene",
        hint: "BOUNDLESS.Perf.AutoSceneHint",
        scope: "client",
        config: true,
        type: Boolean,
        default: true,
        onChange: onPerfChange
      });
      game.settings.register(MODULE_ID, "perfDisableUiBlur", {
        name: "BOUNDLESS.Perf.DisableUiBlur",
        hint: "BOUNDLESS.Perf.DisableUiBlurHint",
        scope: "client",
        config: true,
        type: Boolean,
        default: false,
        onChange: onPerfChange
      });
      game.settings.register(MODULE_ID, "perfSheetRenderMerge", {
        name: "BOUNDLESS.Perf.SheetRenderMerge",
        hint: "BOUNDLESS.Perf.SheetRenderMergeHint",
        scope: "client",
        config: true,
        type: Boolean,
        default: true,
        onChange: onPerfChange
      });
      game.settings.register(MODULE_ID, "perfLazyChat", {
        name: "BOUNDLESS.Perf.LazyChat",
        hint: "BOUNDLESS.Perf.LazyChatHint",
        scope: "client",
        config: true,
        type: Boolean,
        default: true,
        onChange: onPerfChange
      });
      game.settings.register(MODULE_ID, "perfDragResize", {
        name: "BOUNDLESS.Perf.DragResize",
        hint: "BOUNDLESS.Perf.DragResizeHint",
        scope: "client",
        config: true,
        type: Boolean,
        default: true,
        onChange: onPerfChange
      });
      game.settings.register(MODULE_ID, "perfWebpUpload", {
        name: "BOUNDLESS.Perf.WebpUpload",
        hint: "BOUNDLESS.Perf.WebpUploadHint",
        scope: "client",
        config: true,
        type: Boolean,
        default: false,
        onChange: onPerfChange
      });
      game.settings.register(MODULE_ID, "vramProfile", {
        name: "BOUNDLESS.Settings.VramProfile",
        hint: "BOUNDLESS.Settings.VramProfileHint",
        scope: "client",
        config: true,
        type: String,
        choices: {
          auto: "BOUNDLESS.Settings.VramAuto",
          low: "BOUNDLESS.Settings.VramLow",
          balanced: "BOUNDLESS.Settings.VramBalanced",
          high: "BOUNDLESS.Settings.VramHigh",
          ultra: "BOUNDLESS.Settings.VramUltra"
        },
        default: "auto",
        onChange: (value) => controller.applyVramProfile(value)
      });
      game.settings.register(MODULE_ID, SETTING_AUTO_CONFIG, {
        scope: "world",
        config: false,
        type: Object,
        default: { ...DEFAULT_AUTOMATION_CONFIG, autoPackTypes: { ...DEFAULT_AUTOMATION_CONFIG.autoPackTypes } }
      });
      game.settings.register(MODULE_ID, SETTING_ACTIVITY_MAP, {
        scope: "world",
        config: false,
        type: Object,
        default: {}
      });
    }
    syncPerfConfigFromSettings();
    controller.applyVramProfile();
    installStartupBootMicroCaches();
    installDeferredStartupItemDerived();
    installThirdPartyHookFilters();
  });

  Hooks.once("setup", () => {
    teardownStartupBootMicroCaches();
    syncPerfConfigFromSettings();
    if (!game.settings?.get?.("core", "noCanvas")) {
      installLosHorizonPatch();
      installLazyTokenLayerPatch();
      installBulkSelectionPatch(controller);
      installHoverFadeHitTestPatch(controller);
    }
    installGpuPerfEngine();
    installCpuPerfEngine();
    installAutoPerfEngine(controller);
    installSheetPerfEngine();
    installLazyChatEngine();
    installUiPerfEngine();
    installWebpUploadEngine();
    installWorldOptimizerUi();
    installAutoUnpackEngine();
    installActivityTracker();
    if (controller) controller.openWorldOptimizer = openWorldOptimizer;
  });

  Hooks.once("ready", () => {
    const mod = game.modules?.get?.(MODULE_ID);
    if (mod) mod.api = controller;
    controller._ensureSocket();
    scheduleAutoArchiveCheck();
  });

  Hooks.on("canvasReady", (c) => {
    controller.mount(c.scene);
  });

  Hooks.on("updateScene", (scene, changes, _opts, userId) => {
    controller.onSceneUpdate(scene, changes, userId);
  });

  Hooks.on("updateLevel", (level, changes) => {
    const parentScene = level?.parent;
    if (parentScene?.id && controller._suppressAutoMountCounts?.get?.(parentScene.id) > 0) return;
    if (!globalThis.canvas?.ready || !parentScene || parentScene.id !== globalThis.canvas.scene?.id) return;
    const isForcedDel = (v) => Boolean(globalThis.foundry?.data?.operators?.ForcedDeletion && v instanceof foundry.data.operators.ForcedDeletion);
    const flagChanges = changes?.flags?.[MODULE_ID];
    const flagDeleted = Boolean(
      (changes?.flags && (`-=${MODULE_ID}` in changes.flags)) ||
      flagChanges === null ||
      isForcedDel(flagChanges)
    );
    const elevChanged = Boolean(changes && "elevation" in changes && (controller.levelLayers?.has?.(level.id) || level.isVisible));
    if (flagChanges || flagDeleted || elevChanged) {
      controller.mount(parentScene);
    }
  });

  const isRuntimeReady = () => Boolean(controller.active && !controller._mounting && globalThis.canvas?.ready);

  Hooks.on("canvasPan", () => {
    if (!isRuntimeReady() || controller._restoringCamera) return;
    const now = performance.now();
    controller._lastPanMs = now;
    controller._updateCameraVelocity(now);
    controller.scheduleCameraSave();
    controller.updatePyramid();
    controller.scheduleViewportLightSync(180, { debounce: true });
    controller.selectionOverlay?.refresh?.(false);
  });

  let _controlTokenQueued = false;
  Hooks.on("controlToken", () => {
    if (!isRuntimeReady()) return;
    if (controller.tokenStreamer?._selectingBatch) return;
    if (_controlTokenQueued) return;
    _controlTokenQueued = true;
    queueMicrotask(() => {
      _controlTokenQueued = false;
      if (!isRuntimeReady() || controller.tokenStreamer?._selectingBatch) return;
      controller.updateSimAndLightBubbles(false);
      if (controller.tokenStreamer?.enabled && !controller.tokenStreamer._nativeTokensActive) {
        controller.tokenStreamer.scheduleSync(null, true);
      }
      controller.tokenStreamer.onVisibilityChanged();
      controller.selectionOverlay?.refresh?.();
      controller._roofTokenOccDirty = true;
      controller.audioStreamer?.update?.(
        controller.visibleLevelLayers,
        controller.getViewportWorldRect?.(0.28),
        (lid, sk, idx, raw, lvl) => controller.resolveVirtualSound(lid, sk, idx, raw, lvl),
        controller.soundEdits
      );
    });
  });

  Hooks.on("lightingRefresh", (effects) => {
    if (!isRuntimeReady()) return;
    controller.onLightingRefresh(effects);
  });

  let _sightRefreshQueued = false;
  Hooks.on("sightRefresh", () => {
    if (!isRuntimeReady()) return;
    if (_sightRefreshQueued) return;
    _sightRefreshQueued = true;
    queueMicrotask(() => {
      _sightRefreshQueued = false;
      if (!isRuntimeReady()) return;
      controller.fogManager.revealFromActiveVision();
      controller.lightBatch.syncVisionModeVisibility?.();
      controller.wallEditor.refreshDoorVisibility();
      const hasVision = (canvas.effects?.visionSources?.size ?? 0) > 0;
      if (hasVision !== controller._hadVisionSources) {
        controller._hadVisionSources = hasVision;
        if (controller._sightBubbleTimer) { clearTimeout(controller._sightBubbleTimer); controller._sightBubbleTimer = null; }
        controller._lastSightBubbleMs = performance.now();
        controller.updateSimAndLightBubbles(false);
      } else if (hasVision) {
        const now = performance.now();
        const elapsed = now - controller._lastSightBubbleMs;
        if (elapsed >= 100) {
          if (controller._sightBubbleTimer) { clearTimeout(controller._sightBubbleTimer); controller._sightBubbleTimer = null; }
          controller._lastSightBubbleMs = now;
          controller.updateSimAndLightBubbles(false);
        } else if (!controller._sightBubbleTimer) {
          controller._sightBubbleTimer = setTimeout(() => {
            controller._sightBubbleTimer = null;
            if (!isRuntimeReady()) return;
            controller._lastSightBubbleMs = performance.now();
            controller.updateSimAndLightBubbles(false);
          }, Math.max(16, Math.ceil(100 - elapsed)));
        }
      }
      controller.tokenStreamer.onVisibilityChanged();
    });
  });

  // Coalesce burst Token hooks (batch create / drag / delete / draw) into a single microtask flush so K tokens stay O(N) instead of O(K*N)
  let _tokBatchQueued = false;
  let _tokBatchBubbles = false;
  let _tokBatchSelection = false;
  let _tokBatchVoidFilter = false;
  let _tokBatchVoidFilterForce = false;
  let _tokBatchOcclusion = false;
  let _tokBatchChunks = false;
  const queueTokenBatchFlush = ({ bubbles = false, selection = false, voidFilter = false, voidFilterForce = false, occlusion = false, chunks = false } = {}) => {
    if (bubbles) _tokBatchBubbles = true;
    if (selection) _tokBatchSelection = true;
    if (voidFilter) _tokBatchVoidFilter = true;
    if (voidFilterForce) _tokBatchVoidFilterForce = true;
    if (occlusion) _tokBatchOcclusion = true;
    if (chunks) _tokBatchChunks = true;
    if (_tokBatchQueued) return;
    _tokBatchQueued = true;
    queueMicrotask(() => {
      const doBubbles = _tokBatchBubbles;
      const doSelection = _tokBatchSelection;
      const doVoidFilter = _tokBatchVoidFilter;
      const doVoidForce = _tokBatchVoidFilterForce;
      const doOcclusion = _tokBatchOcclusion;
      const doChunks = _tokBatchChunks;
      _tokBatchQueued = false;
      _tokBatchBubbles = false;
      _tokBatchSelection = false;
      _tokBatchVoidFilter = false;
      _tokBatchVoidFilterForce = false;
      _tokBatchOcclusion = false;
      _tokBatchChunks = false;
      if (!isRuntimeReady()) return;
      if (doChunks && controller.chunkStreamer?.states?.size) {
        const vp = controller.getViewportWorldRect?.(0.18);
        controller.chunkStreamer.update(vp);
      }
      if (doVoidFilter) controller._syncInterfaceVoidFilter(doVoidForce);
      if (doBubbles) {
        controller.updateSimAndLightBubbles(false);
        controller.audioStreamer?.update?.(
          controller.visibleLevelLayers,
          controller.getViewportWorldRect?.(0.28),
          (lid, sk, idx, raw, lvl) => controller.resolveVirtualSound(lid, sk, idx, raw, lvl),
          controller.soundEdits
        );
      }
      if (doSelection) controller.selectionOverlay?.refresh?.(true);
      if (doOcclusion) {
        canvas.perception?.update?.({ refreshOcclusion: true, refreshOcclusionStates: true, refreshOcclusionMask: true });
      }
    });
  };

  Hooks.on("updateToken", (doc, changes) => {
    if (!isRuntimeReady() || doc?.parent?.id !== canvas.scene?.id) return;
    controller.tokenStreamer.onTokenUpdated(doc, changes);
    const posChanged = "x" in changes || "y" in changes || "level" in changes;
    const sizeChanged = "width" in changes || "height" in changes;
    const elevChanged = "elevation" in changes;
    const lightChanged = "light" in changes || "sight" in changes;
    if (posChanged || sizeChanged || elevChanged || lightChanged) {
      if ((posChanged || elevChanged) && !controller._depthDirty && controller._hasMultiElevationDepth()) controller._depthDirty = true;
      if (posChanged || sizeChanged || elevChanged) controller._roofTokenOccDirty = true;
      const needOcc = posChanged && !_tokBatchOcclusion && controller.needsOcclusionRefreshNear(doc);
      queueTokenBatchFlush({
        bubbles: posChanged || lightChanged,
        selection: posChanged || sizeChanged || elevChanged,
        occlusion: needOcc,
        chunks: posChanged
      });
    }
  });

  Hooks.on("drawToken", (tok) => {
    if (!isRuntimeReady() || tok?.document?.parent?.id !== canvas.scene?.id) return;
    controller.tokenStreamer.onTokenDrawn(tok);
    controller._roofTokenOccDirty = true;
    if (!tok.isPreview) queueTokenBatchFlush({ voidFilter: true, voidFilterForce: true });
  });

  Hooks.on("refreshToken", (tok, flags) => {
    if (!isRuntimeReady() || tok?.document?.parent?.id !== canvas.scene?.id) return;
    if (flags?.refreshPosition || flags?.refreshElevation) {
      controller._roofTokenOccDirty = true;
    }
    if ((flags?.refreshPosition || flags?.refreshSize) && tok.controlled && controller.selectionOverlay?.gfx?.visible) {
      queueTokenBatchFlush({ selection: true });
    }
  });

  Hooks.on("createToken", (doc) => {
    if (!isRuntimeReady() || doc?.parent?.id !== canvas.scene?.id) return;
    controller.tokenStreamer.onTokenCreated(doc);
    controller._depthDirty = true;
    controller._roofTokenOccDirty = true;
    queueTokenBatchFlush({ bubbles: true, voidFilter: true, voidFilterForce: true });
  });

  Hooks.on("deleteToken", (doc) => {
    if (!isRuntimeReady() || doc?.parent?.id !== canvas.scene?.id) return;
    if (doc._object) controller._roofHiddenTokens?.delete?.(doc._object);
    controller.tokenStreamer.onTokenDeleted(doc);
    controller._depthDirty = true;
    controller._roofTokenOccDirty = true;
    const needOcc = !_tokBatchOcclusion && controller.needsOcclusionRefreshNear(doc);
    queueTokenBatchFlush({ bubbles: true, selection: true, voidFilter: true, occlusion: needOcc });
  });

  Hooks.on("updateActor", (actor, changes) => {
    if (!isRuntimeReady()) return;
    if ("ownership" in changes) {
      controller.tokenStreamer?.onActorUpdated?.(actor, changes);
    }
  });

  // Sync TokenImpostorLayer visibility immediately when INVISIBLE / BURROW effects toggle on unmounted NPCs
  const onEffectVisibilityChange = (effect, changes = null) => {
    if (!isRuntimeReady() || !controller.tokenStreamer?.enabled) return;
    const inv = CONFIG?.specialStatusEffects?.INVISIBLE || "invisible";
    const bur = CONFIG?.specialStatusEffects?.BURROW || "burrow";
    const statuses = effect?.statuses;
    const removedOrToggled = Boolean(changes && ("statuses" in changes || "disabled" in changes));
    if (removedOrToggled || statuses?.has?.(inv) || statuses?.has?.(bur)) {
      controller.tokenStreamer.onVisibilityChanged();
    }
  };
  Hooks.on("createActiveEffect", (e) => onEffectVisibilityChange(e));
  Hooks.on("updateActiveEffect", (e, ch) => onEffectVisibilityChange(e, ch));
  Hooks.on("deleteActiveEffect", (e) => onEffectVisibilityChange(e));

  const onResizeSync = (syncPyramid = false) => {
    if (!isRuntimeReady()) return;
    controller._recomputeWorldMinScale?.();
    if (syncPyramid) {
      controller.updatePyramid();
      controller.selectionOverlay?.refresh?.(true);
    }
  };
  globalThis.window?.addEventListener?.("resize", () => onResizeSync(false));
  Hooks.on("canvasResize", () => onResizeSync(true));

  for (const hookName of ["createCombatant", "deleteCombatant", "updateCombat", "deleteCombat"]) {
    Hooks.on(hookName, () => {
      if (!isRuntimeReady()) return;
      controller.tokenStreamer.onCombatChanged();
    });
  }

  Hooks.on("deleteScene", (scene) => {
    if (!scene?.id) return;
    const sid = scene.id;
    const worldId = game.world?.id || "world";
    if (controller.active && controller._mountedSceneId === sid) {
      controller.unmount();
    }
    if (controller._cachedSceneId === sid || controller._mountedSceneId === sid) {
      controller.clearSceneCache();
    }
    // Evict manifestCache URLs only referenced by the deleted scene
    const deletedUrls = new Set();
    const sUrl = scene.flags?.[MODULE_ID]?.manifestUrl;
    if (sUrl) deletedUrls.add(String(sUrl));
    for (const lvl of scene.levels || []) {
      const lUrl = lvl.flags?.[MODULE_ID]?.manifestUrl;
      if (lUrl) deletedUrls.add(String(lUrl));
    }
    if (deletedUrls.size && controller.manifestCache?.size) {
      const stillUsed = new Set();
      for (const sc of game.scenes || []) {
        if (!sc || sc.id === sid) continue;
        const u = sc.flags?.[MODULE_ID]?.manifestUrl;
        if (u) stillUsed.add(String(u));
        for (const lvl of sc.levels || []) {
          const lu = lvl.flags?.[MODULE_ID]?.manifestUrl;
          if (lu) stillUsed.add(String(lu));
        }
      }
      for (const u of deletedUrls) {
        if (!stillUsed.has(u)) controller.manifestCache.delete(u);
      }
    }
    controller.lightBatch?.clearPolyCacheDB?.(sid, worldId)?.catch?.(() => {});
    try {
      localStorage.removeItem(`boundless.camera.${worldId}.${sid}`);
      const fogPrefix = `boundless.fog.v2.${worldId}.${sid}.`;
      const keysToDel = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith(fogPrefix)) keysToDel.push(k);
      }
      for (const k of keysToDel) localStorage.removeItem(k);
    } catch {}
  });

  Hooks.on("deleteLevel", (level) => {
    const parentScene = level?.parent;
    if (!parentScene?.id || !level?.id) return;
    const worldId = game.world?.id || "world";
    try {
      const exactKey = `boundless.fog.v2.${worldId}.${parentScene.id}.${level.id}`;
      const prefix = `${exactKey}.`;
      const keysToDel = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && (k === exactKey || k.startsWith(prefix))) keysToDel.push(k);
      }
      for (const k of keysToDel) localStorage.removeItem(k);
    } catch {}
    if (globalThis.canvas?.ready && parentScene.id === globalThis.canvas.scene?.id && controller.levelLayers?.has?.(level.id)) {
      controller.mount(parentScene);
    }
  });

  // React seamlessly to native TileDocuments added/edited/removed on any level (floors blocking lower-level lights, roofs, etc.)
  for (const hookName of ["createTile", "updateTile", "deleteTile"]) {
    Hooks.on(hookName, (doc) => {
      if (!isRuntimeReady() || doc?.parent?.id !== canvas.scene?.id) return;
      controller._depthDirty = true;
      controller._depthElevSyncNeeded = true;
      controller._occlusionDirty = true;
    });
  }

  // React to native WallDocuments added/edited/removed on any level so GPU light shadows stay in sync
  for (const hookName of ["createWall", "updateWall", "deleteWall"]) {
    Hooks.on(hookName, (doc) => {
      if (!isRuntimeReady() || !controller.visibleLevelLayers.length || doc?.parent?.id !== canvas.scene?.id) return;
      controller.scheduleLightBatchRebuild();
    });
  }

  // React to ALT highlight & v14 Region/Surface changes so CanvasDepthMask and z=5 interior reveal sync immediately
  Hooks.on("highlightObjects", () => {
    if (!isRuntimeReady()) return;
    controller._depthDirty = true;
  });

  for (const hookName of ["createRegion", "updateRegion", "deleteRegion", "createRegionBehavior", "updateRegionBehavior", "deleteRegionBehavior"]) {
    Hooks.on(hookName, (doc) => {
      if (!isRuntimeReady()) return;
      const sc = doc?.parent?.documentName === "Scene" ? doc.parent : doc?.parent?.parent;
      if (sc && sc.id !== canvas.scene?.id) return;
      controller._regionsRev = (controller._regionsRev || 0) + 1;
      controller.syncPyramidSurfaceOcclusion?.();
      controller._depthDirty = true;
      controller._occlusionDirty = true;
    });
  }

  Hooks.on("initializeEdges", (scene) => {
    if (!isRuntimeReady() || (scene && scene.id !== canvas.scene?.id)) return;
    controller.simSectors.clear();
    controller.lastSimKey = "";
    controller._lastActorSimKey = "";
    controller.updateSimAndLightBubbles(true);
  });

  Hooks.on("canvasTearDown", () => {
    controller.unmount();
  });
}
