import { ChunkedFogManager } from "./chunked-fog.mjs";
import { MegaAudioStreamer } from "./audio-streamer.mjs";
import { VirtualWallEditor, registerWallEditorControls } from "./wall-editor.mjs";
import { VirtualLayerEditors, registerLayerEditorControls } from "./layer-editors.mjs";
import { TokenStreamer, installLazyTokenLayerPatch } from "./token-streamer.mjs";
import { ChunkStreamer } from "./chunk-streamer.mjs";
import { LRUTextureManager } from "./texture-manager.mjs";
import { MegaLightBatch } from "./light-batch.mjs";
import { PERF_CONFIG, perfStats, resetPerfStats, getPerfStatus } from "./perf-patcher.mjs";
import { applyLightingRenderScale, restoreFilterResolution, syncStageAntiAliasing } from "./perf-gpu.mjs";
import { invalidateCpuGeometry } from "./perf-cpu.mjs";
import { WORLD_MIN_SCALE, pyramidMethods } from "./boundless-pyramid.mjs";
import { overlayMethods } from "./boundless-overlays.mjs";
import { lightingMethods } from "./boundless-lighting.mjs";
import { editsMethods } from "./boundless-edits.mjs";
import { MacroSelectionOverlay } from "./boundless-selection.mjs";
import { cleanupMeshShowstopperDof, restoreTokenMeshVisibility } from "./module-compat.mjs";
import {
  installLosHorizonPatch,
  installBulkSelectionPatch,
  installHoverFadeHitTestPatch,
  registerBoundlessHooks
} from "./boundless-hooks.mjs";
import {
  MODULE_ID,
  isTextureUsable,
  resolveFoundryRoute,
  getLevelBaseElevation,
  getLevelBottomElevation,
  isLevelAbove
} from "./utils.mjs";

/**
 * Parse an optional sparse pyramid tile index (`foregroundTiles`) into a `Set<"z/x_y">`.
 * Supports:
 *  - Object keyed by zoom level: `{ "0": ["0_0"], "3": ["1_2", "2_2"] }`
 *  - Flat array of strings: `["0/0_0", "3/1_2"]` or `["0_0_0", "3_1_2"]`
 * Returns `null` when omitted (meaning all grid tiles are assumed present).
 */
export function parseSparseTileSet(raw) {
  if (!raw || typeof raw !== "object") return null;
  const set = new Set();
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item !== "string") continue;
      const clean = item.trim().replace(/\.webp$/i, "");
      if (!clean) continue;
      if (clean.includes("/")) {
        set.add(clean);
      } else {
        const m = /^(\d+)_(\d+)_(\d+)$/.exec(clean);
        if (m) set.add(`${m[1]}/${m[2]}_${m[3]}`);
      }
    }
    return set;
  }
  for (const [zKey, coords] of Object.entries(raw)) {
    const z = Number(zKey);
    if (!Number.isInteger(z) || z < 0 || !Array.isArray(coords)) continue;
    for (const c of coords) {
      if (typeof c === "string" && c.trim()) {
        set.add(`${z}/${c.trim().replace(/\.webp$/i, "")}`);
      } else if (Array.isArray(c) && c.length >= 2) {
        set.add(`${z}/${c[0]}_${c[1]}`);
      }
    }
  }
  return set;
}

class MegaWorld1000 {
  active = false;
  _mountedSceneId = null;
  _cachedSceneId = null;
  manifest = null;            // Legacy/primary manifest reference (for backwards compatibility)
  manifestCache = new Map();  // manifestUrl -> parsed manifest JSON
  levelLayers = new Map();    // levelId -> { level, spec, hasPyramid, pyramidBaseUrl, maxZoomZ, worldPx, tilePx, simGrid, simSectorPx, bounds, isUpper, lastPyramidKey, lastOverlayKey, lastTileKey, lastTargetZ }
  visibleLevelLayers = [];    // Sorted ascending by level.elevation.bottom

  texMgr = new LRUTextureManager();

  // Multi-Level Quadtree Pyramid Streamer
  tilesByKey = new Map(); // "${levelId}::${z}_${x}_${y}" -> entry
  meshPool = [];
  tickerFn = null;
  lastTargetZ = -1;
  _tilesDirty = true;
  _occlusionDirty = false;
  _depthDirty = true;
  _depthElevSyncNeeded = false;
  _origDepthAutoRender = null;
  pendingTileMounts = []; // Frame-budgeted queue (max 4 tile GPU uploads/frame)
  pendingOverlayMounts = []; // Frame-budgeted queue for building roofs/walls on zoom-in
  _pendingOverlayKeys = new Set();
  pendingVirtualTileMounts = []; // Frame-budgeted queue for virtual tile GPU uploads
  _pendingVirtualTileKeys = new Set();
  _mountGen = 0;
  _mountPromise = null;
  _mounting = false;
  _inUpdatePyramid = false;
  _roofTokenOccDirty = false;
  _waitingForRoofsBeforeIndoor = false;
  _roofMaskBaking = false;
  _roofMaskGen = 0;

  // Interactive House Overlays (per level: "${levelId}::${oid}")
  activeOverlays = new Map();
  overlayPending = new Set();
  _roofHiddenTokens = new Set();
  _revealTileKeys = new Set();

  // Virtual Streamed Tiles (per level: "${levelId}::${tid}", supports all Foundry v14 Tile properties)
  activeVirtualTiles = new Map();
  virtualTilePending = new Set();
  _trackedOccVirtualTiles = new Set();

  // Lightweight public event bus for third-party integrations (e.g. burn-living-map) — avoids per-frame polling
  _eventListeners = new Map();

  // Physics Sim-Bubble (Walls in per-level `level.edges`: ONLY around active tokens & open doors)
  simSectors = new Map(); // "${levelId}::${sx}_${sy}" -> { level, edgeIds }
  doorStates = new Map(); // dKey -> ds (0: closed, 1: open, 2: locked)
  openDoors = new Map();  // dKey -> { levelId, x, y, sx, sy, eid }
  closingDoorTimers = new Map(); // dKey -> timeoutId (keeps dynamic lights alive until DoorMesh animation ends)
  lastSimKey = "";

  // Hybrid Multi-Level Lighting: GPU MegaLightBatch (2 draw calls) + dynamic PointLightSources ONLY near open doors / active visionSources
  lightBatch = new MegaLightBatch();
  dynamicLights = new Map(); // "${levelId}::${sk}_${li}" -> PointLightSource
  _lightFades = new Map();   // "${levelId}::${sk}_${li}" -> { dir: "in"|"out", t, dur, ls, baseColorAlpha, baseBgAlpha }
  lastDynLightKey = "";
  _lastActorSimKey = "";
  _updatingBubbles = false;
  _patchedFilters = new Map();
  _boundlessCapFilters = new Set();
  _origIfVoidEnabled = null;
  _origTextureGcMode = null;
  _hiddenNativeLevelBg = new Map(); // levelId -> PrimarySpriteMesh
  _hiddenNativeLevelFg = new Map(); // levelId -> PrimarySpriteMesh

  // Subsystems: high-res chunked Fog of War, spatial ambient audio, virtual editors, token virtualization streamer
  fogManager = new ChunkedFogManager();
  audioStreamer = new MegaAudioStreamer();
  wallEditor = new VirtualWallEditor(this);
  layerEditors = new VirtualLayerEditors(this);
  tokenStreamer = new TokenStreamer(this);
  chunkStreamer = new ChunkStreamer(this);
  selectionOverlay = new MacroSelectionOverlay(this);
  wallEdits = new Map();  // levelId -> Map<wKey, null | wallData>
  wallEditsRev = 0;
  lightEdits = new Map(); // levelId -> Map<lKey, null | lightData>
  lightEditsRev = 0;
  soundEdits = new Map(); // levelId -> Map<sKey, null | soundData>
  soundEditsRev = 0;
  tileEdits = new Map();  // levelId -> Map<tKey, null | tileData>
  tileEditsRev = 0;
  _socketRegistered = false;

  // Camera zoom bounds & motion tracking
  _worldMinScale = WORLD_MIN_SCALE;
  _origScaleMin = null;
  _origScaleMax = null;
  isCameraFlying = false;
  _lastPanMs = 0;
  _camPrevX = null;
  _camPrevY = null;
  _camPrevMs = 0;
  _camVelX = 0;
  _camVelY = 0;
  _webglContextLostFn = null;
  _webglContextLostView = null;
  _pruneNeeded = false;
  _lastOccRefreshMs = 0;
  _showstopperDirty = false;
  _lastShowstopperMs = 0;
  _vtIdleCleanupNeeded = false;
  _prewarmGen = 0;
  _idleLevelPrewarmTimer = null;
  _idleLevelPrewarmGen = 0;
  _prewarmedLevels = new Set();
  _sightBubbleTimer = null;
  _lastSightBubbleMs = 0;
  _hadVisionSources = false;

  async _fetchManifest(url) {
    if (!url) return null;
    url = String(url);
    if (this.manifestCache.has(url)) {
      const cached = this.manifestCache.get(url);
      this.manifestCache.delete(url);
      this.manifestCache.set(url, cached);
      if (cached?.chunks?.baseUrl) {
        return { ...cached, sectors: {}, overlays: {} };
      }
      return cached;
    }
    if (!this._manifestInFlight) this._manifestInFlight = new Map();
    let inFlight = this._manifestInFlight.get(url);
    if (!inFlight) {
      inFlight = (async () => {
        const routed = resolveFoundryRoute(url);
        const sep = routed.includes("?") ? "&" : "?";
        const resp = await fetch(`${routed}${sep}v=${Date.now()}`);
        if (!resp.ok) throw new Error(`HTTP ${resp.status} loading manifest ${url}`);
        const data = await resp.json();
        if (data?.chunks?.baseUrl) {
          if (!data.sectors) data.sectors = {};
          if (!data.overlays) data.overlays = {};
          this._setManifestCache(url, data);
          return data;
        }
        this._setManifestCache(url, data);
        return data;
      })().finally(() => {
        if (this._manifestInFlight?.get(url) === inFlight) {
          this._manifestInFlight.delete(url);
        }
      });
      this._manifestInFlight.set(url, inFlight);
    }
    const data = await inFlight;
    if (data?.chunks?.baseUrl) {
      return { ...data, sectors: {}, overlays: {} };
    }
    return data;
  }

  _setManifestCache(url, data) {
    // LRU cap (max 6 manifests) prevents unbounded multi-megabyte RAM growth across scene switches
    if (this.manifestCache.has(url)) this.manifestCache.delete(url);
    this.manifestCache.set(url, data);
    while (this.manifestCache.size > 6) {
      const oldest = this.manifestCache.keys().next().value;
      if (oldest === url) break;
      this.manifestCache.delete(oldest);
    }
  }

  _normalizeLevelSpec(rawSpec, level, levelCfg = {}) {
    if (!rawSpec) return null;
    const worldPx = rawSpec.worldPx || Math.max(canvas.dimensions?.width || 100000, canvas.dimensions?.height || 100000);
    const tilePx = rawSpec.tilePx || 1024;
    const simGrid = rawSpec.simGrid || 40;
    const simSectorPx = rawSpec.simSectorPx || Math.ceil(worldPx / simGrid);
    const cfgBaseUrl = typeof levelCfg.pyramidBaseUrl === "string" ? levelCfg.pyramidBaseUrl.trim() : levelCfg.pyramidBaseUrl;
    const pyramidBaseUrl = cfgBaseUrl || (typeof rawSpec.pyramidBaseUrl === "string" ? rawSpec.pyramidBaseUrl.trim() : rawSpec.pyramidBaseUrl) || null;

    const hasPyramid = Boolean(pyramidBaseUrl);
    const maxZoomZ = rawSpec.maxZoomZ ?? (hasPyramid ? 7 : 0);

    const cfgFgBaseUrl = typeof levelCfg.foregroundPyramidBaseUrl === "string"
      ? levelCfg.foregroundPyramidBaseUrl.trim()
      : levelCfg.foregroundPyramidBaseUrl;
    const rawFgBaseUrl = typeof rawSpec.foregroundPyramidBaseUrl === "string"
      ? rawSpec.foregroundPyramidBaseUrl.trim()
      : rawSpec.foregroundPyramidBaseUrl;
    const foregroundPyramidBaseUrl = cfgFgBaseUrl || rawFgBaseUrl || null;
    const hasForegroundPyramid = Boolean(foregroundPyramidBaseUrl);
    const foregroundMaxZoomZ = rawSpec.foregroundMaxZoomZ ?? (hasForegroundPyramid ? (rawSpec.maxZoomZ ?? 7) : 0);
    const cfgFgElev = levelCfg.foregroundElevation;
    const rawFgElev = rawSpec.foregroundElevation;
    const parseOptElev = (v) => (v !== undefined && v !== null && v !== "" && Number.isFinite(Number(v))) ? Number(v) : null;
    const foregroundElevation = parseOptElev(cfgFgElev) ?? parseOptElev(rawFgElev);
    const foregroundTileSet = parseSparseTileSet(rawSpec.foregroundTiles);

    const bounds = levelCfg.bounds || rawSpec.bounds || { x: 0, y: 0, w: worldPx, h: worldPx };

    return {
      level,
      spec: rawSpec,
      hasPyramid,
      pyramidBaseUrl,
      hasForegroundPyramid,
      foregroundPyramidBaseUrl,
      foregroundMaxZoomZ,
      foregroundElevation,
      foregroundTileSet,
      zOffset: 0,
      maxZoomZ,
      worldPx,
      tilePx,
      simGrid,
      simSectorPx,
      bounds,
      isUpper: !level.isView && isLevelAbove(level, canvas.level),
      lastPyramidKey: "",
      lastForegroundPyramidKey: "",
      lastOverlayKey: "",
      lastTileKey: "",
      lastTargetZ: -1,
      lastForegroundTargetZ: -1
    };
  }

  async _resolveSingleLevelLayer(level, sceneManifest, defaultLevelId) {
    if (!level) return null;
    const lCfg = level.flags?.[MODULE_ID] || {};
    if (lCfg.enabled === false) return null;

    let rawSpec = null;
    if (lCfg.manifestUrl) {
      try {
        rawSpec = await this._fetchManifest(lCfg.manifestUrl);
      } catch (err) {
        console.warn(`${MODULE_ID} | Could not load level manifest ${lCfg.manifestUrl}:`, err);
      }
    } else if (sceneManifest?.levels && sceneManifest.levels[level.id]) {
      rawSpec = sceneManifest.levels[level.id];
    } else if (sceneManifest && !sceneManifest.levels && level.id === defaultLevelId) {
      rawSpec = sceneManifest;
    }

    return rawSpec ? this._normalizeLevelSpec(rawSpec, level, lCfg) : null;
  }

  /**
   * Resolve which visible Foundry v14 Levels have Boundless layers attached.
   * Supports:
   *  1. Per-level flags: `level.flags["boundless"].manifestUrl`
   *  2. Multi-level scene manifest: `manifest.levels[level.id]`
   *  3. Single-level scene manifest: attached to `scene.flags["boundless"].levelId || scene.initialLevel || scene.firstLevel.id`
   */
  async _resolveVisibleLevelLayers(scene, sceneCfg) {
    const visibleLevels = (scene.levels?.sorted || (canvas.level ? [canvas.level] : []))
      .filter(l => l.isVisible);
    if (!visibleLevels.length && canvas.level) visibleLevels.push(canvas.level);

    const defaultLevelId = sceneCfg.levelId
      || (typeof scene.initialLevel === "string" ? scene.initialLevel : scene.initialLevel?.id)
      || scene.firstLevel?.id
      || visibleLevels[0]?.id;
    let sceneManifest = null;
    if (sceneCfg.manifestUrl) {
      try {
        sceneManifest = await this._fetchManifest(sceneCfg.manifestUrl);
      } catch (err) {
        console.warn(`${MODULE_ID} | Could not load scene manifest ${sceneCfg.manifestUrl}:`, err);
      }
    }

    const resolved = await Promise.all(
      visibleLevels.map(level => this._resolveSingleLevelLayer(level, sceneManifest, defaultLevelId))
    );
    const layers = resolved.filter(Boolean);

    layers.sort((a, b) => {
      const ea = getLevelBottomElevation(a.level);
      const eb = getLevelBottomElevation(b.level);
      return ea < eb ? -1 : (ea > eb ? 1 : (a.level.index ?? 0) - (b.level.index ?? 0));
    });
    return { layers, sceneManifest };
  }

  _cancelIdleLevelPrewarm() {
    this._idleLevelPrewarmGen++;
    if (this._idleLevelPrewarmTimer !== null) {
      clearTimeout(this._idleLevelPrewarmTimer);
      this._idleLevelPrewarmTimer = null;
    }
  }

  _scheduleIdleLevelPrewarm(scene, sceneCfg, sceneManifest, mountGen) {
    this._cancelIdleLevelPrewarm();
    if (!PERF_CONFIG.perfEnabled || !PERF_CONFIG.perfIdleLevelPrewarm) return;
    const allLevels = Array.from(scene?.levels || []);
    if (allLevels.length <= 1) return;

    const prewarmGen = ++this._idleLevelPrewarmGen;
    const isStale = () =>
      !this.active ||
      !PERF_CONFIG.perfEnabled ||
      !PERF_CONFIG.perfIdleLevelPrewarm ||
      this._mountGen !== mountGen ||
      this._idleLevelPrewarmGen !== prewarmGen ||
      canvas.scene?.id !== scene.id;

    const waitUntilQuiet = async () => {
      for (let attempt = 0; attempt < 30; attempt++) {
        if (isStale()) return false;
        const texStats = this.texMgr.getStats();
        const busy = this.isActivelyMoving()
          || (performance.now() - (this._lastPanMs || 0)) < 1200
          || this.pendingTileMounts.length > 0
          || this.pendingOverlayMounts.length > 0
          || this.pendingVirtualTileMounts.length > 0
          || texStats.inFlight > 0;
        if (!busy) return true;
        await new Promise(r => setTimeout(r, 400));
      }
      return false;
    };

    this._idleLevelPrewarmTimer = setTimeout(async () => {
      this._idleLevelPrewarmTimer = null;
      if (!(await waitUntilQuiet())) return;

      const curElev = getLevelBaseElevation(canvas.level);
      const defaultLevelId = sceneCfg.levelId
        || (typeof scene.initialLevel === "string" ? scene.initialLevel : scene.initialLevel?.id)
        || scene.firstLevel?.id
        || allLevels[0]?.id;
      const adjacentLevels = allLevels
        .filter(lvl => !this.levelLayers.has(lvl.id) && !this._prewarmedLevels.has(lvl.id) && lvl.flags?.[MODULE_ID]?.enabled !== false)
        .sort((a, b) => Math.abs(getLevelBaseElevation(a) - curElev) - Math.abs(getLevelBaseElevation(b) - curElev));

      const pxPerFt = (canvas.dimensions?.size || 100) / (canvas.dimensions?.distance || 5);
      const worldId = game.world?.id || "world";
      const buildOpts = this._getLightBatchBuildOpts();

      for (const lvl of adjacentLevels) {
        if (!(await waitUntilQuiet())) return;

        // 1. Pre-fetch & cache level manifest JSON in RAM
        const layer = await this._resolveSingleLevelLayer(lvl, sceneManifest, defaultLevelId);
        if (isStale() || !layer) continue;

        // 2. Hydrate from IndexedDB or silently time-slice bake shadow polygons (<= 4 ms/slice)
        await this.lightBatch.hydratePolyCacheFromDB(worldId, scene.id, [lvl.id]);
        if (isStale()) return;
        await this.lightBatch.prewarmLevelPolysTimeSliced(
          layer,
          pxPerFt,
          (lid, kind, sk, idx, raw) => this.resolveVirtualWall(lid, kind, sk, idx, raw),
          (lid, sk, idx, raw, lObj) => this.resolveVirtualLight(lid, sk, idx, raw, lObj),
          {
            worldId,
            sceneId: scene.id,
            budgetMs: 4,
            shouldAbort: () => isStale() || this.isActivelyMoving(),
            hasLevelEditsFn: buildOpts.hasLevelEditsFn,
            getLevelCacheSigFn: buildOpts.getLevelCacheSigFn
          }
        );
        if (isStale()) return;
        if (this.isActivelyMoving()) continue;

        // 3. Gently pre-decode only the base z=0 tile per adjacent level with pauses so GPU uploads never stutter zoom
        if (this.texMgr.effectiveProfile !== "low" && this.texMgr.totalBytes < this.texMgr.maxVramBytes * 0.72) {
          const urls = [];
          if (layer.hasPyramid) {
            urls.push(`${layer.pyramidBaseUrl}/0/0_0.webp`);
          }
          if (layer.hasForegroundPyramid && this.hasForegroundTile(layer, 0, 0, 0)) {
            urls.push(`${layer.foregroundPyramidBaseUrl}/0/0_0.webp`);
          }
          let completedTex = true;
          for (const url of urls) {
            if (isStale()) return;
            if (this.isActivelyMoving() || this.texMgr.totalBytes >= this.texMgr.maxVramBytes * 0.75) {
              completedTex = false;
              break;
            }
            if (!this.texMgr.getSync(url)) {
              await this.texMgr.load(url, { mipmap: true, priority: 2 }).catch(() => {});
              await new Promise(r => setTimeout(r, 120));
            }
          }
          if (isStale()) return;
          if (completedTex) this._prewarmedLevels.add(lvl.id);
        } else {
          this._prewarmedLevels.add(lvl.id);
        }
      }
    }, 3000);
  }

  _uncapFilterResolution(filter) {
    if (!filter || !this._patchedFilters.has(filter)) return false;
    const origDesc = this._patchedFilters.get(filter);
    try {
      if (origDesc) {
        Object.defineProperty(filter, "resolution", origDesc);
      } else {
        delete filter.resolution;
      }
    } catch {}
    this._patchedFilters.delete(filter);
    return true;
  }

  _capFilterResolution(filter, maxRes = 1.0) {
    if (!filter || filter.destroyed) return;
    filter._blBoundlessMaxRes = maxRes;
    this._boundlessCapFilters.add(filter);
    if (PERF_CONFIG.perfEnabled) {
      this._uncapFilterResolution(filter);
      if (!this._mounting && canvas?.ready) applyLightingRenderScale(true);
      return;
    }
    if (this._patchedFilters.has(filter)) return;
    // Unwrap perf-gpu's scaled getter first so origDesc always captures Foundry's true descriptor
    restoreFilterResolution(filter);
    const rendererRes = canvas.app?.renderer?.resolution || 1;
    let effectiveRes = rendererRes;
    try { effectiveRes = filter.resolution ?? rendererRes; } catch { return; }
    if (effectiveRes <= maxRes) return;
    const desc = Object.getOwnPropertyDescriptor(filter, "resolution");
    this._patchedFilters.set(filter, desc || null);
    const origGet = desc?.get;
    Object.defineProperty(filter, "resolution", {
      configurable: true,
      get() {
        let raw = null;
        if (origGet) {
          try { raw = origGet.call(this); } catch {}
        }
        const v = raw ?? (canvas.app?.renderer?.resolution || 1);
        return Math.min(v, maxRes);
      },
      set() {}
    });
  }

  _syncInterfaceVoidFilter(forceEnable = false) {
    const ifVoid = canvas.interface?.filters?.find(f => f?.constructor?.name === "VoidFilter");
    if (!ifVoid) return;
    if (this._origIfVoidEnabled === null) this._origIfVoidEnabled = Boolean(ifVoid.enabled);
    const needVoid = Boolean(
      forceEnable
      || (canvas.tokens?.placeables?.length || 0) > 0
      || (canvas.tokens?.objects?.children?.length || 0) > 0
      || (canvas.tokens?.preview?.children?.length || 0) > 0
      || (canvas.tokens?._configPreview?.children?.length || 0) > 0
      || (canvas.scene?.tokens?.size || 0) > 0
    );
    ifVoid.enabled = needVoid ? (this._origIfVoidEnabled || true) : false;
  }

  _hasMultiElevationDepth() {
    if (this.visibleLevelLayers?.length > 1) return true;
    const sorted = canvas.scene?.levels?.sorted;
    if (sorted?.length > 1) {
      let visCount = 0;
      for (let i = 0; i < sorted.length; i++) {
        if (sorted[i]?.isVisible && ++visCount > 1) return true;
      }
    }
    const baseElev = getLevelBaseElevation(canvas.level);

    // Check native TileDocuments that restrict light above base elevation
    if (canvas.tiles?.placeables) {
      for (const t of canvas.tiles.placeables) {
        if (t.visible && t.document?.restrictions?.light && (t.document.elevation ?? 0) > baseElev) {
          return true;
        }
      }
    }
    // Check active streamed virtual tiles that restrict light above base elevation
    for (const [, vt] of this.activeVirtualTiles) {
      if (vt.mesh?.restrictsLight && (vt.mesh.elevation ?? 0) > baseElev) {
        return true;
      }
    }
    // Check active interactive building roofs that restrict indoor light above base elevation
    for (const [, ov] of this.activeOverlays) {
      if (ov.roofMesh?.visible && ov.roofMesh.restrictsLight && (ov.roofMesh.elevation ?? 0) > baseElev) {
        return true;
      }
    }
    return false;
  }

  _optimizeEffectsLayers(effects) {
    if (!effects) return;
    const lightingOpts = canvas.visibility?.visionModeData?.activeLightingOptions;

    if (effects.darkness) {
      effects.darkness.visible = effects.darkness.children.length > 0;
    }

    const bgLight = effects.background?.lighting;
    if (bgLight && bgLight.visible) {
      const hasPost = Boolean(lightingOpts?.background?.postProcessingModes?.length);
      if (!hasPost) {
        let hasEffect = false;
        for (const ch of bgLight.children) {
          const u = ch.shader?.uniforms;
          if (!u || u.luminosity || u.saturation || u.contrast || u.shadows) {
            hasEffect = true;
            break;
          }
        }
        if (!hasEffect) bgLight.visible = false;
      }
    }

    const col = effects.coloration;
    if (col) {
      const hasPost = Boolean(lightingOpts?.coloration?.postProcessingModes?.length);
      const ourMeshes = this.lightBatch.countAttachedColorMeshes(col);
      // Foundry's CanvasColorationEffects always keeps 1 internal #background child
      const hasOtherSources = col.children.length > (1 + ourMeshes);
      const hasBatchLights = this.lightBatch.hasVisibleLights();
      col.visible = hasBatchLights || hasOtherSources || hasPost;
    }
  }

  clearSceneCache() {
    this.texMgr.clear(true);
    this.lightBatch.clearPolyCache();
    this._prewarmedLevels.clear();
    this._cachedSceneId = null;
  }

  mount(scene, { clearTextures = false } = {}) {
    if (globalThis.game?.settings?.get?.("core", "noCanvas")) {
      return Promise.resolve();
    }
    const switchingScene = Boolean(this._cachedSceneId && scene?.id !== this._cachedSceneId);
    const shouldClear = Boolean(clearTextures || switchingScene);
    this.unmount({ clearTextures: shouldClear });
    const cfg = scene?.flags?.[MODULE_ID];
    const anyLevelFlag = Boolean(scene?.levels?.some?.(l => l.flags?.[MODULE_ID]?.enabled));
    if (!cfg?.enabled && !anyLevelFlag) {
      if (shouldClear) this.clearSceneCache();
      return Promise.resolve();
    }
    this._restoreStandardCulling?.();
    const mountGen = ++this._mountGen;
    this._mounting = true;
    const p = this._mountImpl(scene, mountGen).catch((err) => {
      console.error(`${MODULE_ID} | Failed to mount scene "${scene?.name ?? scene?.id ?? ""}":`, err);
      if (this._mountGen === mountGen) this.unmount();
    }).finally(() => {
      if (this._mountGen === mountGen) this._mounting = false;
      if (this._mountPromise === p) this._mountPromise = null;
    });
    this._mountPromise = p;
    return p;
  }

  _recomputeWorldMinScale() {
    if (!canvas?.dimensions?.scale) return;
    if (this._origScaleMin === null) this._origScaleMin = canvas.dimensions.scale.min;
    if (this._origScaleMax === null) this._origScaleMax = canvas.dimensions.scale.max;
    const [rawSw, rawSh] = canvas.screenDimensions || [];
    const sw = (Number.isFinite(rawSw) && rawSw > 0) ? rawSw : 1600;
    const sh = (Number.isFinite(rawSh) && rawSh > 0) ? rawSh : 1000;
    const worldMax = Math.max(canvas.dimensions.width || 100000, canvas.dimensions.height || 100000);
    const fitScale = Math.max(0.0005, Math.min(sw, sh) / (worldMax * 1.25));
    const baseMin = (Number.isFinite(this._origScaleMin) && this._origScaleMin > 0) ? this._origScaleMin : WORLD_MIN_SCALE;
    this._worldMinScale = Math.max(0.0005, Math.min(baseMin, WORLD_MIN_SCALE, fitScale));
    canvas.dimensions.scale.min = this._worldMinScale;
    canvas.dimensions.scale.max = Math.max(this._origScaleMax || 3, 2.5);
  }

  async _mountImpl(scene, mountGen) {
    const cfg = scene?.flags?.[MODULE_ID];
    const anyLevelFlag = scene?.levels?.some?.(l => l.flags?.[MODULE_ID]?.enabled);
    if (!cfg?.enabled && !anyLevelFlag) {
      if (this._cachedSceneId && scene?.id !== this._cachedSceneId) {
        this.clearSceneCache();
      }
      return;
    }
    if (!globalThis.canvas?.ready || !globalThis.canvas?.app?.ticker) return;

    installLosHorizonPatch();
    installBulkSelectionPatch(this);
    installHoverFadeHitTestPatch(this);
    installLazyTokenLayerPatch();
    this._ensureSocket();
    const mountedLevelId = canvas.level?.id;

    const { layers, sceneManifest } = await this._resolveVisibleLevelLayers(scene, cfg || {});
    if (this._mountGen !== mountGen) return;
    if (!globalThis.canvas?.ready || !globalThis.canvas?.app?.ticker || canvas.scene?.id !== scene.id || canvas.level?.id !== mountedLevelId) {
      this.unmount();
      return;
    }

    // If the currently viewed level (and its visible sub-levels) have NO Boundless layers, leave Foundry 100% native!
    if (layers.length === 0) {
      this.unmount();
      this._mounting = false;
      applyLightingRenderScale();
      this._runStandardAutoPerf?.();
      // Refresh vision sources in case initial canvas.draw() clamped LOS before resolving this native level
      try {
        canvas.perception?.update?.({ initializeVision: true, refreshVision: true });
      } catch {}
      console.log(`${MODULE_ID} | Active level "${canvas.level?.name}" has no Boundless layers; running native Foundry rendering.`);
      return;
    }

    this.manifest = sceneManifest;
    this._mountedSceneId = scene.id;
    this._cachedSceneId = scene.id;
    this.visibleLevelLayers = layers;
    this.levelLayers.clear();
    for (const l of layers) this.levelLayers.set(l.level.id, l);

    // Allow full seamless zoom-out across giant worlds and deep 2.5x combat zoom-in
    this._recomputeWorldMinScale();

    this.applyVramProfile();
    const glView = canvas.app?.view;
    if (glView && typeof glView.addEventListener === "function") {
      this._webglContextLostView = glView;
      this._webglContextLostFn = () => {
        console.warn(`${MODULE_ID} | WebGL context lost; releasing non-pinned texture cache.`);
        for (const item of this.pendingTileMounts) {
          if (item?.key && this.tilesByKey.get(item.key) === item.entry && !item.entry?.ready) {
            this.tilesByKey.delete(item.key);
          }
        }
        this.pendingTileMounts.length = 0;
        this.pendingOverlayMounts.length = 0;
        this._pendingOverlayKeys.clear();
        this.pendingVirtualTileMounts.length = 0;
        this._pendingVirtualTileKeys.clear();
        this.texMgr.clear(true);
      };
      this._webglContextRestoredFn = () => {
        const restoreGen = this._mountGen;
        const runRestore = () => {
          if (!this.active || this._mountGen !== restoreGen || !globalThis.canvas?.ready) return;
          console.info(`${MODULE_ID} | WebGL context restored; rebuilding GPU roof mask and broken textures.`);
          this.pendingTileMounts.length = 0;
          this.pendingOverlayMounts.length = 0;
          this._pendingOverlayKeys.clear();
          this.pendingVirtualTileMounts.length = 0;
          this._pendingVirtualTileKeys.clear();
          for (const [k, ov] of Array.from(this.activeOverlays.entries())) {
            if ((ov.roofMesh && !isTextureUsable(ov.roofMesh.texture)) || (ov.wallsMesh && !isTextureUsable(ov.wallsMesh.texture))) {
              if (ov.roofMesh) this._emit("overlayRetire", { key: k, ov, mesh: ov.roofMesh });
              if (ov.wallsMesh) this.retireMesh(ov.wallsMesh);
              if (ov.roofMesh) this.retireMesh(ov.roofMesh);
              this.activeOverlays.delete(k);
            }
          }
          for (const [k, vt] of Array.from(this.activeVirtualTiles.entries())) {
            if (vt?.mesh && !isTextureUsable(vt.mesh.texture)) {
              this._emit("virtualTileRetire", { key: k, vt, mesh: vt.mesh });
              this.retireMesh(vt.mesh);
              this.activeVirtualTiles.delete(k);
              this._trackedOccVirtualTiles.delete(k);
            }
          }
          for (const [k, e] of Array.from(this.tilesByKey.entries())) {
            if (!e?.ready || !e.mesh || !isTextureUsable(e.mesh.texture)) {
              if (e?.mesh) this.retireMesh(e.mesh);
              this.tilesByKey.delete(k);
            }
          }
          for (const layer of this.visibleLevelLayers) {
            layer.lastPyramidKey = "";
            layer.lastForegroundPyramidKey = "";
            layer.lastOverlayKey = "";
            layer.lastTileKey = "";
          }
          this._clearMacroRoofDepthMeshes?.();
          this.lightBatch?.disposeBakedRoofMask?.();
          this.lightBatch?.invalidateUniformCache?.();
          this._syncIndoorLightVisibility?.();
          this._bakeRoofMask(this.visibleLevelLayers, canvas.scene?.id, canvas.level?.id);
          if (this.tokenStreamer?.impostors?.atlasTexture?.baseTexture) {
            this.tokenStreamer.impostors.atlasDirty = true;
            this.tokenStreamer.impostors.flush({ forceAtlas: true });
          }
          this._markDepthDirty({ elev: true, syncElev: true });
          this._occlusionDirty = true;
          this.invalidateShowstopperSurfaces?.();
          this.updatePyramid();
        };
        if (this._mounting && this._mountPromise) {
          this._mountPromise.finally(() => runRestore());
          return;
        }
        runRestore();
      };
      glView.addEventListener("webglcontextlost", this._webglContextLostFn, false);
      glView.addEventListener("webglcontextrestored", this._webglContextRestoredFn, false);
    }

    // Soft lighting/coloration/fog blur does not need 2x HiDPI FBO fill-rate
    // (keep `effects.background.lighting` at full native resolution so lights with contrast/saturation stay sharp).
    this._capFilterResolution(canvas.effects?.coloration?.filter, 1.0);
    this._capFilterResolution(canvas.effects?.illumination?.filter, 1.0);
    for (const f of canvas.visibility?.filters || []) {
      this._capFilterResolution(f, 1.0);
    }

    // Respect user anti-aliasing mode (Auto uses fast FXAA on 2x HiDPI and native SMAA on 1x)
    syncStageAntiAliasing();
    this._syncInterfaceVoidFilter();

    // Pause redundant per-frame CanvasDepthMask full-scene re-renders while camera & tokens are idle
    if (canvas.masks?.depth) {
      this._origDepthAutoRender = canvas.masks.depth._blStdOrigAutoRender !== undefined
        ? canvas.masks.depth._blStdOrigAutoRender
        : canvas.masks.depth.autoRender;
      delete canvas.masks.depth._blStdOrigAutoRender;
      canvas.masks.depth.autoRender = false;
      this._depthDirty = true;
      canvas.masks.depth.renderDirty = true;
    }

    // Prevent PIXI TextureGCSystem from silently evicting _glTextures out from under our byte-budgeted LRUTextureManager
    if (canvas.app?.renderer?.textureGC && PIXI?.GC_MODES?.MANUAL !== undefined) {
      this._origTextureGcMode = canvas.app.renderer.textureGC.mode;
      canvas.app.renderer.textureGC.mode = PIXI.GC_MODES.MANUAL;
    }

    // Load virtual wall/light/sound/tile edits and persisted doorStates before mounting chunkStreamer & GPU light batch
    this._loadWallEdits(scene);
    this._loadLightEdits(scene);
    this._loadSoundEdits(scene);
    this._loadTileEdits(scene);
    this._restoreDoorStates(scene);

    // Mount chunked world streamer BEFORE lightBatch & first updateAll
    this.chunkStreamer.mount(layers);

    // Kick off z=0 base pyramid WebP fetch+decode in worker pool immediately so it overlaps with IDB hydration & light batching
    const preloadTasks = [];
    for (const layer of layers) {
      if (layer.hasPyramid) {
        preloadTasks.push(this.texMgr.load(`${layer.pyramidBaseUrl}/0/0_0.webp`, { mipmap: true, isPinned: true }));
      }
      if (layer.hasForegroundPyramid && this.hasForegroundTile(layer, 0, 0, 0)) {
        preloadTasks.push(this.texMgr.load(`${layer.foregroundPyramidBaseUrl}/0/0_0.webp`, { mipmap: true, isPinned: true }));
      }
    }

    // Hydrate cached shadow polygons from IndexedDB before setting active=true
    const worldId = game.world?.id || "world";
    const visibleLevelIds = layers.map(l => l.level.id);
    const yieldMountFrame = () => (
      typeof globalThis.requestAnimationFrame === "function"
        ? new Promise((r) => globalThis.requestAnimationFrame(r))
        : Promise.resolve()
    );
    await this.lightBatch.hydratePolyCacheFromDB(worldId, scene.id, visibleLevelIds);
    // Break out of the synchronous `canvasReady` / `VIDEO.oncanplay` microtask when caches hit
    // in-memory so Boundless mount work never stacks onto vanilla `canvas.draw()` into one LoAF.
    await yieldMountFrame();
    if (this._mountGen !== mountGen || !globalThis.canvas?.ready || !globalThis.canvas?.app?.ticker || canvas.scene?.id !== scene.id || canvas.level?.id !== mountedLevelId) {
      if (this._mountGen === mountGen) this.unmount();
      return;
    }

    const pxPerFt = canvas.dimensions.size / Math.max(0.001, Number(canvas.dimensions.distance) || 5);
    const hasAnyOverlays = layers.some(l => l.spec?.overlays && (Array.isArray(l.spec.overlays) ? l.spec.overlays.length > 0 : Object.keys(l.spec.overlays).length > 0));
    this._waitingForRoofsBeforeIndoor = hasAnyOverlays;
    this.lightBatch.hideIndoorLights = hasAnyOverlays;
    const tLightBuildStart = performance.now();
    this.lightBatch.build(
      layers,
      pxPerFt,
      (lid, kind, sk, idx, raw) => this.resolveVirtualWall(lid, kind, sk, idx, raw),
      (lid, sk, idx, raw, lvl) => this.resolveVirtualLight(lid, sk, idx, raw, lvl),
      {
        ...this._getLightBatchBuildOpts(),
        timeSliceThreshold: 80,
        syncBudgetMs: 14,
        deferredBudgetMs: 8,
        onDeferredPolysReady: () => {
          if (!this.active || this._mountGen !== mountGen || canvas.scene?.id !== scene.id) return;
          this.scheduleLightBatchRebuild();
          this.lightBatch.persistPolyCacheToDB(worldId, scene.id, visibleLevelIds).catch(() => {});
        }
      }
    );
    if (this.lightBatch.lastPolyCacheMisses > 0 && this.lightBatch._deferredBakeRaf === null) {
      this.lightBatch.persistPolyCacheToDB(worldId, scene.id, visibleLevelIds).catch(() => {});
    }
    this.lightBatch.attachTo(canvas.effects);

    const tPreloadStart = performance.now();
    await Promise.all(preloadTasks);
    if (
      (preloadTasks.length > 0 && (performance.now() - tPreloadStart) >= 2) ||
      (performance.now() - tLightBuildStart) >= 6
    ) {
      // Break out of TileWorkerPool's `Worker.onmessage` microtask or heavy warm `lightBatch.build()`
      // so subsystem mount & pyramid sync never stack into a single >50ms LoAF frame.
      await yieldMountFrame();
    }
    if (this._mountGen !== mountGen) return;
    if (!globalThis.canvas?.ready || !globalThis.canvas?.app?.ticker || canvas.scene?.id !== scene.id || canvas.level?.id !== mountedLevelId) {
      this.unmount();
      return;
    }

    // All async pre-mount steps succeeded — publish `active = true` atomically before synchronous subsystem mount
    this.active = true;
    this.syncZoomLimits({ animate: false });

    // Asynchronously bake 2048x2048 pixel-accurate roof alpha mask so macro lighting (localZ < 5) matches depthMask 1:1
    this._bakeRoofMask(layers, scene.id, mountedLevelId);

    // Warm z=1 tiles silently in background at lower priority so saved tactical views decode on-screen tiles first
    for (const layer of layers) {
      const z1TileSz = this._getPyramidTileSize(layer, 1);
      const maxX1 = Math.min(1, Math.floor((Math.max(1, layer.bounds?.w || layer.worldPx) - 0.001) / z1TileSz));
      const maxY1 = Math.min(1, Math.floor((Math.max(1, layer.bounds?.h || layer.worldPx) - 0.001) / z1TileSz));
      if (layer.hasPyramid && layer.maxZoomZ >= 1 && !(this._getCompactResidentZ?.(layer) > 1)) {
        for (let y = 0; y <= maxY1; y++) for (let x = 0; x <= maxX1; x++) {
          this.texMgr.load(`${layer.pyramidBaseUrl}/1/${x}_${y}.webp`, { mipmap: true, isPinned: true, priority: 2 });
        }
      }
      if (layer.hasForegroundPyramid && layer.foregroundMaxZoomZ >= 1) {
        const fgBase = layer.foregroundPyramidBaseUrl;
        for (let y = 0; y <= maxY1; y++) for (let x = 0; x <= maxX1; x++) {
          if (this.hasForegroundTile(layer, 1, x, y)) {
            this.texMgr.load(`${fgBase}/1/${x}_${y}.webp`, { mipmap: true, isPinned: true, priority: 2 });
          }
        }
      }
    }

    // Mount permanent z=0 base layer for every visible pyramid level (background and optional foreground walls)
    for (const layer of layers) {
      if (layer.hasPyramid) {
        const baseKey = `${layer.level.id}::0_0_0`;
        if (!this.tilesByKey.has(baseKey)) {
          this.ensureTile(layer, {
            key: baseKey,
            levelId: layer.level.id,
            channel: "bg",
            z: 0, x: 0, y: 0,
            src: `${layer.pyramidBaseUrl}/0/0_0.webp`
          }, true);
        }
      }
      if (layer.hasForegroundPyramid && this.hasForegroundTile(layer, 0, 0, 0)) {
        const fgBaseKey = `${layer.level.id}::fg::0_0_0`;
        if (!this.tilesByKey.has(fgBaseKey)) {
          this.ensureTile(layer, {
            key: fgBaseKey,
            levelId: layer.level.id,
            channel: "fg",
            z: 0, x: 0, y: 0,
            src: `${layer.foregroundPyramidBaseUrl}/0/0_0.webp`
          }, true);
        }
      }
    }

    // Ticker drives buttery-smooth 160ms alpha crossfades & lazy depth updates
    this.tickerFn = () => this.stepCrossfades(canvas.app.ticker.deltaMS || 16.6);
    canvas.app.ticker.add(this.tickerFn);

    // Mount high-res chunked Fog of War, native wall/door/layer editors, token virtualization streamer, and macro selection overlay
    this.fogManager.mount(scene);
    this.wallEditor.mount();
    this.layerEditors.mount();
    this.tokenStreamer.mount(scene);
    this.selectionOverlay.mount();

    this._mounting = false;
    if (PERF_CONFIG.perfEnabled && canvas?.ready) {
      applyLightingRenderScale(true);
    }
    if (this._pendingSceneUpdates?.length) {
      const queued = this._pendingSceneUpdates.splice(0);
      const fogMgr = this.fogManager;
      if (fogMgr) {
        const fogLid = fogMgr.levelId;
        for (const q of queued) {
          const fc = q.changes?.flags?.[MODULE_ID];
          if (!fc || typeof fc !== "object") continue;
          if (fc.fogBrush?.id) fogMgr._seenBrushIds?.delete?.(fc.fogBrush.id);
          const qReset = Number(fc.fogResetAt?.[fogLid]) || 0;
          if (qReset > 0 && fogMgr._lastHandledResetAt >= qReset) {
            fogMgr._lastHandledResetAt = qReset - 1;
          }
        }
      }
      for (const q of queued) {
        if (!this.active) break;
        this.onSceneUpdate(scene, q.changes, q.userId);
      }
      if (!this.active) return;
    }
    this.updatePyramid();
    this.syncZoomLimits({ animate: false });
    this._depthElevSyncNeeded = true;

    // Yield one frame after z=0 tiles & pyramid are live before mounting dynamic light bubbles
    // and firing third-party `boundlessMount` hooks so level switches stay under 50ms LoAF threshold.
    await yieldMountFrame();
    if (!this.active || this._mountGen !== mountGen || !globalThis.canvas?.ready || !globalThis.canvas?.app?.ticker || canvas.scene?.id !== scene.id || canvas.level?.id !== mountedLevelId) {
      return;
    }
    this.updateSimAndLightBubbles(true, { skipSyncPerception: true });

    const lvlSummary = layers.map(l => `${l.level.name}[${l.level.elevation?.bottom}..${l.level.elevation?.top}]`).join(", ");
    console.log(
      `${MODULE_ID} | Mounted level "${canvas.level?.name}" | Visible Boundless layers: ${lvlSummary} | ` +
      `GPU light batch: ${this.lightBatch.totalLights} lights (${this.lightBatch.totalVertices} verts).`
    );
    this._emit("mount", { scene });
    Hooks.callAll("boundlessMount", this);
    this._scheduleIdleLevelPrewarm(scene, cfg || {}, sceneManifest, mountGen);
    this._scheduleCompactResidentPrewarm?.(mountGen);
  }

  /**
   * Subscribe to Boundless lifecycle events ("mount", "unmount", "virtualTileMount", "virtualTileRetire", "overlayMount", "overlayRetire", "dynamicLightMount", "dynamicLightRetire").
   * Returns an unsubscribe function.
   */
  on(event, fn) {
    if (typeof event !== "string" || typeof fn !== "function") return () => {};
    let set = this._eventListeners.get(event);
    if (!set) {
      set = new Set();
      this._eventListeners.set(event, set);
    }
    set.add(fn);
    return () => this.off(event, fn);
  }

  off(event, fn) {
    const set = this._eventListeners.get(event);
    if (!set) return;
    set.delete(fn);
    if (set.size === 0) this._eventListeners.delete(event);
  }

  _emit(event, payload) {
    const set = this._eventListeners.get(event);
    if (!set || set.size === 0) return;
    for (const fn of [...set]) {
      try {
        fn(payload);
      } catch (err) {
        console.error(`${MODULE_ID} | Event listener error (${event}):`, err);
      }
    }
  }

  updateAll(force = false, opts = undefined) {
    this.updatePyramid();
    if (force) {
      this.updateSimAndLightBubbles(true, opts);
    }
  }

  unmount({ clearTextures = false } = {}) {
    const wasActive = this.active;
    const prevSceneId = this._mountedSceneId;
    this.active = false;
    this._mountedSceneId = null;
    this._mounting = false;
    this._pendingSceneUpdates = [];
    this._localEditEchoCounts?.clear?.();
    this._mountGen++;
    this._prewarmGen++;
    this._cancelIdleLevelPrewarm();
    this._cancelCompactResidentPrewarm?.();
    if (this._vpLightSyncTimer) {
      clearTimeout(this._vpLightSyncTimer);
      this._vpLightSyncTimer = null;
    }
    this._vpLightSyncDueAt = 0;
    if (this._zoomSettleTimer) {
      clearTimeout(this._zoomSettleTimer);
      this._zoomSettleTimer = null;
    }
    this._lastRoofOccSyncSig = "";
    this.manifest = null;
    if (this._webglContextLostFn && this._webglContextLostView) {
      this._webglContextLostView.removeEventListener("webglcontextlost", this._webglContextLostFn, false);
    }
    if (this._webglContextRestoredFn && this._webglContextLostView) {
      this._webglContextLostView.removeEventListener("webglcontextrestored", this._webglContextRestoredFn, false);
    }
    this._webglContextLostFn = null;
    this._webglContextRestoredFn = null;
    this._webglContextLostView = null;
    this.isCameraFlying = false;
    this._lastPanMs = 0;
    this._camPrevX = null;
    this._camPrevY = null;
    this._camPrevScale = null;
    this._camPrevMs = 0;
    this._camVelX = 0;
    this._camVelY = 0;
    this._camZoomVel = 0;
    this._lastFastZoomMs = 0;
    this._pruneNeeded = false;
    this._lastOccRefreshMs = 0;
    this._showstopperDirty = false;
    this._lastShowstopperMs = 0;
    this._vtIdleCleanupNeeded = false;

    this.fogManager.unmount();
    if (wasActive) {
      this._emit("unmount", {});
      Hooks.callAll("boundlessUnmount", this);
    }
    this.layerEditors.unmount();
    this.wallEditor.unmount();
    this.selectionOverlay.unmount();
    this.tokenStreamer.unmount();
    this.chunkStreamer.unmount();
    this.audioStreamer.unmount();
    this.wallEdits.clear();
    this._movedWallsCacheSig = null;
    this._movedWallsCacheMap = null;
    this.lightEdits.clear();
    this.soundEdits.clear();
    this.tileEdits.clear();
    this._resolvedTileCache = null;
    this._resolvedTileCacheRev = -1;
    this._lightRebuildScheduled = false;
    this._chunkRefreshQueued = false;
    this._chunkRefreshNeedPyramid = false;
    this._chunkRoofBakeLayer = null;
    this._chunkRoofBakeChunkData = null;
    this._lastRoofOccH1 = 0;
    this._lastRoofOccH2 = 0;
    this._lastRoofOccCount = -1;
    this._vpAnimLightsActive = false;
    if (this._lightRefreshAudioTimer) { clearTimeout(this._lightRefreshAudioTimer); this._lightRefreshAudioTimer = null; }
    this._lastLightRefreshAudioMs = 0;
    if (this._sightBubbleTimer) { clearTimeout(this._sightBubbleTimer); this._sightBubbleTimer = null; }
    this._lastSightBubbleMs = 0;
    this._hadVisionSources = false;

    if (this.tickerFn && canvas?.app?.ticker) {
      canvas.app.ticker.remove(this.tickerFn);
    }
    this.tickerFn = null;

    for (const filter of this._boundlessCapFilters) {
      try { delete filter._blBoundlessMaxRes; } catch {}
    }
    this._boundlessCapFilters.clear();

    for (const [filter, origDesc] of this._patchedFilters) {
      try {
        if (origDesc) {
          Object.defineProperty(filter, "resolution", origDesc);
        } else {
          delete filter.resolution;
        }
      } catch {}
    }
    this._patchedFilters.clear();

    if (this._origIfVoidEnabled !== null) {
      const ifVoid = canvas.interface?.filters?.find(f => f?.constructor?.name === "VoidFilter");
      if (ifVoid) ifVoid.enabled = this._origIfVoidEnabled;
      this._origIfVoidEnabled = null;
    }

    if (!this.active && canvas?.ready) {
      applyLightingRenderScale(true);
    }

    if (canvas?.effects?.darkness) canvas.effects.darkness.visible = true;
    if (canvas?.effects?.background?.lighting) canvas.effects.background.lighting.visible = true;
    if (canvas?.effects?.coloration) canvas.effects.coloration.visible = true;

    if (this._origDepthAutoRender !== null) {
      if (canvas?.masks?.depth) {
        canvas.masks.depth.autoRender = this._origDepthAutoRender;
        canvas.masks.depth.renderDirty = true;
      }
      this._origDepthAutoRender = null;
    }

    if (this._origTextureGcMode !== null) {
      if (canvas?.app?.renderer?.textureGC) {
        canvas.app.renderer.textureGC.mode = this._origTextureGcMode;
      }
      this._origTextureGcMode = null;
    }

    if (this._origScaleMin !== null || this._origScaleMax !== null) {
      if (canvas?.dimensions?.scale) {
        if (this._origScaleMin !== null) canvas.dimensions.scale.min = this._origScaleMin;
        if (this._origScaleMax !== null) canvas.dimensions.scale.max = this._origScaleMax;
      }
      this._origScaleMin = null;
      this._origScaleMax = null;
    }
    this._worldMinScale = WORLD_MIN_SCALE;

    for (const [, bgMesh] of this._hiddenNativeLevelBg) {
      if (bgMesh && !bgMesh.destroyed) bgMesh.visible = true;
    }
    this._hiddenNativeLevelBg.clear();
    for (const [, fgMesh] of this._hiddenNativeLevelFg) {
      if (fgMesh && !fgMesh.destroyed) fgMesh.visible = true;
    }
    this._hiddenNativeLevelFg.clear();

    this.pendingTileMounts = [];
    this.pendingOverlayMounts = [];
    this._pendingOverlayKeys.clear();
    this.pendingVirtualTileMounts = [];
    this._pendingVirtualTileKeys.clear();
    this._roofTokenOccDirty = false;
    this._waitingForRoofsBeforeIndoor = false;
    this._roofMaskBaking = false;
    this._roofMaskGen++;
    this._bakingRoofMaskUrls?.clear?.();
    this._depthDirty = false;
    this._depthElevSyncNeeded = false;

    for (const [, data] of this.simSectors) {
      if (data.level?.edges) {
        for (const eid of data.edgeIds) data.level.edges.delete(eid);
      }
    }
    for (const timerId of this.closingDoorTimers.values()) clearTimeout(timerId);
    this.closingDoorTimers.clear();
    this._pendingDoorCommits?.clear?.();
    this._doorCommitQueue?.clear?.();
    this.simSectors.clear();
    this.doorStates.clear();
    this.openDoors.clear();

    for (const [lid, ls] of this.dynamicLights) {
      this._emit("dynamicLightRetire", { id: lid, light: ls, meta: this.lightBatch.lightMetaById.get(lid) || null });
      if (ls && !ls.destroyed) {
        try { ls.destroy(); } catch {}
      }
    }
    this.dynamicLights.clear();
    this._lightFades.clear();
    this._lastActorSimKey = "";
    this.lightBatch.destroy();
    this._clearMacroRoofDepthMeshes?.();
    this.lightBatch.disposeBakedRoofMask();
    this.lightBatch.hideIndoorLights = false;
    this._updatingBubbles = false;

    const destroyMeshSafe = (m) => {
      if (!m) return;
      m.debounceSetOcclusion?.cancel?.();
      cleanupMeshShowstopperDof(m, { destroy: true });
      m.parent?.removeChild(m);
      if (!m.destroyed) m.destroy();
    };

    for (const [, e] of this.tilesByKey) {
      destroyMeshSafe(e.mesh);
    }
    this.tilesByKey.clear();

    for (const tok of this._roofHiddenTokens) {
      if (tok && !tok.destroyed) {
        tok.renderable = true;
        restoreTokenMeshVisibility(tok);
      }
    }
    this._roofHiddenTokens.clear();
    this._revealTileKeys.clear();

    for (const [, ov] of this.activeOverlays) {
      destroyMeshSafe(ov.wallsMesh);
      destroyMeshSafe(ov.roofMesh);
    }
    this.activeOverlays.clear();
    this.overlayPending.clear();

    for (const [, vt] of this.activeVirtualTiles) {
      destroyMeshSafe(vt.mesh);
    }
    this.activeVirtualTiles.clear();
    this.virtualTilePending.clear();
    this._trackedOccVirtualTiles.clear();

    for (const m of this.meshPool) destroyMeshSafe(m);
    this.meshPool = [];

    this.levelLayers.clear();
    this.visibleLevelLayers = [];
    this._orderedLayersSrc = null;
    this._orderedLayersCache = null;
    this._orderedLayersViewId = "";
    if (clearTextures) {
      this.clearSceneCache();
    } else {
      // Keep decoded GPU textures & baked light shadow polygons warm across same-scene level switches;
      // mount() clears both immediately if the next scene has a different scene.id.
      if (prevSceneId) this._cachedSceneId = prevSceneId;
      this.texMgr.cancelInflight();
    }
    this.lastSimKey = "";
    this.lastDynLightKey = "";
    this.lastTargetZ = -1;
    this._tilesDirty = false;
    this._occlusionDirty = false;
    this._defineSurfaceCacheRef = null;
    this._defineSurfaceCacheRev = -1;
    this._defineSurfaceCacheLen = -1;
    this._defineSurfaceCacheVal = false;
  }
}

function installPrototypeMixins(proto, ...mixins) {
  for (const mixin of mixins) {
    for (const [key, fn] of Object.entries(mixin)) {
      if (Object.prototype.hasOwnProperty.call(proto, key)) {
        throw new Error(`Boundless prototype mixin collision: ${key}`);
      }
      Object.defineProperty(proto, key, {
        value: fn,
        writable: true,
        configurable: true,
        enumerable: false
      });
    }
  }
}

installPrototypeMixins(
  MegaWorld1000.prototype,
  pyramidMethods,
  overlayMethods,
  lightingMethods,
  editsMethods
);

const controller = new MegaWorld1000();
controller.perf = {
  config: PERF_CONFIG,
  stats: perfStats,
  resetStats: resetPerfStats,
  status: getPerfStatus,
  invalidateGeometry: invalidateCpuGeometry,
  benchmark: async (...args) => {
    const { runPerfBenchmark } = await import("./perf-benchmark.mjs");
    return runPerfBenchmark(...args);
  },
  cssBisect: async (opts) => {
    const { cssBisect } = await import("./perf-diagnostics.mjs");
    return cssBisect(opts);
  },
  insertTest: async (opts) => {
    const { insertTest } = await import("./perf-diagnostics.mjs");
    return insertTest(opts);
  },
  quickCheck: async (opts) => {
    const { quickCheck } = await import("./perf-diagnostics.mjs");
    return quickCheck(opts);
  },
  profiler: {
    start: async (opts) => {
      const { renderProfiler } = await import("./perf-diagnostics.mjs");
      return renderProfiler.start(opts);
    },
    stop: async () => {
      const { renderProfiler } = await import("./perf-diagnostics.mjs");
      return renderProfiler.stop();
    },
    report: async () => {
      const { renderProfiler } = await import("./perf-diagnostics.mjs");
      return renderProfiler.report();
    },
    copy: async () => {
      const { renderProfiler } = await import("./perf-diagnostics.mjs");
      return renderProfiler.copy();
    },
    clear: async () => {
      const { renderProfiler } = await import("./perf-diagnostics.mjs");
      return renderProfiler.clear();
    }
  }
};
registerWallEditorControls(controller);
registerLayerEditorControls(controller);
registerBoundlessHooks(controller);

globalThis.Boundless = controller;
export { controller as Boundless };
