import test from "node:test";
import assert from "node:assert/strict";

// Minimal global stubs for Node test environment
function installBaseGlobals() {
  globalThis.CONST = globalThis.CONST || {
    OCCLUSION_MODES: { NONE: 0, FADE: 1, RADIAL: 2, VISION: 3 },
    FOG_EXPLORATION_MODES: { DISABLED: 0, INDIVIDUAL: 1, SHARED: 2 }
  };
  globalThis.game = {
    user: { id: "gm1", isGM: true },
    users: { activeGM: { id: "gm1" } },
    world: { id: "test-world" },
    scenes: new Map()
  };
  globalThis.CONFIG = {
    Canvas: { dispositionColors: { CONTROLLED: 0xFF9829 } },
    AmbientLight: { documentClass: class {} },
    AmbientSound: { documentClass: class {} },
    Tile: { documentClass: class {} }
  };
  globalThis.Hooks = { on() {}, once() {}, callAll() {} };
  globalThis.PIXI = {
    Graphics: class {
      constructor() {
        this.clearCalls = 0;
        this.rectCalls = 0;
        this.circleCalls = 0;
        this.visible = false;
        this.destroyed = false;
      }
      clear() { this.clearCalls++; }
      lineStyle() {}
      beginFill() {}
      endFill() {}
      drawRoundedRect() { this.rectCalls++; }
      drawCircle() { this.circleCalls++; }
      destroy() { this.destroyed = true; }
    },
    Container: class {
      constructor() { this.children = []; this.destroyed = false; }
      addChild(c) { this.children.push(c); c.parent = this; }
      addChildAt(c, idx) { this.children.splice(idx, 0, c); c.parent = this; }
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); }
      destroy() { this.destroyed = true; }
    },
    Sprite: class {
      constructor(tex) { this.texture = tex; this.position = { set() {} }; this.destroyed = false; }
      destroy() { this.destroyed = true; }
    },
    Texture: {
      WHITE: {},
      EMPTY: {},
      from() { return { destroyed: false, baseTexture: { updates: 0, update() { this.updates++; } }, destroy() { this.destroyed = true; } }; }
    },
    MIPMAP_MODES: { OFF: 0, ON: 1 },
    SCALE_MODES: { LINEAR: 1 },
    WRAP_MODES: { CLAMP: 33071 }
  };
}

test("TokenImpostorLayer.queueUpsertToken coalesces 50 upserts into 1 vision scan and honors same-tick removeToken", async () => {
  installBaseGlobals();
  const { TokenImpostorLayer } = await import("../scripts/token-impostors.mjs");

  const imp = new TokenImpostorLayer({}, {});
  imp.mounted = true;
  imp._gen = 1;

  let visChecks = 0;
  let flushes = 0;
  const upsertedIds = [];
  imp._collectVisionCheckers = () => {
    visChecks++;
    return { tokenVision: false, isGM: true, hasActiveVision: false, visionBoxes: [], visionSourceDocIds: new Set() };
  };
  imp._upsertDocInternal = (doc) => { upsertedIds.push(doc.id); return 0; };
  imp._updateSingleTokenState = () => {};
  imp.flush = () => { flushes++; };

  for (let i = 0; i < 50; i++) {
    imp.queueUpsertToken({ id: `tok_${i}` });
  }
  // Remove one before microtask flushes -> must NOT be upserted as a phantom impostor
  imp.removeToken("tok_25");

  await Promise.resolve();
  assert.equal(visChecks, 1, "expected 1 _collectVisionCheckers call for 50 queued upserts");
  assert.equal(flushes, 1, "expected 1 flush call for 50 queued upserts");
  assert.equal(upsertedIds.length, 49);
  assert.ok(!upsertedIds.includes("tok_25"), "removed token must not be upserted after same-tick removeToken");
});

test("TokenImpostorLayer.queueUpsertToken safely no-ops if unmounted before microtask", async () => {
  installBaseGlobals();
  const { TokenImpostorLayer } = await import("../scripts/token-impostors.mjs");

  const imp = new TokenImpostorLayer({}, {});
  imp.mounted = true;
  imp._gen = 1;
  let called = 0;
  imp._collectVisionCheckers = () => { called++; return {}; };

  imp.queueUpsertToken({ id: "t1" });
  imp.unmount();

  await Promise.resolve();
  assert.equal(called, 0, "unmounted impostor layer must not process stale queued upserts");
});

test("TokenStreamer.onTokenUpdated coalesces 40 burst moves into 1 scheduleSync microtask", async () => {
  installBaseGlobals();
  globalThis.canvas = { tokens: { objects: {} } };
  const { TokenStreamer } = await import("../scripts/token-streamer.mjs");

  const ts = new TokenStreamer({});
  ts.enabled = true;
  ts.sceneId = "sc1";
  ts._lastVp = { x0: 0, y0: 0, x1: 2000, y1: 2000, scale: 1 };

  let syncCalls = 0;
  let queuedUpserts = 0;
  ts.scheduleSync = () => { syncCalls++; };
  ts.impostors.queueUpsertToken = () => { queuedUpserts++; };

  for (let i = 0; i < 40; i++) {
    ts.onTokenUpdated({ id: `t${i}`, parent: { id: "sc1" }, x: i * 100, y: 0, _object: { destroyed: false, parent: canvas.tokens.objects } }, { x: i * 100 });
  }

  await Promise.resolve();
  assert.equal(syncCalls, 1, "burst moves must coalesce into a single scheduleSync");
  assert.equal(queuedUpserts, 40);
});

test("MacroSelectionOverlay.refresh(false) skips PIXI redraw on pure pan and redraws on zoom or force", async () => {
  installBaseGlobals();
  const parent = new PIXI.Container();
  globalThis.canvas = {
    interface: parent,
    stage: { scale: { x: 0.1 } },
    grid: { size: 100 },
    tokens: {
      controlled: [{ destroyed: false, x: 100, y: 100, w: 100, h: 100, document: { width: 1, height: 1 } }]
    }
  };
  const { MacroSelectionOverlay } = await import("../scripts/boundless-selection.mjs");

  const ov = new MacroSelectionOverlay({ active: true });
  ov.mount();
  assert.equal(ov.gfx.visible, true);
  const initialRects = ov.gfx.rectCalls;
  assert.equal(initialRects, 1);

  // Pure pan (same scale) with force=false -> zero redraws
  ov.refresh(false);
  ov.refresh(false);
  assert.equal(ov.gfx.rectCalls, initialRects, "pure pan must skip redraw when scale is unchanged");

  // Zoom change with force=false -> redraws
  canvas.stage.scale.x = 0.08;
  ov.refresh(false);
  assert.equal(ov.gfx.rectCalls, initialRects + 1, "zoom change must trigger redraw");

  // Forced refresh (e.g. token moved at same scale) -> redraws
  ov.refresh(true);
  assert.equal(ov.gfx.rectCalls, initialRects + 2, "forced refresh must trigger redraw");
});

test("ChunkedFogManager caches encodedUrl per chunk and uploads texture once per brush batch", async () => {
  installBaseGlobals();
  let encodeCalls = 0;
  globalThis.document = {
    createElement() {
      return {
        width: 256,
        height: 256,
        getContext() {
          return {
            clearRect() {}, save() {}, restore() {}, beginPath() {}, arc() {}, fill() {},
            globalCompositeOperation: "source-over", fillStyle: "#fff"
          };
        },
        toDataURL() {
          encodeCalls++;
          return `data:image/webp;base64,fake_${encodeCalls}`;
        }
      };
    }
  };
  const storage = new Map();
  globalThis.localStorage = {
    setItem(k, v) { storage.set(k, v); },
    getItem(k) { return storage.get(k) ?? null; },
    removeItem(k) { storage.delete(k); }
  };

  const { ChunkedFogManager } = await import("../scripts/chunked-fog.mjs");
  const fm = new ChunkedFogManager();
  fm.enabled = true;
  fm.container = new PIXI.Container();
  fm._storageKey = "boundless.fog.test";
  fm.updateViewportCulling = () => {};
  fm._scheduleSave = () => {};

  // 20 brush stamps in a single batch inside chunk 0_0 -> 1 GPU baseTexture.update()
  const strokes = Array.from({ length: 20 }, (_, i) => [500 + i * 20, 500, 200, 0]);
  fm._applyBrushStrokes(strokes, { markDirty: true });
  const chunk = fm.chunks.get("0_0");
  assert.ok(chunk, "chunk 0_0 should be created");
  assert.equal(chunk.texture.baseTexture.updates, 1, "batch brush strokes must trigger only 1 GPU upload per chunk");

  // Local cache save encodes chunk once, second call hits cached encodedUrl (0 extra toDataURL)
  fm._saveLocalCacheOnly();
  assert.equal(encodeCalls, 1);
  fm._saveLocalCacheOnly();
  assert.equal(encodeCalls, 1, "unchanged chunk must reuse cached encodedUrl");

  // Mutating chunk invalidates encodedUrl cache
  fm._applyBrushStrokes([[600, 600, 100, 0]], { markDirty: true });
  assert.equal(chunk.encodedUrl, null);
  fm._saveLocalCacheOnly();
  assert.equal(encodeCalls, 2, "mutated chunk must re-encode on next cache save");
});

test("Boundless lighting onChunkLoaded coalesces burst chunk loads and aborts cleanly on unmount", async () => {
  installBaseGlobals();
  const { lightingMethods } = await import("../scripts/boundless-lighting.mjs");

  const makeMockController = () => {
    const calls = { pyramid: 0, bubbles: 0, wallSync: 0, layerSync: 0, roofBake: 0 };
    const ctrl = Object.assign(Object.create(lightingMethods), {
      active: true,
      _mountGen: 1,
      _inUpdatePyramid: false,
      openDoors: new Map(),
      doorStates: new Map(),
      lightBatch: { queueChunkBake() {}, detachChunk() {}, bakedRoofMask: null },
      audioStreamer: { lastKey: "x" },
      wallEditor: { syncViewport() { calls.wallSync++; } },
      layerEditors: { syncViewport() { calls.layerSync++; } },
      _reconcileChunkDoorStates() {},
      _bakeRoofMaskFromList() { calls.roofBake++; },
      updatePyramid() { calls.pyramid++; },
      updateSimAndLightBubbles() { calls.bubbles++; }
    });
    return { ctrl, calls };
  };

  // 1. Burst of 6 chunk loads -> single coalesced refresh
  {
    const { ctrl, calls } = makeMockController();
    const layer = { level: { id: "lvl1" }, spec: { overlays: { o1: { roof: true, cx: 100, cy: 100, w: 50, h: 50 } } } };
    for (let i = 0; i < 6; i++) {
      ctrl.onChunkLoaded(layer, `c_${i}`, { overlays: [layer.spec.overlays.o1] });
    }
    await Promise.resolve();
    assert.equal(calls.pyramid, 1);
    assert.equal(calls.bubbles, 1);
    assert.equal(calls.wallSync, 1);
    assert.equal(calls.layerSync, 1);
    assert.equal(calls.roofBake, 1);
  }

  // 2. Unmount before microtask -> zero stale refresh calls
  {
    const { ctrl, calls } = makeMockController();
    const layer = { level: { id: "lvl1" }, spec: {} };
    ctrl.onChunkLoaded(layer, "c_0", {});
    ctrl.active = false;
    ctrl._mountGen++;
    await Promise.resolve();
    assert.equal(calls.pyramid, 0);
    assert.equal(calls.bubbles, 0);
  }
});

test("VirtualLayerEditors cancels queued rAF mounts cleanly on layer deactivation", async () => {
  installBaseGlobals();
  const { VirtualLayerEditors } = await import("../scripts/layer-editors.mjs");
  const le = new VirtualLayerEditors({ active: true });
  le.lightActive = true;
  le._lightGen = 1;

  let mounted = 0;
  le._mountNativeLight = () => { mounted++; };

  for (let i = 0; i < 10; i++) {
    le._enqueueMount("light", `l_${i}`, { lKey: `l_${i}` }, 1, 0);
  }
  assert.equal(le._mountQueue.length, 10);

  // Immediately deactivate / clear before rAF fires
  le._clearLights();
  assert.equal(le._mountQueue.length, 0);
  assert.equal(le._mountQueuedKeys.size, 0);

  await new Promise(r => setTimeout(r, 30));
  assert.equal(mounted, 0, "cancelled mount queue must not mount stale lights");
});

test("computeStitchPyramidPlan aligns padded scenes to (0,0) over pyramidSpan instead of padded worldPx", async () => {
  installBaseGlobals();
  const { computeStitchPyramidPlan } = await import("../scripts/scene-baker.mjs");

  // Typical Foundry scene: 4000x4000 map with 0.25 padding -> worldPx = 6000, bounds.x/y = 1000
  const plan = computeStitchPyramidPlan({
    maxZoomZ: 3,
    worldPx: 6000,
    tilePx: 512,
    bounds: { x: 1000, y: 1000, w: 4000, h: 4000 },
    maxDim: 4096
  });
  assert.equal(plan.pyramidSpan, 4000);
  assert.equal(plan.chosenZ, 3);
  assert.equal(plan.outW, 4096);
  assert.equal(plan.outH, 4096);
  assert.equal(plan.x0, 0);
  assert.equal(plan.y0, 0);
  assert.equal(plan.x1, 7);
  assert.equal(plan.y1, 7);

  // Portrait scene (2000x4000) with padding -> x1 = 3, y1 = 7, outW = 2048, outH = 4096
  const portrait = computeStitchPyramidPlan({
    maxZoomZ: 3,
    worldPx: 6000,
    tilePx: 512,
    bounds: { x: 500, y: 1000, w: 2000, h: 4000 },
    maxDim: 4096
  });
  assert.equal(portrait.pyramidSpan, 4000);
  assert.equal(portrait.outW, 2048);
  assert.equal(portrait.outH, 4096);
  assert.equal(portrait.x0, 0);
  assert.equal(portrait.x1, 3);
  assert.equal(portrait.y1, 7);
});

test("ChunkStreamer enforces MAX_LOADED_CHUNKS budget, aborts stale fetches, and refcounts shared sectors", async () => {
  installBaseGlobals();
  globalThis.canvas = { tokens: { placeables: [] }, level: { id: "lvl1" }, grid: { size: 100 } };
  const aborted = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (url, opts) => new Promise((_resolve, reject) => {
    opts?.signal?.addEventListener("abort", () => {
      aborted.push(url);
      const err = new Error("Aborted");
      err.name = "AbortError";
      reject(err);
    });
  });

  try {
    const { ChunkStreamer } = await import("../scripts/chunk-streamer.mjs");
    const cs = new ChunkStreamer({ onChunkLoaded() {}, onChunkUnloaded() {} });
    const layer = {
      level: { id: "lvl1" },
      worldPx: 600000,
      spec: { chunks: { baseUrl: "/chunks", chunkWorldPx: 50000, cols: 12, rows: 12, populated: [] }, sectors: {}, overlays: {} }
    };
    cs.mount([layer]);
    const st = cs.states.get("lvl1");

    // 1. Huge viewport spanning 36+ chunks -> capped to MAX_LOADED_CHUNKS (8)
    cs.update({ x0: 0, y0: 0, x1: 300000, y1: 300000, scale: 0.03 });
    assert.ok(st.pending.size <= 8, `expected <= 8 pending chunks, got ${st.pending.size}`);

    // 2. Camera jumps far away -> old pending fetches must be aborted
    cs.update({ x0: 500000, y0: 500000, x1: 550000, y1: 550000, scale: 0.2 });
    assert.ok(aborted.length > 0, "stale pending chunk fetches should be aborted when camera jumps");

    // 3. Shared border sector & overlay refcounting across adjacent chunks
    cs._mountChunkData(st, "0_0", { sectors: { "shared_s": { w: [1] }, "only_a": { w: [2] } }, overlays: { "shared_ov": { roof: true } } });
    cs._mountChunkData(st, "1_0", { sectors: { "shared_s": { w: [1] }, "only_b": { w: [3] } }, overlays: { "shared_ov": { roof: true } } });
    cs._evictChunk(st, "0_0", false);
    assert.ok(layer.spec.sectors["shared_s"], "shared sector must survive evicting only one neighbor chunk");
    assert.ok(layer.spec.overlays["shared_ov"], "shared overlay must survive evicting only one neighbor chunk");
    assert.equal(layer.spec.sectors["only_a"], undefined);
    cs._evictChunk(st, "1_0", false);
    assert.equal(layer.spec.sectors["shared_s"], undefined, "shared sector must be deleted once last referencing chunk evicts");
    assert.equal(layer.spec.overlays["shared_ov"], undefined);
    cs.unmount();
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("MegaAudioStreamer retries after transient shape failure, deduplicates overlapping anchors, and restricts non-GM listeners", async () => {
  installBaseGlobals();
  let failOnce = true;
  let resolveCount = 0;
  let perceptionUpdates = 0;

  class MockSoundSource {
    constructor(opts) { this.sourceId = opts.sourceId; this.attached = false; this.shape = null; }
    initialize() { this.shape = failOnce ? null : { radius: 200 }; }
    add() { this.attached = true; }
    destroy() { this.attached = false; }
  }

  globalThis.foundry = { canvas: { sources: { PointSoundSource: MockSoundSource } } };
  globalThis.game.user = { id: "player1", isGM: false };
  globalThis.canvas = {
    ready: true,
    sounds: { livePreview: false },
    dimensions: { size: 100, distance: 5 },
    environment: { darknessLevel: 0 },
    level: { id: "lvl1" },
    grid: { size: 100 },
    perception: { update() { perceptionUpdates++; } },
    tokens: {
      placeables: [
        // Own controlled token near (500, 500)
        { destroyed: false, controlled: true, isOwner: true, center: { x: 500, y: 500 }, document: { level: "lvl1", hasPlayerOwner: true } },
        // Second overlapping owned token in the exact same sector
        { destroyed: false, controlled: true, isOwner: true, center: { x: 550, y: 550 }, document: { level: "lvl1", hasPlayerOwner: true } },
        // Another player's distant token at (50000, 50000) -> MUST NOT mount sounds for player1
        { destroyed: false, controlled: false, isOwner: false, center: { x: 50000, y: 50000 }, document: { level: "lvl1", hasPlayerOwner: true }, actor: { testUserPermission: () => false } }
      ]
    }
  };

  const { MegaAudioStreamer } = await import("../scripts/audio-streamer.mjs");
  const audio = new MegaAudioStreamer();
  const layer = {
    level: { id: "lvl1", elevation: { bottom: 20, top: 30 } },
    simGrid: 60,
    simSectorPx: 1000,
    spec: {
      sectors: {
        "0_0": { s: [[500, 500, 20, "ambient.ogg", 0.5, true, true, 0, 1]] },
        "50_50": { s: [[50000, 50000, 20, "distant.ogg", 0.5, true, true, 0, 1]] }
      }
    }
  };

  const resolver = (_lid, _sk, _si, raw) => {
    resolveCount++;
    return { x: raw[0], y: raw[1], radius: raw[2], path: raw[3], volume: raw[4], walls: true, easing: true, darkMin: 0, darkMax: 1, elevation: 25, hidden: false };
  };

  // Pass 1: shape is null -> fails transiently, lastKey MUST stay null so Pass 2 retries
  audio.update([layer], { x0: 0, y0: 0, x1: 1000, y1: 1000, scale: 0.05 }, resolver);
  assert.equal(audio.activeSources.size, 0);
  assert.equal(audio.lastKey, null, "lastKey must not cache an incomplete mount");
  assert.equal(resolveCount, 1, "overlapping anchors must visit each sector once and ignore other players' distant tokens");

  // Pass 2: shape succeeds -> sound mounts cleanly
  failOnce = false;
  audio.update([layer], { x0: 0, y0: 0, x1: 1000, y1: 1000, scale: 0.05 }, resolver);
  assert.equal(audio.activeSources.size, 1);
  assert.ok(audio.activeSources.has("lvl1::0_0_0"));
  assert.ok(!audio.activeSources.has("lvl1::50_50_0"), "must not mount distant other-player sound");
  assert.equal(perceptionUpdates, 1);
});

test("TileWorkerPool kills broken worker on postMessage throw and routes remaining jobs to healthy worker", async () => {
  installBaseGlobals();
  const { TileWorkerPool } = await import("../scripts/tile-worker-pool.mjs");

  let terminated0 = false;
  const pool = new TileWorkerPool({
    poolSize: 2,
    workerFactory(i) {
      return {
        postMessage(msg) {
          if (i === 0 && msg.type === "decode") {
            throw new Error("broken_worker_post");
          }
          if (msg.type === "decode") {
            queueMicrotask(() => this.onmessage?.({ data: { id: msg.id, bitmap: { width: 16, height: 16, close() {} }, decodeMs: 1 } }));
          }
        },
        terminate() { if (i === 0) terminated0 = true; }
      };
    }
  });

  const p1 = pool.decode("a.webp");
  const p2 = pool.decode("b.webp");
  const res = await Promise.allSettled([p1, p2]);
  assert.equal(terminated0, true, "broken worker #0 must be terminated on postMessage throw");
  assert.equal(pool._workers[0], null);
  assert.equal(res[0].status, "rejected");
  assert.equal(res[1].status, "fulfilled", "second job must succeed on healthy worker #1");
});

test("LRUTextureManager preserves Foundry PIXI.Assets on stale fallback textures and tolerates null inUseSet in prune()", async () => {
  installBaseGlobals();
  const unloaded = [];
  globalThis.PIXI.Assets = { unload: async (src) => { unloaded.push(src); } };
  let resolveTex;
  globalThis.foundry = { canvas: { loadTexture: () => new Promise(r => { resolveTex = r; }) } };

  const { LRUTextureManager } = await import("../scripts/texture-manager.mjs");
  const tm = new LRUTextureManager({ profile: "low" });
  const p = tm.load("test.svg");
  tm.clear(true); // Scene switch while fallback load is still in flight
  resolveTex({ baseTexture: { realWidth: 64, realHeight: 64, update() {} } });
  const out = await p;
  assert.equal(out, null);
  assert.deepEqual(unloaded, [], "stale Foundry-managed fallback texture must NOT be unloaded from global PIXI.Assets");
  assert.equal(tm.prune(null), 0, "prune(null) must not throw");
});

test("MegaLightBatch.syncDarknessLevel accumulates 240Hz micro-steps across darkMin threshold", async () => {
  installBaseGlobals();
  const { MegaLightBatch } = await import("../scripts/light-batch.mjs");
  const lb = new MegaLightBatch();
  lb._hasDarknessRangedLights = true;
  lb._currentDarkness = 0.4998;
  lb.weightArray = new Float32Array(12);
  lb.weightBuffer = { update() {} };
  const meta = {
    vStart: 0, vCount: 12,
    baseWeight: 1, weight: 0,
    isIndoor: false,
    darkMin: 0.5, darkMax: 1.0,
    batch: null
  };
  lb.lightMetaById.set("l1", meta);

  // Feed tiny 0.00005 steps (below 0.0001 delta individually) across 0.5000
  let crossed = false;
  for (let i = 1; i <= 10; i++) {
    if (lb.syncDarknessLevel(0.4998 + i * 0.00005)) crossed = true;
  }
  assert.equal(crossed, true, "micro-stepped darkness ramp must trigger threshold crossing");
  assert.equal(meta.weight, 1, "night-only light must turn ON once darkness passes darkMin");
});

test("Boundless lighting blocks client doorState spoofing, survives non-string dKey, and recovers from externally destroyed fading light", async () => {
  installBaseGlobals();
  const { lightingMethods } = await import("../scripts/boundless-lighting.mjs");
  let weightRestored = null;
  const ctrl = Object.assign(Object.create(lightingMethods), {
    active: true,
    doorStates: new Map(),
    openDoors: new Map(),
    closingDoorTimers: new Map(),
    dynamicLights: new Map(),
    _lightFades: new Map(),
    lastDynLightKey: "l1",
    fogManager: { handleSocketMessage: () => false },
    lightBatch: {
      setLightWeight(id, w) { weightRestored = { id, w }; },
      flushWeights() {}
    }
  });
  globalThis.canvas = { scene: { id: "s1" } };
  globalThis.game.user = { id: "player1", isGM: false };
  globalThis.game.users = new Map([["gm1", { id: "gm1", isGM: true }]]);
  globalThis.game.users.activeGM = { id: "gm1" };

  // 1. Spoofed GM doorState socket packet must NOT mutate doorStates
  await ctrl._onSocketMessage({ type: "doorState", sceneId: "s1", senderId: "gm1", dKey: "lvl::0_0_0", ds: 1 }, "gm1");
  assert.equal(ctrl.doorStates.size, 0, "unauthenticated doorState socket must not mutate state");

  // 2. Non-string dKey payloads must return null safely without throwing TypeError
  assert.equal(ctrl._resolveDoorByKey(12345), null);
  assert.equal(ctrl._resolveDoorByKey(["a::b"]), null);
  assert.equal(ctrl._resolveDoorByKey("lvl::bad_-1_0"), null);

  // 3. Externally destroyed PointLightSource mid-fade must restore GPU weight = 1 and clean dynamicLights
  const deadLs = { destroyed: true };
  ctrl.dynamicLights.set("l_fade", deadLs);
  ctrl._lightFades.set("l_fade", { dir: "in", t: 0.5, dur: 220, ls: deadLs, baseColorAlpha: 1, baseBgAlpha: 1 });
  ctrl._stepDynamicLightFades(16);
  assert.equal(ctrl.dynamicLights.has("l_fade"), false, "destroyed fading light must be removed from dynamicLights");
  assert.deepEqual(weightRestored, { id: "l_fade", w: 1.0 });
  assert.equal(ctrl.lastDynLightKey, null);
});

test("ChunkedFogManager guards malformed brush/polygon payloads, skips localStorage in SHARED mode, and clears remote queue on reset", async () => {
  installBaseGlobals();
  const storage = new Map();
  let throwQuota = false;
  globalThis.localStorage = {
    setItem(k, v) {
      if (throwQuota) { const e = new Error("quota"); e.name = "QuotaExceededError"; throw e; }
      storage.set(k, v);
    },
    getItem(k) { return storage.get(k) ?? null; },
    removeItem(k) { storage.delete(k); }
  };
  globalThis.document = {
    createElement() {
      return {
        width: 256, height: 256,
        getContext: () => ({ clearRect() {}, save() {}, restore() {}, beginPath() {}, arc() {}, fill() {}, moveTo() {}, lineTo() {}, closePath() {} }),
        toDataURL: () => "data:image/webp;base64,ok"
      };
    }
  };
  const { ChunkedFogManager } = await import("../scripts/chunked-fog.mjs");
  const fm = new ChunkedFogManager();
  fm.enabled = true;
  fm.sceneId = "s1";
  fm.levelId = "lvl1";
  fm.container = new PIXI.Container();
  fm._storageKey = "boundless.fog.test2";
  fm.updateViewportCulling = () => {};
  fm._scheduleSave = () => {};

  // 1. Malformed strokes (non-array, NaN) must not throw
  assert.equal(fm._applyBrushStrokes(["bad", null, [NaN, 0, 100, 0]]), false);

  // 2. Empty levelId on socket fogReveal must be rejected (no cross-level reveal leak)
  fm.mode = CONST.FOG_EXPLORATION_MODES.SHARED;
  assert.equal(fm.handleSocketMessage({ type: "fogReveal", sceneId: "s1", levelId: "", polygons: [[0, 0, 100, 0, 100, 100]] }, "player1"), false);

  // 3. SHARED mode must not write to private localStorage
  fm._applyBrushStrokes([[500, 500, 200, 0]], { markDirty: false });
  fm._saveLocalCacheOnly();
  assert.equal(storage.size, 0, "SHARED mode must not write unused localStorage cache");

  // 4. INDIVIDUAL mode removes stale cache key on QuotaExceededError
  fm.mode = CONST.FOG_EXPLORATION_MODES.INDIVIDUAL;
  storage.set("boundless.fog.test2", "stale");
  throwQuota = true;
  fm._saveLocalCacheOnly();
  assert.equal(storage.has("boundless.fog.test2"), false, "QuotaExceededError must purge stale cache key");

  // 5. reset() clears pending _remoteRevealQueues for the reset level
  fm._remoteRevealQueues.set("s1::lvl1", { polygons: [[0, 0, 10, 0, 10, 10]], running: null });
  await fm.reset({ broadcast: false, persist: false });
  assert.equal(fm._remoteRevealQueues.has("s1::lvl1"), false);
});

test("VirtualLayerEditors skips stale/offscreen/edited rAF mount jobs and updates queued snapshots", async () => {
  installBaseGlobals();
  const { VirtualLayerEditors } = await import("../scripts/layer-editors.mjs");
  const ctrl = { active: true, lightEditsRev: 1 };
  const le = new VirtualLayerEditors(ctrl);
  le.lightActive = true;
  le._lightGen = 1;
  le._lastLightNeededKeys = new Set(["l_keep"]);

  const mounted = [];
  le._mountNativeLight = (item) => { mounted.push(item); };

  // Enqueue offscreen/deleted item + kept item, then overwrite kept item with updated snapshot
  le._enqueueMount("light", "l_gone", { lKey: "l_gone", x: 10 }, 1, 1);
  le._enqueueMount("light", "l_keep", { lKey: "l_keep", x: 10 }, 1, 1);
  le._enqueueMount("light", "l_keep", { lKey: "l_keep", x: 999 }, 1, 1);
  le._enqueueMount("light", "l_oldrev", { lKey: "l_oldrev", x: 5 }, 1, 0);
  le._lastLightNeededKeys.add("l_oldrev");

  // Pump synchronously
  le._pumpMountQueue();
  assert.equal(mounted.length, 1, "only in-view, current-rev item may mount");
  assert.equal(mounted[0].x, 999, "re-enqueued item must use latest snapshot");
});

test("TokenImpostorLayer zeroes orphaned GPU slots in refreshVisibility and recycles failed atlas slots", async () => {
  installBaseGlobals();
  const { TokenImpostorLayer } = await import("../scripts/token-impostors.mjs");
  const imp = new TokenImpostorLayer({}, {});
  imp.mounted = true;
  imp.atlasSize = 256; // 2x2 = 4 slots max (CELL_PX = 128)
  imp.nextSlotIdx = 4;
  imp.slotsByKey.set("bad_art", { col: 0, row: 0, ready: false, failed: true, decoding: false });
  imp._pumpAtlasDecodes = () => {};

  // Recycling failed slot succeeds even when nextSlotIdx === maxSlots
  const recycled = imp._requestAtlasSlot({ slotKey: "good_art", artSrc: "good.webp" });
  assert.ok(recycled, "failed atlas slot must be recyclable when atlas is full");
  assert.equal(imp.slotsByKey.has("bad_art"), false);

  // Orphaned GPU slot whose TokenDocument vanished from scene.tokens must be zeroed out
  imp.count = 1;
  imp.docIds = ["ghost_tok"];
  imp.stateArr = new Float32Array(16).fill(1.0);
  imp.mesh = { visible: true };
  globalThis.canvas = { scene: { tokens: new Map() }, visibility: { tokenVision: false }, effects: {} };
  imp.refreshVisibility(true);
  assert.equal(imp.stateArr[0], 0, "orphaned GPU slot alpha must be zeroed");
  assert.equal(imp.activeVisibleCount, 0);
  assert.equal(imp.mesh.visible, false);
});

test("pyramidMethods.retireMesh / acquireMesh prevents double-pool corruption and resets leaked properties", async () => {
  installBaseGlobals();
  const { pyramidMethods } = await import("../scripts/boundless-pyramid.mjs");
  const ctrl = Object.assign(Object.create(pyramidMethods), { meshPool: [] });

  const makePoint = (x = 0, y = 0) => ({ x, y, set(nx, ny = nx) { this.x = nx; this.y = ny; } });
  const mesh = {
    destroyed: false,
    name: "Tile.Old",
    visible: false,
    renderable: false,
    alpha: 0.2,
    unoccludedAlpha: 0.3,
    occludedAlpha: 0.08,
    restrictsLight: true,
    restrictsWeather: true,
    elevation: 25,
    sort: 99,
    sortLayer: 5,
    angle: 45,
    tint: 0xff0000,
    anchor: makePoint(0.5, 0.5),
    position: makePoint(100, 200),
    pivot: makePoint(10, 20),
    skew: makePoint(1, 2),
    scale: makePoint(2, 3),
    filters: [{ name: "customFilter" }],
    filterArea: { x: 1, y: 2 },
    mask: { name: "maskObj" },
    parent: { removeChild() {} }
  };

  // Retiring twice must push only once
  ctrl.retireMesh(mesh);
  ctrl.retireMesh(mesh);
  assert.equal(ctrl.meshPool.length, 1, "double retireMesh must not duplicate mesh in pool");

  // Re-acquiring must cleanly reset every property
  const reused = ctrl.acquireMesh();
  assert.equal(reused, mesh);
  assert.equal(reused._inMeshPool, false);
  assert.equal(reused.visible, true);
  assert.equal(reused.renderable, true);
  assert.equal(reused.unoccludedAlpha, 1.0);
  assert.equal(reused.occludedAlpha, 1.0);
  assert.equal(reused.restrictsLight, false);
  assert.equal(reused.restrictsWeather, false);
  assert.equal(reused.elevation, 0);
  assert.equal(reused.filters, null);
  assert.equal(reused.filterArea, null);
  assert.equal(reused.mask, null);
  assert.equal(reused.anchor.x, 0);
  assert.equal(reused.anchor.y, 0);
  assert.equal(reused.pivot.x, 0);
  assert.equal(reused.skew.x, 0);
  assert.equal(reused._occludedBySameElevationSurfaces, true);
});

test("stepCrossfades survives NaN dtMs and retires z=0 roofs cleanly", async () => {
  installBaseGlobals();
  const { pyramidMethods } = await import("../scripts/boundless-pyramid.mjs");

  const retiredMeshes = [];
  const layer = {
    level: { id: "lvl1", isView: true },
    hasPyramid: true,
    lastTargetZ: 0,
    bounds: { x: 0, y: 0, w: 100000, h: 100000 },
    spec: {}
  };

  globalThis.canvas = {
    ready: true,
    stage: { scale: { x: 0.01 }, pivot: { x: 50000, y: 50000 } },
    screenDimensions: [1600, 1000],
    dimensions: { width: 100000, height: 100000 },
    primary: { sortDirty: false, levelTextures: [] },
    masks: { occlusion: { occludedSurfaces: null }, depth: { renderDirty: false } },
    tiles: { placeables: [] }
  };

  const roofMesh = { visible: true, destroyed: false, occlusionMode: 1 };
  const fadeTile = { key: "lvl1::1_0_0", levelId: "lvl1", channel: "bg", layer, z: 1, x: 0, y: 0, x0: 0, y0: 0, sizePx: 50000, ready: true, desired: true, alpha: 0.5, awaitingSwap: false, mesh: { visible: true, unoccludedAlpha: 0.5 } };

  const ctrl = Object.assign(Object.create(pyramidMethods), {
    active: true,
    visibleLevelLayers: [layer],
    levelLayers: new Map([["lvl1", layer]]),
    tilesByKey: new Map([[fadeTile.key, fadeTile]]),
    activeOverlays: new Map([["lvl1::ov1", { levelId: "lvl1", retiring: true, roofMesh, ovSpec: { cx: 50000, cy: 50000, w: 500, h: 500 } }]]),
    activeVirtualTiles: new Map(),
    pendingTileMounts: [],
    pendingOverlayMounts: [],
    pendingVirtualTileMounts: [],
    _revealTileKeys: new Set(),
    _hiddenNativeLevelBg: new Map(),
    _hiddenNativeLevelFg: new Map(),
    _tilesDirty: true,
    tokenStreamer: { step() {} },
    texMgr: { needsPrune: () => false },
    _emit() {},
    _isRoofRevealed: () => false,
    _shouldMountRoofs: () => false,
    retireMesh(m) { retiredMeshes.push(m); },
    syncRoofTokenOcclusion() {},
    invalidateShowstopperSurfaces() {}
  });

  ctrl.stepCrossfades(NaN);

  assert.ok(Number.isFinite(fadeTile.alpha) && fadeTile.alpha > 0.5, "NaN dtMs must fall back cleanly and advance fade");
  assert.equal(ctrl.activeOverlays.size, 0, "z=0 retiring roof must retire cleanly");
  assert.equal(retiredMeshes.length, 1);
});

test("computePredictiveViewportRect never inverts bounds and isLevelAbove handles Infinity/ties", async () => {
  installBaseGlobals();
  const { computePredictiveViewportRect, getLevelBottomElevation, isLevelAbove } = await import("../scripts/utils.mjs");

  // Camera panned far off the left/top edge + non-finite velocity -> x0 <= x1, y0 <= y1, finite numbers
  const rect = computePredictiveViewportRect(-50000, -50000, 1600, 1000, 0, 10000, 10000, { velX: NaN, velY: Infinity });
  assert.ok(Number.isFinite(rect.x0) && Number.isFinite(rect.x1) && rect.x0 <= rect.x1);
  assert.ok(Number.isFinite(rect.y0) && Number.isFinite(rect.y1) && rect.y0 <= rect.y1);

  // +Infinity bottom must fall back to finite base/0, while -Infinity is preserved
  assert.equal(getLevelBottomElevation({ elevation: { bottom: Infinity, base: 10 } }), 10);
  assert.equal(getLevelBottomElevation({ elevation: { bottom: -Infinity, base: 0 } }), -Infinity);

  // Equal-bottom tie-breaker by level.index
  const lvlA = { index: 0, elevation: { bottom: -Infinity } };
  const lvlB = { index: 1, elevation: { bottom: -Infinity } };
  assert.equal(isLevelAbove(lvlB, lvlA), true);
  assert.equal(isLevelAbove(lvlA, lvlB), false);
});

test("perf-auto normalizeAssetKey strips routePrefix and protects live BaseTextures", async () => {
  installBaseGlobals();
  globalThis.location = { origin: "https://example.test" };
  globalThis.foundry = { utils: { getRoute: (p) => `/foundry/${p}` } };

  const { normalizeAssetKey, disposeStaleSceneVramTextures } = await import("../scripts/perf-auto.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  PERF_CONFIG.perfEnabled = true;
  PERF_CONFIG.perfAutoCulling = true;
  PERF_CONFIG.perfVramCleanup = true;

  assert.equal(normalizeAssetKey("https://example.test/foundry/modules/my%20mod/bg.webp?v=1"), "modules/my mod/bg.webp");
  assert.equal(normalizeAssetKey("modules/my%20mod/bg.webp"), "modules/my mod/bg.webp");
  // Malformed percent sequence must not re-include origin or routePrefix
  assert.equal(normalizeAssetKey("https://example.test/foundry/maps/100%_map.webp"), "maps/100%_map.webp");

  // Live BaseTexture attached to an active tile must NOT be disposed even if URL isn't in scene doc
  let liveDisposed = false;
  let staleDisposed = false;
  const liveBt = { realWidth: 2048, realHeight: 2048, resource: { url: "https://example.test/foundry/custom/live.webp" }, dispose() { liveDisposed = true; } };
  const staleBt = { realWidth: 2048, realHeight: 2048, resource: { url: "https://example.test/foundry/maps/old_scene.webp" }, dispose() { staleDisposed = true; } };

  const customTileMesh = { destroyed: false, texture: { baseTexture: liveBt } };

  globalThis.canvas = {
    ready: true,
    scene: { flags: {}, _source: {}, tiles: [], tokens: [], drawings: [], templates: [], notes: [] },
    app: { renderer: { texture: { managedTextures: [liveBt, staleBt] } } },
    tiles: {
      placeables: [
        { document: { alpha: 1, occlusion: {}, restrictions: {} }, isVideo: false, mesh: customTileMesh }
      ]
    }
  };

  disposeStaleSceneVramTextures();
  assert.equal(liveDisposed, false, "live scene tile BaseTexture must never be disposed from VRAM");
  assert.equal(staleDisposed, true, "stale off-scene large texture should be disposed");
});

test("buildMeasureCacheKey bails out on waypoint terrain/cost", async () => {
  installBaseGlobals();
  const { buildMeasureCacheKey } = await import("../scripts/perf-cpu.mjs");

  assert.notEqual(buildMeasureCacheKey([{ x: 0, y: 0 }, { x: 100, y: 0 }], {}), null);
  assert.equal(buildMeasureCacheKey([{ x: 0, y: 0 }, { x: 100, y: 0, terrain: { difficulty: 2 } }], {}), null, "waypoint terrain must bypass memo cache");
  assert.equal(buildMeasureCacheKey([{ x: 0, y: 0 }, { x: 100, y: 0, cost: 10 }], {}), null, "waypoint explicit cost must bypass memo cache");
});

test("lang/ru.json and lang/en.json have identical keys and contain no forbidden UI characters", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const root = path.resolve(import.meta.dirname, "..");
  const ru = JSON.parse(fs.readFileSync(path.join(root, "lang/ru.json"), "utf8"));
  const en = JSON.parse(fs.readFileSync(path.join(root, "lang/en.json"), "utf8"));
  const flatten = (o, p = "") => Object.entries(o).flatMap(([k, v]) => {
    const key = p ? `${p}.${k}` : k;
    return v && typeof v === "object" && !Array.isArray(v) ? flatten(v, key) : [[key, String(v)]];
  });
  const ruMap = new Map(flatten(ru));
  const enMap = new Map(flatten(en));
  assert.deepEqual([...ruMap.keys()].sort(), [...enMap.keys()].sort(), "ru.json and en.json keys must match 1:1");
  for (const [k, v] of [...ruMap.entries(), ...enMap.entries()]) {
    assert.ok(!/[—–:]/.test(v), `UI string ${k} contains forbidden dash or colon: ${v}`);
  }
});

test("getVirtualTileBounds honors scaleX/scaleY and mirrored negative flips", async () => {
  const { getVirtualTileBounds } = await import("../scripts/utils.mjs");
  const normal = getVirtualTileBounds({ x: 100, y: 100, w: 100, h: 100, anchorX: 0.5, anchorY: 0.5, scaleX: 2, scaleY: 0.5 });
  assert.equal(normal.pivX, 100);
  assert.equal(normal.pivY, 100);
  assert.ok(Math.abs(normal.halfDiag - Math.hypot(200, 50) * 0.5) < 1e-6);

  // Mirrored X flip with asymmetric anchor (0.2 -> effective anchor 0.8 from left)
  const flipped = getVirtualTileBounds({ x: 200, y: 100, w: 100, h: 100, anchorX: 0.2, anchorY: 0.5, scaleX: -1, scaleY: 1 });
  assert.equal(flipped.pivX, 200);
  assert.ok(Math.abs(flipped.halfDiag - Math.hypot(100, 100) * 0.8) < 1e-6);
});

test("editsMethods preserves unloaded chunk doorStates and rejects malformed edit coordinates", async () => {
  installBaseGlobals();
  const { editsMethods } = await import("../scripts/boundless-edits.mjs");

  const ctx = {
    wallEdits: new Map(),
    lightEdits: new Map(),
    soundEdits: new Map(),
    tileEdits: new Map(),
    wallEditsRev: 0,
    lightEditsRev: 0,
    soundEditsRev: 0,
    tileEditsRev: 0,
    simSectors: new Map(),
    lastSimKey: "k",
    openDoors: new Map([["lvl1::0_0_0", { levelId: "lvl1" }], ["lvl1::9_9_0", { levelId: "lvl1" }]]),
    doorStates: new Map([["lvl1::0_0_0", 1], ["lvl1::9_9_0", 1], ["lvl2::0_0_0", 2]]),
    levelLayers: new Map([["lvl1", { spec: { sectors: { "0_0": { d: [] } } } }]]),
    _resolveDoorByKey: () => null,
    _clearClosingDoorTimer: () => {},
    updateSimAndLightBubbles: () => {},
    wallEditor: { syncViewport: () => {} },
    scheduleLightBatchRebuild: () => {},
    ...editsMethods
  };

  ctx.applyVirtualWallChangesLocal();
  assert.equal(ctx.doorStates.has("lvl1::0_0_0"), false, "loaded sector deleted door must be purged");
  assert.equal(ctx.doorStates.has("lvl1::9_9_0"), true, "unloaded chunk doorState must be preserved");
  assert.equal(ctx.doorStates.has("lvl2::0_0_0"), true, "non-visible level doorState must be preserved");

  const dirtyScene = {
    flags: {
      boundless: {
        wallEdits: { lvl1: { "0_0:w:0": { c: [0, 0, NaN, 10] }, "0_0:w:1": { c: [0, 0, 100, 100] }, "0_0:w:2": null } },
        tileEdits: { lvl1: { "t:0": { x: 10, y: 10, w: 0, h: 100 }, "t:1": { x: 10, y: 10, w: 100, h: 100 } } }
      }
    }
  };
  ctx._loadWallEdits(dirtyScene);
  ctx._loadTileEdits(dirtyScene);
  assert.equal(ctx.wallEdits.get("lvl1").has("0_0:w:0"), false, "NaN wall coords must be rejected");
  assert.equal(ctx.wallEdits.get("lvl1").has("0_0:w:1"), true);
  assert.equal(ctx.wallEdits.get("lvl1").get("0_0:w:2"), null);
  assert.equal(ctx.tileEdits.get("lvl1").has("t:0"), false, "zero-width tile edit must be rejected");
  assert.equal(ctx.tileEdits.get("lvl1").has("t:1"), true);
});

test("TokenStreamer._canUserControlDoc never materializes lazy ActorDelta on non-GM clients", async () => {
  installBaseGlobals();
  globalThis.game = { user: { id: "u1", isGM: false } };
  globalThis.CONST = { DOCUMENT_OWNERSHIP_LEVELS: { OWNER: 3 } };
  const { TokenStreamer } = await import("../scripts/token-streamer.mjs");
  const ts = new TokenStreamer({});

  let touchedIsOwner = false;
  const lazyUnownedDoc = {
    id: "tok1",
    viewed: true,
    isLazyDelta: true,
    _source: { hidden: false, delta: { ownership: {} } },
    baseActor: { testUserPermission: () => false },
    get isOwner() { touchedIsOwner = true; return false; }
  };
  const lazyDeltaOwnedDoc = {
    id: "tok2",
    viewed: true,
    isLazyDelta: true,
    _source: { hidden: false, delta: { ownership: { u1: 3 } } },
    baseActor: { testUserPermission: () => false },
    get isOwner() { touchedIsOwner = true; return true; }
  };

  assert.equal(ts._canUserControlDoc(lazyUnownedDoc), false);
  assert.equal(ts._canUserControlDoc(lazyDeltaOwnedDoc), true);
  assert.equal(touchedIsOwner, false, "_canUserControlDoc must never access doc.isOwner on isLazyDelta tokens");
});

test("MegaAudioStreamer tears down active sources when empty, skips radius 0, and includes moved soundEdits", async () => {
  installBaseGlobals();
  globalThis.game = { user: { id: "gm", isGM: true } };
  const created = [];
  class MockSoundSource {
    constructor(opts) { this.sourceId = opts.sourceId; this.attached = false; this.destroyed = false; }
    initialize(cfg) { this.cfg = cfg; this.shape = { radius: cfg.radius }; }
    add() { this.attached = true; created.push(this); }
    destroy() { this.destroyed = true; this.attached = false; }
  }
  globalThis.foundry = { canvas: { sources: { PointSoundSource: MockSoundSource } } };
  globalThis.canvas = {
    ready: true,
    sounds: {},
    dimensions: { size: 100, distance: 5 },
    environment: { darknessLevel: 0 },
    stage: { scale: { x: 1 } },
    level: { id: "lvl1" },
    tokens: { placeables: [] },
    perception: { update() {} }
  };

  const { MegaAudioStreamer } = await import("../scripts/audio-streamer.mjs");
  const streamer = new MegaAudioStreamer();
  const layer = {
    level: { id: "lvl1", elevation: { base: 0 } },
    simGrid: 10,
    simSectorPx: 2000,
    spec: {
      sectors: {
        "0_0": { s: [[100, 100, 0, "zero.ogg", 0.5, true, true, 0, 1, 5]] },
        "5_5": { s: [[10500, 10500, 20, "moved.ogg", 0.6, true, true, 0, 1, 5]] }
      }
    }
  };
  const soundEdits = new Map([
    ["lvl1", new Map([["5_5:s:0", { x: 200, y: 200, radius: 20, path: "moved.ogg", volume: 0.6, walls: true, easing: true, darkMin: 0, darkMax: 1, elevation: 5, hidden: false }]])]
  ]);

  streamer.update([layer], { x0: 0, y0: 0, x1: 800, y1: 800, scale: 1 }, null, soundEdits);
  assert.equal(streamer.activeSources.size, 1, "radius 0 must be skipped and moved soundEdit must play");
  assert.equal(created[0].cfg.path, "moved.ogg");

  // Moving viewport far away (0 anchors at macro zoom) must tear down active sources even if lastKey was ""
  streamer.lastKey = "";
  streamer.update([layer], { x0: 0, y0: 0, x1: 800, y1: 800, scale: 0.05 }, null, soundEdits);
  assert.equal(streamer.activeSources.size, 0, "active sources must be torn down when no anchors remain");
  assert.equal(created[0].destroyed, true);
});

test("ChunkStreamer._fetchChunk protects newer request from stale abort race", async () => {
  installBaseGlobals();
  globalThis.canvas = { tokens: { placeables: [] }, level: { id: "lvl1" } };
  const resolvers = [];
  const prevFetch = globalThis.fetch;
  globalThis.fetch = () => new Promise((resolve, reject) => resolvers.push({ resolve, reject }));
  try {
    const { ChunkStreamer } = await import("../scripts/chunk-streamer.mjs");
    const mounted = [];
    const cs = new ChunkStreamer({ onChunkLoaded: (_l, ck, data) => mounted.push({ ck, data }) });
    const layer = { level: { id: "lvl1" }, worldPx: 20000, spec: { chunks: { baseUrl: "chunks", chunkWorldPx: 5000, cols: 4, rows: 4, populated: ["0_0"] } } };
    cs.mount([layer]);
    const st = cs.states.get("lvl1");
    st.lastNeeded = new Set(["0_0"]);

    cs._fetchChunk(st, "0_0"); // req #1
    cs._fetchChunk(st, "0_0"); // req #2 supersedes req #1
    const req2 = st.pending.get("0_0");

    // Stale req #1 rejects late — must NOT wipe req #2 from st.pending!
    resolvers[0].reject(new Error("late_stale_error"));
    await new Promise(r => setTimeout(r, 10));
    assert.equal(st.pending.get("0_0"), req2, "stale rejection must not delete newer pending request");

    resolvers[1].resolve({ ok: true, json: async () => ({ sectors: { "0_0": { w: [] } } }) });
    await new Promise(r => setTimeout(r, 10));
    assert.equal(mounted.length, 1);
    assert.equal(st.loaded.has("0_0"), true);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("scene-baker decodes URL-encoded filenames, preserves radius 0, and deduplicates shared multi-level manifestUrl", async () => {
  installBaseGlobals();
  const prevFetch = globalThis.fetch;
  const prevFP = globalThis.FilePicker;
  const prevUser = globalThis.game.user;
  const { getDirAndFilename, virtualSoundToDocData, bakeSceneEditsToManifest } = await import("../scripts/scene-baker.mjs");

  const parsed = getDirAndFilename("worlds/my%20world/maps/%D0%9A%D0%B0%D1%80%D1%82%D0%B0%201.json?v=2", "fallback");
  assert.equal(parsed.dir, "worlds/my world/maps");
  assert.equal(parsed.filename, "Карта 1.json");
  assert.equal(parsed.redirected, false);

  const zeroSound = virtualSoundToDocData({ x: 10, y: 20, elevation: 5, radius: 0, path: "a.ogg" }, "lvl1");
  assert.equal(zeroSound.radius, 0, "radius 0 must not be coerced to 20");

  let uploadCount = 0;
  let uploadedManifest = null;
  try {
    globalThis.game.user = { isGM: true };
    globalThis.game.i18n = { localize: (k) => k, format: (k) => k };
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({
        format: "boundless-pyramid-v1",
        levels: {
          lvlA: { worldPx: 4000, simGrid: 2, simSectorPx: 2000, tiles: [], sectors: { "0_0": { w: [], d: [], l: [[100, 100, 20, 10, "#fff", 0.5, ""]], s: [], t: [], o: [] } } },
          lvlB: { worldPx: 4000, simGrid: 2, simSectorPx: 2000, tiles: [], sectors: { "0_0": { w: [], d: [], l: [[200, 200, 20, 10, "#fff", 0.5, ""]], s: [], t: [], o: [] } } }
        }
      })
    });
    globalThis.FilePicker = {
      createDirectory: async () => {},
      browse: async () => {},
      upload: async (_src, dir, file) => {
        uploadCount++;
        uploadedManifest = JSON.parse(await file.text());
        return { path: `${dir}/${file.name}` };
      }
    };
    globalThis.foundry = { applications: { apps: { FilePicker: globalThis.FilePicker } }, utils: { getRoute: (p) => p } };
    globalThis.canvas = { scene: { id: "other" }, dimensions: { size: 100, distance: 5 } };

    const levels = [
      { id: "lvlA", name: "Floor A", elevation: { base: 0 }, flags: { boundless: { enabled: true, manifestUrl: "worlds/w/shared.json" } }, async update() {} },
      { id: "lvlB", name: "Floor B", elevation: { base: 10 }, flags: { boundless: { enabled: true, manifestUrl: "worlds/w/shared.json" } }, async update() {} }
    ];
    const scene = {
      id: "scShared",
      name: "Shared",
      levels,
      flags: {
        boundless: {
          lightEdits: {
            lvlA: { "0_0:l:0": { x: 111, y: 111, dim: 30, bright: 15, color: "#f00", alpha: 0.5, anim: "", elevation: 6 } },
            lvlB: { "0_0:l:0": { x: 222, y: 222, dim: 30, bright: 15, color: "#0f0", alpha: 0.5, anim: "", elevation: 16 } }
          }
        }
      },
      async update() {},
      async deleteEmbeddedDocuments() {}
    };
    const controller = {
      manifestCache: new Map(),
      lightBatch: { clearPolyCacheDB: async () => {} },
      collectLevelSpatialData: () => ({ sectors: {}, tiles: [], tileIdsToDelete: [], wallIdsToDelete: [], lightIdsToDelete: [], soundIdsToDelete: [] }),
      mount: async () => {}
    };

    await bakeSceneEditsToManifest(controller, scene, { absorbNative: false });
    assert.equal(uploadCount, 1, "shared manifestUrl across 2 levels must upload once without clobbering");
    assert.equal(uploadedManifest.levels.lvlA.sectors["0_0"].l[0][0], 111);
    assert.equal(uploadedManifest.levels.lvlB.sectors["0_0"].l[0][0], 222);
  } finally {
    globalThis.fetch = prevFetch;
    globalThis.FilePicker = prevFP;
    globalThis.game.user = prevUser;
  }
});

test("TileWorkerPool resets _supported on destroy() and respawns crashed worker slots on subsequent decode()", async () => {
  const { TileWorkerPool } = await import("../scripts/tile-worker-pool.mjs");
  let spawnCount = 0;
  const pool = new TileWorkerPool({
    poolSize: 1,
    workerFactory() {
      const id = ++spawnCount;
      return {
        onmessage: null,
        onerror: null,
        onmessageerror: null,
        postMessage(msg) {
          if (id === 1 && msg.type === "decode") {
            throw new Error("transient_crash");
          }
          if (msg.type === "decode") {
            queueMicrotask(() => this.onmessage?.({ data: { id: msg.id, bitmap: { width: 8, height: 8, close() {} }, decodeMs: 1 } }));
          }
        },
        terminate() {}
      };
    }
  });

  await assert.rejects(pool.decode("a.webp"));
  assert.equal(pool._workers[0], null);

  // Next decode must respawn slot 0 and succeed
  const bmp = await pool.decode("b.webp");
  assert.equal(bmp.width, 8);
  assert.equal(spawnCount, 2);

  pool.destroy();
  assert.equal(pool._supported, null, "destroy() must reset _supported to null");
});

test("hasTokenPermissionLazy respects Foundry v14 precedence including explicit delta deny and INHERIT", async () => {
  installBaseGlobals();
  globalThis.CONST.DOCUMENT_OWNERSHIP_LEVELS = { INHERIT: -1, NONE: 0, LIMITED: 1, OBSERVER: 2, OWNER: 3 };
  const { hasTokenPermissionLazy } = await import("../scripts/utils.mjs");

  const player = { id: "u1", isGM: false };
  const gm = { id: "gm1", isGM: true };

  // Explicit delta[uid] = NONE (0) must override baseActor[uid] = OWNER (3)
  const docDenied = {
    isLazyDelta: true,
    _source: { delta: { ownership: { u1: 0, default: 3 } } },
    baseActor: { ownership: { u1: 3, default: 3 } }
  };
  assert.equal(hasTokenPermissionLazy(docDenied, player, "OWNER"), false);
  assert.equal(hasTokenPermissionLazy(docDenied, player, "LIMITED"), false);
  assert.equal(hasTokenPermissionLazy(docDenied, gm, "OWNER"), true);

  // INHERIT (-1) in delta[uid] must fall through to baseActor[uid]
  const docInherit = {
    isLazyDelta: true,
    _source: { delta: { ownership: { u1: -1, default: 0 } } },
    baseActor: { ownership: { u1: 2, default: 0 } }
  };
  assert.equal(hasTokenPermissionLazy(docInherit, player, "OBSERVER"), true);
  assert.equal(hasTokenPermissionLazy(docInherit, player, "OWNER"), false);

  // delta.default overrides base.default when per-user entries are absent
  const docDeltaDefault = {
    isLazyDelta: true,
    _source: { delta: { ownership: { default: 1 } } },
    baseActor: { ownership: { default: 3 } }
  };
  assert.equal(hasTokenPermissionLazy(docDeltaDefault, player, "LIMITED"), true);
  assert.equal(hasTokenPermissionLazy(docDeltaDefault, player, "OBSERVER"), false);
});

test("VirtualWallEditor batched GM door updates resolve DoorInfo, notify perception, and revert by seq on error", async () => {
  installBaseGlobals();
  globalThis.foundry = {
    utils: {
      isEmpty: (o) => !o || Object.keys(o).length === 0,
      deepClone: (o) => structuredClone(o),
      expandObject: (o) => o
    }
  };
  const { VirtualWallEditor } = await import("../scripts/wall-editor.mjs");

  let rejectUpdate;
  const perceptionCalls = [];
  const applied = [];
  const doorInfos = new Map([
    ["lvl1:0_0:d:0", { dKey: "lvl1:0_0:d:0", defaultDs: 0 }],
    ["lvl1:0_0:d:1", { dKey: "lvl1:0_0:d:1", defaultDs: 2 }]
  ]);

  const scene = {
    flags: { boundless: { doorStates: {} } },
    update: () => new Promise((_res, rej) => { rejectUpdate = rej; })
  };
  globalThis.canvas = {
    scene,
    perception: { update: (flags) => perceptionCalls.push(flags) }
  };

  const controller = {
    active: true,
    _pendingDoorCommits: new Map(),
    _resolveDoorByKey: (k) => doorInfos.get(k) ?? null,
    _normalizeDoorState: (ds, def) => (Number.isFinite(ds) ? ds : def),
    _applyDoorStateLocal: (info, ds, opts) => {
      assert.equal(typeof info, "object", "must receive resolved DoorInfo object, not string key");
      applied.push({ dKey: info.dKey, ds, opts });
      return true;
    },
    updateSimAndLightBubbles: () => {}
  };

  const editor = new VirtualWallEditor(controller);
  const makeEntry = (id, dKey, ds) => ({
    id,
    dKey,
    isDoor: true,
    levelId: "lvl1",
    wKey: dKey.slice(5),
    doc: { id, ds, door: 1, updateSource() {} }
  });
  editor.mountedById.set("w1", makeEntry("w1", "lvl1:0_0:d:0", 0));
  editor.mountedById.set("w2", makeEntry("w2", "lvl1:0_0:d:1", 2));

  await editor._commitVirtualUpdates([
    { _id: "w1", ds: 1 },
    { _id: "w2", ds: 0 }
  ]);

  assert.equal(applied.length, 2);
  assert.equal(applied[0].ds, 1);
  assert.equal(applied[1].ds, 0);
  assert.equal(perceptionCalls[0].initializeVision, true);
  assert.equal(perceptionCalls[0].initializeSounds, true);

  // Trigger rejection -> must revert both doors to their defaultDs (0 and 2)
  rejectUpdate(new Error("db_fail"));
  await new Promise(r => setTimeout(r, 10));
  assert.equal(applied.length, 4);
  assert.equal(applied[2].ds, 0);
  assert.equal(applied[3].ds, 2);
  assert.equal(controller._pendingDoorCommits.size, 0);
});

test("TileWorkerPool keeps isSupported() true while respawn attempts remain so LRUTextureManager can recover", async () => {
  const { TileWorkerPool } = await import("../scripts/tile-worker-pool.mjs");
  let spawns = 0;
  const pool = new TileWorkerPool({
    poolSize: 1,
    workerFactory() {
      const idx = ++spawns;
      return {
        onmessage: null,
        onerror: null,
        onmessageerror: null,
        postMessage(msg) {
          if (idx === 1 && msg.type === "decode") {
            queueMicrotask(() => this.onerror?.({ message: "worker_oom" }));
            return;
          }
          if (msg.type === "decode") {
            queueMicrotask(() => this.onmessage?.({ data: { id: msg.id, bitmap: { width: 16, height: 16, close() {} }, decodeMs: 1 } }));
          }
        },
        terminate() {}
      };
    }
  });

  await assert.rejects(pool.decode("tile1.webp"));
  assert.equal(pool.isSupported(), true, "isSupported() must remain true while respawn attempts remain");

  const bmp = await pool.decode("tile2.webp");
  assert.equal(bmp.width, 16);
  assert.equal(spawns, 2);
  pool.destroy();
});

test("ChunkedFogManager SHARED brush reveal does not taint privateCanvas, while erase clears both and marks _dirtyPrivate", async () => {
  installBaseGlobals();
  globalThis.CONST.FOG_EXPLORATION_MODES = { DISABLED: 0, INDIVIDUAL: 1, SHARED: 2 };
  const { ChunkedFogManager } = await import("../scripts/chunked-fog.mjs");

  const makeMockCtx = () => ({
    ops: [],
    globalCompositeOperation: "source-over",
    fillStyle: "",
    save() {},
    restore() {},
    beginPath() {},
    arc(x, y, r) { this.ops.push({ op: this.globalCompositeOperation, x, y, r }); },
    fill() {},
    clearRect() {},
    drawImage() {}
  });

  const fog = new ChunkedFogManager();
  fog.enabled = true;
  fog.container = {};
  fog.sceneId = "sc1";
  fog.levelId = "lvl1";
  fog.mode = globalThis.CONST.FOG_EXPLORATION_MODES.SHARED;

  const sharedCtx = makeMockCtx();
  const privateCtx = makeMockCtx();
  const displayCtx = makeMockCtx();
  const chunk = {
    cx: 0,
    cy: 0,
    key: "0_0",
    sprite: { visible: true },
    canvas: { width: 512, height: 512 },
    ctx: displayCtx,
    sharedCanvas: { width: 512, height: 512 },
    sharedCtx,
    privateCanvas: { width: 512, height: 512 },
    privateCtx,
    hasPrivate: true,
    texture: { baseTexture: { update() {} } }
  };
  fog.chunks.set("0_0", chunk);
  fog._getOrCreateChunk = () => chunk;
  fog._recompositeChunk = () => {};
  fog._scheduleSave = () => {};
  fog._scheduleLocalCacheSave = () => {};

  // Reveal stroke in SHARED mode: must touch sharedCtx only, NEVER privateCtx or _dirtyPrivate
  fog._applyBrushStrokes([[200, 200, 50, 0]], { markDirty: true });
  assert.equal(sharedCtx.ops.length, 1);
  assert.equal(privateCtx.ops.length, 0, "SHARED reveal must not draw into privateCtx");
  assert.equal(fog._dirtyShared.has("0_0"), true);
  assert.equal(fog._dirtyPrivate.has("0_0"), false, "SHARED reveal must not mark _dirtyPrivate");

  // Erase stroke in SHARED mode: must erase both sharedCtx and privateCtx and mark _dirtyPrivate
  fog._applyBrushStrokes([[200, 200, 50, 1]], { markDirty: true });
  assert.equal(sharedCtx.ops.length, 2);
  assert.equal(sharedCtx.ops[1].op, "destination-out");
  assert.equal(privateCtx.ops.length, 1);
  assert.equal(privateCtx.ops[0].op, "destination-out");
  assert.equal(fog._dirtyPrivate.has("0_0"), true, "SHARED erase with hasPrivate must mark _dirtyPrivate");
});

test("perf-auto handles 90-degree rotated camera viewport", async () => {
  installBaseGlobals();
  const { computeExpandedViewport } = await import("../scripts/perf-auto.mjs");

  // 90 deg rotation matrix: a=0, b=1, c=-1, d=0 -> det = 1
  const stage = { worldTransform: { a: 0, b: 1, c: -1, d: 0, tx: 100, ty: 50 } };
  const vp = computeExpandedViewport(stage, { x: 0, y: 0, width: 200, height: 100 }, 0, 0);
  assert.ok(vp, "rotated stage with a=0,d=0 must produce a valid viewport");
  assert.equal(vp.minX, -50);
  assert.equal(vp.maxX, 50);
  assert.equal(vp.minY, -100);
  assert.equal(vp.maxY, 100);
});

test("applyLightingRenderScale overrides Foundry v14 non-MAX no-op setter and restores original descriptor on full", async () => {
  installBaseGlobals();
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { applyLightingRenderScale } = await import("../scripts/perf-gpu.mjs");

  const prevEnabled = PERF_CONFIG.perfEnabled;
  const prevScale = PERF_CONFIG.perfLightingScale;
  try {
    const makeFilter = () => {
      const f = { destroyed: false };
      Object.defineProperty(f, "resolution", {
        configurable: true,
        enumerable: true,
        get() { return 1; },
        set() {} // Foundry v14 LOW/MED/HIGH no-op setter
      });
      return f;
    };
    const illumFilter = makeFilter();
    const colorFilter = makeFilter();
    const darkFilter = makeFilter();

    globalThis.canvas = {
      ready: true,
      performance: { mode: 2 },
      app: { renderer: { resolution: 2, renderTexture: { current: null } } },
      effects: {
        illumination: { filter: illumFilter },
        coloration: { filter: colorFilter },
        darkness: { filter: darkFilter }
      }
    };

    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfLightingScale = "balanced";
    applyLightingRenderScale();
    assert.equal(illumFilter.resolution, 1.1, "balanced scale 0.55 * renderer resolution 2 = 1.1");
    assert.equal(colorFilter.resolution, 1.7, "balanced scale 0.85 * renderer resolution 2 = 1.7");

    PERF_CONFIG.perfLightingScale = "full";
    applyLightingRenderScale();
    assert.equal(illumFilter.resolution, 1, "full mode must restore original getter");
    assert.equal(illumFilter._blResMult, undefined);
  } finally {
    PERF_CONFIG.perfEnabled = prevEnabled;
    PERF_CONFIG.perfLightingScale = prevScale;
  }
});

test("buildMeasureCacheKey distinguishes undefined elevation from 0 and uses exact keys for short paths", async () => {
  const { buildMeasureCacheKey } = await import("../scripts/perf-cpu.mjs");

  const kUndef = buildMeasureCacheKey([{ x: 100, y: 100 }, { x: 200, y: 100 }], {});
  const kZero = buildMeasureCacheKey([{ x: 100, y: 100, elevation: 0 }, { x: 200, y: 100, elevation: 0 }], {});
  assert.ok(kUndef && kZero);
  assert.notEqual(kUndef, kZero, "elevation: undefined and elevation: 0 must not collide");
  assert.ok(kUndef.startsWith("E:"), "short paths (<= 12 waypoints) must use exact string key");
});

test("resolveFoundryClass skips deprecated foundry.canvas.tokens and resolves Roll from foundry.dice", async () => {
  installBaseGlobals();
  let deprecatedTokensTouched = false;
  class FakeRoll {}
  globalThis.foundry = {
    canvas: {
      get tokens() { deprecatedTokensTouched = true; return {}; },
      layers: {},
      placeables: {}
    },
    dice: { Roll: FakeRoll }
  };
  const { resolveFoundryClass } = await import("../scripts/perf-patcher.mjs");
  const resolved = resolveFoundryClass("Roll");
  assert.equal(resolved?.cls, FakeRoll);
  assert.equal(resolved?.path, "foundry.dice.Roll");
  assert.equal(deprecatedTokensTouched, false, "must never enumerate deprecated foundry.canvas.tokens");
});

test("isStandardTokenChild recognizes Foundry v14 levelIndicator so Token UI culling stays active", async () => {
  const { isStandardTokenChild } = await import("../scripts/perf-gpu.mjs");
  const lvlInd = { name: "levelIndicator" };
  const aura = { name: "customAura" };
  const tok = {
    turnMarker: {}, border: {}, voidMesh: {}, detectionFilterMesh: {},
    bars: {}, effects: {}, targetArrows: {}, targetPips: {},
    nameplate: {}, tooltip: {}, levelIndicator: lvlInd
  };
  assert.equal(isStandardTokenChild(tok, lvlInd), true, "v14 levelIndicator must be treated as a standard token child");
  assert.equal(isStandardTokenChild(tok, aura), false, "custom third-party children must still be detected");
});

test("applyLightingRenderScale defers during Boundless._mounting and restoreFilterResolution cleanly unwraps", async () => {
  installBaseGlobals();
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { applyLightingRenderScale, restoreFilterResolution } = await import("../scripts/perf-gpu.mjs");

  const prevBoundless = globalThis.Boundless;
  const prevScale = PERF_CONFIG.perfLightingScale;
  const prevEnabled = PERF_CONFIG.perfEnabled;
  try {
    const f = { destroyed: false };
    Object.defineProperty(f, "resolution", { configurable: true, enumerable: true, get() { return 2; }, set() {} });
    globalThis.canvas = {
      ready: true,
      performance: { mode: 2 },
      app: { renderer: { resolution: 2, renderTexture: { current: null } } },
      effects: { illumination: { filter: f }, coloration: {}, darkness: {} }
    };
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfLightingScale = "balanced";

    globalThis.Boundless = { _mounting: true };
    applyLightingRenderScale();
    assert.equal(f.resolution, 2, "must not patch filter while Boundless is mid-mount");

    globalThis.Boundless = { _mounting: false };
    applyLightingRenderScale();
    assert.equal(f.resolution, 1.1);

    assert.equal(restoreFilterResolution(f), true);
    assert.equal(f.resolution, 2, "restoreFilterResolution must restore Foundry's original getter");
    assert.equal(f._blResMult, undefined);
  } finally {
    globalThis.Boundless = prevBoundless;
    PERF_CONFIG.perfLightingScale = prevScale;
    PERF_CONFIG.perfEnabled = prevEnabled;
  }
});

test("pyramidMethods.hasReadyOtherZCovering handles zoom-out (other.z > e.z) on translucent fg and isUpper channels", async () => {
  const { pyramidMethods } = await import("../scripts/boundless-pyramid.mjs");
  const baseTile = { levelId: "l1", channel: "bg", z: 3, x0: 0, y0: 0, sizePx: 1000, layer: { isUpper: false } };
  const fgTile = { levelId: "l1", channel: "fg", z: 3, x0: 0, y0: 0, sizePx: 1000, layer: { isUpper: false } };
  const upperTile = { levelId: "l1", channel: "bg", z: 3, x0: 0, y0: 0, sizePx: 1000, layer: { isUpper: true } };
  const higherZ = [{ z: 4, x0: 0, y0: 0, sizePx: 500 }];

  assert.equal(pyramidMethods.hasReadyOtherZCovering(baseTile, higherZ), false, "opaque bg only checks lower-Z ancestors");
  assert.equal(pyramidMethods.hasReadyOtherZCovering(fgTile, higherZ), true, "translucent fg must detect higher-Z tiles on zoom-out");
  assert.equal(pyramidMethods.hasReadyOtherZCovering(upperTile, higherZ), true, "translucent isUpper must detect higher-Z tiles on zoom-out");
});

test("MegaAudioStreamer scopes token/preview anchors strictly to their own levelId", async () => {
  installBaseGlobals();
  const { MegaAudioStreamer } = await import("../scripts/audio-streamer.mjs");
  const created = [];
  globalThis.foundry = {
    canvas: {
      sources: {
        PointSoundSource: class {
          constructor() { this.attached = true; this.shape = {}; created.push(this); }
          initialize(cfg) { this.cfg = cfg; return this; }
          add() {}
          destroy() { this.destroyed = true; }
        }
      }
    }
  };
  globalThis.canvas = {
    ready: true,
    dimensions: { size: 100, distance: 5 },
    environment: { darknessLevel: 0 },
    tokens: { placeables: [{ controlled: true, document: { id: "t1", level: "lvlA", x: 100, y: 100, width: 1, height: 1 }, center: { x: 150, y: 150 }, destroyed: false }] },
    sounds: { livePreview: null, sources: new Map() }
  };

  const layerA = { level: { id: "lvlA", elevation: { base: 0 } }, simGrid: 2, simSectorPx: 1000, spec: { sectors: { "0_0": { s: [[150, 150, 20, "a.ogg", 0.5, false, true, 0, 1, 5]] } } } };
  const layerB = { level: { id: "lvlB", elevation: { base: 10 } }, simGrid: 2, simSectorPx: 1000, spec: { sectors: { "0_0": { s: [[150, 150, 20, "b.ogg", 0.5, false, true, 0, 1, 15]] } } } };

  const streamer = new MegaAudioStreamer();
  // Use macro scale (< 0.15) so viewport anchor is inactive and only the lvlA token anchor drives streaming
  streamer.update([layerA, layerB], { x0: 0, y0: 0, x1: 500, y1: 500, scale: 0.05 });
  assert.equal(streamer.activeSources.size, 1, "lvlA token anchor must NOT mount sounds on lvlB");
  assert.equal(created[0].cfg.path, "a.ogg");
});

test("ChunkedFogManager filters multi-level visionSources and allows concurrent multi-GM sharedFog updates", async () => {
  installBaseGlobals();
  globalThis.CONST.FOG_EXPLORATION_MODES = { DISABLED: 0, INDIVIDUAL: 1, SHARED: 2 };
  const { ChunkedFogManager } = await import("../scripts/chunked-fog.mjs");

  const fog = new ChunkedFogManager();
  fog.enabled = true;
  fog.container = {};
  fog.sceneId = "sc1";
  fog.levelId = "lvl1";
  fog.mode = globalThis.CONST.FOG_EXPLORATION_MODES.SHARED;

  const appliedPolys = [];
  fog._applyPolygons = (polys) => { appliedPolys.push(...polys); return true; };

  globalThis.canvas = {
    effects: {
      visionSources: new Set([
        { active: true, sourceId: "v1", level: { id: "lvl1" }, los: { points: [0, 0, 100, 0, 100, 100] }, object: { document: { level: "lvl1", hasPlayerOwner: true } } },
        { active: true, sourceId: "v2", level: { id: "lvl2" }, los: { points: [500, 500, 600, 500, 600, 600] }, object: { document: { level: "lvl2", hasPlayerOwner: true } } }
      ])
    },
    tokens: { controlled: [] }
  };

  fog.revealFromActiveVision({ broadcast: false });
  assert.equal(appliedPolys.length, 1, "must ignore vision polygons from lvl2 while viewing lvl1");
  assert.equal(appliedPolys[0][0], 0);

  // Multi-GM concurrent sharedFog: suppress own echo while saving, accept another GM's patch!
  let mergedCount = 0;
  fog._mergeChunkMap = () => { mergedCount++; };
  fog._incSavingShared("lvl1");
  fog.onSceneFogFlagsChanged({}, { lvl1: { "0_0": "data:image/png;base64,AA" } }, "gm1");
  assert.equal(mergedCount, 0, "own in-flight save echo must be suppressed");
  fog.onSceneFogFlagsChanged({}, { lvl1: { "0_0": "data:image/png;base64,BB" } }, "gm2");
  assert.equal(mergedCount, 1, "another GM's sharedFog update must NOT be dropped during local save");
  fog._decSavingShared("lvl1");
});

test("lightingMethods._onSocketMessage handles cross-scene fogReveal and doorRequest on activeGM while enforcing lock/secret guards", async () => {
  installBaseGlobals();
  const { lightingMethods } = await import("../scripts/boundless-lighting.mjs");

  const sceneUpdates = [];
  let fogHandled = 0;
  const remoteManifest = { sectors: { "0_0": { d: [[0, 0, 100, 0, 1, 0], [0, 0, 100, 0, 2, 0], [0, 0, 100, 0, 1, 2]] } } };
  const remoteScene = {
    id: "otherScene",
    levels: new Map([["lvl1", { id: "lvl1", flags: { boundless: { manifestUrl: "worlds/w/other_lvl1.json" } } }]]),
    flags: { boundless: { doorStates: {} } },
    async update(patch) { sceneUpdates.push(patch); }
  };
  globalThis.game.scenes = new Map([["otherScene", remoteScene]]);
  globalThis.canvas = { scene: { id: "gmCurrentScene" } };

  const ctrl = {
    ...lightingMethods,
    active: false, // GM is on a standard non-Boundless scene!
    async _fetchManifest(url) { return url === "worlds/w/other_lvl1.json" ? remoteManifest : null; },
    fogManager: {
      handleSocketMessage(payload, senderId) {
        if (payload.type === "fogReveal" && senderId === "player1") { fogHandled++; return true; }
        return false;
      }
    }
  };

  await ctrl._onSocketMessage({ type: "fogReveal", sceneId: "otherScene", senderId: "player1", polygons: [[0, 0, 10, 0, 10, 10]] }, "player1");
  assert.equal(fogHandled, 1, "cross-scene fogReveal must reach fogManager even when GM is on an inactive/other scene");

  // Normal unlocked door -> persisted via remoteScene.update
  await ctrl._onSocketMessage({ type: "doorRequest", sceneId: "otherScene", senderId: "player1", dKey: "lvl1::0_0_0", ds: 1 }, "player1");
  assert.equal(sceneUpdates.length, 1);
  assert.equal(sceneUpdates[0]["flags.boundless.doorStates.lvl1::0_0_0"], 1);

  // Secret door (idx 1) and locked door (idx 2) -> rejected
  await ctrl._onSocketMessage({ type: "doorRequest", sceneId: "otherScene", senderId: "player1", dKey: "lvl1::0_0_1", ds: 1 }, "player1");
  await ctrl._onSocketMessage({ type: "doorRequest", sceneId: "otherScene", senderId: "player1", dKey: "lvl1::0_0_2", ds: 1 }, "player1");
  assert.equal(sceneUpdates.length, 1, "secret and locked doors on remote scenes must remain protected");
});

test("MegaLightBatch.detachChunk preserves shared-sector resident metadata and _buildNativeEdgesSig tracks direction & threshold", async () => {
  installBaseGlobals();
  const { MegaLightBatch } = await import("../scripts/light-batch.mjs");
  const lb = new MegaLightBatch();

  const batchA = { lightIds: ["lvl1::0_0_0"], weightArray: new Float32Array(4), illumMesh: null, colorMesh: null, geometry: null };
  const batchB = { lightIds: ["lvl1::0_0_0"], weightArray: new Float32Array(4), illumMesh: null, colorMesh: null, geometry: null };
  const metaB = { id: "lvl1::0_0_0", weight: 1, batch: batchB };
  lb.chunkBatches.set("lvl1::0_0", batchA);
  lb.chunkBatches.set("lvl1::1_0", batchB);
  lb.lightMetaById.set("lvl1::0_0_0", metaB);
  lb.totalLights = 1;
  lb.activeLightsCount = 1;

  lb.detachChunk("lvl1", "0_0");
  assert.equal(lb.lightMetaById.get("lvl1::0_0_0"), metaB, "evicting chunk A must not delete chunk B's live lightMetaById");
  assert.equal(lb.totalLights, 1);

  const e1 = { a: { x: 0, y: 0 }, b: { x: 100, y: 0 }, light: 20, direction: 0, threshold: { light: 0, attenuation: false } };
  const e2 = { a: { x: 0, y: 0 }, b: { x: 100, y: 0 }, light: 20, direction: 1, threshold: { light: 0, attenuation: false } };
  const e3 = { a: { x: 0, y: 0 }, b: { x: 100, y: 0 }, light: 20, direction: 0, threshold: { light: 10, attenuation: true } };
  assert.notEqual(lb._buildNativeEdgesSig([e1]), lb._buildNativeEdgesSig([e2]), "direction change must change native edges sig");
  assert.notEqual(lb._buildNativeEdgesSig([e1]), lb._buildNativeEdgesSig([e3]), "threshold.light change must change native edges sig");
});

test("LRUTextureManager._loadFallback caches repeated missing URLs in missingSrcs to prevent 404 storms", async () => {
  installBaseGlobals();
  let loadCalls = 0;
  globalThis.foundry = {
    canvas: {
      loadTexture: async () => { loadCalls++; throw new Error("404"); }
    }
  };
  const { LRUTextureManager } = await import("../scripts/texture-manager.mjs");
  const tm = new LRUTextureManager();

  await tm.load("missing-prop.svg");
  await tm.load("missing-prop.svg");
  await tm.load("missing-prop.svg");
  assert.equal(loadCalls, 2, "must cache missing non-worker asset after 2 consecutive failures");
  assert.equal(tm.missingSrcs.has("missing-prop.svg"), true);
  tm.clear(true);
  assert.equal(tm.missingSrcs.size, 0);
});

test("MegaAudioStreamer.update never materializes lazy ActorDelta on canvasPan", async () => {
  installBaseGlobals();
  globalThis.CONST.DOCUMENT_OWNERSHIP_LEVELS = { INHERIT: -1, NONE: 0, LIMITED: 1, OBSERVER: 2, OWNER: 3 };
  const { MegaAudioStreamer } = await import("../scripts/audio-streamer.mjs");
  let actorTouched = false;
  const lazyDoc = {
    id: "npc1",
    level: "lvl1",
    isLazyDelta: true,
    _source: { delta: { ownership: {} } },
    baseActor: { hasPlayerOwner: false, ownership: { default: 0 } },
    get actor() { actorTouched = true; return null; },
    get hasPlayerOwner() { actorTouched = true; return false; }
  };
  const tok = {
    controlled: false,
    destroyed: false,
    center: { x: 100, y: 100 },
    document: lazyDoc,
    get isOwner() { actorTouched = true; return false; },
    get actor() { actorTouched = true; return null; }
  };
  globalThis.foundry = { canvas: { sources: { PointSoundSource: class {} } } };
  globalThis.canvas = {
    ready: true,
    dimensions: { size: 100, distance: 5 },
    environment: { darknessLevel: 0 },
    tokens: { placeables: [tok] },
    sounds: { livePreview: null }
  };

  const streamer = new MegaAudioStreamer();
  const layer = { level: { id: "lvl1", elevation: { base: 0 } }, simGrid: 2, simSectorPx: 1000, spec: { sectors: {} } };

  // Test both GM and non-GM paths
  globalThis.game.user = { id: "gm1", isGM: true };
  streamer.update([layer], { x0: 0, y0: 0, x1: 500, y1: 500, scale: 0.05 });
  globalThis.game.user = { id: "u1", isGM: false };
  streamer.update([layer], { x0: 0, y0: 0, x1: 500, y1: 500, scale: 0.05 });
  assert.equal(actorTouched, false, "MegaAudioStreamer must never trigger lazy ActorDelta materialization");
});

test("lightingMethods rejects non-canonical dKey syntax and toggles canonical edge for moved doors", async () => {
  installBaseGlobals();
  const { lightingMethods } = await import("../scripts/boundless-lighting.mjs");

  const edges = new Map();
  class FakeEdge { constructor(a, b, opts) { this.a = a; this.b = b; Object.assign(this, opts); } }
  globalThis.foundry = { canvas: { geometry: { edges: { Edge: FakeEdge } } } };
  globalThis.canvas = { dimensions: { size: 100, distance: 5 }, perception: { update() {} } };

  const layer = {
    level: { id: "lvl1", edges },
    simGrid: 4,
    simSectorPx: 1000,
    spec: { sectors: { "0_0": { d: [[100, 100, 200, 100, 1, 0]] } } }
  };
  const ctrl = {
    ...lightingMethods,
    levelLayers: new Map([["lvl1", layer]]),
    doorStates: new Map(),
    openDoors: new Map(),
    simSectors: new Map([["lvl1::2_0", { level: layer.level, edgeIds: [] }]]),
    closingDoorTimers: new Map(),
    wallEditor: { mountedByDoorKey: new Map(), applyDoorStateToMounted: () => false },
    resolveVirtualWall: () => ({
      c: [2100, 100, 2200, 100], // moved from sector 0_0 into sector 2_0
      move: 20, sight: 20, light: 20, sound: 20, dir: 0, door: 1, ds: 0
    })
  };

  // Crafted dot-injection key must be rejected
  assert.equal(ctrl._resolveDoorByKey("lvl1::0.0_0_0"), null, "non-canonical float dKey must be rejected");
  assert.equal(ctrl._resolveDoorByKey("lvl1::0_0_w0.0"), null);

  const info = ctrl._resolveDoorByKey("lvl1::0_0_0");
  assert.ok(info);
  assert.equal(info.kind, "d");
  assert.equal(info.sk, "0_0");

  // Simulate moved-door canonical edge in destination sector 2_0
  const canonEid = info.eid;
  edges.set(canonEid, { id: canonEid });

  // Open moved door -> canonical edge must be removed
  ctrl._applyDoorStateLocal(info, 1, { playSound: false, deferRefresh: true });
  assert.equal(edges.has(canonEid), false, "opening a moved door must delete its canonical edge");

  // Close moved door while only destination sector 2_0 (not home 0_0) is in simSectors -> canonical edge must be restored
  ctrl._applyDoorStateLocal(info, 0, { playSound: false, deferRefresh: true });
  assert.equal(edges.has(canonEid), true, "closing a moved door must restore its canonical edge in active destination sector");
  assert.equal(edges.size, 1, "closing a moved door must not create duplicate edges");
});

test("TokenImpostorLayer.refreshTokenStates updates O(K) slots and flush() coalesces atlas uploads during active decodes", async () => {
  installBaseGlobals();
  const { TokenImpostorLayer } = await import("../scripts/token-impostors.mjs");

  const imp = new TokenImpostorLayer({}, {});
  imp.mounted = true;
  imp.count = 100;
  let visScanCalls = 0;
  const updatedIds = [];
  imp._collectVisionCheckers = () => { visScanCalls++; return {}; };
  imp._updateSingleTokenState = (doc) => { updatedIds.push(doc.id); };

  imp.refreshTokenStates([{ id: "t1" }, { id: "t2" }]);
  assert.equal(visScanCalls, 1, "must compute vision checkers only once for the toggled batch");
  assert.deepEqual(updatedIds, ["t1", "t2"]);

  // Atlas upload coalescing while decodes are in flight
  let atlasUploads = 0;
  imp.atlasTexture = { baseTexture: { update() { atlasUploads++; } } };
  imp.atlasDirty = true;
  imp._activeDecodes = 2;
  imp._lastAtlasUploadMs = performance.now();
  imp.flush();
  assert.equal(atlasUploads, 0, "must defer 2048x2048 atlas upload inside 180ms window while decodes are streaming");

  imp._activeDecodes = 0;
  imp._decodeQueue = [];
  imp.flush();
  assert.equal(atlasUploads, 1, "must flush atlas immediately once decode queue drains");
});

test("TokenStreamer.materializeAndSelect calls applyRenderFlags before hex _overlapsSelection", async () => {
  installBaseGlobals();
  const { TokenStreamer } = await import("../scripts/token-streamer.mjs");
  const { TokenImpostorLayer } = await import("../scripts/token-impostors.mjs");

  let appliedBeforeOverlap = false;
  let controlled = false;
  const tokObj = {
    destroyed: false,
    parent: null,
    controlled: false,
    shape: null,
    async draw() {},
    applyRenderFlags() { this.shape = { type: "hex" }; },
    _overlapsSelection() {
      appliedBeforeOverlap = Boolean(this.shape);
      return appliedBeforeOverlap;
    },
    control() { this.controlled = true; controlled = true; return true; }
  };
  const doc = { id: "hexTok1", viewed: true, _source: { x: 100, y: 100, width: 1, height: 1 }, _object: null };
  const tokenLayer = {
    active: true,
    objects: { addChild(c) { c.parent = this; } },
    createObject: () => tokObj
  };
  globalThis.ui = { controls: { rendered: false }, notifications: { info() {}, warn() {} } };
  globalThis.canvas = {
    ready: true,
    grid: { size: 100, isHexagonal: true },
    stage: { scale: { x: 1 } },
    scene: { id: "sc1", tokens: new Map([["hexTok1", doc]]) },
    tokens: tokenLayer
  };

  const streamer = new TokenStreamer({ active: true });
  streamer.enabled = true;
  streamer.impostors = new TokenImpostorLayer({}, streamer);
  streamer.materializeAndSelect([doc], {
    releaseOthers: false,
    maxCount: 1,
    selectionRect: { x: 0, y: 0, width: 500, height: 500 }
  });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(appliedBeforeOverlap, true, "applyRenderFlags() must populate shape before _overlapsSelection on hex grids");
  assert.equal(controlled, true, "freshly materialized hex token overlapping selectionRect must be controlled");
});

test("editsMethods skips video tiles during baking", async () => {
  installBaseGlobals();
  globalThis.CONST.OCCLUSION_MODES = { NONE: 0, FADE: 1, RADIAL: 2, VISION: 3 };
  globalThis.foundry = { utils: { deepClone: (o) => structuredClone(o) } };
  const { editsMethods } = await import("../scripts/boundless-edits.mjs");

  const scene = {
    id: "scVideo",
    width: 4000,
    height: 4000,
    flags: { boundless: { manifestUrl: "worlds/w/m.json" } },
    tiles: [
      { id: "tImg", x: 100, y: 100, width: 200, height: 200, texture: { src: "img/table.webp" }, elevation: 0 },
      { id: "tVid", x: 300, y: 300, width: 200, height: 200, texture: { src: "vfx/fire.webm" }, elevation: 0 }
    ],
    walls: [],
    lights: [],
    sounds: []
  };
  const level = { id: "lvl1", elevation: { base: 0 } };
  const spatial = editsMethods.collectLevelSpatialData(scene, level);
  assert.equal(spatial.tiles.length, 1, "video tile must NOT be absorbed into static manifest");
  assert.deepEqual(spatial.tileIdsToDelete, ["tImg"]);
});

test("bakeSceneToBoundless rejects direct API re-baking of an already-baked scene", async () => {
  installBaseGlobals();
  const { bakeSceneToBoundless } = await import("../scripts/scene-baker.mjs");

  const bakedScene = {
    id: "scBaked",
    name: "Baked Map",
    flags: { boundless: { enabled: true, manifestUrl: "worlds/w/boundless/m.json" } },
    levels: [{ id: "lvl1", background: { src: null }, foreground: null, flags: { boundless: { enabled: true, manifestUrl: "worlds/w/boundless/m.json" } } }]
  };
  await assert.rejects(
    bakeSceneToBoundless({}, bakedScene, { createCopy: false }),
    /already baked/i
  );
});

test("TokenStreamer.onCombatChanged queues unmounted combatants using _queuedIds and { doc, distSq } format", async () => {
  installBaseGlobals();
  const { TokenStreamer } = await import("../scripts/token-streamer.mjs");
  const { TokenImpostorLayer } = await import("../scripts/token-impostors.mjs");

  const doc = { id: "npcCombat1", viewed: true, _source: { x: 200, y: 200, width: 1, height: 1 }, _object: null };
  globalThis.game.combat = {
    combatants: [{ sceneId: "sc1", tokenId: "npcCombat1" }]
  };
  globalThis.canvas = {
    ready: true,
    scene: { id: "sc1", tokens: new Map([["npcCombat1", doc]]) },
    tokens: { objects: { children: [] } }
  };

  const streamer = new TokenStreamer({ active: true });
  streamer.enabled = true;
  streamer.impostors = new TokenImpostorLayer({}, streamer);
  streamer._pumping = true; // prevent rAF scheduling in unit test

  assert.doesNotThrow(() => streamer.onCombatChanged());
  assert.equal(streamer._queuedIds.has("npcCombat1"), true);
  assert.equal(streamer._drawQueue.length, 1);
  assert.equal(streamer._drawQueue[0].doc, doc);
  assert.equal(streamer._drawQueue[0].distSq, 0);
});

test("lightingMethods enforces player doorRequest authorization and pause guard", async () => {
  installBaseGlobals();
  const { lightingMethods } = await import("../scripts/boundless-lighting.mjs");

  const hiddenScene = { id: "scHidden", active: false, navigation: false, testUserPermission: () => false, tokens: [] };
  const activeScene = { id: "scActive", active: true, navigation: true, testUserPermission: () => true, tokens: [] };
  const player = { id: "p1", isGM: false, active: true };
  const gm = { id: "gm1", isGM: true, active: true };
  globalThis.game.users = { get: (id) => (id === "p1" ? player : id === "gm1" ? gm : null) };

  globalThis.game.paused = false;
  assert.equal(lightingMethods._isAuthorizedDoorRequester({ senderId: "p1" }, hiddenScene), false, "player must not toggle doors on hidden scene");
  assert.equal(lightingMethods._isAuthorizedDoorRequester({ senderId: "p1" }, activeScene), true, "player can toggle doors on active scene when unpaused");
  globalThis.game.paused = true;
  assert.equal(lightingMethods._isAuthorizedDoorRequester({ senderId: "p1" }, activeScene), false, "player must not toggle doors while game is paused");
  assert.equal(lightingMethods._isAuthorizedDoorRequester({ senderId: "gm1" }, hiddenScene), true, "GM remains authorized");
});

test("ChunkedFogManager discards stale user-flag fog via fogResetId and rejects oversized/unauthorized fogReveal", async () => {
  installBaseGlobals();
  const { ChunkedFogManager } = await import("../scripts/chunked-fog.mjs");

  let mergedCount = 0;
  let userCleaned = false;
  globalThis.game.user = {
    id: "u1",
    isGM: false,
    flags: {
      boundless: {
        fog: { sc1: { lvl1: { "0_0": "data:image/png;base64,AA==" } } },
        fogMeta: { sc1: { lvl1: { resetId: "oldReset", savedAt: 100 } } }
      }
    },
    update: async () => { userCleaned = true; }
  };
  const mgr = new ChunkedFogManager();
  mgr.sceneId = "sc1";
  mgr.levelId = "lvl1";
  mgr.fogMode = 0;
  mgr._mergeChunkMap = () => { mergedCount++; };

  const scene = {
    id: "sc1",
    flags: { boundless: { fogResetId: { lvl1: "newReset" }, fogResetAt: { lvl1: 500 } } }
  };
  mgr._loadPersistedFog(scene);
  assert.equal(mergedCount, 0, "stale user-flag fog written before latest reset must be discarded");
  assert.equal(userCleaned, true, "stale user-flag fog should be pruned asynchronously");

  // Polygon size cap rejects continent-wide spoofed reveal polygons
  const filtered = mgr._filterReasonablePolygons([
    [0, 0, 500, 0, 500, 500],
    [0, 0, 50000, 0, 50000, 50000]
  ]);
  assert.equal(filtered.length, 1, "oversized spoofed fogReveal polygon must be dropped");
});

test("scene-baker handles elongated aspect ratio, maxDim < tilePx stitch scaling, and literal % in getDirAndFilename", async () => {
  const { computePyramidPlan, computeStitchPyramidPlan, getDirAndFilename } = await import("../scripts/scene-baker.mjs");

  // 8000x2000 bounds with 4000x4000 fill image -> vertical density needs z=4 (not z=2)
  const plan = computePyramidPlan(8000, 2000, 4000, 4000, 1024);
  assert.equal(plan.maxZoomZ, 4, "elongated bounds with high vertical source resolution must preserve vertical zoom detail");

  // Stitch when maxDim < tilePx must scale down instead of cropping 75%
  const stitch = computeStitchPyramidPlan({ maxZoomZ: 0, worldPx: 4000, tilePx: 1024, bounds: { x: 0, y: 0, w: 4000, h: 4000 }, maxDim: 512 });
  assert.equal(stitch.outW, 512);
  assert.equal(stitch.outH, 512);
  assert.ok(Math.abs(stitch.tileWorld * stitch.scaleZ - 512) < 0.01, "stitched tile width must fit maxDim when maxDim < tilePx");

  // Literal % in one path segment must not prevent decoding %20 in other segments
  const parsed = getDirAndFilename("worlds/my%20world/100%_map/pyramid_manifest.json", "fallback");
  assert.equal(parsed.dir, "worlds/my world/100%_map");
  assert.equal(parsed.filename, "pyramid_manifest.json");
});

test("Boundless.mount does not set _mounting on standard scenes, and TokenImpostorLayer destroys VBO buffers", async () => {
  installBaseGlobals();
  globalThis.Hooks = { on() {}, once() {} };
  const { Boundless } = await import("../scripts/boundless.mjs");
  const { TokenImpostorLayer } = await import("../scripts/token-impostors.mjs");

  const standardScene = { id: "std1", name: "Tavern", flags: {}, levels: [] };
  const p = Boundless.mount(standardScene);
  assert.equal(Boundless._mounting, false, "mounting a standard non-Boundless scene must not block applyLightingRenderScale with _mounting");
  await p;

  const imp = new TokenImpostorLayer({}, {});
  let bufDestroyed = 0;
  let geomDestroyed = false;
  const fakeGeom = {
    buffers: [{ destroy() { bufDestroyed++; } }, { destroy() { bufDestroyed++; } }],
    destroy() { geomDestroyed = true; }
  };
  imp._destroyGeometry(fakeGeom);
  assert.equal(bufDestroyed, 2, "all PIXI.Buffer VBOs must be destroyed explicitly");
  assert.equal(geomDestroyed, true);
});

test("overlayMethods renders hidden tiles at 0.5x for GM without alpha^2 on batchOcclusion and masks hoverFade with SURFACE", async () => {
  installBaseGlobals();
  globalThis.CONST.OCCLUSION_MODES = { NONE: 0, FADE: 1, RADIAL: 2, VISION: 4, SURFACE: 8 };
  globalThis.foundry = {
    canvas: { groups: { PrimaryCanvasGroup: { SORT_LAYERS: { TILES: 500 } } } },
    utils: { Color: { from: () => ({ valid: true, valueOf: () => 0xffffff }) } }
  };
  const { overlayMethods } = await import("../scripts/boundless-overlays.mjs");

  const makeMesh = () => ({
    anchor: { set() {} },
    position: { set() {} },
    scale: { x: 1, y: 1 },
    pluginName: "batchOcclusion",
    updateCanvasTransform() {}
  });
  const added = [];
  globalThis.canvas = { primary: { addChild(m) { added.push(m); } } };

  const ctrl = {
    ...overlayMethods,
    active: true,
    _mountGen: 1,
    tileEditsRev: 0,
    levelLayers: new Map([["lvl1", { level: { id: "lvl1", isView: true }, isUpper: false, lastTargetZ: 2, zOffset: 0, simGrid: 4, simSectorPx: 1000 }]]),
    activeVirtualTiles: new Map(),
    texMgr: { getSync: () => ({ width: 100, height: 100, baseTexture: { valid: true, destroyed: false }, destroyed: false }) },
    acquireMesh: makeMesh,
    _shouldMountInteriorTiles: () => true,
    _syncShowstopperMeshDof: () => {},
    _emit: () => {}
  };
  const layer = ctrl.levelLayers.get("lvl1");
  const tex = { width: 100, height: 100, baseTexture: { valid: true, destroyed: false }, destroyed: false };

  // Semi-transparent tile with FADE | SURFACE occlusion: m.alpha must stay 1.0 (not 0.5^2) and hoverFade must be false
  const occMesh = ctrl._mountVirtualTileMesh({
    fullId: "lvl1::0", lid: "lvl1", tid: 0, layer, defaultElev: 0, reqRev: 0, gen: 1, tex,
    tSpec: { src: "a.webp", x: 100, y: 100, w: 200, h: 200, alpha: 0.5, hidden: false, occlusionMode: 1 | 8 }
  }, { x0: 0, y0: 0, x1: 1000, y1: 1000, scale: 1 });
  assert.equal(occMesh.alpha, 1.0, "batchOcclusion mesh must keep m.alpha=1.0 to avoid alpha^2 darkening");
  assert.equal(occMesh.unoccludedAlpha, 0.5);
  assert.equal(occMesh.hoverFade, false, "combined FADE | SURFACE occlusion must not enable hoverFade");

  // Hidden decorative tile for GM: uses batch shader with alpha * 0.5
  const decMesh = ctrl._mountVirtualTileMesh({
    fullId: "lvl1::1", lid: "lvl1", tid: 1, layer, defaultElev: 0, reqRev: 0, gen: 1, tex,
    tSpec: { src: "b.webp", x: 100, y: 100, w: 200, h: 200, alpha: 0.8, hidden: true, occlusionMode: 0 }
  }, { x0: 0, y0: 0, x1: 1000, y1: 1000, scale: 1 });
  assert.equal(decMesh.pluginName, "batch");
  assert.ok(Math.abs(decMesh.alpha - 0.4) < 1e-6, "hidden decorative tile for GM must render at 0.5x alpha");
});

test("utils edge cases: case-insensitive hasTokenPermissionLazy, NONE level, smoothstep equal edges, and null anchorX", async () => {
  installBaseGlobals();
  globalThis.CONST.DOCUMENT_OWNERSHIP_LEVELS = { INHERIT: -1, NONE: 0, LIMITED: 1, OBSERVER: 2, OWNER: 3 };
  const { hasTokenPermissionLazy, smoothstep, getVirtualTileBounds } = await import("../scripts/utils.mjs");

  const doc = { isLazyDelta: true, _source: { delta: { ownership: {} } }, baseActor: { ownership: { u1: 2, default: 0 } } };
  assert.equal(hasTokenPermissionLazy(doc, { id: "u1", isGM: false }, "observer"), true, "lowercase 'observer' must not escalate to OWNER");
  assert.equal(hasTokenPermissionLazy({ isLazyDelta: true, _source: {}, baseActor: { ownership: {} } }, { id: "u2", isGM: false }, "NONE"), true, "NONE (0) permission must return true");
  assert.equal(Number.isNaN(smoothstep(5, 5, 5)), false, "smoothstep(e, e, e) must not produce NaN");
  assert.equal(smoothstep(5, 5, 5), 1);
  assert.equal(smoothstep(5, 5, 4), 0);

  const b = getVirtualTileBounds({ x: 100, y: 200, w: 400, h: 200, anchorX: null, anchorY: null });
  assert.equal(b.pivX, 300, "null anchorX must center pivot like undefined");
  assert.equal(b.pivY, 300);
});

test("perf-auto preserves third-party mesh.renderable = false hides (fa-nexus / burn-living-map)", async () => {
  installBaseGlobals();
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { updateStandardSceneCulling, restoreAllStandardCulling } = await import("../scripts/perf-auto.mjs");

  const prevEnabled = PERF_CONFIG.perfEnabled;
  const prevAuto = PERF_CONFIG.perfAutoCulling;
  PERF_CONFIG.perfEnabled = true;
  PERF_CONFIG.perfAutoCulling = true;
  try {
    const thirdPartyHiddenMesh = {
      renderable: false,
      destroyed: false,
      canvasBounds: { x: 100, y: 100, width: 100, height: 100 }
    };
    const offscreenMesh = {
      renderable: true,
      destroyed: false,
      canvasBounds: { x: 9000, y: 9000, width: 100, height: 100 }
    };
    const tiles = [
      { mesh: thirdPartyHiddenMesh, document: { x: 100, y: 100, width: 100, height: 100 } },
      { mesh: offscreenMesh, document: { x: 9000, y: 9000, width: 100, height: 100 } }
    ];
    for (let i = 0; i < 12; i++) {
      tiles.push({
        mesh: { renderable: true, destroyed: false, canvasBounds: { x: 200, y: 200, width: 50, height: 50 } },
        document: { x: 200, y: 200, width: 50, height: 50 }
      });
    }
    globalThis.canvas = {
      ready: true,
      scene: { id: "std2", flags: {} },
      level: { id: "lvl1", flags: {} },
      stage: { worldTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 } },
      app: { renderer: { screen: { x: 0, y: 0, width: 1000, height: 1000 } } },
      tiles: { placeables: tiles, highlightObjects: false }
    };

    updateStandardSceneCulling();
    assert.equal(thirdPartyHiddenMesh.renderable, false, "third-party hidden mesh must stay renderable=false on viewport culling");
    assert.equal(offscreenMesh.renderable, false, "offscreen tile should be culled by Boundless");
    assert.equal(offscreenMesh._blStdCulled, true);

    restoreAllStandardCulling();
    assert.equal(thirdPartyHiddenMesh.renderable, false, "restoreAllStandardCulling must NOT unhide third-party hidden meshes");
    assert.equal(offscreenMesh.renderable, true, "Boundless-culled tile must be restored");
  } finally {
    PERF_CONFIG.perfEnabled = prevEnabled;
    PERF_CONFIG.perfAutoCulling = prevAuto;
  }
});

test("ChunkedFogManager._loadPersistedFog tolerates player clock skew when meta.resetId matches sceneResetId", async () => {
  installBaseGlobals();
  const { ChunkedFogManager } = await import("../scripts/chunked-fog.mjs");

  let mergedCount = 0;
  let userDeleted = false;
  globalThis.game.user = {
    id: "u1",
    isGM: false,
    flags: {
      boundless: {
        fog: { sc1: { lvl1: { "0_0": "data:image/png;base64,AA==" } } },
        // Player clock lags 10 minutes behind GM's fogResetAt, but resetId matches!
        fogMeta: { sc1: { lvl1: { resetId: "reset42", savedAt: 100 } } }
      }
    },
    update: async () => { userDeleted = true; }
  };
  const mgr = new ChunkedFogManager();
  mgr.sceneId = "sc1";
  mgr.levelId = "lvl1";
  mgr.fogMode = 0;
  mgr._mergeChunkMap = () => { mergedCount++; };

  const scene = {
    id: "sc1",
    flags: { boundless: { fogResetId: { lvl1: "reset42" }, fogResetAt: { lvl1: 999999 } } }
  };
  mgr._loadPersistedFog(scene);
  assert.equal(mergedCount, 1, "valid player fog with matching resetId must survive GM/player clock skew");
  assert.equal(userDeleted, false, "valid player fog must NOT be deleted due to clock skew");
});

test("VirtualLayerEditors._clearLights({ keepProtected: true }) keeps open config sheets alive on zoom-out", async () => {
  installBaseGlobals();
  const { VirtualLayerEditors } = await import("../scripts/layer-editors.mjs");

  globalThis.canvas = { level: { id: "lvl1" } };
  let closedOnSwitch = false;
  const ed = new VirtualLayerEditors({ active: true });
  const openEntry = {
    id: "ml1", key: "0_0:l:0", levelId: "lvl1",
    doc: { _sheet: { rendered: true, close() { closedOnSwitch = true; } } },
    placeable: { controlled: false, destroyed: false, destroy() {} }
  };
  const idleEntry = {
    id: "ml2", key: "0_0:l:1", levelId: "lvl1",
    doc: { _sheet: null },
    placeable: { controlled: false, destroyed: false, destroy() {} }
  };
  ed.lightsByKey.set(openEntry.key, openEntry);
  ed.lightsById.set(openEntry.id, openEntry);
  ed.lightsByKey.set(idleEntry.key, idleEntry);
  ed.lightsById.set(idleEntry.id, idleEntry);

  ed._clearLights({ keepProtected: true });
  assert.equal(ed.lightsByKey.has(openEntry.key), true, "light with open sheet on current level must survive zoom-out clear");
  assert.equal(closedOnSwitch, false, "must not close open sheet on same level");
  assert.equal(ed.lightsByKey.has(idleEntry.key), false, "idle light should be unmounted on zoom-out");

  // Switching to another level must tear down protected entries from the old level
  globalThis.canvas = { level: { id: "lvl2" } };
  ed._clearLights({ keepProtected: true });
  assert.equal(ed.lightsByKey.has(openEntry.key), false, "old-level sheet must be closed after level switch");
  assert.equal(closedOnSwitch, true);
});

test("VirtualWallEditor prioritizes viewed level in _getDoorLayers and hides other-level DoorControls", async () => {
  installBaseGlobals();
  const { VirtualWallEditor } = await import("../scripts/wall-editor.mjs");

  const layerGround = { level: { id: "ground", elevation: { base: 0 } }, spec: { sectors: {} } };
  const layerUpper = { level: { id: "upper", elevation: { base: 10 } }, spec: { sectors: {} } };
  globalThis.canvas = {
    level: layerUpper.level,
    scene: { id: "s1" }
  };
  const ctrl = {
    active: true,
    levelLayers: new Map([["ground", layerGround], ["upper", layerUpper]]),
    visibleLevelLayers: [layerGround, layerUpper]
  };
  const editor = new VirtualWallEditor(ctrl);
  const ordered = editor._getDoorLayers(true);
  assert.equal(ordered[0].level.id, "upper", "viewed level must come first so lower floors cannot exhaust doorCap");
  assert.equal(ordered[1].level.id, "ground");

  const dcGround = { visible: true, isVisible: true, destroyed: false };
  const dcUpper = { visible: true, isVisible: true, destroyed: false };
  editor.mountedByDoorKey.set("ground::0_0_0", { levelId: "ground", wall: { doorControl: dcGround } });
  editor.mountedByDoorKey.set("upper::0_0_0", { levelId: "upper", wall: { doorControl: dcUpper } });
  editor.refreshDoorVisibility();
  assert.equal(dcGround.visible, false, "DoorControl from non-viewed level must be hidden");
  assert.equal(dcUpper.visible, true, "DoorControl on viewed level must stay visible");
});

test("MegaLightBatch returns -1.0 shader time when animateLightSources is false", async () => {
  installBaseGlobals();
  const { MegaLightBatch } = await import("../scripts/light-batch.mjs");

  const lb = new MegaLightBatch();
  globalThis.canvas = {
    effects: { animateLightSources: false },
    app: { ticker: { lastTime: 12345 } }
  };
  assert.equal(lb._getEffectiveShaderTime(), -1.0, "disabled animation must send negative uTime sentinel so shader stays static");

  globalThis.canvas.effects.animateLightSources = true;
  assert.equal(lb._getEffectiveShaderTime(), 12.345);
});

test("ChunkedFogManager._loadPersistedFog treats missing fogMeta as stale when sceneResetId is set", async () => {
  installBaseGlobals();
  const { ChunkedFogManager } = await import("../scripts/chunked-fog.mjs");

  let mergedCount = 0;
  let clearedFlag = false;
  globalThis.game.user = {
    id: "u1",
    isGM: false,
    flags: {
      boundless: {
        fog: { sc1: { lvl1: { "0_0": "data:image/png;base64,AA==" } } }
        // No fogMeta at all (legacy / pre-reset fog)
      }
    },
    update: async () => { clearedFlag = true; }
  };
  const mgr = new ChunkedFogManager();
  mgr.sceneId = "sc1";
  mgr.levelId = "lvl1";
  mgr.fogMode = 0;
  mgr._mergeChunkMap = () => { mergedCount++; };

  const scene = {
    id: "sc1",
    flags: { boundless: { fogResetId: { lvl1: "reset99" }, fogResetAt: { lvl1: 5000 } } }
  };
  mgr._loadPersistedFog(scene);
  assert.equal(mergedCount, 0, "legacy player fog without fogMeta must NOT resurrect after GM Reset Fog");
  assert.equal(clearedFlag, true, "stale legacy fog flag should be cleaned up");
});

test("overlayMethods.isPointUnderBakedRoof respects maxZ", async () => {
  installBaseGlobals();
  const { overlayMethods } = await import("../scripts/boundless-overlays.mjs");

  // isPointUnderBakedRoof must ignore virtual roof tiles above their maxZ cutoff
  const lvlObj = { id: "lvl1", isView: true, elevation: { bottom: 0, top: 20 } };
  globalThis.canvas = { level: lvlObj, masks: {} };
  const tileSpec = { x: 0, y: 0, w: 500, h: 500, elevation: 20, alpha: 1, minZ: 1, maxZ: 4, src: "roof.webp" };
  const ovCtrl = {
    ...overlayMethods,
    activeOverlays: new Map(),
    activeVirtualTiles: new Map(),
    resolveVirtualTile: (_lid, _tid, raw) => raw,
    _collectVirtualTileCandidates: () => [0],
    levelLayers: new Map([[
      "lvl1",
      {
        level: lvlObj,
        simGrid: 4,
        simSectorPx: 1000,
        lastTargetZ: 5,
        spec: {
          tiles: [tileSpec]
        }
      }
    ]])
  };
  assert.equal(ovCtrl.isPointUnderBakedRoof("lvl1", 100, 100, 0), false, "roof tile with maxZ=4 must not occlude when curTargetZ=5");
  ovCtrl.levelLayers.get("lvl1").lastTargetZ = 4;
  assert.equal(ovCtrl.isPointUnderBakedRoof("lvl1", 100, 100, 0), true, "roof tile with maxZ=4 should occlude when curTargetZ=4 and unmounted");
});

test("TokenImpostorLayer evicts LRU atlas slots when full and resets atlas on flush({ forceAtlas: true })", async () => {
  installBaseGlobals();
  const { TokenImpostorLayer } = await import("../scripts/token-impostors.mjs");

  const layer = new TokenImpostorLayer({});
  layer.mounted = true;
  layer.atlasCanvas = { width: 1024, height: 1024 };
  let clearRectCalls = 0;
  layer.atlasCtx = { clearRect() { clearRectCalls++; } };
  layer.atlasBaseTex = { update() {}, destroy() {} };
  layer.atlasTex = { destroy() {} };
  layer._initAtlas = () => {
    layer.atlasCanvas = { width: 1024, height: 1024 };
    layer.atlasCtx = { clearRect() { clearRectCalls++; } };
    layer.atlasBaseTex = { update() {} };
  };
  layer._decodeAndPack = async () => {};

  // Fill atlas manually up to capacity (CELL_PX=160 -> atlasSize=320 => 2x2 = 4 slots)
  layer.atlasSize = 320;
  for (let i = 0; i < 4; i++) {
    const k = `T|art_${i}.webp`;
    layer.slotsByKey.set(k, {
      col: i % 2,
      row: Math.floor(i / 2),
      ready: true,
      failed: false,
      decoding: false,
      lastUsedMs: 100 + i * 10,
      spec: { slotKey: k, artSrc: `art_${i}.webp` }
    });
    layer.docsByKey.set(k, new Set([`tok_${i}`]));
  }
  layer.nextSlotIdx = 4;

  // Requesting a 5th slot must evict the oldest LRU slot (art_0.webp)
  const evicted = layer._requestAtlasSlot({ slotKey: "T|art_new.webp", artSrc: "art_new.webp" });
  assert.ok(evicted, "should allocate a slot via LRU eviction when atlas is full");
  assert.equal(layer.slotsByKey.has("T|art_0.webp"), false, "oldest LRU slot must be evicted");
  assert.equal(layer.slotsByKey.has("T|art_new.webp"), true, "new slot must be registered");
  assert.equal(evicted.col, 0);
  assert.equal(evicted.row, 0);

  // flush({ forceAtlas: true }) must bypass the 180ms streaming throttle and immediately upload atlasTexture
  let atlasUpdates = 0;
  layer.atlasTexture = { baseTexture: { update() { atlasUpdates++; } } };
  layer.atlasDirty = true;
  layer._activeDecodes = 1;
  layer._lastAtlasUploadMs = performance.now();
  layer.flush();
  assert.equal(atlasUpdates, 0, "normal flush should throttle atlas upload while streaming");
  layer.flush({ forceAtlas: true });
  assert.equal(atlasUpdates, 1, "forceAtlas flush must immediately upload atlasTexture");
  assert.equal(layer.atlasDirty, false);
});

test("overlayMethods.syncVirtualTiles deduplicates shared multi-level virtual tiles across visible levels", async () => {
  installBaseGlobals();
  const { overlayMethods } = await import("../scripts/boundless-overlays.mjs");

  const sharedTile = {
    src: "props/table.webp", x: 100, y: 100, w: 200, h: 200,
    elevation: 0, rot: 0, sort: 0, alpha: 1
  };
  const mounted = [];
  const ctrl = {
    ...overlayMethods,
    activeVirtualTiles: new Map(),
    virtualTilePending: new Set(),
    pendingVirtualTileMounts: [],
    _pendingVirtualTileKeys: new Set(),
    tileEditsRev: 0,
    _mountGen: 1,
    texMgr: {
      getSync: () => ({ valid: true }),
      load: async () => null
    },
    isActivelyMoving: () => false,
    _shouldMountInteriorTiles: () => true,
    _collectVirtualTileCandidates: () => [0],
    resolveVirtualTile: (_lid, _tid, raw) => raw,
    _isVirtualTileOccludedByUpper: () => false,
    getViewportWorldRect: () => ({ x0: 0, y0: 0, x1: 1000, y1: 1000, scale: 1 }),
    _mountVirtualTileMesh: (fullId) => { mounted.push(fullId); }
  };

  const makeLayer = (id, isView) => ({
    level: { id, isView, elevation: { bottom: 0, top: 20 } },
    simGrid: 2,
    simSectorPx: 1000,
    zOffset: 0,
    lastTileKey: "",
    spec: { tiles: [sharedTile], sectors: { "0_0": { t: [0] } } }
  });
  const upper = makeLayer("lvlUpper", true);
  const lower = makeLayer("lvlLower", false);
  const vp = { x0: 0, y0: 0, x1: 1000, y1: 1000, scale: 1 };
  const sharedVtSeen = new Set();

  ctrl.syncVirtualTiles(upper, 1, vp, sharedVtSeen);
  ctrl.syncVirtualTiles(lower, 1, vp, sharedVtSeen);

  assert.equal(ctrl.pendingVirtualTileMounts.length, 1, "shared multi-level virtual tile must only be queued once across visible levels");
  assert.equal(ctrl.pendingVirtualTileMounts[0].fullId, "lvlUpper::0", "viewed level must win deduplication");
});

test("TokenImpostorLayer suppresses impostors for frustum-culled native tokens at tactical zoom and defers hidden atlas uploads", async () => {
  installBaseGlobals();
  const { TokenImpostorLayer } = await import("../scripts/token-impostors.mjs");

  const tokensObjects = {};
  globalThis.canvas = {
    tokens: { objects: tokensObjects },
    grid: { size: 100 },
    level: { id: "lvl1" }
  };
  globalThis.game.user = { id: "gm1", isGM: true };

  const layer = new TokenImpostorLayer({
    isActivelyMoving: () => false
  });
  layer.mounted = true;
  layer.streamer = { _nativeTokensActive: true, isTokenDrawing: () => false };

  const doc = {
    id: "t1",
    viewed: true,
    _source: { x: 5000, y: 5000, width: 1, height: 1, hidden: false },
    _object: {
      destroyed: false,
      parent: tokensObjects,
      visible: true,
      renderable: false, // frustum-culled offscreen at tactical zoom
      mesh: { destroyed: false, renderable: false }
    }
  };
  const res = layer._computeTokenAlpha(doc, { isGM: true, tokenVision: false, visionSourceDocIds: new Set() });
  assert.equal(res.alpha, 0, "frustum-culled native token at tactical zoom must NOT trigger GPU impostor rendering");

  // Atlas upload deferred while mesh.visible === false, allowed with forceAtlas: true
  let uploads = 0;
  layer.mesh = { visible: false };
  layer.atlasTexture = { baseTexture: { update() { uploads++; } } };
  layer.atlasDirty = true;
  layer.flush();
  assert.equal(uploads, 0, "atlas upload must be deferred when impostor mesh is hidden");
  layer.flush({ forceAtlas: true });
  assert.equal(uploads, 1, "forceAtlas flush must upload even when mesh is hidden");
});

test("applyLightingRenderScale hides empty CanvasDarknessEffects FBO when no darkness sources exist", async () => {
  installBaseGlobals();
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const { applyLightingRenderScale } = await import("../scripts/perf-gpu.mjs");

  const prevEnabled = PERF_CONFIG.perfEnabled;
  const prevScale = PERF_CONFIG.perfLightingScale;
  try {
    const darkness = { destroyed: false, visible: true, children: [], filters: [{}] };
    globalThis.canvas = {
      ready: true,
      performance: { mode: 2 },
      app: { renderer: { resolution: 1, renderTexture: { current: null } } },
      effects: { illumination: {}, coloration: {}, darkness }
    };
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfLightingScale = "full";
    applyLightingRenderScale();
    assert.equal(darkness.visible, false, "empty darkness layer with only VoidFilter should skip FBO pass");

    darkness.children.push({});
    applyLightingRenderScale();
    assert.equal(darkness.visible, true, "darkness layer must re-enable as soon as a darkness source exists");

    darkness.children.length = 0;
    PERF_CONFIG.perfEnabled = false;
    applyLightingRenderScale();
    assert.equal(darkness.visible, true, "disabling perf engine must restore darkness layer visibility");
  } finally {
    PERF_CONFIG.perfEnabled = prevEnabled;
    PERF_CONFIG.perfLightingScale = prevScale;
  }
});

test("MegaLightBatch.updateViewport uses hysteresis cull box to avoid redundant GPU indexBuffer updates on small pans", async () => {
  installBaseGlobals();
  const { MegaLightBatch } = await import("../scripts/light-batch.mjs");

  const lb = new MegaLightBatch();
  let bufUpdates = 0;
  lb.indexBuffer = { update() { bufUpdates++; } };
  lb.illumMesh = { visible: false, size: 0 };
  lb.colorMesh = { visible: false, size: 0 };
  lb.activeLightsCount = 2;
  lb.allIndices = new Uint32Array([0, 1, 2, 3, 4, 5]);
  lb.visibleIndices = new Uint32Array(6);
  lb.sectorBounds = [
    { minX: 0, minY: 0, maxX: 500, maxY: 500, idxStart: 0, idxCount: 3 },
    { minX: 1200, minY: 0, maxX: 1700, maxY: 500, idxStart: 3, idxCount: 3 }
  ];

  lb.updateViewport({ x0: 100, y0: 100, x1: 900, y1: 600, scale: 1 });
  assert.equal(bufUpdates, 1, "first updateViewport should pack visible sectors");

  // Small 80px pan stays inside 450px hysteresis cull box -> 0 sector scans and 0 GPU buffer updates
  lb.updateViewport({ x0: 180, y0: 140, x1: 980, y1: 640, scale: 1 });
  assert.equal(bufUpdates, 1, "small pan inside hysteresis box must not re-upload indexBuffer");
});

test("wrapTargetMethod zero-alloc direct wrapper preserves reentrant `this` and 0..6 arguments", async () => {
  const { wrapTargetMethod } = await import("../scripts/perf-patcher.mjs");

  const obj = {
    tag: "A",
    inner(x) { return `${this.tag}:${x}`; },
    outer(a, b, c, d, e) { return `${this.inner(a + b)}|${c},${d},${e}`; }
  };
  const obj2 = { tag: "B", inner: obj.inner };

  wrapTargetMethod(obj, "inner", "test.reentrant.inner", function (wrapped, x) {
    return `[${wrapped(x * 2)}]`;
  });
  wrapTargetMethod(obj, "outer", "test.reentrant.outer", function (wrapped, a, b, c, d, e) {
    const other = obj.inner.call(obj2, 5);
    return `${other}+${wrapped(a, b, c, d, e)}`;
  });

  assert.equal(obj.outer(1, 2, 3, 4, 5), "[B:10]+[A:6]|3,4,5");
});

test("pyramidMethods._isRectOccludedByUpperLevels uses O(1) 2D prefix sum accurately", async () => {
  const { pyramidMethods } = await import("../scripts/boundless-pyramid.mjs");

  // 4x4 mask where (2,2) is transparent (alpha=0) and all other 15 pixels are opaque (alpha=255)
  const dim = 4;
  const stride = dim + 1;
  const alpha = new Uint8Array(dim * dim).fill(255);
  alpha[2 * dim + 2] = 0;
  const prefix = new Uint32Array(stride * stride);
  for (let py = 0; py < dim; py++) {
    let rowSum = 0;
    for (let px = 0; px < dim; px++) {
      if (alpha[py * dim + px] >= 240) rowSum++;
      prefix[(py + 1) * stride + (px + 1)] = prefix[py * stride + (px + 1)] + rowSum;
    }
  }
  const lower = { level: { id: "l0", isView: false, elevation: { bottom: 0, top: 20 } }, isUpper: false };
  const upper = {
    level: { id: "l1", isView: true, elevation: { bottom: 20, top: 40 } },
    isUpper: false,
    opacityMask: { alpha, prefix, stride, w: dim, h: dim, x0: 0, y0: 0, worldW: 400, worldH: 400 }
  };
  const ctrl = { ...pyramidMethods, visibleLevelLayers: [lower, upper] };

  assert.equal(ctrl._isRectOccludedByUpperLevels(lower, 10, 10, 80, 80), true, "fully opaque quadrant (pixels 0..1) must be occluded");
  assert.equal(ctrl._isRectOccludedByUpperLevels(lower, 180, 180, 150, 150), false, "rect containing transparent pixel (2,2) must NOT be occluded");
});

test("ChunkedFogManager.updateViewportCulling caches chunk coordinates and updates on boundary crossing", async () => {
  installBaseGlobals();
  const { ChunkedFogManager } = await import("../scripts/chunked-fog.mjs");

  const mgr = new ChunkedFogManager();
  mgr.enabled = true;
  const s0 = { visible: false };
  const s2 = { visible: true };
  mgr.chunks.set("0_0", { cx: 0, cy: 0, sprite: s0 });
  mgr.chunks.set("2_0", { cx: 2, cy: 0, sprite: s2 });

  mgr.updateViewportCulling({ x0: 100, y0: 100, x1: 1000, y1: 1000 });
  assert.equal(s0.visible, true);
  assert.equal(s2.visible, false);

  // Move viewport to chunk 2_0 -> visibility must flip
  mgr.updateViewportCulling({ x0: 10100, y0: 100, x1: 11000, y1: 1000 });
  assert.equal(s0.visible, false);
  assert.equal(s2.visible, true);
});

test("ChunkStreamer skips mounting stale out-of-viewport fetch response while keeping prewarm chunks", async () => {
  installBaseGlobals();
  globalThis.canvas = { tokens: { placeables: [] }, level: { id: "lvl1" }, grid: { size: 100 } };
  const origFetch = globalThis.fetch;
  const resolvers = new Map();
  globalThis.fetch = (url) => new Promise((resolve) => {
    resolvers.set(url, () => resolve({ ok: true, json: async () => ({ sectors: { s1: { w: [1] } }, overlays: {} }) }));
  });
  try {
    const { ChunkStreamer } = await import("../scripts/chunk-streamer.mjs");
    const mounted = [];
    const cs = new ChunkStreamer({ onChunkLoaded(_l, ck) { mounted.push(ck); }, onChunkUnloaded() {} });
    const layer = {
      level: { id: "lvl1" },
      worldPx: 200000,
      spec: { chunks: { baseUrl: "/chunks", chunkWorldPx: 50000, cols: 4, rows: 4, populated: [] }, sectors: {}, overlays: {} }
    };
    cs.mount([layer]);
    const st = cs.states.get("lvl1");

    // Start fetch for 0_0, then shift lastNeeded away before fetch resolves -> must NOT mount
    const pStale = cs._fetchChunk(st, "0_0");
    st.lastNeeded = new Set(["3_3"]);
    resolvers.get("/chunks/0_0.json")();
    await pStale;
    assert.equal(st.loaded.has("0_0"), false, "stale out-of-viewport fetch must not mount");

    // Prewarm chunk 1_0 even though lastNeeded is 3_3 -> MUST mount
    st.prewarmKeys.add("1_0");
    const pWarm = cs._fetchChunk(st, "1_0");
    resolvers.get("/chunks/1_0.json")();
    await pWarm;
    assert.equal(st.loaded.has("1_0"), true, "prewarm chunk must mount even outside current lastNeeded");
    assert.deepEqual(mounted, ["1_0"]);
    cs.unmount();
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("pyramidMethods._mountTileMesh uses OCCLUSION_MODES.NONE on ground tiles without defineSurface regions", async () => {
  installBaseGlobals();
  globalThis.CONST = {
    OCCLUSION_MODES: { NONE: 0, FADE: 1, RADIAL: 2, VISION: 4, SURFACE: 8 }
  };
  class FakePrimarySpriteMesh {
    constructor() {
      this.position = { x: 0, y: 0, set(x, y) { this.x = x; this.y = y; } };
      this.anchor = { set() {} };
      this.scale = { set() {} };
      this.texture = {};
      this.visible = true;
      this.alpha = 1;
      this.occlusionMode = 0;
    }
  }
  globalThis.foundry = {
    utils: { Color: { from: () => ({ valid: false }) } },
    canvas: {
      groups: { PrimaryCanvasGroup: { SORT_LAYERS: { SCENE: 0, TILES: 500 } } },
      primary: { PrimarySpriteMesh: FakePrimarySpriteMesh }
    }
  };
  globalThis.canvas = {
    primary: { addChild(m) { return m; }, sortDirty: false },
    regions: { placeables: [] }
  };

  const { pyramidMethods } = await import("../scripts/boundless-pyramid.mjs");
  const layer = {
    level: { id: "l0", index: 0, isView: true, elevation: { bottom: 0, top: 20 } },
    spec: {},
    isUpper: false,
    tiles: new Map()
  };
  const ctrl = {
    ...pyramidMethods,
    meshPool: [],
    tilesByKey: new Map(),
    visibleLevelLayers: [layer],
    active: true,
    acquireMesh() { return new FakePrimarySpriteMesh(); }
  };
  const tex = { valid: true, baseTexture: { valid: true, destroyed: false }, width: 512, height: 512 };
  const e1 = { key: "l0:bg:1:0:0", z: 1, x0: 0, y0: 0, sizePx: 512, channel: "bg", layer, desired: true, ready: false };

  // 1. No defineSurface regions -> ground tile gets OCCLUSION_MODES.NONE (fast "batch" shader)
  assert.equal(ctrl._mountTileMesh(e1, tex, true), true);
  assert.equal(e1.mesh.occlusionMode, 0);

  // 2. Scene with active defineSurface region -> ground tile gets OCCLUSION_MODES.SURFACE
  globalThis.canvas.regions.placeables = [{ document: { behaviors: new Set([{ disabled: false, type: "defineSurface" }]) } }];
  const e2 = { key: "l0:bg:1:1:0", z: 1, x0: 512, y0: 0, sizePx: 512, channel: "bg", layer, desired: true, ready: false };
  assert.equal(ctrl._mountTileMesh(e2, tex, true), true);
  assert.equal(e2.mesh.occlusionMode, 8);
});

test("refreshTokenBars and clearTokenUiBitmapCaches reset cached bars and redraw cleanly", async () => {
  installBaseGlobals();
  const { refreshTokenBars, clearTokenUiBitmapCaches } = await import("../scripts/perf-gpu.mjs");
  const spr = { visible: true };
  let drawCalls = 0;
  const tok = {
    destroyed: false,
    bars: {
      destroyed: false,
      cacheAsBitmap: true,
      bar1: { cacheAsBitmap: true, _blBarSprites: { all: [spr] } },
      bar2: { cacheAsBitmap: true }
    },
    effects: { cacheAsBitmap: true },
    drawBars() { drawCalls++; }
  };
  globalThis.canvas = { tokens: { placeables: [tok] } };

  clearTokenUiBitmapCaches();
  assert.equal(tok.bars.cacheAsBitmap, false);
  assert.equal(tok.bars.bar1.cacheAsBitmap, false);
  assert.equal(tok.effects.cacheAsBitmap, false);
  assert.equal(spr.visible, false);
  assert.equal(drawCalls, 1);

  refreshTokenBars();
  assert.equal(drawCalls, 2);
});

test("wrapTargetMethod safely binds `this` for async wrappers calling wrapped() after await", async () => {
  const { wrapTargetMethod } = await import("../scripts/perf-patcher.mjs");
  const obj = {
    val: 42,
    async load(mult) {
      await Promise.resolve();
      return this.val * mult;
    }
  };
  wrapTargetMethod(obj, "load", "test.async.load", async function (wrapped, mult) {
    await Promise.resolve();
    return (await wrapped(mult)) + 1;
  });
  const res = await obj.load(2);
  assert.equal(res, 85);
});

test("MegaLightBatch.updateViewport resets hysteresis cull box when viewport shrinks on Zoom-In", async () => {
  installBaseGlobals();
  const { MegaLightBatch } = await import("../scripts/light-batch.mjs");
  const lb = new MegaLightBatch();
  let bufUpdates = 0;
  lb.indexBuffer = { update() { bufUpdates++; } };
  lb.illumMesh = { visible: false, size: 0 };
  lb.colorMesh = { visible: false, size: 0 };
  lb.activeLightsCount = 2;
  lb.allIndices = new Uint32Array([0, 1, 2, 3, 4, 5]);
  lb.visibleIndices = new Uint32Array(6);
  lb.sectorBounds = [
    { minX: 0, minY: 0, maxX: 500, maxY: 500, idxStart: 0, idxCount: 3 },
    { minX: 40000, minY: 40000, maxX: 40500, maxY: 40500, idxStart: 3, idxCount: 3 }
  ];

  // Macro view covers the whole map -> both sectors visible (6 indices)
  lb.updateViewport({ x0: 0, y0: 0, x1: 50000, y1: 50000, scale: 0.05 });
  assert.equal(lb.visibleIndexCount, 6);
  assert.equal(bufUpdates, 1);

  // Zoom-In to room near (0,0): strictly inside previous cull box, but viewport shrank -> MUST re-cull to 3 indices!
  lb.updateViewport({ x0: 0, y0: 0, x1: 1200, y1: 900, scale: 1.0 });
  assert.equal(lb.visibleIndexCount, 3, "Zoom-In must tighten hysteresis cull box and cull distant sectors");
  assert.equal(bufUpdates, 2);
});

test("lightingMethods.onChunkLoaded invalidates _hasVirtualSoundsRef and _roofCheckSpec on chunked layers", async () => {
  installBaseGlobals();
  const { lightingMethods } = await import("../scripts/boundless-lighting.mjs");
  const layer = {
    level: { id: "lvl1" },
    spec: { sectors: {}, overlays: {} },
    _hasVirtualSoundsRef: {},
    _roofCheckSpec: {}
  };
  const ctrl = {
    ...lightingMethods,
    active: true,
    lightBatch: { queueChunkBake() {}, detachChunk() {} },
    audioStreamer: { lastKey: "k" },
    openDoors: new Map(),
    _reconcileChunkDoorStates() {},
    _scheduleChunkBatchRefresh() {}
  };
  ctrl.onChunkLoaded(layer, "0_0", { sectors: { "0_0": {} } });
  assert.equal(layer._hasVirtualSoundsRef, null);
  assert.equal(layer._roofCheckSpec, null);

  layer._hasVirtualSoundsRef = layer.spec.sectors;
  layer._roofCheckSpec = layer.spec;
  ctrl.onChunkUnloaded(layer, "0_0", { deferRefresh: true });
  assert.equal(layer._hasVirtualSoundsRef, null);
  assert.equal(layer._roofCheckSpec, null);
});

test("hasPlayerOwnerLazy avoids touching doc.actor on lazy synthetic ActorDelta", async () => {
  installBaseGlobals();
  const { hasPlayerOwnerLazy } = await import("../scripts/utils.mjs");
  let actorTouched = false;
  globalThis.game = { actors: new Map([["a1", { hasPlayerOwner: true }], ["a2", { hasPlayerOwner: false }]]) };
  const makeLazy = (actorId) => ({
    isLazyDelta: true,
    _source: { actorId },
    get hasPlayerOwner() { actorTouched = true; return true; }
  });
  assert.equal(hasPlayerOwnerLazy(makeLazy("a1")), true);
  assert.equal(hasPlayerOwnerLazy(makeLazy("a2")), false);
  assert.equal(actorTouched, false, "must never read doc.hasPlayerOwner on lazy ActorDelta");
});

test("isWorkerDecodableUrl accepts URLs with query strings and hash fragments", async () => {
  const { isWorkerDecodableUrl } = await import("../scripts/tile-worker-pool.mjs");
  assert.equal(isWorkerDecodableUrl("tiles/0_0.webp"), true);
  assert.equal(isWorkerDecodableUrl("tiles/0_0.webp?v=123"), true);
  assert.equal(isWorkerDecodableUrl("tiles/0_0.png#anchor"), true);
  assert.equal(isWorkerDecodableUrl("icons/sword.svg"), false);
  assert.equal(isWorkerDecodableUrl("data:image/webp;base64,AAA"), false);
});

test("MegaAudioStreamer expands search padding for large-radius virtual sounds (> 80ft)", async () => {
  installBaseGlobals();
  const attached = [];
  class MockSoundSource {
    constructor(opts) { this.sourceId = opts.sourceId; this.attached = false; this.shape = { radius: 3000 }; }
    initialize(cfg) { this.cfg = cfg; }
    add() { this.attached = true; attached.push(this.sourceId); }
    destroy() { this.attached = false; }
  }
  globalThis.foundry = { canvas: { sources: { PointSoundSource: MockSoundSource } } };
  globalThis.canvas = {
    ready: true,
    sounds: { livePreview: false },
    dimensions: { size: 100, distance: 5 },
    environment: { darknessLevel: 0 },
    stage: { scale: { x: 1 } },
    tokens: { placeables: [] },
    level: { id: "l0" },
    perception: { update() {} }
  };

  const { MegaAudioStreamer } = await import("../scripts/audio-streamer.mjs");
  const as = new MegaAudioStreamer();
  // Sound in sector 2_0 (x=4200, y=500) with radius 150ft (3000px), viewport at x=[0..1000] (> 1600px away!)
  const layer = {
    level: { id: "l0", elevation: { bottom: 0, top: 20 } },
    simGrid: 10,
    simSectorPx: 2000,
    spec: { sectors: { "2_0": { s: [[4200, 500, 150, "rain.ogg", 0.5, false, true, 0, 1]] } } }
  };
  as.update([layer], { x0: 0, y0: 0, x1: 1000, y1: 1000, scale: 1 });
  assert.equal(attached.length, 1, "150ft sound at 3200px distance must be discovered via dynamic padPx");
  as.unmount();
});

test("pyramidMethods._hasDefineSurfaceRegions caches lookup and invalidates on _regionsRev change", async () => {
  installBaseGlobals();
  const { pyramidMethods } = await import("../scripts/boundless-pyramid.mjs");
  let behaviorReads = 0;
  const region = {
    document: {
      get behaviors() {
        behaviorReads++;
        return new Set([{ disabled: false, type: "defineSurface" }]);
      }
    }
  };
  globalThis.canvas = { regions: { placeables: [region] } };
  const ctrl = { ...pyramidMethods, _regionsRev: 0 };

  assert.equal(ctrl._hasDefineSurfaceRegions(), true);
  assert.equal(ctrl._hasDefineSurfaceRegions(), true);
  assert.equal(behaviorReads, 1, "repeated calls with unchanged _regionsRev must hit cache");

  ctrl._regionsRev++;
  assert.equal(ctrl._hasDefineSurfaceRegions(), true);
  assert.equal(behaviorReads, 2, "incrementing _regionsRev must invalidate cache");
});

test("applyLightingRenderScale binds childAdded/childRemoved on CanvasDarknessEffects so external meshes unhide it", async () => {
  installBaseGlobals();
  const { applyLightingRenderScale } = await import("../scripts/perf-gpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const listeners = new Map();
  const darkLayer = {
    destroyed: false,
    visible: true,
    children: [],
    filters: [{}],
    on(ev, fn) { listeners.set(ev, fn); }
  };
  globalThis.canvas = {
    ready: true,
    performance: { mode: 2 },
    effects: { darkness: darkLayer }
  };
  const prevEn = PERF_CONFIG.perfEnabled;
  PERF_CONFIG.perfEnabled = true;
  try {
    applyLightingRenderScale();
    assert.equal(darkLayer.visible, false, "empty darkness layer should hide");
    darkLayer.children.push({ id: "extMesh" });
    listeners.get("childAdded")?.();
    assert.equal(darkLayer.visible, true, "adding external child must immediately reveal darkness layer");
    darkLayer.children.length = 0;
    listeners.get("childRemoved")?.();
    assert.equal(darkLayer.visible, false, "removing last child must re-hide darkness layer");
  } finally {
    PERF_CONFIG.perfEnabled = prevEn;
  }
});

test("resolveVirtualLight inline fast-path matches extractLightStyle defaults when extra is null", async () => {
  installBaseGlobals();
  const { editsMethods } = await import("../scripts/boundless-edits.mjs");
  const { extractLightStyle } = await import("../scripts/light-batch.mjs");
  const ctrl = { ...editsMethods, lightEdits: new Map() };
  const lvl = { id: "l0", elevation: { bottom: 10, top: 30 } };
  const res = ctrl.resolveVirtualLight("l0", "0_0", 0, [100, 200, 40, 20, "#ffaa00", 0.5, "torch", null, null], lvl);
  const def = extractLightStyle(null);
  assert.equal(res.attenuation, def.attenuation);
  assert.equal(res.luminosity, def.luminosity);
  assert.equal(res.speed, def.speed);
  assert.equal(res.intensity, def.intensity);
  assert.equal(res.coloration, def.coloration);
  assert.equal(res.elevation, 16);
});

test("wrapTargetMethod chains distinct labels on same method without colliding", async () => {
  const { wrapTargetMethod } = await import("../scripts/perf-patcher.mjs");
  const order = [];
  const obj = { run(x) { order.push("orig"); return x + 1; } };
  wrapTargetMethod(obj, "run", "TestObj.run.first", function (wrapped, x) { order.push("first"); return wrapped(x); });
  wrapTargetMethod(obj, "run", "TestObj.run.second", function (wrapped, x) { order.push("second"); return wrapped(x); });
  wrapTargetMethod(obj, "run", "TestObj.run.second", function (wrapped, x) { order.push("dup"); return wrapped(x); });
  assert.equal(obj.run(5), 6);
  assert.deepEqual(order, ["second", "first", "orig"]);
});

test("isWorkerDecodableUrl rejects svg with raster query/hash and hasPlayerOwnerLazy honors delta.ownership", async () => {
  installBaseGlobals();
  const { isWorkerDecodableUrl } = await import("../scripts/tile-worker-pool.mjs");
  const { hasPlayerOwnerLazy } = await import("../scripts/utils.mjs");
  assert.equal(isWorkerDecodableUrl("tiles/floor.webp?v=2"), true);
  assert.equal(isWorkerDecodableUrl("icons/sword.svg?fallback=a.png"), false);
  assert.equal(isWorkerDecodableUrl("icons/sword.svg#v.webp"), false);

  const player = { id: "p1", isGM: false };
  globalThis.game = {
    users: [player],
    actors: new Map([["a1", { hasPlayerOwner: true, ownership: { p1: 3, default: 0 } }]])
  };
  const revokedDoc = { isLazyDelta: true, _source: { actorId: "a1", delta: { ownership: { p1: 0 } } }, baseActor: globalThis.game.actors.get("a1") };
  assert.equal(hasPlayerOwnerLazy(revokedDoc), false, "explicit delta NONE must revoke baseActor player ownership");
});

test("mergeEditsIntoLevelSpec preserves multi-level gid on lights/tiles and subdivides long edited walls", async () => {
  installBaseGlobals();
  const { mergeEditsIntoLevelSpec } = await import("../scripts/scene-baker.mjs");
  const spec = {
    worldPx: 4000,
    simGrid: 4,
    simSectorPx: 1000,
    tiles: [{ src: "floor.webp", x: 0, y: 0, w: 100, h: 100, elevation: 0, gid: "tileShared1" }],
    sectors: {
      "0_0": {
        w: [[0, 0, 500, 0, 20, 20, 20, 20, 0]],
        d: [],
        l: [[100, 100, 40, 20, "#ffaa00", 0.5, "torch", 6, { gid: "lightShared1" }]],
        t: [0],
        o: [],
        s: []
      }
    }
  };
  const out = mergeEditsIntoLevelSpec(spec, {
    levelId: "lvl1",
    wallEdits: { "0_0:w:0": { c: [0, 0, 2500, 0], move: 20, sight: 20, light: 20, sound: 20, dir: 0, door: 0, ds: 0 } },
    lightEdits: { "0_0:l:0": { x: 150, y: 150, dim: 60, bright: 30, color: "#ffffff", alpha: 0.5 } },
    tileEdits: { "t:0": { src: "floor.webp", x: 10, y: 10, w: 100, h: 100, elevation: 0 } }
  });
  assert.equal(out.spec.tiles[0].gid, "tileShared1", "tile gid must survive tileEdits merge");
  const allLights = Object.values(out.spec.sectors).flatMap(s => s.l || []);
  assert.equal(allLights[0]?.[8]?.gid, "lightShared1", "light gid must survive lightEdits merge");
  const allWalls = Object.values(out.spec.sectors).flatMap(s => s.w || []);
  assert.equal(allWalls.length, 3, "2500px wall in 1000px sectors must subdivide into 3 segments");
});

test("ChunkStreamer reserves viewport slots even when dispersed tokens exceed MAX_LOADED_CHUNKS", async () => {
  installBaseGlobals();
  const { ChunkStreamer } = await import("../scripts/chunk-streamer.mjs");
  const streamer = new ChunkStreamer(null);
  const layer = {
    level: { id: "lvl1" },
    worldPx: 200000,
    spec: { chunks: { baseUrl: "chunks", chunkWorldPx: 10000, cols: 20, rows: 20, populated: [] }, sectors: {}, overlays: {} }
  };
  streamer.mount([layer]);
  // 12 dispersed tokens in chunks 0_0 .. 11_0, while camera is at chunk 15_15
  globalThis.canvas = {
    level: { id: "lvl1" },
    tokens: {
      placeables: Array.from({ length: 12 }, (_, i) => ({
        destroyed: false,
        isPreview: false,
        document: { level: "lvl1" },
        center: { x: i * 10000 + 5000, y: 5000 }
      }))
    }
  };
  const st = streamer.states.get("lvl1");
  const needed = streamer._collectNeededChunks(st, { x0: 151000, y0: 151000, x1: 158000, y1: 158000, scale: 0.5 });
  assert.equal(needed.has("15_15"), true, "camera chunk must not be starved by dispersed tokens");
});

test("requestDoorState serializes rapid double-clicks and blocks non-GM users lacking WALL_DOORS or while paused", async () => {
  installBaseGlobals();
  const { lightingMethods } = await import("../scripts/boundless-lighting.mjs");

  const updates = [];
  let releaseFirst;
  const firstPending = new Promise(r => { releaseFirst = r; });

  const makeCtrl = () => {
    const state = { curDs: 0 };
    const ctrl = Object.assign(Object.create(lightingMethods), {
      active: true,
      doorStates: new Map(),
      openDoors: new Map(),
      closingDoorTimers: new Map(),
      _resolveDoorByKey(dKey) {
        return dKey === "lvl1::0_0_0"
          ? { dKey, levelId: "lvl1", sx: 0, sy: 0, idx: 0, doorType: 1, defaultDs: 0 }
          : null;
      },
      getCurrentDoorState() { return state.curDs; },
      _applyDoorStateLocal(_info, ds) { state.curDs = ds; }
    });
    return { ctrl, state };
  };

  // 1. GM rapid open -> close must serialize in _doorCommitQueue and finish closed (ds=0)
  {
    const { ctrl } = makeCtrl();
    let callIdx = 0;
    globalThis.game.user = { id: "gm1", isGM: true, can: () => true };
    globalThis.canvas = {
      scene: {
        id: "sc1",
        async update(data) {
          const n = ++callIdx;
          if (n === 1) await firstPending;
          updates.push(data["flags.boundless.doorStates.lvl1::0_0_0"]);
        }
      }
    };
    ctrl.requestDoorState("lvl1::0_0_0", 1, { playSound: false });
    ctrl.requestDoorState("lvl1::0_0_0", 0, { playSound: false });
    releaseFirst();
    for (let i = 0; i < 20 && ctrl._doorCommitQueue.has("lvl1::0_0_0"); i++) {
      await Promise.resolve();
    }
    assert.deepEqual(updates, [1, 0], "serialized door commits must preserve rapid open->close order");
  }

  // 2. Player without WALL_DOORS or while paused must be rejected locally and remotely
  {
    const { ctrl } = makeCtrl();
    let emitted = 0;
    globalThis.game.socket = { emit() { emitted++; } };
    globalThis.game.paused = false;
    const noDoorPlayer = { id: "p1", isGM: false, active: true, can: (p) => p !== "WALL_DOORS" };
    const okPlayer = { id: "p2", isGM: false, active: true, can: () => true };
    globalThis.game.users = new Map([["p1", noDoorPlayer], ["p2", okPlayer]]);
    globalThis.game.users.activeGM = { id: "gm1" };
    globalThis.game.user = noDoorPlayer;
    const targetScene = { id: "sc1", active: true };

    ctrl.requestDoorState("lvl1::0_0_0", 1);
    assert.equal(emitted, 0, "player without WALL_DOORS must not emit doorRequest");
    assert.equal(ctrl._isAuthorizedDoorRequester({ senderId: "p1" }, targetScene), false, "GM must reject remote doorRequest without WALL_DOORS");
    assert.equal(ctrl._isAuthorizedDoorRequester({ senderId: "p2" }, targetScene), true, "GM must allow remote doorRequest with WALL_DOORS");

    globalThis.game.user = okPlayer;
    globalThis.game.paused = true;
    ctrl.requestDoorState("lvl1::0_0_0", 1);
    assert.equal(emitted, 0, "player must not emit doorRequest while game is paused");
  }
});

test("MegaLightBatch resolves multi-level sharedLightAlias and suppresses other-level indoor lights under bakedRoofMask", async () => {
  installBaseGlobals();
  const { MegaLightBatch } = await import("../scripts/light-batch.mjs");
  const lb = new MegaLightBatch();

  lb.sharedLightAlias.set("lvl2::0_0_0", "lvl1::0_0_0");
  assert.equal(lb.resolveLightId("lvl2::0_0_0"), "lvl1::0_0_0");
  assert.equal(lb.resolveLightId("lvl1::0_0_0"), "lvl1::0_0_0");

  lb.bakedRoofMask = { destroyed: false, valid: true, baseTexture: { destroyed: false, valid: true } };
  lb.useBakedRoofMask = true;
  lb.bakedRoofLevelId = "lvl1";
  lb._currentDarkness = 0.5;

  const sameLvlIndoor = { levelId: "lvl1", isIndoor: true, darkMin: 0, darkMax: 1, baseWeight: 1 };
  const otherLvlIndoor = { levelId: "lvl2", isIndoor: true, darkMin: 0, darkMax: 1, baseWeight: 1 };
  const otherLvlOutdoor = { levelId: "lvl2", isIndoor: false, darkMin: 0, darkMax: 1, baseWeight: 1 };
  assert.equal(lb._computeEffectiveWeight(sameLvlIndoor), 1, "same-level indoor light uses shader bakedRoofMask");
  assert.equal(lb._computeEffectiveWeight(otherLvlIndoor), 0, "other-level indoor light must be suppressed when bakedRoofMask belongs to lvl1");
  assert.equal(lb._computeEffectiveWeight(otherLvlOutdoor), 1, "other-level outdoor light remains visible");
});

test("getUnbakedSceneLevels detects partially baked multi-level scenes and extractNativeDocsFromLevelSpec exposes gids", async () => {
  installBaseGlobals();
  const { getUnbakedSceneLevels, extractNativeDocsFromLevelSpec } = await import("../scripts/scene-baker.mjs");

  const scene = {
    width: 8000,
    height: 8000,
    flags: { boundless: { enabled: true } },
    levels: [
      { id: "l1", flags: { boundless: { enabled: true } } },
      { id: "l2", flags: { boundless: { enabled: false } } }
    ]
  };
  const unbaked = getUnbakedSceneLevels(scene);
  assert.deepEqual(unbaked.map(l => l.id), ["l2"]);

  const allBaked = {
    ...scene,
    levels: [{ id: "l1", flags: { boundless: { enabled: true } } }]
  };
  assert.deepEqual(getUnbakedSceneLevels(allBaked), []);

  const extracted = extractNativeDocsFromLevelSpec({
    tiles: [{ src: "roof.webp", x: 100, y: 200, w: 300, h: 300, elevation: 10, gid: "tg_1" }],
    sectors: {
      "0_0": {
        l: [[50, 60, 40, 20, "#ffaa00", 0.5, "torch", 6, { gid: "lg_1" }]]
      }
    }
  }, { levelId: "l1", baseElevation: 0 });
  assert.deepEqual(extracted.tileGids, ["tg_1"]);
  assert.deepEqual(extracted.lightGids, ["lg_1"]);
});

test("LRUTextureManager._loadFallback uses transient backoff instead of permanent missingSrcs on load failures", async () => {
  installBaseGlobals();
  let calls = 0;
  globalThis.foundry = {
    canvas: {
      loadTexture: async () => {
        calls++;
        if (calls <= 2) throw new Error("network_blip");
        return { destroyed: false, valid: true, baseTexture: { destroyed: false, valid: true, realWidth: 64, realHeight: 64, update() {} } };
      }
    }
  };
  const { LRUTextureManager } = await import("../scripts/texture-manager.mjs");
  const tm = new LRUTextureManager({ profile: "low" });
  const r1 = await tm.load("flaky.svg");
  const r2 = await tm.load("flaky.svg");
  assert.equal(r1, null);
  assert.equal(r2, null);
  assert.equal(tm.missingSrcs.has("flaky.svg"), false, "transient fallback failures must not permanently blacklist src");
  assert.ok(tm._fallbackRetryAfter.get("flaky.svg") > performance.now(), "backoff timestamp must be recorded");
  // Simulate backoff expiry -> 3rd attempt succeeds
  tm._fallbackRetryAfter.set("flaky.svg", performance.now() - 1);
  const r3 = await tm.load("flaky.svg");
  assert.ok(r3, "load must succeed after transient backoff expires");
});

test("TokenImpostorLayer._requestAtlasSlot retries failed slot via _pumpAtlasDecodes without throwing", async () => {
  installBaseGlobals();
  const { TokenImpostorLayer } = await import("../scripts/token-impostors.mjs");
  const imp = new TokenImpostorLayer({}, {});
  let pumpCalls = 0;
  imp._pumpAtlasDecodes = () => { pumpCalls++; };
  imp.slotsByKey.set("k1", {
    col: 0, row: 0, ready: false, decoding: false, failed: true, retryAfterMs: 0, lastUsedMs: 0
  });
  const slot = imp._requestAtlasSlot({ slotKey: "k1", artSrc: "portrait.webp" });
  assert.ok(slot);
  assert.equal(slot.failed, false);
  assert.equal(pumpCalls, 1, "retry must call _pumpAtlasDecodes");
});

test("MegaLightBatch.setLightWeight resolves sharedLightAlias and setBakedRoofMask(null) restores other-level indoor weights", async () => {
  installBaseGlobals();
  const { MegaLightBatch } = await import("../scripts/light-batch.mjs");
  const lb = new MegaLightBatch();
  lb.weightArray = new Float32Array(8);
  lb.weightBuffer = { update() {} };
  lb._currentDarkness = 0.5;
  const canon = { id: "lvl1::0_0_0", levelId: "lvl1", vStart: 0, vCount: 4, baseWeight: 1, weight: 1, isIndoor: false, darkMin: 0, darkMax: 1, batch: null };
  const otherIndoor = { id: "lvl2::0_0_1", levelId: "lvl2", vStart: 4, vCount: 4, baseWeight: 1, weight: 0, isIndoor: true, darkMin: 0, darkMax: 1, batch: null };
  lb.lightMetaById.set(canon.id, canon);
  lb.lightMetaById.set(otherIndoor.id, otherIndoor);
  lb.sharedLightAlias.set("lvl2::0_0_0", canon.id);

  lb.setLightWeight("lvl2::0_0_0", 0.25);
  assert.equal(canon.baseWeight, 0.25, "setLightWeight via alias must update canonical light meta");

  lb.bakedRoofMask = { destroyed: false, valid: true, baseTexture: { destroyed: false, valid: true }, destroy() {} };
  lb.useBakedRoofMask = true;
  lb.bakedRoofLevelId = "lvl1";
  lb.setBakedRoofMask(null, {});
  assert.equal(lb.useBakedRoofMask, false, "setBakedRoofMask(null) must disable useBakedRoofMask");
  assert.equal(otherIndoor.weight, 1, "other-level indoor light must restore to weight 1 after clearing roof mask");
});

test("requestDoorState does not write queued commit to a newly switched Scene B", async () => {
  installBaseGlobals();
  const { lightingMethods } = await import("../scripts/boundless-lighting.mjs");
  let releaseSceneA;
  const sceneAPending = new Promise(r => { releaseSceneA = r; });
  const sceneAUpdates = [];
  const sceneBUpdates = [];
  const sceneA = { id: "scA", async update(d) { await sceneAPending; sceneAUpdates.push(d); } };
  const sceneB = { id: "scB", async update(d) { sceneBUpdates.push(d); } };

  let curDs = 0;
  const ctrl = Object.assign(Object.create(lightingMethods), {
    active: true,
    _mountGen: 1,
    doorStates: new Map(),
    openDoors: new Map(),
    closingDoorTimers: new Map(),
    _resolveDoorByKey(dKey) { return { dKey, levelId: "lvl1", sx: 0, sy: 0, idx: 0, doorType: 1, defaultDs: 0 }; },
    getCurrentDoorState() { return curDs; },
    _applyDoorStateLocal(_info, ds) { curDs = ds; }
  });
  globalThis.game.user = { id: "gm1", isGM: true, can: () => true };
  globalThis.canvas = { scene: sceneA };

  ctrl.requestDoorState("lvl1::0_0_0", 1, { playSound: false });
  ctrl.requestDoorState("lvl1::0_0_0", 0, { playSound: false });

  // Simulate scene switch to Scene B while Scene A update is still in flight
  ctrl._mountGen = 2;
  ctrl._doorCommitQueue.clear();
  globalThis.canvas.scene = sceneB;
  releaseSceneA();
  for (let i = 0; i < 10; i++) await Promise.resolve();

  assert.equal(sceneAUpdates.length, 1);
  assert.equal(sceneBUpdates.length, 0, "queued door commit from Scene A must NEVER write to Scene B");
});

test("restoreAllStandardCulling preserves third-party renderable=false objects via _blStdCulled", async () => {
  installBaseGlobals();
  const { updateStandardSceneCulling, restoreAllStandardCulling } = await import("../scripts/perf-auto.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const prevE = PERF_CONFIG.perfEnabled;
  const prevC = PERF_CONFIG.perfAutoCulling;
  PERF_CONFIG.perfEnabled = true;
  PERF_CONFIG.perfAutoCulling = true;
  try {
    const thirdPartyHiddenDoor = { x: 50000, y: 50000, renderable: false, destroyed: false };
    const visibleOffscreenDoor = { x: 50000, y: 50000, renderable: true, destroyed: false };
    const extraDoors = Array.from({ length: 12 }, (_, i) => ({ x: i * 10, y: 0, renderable: true, destroyed: false }));
    globalThis.canvas = {
      ready: true,
      scene: { flags: {} },
      level: { flags: {} },
      stage: { scale: { x: 1, y: 1 }, pivot: { x: 500, y: 500 }, worldTransform: { a: 1, d: 1, tx: 0, ty: 0 } },
      app: { renderer: { screen: { width: 1000, height: 1000 } } },
      controls: { doors: { children: [thirdPartyHiddenDoor, visibleOffscreenDoor, ...extraDoors] } }
    };
    updateStandardSceneCulling();
    assert.equal(visibleOffscreenDoor.renderable, false);
    assert.equal(visibleOffscreenDoor._blStdCulled, true);
    assert.equal(thirdPartyHiddenDoor._blStdCulled, undefined, "already-hidden door must not be marked _blStdCulled");

    restoreAllStandardCulling();
    assert.equal(visibleOffscreenDoor.renderable, true, "Boundless-culled door must restore to renderable=true");
    assert.equal(thirdPartyHiddenDoor.renderable, false, "third-party hidden door must stay renderable=false");
  } finally {
    PERF_CONFIG.perfEnabled = prevE;
    PERF_CONFIG.perfAutoCulling = prevC;
  }
});

test("onSceneUpdate handles Foundry v14 ForcedDeletion for flags, doorStates, sharedFog and manifestRev cache invalidation", async () => {
  installBaseGlobals();
  class FakeForcedDeletion {}
  globalThis.foundry = { data: { operators: { ForcedDeletion: FakeForcedDeletion } } };
  const { editsMethods } = await import("../scripts/boundless-edits.mjs");

  let mountCount = 0;
  let polyCleared = 0;
  let fogChanged = null;
  let simUpdated = 0;
  const scene = {
    id: "scFD",
    flags: { boundless: { enabled: true, manifestUrl: "worlds/w/m.json" } },
    levels: [{ id: "lvl1", flags: { boundless: { manifestUrl: "worlds/w/lvl1.json" } } }]
  };
  globalThis.canvas = { ready: true, scene, perception: { update() {} } };

  const makeCtrl = () => ({
    ...editsMethods,
    active: true,
    _mounting: false,
    manifestCache: new Map([["worlds/w/m.json", {}], ["worlds/w/lvl1.json", {}]]),
    doorStates: new Map([["lvl1::0_0_0", 1], ["lvl1::0_0_1", 1]]),
    openDoors: new Map([["lvl1::0_0_0", {}], ["lvl1::0_0_1", {}]]),
    lightBatch: { clearPolyCacheDB: async () => { polyCleared++; } },
    fogManager: { onSceneFogFlagsChanged(_sc, val) { fogChanged = val; } },
    _pendingDoorCommits: new Set(),
    _clearClosingDoorTimer() {},
    _restoreDoorStates() {},
    _resolveDoorByKey: (dKey) => ({ dKey, defaultDs: 0 }),
    _applyDoorStateLocal() { return true; },
    _normalizeDoorState: (v) => Number(v) || 0,
    updateSimAndLightBubbles() { simUpdated++; },
    mount() { mountCount++; }
  });

  // 1. ForcedDeletion on flags.boundless triggers remount/unmount
  const c1 = makeCtrl();
  c1.onSceneUpdate(scene, { flags: { boundless: new FakeForcedDeletion() } });
  assert.equal(mountCount, 1, "ForcedDeletion on flags.boundless must trigger mount()");

  // 2. manifestRev invalidates scene + level manifestCache, clears poly cache, and remounts
  const c2 = makeCtrl();
  c2.onSceneUpdate(scene, { flags: { boundless: { manifestRev: 123456 } } });
  assert.equal(c2.manifestCache.size, 0, "manifestRev must evict scene and per-level cached manifests");
  assert.equal(polyCleared, 1, "manifestRev must clear IndexedDB light poly cache");
  assert.equal(mountCount, 2, "manifestRev must trigger mount() for multiplayer sync");

  // 3. ForcedDeletion on single doorStates key deletes entry without writing 0; ForcedDeletion on sharedFog passes null
  const c3 = makeCtrl();
  c3.onSceneUpdate(scene, { flags: { boundless: { doorStates: { "lvl1::0_0_0": new FakeForcedDeletion() }, sharedFog: new FakeForcedDeletion() } } });
  assert.equal(c3.doorStates.has("lvl1::0_0_0"), false, "ForcedDeletion on a door key must delete it from doorStates");
  assert.equal(c3.doorStates.has("lvl1::0_0_1"), true, "sibling doorStates entry must remain intact");
  assert.equal(fogChanged, null, "ForcedDeletion on sharedFog must pass null to onSceneFogFlagsChanged");

  // 4. ForcedDeletion on whole doorStates object clears all entries
  c3.onSceneUpdate(scene, { flags: { boundless: { doorStates: new FakeForcedDeletion() } } });
  assert.equal(c3.doorStates.size, 0, "ForcedDeletion on entire doorStates must clear map");
  assert.ok(simUpdated >= 1);
});

test("perf-gpu isMainScreenRender detects VoidFilter main pass vs offscreen RenderTexture", async () => {
  const { isMainScreenRender } = await import("../scripts/perf-gpu.mjs");

  // Standard Foundry v14 canvas.interface pass: VoidFilter active -> renderTexture.current is filter RT, but defaultFilterStack[0].renderTexture is null
  const mainWithVoidFilter = {
    projection: { transform: null },
    renderTexture: { current: { uid: 42 } },
    filter: { defaultFilterStack: [{ renderTexture: null }, { renderTexture: { uid: 42 } }] }
  };
  assert.equal(isMainScreenRender(mainWithVoidFilter), true, "VoidFilter / SMAAFilter on main screen must still be recognized as main screen render");

  // Offscreen render (CanvasTransition / thumbnail) with filter active -> root stack frame points to offscreen RT
  const offscreenWithFilter = {
    projection: { transform: null },
    renderTexture: { current: { uid: 42 } },
    filter: { defaultFilterStack: [{ renderTexture: { uid: 7 } }, { renderTexture: { uid: 42 } }] }
  };
  assert.equal(isMainScreenRender(offscreenWithFilter), false, "offscreen RenderTexture at filter stack base must disable screen-frustum culling");

  // Custom projection transform (offscreen capture) & nested filter-stack transform / renderingToScreen=false
  assert.equal(isMainScreenRender({ projection: { transform: { a: 1 } }, renderTexture: { current: null }, filter: { defaultFilterStack: [] } }), false);
  assert.equal(isMainScreenRender({ renderingToScreen: false, projection: { transform: null }, renderTexture: { current: { uid: 99 } }, filter: { defaultFilterStack: [{ renderTexture: null }, { renderTexture: { uid: 42 } }] } }), false);
  assert.equal(isMainScreenRender({ renderingToScreen: true, projection: { transform: null }, renderTexture: { current: { uid: 42 } }, filter: { defaultFilterStack: [{ renderTexture: null }, { renderTexture: { uid: 42 }, transform: { a: 1 } }] } }), false);
});

test("MegaLightBatch.setLightWeight does not overwrite canonical baseWeight when retiring suppressed duplicate and notifies visibility change", async () => {
  installBaseGlobals();
  const { MegaLightBatch } = await import("../scripts/light-batch.mjs");

  const lb = new MegaLightBatch();
  lb.weightArray = new Float32Array(8);
  lb.weightBuffer = { update() {} };
  lb._currentDarkness = 0.5;
  const canon = { id: "lvl1::0_0_0", levelId: "lvl1", vStart: 0, vCount: 4, baseWeight: 0, weight: 0, isIndoor: false, darkMin: 0, darkMax: 1, batch: null };
  const dup = { id: "lvl2::0_0_0", levelId: "lvl2", vStart: 4, vCount: 4, baseWeight: 0, weight: 0, isIndoor: false, darkMin: 0, darkMax: 1, batch: null };
  lb.lightMetaById.set(canon.id, canon);
  lb.lightMetaById.set(dup.id, dup);
  lb.sharedLightAlias.set(dup.id, canon.id);

  // Retiring suppressed duplicate (which has its own meta slot) must update dup, NOT overwrite canonical active dynamic light
  lb.setLightWeight(dup.id, 1);
  assert.equal(canon.baseWeight, 0, "retiring suppressed duplicate must not reset canonical light baseWeight to 1");
  assert.equal(dup.baseWeight, 1);

  // Viewport culling visibility change must trigger _onBatchChanged
  let changed = 0;
  lb._onBatchChanged = () => { changed++; };
  lb.macroBatch = {
    illumMesh: { visible: true },
    colorMesh: { visible: true },
    lastAlpha: 1,
    weightArray: new Float32Array(4),
    weightBuffer: { update() {} }
  };
  lb.updateViewport({ x0: 0, y0: 0, x1: 1000, y1: 1000, scale: 1 });
  assert.equal(lb.macroBatch.illumMesh.visible, false);
  assert.equal(changed, 1, "updateViewport must notify _onBatchChanged when batch mesh visibility toggles");
});

test("overlayMethods.isTokenUnderBakedRoof preserves negative underground elevation when _ssVisualElevation is null", async () => {
  installBaseGlobals();
  const { overlayMethods } = await import("../scripts/boundless-overlays.mjs");

  let observedElev = null;
  const ctrl = {
    ...overlayMethods,
    active: true,
    isPointUnderBakedRoof(_lid, _x, _y, elev) {
      observedElev = elev;
      return true;
    }
  };
  globalThis.canvas = { level: { id: "lvl1" } };

  const tok = {
    center: { x: 200, y: 200 },
    _ssVisualElevation: null,
    document: { level: "lvl1", elevation: -10 }
  };
  ctrl.isTokenUnderBakedRoof(tok);
  assert.equal(observedElev, -10, "null _ssVisualElevation must fall back to tok.document.elevation (-10), not Number(null) === 0");
});

test("scene-baker getSceneManifestInfo avoids demo URL with per-level manifests, preserves wall/sound gids, and subdivides nativeSpatial long walls", async () => {
  installBaseGlobals();
  const { getSceneManifestInfo, extractNativeDocsFromLevelSpec, mergeEditsIntoLevelSpec } = await import("../scripts/scene-baker.mjs");

  const kartografScene = {
    flags: { boundless: { enabled: true } },
    levels: [{ id: "lvl1", flags: { boundless: { enabled: true, manifestUrl: "worlds/w/lvl1.json" } } }]
  };
  assert.equal(getSceneManifestInfo(kartografScene).sceneManifestUrl, "", "per-level manifest scenes must not fall back to demo pyramid_manifest.json");

  const extracted = extractNativeDocsFromLevelSpec({
    sectors: {
      "0_0": {
        w: [[0, 0, 100, 0, 20, 20, 20, 20, 0, { gid: "wallGid1" }]],
        d: [[100, 0, 200, 0, 1, 0, { gid: "doorGid1" }]],
        s: [[50, 50, 20, "sfx/wind.ogg", 0.5, true, true, 0, 1, 5, { gid: "sndGid1" }]],
        l: []
      }
    },
    tiles: []
  }, { levelId: "lvl1", targetLevelId: "lvl1" });
  assert.deepEqual(extracted.wallGids, ["wallGid1", "doorGid1"]);
  assert.deepEqual(extracted.soundGids, ["sndGid1"]);

  // Long native wall absorbed into smaller simSectorPx must be subdivided
  const merged = mergeEditsIntoLevelSpec({
    worldPx: 4000,
    simGrid: 4,
    simSectorPx: 1000,
    sectors: {},
    tiles: []
  }, {
    levelId: "lvl1",
    nativeSpatial: {
      sectors: {
        "0_0": { w: [[0, 100, 2500, 100, 20, 20, 20, 20, 0, { gid: "longW" }]] }
      },
      tiles: []
    }
  });
  assert.equal(merged.counts.walls, 3, "2500px native wall in 1000px sectors must be subdivided into 3 segments");
});

test("regression fixes: per-scene _suppressAutoMountCounts", async () => {
  installBaseGlobals();
  const { editsMethods } = await import("../scripts/boundless-edits.mjs");

  // _suppressAutoMountCounts suppresses only the target scene, never another active scene
  let mountCalls = 0;
  const scActive = { id: "scA", flags: { boundless: { enabled: true } }, levels: [] };
  globalThis.canvas = { ready: true, scene: scActive };
  const ctrl = {
    ...editsMethods,
    active: true,
    _suppressAutoMountCounts: new Map([["scClone", 1]]),
    mount() { mountCalls++; }
  };
  ctrl.onSceneUpdate(scActive, { flags: { boundless: { enabled: false } } });
  assert.equal(mountCalls, 1, "suppressing clone scene must not drop updates on active scene");
  ctrl._suppressAutoMountCounts.set("scA", 1);
  ctrl.onSceneUpdate(scActive, { flags: { boundless: { enabled: false } } });
  assert.equal(mountCalls, 1, "suppressing active scene itself must skip onSceneUpdate");
});

test("regression fixes: safeValuesEqual distinguishes Color/Date/Set and cloneMeasureResult relinks segments <-> waypoints", async () => {
  const { safeValuesEqual, cloneMeasureResult } = await import("../scripts/perf-cpu.mjs");

  class FakeColor extends Number {}
  assert.equal(safeValuesEqual(new FakeColor(0xff0000), new FakeColor(0x00ff00)), false, "different Color instances must NOT compare equal");
  assert.equal(safeValuesEqual(new FakeColor(0xff0000), new FakeColor(0xff0000)), true, "identical Color values should compare equal");
  assert.equal(safeValuesEqual(new Date(1000), new Date(2000)), false, "different Date instances must not compare equal");
  assert.equal(safeValuesEqual(new Set([1]), new Set([2])), false, "different Set instances must not compare equal");
  assert.equal(safeValuesEqual({ a: 1, b: [2, 3] }, { a: 1, b: [2, 3] }), true);

  const w0 = { x: 0, y: 0, forward: null, backward: null };
  const w1 = { x: 100, y: 0, forward: null, backward: null };
  const seg = { from: w0, to: w1, distance: 5 };
  w0.forward = seg;
  w1.backward = seg;
  const orig = { waypoints: [w0, w1], segments: [seg], distance: 5, spaces: 1 };
  const cloned = cloneMeasureResult(orig);
  assert.notEqual(cloned.segments[0], orig.segments[0], "cached segments must be cloned, not shared");
  assert.equal(cloned.segments[0].from, cloned.waypoints[0], "cloned segment.from must reference cloned waypoint[0]");
  assert.equal(cloned.segments[0].to, cloned.waypoints[1], "cloned segment.to must reference cloned waypoint[1]");
  assert.equal(cloned.waypoints[0].forward, cloned.segments[0], "cloned waypoint[0].forward must reference cloned segment[0]");
  assert.equal(cloned.waypoints[1].backward, cloned.segments[0], "cloned waypoint[1].backward must reference cloned segment[0]");
});

test("regression fixes: ChunkedFogManager.reset pins _fogGen for _savingSharedByLevel and TokenStreamer skips drawing tokens in materializeAndSelect", async () => {
  installBaseGlobals();
  globalThis.game.users = [];
  globalThis.foundry = { utils: { randomID: () => "rid1" } };
  const { ChunkedFogManager } = await import("../scripts/chunked-fog.mjs");
  const { TokenStreamer } = await import("../scripts/token-streamer.mjs");
  const { TokenImpostorLayer } = await import("../scripts/token-impostors.mjs");

  // 1. ChunkedFogManager.reset must decrement the SAME generation key it incremented even if _fogGen advances mid-await
  let releaseUpdate;
  const updateWait = new Promise(r => { releaseUpdate = r; });
  const scene = {
    id: "scFogR",
    levels: [{ id: "lvl1" }],
    flags: { boundless: { sharedFog: { lvl1: {} } } },
    async update() { await updateWait; }
  };
  globalThis.canvas = { ready: true, scene, level: { id: "lvl1" } };
  const fog = new ChunkedFogManager();
  fog.sceneId = "scFogR";
  fog.levelId = "lvl1";
  fog.fogMode = 1;
  fog._fogGen = 5;
  const pReset = fog.reset({ persist: true });
  // Simulate unmount/remount advancing _fogGen and starting a new save on gen 6
  fog._fogGen = 6;
  fog._incSavingShared("lvl1", 6);
  releaseUpdate();
  await pReset;
  assert.equal(fog._savingSharedByLevel.get("lvl1::5"), undefined, "gen 5 reset counter must be cleaned up cleanly");
  assert.equal(fog._savingSharedByLevel.get("lvl1::6"), 1, "gen 6 saveNow counter must NOT be decremented by stale gen 5 reset");

  // 2. TokenStreamer.materializeAndSelect must NOT synchronously control an in-flight drawing token before draw() completes
  let syncControlCalls = 0;
  const layerObjects = { addChild(c) { c.parent = this; } };
  const drawingTok = {
    id: "tokDraw1",
    destroyed: false,
    parent: layerObjects,
    controlled: false,
    mesh: undefined,
    control() { syncControlCalls++; this.controlled = true; return true; }
  };
  const doc = { id: "tokDraw1", viewed: true, _source: { x: 100, y: 100, width: 1, height: 1 }, _object: drawingTok };
  drawingTok.document = doc;
  globalThis.ui = { controls: { rendered: false }, notifications: { info() {}, warn() {} } };
  globalThis.canvas = {
    ready: true,
    grid: { size: 100 },
    stage: { scale: { x: 1 } },
    scene: { id: "sc1", tokens: new Map([["tokDraw1", doc]]) },
    tokens: { active: true, objects: layerObjects, createObject: () => drawingTok }
  };
  const streamer = new TokenStreamer({ active: true });
  streamer.enabled = true;
  streamer.impostors = new TokenImpostorLayer({}, streamer);
  streamer._drawingIds.add("tokDraw1");
  streamer.materializeAndSelect([doc], { releaseOthers: false, maxCount: 1 });
  assert.equal(syncControlCalls, 0, "in-flight drawing token must NOT be controlled synchronously before draw() finishes");
  streamer._selectGen++; // cancel async pump
});

test("pyramidMethods._stepPyramidTileSwaps swaps LOD atomically in 1 frame and reveals z=0 without blank frames", async () => {
  installBaseGlobals();
  const { pyramidMethods } = await import("../scripts/boundless-pyramid.mjs");
  globalThis.canvas = {
    ready: true,
    primary: { sortDirty: false, levelTextures: [] },
    masks: { depth: { _elevationDirty: false, renderDirty: false } }
  };

  const layer = {
    level: { id: "lvl1", index: 0, isView: true, elevation: { bottom: 0, top: 10 } },
    hasPyramid: true,
    hasForegroundPyramid: false,
    isUpper: false,
    zOffset: 0,
    lastTargetZ: 3,
    bounds: { x: 0, y: 0, w: 1000, h: 1000 }
  };

  const makeCtrl = (tiles, targetZ) => {
    layer.lastTargetZ = targetZ;
    const retired = [];
    const ctrl = Object.assign({}, pyramidMethods, {
      active: true,
      visibleLevelLayers: [layer],
      levelLayers: new Map([["lvl1", layer]]),
      tilesByKey: new Map(tiles.map(t => [t.key, t])),
      activeOverlays: new Map(),
      pendingTileMounts: [],
      pendingOverlayMounts: [],
      overlayPending: new Set(),
      _hiddenNativeLevelBg: new Map(),
      _hiddenNativeLevelFg: new Map(),
      texMgr: { needsPrune: () => false },
      getViewportWorldRect: () => ({ x0: 0, y0: 0, x1: 1000, y1: 1000, scale: 1 }),
      retireMesh: (m) => { m.visible = false; retired.push(m); },
      _syncShowstopperMeshDof: () => {},
      _markDepthDirty: () => {},
      _hasPendingVisibleRoofs: () => false
    });
    return { ctrl, retired };
  };

  // 1) Atomic zoom-in swap: old z=2 inserted BEFORE new z=3 (awaitingSwap) must retire in the SAME frame z=3 reveals
  const z0Mesh = { visible: false };
  const oldZ2Mesh = { visible: true, unoccludedAlpha: 1 };
  const newZ3Mesh = { visible: false, unoccludedAlpha: 1 };
  const { ctrl: c1 } = makeCtrl([
    { key: "lvl1::0_0_0", levelId: "lvl1", channel: "bg", layer, z: 0, x0: 0, y0: 0, sizePx: 1000, ready: true, desired: true, awaitingSwap: false, alpha: 1, mesh: z0Mesh },
    { key: "lvl1::2_0_0", levelId: "lvl1", channel: "bg", layer, z: 2, x0: 0, y0: 0, sizePx: 1000, ready: true, desired: false, awaitingSwap: false, alpha: 1, mesh: oldZ2Mesh },
    { key: "lvl1::3_0_0", levelId: "lvl1", channel: "bg", layer, z: 3, x0: 0, y0: 0, sizePx: 1000, ready: true, desired: true, awaitingSwap: true, alpha: 1, mesh: newZ3Mesh }
  ], 3);
  c1._stepPyramidTileSwaps(16.6, false, null);
  assert.equal(newZ3Mesh.visible, true, "new z=3 tile must reveal immediately");
  assert.equal(c1.tilesByKey.has("lvl1::2_0_0"), false, "old z=2 tile must retire in the SAME frame (no 1-frame double-overlap)");
  assert.equal(z0Mesh.visible, false, "z=0 stays hidden when z=3 covers viewport");

  // 2) Zoom-out to targetZ=0: dropping z=2 must reveal z=0 in the SAME frame (no blank flash!)
  const z0Mesh2 = { visible: false };
  const oldZ2Mesh2 = { visible: true, unoccludedAlpha: 1 };
  const { ctrl: c2 } = makeCtrl([
    { key: "lvl1::0_0_0", levelId: "lvl1", channel: "bg", layer, z: 0, x0: 0, y0: 0, sizePx: 1000, ready: true, desired: true, awaitingSwap: false, alpha: 1, mesh: z0Mesh2 },
    { key: "lvl1::2_0_0", levelId: "lvl1", channel: "bg", layer, z: 2, x0: 0, y0: 0, sizePx: 1000, ready: true, desired: false, awaitingSwap: false, alpha: 1, mesh: oldZ2Mesh2 }
  ], 0);
  c2._stepPyramidTileSwaps(16.6, false, null);
  assert.equal(c2.tilesByKey.has("lvl1::2_0_0"), false, "old z=2 tile must retire when targetZ=0");
  assert.equal(z0Mesh2.visible, true, "z=0 fallback must reveal in the SAME frame to prevent 1-frame blank flash");

  // 3) Edge coverage check: old tile must NOT be dropped if only its center [100..900] is covered while edge [900..1000] is uncovered
  const oldEdge = { levelId: "lvl1", channel: "bg", layer, z: 2, x0: 0, y0: 0, sizePx: 1000 };
  const partialBucket = [{ x0: 0, y0: 0, sizePx: 850 }];
  assert.equal(c1.isTileFullyReplacedByDesired(oldEdge, { x0: 0, y0: 0, x1: 1000, y1: 1000 }, partialBucket), false, "uncovered right/bottom edge must block premature retirement");
  const fullBucket = [{ x0: 0, y0: 0, sizePx: 1000 }];
  assert.equal(c1.isTileFullyReplacedByDesired(oldEdge, { x0: 0, y0: 0, x1: 1000, y1: 1000 }, fullBucket), true, "fully covered tile may retire");
});

test("Audit #7: isLightIndoor honors Foundry v14 tile anchor, rotation, scale, and hidden flag", async () => {
  installBaseGlobals();
  const { isLightIndoor } = await import("../scripts/light-batch.mjs");

  // Centered v14 roof tile (anchor 0.5, 0.5): occupies x=[300..700], y=[400..600]
  const centeredRoof = {
    x: 500, y: 500, w: 400, h: 200,
    anchorX: 0.5, anchorY: 0.5, rot: 0,
    minZ: 3, restrictsLight: true, elevation: 20, hidden: false
  };
  // Rotated 90deg roof tile centered at (1500, 1500): w=400, h=100 -> occupies x=[1450..1550], y=[1300..1700]
  const rotatedRoof = {
    x: 1500, y: 1500, w: 400, h: 100,
    anchorX: 0.5, anchorY: 0.5, rot: 90,
    minZ: 3, restrictsLight: true, elevation: 20, hidden: false
  };
  // Hidden roof tile centered at (2500, 2500)
  const hiddenRoof = {
    x: 2500, y: 2500, w: 400, h: 400,
    anchorX: 0.5, anchorY: 0.5, rot: 0,
    minZ: 3, restrictsLight: true, elevation: 20, hidden: true
  };
  const tiles = [centeredRoof, rotatedRoof, hiddenRoof];
  const sectors = {
    "0_0": { t: [0] },
    "1_1": { t: [1] },
    "2_2": { t: [2] }
  };

  assert.equal(isLightIndoor(350, 450, 6, 20, null, sectors, null, 1000, 0, 0, tiles), true, "top-left quadrant of centered v14 roof must be indoor");
  assert.equal(isLightIndoor(750, 650, 6, 20, null, sectors, null, 1000, 0, 0, tiles), false, "outside bottom-right of centered v14 roof must NOT be indoor");
  assert.equal(isLightIndoor(1500, 1650, 6, 20, null, sectors, null, 1000, 1, 1, tiles), true, "inside 90deg rotated roof must be indoor");
  assert.equal(isLightIndoor(1650, 1500, 6, 20, null, sectors, null, 1000, 1, 1, tiles), false, "outside 90deg rotated roof must NOT be indoor");
  assert.equal(isLightIndoor(2500, 2500, 6, 20, null, sectors, null, 1000, 2, 2, tiles), false, "hidden minZ roof tile must NOT mark light as indoor");
});

test("Audit #8: moved virtual wallEdits emit a single canonical Edge across overlapping simSectors and refcount cleanup", async () => {
  installBaseGlobals();
  class MockEdge {
    constructor(a, b, opts) { this.a = a; this.b = b; Object.assign(this, opts); }
  }
  globalThis.foundry = { canvas: { geometry: { edges: { Edge: MockEdge } } } };
  globalThis.CONFIG.Canvas.lightSourceClass = class {};

  const { lightingMethods } = await import("../scripts/boundless-lighting.mjs");
  const levelEdges = new Map();
  const level = { id: "lvl1", isView: true, edges: levelEdges };
  const movedSeg = { c: [1200, 500, 2300, 500], move: 20, sight: 10, light: 10, sound: 20, dir: 0, door: 0, ds: 0 };
  const movedDoorSeg = { c: [1400, 600, 1500, 600], move: 20, sight: 10, light: 10, sound: 20, dir: 0, door: 1, ds: 0 };
  const layer = {
    level,
    simGrid: 5,
    simSectorPx: 1000,
    spec: {
      sectors: {
        "0_0": { w: [[100, 100, 200, 100, 20, 10, 10, 20, 0]], d: [[100, 200, 200, 200, 1, 0]] },
        "1_0": { w: [], d: [] },
        "2_0": { w: [], d: [] },
        "4_4": { w: [], d: [] }
      }
    }
  };

  const tok = {
    destroyed: false, isPreview: false, controlled: true,
    center: { x: 1000, y: 500 },
    document: { level: "lvl1", light: { dim: 0, bright: 0 }, hasPlayerOwner: true },
    vision: { active: false }
  };
  globalThis.canvas = {
    ready: true,
    level,
    dimensions: { size: 100, distance: 5 },
    environment: { darknessLevel: 0 },
    stage: { scale: { x: 0.1 } },
    effects: { animateLightSources: false, visionSources: new Set(), darknessSources: new Set(), lightSources: new Set() },
    tokens: { placeables: [tok], controlled: [tok] },
    perception: { update() {}, applyRenderFlags() {} }
  };

  const ctrl = Object.assign(Object.create(lightingMethods), {
    active: true,
    _mounting: false,
    visibleLevelLayers: [layer],
    levelLayers: new Map([["lvl1", layer]]),
    simSectors: new Map(),
    dynamicLights: new Map(),
    _lightFades: new Map(),
    openDoors: new Map(),
    doorStates: new Map(),
    closingDoorTimers: new Map(),
    wallEditsRev: 1,
    wallEdits: new Map([["lvl1", new Map([
      ["0_0:w:0", movedSeg],
      ["0_0:d:0", movedDoorSeg]
    ])]]),
    lightEdits: new Map(),
    lightBatch: {
      lightMetaById: new Map(),
      useBakedRoofMask: false,
      hideIndoorLights: false,
      flushWeights() {},
      attachTo() {}
    },
    wallEditor: { mountedByDoorKey: new Map(), applyDoorStateToMounted: () => false },
    resolveVirtualWall(_lid, kind, sk, idx) {
      if (sk === "0_0" && kind === "w" && idx === 0) return movedSeg;
      if (sk === "0_0" && kind === "d" && idx === 0) return movedDoorSeg;
      return null;
    }
  });

  // Token at x=1000 loads sectors 0_0, 1_0, 2_0 simultaneously -> exactly 1 canonical edge per moved wall/door
  ctrl.updateSimAndLightBubbles(true);
  assert.equal(ctrl.simSectors.has("lvl1::0_0"), true);
  assert.equal(ctrl.simSectors.has("lvl1::1_0"), true);
  assert.equal(ctrl.simSectors.has("lvl1::2_0"), true);
  assert.equal(levelEdges.size, 2, "must have exactly 1 canonical edge for moved wall and 1 for moved door (no mmv duplicates)");
  assert.ok(levelEdges.has("mw_lvl1_0_0_0"));
  assert.ok(levelEdges.has("md_lvl1::0_0_0"));

  // Move token to x=2500 -> 0_0 unloads while 1_0 & 2_0 remain -> shared canonical wall edge must survive
  tok.center = { x: 2500, y: 500 };
  ctrl.updateSimAndLightBubbles(false);
  assert.equal(ctrl.simSectors.has("lvl1::0_0"), false);
  assert.equal(ctrl.simSectors.has("lvl1::1_0"), true);
  assert.equal(ctrl.simSectors.has("lvl1::2_0"), true);
  assert.ok(levelEdges.has("mw_lvl1_0_0_0"), "shared moved wall edge must survive unloading origSk while target sector stays loaded");
  assert.ok(levelEdges.has("md_lvl1::0_0_0"), "shared moved door edge must survive unloading origSk while target sector stays loaded");

  // Toggle moved door open and closed while only target sector 1_0 is loaded
  const doorInfo = ctrl._resolveDoorByKey("lvl1::0_0_0");
  ctrl._applyDoorStateLocal(doorInfo, 1, { playSound: false, deferRefresh: true });
  assert.equal(levelEdges.has("md_lvl1::0_0_0"), false, "opening moved door must remove canonical edge");
  ctrl._applyDoorStateLocal(doorInfo, 0, { playSound: false, deferRefresh: true });
  assert.equal(levelEdges.has("md_lvl1::0_0_0"), true, "closing moved door while target sector is loaded must restore canonical edge");
  assert.equal(levelEdges.size, 2);

  // Move token far away to (4500, 4500) -> all 3 sectors unload -> edges must be cleanly removed
  tok.center = { x: 4500, y: 4500 };
  ctrl.updateSimAndLightBubbles(false);
  assert.equal(levelEdges.has("mw_lvl1_0_0_0"), false, "moved wall edge must be removed once last referencing sector unloads");
  assert.equal(levelEdges.has("md_lvl1::0_0_0"), false, "moved door edge must be removed once last referencing sector unloads");
});

test("Audit #9 & #12: TokenImpostorLayer blocks unmounted multi-level wall leaks and incompatible special detection modes", async () => {
  installBaseGlobals();
  globalThis.game.user = { id: "p1", isGM: false };

  const upperLevel = { id: "upper", elevation: { bottom: 10, top: 20 } };
  const groundLevel = { id: "ground", elevation: { bottom: 0, top: 10 } };
  let groundWallBlocked = true;

  globalThis.CONFIG.specialStatusEffects = { INVISIBLE: "invisible", BURROW: "burrow", BLIND: "blind" };
  globalThis.CONFIG.Canvas.detectionModes = {
    seeInvisibility: { id: "seeInvisibility", walls: true, type: 0, imprecise: false },
    feelTremor: { id: "feelTremor", walls: false, type: 2, imprecise: false }
  };
  globalThis.CONFIG.Canvas.polygonBackends = {
    sight: {
      testCollision(_origin, _dest, cfg) {
        return cfg.level === groundLevel ? groundWallBlocked : false;
      }
    }
  };
  globalThis.foundry = { canvas: { perception: { DetectionMode: { DETECTION_TYPES: { SIGHT: 0, SOUND: 1, MOVE: 2 } } } } };

  const observerDoc = {
    id: "pc1",
    level: "upper",
    detectionModes: {
      basicSight: { enabled: true, range: 60 },
      seeInvisibility: { enabled: true, range: 60 }
    },
    hasStatusEffect: () => false
  };
  const vs = {
    active: true,
    isBlinded: false,
    blinded: { blind: false, burrow: false, darkness: false },
    x: 100, y: 100, elevation: 15,
    origin: { x: 100, y: 100, elevation: 15 },
    level: upperLevel,
    radius: 1200,
    data: { level: "upper", walls: true, radius: 1200, priority: 0 },
    los: { contains: () => true, getBounds: () => ({ x: 0, y: 0, width: 2000, height: 2000 }) },
    object: { document: observerDoc }
  };

  globalThis.canvas = {
    level: upperLevel,
    grid: { size: 100 },
    dimensions: { size: 100, distance: 5 },
    scene: {
      id: "scML",
      tokenVision: true,
      levels: new Map([["upper", upperLevel], ["ground", groundLevel]]),
      testSurfaceCollision: () => false
    },
    visibility: {
      tokenVision: true,
      // Simulates Foundry v14 falling back to canvas.level ("upper") when object is omitted -> returns true
      testVisibility: () => true
    },
    effects: { visionSources: new Set([vs]), lightSources: new Set() },
    tokens: { objects: {} }
  };

  const { TokenImpostorLayer } = await import("../scripts/token-impostors.mjs");
  const imp = new TokenImpostorLayer({}, { _nativeTokensActive: false });
  const visCtx = imp._collectVisionCheckers();

  // #9: Unmounted NPC on lower "ground" level behind a ground-level wall must be hidden
  const lowerNpc = {
    id: "npc_lower", viewed: true, alpha: 1, isLazyDelta: true, _object: null,
    _source: { x: 300, y: 100, width: 1, height: 1, elevation: 0, level: "ground", hidden: false }
  };
  groundWallBlocked = true;
  assert.equal(imp._computeTokenAlpha(lowerNpc, visCtx).alpha, 0, "unmounted lower-level NPC behind ground wall must NOT leak");

  // #9b: Adding a second vision source (Token B) on "ground" behind walls (los.contains -> false) must NOT bypass target-level LOS
  const vsGroundBlocked = {
    active: true,
    isBlinded: false,
    blinded: { blind: false, burrow: false, darkness: false },
    x: 5000, y: 5000, elevation: 0,
    origin: { x: 5000, y: 5000, elevation: 0 },
    level: groundLevel,
    radius: 600,
    data: { level: "ground", walls: true, radius: 600, priority: 0 },
    los: { contains: () => false, getBounds: () => ({ x: 4400, y: 4400, width: 1200, height: 1200 }) },
    object: { document: { id: "pc2", level: "ground", detectionModes: { basicSight: { enabled: true, range: 60 } }, hasStatusEffect: () => false } }
  };
  canvas.effects.visionSources.add(vsGroundBlocked);
  const visCtxTwo = imp._collectVisionCheckers();
  assert.equal(imp._computeTokenAlpha(lowerNpc, visCtxTwo).alpha, 0, "blocked ground-level Token B must NOT bypass target-level LOS for upper Token A");
  canvas.effects.visionSources.delete(vsGroundBlocked);

  groundWallBlocked = false;
  assert.equal(imp._computeTokenAlpha(lowerNpc, visCtx).alpha, 1, "unmounted lower-level NPC in open courtyard must be visible");

  // #12a: Unmounted BURROWED NPC on same level must NOT be revealed by seeInvisibility (walls: true)
  const burrowedNpc = {
    id: "npc_burrow", viewed: true, alpha: 1, isLazyDelta: false, _object: null,
    _source: { x: 200, y: 100, width: 1, height: 1, elevation: 15, level: "upper", hidden: false },
    hasStatusEffect: (st) => st === "burrow"
  };
  assert.equal(imp._computeTokenAlpha(burrowedNpc, visCtx).alpha, 0, "seeInvisibility must NOT reveal unmounted burrowed NPC");

  // Adding feelTremor (walls: false) within range allows detecting burrowed NPC
  observerDoc.detectionModes.feelTremor = { enabled: true, range: 60 };
  assert.equal(imp._computeTokenAlpha(burrowedNpc, visCtx).alpha, 1, "feelTremor within range must allow burrowed NPC");
  delete observerDoc.detectionModes.feelTremor;

  // #12b: Blinded observer with seeInvisibility must NOT reveal unmounted invisible NPC
  const invisNpc = {
    id: "npc_invis", viewed: true, alpha: 1, isLazyDelta: false, _object: null,
    _source: { x: 200, y: 100, width: 1, height: 1, elevation: 15, level: "upper", hidden: false },
    hasStatusEffect: (st) => st === "invisible"
  };
  vs.blinded.blind = true;
  assert.equal(imp._computeTokenAlpha(invisNpc, visCtx).alpha, 0, "blinded observer with seeInvisibility must NOT reveal invisible NPC");
  vs.blinded.blind = false;
  assert.equal(imp._computeTokenAlpha(invisNpc, visCtx).alpha, 1, "sighted observer with seeInvisibility within range must see invisible NPC");
});

test("Audit #22: TokenStreamer.onTokenDrawn preserves active-turn and targeted tokens at macro zoom", async () => {
  installBaseGlobals();
  globalThis.game.combat = { started: true, combatant: { sceneId: "sc1", tokenId: "tok_turn" } };
  const { TokenStreamer } = await import("../scripts/token-streamer.mjs");
  const ts = new TokenStreamer({});
  ts.enabled = true;
  ts.sceneId = "sc1";
  ts._nativeTokensActive = false; // macro/orbital zoom
  ts._lastVp = { x0: 0, y0: 0, x1: 5000, y1: 5000, scale: 0.05 };
  ts._lastLodDetail = false;
  ts.impostors.queueUpsertToken = () => {};
  ts._queueSyncMicrotask = () => {};

  const makeTok = (id, extra = {}) => ({
    destroyed: false, isPreview: false, controlled: false, renderable: true,
    mesh: { destroyed: false, renderable: true },
    targeted: new Set(),
    document: { id, parent: { id: "sc1" } },
    ...extra
  });

  const turnTok = makeTok("tok_turn");
  const targetedTok = makeTok("tok_tgt", { targeted: new Set([{ id: "u1" }]) });
  const plainTok = makeTok("tok_plain");

  ts.onTokenDrawn(turnTok);
  ts.onTokenDrawn(targetedTok);
  ts.onTokenDrawn(plainTok);
  await Promise.resolve();

  assert.equal(turnTok.renderable, true, "active-turn token must remain renderable on macro zoom after draw");
  assert.equal(turnTok.mesh.renderable, true);
  assert.equal(targetedTok.renderable, true, "targeted token must remain renderable on macro zoom after draw");
  assert.equal(targetedTok.mesh.renderable, true);
  assert.equal(plainTok.renderable, false, "plain uncontrolled token must still be hidden on macro zoom after draw");
  assert.equal(plainTok.mesh.renderable, false);
});

test("Round 2 #2 & #4: _passesTargetLevelLOS enforces originLevel surface [0,t] and per-source range/light; senseInvisibility does not leak non-invisible burrowed tokens", async () => {
  installBaseGlobals();
  globalThis.game.user = { id: "p1", isGM: false };

  const upperLevel = { id: "upper", elevation: { bottom: 10, top: 20 } };
  const groundLevel = { id: "ground", elevation: { bottom: 0, top: 10 } };
  let originSurfaceBlocked = false;
  let groundWallBlocked = false;
  let targetInLight = false;

  class MockDetectionModeInvisibility {}
  globalThis.CONFIG.specialStatusEffects = { INVISIBLE: "invisible", BURROW: "burrow", BLIND: "blind" };
  globalThis.CONFIG.Canvas.detectionModes = {
    seeInvisibility: Object.assign(new MockDetectionModeInvisibility(), { id: "seeInvisibility", walls: true, type: 0, imprecise: false }),
    senseInvisibility: Object.assign(new MockDetectionModeInvisibility(), { id: "senseInvisibility", walls: false, type: 3, imprecise: false }),
    feelTremor: { id: "feelTremor", walls: false, type: 2, imprecise: false }
  };
  globalThis.CONFIG.Canvas.polygonBackends = {
    sight: {
      testCollision(_origin, _dest, cfg) {
        return cfg.level === groundLevel ? groundWallBlocked : false;
      }
    }
  };
  globalThis.foundry = {
    canvas: {
      perception: {
        DetectionMode: { DETECTION_TYPES: { SIGHT: 0, SOUND: 1, MOVE: 2, OTHER: 3 } },
        DetectionModeInvisibility: MockDetectionModeInvisibility
      }
    }
  };

  const upperDoc = {
    id: "pc_upper",
    level: "upper",
    detectionModes: {
      basicSight: { enabled: true, range: 60 },
      senseInvisibility: { enabled: true, range: 60 }
    },
    hasStatusEffect: () => false
  };
  const vsUpper = {
    active: true,
    isBlinded: false,
    blinded: { blind: false, burrow: false, darkness: false },
    x: 100, y: 100, elevation: 15,
    origin: { x: 100, y: 100, elevation: 15 },
    level: upperLevel,
    radius: 1200,
    lightRadius: Infinity,
    data: { level: "upper", walls: true, radius: 1200, lightRadius: Infinity, priority: 0 },
    los: { contains: () => true, getBounds: () => ({ x: 0, y: 0, width: 2000, height: 2000 }) },
    object: { document: upperDoc }
  };

  // Second vision source on groundLevel in pitch dark (radius=0) with unobstructed LOS to target
  const vsGroundDark = {
    active: true,
    isBlinded: false,
    blinded: { blind: false, burrow: false, darkness: false },
    x: 350, y: 100, elevation: 0,
    origin: { x: 350, y: 100, elevation: 0 },
    level: groundLevel,
    radius: 0,
    lightRadius: Infinity,
    data: { level: "ground", walls: true, radius: 0, lightRadius: Infinity, priority: 0 },
    los: { contains: () => true, getBounds: () => ({ x: 0, y: 0, width: 2000, height: 2000 }) },
    shape: { contains: () => false },
    object: { document: { id: "pc_ground", level: "ground", detectionModes: { lightPerception: { enabled: true, range: null } }, hasStatusEffect: () => false } }
  };

  globalThis.canvas = {
    level: upperLevel,
    grid: { size: 100 },
    dimensions: { size: 100, distance: 5 },
    scene: {
      id: "scML2",
      tokenVision: true,
      levels: new Map([["upper", upperLevel], ["ground", groundLevel]]),
      testSurfaceCollision(_o, _d, cfg) {
        if (cfg.level === upperLevel && cfg.tMin === 0 && cfg.tMax < 1) return originSurfaceBlocked;
        return false;
      }
    },
    visibility: {
      tokenVision: true,
      testVisibility: () => true
    },
    effects: {
      visionSources: new Set([vsUpper]),
      lightSources: new Set(),
      testInsideLight: () => targetInLight
    },
    tokens: { objects: {} }
  };

  const { TokenImpostorLayer } = await import("../scripts/token-impostors.mjs");
  const imp = new TokenImpostorLayer({}, { _nativeTokensActive: false });

  const lowerNpc = {
    id: "npc_lower2", viewed: true, alpha: 1, isLazyDelta: true, _object: null,
    _source: { x: 300, y: 100, width: 1, height: 1, elevation: 0, level: "ground", hidden: false }
  };

  // #2a: originLevel opaque surface slab on [0, t] (0 < t < 1) must block upper observer seeing lowerNpc
  originSurfaceBlocked = true;
  groundWallBlocked = false;
  assert.equal(imp._computeTokenAlpha(lowerNpc, imp._collectVisionCheckers()).alpha, 0, "originLevel surface slab on [0, t] must block multi-level impostor");
  originSurfaceBlocked = false;
  assert.equal(imp._computeTokenAlpha(lowerNpc, imp._collectVisionCheckers()).alpha, 1, "removing originLevel surface slab reveals lowerNpc");

  // #2b: upper observer blocked by ground wall + ground observer has radius=0 in dark room (unbounded vs.los=true) -> must stay hidden
  groundWallBlocked = true;
  targetInLight = false;
  canvas.effects.visionSources.add(vsGroundDark);
  assert.equal(imp._computeTokenAlpha(lowerNpc, imp._collectVisionCheckers()).alpha, 0, "dark ground observer with radius=0 must NOT leak via unbounded vs.los");

  // If ground observer is out of darkvision range in a dark room -> must stay hidden
  vsGroundDark.radius = 40;
  vsGroundDark.data.radius = 40;
  assert.equal(imp._computeTokenAlpha(lowerNpc, imp._collectVisionCheckers()).alpha, 0, "ground observer whose radius does not reach target in darkness must NOT leak");

  // Once a light illuminates target, ground observer's lightPerception sees it through unobstructed ground LOS
  targetInLight = true;
  assert.equal(imp._computeTokenAlpha(lowerNpc, imp._collectVisionCheckers()).alpha, 1, "lit target within ground observer lightPerception + LOS must be visible");
  canvas.effects.visionSources.delete(vsGroundDark);

  // #4: senseInvisibility (walls: false) must NOT reveal a non-invisible burrowed token
  const burrowedOnlyNpc = {
    id: "npc_burrow_only", viewed: true, alpha: 1, isLazyDelta: false, _object: null,
    _source: { x: 200, y: 100, width: 1, height: 1, elevation: 15, level: "upper", hidden: false },
    hasStatusEffect: (st) => st === "burrow"
  };
  assert.equal(imp._computeTokenAlpha(burrowedOnlyNpc, imp._collectVisionCheckers()).alpha, 0, "senseInvisibility must NOT reveal non-invisible burrowed token");

  // Whereas a token that is BOTH invisible AND burrowed IS detected by senseInvisibility (walls: false)
  const invisBurrowedNpc = {
    id: "npc_invis_burrow", viewed: true, alpha: 1, isLazyDelta: false, _object: null,
    _source: { x: 200, y: 100, width: 1, height: 1, elevation: 15, level: "upper", hidden: false },
    hasStatusEffect: (st) => st === "burrow" || st === "invisible"
  };
  assert.equal(imp._computeTokenAlpha(invisBurrowedNpc, imp._collectVisionCheckers()).alpha, 1, "senseInvisibility (walls: false) must detect invisible+burrowed token within range");
});

test("Round 2 #5: TokenStreamer._pumpDrawQueue keeps active-turn and targeted tokens visible at macro zoom", async () => {
  installBaseGlobals();
  const combatants = [
    { sceneId: "sc1", tokenId: "tok_turn" },
    { sceneId: "sc1", tokenId: "tok_tgt" },
    { sceneId: "sc1", tokenId: "tok_plain" }
  ];
  globalThis.game.combat = { started: true, combatant: combatants[0], combatants };
  globalThis.game.combats = { contents: [globalThis.game.combat] };
  const { TokenStreamer } = await import("../scripts/token-streamer.mjs");

  const makeStreamedDoc = (id, { targeted = false, controlled = false } = {}) => {
    const obj = {
      destroyed: false,
      isPreview: false,
      controlled,
      visible: true,
      renderable: true,
      drawn: false,
      mesh: { destroyed: false, renderable: true, visible: true },
      targeted: targeted ? new Set([{ id: "u1" }]) : new Set(),
      x: 500, y: 500,
      document: null,
      async draw() { this.drawn = true; return this; }
    };
    const doc = {
      id,
      viewed: true,
      x: 500, y: 500, width: 1, height: 1,
      _source: { x: 500, y: 500, width: 1, height: 1 },
      parent: { id: "sc1" },
      _object: null,
      get object() {
        if (!this._object) this._object = obj;
        return this._object;
      }
    };
    obj.document = doc;
    return { doc, obj };
  };

  const turn = makeStreamedDoc("tok_turn");
  const tgt = makeStreamedDoc("tok_tgt", { targeted: true });
  const plain = makeStreamedDoc("tok_plain");

  const objectsContainer = {
    children: [],
    addChild(o) { o.parent = this; this.children.push(o); return o; }
  };
  globalThis.canvas = {
    ready: true,
    grid: { size: 100 },
    scene: {
      id: "sc1",
      tokens: new Map([["tok_turn", turn.doc], ["tok_tgt", tgt.doc], ["tok_plain", plain.doc]])
    },
    tokens: {
      objects: objectsContainer,
      createObject(doc) { doc._object = doc.object; return doc._object; }
    },
    perception: { update() {} }
  };

  const ts = new TokenStreamer({ isTokenUnderBakedRoof: () => false });
  ts.enabled = true;
  ts.sceneId = "sc1";
  ts._nativeTokensActive = false; // macro zoom
  ts._lastVp = { x0: 0, y0: 0, x1: 5000, y1: 5000, scale: 0.05 };
  ts.impostors.setFadeOverride = () => {};
  ts.impostors.upsertToken = () => {};
  ts.impostors.flush = () => {};
  ts._scheduleDrawPump = () => {};

  ts._drawQueue.push(
    { doc: turn.doc, distSq: 0 },
    { doc: tgt.doc, distSq: 0 },
    { doc: plain.doc, distSq: 0 }
  );
  ts._queuedIds.add("tok_turn");
  ts._queuedIds.add("tok_tgt");
  ts._queuedIds.add("tok_plain");

  while (ts._drawQueue.length > 0) {
    await ts._pumpDrawQueue();
  }

  assert.equal(turn.obj.drawn, true);
  assert.equal(tgt.obj.drawn, true);
  assert.equal(plain.obj.drawn, true);
  assert.equal(turn.obj.renderable, true, "active-turn token drawn via _pumpDrawQueue must stay renderable at macro zoom");
  assert.equal(turn.obj.mesh.renderable, true);
  assert.equal(tgt.obj.renderable, true, "targeted token drawn via _pumpDrawQueue must stay renderable at macro zoom");
  assert.equal(tgt.obj.mesh.renderable, true);
  assert.equal(plain.obj.renderable, false, "inactive non-targeted combatant drawn via _pumpDrawQueue must stay hidden at macro zoom");
  assert.equal(plain.obj.mesh.renderable, false);
});
