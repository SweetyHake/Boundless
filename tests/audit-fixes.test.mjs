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

test("bakeSceneEditsToManifest rolls back disk manifest if scene.update fails", async () => {
  installBaseGlobals();
  const { bakeSceneEditsToManifest } = await import("../scripts/scene-baker.mjs");

  const uploadedSnapshots = [];
  globalThis.foundry.applications = {
    apps: {
      FilePicker: {
        implementation: {
          async browse() { return { dirs: ["worlds", "worlds/w"], files: [] }; },
          async createDirectory() {},
          async upload(_src, _dir, file) {
            const text = await file.text();
            uploadedSnapshots.push(JSON.parse(text));
            return { path: "worlds/w/lvl1.json" };
          }
        }
      }
    }
  };
  globalThis.File = class FakeFile {
    constructor(parts, name) { this._text = parts.join(""); this.name = name; }
    async text() { return this._text; }
  };

  const originalManifest = {
    format: "boundless-pyramid-v1",
    worldPx: 4000,
    simGrid: 4,
    simSectorPx: 1000,
    sectors: { "0_0": { w: [[0, 0, 100, 0, 20, 20, 20, 20, 0]] } },
    tiles: []
  };

  const scene = {
    id: "scBakeRollback",
    name: "RollbackTest",
    width: 4000,
    height: 4000,
    flags: {
      boundless: {
        enabled: true,
        wallEdits: { lvl1: { "0_0:w:0": [0, 0, 200, 0, 20, 20, 20, 20, 0] } }
      }
    },
    levels: [{
      id: "lvl1",
      elevation: { base: 0 },
      flags: { boundless: { manifestUrl: "worlds/w/lvl1.json" } }
    }],
    walls: [], lights: [], sounds: [], tiles: [],
    async update() { throw new Error("scene_update_failed"); }
  };

  const ctrl = {
    manifestCache: new Map(),
    async _fetchManifest() { return structuredClone(originalManifest); },
    collectLevelSpatialData() { return { sectors: {}, tiles: [], wallIdsToDelete: [], lightIdsToDelete: [], soundIdsToDelete: [], tileIdsToDelete: [] }; },
    _suppressAutoMountCounts: new Map(),
    _beginSuppressAutoMount() {},
    _endSuppressAutoMount() {}
  };

  const prevFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    async json() { return structuredClone(originalManifest); }
  });

  try {
    await assert.rejects(bakeSceneEditsToManifest(ctrl, scene), /scene_update_failed/);
    assert.equal(uploadedSnapshots.length, 2, "must upload new manifest and then upload original snapshot on rollback");
    assert.deepEqual(uploadedSnapshots[1].sectors, originalManifest.sectors, "rollback upload must restore original manifest sectors");
  } finally {
    globalThis.fetch = prevFetch;
  }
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

test("fix #14: bakeSceneToBoundless rolls back level flags with ForcedDeletion/ForcedReplacement on scene.update failure", async () => {
  installBaseGlobals();
  class FakeForcedDeletion {}
  class FakeForcedReplacement {
    constructor(value) { this.value = value; }
    static create(value) { return new FakeForcedReplacement(value); }
  }
  globalThis.foundry.data = { operators: { ForcedDeletion: FakeForcedDeletion, ForcedReplacement: FakeForcedReplacement } };
  globalThis.foundry.applications = {
    apps: {
      FilePicker: {
        implementation: {
          async browse() { return { dirs: [], files: [] }; },
          async createDirectory() {},
          async upload(_src, dir, file) { return { path: `${dir}/${file.name}` }; }
        }
      }
    }
  };
  globalThis.File = class FakeFile {
    constructor(parts, name) { this._text = parts.join(""); this.name = name; }
    async text() { return this._text; }
  };

  const applyLevelUpdate = (lvl, patch) => {
    for (const [k, v] of Object.entries(patch)) {
      if (k === "flags.boundless") {
        if (v instanceof FakeForcedDeletion) {
          delete lvl.flags.boundless;
        } else if (v instanceof FakeForcedReplacement) {
          lvl.flags.boundless = structuredClone(v.value);
        } else if (v && typeof v === "object") {
          lvl.flags.boundless = { ...(lvl.flags.boundless || {}), ...structuredClone(v) };
        }
      } else if (k === "flags.-=boundless") {
        delete lvl.flags.boundless;
      } else if (k.startsWith("flags.boundless.")) {
        const sub = k.slice("flags.boundless.".length);
        lvl.flags.boundless ??= {};
        if (sub.startsWith("-=")) delete lvl.flags.boundless[sub.slice(2)];
        else lvl.flags.boundless[sub] = v;
      }
    }
  };

  const { bakeSceneToBoundless } = await import("../scripts/scene-baker.mjs");
  const ctrl = {
    manifestCache: new Map(),
    collectLevelSpatialData() {
      return { simGrid: 4, simSectorPx: 1000, sectors: {}, tiles: [], wallIdsToDelete: [], lightIdsToDelete: [], soundIdsToDelete: [], tileIdsToDelete: [] };
    }
  };

  // Case A: previously unbaked level (no flags.boundless) must have flags.boundless deleted completely on scene.update failure
  const lvlEmpty = {
    id: "lvl2",
    name: "Floor 2",
    elevation: { base: 10 },
    background: { src: "" },
    foreground: { src: "" },
    flags: {},
    async update(patch) { applyLevelUpdate(this, patch); }
  };
  const lvl1 = {
    id: "lvl1",
    name: "Floor 1",
    elevation: { base: 0 },
    background: { src: "" },
    foreground: { src: "" },
    flags: { boundless: { enabled: true, manifestUrl: "worlds/w/l1.json" } },
    async update(patch) { applyLevelUpdate(this, patch); }
  };
  const sceneA = {
    id: "scPartA",
    name: "PartialA",
    width: 4000,
    height: 4000,
    flags: {},
    levels: [lvl1, lvlEmpty],
    tiles: [], walls: [], lights: [], sounds: [],
    async update() { throw new Error("scene_patch_boom"); }
  };
  await assert.rejects(bakeSceneToBoundless(ctrl, sceneA, { levelIds: ["lvl2"] }), /scene_patch_boom/);
  assert.equal("boundless" in lvlEmpty.flags, false, "unbaked level must not retain flags.boundless after failed partial bake rollback");

  // Case B: level previously having { enabled: false } must revert without keeping orphaned manifestUrl
  const lvlDisabled = {
    id: "lvl3",
    name: "Floor 3",
    elevation: { base: 20 },
    background: { src: "" },
    foreground: { src: "" },
    flags: { boundless: { enabled: false } },
    async update(patch) { applyLevelUpdate(this, patch); }
  };
  const sceneB = {
    id: "scPartB",
    name: "PartialB",
    width: 4000,
    height: 4000,
    flags: { boundless: { enabled: true, manifestUrl: "worlds/w/main.json" } },
    levels: [lvl1, lvlDisabled],
    tiles: [], walls: [], lights: [], sounds: [],
    async update() { throw new Error("scene_patch_boom_b"); }
  };
  await assert.rejects(bakeSceneToBoundless(ctrl, sceneB, { levelIds: ["lvl3"] }), /scene_patch_boom_b/);
  assert.deepEqual(lvlDisabled.flags.boundless, { enabled: false }, "level rollback must strip newly added manifestUrl via ForcedReplacement");
});

test("Round 2 fix #6: getUnbakedSceneLevels and bakeSceneToBoundless detect newly added levels on already-optimized scenes", async () => {
  installBaseGlobals();
  globalThis.foundry.applications = {
    apps: {
      FilePicker: {
        implementation: {
          async browse() { return { dirs: [], files: [] }; },
          async createDirectory() {},
          async upload(_src, dir, file) { return { path: `${dir}/${file.name}` }; }
        }
      }
    }
  };
  globalThis.File = class FakeFile {
    constructor(parts, name) { this._text = parts.join(""); this.name = name; }
    async text() { return this._text; }
  };

  const { getUnbakedSceneLevels, bakeSceneToBoundless } = await import("../scripts/scene-baker.mjs");

  // 1. Single-level baked scene (scene.flags.boundless.levelId = "lvl0") + newly added empty level "lvl1"
  const lvl0 = { id: "lvl0", name: "Ground", elevation: { base: 0 }, background: { src: null }, foreground: { src: null }, flags: {}, async update() {} };
  const lvl1 = { id: "lvl1", name: "Roof", elevation: { base: 10 }, background: { src: null }, foreground: { src: null }, flags: {}, async update() {} };
  const singleBakedScene = {
    id: "scInc1",
    name: "IncSingle",
    width: 4000,
    height: 4000,
    flags: { boundless: { enabled: true, manifestUrl: "worlds/w/pyramid_manifest.json", levelId: "lvl0" } },
    levels: [lvl0, lvl1],
    tiles: [], walls: [], lights: [], sounds: [],
    async update() {}
  };
  assert.deepEqual(getUnbakedSceneLevels(singleBakedScene).map(l => l.id), ["lvl1"], "new level outside scene.flags.boundless.levelId must be detected as unbaked");

  // Direct bake of lvl1 (even without raster bg/fg) must NOT throw "Scene is already baked for Boundless"
  const ctrl = {
    manifestCache: new Map(),
    collectLevelSpatialData() {
      return { simGrid: 4, simSectorPx: 1000, sectors: {}, tiles: [], wallIdsToDelete: [], lightIdsToDelete: [], soundIdsToDelete: [], tileIdsToDelete: [] };
    }
  };
  const bakeRes = await bakeSceneToBoundless(ctrl, singleBakedScene, { levelIds: ["lvl1"] });
  assert.equal(bakeRes.levelsBaked, 1);

  // Re-baking lvl0 itself must still be rejected by allSelectedAlreadyBaked
  await assert.rejects(bakeSceneToBoundless(ctrl, singleBakedScene, { levelIds: ["lvl0"] }), /already baked/i);

  // 2. Multi-level baked scene (no levelId) + newly added level with raster background or foreground (video ignored)
  const multiScene = {
    id: "scInc2",
    flags: { boundless: { enabled: true, manifestUrl: "worlds/w/pyramid_manifest.json" } },
    levels: [
      { id: "m0", background: { src: null }, foreground: { src: null }, flags: {} },
      { id: "m1", background: { src: "maps/water.webm" }, foreground: { src: null }, flags: {} },
      { id: "m2", background: { src: "maps/new_floor.webp" }, foreground: { src: null }, flags: {} },
      { id: "m3", background: { src: null }, foreground: { src: "maps/new_roof.png" }, flags: {} }
    ]
  };
  assert.deepEqual(getUnbakedSceneLevels(multiScene).map(l => l.id), ["m2", "m3"], "new levels with raster bg/fg must be unbaked while cleared/video levels stay baked");
});

test("Round 2 fix #7: bakeSceneToBoundless and bakeSceneEditsToManifest suppress mid-commit auto-mounts and finish with one mount({ clearTextures: true })", async () => {
  installBaseGlobals();
  globalThis.foundry.applications = {
    apps: {
      FilePicker: {
        implementation: {
          async browse() { return { dirs: [], files: [] }; },
          async createDirectory() {},
          async upload(_src, dir, file) { return { path: `${dir}/${file.name}` }; }
        }
      }
    }
  };
  globalThis.File = class FakeFile {
    constructor(parts, name) { this._text = parts.join(""); this.name = name; }
    async text() { return this._text; }
  };

  const { bakeSceneToBoundless, bakeSceneEditsToManifest } = await import("../scripts/scene-baker.mjs");

  const mountCalls = [];
  const suppressedDuringOps = [];
  const ctrl = {
    manifestCache: new Map(),
    _suppressAutoMountCounts: new Map(),
    lightBatch: { async clearPolyCacheDB() {} },
    collectLevelSpatialData() {
      return { simGrid: 4, simSectorPx: 1000, sectors: {}, tiles: [], wallIdsToDelete: [], lightIdsToDelete: [], soundIdsToDelete: [], tileIdsToDelete: [] };
    },
    async mount(sc, opts) { mountCalls.push({ sceneId: sc.id, opts }); }
  };

  const recordSuppress = (label, sceneId) => {
    suppressedDuringOps.push([label, (ctrl._suppressAutoMountCounts.get(sceneId) || 0) > 0]);
  };

  // 1. bakeSceneToBoundless suppresses during lvl.update & scene.update, releases, then mounts once with { clearTextures: true }
  const scene1 = {
    id: "scSup1",
    name: "Sup1",
    width: 4000,
    height: 4000,
    flags: {},
    levels: [{
      id: "l1",
      name: "Floor 1",
      elevation: { base: 0 },
      background: { src: "" },
      foreground: { src: "" },
      flags: { boundless: { enabled: false } },
      async update() { recordSuppress("bake:lvl.update", "scSup1"); }
    }],
    tiles: [], walls: [], lights: [], sounds: [],
    async update() { recordSuppress("bake:scene.update", "scSup1"); }
  };
  globalThis.canvas = { ready: true, scene: scene1 };
  globalThis.game.settings = { get: () => false };

  await bakeSceneToBoundless(ctrl, scene1);
  assert.deepEqual(suppressedDuringOps, [["bake:lvl.update", true], ["bake:scene.update", true]]);
  assert.equal(ctrl._suppressAutoMountCounts.get("scSup1") || 0, 0, "suppress counter must be released after bakeSceneToBoundless");
  assert.deepEqual(mountCalls, [{ sceneId: "scSup1", opts: { clearTextures: true } }]);

  // 2. bakeSceneEditsToManifest suppresses during redirected lvl.update & scene.update, releases, then mounts once with { clearTextures: true }
  mountCalls.length = 0;
  suppressedDuringOps.length = 0;
  const manifestJson = { format: "boundless-pyramid-v1", worldPx: 4000, simGrid: 4, simSectorPx: 1000, sectors: {}, tiles: [] };
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, async json() { return structuredClone(manifestJson); } });
  try {
    const scene2 = {
      id: "scSup2",
      name: "Sup2",
      width: 4000,
      height: 4000,
      flags: { boundless: { enabled: true, wallEdits: { l2: {} } } },
      levels: [{
        id: "l2",
        name: "Floor 2",
        elevation: { base: 0 },
        flags: { boundless: { enabled: true, manifestUrl: "modules/readonly-pack/m.json" } },
        async update() { recordSuppress("edits:lvl.update", "scSup2"); }
      }],
      tiles: [], walls: [], lights: [], sounds: [],
      async update() { recordSuppress("edits:scene.update", "scSup2"); }
    };
    globalThis.canvas = { ready: true, scene: scene2 };
    await bakeSceneEditsToManifest(ctrl, scene2, { absorbNative: false });
    assert.deepEqual(suppressedDuringOps, [["edits:lvl.update", true], ["edits:scene.update", true]]);
    assert.equal(ctrl._suppressAutoMountCounts.get("scSup2") || 0, 0, "suppress counter must be released after bakeSceneEditsToManifest");
    assert.deepEqual(mountCalls, [{ sceneId: "scSup2", opts: { clearTextures: true } }]);
  } finally {
    globalThis.fetch = prevFetch;
  }
});
