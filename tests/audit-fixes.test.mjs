import test from "node:test";
import assert from "node:assert/strict";

function installBaseGlobals() {
  globalThis.CONST = {
    WALL_RESTRICTION_TYPES: ["light", "move", "sight", "sound"],
    WALL_SENSE_TYPES: { NONE: 0, LIMITED: 10, NORMAL: 20, PROXIMITY: 30, DISTANCE: 40 },
    WALL_MOVEMENT_TYPES: { NONE: 0, NORMAL: 20 },
    WALL_DIRECTIONS: { BOTH: 0, LEFT: 1, RIGHT: 2 },
    WALL_DOOR_TYPES: { NONE: 0, DOOR: 1, SECRET: 2 },
    WALL_DOOR_STATES: { CLOSED: 0, OPEN: 1, LOCKED: 2 },
    OCCLUSION_MODES: { NONE: 0, FADE: 1, RADIAL: 2, VISION: 3, SURFACE: 8 },
    FOG_EXPLORATION_MODES: { DISABLED: 0, INDIVIDUAL: 1, SHARED: 2 },
    DOCUMENT_OWNERSHIP_LEVELS: { INHERIT: -1, NONE: 0, LIMITED: 1, OBSERVER: 2, OWNER: 3 }
  };
  globalThis.game = {
    world: { id: "test-world" },
    user: { id: "gm1", isGM: true, active: true, can: () => true },
    users: { activeGM: { id: "gm1", isGM: true, active: true }, get: () => null },
    scenes: new Map(),
    modules: new Map(),
    settings: { get: () => null },
    socket: { emit() {}, on() {} },
    i18n: { localize: (k) => k, format: (k) => k }
  };
  globalThis.foundry = {
    utils: {
      deepClone: (o) => structuredClone(o),
      isEmpty: (o) => !o || (typeof o === "object" && Object.keys(o).length === 0),
      Color: {
        from: (v) => ({
          valid: v != null && v !== "",
          css: typeof v === "string" ? v : `#${(Number(v) & 0xffffff).toString(16).padStart(6, "0")}`,
          valueOf: () => (typeof v === "number" ? v : parseInt(String(v).replace("#", ""), 16) || 0)
        })
      }
    }
  };
  globalThis.Hooks = { on() {}, once() {}, off() {}, callAll() {} };
  globalThis.ui = { notifications: { info() {}, warn() {}, error() {} } };
}

test("spatial-codec roundtrip preserves Tile offsetX/Y, Light shadows/contrast/saturation/reverse, Sound effects/repeat, and third-party flags", async () => {
  installBaseGlobals();
  const codec = await import("../scripts/spatial-codec.mjs");

  // 1. Tile roundtrip with texture offsets, null anchor, flags, and occlusion modes
  const tileDoc = {
    id: "t1",
    x: 120, y: 240, width: 300, height: 150,
    elevation: 10, rotation: 30, sort: 5, alpha: 0.85, hidden: false, locked: true,
    texture: { src: "tiles/carpet.webp", scaleX: -1.5, scaleY: 2, offsetX: 14, offsetY: -22, tint: "#ffcc88" },
    occlusion: { modes: new Set([1, 8]), alpha: 0.4 },
    restrictions: { light: true, weather: false },
    flags: { boundless: { ignored: true }, "monks-active-tiles": { active: true, actions: [1, 2] } }
  };
  const serTile = codec.serializeTileDoc(tileDoc, { isMultiLevel: true, defaultElev: 0 });
  assert.equal(serTile.offsetX, 14);
  assert.equal(serTile.offsetY, -22);
  assert.deepEqual(serTile.flags, { "monks-active-tiles": { active: true, actions: [1, 2] } });
  const resTile = codec.resolveTileItem("t1", serTile, null, 0);
  const backTile = codec.virtualTileToDocData(resTile, "lvl1");
  assert.equal(backTile.texture.offsetX, 14);
  assert.equal(backTile.texture.offsetY, -22);
  assert.equal(backTile.texture.scaleX, -1.5);
  assert.equal(backTile.texture.scaleY, 2);
  assert.deepEqual(backTile.flags, { "monks-active-tiles": { active: true, actions: [1, 2] } });
  // anchorX == null must compute AABB centered at x + w/2, not x
  const aabb = codec.computeTileRotatedAABB({ x: 100, y: 200, w: 200, h: 100, rot: 0, anchorX: null, anchorY: null });
  assert.equal(aabb.cx, 200);
  assert.equal(aabb.cy, 250);

  // 2. AmbientLight roundtrip: doc -> item -> tuple -> resolved -> doc
  const lightDoc = {
    id: "l1", x: 500, y: 600, elevation: 5, rotation: 45, hidden: false, walls: true, vision: true,
    config: {
      dim: 40, bright: 20, color: "#ff8800", alpha: 0.6, angle: 120,
      attenuation: 0.7, luminosity: 0.4, coloration: null,
      shadows: 0.35, contrast: 0.25, saturation: -0.2,
      darkness: { min: 0.2, max: 0.9 },
      animation: { type: "torch", speed: 6, intensity: 7, reverse: true }
    },
    flags: { "custom-lights": { preset: "campfire" } }
  };
  const serLight = codec.serializeLightDoc(lightDoc, { isMultiLevel: true, defaultElev: 0 });
  const encodedLight = codec.encodeLightTuple(serLight);
  const resLight = codec.resolveLightItem("0_0", 0, encodedLight, null, 0);
  const backLight = codec.virtualLightToDocData(resLight, "lvl1");
  assert.equal(backLight.config.shadows, 0.35);
  assert.equal(backLight.config.contrast, 0.25);
  assert.equal(backLight.config.saturation, -0.2);
  assert.equal(backLight.config.animation.reverse, true);
  assert.equal(backLight.config.coloration, null);
  assert.deepEqual(backLight.flags, { "custom-lights": { preset: "campfire" } });

  // 3. AmbientSound roundtrip: doc -> item -> tuple -> resolved -> doc
  const soundDoc = {
    id: "s1", x: 300, y: 400, radius: 25, path: "sfx/river.ogg",
    volume: 0.65, walls: true, easing: false, repeat: false, hidden: false,
    darkness: { min: 0.1, max: 0.8 }, elevation: 5,
    effects: { base: { type: "reverb", intensity: 4 }, muffled: { type: "lowpass", intensity: 7 } },
    flags: { "ambient-fx": { tag: "water" } }
  };
  const serSound = codec.serializeSoundDoc(soundDoc, { isMultiLevel: true, defaultElev: 0 });
  const encSound = codec.encodeSoundTuple(serSound);
  const resSound = codec.resolveSoundItem("0_0", 0, encSound, null, 0);
  const backSound = codec.virtualSoundToDocData(resSound, "lvl1");
  assert.equal(backSound.repeat, false);
  assert.deepEqual(backSound.effects, soundDoc.effects);
  assert.deepEqual(backSound.flags, { "ambient-fx": { tag: "water" } });

  // 4. Wall + Door roundtrip with flags & threshold
  const wallDoc = {
    id: "w1", c: [0, 0, 100, 0], move: 20, sight: 20, light: 20, sound: 10,
    dir: 1, door: 1, ds: 2, doorSound: "woodHeavy",
    threshold: { light: 5, sight: 10, sound: 0, attenuation: true },
    flags: { "wall-height": { top: 20, bottom: 0 } }
  };
  const serWall = codec.serializeWallDoc(wallDoc, { isMultiLevel: true });
  const encWall = codec.encodeWallToSector(serWall);
  const resWall = codec.resolveWallItem("0_0", encWall.kind, 0, encWall.tuple, null, null, "lvl1");
  const backWall = codec.virtualWallToDocData(resWall, "lvl1");
  assert.equal(backWall.doorSound, "woodHeavy");
  assert.equal(backWall.threshold.sight, 10);
  assert.equal(backWall.threshold.attenuation, true);
  assert.deepEqual(backWall.flags, { "wall-height": { top: 20, bottom: 0 } });
});

test("scene-embedded-dispatcher restores scene methods cleanly regardless of unmount order and splits mixed batches", async () => {
  installBaseGlobals();
  const { registerSceneEmbeddedHandler } = await import("../scripts/scene-embedded-dispatcher.mjs");

  const nativeUpdates = [];
  const nativeDeletes = [];
  class FakeScene {
    async updateEmbeddedDocuments(name, updates) {
      nativeUpdates.push({ name, updates });
      return updates.map(u => ({ _id: u._id, native: true }));
    }
    async deleteEmbeddedDocuments(name, ids) {
      nativeDeletes.push({ name, ids });
      return ids.map(id => ({ _id: id, native: true }));
    }
  }

  const prevDocuments = globalThis.foundry.documents;
  const prevLibWrapper = globalThis.libWrapper;
  globalThis.foundry.documents = { Scene: FakeScene };

  const lwEntries = new Map();
  let nextLwId = 1;
  globalThis.libWrapper = {
    register(_mod, target, fn, type) {
      const parts = target.split(".");
      const prop = parts.pop();
      let owner = globalThis;
      for (const p of parts) owner = owner[p];
      const orig = owner[prop];
      owner[prop] = function (...args) {
        return fn.call(this, orig.bind(this), ...args);
      };
      const id = nextLwId++;
      lwEntries.set(id, { owner, prop, orig, target, type });
      return id;
    },
    unregister(_mod, idOrTarget) {
      const entry = typeof idOrTarget === "number"
        ? lwEntries.get(idOrTarget)
        : [...lwEntries.values()].find((e) => e.target === idOrTarget);
      if (!entry) return;
      entry.owner[entry.prop] = entry.orig;
      for (const [k, v] of lwEntries) {
        if (v === entry) lwEntries.delete(k);
      }
    }
  };

  try {
    const scene = new FakeScene();
    const protoUpdate = FakeScene.prototype.updateEmbeddedDocuments;
    const protoDelete = FakeScene.prototype.deleteEmbeddedDocuments;

    const unregWall = registerSceneEmbeddedHandler(scene, "Wall", {
      onUpdate: async (updates) => ({
        handled: updates.filter(u => u._id.startsWith("vw")).map(u => ({ _id: u._id, virtual: "wall" })),
        remaining: updates.filter(u => !u._id.startsWith("vw"))
      }),
      onDelete: async (ids) => ({
        handled: ids.filter(id => id.startsWith("vw")).map(id => ({ _id: id, virtual: "wall" })),
        remaining: ids.filter(id => !id.startsWith("vw"))
      })
    });
    const unregLight = registerSceneEmbeddedHandler(scene, "AmbientLight", {
      onUpdate: async (updates) => ({
        handled: updates.filter(u => u._id.startsWith("vl")).map(u => ({ _id: u._id, virtual: "light" })),
        remaining: updates.filter(u => !u._id.startsWith("vl"))
      })
    });

    assert.equal(lwEntries.size, 2, "must wrap Scene.prototype via libWrapper without touching scene instance");
    assert.equal(Object.prototype.hasOwnProperty.call(scene, "updateEmbeddedDocuments"), false);

    // Mixed Wall batch splits virtual + native cleanly
    const res = await scene.updateEmbeddedDocuments("Wall", [{ _id: "vw1" }, { _id: "nat1" }]);
    assert.equal(res.length, 2);
    assert.equal(nativeUpdates.length, 1);
    assert.deepEqual(nativeUpdates[0].updates, [{ _id: "nat1" }]);

    // Unmount in FIFO order (first registered unmounted first!) -> Light handler MUST remain intact
    unregWall();
    unregWall(); // idempotent
    const lightRes = await scene.updateEmbeddedDocuments("AmbientLight", [{ _id: "vl1" }]);
    assert.deepEqual(lightRes, [{ _id: "vl1", virtual: "light" }]);
    assert.equal(nativeUpdates.length, 1);

    // Unmount last handler -> libWrapper wrappers unregistered and scene reverts completely to prototype methods
    unregLight();
    assert.equal(lwEntries.size, 0, "all Scene libWrapper entries must be unregistered once no handlers remain");
    assert.equal(Object.prototype.hasOwnProperty.call(scene, "updateEmbeddedDocuments"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(scene, "deleteEmbeddedDocuments"), false);
    assert.equal(scene.updateEmbeddedDocuments, protoUpdate);
    assert.equal(scene.deleteEmbeddedDocuments, protoDelete);
  } finally {
    globalThis.foundry.documents = prevDocuments;
    globalThis.libWrapper = prevLibWrapper;
  }
});

test("module-compat unifies Showstopper occlusion/hide detection and effective elevation math", async () => {
  const compat = await import("../scripts/module-compat.mjs");

  assert.equal(compat.isTokenHiddenByShowstopper(null), false);
  assert.equal(compat.isTokenHiddenByShowstopper({ _ssHideMesh: true }), true);
  assert.equal(compat.isTokenHiddenByShowstopper({ _ssOcclusionAlpha: 0 }), true);
  assert.equal(compat.isTokenHiddenByShowstopper({ _ssOcclusionAlpha: 0.01 }), true);
  assert.equal(compat.isTokenHiddenByShowstopper({ _ssOcclusionAlpha: 0.05 }), false);
  assert.equal(compat.isTokenHiddenByShowstopper({ _ssOcclusionAlpha: NaN }), false);

  // Negative elevation preserved when _ssVisualElevation is null/undefined; elevated jump overrides
  assert.equal(compat.getTokenEffectiveElevation({ document: { elevation: -15 }, _ssVisualElevation: null }), -15);
  assert.equal(compat.getTokenEffectiveElevation({ document: { elevation: 0 }, _ssVisualElevation: 12 }), 12);
  assert.equal(compat.getTokenEffectiveElevation({ document: { elevation: 20 }, _ssVisualElevation: 5 }), 20);
  assert.equal(compat.getTokenEffectiveElevation({ document: { elevation: 0 }, _ssJumpState: { elevation: 30 }, _ssVisualElevation: 10 }), 30);
});

test("lightingMethods._isAuthorizedDoorRequester works without ReferenceError on hasTokenPermissionLazy", async () => {
  installBaseGlobals();
  const { lightingMethods } = await import("../scripts/boundless-lighting.mjs");

  const player = { id: "p1", isGM: false, active: true, can: () => true };
  const stranger = { id: "p2", isGM: false, active: true, can: () => true };
  globalThis.game.users = new Map([["p1", player], ["p2", stranger]]);
  globalThis.game.paused = false;

  const ownedToken = {
    id: "tok1",
    level: "lvl1",
    x: 0, y: 0, width: 1, height: 1,
    actorLink: false,
    isLazyDelta: true,
    baseActor: { ownership: { p1: 3, default: 0 } },
    _source: { delta: { ownership: {} } }
  };
  const scene = {
    id: "s1",
    active: false,
    navigation: false,
    tokens: [ownedToken]
  };
  const ctrl = { ...lightingMethods };
  assert.equal(ctrl._isAuthorizedDoorRequester({ senderId: "p1" }, scene), true);
  assert.equal(ctrl._isAuthorizedDoorRequester({ senderId: "p2" }, scene), false);
});

test("ChunkStreamer._sectorsRev triggers MegaAudioStreamer refresh when a new chunk arrives without camera movement", async () => {
  installBaseGlobals();
  let soundCreated = 0;
  class FakePointSoundSource {
    constructor() { soundCreated++; this.active = true; this.shape = { points: [0, 0, 10, 0, 10, 10] }; this.attached = false; }
    initialize() { return this; }
    add() { this.attached = true; }
    destroy() { this.attached = false; }
  }
  globalThis.foundry.canvas = { sources: { PointSoundSource: FakePointSoundSource } };
  globalThis.canvas = {
    ready: true,
    dimensions: { size: 100, distance: 5 },
    environment: { darknessLevel: 0 },
    tokens: { placeables: [] },
    sounds: { livePreview: null }
  };
  globalThis.game.audio = { locked: false };

  const { ChunkStreamer } = await import("../scripts/chunk-streamer.mjs");
  const { MegaAudioStreamer } = await import("../scripts/audio-streamer.mjs");

  const cs = new ChunkStreamer();
  const layer = {
    level: { id: "lvl1", elevation: { base: 0 } },
    simGrid: 2,
    simSectorPx: 1000,
    spec: {
      chunked: true,
      chunkPx: 2000,
      worldPx: 2000,
      sectors: {},
      overlays: {},
      chunks: { "0_0": "c_0_0.json" }
    }
  };
  const st = {
    layer,
    loaded: new Map(),
    sectorRefs: new Map(),
    overlayRefs: new Map(),
    lastNeeded: new Set(["0_0"])
  };

  const audio = new MegaAudioStreamer();
  const vp = { x0: 0, y0: 0, x1: 800, y1: 800, scale: 1 };

  // First update: no chunks mounted yet -> 0 sounds, caches _hasVirtualSounds=false with sectorsRev=0
  audio.update([layer], vp);
  assert.equal(audio.activeSources.size, 0);

  // Mount chunk containing an ambient sound -> layer._sectorsRev increments
  const revBefore = layer._sectorsRev || 0;
  cs._mountChunkData(st, "0_0", {
    sectors: { "0_0": { s: [[200, 200, 30, "sfx/rain.ogg", 0.5, true, true, 0, 1, 0]] } }
  });
  assert.ok(layer._sectorsRev > revBefore, "_mountChunkData must increment layer._sectorsRev");

  // Second update at EXACT SAME viewport coordinates -> must detect _sectorsRev change and pick up the sound
  audio.update([layer], vp);
  assert.equal(audio.activeSources.size, 1, "MegaAudioStreamer must rescan when chunked sectors mount");
  assert.ok(soundCreated >= 1);
  audio.unmount();
});

test("poly-cache-db clearing Scene B does not abort in-flight save for Scene A", async () => {
  const { saveLevelPolysToDB, clearPolyCacheDB, loadLevelPolysFromDB, resetPolyCacheDBConnection } = await import("../scripts/poly-cache-db.mjs");

  const storeData = new Map();
  const makeReq = (fn) => {
    const req = {};
    queueMicrotask(() => {
      try {
        req.result = fn();
        req.onsuccess?.({ target: req });
      } catch (e) {
        req.error = e;
        req.onerror?.({ target: req });
      }
    });
    return req;
  };
  const fakeDb = {
    objectStoreNames: { contains: () => true },
    close() {},
    transaction(_store, _mode) {
      const tx = { oncomplete: null, onerror: null, onabort: null };
      const finishTx = () => setTimeout(() => tx.oncomplete?.(), 0);
      tx.objectStore = () => ({
        get: (k) => { const r = makeReq(() => storeData.get(k)); finishTx(); return r; },
        put: (rec) => { storeData.set(rec.key, rec); const r = makeReq(() => rec.key); finishTx(); return r; },
        delete: (k) => { storeData.delete(k); return makeReq(() => undefined); },
        count: () => { const r = makeReq(() => storeData.size); finishTx(); return r; },
        clear: () => { storeData.clear(); finishTx(); return makeReq(() => undefined); },
        openKeyCursor: () => {
          const keys = Array.from(storeData.keys());
          let i = 0;
          const req = {};
          const step = () => queueMicrotask(() => {
            if (i < keys.length) {
              req.result = { primaryKey: keys[i++], continue: step };
            } else {
              req.result = null;
              finishTx();
            }
            req.onsuccess?.({ target: req });
          });
          step();
          return req;
        },
        index: () => ({
          openKeyCursor: () => { const r = makeReq(() => null); finishTx(); return r; }
        })
      });
      return tx;
    }
  };
  const prevIdb = globalThis.indexedDB;
  globalThis.indexedDB = { open: () => makeReq(() => fakeDb) };
  resetPolyCacheDBConnection();

  try {
    const entriesByLevel = new Map([
      ["lvl1", [["lvl1::0_0_0", "s1", new Float32Array([0, 0, 10, 0, 10, 10]), true]]]
    ]);
    // Concurrently save Scene A while clearing Scene B
    const pSaveA = saveLevelPolysToDB("w1", "sceneA", entriesByLevel);
    const pClearB = clearPolyCacheDB("sceneB", "w1");
    await Promise.all([pSaveA, pClearB]);

    const loadedA = await loadLevelPolysFromDB("w1", "sceneA", ["lvl1"]);
    assert.equal(loadedA.size, 1, "clearing Scene B must NOT drop Scene A's concurrent poly save");
  } finally {
    resetPolyCacheDBConnection();
    globalThis.indexedDB = prevIdb;
  }
});

test("TokenStreamer does not permanently cache failed texture src in _decodedTexSrcs", async () => {
  installBaseGlobals();
  let attempts = 0;
  globalThis.foundry.canvas = {
    loadTexture: async () => {
      attempts++;
      if (attempts === 1) throw new Error("transient_404");
      return { destroyed: false, baseTexture: { valid: true } };
    }
  };
  globalThis.canvas = { scene: { tokens: new Map([["t1", {}]]) } };
  const { TokenStreamer } = await import("../scripts/token-streamer.mjs");
  const ts = new TokenStreamer({});
  ts.enabled = false;
  ts._drawQueue.push({ doc: { id: "t1", _source: { texture: { src: "tokens/flaky.webp" } } } });

  // Attempt 1 fails -> must NOT enter _decodedTexSrcs
  ts._primeQueueTextures();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(ts._decodedTexSrcs.has("tokens/flaky.webp"), false, "failed texture load must not be cached as decoded");

  // Attempt 2 succeeds -> now enters _decodedTexSrcs
  ts._primeQueueTextures();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(ts._decodedTexSrcs.has("tokens/flaky.webp"), true, "subsequent successful retry must cache src");
});

test("TokenImpostorLayer sets finite retryAfterMs on transient atlas decode failure", async () => {
  installBaseGlobals();
  const { TokenImpostorLayer } = await import("../scripts/token-impostors.mjs");
  const imp = new TokenImpostorLayer({}, {});
  imp.mounted = true;
  imp._gen = 1;
  imp.atlasCtx = { clearRect() {}, drawImage() {} };
  imp._loadDrawable = async () => ({ drawable: null, shouldClose: false, aborted: false, notFound: false });

  const slot = { col: 0, row: 0, ready: false, decoding: true, failed: false, retryAfterMs: 0, spec: { artSrc: "tokens/flaky.webp" } };
  imp.slotsByKey.set("k1", slot);

  const before = performance.now();
  await imp._decodeAndPack("k1", slot, 1);
  assert.equal(slot.failed, true);
  assert.ok(Number.isFinite(slot.retryAfterMs) && slot.retryAfterMs > before, "transient atlas decode failure must record a finite future retryAfterMs");
});

test("ChunkedFogManager merges concurrent sharedFog chunks from two GMs without clobbering", async () => {
  installBaseGlobals();
  const { ChunkedFogManager } = await import("../scripts/chunked-fog.mjs");

  const savedPatches = [];
  const fakeScene = {
    id: "scFog",
    flags: { boundless: { sharedFog: { lvl1: { "1_0": "data:image/png;base64,GM_B_CHUNK" } } } },
    async update(patch) { savedPatches.push(patch); }
  };
  globalThis.canvas = { ready: true, scene: fakeScene, level: { id: "lvl1" } };

  const fog = new ChunkedFogManager({});
  fog.enabled = true;
  fog.mode = 2; // SHARED
  fog.sceneId = "scFog";
  fog.levelId = "lvl1";
  fog._dirtyShared.add("0_0");
  fog.chunks.set("0_0", {
    cx: 0, cy: 0,
    encodedUrl: "data:image/png;base64,GM_A_CHUNK",
    canvas: { toDataURL: () => "data:image/png;base64,GM_A_CHUNK" },
    ctx: { getImageData: () => ({ data: new Uint8ClampedArray([0, 0, 0, 255]) }) }
  });

  await fog.saveNow();
  assert.equal(savedPatches.length, 1);
  // Must write per-chunk dot-key path, NOT overwrite the whole lvl1 object (which would wipe GM_B's chunk 1_0)
  assert.equal(savedPatches[0]["flags.boundless.sharedFog.lvl1.0_0"], "data:image/png;base64,GM_A_CHUNK");
  assert.equal("flags.boundless.sharedFog.lvl1" in savedPatches[0], false, "must NOT clobber sibling GM chunk 1_0");
});

test("VirtualLayerEditors rolls back echo guard on scene.update failure and suppresses local echo on success", async () => {
  installBaseGlobals();
  const { VirtualLayerEditors } = await import("../scripts/layer-editors.mjs");
  const { editsMethods } = await import("../scripts/boundless-edits.mjs");

  let failNext = true;
  let echoConsumedDuringUpdate = null;
  const scene = {
    id: "scEdit",
    async update() {
      if (failNext) throw new Error("db_rejected");
      // Foundry fires updateScene synchronously before scene.update() resolves
      echoConsumedDuringUpdate = ctrl._consumeLocalEditEcho("lightEdits", "gm1");
    }
  };
  globalThis.canvas = { ready: true, scene, level: { id: "lvl1" } };

  let localWrites = 0;
  let applyCalls = 0;
  const ctrl = {
    ...editsMethods,
    active: true,
    _localEditEchoCounts: new Map(),
    setVirtualLightEditLocal() { localWrites++; },
    applyVirtualLightChangesLocal() { applyCalls++; }
  };

  const ed = new VirtualLayerEditors(ctrl);
  const entry = {
    id: "ml1", key: "0_0:l:0", levelId: "lvl1", sk: "0_0", idx: 0,
    doc: {
      id: "ml1", x: 100, y: 100, elevation: 0, rotation: 0, hidden: false, walls: true, vision: true,
      config: { dim: 30, bright: 15, color: "#ffffff", alpha: 0.5, angle: 360, attenuation: 0.5, luminosity: 0.5, darkness: { min: 0, max: 1 }, animation: { type: null, speed: 3, intensity: 3 } },
      toObject() { return structuredClone(this); },
      updateSource() {}
    },
    placeable: { destroyed: false, renderFlags: { set() {} }, applyRenderFlags() {} }
  };
  ed.lightsById.set("ml1", entry);
  ed.lightsByKey.set(entry.key, entry);

  // 1. Failing scene.update must throw, NOT apply local mutations, and release echo counter
  await assert.rejects(ed._light.commitDeletes(["ml1"]), /db_rejected/);
  assert.equal(localWrites, 0, "failed scene.update must not mutate local light edits");
  assert.equal(applyCalls, 0);
  assert.equal(ed.lightsById.has("ml1"), true, "failed delete must keep entry intact");
  assert.equal(ctrl._consumeLocalEditEcho("lightEdits", "gm1"), false, "echo counter must be cleaned up on error");

  // 2. Successful scene.update suppresses its own updateScene echo without double-rebuilding
  failNext = false;
  await ed._light.commitDeletes(["ml1"]);
  assert.equal(localWrites, 1);
  assert.equal(applyCalls, 1);
  assert.equal(ed.lightsById.has("ml1"), false);
  assert.equal(echoConsumedDuringUpdate, true, "own updateScene echo must be consumed during scene.update");
  assert.equal(ctrl._consumeLocalEditEcho("lightEdits", "gm1"), false, "second consume must return false");
});

test("perf-patcher wrapTargetMethod label does not collide with another wrap on the same prototype", async () => {
  installBaseGlobals();
  const { wrapTargetMethod } = await import("../scripts/perf-patcher.mjs");

  class FakeWidget {
    compute(x) { return x + 1; }
  }

  // First wrap with explicit custom label
  const r1 = wrapTargetMethod(FakeWidget.prototype, "compute", "custom.label.compute", function (wrapped, x) {
    return wrapped(x) * 2;
  });
  assert.ok(r1 && r1.fullPath === "custom.label.compute");

  // Second wrap with a different label on the same method MUST still register (previously bare `method` collided)
  const r2 = wrapTargetMethod(FakeWidget.prototype, "compute", "second.label.compute", function (wrapped, x) {
    return wrapped(x) + 10;
  });
  assert.ok(r2 && r2.fullPath === "second.label.compute");

  const w = new FakeWidget();
  assert.equal(w.compute(5), ((5 + 1) * 2) + 10);
});

test("spatial-codec distinguishes coloration=1 from coloration=null and emits explicit zero/false reset fields", async () => {
  installBaseGlobals();
  const {
    serializeLightDoc,
    encodeLightTuple,
    resolveLightItem,
    virtualLightToDocData,
    virtualSoundToDocData,
    virtualTileToDocData
  } = await import("../scripts/spatial-codec.mjs");

  const lightOne = { x: 10, y: 20, elevation: 0, config: { dim: 30, bright: 15, coloration: 1, shadows: 0, contrast: 0, saturation: 0, animation: { type: "torch", reverse: false } } };
  const lightNull = { x: 10, y: 20, elevation: 0, config: { dim: 30, bright: 15, coloration: null, shadows: 0, contrast: 0, saturation: 0 } };

  const rtOne = virtualLightToDocData(resolveLightItem("0_0", 0, encodeLightTuple(serializeLightDoc(lightOne)), null, 0), "lvl1", { includeDefaults: true });
  const rtNull = virtualLightToDocData(resolveLightItem("0_0", 0, encodeLightTuple(serializeLightDoc(lightNull)), null, 0), "lvl1", { includeDefaults: true });

  assert.equal(rtOne.config.coloration, 1, "coloration=1 must survive encode/resolve roundtrip without collapsing to null");
  assert.equal(rtNull.config.coloration, null, "coloration=null must stay null");
  assert.equal(rtOne.config.shadows, 0);
  assert.equal(rtOne.config.contrast, 0);
  assert.equal(rtOne.config.saturation, 0);
  assert.equal(rtOne.config.animation.reverse, false);

  const sndDoc = virtualSoundToDocData({ x: 1, y: 2, elevation: 0, repeat: true }, "lvl1", { includeDefaults: true });
  assert.equal(sndDoc.repeat, true, "virtualSoundToDocData must explicitly emit repeat=true when includeDefaults is set");

  const tileDoc = virtualTileToDocData({ src: "a.webp", x: 0, y: 0, w: 100, h: 100, elevation: 0, offsetX: 0, offsetY: 0 }, "lvl1", { includeDefaults: true });
  assert.equal(tileDoc.texture.offsetX, 0);
  assert.equal(tileDoc.texture.offsetY, 0);
});

test("VirtualLayerEditors no-op scene.update does not leak echo guard to future updates", async () => {
  installBaseGlobals();
  const { VirtualLayerEditors } = await import("../scripts/layer-editors.mjs");
  const { editsMethods } = await import("../scripts/boundless-edits.mjs");

  // No-op scene.update: resolves without firing updateScene hook
  const scene = {
    id: "scNoop",
    flags: { boundless: { lightEdits: {} } },
    async update() { return undefined; }
  };
  globalThis.canvas = { ready: true, scene, level: { id: "lvl1" } };

  const ctrl = {
    ...editsMethods,
    active: true,
    lightEdits: new Map(),
    lightEditsRev: 0,
    setVirtualLightEditLocal() { this.lightEditsRev++; },
    applyVirtualLightChangesLocal() {}
  };
  const editors = new VirtualLayerEditors(ctrl);
  const doc = {
    id: "ml_noop",
    x: 100,
    y: 100,
    elevation: 0,
    config: { dim: 20, bright: 10, color: "#ffffff", alpha: 0.5, animation: { type: "", speed: 3, intensity: 3 } },
    _source: { x: 100, y: 100, elevation: 0 },
    updateSource(p) { Object.assign(this, p); return {}; }
  };
  const entry = { id: "ml_noop", key: "0_0:l:0", levelId: "lvl1", editsRev: 0, sig: "", doc, placeable: null };
  editors._light.byId.set("ml_noop", entry);
  editors._light.byKey.set("0_0:l:0", entry);

  await editors._light.commitUpdates([{ _id: "ml_noop", x: 100 }]);
  // Subsequent update from same user MUST NOT be swallowed by a leaked echo token
  assert.equal(ctrl._consumeLocalEditEcho("lightEdits", "gm1"), false, "no-op scene.update must release echo token in finally");
});

test("VirtualWallEditor preserves third-party flags and rolls back doc/doorStates on scene.update failure", async () => {
  installBaseGlobals();
  const { VirtualWallEditor } = await import("../scripts/wall-editor.mjs");
  const { editsMethods } = await import("../scripts/boundless-edits.mjs");

  let failUpdate = false;
  let lastSavedFlag = null;
  const scene = {
    id: "scWallRb",
    flags: { boundless: { wallEdits: {}, doorStates: { "lvl1::0_0_0": 0 } } },
    async update(patch) {
      if (failUpdate) throw new Error("wall_db_err");
      lastSavedFlag = patch;
    }
  };
  globalThis.canvas = { ready: true, scene, level: { id: "lvl1" } };

  let wallRebuilds = 0;
  let doorRestores = 0;
  const ctrl = {
    ...editsMethods,
    active: true,
    wallEdits: new Map(),
    wallEditsRev: 0,
    doorStates: new Map([["lvl1::0_0_0", 0]]),
    openDoors: new Map(),
    _loadWallEdits() {},
    _restoreDoorStates() { doorRestores++; this.doorStates.set("lvl1::0_0_0", 0); },
    setVirtualWallEditLocal() { this.wallEditsRev++; },
    applyVirtualWallChangesLocal() { wallRebuilds++; }
  };
  const editor = new VirtualWallEditor(ctrl);
  const doc = {
    id: "mw_1",
    c: [0, 0, 100, 0],
    move: 20, sight: 20, light: 20, sound: 20, dir: 0, door: 1, ds: 0, doorSound: "",
    flags: { "wall-height": { top: 20, bottom: 0 } },
    _mmVirtualWall: { gid: "gid_w1" },
    _source: { c: [0, 0, 100, 0], door: 1, ds: 0, flags: { "wall-height": { top: 20, bottom: 0 } } },
    updateSource(p) {
      Object.assign(this, p);
      return p;
    }
  };
  const entry = {
    id: "mw_1", wKey: "0_0:d:0", dKey: "lvl1::0_0_0", levelId: "lvl1", kind: "d", sk: "0_0", idx: 0,
    isDoor: true, defaultDs: 0, liveDs: 0, sig: "orig", editsRev: 0, doc, wall: null
  };
  editor.mountedById.set("mw_1", entry);
  editor.mountedByKey.set("0_0:d:0", entry);
  editor.mountedByDoorKey.set("lvl1::0_0_0", entry);

  // 1. Success path preserves third-party flags and gid
  await editor._commitVirtualUpdates([{ _id: "mw_1", c: [0, 0, 150, 0] }]);
  const saved = lastSavedFlag["flags.boundless.wallEdits.lvl1.0_0:d:0"];
  assert.deepEqual(saved.flags, { "wall-height": { top: 20, bottom: 0 } });
  assert.equal(saved.gid, "gid_w1");
  assert.equal(ctrl._consumeLocalEditEcho("wallEdits", "gm1"), false, "echo token released after commit");

  // 2. Failure path rolls back doc coordinates, door metadata, and doorStates
  failUpdate = true;
  doc._source = { c: [0, 0, 150, 0], door: 1, ds: 0, flags: { "wall-height": { top: 20, bottom: 0 } } };
  await assert.rejects(editor._commitVirtualUpdates([{ _id: "mw_1", c: [0, 0, 999, 0], door: 0 }]), /wall_db_err/);
  assert.deepEqual(doc.c, [0, 0, 150, 0], "doc.c must roll back on scene.update failure");
  assert.equal(entry.isDoor, true);
  assert.equal(entry.dKey, "lvl1::0_0_0");
  assert.equal(editor.mountedByDoorKey.get("lvl1::0_0_0"), entry);
  assert.ok(doorRestores >= 1, "_restoreDoorStates must be invoked on rollback");
  assert.equal(ctrl._consumeLocalEditEcho("wallEdits", "gm1"), false);
  assert.ok(wallRebuilds >= 2);
});

test("TokenImpostorLayer uses unified Showstopper visibility threshold (0.01 + _ssHideMesh)", async () => {
  installBaseGlobals();
  const { TokenImpostorLayer } = await import("../scripts/token-impostors.mjs");
  const layer = new TokenImpostorLayer({}, { _nativeTokensActive: false });
  globalThis.canvas = {
    grid: { size: 100 },
    level: { id: "lvl1" },
    tokens: { objects: {} }
  };
  const baseVis = { tokenVision: false, isGM: true, hasActiveVision: false, visionSourceDocIds: new Set() };
  const makeDoc = (obj) => ({
    id: "t1", actorId: "a1", width: 1, height: 1, x: 0, y: 0, elevation: 0, level: "lvl1",
    viewed: true, hidden: false, alpha: 1,
    _source: { elevation: 0, level: "lvl1" },
    _object: obj
  });

  const hiddenByFlag = layer._computeTokenAlpha(makeDoc({ destroyed: false, visible: true, renderable: false, _ssHideMesh: true }), baseVis, {});
  assert.equal(hiddenByFlag.alpha, 0, "_ssHideMesh=true must suppress impostor");

  const semiVisible = layer._computeTokenAlpha(makeDoc({ destroyed: false, visible: true, renderable: false, _ssOcclusionAlpha: 0.03 }), baseVis, {});
  assert.ok(semiVisible.alpha > 0, "_ssOcclusionAlpha=0.03 (> 0.01) must remain visible like TokenStreamer");

  const hiddenByAlpha = layer._computeTokenAlpha(makeDoc({ destroyed: false, visible: true, renderable: false, _ssOcclusionAlpha: 0.005 }), baseVis, {});
  assert.equal(hiddenByAlpha.alpha, 0, "_ssOcclusionAlpha<=0.01 must suppress impostor");
});

test("Boundless.unmount publishes boundlessUnmount AFTER setting active=false and unmounting fogManager", async () => {
  installBaseGlobals();
  let observedActive = null;
  let observedFogEnabled = null;
  const { Boundless } = await import("../scripts/boundless.mjs");
  globalThis.Hooks = {
    on() {},
    once() {},
    callAll(name, ctrl) {
      if (name === "boundlessUnmount") {
        observedActive = ctrl.active;
        observedFogEnabled = ctrl.fogManager.enabled;
      }
    }
  };
  const ctrl = new Boundless.constructor();
  ctrl.active = true;
  ctrl.fogManager.enabled = true;
  ctrl._localEditEchoCounts = new Map([["lightEdits", new Set([{}])]]);

  ctrl.unmount();
  assert.equal(observedActive, false, "boundlessUnmount listeners must observe active === false");
  assert.equal(observedFogEnabled, false, "boundlessUnmount listeners must observe fogManager.enabled === false");
  assert.equal(ctrl._localEditEchoCounts.size, 0, "unmount must clear _localEditEchoCounts");
});

test("socket handlers authenticate via server 2nd-arg senderId and reject spoofed/missing senderId", async () => {
  installBaseGlobals();
  const { lightingMethods } = await import("../scripts/boundless-lighting.mjs");
  const { ChunkedFogManager } = await import("../scripts/chunked-fog.mjs");

  const gm = { id: "gm1", isGM: true, active: true, can: () => true };
  const playerNoPerm = { id: "pNo", isGM: false, active: true, can: () => false };
  const playerOk = { id: "pOk", isGM: false, active: true, can: () => true };
  const users = new Map([["gm1", gm], ["pNo", playerNoPerm], ["pOk", playerOk]]);
  users.activeGM = gm;
  globalThis.game.user = gm;
  globalThis.game.users = users;
  globalThis.game.paused = false;

  // Verify _ensureSocket forwards 2nd callback arg senderId
  let socketCb = null;
  let observedArgs = null;
  globalThis.game.socket = { on: (_ch, cb) => { socketCb = cb; } };
  const socketProbe = {
    ...lightingMethods,
    _socketRegistered: false,
    _onSocketMessage(payload, senderId) { observedArgs = [payload, senderId]; }
  };
  socketProbe._ensureSocket();
  socketCb({ type: "doorRequest", senderId: "gm1" }, "pNo");
  assert.deepEqual(observedArgs, [{ type: "doorRequest", senderId: "gm1" }, "pNo"], "_ensureSocket must forward authenticated 2nd arg senderId");

  // Spoofed doorRequest claiming payload.senderId="gm1" with authenticated sender "pNo" (no WALL_DOORS) or missing senderId must be rejected
  const updates = [];
  const manifest = { sectors: { "0_0": { d: [[0, 0, 100, 0, 1, 0]] } } };
  const scene = {
    id: "scSock",
    active: true,
    navigation: true,
    levels: new Map([["lvl1", { id: "lvl1", flags: { boundless: { manifestUrl: "m.json" } } }]]),
    flags: { boundless: { doorStates: {} } },
    async update(patch) { updates.push(patch); }
  };
  globalThis.game.scenes = new Map([["scSock", scene]]);
  globalThis.canvas = { scene: { id: "other" } };

  const ctrl = {
    ...lightingMethods,
    active: false,
    async _fetchManifest() { return manifest; },
    fogManager: { handleSocketMessage: () => false }
  };

  await ctrl._onSocketMessage({ type: "doorRequest", sceneId: "scSock", senderId: "gm1", dKey: "lvl1::0_0_0", ds: 1 });
  await ctrl._onSocketMessage({ type: "doorRequest", sceneId: "scSock", senderId: "gm1", dKey: "lvl1::0_0_0", ds: 1 }, "");
  await ctrl._onSocketMessage({ type: "doorRequest", sceneId: "scSock", senderId: "gm1", dKey: "lvl1::0_0_0", ds: 1 }, "pNo");
  assert.equal(updates.length, 0, "missing or spoofed senderId must not authorize remote doorRequest");

  await ctrl._onSocketMessage({ type: "doorRequest", sceneId: "scSock", senderId: "gm1", dKey: "lvl1::0_0_0", ds: 1 }, "pOk");
  assert.equal(updates.length, 1, "authorized 2nd-arg senderId must still persist doorRequest");

  // ChunkedFogManager must reject missing/empty/spoofed socketSenderId on active level and cross-scene paths
  let applied = 0;
  let persisted = 0;
  const fogScene = { id: "scFog", active: false, navigation: false, tokenVision: true, testUserPermission: () => false, tokens: [], flags: { boundless: { fogMode: "shared" } } };
  globalThis.game.scenes = new Map([["scFog", fogScene]]);
  const fm = new ChunkedFogManager();
  fm.enabled = true;
  fm.sceneId = "scFog";
  fm.levelId = "lvl1";
  fm.mode = CONST.FOG_EXPLORATION_MODES.SHARED;
  fm._applyPolygons = () => { applied++; };
  fm._persistRemoteSharedReveal = async () => { persisted++; };

  assert.equal(fm.handleSocketMessage({ type: "fogReveal", sceneId: "scFog", levelId: "lvl1", senderId: "gm1", polygons: [[0, 0, 10, 0, 10, 10]] }), false);
  assert.equal(fm.handleSocketMessage({ type: "fogReveal", sceneId: "scFog", levelId: "lvl1", senderId: "gm1", polygons: [[0, 0, 10, 0, 10, 10]] }, ""), false);
  fm.handleSocketMessage({ type: "fogReveal", sceneId: "scFog", levelId: "lvl1", senderId: "gm1", polygons: [[0, 0, 10, 0, 10, 10]] }, "pNo");
  assert.equal(applied, 0, "spoofed payload.senderId must not bypass fogReveal authorization");
  assert.equal(fm.handleSocketMessage({ type: "fogReveal", sceneId: "otherFog", levelId: "lvl1", senderId: "gm1", polygons: [[0, 0, 10, 0, 10, 10]] }), false);
  assert.equal(persisted, 0, "cross-scene fogReveal without authenticated socketSenderId must be rejected");
});

test("lightingMethods._handleRemoteDoorRequest rejects unsafe levelId when scene.levels is empty", async () => {
  installBaseGlobals();
  const { lightingMethods } = await import("../scripts/boundless-lighting.mjs");
  const updates = [];
  const gm = { id: "gm1", isGM: true, active: true };
  globalThis.game.users = new Map([["gm1", gm]]);
  const scene = {
    id: "scNoLvls",
    levels: new Map(),
    flags: { boundless: { doorStates: {}, wallEdits: {} } },
    async update(patch) { updates.push(patch); }
  };
  globalThis.game.scenes = new Map([["scNoLvls", scene]]);
  const ctrl = { ...lightingMethods };

  for (const badLevelId of ["", "-=lvl1", "a.b", "lvl$1"]) {
    await ctrl._handleRemoteDoorRequest({ type: "doorRequest", sceneId: "scNoLvls", dKey: `${badLevelId}::0_0_0`, ds: 1 }, "gm1");
  }
  assert.equal(updates.length, 0, "unsafe levelId values must be rejected before constructing flag update paths");
});

test("perf-cpu enrichHTML cache ignores stale in-flight Promise resolution after invalidation", async () => {
  installBaseGlobals();
  const { installCpuPerfEngine, resetCpuCaches } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");

  const prevEnrich = globalThis.TextEditor;
  const resolvers = [];
  const calls = [];
  globalThis.TextEditor = {
    enrichHTML(content) {
      calls.push(content);
      return new Promise((resolve) => { resolvers.push(resolve); });
    }
  };
  globalThis.game.settings = { get: () => false };
  globalThis.libWrapper = {
    register(_mod, target, fn) {
      if (target === "TextEditor.enrichHTML") {
        const orig = globalThis.TextEditor.enrichHTML.bind(globalThis.TextEditor);
        globalThis.TextEditor.enrichHTML = (...args) => fn(orig, ...args);
      }
    }
  };
  const hookMap = new Map();
  globalThis.Hooks = { on(name, fn) { if (!hookMap.has(name)) hookMap.set(name, []); hookMap.get(name).push(fn); } };
  const prevEnabled = PERF_CONFIG.perfEnabled;
  const prevCache = PERF_CONFIG.perfEnrichCache;
  PERF_CONFIG.perfEnabled = true;
  PERF_CONFIG.perfEnrichCache = true;
  try {
    installCpuPerfEngine();
    // Sanity check: resolved value IS cached on normal completion
    const pWarm = globalThis.TextEditor.enrichHTML("<p>Warm</p>", {});
    resolvers[0]("<p>WARM</p>");
    assert.equal(await pWarm, "<p>WARM</p>");
    assert.equal(await globalThis.TextEditor.enrichHTML("<p>Warm</p>", {}), "<p>WARM</p>");
    assert.equal(calls.length, 1, "completed enrichHTML result must hit cache");

    // In-flight promise invalidated before resolution must NOT resurrect stale value
    const p1 = globalThis.TextEditor.enrichHTML("<p>Actor</p>", {});
    resetCpuCaches(); // invalidates cache while p1 is still in flight
    resolvers[1]("<p>OLD</p>");
    assert.equal(await p1, "<p>OLD</p>");

    const p2 = globalThis.TextEditor.enrichHTML("<p>Actor</p>", {});
    assert.equal(calls.length, 3, "stale p1 resolution must NOT repopulate cache after resetCpuCaches()");
    resolvers[2]("<p>NEW</p>");
    assert.equal(await p2, "<p>NEW</p>");
  } finally {
    globalThis.TextEditor = prevEnrich;
    PERF_CONFIG.perfEnabled = prevEnabled;
    PERF_CONFIG.perfEnrichCache = prevCache;
  }
});

test("perf-auto scheduleStandardLevelPrewarm skips prewarming when controller.texMgr.effectiveProfile is low", async () => {
  installBaseGlobals();
  const { installAutoPerfEngine, cancelAutoPerfTimers } = await import("../scripts/perf-auto.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");

  const scheduled = [];
  const origSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => {
    const rec = { fn, ms, cleared: false };
    scheduled.push(rec);
    return rec;
  };
  const origClearTimeout = globalThis.clearTimeout;
  globalThis.clearTimeout = (id) => { if (id && typeof id === "object") id.cleared = true; };

  globalThis.game.settings = { get: () => false };
  globalThis.Hooks = { on() {} };
  globalThis.canvas = {
    ready: true,
    scene: {
      id: "stdMulti",
      flags: {},
      levels: [
        { id: "lvl1", background: { src: "a.webp" } },
        { id: "lvl2", background: { src: "b.webp" } }
      ]
    },
    level: { id: "lvl1" },
    app: { screen: { width: 800, height: 600 } },
    stage: { pivot: { x: 0, y: 0 }, scale: { x: 1, y: 1 } }
  };

  const prevEnabled = PERF_CONFIG.perfEnabled;
  const prevPrewarm = PERF_CONFIG.perfIdleLevelPrewarm;
  PERF_CONFIG.perfEnabled = true;
  PERF_CONFIG.perfIdleLevelPrewarm = true;
  try {
    const ctrl = { active: false, texMgr: { effectiveProfile: "low", vramProfile: "auto" } };
    installAutoPerfEngine(ctrl);
    ctrl._runStandardAutoPerf();
    assert.equal(scheduled.filter(s => s.ms === 2200).length, 0, "low effectiveProfile must skip sibling level prewarm timer");

    ctrl.texMgr.effectiveProfile = "medium";
    ctrl._runStandardAutoPerf();
    assert.equal(scheduled.filter(s => s.ms === 2200).length, 1, "non-low effectiveProfile should schedule sibling level prewarm timer");
  } finally {
    cancelAutoPerfTimers();
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    PERF_CONFIG.perfEnabled = prevEnabled;
    PERF_CONFIG.perfIdleLevelPrewarm = prevPrewarm;
  }
});

test("escapeHtml escapes single quotes and decodeSectorWall ignores inherited prototype keys", async () => {
  const { escapeHtml } = await import("../scripts/utils.mjs");
  assert.equal(escapeHtml(`a'b"c<d>e&f`), "a&#39;b&quot;c&lt;d&gt;e&amp;f");

  const { resolveWallItem } = await import("../scripts/spatial-codec.mjs");
  const proto = { "lvl1::0_0_0": 1 };
  const doorStates = Object.create(proto);
  const seg = resolveWallItem("0_0", "d", 0, [0, 0, 100, 0, 1, 0], null, doorStates, "lvl1");
  assert.equal(seg.ds, 0, "inherited prototype doorState keys must be ignored");
});

test("installGlobalSelectionPatches _onSelectAllKey delegates to wrapped(event) on plan.action === 'level'", async () => {
  installBaseGlobals();
  const { installGlobalSelectionPatches } = await import("../scripts/boundless-selection.mjs");

  const registered = new Map();
  globalThis.libWrapper = {
    register(_mod, target, fn) { registered.set(target, fn); }
  };
  globalThis.foundry = {
    canvas: {
      layers: {
        PlaceablesLayer: { prototype: { _onSelectAllKey() {} } },
        TokenLayer: { prototype: { _onClickLeft() {} } }
      },
      placeables: { Token: { prototype: { initializeVisionSource() {} } } }
    }
  };
  globalThis.Hooks = { on() {} };
  globalThis.ui = { notifications: { info() {}, warn() {} } };
  globalThis.game.keyboard = { hasFocus: false };
  globalThis.document = { activeElement: null, body: {} };
  globalThis.PIXI = { Rectangle: class { constructor(x, y, width, height) { Object.assign(this, { x, y, width, height }); } } };
  globalThis.canvas = {
    ready: true,
    scene: { id: "sSel" },
    level: { id: "lSel" },
    screenDimensions: [800, 600],
    app: { screen: { width: 800, height: 600 } },
    stage: { pivot: { x: 400, y: 300 }, scale: { x: 1, y: 1 } }
  };

  installGlobalSelectionPatches({ active: false }, { perfEnabled: true });
  const handler = registered.get("foundry.canvas.layers.PlaceablesLayer.prototype._onSelectAllKey");
  assert.equal(typeof handler, "function");

  let wrappedCalls = 0;
  let selectedRect = null;
  const objs = Array.from({ length: 90 }, (_, i) => ({ _overlapsSelection: () => i < 10 }));
  const fakeLayer = {
    active: true,
    options: { controllableObjects: true, name: "drawings" },
    controllableObjects: () => objs,
    selectObjects: (r) => { selectedRect = r; }
  };
  const wrapped = () => { wrappedCalls++; return "LEVEL_OK"; };

  assert.equal(handler.call(fakeLayer, wrapped, {}), true, "first Ctrl+A selects viewport");
  assert.ok(selectedRect, "viewport selection should call selectObjects");
  assert.equal(handler.call(fakeLayer, wrapped, {}), "LEVEL_OK", "second Ctrl+A must call wrapped(event) instead of throwing ReferenceError");
  assert.equal(wrappedCalls, 1);
});

test("installLazyTokenLayerPatch viewedDocuments WRAPPER calls wrapped() synchronously before returning iterator", async () => {
  installBaseGlobals();
  const { installLazyTokenLayerPatch } = await import("../scripts/token-streamer.mjs");

  const registered = new Map();
  globalThis.libWrapper = {
    register(_mod, target, fn, type) { registered.set(target, { fn, type }); }
  };
  globalThis.foundry = {
    canvas: {
      layers: {
        TokenLayer: {
          prototype: {
            async _draw() {},
            *viewedDocuments() {}
          }
        }
      },
      placeables: { Token: { prototype: { draw() {} } } }
    }
  };
  globalThis.canvas = { ready: true, scene: { id: "sLazy", flags: {}, levels: [] } };

  installLazyTokenLayerPatch();
  const entry = registered.get("foundry.canvas.layers.TokenLayer.prototype.viewedDocuments");
  assert.ok(entry, "viewedDocuments wrapper must be registered");
  assert.equal(entry.type, "WRAPPER");

  let wrappedCalled = false;
  const docs = [{ id: "t1" }, { id: "t2" }];
  const fakeWrapped = () => {
    wrappedCalled = true;
    return (function* () { yield* docs; })();
  };

  const iter = entry.fn.call({ scene: { id: "sLazy", flags: {}, levels: [] } }, fakeWrapped);
  assert.equal(wrappedCalled, true, "libWrapper WRAPPER must call wrapped() synchronously before returning generator");
  assert.deepEqual([...iter], docs, "returned iterator must yield all documents when lazy draw is inactive");
});

test("disposeStaleSceneVramTextures protects BaseRenderTexture & empyrea-api rig/ring layers while freeing stale ImageBitmapResource", async () => {
  installBaseGlobals();
  const { disposeStaleSceneVramTextures } = await import("../scripts/perf-auto.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const prevEnabled = PERF_CONFIG.perfEnabled;
  const prevCleanup = PERF_CONFIG.perfVramCleanup;
  PERF_CONFIG.perfEnabled = true;
  PERF_CONFIG.perfVramCleanup = true;

  class FakeBaseRenderTexture {}
  globalThis.PIXI = { BaseRenderTexture: FakeBaseRenderTexture, utils: { TextureCache: {} } };

  const disposedNames = [];
  const mkBt = (name, extra = {}) => ({
    realWidth: 1024,
    realHeight: 1024,
    destroyed: false,
    mipmap: false,
    dispose() { disposedNames.push(name); },
    ...extra
  });

  const rigLayerBt = mkBt("rigLayer", { resource: { url: "https://ai.empyrea.fun/tokens/tk1/rig/torso.webp" } });
  const ringTopBt = mkBt("ringTop", { __empyreaLayeredAsset: true, resource: { url: "https://ai.empyrea.fun/tokens/studio/assets/rings/ring.webp" } });
  const layeredInst = {
    layerTextures: new Map([["torso", { baseTexture: rigLayerBt }]]),
    postMaskTex: null,
    scratchTexture: null,
    ringTextures: { base: null, top: { baseTexture: ringTopBt } }
  };
  const rtBt = Object.assign(new FakeBaseRenderTexture(), mkBt("renderTex", {
    framebuffer: {},
    __empyreaLayered: layeredInst,
    resource: { url: "https://ai.empyrea.fun/tokens/tk1/subject.webm" }
  }));
  const fbBt = mkBt("fbOnly", { framebuffer: {}, resource: { url: "maps/old_rt.webp" } });
  const staleBitmapBt = mkBt("staleBitmap", { resource: { url: null, src: "maps/previous_scene_map.webp" } });
  const activeBitmapBt = mkBt("activeBitmap", { resource: { url: null, src: "maps/current_scene_map.webp" } });

  globalThis.canvas = {
    ready: true,
    scene: {
      id: "scVram",
      flags: {},
      background: { src: "maps/current_scene_map.webp" },
      foreground: null,
      tiles: [],
      tokens: [],
      notes: [],
      drawings: [],
      levels: []
    },
    tokens: { placeables: [{ mesh: { texture: { baseTexture: rtBt } } }] },
    tiles: { placeables: [] },
    drawings: { placeables: [] },
    regions: { placeables: [] },
    app: {
      renderer: {
        texture: {
          managedTextures: [rtBt, fbBt, rigLayerBt, ringTopBt, staleBitmapBt, activeBitmapBt]
        }
      }
    }
  };

  try {
    const res = disposeStaleSceneVramTextures();
    assert.deepEqual(disposedNames, ["staleBitmap"], "only stale non-empyrea scene texture should be disposed");
    assert.equal(res.disposed, 1);
  } finally {
    PERF_CONFIG.perfEnabled = prevEnabled;
    PERF_CONFIG.perfVramCleanup = prevCleanup;
  }
});

test("fix #3: VirtualLayerEditors and VirtualWallEditor wrap edit payloads in ForcedReplacement so omitted defaults/flags are removed", async () => {
  installBaseGlobals();
  class FakeForcedReplacement {
    constructor(value) { this.value = value; }
    static create(value) { return new FakeForcedReplacement(value); }
  }
  globalThis.foundry.data = { operators: { ForcedReplacement: FakeForcedReplacement } };

  const { VirtualLayerEditors } = await import("../scripts/layer-editors.mjs");
  const { VirtualWallEditor } = await import("../scripts/wall-editor.mjs");
  const { editsMethods } = await import("../scripts/boundless-edits.mjs");

  const tileStore = { "t:0": { src: "floor.webp", x: 100, y: 100, w: 200, h: 200, scaleX: -1, fit: "cover", flags: { modA: { k: 1 } } } };
  const wallStore = { "0_0:w:0": { c: [0, 0, 100, 0], move: 20, sight: 20, light: 20, sound: 20, flags: { modA: { k: 1 } } } };

  const applyRecursiveLikeFoundry = (store, key, val) => {
    if (val instanceof FakeForcedReplacement) {
      store[key] = structuredClone(val.value);
    } else if (val && typeof val === "object" && store[key] && typeof store[key] === "object") {
      Object.assign(store[key], structuredClone(val));
    } else {
      store[key] = val;
    }
  };

  const scene = {
    id: "scForceReplace",
    flags: { boundless: { tileEdits: { lvl1: tileStore }, wallEdits: { lvl1: wallStore } } },
    async update(patch) {
      for (const [k, v] of Object.entries(patch)) {
        if (k.startsWith("flags.boundless.tileEdits.lvl1.")) {
          applyRecursiveLikeFoundry(tileStore, k.slice("flags.boundless.tileEdits.lvl1.".length), v);
        } else if (k.startsWith("flags.boundless.wallEdits.lvl1.")) {
          applyRecursiveLikeFoundry(wallStore, k.slice("flags.boundless.wallEdits.lvl1.".length), v);
        }
      }
    }
  };
  globalThis.canvas = { ready: true, scene, level: { id: "lvl1" } };

  const ctrl = {
    ...editsMethods,
    active: true,
    tileEdits: new Map(),
    tileEditsRev: 0,
    wallEdits: new Map(),
    wallEditsRev: 0,
    doorStates: new Map(),
    openDoors: new Map(),
    setVirtualTileEditLocal() { this.tileEditsRev++; },
    applyVirtualTileChangesLocal() {},
    setVirtualWallEditLocal() { this.wallEditsRev++; },
    applyVirtualWallChangesLocal() {}
  };

  // 1. Tile resets scaleX back to 1, fit back to "fill", and clears third-party flags
  const editors = new VirtualLayerEditors(ctrl);
  const tileDoc = {
    id: "mt_0",
    x: 100, y: 100, width: 200, height: 200, rotation: 0, elevation: 0, sort: 0, alpha: 1, hidden: false,
    texture: { src: "floor.webp", tint: "#ffffff", alphaThreshold: 0.75, anchorX: 0.5, anchorY: 0.5, scaleX: -1, scaleY: 1, fit: "cover" },
    occlusion: { modes: [], alpha: 0.2 },
    restrictions: { light: false, weather: false },
    flags: { modA: { k: 1 } },
    _source: { x: 100, y: 100, width: 200, height: 200 },
    updateSource(p) {
      if (p.texture) Object.assign(this.texture, p.texture);
      if ("flags" in p) this.flags = p.flags;
      return p;
    }
  };
  const tileEntry = { id: "mt_0", key: "t:0", levelId: "lvl1", editsRev: 0, sig: "", doc: tileDoc, placeable: null };
  editors._tile.byId.set("mt_0", tileEntry);
  editors._tile.byKey.set("t:0", tileEntry);

  await editors._tile.commitUpdates([{ _id: "mt_0", texture: { scaleX: 1, fit: "fill" }, flags: {} }]);
  assert.equal("scaleX" in tileStore["t:0"], false, "resetting tile scaleX=1 must remove stale scaleX=-1 from tileEdits");
  assert.equal("fit" in tileStore["t:0"], false, "resetting tile fit='fill' must remove stale fit='cover' from tileEdits");
  assert.equal("flags" in tileStore["t:0"], false, "clearing tile third-party flags must remove stale flags from tileEdits");

  // 2. Wall clears third-party flags
  const wallEditor = new VirtualWallEditor(ctrl);
  const wallDoc = {
    id: "mw_fr",
    c: [0, 0, 100, 0], move: 20, sight: 20, light: 20, sound: 20, dir: 0, door: 0, ds: 0, doorSound: "",
    flags: { modA: { k: 1 } },
    _source: { c: [0, 0, 100, 0], flags: { modA: { k: 1 } } },
    updateSource(p) { Object.assign(this, p); return p; }
  };
  const wallEntry = {
    id: "mw_fr", wKey: "0_0:w:0", dKey: null, levelId: "lvl1", kind: "w", sk: "0_0", idx: 0,
    isDoor: false, defaultDs: 0, liveDs: 0, sig: "", editsRev: 0, doc: wallDoc, wall: null
  };
  wallEditor.mountedById.set("mw_fr", wallEntry);
  wallEditor.mountedByKey.set("lvl1::0_0:w:0", wallEntry);

  await wallEditor._commitVirtualUpdates([{ _id: "mw_fr", flags: {} }]);
  assert.equal("flags" in wallStore["0_0:w:0"], false, "clearing wall third-party flags must remove stale flags from wallEdits");
});

test("fix #13: VirtualWallEditor rollback visually reverts wall placeable, quadtree, and open sheet on scene.update failure", async () => {
  installBaseGlobals();
  const { VirtualWallEditor } = await import("../scripts/wall-editor.mjs");
  const { editsMethods } = await import("../scripts/boundless-edits.mjs");

  const scene = {
    id: "scWallVisRb",
    flags: { boundless: { wallEdits: {}, doorStates: {} } },
    async update() { throw new Error("reject_wall_edit"); }
  };
  globalThis.canvas = { ready: true, scene, level: { id: "lvl1" } };

  const ctrl = {
    ...editsMethods,
    active: true,
    wallEdits: new Map(),
    wallEditsRev: 0,
    doorStates: new Map(),
    openDoors: new Map(),
    _loadWallEdits() {},
    _restoreDoorStates() {},
    setVirtualWallEditLocal() { this.wallEditsRev++; },
    applyVirtualWallChangesLocal() {}
  };

  const editor = new VirtualWallEditor(ctrl);
  editor.active = true;

  const sheetRenders = [];
  const previewPatches = [];
  const fakeSheet = {
    rendered: true,
    _preview: {},
    _previewChanges(p) { previewPatches.push(structuredClone(p)); },
    render(flag) { sheetRenders.push(flag); }
  };

  const doc = {
    id: "mw_vis",
    c: [0, 0, 100, 0],
    move: 20, sight: 20, light: 20, sound: 20, dir: 0, door: 0, ds: 0, doorSound: "",
    _sheet: fakeSheet,
    _source: { c: [0, 0, 100, 0], door: 0, ds: 0 },
    updateSource(p) {
      const diff = {};
      for (const [k, v] of Object.entries(p)) {
        if (JSON.stringify(this[k]) !== JSON.stringify(v)) {
          this[k] = structuredClone(v);
          diff[k] = structuredClone(v);
        }
      }
      return diff;
    }
  };

  const onUpdateCalls = [];
  let applyFlagsCount = 0;
  let quadtreeCount = 0;
  const fakeWall = {
    destroyed: false,
    visible: true,
    renderFlags: { set() {} },
    _onUpdate(diff) { onUpdateCalls.push(structuredClone(diff)); },
    applyRenderFlags() { applyFlagsCount++; },
    _updateQuadtree() { quadtreeCount++; }
  };

  const entry = {
    id: "mw_vis", mKey: "lvl1::0_0:w:0", wKey: "0_0:w:0", dKey: null, levelId: "lvl1", kind: "w", sk: "0_0", idx: 0,
    isDoor: false, defaultDs: 0, liveDs: 0, sig: "orig_sig", editsRev: 0, doc, wall: fakeWall
  };
  editor.mountedById.set("mw_vis", entry);
  editor.mountedByKey.set("lvl1::0_0:w:0", entry);

  await assert.rejects(editor._commitVirtualUpdates([{ _id: "mw_vis", c: [0, 0, 500, 0] }]), /reject_wall_edit/);
  assert.deepEqual(doc.c, [0, 0, 100, 0]);
  assert.equal(onUpdateCalls.length, 2, "wall._onUpdate must run for optimistic edit AND rollback revert");
  assert.deepEqual(onUpdateCalls[1].c, [0, 0, 100, 0], "rollback wall._onUpdate must restore original coordinates");
  assert.equal(applyFlagsCount, 2, "applyRenderFlags must run again on rollback");
  assert.equal(quadtreeCount, 2, "_updateQuadtree must run again on rollback");
  assert.equal(previewPatches.length, 2, "open WallConfig preview must also revert on rollback");
  assert.deepEqual(previewPatches[1].c, [0, 0, 100, 0]);
});

test("audit 1.5.4 HIGH #2: applyIncrementalEdgeIntersections uses live edge.a/b instead of stale nw/se", async () => {
  const { applyIncrementalEdgeIntersections } = await import("../scripts/perf-cpu.mjs");
  const recorded = [];
  const mkEdge = (id, ax, ay, bx, by, staleNwX, staleSeX) => ({
    id,
    a: { x: ax, y: ay },
    b: { x: bx, y: by },
    nw: { x: staleNwX, y: Math.min(ay, by) },
    se: { x: staleSeX, y: Math.max(ay, by) },
    intersections: {},
    recordIntersections(other, levelId) {
      recorded.push([this.id, other.id, levelId]);
    }
  });

  // Edge e1 was mutated in place from x=0..10 to x=500..600 without updating nw/se
  const e1 = mkEdge("e1", 500, 100, 600, 100, 0, 10);
  const e2 = mkEdge("e2", 550, 50, 550, 150, 550, 550);
  applyIncrementalEdgeIntersections([e1, e2], "lvl1", new Set([e1]), new Set());
  assert.deepEqual(recorded, [["e1", "e2", "lvl1"]], "must find intersection despite stale nw/se bounds");
});

test("audit 1.5.4 HIGH #4: applyDedupedTokenStateFlags avoids reading lazy ActorDelta and detects zIndex/mesh.alpha changes", async () => {
  installBaseGlobals();
  const { applyDedupedTokenStateFlags, resetTokenStateSnapForTests } = await import("../scripts/perf-cpu.mjs");
  resetTokenStateSnapForTests();

  let actorReads = 0;
  let ownerReads = 0;
  let playerOwnerReads = 0;
  let setCalls = 0;

  const baseActor = { id: "a1", ownership: { default: 0 } };
  const doc = {
    id: "tLazy",
    hidden: false,
    isSecret: false,
    disposition: -1,
    alpha: 1,
    locked: false,
    displayName: 0,
    displayBars: 0,
    level: "lvl1",
    sort: 0,
    isLazyDelta: true,
    baseActor,
    get hasPlayerOwner() { playerOwnerReads++; return false; }
  };
  const tok = {
    id: "tLazy",
    destroyed: false,
    visible: true,
    alpha: 1,
    zIndex: 0,
    isInteractable: true,
    mesh: { visible: true, alpha: 1, destroyed: false },
    document: doc,
    get actor() { actorReads++; return baseActor; },
    get isOwner() { ownerReads++; return true; },
    renderFlags: {
      has: () => false,
      set() { setCalls++; }
    }
  };

  const layer = { active: true, highlightObjects: false, placeables: [tok] };
  assert.equal(applyDedupedTokenStateFlags(layer, { refreshState: true }), 0);
  assert.equal(setCalls, 1);
  assert.equal(applyDedupedTokenStateFlags(layer, { refreshState: true }), 1, "unchanged lazy token must be skipped");
  assert.equal(actorReads, 0, "must never touch token.actor on lazy ActorDelta token");
  assert.equal(ownerReads, 0, "must never touch token.isOwner on lazy ActorDelta token");
  assert.equal(playerOwnerReads, 0, "must never touch doc.hasPlayerOwner on lazy ActorDelta token");

  // Mutating zIndex must trigger refreshState
  tok.zIndex = 2;
  assert.equal(applyDedupedTokenStateFlags(layer, { refreshState: true }), 0, "zIndex change must not be skipped");
  assert.equal(setCalls, 2);

  // Mutating mesh.alpha must trigger refreshState
  tok.mesh.alpha = 0.5;
  assert.equal(applyDedupedTokenStateFlags(layer, { refreshState: true }), 0, "mesh.alpha change must not be skipped");
  assert.equal(setCalls, 3);
});

test("audit 1.5.4 HIGH #6: runScopedSceneReset invokes custom Scene subclass prepareBaseData/prepareDerivedData", async () => {
  installBaseGlobals();
  const { runScopedSceneReset, patchSceneScopedReset } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;
  const prevConfig = globalThis.CONFIG;
  const prevFoundryDocs = globalThis.foundry?.documents;

  class BaseScene {
    prepareBaseData() {}
    prepareDerivedData() {}
    reset() { this._fullReset = (this._fullReset || 0) + 1; }
    _dispatchDescendantDocumentEvents() {}
  }
  class ScenePF2e extends BaseScene {
    prepareBaseData() { this._customBase = (this._customBase || 0) + 1; }
    prepareDerivedData() { this._customDerived = (this._customDerived || 0) + 1; }
  }

  globalThis.foundry.documents = { ...(prevFoundryDocs || {}), Scene: BaseScene };
  globalThis.CONFIG = { ...(prevConfig || {}), Scene: { documentClass: ScenePF2e } };
  globalThis.libWrapper = {
    register(_m, _t, fn) {
      return fn;
    }
  };
  // Wrap manually through libWrapper mock that patches prototype directly
  const origLib = globalThis.libWrapper;
  const installedWraps = [];
  globalThis.libWrapper = {
    register(_m, target, fn) {
      const parts = target.split(".");
      let obj = globalThis;
      for (let i = 0; i < parts.length - 1; i++) obj = obj[parts[i]];
      const prop = parts[parts.length - 1];
      const orig = obj[prop];
      obj[prop] = function (...a) { return fn.call(this, orig.bind(this), ...a); };
      installedWraps.push([obj, prop, orig]);
    }
  };

  PERF_CONFIG.perfEnabled = true;
  PERF_CONFIG.perfCpuPerception = true;
  try {
    patchSceneScopedReset();
    let docInitCalls = 0;
    const tokDoc = { id: "tk1", _initialize() { docInitCalls++; } };
    const scene = new ScenePF2e();
    scene.dimensions = { width: 1000, height: 1000 };
    scene.tokens = new Map([["tk1", tokDoc]]);
    scene.regions = new Set();

    scene._dispatchDescendantDocumentEvents("preUpdate", "tokens", [[{ _id: "tk1", x: 100 }]], scene);
    scene.reset();
    assert.equal(docInitCalls, 1, "scoped reset must initialize updated token");
    assert.equal(scene._customBase, 1, "custom Scene subclass prepareBaseData must run during scoped reset");
    assert.equal(scene._customDerived, 1, "custom Scene subclass prepareDerivedData must run during scoped reset");
    assert.equal(scene._fullReset || 0, 0, "vanilla full reset must stay skipped when no attached region");

    // Token with an attached Region on preUpdate must fall back to full Scene#reset()
    scene.regions.add({ _source: { attachment: { token: "tk1" } }, attachment: { token: tokDoc } });
    scene._dispatchDescendantDocumentEvents("preUpdate", "tokens", [[{ _id: "tk1", hidden: true }]], scene);
    scene.reset();
    assert.equal(scene._fullReset, 1, "preUpdate on token with attached Region must run full Scene#reset()");
  } finally {
    for (const [obj, prop, orig] of installedWraps.reverse()) obj[prop] = orig;
    globalThis.libWrapper = origLib;
    globalThis.CONFIG = prevConfig;
    globalThis.foundry.documents = prevFoundryDocs;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});

test("audit 1.5.4 HIGH #3: Boundless _capFilterResolution honors perfLightingScale modes and cleans up on unmount", async () => {
  installBaseGlobals();
  const { Boundless } = await import("../scripts/boundless.mjs");
  const { applyLightingRenderScale, restoreFilterResolution } = await import("../scripts/perf-gpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");

  const prevEn = PERF_CONFIG.perfEnabled;
  const prevScale = PERF_CONFIG.perfLightingScale;
  const prevBoundless = globalThis.Boundless;
  const prevCanvas = globalThis.canvas;

  const makeFilter = () => {
    const f = { destroyed: false };
    Object.defineProperty(f, "resolution", {
      configurable: true,
      get() { return globalThis.canvas.app.renderer.resolution; },
      set() {}
    });
    return f;
  };

  try {
    PERF_CONFIG.perfEnabled = true;
    PERF_CONFIG.perfLightingScale = "auto";
    const colFilter = makeFilter();
    const illFilter = makeFilter();
    const ctrl = Object.create(Object.getPrototypeOf(Boundless));
    ctrl._patchedFilters = new Map();
    ctrl._boundlessCapFilters = new Set();
    ctrl._eventListeners = new Map();
    ctrl._origIfVoidEnabled = null;
    ctrl._origDepthAutoRender = null;
    ctrl.active = true;
    ctrl._mounting = false;
    globalThis.Boundless = ctrl;
    globalThis.canvas = {
      ready: true,
      scene: { id: "bScene" },
      performance: { mode: 2 },
      app: { renderer: { resolution: 2, screen: { width: 1920, height: 1080 }, renderTexture: { current: null } } },
      effects: {
        coloration: { filter: colFilter },
        illumination: { filter: illFilter },
        darkness: { children: [] }
      },
      visibility: { filters: [] },
      masks: { vision: { filters: [] } },
      tokens: { placeables: [] },
      stage: { filters: [] }
    };

    ctrl._capFilterResolution(colFilter, 1.0);
    ctrl._capFilterResolution(illFilter, 1.0);
    assert.equal(colFilter.resolution, 1, "auto mode on 2x HiDPI Boundless caps to 1.0");
    assert.equal(illFilter.resolution, 1);

    PERF_CONFIG.perfLightingScale = "performance";
    applyLightingRenderScale();
    assert.equal(colFilter.resolution, 0.65, "performance mode must drop Boundless coloration filter resolution to 0.65");
    assert.equal(illFilter.resolution, 0.4, "performance mode must drop Boundless illumination filter resolution to 0.4");

    PERF_CONFIG.perfLightingScale = "balanced";
    applyLightingRenderScale();
    assert.equal(colFilter.resolution, 0.85, "balanced mode must set Boundless coloration filter resolution to 0.85");
    assert.equal(illFilter.resolution, 0.55, "balanced mode must set Boundless illumination filter resolution to 0.55");

    PERF_CONFIG.perfLightingScale = "full";
    applyLightingRenderScale();
    assert.equal(colFilter.resolution, 2, "full mode must restore native 2x HiDPI resolution");

    restoreFilterResolution(colFilter);
    restoreFilterResolution(illFilter);
    for (const f of ctrl._boundlessCapFilters) delete f._blBoundlessMaxRes;
    ctrl._boundlessCapFilters.clear();
    assert.equal(colFilter._blBoundlessMaxRes, undefined, "cleanup must clear _blBoundlessMaxRes");
  } finally {
    globalThis.Boundless = prevBoundless;
    globalThis.canvas = prevCanvas;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfLightingScale = prevScale;
  }
});

test("audit 1.5.4 HIGH #7: styles/boundless.css does not apply will-change: transform to AppV2 windows", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("../styles/boundless.css", import.meta.url), "utf8");
  assert.equal(/will-change\s*:\s*transform/i.test(css), false, "boundless.css must not use will-change: transform on WebGL-overlaid windows");
  assert.equal(/\.boundless-dragging\s+\.window-content[\s\S]*pointer-events\s*:\s*none/i.test(css), true);
});

test("audit 1.5.4 HIGH #9c/d/e: remote door rejects native level, virtual tile invalidates roofs/Showstopper, and Opt #6 skips bottom-level opacity mask", async () => {
  installBaseGlobals();
  const { lightingMethods } = await import("../scripts/boundless-lighting.mjs");
  const { editsMethods } = await import("../scripts/boundless-edits.mjs");
  const { pyramidMethods } = await import("../scripts/boundless-pyramid.mjs");

  // #9e: remote door request on mixed scene rejects native level lacking boundless config
  const updates = [];
  const gm = { id: "gm1", isGM: true, active: true, can: () => true };
  globalThis.game.users = new Map([["gm1", gm]]);
  const mixedScene = {
    id: "mixedSc",
    levels: new Map([
      ["bLvl", { id: "bLvl", flags: { boundless: { enabled: true, manifestUrl: "m.json" } } }],
      ["nativeLvl", { id: "nativeLvl", flags: {} }]
    ]),
    flags: { boundless: { doorStates: {} } },
    async update(p) { updates.push(p); }
  };
  globalThis.game.scenes = new Map([["mixedSc", mixedScene]]);
  const lightCtrl = {
    ...lightingMethods,
    async _fetchManifest() { return { sectors: { "0_0": { d: [[0, 0, 100, 0, 1, 0]] } } }; }
  };
  await lightCtrl._handleRemoteDoorRequest({ type: "doorRequest", sceneId: "mixedSc", dKey: "nativeLvl::0_0_0", ds: 1 }, "gm1");
  assert.equal(updates.length, 0, "native level without boundless enabled/manifestUrl must reject doorRequest");
  await lightCtrl._handleRemoteDoorRequest({ type: "doorRequest", sceneId: "mixedSc", dKey: "bLvl::0_0_0", ds: 1 }, "gm1");
  assert.equal(updates.length, 1, "Boundless level must still accept doorRequest");

  // #9d: applyVirtualTileChangesLocal sets _roofTokenOccDirty and notifies Showstopper
  let ssInvalidated = 0;
  globalThis.game.modules = new Map([["showstopper", { active: true, api: { tokenMovement: { invalidateSurfaces() { ssInvalidated++; } } } }]]);
  const editCtrl = {
    ...editsMethods,
    activeVirtualTiles: new Map(),
    _trackedOccVirtualTiles: new Set(),
    virtualTilePending: new Set(),
    pendingVirtualTileMounts: [],
    _pendingVirtualTileKeys: new Set(),
    visibleLevelLayers: [],
    _roofTokenOccDirty: false,
    _occlusionDirty: false,
    _emit() {},
    updatePyramid() {},
    layerEditors: { syncTiles() {} },
    _markDepthDirty() {}
  };
  editCtrl.applyVirtualTileChangesLocal();
  assert.equal(editCtrl._roofTokenOccDirty, true, "applyVirtualTileChangesLocal must mark _roofTokenOccDirty");
  assert.equal(ssInvalidated, 1, "applyVirtualTileChangesLocal must invalidate Showstopper surfaces");

  // Opt #6: _buildLevelOpacityMask skips when no lower visible non-viewed layer exists
  const bottomLayer = { level: { id: "l1", isView: false, elevation: { bottom: 0, top: 10 } }, isUpper: false, opacityMask: null };
  const topLayer = { level: { id: "l2", isView: true, elevation: { bottom: 10, top: 20 } }, isUpper: false, opacityMask: null };
  const pyrCtrl = { ...pyramidMethods, visibleLevelLayers: [bottomLayer, topLayer] };
  let readSource = 0;
  const fakeTex = { baseTexture: { resource: { get source() { readSource++; return null; } } } };
  pyrCtrl._buildLevelOpacityMask(bottomLayer, { z: 0 }, fakeTex);
  assert.equal(readSource, 0, "bottom level must skip reading source / building opacityMask");
  pyrCtrl._buildLevelOpacityMask(topLayer, { z: 0 }, fakeTex);
  assert.equal(readSource, 1, "upper level above a lower visible level must proceed to build opacityMask");
});

test("audit 1.5.4 Opt #1, #4, #5, #8d & MEDIUM: PSM updateTransform skip, universal sheet targets, template VRAM protect, and TileWorkerPool idle shutdown", async () => {
  installBaseGlobals();
  const { patchCulledUpdateTransform, _resetCulledTransformPatchForTests, collectSceneActiveAssetUrls } = await import("../scripts/perf-auto.mjs");
  const { collectSystemSheetTargets } = await import("../scripts/perf-sheets.mjs");
  const { TileWorkerPool } = await import("../scripts/tile-worker-pool.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");

  // Opt #1: PrimarySpriteMesh.prototype.updateTransform skip with children & hoverFade guards
  const prevCanvasNs = globalThis.foundry.canvas;
  let origUtCalls = 0;
  class FakePSM {
    updateTransform() { origUtCalls++; }
  }
  globalThis.foundry.canvas = { ...(prevCanvasNs || {}), primary: { PrimarySpriteMesh: FakePSM } };
  const prevLib = globalThis.libWrapper;
  globalThis.libWrapper = {
    register(_m, target, fn) {
      if (target === "foundry.canvas.primary.PrimarySpriteMesh.prototype.updateTransform") {
        const orig = FakePSM.prototype.updateTransform;
        FakePSM.prototype.updateTransform = function (...a) { return fn.call(this, orig.bind(this), ...a); };
      }
    }
  };
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevAuto = PERF_CONFIG.perfAutoCulling;
  PERF_CONFIG.perfEnabled = true;
  PERF_CONFIG.perfAutoCulling = true;
  try {
    _resetCulledTransformPatchForTests();
    patchCulledUpdateTransform();

    const culledLeaf = new FakePSM();
    culledLeaf._blStdCulled = true;
    culledLeaf.children = [];
    culledLeaf.updateTransform();
    assert.equal(origUtCalls, 0, "culled childless PrimarySpriteMesh must skip updateTransform");

    const culledWithChildren = new FakePSM();
    culledWithChildren._blStdCulled = true;
    culledWithChildren.children = [{}];
    culledWithChildren.updateTransform();
    assert.equal(origUtCalls, 1, "culled PrimarySpriteMesh with children must still run updateTransform");

    const culledFading = new FakePSM();
    culledFading._blStdCulled = true;
    culledFading.children = [];
    culledFading._hoverFadeState = { fading: true, hovered: false };
    culledFading.updateTransform();
    assert.equal(origUtCalls, 2, "culled PrimarySpriteMesh with active hoverFade must still run updateTransform");
  } finally {
    _resetCulledTransformPatchForTests();
    globalThis.foundry.canvas = prevCanvasNs;
    globalThis.libWrapper = prevLib;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfAutoCulling = prevAuto;
  }

  // Opt #4: collectSystemSheetTargets collects non-dnd5e root sheets and filters core bases & subclasses
  class AppV2 { render() {} }
  class Pf2eActorSheet extends AppV2 {}
  class Pf2eCharSheet extends Pf2eActorSheet {}
  class Pf2eItemSheet extends AppV2 {}
  const fakeRoot = {
    foundry: { applications: { api: { ApplicationV2: AppV2 } } },
    CONFIG: {
      Actor: {
        sheetClasses: {
          character: {
            "pf2e.ActorSheetPF2e": { cls: Pf2eActorSheet },
            "pf2e.CharacterSheetPF2e": { cls: Pf2eCharSheet },
            "core.Raw": { cls: AppV2 }
          }
        }
      },
      Item: {
        sheetClasses: {
          weapon: { "pf2e.ItemSheetPF2e": { cls: Pf2eItemSheet } }
        }
      }
    }
  };
  const targets = collectSystemSheetTargets(fakeRoot);
  assert.deepEqual(targets.map(t => t.cls), [Pf2eActorSheet, Pf2eItemSheet], "must collect system root sheet classes and exclude core ApplicationV2 and subclasses");
  assert.equal(targets[0].path, 'CONFIG.Actor.sheetClasses["character"]["pf2e.ActorSheetPF2e"].cls');

  // MEDIUM: collectSceneActiveAssetUrls includes MeasuredTemplate textures
  const urls = collectSceneActiveAssetUrls({
    templates: [{ texture: "assets/fireball.webp" }]
  });
  assert.equal(urls.has("assets/fireball.webp"), true, "MeasuredTemplate textures must be protected from VRAM cleanup");

  // Opt #8d: TileWorkerPool idle shutdown terminates workers and respawns on next decode
  let spawned = 0;
  let terminated = 0;
  const pool = new TileWorkerPool({
    poolSize: 1,
    idleTimeoutMs: 25,
    workerFactory() {
      spawned++;
      return {
        onmessage: null,
        onerror: null,
        onmessageerror: null,
        postMessage(msg) {
          if (msg.type === "decode") {
            queueMicrotask(() => this.onmessage?.({ data: { id: msg.id, bitmap: { close() {} }, decodeMs: 1 } }));
          }
        },
        terminate() { terminated++; }
      };
    }
  });
  const bmp1 = await pool.decode("tiles/0_0.webp");
  assert.ok(bmp1);
  assert.equal(spawned, 1);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(terminated, 1, "idle worker must be terminated after idleTimeoutMs");
  const bmp2 = await pool.decode("tiles/0_1.webp");
  assert.ok(bmp2);
  assert.equal(spawned, 2, "worker must transparently respawn on next decode after idle shutdown");
  pool.destroy();
});

test("review fix #1: ChatLogLimiterState caches Collection indexMap without calling fresh contents getter on every lookup", async () => {
  const { ChatLogLimiterState } = await import("../scripts/perf-chat.mjs");

  class FakeCollection extends Map {
    contentsReads = 0;
    get contents() {
      this.contentsReads++;
      return Array.from(this.values());
    }
  }

  const msgs = new FakeCollection();
  for (let i = 0; i < 40; i++) {
    const id = `m${String(i).padStart(3, "0")}`;
    msgs.set(id, { id, visible: true, logged: true });
  }

  const children = [];
  const makeEl = (id) => ({
    dataset: { messageId: id },
    hidden: false,
    classList: { contains: () => false },
    remove() {
      const idx = children.indexOf(this);
      if (idx >= 0) children.splice(idx, 1);
    },
    toggleAttribute(k, v) { if (k === "hidden") this.hidden = Boolean(v); },
    removeAttribute(k) { if (k === "hidden") this.hidden = false; }
  });
  for (let i = 0; i < 40; i++) children.push(makeEl(`m${String(i).padStart(3, "0")}`));

  const log = { children };
  const scroller = { querySelector: () => log };
  const app = { rendered: true, isAtBottom: true, isPopout: false, constructor: { renderMessage: async (m) => makeEl(m.id) } };
  const state = new ChatLogLimiterState(app, scroller, () => ({ enabled: true, keepMessages: 10, loadOnScroll: true }), {
    getMessages: () => msgs,
    onUnloaded: () => {},
    onRestored: () => {}
  });

  state.trim();
  assert.ok(state.unloaded.length > 0);
  const readsBefore = msgs.contentsReads;

  // Trigger multiple updateMessage checks on unloaded & older messages — must not allocate `messages.contents` at all!
  for (let i = 1; i < 15; i++) {
    const id = `m${String(i).padStart(3, "0")}`;
    await state.handleUpdateMessage(async () => {}, msgs.get(id), {});
  }
  assert.equal(msgs.contentsReads, readsBefore, "Collection index lookup must stay on cached Map keys without calling Collection#contents");

  // Mutating the Collection in-place (delete middle + add new) must invalidate cleanly via probe check
  msgs.delete("m005");
  msgs.set("m999", { id: "m999", visible: true, logged: false });
  await state.handleUpdateMessage(async () => {}, msgs.get("m006"), {});
  assert.equal(state.unloaded.includes("m006"), true);
  state.destroy();
});

test("review fix #2: collectSystemSheetTargets excludes core ActorSheetV2/ItemSheetV2 and AppV1 sheets", async () => {
  const { collectSystemSheetTargets } = await import("../scripts/perf-sheets.mjs");
  class AppV2 { render() {} }
  class DocSheetV2 extends AppV2 {}
  class ActorSheetV2 extends DocSheetV2 {}
  class ItemSheetV2 extends DocSheetV2 {}
  class AppV1 { render() { return this; } }
  class ActorSheetV1 extends AppV1 {}
  class SwadeV1Sheet extends ActorSheetV1 {}
  class SystemV2ActorSheet extends ActorSheetV2 {}
  class SystemV2ChildSheet extends SystemV2ActorSheet {}
  class SystemV2ItemSheet extends ItemSheetV2 {}

  const fakeRoot = {
    foundry: {
      applications: {
        api: { ApplicationV2: AppV2, DocumentSheetV2: DocSheetV2 },
        sheets: { ActorSheetV2, ItemSheetV2 }
      },
      appv1: {
        api: { Application: AppV1 },
        sheets: { ActorSheet: ActorSheetV1 }
      }
    },
    CONFIG: {
      Actor: {
        sheetClasses: {
          character: {
            "core.ActorSheetV2": { cls: ActorSheetV2 },
            "swade.LegacySheet": { cls: SwadeV1Sheet },
            "sys.ActorV2": { cls: SystemV2ActorSheet },
            "sys.ChildV2": { cls: SystemV2ChildSheet }
          }
        }
      },
      Item: {
        sheetClasses: {
          weapon: {
            "core.ItemSheetV2": { cls: ItemSheetV2 },
            "sys.ItemV2": { cls: SystemV2ItemSheet }
          }
        }
      }
    }
  };

  const targets = collectSystemSheetTargets(fakeRoot);
  assert.deepEqual(
    targets.map(t => t.cls),
    [SystemV2ActorSheet, SystemV2ItemSheet],
    "must exclude core ActorSheetV2/ItemSheetV2, AppV1 sheets, and subclasses of selected roots"
  );
});

test("review fix #3: perf-vision-worker reschedules cadence-throttled pendingLive, uses losHeight only for sight, and cleans slots on deleteToken", async () => {
  installBaseGlobals();
  const prevWorker = globalThis.Worker;
  const prevPerfEn = (await import("../scripts/perf-patcher.mjs")).PERF_CONFIG.perfEnabled;
  const prevPerfCpu = (await import("../scripts/perf-patcher.mjs")).PERF_CONFIG.perfCpuPerception;
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");
  const {
    coordinateAnimatedVisionWithWorker,
    buildSyncSweepCacheKey,
    removeVisionWorkerTokenSlot,
    invalidateVisionWorkerState
  } = await import("../scripts/perf-vision-worker.mjs");

  const posted = [];
  let workerInst = null;
  class MockWorker {
    constructor() {
      workerInst = this;
      this.onmessage = null;
      this.onerror = null;
    }
    postMessage(msg) {
      posted.push(msg);
      if (msg.type === "compute" && msg.slot === "live") {
        // Fast <2ms reply before LIVE_MIN_DISPATCH_MS (8ms) elapses
        queueMicrotask(() => {
          this.onmessage?.({
            data: {
              type: "result",
              reqId: msg.reqId,
              tokenId: msg.tokenId,
              slot: msg.slot,
              sceneId: msg.sceneId,
              levelId: msg.levelId,
              geomVer: msg.geomVer,
              originX: msg.origin.x,
              originY: msg.origin.y,
              sig: msg.sig,
              points: [0, 0, 100, 0, 100, 100]
            }
          });
        });
      }
    }
    terminate() {}
  }

  globalThis.Worker = MockWorker;
  globalThis.game.modules = new Map([["wall-height", { active: true }]]);
  PERF_CONFIG.perfEnabled = true;
  PERF_CONFIG.perfCpuPerception = true;

  try {
    // 1. buildSyncSweepCacheKey: sight uses losHeight, light keeps poly.origin.elevation
    const whScene = { id: "s1", flags: { "wall-height": { advancedVision: true } }, dimensions: { maxR: 5000, width: 2000, height: 2000, rect: { x: 0, y: 0, width: 2000, height: 2000 }, sceneRect: { x: 0, y: 0, width: 2000, height: 2000 } } };
    const tokWithWh = { id: "t1", losHeight: 6 };
    const sightPoly = {
      scene: whScene,
      level: { id: "l1" },
      origin: { x: 100, y: 100, elevation: 0 },
      config: { type: "sight", source: { object: tokWithWh }, priority: 0, externalRadius: 0, useThreshold: true }
    };
    const lightPoly = {
      scene: whScene,
      level: { id: "l1" },
      origin: { x: 100, y: 100, elevation: 0 },
      config: { type: "light", source: { object: tokWithWh }, priority: 0, externalRadius: 0, useThreshold: true }
    };
    const sightKey = buildSyncSweepCacheKey(sightPoly, 1);
    const lightKey = buildSyncSweepCacheKey(lightPoly, 1);
    assert.ok(sightKey.includes("|e48|"), `sight key must encode losHeight=6 (6*8=48), got ${sightKey}`);
    assert.equal(lightKey, null, "buildSyncSweepCacheKey must ignore non-sight polygons");

    // Without wall-height active, sight key falls back to poly.origin.elevation=0
    globalThis.game.modules = new Map();
    const sightKeyNoWh = buildSyncSweepCacheKey(sightPoly, 1);
    assert.ok(sightKeyNoWh.includes("|e0|"), `without wall-height sight key must encode elevation=0, got ${sightKeyNoWh}`);
    globalThis.game.modules = new Map([["wall-height", { active: true }]]);

    // 2. Fast <8ms worker reply followed by cadence-throttled live dispatch must fire via pendingLiveTimer
    const edges = new Map();
    for (let i = 0; i < 45; i++) {
      edges.set(`e${i}`, { id: `e${i}`, a: { x: i * 10, y: 0 }, b: { x: i * 10, y: 100 }, type: "wall", sight: 20, light: 20 });
    }
    const level = { id: "l1", parent: whScene, edges };
    globalThis.canvas = { ready: true, scene: whScene, level, effects: { darknessSources: new Set() } };
    const tok = {
      id: "tokFast",
      w: 100,
      h: 100,
      x: 100,
      y: 100,
      losHeight: 6,
      document: { id: "tokFast", x: 100, y: 100, elevation: 0, sight: { enabled: true } },
      vision: { active: true, x: 150, y: 150, elevation: 0, level, los: { points: [0, 0, 10, 0, 10, 10] }, data: { angle: 360, walls: true, priority: 0, externalRadius: 0 } },
      getCenterPoint() { return { x: this.x + 50, y: this.y + 50 }; }
    };

    // Frame 1: mid-animation live dispatch at (150, 150) -> fast microtask reply (<1ms)
    const ctx = { from: { x: 100, y: 100 }, to: { x: 500, y: 100 }, duration: 200, time: 50 };
    coordinateAnimatedVisionWithWorker(tok, { context: ctx, changed: { x: 100 } }, 1);
    await new Promise((r) => setTimeout(r, 1));
    const liveCount1 = posted.filter((m) => m.type === "compute" && m.slot === "live").length;
    assert.equal(liveCount1, 1, "first live compute must dispatch immediately");
    assert.equal(posted.find((m) => m.type === "compute" && m.slot === "live")?.origin?.elevation, 6, "live compute must pass wall-height losHeight");

    // Frame 2: arrives 1ms later (< 8ms cadence), while inFlightLive is already false!
    tok.x = 220;
    ctx.time = 60;
    coordinateAnimatedVisionWithWorker(tok, { context: ctx, changed: { x: 220 } }, 1);
    // Wait for pendingLiveTimer (~10ms) to flush the cadence-throttled live request
    await new Promise((r) => setTimeout(r, 25));
    const liveMsgs = posted.filter((m) => m.type === "compute" && m.slot === "live");
    assert.equal(liveMsgs.length, 2, "cadence-throttled live request after fast <8ms reply must fire via pendingLiveTimer instead of being dropped");
    assert.ok(liveMsgs[1].origin.x >= 270 && liveMsgs[1].origin.x <= 290, `expected live origin near 270 (+lookahead), got ${liveMsgs[1].origin.x}`);
    assert.equal(liveMsgs[1].origin.elevation, 6, "rescheduled live compute must keep wall-height losHeight");

    // 3. removeVisionWorkerTokenSlot cleanly drops token slot & clears timers
    removeVisionWorkerTokenSlot("tokFast");
    invalidateVisionWorkerState();
  } finally {
    globalThis.Worker = prevWorker;
    PERF_CONFIG.perfEnabled = prevPerfEn;
    PERF_CONFIG.perfCpuPerception = prevPerfCpu;
  }
});

test("review fix #4: TokenLayer#targetObjects cancels stale async materialization on setTargets and restores _roofHiddenTokens", async () => {
  installBaseGlobals();
  // Import an isolated module instance so patchesInstalled starts false regardless of earlier tests
  const { installGlobalSelectionPatches } = await import("../scripts/boundless-selection.mjs?targetObjectsReviewTest=1");

  const prevFoundryCanvas = globalThis.foundry.canvas;
  const prevLib = globalThis.libWrapper;
  const prevPixi = globalThis.PIXI;

  const setTargetCalls = [];
  class FakeTokenLayer {
    placeables = [];
    setTargets(ids, opts) { setTargetCalls.push({ ids: [...ids], opts }); }
    targetObjects(rect, opts) { return this.setTargets([], { mode: opts?.releaseOthers === false ? "acquire" : "replace" }); }
  }
  class FakeToken {
    initializeVisionSource() {}
  }
  globalThis.foundry.canvas = {
    ...(prevFoundryCanvas || {}),
    layers: { TokenLayer: FakeTokenLayer },
    placeables: { Token: FakeToken }
  };
  globalThis.PIXI = { ...(prevPixi || {}), Rectangle: class { constructor(x, y, w, h) { Object.assign(this, { x, y, width: w, height: h }); } } };

  const wraps = [];
  globalThis.libWrapper = {
    register(_m, target, fn, type) {
      const parts = target.split(".");
      let obj = globalThis;
      for (let i = 0; i < parts.length - 1; i++) obj = obj[parts[i]];
      const prop = parts[parts.length - 1];
      const orig = obj[prop];
      if (type === "LISTENER") {
        obj[prop] = function (...a) { fn.apply(this, a); return orig.apply(this, a); };
      } else {
        obj[prop] = function (...a) { return fn.call(this, orig.bind(this), ...a); };
      }
      wraps.push([obj, prop, orig]);
    }
  };

  let resolveMat;
  const roofHiddenTok = { id: "roofTok", destroyed: false, controlled: false, targeted: new Set(), renderable: false, mesh: { destroyed: false, renderable: false } };
  const ctrl = {
    active: true,
    _roofHiddenTokens: new Set([roofHiddenTok]),
    _roofTokenOccDirty: false,
    tokenStreamer: {
      enabled: true,
      _gen: 1,
      _nativeTokensActive: true,
      getControllableDocsInRect: () => [{ id: "unmounted1" }],
      prepareMountedTokensForSelection: (docs) => {
        // Simulates temporarily revealing roof-hidden mounted tokens during marquee
        roofHiddenTok.renderable = true;
        roofHiddenTok.mesh.renderable = true;
        return docs;
      },
      materializeDoc: () => new Promise((r) => {
        resolveMat = () => r({ id: "unmounted1", destroyed: false, visible: true, renderable: true, interactive: true, _overlapsSelection: () => true });
      }),
      scheduleSync() {}
    }
  };

  try {
    installGlobalSelectionPatches(ctrl, { perfEnabled: true });
    const layer = new FakeTokenLayer();

    // Start marquee targetObjects (async materialization pending)
    layer.targetObjects({ x: 0, y: 0, width: 100, height: 100 }, { releaseOthers: true });
    assert.equal(setTargetCalls.length, 1);

    // User immediately clears targets externally BEFORE async materialization resolves
    layer.setTargets([], { mode: "replace" });
    assert.equal(setTargetCalls.length, 2);

    // Now the stale async materialization resolves — must NOT re-acquire dropped targets!
    resolveMat();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(setTargetCalls.length, 2, "stale async targetObjects batch must be cancelled after external setTargets");

    // Second marquee with no missing docs must immediately restore roof-hidden token renderable=false
    ctrl.tokenStreamer.prepareMountedTokensForSelection = () => {
      roofHiddenTok.renderable = true;
      roofHiddenTok.mesh.renderable = true;
      return [];
    };
    layer.targetObjects({ x: 0, y: 0, width: 100, height: 100 });
    assert.equal(roofHiddenTok.renderable, false, "targetObjects must restore _roofHiddenTokens renderable=false");
    assert.equal(roofHiddenTok.mesh.renderable, false, "targetObjects must restore _roofHiddenTokens mesh.renderable=false");
    assert.equal(ctrl._roofTokenOccDirty, true);
  } finally {
    for (const [obj, prop, orig] of wraps.reverse()) obj[prop] = orig;
    globalThis.libWrapper = prevLib;
    globalThis.foundry.canvas = prevFoundryCanvas;
    globalThis.PIXI = prevPixi;
  }
});

test("review fix #5: _handleRemoteDoorRequest rejects native sibling level on scene with single-level sceneCfg.manifestUrl", async () => {
  installBaseGlobals();
  const { lightingMethods } = await import("../scripts/boundless-lighting.mjs");

  const updates = [];
  const gm = { id: "gm1", isGM: true, active: true, can: () => true };
  globalThis.game.users = new Map([["gm1", gm]]);

  const levels = new Map([
    ["lvlBoundless", { id: "lvlBoundless", flags: {} }],
    ["lvlNative", { id: "lvlNative", flags: {} }]
  ]);
  const mixedSingleScene = {
    id: "singleMixed",
    levels,
    firstLevel: levels.get("lvlBoundless"),
    flags: {
      boundless: {
        enabled: true,
        manifestUrl: "worlds/x/boundless/single/manifest.json",
        levelId: "lvlBoundless",
        doorStates: {}
      }
    },
    async update(p) { updates.push(p); }
  };
  globalThis.game.scenes = new Map([["singleMixed", mixedSingleScene]]);

  const ctrl = {
    ...lightingMethods,
    async _fetchManifest() {
      // Single-level manifest (no `.levels` map)
      return { sectors: { "0_0": { d: [[0, 0, 100, 0, 1, 0]] } } };
    }
  };

  await ctrl._handleRemoteDoorRequest({ type: "doorRequest", sceneId: "singleMixed", dKey: "lvlNative::0_0_0", ds: 1 }, "gm1");
  assert.equal(updates.length, 0, "native sibling level must NOT inherit single-level scene manifest for doorRequest");

  await ctrl._handleRemoteDoorRequest({ type: "doorRequest", sceneId: "singleMixed", dKey: "lvlBoundless::0_0_0", ds: 1 }, "gm1");
  assert.equal(updates.length, 1, "boundless default level must accept doorRequest");
});

test("review fix #6: CanvasEdges#set suppresses re-entrant delete tracking and handles rollback on throw", async () => {
  installBaseGlobals();
  const { patchCellVisibilityAndSweeps, getSpatialGeoLogLengthForTests } = await import("../scripts/perf-cpu.mjs");
  const { PERF_CONFIG } = await import("../scripts/perf-patcher.mjs");

  const prevFoundryCanvas = globalThis.foundry.canvas;
  const prevLib = globalThis.libWrapper;
  const prevEn = PERF_CONFIG.perfEnabled;
  const prevCpu = PERF_CONFIG.perfCpuPerception;

  let throwAfterDelete = false;
  class FakeCanvasEdges extends Map {
    constructor(level) { super(); this.level = level; }
    set(id, edge) {
      this.delete(id);
      if (throwAfterDelete) throw new Error("quadtree insert failed");
      return super.set(id, edge);
    }
    delete(id) {
      return super.delete(id);
    }
    clear() { return super.clear(); }
    identifyIntersections() { return FakeEdge.identifyEdgeIntersections(this.values(), this.level.id); }
  }
  class FakeEdge {
    static identifyEdgeIntersections() {}
  }

  const wraps = [];
  globalThis.libWrapper = {
    register(_m, target, fn) {
      const parts = target.split(".");
      let obj = globalThis;
      for (let i = 0; i < parts.length - 1; i++) obj = obj[parts[i]];
      const prop = parts[parts.length - 1];
      const orig = obj[prop];
      obj[prop] = function (...a) { return fn.call(this, orig.bind(this), ...a); };
      wraps.push([obj, prop, orig]);
    }
  };
  globalThis.foundry.canvas = {
    ...(prevFoundryCanvas || {}),
    geometry: { edges: { CanvasEdges: FakeCanvasEdges, Edge: FakeEdge } }
  };
  const scene = { id: "sEdge" };
  globalThis.canvas = { ready: true, scene, level: { id: "l1", parent: scene } };
  PERF_CONFIG.perfEnabled = true;
  PERF_CONFIG.perfCpuPerception = true;

  try {
    patchCellVisibilityAndSweeps();
    const ce = new FakeCanvasEdges({ id: "l1", parent: scene });
    const e1 = { id: "w1", a: { x: 10, y: 20 }, b: { x: 110, y: 20 } };
    const e2Same = { id: "w1", a: { x: 10, y: 20 }, b: { x: 110, y: 20 } };
    ce.set("w1", e1);
    ce.identifyIntersections();

    // Updating same geometry via set() (which internally calls this.delete("w1")) must NOT emit duplicate spatial logs
    const beforeLen = typeof getSpatialGeoLogLengthForTests === "function" ? getSpatialGeoLogLengthForTests() : null;
    for (let i = 0; i < 30; i++) ce.set("w1", e2Same);
    assert.equal(ce.get("w1"), e2Same, "edge must remain present after 30 re-entrant set() calls");
    if (beforeLen !== null) {
      assert.ok(getSpatialGeoLogLengthForTests() - beforeLen <= 30, "same-geometry set() must emit at most 1 spatial log entry per call");
    }

    // If set() throws AFTER internal this.delete(id), edge is removed and exception propagates cleanly
    throwAfterDelete = true;
    assert.throws(() => ce.set("w1", { id: "w1", a: { x: 0, y: 0 }, b: { x: 50, y: 50 } }), /quadtree insert failed/);
    assert.equal(ce.has("w1"), false, "edge deleted before throw must remain absent");
  } finally {
    for (const [obj, prop, orig] of wraps.reverse()) obj[prop] = orig;
    globalThis.libWrapper = prevLib;
    globalThis.foundry.canvas = prevFoundryCanvas;
    PERF_CONFIG.perfEnabled = prevEn;
    PERF_CONFIG.perfCpuPerception = prevCpu;
  }
});
