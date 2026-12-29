import test from "node:test";
import assert from "node:assert/strict";
import { installFoundryMocks } from "./helpers/foundry-mock.mjs";

const { MockLightSource, makeLevel } = installFoundryMocks();
const mod = await import("../scripts/boundless.mjs");
const { parseSparseTileSet } = mod;
const b = globalThis.Boundless;

test("parseSparseTileSet normalizes object and array formats", () => {
  assert.equal(parseSparseTileSet(null), null);
  const sObj = parseSparseTileSet({ "0": ["0_0"], "2": ["1_3.webp", [2, 1]] });
  assert.deepEqual([...sObj].sort(), ["0/0_0", "2/1_3", "2/2_1"]);
  const sArr = parseSparseTileSet(["0/0_0", "3_4_5", "1/0_1.webp"]);
  assert.deepEqual([...sArr].sort(), ["0/0_0", "1/0_1", "3/4_5"]);
});

test("foreground pyramid meshes sort above tokens, below roofs and upper floors, and keep z=0 depth on multi-level scenes", () => {
  const lvl0 = canvas.level;
  const lvl1 = makeLevel("lvl1", 1, 20, 40);
  const layer0 = b._normalizeLevelSpec({
    worldPx: 32000, tilePx: 1024, maxZoomZ: 5,
    pyramidBaseUrl: "maps/city/bg",
    foregroundPyramidBaseUrl: "maps/city/fg",
    foregroundTiles: { "0": ["0_0"], "2": ["1_1"] }
  }, lvl0, {});
  const layer1 = b._normalizeLevelSpec({
    worldPx: 32000, tilePx: 1024, maxZoomZ: 5, pyramidBaseUrl: "maps/city/bg2"
  }, lvl1, {});

  assert.equal(b.resolveForegroundPyramidTile(layer0, 2, 0, 0), null);
  assert.equal(b.resolveForegroundPyramidTile(layer0, 2, 1, 1)?.key, "lvl0::fg::2_1_1");

  b.visibleLevelLayers = [layer0, layer1];
  const fakeTex = new PIXI.Texture();
  const bgZ0 = {
    key: "lvl0::0_0_0", levelId: "lvl0", channel: "bg", layer: layer0,
    z: 0, x: 0, y: 0, src: "maps/city/bg/0/0_0.webp", tint: 0xffffff,
    x0: 0, y0: 0, sizePx: 32000, ready: false, mesh: null, alpha: 1, fadingOut: false, desired: true
  };
  const fgZ2 = {
    key: "lvl0::fg::2_1_1", levelId: "lvl0", channel: "fg", layer: layer0,
    z: 2, x: 1, y: 1, src: "maps/city/fg/2/1_1.webp", tint: 0xffffff,
    x0: 8000, y0: 8000, sizePx: 8000, ready: false, mesh: null, alpha: 1, fadingOut: false, desired: true
  };
  b.tilesByKey.set(bgZ0.key, bgZ0);
  b.tilesByKey.set(fgZ2.key, fgZ2);
  b._mountTileMesh(bgZ0, fakeTex, true);
  b._mountTileMesh(fgZ2, fakeTex, true);

  assert.equal(bgZ0.mesh.restrictsLight, true, "multi-level z=0 writes depth to block lower-level lights");
  assert.equal(fgZ2.mesh.elevation, 20);
  assert.equal(fgZ2.mesh.sortLayer, 0);
  assert.equal(fgZ2.mesh.sort, -180);
  assert.equal(fgZ2.mesh.restrictsLight, false);
  assert.notEqual(fgZ2.mesh.pluginName, "batch", "foreground SURFACE occlusion must not be downgraded to plain PIXI batch");
  assert.equal(fgZ2.mesh._occludedBySameElevationSurfaces, false);

  b.retireMesh(bgZ0.mesh);
  b.retireMesh(fgZ2.mesh);
  b.tilesByKey.clear();
  b.visibleLevelLayers = [];
});

test("dynamicLightMount and dynamicLightRetire emit with full extra style fields", () => {
  const rawLight = [1000, 2000, 60, 30, "#ffcc80", 0.7, "sunburst", 25, {
    speed: 5, intensity: 6, coloration: 3, attenuation: 0.8, luminosity: 0.9, angle: 90, rotation: 45
  }];
  const layer = {
    level: canvas.level, simGrid: 4, simSectorPx: 2500,
    spec: { simGrid: 4, simSectorPx: 2500, sectors: { "0_0": { l: [rawLight], w: [], d: [] } } }
  };
  b.lightBatch.build([layer], 20, null, (lid, sk, idx, raw, lvl) => b.resolveVirtualLight(lid, sk, idx, raw, lvl));

  const log = [];
  const offM = b.on("dynamicLightMount", (p) => log.push({ ev: "m", id: p.id, data: p.light.data }));
  const offR = b.on("dynamicLightRetire", (p) => log.push({ ev: "r", id: p.id, destroyed: p.light.destroyed }));

  b.active = true;
  b.visibleLevelLayers = [layer];
  b.levelLayers.set("lvl0", layer);
  canvas.effects.visionSources = new Set([{ active: true, x: 1000, y: 2000, elevation: 0, data: { level: "lvl0" } }]);
  b.updateSimAndLightBubbles(true);

  assert.equal(log.length, 1);
  assert.deepEqual(log[0].data.animation, { type: "sunburst", speed: 5, intensity: 6 });
  assert.equal(log[0].data.coloration, 3);
  assert.equal(log[0].data.attenuation, 0.8);
  assert.equal(log[0].data.luminosity, 0.9);

  MockLightSource.destroyedIds.length = 0;
  canvas.effects.visionSources = new Set();
  b.updateSimAndLightBubbles(true);
  assert.equal(log.length, 2);
  assert.equal(log[1].ev, "r");
  assert.equal(log[1].destroyed, false, "retire emitted before destroy()");
  assert.ok(MockLightSource.destroyedIds.includes("MegaLight.lvl0::0_0_0"));

  offM();
  offR();
  b.unmount({ clearTextures: true });
});

test("unmount preserves texMgr cache across same-scene level switches and clears on scene switch", async () => {
  b.texMgr.workerPool._supported = true;
  b.texMgr.workerPool.decode = async () => ({ width: 256, height: 256, close() {} });
  await b.texMgr.load("maps/city/0/0_0.webp", { isPinned: true });
  b._mountedSceneId = "sceneA";
  b._cachedSceneId = "sceneA";
  b.active = true;

  // Same-scene level teardown keeps cache warm
  b.unmount();
  assert.equal(b.texMgr.lru.size, 1);
  assert.equal(b._cachedSceneId, "sceneA");

  // Explicit scene switch (or mounting sceneB) clears VRAM cache
  b.mount({ id: "sceneB", flags: {}, levels: [] });
  assert.equal(b.texMgr.lru.size, 0);
  assert.equal(b._cachedSceneId, null);
});

test("getLevelCacheSigFn handles openDoors Map keys and wallEdits without throwing", () => {
  b.openDoors.set("lvl0::1_2_0", { levelId: "lvl0" });
  b.openDoors.set("lvl1::0_0_0", { levelId: "lvl1" });
  const opts = b._getLightBatchBuildOpts();
  const s0 = opts.getLevelCacheSigFn("lvl0");
  const s1 = opts.getLevelCacheSigFn("lvl1");
  assert.ok(s0.includes("1_2_0"));
  assert.ok(!s0.includes("0_0_0"));
  assert.ok(s1.includes("0_0_0"));
  b.openDoors.clear();
});

test("computeSmartSelectAllPlan implements safe two-stage Ctrl+A on global and large scenes", async () => {
  const { computeSmartSelectAllPlan } = await import("../scripts/boundless-selection.mjs");

  // Small standard scene keeps 100% native Foundry behavior
  const small = computeSmartSelectAllPlan({
    isBoundless: false, totalOnLevel: 25, inViewCount: 10, lastState: null, nowMs: 1000, layerName: "tokens", levelId: "lvl0"
  });
  assert.equal(small.action, "native");

  // 1st Ctrl+A on Boundless map selects only viewport and prompts for level expansion
  const first = computeSmartSelectAllPlan({
    isBoundless: true, totalOnLevel: 147, inViewCount: 22, lastState: null, nowMs: 1000, layerName: "tokens", levelId: "lvl0"
  });
  assert.equal(first.action, "viewport");
  assert.equal(first.notify, true);
  assert.ok(first.nextState);

  // 2nd Ctrl+A within 2.5s on same layer & level expands to entire level
  const second = computeSmartSelectAllPlan({
    isBoundless: true, totalOnLevel: 147, inViewCount: 22, lastState: first.nextState, nowMs: 2200, layerName: "tokens", levelId: "lvl0"
  });
  assert.equal(second.action, "level");
  assert.equal(second.nextState, null);

  // After 2.5s window expires, starts fresh at viewport again
  const expired = computeSmartSelectAllPlan({
    isBoundless: true, totalOnLevel: 147, inViewCount: 22, lastState: first.nextState, nowMs: 4000, layerName: "tokens", levelId: "lvl0"
  });
  assert.equal(expired.action, "viewport");

  // Switching layer or level resets repeat state
  const diffLayer = computeSmartSelectAllPlan({
    isBoundless: true, totalOnLevel: 147, inViewCount: 22, lastState: first.nextState, nowMs: 1500, layerName: "walls", levelId: "lvl0"
  });
  assert.equal(diffLayer.action, "viewport");

  // Empty viewport prompts to press again for full level
  const emptyVp = computeSmartSelectAllPlan({
    isBoundless: true, totalOnLevel: 147, inViewCount: 0, lastState: null, nowMs: 1000, layerName: "tokens", levelId: "lvl0"
  });
  assert.equal(emptyVp.action, "prompt-level-empty");
  const expandAfterEmpty = computeSmartSelectAllPlan({
    isBoundless: true, totalOnLevel: 147, inViewCount: 0, lastState: emptyVp.nextState, nowMs: 1800, layerName: "tokens", levelId: "lvl0"
  });
  assert.equal(expandAfterEmpty.action, "level");

  // When all objects are already in viewport, select without noisy notification
  const allInView = computeSmartSelectAllPlan({
    isBoundless: true, totalOnLevel: 12, inViewCount: 12, lastState: null, nowMs: 1000, layerName: "tokens", levelId: "lvl0"
  });
  assert.equal(allInView.action, "viewport");
  assert.equal(allInView.notify, false);
});

test("onSceneUpdate with manifestRev clears texMgr cache, missingSrcs, manifestCache, and _prewarmedLevels on same scene (#4)", async () => {
  b.texMgr.workerPool._supported = true;
  b.texMgr.workerPool.decode = async () => ({ width: 256, height: 256, close() {} });
  await b.texMgr.load("maps/city/0/0_0.webp", { isPinned: true });
  b.texMgr.missingSrcs.add("maps/city/fg/0/0_0.webp");
  b.manifestCache.set("maps/city/manifest.json", { worldPx: 32000 });
  b._prewarmedLevels.add("lvl1");
  b._mountedSceneId = "sceneA";
  b._cachedSceneId = "sceneA";
  b.active = true;

  const scene = {
    id: "sceneA",
    flags: { boundless: { enabled: false, manifestUrl: "maps/city/manifest.json", manifestRev: 2 } },
    levels: []
  };
  canvas.scene = scene;
  b.onSceneUpdate(scene, { flags: { boundless: { manifestRev: 2 } } });

  assert.equal(b.texMgr.lru.size, 0, "stale textures evicted on manifestRev");
  assert.equal(b.texMgr.pinned.size, 0, "pinned textures cleared on manifestRev");
  assert.equal(b.texMgr.missingSrcs.size, 0, "404 cache cleared on manifestRev");
  assert.equal(b.manifestCache.has("maps/city/manifest.json"), false, "manifestCache evicted");
  assert.equal(b._prewarmedLevels.size, 0, "_prewarmedLevels cleared");
  b.unmount({ clearTextures: true });
});

test("_bakeRoofMaskFromList protects baking URLs from LRU prune and guards destroyed maskTex (#10)", async () => {
  const prevRaf = globalThis.requestAnimationFrame;
  const prevSprite = PIXI.Sprite;
  const prevRT = PIXI.RenderTexture;
  const prevRenderer = canvas.app.renderer;
  try {
    let inUseDuringBake = null;
    let boundCount = 0;
    let spriteCreated = 0;
    const fakeTex = new PIXI.Texture();
    const fakeRT = { destroyed: false, destroy() { this.destroyed = true; }, baseTexture: { uid: 99, destroyed: false } };

    PIXI.Sprite = class { constructor(tex) { spriteCreated++; assert.equal(tex.destroyed, false); } };
    PIXI.RenderTexture = { create: () => fakeRT };
    canvas.app.renderer = {
      resolution: 1,
      gl: { isContextLost: () => false, getParameter: () => 2048, MAX_TEXTURE_SIZE: 1 },
      texture: { bind(bt) { assert.equal(bt.destroyed, false); boundCount++; } },
      render() {}
    };

    const origLoad = b.texMgr.load.bind(b.texMgr);
    let destroyOnFirstRaf = false;
    globalThis.requestAnimationFrame = (fn) => {
      if (destroyOnFirstRaf) {
        destroyOnFirstRaf = false;
        fakeTex.destroy(true);
      } else {
        inUseDuringBake = b._collectInUseTextures();
      }
      queueMicrotask(() => fn(performance.now()));
      return 1;
    };

    b.active = true;
    canvas.scene = { id: "sceneA", walls: [], lights: [] };
    canvas.level = makeLevel("lvl0", 0, 0, 20);
    b.texMgr.load = async () => fakeTex;

    // 1. URL is protected in _collectInUseTextures() while baking and cleaned up afterwards
    await b._bakeRoofMaskFromList([], {
      roofMaskUrl: "maps/city/roof_mask.webp",
      sceneId: "sceneA",
      mountedLevelId: "lvl0"
    });
    assert.ok(inUseDuringBake?.has("maps/city/roof_mask.webp"), "roofMaskUrl protected from LRU prune during bake");
    assert.equal(b._bakingRoofMaskUrls?.size ?? 0, 0, "baking URLs cleared in finally");
    assert.equal(boundCount, 1);
    assert.equal(spriteCreated, 1);

    // 2. If maskTex is externally destroyed during rAF yield, bind() and Sprite() are skipped safely
    destroyOnFirstRaf = true;
    spriteCreated = 0;
    boundCount = 0;
    await b._bakeRoofMaskFromList([], {
      roofMaskUrl: "maps/city/roof_mask.webp",
      sceneId: "sceneA",
      mountedLevelId: "lvl0"
    });
    assert.equal(boundCount, 0, "destroyed baseTexture never bound");
    assert.equal(spriteCreated, 0, "destroyed maskTex never passed to PIXI.Sprite");
    assert.equal(b._bakingRoofMaskUrls?.size ?? 0, 0);

    b.texMgr.load = origLoad;
  } finally {
    globalThis.requestAnimationFrame = prevRaf;
    PIXI.Sprite = prevSprite;
    PIXI.RenderTexture = prevRT;
    canvas.app.renderer = prevRenderer;
    b.unmount({ clearTextures: true });
  }
});

test("_syncBaseLayerVisibility keeps fgZ0 visible until non-sparse viewport is covered and hides sparse fgZ0 when ready (#11)", () => {
  const lvl0 = makeLevel("lvl0", 0, 0, 20);
  canvas.level = lvl0;

  // Non-sparse foreground pyramid: 1 visible z=1 tile covering only top-left quadrant must NOT hide fgZ0
  const layerDense = b._normalizeLevelSpec({
    worldPx: 4096, tilePx: 1024, maxZoomZ: 2,
    pyramidBaseUrl: "maps/bg",
    foregroundPyramidBaseUrl: "maps/fg",
    foregroundMaxZoomZ: 2
  }, lvl0, {});
  layerDense.lastForegroundTargetZ = 1;
  b.visibleLevelLayers = [layerDense];

  const fgZ0Mesh = { visible: true };
  const fgZ1Mesh = { visible: true };
  b.tilesByKey.set("lvl0::fg::0_0_0", {
    key: "lvl0::fg::0_0_0", levelId: "lvl0", channel: "fg", layer: layerDense,
    z: 0, x0: 0, y0: 0, sizePx: 4096, ready: true, awaitingSwap: false, alpha: 1, mesh: fgZ0Mesh
  });
  b.tilesByKey.set("lvl0::fg::1_0_0", {
    key: "lvl0::fg::1_0_0", levelId: "lvl0", channel: "fg", layer: layerDense,
    z: 1, x0: 0, y0: 0, sizePx: 2048, ready: true, awaitingSwap: false, alpha: 1, mesh: fgZ1Mesh, desired: true
  });

  b._syncBaseLayerVisibility({ x0: 0, y0: 0, x1: 4096, y1: 4096, scale: 1 });
  assert.equal(fgZ0Mesh.visible, true, "fgZ0 stays visible when only 1 of 4 quadrants is loaded");

  // When viewport lies strictly inside the loaded quadrant, fgZ0 hides
  b._syncBaseLayerVisibility({ x0: 100, y0: 100, x1: 1900, y1: 1900, scale: 1 });
  assert.equal(fgZ0Mesh.visible, false, "fgZ0 hides when viewport is fully covered by higher fg tiles");

  // Sparse foreground pyramid with 0 tiles in an empty open area hides fgZ0 once all desired visible fg tiles are ready
  const layerSparse = b._normalizeLevelSpec({
    worldPx: 4096, tilePx: 1024, maxZoomZ: 2,
    pyramidBaseUrl: "maps/bg",
    foregroundPyramidBaseUrl: "maps/fg",
    foregroundMaxZoomZ: 2,
    foregroundTiles: { "0": ["0_0"], "1": ["0_0"] }
  }, lvl0, {});
  layerSparse.lastForegroundTargetZ = 1;
  b.visibleLevelLayers = [layerSparse];
  b.tilesByKey.clear();
  fgZ0Mesh.visible = true;
  b.tilesByKey.set("lvl0::fg::0_0_0", {
    key: "lvl0::fg::0_0_0", levelId: "lvl0", channel: "fg", layer: layerSparse,
    z: 0, x0: 0, y0: 0, sizePx: 4096, ready: true, awaitingSwap: false, alpha: 1, mesh: fgZ0Mesh
  });

  b._syncBaseLayerVisibility({ x0: 2200, y0: 2200, x1: 3800, y1: 3800, scale: 1 });
  assert.equal(fgZ0Mesh.visible, false, "sparse fgZ0 hides in open area once targetZ > 0 and no desired fg tiles are pending");

  b.tilesByKey.clear();
  b.visibleLevelLayers = [];
});

test("_syncBaseLayerVisibility ignores off-screen pending desired fg prefetch tiles on sparse pyramids (R2 #8)", () => {
  const lvl0 = makeLevel("lvl0", 0, 0, 20);
  canvas.level = lvl0;

  const layerSparse = b._normalizeLevelSpec({
    worldPx: 4096, tilePx: 1024, maxZoomZ: 2,
    pyramidBaseUrl: "maps/bg",
    foregroundPyramidBaseUrl: "maps/fg",
    foregroundMaxZoomZ: 2,
    foregroundTiles: { "0": ["0_0"], "2": ["0_0", "2_0"] }
  }, lvl0, {});
  layerSparse.lastForegroundTargetZ = 2;
  b.visibleLevelLayers = [layerSparse];
  b.tilesByKey.clear();

  const fgZ0Mesh = { visible: false };
  const visTileMesh = { visible: true };
  b.tilesByKey.set("lvl0::fg::0_0_0", {
    key: "lvl0::fg::0_0_0", levelId: "lvl0", channel: "fg", layer: layerSparse,
    z: 0, x0: 0, y0: 0, sizePx: 4096, ready: true, awaitingSwap: false, alpha: 1, mesh: fgZ0Mesh
  });
  // Visible on-screen desired fg tile is ready
  b.tilesByKey.set("lvl0::fg::2_0_0", {
    key: "lvl0::fg::2_0_0", levelId: "lvl0", channel: "fg", layer: layerSparse,
    z: 2, x0: 0, y0: 0, sizePx: 1024, ready: true, awaitingSwap: false, alpha: 1, mesh: visTileMesh, desired: true
  });
  // Off-screen desired fg prefetch tile outside visVp is still loading (ready: false)
  b.tilesByKey.set("lvl0::fg::2_2_0", {
    key: "lvl0::fg::2_2_0", levelId: "lvl0", channel: "fg", layer: layerSparse,
    z: 2, x0: 2048, y0: 0, sizePx: 1024, ready: false, awaitingSwap: false, alpha: 0, mesh: null, desired: true
  });

  // Synchronous call from updatePyramid() passes fgReadyState = null
  const visVp = { x0: 0, y0: 0, x1: 1500, y1: 1500, scale: 1 };
  b._syncBaseLayerVisibility(visVp);
  assert.equal(fgZ0Mesh.visible, false, "off-screen pending prefetch fg tile must not flash fgZ0 visible");

  // Once the viewport moves to overlap the pending tile, fgZ0 must stay/become visible
  const visVpOverlapping = { x0: 1500, y0: 0, x1: 2500, y1: 1500, scale: 1 };
  b._syncBaseLayerVisibility(visVpOverlapping);
  assert.equal(fgZ0Mesh.visible, true, "on-screen pending desired fg tile keeps fgZ0 visible");

  // Same when on-screen tile is ready but still awaitingSwap
  b.tilesByKey.get("lvl0::fg::2_2_0").ready = true;
  b.tilesByKey.get("lvl0::fg::2_2_0").awaitingSwap = true;
  fgZ0Mesh.visible = false;
  b._syncBaseLayerVisibility(visVpOverlapping);
  assert.equal(fgZ0Mesh.visible, true, "on-screen awaitingSwap desired fg tile keeps fgZ0 visible");

  b.tilesByKey.clear();
  b.visibleLevelLayers = [];
});

test("MegaAudioStreamer plays soundEdits in unloaded/empty active sectors and at idx >= list.length (#18)", async () => {
  const { MegaAudioStreamer } = await import("../scripts/audio-streamer.mjs");
  const prevSoundCls = foundry.canvas.sources.PointSoundSource;
  const prevSounds = canvas.sounds;
  try {
    class MockSoundSource {
      constructor({ sourceId }) { this.sourceId = sourceId; this.shape = null; this.attached = false; this.destroyed = false; }
      initialize(data) { this.data = data; this.shape = { ok: true }; }
      add() { this.attached = true; }
      destroy() { this.destroyed = true; this.attached = false; }
    }
    foundry.canvas.sources.PointSoundSource = MockSoundSource;
    canvas.sounds = { livePreview: false };

    const lvl0 = makeLevel("lvl0", 0, 0, 20);
    const layer = {
      level: lvl0, simGrid: 4, simSectorPx: 2500,
      spec: {
        sectors: {
          "0_0": { s: [[500, 500, 20, "sfx/orig.ogg", 0.6, true, true, 0, 1, 5]] }
          // "1_0" intentionally unloaded (chunked world)
        }
      }
    };
    const edits = new Map([[
      "lvl0",
      new Map([
        ["0_0:s:0", { x: 500, y: 500, radius: 20, path: "sfx/edited0.ogg", volume: 0.7 }],
        ["0_0:s:3", { x: 600, y: 600, radius: 20, path: "sfx/added_idx3.ogg", volume: 0.8 }],
        ["1_0:s:0", { x: 3000, y: 500, radius: 20, path: "sfx/unloaded_sec.ogg", volume: 0.9 }]
      ])
    ]]);

    const streamer = new MegaAudioStreamer();
    b.soundEdits = edits;
    b.soundEditsRev++;
    streamer.update(
      [layer],
      { x0: 0, y0: 0, x1: 3500, y1: 1500, scale: 1 },
      (lid, sk, idx, raw, lvl) => b.resolveVirtualSound(lid, sk, idx, raw, lvl),
      edits
    );

    assert.equal(streamer.activeSources.size, 3, "existing edit, extra idx>=len edit, and unloaded-sector edit all mount");
    assert.equal(streamer.activeSources.get("lvl0::0_0_0")?.data?.path, "sfx/edited0.ogg");
    assert.equal(streamer.activeSources.get("lvl0::0_0_3")?.data?.path, "sfx/added_idx3.ogg");
    assert.equal(streamer.activeSources.get("lvl0::1_0_0")?.data?.path, "sfx/unloaded_sec.ogg");
    streamer.unmount();
    b.soundEdits.clear();
  } finally {
    foundry.canvas.sources.PointSoundSource = prevSoundCls;
    canvas.sounds = prevSounds;
  }
});

test("applyVramProfile keeps z=1 pinned, marks tiles dirty, and triggers updatePyramid on profile switch (#19)", () => {
  const lvl0 = makeLevel("lvl0", 0, 0, 20);
  canvas.level = lvl0;
  const layer = b._normalizeLevelSpec({
    worldPx: 4096, tilePx: 1024, maxZoomZ: 2, pyramidBaseUrl: "maps/compact"
  }, lvl0, {});
  b.active = true;
  b._mounting = false;
  b.visibleLevelLayers = [layer];
  b.levelLayers.set("lvl0", layer);
  b.texMgr.setVramProfile("high");

  const srcZ1 = "maps/compact/1/0_0.webp";
  const srcZ2 = "maps/compact/2/0_0.webp";
  b.texMgr.pin(srcZ1);
  b.texMgr.pin(srcZ2);
  b.tilesByKey.set("lvl0::1_0_0", {
    key: "lvl0::1_0_0", levelId: "lvl0", channel: "bg", layer, z: 1, src: srcZ1,
    x0: 0, y0: 0, sizePx: 2048, ready: true, desired: false, isResident: true, mesh: { visible: false }
  });
  b.tilesByKey.set("lvl0::2_0_0", {
    key: "lvl0::2_0_0", levelId: "lvl0", channel: "bg", layer, z: 2, src: srcZ2,
    x0: 0, y0: 0, sizePx: 1024, ready: true, desired: false, isResident: true, mesh: { visible: false }
  });

  let pyramidUpdated = 0;
  const origUpdate = b.updatePyramid;
  b.updatePyramid = () => { pyramidUpdated++; };
  try {
    b._tilesDirty = false;
    b.applyVramProfile("low");
    assert.equal(b.tilesByKey.get("lvl0::2_0_0").isResident, false);
    assert.equal(b.texMgr.pinned.has(srcZ2), false, "z > 1 demoted resident tile is unpinned");
    assert.equal(b.texMgr.pinned.has(srcZ1), true, "z = 1 tile remains pinned");
    assert.equal(b._tilesDirty, true, "_tilesDirty set so demoted tiles retire while idle");
    assert.equal(pyramidUpdated, 1, "updatePyramid triggered on profile change");

    // Switching back to high re-promotes and re-pins matching resident z=2 tile
    b.applyVramProfile("high");
    assert.equal(b.tilesByKey.get("lvl0::2_0_0").isResident, true);
    assert.equal(b.texMgr.pinned.has(srcZ2), true);
    assert.equal(pyramidUpdated, 2);
  } finally {
    b.updatePyramid = origUpdate;
    b._cancelCompactResidentPrewarm?.();
    b.tilesByKey.clear();
    b.unmount({ clearTextures: true });
  }
});

test("createToken and deleteToken hooks trigger chunkStreamer.update on chunked worlds (#20)", async () => {
  const { registerBoundlessHooks } = await import("../scripts/boundless-hooks.mjs");
  const handlers = new Map();
  const prevHooks = globalThis.Hooks;
  globalThis.Hooks = {
    on(name, fn) {
      let arr = handlers.get(name);
      if (!arr) { arr = []; handlers.set(name, arr); }
      arr.push(fn);
    },
    once() {},
    off() {},
    callAll() {}
  };
  try {
    let chunkUpdates = 0;
    const mockCtrl = {
      active: true,
      _mounting: false,
      visibleLevelLayers: [],
      chunkStreamer: { states: new Map([["lvl0", {}]]), update() { chunkUpdates++; } },
      tokenStreamer: { onTokenCreated() {}, onTokenDeleted() {} },
      audioStreamer: { update() {} },
      selectionOverlay: { refresh() {} },
      getViewportWorldRect: () => ({ x0: 0, y0: 0, x1: 1000, y1: 1000, scale: 1 }),
      _syncInterfaceVoidFilter() {},
      updateSimAndLightBubbles() {},
      needsOcclusionRefreshNear: () => false
    };
    registerBoundlessHooks(mockCtrl);
    canvas.scene = { id: "sceneA" };
    canvas.ready = true;

    for (const fn of handlers.get("createToken") || []) fn({ parent: { id: "sceneA" } });
    await new Promise(r => queueMicrotask(r));
    assert.equal(chunkUpdates, 1, "createToken flushes chunkStreamer.update");

    for (const fn of handlers.get("deleteToken") || []) fn({ parent: { id: "sceneA" } });
    await new Promise(r => queueMicrotask(r));
    assert.equal(chunkUpdates, 2, "deleteToken flushes chunkStreamer.update");
  } finally {
    globalThis.Hooks = prevHooks;
  }
});

test("unmount clears _orderedLayersSrc, _orderedLayersCache, _resolvedTileCache, and _bakingRoofMaskUrls (#21)", () => {
  const lvl0 = makeLevel("lvl0", 0, 0, 20);
  const lvl1 = makeLevel("lvl1", 1, 20, 40);
  const l0 = { level: lvl0, spec: { tiles: [{ x: 0, y: 0, w: 100, h: 100, src: "a.webp" }] } };
  const l1 = { level: lvl1, spec: {} };

  b.visibleLevelLayers = [l0, l1];
  b._getOrderedLevelLayers();
  b.resolveVirtualTile("lvl0", 0, l0.spec.tiles[0], lvl0);
  b._bakingRoofMaskUrls = new Set(["maps/roof_mask.webp"]);

  assert.ok(b._orderedLayersSrc);
  assert.ok(b._orderedLayersCache);
  assert.ok(b._resolvedTileCache?.size > 0);
  assert.equal(b._bakingRoofMaskUrls.size, 1);

  b.unmount();

  assert.equal(b._orderedLayersSrc, null);
  assert.equal(b._orderedLayersCache, null);
  assert.equal(b._orderedLayersViewId, "");
  assert.equal(b._resolvedTileCache, null);
  assert.equal(b._resolvedTileCacheRev, -1);
  assert.equal(b._bakingRoofMaskUrls.size, 0);
});
